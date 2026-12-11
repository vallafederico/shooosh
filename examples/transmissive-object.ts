import shellShader, { fragment } from "./transmissive-object.wgsl"
import coreShader from "./transmissive-object-core.wgsl"
import backdropShader from "./transmissive-object-backdrop.wgsl"
/**
 * Copy the sibling .wgsl shaders; use shooosh/build in your bundler.
 * Transmissive object — opaque internal hardware meshes inside a frosted,
 * refracting rounded cube, with drag-to-spin via createSpinner.
 *
 * How to use:
 *   createObject(null, {
 *     shape: { type: "roundedBox", width: 1.32, height: 1.32, depth: 1.32, rounding: 0.17 },
 *     transparent: true,
 *     transmission: true,
 *     cull: "back",
 *     shaders: shellShader,
 *   })
 *
 * value1 = canvas aspect; value2 = frost mip level (shell) or metallic (core);
 * value3 = emissive (core); value5..7 = RGB albedo (core).
 */

import { createObject, createCanvasScene as createScene } from "shooosh"
import { createSpinner } from "shooosh/utility"
import type { ExampleHandle, ExampleRunOptions, ExampleSpec } from "./types"

export { fragment }

type BoxPart = [cx: number, cy: number, cz: number, w: number, h: number, d: number]

/** Build an interleaved pos3 + nrm3 (stride 6) mesh from local-space boxes. */
function makeBoxCluster(parts: BoxPart[]): {
  vertices: Float32Array
  indices: Uint16Array
  vertexStride: 6
} {
  const vertices = new Float32Array(parts.length * 24 * 6)
  const indices = new Uint16Array(parts.length * 36)
  const faces: Array<{
    n: [number, number, number]
    corners: Array<[number, number, number]>
  }> = [
    { n: [0, 0, 1], corners: [[-1, -1, 1], [1, -1, 1], [1, 1, 1], [-1, 1, 1]] },
    { n: [0, 0, -1], corners: [[1, -1, -1], [-1, -1, -1], [-1, 1, -1], [1, 1, -1]] },
    { n: [1, 0, 0], corners: [[1, -1, 1], [1, -1, -1], [1, 1, -1], [1, 1, 1]] },
    { n: [-1, 0, 0], corners: [[-1, -1, -1], [-1, -1, 1], [-1, 1, 1], [-1, 1, -1]] },
    { n: [0, 1, 0], corners: [[-1, 1, 1], [1, 1, 1], [1, 1, -1], [-1, 1, -1]] },
    { n: [0, -1, 0], corners: [[-1, -1, -1], [1, -1, -1], [1, -1, 1], [-1, -1, 1]] },
  ]

  let vOffset = 0
  let iOffset = 0
  let baseVertex = 0

  for (const [cx, cy, cz, w, h, d] of parts) {
    const hx = w * 0.5
    const hy = h * 0.5
    const hz = d * 0.5
    for (const face of faces) {
      const [nx, ny, nz] = face.n
      for (const [sx, sy, sz] of face.corners) {
        vertices[vOffset++] = cx + sx * hx
        vertices[vOffset++] = cy + sy * hy
        vertices[vOffset++] = cz + sz * hz
        vertices[vOffset++] = nx
        vertices[vOffset++] = ny
        vertices[vOffset++] = nz
      }
      indices[iOffset++] = baseVertex
      indices[iOffset++] = baseVertex + 1
      indices[iOffset++] = baseVertex + 2
      indices[iOffset++] = baseVertex
      indices[iOffset++] = baseVertex + 2
      indices[iOffset++] = baseVertex + 3
      baseVertex += 4
    }
  }

  return { vertices, indices, vertexStride: 6 }
}

const BASE_PITCH = 0.34
const BASE_YAW = -0.52

