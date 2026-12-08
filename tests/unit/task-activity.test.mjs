import test from 'node:test'
import assert from 'node:assert/strict'
import {
  TaskActivityTracker,
  clipProgressLine,
  formatThinkingActivity,
  formatToolActivity,
} from '../../src/host/task-activity.mjs'

function fakeCtx() {
  const handlers = new Map()
  return {
    on(event, fn) {
      let set = handlers.get(event)
      if (!set) handlers.set(event, set = new Set())
      set.add(fn)
      return () => set.delete(fn)
    },
    emit(event, ...args) {
      for (const fn of [...(handlers.get(event) || [])]) fn(...args)
    },
    count(event) {
      return handlers.get(event)?.size || 0
    },
  }
}

test('clipProgressLine picks first non-empty line and truncates cleanly by display width', () => {
  assert.equal(clipProgressLine('\n  \n  Also adjust the cream to slightly warmer? Keep as is.\nSecond line'), 'Also adjust the cream to slightly warmer?…')
  assert.equal(clipProgressLine('Pwsh - Re-render green version preview'), 'Pwsh - Re-render green version preview')
  assert.equal(clipProgressLine('Read image - preview.png'), 'Read image - preview.png')
  assert.equal(clipProgressLine('Think - 先检查一下当前任务卡片的样式和桌面悬浮窗高度限制看看会不会撑爆'), 'Think - 先检查一下当前任务卡片的样式和桌面…')
  assert.equal(clipProgressLine('   \n\t  '), '')
})

test('formatThinkingActivity prefixes Think - and truncates long lines', () => {
  assert.equal(
    formatThinkingActivity('Also adjust the cream to slightly warmer? Keep as is. Also the paw toe lines #E9BB8B on cream — fine.'),
    'Think - Also adjust the cream to slightly…',
  )
  assert.equal(
    formatThinkingActivity('\n\nThe green cat looks decent. Issues:\n1. blush'),
    'Think - The green cat looks decent. Issues:',
  )
  assert.equal(formatThinkingActivity('   '), '')
})

test('formatToolActivity formats DSH worker tools and skips orchestrator internal tools', () => {
  assert.equal(formatToolActivity('pwsh', JSON.stringify({ description: 'Re-render green version preview', command: 'python render.py' })), 'Pwsh - Re-render green version preview')
  assert.equal(formatToolActivity('bash', JSON.stringify({ command: 'npm test\necho done' })), 'Bash - npm test')
  assert.equal(formatToolActivity('read_image', JSON.stringify({ path: 'C:\\Users\\alice\\work\\preview.png' })), 'Read image - preview.png')
  assert.equal(formatToolActivity('read', JSON.stringify({ file_path: '/workspace/src/host/plugin.mjs' })), 'Read - plugin.mjs')
  assert.equal(formatToolActivity('edit', JSON.stringify({ path: 'src/avatar/surface.mjs' })), 'Edit - surface.mjs')
  assert.equal(formatToolActivity('write', JSON.stringify({ path: 'src/host/task-activity.mjs' })), 'Write - task-activity.mjs')
  assert.equal(formatToolActivity('glob', JSON.stringify({ pattern: 'src/**/*.mjs' })), 'Glob - src/**/*.mjs')
  assert.equal(formatToolActivity('grep', JSON.stringify({ pattern: 'taskRows' })), 'Grep - taskRows')
  assert.equal(formatToolActivity('web_search', JSON.stringify({ query: 'dsh duet' })), 'Web search - dsh duet')
  assert.equal(formatToolActivity('subagent', JSON.stringify({ description: 'Inspect renderer styles' })), 'Subagent - Inspect renderer styles')
  assert.equal(formatToolActivity('todo_write', JSON.stringify({ todos: [{ status: 'completed', content: 'A' }, { status: 'in_progress', content: 'Update card styles' }] })), 'Todo - Update card styles')
  assert.equal(formatToolActivity('custom_tool_name', '{invalid json'), 'Custom tool name')
  assert.equal(formatToolActivity('orchestrator_report', JSON.stringify({ state: 'ready', summary: 'done' })), '')
  assert.equal(formatToolActivity('orchestrator_ack', JSON.stringify({ text: 'ok' })), '')
})

