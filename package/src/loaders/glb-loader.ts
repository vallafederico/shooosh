/**
 * loadGlb — mesh geometry loader (positions, normals, optional UVs, indices).
 *
 * Supports glTF 2.0 + KHR_mesh_quantization (int8/uint8/int16/uint16 attributes,
 * normalized or unnormalized), bakes scene/node hierarchy transforms into
 * vertices, and returns each primitive's `materialIndex` (and optional
 * `materialName` / `name`) so callers can map glTF materials.
 *
 * Docs: docs/api.md
 */

const GLB_MAGIC = 0x46546c67; // 'glTF'
const GLB_CHUNK_JSON = 0x4e4f534a; // 'JSON'
const GLB_CHUNK_BIN = 0x004e4942; // 'BIN'

const COMPONENT_TYPE_BYTE = 5120;
const COMPONENT_TYPE_UNSIGNED_BYTE = 5121;
const COMPONENT_TYPE_SHORT = 5122;
const COMPONENT_TYPE_UNSIGNED_SHORT = 5123;
const COMPONENT_TYPE_UNSIGNED_INT = 5125;
const COMPONENT_TYPE_FLOAT = 5126;

export type GlbMesh = {
  vertices: Float32Array;
  indices: Uint16Array | Uint32Array;
  vertexStride: 6 | 8;
  /** glTF `meshes[]` index this primitive came from. */
  meshIndex?: number;
  /** glTF material index for this primitive, or `undefined` when untagged. */
  materialIndex?: number;
  /** glTF material name from `materials[materialIndex].name`, when present. */
  materialName?: string;
  /** glTF node or mesh name, when present. */
  name?: string;
};

export type LoadGlbOptions = {
  signal?: AbortSignal;
  /**
   * Walk the default glTF scene/node hierarchy and bake node transforms into
   * vertices (default `true`). Pass `false` to emit `json.meshes` directly in
   * raw mesh order without baking node transforms.
   */
  bakeTransforms?: boolean;
};

type GltfNode = {
  name?: string;
  mesh?: number;
  children?: number[];
  matrix?: number[];
  translation?: [number, number, number];
  rotation?: [number, number, number, number];
  scale?: [number, number, number];
};

type GltfJson = {
  scene?: number;
  scenes?: Array<{ nodes?: number[] }>;
  nodes?: GltfNode[];
  materials?: Array<{ name?: string }>;
  buffers?: Array<{ byteLength: number }>;
  bufferViews?: Array<{
    buffer: number;
    byteOffset?: number;
    byteLength: number;
    byteStride?: number;
  }>;
  accessors?: Array<{
    bufferView?: number;
    byteOffset?: number;
    componentType: number;
    normalized?: boolean;
    count: number;
    type: string;
  }>;
  meshes?: Array<{
    name?: string;
    primitives: Array<{
      attributes: Record<string, number>;
      indices?: number;
      material?: number;
      mode?: number;
    }>;
  }>;
};

