import { existsSync, readFileSync } from 'node:fs'
import { deflateSync, inflateSync } from 'node:zlib'

const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const CRC_TABLE = new Uint32Array(256)
for (let n = 0; n < 256; n++) {
  let c = n
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
  CRC_TABLE[n] = c >>> 0
}
function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}
function pngChunk(type, data) {
  const head = Buffer.alloc(8)
  head.writeUInt32BE(data.length, 0)
  head.write(type, 4, 4, 'ascii')
  const body = Buffer.concat([head.subarray(4), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body), 0)
  return Buffer.concat([head, data, crc])
}
function paeth(a, b, c) {
  const p = a + b - c
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c)
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c
}

/**
 * Downscale an 8-bit RGBA non-interlaced PNG by powers of 2 until
 * max(width, height) <= maxDim using premultiplied-alpha 2x2 box filtering.
 * Returns the original Buffer untouched for unsupported PNG formats or sizes.
 */
export function downscalePngRgba(pngBytes, maxDim) {
  const buf = Buffer.isBuffer(pngBytes) ? pngBytes : Buffer.from(pngBytes)
  if (buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIG)) return buf
  let offset = 8, width = 0, height = 0, bitDepth = 0, colorType = 0, interlace = 0
  const idatParts = []
  while (offset + 12 <= buf.length) {
    const len = buf.readUInt32BE(offset)
    const type = buf.toString('ascii', offset + 4, offset + 8)
    const start = offset + 8, end = start + len
    if (end + 4 > buf.length) return buf
    if (type === 'IHDR') {
      if (len < 13) return buf
      width = buf.readUInt32BE(start)
      height = buf.readUInt32BE(start + 4)
      bitDepth = buf[start + 8]
      colorType = buf[start + 9]
      const compression = buf[start + 10], filter = buf[start + 11]
      interlace = buf[start + 12]
      if (bitDepth !== 8 || colorType !== 6 || compression !== 0 || filter !== 0 || interlace !== 0) return buf
    } else if (type === 'IDAT') {
      idatParts.push(buf.subarray(start, end))
    } else if (type === 'IEND') {
      break
    }
    offset = end + 4
  }
  if (!width || !height || Math.max(width, height) <= maxDim || !idatParts.length) return buf
  const inflated = inflateSync(Buffer.concat(idatParts))
  const stride = width * 4
  if (inflated.length < height * (stride + 1)) return buf
  let pixels = new Uint8Array(width * height * 4)
  for (let y = 0; y < height; y++) {
    const filter = inflated[y * (stride + 1)]
    const src = y * (stride + 1) + 1
    const dst = y * stride
    for (let x = 0; x < stride; x++) {
      const raw = inflated[src + x]
      const a = x >= 4 ? pixels[dst + x - 4] : 0
      const b = y > 0 ? pixels[dst - stride + x] : 0
      const c = (x >= 4 && y > 0) ? pixels[dst - stride + x - 4] : 0
      let val = raw
      if (filter === 1) val = (raw + a) & 0xff
      else if (filter === 2) val = (raw + b) & 0xff
      else if (filter === 3) val = (raw + ((a + b) >> 1)) & 0xff
      else if (filter === 4) val = (raw + paeth(a, b, c)) & 0xff
      pixels[dst + x] = val
    }
  }
  let w = width, h = height
  while (Math.max(w, h) > maxDim && w >= 2 && h >= 2) {
    const nw = Math.max(1, w >> 1), nh = Math.max(1, h >> 1)
    const next = new Uint8Array(nw * nh * 4)
    for (let y = 0; y < nh; y++) {
      const sy0 = y * 2, sy1 = Math.min(h - 1, sy0 + 1)
      for (let x = 0; x < nw; x++) {
        const sx0 = x * 2, sx1 = Math.min(w - 1, sx0 + 1)
        const i00 = (sy0 * w + sx0) * 4, i10 = (sy0 * w + sx1) * 4
        const i01 = (sy1 * w + sx0) * 4, i11 = (sy1 * w + sx1) * 4
        const a00 = pixels[i00 + 3], a10 = pixels[i10 + 3], a01 = pixels[i01 + 3], a11 = pixels[i11 + 3]
        const sumA = a00 + a10 + a01 + a11
        const out = (y * nw + x) * 4
        if (sumA > 0) {
          next[out] = Math.round((pixels[i00] * a00 + pixels[i10] * a10 + pixels[i01] * a01 + pixels[i11] * a11) / sumA)
          next[out + 1] = Math.round((pixels[i00 + 1] * a00 + pixels[i10 + 1] * a10 + pixels[i01 + 1] * a01 + pixels[i11 + 1] * a11) / sumA)
          next[out + 2] = Math.round((pixels[i00 + 2] * a00 + pixels[i10 + 2] * a10 + pixels[i01 + 2] * a01 + pixels[i11 + 2] * a11) / sumA)
          next[out + 3] = Math.round(sumA / 4)
        }
      }
    }
    pixels = next; w = nw; h = nh
  }
  const outStride = w * 4
  const filtered = Buffer.alloc(h * (outStride + 1))
  for (let y = 0; y < h; y++) {
    const rowOff = y * (outStride + 1)
    filtered[rowOff] = 1 // Sub filter
    const srcOff = y * outStride
    for (let x = 0; x < outStride; x++) {
      const left = x >= 4 ? pixels[srcOff + x - 4] : 0
      filtered[rowOff + 1 + x] = (pixels[srcOff + x] - left) & 0xff
    }
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0)
  ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0
  const compressed = deflateSync(filtered, { level: 6 })
  return Buffer.concat([PNG_SIG, pngChunk('IHDR', ihdr), pngChunk('IDAT', compressed), pngChunk('IEND', Buffer.alloc(0))])
}

const COMP_COUNT = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 }
const TYPED_ARRAY = {
  5120: Int8Array, 5121: Uint8Array, 5122: Int16Array,
  5123: Uint16Array, 5125: Uint32Array, 5126: Float32Array,
}
const NORM_DIV = { 5120: 127, 5121: 255, 5122: 32767, 5123: 65535 }

function parseGlb(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer)
  if (buf.length < 20 || buf.toString('ascii', 0, 4) !== 'glTF' || buf.readUInt32LE(4) !== 2) {
    throw Error('Invalid GLB header')
  }
  const jsonLen = buf.readUInt32LE(12)
  if (buf.readUInt32LE(16) !== 0x4e4f534a || 20 + jsonLen > buf.length) throw Error('Invalid GLB JSON chunk')
  const gltf = JSON.parse(buf.subarray(20, 20 + jsonLen).toString('utf8'))
  let bin = Buffer.alloc(0)
  const binHeader = 20 + jsonLen
  if (binHeader + 8 <= buf.length && buf.readUInt32LE(binHeader + 4) === 0x004e4942) {
    const binLen = buf.readUInt32LE(binHeader)
    bin = buf.subarray(binHeader + 8, binHeader + 8 + binLen)
  }
  return { gltf, bin }
}

function readAccessorRaw(gltf, bin, index) {
  const acc = gltf.accessors[index]
  const bv = gltf.bufferViews[acc.bufferView]
  const comps = COMP_COUNT[acc.type]
  const Typed = TYPED_ARRAY[acc.componentType]
  const bpe = Typed.BYTES_PER_ELEMENT
  const offset = (bv.byteOffset || 0) + (acc.byteOffset || 0)
  const stride = bv.byteStride || 0
  if (!stride || stride === comps * bpe) {
    const slice = bin.subarray(offset, offset + acc.count * comps * bpe)
    const copy = Buffer.from(slice)
    return { data: new Typed(copy.buffer, copy.byteOffset, acc.count * comps), acc, comps }
  }
  const out = new Typed(acc.count * comps)
  for (let i = 0; i < acc.count; i++) {
    const rowOff = offset + i * stride
    const copy = Buffer.from(bin.subarray(rowOff, rowOff + comps * bpe))
    out.set(new Typed(copy.buffer, copy.byteOffset, comps), i * comps)
  }
  return { data: out, acc, comps }
}

function readAccessorFloat(gltf, bin, index) {
  const { data, acc } = readAccessorRaw(gltf, bin, index)
  if (acc.componentType === 5126) return data
  const out = new Float32Array(data.length)
  const div = acc.normalized ? (NORM_DIV[acc.componentType] || 1) : 1
  for (let i = 0; i < data.length; i++) out[i] = Math.max(acc.normalized && acc.componentType === 5120 || acc.componentType === 5122 ? -1 : 0, data[i] / div)
  return out
}

function nodeMatrix(node) {
  if (node.matrix) return Float64Array.from(node.matrix)
  const t = node.translation || [0, 0, 0]
  const r = node.rotation || [0, 0, 0, 1]
  const s = node.scale || [1, 1, 1]
  const [x, y, z, w] = r
  const x2 = x + x, y2 = y + y, z2 = z + z
  const xx = x * x2, xy = x * y2, xz = x * z2
  const yy = y * y2, yz = y * z2, zz = z * z2
  const wx = w * x2, wy = w * y2, wz = w * z2
  const [sx, sy, sz] = s
  const m = new Float64Array(16)
  m[0] = (1 - (yy + zz)) * sx; m[1] = (xy + wz) * sx; m[2] = (xz - wy) * sx; m[3] = 0
  m[4] = (xy - wz) * sy; m[5] = (1 - (xx + zz)) * sy; m[6] = (yz + wx) * sy; m[7] = 0
  m[8] = (xz + wy) * sz; m[9] = (yz - wx) * sz; m[10] = (1 - (xx + yy)) * sz; m[11] = 0
  m[12] = t[0]; m[13] = t[1]; m[14] = t[2]; m[15] = 1
  return m
}

function hasNonIdentityTransform(node) {
  if (node.matrix) return true
  if (node.translation && node.translation.some(v => Math.abs(v) > 1e-7)) return true
  if (node.rotation && (Math.abs(node.rotation[0]) > 1e-7 || Math.abs(node.rotation[1]) > 1e-7 || Math.abs(node.rotation[2]) > 1e-7 || Math.abs(node.rotation[3] - 1) > 1e-7)) return true
  if (node.scale && node.scale.some(v => Math.abs(v - 1) > 1e-7)) return true
  return false
}

function det3(m) {
  return m[0] * (m[5] * m[10] - m[6] * m[9]) - m[4] * (m[1] * m[10] - m[2] * m[9]) + m[8] * (m[1] * m[6] - m[2] * m[5])
}

function targetTrianglesFor(name, triCount) {
  if (name === 'Body | continuous head neck shoulders') return Math.min(triCount, 16000)
  if (name === 'Mouth | perioral skin') return Math.min(triCount, 4500)
  if (name?.startsWith('Hair V5 | fine cheek frame')) return Math.min(triCount, 3000)
  return triCount
}

