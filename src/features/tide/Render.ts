import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { addUpdateRange, setUpdateRange } from '../../core/nogc';
import { warmMaterials } from '../../core/warm';
import { buildPersonGeometry } from '../exodus/Walkers';
import { Agents, MODE, ST } from './Agents';
import { TIDE } from './config';

/**
 * T8-N07 · drawing twenty thousand people in two draw calls.
 *  - FAR: every person is a camera-facing (cylindrical) quad whose fragment shader cuts a running / climbing / waving /
 *    lying silhouette (head, hair, shirt, swinging legs, arms) out of it: 2 triangles a person, no texture.
 *  - NEAR: the K people nearest the camera (radius adapts so at most K are inside) are 80-triangle box people with a
 *    procedural pose per mode (run, push, climb, surf, swim, lie, tumble, cheer); the far quads inside that radius hide.
 * Both read the same 12 floats per person: x z vx vz · t0 y vy mode · yaw seed born end. The GPU extrapolates
 * p(t) = p0 + v (t − t0) (+ gravity while flying), so the CPU re-anchors a person only every `refreshS` (a ring) or when
 * its pose / course changes (urgent); uploads are coalesced 128-person blocks. LOCAL coordinates, mesh noOriginShift
 * (the system shifts the agents and re-anchors everyone on an origin shift).
 */

const STRIDE = 12;
const BLOCK = 128;

const COMMON_PARS = /* glsl */ `
attribute vec4 iA;
attribute vec4 iB;
attribute vec4 iC;
uniform float uTT;
uniform vec3 uShirt[10];
uniform vec3 uPants[6];
uniform vec3 uSkin[4];
uniform vec3 uHair[4];
float tHash(float n) { return fract(sin(n * 12.9898 + 4.1414) * 43758.5453); }
vec3 tRotX(vec3 p, vec3 piv, float a) {
  vec3 q = p - piv;
  float c = cos(a), s = sin(a);
  return vec3(q.x, q.y * c - q.z * s, q.y * s + q.z * c) + piv;
}
vec3 tRotZ(vec3 p, vec3 piv, float a) {
  vec3 q = p - piv;
  float c = cos(a), s = sin(a);
  return vec3(q.x * c - q.y * s, q.x * s + q.y * c, q.z) + piv;
}
vec3 tP; float tYaw; float tScale; float tSpd; float tAge; float tSeed; float tSoot; int tM;
const vec3 T_CHAR = vec3(0.075, 0.068, 0.062);
void tideEval() {
  // iB.w = mode + soot × 0.9 (T8-N07-b: blasted people are charcoal-sooted, fading out)
  float m = iB.w;
  tM = int(m);
  tSoot = fract(m) * 1.111;
  float fly = tM == 7 ? 1.0 : 0.0;
  tAge = clamp(uTT - iB.x, 0.0, fly > 0.5 ? 3.0 : 0.7);
  tP = vec3(iA.x + iA.z * tAge, iB.y + iB.z * tAge - fly * 4.9 * tAge * tAge, iA.y + iA.w * tAge);
  tSpd = length(iA.zw);
  tYaw = (tSpd > 0.3 && tM <= 2) ? atan(iA.z, iA.w) : iC.x;
  tSeed = iC.y;
  tScale = (0.92 + 0.16 * tHash(tSeed * 91.0)) * clamp((uTT - iC.z) * 3.0, 0.0, 1.0);
  if (iC.w > 0.0) tScale *= clamp((iC.w - uTT) * 2.0, 0.0, 1.0);
  if (tM == 0) tScale = 0.0;
}
`;

// ───────────────────────────── NEAR: box people ─────────────────────────────
const NEAR_PARS = COMMON_PARS + /* glsl */ `
attribute float aPart;
attribute float aTone;
varying vec3 vWCol;
vec3 wPos;
`;

