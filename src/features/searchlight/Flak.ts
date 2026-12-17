import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { sharedStandard } from '../../core/materials';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { GameContext } from '../../game/contracts';
import { SCFG } from './config';
import type { Sprites } from './Sprites';
import type { RaidTarget, TargetList } from './targets';

/**
 * T7-N09 · FLAK. Batteries of quad 40 mm and heavy 88 mm guns on the ground / roofs. Shells are NOT simulated: a salvo
 * schedules bursts at the predicted point (target + vel × time of flight + aim error σ, tighter on a coned plane) that
 * go off at (point, t): one instanced puff (Sprites), a flash, a crack (distance-delayed), damage to whatever is
 * within reach. The 40 mm guns throw tracer streams (one streak per 4 rounds, X01's tracer batch). No target: a box
 * barrage at bomber height over the centre while the stream is near. A blast at a battery silences it.
 */
export interface Battery {
  x: number;
  y: number;
  z: number;
  heavy: boolean;
  cd: number;
  yaw: number;
  pitch: number;
  /** Silenced (a blast hit it). */
  dead: boolean;
  /** Tracer colour 0 orange / 1 green. */
  col: number;
  recoil: number;
  /** The player mans it (the AI fire control leaves it alone). */
  manned: boolean;
}

const MAXB = 256;
const MAXS = 160;

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();

function gaussian(): number {
  return (Math.random() + Math.random() + Math.random() + Math.random() - 2) * 1.73;
}

export class Flak {
  readonly batteries: Battery[] = [];
  readonly mesh: THREE.InstancedMesh;
  on = false;
  /** A battery is manned by the player (its aim changes every frame). */
  manned = false;
  /** Pending bursts: x y z t big (LOCAL, game time). */
  private B = new Float32Array(MAXB * 5);
  private nb = 0;
  /** Live puffs: x y z age size seed. */
  private P: Float32Array;
  private np = 0;
  private capP: number;
  /** Tracer streaks in flight: sx sy sz ex ey ez t0 dur col. */
  private S = new Float32Array(MAXS * 9);
  private ns = 0;
  private t = 0;
  private tickT = 0;
  bursts = 0;
  /** Burst → damage (raid). */
  onBurst: ((x: number, y: number, z: number, heavy: boolean) => void) | null = null;
  /** A salvo left a battery (sound). */
  onFire: ((b: Battery) => void) | null = null;
  /** Box barrage level (absolute y) and centre (LOCAL) while no target is in range; null = quiet. */
  barrage: { x: number; z: number; y: number; r: number } | null = null;

  constructor(ctx: GameContext, cap: number, puffCap: number) {
    this.capP = puffCap;
    this.P = new Float32Array(puffCap * 6);
    // quad mount: a round base, a shield, four barrels along +Z
    const parts: THREE.BufferGeometry[] = [];
    const base = new THREE.CylinderGeometry(1.6, 1.9, 0.8, 12);
    base.translate(0, 0.4, 0);
    parts.push(base);
    const shield = new THREE.BoxGeometry(2.4, 1.3, 0.12);
    shield.translate(0, 1.3, 0.6);
    parts.push(shield);
    for (let i = 0; i < 4; i++) {
      const b = new THREE.CylinderGeometry(0.07, 0.09, 3.6, 6);
      b.rotateX(Math.PI / 2);
      b.translate(i < 2 ? -0.35 - i * 0.25 : 0.35 + (i - 2) * 0.25, 1.35 + (i % 2) * 0.22, 1.9);
      parts.push(b);
    }
    const g = mergeGeometries(parts.map((p) => p.toNonIndexed()), false) ?? base;
    for (const p of parts) p.dispose();
    const m = new THREE.InstancedMesh(g, sharedStandard({ color: 0x4f5a48, roughness: 0.7, metalness: 0.35 }), cap);
    m.name = 'searchlight:flak';
    m.count = 0;
    m.frustumCulled = false;
    m.userData.noOriginShift = true;
    m.userData.owner = 'searchlight';
    m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.mesh = m;
    ctx.engine.scene.add(m);
  }

