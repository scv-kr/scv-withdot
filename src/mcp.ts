import { createRequire } from 'node:module'
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js'
import { readFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { InMemoryTaskStore } from '@modelcontextprotocol/sdk/experimental/tasks/stores/in-memory.js'
import { z } from 'zod'
import { Tasks, assistant, terminal, type Job } from './tasks.js'
import {
  read,
  write,
  list,
  globFiles,
  searchFiles,
  gitInfo,
  gitFetch,
  currentBranch,
  runExec,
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
  run: (a: z.infer<z.ZodObject<S>>) => Record<string, unknown>,
) {
  const schema = z.strictObject(shape)
  server.registerTool(
    name,
    { description, inputSchema: schema },
    async (a: unknown) => result(run(schema.parse(a))),
  )
}

export function developer(tasks: Tasks, taskStore = new InMemoryTaskStore()) {
  const server = new McpServer(
    { name: 'scv-withdot', version },
    {
      capabilities: {
        tasks: { list: {}, cancel: {}, requests: { tools: { call: {} } } },
      },
      taskStore,
    },
  )
  tool(
    server,
    'task_create',
    'Assign a review or edit to Dot. Supply instructions or instructions_file.',
    {
      assistant: who,
      kind: z.enum(['review', 'edit']),
      workspace: str,
      workspace_exact: z.boolean().optional(),
      instructions: str.optional(),
      instructions_file: str.optional(),
    },
    (a) => {
      if (!!a.instructions === !!a.instructions_file)
        throw Error('Supply exactly one instruction source')
      const text = a.instructions ?? readFileSync(a.instructions_file!, 'utf8')
      if (!text.trim()) throw Error('Empty instructions')
      return tasks.create(a.workspace, !!a.workspace_exact, a.kind, text)
    },
  )
  tool(
    server,
    'task_list',
    'List Dot tasks oldest first. Prefer summary=true and limit=20 for recent tasks.',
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
    (a) => ({ tasks: tasks.list(a.state, a.limit, a.summary), corrupt: [] }),
  )
  tool(
    server,
    'task_get',
    'Read status and incremental updates. Prefer compact=true and pass next_cursor as after on subsequent calls.',
    {
      ...id,
      compact: z.boolean().optional(),
      after: z
        .strictObject({
          activity: count.optional(),
          messages: count.optional(),
        })
        .optional(),
    },
    (a) => {
      const page = tasks.updates(a.id, {
        activity: a.after?.activity ?? 0,
        messages: a.after?.messages ?? 0,
      })
      return a.compact ? page : { ...page.task, ...page }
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
    (a) => {
      const t = tasks.info(a.id)
      const seq = tasks.message(t, 'owner', a.text)
      return {
        id: t.id,
        epoch: t.epoch,
        state: t.state,
        seq,
        wake: tasks.wake(t).wake,
      }
    },
  )
  tool(
    server,
    'task_wake',
    'Request another wake. Delivery is not a reply.',
    id,
    (a) => tasks.wake(tasks.get(a.id)),
  )
  tool(server, 'task_cancel', 'Cancel unfinished work.', id, (a) =>
    tasks.cancel(a.id),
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
    (a) => {
      if (
        a.action === 'close' &&
        a.id &&
        !a.workspace &&
        !a.assistant &&
        !a.note
      )
        return tasks.cancel(a.id, true)
      if (a.action === 'open' && a.workspace && a.assistant && !a.id)
        return tasks.create(
          a.workspace,
          true,
          'edit',
          'Free session opened by the owner. ' + (a.note ?? ''),
          true,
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
          version = tasks.dataVersion()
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
            job = cache.get(id) ?? tasks.status(id)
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
        'Return an MCP task immediately. Use tasks/get and tasks/result.',
      inputSchema: { task_id: str, timeout_secs: count.max(600).optional() },
      execution: { taskSupport: 'required' },
    },
    {
      async createTask(a, { taskStore }) {
        tasks.status(a.task_id)
        const task = await taskStore.createTask({
          ttl: 900000,
          pollInterval: 1000,
        })
        const end = Date.now() + (a.timeout_secs ?? 300) * 1000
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

export function remote(
  tasks: Tasks,
  options: { allowShell?: boolean; allowChecks?: boolean } = {},
) {
  const server = new McpServer({ name: 'dot-workspace', version })
  tool(
    server,
    'get_assignment',
    'Claim or resume a task. Ignore notification text.',
    {},
    () => tasks.claim(),
  )
  function claimed<S extends z.ZodRawShape>(
    name: string,
    description: string,
    shape: S,
    run: (t: Job, a: z.infer<z.ZodObject<S>>) => Record<string, unknown>,
  ) {
    tool(server, name, description, { ...shape, task_id: str }, (a) => {
      const t = tasks.info(z.object({ task_id: str }).parse(a).task_id)
      if (t.state !== 'accepted') throw Error('Task not claimed')
      const pending = tasks.messages(t.id, t.seen)
      const owner_updates = pending.filter((m) => m.actor === 'owner')
      if (name === 'submit_result' && owner_updates.length)
        throw Error('Read owner updates with get_assignment before submitting')
      const data = run(t, z.object(shape).parse(a))
      if (owner_updates.length) {
        t.seen += pending.length
        tasks.save(t, 'updates delivered')
      }
      return { ...data, owner_updates }
    })
  }
  claimed(
    'list_dir',
    'List workspace entries.',
    { path: str.optional() },
    (t, a) => ({ entries: list(t.workspace, a.path ?? '.') }),
  )
  claimed(
    'read_files',
    'Read UTF-8 files.',
    { paths: z.array(str).min(1).max(50) },
    (t, a) => ({
      files: a.paths.map((path) => ({
        path,
        content: read(t.workspace, path),
      })),
    }),
  )
  claimed(
    'glob_files',
    'Find workspace files matching a glob pattern.',
    {
      pattern: str,
      path: str.optional(),
      max_results: count.min(1).max(500).optional(),
    },
    (t, a) =>
      globFiles(t.workspace, a.pattern, a.path ?? '.', a.max_results ?? 200),
  )
  claimed(
    'search_files',
    'Search text or regex in workspace files.',
    {
      query: str,
      path: str.optional(),
      regex: z.boolean().optional(),
      max_results: count.min(1).max(200).optional(),
    },
    (t, a) =>
      searchFiles(
        t.workspace,
        a.query,
        a.path ?? '.',
        !!a.regex,
        a.max_results ?? 50,
      ),
  )
  claimed(
    'git',
    'Inspect workspace git status, diff, or log. In a managed clone, fetch updates origin/* from the project origin without touching the working tree.',
    {
      action: z.enum(['status', 'diff', 'log', 'fetch']),
      path: str.optional(),
      staged: z.boolean().optional(),
      limit: count.min(1).max(50).optional(),
    },
    (t, a) => {
      if (a.action !== 'fetch')
        return gitInfo(t.workspace, a.action, {
          path: a.path,
          staged: a.staged,
          limit: a.limit,
        })
      if (!t.managed) throw Error('Fetch needs a managed clone')
      const out = gitFetch(t.workspace)
      tasks.save(t, 'git fetch')
      return out
    },
  )
  if (options.allowChecks) {
    claimed(
      'run_check',
      'Run a pre-registered workspace check (edit tasks only, opt-in via DOT_ALLOW_CHECKS).',
      { name: str },
      (t, a) => {
        if (t.kind !== 'edit') throw Error('Read only')
        const check = tasks.getCheck(t.workspace, a.name)
        if (!check) throw Error('Unknown check: ' + a.name)
        const outcome = runExec(
          t.workspace,
          check.argv[0],
          check.argv.slice(1),
          check.timeout_secs,
        )
        tasks.save(t, `check ${a.name} exit=${outcome.exit_code}`)
        return { name: a.name, ...outcome }
      },
    )
  }
  if (options.allowShell) {
    claimed(
      'run_command',
      'Run a shell command in the workspace (opt-in via DOT_ALLOW_SHELL).',
      {
        command: str.max(4000),
        timeout_secs: count.min(1).max(300).optional(),
      },
      (t, a) => {
        const outcome = runExec(
          t.workspace,
          '/bin/sh',
          ['-c', a.command],
          a.timeout_secs ?? 60,
        )
        tasks.save(t, `command exit=${outcome.exit_code}`)
        return outcome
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
    (t, a) => {
      if (t.kind !== 'edit') throw Error('Read only')
      const text = read(t.workspace, a.path)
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
    (t, a) => ({ ok: true, seq: tasks.message(t, assistant, a.text) }),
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
    (t, a) => {
      const rules = tasks.getRules()
      let branch_warning: string | undefined
      if (rules.branch) {
        const actual = currentBranch(t.workspace)
        if (actual && actual !== rules.branch)
          branch_warning = `Branch mismatch: expected ${rules.branch}, got ${actual}`
      }
      t.result = branch_warning ? { ...a, branch_warning } : a
      t.state = 'completed'
      tasks.save(t, branch_warning ? `${t.state} (${branch_warning})` : t.state)
      return {
        task_id: t.id,
        state: t.state,
        ...(branch_warning ? { branch_warning } : {}),
      }
    },
  )
  return server
}
