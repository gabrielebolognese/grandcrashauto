import * as THREE from 'three';
import { RAPIER } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { len2 } from '../../npc/nogc';
import { HIP } from '../hero/Controller';
import type { HeroSystem } from '../hero/HeroSystem';
import { planeOfCollider, planeRadius, skyPlaneById, skyPlanes } from '../hero/planeHit';
import { realShip, shipDims, shipOfCollider, shipsOf } from '../hero-planes/shipLink';
import { heroFoes, type HeroFoe } from '../hero/foes';
import { HC } from './config';

const DEG = Math.PI / 180;
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _v = new THREE.Vector3();
const _p = new THREE.Vector3();
const _t = { x: 0, y: 0, z: 0 };
const _r = { x: 0, y: 0, z: 0, w: 1 };

/** What a combo can hit. `person` / `car` / `piece` / `prop` move (bodies), `plane` / `ship` move (their frames). */
export type CKind = 'person' | 'car' | 'piece' | 'prop' | 'plane' | 'ship' | 'building' | 'volcano' | 'foe';

/**
 * H03 · the combo's target: what it is, how to find it again every step (collider → body, person ref, sky plane id,
 * ship id + a hull point in the ship's frame), and its LOCAL tracked point / velocity. Static targets (buildings, a
 * volcano's flank) keep their hit point (shifted with the origin).
 */
export class ComboTarget {
  kind: CKind = 'car';
  on = false;
  /** Collider handle (cars, props, pieces, buildings, plane parts), -1 = none. Plain number (Rapier f64 handle). */
  col = -1;
  /** C03 / NPC person ref (> 0 NPC, < 0 bare body). */
  person = 0;
  /** P04 sky plane id. */
  sky = -1;
  ship = '';
  volcano = '';
  /** H09: a fighter (the rival): its body sphere is tracked, its hits go through `foe.hit`. */
  foe: HeroFoe | null = null;
  /** kg (people 75, cars from the body, ships from the hull). */
  mass = 75;
  /** Distance from the tracked point to the surface the fist meets (m). */
  radius = 0.3;
  /** Cars / trucks: half width / half length of the body box (m): the surface along any side (radiusAlong). */
  hw = 0;
  hl = 0;
  /** Cars / trucks: half height of the body box (m), 0 = unknown (see `top`). */
  hh = 0;
  /** Hull length (ships), plane size (m). */
  length = 0;
  label = '';
  /** Can it be launched by the uppercut? (people, cars, trucks, pieces, props, small ships). */
  launchable = true;
  /** LOCAL tracked point (centre / pelvis / hull point) and its velocity (m/s). */
  readonly pos = new THREE.Vector3();
  readonly vel = new THREE.Vector3();
  private readonly prev = new THREE.Vector3();
  /** Point in the target's own frame (ships, planes): the hull / skin point the hero fights at. */
  readonly local = new THREE.Vector3();
  /** Surface normal at the hit point (static / hull targets): where he stands off. */
  readonly normal = new THREE.Vector3(0, 1, 0);
  private hasPrev = false;

  /**
   * Distance from the tracked point to the surface along the horizontal direction (ux, uz) (unit, from the target
   * toward the hero): a bus's flank is 1.3 m out, its nose 6 m. Everything but vehicles: `radius`.
   */
  radiusAlong(ctx: GameContext, ux: number, uz: number): number {
    if (this.hl <= 0 || this.hw <= 0) return this.radius;
    const b = this.body(ctx);
    if (!b) return this.radius;
    const r = b.rotation(_r);
    _q.set(r.x, r.y, r.z, r.w);
    _v.set(0, 0, 1).applyQuaternion(_q);
    const h = len2(_v.x, _v.z);
    if (h < 0.2) return this.radius; // on its nose / tail: no horizontal axis worth trusting
    const fx = _v.x / h, fz = _v.z / h;
    const af = Math.abs(ux * fx + uz * fz);
    const ar = Math.abs(ux * fz - uz * fx);
    const t1 = af > 1e-3 ? this.hl / af : Infinity;
    const t2 = ar > 1e-3 ? this.hw / ar : Infinity;
    const d = Math.min(t1, t2);
    return Number.isFinite(d) ? d + 0.05 : this.radius;
  }

