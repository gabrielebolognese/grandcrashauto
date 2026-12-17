import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { DestructibleHandle } from '../damage/types';
import { LC } from './config';
import { MK } from './Looks';
import type { Marks } from './Marks';

/** Prism colours, red → violet (index = the beam). */
export const PRISM_HEX = [0xff3b30, 0xff8a1e, 0xffe14a, 0x4fe06a, 0x3aa0ff, 0x5b4dff, 0xc04dff] as const;
export const PRISM = PRISM_HEX.map((h) => new THREE.Color(h));
const COLD_TINT = new THREE.Color(0xcfe6ff);

/** One focus this tick (filled by the lens system, reused). */
export interface Spot {
  on: boolean;
  /** ABSOLUTE ground focus. */
  ax: number;
  az: number;
  /** LOCAL beam hit (ground or a structure / car on the way). */
  hit: THREE.Vector3;
  /** Beam direction (unit, lens → focus). */
  dir: THREE.Vector3;
  /** Focus radius (m) and heat rate at the centre (heat / s). */
  r: number;
  rate: number;
  /** -1 = the plain lens, 0..6 = a prism colour. */
  colour: number;
  cold: boolean;
  /** The beam hit something above the ground (a wall, a roof, a car). */
  struct: boolean;
  collider: number;
  /** Seconds since its last structure damage. */
  dmgT: number;
}

export function makeSpot(): Spot {
  return { on: false, ax: 0, az: 0, hit: new THREE.Vector3(), dir: new THREE.Vector3(0, -1, 0), r: 4, rate: 0, colour: -1, cold: false, struct: false, collider: -1, dmgT: 0 };
}

const S_OTHER = 0;
const S_GRASS = 1;
const S_ASPHALT = 2;
const S_SAND = 3;
const S_HARD = 4;
const S_WATER = 5;
const S_SNOW = 6;

const F_IGNITED = 1;
const F_MARKED = 2;
const F_GLASS = 4;
const F_SMOKE = 8;

const _p = new THREE.Vector3();
const _n = new THREE.Vector3(0, 1, 0);
const _v = new THREE.Vector3();
const HANDLES: DestructibleHandle[] = [];
const VEH_KINDS = ['vehicle', 'trailer'] as const;
const KEY_OFF = 1 << 20;
const KEY_MUL = 1 << 21;

interface HotCar {
  id: number;
  h: DestructibleHandle | null;
  heat: number;
  stage: number;
  seen: number;
  fxT: number;
}

export interface HeatHooks {
  cookOff(at: THREE.Vector3, chain: number): void;
  sizzle(level: number): void;
  ignite(at: THREE.Vector3): void;
}

/**
 * T2-N21 · the burn: a sparse ABSOLUTE 4 m heat grid (dense arrays + a key map, swap-remove, ≤ maxCells), per-surface
 * thresholds (grass ignites, asphalt glows then cools to black glass, sand glasses, concrete is cut by D01 'beam'),
 * structures hit on the way down (the Needle slices towers), cars cooking off (smoke → fire → explosion, chains),
 * prism colours with their own effects, and the Moon Prism's rime. Runs at 20 Hz from the lens system.
 */
export class Heat {
  private readonly map = new Map<number, number>();
  private readonly cap: number;
  private readonly kx: Int32Array;
  private readonly kz: Int32Array;
  private readonly heat: Float32Array;
  private readonly flags: Uint8Array;
  private readonly surf: Uint8Array;
  private readonly cold: Uint8Array;
  private n = 0;
  private igniteT = 0;
  private dmgLeft = 0;
  private smokeT = 0;
  private steamT = 0;
  private elecT = 0;
  private hearT = 0;
  private readonly cars: HotCar[] = [];
  private readonly cooks: number[] = [];
  private time = 0;
  /** Running sizzle level (0..1) for the sound. */
  level = 0;
  /** Cook-offs so far (agent state). */
  cooked = 0;

