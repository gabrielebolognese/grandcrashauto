import * as THREE from 'three';
import type RAPIER from '@dimforge/rapier3d-compat';
import { CONFIG } from '../../config';
import { reportError } from '../../core/debugOverlay';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { len2 } from '../../core/math';
import { WFX } from '../../fx/water/config';
import type { WaterImpacts } from '../../fx/water/impact';
import type { WaterClass } from '../../fx/water/types';
import { mostlyLand, onStructure } from '../../fx/water/standing';
import { rollShip } from '../hero-orb/Sea';
import { waterWall } from '../../fx/WorldFx';
import type { FxKit } from '../../fx/kit';
import '../../fx/water/types';
import '../meteors/events';
import '../../fx/blast/types';
import '../../terrain/api';

const _t = { x: 0, y: 0, z: 0 };
const _v = { x: 0, y: 0, z: 0 };
const _w = { x: 0, y: 0, z: 0 };
const _i = { x: 0, y: 0, z: 0 };
const _p = new THREE.Vector3();
const _vel = new THREE.Vector3();
const _ax = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _wave = { h: 0, dhdt: 0 };
const _ring = { x: 0, z: 0, y: 0, r: 0, amp: 0, age: 0 };
const _tq = { x: 0, y: 0, z: 0 };
const RANK: Record<WaterClass, number> = { splash: 0, big: 1, huge: 2, cataclysm: 3 };

/** Tracked bodies (skippers + sinkers): handles in a Float64Array (Rapier handles are bit-cast f64s). */
const CAP = 24;
const ST_SKIP = 1;
const ST_SINK = 2;

/** Pending events (hole collapses, hammer arrivals): LOCAL x/z, water y, due (fx clock), kind, strength. */
const QCAP = 24;
const Q_HOLE_END = 1;
const Q_SHIP = 2;

/**
 * F09 · Huge water impacts, the feature half (the fx half classifies every splash: src/fx/water). Here:
 *  - events → impacts: meteors on water (cataclysm column + dome + steam for giants), F01 nukes on water (the 15 s
 *    hole that collapses with a second splash), planes digging their wings in (a curtain along the span);
 *  - the WATER HAMMER of a cataclysm: bodies near the surface within 300 m thrown up and out, ships rolled / capsized;
 *  - SKIPPING: the intact player plane on its belly and loose dynamic bodies (traffic, props, debris) bounce off the
 *    water like stones (< 12°, > 22 m/s, up to 4 skips); the car's own skip / float / sink stays O01's (src/features/
 *    water), F09 only counts its skips;
 *  - SINKING of those loose bodies: buoyancy fades over 4–10 s, nose-down tilt, bubbles every 0.3 s, a burning slick,
 *    asleep at 25 m depth (Z05 freezes / removes);
 *  - ring waves reaching a shore throw spray up the beach and push loose bodies inland; floating bodies ride the rings.
 */
export class WaterFxSystem implements FeatureSystem {
  readonly name = 'waterfx';
  private offs: (() => void)[] = [];
  // tracked loose bodies
  private readonly hnd = new Float64Array(CAP);
  private readonly st = new Uint8Array(CAP);
  private readonly skips = new Uint8Array(CAP);
  private readonly t0 = new Float32Array(CAP); // sink: seconds since it went under; skip: cooldown
  private readonly sinkS = new Float32Array(CAP);
  private readonly bubT = new Float32Array(CAP);
  private readonly hot = new Uint8Array(CAP);
  private n = 0;
  private scanT = 0;
  private scanFn: (b: RAPIER.RigidBody) => void;
  // the plane's belly skips
  planeSkips = 0;
  private planeCool = 0;
  private planeDryT = 0;
  private bellyFor: object | null = null;
  private belly = 0;
  // the car's skips (counted only: O01 does them)
  carSkips = 0;
  private carVy = 0;
  private carDryT = 0;
  // queue
  private readonly qx = new Float64Array(QCAP);
  private readonly qz = new Float64Array(QCAP);
  private readonly qy = new Float32Array(QCAP);
  private readonly qt = new Float64Array(QCAP);
  private readonly qk = new Uint8Array(QCAP);
  private readonly qs = new Float32Array(QCAP);
  private readonly qid: string[] = [];
  private nq = 0;
  // shore checks
  private shoreT = 0;
  private readonly shoreBits = new Uint32Array(8);
  private readonly shoreBorn = new Float64Array(8);
  // stats
  hammers = 0;
  holes = 0;
  bodySkips = 0;
  sunk = 0;
  shoreHits = 0;
  private lastWing = -1e9;
  private time = 0;

