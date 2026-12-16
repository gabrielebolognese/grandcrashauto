import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { FAR_SQUASH_PARS, HAZE_AMOUNT_PARS, HORIZON_UNIFORMS } from '../../terrain/horizon';
import { SKY_UNIFORMS } from '../../world/env/shaders';
import { NEON_UNIFORMS } from '../../terrain/neon/shader';
import { createFacadeMaterial } from '../../world/render/materials';

/**
 * B27 · Neon metropolis materials (ShaderMaterials: no lights, fixed defines per material, each compiles once).
 *
 * Towers (one material per tower kind + the far LOD, define KIND): dark mirror glass with a fake sky reflection; the
 * glowing EDGES come from per-face coordinates baked into the unit geometries (`aFace` = u across the face, v up its
 * section, unit face width, unit section height; `aSec` = section base, flag), turned into metres with the instance
 * scale, so every face boundary and setback ledge draws a crisp neon line (metric width with a pixel floor, dimmed as
 * it widens) without extra geometry. Windows are procedural (3.2 m × 4 m cells, averaged out by distance) and lit by
 * one of five animated patterns: an EQUALIZER (bars 4 windows wide pumping with the beat), digital rain, scanner
 * bands, ripples, calm offices. Twisted towers twist in the vertex shader, ring spires spin their tilted halo ring.
 * Power: `uCut` (a blackout wave rolling out at `uCutSpeed`, sparks at its front, staggered flicker back) and `uCity`
 * (the whole city dark) scale every emissive term. Far: W04's FAR_SQUASH + the terrain's aerial perspective; emissive
 * light fades slower than the bodies so the skyline still glows through the haze.
 */

export const NC_UNIFORMS = {
  /** Beat pulse 0..1 (F14 when present, else a 120 bpm clock). */
  uBeat: { value: 0 },
  /** Surge 0..1 (big blasts: everything flares). */
  uSurge: { value: 0 },
  /** Blackout wave: LOCAL centre x / z, start time (uTime), max radius (m) — the SAME objects as the neon grid ground's. */
  uCut: NEON_UNIFORMS.uNeonCut,
  /** Blackout wave: restore start (uTime), restore spread (s), speed (m/s), 1 = active. */
  uCutB: NEON_UNIFORMS.uNeonCutB,
  /** Whole-city cut (power plant down): LOCAL centre x / z, radius (m), darkness 0..1. */
  uCity: NEON_UNIFORMS.uNeonCity,
  /** Radians per pixel (vertical): pixel-width floors. */
  uPxAngle: { value: 0.0012 },
  /** Edge line width (m), window brightness, edge brightness (live config). */
  uEdgeW: { value: 2.2 },
  uWinK: { value: 1 },
  uGlowK: { value: 1 },
  /** Streaks / decks drawn to (m). */
  uDrawDist: { value: 4000 },
};

// ─────────────────────────────── shared GLSL ───────────────────────────────

const COMMON = /* glsl */ `
float ncHash(float n) { return fract(sin(n * 12.9898 + 4.1414) * 43758.5453); }
float ncHash2(vec2 p) { vec3 p3 = fract(vec3(p.xyx) * 0.1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }
`;

/** Power at a LOCAL world position (1 = lit, 0 = dark, > 1 at the spark front). seed = per-object 0..1. */
const POWER = /* glsl */ `
uniform vec4 uCut;
uniform vec4 uCutB;
uniform vec4 uCity;
uniform float uTime;
float ncPower(vec3 wp, float seed) {
  float p = 1.0;
  if (uCutB.w > 0.5) {
    float d = length(wp.xz - uCut.xy);
    float r = min(uCut.w, max(0.0, uTime - uCut.z) * uCutB.z);
    float inside = 1.0 - smoothstep(r - 40.0, r, d);
    // the restore: staggered per object, a flicker of 0.7 s, then on
    float back = uCutB.x + seed * uCutB.y;
    float rt = uTime - back;
    float on = rt < 0.0 ? 0.0 : (rt < 0.7 ? step(0.45, ncHash(floor(uTime * 22.0) + seed * 91.0)) * 1.4 : 1.0);
    p = mix(1.0, on, inside);
    // sparks at the front while it grows
    float front = (1.0 - smoothstep(0.0, 55.0, abs(d - r))) * step(r, uCut.w - 1.0);
    p += front * step(0.55, ncHash(floor(uTime * 30.0) + floor(d * 0.05) + seed * 13.0)) * 2.5;
  }
  if (uCity.w > 0.0) {
    float d = length(wp.xz - uCity.xy);
    p *= 1.0 - uCity.w * (1.0 - smoothstep(uCity.z, uCity.z + 250.0, d));
  }
  return p;
}
`;

