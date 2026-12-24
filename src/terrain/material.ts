import * as THREE from 'three';
import { CONFIG } from '../config';
import { GLOBAL_UNIFORMS } from '../core/uniforms';
import type { GameContext } from '../game/contracts';
import { NEON_GRID_BRANCH, NEON_GRID_PARS, NEON_UNIFORMS } from './neon/shader'; // T4 hook (B23): the neon grid ground
import { FAR_SQUASH_PARS, HAZE_AMOUNT_PARS, HORIZON_UNIFORMS, updateHorizonUniforms } from './horizon';
import { NORMAL_WORLD_UNIFORMS, NW_VERT, NW_VERT_PARS } from './normalWorld';
import { GLSL_GLOW_RIPPLES, WATER_RIPPLES } from '../world/env/waterColors';
import { patchBiolumWater } from '../world/env/biolumWater'; // T7 hook (F18-b)
import { SKY_UNIFORMS } from '../world/env/shaders'; // B11: the mirror reflects the analytic sky

/**
 * B11 · the mirror ground style's live inputs (written by src/features/biome-saltflats): the planar reflection
 * (texture + the mirrored camera's texture matrix, LOCAL world → uv; uReflectOn 0 = analytic sky only) and the salt
 * shatter craters (ABSOLUTE x, z, radius, strength 0..1; uSaltHoleN = how many are live).
 */
export const MIRROR_UNIFORMS = {
  uReflectTex: { value: null as THREE.Texture | null },
  uReflectMat: { value: new THREE.Matrix4() },
  uReflectOn: { value: 0 },
  uSaltHoles: { value: Array.from({ length: 8 }, () => new THREE.Vector4()) },
  uSaltHoleN: { value: 0 },
};

/**
 * Terrain-module materials (all MeshStandardMaterial + onBeforeCompile patches, created ONCE at init):
 *  - shared aerial-perspective haze (distance + altitude + sun glow, follows the environment's fog distance so weather
 *    and cloud whiteout thicken it), applied before tone mapping like the env's own distant scenery;
 *  - terrain: smooth vertex colours + vertex normals (user request: no blocky facets), sRGB→linear, dynamic snow line
 *    (uSnowLine − uSnow), radial depth "squash" so terrain/mountain ring beyond the camera far plane still render;
 *  - foliage: wind sway (uWind, uTime); rotor: spinning turbine blades.
 * Patches chain with whatever env.patchMaterial installed (wetness / snow / puddles).
 */

export const TERRAIN_UNIFORMS = {
  /** x = haze mul, y = terrain view distance incl. altitude boost (m), z = squash enabled (0/1), w = base (ground) view distance */
  uTHaze: HORIZON_UNIFORMS.uTHaze,
  /** x = squash start, y = squash limit, z = falloff (m) (W04: the shared FAR_SQUASH, src/terrain/horizon.ts) */
  uTSquash: HORIZON_UNIFORMS.uTSquash,
  /** W04 horizon haze: x = e-folding (m), y = max haze of tall points, z = altitude falloff, w = horizon on */
  uHHaze: HORIZON_UNIFORMS.uHHaze,
  uTSnowJitter: { value: 45 },
};

function chain(mat: THREE.Material, key: string, fn: (shader: THREE.WebGLProgramParametersWithUniforms) => void): void {
  const prev = mat.onBeforeCompile;
  const prevKey = mat.customProgramCacheKey;
  mat.onBeforeCompile = (shader, renderer) => {
    prev.call(mat, shader, renderer);
    fn(shader);
  };
  mat.customProgramCacheKey = () => {
    let k = '';
    try {
      k = prevKey.call(mat);
    } catch {
      /* default key */
    }
    return k + '|' + key;
  };
}

const HAZE_PARS = /* glsl */ `
uniform vec3 uFogColor;
uniform float uFogFar;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform float uNight;
${HAZE_AMOUNT_PARS}
varying vec3 vTWorld;
varying float vTDist;
vec3 terrainHaze(vec3 col) {
  float d = vTDist;
  vec3 V = (vTWorld - cameraPosition) / max(d, 1e-3);
  // aerial perspective (src/terrain/horizon.ts): near air + W04 horizon air, tall silhouettes capped
  float hz = hazeAmount(d, cameraPosition.y, vTWorld.y, uFogFar);
  vec3 hazeCol = uFogColor + uSunColor * pow(max(dot(V, uSunDir), 0.0), 6.0) * (1.0 - uNight) * 0.2;
  float mid = smoothstep(200.0, 1800.0, d) * (1.0 - uNight * 0.7);
  col = mix(col, col * vec3(0.9, 0.95, 1.04) + hazeCol * 0.03, mid * 0.3);
  return mix(col, hazeCol, clamp(hz, 0.0, 1.0));
}
`;

const WORLD_VARYING_VERT = /* glsl */ `
varying vec3 vTWorld;
varying float vTDist;
`;

/** World position + view distance for the haze (after project_vertex). */
const WORLD_POS_VERT = /* glsl */ `
{
  vec4 tw = vec4(transformed, 1.0);
  #ifdef USE_BATCHING
    tw = batchingMatrix * tw;
  #endif
  #ifdef USE_INSTANCING
    tw = instanceMatrix * tw;
  #endif
  tw = modelMatrix * tw;
  vTWorld = tw.xyz;
  vTDist = length(mvPosition.xyz);
}
`;

function hazeUniforms(shader: THREE.WebGLProgramParametersWithUniforms): void {
  const G = GLOBAL_UNIFORMS;
  shader.uniforms.uFogColor = G.uFogColor;
  shader.uniforms.uFogFar = G.uFogFar;
  shader.uniforms.uSunDir = G.uSunDir;
  shader.uniforms.uSunColor = G.uSunColor;
  shader.uniforms.uNight = G.uNight;
  shader.uniforms.uTHaze = TERRAIN_UNIFORMS.uTHaze;
  shader.uniforms.uHHaze = TERRAIN_UNIFORMS.uHHaze;
}

function addHaze(shader: THREE.WebGLProgramParametersWithUniforms, extraVert = ''): void {
  hazeUniforms(shader);
  shader.vertexShader = shader.vertexShader
    .replace('#include <common>', '#include <common>\n' + WORLD_VARYING_VERT)
    .replace('#include <fog_vertex>', '#include <fog_vertex>\n' + WORLD_POS_VERT + extraVert);
  shader.fragmentShader = shader.fragmentShader
    .replace('#include <common>', '#include <common>\n' + HAZE_PARS)
    .replace('#include <opaque_fragment>', '#include <opaque_fragment>\n gl_FragColor.rgb = terrainHaze(gl_FragColor.rgb);');
}

/**
 * B11 · terrain-family look for a feature's own far-drawn mesh (a 28 km road, gantries down to the horizon): the
 * aerial-perspective haze of the terrain + the W04 far squash (vertices past 0.6·far pulled inside the far plane like
 * the terrain, so they aren't clipped and keep their depth order). Call inside the material's onBeforeCompile.
 */
export function addTerrainFar(shader: THREE.WebGLProgramParametersWithUniforms): void {
  shader.uniforms.uTSquash = TERRAIN_UNIFORMS.uTSquash;
  addHaze(
    shader,
    /* glsl */ `
if (uTHaze.z > 0.5 && vTDist > uTSquash.x) gl_Position = projectionMatrix * farSquash(mvPosition);
`,
  );
  shader.vertexShader = shader.vertexShader.replace('#include <common>', `#include <common>\nuniform vec4 uTHaze;\n${FAR_SQUASH_PARS}`);
}

