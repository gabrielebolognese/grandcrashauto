import * as THREE from 'three';
import { G, groups, RAPIER } from '../../core/Physics';
import { CELL, RAMP } from '../../fx/textures';
import type { GameContext } from '../../game/contracts';
import { inFlat } from '../colossus/Machine';
import { emitDustRing, emitPuff, fxKit } from '../heavy/fxkit';
import { rumble } from '../heavy/sfx';
import { MOLE } from './config';
import '../../terrain/api';

const SCAN = groups(G.ALL, G.PARKED | G.PLAYER | G.PROP | G.DEBRIS | G.NPC | G.PLANE);
const MAXB = 32;
const _p = new THREE.Vector3();
const _q = new THREE.Vector3();
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _rot = { x: 0, y: 0, z: 0, w: 1 };
const _pos = { x: 0, y: 0, z: 0 };
const _rt = { x: 0, y: 0, z: 0 };
const _rv = { x: 0, y: 0, z: 0 };
const _quat = new THREE.Quaternion();
const _half = new THREE.Vector3();
const UPV = new THREE.Vector3(0, 1, 0);
const rnd = (a: number, b: number) => a + Math.random() * (b - a);

interface LotLean {
  set: string;
  lot: number;
  lean: number;
  cur: number;
  tick: number;
  stage: number;
  done: boolean;
  /** Tunnel side of the base (LOCAL at the last touch) and the top height. */
  bx: number;
  bz: number;
  by: number;
  top: number;
}

interface Geyser {
  on: boolean;
  ax: number;
  y: number;
  az: number;
  t: number;
  life: number;
  acc: number;
}

/** What the Mole tells the surface every tick (ABSOLUTE x / z, LOCAL y). */
export interface SurfaceIn {
  ax: number;
  az: number;
  yaw: number;
  /** Strength 0..2 and the cover depth (m). */
  S: number;
  depth: number;
  r: number;
  /** The trough point lagging behind (ABSOLUTE), valid = the path reaches back that far. */
  lagAx: number;
  lagAz: number;
  lagYaw: number;
  lagValid: boolean;
}

/**
 * T6-N08 · the moving settlement trough. Every tick (0.25 s) at the point above the nose: the bump (bodies hop), a
 * zig-zag crack line (fx gouge strips + dust), torn ground when shallow (D04 craters), gas leaks / ignitions (D08),
 * water-main geysers (fx particles that lift cars), buildings leaning toward the line (D01 hits at the base, D06
 * glass, D02 collapse past the lean limit), the generic 'shake' hit (props topple), terrain trenches outside the flat
 * zones (W06) and trees (terrain.hitTrees). At the lagged point: bodies slide toward the line (the trough).
 */
export class Surface {
  cracks = 0;
  manholes = 0;
  leaks = 0;
  geysersN = 0;
  toppled = 0;
  hopped = 0;
  trenches = 0;
  /** Surface shake for the camera (0..1, decays in the caller). */
  shake = 0;
  private tickNo = 0;
  private crackAx = NaN;
  private crackAz = NaN;
  private crackY = 0;
  private gasAx = NaN;
  private gasAz = NaN;
  private ignAx = NaN;
  private ignAz = NaN;
  private geyAx = NaN;
  private geyAz = NaN;
  private runAx = NaN;
  private runAz = NaN;
  private tearAx = NaN;
  private tearAz = NaN;
  private rumbleT = 0;
  private shape: RAPIER.Ball | null = null;
  private shapeR = 0;
  private readonly hitBody: number[] = new Array(MAXB).fill(0);
  private readonly hitMass = new Float64Array(MAXB);
  private hitN = 0;
  private readonly lots = new Map<string, Map<number, LotLean>>();
  private readonly touched: LotLean[] = [];
  private readonly geysers: Geyser[] = [];
  private readonly onHit = (col: RAPIER.Collider): boolean => {
    if (this.hitN >= MAXB) return false;
    const body = col.parent();
    if (!body || !body.isDynamic()) return true;
    const h = body.handle;
    for (let i = 0; i < this.hitN; i++) if (this.hitBody[i] === h) return true;
    const n = this.hitN++;
    this.hitBody[n] = h;
    this.hitMass[n] = body.mass();
    return true;
  };
  private ignP = new THREE.Vector3();

  constructor(private ctx: GameContext) {
    for (let i = 0; i < 8; i++) this.geysers.push({ on: false, ax: 0, y: 0, az: 0, t: 0, life: 0, acc: 0 });
  }

