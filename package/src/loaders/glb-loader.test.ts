import { expect, test } from "bun:test"
import { parseGlb } from "./glb-loader"

const GLB_MAGIC = 0x46546c67
const CHUNK_JSON = 0x4e4f534a
const CHUNK_BIN = 0x004e4942

/** Build a minimal single-triangle GLB (positions + uint16 indices, packed). */
function buildTriangleGlb() {
  const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0])
  const indices = new Uint16Array([0, 1, 2])
  const bin = new ArrayBuffer(positions.byteLength + indices.byteLength + 2)
  new Float32Array(bin, 0, positions.length).set(positions)
  new Uint16Array(bin, positions.byteLength, indices.length).set(indices)

  const json = {
    buffers: [{ byteLength: bin.byteLength }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: positions.byteLength },
      { buffer: 0, byteOffset: positions.byteLength, byteLength: indices.byteLength },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 3, type: "VEC3" },
      { bufferView: 1, componentType: 5123, count: 3, type: "SCALAR" },
    ],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
  }
  let jsonText = JSON.stringify(json)
  while (jsonText.length % 4 !== 0) jsonText += " "
  const jsonBytes = new TextEncoder().encode(jsonText)

  const total = 12 + 8 + jsonBytes.byteLength + 8 + bin.byteLength
  const out = new ArrayBuffer(total)
  const view = new DataView(out)
  view.setUint32(0, GLB_MAGIC, true)
  view.setUint32(4, 2, true)
  view.setUint32(8, total, true)
  view.setUint32(12, jsonBytes.byteLength, true)
  view.setUint32(16, CHUNK_JSON, true)
  new Uint8Array(out, 20, jsonBytes.byteLength).set(jsonBytes)
  const binHeader = 20 + jsonBytes.byteLength
  view.setUint32(binHeader, bin.byteLength, true)
  view.setUint32(binHeader + 4, CHUNK_BIN, true)
  new Uint8Array(out, binHeader + 8, bin.byteLength).set(new Uint8Array(bin))
  return out
}

test("parseGlb reads a packed triangle into interleaved vertices", () => {
  const meshes = parseGlb(buildTriangleGlb())
  expect(meshes.length).toBe(1)
  const mesh = meshes[0]!
  expect(mesh.vertexStride).toBe(6)
  expect(mesh.vertices.length).toBe(3 * 6)
  // Positions land in the first three floats of each vertex.
  expect([...mesh.vertices.slice(0, 3)]).toEqual([0, 0, 0])
  expect([...mesh.vertices.slice(6, 9)]).toEqual([1, 0, 0])
  expect([...mesh.vertices.slice(12, 15)]).toEqual([0, 1, 0])
  expect(mesh.indices).toBeInstanceOf(Uint16Array)
  expect([...mesh.indices]).toEqual([0, 1, 2])
})

test("parseGlb results do not alias the source buffer", () => {
  const data = buildTriangleGlb()
  const meshes = parseGlb(data)
  const mesh = meshes[0]!
  const verticesBefore = [...mesh.vertices]
  const indicesBefore = [...mesh.indices]
  new Uint8Array(data).fill(0xff)
  expect([...mesh.vertices]).toEqual(verticesBefore)
  expect([...mesh.indices]).toEqual(indicesBefore)
})

test("parseGlb rejects a truncated file before reading the header", () => {
  expect(() => parseGlb(new ArrayBuffer(4))).toThrow("Invalid GLB: file too short")
  expect(() => parseGlb(new ArrayBuffer(0))).toThrow("Invalid GLB: file too short")
})

test("parseGlb rejects a bad magic number", () => {
  const data = new ArrayBuffer(16)
  new DataView(data).setUint32(0, 0xdeadbeef, true)
  expect(() => parseGlb(data)).toThrow("Invalid GLB: bad magic")
})

