import * as THREE from 'three';
import type RAPIER from '@dimforge/rapier3d-compat';
import { CONFIG } from '../../config';
import { len2 } from '../../core/math';
import { isMobileDevice } from '../../core/Quality';
import type { GameContext } from '../../game/contracts';
import type { SkyPlane } from '../../missiles/AirTraffic';
import type { SkyCtrl } from '../../missiles/skyTraffic';
import type { NavGraph } from '../../nav/NavGraph';
import type { FleetVehicleHandle } from '../fleet/types';
import type { KindId } from '../traffic/kinds';
import { WT } from './config';
import type { Unit, Units } from './Units';

/**
 * T2-N18 · orders and their movers. One `Order` per command (kind, ABSOLUTE target, optional moving target unit,
 * Sync), one `Mover` per unit. Cars (V01 fleet vehicles; R04 traffic cars are taken over as fleet vehicles first) are
 * driven by the fleet's `driveTo` (goal = the next waypoint + the planned speed, every fixed step ≤ driveCap per step,
 * round-robin; the fleet re-aims every physics step and backs up when stuck) along an A* road route (ctx.nav graph, built through ctx.tasks ≤ 4 a frame) or straight, with
 * a turbo shove for kamikaze (older fleets: heading + speed writes with our own stuck reverse). Planes are flown through `skyTraffic.control` (turn-limited,
 * a straight dive onto the target, loiter circles to burn time when synchronised). Ships ram through `ships.ram`.
 * Sync: every unit re-plans its speed each step = remaining path / time left to the common ETA (≥ minSync × cruise).
 */
export type OrderKind = 'attack' | 'converge' | 'scatter' | 'formation' | 'kamikaze' | 'halt';
export const ORDER_KINDS: readonly OrderKind[] = ['attack', 'converge', 'scatter', 'formation', 'kamikaze', 'halt'];
export const ORDER_ICON: Record<OrderKind, string> = { attack: '⚔', converge: '🎯', scatter: '🔀', formation: '▦', kamikaze: '💥', halt: '✋' };
export const ORDER_LABEL: Record<OrderKind, string> = { attack: 'Attack', converge: 'Converge', scatter: 'Scatter', formation: 'Formation', kamikaze: 'Kamikaze', halt: 'Halt' };

export interface Order {
  id: number;
  kind: OrderKind;
  /** ABSOLUTE target (ay = world y of the target surface). */
  ax: number;
  az: number;
  ay: number;
  name: string;
  target: Unit | null;
  sync: boolean;
  /** Game clock at the order, planned seconds to impact (sync: everybody; else the slowest). */
  t0: number;
  eta: number;
  units: number;
  alive: number;
  contact: boolean;
  contactT: number;
  /** Centroid of the units at the order (ABSOLUTE): the anticipation shot looks back toward it. */
  cx: number;
  cz: number;
  /** The director was asked for the anticipation shot (table down). */
  asked: boolean;
}

/** The fleet vehicle's cruise controller fields (FleetVehicle: public, not on the frozen handle interface). */
interface CruiseFields {
  heading: number;
  speed: number;
  ai: 'parked' | 'cruise' | 'none';
  pinned?: boolean;
}

export class Mover {
  dead = false;
  done = false;
  /** Offset of this unit's own target from the order's (formation / scatter), ABSOLUTE metres. */
  ox = 0;
  oz = 0;
  /** Road route: ABSOLUTE x, y, z triples + remaining length from each point to the target. */
  route: number[] | null = null;
  rem: Float64Array | null = null;
  ri = 0;
  routing = false;
  cruise = 20;
  stuckT = 0;
  revT = 0;
  age = 0;
  arrivedT = -1;
  prevAi: 'parked' | 'cruise' | 'none' = 'none';
  prevSpeed = 0;
  prevPinned = false;
  ctrl: SkyCtrl | null = null;
  /** Planned seconds (straight / route estimate at its cruise). */
  eta = 0;
  /** Path length estimate at the order (m). */
  len = 0;
  constructor(readonly unit: Unit, readonly order: Order) {}
}

const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _rv = { x: 0, y: 0, z: 0 };
const _rq = { x: 0, y: 0, z: 0, w: 1 };
const _imp = { x: 0, y: 0, z: 0 };
const _zero = { x: 0, y: 0, z: 0 };
const _sel: Unit[] = [];