  place(pts: number[], heavyFrom: number): void {
    this.batteries.length = 0;
    const cap = this.mesh.instanceMatrix.count;
    for (let i = 0; i + 2 < pts.length && this.batteries.length < cap; i += 3) {
      const k = this.batteries.length;
      this.batteries.push({ x: pts[i], y: pts[i + 1], z: pts[i + 2], heavy: k >= heavyFrom, cd: 1 + Math.random() * 3, yaw: Math.random() * 6.28, pitch: 0.6, dead: false, col: k % 3 === 2 ? 1 : 0, recoil: 0, manned: false });
    }
    this.writeMesh();
  }

  /** One more battery (the flak gun outside a raid). Returns it. */
  addBattery(x: number, y: number, z: number, heavy: boolean): Battery | null {
    if (this.batteries.length >= this.mesh.instanceMatrix.count) return null;
    const b: Battery = { x, y, z, heavy, cd: 1, yaw: 0, pitch: 0.6, dead: false, col: 0, recoil: 0, manned: false };
    this.batteries.push(b);
    this.writeMesh();
    return b;
  }

  removeBattery(b: Battery): void {
    const i = this.batteries.indexOf(b);
    if (i >= 0) this.batteries.splice(i, 1);
    this.writeMesh();
  }

  shift(dx: number, dz: number): void {
    for (const b of this.batteries) {
      b.x -= dx;
      b.z -= dz;
    }
    for (let i = 0; i < this.nb; i++) {
      this.B[i * 5] -= dx;
      this.B[i * 5 + 2] -= dz;
    }
    for (let i = 0; i < this.np; i++) {
      this.P[i * 6] -= dx;
      this.P[i * 6 + 2] -= dz;
    }
    for (let i = 0; i < this.ns; i++) {
      this.S[i * 9] -= dx;
      this.S[i * 9 + 2] -= dz;
      this.S[i * 9 + 3] -= dx;
      this.S[i * 9 + 5] -= dz;
    }
  }

  clear(): void {
    this.batteries.length = 0;
    this.mesh.count = 0;
    this.nb = 0;
    this.np = 0;
    this.ns = 0;
  }

  /** A blast at LOCAL (x, z) within r silences the batteries there. Returns how many. */
  silence(x: number, y: number, z: number, r: number): number {
    let n = 0;
    for (const b of this.batteries) {
      if (b.dead) continue;
      if ((b.x - x) ** 2 + (b.y - y) ** 2 + (b.z - z) ** 2 > r * r) continue;
      b.dead = true;
      n++;
    }
    if (n) this.writeMesh();
    return n;
  }

  get alive(): number {
    let n = 0;
    for (const b of this.batteries) if (!b.dead) n++;
    return n;
  }

  /** Schedule one burst at LOCAL (x, y, z) in `delay` s (also used by the flak gun's own shells: delay 0). */
  burst(x: number, y: number, z: number, delay: number, heavy: boolean): void {
    if (this.nb >= MAXB) return;
    const i = this.nb++ * 5;
    this.B[i] = x;
    this.B[i + 1] = y;
    this.B[i + 2] = z;
    this.B[i + 3] = this.t + delay;
    this.B[i + 4] = heavy ? 1 : 0;
  }

  /** A tracer streak from a battery toward (ex, ey, ez) taking `dur` s. */
  streak(sx: number, sy: number, sz: number, ex: number, ey: number, ez: number, dur: number, col: number): void {
    if (this.ns >= MAXS) return;
    const i = this.ns++ * 9;
    const S = this.S;
    S[i] = sx;
    S[i + 1] = sy;
    S[i + 2] = sz;
    S[i + 3] = ex;
    S[i + 4] = ey;
    S[i + 5] = ez;
    S[i + 6] = this.t;
    S[i + 7] = dur;
    S[i + 8] = col;
  }

