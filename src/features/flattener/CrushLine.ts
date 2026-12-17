import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { DestructibleHandle, DestructibleKind } from '../damage/types';
import type { FleetSystem } from '../fleet/FleetSystem';
import type { FleetVehicle } from '../fleet/FleetVehicle';
import type { FleetVehicleHandle } from '../fleet/types';
import { emitDustRing, emitPuff } from '../heavy/fxkit';
import { crunch } from '../heavy/sfx';
import { KINDS } from '../traffic/kinds';
import { FLAT } from './config';
import type { Stickers } from './Stickers';
import type { FlattenKind } from './types';

/** One crushing contact (a machine's drum or a runaway drum) for this sweep. */
export interface CrushSource {
  /** LOCAL contact point (centre of the drum's ground line). */
  c: THREE.Vector3;
  /** Horizontal unit forward (the travel direction). */
  fx: number;
  fz: number;
  /** Ground normal under the drum. */
  up: THREE.Vector3;
  halfW: number;
  /** Box behind / ahead of the contact line (m). */
  back: number;
  front: number;
  /** m/s along forward. */
  speed: number;
  R: number;
  mega: boolean;
  /** Collapse buildings (false: the Tamper is stopped by a facade). */
  buildings: boolean;
  /** Owner key (cool-downs, rubble bookkeeping). */
  key: number;
  /** Sweep counter (set by the crush line: buildings / trees every 3rd sweep, the bow wave every 6th). */
  tick?: number;
}

export interface CrushResult {
  cars: number;
  buildings: number;
  props: number;
  /** The Tamper met a facade (stop). */
  blocked: boolean;
  /** A building went down this sweep (LOCAL lobby point) or null. */
  building: THREE.Vector3 | null;
}

interface TrafficSimLike {
  queryNear(ax: number, az: number, r: number, out: number[]): number;
  remove(i: number): void;
  x: Float64Array;
  z: Float64Array;
  y: Float32Array;
  yaw: Float32Array;
  kind: Uint8Array | Int32Array | Float32Array;
  col: Float32Array;
  seed?: Float32Array;
  flags: Uint8Array | Uint16Array | Int32Array;
}

interface PendingPile {
  x: number;
  y: number;
  z: number;
  w: number;
  d: number;
  yaw: number;
  color: number;
  key: number;
}

/** Traffic kind → fleet def candidates (first that exists). */
const TRAFFIC_DEF: Record<string, readonly string[]> = {
  hatch: ['hatch'], coupe: ['sedan'], muscle: ['muscle2', 'sports'], suv: ['suv', 'suv2'], taxi: ['taxi'], van: ['van'],
  bus: ['bus'], box: ['boxtruck', 'van'], semi: ['semi', 'boxtruck'], tanker: ['tanker', 'boxtruck'], carrier: ['carrier', 'boxtruck'],
  carrierEmpty: ['carrier', 'boxtruck'], limo: ['limo'], partybus: ['bus'],
};
const PROP_KINDS: readonly DestructibleKind[] = ['prop', 'structure', 'misc', 'glass', 'pipe', 'train', 'plane', 'tree'];
const PROP_COLORS = [0x8a8f99, 0xff7a6b, 0x5cc8d6, 0xffe39a, 0xb8a6e8, 0x9ee0c8, 0x4a4d57];

const _fl: FleetVehicleHandle[] = [];
const _hs: DestructibleHandle[] = [];
const _ids: number[] = [];
const _p = new THREE.Vector3();
const _q = new THREE.Vector3();
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _up = new THREE.Vector3(0, 1, 0);
const _col = new THREE.Color();
const _quat = new THREE.Quaternion();
const _half = new THREE.Vector3();
const _lots: { set: string; lot: number; s: { cx: number; cz: number; y: number; w: number; d: number; h: number; yaw: number; color: number } }[] = [];
const UPV = new THREE.Vector3(0, 1, 0);

/**
 * T6-N10 · The crush line: a box along the front of the drum's ground contact (from `back` behind it to the drum face
 * at car height ahead), swept a few dozen times a second. Fleet cars, R04 traffic, the player car, D01 props and
 * structures, D02 buildings (pressed from the base), trees, and a bow wave that sweeps people aside (never flattened).
 */
export class CrushLine {
  private cool = new Map<number, number>();
  private lotDone = new Map<string, number>();
  private piles: PendingPile[] = [];
  private time = 0;
  private propStickers = 0;
  /** Hook: the player car went under (system pancakes it). */
  onPlayer: ((src: CrushSource) => void) | null = null;
  /** Hook: something was flattened (stats, events, sound). */
  onCrush: ((kind: FlattenKind, at: THREE.Vector3, mass: number, src: CrushSource) => void) | null = null;

