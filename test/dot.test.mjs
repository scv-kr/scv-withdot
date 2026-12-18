import { InMemoryTaskStore } from '@modelcontextprotocol/sdk/experimental/tasks/stores/in-memory.js'
import {
  CreateTaskResultSchema,
  GetTaskResultSchema,
} from '@modelcontextprotocol/sdk/types.js'
import { createServer as createTcpServer, connect as dial } from 'node:net'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, createHmac, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { EventHub } from '../dist/events.js'
import { application } from '../dist/http.js'
import { developer, remote } from '../dist/mcp.js'
import { Tasks } from '../dist/tasks.js'
import { checkContract } from './contract.mjs'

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
  return {
    client,
    call: async (name, args = {}) => {
      const r = await client.callTool({ name, arguments: args })
      if (r.isError) throw Error(r.content[0].text)
      return r.structuredContent
    },
  }
}

test(
  'stdio contract with fake tunnel and isolated home',
  { timeout: 8000 },
  async (t) => {
    const dir = scratch(t)
    writeFileSync(
      join(dir, 'cloudflared'),
      '#!/bin/sh\necho https://dot-demo.trycloudflare.com >&2\nexec /bin/sleep 10\n',
      { mode: 0o700 },
    )
    const child = spawn(process.execPath, ['dist/index.js'], {
      env: { HOME: dir, PATH: dir, DOT_LOCAL_PORT: '0' },
      stdio: ['pipe', 'pipe', 'inherit'],
    })
    t.after(() => child.kill())
    const ws = join(dir, 'project')
    mkdirSync(ws)
    await checkContract(child, ws)
    const conn = JSON.parse(
      readFileSync(join(dir, '.scv-withdot/connection.json'), 'utf8'),
    )
    assert.equal(conn.url, 'https://dot-demo.trycloudflare.com/mcp')
    const exit = once(child, 'exit')
    child.stdin.end()
    assert.equal((await exit)[0], 0)
  },
)

