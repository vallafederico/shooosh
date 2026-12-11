declare const __SHOOOSH_GPU__: boolean;
declare const __SHOOOSH_GL__: boolean;
/**
 * ObjectManager — mesh draw on both backends. Not a public import.
 *
 * How to use: createObject() wraps this. WebGPU goes through gpu-object.ts
 * (loaded on the first webgpu frame) and depth-tests against the engine's scene
 * depth buffer; WebGL2 keeps the GLSL path below.
 *
 * Docs: docs/api.md
 */

import { getDefaultEngine, type EngineFrame } from "../engine/engine";
import { getGlSceneColor } from "../engine/gl-scene-color";
import {
  ensureWatchableUni,
  type UniWatchController,
  type UniValues,
} from "../engine/uni";
import {
  computeObjectMatrices,
  createObjectGeometry,
  createObjectMatrixScratch,
  getElementObjectPlacement,
  getScreenObjectPlacement,
  isMvpVisible,
  type ObjectShape,
} from "./object.utils";
import { compileProgramAsync } from "../shaders/compile";
import { createLazyGpuFactory } from "./pending-attach";
import { createPrimitiveLifecycle, type PrimitiveLifecycle } from "./primitive-lifecycle";

const ensureGpuObjectFactory = /* @__PURE__ */ createLazyGpuFactory({
  label: "object",
  load: () => import("./gpu-object").then((m) => m.createGpuObjectRenderer),
});

type ObjectRenderer = {
  render: (frame: EngineFrame) => boolean;
  destroy: () => void;
};

export type ObjectShaders = {
  wgsl?: string;
  vertex?: string;
  fragment?: string;
  /** Use a raw GLSL fragment shader (WebGL2). */
  fragmentGlsl?: string;
};

/** Face culling mode for `createObject`. Defaults to `"none"`. */
export type ObjectCullMode = "back" | "front" | "none";

/**
 * Env/mask maps: pass `loadTexture(...).texture` (TextureHandle) or the full
 * loader result. WebGL2 matches on `gl`; WebGPU uses `createView()`.
 */
type ObjectEnvMapHandle = {
  texture?: unknown;
  gl?: WebGL2RenderingContext;
  createView?: () => unknown;
  backend?: string;
};

type ObjectMaskMapHandle = ObjectEnvMapHandle;

/** Resolve a WebGL2 texture from a TextureHandle or nested loader result. */
function resolveGlMapTexture(
  handle: ObjectEnvMapHandle | null | undefined,
  gl: WebGL2RenderingContext,
): WebGLTexture | null {
  if (!handle) return null;
  const inner =
    typeof handle.createView === "function"
      ? handle
      : ((handle.texture as ObjectEnvMapHandle | undefined) ?? null);
  if (!inner || inner.gl !== gl) return null;
  const tex = inner.texture;
  if (!tex || typeof (tex as { createView?: unknown }).createView === "function") {
    return null;
  }
  return tex as WebGLTexture;
}

/** Explicit placement when not using a DOM element. NDC: centerX/centerY in [-1, 1]. scale: multiplier of default size (1 = default, 2 = twice as big). */
export type ScreenPlacement = {
  centerX?: number;
  centerY?: number;
  scale?: number;
};

export type ObjectOptions = {
  layer?: number;
  shaders?: ObjectShaders;
  frustumCulling?: boolean;
  shape?: ObjectShape;
  scale?: number;
  rotationX?: number;
  rotationY?: number;
  rotationZ?: number;
  /** World-space translation, applied after scale and rotation. */
  positionX?: number;
  positionY?: number;
  positionZ?: number;
  /** When set, object is placed by this instead of a DOM element. Use with createObject(null, options). */
  placement?: ScreenPlacement;
  onFrame?: (
    object: ObjectManager,
    frame: EngineFrame,
  ) => ObjectManager | void;
  camera?: {
    enabled?: boolean;
    fov?: number;
    near?: number;
    far?: number;
    distance?: number;
  };
  uni?: UniValues;
  /** Optional environment map used by fragment shaders that sample uEnvMap. */
  envMap?: ObjectEnvMapHandle | null;
  /** Optional mask map used by fragment shaders that sample uMaskMap. */
  maskMap?: ObjectMaskMapHandle | null;
  /**
   * Enable premultiplied alpha blending, turn off depth writes (keeps depth
   * testing), and draw after all opaque objects sorted back-to-front.
   * Defaults to `true` when `transmission: true`, otherwise `false`.
   */
  transparent?: boolean;
  /** Override depth writes explicitly. Defaults to `!transparent`. */
  depthWrite?: boolean;
  /** Face culling mode (`"back" | "front" | "none"`). Defaults to `"none"`. */
  cull?: ObjectCullMode;
  /**
   * Copy the opaque colour target once per frame into a mipmapped texture
   * before transparent objects draw and bind it as `uSceneColor` so shaders can
   * refract and frost the scene behind this object.
   */
  transmission?: boolean;
};