const NEAR_POSE = /* glsl */ `
{
  tideEval();
  vec3 L = position;
  float ph = uTT * (2.0 + tSpd * 2.4) + tSeed * 40.0;
  float cl = sin(uTT * 5.0 + tSeed * 30.0);
  float sw = 0.0;
  if (tM == 1) sw = sin(ph) * clamp(tSpd * 0.22, 0.15, 0.9);
  else if (tM == 2) sw = sin(ph * 0.6) * 0.25;
  else if (tM == 3) sw = cl * 0.5;
  else if (tM == 4 || tM == 7) sw = sin(uTT * 7.0 + tSeed * 17.0) * 0.6;
  // legs (hips)
  if (aPart > 1.5 && aPart < 3.5) L = tRotX(L, vec3(0.0, 0.92, 0.0), aPart < 2.5 ? sw : -sw);
  // arms (shoulders); the phone box tucks into the right arm
  if (aPart > 3.5) {
    bool right = aPart > 4.5;
    float a = right ? sw * 1.1 : -sw * 1.1;
    if (tM == 2) a = -1.35 + (right ? 0.18 : -0.18) * sin(ph);
    else if (tM == 3) a = -2.9 + (right ? 0.45 : -0.45) * cl;
    else if (tM == 4 || tM == 7 || tM == 8) a = -2.75 + sin(uTT * (tM == 8 ? 8.0 : 11.0) + tSeed * 20.0 + aPart * 1.9) * 0.55;
    else if (tM == 5) a = uTT * 4.0 + tSeed * 10.0 + (right ? 3.1416 : 0.0);
    else if (tM == 6) a = -0.4;
    if (aPart > 5.5) L = vec3(-0.27, 1.1, 0.0);
    else L = tRotX(L, vec3(0.0, 1.42, 0.0), a);
  }
  float lean = tM == 1 ? clamp(tSpd * 0.04, 0.0, 0.22) : tM == 2 ? 0.32 : tM == 3 ? -0.12 : 0.0;
  L = tRotX(L, vec3(0.0), lean);
  if (tM == 1) L.y += abs(sin(ph)) * 0.06 * clamp(tSpd * 0.4, 0.0, 1.0);
  if (tM == 8) L.y += abs(sin(uTT * 6.0 + tSeed * 9.0)) * 0.25;
  if (tM == 5) L = tRotX(L, vec3(0.0, 1.0, 0.0), 1.45);
  if (tM == 6) { L = tRotX(L, vec3(0.0), -1.5); L.y += 0.14; }
  if (tM == 7) {
    float a = tAge * (3.0 + tHash(tSeed * 13.0) * 4.0);
    L = tRotX(L, vec3(0.0, 0.95, 0.0), a);
    L = tRotZ(L, vec3(0.0, 0.95, 0.0), a * 0.6);
  }
  float cy = cos(tYaw), sy = sin(tYaw);
  wPos = vec3(L.x * cy + L.z * sy, L.y, -L.x * sy + L.z * cy) * tScale + tP;
  int t = int(aTone + 0.5);
  if (t == 0) vWCol = uSkin[int(tHash(tSeed * 31.0 + 1.0) * 3.99)];
  else if (t == 1) vWCol = uShirt[int(tHash(tSeed * 31.0 + 2.0) * 9.99)];
  else if (t == 2) vWCol = uPants[int(tHash(tSeed * 31.0 + 5.0) * 5.99)];
  else if (t == 3) vWCol = uHair[int(tHash(tSeed * 31.0 + 7.0) * 3.99)];
  else vWCol = uShirt[int(tHash(tSeed * 31.0 + 2.0) * 9.99)];
  vWCol = mix(vWCol, T_CHAR, tSoot * 0.7);
  objectNormal = vec3(objectNormal.x * cy + objectNormal.z * sy, objectNormal.y, -objectNormal.x * sy + objectNormal.z * cy);
}
`;

// ───────────────────────────── FAR: silhouette quads ─────────────────────────────
const FAR_PARS = COMMON_PARS + /* glsl */ `
uniform vec2 uCamXZ;
uniform float uNear2;
uniform float uFar2;
varying vec2 vQ;
varying float vLie;
varying float vArms;
varying float vSw;
varying vec3 vSkin;
varying vec3 vShirt;
varying vec3 vPants;
varying vec3 vHairC;
vec3 wPos;
`;