  update(dt: number, T: TargetList, spr: Sprites): void {
    this.t += dt;
    // fire control at 10 Hz
    if (this.on && (this.tickT -= dt) <= 0) {
      this.tickT = 0.1;
      this.fireControl(0.1, T);
    }
    // bursts due
    for (let i = 0; i < this.nb; ) {
      const o = i * 5;
      if (this.B[o + 3] > this.t) {
        i++;
        continue;
      }
      const x = this.B[o], y = this.B[o + 1], z = this.B[o + 2], heavy = this.B[o + 4] > 0.5;
      this.nb--;
      if (i !== this.nb) this.B.copyWithin(o, this.nb * 5, this.nb * 5 + 5);
      this.addPuff(x, y, z, heavy);
      this.bursts++;
      this.onBurst?.(x, y, z, heavy);
    }
    // puffs: drift with the wind, grow, fade
    const w = GLOBAL_UNIFORMS.uWind.value;
    const night = GLOBAL_UNIFORMS.uNight.value;
    const life = SCFG.puffLife;
    for (let i = 0; i < this.np; ) {
      const o = i * 6;
      const age = (this.P[o + 3] += dt);
      if (age > life) {
        this.np--;
        if (i !== this.np) this.P.copyWithin(o, this.np * 6, this.np * 6 + 6);
        continue;
      }
      this.P[o] += w.x * dt;
      this.P[o + 1] += 0.4 * dt;
      this.P[o + 2] += w.z * dt;
      const sz = this.P[o + 4] * (0.55 + 0.6 * Math.min(1, age / 1.5) + 0.06 * age);
      const a = Math.min(1, age * 12) * (1 - age / life) * 0.85;
      const x = this.P[o], y = this.P[o + 1], z = this.P[o + 2], seed = this.P[o + 5];
      const grey = 0.05 + 0.04 * night;
      spr.smoke(x, y, z, sz, grey, grey, grey * 1.05, a, seed);
      if (age < 0.22) {
        const k = 1 - age / 0.22;
        spr.glow(x, y, z, this.P[o + 4] * (1.6 + 1.2 * k), 3.2 * k, 1.7 * k, 0.6 * k, 1);
      }
      i++;
    }
    // gun recoil + aim
    let dirty = false;
    for (const b of this.batteries) {
      if (b.recoil > 0) {
        b.recoil = Math.max(0, b.recoil - dt * 3);
        dirty = true;
      }
    }
    if (dirty || this.on || this.manned) this.writeMesh();
  }

  private addPuff(x: number, y: number, z: number, heavy: boolean): void {
    let i = this.np;
    if (i >= this.capP) {
      // the oldest goes
      let oi = 0, oa = -1;
      for (let j = 0; j < this.np; j++) {
        if (this.P[j * 6 + 3] > oa) {
          oa = this.P[j * 6 + 3];
          oi = j;
        }
      }
      i = oi;
    } else this.np++;
    const o = i * 6;
    this.P[o] = x;
    this.P[o + 1] = y;
    this.P[o + 2] = z;
    this.P[o + 3] = 0;
    this.P[o + 4] = heavy ? SCFG.puff88 : SCFG.puff40;
    this.P[o + 5] = Math.random();
  }

  /** X01 render hook: tracer streams (LOCAL). */
  renderTracers(t: { streak(hx: number, hy: number, hz: number, dx: number, dy: number, dz: number, len: number, width: number, r: number, g: number, b: number): void }): void {
    const S = this.S;
    const night = 1 + 0.8 * GLOBAL_UNIFORMS.uNight.value;
    for (let i = 0; i < this.ns; ) {
      const o = i * 9;
      const f = (this.t - S[o + 6]) / Math.max(0.05, S[o + 7]);
      if (f >= 1) {
        this.ns--;
        if (i !== this.ns) S.copyWithin(o, this.ns * 9, this.ns * 9 + 9);
        continue;
      }
      i++;
      const dx = S[o + 3] - S[o], dy = S[o + 4] - S[o + 1], dz = S[o + 5] - S[o + 2];
      const L = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
      const hx = S[o] + dx * f, hy = S[o + 1] + dy * f, hz = S[o + 2] + dz * f;
      const green = S[o + 8] > 0.5;
      t.streak(hx, hy, hz, dx / L, dy / L, dz / L, 28 + 30 * f, 0.9 + 1.4 * f, (green ? 0.6 : 3) * night, (green ? 2.6 : 1.4) * night, (green ? 0.7 : 0.35) * night);
    }
  }

