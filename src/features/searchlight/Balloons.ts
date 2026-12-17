import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { sharedStandard } from '../../core/materials';
import { setUpdateRange } from '../../core/nogc';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { GameContext } from '../../game/contracts';
import { SCFG } from './config';
import { FallingCables } from './FallingCable';
import type { Raid } from './Raid';
import { squashPoint } from './squash';

/**
 * T7-N09 · BARRAGE BALLOONS. 40 (phone 20) silver balloons in a curtain grid over the centre (180 m spacing, 600–1 500 m
 * up), ONE instanced balloon mesh (envelope + three fins, nose into the wind, bobbing), ONE LineSegments for every
 * cable (12 points each, sagging downwind, rebuilt in place per frame, CPU radially squashed) + the falling ropes in
 * the same buffer, ONE instanced winch-truck mesh. States: up · dragged (a plane took its cable: pulled toward the
 * falling plane at 25 m/s, bursts below 300 m) · burning (the envelope falls on fire) · gone. Shot / burst = a
 * hydrogen fireball and the cable falls as a verlet rope (FallingCable.ts) that slices what it lands on.
 * LOCAL arrays, shifted in one originShift loop.
 */
const CAP = 48;
const PTS = 12;
export const ST_UP = 0, ST_DRAG = 1, ST_BURN = 2, ST_GONE = 3, ST_LOOSE = 4;

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _c = new THREE.Color();
const _w = new THREE.Vector3();

export class Balloons {
  // anchors (winch truck, LOCAL), balloon (LOCAL), heights
  readonly wx = new Float64Array(CAP);
  readonly wy = new Float32Array(CAP);
  readonly wz = new Float64Array(CAP);
  readonly bx = new Float64Array(CAP);
  readonly by = new Float32Array(CAP);
  readonly bz = new Float64Array(CAP);
  /** Wanted height above the winch, current height. */
  readonly hT = new Float32Array(CAP);
  readonly h = new Float32Array(CAP);
  readonly st = new Uint8Array(CAP);
  readonly ph = new Float32Array(CAP);
  /** Dragged: what took it (sky id, −1 = the player's plane), the burning / falling speed, the burn time. */
  readonly dragId = new Float64Array(CAP);
  readonly vy = new Float32Array(CAP);
  readonly burnT = new Float32Array(CAP);
  /** Winch truck tipped over 0..1 (a falling cable yanked it). */
  readonly tip = new Float32Array(CAP);
  readonly tipYaw = new Float32Array(CAP);
  n = 0;
  on = false;
  down = 0;
  cuts = 0;
  readonly mesh: THREE.InstancedMesh;
  readonly trucks: THREE.InstancedMesh;
  readonly lines: THREE.LineSegments;
  private pos: Float32Array;
  private aPos: THREE.BufferAttribute;
  readonly ropes: FallingCables;
  private t = 0;
  /** Wind direction (unit, xz) the cables sag toward. */
  private wdx = 1;
  private wdz = 0;
  private gyC = 0;
  /** The raid (set in update) for sounds. */
  private raid: Raid | null = null;

