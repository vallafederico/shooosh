/**
 * WebGPU engine implementation. Not a public import.
 *
 * How to use: createEngine() loads this when probeRenderer() is `"webgpu"`.
 * Screen, item, object, particles, MSDF, textures, post and fluid all run here.
 *
 * The scene pass always carries a depth attachment (GPU_DEPTH_FORMAT) so meshes
 * can depth-test. Every pipeline drawn in that pass must therefore declare a
 * matching `depthStencil` — use `sceneDepthStencil()` from shaders/gpu-compile.
 *
 * With onPostRender subscribers the site renders into an offscreen colour
 * texture (canvas format, so one pipeline format covers every post pass) and
 * post presents into the canvas. Post reads device / encoder / canvas view from
 * runWithGpuPostFrame — they never touch EnginePostFrame.
 *
 * Do not leak GPUDevice into site-facing types. Shared frame is EngineFrame.
 * createCompute uses getGpuInternals(engine) from gpu-internals.ts.
 *
 * Docs: docs/shader-contract.md
 */

import { GpuUnavailableError } from "./errors";
import { takeProbedGpuAdapter } from "./capabilities";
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
import {
  getGpuCanvasContext,
  getNavigatorGpu,
  runWithGpuFrame,
  runWithGpuPostFrame,
  GPU_DEPTH_FORMAT,
  GPU_TEXTURE_USAGE,
  type GpuCanvasContext,
  type GpuCommandEncoder,
  type GpuDevice,
  type GpuTexture,
  type GpuTextureView,
} from "./gpu-api";
import {
  clearGpuInternals,
  getWebGpuMipChain,
  registerGpuInternals,
  type GpuPreRenderContext,
} from "./gpu-internals";
import { getDefaultEngine, setDefaultEngine } from "./engine";
import type {
  ClearColor,
  EngineFrame,
  EngineOptions,
  EnginePostFrame,
  PostRenderCallback,
  WebGpuRenderTarget,
  WebGLEngine,
} from "./engine";

type WebGpuSceneColorTarget = {
  id: number;
  texture: GpuTexture;
  view: GpuTextureView;
  width: number;
  height: number;
  mipChain: { encode: (encoder: GpuCommandEncoder) => void } | null;
  destroy: () => void;
};

const mipLevelCountFor = (width: number, height: number) =>
  Math.floor(Math.log2(Math.max(1, width, height))) + 1;