  /** Height of its top surface above the tracked point (m): where a hammer-fist lands. */
  top(): number {
    switch (this.kind) {
      case 'person':
      case 'foe':
        return 0.5; // pelvis → shoulders
      case 'car':
        return this.hh > 0 ? this.hh : this.radius * 0.75;
      case 'piece':
      case 'prop':
        return this.radius;
      case 'plane':
      case 'ship':
        return this.radius;
      default:
        return 0;
    }
  }

  clear(): void {
    this.on = false;
    this.hw = this.hl = this.hh = 0;
    this.col = -1;
    this.person = 0;
    this.sky = -1;
    this.ship = '';
    this.volcano = '';
    this.foe = null;
    this.hasPrev = false;
    this.vel.set(0, 0, 0);
  }

  copyFrom(o: ComboTarget): void {
    this.kind = o.kind;
    this.hw = o.hw;
    this.hl = o.hl;
    this.hh = o.hh;
    this.on = o.on;
    this.col = o.col;
    this.person = o.person;
    this.sky = o.sky;
    this.ship = o.ship;
    this.volcano = o.volcano;
    this.foe = o.foe;
    this.mass = o.mass;
    this.radius = o.radius;
    this.length = o.length;
    this.label = o.label;
    this.launchable = o.launchable;
    this.pos.copy(o.pos);
    this.vel.copy(o.vel);
    this.local.copy(o.local);
    this.normal.copy(o.normal);
    this.hasPrev = false;
  }

  shift(dx: number, dz: number): void {
    this.pos.x -= dx;
    this.pos.z -= dz;
    this.prev.x -= dx;
    this.prev.z -= dz;
  }

  /** The dynamic body of a car / prop / piece (via its collider: traffic swaps kinematic → dynamic on wake). */
  body(ctx: GameContext) {
    if (this.col < 0) return null;
    try {
      const c = ctx.physics.world.getCollider(this.col);
      return c?.parent() ?? null;
    } catch {
      return null;
    }
  }

  /** Refresh pos / vel from the world (once per fixed step). False = the target is gone. */
  refresh(ctx: GameContext, dt: number): boolean {
    if (!this.on) return false;
    this.prev.copy(this.pos);
    let fd = true;
    switch (this.kind) {
      case 'person': {
        const npcs = ctx.npcs;
        if (!npcs.personFrame?.(this.person, _m)) return false;
        this.pos.set(_m.elements[12], _m.elements[13], _m.elements[14]);
        break;
      }
      case 'car':
      case 'piece':
      case 'prop': {
        const b = this.body(ctx);
        if (!b) return false;
        const t = b.translation(_t);
        this.pos.set(t.x, t.y, t.z);
        if (b.isDynamic()) {
          const lv = b.linvel(_t);
          this.vel.set(lv.x, lv.y, lv.z);
          fd = false;
        }
        break;
      }
      case 'foe': {
        const f = this.foe;
        if (!f || !f.hittable()) return false;
        this.pos.copy(f.center);
        this.vel.copy(f.velocity);
        fd = false;
        break;
      }
      case 'plane': {
        const p = skyPlaneById(ctx, this.sky);
        if (!p || p.gone) return false;
        const root = p.visual.root;
        if (!root.parent) return false;
        this.pos.copy(this.local).applyQuaternion(root.quaternion).add(root.position);
        this.vel.copy(p.vel);
        fd = false;
        break;
      }
      case 'ship': {
        const s = realShip(ctx, this.ship);
        if (!s?.body) return false;
        const b = s.body;
        const t = b.translation(_t);
        const r = b.rotation(_r);
        _q.set(r.x, r.y, r.z, r.w);
        this.pos.copy(this.local).applyQuaternion(_q);
        this.pos.x += t.x;
        this.pos.y += t.y;
        this.pos.z += t.z;
        break;
      }
      default:
        // static: building / volcano flank
        this.vel.set(0, 0, 0);
        fd = false;
        break;
    }
    if (fd) {
      if (this.hasPrev && dt > 0) this.vel.subVectors(this.pos, this.prev).multiplyScalar(1 / dt);
      else this.vel.set(0, 0, 0);
    }
    this.hasPrev = true;
    return true;
  }
}

// ─────────────────────────────── setters (acquisition) ───────────────────────────────

