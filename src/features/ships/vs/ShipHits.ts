import * as THREE from 'three';
import type { FireHandle, GameContext, ShipImpactQuery } from '../../../game/contracts';
import { SHIP_SPECS, SHIPS_CFG } from '../config';
import type { ShipRec, ShipsSystem } from '../Ships';
import type { ShipRail } from '../ShipRail';
import './events';
import { shipSource } from './ShipTargets';

const _r = new THREE.Vector3();
const _d = new THREE.Vector3();
const _x = new THREE.Vector3();
const _w = new THREE.Vector3();
const _o = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _rv = { x: 0, y: 0, z: 0 };
const UP = new THREE.Vector3(0, 1, 0);
const PASSENGER = new Set(['liner', 'megaliner', 'ferry', 'yacht', 'driftcity']);

/** A superstructure collider switched off while a wreck punches through it. */
interface Off {
  rec: ShipRec;
  part: number;
  until: number;
}

/**
 * SH05 slice A · the ship side of a plane hit (Breakup.shipImpact → here, synchronously inside the breakup step):
 *  - a HOLE at the contact (area = clamp(E / 4 MJ, 0.1, 40) m², SH03 floods it; hits under holeMinMJ only scorch),
 *  - joint damage: a hull hit past its joint energy (hullGJ × (L/300)²) snaps the hull there, a quarter of it weakens
 *    the joints for good (SH03 HullBeam),
 *  - plane fuel → fires on two sections (the one hit + the next one along the wreck's path) and burning wreck patches
 *    riding the deck (`fx.attachFire` on the part object),
 *  - a heel kick on the free hull (≤ 8°, from the energy against the displacement) + the momentum share,
 *  - PUNCH-THROUGH: a superstructure block hit past punchFrac × its joint energy loses its colliders for punchS s and
 *    the wreck keeps 50–70 % of its speed (Breakup skips the smash): out of the far side trailing cushions and paper;
 *    a TOP block hit with more than its full joint energy is torn off for good (hidden, colliders gone, debris storm),
 *  - a parked deck jet (SH04 deck park collider) cooks off, a container stack within 30 m of a > 50 MJ hit spills.
 */
export class ShipHits {
  /** rec id → template parts torn off (hidden, colliders off until a repair shows them again) */
  readonly torn = new Map<string, Set<number>>();
  private readonly offs: Off[] = [];
  private readonly fires: { h: FireHandle; t: number }[] = [];
  private t = 0;
  private checkT = 0;
  /** last hit per ship (dedupe: pieces of one wreck hitting in the same instant) */
  private readonly lastT = new Map<string, { t: number; e: number }>();
  readonly counts = { hits: 0, holes: 0, punches: 0, torn: 0, splits: 0, fires: 0, spills: 0, cookoffs: 0 };
  last: { shipId: string; name: string; part: string; energyMJ: number; passThrough: boolean; torn: boolean; heelDeg: number; deck: boolean } | null = null;
  private readonly evPos = new THREE.Vector3();
  /** H02 beam damage summed per ship (1.5 s window) */
  private readonly beams = new Map<string, { t: number; sum: number }>();
  /** E04 / F04 wave fronts on their way to ships: the hull is picked up at `at` (game time) */
  private readonly waves: { rec: ShipRec; at: number; dx: number; dz: number; h: number; speed: number }[] = [];
  /** wave stats for the agent state */
  lastWave: { ships: number; height: number; speed: number } | null = null;

  constructor(private ctx: GameContext, private sys: ShipsSystem) {}

