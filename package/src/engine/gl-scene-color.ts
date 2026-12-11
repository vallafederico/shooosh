/**
 * Internal per-frame carrier for the WebGL2 opaque scene colour texture
 * (`uSceneColor`). Keeps WebGLTexture out of public EngineFrame types and out
 * of WebGPU-only builds. Not a public import.
 */

let currentGlSceneColor: WebGLTexture | null = null;

export function runWithGlSceneColor<T>(texture: WebGLTexture | null, fn: () => T): T {
  const previous = currentGlSceneColor;
  currentGlSceneColor = texture;
  try {
    return fn();
  } finally {
    currentGlSceneColor = previous;
  }
}

export function getGlSceneColor(): WebGLTexture | null {
  return currentGlSceneColor;
}