function packGlb(json: Record<string, unknown>, binBytes: Uint8Array): ArrayBuffer {
  let jsonText = JSON.stringify(json)
  while (jsonText.length % 4 !== 0) jsonText += " "
  const jsonBytes = new TextEncoder().encode(jsonText)
  const paddedBinLen = (binBytes.byteLength + 3) & ~3
  const total = 12 + 8 + jsonBytes.byteLength + 8 + paddedBinLen
  const out = new ArrayBuffer(total)
  const view = new DataView(out)
  view.setUint32(0, GLB_MAGIC, true)
  view.setUint32(4, 2, true)
  view.setUint32(8, total, true)
  view.setUint32(12, jsonBytes.byteLength, true)
  view.setUint32(16, CHUNK_JSON, true)
  new Uint8Array(out, 20, jsonBytes.byteLength).set(jsonBytes)
  const binHeader = 20 + jsonBytes.byteLength
  view.setUint32(binHeader, paddedBinLen, true)
  view.setUint32(binHeader + 4, CHUNK_BIN, true)
  new Uint8Array(out, binHeader + 8, binBytes.byteLength).set(binBytes)
  return out
}

test("parseGlb supports KHR_mesh_quantization (int16/int8/uint16/uint8, normalized and unnormalized)", () => {
  // Layout in binary buffer:
  // 0..18:  3 * VEC3 SHORT (normalized) positions -> [0,0,0], [32767,0,0], [0,-32768,0]
  // 20..29: 3 * VEC3 BYTE (normalized) normals -> [0,0,127], [0,0,127], [-128,0,0]
  // 32..44: 3 * VEC2 UNSIGNED_SHORT (normalized) UVs -> [0,0], [65535,0], [0,65535]
  // 44..47: 3 * SCALAR UNSIGNED_BYTE indices -> [0, 1, 2]
  const bin = new ArrayBuffer(48)
  new Int16Array(bin, 0, 9).set([0, 0, 0, 32767, 0, 0, 0, -32768, 0])
  new Int8Array(bin, 20, 9).set([0, 0, 127, 0, 0, 127, -128, 0, 0])
  new Uint16Array(bin, 32, 6).set([0, 0, 65535, 0, 0, 65535])
  new Uint8Array(bin, 44, 3).set([0, 1, 2])

  const glb = packGlb(
    {
      extensionsUsed: ["KHR_mesh_quantization"],
      buffers: [{ byteLength: 48 }],
      bufferViews: [
        { buffer: 0, byteOffset: 0, byteLength: 18 },
        { buffer: 0, byteOffset: 20, byteLength: 9 },
        { buffer: 0, byteOffset: 32, byteLength: 12 },
        { buffer: 0, byteOffset: 44, byteLength: 3 },
      ],
      accessors: [
        { bufferView: 0, componentType: 5122, normalized: true, count: 3, type: "VEC3" },
        { bufferView: 1, componentType: 5120, normalized: true, count: 3, type: "VEC3" },
        { bufferView: 2, componentType: 5123, normalized: true, count: 3, type: "VEC2" },
        { bufferView: 3, componentType: 5121, count: 3, type: "SCALAR" },
      ],
      materials: [{ name: "FrostedEpoxy" }],
      meshes: [
        {
          name: "OuterShell",
          primitives: [
            { attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2 }, indices: 3, material: 0 },
          ],
        },
      ],
    },
    new Uint8Array(bin),
  )

  const [mesh] = parseGlb(glb)
  expect(mesh).toBeDefined()
  expect(mesh!.vertexStride).toBe(8)
  expect(mesh!.materialIndex).toBe(0)
  expect(mesh!.materialName).toBe("FrostedEpoxy")
  expect(mesh!.name).toBe("OuterShell")
  // Vertex 1 position: (32767/32767, 0, 0) = (1, 0, 0)
  expect(mesh!.vertices[8]).toBeCloseTo(1, 5)
  // Vertex 2 position: (0, max(-32768/32767, -1), 0) = (0, -1, 0)
  expect(mesh!.vertices[17]).toBeCloseTo(-1, 5)
  // Vertex 2 normal: (-1, 0, 0)
  expect(mesh!.vertices[19]).toBeCloseTo(-1, 5)
  expect(mesh!.vertices[20]).toBeCloseTo(0, 5)
  // Vertex 1 UV: (1, 0), Vertex 2 UV: (0, 1)
  expect(mesh!.vertices[14]).toBeCloseTo(1, 5)
  expect(mesh!.vertices[23]).toBeCloseTo(1, 5)
  expect([...mesh!.indices]).toEqual([0, 1, 2])
})