  init(): void {
    const b = this.ctx.breakup as { shipImpact?: ((q: ShipImpactQuery) => number) | null } | undefined;
    if (b) b.shipImpact = (q) => this.onImpact(q);
    // X01 / X02 lock-on and homing on ships
    this.ctx.weapons?.registerTargetSource(shipSource(this.ctx, () => this.sys));
    // a blast (missile, bomb, D01 explosion) near a container stack throws boxes off (> ~50 MJ ≈ radius 6 m)
    this.ctx.events.on('ships.hit', (e) => {
      if (e.kind !== 'explosion' || (e.radius ?? 0) < 6 || (e.source ?? '').startsWith('ships.')) return;
      const r = this.sys.rec(e.id);
      const rail = r?.rail;
      if (!r || !rail || !rail.visual.holds.length) return;
      rail.frame(e.point, _r);
      const rad = e.radius ?? 6;
      const got = this.sys.sink.spill.spillNear(r, _r, Math.max(SHIPS_CFG.spillReachImpact, rad * 1.5), Math.round(THREE.MathUtils.clamp(rad / 1.5, 3, 20)));
      this.counts.spills += got;
    });
    // H02 hero beams: a beam held across a hull adds up; past its girder (∝ L) the hull is cut in two there
    this.ctx.events.on('ships.hit', (e) => {
      if (e.kind !== 'beam') return;
      const r = this.sys.rec(e.id);
      const rail = r?.rail;
      const P = rail?.tpl.parts[e.part];
      if (!r || !rail || !P || (P.kind !== 'hull' && P.kind !== 'cargo') || rail.piece) return;
      const b = this.beams.get(r.id);
      const sum = (b && this.t - b.t < 1.5 ? b.sum : 0) + e.amount;
      this.beams.set(r.id, { t: this.t, sum });
      if (sum < 40 + 1.2 * SHIP_SPECS[r.type].L) return;
      this.beams.delete(r.id);
      rail.frame(e.point, _r);
      const u = (_r.z - rail.tpl.sternZ) / Math.max(1, rail.tpl.bowZ - rail.tpl.sternZ);
      if (this.sys.split(r.id, THREE.MathUtils.clamp(u, 0.15, 0.85))) this.counts.splits++;
    });
    // R / clean-up: your session's loose boxes and ducks go, deck fires out, punched blocks close
    this.ctx.events.on('carReset', (e) => void (e.keepScene || this.reset()));
    this.ctx.events.on('physicsBudget.cleanup', ({ owner }) => {
      if (!owner || owner === 'ships') this.reset();
    });
    // a split rebuilds the rails: torn blocks stay torn on whichever piece carries them (re-checked in update)
    this.ctx.events.on('ships.split', ({ id, pieces }) => {
      const set = this.torn.get(id);
      if (!set) return;
      for (const p of pieces) if (p !== id) this.torn.set(p, new Set(set));
    });
  }

  dispose(): void {
    const b = this.ctx.breakup as { shipImpact?: unknown } | undefined;
    if (b && b.shipImpact) b.shipImpact = null;
    this.clear();
  }

  /** R / clean-up: loose boxes + ducks, deck fires, open blocks (torn blocks stay torn until the ship is repaired). */
  reset(): void {
    this.sys.sink.spill.clear();
    for (const f of this.fires) f.h.stop();
    this.fires.length = 0;
    for (const o of this.offs) if (!o.rec.dead) this.setPartColliders(o.rec, o.part, true);
    this.offs.length = 0;
  }

  clear(): void {
    for (const f of this.fires) f.h.stop();
    this.fires.length = 0;
    for (const o of this.offs) this.setPartColliders(o.rec, o.part, true);
    this.offs.length = 0;
    this.torn.clear();
    this.lastT.clear();
  }

  // ─────────────────────────────── the hit ───────────────────────────────

