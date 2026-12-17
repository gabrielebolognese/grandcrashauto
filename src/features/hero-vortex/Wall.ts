import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import { len2 } from '../../core/math';
import type { GameContext } from '../../game/contracts';
import { CityDamage } from '../citydamage/CityDamage';
import type { DamageInput } from '../damage/types';
import { VX } from './config';

const LOTS = 24;
const _p = new THREE.Vector3();
const _v = new THREE.Vector3();

/**
 * T8-N08 · the wall: every 0.25 s the lots whose footprint the funnel touches take D01 'impact' at the contact arc
 * (3 heights: D02 facades shred into debris the capture then lifts), their windows burst with the shards thrown along
 * the spin (into the funnel), and a tower the base keeps crossing for > 3 s comes down (D02 collapse → D03 topple).
 * Trees in the base radius are blasted flat, the ground gets a dirt scour mark every 10 m of travel.
 */
export class Wall {
  private tick = 0;
  private treeT = 0;
  private readonly lastScour = new THREE.Vector3(1e9, 0, 1e9);
  // the lots seen this tick (forEachSection callback writes here: no closure per call)
  private nSeen = 0;
  private readonly seenSet: string[] = new Array(LOTS).fill('');
  private readonly seenId = new Float64Array(LOTS);
  // linger timers (set name + id → seconds under the base)
  private readonly lingSet: string[] = new Array(LOTS).fill('');
  private readonly lingId = new Float64Array(LOTS).fill(-1);
  private readonly lingT = new Float32Array(LOTS);
  private readonly lingStamp = new Float32Array(LOTS);
  private clock = 0;
  private readonly dmg: DamageInput = { position: new THREE.Vector3(), radius: 6, impulse: 14, kind: 'impact', source: 'hero.vortex', damage: 55, falloff: 'smooth' };
  stats = { hits: 0, glass: 0, collapses: 0, trees: 0 };

  constructor(private ctx: GameContext) {}

  private readonly onSection = (set: string, lotId: number): void => {
    for (let i = 0; i < this.nSeen; i++) if (this.seenId[i] === lotId && this.seenSet[i] === set) return;
    if (this.nSeen >= LOTS) return;
    this.seenSet[this.nSeen] = set;
    this.seenId[this.nSeen] = lotId;
    this.nSeen++;
  };