/** A car / truck / bus by collider (traffic, parked, fleet). */
export function setCar(ctx: GameContext, t: ComboTarget, col: number, label = 'car'): boolean {
  t.clear();
  t.kind = 'car';
  t.col = col;
  t.on = true;
  const b = t.body(ctx);
  if (!b) {
    t.on = false;
    return false;
  }
  const m = b.isDynamic() ? b.mass() : 1400;
  t.mass = m > 1 ? m : 1400;
  // a sedan's half width ~0.95 m, a bus ~1.3
  t.radius = t.mass > 6000 ? 1.4 : t.mass > 3000 ? 1.15 : 1;
  t.label = t.mass > 6000 ? 'truck' : label;
  t.launchable = true;
  t.length = t.mass > 6000 ? 11 : 4.6;
  // the body box: the collider's own half extents when it is a cuboid, else by mass
  t.hw = t.mass > 6000 ? 1.3 : t.mass > 3000 ? 1.05 : 0.95;
  t.hl = t.mass > 6000 ? 5.6 : t.mass > 3000 ? 2.7 : 2.3;
  t.hh = t.mass > 6000 ? 1.5 : t.mass > 3000 ? 1.0 : 0.7;
  try {
    const c = ctx.physics.world.getCollider(col);
    const he = c && c.shapeType() === RAPIER.ShapeType.Cuboid ? c.halfExtents() : null;
    if (he && he.x > 0.4 && he.z > 0.8) {
      t.hw = Math.max(he.x, Math.min(he.z, t.hw));
      t.hl = Math.max(he.z, t.hl * 0.6);
      t.length = t.hl * 2;
      // the top above the tracked point (the body origin): the box may sit higher on its body (fleet colY)
      if (he.y > 0.3 && he.y < 3) {
        const cy = c.translation(_t).y;
        const by = b.translation(_t).y;
        const top = cy - by + he.y;
        if (top > 0.3 && top < 4.5) t.hh = top;
      }
    }
  } catch {
    /* not a cuboid */
  }
  const p = b.translation(_t);
  t.pos.set(p.x, p.y, p.z);
  return true;
}

/** H09: a fighter (the rival): tracked by its own body sphere every step. */
export function setFoe(t: ComboTarget, f: HeroFoe): boolean {
  t.clear();
  if (!f.hittable()) return false;
  t.kind = 'foe';
  t.foe = f;
  t.mass = 95;
  t.radius = 0.34;
  t.length = 1.9;
  t.label = f.label;
  t.launchable = true;
  t.pos.copy(f.center);
  t.vel.copy(f.velocity);
  t.on = true;
  return true;
}

/** H09: the nearest hittable foe within reach inside the cone (any foe within `close` m regardless of the cone). */
export function nearestFoe(c: THREE.Vector3, fx: number, fz: number, reach: number, cosMin: number, close: number): HeroFoe | null {
  const foes = heroFoes();
  let best: HeroFoe | null = null;
  let bd = Infinity;
  for (let i = 0; i < foes.length; i++) {
    const f = foes[i];
    if (!f.hittable()) continue;
    const dx = f.center.x - c.x, dy = f.center.y - c.y, dz = f.center.z - c.z;
    const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (d > reach || d >= bd) continue;
    const h = len2(dx, dz);
    if (d > close && h > 1 && (dx * fx + dz * fz) / h < cosMin) continue;
    bd = d;
    best = f;
  }
  return best;
}

/** A person (standing, walking, knocked, flying as a ragdoll, lying) by person ref. */
export function setPerson(ctx: GameContext, t: ComboTarget, ref: number): boolean {
  t.clear();
  if (!ref || !ctx.npcs.personFrame?.(ref, _m)) return false;
  t.kind = 'person';
  t.person = ref;
  t.mass = 75;
  t.radius = 0.28;
  t.length = 1.8;
  t.label = 'person';
  t.launchable = true;
  t.pos.set(_m.elements[12], _m.elements[13], _m.elements[14]);
  t.on = true;
  return true;
}

