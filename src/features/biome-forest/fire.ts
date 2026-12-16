import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { CFG } from './config';
import type { Lookouts } from './lookouts';

/**
 * B03 · the forest's side of a wildfire. D05 (`ctx.fire`, src/features/wildfire) IS the fire: it spreads cell by cell
 * through the trees, chars them (`terrain.charTrees` / `fuelNear` / `fieldFuel`), draws the flames, the smoke columns
 * and the embers. This layer adds what only the forest knows:
 *  - `front()` (`forest fire [width]`): a line of D05 ignitions across the view.
 *  - Lookout towers: a D05 fire at a tower's legs chars it black, then it buckles toward the flames (`lookout.burnS`).
 *  - BURNING TREES COME DOWN: at the nearest fires (D05's 1 Hz `wildfire.cluster` reports) every so often a tall tree
 *    in a hot cell topples, charred, outward from the fire's heart and bent downwind. Where its crown lands it throws
 *    sparks and ash, crushes what is there (D01 'crush': cars, people, more trees) and lights a SPOT FIRE: the fire
 *    jumps the roads and rivers its front alone can't cross.
 * Without D05 (`?no=wildfire`) only the lookouts' own D01 path remains (`forest fire` says so). Pending crowns are
 * ABSOLUTE (nothing to shift); everything else is read live.
 */

interface Drop {
  on: boolean;
  /** Game seconds until the crown hits the ground. */
  t: number;
  /** Landing point (ABSOLUTE x/z) and the tree's height (m). */
  ax: number;
  az: number;
  h: number;
}

const MAX_DROPS = 8;
/** Around a lookout's legs: its own 16 m cell and the four next to it. */
const RING_X = [0, 1, -1, 0, 0];
const RING_Z = [0, 0, 0, 1, -1];
const UP = new THREE.Vector3(0, 1, 0);
const _p = new THREE.Vector3();
const _b = new THREE.Vector3();
const _c = new THREE.Vector3();

export class ForestFire {
  private offs: (() => void)[] = [];
  private drops: Drop[] = [];
  private fellT = 0;
  private heatT = 0;
  readonly stats = { fronts: 0, felled: 0, spots: 0, lookouts: 0 };

  constructor(private ctx: GameContext, private lookouts: Lookouts) {
    for (let i = 0; i < MAX_DROPS; i++) this.drops.push({ on: false, t: 0, ax: 0, az: 0, h: 0 });
  }

  build(): void {
    // position is LOCAL and REUSED by D05: read it right here
    this.offs.push(this.ctx.events.on('wildfire.cluster', (e) => this.onCluster(e.position, e.intensity, e.cells, e.distance)));
  }

  /** D05 is running (false with `?no=wildfire`). */
  get live(): boolean {
    return !!this.ctx.fire;
  }

  // ─────────────────────────────── `forest fire` ───────────────────────────────

  /**
   * A D05 fire front `width` m wide, `ahead` m in front of a LOCAL point along (dx, dz): ignition points every
   * `fire.frontStep` m. Returns the points lit (0 = no D05). Roads, water and rock in the line simply don't catch.
   */
  front(x: number, y: number, z: number, dx: number, dz: number, ahead: number, width: number): number {
    const fire = this.ctx.fire;
    if (!fire) return 0;
    const F = CFG.fire;
    const l = Math.sqrt(dx * dx + dz * dz) || 1;
    dx /= l;
    dz /= l;
    const n = Math.max(2, Math.round(width / Math.max(4, F.frontStep)) + 1);
    for (let i = 0; i < n; i++) {
      const t = (i / (n - 1) - 0.5) * width;
      fire.ignite(_p.set(x + dx * ahead - dz * t, y, z + dz * ahead + dx * t), F.frontR, F.frontI);
    }
    this.stats.fronts++;
    return n;
  }

  // ─────────────────────────────── burning trees come down ───────────────────────────────

  private onCluster(pos: THREE.Vector3, intensity: number, cells: number, distance: number): void {
    const fire = this.ctx.fire;
    const F = CFG.fire;
    if (!fire || !this.ctx.terrain?.blastTrees || this.fellT > 0) return;
    if (distance > F.fellRange || cells < F.fellMinCells) return;
    if (Math.random() > F.fellChance * Math.min(1, cells / 8) * Math.min(1, 0.4 + intensity)) return;
    // a hot spot inside the cluster (≈ 9 √cells m across for 16 m cells)
    const r = Math.min(260, 9 * Math.sqrt(cells)) * 0.85;
    const cx = pos.x, cy = pos.y, cz = pos.z;
    for (let k = 0; k < 4; k++) {
      const a = Math.random() * Math.PI * 2;
      const d = Math.sqrt(Math.random()) * r;
      const px = cx + Math.cos(a) * d, pz = cz + Math.sin(a) * d;
      if (fire.at(px, pz) < F.fellHeat) continue;
      if (this.topple(px, cy, pz, cx, cz)) {
        this.fellT = F.fellEvery;
        return;
      }
    }
  }

