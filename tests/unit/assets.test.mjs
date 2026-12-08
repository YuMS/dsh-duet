import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile } from 'node:fs/promises'
import { publicAsset } from '../../src/host/assets.mjs'

test('wake assets are explicitly allowed and cache only content-addressed model files', async () => {
  const manifest = JSON.parse(await readFile(publicAsset('/duet/wake/manifest.json').url,'utf8'))
  assert.equal(publicAsset('/duet/wake/manifest.json').cacheControl,'no-store')
  for (const [name,hash] of Object.entries(manifest.files)) {
    const path='/duet/wake/'+name
    assert.equal(publicAsset(path).cacheControl,'no-store')
    assert.equal(publicAsset(path,'?v=wrong').cacheControl,'no-store')
    assert.match(publicAsset(path,'?v='+hash).cacheControl,/immutable/)
    assert.ok((await readFile(publicAsset(path).url)).length)
  }
  assert.match(publicAsset('/duet/assets/client/wake-worker.js').contentType,/javascript/)
  for (const path of ['/duet/wake/../src/host/plugin.mjs','/duet/wake/provenance.json',
    '/duet/wake/__proto__','/duet/wake/vendor/other.js']) assert.equal(publicAsset(path),null)
})

test('public client and shared modules exist and expose no host files', async () => {
  for (const path of ['client/browser', 'client/input-effect', 'client/tutorial-adapter', 'client/wake-promo', 'shared/state', 'shared/catalog']) {
    const asset = publicAsset(`/duet/assets/${path}.mjs`)
    assert.ok((await readFile(asset.url, 'utf8')).length)
  }
  for (const path of ['/duet/assets/host/settings.mjs', '/duet/assets/client/../../host/proxy.mjs',
    '/duet/assets/client/entry.js', '/duplex-control/deepseek_harness_voice_proxy.mjs',
    '/duplex-control/deepseek_harness_voice___proto__.mjs']) assert.equal(publicAsset(path), null)
})

test('old browser module URLs preserve renamed exports without exposing host modules', () => {
  assert.match(publicAsset('/duplex-control/deepseek_harness_voice_state.mjs').body, /DuetState as VoiceState/)
  assert.match(publicAsset('/duplex-control/deepseek_harness_voice_browser.mjs').body, /mountDuet as mountVoice/)
  assert.match(publicAsset('/duplex-control/deepseek_harness_voice_tutorial_adapter.mjs').body, /client\/tutorial-adapter.mjs/)
})

test('web avatar endpoints serve single deduplicated copy from assets/avatar/desktop', async () => {
  for (const name of ['renderer.mjs', 'character.glb', 'portrait.png']) {
    const asset = publicAsset(`/duet/avatar/${name}`)
    assert.ok(asset?.url?.pathname.endsWith(`/assets/avatar/desktop/${name}`), name)
    assert.ok((await readFile(asset.url)).length > 0, name)
  }
})
