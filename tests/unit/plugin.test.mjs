import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { apply } from '../../src/host/plugin.mjs'
import { HarnessRPCExecutor } from '../../src/client/rpc.mjs'
import { browserSessionCatalog } from '../../src/client/workspaces.mjs'
import { RemoteFeedback } from '../../src/host/feedback-files.mjs'
import { PLUGIN_VERSION } from '../../src/shared/state.mjs'

test('direct-only policy suppresses onboarding and denies explicit agent settings and workspace creation',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'duet-policy-'));t.after(()=>rm(dir,{recursive:true,force:true}))
  const h=makeHarness({options:{settingsPath:join(dir,'voice.json'),endpointDiscoveryOptions:{cachePath:null,
    fetchImpl:async url=>String(url).endsWith('/api/work-mode-policy')?Response.json({work_mode_policy:'direct_only'}):new Response(null,{status:404})}}})
  const base='/duplex-control/api/voice/',headers={host:'localhost:3080',origin:'http://localhost:3080','x-duplex-settings':'1','content-type':'application/json'}
  const cfg=(await h.request('GET',base+'config')).body
  assert.equal(cfg.work_mode,'direct');assert.equal(cfg.work_mode_choice_version,1)
  assert.equal((await h.request('PUT',base+'config',{work_mode:'agent',agent_permission:true},headers)).status,403)
  assert.equal((await h.request('POST',base+'dedicated-workspace',{},headers)).status,403)
  assert.equal(h.workspacePaths.length,0)
})

test('diagnostics distinguish local logs from an unqueued connection event',async()=>{
  const h=makeHarness(), path='/duplex-control/api/voice/diagnostic'
  const headers={host:'localhost:3080',origin:'http://localhost:3080','x-duplex-settings':'1','content-type':'application/json'}
  const send=event=>h.request('POST',path,{event,client_trace_id:'missing',page_id:'a'},headers)
  const lost=await send('browser.ws_closed')
  assert.equal(lost.status,409);assert.deepEqual(lost.body,{ok:false,delivery:'not_queued'})
  const local=await send('browser.error')
  assert.equal(local.status,200);assert.equal(local.body.delivery,'local_only')
})

async function workspaceHome(t){
  const home=await mkdtemp(join(tmpdir(),'duet-workspace-'))
  const homeVariable=process.platform==='win32'?'USERPROFILE':'HOME'
  const before=process.env[homeVariable]
  process.env[homeVariable]=home
  t.after(async()=>{if(before===undefined)delete process.env[homeVariable];else process.env[homeVariable]=before;await rm(home,{recursive:true,force:true})})
  return home
}
test('dedicated workspace requires a local settings write and coalesces concurrent creation',async t=>{
  const home=await workspaceHome(t)
  const path='/duplex-control/api/voice/dedicated-workspace',h=makeHarness({modernWorkspaces:true})
  const headers={host:'localhost:3080',origin:'http://localhost:3080','x-duplex-settings':'1','content-type':'application/json'}
  assert.equal((await makeHarness({authRejection:401}).request('POST',path,{},headers)).status,401)
  assert.equal((await h.request('POST',path,{},{...headers,origin:'https://other.invalid'})).status,403)
  const both=await Promise.all([h.request('POST',path,{},headers),h.request('POST',path,{},headers)])
  for(const reply of both){assert.equal(reply.status,200);assert.equal(reply.body.id,'ws1')}
  assert.deepEqual(h.workspacePaths,[await realpath(join(home,'DSH-workspaces','dsh-duet'))])
  assert.equal(h.creations.length,0)
})

test('work options are authenticated; master sessions are excluded from task numbering',async()=>{
  const blocked=makeHarness({authRejection:401})
  assert.equal((await blocked.request('GET','/duplex-control/api/voice/work-options')).status,401)
  const h=makeHarness({agentService:{managedSessionIds:async()=>['s1']}})
  const options=await h.request('GET','/duplex-control/api/voice/work-options')
  assert.equal(options.status,200)
  assert.equal(options.body.workspaces[0].id,'ws-selected')
  assert.equal(options.body.models.groups[0].models[0].id,'model')
  assert.equal(JSON.stringify(options.body).includes('not public'),false)
  const catalog=await h.request('GET','/duplex-control/api/sessions')
  assert.deepEqual(catalog.body.sessions,[])
})

test('agent configuration never creates a task and requires workspace plus explicit permission',async t=>{
  const root=await mkdtemp(join(tmpdir(),'duet-agent-settings-'));t.after(()=>rm(root,{recursive:true,force:true}))
  const calls=[]
  const h=makeHarness({options:{settingsPath:join(root,'voice.json')},agentService:{
    validateConfiguration:async config=>calls.push(config),open:()=>{throw Error('settings must not start tasks')},
    taskRows:async id=>{assert.equal(id,'ws-selected');return [{session_id:'private-id',name:'原图',state:'completed'}]},
  }})
  const headers={host:'localhost:3080',origin:'http://localhost:3080','x-duplex-settings':'1','content-type':'application/json'}
  const body={backend_url:'wss://example.test/ws',revision:0,work_mode:'agent',agent_options:{workspace_id:'ws-selected'}}
  assert.equal((await h.request('PUT','/duplex-control/api/voice/config',body,headers)).status,400)
  assert.equal((await h.request('PUT','/duplex-control/api/voice/config',{...body,agent_permission:true,agent_options:{workspace_id:'missing'}},headers)).status,400)
  assert.equal((await h.request('PUT','/duplex-control/api/voice/config',{...body,agent_permission:true},headers)).status,200)
  assert.ok(calls.length)
  const saved=await h.request('GET','/duplex-control/api/voice/config')
  assert.equal(saved.body.agent_permission_version,1)
  assert.equal(saved.body.agent_options.workspace_id,'ws-selected')
  const route='/duplex-control/api/voice/agent-tasks'
  assert.deepEqual((await h.request('GET',route)).body.rows,[{name:'原图',state:'completed'}])
  assert.equal((await makeHarness({authRejection:401}).request('GET',route)).status,401)
})