  /** Bring the tallest tree at a burning LOCAL point down, outward from the fire's heart (cx, cz). */
  private topple(px: number, py: number, pz: number, cx: number, cz: number): boolean {
    const ctx = this.ctx;
    const T = ctx.terrain;
    if (!T?.blastTrees) return false;
    const F = CFG.fire;
    // the tallest standing pine / round tree there (base + height); biome trees (oaks, birches) only go with it
    let h = T.treesNear?.(_c.set(px, py, pz), F.fellPick, _b) ?? 0;
    if (h < F.fellMinH) {
      h = 0;
      let gy = py;
      try {
        gy = ctx.world.groundHeightAt(px, pz);
      } catch {
        /* keep the cluster's level */
      }
      _b.set(px, Number.isFinite(gy) ? gy : py, pz);
    }
    // outward from the heart of the fire, bent downwind, ±17°
    let dx = _b.x - cx;
    let dz = _b.z - cz;
    let l = Math.sqrt(dx * dx + dz * dz);
    if (l < 1) {
      const a = Math.random() * Math.PI * 2;
      dx = Math.cos(a);
      dz = Math.sin(a);
      l = 1;
    }
    dx /= l;
    dz /= l;
    const w = ctx.env.wind;
    if (w) {
      dx += w.x * F.fellWind;
      dz += w.z * F.fellWind;
    }
    const j = (Math.random() - 0.5) * 0.6;
    const cs = Math.cos(j), sn = Math.sin(j);
    let fx = dx * cs - dz * sn;
    let fz = dx * sn + dz * cs;
    l = Math.sqrt(fx * fx + fz * fz) || 1;
    fx /= l;
    fz /= l;
    // the blow comes from just behind the trunk: the tree (and maybe a neighbour) goes over the way we picked
    const n = T.blastTrees(_c.set(_b.x - fx * 1.2, _b.y, _b.z - fz * 1.2), F.fellR);
    if (!n) return false;
    this.stats.felled += n;
    ctx.fx.sparks(_c.set(_b.x, _b.y + Math.max(4, h * 0.55), _b.z), UP, 0.9);
    if (h > 0) this.queueDrop(_b.x + fx * h * 0.72, _b.z + fz * h * 0.72, h);
    return true;
  }

  private queueDrop(x: number, z: number, h: number): void {
    const off = this.ctx.origin.offset;
    for (const d of this.drops) {
      if (d.on) continue;
      d.on = true;
      // the scatter's topple (θ'' = 1.5 g / L · sin θ from a shove) lands a 20 m pine in ~1.6 s
      d.t = 1.05 + 0.028 * h;
      d.ax = x + off.x;
      d.az = z + off.z;
      d.h = h;
      return;
    }
  }

  /** A burning crown hits the ground: sparks + ash, a crush, and the fire jumps there. */
  private land(d: Drop): void {
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    const x = d.ax - off.x;
    const z = d.az - off.z;
    let y = 0;
    try {
      y = ctx.world.groundHeightAt(x, z);
    } catch {
      /* 0 */
    }
    if (!Number.isFinite(y)) y = 0;
    const k = Math.min(1.6, 0.6 + d.h / 25);
    ctx.fx.sparks(_p.set(x, y + 1.2, z), UP, 1.3 * k);
    ctx.fx.dust(_p.set(x, y + 0.5, z), 0.9 * k, 0x3b3430);
    ctx.damage?.apply({ position: _p.set(x, y + 1, z), radius: 3, impulse: 900 * k, damage: 40 * k, kind: 'crush', source: 'forest.burningTree' });
    const fire = ctx.fire;
    if (fire && fire.at(x, z) <= 0) {
      fire.ignite(_p.set(x, y, z), CFG.fire.spotR, CFG.fire.spotI);
      this.stats.spots++;
    }
  }

  // ─────────────────────────────── per frame ───────────────────────────────

  update(dt: number): void {
    if (this.fellT > 0) this.fellT -= dt;
    for (const d of this.drops) {
      if (!d.on) continue;
      d.t -= dt;
      if (d.t > 0) continue;
      d.on = false;
      this.land(d);
    }
    this.heatT -= dt;
    if (this.heatT <= 0) {
      const step = Math.max(0.1, CFG.fire.lookoutCheckS);
      this.heatT = step;
      this.heatLookouts(step);
    }
  }

  /** A D05 fire at a standing tower's legs heats it (Lookouts.heat: chars, then buckles toward the flames). */
  private heatLookouts(step: number): void {
    const fire = this.ctx.fire;
    if (!fire) return;
    const off = this.ctx.origin.offset;
    const L = this.lookouts;
    for (const t of L.loaded) {
      if (L.isDown(t.site.key)) continue;
      const x = t.site.x - off.x;
      const z = t.site.z - off.z;
      let best = 0;
      let bx = x, bz = z;
      for (let k = 0; k < RING_X.length; k++) {
        const px = x + RING_X[k] * 12, pz = z + RING_Z[k] * 12;
        const I = fire.at(px, pz);
        if (I > best) {
          best = I;
          bx = px;
          bz = pz;
        }
      }
      if (best <= 0.05) continue;
      const r = Math.sqrt((bx - x) ** 2 + (bz - z) ** 2) + 1;
      L.heat(_p.set(bx, t.site.y, bz), r, step * (0.5 + best));
      if (L.isDown(t.site.key)) this.stats.lookouts++;
    }
  }

  /** World restore: D05 puts its own fires out; the crowns still in the air land nowhere. */
  clear(): void {
    for (const d of this.drops) d.on = false;
    this.fellT = 0;
  }

  dispose(): void {
    for (const f of this.offs) f();
    this.offs.length = 0;
    this.clear();
  }
}
