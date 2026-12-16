import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import type { DamageHit, DestructibleHandle } from '../damage/types';
import { CFG } from './config';
import { BOAT_BEAM, BOAT_LEN, BOAT_VARIANTS, DECK, type LakeLayout } from './gen';
import { boatGeometry, dockGeometry, mastGeometry, tankGeometry } from './geom';
import { _e3, _m4, _q4, _s3, _v3, type Shared } from './shared';
import { len2 } from '../../core/math';

/**
 * B01 · The marina: floating docks (a main walkway + 4 fingers of 6 sections), 24 moored boats from 3 recipes
 * (bobbing, breakable: they shatter into chips, the mast topples, the hull slides under in 8 s), and the FUEL DOCK, an
 * S07-style chain site: one hit and its 8 tanks pop one by one along the pier for 15 s (the barge last, huge), each
 * blast sinking the nearest moored boats. Everything is one BatchedMesh instance; colliders are static boxes.
 */

const FB = [0.85, 1.1, 1.55] as const;
const HP = [35, 50, 80] as const;
const SINK_S = 8;
const MAST_Z = 0.5;

interface Boat {
  i: number;
  kind: 0 | 1 | 2;
  x: number;
  z: number;
  yaw: number;
  phase: number;
  low: boolean;
  hull: number;
  mast: number;
  bulb: number;
  /** 0 afloat · 1 sinking · 2 sunk */
  state: number;
  t: number;
  rollDir: number;
  mastDir: number;
  handle: DestructibleHandle | null;
  col: RAPIER_T.Collider | null;
  hiddenLow: boolean;
}

interface Dock {
  i: number;
  x: number;
  z: number;
  alongX: boolean;
  len: number;
  wid: number;
  inst: number;
  col: RAPIER_T.Collider | null;
  handle: DestructibleHandle | null;
  /** 0 intact · 1 dropping · 2 broken */
  state: number;
  t: number;
  roll: number;
}

interface Pop {
  t: number;
  tank: number; // 8 = the barge
  done: boolean;
}

export class Marina {
  readonly boats: Boat[] = [];
  readonly docks: Dock[] = [];
  private tankInst: number[] = [];
  private tankBulb: number[] = [];
  private tankCol: (RAPIER_T.Collider | null)[] = [];
  private tankGone: boolean[] = [];
  private fuelHandles: DestructibleHandle[] = [];
  /** idle · burning (chain running) · burnt */
  fuelState: 'idle' | 'burning' | 'burnt' = 'idle';
  private chainT = 0;
  private pops: Pop[] = [];
  readonly stats = { sunk: 0, blasts: 0, docksBroken: 0 };
  private fxT = 0;

  constructor(private S: Shared) {}

  private get L(): LakeLayout {
    return this.S.L;
  }

  /** Phase 1: geometries for the shared batch. */
  contribute(): void {
    const S = this.S;
    for (let k = 0; k < 3; k++) for (let v = 0; v < BOAT_VARIANTS; v++) S.addGeometry(`boat${k}_${v}`, boatGeometry(k as 0 | 1 | 2, v));
    S.addGeometry('mast', mastGeometry());
    const main = this.L.docks.find((d) => d.alongX);
    S.addGeometry('dockFinger', dockGeometry(15, 3));
    S.addGeometry('dockMain', dockGeometry(main ? main.len : 30, 4));
    S.addGeometry('tank', tankGeometry());
  }

