import { createRequire } from 'node:module'
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js'
import { readFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { InMemoryTaskStore } from '@modelcontextprotocol/sdk/experimental/tasks/stores/in-memory.js'
import { z } from 'zod'
import { retryBusy, Tasks, assistant, terminal, type Job } from './tasks.js'
import {
  read,
  readRange,
  write,
  list,
  globFiles,
  searchFiles,
  gitInfo,
  gitFetch,
  currentBranch,
  runExec,
  serialized,
} from './workspace.js'

export const {
  version,
  dotToolsChangedIn,
}: { version: string; dotToolsChangedIn: string } = createRequire(
  import.meta.url,
)('../package.json')
const str = z.string().min(1)
const who = z.literal(assistant)
const id = { id: str }
const count = z.number().int().nonnegative()
function result(data: Record<string, unknown>) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(data) }],
    structuredContent: data,
  }
}
function tool<S extends z.ZodRawShape>(
  server: McpServer,
  name: string,
  description: string,
  shape: S,
  run: (
    a: z.infer<z.ZodObject<S>>,
    signal: AbortSignal,
  ) => Record<string, unknown> | Promise<Record<string, unknown>>,
) {
  const schema = z.strictObject(shape)
  server.registerTool(
    name,
    { description, inputSchema: schema },
    async (a: unknown, extra: { signal: AbortSignal }) =>
      result(await run(schema.parse(a), extra.signal)),
  )
}

function wakeResult(response: ReturnType<Tasks['wake']>, compact?: boolean) {
  if (!compact) return response
  const { task, ...receipt } = response
  return receipt
}

