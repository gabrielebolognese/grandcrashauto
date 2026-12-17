import * as THREE from 'three';
import { libMaterial, sharedBasic } from '../../core/materials';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import type { ShipsSystem } from '../ships/Ships';
import { SHIP_SPECS } from '../ships/config';
import { newWaterInfo } from '../../terrain/gen/water';
import { AB } from './config';
import type { KeelBreaks } from './KeelBreak';
import type { AbyssSound } from './sound';
import type { Underwater } from './Underwater';

/**
 * T7-N04 · everything that runs under the water in ONE pool (Float32Array, stride 16, LOCAL coordinates, shifted in one
 * originShift loop): torpedoes (straight-running, homing after 600 m in a 40° cone on the loudest contact: ships >
 * subs > decoys; run depth = target draft + 4 m), wire-guided torpedoes (ALT steers them toward the camera's aim),
 * depth charges (sink 4 m/s, go off at their set depth / near a sub / on the bottom), the Leviathan decoys (drift,
 * sing, pull enemy torpedoes and hunters) and mines. Drawn as ONE InstancedMesh (instance colours) + ONE additive
 * InstancedMesh of white wake segments on the surface (shallow runners). Torpedoes reaching a hull's keel hand over
 * to KeelBreaks.
 */

export const K_TORP = 0;
export const K_WIRE = 1;
export const K_CHARGE = 2;
export const K_DECOY = 3;
export const K_MINE = 4;
const STRIDE = 16;
// 0 x · 1 y · 2 z · 3 dx · 4 dy · 5 dz · 6 speed · 7 run (m) · 8 life (s) · 9 kind · 10 team (0 player, 1 enemy)
// 11 run depth (m below the surface, NaN = none) · 12 alive · 13 wake timer · 14 set depth (charges) · 15 song timer
const WAKE_N = 8; // wake points per slot
const WS = 4; // wake stride: x, z, time (−99 = none), water level
const DEG = Math.PI / 180;
const WI = newWaterInfo();
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _d = new THREE.Vector3();
const _c = new THREE.Color();
const _z = new THREE.Vector3(0, 0, 1);
const ZERO = new THREE.Matrix4().makeScale(0, 0, 0);
const COLORS = [0x3d4a3f, 0x4a4d3a, 0x2a2420, 0x8da3ad, 0x16181b];
const SIZE: [number, number][] = [
  [0.27, 3.5],
  [0.27, 3.5],
  [0.45, 0.6],
  [0.6, 2.2],
  [0.75, 0.75],
];

/** A submarine target (the player's boat, AI hunters): torpedoes home on it, charges feel it. */
export interface SubTarget {
  readonly pos: THREE.Vector3;
  readonly team: 0 | 1;
  readonly alive: boolean;
  /** 0..1 how loud (speed, cavitation, ping) */
  readonly noise: number;
  hit(energy: number, at: THREE.Vector3, kind: 'torpedo' | 'charge'): void;
}

export class Torpedoes {
  readonly N: number;
  readonly D: Float32Array;
  /** homing target per slot: ship id, 'sub:<i>' (index in subs) , 'decoy:<i>' (pool slot) or '' */
  readonly tgt: string[];
  private wake: Float32Array;
  private mesh: THREE.InstancedMesh | null = null;
  private wakeMesh: THREE.InstancedMesh | null = null;
  subs: SubTarget[] = [];
  /** the last torpedo fired by the player (pool index, −1 none) */
  lastPlayer = -1;
  /** a wire torpedo is steered toward this yaw (NaN = straight) */
  wireYaw = NaN;
  live = 0;
  /** the sub camera's shake (set by the system) */
  shake: (k: number) => void = () => {};
  private scanT = 0;
  private dirty = true;

  constructor(
    private ctx: GameContext,
    private keel: KeelBreaks,
    private uw: Underwater,
    private sound: AbyssSound,
  ) {
    this.N = AB.pool;
    this.D = new Float32Array(this.N * STRIDE);
    this.tgt = new Array<string>(this.N).fill('');
    this.wake = new Float32Array(this.N * WAKE_N * WS);
  }

  private get ships(): ShipsSystem | null {
    return (this.ctx.ships as unknown as ShipsSystem | undefined) ?? null;
  }