  constructor(private ctx: GameContext) {
    // envelope + 3 fins (nose +Z)
    const env = new THREE.SphereGeometry(1, 18, 12);
    env.scale(1, 1, 2.3);
    const fins: THREE.BufferGeometry[] = [env.toNonIndexed()];
    for (let i = 0; i < 3; i++) {
      const f = new THREE.BoxGeometry(0.08, 1.5, 1.6);
      f.translate(0, 1.05, -1.9);
      f.rotateZ(i === 0 ? 0 : i === 1 ? 2.2 : -2.2);
      fins.push(f.toNonIndexed());
    }
    const g = mergeGeometries(fins, false) ?? env;
    env.dispose();
    const mat = sharedStandard({ color: 0xffffff, roughness: 0.42, metalness: 0.35 });
    const m = new THREE.InstancedMesh(g, mat, CAP);
    m.name = 'searchlight:balloons';
    m.count = 0;
    m.frustumCulled = false;
    m.userData.noOriginShift = true;
    m.userData.owner = 'searchlight';
    m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    m.setColorAt(0, _c.setRGB(1, 1, 1));
    m.instanceColor!.setUsage(THREE.DynamicDrawUsage);
    this.mesh = m;
    // winch truck: cab, bed, drum
    const cab = new THREE.BoxGeometry(2.3, 2.2, 2);
    cab.translate(0, 1.5, 2.6);
    const bed = new THREE.BoxGeometry(2.4, 0.6, 5);
    bed.translate(0, 0.9, -0.6);
    const drum = new THREE.CylinderGeometry(0.75, 0.75, 1.9, 10);
    drum.rotateZ(Math.PI / 2);
    drum.translate(0, 1.95, -1.2);
    const tg = mergeGeometries([cab.toNonIndexed(), bed.toNonIndexed(), drum.toNonIndexed()], false) ?? cab;
    cab.dispose();
    bed.dispose();
    drum.dispose();
    const tm = new THREE.InstancedMesh(tg, sharedStandard({ color: 0x55603f, roughness: 0.75, metalness: 0.2 }), CAP);
    tm.name = 'searchlight:winches';
    tm.count = 0;
    tm.frustumCulled = false;
    tm.userData.noOriginShift = true;
    tm.userData.owner = 'searchlight';
    tm.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.trucks = tm;
    // cables + ropes: one LineSegments
    this.ropes = new FallingCables(ctx);
    const segs = CAP * (PTS - 1) + this.ropes.maxSegments;
    this.pos = new Float32Array(segs * 6);
    const lg = new THREE.BufferGeometry();
    this.aPos = new THREE.BufferAttribute(this.pos, 3).setUsage(THREE.DynamicDrawUsage);
    lg.setAttribute('position', this.aPos);
    lg.setDrawRange(0, 0);
    const lm = new THREE.LineBasicMaterial({ color: 0x3a3d44, transparent: true, opacity: 0.85, fog: true });
    const ls = new THREE.LineSegments(lg, lm);
    ls.name = 'searchlight:cables';
    ls.frustumCulled = false;
    ls.userData.noOriginShift = true;
    ls.userData.owner = 'searchlight';
    this.lines = ls;
    ctx.engine.scene.add(m, tm, ls);
  }

  get count(): number {
    let k = 0;
    for (let i = 0; i < this.n; i++) if (this.st[i] === ST_UP || this.st[i] === ST_DRAG) k++;
    return k;
  }

  /** The curtain over ABSOLUTE (ax, az). */
  place(ax: number, az: number, R: number, n: number): void {
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    const cx = ax - off.x, cz = az - off.z;
    this.clear();
    try {
      this.gyC = ctx.world.groundHeightAt(cx, cz);
    } catch {
      this.gyC = 0;
    }
    const sp = SCFG.spacing;
    const cols = Math.max(2, Math.ceil(Math.sqrt(n * 1.3)));
    const rows = Math.ceil(n / cols);
    const rot = Math.random() * Math.PI;
    const cr = Math.cos(rot), sr = Math.sin(rot);
    const bl = ctx.world?.data?.buildings ?? [];
    for (let k = 0; k < n && this.n < CAP; k++) {
      const gx = ((k % cols) - (cols - 1) / 2) * sp + (Math.random() - 0.5) * sp * 0.35;
      const gz = (Math.floor(k / cols) - (rows - 1) / 2) * sp + (Math.random() - 0.5) * sp * 0.35;
      const x = cx + gx * cr - gz * sr, z = cz + gx * sr + gz * cr;
      if ((x - cx) ** 2 + (z - cz) ** 2 > R * R) continue;
      let y = this.gyC;
      try {
        y = ctx.world.groundHeightAt(x, z);
        if (ctx.world.isDeepWater(x, z)) continue;
      } catch {
        /* keep */
      }
      // on a roof? the winch sits on it
      for (const b of bl) {
        const hw = Math.max(b.w, b.d) * 0.5;
        if (Math.abs(b.x - x) < hw && Math.abs(b.z - z) < hw) y = Math.max(y, b.y + b.h);
      }
      if (!Number.isFinite(y)) continue;
      const i = this.n++;
      this.wx[i] = x;
      this.wy[i] = y;
      this.wz[i] = z;
      this.hT[i] = SCFG.balloonMin + Math.random() * (SCFG.balloonMax - SCFG.balloonMin);
      this.h[i] = 6;
      this.st[i] = ST_UP;
      this.ph[i] = Math.random() * 6.28;
      this.dragId[i] = -2;
      this.vy[i] = 0;
      this.burnT[i] = 0;
      this.tip[i] = 0;
      this.tipYaw[i] = Math.random() * 6.28;
      this.bx[i] = x;
      this.by[i] = y + 6;
      this.bz[i] = z;
    }
    this.on = false;
  }