test('assistant rename persists before ok; failures retain nickname and never rename a session', async t => {
  const dir = await mkdtemp(join(tmpdir(),'duet-nickname-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const h = makeHarness({options:{settingsPath:join(dir,'voice.json')}})
  const headers = {'x-duplex-control-client':'realtime-client-rpc-v1','x-duet-browser-client':'a'.repeat(32)}
  const rejected = await h.request('POST','/duplex-control/api/duet/nickname',{nickname:'沐沐'})
  assert.equal(rejected.status,403)
  const ok = await h.request('POST','/duplex-control/api/duet/nickname',{nickname:'沐沐'},headers)
  assert.equal(ok.body.action_response,'<action_response>rename_duet:ok</action_response>')
  const bad = await h.request('POST','/duplex-control/api/duet/nickname',{nickname:'每天陪我看星星'},headers)
  assert.equal(bad.body.action_response,'<action_response>rename_duet:failed:昵称最多5个汉字或2个英文单词；中英混用最多5个字符</action_response>')
  const catalog = await h.request('GET','/duplex-control/api/sessions')
  assert.equal(catalog.body.duet_nickname,'沐沐')
  assert.ok(catalog.body.duet_rpc_capabilities.includes('rename_duet_v1'))
  assert.equal(catalog.body.sessions[0].label,'测试')
})

test('avatar activity accepts signed Desktop identity without a voice session and rejects untrusted requests',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'duet-activity-route-'));t.after(()=>rm(dir,{recursive:true,force:true}))
  const store=new RemoteFeedback(()=>({}),{keyPath:join(dir,'key')}),sent=[]
  const options={feedbackStore:store,settingsPath:join(dir,'settings.json'),avatarActivityOptions:{root:join(dir,'events'),fetcher:async(url,options)=>{const row=JSON.parse(options.body);sent.push(row);return new Response(JSON.stringify({persisted:true,event_id:row.event_id}))}}}
  const h=makeHarness({options}),config=await h.request('GET','/duplex-control/api/voice/config')
  const token=config.headers['set-cookie'].split(';')[0].split('=')[1]
  const headers={host:'localhost:3080','x-duet-identity-transport':'local-v1','x-duet-identity':token,'x-duplex-settings':'1','content-type':'application/json'}
  const row={protocol:'avatar_activity_v1',event:'avatar.started',event_id:'event-1',instance_id:'instance-1',sequence:0,timestamp_ms:Date.now(),uptime_ms:0,presentation:'desktop',size:'large',bubble_size:'medium',notifications_enabled:true,pending_count:0,notification_count:0,position:null,user_id:'forged'}
  assert.equal((await h.request('POST','/duplex-control/api/avatar/activity',row,headers)).status,202)
  for(let i=0;i<100&&!sent.length;i++)await new Promise(r=>setTimeout(r,5))
  assert.equal(sent.length,1);assert.equal(sent[0].user_id,store.userId({headers}));assert.equal(sent[0].plugin_version,PLUGIN_VERSION)
  for(const bad of [{...headers,'x-duet-identity':'tampered'},{...headers,origin:'http://evil.invalid'}])assert.equal((await h.request('POST','/duplex-control/api/avatar/activity',row,bad)).status,403)
  assert.equal((await h.request('POST','/duplex-control/api/avatar/activity',{...row,pending_count:-1},headers)).status,400)
})

test('a registered legacy dedicated directory keeps its identity; a same-named project is unrelated',async t=>{
  const home=await workspaceHome(t)
  const rows=[{id:'project',path:'/work/dsh-duet',title:'dsh-duet'},{id:'legacy',path:join(home,'DSH-workspaces','duet'),title:'duet'}]
  const h=makeHarness({rows})
  const path='/duplex-control/api/voice/'
  assert.equal((await h.request('GET',path+'work-options')).body.dedicated_workspace_id,'legacy')
  const result=await h.request('POST',path+'dedicated-workspace',{}, {host:'localhost:3080',origin:'http://localhost:3080','x-duplex-settings':'1','content-type':'application/json'})
  assert.equal(result.body.id,'legacy');assert.equal(rows[1].title,'dsh-duet');assert.deepEqual(h.workspacePaths,[])
})

test('work-options reads DSH 0.3 modelController.catalog when sessionController.modelCatalog is absent',async()=>{
  const catalog={default:{provider:'deepseek-official',model:'deepseek-flash'},groups:[{id:'deepseek-official',name:'DeepSeek',models:[{id:'deepseek-flash',name:'DeepSeek Flash'}]}],failures:[]}
  const h=makeHarness({modelController:{catalog:async()=>catalog},legacyModelCatalog:false})
  const res=await h.request('GET','/duplex-control/api/voice/work-options')
  assert.equal(res.status,200)
  assert.deepEqual(res.body.models,{default:catalog.default,groups:catalog.groups})
})

function makeHarness({ forkError, modernWorkspaces = false, rows=[{ id: 'ws-selected', path: '/work/selected' }], environments, options = {}, authRejection, sessionId = 's1', cancel, agentService, modelController, services = {}, legacyModelCatalog = true } = {}) {
  let handler
  const prompted = []
  const creations = [], workspacePaths = []
  const sessionItems = [{ sessionId, running: false, projections: { values: { title: '测试' } } }]
  const listeners = new Map()
  const ctx = {
    get:name=>Object.hasOwn(services,name)?services[name]:name==='duetAgent'?agentService:name==='modelController'?modelController:undefined,
    connection: { requestRejection: () => authRejection },
    sessionController: {
      ...(legacyModelCatalog ? { modelCatalog:async()=>({default:{provider:'fixture',model:'model'},groups:[{id:'fixture',name:'Fixture',models:[{id:'model',name:'Model'}]}],failures:[{secret:'not public'}]}) } : {}),
      ...(cancel ? { cancel } : {}),
      list: () => Promise.resolve({
        items: sessionItems,
      }),
      prompt: payload => {
        prompted.push(payload)
        return Promise.resolve({ accepted: true })
      },
      create: input => {
        creations.push(input)
        sessionItems.push({ sessionId: 'created', blank: true, running: false })
        return Promise.resolve({ sessionId: 'created' })
      },
      rename: ({ title }) => Promise.resolve({ title, seq: 1 }),
      fork: () => forkError ? Promise.reject(forkError) : Promise.resolve({ sessionId: 'forked' }),
    },
    workspaceController: {
      rename:async({workspaceId,title})=>{rows.find(w=>w.id===workspaceId).title=title},
      ...(modernWorkspaces ? { create: ({ path }) => { workspacePaths.push(path); return Promise.resolve({ workspace: { workspaceId: 'ws1' } }) } } : {}),
      archiveSession: () => Promise.resolve({ archivedSessionIds: ['s1'] }),
    },
    workspaceRegistry: { archivedSessionIds: [], list: () => rows, ...(environments ? { environments } : {}) },
    effect: callback => callback(),
    on: (event, listener) => {
      listeners.set(event, listener)
      return () => { listeners.delete(event) }
    },
    webServer: {
      registerUpgrade: () => () => {},
      register: registration => {
        handler = registration.handler
        return () => {}
      },
    },
  }
  apply(ctx, {feedbackDisabled:!options.feedbackStore,endpointDiscoveryOptions:{cachePath:null,fetchImpl:async()=>new Response('',{status:404})},...options})

  const request = (method, url, body, headers = {}) => new Promise((resolve, reject) => {
    const encoded = body === undefined ? null : Buffer.from(JSON.stringify(body))
    const req = {
      ...Object.fromEntries(['once','off'].map(k=>[k, (...args)=>req.events[k](...args)])), events:new EventEmitter(),
      method,
      url,
      headers: { 'x-duplex-control-client': 'node-test', ...headers },
      async *[Symbol.asyncIterator]() {
        if (encoded !== null) yield encoded
      },
    }
    let status = 0, responseHeaders = {}
    const res = {
      ...Object.fromEntries(['once','off'].map(k=>[k, (...args)=>res.events[k](...args)])), events:new EventEmitter(),
      setHeader(name,value) {responseHeaders[name.toLowerCase()]=value},
      writeHead(value, headers = {}) {
        status = value
        responseHeaders = {...responseHeaders,...headers}
      },
      end(value = '') {
        const text = Buffer.isBuffer(value) ? value.toString('utf8') : String(value)
        resolve({ status, headers:responseHeaders, body: text ? (responseHeaders['content-type']?.includes('text/html') ? text : JSON.parse(text)) : null })
      },
    }
    Promise.resolve(handler(req, res)).catch(reject)
  })

  const emitWaterfall = (event, payload, delegated = 'delegated') => {
    const listener = listeners.get(event)
    if (listener === undefined) throw new Error(`missing listener for ${event}`)
    return listener(payload, () => Promise.resolve(delegated))
  }

  const emitSession = (type, data, sessionId = 's1', header) => listeners.get('session/event')(
    header ? { id: sessionId, header } : { id: sessionId }, { type, data, time: Date.now() },
  )
  return { prompted, request, emitWaterfall, emitSession, creations, workspacePaths }
}

