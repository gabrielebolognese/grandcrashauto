import * as THREE from 'three';
import type { GameContext } from '../../../game/contracts';
import type { GameEvents } from '../../../core/events';
import { SHIP_SPECS, SHIPS_CFG } from '../config';
import type { ShipRec, ShipsSystem } from '../Ships';
import type { ShipRail } from '../ShipRail';
import type { SinkSystem } from './Sinking';
import { ENGINE_U } from './Flooding';
import './events';

const _p = new THREE.Vector3();
const _x = new THREE.Vector3();
const _v = new THREE.Vector3();
const UP = new THREE.Vector3(0, 1, 0);

/**
 * SH03 · ship damage: every hit becomes a HOLE in the right compartment (side + height kept, so a hole above the
 * waterline only floods once she settles or lists onto it).
 *  - D01 (`ships.hit` from ShipRail's destructible): explosions A = π (0.25 r)² (≤ 60 m²), impacts / crush by the hit
 *    amount, bullets pinholes, beams slits, fire / lava set the section burning. The ship's own blasts (sources
 *    `ships.*`, and D01's bridge of our own planeExplosion right after one) are ignored.
 *  - X / `ship explode engine`: the engine room (fireball r = 0.2 B + 10 m, 30 m² both sides, the joints within
 *    0.25 B weakened × 0.2, fire, deck plates, steam).
 *  - tanker cargo tanks: a blast on a tank (or `ship explode tanks`): a 120 m fireball, deck plates flying, the tank
 *    holed at the waterline (oil leaks and burns: OilSpill), planeExplosion 'secondary' so camera / audio react.
 *  - SCUTTLE: the bow seacocks (both sides of the two forward sections, at the keel), sized to sink her in
 *    ~`scuttleS` s at sinkSpeed 6.
 */
export class ShipDamage {
  constructor(private ctx: GameContext, private sys: ShipsSystem, private sink: SinkSystem) {}

  init(): void {
    this.ctx.events.on('ships.hit', (e) => this.onHit(e));
  }

  /** D01 → a hole (+ fire) in the section that was hit. */
  private onHit(e: GameEvents['ships.hit']): void {
    const src = e.source ?? '';
    if (src.startsWith('ships.')) return;
    const r = this.sys.rec(e.id);
    const rail = r?.rail;
    if (!r || !rail || !e.point) return;
    const st = this.sink.state(r);
    if (st.selfT > 0 && src.startsWith('plane.')) return;
    const tpl = rail.tpl;
    const P = tpl.parts[e.part];
    if (!P) return;
    const kind = e.kind;
    const hull = P.kind === 'hull' || P.kind === 'cargo';
    const rad = Math.max(0, e.radius ?? 0);
    let area = 0;
    if (kind === 'explosion') area = Math.min(60, Math.PI * (0.25 * Math.max(1, rad)) ** 2) * Math.min(1, 0.35 + e.amount / 80);
    else if (kind === 'impact' || kind === 'crush' || kind === 'lava') area = Math.max(0.1, Math.min(40, e.amount / 60));
    else if (kind === 'bullet') area = Math.min(0.05, 0.004 * Math.max(1, e.amount));
    else if (kind === 'beam') area = Math.max(0.05, Math.min(4, e.amount / 150));
    if (kind === 'fire' || kind === 'lava' || (kind === 'explosion' && e.amount > 30)) this.sink.ignite(r, e.part, e.point);
    // a tanker's cargo tank: one blast per tank compartment
    if (kind === 'explosion' && P.kind === 'cargo' && r.type === 'tanker' && rad >= 5) {
      rail.frame(e.point, _x);
      if (this.tankBlast(r, rail, _x.x, _x.z, e.point)) return;
    }
    if (!hull || area <= 0) {
      if (kind === 'explosion' && e.amount > 10) rail.visual.setCharred(e.part, Math.min(1, 0.4 + e.amount / 200));
      return;
    }
    this.sys.damage(r.id, { point: e.point, area, energy: kind === 'explosion' ? area * 4e6 : area * 1e6 });
  }

  /** The engine room point (root space): aft of midships under the funnel, low in the hull. */
  engineRoot(rail: ShipRail, out: THREE.Vector3): THREE.Vector3 {
    const tpl = rail.tpl;
    const f = rail.float;
    let z = tpl.sternZ + (tpl.bowZ - tpl.sternZ) * ENGINE_U;
    // a piece without that section: its own aft end
    if (f && (z < f.z[0] || z > f.z[f.n - 1])) z = f.z[0] + (f.z[f.n - 1] - f.z[0]) * 0.25;
    const h = tpl.hull;
    let best = 0;
    let bd = Infinity;
    for (let i = 0; i < h.z.length; i++) {
      const d = Math.abs(h.z[i] - z);
      if (d < bd) {
        bd = d;
        best = i;
      }
    }
    const keel = h.keelY[best] ?? -tpl.spec.T;
    const deck = h.deckY[best] ?? tpl.deckY;
    return out.set(0, keel + (deck - keel) * 0.3, z);
  }