  /**
   * Fixed step. (base) LOCAL ground point of the axis, r = funnel radius at the base… r0 = its scale (radius at the
   * top ≈ r0), H = height, spin ±1, sizeK = size multiplier (damage), moved = metres travelled this step.
   */
  step(dt: number, base: THREE.Vector3, r0: number, H: number, spin: number, sizeK: number): void {
    const ctx = this.ctx;
    this.clock += dt;
    this.tick -= dt;
    // scour + trees ride the base
    if (len2(base.x - this.lastScour.x, base.z - this.lastScour.z) > VX.scourEvery) {
      this.lastScour.copy(base);
      try {
        ctx.craters?.mark(base, r0 * 0.3, 'dirt', 90);
      } catch {
        /* d04 */
      }
    }
    this.treeT -= dt;
    if (this.treeT <= 0) {
      this.treeT = 0.5;
      try {
        this.stats.trees += ctx.terrain?.blastTrees?.(base, r0 * 0.75) ?? 0;
      } catch {
        /* terrain */
      }
    }
    if (this.tick > 0) return;
    this.tick = VX.wallS;
    const cd = ctx.features.citydamage;
    if (!(cd instanceof CityDamage)) return;
    this.nSeen = 0;
    const reach = r0 * 1.15;
    try {
      cd.forEachSection(base, reach + 30, this.onSection);
    } catch (err) {
      reportError('[heroVortex] wall scan failed', err);
      return;
    }
    const off = ctx.origin.offset;
    for (let k = 0; k < this.nSeen; k++) {
      const lot = cd.lotOf(this.seenSet[k], this.seenId[k]);
      if (!lot || lot.ruined) continue;
      const lx = lot.ax - off.x, lz = lot.az - off.z;
      const dx = lx - base.x, dz = lz - base.z;
      const d = len2(dx, dz) || 1;
      const half = 0.5 * len2(lot.w, lot.d);
      // the funnel wall is about r0 at the street, widening up: touching = the footprint reaches inside it
      if (d - half > reach) continue;
      const top = Math.max(6, lot.top);
      const ux = dx / d, uz = dz / d;
      // the contact point: on the wall facing the lot (or the lot centre when the base is on top of it)
      const cr = Math.min(d, reach * 0.9);
      // tangent along the spin (counter-clockwise from above when spin > 0)
      const tx = uz * spin, tz = -ux * spin;
      for (let lvl = 0; lvl < 3; lvl++) {
        const hy = Math.min(top - 2, (lvl === 0 ? 0.08 : lvl === 1 ? 0.22 : 0.42) * H);
        if (hy < 1) continue;
        _p.set(base.x + ux * cr, lot.y + hy, base.z + uz * cr);
        const D = ctx.damage;
        if (D) {
          const di = this.dmg;
          di.position.copy(_p);
          di.radius = VX.wallR * Math.sqrt(sizeK);
          di.damage = VX.wallDp * sizeK;
          di.impulse = 10 + 6 * sizeK;
          di.velocity = _v.set(tx * 25, 6, tz * 25);
          try {
            D.apply(di);
            this.stats.hits++;
          } catch (err) {
            reportError('[heroVortex] wall damage failed', err);
          }
        }
        // the glass bursts INTO the funnel (shards along the spin, glitter)
        try {
          const g = ctx.glass;
          if (g) {
            const n = g.shatterAt(_p, 7 + 2 * sizeK);
            if (n > 0) {
              this.stats.glass += n;
              _v.set(tx * 30 - ux * 10, 8, tz * 30 - uz * 10);
              g.shardBurst(_p, 2 + sizeK, 0xcfefff, _v);
            }
          }
        } catch {
          /* d06 */
        }
      }
      // a tower the base keeps crossing comes down
      if (lot.top > 25 && d < reach * 0.85 + half * 0.5) this.linger(this.seenSet[k], this.seenId[k], VX.wallS, cd);
    }
  }

  private linger(set: string, id: number, add: number, cd: CityDamage): void {
    let slot = -1, old = 0;
    for (let i = 0; i < LOTS; i++) {
      if (this.lingId[i] === id && this.lingSet[i] === set) {
        slot = i;
        break;
      }
    }
    if (slot < 0) {
      // a free (or the stalest) slot
      let best = Infinity;
      for (let i = 0; i < LOTS; i++) {
        const age = this.clock - this.lingStamp[i];
        if (this.lingId[i] < 0) {
          slot = i;
          break;
        }
        if (-age < best) {
          best = -age;
          old = i;
        }
      }
      if (slot < 0) slot = old;
      this.lingSet[slot] = set;
      this.lingId[slot] = id;
      this.lingT[slot] = 0;
    }
    // a gap of more than 1 s restarts the clock
    if (this.clock - this.lingStamp[slot] > 1) this.lingT[slot] = 0;
    this.lingStamp[slot] = this.clock;
    this.lingT[slot] += add;
    if (this.lingT[slot] >= VX.collapseS) {
      this.lingT[slot] = -1e9;
      try {
        cd.collapse(set, id);
        this.stats.collapses++;
        this.ctx.events.emit('toast', { text: '🌀 the Maelstrom tore a tower down', ms: 1600 });
      } catch (err) {
        reportError('[heroVortex] collapse failed', err);
      }
    }
  }

  reset(): void {
    this.lingId.fill(-1);
    this.lastScour.set(1e9, 0, 1e9);
  }

  shift(dx: number, dz: number): void {
    this.lastScour.x -= dx;
    this.lastScour.z -= dz;
  }
}