  /** New line: forget the spacing state (not the counters). */
  resetLine(): void {
    this.crackAx = this.gasAx = this.ignAx = this.geyAx = this.runAx = this.tearAx = NaN;
  }

  resetCounters(): void {
    this.cracks = this.manholes = this.leaks = this.geysersN = this.toppled = this.hopped = this.trenches = 0;
    this.lots.clear();
  }

  private ground(x: number, z: number): number {
    try {
      const g = this.ctx.world.groundHeightAt(x, z);
      return Number.isFinite(g) ? g : 0;
    } catch {
      return 0;
    }
  }

  /** Collect the dynamic bodies in a ball (LOCAL); returns the count. */
  private collect(x: number, y: number, z: number, r: number): number {
    const ctx = this.ctx;
    this.hitN = 0;
    ctx.physicsBudget?.thawNear(x, y, z, r);
    if (!this.shape || Math.abs(this.shapeR - r) > 0.5) {
      this.shape = new RAPIER.Ball(r);
      this.shapeR = r;
    }
    _pos.x = x;
    _pos.y = y;
    _pos.z = z;
    try {
      ctx.physics.world.intersectionsWithShape(_pos, _rot, this.shape, this.onHit, RAPIER.QueryFilterFlags.EXCLUDE_SENSORS, SCAN);
    } catch {
      this.hitN = 0;
    }
    return this.hitN;
  }

