# Public API


**Unreleased shader migration:** WebGL2 now requires prepared `fragmentGlsl`. Use the [build-time shader pipeline](./shader-build.md) for compiler-free output, or import `compileShader` from `shooosh/compiler` and pass `shaders: compileShader(wgsl)` for inline strings.

[Documentation](./README.md)

Source of truth: [`package/index.ts`](../package/index.ts). This page is the human/agent summary after the WebGPU renderer.

## Choose a path

| Need | Call |
| --- | --- |
| Fullscreen fragment on its own canvas | `createScene(canvas, { screen })` |
| Page-behind canvas + DOM quads | `await acquireLayer()` then `createItem(el, …)` |
| WebGPU compute sim | `createCompute(engine)` — recipes (fluids, …) live in [`examples/`](../examples/README.md) |
| Post (bloom / grain / custom) | `createPostProcessor()` + example shaders (`fragmentShader` + `fragmentShaderWgsl`) |
| Which GPU am I on? | `await probeRenderer()` or `engine.backend` |
| Force a backend | `{ backend: "webgpu" \| "webgl2" }` — only that module graph; omit/`auto` picks best |

`acquireLayer()` / `probeRenderer()` / `createCompute()` return `null` when unavailable. Leave the page readable.

Site recipes (app-shell canvas, SSR init, Webflow, particles, MSDF): [site-patterns.md](./site-patterns.md). Library examples: [examples/](../examples/README.md). Bake font/icon atlases: [msdf.md](./msdf.md).

## Engine

```ts
const kind = await probeRenderer() // "webgpu" | "webgl2" | null

const engine = await createEngine(canvas, {
  backend: "auto", // default
  dpr: { max: 2 },
  clearColor: { r: 0, g: 0, b: 0, a: 0 },
})

engine.backend // "webgpu" | "webgl2"
engine.onRender((frame) => {
  frame.canvas
  frame.now
  frame.delta
  frame.backend
  // frame.gl is set only on WebGL2 — site code must not require it
})
```

`createEngine` and `acquireLayer` are **async**. `initEngine` sets the default engine used by `createScreen` / `createItem`.

**Backend import policy:** omit / `"auto"` probes WebGPU then WebGL2 (both chunks may load). `"webgpu"` / `"webgl2"` load only that stack and fail if unavailable (no silent fallback when forced).

Settle window: the loop stays hot for 250ms after the last dirty mark (scroll, pointer, `setUni`, `setTransform`, `requestFrame`).

## Lightweight canvas scene

`createCanvasScene(canvas, options)` owns an engine and optional screen without
full-scene conveniences. `scene.retain(resource)` transfers cleanup ownership.
Use standalone `createItem`, `createObject`, `createPostProcessor` and `loadTexture`
only when needed. Full `createScene` remains compatible. See [bundle setups](./bundle-setup.md).

## Scene / layer / item

```ts
import { compileShader } from "shooosh/compiler"

const scene = createScene(canvas, {
  backend: "auto",
  screen: {
    shaders: compileShader(wgsl),
    onFrame(self, frame) {
      self.setUni({ value1: frame.now * 0.001 })
    },
  },
})

const engine = await acquireLayer({ backend: "auto" })
if (!engine) return
const item = createItem(element, { shaders: compileShader(wgsl) })
// teardown:
item.destroy()
releaseLayer()
```

Scroll-tracked planes: see [`examples/scroll-cards.ts`](../examples/scroll-cards.ts) and [`examples/scroll-sections.ts`](../examples/scroll-sections.ts).

## Shaders

Author WGSL `fn fsMain`. See [shader-contract.md](./shader-contract.md).

```ts
import { convertWgslFragmentToGlsl, convertGlslFragmentToWgsl } from "shooosh/compiler"

convertWgslFragmentToGlsl(wgsl, { includeUv: true }) // WebGL fallback
convertGlslFragmentToWgsl(glsl)                     // port an escape-hatch shader
```

`#version 300 es` still compiles on WebGL2 only.

## WebGPU compute

```ts
const gpu = createCompute(engine) // null on WebGL2
if (!gpu) return

const pipe = gpu.createPipeline(wgsl, "pass")
const fields = gpu.createPingPong(w, h, "vel")
gpu.setOnCompute(({ encoder }) => {
  gpu.dispatch(encoder, pipe, w, h, [
    { binding: 0, resource: fields.readView },
    { binding: 1, resource: fields.writeView },
  ])
  fields.swap()
})
gpu.setOnDisplay(({ pass }) => { /* optional blit */ })
```

