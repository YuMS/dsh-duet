import * as THREE from 'three'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { IdleDirector, Spring } from './idle.mjs'
import { LipSyncFilter } from './lipsync.mjs'
import { MotionDirector, gesturePose, gestureExpression } from './motion.mjs'
import { mountSleepIndicator } from './sleep-indicator.mjs'

const SOFTWARE_RENDERER_RE = /SwiftShader|Microsoft Basic Render Driver|WARP|llvmpipe|softpipe|Software Rasterizer|Apple Software/i
const ZERO_POSE_JSON = '{"nod":0,"yaw":0,"roll":0}'
const EXPR_KEYS = [
  'eyeHappyL', 'eyeHappyR', 'eyeWide', 'blinkL', 'blinkR', 'softer',
  'gazeRight', 'gazeLeft', 'gazeUp', 'gazeDown',
  'browUpL', 'browUpR', 'browDownL', 'browDownR', 'browWorried', 'browArchL', 'browArchR',
  'smile', 'mouthHappyOpen', 'mouthSurprisedO', 'pout', 'bob',
]

function readRendererInfo(gl) {
  if (!gl) return { software: false, rendererName: '' }
  let rendererName = ''
  try {
    const debug = gl.getExtension?.('WEBGL_debug_renderer_info')
    rendererName = String((debug ? gl.getParameter(debug.UNMASKED_RENDERER_WEBGL) : '') || gl.getParameter(gl.RENDERER) || '')
  } catch {}
  return { software: SOFTWARE_RENDERER_RE.test(rendererName), rendererName }
}

function probeSoftwareRenderer() {
  try {
    const probe = document.createElement('canvas')
    probe.width = 1; probe.height = 1
    const gl = probe.getContext('webgl2', { powerPreference: 'low-power', failIfMajorPerformanceCaveat: false })
      || probe.getContext('webgl', { powerPreference: 'low-power', failIfMajorPerformanceCaveat: false })
    const info = readRendererInfo(gl)
    gl?.getExtension?.('WEBGL_lose_context')?.loseContext?.()
    return info
  } catch { return { software: false, rendererName: '' } }
}

