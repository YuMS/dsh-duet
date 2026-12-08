import assert from 'node:assert/strict'
import test from 'node:test'
import {
  WAKE_PREFERENCES_KEY,
  WAKE_IDLE_TIERS,
  DEFAULT_WAKE_PREFERENCES,
  readWakePreferences,
  saveWakePreferences,
  normalizeWakeKeyword,
  normalizeWakeIdleMs,
  normalizeWakeThreshold,
  effectiveWakeKeyword,
  recommendWakeThreshold,
} from '../../src/shared/wake-preferences.mjs'

const storage = initial => {
  const rows = new Map(initial === undefined ? [] : [[WAKE_PREFERENCES_KEY, initial]])
  return { getItem: key => rows.get(key) ?? null, setItem: (key, value) => rows.set(key, value) }
}

test('wake is opt-in, backward compatible, and corrupt stored preferences fall back safely', () => {
  for (const value of [null, 'no-json', '[]', '{}']) {
    assert.deepEqual(readWakePreferences(storage(value)), DEFAULT_WAKE_PREFERENCES)
  }
  // Backward compatibility with legacy v1 stored shape {enabled, keyword}
  assert.deepEqual(readWakePreferences(storage('{"enabled":true,"keyword":"小奏"}')), {
    enabled: true, idleMs: 30_000, threshold: 0.25, keyword: '小奏',
  })
  // Corrupt keyword in stored JSON degrades to empty (follows nickname), never crashes
  assert.deepEqual(readWakePreferences(storage('{"enabled":true,"keyword":"<script>"}')), {
    enabled: true, idleMs: 30_000, threshold: 0.25, keyword: '',
  })
  assert.deepEqual(readWakePreferences(null), DEFAULT_WAKE_PREFERENCES)
  assert.deepEqual(readWakePreferences({ getItem() { throw Error('denied') } }), DEFAULT_WAKE_PREFERENCES)
})

test('idle tiers, threshold bounds, bilingual keywords, and partial updates are validated', () => {
  assert.deepEqual(WAKE_IDLE_TIERS, [10_000, 30_000, 60_000, 180_000])
  const state = storage()
  assert.deepEqual(saveWakePreferences({ enabled: true, idleMs: 10_000, threshold: 0.35, keyword: ' Hey Duet ' }, state), {
    enabled: true, idleMs: 10_000, threshold: 0.35, keyword: 'Hey Duet',
  })
  assert.deepEqual(saveWakePreferences({ enabled: false }, state), {
    enabled: false, idleMs: 10_000, threshold: 0.35, keyword: 'Hey Duet',
  })
  assert.equal(normalizeWakeKeyword(''), '')
  assert.equal(normalizeWakeKeyword('小奏'), '小奏')
  assert.equal(normalizeWakeKeyword('duet'), 'duet')
  assert.equal(normalizeWakeKeyword('小D'), '小D')
  for (const bad of ['<script>', '小奏！', 'a\nb', 'a'.repeat(25)]) {
    assert.throws(() => normalizeWakeKeyword(bad), /invalid_wake_keyword/)
  }
  assert.throws(() => normalizeWakeIdleMs(5000), /invalid_wake_idle_ms/)
  assert.throws(() => normalizeWakeThreshold(0.05), /invalid_wake_threshold/)
  assert.throws(() => normalizeWakeThreshold(0.9), /invalid_wake_threshold/)
  assert.throws(() => saveWakePreferences({ enabled: true }, null), /wake_storage_unavailable/)
})

test('effectiveWakeKeyword follows assistant nickname with duet default and recommendWakeThreshold computes safe margin', () => {
  assert.equal(effectiveWakeKeyword({ keyword: '' }, null), 'duet')
  assert.equal(effectiveWakeKeyword({ keyword: '' }, '小奏'), '小奏')
  assert.equal(effectiveWakeKeyword({ keyword: '你好奏' }, '奏'), '你好奏')
  assert.equal(recommendWakeThreshold([]), null)
  assert.equal(recommendWakeThreshold([0.42, 0.38, 0.45]), 0.30)
  assert.equal(recommendWakeThreshold([0.12, 0.14, 0.11]), 0.15)
  assert.equal(recommendWakeThreshold([0.85, 0.90, 0.80]), 0.45)
  // Outlier drop when >= 4 samples
  assert.equal(recommendWakeThreshold([0.12, 0.50, 0.52, 0.55]), 0.40)
})
