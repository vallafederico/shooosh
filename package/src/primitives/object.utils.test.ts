import {
  computeObjectMatrices,
  createCubeGeometry,
  createObjectMatrixScratch,
  createRoundedBoxGeometry,
} from "./object.utils"
import { expect, test } from "bun:test"

test("rounded box edge vertices from adjacent faces coincide", () => {
  const geo = createRoundedBoxGeometry({
    width: 1.15,
    height: 1.15,
    depth: 1.15,
    rounding: 0.16,
  })
  const stride = geo.vertexStride
  const N = 10
  const faceVerts = (N + 1) * (N + 1)

  // +Z face (0) and +X face (2) share the edge at i=N on +Z / i varies on +X.
  // +Z corner(N, j) and +X corner(j matching y, …) — compare mid-edge j=N/2.
  const zFace = 0
  const xFace = 2
  const j = Math.floor(N / 2)
  const zIndex = (zFace * faceVerts + j * (N + 1) + N) * stride
  // +X face: corner(i,j) = [hx, -hy+…i, -hz+…j]; y matches +Z's y when i=j_z
  // +Z corner(N,j) y = -hy + 2*hy*j/N. On +X, i selects y: i=j.
  // +Z z=hz maps to +X's j where -hz+2*hz*j/N = hz → j=N.
  const xIndex = (xFace * faceVerts + N * (N + 1) + j) * stride

  const zx = geo.vertices[zIndex]!
  const zy = geo.vertices[zIndex + 1]!
  const zz = geo.vertices[zIndex + 2]!
  const xx = geo.vertices[xIndex]!
  const xy = geo.vertices[xIndex + 1]!
  const xz = geo.vertices[xIndex + 2]!

  expect(Math.hypot(zx - xx, zy - xy, zz - xz)).toBeLessThan(1e-5)
})

test("rounded box with zero rounding matches sharp extents", () => {
  const geo = createRoundedBoxGeometry({
    width: 2,
    height: 2,
    depth: 2,
    rounding: 0,
  })
  let maxAbs = 0
  for (let i = 0; i < geo.vertices.length; i += geo.vertexStride) {
    maxAbs = Math.max(
      maxAbs,
      Math.abs(geo.vertices[i]!),
      Math.abs(geo.vertices[i + 1]!),
      Math.abs(geo.vertices[i + 2]!),
    )
  }
  expect(maxAbs).toBeCloseTo(1, 5)
})

test("cube and rounded box triangles have outward CCW winding on all 6 faces", () => {
  for (const geo of [
    createCubeGeometry(1.2),
    createRoundedBoxGeometry({ width: 1.2, height: 1.2, depth: 1.2, rounding: 0.16 }),
  ]) {
    const { vertices, indices, vertexStride } = geo
    for (let i = 0; i < indices.length; i += 3) {
      const a = indices[i]! * vertexStride
      const b = indices[i + 1]! * vertexStride
      const c = indices[i + 2]! * vertexStride
      const e1x = vertices[b]! - vertices[a]!
      const e1y = vertices[b + 1]! - vertices[a + 1]!
      const e1z = vertices[b + 2]! - vertices[a + 2]!
      const e2x = vertices[c]! - vertices[a]!
      const e2y = vertices[c + 1]! - vertices[a + 1]!
      const e2z = vertices[c + 2]! - vertices[a + 2]!
      const cx = e1y * e2z - e1z * e2y
      const cy = e1z * e2x - e1x * e2z
      const cz = e1x * e2y - e1y * e2x
      const nx = vertices[a + 3]! + vertices[b + 3]! + vertices[c + 3]!
      const ny = vertices[a + 4]! + vertices[b + 4]! + vertices[c + 4]!
      const nz = vertices[a + 5]! + vertices[b + 5]! + vertices[c + 5]!
      expect(cx * nx + cy * ny + cz * nz).toBeGreaterThan(0)
    }
  }
})

test("object translation follows rotation/scale and affects perspective depth on both backends", () => {
  for (const zeroToOneDepth of [false, true]) {
    const base = {
      placement: { centerX: 0, centerY: 0, x: 0, y: 0, width: 800, height: 600, scale: 2, isVisible: true },
      canvas: { width: 800, height: 600 }, camera: { distance: 10 }, zeroToOneDepth,
    }
    const transform = { scale: 1, rotationX: 0.4, rotationY: 0.3, rotationZ: 0.2 }
    const before = computeObjectMatrices({ ...base, scratch: createObjectMatrixScratch(), transform })
    const after = computeObjectMatrices({ ...base, scratch: createObjectMatrixScratch(), transform: { ...transform, positionX: 3, positionY: 4, positionZ: 2 } })
    expect(Array.from(after.model.slice(0, 12))).toEqual(Array.from(before.model.slice(0, 12)))
    expect(Array.from(after.model.slice(12))).toEqual([3, 4, 2, 1])
    expect(after.mvp[15]).toBeCloseTo(8)
    expect(before.mvp[15]).toBeCloseTo(10)
    expect(after.mvp[12]).not.toBe(before.mvp[12])
  }
})
