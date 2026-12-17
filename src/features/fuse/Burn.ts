import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import { G, groups, RAPIER } from '../../core/Physics';
import { CELL, RAMP } from '../../fx/textures';
import type { GameContext } from '../../game/contracts';
import type { DestructibleHandle } from '../damage/types';
import type { FleetSystem } from '../fleet/FleetSystem';
import type { FleetVehicle } from '../fleet/FleetVehicle';
import type { FleetVehicleHandle } from '../fleet/types';
import { fxKit } from '../heavy/fxkit';
import { FUSE } from './config';
import type { Render } from './Render';
import type { FuseSound } from './sound';
import { F_KNOT, F_LIVE, type Ring, type Store } from './Store';
import { KIND_NAMES } from './types';

const MAXF = 96;
const SCAN = groups(G.ALL, G.PARKED | G.PLAYER | G.PROP | G.DEBRIS | G.NPC | G.PLANE);
const MAXB = 160;
const _p = new THREE.Vector3();
const _q = new THREE.Vector3();
const _v = new THREE.Vector3();
const _d = new THREE.Vector3();
const _gas = new THREE.Vector3();
const _rot = { x: 0, y: 0, z: 0, w: 1 };
const _pos = { x: 0, y: 0, z: 0 };
const _imp = { x: 0, y: 0, z: 0 };
const _cars: FleetVehicleHandle[] = [];
const rnd = (a: number, b: number) => a + Math.random() * (b - a);

/**
 * T6-N12 · burning. A front = a cursor walking the sample links at its kind's speed (game time: slow-mo slows it).
 * Each sample it leaves is freed (the cord vanishes, a char ribbon stays) after its kind's destruction ran: detcord =
 * a trench of D01 blasts + craters + dirt curtains + glass; slow fuse = fire ticks + wildfire + char; thermite = a
 * glowing melt trench that splits cars and drops building columns. Junctions start new fronts both ways, knots blow
 * big, a ring whose last sample burns fires its lift.
 */
export class Burn {
  readonly cur = new Int32Array(MAXF);
  readonly gen = new Uint32Array(MAXF);
  readonly dir = new Int8Array(MAXF);
  readonly carry = new Float32Array(MAXF);
  readonly kind = new Uint8Array(MAXF);
  readonly wait = new Float32Array(MAXF);
  readonly alive = new Uint8Array(MAXF);
  /** Effect accumulators (m): blast/tick, crater/mark, dirt/ignite, glass/gas. */
  private readonly a0 = new Float32Array(MAXF);
  private readonly a1 = new Float32Array(MAXF);
  private readonly a2 = new Float32Array(MAXF);
  private readonly a3 = new Float32Array(MAXF);
  /** Head position (LOCAL) for the spark / camera. */
  readonly hx = new Float32Array(MAXF);
  readonly hy = new Float32Array(MAXF);
  readonly hz = new Float32Array(MAXF);
  n = 0;
  burntM = 0;
  knotsFired = 0;
  ringsFired = 0;
  /** Live fronts per kind (sound). */
  readonly perKind = new Int32Array(3);
  private readonly knotTimes = new Float32Array(8);
  private knotTi = 0;
  private lastCue = -9;
  private readonly lotT = new Map<string, number>();
  private readonly carDone = new Set<number>();
  /** Ring fire scratch. */
  private shape: RAPIER.Ball | null = null;
  private shapeR = 0;
  private readonly hitBody: number[] = new Array(MAXB).fill(0);
  private hitN = 0;
  private readonly onHit = (col: RAPIER.Collider): boolean => {
    if (this.hitN >= MAXB) return false;
    const body = col.parent();
    if (!body || !body.isDynamic()) return true;
    const h = body.handle;
    for (let i = 0; i < this.hitN; i++) if (this.hitBody[i] === h) return true;
    this.hitBody[this.hitN++] = h;
    return true;
  };
  private readonly ringLots: { set: string; lot: number }[] = [];
  /** The ring being fired (polygon tests inside callbacks). */
  private ringNow: Ring | null = null;

  constructor(private ctx: GameContext, private store: Store, private render: Render, private sound: FuseSound) {}

  get fronts(): number {
    return this.n;
  }

