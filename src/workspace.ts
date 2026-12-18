import { execFileSync, spawnSync } from 'node:child_process'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
  mkdtempSync,
  rmSync,
} from 'node:fs'
import { join, resolve, dirname, basename, relative } from 'node:path'
import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'

export function workspace(path: string, exact: boolean) {
  const cwd = realpathSync(path)
  if (!lstatSync(cwd).isDirectory()) throw Error('Expected directory')
  const state = join(homedir(), '.scv-withdot')
  if (
    cwd === state ||
    cwd.startsWith(state + '/') ||
    cwd === '/' ||
    cwd === homedir()
  )
    throw Error('Select a project directory')
  if (exact) return cwd
  const { root, source } = projectOrigin(cwd)
  const parent = join(root, '.scv-withdot')
  if (!existsSync(parent)) mkdirSync(parent)
  if (!lstatSync(parent).isDirectory()) throw Error('Invalid checkout parent')
  if (!existsSync(join(parent, '.gitignore')))
    writeFileSync(join(parent, '.gitignore'), '*\n', { flag: 'wx' })
  const target = safePath(parent, 'dot')
  if (!existsSync(target)) {
    const tmp = mkdtempSync(join(parent, 'checkout-'))
    try {
      gitText(cwd, [...FETCH_CONFIG, 'clone', '--no-local', '--', source, tmp])
      renameSync(tmp, target)
    } catch (e) {
      rmSync(tmp, { recursive: true, force: true })
      throw Error(`git clone failed for ${source}: ${gitReason(e)}`)
    }
  }
  checkCheckout(target, source)
  return target
}

function gitReason(e: unknown) {
  const err = e as { stderr?: string | Buffer; message?: string }
  const text = String(err.stderr ?? '').trim() || String(err.message ?? e)
  return text.split('\n')[0]
}

function gitText(cwd: string, args: string[]) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: 120000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    stdio: 'pipe',
  }).trim()
}

function projectOrigin(project: string) {
  let root: string
  try {
    root = gitText(project, ['rev-parse', '--show-toplevel'])
  } catch {
    throw Error('Not a Git working tree: ' + project)
  }
  if (root === homedir() || root === '/')
    throw Error('Select a project repository')
  let origin: string
  try {
    origin = gitText(project, ['remote', 'get-url', 'origin'])
  } catch {
    throw Error(
      `No origin remote for project ${root}; set workspace_exact to use the directory as is`,
    )
  }
  if (
    !origin ||
    origin.startsWith('-') ||
    origin.includes('::') ||
    /^https?:\/\/[^/]*@/.test(origin)
  )
    throw Error('Invalid origin')
  const source = /^(https?:\/\/|ssh:\/\/|git@)/.test(origin)
    ? origin
    : resolve(root, origin)
  return { root, source }
}

const CLONE_CONFIG =
  /^(core\.(repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|precomposeunicode|symlinks)|remote\.origin\.(url|fetch)|branch\.[^\s]+\.(remote|merge)|user\.(name|email))$/

const FETCH_CONFIG = [
  'protocol.allow=never',
  'protocol.file.allow=always',
  'protocol.https.allow=always',
  'protocol.ssh.allow=always',
  'core.fsmonitor=false',
  'core.hooksPath=/dev/null',
  'core.alternateRefsCommand=',
  'gc.auto=0',
  'maintenance.auto=false',
  'fetch.writeCommitGraph=false',
].flatMap((c) => ['-c', c])

function gitRun(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}) {
  const res = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: 120000,
    maxBuffer: 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...env },
  })
  if (res.error) throw res.error
  if (res.status !== 0)
    throw Error((res.stderr || res.stdout || 'git failed').trim())
  return (res.stderr ?? '') + (res.stdout ?? '')
}

function isManagedClone(dir: string) {
  return basename(dir) === 'dot' && basename(dirname(dir)) === '.scv-withdot'
}

function checkCloneConfig(repo: string, label = 'clone') {
  const bad = gitRun(repo, ['config', '--local', '--name-only', '--list'])
    .split('\n')
    .filter(Boolean)
    .find((k) => !CLONE_CONFIG.test(k))
  if (bad) throw Error(`Untrusted ${label} config: ${bad}`)
}

function checkCheckout(clone: string, source: string) {
  if (
    realpathSync(clone) !== clone ||
    !lstatSync(join(clone, '.git')).isDirectory()
  )
    throw Error('Invalid checkout')
  checkCloneConfig(clone)
  if (gitText(clone, ['config', '--local', 'remote.origin.url']) !== source)
    throw Error('Checkout origin mismatch')
}

function openMirror(parent: string) {
  const mirror = join(parent, 'mirror.git')
  if (!existsSync(mirror)) {
    const tmp = mkdtempSync(join(parent, 'mirror-'))
    try {
      gitRun(parent, ['init', '-q', '--bare', '--', tmp])
      renameSync(tmp, mirror)
    } catch (e) {
      rmSync(tmp, { recursive: true, force: true })
      if (!existsSync(mirror)) throw e
    }
  }
  if (!lstatSync(mirror).isDirectory()) throw Error('Invalid mirror')
  if (gitText(mirror, ['rev-parse', '--is-bare-repository']) !== 'true')
    throw Error('Invalid mirror')
  checkCloneConfig(mirror, 'mirror')
  return mirror
}

