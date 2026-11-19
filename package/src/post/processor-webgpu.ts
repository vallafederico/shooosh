/**
 * WebGPU post chain. Not a public import — loaded by createPostProcessor.
 *
 * How to use: PostProcessor dynamic-imports this when `frame.backend` is
 * `"webgpu"`. Effects are WGSL, mirroring the GLSL contract:
 *
 *   fn applyEffect(color: vec4f, uv: vec2f, resolution: vec2f, uni: Uni) -> vec4f
 *
 * Injected: `uTexture` / `uSampler` (the previous pass), `uUni` (values0..3 plus
 * resolution / time / delta / passIndex) and `frozen(uv)` (the frame held by
 * `freeze()`, else the live scene). Sample with
 * `textureSample(uTexture, uSampler, uv)`. An effect's `textureUniforms` are
 * declared as `texture_2d<f32>` at bindings 5+ under their names and sampled
 * with the same `uSampler` (so filterable formats: rgba8, rgba16float, …; an
 * rgba32float texture needs the device's float32-filterable feature). `uv` is top-origin and screen-aligned,
 * so no flips are needed anywhere in the chain.
 *
 * Ping-pong targets use the canvas format, so one pipeline format covers the
 * intermediate passes and the final present. While pipelines compile (or if the
 * copy pipeline fails) the scene is copied straight to the canvas — never blank.
 *
 * Docs: docs/site-patterns.md · skill shooosh-post · examples/post-shaders.ts
 */

import type { EnginePostFrame, WebGLEngine, WebGpuRenderTarget } from "../engine/engine";
import { getGpuInternals } from "../engine/gpu-internals";
import {
  getGpuPostFrame,
  GPU_BUFFER_USAGE,
  GPU_SHADER_STAGE,
  GPU_TEXTURE_USAGE,
  type GpuBindGroup,
  type GpuBuffer,
  type GpuCommandEncoder,
  type GpuDevice,
  type GpuRenderPipeline,
  type GpuSampler,
  type GpuTexture,
  type GpuTextureView,
} from "../engine/gpu-api";
import { compileGpuPipeline, type GpuProgram } from "../shaders/gpu-compile";
import { createLinearClampSampler, wgslFullscreenPreamble } from "./gpu-util";
import type { FrozenRequest, InternalEffect, PostBackend } from "./types";

/** uni (4 × vec4f) + resolution/time/delta/passIndex, padded to 16 bytes. */
const UNIFORM_FLOATS = 24;
const UNIFORM_BYTES = UNIFORM_FLOATS * 4;

const POST_PREAMBLE = `struct Uni {
  values0: vec4f,
  values1: vec4f,
  values2: vec4f,
  values3: vec4f,
  resolution: vec2f,
  time: f32,
  delta: f32,
  passIndex: f32,
}

${wgslFullscreenPreamble("uTexture")}
@group(0) @binding(3) var uFrozen: texture_2d<f32>;
@group(0) @binding(4) var uOverlay: texture_2d<f32>;

/** The frame held by \`freeze()\` (the live scene when none is), screen-aligned. */
fn frozen(uv: vec2f) -> vec4f {
  return textureSample(uFrozen, uSampler, uv);
}

/** The engine's overlay stage (transparent when there is none). */
fn overlay(uv: vec2f) -> vec4f {
  return textureSample(uOverlay, uSampler, uv);
}

/** \`uv\` as top-origin screen coordinates (already so on WebGPU). */
fn topUv(uv: vec2f) -> vec2f {
  return uv;
}
`;

const POST_ENTRY = `
@fragment
fn fsEntry(in: VsOut) -> @location(0) vec4f {
  let color = textureSample(uTexture, uSampler, in.uv);
  return applyEffect(color, in.uv, uUni.resolution, uUni);
}
`;

/** First binding of an effect's own textures (`textureUniforms`), after the fixed five. */
export const POST_EXTRA_TEXTURE_BINDING = 5;

/**
 * Wrap a WGSL `applyEffect` into a full post pass module. `textureNames` are
 * the effect's `textureUniforms` keys, in order: each becomes a
 * `texture_2d<f32>` at binding 5, 6, … that the effect samples with `uSampler`.
 */
