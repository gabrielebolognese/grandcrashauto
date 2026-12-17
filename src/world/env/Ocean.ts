import * as THREE from 'three';
import { FAR_SQUASH_PARS, HAZE_AMOUNT_PARS, HORIZON_UNIFORMS } from '../../terrain/horizon';
import { CONFIG } from '../../config';
import { GLSL_ENV_PARS, GLSL_OUTPUT, envUniforms } from './shaders';
import { makeWaterTexture } from './textures';
import { GLSL_GLOW_RIPPLES, WATER_RIPPLES } from './waterColors';
import { len2 } from '../../core/math';
import { BIOLUM_UNIFORMS, GLSL_BIOLUM } from './biolum';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { GLSL_SEA_ICE, SEA_ICE_UNIFORMS, leadsTexture, updateSeaIceOrigin } from './seaIce';
import { OCEAN_HOLE } from '../../features/maw/hooks'; // T4 hook (T4-N02)
import { RIFT_GLSL, RIFT_UNIFORMS } from '../../features/rift/hooks'; // T4 hook (T4-N04)
import { FREEZE_GLSL, FREEZE_TOP, FREEZE_UNIFORMS } from '../../features/deepfreeze/hooks'; // T4 hook (T4-N09)

/**
 * Ocean: camera-following polar grid (dense under the camera, geometric ring growth → huge radius for few vertices),
 * Gerstner waves in the vertex shader, per-pixel analytic wave normals + scrolling ripple texture, fresnel sky
 * reflection, sun/moon glitter, depth-tinted body colour (turquoise shallows → deep blue), transparent shallows over
 * the sand, animated shoreline foam, aerial haze to the horizon. One draw call.
 *
 * Seabed depth comes from a camera-following depth field (CONFIG.env.ocean.seabedRes² texels, extent growing with
 * altitude) baked progressively (time-budgeted) from `world.groundHeightAt`, so any coastline works (endless coast,
 * islets, lakes). Far field: a coarse "metres offshore" land mask (terrain.oceanDistance) covering the whole view.
 * W01 (no world edge, seas are giant lakes): outside the mask there is NO water; the mask is baked synchronously the
 * first time and after teleports, so the sea is never missing or drawn over land. The analytic base coast lines of
 * CONFIG.world.coast are only a fallback for worlds without a mask sampler (stub mode).
 * Floating origin: wave phases & texture offsets include the origin (CPU, double precision) → nothing jumps.
 */

const MAX_WAVES = 8;
const DEPTH_MIN = -4;
const DEPTH_MAX = 16;
const MASK_RANGE = 1000; // m offshore encoded in the far land mask

/**
 * Coarse camera-centred mask of "metres offshore" (0 = land), baked progressively from terrain.oceanDistance.
 * LOCAL coordinates; shifted on floating-origin moves.
 */
class LandMask {
  readonly texture: THREE.DataTexture;
  readonly bounds = new THREE.Vector4(0, 0, 1, 1);
  valid = false;
  cx = 0;
  cz = 0;
  extent = 0;
  private data: Uint8Array;
  private n: number;
  private minX = 0;
  private minZ = 0;
  private step = 1;
  private next = 0;
  private sampler: ((x: number, z: number) => number) | null = null;

  constructor(n: number) {
    this.n = n;
    this.data = new Uint8Array(n * n);
    this.texture = new THREE.DataTexture(this.data, n, n, THREE.RedFormat, THREE.UnsignedByteType);
    this.texture.magFilter = THREE.LinearFilter;
    this.texture.minFilter = THREE.LinearFilter;
    this.texture.generateMipmaps = false;
    this.texture.colorSpace = THREE.NoColorSpace;
    this.texture.name = 'env.landMask';
  }

  get busy(): boolean {
    return this.sampler !== null;
  }

  begin(sampler: (x: number, z: number) => number, cx: number, cz: number, extent: number): void {
    this.sampler = sampler;
    this.cx = cx;
    this.cz = cz;
    this.extent = extent;
    this.minX = cx - extent / 2;
    this.minZ = cz - extent / 2;
    this.step = extent / this.n;
    this.next = 0;
  }

  shift(dx: number, dz: number): void {
    this.cx -= dx;
    this.cz -= dz;
    this.minX -= dx;
    this.minZ -= dz;
    this.bounds.x -= dx;
    this.bounds.y -= dz;
  }

  step_(budgetMs: number): boolean {
    const fn = this.sampler;
    if (!fn) return false;
    const t0 = performance.now();
    const total = this.n * this.n;
    while (this.next < total) {
      const end = Math.min(total, this.next + 64);
      for (let i = this.next; i < end; i++) {
        const x = this.minX + ((i % this.n) + 0.5) * this.step;
        const z = this.minZ + (((i / this.n) | 0) + 0.5) * this.step;
        let od = fn(x, z);
        if (!Number.isFinite(od)) od = MASK_RANGE;
        this.data[i] = Math.round(Math.min(1, Math.max(0, od / MASK_RANGE)) * 255);
      }
      this.next = end;
      if (performance.now() - t0 > budgetMs) return false;
    }
    this.sampler = null;
    this.valid = true;
    this.bounds.set(this.minX, this.minZ, 1 / this.extent, 1 / this.extent);
    this.texture.needsUpdate = true;
    return true;
  }

  dispose(): void {
    this.texture.dispose();
  }
}

// [travel direction (deg, 180 = toward -Z / the shore), wavelength m, amplitude m, choppiness]
const WAVES: [number, number, number, number][] = [
  [172, 46, 0.26, 1.1],
  [203, 31, 0.17, 1.2],
  [143, 19.5, 0.1, 1.2],
  [228, 11.5, 0.055, 1.1],
  [158, 6.8, 0.032, 1.0],
  [196, 4.1, 0.018, 0.9],
  [125, 2.6, 0.011, 0.8],
];

const GLSL_SEABED = /* glsl */ `
uniform sampler2D uSeabed;
uniform vec4 uSeabedBounds; // minX, minZ, 1/sizeX, 1/sizeZ
uniform vec4 uShore;        // westX (local), southZ (local), slope, seabedValid
uniform sampler2D uLandMask;
uniform vec4 uMaskBounds;   // minX, minZ, 1/sizeX, 1/sizeZ
uniform float uMaskValid;
uniform vec4 uBody;         // O01: far field on (seas) / off (lakes), fade-in, -, -
uniform vec4 uDip[2];       // O01 · E04 drawdown discs: x, z (local), radius, depth
float dipAt(vec2 xz) {
  float s = 0.0;
  for (int i = 0; i < 2; i++) {
    vec4 q = uDip[i];
    if (q.w <= 0.0) continue;
    vec2 e = xz - q.xy;
    float w = clamp(1.0 - dot(e, e) / (q.z * q.z), 0.0, 1.0);
    s += q.w * w * w;
  }
  return s;
}
uniform vec4 uRise[2];      // O01 · E09 sea bulges (moonfall tides): x, z (local), radius, height
// How far the rises lift the water here. The near-field bake clamps land at ${DEPTH_MIN.toFixed(1)} m (ground at or above
// ${(-DEPTH_MIN).toFixed(1)} m reads the same), so the lift is capped to stay under that contour: the sea floods the low
// shore it knows exactly and leans against the rest as a steep surge face, never over hills (the far mask's -10 = land too).
float riseAt(vec2 xz, float seabed) {
  float s = 0.0;
  for (int i = 0; i < 2; i++) {
    vec4 q = uRise[i];
    if (q.w <= 0.0) continue;
    vec2 e = xz - q.xy;
    float w = clamp(1.0 - dot(e, e) / (q.z * q.z), 0.0, 1.0);
    s += q.w * w * (3.0 - 2.0 * w) * w;
  }
  return s <= 0.0 ? 0.0 : min(s, ${(-DEPTH_MIN - 0.5).toFixed(1)} + max(0.0, seabed - ${DEPTH_MIN.toFixed(1)}) * 10.0);
}
float seabedDepth(vec2 xz) {
  // Far field: coarse camera-centred mask of metres offshore (terrain.oceanDistance) — land → no water at all,
  // so the sea never shows inland beyond the loaded terrain. Outside the mask: land (W01: seas are giant lakes).
  // Fallback without any mask (stub worlds): analytic base coast lines. O01: a lake body has no far field.
  float d;
  if (uBody.x < 0.5) {
    d = -10.0;
  } else if (uMaskValid > 0.5) {
    d = -10.0;
    vec2 muv = (xz - uMaskBounds.xy) * uMaskBounds.zw;
    if (muv.x > 0.0 && muv.x < 1.0 && muv.y > 0.0 && muv.y < 1.0) {
      float od = textureLod(uLandMask, muv, 0.0).r * ${MASK_RANGE.toFixed(1)};
      d = od < 6.0 ? -10.0 : max(od * uShore.z, 1.5);
    }
  } else {
    float w = uShore.x - xz.x;
    float s = xz.y - uShore.y;
    d = max(((w > 0.0 && s > 0.0) ? length(vec2(w, s)) : max(w, s)) * uShore.z, 1.5);
  }
  // Near field: exact depth baked from the ground height (beaches, harbours, islets).
  if (uShore.w > 0.5) {
    vec2 uv = (xz - uSeabedBounds.xy) * uSeabedBounds.zw;
    if (uv.x > 0.0 && uv.x < 1.0 && uv.y > 0.0 && uv.y < 1.0) {
      float baked = textureLod(uSeabed, uv, 0.0).r * ${(DEPTH_MAX - DEPTH_MIN).toFixed(1)} + ${DEPTH_MIN.toFixed(1)};
      vec2 e = min(uv, 1.0 - uv);
      d = mix(d, baked, smoothstep(0.0, 0.04, min(e.x, e.y)));
    }
  }
  return d;
}
`;

