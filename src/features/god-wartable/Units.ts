import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { FleetVehicleHandle } from '../fleet/types';
import type { KindId } from '../traffic/kinds';
import type { Mover } from './Orders';
import { WT } from './config';

/**
 * T2-N18 · the war table's units: everything that moves and has a controller we can drive, gathered at 4 Hz around
 * the table's look point. Sources: V01 fleet vehicles (spawned cars, tanks, buses, ex-traffic), P04 sky planes (real
 * tier), R04 traffic cars (data: taken over as fleet vehicles when ordered), SH ships (`ships.ram`). Stable numeric
 * keys per source (fleet id / sky id / traffic slot+seed / ship id hash). Positions LOCAL, refreshed every frame for
 * the drawn ones (traffic through one stable callback, no allocation).
 */
export type UnitSrc = 'fleet' | 'sky' | 'traffic' | 'ship' | 'clones';
export type UnitCls = 'car' | 'truck' | 'bus' | 'tank' | 'plane' | 'ship' | 'army';

export interface Unit {
  key: number;
  src: UnitSrc;
  cls: UnitCls;
  name: string;
  icon: string;
  readonly pos: THREE.Vector3;
  readonly vel: THREE.Vector3;
  yaw: number;
  /** Ring radius (m). */
  size: number;
  orderable: boolean;
  selected: boolean;
  /** Gather stamp of the last time it was seen. */
  seen: number;
  fleet: FleetVehicleHandle | null;
  skyId: number;
  car: number;
  seed: number;
  tKind: KindId | '';
  shipId: string;
  mover: Mover | null;
  /** Saved group bits (7, 8, 9 → 1, 2, 4). */
  groups: number;
  /** Screen position this frame (px; NaN = behind the camera). */
  sx: number;
  sy: number;
  /** Health 0..1 (1 = whole). */
  hp: number;
}

const _c = new THREE.Vector3();
const _rv = { x: 0, y: 0, z: 0 };
const _near: FleetVehicleHandle[] = [];

const TRUCKS = new Set(['truck', 'trailer', 'service', 'machine']);

function fleetCls(h: FleetVehicleHandle): UnitCls {
  const c = h.def.cls;
  if (c === 'bus') return 'bus';
  if (c === 'machine' || (/tank/.test(h.def.id) && !h.def.id.includes('tanker'))) return 'tank';
  if (TRUCKS.has(c) || h.def.mass > 5000) return 'truck';
  return 'car';
}

const KIND_CLS: Record<string, UnitCls> = { bus: 'bus', partybus: 'bus', box: 'truck', semi: 'truck', tanker: 'truck', carrier: 'truck', carrierEmpty: 'truck' };
const CLS_ICON: Record<UnitCls, string> = { car: '🚗', truck: '🚚', bus: '🚌', tank: '🛡', plane: '✈', ship: '🚢', army: '👥' };

let shipHashes = new Map<string, number>();
let shipNext = 1;

export class Units {
  readonly map = new Map<number, Unit>();
  /** Every unit known now (drawn order: fleet / sky / ships first, then traffic). */
  readonly list: Unit[] = [];
  private stamp = 0;
  private gatherT = 0;
  /** Traffic refresh state (stable callback). */
  private ox = 0;
  private oz = 0;
  private trafficAdd = false;
  private trafficLeft = 0;
  private readonly onCar = (car: number, seed: number, x: number, y: number, z: number, yaw: number, speed: number, kind: KindId): void => {
    const key = car * 8 + 2;
    let u = this.map.get(key);
    if (u && u.seed !== seed) {
      this.drop(u);
      u = undefined;
    }
    if (!u) {
      if (!this.trafficAdd || this.trafficLeft <= 0) return;
      this.trafficLeft--;
      u = this.make(key, 'traffic', KIND_CLS[kind] ?? 'car', kind, '');
      u.car = car;
      u.seed = seed;
      u.tKind = kind;
      u.size = KIND_CLS[kind] ? 7 : 3.2;
    }
    u.pos.set(x - this.ox, y + 0.6, z - this.oz);
    u.vel.set(Math.sin(yaw) * speed, 0, Math.cos(yaw) * speed);
    u.yaw = yaw;
    u.seen = this.stamp;
  };

