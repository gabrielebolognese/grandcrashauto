/**
 * B07 · Savanna (ring 1): the live module of the savanna biome (def src/terrain/biomes/defs/b07-savanna.ts).
 *  - DUST DEVILS (dustdevil.ts): hot afternoons (12–17 h, clear) spin up 3–6 dust columns 100–300 m tall drifting at
 *    4–8 m/s; anything within 25 m is lifted 2–6 m and spun (cars, debris, people, C05 animals).
 *  - THE GREAT CROSSING: every 10 game minutes near the ford (a shallow W01 river point, else a waterhole) 300–500
 *    animals walk to it in a long column (C05 herds with a migration path); a car standing in the ford is swept;
 *    a bomb on the bank splits the column into stampedes (C05 reacts to blasts by itself).
 *  - LION ROCK: a 140 m granite dome (the def's `lionRockAt`) with a Y03 giant boulder balanced on its shoulder;
 *    hit it (any D01 hit within reach, or ram it) and it rolls off across the plain.
 *  - Grass fires: the savanna's grass fuel is 1.2 (D05 hook): a blast at sunset starts a racing fire line.
 * Commands: savanna, crossing, dustdevil, lionrock · places: The Ford, Waterhole, Lion Rock, Escarpment · Codex B07.
 */
import * as THREE from 'three';
import { CONFIG } from '../../config';
import { G, RAPIER, groups } from '../../core/Physics';
import { len2 } from '../../core/math';
import { reportError } from '../../core/debugOverlay';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlace, registerTargetProvider, type PlaceDef } from '../../game/registry';
import { lakesInRect, newInfo, sampleTerrain } from '../../terrain/gen/height';
import { ESC, SAVANNA, escarpmentAt, herdZonesInRect, lionRockCell, type HerdZone } from '../../terrain/biomes/defs/b07-savanna'; // after height.ts (registry → defs first)
import { biomeIndexOf } from '../../terrain/biomes/registry';
import { newBiomeMix, sampleBiome } from '../../terrain/gen/field';
import { noiseFor } from '../../terrain/gen/noise';
import '../../terrain/api';
import '../../world/env/api';
import type { HerdSpecies } from '../animals/types';
import { CFG } from './config';
import { DustDevils } from './dustdevil';
import { DevilSound } from './sound';

const NAME = 'savanna';
const MIX = newBiomeMix();
const INFO = newInfo();
const _p = new THREE.Vector3();
const _imp = new THREE.Vector3();
const _t = new THREE.Vector3();
const _c = new THREE.Vector3();
const _qp = new RAPIER.Vector3(0, 0, 0);
const _qr = new RAPIER.Quaternion(0, 0, 0, 1);
const SWEEP_GROUPS = groups(G.ALL, G.PROP | G.PARKED | G.PLAYER | G.DEBRIS);
const ZONES: HerdZone[] = [];
let savIdx = -2;

/** The savanna dominates at an ABSOLUTE point. */
function savannaAt(ax: number, az: number): boolean {
  if (savIdx === -2) savIdx = biomeIndexOf('savanna');
  if (savIdx < 0) return false;
  const m = sampleBiome(ax, az, CONFIG.game.seed, MIX);
  return m.a === savIdx && m.t + m.u < 0.25;
}

