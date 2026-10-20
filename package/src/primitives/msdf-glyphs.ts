declare const __SHOOOSH_GPU__: boolean;
declare const __SHOOOSH_GL__: boolean;
/**
 * createMsdfGlyphs — sample a baked font atlas. Runs on both backends.
 *
 * How to use:
 *   1. Bake with `shooosh/msdf` (`generateFontAtlas` / `pnpm msdf`)
 *   2. loadTexture(atlas.png) + parse the bmfont JSON
 *   3. createMsdfGlyphs({ texture, glyphData, distanceRange, … })
 *
 * WebGPU draws through gpu-msdf-glyphs.ts (loaded on the first webgpu frame);
 * load the atlas after the engine starts so the handle matches the backend.
 * Atlas encoding: 0.5 at the edge, > 0.5 inside. Do not import shooosh/msdf
 * from this file (Node/Bun only).
 *
 * Docs: docs/msdf.md · skill shooosh-msdf
 */

import { getDefaultEngine, type EngineFrame, type WebGLEngine } from "../engine/engine";
import { getElementClipData, type ItemClipData } from "./item.utils";
import { compileProgramAsync, type AsyncProgram } from "../shaders/compile";
import type { TextureLoaderResult } from "../loaders/texture-loader";
import { createLazyGpuFactory } from "./pending-attach";
import { createPrimitiveLifecycle } from "./primitive-lifecycle";

// ─── Types ───────────────────────────────────────────────────────────────────

export type MsdfGlyphsOptions = {
  /** Called after a draw is submitted; native DOM can then relinquish paint. */
  onDraw?: () => void;
  onError?: (error: unknown) => void;
  texture: TextureLoaderResult;
  glyphData: Float32Array;
  glyphCount: number;
  distanceRange: number;
  atlasWidth: number;
  color: [number, number, number];
  alpha: number;
  boxAspect: number;
  /** Render layer (default 10). Lower layers render first. */
  layer?: number;
  /** Render in the engine's overlay stage (persistent chrome; see RenderSubscriptionOptions). */
  overlay?: boolean;
  /**
   * Clip geometry for this frame, from a caller that already tracks the
   * element (the DOM layer): skips a getBoundingClientRect per run per frame.
   */
  geometry?: (out: Float32Array) => ItemClipData;
  uni?: { value1?: number; value2?: number; value3?: number; value4?: number };
  /** Explicit engine; otherwise the default engine is used. */
  engine?: WebGLEngine;
};

export type MsdfGlyphsHandle = {
  /** Update packed glyphs; pass boxAspect when the layout bounds change. */
  setGlyphData(data: Float32Array, count: number, boxAspect?: number): void;
  setUni(next: Partial<{ value1: number; value2: number; value3: number; value4: number }>): void;
  /** Change color and/or alpha without rebuilding (a fade, a hover tint). */
  setPaint(color?: [number, number, number], alpha?: number): void;
  /** Move to another render layer (paint order), keeping GPU resources. */
  setLayer(layer: number): void;
  destroy(): void;
};

const ensureGpuGlyphsFactory = /* @__PURE__ */ createLazyGpuFactory({
  label: "glyph",
  load: () => import("./gpu-msdf-glyphs").then((m) => m.createGpuMsdfGlyphsRenderer),
});

// ─── Shared program per GL context ───────────────────────────────────────────

type SharedProgram = {
  asyncProgram: AsyncProgram;
  refCount: number;
};

const sharedProgramByGl = new WeakMap<WebGL2RenderingContext, SharedProgram>();