  constructor(private readonly ctx: GameContext) {
    this.scanFn = (b) => this.scanBody(b);
    for (let i = 0; i < QCAP; i++) this.qid.push('');
  }

  private get water(): WaterImpacts | null {
    return (this.ctx.fx as unknown as { waterFx?: WaterImpacts | null }).waterFx ?? null;
  }

  init(): void {
    const ev = this.ctx.events;
    this.offs.push(
      ev.on('meteorImpact', (e) => {
        if (e.onWater) this.onMeteor(e.position, e.size, e.energy, e.radius, e.fragment);
      }),
      ev.on('blast', (e) => this.onBlast(e.position, e.tier, e.fireball)),
      ev.on('planeImpact', (e) => {
        if (e.surface === 'water' && !e.replay) this.onPlaneWater(e.position, e.velocity, e.energy, e.outcome);
      }),
      ev.on('originShift', ({ delta }) => this.shift(delta.x, delta.z)),
      ev.on('carReset', () => {
        this.carSkips = 0;
      }),
      ev.on('physicsBudget.cleanup', () => this.calm()),
    );
  }

  // ═══════════════════════════════ water helpers ═══════════════════════════════

  /** Water level at a LOCAL point when it is real (deep enough) water, else NaN. */
  private waterLevel(x: number, z: number, minDepth = 1.5): number {
    const t = this.ctx.terrain;
    try {
      const w = t?.waterAt?.(x, z);
      if (w === null || w === undefined) {
        // the start city / airport have no terrain water: the sea
        if (this.ctx.world.isDeepWater(x, z)) return CONFIG.world.waterLevel;
        return NaN;
      }
      if (minDepth > 0) {
        let g = w;
        try {
          g = this.ctx.world.groundHeightAt(x, z);
        } catch {
          /* ignore */
        }
        if (Number.isFinite(g) && w - g < minDepth) return NaN;
      }
      return w;
    } catch {
      return NaN;
    }
  }

  // ═══════════════════════════════ events ═══════════════════════════════

  private onMeteor(P: THREE.Vector3, size: string, energy: number, radius: number, frag: boolean): void {
    const fx = this.ctx.fx;
    const wy = this.waterLevel(P.x, P.z, 0);
    const y = Number.isFinite(wy) ? wy : P.y;
    const cls: WaterClass = frag ? (size === 'small' ? 'big' : 'huge') : size === 'small' ? 'big' : size === 'big' ? 'huge' : 'cataclysm';
    // the meteor's F01 blast already threw a classified splash this frame: add only what is bigger
    const L = this.water?.last ?? null;
    const o = this.ctx.origin.offset;
    const near = !!L && L.t >= 0 && this.fxTime() - L.t < 0.2 && Math.abs(L.x - (P.x + o.x)) < 80 && Math.abs(L.z - (P.z + o.z)) < 80;
    _p.set(P.x, y, P.z);
    if (!near || RANK[L.cls] < RANK[cls]) {
      fx.waterImpact?.({ position: _p, velocity: _vel.set(0, -90, 0), size: Math.max(3, Math.min(130, radius * 1.3)), cls, hot: true, energy, source: `meteor ${size}`, moment: false });
    } else {
      // steam over the boiled water is the meteor's own
      fx.steam?.(_p, Math.min(60, 4 + radius * 0.4));
    }
    if (cls === 'cataclysm') this.hammer(_p, y, WFX.hammer.reach * (size === 'extinction' ? 2.2 : 1), 1);
  }

  private onBlast(p: THREE.Vector3, tier: string, fireball: number): void {
    if (this.n > 0) this.markHot(p.x, p.z, Math.max(8, fireball * 2));
    if (tier !== 'nuke' && tier !== 'huge') return;
    const wy = this.waterLevel(p.x, p.z, 3);
    if (!Number.isFinite(wy) || p.y - wy > Math.max(20, fireball * 1.5)) return;
    // FR-0026: a roof over the water was hit / a pond is no sea to punch a hole in
    if (tier === 'huge' ? onStructure(this.ctx, p) : mostlyLand(this.ctx, p.x, p.z, 80)) return;
    _p.set(p.x, wy, p.z);
    if (tier === 'huge') {
      // a fireball touching the sea boils it
      this.ctx.fx.steam?.(_p, Math.min(30, 6 + fireball * 0.5));
      return;
    }
    // nuke on water: the hole, the hammer, a second splash when the hole collapses
    const W = this.water;
    if (!W) return;
    const H = WFX.hole;
    const R = Math.max(60, Math.min(260, H.radius * Math.max(0.6, fireball / 120)));
    W.rings.hole(p.x, p.z, wy, R, H.seconds, this.fxTime());
    this.holes++;
    this.queue(Q_HOLE_END, p.x, p.z, wy, this.fxTime() + H.seconds - 1.2, R, '');
    this.hammer(_p, wy, WFX.hammer.reach * 1.6, 1);
  }