  setOn(on: boolean): void {
    this.on = on;
  }

  /** Quick raids: every balloon at its height now. */
  raiseNow(): void {
    this.on = true;
    for (let i = 0; i < this.n; i++) if (this.st[i] === ST_UP) this.h[i] = this.hT[i];
  }

  shift(dx: number, dz: number): void {
    for (let i = 0; i < this.n; i++) {
      this.wx[i] -= dx;
      this.wz[i] -= dz;
      this.bx[i] -= dx;
      this.bz[i] -= dz;
    }
    this.ropes.shift(dx, dz);
  }

  clear(): void {
    this.n = 0;
    this.down = 0;
    this.cuts = 0;
    this.on = false;
    this.ropes.clear();
    this.mesh.count = 0;
    this.trucks.count = 0;
    this.lines.geometry.setDrawRange(0, 0);
  }

  /** Cable point of balloon i at height y (LOCAL) into out; false when y is off the cable. */
  cableAt(i: number, y: number, out: THREE.Vector3): boolean {
    const s = this.st[i];
    if (s !== ST_UP && s !== ST_DRAG) return false;
    const y0 = this.wy[i], y1 = this.by[i];
    if (y < y0 || y > y1 || y1 - y0 < 5) return false;
    const f = (y - y0) / (y1 - y0);
    const sag = (y1 - y0) * 0.045 * Math.sin(Math.PI * f);
    out.set(this.wx[i] + (this.bx[i] - this.wx[i]) * f + this.wdx * sag, y, this.wz[i] + (this.bz[i] - this.wz[i]) * f + this.wdz * sag);
    return true;
  }

  /** A plane took cable i (sky id, −1 = you): the balloon is pulled after it. */
  take(i: number, id: number): void {
    if (this.st[i] !== ST_UP) return;
    this.st[i] = ST_DRAG;
    this.dragId[i] = id;
    this.cuts++;
  }

  /** Blast / flak / a weapon hit near LOCAL (x, y, z): balloons within r burst. */
  burstNear(x: number, y: number, z: number, r: number): number {
    let k = 0;
    for (let i = 0; i < this.n; i++) {
      const s = this.st[i];
      if (s !== ST_UP && s !== ST_DRAG && s !== ST_LOOSE) continue;
      const rr = r + SCFG.envelope * 1.6;
      if ((this.bx[i] - x) ** 2 + (this.by[i] - y) ** 2 + (this.bz[i] - z) ** 2 > rr * rr) continue;
      this.burst(i, true);
      k++;
    }
    return k;
  }

  /** A ray (weaponFired) through the balloons: the first one hit within range bursts. */
  rayHit(ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, range: number): boolean {
    let best = -1, bt = range;
    const R = SCFG.envelope * 1.5;
    for (let i = 0; i < this.n; i++) {
      const s = this.st[i];
      if (s !== ST_UP && s !== ST_DRAG && s !== ST_LOOSE) continue;
      const vx = this.bx[i] - ox, vy = this.by[i] - oy, vz = this.bz[i] - oz;
      const t = vx * dx + vy * dy + vz * dz;
      if (t < 0 || t > bt) continue;
      const p2 = vx * vx + vy * vy + vz * vz - t * t;
      if (p2 > R * R) continue;
      bt = t;
      best = i;
    }
    if (best < 0) return false;
    this.burst(best, true);
    return true;
  }

  /** Burst balloon i: the hydrogen fireball, the burning envelope falls, the cable falls (a rope) when `rope`. */
  burst(i: number, rope: boolean): void {
    const ctx = this.ctx;
    const s = this.st[i];
    if (s !== ST_UP && s !== ST_DRAG && s !== ST_LOOSE) return;
    const hadCable = s !== ST_LOOSE;
    this.st[i] = ST_BURN;
    this.vy[i] = -2;
    this.burnT[i] = 0;
    this.down++;
    _p.set(this.bx[i], this.by[i], this.bz[i]);
    ctx.fx.blast?.({ position: _p, tier: 'medium', fireball: 16, radius: 26, impulse: 8, damage: false, shock: false, chunks: false, fires: false, source: 'searchlight.balloon' });
    const c = ctx.engine.camera.position;
    this.raid?.sound.whoomp(_p.distanceTo(c));
    if (hadCable && rope) this.dropCable(i);
  }