test('OAuth PKCE, MCP events subscribe/verify/dispatch/poll/unsubscribe, and security', async (t) => {
  const dir = scratch(t)
  const rawSecret = randomBytes(32)
  const whSecret = 'whsec_' + rawSecret.toString('base64')
  const received = []
  const webhookServer = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      const id = String(req.headers['webhook-id'])
      const ts = String(req.headers['webhook-timestamp'])
      const sig = String(req.headers['webhook-signature'])
      const expected =
        'v1,' +
        createHmac('sha256', rawSecret)
          .update(`${id}.${ts}.${body}`)
          .digest('base64')
      assert.equal(sig, expected)
      const parsed = JSON.parse(body)
      if (parsed.type === 'verification') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ challenge: parsed.challenge }))
        return
      }
      received.push(parsed)
      res.writeHead(200).end('ok')
    })
  })
  webhookServer.listen(0, '127.0.0.1')
  await once(webhookServer, 'listening')
  t.after(() => webhookServer.close())
  const callbackUrl = `http://127.0.0.1:${webhookServer.address().port}/hook`

  const events = new EventHub(join(dir, 'subscriptions.json'), true)
  const tasks = new Tasks(join(dir, 'tasks.sqlite'), (job) =>
    events.dispatch(job),
  )
  const logs = []
  const app = application(
    'https://dot.example.com',
    'approve-secret',
    tasks,
    join(dir, 'oauth.json'),
    { events, onAudit: (l) => logs.push(l) },
  )
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const base = 'http://127.0.0.1:' + server.address().port

  // OAuth flow
  const redirect_uri = 'https://dot.invalid/callback'
  const { client_id } = await (
    await fetch(base + '/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        redirect_uris: [redirect_uri],
        token_endpoint_auth_method: 'none',
      }),
    })
  ).json()
  const verifier = 'v'.repeat(64)
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  const auth = await fetch(
    base +
      '/authorize?' +
      new URLSearchParams({
        client_id,
        redirect_uri,
        response_type: 'code',
        code_challenge: challenge,
        code_challenge_method: 'S256',
      }),
  )
  const formId = (await auth.text()).match(/name="id" value="([^"]+)"/)?.[1]
  const approved = await fetch(base + '/approve', {
    method: 'POST',
    redirect: 'manual',
    body: new URLSearchParams({ id: formId, key: 'approve-secret' }),
  })
  const code = new URL(approved.headers.get('location')).searchParams.get(
    'code',
  )
  const token = await (
    await fetch(base + '/token', {
      method: 'POST',
      body: new URLSearchParams({
        client_id,
        redirect_uri,
        code,
        code_verifier: verifier,
        grant_type: 'authorization_code',
      }),
    })
  ).json()

  const rpc = async (method, params = {}, headers = {}) =>
    (
      await fetch(base + '/mcp', {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + token.access_token,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...headers,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      })
    ).json()

  // server/discover & initialize advertise capabilities.events
  const disc = await rpc('server/discover')
  assert.ok(disc.result.capabilities.events)
  assert.equal(
    disc.result.serverInfo.version,
    JSON.parse(
      readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
    ).version,
  )
  const init = await rpc('initialize', { protocolVersion: '2025-06-18' })
  assert.ok(init.result.capabilities.events)

  const version = '2026-07-28'
  const modern = { 'mcp-protocol-version': version, accept: 'application/json' }
  const tools = await rpc('tools/list', {}, modern)
  assert.ok(tools.result, JSON.stringify(tools.error))
  assert.equal(tools.result.resultType, 'complete')
  assert.ok(tools.result.tools.some((t) => t.name === 'get_assignment'))
  assert.equal(tools.result.tools.length, 10)
  const dual = await rpc('tools/list', {}, { 'mcp-protocol-version': version })
  assert.equal(dual.result.resultType, 'complete')
  const call = await rpc(
    'tools/call',
    { name: 'get_assignment', arguments: {} },
    modern,
  )
  assert.equal(call.result.resultType, 'complete')
  assert.equal(call.result.structuredContent.task, null)
  const meta = { _meta: { 'io.modelcontextprotocol/protocolVersion': version } }
  assert.equal((await rpc('tools/list', meta)).result.resultType, 'complete')
  assert.equal(
    (await rpc('events/list', {}, modern)).result.resultType,
    'complete',
  )
  assert.equal((await rpc('tools/list')).result.resultType, undefined)
  assert.ok(
    (await rpc('tools/list', {}, { accept: 'application/json' })).result,
  )
  assert.ok(
    (await rpc('tools/list', {}, { 'mcp-protocol-version': 'invalid' })).error,
  )

  // events/list
  const listed = await rpc('events/list')
  assert.equal(listed.result.events[0].name, 'task.dispatched')

  // events/subscribe with HMAC challenge verification
  const sub = await rpc('events/subscribe', {
    name: 'task.dispatched',
    delivery: { mode: 'webhook', url: callbackUrl, secret: whSecret },
  })
  assert.ok(sub.result.id)
  assert.ok(sub.result.refreshBefore)

  // Create task -> triggers signed webhook delivery
  const ws = join(dir, 'repo')
  mkdirSync(ws)
  const created = tasks.create(ws, true, 'review', 'hello dot')
  await new Promise((r) => setTimeout(r, 150))
  assert.equal(received.length, 1)
  assert.equal(received[0].events[0].name, 'task.dispatched')
  assert.equal(received[0].events[0].data.taskId, created.task_id)
  assert.equal(tasks.get(created.task_id).state, 'wake_delivered')

  // events/poll
  const polled = await rpc('events/poll', { cursor: '0' })
  assert.equal(polled.result.events.length, 1)

  // events/unsubscribe
  const unsub = await rpc('events/unsubscribe', { id: sub.result.id })
  assert.deepEqual(unsub.result, {})
  assert.equal(events.status().subscriptions.length, 0)
  assert.ok(!logs.some((l) => l.includes('approve-secret')))
})