export class ObjectManager {
  private element: HTMLElement | null;
  private options: ObjectOptions;
  private uni: UniWatchController;
  private transform = {
    scale: 1,
    rotationX: 0,
    rotationY: 0,
    rotationZ: 0,
    positionX: 0,
    positionY: 0,
    positionZ: 0,
  };
  private lifecycle: PrimitiveLifecycle<ObjectRenderer>;

  constructor(element: HTMLElement | null, options: ObjectOptions = {}) {
    this.element = element;
    this.options = options;
    this.uni = ensureWatchableUni(options.uni ?? { value1: 1 });
    this.transform.scale = options.scale ?? 1;
    this.transform.rotationX = options.rotationX ?? 0;
    this.transform.rotationY = options.rotationY ?? 0;
    this.transform.rotationZ = options.rotationZ ?? 0;
    this.transform.positionX = options.positionX ?? 0;
    this.transform.positionY = options.positionY ?? 0;
    this.transform.positionZ = options.positionZ ?? 0;
    const isTransmission = Boolean(options.transmission);
    const isTransparent = options.transparent ?? isTransmission;
    const phase = isTransparent || isTransmission ? "transparent" : "opaque";
    this.lifecycle = createPrimitiveLifecycle<ObjectRenderer>({
      layer: options.layer ?? 20,
      phase,
      transmission: isTransmission,
      getSortDepth:
        phase === "transparent"
          ? () => {
              const camEnabled = this.options.camera?.enabled ?? true;
              const distance = this.options.camera?.distance ?? 2.6;
              return camEnabled
                ? this.transform.positionZ - distance
                : this.transform.positionZ;
            }
          : undefined,
      createRenderer: (frame) => {
        if ((typeof __SHOOOSH_GPU__ === "undefined" || __SHOOOSH_GPU__) && frame.backend === "webgpu") {
          const createGpuRenderer = ensureGpuObjectFactory();
          if (!createGpuRenderer) return null;
          return createGpuRenderer(
            this.element,
            this.options,
            this.uni,
            this.transform,
          );
        }
        if ((typeof __SHOOOSH_GL__ === "undefined" || __SHOOOSH_GL__) && frame.gl) {
          return createObjectRenderer(
            this.element,
            frame,
            this.options,
            this.uni,
            this.transform,
          );
        }
        return null;
      },
      renderFrame: (renderer, frame) => {
        // Match createItem: onFrame first so setTransform/setUni keep the settle
        // loop hot before (and even if) this draw is skipped.
        this.options.onFrame?.(this, frame);
        renderer.render(frame);
      },
    });
  }

  setUni(next: Partial<UniValues>) {
    this.uni.set(next);
  }

  getUni() {
    return this.uni.target;
  }

  setTransform(next: Partial<typeof this.transform>) {
    let changed = false;
    if (typeof next.scale === "number" && next.scale !== this.transform.scale) {
      this.transform.scale = next.scale;
      changed = true;
    }
    if (
      typeof next.rotationX === "number" &&
      next.rotationX !== this.transform.rotationX
    ) {
      this.transform.rotationX = next.rotationX;
      changed = true;
    }
    if (
      typeof next.rotationY === "number" &&
      next.rotationY !== this.transform.rotationY
    ) {
      this.transform.rotationY = next.rotationY;
      changed = true;
    }
    if (
      typeof next.rotationZ === "number" &&
      next.rotationZ !== this.transform.rotationZ
    ) {
      this.transform.rotationZ = next.rotationZ;
      changed = true;
    }
    for (const key of ["positionX", "positionY", "positionZ"] as const) {
      const value = next[key];
      if (typeof value === "number" && Number.isFinite(value) && value !== this.transform[key]) {
        this.transform[key] = value;
        changed = true;
      }
    }
    if (changed) getDefaultEngine()?.requestFrame();
  }