function parseGlbHeader(data: ArrayBuffer): {
  jsonLength: number;
  jsonOffset: number;
  binLength: number;
  binOffset: number;
} {
  if (data.byteLength < 12) {
    throw new Error("Invalid GLB: file too short");
  }
  const view = new DataView(data);
  if (view.getUint32(0, true) !== GLB_MAGIC) {
    throw new Error("Invalid GLB: bad magic");
  }
  if (data.byteLength < 20) throw new Error("Invalid GLB: file too short");
  if (view.getUint32(4, true) !== 2 || view.getUint32(8, true) !== data.byteLength)
    throw new Error("Invalid GLB version or length");
  let offset = 12;
  const chunk0Length = view.getUint32(offset, true);
  const chunk0Type = view.getUint32(offset + 4, true);
  offset += 8;
  if (chunk0Type !== GLB_CHUNK_JSON) {
    throw new Error("Invalid GLB: first chunk is not JSON");
  }
  const jsonOffset = offset;
  const jsonLength = chunk0Length;
  offset += chunk0Length;
  if (chunk0Length % 4 || offset > data.byteLength) throw new Error("Invalid GLB JSON length");

  if (offset >= data.byteLength) {
    return { jsonLength, jsonOffset, binLength: 0, binOffset: 0 };
  }
  if (offset + 8 > data.byteLength) throw new Error("Truncated GLB chunk");
  const chunk1Length = view.getUint32(offset, true);
  const chunk1Type = view.getUint32(offset + 4, true);
  offset += 8;
  if (chunk1Length % 4 || offset + chunk1Length > data.byteLength) throw new Error("Invalid GLB BIN length");
  const binOffset = chunk1Type === GLB_CHUNK_BIN ? offset : 0;
  const binLength = chunk1Type === GLB_CHUNK_BIN ? chunk1Length : 0;
  return { jsonLength, jsonOffset, binLength, binOffset };
}

function componentSize(componentType: number): number {
  switch (componentType) {
    case COMPONENT_TYPE_BYTE:
    case COMPONENT_TYPE_UNSIGNED_BYTE:
      return 1;
    case COMPONENT_TYPE_SHORT:
    case COMPONENT_TYPE_UNSIGNED_SHORT:
      return 2;
    case COMPONENT_TYPE_UNSIGNED_INT:
    case COMPONENT_TYPE_FLOAT:
      return 4;
    default:
      return 0;
  }
}

/**
 * Read a vertex attribute accessor (FLOAT or KHR_mesh_quantization integer
 * types: BYTE, UNSIGNED_BYTE, SHORT, UNSIGNED_SHORT, normalized or raw) as a
 * Float32Array. Returned views may alias `data` on the packed float fast path;
 * callers copy into the interleaved vertex array so `data` never escapes.
 */
function readAttributeAsFloat32(
  data: ArrayBuffer,
  binStart: number,
  json: GltfJson,
  accessorIndex: number,
  componentCount: number,
  normalizeVectors = false,
): Float32Array {
  const acc = json.accessors?.[accessorIndex];
  if (!acc || acc.bufferView == null) {
    throw new Error("Missing accessor or bufferView");
  }
  const view = json.bufferViews?.[acc.bufferView];
  if (!view) {
    throw new Error("Missing bufferView");
  }
  const componentType = acc.componentType;
  const bytesPerComponent = componentSize(componentType);
  if (bytesPerComponent === 0) {
    throw new Error(`Unsupported accessor componentType: ${componentType}`);
  }
  const byteOffset = (view.byteOffset ?? 0) + (acc.byteOffset ?? 0);
  const packedStride = bytesPerComponent * componentCount;
  const stride = view.byteStride ?? packedStride;
  const count = acc.count * componentCount;
  const start = binStart + byteOffset;

  const isPacked = stride === packedStride;
  const isAligned = start % bytesPerComponent === 0;
  if (componentType === COMPONENT_TYPE_FLOAT && isPacked && isAligned) {
    return new Float32Array(data, start, count);
  }

  const dv = new DataView(data);
  const out = new Float32Array(count);
  const normalized = Boolean(acc.normalized);

  for (let i = 0; i < acc.count; i++) {
    const src = start + i * stride;
    const dst = i * componentCount;
    for (let c = 0; c < componentCount; c++) {
      const p = src + c * bytesPerComponent;
      let v: number;
      if (componentType === COMPONENT_TYPE_FLOAT) {
        v = dv.getFloat32(p, true);
      } else if (componentType === COMPONENT_TYPE_BYTE) {
        v = dv.getInt8(p);
        if (normalized) v = Math.max(v / 127, -1);
      } else if (componentType === COMPONENT_TYPE_UNSIGNED_BYTE) {
        v = dv.getUint8(p);
        if (normalized) v /= 255;
      } else if (componentType === COMPONENT_TYPE_SHORT) {
        v = dv.getInt16(p, true);
        if (normalized) v = Math.max(v / 32767, -1);
      } else if (componentType === COMPONENT_TYPE_UNSIGNED_SHORT) {
        v = dv.getUint16(p, true);
        if (normalized) v /= 65535;
      } else {
        throw new Error(`Unsupported accessor componentType: ${componentType}`);
      }
      out[dst + c] = v;
    }
  }

  if (normalizeVectors && componentCount === 3 && componentType !== COMPONENT_TYPE_FLOAT) {
    for (let i = 0; i < count; i += 3) {
      const len = Math.hypot(out[i]!, out[i + 1]!, out[i + 2]!) || 1;
      out[i] = out[i]! / len;
      out[i + 1] = out[i + 1]! / len;
      out[i + 2] = out[i + 2]! / len;
    }
  }

  return out;
}