  /** Phase 2: instances, colliders, D01 registrations. */
  place(): void {
    const S = this.S;
    const L = this.L;
    // docks
    for (const d of L.docks) {
      const x = d.ax - S.ax;
      const z = d.az - S.az;
      const yaw = d.alongX ? Math.PI / 2 : 0;
      _q4.setFromAxisAngle(_v3.set(0, 1, 0), yaw);
      _m4.compose(_v3.set(x, DECK.dock, z), _q4, _s3.set(1, 1, 1));
      const inst = S.instance(d.alongX ? 'dockMain' : 'dockFinger', _m4);
      const dock: Dock = { i: d.i, x, z, alongX: d.alongX, len: d.len, wid: d.wid, inst, col: null, handle: null, state: 0, t: 0, roll: 1 };
      this.docks.push(dock);
      this.dockBody(dock);
    }
    // boats
    for (const b of L.boats) {
      const x = b.ax - S.ax;
      const z = b.az - S.az;
      const hull = S.instance(`boat${b.kind}_${b.variant}`, _m4.identity());
      const mast = b.kind === 1 ? S.instance('mast', _m4) : -1;
      const by = b.kind === 1 ? FB[1] + 14.1 : b.kind === 2 ? FB[2] + 5.7 : FB[0] + 0.9;
      const bulb = S.bulb(x, by, z, b.kind === 0 ? 0.1 : 0.16, 'white');
      const boat: Boat = { i: b.i, kind: b.kind, x, z, yaw: b.yaw, phase: b.phase, low: b.low, hull, mast, bulb, state: 0, t: 0, rollDir: 1, mastDir: 1, handle: null, col: null, hiddenLow: false };
      this.boats.push(boat);
      this.boatBody(boat);
      this.rest(boat);
    }
    // fuel tanks + the barge's big tank
    for (const t of L.fuel.tanks) {
      _m4.makeTranslation(t.ax - S.ax, DECK.fuel, t.az - S.az);
      this.tankInst.push(S.instance('tank', _m4));
      this.tankGone.push(false);
    }
    _m4.makeScale(1.5, 1.2, 1.5).setPosition(L.fuel.barge.ax - S.ax, 0.9, L.fuel.barge.az - S.az);
    this.tankInst.push(S.instance('tank', _m4));
    this.tankGone.push(false);
    for (let k = 0; k < 8; k++) {
      const t = L.fuel.tanks[k];
      this.tankBulb.push(S.bulb(t.ax - S.ax, DECK.fuel + 4.95, t.az - S.az, 0.12, 'red'));
    }
    this.fuelBodies();
    this.applyQuality();
  }

  /** At-rest matrices (the bob only runs near the camera). */
  private rest(b: Boat): void {
    const batch = this.S.batch;
    if (!batch) return;
    _q4.setFromAxisAngle(_v3.set(0, 1, 0), b.yaw);
    _m4.compose(_v3.set(b.x, 0, b.z), _q4, _s3.set(1, 1, 1));
    batch.setMatrixAt(b.hull, _m4);
    if (b.mast >= 0) {
      _m4b.makeTranslation(0, FB[b.kind], MAST_Z).premultiply(_m4);
      batch.setMatrixAt(b.mast, _m4b);
    }
  }

  // ───────────────────────────── physics + damage registration ─────────────────────────────
  private dockBody(d: Dock): void {
    const S = this.S;
    d.col = S.staticBox({ cx: d.x, cy: DECK.dock - 0.35, cz: d.z, hx: d.alongX ? d.len / 2 : d.wid / 2, hy: 0.35, hz: d.alongX ? d.wid / 2 : d.len / 2, material: 'wood', kind: 'road' });
    if (d.handle) {
      d.handle.bindCollider(d.col.handle);
      return;
    }
    const dmg = S.ctx.damage;
    if (!dmg) return;
    d.handle = dmg.register({
      kind: 'structure',
      material: 'wood',
      center: _v3.set(S.rx + d.x, DECK.dock, S.rz + d.z),
      half: new THREE.Vector3(d.alongX ? d.len / 2 : d.wid / 2, 0.8, d.alongX ? d.wid / 2 : d.len / 2),
      hp: 60,
      noTarget: true,
      colliders: d.col ? [d.col.handle] : undefined,
      onHit: () => {},
      onDestroyed: (_h, hit) => this.breakDock(d, hit),
      onRestore: () => this.restoreDock(d),
    });
  }

