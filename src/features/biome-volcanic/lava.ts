import * as THREE from 'three';
import type RAPIER from '@dimforge/rapier3d-compat';
import { CONFIG } from '../../config';
import { reportError } from '../../core/debugOverlay';
import type { GameContext } from '../../game/contracts';
import { newWaterInfo } from '../../terrain/gen/water';
import { fissureAt, VOLC } from '../../terrain/gen/volcano';
import { noiseFor } from '../../terrain/gen/noise';
import type { VolcanoRecord } from './volcanoes';

/**
 * B09 · lava contact. `surfaceAt(ax, az)` (ABSOLUTE) = the highest lava surface there: every published provider
 * (E07's flows: `addLavaSurface`), the registered craters' lava lakes, the LAVA RIVERS (a `water.lava` biome's W01
 * rivers: terrain.waterInfo → `lava`), the fissure slots and the open fissure curtains. Contact (10 Hz checks, ≤ 0.1 ms):
 *  - your car: ignites at once (fuel fire, D05), thick-lava drag × 6, sinks 0.4 m/s, glows red-hot from the lava line
 *    up (B09-b carglow.ts) and explodes after CAR_MELT (4.2) s;
 *  - your plane: both engines catch fire, then the crash (explode) if it stays in;
 *  - on foot / hero / anything else you are: D01 'lava' + D05 fire where you stand;
 *  - loose bodies near you (props, NPC cars, debris, wrecks): D01 'lava' (props / scatter melt and burn) + D05 fire,
 *    drag and sinking.
 * E02 `claim(handle)`s the bodies it stages in its crater show: they are skipped here (and the player's crater-lake
 * contact is E02's when it is loaded).
 */

export type LavaProvider = (ax: number, az: number) => number | null;

const _p = new THREE.Vector3();
const _t = { x: 0, y: 0, z: 0 } as RAPIER.Vector;
const _lv = { x: 0, y: 0, z: 0 } as RAPIER.Vector;
const _imp = { x: 0, y: 0, z: 0 };
const SCAN_MAX = 16;
/** B09-b: seconds a car cooks in lava before it explodes (the glow climbs the body meanwhile) */
export const CAR_MELT = 4.2;

export interface LavaStats {
  providers: number;
  claimed: number;
  carHeat: number;
  planeHeat: number;
  bodies: number;
  lastContact: string;
  checks: number;
  ms: number;
}

export class LavaContact {
  private providers: { fn: LavaProvider; owner: string }[] = [];
  readonly claimed = new Set<number>();
  /** registered craters near the focus (the system refreshes it at 2 Hz) */
  lakes: VolcanoRecord[] = [];
  /** the volcanic biome (rivers, fissures) is near the focus */
  biomeNear = false;
  /** open fissure curtains: ABSOLUTE polylines with a lava surface ~1.5 m above the slot floor */
  curtains: { pts: number[]; minX: number; maxX: number; minZ: number; maxZ: number }[] = [];
  private readonly wi = newWaterInfo();
  private checkT = 0;
  private scanT = 0;
  private carHeat = 0;
  private carIn = false;
  /** B09-b: the lava surface under the car at the last check (LOCAL y) */
  carLevel = 0;
  private carFireT = 0;
  private planeHeat = 0;
  private planeHit = false;
  private footT = 0;
  private bodiesHot = 0;
  private lastContact = '';
  private checks = 0;
  private ms = 0;
  private readonly scanList: RAPIER.RigidBody[] = [];
  private scanFx = 0;
  private scanFz = 0;
  private skipA = -1;
  private skipB = -1;
  private readonly visitActive = (b: RAPIER.RigidBody): void => {
    if (this.scanList.length >= SCAN_MAX || !b.isDynamic()) return;
    const h = b.handle;
    if (h === this.skipA || h === this.skipB || this.claimed.has(h)) return;
    const t = b.translation(_t);
    const dx = t.x - this.scanFx;
    const dz = t.z - this.scanFz;
    if (dx * dx + dz * dz > 450 * 450) return;
    this.scanList.push(b);
  };

