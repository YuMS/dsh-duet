import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { deflateSync, inflateSync } from 'node:zlib'
import { optimizeAvatarGlb, downscalePngRgba, detectGrid, subsampleGrid } from '../../scripts/lib/optimize-avatar-glb.mjs'
import { IdleDirector } from '../../src/avatar/idle.mjs'

const sha = buf => createHash('sha256').update(buf).digest('hex')

function parseGlbJson(buf) {
  assert.equal(buf.toString('ascii', 0, 4), 'glTF')
  assert.equal(buf.readUInt32LE(4), 2)
  assert.equal(buf.readUInt32LE(8), buf.length)
  const jsonLen = buf.readUInt32LE(12)
  assert.equal(buf.readUInt32LE(16), 0x4e4f534a)
  return JSON.parse(buf.subarray(20, 20 + jsonLen).toString('utf8'))
}

function makeTestPng(width, height, pixelFn) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  const crcTable = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    crcTable[n] = c >>> 0
  }
  const chunk = (type, data) => {
    const head = Buffer.alloc(8)
    head.writeUInt32BE(data.length, 0); head.write(type, 4, 4, 'ascii')
    const body = Buffer.concat([head.subarray(4), data])
    let c = 0xffffffff
    for (let i = 0; i < body.length; i++) c = crcTable[(c ^ body[i]) & 0xff] ^ (c >>> 8)
    const crc = Buffer.alloc(4); crc.writeUInt32BE((c ^ 0xffffffff) >>> 0, 0)
    return Buffer.concat([head, data, crc])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8; ihdr[9] = 6
  const raw = Buffer.alloc(height * (width * 4 + 1))
  for (let y = 0; y < height; y++) {
    const row = y * (width * 4 + 1)
    raw[row] = 0
    for (let x = 0; x < width; x++) {
      const [r, g, b, a] = pixelFn(x, y)
      const o = row + 1 + x * 4
      raw[o] = r; raw[o + 1] = g; raw[o + 2] = b; raw[o + 3] = a
    }
  }
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))])
}

function makeSyntheticGlb() {
  const posA = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0])
  const normA = new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1])
  const colA = new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1])
  const idxA = new Uint16Array([0, 1, 2])
  const binParts = [Buffer.from(posA.buffer), Buffer.from(normA.buffer), Buffer.from(colA.buffer), Buffer.from(idxA.buffer)]
  const offsets = []
  let off = 0
  for (const p of binParts) {
    const pad = (4 - (off % 4)) % 4
    if (pad) { off += pad }
    offsets.push({ byteOffset: off, byteLength: p.length })
    off += p.length
  }
  const bin = Buffer.alloc(Math.ceil(off / 4) * 4)
  binParts.forEach((p, i) => p.copy(bin, offsets[i].byteOffset))
  const gltf = {
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [
      { name: 'Root', children: [1, 2] },
      { name: 'MeshA', mesh: 0, translation: [1, 2, 3] },
      { name: 'MeshB', mesh: 0, scale: [-1, 1, 1] },
      { name: 'UnreachableMesh', mesh: 0 },
    ],
    meshes: [{
      name: 'Tri',
      primitives: [{
        attributes: { POSITION: 0, NORMAL: 1, COLOR_0: 2 },
        indices: 3,
        material: 0,
      }],
    }],
    materials: [{ name: 'Unlit', extensions: { KHR_materials_unlit: {} } }],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] },
      { bufferView: 1, componentType: 5126, count: 3, type: 'VEC3' },
      { bufferView: 2, componentType: 5126, count: 3, type: 'VEC3' },
      { bufferView: 3, componentType: 5123, count: 3, type: 'SCALAR' },
    ],
    bufferViews: offsets.map(o => ({ buffer: 0, ...o })),
    buffers: [{ byteLength: bin.length }],
    animations: [{ name: 'Unused', channels: [], samplers: [] }],
  }
  let json = Buffer.from(JSON.stringify(gltf))
  const jpad = (4 - (json.length % 4)) % 4
  if (jpad) json = Buffer.concat([json, Buffer.alloc(jpad, 0x20)])
  const header = Buffer.alloc(12)
  header.write('glTF'); header.writeUInt32LE(2, 4); header.writeUInt32LE(28 + json.length + bin.length, 8)
  const jh = Buffer.alloc(8); jh.writeUInt32LE(json.length, 0); jh.writeUInt32LE(0x4e4f534a, 4)
  const bh = Buffer.alloc(8); bh.writeUInt32LE(bin.length, 0); bh.writeUInt32LE(0x004e4942, 4)
  return Buffer.concat([header, jh, json, bh, bin])
}

