/**
 * WebGL2 engine implementation. Not a public import.
 *
 * How to use: createEngine() loads this when WebGPU is missing or forced off.
 * This is the path that still runs post, textures, objects, particles, MSDF.
 *
 * Site code still must not require `frame.gl` — it is optional on EngineFrame.
 *
 * Docs: docs/api.md
 */

import { WebGLUnavailableError } from "./errors";
import { resetCanvasRectCache } from "../primitives/item.utils";
import {
  applyCanvasBackdrop,
  computeCanvasSize,
  createCanvasSizeTracker,
  createSubscriberRegistry,
  ensureSizedTarget,
  getEffectiveDevicePixelRatio,
  mergeClearColor,
  resolveClearColor,
} from "./engine-utils";
import { createSettleLoop } from "./settle-loop";
import { getDefaultEngine, setDefaultEngine } from "./engine";
import { runWithGlSceneColor } from "./gl-scene-color";
import type {
  ClearColor,
  EngineFrame,
  EngineOptions,
  EnginePostFrame,
  PostRenderCallback,
  RenderCallback,
  WebGl2RenderTarget,
  WebGLEngine,
} from "./engine";

type WebGl2SceneColorTarget = {
  texture: WebGLTexture;
  framebuffer: WebGLFramebuffer;
  resolveFramebuffer: WebGLFramebuffer | null;
  resolveRenderbuffer: WebGLRenderbuffer | null;
  width: number;
  height: number;
  destroy: () => void;
};