  constructor(private readonly ctx: GameContext) {}

  add(fn: LavaProvider, owner = 'provider'): () => void {
    if (typeof fn !== 'function') return () => {};
    if (!this.providers.some((p) => p.fn === fn)) this.providers.push({ fn, owner });
    return () => this.remove(fn);
  }

  remove(fn: LavaProvider): void {
    const i = this.providers.findIndex((p) => p.fn === fn);
    if (i >= 0) this.providers.splice(i, 1);
  }

  /** Highest lava surface (absolute y) at an ABSOLUTE point, or null. `lakes` false = skip the crater lakes. */
  surfaceAt(ax: number, az: number, lakes = true): number | null {
    let best = -Infinity;
    for (let i = 0; i < this.providers.length; i++) {
      try {
        const y = this.providers[i].fn(ax, az);
        if (typeof y === 'number' && y > best) best = y;
      } catch (err) {
        reportError(`[volcanoes] lava provider ${this.providers[i].owner} threw`, err);
        this.providers.splice(i--, 1);
      }
    }
    if (lakes) {
      for (const r of this.lakes) {
        const dx = ax - r.ax;
        const dz = az - r.az;
        const lr = r.craterR * (r.blown ? 0.62 : 0.6);
        if (dx * dx + dz * dz < lr * lr && r.lavaY > best) best = r.lavaY;
      }
    }
    if (this.biomeNear) {
      const off = this.ctx.origin.offset;
      const lx = ax - off.x;
      const lz = az - off.z;
      // lava rivers
      try {
        const W = this.ctx.terrain?.waterInfo?.(lx, lz, this.wi);
        const L = W?.lava;
        if (L !== undefined && L === L && L > best) best = L;
      } catch {
        /* no terrain */
      }
      // fissure slots (the slot floor + 1.6 m of glowing rock)
      const F = fissureAt(noiseFor(CONFIG.game.seed), ax, az);
      if (F.w > 0.3 && F.d < VOLC.fissure.halfW * 0.7) {
        const g = this.ctx.world.groundHeightAt(lx, lz);
        if (Number.isFinite(g) && g + 1.6 > best) best = g + 1.6;
      }
      // open curtains: the torn slot is brim-full
      for (const c of this.curtains) {
        if (ax < c.minX - 8 || ax > c.maxX + 8 || az < c.minZ - 8 || az > c.maxZ + 8) continue;
        if (segDist2(c.pts, ax, az) < 36) {
          const g = this.ctx.world.groundHeightAt(lx, lz);
          if (Number.isFinite(g) && g + 2.2 > best) best = g + 2.2;
        }
      }
    }
    return best > -Infinity ? best : null;
  }

  /** Any lava source worth checking near the focus? (the frame early-out) */
  private anySource(): boolean {
    return this.providers.length > 0 || this.lakes.length > 0 || this.biomeNear || this.curtains.length > 0;
  }

  update(dt: number): void {
    const ctx = this.ctx;
    if (!this.anySource() || dt <= 0) {
      this.carHeat = Math.max(0, this.carHeat - dt);
      this.carIn = false;
      return;
    }
    const t0 = performance.now();
    this.checkT -= dt;
    const check = this.checkT <= 0;
    if (check) this.checkT = 0.1;
    try {
      const mode = ctx.game.mode as string;
      const e02 = !!(ctx.features as unknown as { eruption?: unknown }).eruption;
      if (mode === 'car') this.car(dt, check, e02);
      else if (mode === 'plane') this.plane(dt, check, e02);
      else if (check) this.foot();
      this.scanT -= dt;
      if (this.scanT <= 0) {
        this.scanT = 0.5;
        this.scan();
      }
    } catch (err) {
      reportError('[volcanoes] lava contact failed', err);
    }
    this.ms = performance.now() - t0;
  }