test('stop_task_v1 Host route binds observed execution and emits terminal only after turn/end', async () => {
  const calls = [], h = makeHarness({cancel: request => {calls.push(request);return {accepted:true}}})
  const headers = {'x-duet-browser-client':'page1'}
  const endpoint = '/duplex-control/api/sessions/s1'
  assert.deepEqual((await h.request('GET','/duplex-control/api/sessions')).body.duet_rpc_capabilities,['rename_duet_v1','stop_task_v1'])
  assert.equal((await h.request('GET',endpoint+'/execution',undefined,headers)).status,409)
  h.emitSession('turn/start',{turn:1})
  h.emitSession('user/message',{source:{kind:'user'},message:{content:[{type:'text',text:'做个网站'}]}})
  const snapshot = (await h.request('GET',endpoint+'/execution',undefined,headers)).body.execution
  const payload = {execution_id:snapshot.execution_id,require_focus:true}
  assert.equal((await h.request('POST',endpoint+'/cancel',payload)).status,409)
  assert.equal((await h.request('POST',endpoint+'/cancel',payload,headers)).body.accepted,true)
  assert.equal((await h.request('GET','/duplex-control/api/results?after=0')).body.results.length,0)
  h.emitSession('turn/end',{turn:1,reason:{kind:'aborted'}})
  const results = (await h.request('GET','/duplex-control/api/results?after=0')).body.results
  assert.equal(results[0].status,'failed');assert.match(results[0].error,/已终止/)
  h.emitSession('turn/start',{turn:2})
  assert.equal((await h.request('POST',endpoint+'/cancel',payload,headers)).body.accepted,true)
  assert.equal(calls.length,1)
  assert.equal((await h.request('POST',endpoint+'/cancel',payload,{'x-duet-browser-client':'page2'})).status,409)
})

test('DSH without cancel API does not advertise stop capability', async () => {
  const h = makeHarness()
  assert.deepEqual((await h.request('GET','/duplex-control/api/sessions')).body.duet_rpc_capabilities,['rename_duet_v1'])
})

test('duet settings page is canonical and authenticated; legacy entry redirects without changing API routes',async()=>{
  const {request}=makeHarness()
  assert.equal((await request('GET','/duet/')).status,200)
  const redirect=await request('GET','/duplex-control/')
  assert.equal(redirect.status,308);assert.equal(redirect.headers.location,'/duet/')
  assert.equal((await request('GET','/duplex-control/api/sessions')).status,200)
  const locked=makeHarness({authRejection:401})
  assert.equal((await locked.request('GET','/duet/')).status,401)
})

test('voice settings API requires DSH auth and same-origin write, persists without exposing token', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-host-settings-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const options = { settingsPath: join(dir, 'settings.json') }
  const denied = makeHarness({ options, authRejection: 401 })
  assert.equal((await denied.request('GET', '/duplex-control/api/voice/config')).status, 401)
  const h = makeHarness({ options })
  const before = await h.request('GET', '/duplex-control/api/voice/config')
  assert.equal(before.body.debug, false)
  const input = { revision: before.body.revision, backend_url: 'wss://example.test/ws', auth_token: 'secret-token' }
  assert.equal((await h.request('PUT', '/duplex-control/api/voice/config', input)).status, 403)
  const saved = await h.request('PUT', '/duplex-control/api/voice/config', input, { origin: 'http://localhost:3080', host: 'localhost:3080', 'x-duplex-settings': '1', 'content-type': 'application/json' })
  assert.equal(saved.status, 200)
  assert.equal(saved.body.backend_url, input.backend_url)
  assert.equal(saved.body.auth_configured, false)
  assert.ok(!JSON.stringify(saved.body).includes('secret-token'))
  const reload = makeHarness({ options: { ...options, debug: true } })
  const read = await reload.request('GET', '/duplex-control/api/voice/config')
  assert.equal(read.body.backend_url, input.backend_url)
  assert.equal(read.body.debug, true)
})

test('feedback API authenticates writes and acknowledges only durable commit',async()=>{
  const rows=[];const feedbackStore={userId:()=> 'host-user',insert:async row=>rows.push(row)}
  const h=makeHarness({options:{feedbackStore}})
  const data={kind:'text',request_id:'12345678-1234-4123-8123-123456789abc',text:'体验建议'}
  const headers={origin:'http://localhost:3080',host:'localhost:3080','x-duplex-settings':'1','content-type':'application/json'}
  assert.equal((await h.request('POST','/duplex-control/api/feedback',data)).status,403)
  const saved=await h.request('POST','/duplex-control/api/feedback',data,headers)
  assert.equal(saved.status,201);assert.equal(saved.body.persisted,true);assert.equal(rows[0].user_id,'host-user')
  feedbackStore.insert=async()=>{throw Error('private database failure')}
  const failed=await h.request('POST','/duplex-control/api/feedback',data,headers)
  assert.equal(failed.status,503);assert.equal(failed.body.persisted,false);assert(!JSON.stringify(failed).includes('private database'))
  const off=makeHarness();assert.equal((await off.request('GET','/duplex-control/api/voice/config')).body.feedback_enabled,false)
  assert.equal((await off.request('POST','/duplex-control/api/feedback',data,headers)).status,503)
})

test('creation uses an existing selected workspace without registering process cwd', async () => {
  const { request, creations, workspacePaths } = makeHarness({ modernWorkspaces: true })
  const result = await request('POST', '/duplex-control/api/sessions', { workspace_id: 'ws-selected', name: 'test', cwd: '/wrong' })
  assert.equal(result.status, 201)
  assert.deepEqual(creations, [{ workspaceId: 'ws-selected' }])
  assert.deepEqual(workspacePaths, [])
  for (const body of [{ name: 'missing' }, { workspace_id: 'deleted' }]) {
    assert.equal((await request('POST', '/duplex-control/api/sessions', body)).status, 409)
  }
  assert.equal(creations.length, 1)
})