const PROJECT = /* glsl */ `
${FAR_SQUASH_PARS}
vec4 ncProject(vec3 wp) {
  vec4 mv = farSquash(viewMatrix * vec4(wp, 1.0));
  return projectionMatrix * mv;
}
`;

// ─────────────────────────────── towers ───────────────────────────────

export const KIND_FAR = 5;
/** Ring centre height (unit space) of the ring spire's halo. */
export const RING_Y = 0.62;

const TOWER_VERT = /* glsl */ `
${PROJECT}
${COMMON}
attribute vec4 aFace;
attribute vec2 aSec;
attribute vec4 aTw;
uniform float uTime;
#ifdef CLIP
attribute vec2 aClip;
varying vec2 vClip;
varying float vUY;
varying float vDie;
#endif
varying vec4 vUV;
varying vec4 vM;
varying vec3 vCol;
varying vec3 vWorld;
varying vec3 vN;
varying float vSeed;
varying float vDist;
void main() {
  vec3 S = vec3(length(instanceMatrix[0].xyz), length(instanceMatrix[1].xyz), length(instanceMatrix[2].xyz));
  vec3 p = position;
  vec3 n = normal;
#if KIND == 3
  // twisted: rotate each ring by param × height
  float ta = aTw.y * p.y;
  float tc = cos(ta);
  float ts = sin(ta);
  p.xz = vec2(tc * p.x + ts * p.z, -ts * p.x + tc * p.z);
  n.xz = vec2(tc * n.x + ts * n.z, -ts * n.x + tc * n.z);
#endif
#if KIND == 4
  if (aSec.y > 1.5 && aSec.y < 2.5) {
    // the halo ring: stored in WIDTH units around (0, RING_Y, 0); tilt about X, precess about Y, back to unit space
    vec3 q = (p - vec3(0.0, ${RING_Y.toFixed(3)}, 0.0)) * S.x;
    vec3 qn = n;
    float tl = aTw.y;
    float cl = cos(tl);
    float sl = sin(tl);
    q = vec3(q.x, cl * q.y - sl * q.z, sl * q.y + cl * q.z);
    qn = vec3(qn.x, cl * qn.y - sl * qn.z, sl * qn.y + cl * qn.z);
    float sp = uTime * (0.12 + 0.1 * aTw.x) + aTw.x * 6.2832;
    float cs = cos(sp);
    float ss = sin(sp);
    q.xz = vec2(cs * q.x + ss * q.z, -ss * q.x + cs * q.z);
    qn.xz = vec2(cs * qn.x + ss * qn.z, -ss * qn.x + cs * qn.z);
    p = vec3(0.0, ${RING_Y.toFixed(3)}, 0.0) + q / S;
    n = qn * S;
  }
#endif
  // metric face size: roofs use (x, z), walls (tangent, y)
  float wm;
  float hm;
  if (abs(normal.y) > 0.5) {
    wm = aFace.z * S.x;
    hm = aFace.w * S.z;
  } else {
    vec2 t2 = normalize(vec2(-normal.z, normal.x) + vec2(1e-6, 0.0));
    wm = aFace.z * length(t2 * S.xz);
    hm = aFace.w * S.y;
  }
#if KIND == 5
  // far LOD: one box tapered to aTw.y at the top
  float tp = mix(1.0, aTw.y, p.y);
  p.xz *= tp;
  if (abs(normal.y) < 0.5) wm *= tp; else { wm *= aTw.y; hm *= aTw.y; }
#endif
  vec4 wp = modelMatrix * instanceMatrix * vec4(p, 1.0);
  vWorld = wp.xyz;
  vN = normalize(mat3(modelMatrix) * mat3(instanceMatrix) * (n / (S * S)));
  vUV = vec4(aFace.x, aFace.y, aSec.y, aTw.z);
  vM = vec4(wm, hm, position.y * S.y, S.y);
  vec3 c = vec3(1.0);
#ifdef USE_INSTANCING_COLOR
  c = instanceColor;
#endif
  vCol = c;
  vSeed = aTw.x;
  vDist = length(wp.xyz - cameraPosition);
#ifdef CLIP
  vClip = aClip;
  vUY = position.y;
  vDie = aTw.w;
#endif
  gl_Position = ncProject(wp.xyz);
}
`;