/** Ground material for terrain tiles + the distant ring. */
export function createTerrainMaterial(ctx: GameContext): THREE.MeshStandardMaterial {
  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, flatShading: false, roughness: 0.94, metalness: 0, fog: false });
  mat.name = 'terrain.ground';
  try {
    ctx.env.patchMaterial?.(mat, 'ground');
  } catch (err) {
    console.warn('[terrain] env.patchMaterial failed', err);
  }
  chain(mat, 'terrain-ground-v8', (shader) => {
    const G = GLOBAL_UNIFORMS;
    // B11 mirror: the sky's uniform objects (shared, written by the environment) + the reflection / crater inputs
    for (const k of MIRROR_SKY_KEYS) shader.uniforms[k] = SKY_UNIFORMS[k];
    Object.assign(shader.uniforms, MIRROR_UNIFORMS);
    shader.uniforms.uLightning = G.uLightning;
    shader.uniforms.uFogDensity = G.uFogDensity;
    if (!shader.uniforms.uWetness) shader.uniforms.uWetness = G.uWetness;
    shader.uniforms.uSnowLine = G.uSnowLine;
    shader.uniforms.uSnow = G.uSnow;
    shader.uniforms.uTime = G.uTime;
    shader.uniforms.uOrigin = G.uOrigin;
    shader.uniforms.uWind = G.uWind; // B02: wind waves across the fields (ground style 10)
    shader.uniforms.uTSquash = TERRAIN_UNIFORMS.uTSquash;
    shader.uniforms.uHHaze = TERRAIN_UNIFORMS.uHHaze;
    shader.uniforms.uTSnowJitter = TERRAIN_UNIFORMS.uTSnowJitter;
    Object.assign(shader.uniforms, NORMAL_WORLD_UNIFORMS); // T5 hook (FR-0011): `film normalworld` sinks / flattens far fantasy land
    Object.assign(shader.uniforms, NEON_UNIFORMS); // T4 hook (B23): beat, drop ripple, burn mask of the grid style
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
attribute vec2 aSnow;
attribute vec3 aStyle;
uniform float uSnowLine;
uniform float uSnow;
uniform float uTSnowJitter;
uniform vec4 uTHaze;
uniform vec4 uHHaze;
${FAR_SQUASH_PARS}${NW_VERT_PARS}
varying float vSnowAmt;
flat varying float vStyle;
varying float vStyleW;
varying float vSnowOff;`,
      )
      .replace(
        '#include <color_vertex>',
        `#include <color_vertex>
#if defined( USE_COLOR ) || defined( USE_COLOR_ALPHA )
  vColor.rgb = vColor.rgb * (vColor.rgb * (vColor.rgb * 0.305306011 + 0.682171111) + 0.012522878);
#endif`,
      )
      .replace('#include <begin_vertex>', '#include <begin_vertex>\n' + NW_VERT); // T5 hook (FR-0011)
    addHaze(
      shader,
      /* glsl */ `
{
  // W03: per-biome snow line (aStyle.z: 128 = the default 600 m, 255 = never), weather lowers every line alike
  float sb = aStyle.z * 255.0;
  float lineOff = sb > 254.5 ? 1e5 : (sb - 128.0) * 32.0;
  float line = uSnowLine + lineOff - uSnow * 420.0 + (aSnow.y - 0.5) * uTSnowJitter;
  vSnowAmt = smoothstep(line - 14.0, line + 14.0, vTWorld.y) * smoothstep(0.3, 0.8, aSnow.x);
  vSnowOff = lineOff;
  // W03 ground style (flat: a border triangle takes one style; its weight fades the effect toward the border)
  vStyle = floor(aStyle.x * 255.0 + 0.5);
  vStyleW = aStyle.y * (1.0 - nwK);
  // W04 FAR_SQUASH (src/terrain/horizon.ts). Without the horizon ring the ocean isn't squashed: keep sea-bed vertices
  // where they are (hidden behind it); with it the ocean squashes alike, so everything does (depth order kept).
  if (uTHaze.z > 0.5 && vTDist > uTSquash.x && (vTWorld.y > -0.8 || uHHaze.w > 0.5)) {
    vec4 tsq = farSquash(mvPosition);
    // underwater (seabed, the ring's seas): 0.3 % farther along the ray, so the squashed ocean always wins the depth
    // test (their gap shrinks below 24-bit depth resolution far away)
    if (vTWorld.y < -0.8) tsq.xyz *= 1.003;
    gl_Position = projectionMatrix * tsq;
  }
}
`,
    );
    const fs0 = shader.fragmentShader;
    const decl = (u: string) => (fs0.includes(u) ? '' : u + '\n'); // the env wet patch may already declare them
    shader.fragmentShader = fs0
      .replace(
        '#include <common>',
        `#include <common>
varying float vSnowAmt;
flat varying float vStyle;
varying float vStyleW;
varying float vSnowOff;
#define ENV_SNOW_LINE_OFFSET vSnowOff
${decl('uniform float uTime;')}${decl('uniform vec3 uOrigin;')}${decl('uniform vec3 uWind;')}${decl('uniform float uWetness;')}${MIRROR_DECL.map(decl).join('')}${NEON_GRID_PARS}`,
      )
      .replace('void main() {', GROUND_STYLE_FNS + MIRROR_FNS + '\nvoid main() {')
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.9, 0.93, 0.98), vSnowAmt);
${GROUND_STYLE_COLOR}`,
      )
      .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\nif (stRough >= 0.0) roughnessFactor = mix(roughnessFactor, stRough, stW);')
      .replace('#include <metalnessmap_fragment>', '#include <metalnessmap_fragment>\nif (stMetal >= 0.0) metalnessFactor = mix(metalnessFactor, stMetal, stW);')
      .replace('#include <normal_fragment_maps>', '#include <normal_fragment_maps>\n' + GROUND_STYLE_NORMAL)
      .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\ntotalEmissiveRadiance += stEmit;');
  });
  return mat;
}

/**
 * W03 ground styles (per-vertex aStyle → vStyle): 0 standard · 1 mirror · 2 grid · 3 voxel · 4 gloss · 5 lava ·
 * 6 ice · 7 crystal · 8 ash · 9 veins · 10 wheat (B02: wind waves rolling across the tall crops) · 11 salt (B05 crust) · 12 mycelium (B12, T2). ONE program for every biome (compiled at warm-up); patterns from ABSOLUTE
 * positions (vTWorld + uOrigin) so they never jump on an origin shift.
 */
const GROUND_STYLE_FNS = /* glsl */ `
float stHash(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
float stNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(stHash(i), stHash(i + vec2(1.0, 0.0)), f.x), mix(stHash(i + vec2(0.0, 1.0)), stHash(i + vec2(1.0, 1.0)), f.x), f.y);
}
`;
// ─────────────────────────────── B11 · the mirror ───────────────────────────────
const MIRROR_SKY_KEYS = [
  'uZenith', 'uSkyMid', 'uHorizon', 'uGlow', 'uGlowStrength', 'uSkySun', 'uMoonDir', 'uSunDisk', 'uSunSize', 'uMoon',
  'uStars', 'uMilky', 'uCover', 'uCloudOff', 'uCloudTex', 'uCloudLit', 'uCloudShade', 'uMoonTint', 'uFlashTint',
] as const;
const MIRROR_DECL = [
  'uniform vec3 uZenith;', 'uniform vec3 uSkyMid;', 'uniform vec3 uHorizon;', 'uniform vec3 uGlow;', 'uniform float uGlowStrength;',
  'uniform vec3 uSkySun;', 'uniform vec3 uMoonDir;', 'uniform float uSunDisk;', 'uniform float uSunSize;', 'uniform float uMoon;',
  'uniform float uStars;', 'uniform float uMilky;', 'uniform float uCover;', 'uniform vec2 uCloudOff;', 'uniform sampler2D uCloudTex;',
  'uniform vec3 uCloudLit;', 'uniform vec3 uCloudShade;', 'uniform vec3 uMoonTint;', 'uniform vec3 uFlashTint;',
  'uniform float uLightning;', 'uniform float uFogDensity;', 'uniform sampler2D uReflectTex;', 'uniform mat4 uReflectMat;',
  'uniform float uReflectOn;', 'uniform vec4 uSaltHoles[8];', 'uniform float uSaltHoleN;',
];

/**
 * The sky seen in the mirror (same gradient / glow / sun / moon / stars / Milky Way / weather deck as Sky.ts, compact):
 * `dir` = the rippled reflected ray, `dir0` = the flat one (stars stay crisp), `spx` = its angular pixel size.
 */
const MIRROR_FNS = /* glsl */ `
vec3 mirrorSky(vec3 dir, vec3 dir0, float spx) {
  float hp = max(dir.y, 0.0);
  vec3 col = mix(uHorizon, uSkyMid, smoothstep(0.0, 0.28, pow(hp, 0.85)));
  col = mix(col, uZenith, smoothstep(0.18, 1.0, hp));
  float sdg = max(dot(normalize(vec3(dir.x, hp, dir.z)), uSkySun), 0.0);
  col += uGlow * uGlowStrength * (0.6 * pow(sdg, 4.0) * exp(-hp * 4.0) + 0.3 * pow(sdg, 20.0) + 0.5 * pow(sdg, 180.0));
  // night: Milky Way + stars (the flat reflected ray: a sphere of stars all around)
  if (uMilky > 0.001 || uStars > 0.001) {
    const vec3 MWN = vec3(0.42, 0.55, -0.72);
    float bd = dot(dir0, MWN);
    float mw = exp(-bd * bd * 30.0);
    if (uMilky > 0.001) {
      vec3 t1 = normalize(cross(MWN, vec3(0.0, 1.0, 0.0)));
      vec3 t2 = cross(MWN, t1);
      vec2 muv = vec2(dot(dir0, t1), dot(dir0, t2)) * 1.6;
      float glow = textureLod(uCloudTex, muv, 2.0).b;
      col += vec3(0.42, 0.48, 0.72) * mw * (0.35 + 0.65 * glow) * uMilky * 0.05 * smoothstep(0.0, 0.25, dir0.y);
    }
    if (uStars > 0.001) {
      vec3 sp = dir0 * 190.0;
      vec3 ip = floor(sp);
      vec3 fp = fract(sp);
      vec3 p3 = fract(ip * 0.1031);
      p3 += dot(p3, p3.zyx + 31.32);
      float hs = fract((p3.x + p3.y) * p3.z);
      if (hs > 0.991 - 0.007 * mw * uMilky) {
        vec3 c = vec3(stHash(ip.xy + 1.7), stHash(ip.yz + 3.1), stHash(ip.zx + 5.3)) * 0.6 + 0.2;
        float b = 1.0 - smoothstep(spx * 0.3, spx * 1.05, length(fp - c));
        float tw = 0.65 + 0.35 * sin(uTime * (1.5 + hs * 4.0) + hs * 91.0);
        float mag = clamp((hs - 0.991) / 0.009, 0.0, 1.0);
        float skyLum = dot(col, vec3(0.2126, 0.7152, 0.0722));
        col += mix(vec3(1.0, 0.85, 0.7), vec3(0.75, 0.85, 1.0), stHash(ip.xz + 9.9)) * b * tw * (0.25 + 2.4 * mag * mag * mag) * uStars
          * smoothstep(0.0, 0.2, dir0.y) * (1.0 - smoothstep(0.03, 0.25, skyLum));
      }
    }
  }
  // the sun (a ripple-spread glitter path) and the moon
  float cosA = dot(dir, uSkySun);
  float sunR = 0.0095 * uSunSize;
  float a = sqrt(max(0.0, 2.0 * (1.0 - cosA)));
  vec3 lights = uGlow * uSunDisk * (1.0 - smoothstep(sunR * 0.8, sunR * 1.3, a)) * smoothstep(-0.02, 0.01, uSkySun.y);
  if (uMoon > 0.001) {
    float moonR = 0.017;
    vec3 v = dir - uMoonDir * dot(dir, uMoonDir);
    float r = length(v) / moonR;
    if (r < 1.2 && dot(dir, uMoonDir) > 0.0) {
      vec3 nn = v / moonR - uMoonDir * sqrt(max(0.0, 1.0 - r * r));
      float lit = smoothstep(-0.08, 0.12, dot(normalize(nn), uSkySun));
      lights += vec3(0.95, 0.97, 1.0) * uMoonTint * 3.0 * (1.0 - smoothstep(0.88, 1.0, r)) * (0.04 + 0.96 * lit) * uMoon;
    }
    lights += vec3(0.35, 0.45, 0.75) * pow(max(dot(dir, uMoonDir), 0.0), 90.0) * 0.5 * uMoon;
  }
  // the weather cloud deck
  vec2 uv = dir.xz / (hp + 0.09) * 0.22 + uCloudOff;
  float cn = textureLod(uCloudTex, uv, 0.0).b * 0.62 + textureLod(uCloudTex, uv * 2.9 + 0.37, 0.0).b * 0.38;
  float th = 1.0 - uCover * 1.05;
  float deck = mix(smoothstep(th, th + 0.32, cn), 1.0, smoothstep(0.72, 0.98, uCover)) * smoothstep(-0.02, 0.12, dir.y);
  float dens = smoothstep(0.35, 1.0, cn) * uCover;
  vec3 deckCol = mix(uCloudLit, uCloudShade, 0.35 + 0.5 * dens) + uGlow * uGlowStrength * pow(max(cosA, 0.0), 6.0) * (1.0 - dens) * 0.6;
  deckCol += uFlashTint * uLightning * 1.1 * (0.4 + cn);
  col = mix(col + lights * (1.0 - deck), deckCol, deck);
  return mix(col, uFogColor, uFogDensity * (0.55 + 0.45 * (1.0 - smoothstep(0.0, 0.6, dir.y))));
}
// salt crust hexagons: xy = offset from the cell centre, zw = cell id (hex grid of unit size)
vec4 mirrorHex(vec2 p) {
  const vec2 s = vec2(1.0, 1.7320508);
  vec4 hc = floor(vec4(p, p - vec2(0.5, 1.0)) / s.xyxy) + 0.5;
  vec4 h = vec4(p - hc.xy * s, p - (hc.zw + 0.5) * s);
  return dot(h.xy, h.xy) < dot(h.zw, h.zw) ? vec4(h.xy, hc.xy) : vec4(h.zw, hc.zw + 0.5);
}
`;

/**
 * B11 mirror: a film of water on white salt mirroring the whole sky. Reflected ray off a rippled normal (±0.004, wind-
 * drifted, from ABSOLUTE positions), the analytic sky for it, the planar reflection RT on top (clouds, vehicles, fx,
 * towers: premultiplied, off-screen = sky), Fresnel 0.35 → 0.95 at grazing, the vertex colour tints the film (pink
 * ponds), 25 % dry crust patches with hexagon seams (gone in rain), dark wet craters where blasts shattered the crust.
 * The reflection is EMISSIVE (the material itself stays rough: no double env-map reflection).
 */
const MIRROR_BRANCH = /* glsl */ `
    vec3 mV = normalize(vTWorld - cameraPosition);
    vec2 mFwv = fwidth(stP);
    float mFw = max(mFwv.x, mFwv.y);
    float mAmp = 0.004 * (1.0 - smoothstep(0.6, 4.0, mFw));
    vec2 mT = uWind.xz * (uTime * 0.04);
    vec2 mRip = vec2(stNoise(stP * 0.37 + mT) - 0.5, stNoise(stP * 0.37 + vec2(19.1, 7.3) - mT.yx) - 0.5) * 2.0
      + vec2(stNoise(stP * 1.9 + mT * 2.5) - 0.5, stNoise(stP * 1.9 + vec2(3.7, 11.9) + mT * 2.5) - 0.5);
    vec3 mN = normalize(vec3(mRip.x * mAmp, 1.0, mRip.y * mAmp));
    vec3 mR0 = vec3(mV.x, abs(mV.y), mV.z);
    vec3 mR = reflect(mV, mN);
    mR.y = max(mR.y, 0.0004);
    vec3 mSpx3 = fwidth(mR0 * 190.0);
    vec3 mSky = mirrorSky(normalize(mR), mR0, length(mSpx3));
    if (uReflectOn > 0.001) {
      vec4 mC = uReflectMat * vec4(vTWorld, 1.0);
      vec2 mUv = mC.xy / mC.w + mRip * mAmp * 3.0;
      vec4 mRt = textureLod(uReflectTex, mUv, 0.0);
      mRt *= uReflectOn * step(0.0, mUv.x) * step(mUv.x, 1.0) * step(0.0, mUv.y) * step(mUv.y, 1.0) * step(0.0, mC.w);
      mSky = mSky * (1.0 - clamp(mRt.a, 0.0, 1.0)) + mRt.rgb;
    }
    // crust: hexagons ~3.2 m (seams fade where a texel spans a cell); dry patches (25 %, none in rain)
    vec4 mH = mirrorHex(stP / 3.2);
    vec2 mHa = abs(mH.xy);
    float mEdge = 0.5 - max(dot(mHa, vec2(0.5, 0.8660254)), mHa.x);
    float mHfw = mFw / 3.2;
    float mVis = 1.0 - smoothstep(0.15, 0.6, mHfw);
    float mSeam = (1.0 - smoothstep(0.0, 0.035 + mHfw, mEdge)) * mVis;
    float mDryN = stNoise(stP * 0.014 + 3.3) * 0.7 + stNoise(stP * 0.045 - 1.7) * 0.3;
    float mDry = smoothstep(0.585, 0.64, mDryN) * (1.0 - uWetness);
    // blast craters: shattered plates gone, dark wet mud in a hexagon pattern (ragged rim: plates missing by hash)
    float mHole = 0.0;
    if (uSaltHoleN > 0.5) {
      vec2 mCell = mH.zw * vec2(3.2, 5.5425626);
      float mHh = stHash(mH.zw * 1.37 + 0.5);
      for (int i = 0; i < 8; i++) {
        if (float(i) >= uSaltHoleN) break;
        vec4 hl = uSaltHoles[i];
        float q = length(stP - hl.xy) / max(hl.z, 1.0);
        float frag = 1.0 - smoothstep(0.55, 1.15, q + (mHh - 0.5) * 0.5);
        mHole = max(mHole, step(0.5, frag) * hl.w);
      }
    }
    float mWet = (1.0 - mDry) * (1.0 - mSeam * 0.45);
    float mF = 0.35 + 0.6 * pow(1.0 - clamp(dot(-mV, mN), 0.0, 1.0), 5.0);
    vec3 mTint = clamp(stBase * 1.1, 0.0, 1.0);
    vec3 mDryCol = mix(stBase, vec3(0.58, 0.54, 0.48), mSeam * 0.6);
    vec3 mWetCol = stBase * (0.55 - 0.25 * mF);
    diffuseColor.rgb = mix(stBase, mix(mDryCol, mWetCol, mWet), stW);
    float mRefl = mF * mWet * (1.0 - mHole * 0.85);
    diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.135, 0.17, 0.215) * (1.0 - mSeam * 0.5), mHole * stW);
    stEmit = mSky * mTint * mRefl * stW;
    stRough = mix(0.85, 0.55, mWet);
    stMetal = 0.0;