  /** A plane digging its wings in: a spray curtain along the span, thrown forward. */
  private onPlaneWater(pos: THREE.Vector3, vel: THREE.Vector3, energy: number, outcome: string): void {
    if (this.time - this.lastWing < 1.5) return;
    const sp = vel.length();
    if (sp < 15) return;
    this.lastWing = this.time;
    const m = (2 * Math.max(0, energy)) / Math.max(1, sp * sp);
    const span = Math.min(90, Math.max(8, 1.0 * Math.cbrt(Math.max(1, m))));
    const hs = len2(vel.x, vel.z) || 1;
    // the wing axis: horizontal, perpendicular to the travel
    _ax.set(-vel.z / hs, 0, vel.x / hs);
    const wy = this.waterLevel(pos.x, pos.z, 0);
    const y = Number.isFinite(wy) ? wy : pos.y;
    const k = outcome === 'ditching' ? 0.45 : 1;
    const H = Math.min(85, (12 + sp * 0.55) * k);
    const kit = this.kit();
    if (!kit) return;
    try {
      _p.set(pos.x + (vel.x / hs) * span * 0.2, y, pos.z + (vel.z / hs) * span * 0.2);
      _vel.copy(vel);
      waterWall(kit, _p, _ax, span * 0.5, Math.max(3, span * 0.08), _vel, H, y);
    } catch (err) {
      reportError('[waterfx] wing curtain failed', err);
    }
  }

  private kit(): FxKit | null {
    return (this.ctx.fx as unknown as { particleKit?: FxKit | null }).particleKit ?? null;
  }

  private fxTime(): number {
    return (this.ctx.fx as unknown as { time?: number }).time ?? this.time;
  }

  // ═══════════════════════════════ water hammer ═══════════════════════════════

  /** A cataclysm slams everything on the surface within `reach`: loose bodies up + out, ships rolled / capsized. */
  hammer(c: THREE.Vector3, wy: number, reach: number, k: number): void {
    this.hammers++;
    const ctx = this.ctx;
    const H = WFX.hammer;
    const world = ctx.physics.world;
    try {
      ctx.physicsBudget.thawNear(c.x, wy, c.z, reach, 64);
    } catch {
      /* optional */
    }
    const r2 = reach * reach;
    const chassis = ctx.vehicle?.chassis ?? null;
    world.forEachActiveRigidBody((b) => {
      if (!b.isDynamic()) return;
      const t = b.translation(_t as RAPIER.Vector);
      if (t.y > wy + 25 || t.y < wy - 12) return;
      const dx = t.x - c.x, dz = t.z - c.z;
      const d2 = dx * dx + dz * dz;
      if (d2 > r2) return;
      const d = Math.sqrt(d2) || 1;
      const f = k * (1 - d / reach);
      const m = Math.min(b.mass(), 80000);
      _i.x = (dx / d) * H.out * f * m;
      _i.y = H.up * f * m;
      _i.z = (dz / d) * H.out * f * m;
      b.applyImpulse(_i, true);
      _w.x = (Math.random() - 0.5) * 2 * f;
      _w.y = 0;
      _w.z = (Math.random() - 0.5) * 2 * f;
      _tq.x = _w.x * m;
      _tq.y = 0;
      _tq.z = _w.z * m;
      if (b !== chassis) b.applyTorqueImpulse(_tq, true);
    });
    // ships: the crest reaches them at ~60 m/s
    const ships = ctx.ships;
    if (!ships) return;
    try {
      for (const s of ships.list()) {
        const b = s.body;
        if (!s.visual || !b || s.state === 'held' || s.state === 'sinking') continue;
        const p = b.translation(_t as RAPIER.Vector);
        const d = len2(p.x - c.x, p.z - c.z);
        if (d > reach * 1.4) continue;
        this.queue(Q_SHIP, c.x, c.z, wy, this.fxTime() + d / 60, Math.max(0.3, 1 - d / (reach * 1.4)) * k, s.id);
      }
    } catch (err) {
      reportError('[waterfx] ship hammer failed', err);
    }
  }