export function wrapWgslPostEffect(source: string, textureNames: readonly string[] = []) {
  const stripped = source.replace(/\r/g, "").replace(/@fragment\s+/g, "");
  const extras = textureNames
    .map((name, index) => `@group(0) @binding(${POST_EXTRA_TEXTURE_BINDING + index}) var ${name}: texture_2d<f32>;`)
    .join("\n");
  return `${POST_PREAMBLE}${extras ? `${extras}\n` : ""}${stripped}\n${POST_ENTRY}`;
}

/**
 * What a `textureUniforms` resolver may return on WebGPU: a texture view
 * (`{ view }`, e.g. a compute ping-pong's `readView`, read again every frame),
 * a texture (`{ texture }` with `createView`, e.g. `loadTexture`'s handle), or
 * a texture object itself. `null` (not ready) and WebGL2 handles resolve to
 * `null`, and the pass samples a transparent texel instead.
 */
export function resolvePostTextureView(
  handle: unknown,
  views: WeakMap<object, GpuTextureView>,
): GpuTextureView | null {
  if (!handle || typeof handle !== "object") return null;
  const record = handle as { view?: unknown; texture?: unknown; gl?: unknown; createView?: unknown };
  if (record.view && typeof record.view === "object") return record.view as GpuTextureView;
  if (record.gl) return null;
  const texture =
    typeof record.createView === "function"
      ? record
      : record.texture && typeof (record.texture as { createView?: unknown }).createView === "function"
        ? (record.texture as object)
        : null;
  if (!texture) return null;
  let view = views.get(texture);
  if (!view) {
    view = (texture as { createView: () => GpuTextureView }).createView();
    views.set(texture, view);
  }
  return view;
}

/** The overlay stage over its input (premultiplied \`over\`). */
const OVERLAY_EFFECT = `fn applyEffect(color: vec4f, uv: vec2f, resolution: vec2f, uni: Uni) -> vec4f {
  let o = overlay(uv);
  return o + color * (1.0 - o.a);
}
`;

/** Pass-through plumbing when the chain has no author effects yet. */
const COPY_EFFECT = `fn applyEffect(color: vec4f, uv: vec2f, resolution: vec2f, uni: Uni) -> vec4f {
  return color;
}
`;

type PingPongTarget = {
  texture: GpuTexture;
  view: GpuTextureView;
};

type ResolvedPass = {
  effect: InternalEffect | null;
  pipeline: GpuRenderPipeline;
  passIndex: number;
  key: string;
  textureNames: readonly string[];
};

type PostLayout = { bindGroupLayout: unknown; pipelineLayout: unknown };

/** Bind groups kept before the cache starts over (views that keep changing). */
const MAX_BIND_GROUPS = 256;

class WebGpuPostBackend implements PostBackend {
  private device: GpuDevice | null = null;
  private format = "";
  private bindGroupLayout: unknown = null;
  private pipelineLayout: unknown = null;
  /** Layouts for effects with N own textures, keyed by N (0 is the base layout). */
  private layouts = new Map<number, PostLayout>();
  private textureViews = new WeakMap<object, GpuTextureView>();
  private viewIds = new WeakMap<object, number>();
  private nextViewId = 1;
  private emptyTexture: GpuTexture | null = null;
  private emptyView: GpuTextureView | null = null;
  private sampler: GpuSampler | null = null;
  private corePrograms = new Map<string, GpuProgram>();
  private effectPrograms = new Map<string, GpuProgram>();
  private failedEffects = new Set<string>();
  private targets: PingPongTarget[] = [];
  private targetWidth = 0;
  private targetHeight = 0;
  private uniformBuffers = new Map<string, GpuBuffer>();
  private bindGroups = new Map<string, GpuBindGroup>();
  private scratch = new Float32Array(UNIFORM_FLOATS);
  private warnedOnce = new Set<string>();
  private lastSceneView: unknown = null;
  private lastOverlayView: unknown = null;
  private frozenTarget: (PingPongTarget & { width: number; height: number }) | null = null;
  /** Bumped per capture: bind groups that sample the frozen frame key on it. */
  private frozenGeneration = 0;

