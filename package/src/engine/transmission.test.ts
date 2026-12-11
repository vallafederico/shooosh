import { expect, test } from "bun:test"
import { createSubscriberRegistry } from "./engine-utils"
import { getGlSceneColor, runWithGlSceneColor } from "./gl-scene-color"
import type { EngineFrame } from "./engine"

const DUMMY_FRAME = {
  now: 0,
  delta: 16,
  canvas: { width: 640, height: 480 } as HTMLCanvasElement,
} as EngineFrame

test("subscriber registry runs opaque before transparent and sorts transparent back-to-front", () => {
  let wakeCount = 0
  const registry = createSubscriberRegistry<(frame: EngineFrame) => void, () => void>(() => {
    wakeCount += 1
  })
  const order: string[] = []

  // Transparent object registered first still draws after opaque, sorted by depth (far -> near).
  registry.subscribeRender(
    () => {
      order.push("trans-near")
    },
    { layer: 0, phase: "transparent", getSortDepth: () => -1 },
  )
  registry.subscribeRender(
    () => {
      order.push("opaque-high")
    },
    { layer: 50 },
  )
  registry.subscribeRender(
    () => {
      order.push("trans-far")
    },
    { layer: 0, phase: "transparent", getSortDepth: () => -5 },
  )
  registry.subscribeRender(
    () => {
      order.push("opaque-low")
    },
    { layer: -10 },
  )
  registry.subscribeRender(
    () => {
      order.push("trans-mid")
    },
    { layer: 0, phase: "transparent", transmission: true, getSortDepth: () => -3 },
  )

  expect(wakeCount).toBe(5)
  expect(registry.hasTransparentSubscribers()).toBe(true)
  expect(registry.hasTransmissionSubscribers()).toBe(true)

  for (const sub of registry.getSortedRenderSubscribers()) sub.callback(DUMMY_FRAME)
  for (const sub of registry.getSortedTransparentSubscribers()) sub.callback(DUMMY_FRAME)

  expect(order).toEqual([
    "opaque-low",
    "opaque-high",
    "trans-far",
    "trans-mid",
    "trans-near",
  ])
})

test("subscriber registry tracks transparent and transmission demand with zero cost when removed", () => {
  const registry = createSubscriberRegistry<(frame: EngineFrame) => void, () => void>(() => {})
  expect(registry.hasTransparentSubscribers()).toBe(false)
  expect(registry.hasTransmissionSubscribers()).toBe(false)

  const unsubOpaque = registry.subscribeRender(() => {}, { layer: 0 })
  expect(registry.hasTransparentSubscribers()).toBe(false)
  expect(registry.hasTransmissionSubscribers()).toBe(false)

  const unsubTransmissive = registry.subscribeRender(() => {}, {
    phase: "transparent",
    transmission: true,
    getSortDepth: () => -2,
  })
  expect(registry.hasTransparentSubscribers()).toBe(true)
  expect(registry.hasTransmissionSubscribers()).toBe(true)

  unsubTransmissive()
  expect(registry.hasTransparentSubscribers()).toBe(false)
  expect(registry.hasTransmissionSubscribers()).toBe(false)
  expect(registry.getSortedTransparentSubscribers().length).toBe(0)

  unsubOpaque()
  expect(registry.getSortedRenderSubscribers().length).toBe(0)
})

test("runWithGlSceneColor exposes texture during transparent pass and cleans up even on throw", () => {
  const fakeTexture = { id: "scene-color" } as unknown as WebGLTexture
  expect(getGlSceneColor()).toBeNull()

  let seen: WebGLTexture | null = null
  runWithGlSceneColor(fakeTexture, () => {
    seen = getGlSceneColor()
  })
  expect(seen).toBe(fakeTexture)
  expect(getGlSceneColor()).toBeNull()

  expect(() =>
    runWithGlSceneColor(fakeTexture, () => {
      throw new Error("boom")
    }),
  ).toThrow("boom")
  expect(getGlSceneColor()).toBeNull()
})