export function createWebGl2Engine(
  canvas: HTMLCanvasElement,
  options: EngineOptions = {},
): WebGLEngine {
  const gl = canvas.getContext("webgl2", {
    alpha: true,
    antialias: options.antialias ?? true,
    depth: true,
    stencil: false,
    premultipliedAlpha: true,
    preserveDrawingBuffer: false,
  });

  if (!gl) {
    throw new WebGLUnavailableError();
  }

  // RGBA16F is only renderable with one of these extensions; without either the
  // post target falls back to RGBA8 below.
  const halfFloatExt = gl.getExtension("EXT_color_buffer_half_float");
  const floatExt = gl.getExtension("EXT_color_buffer_float");
  let useHalfFloatTarget = Boolean(halfFloatExt || floatExt);
  const defaultFboSamples = (gl.getParameter(gl.SAMPLES) as number) || 0;

  const baseClearColor = resolveClearColor(options.clearColor);
  gl.clearColor(baseClearColor.r * baseClearColor.a, baseClearColor.g * baseClearColor.a, baseClearColor.b * baseClearColor.a, baseClearColor.a);
  applyCanvasBackdrop(canvas, baseClearColor);

  let clearColor = baseClearColor;
  let sceneTarget: WebGl2RenderTarget | null = null;
  /** The overlay stage (`onRender(…, { overlay: true })`), when post runs. */
  let overlayTarget: WebGl2RenderTarget | null = null;
  let sceneColorTarget: WebGl2SceneColorTarget | null = null;

  const createRenderTarget = (width: number, height: number): WebGl2RenderTarget => {
    const texture = gl.createTexture();
    const framebuffer = gl.createFramebuffer();
    const depth = gl.createRenderbuffer();
    if (!texture || !framebuffer || !depth) {
      throw new Error("Failed to create WebGL render target.");
    }

    const specColorStorage = (halfFloat: boolean) => {
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        halfFloat ? gl.RGBA16F : gl.RGBA8,
        width,
        height,
        0,
        gl.RGBA,
        halfFloat ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE,
        null,
      );
    };

    gl.bindTexture(gl.TEXTURE_2D, texture);
    specColorStorage(useHalfFloatTarget);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    gl.framebufferTexture2D(
      gl.FRAMEBUFFER,
      gl.COLOR_ATTACHMENT0,
      gl.TEXTURE_2D,
      texture,
      0,
    );

    gl.bindRenderbuffer(gl.RENDERBUFFER, depth);
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT16, width, height);
    gl.framebufferRenderbuffer(
      gl.FRAMEBUFFER,
      gl.DEPTH_ATTACHMENT,
      gl.RENDERBUFFER,
      depth,
    );

    // One-time completeness check — some drivers reject a renderable RGBA16F
    // even when the extension probe passed. Fall back to RGBA8, then warn.
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
      if (useHalfFloatTarget) {
        useHalfFloatTarget = false;
        specColorStorage(false);
      }
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
        console.warn(
          "shooosh: post render target framebuffer is incomplete; post output may be blank.",
        );
      }
    }

    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.bindRenderbuffer(gl.RENDERBUFFER, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);

    const target: WebGl2RenderTarget = {
      backend: "webgl2",
      texture,
      framebuffer,
      depth,
      width,
      height,
      createView() {
        return this;
      },
      destroy() {
        gl.deleteTexture(texture);
        gl.deleteFramebuffer(framebuffer);
        gl.deleteRenderbuffer(depth);
      },
    };
    return target;
  };

  const createSceneColorTarget = (width: number, height: number): WebGl2SceneColorTarget => {
    const texture = gl.createTexture();
    const framebuffer = gl.createFramebuffer();
    if (!texture || !framebuffer) {
      throw new Error("Failed to create WebGL scene-color target.");
    }
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);

    const target: WebGl2SceneColorTarget = {
      texture,
      framebuffer,
      resolveFramebuffer: null,
      resolveRenderbuffer: null,
      width,
      height,
      destroy() {
        gl.deleteTexture(texture);
        gl.deleteFramebuffer(framebuffer);
        if (target.resolveFramebuffer) gl.deleteFramebuffer(target.resolveFramebuffer);
        if (target.resolveRenderbuffer) gl.deleteRenderbuffer(target.resolveRenderbuffer);
      },
    };
    return target;
  };

  const ensureSceneTarget = () => {
    sceneTarget = ensureSizedTarget(canvas, sceneTarget, createRenderTarget);
    return sceneTarget;
  };

  const ensureOverlayTarget = () => {
    overlayTarget = ensureSizedTarget(canvas, overlayTarget, createRenderTarget);
    return overlayTarget;
  };

  const ensureSceneColorTarget = () => {
    sceneColorTarget = ensureSizedTarget(canvas, sceneColorTarget, createSceneColorTarget);
    return sceneColorTarget;
  };

  const captureSceneColor = (
    target: WebGl2SceneColorTarget,
    scene: WebGl2RenderTarget | null,
  ) => {
    const w = target.width;
    const h = target.height;
    const sourceFbo = scene ? scene.framebuffer : null;
    const srcW = sourceFbo === null ? Math.max(1, gl.drawingBufferWidth || w) : w;
    const srcH = sourceFbo === null ? Math.max(1, gl.drawingBufferHeight || h) : h;
    // Primitives only enable SCISSOR_TEST transiently for their own draw, so
    // leaving it disabled across the blit does not clobber engine state.
    gl.disable(gl.SCISSOR_TEST);
    let captured = false;
    if (sourceFbo === null && defaultFboSamples > 0) {
      if (!target.resolveFramebuffer || !target.resolveRenderbuffer) {
        const resolveFbo = gl.createFramebuffer();
        const resolveRbo = gl.createRenderbuffer();
        if (resolveFbo && resolveRbo) {
          gl.bindRenderbuffer(gl.RENDERBUFFER, resolveRbo);
          gl.renderbufferStorage(gl.RENDERBUFFER, gl.RGBA8, srcW, srcH);
          gl.bindFramebuffer(gl.FRAMEBUFFER, resolveFbo);
          gl.framebufferRenderbuffer(
            gl.FRAMEBUFFER,
            gl.COLOR_ATTACHMENT0,
            gl.RENDERBUFFER,
            resolveRbo,
          );
          gl.bindRenderbuffer(gl.RENDERBUFFER, null);
          target.resolveFramebuffer = resolveFbo;
          target.resolveRenderbuffer = resolveRbo;
        }
      }
      if (target.resolveFramebuffer) {
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
        gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, target.resolveFramebuffer);
        gl.blitFramebuffer(0, 0, srcW, srcH, 0, 0, srcW, srcH, gl.COLOR_BUFFER_BIT, gl.NEAREST);
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, target.resolveFramebuffer);
        gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, target.framebuffer);
        gl.blitFramebuffer(0, 0, srcW, srcH, 0, h, w, 0, gl.COLOR_BUFFER_BIT, gl.NEAREST);
        captured = true;
      }
    } else {
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, sourceFbo);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, target.framebuffer);
      gl.blitFramebuffer(0, 0, srcW, srcH, 0, h, w, 0, gl.COLOR_BUFFER_BIT, gl.NEAREST);
      captured = true;
    }

    gl.bindFramebuffer(gl.FRAMEBUFFER, sourceFbo);
    if (captured) {
      gl.bindTexture(gl.TEXTURE_2D, target.texture);
      gl.generateMipmap(gl.TEXTURE_2D);
      gl.bindTexture(gl.TEXTURE_2D, null);
    }
    gl.viewport(0, 0, canvas.width, canvas.height);
  };

  const subscribers = createSubscriberRegistry<RenderCallback, PostRenderCallback>(
    () => loop.requestFrame(),
  );

  const maxCanvasDimension = Math.min(gl.getParameter(gl.MAX_TEXTURE_SIZE), gl.getParameter(gl.MAX_RENDERBUFFER_SIZE));
  const resize = () => {
    const { ratio, width, height } = computeCanvasSize(canvas, options.dpr?.max, options.dpr?.scale, maxCanvasDimension);

    const didResize = canvas.width !== width || canvas.height !== height;
    if (didResize) {
      canvas.width = width;
      canvas.height = height;
      sceneTarget?.destroy();
      sceneTarget = null;
      overlayTarget?.destroy();
      overlayTarget = null;
      sceneColorTarget?.destroy();
      sceneColorTarget = null;
    }

    gl.viewport(0, 0, canvas.width, canvas.height);
    sizeTracker.markClean(ratio);
  };

  // Per-frame resize is a cheap flag check; getBoundingClientRect (a forced
  // layout) only runs when the tracker saw the canvas or DPR change.
  const resizeIfNeeded = () => {
    if (sizeTracker.needsResize()) resize();
  };

  const renderAt = (now: number, delta: number) => {
    const hasPost = subscribers.hasPostSubscribers();
    const hasTransparent = subscribers.hasTransparentSubscribers();
    const hasTransmission = subscribers.hasTransmissionSubscribers();
    const scene = hasPost ? ensureSceneTarget() : null;
    // With post, overlay subscribers get their own target for the chain to
    // composite; without, they draw last into the same framebuffer.
    const hasOverlay = subscribers.hasOverlaySubscribers();
    const overlay = scene && hasOverlay ? ensureOverlayTarget() : null;
    if (scene) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, scene.framebuffer);
    } else {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    }

    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    gl.depthMask(true);
    gl.clearColor(clearColor.r * clearColor.a, clearColor.g * clearColor.a, clearColor.b * clearColor.a, clearColor.a);
    gl.clearDepth(1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

    resetCanvasRectCache();
    const submitted: Array<() => void> = [];
    const frame: EngineFrame = {
      onSubmitted: (callback) => submitted.push(callback),
      canvas,
      gl,
      clearColor,
      now,
      delta,
      backend: "webgl2",
    };
    const runCallbacks = (list: Array<{ callback: RenderCallback }>) => {
      list.forEach(({ callback }) => {
        try {
          callback(frame);
        } catch (error) {
          console.warn("Render callback failed, skipping subscriber:", error);
        }
      });
    };
    const inlineOverlay = !overlay && hasOverlay;
    runCallbacks(subscribers.getSortedRenderSubscribers(overlay || inlineOverlay ? "scene" : undefined));

    if (hasTransmission) {
      const sceneColor = ensureSceneColorTarget();
      captureSceneColor(sceneColor, scene);
      runWithGlSceneColor(sceneColor.texture, () => {
        runCallbacks(subscribers.getSortedTransparentSubscribers());
      });
    } else if (hasTransparent) {
      runCallbacks(subscribers.getSortedTransparentSubscribers());
    }

    if (inlineOverlay) {
      runCallbacks(subscribers.getSortedRenderSubscribers("overlay"));
    }

    if (overlay) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, overlay.framebuffer);
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.enable(gl.DEPTH_TEST);
      gl.depthMask(true);
      gl.clearColor(0, 0, 0, 0);
      gl.clearDepth(1);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      runCallbacks(subscribers.getSortedRenderSubscribers("overlay"));
    }

    if (hasPost && scene) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.disable(gl.DEPTH_TEST);
      const postFrame: EnginePostFrame = {
        canvas,
        gl,
        inputTexture: scene,
        overlayTexture: overlay,
        clearColor,
        now,
        delta,
        backend: "webgl2",
      };
      subscribers.forEachPost((callback) => {
        try {
          callback(postFrame);
        } catch (error) {
          console.warn("Post render callback failed:", error);
        }
      });
    }
    if (!gl.isContextLost()) for (const callback of submitted) callback();
  };

  const loop = createSettleLoop({
    resize: resizeIfNeeded,
    render: ({ now, delta }) => renderAt(now, delta),
  });

  const sizeTracker = createCanvasSizeTracker(
    canvas,
    () => getEffectiveDevicePixelRatio(options.dpr?.max, options.dpr?.scale),
    () => loop.requestFrame(),
  );

  const setClearColor = (nextColor: Partial<ClearColor>) => {
    clearColor = mergeClearColor(clearColor, nextColor);
    applyCanvasBackdrop(canvas, clearColor);
    loop.requestFrame();
  };

  resize();

  const controller: WebGLEngine = {
    canvas,
    backend: "webgl2",
    gl,
    isRunning: loop.isRunning,
    start: loop.start,
    stop: loop.stop,
    resize,
    render: () => renderAt(performance.now(), 0),
    requestFrame: loop.requestFrame,
    setClearColor,
    getClearColor: () => clearColor,
    onRender: subscribers.subscribeRender,
    onPostRender: subscribers.subscribePostRender,
    destroy(destroyOptions) {
      canvas.dispatchEvent(new Event("shooosh:unavailable"));
      loop.destroy();
      sizeTracker.destroy();
      sceneTarget?.destroy();
      sceneTarget = null;
      overlayTarget?.destroy();
      overlayTarget = null;
      sceneColorTarget?.destroy();
      sceneColorTarget = null;
      subscribers.clear();
      // Release the context instead of waiting for GC — browsers cap live
      // WebGL contexts per page.
      if (destroyOptions?.retainContext) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.disable(gl.SCISSOR_TEST);
        gl.colorMask(true, true, true, true);
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);
      } else gl.getExtension("WEBGL_lose_context")?.loseContext();
      if (getDefaultEngine() === controller) {
        setDefaultEngine(null);
      }
    },
  };

  return controller;
}
