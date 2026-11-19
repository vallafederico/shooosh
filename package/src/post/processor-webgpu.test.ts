import { expect, test } from "bun:test"
import { bloomEffectWgsl, grainEffectWgsl } from "../../../examples/post-shaders"
import { POST_EXTRA_TEXTURE_BINDING, resolvePostTextureView, wrapWgslPostEffect } from "./processor-webgpu"

test("post wrap injects the Uni struct, texture bindings, and the entry points", () => {
  const src = wrapWgslPostEffect(
    `fn applyEffect(color: vec4f, uv: vec2f, resolution: vec2f, uni: Uni) -> vec4f { return color; }`,
  )
  expect(src).toContain("struct Uni")
  expect(src).toContain("var<uniform> uUni: Uni")
  expect(src).toContain("var uSampler: sampler")
  expect(src).toContain("var uTexture: texture_2d<f32>")
  expect(src).toContain("fn vsMain")
  expect(src).toContain("fn fsEntry")
  expect(src).toContain("applyEffect(color, in.uv, uUni.resolution, uUni)")
})

test("post wrap strips @fragment from the effect source", () => {
  const src = wrapWgslPostEffect(`@fragment
fn applyEffect(color: vec4f, uv: vec2f, resolution: vec2f, uni: Uni) -> vec4f { return color; }
`)
  expect(src).not.toMatch(/@fragment\s+fn applyEffect/)
  expect(src).toContain("@fragment\nfn fsEntry")
})

for (const [name, source] of Object.entries({ bloomEffectWgsl, grainEffectWgsl })) {
  test(`${name} matches the WGSL applyEffect contract`, () => {
    expect(source).toContain("fn applyEffect(color: vec4f, uv: vec2f, resolution: vec2f, uni: Uni)")
    expect(source).not.toContain("#version")
    expect(wrapWgslPostEffect(source)).toContain("fn fsEntry")
  })
}

const APPLY = `fn applyEffect(color: vec4f, uv: vec2f, resolution: vec2f, uni: Uni) -> vec4f { return textureSample(uVelocity, uSampler, uv); }`

test("post wrap declares an effect's textureUniforms at bindings 5+, in order", () => {
  const src = wrapWgslPostEffect(APPLY, ["uVelocity", "uDye"])
  expect(src).toContain("@group(0) @binding(5) var uVelocity: texture_2d<f32>;")
  expect(src).toContain("@group(0) @binding(6) var uDye: texture_2d<f32>;")
  // Declared before the effect body that samples them.
  expect(src.indexOf("var uVelocity")).toBeLessThan(src.indexOf("fn applyEffect"))
})

test("post wrap without textureUniforms adds no extra bindings", () => {
  expect(wrapWgslPostEffect(APPLY)).not.toContain(`@binding(${POST_EXTRA_TEXTURE_BINDING})`)
})

test("resolvePostTextureView takes a view, a texture handle, or a texture, and caches views per texture", () => {
  const views = new WeakMap<object, never>()
  const view = { id: "view" }
  expect(resolvePostTextureView({ view }, views)).toBe(view as never)

  let created = 0
  const texture = { createView: () => ({ id: `made-${++created}` }) }
  const first = resolvePostTextureView({ texture }, views)
  const again = resolvePostTextureView({ texture }, views)
  expect(first).toBe(again)
  expect(created).toBe(1)
  // The texture object itself works too, sharing the cached view.
  expect(resolvePostTextureView(texture, views)).toBe(first)
})

test("resolvePostTextureView returns null for nothing, WebGL2 handles and junk", () => {
  const views = new WeakMap<object, never>()
  expect(resolvePostTextureView(null, views)).toBeNull()
  expect(resolvePostTextureView(undefined, views)).toBeNull()
  expect(resolvePostTextureView({ texture: {}, gl: {} }, views)).toBeNull()
  expect(resolvePostTextureView({ texture: 42 }, views)).toBeNull()
  expect(resolvePostTextureView("uVelocity", views)).toBeNull()
})
