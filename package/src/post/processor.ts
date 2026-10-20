declare const __SHOOOSH_GPU__: boolean;
declare const __SHOOOSH_GL__: boolean;
/**
 * createPostProcessor — backend-agnostic post chain. Looks live in examples/.
 *
 * How to use:
 *   const post = createPostProcessor()
 *   post.addFragmentEffect({
 *     fragmentShader: bloomEffect,        // GLSL applyEffect (WebGL2)
 *     fragmentShaderWgsl: bloomEffectWgsl, // WGSL applyEffect (WebGPU)
 *     uni: { value1: 0.75 },
 *   })
 *
 * Custom post is a **different contract** from `fsMain`:
 *   WebGL2  vec4 applyEffect(vec4 color, vec2 uv, vec2 resolution, vec4 uni[4])
 *   WebGPU  fn applyEffect(color: vec4f, uv: vec2f, resolution: vec2f, uni: Uni) -> vec4f
 * Injected: the scene texture (uTexture), resolution, time, delta, pass index,
 * uni, `frozen(uv)`: the frame held by `freeze()` (the live scene when none
 * is), screen-aligned like `color`, and `topUv(uv)`: top-origin screen
 * coordinates on both backends (GL passes run either way up).
 *
 * Freeze a frame for transitions: `await post.freeze()` holds the next
 * frame's scene; effects mix it with the live one; `post.release()` drops it.
 *
 * Overlay stage: items rendered with `{ overlay: true }` (persistent chrome)
 * are composited over the scene after the effects marked `beforeOverlay` and
 * before the rest; the frozen frame is the scene alone.
 *
 * No named package presets (bloom/bw/noise). Copy shaders from
 * examples/post-shaders.ts. `effects.custom` + createScene({ post }) is thin
 * sugar for the same author-supplied snippets.
 *
 * Docs: docs/site-patterns.md · skill shooosh-post · examples/grain-bloom.ts
 */

import { getDefaultEngine, type EnginePostFrame, type WebGLEngine } from "../engine/engine";
import type { RendererKind } from "../engine/capabilities";
import type { UniValues } from "../engine/uni";
import {
  createInternalEffect,
  type InternalEffect,
  type PostBackend,
  type FrozenRequest,
  type PostEffect,
  type PostEffectKind,
} from "./types";

export type { PostEffect, PostEffectKind } from "./types";

export type PostProcessorOptions = {
  /**
   * The engine to post-process. Defaults to the default engine (a Scene's,
   * or initEngine's); pass one created directly, like a DOM layer's
   * `layer.engine`.
   */
  engine?: WebGLEngine;
  /** Called at the start of every post frame; the return value is ignored. */
  onFrame?: (post: PostProcessor, frame: EnginePostFrame) => unknown;
};

export type FragmentEffectOptions = {
  id?: string;
  enabled?: boolean;
  /** GLSL `applyEffect` — used on the WebGL2 backend. */
  fragmentShader?: string;
  /** WGSL `applyEffect` — used on the WebGPU backend. */
  fragmentShaderWgsl?: string;
  passes?: number;
  /** Run before the overlay stage is composited (see PostEffect.beforeOverlay). */
  beforeOverlay?: boolean;
  textureUniforms?: PostEffect["textureUniforms"];
  uni?: UniValues;
};

export class PostProcessor {
  private effects: InternalEffect[] = [];
  private unsubscribe: (() => void) | null = null;
  private options: PostProcessorOptions;
  private backend: PostBackend | null = null;
  private backendKind: RendererKind | null = null;
  private loadingBackend: RendererKind | null = null;
  private failedBackends = new Set<RendererKind>();
  private destroyed = false;
  private engine: WebGLEngine | null;
  private frozen: FrozenRequest = { capture: false, active: false };
  private frozenWaiters: Array<() => void> = [];
  /** The backend has compiled everything the current effects need. */
  private warm = false;
  private readyCallbacks: Array<() => void> = [];

  constructor(options: PostProcessorOptions = {}) {
    this.options = options;
    const engine = options.engine ?? getDefaultEngine();
    this.engine = engine;
    if (!engine) {
      throw new Error(
        "PostProcessor requires an initialized engine. Create a Scene (or call initEngine) before adding post-processing.",
      );
    }
    // Subscribe once the backend chunk is in: a post subscriber routes the
    // scene through an offscreen target, so subscribing before the chain can
    // present would leave the canvas blank for those frames.
    const subscribe = () => {
      if (this.destroyed || this.unsubscribe) return;
      const start = () => {
        if (this.destroyed || this.unsubscribe) return;
        // Active only while there is something to do: an enabled effect, a
        // frame to freeze or hold, or programs still compiling. Otherwise
        // the engine draws straight to the canvas.
        this.unsubscribe = engine.onPostRender((frame) => this.onPostRender(frame), { active: () => this.needsFrames() });
        engine.requestFrame();
      };
      // Compiled first: the chain's first frame already composites
      // everything (scene, overlay, effects) instead of a partial picture.
      const prewarm = this.backend?.prewarm?.(engine, this.effects);
      if (prewarm) void prewarm.catch(() => {}).then(start);
      else start();
    };
    if (this.ensureBackend(engine.backend, subscribe)) subscribe();
  }

  addEffect(options: Partial<Omit<PostEffect, "id">> & { id?: string } = {}) {
    const effect = createInternalEffect(options);
    this.effects.push(effect);
    this.warm = false;
    this.engine?.requestFrame();
    return effect.id;
  }

  /** Whether the engine should route frames through the chain. */
  private needsFrames() {
    return !this.warm || this.frozen.capture || this.frozen.active || this.effects.some((effect) => effect.enabled);
  }