function readIndices(
  data: ArrayBuffer,
  binStart: number,
  json: GltfJson,
  accessorIndex: number,
): Uint16Array | Uint32Array {
  const acc = json.accessors?.[accessorIndex];
  if (!acc || acc.bufferView == null) throw new Error("Missing indices accessor");
  const view = json.bufferViews?.[acc.bufferView];
  if (!view) throw new Error("Missing bufferView for indices");
  const ct = acc.componentType;
  const bpc = componentSize(ct);
  const stride = view.byteStride ?? bpc;
  const start = binStart + (view.byteOffset ?? 0) + (acc.byteOffset ?? 0);
  const count = acc.count;
  const fast = stride === bpc && start % bpc === 0;
  if (ct === COMPONENT_TYPE_UNSIGNED_INT) {
    if (fast) return new Uint32Array(data, start, count).slice();
    const dv = new DataView(data), out = new Uint32Array(count);
    for (let i = 0; i < count; i++) out[i] = dv.getUint32(start + i * stride, true);
    return out;
  }
  if (ct === COMPONENT_TYPE_UNSIGNED_SHORT && fast) {
    return new Uint16Array(data, start, count).slice();
  }
  if (ct !== COMPONENT_TYPE_UNSIGNED_SHORT && ct !== COMPONENT_TYPE_UNSIGNED_BYTE) {
    throw new Error(`Unsupported index componentType: ${ct}`);
  }
  const dv = new DataView(data), out = new Uint16Array(count);
  for (let i = 0; i < count; i++) {
    out[i] = ct === COMPONENT_TYPE_UNSIGNED_BYTE
      ? dv.getUint8(start + i * stride)
      : dv.getUint16(start + i * stride, true);
  }
  return out;
}

function computeFlatNormals(
  positions: Float32Array,
  indices: Uint16Array | Uint32Array,
): Float32Array {
  const numVertices = positions.length / 3;
  const normals = new Float32Array(numVertices * 3);
  for (let i = 0; i < indices.length; i += 3) {
    const i0 = indices[i]!;
    const i1 = indices[i + 1]!;
    const i2 = indices[i + 2]!;
    const ax = positions[i1 * 3 + 0]! - positions[i0 * 3 + 0]!;
    const ay = positions[i1 * 3 + 1]! - positions[i0 * 3 + 1]!;
    const az = positions[i1 * 3 + 2]! - positions[i0 * 3 + 2]!;
    const bx = positions[i2 * 3 + 0]! - positions[i0 * 3 + 0]!;
    const by = positions[i2 * 3 + 1]! - positions[i0 * 3 + 1]!;
    const bz = positions[i2 * 3 + 2]! - positions[i0 * 3 + 2]!;
    let nx = ay * bz - az * by;
    let ny = az * bx - ax * bz;
    let nz = ax * by - ay * bx;
    const len = Math.hypot(nx, ny, nz) || 1;
    nx /= len;
    ny /= len;
    nz /= len;
    normals[i0 * 3 + 0] = normals[i0 * 3 + 0]! + nx;
    normals[i0 * 3 + 1] = normals[i0 * 3 + 1]! + ny;
    normals[i0 * 3 + 2] = normals[i0 * 3 + 2]! + nz;
    normals[i1 * 3 + 0] = normals[i1 * 3 + 0]! + nx;
    normals[i1 * 3 + 1] = normals[i1 * 3 + 1]! + ny;
    normals[i1 * 3 + 2] = normals[i1 * 3 + 2]! + nz;
    normals[i2 * 3 + 0] = normals[i2 * 3 + 0]! + nx;
    normals[i2 * 3 + 1] = normals[i2 * 3 + 1]! + ny;
    normals[i2 * 3 + 2] = normals[i2 * 3 + 2]! + nz;
  }
  for (let i = 0; i < numVertices; i++) {
    const len =
      Math.hypot(normals[i * 3]!, normals[i * 3 + 1]!, normals[i * 3 + 2]!) || 1;
    normals[i * 3] = normals[i * 3]! / len;
    normals[i * 3 + 1] = normals[i * 3 + 1]! / len;
    normals[i * 3 + 2] = normals[i * 3 + 2]! / len;
  }
  return normals;
}

