# Changelog

All notable changes to [shooosh](https://www.npmjs.com/package/shooosh) are documented here.

Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).
Versions follow [SemVer](https://semver.org/).

## [Unreleased]

## [0.0.12] — 2026-12-11

### Added

- Transparent and transmissive `createObject` passes on both WebGPU and WebGL2:
  - `transparent`, `depthWrite`, `cull` (`"back" | "front" | "none"`, exported
    as `ObjectCullMode`), and `transmission` options on `ObjectOptions`.
  - Per-frame opaque scene color snapshot with full mipmap chain bound as
    `uSceneColor` (`@binding(4)` on WebGPU, texture unit 2 on WebGL2) whenever
    at least one transmissive object is subscribed — zero runtime or
    mip-generator bundle cost when unused.
  - Built-in object fragment inputs `vScreenUv` (top-origin), `vWorldPos`, and
    `vViewDir` on both backends, plus `uViewport` / `uCameraPos` for raw
    `fragmentGlsl` parity on WebGL2.
  - `textureSampleLevel(tex, sampler, uv, lod)` translation to `textureLod` in
    `convertWgslFragmentToGlsl` (with top-origin `vScreenUv` support).
  - Transparent phase renders after opaque scene subscribers, sorted
    back-to-front by coarse `positionZ` depth, with premultiplied-alpha
    blending (`ONE`, `ONE_MINUS_SRC_ALPHA`).
- `loadGlb` / `parseGlb` enhancements:
  - `KHR_mesh_quantization` support (`BYTE`, `UNSIGNED_BYTE`, `SHORT`,
    `UNSIGNED_SHORT`, normalized or unnormalized) and `UNSIGNED_BYTE` indices.
  - Scene/node hierarchy traversal baking node transforms into vertices
    (inverse-transpose normals and winding flip on negative-determinant
    mirrors), opt-out via `{ bakeTransforms: false }` (`LoadGlbOptions`).
  - Primitive metadata on `GlbMesh`: `meshIndex`, `materialIndex`,
    `materialName`, and `name`.
- `transmissive-object` example (frosted refractive shell over opaque inner
  core and backdrop) and `harness/transmissive.html` verification page.

### Changed

- `loadGlb` / `parseGlb` now emit one `GlbMesh` per scene node mesh instance
  with node transforms baked by default (pass `{ bakeTransforms: false }` for
  raw `json.meshes` order).

### Fixed

- WebGL2 `createObject` now restores blend, `depthMask`, `CULL_FACE`, and bound
  texture units after drawing transparent or culled meshes, and `webgl2-engine`
  resets `depthMask(true)` before clearing depth each frame.

## [0.0.11] — 2026-11-19

### Added

- WebGPU post: `textureUniforms` are bound. Each name becomes a
  `texture_2d<f32>` at binding 5, 6, … (sample it with `uSampler`), so an
  effect can read a simulation, a mask or a second image on WebGPU too, as it
  already could on WebGL2. A resolver runs every frame and may return
  `{ view }` (a `createCompute` ping-pong's `readView`), a `loadTexture`
  handle, or a texture; `null` samples a transparent texel. Filterable
  formats only (rgba32float needs `float32-filterable`).
- Overlay stage: render subscribers with `overlay: true` (DOM bindings inside
  `[data-sh-overlay]`) draw into their own target, composited after effects
  marked `beforeOverlay` and before the rest. Persistent chrome stays out of
  frozen frames and transitions, yet under later effects.
- `EngineOptions.antialias` (WebGL2 canvas MSAA, default true). The DOM
  layer turns it off: its glyphs and boxes antialias themselves.
- `createPostProcessor({ engine })`: post-process an engine created directly,
  like a DOM layer's `layer.engine` (full-screen effects over GPU-drawn
  pages).
- `post.freeze()` / `post.release()`: hold a frame's scene as `frozen(uv)` in
  every effect (both backends), for transitions that mix the outgoing frame
  with the live one. `topUv(uv)` gives top-origin screen coordinates in any
  pass (WebGL2 passes run either way up).
- The post chain subscribes once its backend is loaded, presents the raw
  scene while WebGL2 shaders compile, and compiles disabled effects ahead
  (WebGPU): adding post never blanks the canvas, enabling an effect never
  waits on a compile.

### Changed

- Post subscribers can sit frames out (`onPostRender(cb, { active })`); the
  post chain does whenever no effect is enabled, nothing is frozen and its
  programs are compiled. Those frames render straight to the canvas in one
  pass instead of three (scene and overlay targets plus the present pass).
- DOM text runs take their geometry from the layer's tracker (whole box,
  unclipped) instead of a getBoundingClientRect per run per frame; draw
  callbacks only touch paint and state on the first draw; clip geometry is
  written in place. Scrolling the GA homepage at 6x CPU throttle: script
  502 -> ~175 ms, task 1072 -> ~645 ms.