  /** Start a front at sample i walking dir (+1 next, −1 prev). wait = real seconds before it moves. */
  start(i: number, dir: 1 | -1, wait = 0): boolean {
    const S = this.store;
    if (i < 0 || !(S.flags[i] & F_LIVE)) return false;
    for (let f = 0; f < MAXF; f++) {
      if (this.alive[f]) continue;
      this.alive[f] = 1;
      this.cur[f] = i;
      this.gen[f] = S.gen[i];
      this.dir[f] = dir;
      this.carry[f] = 0;
      this.kind[f] = S.kind[i];
      this.wait[f] = wait;
      this.a0[f] = this.a1[f] = this.a2[f] = this.a3[f] = 0;
      this.hx[f] = S.x[i];
      this.hy[f] = S.y[i];
      this.hz[f] = S.z[i];
      this.n++;
      const L = S.lines[S.line[i]];
      if (L) L.lit = true;
      return true;
    }
    return false;
  }

  /** Light a sample from the middle: fronts both ways, the sample itself burns now. */
  ignite(i: number, wait = 0): number {
    const S = this.store;
    if (i < 0 || !(S.flags[i] & F_LIVE)) return 0;
    let n = 0;
    const a = S.next[i], b = S.prev[i];
    if (a >= 0 && this.start(a, 1, wait)) n++;
    if (b >= 0 && this.start(b, -1, wait)) n++;
    this.burnSample(i, -1, 0);
    return n;
  }

  /** Light an end: one front walking inward (or ignite if it has both neighbours). */
  lightEnd(i: number, wait = 0): number {
    const S = this.store;
    if (i < 0 || !(S.flags[i] & F_LIVE)) return 0;
    if (S.next[i] >= 0 && S.prev[i] >= 0) return this.ignite(i, wait);
    if (S.next[i] < 0 && S.prev[i] < 0) {
      this.burnSample(i, -1, 0);
      return 0;
    }
    return this.start(i, S.next[i] >= 0 ? 1 : -1, wait) ? 1 : 0;
  }

  update(dt: number, realDt: number): void {
    if (this.n === 0) return;
    const S = this.store;
    this.perKind.fill(0);
    let shown = 0;
    for (let f = 0; f < MAXF; f++) {
      if (!this.alive[f]) continue;
      if (S.gen[this.cur[f]] !== this.gen[f] || !(S.flags[this.cur[f]] & F_LIVE)) {
        this.kill(f);
        continue;
      }
      this.perKind[this.kind[f]]++;
      if (this.wait[f] > 0) {
        this.wait[f] -= realDt;
        if (shown++ < 24) this.sparkle(f, dt, true);
        continue;
      }
      const k = this.kind[f];
      const speed = k === 0 ? FUSE.speedDet : k === 1 ? FUSE.speedSlow : FUSE.speedThermite;
      this.advance(f, speed * dt);
      if (this.alive[f] && shown++ < 24) this.sparkle(f, dt, false);
    }
    if (this.n === 0) this.ctx.events.emit('fuse.done', { burntM: Math.round(this.burntM) });
  }

  private kill(f: number): void {
    if (!this.alive[f]) return;
    this.alive[f] = 0;
    this.n--;
  }

  private advance(f: number, dist: number): void {
    const S = this.store;
    let guard = 0;
    while (dist > 0 && guard++ < 4096) {
      const c = this.cur[f];
      const nx = this.dir[f] > 0 ? S.next[c] : S.prev[c];
      if (nx < 0) {
        // the end of the cord: the last sample goes up, the front dies
        this.burnSample(c, f, 0);
        this.kill(f);
        return;
      }
      const seg = Math.sqrt((S.x[nx] - S.x[c]) ** 2 + (S.y[nx] - S.y[c]) ** 2 + (S.z[nx] - S.z[c]) ** 2);
      if (this.carry[f] + dist < seg) {
        this.carry[f] += dist;
        const t = this.carry[f] / Math.max(1e-4, seg);
        this.hx[f] = S.x[c] + (S.x[nx] - S.x[c]) * t;
        this.hy[f] = S.y[c] + (S.y[nx] - S.y[c]) * t;
        this.hz[f] = S.z[c] + (S.z[nx] - S.z[c]) * t;
        return;
      }
      dist -= seg - this.carry[f];
      this.carry[f] = 0;
      this.burnSample(c, f, seg, nx);
      if (!this.alive[f]) return;
      if (!(S.flags[nx] & F_LIVE)) {
        this.kill(f);
        return;
      }
      this.cur[f] = nx;
      this.gen[f] = S.gen[nx];
      this.hx[f] = S.x[nx];
      this.hy[f] = S.y[nx];
      this.hz[f] = S.z[nx];
    }
  }