  invalidate(id: string) {
    this.failedEffects.delete(id);
    this.effectPrograms.get(id)?.destroy();
    this.effectPrograms.delete(id);
    for (const key of [...this.bindGroups.keys()]) {
      if (key.startsWith(`${id}:`)) this.bindGroups.delete(key);
    }
    for (const [key, buffer] of [...this.uniformBuffers.entries()]) {
      if (!key.startsWith(`${id}:`)) continue;
      buffer.destroy();
      this.uniformBuffers.delete(key);
    }
  }

  warm(effects: InternalEffect[]) {
    if (!this.corePrograms.get("copy")?.poll() || !this.corePrograms.get("overlay")?.poll()) return false;
    return effects.every((effect) =>
      effect.kind !== "fragment" || this.failedEffects.has(effect.id) || Boolean(this.effectPrograms.get(effect.id)?.poll()));
  }

  destroy() {
    for (const program of this.corePrograms.values()) program.destroy();
    for (const program of this.effectPrograms.values()) program.destroy();
    this.corePrograms.clear();
    this.effectPrograms.clear();
    for (const buffer of this.uniformBuffers.values()) buffer.destroy();
    this.uniformBuffers.clear();
    this.releaseTargets();
    this.frozenTarget?.texture.destroy();
    this.frozenTarget = null;
    this.bindGroups.clear();
    this.failedEffects.clear();
    this.warnedOnce.clear();
    this.device = null;
    this.sampler = null;
    this.bindGroupLayout = null;
    this.pipelineLayout = null;
    this.layouts.clear();
    this.textureViews = new WeakMap();
    this.emptyTexture?.destroy();
    this.emptyTexture = null;
    this.emptyView = null;
  }

  private warnOnce(key: string, message: string) {
    if (this.warnedOnce.has(key)) return;
    this.warnedOnce.add(key);
    console.warn(message);
  }

  private releaseTargets() {
    for (const target of this.targets) target.texture.destroy();
    this.targets = [];
    this.targetWidth = 0;
    this.targetHeight = 0;
  }

  private ensureDevice(device: GpuDevice, format: string) {
    if (this.device === device && this.format === format) return;
    // First frame, or the device changed under us — rebuild everything.
    this.destroy();
    this.device = device;
    this.format = format;
    // The fullscreen layout plus the frozen frame at binding 3.
    this.bindGroupLayout = device.createBindGroupLayout({
      label: "post-bind-layout",
      entries: [
        { binding: 0, visibility: GPU_SHADER_STAGE.FRAGMENT, buffer: { type: "uniform" } },
        { binding: 1, visibility: GPU_SHADER_STAGE.FRAGMENT, sampler: { type: "filtering" } },
        { binding: 2, visibility: GPU_SHADER_STAGE.FRAGMENT, texture: { sampleType: "float", viewDimension: "2d" } },
        { binding: 3, visibility: GPU_SHADER_STAGE.FRAGMENT, texture: { sampleType: "float", viewDimension: "2d" } },
        { binding: 4, visibility: GPU_SHADER_STAGE.FRAGMENT, texture: { sampleType: "float", viewDimension: "2d" } },
      ],
    });
    this.pipelineLayout = device.createPipelineLayout({
      label: "post-pipeline-layout",
      bindGroupLayouts: [this.bindGroupLayout],
    });
    this.layouts.set(0, { bindGroupLayout: this.bindGroupLayout, pipelineLayout: this.pipelineLayout });
    // A transparent texel for textureUniforms that are not ready (or not WebGPU).
    this.emptyTexture = device.createTexture({
      label: "post-empty",
      size: { width: 1, height: 1 },
      format: "rgba8unorm",
      usage: GPU_TEXTURE_USAGE.TEXTURE_BINDING,
    });
    this.emptyView = this.emptyTexture.createView();
    this.sampler = createLinearClampSampler(device, "post-sampler");
    this.corePrograms.set("copy", this.compile(COPY_EFFECT, "post:copy"));
    this.corePrograms.set("overlay", this.compile(OVERLAY_EFFECT, "post:overlay"));
  }