  constructor(private readonly ctx: GameContext, private readonly marks: Marks, private readonly hooks: HeatHooks) {
    this.cap = Math.max(256, LC.maxCells | 0);
    this.kx = new Int32Array(this.cap);
    this.kz = new Int32Array(this.cap);
    this.heat = new Float32Array(this.cap);
    this.flags = new Uint8Array(this.cap);
    this.surf = new Uint8Array(this.cap);
    this.cold = new Uint8Array(this.cap);
    for (let i = 0; i < 32; i++) this.cars.push({ id: -1, h: null, heat: 0, stage: 0, seen: 0, fxT: 0 });
  }

  get cells(): number {
    return this.n;
  }

  clear(): void {
    this.map.clear();
    this.n = 0;
    for (const c of this.cars) {
      c.id = -1;
      c.h = null;
    }
    this.cooks.length = 0;
    this.level = 0;
  }

  /** Power multiplier for the plain lens / prism: weather dims it. */
  weatherDim(): number {
    const w = this.ctx.env.weather;
    if (!w) return 1;
    return Math.max(0.15, 1 - (w.cloudCover ?? 0) * LC.cloudDim) * (1 - Math.min(0.5, (w.rain ?? 0) * 0.4));
  }

  private rain(): number {
    return this.ctx.env.weather?.rain ?? 0;
  }

  /** One 20 Hz step. spots: the live foci. */
  tick(dt: number, spots: readonly Spot[]): void {
    this.time += dt;
    this.dmgLeft = LC.damagePerTick;
    this.igniteT -= dt;
    this.smokeT -= dt;
    this.steamT -= dt;
    this.elecT -= dt;
    this.hearT -= dt;
    // decay (swap-remove the cold ones)
    const k = Math.max(0, 1 - LC.decay * dt);
    for (let i = this.n - 1; i >= 0; i--) {
      this.heat[i] *= k;
      if (this.heat[i] < 0.05) this.remove(i);
    }
    let lv = 0;
    for (const s of spots) {
      if (!s.on) continue;
      lv = Math.max(lv, Math.min(1, s.rate / LC.heatRate));
      this.spot(s, dt);
    }
    this.level += (lv - this.level) * Math.min(1, dt * 4);
    this.hooks.sizzle(this.level);
    this.carsTick(dt);
  }

  private spot(s: Spot, dt: number): void {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const c = s.colour;
    // what this colour does: heat multiplier, grass threshold multiplier
    let mult = 1;
    if (c === 0) mult = 1.4;
    else if (c === 4) mult = 0.25;
    if (s.cold) mult = 0.6;
    const rate = s.rate * mult;
    // the beam hit something above the ground on its way: structures / cars there
    if (s.struct && !s.cold) this.structure(s, dt);
    // water: steam, never heat
    const wx = s.ax - o.x;
    const wz = s.az - o.z;
    let water = false;
    try {
      water = ctx.world.surfaceAt(wx, wz) === 'water' || !!ctx.world.isDeepWater?.(wx, wz);
    } catch {
      /* no world */
    }
    if (water || c === 4) {
      if (this.steamT <= 0 && !s.cold) {
        this.steamT = 0.25;
        _p.set(wx, this.ground(wx, wz) + 0.5, wz);
        ctx.fx.steam?.(_p, Math.max(2, s.r * 0.8));
      }
      if (water) return;
    }
    if (c === 5 && !s.cold && this.elecT <= 0) {
      // indigo: electric arcs at the focus
      this.elecT = 0.5;
      _p.set(wx, this.ground(wx, wz) + 0.3, wz);
      ctx.fx.sparks(_p, _n, 1.5);
      if (this.dmgLeft > 0) {
        this.dmgLeft--;
        ctx.damage?.apply({ position: _p.clone(), radius: Math.max(3, s.r), impulse: 400, kind: 'electric', damage: 120, source: 'lens', noDedupe: true });
      }
    }
    // people flee from the light
    if (!s.cold && this.hearT <= 0) {
      this.hearT = 0.5;
      _p.set(wx, this.ground(wx, wz), wz);
      try {
        ctx.npcs.hear?.(_p, 60);
      } catch {
        /* npcs */
      }
      if (this.dmgLeft > 0 && s.rate > LC.heatRate * 0.1) {
        this.dmgLeft--;
        ctx.damage?.apply({ position: _p.clone(), radius: Math.max(1, s.r * 0.6), impulse: 0, kind: 'fire', damage: 40, source: 'lens', noDedupe: true, push: false });
      }
    }
    // cars in the focus cook
    if (!s.cold) this.heatCars(s, dt);
    // deposit into the grid
    const cs = LC.cell;
    const r = Math.max(cs * 0.5, s.r);
    const stride = Math.max(1, Math.floor(r / (cs * 8)));
    const ix0 = Math.floor((s.ax - r) / cs);
    const ix1 = Math.floor((s.ax + r) / cs);
    const iz0 = Math.floor((s.az - r) / cs);
    const iz1 = Math.floor((s.az + r) / cs);
    const r2 = r * r;
    for (let iz = iz0; iz <= iz1; iz += stride)
      for (let ix = ix0; ix <= ix1; ix += stride) {
        const cx = (ix + 0.5) * cs;
        const cz = (iz + 0.5) * cs;
        const d2 = (cx - s.ax) * (cx - s.ax) + (cz - s.az) * (cz - s.az);
        if (d2 > r2 + cs * cs * 0.5) continue;
        const i = this.cell(ix, iz);
        if (i < 0) continue;
        const f = 1 - (Math.min(d2, r2) / r2) * 0.6;
        this.heat[i] += rate * dt * f;
        if (s.cold) this.cold[i] = 1;
        this.effect(i, s, cs * stride);
      }
  }