  /** Sample i burns (front f, the segment length to `toward`): effects, char ribbon, junction, ring, free. */
  private burnSample(i: number, f: number, seg: number, toward = -1): void {
    const S = this.store;
    if (!(S.flags[i] & F_LIVE)) return;
    const ctx = this.ctx;
    const k = S.kind[i];
    const x = S.x[i], y = S.y[i], z = S.z[i];
    this.burntM += seg;
    try {
      // the char ribbon over the burnt segment
      if (toward >= 0) this.render.charSeg(x, y, z, S.x[toward], S.y[toward], S.z[toward], S.nx[i], S.ny[i], S.nz[i], k, ctx.engine.time);
      if (f >= 0 && seg > 0) this.effects(f, k, i, seg, toward);
      if (S.flags[i] & F_KNOT) this.knotBlast(x, y, z, k);
    } catch (err) {
      reportError('[fuse] burn effect failed', err);
    }
    // a junction: the flame splits onto the other cord
    const j = S.join[i];
    const ri = S.ring[i];
    S.free(i);
    if (j >= 0 && S.flags[j] & F_LIVE) this.ignite(j);
    if (ri >= 0) {
      const R = S.rings[ri];
      if (R.used && !R.fired && --R.remaining <= 0) this.fireRing(R);
    }
  }

  // ───────────────────────────── per-kind destruction ─────────────────────────────

  private effects(f: number, k: number, i: number, seg: number, toward: number): void {
    const ctx = this.ctx;
    const S = this.store;
    _p.set(S.x[i], S.y[i], S.z[i]);
    if (k === 0) {
      // DETCORD: a trench of blasts racing at 400 m/s
      if ((this.a0[f] += seg) >= FUSE.detSpacing) {
        this.a0[f] = 0;
        _q.copy(_p).y += 0.4;
        ctx.damage?.apply({ position: _q, radius: FUSE.detRadius, impulse: FUSE.detImpulse, kind: 'explosion', source: 'fuse.det', legacyEvent: Math.random() < 0.25 });
        this.liftCars(_p);
        this.gas(_p);
        this.sound.crack(_p, 1);
      }
      if ((this.a1[f] += seg) >= FUSE.detCrater) {
        this.a1[f] = 0;
        ctx.craters?.add({ position: _p, radius: FUSE.detCraterR, kind: 'crater', cut: false, source: 'fuse' });
      }
      if ((this.a2[f] += seg) >= FUSE.detDirt) {
        this.a2[f] = 0;
        this.curtain(_p, FUSE.detDirtH);
      }
      if ((this.a3[f] += seg) >= FUSE.detGlass) {
        this.a3[f] = 0;
        ctx.glass?.shatterSphere(_p, FUSE.detGlassR);
        const kit = fxKit(ctx);
        kit?.flash(_p.x, _p.y + 2, _p.z, 6, 8, 40);
      }
    } else if (k === 1) {
      // SLOW FUSE: fire ticks, the wildfire lit, char marks
      if ((this.a0[f] += seg) >= FUSE.slowTick) {
        this.a0[f] = 0;
        ctx.damage?.apply({ position: _p, radius: FUSE.slowRadius, impulse: 3, kind: 'fire', source: 'fuse.slow', noDedupe: true, push: false });
      }
      if ((this.a1[f] += seg) >= FUSE.slowMark) {
        this.a1[f] = 0;
        ctx.craters?.mark(_p, 0.9, 'scorch', FUSE.markLife);
      }
      if ((this.a2[f] += seg) >= FUSE.slowIgnite) {
        this.a2[f] = 0;
        try {
          ctx.fire?.ignite(_p, 2, 0.7);
        } catch {
          /* D05 */
        }
        this.gas(_p);
      }
    } else {
      // THERMITE: a melt trench, cars split at the line, building columns drop
      if ((this.a0[f] += seg) >= FUSE.thermTick) {
        this.a0[f] = 0;
        ctx.damage?.apply({ position: _p, radius: FUSE.thermRadius, impulse: 6, kind: 'fire', source: 'fuse.thermite', noDedupe: true, push: false });
        if (toward >= 0) _d.set(S.x[toward] - _p.x, 0, S.z[toward] - _p.z);
        else _d.set(1, 0, 0);
        this.splitCars(_p, _d);
        this.columns(_p, _d);
      }
      if ((this.a1[f] += seg) >= FUSE.thermMark) {
        this.a1[f] = 0;
        ctx.craters?.mark(_p, 1.3, 'molten', 120);
      }
      if ((this.a2[f] += seg) >= 6) {
        this.a2[f] = 0;
        this.gas(_p);
        try {
          ctx.fire?.ignite(_p, 1.5, 0.5);
        } catch {
          /* D05 */
        }
      }
    }
  }