/** A real sky plane: fights at `at` (LOCAL, on / near its skin), else its centre. */
export function setPlane(ctx: GameContext, t: ComboTarget, id: number, at: THREE.Vector3 | null): boolean {
  t.clear();
  const p = skyPlaneById(ctx, id);
  if (!p || p.gone) return false;
  const root = p.visual.root;
  t.kind = 'plane';
  t.sky = id;
  t.mass = 60000;
  t.length = planeRadius(p.visual) * 2;
  t.radius = 0.6;
  t.label = p.name.split(' · ')[0] || 'plane';
  t.launchable = false;
  if (at) {
    // the hit point in the plane's frame, pulled 70 % toward the fuselage axis so the fists meet metal
    _q.copy(root.quaternion).invert();
    t.local.copy(at).sub(root.position).applyQuaternion(_q);
    t.local.x *= 0.7;
    t.local.y *= 0.7;
  } else t.local.set(0, 0, 0);
  t.pos.copy(t.local).applyQuaternion(root.quaternion).add(root.position);
  t.on = true;
  return true;
}

/** A ship: fights at the LOCAL hull point `at` (normal = the hull's outward side). */
export function setShip(ctx: GameContext, t: ComboTarget, id: string, at: THREE.Vector3, n: THREE.Vector3): boolean {
  t.clear();
  const s = realShip(ctx, id);
  if (!s?.body || !s.visual) return false;
  const b = s.body;
  const tr = b.translation(_t);
  const r = b.rotation(_r);
  _q.set(r.x, r.y, r.z, r.w).invert();
  t.local.set(at.x - tr.x, at.y - tr.y, at.z - tr.z).applyQuaternion(_q);
  const d = shipDims(s.visual);
  t.kind = 'ship';
  t.ship = id;
  t.mass = Math.max(5000, d.massT * 1000);
  t.length = d.L;
  t.radius = 0.2;
  t.label = s.name || 'ship';
  t.launchable = d.L < HC.shipSnapLen;
  t.normal.copy(n);
  t.pos.copy(at);
  t.on = true;
  return true;
}

/** A fixed point: a building facade, a static prop, a volcano flank. */
export function setStatic(t: ComboTarget, kind: 'building' | 'volcano' | 'prop', at: THREE.Vector3, n: THREE.Vector3, col: number, label: string): void {
  t.clear();
  t.kind = kind;
  t.col = col;
  t.mass = Infinity;
  t.radius = 0.15;
  t.length = 0;
  t.label = label;
  t.launchable = false;
  t.pos.copy(at);
  t.normal.copy(n);
  t.on = true;
}

/** A loose dynamic body (wreck piece, prop, debris): tracked by its collider. */
export function setPiece(ctx: GameContext, t: ComboTarget, col: number, kind: 'piece' | 'prop', label: string): boolean {
  t.clear();
  t.kind = kind;
  t.col = col;
  t.on = true;
  const b = t.body(ctx);
  if (!b || !b.isDynamic()) {
    t.on = false;
    return false;
  }
  t.mass = Math.max(5, b.mass());
  t.radius = Math.min(2, 0.3 + Math.cbrt(t.mass) * 0.05);
  t.length = t.radius * 2;
  t.label = label;
  t.launchable = true;
  const p = b.translation(_t);
  t.pos.set(p.x, p.y, p.z);
  return true;
}

/** Volcano under a LOCAL point (E01 / B09): its id + name, or null. */
export function volcanoAt(ctx: GameContext, p: THREE.Vector3): { id: string; name: string } | null {
  const er = ctx.features.eruption;
  if (!er) return null;
  const off = ctx.origin.offset;
  const ax = p.x + off.x, az = p.z + off.z;
  try {
    for (const v of er.volcanoes(ax, az, 6000)) {
      const d = len2(v.ax - ax, v.az - az);
      if (d < v.coneR * 1.05 && p.y > v.baseY - 30 && p.y < v.peakY + 120) return { id: v.id, name: v.name };
    }
  } catch {
    /* no volcano source */
  }
  return null;
}

// ─────────────────────────────── acquisition ───────────────────────────────

/**
 * Find a combo target for the hero (LOCAL): the crosshair target within reach (H01 targeting) first, else the nearest
 * person / car / sky plane within `reach` m inside the cone around the look (horizontal; phones: wider = "in view").
 * Fills `t` and returns true; false = nothing to fight (FIRE falls through to H01 punches / H02 blasts).
 */
