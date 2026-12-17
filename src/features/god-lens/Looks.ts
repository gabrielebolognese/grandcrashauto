import * as THREE from 'three';
import { sharedMaterial } from '../../core/materials';

/**
 * T2-N21 · Sky lens looks. Four draws, all custom shaders, no scene lights:
 *  - the LENS = one instanced mesh of annular-sector panes (the pre-cut pieces: intact they tile the disc, shattered they
 *    fall on their own); a biconvex profile, sky reflection, chromatic fresnel rim, sun glint, the light pouring through,
 *    crazing that grows along the pane seams with damage.
 *  - the BEAMS = one InstancedBufferGeometry: per instance a cone (lens → focus) + a camera-facing white-hot core at the
 *    focus + a flat ground disc (spot / ring). Instances 0..6 = beams (lens: 0 only, prism: 7), 7..18 = falling-pane
 *    caustics (disc only), 19 = the shatter ring.
 *  - the MOTES = Points drifting down beam 0, positions computed in the vertex shader.
 *  - the MARKS = an instanced ground decal (scorch / glowing asphalt cooling to black glass / sand glass / rime / tinted).
 * Every per-frame value is a uniform or a small attribute rewrite; LOCAL coordinates (meshes flagged noOriginShift except
 * the marks, whose instances live relative to their mesh).
 */
export const LU = {
  uT: { value: 0 },
  uSun: { value: new THREE.Vector3(0, 1, 0) },
  uLight: { value: 1 },
  uR: { value: 200 },
  uT0: { value: 9 },
  uT1: { value: 1.2 },
  uCraze: { value: 0 },
  uSeam: { value: 0 },
  uWarm: { value: 0 },
  uCool: { value: 30 },
  uMA: { value: new THREE.Vector4() },
  uMB: { value: new THREE.Vector4() },
  uMOn: { value: 0 },
  uPx: { value: 1 },
};

// ─────────────────────────────── lens panes ───────────────────────────────
const PANE_VS = /* glsl */ `
attribute vec4 aP0; // r0, r1, a0 (inner), a1 (inner)
attribute vec4 aP1; // a0 (outer), a1 (outer), centroid x, centroid z (disc frame)
uniform float uR, uT0, uT1;
varying vec3 vW;
varying vec3 vN;
varying float vRn;
varying float vA;
varying float vEdge;
varying float vSeed;
void main() {
  float u = position.x;
  float s = position.y;
  float v = position.z;
  float r = mix(aP0.x, aP0.y, v);
  float a = mix(mix(aP0.z, aP1.x, v), mix(aP0.w, aP1.y, v), u);
  vec2 rd = vec2(cos(a), sin(a));
  float rn = clamp(r / uR, 0.0, 1.0);
  float h = 0.5 * mix(uT1, uT0, 1.0 - rn * rn);
  vec3 p = vec3(rd.x * r - aP1.z, s * h, rd.y * r - aP1.w);
  vec3 radial = vec3(rd.x, 0.0, rd.y);
  vec3 tang = vec3(-rd.y, 0.0, rd.x);
  float slope = (uT0 - uT1) * rn / uR;
  vec3 n = abs(normal.y) > 0.5 ? normalize(vec3(0.0, normal.y, 0.0) + radial * slope) : normalize(normal.x * tang + normal.z * radial);
  mat4 m = modelMatrix * instanceMatrix;
  vec4 w = m * vec4(p, 1.0);
  vW = w.xyz;
  vN = normalize(mat3(m) * n);
  vRn = rn;
  vA = a;
  float arc = abs(mix(aP0.w - aP0.z, aP1.y - aP1.x, v)) * r;
  float rl = aP0.y - aP0.x;
  vEdge = min(min(u, 1.0 - u) * arc, min(v, 1.0 - v) * rl);
  vSeed = fract(sin(aP1.z * 12.9898 + aP1.w * 78.233) * 43758.5453);
  gl_Position = projectionMatrix * viewMatrix * w;
}
`;

