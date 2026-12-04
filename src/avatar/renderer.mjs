import * as THREE from 'three'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { IdleDirector, Spring } from './idle.mjs'
import { LipSyncFilter } from './lipsync.mjs'
import { MotionDirector, gesturePose } from './motion.mjs'

const SOFTWARE_RENDERER_RE = /SwiftShader|Microsoft Basic Render Driver|WARP|llvmpipe|softpipe|Software Rasterizer|Apple Software/i
const ZERO_POSE_JSON = '{"nod":0,"yaw":0,"roll":0}'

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
  const applyPixelRatio = () => renderer.setPixelRatio(softwareRenderer ? 1 : Math.min(1.5, devicePixelRatio || 1))
  applyPixelRatio(); renderer.setClearColor(0,0)
  renderer.outputColorSpace=THREE.SRGBColorSpace;renderer.toneMapping=THREE.AgXToneMapping
  renderer.domElement.style.cssText='display:block;width:100%;height:100%';root.append(renderer.domElement)
  root.dataset.duetRendererMode = softwareRenderer ? 'software' : 'hardware'
  root.dataset.duetMotionPolicy = 'independent'
  const scene=new THREE.Scene(),camera=new THREE.OrthographicCamera(-1.28,1.28,1.28,-1.28,.1,100)
  camera.position.set(1,5.85,18);camera.lookAt(0,5.39,-.02)
  const resize=()=>{const w=Math.max(1,root.clientWidth),h=Math.max(1,root.clientHeight),a=w/h,v=Math.max(2.56,2.35/a);renderer.setSize(w,h,false);Object.assign(camera,{left:-v*a/2,right:v*a/2,top:v/2,bottom:-v/2});camera.updateProjectionMatrix()}
  const observer=new ResizeObserver(resize);observer.observe(root);resize()
  const idle=new IdleDirector(),lips=new LipSyncFilter(),mouths=[],eyes=[],hair=[],rests=[]
  const springs=Object.fromEntries(['L','C','R'].map(c=>[c,[9,5.5,3.4,2.3].map(w=>({n:new Spring(w,.66),r:new Spring(w,.62),y:new Spring(w,.67)}))]))
  let model,dead=false,contextLost=false,frame=0,last=performance.now(),start=last,lastInput=0
  let hairActive=false,blinkActive=false,lastGesture=null,lastSequence=null,lastPoseJson=null,lastHitMask=null
  let input={rms:0,viseme:'A',text:'',utterance:''}
  const motion=new MotionDirector()
  const headQuat=new THREE.Quaternion(),headEuler=new THREE.Euler(0,0,0,'XYZ')
  const hairQuat=new THREE.Quaternion(),hairEuler=new THREE.Euler()
  const morph=(o,key,value)=>{const i=o.morphTargetDictionary?.[key];if(i!==undefined)o.morphTargetInfluences[i]=value}
  const release=tree=>{const textures=new Set(),materials=new Set(),geometries=new Set();tree?.traverse(o=>{if(o.geometry)geometries.add(o.geometry);for(const m of [o.material].flat().filter(Boolean)){materials.add(m);for(const v of Object.values(m))if(v?.isTexture)textures.add(v)}});for(const v of [...textures,...materials,...geometries])v.dispose()}
  new GLTFLoader().load(modelURL,gltf=>{
    if(dead){release(gltf.scene);return}
    model=gltf.scene;model.updateMatrixWorld(true);const names=new Map()
    model.traverse(o=>{
      const a=gltf.parser.associations.get(o),name=a?.nodes!==undefined?gltf.parser.json.nodes[a.nodes].name:o.name
      names.set(name,o);if(!o.isMesh)return;o.frustumCulled=false
      for(const m of [o.material].flat()){
        m.toneMapped=false
        if(name?.startsWith('Hair V7')){m.transparent=true;m.alphaTest=.015;m.depthWrite=false;m.forceSinglePass=true}
        else if(name?.startsWith('Eye |')){
          // Keep the painted lash texture's soft edge. Alpha-to-coverage can
          // reduce face opacity on a transparent canvas; blending preserves it.
          m.transparent=true;m.alphaTest=.015;m.depthWrite=false;m.forceSinglePass=true
          // Paint eyes over opaque skin, then let the transparent fringe cover
          // them. Do not let transparent-object sorting flip this on head turns.
          o.renderOrder=-1
        }
        else if(m.transparent){m.alphaTest=.28;m.depthWrite=true;m.transparent=false}
        m.needsUpdate=true
      }
      if(name?.startsWith('Mouth |'))mouths.push(o)
      if(name?.startsWith('Eye |'))eyes.push(o)
    })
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
    const speaking=input.rms>.01||lips.envelope>.005
    const activeMotion=Boolean(motion.active)||hairActive||blinkActive
    const fps=softwareRenderer?(speaking?12:activeMotion?10:input.sleeping?3:6):(speaking?30:activeMotion?24:input.sleeping?6:12)
    if(now-last<1000/fps)return
    const dt=Math.min(.1,(now-last)/1000);last=now
    if(now-lastInput>500)input={...input,rms:0}
    const weights=lips.step(input.rms,input.viseme,dt,input.rms>0),t=(now-start)/1000,p=idle.sample(t)
    blinkActive=p.blink>.001
    const action=motion.sample(input,now),gesture=action.kind,e=action.envelope
    const pose=gesturePose(action)
    if(gesture!==lastGesture){lastGesture=gesture;root.dataset.duetGesture=gesture}
    const seq=String(action.sequence)
    if(seq!==lastSequence){lastSequence=seq;root.dataset.duetGestureSequence=seq}
    const poseJson=gesture?JSON.stringify(pose):ZERO_POSE_JSON
    if(poseJson!==lastPoseJson){lastPoseJson=poseJson;root.dataset.duetGesturePose=poseJson}
    // Head gestures share one scheduler; do not layer a second independent
    // random head track over semantic gestures or bypass repetition cooldown.
    const nod=pose.nod,yaw=pose.yaw,roll=pose.roll
    headEuler.set(nod,yaw,-roll,'XYZ');headQuat.setFromEuler(headEuler)
    for(const r of rests)r.o.quaternion.copy(r.parent).invert().multiply(headQuat).multiply(r.parent).multiply(r.q)
    model.position.y=p.breath*.003
    for(const o of eyes){morph(o,'V1_Blink',p.blink);morph(o,'Gaze slightly right',p.gaze)}
    for(const o of mouths){for(const k of ['A','I','U','E','O'])morph(o,k,weights[k]);morph(o,'Open',0);const smile=p.smile*(1-lips.envelope*.8);morph(o,'Smile',gesture==='laugh'?smile+(.65-smile)*e:smile)}
    let maxHair=0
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
    update(value){input=value;lastInput=performance.now()},
    hitMask(){
      if(contextLost||!model)return lastHitMask||new Array(48*64).fill(0)
      // Redraw immediately: preserveDrawingBuffer is intentionally disabled.
      renderer.render(scene,camera);hitContext.clearRect(0,0,48,64);hitContext.drawImage(renderer.domElement,0,0,48,64)
      const rgba=hitContext.getImageData(0,0,48,64).data
      lastHitMask=Array.from({length:48*64},(_,i)=>rgba[i*4+3]>24?1:0)
      return lastHitMask
    },
    dispose(){dead=true;stopLoop();document.removeEventListener('visibilitychange',onVisibility);renderer.domElement.removeEventListener('webglcontextlost',onLost);renderer.domElement.removeEventListener('webglcontextrestored',onRestored);observer.disconnect();release(model);renderer.dispose();renderer.forceContextLoss();renderer.domElement.remove()},
  }
}