  /** D08: a gas main under the cord goes up. */
  private gas(p: THREE.Vector3): void {
    const gas = this.ctx.features.gasmains;
    if (!gas) return;
    try {
      if (gas.nearestNode(p, FUSE.gasReach, _gas, 'any') >= 0) gas.ignite(_gas, FUSE.gasReach + 2);
    } catch {
      /* D08 */
    }
  }

  /** Detcord: fleet cars on the line are thrown up and rolled. */
  private liftCars(p: THREE.Vector3): void {
    const fleet = this.ctx.fleet;
    if (!fleet) return;
    const n = fleet.near(p, FUSE.detRadius, _cars);
    for (let c = 0; c < n; c++) {
      const b = _cars[c].body;
      if (!b || !b.isDynamic()) continue;
      const m = b.mass();
      const up = rnd(FUSE.detLiftMin, FUSE.detLiftMax) * m;
      _imp.x = rnd(-0.15, 0.15) * up;
      _imp.y = up;
      _imp.z = rnd(-0.15, 0.15) * up;
      b.applyImpulse(_imp, true);
      _imp.x = rnd(-1, 1) * m * 1.6;
      _imp.y = rnd(-0.5, 0.5) * m;
      _imp.z = rnd(-1, 1) * m * 1.6;
      b.applyTorqueImpulse(_imp, true);
    }
    _cars.length = 0;
  }

  /** Thermite: a car whose footprint the burning point crosses splits at the cord's plane (V05). */
  private splitCars(p: THREE.Vector3, along: THREE.Vector3): void {
    const fs = this.ctx.fleet as unknown as FleetSystem | undefined;
    if (!fs || typeof fs.near !== 'function' || !fs.damage2) return;
    const n = fs.near(p, FUSE.thermCar + 3, _cars);
    for (let c = 0; c < n; c++) {
      const v = _cars[c] as FleetVehicle;
      if (!v.alive || this.carDone.has(v.id)) continue;
      const dx = v.position.x - p.x, dz = v.position.z - p.z;
      if (dx * dx + dz * dz > FUSE.thermCar * FUSE.thermCar) continue;
      this.carDone.add(v.id);
      // fall away from the cord: perpendicular to it, on the car's side
      _v.set(-along.z, 0, along.x);
      if (_v.lengthSq() < 1e-6) _v.set(1, 0, 0);
      _v.normalize();
      if (_v.x * dx + _v.z * dz < 0) _v.negate();
      try {
        if (fs.damage2.split(v, _v)) this.ctx.fx.sparks(_q.set(v.position.x, v.position.y + 0.8, v.position.z), _v, 1);
      } catch (err) {
        reportError('[fuse] thermite split failed', err);
      }
    }
    _cars.length = 0;
  }

