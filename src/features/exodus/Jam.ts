import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';
import type { GameContext } from '../../game/contracts';
import { G, groups } from '../../core/Physics';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { warmMaterials } from '../../core/warm';
import { Rng } from '../../core/rng';
import { farGeometries, kindOf, prepareKinds, type KindId } from '../traffic/kinds';
import { EX } from './config';

/**
 * T8-N06 · the jam: thousands of instanced cars on the roads out of the zone. Static records (base matrix in ROOT
 * space, paint, flags, breathing phase) drawn as 6 near meshes (one per body type) + 2 far silhouettes (car / box) +
 * open doors + roof props = ≤ 10 draws, refreshed when dirty / every few frames. The line "breathes" on the GPU
 * (stop-and-go creep along each car's forward axis, mirrored on the CPU for promotion); brake lights, hazards and the
 * alarm waves are emissive flags. Touching a car (you, a promoted neighbour, a blast / D01 hit) PROMOTES it into a
 * real Rapier body (drawn by a per-type "live" mesh); settled wrecks are DEMOTED back to static records (wreck tint).
 */

export const JAM_TYPES: KindId[] = ['hatch', 'coupe', 'suv', 'van', 'bus', 'box'];
const WEIGHTS = [0.27, 0.3, 0.17, 0.14, 0.04, 0.08];
const PALETTE = [0xff7a6b, 0xffb38a, 0x9ee0c8, 0x5cc8d6, 0xb8a6e8, 0xffe39a, 0xfff4e0, 0x8fd0ec, 0x4a4d57, 0xf3f1ec, 0xc9ccd1, 0x2e3a55, 0x1f2226, 0xb8302a, 0x3f6e9e, 0x6b8f5e];

export const JF = { hazard: 1, wreck: 2, door: 4, roof: 8, still: 16 } as const;

const JAM_PARS = /* glsl */ `
attribute vec4 iJam;
uniform float uJT;
uniform vec4 uJamP;
uniform vec4 uJamQ;
uniform vec4 uAlarm0;
uniform vec4 uAlarm1;
uniform vec2 uUnwind;
float jamCS(float u) { float n = floor(u); return n + smoothstep(0.0, 0.35, u - n); }
float jOff; float jFade; float jMoving; float jFlags; bool jWreck;
void jamOffset() {
  jFlags = mod(iJam.y, 32.0);
  float sFront = floor(iJam.y / 32.0);
  jWreck = mod(floor(jFlags / 2.0), 2.0) > 0.5;
  jOff = 0.0; jMoving = 0.0; jFade = 1.0;
  if (!jWreck && iJam.w > -0.5) {
    float P = uJamP.y;
    float u1 = (uJT + iJam.z) / P;
    jOff = min(uJamP.x * (jamCS(u1) - jamCS((iJam.w + iJam.z) / P)), uJamP.z);
    jMoving = (fract(u1) < 0.35 && jOff < uJamP.z) ? 1.0 : 0.0;
  }
  if (uUnwind.x > 0.0 && !jWreck) {
    float tau = (uJT - uUnwind.x) - sFront / uUnwind.y;
    if (tau > 0.0) {
      float d = tau < 7.5 ? tau * tau : 56.25 + (tau - 7.5) * 15.0;
      jOff += d;
      jMoving = 1.0;
      jFade = clamp(1.0 - (d - 120.0) / 60.0, 0.0, 1.0);
    }
  }
}
`;

const VERT_PARS = JAM_PARS + /* glsl */ `
attribute float paintMask;
uniform float uNightJ;
varying vec3 vJEmit;
varying float vJPM;
`;

const VERT_COLOR = /* glsl */ `
jamOffset();
vJPM = paintMask;
{
  vec3 paint = vec3(floor(iJam.x / 65536.0), mod(floor(iJam.x / 256.0), 256.0), mod(iJam.x, 256.0)) / 255.0;
  paint = pow(paint, vec3(2.2));
  bool lamp = paintMask > 0.2 && paintMask < 0.3;
  bool tail = lamp && vColor.r > 0.3 && vColor.g < 0.2;
  if (paintMask > 0.75) vColor.rgb = paint * (jWreck ? 0.16 : 1.0);
  else if (jWreck) vColor.rgb *= 0.35;
  vJEmit = vec3(0.0);
  if (lamp && !jWreck) {
    if (tail) vJEmit = vec3(1.0, 0.05, 0.03) * (jMoving > 0.5 ? 0.3 : 2.4);
    else vJEmit = vec3(1.0, 0.88, 0.68) * uNightJ * 1.6;
    float blink = 0.0;
    if (mod(jFlags, 2.0) > 0.5 && fract(uJT * 0.75) < 0.5) blink = 1.0;
    vec2 ip = vec2(instanceMatrix[3][0], instanceMatrix[3][2]);
    if (uAlarm0.w > 0.0) { float ta = uJT - uAlarm0.z - length(ip - uAlarm0.xy) / uJamQ.x; if (ta > 0.0 && ta < uJamQ.y && fract(uJT * 2.0) < 0.5) blink = 1.0; }
    if (uAlarm1.w > 0.0) { float ta = uJT - uAlarm1.z - length(ip - uAlarm1.xy) / uJamQ.x; if (ta > 0.0 && ta < uJamQ.y && fract(uJT * 2.0) < 0.5) blink = 1.0; }
    if (blink > 0.5) vJEmit = vec3(1.0, 0.55, 0.08) * 3.2;
  }
}
`;

const VERT_POS = /* glsl */ `
transformed.z += jOff;
transformed *= jFade;
`;

interface JamUniforms {
  uJT: { value: number };
  uJamP: { value: THREE.Vector4 };
  uJamQ: { value: THREE.Vector4 };
  uAlarm0: { value: THREE.Vector4 };
  uAlarm1: { value: THREE.Vector4 };
  uUnwind: { value: THREE.Vector2 };
}

