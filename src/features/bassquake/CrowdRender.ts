import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { addUpdateRange, setUpdateRange } from '../../core/nogc';
import { warmMaterials } from '../../core/warm';
import { buildPersonGeometry } from '../exodus/Walkers';
import { BQ } from './config';

/**
 * T8-N11 · 15 000 festival-goers in two draw calls (T8-N07's tide renderer, re-cut for a festival). Positions are in
 * the SITE frame (the meshes are children of the site root, so the floating origin moves them for free).
 *  - FAR: a camera-facing quad per person, the fragment cuts the silhouette (arms up / pumping / filming with a phone
 *    that glows at night, lying, surfing on the hands, flying).
 *  - NEAR: the K nearest as 8-box people with the same poses.
 * The beat is GPU-side: `uBeat` (the set's beat, fractional) + `uEnergy` drive everybody's jump with a per-person jitter,
 * so the field bounces as one at zero CPU cost. 12 floats per person: x z vx vz · t0 y vy mode · yaw seed born end.
 * Modes: 0 hidden · 1 dance · 2 run · 3 lie · 4 fly · 5 surf · 6 charge · 7 tumble · 8 hold (the wall of death's line).
 */

const STRIDE = 12;
const BLOCK = 128;

export const MODE = { hidden: 0, dance: 1, run: 2, lie: 3, fly: 4, surf: 5, charge: 6, tumble: 7, hold: 8 } as const;

const COMMON_PARS = /* glsl */ `
attribute vec4 iA;
attribute vec4 iB;
attribute vec4 iC;
uniform float uTT;
uniform float uBeat;
uniform float uEnergy;
uniform float uHands;
uniform float uNight;
uniform vec3 uShirt[10];
uniform vec3 uPants[6];
uniform vec3 uSkin[4];
uniform vec3 uHair[5];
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
vec3 tP; float tYaw; float tScale; float tSpd; float tAge; float tSeed; int tM;
float tHop; float tArmL; float tArmR; float tSway; float tPhone; float tLegs;
void bqEval() {
  tM = int(iB.w + 0.01);
  float fly = tM == 4 ? 1.0 : 0.0;
  tAge = clamp(uTT - iB.x, 0.0, fly > 0.5 ? 4.0 : 0.8);
  tP = vec3(iA.x + iA.z * tAge, iB.y + iB.z * tAge - fly * 4.9 * tAge * tAge, iA.y + iA.w * tAge);
  tSpd = length(iA.zw);
  tYaw = (tSpd > 0.3 && (tM == 2 || tM == 6)) ? atan(iA.z, iA.w) : iC.x;
  tSeed = iC.y;
  tScale = (0.9 + 0.18 * tHash(tSeed * 91.0)) * clamp((uTT - iC.z) * 2.0, 0.0, 1.0);
  if (iC.w > 0.0) tScale *= clamp((iC.w - uTT) * 1.5, 0.0, 1.0);
  if (tM == 0) tScale = 0.0;
  // the dance: jumpers / swayers / filmers, everyone on the beat (jitter ±0.08 beat)
  float style = tHash(tSeed * 7.0);
  float f = fract(uBeat + (tHash(tSeed * 3.0) - 0.5) * 0.16);
  float hop = 4.0 * f * (1.0 - f);
  float e = uEnergy;
  tHop = 0.0; tArmL = 0.0; tArmR = 0.0; tSway = 0.0; tPhone = 0.0; tLegs = 0.0;
  if (tM == 1) {
    bool hands = tHash(tSeed * 11.0) < uHands;
    if (style < 0.58) {
      tHop = pow(e, 1.4) * (0.22 + 0.42 * tHash(tSeed * 5.0)) * hop;
      tLegs = tHop * 1.2;
      float pump = -1.3 - 1.4 * e * (1.0 - hop);
      tArmL = hands ? -2.85 + 0.2 * hop : pump;
      tArmR = hands ? -2.85 + 0.2 * hop : pump * (tHash(tSeed * 13.0) < 0.5 ? 1.0 : 0.6);
    } else if (style < 0.86) {
      tSway = sin(uBeat * 3.14159 + tSeed * 6.0) * (0.06 + 0.08 * e);
      tHop = 0.05 * e * hop;
      tArmL = hands ? -2.9 : -0.35 - 0.6 * e * hop;
      tArmR = hands ? -2.9 : -0.35 - 0.6 * e * (1.0 - hop);
    } else {
      tPhone = 1.0;
      tHop = 0.08 * e * hop;
      tArmR = -2.75;
      tArmL = hands ? -2.9 : -0.3;
    }
  } else if (tM == 5) { tArmL = -2.9; tArmR = -2.9; }
  else if (tM == 6) { tArmL = -1.6 + sin(uTT * 13.0 + tSeed * 9.0) * 0.6; tArmR = -1.6 - sin(uTT * 13.0 + tSeed * 9.0) * 0.6; }
  else if (tM == 8) { tArmL = -2.7 + sin(uTT * 9.0 + tSeed * 9.0) * 0.3; tArmR = -2.7; tHop = 0.12 * hop; }
  else if (tM == 2) { float ph = uTT * (2.0 + tSpd * 2.4) + tSeed * 40.0; tArmL = sin(ph) * 0.9; tArmR = -sin(ph) * 0.9; }
  else if (tM == 4 || tM == 7) { tArmL = -2.6 + sin(uTT * 11.0 + tSeed * 20.0) * 0.6; tArmR = -2.6 + sin(uTT * 9.0 + tSeed * 13.0) * 0.6; }
}
vec3 bqShirt() { return uShirt[int(tHash(tSeed * 31.0 + 2.0) * 9.99)]; }
`;