  private boatBody(b: Boat): void {
    const S = this.S;
    const k = b.kind;
    const len = BOAT_LEN[k];
    const beam = BOAT_BEAM[k];
    b.col = S.staticBox({ cx: b.x, cy: FB[k] / 2 - 0.1, cz: b.z, hx: beam * 0.45, hy: FB[k] / 2 + 0.3, hz: len * 0.42, ry: b.yaw, material: k === 2 ? 'metal' : 'wood', kind: 'building' }, 'misc');
    if (b.handle) {
      b.handle.bindCollider(b.col.handle);
      return;
    }
    const dmg = S.ctx.damage;
    if (!dmg) return;
    b.handle = dmg.register({
      kind: 'ship',
      material: k === 2 ? 'metal' : 'wood',
      center: _v3.set(S.rx + b.x, FB[k] * 0.5, S.rz + b.z),
      half: new THREE.Vector3(beam / 2, FB[k] + (k === 1 ? 2 : 1), len / 2),
      yaw: b.yaw,
      hp: HP[k],
      height: k === 1 ? 15 : 4,
      colliders: b.col ? [b.col.handle] : undefined,
      onHit: (_h, hit) => {
        if (hit.amount > 6) S.ctx.fx.sparks(hit.point, _v3.set(0, 1, 0), 0.4);
      },
      onDestroyed: (_h, hit) => this.sink(b, hit, 'hit'),
      onRestore: () => this.restoreBoat(b),
    });
  }

  private fuelBodies(): void {
    const S = this.S;
    const F = this.L.fuel;
    const t0 = F.tanks[0];
    const t7 = F.tanks[7];
    for (const t of F.tanks) this.tankCol.push(S.staticBox({ cx: t.ax - S.ax, cy: DECK.fuel + 2.3, cz: t.az - S.az, hx: 1.5, hy: 2.3, hz: 1.5, material: 'metal', kind: 'building' }, 'misc'));
    const dmg = S.ctx.damage;
    if (!dmg || this.fuelHandles.length) return;
    const midZ = (t0.az + t7.az) / 2;
    const start = (_h: DestructibleHandle, hit: DamageHit) => this.ignite(hit.point);
    this.fuelHandles.push(
      dmg.register({
        kind: 'structure',
        material: 'metal',
        center: _v3.set(S.rx + t0.ax - S.ax, DECK.fuel + 2.4, S.rz + midZ - S.az),
        half: new THREE.Vector3(2.4, 2.8, (t7.az - t0.az) / 2 + 2),
        hp: Infinity,
        height: 5,
        onHit: start,
      }),
      dmg.register({
        kind: 'structure',
        material: 'metal',
        center: _v3.set(S.rx + F.barge.ax - S.ax, 2.5, S.rz + F.barge.az - S.az),
        half: new THREE.Vector3(3.6, 3.5, 6.5),
        hp: Infinity,
        height: 7,
        onHit: start,
      }),
    );
  }

  // ───────────────────────────── boats ─────────────────────────────
  /** Shatter + sink a boat (`why`: hit / fuel / command). */
  sink(b: Boat, hit: DamageHit | null, why: string): boolean {
    if (b.state !== 0) return false;
    const S = this.S;
    const ctx = S.ctx;
    b.state = 1;
    b.t = 0;
    b.rollDir = (b.i * 7919) % 2 ? 1 : -1;
    // the mast falls away from the hit (else to a seeded side)
    b.mastDir = hit ? Math.sign((S.rx + b.x - hit.point.x) * Math.cos(b.yaw) - (S.rz + b.z - hit.point.z) * Math.sin(b.yaw)) || 1 : b.rollDir;
    S.removeCollider(b.col);
    b.col = null;
    if (b.handle && !b.handle.dead) b.handle.kill();
    this.stats.sunk++;
    const p = _v3.set(S.rx + b.x, FB[b.kind] * 0.7, S.rz + b.z);
    const dmg = ctx.damage;
    const size = BOAT_LEN[b.kind];
    dmg?.debris.burst(p, { count: 6 + b.kind * 5, size: 0.35 + b.kind * 0.15, look: 'paint', color: 0xf6f4ef, speed: 7 + b.kind * 2 });
    dmg?.debris.burst(p, { count: 4 + b.kind * 2, size: 0.3, look: 'wood', speed: 6 });
    ctx.fx.splash?.({ position: p.clone().setY(0.2), velocity: new THREE.Vector3(0, -4, 0), size: 1.2 + size * 0.12 });
    if (why !== 'quiet' && (b.kind === 2 || why === 'fuel')) ctx.fx.fuelFire?.({ position: p.clone().setY(0.1), size: 2 + b.kind, duration: 14, onWater: true });
    ctx.fx.smoke(p, 0.6 + b.kind * 0.3);
    return true;
  }