function getVertexShader(): string {
  return `#version 300 es
layout(location=0) in vec2 aLocalXY;
layout(location=1) in vec4 aDst;
layout(location=2) in vec4 aSrc;

uniform vec4 uElementNdc;  // (ndcLeft, ndcTop, ndcRight, ndcBottom)
uniform float uBoxAspect;
uniform vec4 uUni;         // x=value1, y=value2(widthPx), z=value3, w=value4(heightPx)

flat out float vDstWidth;
flat out float vSrcWidth;
out vec2 vAtlasUv;

void main() {
  vec2 elemPos = mix(aDst.xy, aDst.zw, aLocalXY);

  float widthPx  = max(uUni.y, 1.0);
  float heightPx = max(uUni.w, 1.0);
  float fy = max(widthPx / (uBoxAspect * heightPx), 0.0001);
  float elemY = elemPos.y * fy + 0.5 * (1.0 - fy);

  // uElementNdc: y=ndcTop (higher value), w=ndcBottom (lower value)
  // elemPos.x in [0,1] → ndcLeft..ndcRight, elemY in [0,1] → ndcTop..ndcBottom
  float ndcX = mix(uElementNdc.x, uElementNdc.z, elemPos.x);
  float ndcY = mix(uElementNdc.y, uElementNdc.w, elemY);

  gl_Position = vec4(ndcX, ndcY, 0.0, 1.0);
  vAtlasUv = mix(aSrc.xy, aSrc.zw, aLocalXY);
  vDstWidth = aDst.z - aDst.x;
  vSrcWidth = aSrc.z - aSrc.x;
}`;
}

function getFragmentShader(): string {
  return `#version 300 es
precision highp float;

flat in float vDstWidth;
flat in float vSrcWidth;
in vec2 vAtlasUv;

uniform sampler2D uTexture;
uniform vec4 uUni;         // y=widthPx
uniform float uDistanceRange;
uniform float uAtlasW;
uniform vec3 uColor;
uniform float uAlpha;

out vec4 outColor;

float median3(vec3 c) { return max(min(c.r, c.g), min(max(c.r, c.g), c.b)); }

// Coverage of one quarter of the pixel: a half-pixel ramp around the edge.
float quarter(vec2 uv, float pxRange) {
  float sd = median3(texture(uTexture, uv).rgb) - 0.5;
  return clamp(sd * pxRange * 2.0 + 0.5, 0.0, 1.0);
}

void main() {
  // Derivatives measure actual framebuffer pixels, including device pixel ratio.
  vec2 unitRange = vec2(uDistanceRange) / vec2(textureSize(uTexture, 0));
  vec2 screenTexSize = 1.0 / max(fwidth(vAtlasUv), vec2(0.000001));
  float screenPxRange = max(0.5 * dot(unitRange, screenTexSize), 1.0);
  // Four rotated-grid samples: one 1px ramp over-darkens strokes thinner
  // than a pixel (both edges in one pixel); quarters box-filter them like
  // the browser's rasterizer does.
  vec2 dx = dFdx(vAtlasUv);
  vec2 dy = dFdy(vAtlasUv);
  float alpha = 0.25 * (
    quarter(vAtlasUv - 0.125 * dx - 0.375 * dy, screenPxRange) +
    quarter(vAtlasUv + 0.375 * dx - 0.125 * dy, screenPxRange) +
    quarter(vAtlasUv + 0.125 * dx + 0.375 * dy, screenPxRange) +
    quarter(vAtlasUv - 0.375 * dx + 0.125 * dy, screenPxRange)
  );

  outColor = vec4(uColor * alpha * uAlpha, alpha * uAlpha);
}`;
}

function ensureSharedProgram(gl: WebGL2RenderingContext): SharedProgram {
  let sp = sharedProgramByGl.get(gl);
  if (!sp) {
    sp = {
      asyncProgram: compileProgramAsync(gl, getVertexShader(), getFragmentShader(), "msdf-glyphs"),
      refCount: 0,
    };
    sharedProgramByGl.set(gl, sp);
  }
  sp.refCount++;
  return sp;
}

function releaseSharedProgram(gl: WebGL2RenderingContext) {
  const sp = sharedProgramByGl.get(gl);
  if (!sp) return;
  sp.refCount--;
  if (sp.refCount <= 0) {
    sp.asyncProgram.destroy();
    sharedProgramByGl.delete(gl);
  }
}