test('remote tools, opt-in checks/shell, and CLI', async (t) => {
  const dir = scratch(t)
  const ws = join(dir, 'repo')
  mkdirSync(ws)
  writeFileSync(join(ws, 'a.ts'), 'export const x = 1\n')
  writeFileSync(join(ws, 'secret.pem'), 'KEY\n')
  const tasks = new Tasks(join(dir, 'tasks.sqlite'))
  const dev = await connect(t, developer(tasks))
  const defAgent = await connect(t, remote(tasks))
  const names = (await defAgent.client.listTools()).tools.map((x) => x.name)
  assert.ok(names.includes('glob_files') && names.includes('search_files'))
  assert.ok(!names.includes('run_check') && !names.includes('run_command'))

  const { task_id } = await dev.call('task_create', {
    assistant: 'dot',
    kind: 'review',
    workspace: ws,
    workspace_exact: true,
    instructions: 'check',
  })
  await defAgent.call('get_assignment')
  const g = await defAgent.call('glob_files', { task_id, pattern: '*.ts' })
  assert.deepEqual(g.files, ['a.ts'])
  await assert.rejects(
    defAgent.call('read_files', { task_id, paths: ['secret.pem'] }),
    /Restricted/,
  )

  const cliOut = execFileSync(
    process.execPath,
    ['dist/index.js', 'events', 'status'],
    { env: { ...process.env, HOME: dir }, encoding: 'utf8' },
  )
  assert.equal(JSON.parse(cliOut).subscriptions.length, 0)
})

test('legacy history survives migration, paging, append and reopen', async (t) => {
  const workspace = scratch(t)
  const file = join(workspace, 'tasks.sqlite')
  const db = new DatabaseSync(file)
  db.exec('CREATE TABLE tasks(id TEXT PRIMARY KEY, data TEXT NOT NULL)')
  const legacy = {
    id: 'old',
    assistant: 'dot',
    workspace,
    kind: 'review',
    state: 'accepted',
    instructions: 'x'.repeat(4096),
    seen: 0,
    epoch: 1,
    result: null,
    activity: ['한글', 'next'],
    messages: Array.from({ length: 33 }, (_, i) => ({
      seq: i + 1,
      actor: 'owner',
      text: String(i),
      at: 'now',
    })),
  }
  db.prepare('INSERT INTO tasks VALUES (?,?)').run(
    legacy.id,
    JSON.stringify(legacy),
  )
  db.close()
  const tasks = new Tasks(file)
  assert.deepEqual(tasks.get('old'), legacy)
  const dev = await connect(t, developer(tasks))
  const first = await dev.call('task_get', { id: 'old' })
  assert.equal(first.messages.length, 32)
  assert.equal(first.more, true)
  assert.equal(first.task.instructions, first.instructions)
  assert.equal(first.next_cursor.activity, Buffer.byteLength('한글\nnext\n'))
  await dev.call('task_send', { id: 'old', text: 'new' })
  const page = await dev.call('task_get', {
    id: 'old',
    after: first.next_cursor,
    compact: true,
  })
  assert.deepEqual(
    page.messages.map((m) => m.seq),
    [33, 34],
  )
  assert.equal(page.activity.lines.length, 2)
  assert.equal(page.more, false)
  assert.ok(!('instructions' in page))
  assert.equal(page.task.id, 'old')
  const reopened = new Tasks(file)
  assert.deepEqual(reopened.get('old'), tasks.get('old'))
  assert.equal(reopened.get('old').messages.length, 34)
  assert.deepEqual(reopened.list(), [reopened.get('old')])
})

test('newest filtered tasks stay chronological and accepted work resumes first', async (t) => {
  const workspace = scratch(t)
  const tasks = new Tasks(':memory:')
  const dev = await connect(t, developer(tasks))
  const ids = Array.from(
    { length: 4 },
    () => tasks.create(workspace, true, 'review', 'job').task_id,
  )
  tasks.cancel(ids[1])
  const job = tasks.get(ids[2])
  job.state = 'accepted'
  tasks.save(job, 'accepted')
  assert.equal(tasks.claim().task.id, ids[2])
  const list = await dev.call('task_list', {
    state: 'active',
    limit: 2,
    summary: true,
  })
  assert.deepEqual(
    list.tasks.map((j) => j.id),
    ids.slice(2),
  )
  assert.equal(
    (await dev.call('task_list', { state: 'terminal' })).tasks[0].id,
    ids[1],
  )
  assert.deepEqual((await dev.call('task_list', { state: 'accepted' })).tasks, [
    tasks.get(ids[2]),
  ])
})

