import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  readFileSync,
  symlinkSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Tasks } from '../dist/tasks.js'
import { developer, remote } from '../dist/mcp.js'

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dot-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}
async function connect(t, server) {
  const [a, b] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'test', version: '1' })
  await server.connect(b)
  await client.connect(a)
  t.after(() => client.close())
  return async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args })
    if (r.isError) throw Error(r.content[0].text)
    return r.structuredContent
  }
}
test('task_create explains bad workspaces and leaves no partial checkout', async (t) => {
  const dir = scratch(t)
  const tasks = new Tasks(':memory:')
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'pipe' })
  const missing = join(dir, 'missing')
  await assert.rejects(
    () => tasks.create(missing, false, 'review', 'x'),
    { message: 'Workspace does not exist: ' + missing },
  )
  const file = join(dir, 'file.txt')
  writeFileSync(file, 'x')
  await assert.rejects(
    () => tasks.create(file, false, 'review', 'x'),
    { message: 'Workspace is not a directory: ' + file },
  )
  const plain = join(dir, 'plain')
  mkdirSync(plain)
  await assert.rejects(
    () => tasks.create(plain, false, 'review', 'x'),
    { message: 'Not a Git working tree: ' + plain },
  )
  const noOrigin = join(dir, 'no-origin')
  mkdirSync(noOrigin)
  git(noOrigin, 'init', '-q')
  await assert.rejects(
    () => tasks.create(noOrigin, false, 'review', 'x'),
    {
      message:
        'No origin remote for project ' +
        noOrigin +
        '; set workspace_exact to use the directory as is',
    },
  )
  const broken = join(dir, 'broken')
  mkdirSync(broken)
  git(broken, 'init', '-q')
  git(broken, 'remote', 'add', 'origin', join(dir, 'gone.git'))
  await assert.rejects(
    () => tasks.create(broken, false, 'review', 'x'),
    /^Error: git clone failed for .*gone\.git: fatal: /,
  )
  assert.deepEqual(readdirSync(join(broken, '.scv-withdot')), ['.gitignore'])
  assert.deepEqual(tasks.all(), [])
})
test('a stale writer cannot reopen a cancelled task', async (t) => {
  const dir = scratch(t)
  const file = join(dir, 'tasks.sqlite')
  const tasks = new Tasks(file)
  const other = new Tasks(file)
  const id = (await tasks.create(dir, true, 'review', 'test')).task_id
  const stale = (await tasks.claim()).task
  other.cancel(id)
  assert.throws(() => tasks.message(stale, 'owner', 'late'), /Task changed/)
  assert.equal(tasks.get(id).state, 'cancelled')
})

test('two writers append in order and stale completion cannot discard new messages', async (t) => {
  const dir = scratch(t)
  const file = join(dir, 'tasks.sqlite')
  const a = new Tasks(file)
  const b = new Tasks(file)
  const id = (await a.create(dir, true, 'review', 'test')).task_id
  await a.claim()
  const first = a.get(id)
  const second = b.get(id)
  assert.equal(a.message(first, 'owner', 'one'), 1)
  assert.equal(b.message(second, 'owner', 'two'), 2)
  first.state = 'completed'
  assert.throws(() => a.save(first, 'done'), /Task changed/)
  assert.deepEqual(a.get(id).messages.map(m => m.text), ['one', 'two'])
  assert.equal(b.get(id).state, 'accepted')
})

