import * as THREE from 'three';

/**
 * B23 · The neon grid ground (terrain shader `grid` style, W03 style index 2) — main thread only (three.js).
 * src/terrain/material.ts splices NEON_GRID_PARS into the ground fragment and NEON_GRID_BRANCH into its `st == 2`
 * branch (marked T4 hook). One program for every biome, compiled at warm-up: everything below is uniforms, no defines.
 *
 *  - lines every 40 m (minor, 0.6 m wide) and 200 m (major, 1.5 m), pixel-coverage anti-aliased with fwidth (far away
 *    they melt into their average glow instead of shimmering), a third family of 40 m height contours on slopes so the
 *    grid mountains read as wireframe;
 *  - line colour = the vertex colour (B23's shade bakes the colour district + its 300 m border blend), the ground
 *    itself = dark mirror glass (glossy, reflects the neon sky);
 *  - brightness × (1 + 0.6 · uNeonBeat) (the realm beat), the bass-drop ripple uGridWave (centre LOCAL xz, radius,
 *    strength: lines pushed outward + a glowing front), the burn mask (blast craters: dark glass, broken flickering
 *    line stubs, sparks) from a camera-centred 256² R8 window.
 * Patterns use `vTWorld.xz + uNeonOrigin` where uNeonOrigin = origin offset mod 3200 m (computed in doubles on the CPU):
 * exact pattern continuity across origin shifts and no float32 quantization 700 km out.
 */

export const BURN_SIZE = 256;

const burnData = new Uint8Array(BURN_SIZE * BURN_SIZE);
const burnTex = new THREE.DataTexture(burnData, BURN_SIZE, BURN_SIZE, THREE.RedFormat, THREE.UnsignedByteType);
burnTex.name = 'neon.burn';
burnTex.minFilter = THREE.LinearFilter;
burnTex.magFilter = THREE.LinearFilter;
burnTex.wrapS = THREE.ClampToEdgeWrapping;
burnTex.wrapT = THREE.ClampToEdgeWrapping;
burnTex.generateMipmaps = false;
burnTex.needsUpdate = true;

/** Shared by the terrain program (assigned in material.ts) and written by the biome-neon feature. */
export const NEON_UNIFORMS = {
  /** Realm beat pulse 0..1 (+ the drop's surge above 1). */
  uNeonBeat: { value: 0 },
  /** Bass-drop ripple: x, y = LOCAL centre (scene x / z), z = front radius (m), w = strength 0..1. */
  uGridWave: { value: new THREE.Vector4(0, 0, 0, 0) },
  /** Origin offset mod 3200 m (x, z): the grid pattern phase. */
  uNeonOrigin: { value: new THREE.Vector2(0, 0) },
  /** Burn mask (R8, 1 = burnt out) and its window: x, y = LOCAL min corner, z = 1 / size (m), w = on (0 / 1). */
  uNeonBurn: { value: burnTex as THREE.Texture },
  uNeonBurnWin: { value: new THREE.Vector4(0, 0, 1 / 1536, 0) },
  /** B27 blackout wave (shared with the metropolis materials): LOCAL centre x / z, start time (uTime), max radius. */
  uNeonCut: { value: new THREE.Vector4(0, 0, 0, 0) },
  /** B27 blackout wave: restore start (uTime), restore spread (s), front speed (m/s), 1 = active. */
  uNeonCutB: { value: new THREE.Vector4(0, 6, 400, 0) },
  /** B27 whole-city cut: LOCAL centre x / z, radius (m), darkness 0..1. */
  uNeonCity: { value: new THREE.Vector4(0, 0, 0, 0) },
};

/** CPU side of the burn mask (the feature rasterises craters into it, then sets `burnTex.needsUpdate`). */
export const NEON_BURN = { data: burnData, tex: burnTex, size: BURN_SIZE };

/** Fragment declarations + helpers (global scope, before main). */
export const NEON_GRID_PARS = /* glsl */ `
uniform float uNeonBeat;
uniform vec4 uGridWave;
uniform vec2 uNeonOrigin;
uniform sampler2D uNeonBurn;
uniform vec4 uNeonBurnWin;
uniform vec4 uNeonCut;
uniform vec4 uNeonCutB;
uniform vec4 uNeonCity;
// coverage of a pixel (footprint w) by lines of half width hw (q = distance to the nearest line, per axis);
// past a quarter period per pixel it fades into the grid's average glow (no moire)
float neonLine(vec2 q, vec2 w, float hw, float period) {
  vec2 lo = max(q - 0.5 * w, vec2(-hw));
  vec2 hi = min(q + 0.5 * w, vec2(hw));
  vec2 a = clamp((hi - lo) / w, 0.0, 1.0);
  a = mix(a, vec2(2.0 * hw / period), smoothstep(vec2(period * 0.2), vec2(period * 0.45), w));
  return a.x + a.y - a.x * a.y;
}
float neonLine1(float q, float w, float hw, float period) {
  float a = clamp((min(q + 0.5 * w, hw) - max(q - 0.5 * w, -hw)) / w, 0.0, 1.0);
  return mix(a, 2.0 * hw / period, smoothstep(period * 0.2, period * 0.45, w));
}
`;