`;

const GROUND_STYLE_COLOR = /* glsl */ `
float stW = clamp(vStyleW, 0.0, 1.0);
int st = int(vStyle + 0.5);
vec3 stEmit = vec3(0.0);
float stRough = -1.0;
float stMetal = -1.0;
if (st != 0 && stW > 0.01) {
  vec2 stP = vTWorld.xz + uOrigin.xz;
  vec3 stBase = diffuseColor.rgb;
  if (st == 1) {
    ${MIRROR_BRANCH}
  } else if (st == 2) {
    // T4 hook (B23): grid = the neon grid (40 / 200 m district-coloured lines, contours, beat, drop ripple, burns)
    ${NEON_GRID_BRANCH}
  } else if (st == 3) {
    // T4 hook (B22): voxel = 4 m blocks (columns walled at ABSOLUTE 4k − 1, block rows every 4 m from 0.5 m, see
    // src/terrain/gen/voxel.ts): one tone per block, a soft bevel highlight inside the top edges, a dark seam on every
    // block edge; the lines fade out once a block is under ~8 px (normals snapped below)
    vec3 vxN = normalize((vec4(vNormal, 0.0) * viewMatrix).xyz);
    vec3 vxA = abs(vxN);
    vec3 vxS = vxA.y >= vxA.x && vxA.y >= vxA.z ? vec3(0.0, sign(vxN.y), 0.0) : vxA.x >= vxA.z ? vec3(sign(vxN.x), 0.0, 0.0) : vec3(0.0, 0.0, sign(vxN.z));
    vec3 vxP = (vec3(stP.x, vTWorld.y, stP.y) - vxS * 0.12 + vec3(1.0, -0.5, 1.0)) * 0.25;
    vec3 vxI = floor(vxP);
    vec3 vxF = vxP - vxI;
    vec3 vxD = min(vxF, 1.0 - vxF);
    vec3 vxW = max(fwidth(vxP), vec3(1e-4));
    vec3 vxIn = 1.0 - abs(vxS);
    vec3 vxPx = mix(vec3(1e4), vxD / vxW, vxIn);
    float vxE = min(vxPx.x, min(vxPx.y, vxPx.z));
    vec3 vxU = mix(vec3(1.0), vxD, vxIn);
    float vxEdge = min(vxU.x, min(vxU.y, vxU.z));
    float vxFade = 1.0 - smoothstep(0.06, 0.14, max(vxW.x, max(vxW.y, vxW.z)));
    float vxTone = 0.95 + 0.1 * stHash(vxI.xz * 1.7 + vxI.y * 7.31);
    float vxSeam = (1.0 - smoothstep(0.5, 1.6, vxE)) * vxFade;
    float vxBevel = (1.0 - smoothstep(0.03, 0.09, vxEdge)) * vxFade * step(0.5, vxS.y);
    diffuseColor.rgb *= mix(1.0, vxTone * (1.0 + 0.08 * vxBevel) * (1.0 - 0.22 * vxSeam), stW);
  } else if (st == 4) {
    stRough = 0.2;
    stMetal = 0.06;
  } else if (st == 5) {
    // lava: black crust, slowly flowing glowing cracks
    float n1 = stNoise(stP * 0.035 + vec2(uTime * 0.02, uTime * 0.013));
    float n2 = stNoise(stP * 0.11 - vec2(uTime * 0.03, 0.0));
    float crack = smoothstep(0.6, 0.76, n1 * 0.7 + n2 * 0.3);
    diffuseColor.rgb = mix(stBase, vec3(0.07, 0.055, 0.05), stW * 0.8);
    stEmit = vec3(1.0, 0.3, 0.05) * crack * (1.6 + 0.6 * sin(uTime * 1.7 + n2 * 9.0)) * stW;
    stRough = 0.92;
  } else if (st == 6) {
    // ice: pale glossy sheet with white crack lines
    float cr = 1.0 - smoothstep(0.0, 0.03, abs(stNoise(stP * 0.06) - 0.5));
    diffuseColor.rgb = mix(stBase, vec3(0.78, 0.9, 0.98), stW * 0.55);
    diffuseColor.rgb = mix(diffuseColor.rgb, vec3(1.0), cr * 0.55 * stW);
    stRough = 0.1;
    stMetal = 0.12;
  } else if (st == 7) {
    // B13 crystal: pale quartz gravel of tiny mirror facets (a hashed normal per 0.8 m cell) that flash when they
    // catch the sun (glints stronger toward it), cyan / magenta shard specks glowing softly at night
    vec2 crC = floor(stP * 1.25);
    float h = stHash(crC);
    float h2 = stHash(crC + 17.3);
    vec3 crFn = normalize(vec3((h - 0.5) * 1.2, 1.0, (h2 - 0.5) * 1.2));
    vec3 crV = normalize(cameraPosition - vTWorld);
    float crG = pow(max(dot(reflect(-crV, crFn), uSunDir), 0.0), 90.0) * step(0.7, h) * smoothstep(-0.05, 0.1, uSunDir.y);
    float tw = 0.6 + 0.4 * sin(uTime * 3.0 + h * 50.0);
    vec3 crSp = mix(vec3(0.37, 0.94, 1.0), vec3(1.0, 0.31, 0.85), step(0.5, h2));
    float crK = step(0.962, h);
    diffuseColor.rgb = mix(stBase, crSp * 0.85, crK * 0.6 * stW);
    stEmit = (vec3(1.0, 0.98, 0.94) * crG * 3.2 * (1.0 - uNight) + crSp * crK * tw * (0.06 + 1.3 * uNight)) * stW;
    stRough = 0.28;
    stMetal = 0.15;
  } else if (st == 8) {
    // ash: matte, darker, embers winking at night
    float h = stHash(floor(stP * 0.7) + floor(uTime * 0.25));
    diffuseColor.rgb = mix(stBase, stBase * 0.55, stW);
    stEmit = vec3(1.0, 0.38, 0.08) * step(0.985, h) * uNight * 1.6 * stW;
    stRough = 1.0;
  } else if (st == 9) {
    // veins: thin glowing lines in the ground colour
    float v = abs(stNoise(stP * 0.02) - 0.5) + 0.35 * abs(stNoise(stP * 0.07 + 3.1) - 0.5);
    float ln = 1.0 - smoothstep(0.0, 0.03, v);
    stEmit = stBase * 2.6 * ln * (0.35 + 1.8 * uNight) * stW;
  } else if (st == 10) {
    // B02 wheat: gusts roll across the tall crops downwind (bright bands of bent stalks, ~40 m apart, 4–12 m/s)
    float wl = length(uWind.xz);
    vec2 wd = wl > 0.05 ? uWind.xz / wl : vec2(0.8, 0.6);
    float ws = clamp(wl, 1.5, 14.0);
    float v = 4.0 + ws * 0.6;
    float along = dot(stP, wd) - uTime * v;
    float across = dot(stP, vec2(-wd.y, wd.x));
    float gust = stNoise(vec2(along * 0.0085, across * 0.014));
    float wave = 0.5 + 0.5 * sin(along * 0.16 + gust * 5.0);
    float sheen = wave * wave * smoothstep(0.3, 0.72, gust);
    diffuseColor.rgb *= 1.0 + (sheen * 0.2 - 0.045 * (1.0 - wave)) * stW;
  } else if (st == 11) {
    // B05 salt crust: polygons 2–4 m across (raised white ridges, beige-grey cells), a faint glare; the pattern fades
    // out where a texel spans a polygon (no shimmering moiré far away)
    vec2 q = stP / 3.1;
    vec2 qi = floor(q);
    vec2 qf = fract(q);
    float d1 = 8.0;
    float d2 = 8.0;
    float cellH = 0.0;
    for (int j = -1; j <= 1; j++) {
      for (int i = -1; i <= 1; i++) {
        vec2 o = vec2(float(i), float(j));
        float hh = stHash(qi + o);
        vec2 c = o + 0.15 + 0.7 * vec2(hh, stHash(qi + o + 17.31));
        vec2 dd = qf - c;
        float d = dot(dd, dd);
        if (d < d1) { d2 = d1; d1 = d; cellH = hh; }
        else if (d < d2) { d2 = d; }
      }
    }
    float edge = sqrt(d2) - sqrt(d1);
    float fw = clamp(length(fwidth(q)) * 1.5, 0.0, 1.0);
    float vis = 1.0 - smoothstep(0.25, 0.8, fw);
    float ridge = (1.0 - smoothstep(0.02, 0.1 + fw, edge)) * vis;
    vec3 salt = vec3(0.86, 0.83, 0.78) * (0.95 + 0.07 * cellH);
    diffuseColor.rgb = mix(stBase, mix(stBase * (0.95 + 0.06 * cellH), salt * 1.12, ridge), stW * vis);
    stRough = mix(0.78, 0.5, stW);
  } else if (st == 12) {
    // B12 mycelium: matte moss by day; branching threads (cell edges at two scales, warped) glow ice-cyan at night,
    // slow pulses run along them, faint pink knots where threads meet; fades out where a texel spans a thread
    vec2 mw = stP + 6.0 * vec2(stNoise(stP * 0.05), stNoise(stP * 0.05 + 7.7));
    float th = 0.0;
    float knot = 0.0;
    for (int L = 0; L < 2; L++) {
      float sc = L == 0 ? 0.055 : 0.16;
      vec2 q = mw * sc;
      vec2 qi = floor(q);
      vec2 qf = fract(q);
      float d1 = 8.0;
      float d2 = 8.0;
      for (int j = -1; j <= 1; j++) {
        for (int i = -1; i <= 1; i++) {
          vec2 o = vec2(float(i), float(j));
          vec2 c = o + 0.2 + 0.6 * vec2(stHash(qi + o + float(L) * 3.7), stHash(qi + o + 11.3));
          vec2 dd = qf - c;
          float d = dot(dd, dd);
          if (d < d1) { d2 = d1; d1 = d; } else if (d < d2) { d2 = d; }
        }
      }
      float e = sqrt(d2) - sqrt(d1);
      float fw = clamp(length(fwidth(q)) * 1.2, 0.0, 1.0);
      float vis = 1.0 - smoothstep(0.2, 0.7, fw);
      float w = L == 0 ? 0.035 : 0.05;
      th = max(th, (1.0 - smoothstep(0.0, w + fw, e)) * vis * (L == 0 ? 1.0 : 0.55));
      knot = max(knot, (1.0 - smoothstep(0.0, 0.08 + fw, sqrt(d2) - 0.35)) * vis * float(L == 0));
    }
    float pulse = 0.55 + 0.45 * sin(dot(stP, vec2(0.013, 0.009)) * 6.0 - uTime * 0.9);
    diffuseColor.rgb = mix(stBase, stBase * 0.82 + vec3(0.02, 0.03, 0.02) * th, stW);
    stEmit = (vec3(0.55, 0.92, 1.0) * th * pulse + vec3(1.0, 0.45, 0.85) * knot * th * 0.6) * (0.04 + 1.9 * uNight) * stW;
    stRough = 0.97;
  }
}
`;
const GROUND_STYLE_NORMAL = /* glsl */ `
if (st == 3 && stW > 0.5) {
  vec3 stWN = normalize((vec4(normal, 0.0) * viewMatrix).xyz);
  vec3 stA = abs(stWN);
  vec3 stSN = stA.y >= stA.x && stA.y >= stA.z ? vec3(0.0, sign(stWN.y), 0.0) : stA.x >= stA.z ? vec3(sign(stWN.x), 0.0, 0.0) : vec3(0.0, 0.0, sign(stWN.z));
  normal = normalize((viewMatrix * vec4(stSN, 0.0)).xyz);
}
`;

/** Trees / bushes: vertex + instance colours, wind sway, haze. */
export function createFoliageMaterial(ctx: GameContext): THREE.MeshStandardMaterial {
  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.86, metalness: 0, fog: false });
  mat.name = 'terrain.foliage';
  try {
    ctx.env.patchMaterial?.(mat, 'foliage');
  } catch {
    /* optional */
  }
  chain(mat, 'terrain-foliage-v2', (shader) => {
    addSway(shader);
    addLeafTint(shader);
    addHaze(shader);
  });
  return mat;
}

/**
 * B03 leaf tints (`ModelRecipe.leafTint`): the scatter writes those instances' colours NEGATED. Leaves (green-dominant
 * vertex colours) take the full tint (autumn orange = green × [6.2, 0.69, 0.29]); bark / wood vertices only the
 * tint's brightness, capped at 1 (no orange trunks, charcoal stays black). Every other instance is untouched.
 */
function addLeafTint(shader: THREE.WebGLProgramParametersWithUniforms): void {
  shader.vertexShader = shader.vertexShader.replace(
    '#include <color_vertex>',
    `#include <color_vertex>