test('contended SQLite writes yield and append exactly once', async t => {
  const dir = scratch(t)
  const file = join(dir, 'tasks.sqlite')
  const tasks = new Tasks(file)
  const id = (await tasks.create(dir, true, 'review', 'lock')).task_id
  await tasks.claim()
  const call = await connect(t, developer(tasks))
  const blocker = spawn(process.execPath, ['--input-type=module', '-e', `
    import { DatabaseSync } from 'node:sqlite'
    const db = new DatabaseSync(process.argv[1])
    db.exec('BEGIN IMMEDIATE')
    console.log('locked')
    setTimeout(() => db.exec('ROLLBACK'), 600)
  `, file])
  t.after(() => blocker.kill())
  await once(blocker.stdout, 'data')
  const sending = call('task_send', { id, text: 'exactly once' })
  const first = await Promise.race([
    sending.then(() => 'write'),
    new Promise(resolve => setTimeout(() => resolve('timer'), 50)),
  ])
  assert.equal((await sending).seq, 1)
  assert.equal(first, 'timer')
  assert.deepEqual(tasks.get(id).messages.map(m => m.text), ['exactly once'])
})

test('two project CLIs isolate tasks and rules while Dot claims one queue', { timeout: 15000 }, async t => {
  const home = scratch(t)
  const a = join(home, 'alpha')
  const b = join(home, 'alpha-other')
  const sub = join(a, 'sub')
  mkdirSync(sub, { recursive: true })
  mkdirSync(b)
  execFileSync('git', ['init', '-q'], { cwd: a })
  const bin = join(process.cwd(), 'dist/index.js')
  const env = { SCV_AUTO_UPDATE: '0', HOME: home, PATH: '/usr/bin:/bin', DOT_LOCAL_PORT: '0', DOT_PUBLIC_ORIGIN: 'https://example.invalid' }
  const cli = (cwd, ...args) => execFileSync(process.execPath, [bin, ...args], { cwd, env, encoding: 'utf8' })
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js')
  async function open(cwd) {
    const client = new Client({name: 'project', version: '1'})
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [bin], cwd, env, stderr: 'pipe' }))
    t.after(() => client.close())
    return async (name, args = {}) => {
      const r = await client.callTool({ name, arguments: args })
      if (r.isError) throw Error(r.content[0].text)
      return r.structuredContent
    }
  }
  const [left, right] = await Promise.all([open(sub), open(b)])
  const create = (call, workspace) => call('task_create', {
    assistant: 'dot', workspace, workspace_exact: true, kind: 'review', instructions: workspace,
  })
  const first = await create(left, a)
  const second = await create(right, b)
  const id = first.task_id
  assert.deepEqual((await left('task_list')).tasks.map(x => x.id), [id])
  assert.deepEqual((await right('task_list', {summary:true})).tasks.map(x => x.id), [second.task_id])
  for (const [name, args] of [
    ['task_get', { id }], ['task_get', { id, updates_only: true }],
    ['task_cancel', { id }], ['task_wake', { id }], ['task_send', { id, text: 'no' }],
    ['session', { action: 'close', id }],
  ]) await assert.rejects(right(name, args), /Unknown task/)
  await assert.rejects(create(right, a), /project/)
  assert.match(cli(a, 'task', 'list'), new RegExp(id))
  assert.doesNotMatch(cli(b, 'task', 'list'), new RegExp(id))
  cli(a, 'rules', 'set', '--text', 'A', '--branch', 'alpha')
  cli(b, 'rules', 'set', '--text', 'B')
  assert.deepEqual(JSON.parse(cli(sub, 'rules', 'show')), {text:'A', branch:'alpha'})
  assert.deepEqual(JSON.parse(cli(b, 'rules', 'show')), {text:'B', branch:null})
  const queue = new Tasks(join(home, '.scv-withdot', 'tasks.sqlite'))
  const agent = await connect(t, remote(queue))
  assert.equal((await agent('get_assignment')).rules.text, 'A')
  assert.equal((await agent('get_assignment')).task.id, id)
  await assert.rejects(right('task_send', {id, text:'no'}), /Unknown task/)
  await left('task_cancel', {id})
  const next = await agent('get_assignment')
  assert.equal(next.task.id, second.task_id)
  assert.equal(next.rules.text, 'B')
  const result = await agent('submit_result', { task_id: second.task_id, summary: 'done' })
  assert.equal(result.branch_warning, undefined)
  assert.equal((await right('task_get', { id: second.task_id })).state, 'completed')
  await assert.rejects(left('task_get', { id: second.task_id }), /Unknown task/)
})