Helpers: `createPipeline`, `createDisplayPipeline`, `createPingPong`, `createStorageTexture`, `createUniformBuffer`, `writeBuffer`, `dispatch`, `requestFrame`, `destroy`.

**Fluids are not a package API.** Copy [`examples/fluid-sim.ts`](../examples/fluid-sim.ts) (pass loop) + [`examples/fluid-shaders.ts`](../examples/fluid-shaders.ts) (WGSL) and edit those. Demos: [`fluid-pointer`](../examples/fluid-pointer.ts), [`fluid-ambient`](../examples/fluid-ambient.ts).

## Post

Prefer `createPostProcessor().addFragmentEffect` with **author-owned** GLSL + WGSL from [`examples/post-shaders.ts`](../examples/post-shaders.ts) (bloom, FXAA, grain). There are **no** named package presets (`addBloomEffect` removed). Demo: [`grain-bloom`](../examples/grain-bloom.ts). Skill: `shooosh-post`.

`effects.custom({ fragmentShader, fragmentShaderWgsl })` + `createScene({ post })` remains thin sugar for the same snippets.

## Backend notes

The whole public API runs on both backends. Where they differ:

- `#version 300 es` fragments are a WebGL2 escape hatch. On WebGPU they are ignored with a warning and the default WGSL fragment is used, so author WGSL (or convert with `convertGlslFragmentToWgsl`).
- Post effects need `fragmentShaderWgsl` to run on WebGPU; a GLSL-only `applyEffect` is skipped with a warning. `textureUniforms` bind on both backends: WGSL gets each as `texture_2d<f32>` (binding 5+, sample with `uSampler`), GLSL as `uniform sampler2D`. On WebGPU a resolver may return `{ view }` (e.g. a `createCompute` ping-pong's `readView`, read every frame) or a `loadTexture` handle; use a filterable format (rgba16float, not rgba32float).
- `createParticles` draws `gl.POINTS` on WebGL2 and instanced quads on WebGPU (no `gl_PointSize` there); the disc falloff matches.
- `createObject` depth-tests against the engine depth buffer on both backends, defaults to `cull: "none"` (supports `"back" | "front" | "none"`), and supports transparent/transmissive passes; `shaders.fragmentGlsl` is WebGL2-only (WebGPU falls back to the default material when no WGSL `fragment` is given).
- `loadTexture` picks the backend from the running engine, so load textures **after** `createScene()` / `acquireLayer()` resolves. A WebGL2 handle passed to a WebGPU draw is ignored with a warning.
- Texture fit: `loadTexture(src, { fit: "cover" })` + `createItem` / `createScreen` `{ texture, textureFit }`. Sample with `fitUv(vUv)`. Helpers: `resolveTextureUvTransform`, `applyTextureUv`, `textureFitToUni` (packs value5–8).
- `loadTexture` does not flip by default — `vUv` is top-origin on both backends. Env/matcap maps (`dir.xy * 0.5 + 0.5`) use the same default upload.
- For SVG URLs, `loadTexture(src, { svgRasterSize: 512 })` rasterizes the vector with a 512-pixel long edge, preserving aspect ratio (capped at 4096). This option does not resample raster images. Use a resolution appropriate to displayed size and device pixel ratio.
- `createMouseTrail().getTextureHandle()` is shaped like a `loadTexture()` result on both backends — pass it straight to `createItem({ texture })`. The trail reallocates with the canvas, so re-read the handle after a resize.

## Node / Bun — `shooosh/msdf`

Not exported from the browser entry. Needs optional `sharp` (icons) and `msdf-bmfont-xml` (fonts).

```ts
import { generateMsdf, generateFontAtlas, generateIconSdf } from "shooosh/msdf"

await generateMsdf(["fonts", "icons"], { outDir: "public/msdf" })
// CLI: pnpm msdf -- fonts/Inter.ttf icons/ --out public/msdf
```

| | |
| --- | --- |
| `generateFontAtlas` | TTF/OTF → atlas PNG + bmfont JSON (`fieldType: "sdf"` default) |
| `generateIconSdf` | SVG/PNG → single-channel SDF PNG + `{ type, width, height, spread }` |
| `generateMsdf` | walk files/dirs; writes `outDir/fonts` + `outDir/icons` |
| `alphaToSdf` | RGBA alpha → 0.5-at-edge distance field |

Full flags and defaults: [msdf.md](./msdf.md).

## Errors

| Error | When |
| --- | --- |
| `GpuUnavailableError` | Neither backend can start (`createEngine`) |
| `WebGLUnavailableError` | WebGL2 context failed |
| `ShaderCompileError` | Program compile/link failed (WebGL helper) |

Failed shader compile must not unmount the canvas.


### Object world translation (unreleased)

`createObject` options and `object.setTransform` accept `positionX`, `positionY`
and `positionZ`, defaulting to zero. These are world-space coordinates applied
after scale and rotation (`T × Rz × Ry × Rx × S`), before the camera projection,
on WebGL2 and WebGPU. They differ from the NDC `placement.centerX/centerY` offsets.
Changed position setters request a frame; non-finite setter values are ignored.
See the [Rapier 3D recipe](../examples/physics.md) for body/quaternion mapping.

Optional quaternion/pose helpers live in [`shooosh/utils`](./utils.md), imported
explicitly; the root and DOM renderer do not depend on them.

### Transparent and transmissive objects

`createObject` accepts four rendering options on both WebGPU and WebGL2:

| Option | Type | Default | Meaning |
| --- | --- | --- | --- |
| `transparent` | `boolean` | `false` (`true` when `transmission` is set) | Enables premultiplied-alpha blending (`ONE`, `ONE_MINUS_SRC_ALPHA`), disables depth writes (keeps depth testing), and moves the object to the transparent phase. |
| `depthWrite` | `boolean` | `!transparent` | Explicitly override depth-buffer writes. |
| `cull` | `ObjectCullMode` (`"back" \| "front" \| "none"`) | `"none"` | Triangle face culling mode. |
| `transmission` | `boolean` | `false` | Copies the opaque scene color once per frame before transparent objects draw, generates a full mip chain (lazy-loaded on WebGPU), and binds it as `uSceneColor` (+ mipmap-filtered sampler) for frosted/refractive shaders. Zero runtime or mip-generator bundle cost when unused. |

Transparent and transmissive objects draw in the transparent phase **after all
opaque scene subscribers regardless of `layer`** (overlay subscribers with
`overlay: true` still draw last). Within the transparent phase, objects are
sorted back-to-front by a coarse `positionZ` depth heuristic
(`positionZ - camera.distance` when the camera is enabled, otherwise
`positionZ`; ties preserve insertion order).

Object fragments receive `vScreenUv` (top-origin), `vWorldPos`, and `vViewDir`
alongside `vNormal` and `vUv`, and can sample `uSceneColor` with
`textureSample` or `textureSampleLevel` (translated to `textureLod` on WebGL2).
See [shader-contract.md](./shader-contract.md#objects-createobject) and
[`examples/transmissive-object.ts`](../examples/transmissive-object.ts).

### `loadGlb` / `parseGlb`

`loadGlb(url, options?)` / `parseGlb(data, options?)` decodes glTF 2.0 geometry
(positions, normals, `TEXCOORD_0`, and indices — including
`KHR_mesh_quantization` `int8`/`uint8`/`int16`/`uint16` normalized or
unnormalized attributes and `uint8` indices), walks the default glTF scene's
node hierarchy to bake node transforms into each emitted `GlbMesh` (updating
normals via inverse-transpose and flipping winding on negative-scale mirrors),
and exposes `meshIndex`, `materialIndex`, `materialName`, and `name` so callers
can group instances or map glTF materials to opaque vs. transparent/transmissive
`createObject` passes. Pass `{ bakeTransforms: false }` to skip scene traversal
and emit `json.meshes` directly in raw mesh order.

## Optional model and rig workflows

Use the [agent entry guide](./agent-usage.md) to select `shooosh-model/node`,
`shooosh-model/shooosh` or `shooosh/rig`. The [rig API](./rig.md) provides bone
references, explicit animation sampling and palettes independently of the
renderer. Model import, texture conversion and rig extraction run on Node.
These opt-in additions require shooosh 0.0.7 and shooosh-model 0.1.0; validate installed exports before use.

For SDF/MSDF and other numeric image textures, use
`loadTexture(url, { data: true })`. This disables decode color conversion and
alpha premultiplication, preserving RGB distance channels on both backends.
Prefer original PNG URLs: RGB information already lost in a premultiplied canvas
or caller-created bitmap cannot be recovered. Ordinary artwork keeps the normal
premultiplied-alpha upload. `flipY` applies exactly once on either backend.

Engine `clearColor` takes straight RGBA; the renderer premultiplies RGB by alpha
when clearing its target. RGB supplied with zero alpha therefore clears to
transparent black without a colored fringe.

For small mirrored text/icons or post-processing, `dpr: { scale: 2 }` renders at
2× device DPR before display downsampling. Default scale is 1; optional `max`
caps the scaled density. Browser zoom updates the density. Both backends limit
canvas dimensions to supported texture/renderbuffer sizes while preserving
aspect. A scale of 2 costs roughly four times as many framebuffer pixels; use it
selectively, not as a default for every effect.