// ───────────────────────────── NEAR: box people ─────────────────────────────
const NEAR_PARS = COMMON_PARS + /* glsl */ `
attribute float aPart;
attribute float aTone;
varying vec3 vWCol;
varying float vEm;
vec3 wPos;
`;

const NEAR_POSE = /* glsl */ `
{
  bqEval();
  vec3 L = position;
  float ph = uTT * (2.0 + tSpd * 2.4) + tSeed * 40.0;
  float sw = (tM == 2 || tM == 6) ? sin(ph) * clamp(tSpd * 0.22, 0.2, 0.9) : 0.0;
  if (aPart > 1.5 && aPart < 3.5) {
    L = tRotX(L, vec3(0.0, 0.92, 0.0), aPart < 2.5 ? sw : -sw);
    L.y += tLegs * 0.0;
  }
  if (aPart > 3.5) {
    bool right = aPart > 4.5;
    float a = right ? tArmR : tArmL;
    if (aPart > 5.5) {
      if (tPhone < 0.5) L = vec3(0.0);
      else L = tRotX(L - vec3(0.0, 0.0, 0.0), vec3(0.0, 1.42, 0.0), a);
    } else L = tRotX(L, vec3(0.0, 1.42, 0.0), a);
  }
  L.x += tSway * L.y;
  float lean = tM == 2 ? clamp(tSpd * 0.04, 0.0, 0.22) : tM == 6 ? 0.35 : 0.0;
  L = tRotX(L, vec3(0.0), lean);
  L.y += tHop;
  if (tM == 3) { L = tRotX(L, vec3(0.0), -1.5); L.y += 0.14; }
  if (tM == 5) { L = tRotX(L, vec3(0.0, 0.9, 0.0), -1.5); }
  if (tM == 4 || tM == 7) {
    float a = tAge * (3.0 + tHash(tSeed * 13.0) * 4.0);
    L = tRotX(L, vec3(0.0, 0.95, 0.0), tM == 7 ? -1.2 - 0.3 * sin(a) : a);
    L = tRotZ(L, vec3(0.0, 0.95, 0.0), a * 0.6);
    if (tM == 7) L.y = max(L.y - 0.6, 0.05);
  }
  float cy = cos(tYaw), sy = sin(tYaw);
  wPos = vec3(L.x * cy + L.z * sy, L.y, -L.x * sy + L.z * cy) * tScale + tP;
  int t = int(aTone + 0.5);
  vEm = 0.0;
  if (t == 0) vWCol = uSkin[int(tHash(tSeed * 31.0 + 1.0) * 3.99)];
  else if (t == 1) vWCol = bqShirt();
  else if (t == 2) vWCol = uPants[int(tHash(tSeed * 31.0 + 5.0) * 5.99)];
  else if (t == 3) vWCol = uHair[int(tHash(tSeed * 31.0 + 7.0) * 4.99)];
  else { vWCol = vec3(0.08); vEm = tPhone * uNight; }
  objectNormal = vec3(objectNormal.x * cy + objectNormal.z * sy, objectNormal.y, -objectNormal.x * sy + objectNormal.z * cy);
}
`;

