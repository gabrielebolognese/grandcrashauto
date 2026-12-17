import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { GameContext } from '../../game/contracts';
import { TERRAIN_UNIFORMS } from '../../terrain/material';
import { WONDER_UNIFORMS } from '../wonders/material';

/**
 * B19 · ONE material for every wall piece (1 draw call for the whole lattice: panels, stumps, buttresses, junction
 * towers, crenellations, antennas, gate frames, rubble). The geometry is a unit box (base at y = 0); the instance
 * matrix scales it to metres, `aSlab` = (kind, crack 0..1, seed, lit share). The fragment shader works in the piece's
 * own metres (`position × scale`), so a falling panel keeps its pour lines, windows and stains:
 *  - poured concrete: grime toward the base, rain streaks from the top, pour lines every 6 m, recessed floor bands
 *    every 40 m with slot windows (dark; a sparse few lit sodium / cold at night), panel joints, cracks (`crack`);
 *  - kinds: 0 panel · 1 buttress · 2 junction tower (cold light bands) · 3 metal (antennas, rusty) · 4 hazard frame
 *    (orange / black stripes) · 5 rubble · 6 machine steel (crawlers: yellow paint flaking to rust, `w` = reactor glow,
 *    `crack` = burnt);
 *  - detail fades with the pixel footprint (`fwidth`), the terrain's radial depth squash (the far plane never cuts a
 *    50 km wall) and the S01 giant-scale haze (shared uniforms).
 */

export const WALL_UNIFORMS = {
  /** Night glow boost of the lit windows. */
  uWallGlow: { value: 1 },
};

export const KIND = { panel: 0, buttress: 1, tower: 2, metal: 3, hazard: 4, rubble: 5, machine: 6 } as const;

const VERT_PARS = /* glsl */ `
attribute vec4 aSlab;
uniform vec3 uTSquash;
uniform vec4 uTHaze;
varying vec4 vSlab;
varying vec3 vSL;
varying vec3 vSN;
varying vec3 vSScale;
varying vec3 vWWorld;
varying float vWDist;
`;

const VERT_MAIN = /* glsl */ `
{
  vSlab = aSlab;
  vec3 sc = vec3(1.0);
  #ifdef USE_INSTANCING
    sc = vec3(length(instanceMatrix[0].xyz), length(instanceMatrix[1].xyz), length(instanceMatrix[2].xyz));
  #endif
  vSScale = sc;
  vSL = position * sc;
  vSN = normal;
  vec4 ww = vec4(transformed, 1.0);
  #ifdef USE_INSTANCING
    ww = instanceMatrix * ww;
  #endif
  ww = modelMatrix * ww;
  vWWorld = ww.xyz;
  float d = length(mvPosition.xyz);
  vWDist = d;
  if (uTHaze.z > 0.5 && d > uTSquash.x) {
    float d2 = uTSquash.x + (uTSquash.y - uTSquash.x) * (1.0 - exp(-(d - uTSquash.x) / uTSquash.z));
    gl_Position = projectionMatrix * vec4(mvPosition.xyz * (d2 / d), 1.0);
  }
}
`;

const FRAG_PARS = /* glsl */ `
uniform vec3 uFogColor;
uniform float uFogFar;
uniform float uFogDensity;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform float uNight;
uniform vec4 uWHaze;
uniform float uWallGlow;
varying vec4 vSlab;
varying vec3 vSL;
varying vec3 vSN;
varying vec3 vSScale;
varying vec3 vWWorld;
varying float vWDist;
float mHash(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
float mNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mHash(i), mHash(i + vec2(1.0, 0.0)), f.x), mix(mHash(i + vec2(0.0, 1.0)), mHash(i + vec2(1.0, 1.0)), f.x), f.y);
}
float mHazeK() {
  float fogK = clamp(uFogDensity, 0.0, 1.0);
  float hd = mix(uWHaze.x, max(uFogFar * 0.6, 40.0), fogK);
  float hz = 1.0 - exp(-pow(vWDist / hd, 1.25));
  hz *= exp(-max(0.0, 0.5 * (cameraPosition.y + vWWorld.y)) / 5200.0);
  return clamp(min(hz, mix(uWHaze.y, 1.0, fogK)), 0.0, 1.0);
}
vec3 mWin = vec3(0.0);
`;

