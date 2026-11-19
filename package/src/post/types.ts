/**
 * Shared post types + effect helpers. Not a public import.
 *
 * How to use: processor.ts owns the effect list and the public API; the backend
 * chunks (processor-webgl2 / processor-webgpu) implement PostBackend and receive
 * the resolved effect list once per frame.
 *
 * Looks (bloom, FXAA, grain, …) live in examples/post-shaders.ts — not here.
 *
 * Docs: docs/site-patterns.md · skill shooosh-post
 */

import type { EnginePostFrame, WebGLEngine } from "../engine/engine";
import { ensureWatchableUni, type UniValues, type UniWatchController } from "../engine/uni";

/** Only author-supplied `applyEffect` snippets — no named package presets. */
export type PostEffectKind = "fragment";

export type PostEffect = {
  id: string;
  enabled: boolean;
  kind?: PostEffectKind;
  /** Reserved for site tuning; fragment effects ignore this. */
  params?: Record<string, number>;
  /** GLSL `applyEffect` — WebGL2. */
  fragmentShader?: string;
  /** WGSL `applyEffect` — WebGPU. */
  fragmentShaderWgsl?: string;
  passes?: number;
  /**
   * Run on the scene before the engine's overlay stage is composited over it
   * (a page transition that must leave persistent chrome alone). Default
   * false: the effect sees the scene with the overlay.
   */
  beforeOverlay?: boolean;
  /**
   * Extra named textures the effect samples, on both backends. Each resolver
   * runs every frame, so it can follow a texture that changes (a simulation's
   * ping-pong). Return a `loadTexture` handle (`{ texture, gl }` on WebGL2,
   * `{ texture }` on WebGPU), or on WebGPU a view as `{ view }` (e.g.
   * `createCompute`'s `createPingPong().readView`). `null` = not ready: the
   * pass samples a transparent texel. WebGL2 declares `uniform sampler2D
   * <name>;`, WebGPU `texture_2d<f32>` at binding 5+ sampled with `uSampler`
   * (filterable formats; rgba32float needs float32-filterable).
   */
  textureUniforms?: Record<
    string,
    () => { texture?: unknown; view?: unknown; gl?: unknown } | null
  >;
  uni?: UniValues;
};

export type InternalEffect = Omit<PostEffect, "kind" | "params"> & {
  kind: PostEffectKind | null;
  params: Record<string, number>;
  uniWatch: UniWatchController;
};

/**
 * The frozen frame (`PostProcessor.freeze`): `capture` asks the backend to
 * copy this frame's scene into the persistent `uFrozen` texture; `active`
 * says one is held (otherwise `uFrozen` samples the live scene).
 */
export type FrozenRequest = { capture: boolean; active: boolean };

/** One backend's post chain. Loaded on demand by the PostProcessor facade. */
export type PostBackend = {
  /** Compile ahead of the first frame (optional), so subscribing never shows a partial chain. */
  prewarm?: (engine: WebGLEngine, effects: InternalEffect[]) => Promise<void>;
  /** Returns true when it captured the frozen frame this call. */
  render: (frame: EnginePostFrame, effects: InternalEffect[], frozen: FrozenRequest) => boolean;
  /** Drop cached programs for an effect whose shader changed or was removed. */
  invalidate: (id: string) => void;
  /** Every program these effects (and the chain's own passes) need is compiled. */
  warm?: (effects: InternalEffect[]) => boolean;
  destroy: () => void;
};

export function createEffectId() {
  return `post_${Math.random().toString(36).slice(2, 10)}`;
}

export function createInternalEffect(
  options: Partial<Omit<PostEffect, "id">> & { id?: string } = {},
): InternalEffect {
  const hasFragment =
    Boolean(options.fragmentShader?.trim()) ||
    Boolean(options.fragmentShaderWgsl?.trim());
  return {
    id: options.id ?? createEffectId(),
    enabled: options.enabled ?? true,
    kind: hasFragment || options.kind === "fragment" ? "fragment" : null,
    params: options.params ?? {},
    fragmentShader: options.fragmentShader,
    fragmentShaderWgsl: options.fragmentShaderWgsl,
    passes: Math.max(1, Math.floor(options.passes ?? 1)),
    beforeOverlay: Boolean(options.beforeOverlay),
    textureUniforms: options.textureUniforms,
    uni: options.uni,
    uniWatch: ensureWatchableUni(options.uni ?? {}),
  };
}