for (const modernWorkspaces of [true, false]) {
  test(`new session belongs to a visible workspace (${modernWorkspaces ? 'current DSH' : 'legacy cwd'})`, async () => {
    const { request, creations, workspacePaths } = makeHarness({ modernWorkspaces })
    const result = await request('POST', '/duplex-control/api/sessions', { cwd: '/work/test', name: 'test' })
    assert.equal(result.status, 201)
    assert.deepEqual(creations, [modernWorkspaces ? { workspaceId: 'ws1' } : { cwd: '/work/test' }])
    assert.deepEqual(workspacePaths, modernWorkspaces ? ['/work/test'] : [])
  })
}

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

test('DSH empty-session fork refusal is a business conflict, not an internal error', async () => {
  const forkError = Object.assign(new Error('no completed turn to fork from'), { code: 'session/fork-unavailable' })
  const { request } = makeHarness({ forkError })
  const result = await request('POST', '/duplex-control/api/sessions/s1/fork', {})
  assert.equal(result.status, 409)
  assert.equal(result.body.error_code, 'session/fork-unavailable')
  assert.match(result.body.detail, /完整轮次/)
})

test('completion feed waits without polling and wakes on a real turn-end hook', async () => {
  const locked=makeHarness({authRejection:401})
  assert.equal((await locked.request('GET','/duplex-control/api/results/wait?after=0')).status,401)
  const {request,emitSession}=makeHarness()
  const head=(await request('GET','/duplex-control/api/health')).body
  let finished=false
  const waiting=request('GET',`/duplex-control/api/results/wait?after=${head.result_cursor}&epoch=${head.focus_epoch}&limit=20`).then(value=>{finished=true;return value})
  await new Promise(resolve=>setImmediate(resolve));assert.equal(finished,false)
  emitSession('turn/start',{turn:9})
  emitSession('user/message',{source:{kind:'user',rpcId:'fixture'},content:[{type:'text',text:'测试'}]})
  emitSession('assistant/message',{turn:9,step:1,stream:[],message:{content:[{type:'text',text:'好了'}]}})
  emitSession('turn/end',{turn:9,reason:{kind:'completed'}})
  const response=await waiting
  assert.equal(response.status,200);assert.equal(response.body.results[0].result,'好了')
  assert.equal(response.body.epoch,head.focus_epoch)
  const stale=await request('GET','/duplex-control/api/results/wait?after=100&epoch=old-process')
  assert.equal(stale.body.current_cursor,1)
})

for (const origin of ['harness_ui', 'duplex_control']) {
  test(`DSH settled assistant message reaches results for ${origin}`, async () => {
    const { prompted, request, emitSession } = makeHarness()
    if (origin === 'duplex_control') {
      await request('POST', '/duplex-control/api/sessions/s1/tasks', { task: '仅回答测试完成' })
    }
    emitSession('turn/start', { turn: 3 })
    emitSession('user/message', {
      source: { kind: 'user', rpcId: prompted[0]?.requestId || 'web-request-1' },
      content: [{ type: 'text', text: '仅回答测试完成' }],
    })
    emitSession('assistant/message', {
      turn: 3, step: 1, stream: [],
      message: { content: [{ type: 'text', text: '测试完成' }] },
    })
    emitSession('turn/end', { turn: 3, reason: { kind: 'completed' } })
    const { body } = await request('GET', '/duplex-control/api/results?after=0')
    assert.equal(body.results.length, 1)
    assert.equal(body.results[0].origin, origin)
    assert.equal(body.results[0].session_id, 's1')
    assert.equal(body.results[0].result, '测试完成')
    assert.equal(body.results[0].status, 'succeeded')
    assert.equal((await request('GET', `/duplex-control/api/results?after=${body.next_cursor}`)).body.results.length, 0)
  })
}

test('subagent sessions do not create user-facing result notifications, while forked user sessions still broadcast', async () => {
  const { request, emitSession } = makeHarness()
  const runTurn = (sid, text, reply, header) => {
    emitSession('turn/start', { turn: 1 }, sid, header)
    emitSession('user/message', { source: { kind: 'user', rpcId: `req-${sid}` }, content: [{ type: 'text', text }] }, sid, header)
    emitSession('assistant/message', { turn: 1, step: 1, stream: [], message: { content: [{ type: 'text', text: reply }] } }, sid, header)
    emitSession('turn/end', { turn: 1, reason: { kind: 'completed' } }, sid, header)
  }
  runTurn('sub1', '后台 sleep 20s', '子任务完成了', { origin: 'subagent', parentSession: 'worker-1', delegationDepth: 1 })
  runTurn('sub2', '嵌套子任务', '嵌套完成', { delegationDepth: 2 })
  assert.equal((await request('GET', '/duplex-control/api/results?after=0')).body.results.length, 0)

  runTurn('fork1', '分叉后继续', '分叉结果', { parentSession: 's1', isSeeded: true })
  const { body } = await request('GET', '/duplex-control/api/results?after=0')
  assert.equal(body.results.length, 1)
  assert.equal(body.results[0].session_id, 'fork1')
  assert.equal(body.results[0].result, '分叉结果')
  assert.equal(body.results[0].status, 'succeeded')
})

test('v7 focused read returns compact-state source and rejects a changed focus', async () => {
  const { request } = makeHarness()
  const read = request('GET', '/duplex-control/api/sessions/s1/composer?require_focus=true')
  const candidate = await nextComposerRequest(request)
  assert.equal(candidate.require_focus, true)
  const snapshot = { session_id: 's1', text: '真实草稿', revision: 1, hash: sha256('真实草稿'), phase: 'plain' }
  await completeComposerRequest(request, candidate, snapshot)
  const result = await read
  assert.equal(result.status, 200)
  assert.equal(result.body.composer.session_name, '测试')
  assert.equal(result.body.composer.text, '真实草稿')

  const racingRead = request('GET', '/duplex-control/api/sessions/s1/composer?require_focus=true')
  const racingCandidate = await nextComposerRequest(request)
  await request('POST', '/duplex-control/api/focus', { session_id: null })
  await completeComposerRequest(request, racingCandidate, snapshot)
  assert.equal((await racingRead).body.error_code, 'focus_conflict')
  const write = await request('PUT', '/duplex-control/api/sessions/s1/composer', {
    expected_revision: 1, expected_hash: snapshot.hash, text: '不可写入', require_focus: true,
  })
  assert.equal(write.status, 409)
  assert.equal(write.body.error_code, 'focus_conflict')
})

async function nextComposerRequest(request) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const response = await request('GET', '/duplex-control/api/composer/requests')
    if (response.body.requests.length > 0) return response.body.requests[0]
    await new Promise(resolve => setTimeout(resolve, 1))
  }
  throw new Error('composer request did not appear')
}

test('serialized DSH turn errors preserve their message in the completion feed', async () => {
  const {request,emitSession}=makeHarness()
  emitSession('turn/start',{turn:9})
  emitSession('user/message',{source:{kind:'user',rpcId:'error-fixture'},content:[{type:'text',text:'测试'}]})
  emitSession('turn/end',{turn:9,reason:{kind:'error',error:{message:'模型服务暂时不可用',code:'UNKNOWN'}}})
  const {body}=await request('GET','/duplex-control/api/results?after=0')
  assert.equal(body.results.length,1)
  assert.equal(body.results[0].status,'failed')
  assert.equal(body.results[0].error,'模型服务暂时不可用')
})