  /** X / `ship explode engine`: the engine room goes up. '' = done, else an error. */
  engineRoom(r: ShipRec): string {
    const rail = this.sys.realRail(r);
    if (!rail) return 'error: that ship is not ready';
    const ctx = this.ctx;
    const spec = SHIP_SPECS[r.type];
    const tpl = rail.tpl;
    if (rail.mode !== 'free' || !rail.float) this.sys.cripple(r);
    const f = rail.float;
    if (!f) return 'error: that ship is not ready';
    const st = this.sink.state(r);
    st.selfT = 0.5;
    st.engine = true;
    this.engineRoot(rail, _x);
    const zE = _x.z;
    const yE = _x.y;
    // the blast vents up through the decks: fireball at the deck over the engine room, the hole low in the hull
    const deckP = rail.toWorld(_v.set(0, Math.max(yE + 3, tpl.waterlineY + 2), zE), new THREE.Vector3());
    const rad = Math.min(80, 0.2 * spec.B + 10);
    const vel = rail.vel;
    try {
      ctx.damage?.apply({ position: deckP, radius: rad * 1.6, impulse: 40 + spec.B, kind: 'explosion', source: 'ships.engineRoom', velocity: vel, falloff: 'smooth' });
      ctx.fx.explosionEx?.({ position: deckP, velocity: vel, radius: rad, kind: 'secondary', nearSurface: 'water', light: true });
      ctx.fx.debrisBurst?.({ position: deckP, velocity: _p.copy(vel).setY(vel.y + 18), count: Math.min(50, 14 + Math.round(spec.B)), size: Math.max(0.6, spec.B * 0.06), kind: 'panel' });
      ctx.fx.debrisBurst?.({ position: deckP, velocity: _p.copy(vel).setY(vel.y + 10), count: 24, size: Math.max(0.4, spec.B * 0.035), kind: 'metal' });
      ctx.fx.steam?.(deckP, Math.max(4, spec.B * 0.4));
    } catch {
      /* fx gone */
    }
    ctx.events.emit('planeExplosion', { position: deckP, velocity: vel, radius: rad, kind: 'secondary' });
    // 30 m² below the waterline, both sides
    const A = SHIPS_CFG.engineHole;
    const hb = spec.B * 0.5;
    f.addHoleAt(hb * 0.6, yE, zE, A / 2);
    f.addHoleAt(-hb * 0.6, yE, zE, A / 2);
    this.sys.counts.holes++;
    // the joints within 0.25 B are weakened for good; fire in the section (and the funnel over it)
    this.sink.blastAt(r, zE, spec.B);
    const part = this.sys.partAt(rail, _x.set(0, tpl.waterlineY + 1, zE));
    if (part >= 0) this.sink.ignite(r, part, deckP);
    for (const p of tpl.parts) if (p.kind === 'funnel' && Math.abs(p.boxCenter.z - zE) < spec.L * 0.15) this.sink.ignite(r, p.index, null);
    this.sink.near(r, deckP, 0.9, 1.3);
    return '';
  }

