import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DEFAULT_RECOMMENDED_CUA_MODEL,
  DEFAULT_MIN_CUA_DSH_VERSION,
  readCuaPreferences,
  saveCuaPreferences,
  parseDshVersion,
  compareDshVersions,
  normalizeRecommendedCuaModel,
  matchesRecommendedModel,
  formatCuaModelLabel,
  stripTrailingEffortFromLabel,
} from '../../src/shared/cua-preferences.mjs'
import { needsCuaPreflightDialog } from '../../src/client/cua-preflight.mjs'

function memoryStorage() {
  const map = new Map()
  return {
    getItem: k => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)) },
  }
}

test('DSH semver comparison handles prerelease rc tags and stable releases', () => {
  assert.equal(DEFAULT_MIN_CUA_DSH_VERSION, '0.3.0-rc.2')
  assert.equal(compareDshVersions('0.3.0-rc.2', '0.3.0-rc.2'), 0)
  assert.equal(compareDshVersions('0.3.0-rc.3', '0.3.0-rc.2'), 1)
  assert.equal(compareDshVersions('0.3.0-rc.10', '0.3.0-rc.3'), 1)
  assert.equal(compareDshVersions('0.3.0', '0.3.0-rc.3'), 1)
  assert.equal(compareDshVersions('0.3.0-rc.1', '0.3.0-rc.2'), -1)
  assert.equal(compareDshVersions('0.2.9', '0.3.0-rc.2'), -1)
  assert.equal(compareDshVersions('0.4.0', '0.3.0-rc.2'), 1)
  assert.equal(parseDshVersion('not-a-version'), null)
  assert.equal(compareDshVersions('bad', '0.3.0-rc.2'), null)
})

test('recommended CUA model normalization, matching, and formatting', () => {
  assert.deepEqual(DEFAULT_RECOMMENDED_CUA_MODEL, {
    provider: 'deepseek-account',
    model: 'deepseek-flash',
    reasoningEffort: 'low',
    label: 'DeepSeek-V4.1-Flash',
  })
  assert.equal(normalizeRecommendedCuaModel(null), null)
  assert.equal(normalizeRecommendedCuaModel({ provider: '', model: 'x' }), undefined)
  assert.deepEqual(
    normalizeRecommendedCuaModel({ provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'low', label: 'DeepSeek-V4.1-Flash' }),
    DEFAULT_RECOMMENDED_CUA_MODEL,
  )
  assert.equal(
    matchesRecommendedModel({ provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'LOW' }, DEFAULT_RECOMMENDED_CUA_MODEL),
    true,
  )
  assert.equal(
    matchesRecommendedModel({ provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'low' }, DEFAULT_RECOMMENDED_CUA_MODEL, { ignoreProvider: true }),
    true,
  )
  assert.equal(
    matchesRecommendedModel({ provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' }, DEFAULT_RECOMMENDED_CUA_MODEL),
    false,
  )
  assert.equal(
    matchesRecommendedModel({ provider: 'deepseek-account', model: 'deepseek-reasoner', reasoningEffort: 'low' }, DEFAULT_RECOMMENDED_CUA_MODEL),
    false,
  )
  assert.equal(matchesRecommendedModel(null, null), true)
  assert.equal(stripTrailingEffortFromLabel('DeepSeek-V4.1-Flash Low', 'low'), 'DeepSeek-V4.1-Flash')
  assert.equal(stripTrailingEffortFromLabel('DeepSeek-V4.1-Flash', 'low'), 'DeepSeek-V4.1-Flash')
  assert.equal(formatCuaModelLabel({ provider: 'p', model: 'deepseek-flash', reasoningEffort: 'low' }), 'deepseek-flash（思考等级：Low）')
  assert.equal(formatCuaModelLabel(DEFAULT_RECOMMENDED_CUA_MODEL), 'DeepSeek-V4.1-Flash（思考等级：Low）')
  assert.equal(
    formatCuaModelLabel({ provider: 'p', model: 'deepseek-flash', reasoningEffort: 'low', label: 'DeepSeek-V4.1-Flash Low' }),
    'DeepSeek-V4.1-Flash（思考等级：Low）',
  )
  assert.equal(
    formatCuaModelLabel({ provider: 'p', model: 'deepseek-flash', reasoningEffort: 'high' }, { modelName: 'DeepSeek-V4.1-Flash', effortName: 'High', effortIsDefault: true }),
    'DeepSeek-V4.1-Flash（思考等级：High，默认）',
  )
})

test('CUA voice broadcast preferences persist cleanly and drive preflight dialog decisions', () => {
  const storage = memoryStorage()
  assert.deepEqual(readCuaPreferences(storage), { voiceBroadcast: false, voiceBroadcastChosen: false })

  const ready = { ok: true, blockers: [], recommended_model: DEFAULT_RECOMMENDED_CUA_MODEL, model_matches: true }
  // First click always asks voice broadcast choice
  assert.equal(needsCuaPreflightDialog(ready, readCuaPreferences(storage)), true)

  const saved = saveCuaPreferences({ voiceBroadcast: true, voiceBroadcastChosen: true }, storage)
  assert.deepEqual(saved, { voiceBroadcast: true, voiceBroadcastChosen: true })
  assert.deepEqual(readCuaPreferences(storage), { voiceBroadcast: true, voiceBroadcastChosen: true })

  // Ready + chosen + matched model => zero popup
  assert.equal(needsCuaPreflightDialog(ready, saved), false)
  // Model mismatch => popup
  assert.equal(needsCuaPreflightDialog({ ...ready, model_matches: false }, saved), true)
  // Blockers => popup
  assert.equal(needsCuaPreflightDialog({ ...ready, ok: false, blockers: [{ code: 'cua_plugin_disabled' }] }, saved), true)
})