test('an interrupted migration preserves legacy rows and schema', (t) => {
  const file = join(scratch(t), 'tasks.sqlite')
  const db = new DatabaseSync(file)
  db.exec('CREATE TABLE tasks(id TEXT PRIMARY KEY, data TEXT NOT NULL)')
  const insert = db.prepare('INSERT INTO tasks VALUES(?,?)')
  const data = JSON.stringify({
    id: 'a',
    state: 'accepted',
    activity: ['first'],
    messages: [],
  })
  insert.run('a', data)
  insert.run('b', '{')
  assert.throws(() => new Tasks(file), SyntaxError)
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 0)
  assert.deepEqual(
    db
      .prepare('PRAGMA table_info(tasks)')
      .all()
      .map((r) => r.name),
    ['id', 'data'],
  )
  assert.equal(
    db.prepare('SELECT data FROM tasks WHERE id=?').get('a').data,
    data,
  )
  db.close()
})

test('git fetch refreshes origin refs in the managed project clone', async (t) => {
  const root = scratch(t)
  const run = (cwd, ...args) =>
    execFileSync('git', args, { cwd, stdio: 'pipe', encoding: 'utf8' }).trim()
  const id = ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid']
  const origin = join(root, 'origin.git')
  const project = join(root, 'project')
  run(root, 'init', '-q', '--bare', '-b', 'main', origin)
  run(root, 'clone', '-q', origin, project)
  writeFileSync(join(project, 'README.md'), 'v1\n')
  run(project, 'add', 'README.md')
  run(project, ...id, 'commit', '-qm', 'v1')
  run(project, 'push', '-q', 'origin', 'main')

  const tasks = new Tasks(join(root, 'tasks.sqlite'))
  const dev = await connect(t, developer(tasks))
  const agent = await connect(t, remote(tasks))
  const created = await dev.call('task_create', {
    assistant: 'dot',
    kind: 'review',
    workspace: project,
    instructions: 'review latest',
  })
  const clone = join(project, '.scv-withdot', 'dot')
  assert.equal(created.task.workspace, clone)
  assert.equal((await agent.call('get_assignment')).task.id, created.task_id)

  writeFileSync(join(project, 'README.md'), 'v2\n')
  run(project, ...id, 'commit', '-qam', 'v2')
  run(project, 'push', '-q', 'origin', 'main')
  const v2 = run(project, 'rev-parse', 'HEAD')

  await agent.call('git', { task_id: created.task_id, action: 'fetch' })
  assert.equal(run(clone, 'rev-parse', 'refs/remotes/origin/main'), v2)
  assert.notEqual(run(clone, 'rev-parse', 'HEAD'), v2)
  const status = await agent.call('git', {
    task_id: created.task_id,
    action: 'status',
  })
  assert.match(status.output, /behind 1/)

  const elsewhere = join(root, 'elsewhere.git')
  run(root, 'init', '-q', '--bare', '-b', 'main', elsewhere)
  run(clone, 'config', '--local', `url.${elsewhere}.insteadOf`, origin)
  await assert.rejects(
    agent.call('git', { task_id: created.task_id, action: 'fetch' }),
    /Untrusted clone config: url\./,
  )
  run(clone, 'config', '--local', '--unset', `url.${elsewhere}.insteadOf`)
  run(clone, 'config', '--local', 'core.sshCommand', 'touch pwned')
  await assert.rejects(
    agent.call('git', { task_id: created.task_id, action: 'fetch' }),
    /Untrusted clone config: core\.sshcommand/,
  )
  await assert.rejects(
    agent.call('git', { task_id: created.task_id, action: 'status' }),
    /Untrusted clone config: core\.sshcommand/,
  )
  run(clone, 'config', '--local', '--unset', 'core.sshCommand')
  const again = await agent.call('git', {
    task_id: created.task_id,
    action: 'fetch',
  })
  assert.doesNotMatch(again.output, /new branch/)
  assert.deepEqual(readdirSync(join(project, '.scv-withdot')).sort(), [
    '.gitignore',
    'dot',
    'mirror.git',
  ])
  run(
    join(project, '.scv-withdot', 'mirror.git'),
    'config',
    'core.sshCommand',
    'touch pwned',
  )
  await assert.rejects(
    agent.call('git', { task_id: created.task_id, action: 'fetch' }),
    /Untrusted mirror config: core\.sshcommand/,
  )
  run(
    join(project, '.scv-withdot', 'mirror.git'),
    'config',
    '--unset',
    'core.sshCommand',
  )

  run(clone, 'remote', 'set-url', 'origin', elsewhere)
  await assert.rejects(
    agent.call('git', { task_id: created.task_id, action: 'fetch' }),
    /origin mismatch/,
  )
  run(clone, 'remote', 'set-url', 'origin', origin)
  await agent.call('submit_result', { task_id: created.task_id, summary: 'ok' })

  writeFileSync(join(project, 'README.md'), 'v3\n')
  run(project, ...id, 'commit', '-qam', 'v3')
  run(project, 'push', '-q', 'origin', 'main')
  const v3 = run(project, 'rev-parse', 'HEAD')
  const next = await dev.call('task_create', {
    assistant: 'dot',
    kind: 'edit',
    workspace: project,
    instructions: 'next',
  })
  assert.equal(run(clone, 'rev-parse', 'HEAD'), v3)
  assert.deepEqual(tasks.get(next.task_id).activity, next.task.activity)
  assert.ok(next.task.activity.some((l) => l.includes('clone updated')))
  await agent.call('get_assignment')
  await agent.call('write_file', {
    task_id: next.task_id,
    path: 'README.md',
    content: 'local edit\n',
  })
  await agent.call('submit_result', { task_id: next.task_id, summary: 'ok' })

  writeFileSync(join(project, 'README.md'), 'v4\n')
  run(project, ...id, 'commit', '-qam', 'v4')
  run(project, 'push', '-q', 'origin', 'main')
  const kept = await dev.call('task_create', {
    assistant: 'dot',
    kind: 'review',
    workspace: project,
    instructions: 'kept',
  })
  assert.equal(run(clone, 'rev-parse', 'HEAD'), v3)
  assert.equal(readFileSync(join(clone, 'README.md'), 'utf8'), 'local edit\n')
  assert.ok(kept.task.activity.some((l) => l.includes('local changes')))
  await agent.call('get_assignment')
  await agent.call('submit_result', { task_id: kept.task_id, summary: 'ok' })

  run(clone, ...id, 'commit', '-qam', 'local')
  const localHead = run(clone, 'rev-parse', 'HEAD')
  const review = {
    assistant: 'dot',
    kind: 'review',
    workspace: project,
    instructions: 'review',
  }
  const diverged = await dev.call('task_create', review)
  assert.equal(run(clone, 'rev-parse', 'HEAD'), localHead)
  assert.match(diverged.task.activity[0], /not a fast-forward/)
  await dev.call('task_cancel', { id: diverged.task_id })

  run(clone, 'branch', '--unset-upstream')
  const detached = await dev.call('task_create', review)
  assert.match(detached.task.activity[0], /no upstream/)
  await dev.call('task_cancel', { id: detached.task_id })

  renameSync(origin, origin + '.offline')
  const offline = await dev.call('task_create', review)
  assert.match(offline.task.activity[0], /clone not updated/)
  assert.equal(run(clone, 'rev-parse', 'HEAD'), localHead)
  await dev.call('task_cancel', { id: offline.task_id })

  const exact = await dev.call('task_create', {
    assistant: 'dot',
    kind: 'review',
    workspace: project,
    workspace_exact: true,
    instructions: 'exact',
  })
  await agent.call('get_assignment')
  await assert.rejects(
    agent.call('git', { task_id: exact.task_id, action: 'fetch' }),
    /managed clone/,
  )
  await agent.call('submit_result', { task_id: exact.task_id, summary: 'ok' })
  const direct = await dev.call('task_create', {
    ...review,
    workspace: clone,
    workspace_exact: true,
  })
  await agent.call('get_assignment')
  await assert.rejects(
    agent.call('git', { task_id: direct.task_id, action: 'fetch' }),
    /managed clone/,
  )
})
test('HTTP security: lockRegistration, approve rate limit, and audit logs', async (t) => {
  const logs = []
  const app = application(
    'https://demo.trycloudflare.com',
    'secret-key',
    new Tasks(':memory:'),
    undefined,
    { lockRegistration: true, onAudit: (line) => logs.push(line) },
  )
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const base = 'http://127.0.0.1:' + server.address().port

  const reg = await fetch(base + '/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      redirect_uris: ['https://example.invalid/cb'],
      token_endpoint_auth_method: 'none',
    }),
  })
  assert.equal(reg.status, 400)
  assert.ok(logs.some((l) => l.includes('register.blocked locked')))

  for (let i = 0; i < 10; i++) {
    const res = await fetch(base + '/approve', {
      method: 'POST',
      body: new URLSearchParams({ id: 'missing', key: 'wrong' }),
    })
    assert.equal(res.status, 403)
  }
  const limited = await fetch(base + '/approve', {
    method: 'POST',
    body: new URLSearchParams({ id: 'missing', key: 'wrong' }),
  })
  assert.equal(limited.status, 429)
  assert.ok(logs.some((l) => l.includes('approve.rate_limited')))

  const unauth = await fetch(base + '/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  })
  assert.equal(unauth.status, 401)
  assert.ok(logs.some((l) => l.includes('mcp.auth_failed status=401')))
  assert.ok(!logs.some((l) => l.includes('secret-key')))
})

