import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  mkdirSync,
  existsSync,
  readFileSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Tasks } from '../dist/tasks.js'
import { developer, remote } from '../dist/mcp.js'

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dot-tools-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

async function connect(t, server) {
  const [a, b] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'test', version: '1' })
  await server.connect(b)
  await client.connect(a)
  t.after(() => client.close())
  return {
    client,
    call: async (name, args = {}) => {
      const r = await client.callTool({ name, arguments: args })
      if (r.isError) throw Error(r.content[0].text)
      return r.structuredContent
    },
  }
}

async function waitForFile(path) {
  for (let i = 0; i < 200; i++) {
    if (existsSync(path)) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.fail('Missing file ' + path)
}

test('checks keep serving requests and retain results across concurrent owner messages', async t => {
  const dir = scratch(t)
  const file = join(dir, 'tasks.sqlite')
  const tasks = new Tasks(file)
  const owner = new Tasks(file)
  const agent = await connect(t, remote(tasks, { allowChecks: true }))
  const task_id = (await tasks.create(dir, true, 'edit', 'work')).task_id
  await agent.call('get_assignment')
  tasks.setCheck(dir, 'demo', ['/bin/sh', '-c',
    'echo started > started; while [ ! -f proceed ]; do sleep .02; done; echo done'], 3)
  const running = agent.call('run_check', { task_id, name: 'demo' })
  await waitForFile(join(dir, 'started'))
  assert.ok((await agent.call('list_dir', { task_id })).entries.length)
  owner.message(owner.get(task_id), 'owner', 'new instructions')
  writeFileSync(join(dir, 'proceed'), 'yes')
  const result = await running
  assert.equal(result.exit_code, 0)
  assert.equal(result.stdout.trim(), 'done')
  assert.deepEqual(result.owner_updates.map(m => m.text), ['new instructions'])
  assert.equal(tasks.get(task_id).activity.filter(x => x.includes('check demo exit=0')).length, 1)
  assert.equal((await agent.call('get_assignment', { compact: true })).task.messages.length, 0)
})

test('task cancellation interrupts shell descendants without reopening the task', async t => {
  const dir = scratch(t)
  const file = join(dir, 'tasks.sqlite')
  const tasks = new Tasks(file)
  const owner = new Tasks(file)
  const agent = await connect(t, remote(tasks, { allowShell: true }))
  const task_id = (await tasks.create(dir, true, 'edit', 'work')).task_id
  await agent.call('get_assignment')
  const running = agent.call('run_command', {
    task_id, command: "(trap '' TERM; echo start > started; sleep 1.2; echo late > late) & wait",
  })
  await waitForFile(join(dir, 'started'))
  owner.cancel(task_id)
  const result = await running
  assert.equal(result.cancelled, true)
  assert.equal(result.timed_out, false)
  await new Promise(resolve => setTimeout(resolve, 1300))
  assert.equal(existsSync(join(dir, 'late')), false)
  assert.equal(owner.get(task_id).state, 'cancelled')
})

test('compact resume does not rewrite unchanged jobs and omits only known instructions', async t => {
  const dir = scratch(t)
  const tasks = new Tasks(':memory:')
  const agent = await connect(t, remote(tasks))
  const id = (await tasks.create(dir, true, 'review', 'instructions')).task_id
  await agent.call('get_assignment')
  const initial = tasks.get(id)
  await agent.call('get_assignment', { compact: true })
  await agent.call('get_assignment')
  assert.deepEqual(tasks.get(id), initial)
  const same = await agent.call('get_assignment', { compact: true, known_task_id: id })
  assert.equal(same.task.instructions, undefined)
  tasks.cancel(id)
  await tasks.create(dir, true, 'review', 'different')
  const next = await agent.call('get_assignment', { compact: true, known_task_id: id })
  assert.equal(next.task.instructions, 'different')
})

test('unread pages advance only delivered messages and keep submission blocked', async t => {
  const dir = scratch(t)
  const tasks = new Tasks(':memory:')
  const agent = await connect(t, remote(tasks))
  const task_id = (await tasks.create(dir, true, 'review', 'work')).task_id
  const job = (await tasks.claim()).task
  for (let i = 0; i < 100; i++) tasks.message(job, 'owner', 'x'.repeat(4096))
  const first = await agent.call('get_assignment', { compact: true })
  assert.ok(first.task.messages.length <= 32)
  assert.ok(Buffer.byteLength(JSON.stringify(first.task.messages)) <= 65536)
  assert.equal(first.more, true)
  const second = await agent.call('list_dir', { task_id })
  assert.equal(second.more_owner_updates, true)
  await assert.rejects(agent.call('submit_result', { task_id, summary: 'done' }), /owner updates/)
  const seq = [...first.task.messages, ...second.owner_updates].map(m => m.seq)
  while (seq.length < 100) {
    const page = await agent.call('get_assignment', { compact: true, message_limit: 7 })
    assert.ok(page.task.messages.length > 0 && page.task.messages.length <= 7)
    seq.push(...page.task.messages.map(m => m.seq))
    assert.equal(page.more, seq.length < 100)
  }
  assert.deepEqual(seq, Array.from({ length: 100 }, (_, i) => i + 1))
  await agent.call('submit_result', { task_id, summary: 'done' })
})

test('a disconnect stops the command and leaves undelivered updates unread', async t => {
  const dir = scratch(t)
  const tasks = new Tasks(':memory:')
  const shutdown = new AbortController()
  const worker = await connect(t, remote(tasks, { allowShell: true, signal: shutdown.signal }))
  const other = await connect(t, remote(tasks, { allowShell: true }))
  const task_id = (await tasks.create(dir, true, 'edit', 'work')).task_id
  const job = (await tasks.claim()).task
  const running = worker.call('run_command', { task_id, command: 'echo hello > ready; sleep 2' })
  await waitForFile(join(dir, 'ready'))
  await assert.rejects(other.call('submit_result', { task_id, summary: 'done' }), /still running/)
  tasks.message(job, 'owner', 'please check')
  shutdown.abort()
  assert.equal((await running).cancelled, true)
  const next = await other.call('get_assignment', { compact: true })
  assert.deepEqual(next.task.messages.map(m => m.text), ['please check'])
  assert.equal(next.task.state, 'accepted')
})

test('a command timeout releases the task for another command', async t => {
  const dir = scratch(t)
  const tasks = new Tasks(':memory:')
  const agent = await connect(t, remote(tasks, { allowShell: true }))
  const task_id = (await tasks.create(dir, true, 'edit', 'work')).task_id
  await tasks.claim()
  const result = await agent.call('run_command', { task_id, command: 'sleep 3', timeout_secs: 1 })
  assert.equal(result.timed_out, true)
  assert.equal(result.exit_code, 124)
  const after = await agent.call('run_command', { task_id, command: 'echo next' })
  assert.equal(after.stdout.trim(), 'next')
})

test('a slow git operation does not stall other workspace requests', async t => {
  const dir = scratch(t)
  const tasks = new Tasks(':memory:')
  const task_id = (await tasks.create(dir, true, 'review', 'git')).task_id
  await tasks.claim()
  const agent = await connect(t, remote(tasks))
  writeFileSync(join(dir, 'git'), '#!/bin/sh\necho yes > running\n/bin/sleep 0.6\necho ok > finished\necho status\n', { mode: 0o700 })
  const previous = process.env.PATH
  t.after(() => { process.env.PATH = previous })
  process.env.PATH = dir
  const status = agent.call('git', { task_id, action: 'status' })
  await waitForFile(join(dir, 'running'))
  const list = await agent.call('list_dir', { task_id })
  assert.ok(list.entries.some(e => e.path === 'running'))
  const finishedEarly = existsSync(join(dir, 'finished'))
  assert.match((await status).output, /status/)
  assert.equal(finishedEarly, false)
})

test('search yields before finishing and concurrent edits keep both changes', async t => {
  const dir = scratch(t)
  const tasks = new Tasks(':memory:')
  const task_id = (await tasks.create(dir, true, 'edit', 'files')).task_id
  await tasks.claim()
  const agent = await connect(t, remote(tasks))
  for (let i = 0; i < 150; i++) writeFileSync(join(dir, String(i)), 'alpha beta')
  const searching = agent.call('search_files', { task_id, query: 'absent' })
  const first = await Promise.race([
    searching.then(() => 'search'),
    new Promise(resolve => setImmediate(() => resolve('tick'))),
  ])
  assert.deepEqual((await searching).matches, [])
  assert.equal(first, 'tick')
  await Promise.all(['alpha', 'beta'].map(old => agent.call('edit_file', {
    task_id, path: '1', old, new: old.toUpperCase(),
  })))
  const out = await agent.call('read_files', { task_id, paths: ['1', '2'] })
  assert.deepEqual(out.files.map(f => f.content), ['ALPHA BETA', 'alpha beta'])
})

test('busy result storage retries only the database write, never the command', async t => {
  const dir = scratch(t)
  const file = join(dir, 'tasks.sqlite')
  const tasks = new Tasks(file)
  const task_id = (await tasks.create(dir, true, 'edit', 'once')).task_id
  await tasks.claim()
  const other = new DatabaseSync(file)
  t.after(() => other.close())
  const agent = await connect(t, remote(tasks, { allowShell: true }))
  const running = agent.call('run_command', {
    task_id,
    command: 'echo run >> count; while [ ! -f release ]; do sleep .02; done; echo done > done',
    timeout_secs: 3,
  })
  await waitForFile(join(dir, 'count'))
  other.exec('BEGIN IMMEDIATE')
  try {
    writeFileSync(join(dir, 'release'), '')
    await waitForFile(join(dir, 'done'))
    await new Promise(resolve => setTimeout(resolve, 150))
  } finally {
    other.exec('ROLLBACK')
  }
  assert.equal((await running).exit_code, 0)
  assert.equal(readFileSync(join(dir, 'count'), 'utf8'), 'run\n')
  assert.equal(tasks.get(task_id).activity.filter(line => line.includes('command exit=0')).length, 1)
})

test('search and glob find files after 5000 entries and resume within one file', async t => {
  const dir = scratch(t)
  for (let i = 0; i < 5000; i++) writeFileSync(join(dir, 'a' + i), '')
  mkdirSync(join(dir, 'nested'))
  writeFileSync(join(dir, 'nested/target.txt'), 'find\nfind\nfind')
  writeFileSync(join(dir, 'nested/target2.txt'), 'find')
  const tasks = new Tasks(':memory:')
  const task_id = (await tasks.create(dir, true, 'review', 'search')).task_id
  const agent = await connect(t, remote(tasks))
  await agent.call('get_assignment')
  const glob = { task_id, pattern: '**/*.txt', max_results: 1 }
  const first = await agent.call('glob_files', glob)
  assert.deepEqual(first.files, ['nested/target.txt'])
  assert.equal(first.truncated, true)
  const second = await agent.call('glob_files', { ...glob, cursor: first.next_cursor })
  assert.deepEqual(second.files, ['nested/target2.txt'])
  assert.equal(second.truncated, false)
  const search = { task_id, query: 'find', max_results: 2 }
  const a = await agent.call('search_files', search)
  assert.deepEqual(a.matches.map(m => m.line), [1, 2])
  assert.equal(a.truncated, true)
  const b = await agent.call('search_files', { ...search, cursor: a.next_cursor })
  assert.deepEqual(b.matches.map(m => m.line), [3, 1])
  assert.equal(b.truncated, false)
})

test('read_files returns inclusive UTF-8 line ranges from a large file', async t => {
  const dir = scratch(t)
  const tasks = new Tasks(':memory:')
  const task_id = (await tasks.create(dir, true, 'review', 'read')).task_id
  const agent = await connect(t, remote(tasks))
  await agent.call('get_assignment')
  writeFileSync(join(dir, 'large'), '한글\r\n'.repeat(150000) + '끝')
  const args = {task_id, paths: ['large'], start_line: 150000, end_line: 150001}
  const page = await agent.call('read_files', args)
  assert.equal(page.files[0].content, '한글\r\n끝')
  await assert.rejects(agent.call('read_files', {...args, end_line: 5}), /end_line/)
  await assert.rejects(agent.call('read_files', {...args, paths: ['.env']}), /Restricted/)
})

test('large diff pages reconstruct Git output and detect changes between pages', async t => {
  const dir = scratch(t)
  const git = (...args) => execFileSync('git', args, {cwd:dir, encoding:'utf8', maxBuffer: 3000000})
  git('init', '-q')
  writeFileSync(join(dir, 'file'), 'before\n')
  git('add','file')
  writeFileSync(join(dir, 'file'), '가나다라마바\n'.repeat(60000))
  const expected = git('diff')
  const tasks = new Tasks(':memory:')
  const task_id = (await tasks.create(dir, true, 'review', 'diff')).task_id
  const agent = await connect(t, remote(tasks))
  await agent.call('get_assignment')
  const args = {task_id, action:'diff'}
  const first = await agent.call('git', args)
  assert.equal(first.truncated, true)
  let page = first
  let out = page.output
  while (page.truncated) {
    assert.ok(page.next_cursor)
    page = await agent.call('git', {...args, cursor: page.next_cursor})
    assert.ok(Buffer.byteLength(page.output) <= 65536)
    out += page.output
    assert.ok(out.length <= expected.length)
  }
  assert.equal(out === expected, true)
  writeFileSync(join(dir, 'file'), 'changed')
  await assert.rejects(agent.call('git', {...args, cursor:first.next_cursor}), /changed/)
})

test('enqueue and resume leave the accepted checkout unchanged until the next claim', async t => {
  const dir = scratch(t)
  const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' })
  git('init', '-q', '-b', 'main')
  const commit = text => {
    writeFileSync(join(dir, 'sample'), text)
    git('add', 'sample')
    git('-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', text)
  }
  commit('first')
  git('remote', 'add', 'origin', dir)
  const file = join(dir, 'tasks.sqlite')
  const local = new Tasks(file)
  const queue = new Tasks(file)
  const first = await local.create(dir, false, 'review', 'first')
  const accepted = await queue.claim()
  const sample = join(accepted.task.workspace, 'sample')
  commit('second')
  const second = await local.create(dir, false, 'review', 'second')
  assert.equal(readFileSync(sample, 'utf8'), 'first')
  assert.equal((await queue.claim()).task.id, first.task_id)
  assert.equal(readFileSync(sample, 'utf8'), 'first')
  local.cancel(first.task_id)
  const claims = await Promise.all([queue.claim(), queue.claim()])
  assert.ok(claims.every(r => r.task.id === second.task_id))
  assert.deepEqual(claims.map(r => r.resumed), [false, true])
  assert.equal(readFileSync(sample, 'utf8'), 'second')
})

test('streamed search finds split UTF-8 matches, centers long lines and pages context', async t => {
  const dir = scratch(t)
  const tasks = new Tasks(':memory:')
  const task_id = (await tasks.create(dir, true, 'review', 'scan')).task_id
  const agent = await connect(t, remote(tasks))
  await agent.call('get_assignment')
  const prefix = '이전\r\n'
  const padding = 'x'.repeat(17 * 65536 - Buffer.byteLength(prefix) - 2)
  writeFileSync(join(dir, 'log'), prefix + padding + '한글찾기 tail\r\n사이\r\n한글찾기 two\n끝')
  const args = {task_id, query:'한글찾기', max_results:1, context_lines:1}
  const first = await agent.call('search_files', args)
  assert.equal(first.streamed_files, 1)
  assert.equal(first.scanned_files, 1)
  assert.equal(first.matches[0].line, 2)
  assert.match(first.matches[0].text, /한글찾기 tail/)
  assert.ok(first.matches[0].text.length <= 300)
  assert.deepEqual(first.matches[0].before, ['이전'])
  assert.deepEqual(first.matches[0].after, ['사이'])
  assert.equal(first.truncated, true)
  const second = await agent.call('search_files', {...args, cursor:first.next_cursor})
  assert.equal(second.matches[0].line, 4)
  assert.deepEqual(second.matches[0].before, ['사이'])
  assert.deepEqual(second.matches[0].after, ['끝'])
  assert.equal(second.truncated, false)
  const regex = await agent.call('search_files', {task_id, query:'한글.+ tail$', regex:true})
  assert.match(regex.matches[0].text, /한글찾기 tail/)
})

test('search detects BOM text, skips binary files, and respects restricted paths', async t => {
  const dir = scratch(t)
  const tasks = new Tasks(':memory:')
  const task_id = (await tasks.create(dir, true, 'review', 'scan')).task_id
  const agent = await connect(t, remote(tasks))
  await agent.call('get_assignment')
  const text = '\ufeff첫 줄\r\n찾기 😀'
  writeFileSync(join(dir, 'a'), Buffer.from(text, 'utf16le'))
  writeFileSync(join(dir, 'b'), Buffer.from(text, 'utf16le').swap16())
  writeFileSync(join(dir, 'c'), text)
  writeFileSync(join(dir, 'd'), '찾기\0binary')
  writeFileSync(join(dir, 'e'), '찾기\n' + 'x'.repeat(1200000) + '\0')
  writeFileSync(join(dir, '.env'), '찾기')
  symlinkSync(join(dir,'a'), join(dir,'link'))
  const result = await agent.call('search_files', {task_id, query:'찾기'})
  assert.deepEqual(result.matches.map(m => m.path), ['a','b','c'])
  assert.ok(result.matches.every(m => m.text === '찾기 😀' && m.line === 2))
  assert.equal(result.skipped_binary, 2)
  assert.equal(result.skipped_unreadable, 0)
  assert.equal(result.scanned_files, 3)
  assert.equal(result.streamed_files, 1)
  await assert.rejects(agent.call('search_files', {task_id, query:'찾기', path:'.env'}), /Restricted/)
})

test('literal search handles a line over 8 MiB and regex skips only the oversized line', async t => {
  const dir = scratch(t)
  const tasks = new Tasks(':memory:')
  const task_id = (await tasks.create(dir, true, 'review', 'scan')).task_id
  const agent = await connect(t, remote(tasks))
  await agent.call('get_assignment')
  const full = 'x'.repeat(8388608 - 4) + 'tail'
  writeFileSync(join(dir, 'huge'), full + '\r\n' + full + '!\ntail')
  const args = { task_id, query:'tail' }
  const plain = await agent.call('search_files', args)
  assert.deepEqual(plain.matches.map(m => m.line), [1,2,3])
  assert.ok(plain.matches.every(m => m.text.includes('tail')))
  assert.equal(plain.skipped_regex_lines, 0)
  const regex = await agent.call('search_files', {...args, regex:true})
  assert.deepEqual(regex.matches.map(m => m.line), [1,3])
  assert.equal(regex.skipped_regex_lines, 1)
})

test('an in-flight search can be cancelled while streaming one large file', async t => {
  const dir = scratch(t)
  const { searchFiles } = await import('../dist/workspace.js')
  writeFileSync(join(dir,'large'), 'log line\n'.repeat(1500000))
  const controller = new AbortController()
  const pending = searchFiles(dir, 'not found', '.', false, 50, controller.signal)
  const timer = setTimeout(() => controller.abort(), 10)
  t.after(() => clearTimeout(timer))
  await assert.rejects(pending, {name:'AbortError'})
})

test('unreadable files and directories do not hide matches from readable siblings', {
  skip: process.getuid?.() === 0,
}, async t => {
  const dir = scratch(t)
  const { chmodSync } = await import('node:fs')
  const { searchFiles } = await import('../dist/workspace.js')
  const blocked = join(dir, 'blocked')
  mkdirSync(blocked, { mode: 0o000 })
  writeFileSync(join(dir, 'unreadable'), 'needle', { mode: 0o000 })
  writeFileSync(join(dir, 'visible'), 'needle')
  let result
  try {
    result = await searchFiles(dir, 'needle')
  } finally {
    chmodSync(blocked, 0o700)
  }
  assert.deepEqual(result.matches.map(m => m.path), ['visible'])
  assert.equal(result.skipped_unreadable, 1)
  assert.equal(result.skipped_directories, 1)
})

test('UTF-16 stream decodes split surrogate pairs and CRLF without crossing files', async t => {
  const dir = scratch(t)
  const { searchFiles } = await import('../dist/workspace.js')
  const large = '\ufeff' + 'a'.repeat(32766) + '😀hit\r\n' + 'b'.repeat(600000)
  writeFileSync(join(dir, 'first'), Buffer.from(large, 'utf16le').swap16())
  writeFileSync(join(dir, 'second'), Buffer.from('header\r\nhit', 'utf16le'))
  writeFileSync(join(dir, 'third'), Buffer.from([0xff,0x33,0x68,0x69,0x74]))
  const out = await searchFiles(dir, 'hit', '.', false, 50, undefined, undefined, 1)
  assert.equal(out.skipped_binary, 1)
  assert.equal(out.streamed_files, 1)
  assert.equal(out.matches.length, 2)
  assert.match(out.matches[0].text, /😀hit$/)
  assert.deepEqual(out.matches[0].before, [])
  assert.deepEqual(out.matches[1].before, ['header'])
  assert.deepEqual(out.matches[1].after, [])
})
test('glob_files, search_files, git, run_check, rules, and opt-in run_command', async (t) => {
  const dir = scratch(t)
  const git = (...args) =>
    execFileSync('git', args, { cwd: dir, stdio: 'pipe' })
  git('init', '-b', 'feature')
  mkdirSync(join(dir, 'src'))
  mkdirSync(join(dir, 'node_modules/pkg'), { recursive: true })
  writeFileSync(join(dir, 'src/app.ts'), 'export const hello = "world"\n')
  writeFileSync(join(dir, 'README.md'), '# Demo\nhello world\n')
  writeFileSync(join(dir, '.env'), 'SECRET=123\n')
  writeFileSync(join(dir, 'cert.pem'), 'PRIVATE KEY\n')
  writeFileSync(join(dir, 'id_rsa'), 'SSH KEY\n')
  writeFileSync(join(dir, 'client_secret_1.json'), '{"secret":"x"}\n')
  mkdirSync(join(dir, '.scv-codegraph'))
  writeFileSync(join(dir, '.scv-codegraph/index.db'), 'hello\n')
  writeFileSync(join(dir, 'node_modules/pkg/index.js'), 'hello\n')
  symlinkSync('/tmp', join(dir, 'link'))
  git('add', 'src/app.ts', 'README.md')
  git(
    '-c',
    'user.name=test',
    '-c',
    'user.email=test@example.invalid',
    'commit',
    '-m',
    'init',
  )
  writeFileSync(join(dir, 'src/app.ts'), 'export const hello = "updated"\n')

  const db = join(dir, 'tasks.sqlite')
  const tasks = new Tasks(db)
  tasks.setRules({ text: 'Always summarize in Korean.', branch: 'main' })
  tasks.setCheck(dir, 'ok', [process.execPath, '-e', 'console.log("check-ok")'])

  const dev = await connect(t, developer(tasks))
  const agentDefault = await connect(t, remote(tasks))
  const agentChecks = await connect(t, remote(tasks, { allowChecks: true }))
  const agentShell = await connect(
    t,
    remote(tasks, { allowShell: true, allowChecks: true }),
  )

  const defaultTools = (await agentDefault.client.listTools()).tools.map(
    (x) => x.name,
  )
  assert.ok(defaultTools.includes('glob_files'))
  assert.ok(defaultTools.includes('search_files'))
  assert.ok(defaultTools.includes('git'))
  assert.ok(!defaultTools.includes('run_check'))
  assert.ok(!defaultTools.includes('run_command'))

  const checkTools = (await agentChecks.client.listTools()).tools.map(
    (x) => x.name,
  )
  assert.ok(checkTools.includes('run_check'))
  assert.ok(!checkTools.includes('run_command'))

  const shellTools = (await agentShell.client.listTools()).tools.map(
    (x) => x.name,
  )
  assert.ok(shellTools.includes('run_command'))
  assert.ok(shellTools.includes('run_check'))

  const rev = await dev.call('task_create', {
    assistant: 'dot',
    kind: 'review',
    workspace: dir,
    workspace_exact: true,
    instructions: 'inspect repo',
  })
  const claimed = await agentDefault.call('get_assignment')
  assert.equal(claimed.task.id, rev.task_id)
  assert.equal(claimed.rules.text, 'Always summarize in Korean.')
  assert.equal(claimed.rules.branch, 'main')
  assert.deepEqual(claimed.checks, ['ok'])

  const globbed = await agentDefault.call('glob_files', {
    task_id: rev.task_id,
    pattern: '**/*.ts',
  })
  assert.deepEqual(globbed.files, ['src/app.ts'])

  const searched = await agentDefault.call('search_files', {
    task_id: rev.task_id,
    query: 'hello',
  })
  assert.ok(searched.matches.some((m) => m.path === 'src/app.ts'))
  assert.ok(!searched.matches.some((m) => m.path.includes('node_modules')))
  assert.ok(!searched.matches.some((m) => m.path === '.env'))
  assert.ok(!searched.matches.some((m) => m.path.includes('.scv-codegraph')))
  for (const sensitive of ['cert.pem', 'id_rsa', 'client_secret_1.json']) {
    await assert.rejects(
      agentDefault.call('read_files', {
        task_id: rev.task_id,
        paths: [sensitive],
      }),
      /Restricted/,
    )
  }

  const status = await agentDefault.call('git', {
    task_id: rev.task_id,
    action: 'status',
  })
  assert.match(status.output, /src\/app\.ts/)

  const diff = await agentDefault.call('git', {
    task_id: rev.task_id,
    action: 'diff',
  })
  assert.match(diff.output, /updated/)

  const log = await agentDefault.call('git', {
    task_id: rev.task_id,
    action: 'log',
    limit: 5,
  })
  assert.match(log.output, /init/)

  await assert.rejects(
    agentChecks.call('run_check', { task_id: rev.task_id, name: 'ok' }),
    /Read only/,
  )
  await assert.rejects(
    agentShell.call('run_command', {
      task_id: rev.task_id,
      command: 'echo ran > review-marker',
    }),
    /Read only/,
  )
  assert.equal(existsSync(join(dir, 'review-marker')), false)

  const submitted = await agentDefault.call('submit_result', {
    task_id: rev.task_id,
    summary: 'reviewed',
  })
  assert.match(submitted.branch_warning, /expected main, got feature/)

  const ed = await dev.call('task_create', {
    assistant: 'dot',
    kind: 'edit',
    workspace: dir,
    workspace_exact: true,
    instructions: 'run checks',
  })
  await agentShell.call('get_assignment')

  const checkOut = await agentShell.call('run_check', {
    task_id: ed.task_id,
    name: 'ok',
  })
  assert.equal(checkOut.exit_code, 0)
  assert.match(checkOut.stdout, /check-ok/)

  const cmdOut = await agentShell.call('run_command', {
    task_id: ed.task_id,
    command: 'echo shell-ok',
  })
  assert.equal(cmdOut.exit_code, 0)
  assert.match(cmdOut.stdout, /shell-ok/)
})
