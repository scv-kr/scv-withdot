#!/usr/bin/env node
import { started, useUpdate } from './update.js'
import { mkdirSync, lstatSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { attach, serve } from './service.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { runCli, setupGuide, usage } from './cli.js'
import { EventHub } from './events.js'
import { developer } from './mcp.js'
import { projectRoot } from './workspace.js'
import { Tasks } from './tasks.js'

const args = process.argv.slice(2)
if (args.length === 1 && ['setup', 'help', '--help', '-h'].includes(args[0])) {
  console.log(args[0] === 'setup' ? setupGuide : usage)
} else {
  process.umask(0o077)
  const dir = join(homedir(), '.scv-withdot')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const info = lstatSync(dir)
  if (!info.isDirectory() || info.mode & 0o077)
    throw Error('Expected private ~/.scv-withdot directory')
  if (args.length === 1 && args[0] === '--http-service') await serve(dir)
  else if (args.length) {
    try {
      const code = await runCli(dir, args)
      if (code === -1) console.error(usage)
      process.exitCode = code === -1 ? 1 : code
    } catch (e) {
      console.error((e as Error).message)
      process.exitCode = 1
    }
  } else if (!(await useUpdate(dir))) await start(dir)
}
async function start(dir: string) {
  ;(globalThis as Record<symbol, unknown>)[started] = true
  const events = await EventHub.open(join(dir, 'subscriptions.json'))
  const tasks = await Tasks.open(join(dir, 'tasks.sqlite'), await projectRoot(), (t, signal) =>
    events.dispatch(t, signal),
  )
  const local = developer(tasks)
  const controller = new AbortController()
  let lease: Awaited<ReturnType<typeof attach>> | undefined
  async function stop(error?: Error) {
    if (controller.signal.aborted) return
    controller.abort()
    if (error) console.error(error.message)
    const code = error ? 1 : 0
    process.stdin.pause()
    setTimeout(() => process.exit(code), 3000).unref()
    await local.close().catch(() => {})
    await tasks.drain()
    if (lease && !lease.destroyed) {
      const closed = once(lease, 'close').catch(() => {})
      lease.end()
      await closed
    }
    process.exit(code)
  }
  process.once('SIGINT', () => void stop())
  process.once('SIGTERM', () => void stop())
  process.stdin.once('end', () => void stop())
  process.stdin.once('close', () => void stop())
  process.stdin.once('error', () => void stop())
  process.stdout.once('error', stop)
  process.stdout.once('close', () => void stop())
  try {
    lease = await attach(dir, controller.signal, stop)
    await local.connect(new StdioServerTransport())
  } catch (e) {
    await stop(e as Error)
  }
}