#if defined( USE_INSTANCING_COLOR ) && defined( USE_COLOR ) && !defined( USE_COLOR_ALPHA )
if (instanceColor.r < 0.0) {
  vec3 ltI = -instanceColor.rgb;
  float ltLeaf = step(color.r + 0.004, color.g);
  float ltLum = min(1.0, dot(ltI, vec3(0.2126, 0.7152, 0.0722)));
  vColor.rgb = color * mix(vec3(ltLum), ltI, ltLeaf);
}
#endif`,
  );
}

/** Foliage wind sway (instanced, height-weighted, phase from the ABSOLUTE instance position). */
function addSway(shader: THREE.WebGLProgramParametersWithUniforms): void {
  {
    const G = GLOBAL_UNIFORMS;
    shader.uniforms.uTime = G.uTime;
    shader.uniforms.uWind = G.uWind;
    shader.uniforms.uOrigin = G.uOrigin;
    shader.uniforms.uShock = G.uShock; // T8 hook (F02): shock fronts bow foliage (written by src/features/shockwave)
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nuniform float uTime;\nuniform vec3 uWind;\nuniform vec3 uOrigin;\nuniform vec4 uShock[4];')
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
#ifdef USE_INSTANCING
{
  float sw = clamp(transformed.y / 11.0, 0.0, 1.0);
  sw *= sw;
  vec3 ip = vec3(instanceMatrix[3].x, 0.0, instanceMatrix[3].z) + uOrigin;
  float ph = dot(ip.xz, vec2(0.071, 0.053));
  float ws = length(uWind.xz);
  vec2 wd = ws > 0.01 ? uWind.xz / ws : vec2(1.0, 0.0);
  float s = sin(uTime * (1.3 + 0.08 * ws) + ph) + 0.35 * sin(uTime * 3.3 + ph * 1.7);
  float amp = (0.04 + 0.022 * min(ws, 18.0)) * sw;
  vec3 lw = transpose(mat3(instanceMatrix)) * vec3(wd.x, 0.0, wd.y);
  lw.y = 0.0;
  lw = normalize(lw + vec3(1e-5));
  transformed.xz += lw.xz * amp * (0.55 + 0.45 * s) * 1.6;
  // T8 hook (F02): a passing shock front bows the plant away from the blast; it springs back behind the front
  for (int k = 0; k < 4; k++) {
    vec4 shk = uShock[k];
    float st = fract(shk.w);
    if (st <= 0.0) continue;
    vec2 sd = ip.xz - shk.xy;
    float sl = length(sd);
    float sb = shk.z - sl;
    float sf = smoothstep(-8.0, 0.0, sb) * exp(-max(sb, 0.0) / max(1.0, floor(shk.w))) * st;
    vec3 sdl = transpose(mat3(instanceMatrix)) * vec3(sd.x, 0.0, sd.y);
    transformed.xz += normalize(sdl.xz + vec2(1e-5)) * sf * 6.0 * sw;
    transformed.y -= sf * 2.2 * sw;
  }
}
#endif`,
      );
  }
}