function makeJamMaterial(U: JamUniforms): THREE.MeshStandardMaterial {
  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.42, metalness: 0.22 });
  mat.name = 'exodus-jam';
  mat.onBeforeCompile = (sh) => {
    Object.assign(sh.uniforms, U);
    sh.uniforms.uNightJ = GLOBAL_UNIFORMS.uNight;
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\n' + VERT_PARS)
      .replace('#include <color_vertex>', '#include <color_vertex>\n' + VERT_COLOR)
      .replace('#include <begin_vertex>', '#include <begin_vertex>\n' + VERT_POS);
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vJEmit;\nvarying float vJPM;')
      .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\nif (vJPM > 0.375 && vJPM < 0.75) roughnessFactor = 0.08; else if (vJPM > 0.75) roughnessFactor = 0.3;')
      .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\ntotalEmissiveRadiance += vJEmit;');
  };
  mat.customProgramCacheKey = () => 'exodus-jam-v1';
  return mat;
}

function makeJamDepth(U: JamUniforms): THREE.MeshDepthMaterial {
  const mat = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking });
  mat.onBeforeCompile = (sh) => {
    Object.assign(sh.uniforms, U);
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\n' + JAM_PARS)
      .replace('#include <begin_vertex>', '#include <begin_vertex>\njamOffset();\n' + VERT_POS);
  };
  mat.customProgramCacheKey = () => 'exodus-jam-depth-v1';
  return mat;
}

/** One jam line (root space): centre polyline + cumulative length, lane offsets, its records. */
export interface JamLine {
  id: number;
  pts: Float32Array; // x y z
  cum: Float32Array;
  len: number;
  lanes: number[];
  r0: number;
  r1: number;
  /** Part of the evacuation (all clear unwinds it) or standalone. */
  evac: boolean;
}

interface TypeMeshes {
  id: KindId;
  len: number;
  wid: number;
  hgt: number;
  mass: number;
  far: 0 | 1;
  near: THREE.InstancedMesh;
  nearJ: THREE.InstancedBufferAttribute;
  live: THREE.InstancedMesh;
  liveJ: THREE.InstancedBufferAttribute;
}

const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _x = new THREE.Vector3();
const _y = new THREE.Vector3();
const _z = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _rt = { x: 0, y: 0, z: 0 };
const _rq = { x: 0, y: 0, z: 0, w: 1 };
const _lv = { x: 0, y: 0, z: 0 };
const UP = new THREE.Vector3(0, 1, 0);

export interface JamHooks {
  /** A record became a real body (roof people jump / ragdoll). */
  onPromote?(r: number, speed: number): void;
  /** A hard hit at a root-space point (alarm wave + sounds). */
  onHardHit?(x: number, y: number, z: number, speed: number): void;
}

export class Jam {
  readonly cap: number;
  n = 0;
  // records (SoA)
  readonly M: Float32Array;
  readonly type: Uint8Array;
  readonly paint: Float32Array;
  readonly flags: Uint8Array;
  readonly state: Uint8Array; // 0 free · 1 static · 2 promoted · 3 gone
  readonly phase: Float32Array;
  readonly t0: Float32Array; // creep start (−1 = no creep)
  readonly sFront: Float32Array;
  readonly line: Int16Array;
  readonly cx: Float32Array;
  readonly cz: Float32Array;
  private body: Float64Array;
  private settle: Float32Array;
  private born: Float32Array;
  private stamp: Uint32Array;
  private q = 1;
  private hash = new Map<number, number[]>();
  readonly lines: JamLine[] = [];
  private lineIds = 1;
  /** Promoted records (live bodies). */
  readonly live: number[] = [];
  private demoteQ: number[] = [];
  readonly root: THREE.Group;
  private types: TypeMeshes[] = [];
  private farCar: THREE.InstancedMesh;
  private farBox: THREE.InstancedMesh;
  private farCarJ: THREE.InstancedBufferAttribute;
  private farBoxJ: THREE.InstancedBufferAttribute;
  private doors: THREE.InstancedMesh;
  private props: THREE.InstancedMesh;
  readonly mat: THREE.MeshStandardMaterial;
  private depth: THREE.MeshDepthMaterial;
  private sideMat: THREE.MeshStandardMaterial;
  private doorGeo: THREE.BoxGeometry;
  private propGeo: THREE.BoxGeometry;
  readonly U: JamUniforms;
  /** Own game clock (uJT). */
  t = 0;
  private dirty = true;
  private frame = 0;
  private alarmSlot = 0;
  private tokens = 0;
  /** Glass / fire / alarm effects of hard hits: a big blast promoting 100 cars shows ~10 of them. */
  private fxTokens = 10;
  unwinding = false;
  private unwindAt = 0;
  stats = { promoted: 0, demoted: 0, near: 0, far: 0, alarms: 0, fires: 0 };
  hooks: JamHooks = {};