  tick(o: SurfaceIn): void {
    const ctx = this.ctx;
    this.tickNo++;
    const off = ctx.origin.offset;
    const x = o.ax - off.x, z = o.az - off.z;
    const g = this.ground(x, z);
    const S = o.S, r = o.r;
    const fx = Math.sin(o.yaw), fz = Math.cos(o.yaw);
    const rx = -fz, rz = fx; // right of the heading
    this.liftGeysers();
    if (S <= 0.02) {
      this.resetLine();
      return;
    }
    const flat = inFlat(o.ax, o.az);
    // ── the bump: bodies hop over the nose ──
    const n = this.collect(x, g + 1, z, r);
    const w = ctx.physics.world;
    for (let i = 0; i < n; i++) {
      const b = w.getRigidBody(this.hitBody[i]);
      if (!b) continue;
      const t = b.translation(_rt);
      const d = Math.sqrt((t.x - x) ** 2 + (t.z - z) ** 2);
      const k = Math.max(0, 1 - d / r);
      const m = this.hitMass[i];
      const dv = MOLE.hopDv * S * k * rnd(0.7, 1.3);
      if (dv < 0.3) continue;
      b.applyImpulse({ x: rnd(-0.4, 0.4) * dv * m, y: dv * m, z: rnd(-0.4, 0.4) * dv * m }, true);
      b.applyTorqueImpulse({ x: rnd(-1, 1) * m * dv * 0.25, y: rnd(-1, 1) * m * dv * 0.15, z: rnd(-1, 1) * m * dv * 0.25 }, true);
      this.hopped++;
    }
    // ── the trough behind: slide toward the line, sag ──
    if (o.lagValid) {
      const lx = o.lagAx - off.x, lz = o.lagAz - off.z;
      const lg = this.ground(lx, lz);
      const lrx = -Math.cos(o.lagYaw), lrz = Math.sin(o.lagYaw);
      const m2 = this.collect(lx, lg + 1, lz, r * 1.1);
      for (let i = 0; i < m2; i++) {
        const b = w.getRigidBody(this.hitBody[i]);
        if (!b) continue;
        const t = b.translation(_rt);
        const e = (t.x - lx) * lrx + (t.z - lz) * lrz;
        const k = Math.max(0, 1 - Math.abs(e) / (r * 1.1));
        if (k <= 0.02) continue;
        const m = this.hitMass[i];
        const dv = MOLE.pullDv * S * k;
        const sgn = e > 0 ? -1 : 1;
        b.applyImpulse({ x: lrx * sgn * dv * m, y: -dv * 0.35 * m, z: lrz * sgn * dv * m }, true);
      }
    }
    // ── cracks: a zig-zag strip along the path ──
    if (S > MOLE.crackMin) {
      if (!Number.isFinite(this.crackAx)) {
        this.crackAx = o.ax;
        this.crackAz = o.az;
        this.crackY = g;
      }
      const dx = o.ax - this.crackAx, dz = o.az - this.crackAz;
      const dd = Math.sqrt(dx * dx + dz * dz);
      if (dd >= MOLE.crackStep) {
        const jit = (0.6 + S * 1.4) * (Math.random() < 0.5 ? -1 : 1) * rnd(0.3, 1);
        const ex = o.ax + rx * jit, ez = o.az + rz * jit;
        _p.set(this.crackAx - off.x, this.crackY + 0.02, this.crackAz - off.z);
        _q.set(ex - off.x, this.ground(ex - off.x, ez - off.z) + 0.02, ez - off.z);
        const width = 0.35 + S * 0.55;
        ctx.fx.gouge?.(_p, _q, width);
        // a branch now and then
        if (S > 0.5 && Math.random() < 0.55) {
          const side = Math.random() < 0.5 ? -1 : 1;
          const L = rnd(2, 3 + r * 0.5);
          _w.set(_q.x + (rx * side * 0.8 - fx * 0.3) * L, _q.y, _q.z + (rz * side * 0.8 - fz * 0.3) * L);
          _w.y = this.ground(_w.x, _w.z) + 0.02;
          ctx.fx.gouge?.(_q, _w, width * 0.55);
        }
        // dust spurting out of the crack
        _v.set(0, 1, 0);
        for (let k = 0; k < 3; k++) {
          _w.lerpVectors(_p, _q, Math.random());
          emitPuff(ctx, _w, _v, 1.5 + S * 2, 0.7, 0.9 + S, 2.6);
        }
        if (S > 0.7) emitDustRing(ctx, _q, 2 + S * 2, 5, 3 + S * 2, 0.7, 1.2);
        if (S > 0.6 && Math.random() < 0.3) ctx.craters?.mark(_q, 1.2 + S, 'dirt', 240);
        this.crackAx = ex;
        this.crackAz = ez;
        this.crackY = _q.y - 0.02;
        this.cracks++;
        ctx.events.emit('mole.crack', { position: _q, strength: S });
      }
    } else this.crackAx = NaN;
    // ── torn open: shallow = the ground splits into a line of small craters ──
    if (o.depth < MOLE.tearDepth) {
      const dx = o.ax - this.tearAx, dz = o.az - this.tearAz;
      if (!Number.isFinite(this.tearAx) || dx * dx + dz * dz > 36) {
        this.tearAx = o.ax;
        this.tearAz = o.az;
        ctx.craters?.add({ position: _p.set(x, g, z), radius: rnd(2.6, 3.6), kind: 'crater', rim: 0.6, cut: false, source: 'mole' });
        ctx.damage?.debris.burst(_p.set(x, g + 0.5, z), { count: 6, size: 0.5, look: flat ? 'concrete' : 'dirt', speed: 6 });
      }
    } else this.tearAx = NaN;
    // ── the generic quake hit: props topple, glass rattles, small things break ──
    if (S > 0.3) {
      ctx.damage?.apply({ position: _p.set(x, g + 0.5, z), radius: r, impulse: S * 5, kind: 'shake', source: 'mole', noDedupe: true });
    }
    // ── gas mains ──
    const gas = ctx.features.gasmains;
    if (gas && S > MOLE.gasLeak) {
      const dg = Number.isFinite(this.gasAx) ? (o.ax - this.gasAx) ** 2 + (o.az - this.gasAz) ** 2 : Infinity;
      if (dg >= MOLE.gasSpacing * MOLE.gasSpacing) {
        this.gasAx = o.ax;
        this.gasAz = o.az;
        _p.set(x, g, z);
        const node = gas.nearestNode(_p, r, this.ignP, 'any');
        if (node >= 0) {
          const di = Number.isFinite(this.ignAx) ? (o.ax - this.ignAx) ** 2 + (o.az - this.ignAz) ** 2 : Infinity;
          if (S > MOLE.gasIgnite && di >= MOLE.igniteSpacing * MOLE.igniteSpacing) {
            this.ignAx = o.ax;
            this.ignAz = o.az;
            if (gas.ignite(this.ignP, 12) >= 0) this.manholes++;
          } else if (gas.leak(this.ignP, S > 0.5 ? 'big' : 'small') >= 0) this.leaks++;
        }
      }
    }
    // ── water mains: a geyser beside the line ──
    if (S > 0.45 && flat) {
      const dg = Number.isFinite(this.geyAx) ? (o.ax - this.geyAx) ** 2 + (o.az - this.geyAz) ** 2 : Infinity;
      if (dg >= MOLE.geyserSpacing * MOLE.geyserSpacing) {
        this.geyAx = o.ax;
        this.geyAz = o.az;
        if (Math.random() < 0.6) {
          const side = (Math.random() < 0.5 ? -1 : 1) * rnd(0.3, 0.7) * r;
          this.geyser(o.ax + rx * side, o.az + rz * side);
        }
      }
    }
    // ── buildings lean toward the line, the closest fall ──
    this.buildings(x, g, z, S, r);
    // ── terrain: a settlement trench outside the flat zones, trees ──
    this.terrain(o, flat, S, r, x, g, z);
    // ── feel ──
    this.shake = Math.min(1, Math.max(this.shake, S * 0.6));
    this.rumbleT -= MOLE.surfaceTick;
    if (S > 0.3 && this.rumbleT <= 0) {
      this.rumbleT = 1.2;
      rumble(ctx, _p.set(x, g, z), Math.min(1, S));
    }
  }