  private onImpact(q: ShipImpactQuery): number {
    const sys = this.sys;
    const r = sys.rec(q.shipId);
    const rail = r?.rail;
    if (!r || !rail || r.dead) return 0;
    const C = SHIPS_CFG;
    const E = q.energy;
    // pieces of the same wreck arriving together: one hit per ship per 0.12 s unless much bigger
    const prev = this.lastT.get(r.id);
    if (prev && this.t - prev.t < 0.12 && E < prev.e * 2) return this.offs.some((o) => o.rec === r) ? this.keepFor(E) : 0;
    this.lastT.set(r.id, { t: this.t, e: E });
    // SH04 deck park: a parked jet hit by a plane cooks off
    if (q.part.startsWith('jet:')) {
      const d = sys.mega.carrier.decks.get(r.id);
      const slot = Number(q.part.slice(4));
      if (d && slot === slot && E > 1e6) {
        sys.mega.carrier.ignite(d, slot);
        this.counts.cookoffs++;
      }
      return 0;
    }
    if (q.deck && E < C.deckMinMJ * 1e6) return 0;
    this.counts.hits++;
    const tpl = rail.tpl;
    const spec = SHIP_SPECS[r.type];
    rail.frame(q.point, _r);
    let pi = q.part ? tpl.parts.findIndex((p) => p.name === q.part) : -1;
    if (pi < 0) pi = sys.partAt(rail, _r);
    const P = pi >= 0 ? tpl.parts[pi] : null;
    const kind = P?.kind ?? 'hull';
    const scale = THREE.MathUtils.clamp((spec.L / 300) ** 2, 0.03, 4);
    const superJ = C.superGJ * 1e9 * scale;
    const hullJ = C.hullGJ * 1e9 * scale;
    // travel direction in the ship frame
    _q.copy(rail.curQ).invert();
    const sp = q.velocity.length();
    _d.copy(q.velocity).multiplyScalar(1 / Math.max(0.01, sp)).applyQuaternion(_q);
    const fx = this.ctx.fx;
    const big = E > C.holeMinMJ * 1e6;
    // 1 · the hole (SH03 floods it, chars + lights the section on big hits, cripples a rail ship)
    if (big) {
      sys.damage(r.id, { point: q.point, area: THREE.MathUtils.clamp(E / 4e6, 0.1, 40), energy: E });
      this.counts.holes++;
    } else {
      fx.scorch?.(q.point, q.normal, Math.min(6, 1 + Math.sqrt(E / 1e5)));
      fx.sparks(q.point, q.normal, Math.min(1.5, 0.3 + E / 4e6));
    }
    // 2 · punch-through / torn block (superstructure only: the hull below the main deck only gets holes)
    let keep = 0;
    let tornNow = false;
    const isSuper = kind === 'super' || kind === 'funnel' || kind === 'mast' || kind === 'misc';
    if (isSuper && P && !q.deck && E > C.punchFrac * superJ) {
      const ratio = E / superJ;
      keep = THREE.MathUtils.lerp(C.punchKeep, C.punchKeepMax, THREE.MathUtils.clamp((ratio - C.punchFrac) / (1 - C.punchFrac), 0, 1));
      if (ratio >= 1 && this.isTop(rail, pi)) tornNow = this.tear(r, rail, pi, q);
      else this.punch(r, pi);
      this.counts.punches++;
      this.exitBurst(r, rail, pi, q, sp * keep);
      if (q.tracked && this.ctx.engine.camera.position.distanceTo(q.point) < 900) {
        this.ctx.game.slowMo(0.3, 1.6);
        this.ctx.cameraRig.shake(1, 1.4);
      }
    }
    // 3 · joint damage on the hull girder
    if (big && P && (kind === 'hull' || kind === 'cargo' || kind === 'engine')) {
      const ratio = E / hullJ;
      const u = (_r.z - tpl.sternZ) / Math.max(1, tpl.bowZ - tpl.sternZ);
      if (ratio >= 1 && !rail.piece && sys.split(r.id, THREE.MathUtils.clamp(u, 0.15, 0.85))) this.counts.splits++;
      else if (ratio > 0.25) sys.sink.blastAt(r, _r.z, spec.B);
    } else if (big && isSuper && E > 0.25 * hullJ) sys.sink.blastAt(r, _r.z, spec.B);
    // 4 · plane fuel → two sections burning + wreck patches on the deck
    if (q.fuelKg > 50 && E > 2e7 && r.rail === rail) {
      if (pi >= 0) sys.sink.ignite(r, pi, q.point);
      _x.copy(_r).addScaledVector(_d, Math.max(12, spec.B * 0.6));
      const p2 = sys.partAt(rail, _x);
      const p3 = p2 === pi ? this.hullUnder(rail, _r) : p2;
      if (p3 >= 0 && p3 !== pi) sys.sink.ignite(r, p3, null);
      this.deckFire(rail, pi >= 0 ? pi : p3, keep > 0 ? _x : _r, Math.min(2.2, 0.8 + E / 4e9));
      this.counts.fires++;
    }
    // 5 · the heel + the shove (free hulls: a rail ship holed above went free in sys.damage)
    const heel = big ? this.heel(r, rail, q, _r, sp) : 0;
    // 6 · container stacks within reach go over the side
    if (E > C.spillMJ * 1e6 && rail.visual.holds.length && r.rail === rail) {
      const n = Math.round(THREE.MathUtils.clamp(E / 1e8, 4, 30));
      const got = sys.sink.spill.spillNear(r, _r, C.spillReachImpact, n);
      if (got > 0) this.counts.spills += got;
    }
    this.last = { shipId: r.id, name: r.info.name, part: P?.name ?? q.part, energyMJ: Math.round(E / 1e6), passThrough: keep > 0, torn: tornNow, heelDeg: Math.round(heel * 10) / 10, deck: q.deck };
    this.evPos.copy(q.point);
    this.ctx.events.emit('shipHit', { shipId: r.id, part: P?.name ?? q.part, energy: E, passThrough: keep > 0, torn: tornNow, heelDeg: heel, deck: q.deck, position: this.evPos });
    return keep;
  }

