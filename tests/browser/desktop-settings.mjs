/** Real DOM lifecycle for the Desktop-only settings container; no user data. */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { chromium } from 'playwright'
const browser = await chromium.launch({ headless: true })
try {
  const page = await browser.newPage()
  const errors = []; page.on('pageerror', error => errors.push(error.message))
  await page.route('http://localhost:19210/**', async route => {
    const path = new URL(route.request().url()).pathname
    if (path === '/transport.mjs') return route.fulfill({ contentType: 'text/javascript', body:
      await readFile(new URL('../../src/client/transport.mjs', import.meta.url), 'utf8') })
    if (path === '/duet/') return route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<h1>设置已加载</h1>' })
    return route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<a href="/duet/" target="_blank">duet 设置</a>
      <script type="module">
        import { bindSettingsLink } from '/transport.mjs';
        window.dispose = bindSettingsLink(document.querySelector('a'), { location: { protocol: 'dsh-app:' } });
      </script>` })
  })
  await page.goto('http://localhost:19210/')
  await page.waitForFunction(() => typeof window.dispose === 'function')
  await page.getByRole('link', { name: 'duet 设置' }).click()
  await page.frameLocator('iframe').getByRole('heading', { name: '设置已加载' }).waitFor()
  assert.equal(page.url(), 'http://localhost:19210/')
  assert.equal(page.context().pages().length, 1)
  const styles = await page.evaluate(() => {
    const dialog = document.querySelector('dialog[data-duet-settings-dialog]')
    const frame = dialog?.querySelector('iframe[data-duet-settings-frame]')
    const ds = dialog ? getComputedStyle(dialog) : null
    const fs = frame ? getComputedStyle(frame) : null
    return {
      hasDialog: Boolean(dialog),
      bg: ds?.backgroundColor,
      radius: ds?.borderRadius,
      display: ds?.display,
      allow: frame?.getAttribute('allow'),
      frameBorder: fs?.borderTopWidth,
    }
  })
  assert.equal(styles.hasDialog, true)
  assert.equal(styles.bg, 'rgb(16, 22, 20)')
  assert.equal(styles.radius, '20px')
  assert.equal(styles.display, 'flex')
  assert.equal(styles.allow, 'microphone')
  assert.equal(styles.frameBorder, '0px')
  await page.keyboard.press('Escape')
  assert.equal(await page.locator('dialog').count(), 0)
  await page.getByRole('link', { name: 'duet 设置' }).click()
  await page.mouse.click(5, 5)
  assert.equal(await page.locator('dialog').count(), 0, 'backdrop click must close the settings dialog')
  await page.getByRole('link', { name: 'duet 设置' }).click()
  await page.getByRole('button', { name: '关闭设置' }).click()
  assert.equal(await page.locator('iframe').count(), 0)
  // Small viewport: settings dialog stays inside viewport and close button remains reachable.
  await page.setViewportSize({ width: 480, height: 300 })
  await page.getByRole('link', { name: 'duet 设置' }).click()
  const smallBox = await page.locator('dialog[data-duet-settings-dialog]').boundingBox()
  const closeBox = await page.getByRole('button', { name: '关闭设置' }).boundingBox()
  assert.ok(smallBox.x >= 0 && smallBox.y >= 0 && smallBox.x + smallBox.width <= 480 && smallBox.y + smallBox.height <= 300, 'settings dialog must stay within small viewport')
  assert.ok(closeBox.y >= 0 && closeBox.y + closeBox.height <= 300 && closeBox.x + closeBox.width <= 480, 'settings close button must remain reachable on small viewport')
  await page.getByRole('button', { name: '关闭设置' }).click()
  assert.equal(await page.locator('dialog').count(), 0)
  await page.getByRole('link', { name: 'duet 设置' }).click()
  await page.evaluate(() => dispose())
  assert.equal(await page.locator('dialog').count(), 0)
  assert.deepEqual(errors, [])
  console.log('Desktop settings: dark modal shell, iframe fills flex, no popup/navigation, Escape/backdrop/button close, reopen and disposal passed')
} finally { await browser.close() }