  init(): void {
    const ctx = this.ctx;
    const geo = new THREE.CapsuleGeometry(1, 2, 3, 8);
    geo.rotateX(Math.PI / 2);
    const mat = libMaterial('ic.glossy');
    const m = new THREE.InstancedMesh(geo, mat, this.N);
    m.name = 'abyss.torpedoes';
    m.frustumCulled = false;
    m.userData.noOriginShift = true;
    m.userData.owner = 'abyss';
    for (let i = 0; i < this.N; i++) {
      m.setMatrixAt(i, ZERO);
      m.setColorAt(i, _c.set(0x333333));
    }
    m.visible = false; // T1 hook (HEALTH-1065-b): shown by render() while a torpedo runs
    ctx.engine.scene.add(m);
    this.mesh = m;
    const wg = new THREE.PlaneGeometry(1, 1);
    wg.rotateX(-Math.PI / 2);
    const wm = sharedBasic({ color: 0xffffff, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, fog: false });
    const w = new THREE.InstancedMesh(wg, wm, this.N * WAKE_N);
    w.name = 'abyss.wakes';
    w.frustumCulled = false;
    w.userData.noOriginShift = true;
    w.userData.owner = 'abyss';
    for (let i = 0; i < this.N * WAKE_N; i++) {
      w.setMatrixAt(i, ZERO);
      w.setColorAt(i, _c.set(0));
    }
    w.renderOrder = 2;
    w.visible = false;
    ctx.engine.scene.add(w);
    this.wakeMesh = w;
    warmMaterials(ctx, [
      { material: mat, instanced: 'color', geometry: geo },
      { material: wm, instanced: 'color', geometry: wg },
    ]);
  }

  /** Launch. Returns the pool slot (−1 = full). Positions LOCAL. */
  launch(kind: number, team: 0 | 1, pos: THREE.Vector3, dir: THREE.Vector3, o: { target?: string; depth?: number; speed?: number } = {}): number {
    const D = this.D;
    let i = -1;
    for (let k = 0; k < this.N; k++) {
      if (D[k * STRIDE + 12] === 0) {
        i = k;
        break;
      }
    }
    if (i < 0) return -1;
    const b = i * STRIDE;
    _d.copy(dir);
    if (kind === K_TORP || kind === K_WIRE) _d.y = 0;
    if (_d.lengthSq() < 1e-6) _d.set(0, 0, 1);
    _d.normalize();
    D[b] = pos.x;
    D[b + 1] = pos.y;
    D[b + 2] = pos.z;
    D[b + 3] = _d.x;
    D[b + 4] = _d.y;
    D[b + 5] = _d.z;
    D[b + 6] = o.speed ?? (kind === K_TORP || kind === K_WIRE ? AB.torpSpeed / 3.6 : kind === K_CHARGE ? AB.chargeSink : kind === K_DECOY ? 3 : 0);
    D[b + 7] = 0;
    D[b + 8] = kind === K_DECOY ? AB.decoyS : kind === K_MINE ? 900 : kind === K_CHARGE ? 60 : (AB.torpRange / (AB.torpSpeed / 3.6)) * 1.05;
    D[b + 9] = kind;
    D[b + 10] = team;
    D[b + 11] = o.depth ?? NaN;
    D[b + 12] = 1;
    D[b + 13] = 0;
    D[b + 14] = o.depth ?? AB.chargeDepth;
    D[b + 15] = 0;
    this.tgt[i] = o.target ?? '';
    for (let w = 0; w < WAKE_N; w++) {
      const q = (i * WAKE_N + w) * WS;
      this.wake[q] = pos.x;
      this.wake[q + 1] = pos.z;
      this.wake[q + 2] = -99;
    }
    if (team === 0 && (kind === K_TORP || kind === K_WIRE)) this.lastPlayer = i;
    if (kind === K_DECOY) this.sound.whale(pos);
    this.dirty = true;
    return i;
  }

  /** The player's wire-guided torpedo is running (ALT steers it instead of raising the periscope). */
  wireLive(): boolean {
    const i = this.lastPlayer;
    return this.alive(i) && this.D[i * STRIDE + 9] === K_WIRE;
  }

  alive(i: number): boolean {
    return i >= 0 && i < this.N && this.D[i * STRIDE + 12] === 1;
  }