  constructor(private ctx: GameContext, private stickers: Stickers) {}

  tick(dt: number): void {
    this.time += dt;
    this.propStickers = 0;
    if (this.cool.size > 256) for (const [k, t] of this.cool) if (t < this.time) this.cool.delete(k);
    if (this.lotDone.size > 512) this.lotDone.clear();
  }

  /** Box test: local (along, across) of a point vs the source box (pad = the thing's half size). */
  private inBox(s: CrushSource, x: number, z: number, padL: number, padW: number): boolean {
    const dx = x - s.c.x, dz = z - s.c.z;
    const along = dx * s.fx + dz * s.fz;
    if (along < -s.back - padL || along > s.front + padL) return false;
    const across = dx * s.fz - dz * s.fx;
    return Math.abs(across) <= s.halfW + padW;
  }

  sweep(s: CrushSource, out: CrushResult): void {
    out.cars = out.buildings = out.props = 0;
    out.blocked = false;
    out.building = null;
    const t = (s.tick = (s.tick ?? 0) + 1);
    this.player(s);
    this.fleet(s, out);
    this.traffic(s, out);
    this.props(s, out);
    if (t % 3 === 0) {
      this.buildings(s, out);
      this.settlePiles(s);
    }
    if (t % 3 === 1) this.trees(s);
    if (t % 6 === 2) this.bow(s);
  }

  // ─────────────────────────────── the player car ───────────────────────────────
  private player(s: CrushSource): void {
    const v = this.ctx.vehicle;
    if (!v.active || !v.object || !this.onPlayer) return;
    const p = v.state.position;
    if (Math.abs(p.y - s.c.y) > s.R * 0.8 + 2) return;
    if (this.inBox(s, p.x, p.z, 1.8, 0.8)) this.onPlayer(s);
  }

  // ─────────────────────────────── fleet cars ───────────────────────────────
  private fleet(s: CrushSource, out: CrushResult): void {
    const ctx = this.ctx;
    const fleet = ctx.fleet as FleetSystem | undefined;
    if (!fleet) return;
    const n = fleet.near(s.c, s.halfW + s.front + 12, _fl);
    for (let j = 0; j < n; j++) {
      const v = _fl[j] as unknown as FleetVehicle;
      if (!v.alive || v.editor) continue;
      const b = v.def.body;
      const p = v.position;
      if (Math.abs(p.y - s.c.y) > s.R + 3) continue;
      if (!this.inBox(s, p.x, p.z, b.length * 0.4 * v.scale, b.width * 0.35 * v.scale)) continue;
      this.flattenFleet(s, v, fleet);
      out.cars++;
    }
    _fl.length = 0;
  }

  private flattenFleet(s: CrushSource, v: FleetVehicle, fleet: FleetSystem): void {
    const ctx = this.ctx;
    const q = v.quaternion;
    const yaw = Math.atan2(2 * (q.w * q.y + q.x * q.z), 1 - 2 * (q.y * q.y + q.x * q.x));
    const p = _p.copy(v.position);
    p.y = this.ground(p.x, p.z, s.c.y);
    const heavy = v.def.cls === 'bus' || v.def.cls === 'truck' || v.def.cls === 'trailer' || v.mass > 5000;
    // the wheels squirt out from both sides like popped buttons
    const ax = s.fz, az = -s.fx; // across (left of travel)
    const ws = v.info.wheels;
    const [w0, w1] = FLAT.crush.wheelV;
    for (let wi = 0; wi < ws.length; wi++) {
      if (v.batch.whHide[v.slot] & (1 << wi)) continue; // already gone
      // which side of the travel line the wheel sits on (world)
      _q.set(ws[wi].x, 0, ws[wi].z).applyQuaternion(q);
      const side = _q.x * ax + _q.z * az >= 0 ? 1 : -1;
      const sp = w0 + Math.random() * (w1 - w0);
      _v.set(ax * side * sp + s.fx * s.speed * 1.3, 2 + Math.random() * 4, az * side * sp + s.fz * s.speed * 1.3);
      _w.set(Math.random() * 30 - 15, Math.random() * 8 - 4, Math.random() * 8 - 4);
      try {
        fleet.flyWheel(v, wi, _v, _w);
      } catch {
        /* parts */
      }
    }
    this.burst(s, p, heavy);
    _col.setHex(v.paintHex());
    this.stickers.addVehicle(v.def.id, _col, p, yaw, s.up, v.info.centerY * 2, v.id * 0.618, false, v.scale);
    const mass = v.mass;
    fleet.despawnVehicle(v);
    this.onCrush?.(heavy ? 'truck' : 'car', p, mass, s);
  }