  constructor(private readonly ctx: GameContext) {}

  private make(key: number, src: UnitSrc, cls: UnitCls, name: string, icon: string): Unit {
    const u: Unit = {
      key, src, cls, name, icon: icon || CLS_ICON[cls], pos: new THREE.Vector3(), vel: new THREE.Vector3(), yaw: 0, size: 3,
      orderable: true, selected: false, seen: this.stamp, fleet: null, skyId: -1, car: -1, seed: 0, tKind: '', shipId: '',
      mover: null, groups: 0, sx: NaN, sy: NaN, hp: 1,
    };
    this.map.set(key, u);
    this.list.push(u);
    return u;
  }

  /** Forget a unit (gone / out of view and idle). */
  drop(u: Unit): void {
    this.map.delete(u.key);
    const i = this.list.indexOf(u);
    if (i >= 0) this.list.splice(i, 1);
    u.selected = false;
  }

  /** A traffic unit became a fleet vehicle (take-over): re-key it, keep selection / groups / mover. */
  rekeyFleet(u: Unit, h: FleetVehicleHandle): void {
    this.map.delete(u.key);
    u.key = h.id * 8;
    u.src = 'fleet';
    u.fleet = h;
    u.car = -1;
    this.map.set(u.key, u);
  }

  /**
   * Every frame: gather (at gatherHz) around the LOCAL look point within r, refresh live positions. `keep(u)` = a unit
   * that must stay listed although out of view (selected / ordered).
   */
  update(dt: number, look: THREE.Vector3, r: number, active: boolean): void {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    this.ox = o.x;
    this.oz = o.z;
    this.gatherT -= dt;
    const gather = active && this.gatherT <= 0;
    if (gather) {
      this.gatherT = 1 / Math.max(0.5, WT.gatherHz);
      this.stamp++;
    }
    const max = Math.max(16, WT.maxRings | 0);
    // ── fleet (spawned vehicles, ex-traffic): live positions every frame for the known ones ──
    const fl = ctx.fleet;
    if (fl && gather) {
      _c.copy(look);
      const n = fl.near(_c, r, _near);
      for (let i = 0; i < n && this.list.length < max * 1.5; i++) {
        const h = _near[i];
        if (!h.alive || h.def.cls === 'trailer' || h.def.hidden || (h as { dead?: boolean }).dead) continue;
        const key = h.id * 8;
        let u = this.map.get(key);
        if (!u) {
          u = this.make(key, 'fleet', fleetCls(h), h.def.name, h.def.icon);
          u.fleet = h;
          u.size = Math.max(2.4, h.def.body.length * 0.62);
        }
        u.seen = this.stamp;
      }
      _near.length = 0;
    }
    // ── sky planes (real tier) ──
    const sky = ctx.skyTraffic;
    if (sky && gather) {
      const all = sky.all();
      const r2 = (r * 1.6) * (r * 1.6);
      for (let i = 0; i < all.length; i++) {
        const p = all[i];
        if (p.hit || p.down || (p as { gone?: boolean }).gone) continue;
        const dx = p.pos.x - look.x, dz = p.pos.z - look.z;
        if (dx * dx + dz * dz > r2) continue;
        const key = p.id * 8 + 1;
        let u = this.map.get(key);
        if (!u) {
          u = this.make(key, 'sky', 'plane', p.name || p.type, '✈');
          u.skyId = p.id;
          u.size = Math.max(14, (p.visual?.dims?.length ?? 30) * 0.6);
        }
        u.seen = this.stamp;
      }
    }
    // ── ships ──
    const ships = ctx.ships;
    if (ships && gather) {
      const ls = ships.list();
      const ax = look.x + o.x, az = look.z + o.z;
      const r2 = r * 1.4 * (r * 1.4);
      for (let i = 0; i < ls.length; i++) {
        const s = ls[i];
        if (s.state === 'sinking' || s.state === 'beached') continue;
        const dx = s.ax - ax, dz = s.az - az;
        if (dx * dx + dz * dz > r2) continue;
        let hsh = shipHashes.get(s.id);
        if (hsh === undefined) shipHashes.set(s.id, (hsh = shipNext++));
        const key = hsh * 8 + 3;
        let u = this.map.get(key);
        if (!u) {
          u = this.make(key, 'ship', 'ship', s.id, '🚢');
          u.shipId = s.id;
          u.size = 40;
          u.orderable = !!ships.ram;
        }
        u.seen = this.stamp;
      }
    }
    // ── the clone army (Y12): one unit ──
    const cl = ctx.features.clones;
    if (cl?.centreOf && gather && cl.centreOf(_c)) {
      const key = 5;
      let u = this.map.get(key);
      if (!u) {
        u = this.make(key, 'clones', 'army', `Clone army (${cl.count})`, '👥');
        u.size = 12;
        u.orderable = !!cl.orderAt;
      }
      u.seen = this.stamp;
    }
    // ── traffic: positions every frame (known cars), new ones only on a gather, after the others ──
    const tr = ctx.features.traffic;
    if (tr?.forEachCar && active) {
      this.trafficAdd = gather;
      this.trafficLeft = Math.max(0, max - this.list.length);
      tr.forEachCar(look.x + o.x, look.z + o.z, r, this.onCar);
    }
    // ── live positions + forget the stale ──
    for (let i = this.list.length - 1; i >= 0; i--) {
      const u = this.list[i];
      if (!this.live(u)) {
        if (u.mover) u.mover.dead = true;
        this.drop(u);
        continue;
      }
      if (gather && u.seen < this.stamp - 2 && !u.selected && !u.mover) this.drop(u);
    }
  }