  restoreBoat(b: Boat): void {
    if (b.state === 0) return;
    b.state = 0;
    b.t = 0;
    if (!b.hiddenLow) {
      this.S.show(b.hull);
      if (b.mast >= 0) this.S.show(b.mast);
    }
    if (!b.col) this.boatBody(b);
    if (b.handle?.dead) b.handle.restore();
    this.rest(b);
  }

  /** The `n` afloat boats nearest to a LOCAL point within `r` m sink (fuel-dock blasts). */
  sinkNearest(p: THREE.Vector3, n: number, r: number, why: string): number {
    const S = this.S;
    let sunk = 0;
    for (let k = 0; k < n; k++) {
      let best: Boat | null = null;
      let bd = r * r;
      for (const b of this.boats) {
        if (b.state !== 0 || b.hiddenLow) continue;
        const dx = S.rx + b.x - p.x;
        const dz = S.rz + b.z - p.z;
        const d = dx * dx + dz * dz;
        if (d < bd) {
          bd = d;
          best = b;
        }
      }
      if (!best) break;
      if (this.sink(best, null, why)) sunk++;
    }
    return sunk;
  }

  // ───────────────────────────── docks ─────────────────────────────
  private breakDock(d: Dock, hit: DamageHit | null): void {
    if (d.state !== 0) return;
    const S = this.S;
    d.state = 1;
    d.t = 0;
    d.roll = hit ? Math.sign((S.rx + d.x - hit.point.x) + (S.rz + d.z - hit.point.z)) || 1 : 1;
    S.removeCollider(d.col);
    d.col = null;
    this.stats.docksBroken++;
    const p = _v3.set(S.rx + d.x, DECK.dock, S.rz + d.z);
    S.ctx.damage?.debris.burst(p, { count: 10, size: 0.45, look: 'wood', speed: 8 });
    S.ctx.fx.splash?.({ position: p.clone().setY(0.1), velocity: new THREE.Vector3(0, -3, 0), size: 1.4 });
  }

  restoreDock(d: Dock): void {
    if (d.state === 0) return;
    d.state = 0;
    d.t = 0;
    const S = this.S;
    _q4.setFromAxisAngle(_v3.set(0, 1, 0), d.alongX ? Math.PI / 2 : 0);
    _m4.compose(_v3.set(d.x, DECK.dock, d.z), _q4, _s3.set(1, 1, 1));
    S.batch?.setMatrixAt(d.inst, _m4);
    if (!d.col) this.dockBody(d);
    if (d.handle?.dead) d.handle.restore();
  }

  // ───────────────────────────── the fuel dock chain ─────────────────────────────
  /** Start the chain (LOCAL point of the first hit): the nearest tank goes first, then outward, 15 s in all. */
  ignite(at: THREE.Vector3 | null): boolean {
    if (this.fuelState !== 'idle') return false;
    const S = this.S;
    const F = this.L.fuel;
    this.fuelState = 'burning';
    this.chainT = 0;
    const px = at ? at.x - S.rx : F.tanks[0].ax - S.ax;
    const pz = at ? at.z - S.rz : F.tanks[0].az - S.az;
    const order = F.tanks.map((t, k) => ({ k, d: len2(t.ax - S.ax - px, t.az - S.az - pz) })).sort((a, b) => a.d - b.d);
    const span = Math.max(4, CFG.fuelChainS - 1.2);
    this.pops = order.map((o, j) => ({ t: 0.35 + (span * j) / 8 + ((o.k * 0.37) % 0.5) - 0.25, tank: o.k, done: false }));
    this.pops.push({ t: CFG.fuelChainS, tank: 8, done: false });
    S.ctx.events.emit('toast', { text: '⛽ The fuel dock is going up!', ms: 2200 });
    return true;
  }