const FAR_POSE = /* glsl */ `
{
  tideEval();
  vec2 dd = tP.xz - uCamXZ;
  float d2 = dot(dd, dd);
  if (d2 < uNear2 || d2 > uFar2) tScale = 0.0;
  vec3 camR = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
  vec2 rh = normalize(camR.xz + vec2(1e-5, 0.0));
  bool lie = tM == 5 || tM == 6;
  float W = lie ? 1.9 : 0.66;
  float H = lie ? 0.55 : 2.0;
  vec3 off = vec3(rh.x, 0.0, rh.y) * position.x * W + vec3(0.0, position.y * H, 0.0);
  if (tM == 5) off.y -= 0.3;
  if (tM == 7) off.y += 0.4 * sin(tAge * 5.0 + tSeed * 9.0);
  wPos = tP + off * tScale;
  vec2 tc = normalize(cameraPosition.xz - tP.xz + vec2(1e-4, 0.0));
  objectNormal = normalize(vec3(rh.x, 0.0, rh.y) * position.x * 1.6 + vec3(tc.x, 0.25, tc.y));
  vQ = lie ? vec2((position.y - 0.5) * 0.55, (position.x + 0.5) * 1.9) : vec2(position.x * 0.66, position.y * 2.0);
  vLie = lie ? 1.0 : 0.0;
  vArms = (tM == 3 || tM == 4 || tM == 7 || tM == 8) ? 1.0 : (tM == 2 ? 0.5 : 0.0);
  float ph = uTT * (2.0 + tSpd * 2.4) + tSeed * 40.0;
  vSw = tM == 1 ? sin(ph) * clamp(tSpd * 0.22, 0.15, 0.9) : tM == 3 ? sin(uTT * 5.0 + tSeed * 30.0) * 0.5 : tM == 2 ? 0.15 : 0.0;
  vSkin = uSkin[int(tHash(tSeed * 31.0 + 1.0) * 3.99)];
  vShirt = uShirt[int(tHash(tSeed * 31.0 + 2.0) * 9.99)];
  vPants = uPants[int(tHash(tSeed * 31.0 + 5.0) * 5.99)];
  vHairC = uHair[int(tHash(tSeed * 31.0 + 7.0) * 3.99)];
  float sk = tSoot * 0.7;
  vSkin = mix(vSkin, T_CHAR, sk);
  vShirt = mix(vShirt, T_CHAR, sk);
  vPants = mix(vPants, T_CHAR, sk * 0.8);
}
`;

const FAR_FRAG_PARS = /* glsl */ `
varying vec2 vQ;
varying float vLie;
varying float vArms;
varying float vSw;
varying vec3 vSkin;
varying vec3 vShirt;
varying vec3 vPants;
varying vec3 vHairC;
`;

const FAR_FRAG = /* glsl */ `
{
  vec2 q = vQ;
  float ax = abs(q.x);
  int part = -1;
  vec2 hq = q - vec2(0.0, 1.58);
  if (dot(hq, hq) < 0.0144) part = hq.y > 0.035 ? 3 : 0;
  else if (ax < 0.2 && q.y > 0.88 && q.y < 1.47) part = 1;
  else if (q.y <= 0.9) {
    float k = (0.9 - q.y) * 0.3 * vSw;
    if (abs(q.x - 0.1 - k) < 0.075 || abs(q.x + 0.1 + k) < 0.075) part = 2;
  }
  if (part < 0) {
    if (vArms > 0.75) {
      if (ax > 0.13 && ax < 0.24 && q.y > 1.3 && q.y < 1.98) part = q.y > 1.86 ? 0 : 1;
    } else if (vArms > 0.25) {
      if (ax > 0.16 && ax < 0.27 && q.y > 1.12 && q.y < 1.44) part = 1;
    } else if (ax > 0.2 && ax < 0.29 && q.y > 0.86 && q.y < 1.45) part = q.y < 0.96 ? 0 : 1;
  }
  if (part < 0) discard;
  diffuseColor.rgb = part == 0 ? vSkin : part == 1 ? vShirt : part == 2 ? vPants : vHairC;
}
`;

const SHIRTS = [0xff7a6b, 0xffb38a, 0x9ee0c8, 0x5cc8d6, 0xb8a6e8, 0xffe39a, 0xfff4e0, 0x3f6e9e, 0xb8302a, 0x4f9a5a];
const PANTS = [0x2e3a55, 0x3f5f8a, 0xc8b48a, 0x1f2226, 0x6b6f78, 0x8a5a44];
const SKIN = [0xf1c9a5, 0xd9a47c, 0xa8704c, 0x6e4630];
const HAIR = [0x1b1612, 0x5a3a22, 0xd6b46a, 0x9a9a9a];