const PANE_FS = /* glsl */ `
uniform vec3 uSun;
uniform float uLight, uT, uCraze, uSeam, uWarm;
varying vec3 vW;
varying vec3 vN;
varying float vRn;
varying float vA;
varying float vEdge;
varying float vSeed;
void main() {
  vec3 V = normalize(cameraPosition - vW);
  vec3 N = normalize(vN);
  if (!gl_FrontFacing) N = -N;
  float ndv = abs(dot(N, V));
  float fres = pow(1.0 - ndv, 4.0);
  vec3 R = reflect(-V, N);
  vec3 sunCol = mix(vec3(1.0, 0.96, 0.86), vec3(1.0, 0.62, 0.32), uWarm);
  vec3 env = mix(vec3(0.62, 0.74, 0.86), vec3(0.32, 0.55, 0.92), clamp(R.y * 0.5 + 0.5, 0.0, 1.0)) * mix(0.25, 1.0, uLight);
  vec3 rainbow = 0.5 + 0.5 * cos(6.2831 * (fres * 1.6 + vRn * 0.8 + vec3(0.0, 0.33, 0.67)));
  float spec = pow(max(dot(R, uSun), 0.0), 380.0) * 24.0 * uLight;
  float through = pow(max(dot(-V, uSun), 0.0), 10.0) * uLight;
  float glint = smoothstep(0.955, 1.0, vRn) * pow(0.5 + 0.5 * cos(vA - uT * 0.7), 24.0) * 3.0;
  // crazing: pane seams light up with damage (each seam at its own threshold), plus fine spider lines near them
  float aa = fwidth(vEdge) * 1.5 + 0.35;
  float seam = (1.0 - smoothstep(0.0, aa, vEdge)) * step(vSeed, max(uCraze * 1.15, uSeam));
  float spider = (1.0 - smoothstep(0.0, 0.6, abs(sin(vEdge * 0.9 + vSeed * 40.0)) * 3.0)) * step(vEdge, 14.0) * uCraze * step(vSeed, uCraze);
  float crack = clamp(seam + spider * 0.6, 0.0, 1.0);
  vec3 col = env * (0.18 + fres * 1.1) + rainbow * fres * 0.55 * uLight + sunCol * (spec + through * 2.2 + glint * uLight)
    + vec3(1.3, 1.4, 1.5) * crack * (0.4 + uLight);
  float alpha = clamp(0.1 + fres * 0.75 + spec + through * 0.55 + glint * 0.3 + crack * 0.8, 0.0, 1.0);
  gl_FragColor = vec4(col, alpha);
}
`;

