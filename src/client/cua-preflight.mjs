/** Preflight readiness modal for CUA Direct mode: DSH version, CUA plugin, OS permissions, recommended model, and first-use voice broadcast choice. */
import { readCuaPreferences, saveCuaPreferences } from '../shared/cua-preferences.mjs'
import { identityFetch } from './identity.mjs?v=0.5.0'

const MODAL_STYLES = `
dialog.dt-cua-modal{max-width:480px;width:calc(100vw - 40px);border:1px solid light-dark(#cbd7cf,#35483d);border-radius:18px;padding:24px;background:light-dark(#fff,#161e1a);color:light-dark(#1d3328,#e5eee8);font:14px/1.6 system-ui,-apple-system,"PingFang SC",sans-serif;box-shadow:0 18px 60px #0006;text-align:start}
dialog.dt-cua-modal::backdrop{background:#0007;backdrop-filter:blur(2px)}
dialog.dt-cua-modal *{box-sizing:border-box}
dialog.dt-cua-modal h2{margin:0 0 8px;font-size:18px;font-weight:700;letter-spacing:-.02em}
dialog.dt-cua-modal .sub{margin:0 0 16px;font-size:13px;color:light-dark(#52685b,#9fb2a5)}
dialog.dt-cua-modal .stack{display:grid;gap:12px}
dialog.dt-cua-modal .card{padding:14px 16px;border-radius:12px;border:1px solid light-dark(#d5dfd8,#2d3f34);background:light-dark(#f6faf7,#1c2722)}
dialog.dt-cua-modal .card.blocker{border-color:light-dark(#e6b8b8,#6c383e);background:light-dark(#fff5f5,#2a1b1d)}
dialog.dt-cua-modal .card.recommend{border-color:light-dark(#9fd0b4,#2f6b4e);background:light-dark(#eff9f3,#182a21)}
dialog.dt-cua-modal .card-title{font-weight:650;font-size:14px;margin:0 0 4px}
dialog.dt-cua-modal .card-detail{font-size:12.5px;color:light-dark(#4e6357,#a8bbb0);margin:0}
dialog.dt-cua-modal .card.blocker .card-title{color:light-dark(#9f222c,#ffb3bc)}
dialog.dt-cua-modal .check-row{display:flex;align-items:flex-start;gap:10px;margin-top:10px;cursor:pointer;font-size:13px}
dialog.dt-cua-modal .check-row input{margin-top:3px;accent-color:#2c8a5e;flex-shrink:0}
dialog.dt-cua-modal .choices{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;margin-top:8px}
dialog.dt-cua-modal button.choice{display:grid;align-content:start;gap:4px;padding:12px 14px;border-radius:12px;border:1.5px solid light-dark(#cbd7cf,#35483d);background:transparent;color:inherit;text-align:start;cursor:pointer;font:inherit}
dialog.dt-cua-modal button.choice[aria-pressed=true]{border-color:light-dark(#1e7a50,#89deb1);background:light-dark(#e9f7ef,#1e3428)}
dialog.dt-cua-modal button.choice strong{font-size:13.5px}
dialog.dt-cua-modal button.choice small{font-size:12px;color:light-dark(#52685b,#9fb2a5);line-height:1.45}
dialog.dt-cua-modal .meta{display:flex;flex-wrap:wrap;gap:6px 14px;margin-top:12px;font-size:12px;color:light-dark(#5b7164,#8ea396)}
dialog.dt-cua-modal .status{margin-top:10px;font-size:12.5px;color:light-dark(#9f222c,#ffb3bc);min-height:0}
dialog.dt-cua-modal .status:empty{display:none}
dialog.dt-cua-modal .actions{display:flex;justify-content:flex-end;gap:10px;margin-top:18px;flex-wrap:wrap}
dialog.dt-cua-modal button.btn{padding:8px 15px;border-radius:9px;border:1px solid light-dark(#cbd7cf,#3b4f42);background:transparent;color:inherit;font:600 13px/1.4 inherit;cursor:pointer}
dialog.dt-cua-modal button.btn.primary{background:light-dark(#1f7a50,#b3e9cb);border-color:transparent;color:light-dark(#fff,#12281b)}
dialog.dt-cua-modal button.btn:disabled{opacity:.5;cursor:default}
dialog.dt-cua-modal .inline-action{margin-top:8px}
@media(max-width:440px){dialog.dt-cua-modal .choices{grid-template-columns:1fr}}
`