  /** Glass sideways, dust, a crunch, a 15 % fuel flash under the drum. */
  private burst(s: CrushSource, p: THREE.Vector3, heavy: boolean): void {
    const ctx = this.ctx;
    _q.copy(p).addScaledVector(s.up, 0.9);
    try {
      ctx.fx.glassShards(_q, heavy ? 40 : 22);
      ctx.events.emit('glassBreak', { position: _q, shattered: true });
      ctx.fx.dust(_q, heavy ? 2.2 : 1.2, '#cfc6b8');
    } catch {
      /* fx */
    }
    emitPuff(ctx, _q, _v.set(s.fz, 0.4, -s.fx), 6, 0.75, heavy ? 3.5 : 2.2, 2.2);
    emitPuff(ctx, _q, _v.set(-s.fz, 0.4, s.fx), 6, 0.75, heavy ? 3.5 : 2.2, 2.2);
    crunch(ctx, p, heavy ? 1.2 : 0.85);
    if (Math.random() < FLAT.crush.fuelFlash) {
      const fx = ctx.fx;
      if (typeof fx.blast === 'function') fx.blast({ position: _q.clone(), tier: 'small', radius: 7, impulse: 9, source: 'flattener.fuel', shock: false });
      else ctx.damage?.apply({ position: _q, radius: 7, impulse: 9, kind: 'explosion', source: 'flattener.fuel', legacyEvent: true });
    }
  }

  // ─────────────────────────────── R04 traffic ───────────────────────────────
  private traffic(s: CrushSource, out: CrushResult): void {
    const ctx = this.ctx;
    const sim = (ctx.features as { traffic?: { sim?: TrafficSimLike } }).traffic?.sim;
    if (!sim) return;
    const o = ctx.origin.offset;
    const n = sim.queryNear(s.c.x + o.x, s.c.z + o.z, s.halfW + s.front + 14, _ids);
    for (let j = 0; j < n; j++) {
      const i = _ids[j];
      const k = KINDS[sim.kind[i] as number];
      if (!k) continue;
      const x = sim.x[i] - o.x, z = sim.z[i] - o.z, y = sim.y[i];
      if (Math.abs(y - s.c.y) > s.R + 3) continue;
      if (!this.inBox(s, x, z, k.len * 0.4, k.wid * 0.35)) continue;
      const yaw = sim.yaw[i];
      _p.set(x, this.ground(x, z, y), z);
      _col.setRGB(sim.col[i * 3], sim.col[i * 3 + 1], sim.col[i * 3 + 2]);
      const def = this.defFor(k.id);
      const seed = sim.seed ? sim.seed[i] : i * 0.37;
      sim.remove(i);
      const heavy = k.heavy;
      this.burst(s, _p, heavy);
      try {
        ctx.damage?.debris.burst(_q.copy(_p).addScaledVector(s.up, 0.5), { count: 4, size: 0.45, look: 'metal', color: 0x222226, speed: 11 });
      } catch {
        /* debris */
      }
      this.stickers.addVehicle(def, _col, _p, yaw, s.up, k.hgt, seed, true);
      out.cars++;
      this.onCrush?.(heavy ? 'truck' : 'car', _p, k.mass, s);
    }
    _ids.length = 0;
  }

  private defCache = new Map<string, string>();
  private defFor(kind: string): string {
    let d = this.defCache.get(kind);
    if (d) return d;
    const fleet = this.ctx.fleet;
    const c = TRAFFIC_DEF[kind] ?? ['sedan'];
    d = c.find((id) => !!fleet?.def(id)) ?? 'sedan';
    this.defCache.set(kind, d);
    return d;
  }