// ───────────────────────────── FAR: silhouette quads ─────────────────────────────
const FAR_PARS = COMMON_PARS + /* glsl */ `
uniform vec2 uCamXZ;
uniform vec2 uCamR;
uniform float uNear2;
uniform float uFar2;
varying vec2 vQ;
varying float vLie;
varying float vArmL;
varying float vArmR;
varying float vPhone;
varying float vSw;
varying vec3 vSkin;
varying vec3 vShirt;
varying vec3 vPants;
varying vec3 vHairC;
vec3 wPos;
`;

const FAR_POSE = /* glsl */ `
{
  bqEval();
  vec2 dd = tP.xz - uCamXZ;
  float d2 = dot(dd, dd);
  if (d2 < uNear2 || d2 > uFar2) tScale = 0.0;
  vec2 rh = uCamR;
  bool lie = tM == 3 || tM == 5 || tM == 7;
  float W = lie ? 1.9 : 0.7;
  float H = lie ? 0.55 : 2.1;
  vec3 off = vec3(rh.x, 0.0, rh.y) * position.x * W + vec3(0.0, position.y * H, 0.0);
  if (tM == 3 || tM == 7) off.y -= 0.3;
  if (tM == 4) off.y += 0.4 * sin(tAge * 5.0 + tSeed * 9.0);
  wPos = tP + off * tScale + vec3(rh.x, 0.0, rh.y) * tSway * 1.2;
  wPos.y += tHop * tScale;
  vec2 tc = normalize(uCamXZ - tP.xz + vec2(1e-4, 0.0));
  objectNormal = normalize(vec3(rh.x, 0.0, rh.y) * position.x * 1.6 + vec3(tc.x, 0.25, tc.y));
  vQ = lie ? vec2((position.y - 0.5) * 0.55, (position.x + 0.5) * 1.9) : vec2(position.x * 0.7, position.y * 2.1);
  vLie = lie ? 1.0 : 0.0;
  vArmL = tArmL;
  vArmR = tArmR;
  vPhone = tPhone;
  float ph = uTT * (2.0 + tSpd * 2.4) + tSeed * 40.0;
  vSw = (tM == 2 || tM == 6) ? sin(ph) * clamp(tSpd * 0.22, 0.15, 0.9) : 0.0;
  vSkin = uSkin[int(tHash(tSeed * 31.0 + 1.0) * 3.99)];
  vShirt = bqShirt();
  vPants = uPants[int(tHash(tSeed * 31.0 + 5.0) * 5.99)];
  vHairC = uHair[int(tHash(tSeed * 31.0 + 7.0) * 4.99)];
}
`;

const FAR_FRAG_PARS = /* glsl */ `
uniform float uNight;
varying vec2 vQ;
varying float vLie;
varying float vArmL;
varying float vArmR;
varying float vPhone;
varying float vSw;
varying vec3 vSkin;
varying vec3 vShirt;
varying vec3 vPants;
varying vec3 vHairC;
float bqEm = 0.0;
// one arm from the shoulder (sx, 1.42) at angle a (0 = down, -pi = straight up), as a capsule test
bool bqArm(vec2 q, float sx, float a) {
  vec2 s = vec2(sx, 1.42);
  vec2 d = vec2(sign(sx) * sin(-a) * 0.35, -cos(a));
  d = normalize(d);
  vec2 e = s + d * 0.6;
  vec2 pa = q - s, ba = e - s;
  float h = clamp(dot(pa, ba) / dot(ba, ba), 0.0, 1.0);
  return length(pa - ba * h) < 0.06;
}
`;

const FAR_FRAG = /* glsl */ `
{
  vec2 q = vQ;
  float ax = abs(q.x);
  int part = -1;
  vec2 hq = q - vec2(0.0, 1.6);
  if (dot(hq, hq) < 0.0144) part = hq.y > 0.035 ? 3 : 0;
  else if (ax < 0.2 && q.y > 0.88 && q.y < 1.47) part = 1;
  else if (q.y <= 0.9) {
    float k = (0.9 - q.y) * 0.3 * vSw;
    if (abs(q.x - 0.1 - k) < 0.075 || abs(q.x + 0.1 + k) < 0.075) part = 2;
  }
  if (part < 0 && vLie < 0.5) {
    if (bqArm(q, 0.24, vArmL) || bqArm(q, -0.24, vArmR)) part = 1;
    else if (vPhone > 0.5 && abs(q.x + 0.27) < 0.06 && q.y > 1.98 && q.y < 2.1) { part = 4; bqEm = uNight; }
  }
  if (part < 0) discard;
  diffuseColor.rgb = part == 0 ? vSkin : part == 1 ? vShirt : part == 2 ? vPants : part == 3 ? vHairC : vec3(0.08);
}
`;

