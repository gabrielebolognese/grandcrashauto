import * as THREE from 'three';
import { SKY_UNIFORMS } from '../../world/env/shaders';

/**
 * E03 bolt renderer: every lightning bolt in the game (storm strikes, E01 ash lightning, F05 strikes around you, E08)
 * plus the St. Elmo's corona, in ONE preallocated dynamic buffer = ONE draw call (0 when nothing is alive).
 *
 *  - Region 0 = the live corona (tiny crackling arcs rebuilt ~25×/s on a warned plane), regions 1..6 = bolts.
 *  - Channels are indexed ribbon strips. The vertex shader turns each ribbon toward the camera every frame (no
 *    edge-on bolts while the camera flies past), floors the width to a few pixels far away, adds the per-slot
 *    "attach" offset (a bolt stays connected to the wingtip of a plane doing 250 m/s) and never lets the far plane
 *    clip a bolt. The fragment shader draws a white-hot core + a 3× wider faint sheath (sheath off on low).
 *  - Per-slot uniforms animate everything without touching the buffer: alpha (stepped leader, 3–5 return strokes),
 *    leader growth (fragments beyond the leader tip are discarded), tip glow, colour (blue-white / violet superbolt /
 *    red sprite). A strike build writes ≤ 1000 vertices once (no allocations: preallocated point arrays).
 *  - Floating origin: vertices are scene-space; shift() moves live ones on `originShift` (mesh is noOriginShift).
 */

export const POOL_SLOTS = 7;
const CORONA_V = 420;
const CORONA_I = 1100;
const BOLT_V = 1000;
const BOLT_I = 2280; // 380 segments → 760 triangles per bolt, 6 bolts + corona < 5k triangles
const MAIN_LV = 7; // 2^7 + 1 points
const MAX_PTS = (1 << MAIN_LV) + 1;

/** 'arc' = a short zap (F05: ball lightning, chains, people) — no sky flash, no thunder, no impact. */
export type BoltKind = 'bolt' | 'crawler' | 'sprite' | 'arc';

export interface BoltSpec {
  from: THREE.Vector3;
  to: THREE.Vector3;
  /** Core width (m) at the top of the main channel. */
  width: number;
  /** HDR colour (multiplied by the flicker). */
  color: THREE.Color;
  branches: number;
  subMax: number;
  rough: number;
  kind: BoltKind;
  /** Total visible time (s), return strokes, stepped-leader time. */
  life: number;
  strokes: number;
  leader: number;
  /** Brightness multiplier (superbolts > 1). */
  energy: number;
  /** The end of the channel follows this object-space point (a plane part), weight 0 at the cloud → 1 at the end. */
  attach?: THREE.Object3D | null;
  attachLocal?: THREE.Vector3 | null;
  /** Optional continuation channel leaving the struck plane (from = exit point on the plane, to = far end). */
  exitFrom?: THREE.Vector3 | null;
  exitTo?: THREE.Vector3 | null;
}

interface Slot {
  alive: boolean;
  kind: BoltKind;
  t: number;
  life: number;
  leader: number;
  growMax: number;
  energy: number;
  strokes: Float32Array;
  strokeAmp: Float32Array;
  nStrokes: number;
  fired: number; // strokes already reported
  v0: number; // first vertex of the region
  vCap: number;
  i0: number; // first index of the region
  iCap: number;
  vUsed: number;
  attach: THREE.Object3D | null;
  attachLocal: THREE.Vector3;
  attachStart: THREE.Vector3;
  end: THREE.Vector3; // strike point (scene space, shifted on originShift)
  color: THREE.Color;
}