export function syncClone(clone: string): string {
  try {
    gitFetch(clone)
    if (
      gitRun(clone, [
        '-c',
        'core.fsmonitor=false',
        'status',
        '--porcelain',
      ]).trim()
    )
      return 'clone kept: local changes'
    try {
      gitRun(clone, ['rev-parse', '--abbrev-ref', '@{u}'])
    } catch {
      return 'clone kept: no upstream'
    }
    const before = gitText(clone, ['rev-parse', 'HEAD'])
    try {
      gitRun(clone, [
        ...FETCH_CONFIG,
        'merge',
        '--ff-only',
        '--no-overwrite-ignore',
        '-q',
        '@{u}',
      ])
    } catch {
      return 'clone kept: not a fast-forward'
    }
    const after = gitText(clone, ['rev-parse', 'HEAD'])
    return before === after
      ? 'clone up to date ' + after.slice(0, 7)
      : `clone updated ${before.slice(0, 7)}..${after.slice(0, 7)}`
  } catch (e) {
    return 'clone not updated: ' + String((e as Error).message).split('\n')[0]
  }
}

export function gitFetch(clone: string) {
  const parent = dirname(clone)
  if (!isManagedClone(clone))
    throw Error(
      'Fetch needs a managed clone; workspace_exact tasks use the owner checkout',
    )
  const { root, source } = projectOrigin(dirname(parent))
  if (root !== dirname(parent)) throw Error('Invalid checkout')
  checkCheckout(clone, source)
  const mirror = openMirror(parent)
  const output = gitRun(mirror, [
    ...FETCH_CONFIG,
    'fetch',
    '--no-tags',
    '--prune',
    '--',
    source,
    '+refs/heads/*:refs/remotes/origin/*',
  ])
  gitRun(
    clone,
    [
      ...FETCH_CONFIG,
      'fetch',
      '--no-tags',
      '--prune',
      '--no-write-fetch-head',
      '--',
      mirror,
      '+refs/remotes/origin/*:refs/remotes/origin/*',
    ],
    { GIT_PROTOCOL_FROM_USER: '0' },
  )
  return { action: 'fetch' as const, output: clip(output) }
}

const RESTRICTED_NAME =
  /^\.git$|^\.env($|\.)|^\.ssh$|^\.npmrc$|^\.scv-withdot$|^\.scv-withgemini$|^\.scv-codegraph$|^\.aws$|^\.gnupg$|^\.netrc$|^\.pypirc$|^id_rsa($|\.)|^id_ed25519($|\.)|client_secret.*\.json$|\.(pem|key)$/i

function safePath(root: string, path: string, mkdir = false) {
  if (path === '.') return root
  let current = root
  for (const part of path.split('/')) {
    if (!part || part === '.' || part === '..' || RESTRICTED_NAME.test(part))
      throw Error('Restricted path')
    current = join(current, part)
    if (mkdir && !existsSync(current)) mkdirSync(current)
    const stat = lstatSync(current, { throwIfNoEntry: false })
    if (stat && !(stat.isDirectory() || (stat.isFile() && stat.nlink === 1)))
      throw Error('Restricted entry')
  }
  return current
}

export function list(root: string, path: string) {
  return readdirSync(safePath(root, path), { withFileTypes: true })
    .filter((e) => !RESTRICTED_NAME.test(e.name) && !e.isSymbolicLink())
    .map((e) => ({
      path: join(path, e.name),
      kind: e.isDirectory() ? 'directory' : 'file',
    }))
}
export function read(root: string, path: string) {
  const file = safePath(root, path)
  if (lstatSync(file).size > 1048576) throw Error('File too large')
  return readFileSync(file, 'utf8')
}
export function write(root: string, path: string, content: string) {
  const file = safePath(root, path)
  if (file === root || Buffer.byteLength(content) > 1048576)
    throw Error('Invalid file or size')
  safePath(root, dirname(path), true)
  const tmp = join(dirname(file), '.' + basename(file) + randomUUID())
  writeFileSync(tmp, content, {
    flag: 'wx',
    mode: lstatSync(file, { throwIfNoEntry: false })?.mode ?? 0o600,
  })
  renameSync(tmp, file)
  return { ok: true }
}

const MAX_OUTPUT = 65536

function clip(text: string) {
  if (Buffer.byteLength(text) <= MAX_OUTPUT) return text
  return (
    Buffer.from(text).subarray(0, MAX_OUTPUT).toString('utf8') +
    '\n...[truncated]'
  )
}