const FRAG_COLOR = /* glsl */ `
{
  float kind = floor(vSlab.x + 0.5);
  vec3 an = abs(vSN);
  // face coordinates (m): u across the face, v up (top faces: the plan)
  vec2 uv = an.z > 0.5 ? vSL.xy : (an.x > 0.5 ? vSL.zy : vSL.xz);
  float vertical = 1.0 - step(0.5, an.y);
  float px = max(length(fwidth(uv)), 1e-3);
  float detail = 1.0 - smoothstep(1.5, 6.0, px);
  float seed = vSlab.z;
  float H = vSScale.y;
  vec3 c = vec3(0.392, 0.381, 0.352); // concrete #a8a6a0 (linear)
  if (kind == 1.0) c *= 0.9;
  if (kind == 2.0) c = vec3(0.2, 0.2, 0.2);
  if (kind == 5.0) c = vec3(0.26, 0.25, 0.23);
  if (kind == 3.0) {
    // rusty / pale metal
    float r = mNoise(vec2(vSL.y * 0.08, seed * 31.0));
    c = mix(vec3(0.5, 0.49, 0.47), vec3(0.26, 0.07, 0.03), smoothstep(0.35, 0.75, r));
  } else if (kind == 6.0) {
    // machine steel: faded industrial yellow flaking to rust, plate seams every 8 m; w = reactor glow; y = burnt
    float r = mNoise(uv * 0.03 + seed * 9.0) * 0.6 + mNoise(uv * 0.12) * 0.4;
    c = mix(vec3(0.5, 0.33, 0.05), vec3(0.24, 0.065, 0.025), smoothstep(0.35, 0.62, r));
    vec2 pl = abs(fract(uv / 8.0) - 0.5) * 8.0;
    float seam = 1.0 - smoothstep(0.0, 0.3 + px, 4.0 - max(pl.x, pl.y));
    c *= 1.0 - 0.35 * seam * detail;
    c *= mix(1.0, 0.72, vertical * smoothstep(0.7, 1.0, mNoise(vec2(uv.x * 0.2, uv.y * 0.01 + seed))));
    c *= 1.0 - 0.85 * vSlab.y;
    mWin += vec3(1.0, 0.35, 0.08) * vSlab.w * 2.5;
  } else if (kind == 4.0) {
    // hazard stripes: diagonal orange / black bands 4 m
    float s = step(0.5, fract((uv.x + uv.y) / 8.0));
    c = mix(vec3(0.02, 0.02, 0.02), vec3(1.0, 0.25, 0.02), s);
  } else {
    float hk = clamp(uv.y / max(H, 1.0), 0.0, 1.0);
    // big tone patches + grime toward the base + a sun-bleached top
    float n1 = mNoise(vec2(uv.x, uv.y * 0.7) * 0.004 + seed * 7.0);
    c *= 0.82 + 0.3 * n1;
    c *= mix(0.72, 1.06, smoothstep(0.0, 0.25, hk));
    // long rain streaks from the top (and rust bleeding under the antenna forest)
    float streak = mNoise(vec2(uv.x * 0.09 + seed * 13.0, uv.y * 0.0016));
    float streak2 = mNoise(vec2(uv.x * 0.31 + seed * 5.0, uv.y * 0.004));
    c *= mix(1.0, 0.78 + 0.22 * streak, vertical);
    c = mix(c, vec3(0.2, 0.08, 0.04), vertical * smoothstep(0.82, 0.98, streak2) * smoothstep(0.55, 1.0, hk) * 0.5);
    if (vertical > 0.5 && kind != 5.0) {
      // recessed floor bands every 40 m with slot windows (12 × 40 m cells)
      float fy = mod(uv.y, 40.0);
      float band = step(fy, 9.0);
      vec2 cell = vec2(floor(uv.x / 12.0), floor(uv.y / 40.0));
      float wx = abs(mod(uv.x, 12.0) - 6.0);
      float slot = band * step(wx, 2.6) * step(2.4, fy) * step(fy, 6.2);
      float bandK = mix(0.22, 1.0, detail);
      c *= 1.0 - band * 0.16 * bandK;
      float lit = step(mHash(cell + seed * 17.0), vSlab.w);
      float tower = step(1.5, kind) * step(kind, 2.5);
      vec3 winC = vec3(0.0145, 0.0185, 0.0232); // window dark #2a2e36
      c = mix(c, winC, slot * detail * 0.95);
      vec3 litC = mix(vec3(1.0, 0.43, 0.1), vec3(0.8, 0.87, 1.0), step(0.5, mHash(cell + 3.1)));
      mWin += litC * slot * lit * (0.5 + 0.5 * detail);
      // the far version: lit windows read as a faint sparkle
      mWin += litC * band * lit * (1.0 - detail) * 0.08;
      // junction towers: bands of cold light every 200 m
      mWin += vec3(0.7, 0.8, 1.0) * tower * step(mod(uv.y, 200.0), 5.0) * 0.8;
      // pour lines every 6 m (near)
      float pl = abs(mod(uv.y, 6.0) - 3.0);
      c *= 1.0 - 0.07 * detail * (1.0 - smoothstep(0.0, 0.25 + px, 3.0 - pl));
      // panel joints at the ends (a dark 2 m seam)
      float halfW = (an.z > 0.5 ? vSScale.x : vSScale.z) * 0.5;
      float edge = halfW - abs(uv.x);
      c *= mix(1.0, 0.55, (1.0 - smoothstep(1.2, 1.2 + px, edge)) * step(0.5, an.z));
      // cracks: jagged dark lines, more toward the base
      float cr = vSlab.y;
      if (cr > 0.01) {
        float q = mNoise(vec2(uv.x * 0.03 + seed, uv.y * 0.012)) + 0.5 * mNoise(vec2(uv.x * 0.11, uv.y * 0.05 + seed));
        float line = 1.0 - smoothstep(0.0, 0.02 + px * 0.004, abs(q - 0.75));
        c *= 1.0 - 0.75 * line * cr * smoothstep(1.0, 0.15, hk + 0.4 * (1.0 - cr));
        // dust bleeding out of the cracks
        c = mix(c, vec3(0.48, 0.44, 0.36), cr * 0.25 * (1.0 - hk));
      }
    } else if (kind != 5.0) {
      // the top: weathered slabs with puddle stains
      c *= 0.86 + 0.2 * mNoise(uv * 0.05 + seed);
    }
  }
  diffuseColor.rgb = c;
}
`;