  getTransform() {
    return this.transform;
  }

  destroy() {
    this.lifecycle.destroy();
  }
}

function getDefaultVertexShader() {
  return `#version 300 es
layout(location = 0) in vec3 aPosition;
layout(location = 1) in vec3 aNormal;
layout(location = 2) in vec2 aUv;
uniform mat4 uMvp;
uniform mat4 uModel;
uniform vec4 uCameraPos;
out vec3 vNormal;
out vec2 vUv;
out vec3 vWorldPos;
out vec3 vViewDir;
void main() {
  vec4 worldPos = uModel * vec4(aPosition, 1.0);
  gl_Position = uMvp * vec4(aPosition, 1.0);
  vNormal = normalize((uModel * vec4(aNormal, 0.0)).xyz);
  vUv = aUv;
  vWorldPos = worldPos.xyz;
  vViewDir = uCameraPos.w > 0.5 ? normalize(uCameraPos.xyz - worldPos.xyz) : vec3(0.0, 0.0, 1.0);
}`;
}

/** Default material: visualize normals as RGB (normal * 0.5 + 0.5). */
function getDefaultFragmentShader() {
  return `#version 300 es
precision highp float;
in vec3 vNormal;
in vec2 vUv;
out vec4 outColor;
void main() {
  outColor = vec4(mix(normalize(vNormal) * 0.5 + vec3(0.5), vec3(vUv, 0.0), 0.0), 1.0);
}`;
}

function getSolidTexture(
  gl: WebGL2RenderingContext,
  rgba: [number, number, number, number],
) {
  const texture = gl.createTexture();
  if (!texture) {
    throw new Error("Failed to create fallback WebGL texture.");
  }
  gl.bindTexture(gl.TEXTURE_2D, texture);
  const pixel = new Uint8Array(rgba);
  gl.texImage2D(
    gl.TEXTURE_2D,
    0,
    gl.RGBA,
    1,
    1,
    0,
    gl.RGBA,
    gl.UNSIGNED_BYTE,
    pixel,
  );
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.bindTexture(gl.TEXTURE_2D, null);
  return texture;
}

function getShaderSource(options: ObjectOptions) {
  if (options.shaders?.fragmentGlsl) {
    return {
      vertex: getDefaultVertexShader(),
      fragment: options.shaders.fragmentGlsl,
    };
  }
  const wgslFragment =
    options.shaders?.fragment ?? options.shaders?.wgsl ?? null;
  if (wgslFragment) {
    throw new Error("WebGL2 requires a precompiled fragmentGlsl. Use shooosh/build or explicitly compileShader from shooosh/compiler.");
  }
  if (options.shaders?.vertex) {
    console.warn(
      "Custom WGSL vertex shaders are not supported on the WebGL runtime.",
    );
  }
  return {
    vertex: getDefaultVertexShader(),
    fragment: getDefaultFragmentShader(),
  };
}