const TOWER_FRAG = /* glsl */ `
${COMMON}
${POWER}
${HAZE_AMOUNT_PARS}
uniform float uBeat;
uniform float uSurge;
uniform float uEdgeW;
uniform float uWinK;
uniform float uGlowK;
uniform vec3 uZenith;
uniform vec3 uHorizon;
uniform vec3 uFogColor;
uniform float uFogFar;
varying vec4 vUV;
varying vec4 vM;
varying vec3 vCol;
varying vec3 vWorld;
varying vec3 vN;
varying float vSeed;
varying float vDist;
#ifdef CLIP
varying vec2 vClip;
varying float vUY;
varying float vDie;
#endif

float rectM(float x, float a, float b, float w) {
  return smoothstep(a - w, a + w, x) * (1.0 - smoothstep(b - w, b + w, x));
}

void main() {
#ifdef CLIP
  // a falling segment of a D03 column: only its slice of the tower
  if (vUY < vClip.x - 1e-4 || vUY > vClip.y + 1e-4) discard;
#endif
  float flag = vUV.z;
  vec3 N = normalize(vN);
  vec3 V = normalize(cameraPosition - vWorld);
  if (dot(N, V) < 0.0) N = -N;
  vec3 R = reflect(-V, N);
  vec3 sky = mix(uHorizon, uZenith, smoothstep(-0.02, 0.55, R.y)) * mix(0.15, 1.0, smoothstep(-0.25, 0.0, R.y));
  float fres = pow(1.0 - clamp(dot(N, V), 0.0, 1.0), 3.0);
  vec3 body = vec3(0.004, 0.0035, 0.009) + vCol * 0.012 + sky * (0.05 + 0.55 * fres);

  float pw = ncPower(vWorld, vSeed);
  float pulse = 1.0 + 0.55 * uBeat + 1.5 * uSurge;
  vec3 emis = vec3(0.0);

  // metres across the face / up the section
  float um = vUV.x * vM.x;
  float eu = min(vUV.x, 1.0 - vUV.x) * vM.x;
  float ev = min(vUV.y, 1.0 - vUV.y) * vM.y;
  vec2 fw = fwidth(vec2(um, vUV.y * vM.y));
  float px = max(max(fw.x, fw.y), 1e-3);
  float lw = max(uEdgeW, px * 1.3);
  float ed = flag > 2.5 ? eu : min(eu, ev);
  float edge = 1.0 - smoothstep(lw * 0.45, lw, ed);
  float edgeI = min(1.0, uEdgeW * 1.7 / lw);
  vec3 dc = vCol;
  emis += dc * edge * edgeI * 2.8 * uGlowK * (0.85 + 0.3 * uBeat);

  if (flag < 0.5) {
    // windows: 3.2 m columns, 4 m floors
    float H = max(vM.w, 1.0);
    float vm = vM.z;
    float cu = um / 3.2;
    float rv = vm / 4.0;
    float fwU = fwidth(cu) * 1.2;
    float fwV = fwidth(rv) * 1.2;
    float far = smoothstep(0.3, 0.85, max(fwU, fwV));
    float cell = rectM(fract(cu), 0.17, 0.83, fwU) * rectM(fract(rv), 0.2, 0.8, fwV);
    float win = mix(cell, 0.4, far);
    // keep clear of the edges and the ledges
    win *= smoothstep(2.0, 3.2, eu) * smoothstep(0.8, 2.0, ev);
    float col = floor(cu);
    float row = floor(rv);
    float yN = vm / H;
    float sd = vSeed * 97.0;
    int pat = int(vUV.w + 0.5);
    float lit = 0.0;
    float avg = 0.3;
    vec3 litC = mix(dc, vec3(1.0), 0.35);
    if (pat == 0) {
      // the equalizer: bars 4 windows wide pumping with the music, white peaks
      float bar = floor(cu / 4.0);
      float hb = ncHash(bar * 1.37 + sd);
      float lvl = 0.42 + 0.24 * sin(bar * 1.3 + sd + uTime * (1.1 + hb * 1.7)) + 0.16 * sin(bar * 0.47 - uTime * 0.63 + hb * 6.0) + 0.3 * uBeat * (0.4 + hb);
      lit = step(yN, lvl);
      float top = smoothstep(lvl - 0.14, lvl, yN);
      litC = mix(dc * 1.1, vec3(1.0, 0.96, 1.0), top * 0.85);
      // peak hold line
      float pk = 0.06 + lvl + 0.04 * sin(uTime * 0.9 + bar);
      lit = max(lit, (1.0 - smoothstep(0.0, 4.5 + px, abs(vm - pk * H))) * 1.2);
      avg = clamp(lvl, 0.0, 1.0);
    } else if (pat == 1) {
      // digital rain: streams of light falling down the columns
      float hc = ncHash(col * 0.73 + sd);
      float f = fract(yN * (2.0 + 3.0 * hc) + uTime * (0.05 + 0.14 * hc) + hc * 7.0);
      lit = step(f, 0.24) * (0.4 + 0.6 * smoothstep(0.0, 0.24, f)) * 1.3;
      litC = mix(dc, vec3(0.85, 1.0, 0.9), smoothstep(0.18, 0.24, f) * 0.7);
      avg = 0.16;
    } else if (pat == 2) {
      // scanner bands climbing the tower + a few office lights
      float b = fract(yN * 2.0 - uTime * 0.11 + vSeed * 3.0);
      lit = step(abs(b - 0.5), 0.045 + 0.05 * uBeat) * 1.4;
      lit = max(lit, step(ncHash2(vec2(col + sd, row)), 0.12) * 0.7);
      avg = 0.17;
    } else if (pat == 3) {
      // ripples rolling out from the middle of the face
      float r = length(vec2(um - vM.x * 0.5, (vm - H * 0.55) * 0.8));
      lit = smoothstep(0.35, 0.75, sin(r * 0.055 - uTime * 2.1 + sd)) * 1.2;
      avg = 0.3;
    } else {
      // calm offices: random windows, slowly changing
      float h1 = ncHash2(vec2(col, row) + sd);
      float slot = floor(uTime / (18.0 + 50.0 * h1) + h1 * 17.0);
      lit = step(ncHash2(vec2(col + 3.1, row * 1.7) + slot), 0.42);
      litC = mix(vec3(1.0, 0.8, 0.55), dc, 0.45);
      avg = 0.42;
    }
    lit = mix(lit, avg, far * 0.85);
    emis += litC * win * lit * 1.25 * uWinK * pulse;
  } else if (flag < 1.5) {
    // roofs and ledges: dark with a faint grid
    vec2 g = fract(vec2(um, vUV.y * vM.y) / 8.0);
    float gl = 1.0 - smoothstep(0.0, 0.06 + px / 8.0, min(min(g.x, 1.0 - g.x), min(g.y, 1.0 - g.y)));
    emis += dc * gl * 0.12;
  } else if (flag < 2.5) {
    // glow band (the halo rings): bright, a running light
    float run = 0.65 + 0.35 * sin(vUV.x * 6.2832 * 3.0 - uTime * 3.0 + vSeed * 9.0);
    emis += dc * (1.6 + 0.9 * run) * pulse;
    body *= 0.3;
  } else {
    // spires: the rib edges + a beacon tip blinking on the beat
    float tip = smoothstep(0.82, 1.0, vUV.y);
    float blink = 0.35 + 0.65 * step(0.5, fract(uTime * 0.5 + vSeed));
    emis += mix(dc, vec3(1.0), 0.4) * tip * (1.5 + 2.5 * blink * (0.6 + uBeat));
  }

#ifdef CLIP
  // landed: the neon flickers out over 1.5 s, then the wreck is dark glass
  if (vDie > 0.0) {
    float dt = uTime - vDie;
    pw *= dt < 0.0 ? 1.0 : (dt < 1.5 ? step(0.4, ncHash(floor(uTime * 18.0) + vSeed * 31.0)) * (1.0 - dt / 1.5) * 1.6 : 0.0);
  }
#endif
  float hz = hazeAmount(vDist, cameraPosition.y, vWorld.y, uFogFar);
  vec3 c = mix(body, uFogColor, hz) + emis * max(pw, 0.0) * (1.0 - 0.78 * hz);
  gl_FragColor = vec4(c, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

function towerUniforms(): Record<string, THREE.IUniform> {
  const G = GLOBAL_UNIFORMS;
  const H = HORIZON_UNIFORMS;
  const U = NC_UNIFORMS;
  return {
    uTime: G.uTime,
    uFogColor: G.uFogColor,
    uFogFar: G.uFogFar,
    uTSquash: H.uTSquash,
    uTHaze: H.uTHaze,
    uHHaze: H.uHHaze,
    uZenith: SKY_UNIFORMS.uZenith,
    uHorizon: SKY_UNIFORMS.uHorizon,
    uBeat: U.uBeat,
    uSurge: U.uSurge,
    uCut: U.uCut,
    uCutB: U.uCutB,
    uCity: U.uCity,
    uEdgeW: U.uEdgeW,
    uWinK: U.uWinK,
    uGlowK: U.uGlowK,
  };
}

/** Tower material for one kind (0..4) or the far LOD (KIND_FAR); clip = D03 segment pieces (aClip, dying edges). */
export function createTowerMaterial(kind: number, clip = false): THREE.ShaderMaterial {
  const defines: Record<string, number> = { KIND: kind };
  if (clip) defines.CLIP = 1;
  const m = new THREE.ShaderMaterial({
    name: `neoncity.tower${kind}${clip ? '.piece' : ''}`,
    uniforms: towerUniforms(),
    vertexShader: TOWER_VERT,
    fragmentShader: TOWER_FRAG,
    defines,
    side: clip ? THREE.DoubleSide : THREE.FrontSide,
    fog: false,
  });
  return m;
}

// ─────────────────────────────── expressway decks + piers ───────────────────────────────

/** aDeck.x: 0 deck, 1 pier column, 2 pier cap. */
const DECK_VERT = /* glsl */ `
${PROJECT}
attribute vec4 aDeck;
uniform float uDrawDist;
varying vec3 vL;
varying vec3 vS;
varying vec3 vNL;
varying vec3 vCol;
varying vec3 vWorld;
varying float vDist;
varying float vKind;
varying float vSeed;
void main() {
  vec3 S = vec3(length(instanceMatrix[0].xyz), length(instanceMatrix[1].xyz), length(instanceMatrix[2].xyz));
  vec4 wp = modelMatrix * instanceMatrix * vec4(position, 1.0);
  vWorld = wp.xyz;
  vL = position * S;
  vS = S;
  vNL = normal;
  vec3 c = vec3(1.0);
#ifdef USE_INSTANCING_COLOR
  c = instanceColor;
#endif
  vCol = c;
  vKind = aDeck.x;
  vSeed = aDeck.y;
  vDist = length(wp.xyz - cameraPosition);
  gl_Position = ncProject(wp.xyz);
  if (vDist > uDrawDist) gl_Position = vec4(0.0, 0.0, 2.0, 1.0);
}
`;

const DECK_FRAG = /* glsl */ `
${COMMON}
${POWER}
${HAZE_AMOUNT_PARS}
uniform float uBeat;
uniform float uGlowK;
uniform vec3 uFogColor;
uniform float uFogFar;
varying vec3 vL;
varying vec3 vS;
varying vec3 vNL;
varying vec3 vCol;
varying vec3 vWorld;
varying float vDist;
varying float vKind;
varying float vSeed;
void main() {
  vec3 base = vec3(0.012, 0.011, 0.02);
  vec3 emis = vec3(0.0);
  vec3 hs = vS * 0.5;
  float px = max(length(fwidth(vL)), 1e-3);
  if (vKind < 0.5) {
    if (vNL.y > 0.5) {
      // deck top: black asphalt, lane dashes, glowing kerb lines
      base = vec3(0.016, 0.015, 0.024);
      float x = vL.x;
      float kerb = 1.0 - smoothstep(0.25, 0.25 + px, abs(abs(x) - (hs.x - 0.6)));
      float mid = 1.0 - smoothstep(0.12, 0.12 + px, abs(x));
      float lane = (1.0 - smoothstep(0.1, 0.1 + px, abs(abs(x) - 4.3))) * step(0.5, fract(vL.z / 9.0 + vSeed));
      emis += vCol * kerb * 1.6 + vec3(1.0, 0.85, 0.5) * mid * 0.5 + vec3(0.8) * lane * 0.35;
    } else if (vNL.y < -0.5) {
      base = vec3(0.008, 0.007, 0.012);
      // underside: a strip of light down the middle
      emis += vCol * (1.0 - smoothstep(0.6, 0.6 + px, abs(vL.x))) * 0.6;
    } else {
      // sides: the rail light along the top edge, a thinner one below
      float y = vL.y;
      float rail = 1.0 - smoothstep(0.18, 0.18 + px, abs(y - (hs.y - 0.3)));
      float low = 1.0 - smoothstep(0.08, 0.08 + px, abs(y + hs.y - 0.25));
      emis += vCol * (rail * 2.6 * (0.85 + 0.35 * uBeat) + low * 0.8) * uGlowK;
    }
  } else if (vKind < 1.5) {
    // pier column: dark, a vertical glow strip on each face
    float u = abs(vNL.x) > 0.5 ? vL.z : vL.x;
    float strip = 1.0 - smoothstep(0.2, 0.2 + px, abs(u));
    emis += vCol * strip * 1.2;
  } else {
    // pier cap: rim light
    float rim = 1.0 - smoothstep(0.15, 0.15 + px, abs(vL.y + hs.y - 0.3));
    emis += vCol * rim * 1.2;
  }
  float pw = ncPower(vWorld, vSeed);
  float hz = hazeAmount(vDist, cameraPosition.y, vWorld.y, uFogFar);
  vec3 c = mix(base, uFogColor, hz) + emis * max(pw, 0.0) * (1.0 - 0.8 * hz);
  gl_FragColor = vec4(c, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

export function createDeckMaterial(): THREE.ShaderMaterial {
  const G = GLOBAL_UNIFORMS;
  const H = HORIZON_UNIFORMS;
  const U = NC_UNIFORMS;
  return new THREE.ShaderMaterial({
    name: 'neoncity.deck',
    uniforms: {
      uTime: G.uTime,
      uFogColor: G.uFogColor,
      uFogFar: G.uFogFar,
      uTSquash: H.uTSquash,
      uTHaze: H.uTHaze,
      uHHaze: H.uHHaze,
      uBeat: U.uBeat,
      uGlowK: U.uGlowK,
      uCut: U.uCut,
      uCutB: U.uCutB,
      uCity: U.uCity,
      uDrawDist: U.uDrawDist,
    },
    vertexShader: DECK_VERT,
    fragmentShader: DECK_FRAG,
    fog: false,
  });
}

// ─────────────────────────────── light-trail streaks ───────────────────────────────

/** Max expressways per metropolis (DataTexture rows / uniform array size). */
export const MAX_WAYS = 16;

const STREAK_VERT = /* glsl */ `
${PROJECT}
${COMMON}
attribute vec4 aS;
attribute vec4 aC;
uniform sampler2D uWays;
uniform vec4 uWayInfo[${MAX_WAYS}];
uniform vec3 uMetro;
uniform float uTime;
uniform float uPxAngle;
uniform float uDrawDist;
uniform vec4 uHide;
varying vec3 vCol;
varying float vA;
varying vec3 vWorld;
varying float vDist;
varying float vSeed;

vec3 wayAt(int row, float s, vec4 wi, out vec3 dir) {
  float n = wi.x;
  float step_ = wi.y;
  float f = s / step_;
  float i0 = floor(f);
  float t = f - i0;
  float i1 = i0 + 1.0;
  if (wi.z > 0.5) {
    i0 = mod(i0, n);
    i1 = mod(i1, n);
  } else {
    i0 = clamp(i0, 0.0, n - 2.0);
    i1 = i0 + 1.0;
  }
  vec3 a = texelFetch(uWays, ivec2(int(i0), row), 0).xyz;
  vec3 b = texelFetch(uWays, ivec2(int(i1), row), 0).xyz;
  vec3 d = b - a;
  dir = d / max(length(d), 1e-3);
  return mix(a, b, t);
}

void main() {
  int row = int(aS.x + 0.5);
  vec4 wi = uWayInfo[row];
  float len = wi.w;
  float sg = aS.z >= 0.0 ? 1.0 : -1.0;
  float head = mod(aS.y + aS.z * uTime, len);
  // real cars took these streaks' places (B27 RealCars): hide them inside the window
  if (uHide.w > 0.5 && abs(aS.x - uHide.x) < 0.5) {
    float hd = head - 0.5 * (uHide.y + uHide.z);
    if (wi.z > 0.5) hd = mod(hd + len * 0.5, len) - len * 0.5;
    if (abs(hd) <= 0.5 * (uHide.z - uHide.y)) {
      vCol = vec3(0.0);
      vA = 0.0;
      vWorld = vec3(0.0);
      vDist = 0.0;
      vSeed = 0.0;
      gl_Position = vec4(0.0, 0.0, 2.0, 1.0);
      return;
    }
  }
  float s = head - sg * position.x * aC.w;
  if (wi.z > 0.5) s = mod(s, len);
  vec3 dir;
  vec3 p = wayAt(row, s, wi, dir);
  vec3 right = normalize(vec3(-dir.z, 0.0, dir.x) + vec3(1e-5, 0.0, 0.0));
  vec3 wp = uMetro + p + right * aS.w + vec3(0.0, 0.75, 0.0);
  vec3 toCam = cameraPosition - wp;
  float dist = length(toCam);
  vec3 side = normalize(cross(dir * sg, toCam / max(dist, 1e-3)) + vec3(0.0, 1e-5, 0.0));
  float wdt = max(0.32, uPxAngle * dist * 1.5);
  wp += side * position.y * wdt;
  vWorld = wp;
  vDist = dist;
  vSeed = aC.x;
  // head bright, tail fading; far streaks get thinner light (wider than real)
  float fade = 1.0 - position.x;
  vA = fade * fade * min(1.0, 0.32 * 1.6 / wdt + 0.25);
  // open ways: fade near the ends (the streak wraps from one end to the other)
  if (wi.z < 0.5) vA *= smoothstep(0.0, 60.0, s) * smoothstep(0.0, 60.0, len - s);
  vCol = aC.rgb;
  gl_Position = ncProject(wp);
  if (dist > uDrawDist) gl_Position = vec4(0.0, 0.0, 2.0, 1.0);
}
`;

const STREAK_FRAG = /* glsl */ `
${COMMON}
${POWER}
${HAZE_AMOUNT_PARS}
uniform float uFogFar;
varying vec3 vCol;
varying float vA;
varying vec3 vWorld;
varying float vDist;
varying float vSeed;
void main() {
  float hz = hazeAmount(vDist, cameraPosition.y, vWorld.y, uFogFar);
  // cars keep their own lights in a blackout (a touch dimmer)
  float pw = clamp(ncPower(vWorld, vSeed), 0.6, 2.0);
  vec3 c = vCol * vA * (1.0 - 0.8 * hz) * pw;
  gl_FragColor = vec4(c, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

export function createStreakMaterial(ways: THREE.DataTexture, wayInfo: THREE.Vector4[], metro: THREE.Vector3, hide: { value: THREE.Vector4 }): THREE.ShaderMaterial {
  const G = GLOBAL_UNIFORMS;
  const H = HORIZON_UNIFORMS;
  const U = NC_UNIFORMS;
  return new THREE.ShaderMaterial({
    name: 'neoncity.streaks',
    uniforms: {
      uTime: G.uTime,
      uFogFar: G.uFogFar,
      uTSquash: H.uTSquash,
      uTHaze: H.uTHaze,
      uHHaze: H.uHHaze,
      uCut: U.uCut,
      uCutB: U.uCutB,
      uCity: U.uCity,
      uPxAngle: U.uPxAngle,
      uDrawDist: U.uDrawDist,
      uWays: { value: ways },
      uWayInfo: { value: wayInfo },
      uMetro: { value: metro },
      uHide: hide,
    },
    vertexShader: STREAK_VERT,
    fragmentShader: STREAK_FRAG,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    fog: false,
  });
}

// ─────────────────────────────── D02 chunks: the neon facade ───────────────────────────────

/**
 * D02 chunk material for neon towers: the world facade shader (D02 fracturizes it: chunks draw their piece of the
 * parent box) with the neon look on top: darker glass, the district colour (section accent) on every outer edge of the
 * parent box, the windows tinted by it. `aExtra.y` (the slab's lit level, which D02 flickers out as a building fails)
 * scales the neon too, so fractured chunks keep glowing edges that flicker out with their floor.
 */
export function createNeonFacadeMaterial(): THREE.MeshStandardMaterial {
  const mat = createFacadeMaterial();
  const orig = mat.onBeforeCompile;
  mat.onBeforeCompile = (shader, renderer) => {
    orig.call(mat, shader, renderer);
    shader.uniforms.uNcBeat = NC_UNIFORMS.uBeat;
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform float uNcBeat;')
      .replace(
        'totalEmissiveRadiance += emis * (1.0 - clamp(vExtra.w, 0.0, 1.0));',
        /* glsl */ `totalEmissiveRadiance += emis * (1.0 - clamp(vExtra.w, 0.0, 1.0)) * 0.6;
{
  // B27 neon: edges of the parent box glow in the district colour (accent), flickering out with the slab's lights
  vec3 hsz = vSize * 0.5;
  float ex = hsz.x - abs(vLocal.x);
  float ez = hsz.z - abs(vLocal.z);
  float eyb = vLocal.y;
  float eyt = vSize.y - vLocal.y;
  float pxw = max(length(fwidth(vLocal)), 1e-3);
  float lwN = max(1.6, pxw * 1.3);
  float vert = 1.0 - smoothstep(lwN * 0.45, lwN, max(ex, ez));
  float horz = (1.0 - smoothstep(lwN * 0.45, lwN, min(eyb, eyt))) * (1.0 - smoothstep(lwN * 0.45, lwN, min(ex, ez)));
  float litK = clamp(vExtra.y, 0.0, 1.5);
  totalEmissiveRadiance += vAccent * (vert + horz) * 2.6 * litK * (0.85 + 0.3 * uNcBeat);
  totalEmissiveRadiance += vAccent * glassMask * 0.25 * litK;
}`,
      );
  };
  const key = mat.customProgramCacheKey?.bind(mat);
  mat.customProgramCacheKey = () => `neoncity-facade|${key ? key() : ''}`;
  mat.name = 'neoncity-facade';
  // darker glass: the instance colour is the wall (D02 passes the section colour)
  mat.roughness = 0.35;
  mat.metalness = 0.4;
  return mat;
}
