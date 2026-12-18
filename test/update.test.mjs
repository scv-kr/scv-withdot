import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync, execFile, spawnSync } from 'node:child_process'
import { cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { promisify } from 'node:util'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

test('MCP startup verifies a release, runs it and reuses it offline', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'scv-update-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const { name } = JSON.parse(readFileSync('package.json'))
  const version = '1.10.0'
  const file = name + '-' + version + '.tgz'
  mkdirSync(join(home, 'package/dist'), { recursive: true })
  writeFileSync(join(home, 'package/package.json'), JSON.stringify({ name, version }))
  writeFileSync(join(home, 'package/dist/index.js'), "console.log('updated')")
  execFileSync('tar', ['czf', file, 'package'], { cwd: home })
  const digest = 'sha256:' + createHash('sha256').update(readFileSync(join(home, file))).digest('hex')
  const mock = join(home, 'mock.mjs')
  writeFileSync(mock, `
    import { readFileSync } from 'node:fs'
    globalThis.fetch = async url => {
      if (process.env.MODE === 'offline') throw Error('offline')
      if (url === 'https://api.github.com/repos/scv-kr/${name}/releases/latest')
        return Response.json({ tag_name: 'v${version}', assets: [{ name: '${file}', digest: '${digest}' }] })
      if (url === 'https://github.com/scv-kr/${name}/releases/download/v${version}/${file}')
        return new Response(process.env.MODE === 'bad' ? 'corrupt' : readFileSync('${file}'))
      throw Error('unexpected URL')
    }
  `)
  async function run(mode) {
    const child = promisify(execFile)(process.execPath, ['--import', mock, resolve('dist/index.js')], {
      cwd: home, timeout: 12000, encoding: 'utf8',
      env: { HOME: home, PATH: process.env.PATH, MODE: mode, npm_config_offline: 'true',
        SCV_AUTO_UPDATE: mode === 'disabled' ? '0' : '1',
        [name.slice(8).toUpperCase() + '_PUBLIC_ORIGIN']: 'https://example.invalid',
        [name.slice(8).toUpperCase() + '_LOCAL_PORT']: '0' },
    })
    child.child.stdin.end()
    const { stdout, stderr } = await child
    if (mode === 'bad') assert.match(stderr, /digest mismatch/)
    return stdout.trim()
  }
  assert.equal(await run('bad'), '')
  assert.deepEqual(await Promise.all([run('online'), run('online')]), ['updated', 'updated'])
  assert.equal(await run('offline'), 'updated')
  assert.equal(await run('disabled'), '')
})

for (const failure of ['busy lock', 'broken import', 'empty entry']) {
  test('MCP starts the installed version after ' + failure, async (t) => {
    const home = mkdtempSync(join(tmpdir(), 'scv-fallback-'))
    t.after(() => rmSync(home, { recursive: true, force: true }))
    const root = join(home, '.scv-withdot', 'updates')
    mkdirSync(root, { recursive: true, mode: 0o700 })
    if (failure === 'busy lock') {
      const db = new DatabaseSync(join(root, 'update.sqlite'))
      t.after(() => db.close())
      db.exec('BEGIN EXCLUSIVE')
    } else {
      const dist = join(root, '1.10.0/node_modules/scv-withdot/dist')
      mkdirSync(dist, { recursive: true })
      writeFileSync(join(dist, 'index.js'), failure === 'empty entry' ? '' :
        "if (process.argv[2] === '--help') console.log('scv-withdot [command]'); else throw Error('broken')")
    }
    const mock = join(home, 'offline.mjs')
    writeFileSync(mock, "globalThis.fetch = async () => { throw Error('offline') }")
    const transport = new StdioClientTransport({
      command: process.execPath, args: ['--import', mock, resolve('dist/index.js')],
      cwd: home, stderr: 'pipe',
      env: { HOME: home, SCV_AUTO_UPDATE: '1', DOT_PUBLIC_ORIGIN: 'https://example.invalid', DOT_LOCAL_PORT: '0' },
    })
    const client = new Client({ name: 'fallback', version: '1' })
    t.after(() => client.close())
    await client.connect(transport, { timeout: 7000 })
    assert.equal(client.getServerVersion().version, JSON.parse(readFileSync('package.json')).version)
    assert.ok((await client.listTools()).tools.some(tool => tool.name === 'task_wait'))
  })
}

test('cached startup failure never initializes the base server a second time', t => {
  const home = mkdtempSync(join(tmpdir(), 'scv-start-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const { name } = JSON.parse(readFileSync('package.json'))
  const bundle = join(home, '.' + name, 'updates/1.10.0/node_modules', name)
  mkdirSync(bundle, { recursive: true, mode: 0o700 })
  cpSync('dist', join(bundle, 'dist'), { recursive: true })
  cpSync('package.json', join(bundle, 'package.json'))
  symlinkSync(resolve('node_modules'), join(bundle, 'node_modules'), 'dir')
  const mock = join(home, 'startup.mjs')
  writeFileSync(mock, `
    globalThis.fetch = async () => { throw Error('offline') }
    for (const path of ${JSON.stringify([join(bundle, 'dist/tasks.js'), resolve('dist/tasks.js')])}) {
      const { Tasks } = await import(path)
      Tasks.open = async () => {
        console.error('opening task database')
        throw Error('startup interrupted')
      }
    }
  `)
  const child = spawnSync(process.execPath, ['--import', mock, resolve('dist/index.js')], {
    cwd: home, env: { HOME: home, SCV_AUTO_UPDATE: '1' }, encoding: 'utf8', timeout: 7000,
  })
  assert.equal(child.status, 1, child.stderr)
  assert.match(child.stderr, /startup interrupted/)
  assert.equal(child.stderr.split('\n').filter(line => line === 'opening task database').length, 1, child.stderr)
})