/** Traffic kind → a fleet def (first that exists). */
const TAKE_DEF: Record<KindId, string[]> = {
  hatch: ['hatch'], coupe: ['sedan'], muscle: ['muscle2', 'sedan'], suv: ['suv2', 'sedan'], taxi: ['taxi', 'sedan'], van: ['van'],
  bus: ['bus'], box: ['boxtruck', 'van'], semi: ['semi', 'boxtruck'], tanker: ['semi', 'boxtruck'], carrier: ['semi', 'boxtruck'],
  carrierEmpty: ['semi', 'boxtruck'], limo: ['limo', 'sedan'], partybus: ['bus'],
};

const wrap = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));

export class Orders {
  readonly orders: Order[] = [];
  readonly movers: Mover[] = [];
  clock = 0;
  private nextId = 1;
  private rr = 0;
  private routeQueue: Mover[] = [];
  private routeTask = false;
  /** First contact of an order (Table: slow-mo, sound, camera). */
  onContact: ((o: Order) => void) | null = null;

  constructor(private readonly ctx: GameContext, private readonly units: Units) {}

  /** Cruise speed of a unit (m/s). */
  cruiseOf(u: Unit): number {
    if (u.cls === 'plane') {
      const p = this.ctx.skyTraffic?.byId(u.skyId);
      return Math.max(70, p?.cruise ?? WT.planeCruise);
    }
    if (u.cls === 'car') return WT.carCruise;
    if (u.cls === 'tank') return WT.heavyCruise * 0.7;
    return WT.heavyCruise;
  }

  /**
   * Give an order to these units (LOCAL positions in the units). Target ABSOLUTE. Returns the order (null = nobody
   * could take it) and a report.
   */
  issue(kind: OrderKind, ax: number, az: number, ay: number, name: string, target: Unit | null, list: readonly Unit[], sync: boolean): { order: Order | null; text: string } {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    if (!list.length) return { order: null, text: 'error: nothing selected (box-select units first, or `wartable select …`)' };
    if (kind === 'halt') {
      let n = 0;
      for (const u of list) {
        if (u.mover) this.release(u.mover, false);
        if (u.src === 'fleet' && u.fleet?.alive) (u.fleet.setAi('parked'), n++);
        else if (u.src === 'ship' && ctx.ships?.ram) (ctx.ships.ram(u.shipId, NaN, NaN), n++);
        else if (u.src === 'clones' && ctx.features.clones?.orderAt) (ctx.features.clones.orderAt(null, 'you', 'guard'), n++);
        else if (u.src === 'sky') n++;
      }
      return { order: null, text: `✋ ${n} unit${n === 1 ? '' : 's'} halted` };
    }
    // centroid (ABSOLUTE)
    let cx = 0, cz = 0;
    for (const u of list) (cx += u.pos.x), (cz += u.pos.z);
    cx = cx / list.length + o.x;
    cz = cz / list.length + o.z;
    const ord: Order = {
      id: this.nextId++, kind, ax, az, ay, name, target, sync, t0: this.clock, eta: 0, units: 0, alive: 0, contact: false, contactT: -1, cx, cz, asked: false,
    };
    // traffic cars become fleet vehicles first (≤ takeCap)
    let took = 0, skipped = 0;
    _sel.length = 0;
    for (const u of list) {
      if (u.src === 'traffic') {
        if (took >= WT.takeCap || !this.takeOver(u)) {
          skipped++;
          continue;
        }
        took++;
      }
      if (!u.orderable) {
        skipped++;
        continue;
      }
      _sel.push(u);
    }
    if (!_sel.length) return { order: null, text: 'error: none of the selected units can take orders' };
    let maxEta = 0;
    const kam = kind === 'kamikaze';
    for (const u of _sel) {
      if (u.mover) this.release(u.mover, false);
      const m = new Mover(u, ord);
      u.mover = m;
      m.cruise = this.cruiseOf(u) * (kam ? WT.kamikazeK : 1);
      const ux = u.pos.x + o.x, uz = u.pos.z + o.z;
      if (kind === 'formation') {
        m.ox = THREE.MathUtils.clamp(ux - cx, -400, 400);
        m.oz = THREE.MathUtils.clamp(uz - cz, -400, 400);
      } else if (kind === 'scatter') {
        let dx = ux - ax, dz = uz - az;
        const l = len2(dx, dz);
        if (l < 1) {
          const a = (u.key % 97) * 0.37;
          (dx = Math.sin(a)), (dz = Math.cos(a));
        } else (dx /= l), (dz /= l);
        const R = u.cls === 'plane' ? 2500 : 350;
        m.ox = dx * R; // outward point = target + dir × R
        m.oz = dz * R;
      }
      const tx = ax + m.ox, tz = az + m.oz;
      const d = len2(tx - ux, tz - uz);
      if (u.src === 'clones') {
        _p.set(tx - o.x, ay, tz - o.z);
        ctx.features.clones?.orderAt?.(_p, name, 'attack');
        m.len = d;
        m.eta = d / 40;
        m.done = true; // the army steers itself
      } else if (u.src === 'ship') {
        ctx.ships?.ram?.(u.shipId, tx, tz);
        m.len = d;
        m.eta = d / 10;
        m.done = true; // ships steer themselves (SH ram): no mover step
      } else if (u.cls === 'plane') {
        m.len = d;
        m.eta = d / m.cruise;
        if (!this.takePlane(m)) {
          u.mover = null;
          continue;
        }
      } else {
        m.len = d > WT.routeMin ? d * 1.3 : d;
        m.eta = m.len / m.cruise + 2.5;
        this.takeCar(m);
        if (d > WT.routeMin && kind !== 'scatter') {
          m.routing = true;
          this.routeQueue.push(m);
        }
      }
      maxEta = Math.max(maxEta, m.eta);
      this.movers.push(m);
      ord.units++;
    }
    if (!ord.units) return { order: null, text: 'error: no unit could take the order' };
    ord.eta = maxEta;
    ord.alive = ord.units;
    this.orders.push(ord);
    if (this.orders.length > 12) this.orders.shift();
    if (this.routeQueue.length && !this.routeTask) {
      this.routeTask = true;
      ctx.tasks.enqueue('wartable', () => this.routeSome(), 0);
    }
    const tail = skipped ? ` (${skipped} could not: ${took >= WT.takeCap ? 'take-over cap, ' : ''}no controller)` : '';
    const when = sync ? ` · all arrive in ${Math.round(ord.eta)} s` : ` · first in ~${Math.round(Math.min(...this.etas(ord)))} s`;
    return { order: ord, text: `${ORDER_ICON[kind]} ${ORDER_LABEL[kind]}: ${ord.units} unit${ord.units === 1 ? '' : 's'} → ${name}${when}${tail}` };
  }