### Fixed

- Media textures outlive their bindings by 2 s (`createResourceCache`
  `graceMs`): an image re-marked or remounted picks its texture back up
  instead of decoding and uploading again (a logo dropped for one frame could
  stay "preparing", the browser's copy showing).
- MSDF glyph coverage is box-filtered from four sub-pixel samples on both
  backends: strokes thinner than a pixel no longer render up to 7% heavier
  than the browser's own text at 1×.
- DOM text on WebGL2 no longer renders ~5% lighter than on WebGPU (the
  canvas MSAA resolve thinned the glyphs).
- DOM bindings stay on the GPU through restyles (class toggles while
  scrolling, resizes, fades): the native paint shown for the style read is
  hidden again for unchanged bindings, on screen or off, instead of only
  once each draws again on screen.

## [0.0.10] — 2026-10-20

### Added

- DOM `text()`: italic faces (`DomFontSource.style`), `text-transform`
  (uppercase, lowercase, capitalize across inline boundaries), translucent
  text colour and ancestor opacity folded into text and box alpha.
- Font faces resolve by CSS Fonts 4 weight matching (`matchFontWeight`), so
  `<strong>` at 700 draws with a 600 face like the browser does.
- MSDF glyphs `setPaint(color?, alpha?)`: fades and tints without a rebuild;
  the DOM layer uses it for paint-only changes.

### Fixed

- DOM text baselines match native text to the device pixel: the ascent is
  measured at the device size (Blink rounds metrics after the device scale
  factor) and baselines snap to device pixels.
- Colours in any CSS syntax (`oklab()`, `color-mix()`, …) resolve through a
  1×1 canvas instead of failing with "Text color could not be read".
- Items request a frame only when a uniform actually changes: an idle DOM
  layer no longer renders every frame.

## [0.0.9] — 2026-10-20

### Added

- Item `maps`: named extra textures (`{ uDepth: tex | null }`) sampled next to `uTexture` on both backends, filled or swapped later with `item.setMap(name, tex)` without recompiling. `ItemMaps` type export; `harness/maps.html` check.
- `createDomLayer().scan()` page mode: bind marked `img[data-sh-media]`,
  `[data-sh-bind]`, `[data-sh-box]` and `[data-sh-text]` descendants. Unmarked HTML
  stays native; this is not HTML capture.
- `createDomLayer().box()` solid fill + radii (hides only box paint) and
  `text()` MSDF from live DOM ranges with an explicit `fonts` atlas registry.

### Fixed

- MSDF glyphs decode the median of the RGB distance channels correctly on both
  renderers (corners and tight curves no longer break: holes in "a"/"e").

### Changed

- Bundle budgets for the DOM entry (18 kB gzip) and DOM + full scene (30 kB)
  now account for `box()`, `text()` and `scan()`.

## [0.0.7] — 2026-09-09

### Added

- Optional, tree-shakeable `shooosh/rig` bone references, poses, animation sampling, sockets and skin matrices.
- Separate `shooosh-model` 0.1.0 CLI/Node package for model conversion, inspection, light edits, compression, texture optimization and original/converted previews.
- Cloud fly-through, raymarched lighting, textured car and interactive rig examples, now hosted at `/examples`.
- Agent usage guides and hosted machine-readable documentation.
- Adversarial model/texture tests and browser boundary audits. Existing core JavaScript and consumer bundle sizes are unchanged.

## [0.0.6] — 2026-09-09

### Added

- Rapier physics examples for piles, pendulums and 3D rigid bodies, with copy guides.
- Optional `shooosh/utils` transform and camera helpers, plus object position updates.
- Reproducible bundle audits and README size comparisons against OGL and Three.js,
  covering WebGL2, WebGPU and all published shooosh build formats.
- Backend-only `shooosh/webgl2` and `shooosh/webgpu` entries with matching DOM entries
  and shader targets; default remains dual-backend.
- Lightweight `createCanvasScene` with explicit resource cleanup via `retain`.
  Existing full scene conveniences remain available through `createScene`.
- Production shader comment/whitespace minification and a Bun `.wgsl` transform.
  Example shaders now use build imports, including generated fabric variants.
- Build-time WGSL fragment artifacts through `shooosh/build`, a Vite/Rollup plugin
  and the `shooosh-shader` CLI. Built-in DOM image and gradient shaders are precompiled.
- Explicit optional `shooosh/compiler` for dynamic shader strings and conversion tools.

### Changed

- **Migration required:** runtime renderers no longer translate WGSL into GLSL.
  Supply prepared shader pairs for WebGL2 or explicitly call `compileShader`.
  Converters moved out of the root export. See [shader migration](./docs/shader-build.md).


## [0.0.5] — 2026-09-08

### Added

- Optional `shooosh/dom` entry for cached DOM shader bindings and image enhancement,
  explicit engine ownership, native fallback, and shared image resource cleanup.
- Optional `shooosh/utility` entry with renderer-independent drag rotation and
  release inertia through `createSpinner`.
- Refractive glass example with drag interaction and a procedural backdrop.
- **WIP** fabric/sheen, subsurface scattering and screen-space ambient occlusion
  demos, marked experimental in the gallery and guides. SSS and SSAO require
  WebGPU; WebGL2 shows an explicit fallback.
- DOM integration lab with a real-input-backed canvas painting prototype. The
  input remains source-only and is not a public HTML capture or input mirror API.
- Production runtime and published-package smoke harnesses, consumer bundle
  budgets under Bun and Vite, and material shader/isolation checks.
- Agent copy guide covering dependencies, mount targets, backend limits and
  cleanup, with updated agent entry points and setup documentation.

### Fixed

- Unused primitive factories disappear from consumer bundles. Minified ESM/CJS
  preserve purity annotations; package side-effect metadata retains intentional
  global initialization. The measured capability-probe fixture is 93% smaller.
- DOM bindings sample nested scroll offsets during rendering without repeatedly
  measuring element bounds.
- Unchanged DOM maintenance scans no longer wake rendering. Changed CSS, sources,
  geometry, clipping ancestry and ordering still invalidate the adapter.
- The input prototype caches geometry, reuses bitmap allocations and schedules
  caret transitions instead of polling every 100 ms. Offscreen caret work pauses;
  low-frequency layout/font repair detects CSSOM changes.
- WebGPU items use an explicit bind layout so fragments that do not read uniforms
  can render correctly.

## [0.0.4] — 2026-08-31

### Fixed

- WebGL `loadTexture` no longer flips canvases and MSDF atlases by default (decode-time `flipY` regressed vs the old ignored `UNPACK_FLIP_Y` path).

### Added

- [`examples/fxaa.ts`](examples/fxaa.ts) — standalone FXAA harness demo (`?demo=fxaa`).

## [0.0.3] — 2026-08-28

Version bump; no API changes vs `0.0.2`.

## [0.0.2] — 2026-08-28

First release of the full dual-backend surface after the WebGPU-first merge.

### Added

- **WebGPU default, WebGL2 fallback** — same `createScene` / `createItem` / `acquireLayer` / `createObject` / `createParticles` / `createMsdfGlyphs` API on both backends; `probeRenderer()` reports which one won
- **`createCompute`** (WebGPU) — pipelines, ping-pong, frame hooks; fluid recipes live in `examples/`
- **Post stack** — fragment-only `createPostProcessor().addFragmentEffect({ fragmentShader, fragmentShaderWgsl })`; looks (bloom, FXAA, grain) ship in `examples/post-shaders.ts`
- **Textures** — `loadTexture`, `resolveTextureUvTransform` / `applyTextureUv` / `textureFitToUni`, optional `textureFit` on items (`cover` | `contain` | `fill`)
- **PBR / env maps** on `createObject` (both backends), GLB load via `loadGlb`
- **MSDF text + icon SDFs** — runtime glyphs + Node/Bun `shooosh/msdf` / `pnpm msdf`
- **Mouse trail** on both backends
- **Examples catalog** — plasma, noise, SDF, fluid, scroll, cards, textured planes/items, objects, particles, MSDF, post
- **Agent docs** — `llms.txt`, `agents.md`, `docs/`, Cursor skills (WGSL ↔ GLSL, site / item / post / MSDF / examples)

### Changed

- **WGSL-first** — author `fn fsMain() -> vec4f`; GLSL 300 es remains a WebGL2 escape hatch
- Public API slimmed: no named post presets (`effects.bloom` / `noise` removed); no magic looks in the package
- Failed shader compile keeps the last good program and surfaces the log — never blanks the page

### Removed

- Package-level bloom / noise post builtins (use example shaders instead)

## [0.0.1] — 2026-08-27

Initial publish: package name **`shooosh`**, ESM / CJS / IIFE builds, early WebGL2-oriented site mounts (`createScene`, `acquireLayer`, `createItem`), harness + docs scaffolding.

---

[0.0.5]: https://github.com/vallafederico/shooosh/compare/v0.0.4...v0.0.5
[0.0.4]: https://github.com/vallafederico/shooosh/compare/v0.0.3...v0.0.4
[0.0.3]: https://github.com/vallafederico/shooosh/compare/v0.0.2...v0.0.3
[0.0.2]: https://github.com/vallafederico/shooosh/compare/v0.0.1...v0.0.2
[0.0.1]: https://github.com/vallafederico/shooosh/releases/tag/v0.0.1
