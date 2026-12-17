import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import type { GameContext } from '../../game/contracts';
import { setUpdateRange } from '../../core/nogc';
import { warmMaterials } from '../../core/warm';

/**
 * T8-N12 · arrow volleys: every arrow is one instance of ONE draw call whose flight is closed-form on the GPU
 * (p = p0 + v t − ½ g t², nose along the velocity) from its launch data; after landing it stays stuck in the ground,
 * tilted along its last velocity, and fades. The CPU only resolves the landing (a soldier under it may fall) and
 * checks flying arrows against you: a car / truck collects them (a hedgehog: up to `stuckMax` arrows ride along in
 * the body's frame), the hero's aura deflects them with a spark, a fast jet's wake scatters them.
 * Burning arrows (dusk) glow at the tip. LOCAL coordinates, mesh noOriginShift (shift() moves the launch data).
 */

const VERT_PARS = /* glsl */ `
attribute vec4 iP;
attribute vec4 iV;
attribute vec2 iL;
attribute float aTip;
uniform float uTT;
uniform vec3 uFl[2];
varying vec3 vACol;
varying float vEm;
`;

const VERT = /* glsl */ `
{
  float flag = iV.w;
  vec3 p = vec3(0.0);
  vec3 d = vec3(0.0, 0.0, 1.0);
  float s = 1.0;
  if (flag < 0.5) s = 0.0;
  else if (flag < 1.5) {
    float age = uTT - iP.w;
    float tl = iL.x - iP.w;
    if (age < 0.0) s = 0.0;
    float a = clamp(age, 0.0, tl);
    p = iP.xyz + iV.xyz * a + vec3(0.0, -4.9 * a * a, 0.0);
    d = normalize(iV.xyz + vec3(0.0, -9.8 * a, 0.0));
    if (age > tl) { p += d * 0.3; s *= clamp((tl + 24.0 - age) * 0.3, 0.0, 1.0); }
  } else {
    p = iP.xyz;
    d = normalize(iV.xyz + vec3(1e-5));
  }
  vec3 r = normalize(cross(vec3(0.0, 1.0, 0.0), d) + vec3(1e-5, 0.0, 0.0));
  vec3 u = cross(d, r);
  vec3 L = position * s;
  wPos = p + r * L.x + u * L.y + d * L.z;
  objectNormal = r * objectNormal.x + u * objectNormal.y + d * objectNormal.z;
  float side = mod(iL.y, 2.0);
  float burn = step(1.5, iL.y);
  vACol = aTip > 0.5 ? vec3(0.55, 0.57, 0.6) : aTip < -0.5 ? uFl[int(side + 0.5)] : vec3(0.36, 0.25, 0.15);
  vEm = aTip > 0.5 ? burn * (0.8 + 0.2 * sin(uTT * 30.0 + iP.w * 50.0)) : 0.0;
}
`;

const _q = new THREE.Quaternion();
const _qi = new THREE.Quaternion();
const _v = new THREE.Vector3();
const _n = new THREE.Vector3();
const _rt = { x: 0, y: 0, z: 0 };
const _rr = { x: 0, y: 0, z: 0, w: 1 };

