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

  const rpc = async (method, params = {}) =>
    (
      await fetch(base + '/mcp', {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + token.access_token,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      })
    ).json()

  // server/discover & initialize advertise capabilities.events
  const disc = await rpc('server/discover')
  assert.ok(disc.result.capabilities.events)
  const init = await rpc('initialize', { protocolVersion: '2025-06-18' })
  assert.ok(init.result.capabilities.events)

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
