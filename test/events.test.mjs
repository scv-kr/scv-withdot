import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
  readdirSync,
  readFileSync,
  statSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { EventHub } from '../dist/events.js'
import { Tasks } from '../dist/tasks.js'

function scratch(t) {
  const home = mkdtempSync(join(tmpdir(), 'dot-events-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  return home
}
const secret = 'whsec_' + Buffer.alloc(32, 1).toString('base64')
const url = 'https://example.invalid/events'
const delivery = { mode: 'webhook', url, secret }
const subscribe = { name: 'task.dispatched', delivery }
function cli(home, args, status = 202) {
  const mock = `globalThis.fetch=async () => {
    await new Promise(r=>setTimeout(r,80))
    console.error('callback finished')
    return new Response('',{status:${status}})
  }`
  return spawnSync(
    process.execPath,
    [
      '--import',
      'data:text/javascript,' + encodeURIComponent(mock),
      join(process.cwd(), 'dist/index.js'),
      ...args,
    ],
    { cwd: home, encoding: 'utf8', env: { HOME: home, PATH: process.env.PATH } },
  )
}
test('setup and help are offline and do not initialize state', (t) => {
  const home = scratch(t)
  for (const arg of ['setup', '--help', '-h', 'help']) {
    const result = cli(home, [arg])
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /events status/)
  }
  assert.deepEqual(readdirSync(home), [])
})
test('CLI waits for delivery on wake and send, preserving messages on delivery failure', async (t) => {
  const home = scratch(t),
    dir = join(home, '.scv-withdot')
  mkdirSync(dir, { mode: 0o700 })
  writeFileSync(
    join(dir, 'subscriptions.json'),
    JSON.stringify({
      subscriptions: [
        {
          id: 'one',
          url,
          secret,
          expires: Date.now() + 3600000,
          revision: '1',
        },
      ],
    }),
    { mode: 0o600 },
  )
  const db = new Tasks(join(dir, 'tasks.sqlite'))
  const id = (await db.create(home, true, 'review', 'test')).task_id
  const wake = cli(home, ['task', 'wake', id])
  assert.equal(wake.status, 0, wake.stderr)
  assert.match(wake.stderr, /callback finished/)
  assert.equal(db.get(id).state, 'wake_delivered')
  assert.equal(JSON.parse(wake.stdout).wake.outcome, 'delivered')
  await db.claim()
  const send = cli(home, ['task', 'send', id, 'owner message'], 400)
  assert.match(send.stderr, /callback finished/)
  assert.notEqual(send.status, 0)
  assert.equal(JSON.parse(send.stdout).wake.outcome, 'failed')
  assert.equal(db.get(id).messages.length, 1)
  assert.equal(db.get(id).state, 'accepted')
  assert.match(db.get(id).activity.at(-1), /wake_failed/)
})
test('two event hubs preserve cursor order across migration, reopen and retention', async (t) => {
  const home = scratch(t),
    file = join(home, 'subscriptions.json')
  writeFileSync(
    file,
    JSON.stringify({
      base: 6,
      events: [{ cursor: '7', data: { taskId: 'old' } }],
    }),
    { mode: 0o600 },
  )
  const a = new EventHub(file),
    b = new EventHub(file)
  await a.dispatch({ id: 'one', kind: 'review' })
  await b.dispatch({ id: 'two', kind: 'review' })
  const poll = await a.handleRpc('events/poll', {})
  assert.deepEqual(
    poll.events.map((e) => e.data.taskId),
    ['old', 'one', 'two'],
  )
  assert.equal(poll.cursor, '9')
  assert.equal(new EventHub(file).status().cursor, '9')
  assert.equal(statSync(join(home, 'events.sqlite')).mode & 0o077, 0)
  const mem = new EventHub()
  for (let i = 0; i < 502; i++)
    await mem.dispatch({ id: String(i), kind: 'review' })
  const page = await mem.handleRpc('events/poll', { cursor: '1', limit: 1 })
  assert.equal(page.truncated, true)
  assert.equal(page.cursor, '3')
  assert.equal(page.events[0].data.taskId, '2')
  assert.equal(mem.status().retained_events, 500)
})
test('renewal is visible across processes and survives an in-flight 410', async (t) => {
  const file = join(scratch(t), 'subscriptions.json')
  const a = new EventHub(file),
    b = new EventHub(file)
  let finish
  t.mock.method(globalThis, 'fetch', async (_url, opts) => {
    const body = JSON.parse(opts.body)
    if (body.challenge) return Response.json({ challenge: body.challenge })
    return new Promise((resolve) => {
      finish = resolve
    })
  })
  const sub = await a.handleRpc('events/subscribe', {
    ...subscribe,
    ttlMs: 3600000,
  })
  const first = b.status().subscriptions[0]
  assert.equal(first.expires, sub.refreshBefore)
  assert.equal(first.expiring_soon, true)
  assert.ok(!JSON.stringify(first).includes(secret))
  const pending = a.dispatch({ id: 'one', kind: 'review' })
  await b.handleRpc('events/subscribe', subscribe)
  finish(new Response(null, { status: 410 }))
  await pending
  const renewed = a.status().subscriptions[0]
  assert.ok(renewed.renewed_at)
  assert.equal(renewed.expiring_soon, false)
  await b.handleRpc('events/unsubscribe', { id: sub.id })
  assert.equal(a.status().subscriptions.length, 0)
  assert.equal(new EventHub(file).status().subscriptions.length, 0)
})

test('late delivery cannot reopen cancellation or supersede a newer wake', async (t) => {
  const pending = []
  const db = new Tasks(
    ':memory:',
    () => new Promise((resolve) => pending.push(resolve)),
  )
  const { task_id: id } = await db.create(scratch(t), true, 'review', 'task')
  const latest = db.wakeAndWait(db.info(id))
  pending.shift()({ delivered: true, reason: 'older' })
  await new Promise((r) => setImmediate(r))
  assert.equal(db.info(id).state, 'wake_requested')
  db.cancel(id)
  pending.shift()({ delivered: true, reason: 'late' })
  await latest
  assert.equal(db.info(id).state, 'cancelled')
  assert.match(db.get(id).activity.at(-1), /cancelled/)
})

test('unclaimed duration and first claim latency survive reload and resume', async (t) => {
  const dir = scratch(t),
    file = join(dir, 'tasks.sqlite')
  const db = new Tasks(file, async () => ({ delivered: true, reason: 'ok' }))
  const { task_id: id } = await db.create(dir, true, 'review', 'task')
  await new Promise((r) => setImmediate(r))
  const info = db.info(id)
  assert.equal(db.updates(id).task.stale_wake, false)
  info.wake_delivered_at = new Date(Date.now() - 301000).toISOString()
  db.save(info, 'elapsed')
  const other = new Tasks(file)
  assert.equal(other.list('active', 1, true)[0].stale_wake, true)
  assert.ok(db.updates(id).task.unclaimed_secs >= 300)
  const accepted = (await other.claim()).task.accepted_at
  assert.ok(accepted)
  assert.equal((await db.claim()).task.accepted_at, accepted)
  const after = db.updates(id).task
  assert.equal(after.stale_wake, undefined)
  assert.equal(
    after.delivery_to_claim_ms,
    Date.parse(accepted) - Date.parse(info.wake_delivered_at),
  )
})

test('invalid legacy events roll back and corrected data can migrate', (t) => {
  const file = join(scratch(t), 'subscriptions.json')
  writeFileSync(file, JSON.stringify({ events: [{ cursor: '2' }] }), {
    mode: 0o600,
  })
  assert.throws(() => new EventHub(file), /cursor/)
  writeFileSync(file, JSON.stringify({ events: [{ cursor: '1' }] }))
  assert.equal(new EventHub(file).status().cursor, '1')
  writeFileSync(file, '{}')
  assert.equal(new EventHub(file).status().cursor, '1')
})

test('CLI reports no subscription without reporting successful delivery', async (t) => {
  const home = scratch(t),
    dir = join(home, '.scv-withdot')
  mkdirSync(dir, { mode: 0o700 })
  const db = new Tasks(join(dir, 'tasks.sqlite'))
  const id = (await db.create(home, true, 'review', 'test')).task_id
  const wake = cli(home, ['task', 'wake', id])
  assert.equal(wake.status, 2)
  assert.equal(JSON.parse(wake.stdout).wake.reason, 'no_subscription')
  assert.equal(db.info(id).state, 'wake_failed')
  const status = JSON.parse(cli(home, ['events', 'status']).stdout)
  assert.equal(status.warning, 'no_active_subscription')
  assert.equal(status.cursor, '1')
})

test('tool refresh notice is emitted once per changed revision and persists in CLI status', (t) => {
  const home = scratch(t),
    dir = join(home, '.scv-withdot')
  mkdirSync(dir, { mode: 0o700 })
  const open = () => new EventHub(join(dir, 'subscriptions.json'))
  const status = () =>
    JSON.parse(cli(home, ['events', 'status']).stdout).tool_refresh
  assert.equal(status().server_version, null)
  assert.equal(open().serverStarted('0.1.3', '0.1.1'), null)
  assert.equal(open().serverStarted('0.1.4', '0.1.1'), null)
  assert.equal(status().last_notice, null)
  const notice = open().serverStarted('0.1.7', '0.1.6')
  assert.match(notice, /0\.1\.4.*0\.1\.7/)
  assert.match(notice, /재연결/)
  assert.equal(open().serverStarted('0.1.7', '0.1.6'), null)
  assert.equal(status().last_notice.message, notice)
  assert.equal(status().server_version, '0.1.7')
  assert.equal(open().serverStarted('0.1.8', '0.1.6'), null)
  assert.equal(status().last_notice.message, notice)
  assert.ok(open().serverStarted('0.1.9', '0.1.9'))
})

test('shutdown waits for pending MCP delivery and its database update', async (t) => {
  const dir = scratch(t)
  let release
  const tasks = new Tasks(
    join(dir, 'tasks.sqlite'),
    () =>
      new Promise((resolve) => {
        release = resolve
      }),
  )
  const { task_id } = await tasks.create(dir, true, 'review', 'test')
  const drained = tasks.drain()
  release({ delivered: true, reason: 'test' })
  await drained
  assert.equal(tasks.status(task_id).state, 'wake_delivered')
})

test(
  'shutdown cancels a stalled webhook and records failure',
  { timeout: 4000 },
  async (t) => {
    const hub = new EventHub()
    let attempts = 0
    t.mock.method(globalThis, 'fetch', async (_url, opts) => {
      const body = JSON.parse(opts.body)
      if (body.challenge) return Response.json({ challenge: body.challenge })
      attempts++
      return new Promise((_, reject) =>
        opts.signal.addEventListener('abort', () => reject(opts.signal.reason)),
      )
    })
    await hub.handleRpc('events/subscribe', subscribe)
    const tasks = new Tasks(':memory:', (job, signal) =>
      hub.dispatch(job, signal),
    )
    const { task_id } = await tasks.create(scratch(t), true, 'review', 'test')
    await tasks.drain()
    assert.equal(attempts, 1)
    assert.equal(tasks.status(task_id).state, 'wake_failed')
  },
)

test('a busy wake status write retries without dispatching another event', async t => {
  const dir = scratch(t)
  const file = join(dir, 'tasks.sqlite')
  const blocker = new DatabaseSync(file)
  t.after(() => blocker.close())
  let deliveries = 0
  const tasks = new Tasks(file, async () => {
    deliveries++
    blocker.exec('BEGIN IMMEDIATE')
    const timer = setTimeout(() => blocker.exec('ROLLBACK'), 100)
    t.after(() => clearTimeout(timer))
    return { delivered: true, reason: 'ok' }
  })
  const { task_id } = await tasks.create(dir, true, 'review', 'test')
  await tasks.drain()
  assert.equal(deliveries, 1)
  assert.equal(tasks.status(task_id).state, 'wake_delivered')
})

test('a locked event store yields and records one dispatch after release', async t => {
  const dir = scratch(t)
  const hub = new EventHub(join(dir, 'subscriptions.json'))
  const lock = new DatabaseSync(join(dir, 'events.sqlite'))
  t.after(() => lock.close())
  lock.exec('BEGIN IMMEDIATE')
  const release = setTimeout(() => lock.exec('ROLLBACK'), 80)
  t.after(() => clearTimeout(release))
  const pending = hub.dispatch({ id: 'queued', kind: 'review' })
  assert.deepEqual(await pending, { delivered: false, reason: 'no_subscription' })
  const page = await hub.handleRpc('events/poll', {})
  assert.deepEqual(page.events.map(e => e.data.taskId), ['queued'])
})

test('installed tool revision notifies a previous Dot client exactly once', () => {
  const hub = new EventHub()
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)))
  hub.serverStarted('0.1.4', '0.1.1')
  assert.match(hub.serverStarted(pkg.version, pkg.dotToolsChangedIn), /재연결/)
  assert.equal(hub.serverStarted(pkg.version, pkg.dotToolsChangedIn), null)
})