async function completeComposerRequest(request, candidate, composer) {
  const claimed = await request(
    'POST',
    `/duplex-control/api/composer/requests/${candidate.id}/claim`,
    { client_id: 'browser-test' },
  )
  assert.equal(claimed.status, 200)
  const completed = await request(
    'POST',
    `/duplex-control/api/composer/requests/${candidate.id}/complete`,
    { client_id: 'browser-test', ok: true, composer },
  )
  assert.equal(completed.status, 200)
}

test('bound composer requests cannot be listed, claimed or completed by another page', async () => {
  const { request, prompted } = makeHarness()
  const owner = { 'x-duet-browser-client': 'page-a-connection-1' }
  const pending = request('POST', '/duplex-control/api/sessions/s1/composer/submit', {
    expected_revision: 6, expected_hash: sha256('正确页面的草稿'),
  }, owner)
  let candidate
  for (let i = 0; i < 100 && !candidate; i++) {
    candidate = (await request('GET', '/duplex-control/api/composer/requests?client_id=page-a-connection-1')).body.requests[0]
    if (!candidate) await new Promise(resolve => setTimeout(resolve, 1))
  }
  assert.ok(candidate)
  assert.equal(candidate.target_client_id, 'page-a-connection-1')
  assert.equal(candidate.require_focus, true)
  for (const id of ['page-b', 'page-a-connection-2', '']) {
    assert.deepEqual((await request('GET', '/duplex-control/api/composer/requests?client_id='+id)).body.requests, [])
  }
  const route = `/duplex-control/api/composer/requests/${candidate.id}`
  assert.equal((await request('POST', route+'/claim', {client_id:'page-b'})).status, 409)
  assert.equal((await request('POST', route+'/claim', {client_id:'page-a-connection-1'})).status, 200)
  assert.equal((await request('POST', route+'/complete', {client_id:'page-b',ok:true,composer:{}})).status, 409)
  await request('POST', route+'/complete', {client_id:'page-a-connection-1',ok:true,composer:{
    session_id:'s1',consumed_text:'正确页面的草稿',consumed_revision:6,consumed_hash:sha256('正确页面的草稿'),
    text:'',revision:7,hash:sha256(''),phase:'plain',
  }})
  assert.equal((await pending).status,202)
  assert.equal(prompted.length,1)
  assert.equal(prompted[0].mode,'steer')
  assert.equal(prompted[0].content[0].text,'正确页面的草稿')
})

test('new blank session survives page catalog filtering and submits its first draft', async () => {
  const {request, prompted} = makeHarness()
  const owner = {'x-duet-browser-client':'page-new'}
  await request('GET','/duplex-control/api/sessions') // host focus remains s1
  assert.equal((await request('POST','/duplex-control/api/sessions', {workspace_id:'ws-selected'}, owner)).status,201)
  const ctx = {sessions:{list:{getSnapshot:()=>({current:'created'})}},
    workspaces:{list:{getSnapshot:()=>({archivedSessionIds:[]})}}}
  for (const headers of [owner, {'x-duet-catalog-scope':'page'}]) {
    const rows=(await request('GET','/duplex-control/api/sessions',undefined,headers)).body.sessions
    assert.equal(rows.find(row=>row.session_id==='created').blank,true)
    assert.equal(browserSessionCatalog(ctx,rows).find(row=>row.active).session_id,'created')
    const other = {...ctx,sessions:{list:{getSnapshot:()=>({current:'s1'})}}}
    assert(!browserSessionCatalog(other,rows).some(row=>row.session_id==='created'))
  }
  assert(!(await request('GET','/duplex-control/api/sessions')).body.sessions.some(row=>row.session_id==='created'))
  const pending=request('POST','/duplex-control/api/sessions/created/composer/submit',{
    expected_revision:1,expected_hash:sha256('你好。'),
  },owner)
  let candidate
  for(let i=0;i<100&&!candidate;i++) {
    candidate=(await request('GET','/duplex-control/api/composer/requests?client_id=page-new')).body.requests[0]
    if(!candidate) await new Promise(resolve=>setTimeout(resolve,1))
  }
  assert.ok(candidate)
  assert.equal(candidate.session_id,'created')
  const route=`/duplex-control/api/composer/requests/${candidate.id}`
  assert.equal((await request('POST',route+'/claim',{client_id:'page-new'})).status,200)
  assert.equal((await request('POST',route+'/complete',{client_id:'page-new',ok:true,composer:{
    session_id:'created',consumed_text:'你好。',consumed_revision:1,consumed_hash:sha256('你好。'),
    text:'',revision:2,hash:sha256(''),phase:'plain',
  }})).status,200)
  assert.equal((await pending).status,202)
  assert.equal(prompted.length,1)
  assert.equal(prompted[0].sessionId,'created')
  assert.equal(prompted[0].content[0].text,'你好。')
})

test('page-bound activation and fork do not broadcast a host focus change', async () => {
  const {request}=makeHarness(), owner={'x-duet-browser-client':'page-a'}
  await request('GET','/duplex-control/api/sessions')
  const before=(await request('GET','/duplex-control/api/focus')).body
  assert.equal((await request('POST','/duplex-control/api/sessions/s1/activate',{},owner)).status,200)
  assert.equal((await request('POST','/duplex-control/api/sessions/s1/fork',{},owner)).status,201)
  assert.deepEqual((await request('GET','/duplex-control/api/focus')).body,before)
})

test('background browser long poll is live and wakes for composer RPC without interval polling', async () => {
  const { request } = makeHarness()
  const waiting = request('GET', '/duplex-control/api/composer/requests?wait=1&client_id=background&session_id=s1&visibility=hidden')
  const health = await request('GET', '/duplex-control/api/health')
  assert.equal(health.body.browser_client_connected, true)
  assert.equal(health.body.browser_client_visibility, 'hidden')
  assert.equal(health.body.browser_client_stale_after_seconds, 45)
  const read = request('GET', '/duplex-control/api/sessions/s1/composer')
  const response = await waiting
  assert.equal(response.body.requests.length, 1)
  const composer = { session_id: 's1', text: '真实草稿', revision: 1, hash: 'h', phase: 'plain' }
  await completeComposerRequest(request, response.body.requests[0], composer)
  assert.equal((await read).status, 200)
})

test('explicit overwrite reaches browser queue without requiring a draft version', async () => {
  const { request } = makeHarness()
  const pending = request('PUT', '/duplex-control/api/sessions/s1/composer', {
    text: '覆盖输入', overwrite: true,
  })
  const candidate = await nextComposerRequest(request)
  assert.equal(candidate.type, 'set')
  assert.equal(candidate.overwrite, true)
  await completeComposerRequest(request, candidate, {
    session_id: 's1', text: '覆盖输入', revision: 2, hash: sha256('覆盖输入'), phase: 'plain',
  })
  assert.equal((await pending).status, 200)
})