  /** A tanker's cargo tank goes up (once per tank compartment): true = it did. Root x / z pick the compartment. */
  tankBlast(r: ShipRec, rail: ShipRail, x: number, z: number, at: THREE.Vector3 | null): boolean {
    const f = rail.float ?? (this.sys.cripple(r), rail.float);
    if (!f) return false;
    const fl = f.fl;
    const c = fl.compAt(x, z);
    if (c < 0 || !fl.tank[c]) return false;
    const st = this.sink.state(r);
    const bit = 1 << c;
    if (st.tanks & bit) return false;
    st.tanks |= bit;
    st.selfT = 0.5;
    const ctx = this.ctx;
    const spec = SHIP_SPECS[r.type];
    const tpl = rail.tpl;
    const side = fl.side[c];
    const deckP = rail.toWorld(_v.set(side * fl.hb[c] * 0.5, fl.deck[c] + 1, fl.zc[c]), new THREE.Vector3());
    const vel = rail.vel;
    try {
      ctx.damage?.apply({ position: deckP, radius: 70, impulse: 70, kind: 'explosion', source: 'ships.tank', velocity: vel, falloff: 'smooth' });
      ctx.fx.explosionEx?.({ position: deckP, velocity: vel, radius: 120, kind: 'secondary', nearSurface: 'water', light: true });
      // deck plates flying
      ctx.fx.debrisBurst?.({ position: deckP, velocity: _p.copy(vel).setY(vel.y + 35), count: 50, size: Math.max(1.5, spec.B * 0.05), kind: 'panel' });
      ctx.fx.debrisBurst?.({ position: deckP, velocity: _p.copy(vel).setY(vel.y + 22), count: 40, size: 1.2, kind: 'metal' });
      ctx.fx.smoke(deckP, 2);
    } catch {
      /* fx gone */
    }
    ctx.events.emit('planeExplosion', { position: deckP, velocity: vel, radius: 120, kind: 'secondary' });
    // the tank is open to the sea at the waterline (oil pours out: OilSpill)
    f.addHoleAt(side * fl.hb[c], tpl.waterlineY - spec.T * 0.35, fl.zc[c], 40);
    this.sys.counts.holes++;
    this.sink.blastAt(r, fl.zc[c], spec.B);
    if (fl.part[c] >= 0) this.sink.ignite(r, fl.part[c], at ?? deckP);
    this.sink.near(r, deckP, 1, 1.6);
    return true;
  }

  /** `ship explode tanks`: the midships tanks (both sides) one after the other. */
  tanks(r: ShipRec): string {
    const rail = this.sys.realRail(r);
    if (!rail) return 'error: that ship is not ready';
    if (!rail.float) this.sys.cripple(r);
    const fl = rail.float?.fl;
    if (!fl) return 'error: that ship is not ready';
    // the tank compartments nearest midships
    let best = -1;
    let bd = Infinity;
    for (let c = 0; c < fl.nc; c += 2) {
      if (!fl.tank[c]) continue;
      const d = Math.abs(fl.zc[c]);
      if (d < bd) {
        bd = d;
        best = c;
      }
    }
    if (best < 0) return 'error: no cargo tanks (tankers only) · ship explode engine';
    const ok = this.tankBlast(r, rail, fl.hb[best], fl.zc[best], null);
    const o = fl.other[best];
    if (o >= 0) this.sink.later(0.55, () => this.tankBlast(r, rail, -fl.hb[o], fl.zc[o], null));
    return ok ? '' : 'error: those tanks already blew';
  }

  /**
   * SCUTTLE: open the bow seacocks (both sides of the two forward sections, at the keel), sized to sink her in about
   * scuttleS s at sinkSpeed 6 (× 4 fast). Returns the area (m²) or −1.
   */
  scuttle(r: ShipRec, fast: boolean): number {
    const rail = this.sys.realRail(r);
    if (!rail) return -1;
    if (rail.mode !== 'free' || !rail.float) this.sys.cripple(r);
    const f = rail.float;
    if (!f) return -1;
    const fl = f.fl;
    // the two forward-most sections
    const pairs: number[] = [];
    for (let c = fl.nc - 2; c >= 0 && pairs.length < 2; c -= 2) pairs.push(c);
    if (!pairs.length) return -1;
    let V = 0;
    for (const c of pairs) V += fl.cap[c] + (fl.other[c] >= 0 ? fl.cap[fl.other[c]] : 0);
    const T = SHIP_SPECS[r.type].T;
    const q1 = 0.6 * Math.sqrt(2 * 9.81 * Math.max(0.3, 0.6 * T));
    let A = V / (0.35 * SHIPS_CFG.scuttleS * 6 * q1);
    if (fast) A *= 4;
    A = Math.max(0.02, Math.min(60, A));
    for (const c of pairs) {
      const y = fl.keel[c] + 0.4;
      f.addHoleAt(fl.hb[c] * 0.5, y, fl.zc[c], A / pairs.length / 2);
      f.addHoleAt(-fl.hb[c] * 0.5, y, fl.zc[c], A / pairs.length / 2);
    }
    this.sys.counts.holes++;
    // the seacocks open: a gurgle of air at the bow
    try {
      rail.toWorld(_x.set(0, rail.tpl.waterlineY, fl.zc[pairs[0]]), _p);
      _p.y = r.level;
      this.ctx.fx.bubbles?.(_p, Math.max(2, SHIP_SPECS[r.type].B * 0.25));
      this.ctx.fx.sparks(_p, UP, 0.4);
    } catch {
      /* fx gone */
    }
    return A;
  }
}