function mulMat4(a: Float32Array, b: Float32Array): Float32Array {
  const out = new Float32Array(16);
  for (let c = 0; c < 16; c += 4) {
    for (let r = 0; r < 4; r++) {
      out[c + r] =
        a[r]! * b[c]! + a[r + 4]! * b[c + 1]! + a[r + 8]! * b[c + 2]! + a[r + 12]! * b[c + 3]!;
    }
  }
  return out;
}

function nodeLocalMatrix(node: GltfNode): Float32Array {
  if (node.matrix?.length === 16) return Float32Array.from(node.matrix);
  const [tx, ty, tz] = node.translation ?? [0, 0, 0];
  const [x, y, z, w] = node.rotation ?? [0, 0, 0, 1];
  const [sx, sy, sz] = node.scale ?? [1, 1, 1];
  const x2 = x + x, y2 = y + y, z2 = z + z;
  const xx = x * x2, xy = x * y2, xz = x * z2, yy = y * y2, yz = y * z2, zz = z * z2;
  const wx = w * x2, wy = w * y2, wz = w * z2;
  return new Float32Array([
    (1 - yy - zz) * sx, (xy + wz) * sx, (xz - wy) * sx, 0,
    (xy - wz) * sy, (1 - xx - zz) * sy, (yz + wx) * sy, 0,
    (xz + wy) * sz, (yz - wx) * sz, (1 - xx - yy) * sz, 0,
    tx, ty, tz, 1,
  ]);
}

function collectMeshInstances(json: GltfJson) {
  const nodes = json.nodes;
  if (!nodes?.length) return [];
  let roots: number[];
  if (json.scenes?.length) {
    roots = (json.scenes[json.scene ?? 0] ?? json.scenes[0])?.nodes ?? [];
  } else {
    const childSet = new Set<number>();
    nodes.forEach((n) => n.children?.forEach((c) => childSet.add(c)));
    roots = nodes.map((_, i) => i).filter((i) => !childSet.has(i));
  }
  const out: Array<{ meshIndex: number; world: Float32Array | null; nodeName?: string }> = [];
  const stack = new Set<number>();
  const visit = (idx: number, parent: Float32Array | null) => {
    const node = !stack.has(idx) ? nodes[idx] : undefined;
    if (!node) return;
    stack.add(idx);
    const local = nodeLocalMatrix(node);
    const world = parent ? mulMat4(parent, local) : local;
    if (node.mesh != null) {
      let id = true;
      for (let i = 0; i < 16 && id; i++) id = Math.abs(world[i]! - (i % 5 ? 0 : 1)) <= 1e-6;
      out.push({ meshIndex: node.mesh, world: id ? null : world, nodeName: node.name });
    }
    node.children?.forEach((c) => visit(c, world));
    stack.delete(idx);
  };
  roots.forEach((r) => visit(r, null));
  return out;
}