function gridStepsFor(name, triCount) {
  if (name === 'Long hair | continuous swept lengths') return [3, 3]
  if (name?.startsWith('Hair V7')) return [4, 4]
  if (name?.startsWith('Eye |')) return [2, 2]
  if (name?.startsWith('Hair | swept temple')) return [3, 2]
  if (name?.startsWith('Temple curl')) return [3, 2]
  if (triCount <= 1000) return [1, 1]
  return [2, 2]
}

/** Detect an exact row-major quad grid (Pattern A or B) so it can be subsampled losslessly. */
export function detectGrid(indices, nVerts) {
  const nt = indices.length / 3
  if (nt % 2 !== 0 || nt < 8) return null
  for (const pat of ['A', 'B']) {
    const W = pat === 'A' ? indices[1] : indices[5]
    if (W < 2 || nVerts % W !== 0) continue
    const H = nVerts / W
    if (H < 2 || 2 * (H - 1) * (W - 1) !== nt) continue
    let ok = true, t = 0
    for (let r = 0; r < H - 1 && ok; r++) {
      for (let c = 0; c < W - 1 && ok; c++) {
        const a = r * W + c, b = a + 1, d = a + W, e = d + 1
        if (pat === 'A') {
          if (indices[t * 3] !== a || indices[t * 3 + 1] !== d || indices[t * 3 + 2] !== b ||
              indices[t * 3 + 3] !== b || indices[t * 3 + 4] !== d || indices[t * 3 + 5] !== e) ok = false
        } else {
          if (indices[t * 3] !== a || indices[t * 3 + 1] !== b || indices[t * 3 + 2] !== e ||
              indices[t * 3 + 3] !== a || indices[t * 3 + 4] !== e || indices[t * 3 + 5] !== d) ok = false
        }
        t += 2
      }
    }
    if (ok) return { pat, H, W }
  }
  return null
}

export function subsampleGrid(prim, grid, stepR, stepC) {
  if (stepR <= 1 && stepC <= 1) return prim
  const sampleAxis = (len, step) => {
    const out = []
    for (let i = 0; i < len - 1; i += step) out.push(i)
    out.push(len - 1)
    return out
  }
  const rows = sampleAxis(grid.H, stepR)
  const cols = sampleAxis(grid.W, stepC)
  const nH = rows.length, nW = cols.length
  const outVerts = nH * nW
  const colorComps = prim.colorComps || 3
  const outPos = new Float32Array(outVerts * 3)
  const outColor = prim.color ? new Float32Array(outVerts * colorComps) : null
  const outUv = prim.uv ? new Float32Array(outVerts * 2) : null
  const outJoints = prim.joints ? new Uint16Array(outVerts * 4) : null
  const outWeights = prim.weights ? new Float32Array(outVerts * 4) : null
  const outTargets = prim.targets ? prim.targets.map(() => new Float32Array(outVerts * 3)) : null

  for (let nr = 0; nr < nH; nr++) {
    const sr = rows[nr]
    for (let nc = 0; nc < nW; nc++) {
      const sc = cols[nc]
      const si = sr * grid.W + sc
      const di = nr * nW + nc
      outPos[di * 3] = prim.pos[si * 3]; outPos[di * 3 + 1] = prim.pos[si * 3 + 1]; outPos[di * 3 + 2] = prim.pos[si * 3 + 2]
      if (outColor) {
        for (let k = 0; k < colorComps; k++) outColor[di * colorComps + k] = prim.color[si * colorComps + k]
      }
      if (outUv) { outUv[di * 2] = prim.uv[si * 2]; outUv[di * 2 + 1] = prim.uv[si * 2 + 1] }
      if (outJoints && outWeights) {
        for (let k = 0; k < 4; k++) { outJoints[di * 4 + k] = prim.joints[si * 4 + k]; outWeights[di * 4 + k] = prim.weights[si * 4 + k] }
      }
      if (outTargets) {
        for (let k = 0; k < outTargets.length; k++) {
          outTargets[k][di * 3] = prim.targets[k][si * 3]
          outTargets[k][di * 3 + 1] = prim.targets[k][si * 3 + 1]
          outTargets[k][di * 3 + 2] = prim.targets[k][si * 3 + 2]
        }
      }
    }
  }
  const outIndices = new Uint32Array(2 * (nH - 1) * (nW - 1) * 3)
  let wi = 0
  for (let r = 0; r < nH - 1; r++) {
    for (let c = 0; c < nW - 1; c++) {
      const a = r * nW + c, b = a + 1, d = a + nW, e = d + 1
      if (grid.pat === 'A') {
        outIndices[wi++] = a; outIndices[wi++] = d; outIndices[wi++] = b
        outIndices[wi++] = b; outIndices[wi++] = d; outIndices[wi++] = e
      } else {
        outIndices[wi++] = a; outIndices[wi++] = b; outIndices[wi++] = e
        outIndices[wi++] = a; outIndices[wi++] = e; outIndices[wi++] = d
      }
    }
  }
  return {
    ...prim,
    pos: outPos, color: outColor, uv: outUv, joints: outJoints, weights: outWeights,
    targets: outTargets, indices: outIndices,
  }
}

function keptMorphIndices(nodeName, targetNames, defaultWeights) {
  if (!targetNames?.length) return []
  if (nodeName?.startsWith('Hair V7')) {
    const allZero = !defaultWeights || defaultWeights.every(w => Math.abs(w) < 1e-6)
    return allZero ? [] : targetNames.map((_, i) => i)
  }
  if (nodeName?.startsWith('Eye |')) {
    const keep = new Set(['Gaze slightly right', 'Softer eye opening', 'V1_Blink'])
    return targetNames.map((n, i) => keep.has(n) ? i : -1).filter(i => i >= 0)
  }
  if (nodeName?.startsWith('Mouth |')) {
    const keep = new Set(['Open', 'Smile', 'A', 'I', 'U', 'E', 'O'])
    return targetNames.map((n, i) => keep.has(n) ? i : -1).filter(i => i >= 0)
  }
  return targetNames.map((_, i) => i)
}