test('downscalePngRgba downscales 8-bit RGBA PNG with premultiplied alpha', () => {
  // Top-left 2x2 block: one opaque red pixel, three fully transparent black pixels.
  // Premultiplied box average must produce pure red [255, 0, 0] with alpha 64 (no dark halo).
  const src = makeTestPng(4, 4, (x, y) => (x === 0 && y === 0 ? [255, 0, 0, 255] : [0, 0, 0, 0]))
  const out = downscalePngRgba(src, 2)
  assert.equal(out.readUInt32BE(16), 2)
  assert.equal(out.readUInt32BE(20), 2)
  // Extract IDAT and inspect top-left pixel
  let off = 8, idat = []
  while (off + 12 <= out.length) {
    const len = out.readUInt32BE(off), type = out.toString('ascii', off + 4, off + 8)
    if (type === 'IDAT') idat.push(out.subarray(off + 8, off + 8 + len))
    off += 12 + len
  }
  const raw = inflateSync(Buffer.concat(idat))
  // Filter byte is 1 (Sub), first pixel has left = 0 so raw bytes are the exact RGBA values
  assert.equal(raw[0], 1)
  assert.deepEqual([raw[1], raw[2], raw[3], raw[4]], [255, 0, 0, 64])
})

test('optimizeAvatarGlb prunes unreachable nodes, animations, normals and bakes transforms with winding flip', () => {
  const { glb, stats } = optimizeAvatarGlb(makeSyntheticGlb())
  const meta = parseGlbJson(glb)
  assert.equal(meta.animations, undefined)
  assert.equal(meta.nodes.some(n => n.name === 'UnreachableMesh'), false)
  assert.equal(meta.meshes.length, 1, 'compatible sibling meshes should merge into one')
  assert.equal(stats.outputTris, 2)
  const prim = meta.meshes[0].primitives[0]
  assert.equal(prim.attributes.NORMAL, undefined, 'unlit mesh should strip NORMAL')
  assert.equal(meta.accessors[prim.attributes.COLOR_0].componentType, 5123)
  assert.equal(meta.accessors[prim.attributes.COLOR_0].normalized, true)
  // Check second triangle (negative scale on X) had winding flipped from (3,4,5) -> (3,5,4)
  const jsonLen = glb.readUInt32LE(12)
  const binOff = 20 + jsonLen + 8
  const idxBv = meta.bufferViews[meta.accessors[prim.indices].bufferView]
  const indices = new Uint16Array(glb.buffer, glb.byteOffset + binOff + (idxBv.byteOffset || 0), 6)
  assert.deepEqual([...indices], [0, 1, 2, 3, 5, 4])
})

test('IdleDirector prunes expired poses and blinks over long sessions', () => {
  const idle = new IdleDirector(42)
  for (let t = 0; t <= 10000; t += 100) idle.sample(t)
  assert.ok(idle.poses.length < 200, `poses grew unbounded: ${idle.poses.length}`)
  assert.ok(idle.blinks.length < 200, `blinks grew unbounded: ${idle.blinks.length}`)
})

test('detectGrid and subsampleGrid preserve exact boundary corners while reducing triangles', () => {
  const H = 5, W = 5
  const pos = new Float32Array(H * W * 3)
  for (let r = 0; r < H; r++) for (let c = 0; c < W; c++) {
    const i = (r * W + c) * 3
    pos[i] = c; pos[i + 1] = r; pos[i + 2] = 0
  }
  const indices = new Uint32Array(2 * (H - 1) * (W - 1) * 3)
  let wi = 0
  for (let r = 0; r < H - 1; r++) for (let c = 0; c < W - 1; c++) {
    const a = r * W + c, b = a + 1, d = a + W, e = d + 1
    indices[wi++] = a; indices[wi++] = b; indices[wi++] = e
    indices[wi++] = a; indices[wi++] = e; indices[wi++] = d
  }
  const grid = detectGrid(indices, H * W)
  assert.deepEqual(grid, { pat: 'B', H: 5, W: 5 })
  const sub = subsampleGrid({ pos, indices }, grid, 2, 2)
  assert.equal(sub.indices.length / 3, 8, '5x5 subsampled by 2x2 becomes 3x3 = 8 tris')
  assert.deepEqual([...sub.pos.subarray(0, 3)], [0, 0, 0])
  assert.deepEqual([...sub.pos.subarray(sub.pos.length - 3)], [4, 4, 0])
})