  private etas(ord: Order): number[] {
    const out: number[] = [];
    for (const m of this.movers) if (m.order === ord) out.push(m.eta);
    return out.length ? out : [0];
  }

  /** A traffic car → a fleet vehicle at its pose and speed (the unit is re-keyed). */
  takeOver(u: Unit): boolean {
    const ctx = this.ctx;
    const tr = ctx.features.traffic;
    const fl = ctx.fleet;
    if (!tr?.take || !fl || !u.tKind) return false;
    let def = '';
    for (const id of TAKE_DEF[u.tKind] ?? ['sedan']) if (fl.def(id)) {
      def = id;
      break;
    }
    if (!def) return false;
    const speed = len2(u.vel.x, u.vel.z);
    if (!tr.take(u.car, u.seed)) return false;
    let h: FleetVehicleHandle | null = null;
    try {
      h = fl.spawn(def, { position: { x: u.pos.x, y: u.pos.y - 0.6, z: u.pos.z }, yaw: u.yaw }, { ai: 'cruise', speed, physics: true, velocity: new THREE.Vector3(Math.sin(u.yaw) * speed, 0, Math.cos(u.yaw) * speed) });
    } catch {
      h = null;
    }
    if (!h) return false;
    this.units.rekeyFleet(u, h);
    return true;
  }

  private takeCar(m: Mover): void {
    const h = m.unit.fleet;
    if (!h?.alive) return;
    const f = h as unknown as CruiseFields;
    m.prevAi = f.ai ?? 'none';
    m.prevSpeed = f.speed ?? 0;
    m.prevPinned = !!f.pinned;
    f.pinned = true;
    // fleet driveTo (T6 v1122): the vehicle re-aims at its goal every physics step (first goal = the target; drive()
    // moves it along the road route); older fleets: plain cruise, drive() writes heading + speed
    const o = this.ctx.origin.offset;
    if (h.driveTo) h.driveTo(m.order.ax + m.ox - o.x, m.order.az + m.oz - o.z, m.cruise * 0.6);
    else h.setAi('cruise', m.cruise * 0.6);
  }

