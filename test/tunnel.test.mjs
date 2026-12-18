import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { quickTunnel } from '../dist/tunnel.js'

test('only use the Quick Tunnel hostname printed by cloudflared', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'quick-'))
  const path = process.env.PATH
  const controller = new AbortController()
  t.after(async () => {
    controller.abort()
    process.env.PATH = path
    await rm(dir, { recursive: true })
  })
  process.env.PATH = dir
  await writeFile(
    join(dir, 'cloudflared'),
    `#!/bin/sh
[ "$*" = 'tunnel --no-autoupdate --url http://127.0.0.1:9123' ] || exit 2
echo 'https://bad.trycloudflare.com.example.org' >&2
echo '| https://test-123.trycloudflare.com |' >&2
exec /bin/sleep 5
`,
    { mode: 0o700 },
  )
  assert.equal(
    await quickTunnel(9123, controller.signal, assert.fail),
    'https://test-123.trycloudflare.com',
  )
})