function walkFiles(root: string, startPath = '.', limit = 5000): string[] {
  const base = safePath(root, startPath)
  const stat = lstatSync(base)
  if (stat.isFile()) return [relative(root, base).replaceAll('\\', '/')]
  const out: string[] = []
  const stack = [base]
  while (stack.length && out.length < limit) {
    const dir = stack.pop()!
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (
        entry.isSymbolicLink() ||
        entry.name === 'node_modules' ||
        RESTRICTED_NAME.test(entry.name)
      )
        continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        stack.push(full)
      } else if (entry.isFile()) {
        const s = lstatSync(full, { throwIfNoEntry: false })
        if (s && s.nlink === 1) {
          out.push(relative(root, full).replaceAll('\\', '/'))
          if (out.length >= limit) break
        }
      }
    }
  }
  return out.sort()
}

function globToRegExp(pattern: string) {
  const norm = pattern.replaceAll('\\', '/').replace(/^\.\//, '')
  let rx = '^'
  for (let i = 0; i < norm.length; i++) {
    const ch = norm[i]
    if (ch === '*') {
      if (norm[i + 1] === '*') {
        if (norm[i + 2] === '/') {
          rx += '(?:.*/)?'
          i += 2
        } else {
          rx += '.*'
          i += 1
        }
      } else {
        rx += '[^/]*'
      }
    } else if (ch === '?') {
      rx += '[^/]'
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      rx += '\\' + ch
    } else {
      rx += ch
    }
  }
  return new RegExp(rx + '$')
}

export function globFiles(
  root: string,
  pattern: string,
  subPath = '.',
  maxResults = 200,
) {
  const re = globToRegExp(pattern)
  const all = walkFiles(root, subPath)
  const files: string[] = []
  let truncated = false
  for (const rel of all) {
    const target =
      subPath === '.' ? rel : relative(subPath, rel).replaceAll('\\', '/')
    if (re.test(rel) || re.test(target)) {
      if (files.length >= maxResults) {
        truncated = true
        break
      }
      files.push(rel)
    }
  }
  return { files, truncated }
}

export function searchFiles(
  root: string,
  query: string,
  subPath = '.',
  isRegex = false,
  maxResults = 50,
) {
  const re = isRegex ? new RegExp(query) : null
  const matches: { path: string; line: number; text: string }[] = []
  let truncated = false
  for (const rel of walkFiles(root, subPath)) {
    const full = join(root, rel)
    const stat = lstatSync(full, { throwIfNoEntry: false })
    if (!stat || stat.size > 1048576) continue
    const buf = readFileSync(full)
    if (buf.includes(0)) continue
    const lines = buf.toString('utf8').split(/\r?\n/)
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      if (re ? re.test(line) : line.includes(query)) {
        if (matches.length >= maxResults) {
          truncated = true
          return { matches, truncated }
        }
        matches.push({ path: rel, line: i + 1, text: line.slice(0, 300) })
      }
    }
  }
  return { matches, truncated }
}

export function gitInfo(
  root: string,
  action: 'status' | 'diff' | 'log',
  opts: { path?: string; staged?: boolean; limit?: number } = {},
) {
  if (isManagedClone(root)) checkCloneConfig(root)
  const args = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null']
  if (action === 'status') {
    args.push('status', '--short', '--branch')
  } else if (action === 'diff') {
    args.push('diff', '--no-ext-diff', '--no-textconv')
    if (opts.staged) args.push('--staged')
  } else {
    const n = Math.min(Math.max(opts.limit ?? 10, 1), 50)
    args.push('log', `--max-count=${n}`, '--oneline')
  }
  if (opts.path) {
    const target = safePath(root, opts.path)
    args.push('--', relative(root, target) || '.')
  }
  const res = spawnSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    timeout: 30000,
    maxBuffer: 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  })
  if (res.error) throw res.error
  if (res.status !== 0)
    throw Error((res.stderr || res.stdout || 'git command failed').trim())
  return { action, output: clip(res.stdout ?? '') }
}

export function currentBranch(root: string): string | null {
  const res = spawnSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
    cwd: root,
    encoding: 'utf8',
    timeout: 5000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  })
  if (res.status !== 0) return null
  const name = (res.stdout ?? '').trim()
  return name && name !== 'HEAD' ? name : null
}

export function runExec(
  root: string,
  cmd: string,
  args: string[],
  timeoutSecs = 60,
) {
  const env: NodeJS.ProcessEnv = {}
  for (const k of ['PATH', 'HOME', 'USER', 'LANG', 'LC_ALL', 'TMPDIR']) {
    if (process.env[k] !== undefined) env[k] = process.env[k]
  }
  env.GIT_TERMINAL_PROMPT = '0'
  const res = spawnSync(cmd, args, {
    cwd: root,
    encoding: 'utf8',
    timeout: Math.min(Math.max(timeoutSecs, 1), 300) * 1000,
    maxBuffer: 2 * 1024 * 1024,
    env,
  })
  const timed_out =
    (res.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT'
  if (res.error && !timed_out) throw res.error
  return {
    exit_code: res.status ?? (timed_out ? 124 : 1),
    timed_out,
    stdout: clip(res.stdout ?? ''),
    stderr: clip(res.stderr ?? ''),
  }
}
