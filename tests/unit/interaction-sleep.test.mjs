import assert from 'node:assert/strict'
import test from 'node:test'
import { DuetState } from '../../src/shared/state.mjs'

function fixture(options = {}) {
  let wakeSeq = 0
  const connections = [], notices = [], changes = [], events = []
  const state = new DuetState({
    notice: text => notices.push(text),
    changed: s => changes.push({ mode: s.mode, sleeping: s.sleeping, waking: s.waking, ready: s.ready }),
    onSleep: e => events.push({ kind: 'sleep', ...e }),
    onWaking: e => events.push({ kind: 'waking', ...e }),
    onWoken: e => events.push({ kind: 'woken', ...e }),
    onWakeFailed: e => events.push({ kind: 'wake_failed', ...e }),
    createWakeId: () => `wake-${++wakeSeq}`,
    ...options,
    connect(mode, receive, details) {
      const connection = {
        mode, receive, details, states: [], messages: [], closes: [], isPlaying: false,
        sendState(value) { this.states.push(value) },
        send(value) { this.messages.push(value) },
        playing() { return this.isPlaying },
        async close(value) { this.closes.push(value) },
      }
      connections.push(connection)
      return connection
    },
  })
  return {
    state, connections, notices, changes, events,
    ready(sleepSupported = true) { connections.at(-1).receive({ type: 'ready', sleepSupported }) },
  }
}

test('single-connection sleep_standby_v1 sleeps and wakes on the same WebSocket without reconnecting', async () => {
  const f = fixture()
  await f.state.configureWake({ enabled: true, idleSleepMs: 30_000 })
  await f.state.setMode('online')
  f.ready(true)
  assert.equal(f.connections.length, 1)
  assert.equal(f.state.sleeping, false)

  f.connections[0].receive({ type: 'session.sleep', reason: 'interaction_idle', idle_ms: 30_000 })
  assert.equal(f.connections.length, 1, 'sleep never opens a second WebSocket')
  assert.equal(f.state.mode, 'online')
  assert.equal(f.state.transportMode, 'online')
  assert.equal(f.state.sleeping, true)
  assert.equal(f.state.waking, false)
  assert.equal(f.events.at(-1).kind, 'sleep')

  const wakeContext = { sample_rate: 16000, pre_roll_samples: 480000, wake_start_sample: 460000, wake_end_sample: 475000, keyword: 'duet', score: 0.44, threshold: 0.25 }
  assert.equal(f.state.wake({ reason: 'wake_word', wakeContext }), true)
  assert.equal(f.state.wake({ reason: 'wake_word', wakeContext }), false, 'duplicate wake while waking is ignored')
  assert.equal(f.state.sleeping, true, 'avatar remains asleep while acquiring quota')
  assert.equal(f.state.waking, true)
  assert.deepEqual(f.connections[0].messages.at(-1), { type: 'session.wake', wake_id: 'wake-1', reason: 'wake_word', wake_context: wakeContext })

  f.connections[0].receive({ type: 'session.woken', wake_id: 'wake-1' })
  assert.equal(f.connections.length, 1)
  assert.equal(f.state.sleeping, false)
  assert.equal(f.state.waking, false)
  assert.equal(f.events.at(-1).kind, 'woken')
})

test('wake failure and timeout keep sleeping cleanly on the same connection', async () => {
  const f = fixture({ wakeTimeoutMs: 40 })
  await f.state.configureWake({ enabled: true, idleSleepMs: 10_000 })
  await f.state.setMode('online')
  f.ready(true)
  f.connections[0].receive({ type: 'session.sleep', reason: 'interaction_idle', idle_ms: 10_000 })

  assert.equal(f.state.wake({ reason: 'wake_word' }), true)
  f.connections[0].receive({ type: 'session.wake_failed', wake_id: 'wake-1', code: 'capacity_exhausted', retryable: true })
  assert.equal(f.connections.length, 1)
  assert.equal(f.state.sleeping, true)
  assert.equal(f.state.waking, false)
  assert.equal(f.events.at(-1).kind, 'wake_failed')
  assert.equal(f.notices.length, 1)

  assert.equal(f.state.wake({ reason: 'manual_wake' }), true)
  await new Promise(resolve => setTimeout(resolve, 70))
  assert.equal(f.state.sleeping, true)
  assert.equal(f.state.waking, false)
  assert.equal(f.events.at(-1).code, 'wake_timeout')
})

test('live sleep policy updates and disabling wake while sleeping send control frames on the same socket', async () => {
  const f = fixture()
  await f.state.configureWake({ enabled: true, idleSleepMs: 30_000 })
  await f.state.setMode('online')
  f.ready(true)
  await f.state.configureWake({ enabled: true, idleSleepMs: 60_000 })
  assert.deepEqual(f.connections[0].messages.at(-1), { type: 'session.sleep_policy.update', idle_sleep_ms: 60_000 })

  f.connections[0].receive({ type: 'session.sleep', reason: 'interaction_idle', idle_ms: 60_000 })
  await f.state.configureWake({ enabled: false, idleSleepMs: null })
  assert.deepEqual(f.connections[0].messages.slice(-2), [
    { type: 'session.sleep_policy.update', idle_sleep_ms: null },
    { type: 'session.wake', wake_id: 'wake-1', reason: 'sleep_disabled' },
  ])
  assert.equal(f.state.waking, true)
  f.connections[0].receive({ type: 'session.woken', wake_id: 'wake-1' })
  assert.equal(f.state.sleeping, false)
  assert.equal(f.state.waking, false)
})

test('independent broadcast mode never sleeps or handles wake', async () => {
  const f = fixture()
  await f.state.configureWake({ enabled: true, idleSleepMs: 10_000 })
  await f.state.setMode('tts_only')
  f.ready(false)
  f.connections[0].receive({ type: 'session.sleep', reason: 'interaction_idle', idle_ms: 10_000 })
  assert.equal(f.state.sleeping, false)
  assert.equal(f.state.wake(), false)
})