  // ─────────────────────────────── D01 props, structures, wagons, parked planes ───────────────────────────────
  private props(s: CrushSource, out: CrushResult): void {
    const dmg = this.ctx.damage;
    if (!dmg) return;
    _p.copy(s.c).addScaledVector(s.up, Math.min(4, s.R));
    _p.x += s.fx * (s.front - s.back) * 0.5;
    _p.z += s.fz * (s.front - s.back) * 0.5;
    const n = dmg.query(_p, s.halfW + (s.front + s.back) * 0.5 + 4, _hs, PROP_KINDS);
    _v.set(s.fx, 0, s.fz);
    for (let j = 0; j < n; j++) {
      const h = _hs[j];
      if (h.dead) continue;
      const sp = h.spec;
      const c = sp.center;
      const hr = sp.half ? Math.max(sp.half.x, sp.half.z) : sp.radius ?? 1;
      if (!this.inBox(s, c.x, c.z, Math.min(hr, 6), Math.min(hr, 6))) continue;
      const until = this.cool.get(h.id);
      if (until !== undefined && until > this.time) continue;
      this.cool.set(h.id, this.time + 3);
      dmg.apply({ position: _q.copy(c), radius: Math.max(2, hr), impulse: 30, damage: FLAT.crush.propDp, kind: 'impact', target: h, dir: _v, source: 'flattener', noDedupe: true, push: true });
      out.props++;
      // pressed flat: a sticker of it lying in the travel direction (≤ 6 per frame)
      if (this.propStickers < 6 && sp.kind !== 'train' && sp.kind !== 'plane') {
        this.propStickers++;
        const tall = sp.height ?? (sp.half ? sp.half.y * 2 : 2);
        const w = Math.max(0.35, Math.min(6, (sp.half ? Math.min(sp.half.x, sp.half.z) * 2 : 0.6))) * FLAT.stickers.spread;
        const l = Math.max(w, Math.min(20, tall)) * FLAT.stickers.spread;
        _q.set(c.x + s.fx * l * 0.5, 0, c.z + s.fz * l * 0.5);
        _q.y = this.ground(_q.x, _q.z, s.c.y);
        const colr = sp.kind === 'tree' ? 0x4f9a5a : PROP_COLORS[h.id % PROP_COLORS.length];
        _col.setHex(colr);
        this.stickers.addFlat(_q, Math.atan2(s.fx, s.fz), s.up, w, l, _col);
      }
      this.onCrush?.(sp.kind === 'tree' ? 'tree' : 'prop', c, 300, s);
    }
    _hs.length = 0;
  }

  // ─────────────────────────────── D02 buildings ───────────────────────────────
  private buildings(s: CrushSource, out: CrushResult): void {
    const ctx = this.ctx;
    const cd = ctx.cityDamage;
    if (!cd) return;
    _lots.length = 0;
    const depth = s.front * 0.6 + 0.5;
    const R = s.halfW + s.front + (s.mega ? 70 : 30);
    const self = this;
    cd.forEachSection(s.c, R, (set, lot, sec) => {
      if (sec.y > s.c.y + Math.max(4, s.R * 0.5) || sec.y + sec.h < s.c.y) return;
      const c = Math.cos(sec.yaw), sn = Math.sin(sec.yaw);
      // the drum front (5 points across) inside the section's footprint?
      for (let k = 0; k < 5; k++) {
        const u = (k / 4) * 2 - 1;
        const px = s.c.x + s.fx * depth + s.fz * u * s.halfW * 0.95;
        const pz = s.c.z + s.fz * depth - s.fx * u * s.halfW * 0.95;
        const dx = px - sec.cx, dz = pz - sec.cz;
        const lx = dx * c - dz * sn, lz = dx * sn + dz * c;
        if (Math.abs(lx) <= sec.w * 0.5 && Math.abs(lz) <= sec.d * 0.5) {
          _lots.push({ set, lot, s: sec });
          return;
        }
      }
    });
    for (const L of _lots) {
      const key = L.set + ':' + L.lot;
      if (this.lotDone.has(key)) continue;
      if (!s.buildings) {
        out.blocked = true;
        // the little roller bumps the facade
        _q.set(s.c.x + s.fx * depth, s.c.y + 1, s.c.z + s.fz * depth);
        const until = this.cool.get(-1 - L.lot);
        if (until === undefined || until < this.time) {
          this.cool.set(-1 - L.lot, this.time + 1.5);
          ctx.damage?.apply({ position: _q, radius: 2.5, impulse: 12, kind: 'impact', source: 'flattener', noDedupe: true });
        }
        continue;
      }
      this.lotDone.set(key, this.time);
      try {
        cd.activate(L.set, L.lot);
        cd.collapse(L.set, L.lot, 0);
      } catch {
        continue;
      }
      const sec = L.s;
      _q.set(sec.cx, sec.y + 4, sec.cz);
      ctx.glass?.shatterSphere(_q, s.mega ? 40 : 10);
      emitDustRing(ctx, _w.set(s.c.x + s.fx * depth, s.c.y, s.c.z + s.fz * depth), s.halfW * 0.7, 18, 9, 0.74, 5);
      out.buildings++;
      out.building = out.building ?? _q.clone();
      this.piles.push({ x: sec.cx, y: sec.y, z: sec.cz, w: sec.w, d: sec.d, yaw: sec.yaw, color: sec.color, key: s.key });
      this.onCrush?.('building', _q, sec.w * sec.d * sec.h * 250, s);
      if (sec.h > 40) ctx.events.emit('bigMoment', { position: _q.clone(), score: 1.8 + Math.min(1.2, sec.h / 100), kind: 'collapse', radius: Math.max(40, sec.h * 0.6), subject: null });
    }
    _lots.length = 0;
    void self;
  }