let activeDialog = null

async function fetchReadiness(fetchImpl) {
  const response = await fetchImpl('/duplex-control/api/voice/cua-readiness', {
    credentials: 'same-origin',
    cache: 'no-store',
    signal: AbortSignal.timeout(8000),
  })
  if (!response.ok) throw new Error(`readiness_http_${response.status}`)
  return response.json()
}

async function applyRecommendedModel(fetchImpl) {
  const response = await fetchImpl('/duplex-control/api/voice/cua-apply-model', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', 'X-Duplex-Settings': '1' },
    body: JSON.stringify({}),
    signal: AbortSignal.timeout(10000),
  })
  const payload = await response.json().catch(() => ({}))
  if (!response.ok || payload.ok !== true) {
    throw new Error(payload.detail || payload.error_code || `HTTP ${response.status}`)
  }
  return payload
}

async function openOsSettings(fetchImpl, permission) {
  const response = await fetchImpl('/duplex-control/api/voice/cua-open-os-settings', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', 'X-Duplex-Settings': '1' },
    body: JSON.stringify({ permission }),
    signal: AbortSignal.timeout(8000),
  })
  if (!response.ok) {
    const payload = await response.json().catch(() => ({}))
    throw new Error(payload.detail || `HTTP ${response.status}`)
  }
}

export function needsCuaPreflightDialog(readiness, prefs) {
  if (!readiness) return false
  if (Array.isArray(readiness.blockers) && readiness.blockers.length > 0) return true
  if (!prefs?.voiceBroadcastChosen) return true
  if (readiness.recommended_model && readiness.model_matches === false) return true
  return false
}