function colors(list: number[]): THREE.Vector3[] {
  const c = new THREE.Color();
  return list.map((h) => {
    c.setHex(h);
    return new THREE.Vector3(c.r, c.g, c.b);
  });
}

export class TideRender {
  readonly far: THREE.Mesh;
  readonly near: THREE.Mesh;
  private farGeo: THREE.InstancedBufferGeometry;
  private nearGeo: THREE.InstancedBufferGeometry;
  private farMat: THREE.MeshLambertMaterial;
  private nearMat: THREE.MeshLambertMaterial;
  private buf: Float32Array;
  private ib: THREE.InstancedInterleavedBuffer;
  private nbuf: Float32Array;
  private nib: THREE.InstancedInterleavedBuffer;
  private dirty: Uint8Array;
  private cursor = 0;
  private hist = new Int32Array(32);
  readonly nearCap: number;
  /** Near list this frame (agent indices) + radius. */
  readonly nearIdx: Int32Array;
  nearN = 0;
  nearR = 0;
  /** People within 150 m of the camera (weighted 1 → 0), for the roar. */
  hear = 0;
  /** T8-N07-b: people drawn by a C01 pool handle instead (Hands.ts): their box person hides. */
  readonly skip: Uint8Array;
  private U = {
    uTT: { value: 0 },
    uCamXZ: { value: new THREE.Vector2() },
    uNear2: { value: 0 },
    uFar2: { value: 1e12 },
    uShirt: { value: colors(SHIRTS) },
    uPants: { value: colors(PANTS) },
    uSkin: { value: colors(SKIN) },
    uHair: { value: colors(HAIR) },
  };

  constructor(private ctx: GameContext, readonly cap: number, parent: THREE.Object3D) {
    const mobile = ctx.quality.isMobile;
    this.nearCap = mobile ? TIDE.nearCapPhone : ctx.quality.level === 'low' ? Math.round(TIDE.nearCapPhone * 1.5) : TIDE.nearCap;
    this.buf = new Float32Array(cap * STRIDE);
    this.ib = new THREE.InstancedInterleavedBuffer(this.buf, STRIDE).setUsage(THREE.DynamicDrawUsage);
    this.nbuf = new Float32Array(this.nearCap * STRIDE);
    this.nib = new THREE.InstancedInterleavedBuffer(this.nbuf, STRIDE).setUsage(THREE.DynamicDrawUsage);
    this.dirty = new Uint8Array(Math.ceil(cap / BLOCK));
    this.nearIdx = new Int32Array(this.nearCap);
    this.skip = new Uint8Array(cap);

    // far quads
    const fg = new THREE.InstancedBufferGeometry();
    fg.setAttribute('position', new THREE.Float32BufferAttribute([-0.5, 0, 0, 0.5, 0, 0, 0.5, 1, 0, -0.5, 1, 0], 3));
    fg.setAttribute('normal', new THREE.Float32BufferAttribute([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1], 3));
    fg.setIndex([0, 1, 2, 0, 2, 3]);
    this.attach(fg, this.ib);
    fg.instanceCount = 0;
    fg.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e7);
    this.farGeo = fg;
    this.farMat = this.material('tide-far-v2', FAR_PARS, FAR_POSE, true);
    this.far = new THREE.Mesh(fg, this.farMat);