  /** Once the drum has passed a pressed lot's centre: the rubble is ironed flat (a 0.5 m pile). */
  private settlePiles(s: CrushSource): void {
    const dmg = this.ctx.damage;
    for (let i = this.piles.length - 1; i >= 0; i--) {
      const P = this.piles[i];
      if (P.key !== s.key) continue;
      const along = (P.x - s.c.x) * s.fx + (P.z - s.c.z) * s.fz;
      const across = Math.abs((P.x - s.c.x) * s.fz - (P.z - s.c.z) * s.fx);
      if (along > -s.back && across < s.halfW + 80) continue;
      this.piles.splice(i, 1);
      if (across > s.halfW + Math.max(P.w, P.d)) continue;
      try {
        dmg?.rubble.addPile({ center: _q.set(P.x, P.y, P.z), halfX: P.w * 0.55, halfZ: P.d * 0.55, height: 0.5, yaw: P.yaw, look: 'concrete', color: P.color, smoke: 0.5 });
      } catch {
        /* rubble */
      }
      _col.setHex(P.color || 0xd9d2c5);
      this.stickers.addFlat(_q.set(P.x, this.ground(P.x, P.z, P.y), P.z), P.yaw, UPV, P.w * 1.1, P.d * 1.1, _col);
    }
  }

  /** A source went away (despawn / uncouple): its pending piles settle where they are. */
  forget(key: number): void {
    for (let i = this.piles.length - 1; i >= 0; i--) if (this.piles[i].key === key) this.piles.splice(i, 1);
  }

  // ─────────────────────────────── trees ───────────────────────────────
  private trees(s: CrushSource): void {
    const terr = this.ctx.terrain;
    if (!terr?.hitTrees) return;
    const yaw = Math.atan2(s.fx, s.fz);
    _quat.setFromAxisAngle(_up, yaw);
    const hl = (s.front + s.back) * 0.5 + 1;
    _half.set(s.halfW + 0.5, Math.max(6, s.R), hl);
    _p.set(s.c.x + s.fx * (s.front - s.back) * 0.5, s.c.y + 4, s.c.z + s.fz * (s.front - s.back) * 0.5);
    _v.set(s.fx * Math.max(4, s.speed * 2), 0, s.fz * Math.max(4, s.speed * 2));
    try {
      const n = terr.hitTrees(_p, _quat, _half, _v);
      if (n > 0) this.onCrush?.('tree', _p, 800 * n, s);
    } catch {
      /* terrain */
    }
  }

  // ─────────────────────────────── people: the bow wave (never flattened) ───────────────────────────────
  private bow(s: CrushSource): void {
    const ctx = this.ctx;
    const [b0, b1] = FLAT.crush.bowV;
    const ahead = s.front + (s.mega ? FLAT.crush.bow : 2);
    const r = s.mega ? s.halfW * 0.45 + 4 : 2.4;
    for (let k = -1; k <= 1; k++) {
      const sp = b0 + Math.random() * (b1 - b0);
      const px = s.c.x + s.fx * ahead + s.fz * k * s.halfW * 0.6;
      const pz = s.c.z + s.fz * ahead - s.fx * k * s.halfW * 0.6;
      const vx = s.fx * sp * 0.75 + s.fz * k * sp * 0.7;
      const vz = s.fz * sp * 0.75 - s.fx * k * sp * 0.7;
      _p.set(px, s.c.y + 1, pz);
      try {
        ctx.npcs.ragdollHit?.(px, s.c.y + 1, pz, r, vx, 4, vz);
        ctx.ragdolls?.throwAt(_p, r, vx, 4, vz);
      } catch {
        /* people optional */
      }
    }
  }

  private ground(x: number, z: number, fallback: number): number {
    try {
      const g = this.ctx.world.groundHeightAt(x, z);
      return Number.isFinite(g) ? g : fallback;
    } catch {
      return fallback;
    }
  }

  originShift(dx: number, dz: number): void {
    for (const P of this.piles) {
      P.x -= dx;
      P.z -= dz;
    }
  }

  clear(): void {
    this.piles.length = 0;
    this.lotDone.clear();
    this.cool.clear();
  }
}