  private queue(kind: number, x: number, z: number, y: number, due: number, s: number, id: string): void {
    let i = this.nq;
    if (i >= QCAP) {
      // full: drop the soonest-due ship shove (holes are rare and matter more)
      i = -1;
      for (let j = 0; j < this.nq; j++) if (this.qk[j] === Q_SHIP) {
        i = j;
        break;
      }
      if (i < 0) return;
    } else this.nq++;
    this.qk[i] = kind;
    this.qx[i] = x;
    this.qz[i] = z;
    this.qy[i] = y;
    this.qt[i] = due;
    this.qs[i] = s;
    this.qid[i] = id;
  }

  private runQueue(): void {
    const now = this.fxTime();
    for (let i = this.nq - 1; i >= 0; i--) {
      if (now < this.qt[i]) continue;
      const kind = this.qk[i];
      const x = this.qx[i], z = this.qz[i], y = this.qy[i], s = this.qs[i], id = this.qid[i];
      // remove (swap with the last)
      const l = --this.nq;
      this.qk[i] = this.qk[l];
      this.qx[i] = this.qx[l];
      this.qz[i] = this.qz[l];
      this.qy[i] = this.qy[l];
      this.qt[i] = this.qt[l];
      this.qs[i] = this.qs[l];
      this.qid[i] = this.qid[l];
      if (kind === Q_HOLE_END) {
        // the walls of water fall back in: a second, taller column
        _p.set(x, y, z);
        this.ctx.fx.waterImpact?.({ position: _p, velocity: _vel.set(0, 95, 0), size: Math.min(60, s * 0.35), cls: s > 120 ? 'cataclysm' : 'huge', source: 'nuke hole', waterY: y });
        this.ctx.cameraRig.shake(0.4, 1.2);
      } else if (kind === Q_SHIP) {
        const H = WFX.hammer;
        rollShip(this.ctx, id, x, z, s, H.shipPush, H.shipRoll, 60, 3.5);
      }
    }
  }

  // ═══════════════════════════════ skipping + sinking ═══════════════════════════════

  fixedUpdate(dt: number): void {
    this.time += dt;
    if (this.ctx.game.state !== 'driving' && this.ctx.game.state !== 'title' && this.ctx.game.state !== 'menu') return;
    try {
      this.planeSkip(dt);
    } catch (err) {
      reportError('[waterfx] plane skip failed', err);
    }
    this.countCarSkips(dt);
    this.scanT -= dt;
    if (this.scanT <= 0) {
      this.scanT = 0.25;
      this.ctx.physics.world.forEachActiveRigidBody(this.scanFn);
    }
    this.stepBodies(dt);
    if ((this.water?.rings.live ?? 0) > 0) this.bobShips(dt);
  }

  /** Free (dynamic) ships ride the ring waves: their heave follows the crest's rise and fall. */
  private bobShips(dt: number): void {
    const ships = this.ctx.ships;
    const fx = this.ctx.fx;
    if (!ships || !fx.waveAt) return;
    try {
      for (const s of ships.list()) {
        const b = s.body;
        if (!b || !b.isDynamic() || s.state === 'held') continue;
        const t = b.translation(_t as RAPIER.Vector);
        fx.waveAt(t.x, t.z, _wave);
        if (Math.abs(_wave.dhdt) < 0.05) continue;
        const v = b.linvel(_v as RAPIER.Vector);
        const m = b.mass();
        _i.x = 0;
        _i.y = (_wave.dhdt - v.y) * Math.min(1, 2 * dt) * 0.6 * m;
        _i.z = 0;
        b.applyImpulse(_i as RAPIER.Vector, true);
      }
    } catch (err) {
      reportError('[waterfx] ship bob failed', err);
    }
  }