  /** Thermite crossing a D02 building's footprint melts the column: the lot collapses (≤ 1 per thermLotS per lot). */
  private columns(p: THREE.Vector3, _along: THREE.Vector3): void {
    const cd = this.ctx.cityDamage;
    if (!cd) return;
    const now = this.ctx.engine.time;
    this.ringLots.length = 0;
    cd.forEachSection(p, 3, (set, lot, s) => {
      // the point inside the section footprint (yawed box)
      const c = Math.cos(s.yaw), sn = Math.sin(s.yaw);
      const dx = p.x - s.cx, dz = p.z - s.cz;
      const lx = dx * c - dz * sn, lz = dx * sn + dz * c;
      if (Math.abs(lx) > s.w * 0.5 + 0.5 || Math.abs(lz) > s.d * 0.5 + 0.5) return;
      if (p.y > s.y + 4) return;
      this.ringLots.push({ set, lot });
    });
    for (const { set, lot } of this.ringLots) {
      const key = set + ':' + lot;
      const t = this.lotT.get(key);
      if (t !== undefined && now - t < FUSE.thermLotS) continue;
      this.lotT.set(key, now);
      try {
        cd.collapse(set, lot, 0);
        this.ctx.glass?.shatterSphere(p, 12);
      } catch (err) {
        reportError('[fuse] thermite collapse failed', err);
      }
    }
    this.ringLots.length = 0;
  }

  // ───────────────────────────── knots ─────────────────────────────

  private knotBlast(x: number, y: number, z: number, k: number): void {
    const ctx = this.ctx;
    _q.set(x, y + 0.5, z);
    const fx = ctx.fx as { blast?: (o: { position: THREE.Vector3; tier?: 'small' | 'medium' | 'huge'; radius?: number; impulse?: number; source?: string }) => unknown };
    if (fx.blast) fx.blast({ position: _q.clone(), tier: 'medium', radius: FUSE.knotRadius, impulse: FUSE.knotImpulse, source: 'fuse.knot' });
    else ctx.damage?.apply({ position: _q, radius: FUSE.knotRadius, impulse: FUSE.knotImpulse, kind: 'explosion', source: 'fuse.knot', legacyEvent: true });
    ctx.craters?.add({ position: _q.set(x, y, z), radius: FUSE.knotCrater, kind: 'crater', source: 'fuse.knot' });
    ctx.glass?.shatterSphere(_q, 40);
    this.knotsFired++;
    this.sound.crack(_q, 1.6);
    ctx.events.emit('fuse.knot', { position: _q });
    if (k === 2) ctx.fire?.ignite(_q, 6, 1);
    // a burst of knots = a director cue
    const now = ctx.engine.time;
    this.knotTimes[this.knotTi] = now;
    this.knotTi = (this.knotTi + 1) % this.knotTimes.length;
    let recent = 0;
    for (let m = 0; m < this.knotTimes.length; m++) if (now - this.knotTimes[m] <= FUSE.knotBurstS) recent++;
    if (recent >= FUSE.knotBurst && now - this.lastCue > 4) {
      this.lastCue = now;
      ctx.events.emit('bigMoment', { position: new THREE.Vector3(x, y, z), score: 2.4, kind: 'fuse.knots', radius: 60, subject: null });
    }
  }

  // ───────────────────────────── ring charge ─────────────────────────────