  private buildings(x: number, g: number, z: number, S: number, r: number): void {
    const ctx = this.ctx;
    const cd = ctx.cityDamage;
    if (!cd) return;
    const R = r + 20;
    const tick = this.tickNo;
    this.touched.length = 0;
    _p.set(x, g, z);
    cd.forEachSection(_p, R, (set, lotId, s) => {
      let m = this.lots.get(set);
      if (!m) this.lots.set(set, (m = new Map()));
      let L = m.get(lotId);
      if (!L) m.set(lotId, (L = { set, lot: lotId, lean: 0, cur: 0, tick: -1, stage: 0, done: false, bx: 0, bz: 0, by: 0, top: 0 }));
      if (L.done) return;
      const d = Math.sqrt((s.cx - x) ** 2 + (s.cz - z) ** 2);
      const c = MOLE.leanGain * S * Math.max(0, 1 - d / R);
      if (L.tick !== tick) {
        L.tick = tick;
        L.cur = c;
        L.top = s.y + s.h;
        L.by = s.y;
        // the base corner facing the tunnel line
        const k = Math.min(1, (Math.min(s.w, s.d) * 0.5) / Math.max(1, d));
        L.bx = s.cx + (x - s.cx) * k;
        L.bz = s.cz + (z - s.cz) * k;
        this.touched.push(L);
      } else {
        if (c > L.cur) L.cur = c;
        if (s.y + s.h > L.top) L.top = s.y + s.h;
        if (s.y < L.by) L.by = s.y;
      }
    });
    const lim = MOLE.leanLimit;
    for (const L of this.touched) {
      if (L.cur <= 0.01) continue;
      L.lean += L.cur;
      const stage = L.lean > lim ? 3 : L.lean > lim * 0.66 ? 2 : L.lean > lim * 0.33 ? 1 : 0;
      if (stage <= L.stage) continue;
      L.stage = stage;
      _q.set(L.bx, L.by + 1, L.bz);
      if (stage < 3) {
        // the frame twists: a crack at the base on the tunnel side, the windows go
        ctx.damage?.apply({ position: _q, radius: 4 + stage * 2, impulse: 10 + stage * 8, kind: 'impact', source: 'mole' });
        if (stage === 2) ctx.glass?.shatterSphere(_w.set(L.bx, L.by + (L.top - L.by) * 0.4, L.bz), 14);
        continue;
      }
      // past the lean limit: the base fails on the tunnel side, the building comes down toward the line
      L.done = true;
      this.toppled++;
      ctx.damage?.apply({ position: _q, radius: 7, impulse: 40, kind: 'impact', source: 'mole' });
      try {
        cd.collapse(L.set, L.lot, 0);
      } catch {
        /* d02 */
      }
      const h = L.top - L.by;
      if (h > 40) ctx.events.emit('bigMoment', { position: _q.clone(), score: 1.6 + Math.min(1.4, h / 80), kind: 'collapse', radius: Math.max(40, h), subject: null });
    }
  }