  /** The base five bindings plus `extra` sampled textures (filterable float, fragment stage). */
  private getLayout(extra: number): PostLayout {
    let layout = this.layouts.get(extra);
    if (!layout) {
      const texture = { sampleType: "float", viewDimension: "2d" } as const;
      const bindGroupLayout = this.device!.createBindGroupLayout({
        label: `post-bind-layout+${extra}`,
        entries: [
          { binding: 0, visibility: GPU_SHADER_STAGE.FRAGMENT, buffer: { type: "uniform" } },
          { binding: 1, visibility: GPU_SHADER_STAGE.FRAGMENT, sampler: { type: "filtering" } },
          ...[2, 3, 4].map((binding) => ({ binding, visibility: GPU_SHADER_STAGE.FRAGMENT, texture })),
          ...Array.from({ length: extra }, (_, index) => ({
            binding: POST_EXTRA_TEXTURE_BINDING + index,
            visibility: GPU_SHADER_STAGE.FRAGMENT,
            texture,
          })),
        ],
      });
      const pipelineLayout = this.device!.createPipelineLayout({
        label: `post-pipeline-layout+${extra}`,
        bindGroupLayouts: [bindGroupLayout],
      });
      layout = { bindGroupLayout, pipelineLayout };
      this.layouts.set(extra, layout);
    }
    return layout;
  }

  private compile(effectSource: string, label: string, textureNames: readonly string[] = []) {
    return compileGpuPipeline(
      this.device!,
      wrapWgslPostEffect(effectSource, textureNames),
      this.format,
      label,
      {
        layout: this.getLayout(textureNames.length).pipelineLayout,
        vertexBuffers: null,
        blend: null,
      },
    );
  }

  private viewId(view: GpuTextureView) {
    let id = this.viewIds.get(view as object);
    if (!id) {
      id = this.nextViewId++;
      this.viewIds.set(view as object, id);
    }
    return id;
  }

  /** This frame's views for an effect's own textures (a transparent texel for any not ready). */
  private resolveTextureViews(effect: InternalEffect | null, names: readonly string[]) {
    return names.map((name) => {
      let handle: unknown = null;
      try {
        handle = effect?.textureUniforms?.[name]?.() ?? null;
      } catch (error) {
        this.warnOnce(`texture-resolver:${effect?.id}:${name}`, `[post] Effect "${effect?.id}" texture "${name}" resolver threw: ${error}`);
      }
      const view = resolvePostTextureView(handle, this.textureViews);
      if (!view && handle && (handle as { gl?: unknown }).gl) {
        this.warnOnce(
          `texture-webgl:${effect?.id}:${name}`,
          `[post] Effect "${effect?.id}" texture "${name}" is a WebGL2 handle; on WebGPU it samples transparent. Load it after the WebGPU engine starts.`,
        );
      }
      return view ?? this.emptyView!;
    });
  }

  private ensureTargets(width: number, height: number) {
    if (this.targets.length === 2 && this.targetWidth === width && this.targetHeight === height) {
      return;
    }
    this.releaseTargets();
    this.bindGroups.clear();
    const device = this.device!;
    const make = (suffix: string): PingPongTarget => {
      const texture = device.createTexture({
        label: `post-target-${suffix}`,
        size: { width, height },
        format: this.format,
        usage: GPU_TEXTURE_USAGE.RENDER_ATTACHMENT | GPU_TEXTURE_USAGE.TEXTURE_BINDING,
      });
      return { texture, view: texture.createView() };
    };
    this.targets = [make("a"), make("b")];
    this.targetWidth = width;
    this.targetHeight = height;
  }