/** Upper-3×3 normal matrix (inverse-transpose cofactor) + determinant sign. */
function normalMatrix3(m: Float32Array) {
  const a0 = m[0]!, a1 = m[1]!, a2 = m[2]!, b0 = m[4]!, b1 = m[5]!, b2 = m[6]!, c0 = m[8]!, c1 = m[9]!, c2 = m[10]!;
  const k = [
    b1 * c2 - b2 * c1, b2 * c0 - b0 * c2, b0 * c1 - b1 * c0,
    c1 * a2 - c2 * a1, c2 * a0 - c0 * a2, c0 * a1 - c1 * a0,
    a1 * b2 - a2 * b1, a2 * b0 - a0 * b2, a0 * b1 - a1 * b0,
  ];
  const det = a0 * k[0]! + a1 * k[1]! + a2 * k[2]!;
  const negative = det < 0;
  const s = negative ? -1 : 1;
  return {
    negative,
    mat: Math.abs(det) > 1e-20 ? k.map((v) => v * s) : [a0, a1, a2, b0, b1, b2, c0, c1, c2],
  };
}

/**
 * Load a GLB from URL and return an array of meshes.
 * Each mesh has interleaved vertices (stride 6 or 8), indices, baked node
 * transforms, decoded KHR_mesh_quantization attributes, and `materialIndex`.
 */
export async function loadGlb(url: string, options: LoadGlbOptions = {}): Promise<GlbMesh[]> {
  const res = await fetch(url, { signal: options.signal });
  if (!res.ok) throw new Error(`Failed to fetch GLB: ${res.status} ${res.statusText}`);
  const data = await res.arrayBuffer();
  options.signal?.throwIfAborted();
  return parseGlb(data, { bakeTransforms: options.bakeTransforms });
}

type DecodedPrimitive = {
  positions: Float32Array;
  normals: Float32Array | null;
  uvs: Float32Array | null;
  indices: Uint16Array | Uint32Array;
  materialIndex: number | undefined;
  materialName: string | undefined;
};