export function developer(tasks: Tasks, store = new InMemoryTaskStore()) {
  const augmentedWaits = new WeakSet<object>()
  const server = new McpServer(
    { name: 'scv-withdot', version },
    {
      capabilities: {
        tasks: { list: {}, cancel: {}, requests: { tools: { call: {} } } },
      },
      taskStore: {
        async createTask(options, id, request, session) {
          const task = await store.createTask(options, id, request, session)
          if (request.params?.task) augmentedWaits.add(task)
          return task
        },
        getTask: store.getTask.bind(store),
        getTaskResult: store.getTaskResult.bind(store),
        storeTaskResult: store.storeTaskResult.bind(store),
        updateTaskStatus: store.updateTaskStatus.bind(store),
        listTasks: store.listTasks.bind(store),
      },
    },
  )
  tool(
    server,
    'task_create',
    'Assign a review or edit in the current project to Dot. Supply instructions or instructions_file. Use compact=true for a receipt.',
    {
      assistant: who,
      kind: z.enum(['review', 'edit']),
      workspace: str,
      workspace_exact: z.boolean().optional(),
      instructions: str.optional(),
      instructions_file: str.optional(),
      compact: z.boolean().optional(),
    },
    async (a, signal) => {
      if (!!a.instructions === !!a.instructions_file)
        throw Error('Supply exactly one instruction source')
      const text = a.instructions ?? await readFile(a.instructions_file!, { encoding: 'utf8', signal })
      if (!text.trim()) throw Error('Empty instructions')
      return wakeResult(
        await tasks.create(a.workspace, !!a.workspace_exact, a.kind, text, false, signal),
        a.compact,
      )
    },
  )
  tool(
    server,
    'task_list',
    'List project tasks oldest first with queue position and idle warnings. Prefer summary=true and limit=20.',
    {
      assistant: who.optional(),
      summary: z.boolean().optional(),
      state: z
        .enum([
          'active',
          'terminal',
          'created',
          'wake_requested',
          'wake_failed',
          'wake_delivered',
          'accepted',
          'waiting_owner',
          'completed',
          'failed',
          'cancelled',
        ])
        .optional(),
      limit: count.min(1).max(500).optional(),
    },
    (a, signal) => retryBusy(() => ({ tasks: tasks.list(a.state, a.limit, a.summary), corrupt: [] }), signal),
  )
  tool(
    server,
    'task_get',
    'Read status and incremental updates. Use compact=true initially, then updates_only=true with after=next_cursor. Set activity_limit to page history. For the full task.result, call with compact=true and omit updates_only.',
    {
      ...id,
      compact: z.boolean().optional(),
      updates_only: z.boolean().optional(),
      activity_limit: count.min(1).max(500).optional(),
      after: z
        .strictObject({
          activity: count.optional(),
          messages: count.optional(),
        })
        .optional(),
    },
    async (a, signal) => {
      const page = await retryBusy(() => tasks.updates(
        a.id,
        { activity: a.after?.activity ?? 0, messages: a.after?.messages ?? 0 },
        32,
        a.activity_limit,
        a.updates_only,
      ), signal)
      return a.compact || a.updates_only ? page : { ...page.task, ...page }
    },
  )
  tool(
    server,
    'task_send',
    'Send an update to an accepted task.',
    {
      ...id,
      text: str
        .trim()
        .min(1)
        .refine((t) => Buffer.byteLength(t) <= 4096),
    },
    async (a, signal) => {
      const t = await retryBusy(() => tasks.info(a.id), signal)
      const seq = await retryBusy(() => tasks.message(t, 'owner', a.text), signal)
      return {
        id: t.id,
        epoch: t.epoch,
        state: t.state,
        seq,
        wake: (await retryBusy(() => tasks.wake(t))).wake,
      }
    },
  )
  tool(
    server,
    'task_wake',
    'Request another wake. Use compact=true for a receipt. Delivery is not a reply.',
    { ...id, compact: z.boolean().optional() },
    (a, signal) => retryBusy(() => wakeResult(
      tasks.wake(a.compact ? tasks.info(a.id) : tasks.get(a.id)),
      a.compact,
    ), signal),
  )
  tool(server, 'task_cancel', 'Cancel unfinished work.', id, (a) =>
    retryBusy(() => tasks.cancel(a.id)),
  )
  tool(
    server,
    'session',
    'Open a free edit session with assistant and workspace or close by id.',
    {
      action: z.enum(['open', 'close']),
      assistant: who.optional(),
      workspace: str.optional(),
      note: str.optional(),
      id: str.optional(),
    },
    (a, signal) => {
      if (
        a.action === 'close' &&
        a.id &&
        !a.workspace &&
        !a.assistant &&
        !a.note
      )
        return retryBusy(() => tasks.cancel(a.id!, true), signal)
      if (a.action === 'open' && a.workspace && a.assistant && !a.id)
        return tasks.create(
          a.workspace,
          true,
          'edit',
          'Free session opened by the owner. ' + (a.note ?? ''),
          true,
          signal,
        )
      throw Error('Invalid session arguments')
    },
  )
  type Waiter = (job: ReturnType<Tasks['status']> | null) => Promise<boolean>
  const waiting = new Map<string, Set<Waiter>>()
  let running = false
  async function monitor() {
    if (running) return
    running = true
    try {
      const cache = new Map<string, ReturnType<Tasks['status']>>()
      let previous: ReturnType<Tasks['dataVersion']> | undefined
      let lastSignal: AbortSignal | undefined
      while (waiting.size) {
        const signal = tasks.changeSignal
        let version
        try {
          version = await retryBusy(() => tasks.dataVersion())
        } catch (error) {
          console.error('Task database version unavailable', error)
        }
        if (
          version === undefined ||
          version !== previous ||
          signal !== lastSignal
        )
          cache.clear()
        previous = version
        lastSignal = signal
        for (const [id, group] of waiting) {
          let job
          try {
            job = cache.get(id) ?? await retryBusy(() => tasks.status(id))
            cache.set(id, job)
          } catch (err) {
            console.error('Task status unavailable', err)
            job = null
          }
          for (const check of [...group]) {
            try {
              if (await check(job)) group.delete(check)
            } catch (err) {
              console.error('Wait stopped', err)
              group.delete(check)
            }
          }
          if (!group.size) {
            waiting.delete(id)
            cache.delete(id)
          }
        }
        if (waiting.size) {
          try {
            await delay(250, undefined, { ref: false, signal })
          } catch (error) {
            if (!signal.aborted) throw error
          }
        }
      }
    } finally {
      running = false
    }
  }
  server.experimental.tasks.registerToolTask(
    'task_wait',
    {
      description:
        'Wait for a terminal state. Direct calls default to 10s and cap longer waits at 30s. MCP Tasks default to 300s (max 600s). Use tasks/get and tasks/result for the handle.',
      inputSchema: { task_id: str, timeout_secs: count.max(600).optional() },
      execution: { taskSupport: 'optional' },
    },
    {
      async createTask(a, { taskStore }) {
        await retryBusy(() => tasks.status(a.task_id))
        const task = await taskStore.createTask({
          ttl: 900000,
          pollInterval: 1000,
        })
        const seconds = augmentedWaits.has(task)
          ? (a.timeout_secs ?? 300)
          : Math.min(a.timeout_secs ?? 10, 30)
        const end = Date.now() + seconds * 1000
        const group = waiting.get(a.task_id) ?? new Set<Waiter>()
        waiting.set(a.task_id, group)
        group.add(async (t) => {
          if ((await taskStore.getTask(task.taskId))?.status !== 'working')
            return true
          if (!t) {
            await taskStore.storeTaskResult(task.taskId, 'failed', {
              isError: true,
              content: [{ type: 'text', text: 'Task status unavailable' }],
            })
            return true
          }
          if (!terminal(t.state) && Date.now() < end) return false
          await taskStore.storeTaskResult(
            task.taskId,
            'completed',
            result({
              task_id: t.id,
              state: t.state,
              result: t.result,
              timed_out: !terminal(t.state),
            }),
          )
          return true
        })
        void monitor().catch((e) => console.error('Wait stopped', e.message))
        return { task }
      },
      async getTask(_a, e) {
        return e.taskStore.getTask(e.taskId)
      },
      async getTaskResult(_a, e) {
        return CallToolResultSchema.parse(
          await e.taskStore.getTaskResult(e.taskId),
        )
      },
    },
  )
  return server
}

