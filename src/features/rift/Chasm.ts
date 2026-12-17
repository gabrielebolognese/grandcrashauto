import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { FAR_SQUASH_PARS, HAZE_AMOUNT_PARS, HORIZON_UNIFORMS } from '../../terrain/horizon';
import { RIFT_GLSL, RIFT_UNIFORMS } from './hooks';

/**
 * T4-N04 · the chasm: ONE mesh, ONE draw per rift. Every vertex is placed by the vertex shader from the shared rift
 * uniforms (hooks.ts) with the SAME GLSL the ground patch discards with, so the wall tops sit exactly on the hole's
 * edge while it widens / closes (no CPU rebuild, no re-upload). Kinds (aP.x):
 *  0 wall (6 rows: lip → 400 m down, inward taper, rock noise; strata colours by depth, magma light from below),
 *  1 magma floor, 2 the light seam racing ahead of the opening, 3 the sea fill water, 4 the falls (sheets along both
 *  walls of the seaward reach), 5 side cracks (ground ribbons that open 2–6 m).
 * Static attributes: position = (s, n | side, y | row …), aP = (kind, side, row / param, noise / arrival), aH = ground
 * heights (centre, final lip of that side) or a crack's perpendicular. Identity model matrix, `noOriginShift`: the
 * anchor uniform is LOCAL (written every frame by the system).
 */

const VS = /* glsl */ `
attribute vec4 aP;
attribute vec2 aH;
uniform float uI;
uniform vec4 uW; // final width W, fill level y, water level y, falls on
varying vec3 vWorld;
varying float vDepth;
varying float vToFloor;
varying float vKind;
varying float vGlow;
varying float vS;
varying float vSide;
varying float vDist;
${FAR_SQUASH_PARS}
${RIFT_GLSL}
void main() {
  int i = int(uI + 0.5);
  float kind = aP.x;
  float side = aP.y;
  float s = position.x;
  vec4 A = uRiftA[i];
  float D = uRiftD[i].w;
  float closeK = uRiftC[i].z / max(uW.x, 0.001);
  float n = 0.0;
  float y = 0.0;
  vDepth = 0.0;
  vToFloor = 1000.0;
  vGlow = 0.0;
  if (kind < 1.5 || (kind > 2.5 && kind < 4.5)) {
    float c = riftCentre(i, s);
    vec2 e = riftEdges(i, s);
    float hw = side > 0.0 ? e.y - c : e.x - c;
    float wf = clamp(riftOpen(i, s) * closeK, 0.0, 1.0);
    float top = mix(aH.x, aH.y, wf);
    float bot = min(aH.x, aH.y) - D;
    float row;
    if (kind < 0.5) {
      row = aP.z;
      y = mix(top, bot, row);
    } else if (kind < 1.5) {
      row = 1.0;
      y = bot + 0.6;
    } else if (kind < 3.5) {
      y = min(uW.y, top - 0.4);
      row = clamp((top - y) / max(top - bot, 1.0), 0.0, 1.0);
    } else {
      float yt = max(uW.z, top);
      y = aP.z < 0.5 ? yt : (uW.w > 0.5 ? min(uW.y, yt) : yt);
      row = clamp((top - y) / max(top - bot, 1.0), 0.0, 1.0);
    }
    float k = 1.0 - 0.55 * pow(row, 0.7);
    if (kind < 0.5) {
      k += row > 0.001 ? aP.w * 0.32 : 0.0;
      n = c + hw * k + (row < 0.001 ? side * 0.2 : 0.0);
    } else if (kind < 1.5) {
      n = c + hw * (k + aP.w * 0.32);
    } else {
      n = c + hw * k * (kind > 3.5 ? 0.94 : 1.0);
    }
    vDepth = top - y;
    vToFloor = y - bot;
    vGlow = wf;
  } else if (kind < 2.5) {
    float since = uRiftC[i].x - abs(s) / uRiftC[i].w;
    vec2 e = riftEdges(i, s);
    float on = step(0.0, since) * step(0.0005, closeK);
    float k = on * (1.0 - smoothstep(1.5, 5.0, e.y - e.x));
    n = riftCentre(i, s) + side * 0.9 * k;
    y = aH.x + 0.15;
    vGlow = on * (1.2 + 5.0 * exp(-max(since, 0.0) * 2.5));
  } else {
    float o = clamp((uRiftC[i].x - aP.w) / 10.0, 0.0, 1.0);
    o = o * o * (3.0 - 2.0 * o) * closeK;
    float hw = aP.z * o;
    n = position.y + aH.y * side * hw;
    s += aH.x * side * hw;
    y = position.z + 0.14;
    vGlow = o;
  }
  vec3 wp = vec3(A.x + A.z * s - A.w * n, y, A.y + A.w * s + A.z * n);
  vWorld = wp;
  vKind = kind;
  vS = position.x;
  vSide = side;
  vec4 mv = viewMatrix * vec4(wp, 1.0);
  if ((kind > 1.5 && kind < 2.5) || kind > 4.5) mv.xyz *= 0.997; // ground decals: a hair toward the camera
  vDist = length(mv.xyz);
  gl_Position = projectionMatrix * farSquash(mv);
}`;

