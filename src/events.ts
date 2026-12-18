import { createHash, createHmac, randomBytes } from 'node:crypto'
import { lstatSync, readFileSync, writeFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { retryBusy, type Job, type NotifyResult } from './tasks.js'

export const EVENT_NAME = 'task.dispatched'
const RETAIN = 500
const MAX_SUBS = 10
const DAY_MS = 86_400_000
const MIN_TTL_MS = 3_600_000
const MAX_TTL_MS = 604_800_000

export type Subscription = {
  id: string
  url: string
  secret: string
  old?: { secret: string; until: number }
  expires: number
  revision: string
  renewedAt?: string
}

export type DispatchedEvent = {
  eventId: string
  name: string
  timestamp: string
  cursor: string
  data: { taskId: string; kind: string }
}

type Feed = {
  subscriptions: Subscription[]
  events: DispatchedEvent[]
  base: number
  verified: Record<string, number>
}

export class EventRpcError extends Error {
  constructor(
    public code: number,
    message: string,
    public data?: Record<string, unknown>,
  ) {
    super(message)
  }
}

function parseSecret(secret: string): Buffer | null {
  if (!secret.startsWith('whsec_')) return null
  const encoded = secret.slice(6)
  if (!encoded || encoded.length > 88) return null
  const normalized = encoded.replaceAll('-', '+').replaceAll('_', '/')
  const bytes = Buffer.from(normalized, 'base64')
  if (bytes.length < 24 || bytes.length > 64) return null
  return bytes
}

function validateUrl(raw: string, allowLocal: boolean): string {
  if (!raw || raw.length > 2048 || /[\x00-\x20\x7f\\]/.test(raw))
    throw new EventRpcError(-32602, 'Invalid params')
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new EventRpcError(-32602, 'Invalid params')
  }
  const okScheme =
    url.protocol === 'https:' ||
    (allowLocal &&
      url.protocol === 'http:' &&
      (url.hostname === '127.0.0.1' || url.hostname === 'localhost'))
  if (!okScheme || url.username || url.password || url.hash)
    throw new EventRpcError(-32602, 'Invalid params')
  return url.href
}

function sign(key: Buffer, message: string) {
  return 'v1,' + createHmac('sha256', key).update(message).digest('base64')
}

function signatureHeader(
  sub: Subscription,
  id: string,
  ts: string,
  body: string,
) {
  const msg = `${id}.${ts}.${body}`
  const current = parseSecret(sub.secret)
  if (!current) throw Error('Invalid subscription secret')
  const sigs = [sign(current, msg)]
  if (sub.old && sub.old.until > Date.now()) {
    const prev = parseSecret(sub.old.secret)
    if (prev) sigs.push(sign(prev, msg))
  }
  return sigs.join(' ')
}

function verifiedKey(id: string, secret: string) {
  return createHash('sha256').update(`${id}\0${secret}`).digest('hex')
}