function appendFrontExpressionMorphs(nodeName, prim) {
  if (!nodeName || !prim?.pos?.length) return prim
  const pos = prim.pos
  const nVerts = pos.length / 3
  const targets = prim.targets ? [...prim.targets] : []
  const targetNames = prim.targetNames ? [...prim.targetNames] : []
  const defaultWeights = prim.defaultWeights ? [...prim.defaultWeights] : targets.map(() => 0)

  const addTarget = (name, arr) => {
    if (targetNames.includes(name)) return
    targets.push(arr)
    targetNames.push(name)
    defaultWeights.push(0)
  }

  if (nodeName.startsWith('Expression | brow')) {
    let minAbsX = Infinity, maxAbsX = -Infinity, sumX = 0
    for (let i = 0; i < nVerts; i++) {
      const x = pos[i * 3]
      sumX += x
      const ax = Math.abs(x)
      if (ax < minAbsX) minAbsX = ax
      if (ax > maxAbsX) maxAbsX = ax
    }
    const span = Math.max(1e-5, maxAbsX - minAbsX)
    const signX = sumX >= 0 ? 1 : -1
    const up = new Float32Array(nVerts * 3)
    const down = new Float32Array(nVerts * 3)
    const worried = new Float32Array(nVerts * 3)
    const arch = new Float32Array(nVerts * 3)
    for (let i = 0; i < nVerts; i++) {
      const o = i * 3
      const u = (Math.abs(pos[o]) - minAbsX) / span // 0 = inner, 1 = outer
      up[o + 1] = 0.038 * (0.85 + 0.35 * Math.sin(Math.PI * u))
      up[o + 2] = 0.004
      down[o] = -signX * 0.012 * (1 - u)
      down[o + 1] = -0.032 * (1 - 0.65 * u)
      down[o + 2] = 0.003
      worried[o] = -signX * 0.008 * (1 - u)
      worried[o + 1] = 0.026 * (1 - u) - 0.024 * u
      worried[o + 2] = 0.002
      arch[o] = signX * 0.005 * u
      arch[o + 1] = 0.044 * Math.sin(Math.PI * Math.min(1, u * 0.95 + 0.05))
      arch[o + 2] = 0.004
    }
    addTarget('Brow_Up', up)
    addTarget('Brow_Down', down)
    addTarget('Brow_Worried', worried)
    addTarget('Brow_Arch', arch)
  } else if (nodeName.startsWith('Eye |')) {
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity
    for (let i = 0; i < nVerts; i++) {
      const x = pos[i * 3], y = pos[i * 3 + 1]
      if (x < minX) minX = x; if (x > maxX) maxX = x
      if (y < minY) minY = y; if (y > maxY) maxY = y
    }
    const cx = 0.5 * (minX + maxX), cy = 0.5 * (minY + maxY)
    const rx = Math.max(1e-5, 0.5 * (maxX - minX)), ry = Math.max(1e-5, 0.5 * (maxY - minY))
    const happy = new Float32Array(nVerts * 3)
    const wide = new Float32Array(nVerts * 3)
    const gazeUp = new Float32Array(nVerts * 3)
    const gazeDown = new Float32Array(nVerts * 3)
    for (let i = 0; i < nVerts; i++) {
      const o = i * 3
      const nx = (pos[o] - cx) / rx
      const ny = (pos[o + 1] - cy) / ry
      const arch = Math.max(0, 1 - nx * nx * 0.85)
      let dyH = 0
      if (ny < 0.15) {
        const t = Math.max(0, (0.15 - ny) / 1.15)
        dyH = ry * 0.40 * t * arch
      } else {
        const t = Math.max(0, (ny - 0.15) / 0.85)
        dyH = -ry * 0.13 * t * (0.4 + 0.6 * arch)
      }
      happy[o + 1] = dyH
      happy[o + 2] = 0.006 * Math.abs(dyH) / ry
      const mid = Math.max(0, 1 - nx * nx * 0.6)
      const dyW = (pos[o + 1] - cy) * 0.12 * mid + ry * 0.025 * mid
      wide[o + 1] = dyW
      wide[o + 2] = 0.004 * Math.abs(dyW) / ry
      const falloff = Math.pow(Math.max(0, 1 - (nx * nx + ny * ny) * 0.85), 1.5)
      gazeUp[o + 1] = 0.022 * falloff
      gazeUp[o + 2] = 0.004 * falloff
      gazeDown[o + 1] = -0.022 * falloff
      gazeDown[o + 2] = 0.004 * falloff
    }
    addTarget('Eye_Happy', happy)
    addTarget('Eye_Wide', wide)
    const gazeRightIdx = targetNames.indexOf('Gaze slightly right')
    if (gazeRightIdx >= 0) {
      const src = targets[gazeRightIdx]
      const gazeLeft = new Float32Array(nVerts * 3)
      for (let i = 0; i < nVerts; i++) {
        const o = i * 3
        const sx = src[o], sy = src[o + 1], sz = src[o + 2]
        const mag = Math.hypot(sx, sz)
        gazeLeft[o] = -sx
        gazeLeft[o + 1] = sy
        gazeLeft[o + 2] = -sz + Math.min(0.005, mag * 0.25)
      }
      addTarget('Eye_Gaze_Left', gazeLeft)
    }
    addTarget('Eye_Gaze_Up', gazeUp)
    addTarget('Eye_Gaze_Down', gazeDown)
    const blinkIdx = targetNames.indexOf('V1_Blink')
    if (blinkIdx >= 0) defaultWeights[blinkIdx] = 0
  } else if (nodeName.startsWith('Mouth |')) {
    const byName = name => {
      const idx = targetNames.indexOf(name)
      return idx >= 0 ? targets[idx] : null
    }
    const dSmile = byName('Smile'), dA = byName('A'), dO = byName('O'), dU = byName('U'), dOpen = byName('Open')
    if (dSmile || dA || dO || dU) {
      const happyOpen = new Float32Array(nVerts * 3)
      const surprisedO = new Float32Array(nVerts * 3)
      const pout = new Float32Array(nVerts * 3)
      const isLip = nodeName === 'Mouth | Lip' || nodeName === 'Mouth | perioral skin'
      for (let i = 0; i < nVerts * 3; i++) {
        happyOpen[i] = (dSmile ? 0.85 * dSmile[i] : 0) + (dA ? 0.35 * dA[i] : 0) + (dOpen ? 0.15 * dOpen[i] : 0)
        surprisedO[i] = (dO ? 0.72 * dO[i] : 0) + (dU ? 0.28 * dU[i] : 0)
        pout[i] = dU ? 0.50 * dU[i] : 0
      }
      if (isLip && dU) {
        for (let i = 0; i < nVerts; i++) {
          const o = i * 3
          const uMag = Math.hypot(dU[o], dU[o + 1], dU[o + 2])
          const w = Math.min(1, uMag * 25)
          pout[o + 1] += 0.005 * w
          pout[o + 2] += 0.004 * w
        }
      }
      addTarget('Mouth_Happy_Open', happyOpen)
      addTarget('Mouth_Surprised_O', surprisedO)
      addTarget('Mouth_Pout', pout)
    }
  } else if (nodeName === 'Body | continuous head neck shoulders') {
    const smoothstep = (e0, e1, v) => {
      const t = Math.max(0, Math.min(1, (v - e0) / (e1 - e0)))
      return t * t * (3 - 2 * t)
    }
    const sleepStyle = process.env.DUET_SLEEP_STYLE === 'head-tilt' ? 'head-tilt' : '2d-hand'
    const tuck = new Float32Array(nVerts * 3)
    const cosS = Math.cos(0.10), sinS = Math.sin(0.10)
    const cosA = Math.cos(0.22), sinA = Math.sin(0.22)
    for (let i = 0; i < nVerts; i++) {
      const o = i * 3
      const x = pos[o], y = pos[o + 1]
      // 1) Cohesive right collarbone & shoulder lift matching Dress | Sleep_Shoulder_R (stays cleanly behind neckline)
      if (x > 0.34 && y > 3.96 && y < 4.70) {
        const sw = smoothstep(0.34, 0.54, x) * smoothstep(4.70, 4.38, y) * smoothstep(3.96, 4.10, y)
        if (sw > 0) {
          const rx = x - 0.44, ry = y - 4.28
          const rotX = rx * cosS - ry * sinS - rx
          const rotY = rx * sinS + ry * cosS - ry
          tuck[o]     += (rotX * 0.45 + 0.012) * sw
          tuck[o + 1] += (rotY * 0.45 + 0.072) * sw
          tuck[o + 2] += 0.020 * sw
        }
      }
      // 2) Swing exposed hanging right lower arm below sleeve cleanly up & behind puff sleeve (2d-hand mode)
      if (sleepStyle !== 'head-tilt' && x > 0.54 && y < 4.08) {
        const w = smoothstep(4.08, 3.94, y) * smoothstep(0.54, 0.62, x)
        if (w > 0) {
          const rx = x - 0.62, ry = y - 4.26
          const nx = 0.62 + rx * cosA - ry * sinA
          const ny = 4.26 + rx * sinA + ry * cosA
          tuck[o]     += ((nx - x) * 0.40 + (0.72 - x) * 0.28) * w
          tuck[o + 1] += ((ny - y) * 0.25 + (4.22 - y) * 0.96) * w
          tuck[o + 2] += -0.14 * w
        }
      }
    }
    addTarget('Sleep_Arm_R_Tuck', tuck)
  } else if (nodeName?.startsWith('Dress |')) {
    const smoothstep = (e0, e1, v) => {
      const t = Math.max(0, Math.min(1, (v - e0) / (e1 - e0)))
      return t * t * (3 - 2 * t)
    }
    const sh = new Float32Array(nVerts * 3)
    const cosS = Math.cos(0.10), sinS = Math.sin(0.10)
    for (let i = 0; i < nVerts; i++) {
      const o = i * 3
      const x = pos[o], y = pos[o + 1]
      if (x > 0.32 && y > 3.84) {
        const w = smoothstep(0.32, 0.52, x) * smoothstep(3.84, 3.96, y)
        if (w > 0) {
          const rx = x - 0.44, ry = y - 4.28
          const rotX = rx * cosS - ry * sinS - rx
          const rotY = rx * sinS + ry * cosS - ry
          sh[o]     = (rotX + 0.012) * w
          sh[o + 1] = (rotY + 0.072) * w
          sh[o + 2] = 0.032 * w
        }
      }
    }
    addTarget('Sleep_Shoulder_R', sh)
  }

  return targets.length ? { ...prim, targets, targetNames, defaultWeights } : prim
}

// --- Attribute-aware QEM mesh simplifier ---

class MinHeap {
  constructor() { this.items = [] }
  get size() { return this.items.length }
  push(item) {
    const a = this.items
    let i = a.length
    a.push(item)
    while (i > 0) {
      const p = (i - 1) >> 1
      if (a[p].cost <= item.cost) break
      a[i] = a[p]; i = p
    }
    a[i] = item
  }
  pop() {
    const a = this.items
    if (!a.length) return null
    const top = a[0]
    const last = a.pop()
    if (a.length) {
      let i = 0
      const len = a.length
      while (true) {
        let l = (i << 1) + 1, r = l + 1, best = i
        if (l < len && a[l].cost < a[best].cost) best = l
        if (r < len && a[r].cost < a[best].cost) best = r
        if (best === i) break
        a[i] = a[best]; i = best
      }
      a[i] = last
    }
    return top
  }
}

function addPlaneQuadric(Q, vi, a, b, c, d, weight = 1) {
  const o = vi * 10
  Q[o] += a * a * weight; Q[o + 1] += a * b * weight; Q[o + 2] += a * c * weight; Q[o + 3] += a * d * weight
  Q[o + 4] += b * b * weight; Q[o + 5] += b * c * weight; Q[o + 6] += b * d * weight
  Q[o + 7] += c * c * weight; Q[o + 8] += c * d * weight; Q[o + 9] += d * d * weight
}

function evalQuadricSum(Q, u, v, x, y, z) {
  const ou = u * 10, ov = v * 10
  const q0 = Q[ou] + Q[ov], q1 = Q[ou + 1] + Q[ov + 1], q2 = Q[ou + 2] + Q[ov + 2], q3 = Q[ou + 3] + Q[ov + 3]
  const q4 = Q[ou + 4] + Q[ov + 4], q5 = Q[ou + 5] + Q[ov + 5], q6 = Q[ou + 6] + Q[ov + 6]
  const q7 = Q[ou + 7] + Q[ov + 7], q8 = Q[ou + 8] + Q[ov + 8], q9 = Q[ou + 9] + Q[ov + 9]
  const val = q0 * x * x + 2 * q1 * x * y + 2 * q2 * x * z + 2 * q3 * x +
    q4 * y * y + 2 * q5 * y * z + 2 * q6 * y +
    q7 * z * z + 2 * q8 * z + q9
  return val < 0 ? 0 : val
}

function skinDiffSq(joints, weights, u, v) {
  const ju = u * 4, jv = v * 4
  if (joints[ju] === joints[jv] && weights[ju] >= 0.9999 && weights[jv] >= 0.9999) return 0
  let err = 0
  for (let i = 0; i < 4; i++) {
    const j = joints[ju + i], w = weights[ju + i]
    if (w <= 0) continue
    let w2 = 0
    for (let k = 0; k < 4; k++) if (joints[jv + k] === j) w2 += weights[jv + k]
    const d = w - w2
    err += d * d
  }
  for (let i = 0; i < 4; i++) {
    const j = joints[jv + i], w = weights[jv + i]
    if (w <= 0) continue
    let seen = false
    for (let k = 0; k < 4; k++) if (joints[ju + k] === j) { seen = true; break }
    if (!seen) err += w * w
  }
  return err
}

function blendSkin(joints, weights, u, v, t) {
  const ju = u * 4, jv = v * 4
  if (joints[ju] === joints[jv] && weights[ju] >= 0.9999 && weights[jv] >= 0.9999) return
  const map = new Map()
  const s0 = 1 - t, s1 = t
  for (let i = 0; i < 4; i++) {
    const w = weights[ju + i] * s0
    if (w > 0) map.set(joints[ju + i], (map.get(joints[ju + i]) || 0) + w)
  }
  for (let i = 0; i < 4; i++) {
    const w = weights[jv + i] * s1
    if (w > 0) map.set(joints[jv + i], (map.get(joints[jv + i]) || 0) + w)
  }
  const sorted = [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4)
  let sum = 0
  for (const [, w] of sorted) sum += w
  for (let i = 0; i < 4; i++) {
    if (i < sorted.length && sum > 0) {
      joints[ju + i] = sorted[i][0]
      weights[ju + i] = sorted[i][1] / sum
    } else {
      joints[ju + i] = 0
      weights[ju + i] = 0
    }
  }
}