  private cell(ix: number, iz: number): number {
    const key = (ix + KEY_OFF) * KEY_MUL + (iz + KEY_OFF);
    const got = this.map.get(key);
    if (got !== undefined) return got;
    if (this.n >= this.cap) return -1;
    const i = this.n++;
    this.map.set(key, i);
    this.kx[i] = ix;
    this.kz[i] = iz;
    this.heat[i] = 0;
    this.flags[i] = 0;
    this.cold[i] = 0;
    const o = this.ctx.origin.offset;
    const cs = LC.cell;
    this.surf[i] = this.classify((ix + 0.5) * cs - o.x, (iz + 0.5) * cs - o.z);
    return i;
  }

  private remove(i: number): void {
    const last = this.n - 1;
    this.map.delete((this.kx[i] + KEY_OFF) * KEY_MUL + (this.kz[i] + KEY_OFF));
    if (i !== last) {
      this.kx[i] = this.kx[last];
      this.kz[i] = this.kz[last];
      this.heat[i] = this.heat[last];
      this.flags[i] = this.flags[last];
      this.surf[i] = this.surf[last];
      this.cold[i] = this.cold[last];
      this.map.set((this.kx[i] + KEY_OFF) * KEY_MUL + (this.kz[i] + KEY_OFF), i);
    }
    this.n = last;
  }

  private classify(x: number, z: number): number {
    let m = '';
    try {
      m = this.ctx.world.surfaceAt(x, z);
    } catch {
      return S_OTHER;
    }
    switch (m) {
      case 'grass':
      case 'foliage':
      case 'wood':
        return S_GRASS;
      case 'asphalt':
        return S_ASPHALT;
      case 'sand':
        return S_SAND;
      case 'concrete':
      case 'rock':
      case 'metal':
      case 'gravel':
        return S_HARD;
      case 'water':
        return S_WATER;
      case 'snow':
        return S_SNOW;
      default:
        return S_OTHER;
    }
  }

  private ground(x: number, z: number): number {
    try {
      const g = this.ctx.world.groundHeightAt(x, z);
      return Number.isFinite(g) ? g : 0;
    } catch {
      return 0;
    }
  }