  /** Later pieces of the same wreck through a block that is already open: they keep their speed too. */
  private keepFor(E: number): number {
    return E > 1e6 ? SHIPS_CFG.punchKeep : 0;
  }

  /** A block with nothing above it (no other part's box starting at its roof over the same z span). */
  private isTop(rail: ShipRail, pi: number): boolean {
    const P = rail.tpl.parts[pi];
    const top = P.boxCenter.y + P.halfExtents.y;
    for (const k of rail.partIdx) {
      if (k === pi) continue;
      const Q = rail.tpl.parts[k];
      if (Q.kind !== 'super') continue;
      const qb = Q.boxCenter.y - Q.halfExtents.y;
      if (qb < top - 1.5) continue;
      if (Math.abs(Q.boxCenter.z - P.boxCenter.z) < Q.halfExtents.z + P.halfExtents.z - 4) return false;
    }
    return true;
  }

  /** The hull section under a root-space point. */
  private hullUnder(rail: ShipRail, p: THREE.Vector3): number {
    for (const k of rail.partIdx) {
      const Q = rail.tpl.parts[k];
      if ((Q.kind === 'hull' || Q.kind === 'cargo') && p.z >= Q.z0 && p.z <= Q.z1) return k;
    }
    return -1;
  }

  private setPartColliders(r: ShipRec, part: number, on: boolean): void {
    const rail = r.rail;
    if (!rail) return;
    const w = this.ctx.physics.world;
    for (let i = 0; i < rail.colliders.length; i++) {
      if (rail.colliderPart[i] !== part) continue;
      const c = rail.colliders[i];
      if (!w.colliders.contains(c.handle)) continue;
      if (c.isEnabled() !== on) c.setEnabled(on);
    }
  }

  /** The block's colliders go for punchS s: the wreck flies through (the hole stays charred). */
  private punch(r: ShipRec, pi: number): void {
    const until = this.t + SHIPS_CFG.punchS;
    const o = this.offs.find((x) => x.rec === r && x.part === pi);
    if (o) o.until = Math.max(o.until, until);
    else this.offs.push({ rec: r, part: pi, until });
    this.setPartColliders(r, pi, false);
    r.rail?.visual.setCharred(pi, 1);
  }