  /** LOCAL position of slot i into out. */
  posOf(i: number, out: THREE.Vector3): THREE.Vector3 {
    const b = i * STRIDE;
    return out.set(this.D[b], this.D[b + 1], this.D[b + 2]);
  }

  dirOf(i: number, out: THREE.Vector3): THREE.Vector3 {
    const b = i * STRIDE;
    return out.set(this.D[b + 3], this.D[b + 4], this.D[b + 5]);
  }

  kill(i: number): void {
    this.D[i * STRIDE + 12] = 0;
    this.tgt[i] = '';
    if (this.lastPlayer === i) this.lastPlayer = -1;
    this.dirty = true;
  }

  /** Active decoys (slots) for the hunters: the nearest one within reach of a LOCAL point (−1 none). */
  decoyNear(x: number, z: number, reach: number): number {
    const D = this.D;
    let best = -1;
    let bd = reach * reach;
    for (let i = 0; i < this.N; i++) {
      const b = i * STRIDE;
      if (D[b + 12] !== 1 || D[b + 9] !== K_DECOY) continue;
      const dx = D[b] - x, dz = D[b + 2] - z;
      const d = dx * dx + dz * dz;
      if (d < bd) {
        bd = d;
        best = i;
      }
    }
    return best;
  }

  /** Water at a LOCAL point → `wl` (level, NaN = dry) and `wg` (ground). */
  private wl = 0;
  private wg = 0;
  private water(x: number, z: number): this {
    const t = this.ctx.terrain as { waterInfo?: (x: number, z: number, out?: typeof WI) => typeof WI } | undefined;
    const I = t?.waterInfo ? t.waterInfo(x, z, WI) : null;
    this.wl = I && I.kind !== 'none' ? I.level : NaN;
    this.wg = I && Number.isFinite(I.ground) ? I.ground : -1e4;
    return this;
  }

  fixed(dt: number): void {
    const D = this.D;
    this.scanT -= dt;
    const scan = this.scanT <= 0;
    if (scan) this.scanT = 0.25;
    let live = 0;
    for (let i = 0; i < this.N; i++) {
      const b = i * STRIDE;
      if (D[b + 12] !== 1) continue;
      live++;
      const kind = D[b + 9];
      D[b + 8] -= dt;
      if (D[b + 8] <= 0) {
        if (kind === K_CHARGE || kind === K_MINE) this.explode(i, 0.5);
        else this.kill(i);
        continue;
      }
      switch (kind) {
        case K_TORP:
        case K_WIRE:
          this.runTorpedo(i, b, dt, scan);
          break;
        case K_CHARGE:
          this.runCharge(i, b, dt);
          break;
        case K_DECOY:
          this.runDecoy(i, b, dt);
          break;
        case K_MINE:
          if (scan) this.runMine(i, b);
          break;
      }
    }
    this.live = live;
  }