test(
  'server exits when stdin resets without EOF',
  { timeout: 5000 },
  async (t) => {
    const dir = scratch(t)
    const server = createTcpServer()
    t.after(() => server.close())
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const client = dial(server.address().port, '127.0.0.1')
    t.after(() => client.destroy())
    const [stdin] = await once(server, 'connection')
    const child = spawn(process.execPath, ['dist/index.js'], {
      env: {
        HOME: dir,
        DOT_LOCAL_PORT: '0',
        DOT_PUBLIC_ORIGIN: 'https://dot.example.com',
      },
      stdio: [stdin, 'ignore', 'pipe'],
    })
    stdin.destroy()
    t.after(() => child.kill())
    const exit = once(child, 'exit')
    let log = ''
    for await (const chunk of child.stderr) {
      log += chunk
      if (log.includes('Dot MCP connection details')) {
        client.resetAndDestroy()
        break
      }
    }
    assert.equal((await exit)[0], 0)
    assert.ok(
      !readdirSync(join(dir, '.scv-withdot')).includes('connection.json'),
    )
  },
)

test(
  'concurrent clients share one tunnel until the last disconnect',
  { timeout: 12000 },
  async (t) => {
    const dir = scratch(t)
    const state = join(dir, '.scv-withdot')
    writeFileSync(
      join(dir, 'cloudflared'),
      `#!/bin/sh
echo $$ >> "$HOME/starts"
echo https://shared.trycloudflare.com >&2
exec /bin/sleep 30
`,
      { mode: 0o700 },
    )
    const counter = join(dir, 'count.cjs')
    writeFileSync(
      counter,
      `if (process.argv[2] === '--http-service')
      require('node:fs').appendFileSync(process.env.HOME + '/launches', '1')`,
    )
    function launch(options = {}) {
      const child = spawn(process.execPath, ['dist/index.js'], {
        env: {
          HOME: dir,
          PATH: dir,
          DOT_LOCAL_PORT: '0',
          NODE_OPTIONS: '--require=' + counter,
          ...options,
        },
      })
      t.after(() => child.kill())
      return child
    }
    const a = launch(),
      b = launch()
    await Promise.all([checkContract(a), checkContract(b)])
    const config = join(state, 'connection.json')
    const first = readFileSync(config, 'utf8')
    assert.equal(
      readFileSync(join(dir, 'starts'), 'utf8').trim().split('\n').length,
      1,
    )
    assert.equal(readFileSync(join(dir, 'launches'), 'utf8'), '1')
    const other = launch({ DOT_ALLOW_SHELL: '1' })
    assert.equal((await once(other, 'exit'))[0], 1)
    a.kill('SIGKILL')
    await once(a, 'exit')
    const c = launch()
    await checkContract(c)
    assert.ok(first === readFileSync(config, 'utf8'))
    b.stdin.end()
    assert.equal((await once(b, 'exit'))[0], 0)
    assert.ok(first === readFileSync(config, 'utf8'))
    c.stdin.end()
    assert.equal((await once(c, 'exit'))[0], 0)
    assert.ok(!readdirSync(state).includes('connection.json'))
  },
)