// ─── Unit quad vertices (6 verts, triangle list, no index buffer) ─────────────
// TL(0,0), BL(0,1), TR(1,0), TR(1,0), BL(0,1), BR(1,1)
const UNIT_QUAD = new Float32Array([
  0, 0,
  0, 1,
  1, 0,
  1, 0,
  0, 1,
  1, 1,
]);

// ─── MsdfGlyphsRenderer ──────────────────────────────────────────────────────

type UniStore = { value1: number; value2: number; value3: number; value4: number };

type MsdfGlyphsRenderer = {
  render: (frame: EngineFrame) => void;
  setGlyphData: (data: Float32Array, count: number, boxAspect?: number) => void;
  setUni: (next: Partial<UniStore>) => void;
  setPaint: (color?: [number, number, number], alpha?: number) => void;
  destroy: () => void;
};

function createMsdfGlyphsRenderer(
  element: HTMLElement,
  frame: EngineFrame,
  options: MsdfGlyphsOptions,
): MsdfGlyphsRenderer {
  const gl = frame.gl;
  if (!gl) {
    return {
      render() {},
      setGlyphData() {},
      setUni() {},
      setPaint() {},
      destroy() {},
    };
  }
  const sp = ensureSharedProgram(gl);

  let glyphData = options.glyphData;
  let glyphCount = options.glyphCount;
  let boxAspect = options.boxAspect;
  let color = options.color;
  let alpha = options.alpha;
  let instanceDirty = true;

  const uni: UniStore = {
    value1: options.uni?.value1 ?? 0,
    value2: options.uni?.value2 ?? 1,
    value3: options.uni?.value3 ?? 0,
    value4: options.uni?.value4 ?? 1,
  };

  const glTexture =
    (options.texture?.view as { texture?: WebGLTexture } | undefined)?.texture ?? null;

  // VAO + buffers
  const vao = gl.createVertexArray();
  const quadVbo = gl.createBuffer();
  const instanceVbo = gl.createBuffer();
  if (!vao || !quadVbo || !instanceVbo) {
    throw new Error("[msdf-glyphs] Failed to create WebGL buffers.");
  }

  // Initialize VAO
  gl.bindVertexArray(vao);

  // Quad VBO — location 0, aLocalXY, divisor 0
  gl.bindBuffer(gl.ARRAY_BUFFER, quadVbo);
  gl.bufferData(gl.ARRAY_BUFFER, UNIT_QUAD, gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 8, 0);
  gl.vertexAttribDivisor(0, 0);

  // Instance VBO — aDst (location 1) + aSrc (location 2), 8 floats per instance
  gl.bindBuffer(gl.ARRAY_BUFFER, instanceVbo);
  gl.bufferData(gl.ARRAY_BUFFER, Math.max(1, glyphData.byteLength), gl.DYNAMIC_DRAW);
  // aDst: vec4 at offset 0
  gl.enableVertexAttribArray(1);
  gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 32, 0);
  gl.vertexAttribDivisor(1, 1);
  // aSrc: vec4 at offset 16
  gl.enableVertexAttribArray(2);
  gl.vertexAttribPointer(2, 4, gl.FLOAT, false, 32, 16);
  gl.vertexAttribDivisor(2, 1);

  gl.bindVertexArray(null);
  gl.bindBuffer(gl.ARRAY_BUFFER, null);

  // Per-renderer scratch — getElementClipData fills this instead of allocating.
  const clipVertices = new Float32Array(16);

  // Cached uniform locations (populated once program is ready)
  let program: WebGLProgram | null = null;
  let loc_uUni: WebGLUniformLocation | null = null;
  let loc_uElementNdc: WebGLUniformLocation | null = null;
  let loc_uBoxAspect: WebGLUniformLocation | null = null;
  let loc_uDistanceRange: WebGLUniformLocation | null = null;
  let loc_uAtlasW: WebGLUniformLocation | null = null;
  let loc_uColor: WebGLUniformLocation | null = null;
  let loc_uAlpha: WebGLUniformLocation | null = null;
  let loc_uTexture: WebGLUniformLocation | null = null;

  return {
    render(nextFrame) {
      // Poll for program readiness
      if (!program) {
        program = sp.asyncProgram.poll();
        if (!program) {
          if (sp.asyncProgram.status() === "failed") throw new Error("MSDF glyph shader failed");
          (options.engine ?? getDefaultEngine())?.requestFrame();
          return;
        }
        loc_uUni          = gl.getUniformLocation(program, "uUni");
        loc_uElementNdc   = gl.getUniformLocation(program, "uElementNdc");
        loc_uBoxAspect    = gl.getUniformLocation(program, "uBoxAspect");
        loc_uDistanceRange = gl.getUniformLocation(program, "uDistanceRange");
        loc_uAtlasW       = gl.getUniformLocation(program, "uAtlasW");
        loc_uColor        = gl.getUniformLocation(program, "uColor");
        loc_uAlpha        = gl.getUniformLocation(program, "uAlpha");
        loc_uTexture      = gl.getUniformLocation(program, "uTexture");
      }

      if (glyphCount === 0) return;

      // Visibility check — also yields fresh element dimensions each frame.
      const clipData = options.geometry?.(clipVertices) ?? getElementClipData(element, nextFrame.canvas, clipVertices);
      if (!clipData.isVisible) return;
      const elemRect = clipData.rect;

      // Parse NDC from clipData vertices
      // Layout: [ndcLeft, ndcTop, 0, 0, ndcLeft, ndcBottom, 0, 1, ndcRight, ndcTop, 1, 0, ndcRight, ndcBottom, 1, 1]
      const v = clipData.vertices;
      const ndcLeft   = v[0]!;
      const ndcTop    = v[1]!;
      const ndcBottom = v[5]!;
      const ndcRight  = v[8]!;

      // Fresh element size — avoids stale widthPx/heightPx after resize.
      const widthPx  = Math.max(elemRect.width, 1);
      const heightPx = Math.max(elemRect.height, 1);

      // Update instance buffer if dirty
      if (instanceDirty) {
        gl.bindBuffer(gl.ARRAY_BUFFER, instanceVbo);
        gl.bufferData(gl.ARRAY_BUFFER, glyphData, gl.DYNAMIC_DRAW);
        gl.bindBuffer(gl.ARRAY_BUFFER, null);
        instanceDirty = false;
      }

      gl.disable(gl.DEPTH_TEST);
      gl.enable(gl.BLEND);
      gl.blendFuncSeparate(gl.ONE, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

      gl.useProgram(program);

      // uUni: x=value1, y=widthPx (live), z=value3, w=heightPx (live)
      if (loc_uUni) {
        gl.uniform4f(loc_uUni, uni.value1, widthPx, uni.value3, heightPx);
      }
      if (loc_uElementNdc) {
        gl.uniform4f(loc_uElementNdc, ndcLeft, ndcTop, ndcRight, ndcBottom);
      }
      if (loc_uBoxAspect) {
        gl.uniform1f(loc_uBoxAspect, boxAspect);
      }
      if (loc_uDistanceRange) {
        gl.uniform1f(loc_uDistanceRange, options.distanceRange);
      }
      if (loc_uAtlasW) {
        gl.uniform1f(loc_uAtlasW, options.atlasWidth);
      }
      if (loc_uColor) {
        gl.uniform3f(loc_uColor, color[0], color[1], color[2]);
      }
      if (loc_uAlpha) {
        gl.uniform1f(loc_uAlpha, alpha);
      }
      if (glTexture && loc_uTexture) {
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, glTexture);
        gl.uniform1i(loc_uTexture, 0);
      }

      gl.bindVertexArray(vao);
      gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, glyphCount);
      if (options.onDraw) nextFrame.onSubmitted?.(options.onDraw);
      gl.bindVertexArray(null);

      gl.disable(gl.BLEND);
      if (glTexture) {
        gl.bindTexture(gl.TEXTURE_2D, null);
      }
    },

    setGlyphData(data, count, nextAspect) {
      if (nextAspect !== undefined) boxAspect = nextAspect;
      glyphData = data;
      glyphCount = count;
      instanceDirty = true;
      (options.engine ?? getDefaultEngine())?.requestFrame();
    },

    setUni(next) {
      let changed = false;
      if (next.value1 !== undefined && next.value1 !== uni.value1) { uni.value1 = next.value1; changed = true; }
      if (next.value2 !== undefined && next.value2 !== uni.value2) { uni.value2 = next.value2; changed = true; }
      if (next.value3 !== undefined && next.value3 !== uni.value3) { uni.value3 = next.value3; changed = true; }
      if (next.value4 !== undefined && next.value4 !== uni.value4) { uni.value4 = next.value4; changed = true; }
      if (changed) (options.engine ?? getDefaultEngine())?.requestFrame();
    },

    setPaint(nextColor, nextAlpha) {
      const changed = nextColor && nextColor.some((v, i) => v !== color[i]) || nextAlpha !== undefined && nextAlpha !== alpha;
      if (nextColor) color = nextColor;
      if (nextAlpha !== undefined) alpha = nextAlpha;
      if (changed) (options.engine ?? getDefaultEngine())?.requestFrame();
    },

    destroy() {
      gl.deleteBuffer(quadVbo);
      gl.deleteBuffer(instanceVbo);
      gl.deleteVertexArray(vao);
      releaseSharedProgram(gl);
    },
  };
}