  fireRing(R: Ring): void {
    const ctx = this.ctx;
    R.fired = true;
    this.ringsFired++;
    this.ringNow = R;
    const S = this.store;
    const eq = Math.sqrt(R.area / Math.PI);
    const reach = Math.min(FUSE.ringMaxR, R.rMax);
    try {
      const gy = ctx.world.groundHeightAt(R.cx, R.cz);
      const cy = Number.isFinite(gy) ? gy : R.cy;
      _p.set(R.cx, cy, R.cz);
      // 1 · every dynamic body inside the polygon jumps (vy by mass class)
      ctx.physicsBudget?.thawNear(R.cx, cy, R.cz, reach + 10);
      if (!this.shape || Math.abs(this.shapeR - (reach + 6)) > 1) {
        this.shape = new RAPIER.Ball(reach + 6);
        this.shapeR = reach + 6;
      }
      _pos.x = R.cx;
      _pos.y = cy;
      _pos.z = R.cz;
      this.hitN = 0;
      try {
        ctx.physics.world.intersectionsWithShape(_pos, _rot, this.shape, this.onHit, RAPIER.QueryFilterFlags.EXCLUDE_SENSORS, SCAN);
      } catch {
        this.hitN = 0;
      }
      let lifted = 0;
      for (let h = 0; h < this.hitN; h++) {
        const b = ctx.physics.world.getRigidBody(this.hitBody[h]);
        if (!b || !b.isDynamic()) continue;
        const t = b.translation();
        if (!S.inside(R, t.x, t.z) || t.y > cy + 80) continue;
        const m = b.mass();
        const heavy = Math.min(1, Math.max(0, (m - 200) / 20000));
        const vy = (FUSE.ringLiftLight + (FUSE.ringLiftHeavy - FUSE.ringLiftLight) * heavy) * rnd(0.85, 1.15);
        _imp.x = rnd(-1.5, 1.5) * m;
        _imp.y = vy * m;
        _imp.z = rnd(-1.5, 1.5) * m;
        b.applyImpulse(_imp, true);
        _imp.x = rnd(-1, 1) * m * 2;
        _imp.y = rnd(-1, 1) * m;
        _imp.z = rnd(-1, 1) * m * 2;
        b.applyTorqueImpulse(_imp, true);
        lifted++;
      }
      // 2 · D01 at the centroid, only for what stands inside the drawing (no radial push: the lift does that)
      const poly = { px: R.px.slice(0, R.n), pz: R.pz.slice(0, R.n), n: R.n, minX: R.minX, maxX: R.maxX, minZ: R.minZ, maxZ: R.maxZ } as unknown as Ring;
      const skip = (h: DestructibleHandle) => !S.inside(poly, h.spec.center.x, h.spec.center.z);
      ctx.damage?.apply({ position: _q.set(R.cx, cy + 2, R.cz), radius: reach + 4, impulse: 30, kind: 'explosion', source: 'fuse.ring', skip, push: false, falloff: 'none', legacyEvent: true });
      // 3 · D02 buildings inside activate and collapse (their tops are thrown by the lift above)
      const cd = ctx.cityDamage;
      if (cd) {
        this.ringLots.length = 0;
        cd.forEachSection(_p, reach + 10, (set, lot, s) => {
          if (this.ringLots.length >= FUSE.ringLots) return;
          if (!S.inside(R, s.cx, s.cz)) return;
          for (const e of this.ringLots) if (e.set === set && e.lot === lot) return;
          this.ringLots.push({ set, lot });
        });
        for (const { set, lot } of this.ringLots) {
          try {
            cd.activate(set, lot);
            cd.collapse(set, lot, 0);
          } catch (err) {
            reportError('[fuse] ring collapse failed', err);
          }
        }
        this.ringLots.length = 0;
      }
      // 4 · the ground inside drops as one crater the size of the drawing
      ctx.craters?.add({ position: _p, radius: Math.min(FUSE.ringCraterMax, eq), kind: 'crater', cut: true, source: 'fuse.ring', fire: eq > 20 });
      ctx.glass?.shatterSphere(_p, Math.min(200, eq * 1.4));
      // 5 · the show: a dust ring collapsing inward, the boom, the wave, slow-mo, the director
      this.inwardRing(R, cy);
      const fx = ctx.fx as { blast?: (o: { position: THREE.Vector3; tier?: 'small' | 'medium' | 'huge'; radius?: number; damage?: boolean; source?: string; chunks?: boolean }) => unknown };
      fx.blast?.({ position: _p.clone(), tier: eq > 60 ? 'huge' : 'medium', radius: Math.min(60, eq), damage: false, source: 'fuse.ring' });
      ctx.features.shockwave?.spawn({ position: _p.clone(), tier: eq > 80 ? 'huge' : 'medium', strength: 0.7, source: 'fuse.ring', damage: false });
      ctx.game.slowMo(FUSE.ringSlowmo, FUSE.ringSlowmoS);
      ctx.events.emit('fuse.ring', { center: _p, radius: eq, area: R.area });
      ctx.events.emit('bigMoment', { position: _p.clone(), score: 3 + Math.min(1.5, eq / 100), kind: 'fuse.ring', radius: Math.max(40, eq * 1.6), subject: null });
      this.sound.crack(_p, 2);
      if (lifted === 0) ctx.damage?.debris.burst(_q.set(R.cx, cy + 1, R.cz), { count: 14, size: 0.9, look: 'dirt', speed: 16 });
    } catch (err) {
      reportError('[fuse] ring fire failed', err);
    }
    this.ringNow = null;
  }