/**
 * W03 glow models (violet canopies, lantern pods, neon flora): foliage sway + emissive = vertex colour × instance tint
 * × aGlow × night (a faint glow by day). Shared by every biome: no per-biome material, compiled at warm-up.
 *
 * B14 glow codes (`ModelPart.glowCode`, aGlow = 2·code + intensity, decoded per vertex; src/terrain/gen/violet.ts
 * GLOW): code 0 = the legacy look above; codes ≥ 1 glow in a palette colour instead of the vertex colour (1 leaf =
 * pink, or cyan on bluish instance tints · 2 cyan · 3 gold · 4 gold pod · 5 pink pod · 6 pink), dimmed with the
 * instance tint's brightness (charred trees go dark), breathing in slow waves across the forest. A NEGATIVE instance
 * tint = "spent" (`terrain.scatterRetint`): pod parts (codes 4–5) collapse to nothing, the rest draws with |tint|.
 */
const GLOW_VERTEX = /* glsl */ `
{
  float gCode = floor(aGlow * 0.5 + 0.001);
  float gI = aGlow - 2.0 * gCode;
  vec3 gTint = vec3(1.0);
#ifdef USE_INSTANCING_COLOR
  gTint = abs(instanceColor.rgb);
  if (instanceColor.r < 0.0 && gCode > 3.5 && gCode < 5.5) transformed = vec3(0.0);
#endif
#if defined( USE_COLOR ) || defined( USE_COLOR_ALPHA )
  vColor.rgb = abs(vColor.rgb);
  vec3 gBase = vColor.rgb;
#else
  vec3 gBase = vec3(1.0);
#endif
  if (gCode < 0.5) {
    vGlowC = gBase * gI;
    vGlowK = 0.16;
  } else {
    float gAlive = clamp((dot(gTint, vec3(0.2126, 0.7152, 0.0722)) - 0.16) * 2.5, 0.0, 1.0);
    vec3 gPink = vec3(1.0, 0.195, 0.686);
    vec3 gCyan = vec3(0.195, 0.807, 1.0);
    vec3 gGold = vec3(1.0, 0.658, 0.195);
    vec3 gc = gCode < 1.5 ? mix(gPink, gCyan, smoothstep(-0.03, 0.03, gTint.b - gTint.r))
      : gCode < 2.5 ? gCyan
      : gCode < 4.5 ? gGold
      : gPink;
    float gPh = 0.0;
#ifdef USE_INSTANCING
    gPh = dot(instanceMatrix[3].xz + uOrigin.xz, vec2(0.011, 0.017));
#endif
    // the forest breathes: slow waves of light rolling across the canopy
    vGlowC = gc * gI * gAlive * (0.72 + 0.28 * sin(uTime * 0.8 + gPh + position.y * 0.12));
    vGlowK = 0.05;
  }
}
`;