export function paneMaterial(): THREE.ShaderMaterial {
  return sharedMaterial('lens.pane', () => {
    const m = new THREE.ShaderMaterial({
      name: 'lens.pane',
      uniforms: { uR: LU.uR, uT0: LU.uT0, uT1: LU.uT1, uSun: LU.uSun, uLight: LU.uLight, uT: LU.uT, uCraze: LU.uCraze, uSeam: LU.uSeam, uWarm: LU.uWarm },
      vertexShader: PANE_VS,
      fragmentShader: PANE_FS,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    return m;
  });
}

/** One pane's base mesh: (u, side, v) grids on top / bottom + 4 walls; normals coded (x = tangent, y = up, z = radial). */
export function paneGeometry(nu = 6, nv = 3): THREE.BufferGeometry {
  const pos: number[] = [];
  const nor: number[] = [];
  const idx: number[] = [];
  const quad = (a: number, b: number, c: number, d: number, flip: boolean) => {
    if (flip) idx.push(a, c, b, a, d, c);
    else idx.push(a, b, c, a, c, d);
  };
  const vert = (u: number, s: number, v: number, nx: number, ny: number, nz: number) => {
    pos.push(u, s, v);
    nor.push(nx, ny, nz);
    return pos.length / 3 - 1;
  };
  for (const s of [1, -1]) {
    const base = pos.length / 3;
    for (let j = 0; j <= nv; j++) for (let i = 0; i <= nu; i++) vert(i / nu, s, j / nv, 0, s, 0);
    for (let j = 0; j < nv; j++)
      for (let i = 0; i < nu; i++) {
        const a = base + j * (nu + 1) + i;
        quad(a, a + 1, a + nu + 2, a + nu + 1, s < 0);
      }
  }
  // walls: v = 0 (inner, normal −radial), v = 1 (outer, +radial), u = 0 (−tangent), u = 1 (+tangent)
  const wall = (n: number, at: (k: number) => [number, number], nx: number, nz: number, flip: boolean) => {
    const base = pos.length / 3;
    for (let k = 0; k <= n; k++) {
      const [u, v] = at(k / n);
      vert(u, 1, v, nx, 0, nz);
      vert(u, -1, v, nx, 0, nz);
    }
    for (let k = 0; k < n; k++) {
      const a = base + k * 2;
      quad(a, a + 2, a + 3, a + 1, flip);
    }
  };
  wall(nu, (t) => [t, 0], 0, -1, true);
  wall(nu, (t) => [t, 1], 0, 1, false);
  wall(nv, (t) => [0, t], -1, 0, false);
  wall(nv, (t) => [1, t], 1, 0, true);
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  g.setIndex(idx);
  return g;
}

// ─────────────────────────────── beams + cores + ground discs ───────────────────────────────
const BEAM_VS = /* glsl */ `
attribute float aK;
attribute vec4 aA; // lens end xyz, radius
attribute vec4 aB; // focus xyz, radius
attribute vec4 aC; // rgb, intensity
attribute vec4 aM; // cone on, core size, disc size, disc kind (0 spot, 1 ring)
varying float vK;
varying float vT;
varying float vFace;
varying vec2 vQ;
varying vec4 vC;
varying float vKind;
varying float vTh;
void main() {
  vec3 A = aA.xyz;
  vec3 B = aB.xyz;
  vec3 ax = B - A;
  float L = max(length(ax), 1e-3);
  vec3 d = ax / L;
  vec3 e1 = normalize(cross(d, abs(d.y) < 0.95 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0)));
  vec3 e2 = cross(d, e1);
  vec3 W;
  vK = aK;
  vC = aC;
  vKind = aM.w;
  vQ = position.xz;
  vT = position.y;
  vFace = 1.0;
  vTh = atan(position.z, position.x);
  if (aK < 0.5) {
    float t = position.y;
    float r = mix(aA.w, aB.w, t);
    vec3 rad = position.x * e1 + position.z * e2;
    W = mix(A, B, t) + rad * r * aM.x;
    vec3 V = normalize(cameraPosition - W);
    vFace = abs(dot(rad, V));
  } else if (aK < 1.5) {
    vec3 camR = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
    vec3 camU = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
    vec3 toCam = normalize(cameraPosition - B);
    W = B + toCam * min(aM.y * 0.5, 6.0) + (position.x * camR + position.z * camU) * aM.y;
  } else {
    W = B + vec3(position.x, 0.0, position.z) * aM.z + vec3(0.0, 0.35, 0.0);
  }
  gl_Position = projectionMatrix * viewMatrix * vec4(W, 1.0);
}
`;

const BEAM_FS = /* glsl */ `
uniform float uT;
varying float vK;
varying float vT;
varying float vFace;
varying vec2 vQ;
varying vec4 vC;
varying float vKind;
varying float vTh;
void main() {
  vec3 col;
  if (vK < 0.5) {
    float t = vT;
    float n = 0.75 + 0.25 * sin(vTh * 9.0 + t * 38.0 - uT * 5.0) * sin(vTh * 4.0 - t * 17.0 + uT * 2.3);
    float k = (0.035 + 0.9 * pow(t, 7.0)) * pow(vFace, 1.6) * n;
    col = vC.rgb * vC.a * k;
  } else if (vK < 1.5) {
    float r2 = dot(vQ, vQ);
    float k = exp(-r2 * 4.0) * 1.6 + exp(-r2 * 30.0) * 5.0;
    col = mix(vC.rgb, vec3(1.0), 0.65) * vC.a * k;
  } else {
    float r = length(vQ);
    float k;
    if (vKind < 0.5) k = exp(-r * r * 3.5) * 1.2 + smoothstep(1.0, 0.82, r) * smoothstep(0.7, 0.92, r) * 0.6;
    else k = smoothstep(0.82, 0.95, r) * smoothstep(1.0, 0.96, r) * 2.5;
    col = vC.rgb * vC.a * k;
  }
  if (max(col.r, max(col.g, col.b)) < 0.002) discard;
  gl_FragColor = vec4(col, 1.0);
}
`;

export function beamMaterial(): THREE.ShaderMaterial {
  return sharedMaterial('lens.beam', () => {
    const m = new THREE.ShaderMaterial({
      name: 'lens.beam',
      uniforms: { uT: LU.uT },
      vertexShader: BEAM_VS,
      fragmentShader: BEAM_FS,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
    });
    return m;
  });
}

export const BEAM_SLOTS = 20;
export const CAUSTIC0 = 7;
export const RING_SLOT = 19;

/** The beam base: open cone (24 × 12), core quad, ground disc quad; instanced attributes aA aB aC aM (BEAM_SLOTS). */
export function beamGeometry(): THREE.InstancedBufferGeometry {
  const pos: number[] = [];
  const kind: number[] = [];
  const idx: number[] = [];
  const NS = 24;
  const NT = 12;
  for (let j = 0; j <= NT; j++) {
    const t = j / NT;
    for (let i = 0; i <= NS; i++) {
      const a = (i / NS) * Math.PI * 2;
      pos.push(Math.cos(a), t, Math.sin(a));
      kind.push(0);
    }
  }
  for (let j = 0; j < NT; j++)
    for (let i = 0; i < NS; i++) {
      const a = j * (NS + 1) + i;
      idx.push(a, a + 1, a + NS + 2, a, a + NS + 2, a + NS + 1);
    }
  for (const k of [1, 2]) {
    const b = pos.length / 3;
    pos.push(-1, 1, -1, 1, 1, -1, 1, 1, 1, -1, 1, 1);
    kind.push(k, k, k, k);
    idx.push(b, b + 1, b + 2, b, b + 2, b + 3);
  }
  const g = new THREE.InstancedBufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('aK', new THREE.Float32BufferAttribute(kind, 1));
  g.setIndex(idx);
  for (const n of ['aA', 'aB', 'aC', 'aM']) {
    const a = new THREE.InstancedBufferAttribute(new Float32Array(BEAM_SLOTS * 4), 4);
    a.setUsage(THREE.DynamicDrawUsage);
    g.setAttribute(n, a);
  }
  g.instanceCount = BEAM_SLOTS;
  return g;
}

// ─────────────────────────────── motes ───────────────────────────────
const MOTE_VS = /* glsl */ `
attribute vec4 aR;
uniform vec4 uMA;
uniform vec4 uMB;
uniform float uT, uMOn, uPx;
varying float vB;
void main() {
  vec3 A = uMA.xyz;
  vec3 B = uMB.xyz;
  vec3 d = normalize(B - A + vec3(0.0, -1e-4, 0.0));
  vec3 e1 = normalize(cross(d, abs(d.y) < 0.95 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0)));
  vec3 e2 = cross(d, e1);
  float t = fract(aR.x + uT * (0.006 + 0.01 * aR.y));
  t = 0.08 + 0.9 * t;
  float th = aR.z * 6.2831 + uT * (0.05 + 0.1 * aR.y);
  float r = sqrt(aR.w) * mix(uMA.w, uMB.w, t) * 0.92;
  vec3 W = mix(A, B, t) + (cos(th) * e1 + sin(th) * e2) * r;
  vec4 mv = viewMatrix * vec4(W, 1.0);
  float dist = max(1.0, -mv.z);
  gl_PointSize = clamp(900.0 / dist, 1.0, 5.0) * uPx * uMOn;
  vB = uMOn * (0.35 + 0.65 * t) * (0.6 + 0.4 * sin(uT * 3.0 + aR.y * 40.0));
  gl_Position = projectionMatrix * mv;
}
`;
const MOTE_FS = /* glsl */ `
varying float vB;
void main() {
  vec2 q = gl_PointCoord * 2.0 - 1.0;
  float k = exp(-dot(q, q) * 3.0) * vB;
  if (k < 0.01) discard;
  gl_FragColor = vec4(vec3(1.0, 0.92, 0.75) * k * 1.4, 1.0);
}
`;

export function moteMaterial(): THREE.ShaderMaterial {
  return sharedMaterial('lens.motes', () => {
    const m = new THREE.ShaderMaterial({
      name: 'lens.motes',
      uniforms: { uMA: LU.uMA, uMB: LU.uMB, uT: LU.uT, uMOn: LU.uMOn, uPx: LU.uPx },
      vertexShader: MOTE_VS,
      fragmentShader: MOTE_FS,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    return m;
  });
}

export function moteGeometry(n: number): THREE.BufferGeometry {
  const g = new THREE.BufferGeometry();
  const p = new Float32Array(n * 3);
  const r = new Float32Array(n * 4);
  let s = 9127;
  const rnd = () => {
    s = (s * 16807) % 2147483647;
    return s / 2147483647;
  };
  for (let i = 0; i < n * 4; i++) r[i] = rnd();
  g.setAttribute('position', new THREE.BufferAttribute(p, 3));
  g.setAttribute('aR', new THREE.BufferAttribute(r, 4));
  return g;
}

// ─────────────────────────────── ground marks ───────────────────────────────
/** Mark kinds (aMk.x). */
export const MK = { scorch: 0, glow: 1, glass: 2, rime: 3, tint: 4 } as const;

const MARK_VS = /* glsl */ `
attribute vec4 aMk; // kind, birth, heat, seed
attribute vec3 aCol;
varying vec2 vUv;
varying vec4 vMk;
varying vec3 vCol;
void main() {
  vUv = uv;
  vMk = aMk;
  vCol = aCol;
  gl_Position = projectionMatrix * viewMatrix * modelMatrix * instanceMatrix * vec4(position, 1.0);
}
`;
const MARK_FS = /* glsl */ `
uniform float uT, uCool;
varying vec2 vUv;
varying vec4 vMk;
varying vec3 vCol;
float h21(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float vn(vec2 p) {
  vec2 i = floor(p); vec2 f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(h21(i), h21(i + vec2(1.0, 0.0)), f.x), mix(h21(i + vec2(0.0, 1.0)), h21(i + vec2(1.0, 1.0)), f.x), f.y);
}
void main() {
  vec2 p = vUv * 2.0 - 1.0;
  float d = length(p);
  float n = vn(p * 3.0 + vMk.w * 17.0) * 0.6 + vn(p * 7.0 - vMk.w * 5.0) * 0.4;
  float m = smoothstep(1.0, 0.45, d + (n - 0.5) * 0.55);
  if (m < 0.01) discard;
  float age = max(0.0, uT - vMk.y);
  float hot = clamp(1.0 - age / uCool, 0.0, 1.0) * vMk.z;
  hot *= hot;
  int k = int(vMk.x + 0.5);
  vec3 col;
  float a = m * 0.88;
  if (k == 0) {
    col = vec3(0.045, 0.04, 0.035) + vec3(2.2, 0.7, 0.15) * hot * smoothstep(0.7, 0.0, d);
  } else if (k == 1) {
    col = mix(vec3(0.02, 0.022, 0.026), vec3(3.6, 1.15, 0.22), hot) + vec3(0.06) * pow(n, 6.0);
  } else if (k == 2) {
    float sheen = pow(1.0 - abs(p.x * 0.6 + p.y * 0.8), 8.0) * 0.5;
    col = vec3(0.05, 0.08, 0.09) + vec3(0.5, 0.65, 0.7) * sheen + vec3(2.5, 1.2, 0.4) * hot;
  } else if (k == 3) {
    float sp = step(0.93, h21(floor(vUv * 60.0) + floor(uT * 3.0)));
    col = vec3(0.78, 0.88, 1.0) * (0.9 + n * 0.3) + vec3(1.5) * sp * 0.6;
    a = m * 0.8;
  } else {
    col = vCol * (0.35 + 0.25 * n) + vCol * 2.6 * hot;
  }
  gl_FragColor = vec4(col, a);
}
`;

export function markMaterial(): THREE.ShaderMaterial {
  return sharedMaterial('lens.marks', () => {
    const m = new THREE.ShaderMaterial({
      name: 'lens.marks',
      uniforms: { uT: LU.uT, uCool: LU.uCool },
      vertexShader: MARK_VS,
      fragmentShader: MARK_FS,
      transparent: true,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -4,
      polygonOffsetUnits: -4,
    });
    return m;
  });
}
