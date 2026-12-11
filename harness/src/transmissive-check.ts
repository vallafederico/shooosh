/**
 * Smoke check for transparent & transmissive createObject on both backends.
 * Query params:
 *   ?backend=webgpu|webgl2|auto
 *   ?rawGlsl=1 (WebGL2 only: exercises raw fragmentGlsl with vWorldPos/vViewDir/uViewport/uSceneColor)
 */
import { createCanvasScene, createObject } from "shooosh"
import { compileShader } from "shooosh/compiler"

const params = new URLSearchParams(location.search)
const backendParam = params.get("backend")
const backend =
  backendParam === "webgpu" || backendParam === "webgl2" ? backendParam : "auto"
const rawGlsl = params.get("rawGlsl") === "1"
const report = document.querySelector("#report")!
const log = (data: unknown) => {
  report.textContent = JSON.stringify(data, null, 2)
  ;(window as unknown as Record<string, unknown>).__transmissiveReport = data
}

const backdropShader = compileShader(`fn fsMain() -> vec4f {
  let left: vec3f = vec3f(0.85, 0.18, 0.15);
  let right: vec3f = vec3f(0.15, 0.32, 0.85);
  let split: f32 = clamp(uUni.values0.x, 0.0, 1.0);
  let base: vec3f = mix(left, right, step(split, vUv.x));
  return vec4f(base, 1.0);
}`)

const innerShader = compileShader(`fn fsMain() -> vec4f {
  let n: vec3f = normalize(vNormal);
  let l: f32 = clamp(dot(n, normalize(vec3f(0.4, 0.7, 0.6))), 0.25, 1.0);
  return vec4f(vec3f(0.2, 0.92, 0.38) * l, 1.0);
}`)

const shellWgsl = `fn fsMain() -> vec4f {
  let n: vec3f = normalize(vNormal);
  let v: vec3f = normalize(vViewDir);
  let refr: vec3f = refract(-v, n, 1.0 / 1.48);
  let uv: vec2f = clamp(vScreenUv + vec2f(refr.x, -refr.y) * 0.06, vec2f(0.01), vec2f(0.99));
  let scene: vec3f = textureSampleLevel(uSceneColor, uSampler, uv, 2.0).rgb;
  let fresnel: f32 = 0.04 + 0.96 * pow(1.0 - clamp(dot(n, v), 0.0, 1.0), 4.0);
  let heightTint: f32 = clamp(vWorldPos.y * 0.4 + 0.5, 0.0, 1.0);
  let col: vec3f = mix(scene * mix(0.88, 1.0, heightTint), vec3f(1.0), fresnel * 0.45);
  return vec4f(col, 1.0);
}`

const shellRawGlsl = `#version 300 es
precision highp float;
in vec3 vNormal;
in vec2 vUv;
in vec3 vWorldPos;
in vec3 vViewDir;
uniform vec4 uUni[4];
uniform vec4 uCameraPos;
uniform vec4 uViewport;
uniform sampler2D uSceneColor;
out vec4 outColor;
void main() {
  vec3 n = normalize(vNormal);
  vec3 v = normalize(vViewDir);
  vec2 screenUv = vec2(gl_FragCoord.x * uViewport.z, 1.0 - gl_FragCoord.y * uViewport.w);
  vec3 refr = refract(-v, n, 1.0 / 1.48);
  vec2 uv = clamp(screenUv + vec2(refr.x, -refr.y) * 0.06, vec2(0.01), vec2(0.99));
  vec3 scene = textureLod(uSceneColor, uv, 2.0).rgb;
  float fresnel = 0.04 + 0.96 * pow(1.0 - clamp(dot(n, v), 0.0, 1.0), 4.0);
  float dist = length(uCameraPos.xyz - vWorldPos);
  vec3 col = mix(scene, vec3(1.0), fresnel * 0.45) * clamp(dist * 0.25, 0.9, 1.0);
  outColor = vec4(col, 1.0);
}`

const glassBadgeShader = compileShader(`fn fsMain() -> vec4f {
  // Premultiplied translucent yellow overlay to check back-to-front transparent blending.
  let a: f32 = 0.35;
  return vec4f(vec3f(1.0, 0.9, 0.2) * a, a);
}`)

try {
  const canvas = document.querySelector<HTMLCanvasElement>("#gl")!
  const scene = createCanvasScene(canvas, {
    backend,
    dpr: { max: 1 },
    screen: { renderLayer: -10, shaders: backdropShader, uni: { value1: 0.5 } },
  })
  await scene.getInitPromise()
  const engine = scene.getEngine()
  if (!engine) throw new Error("No GPU engine available")

  const camera = { fov: 45, distance: 4.5 }
  const placement = { centerX: 0, centerY: 0, scale: 1.4 }

  const inner = createObject(null, {
    shape: "cube",
    scale: 0.36,
    placement,
    camera,
    cull: "back",
    rotationX: 0.35,
    rotationY: 0.45,
    shaders: innerShader,
  })

  const shell = createObject(null, {
    shape: { type: "roundedBox", width: 1.35, height: 1.35, depth: 1.35, rounding: 0.16 },
    placement,
    camera,
    transparent: true,
    transmission: true,
    cull: "back",
    rotationX: 0.35,
    rotationY: 0.45,
    shaders: rawGlsl ? { fragmentGlsl: shellRawGlsl } : compileShader(shellWgsl),
  })

  const badge = createObject(null, {
    shape: "cube",
    scale: 0.22,
    placement,
    camera,
    positionX: 0.55,
    positionY: -0.35,
    positionZ: 0.85,
    transparent: true,
    cull: "back",
    shaders: glassBadgeShader,
  })

  engine.requestFrame()
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  const gl = canvas.getContext("webgl2")
  log({
    ok: true,
    backend: engine.backend,
    rawGlsl,
    glError: gl ? gl.getError() : null,
    canvas: { width: canvas.width, height: canvas.height },
  })

  window.addEventListener(
    "pagehide",
    () => {
      badge.destroy()
      shell.destroy()
      inner.destroy()
      scene.destroy()
    },
    { once: true },
  )
} catch (error) {
  log({ ok: false, error: String(error) })
}