test('task_wait skips unchanged status reads and detects another writer', async (t) => {
  const dir = scratch(t)
  const db = join(dir, 'tasks.sqlite')
  const tasks = new Tasks(db)
  const other = new Tasks(db)
  const id = tasks.create(dir, true, 'review', 'test').task_id
  const status = t.mock.method(tasks, 'status')
  const store = new InMemoryTaskStore()
  t.after(() => store.cleanup())
  const { client } = await connect(t, developer(tasks, store))
  const response = await client.request(
    {
      method: 'tools/call',
      params: {
        name: 'task_wait',
        arguments: { task_id: id, timeout_secs: 4 },
        task: {},
      },
    },
    CreateTaskResultSchema,
  )
  const reads = status.mock.callCount()
  await new Promise((resolve) => setTimeout(resolve, 650))
  assert.equal(status.mock.callCount(), reads)
  other.cancel(id)
  await new Promise((resolve) => setTimeout(resolve, 500))
  const result = await client.request(
    { method: 'tasks/get', params: { taskId: response.task.taskId } },
    GetTaskResultSchema,
  )
  assert.equal(result.status, 'completed')
})

test(
  'last client releases the fixed port for immediate restart',
  { timeout: 12000 },
  async (t) => {
    const dir = scratch(t)
    const listener = createTcpServer()
    listener.listen(0, '127.0.0.1')
    await once(listener, 'listening')
    const port = String(listener.address().port)
    listener.close()
    await once(listener, 'close')
    for (const signal of ['SIGTERM', null]) {
      const child = spawn(process.execPath, ['dist/index.js'], {
        env: {
          HOME: dir,
          DOT_PUBLIC_ORIGIN: 'https://dot.example.com',
          DOT_LOCAL_PORT: port,
        },
      })
      t.after(() => child.kill())
      await checkContract(child)
      const exit = once(child, 'exit')
      if (signal) child.kill(signal)
      else child.stdin.end()
      assert.equal((await exit)[0], 0)
      const files = readdirSync(join(dir, '.scv-withdot'))
      assert.ok(!files.includes('connection.json'))
      assert.ok(!files.includes('service.sock'))
    }
  },
)