const VERT = /* glsl */ `
#define NSLOT ${POOL_SLOTS}
attribute vec3 aTan;
attribute vec4 aA; // x signed half width, y along (leader), z glow, w attach weight
attribute float aSlot;
uniform vec4 uSlot[NSLOT]; // x alpha, y leader grow, z leader tip glow
uniform vec3 uOff[NSLOT];
uniform vec3 uCol[NSLOT];
uniform float uSheath;
uniform float uPix;
varying float vSide;
varying float vAlong;
varying float vGlow;
varying float vGrow;
varying float vTip;
varying float vDist;
varying vec3 vCol;
void main() {
  int s = int(aSlot + 0.5);
  vec4 S = uSlot[s];
  if (S.x <= 0.0005) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    vSide = 0.0; vAlong = 0.0; vGlow = 0.0; vGrow = 0.0; vTip = 0.0; vDist = 0.0; vCol = vec3(0.0);
    return;
  }
  vec3 p = (modelMatrix * vec4(position, 1.0)).xyz + uOff[s] * aA.w;
  vec3 toCam = cameraPosition - p;
  float dist = length(toCam);
  vec3 side = cross(aTan, toCam);
  float sl = length(side);
  side = sl > 1e-5 ? side / sl : vec3(1.0, 0.0, 0.0);
  float sgn = aA.x < 0.0 ? -1.0 : 1.0;
  float hw = max(abs(aA.x), dist * uPix) * (aA.z < 0.0 ? 1.0 : uSheath);
  p += side * (sgn * hw);
  vSide = sgn;
  vAlong = aA.y;
  vGlow = aA.z;
  vGrow = S.y;
  vTip = S.z;
  vDist = dist;
  vCol = uCol[s] * S.x;
  vec4 clip = projectionMatrix * viewMatrix * vec4(p, 1.0);
  clip.z = min(clip.z, clip.w * 0.999999); // far bolts are never clipped by the far plane
  gl_Position = clip;
}
`;