  private runTorpedo(i: number, b: number, dt: number, scan: boolean): void {
    const D = this.D;
    const v = D[b + 6];
    const team = D[b + 10];
    D[b + 7] += v * dt;
    const W = this.water(D[b], D[b + 2]);
    const Wl = W.wl, Wg = W.wg;
    if (Wl !== Wl) {
      // ran onto land: goes off on the beach
      this.explode(i, 0.6);
      return;
    }
    // ── guidance ──
    let tx = NaN, ty = NaN, tz = NaN;
    if (D[b + 7] > AB.torpArm || this.tgt[i]) {
      if (scan && D[b + 7] > AB.torpArm) this.acquire(i, b, team);
      const t = this.tgt[i];
      if (t) {
        if (this.targetPos(t, _p)) {
          tx = _p.x;
          ty = _p.y;
          tz = _p.z;
        } else this.tgt[i] = '';
      }
    }
    let wantYaw = Math.atan2(D[b + 3], D[b + 5]);
    if (D[b + 9] === K_WIRE && team === 0 && this.wireYaw === this.wireYaw && i === this.lastPlayer) wantYaw = this.wireYaw;
    else if (tx === tx) wantYaw = Math.atan2(tx - D[b], tz - D[b + 2]);
    const yaw = Math.atan2(D[b + 3], D[b + 5]);
    let err = wantYaw - yaw;
    err = Math.atan2(Math.sin(err), Math.cos(err));
    const turn = AB.torpTurnDeg * DEG * dt;
    const ny = yaw + Math.max(-turn, Math.min(turn, err));
    // depth: run depth (target draft + 4), or the target sub's depth
    let wantY = D[b + 1];
    const rd = D[b + 11];
    if (ty === ty) wantY = ty;
    else if (rd === rd) wantY = Wl - rd;
    wantY = Math.max(wantY, Wg + 2);
    wantY = Math.min(wantY, Wl - 1.5);
    const vy = Math.max(-4, Math.min(4, (wantY - D[b + 1]) * 0.8));
    D[b + 3] = Math.sin(ny);
    D[b + 5] = Math.cos(ny);
    D[b] += D[b + 3] * v * dt;
    D[b + 1] += vy * dt;
    D[b + 2] += D[b + 5] * v * dt;
    // bubble trail under water, a wake on the surface when shallow
    D[b + 13] -= dt;
    if (D[b + 13] <= 0) {
      D[b + 13] = 0.5;
      this.uw.bubbles(D[b] - D[b + 3] * 3, D[b + 1], D[b + 2] - D[b + 5] * 3, 3, 0.8, 1);
      this.pushWake(i, D[b], D[b + 2], Wl - D[b + 1], Wl);
    }
    // ── arrival ──
    if (D[b + 7] > 40) this.checkHits(i, b, team);
    if (D[b + 7] > AB.torpRange) this.kill(i);
  }

  /** Find the loudest contact in the seeker cone. */
  private acquire(i: number, b: number, team: number): void {
    const D = this.D;
    if (this.tgt[i] && this.targetPos(this.tgt[i], _p)) {
      // keep it while it stays inside the cone
      const dx = _p.x - D[b], dz = _p.z - D[b + 2];
      const c = (dx * D[b + 3] + dz * D[b + 5]) / Math.max(1, Math.sqrt(dx * dx + dz * dz));
      if (c > Math.cos(AB.torpCone * DEG * 1.5)) return;
    }
    const cos = Math.cos(AB.torpCone * DEG);
    let best = '';
    let bs = 0;
    const consider = (key: string, x: number, z: number, loud: number) => {
      const dx = x - D[b], dz = z - D[b + 2];
      const d = Math.sqrt(dx * dx + dz * dz);
      if (d > 3000 || d < 1) return;
      const c = (dx * D[b + 3] + dz * D[b + 5]) / d;
      if (c < cos) return;
      const s = (loud * c) / (1 + d / 800);
      if (s > bs) {
        bs = s;
        best = key;
      }
    };
    const off = this.ctx.origin.offset;
    if (team === 0) {
      const S = this.ships;
      if (S) for (const r of S.recs) if (!r.dead) consider(r.id, r.ax - off.x, r.az - off.z, 3);
    }
    for (let k = 0; k < this.subs.length; k++) {
      const s = this.subs[k];
      if (!s.alive || s.team === team) continue;
      consider(SUB_KEYS[k], s.pos.x, s.pos.z, 1 + s.noise);
    }
    // decoys sing louder than any boat (enemy torpedoes only)
    if (team === 1) {
      for (let k = 0; k < this.N; k++) {
        const q = k * STRIDE;
        if (D[q + 12] === 1 && D[q + 9] === K_DECOY) consider(DECOY_KEYS[k], D[q], D[q + 2], 4);
      }
    }
    if (best) this.tgt[i] = best;
  }

  /** LOCAL position of a target key (ship: its keel point; sub; decoy). false = gone. */
  targetPos(key: string, out: THREE.Vector3): boolean {
    if (key.startsWith('sub:')) {
      const s = this.subs[+key.slice(4)];
      if (!s || !s.alive) return false;
      out.copy(s.pos);
      return true;
    }
    if (key.startsWith('decoy:')) {
      const k = +key.slice(6);
      if (!this.alive(k) || this.D[k * STRIDE + 9] !== K_DECOY) return false;
      this.posOf(k, out);
      return true;
    }
    const r = this.ships?.rec(key);
    if (!r) return false;
    const off = this.ctx.origin.offset;
    const T = SHIP_SPECS[r.type].T;
    out.set(r.ax - off.x, r.level - T - 3, r.az - off.z);
    return true;
  }