test('v1 project backfill preserves history and keeps global rules dormant', async t => {
  const home = scratch(t)
  const file = join(home, 'tasks.sqlite')
  const a = join(home, 'a')
  const b = join(home, 'b')
  const sub = join(a, 'sub')
  const managed = join(b, '.scv-withdot', 'dot')
  mkdirSync(sub, { recursive: true })
  mkdirSync(managed, { recursive: true })
  execFileSync('git', ['init', '-q'], { cwd: a })
  const db = new DatabaseSync(file)
  db.exec(`
    CREATE TABLE tasks(id TEXT PRIMARY KEY,data TEXT NOT NULL,state TEXT NOT NULL,summary TEXT);
    CREATE TABLE rules(key TEXT PRIMARY KEY,value TEXT NOT NULL);
    INSERT INTO rules VALUES('text','legacy');
    CREATE TABLE task_activity(task TEXT, end_byte INTEGER, line TEXT);
    CREATE TABLE task_messages(task TEXT, seq INTEGER, data TEXT);
    PRAGMA user_version=1;
  `)
  for (const [id, workspace] of [['first', sub], ['second', managed]]) {
    const job = { id, workspace, state: 'created', instructions: id }
    db.prepare('INSERT INTO tasks VALUES (?,?,?,?)').run(id, JSON.stringify(job), job.state, JSON.stringify(job))
  }
  const [left, right] = await Promise.all([Tasks.open(file, a), Tasks.open(file, b)])
  assert.deepEqual(left.list().map(t => t.id), ['first'])
  assert.deepEqual(right.list().map(t => t.id), ['second'])
  assert.throws(() => right.status('first'), /Unknown task/)
  assert.equal(left.getRules().text, null)
  assert.equal(right.getRules().text, null)
  left.setRules({text:'new'})
  assert.equal(right.getRules().text, null)
  assert.equal(db.prepare('SELECT value FROM rules').get().value, 'legacy')
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
  db.close()
})

test('queue metrics expose position without other project details and warn after 15 minutes', async t => {
  const dir = scratch(t)
  const file = join(dir, 'tasks.sqlite')
  const a = join(dir, 'alpha')
  const b = join(dir, 'beta')
  mkdirSync(a)
  mkdirSync(b)
  const left = await Tasks.open(file, a)
  const right = await Tasks.open(file, b)
  const first = await left.create(a, true, 'review', 'private')
  const second = await right.create(b, true, 'review', 'later')
  const queue = new Tasks(file)
  await queue.claim()
  const at = Date.parse(left.info(first.task_id).updated_at)
  const clock = t.mock.method(Date, 'now', () => at + 899999)
  assert.equal(left.updates(first.task_id).task.stalled, false)
  clock.mock.mockImplementation(() => at + 900000)
  assert.equal(left.list('active', 1, true)[0].stalled, true)
  const page = right.updates(second.task_id)
  assert.equal(page.task.queue_position, 2)
  assert.equal(page.task.waiting_reason, 'assistant_busy')
  assert.ok(page.task.waiting_secs >= 0)
  assert.ok(!JSON.stringify(page).includes(first.task_id))
  assert.ok(!JSON.stringify(page).includes(a))
  assert.equal(left.info(first.task_id).state, 'accepted')
  left.cancel(first.task_id)
  assert.equal(right.list()[0].queue_position, 1)
})