  /** A top block torn off for good: hidden, colliders gone, a storm of panels / steel / dust (+ cabin contents). */
  private tear(r: ShipRec, rail: ShipRail, pi: number, q: ShipImpactQuery): boolean {
    let set = this.torn.get(r.id);
    if (!set) this.torn.set(r.id, (set = new Set()));
    if (set.has(pi)) return false;
    set.add(pi);
    this.counts.torn++;
    rail.visual.setPartHidden(pi, true);
    this.setPartColliders(r, pi, false);
    const P = rail.tpl.parts[pi];
    const fx = this.ctx.fx;
    const h = P.halfExtents;
    // the block comes apart along its length: bursts along the box + one big dust cloud
    const n = Math.max(3, Math.min(7, Math.round(h.z / 12)));
    rail.body?.linvel(_rv);
    _w.set(_rv.x, _rv.y, _rv.z).addScaledVector(q.velocity, 0.25);
    for (let i = 0; i < n; i++) {
      _o.copy(P.boxCenter);
      _o.z += h.z * ((i + 0.5) / n * 2 - 1);
      rail.toWorld(_o, _x);
      fx.debrisBurst?.({ position: _x, velocity: _w, count: 18, size: Math.max(0.8, Math.min(3, h.x * 0.12)), kind: i % 2 ? 'panel' : 'metal' });
      fx.dust(_x, 2.5, 0xd8d2c8);
    }
    rail.toWorld(_o.copy(P.boxCenter), _x);
    fx.smoke(_x, 3);
    this.ctx.cameraRig.shake(0.8, 1.2);
    this.ctx.events.emit('toast', { text: `💥 The ${rail.tpl.spec.name}'s ${P.name.replace(/\d+$/, '')} block is torn off!`, ms: 2600 });
    return true;
  }

  /** Out of the far side: cushions + paper (passenger ships) or panels, along the wreck's path. */
  private exitBurst(r: ShipRec, rail: ShipRail, pi: number, q: ShipImpactQuery, vOut: number): void {
    const P = rail.tpl.parts[pi];
    // exit point: where the path from the hit leaves the block's box (root space slab test)
    let tExit = Infinity;
    for (let k = 0; k < 3; k++) {
      const d = k === 0 ? _d.x : k === 1 ? _d.y : _d.z;
      if (Math.abs(d) < 1e-3) continue;
      const c = k === 0 ? P.boxCenter.x : k === 1 ? P.boxCenter.y : P.boxCenter.z;
      const hh = k === 0 ? P.halfExtents.x : k === 1 ? P.halfExtents.y : P.halfExtents.z;
      const p = k === 0 ? _r.x : k === 1 ? _r.y : _r.z;
      const t = ((d > 0 ? c + hh : c - hh) - p) / d;
      if (t > 0 && t < tExit) tExit = t;
    }
    if (!(tExit < 400)) tExit = Math.max(10, P.halfExtents.x * 2);
    _o.copy(_r).addScaledVector(_d, tExit + 1);
    rail.toWorld(_o, _x);
    _w.copy(q.velocity).normalize().multiplyScalar(Math.max(8, vOut * 0.5));
    rail.body?.linvel(_rv);
    _w.x += _rv.x;
    _w.y += _rv.y;
    _w.z += _rv.z;
    const fx = this.ctx.fx;
    const people = PASSENGER.has(r.type);
    fx.debrisBurst?.({ position: _x, velocity: _w, count: 40, size: 0.6, kind: people ? 'cushion' : 'panel' });
    fx.debrisBurst?.({ position: _x, velocity: _w, count: 60, size: 0.35, kind: 'paper' });
    fx.debrisBurst?.({ position: _x, velocity: _w, count: 20, size: 1.2, kind: 'metal' });
    fx.sparks(_x, UP, 1.5);
    // the entry wound too
    fx.scorch?.(q.point, q.normal, 10);
  }