  private pop(k: number): void {
    const S = this.S;
    const ctx = S.ctx;
    const F = this.L.fuel;
    const barge = k === 8;
    const tx = barge ? F.barge.ax : F.tanks[k].ax;
    const tz = barge ? F.barge.az : F.tanks[k].az;
    const y = barge ? 3.2 : DECK.fuel + 2.4;
    const p = new THREE.Vector3(S.rx + tx - S.ax, y, S.rz + tz - S.az);
    this.tankGone[k] = true;
    S.hide(this.tankInst[k]);
    if (!barge) {
      S.setBulb(this.tankBulb[k], tx - S.ax, -50, tz - S.az, 0);
      S.removeCollider(this.tankCol[k]);
      this.tankCol[k] = null;
    }
    this.stats.blasts++;
    const radius = barge ? 34 : 20;
    const blast = ctx.fx.blast;
    if (blast) blast.call(ctx.fx, { position: p, tier: barge ? 'huge' : 'medium', radius, impulse: barge ? 30 : 20, source: 'lakecity.fuel', fires: true });
    else {
      ctx.damage?.apply({ position: p, radius, impulse: barge ? 30 : 20, kind: 'explosion', source: 'lakecity.fuel', legacyEvent: true });
      ctx.fx.explosion(p, barge ? 2.4 : 1.4);
    }
    // burning fuel spreads on the water beside the pier
    const side = (k % 2 ? 1 : -1) * (5 + (k % 3) * 2);
    ctx.fx.fuelFire?.({ position: new THREE.Vector3(p.x + side, 0.1, p.z + ((k * 5) % 7) - 3), size: barge ? 9 : 4.5, duration: 26, onWater: true });
    // each blast takes the nearest moored boats with it
    this.sinkNearest(p, barge ? 3 : 1 + (k % 2), barge ? 70 : 52, 'fuel');
    // and the closest dock section
    let best: Dock | null = null;
    let bd = (barge ? 30 : 24) ** 2;
    for (const d of this.docks) {
      if (d.state !== 0) continue;
      const dd = (S.rx + d.x - p.x) ** 2 + (S.rz + d.z - p.z) ** 2;
      if (dd < bd) {
        bd = dd;
        best = d;
      }
    }
    if (best) {
      if (best.handle && !best.handle.dead) best.handle.kill();
      else this.breakDock(best, null);
    }
  }

  restoreFuel(): void {
    this.fuelState = 'idle';
    this.pops.length = 0;
    const F = this.L.fuel;
    for (let k = 0; k < this.tankInst.length; k++) {
      this.tankGone[k] = false;
      this.S.show(this.tankInst[k]);
      if (k >= 8) continue;
      const t = F.tanks[k];
      this.S.setBulb(this.tankBulb[k], t.ax - this.S.ax, DECK.fuel + 4.95, t.az - this.S.az, 0.12);
      if (!this.tankCol[k]) this.tankCol[k] = this.S.staticBox({ cx: t.ax - this.S.ax, cy: DECK.fuel + 2.3, cz: t.az - this.S.az, hx: 1.5, hy: 2.3, hz: 1.5, material: 'metal', kind: 'building' }, 'misc');
    }
  }

  restoreAll(): void {
    for (const b of this.boats) this.restoreBoat(b);
    for (const d of this.docks) this.restoreDock(d);
    this.restoreFuel();
  }

  // ───────────────────────────── per frame ─────────────────────────────
  /** Low quality: 12 boats, no mast lights. */
  private lowQ = false;

  applyQuality(): void {
    const low = this.S.ctx.quality.level === 'low';
    this.lowQ = low;
    for (const b of this.boats) {
      const hide = low && !b.low;
      b.hiddenLow = hide;
      if (b.state !== 0) continue;
      if (hide) {
        this.S.hide(b.hull);
        if (b.mast >= 0) this.S.hide(b.mast);
      } else {
        this.S.show(b.hull);
        if (b.mast >= 0) this.S.show(b.mast);
      }
    }
  }