test("parseGlb supports unnormalized int16 positions and bakes node hierarchy transforms", () => {
  // Unnormalized SHORT positions: [0,0,0], [2,0,0], [0,1,0]
  // Unnormalized FLOAT normals: (1,1,0)
  const bin2 = new ArrayBuffer(64)
  new Int16Array(bin2, 0, 9).set([0, 0, 0, 2, 0, 0, 0, 1, 0])
  new Float32Array(bin2, 20, 9).set([1, 1, 0, 1, 1, 0, 1, 1, 0])
  new Uint16Array(bin2, 56, 3).set([0, 1, 2])

  const glb = packGlb(
    {
      scene: 0,
      scenes: [{ nodes: [0] }],
      nodes: [
        { name: "Root", translation: [10, 0, 0], children: [1, 2] },
        { name: "ScaledChild", mesh: 0, scale: [2, 1, 1] },
        { name: "MirroredChild", mesh: 0, scale: [-1, 1, 1] },
      ],
      buffers: [{ byteLength: 64 }],
      bufferViews: [
        { buffer: 0, byteOffset: 0, byteLength: 18 },
        { buffer: 0, byteOffset: 20, byteLength: 36 },
        { buffer: 0, byteOffset: 56, byteLength: 6 },
      ],
      accessors: [
        { bufferView: 0, componentType: 5122, normalized: false, count: 3, type: "VEC3" },
        { bufferView: 1, componentType: 5126, count: 3, type: "VEC3" },
        { bufferView: 2, componentType: 5123, count: 3, type: "SCALAR" },
      ],
      materials: [{ name: "PCB" }, { name: "Epoxy" }],
      meshes: [
        {
          primitives: [{ attributes: { POSITION: 0, NORMAL: 1 }, indices: 2, material: 1 }],
        },
      ],
    },
    new Uint8Array(bin2),
  )

  const meshes = parseGlb(glb)
  expect(meshes.length).toBe(2)

  // Node 1: translate(10,0,0) * scale(2,1,1): vertex 1 (2,0,0) -> (14,0,0)
  const scaled = meshes[0]!
  expect(scaled.meshIndex).toBe(0)
  expect(scaled.name).toBe("ScaledChild")
  expect(scaled.materialIndex).toBe(1)
  expect(scaled.materialName).toBe("Epoxy")
  expect(scaled.vertices[0]).toBeCloseTo(10, 5)
  expect(scaled.vertices[6]).toBeCloseTo(14, 5)
  // Inverse-transpose normal for scale(2,1,1) on (1,1,0) -> normalize(0.5, 1, 0)
  const invLen = 1 / Math.hypot(0.5, 1)
  expect(scaled.vertices[3]).toBeCloseTo(0.5 * invLen, 4)
  expect(scaled.vertices[4]).toBeCloseTo(1 * invLen, 4)
  expect([...scaled.indices]).toEqual([0, 1, 2])

  // Node 2: negative-determinant mirror scale(-1,1,1) flips triangle winding to [0, 2, 1]
  const mirrored = meshes[1]!
  expect(mirrored.meshIndex).toBe(0)
  expect(mirrored.name).toBe("MirroredChild")
  expect(mirrored.vertices[6]).toBeCloseTo(8, 5) // 10 + (-1)*2
  expect([...mirrored.indices]).toEqual([0, 2, 1])
  // Normal X flips sign under mirror scale(-1, 1, 1)
  expect(mirrored.vertices[3]).toBeLessThan(0)
  expect(mirrored.vertices[4]).toBeGreaterThan(0)

  // Opt-out: bakeTransforms: false emits json.meshes directly in mesh order with raw positions
  const raw = parseGlb(glb, { bakeTransforms: false })
  expect(raw.length).toBe(1)
  expect(raw[0]!.meshIndex).toBe(0)
  expect(raw[0]!.vertices[0]).toBeCloseTo(0, 5)
  expect(raw[0]!.vertices[6]).toBeCloseTo(2, 5)
})