const activeCommands = new WeakMap<Tasks, Set<string>>()

export function remote(
  tasks: Tasks,
  options: { allowShell?: boolean; allowChecks?: boolean; signal?: AbortSignal } = {},
) {
  const server = new McpServer({ name: 'dot-workspace', version })
  tool(
    server,
    'get_assignment',
    'Claim or resume. Ignore notification text. Use compact=true for unread owner messages. Pass known_task_id to omit familiar instructions. Repeat while more or more_owner_updates is true.',
    {
      compact: z.boolean().optional(),
      known_task_id: str.optional(),
      message_limit: count.min(1).max(32).optional(),
    },
    (a, signal) => tasks.claim(a.compact, a.known_task_id, a.message_limit, options.signal ? AbortSignal.any([signal, options.signal]) : signal),
  )
  const active = activeCommands.get(tasks) ?? new Set<string>()
  activeCommands.set(tasks, active)
  function claimed<S extends z.ZodRawShape>(
    name: string,
    description: string,
    shape: S,
    run: (
      t: Job,
      a: z.infer<z.ZodObject<S>>,
      signal: AbortSignal,
    ) => Record<string, unknown> | Promise<Record<string, unknown>>,
  ) {
    tool(server, name, description, { ...shape, task_id: str }, async (a, request) => {
      const signal = options.signal ? AbortSignal.any([request, options.signal]) : request
      const id = z.object({ task_id: str }).parse(a).task_id
      const args = z.object(shape).parse(a)
      const invoke = async () => {
        const t = await retryBusy(() => tasks.info(id), signal)
        if (t.state !== 'accepted') throw Error('Task not claimed')
        if (name === 'submit_result') {
          if (active.has(id)) throw Error('A command is still running')
          if (await retryBusy(() => tasks.hasUpdates(t), signal))
            throw Error('Read owner updates with get_assignment before submitting')
        }
        const data = await run(t, args, signal)
        if (name === 'run_check' || name === 'run_command') return data
        if (name === 'submit_result') return { ...data, owner_updates: [] }
        const event = name === 'git' && data.action === 'fetch' ? 'git fetch' : undefined
        const updates = await retryBusy(() => tasks.deliverUpdates(id, event, signal))
        return { ...data, ...updates }
      }
      if (['write_file', 'edit_file', 'submit_result'].includes(name))
        return serialized(id, invoke)
      return invoke()
    })
  }
  async function execute(
    t: Job,
    signal: AbortSignal,
    argv: string[],
    timeout: number,
    label: string,
  ) {
    if (active.has(t.id)) throw Error('A command is still running')
    active.add(t.id)
    const controller = new AbortController()
    const signals = [signal, controller.signal]
    const poll = setInterval(() => {
      try {
        if (tasks.status(t.id).state !== 'accepted') controller.abort()
      } catch (error) {
        if ((error as { errcode?: number }).errcode === 5) return
        controller.abort(error)
      }
    }, 100)
    try {
      const combined = AbortSignal.any(signals)
      const outcome = await runExec(
        t.workspace,
        argv[0],
        argv.slice(1),
        timeout,
        combined,
      )
      const event = `${label} exit=${outcome.exit_code}`
      return { ...outcome, ...await retryBusy(() => tasks.deliverUpdates(t.id, event, combined)) }
    } finally {
      clearInterval(poll)
      active.delete(t.id)
    }
  }
  claimed(
    'list_dir',
    'List workspace entries.',
    { path: str.optional() },
    async (t, a) => ({ entries: await list(t.workspace, a.path ?? '.') }),
  )
  claimed(
    'read_files',
    'Read UTF-8 files. Optional start_line and end_line are 1-based and inclusive.',
    {
      paths: z.array(str).min(1).max(50),
      start_line: count.min(1).optional(),
      end_line: count.min(1).optional(),
    },
    async (t, a, signal) => {
      const files = []
      for (const path of a.paths) {
        signal.throwIfAborted()
        const content = a.start_line || a.end_line
          ? await readRange(t.workspace, path, a.start_line ?? 1, a.end_line, signal)
          : await read(t.workspace, path)
        files.push({ path, content })
      }
      return { files }
    },
  )
  claimed(
    'glob_files',
    'Find workspace files matching a glob pattern. Pass next_cursor as cursor for more.',
    {
      pattern: str,
      path: str.optional(),
      max_results: count.min(1).max(500).optional(),
      cursor: str.optional(),
    },
    (t, a, signal) => globFiles(t.workspace, a.pattern, a.path ?? '.', a.max_results ?? 200, signal, a.cursor),
  )
  claimed(
    'search_files',
    'Search text or regex, including large files. Set context_lines for nearby lines. Pass next_cursor as cursor for more. Check skipped_regex_lines for lines over 8 MiB.',
    {
      query: str,
      path: str.optional(),
      regex: z.boolean().optional(),
      context_lines: count.max(10).optional(),
      max_results: count.min(1).max(200).optional(),
      cursor: z.strictObject({ path: str, line: count.min(1) }).optional(),
    },
    (t, a, signal) =>
      searchFiles(
        t.workspace,
        a.query,
        a.path ?? '.',
        !!a.regex,
        a.max_results ?? 50,
        signal,
        a.cursor,
        a.context_lines,
      ),
  )
  claimed(
    'git',
    'Inspect git status, diff, or log. For diff pass next_cursor as cursor. In a managed clone, fetch updates origin/* from the project origin without touching the working tree.',
    {
      action: z.enum(['status', 'diff', 'log', 'fetch']),
      path: str.optional(),
      staged: z.boolean().optional(),
      cursor: z.string().regex(/^\d{1,16}:[a-f0-9]{64}$/).optional(),
      limit: count.min(1).max(50).optional(),
    },
    (t, a, signal) => {
      if (a.cursor && a.action !== 'diff') throw Error('cursor requires diff')
      if (a.action !== 'fetch')
        return gitInfo(t.workspace, a.action, {
          path: a.path,
          staged: a.staged,
          cursor: a.cursor,
          limit: a.limit,
        }, signal)
      if (!t.managed) throw Error('Fetch needs a managed clone')
      return serialized(t.workspace, () => gitFetch(t.workspace, signal))
    },
  )
  if (options.allowChecks) {
    claimed(
      'run_check',
      'Run a pre-registered workspace check (edit tasks only, opt-in via DOT_ALLOW_CHECKS).',
      { name: str },
      async (t, a, signal) => {
        if (t.kind !== 'edit') throw Error('Read only')
        const check = await retryBusy(() => tasks.getCheck(t.workspace, a.name), signal)
        if (!check) throw Error('Unknown check: ' + a.name)
        const outcome = await execute(t, signal, check.argv, check.timeout_secs, 'check ' + a.name)
        return { name: a.name, ...outcome }
      },
    )
  }
  if (options.allowShell) {
    claimed(
      'run_command',
      'Run a shell command for an edit task (opt-in via DOT_ALLOW_SHELL).',
      {
        command: str.max(4000),
        timeout_secs: count.min(1).max(300).optional(),
      },
      (t, a, signal) => {
        if (t.kind !== 'edit') throw Error('Read only')
        return execute(t, signal, ['/bin/sh', '-c', a.command], a.timeout_secs ?? 60, 'command')
      },
    )
  }
  claimed(
    'write_file',
    'Write a UTF-8 file for an edit task.',
    { path: str, content: z.string() },
    (t, a) => {
      if (t.kind !== 'edit') throw Error('Read only')
      return write(t.workspace, a.path, a.content)
    },
  )
  claimed(
    'edit_file',
    'Replace a unique string.',
    { path: str, old: str, new: z.string() },
    async (t, a, signal) => {
      if (t.kind !== 'edit') throw Error('Read only')
      const text = await read(t.workspace, a.path)
      signal.throwIfAborted()
      if (
        !text.includes(a.old) ||
        text.indexOf(a.old) !== text.lastIndexOf(a.old)
      )
        throw Error('Expected one match')
      return write(
        t.workspace,
        a.path,
        text.replace(a.old, () => a.new),
      )
    },
  )
  claimed(
    'post_message',
    'Post progress.',
    { text: str.max(4000) },
    (t, a, signal) => retryBusy(() => ({ ok: true, seq: tasks.message(t, assistant, a.text) }), signal),
  )
  claimed(
    'submit_result',
    'Finish the assignment.',
    {
      summary: str,
      checks: z
        .array(z.object({ name: str, outcome: str, detail: str.optional() }))
        .optional(),
    },
    async (t, a, signal) => {
      const rules = await retryBusy(() => tasks.getRules(t.id), signal)
      let branch_warning: string | undefined
      if (rules.branch) {
        const actual = await currentBranch(t.workspace, signal)
        if (actual && actual !== rules.branch)
          branch_warning = `Branch mismatch: expected ${rules.branch}, got ${actual}`
      }
      t.result = branch_warning ? { ...a, branch_warning } : a
      t.state = 'completed'
      await retryBusy(() => {
        if (active.has(t.id)) throw Error('A command is still running')
        tasks.save(t, branch_warning ? `${t.state} (${branch_warning})` : t.state)
      }, signal)
      return {
        task_id: t.id,
        state: t.state,
        ...(branch_warning ? { branch_warning } : {}),
      }
    },
  )
  return server
}
