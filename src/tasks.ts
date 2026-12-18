import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { syncClone, workspace } from './workspace.js'

const now = () => new Date().toISOString()
export const terminal = (state: string) =>
  ['completed', 'failed', 'cancelled'].includes(state)
export const assistant = 'dot'
type Message = { seq: number; actor: string; text: string; at: string }
export type Job = {
  id: string
  assistant: string
  kind: string
  workspace: string
  managed?: boolean
  instructions: string
  session: boolean
  state: string
  created_at: string
  updated_at: string
  epoch: number
  result: Record<string, unknown> | null
  seen: number
  wakeId?: string
  wake_requested_at?: string
  wake_delivered_at?: string
  accepted_at?: string
}
export function wakeMetrics(
  t: Pick<Job, 'state' | 'wake_delivered_at' | 'accepted_at'>,
) {
  if (!t.wake_delivered_at) return {}
  const start = Date.parse(t.wake_delivered_at)
  if (t.accepted_at) {
    const elapsed = Date.parse(t.accepted_at) - start
    return elapsed >= 0 ? { delivery_to_claim_ms: elapsed } : {}
  }
  if (t.state !== 'wake_delivered') return {}
  const unclaimed_secs = Math.max(0, Math.floor((Date.now() - start) / 1000))
  return { unclaimed_secs, stale_wake: unclaimed_secs >= 300 }
}
type FullJob = Job & { messages: Message[]; activity: string[] }
const closed = "'completed','failed','cancelled'"
export type CheckDef = {
  workspace: string
  name: string
  argv: string[]
  timeout_secs: number
}
export type Rules = {
  text: string | null
  branch: string | null
}
export type NotifyResult = { delivered: boolean; reason: string }
export type Notify = (task: Job, signal: AbortSignal) => Promise<NotifyResult>
function normWorkspace(path: string) {
  try {
    return realpathSync(path)
  } catch {
    return resolve(path)
  }
}
export class Tasks {
  private db: DatabaseSync
  constructor(
    file: string,
    private notify?: Notify,
  ) {
    this.db = new DatabaseSync(file)
    this.db.exec(`
      PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS checks(workspace TEXT NOT NULL, name TEXT NOT NULL, argv TEXT NOT NULL, timeout_secs INTEGER NOT NULL, PRIMARY KEY(workspace, name));
      CREATE TABLE IF NOT EXISTS rules(key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `)
    this.transaction(() => {
      const version = this.db.prepare('PRAGMA user_version').get()!.user_version
      if (version === 1) return
      if (version !== 0) throw Error('Unsupported task database version')
      this.db.exec(`
        ALTER TABLE tasks ADD COLUMN state TEXT NOT NULL DEFAULT 'created';
        ALTER TABLE tasks ADD COLUMN summary TEXT;
        CREATE TABLE task_messages(task TEXT, seq INTEGER, data TEXT NOT NULL, PRIMARY KEY(task,seq)) WITHOUT ROWID;
        CREATE TABLE task_activity(task TEXT, end_byte INTEGER, line TEXT NOT NULL, PRIMARY KEY(task,end_byte)) WITHOUT ROWID;
      `)
      const next = this.db.prepare(
        'SELECT rowid, data FROM tasks WHERE rowid>? ORDER BY rowid LIMIT 1',
      )
      let cursor = 0
      for (let row; (row = next.get(cursor));) {
        cursor = Number(row.rowid)
        const { messages, activity, ...job } = JSON.parse(
          String(row.data),
        ) as FullJob
        this.write(job)
        for (const m of messages) this.insertMessage(job.id, m)
        for (const line of activity) this.append(job.id, line)
      }
      this.db.exec(`
        CREATE INDEX tasks_state ON tasks(state);
        CREATE INDEX tasks_active ON tasks((state NOT IN (${closed})));
        PRAGMA user_version=1;
      `)
    })
  }
  private changes = new AbortController()
  get changeSignal() {
    return this.changes.signal
  }
  dataVersion() {
    return this.db.prepare('PRAGMA data_version').get()!.data_version
  }
  private transaction<T>(run: () => T, write = true): T {
    this.db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN')
    try {
      const value = run()
      this.db.exec('COMMIT')
      if (write) {
        this.changes.abort()
        this.changes = new AbortController()
      }
      return value
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
  }
  private write(t: Job) {
    const {
      id,
      assistant,
      kind,
      state,
      workspace,
      created_at,
      updated_at,
      result,
    } = t
    const summary = {
      id,
      assistant,
      kind,
      state,
      workspace,
      created_at,
      updated_at,
      wake_requested_at: t.wake_requested_at,
      wake_delivered_at: t.wake_delivered_at,
      accepted_at: t.accepted_at,
      result_head: String(result?.summary ?? '').slice(0, 300) || null,
      needs_reply: false,
    }
    this.db
      .prepare(
        `INSERT INTO tasks(id,data,state,summary) VALUES(?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET data=excluded.data,state=excluded.state,summary=excluded.summary`,
      )
      .run(id, JSON.stringify(t), state, JSON.stringify(summary))
  }
  list(state?: string, limit = 0, summary = false) {
    const group = state === 'active' || state === 'terminal'
    const where = group
      ? `WHERE (state NOT IN (${closed}))=${state === 'active' ? 1 : 0}`
      : state
        ? 'WHERE state=?'
        : ''
    const fields = summary
      ? 'summary AS value'
      : `data AS value,
      (SELECT json_group_array(json(data) ORDER BY seq) FROM task_messages WHERE task=tasks.id) AS messages,
      (SELECT json_group_array(line ORDER BY end_byte) FROM task_activity WHERE task=tasks.id) AS activity`
    return this.db
      .prepare(
        `SELECT ${fields} FROM tasks ${where} ORDER BY rowid DESC LIMIT ?`,
      )
      .all(
        ...(state && !group ? [state] : []),
        limit > 0 && Number.isSafeInteger(limit) ? limit : -1,
      )
      .reverse()
      .map((row) => {
        const value = JSON.parse(String(row.value))
        Object.assign(value, wakeMetrics(value))
        return summary
          ? value
          : {
              ...value,
              messages: JSON.parse(String(row.messages)),
              activity: JSON.parse(String(row.activity)),
            }
      })
  }
  status(id: string) {
    const row = this.db.prepare('SELECT state FROM tasks WHERE id=?').get(id)
    if (!row) throw Error('Unknown task')
    const state = String(row.state)
    return { id, state, result: terminal(state) ? this.info(id).result : null }
  }
  info(id: string): Job {
    const row = this.db.prepare('SELECT data FROM tasks WHERE id=?').get(id)
    if (!row) throw Error('Unknown task')
    return JSON.parse(String(row.data))
  }
  private full(t: Job): FullJob {
    return {
      ...t,
      messages: this.messages(t.id, 0),
      activity: this.lines(t.id, 0).map((row) => String(row.line)),
    }
  }
  get(id: string) {
    return this.transaction(() => this.full(this.info(id)), false)
  }
  messages(id: string, start: number, limit = -1): Message[] {
    return this.db
      .prepare(
        'SELECT data FROM task_messages WHERE task=? AND seq>? ORDER BY seq LIMIT ?',
      )
      .all(id, start, limit)
      .map((r) => JSON.parse(String(r.data)))
  }
  private lines(id: string, start: number) {
    return this.db
      .prepare(
        'SELECT end_byte,line FROM task_activity WHERE task=? AND end_byte>? ORDER BY end_byte',
      )
      .all(id, start)
  }
  private offset(id: string) {
    return Number(
      this.db
        .prepare('SELECT max(end_byte) AS n FROM task_activity WHERE task=?')
        .get(id)!.n,
    )
  }
  updates(id: string, after = { activity: 0, messages: 0 }, limit = 32) {
    return this.transaction(() => {
      const info = this.info(id)
      const task = { ...info, ...wakeMetrics(info) }
      const rows = this.lines(id, after.activity)
      const lines = rows.flatMap((row, i) => {
        const text = String(row.line) + '\n'
        const skip =
          i === 0
            ? after.activity + Buffer.byteLength(text) - Number(row.end_byte)
            : 0
        return (skip > 0 ? Buffer.from(text).subarray(skip).toString() : text)
          .split('\n')
          .filter(Boolean)
      })
      const messages = this.messages(
        id,
        after.messages,
        limit < 0 ? -1 : limit + 1,
      )
      const more = limit >= 0 && messages.length > limit
      if (more) messages.pop()
      return {
        task,
        activity: { lines },
        messages,
        more,
        next_cursor: {
          activity: Number(rows.at(-1)?.end_byte ?? this.offset(id)),
          messages: after.messages + messages.length,
        },
      }
    }, false)
  }
  private append(id: string, line: string) {
    this.db
      .prepare('INSERT INTO task_activity VALUES(?,?,?)')
      .run(id, this.offset(id) + Buffer.byteLength(line) + 1, line)
  }
  private insertMessage(id: string, m: Message) {
    this.db
      .prepare('INSERT INTO task_messages VALUES(?,?,?)')
      .run(id, m.seq, JSON.stringify(m))
  }
  private record(t: Job, event: string, note?: string) {
    t.updated_at = now()
    const line = t.updated_at + ' ' + event
    const { messages, activity, ...data }: Job & Partial<FullJob> = t
    this.write(data)
    if (note) {
      const initial = t.created_at + ' ' + note
      this.append(t.id, initial)
      activity?.push(initial)
    }
    this.append(t.id, line)
    activity?.push(line)
    return t
  }
  save(t: Job, event: string) {
    return this.transaction(() => this.record(t, event))
  }
  create(
    path: string,
    exact: boolean,
    kind: string,
    instructions: string,
    session = false,
  ) {
    const dir = workspace(path, exact)
    const note = exact ? undefined : syncClone(dir)
    const t: FullJob = {
      id: randomUUID(),
      assistant,
      workspace: dir,
      ...(!exact && { managed: true }),
      kind,
      instructions,
      session,
      created_at: now(),
      updated_at: now(),
      epoch: 1,
      state: 'created',
      result: null,
      messages: [],
      activity: [],
      seen: 0,
    }
    return this.wake(t, note)
  }
  private pending = new Set<Promise<NotifyResult>>()
  async drain() {
    if (!this.pending.size) return
    const timeout = setTimeout(() => this.dispatchAbort.abort(), 2000)
    try {
      await Promise.allSettled(this.pending)
    } finally {
      clearTimeout(timeout)
    }
  }
  private dispatchAbort = new AbortController()
  wake(t: Job, note?: string) {
    const { request, done } = this.startWake(t, note)
    this.pending.add(done)
    void done
      .finally(() => this.pending.delete(done))
      .catch((e) => console.error('Wake status update failed', e.message))
    return request
  }
  async wakeAndWait(t: Job) {
    const { done } = this.startWake(t)
    const result = await done
    const outcome = result.delivered ? 'delivered' : 'failed'
    return {
      state: this.info(t.id).state,
      wake: { outcome, reason: result.reason },
    }
  }
  private startWake(t: Job, note?: string) {
    if (terminal(t.state)) throw Error('Task closed')
    const key = randomUUID()
    this.transaction(() => {
      if (t.wakeId) {
        const current = this.info(t.id)
        if (terminal(current.state)) throw Error('Task closed')
        Object.assign(t, current)
      }
      t.wakeId = key
      if (t.state !== 'accepted') {
        t.state = this.notify ? 'wake_requested' : 'created'
        if (this.notify) t.wake_requested_at = now()
        delete t.wake_delivered_at
      }
      this.record(
        t,
        this.notify ? 'wake_requested' : 'manual wake required',
        note,
      )
    })
    const done = this.notify
      ? this.deliver(t, key, this.notify)
      : Promise.resolve({ delivered: false, reason: 'manual' })
    const request = {
      task_id: t.id,
      state: t.state,
      task: t,
      wake: {
        outcome: 'pending',
        reason: this.notify ? 'requested' : 'manual',
      },
      wake_message: this.notify
        ? 'MCP event task.dispatched queued'
        : 'No event dispatcher configured. Ask Dot to call get_assignment',
      next_step: 'task_get',
    }
    return { request, done }
  }
  private async deliver(t: Job, key: string, notify: Notify) {
    let result: NotifyResult
    try {
      result = await notify(t, this.dispatchAbort.signal)
    } catch {
      result = { delivered: false, reason: 'dispatch_error' }
    }
    this.transaction(() => {
      const current = this.info(t.id)
      if (current.wakeId !== key || terminal(current.state)) return
      const event = result.delivered ? 'wake_delivered' : 'wake_failed'
      if (current.state === 'wake_requested') {
        current.state = event
        if (result.delivered) current.wake_delivered_at = now()
      }
      this.record(current, event + ' (' + result.reason + ')')
    })
    return result
  }
  message(t: Job, actor: string, text: string) {
    if (t.state !== 'accepted') throw Error('Task not accepted')
    return this.transaction(() => {
      const seq =
        Number(
          this.db
            .prepare('SELECT max(seq) AS n FROM task_messages WHERE task=?')
            .get(t.id)!.n,
        ) + 1
      const message = { seq, actor, text, at: now() }
      this.insertMessage(t.id, message)
      this.record(t, actor + ' message')
      if ('messages' in t && Array.isArray(t.messages)) t.messages.push(message)
      return seq
    })
  }
  cancel(id: string, session = false) {
    const t = this.get(id)
    if (session && !t.session) throw Error('Not a session')
    if (terminal(t.state)) throw Error('Task closed')
    t.state = 'cancelled'
    return this.save(t, t.state)
  }
  claim() {
    return this.transaction(() => {
      const row =
        this.db
          .prepare(
            "SELECT data FROM tasks WHERE state='accepted' ORDER BY rowid LIMIT 1",
          )
          .get() ??
        this.db
          .prepare(
            `SELECT data FROM tasks WHERE (state NOT IN (${closed}))=1 ORDER BY rowid LIMIT 1`,
          )
          .get()
      if (!row) return { task: null }
      const t = this.full(JSON.parse(String(row.data)))
      const resumed = t.state === 'accepted'
      if (!resumed) t.accepted_at = now()
      t.state = 'accepted'
      t.seen = t.messages.length
      this.record(t, resumed ? 'resumed' : 'accepted')
      const rules = this.getRules()
      const checks = this.listChecks(t.workspace).map((c) => c.name)
      return {
        task: t,
        resumed,
        access: t.kind === 'edit' ? 'read_write' : 'read_only',
        ...(rules.text || rules.branch ? { rules } : {}),
        ...(checks.length ? { checks } : {}),
      }
    })
  }
  setCheck(
    workspacePath: string,
    name: string,
    argv: string[],
    timeoutSecs = 120,
  ): CheckDef {
    if (!name.trim() || !argv.length) throw Error('Invalid check definition')
    const ws = normWorkspace(workspacePath)
    const timeout_secs = Math.min(Math.max(Math.trunc(timeoutSecs), 1), 3600)
    this.db
      .prepare(
        'INSERT INTO checks VALUES (?,?,?,?) ON CONFLICT(workspace, name) DO UPDATE SET argv=excluded.argv, timeout_secs=excluded.timeout_secs',
      )
      .run(ws, name, JSON.stringify(argv), timeout_secs)
    return { workspace: ws, name, argv, timeout_secs }
  }
  listChecks(workspacePath: string): CheckDef[] {
    const ws = normWorkspace(workspacePath)
    return this.db
      .prepare(
        'SELECT workspace, name, argv, timeout_secs FROM checks WHERE workspace=? ORDER BY name',
      )
      .all(ws)
      .map((r) => ({
        workspace: String(r.workspace),
        name: String(r.name),
        argv: JSON.parse(String(r.argv)) as string[],
        timeout_secs: Number(r.timeout_secs),
      }))
  }
  getCheck(workspacePath: string, name: string): CheckDef | null {
    const ws = normWorkspace(workspacePath)
    const r = this.db
      .prepare(
        'SELECT workspace, name, argv, timeout_secs FROM checks WHERE workspace=? AND name=?',
      )
      .get(ws, name)
    if (!r) return null
    return {
      workspace: String(r.workspace),
      name: String(r.name),
      argv: JSON.parse(String(r.argv)) as string[],
      timeout_secs: Number(r.timeout_secs),
    }
  }
  removeCheck(workspacePath: string, name: string): boolean {
    const ws = normWorkspace(workspacePath)
    const info = this.db
      .prepare('DELETE FROM checks WHERE workspace=? AND name=?')
      .run(ws, name)
    return Number(info.changes) > 0
  }
  getRules(): Rules {
    const rows = this.db.prepare('SELECT key, value FROM rules').all()
    const map = new Map(rows.map((r) => [String(r.key), String(r.value)]))
    return {
      text: map.get('text') ?? null,
      branch: map.get('branch') ?? null,
    }
  }
  setRules(patch: { text?: string | null; branch?: string | null }): Rules {
    const put = (key: string, val: string | null | undefined) => {
      if (val === undefined) return
      if (val === null || !val.trim()) {
        this.db.prepare('DELETE FROM rules WHERE key=?').run(key)
      } else {
        if (key === 'text' && Buffer.byteLength(val) > 8192)
          throw Error('Rules text exceeds 8 KiB')
        this.db
          .prepare(
            'INSERT INTO rules VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
          )
          .run(key, val.trim())
      }
    }
    put('text', patch.text)
    put('branch', patch.branch)
    return this.getRules()
  }
}