export async function runCuaPreflight({ fetchImpl = identityFetch, origin = 'page', storage } = {}) {
  const prefs = readCuaPreferences(storage)
  let readiness
  try {
    readiness = await fetchReadiness(fetchImpl)
  } catch {
    // If readiness endpoint is unreachable (e.g., host mid-restart), fail closed with a clear notice in caller.
    return { ok: false, error: 'cua_readiness_unavailable' }
  }
  if (!needsCuaPreflightDialog(readiness, prefs)) {
    return { ok: true, voiceBroadcast: prefs.voiceBroadcast, readiness }
  }
  if (activeDialog) {
    activeDialog.querySelector('button')?.focus()
    return { ok: false, cancelled: true }
  }

  return new Promise(resolve => {
    const dialog = document.createElement('dialog')
    dialog.id = 'duet-cua-preflight'
    dialog.className = 'dt-cua-modal'
    dialog.dataset.duetAvatarSurface = '100'
    dialog.dataset.duetSurfaceOrigin = origin
    activeDialog = dialog

    const style = document.createElement('style')
    style.textContent = MODAL_STYLES
    const body = document.createElement('div')
    dialog.append(style, body)

    let settled = false
    let selectedBroadcast = prefs.voiceBroadcast
    let switchModelChecked = readiness.recommended_available === true

    const finish = result => {
      if (settled) return
      settled = true
      if (activeDialog === dialog) activeDialog = null
      try { dialog.close() } catch {}
      dialog.remove()
      resolve(result)
    }

    dialog.addEventListener('cancel', event => {
      event.preventDefault()
      finish({ ok: false, cancelled: true })
    })

    const render = () => {
      body.replaceChildren()
      const currentPrefs = readCuaPreferences(storage)
      const blockers = Array.isArray(readiness.blockers) ? readiness.blockers : []
      const hasBlockers = blockers.length > 0
      const needModelPrompt = Boolean(readiness.recommended_model && readiness.model_matches === false)
      const needBroadcastPrompt = !currentPrefs.voiceBroadcastChosen

      const heading = document.createElement('h2')
      heading.textContent = hasBlockers ? '开启电脑操作 (CUA) 前需先调整' : '电脑操作 (CUA) 启动设置'
      const sub = document.createElement('p')
      sub.className = 'sub'
      sub.textContent = hasBlockers
        ? '检测到以下环境要求尚未满足，完成修改后点击“重新检测”即可继续。'
        : '确认以下配置后将立即开启电脑操作模式。'

      const stack = document.createElement('div')
      stack.className = 'stack'
      const status = document.createElement('div')
      status.className = 'status'
      status.setAttribute('role', 'status')

      if (hasBlockers) {
        for (const item of blockers) {
          const card = document.createElement('div')
          card.className = 'card blocker'
          const title = document.createElement('div')
          title.className = 'card-title'
          title.textContent = item.title || item.code
          const detail = document.createElement('p')
          detail.className = 'card-detail'
          detail.textContent = item.detail || ''
          card.append(title, detail)
          if (item.action?.kind === 'open_os_settings' && item.action.permission) {
            const openBtn = document.createElement('button')
            openBtn.type = 'button'
            openBtn.className = 'btn inline-action'
            openBtn.textContent = item.action.label || '打开系统设置'
            openBtn.onclick = async () => {
              openBtn.disabled = true
              status.textContent = ''
              try {
                await openOsSettings(fetchImpl, item.action.permission)
                status.textContent = '已请求打开系统设置，授权完成后请点击“重新检测”。'
              } catch (error) {
                status.textContent = `无法自动打开系统设置：${error.message}，请手动前往系统设置开启。`
              } finally {
                openBtn.disabled = false
              }
            }
            card.append(openBtn)
          }
          stack.append(card)
        }
      } else {
        if (needModelPrompt) {
          const card = document.createElement('div')
          card.className = 'card recommend'
          const recName = readiness.recommended_model_name || readiness.recommended_model_label || 'DeepSeek-V4.1-Flash'
          const recEffort = readiness.recommended_reasoning_effort_label || ''
          const curName = readiness.current_model_name || readiness.current_model_label || '默认模型'
          const curEffort = readiness.current_reasoning_effort_label || ''
          const effortOnly = readiness.same_model_effort_only === true && Boolean(recEffort)
          const title = document.createElement('div')
          title.className = 'card-title'
          title.textContent = effortOnly
            ? `推荐调整思考等级：${recEffort}`
            : recEffort
              ? `推荐模型：${recName} · 思考等级：${recEffort}`
              : `推荐切换模型：${recName}`
          const detail = document.createElement('p')
          detail.className = 'card-detail'
          if (effortOnly) {
            detail.textContent = readiness.recommended_available
              ? `当前模型已是「${curName}」，思考等级为「${curEffort || '未设置'}」。电脑操作推荐将思考等级设为「${recEffort}」，响应更快。`
              : `当前模型已是「${curName}」，思考等级为「${curEffort || '未设置'}」。服务端推荐将思考等级设为「${recEffort}」，但当前模型目录暂不支持该思考等级，可继续使用当前配置。`
          } else {
            const curText = readiness.current_model_label || curName
            const recText = readiness.recommended_model_label || recName
            detail.textContent = readiness.recommended_available
              ? `当前任务模型为「${curText}」。电脑操作推荐使用「${recText}」，响应更快。`
              : `当前任务模型为「${curText}」。电脑操作推荐使用「${recText}」，但当前 DSH 模型目录暂未发现该模型，可继续使用当前模型。`
          }
          card.append(title, detail)
          if (readiness.recommended_available) {
            const label = document.createElement('label')
            label.className = 'check-row'
            const checkbox = document.createElement('input')
            checkbox.type = 'checkbox'
            checkbox.checked = switchModelChecked
            checkbox.dataset.cuaSwitchModel = ''
            checkbox.onchange = () => { switchModelChecked = checkbox.checked }
            const span = document.createElement('span')
            span.textContent = effortOnly
              ? `将「${recName}」的思考等级设为 ${recEffort}（推荐）`
              : `将任务模型切换为 ${readiness.recommended_model_label || recName}（推荐）`
            label.append(checkbox, span)
            card.append(label)
          }
          stack.append(card)
        }

        if (needBroadcastPrompt) {
          const card = document.createElement('div')
          card.className = 'card'
          const title = document.createElement('div')
          title.className = 'card-title'
          title.textContent = '是否开启语音播报？'
          const detail = document.createElement('p')
          detail.className = 'card-detail'
          detail.textContent = '此处将作为默认设置；随时可在 duet 设置 → 电脑操作 (CUA) 修改，运行中也可通过形象下方或界面上的声音按钮临时切换。'
          const choices = document.createElement('div')
          choices.className = 'choices'
          choices.setAttribute('role', 'group')
          choices.setAttribute('aria-label', '电脑操作语音播报')

          const buttons = []
          const syncChoices = () => {
            for (const [btn, val] of buttons) btn.setAttribute('aria-pressed', String(selectedBroadcast === val))
          }
          for (const [val, labelText, desc] of [
            [true, '开启语音播报', '语音回复并播报电脑操作结果，同时显示文字'],
            [false, '仅显示文字', '不播放语音，在形象上方实时显示对话与操作进度'],
          ]) {
            const btn = document.createElement('button')
            btn.type = 'button'
            btn.className = 'choice'
            btn.dataset.cuaBroadcastChoice = val ? 'on' : 'off'
            const strong = document.createElement('strong')
            strong.textContent = labelText
            const small = document.createElement('small')
            small.textContent = desc
            btn.append(strong, small)
            btn.onclick = () => { selectedBroadcast = val; syncChoices() }
            buttons.push([btn, val])
            choices.append(btn)
          }
          syncChoices()
          card.append(title, detail, choices)
          stack.append(card)
        }
      }

      const meta = document.createElement('div')
      meta.className = 'meta'
      const metaParts = [
        `DSH：${readiness.dsh_version || '未知'}${readiness.min_cua_dsh_version ? `（要求 ≥ ${readiness.min_cua_dsh_version}）` : ''}`,
        `CUA 插件：${readiness.cua_plugin_ready ? '已就绪' : readiness.cua_enabled ? '未就绪' : '未开启'}`,
      ]
      if (readiness.current_model_name) {
        metaParts.push(`当前模型：${readiness.current_model_name}${readiness.current_reasoning_effort_label ? ` · 思考等级：${readiness.current_reasoning_effort_label}` : ''}`)
      } else if (readiness.current_model_label) {
        metaParts.push(`当前模型：${readiness.current_model_label}`)
      }
      for (const text of metaParts) {
        const span = document.createElement('span')
        span.textContent = text
        meta.append(span)
      }

      const actions = document.createElement('div')
      actions.className = 'actions'

      const cancelBtn = document.createElement('button')
      cancelBtn.type = 'button'
      cancelBtn.className = 'btn'
      cancelBtn.textContent = '取消'
      cancelBtn.onclick = () => finish({ ok: false, cancelled: true })

      if (hasBlockers) {
        const retryBtn = document.createElement('button')
        retryBtn.type = 'button'
        retryBtn.className = 'btn primary'
        retryBtn.dataset.cuaRetry = ''
        retryBtn.textContent = '重新检测'
        retryBtn.onclick = async () => {
          retryBtn.disabled = true
          status.textContent = ''
          try {
            readiness = await fetchReadiness(fetchImpl)
            switchModelChecked = readiness.recommended_available === true
            const latestPrefs = readCuaPreferences(storage)
            if (!needsCuaPreflightDialog(readiness, latestPrefs)) {
              finish({ ok: true, voiceBroadcast: latestPrefs.voiceBroadcast, readiness })
              return
            }
            render()
          } catch (error) {
            status.textContent = `重新检测失败：${error.message}`
            retryBtn.disabled = false
          }
        }
        actions.append(cancelBtn, retryBtn)
      } else {
        const confirmBtn = document.createElement('button')
        confirmBtn.type = 'button'
        confirmBtn.className = 'btn primary'
        confirmBtn.dataset.duetUserGesture = ''
        confirmBtn.dataset.cuaConfirm = ''
        confirmBtn.textContent = '确认并开启'
        confirmBtn.onclick = async () => {
          confirmBtn.disabled = true
          cancelBtn.disabled = true
          status.textContent = ''
          try {
            if (needModelPrompt && readiness.recommended_available && switchModelChecked) {
              const applied = await applyRecommendedModel(fetchImpl)
              if (applied.readiness) readiness = applied.readiness
            }
            let finalBroadcast = currentPrefs.voiceBroadcast
            if (needBroadcastPrompt) {
              const saved = saveCuaPreferences({ voiceBroadcast: selectedBroadcast, voiceBroadcastChosen: true }, storage)
              finalBroadcast = saved.voiceBroadcast
            }
            finish({ ok: true, voiceBroadcast: finalBroadcast, readiness })
          } catch (error) {
            status.textContent = `模型切换失败：${error.message}。可取消勾选切换模型后继续，或稍后重试。`
            confirmBtn.disabled = false
            cancelBtn.disabled = false
          }
        }
        actions.append(cancelBtn, confirmBtn)
      }

      body.append(heading, sub, stack, meta, status, actions)
    }

    render()
    document.body.append(dialog)
    dialog.showModal()
  })
}