  /** WGSL source for this effect, ignoring the GLSL-only variant. */
  private getEffectSource(effect: InternalEffect) {
    const wgsl = effect.fragmentShaderWgsl?.trim();
    if (wgsl) return wgsl;
    const shared = effect.fragmentShader?.trim();
    // A GLSL applyEffect cannot run here — the site must supply a WGSL variant.
    if (shared && !/\bfn\s+applyEffect/.test(shared)) {
      this.warnOnce(
        `glsl-only:${effect.id}`,
        `[post] Effect "${effect.id}" only ships a GLSL applyEffect; add fragmentShaderWgsl to run it on WebGPU.`,
      );
      return null;
    }
    return shared ?? null;
  }

  private resolveEffectPipeline(effect: InternalEffect) {
    if (this.failedEffects.has(effect.id)) return null;
    const names = Object.keys(effect.textureUniforms ?? {});
    // The texture names are part of the module (their declarations), so a
    // change of names compiles a new program.
    const programKey = names.length ? `${effect.id}#${names.join(",")}` : effect.id;
    let program = this.effectPrograms.get(programKey);
    if (!program) {
      const source = this.getEffectSource(effect);
      if (!source) return null;
      program = this.compile(source, `post:${effect.id}`, names);
      this.effectPrograms.set(programKey, program);
    }
    if (program.status() === "failed") {
      this.failedEffects.add(effect.id);
      console.error(
        `[post] Effect "${effect.id}" WGSL failed to compile and was disabled. See shader log above.`,
      );
      return null;
    }
    return program.poll();
  }

  private getUniformBuffer(key: string) {
    let buffer = this.uniformBuffers.get(key);
    if (!buffer) {
      buffer = this.device!.createBuffer({
        label: `post-uni-${key}`,
        size: UNIFORM_BYTES,
        usage: GPU_BUFFER_USAGE.UNIFORM | GPU_BUFFER_USAGE.COPY_DST,
      });
      this.uniformBuffers.set(key, buffer);
    }
    return buffer;
  }

  /**
   * One bind group per (pass, source) pair. Every pass in a frame needs its own
   * uniform buffer: queue writes land before the submit, so a shared buffer
   * would give every pass the last pass's values.
   */
  private getBindGroup(
    key: string,
    sourceKey: string,
    buffer: GpuBuffer,
    view: GpuTextureView,
    frozenKey: string,
    frozenView: GpuTextureView,
    overlayKey: string,
    overlayView: GpuTextureView,
    extraViews: readonly GpuTextureView[] = [],
  ) {
    const extraKey = extraViews.map((extra) => this.viewId(extra)).join(",");
    const cacheKey = `${key}|${sourceKey}|${frozenKey}|${overlayKey}${extraKey ? `|t:${extraKey}` : ""}`;
    let group = this.bindGroups.get(cacheKey);
    if (!group) {
      if (this.bindGroups.size >= MAX_BIND_GROUPS) this.bindGroups.clear();
      group = this.device!.createBindGroup({
        label: `post-bind-${cacheKey}`,
        layout: this.getLayout(extraViews.length).bindGroupLayout,
        entries: [
          { binding: 0, resource: { buffer } },
          { binding: 1, resource: this.sampler! },
          { binding: 2, resource: view },
          { binding: 3, resource: frozenView },
          { binding: 4, resource: overlayView },
          ...extraViews.map((resource, index) => ({ binding: POST_EXTRA_TEXTURE_BINDING + index, resource })),
        ],
      });
      this.bindGroups.set(cacheKey, group);
    }
    return group;
  }

  private writeUniforms(
    buffer: GpuBuffer,
    values: Float32Array | null,
    width: number,
    height: number,
    frame: EnginePostFrame,
    passIndex: number,
  ) {
    const out = this.scratch;
    out.fill(0);
    if (values) {
      out.set(values.subarray(0, 16), 0);
    }
    out[16] = width;
    out[17] = height;
    out[18] = frame.now * 0.001;
    out[19] = frame.delta * 0.001;
    out[20] = passIndex;
    this.device!.queue.writeBuffer(buffer, 0, out);
  }

  /** Built-in kinds were removed — fragment effects pack uni via uniWatch. */
  private fragmentUniforms(effect: InternalEffect | null) {
    return effect?.uniWatch.toFloat32(16) ?? null;
  }

