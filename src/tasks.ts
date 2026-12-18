import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { DatabaseSync } from 'node:sqlite'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { lstat } from 'node:fs/promises'
import { isManagedClone, projectRoot, serialized, syncClone, workspace } from './workspace.js'

const now = () => new Date(Date.now()).toISOString()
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
export async function retryBusy<T>(run: () => T, signal?: AbortSignal): Promise<T> {
  const deadline = performance.now() + 5000
  for (let wait = 5; ; wait = Math.min(wait * 2, 50)) {
    signal?.throwIfAborted()
    try {
      return run()
    } catch (error) {
      const remaining = deadline - performance.now()
      if ((error as { errcode?: number }).errcode !== 5 || remaining <= 0) throw error
      await delay(Math.min(wait, remaining), undefined, { signal })
    }
  }
}

function resultHead(summary: unknown) {
  return String(summary ?? '').slice(0, 300).replace(/[\uD800-\uDBFF]$/, '') || null
}

function parseSummary(data: unknown) {
  const value = JSON.parse(String(data))
  value.result_head = resultHead(value.result_head)
  return value
}

export class Tasks {
  private db: DatabaseSync
  constructor(
    file: string,
    private notify?: Notify,
    private project?: string,
  ) {
    this.db = new DatabaseSync(file)
    this.db.exec('PRAGMA busy_timeout=0')
    try {
      if (this.db.prepare('PRAGMA user_version').get()!.user_version !== 2)
        this.transaction(() => this.migrate())
    } catch (error) {
      this.db.close()
      throw error
    }
  }
  static async open(file: string, project?: string, notify?: Notify) {
    const tasks = await retryBusy(() => new Tasks(file, notify, project))
    const missing = await retryBusy(() => tasks.db.prepare(
      "SELECT DISTINCT json_extract(data, '$.workspace') AS path FROM tasks WHERE project IS NULL",
    ).all())
    for (const row of missing) {
      if (typeof row.path !== 'string') continue
      const path = row.path
      const root = await projectRoot(path).catch(() =>
        isManagedClone(path) ? dirname(dirname(path)) : path,
      )
      await retryBusy(() => tasks.db.prepare(
        "UPDATE tasks SET project=? WHERE project IS NULL AND json_extract(data, '$.workspace')=?",
      ).run(root, path))
    }
    return tasks
  }
  private migrate() {
    const version = this.db.prepare('PRAGMA user_version').get()!.user_version
    if (version === 2) return
    if (version !== 0 && version !== 1) throw Error('Unsupported task database version')
    if (version === 0) this.migrateHistory()
    this.db.exec(`
      ALTER TABLE tasks ADD COLUMN project TEXT;
      CREATE INDEX IF NOT EXISTS owner_messages ON task_messages(task,seq)
        WHERE json_extract(data,'$.actor')='owner';
      CREATE INDEX tasks_project ON tasks(project);
      CREATE TABLE project_rules(project TEXT PRIMARY KEY, text TEXT, branch TEXT);
      PRAGMA user_version=2;
    `)
  }
  private migrateHistory() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS checks(workspace TEXT NOT NULL, name TEXT NOT NULL, argv TEXT NOT NULL, timeout_secs INTEGER NOT NULL, PRIMARY KEY(workspace, name));
      CREATE TABLE IF NOT EXISTS rules(key TEXT PRIMARY KEY, value TEXT NOT NULL);
      DROP INDEX IF EXISTS tasks_state;
      DROP INDEX IF EXISTS tasks_active;
      ALTER TABLE tasks ADD COLUMN state TEXT NOT NULL DEFAULT 'created';
      ALTER TABLE tasks ADD COLUMN summary TEXT;
      CREATE TABLE task_messages(task TEXT, seq INTEGER, data TEXT NOT NULL, PRIMARY KEY(task,seq)) WITHOUT ROWID;
      CREATE TABLE task_activity(task TEXT, end_byte INTEGER, line TEXT NOT NULL, PRIMARY KEY(task,end_byte)) WITHOUT ROWID;
    `)
    const next = this.db.prepare(
      'SELECT rowid, id, data FROM tasks WHERE rowid>? ORDER BY rowid LIMIT 1',
    )
    let cursor = 0
    for (let row; (row = next.get(cursor));) {
      cursor = Number(row.rowid)
      const { messages, activity, ...job } = JSON.parse(
        String(row.data),
      ) as FullJob
      if (row.id !== job.id) throw Error('Task id mismatch')
      if (isManagedClone(job.workspace ?? '') &&
          /^\S+ clone (updated|up to date|kept:|not updated:)/.test(activity[0] ?? ''))
        job.managed = true
      this.write(job, true)
      for (const m of messages) this.insertMessage(job.id, m)
      for (const line of activity) this.append(job.id, line)
    }
    this.db.exec(`
      CREATE INDEX tasks_state ON tasks(state);
      CREATE INDEX tasks_active ON tasks((state NOT IN (${closed})));
      PRAGMA user_version=1;
    `)
  }
  private revisions = new WeakMap<Job, number>()
  private changes = new AbortController()
  get changeSignal() {
    return this.changes.signal
  }
  dataVersion() {
    return this.db.prepare('PRAGMA data_version').get()!.data_version
  }
  private written = false
  private transaction<T>(run: () => T, write = true): T {
    this.db.exec(write ? 'BEGIN EXCLUSIVE' : 'BEGIN')
    this.written = false
    try {
      const value = run()
      this.db.exec('COMMIT')
      if (this.written) {
        this.changes.abort()
        this.changes = new AbortController()
      }
      return value
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
  }
  private write(t: Job, legacy = false) {
    this.written = true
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
      result_head: resultHead(result?.summary),
      needs_reply: false,
    }
    if (legacy) {
      this.db.prepare('UPDATE tasks SET data=?,state=?,summary=? WHERE id=?')
        .run(JSON.stringify(t), state, JSON.stringify(summary), id)
      return
    }
    this.db
      .prepare(
        `INSERT INTO tasks(id,data,state,summary,project) VALUES(?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET data=excluded.data,state=excluded.state,summary=excluded.summary`,
      )
      .run(id, JSON.stringify(t), state, JSON.stringify(summary), this.project ?? null)
  }
  private queue() {
    const rows = this.db.prepare(`
      SELECT id,state FROM tasks WHERE (state NOT IN (${closed}))=1
      ORDER BY (state='accepted') DESC, rowid`).all()
    return {
      busy: rows[0]?.state === 'accepted',
      positions: new Map(rows.map((row, index) => [String(row.id), index + 1])),
    }
  }
  metrics(t: Job, queue = this.queue()) {
    if (terminal(t.state) || !t.created_at) return wakeMetrics(t)
    const queue_position = queue.positions.get(t.id)
    const seconds = (date: string) => Math.max(0, Math.floor((Date.now() - Date.parse(date)) / 1000))
    if (t.state === 'accepted') {
      const idle_secs = seconds(t.updated_at)
      return { ...wakeMetrics(t), queue_position, idle_secs, stalled: idle_secs >= 900 }
    }
    return {
      ...wakeMetrics(t),
      queue_position,
      waiting_secs: seconds(t.created_at),
      waiting_reason: queue.busy ? 'assistant_busy' : queue_position === 1 ? 'awaiting_claim' : 'queued',
    }
  }
  list(state?: string, limit = 0, summary = false) {
    const queue = this.queue()
    const group = state === 'active' || state === 'terminal'
    const where = group
      ? `WHERE (state NOT IN (${closed}))=${state === 'active' ? 1 : 0}`
      : state
        ? 'WHERE state=?'
        : ''
    const scope = this.project ? (where ? ' AND project=?' : 'WHERE project=?') : ''
    const fields = summary
      ? 'summary AS value'
      : `data AS value,
      (SELECT json_group_array(json(data) ORDER BY seq) FROM task_messages WHERE task=tasks.id) AS messages,
      (SELECT json_group_array(line ORDER BY end_byte) FROM task_activity WHERE task=tasks.id) AS activity`
    return this.db
      .prepare(
        `SELECT ${fields} FROM tasks ${where} ${scope} ORDER BY rowid DESC LIMIT ?`,
      )
      .all(
        ...(state && !group ? [state] : []),
        ...(this.project ? [this.project] : []),
        limit > 0 && Number.isSafeInteger(limit) ? limit : -1,
      )
      .reverse()
      .map((row) => {
        const value = summary ? parseSummary(row.value) : JSON.parse(String(row.value))
        Object.assign(value, this.metrics(value, queue))
        return summary
          ? value
          : {
              ...value,
              messages: JSON.parse(String(row.messages)),
              activity: JSON.parse(String(row.activity)),
            }
      })
  }
  private taskRow(fields: string, id: string) {
    const scope = this.project ? ' AND project=?' : ''
    const row = this.db.prepare(`SELECT ${fields} FROM tasks WHERE id=?${scope}`)
      .get(id, ...(this.project ? [this.project] : []))
    if (!row) throw Error('Unknown task')
    return row
  }
  status(id: string) {
    const row = this.taskRow('state', id)
    const state = String(row.state)
    return { id, state, result: terminal(state) ? this.info(id).result : null }
  }
  info(id: string): Job {
    const row = this.taskRow(`data,
      (SELECT max(end_byte) FROM task_activity WHERE task=tasks.id) AS revision`, id)
    const job = JSON.parse(String(row.data))
    this.revisions.set(job, Number(row.revision))
    return job
  }
  all() {
    return this.list()
  }
  private full(t: Job): FullJob {
    return Object.assign(t, {
      messages: this.messages(t.id, 0),
      activity: this.lines(t.id, 0).map((row) => String(row.line)),
    })
  }
  get(id: string) {
    return this.transaction(() => this.full(this.info(id)), false)
  }
  private messages(id: string, start: number, limit = -1): Message[] {
    return this.db
      .prepare(
        'SELECT data FROM task_messages WHERE task=? AND seq>? ORDER BY seq LIMIT ?',
      )
      .all(id, start, limit)
      .map((r) => JSON.parse(String(r.data)))
  }
  private unread(t: Job, limit = 32) {
    const rows = this.db.prepare(`SELECT data FROM task_messages WHERE task=? AND seq>?
      AND json_extract(data,'$.actor')='owner' ORDER BY seq LIMIT ?`)
      .iterate(t.id, t.seen, limit + 1)
    const messages: Message[] = []
    let bytes = 2
    for (const row of rows) {
      const data = String(row.data)
      bytes += Buffer.byteLength(data) + (messages.length ? 1 : 0)
      if (messages.length === limit || (messages.length > 0 && bytes > 65536))
        return { messages, more: true }
      messages.push(JSON.parse(data))
    }
    return { messages, more: false }
  }
  hasUpdates(t: Job) {
    return this.unread(t, 1).messages.length > 0
  }
  deliverUpdates(id: string, event?: string, signal?: AbortSignal) {
    if (!event) {
      if (signal?.aborted) return { owner_updates: [] }
      const job = this.info(id)
      if (Date.now() - Date.parse(job.updated_at) < 1000 && !this.hasUpdates(job))
        return { owner_updates: [] }
    }
    return this.transaction(() => {
      const current = this.info(id)
      if (current.state !== 'accepted') return { owner_updates: [] }
      if (event) this.record(current, event)
      if (signal?.aborted) return { owner_updates: [] }
      const { messages, more } = this.unread(current)
      if (messages.length) {
        current.seen = messages.at(-1)!.seq
        this.record(current, 'updates delivered')
      } else if (!event) {
        current.updated_at = now()
        this.write(current)
      }
      return { owner_updates: messages, ...(more && { more_owner_updates: true }) }
    })
  }
  private lastMessage(id: string) {
    return Number(this.db.prepare(
      'SELECT max(seq) AS n FROM task_messages WHERE task=?',
    ).get(id)!.n)
  }
  private lines(id: string, start: number, limit = -1) {
    return this.db
      .prepare(
        'SELECT end_byte,line FROM task_activity WHERE task=? AND end_byte>? ORDER BY end_byte LIMIT ?',
      )
      .all(id, start, limit)
  }
  private offset(id: string) {
    return Number(
      this.db
        .prepare('SELECT max(end_byte) AS n FROM task_activity WHERE task=?')
        .get(id)!.n,
    )
  }
  private summary(id: string) {
    const row = this.taskRow('summary', id)
    return parseSummary(row.summary)
  }
  updates(
    id: string,
    after = { activity: 0, messages: 0 },
    limit = 32,
    activityLimit = -1,
    updatesOnly = false,
  ) {
    return this.transaction(() => {
      const info = updatesOnly ? this.summary(id) : this.info(id)
      const task = { ...info, ...this.metrics(info) }
      const rows = this.lines(id, after.activity, activityLimit < 0 ? -1 : activityLimit + 1)
      const moreActivity = activityLimit >= 0 && rows.length > activityLimit
      if (moreActivity) rows.pop()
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
        more: more || moreActivity,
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
      const initial = t.updated_at + ' ' + note
      this.append(t.id, initial)
      activity?.push(initial)
    }
    this.append(t.id, line)
    this.revisions.set(t, this.offset(t.id))
    activity?.push(line)
    return t
  }
  save(t: Job, event: string) {
    return this.transaction(() => {
      if (this.revisions.get(t) !== this.offset(t.id))
        throw Error('Task changed. Reload before retrying.')
      return this.record(t, event)
    })
  }
  async create(
    path: string,
    exact: boolean,
    kind: string,
    instructions: string,
    session = false,
    signal?: AbortSignal,
  ) {
    const dir = await workspace(path, exact, signal, this.project)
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
    return retryBusy(() => this.wake(t), signal)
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
  wake(t: Job) {
    const { request, done } = this.startWake(t)
    this.pending.add(done)
    void done
      .finally(() => this.pending.delete(done))
      .catch((e) => console.error('Wake status update failed', e.message))
    return request
  }
  async wakeAndWait(t: Job) {
    const { done } = await retryBusy(() => this.startWake(t))
    const result = await done
    const outcome = result.delivered ? 'delivered' : 'failed'
    return {
      state: await retryBusy(() => this.info(t.id).state),
      wake: { outcome, reason: result.reason },
    }
  }
  private startWake(t: Job) {
    if (terminal(t.state)) throw Error('Task closed')
    const key = randomUUID()
    this.transaction(() => {
      if (this.revisions.has(t)) {
        const current = this.info(t.id)
        if (terminal(current.state)) throw Error('Task closed')
        Object.assign(t, current)
      }
      t.wakeId = key
      if (t.state !== 'accepted') {
        t.state = this.notify ? 'wake_requested' : 'created'
        if (this.notify) t.wake_requested_at = now()
        else delete t.wake_requested_at
        delete t.wake_delivered_at
      }
      this.record(t, this.notify ? 'wake_requested' : 'manual wake required')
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
    await retryBusy(() => this.transaction(() => {
      const current = this.info(t.id)
      if (current.wakeId !== key || terminal(current.state)) return
      const event = result.delivered ? 'wake_delivered' : 'wake_failed'
      if (current.state === 'wake_requested') {
        current.state = event
        if (result.delivered) current.wake_delivered_at = now()
      }
      this.record(current, event + ' (' + result.reason + ')')
    }))
    return result
  }
  message(t: Job, actor: string, text: string) {
    if (t.state !== 'accepted') throw Error('Task not accepted')
    return this.transaction(() => {
      const latest = this.info(t.id)
      if (latest.state !== 'accepted') throw Error('Task changed. Reload before retrying.')
      Object.assign(t, latest)
      const seq = this.lastMessage(t.id) + 1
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
  private nextJob(): Job | null {
    const row = this.db.prepare(
      "SELECT data FROM tasks WHERE state='accepted' ORDER BY rowid LIMIT 1",
    ).get() ?? this.db.prepare(
      `SELECT data FROM tasks WHERE (state NOT IN (${closed}))=1 ORDER BY rowid LIMIT 1`,
    ).get()
    return row ? JSON.parse(String(row.data)) : null
  }
  async claim(compact = false, knownId?: string, limit = 32, signal?: AbortSignal) {
    return serialized('dot:claim', async () => {
      const candidate = await retryBusy(() => this.nextJob(), signal)
      if (!candidate) return { task: null }
      const note = candidate.managed && candidate.state !== 'accepted'
        ? await syncClone(candidate.workspace, signal)
        : undefined
      return retryBusy(() => this.accept(candidate, note, compact, knownId, limit), signal)
    })
  }
  private accept(candidate: Job, note: string | undefined, compact: boolean, knownId: string | undefined, limit: number) {
    return this.transaction(() => {
      const info = this.nextJob()
      if (!info || candidate.id !== info.id || candidate.workspace !== info.workspace)
        throw Error('Assignment changed. Call get_assignment again.')
      const resumed = info.state === 'accepted'
      const page = compact ? this.unread(info, limit) : undefined
      const t = page
        ? Object.assign(info, { messages: page.messages })
        : this.full(info)
      const seen = page ? page.messages.at(-1)?.seq ?? t.seen : this.lastMessage(t.id)
      if (!resumed || seen !== t.seen) {
        if (!resumed) t.accepted_at = now()
        t.state = 'accepted'
        t.seen = seen
        this.record(t, resumed ? 'resumed' : 'accepted', resumed ? undefined : note)
      }
      if (resumed && !this.revisions.has(t))
        this.revisions.set(t, this.offset(t.id))
      const { instructions, ...withoutInstructions } = t
      const rules = this.getRules(t.id)
      const checks = this.listChecks(t.workspace).map((c) => c.name)
      return {
        task: compact && resumed && knownId === t.id ? withoutInstructions : t,
        ...(page && { more: page.more }),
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
    const ws = workspacePath
    const timeout_secs = Math.min(Math.max(Math.trunc(timeoutSecs), 1), 3600)
    this.db
      .prepare(
        'INSERT INTO checks VALUES (?,?,?,?) ON CONFLICT(workspace, name) DO UPDATE SET argv=excluded.argv, timeout_secs=excluded.timeout_secs',
      )
      .run(ws, name, JSON.stringify(argv), timeout_secs)
    return { workspace: ws, name, argv, timeout_secs }
  }
  listChecks(workspacePath: string): CheckDef[] {
    const ws = workspacePath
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
    const ws = workspacePath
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
    const ws = workspacePath
    const info = this.db
      .prepare('DELETE FROM checks WHERE workspace=? AND name=?')
      .run(ws, name)
    return Number(info.changes) > 0
  }
  async moveProject(path: string) {
    if (!this.project || !isAbsolute(path)) throw Error('Expected an absolute previous project path')
    const from = resolve(path)
    const to = this.project
    if (from === '/' || from === to || to.startsWith(from + '/'))
      throw Error('Invalid project move')
    try {
      await lstat(from)
      throw Error('Previous project path still exists')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    const remap = (workspace: string) => {
      const suffix = relative(from, workspace)
      if (suffix === '..' || suffix.startsWith('../') || isAbsolute(suffix))
        throw Error('Workspace outside previous project')
      return join(to, suffix)
    }
    const checkPaths = () => this.db.prepare(`
      SELECT DISTINCT workspace FROM checks
      WHERE workspace=? OR instr(workspace,?)=1 OR workspace=? OR instr(workspace,?)=1
      ORDER BY workspace`).all(from, from + '/', to, to + '/').map(row => String(row.workspace))
    const paths = await retryBusy(checkPaths)
    const workspaces: string[] = []
    for (const path of paths) {
      const source = path === from || path.startsWith(from + '/')
      const target = source ? remap(path) : path
      const root = await projectRoot(target).catch(error => {
        if (error.code !== 'ENOENT') throw error
        return to
      })
      if (root !== to) continue
      if (!source) throw Error('Project conflict at destination')
      workspaces.push(path)
    }
    return retryBusy(() => this.transaction(() => {
      const hasTasks = this.db.prepare('SELECT 1 FROM tasks WHERE project=? LIMIT 1')
      const hasRules = this.db.prepare('SELECT 1 FROM project_rules WHERE project=?')
      if (hasTasks.get(to) || hasRules.get(to))
        throw Error('Project conflict at destination')
      if (JSON.stringify(checkPaths()) !== JSON.stringify(paths))
        throw Error('Check registrations changed. Retry project move.')
      const rows = this.db.prepare('SELECT data FROM tasks WHERE project=?').all(from)
      if (!rows.length && !hasRules.get(from) && !workspaces.length)
        throw Error('Unknown previous project')
      for (const row of rows) {
        const job: Job = JSON.parse(String(row.data))
        job.workspace = remap(job.workspace)
        this.record(job, 'project moved')
      }
      this.db.prepare('UPDATE tasks SET project=? WHERE project=?').run(to, from)
      const rules = this.db.prepare('UPDATE project_rules SET project=? WHERE project=?').run(to, from)
      let movedChecks = 0
      for (const old of workspaces) {
        movedChecks += Number(this.db.prepare('UPDATE checks SET workspace=? WHERE workspace=?')
          .run(remap(old), old).changes)
      }
      return { tasks: rows.length, rules: Number(rules.changes), checks: movedChecks }
    }))
  }
  getRules(id?: string): Rules {
    const project = id ? this.taskRow('project', id).project : this.project
    const row = this.db.prepare('SELECT text, branch FROM project_rules WHERE project=?')
      .get(project ?? '')
    return {
      text: row?.text == null ? null : String(row.text),
      branch: row?.branch == null ? null : String(row.branch),
    }
  }
  setRules(patch: { text?: string | null; branch?: string | null }): Rules {
    if (patch.text && Buffer.byteLength(patch.text) > 8192)
      throw Error('Rules text exceeds 8 KiB')
    return this.transaction(() => {
      const current = this.getRules()
      const text = patch.text === undefined ? current.text : patch.text?.trim() || null
      const branch = patch.branch === undefined ? current.branch : patch.branch?.trim() || null
      this.db.prepare(`INSERT INTO project_rules VALUES (?,?,?)
        ON CONFLICT(project) DO UPDATE SET text=excluded.text,branch=excluded.branch`)
        .run(this.project ?? '', text, branch)
      return { text, branch }
    })
  }
}