  update(dt: number, time: number, near: boolean): void {
    const S = this.S;
    const batch = S.batch;
    if (!batch) return;
    // the fuel chain runs in game time (slow-mo stretches it)
    if (this.fuelState === 'burning') {
      this.chainT += dt;
      let left = 0;
      for (const p of this.pops) {
        if (p.done) continue;
        if (p.t <= this.chainT) {
          p.done = true;
          this.pop(p.tank);
        } else left++;
      }
      if (!left) this.fuelState = 'burnt';
    }
    this.fxT -= dt;
    const fxNow = this.fxT <= 0;
    if (fxNow) this.fxT = 0.45;
    const wave = CFG.bobAmp * (0.7 + 0.6 * Math.min(1, (S.ctx.env.weather?.windSpeed ?? 3) / 12));
    for (const b of this.boats) {
      if (b.state === 2 || b.hiddenLow) continue;
      const fb = FB[b.kind];
      const k = 1 / (1 + b.kind * 0.6); // big boats bob less
      let y = Math.sin(time * 1.1 + b.phase) * wave * k;
      let roll = Math.sin(time * 0.83 + b.phase * 1.7) * 0.035 * k;
      let pitch = Math.sin(time * 0.97 + b.phase * 0.6) * 0.018 * k;
      let mastA = 0;
      if (b.state === 1) {
        b.t += dt;
        const u = Math.min(1, b.t / SINK_S);
        y -= u * u * (fb + (b.kind === 1 ? 3 : 2.5));
        roll += b.rollDir * u * 0.5;
        pitch += -u * 0.22;
        mastA = Math.min(1, b.t / 1.6);
        mastA = mastA * mastA * 1.45 * b.mastDir;
        if (fxNow && u < 0.95) S.ctx.fx.bubbles?.(_v3.set(S.rx + b.x, 0.1, S.rz + b.z), 0.8 + b.kind * 0.5);
        if (u >= 1) {
          b.state = 2;
          S.hide(b.hull);
          if (b.mast >= 0) S.hide(b.mast);
          S.setBulb(b.bulb, b.x, -50, b.z, 0);
          continue;
        }
      }
      if (!near && b.state === 0) continue; // far: freeze the bob (no matrix uploads)
      _e3.set(pitch, b.yaw, roll, 'YXZ');
      _q4.setFromEuler(_e3);
      _m4.compose(_v3.set(b.x, y, b.z), _q4, _s3.set(1, 1, 1));
      batch.setMatrixAt(b.hull, _m4);
      if (b.mast >= 0) {
        // mast foot on the deck; topples sideways about the foot when the boat breaks
        _m4b.makeTranslation(0, fb, MAST_Z);
        if (mastA !== 0) _m4b.multiply(_m4c.makeRotationZ(-mastA));
        _m4b.premultiply(_m4);
        batch.setMatrixAt(b.mast, _m4b);
      }
      // the masthead / anchor light
      const ly = b.kind === 1 ? fb + 14.1 : b.kind === 2 ? fb + 5.7 : fb + 0.9;
      const lz = b.kind === 1 ? MAST_Z : b.kind === 2 ? -2.2 : -BOAT_LEN[0] / 2 + 0.4;
      _v3.set(0, ly, lz);
      if (b.kind === 1 && mastA !== 0) _v3.set(Math.sin(mastA) * 14.1, fb + Math.cos(mastA) * 14.1, MAST_Z);
      _v3.applyMatrix4(_m4);
      S.setBulb(b.bulb, _v3.x, _v3.y, _v3.z, b.state === 1 || this.lowQ ? 0 : b.kind === 0 ? 0.1 : 0.16);
    }
    for (const d of this.docks) {
      if (d.state !== 1) continue;
      d.t += dt;
      const u = Math.min(1, d.t / 2.4);
      const e = u * u * (3 - 2 * u);
      _e3.set(e * 0.09 * d.roll, d.alongX ? Math.PI / 2 : 0, e * 0.38 * d.roll, 'YXZ');
      _q4.setFromEuler(_e3);
      _m4.compose(_v3.set(d.x, DECK.dock - e * (DECK.dock + 0.75), d.z), _q4, _s3.set(1, 1, 1));
      batch.setMatrixAt(d.inst, _m4);
      if (u >= 1) d.state = 2;
    }
  }

  dispose(): void {
    for (const b of this.boats) b.handle?.unregister();
    for (const d of this.docks) d.handle?.unregister();
    for (const h of this.fuelHandles) h.unregister();
    this.fuelHandles.length = 0;
  }

  get afloat(): number {
    let n = 0;
    for (const b of this.boats) if (b.state === 0 && !b.hiddenLow) n++;
    return n;
  }
}

const _m4b = new THREE.Matrix4();
const _m4c = new THREE.Matrix4();
