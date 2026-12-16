import * as THREE from 'three';
import type { GameContext } from '../../../game/contracts';
import { Party } from '../Life';
import type { ShipRec, ShipsSystem } from '../Ships';
import { SHIP_SPECS } from '../config';
import { CarrierDecks } from './Carrier';
import { DriftTowers } from './CityTowers';

/**
 * SH04 · mega ships: what the big ones add on top of SH01–SH03 (owned by ShipsSystem as `sys.mega`).
 * Slice A: the MEGAHORN (the Colossus Aurelia's long blast: audible 10 km, the camera shakes within 1 km, glass
 * bursts within 300 m, steam plumes from the four funnels) and the deck crowds (canyon promenade + waterpark: two
 * avatar groups of 48, one on phones) while a mega-liner is at LOD 0.
 */

const _v = new THREE.Vector3();
const _w = new THREE.Vector3();

interface Pending {
  /** game seconds until it happens */
  t: number;
  kind: 'shake' | 'glass' | 'steam';
  x: number;
  y: number;
  z: number;
  a: number;
  rec: ShipRec | null;
}

export class MegaShips {
  private pending: Pending[] = [];
  private crowds: Party[] = [];
  private crowdSpots: { x: number; y: number; z: number; yaw: number }[][] = [];
  private crowdTpl: unknown = null;
  /** stats for the agent state */
  hornCount = 0;
  lastHorn = '';

  /** slice B: the supercarrier's deck (park, catapults, launch all, cook-offs) */
  readonly carrier: CarrierDecks;
  /** SH04-b: Driftcity's towers topple (segmented, domino, rubble rides the city) */
  readonly towers: DriftTowers;

  constructor(private ctx: GameContext, private sys: ShipsSystem) {
    this.carrier = new CarrierDecks(ctx, sys);
    this.towers = new DriftTowers(ctx, sys, this.carrier.snd);
  }

  init(): void {
    try {
      this.carrier.init();
    } catch (err) {
      console.warn('[ships] carrier deck init failed', err);
    }
    try {
      this.towers.init();
    } catch (err) {
      console.warn('[ships] driftcity towers init failed', err);
    }
    const n = this.ctx.quality.isMobile ? 1 : 2;
    for (let i = 0; i < n; i++) this.crowds.push(new Party(this.ctx));
  }

  /** Every horn of a ship: the mega-liner's long blast is the MEGAHORN. */
  onHorn(r: ShipRec, long: boolean): void {
    // the long blast, or any blast of the one you drive
    if (r.type !== 'megaliner' || (!long && r !== this.sys.player.rec)) return;
    this.megahorn(r);
  }

  /** The MEGAHORN from a mega-liner record (near or far). Returns a report. */
  megahorn(r: ShipRec): string {
    this.hornCount++;
    const ctx = this.ctx;
    const p = this.sys.localPos(r, _v);
    p.y += 80;
    const cam = ctx.engine.camera.position;
    const d = p.distanceTo(cam);
    const delay = d / 343;
    // the camera rattles within 1 km (when the sound arrives), harder the closer
    if (d < 1000) this.pending.push({ t: delay, kind: 'shake', x: 0, y: 0, z: 0, a: 0.25 + 0.75 * (1 - d / 1000), rec: null });
    // steam plumes from the funnels right away (you SEE it first)
    const rail = r.rail;
    if (rail) {
      for (const f of rail.tpl.funnels) {
        rail.toWorld(_w.copy(f), _w);
        for (let k = 0; k < 4; k++) this.pending.push({ t: k * 0.35, kind: 'steam', x: _w.x, y: _w.y + 2 + k * 3, z: _w.z, a: 8 + k * 2, rec: null });
      }
      // glass bursts on the ship's own balconies + anything within 300 m of the camera's side of the hull
      if (d < 300 + SHIP_SPECS.megaliner.L / 2) {
        for (let k = 0; k < 10; k++) {
          const side = k % 2 ? 1 : -1;
          _w.set(side * (20 + Math.random() * 12), 30 + Math.random() * 40, -140 + Math.random() * 280);
          rail.toWorld(_w, _w);
          const dd = _w.distanceTo(cam);
          if (dd > 300) continue;
          this.pending.push({ t: 0.6 + dd / 343 + Math.random() * 0.6, kind: 'glass', x: _w.x, y: _w.y, z: _w.z, a: 14, rec: null });
        }
      }
    }
    if (d < 300) {
      for (let k = 0; k < 6; k++) {
        const a = Math.random() * Math.PI * 2;
        const rr = 15 + Math.random() * 60;
        this.pending.push({ t: delay + 0.2 + Math.random() * 0.8, kind: 'glass', x: cam.x + Math.cos(a) * rr, y: cam.y - 2 + Math.random() * 10, z: cam.z + Math.sin(a) * rr, a: 10, rec: null });
      }
    }
    ctx.events.emit('toast', { text: '📯 MEGAHORN', ms: 1600 });
    return (this.lastHorn = `MEGAHORN: ${Math.round(d)} m away (sound in ${delay.toFixed(1)} s)${d < 1000 ? ', camera shake' : ''}`);
  }

  /** Every frame (ships update): pending horn effects + the deck crowds. */
  update(dt: number): void {
    const ctx = this.ctx;
    this.carrier.update(dt);
    this.towers.update(dt);
    const q = this.pending;
    for (let i = q.length - 1; i >= 0; i--) {
      const e = q[i];
      e.t -= dt;
      if (e.t > 0) continue;
      q[i] = q[q.length - 1];
      q.pop();
      _w.set(e.x, e.y, e.z);
      if (e.kind === 'shake') ctx.cameraRig.shake(e.a, 3.5);
      else if (e.kind === 'glass') ctx.fx.glassShards(_w, e.a);
      else ctx.fx.steam ? ctx.fx.steam(_w, e.a) : ctx.fx.smoke(_w, 0.8);
    }
    // the deck crowds on the nearest mega-liner at LOD 0
    let best: ShipRec | null = null;
    let bd = Infinity;
    for (const r of this.sys.recs) {
      if (r.type !== 'megaliner' || !r.rail || r.rail.visual.lod !== 0) continue;
      if (r.dist < bd) {
        bd = r.dist;
        best = r;
      }
    }
    const rail = best?.rail ?? null;
    if (rail && rail.tpl !== this.crowdTpl) {
      this.crowdTpl = rail.tpl;
      const all = rail.tpl.party;
      const n = this.crowds.length;
      this.crowdSpots = [];
      const per = Math.ceil(all.length / Math.max(1, n));
      for (let i = 0; i < n; i++) this.crowdSpots.push(all.slice(i * per, (i + 1) * per));
    }
    for (let i = 0; i < this.crowds.length; i++) this.crowds[i].update(dt, rail ? rail.visual.root : null, rail ? (this.crowdSpots[i] ?? []) : []);
  }

  /** floating origin: pending effects are LOCAL positions */
  shift(dx: number, dz: number): void {
    this.carrier.shift(dx, dz);
    for (const e of this.pending) {
      e.x -= dx;
      e.z -= dz;
    }
  }

  dispose(): void {
    this.carrier.dispose();
    this.towers.dispose();
    for (const c of this.crowds) c.dispose();
    this.crowds.length = 0;
    this.pending.length = 0;
  }
}