  private checkHits(i: number, b: number, team: number): void {
    const D = this.D;
    const x = D[b], y = D[b + 1], z = D[b + 2];
    // ships: the target's hull frame (record pose), else the nearest ship
    if (team === 0 || team === 1) {
      const S = this.ships;
      const off = this.ctx.origin.offset;
      if (S) {
        const near = S.nearest(x + off.x, z + off.z, 400);
        if (near) {
          const r = S.rec(near.id);
          if (r) {
            const sp = SHIP_SPECS[r.type];
            const fx = Math.sin(r.yaw), fz = Math.cos(r.yaw);
            const dx = x - (r.ax - off.x), dz = z - (r.az - off.z);
            const lz = dx * fx + dz * fz;
            const lx = dx * fz - dz * fx;
            const keel = r.level - sp.T;
            if (Math.abs(lz) < sp.L / 2 && Math.abs(lx) < sp.B / 2 + 3 && y > keel - 9 && y < r.level) {
              const u = lz / sp.L + 0.5;
              _p.set(x, Math.min(y, keel - 1), z);
              this.keel.detonate(r.id, _p, u, 1);
              this.kill(i);
              return;
            }
          }
        }
      }
    }
    // subs
    for (let k = 0; k < this.subs.length; k++) {
      const s = this.subs[k];
      if (!s.alive || s.team === team) continue;
      const dx = s.pos.x - x, dy = s.pos.y - y, dz = s.pos.z - z;
      if (dx * dx + dy * dy + dz * dz < 14 * 14) {
        this.explode(i, 1);
        return;
      }
    }
    // decoys catch enemy torpedoes
    if (team === 1) {
      const k = this.decoyNear(x, z, 12);
      if (k >= 0 && Math.abs(this.D[k * STRIDE + 1] - y) < 15) {
        this.explode(i, 0.8);
        this.kill(k);
      }
    }
  }

  private runCharge(i: number, b: number, dt: number): void {
    const D = this.D;
    D[b + 1] -= D[b + 6] * dt;
    D[b + 3] = Math.sin(this.ctx.engine.time * 3 + i) * 0.3;
    this.water(D[b], D[b + 2]);
    const depth = (this.wl === this.wl ? this.wl : D[b + 1]) - D[b + 1];
    let go = depth >= D[b + 14] || D[b + 1] < this.wg + 1;
    for (const s of this.subs) {
      if (!s.alive || s.team === D[b + 10]) continue;
      const dx = s.pos.x - D[b], dy = s.pos.y - D[b + 1], dz = s.pos.z - D[b + 2];
      if (dx * dx + dy * dy + dz * dz < 12 * 12) go = true;
    }
    if (go) this.explode(i, 0.7);
  }

  private runDecoy(i: number, b: number, dt: number): void {
    const D = this.D;
    D[b] += D[b + 3] * D[b + 6] * dt;
    D[b + 2] += D[b + 5] * D[b + 6] * dt;
    D[b + 1] += Math.sin(this.ctx.engine.time * 0.4 + i) * 0.3 * dt;
    D[b + 15] -= dt;
    if (D[b + 15] <= 0) {
      D[b + 15] = 6.5;
      this.sound.whale(this.posOf(i, _p));
    }
    D[b + 13] -= dt;
    if (D[b + 13] <= 0) {
      D[b + 13] = 0.4;
      this.uw.bubbles(D[b], D[b + 1], D[b + 2], 2, 1.5, 1);
    }
  }