  private fireControl(step: number, T: TargetList): void {
    const sv = Math.max(200, SCFG.shellV);
    for (const b of this.batteries) {
      if (b.dead || b.manned) continue;
      b.cd -= step;
      if (b.cd > 0) continue;
      const range = b.heavy ? SCFG.range88 : SCFG.range40;
      // the target: a coned plane first, else the nearest in range
      let best: RaidTarget | null = null;
      let bs = Infinity;
      for (let i = 0; i < T.n; i++) {
        const t = T.list[i];
        const dx = t.pos.x - b.x, dy = t.pos.y - b.y, dz = t.pos.z - b.z;
        if (dy < 120) continue;
        const d2 = dx * dx + dy * dy + dz * dz;
        if (d2 > range * range) continue;
        const score = d2 * (t.lit > 0 ? 0.15 : 1);
        if (score < bs) {
          bs = score;
          best = t;
        }
      }
      const gap = b.heavy ? SCFG.gap88 : SCFG.gap40;
      if (best) {
        const coned = best.lit > 0;
        const d = Math.sqrt(bs / (coned ? 0.15 : 1));
        const tof = d / sv;
        const sig = coned ? SCFG.sigmaConed : SCFG.sigma;
        const n = b.heavy ? 1 : 4;
        const px = best.pos.x + best.vel.x * tof, py = best.pos.y + best.vel.y * tof, pz = best.pos.z + best.vel.z * tof;
        this.aimAt(b, px, py, pz);
        for (let k = 0; k < n; k++) {
          const ex = px + gaussian() * sig, ey = py + gaussian() * sig * 0.7, ez = pz + gaussian() * sig;
          this.burst(ex, ey, ez, tof + k * 0.14, b.heavy);
          if (!b.heavy && (k === 0 || k === 3)) this.streak(b.x, b.y + 1.6, b.z, ex, ey, ez, tof + k * 0.14, b.col);
        }
        b.cd = gap * (0.8 + Math.random() * 0.4);
        b.recoil = 1;
        this.onFire?.(b);
      } else if (this.barrage) {
        const B = this.barrage;
        const a = Math.random() * 6.28, r = Math.sqrt(Math.random()) * B.r;
        const ex = B.x + Math.cos(a) * r, ez = B.z + Math.sin(a) * r, ey = B.y + gaussian() * 220;
        const d = Math.sqrt((ex - b.x) ** 2 + (ey - b.y) ** 2 + (ez - b.z) ** 2);
        if (d < range) {
          this.aimAt(b, ex, ey, ez);
          const tof = d / sv;
          const n = b.heavy ? 1 : 3;
          for (let k = 0; k < n; k++) {
            const jx = ex + gaussian() * 40, jy = ey + gaussian() * 30, jz = ez + gaussian() * 40;
            this.burst(jx, jy, jz, tof + k * 0.16, b.heavy);
            if (!b.heavy && k === 0) this.streak(b.x, b.y + 1.6, b.z, jx, jy, jz, tof, b.col);
          }
          b.recoil = 1;
          this.onFire?.(b);
        }
        b.cd = gap * (1.2 + Math.random() * 0.8);
      } else b.cd = 0.5 + Math.random();
    }
  }

  private aimAt(b: Battery, x: number, y: number, z: number): void {
    const dx = x - b.x, dy = y - b.y, dz = z - b.z;
    b.yaw = Math.atan2(dx, dz);
    b.pitch = Math.atan2(dy, Math.sqrt(dx * dx + dz * dz));
  }

  writeMesh(): void {
    let k = 0;
    for (const b of this.batteries) {
      _e.set(b.dead ? 0.35 : -b.pitch * 0.9, b.yaw, b.dead ? 0.4 : 0);
      _q.setFromEuler(_e);
      const sc = b.heavy ? 1.55 : 1;
      _p.set(b.x, b.y - (b.dead ? 0.6 : 0), b.z);
      _p.x -= Math.sin(b.yaw) * b.recoil * 0.25;
      _p.z -= Math.cos(b.yaw) * b.recoil * 0.25;
      _s.set(sc, sc, sc);
      _m.compose(_p, _q, _s);
      this.mesh.setMatrixAt(k++, _m);
    }
    this.mesh.count = k;
    this.mesh.instanceMatrix.needsUpdate = true;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.mesh.geometry.dispose();
  }
}