  /** Threshold effects of one cell (each flag once per cell life). */
  private effect(i: number, s: Spot, size: number): void {
    const h = this.heat[i];
    const fl = this.flags[i];
    const sf = this.surf[i];
    const c = s.colour;
    const o = this.ctx.origin.offset;
    const cs = LC.cell;
    const x = (this.kx[i] + 0.5) * cs - o.x;
    const z = (this.kz[i] + 0.5) * cs - o.z;
    const ms = size * 1.75;
    if (s.cold) {
      if (!(fl & F_MARKED) && h >= 1.5 && sf !== S_WATER) {
        this.flags[i] |= F_MARKED;
        this.marks.add(x, this.ground(x, z), z, ms, c >= 0 ? MK.tint : MK.rime, 0, c >= 0 ? COLD_TINT.clone().lerp(PRISM[c], 0.35) : undefined);
        if (this.smokeT <= 0) {
          this.smokeT = 0.3;
          _p.set(x, this.ground(x, z) + 0.6, z);
          this.ctx.fx.mist?.(_p, _v.set(0, 0.6, 0), 2);
        }
      }
      return;
    }
    const tint = c >= 0 ? PRISM[c] : undefined;
    const markKind = (base: number) => (c >= 0 ? MK.tint : base);
    const grassT = LC.igniteGrass * (c === 3 ? 0.5 : 1);
    const lightsAll = c === 1; // orange: fire on anything dry
    if (!(fl & F_IGNITED) && h >= grassT && (sf === S_GRASS || (lightsAll && sf !== S_ASPHALT && sf !== S_SNOW && h >= 1.2))) {
      const rainy = this.rain() > 0.5 && sf !== S_GRASS;
      if (this.igniteT <= 0 && !rainy) {
        this.igniteT = LC.igniteEvery;
        this.flags[i] |= F_IGNITED;
        _p.set(x, this.ground(x, z), z);
        this.ctx.fire?.ignite(_p, Math.max(4, s.r * (c === 3 ? 1 : 0.5)), 0.7);
        this.hooks.ignite(_p);
        if (!(fl & F_MARKED)) {
          this.flags[i] |= F_MARKED;
          this.marks.add(x, _p.y, z, ms, markKind(MK.scorch), 1, tint);
        }
      }
    }
    // glow: asphalt (and anything under yellow)
    if (!(fl & F_MARKED) && ((sf === S_ASPHALT && h >= LC.glowAsphalt) || (c === 2 && h >= 2) || (sf === S_OTHER && h >= 2) || (sf === S_SNOW && h >= 2))) {
      this.flags[i] |= F_MARKED;
      const y = this.ground(x, z);
      this.marks.add(x, y, z, ms, sf === S_ASPHALT || c === 2 ? markKind(MK.glow) : markKind(MK.scorch), 1, tint);
      this.puff(x, y, z, sf === S_SNOW || this.rain() > 0.5);
    }
    // glass: sand (and anything under violet)
    if (!(fl & F_GLASS) && ((sf === S_SAND && h >= LC.glassSand) || (c === 6 && h >= 3))) {
      this.flags[i] |= F_GLASS | F_MARKED;
      this.marks.add(x, this.ground(x, z), z, ms, c >= 0 ? MK.tint : MK.glass, 1, tint);
    }
    // concrete / rock at the ground: cut (D01 beam) + a glowing scar
    if (sf === S_HARD && h >= LC.cutConcrete) {
      if (!(fl & F_MARKED)) {
        this.flags[i] |= F_MARKED;
        this.marks.add(x, this.ground(x, z), z, ms, markKind(MK.glow), 1, tint);
      }
      if (!(fl & F_SMOKE)) {
        this.flags[i] |= F_SMOKE;
        this.puff(x, this.ground(x, z), z, false);
      }
    }
  }

  private puff(x: number, y: number, z: number, steam: boolean): void {
    if (this.smokeT > 0) return;
    this.smokeT = 0.18;
    _p.set(x, y + 0.6, z);
    if (steam) this.ctx.fx.steam?.(_p, 3);
    else this.ctx.fx.smoke(_p, 0.6);
  }