const VERT = /* glsl */ `
#define MAX_WAVES ${MAX_WAVES}
uniform vec4 uWaveA[MAX_WAVES]; // dir.x, dir.z, k, amplitude
uniform vec4 uWaveB[MAX_WAVES]; // choppiness, -, phase, -
uniform int uVertWaves;
uniform vec2 uGrid;   // inner spacing, growth per metre
uniform float uAmpNorm;
uniform vec4 uHHaze;
uniform vec4 uIce; // B08: y = the ice surface lift (m)
${FREEZE_GLSL}
${FAR_SQUASH_PARS}
${GLSL_SEABED}
varying vec3 vWorld;
varying float vHeight;
void main() {
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vec2 xz = wp.xz;
  float sb = seabedDepth(xz);
  float dip = dipAt(xz) - riseAt(xz, sb); // E09: a rise is a negative dip
  float depth = sb - dip;
  float shoreAtt = clamp(depth / 4.0, 0.18, 1.0);
  float spacing = uGrid.x + uGrid.y * length(position.xz);
  vec3 disp = vec3(0.0);
  for (int i = 0; i < MAX_WAVES; i++) {
    if (i >= uVertWaves) break;
    vec4 a = uWaveA[i];
    vec4 b = uWaveB[i];
    float lambda = 6.2831853 / a.z;
    float fade = 1.0 - smoothstep(lambda * 0.16, lambda * 0.38, spacing);
    float f = a.z * dot(a.xy, xz) + b.z;
    float amp = a.w * fade;
    disp.y += amp * sin(f);
    disp.xz += a.xy * (b.x * amp * cos(f));
  }
  disp *= shoreAtt;
  float fzV = freezeK(xz); // T4 hook (T4-N09): a deep-frozen sea is still and lifted to the ice top
  disp *= 1.0 - fzV;
  disp.y -= dip * (1.0 - fzV);
  disp.y += max(uIce.y, fzV * ${FREEZE_TOP.toFixed(2)});
  wp.xyz += disp;
  vHeight = disp.y * uAmpNorm;
  vWorld = wp.xyz;
  // W04: with the horizon ring the ocean squashes like the terrain (src/terrain/horizon.ts): it reaches past the far
  // plane and stays in front of the ring's seas (same monotonic pull, the surface is nearer than the ring's sea level)
  vec4 mv = viewMatrix * wp;
  if (uHHaze.w > 0.5) mv = farSquash(mv);
  gl_Position = projectionMatrix * mv;
}
`;

