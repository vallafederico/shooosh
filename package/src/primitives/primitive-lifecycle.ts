/**
 * Shared primitive lifecycle: connect-or-queue → attach → first-canvas guard →
 * backend pick → destroy. Not a public import.
 *
 * How to use (inside a primitive manager):
 *   const lifecycle = createPrimitiveLifecycle<Renderer>({
 *     layer: options.layer ?? 10,
 *     createRenderer(frame) { … pick gpu-* or WebGL2 … },
 *     renderFrame(renderer, frame) { renderer.render(frame) },
 *   })
 *   // teardown: lifecycle.destroy()
 *
 * Safe to call before the engine exists — queues on the shared pending-attach
 * raf list until getDefaultEngine() returns one. Renders only for the first
 * canvas seen, mirroring the managers this replaced.
 */

import { getDefaultEngine, type EngineFrame, type WebGLEngine } from "../engine/engine";
import { createPendingAttachQueue } from "./pending-attach";

export type PrimitiveLifecycle<TRenderer> = {
  /** The backend renderer, once a frame produced one. */
  getRenderer: () => TRenderer | null;
  /** Move to another render layer, keeping the renderer and its resources. */
  setLayer: (layer: number) => void;
  destroy: () => void;
};

type PendingEntry = { attach: () => void };

const pendingPrimitives = /* @__PURE__ */ createPendingAttachQueue<PendingEntry>((entry) => {
  entry.attach();
});

export function createPrimitiveLifecycle<
  TRenderer extends { destroy: () => void },
>(options: {
  engine?: WebGLEngine;
  onError?: (error: unknown) => void;
  /** Render layer for engine.onRender. */
  layer: number;
  /** Render in the engine's overlay stage (see RenderSubscriptionOptions). */
  overlay?: boolean;
  /** Render phase for engine.onRender. */
  phase?: "opaque" | "transparent";
  /** Request opaque scene-colour snapshot before transparent draws. */
  transmission?: boolean;
  /** Back-to-front sort depth callback for transparent primitives. */
  getSortDepth?: () => number;
  /** Build the backend renderer. Return null while the gpu-* chunk loads. */
  createRenderer: (frame: EngineFrame) => TRenderer | null;
  /** Runs once right after the renderer is created (flush queued updates). */
  onRendererCreated?: (renderer: TRenderer) => void;
  /** Per-frame draw — typically `(renderer, frame) => renderer.render(frame)`. */
  renderFrame: (renderer: TRenderer, frame: EngineFrame) => void;
}): PrimitiveLifecycle<TRenderer> {
  let renderer: TRenderer | null = null;
  let unsubscribeRender: (() => void) | null = null;
  let canvas: HTMLCanvasElement | null = null;
  let destroyed = false;

  let layer = options.layer;
  const render = (frame: EngineFrame) => {
    if (destroyed) return;

    if (!canvas) {
      canvas = frame.canvas;
    }
    if (canvas !== frame.canvas) {
      return;
    }

    if (!renderer) {
      try {
        renderer = options.createRenderer(frame);
      } catch (error) {
        if (!options.onError) throw error;
        options.onError(error);
        return;
      }
      if (!renderer) return;
      options.onRendererCreated?.(renderer);
    }

    options.renderFrame(renderer, frame);
  };
  const subscribe = () =>
    (options.engine ?? getDefaultEngine())!.onRender(render, {
      layer,
      overlay: options.overlay,
      phase: options.phase,
      transmission: options.transmission,
      getSortDepth: options.getSortDepth,
    });

  const entry: PendingEntry = {
    attach() {
      if (destroyed || unsubscribeRender) return;
      unsubscribeRender = subscribe();
    },
  };

  if (options.engine ?? getDefaultEngine()) {
    entry.attach();
  } else {
    pendingPrimitives.enqueue(entry);
  }

  return {
    getRenderer: () => renderer,
    setLayer(next) {
      if (next === layer) return;
      layer = next;
      if (!unsubscribeRender || destroyed) return;
      unsubscribeRender();
      unsubscribeRender = subscribe();
    },
    destroy() {
      destroyed = true;
      unsubscribeRender?.();
      unsubscribeRender = null;
      renderer?.destroy();
      renderer = null;
      canvas = null;
      pendingPrimitives.dequeue(entry);
    },
  };
}