  /** The intact player plane on its belly: a stone skip off the water (P01/breakup keep the rest of the water). */
  private planeSkip(dt: number): void {
    const ctx = this.ctx;
    const P = ctx.planes;
    this.planeCool = Math.max(0, this.planeCool - dt);
    const tr = P?.currentTracked ?? null;
    const body = tr?.body ?? null;
    if (!P?.active || P.crashed || !tr || !body || tr.brokenJoints.size > 0 || ctx.game.mode !== 'plane') {
      this.planeSkips = 0;
      return;
    }
    const vis = tr.visual;
    if (this.bellyFor !== vis) {
      this.bellyFor = vis;
      let lo = 0;
      for (const p of vis.parts) {
        if (p.kind === 'gear') continue;
        lo = Math.min(lo, p.boxCenter.y - p.halfExtents.y);
      }
      this.belly = lo;
    }
    const t = body.translation(_t as RAPIER.Vector);
    const wy = this.waterLevel(t.x, t.z, 0); // depth is checked only at the moment of a skip (ground queries cost)
    if (!Number.isFinite(wy)) {
      this.planeDryT += dt;
      if (this.planeDryT > 3) this.planeSkips = 0;
      return;
    }
    const v = body.linvel(_v as RAPIER.Vector);
    const S = WFX.skip;
    // belly height (the root's down axis × the lowest part box): near level flight only, so the box bottom is enough
    const r = body.rotation(_q as unknown as RAPIER.Rotation);
    _q.set(r.x, r.y, r.z, r.w);
    _ax.set(0, 1, 0).applyQuaternion(_q);
    if (_ax.y < Math.cos((S.maxBank * Math.PI) / 180)) return; // banked / inverted: the wing digs in (breakup)
    const bellyY = t.y + this.belly * _ax.y;
    const gap = bellyY - wy;
    if (gap > 6) {
      this.planeDryT += dt;
      if (this.planeDryT > 3) this.planeSkips = 0;
      return;
    }
    this.planeDryT = 0;
    if (v.y >= 0 || this.planeCool > 0 || gap + v.y * dt > 0.4) return;
    const vh = len2(v.x, v.z);
    const sp = Math.sqrt(vh * vh + v.y * v.y);
    const ang = (Math.atan2(-v.y, Math.max(0.01, vh)) * 180) / Math.PI;
    if (sp < S.minSpeed || ang > S.maxAngle || this.planeSkips >= S.maxSkips) return;
    if (!Number.isFinite(this.waterLevel(t.x, t.z, 2))) return; // shallows: the belly scrapes the bottom instead
    this.planeSkips++;
    this.planeCool = 0.5;
    _v.x = v.x * S.keep;
    _v.y = Math.max(S.minUp, -v.y * S.restitution);
    _v.z = v.z * S.keep;
    body.setLinvel(_v as RAPIER.Vector, true);
    const w = body.angvel(_w as RAPIER.Vector);
    _w.x = w.x * 0.5;
    _w.y = w.y * 0.7;
    _w.z = w.z * 0.5;
    body.setAngvel(_w as RAPIER.Vector, true);
    // the slap: spray sheet + a classified splash under the belly, a camera jolt
    const m = body.mass();
    _p.set(t.x, wy, t.z);
    _vel.set(v.x, v.y, v.z);
    const size = Math.min(16, Math.max(2, Math.cbrt(m) * 0.12 * (0.5 + Math.min(1.5, sp / 60))));
    ctx.fx.waterImpact?.({ position: _p, velocity: _vel, size, source: 'plane skip', energy: 0.5 * m * v.y * v.y * 4 });
    ctx.fx.spraySheet?.(_p, _vel, Math.min(3, 0.6 + vh / 40));
    ctx.cameraRig.shake(Math.min(0.8, 0.25 + m / 4e5), 0.5);
    ctx.events.emit('vibrate', { pattern: [40, 30, 60] });
    this.ctx.events.emit('waterfx.skip', { kind: 'plane', n: this.planeSkips, position: _p });
  }

  /** The car's skips are O01's (src/features/water); F09 counts them for gca.json(). */
  private countCarSkips(dt: number): void {
    const v = this.ctx.vehicle;
    const b = v?.active ? v.chassis : null;
    if (!b || this.ctx.game.mode !== 'car') return;
    const t = b.translation(_t as RAPIER.Vector);
    const wy = this.waterLevel(t.x, t.z, 0);
    const vy = b.linvel(_v as RAPIER.Vector).y;
    if (!Number.isFinite(wy) || t.y > wy + 2.5) {
      this.carDryT += dt;
      if (this.carDryT > 2.5) this.carSkips = 0;
    } else {
      this.carDryT = 0;
      if (this.carVy < -1 && vy > 1.5) {
        this.carSkips++;
        this.ctx.events.emit('waterfx.skip', { kind: 'car', n: this.carSkips, position: _p.set(t.x, wy, t.z) });
      }
    }
    this.carVy = vy;
  }