/** Parse GLB binary data and return mesh geometries (with node transforms baked by default). */
export function parseGlb(
  data: ArrayBuffer,
  options?: { bakeTransforms?: boolean },
): GlbMesh[] {
  const { jsonLength, jsonOffset, binOffset } = parseGlbHeader(data);
  const json: GltfJson = JSON.parse(new TextDecoder().decode(new Uint8Array(data, jsonOffset, jsonLength)));
  const meshes: GlbMesh[] = [];
  if (!json.meshes) return meshes;

  const primCache = new Map<number, DecodedPrimitive[]>();
  const decodeMesh = (meshIndex: number): DecodedPrimitive[] => {
    const cached = primCache.get(meshIndex);
    if (cached) return cached;
    const list: DecodedPrimitive[] = [];
    for (const prim of json.meshes?.[meshIndex]?.primitives ?? []) {
      if ((prim.mode !== undefined && prim.mode !== 4) || prim.attributes.POSITION == null) continue;
      const positions = readAttributeAsFloat32(data, binOffset, json, prim.attributes.POSITION, 3);
      let indices: Uint16Array | Uint32Array = prim.indices != null
        ? readIndices(data, binOffset, json, prim.indices)
        : Uint32Array.from({ length: positions.length / 3 }, (_, i) => i);
      if (indices instanceof Uint32Array && indices.every((v) => v <= 65535)) {
        indices = Uint16Array.from(indices);
      }
      const normals = prim.attributes.NORMAL != null
        ? readAttributeAsFloat32(data, binOffset, json, prim.attributes.NORMAL, 3, true)
        : null;
      const uvs = prim.attributes.TEXCOORD_0 != null
        ? readAttributeAsFloat32(data, binOffset, json, prim.attributes.TEXCOORD_0, 2)
        : null;
      list.push({
        positions,
        normals,
        uvs,
        indices,
        materialIndex: prim.material,
        materialName: prim.material != null ? json.materials?.[prim.material]?.name : undefined,
      });
    }
    primCache.set(meshIndex, list);
    return list;
  };

  const nodeInstances = options?.bakeTransforms === false ? [] : collectMeshInstances(json);
  const instances = nodeInstances.length
    ? nodeInstances
    : json.meshes.map((mesh, meshIndex) => ({ meshIndex, world: null as Float32Array | null, nodeName: mesh.name }));

  for (const inst of instances) {
    const meshName = inst.nodeName ?? json.meshes[inst.meshIndex]?.name;
    const m = inst.world;
    const nm = m ? normalMatrix3(m) : null;

    for (const prim of decodeMesh(inst.meshIndex)) {
      const vertexCount = prim.positions.length / 3;
      const positions = m ? new Float32Array(prim.positions.length) : prim.positions;
      if (m) {
        for (let i = 0; i < prim.positions.length; i += 3) {
          const x = prim.positions[i]!, y = prim.positions[i + 1]!, z = prim.positions[i + 2]!;
          positions[i] = m[0]! * x + m[4]! * y + m[8]! * z + m[12]!;
          positions[i + 1] = m[1]! * x + m[5]! * y + m[9]! * z + m[13]!;
          positions[i + 2] = m[2]! * x + m[6]! * y + m[10]! * z + m[14]!;
        }
      }

      const indices = prim.indices.slice();
      if (nm?.negative) {
        for (let i = 0; i + 2 < indices.length; i += 3) {
          const tmp = indices[i + 1]!;
          indices[i + 1] = indices[i + 2]!;
          indices[i + 2] = tmp;
        }
      }

      let normals: Float32Array;
      if (!prim.normals) {
        normals = computeFlatNormals(positions, indices);
      } else if (nm) {
        const n = nm.mat;
        normals = new Float32Array(prim.normals.length);
        for (let i = 0; i < prim.normals.length; i += 3) {
          const x = prim.normals[i]!, y = prim.normals[i + 1]!, z = prim.normals[i + 2]!;
          const nx = n[0]! * x + n[3]! * y + n[6]! * z;
          const ny = n[1]! * x + n[4]! * y + n[7]! * z;
          const nz = n[2]! * x + n[5]! * y + n[8]! * z;
          const len = Math.hypot(nx, ny, nz) || 1;
          normals[i] = nx / len;
          normals[i + 1] = ny / len;
          normals[i + 2] = nz / len;
        }
      } else {
        normals = prim.normals;
      }

      const vertexStride: 6 | 8 = prim.uvs ? 8 : 6;
      const vertices = new Float32Array(vertexCount * vertexStride);
      for (let i = 0; i < vertexCount; i++) {
        const dst = i * vertexStride;
        const p = i * 3;
        vertices[dst] = positions[p]!;
        vertices[dst + 1] = positions[p + 1]!;
        vertices[dst + 2] = positions[p + 2]!;
        vertices[dst + 3] = normals[p]!;
        vertices[dst + 4] = normals[p + 1]!;
        vertices[dst + 5] = normals[p + 2]!;
        if (prim.uvs) {
          vertices[dst + 6] = prim.uvs[i * 2]!;
          vertices[dst + 7] = prim.uvs[i * 2 + 1]!;
        }
      }

      const out: GlbMesh = { vertices, indices, vertexStride, meshIndex: inst.meshIndex };
      if (prim.materialIndex !== undefined) out.materialIndex = prim.materialIndex;
      if (prim.materialName !== undefined) out.materialName = prim.materialName;
      if (meshName !== undefined) out.name = meshName;
      meshes.push(out);
    }
  }

  return meshes;
}