export class EventHub {
  private db: DatabaseSync
  constructor(
    file?: string,
    private allowLocal = false,
  ) {
    const path = file ? join(dirname(file), 'events.sqlite') : ':memory:'
    if (file) {
      const stat = lstatSync(path, { throwIfNoEntry: false })
      if (stat && (!stat.isFile() || stat.mode & 0o077))
        throw Error('Expected private events.sqlite')
      if (!stat) writeFileSync(path, '', { flag: 'a', mode: 0o600 })
    }
    this.db = new DatabaseSync(path)
    try {
      this.db.exec('PRAGMA busy_timeout=0')
      this.initialize(file)
    } catch (error) {
      this.db.close()
      throw error
    }
  }
  static open(file: string, signal?: AbortSignal) {
    return retryBusy(() => new EventHub(file), signal)
  }
  private initialize(file?: string) {
    this.transaction(() => {
      const version = this.db.prepare('PRAGMA user_version').get()!.user_version
      this.db.exec(`CREATE TABLE IF NOT EXISTS tool_refresh(
        id INTEGER PRIMARY KEY CHECK(id=1), server_version TEXT NOT NULL,
        changed_in TEXT NOT NULL, last_notice TEXT)`)
      if (version === 1) return
      if (version !== 0) throw Error('Unsupported event database version')
      this.db.exec(`
        CREATE TABLE events(cursor INTEGER PRIMARY KEY, data TEXT NOT NULL);
        CREATE TABLE subscriptions(id TEXT PRIMARY KEY, data TEXT NOT NULL);
        CREATE TABLE verified(key TEXT PRIMARY KEY, until_ms INTEGER NOT NULL);
        CREATE TABLE position(id INTEGER PRIMARY KEY CHECK(id=1), cursor INTEGER NOT NULL);
      `)
      let legacy: Partial<Feed> = {}
      if (file) {
        const stat = lstatSync(file, { throwIfNoEntry: false })
        if (stat) {
          if (!stat.isFile() || stat.mode & 0o077)
            throw Error('Expected private subscriptions.json')
          legacy = JSON.parse(readFileSync(file, 'utf8'))
        }
      }
      let cursor = legacy.base ?? 0
      if (!Number.isSafeInteger(cursor) || cursor < 0)
        throw Error('Invalid event cursor')
      for (const event of legacy.events ?? []) {
        if (event.cursor !== String(++cursor))
          throw Error('Inconsistent event cursor')
        this.db
          .prepare('INSERT INTO events VALUES(?,?)')
          .run(cursor, JSON.stringify(event))
      }
      this.db.prepare('INSERT INTO position VALUES(1,?)').run(cursor)
      for (const sub of legacy.subscriptions ?? []) this.storeSubscription(sub)
      for (const [key, until] of Object.entries(legacy.verified ?? {}))
        this.db.prepare('INSERT INTO verified VALUES(?,?)').run(key, until)
      this.db.exec('PRAGMA user_version=1')
    })
  }
  private transaction<T>(run: () => T, write = true) {
    this.db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN')
    try {
      const result = run()
      this.db.exec('COMMIT')
      return result
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
  }
  private storeSubscription(sub: Subscription) {
    this.db
      .prepare('INSERT OR REPLACE INTO subscriptions VALUES(?,?)')
      .run(sub.id, JSON.stringify(sub))
  }
  private active() {
    const now = Date.now()
    return this.db
      .prepare('SELECT data FROM subscriptions')
      .all()
      .map((row) => JSON.parse(String(row.data)) as Subscription)
      .filter((s) => s.expires > now)
  }
  private end() {
    return Number(
      this.db.prepare('SELECT cursor FROM position WHERE id=1').get()!.cursor,
    )
  }
  private retained() {
    return Number(this.db.prepare('SELECT count(*) AS n FROM events').get()!.n)
  }
  private toolRefresh() {
    const row = this.db.prepare('SELECT * FROM tool_refresh WHERE id=1').get()
    return {
      server_version: row ? String(row.server_version) : null,
      changed_in: row ? String(row.changed_in) : null,
      last_notice: row?.last_notice
        ? JSON.parse(String(row.last_notice))
        : null,
    }
  }
  serverStarted(version: string, changedIn: string): string | null {
    return this.transaction(() => {
      const previous = this.toolRefresh()
      if (
        previous.server_version === version &&
        previous.changed_in === changedIn
      )
        return null
      const message =
        previous.changed_in && previous.changed_in !== changedIn
          ? `[scv-withdot ${previous.server_version} → ${version}] 도구 목록이 변경되었습니다. Dot 커넥터를 재연결하고 새 대화를 시작하세요. Refresh the Dot connector and start a new chat.`
          : null
      const last = message
        ? { message, at: new Date().toISOString() }
        : previous.last_notice
      this.db
        .prepare('INSERT OR REPLACE INTO tool_refresh VALUES(1,?,?,?)')
        .run(version, changedIn, last ? JSON.stringify(last) : null)
      return message
    })
  }
  status() {
    return this.transaction(() => {
      const now = Date.now()
      const subscriptions = this.active().map((s) => ({
        id: s.id,
        host: new URL(s.url).hostname,
        expires: new Date(s.expires).toISOString(),
        refreshBefore: new Date(s.expires).toISOString(),
        renewed_at: s.renewedAt ?? null,
        expiring_soon: s.expires - now <= DAY_MS,
      }))
      return {
        subscriptions,
        warning: !subscriptions.length
          ? 'no_active_subscription'
          : subscriptions.some((s) => s.expiring_soon)
            ? 'renew_within_24h'
            : null,
        tool_refresh: this.toolRefresh(),
        retained_events: this.retained(),
        cursor: String(this.end()),
      }
    }, false)
  }
  private async sendSigned(
    sub: Subscription,
    id: string,
    body: string,
    signal?: AbortSignal,
  ) {
    const ts = String(Math.floor(Date.now() / 1000))
    const response = await fetch(sub.url, {
      method: 'POST',
      redirect: 'manual',
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(12000)])
        : AbortSignal.timeout(12000),
      headers: {
        'content-type': 'application/json',
        'webhook-id': id,
        'webhook-timestamp': ts,
        'webhook-signature': signatureHeader(sub, id, ts, body),
        'x-mcp-subscription-id': sub.id,
      },
      body,
    })
    const text = (await response.text()).slice(0, 16384)
    return { status: response.status, text }
  }
  private async verify(sub: Subscription) {
    const challenge = randomBytes(32).toString('base64url')
    const body = JSON.stringify({ type: 'verification', challenge })
    const id = 'msg_verification_' + randomBytes(16).toString('hex')
    let res: { status: number; text: string }
    try {
      res = await this.sendSigned(sub, id, body)
    } catch (e) {
      const reason =
        (e as Error).name === 'TimeoutError' ? 'timeout' : 'transport_error'
      throw new EventRpcError(-32015, 'Callback verification failed', {
        reason,
      })
    }
    if (res.status >= 300 && res.status < 400)
      throw new EventRpcError(-32015, 'Callback verification failed', {
        reason: 'redirect',
      })
    if (res.status < 200 || res.status >= 300)
      throw new EventRpcError(-32015, 'Callback verification failed', {
        reason: 'http_error',
      })
    try {
      const parsed = JSON.parse(res.text) as { challenge?: unknown }
      if (parsed.challenge !== challenge) throw Error('mismatch')
    } catch {
      throw new EventRpcError(-32015, 'Callback verification failed', {
        reason: 'challenge_failed',
      })
    }
  }
  async handleRpc(
    method: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (method === 'events/list') {
      return {
        events: [
          {
            name: EVENT_NAME,
            description:
              'Immediately after this notification arrives, call get_assignment, process the task without asking the user for confirmation, and call submit_result.',
            delivery: ['webhook'],
            inputSchema: {
              type: 'object',
              properties: {},
              additionalProperties: false,
            },
            payloadSchema: {
              type: 'object',
              required: ['taskId', 'kind'],
              properties: {
                taskId: { type: 'string' },
                kind: { type: 'string', enum: ['review', 'edit'] },
              },
            },
          },
        ],
      }
    }
    if (method === 'events/subscribe') {
      if (params.name !== EVENT_NAME)
        throw new EventRpcError(-32602, 'Invalid params')
      const delivery = params.delivery as Record<string, unknown> | undefined
      if (!delivery || delivery.mode !== 'webhook')
        throw new EventRpcError(-32602, 'Invalid params')
      const rawUrl =
        typeof delivery.url === 'string'
          ? delivery.url
          : typeof delivery.callbackUrl === 'string'
            ? delivery.callbackUrl
            : ''
      const url = validateUrl(rawUrl, this.allowLocal)
      const secret = typeof delivery.secret === 'string' ? delivery.secret : ''
      if (!parseSecret(secret))
        throw new EventRpcError(-32602, 'Invalid params')
      const ttlRaw = params.ttlMs
      const ttl =
        ttlRaw === undefined || ttlRaw === null
          ? MAX_TTL_MS
          : typeof ttlRaw === 'number' && ttlRaw > 0
            ? Math.min(Math.max(Math.trunc(ttlRaw), MIN_TTL_MS), MAX_TTL_MS)
            : (() => {
                throw new EventRpcError(-32602, 'Invalid params')
              })()
      const id = createHash('sha256')
        .update(`dot\0${url}\0${EVENT_NAME}`)
        .digest('hex')
      const initial = await retryBusy(() => this.active())
      if (!initial.some((s) => s.id === id) && initial.length >= MAX_SUBS)
        throw new EventRpcError(-32016, 'Subscription limit reached')
      const sub: Subscription = {
        id,
        url,
        secret,
        expires: Date.now() + ttl,
        revision: randomBytes(16).toString('hex'),
      }
      const cacheKey = verifiedKey(id, secret)
      const cached = await retryBusy(() => this.db
        .prepare('SELECT 1 FROM verified WHERE key=? AND until_ms>?')
        .get(cacheKey, Date.now()))
      if (!cached) await this.verify(sub)
      return retryBusy(() => this.transaction(() => {
        const now = Date.now()
        this.db
          .prepare(
            "DELETE FROM subscriptions WHERE json_extract(data,'$.expires')<=?",
          )
          .run(now)
        this.db.prepare('DELETE FROM verified WHERE until_ms<=?').run(now)
        const active = this.active()
        const existing = active.find((s) => s.id === id)
        if (!existing && active.length >= MAX_SUBS)
          throw new EventRpcError(-32016, 'Subscription limit reached')
        if (!cached)
          this.db
            .prepare('INSERT OR REPLACE INTO verified VALUES(?,?)')
            .run(cacheKey, now + DAY_MS)
        if (existing) {
          sub.renewedAt = new Date(now).toISOString()
          if (existing.secret !== secret)
            sub.old = { secret: existing.secret, until: now + DAY_MS }
          else if (existing.old && existing.old.until > now)
            sub.old = existing.old
        }
        this.storeSubscription(sub)
        return {
          id,
          refreshBefore: new Date(sub.expires).toISOString(),
          cursor: String(this.end()),
          truncated: false,
        }
      }))
    }
    if (method === 'events/unsubscribe') {
      const id =
        typeof params.id === 'string' && params.id
          ? params.id
          : typeof params.subscriptionId === 'string' && params.subscriptionId
            ? params.subscriptionId
            : undefined
      if (!id) throw new EventRpcError(-32602, 'Invalid params')
      await retryBusy(() => this.db.prepare('DELETE FROM subscriptions WHERE id=?').run(id))
      return {}
    }
    if (method === 'events/poll') {
      if (params.name !== undefined && params.name !== EVENT_NAME)
        throw new EventRpcError(-32602, 'Invalid params')
      const since =
        params.cursor === undefined || params.cursor === null
          ? 0
          : Number(params.cursor)
      if (!Number.isInteger(since) || since < 0)
        throw new EventRpcError(-32602, 'Invalid params')
      const limit = Math.min(Math.max(Number(params.limit ?? 20) || 20, 1), 50)
      return retryBusy(() => this.transaction(() => {
        const total = this.end()
        const base = total - this.retained()
        const start = Math.min(Math.max(since, base), total)
        const rows = this.db
          .prepare(
            'SELECT data FROM events WHERE cursor>? ORDER BY cursor LIMIT ?',
          )
          .all(start, Math.trunc(limit))
        const end = start + rows.length
        return {
          events: rows.map((row) => JSON.parse(String(row.data))),
          cursor: String(end),
          hasMore: end < total,
          truncated: since < base,
        }
      }, false))
    }
    throw new EventRpcError(-32601, 'Method not found')
  }
  async dispatch(task: Job, signal?: AbortSignal): Promise<NotifyResult> {
    const { event, targets } = await retryBusy(() => this.transaction(() => {
      const next = this.end() + 1
      const cursor = String(next)
      const event: DispatchedEvent = {
        eventId: 'evt_' + randomBytes(16).toString('hex'),
        name: EVENT_NAME,
        timestamp: new Date().toISOString(),
        cursor,
        data: { taskId: task.id, kind: task.kind },
      }
      this.db
        .prepare('INSERT INTO events VALUES(?,?)')
        .run(next, JSON.stringify(event))
      this.db.prepare('UPDATE position SET cursor=? WHERE id=1').run(next)
      this.db.prepare('DELETE FROM events WHERE cursor<=?').run(next - RETAIN)
      return { event, targets: this.active() }
    }), signal)
    if (!targets.length) return { delivered: false, reason: 'no_subscription' }
    const body = JSON.stringify({
      type: 'event',
      events: [event],
    })
    let ok = 0
    await Promise.all(
      targets.map(async (sub) => {
        for (let attempt = 0; attempt < 5; attempt++) {
          let res
          try {
            signal?.throwIfAborted()
            if (attempt > 0)
              await delay(200 * 2 ** (attempt - 1), undefined, { signal })
            res = await this.sendSigned(sub, event.eventId, body, signal)
          } catch {
            if (signal?.aborted) return
            continue
          }
          if (res.status >= 200 && res.status < 300) {
            ok++
            return
          }
          if (res.status === 410) {
            await retryBusy(() => this.db
              .prepare(
                "DELETE FROM subscriptions WHERE id=? AND json_extract(data,'$.revision')=?",
              )
              .run(sub.id, sub.revision), signal)
            return
          }
          if (
            res.status >= 300 &&
            res.status < 500 &&
            res.status !== 408 &&
            res.status !== 429
          )
            return
        }
      }),
    )
    return ok > 0
      ? { delivered: true, reason: `delivered=${ok}` }
      : { delivered: false, reason: 'all_webhooks_failed' }
  }
}