  constructor(private ctx: GameContext, cap: number, parent: THREE.Object3D) {
    this.cap = cap;
    this.M = new Float32Array(cap * 16);
    this.type = new Uint8Array(cap);
    this.paint = new Float32Array(cap);
    this.flags = new Uint8Array(cap);
    this.state = new Uint8Array(cap);
    this.phase = new Float32Array(cap);
    this.t0 = new Float32Array(cap);
    this.sFront = new Float32Array(cap);
    this.line = new Int16Array(cap);
    this.cx = new Float32Array(cap);
    this.cz = new Float32Array(cap);
    this.body = new Float64Array(cap).fill(-1);
    this.settle = new Float32Array(cap);
    this.born = new Float32Array(cap);
    this.stamp = new Uint32Array(cap);
    this.root = new THREE.Group();
    this.root.name = 'exodus.jam';
    this.root.userData.owner = 'exodus';
    parent.add(this.root);
    this.U = {
      uJT: { value: 0 },
      uJamP: { value: new THREE.Vector4(EX.creepStep, EX.creepCycle, EX.creepMax, 0) },
      uJamQ: { value: new THREE.Vector4(EX.alarmWave, EX.alarmHold, 0, 0) },
      uAlarm0: { value: new THREE.Vector4() },
      uAlarm1: { value: new THREE.Vector4() },
      uUnwind: { value: new THREE.Vector2(0, 80) },
    };
    this.mat = makeJamMaterial(this.U);
    this.depth = makeJamDepth(this.U);
    prepareKinds(ctx);
    const nearCap = Math.max(16, EX.nearCap);
    const liveCap = Math.max(8, ctx.quality.isMobile ? EX.promoteMaxPhone : EX.promoteMax) + 8;
    for (const id of JAM_TYPES) {
      const k = kindOf(id);
      const geo = k.geo ?? farGeometries()[k.far];
      const mk = (count: number, name: string): [THREE.InstancedMesh, THREE.InstancedBufferAttribute] => {
        const m = new THREE.InstancedMesh(geo, this.mat, count);
        const a = new THREE.InstancedBufferAttribute(new Float32Array(count * 4), 4).setUsage(THREE.DynamicDrawUsage);
        // per-mesh attribute on a geometry shared with traffic: a thin wrapper geometry keeps theirs untouched
        const g2 = new THREE.BufferGeometry();
        for (const name2 of Object.keys(geo.attributes)) g2.setAttribute(name2, geo.getAttribute(name2));
        if (geo.index) g2.setIndex(geo.index);
        g2.setAttribute('iJam', a);
        m.geometry = g2;
        m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
        m.count = 0;
        m.frustumCulled = false;
        m.name = name;
        m.userData.owner = 'exodus';
        this.root.add(m);
        return [m, a];
      };
      const [near, nearJ] = mk(nearCap, `exodus.jam.${id}`);
      near.castShadow = true;
      near.customDepthMaterial = this.depth;
      const [live, liveJ] = mk(liveCap, `exodus.live.${id}`);
      live.castShadow = true;
      this.types.push({ id, len: k.len, wid: k.wid, hgt: k.hgt, mass: k.mass, far: k.far, near, nearJ, live, liveJ });
    }
    const [fc, fb] = farGeometries();
    const mkFar = (geo: THREE.BufferGeometry, name: string): [THREE.InstancedMesh, THREE.InstancedBufferAttribute] => {
      const a = new THREE.InstancedBufferAttribute(new Float32Array(cap * 4), 4).setUsage(THREE.DynamicDrawUsage);
      const g2 = new THREE.BufferGeometry();
      for (const name2 of Object.keys(geo.attributes)) g2.setAttribute(name2, geo.getAttribute(name2));
      if (geo.index) g2.setIndex(geo.index);
      g2.setAttribute('iJam', a);
      const m = new THREE.InstancedMesh(g2, this.mat, cap);
      m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      m.count = 0;
      m.frustumCulled = false;
      m.name = name;
      m.userData.owner = 'exodus';
      this.root.add(m);
      return [m, a];
    };
    [this.farCar, this.farCarJ] = mkFar(fc, 'exodus.jam.farCar');
    [this.farBox, this.farBoxJ] = mkFar(fb, 'exodus.jam.farBox');
    this.sideMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.45, metalness: 0.2 });
    this.sideMat.name = 'exodus-side';
    this.doorGeo = new THREE.BoxGeometry(0.07, 0.95, 1.05);
    this.propGeo = new THREE.BoxGeometry(1, 1, 1);
    const sideCap = Math.max(64, nearCap * 2);
    this.doors = new THREE.InstancedMesh(this.doorGeo, this.sideMat, sideCap);
    this.props = new THREE.InstancedMesh(this.propGeo, this.sideMat, sideCap);
    for (const m of [this.doors, this.props]) {
      m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      m.setColorAt(0, new THREE.Color(1, 1, 1));
      m.count = 0;
      m.frustumCulled = false;
      m.castShadow = true;
      m.userData.owner = 'exodus';
      this.root.add(m);
    }
    try {
      const t0 = this.types[0];
      warmMaterials(ctx, [
        { material: this.mat, instanced: true, shadow: false, geometry: t0.near.geometry },
        { material: this.sideMat, instanced: 'color', shadow: true },
      ]);
    } catch {
      /* best effort */
    }
  }

  get count(): number {
    let c = 0;
    for (let r = 0; r < this.n; r++) if (this.state[r] === 1 || this.state[r] === 2) c++;
    return c;
  }

  // ─────────────────────────────── building ───────────────────────────────

  /**
   * Fill a polyline (root space x y z triples, from the zone outward) with cars in every lane (offsets m, right of the
   * centreline), up to maxCars. Returns the cars placed.
   */
  addLine(pts: number[], lanes: number[], maxCars: number, seed: number, evac: boolean): number {
    const np = pts.length / 3;
    if (np < 2 || lanes.length === 0 || maxCars <= 0) return 0;
    const P = new Float32Array(pts);
    const cum = new Float32Array(np);
    for (let i = 1; i < np; i++) {
      const dx = P[i * 3] - P[i * 3 - 3], dz = P[i * 3 + 2] - P[i * 3 - 1];
      cum[i] = cum[i - 1] + Math.sqrt(dx * dx + dz * dz);
    }
    const L = cum[np - 1];
    const line: JamLine = { id: this.lineIds++, pts: P, cum, len: L, lanes: lanes.slice(), r0: this.n, r1: this.n, evac };
    const li = this.lines.length;
    this.lines.push(line);
    const rng = Rng.from(seed, 77);
    let placed = 0;
    const perLane = Math.ceil(maxCars / lanes.length);
    for (let ln = 0; ln < lanes.length && placed < maxCars; ln++) {
      const off = lanes[ln];
      let s = 2 + rng.next() * 4;
      const lanePhase = rng.next() * EX.creepCycle;
      let inLane = 0;
      while (placed < maxCars && inLane < perLane && this.n < this.cap) {
        const ti = pickType(rng.next());
        const T = this.types[ti];
        const sc = s + T.len / 2;
        if (sc + T.len / 2 > L) break;
        this.sample(line, sc, _v, _z);
        _x.crossVectors(UP, _z).normalize(); // left (+X)
        // lane offset is to the RIGHT (= −left)
        _v.addScaledVector(_x, -off + (rng.next() - 0.5) * 0.35);
        _y.crossVectors(_z, _x).normalize();
        const yawJ = (rng.next() - 0.5) * 0.06;
        _m.makeBasis(_x, _y, _z);
        if (yawJ !== 0) _m.multiply(_m2.makeRotationY(yawJ));
        _m.setPosition(_v);
        const r = this.n++;
        _m.toArray(this.M, r * 16);
        this.type[r] = ti;
        this.paint[r] = packHex(T.id === 'bus' ? [0xffb38a, 0x5cc8d6, 0xf3f1ec][rng.int(0, 2)] : PALETTE[rng.int(0, PALETTE.length - 1)]);
        let f = 0;
        const abandoned = rng.next() < 0.22;
        if (rng.next() < 1 / 40) f |= JF.hazard;
        if (abandoned) {
          f |= JF.still;
          if (rng.next() < 0.55) f |= JF.door;
          if (T.id !== 'bus' && T.id !== 'box' && rng.next() < 0.4) f |= JF.roof;
        }
        this.flags[r] = f;
        this.state[r] = 1;
        this.phase[r] = lanePhase - sc / EX.creepWave;
        this.t0[r] = abandoned ? -1 : this.t;
        this.sFront[r] = Math.max(0, L - sc);
        this.line[r] = li;
        this.cx[r] = _v.x;
        this.cz[r] = _v.z;
        this.body[r] = -1;
        this.hashAdd(r);
        placed++;
        inLane++;
        s += T.len + EX.gapMin + rng.next() * (EX.gapMax - EX.gapMin);
      }
    }
    line.r1 = this.n;
    this.dirty = true;
    return placed;
  }

  /** A point + unit tangent (x/z, y = 0 slope ignored for the tangent y) at arc length s on a line. */
  sample(line: JamLine, s: number, out: THREE.Vector3, tan: THREE.Vector3): void {
    const P = line.pts, cum = line.cum;
    const n = cum.length;
    s = Math.max(0, Math.min(line.len, s));
    let lo = 0, hi = n - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (cum[mid] <= s) lo = mid;
      else hi = mid;
    }
    const seg = Math.max(1e-4, cum[hi] - cum[lo]);
    const k = (s - cum[lo]) / seg;
    const ax = P[lo * 3], ay = P[lo * 3 + 1], az = P[lo * 3 + 2];
    const bx = P[hi * 3], by = P[hi * 3 + 1], bz = P[hi * 3 + 2];
    out.set(ax + (bx - ax) * k, ay + (by - ay) * k, az + (bz - az) * k);
    tan.set(bx - ax, (by - ay) * 0.0, bz - az).normalize();
  }

  /** A bus / any vehicle that joins as a static record (root-space matrix). Returns the record or -1. */
  addRecord(typeId: KindId, m: THREE.Matrix4, hex: number): number {
    if (this.n >= this.cap) return -1;
    const ti = Math.max(0, JAM_TYPES.indexOf(typeId));
    const r = this.n++;
    m.toArray(this.M, r * 16);
    this.type[r] = ti;
    this.paint[r] = packHex(hex);
    this.flags[r] = JF.still;
    this.state[r] = 1;
    this.phase[r] = 0;
    this.t0[r] = -1;
    this.sFront[r] = 0;
    this.line[r] = -1;
    this.cx[r] = this.M[r * 16 + 12];
    this.cz[r] = this.M[r * 16 + 14];
    this.body[r] = -1;
    this.hashAdd(r);
    this.dirty = true;
    return r;
  }

  typeDims(r: number): { len: number; wid: number; hgt: number } {
    return this.types[this.type[r]];
  }

  // ─────────────────────────────── spatial hash ───────────────────────────────
  private key(ix: number, iz: number): number {
    return (ix + 32768) * 65536 + (iz + 32768);
  }

  private hashAdd(r: number): void {
    const k = this.key(Math.floor(this.cx[r] / 16), Math.floor(this.cz[r] / 16));
    let l = this.hash.get(k);
    if (!l) this.hash.set(k, (l = []));
    l.push(r);
  }

  /** Every static / promoted record whose centre is within r of (x, z) (root space). */
  forNear(x: number, z: number, rad: number, fn: (r: number, d: number) => void): void {
    const q = ++this.q;
    const i0 = Math.floor((x - rad) / 16), i1 = Math.floor((x + rad) / 16);
    const j0 = Math.floor((z - rad) / 16), j1 = Math.floor((z + rad) / 16);
    for (let i = i0; i <= i1; i++)
      for (let j = j0; j <= j1; j++) {
        const l = this.hash.get(this.key(i, j));
        if (!l) continue;
        for (let k = 0; k < l.length; k++) {
          const r = l[k];
          if (this.stamp[r] === q) continue;
          this.stamp[r] = q;
          if (this.state[r] !== 1 && this.state[r] !== 2) continue;
          const dx = this.cx[r] - x, dz = this.cz[r] - z;
          const d = Math.sqrt(dx * dx + dz * dz);
          if (d <= rad) fn(r, d);
        }
      }
  }

  // ─────────────────────────────── breathing (CPU mirror) ───────────────────────────────
  private creepOf(r: number): number {
    if (this.t0[r] < 0 || this.flags[r] & JF.wreck) return 0;
    const P = EX.creepCycle;
    const cs = (u: number) => {
      const n = Math.floor(u);
      const f = u - n;
      const k = Math.min(1, Math.max(0, f / 0.35));
      return n + k * k * (3 - 2 * k);
    };
    let off = Math.min(EX.creepStep * (cs((this.t + this.phase[r]) / P) - cs((this.t0[r] + this.phase[r]) / P)), EX.creepMax);
    if (this.unwindAt > 0) {
      const tau = this.t - this.unwindAt - this.sFront[r] / this.U.uUnwind.value.y;
      if (tau > 0) off += tau < 7.5 ? tau * tau : 56.25 + (tau - 7.5) * 15;
    }
    return off;
  }

  /** The record's current world (root-space) matrix incl. its creep. */
  matrixOf(r: number, out: THREE.Matrix4): THREE.Matrix4 {
    out.fromArray(this.M, r * 16);
    const off = this.creepOf(r);
    if (off !== 0) {
      const e = out.elements;
      e[12] += e[8] * off;
      e[13] += e[9] * off;
      e[14] += e[10] * off;
    }
    return out;
  }

  // ─────────────────────────────── promotion ───────────────────────────────

  get liveCap(): number {
    return this.ctx.quality.isMobile ? EX.promoteMaxPhone : EX.promoteMax;
  }

  /** Make record r a real body with this velocity (LOCAL m/s). impact = hit speed for glass / fire / alarms. */
  promote(r: number, vx: number, vy: number, vz: number, impact: number, chain = false): boolean {
    if (this.state[r] !== 1) return false;
    if (this.unwinding && !(this.flags[r] & JF.wreck)) return false;
    if (chain) {
      if (this.tokens < 1) return false;
      this.tokens -= 1;
    }
    if (this.live.length >= this.liveCap) {
      // the oldest live body settles back into the jam
      let best = -1, bt = Infinity;
      for (const o of this.live) if (this.born[o] < bt) ((bt = this.born[o]), (best = o));
      if (best >= 0) this.demote(best);
      if (this.live.length >= this.liveCap) return false;
    }
    const ctx = this.ctx;
    const T = this.types[this.type[r]];
    this.matrixOf(r, _m);
    _m.decompose(_v, _q, _s);
    const ro = this.root.parent ? this.root.parent.position : _v2.set(0, 0, 0);
    const lx = _v.x + ro.x, ly = _v.y + ro.y, lz = _v.z + ro.z;
    let body: RAPIER.RigidBody;
    try {
      body = ctx.physics.world.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic().setTranslation(lx, ly + 0.05, lz).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }).setLinearDamping(0.05).setAngularDamping(0.3).setCcdEnabled(impact > 25),
      );
      const h = Math.max(0.6, T.hgt);
      const col = ctx.physics.world.createCollider(
        RAPIER.ColliderDesc.cuboid(Math.max(0.5, T.wid * 0.48), h * 0.45, Math.max(1, T.len * 0.48))
          .setTranslation(0, h * 0.47, 0)
          .setMass(T.mass)
          .setFriction(0.75)
          .setRestitution(0.08)
          .setCollisionGroups(groups(G.PARKED, G.ALL)),
        body,
      );
      ctx.physics.tag(col, { kind: 'parkedCar', material: 'metal', data: { exodus: r } });
      _lv.x = vx;
      _lv.y = vy;
      _lv.z = vz;
      body.setLinvel(_lv, true);
      if (impact > 4) {
        const sp = Math.min(3, impact * 0.08);
        body.setAngvel({ x: (Math.random() - 0.5) * sp, y: (Math.random() - 0.5) * sp, z: (Math.random() - 0.5) * sp }, true);
      }
    } catch {
      return false;
    }
    this.body[r] = body.handle;
    this.state[r] = 2;
    this.settle[r] = 0;
    this.born[r] = this.t;
    this.live.push(r);
    this.stats.promoted++;
    this.dirty = true;
    try {
      ctx.physicsBudget.track(body, {
        owner: 'exodus',
        priority: 1,
        onFreeze: () => {
          this.demoteQ.push(r);
          return true;
        },
        onRemove: () => {
          this.body[r] = -2; // the budget removes it: demote at the last pose
          this.demoteQ.push(r);
        },
      });
    } catch {
      /* budget */
    }
    // the hit itself
    if (impact >= EX.hardHit && this.fxTokens < 1) this.flags[r] |= JF.wreck;
    else if (impact >= EX.hardHit) {
      this.fxTokens -= 1;
      this.flags[r] |= JF.wreck;
      _v.set(lx, ly + T.hgt * 0.7, lz);
      try {
        ctx.fx.glassShards(_v, 14);
      } catch {
        /* fx */
      }
      ctx.events.emit('glassBreak', { position: _v.clone(), shattered: true });
      this.hooks.onHardHit?.(_v.x - ro.x, _v.y - ro.y, _v.z - ro.z, impact);
      if (impact >= EX.fireHit && Math.random() < EX.fireChance) {
        this.stats.fires++;
        try {
          ctx.fx.fuelFire?.({ position: _v.clone(), size: 3 + Math.random() * 2, duration: 30, onWater: false });
        } catch {
          /* fx */
        }
      }
    }
    this.hooks.onPromote?.(r, impact);
    return true;
  }

  /** Back to a static record at the body's pose (wreck tint if it was hit hard or tipped). */
  demote(r: number): void {
    if (this.state[r] !== 2) return;
    const ctx = this.ctx;
    const h = this.body[r];
    const b = h >= 0 ? ctx.physics.world.getRigidBody(h) : null;
    const ro = this.root.parent ? this.root.parent.position : _v2.set(0, 0, 0);
    if (b) {
      const t = b.translation(_rt), q = b.rotation(_rq);
      _q.set(q.x, q.y, q.z, q.w);
      _v.set(t.x - ro.x, t.y - ro.y, t.z - ro.z);
      _m.compose(_v, _q, _s.set(1, 1, 1));
      _m.toArray(this.M, r * 16);
      try {
        ctx.physicsBudget.untrack(b);
      } catch {
        /* budget */
      }
      ctx.physics.removeBody(b);
    }
    // tipped over = a wreck
    if (this.M[r * 16 + 5] < 0.8) this.flags[r] |= JF.wreck;
    this.t0[r] = -1;
    this.flags[r] |= JF.still;
    this.flags[r] &= ~(JF.door | JF.roof);
    this.body[r] = -1;
    this.state[r] = 1;
    this.cx[r] = this.M[r * 16 + 12];
    this.cz[r] = this.M[r * 16 + 14];
    this.hashAdd(r);
    const i = this.live.indexOf(r);
    if (i >= 0) this.live.splice(i, 1);
    this.stats.demoted++;
    this.dirty = true;
  }

  /** Something moving at (x, z) root space with radius rad: promote the cars it is about to touch. */
  touch(x: number, z: number, rad: number, vx: number, vz: number, speed: number, chain: boolean): void {
    const T = this.tq;
    T.rad = rad;
    T.vx = vx;
    T.vz = vz;
    T.speed = speed;
    T.chain = chain;
    this.forNear(x, z, rad + 3, this.touchFn);
  }

  /** touch() without a closure per call (it runs every frame). */
  private tq = { rad: 0, vx: 0, vz: 0, speed: 0, chain: false };
  private touchFn = (r: number, d: number): void => {
    if (this.state[r] !== 1) return;
    const T = this.types[this.type[r]];
    const q = this.tq;
    if (d > q.rad + T.len * 0.5) return;
    this.promote(r, q.vx * 0.15, 0, q.vz * 0.15, q.speed, q.chain);
  };

  /** A blast / D01 hit at (x, y, z) root space: everything within rad flies. */
  blast(x: number, y: number, z: number, rad: number, strength: number): number {
    let n = 0;
    this.forNear(x, z, rad, (r, d) => {
      const k = 1 - d / Math.max(1, rad);
      const sp = strength * (0.35 + 0.65 * k);
      const dx = this.cx[r] - x, dz = this.cz[r] - z;
      const L = Math.max(0.5, Math.sqrt(dx * dx + dz * dz));
      if (this.state[r] === 1) {
        if (this.promote(r, (dx / L) * sp, sp * 0.45 + 2, (dz / L) * sp, sp)) n++;
      } else if (this.state[r] === 2) {
        const b = this.ctx.physics.world.getRigidBody(this.body[r]);
        if (b) {
          const lv = b.linvel(_lv);
          _lv.x = lv.x + (dx / L) * sp * 0.6;
          _lv.y = lv.y + sp * 0.3;
          _lv.z = lv.z + (dz / L) * sp * 0.6;
          b.setLinvel(_lv, true);
        }
      }
    });
    if (n > 0 && strength > EX.hardHit) this.alarm(x, z);
    void y;
    return n;
  }

  /** Start an alarm wave from a root-space point (2 slots, round robin). */
  alarm(x: number, z: number): void {
    const u = this.alarmSlot++ % 2 === 0 ? this.U.uAlarm0.value : this.U.uAlarm1.value;
    // a fresh wave close to a running one just keeps that one
    const o = this.alarmSlot % 2 === 0 ? this.U.uAlarm1.value : this.U.uAlarm0.value;
    if (o.w > 0 && this.t - o.z < 3 && (o.x - x) * (o.x - x) + (o.y - z) * (o.y - z) < 900) {
      this.alarmSlot--;
      return;
    }
    u.set(x, z, this.t, 1);
    this.stats.alarms++;
  }

  /** The alarm front (root space distance from its origin) for the sound, or -1. */
  alarmFront(slot: number, out: THREE.Vector3): number {
    const u = slot === 0 ? this.U.uAlarm0.value : this.U.uAlarm1.value;
    if (u.w <= 0) return -1;
    const age = this.t - u.z;
    if (age > 60) {
      u.w = 0;
      return -1;
    }
    out.set(u.x, 0, u.y);
    return age * EX.alarmWave;
  }

  // ─────────────────────────────── per frame ───────────────────────────────

  update(dt: number, cam: THREE.Vector3): void {
    this.t += dt;
    const U = this.U;
    U.uJT.value = this.t;
    U.uJamP.value.set(EX.creepStep, EX.creepCycle, EX.creepMax, 0);
    U.uJamQ.value.set(EX.alarmWave, EX.alarmHold, 0, 0);
    this.tokens = Math.min(EX.chainPerS, this.tokens + dt * EX.chainPerS);
    this.fxTokens = Math.min(10, this.fxTokens + dt * 8);
    while (this.demoteQ.length) {
      const r = this.demoteQ.pop()!;
      this.demote(r);
    }
    // live bodies: draw, settle, push neighbours
    const ctx = this.ctx;
    const ro = this.root.parent ? this.root.parent.position : _v2.set(0, 0, 0);
    for (const T of this.types) T.live.count = 0;
    for (let k = this.live.length - 1; k >= 0; k--) {
      const r = this.live[k];
      const b = this.body[r] >= 0 ? ctx.physics.world.getRigidBody(this.body[r]) : null;
      if (!b) {
        this.demote(r);
        continue;
      }
      const t = b.translation(_rt), q = b.rotation(_rq);
      _v.set(t.x - ro.x, t.y - ro.y, t.z - ro.z);
      _q.set(q.x, q.y, q.z, q.w);
      if (t.y < -200) {
        this.demote(r);
        this.state[r] = 3;
        continue;
      }
      const T = this.types[this.type[r]];
      const slot = T.live.count;
      if (slot < T.live.instanceMatrix.count) {
        _m.compose(_v, _q, _s.set(1, 1, 1));
        T.live.setMatrixAt(slot, _m);
        const a = T.liveJ.array as Float32Array;
        a[slot * 4] = this.paint[r];
        a[slot * 4 + 1] = (this.flags[r] & ~JF.hazard) | 0;
        a[slot * 4 + 2] = 0;
        a[slot * 4 + 3] = -1;
        T.live.count = slot + 1;
      }
      this.cx[r] = _v.x;
      this.cz[r] = _v.z;
      const lv = b.linvel(_lv);
      const sp2 = lv.x * lv.x + lv.y * lv.y + lv.z * lv.z;
      if (sp2 < 0.3) {
        this.settle[r] += dt;
        if (this.settle[r] > EX.settleS && len2sq(_v.x - cam.x, _v.z - cam.z) > 144) {
          this.demote(r);
          continue;
        }
      } else this.settle[r] = 0;
      if (sp2 > 12) {
        const sp = Math.sqrt(sp2);
        this.touch(_v.x, _v.z, T.len * 0.5 + 1.2, lv.x, lv.z, sp, true);
      }
    }
    for (const T of this.types) {
      if (T.live.count > 0) {
        T.live.instanceMatrix.needsUpdate = true;
        T.liveJ.needsUpdate = true;
      }
      T.live.visible = T.live.count > 0;
    }
    // static bands
    if (this.dirty || ++this.frame % 12 === 0) this.refresh(cam);
    if (this.unwinding && this.t - this.unwindAt > EX.unwindS) this.finishUnwind();
  }

  private refresh(cam: THREE.Vector3): void {
    this.dirty = false;
    const near2 = EX.nearDist * EX.nearDist, far2 = EX.farDist * EX.farDist;
    for (const T of this.types) T.near.count = 0;
    let fc = 0, fb = 0, dc = 0, pc = 0;
    const doorCap = this.doors.instanceMatrix.count, propCap = this.props.instanceMatrix.count;
    const fcA = this.farCarJ.array as Float32Array, fbA = this.farBoxJ.array as Float32Array;
    for (let r = 0; r < this.n; r++) {
      if (this.state[r] !== 1) continue;
      const dx = this.cx[r] - cam.x, dz = this.cz[r] - cam.z;
      const d2 = dx * dx + dz * dz;
      if (d2 > far2) continue;
      const T = this.types[this.type[r]];
      const y = this.flags[r] | (Math.floor(this.sFront[r]) * 32);
      _m.fromArray(this.M, r * 16);
      if (d2 < near2 && T.near.count < T.near.instanceMatrix.count) {
        const s = T.near.count++;
        T.near.setMatrixAt(s, _m);
        const a = T.nearJ.array as Float32Array;
        a[s * 4] = this.paint[r];
        a[s * 4 + 1] = y;
        a[s * 4 + 2] = this.phase[r];
        a[s * 4 + 3] = this.t0[r];
        const f = this.flags[r];
        if (f & JF.door && !(f & JF.wreck) && dc < doorCap) {
          // driver door, hinged at its front edge, swung out 60°
          _m2.makeTranslation(T.wid * 0.5, 0.35, T.len * 0.14);
          _m.multiply(_m2);
          _m.multiply(_m2.makeRotationY(-Math.PI / 3));
          _m.multiply(_m2.makeTranslation(0, 0.5, -0.52));
          this.doors.setMatrixAt(dc, _m);
          this.doors.setColorAt(dc, _col.setHex(unpackHex(this.paint[r])));
          dc++;
          _m.fromArray(this.M, r * 16);
        }
        if (f & JF.roof && !(f & JF.wreck) && pc < propCap) {
          const canoe = (r & 3) === 0;
          _m2.compose(_v.set(0, T.hgt + (canoe ? 0.22 : 0.2), canoe ? -0.1 : -0.25), _q.identity(), _s.set(canoe ? 0.62 : 1.15, canoe ? 0.3 : 0.38, canoe ? 4.6 : 1.35));
          _m.multiply(_m2);
          this.props.setMatrixAt(pc, _m);
          this.props.setColorAt(pc, _col.setHex(canoe ? ((r & 4) ? 0xff5a2a : 0xffd23a) : 0x2a2e35));
          pc++;
        }
      } else {
        // far silhouette scaled to the type
        const box = T.far === 1;
        if (box) _m.multiply(_m2.makeScale(T.wid, T.hgt, T.len));
        else _m.multiply(_m2.makeScale(T.wid / 1.86, T.hgt / 1.4, T.len / 4.36));
        const mesh = box ? this.farBox : this.farCar;
        const arr = box ? fbA : fcA;
        const s = box ? fb++ : fc++;
        if (s >= mesh.instanceMatrix.count) continue;
        mesh.setMatrixAt(s, _m);
        arr[s * 4] = this.paint[r];
        arr[s * 4 + 1] = y;
        arr[s * 4 + 2] = this.phase[r];
        arr[s * 4 + 3] = this.t0[r];
      }
    }
    let nn = 0;
    for (const T of this.types) {
      T.near.instanceMatrix.needsUpdate = true;
      T.nearJ.needsUpdate = true;
      T.near.visible = T.near.count > 0;
      nn += T.near.count;
    }
    this.farCar.count = fc;
    this.farBox.count = fb;
    this.farCar.visible = fc > 0;
    this.farBox.visible = fb > 0;
    this.farCar.instanceMatrix.needsUpdate = true;
    this.farBox.instanceMatrix.needsUpdate = true;
    this.farCarJ.needsUpdate = true;
    this.farBoxJ.needsUpdate = true;
    this.doors.count = dc;
    this.props.count = pc;
    this.doors.visible = dc > 0;
    this.props.visible = pc > 0;
    this.doors.instanceMatrix.needsUpdate = true;
    this.props.instanceMatrix.needsUpdate = true;
    if (this.doors.instanceColor) this.doors.instanceColor.needsUpdate = true;
    if (this.props.instanceColor) this.props.instanceColor.needsUpdate = true;
    this.stats.near = nn;
    this.stats.far = fc + fb;
  }

  /** All clear: the evacuation's lines roll away from their front and fade. */
  unwind(): void {
    if (this.unwinding) return;
    this.unwinding = true;
    this.unwindAt = this.t;
    let maxL = 1;
    for (const l of this.lines) maxL = Math.max(maxL, l.len);
    this.U.uUnwind.value.set(this.t, Math.max(30, maxL / 40));
  }

  private finishUnwind(): void {
    this.unwinding = false;
    this.unwindAt = 0;
    this.U.uUnwind.value.set(0, 80);
    // every non-wreck static record goes; wrecks stay
    for (const r of this.live.slice()) this.demote(r);
    for (let r = 0; r < this.n; r++) if (this.state[r] === 1 && !(this.flags[r] & JF.wreck)) this.state[r] = 3;
    this.lines.length = 0;
    this.compact();
    this.dirty = true;
  }

  /** Remove everything (cleanup / dispose). */
  clear(): void {
    for (const r of this.live.slice()) this.demote(r);
    this.n = 0;
    this.lines.length = 0;
    this.hash.clear();
    this.live.length = 0;
    this.demoteQ.length = 0;
    this.unwinding = false;
    this.unwindAt = 0;
    this.U.uUnwind.value.set(0, 80);
    this.U.uAlarm0.value.w = 0;
    this.U.uAlarm1.value.w = 0;
    this.dirty = true;
  }

  /** Every intact car goes (a new evacuation / more than 2 standalone jams); wrecks stay. */
  clearNonWrecks(): void {
    for (const r of this.live.slice()) this.demote(r);
    for (let r = 0; r < this.n; r++) if (this.state[r] === 1 && !(this.flags[r] & JF.wreck)) this.state[r] = 3;
    this.lines.length = 0;
    this.unwinding = false;
    this.unwindAt = 0;
    this.U.uUnwind.value.set(0, 80);
    this.compact();
    this.dirty = true;
  }

  /** Reclaim gone records (keeps the wrecks; rebuilds the hash). */
  private compact(): void {
    let w = 0;
    for (let r = 0; r < this.n; r++) {
      if (this.state[r] !== 1 && this.state[r] !== 2) continue;
      if (this.state[r] === 2) continue; // live bodies were demoted above
      if (w !== r) {
        this.M.copyWithin(w * 16, r * 16, r * 16 + 16);
        this.type[w] = this.type[r];
        this.paint[w] = this.paint[r];
        this.flags[w] = this.flags[r];
        this.state[w] = this.state[r];
        this.phase[w] = this.phase[r];
        this.t0[w] = this.t0[r];
        this.sFront[w] = this.sFront[r];
        this.line[w] = -1;
        this.cx[w] = this.cx[r];
        this.cz[w] = this.cz[r];
        this.body[w] = -1;
      }
      w++;
    }
    for (let r = w; r < this.n; r++) this.state[r] = 0;
    this.n = w;
    this.hash.clear();
    for (let r = 0; r < this.n; r++) this.hashAdd(r);
  }

  /** Drop the wrecks only (physicsBudget.cleanup). */
  clearWrecks(): void {
    for (const r of this.live.slice()) this.demote(r);
    for (let r = 0; r < this.n; r++) if (this.state[r] === 1 && this.flags[r] & JF.wreck) this.state[r] = 3;
    this.dirty = true;
  }

  /** Random static car near a root-space point (horns): its position into out, or false. */
  randomNear(x: number, z: number, rad: number, out: THREE.Vector3): boolean {
    let pick = -1, seen = 0;
    this.forNear(x, z, rad, (r) => {
      if (this.state[r] !== 1 || this.flags[r] & (JF.wreck | JF.still)) return;
      seen++;
      if (Math.random() * seen < 1) pick = r;
    });
    if (pick < 0) return false;
    this.matrixOf(pick, _m);
    out.set(_m.elements[12], _m.elements[13] + 1, _m.elements[14]);
    return true;
  }

  /** Cars within rad of a root-space point (the horn bed). */
  countNear(x: number, z: number, rad: number): number {
    let n = 0;
    const r2 = rad * rad;
    for (let r = 0; r < this.n; r++) {
      if (this.state[r] !== 1) continue;
      const dx = this.cx[r] - x, dz = this.cz[r] - z;
      if (dx * dx + dz * dz < r2) n++;
    }
    return n;
  }

  dispose(): void {
    this.clear();
    this.root.removeFromParent();
    for (const T of this.types) {
      // wrapper geometries only (the attributes belong to traffic's shared kinds)
      T.near.geometry.dispose();
      T.live.geometry.dispose();
    }
    this.farCar.geometry.dispose();
    this.farBox.geometry.dispose();
    this.doorGeo.dispose();
    this.propGeo.dispose();
    this.mat.dispose();
    this.depth.dispose();
    this.sideMat.dispose();
  }
}

const _col = new THREE.Color();

function len2sq(x: number, z: number): number {
  return x * x + z * z;
}

function pickType(u: number): number {
  let acc = 0;
  for (let i = 0; i < WEIGHTS.length; i++) {
    acc += WEIGHTS[i];
    if (u < acc) return i;
  }
  return 0;
}

/** sRGB hex → a float carrying the 24-bit value (exact in float32). */
export function packHex(hex: number): number {
  return hex & 0xffffff;
}

export function unpackHex(v: number): number {
  return Math.round(v) & 0xffffff;
}