  private terrain(o: SurfaceIn, flat: boolean, S: number, r: number, x: number, g: number, z: number): void {
    const ctx = this.ctx;
    const terr = ctx.terrain;
    let onHwy = false;
    try {
      onHwy = !!ctx.world.isOnHighway?.(x, z);
    } catch {
      onHwy = false;
    }
    if (!flat && !onHwy && S > 0.3 && terr?.addModifier && this.trenches < MOLE.modifierBudget) {
      if (!Number.isFinite(this.runAx)) {
        this.runAx = o.ax;
        this.runAz = o.az;
      } else {
        const dx = o.ax - this.runAx, dz = o.az - this.runAz;
        const L = Math.sqrt(dx * dx + dz * dz);
        if (L >= MOLE.trenchRun) {
          try {
            terr.addModifier({ kind: 'trench', ax: this.runAx, az: this.runAz, dirX: dx / L, dirZ: dz / L, len: L, r: Math.max(3, r * 0.45), depth: 0.6 + 1.8 * Math.min(1, S), rim: 0.4, source: 'mole' });
            this.trenches++;
          } catch {
            /* terrain */
          }
          this.runAx = o.ax;
          this.runAz = o.az;
        }
      }
    } else this.runAx = NaN;
    if (!flat && S > 0.5 && ctx.terrain?.hitTrees) {
      _quat.setFromAxisAngle(UPV, o.yaw);
      const h = r * 0.6;
      _half.set(h, 6, h);
      _v.set(Math.sin(o.yaw) * 2, 0, Math.cos(o.yaw) * 2);
      try {
        ctx.terrain.hitTrees(_p.set(x, g + 4, z), _quat, _half, _v);
      } catch {
        /* terrain */
      }
    }
  }

  /** A water-main geyser at an ABSOLUTE point (decor; it lifts what stands on it). */
  geyser(ax: number, az: number): void {
    let gy = this.geysers[0];
    for (const q of this.geysers) {
      if (!q.on) {
        gy = q;
        break;
      }
      if (q.t > gy.t) gy = q;
    }
    const off = this.ctx.origin.offset;
    gy.on = true;
    gy.ax = ax;
    gy.az = az;
    gy.y = this.ground(ax - off.x, az - off.z);
    gy.t = 0;
    gy.life = MOLE.geyserLife;
    gy.acc = 0;
    this.geysersN++;
    _p.set(ax - off.x, gy.y + 0.3, az - off.z);
    emitDustRing(this.ctx, _p, 2, 8, 5, 0.75, 1.4);
    this.ctx.damage?.debris.burst(_p, { count: 4, size: 0.35, look: 'concrete', speed: 9 });
  }

  /** Cars standing on a geyser ride it up. */
  private liftGeysers(): void {
    const off = this.ctx.origin.offset;
    const w = this.ctx.physics.world;
    for (const q of this.geysers) {
      if (!q.on || q.t > q.life - 1) continue;
      const n = this.collect(q.ax - off.x, q.y + 1.5, q.az - off.z, 2.6);
      for (let i = 0; i < n; i++) {
        const b = w.getRigidBody(this.hitBody[i]);
        if (!b) continue;
        const v = b.linvel(_rv);
        const dv = Math.max(0, 9 - v.y);
        if (dv > 0.5) b.applyImpulse({ x: 0, y: dv * this.hitMass[i] * 0.5, z: 0 }, true);
      }
    }
  }

  /** Per frame: the geyser columns (fx kit particles, 0 extra draws). */
  frame(dt: number): void {
    if (dt <= 0) return;
    const k = fxKit(this.ctx);
    const off = this.ctx.origin.offset;
    for (const q of this.geysers) {
      if (!q.on) continue;
      q.t += dt;
      if (q.t >= q.life) {
        q.on = false;
        continue;
      }
      if (!k) continue;
      const fade = Math.min(1, (q.life - q.t) / 2) * Math.min(1, q.t * 3);
      q.acc += dt * 70 * Math.max(0.35, k.q) * fade;
      const x = q.ax - off.x, z = q.az - off.z;
      while (q.acc >= 1) {
        q.acc -= 1;
        const s = k.s.reset();
        s.x = x + rnd(-0.4, 0.4);
        s.y = q.y + 0.4;
        s.z = z + rnd(-0.4, 0.4);
        const up = rnd(15, 23) * (0.6 + 0.4 * fade);
        s.vx = rnd(-1.6, 1.6);
        s.vy = up;
        s.vz = rnd(-1.6, 1.6);
        s.air(0.12, k.wind, k.gravity);
        s.floor = q.y + 0.05;
        s.size0 = rnd(0.35, 0.7);
        s.size1 = rnd(1.0, 2.2);
        s.life = rnd(1.6, 2.6);
        s.rot = rnd(0, 6.28);
        s.spin = rnd(-2, 2);
        s.cell = Math.random() < 0.6 ? CELL.DROP : CELL.SMOKE_A;
        s.ramp = RAMP.WATER;
        s.tint(0.85, 0.93, 1, 0.85);
        k.main.emit(s, k.time);
      }
    }
  }

  clearGeysers(): void {
    for (const q of this.geysers) q.on = false;
  }
}