const FRAG = /* glsl */ `
#define MAX_WAVES ${MAX_WAVES}
${GLSL_ENV_PARS}
${GLSL_SEABED}
${GLSL_BIOLUM}
uniform vec4 uWaveA[MAX_WAVES];
uniform vec4 uWaveB[MAX_WAVES];
uniform int uFragWaves;
uniform sampler2D uDetail;
uniform vec4 uScroll;     // detail map offsets (xy, zw)
uniform vec4 uScroll2;    // foam offset xy, foam phase, detail sample count
uniform vec3 uWaterDeep;
uniform vec3 uWaterMid;
uniform vec3 uWaterShallow;
uniform vec4 uDepthParams; // shallowDepth, deepDepth, clearDepth, foamWidth
uniform vec4 uOcean;       // hazeDist, fadeStart, fadeEnd, glitter
uniform vec2 uOrgMod;      // floating origin mod 1024 (texture continuity)
uniform vec4 uHot[4];      // O01 · E07 lava hot spots: x, z (local), radius, intensity
uniform vec4 uMawHole;     // T4 hook (T4-N02): x, z (local), radius, on: the Maw's funnel mesh draws the water there
uniform vec3 uWaterGlow;   // O01 · liquid light: camera biome's shallow colour × water.glow (linear; × night here)
uniform vec4 uUnder;       // T7-N04 · x = the camera is under the water (the surface seen from below), yzw = water tint
uniform vec3 uUnderSky;    // T7-N04 · Snell's window colour
${GLSL_GLOW_RIPPLES}
${HAZE_AMOUNT_PARS}
${GLSL_SEA_ICE}
${RIFT_GLSL}
${FREEZE_GLSL}
varying vec3 vWorld;
varying float vHeight;

void main() {
  vec2 xz = vWorld.xz;
  // Derivatives first (uniform control flow), explicit-gradient texture fetches after the discard.
  vec2 xzT = xz + uOrgMod;
  vec2 dX = dFdx(xz);
  vec2 dY = dFdy(xz);
  float fp = length(abs(dX) + abs(dY)); // pixel footprint in metres
  float sb = seabedDepth(xz);
  float depth = sb - dipAt(xz) + riseAt(xz, sb);
  if (depth < -0.3 || uBody.y < 0.004) discard; // under land (or a body fading in)
  if (uMawHole.w > 0.0 && dot(xz - uMawHole.xy, xz - uMawHole.xy) < uMawHole.z * uMawHole.z) discard; // T4 hook (T4-N02)
  if (riftHole(xz)) discard; // T4 hook (T4-N04): the sea pours into a rift's gap (its falls draw there)
  if (!gl_FrontFacing && uUnder.x < 0.5) discard; // T7-N04: double-sided only for the view from below
  // B08 · sea ice (frozen seas / lakes of a water.ice biome): x open water, y crack line, z polished patch
  vec3 si = vec3(1.0, 0.0, 0.0);
  float iceK = 0.0;
  float fzF = freezeK(xz); // T4 hook (T4-N09): deep-frozen disc = solid sea ice (no leads)
  if (uIce.x > 0.001 || fzF > 0.001) {
    si = seaIceAt(xz, fp);
    iceK = max(uIce.x * (1.0 - si.x), fzF);
  }
  vec3 toCam = cameraPosition - vWorld;
  float dist = length(toCam);
  vec3 V = toCam / dist;

  // Analytic wave slopes, faded once a wave gets smaller than a few pixels (no shimmer).
  vec2 g = vec2(0.0);
  for (int i = 0; i < MAX_WAVES; i++) {
    if (i >= uFragWaves) break;
    vec4 a = uWaveA[i];
    float lambda = 6.2831853 / a.z;
    float fade = 1.0 - smoothstep(lambda * 0.2, lambda * 0.55, fp);
    float f = a.z * dot(a.xy, xz) + uWaveB[i].z;
    g += a.xy * (a.z * a.w * cos(f) * fade);
  }
  // Groups of waves: slow amplitude modulation kills the regular "corduroy" look at grazing angles.
  float grp = textureGrad(uDetail, xzT * 0.0068359375 + uScroll.zw * 0.05, dX * 0.0068359375, dY * 0.0068359375).a;
  g *= clamp(depth / 4.0, 0.25, 1.0) * (0.45 + 1.1 * grp);

  // Ripple detail (tileable texture, two scales scrolling in different directions).
  vec4 t1 = textureGrad(uDetail, xzT * 0.0849609375 + uScroll.xy, dX * 0.0849609375, dY * 0.0849609375);
  vec2 rip = t1.xy * 2.0 - 1.0;
  if (uScroll2.w > 1.5) {
    vec2 r2 = textureGrad(uDetail, vec2(xzT.y, -xzT.x) * 0.03125 + uScroll.zw, vec2(dX.y, -dX.x) * 0.03125, vec2(dY.y, -dY.x) * 0.03125).xy * 2.0 - 1.0;
    rip = rip * 0.55 + r2 * 0.75;
  }
  float far = smoothstep(30.0, 900.0, dist);
  g += rip * mix(0.2, 0.09, far);
  vec3 N = normalize(vec3(-g.x, 1.0, -g.y));

  // Large-scale blotches break up tiling when seen from far / high.
  float blotch = textureGrad(uDetail, xzT * 0.001953125 + uScroll2.xy * 0.1, dX * 0.001953125, dY * 0.001953125).a;

  vec3 L = uSunDir;
  vec3 R = reflect(-V, N);
  vec3 Rs = normalize(vec3(R.x, abs(R.y) + 0.2, R.z));
  vec3 refl = skyColor(Rs);
  refl = skyExtras(Rs, refl, 0.004); // W07: the retro sun / planet / aurora mirrored in the water
  refl = mix(refl, mix(uCloudLit, uCloudShade, 0.55), smoothstep(0.3, 1.0, uCover) * 0.85);
  refl += uFlashTint * uLightning * 1.4;
  float NdV = clamp(dot(N, V), 0.0, 1.0);
  float fres = 0.02 + 0.98 * pow(1.0 - NdV, 5.0);

  // Body colour by depth.
  float sh = 1.0 - smoothstep(0.0, uDepthParams.x, depth);
  float dp = smoothstep(uDepthParams.x, uDepthParams.y, depth);
  vec3 body = mix(uWaterMid, uWaterDeep, dp);
  body = mix(body, uWaterShallow, sh);
  body *= 0.9 + 0.2 * blotch;
  vec3 irr = uAmbient + uSunLight * (0.2 + 0.8 * max(L.y, 0.0)) * 0.55;
  vec3 col = body * irr * 0.42;
  // Light scattering through wave crests (looking toward the sun).
  float sss = clamp(vHeight * 1.4 + 0.15, 0.0, 1.0) * pow(clamp(dot(-V, L) * 0.5 + 0.5, 0.0, 1.0), 3.0);
  col += uWaterShallow * uSunLight * sss * 0.05;

  col = mix(col, refl, min(fres, 0.62) * 0.85);

  // Sun (or moon) glitter: sharp up close, a broad sheen far away / from altitude.
  vec3 Hh = normalize(L + V);
  float NdH = max(dot(N, Hh), 0.0);
  float rough = clamp(fp * 0.06, 0.0, 1.0);
  float shin = mix(1600.0, 140.0, sqrt(rough));
  float spec = pow(NdH, shin) * (shin + 8.0) * 0.0398;
  float sunUp = smoothstep(-0.02, 0.06, L.y);
  col += uSunLight * spec * (0.06 + 0.94 * fres) * uOcean.w * sunUp * 1.6;

  // Shoreline foam: band at the waterline that laps with the waves + swash lines rolling in.
  vec4 fz = textureGrad(uDetail, xzT * 0.0400390625 + uScroll2.xy, dX * 0.0400390625, dY * 0.0400390625);
  float fn = fz.b;
  float dEff = depth - vHeight * 0.35;
  float band = 1.0 - smoothstep(0.0, uDepthParams.w, dEff);
  // Swash lines roll toward the beach (phase grows → constant-phase depth shrinks).
  float swash = sin(dEff * 13.0 + uScroll2.z + fn * 2.2) * 0.5 + 0.5;
  float lines = smoothstep(0.86, 0.985, swash) * smoothstep(0.02, 0.15, depth) * (1.0 - smoothstep(0.35, 0.8, depth));
  float foam = band * smoothstep(0.12, 0.45, fn + band * 0.45) + lines * smoothstep(0.3, 0.6, fn) * 0.9;
  float caps = smoothstep(0.62, 0.95, vHeight) * smoothstep(0.62, 0.82, fn) * 0.5;
  caps = max(caps, smoothstep(0.45, 0.85, vHeight) * smoothstep(0.55, 0.75, fn) * smoothstep(8.0, 15.0, length(uWind)) * 0.8);
  foam = max(foam, caps * (1.0 - far));
  foam = clamp(foam, 0.0, 1.0) * step(0.0, depth + 0.3);
  vec3 foamCol = (uAmbient * 0.9 + uSunLight * max(L.y, 0.15)) * 0.3183 * 0.92;
  col = mix(col, foamCol, foam * 0.92);
  // O01 · E07: lava hot spots glow through boiling, steaming water
  float hot = 0.0;
  for (int i = 0; i < 4; i++) {
    vec4 q = uHot[i];
    if (q.w <= 0.0) continue;
    float r = length(xz - q.xy) / max(q.z, 1.0);
    hot = max(hot, q.w * (1.0 - smoothstep(0.35, 1.0, r)));
  }
  if (hot > 0.0) {
    float boil = smoothstep(0.35, 0.8, fn + 0.25 * sin(uScroll2.z * 3.0 + fn * 9.0));
    col = mix(col, vec3(2.6, 0.75, 0.16) * (0.55 + 0.45 * boil), hot * 0.85);
    col = mix(col, foamCol * 1.2, hot * boil * 0.35);
  }
  // O01 · liquid light (BiomeDef.water.glow, ASK-T4 B26): at night a lake (uBody.x = 0) glows all over, brightest in
  // its shallows; a sea only along its shallow shores; foam and swash lines flare
  float glowL = 0.0;
  if (uWaterGlow.r + uWaterGlow.g + uWaterGlow.b > 0.0005) {
    float gk = uBody.x > 0.5 ? (0.06 + 0.9 * sh) * (1.0 - 0.45 * dp) : (0.5 + 0.7 * sh) * (1.0 - 0.3 * dp);
    gk *= 0.72 + 0.4 * blotch + 0.11 * (rip.x + rip.y);
    gk += foam * 0.9 + 2.2 * glowRipples(xz);
    vec3 gcol = uWaterGlow * gk * smoothstep(0.15, 0.75, uNight);
    col += gcol;
    glowL = dot(gcol, vec3(0.3, 0.55, 0.15));
  }

  // B08 · the ice sheet: matte white-blue snow ice, wind-polished blue patches with a sheen and sun glints, crevasse-
  // blue crack lines (a fresh quake's glow cold-blue for a moment), black leads of open water between the floes
  if (iceK > 0.001) {
    vec3 Ni = normalize(vec3(rip.x * 0.035, 1.0, rip.y * 0.035));
    float ndl = max(dot(Ni, L), 0.0);
    vec3 alb = mix(vec3(0.86, 0.92, 0.97), vec3(0.62, 0.8, 0.91), si.z * 0.7);
    alb = mix(alb, vec3(0.96, 0.975, 1.0), smoothstep(0.5, 0.8, blotch) * 0.65 * (1.0 - si.z));
    alb = mix(alb, vec3(0.22, 0.45, 0.65), si.y * 0.85);
    vec3 ic = alb * (uAmbient * 0.95 + uSunLight * ndl) * 0.3183;
    float fri = 0.02 + 0.98 * pow(1.0 - clamp(dot(Ni, V), 0.0, 1.0), 5.0);
    ic = mix(ic, refl, min(0.5, fri * (0.2 + 0.5 * si.z)));
    float NdHi = max(dot(Ni, normalize(L + V)), 0.0);
    ic += uSunLight * pow(NdHi, 500.0) * 0.8 * si.z * sunUp;
    ic += vec3(0.35, 0.75, 1.0) * si.y * uIce.z;
    ic = mix(ic, ic * vec3(0.62, 0.68, 0.74), fzF * (1.0 - fzF) * 3.2); // T4 hook (T4-N09): grey slush at the front
    col = mix(col, ic, iceK);
    foam *= 1.0 - iceK;
  }
  // Transparent shallows (see the sand), opaque further out and at grazing angles.
  float alpha = smoothstep(0.0, uDepthParams.z, depth);
  alpha = max(alpha, iceK);
  alpha = max(alpha, min(1.0, fres * 1.4));
  alpha = max(alpha, foam);
  alpha = max(alpha, min(0.85, glowL * 0.8) * smoothstep(0.0, 0.3, depth)); // glowing shallows stay visible

  // Haze to the horizon colour (seamless with the sky at the horizon).
  float haze = 1.0 - exp(-dist / uOcean.x);
  float edgeA = 1.0;
  if (uHHaze.w > 0.5) {
    // W04: converge on the terrain's aerial perspective toward the far end, then fade out by alpha over the horizon
    // ring's seas (same squash, same haze): no pale band where the grid / the land mask ends
    haze = mix(haze, max(haze, hazeAmount(dist, cameraPosition.y, vWorld.y, uFogFar)), smoothstep(uOcean.y * 0.5, uOcean.y, dist));
    edgeA = 1.0 - smoothstep(uOcean.y, uOcean.z, dist);
    if (uMaskValid > 0.5 && uBody.x > 0.5) {
      vec2 mq = (xz - uMaskBounds.xy) * uMaskBounds.zw;
      vec2 me = min(mq, 1.0 - mq);
      edgeA *= smoothstep(0.0, 0.07, min(me.x, me.y));
    }
  } else {
    haze = max(haze, smoothstep(uOcean.y, uOcean.z, dist));
  }
  col = envHaze(col, -V, haze);
  // F18 · bioluminescence: wakes, splashes, rings, rain sparkle, the leviathan (glow carries through the haze at 50 %)
  if (uBiolum > 0.001) {
    vec3 bio = bioEmission(xz, foam, caps, depth) * step(0.0, depth + 0.3);
    col += bio * (1.0 - 0.5 * haze);
    alpha = max(alpha, min(0.9, dot(bio, vec3(0.3, 0.55, 0.15)) * 1.5) * smoothstep(0.0, 0.3, depth));
  }
  alpha = mix(alpha, 1.0, haze);
  alpha *= edgeA;
  // No water at all over land that sits at / just above the water level (no fresnel or haze veil on flat ground).
  alpha *= smoothstep(-0.25, 0.03, depth);
  alpha *= uBody.y;

  gl_FragColor = vec4(col, alpha);
  // T7-N04 · from below: Snell's window (a bright disc of sky straight up, rippled by the waves), total internal
  // reflection outside it (the deep tint), sun glitter, the water's own haze toward the horizon
  if (uUnder.x > 0.5) {
    float cw = abs(V.y) + (g.x * V.x + g.y * V.z) * 0.45;
    float win = smoothstep(0.6, 0.7, cw);
    vec3 c2 = mix(uUnder.yzw * 1.6, uUnderSky, win);
    c2 += uUnderSky * pow(clamp(cw, 0.0, 1.0), 48.0) * 0.8;
    c2 = mix(c2, uUnder.yzw, 1.0 - exp(-dist * 0.012));
    gl_FragColor = vec4(c2, 1.0);
  }
  ${GLSL_OUTPUT}
}
`;