function simplifyPrimitive(prim, targetTris, { lockBoundary = false, faceProtect = false, maxGeomErr = 1e-6 } = {}) {
  const nVerts = prim.pos.length / 3
  const nTris = prim.indices.length / 3
  if (nTris <= targetTris || nTris <= 4) return prim

  const pos = new Float32Array(prim.pos)
  const color = prim.color ? new Float32Array(prim.color) : null
  const colorComps = prim.colorComps || 3
  const uv = prim.uv ? new Float32Array(prim.uv) : null
  const joints = prim.joints ? new Uint16Array(prim.joints) : null
  const weights = prim.weights ? new Float32Array(prim.weights) : null
  const targets = prim.targets ? prim.targets.map(t => new Float32Array(t)) : null
  const tris = new Int32Array(prim.indices)
  const triAlive = new Uint8Array(nTris).fill(1)
  const vertAlive = new Uint8Array(nVerts).fill(1)
  const vertVer = new Int32Array(nVerts)
  const Q = new Float64Array(nVerts * 10)
  const vTris = Array.from({ length: nVerts }, () => [])

  const edgeCounts = new Map()
  const edgeKey = (a, b) => a < b ? a * 4294967296 + b : b * 4294967296 + a
  const addEdgeCount = (a, b) => {
    const k = edgeKey(a, b)
    edgeCounts.set(k, (edgeCounts.get(k) || 0) + 1)
  }

  for (let ti = 0; ti < nTris; ti++) {
    const i0 = tris[ti * 3], i1 = tris[ti * 3 + 1], i2 = tris[ti * 3 + 2]
    if (i0 === i1 || i1 === i2 || i2 === i0) { triAlive[ti] = 0; continue }
    vTris[i0].push(ti); vTris[i1].push(ti); vTris[i2].push(ti)
    addEdgeCount(i0, i1); addEdgeCount(i1, i2); addEdgeCount(i2, i0)
    const x0 = pos[i0 * 3], y0 = pos[i0 * 3 + 1], z0 = pos[i0 * 3 + 2]
    const e1x = pos[i1 * 3] - x0, e1y = pos[i1 * 3 + 1] - y0, e1z = pos[i1 * 3 + 2] - z0
    const e2x = pos[i2 * 3] - x0, e2y = pos[i2 * 3 + 1] - y0, e2z = pos[i2 * 3 + 2] - z0
    let nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x
    const len = Math.hypot(nx, ny, nz)
    if (len > 1e-12) {
      nx /= len; ny /= len; nz /= len
      const d = -(nx * x0 + ny * y0 + nz * z0)
      addPlaneQuadric(Q, i0, nx, ny, nz, d, 1)
      addPlaneQuadric(Q, i1, nx, ny, nz, d, 1)
      addPlaneQuadric(Q, i2, nx, ny, nz, d, 1)
    }
  }

  const locked = new Uint8Array(nVerts)
  // Lock duplicate-position seam vertices so UV/mesh seams never tear open.
  const posMap = new Map()
  for (let vi = 0; vi < nVerts; vi++) {
    const pk = `${Math.round(pos[vi * 3] * 1e4)},${Math.round(pos[vi * 3 + 1] * 1e4)},${Math.round(pos[vi * 3 + 2] * 1e4)}`
    const prev = posMap.get(pk)
    if (prev !== undefined) { locked[prev] = 1; locked[vi] = 1 }
    else posMap.set(pk, vi)
  }

  for (let ti = 0; ti < nTris; ti++) {
    if (!triAlive[ti]) continue
    const idx = [tris[ti * 3], tris[ti * 3 + 1], tris[ti * 3 + 2]]
    const x0 = pos[idx[0] * 3], y0 = pos[idx[0] * 3 + 1], z0 = pos[idx[0] * 3 + 2]
    const e1x = pos[idx[1] * 3] - x0, e1y = pos[idx[1] * 3 + 1] - y0, e1z = pos[idx[1] * 3 + 2] - z0
    const e2x = pos[idx[2] * 3] - x0, e2y = pos[idx[2] * 3 + 1] - y0, e2z = pos[idx[2] * 3 + 2] - z0
    let fnx = e1y * e2z - e1z * e2y, fny = e1z * e2x - e1x * e2z, fnz = e1x * e2y - e1y * e2x
    const flen = Math.hypot(fnx, fny, fnz)
    if (flen > 1e-12) { fnx /= flen; fny /= flen; fnz /= flen }
    for (let e = 0; e < 3; e++) {
      const a = idx[e], b = idx[(e + 1) % 3]
      const ec = edgeCounts.get(edgeKey(a, b))
      if (ec === 1 || ec > 2) {
        if (lockBoundary || ec > 2) { locked[a] = 1; locked[b] = 1 }
        if (ec === 1) {
          const ex = pos[b * 3] - pos[a * 3], ey = pos[b * 3 + 1] - pos[a * 3 + 1], ez = pos[b * 3 + 2] - pos[a * 3 + 2]
          let bnx = ey * fnz - ez * fny, bny = ez * fnx - ex * fnz, bnz = ex * fny - ey * fnx
          const blen = Math.hypot(bnx, bny, bnz)
          if (blen > 1e-12) {
            bnx /= blen; bny /= blen; bnz /= blen
            const bd = -(bnx * pos[a * 3] + bny * pos[a * 3 + 1] + bnz * pos[a * 3 + 2])
            addPlaneQuadric(Q, a, bnx, bny, bnz, bd, 100)
            addPlaneQuadric(Q, b, bnx, bny, bnz, bd, 100)
          }
        }
      }
    }
  }

  // Protect the front face/nose/mouth/choker-neck region on Body so back-of-head,
  // scalp under hair, and lower shoulders collapse first with zero front z-clipping.
  if (faceProtect) {
    for (let vi = 0; vi < nVerts; vi++) {
      const x = pos[vi * 3], y = pos[vi * 3 + 1], z = pos[vi * 3 + 2]
      if (z > 0.05 && y >= 4.35 && y <= 5.70 && Math.abs(x) <= 0.48) {
        const o = vi * 10
        for (let k = 0; k < 10; k++) Q[o + k] *= 25
      }
    }
  }

  const evalEdge = (u, v) => {
    if (u === v || !vertAlive[u] || !vertAlive[v]) return null
    const lu = locked[u], lv = locked[v]
    if (lu && lv) return null
    const ux = pos[u * 3], uy = pos[u * 3 + 1], uz = pos[u * 3 + 2]
    const vx = pos[v * 3], vy = pos[v * 3 + 1], vz = pos[v * 3 + 2]
    const dxE = vx - ux, dyE = vy - uy, dzE = vz - uz
    const edgeLenSq = dxE * dxE + dyE * dyE + dzE * dzE
    const candidates = lu ? [0] : lv ? [1] : [0, 0.5, 1]
    let bestT = candidates[0], bestQ = Infinity
    for (const t of candidates) {
      const x = ux + dxE * t, y = uy + dyE * t, z = uz + dzE * t
      const qErr = evalQuadricSum(Q, u, v, x, y, z)
      if (qErr < bestQ) { bestQ = qErr; bestT = t }
    }
    if (bestQ > maxGeomErr) return null
    let attrCost = 5e-5 * edgeLenSq
    if (color) {
      let cSq = 0
      for (let c = 0; c < colorComps; c++) {
        const d = color[u * colorComps + c] - color[v * colorComps + c]
        cSq += d * d
      }
      attrCost += 2e-5 * cSq
    }
    if (uv) {
      const du = uv[u * 2] - uv[v * 2], dv = uv[u * 2 + 1] - uv[v * 2 + 1]
      attrCost += 1e-4 * (du * du + dv * dv)
    }
    if (joints && weights) {
      attrCost += 0.05 * skinDiffSq(joints, weights, u, v)
    }
    if (targets) {
      let maxM = 0
      for (let k = 0; k < targets.length; k++) {
        const tk = targets[k]
        const dx = tk[u * 3] - tk[v * 3], dy = tk[u * 3 + 1] - tk[v * 3 + 1], dz = tk[u * 3 + 2] - tk[v * 3 + 2]
        const sq = dx * dx + dy * dy + dz * dz
        if (sq > maxM) maxM = sq
      }
      attrCost += 2.0 * maxM
    }
    return { u, v, t: bestT, cost: bestQ + attrCost, vu: vertVer[u], vv: vertVer[v] }
  }

  const heap = new MinHeap()
  for (const k of edgeCounts.keys()) {
    const u = Math.floor(k / 4294967296), v = k - u * 4294967296
    const cand = evalEdge(u, v)
    if (cand) heap.push(cand)
  }

  // Stamp array for zero-allocation Link Condition & neighbor collection
  const stamp = new Int32Array(nVerts)
  let curStamp = 1
  const nextStamp = () => {
    curStamp += 2
    if (curStamp >= 0x7ffffff0) { stamp.fill(0); curStamp = 1 }
    return curStamp
  }

  const violatesLinkCondition = (u, v) => {
    const s = nextStamp()
    let sharedTris = 0
    const lu = vTris[u]
    for (let i = 0; i < lu.length; i++) {
      const ti = lu[i]
      if (!triAlive[ti]) continue
      const a = tris[ti * 3], b = tris[ti * 3 + 1], c = tris[ti * 3 + 2]
      if (a === v || b === v || c === v) {
        sharedTris++
      } else {
        if (a !== u) stamp[a] = s
        if (b !== u) stamp[b] = s
        if (c !== u) stamp[c] = s
      }
    }
    if (sharedTris === 0 || sharedTris > 2) return true
    // Also mark the opposite vertices of the shared triangles so they count cleanly
    for (let i = 0; i < lu.length; i++) {
      const ti = lu[i]
      if (!triAlive[ti]) continue
      const a = tris[ti * 3], b = tris[ti * 3 + 1], c = tris[ti * 3 + 2]
      if (a === v || b === v || c === v) {
        if (a !== u && a !== v) stamp[a] = s
        if (b !== u && b !== v) stamp[b] = s
        if (c !== u && c !== v) stamp[c] = s
      }
    }
    let commonNeighbors = 0
    const lv = vTris[v]
    for (let i = 0; i < lv.length; i++) {
      const ti = lv[i]
      if (!triAlive[ti]) continue
      const a = tris[ti * 3], b = tris[ti * 3 + 1], c = tris[ti * 3 + 2]
      if (a !== u && a !== v && stamp[a] === s) { stamp[a] = s + 1; commonNeighbors++ }
      if (b !== u && b !== v && stamp[b] === s) { stamp[b] = s + 1; commonNeighbors++ }
      if (c !== u && c !== v && stamp[c] === s) { stamp[c] = s + 1; commonNeighbors++ }
    }
    return commonNeighbors !== sharedTris
  }

  const wouldFlip = (u, v, nx, ny, nz) => {
    for (const host of [u, v]) {
      const list = vTris[host]
      for (let i = 0; i < list.length; i++) {
        const ti = list[i]
        if (!triAlive[ti]) continue
        const a = tris[ti * 3], b = tris[ti * 3 + 1], c = tris[ti * 3 + 2]
        if ((a === u || b === u || c === u) && (a === v || b === v || c === v)) continue
        const ax = pos[a * 3], ay = pos[a * 3 + 1], az = pos[a * 3 + 2]
        const bx = pos[b * 3], by = pos[b * 3 + 1], bz = pos[b * 3 + 2]
        const cx = pos[c * 3], cy = pos[c * 3 + 1], cz = pos[c * 3 + 2]
        const o1x = bx - ax, o1y = by - ay, o1z = bz - az
        const o2x = cx - ax, o2y = cy - ay, o2z = cz - az
        const onx = o1y * o2z - o1z * o2y, ony = o1z * o2x - o1x * o2z, onz = o1x * o2y - o1y * o2x
        const olen = Math.hypot(onx, ony, onz)
        if (olen < 1e-12) continue
        const nax = a === host ? nx : ax, nay = a === host ? ny : ay, naz = a === host ? nz : az
        const nbx = b === host ? nx : bx, nby = b === host ? ny : by, nbz = b === host ? nz : bz
        const ncx = c === host ? nx : cx, ncy = c === host ? ny : cy, ncz = c === host ? nz : cz
        const n1x = nbx - nax, n1y = nby - nay, n1z = nbz - naz
        const n2x = ncx - nax, n2y = ncy - nay, n2z = ncz - naz
        const nnx = n1y * n2z - n1z * n2y, nny = n1z * n2x - n1x * n2z, nnz = n1x * n2y - n1y * n2x
        const nlen = Math.hypot(nnx, nny, nnz)
        if (nlen < 1e-12) return true
        if ((onx * nnx + ony * nny + onz * nnz) / (olen * nlen) < 0.35) return true
      }
    }
    return false
  }

  let aliveTris = 0
  for (let i = 0; i < nTris; i++) if (triAlive[i]) aliveTris++

  const neighbors = []
  while (aliveTris > targetTris && heap.size > 0) {
    const item = heap.pop()
    const { u, v, t, vu, vv } = item
    if (!vertAlive[u] || !vertAlive[v] || vertVer[u] !== vu || vertVer[v] !== vv) continue
    if (locked[u] && locked[v]) continue
    if (violatesLinkCondition(u, v)) continue
    const nx = pos[u * 3] + (pos[v * 3] - pos[u * 3]) * t
    const ny = pos[u * 3 + 1] + (pos[v * 3 + 1] - pos[u * 3 + 1]) * t
    const nz = pos[u * 3 + 2] + (pos[v * 3 + 2] - pos[u * 3 + 2]) * t
    if (wouldFlip(u, v, nx, ny, nz)) continue

    // Update vertex u with interpolated attributes
    pos[u * 3] = nx; pos[u * 3 + 1] = ny; pos[u * 3 + 2] = nz
    if (color) {
      for (let c = 0; c < colorComps; c++) {
        color[u * colorComps + c] += (color[v * colorComps + c] - color[u * colorComps + c]) * t
      }
    }
    if (uv) {
      uv[u * 2] += (uv[v * 2] - uv[u * 2]) * t
      uv[u * 2 + 1] += (uv[v * 2 + 1] - uv[u * 2 + 1]) * t
    }
    if (joints && weights) blendSkin(joints, weights, u, v, t)
    if (targets) {
      for (let k = 0; k < targets.length; k++) {
        const tk = targets[k]
        tk[u * 3] += (tk[v * 3] - tk[u * 3]) * t
        tk[u * 3 + 1] += (tk[v * 3 + 1] - tk[u * 3 + 1]) * t
        tk[u * 3 + 2] += (tk[v * 3 + 2] - tk[u * 3 + 2]) * t
      }
    }
    const ou = u * 10, ov = v * 10
    for (let k = 0; k < 10; k++) Q[ou + k] += Q[ov + k]
    locked[u] = locked[u] | locked[v]
    vertAlive[v] = 0
    vertVer[u]++

    // Reassign v's triangles to u, removing degenerate triangles
    const listV = vTris[v]
    for (let i = 0; i < listV.length; i++) {
      const ti = listV[i]
      if (!triAlive[ti]) continue
      let a = tris[ti * 3], b = tris[ti * 3 + 1], c = tris[ti * 3 + 2]
      if (a === v) a = u
      if (b === v) b = u
      if (c === v) c = u
      if (a === b || b === c || c === a) {
        triAlive[ti] = 0
        aliveTris--
      } else {
        tris[ti * 3] = a; tris[ti * 3 + 1] = b; tris[ti * 3 + 2] = c
        vTris[u].push(ti)
      }
    }
    vTris[v] = []

    // Compact u's triangle list and push updated neighbor edges (zero-alloc)
    neighbors.length = 0
    const ns = nextStamp()
    const listU = vTris[u]
    let write = 0
    for (let i = 0; i < listU.length; i++) {
      const ti = listU[i]
      if (!triAlive[ti]) continue
      const a = tris[ti * 3], b = tris[ti * 3 + 1], c = tris[ti * 3 + 2]
      if (a === b || b === c || c === a) { triAlive[ti] = 0; aliveTris--; continue }
      listU[write++] = ti
      if (a !== u && stamp[a] !== ns) { stamp[a] = ns; neighbors.push(a) }
      if (b !== u && stamp[b] !== ns) { stamp[b] = ns; neighbors.push(b) }
      if (c !== u && stamp[c] !== ns) { stamp[c] = ns; neighbors.push(c) }
    }
    listU.length = write
    for (let i = 0; i < neighbors.length; i++) {
      const cand = evalEdge(u, neighbors[i])
      if (cand) heap.push(cand)
    }
  }

  // Compact surviving vertices & triangles
  const remap = new Int32Array(nVerts).fill(-1)
  let outVerts = 0
  let outTriCount = 0
  for (let ti = 0; ti < nTris; ti++) {
    if (!triAlive[ti]) continue
    const a = tris[ti * 3], b = tris[ti * 3 + 1], c = tris[ti * 3 + 2]
    if (a === b || b === c || c === a) continue
    if (remap[a] < 0) remap[a] = outVerts++
    if (remap[b] < 0) remap[b] = outVerts++
    if (remap[c] < 0) remap[c] = outVerts++
    outTriCount++
  }

  const outIndices = new Uint32Array(outTriCount * 3)
  let wi = 0
  for (let ti = 0; ti < nTris; ti++) {
    if (!triAlive[ti]) continue
    const a = tris[ti * 3], b = tris[ti * 3 + 1], c = tris[ti * 3 + 2]
    if (a === b || b === c || c === a) continue
    outIndices[wi++] = remap[a]; outIndices[wi++] = remap[b]; outIndices[wi++] = remap[c]
  }
  const outPos = new Float32Array(outVerts * 3)
  const outColor = color ? new Float32Array(outVerts * colorComps) : null
  const outUv = uv ? new Float32Array(outVerts * 2) : null
  const outJoints = joints ? new Uint16Array(outVerts * 4) : null
  const outWeights = weights ? new Float32Array(outVerts * 4) : null
  const outTargets = targets ? targets.map(() => new Float32Array(outVerts * 3)) : null

  for (let vi = 0; vi < nVerts; vi++) {
    const ni = remap[vi]
    if (ni < 0) continue
    outPos[ni * 3] = pos[vi * 3]; outPos[ni * 3 + 1] = pos[vi * 3 + 1]; outPos[ni * 3 + 2] = pos[vi * 3 + 2]
    if (outColor) {
      for (let c = 0; c < colorComps; c++) outColor[ni * colorComps + c] = color[vi * colorComps + c]
    }
    if (outUv) { outUv[ni * 2] = uv[vi * 2]; outUv[ni * 2 + 1] = uv[vi * 2 + 1] }
    if (outJoints && outWeights) {
      for (let k = 0; k < 4; k++) { outJoints[ni * 4 + k] = joints[vi * 4 + k]; outWeights[ni * 4 + k] = weights[vi * 4 + k] }
    }
    if (outTargets) {
      for (let k = 0; k < outTargets.length; k++) {
        outTargets[k][ni * 3] = targets[k][vi * 3]
        outTargets[k][ni * 3 + 1] = targets[k][vi * 3 + 1]
        outTargets[k][ni * 3 + 2] = targets[k][vi * 3 + 2]
      }
    }
  }

  return {
    ...prim,
    pos: outPos,
    color: outColor,
    uv: outUv,
    joints: outJoints,
    weights: outWeights,
    targets: outTargets,
    indices: outIndices,
  }
}

