fn fsMain() -> vec4f {
  let n: vec3f = normalize(vNormal);
  let v: vec3f = normalize(vViewDir);
  let ndv: f32 = clamp(dot(n, v), 0.0, 1.0);
  let fresnel: f32 = 0.04 + 0.96 * pow(1.0 - ndv, 4.0);
  let edge: f32 = pow(1.0 - ndv, 1.5);

  // Refract view ray through the epoxy shell (IOR ~ 1.48) into top-origin screen UV.
  let refr: vec3f = refract(-v, n, 1.0 / 1.48);
  let aspect: f32 = max(uUni.values0.x, 0.25);
  let bend: vec2f = vec2f(refr.x / aspect, -refr.y) * (0.075 + 0.045 * edge);
  let chroma: vec2f = bend * 0.14;

  // Frost roughness drives the mip level sampled from uSceneColor.
  let frost: f32 = clamp(uUni.values0.y, 0.0, 5.0);
  let lod: f32 = frost + edge * 1.15;

  let uvR: vec2f = clamp(vScreenUv + bend + chroma, vec2f(0.002), vec2f(0.998));
  let uvG: vec2f = clamp(vScreenUv + bend, vec2f(0.002), vec2f(0.998));
  let uvB: vec2f = clamp(vScreenUv + bend - chroma, vec2f(0.002), vec2f(0.998));

  let r: f32 = textureSampleLevel(uSceneColor, uSampler, uvR, lod).r;
  let g: f32 = textureSampleLevel(uSceneColor, uSampler, uvG, lod).g;
  let b: f32 = textureSampleLevel(uSceneColor, uSampler, uvB, lod).b;
  let sharp: vec3f = textureSampleLevel(uSceneColor, uSampler, uvG, max(frost - 0.85, 0.0)).rgb;

  // Blend frosted mip scatter with sharper central transmission and subtle resin tint.
  var transmitted: vec3f = mix(vec3f(r, g, b), sharp, 0.24 * (1.0 - edge));
  let heightGrad: f32 = clamp(vWorldPos.y * 0.45 + 0.5, 0.0, 1.0);
  let epoxyTint: vec3f = mix(vec3f(0.87, 0.92, 0.95), vec3f(0.95, 0.98, 0.99), heightGrad);
  transmitted = transmitted * mix(vec3f(1.0), epoxyTint, 0.38 + 0.32 * edge);
  let frostHaze: vec3f = mix(vec3f(0.79, 0.85, 0.88), vec3f(0.90, 0.94, 0.96), heightGrad);
  transmitted = mix(transmitted, frostHaze, 0.11 + 0.17 * edge);

  // Studio key + fill highlights and grazing Fresnel sheen.
  let keyDir: vec3f = normalize(vec3f(0.55, 0.82, 0.65));
  let fillDir: vec3f = normalize(vec3f(-0.75, -0.35, 0.55));
  let halfKey: vec3f = normalize(keyDir + v);
  let halfFill: vec3f = normalize(fillDir + v);
  let specKey: f32 = pow(clamp(dot(n, halfKey), 0.0, 1.0), 42.0);
  let specFill: f32 = pow(clamp(dot(n, halfFill), 0.0, 1.0), 18.0);

  let refl: vec3f = mix(vec3f(0.46, 0.55, 0.63), vec3f(0.98, 0.99, 1.0), clamp(n.y * 0.5 + 0.5, 0.0, 1.0));
  var color: vec3f = mix(transmitted, refl, fresnel * 0.56);
  color = color + vec3f(1.0, 0.99, 0.96) * specKey * 0.52;
  color = color + vec3f(0.74, 0.88, 1.0) * specFill * 0.22;
  color = color + vec3f(0.92, 0.97, 1.0) * pow(1.0 - ndv, 3.2) * 0.24;

  // Premultiplied alpha: uSceneColor already holds the opaque scene behind the shell.
  return vec4f(color, 1.0);
}