/** Progressive bake of water depth (waterLevel - ground height) into a small R8 texture (LOCAL coordinates). */
class SeabedField {
  readonly texture: THREE.DataTexture;
  readonly bounds = new THREE.Vector4(0, 0, 1, 1);
  valid = false;
  /** Centre and extent (local) of the baked region. */
  cx = 0;
  cz = 0;
  extent = 0;
  private data: Uint8Array;
  private w: number;
  private h: number;
  private minX = 0;
  private minZ = 0;
  private sx = 1;
  private sz = 1;
  private next = 0;
  private flat = 0;
  private hasDeep = false;
  private hasLand = false;
  private sampler: ((x: number, z: number) => number) | null = null;
  private fallback: ((x: number, z: number) => number) | null = null;
  /** O01: still level of the body this field was baked for, and its membership test (null = every point). */
  level = 0;
  bodyId = 'sea';
  private filter: ((x: number, z: number) => boolean) | null = null;

  constructor(w: number, h: number) {
    this.w = w;
    this.h = h;
    this.data = new Uint8Array(w * h);
    this.texture = new THREE.DataTexture(this.data, w, h, THREE.RedFormat, THREE.UnsignedByteType);
    this.texture.magFilter = THREE.LinearFilter;
    this.texture.minFilter = THREE.LinearFilter;
    this.texture.generateMipmaps = false;
    this.texture.colorSpace = THREE.NoColorSpace;
    this.texture.wrapS = this.texture.wrapT = THREE.ClampToEdgeWrapping;
    this.texture.name = 'env.seabed';
  }

  get busy(): boolean {
    return this.sampler !== null;
  }

  begin(sampler: (x: number, z: number) => number, fallback: ((x: number, z: number) => number) | null, cx: number, cz: number, extent: number, level = 0, filter: ((x: number, z: number) => boolean) | null = null, bodyId = 'sea'): void {
    this.sampler = sampler;
    this.fallback = fallback;
    this.level = level;
    this.filter = filter;
    this.bodyId = bodyId;
    this.cx = cx;
    this.cz = cz;
    this.extent = extent;
    this.minX = cx - extent / 2;
    this.minZ = cz - extent / 2;
    this.sx = extent / this.w;
    this.sz = extent / this.h;
    this.next = 0;
    this.flat = 0;
    this.hasDeep = false;
    this.hasLand = false;
  }

  /** Floating origin moved the world by -(dx, dz). */
  shift(dx: number, dz: number): void {
    this.cx -= dx;
    this.cz -= dz;
    this.minX -= dx;
    this.minZ -= dz;
    this.bounds.x -= dx;
    this.bounds.y -= dz;
  }

  /** O01: baked water depth at a LOCAL point (nearest texel), NaN outside the field / before it is valid. */
  depthAt(x: number, z: number): number {
    if (!this.valid) return NaN;
    const u = (x - this.minX) / this.sx;
    const v = (z - this.minZ) / this.sz;
    if (u < 0 || v < 0 || u >= this.w || v >= this.h) return NaN;
    return (this.data[(v | 0) * this.w + (u | 0)] / 255) * (DEPTH_MAX - DEPTH_MIN) + DEPTH_MIN;
  }

  /** Bake for up to `budgetMs`; returns true when finished this call. */
  step(budgetMs: number): boolean {
    const fn = this.sampler;
    if (!fn) return false;
    const t0 = performance.now();
    const wl = this.level;
    const filter = this.filter;
    const total = this.w * this.h;
    const range = DEPTH_MAX - DEPTH_MIN;
    while (this.next < total) {
      const end = Math.min(total, this.next + 128);
      for (let i = this.next; i < end; i++) {
        const ix = i % this.w;
        const iz = (i / this.w) | 0;
        const x = this.minX + (ix + 0.5) * this.sx;
        const z = this.minZ + (iz + 0.5) * this.sz;
        // O01: points of another body (a valley below a mountain lake, a river bed under sea level) are land here
        if (filter && !filter(x, z)) {
          this.hasLand = true;
          this.data[i] = 0;
          continue;
        }
        let gh = fn(x, z);
        if (!Number.isFinite(gh)) gh = wl - DEPTH_MAX;
        let d = wl - gh;
        if (Math.abs(d) < 1e-4) {
          // Exactly at the water level = "no data" (stub terrain): use the analytic coast estimate there.
          this.flat++;
          d = this.fallback ? this.fallback(x, z) : d;
        }
        if (d > 0.5) this.hasDeep = true;
        if (d < -0.3) this.hasLand = true;
        this.data[i] = Math.round(Math.min(1, Math.max(0, (d - DEPTH_MIN) / range)) * 255);
      }
      this.next = end;
      if (performance.now() - t0 > budgetMs) return false;
    }
    this.sampler = null;
    // A world that returns exactly the water level over big areas has no seabed model → analytic fallback.
    // All-land or all-sea fields are valid too (inland / far offshore).
    this.valid = this.flat < total || this.fallback !== null;
    if (this.valid) {
      this.bounds.set(this.minX, this.minZ, 1 / (this.sx * this.w), 1 / (this.sz * this.h));
      this.texture.needsUpdate = true;
    }
    return true;
  }