for (const sessionId of ['s1', 'im:wecom_fixture:dm:123:example']) test(`composer edits and submits exact browser draft for ${sessionId}`, async () => {
  const { prompted, request } = makeHarness({ sessionId })
  const path = `/duplex-control/api/sessions/${encodeURIComponent(sessionId)}`
  assert.equal((await request('POST', `${path}/activate`, {})).body.active_session_id, sessionId)
  assert.equal((await request('POST', `${path}/rename`, {title:'改名测试'})).status, 200)
  assert.equal((await request('POST', `${path}/fork`, {})).status, 201)
  const initial = {
    session_id: sessionId,
    text: '实现登录页',
    phase: 'plain',
    revision: 1,
    hash: sha256('实现登录页'),
  }

  const getPromise = request('GET', `${path}/composer`)
  const getCandidate = await nextComposerRequest(request)
  assert.equal(getCandidate.type, 'get')
  await completeComposerRequest(request, getCandidate, initial)
  assert.deepEqual((await getPromise).body.composer, initial)

  const editedText = '实现注册页，并补测试'
  const putPromise = request('PUT', `${path}/composer`, {
    expected_revision: initial.revision,
    expected_hash: initial.hash,
    text: editedText,
  })
  const setCandidate = await nextComposerRequest(request)
  assert.equal(setCandidate.type, 'set')
  assert.equal(setCandidate.text, editedText)
  const edited = { ...initial, text: editedText, revision: 2, hash: sha256(editedText) }
  await completeComposerRequest(request, setCandidate, edited)
  assert.deepEqual((await putPromise).body.composer, edited)
  assert.deepEqual(prompted, [])

  const submitPromise = request('POST', `${path}/composer/submit`, {
    expected_revision: edited.revision,
    expected_hash: edited.hash,
  })
  const consumeCandidate = await nextComposerRequest(request)
  assert.equal(consumeCandidate.type, 'consume')
  await completeComposerRequest(request, consumeCandidate, {
    ...edited,
    text: '',
    revision: 3,
    hash: sha256(''),
    consumed_text: edited.text,
    consumed_revision: edited.revision,
    consumed_hash: edited.hash,
  })

  const submitted = await submitPromise
  assert.equal(submitted.status, 202)
  assert.equal(submitted.body.requirement.hash, edited.hash)
  assert.equal(prompted.length, 1)
  assert.deepEqual(prompted[0].content, [{ type: 'text', text: editedText }])
})

test('pending approvals and questions can be answered through the plugin', async () => {
  const { request, emitWaterfall } = makeHarness()
  await request('GET', '/duplex-control/api/health')
  const agent = { session: { id: 's1' } }
  const approvalResult = emitWaterfall('approval/request', {
    agent,
    toolName: 'bash',
    reason: '需要读取系统信息',
  })
  const planResult = emitWaterfall('user-questions/request', {
    agent,
    questions: [{
      id: 'plan', question: '是否按这个计划执行？', detail: '# Plan',
      options: [{ label: '批准' }, { label: '继续规划' }],
      intent: { kind: 'plan-review', approve: '批准' },
    }],
  })

  const listed = await request('GET', '/duplex-control/api/interactions')
  assert.equal(listed.status, 200)
  assert.deepEqual(listed.body.interactions.map(item => item.kind), ['approval', 'plan_review'])
  assert.equal(listed.body.interactions[0].resolve, undefined)
  const [approval, planReview] = listed.body.interactions
  for (const interaction of [approval, planReview]) assert.match(interaction.id, /^[A-Za-z0-9_-]+$/)

  const approved = await request(
    'POST',
    `/duplex-control/api/interactions/${encodeURIComponent(approval.id)}/respond`,
    { outcome: 'allowed-once' },
  )
  assert.equal(approved.status, 200)
  assert.equal(await approvalResult, 'allowed-once')

  const replies = []
  const rpc = new HarnessRPCExecutor(reply => replies.push(reply), async (url, options) => {
    const response = await request(options.method, url, JSON.parse(options.body))
    return new Response(JSON.stringify(response.body), { status: response.status })
  })
  await rpc.execute({ type: 'harness.rpc.request', request_id: 'a'.repeat(32), connection_id: 'b'.repeat(32),
    method: 'POST', path: `/api/interactions/${encodeURIComponent(planReview.id)}/respond`,
    payload: { answers: [{ id: 'plan', selected: ['批准'] }] } })
  assert.equal(replies[0].status, 200)
  assert.equal(rpc.closed, false)
  rpc.close()
  assert.deepEqual((await planResult).answers, [
    { id: 'plan', selected: ['批准'] },
  ])
})

test('inactive duplex runtime delegates interactions to the official WebUI', async () => {
  const { emitWaterfall } = makeHarness()
  const result = await emitWaterfall(
    'approval/request',
    { agent: { session: { id: 's1' } }, toolName: 'bash' },
    'official-webui',
  )
  assert.equal(result, 'official-webui')
})

test('native-capable browser keeps questions and approvals in DSH while voice is active', async () => {
  const { request, emitWaterfall } = makeHarness()
  await request('GET', '/duplex-control/api/health', undefined, { 'x-duet-native-interactions': '1' })
  for (const event of ['approval/request', 'user-questions/request']) {
    assert.equal(await emitWaterfall(event, { agent: { session: { id: 's1' } }, questions: [] }, 'native-clickable'), 'native-clickable')
  }
  assert.equal((await request('GET', '/duplex-control/api/interactions')).body.interactions.length, 0)
})

test('browser heartbeat reports connection and actual focus agreement', async () => {
  const { request } = makeHarness()
  await request('GET', '/duplex-control/api/sessions')

  const disconnected = await request('GET', '/duplex-control/api/health')
  assert.equal(disconnected.body.browser_client_connected, false)
  assert.equal(disconnected.body.browser_focus_matches, false)
  assert.equal(disconnected.body.browser_client_status_version, 'harness_browser_client_status_v1')
  assert.equal(disconnected.body.duplex_runtime_connected, true)
  assert.equal(disconnected.body.duplex_runtime_stale_after_seconds, 3)

  const heartbeat = await request(
    'POST',
    '/duplex-control/api/browser-clients/heartbeat',
    { client_id: 'browser-1', session_id: 's1', visibility: 'visible' },
  )
  assert.equal(heartbeat.status, 200)
  assert.equal(typeof heartbeat.body.focus_epoch, 'string')

  const connected = await request('GET', '/duplex-control/api/health')
  assert.equal(connected.body.browser_client_connected, true)
  assert.equal(connected.body.browser_client_count, 1)
  assert.equal(connected.body.browser_focus_session_id, 's1')
  assert.equal(connected.body.browser_focus_matches, true)
  assert.equal(connected.body.browser_client_visibility, 'visible')
})

test('focus epoch changes across host restarts and revision has a legacy-safe baseline', async () => {
  const first = makeHarness()
  const second = makeHarness()
  const firstFocus = (await first.request('GET', '/duplex-control/api/focus')).body
  const secondFocus = (await second.request('GET', '/duplex-control/api/focus')).body

  assert.notEqual(firstFocus.focus_epoch, secondFocus.focus_epoch)
  assert.ok(firstFocus.revision > 1_000_000_000_000)
  assert.ok(secondFocus.revision > 1_000_000_000_000)
})