  /** The beam's first hit is above the ground: D01 'beam' along it (the Needle / Torch slice walls). */
  private structure(s: Spot, dt: number): void {
    const ctx = this.ctx;
    s.dmgT += dt;
    const rn = s.rate / LC.heatRate;
    if (s.dmgT < LC.damageEvery || this.dmgLeft <= 0) return;
    s.dmgT = 0;
    this.dmgLeft--;
    const narrow = s.r < 5;
    const pts = LC.beamDamage * Math.max(0.15, rn) * (s.colour === 0 ? 1.4 : 1) * (narrow ? 1.6 : 1);
    ctx.damage?.apply({
      position: s.hit.clone(),
      dir: s.dir.clone(),
      length: narrow ? 32 : 14,
      radius: Math.max(1, s.r),
      impulse: 300,
      kind: 'beam',
      damage: pts,
      source: 'lens',
      noDedupe: true,
    });
    ctx.fx.sparks(s.hit, _v.copy(s.dir).negate(), 1.2);
    if (this.smokeT <= 0) {
      this.smokeT = 0.2;
      ctx.fx.smoke(s.hit, 0.8);
    }
    _v.copy(s.dir).negate();
    ctx.fx.scorch?.(s.hit, _v, Math.max(2, s.r * 1.2));
  }

  private heatCars(s: Spot, dt: number): void {
    const dmg = this.ctx.damage;
    if (!dmg) return;
    const n = dmg.query(s.hit, s.r + 2.5, HANDLES, VEH_KINDS);
    const k = Math.min(2.6, Math.max(0.18, (s.rate / LC.heatRate) * 3)) * (s.colour === 0 ? 1.4 : 1);
    for (let j = 0; j < n; j++) {
      const h = HANDLES[j];
      if (h.dead) continue;
      let car: HotCar | null = null;
      let free: HotCar | null = null;
      for (const c of this.cars) {
        if (c.id === h.id) {
          car = c;
          break;
        }
        if (c.id < 0 && !free) free = c;
      }
      if (!car) {
        if (!free) continue;
        car = free;
        car.id = h.id;
        car.h = h;
        car.heat = 0;
        car.stage = 0;
        car.fxT = 0;
      }
      car.heat += k * dt;
      car.seen = this.time;
    }
    HANDLES.length = 0;
  }

  /** Cars: smoke → fire → cook-off; cool down when out of the light. */
  private carsTick(dt: number): void {
    const ctx = this.ctx;
    for (const c of this.cars) {
      if (c.id < 0) continue;
      const h = c.h;
      if (!h || h.dead) {
        c.id = -1;
        c.h = null;
        continue;
      }
      if (this.time - c.seen > 0.3) c.heat -= dt * 0.25;
      if (c.heat <= 0) {
        c.id = -1;
        c.h = null;
        continue;
      }
      const p = h.spec.center;
      c.fxT -= dt;
      if (c.heat >= LC.smokeAt && c.fxT <= 0) {
        c.fxT = c.heat >= LC.fireAt ? 0.25 : 0.45;
        _p.copy(p);
        _p.y += 1;
        ctx.fx.smoke(_p, c.heat >= LC.fireAt ? 1 : 0.5);
      }
      if (c.stage < 1 && c.heat >= LC.fireAt) {
        c.stage = 1;
        ctx.fire?.ignite(p, 3, 0.9);
        ctx.fx.fuelFire?.({ position: p.clone(), size: 2.5, duration: 6, onWater: false });
      }
      if (c.stage < 2 && c.heat >= LC.cookAt) {
        c.stage = 2;
        _p.copy(p);
        ctx.damage?.apply({ position: _p.clone(), radius: 3, impulse: 6000, kind: 'explosion', target: h, damage: Math.max(500, h.hp + 100), source: 'lens', legacyEvent: true });
        this.cooked++;
        // chain bookkeeping
        const now = this.time;
        this.cooks.push(now);
        while (this.cooks.length && now - this.cooks[0] > LC.chainWindow) this.cooks.shift();
        this.hooks.cookOff(_p, this.cooks.length);
        c.id = -1;
        c.h = null;
      }
    }
  }
}