  dispose(): void {
    this.texture.dispose();
  }
}

/** O01: the body the grid shows (level + near-field membership test + far field on/off). */
export interface OceanBody {
  id: string;
  level: number;
  /** LOCAL membership test for the near-field bake (null = every point under the level) */
  filter: ((x: number, z: number) => boolean) | null;
  /** seas: the far land mask continues the water to the horizon; lakes: nothing beyond the near field */
  far: boolean;
  /** wave amplitude multiplier (lakes are calmer) */
  waves: number;
}

export class Ocean {
  readonly mesh: THREE.Mesh;
  readonly material: THREE.ShaderMaterial;
  /** O01: level-0 seas drawn by their far mask only while a lake is the active body (shares geometry + uniforms). */
  readonly farMesh: THREE.Mesh;
  private farMaterial: THREE.ShaderMaterial;
  /** O01: active body (what the grid shows now) and the one being baked. */
  level = 0;
  bodyId = 'sea';
  /** id '' until the env picks a body (the first pick installs the sea's membership test without a fade) */
  private body: OceanBody = { id: '', level: 0, filter: null, far: true, waves: 1 };
  private pending: OceanBody | null = null;
  private fade = 1;
  private lastTime = -1;
  /** remaining seconds per hot spot */
  private hotLife = [0, 0, 0, 0];
  private hotMax = [1, 1, 1, 1];
  private nextHot = 0;
  /** E09 sea rises (LOCAL x, z, radius, height): shown on seas only (a lake body gets `noRise`) */
  private rise = [new THREE.Vector4(), new THREE.Vector4()];
  private noRise = [new THREE.Vector4(), new THREE.Vector4()];
  /** called when a new body has been applied (grid at its level, mask baked) */
  onBodyApplied: ((id: string) => void) | null = null;
  private geometry: THREE.BufferGeometry;
  private detailTex: THREE.DataTexture;
  private seabed: SeabedField;
  private baking: SeabedField | null = null;
  private sampler: ((x: number, z: number) => number) | null = null;
  private mask = new LandMask(4);
  private maskBaking: LandMask | null = null;
  private maskSampler: ((x: number, z: number) => number) | null = null;
  private detail = -1;
  private radius = 0;
  private gridS0 = 1;
  /** W03/B01: the camera biome's wave multiplier (Environment.applyBiome; lakes 0.7, storms push it back to 1). */
  biomeWaves = 1;
  /** B10: × the clear depth (murky swamp water turns opaque at 0.35 m), set by Environment from the camera biomes. */
  biomeClear = 1;
  private vertWaves = 4;
  private fragWaves = 6;
  private omegas: number[] = [];
  private amps: number[] = [];
  private chops: number[] = [];
  private ampScale = -1;

  constructor(anisotropy: number) {
    this.detailTex = makeWaterTexture(256);
    this.detailTex.anisotropy = anisotropy;
    this.seabed = new SeabedField(1, 1);
    const waveA: THREE.Vector4[] = [];
    const waveB: THREE.Vector4[] = [];
    for (let i = 0; i < MAX_WAVES; i++) {
      waveA.push(new THREE.Vector4());
      waveB.push(new THREE.Vector4());
    }
    this.material = new THREE.ShaderMaterial({
      name: 'env.ocean',
      uniforms: {
        ...envUniforms(),
        uWaveA: { value: waveA },
        uWaveB: { value: waveB },
        uVertWaves: { value: 4 },
        uFragWaves: { value: 6 },
        uGrid: { value: new THREE.Vector2(1, 0.05) },
        uAmpNorm: { value: 1 },
        uSeabed: { value: this.seabed.texture },
        uSeabedBounds: { value: this.seabed.bounds },
        uShore: { value: new THREE.Vector4(-3800, 350, 0.03, 0) },
        uDetail: { value: this.detailTex },
        uScroll: { value: new THREE.Vector4() },
        uScroll2: { value: new THREE.Vector4(0, 0, 0, 2) },
        uWaterDeep: { value: new THREE.Color() },
        uWaterMid: { value: new THREE.Color() },
        uWaterShallow: { value: new THREE.Color() },
        uDepthParams: { value: new THREE.Vector4(2.5, 14, 1.4, 0.55) },
        uOcean: { value: new THREE.Vector4(650, 1000, 1400, 1) },
        uOrgMod: { value: new THREE.Vector2() },
        uLandMask: { value: null as THREE.Texture | null },
        uMaskBounds: { value: new THREE.Vector4(0, 0, 1, 1) },
        uMaskValid: { value: 0 },
        uBody: { value: new THREE.Vector4(1, 1, 0, 0) },
        uDip: { value: [new THREE.Vector4(), new THREE.Vector4()] },
        uRise: { value: this.noRise },
        uHot: { value: [new THREE.Vector4(), new THREE.Vector4(), new THREE.Vector4(), new THREE.Vector4()] },
        uWaterGlow: { value: new THREE.Color(0, 0, 0) },
        uMawHole: { value: OCEAN_HOLE }, // T4 hook (T4-N02): the Maw's funnel (shared by the far material)
        uUnder: { value: new THREE.Vector4(0, 0, 0, 0) }, // T7-N04 (shared with the far material)
        uUnderSky: { value: new THREE.Color(0.7, 0.9, 1) },
        uGlowRip: WATER_RIPPLES,
        ...SEA_ICE_UNIFORMS, // B08 (shared objects: the far material spreads the same ones)
        ...RIFT_UNIFORMS, // T4 hook (T4-N04)
        ...FREEZE_UNIFORMS, // T4 hook (T4-N09)
        ...BIOLUM_UNIFORMS, // F18
        uRain: GLOBAL_UNIFORMS.uRain,
        // W04: shared horizon uniforms (squash + aerial perspective, written by the terrain every frame)
        uTSquash: HORIZON_UNIFORMS.uTSquash,
        uTHaze: HORIZON_UNIFORMS.uTHaze,
        uHHaze: HORIZON_UNIFORMS.uHHaze,
      },
      vertexShader: VERT,
      fragmentShader: FRAG,
      transparent: true,
      depthWrite: true,
      fog: false,
      side: THREE.DoubleSide, // T7-N04: back faces are discarded unless the camera is under the water
    });
    this.geometry = new THREE.BufferGeometry();
    this.mesh = new THREE.Mesh(this.geometry, this.material);
    this.mesh.name = 'env.ocean';
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = -10; // first among transparents (particles over the sea draw after it)
    this.mesh.matrixAutoUpdate = false;
    this.mesh.userData.noOriginShift = true; // follows the camera every frame
    // O01: the far seas while a lake is active — same program (identical source), shared uniform objects except
    // its own near-field switch (off), body flags and dips (none)
    const u = this.material.uniforms;
    this.farMaterial = new THREE.ShaderMaterial({
      name: 'env.ocean',
      uniforms: {
        ...u,
        uShore: { value: new THREE.Vector4(-3800, 350, 0.03, 0) },
        uBody: { value: new THREE.Vector4(1, 1, 0, 0) },
        uDip: { value: [new THREE.Vector4(), new THREE.Vector4()] },
        uRise: { value: this.rise }, // the far seas always rise (they are seas)
        uHot: { value: [new THREE.Vector4(), new THREE.Vector4(), new THREE.Vector4(), new THREE.Vector4()] },
      },
      vertexShader: VERT,
      fragmentShader: FRAG,
      transparent: true,
      depthWrite: true,
      fog: false,
      side: THREE.DoubleSide, // T7-N04: back faces are discarded unless the camera is under the water
    });
    this.farMesh = new THREE.Mesh(this.geometry, this.farMaterial);
    this.farMesh.name = 'env.ocean.far';
    this.farMesh.frustumCulled = false;
    this.farMesh.renderOrder = -11;
    this.farMesh.matrixAutoUpdate = false;
    this.farMesh.userData.noOriginShift = true;
    this.farMesh.visible = false;
  }

