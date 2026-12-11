/**
 * Canvas clear color + DPR helpers. Shared by both engines.
 *
 * How to use: createEngine({ clearColor, dpr: { max: 1.5 } }).
 * Marketing pages cap DPR at 1.5–2. Match clearColor to the page paper
 * if the canvas is opaque.
 *
 * Docs: docs/site-patterns.md
 */

export type ClearColor = {
  r: number;
  g: number;
  b: number;
  a: number;
};

export function clampColorChannel(value: number) {
  return Math.max(0, Math.min(1, value));
}

export function resolveClearColor(partial?: Partial<ClearColor>): ClearColor {
  return {
    r: partial?.r ?? 0,
    g: partial?.g ?? 0,
    b: partial?.b ?? 0,
    a: partial?.a ?? 0,
  };
}

export function applyCanvasBackdrop(canvas: HTMLCanvasElement, color: ClearColor) {
  canvas.style.backgroundColor =
    color.a > 0
      ? `rgba(${Math.round(color.r * 255)}, ${Math.round(color.g * 255)}, ${Math.round(color.b * 255)}, ${color.a})`
      : "transparent";
}

export function getEffectiveDevicePixelRatio(max?: number, scale = 1) {
  const dpr = window.devicePixelRatio;
  const native = !Number.isFinite(dpr) || (dpr ?? 0) <= 0 ? 1 : (dpr as number);
  const resolved = native * (Number.isFinite(scale) && scale > 0 ? scale : 1);
  if (typeof max === "number" && max > 0) {
    return Math.min(resolved, max);
  }
  return resolved;
}

/**
 * CSS size × effective DPR → backing-store size. Reads getBoundingClientRect,
 * which forces layout — call only when a canvas size tracker says it changed.
 */
export function computeCanvasSize(canvas: HTMLCanvasElement, maxDpr?: number, scale = 1, maxDimension = Infinity) {
  const ratio = getEffectiveDevicePixelRatio(maxDpr, scale);
  const rect = canvas.getBoundingClientRect();
  const cssWidth = rect.width > 0 ? rect.width : canvas.clientWidth;
  const cssHeight = rect.height > 0 ? rect.height : canvas.clientHeight;
  const density = Math.min(ratio, maxDimension / Math.max(cssWidth, cssHeight, 1));
  return {
    ratio, // requested density keeps resize tracking idle when hardware-limited
    width: Math.max(1, Math.round(cssWidth * density)),
    height: Math.max(1, Math.round(cssHeight * density)),
  };
}

export type CanvasSizeTracker = {
  /** Cheap per-frame check: true when the canvas size or DPR may have changed. */
  needsResize: () => boolean;
  markDirty: () => void;
  /** Record the applied DPR after a resize so needsResize goes quiet. */
  markClean: (ratio: number) => void;
  destroy: () => void;
};

/**
 * Watches a canvas for size changes (ResizeObserver + window resize for DPR /
 * zoom) so engines can skip the per-frame getBoundingClientRect forced layout.
 */
export function createCanvasSizeTracker(
  canvas: HTMLCanvasElement,
  getRatio: () => number,
  onDirty?: () => void,
): CanvasSizeTracker {
  let dirty = true;
  let cleanRatio = 0;

  const markDirty = () => {
    dirty = true;
    onDirty?.();
  };

  const observer =
    typeof ResizeObserver !== "undefined" ? new ResizeObserver(markDirty) : null;
  observer?.observe(canvas);
  window.addEventListener("resize", markDirty);

  return {
    needsResize: () => dirty || getRatio() !== cleanRatio,
    markDirty,
    markClean: (ratio) => {
      dirty = false;
      cleanRatio = ratio;
    },
    destroy: () => {
      observer?.disconnect();
      window.removeEventListener("resize", markDirty);
    },
  };
}

export function mergeClearColor(
  current: ClearColor,
  next: Partial<ClearColor>,
): ClearColor {
  return {
    r: clampColorChannel(next.r ?? current.r),
    g: clampColorChannel(next.g ?? current.g),
    b: clampColorChannel(next.b ?? current.b),
    a: clampColorChannel(next.a ?? current.a),
  };
}

export type RenderSubscribeOptions = {
  layer?: number;
  overlay?: boolean;
  phase?: "opaque" | "transparent";
  transmission?: boolean;
  getSortDepth?: () => number;
};

export type SubscriberRegistry<RenderCb, PostCb> = {
  subscribeRender: (callback: RenderCb, options?: RenderSubscribeOptions) => () => void;
  /** `active` (default always) lets a subscriber sit a frame out: with none active the frame goes straight to the canvas. */
  subscribePostRender: (callback: PostCb, options?: { active?: () => boolean }) => () => void;
  /**
   * Opaque subscribers sorted by layer then insertion order; cache rebuilt
   * lazily. `"scene"` / `"overlay"` pick one stage; with no stage, overlay
   * subscribers come last (on top), for frames without a separate overlay target.
   */
  getSortedRenderSubscribers: (stage?: "scene" | "overlay") => Array<{ callback: RenderCb }>;
  /** Transparent subscribers sorted back-to-front (smaller depth first). */
  getSortedTransparentSubscribers: () => Array<{ callback: RenderCb }>;
  hasTransparentSubscribers: () => boolean;
  hasTransmissionSubscribers: () => boolean;
  hasOverlaySubscribers: () => boolean;
  hasPostSubscribers: () => boolean;
  forEachPost: (fn: (callback: PostCb) => void) => void;
  clear: () => void;
};