function bakeTransformIntoPrim(prim, m) {
  const nVerts = prim.pos.length / 3
  const pos = new Float32Array(prim.pos.length)
  for (let i = 0; i < nVerts; i++) {
    const x = prim.pos[i * 3], y = prim.pos[i * 3 + 1], z = prim.pos[i * 3 + 2]
    pos[i * 3] = m[0] * x + m[4] * y + m[8] * z + m[12]
    pos[i * 3 + 1] = m[1] * x + m[5] * y + m[9] * z + m[13]
    pos[i * 3 + 2] = m[2] * x + m[6] * y + m[10] * z + m[14]
  }
  let targets = prim.targets
  if (targets) {
    targets = targets.map(t => {
      const out = new Float32Array(t.length)
      for (let i = 0; i < nVerts; i++) {
        const x = t[i * 3], y = t[i * 3 + 1], z = t[i * 3 + 2]
        out[i * 3] = m[0] * x + m[4] * y + m[8] * z
        out[i * 3 + 1] = m[1] * x + m[5] * y + m[9] * z
        out[i * 3 + 2] = m[2] * x + m[6] * y + m[10] * z
      }
      return out
    })
  }
  const indices = new Uint32Array(prim.indices)
  if (det3(m) < 0) {
    for (let i = 0; i < indices.length; i += 3) {
      const tmp = indices[i + 1]; indices[i + 1] = indices[i + 2]; indices[i + 2] = tmp
    }
  }
  return { ...prim, pos, targets, indices }
}