  // ─────────────────────────────── O01 · active body, waves on the CPU, dips, hot spots ───────────────────────────────

  /**
   * Show another body ('sea' at 0 m, 'lake.<key>' at its level). The grid keeps the current body until the new
   * near-field depth + membership is baked (time-budgeted), then switches level and fades in (0.5 s): no hitch,
   * never water over a valley below a mountain lake.
   */
  setBody(b: OceanBody): void {
    const cur = this.pending ?? this.body;
    if (b.id === cur.id && Math.abs(b.level - cur.level) < 0.01) return;
    if (b.id === this.body.id && Math.abs(b.level - this.body.level) < 0.01) {
      // back to the shown body before its replacement finished: drop the pending bake
      this.pending = null;
      this.baking?.dispose();
      this.baking = null;
      return;
    }
    this.pending = { ...b };
    this.baking?.dispose();
    this.baking = null; // the next update starts a bake for the pending body
  }

  get activeBody(): Readonly<OceanBody> {
    return this.body;
  }

  /** T7-N04 · the surface seen from below (Snell's window) on / off, the water tint (linear). Uniforms only. */
  setUnder(on: boolean, tint: THREE.Color): void {
    const u = this.material.uniforms.uUnder.value as THREE.Vector4;
    u.set(on ? 1 : 0, tint.r, tint.g, tint.b);
    if (on) (this.material.uniforms.uUnderSky.value as THREE.Color).copy(tint).multiplyScalar(1.5).addScalar(0.45);
  }

  /** Gerstner displacement at a LOCAL point (m): the vertex shader's sum (true surface, shore attenuation, dips). */
  waveHeightAt(x: number, z: number): number {
    const u = this.material.uniforms;
    const A = u.uWaveA.value as THREE.Vector4[];
    const B = u.uWaveB.value as THREE.Vector4[];
    const n = this.vertWaves;
    // the grid point that lands on (x, z): undo the horizontal Gerstner displacement (2 fixed-point steps)
    let px = x;
    let pz = z;
    for (let it = 0; it < 2; it++) {
      let dx = 0;
      let dz = 0;
      for (let i = 0; i < n; i++) {
        const a = A[i];
        const c = Math.cos(a.z * (a.x * px + a.y * pz) + B[i].z) * B[i].x * a.w;
        dx += a.x * c;
        dz += a.y * c;
      }
      px = x - dx;
      pz = z - dz;
    }
    let y = 0;
    for (let i = 0; i < n; i++) {
      const a = A[i];
      y += a.w * Math.sin(a.z * (a.x * px + a.y * pz) + B[i].z);
    }
    let depth = this.seabed.depthAt(x, z);
    const dip = this.dipAt(x, z) - this.riseAt(x, z, depth);
    if (depth !== depth) depth = 8;
    const att = Math.min(1, Math.max(0.18, (depth - dip) / 4));
    return y * att - dip;
  }

  /** B08: baked water depth under the shown body's level at a LOCAL point (m; NaN outside the near field). */
  bakedDepthAt(x: number, z: number): number {
    return this.seabed.depthAt(x, z);
  }

  /** Total E04 drawdown at a LOCAL point (m ≥ 0). */
  dipAt(x: number, z: number): number {
    const D = this.material.uniforms.uDip.value as THREE.Vector4[];
    let s = 0;
    for (let i = 0; i < 2; i++) {
      const q = D[i];
      if (q.w <= 0) continue;
      const ex = x - q.x;
      const ez = z - q.y;
      const w = Math.min(1, Math.max(0, 1 - (ex * ex + ez * ez) / (q.z * q.z)));
      s += q.w * w * w;
    }
    return s;
  }

  /**
   * E09: how far the sea rises at a LOCAL point (m ≥ 0), capped like the shader near land; `seabed` = baked depth
   * (NaN = unknown → uncapped). 0 while a lake is the shown body.
   */
  riseAt(x: number, z: number, seabed = this.seabed.depthAt(x, z)): number {
    if (!this.body.far) return 0;
    const R = this.rise;
    let s = 0;
    for (let i = 0; i < 2; i++) {
      const q = R[i];
      if (q.w <= 0) continue;
      const ex = x - q.x;
      const ez = z - q.y;
      const w = Math.min(1, Math.max(0, 1 - (ex * ex + ez * ez) / (q.z * q.z)));
      s += q.w * w * (3 - 2 * w) * w;
    }
    if (s <= 0) return 0;
    return seabed === seabed ? Math.min(s, -DEPTH_MIN - 0.5 + Math.max(0, seabed - DEPTH_MIN) * 10) : s;
  }

  /** E09: set a sea-rise disc (LOCAL; height ≤ 0 or radius ≤ 0 clears the slot). Returns the slot used. */
  setRise(x: number, z: number, radius: number, height: number, slot?: number): number {
    const R = this.rise;
    let k = slot ?? -1;
    if (k < 0 || k > 1) {
      // nearest live rise within 2 radii (same event moving), else a free slot, else the lower one
      const d0 = R[0].w > 0 ? (R[0].x - x) ** 2 + (R[0].y - z) ** 2 : Infinity;
      const d1 = R[1].w > 0 ? (R[1].x - x) ** 2 + (R[1].y - z) ** 2 : Infinity;
      if (Math.min(d0, d1) <= radius * radius * 4) k = d0 <= d1 ? 0 : 1;
      else if (R[0].w <= 0) k = 0;
      else if (R[1].w <= 0) k = 1;
      else k = R[0].w < R[1].w ? 0 : 1;
    }
    if (!(radius > 0) || !(height > 0)) R[k].set(0, 0, 1, 0);
    else R[k].set(x, z, radius, Math.min(height, 30));
    return k;
  }

  /** E04: set a drawdown disc (LOCAL). Returns the slot used. */
  setDip(x: number, z: number, radius: number, depth: number, slot?: number): number {
    const D = this.material.uniforms.uDip.value as THREE.Vector4[];
    let k = slot ?? -1;
    if (k < 0 || k > 1) {
      // nearest existing dip (same event moving) or a free slot, else the shallower one
      k = 0;
      let best = Infinity;
      for (let i = 0; i < 2; i++) {
        const q = D[i];
        const d = q.w <= 0 ? 1e12 : (q.x - x) ** 2 + (q.y - z) ** 2;
        const score = q.w <= 0 ? 1e11 : d;
        if (score < best) {
          best = score;
          k = i;
        }
      }
      if (best > radius * radius * 4 && D[0].w > 0 && D[1].w > 0) k = D[0].w < D[1].w ? 0 : 1;
    }
    if (radius <= 0 || depth <= 0) D[k].set(0, 0, 1, 0);
    else D[k].set(x, z, radius, Math.min(depth, 60));
    return k;
  }

  /** E07: glowing, steaming disc (LOCAL) for `seconds`. */
  addHot(x: number, z: number, r: number, seconds: number): void {
    const H = this.material.uniforms.uHot.value as THREE.Vector4[];
    let k = H.findIndex((q, i) => q.w <= 0 && this.hotLife[i] <= 0);
    if (k < 0) k = this.nextHot = (this.nextHot + 1) % 4;
    H[k].set(x, z, Math.max(2, r), 0.01);
    this.hotLife[k] = Math.max(1, seconds);
    this.hotMax[k] = this.hotLife[k];
  }

  /** Live hot spots (LOCAL x, z, radius) for the steam emitter. */
  hotSpots(out: THREE.Vector4[]): number {
    const H = this.material.uniforms.uHot.value as THREE.Vector4[];
    let n = 0;
    for (const q of H) if (q.w > 0.05 && n < out.length) out[n++].copy(q);
    return n;
  }

  private stepHot(dt: number): void {
    const H = this.material.uniforms.uHot.value as THREE.Vector4[];
    for (let i = 0; i < 4; i++) {
      if (this.hotLife[i] <= 0) {
        H[i].w = 0;
        continue;
      }
      this.hotLife[i] -= dt;
      const age = this.hotMax[i] - this.hotLife[i];
      H[i].w = Math.min(1, age / 1.5, Math.max(0, this.hotLife[i]) / 3);
    }
  }