export function run(canvas: HTMLCanvasElement, options: ExampleRunOptions = {}): ExampleHandle {
  const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)")
  const spinner = createSpinner({ element: canvas, inertia: !reducedMotion.matches })
  const previousTouchAction = canvas.style.touchAction
  const previousCursor = canvas.style.cursor
  canvas.style.touchAction = "none"
  canvas.style.cursor = "grab"

  const objects: ReturnType<typeof createObject>[] = []
  let disposed = false

  const chassisMesh = makeBoxCluster([
    [0, -0.15, 0, 0.84, 0.09, 0.84], // logic board PCB
    [-0.08, -0.02, 0.02, 0.36, 0.14, 0.36], // central silicon package
    [0, 0.05, -0.32, 0.62, 0.28, 0.18], // rear I/O housing
  ])
  const copperMesh = makeBoxCluster([
    [0, 0.05, 0.04, 0.6, 0.05, 0.58], // heatsink baseplate
    [-0.22, 0.23, 0.04, 0.055, 0.34, 0.54],
    [-0.075, 0.23, 0.04, 0.055, 0.34, 0.54],
    [0.075, 0.23, 0.04, 0.055, 0.34, 0.54],
    [0.22, 0.23, 0.04, 0.055, 0.34, 0.54],
  ])
  const accentMesh = makeBoxCluster([
    [0, -0.13, 0.43, 0.56, 0.065, 0.05], // front status bar
    [0.39, -0.09, 0, 0.05, 0.055, 0.5], // side bus strip
  ])

  let pitch = BASE_PITCH
  let yaw = BASE_YAW
  let aspect = 1

  const scene = createScene(canvas, {
    backend: options.backend ?? "auto",
    dpr: { max: 2 },
    clearColor: { r: 0.9, g: 0.9, b: 0.87, a: 1 },
    onInitError: options.onInitError,
    screen: {
      renderLayer: -10,
      shaders: backdropShader,
      uni: { value1: 1 },
      onFrame(self, frame) {
        const rotation = spinner.update(frame.delta / 1000)
        const cursor = rotation.dragging ? "grabbing" : "grab"
        if (canvas.style.cursor !== cursor) canvas.style.cursor = cursor
        pitch = BASE_PITCH + rotation.x
        yaw = BASE_YAW + rotation.y
        aspect = frame.canvas.width / Math.max(1, frame.canvas.height)
        self.setUni({ value1: aspect })
        if (rotation.dragging || rotation.moving) {
          scene.getEngine()?.requestFrame()
        }
      },
    },
  })

  const wake = () => scene.getEngine()?.requestFrame()
  const reset = () => {
    spinner.reset()
    wake()
  }
  canvas.addEventListener("dblclick", reset)
  canvas.addEventListener("pointerdown", wake)
  canvas.addEventListener("pointermove", wake)

  const ready = Promise.resolve(scene.getInitPromise() ?? Promise.resolve()).then(() => {
    if (disposed) return null
    const engine = scene.getEngine()
    if (!engine) return null

    const placement = { centerX: 0, centerY: 0, scale: 1.38 }
    const camera = { fov: 42, distance: 4.8 }

    const coreParts: Array<{
      mesh: ReturnType<typeof makeBoxCluster>
      albedo: [number, number, number]
      metallic: number
      emissive: number
    }> = [
      { mesh: chassisMesh, albedo: [0.11, 0.14, 0.17], metallic: 0.35, emissive: 0 },
      { mesh: copperMesh, albedo: [0.92, 0.48, 0.22], metallic: 0.88, emissive: 0.04 },
      { mesh: accentMesh, albedo: [0.85, 1.0, 0.24], metallic: 0.1, emissive: 0.72 },
    ]

    for (const part of coreParts) {
      const [r, g, b] = part.albedo
      objects.push(
        createObject(null, {
          shape: { type: "custom", ...part.mesh },
          placement,
          camera,
          cull: "back",
          shaders: coreShader,
          uni: {
            value2: part.metallic,
            value3: part.emissive,
            value5: r,
            value6: g,
            value7: b,
          },
          onFrame(self) {
            self.setTransform({ rotationX: pitch, rotationY: yaw })
          },
        }),
      )
    }

    // Outer frosted, refractive epoxy cube drawn in the transparent pass after
    // the opaque backdrop + internal hardware meshes are copied to uSceneColor.
    objects.push(
      createObject(null, {
        shape: {
          type: "roundedBox",
          width: 1.32,
          height: 1.32,
          depth: 1.32,
          rounding: 0.17,
        },
        placement,
        camera,
        transparent: true,
        transmission: true,
        cull: "back",
        shaders: shellShader,
        uni: { value1: 1, value2: 1.85 },
        onFrame(self) {
          self.setTransform({ rotationX: pitch, rotationY: yaw })
          self.setUni({ value1: aspect, value2: 1.85 })
        },
      }),
    )

    engine.requestFrame()
    return engine.backend
  })

  return {
    destroy() {
      disposed = true
      canvas.removeEventListener("dblclick", reset)
      canvas.removeEventListener("pointerdown", wake)
      canvas.removeEventListener("pointermove", wake)
      spinner.destroy()
      canvas.style.touchAction = previousTouchAction
      canvas.style.cursor = previousCursor
      for (const object of objects) object.destroy()
      objects.length = 0
      scene.destroy()
    },
    ready,
  }
}

export const transmissiveObject: ExampleSpec = {
  id: "transmissive-object",
  label: "Transmissive object",
  copy: "Opaque hardware core inside a frosted, refracting epoxy cube (transparent + transmission). Drag to spin; double-click to reset. Both backends.",
  pointer: true,
  fragment,
  run: (target, options) => run(target as HTMLCanvasElement, options),
}
