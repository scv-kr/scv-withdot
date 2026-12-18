import { realpath } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { projectRoot } from './workspace.js'
import { EventHub } from './events.js'
import { retryBusy, Tasks, terminal } from './tasks.js'

export const usage = `scv-withdot [command]
  setup | help | --help | -h
  events status
  project move --from /absolute/previous/project
  task list [--state active|terminal|STATE] [--limit N]
  task status ID | result ID | watch ID [--timeout-secs N]
  task send ID MESSAGE | wake ID | cancel ID
  check list --workspace PATH
  check set --workspace PATH --name NAME [--timeout-secs N] -- COMMAND [ARG...]
  check remove --workspace PATH --name NAME
  rules show | set [--text TEXT | --clear-text] [--branch NAME | --clear-branch]
인수가 없으면 stdio MCP 서버를 시작합니다.
연결 안내  scv-withdot setup
npx 실행   npx --yes --allow-git=root github:scv-kr/scv-withdot setup`

export const setupGuide = `scv-withdot 연결 안내
이 명령은 안내만 출력합니다. 연결 정보와 구독을 저장하지 않습니다.

1. 로컬 MCP 등록
   Linux에서 Node.js 22.13 이상과 Git을 준비하세요. npm 12 기준 등록 예시입니다.
   command = npx
   args = ["--yes", "--allow-git=root", "github:scv-kr/scv-withdot"]
   서버 인수에 setup을 넣지 마세요. 프로젝트 폴더에서 Codex 또는 agy와 CLI를 시작하세요.
   Git 루트별로 작업과 규칙을 구분합니다. Git 밖에서는 실행 폴더가 기준입니다.
   기존 전역 규칙은 자동 적용되지 않습니다. 프로젝트별로 rules set과 rules show를 사용하세요.

2. HTTPS 연결
   임시 주소를 쓰려면 cloudflared를 설치하고 DOT_PUBLIC_ORIGIN을 비워 두세요.
   재시작 후에는 새 주소로 다시 연결하세요. 고정 주소를 쓰려면 프록시를 설정하세요.
   https://dot.example.com → http://127.0.0.1:18788
   DOT_PUBLIC_ORIGIN=https://dot.example.com
   도메인을 실제 값으로 바꾸세요. 포트를 바꾸면 DOT_LOCAL_PORT와 프록시 대상을 맞추세요.
   같은 홈의 클라이언트들은 HTTP 서버와 터널을 공유합니다. 설정 변경 후 모두 재시작하세요.

3. 승인과 권한
   서버 실행 중 ~/.scv-withdot/connection.json의 url 전체(/mcp 포함)를 Dot에 등록하세요.
   직접 시작한 승인 화면의 도메인과 콜백 호스트를 확인한 뒤 approvalKey를 입력하세요.
   키를 채팅에 공유하지 마세요. 아래 옵션은 기본적으로 꺼져 있습니다.
   DOT_LOCK_REGISTRATION=1  고정 주소 등록을 마친 뒤 새 OAuth 등록 차단
   DOT_ALLOW_CHECKS=1       edit 작업에서 사전 등록한 검사 실행
   DOT_ALLOW_SHELL=1        edit 작업에서 셸 실행 허용
   셸 명령은 격리되지 않습니다. 신뢰하는 프로젝트에서만 권한을 켜세요.

4. 이벤트 구독
   Dot이 events/subscribe로 task.dispatched를 웹훅 구독하고 refreshBefore 전에 갱신하도록 하세요.
   scv-withdot events status로 구독을 확인하세요. no_active_subscription이면 재구독하세요.
   Dot은 get_assignment로 작업을 받고 submit_result 후 다음 작업을 확인합니다.

5. 첫 작업과 문제 해결
   프로젝트 절대 경로를 넣어 로컬 task_create를 호출하세요.
   {"assistant":"dot","kind":"review","workspace":"/absolute/project","instructions":"최근 커밋을 검토하세요."}
   기본 복제본 .scv-withdot/dot은 첫 수락 시 갱신합니다. workspace_exact를 true로 지정하면
   원본 폴더를 직접 사용하며 자동 갱신과 수동 fetch를 건너뜁니다.
   scv-withdot task list로 대기 순서를, scv-withdot task status ID로 상태를 확인하세요.
   wake_delivered는 웹훅 전달 성공입니다. accepted가 되지 않으면 Dot의 get_assignment 호출을 확인하세요.
   wake_failed이면 구독을 확인하고 scv-withdot task wake ID로 재시도하세요.
   task send를 반복하면 메시지가 중복됩니다.`

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name)
  if (i === -1) return undefined
  if (i + 1 >= args.length) throw Error(`Missing value for ${name}`)
  return args[i + 1]
}

function taskNumber(args: string[], name: string) {
  if (args.some(arg => arg.startsWith(name + '=')) || args.indexOf(name) !== args.lastIndexOf(name))
    throw Error(`Expected a single ${name} N`)
  const raw = flag(args, name)
  if (raw === undefined) return undefined
  const value = Number(raw)
  if (!raw.trim() || !Number.isFinite(value) || value < 0)
    throw Error(`${name} must be a finite non-negative number`)
  return value
}