  /** A burning wreck patch riding the deck of part `pi` (root-space point p). */
  private deckFire(rail: ShipRail, pi: number, p: THREE.Vector3, scale: number): void {
    const fx = this.ctx.fx;
    const part = pi >= 0 ? rail.visual.parts[pi] : null;
    if (!part || !fx.attachFire) return;
    const P = rail.tpl.parts[pi];
    // on the roof of the part under the point
    _o.set(
      THREE.MathUtils.clamp(p.x, P.boxCenter.x - P.halfExtents.x, P.boxCenter.x + P.halfExtents.x),
      P.boxCenter.y + P.halfExtents.y,
      THREE.MathUtils.clamp(p.z, P.boxCenter.z - P.halfExtents.z, P.boxCenter.z + P.halfExtents.z),
    ).sub(part.object.position);
    while (this.fires.length >= SHIPS_CFG.deckFires) this.fires.shift()?.h.stop();
    try {
      this.fires.push({ h: fx.attachFire(part.object, _o.clone(), scale), t: this.t });
    } catch (err) {
      console.warn('[ships] deck fire failed', err);
    }
  }

  /** Heel the free hull away from the blow (≤ heelMaxDeg) + its momentum share. Returns the heel (deg). */
  private heel(r: ShipRec, rail: ShipRail, q: ShipImpactQuery, rootP: THREE.Vector3, sp: number): number {
    const body = rail.body;
    if (!body || !body.isDynamic()) return 0;
    const C = SHIPS_CFG;
    const spec = SHIP_SPECS[r.type];
    const dispKg = spec.displacement * 1000;
    const deg = Math.min(C.heelMaxDeg, (C.heelK * q.energy) / (20 * dispKg));
    if (deg < 0.4) return 0;
    const com = rail.float?.com;
    const h = rootP.y - (com?.y ?? 0);
    const side = _d.x >= 0 ? 1 : -1; // pushed toward port (+x)
    // roll about the bow axis: a push to port above the c.o.m. rolls her to port (−z rotation in the ship frame)
    const Tr = THREE.MathUtils.clamp(0.65 * spec.B, 6, 40);
    const w = ((deg * Math.PI) / 180) * ((2 * Math.PI) / Tr) * -side * (h >= 0 ? 1 : -1);
    _x.set(0, 0, w).applyQuaternion(rail.curQ);
    const av = body.angvel(_rv);
    const ax = av.x + _x.x;
    const ay = av.y + _x.y;
    const az = av.z + _x.z;
    body.setAngvel({ x: ax, y: ay, z: az }, true);
    // the momentum the hull takes (half of it: the rest leaves with the wreck)
    const dv = (0.5 * q.mass * sp) / dispKg;
    if (dv > 0.01) {
      _x.copy(q.velocity).setY(0).normalize().multiplyScalar(Math.min(3, dv));
      const lv = body.linvel(_rv);
      body.setLinvel({ x: lv.x + _x.x, y: lv.y, z: lv.z + _x.z }, true);
    }
    return deg;
  }

  // ─────────────────────────────── waves (E04 tsunami / F04 sea impact) ───────────────────────────────

  /** IShips.applyWave: schedule the front's arrival at every near ship ahead of it (within 30 km). */
  applyWave(dir: { x: number; z: number }, height: number, speed: number, origin: { x: number; z: number }): number {
    const l = Math.sqrt(dir.x * dir.x + dir.z * dir.z);
    if (!(l > 1e-6) || !(height > 0) || !(speed > 0)) return 0;
    const dx = dir.x / l;
    const dz = dir.z / l;
    let n = 0;
    for (const r of this.sys.recs) {
      const rail = r.rail;
      if (!rail || r.dead || r.hold) continue;
      const along = (rail.curP.x - origin.x) * dx + (rail.curP.z - origin.z) * dz;
      if (along < -SHIP_SPECS[r.type].L || along > 30000) continue;
      this.waves.push({ rec: r, at: this.t + Math.max(0, along) / speed, dx, dz, h: height, speed });
      n++;
    }
    this.lastWave = { ships: n, height, speed };
    return n;
  }