export function createWallMaterial(ctx: GameContext): THREE.MeshStandardMaterial {
  const mat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.93, metalness: 0, fog: false });
  mat.name = 'mega.wall';
  try {
    ctx.env.patchMaterial?.(mat, 'building');
  } catch {
    /* optional (wetness / snow) */
  }
  const prev = mat.onBeforeCompile;
  const prevKey = mat.customProgramCacheKey;
  mat.onBeforeCompile = (shader, renderer) => {
    prev.call(mat, shader, renderer);
    const G = GLOBAL_UNIFORMS;
    shader.uniforms.uTSquash = TERRAIN_UNIFORMS.uTSquash;
    shader.uniforms.uTHaze = TERRAIN_UNIFORMS.uTHaze;
    shader.uniforms.uFogColor = G.uFogColor;
    shader.uniforms.uFogFar = G.uFogFar;
    shader.uniforms.uFogDensity = G.uFogDensity;
    shader.uniforms.uSunDir = G.uSunDir;
    shader.uniforms.uSunColor = G.uSunColor;
    shader.uniforms.uNight = G.uNight;
    shader.uniforms.uWHaze = WONDER_UNIFORMS.uWHaze;
    shader.uniforms.uWallGlow = WALL_UNIFORMS.uWallGlow;
    shader.vertexShader = shader.vertexShader.replace('#include <common>', '#include <common>\n' + VERT_PARS).replace('#include <fog_vertex>', '#include <fog_vertex>\n' + VERT_MAIN);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\n' + FRAG_PARS)
      .replace('#include <color_fragment>', '#include <color_fragment>\n' + FRAG_COLOR)
      .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\nroughnessFactor = mix(roughnessFactor, 0.45, step(2.5, vSlab.x) * step(vSlab.x, 3.5));')
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
vec3 wGlow = mWin * (0.15 + 2.4 * uNight) * uWallGlow;
totalEmissiveRadiance += wGlow;`,
      )
      .replace(
        '#include <opaque_fragment>',
        `#include <opaque_fragment>
{
  float hz = mHazeK();
  vec3 V = (vWWorld - cameraPosition) / max(vWDist, 1e-3);
  vec3 hazeCol = uFogColor * uWHaze.z + uSunColor * pow(max(dot(V, uSunDir), 0.0), 6.0) * (1.0 - uNight) * 0.18;
  vec3 base = max(gl_FragColor.rgb - wGlow, vec3(0.0));
  gl_FragColor.rgb = mix(base, hazeCol, hz) + wGlow * (1.0 - 0.6 * hz);
}`,
      );
  };
  mat.customProgramCacheKey = () => {
    let k = '';
    try {
      k = prevKey.call(mat);
    } catch {
      /* default */
    }
    return k + '|mega-wall-v1';
  };
  return mat;
}

/** Unit box with its base at y = 0 (x, z in −0.5..0.5) and the `aSlab` instanced attribute slot. */
export function wallBoxGeometry(): THREE.BufferGeometry {
  const g = new THREE.BoxGeometry(1, 1, 1);
  g.translate(0, 0.5, 0);
  g.deleteAttribute('uv');
  return g;
}