  /** Refresh one unit's live pose; false = it is gone. */
  private live(u: Unit): boolean {
    const ctx = this.ctx;
    switch (u.src) {
      case 'fleet': {
        const h = u.fleet;
        if (!h || !h.alive) return false;
        u.pos.copy(h.position);
        u.pos.y += 0.6;
        u.hp = (h as { dead?: boolean }).dead ? 0 : 1;
        if (u.hp === 0 && !u.mover) return false;
        const b = h.body;
        if (b) {
          const v = b.linvel(_rv);
          u.vel.set(v.x, v.y, v.z);
        }
        return true;
      }
      case 'sky': {
        const p = ctx.skyTraffic?.byId(u.skyId);
        if (!p || p.hit || p.down || (p as { gone?: boolean }).gone) return false;
        u.pos.copy(p.pos);
        u.vel.copy(p.vel);
        u.yaw = p.yaw;
        return true;
      }
      case 'ship': {
        const s = ctx.ships?.get(u.shipId);
        if (!s || s.state === 'sinking') return false;
        const o = ctx.origin.offset;
        u.pos.set(s.ax - o.x, 1, s.az - o.z);
        return true;
      }
      case 'clones': {
        const cl = ctx.features.clones;
        if (!cl?.centreOf || !cl.centreOf(u.pos)) return false;
        u.name = `Clone army (${cl.count})`;
        return true;
      }
      case 'traffic':
        // refreshed by forEachCar; a car not reported this gather window is gone
        return u.seen >= this.stamp - 1;
    }
    return false;
  }

  /** Selected units in list order. */
  selected(out: Unit[]): Unit[] {
    out.length = 0;
    for (const u of this.list) if (u.selected) out.push(u);
    return out;
  }

  clear(): void {
    for (const u of this.list) {
      u.selected = false;
      if (u.mover) u.mover.dead = true;
    }
    this.list.length = 0;
    this.map.clear();
  }

  static resetShipKeys(): void {
    shipHashes = new Map();
    shipNext = 1;
  }
}