/**
 * Render/post subscriber bookkeeping shared by both engines. `onSubscribe`
 * (the settle loop's requestFrame) fires whenever a subscriber is added.
 */
export function createSubscriberRegistry<RenderCb, PostCb>(
  onSubscribe: () => void,
): SubscriberRegistry<RenderCb, PostCb> {
  type Entry = {
    id: number;
    layer: number;
    order: number;
    overlay: boolean;
    phase: "opaque" | "transparent";
    transmission: boolean;
    getSortDepth?: () => number;
    callback: RenderCb;
  };

  let nextId = 1;
  let nextOrder = 0;
  const renderSubscribers = new Map<number, Entry>();
  const postRenderSubscribers = new Map<PostCb, (() => boolean) | undefined>();
  let sortedOpaqueCache: Entry[] | null = null;
  let transparentCount = 0;
  let transmissionCount = 0;

  return {
    subscribeRender: (callback, options = {}) => {
      const id = nextId++;
      const layer = Number.isFinite(options.layer) ? (options.layer as number) : 0;
      const transmission = Boolean(options.transmission);
      const phase: "opaque" | "transparent" =
        options.phase === "transparent" || transmission ? "transparent" : "opaque";
      const entry: Entry = {
        id,
        layer,
        order: nextOrder++,
        overlay: Boolean(options.overlay),
        phase,
        transmission,
        getSortDepth: options.getSortDepth,
        callback,
      };
      renderSubscribers.set(id, entry);
      if (phase === "transparent") transparentCount += 1;
      if (transmission) transmissionCount += 1;
      sortedOpaqueCache = null;
      onSubscribe();
      return () => {
        const removed = renderSubscribers.get(id);
        if (!removed) return;
        renderSubscribers.delete(id);
        if (removed.phase === "transparent") transparentCount -= 1;
        if (removed.transmission) transmissionCount -= 1;
        sortedOpaqueCache = null;
      };
    },
    subscribePostRender: (callback, options = {}) => {
      postRenderSubscribers.set(callback, options.active);
      onSubscribe();
      return () => {
        postRenderSubscribers.delete(callback);
      };
    },
    getSortedRenderSubscribers: (stage) => {
      if (!sortedOpaqueCache) {
        sortedOpaqueCache = Array.from(renderSubscribers.values())
          .filter((entry) => entry.phase === "opaque")
          .sort((a, b) => {
            if (a.overlay !== b.overlay) return a.overlay ? 1 : -1;
            if (a.layer !== b.layer) return a.layer - b.layer;
            return a.order - b.order;
          });
      }
      if (!stage) return sortedOpaqueCache;
      const overlay = stage === "overlay";
      return sortedOpaqueCache.filter((entry) => entry.overlay === overlay);
    },
    getSortedTransparentSubscribers: () => {
      if (transparentCount === 0) return [];
      const list: Array<{ entry: Entry; depth: number }> = [];
      for (const entry of renderSubscribers.values()) {
        if (entry.phase !== "transparent") continue;
        const raw = entry.getSortDepth?.();
        list.push({ entry, depth: Number.isFinite(raw) ? (raw as number) : 0 });
      }
      list.sort((a, b) => {
        if (a.depth !== b.depth) return a.depth - b.depth;
        if (a.entry.layer !== b.entry.layer) return a.entry.layer - b.entry.layer;
        return a.entry.order - b.entry.order;
      });
      return list.map((item) => item.entry);
    },
    hasTransparentSubscribers: () => transparentCount > 0,
    hasTransmissionSubscribers: () => transmissionCount > 0,
    hasOverlaySubscribers: () => {
      for (const entry of renderSubscribers.values()) if (entry.overlay) return true;
      return false;
    },
    hasPostSubscribers: () => {
      for (const active of postRenderSubscribers.values()) if (!active || active()) return true;
      return false;
    },
    forEachPost: (fn) => postRenderSubscribers.forEach((active, callback) => { if (!active || active()) fn(callback); }),
    clear: () => {
      renderSubscribers.clear();
      postRenderSubscribers.clear();
      sortedOpaqueCache = null;
      transparentCount = 0;
      transmissionCount = 0;
    },
  };
}

/**
 * ensureSceneTarget pattern shared by both engines: recreate the offscreen
 * target when the canvas backing-store size no longer matches it.
 */
export function ensureSizedTarget<
  T extends { width: number; height: number; destroy: () => void },
>(
  canvas: HTMLCanvasElement,
  target: T | null,
  create: (width: number, height: number) => T,
): T {
  const width = Math.max(1, canvas.width);
  const height = Math.max(1, canvas.height);
  if (target && target.width === width && target.height === height) {
    return target;
  }
  target?.destroy();
  return create(width, height);
}