export async function runCli(dir: string, argv: string[]): Promise<number> {
  const [group, sub, ...rest] = argv
  let hub: Promise<EventHub> | undefined
  const events = () => (hub ??= EventHub.open(join(dir, 'subscriptions.json')))
  if (group === 'events') {
    if (sub === 'status') {
      const store = await events()
      console.log(JSON.stringify(await retryBusy(() => store.status()), null, 2))
      return 0
    }
    throw Error('Usage: scv-withdot events status')
  }
  const project = await projectRoot()
  const tasks = await Tasks.open(
    join(dir, 'tasks.sqlite'),
    project,
    async (t, signal) => (await events()).dispatch(t, signal),
  )
  if (group === 'project' && sub === 'move') {
    if (rest.length !== 2 || rest[0] !== '--from')
      throw Error('Usage: scv-withdot project move --from /previous/project')
    console.log(JSON.stringify(await tasks.moveProject(rest[1])))
    return 0
  }
  if (group === 'task') {
    if (sub === 'list') {
      const state = flag(rest, '--state')
      const limit = taskNumber(rest, '--limit')
      if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1))
        throw Error('--limit must be a positive integer')
      const jobs = await retryBusy(() => tasks.list(state, limit, true))
      if (!jobs.length) {
        console.log('No tasks.')
        return 0
      }
      for (const t of jobs) {
        const queue = t.queue_position ? '  #' + t.queue_position : ''
        const wait = t.waiting_reason ? '  ' + t.waiting_reason + ' ' + t.waiting_secs + 's' : ''
        const warning = t.stalled ? '  stalled ' + t.idle_secs + 's' : ''
        console.log(
          `${t.id}  ${t.state.padEnd(14)}  ${t.kind.padEnd(6)}  ${t.updated_at}  ${t.workspace}${queue}${wait}${warning}${t.stale_wake ? '  unclaimed ' + t.unclaimed_secs + 's' : ''}`,
        )
      }
      return 0
    }
    if (sub === 'status' && rest[0]) {
      const task = await retryBusy(() => tasks.get(rest[0]))
      console.log(JSON.stringify({ ...task, ...await retryBusy(() => tasks.metrics(task)) }, null, 2))
      return 0
    }
    if (sub === 'result' && rest[0]) {
      const t = await retryBusy(() => tasks.info(rest[0]))
      if (!terminal(t.state)) {
        console.error(`Task ${t.id} is not finished (state: ${t.state})`)
        return 3
      }
      console.log(JSON.stringify(t.result, null, 2))
      return t.state === 'completed' ? 0 : 3
    }
    if (sub === 'send' && rest[0] && rest.length >= 2) {
      const t = await retryBusy(() => tasks.info(rest[0]))
      const text = rest.slice(1).join(' ').trim()
      if (!text) throw Error('Empty message')
      const seq = await retryBusy(() => tasks.message(t, 'owner', text))
      const out = await tasks.wakeAndWait(t)
      console.log(JSON.stringify({ id: t.id, seq, ...out }))
      return out.wake.outcome === 'delivered' ? 0 : 2
    }
    if (sub === 'wake' && rest[0]) {
      const out = await tasks.wakeAndWait(await retryBusy(() => tasks.info(rest[0])))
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
      const t = await retryBusy(() => tasks.cancel(rest[0]))
      console.log(JSON.stringify({ id: t.id, state: t.state }))
      return 0
    }
    if (sub === 'watch' && rest[0]) {
      const id = rest[0]
      const timeoutSecs = taskNumber(rest.slice(1), '--timeout-secs') ?? 300
      const deadline = Date.now() + Math.max(timeoutSecs, 1) * 1000
      if (!Number.isFinite(deadline)) throw Error('--timeout-secs is too large')
      let cursor = { activity: 0, messages: 0 }
      for (;;) {
        const {
          task: t,
          activity,
          messages,
          next_cursor,
        } = await retryBusy(() => tasks.updates(id, cursor, -1))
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
    const path = flag(rest, '--workspace')
    if (!path) throw Error('Missing --workspace <path>')
    const ws = await realpath(path).catch(() => resolve(path))
    if (await projectRoot(ws) !== project) throw Error('Workspace belongs to another project')
    if (sub === 'set') {
      const name = flag(rest, '--name')
      if (!name) throw Error('Missing --name <name>')
      const sep = rest.indexOf('--')
      if (sep === -1 || sep + 1 >= rest.length)
        throw Error('Missing command after --')
      const timeoutRaw = flag(rest.slice(0, sep), '--timeout-secs')
      const saved = await retryBusy(() => tasks.setCheck(
        ws,
        name,
        rest.slice(sep + 1),
        timeoutRaw ? Number(timeoutRaw) : 120,
      ))
      console.log(JSON.stringify(saved, null, 2))
      return 0
    }
    if (sub === 'list') {
      console.log(JSON.stringify(await retryBusy(() => tasks.listChecks(ws)), null, 2))
      return 0
    }
    if (sub === 'remove') {
      const name = flag(rest, '--name')
      if (!name) throw Error('Missing --name <name>')
      const removed = await retryBusy(() => tasks.removeCheck(ws, name))
      console.log(JSON.stringify({ removed }))
      return removed ? 0 : 1
    }
    throw Error(
      'Usage: scv-withdot check <set --workspace <path> --name <name> [--timeout-secs <N>] -- <cmd...>|list --workspace <path>|remove --workspace <path> --name <name>>',
    )
  }
  if (group === 'rules') {
    if (sub === 'show') {
      console.log(JSON.stringify(await retryBusy(() => tasks.getRules()), null, 2))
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
      console.log(JSON.stringify(await retryBusy(() => tasks.setRules({ text, branch })), null, 2))
      return 0
    }
    throw Error(
      'Usage: scv-withdot rules <show|set [--text <text>|--clear-text] [--branch <name>|--clear-branch]>',
    )
  }
  return -1
}