function mergePrims(prims) {
  let totalVerts = 0, totalIndices = 0
  for (const p of prims) { totalVerts += p.pos.length / 3; totalIndices += p.indices.length }
  const first = prims[0]
  const colorComps = first.colorComps || 3
  const pos = new Float32Array(totalVerts * 3)
  const color = first.color ? new Float32Array(totalVerts * colorComps) : null
  const uv = first.uv ? new Float32Array(totalVerts * 2) : null
  const joints = first.joints ? new Uint16Array(totalVerts * 4) : null
  const weights = first.weights ? new Float32Array(totalVerts * 4) : null
  const targets = first.targets ? first.targets.map(() => new Float32Array(totalVerts * 3)) : null
  const indices = new Uint32Array(totalIndices)

  let vOff = 0, iOff = 0
  for (const p of prims) {
    const nv = p.pos.length / 3
    pos.set(p.pos, vOff * 3)
    if (color) color.set(p.color, vOff * colorComps)
    if (uv) uv.set(p.uv, vOff * 2)
    if (joints) joints.set(p.joints, vOff * 4)
    if (weights) weights.set(p.weights, vOff * 4)
    if (targets) for (let k = 0; k < targets.length; k++) targets[k].set(p.targets[k], vOff * 3)
    for (let i = 0; i < p.indices.length; i++) indices[iOff + i] = p.indices[i] + vOff
    vOff += nv; iOff += p.indices.length
  }
  return {
    material: first.material,
    colorComps,
    pos, color, uv, joints, weights, targets,
    targetNames: first.targetNames,
    defaultWeights: first.defaultWeights,
    indices,
  }
}

function minMaxVec3(arr) {
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity]
  for (let i = 0; i < arr.length; i += 3) {
    if (arr[i] < min[0]) min[0] = arr[i]; if (arr[i] > max[0]) max[0] = arr[i]
    if (arr[i + 1] < min[1]) min[1] = arr[i + 1]; if (arr[i + 1] > max[1]) max[1] = arr[i + 1]
    if (arr[i + 2] < min[2]) min[2] = arr[i + 2]; if (arr[i + 2] > max[2]) max[2] = arr[i + 2]
  }
  return { min, max }
}

function quantizeWeightsU8(weights) {
  const nVerts = weights.length / 4
  const out = new Uint8Array(weights.length)
  for (let i = 0; i < nVerts; i++) {
    const o = i * 4
    let sum = 0
    for (let k = 0; k < 4; k++) sum += Math.max(0, weights[o + k])
    if (sum <= 0) { out[o] = 255; continue }
    const scaled = [0, 0, 0, 0], floored = [0, 0, 0, 0]
    let total = 0
    for (let k = 0; k < 4; k++) {
      scaled[k] = (Math.max(0, weights[o + k]) / sum) * 255
      floored[k] = Math.floor(scaled[k])
      total += floored[k]
    }
    let rem = 255 - total
    const order = [0, 1, 2, 3].sort((a, b) => (scaled[b] - floored[b]) - (scaled[a] - floored[a]))
    for (let r = 0; r < rem; r++) floored[order[r % 4]]++
    for (let k = 0; k < 4; k++) out[o + k] = floored[k]
  }
  return out
}

function quantizeColorU16(color) {
  const out = new Uint16Array(color.length)
  for (let i = 0; i < color.length; i++) {
    out[i] = Math.max(0, Math.min(65535, Math.round(color[i] * 65535)))
  }
  return out
}

/**
 * Deterministic, pure-JS glTF 2.0 GLB optimizer for dsh-duet's avatar.
 * Prunes unreachable meshes/animations/images/normals/unused morphs,
 * runs attribute-aware QEM simplification, merges compatible sibling meshes,
 * downscales oversized RGBA PNG textures, and packs compact glTF buffers.
 */