test('config exposes a signed credential only on explicit transport negotiation and retains DSH authentication',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'duet-config-identity-'));t.after(()=>rm(dir,{recursive:true,force:true}))
  const rows=[]
  const store=new RemoteFeedback(()=>({}),{keyPath:join(dir,'key')})
  store.insert=async row=>{rows.push(row);return {archive_id:'fixture'}}
  const h=makeHarness({options:{feedbackStore:store,settingsPath:join(dir,'settings.json')}})
  const web=await h.request('GET','/duplex-control/api/voice/config')
  assert.equal(web.status,200);assert.equal(web.body.feedback_identity,undefined)
  const token=web.headers['set-cookie'].split(';')[0].split('=')[1]
  const headers={'x-duet-identity-transport':'local-v1','x-duet-identity':token}
  const desktop=await h.request('GET','/duplex-control/api/voice/config',undefined,headers)
  assert.equal(desktop.body.feedback_identity,token);assert.equal(desktop.headers['cache-control'],'no-store')
  assert.equal(desktop.headers['set-cookie'],undefined)
  const saved=await h.request('POST','/duplex-control/api/feedback',{
    kind:'text',request_id:'12345678-1234-4234-8234-123456789abc',text:'fixture only',
  },{...headers,host:'localhost:3080','x-duplex-settings':'1','content-type':'application/json'})
  assert.equal(saved.status,201);assert.equal(rows[0].user_id,store.userId({headers}))
  const writeHeaders={...headers,host:'localhost:3080','x-duplex-settings':'1','content-type':'application/json'}
  const input={revision:desktop.body.revision,backend_url:'ws://127.0.0.1:19991/ws'}
  assert.equal((await h.request('PUT','/duplex-control/api/voice/config',input,writeHeaders)).status,200)
  const renamed=await h.request('POST','/duplex-control/api/duet/nickname',{nickname:'小多',revision:input.revision+1},writeHeaders)
  assert.equal(renamed.status,200);assert.equal(renamed.body.ok,true);assert.equal(renamed.body.nickname,'小多')
  for(const badHeaders of [
    {...writeHeaders,'x-duet-identity':'tampered'},
    {...writeHeaders,'x-duet-identity':undefined},
    {...writeHeaders,'x-duet-identity-transport':undefined},
    {...writeHeaders,origin:'http://evil.invalid'},
    {...writeHeaders,origin:'null'},
    {...writeHeaders,'x-duplex-settings':undefined},
  ]){
    assert.equal((await h.request('POST','/duplex-control/api/feedback',{},badHeaders)).status,403)
    assert.equal((await h.request('POST','/duplex-control/api/duet/nickname',{nickname:'小多'},badHeaders)).status,403)
  }
  const denied=makeHarness({authRejection:401,options:{feedbackStore:store}})
  assert.equal((await denied.request('GET','/duplex-control/api/voice/config',undefined,headers)).status,401)
  assert.equal((await denied.request('POST','/duplex-control/api/feedback',{},writeHeaders)).status,401)
  assert.equal((await denied.request('PUT','/duplex-control/api/voice/config',input,writeHeaders)).status,401)
})