const SHIRTS = [0xff5fa2, 0xffe39a, 0x5cc8d6, 0x9ee0c8, 0xb8a6e8, 0xfff4e0, 0xff7a6b, 0x1f2226, 0x3f6e9e, 0x7cff6b];
const PANTS = [0x2e3a55, 0x3f5f8a, 0xc8b48a, 0x1f2226, 0x6b6f78, 0x8a5a44];
const SKIN = [0xf1c9a5, 0xd9a47c, 0xa8704c, 0x6e4630];
const HAIR = [0x1b1612, 0x5a3a22, 0xd6b46a, 0xff5fa2, 0x5cc8d6];

function colors(list: number[]): THREE.Vector3[] {
  const c = new THREE.Color();
  return list.map((h) => {
    c.setHex(h);
    return new THREE.Vector3(c.r, c.g, c.b);
  });
}

export interface CrowdLike {
  readonly top: number;
  readonly x: Float32Array;
  readonly z: Float32Array;
  readonly y: Float32Array;
  readonly vx: Float32Array;
  readonly vz: Float32Array;
  readonly vy: Float32Array;
  readonly mode: Uint8Array;
  readonly yaw: Float32Array;
  readonly seed: Float32Array;
  readonly born: Float32Array;
  readonly urgent: Uint8Array;
}

function makeUniforms() {
  return {
    uTT: { value: 0 },
    uBeat: { value: 0 },
    uEnergy: { value: 0.35 },
    uHands: { value: 0 },
    uNight: { value: 0 },
    uCamXZ: { value: new THREE.Vector2() },
    uCamR: { value: new THREE.Vector2(1, 0) },
    uNear2: { value: 0 },
    uFar2: { value: 1e12 },
    uShirt: { value: colors(SHIRTS) },
    uPants: { value: colors(PANTS) },
    uSkin: { value: colors(SKIN) },
    uHair: { value: colors(HAIR) },
  };
}
type CrowdUniforms = ReturnType<typeof makeUniforms>;

/** Session cache: the two crowd materials + their uniforms (compiled once; a new festival reuses them). */
let cache: { U: CrowdUniforms; far: THREE.MeshLambertMaterial; near: THREE.MeshLambertMaterial } | null = null;

export class CrowdRender {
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
  private hist = new Int32Array(32);
  readonly nearCap: number;
  nearN = 0;
  /** People within 150 m of the camera (weighted, for the roar). */
  hear = 0;
  readonly U: CrowdUniforms = cache?.U ?? makeUniforms();

  constructor(ctx: GameContext, readonly cap: number, parent: THREE.Object3D) {
    const mobile = ctx.quality.isMobile;
    this.nearCap = mobile ? BQ.nearCapPhone : ctx.quality.level === 'low' ? Math.round(BQ.nearCapPhone * 1.6) : BQ.nearCap;
    this.buf = new Float32Array(cap * STRIDE);
    this.ib = new THREE.InstancedInterleavedBuffer(this.buf, STRIDE).setUsage(THREE.DynamicDrawUsage);
    this.nbuf = new Float32Array(this.nearCap * STRIDE);
    this.nib = new THREE.InstancedInterleavedBuffer(this.nbuf, STRIDE).setUsage(THREE.DynamicDrawUsage);
    this.dirty = new Uint8Array(Math.ceil(cap / BLOCK));

    const fg = new THREE.InstancedBufferGeometry();
    fg.setAttribute('position', new THREE.Float32BufferAttribute([-0.5, 0, 0, 0.5, 0, 0, 0.5, 1, 0, -0.5, 1, 0], 3));
    fg.setAttribute('normal', new THREE.Float32BufferAttribute([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1], 3));
    fg.setIndex([0, 1, 2, 0, 2, 3]);
    this.attach(fg, this.ib);
    fg.instanceCount = 0;
    fg.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e7);
    this.farGeo = fg;
    this.farMat = cache?.far ?? this.material('bq-far-v1', FAR_PARS, FAR_POSE, true);
    this.far = new THREE.Mesh(fg, this.farMat);

