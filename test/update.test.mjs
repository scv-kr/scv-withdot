import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync, execFile } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