function arrowGeometry(): THREE.BufferGeometry {
  const pos: number[] = [], nor: number[] = [], tip: number[] = [];
  const box = (cx: number, cy: number, cz: number, sx: number, sy: number, sz: number, t: number) => {
    const x0 = cx - sx / 2, x1 = cx + sx / 2, y0 = cy - sy / 2, y1 = cy + sy / 2, z0 = cz - sz / 2, z1 = cz + sz / 2;
    const quad = (a: number[], b: number[], c: number[], d: number[], n: number[]) => {
      for (const v of [a, b, c, a, c, d]) {
        pos.push(v[0], v[1], v[2]);
        nor.push(n[0], n[1], n[2]);
        tip.push(t);
      }
    };
    quad([x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1], [0, 0, 1]);
    quad([x1, y0, z0], [x0, y0, z0], [x0, y1, z0], [x1, y1, z0], [0, 0, -1]);
    quad([x1, y0, z1], [x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [1, 0, 0]);
    quad([x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0], [-1, 0, 0]);
    quad([x0, y1, z1], [x1, y1, z1], [x1, y1, z0], [x0, y1, z0], [0, 1, 0]);
    quad([x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1], [0, -1, 0]);
  };
  box(0, 0, -0.02, 0.03, 0.03, 0.82, 0); // shaft
  box(0, 0, 0.42, 0.06, 0.06, 0.12, 1); // head
  box(0, 0, -0.38, 0.005, 0.12, 0.16, -1); // fletching (cross)
  box(0, 0, -0.38, 0.12, 0.005, 0.16, -1);
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  g.setAttribute('aTip', new THREE.Float32BufferAttribute(tip, 1));
  return g;
}

/** What the arrows can hit this frame (you). */
export interface ArrowTarget {
  /** LOCAL centre of your body, its radius, your velocity. */
  x: number;
  y: number;
  z: number;
  r: number;
  vx: number;
  vy: number;
  vz: number;
  /** 'stick' (cars / trucks: the body), 'deflect' (hero aura), 'wake' (fast jet: scatter), 'ping' (anything else). */
  kind: 'stick' | 'deflect' | 'wake' | 'ping' | 'none';
  body: RAPIER_T.RigidBody | null;
}

export class Arrows {
  readonly mesh: THREE.Mesh;
  private geo: THREE.InstancedBufferGeometry;
  private mat: THREE.MeshLambertMaterial;
  private P: Float32Array;
  private V: Float32Array;
  private Lb: Float32Array;
  private aP: THREE.InstancedBufferAttribute;
  private aV: THREE.InstancedBufferAttribute;
  private aL: THREE.InstancedBufferAttribute;
  /** Landing resolved (0 = in flight). */
  private done: Uint8Array;
  /** Enemy side each arrow was shot at. */
  private foe: Uint8Array;
  private cursor = 0;
  private readonly flyCap: number;
  // the hedgehog: stuck arrows in the body's frame
  private stuckN = 0;
  private stuckBody: RAPIER_T.RigidBody | null = null;
  private readonly sl: Float32Array;
  private U = { uTT: { value: 0 }, uFl: { value: [new THREE.Vector3(0.31, 0.53, 0.84), new THREE.Vector3(0.91, 0.4, 0.23)] } };
  private dirtyAll = true;
  private live = 0;
  private sparkBudget = 0;
  /** Arrows that hit you (session). */
  hitsOnYou = 0;
  launched = 0;

  constructor(private ctx: GameContext, readonly cap: number, readonly stuckMax: number, parent: THREE.Object3D) {
    this.flyCap = cap - stuckMax;
    this.P = new Float32Array(cap * 4);
    this.V = new Float32Array(cap * 4);
    this.Lb = new Float32Array(cap * 2);
    this.done = new Uint8Array(cap);
    this.foe = new Uint8Array(cap);
    this.sl = new Float32Array(stuckMax * 6);
    const base = arrowGeometry();
    const g = new THREE.InstancedBufferGeometry();
    for (const k of ['position', 'normal', 'aTip']) g.setAttribute(k, base.getAttribute(k));
    base.dispose();
    this.aP = new THREE.InstancedBufferAttribute(this.P, 4).setUsage(THREE.DynamicDrawUsage);
    this.aV = new THREE.InstancedBufferAttribute(this.V, 4).setUsage(THREE.DynamicDrawUsage);
    this.aL = new THREE.InstancedBufferAttribute(this.Lb, 2).setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('iP', this.aP);
    g.setAttribute('iV', this.aV);
    g.setAttribute('iL', this.aL);
    g.instanceCount = cap;
    g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e7);
    this.geo = g;
    const mat = new THREE.MeshLambertMaterial({ color: 0xffffff });
    mat.name = 'clash-arrow-v1';
    const U = this.U;
    mat.onBeforeCompile = (sh) => {
      Object.assign(sh.uniforms, U);
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\n' + VERT_PARS + '\nvec3 wPos;')
        .replace('#include <beginnormal_vertex>', '#include <beginnormal_vertex>\n' + VERT)
        .replace('#include <begin_vertex>', 'vec3 transformed = wPos;');
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', '#include <common>\nvarying vec3 vACol;\nvarying float vEm;')
        .replace('#include <color_fragment>', '#include <color_fragment>\ndiffuseColor.rgb = vACol;')
        .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\ntotalEmissiveRadiance += vEm * vec3(4.0, 1.6, 0.35);');
    };
    mat.customProgramCacheKey = () => 'clash-arrow-v1';
    this.mat = mat;
    const m = new THREE.Mesh(g, mat);
    m.frustumCulled = false;
    m.name = 'clash.arrows';
    m.userData.owner = 'clash';
    m.userData.noOriginShift = true;
    m.visible = false;
    parent.add(m);
    this.mesh = m;
    try {
      warmMaterials(ctx, [{ material: mat, geometry: g }]);
    } catch {
      /* best effort */
    }
  }

  get flying(): number {
    return this.live;
  }
  get stuck(): number {
    return this.stuckN;
  }

  /**
   * One arrow from (x, y, z) at sim time t0 onto (tx, ty, tz) in flight time T. foe = the side it was shot at, burn = a
   * fire arrow. Returns false when the pool is full (the oldest are reused first, so never really).
   */
  launch(x: number, y: number, z: number, tx: number, ty: number, tz: number, T: number, t0: number, side: number, foe: number, burn: boolean): void {
    const i = this.cursor;
    this.cursor = (this.cursor + 1) % this.flyCap;
    const o = i * 4;
    this.P[o] = x;
    this.P[o + 1] = y;
    this.P[o + 2] = z;
    this.P[o + 3] = t0;
    this.V[o] = (tx - x) / T;
    this.V[o + 1] = (ty - y + 4.9 * T * T) / T;
    this.V[o + 2] = (tz - z) / T;
    this.V[o + 3] = 1;
    this.Lb[i * 2] = t0 + T;
    this.Lb[i * 2 + 1] = side + (burn ? 2 : 0);
    this.done[i] = 0;
    this.foe[i] = foe;
    this.dirtyAll = true;
    this.launched++;
  }

  /**
   * Per frame (sim clock t): landings → onLand(x, z, foeSide, burning); flying arrows vs you (tg); the hedgehog follows
   * its body. Returns how many hit you this frame.
   */
  update(t: number, tg: ArrowTarget, onLand: (x: number, y: number, z: number, foe: number, burn: boolean) => void, onHit: (x: number, y: number, z: number, kind: ArrowTarget['kind']) => void): number {
    this.U.uTT.value = t;
    const P = this.P, V = this.V, Lb = this.Lb;
    let live = 0, hits = 0;
    this.sparkBudget = 6;
    const r2 = tg.r * tg.r;
    const wake = tg.kind === 'wake';
    const near2 = wake ? 28 * 28 : r2;
    for (let i = 0; i < this.flyCap; i++) {
      const o = i * 4;
      if (V[o + 3] !== 1) continue;
      const tl = Lb[i * 2];
      const age = t - P[o + 3];
      if (age > tl - P[o + 3] + 24) {
        V[o + 3] = 0;
        this.dirtyAll = true;
        continue;
      }
      if (this.done[i]) continue;
      live++;
      if (age < 0) continue;
      if (t >= tl) {
        this.done[i] = 1;
        const a = tl - P[o + 3];
        onLand(P[o] + V[o] * a, P[o + 1] + V[o + 1] * a - 4.9 * a * a, P[o + 2] + V[o + 2] * a, this.foe[i], Lb[i * 2 + 1] >= 2);
        continue;
      }
      if (tg.kind === 'none') continue;
      const px = P[o] + V[o] * age, py = P[o + 1] + V[o + 1] * age - 4.9 * age * age, pz = P[o + 2] + V[o + 2] * age;
      const dx = px - tg.x, dy = py - tg.y, dz = pz - tg.z;
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 > near2) continue;
      const vx = V[o], vy = V[o + 1] - 9.8 * age, vz = V[o + 2];
      if (wake && d2 > r2) {
        // the jet's wake: thrown off course, tumbling away from the jet
        const d = Math.sqrt(d2) || 1;
        this.relaunch(i, px, py, pz, vx * 0.4 + (dx / d) * 30 + tg.vx * 0.3, vy * 0.3 + (dy / d) * 12 + 6, vz * 0.4 + (dz / d) * 30 + tg.vz * 0.3, t);
        continue;
      }
      hits++;
      this.hitsOnYou++;
      if (tg.kind === 'stick' && tg.body) {
        this.stick(i, px, py, pz, vx - tg.vx, vy - tg.vy, vz - tg.vz, tg.body);
        onHit(px, py, pz, 'stick');
      } else if (tg.kind === 'deflect') {
        // the aura bats it away: off the surface normal, slower
        const d = Math.sqrt(d2) || 1;
        const nx = dx / d, ny = dy / d, nz = dz / d;
        const dot = vx * nx + vy * ny + vz * nz;
        this.relaunch(i, px, py, pz, (vx - 2 * dot * nx) * 0.55, (vy - 2 * dot * ny) * 0.55 + 3, (vz - 2 * dot * nz) * 0.55, t);
        onHit(px, py, pz, 'deflect');
      } else {
        // a ping off whatever you are: the arrow drops
        this.relaunch(i, px, py, pz, -vx * 0.15 + (Math.random() - 0.5) * 4, 3 + Math.random() * 3, -vz * 0.15 + (Math.random() - 0.5) * 4, t);
        onHit(px, py, pz, 'ping');
      }
      if (this.sparkBudget > 0) {
        this.sparkBudget--;
        _v.set(px, py, pz);
        _n.set(dx, dy, dz).normalize();
        this.ctx.fx.sparks(_v, _n, tg.kind === 'deflect' ? 0.9 : 0.45);
      }
    }
    this.live = live;
    this.follow();
    this.mesh.visible = live > 0 || this.stuckN > 0 || this.anyStuckInGround(t);
    if (this.dirtyAll) {
      this.dirtyAll = false;
      setUpdateRange(this.aP, this.cap * 4, 0);
      setUpdateRange(this.aV, this.cap * 4, 0);
      setUpdateRange(this.aL, this.cap * 2, 0);
    }
    return hits;
  }

  private groundCheckT = -1;
  private groundAny = false;
  private anyStuckInGround(t: number): boolean {
    if (t - this.groundCheckT < 1) return this.groundAny;
    this.groundCheckT = t;
    let any = false;
    for (let i = 0; i < this.flyCap && !any; i++) if (this.V[i * 4 + 3] === 1) any = true;
    this.groundAny = any;
    return any;
  }

  /** Re-fire arrow i from where it is now (deflected / scattered): lands on the ground under its new arc. */
  private relaunch(i: number, x: number, y: number, z: number, vx: number, vy: number, vz: number, t: number): void {
    const o = i * 4;
    const yg = this.groundAt(x + vx * 1.5, z + vz * 1.5);
    const dy = y - yg;
    const T = (vy + Math.sqrt(Math.max(0, vy * vy + 19.6 * Math.max(0, dy)))) / 9.8;
    this.P[o] = x;
    this.P[o + 1] = y;
    this.P[o + 2] = z;
    this.P[o + 3] = t;
    this.V[o] = vx;
    this.V[o + 1] = vy;
    this.V[o + 2] = vz;
    this.Lb[i * 2] = t + Math.max(0.2, T);
    this.done[i] = 1; // a stray: no kill when it lands
    this.dirtyAll = true;
  }

  private groundAt(x: number, z: number): number {
    try {
      const g = this.ctx.world.groundHeightAt(x, z);
      return Number.isFinite(g) ? g : 0;
    } catch {
      return 0;
    }
  }

  /** Arrow i sticks into the body (its slot moves to the hedgehog range). */
  private stick(i: number, x: number, y: number, z: number, vx: number, vy: number, vz: number, body: RAPIER_T.RigidBody): void {
    this.V[i * 4 + 3] = 0;
    this.dirtyAll = true;
    if (this.stuckBody !== body) {
      this.stuckBody = body;
      this.stuckN = 0;
    }
    if (this.stuckN >= this.stuckMax) return;
    let tr: { x: number; y: number; z: number };
    let rr: { x: number; y: number; z: number; w: number };
    try {
      tr = body.translation(_rt);
      rr = body.rotation(_rr);
    } catch {
      return;
    }
    _qi.set(rr.x, rr.y, rr.z, rr.w).invert();
    const l = Math.sqrt(vx * vx + vy * vy + vz * vz) || 1;
    // the tip sinks 0.25 m in, pulled a little toward the body centre (it lands on the shell, not in the air)
    _v.set(x - tr.x, y - tr.y, z - tr.z).multiplyScalar(0.82).applyQuaternion(_qi);
    const k = this.stuckN * 6;
    this.sl[k] = _v.x;
    this.sl[k + 1] = _v.y;
    this.sl[k + 2] = _v.z;
    _v.set(vx / l, vy / l, vz / l).applyQuaternion(_qi);
    this.sl[k + 3] = _v.x;
    this.sl[k + 4] = _v.y;
    this.sl[k + 5] = _v.z;
    this.stuckN++;
  }

  /** The hedgehog rides along: world pose of every stuck arrow from its body. */
  private follow(): void {
    const n = this.stuckN;
    if (n === 0) return;
    const body = this.stuckBody;
    let ok = !!body;
    let tr = _rt, rr = _rr;
    if (body) {
      try {
        tr = body.translation(_rt);
        rr = body.rotation(_rr);
      } catch {
        ok = false;
      }
    }
    if (!ok) {
      this.unstick();
      return;
    }
    _q.set(rr.x, rr.y, rr.z, rr.w);
    const base = this.flyCap;
    for (let s = 0; s < n; s++) {
      const k = s * 6, o = (base + s) * 4;
      _v.set(this.sl[k], this.sl[k + 1], this.sl[k + 2]).applyQuaternion(_q);
      _n.set(this.sl[k + 3], this.sl[k + 4], this.sl[k + 5]).applyQuaternion(_q);
      // P = the arrow centre: the tip is 0.48 ahead of it, sunk 0.25 into the shell
      this.P[o] = tr.x + _v.x - _n.x * 0.23;
      this.P[o + 1] = tr.y + _v.y - _n.y * 0.23;
      this.P[o + 2] = tr.z + _v.z - _n.z * 0.23;
      this.P[o + 3] = 0;
      this.V[o] = _n.x;
      this.V[o + 1] = _n.y;
      this.V[o + 2] = _n.z;
      this.V[o + 3] = 3;
    }
    setUpdateRange(this.aP, n * 4, base * 4);
    setUpdateRange(this.aV, n * 4, base * 4);
  }

  /** Drop the hedgehog (reset, another vehicle). */
  unstick(): void {
    if (this.stuckN === 0 && !this.stuckBody) return;
    for (let s = 0; s < this.stuckMax; s++) this.V[(this.flyCap + s) * 4 + 3] = 0;
    this.stuckN = 0;
    this.stuckBody = null;
    this.dirtyAll = true;
  }

  clear(): void {
    for (let i = 0; i < this.cap; i++) this.V[i * 4 + 3] = 0;
    this.stuckN = 0;
    this.stuckBody = null;
    this.live = 0;
    this.dirtyAll = true;
    this.mesh.visible = false;
  }

  shift(dx: number, dz: number): void {
    for (let i = 0; i < this.flyCap; i++) {
      this.P[i * 4] -= dx;
      this.P[i * 4 + 2] -= dz;
    }
    this.dirtyAll = true;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.geo.dispose();
    this.mat.dispose();
  }
}