// ─── Public factory ───────────────────────────────────────────────────────────

export function createMsdfGlyphs(
  element: HTMLElement,
  options: MsdfGlyphsOptions,
): MsdfGlyphsHandle {
  let currentOptions = options;

  const lifecycle = createPrimitiveLifecycle<MsdfGlyphsRenderer>({
    engine: options.engine,
    onError: options.onError,
    layer: options.layer ?? 10,
    overlay: options.overlay,
    createRenderer: (frame) => {
      if ((typeof __SHOOOSH_GPU__ === "undefined" || __SHOOOSH_GPU__) && frame.backend === "webgpu") {
        const createGpuRenderer = ensureGpuGlyphsFactory(options.engine);
        if (!createGpuRenderer) return null;
        return createGpuRenderer(element, currentOptions);
      }
      if ((typeof __SHOOOSH_GL__ === "undefined" || __SHOOOSH_GL__) && frame.gl) {
        return createMsdfGlyphsRenderer(element, frame, currentOptions);
      }
      return null;
    },
    renderFrame: (renderer, frame) => {
      try { renderer.render(frame); }
      catch (error) { if (options.onError) options.onError(error); else throw error; }
    },
  });

  return {
    setGlyphData(data, count, boxAspect) {
      currentOptions = { ...currentOptions, glyphData: data, glyphCount: count, boxAspect: boxAspect ?? currentOptions.boxAspect };
      lifecycle.getRenderer()?.setGlyphData(data, count, boxAspect);
    },
    setUni(next) {
      currentOptions = { ...currentOptions, uni: { ...currentOptions.uni, ...next } };
      lifecycle.getRenderer()?.setUni(next);
    },
    setPaint(color, alpha) {
      currentOptions = { ...currentOptions, color: color ?? currentOptions.color, alpha: alpha ?? currentOptions.alpha };
      lifecycle.getRenderer()?.setPaint(color, alpha);
    },
    setLayer(layer) {
      currentOptions = { ...currentOptions, layer };
      lifecycle.setLayer(layer);
    },
    destroy() {
      lifecycle.destroy();
    },
  };
}
