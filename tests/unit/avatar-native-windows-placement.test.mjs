import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = rel => readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8')
const layoutSrc = read('desktop/src-tauri/src/layout.rs')
const mainSrc = read('desktop/src-tauri/src/main.rs')
const winSrc = read('desktop/src-tauri/src/windows_window.rs')

test('Windows enables fit_character and 420px bottom panel space alongside macOS', () => {
  assert.match(layoutSrc, /cfg!\(any\(target_os\s*=\s*"macos",\s*target_os\s*=\s*"windows"\)\)\s*&&\s*panel/)
  assert.match(mainSrc, /cfg!\(any\(target_os\s*=\s*"macos",\s*target_os\s*=\s*"windows"\)\)\s*&&\s*panel\s*\{\s*layout::fit_character/)
})

test('Windows installs WM_GETMINMAXINFO hook before initial resize and uses custom drag', () => {
  const installIdx = mainSrc.indexOf('windows_window::install(&win)')
  const resizeIdx = mainSrc.indexOf('resize_avatar(&win,&size,true,true)')
  assert.ok(installIdx > 0 && resizeIdx > installIdx, 'Windows window hook must be installed before resize_avatar')
  assert.match(mainSrc, /#\[cfg\(target_os\s*=\s*"windows"\)\]\s*\{\s*windows_window::begin_drag\(window\)\s*\}/)
  assert.match(mainSrc, /#\[cfg\(not\(any\(target_os\s*=\s*"macos",\s*target_os\s*=\s*"windows"\)\)\)\]\s*window\.start_dragging\(\)/)
  assert.match(mainSrc, /windows_window::is_dragging\(\)/)
})

test('windows_window raises max_track_size, handles swapped mouse buttons, and moves on UI thread without locks', () => {
  assert.match(winSrc, /WM_GETMINMAXINFO/)
  assert.match(winSrc, /GWLP_WNDPROC/)
  assert.match(winSrc, /max_track_size\.y\s*=\s*info\.max_track_size\.y\.max\(8192\)/)
  assert.match(winSrc, /SM_SWAPBUTTON/)
  assert.match(winSrc, /run_on_main_thread/)
  assert.match(winSrc, /SetWindowPos\([\s\S]*SWP_NOSIZE\s*\|\s*SWP_NOZORDER\s*\|\s*SWP_NOACTIVATE/)
  assert.equal((winSrc.match(/\.lock\(\)/g) || []).length, 0, 'windows_window must use atomics, not mutex locks')
})
