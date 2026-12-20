import assert from 'node:assert/strict'
import test from 'node:test'
import {
  selectCuaApproval,
  buildCuaApprovalChoices,
  formatCuaApprovalPrompt,
} from '../../src/client/cua-approval.mjs'

test('selectCuaApproval matches cua-app-access and cua-system-input and ignores regular questions', () => {
  const appPending = {
    key: 'question:cua:1',
    kind: 'question',
    sessionId: 'cua-abc',
    questions: [{
      id: 'cua-app-access',
      question: 'Allow computer use to launch if needed, read, capture, and control Google Chrome?',
      options: [
        { label: 'Allow for this session' },
        { label: 'Deny' },
        { label: 'Always allow' },
        { label: 'Always deny' },
      ],
      intent: {
        kind: 'approval',
        approve: 'Allow for this session',
        reject: 'Deny',
        remember: { approve: 'Always allow', reject: 'Always deny' },
        subject: { name: 'Google Chrome' },
      },
    }],
    answer: async () => {},
  }
  const selected = selectCuaApproval(appPending)
  assert.ok(selected)
  assert.equal(selected.subjectName, 'Google Chrome')

  const choices = buildCuaApprovalChoices(selected)
  assert.deepEqual(
    choices.map(c => [c.id, c.label, c.value, c.primary]),
    [
      ['always', '始终允许', 'Always allow', true],
      ['session', '仅本次允许', 'Allow for this session', false],
      ['deny', '拒绝', 'Deny', false],
    ],
  )

  const prompt = formatCuaApprovalPrompt(selected)
  assert.match(prompt.heading, /Google Chrome/)
  assert.match(prompt.detail, /Google Chrome/)
  assert.match(prompt.bubble, /Google Chrome/)

  const sysInputPending = {
    key: 'question:cua:2',
    kind: 'question',
    sessionId: 'cua-abc',
    questions: [{
      id: 'cua-system-input',
      question: 'Allow system input?',
      options: [{ label: 'Allow for this session' }, { label: 'Deny' }],
      intent: { kind: 'approval', approve: 'Allow for this session', reject: 'Deny' },
    }],
    answer: async () => {},
  }
  const sysSelected = selectCuaApproval(sysInputPending)
  assert.ok(sysSelected)
  assert.deepEqual(
    buildCuaApprovalChoices(sysSelected).map(c => [c.label, c.value]),
    [['允许本次会话', 'Allow for this session'], ['拒绝', 'Deny']],
  )
  assert.match(formatCuaApprovalPrompt(sysSelected).heading, /系统级输入/)

  // Ordinary non-CUA question is ignored
  assert.equal(selectCuaApproval({
    key: 'q:1',
    kind: 'question',
    sessionId: 's1',
    questions: [{ id: 'pick-color', question: 'Color?', options: [{ label: 'Red' }] }],
  }), null)
})