  /** The cable of balloon i falls as a rope (when a slot is free; else it just goes). */
  dropCable(i: number): boolean {
    _w.set(this.wdx, 0, this.wdz);
    const ok = this.ropes.drop(this.wx[i], this.wy[i], this.wz[i], this.bx[i], this.by[i], this.bz[i], _w, i);
    return ok;
  }

  /** The hero / something unbreakable snapped cable i: the balloon floats away loose, the cable falls. */
  snap(i: number): void {
    if (this.st[i] !== ST_UP && this.st[i] !== ST_DRAG) return;
    this.dropCable(i);
    this.st[i] = ST_LOOSE;
    this.cuts++;
  }

  update(dt: number, raid: Raid): void {
    this.raid = raid;
    if (!this.n) return;
    const ctx = this.ctx;
    this.t += dt;
    const w = GLOBAL_UNIFORMS.uWind.value;
    const wl = Math.sqrt(w.x * w.x + w.z * w.z);
    if (wl > 0.1) {
      this.wdx = w.x / wl;
      this.wdz = w.z / wl;
    }
    const st = ctx.skyTraffic;
    for (let i = 0; i < this.n; i++) {
      const s = this.st[i];
      if (s === ST_UP) {
        const want = this.on ? this.hT[i] : 4;
        const r = SCFG.rise * dt;
        this.h[i] += THREE.MathUtils.clamp(want - this.h[i], -r * 2, r);
        // downwind lean + bob
        const lean = Math.min(0.18, wl * 0.012) * this.h[i];
        this.bx[i] = this.wx[i] + this.wdx * lean;
        this.bz[i] = this.wz[i] + this.wdz * lean;
        this.by[i] = this.wy[i] + this.h[i] + Math.sin(this.t * 0.35 + this.ph[i]) * Math.min(4, this.h[i] * 0.01);
      } else if (s === ST_DRAG) {
        // pulled toward what took it
        let tx = this.bx[i], ty = this.by[i] - 50, tz = this.bz[i];
        const id = this.dragId[i];
        if (id >= 0) {
          const p = st?.byId(id);
          if (p && !p.gone) {
            tx = p.pos.x;
            ty = p.pos.y;
            tz = p.pos.z;
          }
        } else if (id === -1 && ctx.planes.active) {
          const ps = ctx.planes.state.position;
          tx = ps.x;
          ty = ps.y;
          tz = ps.z;
        }
        const dx = tx - this.bx[i], dy = ty - this.by[i], dz = tz - this.bz[i];
        const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
        const v = Math.min(d, SCFG.dragV * dt);
        if (d > 1) {
          this.bx[i] += (dx / d) * v;
          this.by[i] += (dy / d) * v - 4 * dt;
          this.bz[i] += (dz / d) * v;
        } else this.by[i] -= SCFG.dragV * dt;
        if (this.by[i] - this.wy[i] < SCFG.burstAgl) this.burst(i, false);
      } else if (s === ST_BURN) {
        this.burnT[i] += dt;
        this.vy[i] = Math.max(-38, this.vy[i] - 9.81 * dt * 0.5);
        this.by[i] += this.vy[i] * dt;
        this.bx[i] += w.x * dt * 0.5;
        this.bz[i] += w.z * dt * 0.5;
        let gy = this.wy[i];
        try {
          gy = ctx.world.groundHeightAt(this.bx[i], this.bz[i]);
        } catch {
          /* keep */
        }
        if (this.by[i] < gy + 1) this.st[i] = ST_GONE;
      } else if (s === ST_LOOSE) {
        // drifting away with the wind, slowly climbing
        this.bx[i] += (w.x * 1.4 + this.wdx * 3) * dt;
        this.bz[i] += (w.z * 1.4 + this.wdz * 3) * dt;
        this.by[i] += 1.2 * dt;
      }
      if (this.tip[i] > 0 && this.tip[i] < 1) this.tip[i] = Math.min(1, this.tip[i] + dt * 1.6);
    }
    // ropes (30 Hz inside)
    this.ropes.update(dt, this);
    this.render(raid);
  }

  /** A falling rope yanked winch i: it tips over. */
  yank(i: number, dirX: number, dirZ: number): void {
    if (i < 0 || i >= this.n || this.tip[i] > 0) return;
    this.tip[i] = 0.01;
    this.tipYaw[i] = Math.atan2(dirX, dirZ);
    _p.set(this.wx[i], this.wy[i] + 1, this.wz[i]);
    this.ctx.damage?.apply({ position: _p, radius: 5, impulse: 14, kind: 'impact', source: 'searchlight.winch' });
    this.ctx.fx.dust?.(_p, 4);
  }