export function acquire(ctx: GameContext, sys: HeroSystem, t: ComboTarget, reach: number, coneDeg: number): boolean {
  const s = sys.ctl.state;
  const c = s.position;
  // 0) H09: a rival in reach always wins (the fight is on): in the cone, or within 8 m anywhere
  if (heroFoes().length) {
    const f = nearestFoe(c, Math.sin(s.yaw), Math.cos(s.yaw), reach, Math.cos(coneDeg * DEG), 8);
    if (f && setFoe(t, f)) return true;
  }
  // 1) the crosshair
  const aim = sys.aimNow();
  if (aim) {
    const ref = aim.ref;
    const col = typeof ref === 'number' ? ref : -1;
    switch (aim.kind) {
      case 'car':
        if (aim.distance <= reach + 2 && col >= 0 && setCar(ctx, t, col)) return true;
        break;
      case 'npc': {
        if (aim.distance > reach + 1) break;
        const pr = ctx.npcs.personAt?.(aim.point.x, aim.point.y, aim.point.z, 1.2) ?? 0;
        if (pr && setPerson(ctx, t, pr)) return true;
        break;
      }
      case 'plane': {
        if (aim.locked && typeof ref === 'number') {
          const p = skyPlaneById(ctx, ref);
          if (p && aim.distance <= reach + planeRadius(p.visual) && setPlane(ctx, t, ref, null)) return true;
        } else if (col >= 0 && aim.distance <= reach + 2) {
          const pl = planeOfCollider(ctx, col);
          if (pl?.ref.sky && setPlane(ctx, t, pl.ref.sky.id, aim.point)) return true;
        }
        break;
      }
      case 'ship': {
        if (aim.distance > reach + 2 || col < 0) break;
        const id = shipOfCollider(ctx, col);
        if (id && setShip(ctx, t, id, aim.point, aim.normal)) return true;
        break;
      }
      case 'building':
        if (aim.distance <= reach + 1) {
          setStatic(t, 'building', aim.point, aim.normal, col, 'building');
          return true;
        }
        break;
      case 'prop':
      case 'piece':
        if (aim.distance <= reach + 1 && col >= 0) {
          if (setPiece(ctx, t, col, aim.kind === 'piece' ? 'piece' : 'prop', aim.kind === 'piece' ? 'wreck' : 'prop')) return true;
          setStatic(t, 'prop', aim.point, aim.normal, col, 'prop');
          return true;
        }
        break;
      case 'ground': {
        if (aim.distance > reach + 1) break;
        const v = volcanoAt(ctx, aim.point);
        if (v) {
          setStatic(t, 'volcano', aim.point, aim.normal, col, v.name);
          t.volcano = v.id;
          return true;
        }
        break;
      }
      default:
        break;
    }
  }
  // 2) the nearest valid target in the cone
  const fx = Math.sin(s.yaw), fz = Math.cos(s.yaw);
  const cosMin = Math.cos(coneDeg * DEG);
  let best = Infinity;
  let kind = 0; // 1 person, 2 car, 3 plane
  let plane = -1;
  const dp = ctx.npcs.nearestPerson?.(c.x, c.y - HIP + 1, c.z, reach, fx, fz, cosMin, _p) ?? -1;
  let pref = 0;
  if (dp >= 0) {
    pref = ctx.npcs.personAt?.(_p.x, _p.y + 1, _p.z, 1.2) ?? 0;
    if (pref) {
      best = dp;
      kind = 1;
    }
  }
  const dc = sys.melee.nearestCar(c, reach + 2.2, fx, fz, cosMin, _v);
  const carCol = sys.melee.lastCarCollider;
  if (dc >= 0 && dc - 1.2 < best) {
    best = Math.max(0, dc - 1.2);
    kind = 2;
  }
  const sky = skyPlanes(ctx);
  for (let i = 0; i < sky.length; i++) {
    const p = sky[i];
    if (p.gone || p.down) continue;
    const dx = p.pos.x - c.x, dy = p.pos.y - c.y, dz = p.pos.z - c.z;
    const hr = planeRadius(p.visual);
    const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
    const surf = Math.max(0, d - hr * 0.8);
    if (surf > reach || surf >= best) continue;
    const h = len2(dx, dz);
    if (h > hr && (dx * fx + dz * fz) / h < cosMin) continue;
    best = surf;
    kind = 3;
    plane = p.id;
  }
  if (kind === 1) return setPerson(ctx, t, pref);
  if (kind === 2) return setCar(ctx, t, carCol);
  if (kind === 3) {
    // fight at the point of its skin nearest to the hero
    const p = skyPlaneById(ctx, plane);
    if (!p) return false;
    _v.subVectors(c, p.pos);
    const hr = planeRadius(p.visual);
    if (_v.lengthSq() > 1e-4) _v.setLength(Math.min(_v.length(), hr * 0.35));
    _v.add(p.pos);
    return setPlane(ctx, t, plane, _v);
  }
  return false;
}

