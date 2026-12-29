/** duet Host entry: session operations, authenticated settings, and client assets. */

import { requestRejection } from './auth.mjs'
import { readFile, mkdir, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { registerDuetProxy, duetConfig } from './proxy.mjs'
import { DuetSettings, settingsWriteAllowed } from './settings.mjs'
import { NICKNAME_LIMIT } from '../shared/nickname.mjs'
import { IDENTITY_TRANSPORT_HEADER, IDENTITY_TRANSPORT } from '../shared/identity.mjs'
import { ServiceNotices } from './notices.mjs'
import { ServiceInfo,WorkModePolicy } from './service-info.mjs'
import {effectiveWorkPolicy, roleModel} from '../shared/work-mode.mjs'
import { runtimeMetadata } from './runtime-metadata.mjs'
import {
  compareDshVersions,
  matchesRecommendedModel,
  formatCuaModelLabel,
  formatReasoningEffortLabel,
  stripTrailingEffortFromLabel,
  normalizeRecommendedCuaModel,
} from '../shared/cua-preferences.mjs'
import { DuetTrace } from './trace.mjs'
import { diagnosticPayload } from '../shared/diagnostics.mjs'
import { FeedbackService } from './feedback-store.mjs'
import { RemoteFeedback } from './feedback-files.mjs'
import { PLUGIN_VERSION } from '../shared/state.mjs'
import { buildSessionCatalog, sessionLabel } from '../shared/catalog.mjs'
import { broadcastText, taskErrorText } from '../shared/result-notification.mjs'
import { publicAsset } from './assets.mjs'
import { registerAvatarHost } from './avatar.mjs'
import { AvatarActivityOutbox } from './avatar-activity.mjs'
import { duetEnv } from './environment.mjs'
import { EndpointDiscovery } from './endpoint-discovery.mjs'
import { StopTasks } from './stop-task.mjs'
import { DuetVoices } from './voices.mjs'
import { WakeModelManager } from './wake-model.mjs'
import { TaskActivityTracker } from './task-activity.mjs'

const ROUTE = '/duplex-control'
const PAGE_ROUTE = '/duet'
const MAX_BODY_BYTES = 100_000
const MAX_JOBS = 500
const MAX_COMPOSER_REQUESTS = 500
const COMPOSER_RPC_TIMEOUT_MS = 5_000
// Long polling refreshes liveness every <=20s even when background timers slow.
// This remains a finite lease, not a claim that a frozen/closed tab is usable.
const BROWSER_CLIENT_STALE_SECONDS = 45
const DUET_RUNTIME_STALE_SECONDS = 3
const HTML_URL = new URL('../client/settings.html', import.meta.url)

export const name = 'dsh-duet'
export const inject = [
  'webServer',
  'connection',
  'sessionController',
  'workspaceController',
  'workspaceRegistry',
]

function nowSeconds() {
  return Date.now() / 1000
}

function increasedForkTitle(title) {
  const ascii = /^(.*?)\((\d+)\)$/u.exec(title)
  if (ascii?.[1] !== undefined && ascii[2] !== undefined) {
    return `${ascii[1]}(${BigInt(ascii[2]) + 1n})`
  }
  const fullWidth = /^(.*?)（(\d+)）$/u.exec(title)
  if (fullWidth?.[1] !== undefined && fullWidth[2] !== undefined) {
    return `${fullWidth[1]}（${BigInt(fullWidth[2]) + 1n}）`
  }
  return `${title} (1)`
}

function publicJob(job) {
  const { turn: _turn, rpcId: _rpcId, ...value } = job
  return { ...value }
}

function publicComposerRequest(request) {
  return {
    id: request.id,
    sequence: request.sequence,
    type: request.type,
    session_id: request.session_id,
    expected_revision: request.expected_revision,
    expected_hash: request.expected_hash,
    require_focus: request.require_focus,
    overwrite: request.overwrite,
    text: request.text,
    claimed_by: request.claimed_by || null,
    target_client_id: request.target_client_id || null,
    created_at: request.created_at,
  }
}

function publicInteraction(interaction) {
  const {
    resolve: _resolve,
    reject: _reject,
    signal: _signal,
    on_abort: _onAbort,
    ...value
  } = interaction
  return { ...value }
}

function codedError(code, message, status = 409) {
  const error = new Error(message)
  error.code = code
  error.status = status
  return error
}

function browserOwner(req) {
  const id = req.headers['x-duet-browser-client']
  if (id === undefined) return null // Legacy callers remain separate from bound requests.
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(id)) {
    throw codedError('invalid_browser_owner', 'Invalid browser connection identity', 400)
  }
  return id
}

function assistantText(event) {
  const content = event?.data?.message?.content
  if (!Array.isArray(content)) return ''
  return content
    .filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
    .trim()
}

function userText(event) {
  const content = event?.data?.content
  if (!Array.isArray(content)) return ''
  return content
    .filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
    .trim()
}

