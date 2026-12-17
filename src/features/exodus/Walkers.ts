import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { addUpdateRange } from '../../core/nogc';
import { warmMaterials } from '../../core/warm';

/**
 * T8-N06 · the evacuees: thousands of GPU walkers in ONE draw call. Every walker is a straight-line segment
 * p(t) = p0 + v · (t − t0) evaluated in the vertex shader (plus a procedural run / phone / film / wave / dive pose);
 * the CPU re-steers each walker every `refreshS` (a contiguous ring of slots → one small upload per frame) from the
 * flow field / its jam lane / its bus. Coordinates are ROOT space (the exodus root group is a top-level scene child,
 * moved by the floating origin, so nothing here needs an originShift handler).
 *
 * Modes (iB.z): 0 hidden · 1 move (walk → run by speed) · 2 phone look · 3 film (arm up, screen glow) · 4 wave ·
 * 6 dive (a leap to the side, then lying) · 7 board (shrinks into a bus / a heli).
 */

export const WM = { hidden: 0, move: 1, look: 2, film: 3, wave: 4, dive: 6 } as const;

/** CPU role (who steers it). */
export const WK = { free: 0, flee: 1, jam: 2, roof: 3, board: 4, stand: 5, last: 6, back: 7, dive: 8, lift: 9 } as const;

const VERT_PARS = /* glsl */ `
attribute vec4 iA;
attribute vec4 iB;
attribute vec4 iC;
attribute float aPart;
attribute float aTone;
uniform float uWT;
uniform vec3 uShirt[10];
uniform vec3 uPants[6];
uniform vec3 uSkin[4];
uniform vec3 uHair[4];
varying vec3 vWCol;
varying float vGlow;
float wHash(float n) { return fract(sin(n * 12.9898 + 4.1414) * 43758.5453); }
vec3 wRotX(vec3 p, vec3 piv, float a) {
  vec3 q = p - piv;
  float c = cos(a), s = sin(a);
  return vec3(q.x, q.y * c - q.z * s, q.y * s + q.z * c) + piv;
}
vec3 wPos; float wYaw; float wScale;
`;

