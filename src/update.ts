import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { tryLock } from './service.js'
import { promisify } from 'node:util'

const run = promisify(execFile)
const { name, version }: { name: string; version: string } =
  createRequire(import.meta.url)('../package.json')
export const started = Symbol.for(name + '.started')
const stable = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/

function compare(a: string, b: string) {
  const left = a.split('.').map(Number)
  const right = b.split('.').map(Number)
  return left[0] - right[0] || left[1] - right[1] || left[2] - right[2]
}

function entry(root: string) {
  return join(root, 'node_modules', name, 'dist', 'index.js')
}

async function checkEntry(root: string) {
  const { stdout } = await run(process.execPath, [entry(root), '--help'], {
    cwd: root, timeout: 3000, killSignal: 'SIGKILL',
  })
  if (!stdout.trim()) throw Error('Empty launcher output')
}

async function install(root: string, current: string) {
  const signal = AbortSignal.timeout(3000)
  const response = await fetch('https://api.github.com/repos/scv-kr/' + name + '/releases/latest', { signal })
  if (!response.ok) throw Error('GitHub HTTP ' + response.status)
  const release = await response.json() as {
    tag_name: string
    assets: { name: string; digest: string }[]
  }
  const next = release.tag_name.slice(1)
  if (!release.tag_name.startsWith('v') || !stable.test(next) || compare(next, current) <= 0) return
  const file = name + '-' + next + '.tgz'
  const asset = release.assets.find(a => a.name === file)
  if (!asset?.digest) throw Error('Missing release package or SHA-256 digest')
  const download = await fetch('https://github.com/scv-kr/' + name + '/releases/download/v' + next + '/' + file, { signal })
  if (!download.ok) throw Error('Download HTTP ' + download.status)
  const bytes = Buffer.from(await download.arrayBuffer())
  if ('sha256:' + createHash('sha256').update(bytes).digest('hex') !== asset.digest)
    throw Error('Release digest mismatch')
  const stage = mkdtempSync(join(root, '.install-'))
  try {
    writeFileSync(join(stage, file), bytes)
    await run('npm', ['install', '--prefix', stage, '--ignore-scripts', '--no-audit',
      '--no-fund', '--no-save', '--prefer-offline', '--fetch-retries=0', './' + file],
      { cwd: stage, timeout: 15000, killSignal: 'SIGKILL' })
    const pkg = JSON.parse(readFileSync(join(stage, 'node_modules', name, 'package.json'), 'utf8'))
    if (pkg.name !== name || pkg.version !== next) throw Error('Unexpected package identity')
    await checkEntry(stage)
    renameSync(stage, join(root, next))
    console.error(name + ' updated to ' + next)
    return next
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
}

export async function useUpdate(dir: string) {
  const root = join(dir, 'updates')
  if (process.env.SCV_AUTO_UPDATE === '0' || import.meta.dirname.startsWith(root + '/')) return false
  function latest() {
    return readdirSync(root).filter(v => stable.test(v) && compare(v, version) > 0 &&
      existsSync(entry(join(root, v)))).sort(compare).at(-1)
  }
  let selected: string | undefined
  let installed: string | undefined
  try {
    mkdirSync(root, { recursive: true, mode: 0o700 })
    selected = latest()
    const path = join(root, 'update.sqlite')
    const deadline = performance.now() + 3000
    let lock = tryLock(path)
    const leader = !!lock
    while (!lock) {
      const remaining = deadline - performance.now()
      if (remaining <= 0) throw Error('Update lock timed out')
      await delay(Math.min(100, remaining))
      lock = tryLock(path)
    }
    try {
      selected = latest()
      if (leader && !existsSync(join(dir, 'service.sock'))) {
        installed = await install(root, selected ?? version)
        selected = installed ?? selected
      }
    } finally {
      lock.close()
    }
  } catch (error) {
    console.error(name + ' update skipped:', (error as Error).message.split('\n')[0])
  }
  if (!selected) return false
  const original = process.argv[1]
  const bundle = join(root, selected)
  try {
    if (selected !== installed) await checkEntry(bundle)
    process.argv[1] = entry(bundle)
    await import(pathToFileURL(process.argv[1]).href)
    return true
  } catch (error) {
    process.argv[1] = original
    if ((globalThis as Record<symbol, unknown>)[started]) throw error
    console.error(name + ' failed to load ' + selected + ', using ' + version + ':',
      String(error).split('\n')[0])
    return false
  }
}