  private runMine(i: number, b: number): void {
    const D = this.D;
    const S = this.ships;
    const off = this.ctx.origin.offset;
    const near = S?.nearest(D[b] + off.x, D[b + 2] + off.z, 200);
    if (near && S) {
      const r = S.rec(near.id);
      if (r) {
        const sp = SHIP_SPECS[r.type];
        const dx = D[b] - (r.ax - off.x), dz = D[b + 2] - (r.az - off.z);
        const fx = Math.sin(r.yaw), fz = Math.cos(r.yaw);
        const lz = dx * fx + dz * fz;
        const lx = dx * fz - dz * fx;
        if (Math.abs(lz) < sp.L / 2 + 5 && Math.abs(lx) < sp.B / 2 + 12) {
          _p.set(D[b], Math.min(D[b + 1], r.level - sp.T - 1), D[b + 2]);
          this.keel.detonate(r.id, _p, lz / sp.L + 0.5, 0.8);
          this.kill(i);
          return;
        }
      }
    }
    for (const s of this.subs) {
      if (!s.alive || s.team === D[b + 10]) continue;
      const dx = s.pos.x - D[b], dy = s.pos.y - D[b + 1], dz = s.pos.z - D[b + 2];
      if (dx * dx + dy * dy + dz * dz < 20 * 20) {
        this.explode(i, 0.8);
        return;
      }
    }
  }

  /** An underwater blast at slot i (no keel): subs within reach take damage, a dome on the surface. */
  explode(i: number, big: number): void {
    const D = this.D;
    const b = i * STRIDE;
    const x = D[b], y = D[b + 1], z = D[b + 2];
    const kind = D[b + 9];
    const team = D[b + 10];
    this.kill(i);
    this.water(x, z);
    const lvl = this.wl === this.wl ? this.wl : y;
    const depth = lvl - y;
    _p.set(x, y, z);
    const fx = this.ctx.fx;
    try {
      if (depth < 60) fx.waterImpact?.({ position: _s.set(x, lvl, z), velocity: _d.set(0, Math.max(10, 50 - depth) * big, 0), size: 12 * big, cls: big >= 0.8 ? 'big' : 'splash', source: 'abyss.charge' });
      fx.flash?.(x, y, z, 6 * big, 7, 160);
      if (depth <= 1) fx.blast?.({ position: _p, tier: 'medium', radius: 14 * big, source: 'abyss.charge' });
    } catch {
      /* fx gone */
    }
    this.uw.bubbles(x, y, z, 40, 9 * big, 3);
    this.sound.boom(_p, 0.5 * big);
    // subs in reach
    const reach = kind === K_CHARGE ? AB.chargeReach : 22;
    for (const s of this.subs) {
      if (!s.alive || s.team === team) continue;
      const dx = s.pos.x - x, dy = s.pos.y - y, dz = s.pos.z - z;
      const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (d < reach * 1.8) s.hit(big * Math.max(0, 1 - d / (reach * 1.8)) * (kind === K_CHARGE ? 1 : 2), _p, kind === K_CHARGE ? 'charge' : 'torpedo');
    }
    // shake if the camera is close
    const cd = this.ctx.engine.camera.position.distanceTo(_p);
    if (cd < 300) {
      this.ctx.cameraRig.shake?.(0.5 * big * (1 - cd / 300), 0.8);
      this.shake(0.7 * big * (1 - cd / 300));
    }
  }

  private pushWake(i: number, x: number, z: number, depth: number, level: number): void {
    const W = this.wake;
    const o = i * WAKE_N * WS;
    W.copyWithin(o + WS, o, o + (WAKE_N - 1) * WS);
    W[o] = x;
    W[o + 1] = z;
    W[o + 2] = depth < 25 ? this.ctx.engine.time : -99;
    W[o + 3] = level;
  }

