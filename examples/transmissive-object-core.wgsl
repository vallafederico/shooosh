fn fsMain() -> vec4f {
  let n: vec3f = normalize(vNormal);
  let v: vec3f = normalize(vViewDir);
  let albedo: vec3f = vec3f(uUni.values1.x, uUni.values1.y, uUni.values1.z);
  let metallic: f32 = clamp(uUni.values0.y, 0.0, 1.0);
  let emissive: f32 = clamp(uUni.values0.z, 0.0, 1.0);

  let keyDir: vec3f = normalize(vec3f(0.55, 0.82, 0.65));
  let fillDir: vec3f = normalize(vec3f(-0.7, -0.25, 0.5));
  let key: f32 = clamp(dot(n, keyDir), 0.0, 1.0);
  let fill: f32 = clamp(dot(n, fillDir), 0.0, 1.0);
  let halfKey: vec3f = normalize(keyDir + v);
  let spec: f32 = pow(clamp(dot(n, halfKey), 0.0, 1.0), mix(16.0, 48.0, metallic));
  let rim: f32 = pow(1.0 - clamp(dot(n, v), 0.0, 1.0), 2.5);

  let ambient: vec3f = albedo * (0.28 + 0.14 * clamp(n.y * 0.5 + 0.5, 0.0, 1.0));
  let diffuse: vec3f = albedo * (key * 0.72 + fill * 0.26) * (1.0 - metallic * 0.55);
  let specColor: vec3f = mix(vec3f(0.95, 0.97, 1.0), albedo * 1.15, metallic);
  let lit: vec3f = ambient + diffuse + specColor * spec * (0.28 + 0.65 * metallic) + specColor * rim * 0.12;
  let color: vec3f = mix(lit, albedo * 1.15, emissive);
  return vec4f(color, 1.0);
}