function createObjectRenderer(
  element: HTMLElement | null,
  frame: EngineFrame,
  options: ObjectOptions,
  uni: UniWatchController,
  transform: {
    scale: number;
    rotationX: number;
    rotationY: number;
    rotationZ: number;
    positionX?: number;
    positionY?: number;
    positionZ?: number;
  },
): ObjectRenderer {
  const gl = frame.gl;
  if (!gl) {
    return { render: () => false, destroy() {} };
  }

  const useScreenPlacement = element == null;
  const screenPlacement: ScreenPlacement | undefined = useScreenPlacement
    ? (options.placement ?? { centerX: 0, centerY: 0, scale: 1 })
    : undefined;

  const isTransmission = Boolean(options.transmission);
  const isTransparent = options.transparent ?? isTransmission;
  const depthWrite = options.depthWrite ?? !isTransparent;
  const cull: ObjectCullMode = options.cull ?? "none";

  const geometry = createObjectGeometry(options.shape ?? "cube");

  const shader = getShaderSource(options);
  const asyncProgram = compileProgramAsync(
    gl,
    shader.vertex,
    shader.fragment,
    "object",
  );
  let program: WebGLProgram | null = null;

  const vao = gl.createVertexArray();
  const vertexBuffer = gl.createBuffer();
  const indexBuffer = gl.createBuffer();
  if (!vao || !vertexBuffer || !indexBuffer) {
    throw new Error("Failed to create WebGL buffers.");
  }
  gl.bindVertexArray(vao);
  gl.bindBuffer(gl.ARRAY_BUFFER, vertexBuffer);
  gl.bufferData(gl.ARRAY_BUFFER, geometry.vertices, gl.STATIC_DRAW);
  const strideBytes = geometry.vertexStride * 4;
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 3, gl.FLOAT, false, strideBytes, 0);
  gl.enableVertexAttribArray(1);
  gl.vertexAttribPointer(1, 3, gl.FLOAT, false, strideBytes, 12);
  if (geometry.vertexStride >= 8) {
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 2, gl.FLOAT, false, strideBytes, 24);
  } else {
    gl.disableVertexAttribArray(2);
    gl.vertexAttrib2f(2, 0.0, 0.0);
  }
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indexBuffer);
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, geometry.indices, gl.STATIC_DRAW);
  gl.bindVertexArray(null);

  const indexType =
    geometry.indices instanceof Uint32Array
      ? gl.UNSIGNED_INT
      : gl.UNSIGNED_SHORT;

  let uMvpLoc: WebGLUniformLocation | null = null;
  let uModelLoc: WebGLUniformLocation | null = null;
  let uCameraPosLoc: WebGLUniformLocation | null = null;
  let uViewportLoc: WebGLUniformLocation | null = null;
  let uEnvMapLoc: WebGLUniformLocation | null = null;
  let uMaskMapLoc: WebGLUniformLocation | null = null;
  let uSceneColorLoc: WebGLUniformLocation | null = null;
  let uHasUvLoc: WebGLUniformLocation | null = null;
  let uUniLoc: WebGLUniformLocation | null = null;
  // Mirror the WebGPU path: only shaders that name uEnvMap / uMaskMap /
  // uSceneColor get a texture, and 1×1 fallbacks exist only when needed.
  const strippedFragment = shader.fragment.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, "");
  const usesEnvMap = /\buEnvMap\b/.test(strippedFragment);
  const usesMaskMap = /\buMaskMap\b/.test(strippedFragment);
  const usesSceneColor = /\buSceneColor\b/.test(strippedFragment);
  let fallbackWhiteTexture: WebGLTexture | null = null;
  let fallbackBlackTexture: WebGLTexture | null = null;
  let envMapTexture: WebGLTexture | null = null;
  let maskMapTexture: WebGLTexture | null = null;
  if (usesEnvMap) {
    envMapTexture = resolveGlMapTexture(options.envMap, gl);
    if (!envMapTexture) {
      fallbackWhiteTexture = getSolidTexture(gl, [255, 255, 255, 255]);
      envMapTexture = fallbackWhiteTexture;
    }
  }
  if (usesMaskMap) {
    maskMapTexture = resolveGlMapTexture(options.maskMap, gl);
    if (!maskMapTexture) {
      fallbackBlackTexture = getSolidTexture(gl, [0, 0, 0, 255]);
      maskMapTexture = fallbackBlackTexture;
    }
  }
  if (usesSceneColor && !fallbackBlackTexture) {
    fallbackBlackTexture = getSolidTexture(gl, [0, 0, 0, 255]);
  }
  const matrixScratch = createObjectMatrixScratch();
  let uniValues = uni.toFloat32(16);
  const unsubscribeUni = uni.subscribe(() => {
    uniValues = uni.toFloat32(16);
  });

  return {
    render(nextFrame) {
      if (!program) {
        program = asyncProgram.poll();
        if (!program) return false; // shader still compiling — skip this frame
        uMvpLoc = gl.getUniformLocation(program, "uMvp");
        uModelLoc = gl.getUniformLocation(program, "uModel");
        uCameraPosLoc = gl.getUniformLocation(program, "uCameraPos");
        uViewportLoc = gl.getUniformLocation(program, "uViewport");
        uEnvMapLoc = gl.getUniformLocation(program, "uEnvMap");
        uMaskMapLoc = gl.getUniformLocation(program, "uMaskMap");
        uSceneColorLoc = gl.getUniformLocation(program, "uSceneColor");
        uHasUvLoc = gl.getUniformLocation(program, "uHasUv");
        uUniLoc = gl.getUniformLocation(program, "uUni");
      }
      const placement = useScreenPlacement
        ? getScreenObjectPlacement(nextFrame.canvas, screenPlacement)
        : getElementObjectPlacement(element!, nextFrame.canvas);
      if (!placement.isVisible) return false;

      const { model, mvp } = computeObjectMatrices({
        placement,
        transform,
        camera: options.camera,
        canvas: nextFrame.canvas,
        zeroToOneDepth: false,
        scratch: matrixScratch,
      });

      const cullingEnabled =
        !useScreenPlacement && (options.frustumCulling ?? true);
      if (cullingEnabled && !isMvpVisible(mvp)) {
        return false;
      }

      gl.enable(gl.DEPTH_TEST);
      gl.depthMask(depthWrite);
      if (cull === "none") {
        gl.disable(gl.CULL_FACE);
      } else {
        gl.enable(gl.CULL_FACE);
        gl.cullFace(cull === "front" ? gl.FRONT : gl.BACK);
      }
      if (isTransparent) {
        gl.enable(gl.BLEND);
        gl.blendFuncSeparate(
          gl.ONE,
          gl.ONE_MINUS_SRC_ALPHA,
          gl.ONE,
          gl.ONE_MINUS_SRC_ALPHA,
        );
      } else {
        gl.disable(gl.BLEND);
      }

      gl.useProgram(program!);
      if (uMvpLoc) gl.uniformMatrix4fv(uMvpLoc, false, mvp);
      if (uModelLoc) gl.uniformMatrix4fv(uModelLoc, false, model);
      if (uCameraPosLoc) {
        const camEnabled = options.camera?.enabled ?? true;
        const distance = options.camera?.distance ?? 2.6;
        gl.uniform4f(uCameraPosLoc, 0, 0, camEnabled ? distance : 0, camEnabled ? 1 : 0);
      }
      if (uViewportLoc) {
        const vw = Math.max(1, nextFrame.canvas.width);
        const vh = Math.max(1, nextFrame.canvas.height);
        gl.uniform4f(uViewportLoc, vw, vh, 1 / vw, 1 / vh);
      }
      if (uUniLoc) gl.uniform4fv(uUniLoc, uniValues);
      let boundSceneTex = false;
      if (uEnvMapLoc && envMapTexture) {
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, envMapTexture);
        gl.uniform1i(uEnvMapLoc, 0);
      }
      if (uMaskMapLoc && maskMapTexture) {
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, maskMapTexture);
        gl.uniform1i(uMaskMapLoc, 1);
      }
      if (uSceneColorLoc) {
        const sceneTex = getGlSceneColor() ?? fallbackBlackTexture;
        if (sceneTex) {
          gl.activeTexture(gl.TEXTURE2);
          gl.bindTexture(gl.TEXTURE_2D, sceneTex);
          gl.uniform1i(uSceneColorLoc, 2);
          boundSceneTex = true;
        }
      }
      if (uHasUvLoc) {
        gl.uniform1f(uHasUvLoc, geometry.vertexStride >= 8 ? 1 : 0);
      }
      gl.bindVertexArray(vao);
      gl.drawElements(gl.TRIANGLES, geometry.indices.length, indexType, 0);
      gl.bindVertexArray(null);

      // Restore GL state so subsequent draws and next-frame clears stay isolated.
      if (boundSceneTex) {
        gl.activeTexture(gl.TEXTURE2);
        gl.bindTexture(gl.TEXTURE_2D, null);
      }
      if (uMaskMapLoc && maskMapTexture) {
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, null);
      }
      if (uEnvMapLoc && envMapTexture) {
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, null);
      }
      if (isTransparent) gl.disable(gl.BLEND);
      if (!depthWrite) gl.depthMask(true);
      if (cull !== "none") gl.disable(gl.CULL_FACE);
      return true;
    },
    destroy() {
      unsubscribeUni();
      gl.deleteBuffer(vertexBuffer);
      gl.deleteBuffer(indexBuffer);
      gl.deleteVertexArray(vao);
      asyncProgram.destroy();
      if (fallbackWhiteTexture) gl.deleteTexture(fallbackWhiteTexture);
      if (fallbackBlackTexture) gl.deleteTexture(fallbackBlackTexture);
    },
  };
}
