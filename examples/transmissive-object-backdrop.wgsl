fn fsMain() -> vec4f {
  let aspect: f32 = max(uUni.values0.x, 0.25);
  let p: vec2f = (vUv - vec2f(0.5)) * vec2f(aspect, 1.0);

  let paper: vec3f = vec3f(0.915, 0.91, 0.88);
  let warm: vec3f = vec3f(0.82, 0.84, 0.81);
  var color: vec3f = mix(paper, warm, clamp(vUv.y * 0.85 + abs(p.x) * 0.18, 0.0, 1.0));

  // Crisp drafting grid so refraction through the frosted bevels is immediately legible.
  let gridCell: vec2f = abs(fract(p * 8.0 - vec2f(0.5)) - vec2f(0.5)) / 8.0;
  let lineDist: f32 = min(gridCell.x, gridCell.y);
  let gridLine: f32 = 1.0 - smoothstep(0.0012, 0.0028, lineDist);
  color = mix(color, vec3f(0.62, 0.65, 0.63), gridLine * 0.38);

  // Subtle geometric studio accents behind the cube to highlight chromatic bending.
  let stripe: f32 = 1.0 - smoothstep(0.042, 0.046, abs(p.y + 0.14));
  color = mix(color, vec3f(0.14, 0.21, 0.26), stripe * 0.85);
  let accent: f32 = 1.0 - smoothstep(0.016, 0.02, abs(p.y - 0.17));
  color = mix(color, vec3f(0.86, 0.34, 0.16), accent * 0.9);

  return vec4f(color, 1.0);
}
