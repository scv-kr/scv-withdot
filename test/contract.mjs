import { createInterface } from 'node:readline'
import assert from 'node:assert/strict'

export async function checkContract(child, workspace) {
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  let id = 0
  async function request(method, params) {
    child.stdin.write(
      JSON.stringify({ jsonrpc: '2.0', method, params, id: ++id }) + '\n',
    )
    for (;;) {
      const { done, value } = await lines.next()
      assert.ok(!done, 'MCP stopped before replying')
      const reply = JSON.parse(value)
      if (reply.id === id) return reply
    }
  }
  const init = await request('initialize', {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: { name: 'contract', version: '1' },
  })
  assert.ok(init.result.capabilities.tools)
  child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n')
  const list = await request('tools/list', {})
  assert.deepEqual(list.result.tools.map((t) => t.name).sort(), [
    'session',
    'task_cancel',
    'task_create',
    'task_get',
    'task_list',
    'task_send',
    'task_wait',
    'task_wake',
  ])
  const tasks = await request('tools/call', {
    name: 'task_list',
    arguments: { assistant: 'dot' },
  })
  assert.ok(tasks.result && !tasks.result.isError)
  const denied = await request('tools/call', {
    name: 'session',
    arguments: {
      action: 'open',
      assistant: 'gemini-agent',
      workspace: process.cwd(),
    },
  })
  assert.ok(denied.error || denied.result.isError)
  if (workspace) {
    const call = (name, args) =>
      request('tools/call', { name, arguments: args })
    const opened = await call('session', {
      action: 'open',
      assistant: 'dot',
      workspace,
    })
    const task_id = opened.result.structuredContent.task_id
    async function wait(timeout_secs) {
      const reply = await request('tools/call', {
        name: 'task_wait',
        arguments: { task_id, timeout_secs },
        task: {},
      })
      assert.ok(reply.result?.task, JSON.stringify(reply))
      return { taskId: reply.result.task.taskId }
    }
    const direct = await call('task_wait', { task_id, timeout_secs: 0 })
    assert.equal(direct.result?.structuredContent?.timed_out, true, JSON.stringify(direct))
    const long = await wait(5)
    const second = await wait(5)
    const timed = await wait(0)
    const timeout = await request('tasks/result', timed)
    assert.equal(timeout.result.structuredContent.timed_out, true)
    await call('task_cancel', { id: task_id })
    const closed = await call('task_wait', { task_id, timeout_secs: 1 })
    assert.equal(closed.result.structuredContent.state, 'cancelled')
    assert.equal(closed.result.structuredContent.timed_out, false)
    for (const pending of [long, second]) {
      const finished = await request('tasks/result', pending)
      assert.equal(finished.result.structuredContent.state, 'cancelled')
      assert.equal(finished.result.structuredContent.timed_out, false)
    }
  }
}