  /** The detail texture doubles as the sky's cloud noise. */
  get noiseTexture(): THREE.Texture {
    return this.detailTex;
  }

  /** 0 = low, 1 = medium, 2 = high. Rebuilds the grid (polar rings, geometric growth → huge radius, few verts). */
  setDetail(level: number, radius: number): void {
    level = Math.max(0, Math.min(2, Math.round(level)));
    radius = Math.max(600, radius);
    if (level === this.detail && Math.abs(radius - this.radius) < this.radius * 0.05) return;
    this.detail = level;
    this.radius = radius;
    const segs = [56, 96, 144][level];
    const s0 = [2.6, 1.5, 0.95][level];
    const growth = [1.13, 1.075, 1.055][level];
    this.gridS0 = s0;
    this.vertWaves = [3, 4, 5][level];
    this.fragWaves = [4, 6, 7][level];
    const u = this.material.uniforms;
    u.uGrid.value.set(s0, growth - 1);
    u.uVertWaves.value = this.vertWaves;
    u.uFragWaves.value = this.fragWaves;
    u.uScroll2.value.w = level === 0 ? 1 : 2;

    const radii = [0];
    let r = 0;
    let s = s0;
    while (r < radius) {
      r = Math.min(radius, r + s);
      radii.push(r);
      s = Math.min(s * growth, 600);
    }
    const rings = radii.length - 1;
    const pos = new Float32Array((1 + rings * segs) * 3);
    let p = 3; // vertex 0 = centre
    for (let i = 1; i <= rings; i++) {
      const rr = radii[i];
      const off = (i % 2) * 0.5; // stagger rings → nicer triangles
      for (let j = 0; j < segs; j++) {
        const a = ((j + off) / segs) * Math.PI * 2;
        pos[p++] = Math.cos(a) * rr;
        pos[p++] = 0;
        pos[p++] = Math.sin(a) * rr;
      }
    }
    const idx: number[] = [];
    for (let j = 0; j < segs; j++) idx.push(0, 1 + ((j + 1) % segs), 1 + j);
    for (let i = 1; i < rings; i++) {
      const a0 = 1 + (i - 1) * segs;
      const b0 = 1 + i * segs;
      for (let j = 0; j < segs; j++) {
        const j1 = (j + 1) % segs;
        const a = a0 + j, b = a0 + j1, c = b0 + j, d = b0 + j1;
        if (i % 2 === 1) idx.push(a, b, d, a, d, c);
        else idx.push(a, b, c, b, d, c);
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setIndex(idx);
    geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), radius);
    this.geometry.dispose();
    this.geometry = geo;
    this.mesh.geometry = geo;
    this.farMesh.geometry = geo;
    this.initWaves();
  }

  get triangleCount(): number {
    return (this.geometry.index?.count ?? 0) / 3;
  }

  private initWaves(): void {
    const A = this.material.uniforms.uWaveA.value as THREE.Vector4[];
    const B = this.material.uniforms.uWaveB.value as THREE.Vector4[];
    this.omegas.length = 0;
    this.amps.length = 0;
    this.chops.length = 0;
    for (let i = 0; i < MAX_WAVES; i++) {
      const w = WAVES[i];
      if (!w) {
        A[i].set(0, 0, 1, 0);
        B[i].set(0, 0, 0, 0);
        this.omegas.push(0);
        this.amps.push(0);
        this.chops.push(0);
        continue;
      }
      const [deg, lambda, amp, chop] = w;
      const a = (deg * Math.PI) / 180;
      const k = (Math.PI * 2) / lambda;
      A[i].set(Math.sin(a), Math.cos(a), k, amp);
      this.omegas.push(Math.sqrt(9.81 * k));
      this.amps.push(amp);
      this.chops.push(chop);
    }
    this.ampScale = -1;
  }

  /** Amplitudes follow the wind (choppier sea in storms). */
  private scaleWaves(scale: number): void {
    if (Math.abs(scale - this.ampScale) < 0.01) return;
    this.ampScale = scale;
    const u = this.material.uniforms;
    const A = u.uWaveA.value as THREE.Vector4[];
    const B = u.uWaveB.value as THREE.Vector4[];
    let ampSum = 0;
    for (let i = 0; i < WAVES.length && i < MAX_WAVES; i++) {
      const amp = this.amps[i] * scale;
      A[i].w = amp;
      B[i].x = Math.min(this.chops[i], 0.9 / (A[i].z * amp * WAVES.length + 1e-6)); // crests never loop over
      if (i < this.vertWaves) ampSum += amp;
    }
    u.uAmpNorm.value = 1 / Math.max(0.05, ampSum * 0.75);
  }

  /** Ground-height sampler (LOCAL coords) used to bake the camera-following seabed depth field. */
  setSampler(sampler: ((x: number, z: number) => number) | null): void {
    this.sampler = sampler;
  }

  /** Metres-offshore sampler (LOCAL coords, 0 over land) for the far land mask — e.g. terrain.oceanDistance. */
  setMaskSampler(sampler: ((x: number, z: number) => number) | null): void {
    this.maskSampler = sampler;
  }

  /**
   * Bake the far land mask around the camera NOW (synchronous, 128² samples ≈ 10–40 ms): first frame and after
   * teleports, so open water is never missing (terrain tiles have holes over deep water) nor drawn over land.
   */
  bakeMaskNow(camera: THREE.PerspectiveCamera): void {
    if (!this.maskSampler) return;
    const want = THREE.MathUtils.clamp(camera.far * 2.1, 6000, 30000);
    const res = 128;
    const texel = want / res;
    const m = new LandMask(res);
    m.begin(this.maskSampler, Math.round(camera.position.x / texel) * texel, Math.round(camera.position.z / texel) * texel, want);
    m.step_(Infinity);
    this.maskBaking?.dispose();
    this.maskBaking = null;
    this.mask.dispose();
    this.mask = m;
    const u = this.material.uniforms;
    u.uLandMask.value = m.texture;
    u.uMaskBounds.value = m.bounds;
    u.uMaskValid.value = 1;
  }

  get seabedState(): 'baking' | 'baked' | 'analytic' {
    return this.baking ? 'baking' : this.seabed.valid ? 'baked' : 'analytic';
  }

  /** Floating origin moved the world by -(dx, dz): keep the baked fields aligned. */
  shift(dx: number, dz: number): void {
    this.seabed.shift(dx, dz);
    this.baking?.shift(dx, dz);
    this.mask.shift(dx, dz);
    this.maskBaking?.shift(dx, dz);
    const u = this.material.uniforms;
    for (const q of u.uDip.value as THREE.Vector4[]) {
      q.x -= dx;
      q.y -= dz;
    }
    for (const q of this.rise) {
      q.x -= dx;
      q.y -= dz;
    }
    for (const q of u.uHot.value as THREE.Vector4[]) {
      q.x -= dx;
      q.y -= dz;
    }
  }