test('optimizeAvatarGlb optimizes real cached character.glb deterministically within budgets', { skip: !existsSync('.cache/avatar-assets/duet-avatar-v2/character.glb') }, () => {
  const raw = readFileSync('.cache/avatar-assets/duet-avatar-v2/character.glb')
  const first = optimizeAvatarGlb(raw)
  const second = optimizeAvatarGlb(raw)
  assert.equal(sha(first.glb), sha(second.glb), 'optimizer output must be deterministic')
  assert.ok(first.stats.outputBytes < 5.5 * 1024 * 1024, `GLB too large: ${first.stats.outputBytes}`)
  assert.ok(first.stats.outputTris < 140000, `too many tris: ${first.stats.outputTris}`)
  assert.ok(first.stats.outputMeshes <= 18, `too many draw calls: ${first.stats.outputMeshes}`)
  const meta = parseGlbJson(first.glb)
  assert.equal(meta.animations, undefined)
  const nodeNames = new Set(meta.nodes.map(n => n.name))
  for (const required of ['V1_NeckHead', 'RIG | 颈部转动支点', 'Flow L 0', 'Flow C 0', 'Flow R 0', 'Expression | brow 1', 'Expression | brow -1', 'Teardrop earring', 'Teardrop earring.001']) {
    assert.ok(nodeNames.has(required), `missing rig/expression node: ${required}`)
  }
  const eyes = meta.nodes.filter(n => n.name?.startsWith('Eye |'))
  assert.equal(eyes.length, 2, 'must preserve 2 separate eye meshes')
  for (const eye of eyes) {
    assert.deepEqual(meta.meshes[eye.mesh].extras?.targetNames, ['Gaze slightly right', 'Softer eye opening', 'V1_Blink', 'Eye_Happy', 'Eye_Wide', 'Eye_Gaze_Left', 'Eye_Gaze_Up', 'Eye_Gaze_Down'])
  }
  assert.equal(typeof meta.extras?.duetEyeTextures?.calm, 'number', 'must embed closed calm eye texture')
  assert.equal(typeof meta.extras?.duetEyeTextures?.happy, 'number', 'must embed closed happy eye texture')
  assert.equal(meta.images[meta.textures[meta.extras.duetEyeTextures.calm].source].mimeType, 'image/png')
  assert.equal(meta.images[meta.textures[meta.extras.duetEyeTextures.happy].source].mimeType, 'image/png')
  assert.ok(nodeNames.has('Sleep | cheek hand'), 'must embed Sleep | cheek hand node')
  assert.ok(!nodeNames.has('Sleep | right arm'), 'must not embed 3D Sleep | right arm mesh')
  assert.ok(!nodeNames.has('Arm_R_Upper'), 'must not embed 3D right arm skeleton')
  const body = meta.nodes.find(n => n.name === 'Body | continuous head neck shoulders')
  assert.ok(meta.meshes[body.mesh].extras?.targetNames?.includes('Sleep_Arm_R_Tuck'), 'Body must include Sleep_Arm_R_Tuck')
  const brows = meta.nodes.filter(n => n.name?.startsWith('Expression | brow'))
  assert.equal(brows.length, 2, 'must preserve 2 separate brow meshes')
  for (const brow of brows) {
    assert.deepEqual(meta.meshes[brow.mesh].extras?.targetNames, ['Brow_Up', 'Brow_Down', 'Brow_Worried', 'Brow_Arch'])
  }
  const fringe = meta.nodes.find(n => n.name?.startsWith('Hair V7'))
  assert.ok(fringe, 'must preserve Hair V7 fringe')
  assert.equal(meta.meshes[fringe.mesh].primitives[0].targets, undefined, 'unused fringe morphs should be stripped')
  const mouths = meta.nodes.filter(n => n.name?.startsWith('Mouth |'))
  assert.ok(mouths.length >= 1)
  for (const m of mouths) {
    assert.deepEqual(meta.meshes[m.mesh].extras?.targetNames, ['Open', 'Smile', 'A', 'I', 'U', 'E', 'O', 'Mouth_Happy_Open', 'Mouth_Surprised_O', 'Mouth_Pout'])
  }
  for (const m of meta.meshes) {
    for (const p of m.primitives) {
      assert.equal(p.attributes.NORMAL, undefined, `unlit mesh ${m.name} should not keep NORMAL`)
    }
  }
})
