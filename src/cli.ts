import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { EventHub } from './events.js'
import { Tasks, terminal, wakeMetrics } from './tasks.js'

export const usage = `scv-withdot [command]
  setup | help | --help | -h
  events status
  task list [--state active|terminal|STATE] [--limit N]
  task status ID | result ID | watch ID [--timeout-secs N]
  task send ID MESSAGE | wake ID | cancel ID
  check list --workspace PATH
  check set --workspace PATH --name NAME [--timeout-secs N] -- COMMAND [ARG...]
  check remove --workspace PATH --name NAME
  rules show | set [--text TEXT | --clear-text] [--branch NAME | --clear-branch]
인수가 없으면 stdio MCP 서버를 시작합니다.`

export const setupGuide = `1. Node.js 22.13+, Git을 준비하고 Codex 또는 agy에 scv-withdot을 인수 없이 등록하세요.
2. Quick Tunnel은 cloudflared가 필요합니다. 고정 주소는 DOT_PUBLIC_ORIGIN=https://dot.example.com 형식으로 지정하고 로컬 포트 DOT_LOCAL_PORT(기본 18788)로 연결하세요.
3. 서버를 시작하고 ~/.scv-withdot/connection.json의 url을 Dot에 등록하세요. approvalKey는 승인 창에서만 사용하세요.
4. Dot이 events/subscribe로 task.dispatched를 구독하고 refreshBefore 전에 갱신하도록 하세요.
5. scv-withdot events status로 구독과 만료 경고를 확인하세요.
6. task_create로 작업을 보내고 scv-withdot task status ID로 전달 및 get_assignment 수락 상태를 확인하세요.
7. wake_failed이면 구독을 확인하고 task wake ID로 재시도하세요. task send를 반복하면 메시지가 중복됩니다.`

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name)
  if (i === -1) return undefined
  if (i + 1 >= args.length) throw Error(`Missing value for ${name}`)
  return args[i + 1]
}