  /**
   * @param origin floating-origin offset (absolute = local + origin)
   * @param windSpeed m/s (sea state), hazeScale multiplies the haze distance (weather fog)
   */
  update(camera: THREE.PerspectiveCamera, time: number, origin: THREE.Vector3, windSpeed: number, hazeScale: number): void {
    const cfg = CONFIG.env.ocean;
    const u = this.material.uniforms;
    u.uRise.value = this.body.far ? this.rise : this.noRise; // E09: seas rise, lakes don't
    const dt = this.lastTime < 0 ? 0 : Math.min(0.25, Math.max(0, time - this.lastTime));
    this.lastTime = time;
    // O01: the body being baked decides the extent; the grid stays on the shown body until the bake is done
    const target = this.pending ?? this.body;
    const camH = Math.max(0, camera.position.y - target.level);

    // Camera-following seabed field: re-bake around the camera when it drifts away (or climbs → bigger extent).
    if (this.sampler) {
      const want = Math.min(cfg.seabedExtentMax, Math.max(cfg.seabedExtent, camH * 6));
      const cur = this.baking ?? this.seabed;
      const drift = len2(camera.position.x - cur.cx, camera.position.z - cur.cz);
      const needs = this.pending !== null || cur.extent === 0 || drift > cur.extent * 0.22 || want > cur.extent * 1.35 || want < cur.extent * 0.6;
      if (needs && !this.baking) {
        // O01 quality: high bakes the full depth + body mask (256²), low / medium half (128²: half the bake time)
        const res = this.detail >= 2 ? cfg.seabedRes : Math.max(64, cfg.seabedRes >> 1);
        const texel = want / res;
        const cx = Math.round(camera.position.x / (texel * 8)) * texel * 8;
        const cz = Math.round(camera.position.z / (texel * 8)) * texel * 8;
        this.baking = new SeabedField(res, res);
        const coast = CONFIG.world.coast;
        const wx = coast.westX - origin.x, sz = coast.southZ - origin.z, slope = cfg.shoreSlope;
        const analytic = target.far
          ? (x: number, z: number) => {
              const w = wx - x, s = z - sz;
              return (w > 0 && s > 0 ? len2(w, s) : Math.max(w, s)) * slope;
            }
          : null;
        this.baking.begin(this.sampler, analytic, cx, cz, want, target.level, target.filter, target.id);
      }
      if (this.baking && this.baking.step(cfg.seabedBudgetMs)) {
        const done = this.baking;
        this.baking = null;
        this.seabed.dispose();
        this.seabed = done;
        u.uSeabed.value = done.texture;
        u.uSeabedBounds.value = done.bounds;
        // O01: a new body is shown from now on (its level + mask arrived together)
        const p = this.pending;
        if (p && p.id === done.bodyId) {
          this.pending = null;
          if (Math.abs(p.level - this.level) > 0.5) this.fade = 0; // a new level fades in (0.5 s)
          this.body = p;
          this.level = p.level;
          this.bodyId = p.id;
          this.onBodyApplied?.(p.id);
        }
      }
    }
    this.fade = Math.min(1, this.fade + dt / 0.5);
    this.stepHot(dt);
    // Far land mask (coarse, big): re-bake when the camera drifts or the view range changes a lot.
    if (this.maskSampler) {
      const want = THREE.MathUtils.clamp(camera.far * 2.1, 6000, 30000);
      // first frame / teleport: the visible area isn't covered by the current mask → bake it synchronously
      const shown = this.mask.valid ? len2(camera.position.x - this.mask.cx, camera.position.z - this.mask.cz) : Infinity;
      if (!this.mask.valid || shown > this.mask.extent * 0.4) this.bakeMaskNow(camera);
      const cur = this.maskBaking ?? this.mask;
      const drift = len2(camera.position.x - cur.cx, camera.position.z - cur.cz);
      if (!this.maskBaking && (cur.extent === 0 || drift > cur.extent * 0.15 || want > cur.extent * 1.4 || want < cur.extent * 0.55)) {
        const res = 128;
        const texel = want / res;
        this.maskBaking = new LandMask(res);
        this.maskBaking.begin(this.maskSampler, Math.round(camera.position.x / texel) * texel, Math.round(camera.position.z / texel) * texel, want);
      }
      if (this.maskBaking && this.maskBaking.step_(0.6)) {
        this.mask.dispose();
        this.mask = this.maskBaking;
        this.maskBaking = null;
        u.uLandMask.value = this.mask.texture;
        u.uMaskBounds.value = this.mask.bounds;
      }
    }
    u.uMaskValid.value = this.mask.valid ? 1 : 0;
    const coast = CONFIG.world.coast;
    u.uShore.value.set(coast.westX - origin.x, coast.southZ - origin.z, cfg.shoreSlope, this.seabed.valid ? 1 : 0);
    u.uBody.value.set(this.body.far ? 1 : 0, this.fade, 0, 0);

    // Follow the camera, snapped to the inner grid spacing (less vertex swimming).
    this.follow(camera);
    // O01: while a lake is shown, the level-0 seas keep drawing from their far mask (a second call, same program)
    const farOn = !this.body.far && this.mask.valid;
    this.farMesh.visible = farOn;
    if (farOn) {
      const fu = this.farMaterial.uniforms;
      fu.uShore.value.set(coast.westX - origin.x, coast.southZ - origin.z, cfg.shoreSlope, 0);
      fu.uBody.value.set(1, 1, 0, 0);
    }

    // B08: frozen seas are calm (the leads too); the ice textures follow the floating origin
    const iceCalm = 1 - 0.97 * SEA_ICE_UNIFORMS.uIce.value.x;
    SEA_ICE_UNIFORMS.uLeads.value = leadsTexture(CONFIG.game.seed);
    updateSeaIceOrigin(origin.x, origin.z);
    // Wave phases in double precision on the CPU, including the floating origin (waves never jump).
    this.scaleWaves(cfg.waveScale * this.biomeWaves * this.body.waves * (0.72 + 0.05 * windSpeed) * iceCalm);
    const A = u.uWaveA.value as THREE.Vector4[];
    const B = u.uWaveB.value as THREE.Vector4[];
    const t = time * cfg.waveSpeed;
    const TAU = Math.PI * 2;
    for (let i = 0; i < this.omegas.length; i++) {
      const a = A[i];
      const spatial = a.z * (a.x * origin.x + a.y * origin.z);
      B[i].z = (spatial - this.omegas[i] * t) % TAU;
    }
    u.uOrgMod.value.set(((origin.x % 1024) + 1024) % 1024, ((origin.z % 1024) + 1024) % 1024);
    const sc = u.uScroll.value as THREE.Vector4;
    sc.set((t * 0.011) % 1, (-t * 0.019) % 1, (-t * 0.007) % 1, (-t * 0.0105) % 1);
    const s2 = u.uScroll2.value as THREE.Vector4;
    s2.x = (t * 0.004) % 1;
    s2.y = (-t * 0.009) % 1;
    s2.z = (t * 1.5) % TAU;

    u.uDepthParams.value.set(cfg.shallowDepth, cfg.deepDepth, cfg.clearDepth * this.biomeClear, cfg.foamWidth);
    if (HORIZON_UNIFORMS.uHHaze.value.w > 0.5) {
      // W04: squashed like the terrain → the grid shows to its own edge / the land mask's, then fades out by alpha
      // over the horizon ring's seas (the far plane no longer clips it)
      const maskHalf = this.mask.valid && this.mask.extent > 0 ? this.mask.extent * 0.5 : this.radius;
      const end = Math.min(this.radius, maskHalf) * 0.97;
      u.uOcean.value.set(cfg.hazeDist * (1 + camH / 250) * hazeScale, end * 0.85, end, cfg.glitter);
    } else {
      const fadeEnd = Math.min(this.radius * 0.97, camera.far * 0.97);
      u.uOcean.value.set(cfg.hazeDist * (1 + camH / 250) * hazeScale, fadeEnd * 0.6, fadeEnd, cfg.glitter);
    }
  }

  /**
   * Centre both grids under `cam` (XZ snapped to the inner grid spacing). Called by update() for the main camera and
   * by the PiP pass (registerCameraFollower, T2-N02) for each inset camera, then once more to put them back.
   */
  follow(cam: THREE.Camera): void {
    const snap = this.gridS0 * 2;
    const gx = Math.round(cam.position.x / snap) * snap;
    const gz = Math.round(cam.position.z / snap) * snap;
    this.mesh.position.set(gx, this.level, gz);
    this.mesh.updateMatrix();
    this.mesh.updateMatrixWorld();
    this.farMesh.position.set(gx, CONFIG.world.waterLevel, gz);
    this.farMesh.updateMatrix();
    this.farMesh.updateMatrixWorld();
  }

  setColors(deep: THREE.Color, mid: THREE.Color, shallow: THREE.Color): void {
    const u = this.material.uniforms;
    u.uWaterDeep.value.copy(deep);
    u.uWaterMid.value.copy(mid);
    u.uWaterShallow.value.copy(shallow);
  }

  /** O01 · liquid light: the glow colour (linear shallow × water.glow; the shader applies night). Far seas share it. */
  setGlow(c: THREE.Color): void {
    (this.material.uniforms.uWaterGlow.value as THREE.Color).copy(c);
  }

  dispose(): void {
    this.geometry.dispose();
    this.material.dispose();
    this.farMaterial.dispose();
    this.detailTex.dispose();
    this.seabed.dispose();
    this.baking?.dispose();
    this.mask.dispose();
    this.maskBaking?.dispose();
  }
}