  private takePlane(m: Mover): boolean {
    const sky = this.ctx.skyTraffic;
    if (!sky) return false;
    const id = m.unit.skyId;
    if (!sky.pin(id, 900)) return false;
    m.ctrl = (p: SkyPlane, b: RAPIER.RigidBody, dt: number) => this.fly(m, p, b, dt);
    return sky.control(id, m.ctrl);
  }

  /** Let go of a unit. restore = its owner's AI as before the order; else it coasts (cars) / flies on (planes). */
  release(m: Mover, restore: boolean): void {
    if (m.unit.mover === m) m.unit.mover = null;
    m.dead = true;
    const u = m.unit;
    if (u.src === 'fleet') {
      const h = u.fleet;
      if (h?.alive) {
        const f = h as unknown as CruiseFields;
        f.pinned = m.prevPinned;
        if (restore) h.setAi(m.prevAi, m.prevSpeed);
        else if (f.ai === 'cruise') h.setAi('none');
      }
    } else if (u.src === 'sky') {
      const sky = this.ctx.skyTraffic;
      const p = sky?.byId(u.skyId);
      if (sky && p && p.ctrl === m.ctrl) {
        p.alt = Math.max(p.alt, p.pos.y);
        sky.control(u.skyId, null);
      }
    } else if (u.src === 'ship' && restore) this.ctx.ships?.ram?.(u.shipId, NaN, NaN);
  }

  /** Everything ordered goes back to its owner (leave / unload / reset). */
  releaseAll(restore: boolean): void {
    for (const m of this.movers) if (!m.dead) this.release(m, restore);
    this.movers.length = 0;
    this.orders.length = 0;
    this.routeQueue.length = 0;
  }

  // ─────────────────────────────── routes ───────────────────────────────
  private graph(): NavGraph | null {
    const nav = this.ctx.nav as unknown as { ensureGraph?(minInterval?: number): NavGraph | null };
    try {
      return nav.ensureGraph?.(5) ?? null;
    } catch {
      return null;
    }
  }

  /** ctx.tasks job: ≤ 4 A* routes per call. */
  private routeSome(): boolean {
    const g = this.graph();
    let n = 0;
    while (this.routeQueue.length && n < 4) {
      const m = this.routeQueue.shift()!;
      m.routing = false;
      if (m.dead || m.done || !g || !g.nodeCount) continue;
      n++;
      this.routeOne(g, m);
    }
    if (this.routeQueue.length) return false;
    this.routeTask = false;
    return true;
  }

  private routeOne(g: NavGraph, m: Mover): void {
    const u = m.unit;
    const o = this.ctx.origin.offset;
    const C = CONFIG.nav;
    const ax = u.pos.x + o.x, az = u.pos.z + o.z;
    const tx = m.order.ax + m.ox, tz = m.order.az + m.oz;
    const fx = Math.sin(u.fleet ? this.yawOf(u.fleet) : u.yaw), fz = Math.cos(u.fleet ? this.yawOf(u.fleet) : u.yaw);
    try {
      const start = g.snapStart(ax, az, u.pos.y, fx, fz, C.snapStart, WT.roadSnap);
      if (!start || start.dist > WT.roadSnap) return;
      const goal = g.nearest(tx, tz, WT.roadSnap * 2);
      if (!goal) return;
      const raw = g.route(start, goal, tx, tz, fx, fz, C.uturnPenalty * 0.2, 60000);
      if (!raw || raw.pts.length < 6) return;
      const pts = raw.pts;
      pts.push(tx, m.order.ay, tz);
      const n = pts.length / 3;
      const rem = new Float64Array(n);
      for (let i = n - 2; i >= 0; i--) rem[i] = rem[i + 1] + len2(pts[i * 3 + 3] - pts[i * 3], pts[i * 3 + 5] - pts[i * 3 + 2]);
      m.route = pts;
      m.rem = rem;
      m.ri = 0;
      // the planned length grows to the road length: the order's ETA follows (sync re-plans from it)
      const len = rem[0] + len2(pts[0] - ax, pts[2] - az);
      if (len > m.len) {
        m.len = len;
        m.eta = len / m.cruise + 2.5;
        const ord = m.order;
        const elapsed = this.clock - ord.t0;
        if (!ord.sync && m.eta > ord.eta) ord.eta = m.eta;
        else if (ord.sync && m.eta > ord.eta && m.eta - elapsed > ord.eta - elapsed) ord.eta = Math.min(m.eta, ord.eta * 1.4 + 4);
      }
    } catch {
      /* graph changed under us: straight */
    }
  }