export async function createWebGpuEngine(
  canvas: HTMLCanvasElement,
  options: EngineOptions = {},
): Promise<WebGLEngine> {
  const gpu = getNavigatorGpu();
  if (!gpu) {
    throw new GpuUnavailableError("WebGPU is not available in this browser.");
  }

  // Reuse the adapter probeRenderer already requested; only ask again when the
  // probe did not run (or its adapter was already consumed).
  const adapter = takeProbedGpuAdapter() ?? (await gpu.requestAdapter());
  if (!adapter) {
    throw new GpuUnavailableError("No WebGPU adapter is available.");
  }

  let device: GpuDevice;
  try {
    device = await adapter.requestDevice();
  } catch (error) {
    throw new GpuUnavailableError(
      error instanceof Error ? error.message : "Failed to create a WebGPU device.",
    );
  }

  const context = getGpuCanvasContext(canvas);
  if (!context) {
    device.destroy();
    throw new GpuUnavailableError("Failed to get a GPU canvas context.");
  }

  const format = gpu.getPreferredCanvasFormat();
  const baseClearColor = resolveClearColor(options.clearColor);
  applyCanvasBackdrop(canvas, baseClearColor);

  let clearColor = baseClearColor;
  let configuredWidth = 0;
  let configuredHeight = 0;
  let configuredCopySrc = false;
  let preRenderSubscriberId = 1;
  let nextSceneColorId = 1;
  let sceneTarget: WebGpuRenderTarget | null = null;
  /** The overlay stage (`onRender(…, { overlay: true })`), when post runs. */
  let overlayTarget: WebGpuRenderTarget | null = null;
  let sceneColorTarget: WebGpuSceneColorTarget | null = null;
  let depthTexture: GpuTexture | null = null;
  let depthView: GpuTextureView | null = null;
  let depthWidth = 0;
  let depthHeight = 0;

  const subscribers = createSubscriberRegistry<
    (frame: EngineFrame) => void,
    PostRenderCallback
  >(() => loop.requestFrame());
  const preRenderSubscribers = new Map<
    number,
    (ctx: GpuPreRenderContext) => void
  >();

  const configureContext = (
    gpuContext: GpuCanvasContext,
    width: number,
    height: number,
    copySrc = configuredCopySrc,
  ) => {
    gpuContext.configure({
      device,
      format,
      alphaMode: "premultiplied",
      // COPY_DST lets post copy the scene straight to the canvas while its
      // pipelines are still compiling; COPY_SRC is added lazily on the first
      // transmission frame so non-transmissive scenes keep swapchain fast paths.
      usage:
        GPU_TEXTURE_USAGE.RENDER_ATTACHMENT |
        GPU_TEXTURE_USAGE.COPY_DST |
        (copySrc ? GPU_TEXTURE_USAGE.COPY_SRC : 0),
    });
    configuredWidth = width;
    configuredHeight = height;
    configuredCopySrc = copySrc;
  };

  const createSceneTarget = (width: number, height: number): WebGpuRenderTarget => {
    const texture = device.createTexture({
      label: "shooosh-scene",
      size: { width, height },
      format,
      usage:
        GPU_TEXTURE_USAGE.RENDER_ATTACHMENT |
        GPU_TEXTURE_USAGE.TEXTURE_BINDING |
        GPU_TEXTURE_USAGE.COPY_SRC,
    });
    const view = texture.createView();
    return {
      backend: "webgpu",
      texture,
      view,
      format,
      width,
      height,
      createView() {
        return view;
      },
      destroy() {
        texture.destroy();
      },
    };
  };

  const createSceneColorTarget = (
    width: number,
    height: number,
  ): WebGpuSceneColorTarget => {
    const createMipChain = getWebGpuMipChain();
    const mipLevelCount = createMipChain ? mipLevelCountFor(width, height) : 1;
    const texture = device.createTexture({
      label: "shooosh-scene-color",
      size: { width, height },
      format,
      mipLevelCount,
      usage:
        GPU_TEXTURE_USAGE.TEXTURE_BINDING |
        GPU_TEXTURE_USAGE.COPY_DST |
        GPU_TEXTURE_USAGE.RENDER_ATTACHMENT,
    });
    return {
      id: nextSceneColorId++,
      texture,
      view: texture.createView(),
      width,
      height,
      mipChain: createMipChain
        ? createMipChain(device, texture, format, mipLevelCount, "shooosh-scene-color")
        : null,
      destroy() {
        texture.destroy();
      },
    };
  };

  /**
   * The scene pass always owns a depth buffer so createObject can depth-test
   * without the engine having to know whether a mesh exists this frame. Flat
   * drawables opt out per pipeline (`depthWriteEnabled: false`, compare
   * `always`), so their layer ordering is unchanged.
   */
  const ensureDepthView = () => {
    const width = Math.max(1, canvas.width);
    const height = Math.max(1, canvas.height);
    if (depthView && depthWidth === width && depthHeight === height) {
      return depthView;
    }
    depthTexture?.destroy();
    depthTexture = device.createTexture({
      label: "shooosh-depth",
      size: { width, height },
      format: GPU_DEPTH_FORMAT,
      usage: GPU_TEXTURE_USAGE.RENDER_ATTACHMENT,
    });
    depthView = depthTexture.createView();
    depthWidth = width;
    depthHeight = height;
    return depthView;
  };

  const releaseDepth = () => {
    depthTexture?.destroy();
    depthTexture = null;
    depthView = null;
    depthWidth = 0;
    depthHeight = 0;
  };

  const ensureSceneTarget = () => {
    sceneTarget = ensureSizedTarget(canvas, sceneTarget, createSceneTarget);
    return sceneTarget;
  };

  const ensureOverlayTarget = () => {
    overlayTarget = ensureSizedTarget(canvas, overlayTarget, createSceneTarget);
    return overlayTarget;
  };

  const ensureSceneColorTarget = () => {
    if (sceneColorTarget && !sceneColorTarget.mipChain && getWebGpuMipChain()) {
      sceneColorTarget.destroy();
      sceneColorTarget = null;
    }
    sceneColorTarget = ensureSizedTarget(canvas, sceneColorTarget, createSceneColorTarget);
    return sceneColorTarget;
  };

  const maxCanvasDimension = (device as GpuDevice & { limits?: { maxTextureDimension2D?: number } }).limits?.maxTextureDimension2D ?? 8192;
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
      releaseDepth();
    }
    if (didResize || configuredWidth !== width || configuredHeight !== height) {
      configureContext(context, width, height);
    }
    sizeTracker.markClean(ratio);
  };

  // Per-frame resize is a cheap flag check; getBoundingClientRect (a forced
  // layout) only runs when the tracker saw the canvas or DPR change.
  const resizeIfNeeded = () => {
    if (sizeTracker.needsResize()) resize();
  };

  const renderAt = (now: number, delta: number) => {
    const encoder = device.createCommandEncoder({ label: "shooosh-frame" });

    const preCtx: GpuPreRenderContext = {
      device,
      encoder,
      canvas,
      now,
      delta,
    };
    preRenderSubscribers.forEach((callback) => {
      try {
        callback(preCtx);
      } catch (error) {
        console.warn("Pre-render callback failed, skipping:", error);
      }
    });

    const hasPost = subscribers.hasPostSubscribers();
    const hasTransparent = subscribers.hasTransparentSubscribers();
    const hasTransmission = subscribers.hasTransmissionSubscribers();
    const scene = hasPost ? ensureSceneTarget() : null;
    // With post, overlay subscribers get their own target for the chain to
    // composite; without, they draw last into the same pass.
    const hasOverlay = subscribers.hasOverlaySubscribers();
    const overlay = scene && hasOverlay ? ensureOverlayTarget() : null;
    if (hasTransmission && !scene && !configuredCopySrc) {
      configureContext(context, canvas.width, canvas.height, true);
    }

    // Acquired on demand: when post is not ready to draw, nothing touches the
    // canvas and the browser keeps presenting the previous frame.
    let canvasTexture: ReturnType<typeof context.getCurrentTexture> | null = null;
    let canvasView: unknown = null;
    const getCanvasTexture = () => {
      if (!canvasTexture) canvasTexture = context.getCurrentTexture();
      return canvasTexture;
    };
    const getCanvasView = () => {
      if (!canvasView) canvasView = getCanvasTexture().createView();
      return canvasView;
    };

    const colorView = scene ? scene.view : getCanvasView();
    const depthViewNow = ensureDepthView();

    const pass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: colorView,
          clearValue: {
            r: clearColor.r * clearColor.a,
            g: clearColor.g * clearColor.a,
            b: clearColor.b * clearColor.a,
            a: clearColor.a,
          },
          loadOp: "clear",
          storeOp: "store",
        },
      ],
      depthStencilAttachment: {
        view: depthViewNow,
        depthClearValue: 1,
        depthLoadOp: "clear",
        // Keep depth only when a second pass needs it for transmissive objects.
        depthStoreOp: hasTransmission ? "store" : "discard",
      },
    });

    resetCanvasRectCache();
    const submitted: Array<() => void> = [];
    const frame: EngineFrame = {
      onSubmitted: (callback) => submitted.push(callback),
      canvas,
      clearColor,
      now,
      delta,
      backend: "webgpu",
    };

    const runCallbacks = (list: Array<{ callback: (frame: EngineFrame) => void }>) => {
      list.forEach(({ callback }) => {
        try {
          callback(frame);
        } catch (error) {
          console.warn("Render callback failed, skipping subscriber:", error);
        }
      });
    };

    const inlineOverlay = !overlay && hasOverlay;
    runWithGpuFrame({ device, context, format, encoder, pass }, () => {
      runCallbacks(subscribers.getSortedRenderSubscribers(overlay || inlineOverlay ? "scene" : undefined));
      if (hasTransparent && !hasTransmission) {
        runCallbacks(subscribers.getSortedTransparentSubscribers());
      }
      if (inlineOverlay && !hasTransmission) {
        runCallbacks(subscribers.getSortedRenderSubscribers("overlay"));
      }
    });

    pass.end();

    if (hasTransmission) {
      const sceneColor = ensureSceneColorTarget();
      const sourceTexture = scene ? (scene.texture as GpuTexture) : getCanvasTexture();
      encoder.copyTextureToTexture?.(
        { texture: sourceTexture },
        { texture: sceneColor.texture, mipLevel: 0 },
        { width: sceneColor.width, height: sceneColor.height },
      );
      sceneColor.mipChain?.encode(encoder);

      const transparentPass = encoder.beginRenderPass({
        colorAttachments: [
          {
            view: colorView,
            loadOp: "load",
            storeOp: "store",
          },
        ],
        depthStencilAttachment: {
          view: depthViewNow,
          depthLoadOp: "load",
          depthStoreOp: "discard",
        },
      });

      runWithGpuFrame(
        {
          device,
          context,
          format,
          encoder,
          pass: transparentPass,
          sceneColorView: sceneColor.view,
          sceneColorId: sceneColor.id,
        },
        () => {
          runCallbacks(subscribers.getSortedTransparentSubscribers());
          if (inlineOverlay) {
            runCallbacks(subscribers.getSortedRenderSubscribers("overlay"));
          }
        },
      );

      transparentPass.end();
      if (!sceneColor.mipChain && getWebGpuMipChain()) {
        loop.requestFrame();
      }
    }

    if (overlay) {
      const overlayPass = encoder.beginRenderPass({
        colorAttachments: [
          { view: overlay.view, clearValue: { r: 0, g: 0, b: 0, a: 0 }, loadOp: "clear", storeOp: "store" },
        ],
        depthStencilAttachment: {
          view: ensureDepthView(),
          depthClearValue: 1,
          depthLoadOp: "clear",
          depthStoreOp: "discard",
        },
      });
      runWithGpuFrame({ device, context, format, encoder, pass: overlayPass }, () =>
        runCallbacks(subscribers.getSortedRenderSubscribers("overlay")),
      );
      overlayPass.end();
    }

    if (scene) {
      const postFrame: EnginePostFrame = {
        canvas,
        inputTexture: scene,
        overlayTexture: overlay,
        clearColor,
        now,
        delta,
        backend: "webgpu",
      };
      runWithGpuPostFrame(
        {
          device,
          format,
          encoder,
          getTargetView: getCanvasView,
          getTargetTexture: getCanvasTexture,
        },
        () => {
          subscribers.forEachPost((callback) => {
            try {
              callback(postFrame);
            } catch (error) {
              console.warn("Post render callback failed:", error);
            }
          });
        },
      );
    }

    device.queue.submit([encoder.finish()]);
    for (const callback of submitted) callback();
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

  const subscribePreRender = (callback: (ctx: GpuPreRenderContext) => void) => {
    const id = preRenderSubscriberId++;
    preRenderSubscribers.set(id, callback);
    loop.requestFrame();
    return () => {
      preRenderSubscribers.delete(id);
    };
  };

  const setClearColor = (nextColor: Partial<ClearColor>) => {
    clearColor = mergeClearColor(clearColor, nextColor);
    applyCanvasBackdrop(canvas, clearColor);
    loop.requestFrame();
  };

  resize();

  const controller: WebGLEngine = {
    canvas,
    backend: "webgpu",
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
    destroy() {
      canvas.dispatchEvent(new Event("shooosh:unavailable"));
      clearGpuInternals(controller);
      loop.destroy();
      sizeTracker.destroy();
      sceneTarget?.destroy();
      sceneTarget = null;
      overlayTarget?.destroy();
      overlayTarget = null;
      sceneColorTarget?.destroy();
      sceneColorTarget = null;
      releaseDepth();
      (context as typeof context & { unconfigure?: () => void }).unconfigure?.();
      subscribers.clear();
      preRenderSubscribers.clear();
      try {
        device.destroy();
      } catch {
        // already lost
      }
      if (getDefaultEngine() === controller) {
        setDefaultEngine(null);
      }
    },
  };

  registerGpuInternals(controller, {
    device,
    format,
    onPreRender: subscribePreRender,
  });

  const observableDevice = device as typeof device & {
    lost?: Promise<unknown>;
    addEventListener?: (name: string, callback: () => void) => void;
  };
  const unavailable = () => {
    loop.stop();
    canvas.dispatchEvent(new Event("shooosh:unavailable"));
  };
  void observableDevice.lost?.then(unavailable);
  observableDevice.addEventListener?.("uncapturederror", unavailable);

  return controller;
}
