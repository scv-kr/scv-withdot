import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'

export function quickTunnel(
  port: number,
  signal: AbortSignal,
  onExit: (error: Error) => void,
) {
  return new Promise<string>((resolve, reject) => {
    signal.throwIfAborted()
    const child = spawn(
      'cloudflared',
      ['tunnel', '--no-autoupdate', '--url', 'http://127.0.0.1:' + port],
      { stdio: ['ignore', 'pipe', 'pipe'], signal },
    )
    signal.addEventListener(
      'abort',
      () => {
        if (!child.pid || child.exitCode !== null || child.signalCode !== null)
          return
        const force = setTimeout(() => child.kill('SIGKILL'), 500)
        child.once('exit', () => clearTimeout(force))
      },
      { once: true },
    )
    const timeout = setTimeout(() => {
      reject(
        new Error(
          'Cloudflare did not provide a Quick Tunnel URL within 45 seconds',
        ),
      )
      child.kill()
    }, 45000)
    const fail = (error: Error) => {
      clearTimeout(timeout)
      reject(error)
      if (!signal.aborted) onExit(error)
    }
    child.once('error', fail)
    child.once('exit', (code) =>
      fail(new Error('cloudflared exited with code ' + code)),
    )
    for (const input of [child.stderr, child.stdout]) {
      createInterface({ input }).on('line', (line) => {
        const match = line.match(
          /https:\/\/[a-z0-9-]+\.trycloudflare\.com(?=\s|$)/,
        )
        if (match) {
          clearTimeout(timeout)
          resolve(match[0])
        }
      })
    }
  })
}