export async function runCli(dir: string, argv: string[]): Promise<number> {
  const [group, sub, ...rest] = argv
  let hub: EventHub | undefined
  const events = () => (hub ??= new EventHub(join(dir, 'subscriptions.json')))
  if (group === 'events') {
    if (sub === 'status') {
      console.log(JSON.stringify(events().status(), null, 2))
      return 0
    }
    throw Error('Usage: scv-withdot events status')
  }
  const tasks = new Tasks(join(dir, 'tasks.sqlite'), (t) =>
    events().dispatch(t),
  )
  if (group === 'task') {
    if (sub === 'list') {
      const state = flag(rest, '--state')
      const limitRaw = flag(rest, '--limit')
      const limit = limitRaw ? Number(limitRaw) : 0
      const jobs = tasks.list(state, limit, true)
      if (!jobs.length) {
        console.log('No tasks.')
        return 0
      }
      for (const t of jobs) {
        console.log(
          `${t.id}  ${t.state.padEnd(14)}  ${t.kind.padEnd(6)}  ${t.updated_at}  ${t.workspace}${t.stale_wake ? '  unclaimed ' + t.unclaimed_secs + 's' : ''}`,
        )
      }
      return 0
    }
    if (sub === 'status' && rest[0]) {
      const task = tasks.get(rest[0])
      console.log(JSON.stringify({ ...task, ...wakeMetrics(task) }, null, 2))
      return 0
    }
    if (sub === 'result' && rest[0]) {
      const t = tasks.info(rest[0])
      if (!terminal(t.state)) {
        console.error(`Task ${t.id} is not finished (state: ${t.state})`)
        return 3
      }
      console.log(JSON.stringify(t.result, null, 2))
      return t.state === 'completed' ? 0 : 3
    }
    if (sub === 'send' && rest[0] && rest.length >= 2) {
      const t = tasks.info(rest[0])
      const text = rest.slice(1).join(' ').trim()
      if (!text) throw Error('Empty message')
      const seq = tasks.message(t, 'owner', text)
      const out = await tasks.wakeAndWait(t)
      console.log(JSON.stringify({ id: t.id, seq, ...out }))
      return out.wake.outcome === 'delivered' ? 0 : 2
    }
    if (sub === 'wake' && rest[0]) {
      const out = await tasks.wakeAndWait(tasks.info(rest[0]))
      console.log(
        JSON.stringify({
          task_id: rest[0],
          ...out,
          wake_message: out.wake.reason,
        }),
      )
      return out.wake.outcome === 'delivered' ? 0 : 2
    }
    if (sub === 'cancel' && rest[0]) {
      const t = tasks.cancel(rest[0])
      console.log(JSON.stringify({ id: t.id, state: t.state }))
      return 0
    }
    if (sub === 'watch' && rest[0]) {
      const id = rest[0]
      const timeoutSecs = Number(flag(rest.slice(1), '--timeout-secs') ?? 300)
      const deadline = Date.now() + Math.max(timeoutSecs, 1) * 1000
      let cursor = { activity: 0, messages: 0 }
      for (;;) {
        const {
          task: t,
          activity,
          messages,
          next_cursor,
        } = tasks.updates(id, cursor, -1)
        cursor = next_cursor
        for (const line of activity.lines) console.log(`[activity] ${line}`)
        for (const m of messages)
          console.log(`[${m.actor} #${m.seq}] ${m.text}`)
        if (terminal(t.state)) {
          if (t.result) console.log(JSON.stringify(t.result, null, 2))
          return t.state === 'completed' ? 0 : 3
        }
        if (Date.now() >= deadline) {
          console.error(`Watch timed out (state: ${t.state})`)
          return 4
        }
        await delay(500)
      }
    }
    throw Error(
      'Usage: scv-withdot task <list|status <id>|result <id>|send <id> <text>|wake <id>|cancel <id>|watch <id>>',
    )
  }
  if (group === 'check') {
    const ws = flag(rest, '--workspace')
    if (!ws) throw Error('Missing --workspace <path>')
    if (sub === 'set') {
      const name = flag(rest, '--name')
      if (!name) throw Error('Missing --name <name>')
      const sep = rest.indexOf('--')
      if (sep === -1 || sep + 1 >= rest.length)
        throw Error('Missing command after --')
      const timeoutRaw = flag(rest.slice(0, sep), '--timeout-secs')
      const saved = tasks.setCheck(
        ws,
        name,
        rest.slice(sep + 1),
        timeoutRaw ? Number(timeoutRaw) : 120,
      )
      console.log(JSON.stringify(saved, null, 2))
      return 0
    }
    if (sub === 'list') {
      console.log(JSON.stringify(tasks.listChecks(ws), null, 2))
      return 0
    }
    if (sub === 'remove') {
      const name = flag(rest, '--name')
      if (!name) throw Error('Missing --name <name>')
      const removed = tasks.removeCheck(ws, name)
      console.log(JSON.stringify({ removed }))
      return removed ? 0 : 1
    }
    throw Error(
      'Usage: scv-withdot check <set --workspace <path> --name <name> [--timeout-secs <N>] -- <cmd...>|list --workspace <path>|remove --workspace <path> --name <name>>',
    )
  }
  if (group === 'rules') {
    if (sub === 'show') {
      console.log(JSON.stringify(tasks.getRules(), null, 2))
      return 0
    }
    if (sub === 'set') {
      const clearText = rest.includes('--clear-text')
      const clearBranch = rest.includes('--clear-branch')
      const text = clearText ? null : flag(rest, '--text')
      const branch = clearBranch ? null : flag(rest, '--branch')
      if (text === undefined && branch === undefined)
        throw Error(
          'Specify --text <text>, --clear-text, --branch <name>, or --clear-branch',
        )
      console.log(JSON.stringify(tasks.setRules({ text, branch }), null, 2))
      return 0
    }
    throw Error(
      'Usage: scv-withdot rules <show|set [--text <text>|--clear-text] [--branch <name>|--clear-branch]>',
    )
  }
  return -1
}