  private car(dt: number, check: boolean, e02: boolean): void {
    const ctx = this.ctx;
    const v = ctx.vehicle;
    const body = v?.chassis;
    if (!v?.active || !body || v.state.exploded || this.claimed.has(body.handle)) {
      this.carHeat = 0;
      this.carIn = false;
      return;
    }
    if (check) {
      this.checks++;
      const off = ctx.origin.offset;
      const p = v.state.position;
      const s = this.surfaceAt(p.x + off.x, p.z + off.z, !e02);
      const was = this.carIn;
      this.carIn = s !== null && p.y < s + 0.9 && p.y > s - 14;
      if (s !== null) this.carLevel = s;
      if (this.carIn && !was) {
        this.lastContact = 'car';
        ctx.events.emit('toast', { text: '🔥 LAVA! The car is melting…', ms: 1600 });
        _p.set(p.x, p.y + 0.5, p.z);
        ctx.fire?.ignite(_p, 5, 0.9);
      }
    }
    if (!this.carIn) {
      this.carHeat = Math.max(0, this.carHeat - dt * 0.5);
      return;
    }
    this.carHeat += dt;
    // thick lava: horizontal drag × 6, the car sinks at 0.4 m/s
    const lv = body.linvel(_lv);
    const m = body.mass();
    const k = Math.min(1, dt * 0.25 * 6);
    _imp.x = -lv.x * k * m;
    _imp.z = -lv.z * k * m;
    _imp.y = lv.y > -0.4 ? -m * (lv.y + 0.4) * Math.min(1, dt * 4) : 0;
    body.applyImpulse(_imp, true);
    this.carFireT -= dt;
    if (this.carFireT <= 0) {
      this.carFireT = 0.35;
      const p = v.state.position;
      _p.set(p.x, p.y + 0.6, p.z);
      ctx.fx.fuelFire?.({ position: _p, size: 1.8 + this.carHeat * 0.8, duration: 3, onWater: false });
    }
    if (this.carHeat >= CAR_MELT) {
      this.carHeat = 0;
      this.carIn = false;
      ctx.game.explodeOrReset();
    }
  }

  private plane(dt: number, check: boolean, e02: boolean): void {
    const ctx = this.ctx;
    const P = ctx.planes;
    if (!P || P.crashed || !P.active) {
      this.planeHeat = 0;
      this.planeHit = false;
      return;
    }
    const T = P.currentTracked;
    const h = T?.body?.handle;
    if (h !== undefined && this.claimed.has(h)) return;
    if (check) {
      this.checks++;
      const off = ctx.origin.offset;
      const p = P.state.position;
      const s = this.surfaceAt(p.x + off.x, p.z + off.z, !e02);
      const dims = T?.visual?.dims;
      const reach = dims ? Math.max(1.5, Math.min(dims.length, dims.span) * 0.18) : 3;
      const inLava = s !== null && p.y - reach < s + 0.5 && p.y > s - 30;
      if (inLava && !this.planeHit) {
        this.planeHit = true;
        this.lastContact = 'plane';
        try {
          P.explodeEngine(0);
          P.explodeEngine(1);
        } catch {
          /* fewer engines */
        }
        _p.set(p.x, s! + 1, p.z);
        ctx.fire?.ignite(_p, 12, 1);
        ctx.fx.fuelFire?.({ position: _p, size: 6, duration: 5, onWater: false });
        ctx.events.emit('toast', { text: '🔥 Wheels down in LAVA', ms: 1800 });
      }
      if (inLava) this.planeHeat += 0.1;
      else this.planeHeat = Math.max(0, this.planeHeat - 0.05);
    }
    if (this.planeHit && this.planeHeat > 1.5) {
      this.planeHeat = 0;
      try {
        P.explode();
      } catch (err) {
        reportError('[volcanoes] plane explode failed', err);
      }
    }
    void dt;
  }

