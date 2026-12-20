import {mountAvatarRenderer} from './renderer.mjs'
import {avatarFrame,avatarInputEffect,avatarSize,AvatarHeartbeat} from '../shared/avatar.mjs'
import {sizeButton,nextAvatarSize,avatarCloseConfirmation} from '../shared/avatar-ui.mjs'
import {mountAvatarToolbar,maskContains} from './toolbar.mjs'
import {mountCompanionSurface} from './surface.mjs'
import {AVATAR_UI_PROTOCOL} from '../shared/avatar-surface.mjs'
import {mountAvatarMenu} from '../shared/avatar-menu-ui.mjs'
import {avatarGeometry} from '../shared/avatar-activity.mjs'
const config=window.__DUET_AVATAR__,invoke=(name,args)=>window.__TAURI__.core.invoke(name,args)
if(!config || !/^ws:\/\/127\.0\.0\.1:\d+\/?$/.test(config.url) || !/^[a-f0-9]{64}$/.test(config.token))throw Error('companion must be started by duet')
const $=id=>document.getElementById(id),socket=new WebSocket(config.url,[`duet-avatar-${config.token}`])
let ready=false,failed=false,closed=false,last=Date.now(),model,inputTimer,maskPending=null,maskAgain=false,maskAgainAlpha=false,sizePending=null,appliedSize=null,gpuRecoveryTimer=null
let desiredSize=avatarSize(config.size)
let desiredPanel=false, surfaceSide=null,menu,bubbleSize='medium',lastNotice
let frame={mode:'off',ready:false,cua_tts:false,rms:0,viseme:'A',text:'',cua_text:'',utterance:''},input=null,alphaMask=[],maskVersion=0,lastMaskKey='',lastAvatarSize='',pointerUnlisten,viewportUnlisten
let visibleViewport=null
let geometryBusy=false,lastGeometry='',lastReportedScale=null,lastDpr=devicePixelRatio||1,scaleTimer=null,dprMedia=null,forceResize=false
const scheduleScaleRefit=()=>{
  if(closed)return
  model?.resize?.()
  clearTimeout(scaleTimer)
  scaleTimer=setTimeout(()=>{
    scaleTimer=null
    if(closed)return
    model?.resize?.()
    if(ready)void requestSize(desiredSize,true)
  },150)
}
const onDprChange=()=>{
  dprMedia=null
  if(closed)return
  const nextDpr=devicePixelRatio||1
  if(Math.abs(nextDpr-lastDpr)>0.001){lastDpr=nextDpr;scheduleScaleRefit()}
  watchDpr()
}
const watchDpr=()=>{
  if(closed||typeof window.matchMedia!=='function')return
  try{
    dprMedia=window.matchMedia(`(resolution: ${devicePixelRatio||1}dppx)`)
    dprMedia.addEventListener?.('change',onDprChange,{once:true})
  }catch{dprMedia=null}
}
watchDpr()
async function reportGeometry(){
  if(!ready||closed||geometryBusy)return
  geometryBusy=true
  try{const geometry=await invoke('avatar_geometry'),r=$('avatar').getBoundingClientRect(),s=geometry.scale
    if(Number.isFinite(s)&&s>0){
      if(lastReportedScale!==null&&Math.abs(s-lastReportedScale)>0.001){lastReportedScale=s;scheduleScaleRefit()}
      else if(lastReportedScale===null)lastReportedScale=s
    }
    const position=avatarGeometry({space:'desktop_physical',total_resolution:geometry.total_resolution,desktop_origin:geometry.desktop_origin,scale:s,avatar_position:{x:geometry.window_origin.x+r.x*s,y:geometry.window_origin.y+r.y*s,width:r.width*s,height:r.height*s}})
    const encoded=JSON.stringify(position);if(position&&encoded!==lastGeometry){lastGeometry=encoded;send({type:'avatar_geometry',position})}
  }catch{}finally{geometryBusy=false}
}
const viewport=()=>{
  if(!visibleViewport)return[0,0,innerWidth,innerHeight]
  const [x,y,w,h]=visibleViewport,left=Math.max(0,x),top=Math.max(0,y)
  return[left,top,Math.max(1,Math.min(innerWidth,x+w)-left),Math.max(1,Math.min(innerHeight,y+h)-top)]
}
const toolbar=mountAvatarToolbar({tools:$('tools'),avatar:$('avatar'),hitTest:(x,y)=>maskContains(alphaMask,rect($('avatar')),x,y),onChange:()=>{void refreshMask()}})
const characterAnchor={getBoundingClientRect(){const a=$('avatar').getBoundingClientRect(),t=$('tools').getBoundingClientRect();return{left:a.left,width:a.width,top:a.top,bottom:Math.max(a.bottom,t.bottom)}}}
const confirmation=avatarCloseConfirmation({floating:true,origin:'avatar',anchor:()=>characterAnchor,viewport,onChange:()=>toolbar.setConfirmation(desiredPanel||Boolean(confirmation.element)||menu?.active)})
const surface=mountCompanionSurface($('surface'),{send:value=>send(value),changed:(open,target)=>{
  desiredPanel=open;if(!open)surfaceSide=null;toolbar.setConfirmation(open||Boolean(confirmation.element)||menu?.active)
  for(const b of document.querySelectorAll('[data-mode]'))b.toggleAttribute('data-teaching',b.dataset.mode===target)
  positionSurface()
  void refreshMask()
}})
menu=mountAvatarMenu({anchor:()=>characterAnchor,viewport,send:async value=>{
  if(value.action==='hide')$('close').click()
  else {
    if(['open_dsh','view','settings'].includes(value.action)){
      try{await invoke('focus_dsh')}
      catch{menu.result({type:'menu_result',request_id:value.request_id,ok:false,message:'未能唤起 DSH，请确认所属窗口仍然打开；若刚更新插件，请更新桌面形象。'});return}
    }
    send(value)
  }
},changed:()=>{toolbar.setConfirmation(desiredPanel||Boolean(confirmation.element)||menu.active);void refreshMask()}})
const pointerReady=Promise.all([
  window.__TAURI__.event.listen('avatar-pointer',e=>toolbar.pointer(e.payload)).then(unlisten=>{if(closed)unlisten();else pointerUnlisten=unlisten}),
  window.__TAURI__.event.listen('avatar-viewport',e=>{
    if(!Array.isArray(e.payload)||e.payload.length!==4||!e.payload.every(Number.isFinite))return
    if(visibleViewport?.every((n,i)=>n===e.payload[i]))return
    visibleViewport=e.payload;positionSurface();window.dispatchEvent(new Event('resize'));void refreshMask()
  }).then(unlisten=>{if(closed)unlisten();else viewportUnlisten=unlisten})
]).catch(()=>{failed=true;send({type:'failed'});close()})
sizeButton($('size'),desiredSize)
const send=value=>{if(socket.readyState===1&&socket.bufferedAmount<16000)socket.send(JSON.stringify(value))}
function positionSurface(){
  const bubble=$('bubble'),cuaBubble=$('cua-bubble'),panel=$('surface')
  const nodes=[bubble,cuaBubble,panel].filter(n=>n&&!n.hidden)
  if(!nodes.length)return
  const [x,y,w,h]=viewport(),avatar=$('avatar').getBoundingClientRect(),tools=$('tools').getBoundingClientRect()
  const fit=avatar.width/$('avatar').offsetWidth||1,gap=10*fit
  // Measure content only after setting its final width/height limits. Never use
  // yesterday's constrained height to calculate today's position.
  bubble.style.width='256px';bubble.style.right='auto'
  if(cuaBubble){cuaBubble.style.width='256px';cuaBubble.style.right='auto'}
  for(const n of nodes)n.style.maxHeight=(Math.max(1,h-24)/fit)+'px'
  const bubbleCap={small:90,medium:180,large:260}[bubbleSize]*fit
  const bubbleHeight=bubble.hidden?0:Math.min(bubbleCap,bubble.getBoundingClientRect().height)
  const cuaHeight=!cuaBubble||cuaBubble.hidden?0:Math.min(bubbleCap,cuaBubble.getBoundingClientRect().height)
  const panelHeight=panel.hidden?0:Math.min((panel.dataset.layout==='tasks'?384:256)*fit,panel.getBoundingClientRect().height)
  const separation=Math.max(0,nodes.length-1)*gap,needed=bubbleHeight+cuaHeight+panelHeight+separation
  const above=Math.max(0,avatar.top-gap-(y+12)),below=Math.max(0,y+h-12-(tools.bottom+gap))
  let side=desiredPanel?surfaceSide:null
  if(!side || (side==='above'?above:below)<Math.min(needed,80*fit))
    side=above>=needed?'above':below>=needed?'below':above>=below?'above':'below'
  if(desiredPanel)surfaceSide=side
  const space=Math.max(0,(side==='above'?above:below)-separation)
  const totalBubbles=bubbleHeight+cuaHeight
  const bubblesBudget=panel.hidden?space:Math.min(totalBubbles,Math.max(0,space*.35))
  let bh=0,ch=0
  if(totalBubbles>0){
    if(bubbleHeight>0&&cuaHeight>0){
      const speechShare=Math.min(bubbleHeight,Math.max(bubblesBudget*.42,bubblesBudget-cuaHeight))
      bh=Math.min(bubbleHeight,speechShare)
      ch=Math.min(cuaHeight,Math.max(0,bubblesBudget-bh))
    }else if(bubbleHeight>0){
      bh=Math.min(bubbleHeight,bubblesBudget)
    }else{
      ch=Math.min(cuaHeight,bubblesBudget)
    }
  }
  const ph=Math.min(panelHeight,Math.max(0,space-bh-ch))
  if(!bubble.hidden)bubble.style.maxHeight=Math.max(1,bh/fit)+'px'
  if(cuaBubble&&!cuaBubble.hidden)cuaBubble.style.maxHeight=Math.max(1,ch/fit)+'px'
  if(!panel.hidden)panel.style.maxHeight=Math.max(1,ph/fit)+'px'
  let edge=side==='above'?avatar.top-gap:tools.bottom+gap
  for(const n of nodes){
    const rect=n.getBoundingClientRect(),parent=n.offsetParent.getBoundingClientRect()
    const left=Math.max(x+12,Math.min(avatar.left+avatar.width/2-rect.width/2,x+w-12-rect.width))
    const top=side==='above'?edge-rect.height:edge
    n.style.left=((left-parent.left)/fit)+'px';n.style.top=((top-parent.top)/fit)+'px'
    n.style.bottom='auto';n.style.right='auto'
    edge=side==='above'?top-gap:top+rect.height+gap
  }
  // Measurement temporarily expands the bubble and can clamp scrollTop to zero.
  // Follow the newest line only after restoring the final visible height.
  if(!bubble.hidden)bubble.scrollTop=bubble.scrollHeight
  if(cuaBubble&&!cuaBubble.hidden)cuaBubble.scrollTop=cuaBubble.scrollHeight
}
const caption=()=>{
  const text=input?.text||frame.text
  const cuaText=frame.mode==='cua'?(frame.cua_text||''):''
  const cuaEl=$('cua-bubble'),cuaSpan=$('cua-text')
  const bubbleChanged=$('bubble').hidden===Boolean(text)||$('text').textContent!==text||$('bubble').dataset.input!==String(Boolean(input))
  const cuaChanged=Boolean(cuaEl)&&(cuaEl.hidden===Boolean(cuaText)||cuaSpan.textContent!==cuaText)
  $('bubble').hidden=!text;$('bubble').dataset.input=String(Boolean(input));$('keyboard').toggleAttribute('hidden',!input)
  if($('text').textContent!==text)$('text').textContent=text
  if(cuaEl){
    cuaEl.hidden=!cuaText
    if(cuaSpan.textContent!==cuaText)cuaSpan.textContent=cuaText
  }
  if(bubbleChanged||cuaChanged){positionSurface();void refreshMask()}
}
const clearInput=()=>{clearTimeout(inputTimer);input=null;caption()}
const cuaTtsSvg=on=>`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${on?'<path d="M19.114 5.636a9 9 0 0 1 0 12.728M16.463 8.288a5.25 5.25 0 0 1 0 7.424M6.75 8.25l4.72-4.72a.75.75 0 0 1 1.28.53v15.88a.75.75 0 0 1-1.28.53l-4.72-4.72H4.51c-.88 0-1.704-.507-1.938-1.354A9.009 9.009 0 0 1 2.25 12c0-.83.112-1.633.322-2.396C2.806 8.756 3.63 8.25 4.51 8.25H6.75Z"/>':'<path d="M17.25 9.75 19.5 12m0 0 2.25 2.25M19.5 12l2.25-2.25M19.5 12l-2.25 2.25m-10.5-6 4.72-4.72a.75.75 0 0 1 1.28.53v15.88a.75.75 0 0 1-1.28.53l-4.72-4.72H4.51c-.88 0-1.704-.507-1.938-1.354A9.009 9.009 0 0 1 2.25 12c0-.83.112-1.633.322-2.396C2.806 8.756 3.63 8.25 4.51 8.25H6.75Z"/>'}</svg>`
const controls=()=>{
  const modeName=m=>m==='online'?'交互模式':m==='cua'?'电脑操作模式':'播报模式'
  const cuaActive=frame.mode==='cua'
  let maskChanged=false
  $('tools').dataset.cuaActive=String(cuaActive)
  const cuaTtsBtn=$('cua-tts')
  if(cuaTtsBtn){
    const ttsOn=cuaActive&&frame.cua_tts===true
    const prevHidden=cuaTtsBtn.hidden
    cuaTtsBtn.hidden=!cuaActive
    cuaTtsBtn.disabled=!cuaActive
    cuaTtsBtn.setAttribute('aria-pressed',String(ttsOn))
    cuaTtsBtn.setAttribute('aria-label',ttsOn?'关闭电脑操作声音':'开启电脑操作声音')
    cuaTtsBtn.title=ttsOn?'电脑操作声音：已开启（点击关闭）':'电脑操作声音：已关闭（点击开启）'
    if(cuaTtsBtn.dataset.ttsState!==String(ttsOn)){
      cuaTtsBtn.dataset.ttsState=String(ttsOn)
      cuaTtsBtn.innerHTML=cuaTtsSvg(ttsOn)
    }
    if(prevHidden!==cuaTtsBtn.hidden)maskChanged=true
  }
  for(const b of document.querySelectorAll('[data-mode]')){
    const active=frame.mode===b.dataset.mode
    const visible=frame.mode==='off'||active
    if(b.hidden!==!visible){b.hidden=!visible;maskChanged=true}
    const sleeping=active&&b.dataset.mode==='online'&&frame.sleeping===true
    const waking=sleeping&&frame.waking===true
    const connecting=(active&&!frame.ready&&!sleeping)||waking
    b.disabled=false;b.setAttribute('aria-pressed',String(active));b.setAttribute('aria-busy',String(connecting))
    b.querySelector('[data-connecting-ring]').hidden=!connecting
    b.setAttribute('aria-label',waking?'正在唤醒交互模式':sleeping?'交互模式休眠中，点击关闭':`${active?'关闭':'打开'}${modeName(b.dataset.mode)}`)
    b.title=waking?'正在唤醒交互模式…':connecting?`正在连接${modeName(b.dataset.mode)}`:b.getAttribute('aria-label')
    let badge=b.querySelector('[data-duet-mode-sleep]')
    if(!badge&&b.dataset.mode==='online'){
      badge=document.createElement('span');badge.dataset.duetModeSleep='';badge.textContent='zzz';badge.setAttribute('aria-hidden','true')
      badge.style.cssText='position:absolute;right:-4px;top:-6px;font:650 10px/1 system-ui;letter-spacing:-1px;color:#8ec6ed;pointer-events:none;text-shadow:0 1px 2px #142638';b.append(badge)
    }
    if(badge)badge.hidden=!sleeping||waking
  }
  if(maskChanged)void refreshMask()
  $('dot').style.color=frame.ready&&!frame.sleeping?'#7fd6a6':'#ed9b35'
  const status=frame.mode==='off'?'语音未开启':frame.waking?'正在唤醒…':frame.sleeping?'交互模式休眠':!frame.ready?'正在连接…':modeName(frame.mode)
  if($('status').textContent!==status)$('status').textContent=status
}
const close=()=>{
  if(closed)return;closed=true;menu.dispose();confirmation.dispose();toolbar.dispose();pointerUnlisten?.();viewportUnlisten?.();dprMedia?.removeEventListener?.('change',onDprChange);dprMedia=null;clearInterval(timer);clearTimeout(inputTimer);clearTimeout(scaleTimer);scaleTimer=null;clearTimeout(gpuRecoveryTimer);gpuRecoveryTimer=null
  model?.update({...frame,rms:0,text:''});model?.dispose();socket.close()
  void invoke('hide_avatar').catch(()=>{})
}
let nativeVisibility
const notifyReady=()=>{if(failed)send({type:'failed'});else if(ready)send({type:'ready',protocol:AVATAR_UI_PROTOCOL,...(typeof nativeVisibility?.visible==='boolean'?{window_visible:nativeVisibility.visible,fullscreen_suppressed:nativeVisibility.fullscreen_suppressed===true}:{})})}
const scheduleGpuRecovery=()=>{if(closed||gpuRecoveryTimer)return;gpuRecoveryTimer=setTimeout(()=>{gpuRecoveryTimer=null;if(!closed)send({type:'gpu_recovery'})},8000)}
// Serialize native resize and hit-mask updates, including rapid preference changes.
// The owning page persists the preference; this window never opens a second store.
const requestSize=(size,force=false)=>{
  desiredSize=avatarSize(size)
  if(force)forceResize=true
  if(sizePending || (desiredSize===appliedSize && !forceResize))return sizePending||Promise.resolve()
  sizePending=(async()=>{
    await maskPending
    while(!closed&&(desiredSize!==appliedSize||forceResize)){
      forceResize=false
      // Reserve a stable transparent carrier before showing the window.
      // Popup open/close and countdown updates must never move the avatar.
      const target=desiredSize,panel=true,result=await invoke('set_avatar_size',{size:target,panel})
      if(!result||!Number.isFinite(result.scale)||result.scale<=0||result.scale>1)throw Error('invalid_avatar_layout')
      const fit=Number.isFinite(result.fit)&&Math.abs(result.fit-1)>0.001?result.fit:1
      $('shell').style.transform=fit===1?'none':`scale(${fit})`;$('shell').dataset.panel=String(panel);$('stage').dataset.size=target
      $('stage').style.setProperty('--scale',result.scale)
      sizeButton($('size'),target);appliedSize=target
      model?.resize?.()
      toolbar.refresh();positionSurface()
    }
  })().catch(()=>{failed=true;send({type:'failed'});close()}).finally(()=>{sizePending=null;if(!closed&&ready){lastMaskKey='';void refreshMask(true)}})
  return sizePending
}
try{model=mountAvatarRenderer($('avatar'),{modelURL:'./character.glb',onReady(){
  void Promise.all([pointerReady,requestSize(desiredSize)]).then(async()=>{if(closed||failed)return;nativeVisibility=await invoke('show_avatar');if(closed)return;ready=true;lastMaskKey='';await refreshMask(true);if(closed)return;notifyReady()})
    .catch(()=>{failed=true;send({type:'failed'});close()})
},onError(){failed=true;notifyReady()},onContextLost(){scheduleGpuRecovery()},onContextRestored({degradedFromHardware}={}){
  clearTimeout(gpuRecoveryTimer);gpuRecoveryTimer=null
  if(degradedFromHardware)scheduleGpuRecovery()
  lastMaskKey='';void refreshMask(true)
}})}catch{failed=true}
socket.onopen=notifyReady
const liveness=new AvatarHeartbeat(1000)
socket.onmessage=e=>{
  liveness.touch()
  try{
    const message=JSON.parse(e.data)
    if(message.type==='shutdown'){close()}
    else if(message.type==='frame'){
      frame=avatarFrame(message);last=Date.now();model?.update(frame);void requestSize(frame.size)
      if(frame.mode==='off')clearInput();caption();controls()
    }else if(message.type==='input_effect'){
      input=avatarInputEffect(message);last=Date.now();clearTimeout(inputTimer);caption();inputTimer=setTimeout(clearInput,1600)
    }else if(message.type==='clear_input_effect'){clearInput()}
    else if(message.type==='surface'){surface.update(message);last=Date.now()}
    else if(message.type==='local_state'){
      const prevBubble=bubbleSize
      menu.update(message);bubbleSize=message.bubble;positionSurface();last=Date.now()
      if(bubbleSize!==prevBubble&&(!$('bubble').hidden||($('cua-bubble')&&!$('cua-bubble').hidden)))void refreshMask()
      if(message.toast&&message.toast!==lastNotice&&frame.mode==='off'&&message.items.find(i=>i.id===message.toast)?.status==='completed')
        model?.update({...frame,text:'完成了',utterance:'notice-'+message.toast})
      lastNotice=message.toast
    }
    else if(message.type==='menu_result'){menu.result(message);last=Date.now()}
    else if(message.type==='owner_focus'){void invoke('remember_dsh').catch(()=>{});last=Date.now()}
    else if(message.type==='alive'){} // Host liveness, independent of browser animation timers.
    else throw Error('invalid_avatar_message')
  }catch{socket.close(1008,'invalid_avatar_message')}
}
socket.onclose=close;socket.onerror=close
const timer=setInterval(()=>{
  if(liveness.expired()){close();return}
  if(Date.now()-last>1500){model?.update({...frame,rms:0,text:'',cua_text:''});frame={...frame,text:'',cua_text:''};clearInput()}
  send({type:'alive'})
  void reportGeometry()
},1000)
const rect=node=>{const r=node.getBoundingClientRect();return[r.x,r.y,r.width,r.height]}
function refreshMask(recomputeAlpha=false){
  if(!ready||sizePending||closed||document.hidden)return
  if(maskPending){maskAgain=true;if(recomputeAlpha)maskAgainAlpha=true;return maskPending}
  let nextAlpha=recomputeAlpha
  maskPending=(async()=>{
    await Promise.resolve()
    do{
      maskAgain=false
      const wantAlpha=nextAlpha;nextAlpha=false
      if(closed||sizePending||document.hidden)break
      const avatarRect=rect($('avatar'))
      const sizeKey=`${avatarRect[2]}x${avatarRect[3]}`
      const needAlpha=wantAlpha||alphaMask.length!==48*64||(avatarRect[2]>0&&avatarRect[3]>0&&sizeKey!==lastAvatarSize)
      if(needAlpha){
        alphaMask=model.hitMask();maskVersion++
        if(avatarRect[2]>0&&avatarRect[3]>0)lastAvatarSize=sizeKey
      }
      const regions=confirmation.element?[rect(confirmation.element)]:menu.active?[[0,0,innerWidth,innerHeight]]:[...toolbar.regions(),...($('bubble').hidden?[]:[rect($('bubble'))]),...($('cua-bubble')&&!$('cua-bubble').hidden?[rect($('cua-bubble'))]:[]),...($('surface').hidden?[]:[rect($('surface'))]),...menu.regions()]
      const key=JSON.stringify([maskVersion,avatarRect,regions])
      if(key!==lastMaskKey){
        await invoke('avatar_hit_mask',{mask:alphaMask,avatar:avatarRect,regions})
        lastMaskKey=key
      }
      if(maskAgain){nextAlpha=maskAgainAlpha;maskAgainAlpha=false}
    }while(maskAgain)
  })().catch(()=>{lastMaskKey=''}).finally(()=>{
    maskPending=null
    if(maskAgain&&!closed&&ready&&!sizePending&&!document.hidden){
      const alpha=maskAgainAlpha;maskAgain=false;maskAgainAlpha=false
      void refreshMask(alpha)
    }
  })
  return maskPending
}
document.addEventListener('visibilitychange',()=>{if(!document.hidden)void refreshMask()})
for(const b of document.querySelectorAll('[data-mode]')){
  const ring=document.createElement('span');ring.dataset.connectingRing='';ring.hidden=true
  ring.innerHTML='<svg viewBox="0 0 30 30" preserveAspectRatio="none" aria-hidden="true"><rect x="1" y="1" width="28" height="28" rx="7" pathLength="100"/></svg>';b.append(ring)
  b.onclick=()=>{
    send({type:'mode',mode:b.dataset.mode})
  }
}
$('close').onclick=async()=>{if(await confirmation.ask()&&!closed){send({type:'hide'});close()}}
$('size').onclick=()=>send({type:'size',size:nextAvatarSize(appliedSize||desiredSize)})
if($('cua-tts'))$('cua-tts').onclick=()=>{if(frame.mode==='cua')send({type:'cua_tts',enabled:frame.cua_tts!==true})}
let down=null
$('avatar').tabIndex=0
$('avatar').oncontextmenu=e=>{down=null;menu.open(e)}
$('avatar').onkeydown=e=>{if(e.key==='ContextMenu'||e.key==='F10'&&e.shiftKey){down=null;menu.open(e)}}
$('avatar').onpointerdown=e=>{if(e.button===0&&!e.ctrlKey&&!menu.active)down={x:e.clientX,y:e.clientY}}
$('avatar').onpointermove=e=>{
  if(down&&!menu.active&&e.buttons===1&&Math.hypot(e.clientX-down.x,e.clientY-down.y)>4){down=null;void invoke('drag_avatar').catch(()=>{})}
}
window.addEventListener('pointerup',e=>{
  if(down&&!menu.active&&e.button===0&&Math.hypot(e.clientX-down.x,e.clientY-down.y)<=4&&frame.mode==='online'&&frame.sleeping&&!frame.waking){
    send({type:'wake'})
  }
  down=null
});window.addEventListener('blur',()=>{down=null})
window.addEventListener('resize',()=>{
  const nextDpr=devicePixelRatio||1
  if(Math.abs(nextDpr-lastDpr)>0.001){lastDpr=nextDpr;scheduleScaleRefit()}
  positionSurface()
  const r=rect($('avatar')),sizeChanged=r[2]>0&&r[3]>0&&`${r[2]}x${r[3]}`!==lastAvatarSize
  void refreshMask(sizeChanged)
})
window.addEventListener('pagehide',close,{once:true})