  private yawOf(h: FleetVehicleHandle): number {
    const b = h.body;
    if (!b) return 0;
    const r = b.rotation(_rq);
    return Math.atan2(2 * (r.w * r.y + r.x * r.z), 1 - 2 * (r.y * r.y + r.x * r.x));
  }

  // ─────────────────────────────── per step ───────────────────────────────
  /** Time left to a synchronised order's impact (s, game time). */
  timeLeft(o: Order): number {
    return o.t0 + o.eta - this.clock;
  }

  fixedUpdate(dt: number): void {
    this.clock += dt;
    const ms = this.movers;
    if (!ms.length) return;
    const cap = Math.max(4, (isMobileDevice() ? WT.driveCapPhone : WT.driveCap) | 0);
    let cars = 0;
    for (let i = 0; i < ms.length; i++) if (!ms[i].dead && !ms[i].done && ms[i].unit.src === 'fleet') cars++;
    // round-robin: each car gets a step at least every ceil(cars / cap) steps (its controller holds the last values)
    const n = Math.min(cars, cap);
    let k = 0, guard = 0;
    while (k < n && guard < ms.length) {
      this.rr = (this.rr + 1) % ms.length;
      guard++;
      const m = ms[this.rr];
      if (m.dead || m.done || m.unit.src !== 'fleet') continue;
      k++;
      this.drive(m, dt * Math.max(1, cars / cap));
    }
  }

  private drive(m: Mover, dt: number): void {
    const u = m.unit;
    const h = u.fleet;
    const b = h?.body ?? null;
    if (!h || !h.alive || !b || (h as { dead?: boolean }).dead) {
      m.done = true;
      return;
    }
    m.age += dt;
    // the physics budget sleeps far bodies over its cap: an ordered car keeps waking up (a frozen one thaws)
    if (b.isSleeping()) b.wakeUp();
    const f = h as unknown as CruiseFields;
    const goTo = h.driveTo ? true : false;
    if (!goTo && f.ai !== 'cruise') h.setAi('cruise', f.speed);
    const o = this.ctx.origin.offset;
    const ord = m.order;
    const px = h.position.x, pz = h.position.z;
    const tx = ord.ax + m.ox - o.x, tz = ord.az + m.oz - o.z;
    // next waypoint
    let wx = tx, wz = tz;
    let rem = len2(tx - px, tz - pz);
    const r = m.route;
    if (r && m.rem) {
      const n = r.length / 3;
      while (m.ri < n - 1) {
        const qx = r[m.ri * 3] - o.x, qz = r[m.ri * 3 + 2] - o.z;
        const d = len2(qx - px, qz - pz);
        // reached, or the next point is closer (we passed this one)
        const nx = r[m.ri * 3 + 3] - o.x, nz = r[m.ri * 3 + 5] - o.z;
        if (d < WT.reachR + u.size * 0.5 || len2(nx - px, nz - pz) < len2(nx - qx, nz - qz)) m.ri++;
        else break;
      }
      if (m.ri < n - 1) {
        wx = r[m.ri * 3] - o.x;
        wz = r[m.ri * 3 + 2] - o.z;
        rem = len2(wx - px, wz - pz) + m.rem[m.ri];
      }
    }
    const dTarget = len2(tx - px, tz - pz);
    const ramming = ord.kind === 'attack' || ord.kind === 'converge' || ord.kind === 'kamikaze';
    // speed: sync = remaining / time left, else cruise; stopping orders brake into their spot
    let v = m.cruise;
    if (ord.sync && ord.kind !== 'scatter') {
      const tl = this.timeLeft(ord);
      v = tl > 0.3 ? THREE.MathUtils.clamp(rem / tl, m.cruise * WT.minSync, m.cruise * 1.25) : m.cruise * 1.25;
    }
    if (!ramming) v = Math.min(v, Math.max(0, (dTarget - 3) * 0.7));
    // arrival
    if (dTarget < WT.arriveR + u.size * 0.6 && m.arrivedT < 0) {
      m.arrivedT = m.age;
      this.contact(ord);
      if (!ramming) {
        h.setAi('parked');
        m.done = true;
        return;
      }
    }
    if (m.arrivedT >= 0 && m.age - m.arrivedT > 5) {
      m.done = true; // rammed: it coasts from here
      h.setAi('none');
      return;
    }
    const lv = b.linvel(_rv);
    const sp = len2(lv.x, lv.z);
    const yaw = this.yawOf(h);
    const want = Math.atan2(wx - px, wz - pz);
    if (goTo) {
      // the fleet steers to the waypoint every step, slows into sharp turns and backs up when stuck by itself
      h.driveTo!(wx, wz, v);
    } else if (!this.driveLegacy(m, f, dt, sp, yaw, want, v)) return;
    // kamikaze / late sync: a turbo shove along the nose while below speed and roughly aligned
    if ((ord.kind === 'kamikaze' || (ord.sync && v > m.cruise)) && sp < v && Math.abs(wrap(want - yaw)) < 0.5) {
      const a = 5 * dt * b.mass();
      _imp.x = Math.sin(yaw) * a;
      _imp.y = 0;
      _imp.z = Math.cos(yaw) * a;
      b.applyImpulse(_imp, true);
    }
  }