const km = (m: number) => (m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m)} m`);
const headingOf = (dx: number, dz: number) => Math.round(((Math.atan2(dx, -dz) * 180) / Math.PI + 360) % 360);

interface Ford {
  /** ABSOLUTE ford point + unit crossing direction (across the river). */
  x: number;
  z: number;
  dx: number;
  dz: number;
  kind: 'river' | 'waterhole';
  y: number;
}

interface Crossing {
  ids: number[];
  ford: Ford;
  t: number;
  total: number;
}

/** A waterhole gathering: C05 herds of one herd zone at its (real) waterhole. ABSOLUTE. */
interface Gathering {
  key: string;
  ids: number[];
  x: number;
  z: number;
  animals: number;
  lake: boolean;
}

class Savanna implements FeatureSystem {
  readonly name = NAME;
  readonly devils: DustDevils;
  readonly sound: DevilSound;
  near = false;
  /** Waterhole gatherings (≤ CFG.waterhole.max) and the keys of zones already visited (not respawned while near). */
  readonly gatherings: Gathering[] = [];
  private waterT = 1.5;
  private wasIn = false;
  private inCool = 0;
  private grabbedToast = false;
  /** Zones whose gathering was wiped out (bombed, launched): not refilled until you are `drop` m away. ABSOLUTE. */
  private readonly spent: { key: string; x: number; z: number }[] = [];
  private nearT = 0;
  private autoT = 3;
  /** Anchor = the nearest savanna site (ABSOLUTE) the places / ford search refer to. */
  anchor: { x: number; z: number } | null = null;
  private anchorFrom = { x: NaN, z: NaN };
  ford: Ford | null = null;
  private fordFor = { x: NaN, z: NaN };
  private search: Generator<void, Ford | null, void> | null = null;
  crossing: Crossing | null = null;
  crossings = 0;
  private lastHours = NaN;
  private gameMin = 0;
  /** Lion Rock: the site whose boulder waits (key) and the boulder id. */
  private lionKey = '';
  private lionId = 0;
  lionReleased = 0;
  private offs: (() => void)[] = [];

  constructor(private ctx: GameContext) {
    this.devils = new DustDevils(ctx);
    this.sound = new DevilSound(ctx);
  }

  init(): void {
    this.devils.build();
    this.offs.push(
      this.ctx.events.on('damage.hit', (e) => {
        const b = this.lionBoulder();
        if (!b || b.mode !== 'waiting') return;
        const o = this.ctx.origin.offset;
        const p = e.input.position;
        const d = len2(p.x + o.x - b.px, p.z + o.z - b.pz);
        if (d < b.R + (e.input.radius ?? 0) + 6 && Math.abs(p.y - b.py) < b.R + 20) this.releaseLion('hit');
      }),
      // grass fire walls: the herds flee ahead of a burning cluster (D05 reports the nearest 3 at 1 Hz)
      this.ctx.events.on('wildfire.cluster', (e) => {
        if (!this.near || !CFG.fireFlee || e.distance > 3000) return;
        const r = 160 + Math.sqrt(Math.max(1, e.cells)) * 16 * 1.5;
        this.ctx.features.animals?.stampedeAt?.(e.position, Math.min(700, r));
      }),
    );
  }

  warmup(): void {
    const m = this.devils.material;
    if (m) warmMaterials(this.ctx, [{ material: m, instanced: true }]);
  }

  /** Focus ABSOLUTE x/z (REUSED object). */
  private readonly hereOut = { x: 0, y: 0, z: 0 };
  here(): { x: number; y: number; z: number } {
    const f = this.ctx.control?.active?.focus ?? this.ctx.engine.camera.position;
    this.hereOut.x = f.x + this.ctx.origin.offset.x;
    this.hereOut.y = f.y;
    this.hereOut.z = f.z + this.ctx.origin.offset.z;
    return this.hereOut;
  }

  update(dt: number): void {
    const ctx = this.ctx;
    this.nearT -= dt;
    if (this.nearT <= 0) {
      this.nearT = 1;
      this.near = (ctx.terrain?.biomeWeightNear?.(NAME, CFG.reach) ?? 0) > 0;
    }
    // game minutes from the env clock (wraps at 24 h)
    const h = ctx.env.clockHours ?? NaN;
    if (Number.isFinite(h)) {
      if (Number.isFinite(this.lastHours)) {
        let d = h - this.lastHours;
        if (d < -12) d += 24;
        if (d > 0 && d < 1) this.gameMin += d * 60;
      }
      this.lastHours = h;
    }
    if (this.near) {
      this.autoDevils(dt);
      this.autoCrossing();
      this.lionTick();
    }
    this.waterholeTick(dt);
    this.devils.update(dt);
    this.crossingTick(dt);
    this.grabTick(dt);
  }

  /** A devil grabbed your car (rising edge): gust + thump, camera shake, rumble, a director cue, a first-time toast. */
  private grabTick(dt: number): void {
    const ctx = this.ctx;
    const inNow = this.devils.playerIn;
    if (this.inCool > 0) this.inCool -= dt;
    if (inNow && !this.wasIn && this.inCool <= 0) {
      this.inCool = 2.5;
      this.devils.grabs++;
      this.sound.gust(1);
      if (CFG.devil.shake > 0) ctx.cameraRig.shake(CFG.devil.shake, 1.6);
      ctx.events.emit('vibrate', { pattern: [40, 30, 90, 40, 60] });
      const ch = ctx.vehicle.chassis;
      if (ch) {
        const t = ch.translation(_t);
        ctx.events.emit('bigMoment', { position: new THREE.Vector3(t.x, t.y, t.z), score: 1.3, kind: 'savanna.devil', radius: 30 });
      }
      if (!this.grabbedToast) {
        this.grabbedToast = true;
        ctx.events.emit('toast', { text: '🌪️ Caught in a dust devil!', ms: 2200 });
      }
    }
    this.wasIn = inNow;
  }

  // ─────────────────────────────── waterhole gatherings ───────────────────────────────

  /** Every 3 s: drop far gatherings; near a herd zone (def herdZonesInRect) gather its animals at the waterhole. */
  private waterholeTick(dt: number): void {
    this.waterT -= dt;
    if (this.waterT > 0) return;
    this.waterT = 3;
    const ctx = this.ctx;
    const A = ctx.features.animals;
    const W = CFG.waterhole;
    const p = this.here();
    for (let i = this.gatherings.length - 1; i >= 0; i--) {
      const g = this.gatherings[i];
      let alive = 0;
      for (const id of g.ids) alive += A?.herdCount?.(id) ?? 0;
      if (!alive || len2(g.x - p.x, g.z - p.z) > W.drop || !W.on) {
        if (!alive) this.spent.push({ key: g.key, x: g.x, z: g.z });
        for (const id of g.ids) A?.removeHerd?.(id);
        this.gatherings.splice(i, 1);
      }
    }
    for (let i = this.spent.length - 1; i >= 0; i--) if (len2(this.spent[i].x - p.x, this.spent[i].z - p.z) > W.drop) this.spent.splice(i, 1);
    if (!W.on || !this.near || !A?.addHerd || this.gatherings.length >= W.max || ctx.game.state !== 'driving') return;
    herdZonesInRect(p.x - W.within, p.z - W.within, p.x + W.within, p.z + W.within, CONFIG.game.seed, ZONES);
    let best: HerdZone | null = null;
    let bd = Infinity;
    for (const z of ZONES) {
      const key = `${Math.round(z.x)},${Math.round(z.z)}`;
      if (this.gatherings.some((g) => g.key === key) || this.spent.some((g) => g.key === key)) continue;
      const d = len2(z.waterhole.x - p.x, z.waterhole.z - p.z);
      if (d < bd && d < W.within && savannaAt(z.waterhole.x, z.waterhole.z)) {
        bd = d;
        best = z;
      }
    }
    if (best) this.gather(best);
  }

  /** Gather a zone's herds at its waterhole: one herd already drinking on the shore, the rest arriving along the path. */
  gather(z: HerdZone): Gathering | null {
    const ctx = this.ctx;
    const A = ctx.features.animals;
    if (!A?.addHerd) return null;
    const o = ctx.origin.offset;
    const seed = CONFIG.game.seed;
    // snap to a real waterhole (W01 lake) within 1.5 km of the zone's point: the shore facing the zone
    let wx = z.waterhole.x, wz = z.waterhole.z, lake = false;
    const lakes = lakesInRect(wx - 1500, wz - 1500, wx + 1500, wz + 1500, seed);
    let ld = Infinity;
    for (const L of lakes) {
      const d = len2(L.x - z.waterhole.x, L.z - z.waterhole.z);
      if (d >= ld) continue;
      const tx = z.x - L.x, tz = z.z - L.z, tl = len2(tx, tz) || 1;
      ld = d;
      wx = L.x + (tx / tl) * (L.R + 25);
      wz = L.z + (tz / tl) * (L.R + 25);
      lake = true;
    }
    const q = ctx.quality.level === 'low' ? 0 : ctx.quality.level === 'medium' ? 1 : 2;
    const total = Math.min(z.count, CFG.waterhole.animals[q]);
    const ids: number[] = [];
    let animals = 0;
    const sp = z.species;
    const drinkN = Math.max(8, Math.round(total * 0.45));
    const add = (species: string, count: number, ax: number, az: number, path: number[] | null, k: number) => {
      const cy = ctx.terrain ? ctx.terrain.heightAt(ax - o.x, az - o.z) : 0;
      const id = A.addHerd!({ species: species as HerdSpecies, count, center: _c.set(ax - o.x, cy, az - o.z), radius: 18 + Math.sqrt(count) * 4, owner: 'savanna.waterhole', seed: ((z.x * 7 + z.z * 13 + k) >>> 0) ^ 0x5a7, path: path ?? undefined });
      if (id) {
        ids.push(id);
        animals += A.herdCount?.(id) ?? count;
      }
    };
    add(sp[0], drinkN, wx, wz, null, 0);
    // the arriving column: from the zone along its migration path to the (snapped) waterhole
    const rest = total - drinkN;
    if (rest >= 6 && sp.length > 1) {
      const path = z.path.slice(0, z.path.length - 2);
      path.push(wx, wz);
      add(sp[1], rest, z.path[0], z.path[1], path, 1);
    }
    if (!ids.length) return null;
    const g: Gathering = { key: `${Math.round(z.x)},${Math.round(z.z)}`, ids, x: wx, z: wz, animals, lake };
    this.gatherings.push(g);
    return g;
  }

  endGatherings(): void {
    const A = this.ctx.features.animals;
    for (const g of this.gatherings) for (const id of g.ids) A?.removeHerd?.(id);
    this.gatherings.length = 0;
  }

  fixedUpdate(dt: number): void {
    this.devils.fixedUpdate(dt);
    this.sweep(dt);
  }

  uiUpdate(realDt: number): void {
    this.soundTick(realDt);
    if (!this.search) return;
    const t0 = performance.now();
    try {
      while (performance.now() - t0 < 1.5) {
        const r = this.search.next();
        if (r.done) {
          this.search = null;
          if (r.value) this.ford = r.value;
          break;
        }
      }
    } catch (err) {
      this.search = null;
      reportError('[savanna] ford search failed', err);
    }
  }

  /** The roar of the nearest devil: louder within ~650 m, panned by the camera's right vector. */
  private soundTick(realDt: number): void {
    const ctx = this.ctx;
    const list = this.devils.list;
    if (!list.length || ctx.game.state !== 'driving') {
      this.sound.set(0, 0, 0.8, realDt);
      return;
    }
    const cam = ctx.engine.camera;
    const o = ctx.origin.offset;
    let best = Infinity, bx = 0, bz = 0, bk = 0;
    for (const d of list) {
      const dx = d.ax - o.x - cam.position.x, dz = d.az - o.z - cam.position.z;
      const dist = Math.max(0, len2(dx, dz) - d.R * 0.4);
      if (dist < best) {
        best = dist;
        bx = dx;
        bz = dz;
        bk = d.k;
      }
    }
    const f = Math.max(0, 1 - best / 650);
    const level = f * f * bk;
    const e = cam.matrixWorld.elements;
    const l = len2(bx, bz) || 1;
    const pan = best < 20 ? 0 : (bx * e[0] + bz * e[2]) / l;
    this.sound.set(level, pan, 0.6 + 0.6 * level, realDt);
  }

  // ─────────────────────────────── anchor / ford ───────────────────────────────

  /** The nearest savanna site to the focus (re-asked after 5 km of travel). */
  anchorNow(): { x: number; z: number } | null {
    const p = this.here();
    if (this.anchor && len2(p.x - this.anchorFrom.x, p.z - this.anchorFrom.z) < 5000) return this.anchor;
    this.anchorFrom.x = p.x;
    this.anchorFrom.z = p.z;
    if (savannaAt(p.x, p.z)) this.anchor = { x: p.x, z: p.z };
    else {
      const s = this.ctx.terrain?.findBiome?.(NAME, p.x, p.z);
      this.anchor = s ? { x: s.ax, z: s.az } : null;
    }
    return this.anchor;
  }

  /** Ford for the current anchor (starts the background search; null until found). */
  fordNow(sync = false): Ford | null {
    const a = this.anchorNow();
    if (!a) return null;
    if (this.ford && this.fordFor.x === a.x && this.fordFor.z === a.z) return this.ford;
    if (!this.search || this.fordFor.x !== a.x || this.fordFor.z !== a.z) {
      this.fordFor.x = a.x;
      this.fordFor.z = a.z;
      this.ford = null;
      this.search = this.findFord(a.x, a.z);
    }
    if (sync && this.search) {
      let n = 0;
      for (;;) {
        const r = this.search.next();
        if (r.done) {
          this.search = null;
          if (r.value) this.ford = r.value;
          break;
        }
        if (++n > 40000) break;
      }
    }
    return this.ford;
  }

  /** Spiral out from the anchor (150 m steps, ≤ 7 km) for a savanna river centreline; else the nearest waterhole. */
  private *findFord(ax: number, az: number): Generator<void, Ford | null, void> {
    const seed = CONFIG.game.seed;
    const step = 150;
    for (let ring = 0; ring * step <= 7000; ring++) {
      const n = Math.max(1, Math.round((ring * step * Math.PI * 2) / step));
      for (let k = 0; k < n; k++) {
        const a = (k / n) * Math.PI * 2;
        const x = ax + Math.cos(a) * ring * step;
        const z = az + Math.sin(a) * ring * step;
        sampleTerrain(x, z, INFO, seed);
        yield;
        if (INFO.river > 40 || !Number.isFinite(INFO.riverLevel) || INFO.coast < 400) continue;
        if (!savannaAt(x, z)) continue;
        // walk down the gradient of the river distance to the centreline, then the crossing direction = the gradient
        let fx = x, fz = z;
        for (let it = 0; it < 6; it++) {
          const d0 = INFO.river;
          sampleTerrain(fx + 8, fz, INFO, seed);
          const gx = INFO.river - d0;
          sampleTerrain(fx, fz + 8, INFO, seed);
          const gz = INFO.river - d0;
          const gl = Math.sqrt(gx * gx + gz * gz) || 1;
          fx -= (gx / gl) * d0 * 0.8;
          fz -= (gz / gl) * d0 * 0.8;
          sampleTerrain(fx, fz, INFO, seed);
        }
        sampleTerrain(fx + 10, fz, INFO, seed);
        const ex = INFO.river;
        sampleTerrain(fx - 10, fz, INFO, seed);
        const wx = INFO.river;
        sampleTerrain(fx, fz + 10, INFO, seed);
        const sz = INFO.river;
        sampleTerrain(fx, fz - 10, INFO, seed);
        const nz = INFO.river;
        let dx = ex - wx, dz = sz - nz;
        const dl = Math.sqrt(dx * dx + dz * dz);
        if (dl < 1e-3) {
          dx = 1;
          dz = 0;
        } else {
          dx /= dl;
          dz /= dl;
        }
        sampleTerrain(fx, fz, INFO, seed);
        return { x: fx, z: fz, dx, dz, kind: 'river', y: Number.isFinite(INFO.riverLevel) ? INFO.riverLevel : INFO.h };
      }
    }
    // no river: the nearest waterhole in the savanna, the column walks through its shallows
    const lakes = lakesInRect(ax - 8000, az - 8000, ax + 8000, az + 8000, seed);
    let best: Ford | null = null;
    let bd = Infinity;
    for (const L of lakes) {
      const d = len2(L.x - ax, L.z - az);
      if (d >= bd || !savannaAt(L.x, L.z)) continue;
      const dx = (L.x - ax) / (d || 1), dz = (L.z - az) / (d || 1);
      bd = d;
      best = { x: L.x - dx * L.R * 0.8, z: L.z - dz * L.R * 0.8, dx: -dz, dz: dx, kind: 'waterhole', y: L.level };
    }
    return best;
  }

  /** Nearest waterhole (lake) in the savanna around the anchor. */
  waterhole(): { x: number; z: number; r: number } | null {
    const a = this.anchorNow();
    if (!a) return null;
    const lakes = lakesInRect(a.x - 8000, a.z - 8000, a.x + 8000, a.z + 8000, CONFIG.game.seed);
    let best: { x: number; z: number; r: number } | null = null;
    let bd = Infinity;
    for (const L of lakes) {
      const d = len2(L.x - a.x, L.z - a.z);
      if (d < bd && savannaAt(L.x, L.z)) {
        bd = d;
        best = { x: L.x, z: L.z, r: L.R };
      }
    }
    return best;
  }

  /** Nearest Lion Rock site in the savanna (3×3 cells around the anchor / the focus). */
  lionRock(): { x: number; z: number; H: number; R: number; key: string } | null {
    const p = this.here();
    const a = savannaAt(p.x, p.z) ? p : this.anchorNow();
    if (!a) return null;
    const cell = SAVANNA.lion.cell;
    const ci = Math.floor(a.x / cell), cj = Math.floor(a.z / cell);
    let best: { x: number; z: number; H: number; R: number; key: string } | null = null;
    let bd = Infinity;
    for (let j = cj - 1; j <= cj + 1; j++) {
      for (let i = ci - 1; i <= ci + 1; i++) {
        const s = lionRockCell(i, j, CONFIG.game.seed);
        if (!s || !savannaAt(s.x, s.z)) continue;
        const d = len2(s.x - a.x, s.z - a.z);
        if (d < bd) {
          bd = d;
          best = { ...s, key: `${i},${j}` };
        }
      }
    }
    return best;
  }

  /** Nearest escarpment edge (ABSOLUTE point on the rim, facing out over the drop). */
  escarpment(): { x: number; z: number; heading: number } | null {
    const a = this.anchorNow();
    if (!a) return null;
    const E = SAVANNA.esc;
    const n = noiseFor(CONFIG.game.seed);
    let best: { x: number; z: number; heading: number } | null = null;
    let bd = Infinity;
    const ci = Math.floor(a.x / E.cell), cj = Math.floor(a.z / E.cell);
    for (let j = cj - 1; j <= cj + 1; j++) {
      for (let i = ci - 1; i <= ci + 1; i++) {
        // probe the cell's line centre: is there a step there, in the savanna?
        const px = (i + 0.5) * E.cell, pz = (j + 0.5) * E.cell;
        for (let s = 0; s < 9; s++) {
          const x = px + ((s % 3) - 1) * E.cell * 0.3;
          const z = pz + (Math.floor(s / 3) - 1) * E.cell * 0.3;
          if (escarpmentAt(x, z, CONFIG.game.seed, n) <= 0 || ESC.face < 0.3) continue;
          if (!savannaAt(x, z)) continue;
          const d = len2(x - a.x, z - a.z);
          if (d < bd) {
            bd = d;
            best = { x, z, heading: 0 };
          }
        }
      }
    }
    if (!best) return null;
    // the drop is toward −v: find it by probing around
    const h0 = escarpmentAt(best.x, best.z, CONFIG.game.seed, n);
    let bestH = 0, ba = 0;
    for (let k = 0; k < 8; k++) {
      const ang = (k / 8) * Math.PI * 2;
      const dh = h0 - escarpmentAt(best.x + Math.sin(ang) * 200, best.z - Math.cos(ang) * 200, CONFIG.game.seed, n);
      if (dh > bestH) {
        bestH = dh;
        ba = ang;
      }
    }
    // stand 160 m back on the high side, looking over the edge
    best.x -= Math.sin(ba) * 160;
    best.z += Math.cos(ba) * 160;
    best.heading = Math.round((ba * 180) / Math.PI);
    return best;
  }

  // ─────────────────────────────── dust devils ───────────────────────────────

  private autoDevils(dt: number): void {
    const ctx = this.ctx;
    this.autoT -= dt;
    if (this.autoT > 0) return;
    this.autoT = 4 + Math.random() * 6;
    const D = this.devils;
    const p = this.here();
    // drop the far ones
    for (let i = D.list.length - 1; i >= 0; i--) if (len2(D.list[i].ax - p.x, D.list[i].az - p.z) > 3500) D.list.splice(i, 1);
    if (!CFG.devil.auto) return;
    const h = ctx.env.clockHours ?? 12;
    const k = ctx.env.weather?.kind ?? 'clear';
    if (h < CFG.devil.hours[0] || h > CFG.devil.hours[1] || (k !== 'clear' && k !== 'fewClouds')) return;
    const max = ctx.quality.level === 'low' ? 2 : CFG.devil.autoMax;
    if (D.list.length >= max) return;
    const a = Math.random() * Math.PI * 2;
    const r = 500 + Math.random() * 1000;
    const x = p.x + Math.cos(a) * r, z = p.z + Math.sin(a) * r;
    if (!savannaAt(x, z)) return;
    const wa = Math.random() * Math.PI * 2;
    D.spawn(x, z, Math.cos(wa), Math.sin(wa));
  }

  /** `dustdevil`: one big devil `ahead` m in front, drifting back toward you. */
  devilAhead(ahead = 300): string {
    const ctx = this.ctx;
    const f = ctx.control?.active?.focus ?? ctx.engine.camera.position;
    const dir = _p.set(0, 0, -1).applyQuaternion(ctx.engine.camera.quaternion);
    dir.y = 0;
    if (dir.lengthSq() < 1e-4) dir.set(0, 0, -1);
    dir.normalize();
    const o = ctx.origin.offset;
    const x = f.x + o.x + dir.x * ahead, z = f.z + o.z + dir.z * ahead;
    const d = this.devils.spawn(x, z, -dir.x, -dir.z, true);
    if (!d) return 'error: no dust devil';
    d.life = Math.max(d.life, 120);
    ctx.events.emit('perf.prewarm', { key: 'savanna.devil' });
    return `dust devil ${Math.round(d.H)} m tall ${Math.round(ahead)} m ahead, drifting toward you at ${Math.round(len2(d.vx, d.vz))} m/s (${this.devils.list.length} live)`;
  }

  // ─────────────────────────────── the great crossing ───────────────────────────────

  private autoCrossing(): void {
    if (this.crossing || this.gameMin < CFG.crossing.everyMin) return;
    const F = this.fordNow();
    if (!F) return;
    const p = this.here();
    if (len2(F.x - p.x, F.z - p.z) > CFG.crossing.near) return;
    this.gameMin = 0;
    this.startCrossing();
  }

  startCrossing(): string {
    const ctx = this.ctx;
    const A = ctx.features.animals;
    if (!A?.addHerd) return 'error: no animals (C05 is off)';
    const F = this.fordNow(true);
    if (!F) return 'error: no savanna ford or waterhole found near you';
    this.endCrossing();
    const C = CFG.crossing;
    const o = ctx.origin.offset;
    // ABSOLUTE path: approach from the far side, through the ford, out the other bank (a slight dogleg = a column)
    const lx = -F.dz, lz = F.dx;
    const path = [
      F.x - F.dx * C.approach + lx * 120, F.z - F.dz * C.approach + lz * 120,
      F.x - F.dx * C.approach * 0.45 + lx * 40, F.z - F.dz * C.approach * 0.45 + lz * 40,
      F.x - F.dx * 30, F.z - F.dz * 30,
      F.x + F.dx * 40, F.z + F.dz * 40,
      F.x + F.dx * C.exit * 0.5 - lx * 60, F.z + F.dz * C.exit * 0.5 - lz * 60,
      F.x + F.dx * C.exit - lx * 150, F.z + F.dz * C.exit - lz * 150,
    ];
    const ids: number[] = [];
    let total = 0;
    C.herds.forEach(([sp, count], k) => {
      const back = C.approach + k * C.spacing;
      const ax = F.x - F.dx * back + lx * 120, az = F.z - F.dz * back + lz * 120;
      const cy = ctx.terrain ? ctx.terrain.heightAt(ax - o.x, az - o.z) : 0;
      const id = A.addHerd!({ species: sp as HerdSpecies, count, center: new THREE.Vector3(ax - o.x, cy, az - o.z), radius: 30 + Math.sqrt(count) * 4, owner: 'savanna.crossing', seed: (this.crossings * 31 + k) >>> 0, path: [ax, az, ...path] });
      if (id) {
        ids.push(id);
        total += A.herdCount?.(id) ?? count;
      }
    });
    if (!ids.length) return 'error: the animal budget is full (cleanup first)';
    this.crossing = { ids, ford: F, t: 0, total };
    this.crossings++;
    ctx.events.emit('toast', { text: `🦓 The great crossing: ${total} animals heading for the ${F.kind === 'river' ? 'ford' : 'waterhole'}`, ms: 3600 });
    const p = this.here();
    return `crossing: ${total} animals in ${ids.length} herds → the ${F.kind === 'river' ? 'river ford' : 'waterhole'} at ${Math.round(F.x)} ${Math.round(F.z)} (absolute, ${km(len2(F.x - p.x, F.z - p.z))} from you, ~${Math.round(C.approach / 3)} s to reach it; target ford)`;
  }

  endCrossing(): void {
    const c = this.crossing;
    if (!c) return;
    const A = this.ctx.features.animals;
    for (const id of c.ids) A?.removeHerd?.(id);
    this.crossing = null;
    this.atFord = false;
  }

  private crossingTick(dt: number): void {
    const c = this.crossing;
    if (!c) return;
    c.t += dt;
    const A = this.ctx.features.animals;
    let alive = 0;
    for (const id of c.ids) alive += A?.herdCount?.(id) ?? 0;
    if (!alive || c.t > CFG.crossing.approach / 2.5 + CFG.crossing.exit / 2.5 + CFG.crossing.keepS) {
      this.endCrossing();
      return;
    }
    // is the column in the ford? (4 Hz: herds() builds a fresh list)
    this.atFordT -= dt;
    if (this.atFordT > 0 || !A?.herds) return;
    this.atFordT = 0.25;
    const F = c.ford;
    let close = false;
    for (const h of A.herds()) if (h.owner === 'savanna.crossing' && len2(h.ax - F.x, h.az - F.z) < 90) close = true;
    this.atFord = close;
  }

  private atFord = false;
  private atFordT = 0;
  private sweepBall: InstanceType<typeof RAPIER.Ball> | null = null;
  private readonly sweepHits: number[] = [];
  private readonly sweepVisit = (col: { parent(): { handle: number; isDynamic(): boolean } | null }): boolean => {
    const b = col.parent();
    if (b && b.isDynamic() && this.sweepHits.length < 16 && !this.sweepHits.includes(b.handle)) this.sweepHits.push(b.handle);
    return true;
  };

  /** While the column wades through, whatever stands in the ford (your car, parked cars, wrecks, debris) is swept along. */
  private sweep(dt: number): void {
    const c = this.crossing;
    if (!c || !this.atFord) return;
    const ctx = this.ctx;
    const F = c.ford;
    const o = ctx.origin.offset;
    const lx = F.x - o.x, lz = F.z - o.z;
    const f = ctx.control?.active?.focus ?? ctx.engine.camera.position;
    if (len2(f.x - lx, f.z - lz) > 800) return;
    const R = CFG.crossing.sweepR;
    if (!this.sweepBall) this.sweepBall = new RAPIER.Ball(R);
    ctx.physicsBudget?.thawNear?.(lx, F.y + 2, lz, R);
    this.sweepHits.length = 0;
    _qp.x = lx;
    _qp.y = F.y + 2;
    _qp.z = lz;
    try {
      ctx.physics.world.intersectionsWithShape(_qp, _qr, this.sweepBall, this.sweepVisit, undefined, SWEEP_GROUPS);
    } catch (err) {
      reportError('[savanna] ford sweep query failed', err);
      return;
    }
    for (const h of this.sweepHits) {
      const b = ctx.physics.world.getRigidBody(h);
      if (!b || !b.isDynamic()) continue;
      const m = b.mass();
      if (!(m > 0) || m > 40000) continue;
      _imp.set(F.dx * CFG.crossing.sweep * m * dt, 0.4 * m * dt, F.dz * CFG.crossing.sweep * m * dt);
      b.applyImpulse(_imp, true);
    }
  }

  // ─────────────────────────────── Lion Rock ───────────────────────────────

  private lionBoulder() {
    const B = this.ctx.features.boulder;
    if (!B || !this.lionId) return null;
    return B.list.find((b) => b.id === this.lionId) ?? null;
  }

  private lionT = 0;
  private lionTick(): void {
    if (++this.lionT % 30) return;
    const B = this.ctx.features.boulder;
    if (!B) return;
    const s = this.lionRock();
    if (!s || this.lionKey === s.key) return;
    const p = this.here();
    if (len2(s.x - p.x, s.z - p.z) > CFG.lion.spawnWithin) return;
    this.placeLion(s);
  }

  /** The Y03 boulder balanced on the shoulder of Lion Rock (35 % out from the summit, the side facing the plain). */
  placeLion(s: { x: number; z: number; R: number; key: string }): boolean {
    const B = this.ctx.features.boulder;
    if (!B) return false;
    const old = this.lionBoulder();
    if (old && old.mode === 'waiting') return true;
    const a = ((s.x * 0.37 + s.z * 0.61) % 6.28) + 0.5;
    const b = B.spawn({ where: 'at', ax: s.x + Math.cos(a) * s.R * 0.3, az: s.z + Math.sin(a) * s.R * 0.3, radius: CFG.lion.radius });
    if (!b) return false;
    b.name = 'Lion Rock boulder';
    this.lionKey = s.key;
    this.lionId = b.id;
    return true;
  }

  releaseLion(why: string): string {
    const B = this.ctx.features.boulder;
    const b = this.lionBoulder();
    if (!B || !b) return 'error: no boulder on Lion Rock (lionrock go first)';
    if (b.mode !== 'waiting' && b.mode !== 'pending') return 'error: the Lion Rock boulder is already rolling';
    B.release(b);
    this.lionReleased++;
    this.ctx.events.emit('toast', { text: why === 'hit' ? '🦁 You knocked the boulder off Lion Rock!' : '🦁 The Lion Rock boulder lets go', ms: 2600 });
    return 'the Lion Rock boulder is rolling';
  }

  status(): Record<string, unknown> {
    const p = this.here();
    const F = this.ford;
    const lion = this.lionBoulder();
    return {
      near: this.near,
      here: savannaAt(p.x, p.z),
      devils: this.devils.list.length,
      lifted: this.devils.lifted,
      liftedMax: this.devils.liftedMax,
      ford: F ? { x: Math.round(F.x), z: Math.round(F.z), kind: F.kind, dist: Math.round(len2(F.x - p.x, F.z - p.z)) } : this.search ? 'searching' : null,
      crossing: this.crossing ? { animals: this.crossing.total, t: Math.round(this.crossing.t) } : null,
      crossings: this.crossings,
      nextCrossingMin: Math.max(0, Math.round(CFG.crossing.everyMin - this.gameMin)),
      lion: lion ? lion.mode : null,
      lionReleased: this.lionReleased,
      grabs: this.devils.grabs,
      waterholes: this.gatherings.map((g) => ({ x: Math.round(g.x), z: Math.round(g.z), animals: g.animals, lake: g.lake, dist: Math.round(len2(g.x - p.x, g.z - p.z)) })),
    };
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    this.endCrossing();
    this.endGatherings();
    this.devils.dispose();
    this.sound.dispose();
  }
}

let sys: Savanna | null = null;

registerFeature({
  name: NAME,
  ids: ['B07'],
  slot: 'preVehicle',
  create: (ctx) => (sys = new Savanna(ctx)),
});

// ─────────────────────────────── commands ───────────────────────────────

function go(ctx: GameContext, x: number, z: number, agl: number, heading: number, what: string): string {
  const r = ctx.commands.exec(`teleport at ${Math.round(x)} ${Math.round(z)} agl ${agl} heading ${Math.round(heading)}`);
  return r.startsWith('error') ? r : `${what} · ${r}`;
}

function savannaCmd(args: string[], _raw: string, ctx: GameContext): string {
  const S = sys;
  if (!S) return 'error: savanna is off';
  const sub = args[0] ?? 'status';
  if (sub === 'status') return JSON.stringify(S.status());
  if (sub === 'go') return ctx.commands.exec(`biome go savanna ${args.slice(1).join(' ')}`.trim());
  if (sub === 'ford') {
    const F = S.fordNow(true);
    if (!F) return 'error: no ford found near the savanna';
    return go(ctx, F.x - F.dx * 220, F.z - F.dz * 220, Number(args[1]) || 2, headingOf(F.dx, F.dz), `the ${F.kind === 'river' ? 'river ford' : 'waterhole crossing'}`);
  }
  if (sub === 'waterhole') {
    const w = S.waterhole();
    if (!w) return 'error: no waterhole in the savanna near you';
    return go(ctx, w.x - w.r - 120, w.z, Number(args[1]) || 2, 90, 'waterhole');
  }
  if (sub === 'escarpment') {
    const e = S.escarpment();
    if (!e) return 'error: no escarpment near the savanna';
    return go(ctx, e.x, e.z, Number(args[1]) || 2, e.heading, 'the escarpment rim (300 m drop ahead)');
  }
  if (sub === 'devils' || sub === 'clear') {
    S.devils.clear();
    return 'dust devils cleared';
  }
  if (sub === 'zones' || sub === 'herds') {
    // herd zones (def herdZonesInRect) within 6 km of the savanna site near you; `herds` gathers the nearest one now
    const a = S.anchorNow();
    if (!a) return 'error: no savanna near you';
    herdZonesInRect(a.x - 6000, a.z - 6000, a.x + 6000, a.z + 6000, CONFIG.game.seed, ZONES);
    const list = ZONES.filter((z) => savannaAt(z.waterhole.x, z.waterhole.z) && len2(z.waterhole.x - a.x, z.waterhole.z - a.z) < 6000).sort((u, v) => len2(u.waterhole.x - a.x, u.waterhole.z - a.z) - len2(v.waterhole.x - a.x, v.waterhole.z - a.z));
    if (sub === 'zones') return list.length ? `${list.length} herd zones within 6 km: ${list.slice(0, 6).map((z) => `${z.count} ${z.species.join('/')} → waterhole ${Math.round(z.waterhole.x)} ${Math.round(z.waterhole.z)}`).join(' · ')}` : 'no herd zone within 6 km';
    if (!list.length) return 'error: no herd zone within 6 km';
    if (S.gatherings.length >= CFG.waterhole.max) S.endGatherings();
    const g = S.gather(list[0]);
    if (!g) return 'error: no animals (C05 off or its budget is full)';
    return go(ctx, g.x - 160, g.z - 160, Number(args[1]) || 2, headingOf(160, 160), `${g.animals} animals gathering at the ${g.lake ? 'waterhole' : 'drinking spot'}`);
  }
  return 'error: savanna [status] | go [agl N] [jet|car] | ford [agl] | waterhole | escarpment | zones | herds [agl] | clear';
}

registerAgentCommand('savanna', savannaCmd, 'savanna [status] · {near, devils, lifted, grabs, ford, crossing, lion, waterholes} · savanna go [agl N] [jet|car] · savanna ford | waterhole | escarpment (teleports there) · savanna zones (herd zones within 6 km) · savanna herds [agl] (gather the nearest zone at its waterhole now + go there) · savanna clear (dust devils)', { feature: NAME });

registerAgentCommand(
  'crossing',
  (args) => {
    if (!sys) return 'error: savanna is off';
    if (args[0] === 'stop' || args[0] === 'end') {
      sys.endCrossing();
      return 'crossing ended';
    }
    return sys.startCrossing();
  },
  'crossing · the great migration starts NOW: 300–500 savanna animals walk in a long column to the river ford (or a waterhole) near you and cross it; a car in the ford gets swept, a bomb on the bank splits the column (`target ford`) · crossing stop',
  { feature: NAME },
);

registerAgentCommand(
  'dustdevil',
  (args) => {
    if (!sys) return 'error: savanna is off';
    if (args[0] === 'clear') {
      sys.devils.clear();
      return 'dust devils cleared';
    }
    const n = Number(args[0]);
    return sys.devilAhead(Number.isFinite(n) && n > 0 ? n : 300);
  },
  'dustdevil [ahead m = 300] · a 300 m spinning dust column in front of you, drifting back toward you: it lifts cars 2–6 m and spins them (works anywhere) · dustdevil clear',
  { feature: NAME, aliases: ['dustdevils'] },
);

registerAgentCommand(
  'lionrock',
  (args, _raw, ctx) => {
    const S = sys;
    if (!S) return 'error: savanna is off';
    const s = S.lionRock();
    if (!s) return 'error: no Lion Rock near the savanna';
    if (args[0] === 'release' || args[0] === 'push') return S.releaseLion('command');
    S.placeLion(s);
    // look at the rock from 500 m out on the plain, 60 m up
    const a = ((s.x * 0.37 + s.z * 0.61) % 6.28) + 0.5;
    const x = s.x + Math.cos(a) * 520, z = s.z + Math.sin(a) * 520;
    return go(ctx, x, z, Number(args[1]) || 2, headingOf(s.x - x, s.z - z), `Lion Rock (${Math.round(s.H)} m granite dome, a boulder balanced on its shoulder: shoot it, ram it or lionrock release)`);
  },
  'lionrock [go] · teleports to Lion Rock (a 140 m granite kopje) with a giant boulder balanced on its shoulder: hit it with anything and it rolls off across the plain · lionrock release',
  { feature: NAME },
);

registerTargetProvider((words) => {
  const S = sys;
  if (!S) return null;
  const w = words.join(' ');
  if (/\b(ford|crossing)\b/.test(w)) {
    const F = S.fordNow(true);
    return F ? { x: F.x, z: F.z, name: 'the ford' } : null;
  }
  if (/\b(lion ?rock)\b/.test(w)) {
    const s = S.lionRock();
    return s ? { x: s.x, z: s.z, name: 'Lion Rock' } : null;
  }
  if (/\bwaterhole\b/.test(w)) {
    const h = S.waterhole();
    return h ? { x: h.x, z: h.z, name: 'the waterhole' } : null;
  }
  return null;
});

registerAgentState(NAME, () => sys?.status() ?? { near: false });

// ─────────────────────────────── Teleport → places ───────────────────────────────

let placeCache: { x: number; z: number; t: number; list: PlaceDef[] } | null = null;
registerPlace(
  Object.assign(
    (ctx: GameContext): PlaceDef[] => {
      const S = sys;
      if (!S || !ctx.origin) return [];
      const a = S.anchorNow();
      if (!a) return [];
      const now = performance.now();
      if (placeCache && placeCache.list.length && placeCache.x === a.x && placeCache.z === a.z && now - placeCache.t < 20000) return placeCache.list;
      const out: PlaceDef[] = [];
      const F = S.fordNow();
      if (F) out.push({ id: 'savanna.ford', name: 'The Ford', icon: '🦓', category: 'biome', feature: NAME, ax: F.x - F.dx * 220, az: F.z - F.dz * 220, ring: 1, blurb: 'the river ford of the great crossing (crossing)', arrive: { agl: 2, heading: headingOf(F.dx, F.dz) } });
      const w = S.waterhole();
      if (w) out.push({ id: 'savanna.waterhole', name: 'Waterhole', icon: '💧', category: 'biome', feature: NAME, ax: w.x - w.r - 120, az: w.z, ring: 1, blurb: 'muddy water, herds gathering', arrive: { agl: 2, heading: 90 } });
      const l = S.lionRock();
      if (l) {
        const ang = ((l.x * 0.37 + l.z * 0.61) % 6.28) + 0.5;
        const x = l.x + Math.cos(ang) * 520, z = l.z + Math.sin(ang) * 520;
        out.push({ id: 'savanna.lionrock', name: 'Lion Rock', icon: '🦁', category: 'biome', feature: NAME, ax: x, az: z, ring: 1, blurb: '140 m granite kopje, a boulder balanced on top (lionrock)', arrive: { agl: 2, heading: headingOf(l.x - x, l.z - z) } });
      }
      const e = S.escarpment();
      if (e) out.push({ id: 'savanna.escarpment', name: 'Escarpment', icon: '🏞️', category: 'biome', feature: NAME, ax: e.x, az: e.z, ring: 1, blurb: 'a 300 m wall across the plain', arrive: { agl: 2, heading: e.heading } });
      placeCache = { x: a.x, z: a.z, t: now, list: out };
      return out;
    },
    { feature: NAME },
  ),
);

// ─────────────────────────────── God menu + Codex ───────────────────────────────

const run = (cmd: string) => () => {
  const ctx = sys ? (sys as unknown as { ctx: GameContext }).ctx : null;
  if (!ctx) return;
  const r = ctx.commands.run(cmd);
  if (typeof r === 'string' && r.startsWith('error')) ctx.events.emit('toast', { text: r.slice(7), ms: 2600 });
};
registerGodItem({ id: 'savanna.crossing', tab: 'world', section: 'Savanna', label: 'Start the great crossing', icon: '🦓', feature: NAME, kind: 'button', onPress: run('crossing'), command: 'crossing' });
registerGodItem({ id: 'savanna.devil', tab: 'world', section: 'Savanna', label: 'Dust devil ahead', icon: '🌪️', feature: NAME, kind: 'button', onPress: run('dustdevil'), command: 'dustdevil' });
registerGodItem({ id: 'savanna.lion', tab: 'world', section: 'Savanna', label: 'Lion Rock (balanced boulder)', icon: '🦁', feature: NAME, kind: 'button', onPress: run('lionrock'), command: 'lionrock' });
registerGodItem({ id: 'savanna.ford', tab: 'world', section: 'Savanna', label: 'Go to the ford', icon: '🌊', feature: NAME, kind: 'button', onPress: run('savanna ford'), command: 'savanna ford' });
registerGodItem({ id: 'savanna.herds', tab: 'world', section: 'Savanna', label: 'Herds at the waterhole', icon: '🦬', feature: NAME, kind: 'button', onPress: run('savanna herds 40'), command: 'savanna herds 40' });

registerCodex({
  id: 'B07',
  title: 'Savanna',
  pitch: 'Endless gold grass, giant sunsets, herds to stampede and dust devils to drive into.',
  category: 'Biomes',
  feature: NAME,
  controls: {
    pc: 'No new keys. Tab → Teleport → Biomes → Savanna, or Places → The Ford / Waterhole / Lion Rock / Escarpment. Tab → World → Savanna: crossing, dust devil.',
    pad: 'GOD → Teleport → Places → The Ford. GOD → World → Savanna.',
    phone: '☰ GOD → Teleport → Places → The Ford. ☰ GOD → World → Savanna.',
  },
  tryIt: 'time 17:30; weather clear; savanna ford; crossing; wait 2; fly hammerhead agl 60 speed 160 target ford',
});