test('offline guide covers client setup, permissions, task creation and recovery', t => {
  const home = scratch(t)
  const help = cli(home, ['--help']).stdout
  assert.match(help, /github:scv-kr\/scv-withdot setup/)
  const guide = cli(home, ['setup']).stdout
  for (const term of ['command = npx', 'DOT_PUBLIC_ORIGIN', 'DOT_ALLOW_SHELL',
    'DOT_ALLOW_CHECKS', 'DOT_LOCK_REGISTRATION', 'approvalKey', 'task.dispatched',
    'get_assignment', 'task_create', 'workspace_exact', 'wake_failed', 'task wake'])
    assert.ok(guide.includes(term), term)
  assert.deepEqual(readdirSync(home), [])
})

test('manual wake clears the previous dispatch timestamp', async t => {
  const dir = scratch(t)
  const file = join(dir, 'tasks.sqlite')
  const sender = new Tasks(file, async () => ({ delivered: true, reason: 'ok' }))
  const { task_id } = await sender.create(dir, true, 'review', 'test')
  await sender.drain()
  assert.ok(sender.info(task_id).wake_requested_at)
  const manual = new Tasks(file)
  manual.wake(manual.info(task_id))
  assert.equal(sender.info(task_id).wake_requested_at, undefined)
})

test('a busy subscription cleanup does not resend a rejected webhook', async t => {
  const dir = scratch(t)
  const hub = new EventHub(join(dir, 'subscriptions.json'))
  const lock = new DatabaseSync(join(dir, 'events.sqlite'))
  t.after(() => lock.close())
  let attempts = 0
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    const { challenge } = JSON.parse(options.body)
    if (challenge) return Response.json({ challenge })
    if (++attempts === 1) {
      lock.exec('BEGIN IMMEDIATE')
      const release = setTimeout(() => lock.exec('ROLLBACK'), 80)
      t.after(() => clearTimeout(release))
    }
    return new Response(null, { status: 410 })
  })
  await hub.handleRpc('events/subscribe', subscribe)
  await hub.dispatch({ id: 'once', kind: 'review' })
  assert.equal(attempts, 1)
  assert.equal(hub.status().subscriptions.length, 0)
})