/** Shared real-time GLB renderer. Never opens a microphone or replays audio. */
export function mountAvatarRenderer(root, { modelURL, onError = () => {}, onReady = () => {}, onContextLost = () => {}, onContextRestored = () => {} }) {
  const probed = probeSoftwareRenderer()
  let softwareRenderer = probed.software, rendererName = probed.rendererName
  const preferAA = {antialias:true}.antialias
  const renderer = new THREE.WebGLRenderer({antialias:preferAA&&!softwareRenderer,alpha:true,stencil:false,powerPreference:'low-power'})
  const actualInfo = readRendererInfo(renderer.getContext())
  if (actualInfo.rendererName) { softwareRenderer = actualInfo.software; rendererName = actualInfo.rendererName }
  const startedWithHardware = !softwareRenderer
  let dead = false, rawDpr = devicePixelRatio || 1, appliedDpr = 0, dprMedia = null
  const targetPixelRatio = () => {
    if (softwareRenderer) return 1
    const rect = root.getBoundingClientRect()
    const cssScale = root.clientWidth > 0 && rect.width > 0 ? rect.width / root.clientWidth : 1
    return Math.min(3, (devicePixelRatio || 1) * Math.max(1, cssScale))
  }
  const applyPixelRatio = () => {
    rawDpr = devicePixelRatio || 1
    appliedDpr = targetPixelRatio()
    renderer.setPixelRatio(appliedDpr)
  }
  applyPixelRatio(); renderer.setClearColor(0,0)
  renderer.outputColorSpace=THREE.SRGBColorSpace;renderer.toneMapping=THREE.AgXToneMapping
  renderer.domElement.style.cssText='display:block;width:100%;height:100%';root.append(renderer.domElement)
  root.dataset.duetRendererMode = softwareRenderer ? 'software' : 'hardware'
  root.dataset.duetMotionPolicy = 'independent'
  const scene=new THREE.Scene(),camera=new THREE.OrthographicCamera(-1.28,1.28,1.28,-1.28,.1,100)
  camera.position.set(1,5.85,18);camera.lookAt(0,5.39,-.02)
  const resize=()=>{applyPixelRatio();const w=Math.max(1,root.clientWidth),h=Math.max(1,root.clientHeight),a=w/h,v=Math.max(2.56,2.35/a);renderer.setSize(w,h,false);Object.assign(camera,{left:-v*a/2,right:v*a/2,top:v/2,bottom:-v/2});camera.updateProjectionMatrix()}
  const onDprChange=()=>{dprMedia=null;if(dead)return;resize();watchDpr()}
  const watchDpr=()=>{
    if(dead||typeof window.matchMedia!=='function')return
    try{
      dprMedia=window.matchMedia(`(resolution: ${devicePixelRatio || 1}dppx)`)
      dprMedia.addEventListener?.('change',onDprChange,{once:true})
    }catch{dprMedia=null}
  }
  const observer=new ResizeObserver(resize);observer.observe(root);resize();watchDpr()
  window.addEventListener('resize',resize)
  const idle=new IdleDirector(),lips=new LipSyncFilter(),mouths=[],eyes=[],brows=[],earrings=[],hair=[],rests=[],sleepDressMeshes=[]
  let eyeL=null,eyeR=null,browL=null,browR=null,bodyMesh=null,sleepHand=null,sleepHandRestPos=null
  let openEyeMap=null,closedCalmMap=null,closedHappyMap=null
  const springs=Object.fromEntries(['L','C','R'].map(c=>[c,[9,5.5,3.4,2.3].map(w=>({n:new Spring(w,.66),r:new Spring(w,.62),y:new Spring(w,.67)}))]))
  const earSpring=new Spring(7.5,.55)
  const smoothExpr=Object.fromEntries(EXPR_KEYS.map(k=>[k,0]))
  const eyeStates=[{cur:'open',target:'open',timer:1},{cur:'open',target:'open',timer:1}]
  let model,contextLost=false,frame=0,last=performance.now(),start=last,lastInput=0
  let hairActive=false,blinkActive=false,exprActive=false,wasSleeping=false,wasSleepBroadcasting=false,lastSleepBroadcastAttr=false,sleepBlend=0,sleepStartAt=0,lastSleepSpeakAt=-Infinity,wakeBoostUntil=0,lastGesture=null,lastSequence=null,lastPoseJson=null,lastHitMask=null
  let input={rms:0,viseme:'A',text:'',utterance:''}
  const sleepIndicator=mountSleepIndicator(root)
  const motion=new MotionDirector()
  const headQuat=new THREE.Quaternion(),headEuler=new THREE.Euler(0,0,0,'XYZ')
  const hairQuat=new THREE.Quaternion(),hairEuler=new THREE.Euler()
  const earQuat=new THREE.Quaternion(),earEuler=new THREE.Euler()
  const morph=(o,key,value)=>{const i=o?.morphTargetDictionary?.[key];if(i!==undefined)o.morphTargetInfluences[i]=value}
  const release=tree=>{const textures=new Set(),materials=new Set(),geometries=new Set();if(closedCalmMap)textures.add(closedCalmMap);if(closedHappyMap)textures.add(closedHappyMap);tree?.traverse(o=>{if(o.geometry)geometries.add(o.geometry);for(const m of [o.material].flat().filter(Boolean)){materials.add(m);for(const v of Object.values(m))if(v?.isTexture)textures.add(v)}});for(const v of [...textures,...materials,...geometries])v.dispose()}
  const maxAniso = softwareRenderer ? 1 : Math.min(4, renderer.capabilities.getMaxAnisotropy?.() || 1)
  new GLTFLoader().load(modelURL,gltf=>{
    if(dead){release(gltf.scene);return}
    model=gltf.scene;model.updateMatrixWorld(true);const names=new Map()
    model.traverse(o=>{
      const a=gltf.parser.associations.get(o),name=a?.nodes!==undefined?gltf.parser.json.nodes[a.nodes].name:o.name
      names.set(name,o);if(!o.isMesh)return;o.frustumCulled=false
      for(const m of [o.material].flat()){
        m.toneMapped=false
        for(const v of Object.values(m))if(v?.isTexture){v.anisotropy=maxAniso;v.needsUpdate=true}
        if(name?.startsWith('Hair V7')){m.transparent=true;m.alphaTest=.015;m.depthWrite=false;m.forceSinglePass=true}
        else if(name?.startsWith('Eye |')){
          // Keep the painted lash texture's soft edge. Alpha-to-coverage can
          // reduce face opacity on a transparent canvas; blending preserves it.
          m.transparent=true;m.alphaTest=.015;m.depthWrite=false;m.forceSinglePass=true
          // Paint eyes over opaque skin, then let the transparent fringe cover
          // them. Do not let transparent-object sorting flip this on head turns.
          o.renderOrder=-1
        }
        else if(name==='Sleep | cheek hand'){m.transparent=true;m.alphaTest=.01;m.depthWrite=false;m.depthTest=true;m.opacity=0;o.renderOrder=1;o.visible=false;sleepHand=o;sleepHandRestPos=o.position.clone()}
        else if(m.transparent){m.alphaTest=.28;m.depthWrite=true;m.transparent=false}
        m.needsUpdate=true
      }
      if(o.morphTargetInfluences?.length)o.morphTargetInfluences.fill(0)
      if(o.morphTargetDictionary?.Sleep_Shoulder_R!==undefined)sleepDressMeshes.push(o)
      if(name==='Body | continuous head neck shoulders')bodyMesh=o
      if(name?.startsWith('Mouth |'))mouths.push(o)
      if(name?.startsWith('Eye |')){
        if(o.material&&!Array.isArray(o.material)){
          if(!openEyeMap&&o.material.map)openEyeMap=o.material.map
          o.material=o.material.clone()
        }
        eyes.push(o);if(name.endsWith('L'))eyeL=o;else if(name.endsWith('R'))eyeR=o
      }
      if(name?.startsWith('Expression | brow'))brows.push(o)
      if(name?.startsWith('Teardrop earring'))earrings.push({o,q:o.quaternion.clone()})
    })
    const eyeTexExtras=gltf.parser.json.extras?.duetEyeTextures
    const loadEyeTex=(idx,assign)=>{
      if(typeof idx!=='number')return
      void gltf.parser.getDependency('texture',idx).then(tex=>{
        if(dead){tex?.dispose?.();return}
        if(tex){
          tex.colorSpace=openEyeMap?.colorSpace||THREE.SRGBColorSpace
          tex.flipY=openEyeMap?openEyeMap.flipY:false
          if(openEyeMap){tex.wrapS=openEyeMap.wrapS;tex.wrapT=openEyeMap.wrapT;tex.minFilter=openEyeMap.minFilter;tex.magFilter=openEyeMap.magFilter}
          tex.anisotropy=maxAniso;tex.needsUpdate=true;assign(tex)
        }
      }).catch(()=>{})
    }
    if(eyeTexExtras){loadEyeTex(eyeTexExtras.calm,t=>{closedCalmMap=t});loadEyeTex(eyeTexExtras.happy,t=>{closedHappyMap=t})}
    if(brows.length>=2){
      const sorted=brows.map(o=>({o,cx:new THREE.Box3().setFromObject(o).getCenter(new THREE.Vector3()).x})).sort((a,b)=>a.cx-b.cx)
      browR=sorted[0].o;browL=sorted[sorted.length-1].o
    }
    for(const name of ['RIG | 颈部转动支点','V1_NeckHead']){const o=names.get(name);if(o)rests.push({o,q:o.quaternion.clone(),parent:o.parent.getWorldQuaternion(new THREE.Quaternion())})}
    for(const col of ['L','C','R'])for(let i=0;i<4;i++){const o=names.get(`Flow ${col} ${i}`);if(o)hair.push({o,col,i,q:o.quaternion.clone()})}
    scene.add(model);onReady()
  },undefined,()=>{if(!dead)onError('3D 形象加载失败')})
  const stopLoop=()=>{if(frame){cancelAnimationFrame(frame);frame=0}}
  const startLoop=()=>{if(!dead&&!contextLost&&!document.hidden&&!frame){last=performance.now();frame=requestAnimationFrame(animate)}}
  const onVisibility=()=>{if(document.hidden)stopLoop();else startLoop()}
  const onLost=e=>{e.preventDefault();contextLost=true;stopLoop();onContextLost()}
  const onRestored=()=>{
    contextLost=false
    const info=readRendererInfo(renderer.getContext())
    softwareRenderer=info.software;rendererName=info.rendererName
    root.dataset.duetRendererMode=softwareRenderer?'software':'hardware'
    applyPixelRatio();resize();startLoop()
    onContextRestored({software:softwareRenderer,degradedFromHardware:startedWithHardware&&softwareRenderer,rendererName})
  }
  document.addEventListener('visibilitychange',onVisibility)
  renderer.domElement.addEventListener('webglcontextlost',onLost)
  renderer.domElement.addEventListener('webglcontextrestored',onRestored)
  const animate=now=>{
    frame=0
    if(dead||contextLost||document.hidden)return
    frame=requestAnimationFrame(animate)
    if(!model){last=now;return}
    if(Math.abs((devicePixelRatio||1)-rawDpr)>0.001)resize()
    const speaking=input.rms>.01||lips.envelope>.005
    sleepIndicator.update({...input,speaking})
    const t=(now-start)/1000
    const isSleeping=input.mode==='online'&&input.sleeping===true
    if(!wasSleeping&&isSleeping){sleepStartAt=t;lastSleepSpeakAt=-Infinity;wasSleepBroadcasting=false}
    if(wasSleeping&&!isSleeping){wakeBoostUntil=now+900;wasSleepBroadcasting=false}
    wasSleeping=isSleeping
    if(isSleeping&&speaking)lastSleepSpeakAt=now
    const sleepBroadcasting=isSleeping&&(speaking||now-lastSleepSpeakAt<1400)
    if(wasSleepBroadcasting&&!sleepBroadcasting&&isSleeping)sleepStartAt=t
    wasSleepBroadcasting=sleepBroadcasting
    if(sleepBroadcasting!==lastSleepBroadcastAttr){lastSleepBroadcastAttr=sleepBroadcasting;root.toggleAttribute('data-duet-sleep-broadcast',sleepBroadcasting)}
    const sleepTarget=(isSleeping&&!sleepBroadcasting)?1:0
    const sleepTransitioning=Math.abs(sleepBlend-sleepTarget)>.005
    const eyeSnapping=eyeStates.some(s=>s.cur!==s.target)
    const activeMotion=Boolean(motion.active)||hairActive||blinkActive||exprActive||sleepTransitioning
    const fps=softwareRenderer?(speaking?12:activeMotion?10:isSleeping?3:6):(eyeSnapping?60:speaking||activeMotion?30:isSleeping?6:12)
    if(now-last<1000/fps)return
    const dt=Math.min(.1,(now-last)/1000);last=now
    if(now-lastInput>500)input={...input,rms:0}
    const weights=lips.step(input.rms,input.viseme,dt,input.rms>0),p=idle.sample(t)
    const action=motion.sample(input,now),gesture=action.kind
    const pose=gesturePose(action)
    const targetExpr=gestureExpression(action)
    const sleepRate=sleepTarget<sleepBlend?5.5:4.0
    sleepBlend+=((sleepTarget-sleepBlend)*(1-Math.exp(-dt*sleepRate)))
    if(Math.abs(sleepBlend-sleepTarget)<.002)sleepBlend=sleepTarget
    const sb=sleepBlend*sleepBlend*(3-2*sleepBlend)
    const quietSleep=isSleeping&&!sleepBroadcasting
    const sleepCycle=quietSleep?(t-sleepStartAt)%36:0
    const sleepEyesClosed=quietSleep&&sb>.35&&sleepCycle<34.8?1:0
    blinkActive=p.blink>.001||eyeSnapping||(quietSleep&&sleepCycle>34.4&&sleepCycle<35.2)||(quietSleep&&sleepCycle>35.6)
    if(quietSleep){
      // Cozy cheek-prop sleep: peacefully closed ~97% of cycle with painted
      // closed lashes, briefly peeking ~1.2s every 36s before closing again.
      targetExpr.softer=Math.max(targetExpr.softer,.22)
      targetExpr.smile=Math.max(targetExpr.smile,.14)
      targetExpr.blinkL=Math.max(targetExpr.blinkL,sleepEyesClosed)
      targetExpr.blinkR=Math.max(targetExpr.blinkR,sleepEyesClosed)
    }else if(now<wakeBoostUntil&&!gesture){
      const w=(wakeBoostUntil-now)/900
      targetExpr.smile=Math.max(targetExpr.smile,.32*w)
      targetExpr.browUpL=Math.max(targetExpr.browUpL,.22*w)
      targetExpr.browUpR=Math.max(targetExpr.browUpR,.22*w)
    }else if((input.mode==='online'||input.mode==='cua')&&input.ready&&!speaking&&!gesture){
      targetExpr.smile=Math.max(targetExpr.smile,.14)
      targetExpr.browUpL=Math.max(targetExpr.browUpL,.10)
      targetExpr.browUpR=Math.max(targetExpr.browUpR,.10)
    }
    const damp=1-Math.exp(-dt*14)
    let maxExprDelta=0
    for(const k of EXPR_KEYS){
      const next=smoothExpr[k]+(targetExpr[k]-smoothExpr[k])*damp
      const diff=Math.abs(next-smoothExpr[k])
      if(diff>maxExprDelta)maxExprDelta=diff
      smoothExpr[k]=Math.abs(next)<.001&&targetExpr[k]===0?0:next
    }
    exprActive=maxExprDelta>.002
    if(gesture!==lastGesture){lastGesture=gesture;root.dataset.duetGesture=gesture}
    const seq=String(action.sequence)
    if(seq!==lastSequence){lastSequence=seq;root.dataset.duetGestureSequence=seq}
    const poseJson=gesture?JSON.stringify(pose):ZERO_POSE_JSON
    if(poseJson!==lastPoseJson){lastPoseJson=poseJson;root.dataset.duetGesturePose=poseJson}
    // Head gestures share one scheduler; do not layer a second independent
    // random head track over semantic gestures or bypass repetition cooldown.
    const ss=(a,b,x)=>{const u=Math.max(0,Math.min(1,(x-a)/(b-a)));return u*u*(3-2*u)}
    const hasSleepHand=Boolean(sleepHand&&sleepHandRestPos)
    const sleepNod=(hasSleepHand?(.055+.014*Math.sin(t*.65)):(.085+.022*Math.sin(t*.62)))*sb
    const sleepRoll=(hasSleepHand?(.170+.010*Math.sin(t*.55)):(.215+.018*Math.sin(t*.52)))*sb
    const sleepYaw=(hasSleepHand?-.04:-.055)*sb
    const headDamp=1-.65*sb
    const nod=pose.nod*headDamp+sleepNod,yaw=pose.yaw*headDamp+sleepYaw,roll=pose.roll*headDamp+sleepRoll
    headEuler.set(nod,yaw,-roll,'XYZ');headQuat.setFromEuler(headEuler)
    for(const r of rests)r.o.quaternion.copy(r.parent).invert().multiply(headQuat).multiply(r.parent).multiply(r.q)
    model.position.y=p.breath*.003+(hasSleepHand?0:-.012*sb)+smoothExpr.bob
    model.rotation.z=(hasSleepHand?-.024:-.028)*sb
    if(hasSleepHand){
      const shW=ss(0,.78,sb)
      if(bodyMesh)morph(bodyMesh,'Sleep_Arm_R_Tuck',shW)
      for(const dm of sleepDressMeshes)morph(dm,'Sleep_Shoulder_R',shW)
      if(sleepBlend>.02){
        const swing=1-sb,breathRot=.008*Math.sin(t*.65)*sb,sc=.95+.05*sb
        sleepHand.visible=true
        if(sleepHand.material)sleepHand.material.opacity=ss(.04,.28,sb)
        sleepHand.rotation.z=-.22*swing+breathRot
        sleepHand.position.x=sleepHandRestPos.x+.012*shW+.025*swing
        sleepHand.position.y=sleepHandRestPos.y+.024*shW-.12*swing+p.breath*.003*sb
        sleepHand.position.z=sleepHandRestPos.z+.032*shW
        sleepHand.scale.set(sc,sc,1)
      }else sleepHand.visible=false
    }else{
      if(bodyMesh)morph(bodyMesh,'Sleep_Arm_R_Tuck',.18*sb)
      for(const dm of sleepDressMeshes)morph(dm,'Sleep_Shoulder_R',.18*sb)
    }
    const idleGazeScale=quietSleep?0:.35
    const idleGazeR=Math.max(0,p.gaze*idleGazeScale),idleGazeL=Math.max(0,-p.gaze*idleGazeScale)
    const gRight=Math.min(1,smoothExpr.gazeRight+(gesture?0:idleGazeR))
    const gLeft=Math.min(1,smoothExpr.gazeLeft+(gesture?0:idleGazeL))
    const CLOSE_SNAP=.045,OPEN_SNAP=.040
    for(const o of eyes){
      const isR=o===eyeR,st=eyeStates[isR?1:0]
      const blinkVal=Math.max(p.blink,isR?smoothExpr.blinkR:smoothExpr.blinkL)
      const happyVal=isR?smoothExpr.eyeHappyR:smoothExpr.eyeHappyL
      const want=(happyVal>=.32&&closedHappyMap)?'happy':(blinkVal>=.35&&closedCalmMap)?'calm':'open'
      if(want!==st.target){st.target=want;st.timer=0}
      st.timer+=dt
      let mode=st.cur,snapBlink=0,snapHappy=0
      if(st.cur==='open'&&st.target!=='open'){
        if(st.timer<CLOSE_SNAP){mode='open';snapBlink=.56;snapHappy=st.target==='happy'?.28:0}
        else {st.cur=st.target;mode=st.cur}
      }else if(st.cur!=='open'&&st.target==='open'){
        if(st.timer<OPEN_SNAP){mode='open';snapBlink=.42}
        else {st.cur='open';mode='open'}
      }else if(st.cur!=='open'&&st.target!==st.cur){
        st.cur=st.target;mode=st.cur
      }
      const wantMap=mode==='happy'?closedHappyMap:mode==='calm'?closedCalmMap:openEyeMap
      if(o.material&&wantMap&&o.material.map!==wantMap){o.material.map=wantMap;o.material.needsUpdate=true}
      if(mode!=='open'){
        morph(o,'V1_Blink',0);morph(o,'Softer eye opening',0);morph(o,'Eye_Happy',0);morph(o,'Eye_Wide',0)
        morph(o,'Gaze slightly right',0);morph(o,'Eye_Gaze_Left',0);morph(o,'Eye_Gaze_Up',0);morph(o,'Eye_Gaze_Down',0)
      }else{
        morph(o,'V1_Blink',(closedCalmMap||closedHappyMap)?snapBlink:blinkVal)
        morph(o,'Softer eye opening',smoothExpr.softer)
        morph(o,'Eye_Happy',closedHappyMap?snapHappy:happyVal)
        morph(o,'Eye_Wide',smoothExpr.eyeWide)
        morph(o,'Gaze slightly right',gRight)
        morph(o,'Eye_Gaze_Left',gLeft)
        morph(o,'Eye_Gaze_Up',smoothExpr.gazeUp)
        morph(o,'Eye_Gaze_Down',smoothExpr.gazeDown)
      }
    }
    if(browL){morph(browL,'Brow_Up',smoothExpr.browUpL);morph(browL,'Brow_Down',smoothExpr.browDownL);morph(browL,'Brow_Worried',smoothExpr.browWorried);morph(browL,'Brow_Arch',smoothExpr.browArchL)}
    if(browR){morph(browR,'Brow_Up',smoothExpr.browUpR);morph(browR,'Brow_Down',smoothExpr.browDownR);morph(browR,'Brow_Worried',smoothExpr.browWorried);morph(browR,'Brow_Arch',smoothExpr.browArchR)}
    const speechQuiet=1-lips.envelope*.85
    for(const o of mouths){
      for(const k of ['A','I','U','E','O'])morph(o,k,weights[k])
      morph(o,'Open',0)
      const baseSmile=p.smile*(1-lips.envelope*.8)
      morph(o,'Smile',Math.max(baseSmile,smoothExpr.smile*speechQuiet))
      morph(o,'Mouth_Happy_Open',smoothExpr.mouthHappyOpen*speechQuiet)
      morph(o,'Mouth_Surprised_O',smoothExpr.mouthSurprisedO*speechQuiet)
      morph(o,'Mouth_Pout',smoothExpr.pout*speechQuiet)
    }
    const earAngle=earSpring.step(roll*.85+yaw*.45,dt)
    if(earrings.length){
      earEuler.set(0,0,THREE.MathUtils.clamp(earAngle,-.18,.18))
      earQuat.setFromEuler(earEuler)
      for(const er of earrings)er.o.quaternion.copy(er.q).multiply(earQuat)
    }
    let maxHair=Math.abs(earSpring.v)*.2
    const values={}
    for(const col of ['L','C','R']){let prevN=nod,prevR=roll,prevY=yaw;values[col]=springs[col].map(s=>{const vn=s.n.step(nod,dt),vr=s.r.step(roll,dt),vy=s.y.step(yaw,dt);const dn=vn-prevN,dr=vr-prevR,dy=vy-prevY;prevN=vn;prevR=vr;prevY=vy;const m=Math.max(Math.abs(dn),Math.abs(dr),Math.abs(dy),Math.abs(s.n.v),Math.abs(s.r.v),Math.abs(s.y.v));if(m>maxHair)maxHair=m;return{n:dn,r:dr,y:dy}})}
    hairActive=maxHair>.0005
    for(const h of hair){const d=values[h.col][h.i];hairEuler.set(THREE.MathUtils.clamp(d.n,-.045,.045)*.45,THREE.MathUtils.clamp(d.y,-.06,.06)*.3,THREE.MathUtils.clamp(d.r,-.045,.045)*.75);hairQuat.setFromEuler(hairEuler);h.o.quaternion.copy(h.q).multiply(hairQuat)}
    renderer.render(scene,camera)
  }
  if(!document.hidden)frame=requestAnimationFrame(animate)
  const hitCanvas=document.createElement('canvas');hitCanvas.width=48;hitCanvas.height=64
  const hitContext=hitCanvas.getContext('2d',{willReadFrequently:true})
  return {
    rendererInfo:{get software(){return softwareRenderer},get rendererName(){return rendererName}},
    update(value){input=value;lastInput=performance.now();sleepIndicator.update({...value,speaking:(Number(value?.rms)||0)>.01||lips.envelope>.005})},
    hitMask(){
      if(contextLost||!model)return lastHitMask||new Array(48*64).fill(0)
      // Redraw immediately: preserveDrawingBuffer is intentionally disabled.
      renderer.render(scene,camera);hitContext.clearRect(0,0,48,64);hitContext.drawImage(renderer.domElement,0,0,48,64)
      const rgba=hitContext.getImageData(0,0,48,64).data
      lastHitMask=Array.from({length:48*64},(_,i)=>rgba[i*4+3]>24?1:0)
      return lastHitMask
    },
    resize,
    dispose(){dead=true;stopLoop();sleepIndicator.dispose();root.removeAttribute('data-duet-sleep-broadcast');dprMedia?.removeEventListener?.('change',onDprChange);dprMedia=null;window.removeEventListener('resize',resize);document.removeEventListener('visibilitychange',onVisibility);renderer.domElement.removeEventListener('webglcontextlost',onLost);renderer.domElement.removeEventListener('webglcontextrestored',onRestored);observer.disconnect();release(model);renderer.dispose();renderer.forceContextLoss();renderer.domElement.remove()},
  }
}