  /** 4 Hz: fast loose bodies near water become skippers; nothing above CAP. */
  private scanBody(b: RAPIER.RigidBody): void {
    if (this.n >= CAP || !b.isDynamic()) return;
    const ctx = this.ctx;
    if (b === ctx.vehicle?.chassis) return; // O01 owns the car
    const v = b.linvel(_v as RAPIER.Vector);
    const S = WFX.skip;
    if (v.x * v.x + v.y * v.y + v.z * v.z < S.minSpeed * S.minSpeed) return;
    const m = b.mass();
    if (m < 20 || m > 60000) return;
    if (b.numColliders() > 0) {
      const tag = ctx.physics.tagOf(b.collider(0).handle);
      // plane parts: breakup's own water model; ships: theirs; the hero / people: theirs
      if (tag && (tag.kind === 'plane' || tag.kind === 'wreck' || (tag.kind as string) === 'ship' || tag.kind === 'player' || tag.kind === 'npc')) return;
    }
    const h = b.handle;
    for (let i = 0; i < this.n; i++) if (this.hnd[i] === h) return;
    const t = b.translation(_t as RAPIER.Vector);
    const wy = this.waterLevel(t.x, t.z, 2);
    if (!Number.isFinite(wy) || t.y > wy + 40 || t.y < wy - 2) return;
    const i = this.n++;
    this.hnd[i] = h;
    this.st[i] = ST_SKIP;
    this.skips[i] = 0;
    this.t0[i] = 0;
    this.sinkS[i] = 0;
    this.bubT[i] = 0;
    this.hot[i] = 0;
  }

  private drop(i: number): void {
    const l = --this.n;
    this.hnd[i] = this.hnd[l];
    this.st[i] = this.st[l];
    this.skips[i] = this.skips[l];
    this.t0[i] = this.t0[l];
    this.sinkS[i] = this.sinkS[l];
    this.bubT[i] = this.bubT[l];
    this.hot[i] = this.hot[l];
  }

  private stepBodies(dt: number): void {
    const ctx = this.ctx;
    const world = ctx.physics.world;
    const S = WFX.skip;
    const K = WFX.sink;
    for (let i = this.n - 1; i >= 0; i--) {
      const b = world.getRigidBody(this.hnd[i]);
      if (!b || !b.isDynamic() || !b.isEnabled()) {
        this.drop(i);
        continue;
      }
      const t = b.translation(_t as RAPIER.Vector);
      const wy = this.waterLevel(t.x, t.z, 1);
      if (!Number.isFinite(wy)) {
        if (this.st[i] === ST_SKIP && (this.t0[i] += dt) > 3) this.drop(i);
        continue;
      }
      const v = b.linvel(_v as RAPIER.Vector);
      if (this.st[i] === ST_SKIP) {
        this.t0[i] = Math.max(0, this.t0[i] - dt);
        // contact this step?
        if (t.y + v.y * dt > wy + 0.3 || v.y >= 0) {
          if (t.y > wy + 45) this.drop(i);
          continue;
        }
        const vh = len2(v.x, v.z);
        const sp = Math.sqrt(vh * vh + v.y * v.y);
        const ang = (Math.atan2(-v.y, Math.max(0.01, vh)) * 180) / Math.PI;
        const m = b.mass();
        _p.set(t.x, wy, t.z);
        _vel.set(v.x, v.y, v.z);
        if (this.t0[i] <= 0 && sp > S.minSpeed && ang < S.maxAngle && this.skips[i] < S.maxSkips) {
          this.skips[i]++;
          this.bodySkips++;
          this.t0[i] = 0.3;
          _v.x = v.x * S.keep;
          _v.y = Math.max(S.minUp, -v.y * S.restitution);
          _v.z = v.z * S.keep;
          b.setLinvel(_v as RAPIER.Vector, true);
          const w = b.angvel(_w as RAPIER.Vector);
          _w.x *= 0.5;
          _w.z *= 0.5;
          b.setAngvel(_w as RAPIER.Vector, true);
          ctx.fx.spraySheet?.(_p, _vel, Math.min(2.5, vh / 30));
          ctx.fx.splash?.({ position: _p, velocity: _vel, size: Math.min(8, Math.max(1, Math.cbrt(m) * 0.3)) });
          ctx.events.emit('waterfx.skip', { kind: 'body', n: this.skips[i], position: _p });
          continue;
        }
        // digs in: it sinks
        if (t.y < wy + 0.5) {
          this.st[i] = ST_SINK;
          this.t0[i] = 0;
          this.sinkS[i] = K.minS + Math.random() * (K.maxS - K.minS);
          this.bubT[i] = 0;
          this.hot[i] = 0;
        }
        continue;
      }
      // ── sinking: buoyancy fading over sinkS, water drag, nose-down tilt, bubbles + slick ──
      this.t0[i] += dt;
      const depth = wy - t.y;
      if (depth > K.hideDepth) {
        b.sleep();
        this.sunk++;
        this.drop(i);
        continue;
      }
      if (depth < -2) {
        // thrown back out (a wave, a blast): forget it
        if (this.t0[i] > 1) this.drop(i);
        continue;
      }
      if (this.t0[i] > this.sinkS[i] + 8) {
        // resting on a shallow bottom: the physics (and Z05) take it from here
        this.drop(i);
        continue;
      }
      const m = b.mass();
      const g = -CONFIG.physics.gravity;
      const keep = Math.max(0, 1 - this.t0[i] / Math.max(0.5, this.sinkS[i]));
      const sub = Math.min(1, Math.max(0, (depth + 0.8) / 1.6));
      // lift: 105 % of the weight while it floats, fading to 0
      const lift = sub * 1.05 * keep * g * m * dt;
      // drag: velocity damping (water is thick)
      const kd = Math.min(1, K.drag * dt * sub);
      _i.x = -v.x * kd * m;
      _i.y = -v.y * kd * m + lift;
      _i.z = -v.z * kd * m;
      // floating things ride the ring waves
      const fx = ctx.fx;
      if (fx.waveAt && keep > 0.2) {
        fx.waveAt(t.x, t.z, _wave);
        if (_wave.dhdt !== 0) _i.y += (_wave.dhdt - v.y) * Math.min(1, 3 * dt) * m * sub;
      }
      b.applyImpulse(_i as RAPIER.Vector, true);
      // nose-down: a small torque about the horizontal axis across the travel (whichever end is heavier)
      if (sub > 0.5 && keep < 0.8) {
        const vh = len2(v.x, v.z) || 1;
        const tq = K.tilt * m * dt;
        _tq.x = (v.z / vh) * tq;
        _tq.y = 0;
        _tq.z = (-v.x / vh) * tq;
        b.applyTorqueImpulse(_tq, true);
      }
      this.bubT[i] -= dt;
      if (this.bubT[i] <= 0 && depth > -0.5) {
        this.bubT[i] = K.bubbleEvery * (keep > 0.5 ? 1.6 : 1);
        _p.set(t.x, wy, t.z);
        fx.bubbles?.(_p, Math.min(2, 0.5 + Math.cbrt(m) * 0.08));
        if (this.hot[i] === 1 && this.t0[i] > 0.6) {
          this.hot[i] = 2;
          fx.fuelFire?.({ position: _p, size: 3, duration: 18, onWater: true });
        }
      }
    }
  }