test('TaskActivityTracker streams reasoning with first-line lock, updates on tool calls, ignores non-workers/subagents, and clears on turn end', () => {
  const ctx = fakeCtx()
  const tracker = new TaskActivityTracker(ctx, { throttleMs: 0 })
  const workerId = 'worker-' + 'a'.repeat(32)
  const subagentId = 'worker-' + 'b'.repeat(32)
  let notifications = 0
  const unsub = tracker.subscribe(() => { notifications++ })

  // Non-worker and subagent sessions are ignored
  ctx.emit('agent/assistant-stream', { agent: { id: 'orchestrator-' + 'c'.repeat(32) }, frame: { type: 'chunk', chunk: { type: 'reasoning-delta', text: 'Ignore me' } } })
  ctx.emit('agent/assistant-stream', { agent: { id: subagentId, session: { header: { origin: 'subagent', delegationDepth: 1 } } }, frame: { type: 'chunk', chunk: { type: 'reasoning-delta', text: 'Ignore subagent' } } })
  assert.equal(tracker.get(subagentId), null)
  assert.equal(notifications, 0)

  // Step 1: reasoning streams then locks once first line finishes / hits width cap
  ctx.emit('agent/assistant-stream', { agent: { id: workerId }, frame: { type: 'start', attemptId: 'a1', turn: 1, step: 1 } })
  ctx.emit('agent/assistant-stream', { agent: { id: workerId }, frame: { type: 'chunk', chunk: { type: 'reasoning-delta', text: 'Also adjust the cream ' } } })
  assert.equal(tracker.get(workerId)?.text, 'Think - Also adjust the cream')
  ctx.emit('agent/assistant-stream', { agent: { id: workerId }, frame: { type: 'chunk', chunk: { type: 'reasoning-delta', text: 'to slightly warmer? Keep as is.\nSecond line ignored' } } })
  assert.equal(tracker.get(workerId)?.text, 'Think - Also adjust the cream to slightly…')
  const countAfterLock = notifications
  ctx.emit('agent/assistant-stream', { agent: { id: workerId }, frame: { type: 'chunk', chunk: { type: 'reasoning-delta', text: 'More tokens after lock should not churn' } } })
  assert.equal(notifications, countAfterLock)

  // Tool call delta placeholder -> block-end / tool/call exact description
  ctx.emit('agent/assistant-stream', { agent: { id: workerId }, frame: { type: 'chunk', chunk: { type: 'tool-call-delta', name: 'pwsh', argumentsDelta: '{' } } })
  assert.equal(tracker.get(workerId)?.text, 'Pwsh…')
  ctx.emit('agent/assistant-stream', { agent: { id: workerId }, frame: { type: 'chunk', chunk: { type: 'block-end', block: { type: 'tool-call', name: 'pwsh', arguments: JSON.stringify({ description: 'Re-render green version preview' }) } } } })
  assert.equal(tracker.get(workerId)?.text, 'Pwsh - Re-render green version preview')

  // Durable tool/call event updates immediately
  ctx.emit('session/event', { id: workerId }, { type: 'tool/call', data: { name: 'read_image', arguments: JSON.stringify({ path: '/tmp/preview.png' }) } })
  assert.equal(tracker.get(workerId)?.text, 'Read image - preview.png')

  // Step 2: frame.type === 'start' resets lock for next thinking block
  ctx.emit('agent/assistant-stream', { agent: { id: workerId }, frame: { type: 'start', attemptId: 'a2', turn: 1, step: 2 } })
  assert.equal(tracker.get(workerId)?.text, 'Read image - preview.png', 'keeps previous label until next delta arrives')
  ctx.emit('agent/assistant-stream', { agent: { id: workerId }, frame: { type: 'chunk', chunk: { type: 'reasoning-delta', text: 'The green cat looks decent. Issues:\n' } } })
  assert.equal(tracker.get(workerId)?.text, 'Think - The green cat looks decent. Issues:')

  // turn/end clears live entry so finished tasks do not keep stale thinking
  ctx.emit('session/event', { id: workerId }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  assert.equal(tracker.get(workerId), null)

  // Non-streaming assistant/message fallback
  ctx.emit('session/event', { id: workerId }, {
    type: 'assistant/message',
    data: { message: { role: 'assistant', content: [{ type: 'reasoning', text: 'Fallback reasoning line\nsecond' }] } },
  })
  assert.equal(tracker.get(workerId)?.text, 'Think - Fallback reasoning line')

  // turn/start clears previous turn state
  ctx.emit('session/event', { id: workerId }, { type: 'turn/start', data: { turn: 2 } })
  assert.equal(tracker.get(workerId), null)

  unsub()
  tracker.dispose()
  assert.equal(ctx.count('agent/assistant-stream'), 0)
  assert.equal(ctx.count('session/event'), 0)
})