  /** Every frame: instance matrices for the runners and their surface wakes. */
  render(): void {
    const m = this.mesh;
    const w = this.wakeMesh;
    if (!m || !w) return;
    const D = this.D;
    // T1 hook (HEALTH-1065-b): idle pools cost 2 draws in every frame (all-zero matrices, never culled): hide them
    m.visible = this.live > 0;
    w.visible = this.live > 0 || this.dirty;
    if (!this.live && !this.dirty) return;
    this.dirty = false;
    const now = this.ctx.engine.time;
    const env = this.ctx.env as unknown as { waveHeightAt?: (x: number, z: number, l?: number) => number };
    for (let i = 0; i < this.N; i++) {
      const b = i * STRIDE;
      if (D[b + 12] !== 1) {
        m.setMatrixAt(i, ZERO);
        for (let k = 0; k < WAKE_N; k++) {
          const q = (i * WAKE_N + k) * WS;
          if (this.wake[q + 2] > -50 && now - this.wake[q + 2] < 12) continue; // the wake lingers
          w.setMatrixAt(i * WAKE_N + k, ZERO);
        }
        if (!this.wakeLive(i, now)) continue;
      } else {
        const kind = D[b + 9] | 0;
        const sz = SIZE[kind] ?? SIZE[0];
        _d.set(D[b + 3], D[b + 4], D[b + 5]);
        if (_d.lengthSq() < 1e-6) _d.set(0, 0, 1);
        _q.setFromUnitVectors(_z, _d.normalize());
        _m.compose(_p.set(D[b], D[b + 1], D[b + 2]), _q, _s.set(sz[0], sz[0], sz[1] / 2 + sz[0] * 0.5));
        m.setMatrixAt(i, _m);
        m.setColorAt(i, _c.set(COLORS[kind] ?? COLORS[0]));
      }
      // wake segments: from point k to k+1, fading with age
      const o = i * WAKE_N * WS;
      for (let k = 0; k < WAKE_N - 1; k++) {
        const t0 = this.wake[o + k * WS + 2];
        const t1 = this.wake[o + (k + 1) * WS + 2];
        const slot = i * WAKE_N + k;
        if (t0 < -50 || t1 < -50 || now - t1 > 14) {
          w.setMatrixAt(slot, ZERO);
          continue;
        }
        const x0 = this.wake[o + k * WS], z0 = this.wake[o + k * WS + 1];
        const x1 = this.wake[o + (k + 1) * WS], z1 = this.wake[o + (k + 1) * WS + 1];
        const mx = (x0 + x1) / 2, mz = (z0 + z1) / 2;
        const len = Math.sqrt((x1 - x0) * (x1 - x0) + (z1 - z0) * (z1 - z0)) + 1;
        const lv = this.wake[o + k * WS + 3];
        const y = lv + (env.waveHeightAt ? env.waveHeightAt(mx, mz, lv) : 0) + 0.25;
        _q.setFromAxisAngle(_s.set(0, 1, 0), Math.atan2(x1 - x0, z1 - z0));
        const age = now - t1;
        const width = 1.5 + age * 0.5;
        _m.compose(_p.set(mx, y, mz), _q, _s.set(width, 1, len));
        w.setMatrixAt(slot, _m);
        const a = Math.max(0, 1 - age / 14) * 0.55;
        w.setColorAt(slot, _c.setRGB(a, a, a));
      }
      w.setMatrixAt(i * WAKE_N + WAKE_N - 1, ZERO);
    }
    m.instanceMatrix.needsUpdate = true;
    if (m.instanceColor) m.instanceColor.needsUpdate = true;
    w.instanceMatrix.needsUpdate = true;
    if (w.instanceColor) w.instanceColor.needsUpdate = true;
    this.dirty = this.anyWake(now);
  }

  private wakeLive(i: number, now: number): boolean {
    const o = i * WAKE_N * WS;
    for (let k = 0; k < WAKE_N; k++) {
      const t = this.wake[o + k * WS + 2];
      if (t > -50 && now - t < 14) return true;
    }
    return false;
  }

  private anyWake(now: number): boolean {
    for (let i = 0; i < this.N; i++) if (this.wakeLive(i, now)) return true;
    return false;
  }

  shift(dx: number, dz: number): void {
    const D = this.D;
    for (let i = 0; i < this.N; i++) {
      D[i * STRIDE] -= dx;
      D[i * STRIDE + 2] -= dz;
    }
    const W = this.wake;
    for (let q = 0; q < W.length; q += WS) {
      W[q] -= dx;
      W[q + 1] -= dz;
    }
    this.dirty = true;
  }

  clear(): void {
    this.D.fill(0);
    this.tgt.fill('');
    for (let q = 2; q < this.wake.length; q += WS) this.wake[q] = -99;
    this.lastPlayer = -1;
    this.dirty = true;
  }

  dispose(): void {
    for (const m of [this.mesh, this.wakeMesh]) {
      if (!m) continue;
      m.removeFromParent();
      m.geometry.dispose();
      m.dispose();
    }
    this.mesh = this.wakeMesh = null;
  }
}

/** Interned target keys (no string building in the hot loop). */
const SUB_KEYS = Array.from({ length: 16 }, (_, i) => `sub:${i}`);
const DECOY_KEYS = Array.from({ length: 64 }, (_, i) => `decoy:${i}`);