  /** The ring's visual first: dust thrown from the whole perimeter collapsing toward the centre. */
  private inwardRing(R: Ring, cy: number): void {
    const kit = fxKit(this.ctx);
    if (!kit) return;
    const step = Math.max(1, Math.floor(R.n / Math.round(56 * Math.max(0.4, kit.q))));
    for (let k = 0; k < R.n; k += step) {
      const x = R.px[k], z = R.pz[k];
      let dx = R.cx - x, dz = R.cz - z;
      const d = Math.sqrt(dx * dx + dz * dz) || 1;
      dx /= d;
      dz /= d;
      const sp = d / 1.3;
      for (let m = 0; m < 2; m++) {
        const s = kit.s.reset();
        s.x = x + rnd(-1, 1);
        s.y = kit.ground(x, z) + 0.6 + m * 2;
        s.z = z + rnd(-1, 1);
        s.vx = dx * sp * rnd(0.8, 1.1);
        s.vy = rnd(0.5, 3) + m * 2;
        s.vz = dz * sp * rnd(0.8, 1.1);
        s.air(0.7, kit.wind, 0);
        s.size0 = 3;
        s.size1 = rnd(9, 14);
        s.life = rnd(1.8, 2.6);
        s.rot = rnd(0, 6.28);
        s.spin = rnd(-0.4, 0.4);
        s.turb = 0.3;
        s.cell = CELL.DUST;
        s.ramp = RAMP.DUST;
        s.tint(0.62, 0.56, 0.48, 0.85);
        kit.main.emit(s, kit.time);
      }
      // a hot flash line along the perimeter
      const s = kit.s.reset();
      s.x = x;
      s.y = cy + 1;
      s.z = z;
      s.vy = rnd(4, 10);
      s.air(0.8, kit.wind, 2);
      s.size0 = 4;
      s.size1 = 8;
      s.life = rnd(0.5, 0.9);
      s.cell = CELL.FLAME_A;
      s.ramp = RAMP.FIREBALL;
      s.heat = 2.4;
      kit.glow.emit(s, kit.time);
    }
  }

  // ───────────────────────────── looks ─────────────────────────────

  /** Detcord's dirt curtain: a fast column of dirt, clods and smoke, ~h m tall. */
  private curtain(p: THREE.Vector3, h: number): void {
    const kit = fxKit(this.ctx);
    if (!kit) return;
    const n = Math.max(3, Math.round(7 * kit.q));
    const vTop = Math.sqrt(2 * 9.81 * h);
    for (let m = 0; m < n; m++) {
      const s = kit.s.reset();
      s.x = p.x + rnd(-1.5, 1.5);
      s.y = p.y + rnd(0, 1);
      s.z = p.z + rnd(-1.5, 1.5);
      s.vx = rnd(-2, 2);
      s.vy = vTop * rnd(0.45, 1);
      s.vz = rnd(-2, 2);
      s.air(0.9, kit.wind, -4);
      s.size0 = rnd(1.5, 2.5);
      s.size1 = rnd(5, 9);
      s.life = rnd(2.5, 4.5);
      s.rot = rnd(0, 6.28);
      s.spin = rnd(-0.5, 0.5);
      s.turb = 0.3;
      s.cell = m & 1 ? CELL.SMOKE_A : CELL.DUST;
      s.ramp = RAMP.DUST;
      s.tint(0.46, 0.38, 0.3, 0.9);
      kit.main.emit(s, kit.time);
    }
    for (let m = 0; m < n; m++) {
      const s = kit.s.reset();
      s.x = p.x + rnd(-1, 1);
      s.y = p.y + 0.3;
      s.z = p.z + rnd(-1, 1);
      s.vx = rnd(-4, 4);
      s.vy = vTop * rnd(0.5, 1.1);
      s.vz = rnd(-4, 4);
      s.air(0.2, kit.wind, kit.gravity);
      s.floor = p.y + 0.05;
      s.size0 = s.size1 = rnd(0.15, 0.4);
      s.life = rnd(1.5, 3);
      s.rot = rnd(0, 6.28);
      s.spin = rnd(-8, 8);
      s.cell = CELL.CHIP;
      s.ramp = RAMP.SOLID;
      s.tint(0.36, 0.3, 0.24, 1);
      kit.main.emit(s, kit.time);
    }
    // the flash at its foot
    const s = kit.s.reset();
    s.x = p.x;
    s.y = p.y + 1;
    s.z = p.z;
    s.vy = 6;
    s.size0 = 3;
    s.size1 = 6;
    s.life = 0.35;
    s.cell = CELL.FLAME_B;
    s.ramp = RAMP.FIREBALL;
    s.heat = 2.6;
    kit.glow.emit(s, kit.time);
  }