  private render(raid: Raid): void {
    const cam = this.ctx.engine.camera.position;
    const spr = raid.sprites;
    let k = 0;
    const E = SCFG.envelope;
    const yaw = Math.atan2(-this.wdx, -this.wdz);
    for (let i = 0; i < this.n; i++) {
      const s = this.st[i];
      if (s === ST_GONE) continue;
      const sq = squashPoint(cam, this.bx[i], this.by[i], this.bz[i], _p);
      if (s === ST_BURN) {
        const b = this.burnT[i];
        _e.set(0.6 + b * 0.25, yaw + b * 0.6, b * 0.9);
        spr.glow(_p.x, _p.y, _p.z, E * 4 * sq, 3, 1.4, 0.35, 0.9);
        spr.smoke(_p.x, _p.y + E * 2 * sq, _p.z, E * 5 * sq, 0.07, 0.06, 0.06, 0.6, (i * 0.37 + b * 0.1) % 1);
        _c.setRGB(0.25, 0.18, 0.15);
        _s.set(E, E * Math.max(0.3, 1 - b * 0.2), E).multiplyScalar(sq);
      } else {
        _e.set(Math.sin(this.t * 0.4 + this.ph[i]) * 0.05 + (s === ST_DRAG ? 0.5 : 0), yaw, Math.sin(this.t * 0.3 + this.ph[i] * 2) * 0.04);
        _c.setRGB(0.74, 0.76, 0.8);
        _s.setScalar(E * sq);
      }
      _q.setFromEuler(_e);
      _m.compose(_p, _q, _s);
      this.mesh.setMatrixAt(k, _m);
      this.mesh.setColorAt(k, _c);
      k++;
    }
    this.mesh.count = k;
    if (k) {
      this.mesh.instanceMatrix.needsUpdate = true;
      this.mesh.instanceColor!.needsUpdate = true;
    }
    // trucks
    let t = 0;
    for (let i = 0; i < this.n; i++) {
      const tp = this.tip[i];
      _e.set(0, this.tipYaw[i], tp * 1.5);
      _q.setFromEuler(_e);
      _p.set(this.wx[i], this.wy[i] + tp * 0.6, this.wz[i]);
      _s.set(1, 1, 1);
      _m.compose(_p, _q, _s);
      this.trucks.setMatrixAt(t++, _m);
    }
    this.trucks.count = t;
    if (t) this.trucks.instanceMatrix.needsUpdate = true;
    // cables
    const P = this.pos;
    let v = 0;
    for (let i = 0; i < this.n; i++) {
      const s = this.st[i];
      if (s !== ST_UP && s !== ST_DRAG) continue;
      const y0 = this.wy[i] + 2, y1 = this.by[i] - SCFG.envelope * 0.8;
      if (y1 - y0 < 3) continue;
      let px = 0, py = 0, pz = 0;
      for (let j = 0; j < PTS; j++) {
        const f = j / (PTS - 1);
        const sag = (y1 - y0) * 0.045 * Math.sin(Math.PI * f);
        squashPoint(cam, this.wx[i] + (this.bx[i] - this.wx[i]) * f + this.wdx * sag, y0 + (y1 - y0) * f, this.wz[i] + (this.bz[i] - this.wz[i]) * f + this.wdz * sag, _p);
        if (j > 0) {
          P[v++] = px;
          P[v++] = py;
          P[v++] = pz;
          P[v++] = _p.x;
          P[v++] = _p.y;
          P[v++] = _p.z;
        }
        px = _p.x;
        py = _p.y;
        pz = _p.z;
      }
    }
    v = this.ropes.write(P, v);
    const nv = v / 3;
    this.lines.geometry.setDrawRange(0, nv);
    if (nv) {
      setUpdateRange(this.aPos, v);
      this.aPos.needsUpdate = true;
    }
  }

  dispose(): void {
    this.clear();
    this.mesh.removeFromParent();
    this.trucks.removeFromParent();
    this.lines.removeFromParent();
    this.mesh.geometry.dispose();
    this.trucks.geometry.dispose();
    this.lines.geometry.dispose();
    (this.lines.material as THREE.Material).dispose();
  }
}