  /** Fleets without driveTo: write the cruise controller's heading + speed, reverse a moment when stuck. false = reversing. */
  private driveLegacy(m: Mover, f: CruiseFields, dt: number, sp: number, yaw: number, want: number, v: number): boolean {
    if (m.revT > 0) {
      m.revT -= dt;
      f.speed = -6;
      f.heading = yaw;
      return false;
    }
    if (sp < 1 && m.age > 2.5 && v > 2) {
      m.stuckT += dt;
      if (m.stuckT > WT.stuckS) {
        m.stuckT = 0;
        m.revT = WT.reverseS;
      }
    } else m.stuckT = 0;
    f.heading = want;
    f.speed = v;
    return true;
  }

  /** Sky plane controller (AirTraffic calls it every fixed step instead of its own steering). */
  private fly(m: Mover, p: SkyPlane, b: RAPIER.RigidBody, dt: number): void {
    if (m.dead) return;
    m.age += dt;
    const ord = m.order;
    const o = this.ctx.origin.offset;
    const tx = ord.ax + m.ox - o.x, tz = ord.az + m.oz - o.z;
    const ty = ord.ay + (ord.target?.cls === 'plane' ? 0 : 2);
    const t = b.translation(_rv);
    const dx = tx - t.x, dz = tz - t.z;
    const d = len2(dx, dz);
    const ramming = ord.kind === 'attack' || ord.kind === 'converge' || ord.kind === 'kamikaze';
    const vmin = m.cruise * WT.minSync, vmax = m.cruise * 1.2;
    const dy = t.y - ty;
    const path = Math.sqrt(d * d + dy * dy);
    let v = m.cruise;
    let loiter = false;
    if (ord.sync && ramming) {
      const tl = this.timeLeft(ord);
      if (tl > 0.3) {
        v = THREE.MathUtils.clamp(path / tl, vmin, vmax);
        loiter = path / vmin < tl - 3 && d < WT.loiterR * 3;
      } else v = vmax;
    }
    // heading: at the target, or round it (loiter: the tangent of a circle of loiterR)
    let want = Math.atan2(dx, dz);
    if (loiter) {
      const a = Math.atan2(t.x - tx, t.z - tz);
      const R = WT.loiterR;
      // clockwise tangent, pulled onto the circle (toward the target when outside, away inside)
      want = a + Math.PI * 0.5 + THREE.MathUtils.clamp((d - R) / R, -0.6, 0.6);
    }
    const span = p.visual?.dims?.span ?? 30;
    const tMax = span > 45 ? 0.28 : span > 25 ? 0.4 : 0.7;
    const err = wrap(want - p.yaw);
    const turn = THREE.MathUtils.clamp(err * 1.1, -tMax, tMax);
    // vertical: cruise high, then a straight dive onto the target once it is within the dive cone and ahead
    const dive = (ramming ? (ord.kind === 'kamikaze' ? WT.diveDeg : WT.diveDeg * 0.6) : 0) * (Math.PI / 180);
    let vy: number;
    const ahead = Math.abs(err) < 0.25;
    if (ramming && !loiter && ahead && d < Math.max(120, dy / Math.tan(Math.max(0.05, dive)))) {
      vy = -dy / Math.max(1, d) * v; // straight line at it
      vy = THREE.MathUtils.clamp(vy, -v * 0.85, v * 0.4);
      if (m.arrivedT < 0 && path < 40) {
        m.arrivedT = m.age;
        this.contact(ord);
      }
    } else {
      let ground = ty;
      try {
        const g = this.ctx.world.groundHeightAt(t.x + Math.sin(p.yaw) * v * 4, t.z + Math.cos(p.yaw) * v * 4);
        if (Number.isFinite(g)) ground = Math.max(ty, g);
      } catch {
        /* outside */
      }
      const cruiseY = Math.max(ground + Math.max(WT.planeAttackAgl * 3, 220), ramming ? ty + 220 : t.y);
      vy = THREE.MathUtils.clamp((cruiseY - t.y) * 0.4, -12, 12);
      if (!ramming && d < 220 && m.arrivedT < 0) {
        m.arrivedT = m.age;
        m.done = true;
      }
    }
    p.yaw += turn * dt;
    p.turn = turn;
    const sp = Math.sqrt(Math.max(1, v * v - vy * vy));
    const bankT = -Math.atan((turn * v) / 9.81);
    p.bank += (bankT - p.bank) * Math.min(1, dt * 1.5);
    const pitch = Math.asin(THREE.MathUtils.clamp(vy / Math.max(30, v), -0.95, 0.6));
    _e.set(-pitch, p.yaw, p.bank);
    _q.setFromEuler(_e);
    b.setRotation(_q, true);
    b.setAngvel(_zero, true);
    p.speed = v;
    p.vel.set(Math.sin(p.yaw) * sp, vy, Math.cos(p.yaw) * sp);
    b.setLinvel(p.vel, true);
    if (m.done) {
      // formation / scatter reached: give it back to its pilot at this height
      p.alt = t.y;
      this.ctx.skyTraffic?.control(m.unit.skyId, null);
    }
  }