    const base = buildPersonGeometry();
    const ng = new THREE.InstancedBufferGeometry();
    for (const k of ['position', 'normal', 'aPart', 'aTone']) ng.setAttribute(k, base.getAttribute(k));
    this.attach(ng, this.nib);
    ng.instanceCount = 0;
    ng.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e7);
    this.nearGeo = ng;
    this.nearMat = cache?.near ?? this.material('bq-near-v1', NEAR_PARS, NEAR_POSE, false);
    const fresh = !cache;
    cache = { U: this.U, far: this.farMat, near: this.nearMat };
    this.near = new THREE.Mesh(ng, this.nearMat);
    base.dispose();

    for (const m of [this.far, this.near]) {
      m.frustumCulled = false;
      m.userData.owner = 'bassquake';
      m.visible = false;
      parent.add(m);
    }
    this.far.name = 'bassquake.crowdFar';
    this.near.name = 'bassquake.crowdNear';
    if (fresh) {
      try {
        warmMaterials(ctx, [
          { material: this.farMat, geometry: fg },
          { material: this.nearMat, geometry: ng },
        ]);
      } catch {
        /* best effort */
      }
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
          .replace('#include <color_fragment>', '#include <color_fragment>\n' + FAR_FRAG)
          .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\ntotalEmissiveRadiance += vec3(0.9, 0.95, 1.0) * bqEm * 6.0;');
      } else {
        sh.fragmentShader = sh.fragmentShader
          .replace('#include <common>', '#include <common>\nvarying vec3 vWCol;\nvarying float vEm;')
          .replace('#include <color_fragment>', '#include <color_fragment>\ndiffuseColor.rgb = vWCol;')
          .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\ntotalEmissiveRadiance += vec3(0.9, 0.95, 1.0) * vEm * 6.0;');
      }
    };
    mat.customProgramCacheKey = () => key;
    return mat;
  }

  /** Write person i's current state as its GPU anchor (feature clock t). */
  anchor(C: CrowdLike, i: number, t: number): void {
    const b = this.buf, o = i * STRIDE;
    const m = C.mode[i];
    b[o] = C.x[i];
    b[o + 1] = C.z[i];
    const still = m === MODE.dance || m === MODE.lie || m === MODE.hold || m === MODE.tumble;
    b[o + 2] = still ? 0 : C.vx[i];
    b[o + 3] = still ? 0 : C.vz[i];
    b[o + 4] = t;
    b[o + 5] = C.y[i];
    b[o + 6] = m === MODE.fly ? C.vy[i] : 0;
    b[o + 7] = m;
    b[o + 8] = C.yaw[i];
    b[o + 9] = C.seed[i];
    b[o + 10] = C.born[i];
    b[o + 11] = 0;
    this.dirty[(i / BLOCK) | 0] = 1;
  }

  all(C: CrowdLike, t: number): void {
    for (let i = 0; i < C.top; i++) this.anchor(C, i, t);
  }

  /** Per frame: urgent anchors, the near pick, uploads. cam = SITE-frame camera x / z + its right vector. */
  update(C: CrowdLike, t: number, camX: number, camZ: number, rx: number, rz: number, live: boolean): void {
    this.U.uTT.value = t;
    const top = C.top;
    this.farGeo.instanceCount = top;
    this.far.visible = live && top > 0;
    if (!this.far.visible) {
      this.near.visible = false;
      this.nearN = 0;
      this.hear = 0;
      this.flush();
      return;
    }
    const urg = C.urgent;
    for (let i = 0; i < top; i++) {
      if (urg[i]) {
        urg[i] = 0;
        this.anchor(C, i, t);
      }
    }
    const b = this.buf;
    const R = BQ.nearDist, R2 = R * R;
    const K = this.nearCap;
    const h = this.hist;
    h.fill(0);
    let cn = 0, hear = 0;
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
        const o = nn * STRIDE, oi = i * STRIDE;
        for (let k = 0; k < STRIDE; k++) nb[o + k] = b[oi + k];
        nn++;
      }
    }
    this.nearN = nn;
    this.U.uNear2.value = r2;
    this.U.uCamXZ.value.set(camX, camZ);
    this.U.uCamR.value.set(rx, rz);
    this.U.uFar2.value = BQ.farDist * BQ.farDist;
    this.nearGeo.instanceCount = nn;
    this.near.visible = nn > 0;
    if (nn > 0) setUpdateRange(this.nib, nn * STRIDE, 0);
    this.flush();
  }

  private d2(b: Float32Array, i: number, t: number, camX: number, camZ: number): number {
    const o = i * STRIDE;
    const m = b[o + 7];
    if (m < 1) return Infinity;
    const lim = (m | 0) === MODE.fly ? 4 : 0.8;
    let age = t - b[o + 4];
    if (age < 0) age = 0;
    else if (age > lim) age = lim;
    const dx = b[o] + b[o + 2] * age - camX, dz = b[o + 1] + b[o + 3] * age - camZ;
    return dx * dx + dz * dz;
  }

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
    // the materials stay for the session (cache): disposing would delete their programs
  }
}