test('cua-readiness reports DSH version, CUA plugin, OS permission blockers and applies server-recommended model', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'duet-cua-readiness-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const headers = { host: 'localhost:3080', origin: 'http://localhost:3080', 'x-duplex-settings': '1', 'content-type': 'application/json' }
  const openedPermissions = []
  const catalog = {
    default: { provider: 'deepseek-account', model: 'deepseek-reasoner', reasoningEffort: 'high' },
    groups: [{
      id: 'deepseek-account',
      name: 'DeepSeek',
      models: [
        { id: 'deepseek-reasoner', name: 'DeepSeek-V4.1', reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] } },
        { id: 'deepseek-flash', name: 'DeepSeek-V4.1-Flash', reasoning: { efforts: [{ id: 'off', name: 'Off' }, { id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] } },
      ],
    }],
  }
  const policyFetch = async url => String(url).endsWith('/api/work-mode-policy')
    ? Response.json({
        work_mode_policy: 'recommend_agent',
        recommended_cua_model: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'low', label: 'DeepSeek-V4.1-Flash Low' },
        min_cua_dsh_version: '0.3.0-rc.2',
      })
    : new Response(null, { status: 404 })

  // 1. Old DSH version + CUA disabled => both blockers reported.
  const blocked = makeHarness({
    options: { settingsPath: join(dir, 'blocked.json'), dshVersion: '0.2.9', endpointDiscoveryOptions: { cachePath: null, fetchImpl: policyFetch } },
    modelController: { catalog: async () => catalog },
    services: { cuaEnabled: false },
  })
  const r1 = await blocked.request('GET', '/duplex-control/api/voice/cua-readiness')
  assert.equal(r1.status, 200)
  assert.equal(r1.body.ok, false)
  assert.equal(r1.body.dsh_version_ok, false)
  assert.deepEqual(r1.body.blockers.map(b => b.code), ['dsh_version_too_old', 'cua_plugin_disabled'])

  // 2. macOS missing accessibility => blocker with open_os_settings action, callable via endpoint.
  const macMissing = makeHarness({
    options: { settingsPath: join(dir, 'mac.json'), dshVersion: '0.3.0-rc.3', endpointDiscoveryOptions: { cachePath: null, fetchImpl: policyFetch } },
    modelController: { catalog: async () => catalog },
    services: {
      cuaEnabled: true,
      computerUse: { providerName: 'dsh-cua' },
      cuaAccess: {
        systemStatus: async () => ({ platform: 'darwin', accessibility: false, screenRecording: true }),
        requestPermission: async perm => { openedPermissions.push(perm) },
      },
    },
  })
  const r2 = await macMissing.request('GET', '/duplex-control/api/voice/cua-readiness')
  assert.equal(r2.body.ok, false)
  assert.equal(r2.body.blockers[0].code, 'cua_macos_accessibility')
  assert.equal(r2.body.blockers[0].action.permission, 'accessibility')
  const openRes = await macMissing.request('POST', '/duplex-control/api/voice/cua-open-os-settings', { permission: 'accessibility' }, headers)
  assert.equal(openRes.status, 200)
  assert.deepEqual(openedPermissions, ['accessibility'])

  // 3. Ready Windows host on non-recommended model => recommends DeepSeek-V4.1-Flash Low, 1-click switch persists it!
  const ready = makeHarness({
    options: { settingsPath: join(dir, 'ready.json'), dshVersion: '0.3.0-rc.3', endpointDiscoveryOptions: { cachePath: null, fetchImpl: policyFetch } },
    modelController: { catalog: async () => catalog },
    services: {
      cuaEnabled: true,
      computerUse: { providerName: 'dsh-cua' },
      cuaAccess: { systemStatus: async () => ({ platform: 'windows', sessionLocked: false, captureAvailable: true, elevated: false }) },
    },
  })
  const r3 = await ready.request('GET', '/duplex-control/api/voice/cua-readiness')
  assert.equal(r3.body.ok, true)
  assert.equal(r3.body.model_matches, false)
  assert.equal(r3.body.recommended_available, true)
  assert.equal(r3.body.recommended_model_name, 'DeepSeek-V4.1-Flash')
  assert.equal(r3.body.recommended_reasoning_effort, 'low')
  assert.equal(r3.body.recommended_reasoning_effort_label, 'Low')
  assert.equal(r3.body.recommended_model_label, 'DeepSeek-V4.1-Flash（思考等级：Low）')

  // Cross-origin POST is rejected
  assert.equal((await ready.request('POST', '/duplex-control/api/voice/cua-apply-model', {}, { ...headers, origin: 'https://evil.invalid' })).status, 403)

  const applied = await ready.request('POST', '/duplex-control/api/voice/cua-apply-model', {}, headers)
  assert.equal(applied.status, 200)
  assert.equal(applied.body.ok, true)
  assert.deepEqual(applied.body.model, { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'low' })
  assert.equal(applied.body.readiness.model_matches, true)
  const cfg = await ready.request('GET', '/duplex-control/api/voice/config')
  assert.deepEqual(cfg.body.agent_options.executor_model, { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'low' })

  // 4. API-key provider (deepseek-official) with omitted catalog.default.reasoningEffort falls back to model defaultEffort & provider!
  const officialCatalog = {
    default: { provider: 'deepseek-official', model: 'deepseek-flash' },
    groups: [{
      id: 'deepseek-official',
      name: 'DeepSeek API',
      models: [
        {
          id: 'deepseek-flash',
          name: 'DeepSeek-V4.1-Flash',
          reasoning: {
            efforts: [{ id: 'off', name: 'Off' }, { id: 'low', name: 'Low' }, { id: 'high', name: 'High' }, { id: 'max', name: 'Max' }],
            defaultEffort: 'high',
          },
        },
      ],
    }],
  }
  const officialHost = makeHarness({
    options: { settingsPath: join(dir, 'official.json'), dshVersion: '0.3.0-rc.4', endpointDiscoveryOptions: { cachePath: null, fetchImpl: policyFetch } },
    modelController: { catalog: async () => officialCatalog },
    services: {
      cuaEnabled: true,
      computerUse: { providerName: 'dsh-cua' },
      cuaAccess: { systemStatus: async () => ({ platform: 'darwin', accessibility: true, screenRecording: true }) },
    },
  })
  const r4 = await officialHost.request('GET', '/duplex-control/api/voice/cua-readiness')
  assert.equal(r4.status, 200)
  assert.equal(r4.body.ok, true)
  assert.equal(r4.body.current_model_name, 'DeepSeek-V4.1-Flash')
  assert.equal(r4.body.current_reasoning_effort, 'high')
  assert.equal(r4.body.current_reasoning_effort_is_default, true)
  assert.equal(r4.body.current_reasoning_effort_label, 'High（默认）')
  assert.equal(r4.body.recommended_available, true)
  assert.equal(r4.body.recommended_model_name, 'DeepSeek-V4.1-Flash')
  assert.equal(r4.body.recommended_reasoning_effort, 'low')
  assert.equal(r4.body.same_model_effort_only, true)
  assert.equal(r4.body.model_matches, false)
  assert.deepEqual(r4.body.recommended_resolved_model, { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'low' })

  const appliedOfficial = await officialHost.request('POST', '/duplex-control/api/voice/cua-apply-model', {}, headers)
  assert.equal(appliedOfficial.status, 200)
  assert.deepEqual(appliedOfficial.body.model, { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'low' })
  assert.equal(appliedOfficial.body.readiness.model_matches, true)
  assert.equal(appliedOfficial.body.readiness.same_model_effort_only, false)
  assert.equal(appliedOfficial.body.readiness.current_reasoning_effort_is_default, false)

  // 5. If model's catalog defaultEffort is already 'low' with omitted reasoningEffort, it matches immediately!
  const officialLowDefault = makeHarness({
    options: { settingsPath: join(dir, 'official-low.json'), dshVersion: '0.3.0-rc.4', endpointDiscoveryOptions: { cachePath: null, fetchImpl: policyFetch } },
    modelController: {
      catalog: async () => ({
        ...officialCatalog,
        groups: [{
          ...officialCatalog.groups[0],
          models: [{
            ...officialCatalog.groups[0].models[0],
            reasoning: { ...officialCatalog.groups[0].models[0].reasoning, defaultEffort: 'low' },
          }],
        }],
      }),
    },
    services: {
      cuaEnabled: true,
      computerUse: { providerName: 'dsh-cua' },
      cuaAccess: { systemStatus: async () => ({ platform: 'darwin', accessibility: true, screenRecording: true }) },
    },
  })
  const r5 = await officialLowDefault.request('GET', '/duplex-control/api/voice/cua-readiness')
  assert.equal(r5.body.model_matches, true)
  assert.equal(r5.body.current_reasoning_effort, 'low')
  assert.equal(r5.body.current_reasoning_effort_is_default, true)
})

test('host resolves DSH 0.4.0-alpha.2 defaultEnvironmentId workspaces when WorkspaceEntity.path is removed', async t => {
  const home = await workspaceHome(t)
  const dedicatedDir = join(home, 'DSH-workspaces', 'dsh-duet')
  const { mkdir } = await import('node:fs/promises')
  await mkdir(dedicatedDir, { recursive: true })
  const canonicalDedicated = await realpath(dedicatedDir)
  const environments = {
    mainDirectory: id => {
      if (id === 'env-dedicated') return canonicalDedicated
      if (id === 'env-work') return '/work/alpha04'
      throw Error('unknown_env')
    },
    get: id => (id === 'env-fallback' ? { id, resources: [{ kind: 'dir', path: '/work/fallback04' }] } : undefined),
  }
  const rows = [
    { id: 'ws-alpha', title: 'Alpha 0.4', defaultEnvironmentId: 'env-work' },
    { id: 'ws-fallback', title: 'Fallback 0.4', defaultEnvironmentId: 'env-fallback' },
    { id: 'ws-duet-existing', title: 'dsh-duet', defaultEnvironmentId: 'env-dedicated' },
  ]
  const h = makeHarness({ modernWorkspaces: true, rows, environments })
  const headers = { host: 'localhost:3080', origin: 'http://localhost:3080', 'x-duplex-settings': '1', 'content-type': 'application/json' }

  const options = await h.request('GET', '/duplex-control/api/voice/work-options')
  assert.equal(options.status, 200)
  assert.deepEqual(
    options.body.workspaces.map(w => ({ id: w.id, path: w.path })),
    [
      { id: 'ws-alpha', path: '/work/alpha04' },
      { id: 'ws-fallback', path: '/work/fallback04' },
      { id: 'ws-duet-existing', path: canonicalDedicated },
    ],
  )

  // Dedicated workspace endpoint must recognize the existing DSH 0.4 defaultEnvironmentId workspace without creating a duplicate.
  const dedicated = await h.request('POST', '/duplex-control/api/voice/dedicated-workspace', {}, headers)
  assert.equal(dedicated.status, 200)
  assert.equal(dedicated.body.id, 'ws-duet-existing')
  assert.equal(h.workspacePaths.length, 0)
})