test('project move restores accepted work, rules and checks without merging existing projects', async t => {
  const home = scratch(t)
  const old = join(home,'before')
  const current = join(home,'after')
  const conflict = join(home,'conflict')
  mkdirSync(old)
  mkdirSync(conflict)
  const bin = join(process.cwd(), 'dist/index.js')
  const cli = (cwd, ...args) => execFileSync(process.execPath,[bin,...args],{
    cwd, encoding:'utf8', env:{SCV_AUTO_UPDATE:'0',HOME:home,PATH:'/usr/bin:/bin'},stdio:'pipe',
  })
  cli(old,'rules','set','--text','keep')
  cli(old,'check','set','--workspace',old,'--name','test','--','echo','ok')
  const file = join(home,'.scv-withdot/tasks.sqlite')
  const tasks = await Tasks.open(file,old)
  const id = (await tasks.create(old,true,'edit','move')).task_id
  const queue = new Tasks(file)
  await queue.claim()
  cli(conflict,'rules','set','--text','existing')
  assert.throws(() => cli(conflict,'project','move','--from',old), /exists/)
  renameSync(old,current)
  assert.throws(() => cli(conflict,'project','move','--from',old), /conflict/i)
  const moved = JSON.parse(cli(current,'project','move','--from',old))
  assert.equal(moved.tasks,1)
  assert.equal(JSON.parse(cli(current,'rules','show')).text,'keep')
  const resumed = await queue.claim()
  assert.equal(resumed.task.workspace,current)
  assert.equal(resumed.task.id,id)
  assert.deepEqual(resumed.checks,['test'])
  assert.equal(resumed.rules.text,'keep')
  assert.equal(JSON.parse(cli(current,'task','cancel',id)).state,'cancelled')
  assert.throws(() => tasks.get(id), /Unknown task/)
})

test('successful remote reads clear idle warnings without adding history', async t => {
  const dir = scratch(t)
  const tasks = new Tasks(':memory:')
  const {task_id} = await tasks.create(dir, true, 'review', 'inspect')
  const agent = await connect(t, remote(tasks))
  await agent('get_assignment')
  const job = tasks.get(task_id)
  const later = Date.parse(job.updated_at) + 910000
  t.mock.method(Date, 'now', () => later)
  assert.equal(tasks.updates(task_id).task.stalled, true)
  await agent('list_dir', {task_id})
  assert.equal(tasks.updates(task_id).task.stalled, false)
  assert.deepEqual(tasks.get(task_id).activity, job.activity)
})