test(
  'shutdown reaps a tunnel that ignores SIGTERM',
  { timeout: 8000 },
  async (t) => {
    const dir = scratch(t)
    writeFileSync(
      join(dir, 'cloudflared'),
      `#!/bin/sh
trap '' TERM
echo $$ > "$HOME/tunnel"
echo https://slow.trycloudflare.com >&2
exec /bin/sleep 15
`,
      { mode: 0o700 },
    )
    const child = spawn(process.execPath, ['dist/index.js'], {
      env: { HOME: dir, PATH: dir, DOT_LOCAL_PORT: '0' },
    })
    t.after(() => child.kill())
    await checkContract(child)
    const pid = Number(readFileSync(join(dir, 'tunnel'), 'utf8'))
    child.stdin.end()
    await once(child, 'exit')
    await new Promise((resolve) => setTimeout(resolve, 1300))
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
  },
)

test(
  'broken stdout releases the client while stdin stays open',
  { timeout: 6000 },
  async (t) => {
    const dir = scratch(t)
    const child = spawn(process.execPath, ['dist/index.js'], {
      env: {
        HOME: dir,
        DOT_PUBLIC_ORIGIN: 'https://dot.example.com',
        DOT_LOCAL_PORT: '0',
      },
    })
    t.after(() => child.kill())
    await checkContract(child)
    const exit = once(child, 'exit')
    child.stdout.destroy()
    child.stdin.write(
      '{"jsonrpc":"2.0","method":"tools/list","params":{},"id":99}\n',
    )
    assert.equal((await exit)[0], 1)
    assert.ok(
      !readdirSync(join(dir, '.scv-withdot')).includes('connection.json'),
    )
  },
)