    // near box people
    const base = buildPersonGeometry();
    const ng = new THREE.InstancedBufferGeometry();
    for (const k of ['position', 'normal', 'aPart', 'aTone']) ng.setAttribute(k, base.getAttribute(k));
    this.attach(ng, this.nib);
    ng.instanceCount = 0;
    ng.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e7);
    this.nearGeo = ng;
    this.nearMat = this.material('tide-near-v2', NEAR_PARS, NEAR_POSE, false);
    this.near = new THREE.Mesh(ng, this.nearMat);
    base.dispose();

    for (const m of [this.far, this.near]) {
      m.frustumCulled = false;
      m.userData.owner = 'tide';
      m.userData.noOriginShift = true;
      m.visible = false;
      parent.add(m);
    }
    this.far.name = 'tide.far';
    this.near.name = 'tide.near';
    try {
      warmMaterials(ctx, [
        { material: this.farMat, geometry: fg },
        { material: this.nearMat, geometry: ng },
      ]);
    } catch {
      /* best effort */
    }
  }

  private attach(g: THREE.InstancedBufferGeometry, ib: THREE.InstancedInterleavedBuffer): void {
    g.setAttribute('iA', new THREE.InterleavedBufferAttribute(ib, 4, 0));
    g.setAttribute('iB', new THREE.InterleavedBufferAttribute(ib, 4, 4));
    g.setAttribute('iC', new THREE.InterleavedBufferAttribute(ib, 4, 8));
  }

  private material(key: string, pars: string, pose: string, far: boolean): THREE.MeshLambertMaterial {
    const mat = new THREE.MeshLambertMaterial({ color: 0xffffff });
    mat.name = key;
    const U = this.U;
    mat.onBeforeCompile = (sh) => {
      Object.assign(sh.uniforms, U);
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\n' + pars)
        .replace('#include <beginnormal_vertex>', '#include <beginnormal_vertex>\n' + pose)
        .replace('#include <begin_vertex>', 'vec3 transformed = wPos;');
      if (far) {
        sh.fragmentShader = sh.fragmentShader
          .replace('#include <common>', '#include <common>\n' + FAR_FRAG_PARS)
          .replace('#include <color_fragment>', '#include <color_fragment>\n' + FAR_FRAG);
      } else {
        sh.fragmentShader = sh.fragmentShader
          .replace('#include <common>', '#include <common>\nvarying vec3 vWCol;')
          .replace('#include <color_fragment>', '#include <color_fragment>\ndiffuseColor.rgb = vWCol;');
      }
    };
    mat.customProgramCacheKey = () => key;
    return mat;
  }

  /** Write person i's current state as its GPU anchor (sim clock t). */
  anchor(A: Agents, i: number, t: number): void {
    const b = this.buf, o = i * STRIDE;
    this.write(b, o, A, i, t);
    this.dirty[(i / BLOCK) | 0] = 1;
  }

  private write(b: Float32Array, o: number, A: Agents, i: number, t: number): void {
    b[o] = A.x[i];
    b[o + 1] = A.z[i];
    const m = A.mode[i];
    const still = m === MODE.climb || m === MODE.fallen || m === MODE.cheer;
    b[o + 2] = still ? 0 : A.vx[i];
    b[o + 3] = still ? 0 : A.vz[i];
    b[o + 4] = t;
    b[o + 5] = A.y[i];
    b[o + 6] = A.vy[i];
    const so = A.soot[i];
    b[o + 7] = m === MODE.hidden ? 0 : m + (so > 0.004 ? Math.min(1, so) * 0.9 : 0);
    b[o + 8] = A.yaw[i];
    b[o + 9] = A.seed[i];
    b[o + 11] = A.end[i];
  }

  /** A new person fades in from now. */
  born(i: number, t: number): void {
    this.buf[i * STRIDE + 10] = t;
  }

  /** Everyone re-anchors (origin shift / clear). */
  all(): void {
    this.dirty.fill(1);
  }

  /** Per frame: ring + urgent anchors, the near pick, uploads. cam = LOCAL camera position. */
  update(A: Agents, t: number, refreshS: number, dt: number, camX: number, camZ: number): void {
    this.U.uTT.value = t;
    const top = A.top;
    this.farGeo.instanceCount = top;
    const vis = A.live > 0;
    this.far.visible = vis;
    if (!vis) {
      this.near.visible = false;
      this.nearN = 0;
      this.flush();
      return;
    }
    // 1 · anchors
    const per = Math.min(top, Math.ceil((top * Math.max(dt, 0.001)) / Math.max(0.05, refreshS)));
    for (let k = 0; k < per; k++) {
      if (this.cursor >= top) this.cursor = 0;
      const i = this.cursor++;
      if (A.st[i] !== ST.none) this.anchor(A, i, t);
    }
    const urg = A.urgent;
    for (let i = 0; i < top; i++) {
      if (urg[i]) {
        urg[i] = 0;
        this.anchor(A, i, t);
      }
    }
    // 2 · the near pick (same extrapolation as the far shader): a distance histogram picks the radius holding ≤ K
    const b = this.buf;
    const R = TIDE.nearDist, R2 = R * R;
    const K = this.nearCap;
    const h = this.hist;
    h.fill(0);
    let cn = 0;
    let hear = 0;
    for (let i = 0; i < top; i++) {
      const d2 = this.d2(b, i, t, camX, camZ);
      if (d2 < 22500) hear += 1 - d2 / 22500;
      if (d2 >= R2) continue;
      h[Math.min(31, ((d2 / R2) * 32) | 0)]++;
      cn++;
    }
    this.hear = hear;
    let r2 = R2;
    if (cn > K) {
      let acc = 0, bk = 0;
      for (; bk < 32; bk++) {
        if (acc + h[bk] > K) break;
        acc += h[bk];
      }
      r2 = (bk / 32) * R2;
    }
    let nn = 0;
    const nb = this.nbuf;
    if (r2 > 0) {
      for (let i = 0; i < top && nn < K; i++) {
        if (this.d2(b, i, t, camX, camZ) >= r2) continue;
        this.nearIdx[nn] = i;
        const o = nn * STRIDE;
        this.write(nb, o, A, i, t);
        nb[o + 10] = b[i * STRIDE + 10];
        if (this.skip[i]) nb[o + 7] = 0;
        nn++;
      }
    }
    this.nearN = nn;
    this.nearR = Math.sqrt(r2);
    this.U.uNear2.value = r2;
    this.U.uCamXZ.value.set(camX, camZ);
    this.U.uFar2.value = TIDE.farDist * TIDE.farDist;
    this.nearGeo.instanceCount = nn;
    this.near.visible = nn > 0;
    if (nn > 0) setUpdateRange(this.nib, nn * STRIDE, 0);
    this.flush();
  }

  /** Horizontal distance² of person i's GPU position to the camera (Infinity when hidden). */
  private d2(b: Float32Array, i: number, t: number, camX: number, camZ: number): number {
    const o = i * STRIDE;
    const m = b[o + 7];
    if (m < 1) return Infinity;
    const lim = (m | 0) === MODE.fly ? 3 : 0.7;
    let age = t - b[o + 4];
    if (age < 0) age = 0;
    else if (age > lim) age = lim;
    const dx = b[o] + b[o + 2] * age - camX, dz = b[o + 1] + b[o + 3] * age - camZ;
    return dx * dx + dz * dz;
  }

  /**
   * Person i's GPU position now (feet, LOCAL, the same extrapolation as the shaders) → out; false = hidden. Hands.ts
   * puts the C01 body exactly where the box person was, so the swap never pops.
   */
  posOf(i: number, t: number, out: { x: number; y: number; z: number; yaw: number }): boolean {
    const b = this.buf, o = i * STRIDE;
    const m = b[o + 7];
    if (m < 1) return false;
    const fly = (m | 0) === MODE.fly;
    let age = t - b[o + 4];
    if (age < 0) age = 0;
    else if (age > (fly ? 3 : 0.7)) age = fly ? 3 : 0.7;
    out.x = b[o] + b[o + 2] * age;
    out.z = b[o + 1] + b[o + 3] * age;
    out.y = b[o + 5] + b[o + 6] * age - (fly ? 4.9 * age * age : 0);
    const vx = b[o + 2], vz = b[o + 3];
    out.yaw = vx * vx + vz * vz > 0.09 && (m | 0) <= MODE.push ? Math.atan2(vx, vz) : b[o + 8];
    return true;
  }

  /** Coalesce dirty blocks into upload ranges. */
  private flush(): void {
    const d = this.dirty, nB = d.length;
    let k = 0;
    while (k < nB) {
      if (!d[k]) {
        k++;
        continue;
      }
      const s = k;
      while (k < nB && d[k]) d[k++] = 0;
      const start = s * BLOCK * STRIDE;
      const end = Math.min(this.cap, k * BLOCK) * STRIDE;
      addUpdateRange(this.ib, start, end - start);
    }
  }

  dispose(): void {
    this.far.removeFromParent();
    this.near.removeFromParent();
    this.farGeo.dispose();
    this.nearGeo.dispose();
    this.farMat.dispose();
    this.nearMat.dispose();
  }
}