const FS = /* glsl */ `
uniform vec4 uW;
uniform float uTime;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform float uNight;
uniform vec3 uFogColor;
uniform float uFogFar;
varying vec3 vWorld;
varying float vDepth;
varying float vToFloor;
varying float vKind;
varying float vGlow;
varying float vS;
varying float vSide;
varying float vDist;
${HAZE_AMOUNT_PARS}
float h2(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float n2(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(h2(i), h2(i + vec2(1, 0)), f.x), mix(h2(i + vec2(0, 1)), h2(i + vec2(1, 1)), f.x), f.y);
}
void main() {
  vec3 N = normalize(cross(dFdx(vWorld), dFdy(vWorld)));
  vec3 V = normalize(cameraPosition - vWorld);
  if (dot(N, V) < 0.0) N = -N;
  float day = 1.0 - 0.85 * uNight;
  float pulse = 0.82 + 0.18 * sin(uTime * 1.6 + vS * 0.013);
  vec3 magma = vec3(1.0, 0.3, 0.05);
  float lam = max(dot(N, uSunDir), 0.0);
  vec3 col;
  if (vKind < 0.5) {
    float d = vDepth;
    float dd = d + (n2(vec2(vS * 0.012, d * 0.015)) - 0.5) * 36.0;
    float band = 0.5 + 0.5 * sin(dd * 0.42) * sin(dd * 0.13 + 1.3);
    vec3 soil = vec3(0.15, 0.1, 0.065);
    vec3 sand = mix(vec3(0.66, 0.46, 0.29), vec3(0.5, 0.28, 0.16), band);
    vec3 grey = mix(vec3(0.36, 0.33, 0.31), vec3(0.25, 0.22, 0.21), band);
    vec3 bas = vec3(0.07, 0.062, 0.06);
    col = mix(soil, sand, smoothstep(2.0, 6.0, dd));
    col = mix(col, grey, smoothstep(105.0, 150.0, dd));
    col = mix(col, bas, smoothstep(220.0, 290.0, dd));
    col *= 0.78 + 0.3 * n2(vec2(vS * 0.3, vWorld.y * 0.25));
    float shade = 1.0 - 0.92 * smoothstep(8.0, 240.0, d);
    vec3 lit = col * (uSunColor * lam * 0.95 * shade * day + vec3(0.3, 0.32, 0.42) * (0.2 + 0.8 * shade) * day + 0.015);
    lit += magma * exp(-vToFloor / 55.0) * 1.7 * pulse;
    float vein = smoothstep(0.8, 0.93, n2(vec2(vS * 0.07, vWorld.y * 0.045))) * (1.0 - smoothstep(60.0, 190.0, vToFloor));
    lit += magma * vein * 2.4 * pulse;
    col = lit;
  } else if (vKind < 1.5) {
    vec2 p = vWorld.xz * 0.045 + vec2(uTime * 0.05, -uTime * 0.03);
    float a = n2(p) * 0.6 + n2(p * 3.1 + 7.0) * 0.4;
    float crack = smoothstep(0.5, 0.72, a);
    col = mix(vec3(0.16, 0.035, 0.02), vec3(3.4, 1.15, 0.26), crack) * pulse + vec3(0.5, 0.1, 0.02);
  } else if (vKind < 2.5) {
    float core = 1.0 - abs(vSide) * 0.6;
    col = vec3(2.6, 1.05, 0.35) * vGlow * core;
  } else if (vKind < 3.5) {
    float f = n2(vWorld.xz * 0.07 + vec2(uTime * 0.6, uTime * 0.25)) * 0.6 + n2(vWorld.xz * 0.23 - uTime * 0.4) * 0.4;
    col = mix(vec3(0.03, 0.16, 0.19), vec3(0.85, 0.92, 0.95), smoothstep(0.55, 0.85, f)) * (0.35 + 0.65 * day);
    col += magma * 0.12 * pulse;
  } else if (vKind < 4.5) {
    float v = vWorld.y * 0.07 + uTime * 2.4;
    float st = n2(vec2(vS * 0.22, v)) * 0.6 + n2(vec2(vS * 0.8, v * 2.3)) * 0.4;
    col = mix(vec3(0.33, 0.55, 0.62), vec3(0.95, 0.98, 1.0), smoothstep(0.3, 0.72, st));
    col *= (0.45 + 0.55 * lam) * (0.3 + 0.7 * day) + 0.05;
    col += magma * exp(-vToFloor / 40.0) * 0.6;
  } else {
    float e = abs(vSide);
    col = mix(vec3(1.5, 0.45, 0.1) * vGlow * pulse, vec3(0.05, 0.04, 0.03), smoothstep(0.15, 0.55, e));
    col = mix(col, vec3(0.2, 0.15, 0.1) * (0.4 + 0.6 * lam) * day, smoothstep(0.75, 1.0, e));
  }
  float hz = hazeAmount(vDist, cameraPosition.y, vWorld.y, uFogFar);
  col = mix(col, uFogColor, hz);
  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

/** Wall rows: depth fraction from the lip (0) to the floor (1). */
export const ROWS = [0, 0.008, 0.08, 0.3, 0.65, 1] as const;

/** What the system sampled along the line (one entry per bin; s_i = s0 + i · cell). */
export interface ChasmData {
  n: number;
  s0: number;
  cell: number;
  hC: Float32Array;
  hL: Float32Array;
  hR: Float32Array;
  /** 1 = seaward (the lip is under water): falls + fill. */
  sea: Uint8Array;
  /** 1 = the fill water reaches this bin. */
  fill: Uint8Array;
  /** Side cracks: per crack the points (s, n, ground y) + its half width + arrival time. */
  cracks: { s: Float32Array; n: Float32Array; y: Float32Array; hw: number; tA: number }[];
}

export function chasmMaterial(index: number): THREE.ShaderMaterial {
  const G = GLOBAL_UNIFORMS;
  const m = new THREE.ShaderMaterial({
    name: 'rift.chasm',
    vertexShader: VS,
    fragmentShader: FS,
    side: THREE.DoubleSide,
    uniforms: {
      ...RIFT_UNIFORMS,
      uI: { value: index },
      uW: { value: new THREE.Vector4(1, -1e4, 0, 0) },
      uTime: G.uTime,
      uSunDir: G.uSunDir,
      uSunColor: G.uSunColor,
      uNight: G.uNight,
      uFogColor: G.uFogColor,
      uFogFar: G.uFogFar,
      uTSquash: HORIZON_UNIFORMS.uTSquash,
      uTHaze: HORIZON_UNIFORMS.uTHaze,
      uHHaze: HORIZON_UNIFORMS.uHHaze,
    },
  });
  return m;
}

/** A tiny geometry with the chasm's attribute layout (shader warm-up). */
export function warmGeometry(): THREE.BufferGeometry {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0], 3));
  g.setAttribute('aP', new THREE.Float32BufferAttribute(new Array(12).fill(0), 4));
  g.setAttribute('aH', new THREE.Float32BufferAttribute(new Array(6).fill(0), 2));
  return g;
}

/** Build the static geometry (called once per rift, after the sliced sampling). */
export function buildChasmGeometry(d: ChasmData, rowNoise: () => number): THREE.BufferGeometry {
  const n = d.n;
  const R = ROWS.length;
  let nSea = 0, nFill = 0, nCrackV = 0, nCrackQ = 0;
  for (let i = 0; i < n; i++) {
    nSea += d.sea[i];
    nFill += d.fill[i];
  }
  for (const c of d.cracks) {
    nCrackV += c.s.length * 2;
    nCrackQ += Math.max(0, c.s.length - 1);
  }
  // per bin: walls 2·R, floor 2, seam 2 (+ fill 2, falls 4 where flagged)
  const perBin = 2 * R + 4;
  const nv = n * perBin + nFill * 2 + nSea * 4 + nCrackV;
  const pos = new Float32Array(nv * 3);
  const aP = new Float32Array(nv * 4);
  const aH = new Float32Array(nv * 2);
  let v = 0;
  const put = (s: number, py: number, pz: number, kind: number, side: number, p2: number, p3: number, h0: number, h1: number): number => {
    pos[v * 3] = s;
    pos[v * 3 + 1] = py;
    pos[v * 3 + 2] = pz;
    aP[v * 4] = kind;
    aP[v * 4 + 1] = side;
    aP[v * 4 + 2] = p2;
    aP[v * 4 + 3] = p3;
    aH[v * 2] = h0;
    aH[v * 2 + 1] = h1;
    return v++;
  };
  // vertex index tables per bin
  const wallL = new Int32Array(n * R), wallR = new Int32Array(n * R);
  const floorV = new Int32Array(n * 2), seamV = new Int32Array(n * 2);
  const fillV = new Int32Array(n * 2).fill(-1), fallV = new Int32Array(n * 4).fill(-1);
  for (let i = 0; i < n; i++) {
    const s = d.s0 + i * d.cell;
    const hc = d.hC[i];
    let bottomNoise = 0;
    for (let r = 0; r < R; r++) {
      const nz = r === 0 ? 0 : rowNoise();
      if (r === R - 1) bottomNoise = nz;
      wallL[i * R + r] = put(s, 0, 0, 0, -1, ROWS[r], nz, hc, d.hL[i]);
    }
    for (let r = 0; r < R; r++) wallR[i * R + r] = put(s, 0, 0, 0, 1, ROWS[r], r === 0 ? 0 : rowNoise(), hc, d.hR[i]);
    floorV[i * 2] = put(s, 0, 0, 1, -1, 1, bottomNoise, hc, d.hL[i]);
    floorV[i * 2 + 1] = put(s, 0, 0, 1, 1, 1, bottomNoise, hc, d.hR[i]);
    seamV[i * 2] = put(s, 0, 0, 2, -1, 0, 0, hc, hc);
    seamV[i * 2 + 1] = put(s, 0, 0, 2, 1, 0, 0, hc, hc);
    if (d.fill[i]) {
      fillV[i * 2] = put(s, 0, 0, 3, -1, 0, 0, hc, d.hL[i]);
      fillV[i * 2 + 1] = put(s, 0, 0, 3, 1, 0, 0, hc, d.hR[i]);
    }
    if (d.sea[i]) {
      fallV[i * 4] = put(s, 0, 0, 4, -1, 0, 0, hc, d.hL[i]);
      fallV[i * 4 + 1] = put(s, 0, 0, 4, -1, 1, 0, hc, d.hL[i]);
      fallV[i * 4 + 2] = put(s, 0, 0, 4, 1, 0, 0, hc, d.hR[i]);
      fallV[i * 4 + 3] = put(s, 0, 0, 4, 1, 1, 0, hc, d.hR[i]);
    }
  }
  const crackStart: number[] = [];
  for (const c of d.cracks) {
    crackStart.push(v);
    const m = c.s.length;
    for (let k = 0; k < m; k++) {
      // perpendicular of the crack direction in the (s, n) frame
      const k0 = Math.max(0, k - 1), k1 = Math.min(m - 1, k + 1);
      let ds = c.s[k1] - c.s[k0], dn = c.n[k1] - c.n[k0];
      const l = Math.sqrt(ds * ds + dn * dn) || 1;
      ds /= l;
      dn /= l;
      const taper = Math.sin(Math.PI * Math.min(1, 0.15 + (0.85 * k) / Math.max(1, m - 1))) * (k === 0 ? 0.6 : 1);
      const hw = c.hw * Math.max(0.1, taper);
      const tA = c.tA + k * 0.06;
      put(c.s[k], c.n[k], c.y[k], 5, -1, hw, tA, -dn, ds);
      put(c.s[k], c.n[k], c.y[k], 5, 1, hw, tA, -dn, ds);
    }
  }
  // indices
  let ni = (n - 1) * (2 * (R - 1) * 6 + 12);
  for (let i = 0; i + 1 < n; i++) {
    if (d.fill[i] && d.fill[i + 1]) ni += 6;
    if (d.sea[i] && d.sea[i + 1]) ni += 12;
  }
  ni += nCrackQ * 6;
  const idx = new Uint32Array(ni);
  let w = 0;
  const quad = (a: number, b: number, c: number, e: number): void => {
    idx[w++] = a;
    idx[w++] = b;
    idx[w++] = c;
    idx[w++] = c;
    idx[w++] = b;
    idx[w++] = e;
  };
  for (let i = 0; i + 1 < n; i++) {
    for (let r = 0; r + 1 < R; r++) {
      quad(wallL[i * R + r], wallL[(i + 1) * R + r], wallL[i * R + r + 1], wallL[(i + 1) * R + r + 1]);
      quad(wallR[i * R + r], wallR[i * R + r + 1], wallR[(i + 1) * R + r], wallR[(i + 1) * R + r + 1]);
    }
    quad(floorV[i * 2], floorV[i * 2 + 1], floorV[(i + 1) * 2], floorV[(i + 1) * 2 + 1]);
    quad(seamV[i * 2], seamV[i * 2 + 1], seamV[(i + 1) * 2], seamV[(i + 1) * 2 + 1]);
    if (d.fill[i] && d.fill[i + 1]) quad(fillV[i * 2], fillV[i * 2 + 1], fillV[(i + 1) * 2], fillV[(i + 1) * 2 + 1]);
    if (d.sea[i] && d.sea[i + 1]) {
      quad(fallV[i * 4], fallV[i * 4 + 1], fallV[(i + 1) * 4], fallV[(i + 1) * 4 + 1]);
      quad(fallV[i * 4 + 2], fallV[(i + 1) * 4 + 2], fallV[i * 4 + 3], fallV[(i + 1) * 4 + 3]);
    }
  }
  for (let c = 0; c < d.cracks.length; c++) {
    const b = crackStart[c];
    const m = d.cracks[c].s.length;
    for (let k = 0; k + 1 < m; k++) quad(b + k * 2, b + k * 2 + 1, b + k * 2 + 2, b + k * 2 + 3);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('aP', new THREE.BufferAttribute(aP, 4));
  g.setAttribute('aH', new THREE.BufferAttribute(aH, 2));
  g.setIndex(new THREE.BufferAttribute(idx, 1));
  g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e9);
  return g;
}
