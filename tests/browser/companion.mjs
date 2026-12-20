import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {once} from 'node:events'
import {readFile,mkdir} from 'node:fs/promises'
import {fileURLToPath} from 'node:url'
import {WebSocketServer} from 'ws'
import {chromium} from 'playwright'
const root=new URL('../../desktop/frontend/',import.meta.url),token='a'.repeat(64),messages=[]
const nativeConfig=JSON.parse(await readFile(new URL('../../desktop/src-tauri/tauri.conf.json',import.meta.url),'utf8'))
const capability=JSON.parse(await readFile(new URL('../../desktop/src-tauri/capabilities/avatar.json',import.meta.url),'utf8'))
assert.deepEqual(capability.windows,['avatar'])
assert.deepEqual(capability.permissions,['core:event:allow-listen','core:event:allow-unlisten'])
const server=createServer(async(req,res)=>{
 const name=new URL(req.url,'http://local').pathname.slice(1)||'index.html'
 if(!['index.html','renderer.mjs','companion.mjs','character.glb'].includes(name)){res.writeHead(404);res.end();return}
 res.setHeader('content-type',name.endsWith('.mjs')?'text/javascript':name.endsWith('.html')?'text/html':'model/gltf-binary')
 res.setHeader('Content-Security-Policy',nativeConfig.app.security.csp)
 res.end(await readFile(new URL(name,root)))
}).listen(0,'127.0.0.1');await once(server,'listening')
const wss=new WebSocketServer({server}),browser=await chromium.launch({args:['--no-sandbox','--enable-unsafe-swiftshader']})
let peer,heartbeat
wss.on('connection',(ws,req)=>{assert.equal(req.headers['sec-websocket-protocol'],`duet-avatar-${token}`);peer=ws;ws.on('message',raw=>messages.push(JSON.parse(raw)))})
try{
 const page=await browser.newPage({viewport:{width:280,height:490}}),errors=[]
 page.setDefaultTimeout(15000)
 page.on('pageerror',e=>errors.push(e.message))
 page.on('console',m=>{if(m.type()==='error'&&/Content Security Policy|Couldn't load texture/i.test(m.text()))errors.push(m.text())})
 await page.exposeFunction('resizeFixture',async ({size,panel})=>{
  const scale={large:1,medium:.75,small:.5}[size]
  await page.setViewportSize({width:panel?380:280,height:Math.round(210+280*scale+(panel?280:0))})
  return{size,scale,fit:1}
 })
 await page.addInitScript(({url,token})=>{
  window.__DUET_AVATAR__={url,token};window.calls=[]
  window.nativeListeners={};window.mockDisplayScale=2
  window.__TAURI__={event:{listen:async(name,fn)=>{nativeListeners[name]=fn;return()=>{delete nativeListeners[name];calls.push({name:'unlisten'})}}},core:{invoke:async(name,args)=>{calls.push({name,args});if(name==='show_avatar'){await new Promise(resolve=>{window.allowShow=resolve});return{visible:true,fullscreen_suppressed:false}}if(name==='set_avatar_size')return resizeFixture(args);if(name==='avatar_geometry')return{total_resolution:{width:6400,height:2160},desktop_origin:{x:-2560,y:0},window_origin:{x:-1500,y:100},scale:window.mockDisplayScale}}}}
  window.AudioContext=class{constructor(){throw Error('companion must not play audio')}}
 },{url:`ws://127.0.0.1:${server.address().port}`,token})
 await page.goto(`http://127.0.0.1:${server.address().port}/`)
 console.log('Desktop: page loaded')
 await page.waitForFunction(()=>calls.some(c=>c.name==='show_avatar'),null,{timeout:60000})
 assert.equal(messages.some(m=>m.type==='ready'),false,'readiness must wait for native show completion')
 await page.evaluate(()=>allowShow())
 for(let i=0;i<100&&!messages.some(m=>m.type==='ready');i++)await page.waitForTimeout(20)
 assert.equal(messages.find(m=>m.type==='ready')?.window_visible,true)
 await page.waitForFunction(()=>calls.some(c=>c.name==='avatar_geometry'))
 for(let i=0;i<100&&!messages.some(m=>m.type==='avatar_geometry');i++)await page.waitForTimeout(20)
 const geometry=messages.find(m=>m.type==='avatar_geometry').position
 assert.deepEqual(geometry.total_resolution,{width:6400,height:2160})
 assert.deepEqual(geometry.desktop_origin,{x:-2560,y:0})
 const character=await page.locator('#avatar').boundingBox()
 assert.deepEqual(geometry.avatar_position,{x:-1500+character.x*2,y:100+character.y*2,width:character.width*2,height:character.height*2})
 assert.equal(await page.locator('#shell').evaluate(el=>getComputedStyle(el).transform),'none','fit=1 must not create a stale transform layer')
 console.log('Desktop: GLB and initial native layout ready')
 // The draggable avatar remains keyboard-addressable without a rectangular focus ring.
 await page.locator('#avatar').focus()
 assert.equal(await page.locator('#avatar').evaluate(el=>document.activeElement===el),true)
 assert.equal(await page.locator('#avatar').evaluate(el=>getComputedStyle(el).outlineStyle),'none')
 assert.equal(await page.locator('#avatar canvas').evaluate(el=>getComputedStyle(el).outlineStyle),'none')
 await page.locator('#avatar').evaluate(el=>el.blur())
 const send=value=>peer.send(JSON.stringify(value))
 let frame={type:'frame',mode:'online',ready:false,rms:.2,viseme:'A',text:'好的，我来帮你。',utterance:'fixture'}
 heartbeat=setInterval(()=>{if(peer.readyState===1)send(frame)},200)
 send(frame);await page.waitForFunction(()=>document.querySelector('#text').textContent==='好的，我来帮你。')
 assert.equal(await page.locator('[data-mode=online]').getAttribute('aria-busy'),'true')
 frame={...frame,ready:true};send(frame);await page.waitForFunction(()=>document.querySelector('[data-mode=online]').getAttribute('aria-busy')==='false')
 assert.equal(await page.locator('[data-duet-avatar-waking]').evaluate(el=>getComputedStyle(el).display),'none','waking spinner must be display:none while awake')
 assert.equal(await page.locator('[data-duet-avatar-sleep]').evaluate(el=>getComputedStyle(el).display),'none','sleep badge must be display:none while awake')
 frame={...frame,sleeping:true};send(frame)
 // Broadcasting while sleeping lowers the sleep pose (data-duet-sleep-broadcast) while keeping zzz visible
 await page.waitForFunction(()=>document.querySelector('#avatar')?.hasAttribute('data-duet-sleep-broadcast'))
 assert.equal(await page.locator('[data-duet-avatar-sleep]').evaluate(el=>el.hidden),false,'broadcasting while sleeping keeps zzz visible')
 assert.equal(await page.locator('[data-duet-avatar-sleep]').evaluate(el=>getComputedStyle(el).display)!=='none',true)
 frame={...frame,rms:0,text:'',sleeping:true};send(frame)
 await page.waitForFunction(()=>document.querySelector('[data-duet-avatar-sleep]')?.hidden===false)
 assert.equal(await page.locator('[data-duet-avatar-sleep]').evaluate(el=>getComputedStyle(el).display)!=='none',true)
 assert.equal(await page.locator('[data-duet-avatar-waking]').evaluate(el=>getComputedStyle(el).display),'none','waking spinner must remain hidden while sleeping')
 assert.equal(await page.locator('[data-duet-avatar-sleep]').textContent(),'zzz')
 assert.equal(await page.locator('[data-duet-mode-sleep]').evaluate(el=>el.hidden),false)
 assert.equal(await page.locator('#tools').evaluate(el=>getComputedStyle(el).opacity),'0','sleep badge does not reveal the toolbar')
 assert.equal(await page.locator('[data-mode=online]').getAttribute('aria-label'),'交互模式休眠中，点击关闭')
 // Clicking the interaction mode button while sleeping must toggle it off, not wake
 const beforeSleepClick=messages.length
 await page.locator('[data-mode=online]').evaluate(el=>el.click())
 await page.waitForTimeout(50)
 assert.ok(messages.slice(beforeSleepClick).some(m=>m.type==='mode'&&m.mode==='online'),'sleeping mic button must disconnect')
 assert.ok(!messages.slice(beforeSleepClick).some(m=>m.type==='wake'),'sleeping mic button must not wake')
 // Clicking the avatar body itself while sleeping still requests manual wake
 const beforeAvatarTap=messages.length
 const avatarTapBox=await page.locator('#avatar').boundingBox()
 await page.mouse.click(avatarTapBox.x+avatarTapBox.width/2,avatarTapBox.y+avatarTapBox.height/2)
 await page.waitForTimeout(50)
 assert.ok(messages.slice(beforeAvatarTap).some(m=>m.type==='wake'),'tapping avatar body while sleeping still wakes')
 await mkdir(new URL('../../artifacts/avatar/',import.meta.url),{recursive:true})
 await page.screenshot({path:fileURLToPath(new URL('../../artifacts/avatar/sleeping-desktop.png',import.meta.url))})
 frame={...frame,sleeping:true,waking:true};send(frame)
 await page.waitForFunction(()=>document.querySelector('[data-duet-avatar-waking]')?.hidden===false)
 assert.equal(await page.locator('[data-duet-avatar-waking]').evaluate(el=>getComputedStyle(el).display),'flex','waking spinner must display:flex while waking')
 assert.equal(await page.locator('[data-duet-avatar-sleep]').evaluate(el=>el.hidden),true,'waking icon replaces zzz')
 assert.equal(await page.locator('[data-duet-avatar-sleep]').evaluate(el=>getComputedStyle(el).display),'none')
 assert.equal(await page.locator('[data-duet-mode-sleep]').evaluate(el=>el.hidden),true)
 assert.equal(await page.locator('[data-mode=online]').getAttribute('aria-busy'),'true')
 frame={...frame,rms:.2,text:'好的，我来帮你。',sleeping:false,waking:false};send(frame)
 await page.waitForFunction(()=>document.querySelector('[data-duet-avatar-sleep]')?.hidden===true&&document.querySelector('[data-duet-avatar-waking]')?.hidden===true)
 assert.equal(await page.locator('[data-duet-avatar-waking]').evaluate(el=>getComputedStyle(el).display),'none','waking spinner must return to display:none after waking')
 await page.waitForFunction(()=>calls.some(c=>c.name==='avatar_hit_mask'&&c.args.regions.length===1&&c.args.mask.some(x=>x)))
 // Right-click context menu must update HitMask to full-window even when refreshMask was settled
 await page.locator('#avatar').dispatchEvent('contextmenu',{bubbles:true,cancelable:true,clientX:120,clientY:460})
 await page.waitForFunction(()=>Boolean(document.querySelector('[data-duet-context-menu]')))
 await page.waitForFunction(()=>{
  const last=calls.filter(c=>c.name==='avatar_hit_mask').at(-1)?.args
  return last&&last.regions.length===1&&last.regions[0][0]===0&&last.regions[0][1]===0&&last.regions[0][2]===innerWidth&&last.regions[0][3]===innerHeight
 })
 await page.keyboard.press('Escape')
 await page.waitForFunction(()=>!document.querySelector('[data-duet-context-menu]'))
 await page.waitForFunction(()=>{
  const last=calls.filter(c=>c.name==='avatar_hit_mask').at(-1)?.args
  return last&&!(last.regions.length===1&&last.regions[0][0]===0&&last.regions[0][1]===0&&last.regions[0][2]===innerWidth&&last.regions[0][3]===innerHeight)
 })
 await page.mouse.move(1,1)
 await page.evaluate(()=>nativeListeners['avatar-pointer']({payload:{x:1,y:1,overAvatar:false}}))
 await page.waitForFunction(()=>document.querySelector('#tools').dataset.interactive==='false')
 await page.waitForFunction(()=>getComputedStyle(document.querySelector('#tools')).opacity==='0')
 assert.equal(await page.locator('#tools').evaluate(el=>getComputedStyle(el).opacity),'0')
 assert.equal(await page.locator('#tools').evaluate(el=>getComputedStyle(el).pointerEvents),'none')
 const showToolbar=async()=>{
  const p=await page.evaluate(()=>{
   const h=calls.filter(c=>c.name==='avatar_hit_mask').at(-1).args
   let best=-1,d=Infinity;h.mask.forEach((v,i)=>{const dist=(i%48-24)**2+(Math.floor(i/48)-32)**2;if(v&&dist<d){best=i;d=dist}})
   return{x:h.avatar[0]+(best%48+.5)*h.avatar[2]/48,y:h.avatar[1]+(Math.floor(best/48)+.5)*h.avatar[3]/64}
  })
  await page.mouse.move(1,1)
  await page.mouse.move(p.x,p.y)
  // The OS poller continues to deliver positions while the webview passes through.
  await page.evaluate(p=>nativeListeners['avatar-pointer']({payload:{...p,overAvatar:true}}),p)
  await page.waitForFunction(()=>document.querySelector('#tools').dataset.revealed==='true')
  await page.waitForFunction(()=>getComputedStyle(document.querySelector('#tools')).opacity==='1')
  return p
 }
 await showToolbar()
 await page.waitForFunction(()=>calls.filter(c=>c.name==='avatar_hit_mask').at(-1)?.args.regions.length===3)
 const hit=await page.evaluate(()=>calls.filter(c=>c.name==='avatar_hit_mask').at(-1).args)
 assert.deepEqual(hit.avatar,[60,420,260,280]);assert.equal(hit.mask.length,48*64)
 const bubble=await page.locator('#bubble').boundingBox(),avatar=await page.locator('#avatar').boundingBox()
 assert.ok(bubble.y>=0&&bubble.y+bubble.height<avatar.y)
 const canvas=await page.locator('#avatar canvas').elementHandle()
 await mkdir(new URL('../../artifacts/avatar/',import.meta.url),{recursive:true})
 for(const [size,scale] of [['medium',.75],['small',.5],['large',1]]){
  await page.locator('#size').focus();await page.keyboard.press(size==='small'?'Space':'Enter')
  await page.waitForTimeout(60);assert.ok(messages.some(m=>m.type==='size'&&m.size===size))
  frame={...frame,size,text:'长字幕验证。'.repeat(35)};send(frame)
  await page.waitForFunction(size=>document.querySelector('#stage').dataset.size===size,size)
  console.log(`Desktop: ${size} layout applied`)
  const anchored=await page.locator('#avatar').boundingBox()
  const resizeCount=await page.evaluate(()=>calls.filter(c=>c.name==='set_avatar_size').length)
  for(const text of ['提示','很长的提示内容。'.repeat(45),'']){
   send({type:'surface',panel:text?{id:'s99',revision:1,nodes:[{kind:'text',text}]}:null})
   await page.waitForFunction(text=>text?document.querySelector('#surface').textContent===text:document.querySelector('#surface').hidden,text)
   assert.deepEqual(await page.locator('#avatar').boundingBox(),anchored,`${size}: popup must not move avatar`)
   assert.equal(await page.evaluate(()=>calls.filter(c=>c.name==='set_avatar_size').length),resizeCount,'popup must not resize native window')
  }
  const box=await page.locator('#avatar').boundingBox()
  assert.equal(box.width,260*scale);assert.equal(box.height,280*scale)
  assert.equal((await page.locator('#bubble').boundingBox()).width,256)
  assert.equal(await page.locator('#bubble').evaluate(el=>getComputedStyle(el).fontSize),'13px')
  assert.equal(await page.locator('#brand').isVisible(),true)
  assert.equal(await page.locator('#brand').evaluate(el=>getComputedStyle(el).fontSize),'21px')
  assert.equal(await page.locator(`#size [data-size-square=${size}]`).getAttribute('stroke-width'),'2.8')
  assert.equal(await page.locator('#size rect[stroke-width="1"]').count(),2)
  assert.equal(await page.locator('#size [stroke-dasharray]').count(),0)
  assert.equal(await page.locator('#status').evaluate(el=>getComputedStyle(el).clipPath),'inset(50%)')
  await page.waitForFunction(w=>calls.filter(c=>c.name==='avatar_hit_mask').at(-1)?.args.avatar[2]===w,260*scale)
  for(const selector of ['#tools','#bubble','#close','#size','[data-mode=online]']){
   const r=await page.locator(selector).boundingBox(),v=page.viewportSize()
   assert.ok(r.x>=0&&r.y>=0&&r.x+r.width<=v.width+.5&&r.y+r.height<=v.height+.5,`${size} ${selector}: ${JSON.stringify(r)}`)
  }
  assert.equal(await page.locator('[data-mode=tts_only]').isHidden(),true,`${size}: inactive tts_only hides while online`)
  assert.equal(await page.locator('[data-mode=cua]').isHidden(),true,`${size}: inactive cua hides while online`)
  assert.ok((await page.locator('#close').boundingBox()).height>=22)
  assert.ok(await canvas.evaluate(node=>node===document.querySelector('#avatar canvas')),'resize must not reload the GLB')
  await page.locator('#close').click()
  assert.equal(await page.locator('[data-avatar-close-confirm]').count(),1)
  const overlay=await page.locator('[data-avatar-close-overlay]').boundingBox()
  assert.ok(overlay.width<=300&&overlay.height<200,'native confirmation must be a compact card, not a carrier-size overlay')
  assert.equal(await page.locator('[data-avatar-close-confirm] button').first().evaluate(e=>getComputedStyle(e).fontSize),'13px')
  assert.deepEqual(await page.locator('#avatar').boundingBox(),anchored,'confirmation must not move avatar')
  await page.evaluate(()=>nativeListeners['avatar-viewport']({payload:[0,420,380,1000]}))
  const upper=await page.locator('[data-avatar-close-confirm]').boundingBox()
  assert.ok(upper.y>=432&&upper.y+upper.height<=page.viewportSize().height-11,'upper-screen popup must stay in the visible part of the carrier')
  assert.deepEqual(await page.locator('#avatar').boundingBox(),anchored,'screen clipping must not move avatar')
  await page.evaluate(()=>nativeListeners['avatar-viewport']({payload:[0,0,380,1000]}))
  assert.equal(await page.locator('[data-avatar-close-confirm]').getAttribute('aria-label'),'隐藏拟人角色？')
  assert.equal(await page.locator('#tools').getAttribute('data-confirming'),'true')
  const dialog=await page.locator('[data-avatar-close-confirm]').boundingBox(),v=page.viewportSize()
  assert.ok(dialog.x>=0&&dialog.y>=0&&dialog.x+dialog.width<=v.width&&dialog.y+dialog.height<=v.height)
  await page.waitForFunction(()=>calls.filter(c=>c.name==='avatar_hit_mask').at(-1)?.args.regions.length===1)
  await page.keyboard.press('Escape')
  assert.equal(await page.locator('#tools').getAttribute('data-confirming'),'false')
  assert.equal(messages.filter(m=>m.type==='hide').length,0)
  assert.equal(await page.locator('#avatar canvas').count(),1)
  await page.locator('#close').evaluate(el=>el.blur());await page.mouse.move(1,1)
  await page.evaluate(()=>nativeListeners['avatar-pointer']({payload:{x:1,y:1,overAvatar:false}}))
  await page.waitForFunction(()=>document.querySelector('#tools').dataset.interactive==='false')
  await page.waitForFunction(()=>getComputedStyle(document.querySelector('#tools')).opacity==='0')
  await page.waitForFunction(()=>calls.filter(c=>c.name==='avatar_hit_mask').at(-1)?.args.regions.length===1)
  await page.screenshot({path:fileURLToPath(new URL(`../../artifacts/avatar/desktop-r4-${size}.png`,import.meta.url))})
  if(size==='small'){
    await showToolbar()
    await page.screenshot({path:fileURLToPath(new URL('../../artifacts/avatar/desktop-r4-small-hover.png',import.meta.url))})
  }
 }
 // Display scale change must automatically refit the native window without reloading the GLB.
 const beforeScaleResize=await page.evaluate(()=>calls.filter(c=>c.name==='set_avatar_size').length)
 await page.evaluate(()=>{window.mockDisplayScale=1.5})
 await page.waitForFunction(n=>calls.filter(c=>c.name==='set_avatar_size').length>n,beforeScaleResize,{timeout:5000})
 assert.ok(await canvas.evaluate(node=>node===document.querySelector('#avatar canvas')),'scale refit must not reload the GLB')
 // Queued resize replies must not revert the last preference.
 send({...frame,size:'small'});send({...frame,size:'medium'});frame={...frame,size:'large'};send(frame)
 await page.waitForFunction(()=>document.querySelector('#stage').dataset.size==='large')
 // Single-mode convergence: while online, only [data-mode=online] is visible among mode buttons.
 await showToolbar()
 assert.equal(await page.locator('[data-mode=online]').isVisible(),true,'active online mode button stays visible')
 assert.equal(await page.locator('[data-mode=tts_only]').isHidden(),true,'other mode buttons hide while online')
 assert.equal(await page.locator('[data-mode=cua]').isHidden(),true,'CUA mode button hides while online')
 assert.equal(await page.locator('#cua-tts').isHidden(),true,'CUA sound toggle hides while online')
 // Returning to off reveals all three mode buttons and keeps #cua-tts hidden.
 frame={...frame,ready:false,mode:'off',cua_tts:false};send(frame)
 await page.waitForFunction(()=>!document.querySelector('[data-mode=tts_only]').hidden&&!document.querySelector('[data-mode=cua]').hidden&&!document.querySelector('[data-mode=online]').hidden)
 assert.equal(await page.locator('#cua-tts').isHidden(),true,'CUA sound toggle stays hidden while off')
 await page.locator('[data-mode=tts_only]').click()
 await page.waitForTimeout(50);assert.ok(messages.some(m=>m.type==='mode'&&m.mode==='tts_only'))
 assert.equal(await page.locator('[data-mode=tts_only]').getAttribute('aria-pressed'),'false','only an owning-page frame changes mode')
 frame={...frame,ready:true,mode:'tts_only'};send(frame);await page.waitForFunction(()=>document.querySelector('[data-mode=tts_only]').getAttribute('aria-pressed')==='true')
 assert.equal(await page.locator('[data-mode=online]').isHidden(),true,'online hides while in broadcast mode')
 assert.equal(await page.locator('[data-mode=cua]').isHidden(),true,'CUA hides while in broadcast mode')
 assert.equal(await page.locator('#cua-tts').isHidden(),true,'CUA sound toggle stays hidden in broadcast mode')
 frame={...frame,ready:true,mode:'cua',cua_tts:false};send(frame)
 await page.waitForFunction(()=>!document.querySelector('#cua-tts').hidden&&document.querySelector('#cua-tts').getAttribute('aria-pressed')==='false')
 assert.equal(await page.locator('[data-mode=cua]').isVisible(),true,'CUA button stays visible in CUA mode')
 assert.equal(await page.locator('[data-mode=online]').isHidden(),true,'online hides while in CUA mode')
 assert.equal(await page.locator('[data-mode=tts_only]').isHidden(),true,'broadcast hides while in CUA mode')
 const cuaToolsFit=await page.evaluate(()=>{const t=document.querySelector('#tools').getBoundingClientRect();return [...document.querySelectorAll('#tools button:not([hidden])')].every(b=>{const r=b.getBoundingClientRect();return r.left>=t.left-1&&r.right<=t.right+1})})
 assert.equal(cuaToolsFit,true,'all toolbar buttons including #cua-tts stay inside #tools bounds')
 await page.locator('#cua-tts').click()
 await page.waitForTimeout(50);assert.ok(messages.some(m=>m.type==='cua_tts'&&m.enabled===true))
 frame={...frame,ready:true,mode:'cua',cua_tts:true};send(frame)
 await page.waitForFunction(()=>document.querySelector('#cua-tts').getAttribute('aria-pressed')==='true')
 await page.locator('#cua-tts').click()
 await page.waitForTimeout(50);assert.ok(messages.some(m=>m.type==='cua_tts'&&m.enabled===false))
 frame={...frame,ready:true,mode:'tts_only',cua_tts:false};send(frame)
 await page.waitForFunction(()=>document.querySelector('#cua-tts').hidden)
 send({type:'input_effect',text:'<b>输入一段内容</b>'});await page.waitForFunction(()=>document.querySelector('#bubble').dataset.input==='true')
 assert.equal(await page.locator('#keyboard').isVisible(),true);assert.equal(await page.locator('#text b').count(),0)
 await mkdir(new URL('../../artifacts/avatar/',import.meta.url),{recursive:true})
 await page.screenshot({path:fileURLToPath(new URL('../../artifacts/avatar/desktop.png',import.meta.url))})
 send({type:'clear_input_effect'});await page.waitForFunction(()=>document.querySelector('#bubble').dataset.input==='false')
 const dragPoint=await showToolbar()
 await page.mouse.down();await page.mouse.move(dragPoint.x+6,dragPoint.y+5);await page.mouse.up()
 assert.ok(await page.evaluate(()=>calls.some(c=>c.name==='drag_avatar')))
 clearInterval(heartbeat)
 send({type:'surface',panel:{id:'s1',revision:1,target:'online',nodes:[{kind:'heading',text:'交互模式教学'},{kind:'text',text:'<img src=x onerror=alert(1)> 您可以说，输入，今天的计划。'},{kind:'button',text:'确认发送',action:'a1'},{kind:'button',text:'启用声音',action:'a2',gesture:true}]}})
 await page.waitForFunction(()=>!document.querySelector('#surface').hidden)
 assert.equal(await page.locator('#surface img').count(),0)
 assert.equal(await page.getByRole('button',{name:'启用声音',exact:true}).isDisabled(),true)
 await page.getByRole('button',{name:'确认发送',exact:true}).click()
 await page.waitForTimeout(50)
 assert.ok(messages.some(m=>m.type==='surface_action'&&m.id==='s1'&&m.revision===1&&m.action==='a1'))
 await page.waitForFunction(()=>calls.filter(c=>c.name==='avatar_hit_mask').at(-1)?.args.regions.some(r=>r[2]===356))
 assert.equal(await page.locator('[data-mode=online]').getAttribute('data-teaching'),'')
 await page.screenshot({path:fileURLToPath(new URL('../../artifacts/avatar/desktop-tutorial-surface.png',import.meta.url))})
 send({type:'surface',panel:null});await page.waitForFunction(()=>document.querySelector('#surface').hidden)
 await page.waitForFunction(()=>document.querySelector('#bubble').hidden,null,{timeout:4000})
 await showToolbar();await page.locator('#close').click();await page.locator('[data-avatar-close-choice=cancel]').click()
 assert.equal(messages.filter(m=>m.type==='hide').length,0)
 await page.locator('#close').evaluate(el=>{el.click();el.click()})
 assert.equal(await page.locator('[data-avatar-close-confirm]').count(),1)
 await page.locator('[data-avatar-close-choice=confirm]').click();await page.waitForFunction(()=>calls.some(c=>c.name==='hide_avatar'))
 assert.equal(messages.filter(m=>m.type==='hide').length,1)
 assert.equal(await page.evaluate(()=>calls.filter(c=>c.name==='hide_avatar').length),1)
 assert.equal(await page.evaluate(()=>Object.keys(nativeListeners).length),0)
 assert.equal(await page.locator('#avatar canvas').count(),0);assert.deepEqual(errors,[])
 console.log('Desktop frontend: native CSP, real GLB textures, three sizes, scaled hit regions, IPC ownership and lifecycle passed (OS APIs mocked)')
}catch(error){console.error(error);throw error}
finally{clearInterval(heartbeat);await browser.close();for(const ws of wss.clients)ws.terminate();await new Promise(r=>wss.close(r));await new Promise(r=>server.close(r));server.closeAllConnections()}