  /**
   * Compile the core pipelines (and every effect) before the processor
   * subscribes, so its first frames already present scene + overlay.
   */
  async prewarm(engine: WebGLEngine, effects: InternalEffect[]) {
    const internals = getGpuInternals(engine);
    if (!internals) return;
    this.ensureDevice(internals.device as GpuDevice, internals.format);
    for (const effect of effects) if (effect.kind === "fragment") this.resolveEffectPipeline(effect);
    const programs = () => [...this.corePrograms.values(), ...this.effectPrograms.values()];
    const started = performance.now();
    while (programs().some((program) => { program.poll(); return program.status() === "compiling"; }) && performance.now() - started < 2000) {
      await new Promise((resolve) => setTimeout(resolve, 16));
    }
  }

  render(frame: EnginePostFrame, effects: InternalEffect[], frozen: FrozenRequest) {
    const gpu = getGpuPostFrame();
    if (!gpu) return false;
    const scene = frame.inputTexture;
    if (scene.backend !== "webgpu") return false;

    this.ensureDevice(gpu.device, gpu.format);
    const width = Math.max(1, frame.canvas.width);
    const height = Math.max(1, frame.canvas.height);
    const sceneView = scene.view as GpuTextureView;
    const overlayTarget = frame.overlayTexture?.backend === "webgpu" ? frame.overlayTexture : null;
    const overlayView = (overlayTarget?.view as GpuTextureView | undefined) ?? null;
    if (this.lastSceneView !== sceneView || this.lastOverlayView !== overlayView) {
      this.bindGroups.clear();
      this.lastSceneView = sceneView;
      this.lastOverlayView = overlayView;
    }

    const copyPipeline = this.corePrograms.get("copy")?.poll() ?? null;
    const overlayPipeline = this.corePrograms.get("overlay")?.poll() ?? null;
    if (!copyPipeline || (overlayView && !overlayPipeline)) {
      // Pipelines are still compiling (or the copy pass failed): show the scene
      // instead of an empty canvas.
      this.presentSceneDirectly(gpu.encoder, scene, gpu.getTargetTexture(), width, height);
      return false;
    }

    // Freeze: copy this frame's scene (before any effect) into the frozen
    // target, which every pass can then sample as `frozen(uv)`.
    let captured = false;
    if (frozen.capture) {
      if (!this.frozenTarget || this.frozenTarget.width !== width || this.frozenTarget.height !== height) {
        this.frozenTarget?.texture.destroy();
        const texture = this.device!.createTexture({
          label: "post-frozen",
          size: { width, height },
          format: this.format,
          usage: GPU_TEXTURE_USAGE.RENDER_ATTACHMENT | GPU_TEXTURE_USAGE.TEXTURE_BINDING,
        });
        this.frozenTarget = { texture, view: texture.createView(), width, height };
      }
      this.frozenGeneration += 1;
      for (const key of [...this.bindGroups.keys()]) if (key.includes("|frozen#")) this.bindGroups.delete(key);
      const buffer = this.getUniformBuffer("freeze:0");
      this.writeUniforms(buffer, null, width, height, frame, 0);
      const pass = gpu.encoder.beginRenderPass({
        label: "post-freeze",
        colorAttachments: [{ view: this.frozenTarget.view, clearValue: { r: 0, g: 0, b: 0, a: 0 }, loadOp: "clear", storeOp: "store" }],
      });
      pass.setPipeline(copyPipeline);
      pass.setBindGroup(0, this.getBindGroup("freeze:0", "scene", buffer, sceneView, "scene", sceneView, "none", sceneView));
      pass.draw(3);
      pass.end();
      captured = true;
    }
    const holding = (frozen.active || captured) && this.frozenTarget;
    const frozenView = holding ? this.frozenTarget!.view : sceneView;
    const frozenKey = holding ? `frozen#${this.frozenGeneration}` : "scene";
    // Without an overlay stage, binding 4 holds the scene (never sampled).
    const overlayKey = overlayView ? "overlay" : "none";
    const overlayBound = overlayView ?? sceneView;

    // Effects marked beforeOverlay see the scene alone; the overlay stage is
    // composited after them; the rest see scene + overlay.
    const before: ResolvedPass[] = [];
    const after: ResolvedPass[] = [];
    for (const effect of effects) {
      // Compile disabled effects too, so enabling one never waits on WGSL.
      if (!effect.enabled && effect.kind === "fragment" && !this.failedEffects.has(effect.id)) {
        this.resolveEffectPipeline(effect);
      }
      if (!effect.enabled || this.failedEffects.has(effect.id)) continue;
      if (effect.kind !== "fragment") {
        this.warnOnce(
          `unsupported:${effect.id}`,
          `[post] Effect "${effect.id}" needs fragmentShader / fragmentShaderWgsl (no named package presets).`,
        );
        continue;
      }
      const pipeline = this.resolveEffectPipeline(effect);
      if (!pipeline) continue;
      const textureNames = Object.keys(effect.textureUniforms ?? {});
      const passCount = Math.max(1, Math.floor(effect.passes ?? 1));
      for (let index = 0; index < passCount; index++) {
        (effect.beforeOverlay ? before : after).push({
          effect,
          pipeline,
          passIndex: index,
          key: `${effect.id}:${index}`,
          textureNames,
        });
      }
    }

    const passes: ResolvedPass[] = [
      ...before,
      ...(overlayView && overlayPipeline
        ? [{ effect: null, pipeline: overlayPipeline, passIndex: 0, key: "overlay:0", textureNames: [] }]
        : []),
      ...after,
    ];
    if (passes.length === 0) {
      passes.push({
        effect: null,
        pipeline: copyPipeline,
        passIndex: 0,
        key: "copy:0",
        textureNames: [],
      });
    }

    if (passes.length > 1) {
      this.ensureTargets(width, height);
    }

    let sourceView = sceneView;
    let sourceKey = "scene";
    let writeIndex = 0;
    passes.forEach((entry, index) => {
      const isLast = index === passes.length - 1;
      const target = isLast ? null : this.targets[writeIndex % 2];
      if (!isLast && !target) return;
      const values = this.fragmentUniforms(entry.effect);
      const buffer = this.getUniformBuffer(entry.key);
      this.writeUniforms(buffer, values, width, height, frame, entry.passIndex);
      const extraViews = this.resolveTextureViews(entry.effect, entry.textureNames);
      const bindGroup = this.getBindGroup(entry.key, sourceKey, buffer, sourceView, frozenKey, frozenView, overlayKey, overlayBound, extraViews);

      const pass = gpu.encoder.beginRenderPass({
        label: `post-${entry.key}`,
        colorAttachments: [
          {
            view: isLast ? gpu.getTargetView() : target!.view,
            clearValue: { r: 0, g: 0, b: 0, a: 0 },
            loadOp: "clear",
            storeOp: "store",
          },
        ],
      });
      pass.setPipeline(entry.pipeline);
      pass.setBindGroup(0, bindGroup);
      pass.draw(3);
      pass.end();

      if (!isLast && target) {
        sourceView = target.view;
        sourceKey = writeIndex % 2 === 0 ? "a" : "b";
        writeIndex += 1;
      }
    });
    return captured;
  }

  /** Fail-soft path: raw texture copy while the post pipelines compile. */
  private presentSceneDirectly(
    encoder: GpuCommandEncoder,
    scene: WebGpuRenderTarget,
    targetTexture: GpuTexture,
    width: number,
    height: number,
  ) {
    if (!encoder.copyTextureToTexture) return;
    if (scene.format !== this.format) return;
    try {
      encoder.copyTextureToTexture(
        { texture: scene.texture as GpuTexture },
        { texture: targetTexture },
        { width: Math.min(width, scene.width), height: Math.min(height, scene.height) },
      );
    } catch (error) {
      this.warnOnce("copy-fallback", `[post] Could not copy the scene to the canvas: ${error}`);
    }
  }
}

export function createWebGpuPostBackend(): PostBackend {
  return new WebGpuPostBackend();
}