export function createGlowMaterial(ctx: GameContext): THREE.MeshStandardMaterial {
  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.72, metalness: 0, fog: false });
  mat.name = 'terrain.glow';
  try {
    ctx.env.patchMaterial?.(mat, 'foliage');
  } catch {
    /* optional */
  }
  chain(mat, 'terrain-glow-v2', (shader) => {
    addSway(shader);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute float aGlow;\nvarying vec3 vGlowC;\nvarying float vGlowK;')
      .replace('#include <begin_vertex>', `#include <begin_vertex>\n${GLOW_VERTEX}`);
    addHaze(shader);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vGlowC;\nvarying float vGlowK;')
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
totalEmissiveRadiance += vGlowC * (vGlowK + 2.4 * smoothstep(0.15, 0.75, uNight));`,
      );
  });
  return mat;
}

// ─────────────────────────────── B13 · crystal look (glass, giants, arches, shards) ───────────────────────────────

/**
 * B13 · crystal resonance pulses (written by src/features/biome-crystals, LOCAL coordinates, shifted on originShift):
 * `uCrPulse[i]` = x, z, ring radius, ring width (m; width 0 = slot off), `uCrPulseC[i]` = rgb + intensity. Every crystal
 * surface (glass scatter, crystal giants, arches, shards) lights up where a ring passes: the visible hum of a
 * resonance chain; a ring of radius 0 and a wide width = a crystal charging up (lightning rods).
 */
export const CRYSTAL_UNIFORMS = {
  uCrPulse: { value: Array.from({ length: 4 }, () => new THREE.Vector4()) },
  uCrPulseC: { value: Array.from({ length: 4 }, () => new THREE.Vector4()) },
};

/** Crystal fragment helpers (needs HAZE_PARS: uSunDir, uNight). `fs` = the fragment so far (declares what's missing). */
function crystalPars(fs: string): string {
  const decl = (u: string) => (fs.includes(u) ? '' : u + '\n');
  return `${decl('uniform float uTime;')}${decl('uniform vec3 uOrigin;')}uniform vec4 uCrPulse[4];
uniform vec4 uCrPulseC[4];
vec3 crPulse(vec3 wp) {
  vec3 e = vec3(0.0);
  for (int i = 0; i < 4; i++) {
    vec4 p = uCrPulse[i];
    if (p.w <= 0.0) continue;
    float q = (length(wp.xz - p.xy) - p.z) / p.w;
    e += uCrPulseC[i].rgb * (uCrPulseC[i].a * exp(-q * q));
  }
  return e;
}
// tiny mirror facets: a hashed normal per ~1.6 m cell of the ABSOLUTE position flashes when it reflects the sun
float crGlint(vec3 ap, vec3 n, vec3 toEye) {
  vec3 c = floor(ap * 0.6);
  float h1 = fract(sin(dot(c, vec3(12.9898, 78.233, 37.719))) * 43758.5453);
  float h2 = fract(h1 * 17.31 + 0.13);
  float h3 = fract(h1 * 31.77 + 0.71);
  vec3 fn = normalize(n + (vec3(h1, h2, h3) - 0.5) * 0.8);
  float s = pow(max(dot(reflect(-toEye, fn), uSunDir), 0.0), 160.0);
  return s * step(0.5, h2) * (0.6 + 0.4 * sin(uTime * 6.0 + h1 * 40.0)) * smoothstep(-0.05, 0.1, uSunDir.y);
}
// sun low over the horizon: crystals glow from inside (0 by day and at night, where uNight takes over)
float crDusk() {
  return smoothstep(0.42, 0.06, uSunDir.y) * smoothstep(-0.14, 0.02, uSunDir.y);
}
`;
}

/** The emissive block of a crystal surface (`col` = its colour, view-space `normal`, vTWorld from addHaze). */
const CRYSTAL_EMIT = /* glsl */ `
{
  vec3 crN = normalize((vec4(normal, 0.0) * viewMatrix).xyz);
  vec3 crE = normalize(cameraPosition - vTWorld);
  totalEmissiveRadiance += CR_COL * (crDusk() * 0.85 + uNight * 0.3);
  totalEmissiveRadiance += vec3(1.0, 0.97, 0.92) * crGlint(vTWorld + uOrigin, crN, crE) * 5.0 * (1.0 - uNight);
  totalEmissiveRadiance += crPulse(vTWorld);
}`;

function crystalUniforms(shader: THREE.WebGLProgramParametersWithUniforms): void {
  shader.uniforms.uCrPulse = CRYSTAL_UNIFORMS.uCrPulse;
  shader.uniforms.uCrPulseC = CRYSTAL_UNIFORMS.uCrPulseC;
  shader.uniforms.uTime = GLOBAL_UNIFORMS.uTime;
  shader.uniforms.uOrigin = GLOBAL_UNIFORMS.uOrigin;
}

/**
 * W03 glass / crystal models: glossy, env-reflective, a fresnel rim that glows a little (more at night). B13: facet
 * sparkle (sun-aligned hashed normals), inner glow at dusk, the resonance pulses (CRYSTAL_UNIFORMS).
 */
export function createGlassMaterial(ctx: GameContext): THREE.MeshStandardMaterial {
  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.07, metalness: 0.3, fog: false, envMapIntensity: 1.8 });
  mat.name = 'terrain.glass';
  try {
    ctx.env.patchMaterial?.(mat, 'building');
  } catch {
    /* optional */
  }
  chain(mat, 'terrain-glass-v2', (shader) => {
    addHaze(shader);
    crystalUniforms(shader);
    shader.fragmentShader = shader.fragmentShader.replace('void main() {', crystalPars(shader.fragmentShader) + '\nvoid main() {').replace(
      '#include <emissivemap_fragment>',
      `#include <emissivemap_fragment>
#if defined( USE_COLOR ) || defined( USE_COLOR_ALPHA )
{
  float fr = pow(1.0 - abs(dot(normalize(vViewPosition), normal)), 3.0);
  totalEmissiveRadiance += vColor.rgb * (0.1 + 0.7 * fr) * (0.45 + 0.9 * uNight);
}
#define CR_COL vColor.rgb
${CRYSTAL_EMIT}
#undef CR_COL
#endif`,
    );
  });
  return mat;
}

/**
 * B13 · a crystal object of a live module (road arches, the shard rain): vertex colours (× instance colours), glossy,
 * env-reflective, facet sparkle, inner glow at dusk / night, the resonance pulses, terrain haze + far squash. ONE
 * program per variant; create it once and warm it (warmMaterials, instanced 'color' for the shard pool).
 */
export function createCrystalMaterial(name: string): THREE.MeshStandardMaterial {
  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.12, metalness: 0.28, fog: false, envMapIntensity: 1.7 });
  mat.name = name;
  chain(mat, 'terrain-crystal-v1', (shader) => {
    addTerrainFar(shader);
    crystalUniforms(shader);
    shader.fragmentShader = shader.fragmentShader.replace('void main() {', crystalPars(shader.fragmentShader) + '\nvoid main() {').replace(
      '#include <emissivemap_fragment>',
      `#include <emissivemap_fragment>
#if defined( USE_COLOR ) || defined( USE_COLOR_ALPHA )
{
  float fr = pow(1.0 - abs(dot(normalize(vViewPosition), normal)), 3.0);
  totalEmissiveRadiance += vColor.rgb * (0.12 + 0.6 * fr) * (0.4 + 1.1 * uNight);
}
#define CR_COL vColor.rgb
${CRYSTAL_EMIT}
#undef CR_COL
#endif`,
    );
  });
  return mat;
}

/** Rocks, structures, fences, features. `kind` decides which env patch applies. */
export function createSolidMaterial(ctx: GameContext, name: string, kind: 'ground' | 'building', roughness = 0.82): THREE.MeshStandardMaterial {
  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness, metalness: 0, fog: false });
  mat.name = name;
  try {
    ctx.env.patchMaterial?.(mat, kind);
  } catch {
    /* optional */
  }
  chain(mat, 'terrain-solid-v1', (shader) => addHaze(shader));
  return mat;
}

/** Wind turbine rotor: blades spin about the local Z axis (hub at the origin). */
export function createRotorMaterial(): THREE.MeshStandardMaterial {
  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.6, metalness: 0, fog: false });
  mat.name = 'terrain.rotor';
  chain(mat, 'terrain-rotor-v1', (shader) => {
    shader.uniforms.uTime = GLOBAL_UNIFORMS.uTime;
    shader.uniforms.uWind = GLOBAL_UNIFORMS.uWind;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nuniform float uTime;\nuniform vec3 uWind;')
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
#ifdef USE_INSTANCING
{
  float ph = dot(instanceMatrix[3].xz, vec2(0.37, 0.71));
  float ang = uTime * (0.7 + 0.05 * min(length(uWind), 14.0)) + ph;
  float c = cos(ang), s = sin(ang);
  transformed.xy = vec2(c * transformed.x - s * transformed.y, s * transformed.x + c * transformed.y);
}
#endif`,
      )
      .replace('#include <beginnormal_vertex>', 'vec3 objectNormal = vec3(0.0, 0.0, 1.0);');
    addHaze(shader);
  });
  mat.flatShading = true;
  return mat;
}

/**
 * Lake water: glossy, env-reflective, hazed. ASK-T4 B26 "liquid light": every lake polygon carries `aGlowL` (rgb =
 * its biome mix's shallow colour × water.glow, gen/waterGlow.ts; w = 0 at the centre … 1 on the rim) → at night the
 * lake glows, brightest along its shallow rim, with slow drifting shimmer.
 */
export function createWaterMaterial(): THREE.MeshStandardMaterial {
  const mat = new THREE.MeshStandardMaterial({ color: 0x2f8fae, roughness: 0.07, metalness: 0.05, fog: false, envMapIntensity: 1.2 });
  mat.name = 'terrain.lake';
  chain(mat, 'terrain-water-v2', (shader) => {
    shader.uniforms.uTime = GLOBAL_UNIFORMS.uTime;
    shader.uniforms.uNight = GLOBAL_UNIFORMS.uNight;
    shader.uniforms.uGlowRip = WATER_RIPPLES;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute vec4 aGlowL;\nvarying vec4 vGlowL;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvGlowL = aGlowL;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\nuniform float uTime;\nvarying vec4 vGlowL;\n${GLSL_GLOW_RIPPLES}`)
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
if (vGlowL.r + vGlowL.g + vGlowL.b > 0.0005) {
  // periods of 128 / 64 m: invariant under the floating origin's 128 m shifts (no uOrigin, no float32 sin(7e5))
  vec2 q = vTWorld.xz;
  float sh = sin(q.x * 0.0490874 + uTime * 0.35) * sin(q.y * 0.0490874 - uTime * 0.28) + 0.5 * sin((q.x - q.y) * 0.0981748 + uTime * 0.9);
  float rim = vGlowL.w * vGlowL.w;
  rim *= rim; // a bright shallow rim, a calmer heart (≈ the ocean grid's look once the lake becomes the active body)
  totalEmissiveRadiance += vGlowL.rgb * (0.38 + 0.9 * rim + 0.16 * sh + 2.2 * glowRipples(q)) * smoothstep(0.15, 0.75, uNight);
}`,
      )
      .replace(
        '#include <normal_fragment_begin>',
        `#include <normal_fragment_begin>
{
  vec2 p = vTWorld.xz;
  float a = sin(p.x * 0.21 + uTime * 1.1) + sin(p.y * 0.17 - uTime * 0.9) + 0.6 * sin((p.x + p.y) * 0.43 + uTime * 1.7);
  float b = cos(p.x * 0.19 - uTime * 0.8) + cos(p.y * 0.23 + uTime * 1.2) + 0.6 * cos((p.x - p.y) * 0.39 - uTime * 1.5);
  vec3 wn = normalize(vec3(a * 0.035, 1.0, b * 0.035));
  normal = normalize((viewMatrix * vec4(wn, 0.0)).xyz);
}`,
      );
    patchBiolumWater(shader, '0.3 + 0.5 * vGlowL.w * vGlowL.w', '0.25'); // T7 hook (F18-b): bioluminescent lakes
    addHaze(shader);
  });
  return mat;
}

/**
 * Keep the haze/squash uniforms in sync with the camera + view distance (call once per frame). W04: `horizon` = the
 * horizon distance (m), `biomeFar` = the camera biome's fog distanceMul (env).
 */