  /** Mark bodies near a point as burning (their slick ignites when they sink). */
  markHot(x: number, z: number, r: number): void {
    const world = this.ctx.physics.world;
    for (let i = 0; i < this.n; i++) {
      const b = world.getRigidBody(this.hnd[i]);
      if (!b) continue;
      const t = b.translation(_t as RAPIER.Vector);
      if (len2(t.x - x, t.z - z) < r && this.hot[i] === 0) this.hot[i] = 1;
    }
  }

  // ═══════════════════════════════ per frame ═══════════════════════════════

  update(dt: number): void {
    this.runQueue();
    this.shoreT -= dt;
    if (this.shoreT <= 0 && WFX.shore.enabled) {
      this.shoreT = 0.25;
      try {
        this.shore();
      } catch (err) {
        reportError('[waterfx] shore failed', err);
      }
    }
  }

  /** Ring waves reaching a shore: spray up the beach (16 bearings per ring, each once) + loose bodies pushed inland. */
  private shore(): void {
    const W = this.water;
    if (!W) return;
    const R = W.rings;
    const kit = this.kit();
    const fx = this.ctx.fx;
    for (let i = 0; i < 8; i++) {
      if (!R.ring(i, _ring)) {
        this.shoreBits[i] = 0;
        continue;
      }
      // a new ring in this slot: forget the old bearings
      const born = this.fxTime() - _ring.age;
      if (Math.abs(born - this.shoreBorn[i]) > 0.05) {
        this.shoreBorn[i] = born;
        this.shoreBits[i] = 0;
      }
      if (_ring.amp < WFX.shore.minAmp || _ring.r < 8) continue;
      for (let k = 0; k < 16; k++) {
        if (this.shoreBits[i] & (1 << k)) continue;
        const a = (k / 16) * Math.PI * 2;
        const ca = Math.cos(a), sa = Math.sin(a);
        // FR-0026: the wave breaks at the bank it reached (a pond's wave is a small one), not further inland
        const bank = R.bankAt(i, ca, sa);
        if (_ring.r < bank) continue; // still water there
        const amp = _ring.amp * Math.min(1, bank / 40);
        const x = _ring.x + ca * (bank + 1);
        const z = _ring.z + sa * (bank + 1);
        let g = -1e9;
        try {
          g = this.ctx.world.groundHeightAt(x, z);
        } catch {
          continue;
        }
        this.shoreBits[i] |= 1 << k;
        if (amp < WFX.shore.minAmp) continue;
        this.shoreHits++;
        // the wave breaks on the beach: spray thrown up and inland
        _p.set(x, Math.max(g, _ring.y), z);
        _vel.set(ca * (6 + amp * 4), 3 + amp * 3, sa * (6 + amp * 4));
        fx.spraySheet?.(_p, _vel, Math.min(3, 0.6 + amp));
        if (kit && amp > 1.2) {
          _ax.set(-sa, 0, ca);
          waterWall(kit, _p, _ax, Math.min(60, bank * 0.2), 2, _vel, Math.min(40, 4 + amp * 5), _p.y);
        }
        this.pushInland(x, z, ca, sa, amp);
      }
    }
  }