test('moving a project keeps nested repository checks with their own project', async t => {
  const dir = scratch(t)
  const file = join(dir, 'tasks.sqlite')
  const old = join(dir, 'before')
  const target = join(dir, 'after')
  const sub = join(old, 'sub')
  for (const path of [old, sub]) {
    mkdirSync(path)
    execFileSync('git', ['init', '-q'], { cwd: path })
  }
  const parent = await Tasks.open(file, old)
  const nested = await Tasks.open(file, sub)
  parent.setCheck(old, 'parent', ['echo'])
  nested.setCheck(sub, 'nested', ['echo'])
  nested.setRules({text:'nested'})
  renameSync(old, target)
  const moved = await Tasks.open(file, target)
  assert.equal((await moved.moveProject(old)).checks, 1)
  assert.equal(nested.listChecks(sub)[0].name, 'nested')
  const child = await Tasks.open(file, join(target,'sub'))
  assert.equal((await child.moveProject(sub)).checks, 1)
  assert.equal(child.getRules().text, 'nested')
})
test('CLI subcommands for rules, check, and task', async (t) => {
  const home = scratch(t)
  const ws = join(home, 'repo')
  mkdirSync(ws)
  const run = (...args) =>
    execFileSync(process.execPath, [join(process.cwd(), 'dist/index.js'), ...args], {
      cwd: ws,
      env: { ...process.env, SCV_AUTO_UPDATE: '0', HOME: home },
      encoding: 'utf8',
    })

  const setRules = JSON.parse(
    run('rules', 'set', '--text', 'be concise', '--branch', 'main'),
  )
  assert.equal(setRules.text, 'be concise')
  assert.equal(setRules.branch, 'main')

  const showRules = JSON.parse(run('rules', 'show'))
  assert.equal(showRules.text, 'be concise')

  const setCheck = JSON.parse(
    run('check', 'set', '--workspace', ws, '--name', 'unit', '--', 'echo', 'hi'),
  )
  assert.equal(setCheck.name, 'unit')
  assert.deepEqual(setCheck.argv, ['echo', 'hi'])

  const listChecks = JSON.parse(run('check', 'list', '--workspace', ws))
  assert.equal(listChecks.length, 1)

  const removed = JSON.parse(
    run('check', 'remove', '--workspace', ws, '--name', 'unit'),
  )
  assert.equal(removed.removed, true)

  assert.match(run('task', 'list'), /No tasks/)
})
test('claim, review restrictions, updates, completion, session and cancellation', async (t) => {
  const dir = scratch(t)
  const db = join(dir, 'work.sqlite')
  const tasks = new Tasks(db)
  const dev = await connect(t, developer(tasks))
  const agent = await connect(t, remote(tasks))
  const base = { assistant: 'dot', workspace: dir }
  const { task_id } = await dev('task_create', {
    ...base,
    kind: 'review',
    workspace_exact: true,
    instructions: 'review',
  })
  assert.equal((await agent('get_assignment')).task.id, task_id)
  await assert.rejects(
    agent('write_file', { task_id, path: 'file', content: 'x' }),
    /Read only/,
  )
  await assert.rejects(dev('session', { action: 'close', id: task_id }))
  await dev('task_send', { id: task_id, text: 'note' })
  const reply = await agent('post_message', { task_id, text: 'working' })
  assert.equal(reply.owner_updates[0].text, 'note')
  const { next_cursor } = await dev('task_get', { id: task_id })
  await agent('submit_result', { task_id, summary: 'done' })
  const done = await dev('task_get', { id: task_id, after: next_cursor })
  assert.equal(done.result.summary, 'done')
  assert.equal(done.messages.length, 0)
  assert.equal(new Tasks(db).get(task_id).state, 'completed')
  const session = await dev('session', { ...base, action: 'open' })
  const id = session.task_id
  await agent('get_assignment')
  symlinkSync('/tmp', join(dir, 'outside'))
  for (const path of ['../x', 'outside/x', '.git/config', '.env']) {
    await assert.rejects(
      agent('write_file', { task_id: id, path, content: 'bad' }),
      /Restricted/,
    )
  }
  await agent('write_file', {
    task_id: id,
    path: 'src/example',
    content: 'abc',
  })
  await agent('edit_file', {
    task_id: id,
    path: 'src/example',
    old: 'b',
    new: 'd',
  })
  assert.equal(readFileSync(join(dir, 'src/example'), 'utf8'), 'adc')
  await dev('session', { action: 'close', id })
  await assert.rejects(agent('list_dir', { task_id: id }), /not claimed/)
})
test('migration replaces legacy indexes atomically', (t) => {
  const file = join(scratch(t), 'tasks.sqlite')
  const db = new DatabaseSync(file)
  db.exec(`CREATE TABLE tasks(id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE INDEX tasks_state ON tasks(json_extract(data,'$.state'));
    CREATE INDEX tasks_active ON tasks((json_extract(data,'$.state') NOT IN ('completed','failed','cancelled')));`)
  const job = { id: 'old', state: 'accepted', activity: ['old'], messages: [{ seq: 1 }, { seq: 1 }] }
  db.prepare('INSERT INTO tasks VALUES (?,?)').run(job.id, JSON.stringify(job))
  assert.throws(() => new Tasks(file), /UNIQUE/)
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 0)
  assert.deepEqual(JSON.parse(db.prepare('SELECT data FROM tasks').get().data), job)
  job.messages.pop()
  db.prepare('UPDATE tasks SET data=?').run(JSON.stringify(job))
  const tasks = new Tasks(file)
  assert.deepEqual(tasks.get(job.id), job)
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 2)
  assert.equal(db.prepare('SELECT count(*) AS n FROM task_messages').get().n, 1)
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
  db.close()
})