  addFragmentEffect(options: FragmentEffectOptions) {
    if (!options.fragmentShader?.trim() && !options.fragmentShaderWgsl?.trim()) {
      console.warn(
        "[post] addFragmentEffect needs fragmentShader (GLSL) and/or fragmentShaderWgsl (WGSL).",
      );
    }
    return this.addEffect({
      id: options.id,
      enabled: options.enabled ?? true,
      kind: "fragment",
      fragmentShader: options.fragmentShader,
      fragmentShaderWgsl: options.fragmentShaderWgsl,
      passes: options.passes ?? 1,
      beforeOverlay: options.beforeOverlay,
      textureUniforms: options.textureUniforms,
      uni: options.uni,
    });
  }

  updateEffect(id: string, next: Partial<Omit<PostEffect, "id">>) {
    const effect = this.effects.find((entry) => entry.id === id);
    if (!effect) return;
    effect.enabled = next.enabled ?? effect.enabled;
    if (next.uni) {
      effect.uniWatch.set(next.uni);
    }
    if (next.params) {
      effect.params = { ...effect.params, ...next.params };
    }
    let shaderChanged = false;
    if (typeof next.fragmentShader !== "undefined") {
      effect.fragmentShader = next.fragmentShader;
      shaderChanged = true;
    }
    if (typeof next.fragmentShaderWgsl !== "undefined") {
      effect.fragmentShaderWgsl = next.fragmentShaderWgsl;
      shaderChanged = true;
    }
    if (shaderChanged) {
      const hasFragment =
        Boolean(effect.fragmentShader?.trim()) ||
        Boolean(effect.fragmentShaderWgsl?.trim());
      effect.kind = hasFragment ? "fragment" : null;
      this.backend?.invalidate(effect.id);
      this.warm = false;
    }
    if (typeof next.beforeOverlay === "boolean") {
      effect.beforeOverlay = next.beforeOverlay;
    }
    if (typeof next.passes === "number") {
      effect.passes = Math.max(1, Math.floor(next.passes));
    }
    if (typeof next.textureUniforms !== "undefined") {
      effect.textureUniforms = next.textureUniforms;
      this.backend?.invalidate(effect.id);
    }
    this.engine?.requestFrame();
  }

  /**
   * Hold the next frame's scene as `frozen(uv)` for every effect (a page
   * transition freezes the outgoing page, then mixes it with the live one).
   * Resolves once captured.
   */
  freeze(): Promise<void> {
    this.frozen.capture = true;
    this.engine?.requestFrame();
    return new Promise((resolve) => this.frozenWaiters.push(resolve));
  }

  /** Drop the frozen frame: `frozen(uv)` samples the live scene again. */
  release() {
    this.frozen = { capture: false, active: false };
    for (const resolve of this.frozenWaiters.splice(0)) resolve();
    this.engine?.requestFrame();
  }

  setEffectUni(id: string, next: Partial<UniValues>) {
    const effect = this.effects.find((entry) => entry.id === id);
    if (!effect) return;
    effect.uniWatch.set(next);
  }

  removeEffect(id: string) {
    this.effects = this.effects.filter((entry) => entry.id !== id);
    this.backend?.invalidate(id);
  }

  clearEffects() {
    this.effects.forEach((effect) => {
      this.backend?.invalidate(effect.id);
    });
    this.effects = [];
  }

  destroy() {
    this.destroyed = true;
    for (const resolve of this.frozenWaiters.splice(0)) resolve();
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.effects = [];
    this.backend?.destroy();
    this.backend = null;
    this.backendKind = null;
  }

  /**
   * Loads the chain for the active backend. Returns null while the chunk is in
   * flight; the resolved import requests another frame.
   */
  private ensureBackend(kind: RendererKind, onReady?: () => void): PostBackend | null {
    if (this.backend && this.backendKind === kind) return this.backend;
    if (onReady) this.readyCallbacks.push(onReady);
    if (this.loadingBackend === kind || this.failedBackends.has(kind)) return null;

    if (this.backend) {
      this.backend.destroy();
      this.backend = null;
      this.backendKind = null;
    }
    this.loadingBackend = kind;
    const load =
      (typeof __SHOOOSH_GPU__ === "undefined" || __SHOOOSH_GPU__) && kind === "webgpu"
        ? import("./processor-webgpu").then((module) => module.createWebGpuPostBackend())
        : (typeof __SHOOOSH_GL__ === "undefined" || __SHOOOSH_GL__) ? import("./processor-webgl2").then((module) => module.createWebGl2PostBackend())
        : Promise.reject(new Error("Post backend is excluded from this build."));

    void load
      .then((backend) => {
        this.loadingBackend = null;
        if (this.destroyed) {
          backend.destroy();
          return;
        }
        this.backend = backend;
        this.backendKind = kind;
        for (const ready of this.readyCallbacks.splice(0)) ready();
        this.engine?.requestFrame();
      })
      .catch((error) => {
        this.loadingBackend = null;
        this.failedBackends.add(kind);
        console.warn(`[post] Failed to load the ${kind} post chain:`, error);
      });
    return null;
  }

  private onPostRender(frame: EnginePostFrame) {
    this.options.onFrame?.(this, frame);
    const backend = this.ensureBackend(frame.backend);
    if (!backend) return;
    const captured = backend.render(frame, this.effects, this.frozen);
    this.warm = backend.warm?.(this.effects) ?? true;
    // Warmed up with nothing enabled: one more frame lets the engine draw
    // straight to the canvas again.
    if (!this.needsFrames()) this.engine?.requestFrame();
    if (captured && this.frozen.capture) {
      this.frozen = { capture: false, active: true };
      for (const resolve of this.frozenWaiters.splice(0)) resolve();
    }
  }
}

export function createPostProcessor(options: PostProcessorOptions = {}) {
  return new PostProcessor(options);
}