/** Runs at beginnormal (before begin_vertex): the whole walker pose; objectNormal is rotated by the yaw. */
const VERT_POSE = /* glsl */ `
{
  float mode = iB.z;
  float age = uWT - iB.x;
  vec2 vel = iA.zw;
  float spd = length(vel);
  vec2 p2 = iA.xy + vel * age;
  wYaw = spd > 0.05 ? atan(vel.x, vel.y) : iC.x;
  float seed = iB.w;
  wScale = (0.9 + 0.2 * wHash(seed + 3.0)) * clamp((uWT - iC.y) * 3.0, 0.0, 1.0);
  if (iC.z > 0.0) wScale *= clamp((iC.z - uWT) * 2.5, 0.0, 1.0);
  if (mode < 0.5 || iC.w > 0.5) wScale = 0.0; // iC.w: a C01 pool person stands in (Proxies)
  vec3 L = position;
  float ph = uWT * (2.2 + spd * 2.6) + seed * 6.2832;
  float sw = mode < 1.5 ? sin(ph) * clamp(spd * 0.24, 0.12, 0.85) : 0.0;
  // legs (pivot at the hips)
  if (aPart > 1.5 && aPart < 3.5) L = wRotX(L, vec3(0.0, 0.92, 0.0), aPart < 2.5 ? sw : -sw);
  // arms (pivot at the shoulders) and the phone in the right hand
  if (aPart > 3.5) {
    bool right = aPart > 4.5;
    float a = right ? sw * 1.1 : -sw * 1.1;
    if (mode > 1.5 && mode < 2.5 && right) a = -1.25;
    if (mode > 2.5 && mode < 3.5 && right) a = -2.35 + sin(uWT * 1.3 + seed * 9.0) * 0.06;
    if (mode > 3.5 && mode < 4.5) a = -2.85 + sin(uWT * 9.0 + seed * 6.0 + aPart * 1.7) * 0.4;
    L = wRotX(L, vec3(0.0, 1.42, 0.0), a);
    if (aPart > 5.5 && (mode < 1.5 || mode > 3.5)) L = vec3(-0.25, 1.1, 0.0);
  }
  // look at the phone: head down a bit
  if (aPart > 0.5 && aPart < 1.5 && mode > 1.5 && mode < 2.5) L = wRotX(L, vec3(0.0, 1.5, 0.0), 0.35);
  // running lean + bob
  float lean = mode < 1.5 ? clamp(spd * 0.045, 0.0, 0.24) : 0.0;
  L = wRotX(L, vec3(0.0), lean);
  L.y += mode < 1.5 ? abs(sin(ph)) * 0.06 * clamp(spd * 0.5, 0.0, 1.0) : 0.0;
  // the dive: a sideways leap (pitch forward, a hop), then lying there
  if (mode > 5.5 && mode < 6.5) {
    float k = clamp(age / 0.55, 0.0, 1.0);
    L = wRotX(L, vec3(0.0, 0.1, 0.0), 1.45 * k);
    L.y += sin(3.14159 * k) * 0.7 + 0.12 * k;
  }
  float cy = cos(wYaw), sy = sin(wYaw);
  wPos = vec3(L.x * cy + L.z * sy, L.y, -L.x * sy + L.z * cy) * wScale + vec3(p2.x, iB.y, p2.y);
  // colours
  int t = int(aTone + 0.5);
  if (t == 0) vWCol = uSkin[int(wHash(seed + 1.0) * 3.99)];
  else if (t == 1) vWCol = uShirt[int(wHash(seed + 2.0) * 9.99)];
  else if (t == 2) vWCol = uPants[int(wHash(seed + 5.0) * 5.99)];
  else if (t == 3) vWCol = uHair[int(wHash(seed + 7.0) * 3.99)];
  else vWCol = vec3(0.03);
  vGlow = (t == 4 && mode > 1.5 && mode < 3.5) ? (mode > 2.5 ? 1.0 : 0.45) : 0.0;
  objectNormal = vec3(objectNormal.x * cy + objectNormal.z * sy, objectNormal.y, -objectNormal.x * sy + objectNormal.z * cy);
}
`;

const SHIRTS = [0xff7a6b, 0xffb38a, 0x9ee0c8, 0x5cc8d6, 0xb8a6e8, 0xffe39a, 0xfff4e0, 0x3f6e9e, 0xb8302a, 0x4f9a5a];
const PANTS = [0x2e3a55, 0x3f5f8a, 0xc8b48a, 0x1f2226, 0x6b6f78, 0x8a5a44];
const SKIN = [0xf1c9a5, 0xd9a47c, 0xa8704c, 0x6e4630];
const HAIR = [0x1b1612, 0x5a3a22, 0xd6b46a, 0x9a9a9a];

function colors(list: number[]): THREE.Vector3[] {
  const c = new THREE.Color();
  return list.map((h) => {
    c.setHex(h); // linear (ColorManagement converts sRGB hex → working space)
    return new THREE.Vector3(c.r, c.g, c.b);
  });
}