  private pushInland(x: number, z: number, dx: number, dz: number, amp: number): void {
    const world = this.ctx.physics.world;
    const r = 12 + amp * 4;
    const push = WFX.shore.push * Math.min(2, amp);
    world.forEachActiveRigidBody((b) => {
      if (!b.isDynamic()) return;
      const t = b.translation(_t as RAPIER.Vector);
      if ((t.x - x) * (t.x - x) + (t.z - z) * (t.z - z) > r * r) return;
      const m = Math.min(b.mass(), 30000);
      _i.x = dx * push * m;
      _i.y = push * 0.3 * m;
      _i.z = dz * push * m;
      b.applyImpulse(_i, true);
    });
  }

  private shift(dx: number, dz: number): void {
    for (let i = 0; i < this.nq; i++) {
      this.qx[i] -= dx;
      this.qz[i] -= dz;
    }
  }

  // ═══════════════════════════════ state ═══════════════════════════════

  status(): Record<string, unknown> {
    const W = this.water;
    const L = W?.last;
    const skipping: { id: string; skips: number }[] = [];
    if (this.carSkips > 0) skipping.push({ id: 'car', skips: this.carSkips });
    if (this.planeSkips > 0) skipping.push({ id: 'plane', skips: this.planeSkips });
    let sinking = 0;
    for (let i = 0; i < this.n; i++) {
      if (this.st[i] === ST_SINK) sinking++;
      else if (this.skips[i] > 0) skipping.push({ id: `body.${i}`, skips: this.skips[i] });
    }
    const carSinking = (this.ctx.features as unknown as { water?: { phase?: string } }).water?.phase;
    return {
      rings: W?.rings.live ?? 0,
      ringSlots: W?.rings.max ?? 0,
      skipping,
      sinking: sinking + (carSinking === 'sink' || carSinking === 'float' ? 1 : 0),
      carPhase: carSinking ?? null,
      tracked: this.n,
      impacts: W?.total ?? 0,
      byClass: W ? { ...W.byClass } : null,
      last: L && L.t >= 0 ? { cls: L.cls, x: Math.round(L.x), z: Math.round(L.z), y: Math.round(L.y * 10) / 10, ago: Math.round((this.fxTime() - L.t) * 10) / 10, size: Math.round(L.size), source: L.source } : null,
      hammers: this.hammers,
      holes: this.holes,
      bodySkips: this.bodySkips,
      sunk: this.sunk,
      shoreHits: this.shoreHits,
    };
  }

  /** FR-0026 `splash clear`: every ring wave, hole and coming shower ends now. Returns the rings that were rolling. */
  calm(): number {
    const W = this.water;
    const n = W?.rings.live ?? 0;
    W?.clear();
    this.nq = 0;
    return n;
  }

  clear(): void {
    this.n = 0;
    this.nq = 0;
    this.planeSkips = 0;
    this.carSkips = 0;
  }

  dispose(): void {
    for (const o of this.offs) o();
    this.offs.length = 0;
    this.clear();
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** F09: something skipped off the water (n = its skip count so far). LOCAL position. */
    'waterfx.skip': { kind: 'car' | 'plane' | 'body'; n: number; position: THREE.Vector3 };
  }
}