  /** The front reaches a hull: off the rails, surfing (push ∝ height / √L: small boats fly), rolled / pitched. */
  private surf(w: { rec: ShipRec; dx: number; dz: number; h: number; speed: number }): void {
    const r = w.rec;
    const rail = r.rail;
    if (!rail || r.dead || r.hold) return;
    this.sys.cripple(r);
    const body = rail.body;
    if (!body || !body.isDynamic()) return;
    const spec = SHIP_SPECS[r.type];
    const g = 9.81;
    // carried along: up to 70 % of the front's speed for small hulls, less for big ones; lifted by the crest
    const carry = Math.min(0.7 * w.speed, (w.h * 9) / Math.sqrt(Math.max(4, spec.L)));
    const up = Math.min(18, Math.sqrt(2 * g * w.h) * (spec.L < 60 ? 0.9 : 0.45));
    const lv = body.linvel(_rv);
    body.setLinvel({ x: lv.x + w.dx * carry, y: lv.y + up, z: lv.z + w.dz * carry }, true);
    // beam-on: roll toward the wave's travel; bow-on: pitch the bow up
    _q.copy(rail.curQ).invert();
    _x.set(w.dx, 0, w.dz).applyQuaternion(_q);
    const k = Math.min(1.2, w.h / Math.max(3, spec.B * 0.5));
    _o.set(-_x.z * k * 0.6, 0, -_x.x * k * 0.9).applyQuaternion(rail.curQ);
    const av = body.angvel(_rv);
    body.setAngvel({ x: av.x + _o.x, y: av.y + _o.y, z: av.z + _o.z }, true);
    rail.toWorld(_o.set(0, rail.tpl.deckY, rail.tpl.bowZ * 0.8), _w);
    _x.set(w.dx * carry, up, w.dz * carry);
    this.ctx.fx.splash?.({ position: _w, velocity: _x, size: Math.min(40, spec.B * 0.6 + w.h) });
  }

  // ─────────────────────────────── per frame ───────────────────────────────

  update(dt: number): void {
    this.t += dt;
    for (let i = this.waves.length - 1; i >= 0; i--) {
      const w = this.waves[i];
      if (this.t < w.at) continue;
      this.waves.splice(i, 1);
      try {
        this.surf(w);
      } catch (err) {
        console.warn('[ships] wave failed', err);
      }
    }
    // punched blocks close again (unless torn meanwhile)
    for (let i = this.offs.length - 1; i >= 0; i--) {
      const o = this.offs[i];
      if (this.t < o.until) continue;
      this.offs.splice(i, 1);
      if (o.rec.dead) continue;
      if (!this.torn.get(o.rec.id)?.has(o.part)) this.setPartColliders(o.rec, o.part, true);
    }
    // torn blocks stay gone on rebuilt rails; a repaired ship (shown again) gets them back
    this.checkT -= dt;
    if (this.checkT <= 0 && this.torn.size) {
      this.checkT = 0.5;
      for (const [id, set] of this.torn) {
        const r = this.sys.rec(id);
        if (!r || r.dead) {
          this.torn.delete(id);
          continue;
        }
        const rail = r.rail;
        if (!rail) continue;
        for (const pi of set) {
          if (!rail.visual.isHidden(pi)) {
            set.delete(pi);
            this.setPartColliders(r, pi, true);
          } else this.setPartColliders(r, pi, false);
        }
        if (!set.size) this.torn.delete(id);
      }
    }
    // old deck fires burn out (the SH03 section fires keep going)
    if (this.fires.length && this.t - this.fires[0].t > 120) this.fires.shift()?.h.stop();
    if (this.lastT.size > 32) this.lastT.clear();
  }

  info(): Record<string, unknown> {
    return { counts: { ...this.counts }, last: this.last, punched: this.offs.length, torn: [...this.torn.entries()].map(([id, s]) => ({ id, parts: [...s] })), deckFires: this.fires.length, waves: this.waves.length, lastWave: this.lastWave };
  }
}