export function updateTerrainUniforms(camera: THREE.PerspectiveCamera, viewDistance: number, baseViewDistance = viewDistance, horizon = 0, biomeFar = 1): void {
  updateHorizonUniforms(camera.far, viewDistance, baseViewDistance, horizon, biomeFar);
  TERRAIN_UNIFORMS.uTSnowJitter.value = CONFIG.terrain.snowJitter;
}

/** O01 · river surge discs (LOCAL x, z, radius, amplitude m): Rivers writes them, the river vertex shader rises. */
export const RIVER_UNIFORMS = {
  uSurge: { value: [new THREE.Vector4(), new THREE.Vector4()] },
};

/**
 * O01 · River water (one shared material for every strip block): glossy murky water in the env palette, ripples that
 * travel downstream at the current's speed (world-space, uOrigin-continuous), white rapids streaks where the strip
 * says foam (slope > 1.5 %, gorges, mouths), lacy bank foam, and the dam-burst surge (a 1.5 m mound rolling
 * downstream with a churning white crest). Opaque, haze like the terrain.
 * ASK-T4 B26 "liquid light": `aGlowC` (the biome mix's shallow colour × water.glow, gen/waterGlow.ts) glows at night
 * (the glow material's curve): brighter along the current streaks, pulses of light rolling downstream at the
 * current's speed, white-hot rapids / foam and surge crests.
 */
export function createRiverMaterial(): THREE.MeshStandardMaterial {
  const mat = new THREE.MeshStandardMaterial({ color: 0x2a8f9e, roughness: 0.1, metalness: 0.04, fog: false, envMapIntensity: 1.15 });
  mat.name = 'terrain.river';
  chain(mat, 'terrain-river-v3', (shader) => {
    shader.uniforms.uTime = GLOBAL_UNIFORMS.uTime;
    shader.uniforms.uOrigin = GLOBAL_UNIFORMS.uOrigin;
    shader.uniforms.uSurge = RIVER_UNIFORMS.uSurge;
    shader.uniforms.uNight = GLOBAL_UNIFORMS.uNight;
    shader.uniforms.uGlowRip = WATER_RIPPLES;
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
attribute vec4 aRiver;
attribute vec2 aFlow;
attribute vec3 aGlowC;
uniform vec4 uSurge[2];
varying vec4 vRiver;
varying vec2 vFlow;
varying float vSurge;
varying vec3 vGlowC;`,
      )
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
{
  vRiver = aRiver;
  vFlow = aFlow;
  vGlowC = aGlowC;
  vec2 wxz = (modelMatrix * vec4(transformed, 1.0)).xz;
  float b = 0.0;
  for (int i = 0; i < 2; i++) {
    vec4 q = uSurge[i];
    if (q.w <= 0.0) continue;
    vec2 e = wxz - q.xy;
    float k = clamp(1.0 - dot(e, e) / (q.z * q.z), 0.0, 1.0);
    b += q.w * k * k;
  }
  transformed.y += b;
  vSurge = b;
}`,
      );
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
uniform float uTime;
uniform vec3 uOrigin;
varying vec4 vRiver;
varying vec2 vFlow;
varying float vSurge;
varying vec3 vGlowC;
float rvFoam;
float rvGlowK;
float rvLava;
vec3 rvLavaE;
float rvH(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
float rvN(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(rvH(i), rvH(i + vec2(1.0, 0.0)), f.x), mix(rvH(i + vec2(0.0, 1.0)), rvH(i + vec2(1.0, 1.0)), f.x), f.y);
}
${GLSL_GLOW_RIPPLES}`,
      )
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
{
  vec2 fl = normalize(vFlow + vec2(1e-5));
  vec2 p = vTWorld.xz + uOrigin.xz;
  vec2 pr = vec2(dot(p, fl), dot(p, vec2(-fl.y, fl.x)));
  float u = pr.x - uTime * vRiver.z * 1.2;
  float streak = sin(u * 0.42 + sin(pr.y * 0.31 + u * 0.05) * 2.2) * 0.5 + 0.5;
  float streak2 = sin(u * 1.07 - pr.y * 0.53 + 1.7) * 0.5 + 0.5;
  float rap = vRiver.y * smoothstep(0.35, 0.85, streak * 0.65 + streak2 * 0.45);
  float bank = smoothstep(0.86, 0.99, abs(vRiver.x)) * smoothstep(0.3, 0.8, streak2);
  float surge = smoothstep(0.25, 1.2, vSurge) * (0.55 + 0.45 * streak);
  rvFoam = clamp(max(max(rap, bank * 0.6), surge), 0.0, 1.0);
  diffuseColor.rgb *= 0.92 + 0.12 * streak;
  diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.93, 0.96, 0.97), rvFoam * 0.92);
  // liquid light: the current's streaks glow, slow pulses of light ride downstream (~150 m apart, at 1.2 × the
  // current), the channel's heart is brightest, rapids / foam / surge crests burn white-hot
  float ac = abs(vRiver.x);
  float pulse = smoothstep(0.62, 1.0, sin(u * 0.042 + sin(pr.y * 0.011 + u * 0.004) * 1.1) * 0.5 + 0.5);
  rvGlowK = (0.5 + 0.32 * streak + 0.22 * streak2) * (1.0 - 0.4 * smoothstep(0.55, 1.0, ac)) + 0.85 * pulse * (1.0 - 0.5 * ac) + 1.3 * rvFoam;
  // B09 lava rivers (negative red channel = lava share): black crust plates drifting slowly downstream, glowing
  // seams between them, a white-hot core down the channel's heart, burning rapids; glows by day, blazes at night
  rvLava = clamp(-vGlowC.r, 0.0, 1.0);
  rvLavaE = vec3(0.0);
  if (rvLava > 0.001) {
    float ul = pr.x - uTime * (0.6 + vRiver.z * 0.12);
    float n1 = rvN(vec2(ul * 0.045, pr.y * 0.09));
    float n2 = rvN(vec2(ul * 0.13 + 7.1, pr.y * 0.24 - 3.3));
    float seam = 1.0 - smoothstep(0.02, 0.11, abs(n1 * 0.75 + n2 * 0.25 - 0.5));
    float core = 1.0 - smoothstep(0.1, 0.75, ac);
    float crust = smoothstep(0.25, 0.75, n1) * (1.0 - 0.75 * core);
    float hot = clamp(seam * 1.3 + core * (1.0 - crust) * 0.9 + rvFoam * 1.2, 0.0, 2.2);
    vec3 crustC = vec3(0.045, 0.02, 0.016);
    vec3 moltenC = mix(vec3(0.85, 0.16, 0.02), vec3(1.0, 0.62, 0.18), core * (1.0 - crust));
    diffuseColor.rgb = mix(diffuseColor.rgb, mix(moltenC * 0.35, crustC, crust), rvLava);
    float flick = 0.85 + 0.15 * sin(uTime * 2.3 + n2 * 11.0);
    rvLavaE = moltenC * (0.35 + hot * 1.6) * flick * (1.0 + 1.3 * uNight) * rvLava;
    rvFoam *= 1.0 - rvLava;
  }
}`,
      )
      .replace(
        '#include <roughnessmap_fragment>',
        `#include <roughnessmap_fragment>
roughnessFactor = mix(roughnessFactor, 0.75, rvFoam);
roughnessFactor = mix(roughnessFactor, 0.92, rvLava);`,
      )
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
if (vGlowC.r + vGlowC.g + vGlowC.b > 0.0005) totalEmissiveRadiance += vGlowC * (rvGlowK + 2.2 * glowRipples(vTWorld.xz)) * smoothstep(0.15, 0.75, uNight);
totalEmissiveRadiance += rvLavaE;`,
      )
      .replace(
        '#include <normal_fragment_begin>',
        `#include <normal_fragment_begin>
{
  vec2 fl = normalize(vFlow + vec2(1e-5));
  vec2 sd = vec2(-fl.y, fl.x);
  vec2 p = vTWorld.xz + uOrigin.xz;
  vec2 pr = vec2(dot(p, fl), dot(p, sd));
  float u = pr.x - uTime * vRiver.z;
  float a = sin(u * 0.55 + sin(pr.y * 0.21) * 1.7) + 0.6 * sin(u * 1.13 - pr.y * 0.37 + 1.3) + 0.35 * sin(u * 2.3 + pr.y * 0.9 - uTime * 0.7);
  float b = 0.6 * cos(pr.y * 0.45 + u * 0.2) + 0.4 * cos(u * 0.9 + pr.y * 1.3);
  vec2 g = fl * (a * 0.055) + sd * (b * 0.035);
  g *= (1.0 + vRiver.y * 2.2 + vSurge * 0.8) * (1.0 - 0.75 * rvLava);
  vec3 wn = normalize(vec3(g.x, 1.0, g.y));
  normal = normalize((viewMatrix * vec4(wn, 0.0)).xyz);
}`,
      );
    patchBiolumWater(shader, 'rvFoam * 1.4 + 0.2', '0.45 * (1.0 - abs(vRiver.x))'); // T7 hook (F18-b): glowing rivers
    addHaze(shader);
  });
  return mat;
}

// ─────────────────────────────── W04 · giants ───────────────────────────────

/** Per-band uniforms of a giant material (fade window + which half of the dither it draws). */
export interface GiantBandUniforms {
  /** x..y fade in, z..w fade out (instance distance to the camera, m). */
  uGBand: { value: THREE.Vector4 };
  /** 0 = draws dither cells t < fade, 1 = t > 1 − fade (the complementary band of a cross-fade). */
  uGDither: { value: number };
}

/**
 * W04 giants: one program for every band and every giant type (instanced, vertex + instance colours, flat facets).
 * Each band's material has its own fade window: an instance fades in / out over 300 m by DITHERED alpha (complementary
 * Bayer cells between two bands, so the cross-fade never shows both or neither: no pop), `aInst.x` = 1 forces full
 * visibility (falling giants live in the near band at any distance). Night: emissive = vertex colour × aGlow ×
 * aInst.y (canopy cities, neon veins, mushroom spots). Far squash + the shared aerial perspective (horizon haze).
 */
export function createGiantMaterial(band: GiantBandUniforms, doubleSided = false, bandName = ''): THREE.MeshStandardMaterial {
  // W04-b: `aInst.zw` = the model-space height range this instance draws (D03 blocks: a felled giant is several
  // instances of the same model, each clipped to its segments); the near band is double-sided with dark back faces so
  // a cut trunk reads as a solid broken core, not a hollow tube
  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.86, metalness: 0, fog: false, side: doubleSided ? THREE.DoubleSide : THREE.FrontSide });
  // draw audit (ASK-T1 "share me"): one material per band ON PURPOSE: the hook reads per-band uniforms (uGBand fade
  // window, uGDither half); every band already shares the one program, and each (model, band) InstancedMesh is one
  // draw whatever its material, so sharing would save nothing. The name says so in 'draws flags'.
  mat.name = bandName ? `terrain.giant.${bandName}: per-band uniforms` : 'terrain.giant';
  chain(mat, 'terrain-giant-v4', (shader) => {
    shader.uniforms.uTSquash = TERRAIN_UNIFORMS.uTSquash;
    crystalUniforms(shader); // B13: crystal parts (aGlow ≥ 2) sparkle, glow at dusk and ring with the resonance pulses
    shader.uniforms.uGBand = band.uGBand;
    shader.uniforms.uGDither = band.uGDither;
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
attribute float aGlow;
attribute vec4 aInst;
uniform vec4 uGBand;
uniform vec4 uTHaze;
${FAR_SQUASH_PARS}
varying float vGlow;
varying float vFade;
varying float vGMy;
varying vec2 vGClip;
varying float vCrys;`,
      )
      .replace(
        '#include <color_vertex>',
        // W05-b: a landmark BatchedMesh band (mid / far of every 'lm.*' model) packs the instance data into the batching
        // colour (r = tint, g = glow + 4 × force, b / a = clip lo / hi): undo three's vColor × batching colour
        `#include <color_vertex>
#ifdef USE_BATCHING_COLOR
vColor = vec4(color.rgb * getBatchingColor(getIndirectIndex(gl_DrawID)).r, 1.0);
#endif`,
      )
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
#ifdef USE_BATCHING_COLOR
vec4 gBI = getBatchingColor(getIndirectIndex(gl_DrawID));
vec4 gInst = vec4(gBI.g > 3.0 ? 1.0 : 0.0, gBI.g > 3.0 ? gBI.g - 4.0 : gBI.g, gBI.b, gBI.a);
#else
vec4 gInst = aInst;
#endif
float gCr = step(1.5, aGlow);
vCrys = gCr;
vGlow = (aGlow - 2.0 * gCr) * gInst.y;
vGMy = position.y;
vGClip = gInst.zw;`,
      );
    addHaze(
      shader,
      /* glsl */ `
{
  #ifdef USE_INSTANCING
    vec3 gip = (modelMatrix * vec4(instanceMatrix[3].xyz, 1.0)).xyz;
  #elif defined(USE_BATCHING)
    vec3 gip = (modelMatrix * vec4(batchingMatrix[3].xyz, 1.0)).xyz;
  #else
    vec3 gip = (modelMatrix * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
  #endif
  float gd = length(gip.xz - cameraPosition.xz);
  vFade = gInst.x > 0.5 ? 1.0 : smoothstep(uGBand.x, uGBand.y, gd) * (1.0 - smoothstep(uGBand.z, uGBand.w, gd));
  if (uTHaze.z > 0.5 && vTDist > uTSquash.x) gl_Position = projectionMatrix * farSquash(mvPosition);
}
`,
    );
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
uniform float uGDither;
varying float vGlow;
varying float vFade;
varying float vGMy;
varying vec2 vGClip;
varying float vCrys;
const float G_BAYER[16] = float[16](0.0, 8.0, 2.0, 10.0, 12.0, 4.0, 14.0, 6.0, 3.0, 11.0, 1.0, 9.0, 15.0, 7.0, 13.0, 5.0);`,
      )
      .replace('void main() {', crystalPars(shader.fragmentShader) + '\nvoid main() {')
      .replace(
        '#include <metalnessmap_fragment>',
        `#include <metalnessmap_fragment>
if (vCrys > 0.5) {
  roughnessFactor = 0.16;
  metalnessFactor = 0.22;
}`,
      )
      .replace(
        '#include <clipping_planes_fragment>',
        `#include <clipping_planes_fragment>
if (vGMy < vGClip.x || vGMy > vGClip.y) discard;
if (vFade < 0.999) {
  vec2 gq = mod(floor(gl_FragCoord.xy), 4.0);
  float gt = (G_BAYER[int(gq.x) + int(gq.y) * 4] + 0.5) / 16.0;
  if (uGDither > 0.5) gt = 1.0 - gt;
  if (gt >= vFade) discard;
}`,
      )
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
#ifdef DOUBLE_SIDED
if (!gl_FrontFacing) diffuseColor.rgb *= 0.2;
#endif`,
      )
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
#if defined( USE_COLOR ) || defined( USE_COLOR_ALPHA )
#ifdef DOUBLE_SIDED
if (gl_FrontFacing)
#endif
totalEmissiveRadiance += vColor.rgb * vGlow * (0.12 + 2.2 * smoothstep(0.15, 0.75, uNight));
if (vCrys > 0.5)
#define CR_COL vColor.rgb
${CRYSTAL_EMIT}
#undef CR_COL
#endif`,
      );
  });
  return mat;
}