  /** The spark at a front's head: detcord = a white streak, slow = a sparkler, thermite = a molten white-orange boil. */
  private sparkle(f: number, dt: number, waiting: boolean): void {
    const kit = fxKit(this.ctx);
    if (!kit) return;
    const k = this.kind[f];
    const x = this.hx[f], y = this.hy[f] + 0.15, z = this.hz[f];
    const n = waiting ? 2 : k === 0 ? 4 : k === 1 ? 6 : 5;
    const q = Math.max(0.4, kit.q);
    const cnt = Math.max(1, Math.round(n * q * Math.min(2, dt * 60 + 0.5)));
    for (let m = 0; m < cnt; m++) {
      const s = kit.s.reset();
      s.x = x;
      s.y = y;
      s.z = z;
      const sp = k === 1 ? rnd(2, 6) : k === 0 ? rnd(4, 12) : rnd(1, 3);
      const a = rnd(0, 6.28);
      s.vx = Math.cos(a) * sp;
      s.vy = rnd(1, 4) * (k === 2 ? 0.6 : 1);
      s.vz = Math.sin(a) * sp;
      s.air(0.6, kit.wind, kit.gravity * 0.7);
      s.floor = this.hy[f];
      s.size0 = s.size1 = rnd(0.04, 0.09);
      s.life = rnd(0.25, 0.7);
      s.stretch = 0.04;
      s.heat = rnd(2.8, 4.5);
      s.cell = CELL.SPARK;
      s.ramp = RAMP.SPARK;
      if (k === 2) s.tint(1, 0.7, 0.35, 1);
      kit.glow.emit(s, kit.time);
    }
    // the white-hot core
    const s = kit.s.reset();
    s.x = x;
    s.y = y;
    s.z = z;
    s.size0 = k === 2 ? 1.4 : k === 1 ? 0.55 : 0.9;
    s.size1 = s.size0 * 0.4;
    s.life = 0.12;
    s.cell = CELL.GLOW;
    s.ramp = RAMP.HOTCORE;
    s.heat = 3.5;
    kit.glow.emit(s, kit.time);
    if (k !== 0 && Math.random() < 0.35 * q) {
      // a smoke wisp
      const w = kit.s.reset();
      w.x = x;
      w.y = y + 0.2;
      w.z = z;
      w.vy = rnd(0.6, 1.4);
      w.air(0.6, kit.wind, 0.6);
      w.size0 = 0.3;
      w.size1 = k === 2 ? 3 : 1.6;
      w.life = rnd(1.5, 3);
      w.rot = rnd(0, 6.28);
      w.turb = 0.2;
      w.cell = CELL.WISP;
      w.ramp = k === 2 ? RAMP.SMOKE_LIGHT : RAMP.SMOKE_DARK;
      w.tint(0.7, 0.68, 0.66, 0.55);
      kit.main.emit(w, kit.time);
    }
  }

  /** The head of the most advanced front (for the chase camera): returns false when none. */
  lead(out: THREE.Vector3): boolean {
    for (let f = 0; f < MAXF; f++) {
      if (!this.alive[f] || this.wait[f] > 0) continue;
      out.set(this.hx[f], this.hy[f], this.hz[f]);
      return true;
    }
    return false;
  }

  shift(dx: number, dz: number): void {
    for (let f = 0; f < MAXF; f++) {
      this.hx[f] -= dx;
      this.hz[f] -= dz;
    }
  }

  clear(): void {
    this.alive.fill(0);
    this.n = 0;
    this.carDone.clear();
    this.lotT.clear();
  }

  json(): Record<string, unknown> {
    return { fronts: this.n, burntM: Math.round(this.burntM), knotsFired: this.knotsFired, ringsFired: this.ringsFired, kinds: KIND_NAMES };
  }
}