const FRAG = /* glsl */ `
uniform float uSheath;
uniform vec2 uFog;
varying float vSide;
varying float vAlong;
varying float vGlow;
varying float vGrow;
varying float vTip;
varying float vDist;
varying vec3 vCol;
void main() {
  if (vGlow < 0.0) {
    // soft glow blob (lit cloud patch, impact glow, corona halo): radial falloff, hidden while the leader creeps
    if (vTip > 0.5) discard;
    float r = length(vec2(vSide, vAlong * 2.0 - 1.0));
    if (r >= 1.0) discard;
    float f = 1.0 - r;
    float B = -vGlow * (f * f + 0.6 * exp(-r * 7.0));
    B *= 1.0 - 0.45 * smoothstep(uFog.x, uFog.y, vDist);
    gl_FragColor = vec4(vCol * B, 1.0);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
    return;
  }
  if (vAlong > vGrow) discard;
  float x = abs(vSide);
  float cf = 1.0 / uSheath;
  float core = clamp(1.0 - x / cf, 0.0, 1.0);
  core *= core;
  float halo = 1.0 - x;
  halo = halo * halo * (uSheath > 1.5 ? 0.2 : 0.0);
  float tip = vTip * exp(-max(0.0, vGrow - vAlong) * 30.0);
  float I = vGlow * (2.2 * core + halo) * (1.0 + 4.0 * tip);
  I *= 1.0 - 0.55 * smoothstep(uFog.x, uFog.y, vDist);
  gl_FragColor = vec4(vCol * I, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _u = new THREE.Vector3();
const _w = new THREE.Vector3();
const _d = new THREE.Vector3();
const _p = new THREE.Vector3();
const _q = new THREE.Vector3();

export class BoltPool {
  readonly mesh: THREE.Mesh;
  /** Called when a return stroke starts (index 0 = the leader connecting): flash, thunder, damage. */
  onStroke: ((slot: number, stroke: number, end: THREE.Vector3, energy: number) => void) | null = null;
  /** Bolt slots usable right now (quality tier: 2 / 4 / 6). */
  maxBolts = POOL_SLOTS - 1;
  readonly slots: Slot[] = [];

  private geo: THREE.BufferGeometry;
  private mat: THREE.ShaderMaterial;
  private pos: Float32Array;
  private tan: Float32Array;
  private aA: Float32Array;
  private idx: Uint16Array;
  private posAttr: THREE.BufferAttribute;
  private tanAttr: THREE.BufferAttribute;
  private aAttr: THREE.BufferAttribute;
  private idxAttr: THREE.BufferAttribute;
  private uSlot: THREE.Vector4[];
  private uOff: THREE.Vector3[];
  private uCol: THREE.Vector3[];
  // scratch channel points (x,y,z) + per-point along
  private P0 = new Float32Array(MAX_PTS * 3);
  private P1 = new Float32Array(MAX_PTS * 3);
  private P2 = new Float32Array(MAX_PTS * 3);
  private PT = new Float32Array(MAX_PTS * 3);
  // build cursor
  private cs: Slot | null = null;
  private cv = 0;
  private ci = 0;
  private full = false;
  // corona state
  private coronaRef = new THREE.Vector3();
  private coronaOn = false;
  private ranges = new Map<THREE.BufferAttribute, { start: number; count: number }[]>();
  /** Camera right vector (set every frame by the owner): soft blobs are laid out across the view. */
  readonly viewRight = new THREE.Vector3(1, 0, 0);

  constructor() {
    let V = CORONA_V;
    let I = CORONA_I;
    V += BOLT_V * (POOL_SLOTS - 1);
    I += BOLT_I * (POOL_SLOTS - 1);
    this.pos = new Float32Array(V * 3);
    this.tan = new Float32Array(V * 3);
    this.aA = new Float32Array(V * 4);
    const slotArr = new Float32Array(V);
    this.idx = new Uint16Array(I);
    let v0 = 0;
    let i0 = 0;
    for (let s = 0; s < POOL_SLOTS; s++) {
      const vCap = s === 0 ? CORONA_V : BOLT_V;
      const iCap = s === 0 ? CORONA_I : BOLT_I;
      for (let k = 0; k < vCap; k++) slotArr[v0 + k] = s;
      this.slots.push({
        alive: false, kind: 'bolt', t: 0, life: 1, leader: 0.1, growMax: 1, energy: 1,
        strokes: new Float32Array(6), strokeAmp: new Float32Array(6), nStrokes: 0, fired: 0,
        v0, vCap, i0, iCap, vUsed: 0,
        attach: null, attachLocal: new THREE.Vector3(), attachStart: new THREE.Vector3(), end: new THREE.Vector3(),
        color: new THREE.Color(),
      });
      v0 += vCap;
      i0 += iCap;
    }
    const geo = (this.geo = new THREE.BufferGeometry());
    const dyn = (a: THREE.BufferAttribute) => a.setUsage(THREE.DynamicDrawUsage);
    this.posAttr = dyn(new THREE.BufferAttribute(this.pos, 3));
    this.tanAttr = dyn(new THREE.BufferAttribute(this.tan, 3));
    this.aAttr = dyn(new THREE.BufferAttribute(this.aA, 4));
    this.idxAttr = dyn(new THREE.BufferAttribute(this.idx, 1));
    geo.setAttribute('position', this.posAttr);
    geo.setAttribute('aTan', this.tanAttr);
    geo.setAttribute('aA', this.aAttr);
    geo.setAttribute('aSlot', new THREE.BufferAttribute(slotArr, 1));
    geo.setIndex(this.idxAttr);
    geo.setDrawRange(0, I);
    geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e7);
    this.uSlot = [];
    this.uOff = [];
    this.uCol = [];
    for (let s = 0; s < POOL_SLOTS; s++) {
      this.uSlot.push(new THREE.Vector4(0, 0, 0, 0));
      this.uOff.push(new THREE.Vector3());
      this.uCol.push(new THREE.Vector3(4.5, 5.2, 8));
    }
    this.mat = new THREE.ShaderMaterial({
      name: 'stormstrike.bolts',
      uniforms: {
        uSlot: { value: this.uSlot },
        uOff: { value: this.uOff },
        uCol: { value: this.uCol },
        uSheath: { value: 3 },
        uPix: { value: 0.0009 },
        uFog: { value: new THREE.Vector2(800, 6000) },
      },
      vertexShader: VERT,
      fragmentShader: FRAG,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      depthTest: true,
      side: THREE.DoubleSide,
      fog: false,
    });
    const mesh = (this.mesh = new THREE.Mesh(geo, this.mat));
    mesh.name = 'stormstrike.bolts';
    mesh.frustumCulled = false;
    mesh.matrixAutoUpdate = false;
    mesh.renderOrder = 6;
    mesh.visible = false;
    mesh.userData.warmup = true; // compiled behind the loading bar (hidden until a bolt is alive)
    mesh.userData.noOriginShift = true; // vertices are shifted by shift()
  }

  /** Sheath on/off (low quality: core only), pixel floor of the ribbon width. */
  setQuality(sheath: boolean, bolts: number): void {
    this.mat.uniforms.uSheath.value = sheath ? 3 : 1;
    this.maxBolts = Math.max(1, Math.min(POOL_SLOTS - 1, bolts));
    let end = CORONA_I + this.maxBolts * BOLT_I;
    // keep any still-alive slot beyond the new cap drawable until it dies
    for (let s = this.maxBolts + 1; s < POOL_SLOTS; s++) if (this.slots[s].alive) end = this.slots[s].i0 + BOLT_I;
    this.geo.setDrawRange(0, end);
  }

  setFog(near: number, far: number): void {
    this.mat.uniforms.uFog.value.set(near, Math.max(near + 10, far));
  }

  get alive(): number {
    let n = 0;
    for (let s = 1; s < POOL_SLOTS; s++) if (this.slots[s].alive) n++;
    return n;
  }

  /** A free bolt slot (1..maxBolts) or -1. */
  freeSlot(): number {
    for (let s = 1; s <= this.maxBolts; s++) if (!this.slots[s].alive) return s;
    return -1;
  }

  // ───────────────────────────── building ─────────────────────────────
  private begin(s: Slot): void {
    this.cs = s;
    this.cv = s.v0;
    this.ci = s.i0;
    this.full = false;
  }

  private finish(): void {
    const s = this.cs!;
    // degenerate the rest of the region's indices (no stale triangles from the previous bolt)
    const v0 = s.v0;
    for (let i = this.ci; i < s.i0 + s.iCap; i++) this.idx[i] = v0;
    s.vUsed = this.cv - s.v0;
    this.mark(this.posAttr, s.v0 * 3, s.vUsed * 3);
    this.mark(this.tanAttr, s.v0 * 3, s.vUsed * 3);
    this.mark(this.aAttr, s.v0 * 4, s.vUsed * 4);
    this.mark(this.idxAttr, s.i0, s.iCap);
    this.cs = null;
  }

  private mark(attr: THREE.BufferAttribute, start: number, count: number): void {
    if (count <= 0) return;
    let list = this.ranges.get(attr);
    if (!list) this.ranges.set(attr, (list = []));
    // reuse preallocated range objects (no allocation per rebuild after warm-up)
    let r = list.find((x) => !attr.updateRanges.includes(x));
    if (!r) list.push((r = { start: 0, count: 0 }));
    r.start = start;
    r.count = count;
    attr.updateRanges.push(r);
    attr.needsUpdate = true;
  }

  /**
   * Midpoint displacement into P (2^levels + 1 points) between a and b, displaced perpendicular to the channel.
   * Endpoints stay exact (a bolt lands exactly on the wingtip).
   */
  private displace(P: Float32Array, levels: number, a: THREE.Vector3, b: THREE.Vector3, rough: number, upBias: number): number {
    const n = 1 << levels;
    P[0] = a.x;
    P[1] = a.y;
    P[2] = a.z;
    P[n * 3] = b.x;
    P[n * 3 + 1] = b.y;
    P[n * 3 + 2] = b.z;
    _d.subVectors(b, a);
    const L = _d.length() || 1;
    _d.divideScalar(L);
    // perpendicular basis u, w
    _u.set(0, 1, 0);
    if (Math.abs(_d.y) > 0.9) _u.set(1, 0, 0);
    _w.crossVectors(_d, _u).normalize();
    _u.crossVectors(_w, _d).normalize();
    for (let step = n; step > 1; step >>= 1) {
      const h = step >> 1;
      for (let i = 0; i < n; i += step) {
        const i0 = i * 3, i1 = (i + step) * 3, m = (i + h) * 3;
        const dx = P[i1] - P[i0], dy = P[i1 + 1] - P[i0 + 1], dz = P[i1 + 2] - P[i0 + 2];
        const len = Math.sqrt(dx * dx + dy * dy + dz * dz) * rough;
        const r1 = (Math.random() - 0.5) * len;
        const r2 = (Math.random() - 0.5) * len;
        const r3 = (Math.random() - 0.5) * len * 0.15;
        P[m] = (P[i0] + P[i1]) * 0.5 + _u.x * r1 * upBias + _w.x * r2 + _d.x * r3;
        P[m + 1] = (P[i0 + 1] + P[i1 + 1]) * 0.5 + _u.y * r1 * upBias + _w.y * r2 + _d.y * r3;
        P[m + 2] = (P[i0 + 2] + P[i1 + 2]) * 0.5 + _u.z * r1 * upBias + _w.z * r2 + _d.z * r3;
      }
    }
    // B22: under the pixel sky (Voxel lands) the channel becomes a staircase of axis-aligned steps on a 6 m grid
    if (SKY_UNIFORMS.uPixelSky.value > 0.5 && n >= 4) {
      const G = 6;
      for (let i = 1; i < n; i++) {
        const k = i * 3;
        P[k] = Math.round(P[k] / G) * G;
        P[k + 1] = Math.round(P[k + 1] / G) * G;
        P[k + 2] = Math.round(P[k + 2] / G) * G;
        if (i & 1) P[k + 1] = P[k - 2]; // odd: a sideways step at the previous height
        else {
          P[k] = P[k - 3]; // even: straight down under the previous point
          P[k + 2] = P[k - 1];
        }
      }
    }
    return n;
  }

  /**
   * Emit a displaced channel (n segments in P) as a ribbon strip. along0..along1 = leader timing, w0→w1 half widths,
   * attach0→attach1 = attach weights at the ends (quadratic in between).
   */
  private ribbon(P: Float32Array, n: number, along0: number, along1: number, w0: number, w1: number, glow: number, at0: number, at1: number): void {
    const s = this.cs!;
    const pts = n + 1;
    if (this.full || this.cv + pts * 2 > s.v0 + s.vCap || this.ci + n * 6 > s.i0 + s.iCap) {
      this.full = true;
      return;
    }
    const base = this.cv;
    for (let i = 0; i <= n; i++) {
      const f = i / n;
      const j = i * 3;
      const ja = Math.max(0, i - 1) * 3, jb = Math.min(n, i + 1) * 3;
      let tx = P[jb] - P[ja], ty = P[jb + 1] - P[ja + 1], tz = P[jb + 2] - P[ja + 2];
      const tl = Math.sqrt(tx * tx + ty * ty + tz * tz) || 1;
      tx /= tl;
      ty /= tl;
      tz /= tl;
      const hw = (w0 + (w1 - w0) * f) * (0.75 + Math.random() * 0.5);
      const al = along0 + (along1 - along0) * f;
      const g = glow * (0.85 + Math.random() * 0.3);
      const at = at0 + (at1 - at0) * (at1 > at0 ? f * f : 1 - (1 - f) * (1 - f));
      for (let k = 0; k < 2; k++) {
        const v = this.cv++;
        this.pos[v * 3] = P[j];
        this.pos[v * 3 + 1] = P[j + 1];
        this.pos[v * 3 + 2] = P[j + 2];
        this.tan[v * 3] = tx;
        this.tan[v * 3 + 1] = ty;
        this.tan[v * 3 + 2] = tz;
        this.aA[v * 4] = k === 0 ? -hw : hw;
        this.aA[v * 4 + 1] = al;
        this.aA[v * 4 + 2] = g;
        this.aA[v * 4 + 3] = at;
      }
    }
    for (let i = 0; i < n; i++) {
      const a = base + i * 2;
      this.idx[this.ci++] = a;
      this.idx[this.ci++] = a + 1;
      this.idx[this.ci++] = a + 2;
      this.idx[this.ci++] = a + 1;
      this.idx[this.ci++] = a + 3;
      this.idx[this.ci++] = a + 2;
    }
  }

  /** A round soft glow of `radius` m at c (negative glow marks blob mode in the shaders). */
  private blob(c: THREE.Vector3, radius: number, glow: number, attach: number): void {
    const R = this.viewRight;
    const P = this.P2;
    P[0] = c.x - R.x * radius;
    P[1] = c.y - R.y * radius;
    P[2] = c.z - R.z * radius;
    P[3] = c.x + R.x * radius;
    P[4] = c.y + R.y * radius;
    P[5] = c.z + R.z * radius;
    const s = this.cs!;
    if (this.full || this.cv + 4 > s.v0 + s.vCap || this.ci + 6 > s.i0 + s.iCap) {
      this.full = true;
      return;
    }
    const base = this.cv;
    for (let i = 0; i <= 1; i++) {
      for (let k = 0; k < 2; k++) {
        const v = this.cv++;
        this.pos[v * 3] = P[i * 3];
        this.pos[v * 3 + 1] = P[i * 3 + 1];
        this.pos[v * 3 + 2] = P[i * 3 + 2];
        this.tan[v * 3] = R.x;
        this.tan[v * 3 + 1] = R.y;
        this.tan[v * 3 + 2] = R.z;
        this.aA[v * 4] = k === 0 ? -radius : radius;
        this.aA[v * 4 + 1] = i;
        this.aA[v * 4 + 2] = -Math.abs(glow);
        this.aA[v * 4 + 3] = attach;
      }
    }
    this.idx[this.ci++] = base;
    this.idx[this.ci++] = base + 1;
    this.idx[this.ci++] = base + 2;
    this.idx[this.ci++] = base + 1;
    this.idx[this.ci++] = base + 3;
    this.idx[this.ci++] = base + 2;
  }

  private pt(P: Float32Array, i: number, out: THREE.Vector3): THREE.Vector3 {
    return out.set(P[i * 3], P[i * 3 + 1], P[i * 3 + 2]);
  }

  /** Build a bolt into a free slot. Returns the slot (1..6) or -1 when every slot is busy. */
  build(o: BoltSpec): number {
    const si = this.freeSlot();
    if (si < 0) return -1;
    const s = this.slots[si];
    this.begin(s);
    const half = o.width * 0.5;
    const attachEnd = o.attach ? 1 : 0;
    const L = o.from.distanceTo(o.to);
    if (o.kind === 'sprite') {
      // red sprite: a glowing head + tendrils hanging down from it (one flash, no leader)
      const tendrils = 6 + Math.floor(Math.random() * 6);
      for (let k = 0; k < tendrils; k++) {
        const ang = Math.random() * Math.PI * 2;
        const r = Math.random() * L * 0.35;
        _a.copy(o.from).add(_p.set(Math.cos(ang) * r * 0.4, -Math.random() * L * 0.1, Math.sin(ang) * r * 0.4));
        _b.copy(o.to).add(_p.set(Math.cos(ang) * r, (Math.random() - 0.3) * L * 0.25, Math.sin(ang) * r));
        const n = this.displace(this.P1, 4, _a, _b, 0.18, 1);
        this.ribbon(this.P1, n, 0, 0, half * (0.8 + Math.random() * 0.6), half * 0.25, k < 3 ? 1 : 0.6, 0, 0);
      }
      // the head: a big soft glow
      this.blob(o.from, L * 0.16, 0.55, 0);
    } else {
      const crawl = o.kind === 'crawler';
      const arc = o.kind === 'arc';
      // the cloud lit from inside where the bolt leaves it, and a white-hot glow where it lands (arcs: small sparks)
      if (arc) this.blob(o.from, Math.max(0.5, half * 6), 0.55, 0);
      else this.blob(o.from, Math.min(420, Math.max(120, L * 0.28)), crawl ? 0.08 : 0.12, 0);
      if (!crawl) this.blob(o.to, Math.max(arc ? 0.7 : 6, half * 7), 0.7, attachEnd);
      const n = this.displace(this.P0, arc ? 5 : MAIN_LV, o.from, o.to, o.rough, crawl ? 0.35 : 1);
      this.ribbon(this.P0, n, 0, 1, half, half * 0.7, 1, 0, attachEnd);
      // optional continuation out of the struck plane (exit point → away)
      if (o.exitFrom && o.exitTo) {
        const m = this.displace(this.P1, 6, o.exitFrom, o.exitTo, o.rough, 1);
        this.ribbon(this.P1, m, 1, 1.25, half * 0.8, half * 0.35, 0.85, 1, 0);
        for (let b = 0; b < 3; b++) {
          const k = 4 + Math.floor(Math.random() * (m - 12));
          this.pt(this.P1, k, _a);
          const len = o.exitFrom.distanceTo(o.exitTo) * (0.15 + Math.random() * 0.25);
          _b.copy(_a).add(_p.set((Math.random() - 0.5) * len, -len * (0.4 + Math.random() * 0.5), (Math.random() - 0.5) * len));
          const al = 1 + 0.25 * (k / m);
          const nb = this.displace(this.P2, 4, _a, _b, 0.55, 1);
          this.ribbon(this.P2, nb, al, al + 0.12, half * 0.35, half * 0.1, 0.45, 0, 0);
        }
      }
      const branches = Math.max(0, Math.round(o.branches));
      for (let b = 0; b < branches && !this.full; b++) {
        const k = 3 + Math.floor(Math.random() * Math.max(1, n * 0.82 - 3));
        this.pt(this.P0, k, _a);
        const alongStart = k / n;
        const len = L * (0.1 + Math.random() * 0.22) * (crawl ? 1.4 : 1);
        _d.subVectors(o.to, o.from).normalize();
        // out sideways + onward (downward for ground bolts, along the cloud base for crawlers)
        _q.set(Math.random() - 0.5, crawl ? (Math.random() - 0.7) * 0.25 : 0, Math.random() - 0.5).normalize();
        _b.copy(_a).addScaledVector(_q, len * (crawl ? 0.8 : 0.6)).addScaledVector(_d, len * (crawl ? 0.5 : 0.75));
        if (!crawl) _b.y = Math.min(_b.y, _a.y - len * 0.25);
        const nb = this.displace(this.P1, 4, _a, _b, 0.55, crawl ? 0.4 : 1);
        const g = 0.45 + Math.random() * 0.2;
        const along1 = alongStart + (crawl ? 0.35 : 0.22) + Math.random() * 0.12;
        this.ribbon(this.P1, nb, alongStart, along1, half * 0.42, half * 0.08, g, 0, 0);
        const subs = Math.floor(Math.random() * (o.subMax + 1));
        for (let c = 0; c < subs && !this.full; c++) {
          const kk = 2 + Math.floor(Math.random() * (nb - 4));
          this.pt(this.P1, kk, _a);
          const l2 = len * (0.25 + Math.random() * 0.3);
          _q.set(Math.random() - 0.5, -0.3 - Math.random() * 0.4, Math.random() - 0.5).normalize();
          if (crawl) _q.y *= 0.3;
          _b.copy(_a).addScaledVector(_q, l2);
          const ns = this.displace(this.P2, 3, _a, _b, 0.6, 1);
          const a0 = alongStart + (along1 - alongStart) * (kk / nb);
          this.ribbon(this.P2, ns, a0, a0 + 0.08, half * 0.2, half * 0.05, g * 0.55, 0, 0);
        }
      }
    }
    this.finish();
    // timing: stepped leader, then 3–5 return strokes, then fade
    s.alive = true;
    s.kind = o.kind;
    s.t = 0;
    s.life = Math.max(0.15, o.life);
    s.leader = o.kind === 'sprite' ? 0.001 : Math.max(0.02, o.leader);
    s.growMax = 2;
    s.energy = o.energy;
    s.color.copy(o.color);
    const nS = Math.max(1, Math.min(6, Math.round(o.strokes)));
    s.nStrokes = nS;
    s.fired = 0;
    let t = s.leader;
    const lastAt = Math.max(s.leader + 0.05, s.life - 0.12);
    for (let k = 0; k < nS; k++) {
      s.strokes[k] = Math.min(t, lastAt);
      s.strokeAmp[k] = k === 0 ? 1 : 0.55 + Math.random() * 0.4;
      t += 0.05 + Math.random() * ((s.life - s.leader) / nS) * 1.3;
    }
    s.end.copy(o.to);
    s.attach = o.attach ?? null;
    if (s.attach && o.attachLocal) {
      s.attachLocal.copy(o.attachLocal);
      s.attach.updateWorldMatrix(true, false);
      s.attachStart.copy(o.attachLocal).applyMatrix4(s.attach.matrixWorld);
    }
    this.uOff[si].set(0, 0, 0);
    this.uCol[si].set(o.color.r, o.color.g, o.color.b);
    this.mesh.visible = true;
    return si;
  }

  // ───────────────────────────── St. Elmo's corona (region 0) ─────────────────────────────
  /**
   * Rebuild the corona arcs: `n` emitter points (scene space) with outward directions, intensity 0..1, size scale
   * (m). `ref` = a scene-space point on the plane: coronaFollow(refNow) keeps the arcs on the moving plane.
   */
  coronaSet(pts: readonly THREE.Vector3[], dirs: readonly THREE.Vector3[], n: number, intensity: number, scale: number, ref: THREE.Vector3): void {
    const s = this.slots[0];
    this.begin(s);
    const k = Math.max(0, Math.min(1, intensity));
    for (let i = 0; i < n; i++) {
      const p = pts[i];
      const dir = dirs[i];
      // soft halo
      _a.copy(p).addScaledVector(dir, 0.2 * scale);
      this.blob(_a, (0.45 + 0.9 * k) * scale, 0.35 + 0.35 * k, 1);
      // crackling brush arcs
      const arcs = 3 + Math.round(3 * k);
      for (let j = 0; j < arcs; j++) {
        _q.set(Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5).multiplyScalar(1.6).add(dir).normalize();
        const len = scale * (0.35 + Math.random() * 0.75) * (0.45 + 0.9 * k);
        _b.copy(p).addScaledVector(_q, len);
        const m = this.displace(this.PT, 2, p, _b, 0.9, 1);
        this.ribbon(this.PT, m, 0, 0, 0.035 * scale * (0.6 + k), 0.012 * scale, 0.9, 1, 1);
      }
    }
    this.finish();
    this.coronaRef.copy(ref);
    this.uOff[0].set(0, 0, 0);
    this.coronaOn = n > 0;
    s.alive = this.coronaOn;
    this.uSlot[0].set(this.coronaOn ? 0.6 + 0.4 * k : 0, 0, 0, 0);
    this.uCol[0].set(1.4, 3.2, 9.5);
    if (this.coronaOn) this.mesh.visible = true;
  }

  /** Per frame while a corona is on: keep it on the moving plane + flicker. */
  coronaFollow(refNow: THREE.Vector3, intensity: number): void {
    if (!this.coronaOn) return;
    this.uOff[0].subVectors(refNow, this.coronaRef);
    const k = Math.max(0, Math.min(1, intensity));
    this.uSlot[0].x = (0.35 + 0.65 * k) * (0.7 + Math.random() * 0.45);
  }

  coronaClear(): void {
    this.coronaOn = false;
    this.slots[0].alive = false;
    this.uSlot[0].x = 0;
  }

  // ───────────────────────────── per frame ─────────────────────────────
  /** dt = game time (slow-mo stretches the strokes). */
  update(dt: number): void {
    let any = this.coronaOn;
    for (let si = 1; si < POOL_SLOTS; si++) {
      const s = this.slots[si];
      const U = this.uSlot[si];
      if (!s.alive) {
        U.x = 0;
        continue;
      }
      s.t += dt;
      const t = s.t;
      // report strokes as they start (first = the leader connects); always before the slot can die (slow frames)
      while (s.fired < s.nStrokes && t >= s.strokes[s.fired]) {
        this.onStroke?.(si, s.fired, s.end, s.energy * s.strokeAmp[s.fired]);
        s.fired++;
      }
      if (t >= s.life) {
        s.alive = false;
        s.attach = null;
        U.x = 0;
        continue;
      }
      any = true;
      let a: number;
      let grow: number;
      let tip: number;
      if (t < s.leader) {
        // stepped leader: a dim channel creeping down with a bright tip
        const f = t / s.leader;
        grow = f * (s.kind === 'crawler' ? 1.15 : 1.0);
        a = 0.22;
        tip = 1;
      } else {
        grow = s.growMax;
        tip = 0;
        a = 0;
        for (let k = 0; k < s.nStrokes; k++) {
          const dtk = t - s.strokes[k];
          if (dtk < 0) continue;
          const tau = k === 0 ? 0.085 : 0.05;
          a = Math.max(a, s.strokeAmp[k] * Math.exp(-dtk / tau));
        }
        // continuing current between strokes, then the channel cools
        const last = s.strokes[s.nStrokes - 1];
        if (t < last + 0.08) a = Math.max(a, 0.16 + Math.random() * 0.06);
        const fade = 1 - Math.max(0, (t - (s.life - 0.15)) / 0.15);
        a = Math.max(a, 0.05) * Math.max(0, fade);
      }
      U.set(a * s.energy, grow, tip, 0);
      if (s.attach) {
        s.attach.updateWorldMatrix(true, false);
        _p.copy(s.attachLocal).applyMatrix4(s.attach.matrixWorld);
        this.uOff[si].subVectors(_p, s.attachStart);
      }
    }
    this.mesh.visible = any;
  }

  /** Kill every bolt (reset / dispose). */
  clear(): void {
    for (let si = 1; si < POOL_SLOTS; si++) {
      this.slots[si].alive = false;
      this.slots[si].attach = null;
      this.uSlot[si].x = 0;
    }
    this.coronaClear();
    this.mesh.visible = false;
  }

  /** Floating origin: move live vertices (and stored points) by -delta. */
  shift(dx: number, dz: number): void {
    for (let si = 0; si < POOL_SLOTS; si++) {
      const s = this.slots[si];
      if (!s.alive || s.vUsed <= 0) continue;
      for (let v = s.v0; v < s.v0 + s.vUsed; v++) {
        this.pos[v * 3] -= dx;
        this.pos[v * 3 + 2] -= dz;
      }
      this.mark(this.posAttr, s.v0 * 3, s.vUsed * 3);
      s.end.x -= dx;
      s.end.z -= dz;
      s.attachStart.x -= dx;
      s.attachStart.z -= dz;
    }
    this.coronaRef.x -= dx;
    this.coronaRef.z -= dz;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.geo.dispose();
    this.mat.dispose();
  }
}