/** One low-poly person (feet at the origin, facing +Z, left = +X): 8 boxes, no bottom faces (80 tris). */
export function buildPersonGeometry(): THREE.BufferGeometry {
  const pos: number[] = [], nor: number[] = [], part: number[] = [], tone: number[] = [];
  const box = (cx: number, cy: number, cz: number, sx: number, sy: number, sz: number, p: number, t: number, topTone = t) => {
    const x0 = cx - sx / 2, x1 = cx + sx / 2, y0 = cy - sy / 2, y1 = cy + sy / 2, z0 = cz - sz / 2, z1 = cz + sz / 2;
    const quad = (a: number[], b: number[], c: number[], d: number[], n: number[], tt: number) => {
      for (const v of [a, b, c, a, c, d]) {
        pos.push(v[0], v[1], v[2]);
        nor.push(n[0], n[1], n[2]);
        part.push(p);
        tone.push(tt);
      }
    };
    quad([x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1], [0, 0, 1], t); // front
    quad([x1, y0, z0], [x0, y0, z0], [x0, y1, z0], [x1, y1, z0], [0, 0, -1], t); // back
    quad([x1, y0, z1], [x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [1, 0, 0], t); // left (+X)
    quad([x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0], [-1, 0, 0], t); // right
    quad([x0, y1, z1], [x1, y1, z1], [x1, y1, z0], [x0, y1, z0], [0, 1, 0], topTone); // top
  };
  box(0, 1.2, 0, 0.42, 0.52, 0.24, 0, 1); // torso (shirt)
  box(0, 0.88, 0, 0.38, 0.16, 0.22, 0, 2); // hips
  box(0, 1.62, 0.01, 0.22, 0.26, 0.24, 1, 0, 3); // head (hair on top)
  box(0.1, 0.42, 0, 0.15, 0.84, 0.17, 2, 2); // left leg
  box(-0.1, 0.42, 0, 0.15, 0.84, 0.17, 3, 2); // right leg
  box(0.27, 1.12, 0, 0.11, 0.62, 0.13, 4, 1); // left arm
  box(-0.27, 1.12, 0, 0.11, 0.62, 0.13, 5, 1); // right arm
  box(-0.27, 0.8, 0.09, 0.08, 0.13, 0.025, 6, 4); // phone in the right hand
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  g.setAttribute('aPart', new THREE.Float32BufferAttribute(part, 1));
  g.setAttribute('aTone', new THREE.Float32BufferAttribute(tone, 1));
  return g;
}

export interface WalkerSteer {
  /** Re-steer walker i (called every refreshS per live walker). */
  steer(w: Walkers, i: number): void;
}

export class Walkers {
  readonly cap: number;
  readonly mesh: THREE.Mesh;
  readonly A: Float32Array;
  readonly B: Float32Array;
  readonly C: Float32Array;
  /** CPU role (WK), speed, timers, links. */
  readonly kind: Uint8Array;
  readonly speed: Float32Array;
  readonly until: Float32Array;
  readonly link: Int32Array;
  readonly s: Float32Array;
  readonly lat: Float32Array;
  live = 0;
  /** Own game clock (GPU uWT). */
  t = 0;
  private aA: THREE.InstancedBufferAttribute;
  private aB: THREE.InstancedBufferAttribute;
  private aC: THREE.InstancedBufferAttribute;
  private free: Int32Array;
  private nFree: number;
  private cursor = 0;
  private dMin = Infinity;
  private dMax = -1;
  private uniforms: { uWT: { value: number } };
  private geo: THREE.InstancedBufferGeometry;
  readonly mat: THREE.MeshLambertMaterial;

  constructor(private ctx: GameContext, cap: number, parent: THREE.Object3D) {
    this.cap = cap;
    const base = buildPersonGeometry();
    const geo = new THREE.InstancedBufferGeometry();
    for (const k of ['position', 'normal', 'aPart', 'aTone']) geo.setAttribute(k, base.getAttribute(k));
    this.A = new Float32Array(cap * 4);
    this.B = new Float32Array(cap * 4);
    this.C = new Float32Array(cap * 4);
    this.aA = new THREE.InstancedBufferAttribute(this.A, 4).setUsage(THREE.DynamicDrawUsage);
    this.aB = new THREE.InstancedBufferAttribute(this.B, 4).setUsage(THREE.DynamicDrawUsage);
    this.aC = new THREE.InstancedBufferAttribute(this.C, 4).setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('iA', this.aA);
    geo.setAttribute('iB', this.aB);
    geo.setAttribute('iC', this.aC);
    geo.instanceCount = 0;
    geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e7);
    this.geo = geo;
    this.kind = new Uint8Array(cap).fill(255);
    this.speed = new Float32Array(cap);
    this.until = new Float32Array(cap);
    this.link = new Int32Array(cap).fill(-1);
    this.s = new Float32Array(cap);
    this.lat = new Float32Array(cap);
    this.free = new Int32Array(cap);
    for (let i = 0; i < cap; i++) this.free[i] = cap - 1 - i;
    this.nFree = cap;
    this.uniforms = { uWT: { value: 0 } };
    const U = this.uniforms;
    const mat = new THREE.MeshLambertMaterial({ color: 0xffffff });
    mat.name = 'exodus-walkers';
    const shirts = colors(SHIRTS), pants = colors(PANTS), skin = colors(SKIN), hair = colors(HAIR);
    mat.onBeforeCompile = (sh) => {
      sh.uniforms.uWT = U.uWT;
      sh.uniforms.uShirt = { value: shirts };
      sh.uniforms.uPants = { value: pants };
      sh.uniforms.uSkin = { value: skin };
      sh.uniforms.uHair = { value: hair };
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\n' + VERT_PARS)
        .replace('#include <beginnormal_vertex>', '#include <beginnormal_vertex>\n' + VERT_POSE)
        .replace('#include <begin_vertex>', 'vec3 transformed = wPos;');
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', '#include <common>\nvarying vec3 vWCol;\nvarying float vGlow;')
        .replace('#include <color_fragment>', '#include <color_fragment>\ndiffuseColor.rgb = vWCol;')
        .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\ntotalEmissiveRadiance += vec3(0.75, 0.88, 1.0) * vGlow * 3.0;');
    };
    mat.customProgramCacheKey = () => 'exodus-walkers-v2';
    this.mat = mat;
    const mesh = new THREE.Mesh(geo, mat);
    mesh.frustumCulled = false;
    mesh.name = 'exodus.walkers';
    mesh.userData.owner = 'exodus';
    parent.add(mesh);
    this.mesh = mesh;
    base.dispose();
    try {
      warmMaterials(ctx, [{ material: mat, geometry: geo }]);
    } catch {
      /* warm-up is best effort */
    }
  }

  /** Slots in use up to the highest live one (loop bound). */
  slots(): number {
    return this.geo.instanceCount;
  }

  get freeSlots(): number {
    return this.nFree;
  }

  /** New walker (or -1 when full). Root-space position, y = ground. */
  spawn(kind: number, x: number, y: number, z: number, speed: number, seed: number, fadeIn = 0.35): number {
    if (this.nFree === 0) return -1;
    const i = this.free[--this.nFree];
    this.kind[i] = kind;
    this.speed[i] = speed;
    this.until[i] = 0;
    this.link[i] = -1;
    this.s[i] = 0;
    this.lat[i] = 0;
    const a = i * 4;
    this.A[a] = x;
    this.A[a + 1] = z;
    this.A[a + 2] = 0;
    this.A[a + 3] = 0;
    this.B[a] = this.t;
    this.B[a + 1] = y;
    this.B[a + 2] = WM.look;
    this.B[a + 3] = seed;
    this.C[a] = seed * 6.2832;
    this.C[a + 1] = fadeIn > 0 ? this.t : this.t - 1;
    this.C[a + 2] = 0;
    this.C[a + 3] = 0;
    this.live++;
    if (i + 1 > this.geo.instanceCount) this.geo.instanceCount = i + 1;
    this.dirty(i);
    return i;
  }

  /** Current position (root space). */
  px(i: number): number {
    const a = i * 4;
    return this.A[a] + this.A[a + 2] * (this.t - this.B[a]);
  }
  pz(i: number): number {
    const a = i * 4;
    return this.A[a + 1] + this.A[a + 3] * (this.t - this.B[a]);
  }
  py(i: number): number {
    return this.B[i * 4 + 1];
  }
  mode(i: number): number {
    return this.B[i * 4 + 2];
  }

  /** Re-anchor at the current position with a new velocity (and mode / ground). */
  move(i: number, vx: number, vz: number, y?: number, mode: number = WM.move): void {
    const a = i * 4;
    const x = this.px(i), z = this.pz(i);
    this.A[a] = x;
    this.A[a + 1] = z;
    this.A[a + 2] = vx;
    this.A[a + 3] = vz;
    this.B[a] = this.t;
    if (y !== undefined) this.B[a + 1] = y;
    this.B[a + 2] = mode;
    this.dirty(i);
  }

  /** Stand still at the current position facing yaw (mode look / film / wave / dive). */
  stand(i: number, yaw: number, mode: number, y?: number): void {
    const a = i * 4;
    const x = this.px(i), z = this.pz(i);
    this.A[a] = x;
    this.A[a + 1] = z;
    this.A[a + 2] = 0;
    this.A[a + 3] = 0;
    this.B[a] = this.t;
    if (y !== undefined) this.B[a + 1] = y;
    this.B[a + 2] = mode;
    this.C[a] = yaw;
    this.dirty(i);
  }

  /** Teleport (root space). */
  place(i: number, x: number, y: number, z: number): void {
    const a = i * 4;
    this.A[a] = x;
    this.A[a + 1] = z;
    this.B[a] = this.t;
    this.B[a + 1] = y;
    this.dirty(i);
  }

  /** T8-N06-b: a C01 pool person stands in for this walker (the GPU one hides). Reset by spawn. */
  setProxy(i: number, on: boolean): void {
    const a = i * 4 + 3;
    const v = on ? 1 : 0;
    if (this.C[a] === v) return;
    this.C[a] = v;
    this.dirty(i);
  }

  /** Fade out over `s` seconds, then free. */
  fade(i: number, s = 0.4): void {
    const a = i * 4;
    if (this.C[a + 2] > 0) return;
    this.C[a + 2] = this.t + Math.max(0.05, s);
    this.dirty(i);
  }

  /** Free at once. */
  kill(i: number): void {
    if (this.kind[i] === 255) return;
    const a = i * 4;
    this.B[a + 2] = WM.hidden;
    this.kind[i] = 255;
    this.free[this.nFree++] = i;
    this.live--;
    this.dirty(i);
  }

  alive(i: number): boolean {
    return this.kind[i] !== 255 && this.B[i * 4 + 2] !== WM.hidden;
  }

  clear(): void {
    for (let i = 0; i < this.cap; i++) {
      this.B[i * 4 + 2] = 0;
      this.kind[i] = 255;
      this.free[i] = this.cap - 1 - i;
    }
    this.nFree = this.cap;
    this.live = 0;
    this.geo.instanceCount = 0;
    this.dMin = 0;
    this.dMax = this.cap - 1;
  }

  private dirty(i: number): void {
    if (i < this.dMin) this.dMin = i;
    if (i > this.dMax) this.dMax = i;
  }

  /** Game-time step: the ring re-steer + fades + the upload. */
  update(dt: number, refreshS: number, steer: WalkerSteer): void {
    this.t += dt;
    this.uniforms.uWT.value = this.t;
    const n = this.geo.instanceCount;
    if (n > 0 && dt > 0) {
      const per = Math.min(n, Math.ceil((n * dt) / Math.max(0.05, refreshS)));
      for (let k = 0; k < per; k++) {
        const i = this.cursor;
        this.cursor = (this.cursor + 1) % n;
        if (this.kind[i] === 255) continue;
        const end = this.C[i * 4 + 2];
        if (end > 0 && this.t >= end) {
          this.kill(i);
          continue;
        }
        steer.steer(this, i);
      }
    }
    // shrink the drawn count when the tail is free
    let top = this.geo.instanceCount;
    while (top > 0 && this.kind[top - 1] === 255) top--;
    if (top !== this.geo.instanceCount) {
      this.geo.instanceCount = top;
      if (this.cursor >= top) this.cursor = 0;
    }
    this.mesh.visible = top > 0;
    if (this.dMax >= this.dMin) {
      const s = this.dMin * 4, c = (this.dMax - this.dMin + 1) * 4;
      addUpdateRange(this.aA, s, c);
      addUpdateRange(this.aB, s, c);
      addUpdateRange(this.aC, s, c);
      this.dMin = Infinity;
      this.dMax = -1;
    }
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.geo.dispose();
    this.mat.dispose();
  }
}