/**
 * W04-b · the near band's shadow depth: the same model-space height clip as the giant material (`aInst.zw`), so the
 * blocks of a felled giant cast their own shadows (a stump's instance must not cast the whole standing tree).
 */
export function createGiantDepthMaterial(): THREE.MeshDepthMaterial {
  const m = new THREE.MeshDepthMaterial();
  m.name = 'terrain.giantDepth';
  m.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute vec4 aInst;\nvarying float vGMy;\nvarying vec2 vGClip;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvGMy = position.y;\nvGClip = aInst.zw;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying float vGMy;\nvarying vec2 vGClip;')
      .replace('#include <clipping_planes_fragment>', '#include <clipping_planes_fragment>\nif (vGMy < vGClip.x || vGMy > vGClip.y) discard;');
  };
  m.customProgramCacheKey = () => 'terrain-giant-depth-v1';
  return m;
}

/**
 * W04 · far glow points: ONE instanced draw for every glowing giant (canopy cities, neon titans, glowing mushrooms,
 * crystals): camera-facing additive discs that keep ≥ 2.5 px at any distance (seen to the horizon), visible at night
 * (a faint shimmer at dusk), twinkling. Squashed like the giants (centre and size by the same ratio).
 */
export function createGiantGlowMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    name: 'terrain.giantGlow',
    uniforms: {
      uNight: GLOBAL_UNIFORMS.uNight,
      uTime: GLOBAL_UNIFORMS.uTime,
      uTSquash: TERRAIN_UNIFORMS.uTSquash,
      uTHaze: TERRAIN_UNIFORMS.uTHaze,
      uPx: { value: 0.0015 },
    },
    vertexShader: /* glsl */ `
uniform float uNight;
uniform float uTime;
uniform float uPx;
uniform vec4 uTHaze;
${FAR_SQUASH_PARS}
varying vec2 vUv;
varying vec3 vCol;
varying float vA;
void main() {
  vUv = position.xy * 2.0;
  #ifdef USE_INSTANCING_COLOR
    vCol = instanceColor;
  #else
    vCol = vec3(1.0);
  #endif
  vec4 c = modelViewMatrix * instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0);
  float d = length(c.xyz);
  float size = max(length(instanceMatrix[0].xyz), d * uPx);
  float k = 1.0;
  if (uTHaze.z > 0.5 && d > uTSquash.x) {
    vec4 cs = farSquash(c);
    k = length(cs.xyz) / d;
    c = cs;
  }
  float ph = fract(instanceMatrix[3].x * 0.0013 + instanceMatrix[3].z * 0.0007);
  vA = smoothstep(0.12, 0.6, uNight) * (0.75 + 0.25 * sin(uTime * (1.1 + ph * 2.0) + ph * 40.0));
  // W05: aviation red (0xff3020: masts, towers) flashes like an obstruction light instead of breathing
  float avi = step(0.9, vCol.r) * step(vCol.g, 0.04) * step(vCol.b, 0.03);
  float flash = smoothstep(0.3, 0.06, fract(uTime * 0.7 + ph * 3.0));
  vA *= mix(1.0, 0.06 + 1.5 * flash, avi);
  c.xy += position.xy * size * k;
  gl_Position = projectionMatrix * c;
  if (vA < 0.003) gl_Position = vec4(0.0, 0.0, -2.0, 1.0);
}`,
    fragmentShader: /* glsl */ `
varying vec2 vUv;
varying vec3 vCol;
varying float vA;
void main() {
  float r = length(vUv);
  float a = (exp(-r * r * 9.0) * 0.9 + exp(-r * r * 2.5) * 0.25) * vA;
  if (a < 0.004) discard;
  gl_FragColor = vec4(vCol * a * 2.2, a);
}`,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    fog: false,
  });
}