function sendJson(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

function sendError(res, status, message) {
  sendJson(res, status, { detail: message })
}

async function readModelCatalog(ctx) {
  const controller = ctx.get?.('modelController')
  if (typeof controller?.catalog === 'function') return controller.catalog()
  if (typeof ctx.sessionController?.modelCatalog === 'function') return ctx.sessionController.modelCatalog()
  throw codedError('model_catalog_unavailable', '模型目录服务暂不可用', 503)
}

async function readJson(req, maximum = MAX_BODY_BYTES) {
  let size = 0
  const chunks = []
  for await (const chunk of req) {
    size += chunk.length
    if (size > maximum) throw new Error('request body is too large')
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  const value = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  if (value === null || Array.isArray(value) || typeof value !== 'object') {
    throw new Error('request body must be a JSON object')
  }
  return value
}

import { ResultFeed } from './result-feed.mjs'
import { registerSyncFeed } from './sync-feed.mjs'

export function apply(ctx, options = {}) {
  let creatingWorkspace
  const workspacePath = workspace => {
    if (typeof workspace?.path === 'string' && workspace.path) return workspace.path
    const envId = workspace?.defaultEnvironmentId
    if (typeof envId === 'string' && envId) {
      const envs = ctx.workspaceRegistry?.environments
      if (typeof envs?.mainDirectory === 'function') {
        try {
          const dir = envs.mainDirectory(envId)
          if (typeof dir === 'string' && dir) return dir
        } catch {}
      }
      const first = envs?.get?.(envId)?.resources?.[0]?.path
      if (typeof first === 'string' && first) return first
    }
    return ''
  }
  const dedicatedDir=()=>join(homedir(),'DSH-workspaces','dsh-duet')
  async function registeredDedicated(rows){
    // Runtime and task history use the canonical directory as their identity.
    for(const name of ['dsh-duet','duet']){
      const dir=join(homedir(),'DSH-workspaces',name)
      const canonical=await realpath(dir).catch(()=>dir)
      const row=rows.find(w=>workspacePath(w)===canonical)
      if(row)return row
    }
  }
  async function dedicatedWorkspace() {
    const existing=await registeredDedicated(ctx.workspaceRegistry.list())
    if(existing){
      let name=existing.title||existing.name
      if(name==='duet' && ctx.workspaceController.rename){
        await ctx.workspaceController.rename({workspaceId:existing.id,title:'dsh-duet'})
        name='dsh-duet'
      }
      return {id:existing.id,name:name||'dsh-duet'}
    }
    const path = dedicatedDir()
    await mkdir(path,{recursive:true, mode:0o700})
    const canonical = await realpath(path)
    const result = await ctx.workspaceController.create({path:canonical})
    if(!result?.workspace?.workspaceId) throw Error('workspace_creation_failed')
    return {id:result.workspace.workspaceId,name:result.workspace.title||result.workspace.name||'dsh-duet'}
  }
  const resultFeed = new ResultFeed()
  ctx.effect(() => () => resultFeed.notify())
  const jobs = new Map()
  const jobOrder = []
  const composerRequests = new Map()
  const composerPollWaiters = new Set()
  const composerRequestOrder = []
  const currentTurn = new Map()
  const stopTasks = new StopTasks(request => ctx.sessionController.cancel(request))
  const jobByTurn = new Map()
  const pendingInteractions = new Map()
  const browserClients = new Map()
  const focusEpoch = randomUUID()
  let activeSessionId
  let activeSessionInitialized = false
  // A wall-clock baseline keeps browser clients from an older host process
  // compatible: their in-memory lastRevision must never shadow a restarted host.
  let focusRevision = Date.now()
  let completionSequence = 0
  let syncFeed
  let composerRequestSequence = 0
  let lastDuetRuntimeSeenAt = 0
  let lastNativeInteractionsSeenAt = -Infinity
  const hostAbort = new AbortController()

  const voice = duetConfig()
  const settings = new DuetSettings(voice, { path: options.settingsPath, debug: options.debug === true || duetEnv('DEBUG') === '1' })
  ctx.effect(() => { const avatar=registerAvatarHost(ctx);return ()=>avatar.close() })
  Object.assign(voice, settings.effective())
  voice.nickname = () => settings.public().nickname
  voice.workMode = () => settings.public().work_mode
  voice.workPolicy = () => effectiveWorkPolicy(settings.public(),workPolicy.current)
  voice.agentService = () => ctx.get('duetAgent')
  const taskActivity = new TaskActivityTracker(ctx)
  ctx.effect(() => () => taskActivity.dispose())
  voice.taskActivity = taskActivity
  const audit = new DuetTrace({ kind: 'host', plugin_version: PLUGIN_VERSION, pid: process.pid },
    { ...options.traceOptions, secrets: [voice.authorization] })
  ctx.effect(() => () => { void audit.close({ reason: 'plugin_dispose' }) })
  const discovery = new EndpointDiscovery(() => settings.effective(), {...options.endpointDiscoveryOptions, changed: () => {notices.invalidate();serviceInfo.invalidate()}})
  const voiceRoot=duetEnv('VOICE_LIBRARY_DIR')
  const voices = new DuetVoices(() => discovery.effective(), {scope:()=>settings.effective().endpoints.online,
    ...(voiceRoot?{root:voiceRoot}:{}),...options.voiceOptions})
  voice.prepareVoice = () => voices.prepare()
  voice.respondVoiceChallenge = challenge => voices.respondChallenge(challenge)
  voice.applyVoicePolicy = policy => voices.applyPolicy(policy)
  voice.applyVoiceIssue = issue => voices.applyIssue(issue)
  ctx.effect(() => () => voices.close())
  const notices = new ServiceNotices(() => discovery.effective(), (url,options) => discovery.fetch(url,options))
  const serviceInfo = new ServiceInfo(() => discovery.effective(), (url,options) => discovery.fetch(url,options))
  const workPolicy = new WorkModePolicy(()=>discovery.effective(),(url,options)=>discovery.fetch(url,options))
  discovery.refreshIfDue()
  const feedbackStore = options.feedbackStore ?? (options.feedbackDisabled ? null : new RemoteFeedback(()=>discovery.effective(),{keyPath:options.feedbackIdentityPath}))
  const feedback = new FeedbackService(feedbackStore)
  const avatarActivity = new AvatarActivityOutbox(()=>discovery.effective(), options.avatarActivityOptions)
  ctx.effect(()=>()=>avatarActivity.close())
  const wakeModel = new WakeModelManager(options.wakeModelOptions)
  ctx.effect(() => () => wakeModel.close())
  let duetProxy
  ctx.effect(() => { duetProxy = registerDuetProxy(ctx, voice, feedback, () => true, discovery); return duetProxy })

  ctx.effect(() => () => { hostAbort.abort() })

  const duetRuntimeActive = () => (
    nowSeconds() - lastDuetRuntimeSeenAt <= DUET_RUNTIME_STALE_SECONDS
  )
  // A background tab may throttle its heartbeat. Once the native UI capability
  // is known, never steal its requests again during this Host lifetime.
  const nativeInteractionsActive = () => Number.isFinite(lastNativeInteractionsSeenAt)

  const rememberInteraction = (interaction) => {
    audit.event('interaction.created', publicInteraction(interaction))
    pendingInteractions.set(interaction.id, interaction)
  }

  const pendingInteraction = (value, signal) => new Promise((resolve, reject) => {
    const interaction = { ...value, resolve, reject, signal, on_abort: undefined }
    if (signal !== undefined) {
      const onAbort = () => {
        if (!pendingInteractions.delete(interaction.id)) return
        audit.event('interaction.aborted', { id: interaction.id, reason: String(signal.reason) })
        reject(signal.reason || codedError('interaction_cancelled', 'Harness interaction cancelled'))
      }
      interaction.on_abort = onAbort
      signal.addEventListener('abort', onAbort, { once: true })
    }
    rememberInteraction(interaction)
  })

  const finishInteraction = (interaction, settle) => {
    pendingInteractions.delete(interaction.id)
    if (interaction.signal !== undefined && interaction.on_abort !== undefined) {
      interaction.signal.removeEventListener('abort', interaction.on_abort)
    }
    settle()
  }

  ctx.on('approval/request', function (request, next) {
    if (!duetRuntimeActive() || nativeInteractionsActive()) return next()
    // IDs are opaque and URL-safe.
    const id = `approval_${randomUUID().replaceAll('-', '')}`
    return pendingInteraction({
      id,
      kind: 'approval',
      session_id: String(request.agent?.session?.id || activeSessionId || ''),
      approval_id: id.slice('approval_'.length),
      tool_name: String(request.toolName || ''),
      call_id: String(request.callId || ''),
      reason: String(request.reason || ''),
      created_at: nowSeconds(),
    }, request.signal)
  }, { prepend: true })

  ctx.on('user-questions/request', function (request, next) {
    if (!duetRuntimeActive() || nativeInteractionsActive()) return next()
    const questions = Array.isArray(request.questions) ? request.questions : []
    const planReview = questions.some(question => question?.intent?.kind === 'plan-review')
    const id = `question_${randomUUID().replaceAll('-', '')}`
    return pendingInteraction({
      id,
      kind: planReview ? 'plan_review' : 'question',
      session_id: String(request.agent?.session?.id || activeSessionId || ''),
      questions,
      created_at: nowSeconds(),
    }, request.signal)
  }, { prepend: true })

  ctx.effect(() => () => {
    for (const interaction of pendingInteractions.values()) {
      finishInteraction(interaction, () => {
        interaction.reject(codedError('plugin_stopped', 'duet plugin stopped'))
      })
    }
  })

  const removeComposerRequest = (request) => {
    clearTimeout(request.timer)
    composerRequests.delete(request.id)
  }

  const requestComposer = (type, payload) => new Promise((resolve, reject) => {
    const id = randomUUID().replaceAll('-', '')
    composerRequestSequence += 1
    const request = {
      id,
      sequence: composerRequestSequence,
      type,
      session_id: String(payload.session_id || ''),
      expected_revision: payload.expected_revision,
      expected_hash: payload.expected_hash,
      require_focus: payload.require_focus === true,
      overwrite: type === 'set' && payload.overwrite === true,
      text: payload.text,
      claimed_by: '',
      target_client_id: payload.target_client_id || null,
      created_at: nowSeconds(),
      resolve,
      reject,
      timer: undefined,
    }
    request.timer = setTimeout(() => {
      if (!composerRequests.has(id)) return
      removeComposerRequest(request)
      reject(codedError(
        'composer_client_unavailable',
        '没有可用的 DeepSeek Harness 主页面来执行输入框操作',
        503,
      ))
    }, COMPOSER_RPC_TIMEOUT_MS)
    composerRequests.set(id, request)
    composerRequestOrder.push(id)
    for (const wake of [...composerPollWaiters]) wake()
    syncFeed?.commands()
    while (composerRequestOrder.length > MAX_COMPOSER_REQUESTS) {
      const staleId = composerRequestOrder.shift()
      const stale = composerRequests.get(staleId)
      if (stale === undefined) continue
      removeComposerRequest(stale)
      stale.reject(codedError('composer_request_evicted', '输入框请求队列已满', 503))
    }
  })

  const listSessions = async ({forCatalog = false} = {}) => {
    const { items } = await ctx.sessionController.list({}, hostAbort.signal)
    const managed = new Set(await ctx.get?.('duetAgent')?.managedSessionIds?.() || [])
    const catalog = buildSessionCatalog(items.filter(item=>!managed.has(item.sessionId)), {
      archivedIds: ctx.workspaceRegistry.archivedSessionIds,
      workspaces: ctx.workspaceRegistry.list?.() || [],
      activeId: activeSessionId,
      includeBlank: !forCatalog,
    })
    if (!activeSessionInitialized) {
      activeSessionId = catalog[0]?.session_id
      activeSessionInitialized = true
    }
    return catalog.map(item => ({...item, active:item.session_id === activeSessionId}))
  }

  const rememberJob = (job) => {
    jobs.set(job.id, job)
    jobOrder.push(job.id)
    while (jobOrder.length > MAX_JOBS) jobs.delete(jobOrder.shift())
  }

  const enqueueTask = async (sessionId, task, origin = 'duplex_control', syncFocus = true) => {
    const normalizedTask = String(task || '')
    if (!normalizedTask.trim()) throw codedError('empty_task', 'Harness task is empty', 400)
    const id = randomUUID().replaceAll('-', '')
    const job = {
      id,
      origin,
      session_id: sessionId,
      task: normalizedTask,
      status: 'queued',
      result: '',
      error: '',
      created_at: nowSeconds(),
      started_at: null,
      completed_at: null,
      completion_seq: null,
      turn: undefined,
      rpcId: `duplex-job-${id}`,
    }
    rememberJob(job)
    try {
      await ctx.sessionController.prompt({
        requestId: job.rpcId,
        sessionId,
        mode: 'steer',
        content: [{ type: 'text', text: normalizedTask }],
      }, hostAbort.signal)
    } catch (error) {
      job.status = 'failed'
      job.error = taskErrorText(error)
      job.completed_at = nowSeconds()
      completionSequence += 1
      job.completion_seq = completionSequence
      resultFeed.notify()
      syncFeed?.changed()
      throw error
    }
    if (syncFocus) selectSession(sessionId)
    return job
  }

  const selectSession = (sessionId, focus = true) => {
    if (activeSessionInitialized && activeSessionId === sessionId) return false
    activeSessionId = sessionId
    activeSessionInitialized = true
    if (focus) focusRevision += 1
    return true
  }

  const browserClientStatus = () => {
    const now = nowSeconds()
    for (const [clientId, client] of browserClients) {
      if (now - client.last_seen_at > BROWSER_CLIENT_STALE_SECONDS) {
        browserClients.delete(clientId)
      }
    }
    const liveClients = [...browserClients.values()]
      .sort((left, right) => right.last_seen_at - left.last_seen_at)
    const latest = liveClients[0]
    const browserSessionId = latest?.session_id || null
    return {
      browser_client_connected: liveClients.length > 0,
      browser_client_count: liveClients.length,
      browser_focus_session_id: browserSessionId,
      browser_focus_matches: liveClients.length > 0
        && browserSessionId !== null
        && browserSessionId === (activeSessionId || null),
      browser_client_last_seen_at: latest?.last_seen_at || null,
      browser_client_visibility: latest?.visibility || null,
      browser_client_stale_after_seconds: BROWSER_CLIENT_STALE_SECONDS,
    }
  }

  const turnKey = (sessionId, turn) => `${sessionId}:${String(turn)}`

  const completeJob = (job, event) => {
    job.turn_end_reason = ['completed','aborted','error'].includes(event.data.reason?.kind) ? event.data.reason.kind : 'unknown'
    job.completed_at = nowSeconds()
    if (event.data.reason?.kind === 'aborted') {
      job.status = 'failed'
      job.error = '任务执行已终止，未完成。'
    } else if (event.data.reason?.kind === 'error') {
      job.status = 'failed'
      job.error = taskErrorText(event.data.reason.error)
    } else if (!job.result) {
      job.status = 'failed'
      job.error = `Harness turn ended without a final text response (${event.data.reason?.kind || 'unknown'})`
    } else {
      job.status = 'succeeded'
    }
    completionSequence += 1
    job.completion_seq = completionSequence
    resultFeed.notify()
    syncFeed?.changed()
  }

  ctx.on('session/event', (session, event) => {
    if (session?.header?.origin === 'subagent' || (session?.header?.delegationDepth ?? 0) > 0) return
    if (['turn/start', 'turn/end', 'user/message'].includes(event.type)) syncFeed?.changed()
    if (['turn/start', 'turn/end', 'user/message'].includes(event.type)) {
      audit.event('dsh.session_event', { session_id: session.id, event })
    }
    const sessionId = String(session.id)
    if (event.type === 'turn/start') {
      currentTurn.set(sessionId, event.data.turn)
      stopTasks.start(sessionId, event.data.turn)
      return
    }
    if (event.type === 'user/message') {
      const rpcId = event.data?.source?.rpcId
      const turn = currentTurn.get(sessionId)
      if (turn === undefined) return
      let job
      if (typeof rpcId === 'string' && rpcId.startsWith('duplex-job-')) {
        job = jobs.get(rpcId.slice('duplex-job-'.length))
      } else if (event.data?.source?.kind === 'user') {
        const key = turnKey(sessionId, turn)
        const existing = jobByTurn.get(key)
        job = existing === undefined ? undefined : jobs.get(existing)
        if (job === undefined) {
          const id = randomUUID().replaceAll('-', '')
          job = {
            id,
            origin: 'harness_ui',
            session_id: sessionId,
            task: userText(event),
            status: 'running',
            result: '',
            error: '',
            created_at: event.time / 1000,
            started_at: nowSeconds(),
            completed_at: null,
            completion_seq: null,
            turn,
            rpcId: typeof rpcId === 'string' ? rpcId : '',
          }
          rememberJob(job)
        }
      }
      if (job === undefined) return
      job.turn = turn
      job.status = 'running'
      job.started_at ??= nowSeconds()
      jobByTurn.set(turnKey(sessionId, turn), job.id)
      return
    }
    if (event.type === 'assistant/message') {
      const id = jobByTurn.get(turnKey(sessionId, event.data.turn))
      const job = id === undefined ? undefined : jobs.get(id)
      if (job === undefined) return
      const text = assistantText(event)
      if (text) job.result = text
      return
    }
    if (event.type !== 'turn/end') return
    stopTasks.end(sessionId, event.data.turn)
    const key = turnKey(sessionId, event.data.turn)
    const id = jobByTurn.get(key)
    const job = id === undefined ? undefined : jobs.get(id)
    if (currentTurn.get(sessionId) === event.data.turn) currentTurn.delete(sessionId)
    jobByTurn.delete(key)
    if (job === undefined) return
    completeJob(job, event)
  })

  const identityWriteAllowed = req => {
    if(settingsWriteAllowed(req))return true
    // Desktop strips Origin after enforcing dsh-app://app in its bridge.
    // Never infer a trusted bridge from an absent header alone.
    if(req.headers.origin!==undefined || req.headers[IDENTITY_TRANSPORT_HEADER.toLowerCase()]!==IDENTITY_TRANSPORT)return false
    try {feedback.user(req);return settingsWriteAllowed(req,{verifiedLocalIdentity:true})} catch {return false}
  }

  const findCatalogModel = (catalog, selection, { fallbackAnyProvider = false, preferredProvider = null } = {}) => {
    if (!selection || !catalog || !Array.isArray(catalog.groups)) return null
    const inspectGroup = group => {
      if (!group || !Array.isArray(group.models)) return null
      const model = group.models.find(m => m?.id === selection.model)
      if (!model) return null
      const efforts = Array.isArray(model.reasoning?.efforts) ? model.reasoning.efforts : []
      const wantedEffort = typeof selection.reasoningEffort === 'string' ? selection.reasoningEffort.trim() : ''
      const matchedEffort = wantedEffort
        ? efforts.find(e => typeof e?.id === 'string' && e.id.toLowerCase() === wantedEffort.toLowerCase())
        : null
      const effortSupported = !wantedEffort || efforts.length === 0 || Boolean(matchedEffort)
      const canonicalEffort = wantedEffort ? (matchedEffort?.id || wantedEffort) : undefined
      return {
        group,
        model,
        effortSupported,
        matchedEffort: matchedEffort || null,
        resolvedSelection: {
          provider: group.id,
          model: model.id,
          ...(canonicalEffort ? { reasoningEffort: canonicalEffort } : {}),
        },
      }
    }
    const ordered = []
    const seen = new Set()
    const pushGroup = id => {
      if (!id || seen.has(id)) return
      const group = catalog.groups.find(g => g?.id === id)
      if (group) {
        seen.add(id)
        ordered.push(group)
      }
    }
    if (fallbackAnyProvider) {
      pushGroup(preferredProvider)
      pushGroup(selection.provider)
      for (const group of catalog.groups) pushGroup(group?.id)
    } else {
      pushGroup(selection.provider)
    }
    let fallbackHit = null
    for (const group of ordered) {
      const hit = inspectGroup(group)
      if (!hit) continue
      if (hit.effortSupported) return hit
      if (!fallbackHit) fallbackHit = hit
    }
    return fallbackHit
  }

  const describeCatalogSelection = (catalog, selection, { hit = null, effortIsDefault = false } = {}) => {
    if (!selection) {
      return { modelName: null, effortId: null, effortLabel: null, label: '未设置' }
    }
    const resolvedHit = hit ?? findCatalogModel(catalog, selection)
    const modelName = resolvedHit?.model?.name || resolvedHit?.model?.id || stripTrailingEffortFromLabel(selection.label || '', selection.reasoningEffort) || selection.model || null
    const effortId = selection.reasoningEffort || null
    const effortObj = effortId && Array.isArray(resolvedHit?.model?.reasoning?.efforts)
      ? resolvedHit.model.reasoning.efforts.find(e => typeof e?.id === 'string' && e.id.toLowerCase() === effortId.toLowerCase())
      : null
    const effortBase = formatReasoningEffortLabel(effortId, effortObj?.name || null)
    const effortLabel = effortBase ? `${effortBase}${effortIsDefault ? '（默认）' : ''}` : null
    const label = formatCuaModelLabel(selection, {
      modelName,
      effortName: effortBase || null,
      effortIsDefault,
    })
    return { modelName, effortId, effortLabel, label }
  }

  const labelCatalogModel = (catalog, selection, opts = {}) => describeCatalogSelection(catalog, selection, opts).label

  const inspectCuaReadiness = async () => {
    const cuaPolicy = await workPolicy.getCuaPolicy()
    const minDshVersion = cuaPolicy.min_cua_dsh_version || ''
    const dshVersion = options.dshVersion ?? runtimeMetadata.dsh_version ?? ''
    const versionCmp = minDshVersion && dshVersion ? compareDshVersions(dshVersion, minDshVersion) : null
    const dshVersionOk = !minDshVersion || !dshVersion || (versionCmp !== null && versionCmp >= 0)

    const cuaEnabled = ctx.get?.('cuaEnabled') === true
    const computerUse = ctx.get?.('computerUse')
    const cuaProvider = typeof computerUse?.providerName === 'string' ? computerUse.providerName : ''
    const cuaAccess = ctx.get?.('cuaAccess')
    const cuaPluginReady = cuaEnabled && Boolean(cuaProvider) && Boolean(cuaAccess)

    let osStatus = null
    if (cuaAccess && typeof cuaAccess.systemStatus === 'function') {
      try {
        osStatus = await Promise.race([
          Promise.resolve(cuaAccess.systemStatus()),
          new Promise((_, reject) => setTimeout(() => reject(new Error('cua_status_timeout')), 1500)),
        ])
      } catch { osStatus = null }
    }

    let catalog = null
    try { catalog = await readModelCatalog(ctx) } catch { catalog = null }
    const pub = settings.public()
    const configuredModel = pub.agent_options?.executor_model || null
    const catalogDefault = catalog?.default && typeof catalog.default === 'object'
      ? {
          provider: catalog.default.provider,
          model: catalog.default.model,
          ...(catalog.default.reasoningEffort ? { reasoningEffort: catalog.default.reasoningEffort } : {}),
        }
      : null
    const rawEffectiveModel = configuredModel || catalogDefault
    const currentHit = rawEffectiveModel ? findCatalogModel(catalog, rawEffectiveModel) : null
    const currentExplicitEffort = rawEffectiveModel?.reasoningEffort || null
    const currentDefaultEffort = currentHit?.model?.reasoning?.defaultEffort || null
    const currentEffectiveEffort = currentExplicitEffort || currentDefaultEffort || null
    const currentEffortIsDefault = !currentExplicitEffort && Boolean(currentDefaultEffort)
    const effectiveModel = rawEffectiveModel
      ? {
          provider: rawEffectiveModel.provider,
          model: rawEffectiveModel.model,
          ...(currentEffectiveEffort ? { reasoningEffort: currentEffectiveEffort } : {}),
        }
      : null
    const recommendedModel = cuaPolicy.recommended_cua_model || null
    const preferredProvider = effectiveModel?.provider || catalogDefault?.provider || null
    const recommendedHit = recommendedModel
      ? findCatalogModel(catalog, recommendedModel, { fallbackAnyProvider: true, preferredProvider })
      : null
    const recommendedAvailable = Boolean(recommendedHit && recommendedHit.effortSupported)
    const recommendedTarget = recommendedHit?.resolvedSelection || recommendedModel
    const modelMatches = matchesRecommendedModel(effectiveModel, recommendedTarget, {
      ignoreProvider: !recommendedHit,
    })
    const sameModelOnlyEffortDiffers = Boolean(
      !modelMatches
      && effectiveModel
      && recommendedTarget
      && effectiveModel.model === recommendedTarget.model
      && (!recommendedHit || effectiveModel.provider === recommendedTarget.provider)
      && Boolean(recommendedTarget.reasoningEffort),
    )
    const currentDesc = describeCatalogSelection(catalog, effectiveModel, { hit: currentHit, effortIsDefault: currentEffortIsDefault })
    const recommendedDesc = recommendedModel
      ? describeCatalogSelection(catalog, recommendedHit ? { ...recommendedModel, ...recommendedHit.resolvedSelection } : recommendedModel, { hit: recommendedHit })
      : null

    const blockers = []
    if (!dshVersionOk) {
      blockers.push({
        code: 'dsh_version_too_old',
        title: `DSH 版本过低（当前 ${dshVersion}，需 ≥ ${minDshVersion}）`,
        detail: `电脑操作模式需要 DeepSeek Harness ${minDshVersion} 或更高版本，请先升级 DSH 后重启。`,
      })
    }
    if (!cuaEnabled) {
      blockers.push({
        code: 'cua_plugin_disabled',
        title: 'DSH 桌面控制（CUA）插件未开启',
        detail: '请在 DSH 左下角「设置 → 插件 / 桌面控制 (Computer Use)」中开启 CUA 插件，完成后点击“重新检测”。',
      })
    } else if (!cuaPluginReady) {
      blockers.push({
        code: 'cua_plugin_not_ready',
        title: 'DSH 桌面控制（CUA）服务尚未就绪',
        detail: 'CUA 插件已开启但本机桌面驱动未加载，请检查 DSH 插件状态或重启 DSH 后重试。',
      })
    }
    if (cuaPluginReady && osStatus && typeof osStatus === 'object') {
      if (osStatus.platform === 'darwin') {
        if (osStatus.accessibility === false) {
          blockers.push({
            code: 'cua_macos_accessibility',
            title: '缺少 macOS「辅助功能」权限',
            detail: '请在 系统设置 → 隐私与安全性 → 辅助功能 中允许 DeepSeek Harness 控制电脑。',
            action: { kind: 'open_os_settings', permission: 'accessibility', label: '打开辅助功能设置' },
          })
        }
        if (osStatus.screenRecording === false) {
          blockers.push({
            code: 'cua_macos_screen_recording',
            title: '缺少 macOS「屏幕录制」权限',
            detail: '请在 系统设置 → 隐私与安全性 → 屏幕与系统音频录制 中允许 DeepSeek Harness 截屏。',
            action: { kind: 'open_os_settings', permission: 'screenRecording', label: '打开屏幕录制设置' },
          })
        }
      } else if (osStatus.platform === 'windows') {
        if (osStatus.sessionLocked === true) {
          blockers.push({
            code: 'cua_windows_session_locked',
            title: '当前 Windows 桌面处于锁屏状态',
            detail: '锁屏状态下无法截屏和操控窗口，请解锁桌面后重试。',
          })
        } else if (osStatus.captureAvailable === false) {
          blockers.push({
            code: 'cua_windows_capture_unavailable',
            title: '当前 Windows 桌面暂无法截屏',
            detail: '请确认当前会话位于前台桌面，未被锁屏或远程断开遮挡。',
          })
        }
      }
    }
    const effectivePolicy = effectiveWorkPolicy(pub, workPolicy.current)
    if (effectivePolicy.work_mode_policy === 'direct_only') {
      blockers.push({
        code: 'agent_mode_disabled',
        title: '服务端当前已禁用代理 / 电脑操作模式',
        detail: '当前语音服务端策略仅允许输入模式（direct_only），暂不可开启电脑操作模式。',
      })
    }

    return {
      ok: blockers.length === 0,
      dsh_version: dshVersion || null,
      min_cua_dsh_version: minDshVersion || null,
      dsh_version_ok: dshVersionOk,
      cua_enabled: cuaEnabled,
      cua_provider: cuaProvider || null,
      cua_plugin_ready: cuaPluginReady,
      os_status: osStatus,
      current_model: effectiveModel,
      current_model_source: configuredModel ? 'configured' : catalogDefault ? 'default' : 'none',
      current_model_label: currentDesc.label,
      current_model_name: currentDesc.modelName,
      current_reasoning_effort: currentDesc.effortId,
      current_reasoning_effort_label: currentDesc.effortLabel,
      current_reasoning_effort_is_default: currentEffortIsDefault,
      recommended_model: recommendedModel,
      recommended_resolved_model: recommendedHit?.resolvedSelection || null,
      recommended_model_label: recommendedDesc ? recommendedDesc.label : null,
      recommended_model_name: recommendedDesc ? recommendedDesc.modelName : null,
      recommended_reasoning_effort: recommendedDesc ? recommendedDesc.effortId : null,
      recommended_reasoning_effort_label: recommendedDesc ? recommendedDesc.effortLabel : null,
      recommended_available: recommendedAvailable,
      model_matches: modelMatches,
      same_model_effort_only: sameModelOnlyEffortDiffers,
      blockers,
      revision: pub.revision,
    }
  }
  ctx.effect(() => {
    syncFeed = registerSyncFeed(ctx, {
      snapshot: async (cursor, epoch) => {
        const head = completionSequence
        const after = epoch === focusEpoch && Number.isSafeInteger(cursor) ? Math.min(cursor, head) : head
        const completed = jobOrder.map(id => jobs.get(id)).filter(job => job?.completion_seq > after)
          .sort((a, b) => a.completion_seq - b.completion_seq)
        const selected = completed.slice(0, 20)
        return { epoch: focusEpoch, cursor: selected.at(-1)?.completion_seq ?? Math.max(after, head),
          has_more: completed.length > selected.length, sessions: await listSessions(),
          results: selected.map(job => ({...publicJob(job), result:broadcastText(job.result || ''), error:broadcastText(job.error || '')})),
          health: { result_cursor: head, focus_epoch: focusEpoch } }
      },
      touch: owner => { lastNativeInteractionsSeenAt = nowSeconds(); browserClients.set(owner.client_id, { ...owner, last_seen_at: nowSeconds() }) },
      commands: id => [...composerRequests.values()].filter(r => !r.claimed_by && r.target_client_id === id).slice(0, 20).map(publicComposerRequest),
    })
    return () => syncFeed.close()
  })

  const handleApi = async (req, res, pathname, peer) => {
    if(pathname===`${ROUTE}/api/voices`){
      const rejection=requestRejection(ctx, req, peer)
      if(rejection){sendError(res,rejection,'DSH connection required');return}
      try {
        if(req.method==='GET'){sendJson(res,200,await voices.refreshAvailability());return}
        if(req.method!=='POST'){sendError(res,405,'method_not_allowed');return}
        if(!identityWriteAllowed(req)){sendError(res,403,'same-origin voice request required');return}
        sendJson(res,200,await voices.update(await readJson(req,14*1024*1024)))
      }catch(error){sendError(res,400,/^[a-z_]+$/.test(error.message)?error.message:'voice_request_failed')}
      return
    }
    if(req.method==='POST'&&pathname===`${ROUTE}/api/avatar/activity`){
      const rejection=requestRejection(ctx, req, peer)
      if(rejection){sendError(res,rejection,'DSH connection required');return}
      if(!identityWriteAllowed(req)){sendError(res,403,'same-origin activity request required');return}
      try{const value=await readJson(req);if(JSON.stringify(value).length>4096){sendError(res,413,'activity too large');return}sendJson(res,202,await avatarActivity.enqueue(value,feedback.user(req)))}
      catch{sendError(res,400,'invalid_avatar_activity')}return
    }
    if (req.method === 'POST' && pathname === `${ROUTE}/api/duet/nickname`) {
      const rejection = requestRejection(ctx, req, peer)
      if (rejection) { sendError(res, rejection, '请先打开并登录 DSH 主页面'); return }
      const boundRPC = req.headers['x-duplex-control-client'] === 'realtime-client-rpc-v1' && browserOwner(req)
      if (!identityWriteAllowed(req) && !boundRPC) { sendError(res, 403, 'same-origin nickname request required'); return }
      try {
        const body = await readJson(req)
        const result = await settings.renameNickname(body.nickname, body.revision)
        // Nicknames do not retarget or close an active voice connection.
        sendJson(res, 200, {ok:true, nickname:result.nickname, revision:result.revision,
          action_response:'<action_response>rename_duet:ok</action_response>'})
      } catch (error) {
        const reason = error.message === NICKNAME_LIMIT ? NICKNAME_LIMIT
          : error.message === 'settings_revision_conflict' ? '设置已更新，请刷新后重试' : '昵称保存失败，请重试'
        sendJson(res, 200, {ok:false, reason,
          error_code:error.message === NICKNAME_LIMIT ? 'invalid_nickname' : 'nickname_save_failed',
          action_response:`<action_response>rename_duet:failed:${reason}</action_response>`})
      }
      return
    }
    if(req.method==='POST' && pathname===`${ROUTE}/api/feedback`){
      const rejection = requestRejection(ctx, req, peer)
      if(rejection){sendError(res,rejection,'请先打开并登录 DSH 主页面');return}
      if(!identityWriteAllowed(req)){sendError(res,403,'same-origin feedback request required');return}
      try {sendJson(res,201,await feedback.submit(req,await readJson(req)))}
      catch(error){
        const code=String(error.message||'')
        const invalid=code.startsWith('invalid_feedback')
        sendJson(res,invalid?400:code==='feedback_session_unavailable'?409:503,
          {persisted:false,error_code:invalid?code:code==='feedback_session_unavailable'?code:'feedback_unavailable'})
      }
      return
    }
    if (pathname === `${ROUTE}/api/wake/model` && req.method === 'GET') {
      const rejection = requestRejection(ctx, req, peer)
      if (rejection) { sendError(res, rejection, 'DSH connection required'); return }
      sendJson(res, 200, await wakeModel.status())
      return
    }
    if (pathname === `${ROUTE}/api/wake/model/download` && req.method === 'POST') {
      const rejection = requestRejection(ctx, req, peer)
      if (rejection) { sendError(res, rejection, 'DSH connection required'); return }
      if (!identityWriteAllowed(req)) { sendError(res, 403, 'same-origin wake model request required'); return }
      const status = await wakeModel.download()
      sendJson(res, status.ready ? 200 : 202, status)
      return
    }
    if (pathname === `${ROUTE}/api/wake/model/cancel` && req.method === 'POST') {
      const rejection = requestRejection(ctx, req, peer)
      if (rejection) { sendError(res, rejection, 'DSH connection required'); return }
      if (!identityWriteAllowed(req)) { sendError(res, 403, 'same-origin wake model request required'); return }
      sendJson(res, 200, wakeModel.cancel())
      return
    }
    if (req.method === 'POST' && pathname === `${ROUTE}/api/voice/diagnostic`) {
      const rejection = requestRejection(ctx, req, peer)
      if (rejection) { sendError(res, rejection, 'DSH connection required'); return }
      if (!identityWriteAllowed(req)) { sendError(res, 403, 'same-origin diagnostic request required'); return }
      const body = await readJson(req)
      if (JSON.stringify(body).length > 24000) { sendError(res, 413, 'diagnostic too large'); return }
      audit.event('client.diagnostic', body)
      if (!diagnosticPayload(body)) {
        sendJson(res, 200, {ok:true, delivery:'local_only', logging:audit.snapshot()}); return
      }
      const accepted = duetProxy?.reportDiagnostic?.(req, body) === true
      sendJson(res, accepted ? 202 : 409, {ok:accepted, delivery:accepted ? 'accepted' : 'not_queued'}); return
    }
    if (req.method === 'GET' && pathname === `${ROUTE}/api/voice/service-info`) {
      sendJson(res, 200, await serviceInfo.get())
      return
    }
    if (req.method === 'GET' && pathname === `${ROUTE}/api/voice/cua-readiness`) {
      const rejection = requestRejection(ctx, req, peer)
      if (rejection) { sendError(res, rejection, 'DSH connection required'); return }
      sendJson(res, 200, await inspectCuaReadiness())
      return
    }
    if (req.method === 'POST' && pathname === `${ROUTE}/api/voice/cua-apply-model`) {
      const rejection = requestRejection(ctx, req, peer)
      if (rejection) { sendError(res, rejection, 'DSH connection required'); return }
      if (!identityWriteAllowed(req)) { sendError(res, 403, 'same-origin model request required'); return }
      try {
        const body = await readJson(req)
        const cuaPolicy = await workPolicy.getCuaPolicy()
        const requested = body.model ? normalizeRecommendedCuaModel(body.model) : cuaPolicy.recommended_cua_model
        if (!requested) { sendError(res, 400, 'recommended_model_unavailable'); return }
        const catalog = await readModelCatalog(ctx)
        const pub = settings.public()
        const preferredProvider = pub.agent_options?.executor_model?.provider || catalog?.default?.provider || null
        const hit = findCatalogModel(catalog, requested, { fallbackAnyProvider: !body.model, preferredProvider })
        if (!hit || !hit.effortSupported) {
          sendJson(res, 409, { ok: false, error_code: 'model_not_available_in_catalog', detail: `当前 DSH 模型目录中未找到 ${labelCatalogModel(catalog, requested)}` })
          return
        }
        const selection = roleModel(hit.resolvedSelection)
        const updated = await settings.updateExecutorModel(selection)
        Object.assign(voice, settings.effective())
        sendJson(res, 200, { ok: true, model: selection, revision: updated.revision, readiness: await inspectCuaReadiness() })
      } catch (error) {
        sendError(res, 400, error.message || 'cua_apply_model_failed')
      }
      return
    }
    if (req.method === 'POST' && pathname === `${ROUTE}/api/voice/cua-open-os-settings`) {
      const rejection = requestRejection(ctx, req, peer)
      if (rejection) { sendError(res, rejection, 'DSH connection required'); return }
      if (!identityWriteAllowed(req)) { sendError(res, 403, 'same-origin settings request required'); return }
      try {
        const body = await readJson(req)
        const permission = body.permission
        if (!['accessibility', 'screenRecording'].includes(permission)) {
          sendError(res, 400, 'invalid_cua_permission'); return
        }
        const cuaAccess = ctx.get?.('cuaAccess')
        if (!cuaAccess) { sendError(res, 503, 'cua_access_unavailable'); return }
        if (typeof cuaAccess.requestPermission === 'function') {
          await cuaAccess.requestPermission(permission, 'zh-CN')
        } else if (typeof cuaAccess.openSettings === 'function') {
          await cuaAccess.openSettings(permission, 'zh-CN')
        } else {
          sendError(res, 503, 'cua_open_settings_unsupported'); return
        }
        sendJson(res, 200, { ok: true })
      } catch (error) {
        sendError(res, 503, error.message || 'cua_open_settings_failed')
      }
      return
    }
    if (req.method === 'POST' && pathname === `${ROUTE}/api/voice/dedicated-workspace`) {
      const rejection=requestRejection(ctx, req, peer)
      if(rejection || !identityWriteAllowed(req)){sendError(res,rejection||403,'DSH connection required');return}
      if(await workPolicy.get()==='direct_only'){sendError(res,403,'agent_mode_disabled');return}
      try {
        creatingWorkspace ??= dedicatedWorkspace().finally(()=>{creatingWorkspace=null})
        sendJson(res,200,await creatingWorkspace)
      } catch {sendError(res,503,'无法使用 dsh-duet 专属工作区，可以选择已有工作区。')}
      return
    }
    if (req.method === 'GET' && pathname === `${ROUTE}/api/voice/work-options`) {
      const models = await readModelCatalog(ctx)
      const rows=ctx.workspaceRegistry.list()
      sendJson(res, 200, {dedicated_workspace_id:(await registeredDedicated(rows))?.id??null,
        workspaces:rows.map(w=>({id:w.id,path:workspacePath(w),name:w.title||w.name})),
        models:{default:models.default,groups:models.groups}})
      return
    }
    if(req.method==='GET' && pathname===`${ROUTE}/api/voice/agent-tasks`){
      const rejection=requestRejection(ctx, req, peer)
      if(rejection){sendError(res,rejection,'DSH connection required');return}
      const policy=effectiveWorkPolicy(settings.public(),await workPolicy.get())
      if(policy.work_mode!=='agent'||policy.agent_permission_version!==1){sendJson(res,200,{rows:[]});return}
      try{
        const service=ctx.get('duetAgent'),workspace=policy.agent_options.workspace_id
        const rows=await service.taskRows(workspace)
        const main=await service.mainRow?.(workspace)??null
        sendJson(res,200,{main,rows:rows.map(({name,state,session_id,finished_at,model_info})=>({name,state,model_info,
          ...(/^worker-[a-f0-9]{32}$/.test(session_id)?{session_id,finished_at}:{} )}))})
      }catch{sendError(res,503,'任务状态暂不可用')}
      return
    }
    if (req.method === 'GET' && pathname === `${ROUTE}/api/voice/config`) {
      let identity
      try {
        if(req.headers[IDENTITY_TRANSPORT_HEADER.toLowerCase()]===IDENTITY_TRANSPORT)identity=feedbackStore?.ensureCredential?.(req,res)
        else feedbackStore?.ensureIdentity?.(req,res)
      } catch {sendJson(res,503,{error_code:'feedback_identity_unavailable'});return}
      sendJson(res, 200, { ...effectiveWorkPolicy(settings.public(),await workPolicy.get()), plugin_version: PLUGIN_VERSION, feedback_enabled: feedback.enabled,
        avatar: { web_only: duetEnv('AVATAR_WEB_ONLY') === '1' },
        ...(identity?{feedback_identity:identity}:{}), connection: duetProxy?.snapshot?.() || { online: 0, tts_only: 0 } })
      return
    }
    if (req.method === 'PUT' && pathname === `${ROUTE}/api/voice/config`) {
      if (!identityWriteAllowed(req)) { sendError(res, 403, 'same-origin settings request required'); return }
      try {
        const input = await readJson(req)
        const rule=await workPolicy.get()
        if(rule==='direct_only' && input.work_mode==='agent'){sendError(res,403,'agent_mode_disabled');return}
        if ((input.work_mode ?? effectiveWorkPolicy(settings.public(),rule).work_mode) === 'agent') {
          const options=input.agent_options || settings.public().agent_options
          if (!ctx.workspaceRegistry.list().some(w=>w.id===options?.workspace_id)) throw Error('workspace_selection_required')
          const service=ctx.get('duetAgent')
          if(!service?.validateConfiguration)throw Error('duet_agent_unavailable')
          await service.validateConfiguration(options)
        }
        const beforePublic = settings.public()
        const beforeEffective = settings.effective()
        const result = await settings.save(input)
        Object.assign(voice, settings.effective())
        const connectionKey = (pub, eff) => JSON.stringify({
          online: eff.endpoints.online,
          tts_only: eff.endpoints.tts_only,
          work_mode: pub.work_mode,
          agent_permission_version: pub.agent_permission_version,
          workspace_id: pub.agent_options?.workspace_id ?? null,
          executor_model: pub.agent_options?.executor_model ?? null,
          manager_model: pub.agent_options?.manager_model ?? null,
        })
        const connectionChanged = connectionKey(beforePublic, beforeEffective) !== connectionKey(result, voice)
        if (connectionChanged) {
          discovery.invalidate()
          feedback.sessions.clear() // Never send an old rating to a newly selected backend.
          audit.secrets.push(voice.authorization)
          notices.invalidate()
          serviceInfo.invalidate()
          duetProxy?.closeConnections?.('voice_settings_changed')
        }
        sendJson(res, 200, effectiveWorkPolicy(result,await workPolicy.get()))
      } catch (error) { sendError(res, 400, error.message) }
      return
    }
    if (req.method === 'GET' && pathname === `${ROUTE}/api/announcements`) {
      sendJson(res, 200, await notices.get())
      return
    }
    if (req.method === 'GET' && pathname === `${ROUTE}/api/health`) {
      sendJson(res, 200, {
        ok: true,
        service: 'deepseek-harness-duplex-control-plugin',
        active_session_id: activeSessionId || null,
        focus_epoch: focusEpoch,
        focus_revision: focusRevision,
        job_count: jobs.size,
        result_cursor: completionSequence,
        composer_rpc_version: 'harness_browser_composer_rpc_v1',
        plugin_version: PLUGIN_VERSION,
        diagnostic_logging: audit.snapshot(),
        direct_state_version: 'harness_direct_v7_input_status_edit_recovery',
        composer_state_fields: ['session_name', 'text'],
        pending_composer_request_count: composerRequests.size,
        interaction_rpc_version: 'harness_pending_interaction_rpc_v1',
        pending_interaction_count: pendingInteractions.size,
        duplex_runtime_connected: duetRuntimeActive(),
        duplex_runtime_last_seen_at: lastDuetRuntimeSeenAt || null,
        duplex_runtime_stale_after_seconds: DUET_RUNTIME_STALE_SECONDS,
        browser_client_status_version: 'harness_browser_client_status_v1',
        ...browserClientStatus(),
      })
      return
    }
    if (req.method === 'GET' && pathname === `${ROUTE}/api/interactions`) {
      const interactions = [...pendingInteractions.values()]
        .sort((left, right) => left.created_at - right.created_at)
        .map(publicInteraction)
      sendJson(res, 200, { interactions })
      return
    }
    const respondInteraction = pathname.match(
      new RegExp(`^${ROUTE}/api/interactions/([^/]+)/respond$`),
    )
    if (req.method === 'POST' && respondInteraction !== null) {
      const interactionId = decodeURIComponent(respondInteraction[1])
      const interaction = pendingInteractions.get(interactionId)
      if (interaction === undefined) {
        sendError(res, 404, 'pending interaction not found')
        return
      }
      const body = await readJson(req)
      audit.event('interaction.respond', { interaction_id: interactionId, body })
      let result
      if (interaction.kind === 'approval') {
        const outcome = String(body.outcome || '')
        if (!['allowed-once', 'rejected'].includes(outcome)) {
          sendError(res, 400, 'approval outcome must be allowed-once or rejected')
          return
        }
        result = {
          ok: true,
          value: {
            sessionId: interaction.session_id,
            approvalId: interaction.approval_id,
            outcome,
          },
        }
      } else if (body.cancelled === true) {
        result = {
          ok: false,
          error: { code: 'cancelled', message: 'cancelled by user', details: {} },
        }
      } else {
        if (!Array.isArray(body.answers)) {
          sendError(res, 400, 'question answers must be an array')
          return
        }
        result = {
          ok: true,
          value: {
            sessionId: interaction.session_id,
            answer: { answers: body.answers },
          },
        }
      }
      if (interaction.kind === 'approval') {
        finishInteraction(interaction, () => { interaction.resolve(result.value.outcome) })
      } else if (body.cancelled === true) {
        finishInteraction(interaction, () => {
          interaction.reject(codedError('ASK_CANCELLED', 'cancelled by user'))
        })
      } else {
        finishInteraction(interaction, () => {
          interaction.resolve(result.value.answer)
        })
      }
      sendJson(res, 200, { ok: true, interaction_id: interactionId })
      return
    }
    if (req.method === 'GET' && pathname === `${ROUTE}/api/focus`) {
      sendJson(res, 200, {
        session_id: activeSessionId || null,
        focus_epoch: focusEpoch,
        revision: focusRevision,
      })
      return
    }
    if (req.method === 'POST' && pathname === `${ROUTE}/api/browser-clients/heartbeat`) {
      const body = await readJson(req)
      const clientId = String(body.client_id || '').trim()
      if (!clientId) {
        sendError(res, 400, 'client_id is required')
        return
      }
      const sessionId = body.session_id === null || body.session_id === undefined
        ? null
        : String(body.session_id)
      browserClients.set(clientId, {
        client_id: clientId,
        session_id: sessionId,
        visibility: String(body.visibility || 'unknown'),
        last_seen_at: nowSeconds(),
      })
      sendJson(res, 200, {
        ok: true,
        focus_epoch: focusEpoch,
        focus_revision: focusRevision,
        active_session_id: activeSessionId || null,
      })
      return
    }
    if (req.method === 'GET' && pathname === `${ROUTE}/api/composer/requests`) {
      const url = new URL(req.url || '/', 'http://localhost')
      const clientId = url.searchParams.get('client_id')
      const touch = () => {
        if (!clientId) return
        browserClients.set(clientId, {
          client_id: clientId,
          session_id: url.searchParams.get('session_id') || null,
          visibility: url.searchParams.get('visibility') || 'unknown',
          last_seen_at: nowSeconds(),
        })
      }
      touch()
      if (url.searchParams.get('wait') === '1'
          && ![...composerRequests.values()].some(request => !request.claimed_by
            && (!request.target_client_id || request.target_client_id === clientId))) {
        await new Promise(resolve => {
          let timer
          const done = () => {
            clearTimeout(timer)
            composerPollWaiters.delete(done)
            res.off?.('close', done)
            hostAbort.signal.removeEventListener('abort', done)
            resolve()
          }
          composerPollWaiters.add(done)
          res.once?.('close', done)
          hostAbort.signal.addEventListener('abort', done, { once: true })
          timer = setTimeout(done, 20_000)
        })
      }
      if (res.destroyed || hostAbort.signal.aborted) return
      const pending = composerRequestOrder
        .map(id => composerRequests.get(id))
        .filter(request => request !== undefined && !request.claimed_by
          && (!request.target_client_id || request.target_client_id === clientId))
        .slice(0, 20)
        .map(publicComposerRequest)
      sendJson(res, 200, {
        requests: pending,
        next_cursor: composerRequestSequence,
        long_poll_supported: true,
      })
      return
    }
    const claimComposer = pathname.match(
      new RegExp(`^${ROUTE}/api/composer/requests/([^/]+)/claim$`),
    )
    if (req.method === 'POST' && claimComposer !== null) {
      const requestId = decodeURIComponent(claimComposer[1])
      const body = await readJson(req)
      const clientId = String(body.client_id || '').trim()
      if (!clientId) {
        sendError(res, 400, 'client_id is required')
        return
      }
      const request = composerRequests.get(requestId)
      if (request === undefined) {
        sendError(res, 404, 'composer request not found')
        return
      }
      if (request.target_client_id && request.target_client_id !== clientId) {
        sendError(res, 409, 'composer request belongs to a different browser connection')
        return
      }
      if (request.claimed_by && request.claimed_by !== clientId) {
        sendError(res, 409, 'composer request is already claimed')
        return
      }
      request.claimed_by = clientId
      sendJson(res, 200, { request: publicComposerRequest(request) })
      return
    }
    const completeComposer = pathname.match(
      new RegExp(`^${ROUTE}/api/composer/requests/([^/]+)/complete$`),
    )
    if (req.method === 'POST' && completeComposer !== null) {
      const requestId = decodeURIComponent(completeComposer[1])
      const body = await readJson(req)
      const clientId = String(body.client_id || '').trim()
      const request = composerRequests.get(requestId)
      if (request === undefined) {
        sendError(res, 404, 'composer request not found')
        return
      }
      if (!clientId || request.claimed_by !== clientId) {
        sendError(res, 409, 'composer request is not owned by this client')
        return
      }
      removeComposerRequest(request)
      if (body.ok) {
        request.resolve(body.composer)
      } else {
        request.reject(codedError(
          String(body.error_code || 'composer_operation_failed'),
          String(body.error || 'Harness composer operation failed'),
          Number(body.status || 409),
        ))
      }
      sendJson(res, 200, { ok: true })
      return
    }
    if (req.method === 'POST' && pathname === `${ROUTE}/api/focus`) {
      const body = await readJson(req)
      const sessionId = body.session_id === null || body.session_id === undefined
        ? undefined
        : String(body.session_id)
      if (sessionId !== undefined) {
        const sessions = await listSessions()
        if (!sessions.some(session => session.session_id === sessionId)) {
          sendError(res, 404, 'Harness session not found')
          return
        }
      }
      selectSession(sessionId)
      sendJson(res, 200, {
        ok: true,
        active_session_id: activeSessionId || null,
        focus_epoch: focusEpoch,
        focus_revision: focusRevision,
      })
      return
    }
    if (req.method === 'GET' && pathname === `${ROUTE}/api/sessions`) {
      // A page owns its focus. Do not remove blank sessions using host focus
      // before that page can select its own current blank session.
      const pageCatalog = browserOwner(req) || req.headers['x-duet-catalog-scope'] === 'page'
      sendJson(res, 200, { sessions: await listSessions({forCatalog:!pageCatalog}),
        duet_nickname: settings.public().nickname,
        duet_rpc_capabilities: ['rename_duet_v1', ...(typeof ctx.sessionController.cancel === 'function' ? ['stop_task_v1'] : [])] })
      return
    }
    const stopRoute = pathname.match(new RegExp(`^${ROUTE}/api/sessions/([^/]+)/(execution|cancel)$`))
    if (stopRoute && ((req.method === 'GET' && stopRoute[2] === 'execution')
        || (req.method === 'POST' && stopRoute[2] === 'cancel'))) {
      const owner = browserOwner(req)
      if (!owner) throw codedError('stop_task_owner_required', '停止操作需要连接所属页面')
      if (typeof ctx.sessionController.cancel !== 'function') {
        throw codedError('harness_stop_task_upgrade_required', '请升级 DSH 和 duet 插件后使用停止任务')
      }
      const sessionId = decodeURIComponent(stopRoute[1])
      const body = req.method === 'POST' ? await readJson(req) : null
      if (req.method === 'POST' && (!body || typeof body !== 'object' || Array.isArray(body)
          || Object.keys(body).some(k => !['execution_id', 'require_focus'].includes(k))
          || typeof body.require_focus !== 'boolean')) throw codedError('invalid_stop_request', '无效停止请求', 400)
      const sessions = await listSessions()
      if (!sessions.some(s => s.session_id === sessionId)) throw codedError('session_not_found', '会话不存在')
      // Focus checks run in the owning browser; Host never substitutes global focus.
      sendJson(res, 200, body
        ? await stopTasks.request(sessionId, body.execution_id, owner)
        : { execution: stopTasks.snapshot(sessionId) })
      return
    }
    const composer = pathname.match(new RegExp(`^${ROUTE}/api/sessions/([^/]+)/composer$`))
    if (composer !== null && ['GET', 'PUT'].includes(req.method)) {
      const target_client_id = browserOwner(req)
      const sessionId = decodeURIComponent(composer[1])
      const sessions = await listSessions()
      if (!sessions.some(session => session.session_id === sessionId)) {
        sendError(res, 404, 'Harness session not found')
        return
      }
      if (req.method === 'GET') {
        const requireFocus = new URL(req.url, 'http://localhost').searchParams.get('require_focus') === 'true'
        if (requireFocus && !target_client_id && sessionId !== activeSessionId) {
          throw codedError('focus_conflict', '当前聚焦会话已变化，请重新查询输入框')
        }
        const state = await requestComposer('get', { session_id: sessionId, require_focus: requireFocus, target_client_id })
        if (requireFocus && !target_client_id && sessionId !== activeSessionId) {
          throw codedError('focus_conflict', '当前聚焦会话已变化，请重新查询输入框')
        }
        sendJson(res, 200, { composer: {
          ...state,
          ...(requireFocus ? { session_name: sessions.find(item => item.session_id === sessionId)?.label || '' } : {}),
        } })
        return
      }
      const body = await readJson(req)
      if (body.overwrite !== true && (!Number.isInteger(body.expected_revision) || body.expected_revision < 0)) {
        sendError(res, 400, 'expected_revision must be a non-negative integer')
        return
      }
      if (body.overwrite !== true && !/^[0-9a-f]{64}$/u.test(String(body.expected_hash || ''))) {
        sendError(res, 400, 'expected_hash must be a lowercase SHA256 digest')
        return
      }
      if (typeof body.text !== 'string') {
        sendError(res, 400, 'composer text must be a string')
        return
      }
      if (body.require_focus === true && !target_client_id && sessionId !== activeSessionId) {
        throw codedError('focus_conflict', '当前聚焦会话已变化，请重新查询输入框')
      }
      const state = await requestComposer('set', {
        target_client_id,
        session_id: sessionId,
        expected_revision: body.expected_revision,
        expected_hash: body.expected_hash,
        text: body.text,
        require_focus: body.require_focus,
        overwrite: body.overwrite === true,
      })
      sendJson(res, 200, { composer: state })
      return
    }
    const submitComposer = pathname.match(
      new RegExp(`^${ROUTE}/api/sessions/([^/]+)/composer/submit$`),
    )
    if (req.method === 'POST' && submitComposer !== null) {
      const target_client_id = browserOwner(req)
      const sessionId = decodeURIComponent(submitComposer[1])
      const body = await readJson(req)
      const expectedRevision = body.expected_revision
      const expectedHash = String(body.expected_hash || '')
      if (!Number.isInteger(expectedRevision) || expectedRevision < 0) {
        sendError(res, 400, 'expected_revision must be a non-negative integer')
        return
      }
      if (!/^[0-9a-f]{64}$/u.test(expectedHash)) {
        sendError(res, 400, 'expected_hash must be a lowercase SHA256 digest')
        return
      }
      const sessions = await listSessions()
      if (!sessions.some(session => session.session_id === sessionId)) {
        sendError(res, 404, 'Harness session not found')
        return
      }
      const consumed = await requestComposer('consume', {
        target_client_id,
        require_focus: Boolean(target_client_id),
        session_id: sessionId,
        expected_revision: expectedRevision,
        expected_hash: expectedHash,
      })
      if (
        consumed.consumed_revision !== expectedRevision
        || consumed.consumed_hash !== expectedHash
      ) {
        throw codedError('draft_conflict', '输入框已被修改，请确认最新内容后重试')
      }
      const task = String(consumed.consumed_text || '')
      if (!task.trim()) throw codedError('empty_draft', '当前输入框为空，不能发送', 400)
      let job
      try {
        job = await enqueueTask(sessionId, task, 'duplex_control', !target_client_id)
      } catch (error) {
        try {
          await requestComposer('set', {
            target_client_id,
            session_id: sessionId,
            expected_revision: consumed.revision,
            expected_hash: consumed.hash,
            text: task,
          })
        } catch (restoreError) {
          error.restore_error = {
            code: String(restoreError?.code || 'composer_restore_failed'),
            message: restoreError instanceof Error ? restoreError.message : String(restoreError),
          }
        }
        throw error
      }
      sendJson(res, 202, {
        job: publicJob(job),
        requirement: {
          revision: expectedRevision,
          hash: expectedHash,
          state: 'submitted',
        },
        composer: consumed,
      })
      return
    }
    if (req.method === 'POST' && pathname === `${ROUTE}/api/sessions`) {
      const body = await readJson(req)
      const name = String(body.name || '').trim()
      const cwd = String(body.cwd || '').trim()
      // Current DSH only enables the blank-session composer for a session
      // owned by a registered workspace. cwd alone creates an orphan session.
      let workspaceId = typeof body.workspace_id === 'string' ? body.workspace_id.trim() : ''
      if (workspaceId) {
        if (!(ctx.workspaceRegistry.list?.() || []).some(workspace => workspace.id === workspaceId)) {
          throw codedError('workspace_not_found', 'Selected workspace is no longer available', 409)
        }
      } else if (!cwd || browserOwner(req)) {
        throw codedError('workspace_selection_required', 'Select a workspace before creating a session', 409)
      } else if (typeof ctx.workspaceController.create === 'function') {
        const resolved = await ctx.workspaceController.create({ path: cwd })
        workspaceId = resolved.workspace?.workspaceId
        if (typeof workspaceId !== 'string' || !workspaceId) {
          throw codedError('workspace_resolution_failed', 'DSH did not resolve a workspace', 502)
        }
      }
      const created = await ctx.sessionController.create(workspaceId ? { workspaceId } : { cwd })
      if (!browserOwner(req)) selectSession(created.sessionId)
      if (name) {
        await ctx.sessionController.rename({ sessionId: created.sessionId, title: name })
      }
      sendJson(res, 201, { session: { session_id: created.sessionId, label: sessionLabel(name, created.sessionId), active: true } })
      return
    }

    const activate = pathname.match(new RegExp(`^${ROUTE}/api/sessions/([^/]+)/activate$`))
    if (req.method === 'POST' && activate !== null) {
      const sessionId = decodeURIComponent(activate[1])
      const sessions = await listSessions()
      if (!sessions.some(session => session.session_id === sessionId)) {
        sendError(res, 404, 'Harness session not found')
        return
      }
      if (!browserOwner(req)) selectSession(sessionId)
      sendJson(res, 200, {
        ok: true,
        active_session_id: sessionId,
        focus_epoch: focusEpoch,
        focus_revision: focusRevision,
      })
      return
    }

    const rename = pathname.match(new RegExp(`^${ROUTE}/api/sessions/([^/]+)/rename$`))
    if (req.method === 'POST' && rename !== null) {
      const sessionId = decodeURIComponent(rename[1])
      const body = await readJson(req)
      const title = String(body.title || '').trim()
      if (!title) {
        sendError(res, 400, 'Harness session title is empty')
        return
      }
      const sessions = await listSessions()
      if (!sessions.some(session => session.session_id === sessionId)) {
        sendError(res, 404, 'Harness session not found')
        return
      }
      const result = await ctx.sessionController.rename({ sessionId, title })
      sendJson(res, 200, {
        ok: true,
        session: { session_id: sessionId, label: result.title },
      })
      return
    }

    const fork = pathname.match(new RegExp(`^${ROUTE}/api/sessions/([^/]+)/fork$`))
    if (req.method === 'POST' && fork !== null) {
      const sessionId = decodeURIComponent(fork[1])
      const sessions = await listSessions()
      const source = sessions.find(session => session.session_id === sessionId)
      if (source === undefined) {
        sendError(res, 404, 'Harness session not found')
        return
      }
      let created
      try {
        created = await ctx.sessionController.fork({ sessionId })
      } catch (error) {
        if (error?.code === 'session/fork-unavailable') {
          throw codedError(error.code, '当前会话还没有可分叉的完整轮次，请等一轮完成后再分叉')
        }
        throw error
      }
      const title = increasedForkTitle(source.label)
      const renamed = await ctx.sessionController.rename({
        sessionId: created.sessionId,
        title,
      })
      if (!browserOwner(req)) selectSession(created.sessionId)
      sendJson(res, 201, {
        ok: true,
        session: {
          session_id: created.sessionId,
          label: renamed.title,
          active: true,
          parent_session_id: sessionId,
        },
        focus_revision: focusRevision,
      })
      return
    }

    const archive = pathname.match(new RegExp(`^${ROUTE}/api/sessions/([^/]+)/archive$`))
    if (req.method === 'POST' && archive !== null) {
      const sessionId = decodeURIComponent(archive[1])
      const sessions = await listSessions()
      if (!sessions.some(session => session.session_id === sessionId)) {
        sendError(res, 404, 'Harness session not found')
        return
      }
      const wasActive = activeSessionId === sessionId
      const result = await ctx.workspaceController.archiveSession({ sessionId })
      if (wasActive) {
        const remaining = await listSessions()
        selectSession(remaining[0]?.session_id)
      }
      sendJson(res, 200, {
        ok: true,
        archived_session_id: sessionId,
        active_session_id: activeSessionId || null,
        focus_revision: focusRevision,
        archived_session_count: result.archivedSessionIds.length,
      })
      return
    }

    const submit = pathname.match(new RegExp(`^${ROUTE}/api/sessions/([^/]+)/tasks$`))
    if (req.method === 'POST' && submit !== null) {
      const sessionId = decodeURIComponent(submit[1])
      const body = await readJson(req)
      const task = String(body.task || '').trim()
      if (!task) {
        sendError(res, 400, 'Harness task is empty')
        return
      }
      const job = await enqueueTask(sessionId, task)
      sendJson(res, 202, { job: publicJob(job) })
      return
    }

    if (req.method === 'GET' && pathname === `${ROUTE}/api/jobs`) {
      const values = jobOrder.slice().reverse().map(id => publicJob(jobs.get(id))).filter(Boolean)
      sendJson(res, 200, { jobs: values })
      return
    }
    if (req.method === 'GET' && [ `${ROUTE}/api/results`, `${ROUTE}/api/results/wait` ].includes(pathname)) {
      if (pathname.endsWith('/wait')) {
        const rejection = requestRejection(ctx, req, peer)
        if (rejection) { sendError(res, rejection, '请先打开并登录 DSH 主页面'); return }
      }
      const url = new URL(req.url || '/', 'http://localhost')
      const after = Math.max(0, Number.parseInt(url.searchParams.get('after') || '0', 10) || 0)
      const epoch = url.searchParams.get('epoch')
      if (pathname.endsWith('/wait') && after >= completionSequence && (!epoch || epoch === focusEpoch)) {
        if (resultFeed.waiters.size >= 64) { sendError(res, 429, 'result_feed_capacity'); return }
        await resultFeed.wait(req, res)
        if (res.destroyed || hostAbort.signal.aborted) return
      }
      const limit = Math.max(1, Math.min(200, Number.parseInt(url.searchParams.get('limit') || '100', 10) || 100))
      const completed = jobOrder
        .map(id => jobs.get(id))
        .filter(job => job?.completion_seq > after)
        .sort((left, right) => left.completion_seq - right.completion_seq)
      const selected = completed.slice(0, limit)
      const nextCursor = selected.length === 0 ? after : selected[selected.length - 1].completion_seq
      sendJson(res, 200, {
        results: selected.map(publicJob),
        next_cursor: nextCursor,
        current_cursor: completionSequence,
        epoch: focusEpoch,
        has_more: completed.length > selected.length,
      })
      return
    }
    const getJob = pathname.match(new RegExp(`^${ROUTE}/api/jobs/([^/]+)$`))
    if (req.method === 'GET' && getJob !== null) {
      const job = jobs.get(decodeURIComponent(getJob[1]))
      if (job === undefined) {
        sendError(res, 404, 'job not found')
        return
      }
      sendJson(res, 200, { job: publicJob(job) })
      return
    }
    sendError(res, 404, 'not found')
  }

  const handler = async (req, res, peer) => {
    const pathname = new URL(req.url || '/', 'http://localhost').pathname
    try {
      const rejection = requestRejection(ctx, req, peer)
      if (rejection) { sendError(res, rejection, '请先打开并登录 DSH 主页面'); return }
      if ([PAGE_ROUTE, `${PAGE_ROUTE}/`, ROUTE, `${ROUTE}/`, `${ROUTE}/api/voice/config`, `${ROUTE}/api/voice/work-options`, `${ROUTE}/api/voice/service-info`, `${ROUTE}/api/voice/diagnostic`, `${ROUTE}/api/announcements`].includes(pathname)) {
        const rejection = requestRejection(ctx, req, peer)
        if (rejection) { sendError(res, rejection, '请先打开并登录 DSH 主页面'); return }
      }
      const tutorialAudio = pathname.match(/^\/duplex-control\/tutorial-audio\/(modes_broadcast|modes_interaction|broadcast|input|edit|clear|reinput|send|switch)\.wav$/)
      if (req.method === 'GET' && tutorialAudio) {
        const rejection = requestRejection(ctx, req, peer)
        if (rejection) { sendError(res, rejection, '请先打开并登录 DSH 主页面'); return }
        const body = await readFile(new URL(`../../assets/tutorial-audio/${tutorialAudio[1]}.wav`, import.meta.url))
        res.writeHead(200, { 'content-type': 'audio/wav', 'cache-control': 'private, max-age=3600', 'content-length': body.length })
        res.end(body)
        return
      }
      if (req.method === 'GET' && pathname.startsWith('/duet/wake/model/')) {
        const fileName = pathname.slice('/duet/wake/model/'.length)
        const resolved = await wakeModel.resolveModelFile(fileName, new URL(req.url || '/', 'http://localhost').search)
        if (!resolved) { sendError(res, 404, 'wake model not found'); return }
        const body = await readFile(resolved.path)
        res.writeHead(200, { 'content-type': resolved.contentType, 'cache-control': resolved.cacheControl, 'content-length': body.length })
        res.end(body)
        return
      }
      const asset = publicAsset(pathname, new URL(req.url || '/', 'http://localhost').search)
      if (req.method === 'GET' && asset) {
        const body = asset.body ?? await readFile(asset.url)
        res.writeHead(200, { 'content-type': asset.contentType || 'text/javascript; charset=utf-8', 'cache-control': asset.cacheControl || (asset.contentType ? 'private, max-age=3600' : 'no-store'), 'content-length': Buffer.byteLength(body) })
        res.end(body)
        return
      }
      if (String(req.headers?.['x-duplex-control-client'] || '').trim()) {
        lastDuetRuntimeSeenAt = nowSeconds()
      }
      if (req.headers?.['x-duet-native-interactions'] === '1') lastNativeInteractionsSeenAt = nowSeconds()
      if ((pathname === ROUTE || pathname === `${ROUTE}/`) && req.method === 'GET') {
        res.writeHead(308, {location: `${PAGE_ROUTE}/`, 'cache-control':'no-store'})
        res.end()
        return
      }
      if ((pathname === PAGE_ROUTE || pathname === `${PAGE_ROUTE}/`) && req.method === 'GET') {
        const body = await readFile(HTML_URL)
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'content-length': body.length,
        })
        res.end(body)
        return
      }
      await handleApi(req, res, pathname, peer)
    } catch (error) {
      audit.event('host.api_error', { method: req.method, path: pathname, message: error.message, stack: error.stack })
      const status = Number.isInteger(error?.status) ? error.status : 500
      sendJson(res, status, {
        detail: error instanceof Error ? error.message : String(error),
        error_code: String(error?.code || 'internal_error'),
      })
    }
  }

  ctx.effect(() => ctx.webServer.register({ kind: 'prefix', path: ROUTE, auth: 'required', handler }))
  ctx.effect(() => ctx.webServer.register({ kind: 'prefix', path: PAGE_ROUTE, auth: 'required', handler }))
}