  private contact(o: Order): void {
    if (o.contact) return;
    o.contact = true;
    o.contactT = this.clock;
    this.onContact?.(o);
  }

  /** Per frame: moving targets follow their unit, dead movers drop, finished orders go. */
  update(): void {
    const o = this.ctx.origin.offset;
    for (const ord of this.orders) {
      const tu = ord.target;
      if (tu && !tu.mover?.dead && this.units.map.get(tu.key) === tu) {
        ord.ax = tu.pos.x + o.x;
        ord.az = tu.pos.z + o.z;
        ord.ay = tu.pos.y;
      }
      ord.alive = 0;
    }
    const ms = this.movers;
    for (let i = ms.length - 1; i >= 0; i--) {
      const m = ms[i];
      if (m.unit.src === 'sky' && !m.dead) {
        const p = this.ctx.skyTraffic?.byId(m.unit.skyId);
        if (!p || p.hit || p.down) {
          if (m.order.kind !== 'scatter' && m.order.kind !== 'formation') this.contact(m.order);
          m.done = true;
        } else if (p.ctrl !== m.ctrl) m.done = true; // someone else took it
      }
      if (m.dead || m.done) {
        if (!m.dead) {
          if (m.unit.mover === m) m.unit.mover = null;
          m.dead = true;
          if (m.unit.src === 'fleet' && m.unit.fleet?.alive) (m.unit.fleet as unknown as CruiseFields).pinned = m.prevPinned;
        }
        ms.splice(i, 1);
        if (this.rr >= ms.length) this.rr = 0;
        continue;
      }
      m.order.alive++;
    }
    for (let i = this.orders.length - 1; i >= 0; i--) {
      const ord = this.orders[i];
      if (ord.alive === 0 && this.clock - ord.t0 > 1) this.orders.splice(i, 1);
    }
  }

  /** Shift cached LOCAL data: none (targets and routes are ABSOLUTE). */
  json(): { kind: OrderKind; ax: number; az: number; units: number; eta: number; sync: boolean; contact: boolean }[] {
    return this.orders.map((o) => ({ kind: o.kind, ax: Math.round(o.ax), az: Math.round(o.az), units: o.alive, eta: Math.max(0, +this.timeLeft(o).toFixed(1)), sync: o.sync, contact: o.contact }));
  }
}