/** The `st == 2` branch body (inside GROUND_STYLE_COLOR: stBase, stW, stEmit, stRough, stMetal in scope). */
export const NEON_GRID_BRANCH = /* glsl */ `
{
  // B23 neon grid (src/terrain/neon/shader.ts): district colour from the vertex colour, dark mirror glass between
  vec3 nCol = stBase / max(max(stBase.r, max(stBase.g, stBase.b)), 0.02);
  vec2 nP = vTWorld.xz + uNeonOrigin;
  // the bass-drop ripple: a glowing front racing outward pushes the lines and lights them up
  vec2 nWv = vTWorld.xz - uGridWave.xy;
  float nWd = length(nWv);
  float nWq = (nWd - uGridWave.z) / 34.0;
  float nWf = uGridWave.w * exp(-nWq * nWq);
  nP -= nWv / max(nWd, 1.0) * nWf * 10.0;
  vec2 nFw = max(fwidth(nP), vec2(1e-3));
  float nMinor = neonLine(abs(fract(nP / 40.0 + 0.5) - 0.5) * 40.0, nFw, 0.3, 40.0);
  float nMajor = neonLine(abs(fract(nP / 200.0 + 0.5) - 0.5) * 200.0, nFw, 0.75, 200.0);
  // slopes: 40 m height contours (the mountains read as wireframe)
  vec3 nN = normalize((vec4(vNormal, 0.0) * viewMatrix).xyz);
  float nSlope = smoothstep(0.97, 0.82, abs(nN.y));
  float nContour = neonLine1(abs(fract(vTWorld.y / 40.0 + 0.5) - 0.5) * 40.0, max(fwidth(vTWorld.y), 1e-3), 0.45, 40.0) * nSlope;
  // burn mask: craters kill the grid, the rim keeps broken, flickering, sparking stubs
  float nBurn = 0.0;
  if (uNeonBurnWin.w > 0.5) {
    vec2 nBu = (vTWorld.xz - uNeonBurnWin.xy) * uNeonBurnWin.z;
    if (nBu.x > 0.0 && nBu.y > 0.0 && nBu.x < 1.0 && nBu.y < 1.0) nBurn = textureLod(uNeonBurn, nBu, 0.0).r;
  }
  float nRim = smoothstep(0.04, 0.3, nBurn) * (1.0 - smoothstep(0.5, 0.85, nBurn));
  vec2 nCell = floor(nP / 8.0);
  float nDash = step(0.42, stHash(nCell + vec2(17.0, 3.0)));
  float nFlick = step(0.3, stHash(nCell * 0.37 + vec2(floor(uTime * 14.0), 5.0)));
  float nLines = max(max(nMinor * 0.55, nMajor), nContour * 0.85);
  nLines *= mix(1.0, nDash * nFlick, nRim) * (1.0 - smoothstep(0.45, 0.8, nBurn));
  float nSpark = step(0.975, stHash(floor(nP * 0.8) + vec2(floor(uTime * 22.0), 1.0))) * nRim;
  float nBeat = 1.0 + 0.6 * uNeonBeat;
  float nGlow = (0.35 + 2.3 * uNight) * nBeat * (1.0 + 3.0 * nWf);
  diffuseColor.rgb = mix(stBase, vec3(0.0021, 0.0018, 0.0044) + nCol * 0.004, stW * 0.97);
  diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.0012), smoothstep(0.3, 0.8, nBurn) * stW);
  stEmit = (nCol * (nLines * nGlow + 0.012 * nBeat) + vec3(1.0, 0.35, 0.95) * nWf * 0.7 + vec3(1.0, 0.85, 1.0) * nSpark * 5.0 + vec3(1.0, 0.3, 0.1) * nRim * 0.06) * stW;
  // B27 blackout: the grid dies with the city's power (a wave rolling out, sparks at its front, flickering back)
  float nPw = 1.0;
  if (uNeonCutB.w > 0.5) {
    float nCd = length(vTWorld.xz - uNeonCut.xy);
    float nCr = min(uNeonCut.w, max(0.0, uTime - uNeonCut.z) * uNeonCutB.z);
    float nIn = 1.0 - smoothstep(nCr - 40.0, nCr, nCd);
    vec2 nBc = floor(nP / 40.0);
    float nRt = uTime - (uNeonCutB.x + stHash(nBc) * uNeonCutB.y);
    float nOn = nRt < 0.0 ? 0.0 : (nRt < 0.7 ? step(0.45, stHash(nBc + vec2(floor(uTime * 22.0), 7.0))) * 1.4 : 1.0);
    nPw = mix(1.0, nOn, nIn) + (1.0 - smoothstep(0.0, 30.0, abs(nCd - nCr))) * step(nCr, uNeonCut.w - 1.0) * 3.0;
  }
  if (uNeonCity.w > 0.0) nPw *= 1.0 - uNeonCity.w * (1.0 - smoothstep(uNeonCity.z, uNeonCity.z + 250.0, length(vTWorld.xz - uNeonCity.xy)));
  stEmit *= nPw;
  stRough = 0.14 + 0.6 * nBurn;
  stMetal = 0.55;
}
`;