/** Commands: the nearest car (≤ 400 m), person (≤ 300 m), sky plane (≤ 8 km), ship (≤ 6 km) or the crosshair target. */
export function acquireWords(ctx: GameContext, sys: HeroSystem, t: ComboTarget, words: string[]): string | null {
  const c = sys.ctl.state.position;
  // H09: no words while a rival fights within 400 m = him
  if (!words.join('').trim()) {
    const f = nearestFoe(c, 0, 1, 400, -2, 400);
    if (f && setFoe(t, f)) return f.label;
  }
  const what = words.join(' ').trim() || 'nearest car';
  if (what.includes('person') || what.includes('people') || what.includes('npc')) {
    const d = ctx.npcs.nearestPerson?.(c.x, c.y - HIP + 1, c.z, 300, 0, 1, -2, _p) ?? -1;
    if (d < 0) return null;
    const ref = ctx.npcs.personAt?.(_p.x, _p.y + 1, _p.z, 1.2) ?? 0;
    return ref && setPerson(ctx, t, ref) ? 'the nearest person' : null;
  }
  if (what.includes('plane') || what.includes('jet')) {
    let best = 8000;
    let id = -1;
    for (const p of skyPlanes(ctx)) {
      if (p.gone || p.down || p.hit) continue;
      const d = p.pos.distanceTo(c);
      if (d < best) {
        best = d;
        id = p.id;
      }
    }
    if (id < 0) return null;
    const p = skyPlaneById(ctx, id);
    if (!p) return null;
    _v.subVectors(c, p.pos);
    if (_v.lengthSq() < 1e-4) _v.set(1, 0, 0);
    _v.setLength(planeRadius(p.visual) * 0.3).add(p.pos);
    return setPlane(ctx, t, id, _v) ? t.label : null;
  }
  if (what.includes('ship') || what.includes('boat')) {
    const ships = shipsOf(ctx);
    if (!ships) return null;
    const off = ctx.origin.offset;
    let info = null;
    try {
      info = ships.nearest(c.x + off.x, c.z + off.z, 6000);
    } catch {
      info = null;
    }
    if (!info) return null;
    const s = realShip(ctx, info.id);
    if (!s?.body || !s.visual) return null;
    // the hull side nearest to the hero, at the deck edge
    const b = s.body;
    const tr = b.translation(_t);
    const r = b.rotation(_r);
    _q.set(r.x, r.y, r.z, r.w);
    const d = shipDims(s.visual);
    _v.set(c.x - tr.x, 0, c.z - tr.z).applyQuaternion(_q.clone().invert());
    const side = _v.x >= 0 ? 1 : -1;
    const along = THREE.MathUtils.clamp(_v.z, d.z0 * 0.6, d.z1 * 0.6);
    _p.set(side * d.B * 0.5, d.y0 + (d.y1 - d.y0) * 0.35, along).applyQuaternion(_q);
    _p.x += tr.x;
    _p.y += tr.y;
    _p.z += tr.z;
    _v.set(side, 0, 0).applyQuaternion(_q);
    return setShip(ctx, t, info.id, _p, _v) ? t.label : null;
  }
  if (what === 'target' || what === 'crosshair') return acquire(ctx, sys, t, 600, 8) ? t.label : null;
  // H09: 'rival' / 'foe' / 'vantor': the nearest fighter (≤ 3 km)
  if (what.includes('rival') || what.includes('foe') || what.includes('vantor')) {
    const f = nearestFoe(c, 0, 1, 3000, -2, 3000);
    return f && setFoe(t, f) ? f.label : null;
  }
  // default / 'car' / 'truck' / 'bus'
  const dc = sys.melee.nearestCar(c, 400, 0, 1, -2, _v);
  if (dc < 0) return null;
  return setCar(ctx, t, sys.melee.lastCarCollider, 'car') ? (t.label === 'truck' ? 'the nearest truck' : 'the nearest car') : null;
}