  /** On foot / hero / any other playable: what you stand in burns. */
  private foot(): void {
    const ctx = this.ctx;
    const f = ctx.control?.active?.focus;
    if (!f) return;
    this.checks++;
    const off = ctx.origin.offset;
    const s = this.surfaceAt(f.x + off.x, f.z + off.z, true);
    if (s === null || f.y > s + 1.2 || f.y < s - 10) {
      this.footT = 0;
      return;
    }
    this.footT -= 0.1;
    if (this.footT > 0) return;
    this.footT = 0.5;
    this.lastContact = ctx.game.mode as string;
    _p.set(f.x, s, f.z);
    ctx.damage?.apply({ position: _p, radius: 2.5, impulse: 30, kind: 'lava', source: 'volcanoes.lava', noDedupe: true });
    ctx.fire?.ignite(_p, 3, 0.7);
  }

  /** Loose dynamic bodies near the focus (≤ 16 per pass, 2 Hz): props, NPC cars, debris, wrecks. */
  private scan(): void {
    const ctx = this.ctx;
    const f = ctx.control?.active?.focus ?? ctx.engine.camera.position;
    this.scanFx = f.x;
    this.scanFz = f.z;
    this.skipA = ctx.vehicle?.chassis?.handle ?? -1;
    this.skipB = ctx.planes?.currentTracked?.body?.handle ?? -1;
    this.scanList.length = 0;
    ctx.physics.world.forEachActiveRigidBody(this.visitActive);
    const off = ctx.origin.offset;
    let hot = 0;
    for (const b of this.scanList) {
      const t = b.translation(_t);
      const s = this.surfaceAt(t.x + off.x, t.z + off.z, true);
      if (s === null || t.y > s + 0.5 || t.y < s - 12) continue;
      hot++;
      const m = b.mass();
      const lv = b.linvel(_lv);
      _imp.x = -lv.x * 0.6 * m;
      _imp.z = -lv.z * 0.6 * m;
      _imp.y = lv.y > -0.4 ? -m * (lv.y + 0.4) * 0.6 : 0;
      b.applyImpulse(_imp, true);
      _p.set(t.x, s, t.z);
      ctx.damage?.apply({ position: _p, radius: 2.5, impulse: 40, kind: 'lava', source: 'volcanoes.lava', noDedupe: true });
      ctx.fire?.ignite(_p, 3, 0.8);
    }
    this.bodiesHot = hot;
    if (hot) this.lastContact = 'body';
  }

  /** B09-b: any lava source near the focus (embers probe only then). */
  get hasSource(): boolean {
    return this.anySource();
  }

  /** B09-b: your car is in lava now (and how far it has cooked, 0..1). */
  get carInLava(): boolean {
    return this.carIn;
  }

  get carCook(): number {
    return Math.min(1, this.carHeat / CAR_MELT);
  }

  claim(h: number): void {
    if (typeof h === 'number') this.claimed.add(h);
  }

  release(h: number): void {
    this.claimed.delete(h);
  }

  stats(): LavaStats {
    return {
      providers: this.providers.length,
      claimed: this.claimed.size,
      carHeat: Math.round(this.carHeat * 10) / 10,
      planeHeat: Math.round(this.planeHeat * 10) / 10,
      bodies: this.bodiesHot,
      lastContact: this.lastContact,
      checks: this.checks,
      ms: Math.round(this.ms * 1000) / 1000,
    };
  }

  clear(): void {
    this.curtains.length = 0;
    this.carHeat = 0;
    this.carIn = false;
    this.planeHeat = 0;
    this.planeHit = false;
  }
}

/** Squared distance (m²) from an ABSOLUTE point to a polyline [x, z, x, z, …]. */
export function segDist2(pts: number[], x: number, z: number): number {
  let best = Infinity;
  for (let i = 0; i + 3 < pts.length; i += 2) {
    const ax = pts[i];
    const az = pts[i + 1];
    const bx = pts[i + 2];
    const bz = pts[i + 3];
    const ex = bx - ax;
    const ez = bz - az;
    const l2 = ex * ex + ez * ez || 1;
    let t = ((x - ax) * ex + (z - az) * ez) / l2;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    const dx = x - (ax + ex * t);
    const dz = z - (az + ez * t);
    const d2 = dx * dx + dz * dz;
    if (d2 < best) best = d2;
  }
  return best;
}