export function optimizeAvatarGlb(inputBuffer) {
  const { gltf, bin } = parseGlb(inputBuffer)
  const sceneIdx = gltf.scene ?? 0
  const scene = gltf.scenes?.[sceneIdx]
  if (!scene) throw Error('GLB has no default scene')

  // Input stats
  let inputTris = 0, inputMorphs = 0
  const inputMeshes = (gltf.meshes || []).length
  for (const m of (gltf.meshes || [])) {
    for (const p of (m.primitives || [])) {
      const cnt = p.indices !== undefined ? gltf.accessors[p.indices].count : gltf.accessors[p.attributes.POSITION].count
      inputTris += Math.round(cnt / 3)
      inputMorphs += (p.targets || []).length
    }
  }

  // 1. Collect reachable nodes (scene graph + skin joints/skeleton)
  const reachable = new Set()
  const parentOf = new Map()
  const walk = ni => {
    if (reachable.has(ni)) return
    reachable.add(ni)
    const n = gltf.nodes[ni]
    for (const c of (n.children || [])) { parentOf.set(c, ni); walk(c) }
    if (n.skin !== undefined) {
      const sk = gltf.skins[n.skin]
      if (sk.skeleton !== undefined) walk(sk.skeleton)
      for (const j of (sk.joints || [])) walk(j)
    }
  }
  for (const r of (scene.nodes || [])) walk(r)

  // 2. Extract & simplify reachable mesh primitives
  const nodeData = new Map()
  const usedMaterials = new Set()
  const usedSkins = new Set()
  const highResImages = new Set()

  for (const ni of reachable) {
    const node = gltf.nodes[ni]
    if (node.skin !== undefined) usedSkins.add(node.skin)
    if (node.mesh === undefined) continue
    const mesh = gltf.meshes[node.mesh]
    const prims = []
    for (const p of mesh.primitives) {
      if (p.mode !== undefined && p.mode !== 4) continue
      const matIdx = p.material
      if (matIdx !== undefined) usedMaterials.add(matIdx)
      const pos = readAccessorFloat(gltf, bin, p.attributes.POSITION)
      const nVerts = pos.length / 3
      let indices
      if (p.indices !== undefined) {
        const raw = readAccessorRaw(gltf, bin, p.indices).data
        indices = new Uint32Array(raw.length)
        for (let i = 0; i < raw.length; i++) indices[i] = raw[i]
      } else {
        indices = new Uint32Array(nVerts)
        for (let i = 0; i < nVerts; i++) indices[i] = i
      }
      const color = p.attributes.COLOR_0 !== undefined ? readAccessorFloat(gltf, bin, p.attributes.COLOR_0) : null
      const colorComps = p.attributes.COLOR_0 !== undefined ? COMP_COUNT[gltf.accessors[p.attributes.COLOR_0].type] : 3
      const uv = p.attributes.TEXCOORD_0 !== undefined ? readAccessorFloat(gltf, bin, p.attributes.TEXCOORD_0) : null
      let joints = null, weights = null
      if (p.attributes.JOINTS_0 !== undefined && p.attributes.WEIGHTS_0 !== undefined) {
        const rawJ = readAccessorRaw(gltf, bin, p.attributes.JOINTS_0).data
        joints = new Uint16Array(rawJ.length)
        for (let i = 0; i < rawJ.length; i++) joints[i] = rawJ[i]
        weights = readAccessorFloat(gltf, bin, p.attributes.WEIGHTS_0)
      }
      const rawTargetNames = mesh.extras?.targetNames || []
      const keptIdx = p.targets?.length ? keptMorphIndices(node.name, rawTargetNames, mesh.weights) : []
      const targets = keptIdx.length ? keptIdx.map(ti => readAccessorFloat(gltf, bin, p.targets[ti].POSITION)) : null
      const targetNames = keptIdx.length ? keptIdx.map(ti => rawTargetNames[ti]) : null
      const defaultWeights = keptIdx.length && mesh.weights ? keptIdx.map(ti => mesh.weights[ti] ?? 0) : null

      if (matIdx !== undefined && (node.name?.startsWith('Eye |') || node.name?.startsWith('Hair V7'))) {
        const texIdx = gltf.materials[matIdx]?.pbrMetallicRoughness?.baseColorTexture?.index
        if (texIdx !== undefined) highResImages.add(gltf.textures[texIdx]?.source)
      }

      const primObj = {
        material: matIdx, pos, color, colorComps, uv, joints, weights,
        targets, targetNames, defaultWeights, indices,
      }
      const triCount = indices.length / 3
      const grid = detectGrid(indices, nVerts)
      let simplified
      if (grid) {
        const [stepR, stepC] = gridStepsFor(node.name, triCount)
        simplified = subsampleGrid(primObj, grid, stepR, stepC)
      } else {
        const targetTris = targetTrianglesFor(node.name, triCount)
        const lockBoundary = Boolean(node.name?.startsWith('Mouth |') || node.name?.startsWith('Body |') || node.name?.startsWith('Hair V5 |'))
        const faceProtect = node.name === 'Body | continuous head neck shoulders'
        const maxGeomErr = node.name === 'Mouth | perioral skin' ? 5e-7 : 1e-6
        simplified = simplifyPrimitive(primObj, targetTris, { lockBoundary, faceProtect, maxGeomErr })
      }
      prims.push(appendFrontExpressionMorphs(node.name, simplified))
    }
    if (prims.length) nodeData.set(ni, { node, prims })
  }

  // 3. Merge compatible sibling mesh nodes
  const mergedSpecs = [] // { parent, name, skin, prim, nodeTransform }
  const groups = new Map()
  const absorbedNodes = new Set()

  for (const [ni, entry] of nodeData) {
    const { node, prims } = entry
    const parent = parentOf.get(ni) ?? -1
    const keepSeparate = prims.length !== 1 ||
      node.name?.startsWith('Eye |') ||
      node.name?.startsWith('Hair V7') ||
      node.name?.startsWith('Expression | brow') ||
      node.name?.startsWith('Teardrop earring') ||
      (node.skin !== undefined && hasNonIdentityTransform(node)) ||
      (node.children?.length > 0)
    if (keepSeparate) {
      mergedSpecs.push({ origNode: ni, parent, name: node.name, skin: node.skin, prims, keepNodeTransform: true })
      continue
    }
    const p = prims[0]
    const attrs = [
      'POSITION',
      p.color ? `COLOR_0:${p.colorComps}` : '',
      p.uv ? 'TEXCOORD_0' : '',
      p.joints ? 'JOINTS_0,WEIGHTS_0' : '',
    ].filter(Boolean).join('|')
    const morphKey = p.targetNames ? `${p.targetNames.join(',')}:${(p.defaultWeights || []).join(',')}` : ''
    const mouthTag = node.name?.startsWith('Mouth |') ? 'mouth' : 'other'
    const key = `${parent}|${p.material ?? -1}|${node.skin ?? 'none'}|${attrs}|${morphKey}|${mouthTag}`
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push({ ni, node, prim: p, parent })
  }

  for (const members of groups.values()) {
    if (members.length === 1) {
      const m = members[0]
      mergedSpecs.push({ origNode: m.ni, parent: m.parent, name: m.node.name, skin: m.node.skin, prims: [m.prim], keepNodeTransform: true })
      continue
    }
    // Chunk if merged vertices would exceed 65534
    const chunks = [[]]
    let curVerts = 0
    for (const m of members) {
      const nv = m.prim.pos.length / 3
      if (chunks.at(-1).length && curVerts + nv > 65534) { chunks.push([]); curVerts = 0 }
      const baked = m.node.skin === undefined && hasNonIdentityTransform(m.node)
        ? bakeTransformIntoPrim(m.prim, nodeMatrix(m.node))
        : m.prim
      chunks.at(-1).push({ ...m, prim: baked })
      curVerts += nv
    }
    for (let ci = 0; ci < chunks.length; ci++) {
      const chunk = chunks[ci]
      const first = chunk[0]
      for (let i = 1; i < chunk.length; i++) absorbedNodes.add(chunk[i].ni)
      const name = first.node.name?.startsWith('Mouth |')
        ? (ci === 0 ? 'Mouth | merged' : `Mouth | merged ${ci}`)
        : (ci === 0 ? first.node.name : `${first.node.name} ${ci}`)
      mergedSpecs.push({
        origNode: first.ni,
        parent: first.parent,
        name,
        skin: first.node.skin,
        prims: [mergePrims(chunk.map(c => c.prim))],
        keepNodeTransform: false,
      })
    }
  }

  // 4. Rebuild compact glTF JSON & binary buffer
  const outBufParts = []
  let byteOffset = 0
  const outBufferViews = []
  const outAccessors = []

  const pushBufferView = (bytes, target) => {
    const pad = (4 - (byteOffset % 4)) % 4
    if (pad) { outBufParts.push(Buffer.alloc(pad)); byteOffset += pad }
    const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const bv = { buffer: 0, byteOffset, byteLength: buf.length }
    if (target) bv.target = target
    outBufParts.push(buf)
    byteOffset += buf.length
    const idx = outBufferViews.length
    outBufferViews.push(bv)
    return idx
  }

  const pushAccessor = (typedArray, componentType, type, { normalized = false, target, min, max } = {}) => {
    const bv = pushBufferView(typedArray, target)
    const count = typedArray.length / COMP_COUNT[type]
    const acc = { bufferView: bv, componentType, count, type }
    if (normalized) acc.normalized = true
    if (min) acc.min = min
    if (max) acc.max = max
    const idx = outAccessors.length
    outAccessors.push(acc)
    return idx
  }

  // Materials, textures, samplers, images
  const matMap = new Map(), texMap = new Map(), imgMap = new Map(), samplerMap = new Map()
  const outMaterials = [], outTextures = [], outImages = [], outSamplers = []

  const copySampler = si => {
    if (si === undefined) return undefined
    if (samplerMap.has(si)) return samplerMap.get(si)
    const idx = outSamplers.length
    outSamplers.push(structuredClone(gltf.samplers[si]))
    samplerMap.set(si, idx)
    return idx
  }
  const copyImage = ii => {
    if (ii === undefined) return undefined
    if (imgMap.has(ii)) return imgMap.get(ii)
    const img = gltf.images[ii]
    const bv = gltf.bufferViews[img.bufferView]
    const raw = bin.subarray(bv.byteOffset || 0, (bv.byteOffset || 0) + bv.byteLength)
    let bytes = raw
    if (img.mimeType === 'image/png') {
      // Preserve native full resolution up to 2048px (eyes 1024x1536, fringe 1536x1536, hair 1024x1024)
      // so HiDPI 250%/300% displays stay razor-sharp with zero box-filter blur.
      bytes = downscalePngRgba(raw, 2048)
    }
    const newBv = pushBufferView(bytes)
    const outImg = { bufferView: newBv, mimeType: img.mimeType || 'image/png' }
    if (img.name) outImg.name = img.name
    const idx = outImages.length
    outImages.push(outImg)
    imgMap.set(ii, idx)
    return idx
  }
  const copyTexture = ti => {
    if (ti === undefined) return undefined
    if (texMap.has(ti)) return texMap.get(ti)
    const tex = gltf.textures[ti]
    const outTex = {}
    if (tex.sampler !== undefined) outTex.sampler = copySampler(tex.sampler)
    if (tex.source !== undefined) outTex.source = copyImage(tex.source)
    if (tex.name) outTex.name = tex.name
    const idx = outTextures.length
    outTextures.push(outTex)
    texMap.set(ti, idx)
    return idx
  }
  for (const mi of [...usedMaterials].sort((a, b) => a - b)) {
    const m = structuredClone(gltf.materials[mi])
    if (m.pbrMetallicRoughness?.baseColorTexture) {
      m.pbrMetallicRoughness.baseColorTexture.index = copyTexture(m.pbrMetallicRoughness.baseColorTexture.index)
    }
    if (m.pbrMetallicRoughness?.metallicRoughnessTexture) {
      m.pbrMetallicRoughness.metallicRoughnessTexture.index = copyTexture(m.pbrMetallicRoughness.metallicRoughnessTexture.index)
    }
    if (m.normalTexture) m.normalTexture.index = copyTexture(m.normalTexture.index)
    if (m.occlusionTexture) m.occlusionTexture.index = copyTexture(m.occlusionTexture.index)
    if (m.emissiveTexture) m.emissiveTexture.index = copyTexture(m.emissiveTexture.index)
    matMap.set(mi, outMaterials.length)
    outMaterials.push(m)
  }

  // Embed UV-aligned painted closed-eye & happy-crescent-eye textures when eye material is present
  let duetEyeTextures = null
  const eyeMat = outMaterials.find(m => m.name === 'V1 | painted sapphire eyes')
  const eyeTexIdx = eyeMat?.pbrMetallicRoughness?.baseColorTexture?.index
  if (eyeTexIdx !== undefined) {
    const calmUrl = new URL('./assets/eyes-closed-calm.png', import.meta.url)
    const happyUrl = new URL('./assets/eyes-closed-happy.png', import.meta.url)
    if (existsSync(calmUrl) && existsSync(happyUrl)) {
      const eyeSampler = outTextures[eyeTexIdx]?.sampler
      const embedEyePng = (url, name) => {
        const bytes = readFileSync(url)
        const bv = pushBufferView(bytes)
        const imgIdx = outImages.length
        outImages.push({ bufferView: bv, mimeType: 'image/png', name })
        const texIdx = outTextures.length
        const tex = { source: imgIdx, name }
        if (eyeSampler !== undefined) tex.sampler = eyeSampler
        outTextures.push(tex)
        return texIdx
      }
      duetEyeTextures = {
        calm: embedEyePng(calmUrl, 'DSH | closed calm eyes'),
        happy: embedEyePng(happyUrl, 'DSH | closed happy eyes'),
      }
    }
  }

  // Build meshes from mergedSpecs
  const specByOrigNode = new Map()
  const outMeshes = []
  let outputTris = 0, outputMorphs = 0

  for (const spec of mergedSpecs) {
    const gltfPrims = []
    let targetNames = null, defaultWeights = null
    for (const p of spec.prims) {
      const nVerts = p.pos.length / 3
      outputTris += p.indices.length / 3
      const idxArr = nVerts <= 65535 ? Uint16Array.from(p.indices) : Uint32Array.from(p.indices)
      const indicesAcc = pushAccessor(idxArr, nVerts <= 65535 ? 5123 : 5125, 'SCALAR', { target: 34963 })
      const { min, max } = minMaxVec3(p.pos)
      const attributes = {
        POSITION: pushAccessor(p.pos, 5126, 'VEC3', { target: 34962, min, max }),
      }
      if (p.color) {
        const type = p.colorComps === 4 ? 'VEC4' : 'VEC3'
        attributes.COLOR_0 = pushAccessor(quantizeColorU16(p.color), 5123, type, { normalized: true, target: 34962 })
      }
      if (p.uv) {
        attributes.TEXCOORD_0 = pushAccessor(p.uv, 5126, 'VEC2', { target: 34962 })
      }
      if (p.joints && p.weights) {
        const j8 = Uint8Array.from(p.joints)
        attributes.JOINTS_0 = pushAccessor(j8, 5121, 'VEC4', { target: 34962 })
        attributes.WEIGHTS_0 = pushAccessor(quantizeWeightsU8(p.weights), 5121, 'VEC4', { normalized: true, target: 34962 })
      }
      const gltfPrim = { attributes, indices: indicesAcc }
      if (p.material !== undefined) gltfPrim.material = matMap.get(p.material)
      if (p.targets?.length) {
        gltfPrim.targets = p.targets.map(t => {
          const mm = minMaxVec3(t)
          return { POSITION: pushAccessor(t, 5126, 'VEC3', { target: 34962, min: mm.min, max: mm.max }) }
        })
        outputMorphs += p.targets.length
        targetNames = p.targetNames
        defaultWeights = p.defaultWeights
      }
      gltfPrims.push(gltfPrim)
    }
    const outMesh = { name: spec.name, primitives: gltfPrims }
    if (defaultWeights?.length) outMesh.weights = defaultWeights
    if (targetNames?.length) outMesh.extras = { targetNames }
    const meshIndex = outMeshes.length
    outMeshes.push(outMesh)
    specByOrigNode.set(spec.origNode, { spec, meshIndex })
  }

  // Build compacted node list
  const keptOrigNodes = [...reachable].filter(ni => !absorbedNodes.has(ni)).sort((a, b) => a - b)
  const nodeMap = new Map(keptOrigNodes.map((orig, idx) => [orig, idx]))
  const outNodes = keptOrigNodes.map(orig => {
    const src = gltf.nodes[orig]
    const entry = specByOrigNode.get(orig)
    const dst = {}
    if (entry) {
      dst.name = entry.spec.name
      dst.mesh = entry.meshIndex
      if (entry.spec.skin !== undefined) dst.skin = entry.spec.skin
      if (entry.spec.keepNodeTransform) {
        if (src.translation) dst.translation = src.translation
        if (src.rotation) dst.rotation = src.rotation
        if (src.scale) dst.scale = src.scale
        if (src.matrix) dst.matrix = src.matrix
      }
    } else {
      if (src.name) dst.name = src.name
      if (src.translation) dst.translation = src.translation
      if (src.rotation) dst.rotation = src.rotation
      if (src.scale) dst.scale = src.scale
      if (src.matrix) dst.matrix = src.matrix
    }
    if (src.children?.length) {
      const children = src.children.filter(c => nodeMap.has(c)).map(c => nodeMap.get(c))
      if (children.length) dst.children = children
    }
    return dst
  })

  // Rebuild skins
  const skinMap = new Map()
  const outSkins = []
  for (const si of [...usedSkins].sort((a, b) => a - b)) {
    const sk = gltf.skins[si]
    const outSk = { joints: sk.joints.map(j => nodeMap.get(j)) }
    if (sk.name) outSk.name = sk.name
    if (sk.skeleton !== undefined && nodeMap.has(sk.skeleton)) outSk.skeleton = nodeMap.get(sk.skeleton)
    if (sk.inverseBindMatrices !== undefined) {
      const ibm = readAccessorFloat(gltf, bin, sk.inverseBindMatrices)
      outSk.inverseBindMatrices = pushAccessor(ibm, 5126, 'MAT4')
    }
    skinMap.set(si, outSkins.length)
    outSkins.push(outSk)
  }
  for (const n of outNodes) {
    if (n.skin !== undefined) n.skin = skinMap.get(n.skin)
  }

  // Embed optional painted cheek-prop sleep hand card with curved 2.5D depth (tucked behind 3D puff sleeve at upper-arm root)
  const sleepStyle = process.env.DUET_SLEEP_STYLE === 'head-tilt' ? 'head-tilt' : '2d-hand'
  let duetSleepHand = null
  const rootSceneNodes = (scene.nodes || []).filter(r => nodeMap.has(r)).map(r => nodeMap.get(r))
  if (duetEyeTextures && sleepStyle !== 'head-tilt') {
    const handPngUrl = new URL('./assets/sleep-cheek-hand.png', import.meta.url)
    const handMetaUrl = new URL('./assets/sleep-cheek-hand.json', import.meta.url)
    if (existsSync(handPngUrl) && existsSync(handMetaUrl)) {
      const handBytes = readFileSync(handPngUrl)
      const bounds = JSON.parse(readFileSync(handMetaUrl, 'utf8'))
      const handBv = pushBufferView(handBytes)
      const handImgIdx = outImages.length
      outImages.push({ bufferView: handBv, mimeType: 'image/png', name: 'DSH | sleep cheek hand' })
      const handTexIdx = outTextures.length
      const eyeSampler = outTextures[eyeTexIdx]?.sampler
      const handTex = { source: handImgIdx, name: 'DSH | sleep cheek hand' }
      if (eyeSampler !== undefined) handTex.sampler = eyeSampler
      outTextures.push(handTex)
      const handMatIdx = outMaterials.length
      outMaterials.push({
        name: 'DSH | sleep cheek hand',
        pbrMetallicRoughness: {
          baseColorTexture: { index: handTexIdx },
          metallicFactor: 0,
          roughnessFactor: 1,
        },
        alphaMode: 'BLEND',
        doubleSided: true,
        extensions: { KHR_materials_unlit: {} },
      })
      // Exact orthographic camera ray-plane projection onto curved anatomical depth wz(tu, tv)
      const P = bounds.camPos || [1, 5.85, 18], T = bounds.camTarget || [0, 5.39, -0.02]
      const halfW = bounds.halfW || 1.28, halfH = bounds.halfH || 1.28
      const fRaw = [T[0] - P[0], T[1] - P[1], T[2] - P[2]]
      const fLen = Math.hypot(...fRaw)
      const F = fRaw.map(v => v / fLen)
      const rRaw = [-F[2], 0, F[0]]
      const rLen = Math.hypot(...rRaw)
      const R = rRaw.map(v => v / rLen)
      const U = [R[1] * F[2] - R[2] * F[1], R[2] * F[0] - R[0] * F[2], R[0] * F[1] - R[1] * F[0]]
      const ss = (e0, e1, v) => {
        const t = Math.max(0, Math.min(1, (v - e0) / (e1 - e0)))
        return t * t * (3 - 2 * t)
      }
      // Exact forearm/upper-arm crease knots measured from sleep-cheek-hand.png (tv -> tu)
      const creaseKnots = [
        [0.000, 0.405],
        [0.455, 0.405],
        [0.545, 0.542],
        [0.614, 0.644],
        [0.682, 0.759],
        [0.750, 0.854],
        [0.818, 0.925],
        [0.864, 0.960],
        [1.000, 0.985],
      ]
      const creaseTu = (tv) => {
        for (let i = 0; i < creaseKnots.length - 1; i++) {
          const [v0, u0] = creaseKnots[i], [v1, u1] = creaseKnots[i + 1]
          if (tv <= v1) {
            const t = (tv - v0) / Math.max(1e-6, v1 - v0)
            return u0 + (u1 - u0) * t
          }
        }
        return creaseKnots[creaseKnots.length - 1][1]
      }
      const projectUVZ = (u, v, targetZ) => {
        const sx = (2 * u - 1) * halfW, sy = (1 - 2 * v) * halfH
        const ox = P[0] + sx * R[0] + sy * U[0]
        const oy = P[1] + sx * R[1] + sy * U[1]
        const oz = P[2] + sx * R[2] + sy * U[2]
        const s = (targetZ - oz) / F[2]
        return [ox + s * F[0], oy + s * F[1], targetZ]
      }
      // Shoulder/sleeve-anchored pivot right inside puff sleeve exit (tu=0.84, tv=0.66, z=0.02)
      const pivotU = bounds.u0 + (bounds.u1 - bounds.u0) * 0.84
      const pivotV = bounds.v0 + (bounds.v1 - bounds.v0) * 0.66
      const [pivotX, pivotY, pivotZ] = projectUVZ(pivotU, pivotV, 0.02)
      // Crease-snapped 2.5D grid: cols 0..7 = forearm/hand strictly in front (z=0.44); cols 8..14 = upper arm behind puff sleeve (z=0.02 -> 0.26 at elbow)
      const rows = 24, leftCols = 7, rightCols = 6, cols = leftCols + 1 + rightCols + 1 // 15 vertices per row (14 quads)
      const hPos = new Float32Array((rows + 1) * cols * 3)
      const hUv = new Float32Array((rows + 1) * cols * 2)
      let pi = 0, ui = 0
      for (let r = 0; r <= rows; r++) {
        const tv = r / rows
        const sv = bounds.v0 + (bounds.v1 - bounds.v0) * tv
        const tc = creaseTu(tv)
        const uLeftMax = Math.max(0.05, tc - 0.004)
        const uRightMin = Math.min(0.992, tc + 0.005)
        const upperZ = 0.02 + 0.24 * ss(0.80, 0.94, tv)
        for (let c = 0; c < cols; c++) {
          let tu, wz
          if (c <= leftCols) {
            tu = uLeftMax * (c / leftCols)
            wz = 0.44
          } else {
            const rc = c - (leftCols + 1)
            tu = uRightMin + (1.0 - uRightMin) * (rc / rightCols)
            wz = upperZ
          }
          const su = bounds.u0 + (bounds.u1 - bounds.u0) * tu
          const [wx, wy, fz] = projectUVZ(su, sv, wz)
          hPos[pi++] = wx - pivotX; hPos[pi++] = wy - pivotY; hPos[pi++] = fz - pivotZ
          hUv[ui++] = tu; hUv[ui++] = tv
        }
      }
      const quadCols = cols - 1
      const hIdx = new Uint16Array(rows * quadCols * 6)
      let ii = 0
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < quadCols; c++) {
          const a = r * cols + c, b = a + 1, d = a + cols, e = d + 1
          hIdx[ii++] = a; hIdx[ii++] = d; hIdx[ii++] = b
          hIdx[ii++] = b; hIdx[ii++] = d; hIdx[ii++] = e
        }
      }
      const { min, max } = minMaxVec3(hPos)
      const handMeshIdx = outMeshes.length
      outMeshes.push({
        name: 'Sleep | cheek hand',
        primitives: [{
          attributes: {
            POSITION: pushAccessor(hPos, 5126, 'VEC3', { target: 34962, min, max }),
            TEXCOORD_0: pushAccessor(hUv, 5126, 'VEC2', { target: 34962 }),
          },
          indices: pushAccessor(hIdx, 5123, 'SCALAR', { target: 34963 }),
          material: handMatIdx,
        }],
      })
      outputTris += rows * quadCols * 2
      const handNodeIdx = outNodes.length
      outNodes.push({ name: 'Sleep | cheek hand', mesh: handMeshIdx, translation: [pivotX, pivotY, pivotZ] })
      rootSceneNodes.push(handNodeIdx)
      duetSleepHand = { node: 'Sleep | cheek hand' }
    }
  }

  // Finalize BIN padding
  const binPad = (4 - (byteOffset % 4)) % 4
  if (binPad) { outBufParts.push(Buffer.alloc(binPad)); byteOffset += binPad }
  const outBin = Buffer.concat(outBufParts)

  const outGltf = {
    asset: { version: '2.0', generator: 'dsh-duet-avatar-optimizer' },
    scene: 0,
    scenes: [{ name: scene.name || 'Scene', nodes: rootSceneNodes }],
    nodes: outNodes,
    meshes: outMeshes,
    materials: outMaterials,
    accessors: outAccessors,
    bufferViews: outBufferViews,
    buffers: [{ byteLength: outBin.length }],
  }
  if (outTextures.length) outGltf.textures = outTextures
  if (outImages.length) outGltf.images = outImages
  if (outSamplers.length) outGltf.samplers = outSamplers
  if (outSkins.length) outGltf.skins = outSkins
  if (duetEyeTextures || duetSleepHand) outGltf.extras = { ...(duetEyeTextures ? { duetEyeTextures } : {}), ...(duetSleepHand ? { duetSleepHand } : {}), duetSleepStyle: sleepStyle }
  if (outMaterials.some(m => m.extensions?.KHR_materials_unlit)) outGltf.extensionsUsed = ['KHR_materials_unlit']

  let jsonBytes = Buffer.from(JSON.stringify(outGltf), 'utf8')
  const jsonPad = (4 - (jsonBytes.length % 4)) % 4
  if (jsonPad) jsonBytes = Buffer.concat([jsonBytes, Buffer.alloc(jsonPad, 0x20)])

  const totalLength = 12 + 8 + jsonBytes.length + 8 + outBin.length
  const header = Buffer.alloc(12)
  header.write('glTF', 0, 4, 'ascii')
  header.writeUInt32LE(2, 4)
  header.writeUInt32LE(totalLength, 8)
  const jsonHead = Buffer.alloc(8)
  jsonHead.writeUInt32LE(jsonBytes.length, 0)
  jsonHead.writeUInt32LE(0x4e4f534a, 4)
  const binHead = Buffer.alloc(8)
  binHead.writeUInt32LE(outBin.length, 0)
  binHead.writeUInt32LE(0x004e4942, 4)
  const glb = Buffer.concat([header, jsonHead, jsonBytes, binHead, outBin])

  return {
    glb,
    stats: {
      inputBytes: inputBuffer.length,
      outputBytes: glb.length,
      inputTris,
      outputTris: Math.round(outputTris),
      inputMeshes,
      outputMeshes: outMeshes.length,
      inputMorphs,
      outputMorphs,
    },
  }
}
