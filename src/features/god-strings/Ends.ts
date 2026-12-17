import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import type { SkyPlane } from '../../missiles/AirTraffic';
import type { DestructibleHandle } from '../damage/types';
import { missileSystem } from '../weapons/compat';
import { STR } from './config';

export type EndKind = 'body' | 'sky' | 'me' | 'world';

/**
 * One end of a string: a Rapier body (+ the hit point in body space), a sky-traffic plane (its body), the player
 * (whatever body you are right now), or a WORLD point (ABSOLUTE; a fixed anchor body is made at tie time). `pos` is the
 * LOCAL anchor point, refreshed every fixed step (and shifted with the floating origin).
 */
export class End {
  kind: EndKind = 'world';
  /** Bound Rapier body handle (world ends: their anchor body once tied), NaN = none. Plain number (bit-cast f64). */
  body = NaN;
  readonly local = new THREE.Vector3();
  /** World ends: ABSOLUTE point. */
  readonly abs = new THREE.Vector3();
  readonly pos = new THREE.Vector3();
  readonly prev = new THREE.Vector3();
  sky = -1;
  /** A building / structure / tree under a world end (D01), for tower pulls. */
  dh: DestructibleHandle | null = null;
  /** Rough height (m) of that building (tower pull threshold). */
  height = 0;
  label = '';

  copy(o: End): this {
    this.kind = o.kind;
    this.body = o.body;
    this.local.copy(o.local);
    this.abs.copy(o.abs);
    this.pos.copy(o.pos);
    this.prev.copy(o.prev);
    this.sky = o.sky;
    this.dh = o.dh;
    this.height = o.height;
    this.label = o.label;
    return this;
  }
}

const _o = new THREE.Vector3();
const _d = new THREE.Vector3();
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _t = { x: 0, y: 0, z: 0 };
const _r = { x: 0, y: 0, z: 0, w: 1 };
const _hits: DestructibleHandle[] = [];
const _rot = { x: 0, y: 0, z: 0, w: 1 };
const DOWN = new THREE.Vector3(0, -1, 0);
const HIT_FILTER = groups(G.ALL, G.WORLD | G.PROP | G.PARKED | G.NPC | G.DEBRIS | G.PLANE | G.PLAYER);
const BODY_FILTER = groups(G.ALL, G.PROP | G.PARKED | G.DEBRIS | G.PLANE | G.PLAYER | G.NPC);
const SOLID: readonly ('building' | 'structure' | 'wonder' | 'tree')[] = ['building', 'structure', 'wonder', 'tree'];

/** The body you are right now (car chassis, plane, the weapons host's body: hero / foot / heli / ship…), or null. */
export function playerBody(ctx: GameContext): RAPIER_T.RigidBody | null {
  try {
    if (ctx.game.mode === 'car') {
      const c = ctx.vehicle.chassis;
      if (c && c.isValid()) return c;
    }
    if (ctx.game.mode === 'plane') {
      const b = ctx.planes.currentTracked?.body ?? null;
      if (b && b.isValid()) return b;
    }
    const w = ctx.weapons as unknown as { host?: { excludeBody?: RAPIER_T.RigidBody | null } } | undefined;
    const b = w?.host?.excludeBody ?? null;
    return b && b.isValid() ? b : null;
  } catch {
    return null;
  }
}

export function groundAt(ctx: GameContext, x: number, z: number): number {
  try {
    const g = ctx.world.groundHeightAt(x, z);
    return Number.isFinite(g) ? g : 0;
  } catch {
    return 0;
  }
}

/** Anchor point of an end NOW (LOCAL) → out; false = its body is gone. */
export function endPos(ctx: GameContext, e: End, out: THREE.Vector3): boolean {
  if (e.kind === 'world' && !(e.body === e.body)) {
    const o = ctx.origin.offset;
    out.set(e.abs.x - o.x, e.abs.y, e.abs.z - o.z);
    return true;
  }
  const b = e.body === e.body ? ctx.physics.world.getRigidBody(e.body) : null;
  if (!b) return false;
  b.translation(_t);
  b.rotation(_r);
  _q.set(_r.x, _r.y, _r.z, _r.w);
  out.copy(e.local).applyQuaternion(_q);
  out.x += _t.x;
  out.y += _t.y;
  out.z += _t.z;
  return true;
}

function skyOfBody(ctx: GameContext, handle: number): SkyPlane | null {
  const tr = missileSystem(ctx)?.traffic;
  if (!tr) return null;
  for (const p of tr.planes) {
    if (p.gone) continue;
    const b = tr.body(p);
    if (b && b.handle === handle) return p;
  }
  return null;
}

function labelFor(ctx: GameContext, b: RAPIER_T.RigidBody, colHandle: number): string {
  const tag = ctx.physics.tagOf(colHandle);
  const k = tag?.kind;
  if (k === 'plane' || k === 'wreck') return k === 'wreck' ? 'a wreck' : 'a plane';
  if (k === 'npc') return 'someone';
  const m = b.isDynamic() ? b.mass() : 1500;
  if (m < 300) return 'a prop';
  if (m < 4500) return 'a car';
  if (m < 25000) return 'a truck';
  return 'something huge';
}

/** A body end at a LOCAL world point on body b. */
export function bodyEnd(ctx: GameContext, b: RAPIER_T.RigidBody, at: THREE.Vector3, colHandle: number, out: End): End {
  out.kind = 'body';
  out.body = b.handle;
  out.sky = -1;
  out.dh = null;
  out.height = 0;
  b.translation(_t);
  b.rotation(_r);
  _q.set(-_r.x, -_r.y, -_r.z, _r.w); // inverse (conjugate) rotation
  out.local.set(at.x - _t.x, at.y - _t.y, at.z - _t.z).applyQuaternion(_q);
  const me = playerBody(ctx);
  const sky = skyOfBody(ctx, b.handle);
  if (me && me.handle === b.handle) {
    out.kind = 'me';
    out.label = 'you';
  } else if (sky) {
    out.kind = 'sky';
    out.sky = sky.id;
    out.label = sky.name || 'a sky plane';
  } else out.label = labelFor(ctx, b, colHandle);
  out.pos.copy(at);
  out.prev.copy(at);
  return out;
}

/** A world end at a LOCAL point (ABSOLUTE stored), with the building / structure there if any. */
export function worldEnd(ctx: GameContext, at: THREE.Vector3, out: End, colHandle = -1): End {
  const o = ctx.origin.offset;
  out.kind = 'world';
  out.body = NaN;
  out.sky = -1;
  out.local.set(0, 0, 0);
  out.abs.set(at.x + o.x, at.y, at.z + o.z);
  out.pos.copy(at);
  out.prev.copy(at);
  out.dh = null;
  out.height = 0;
  const D = ctx.damage;
  if (D) {
    let h = colHandle !== -1 ? D.byCollider(colHandle) : null;
    if (!h || h.dead || !SOLID.includes(h.spec.kind as 'building')) {
      h = null;
      _hits.length = 0;
      const n = D.query(at, 4, _hits, SOLID);
      for (let i = 0; i < n; i++) if (!_hits[i].dead && (!h || (_hits[i].spec.height ?? 0) > (h.spec.height ?? 0))) h = _hits[i];
      _hits.length = 0;
    }
    if (h) {
      out.dh = h;
      const sp = h.spec;
      out.height = sp.height ?? (sp.half ? sp.half.y * 2 : (sp.radius ?? 10) * 2);
    }
  }
  const tag = colHandle >= 0 ? ctx.physics.tagOf(colHandle) : null;
  if (!out.dh && tag?.kind === 'building') out.height = Math.max(20, at.y - groundAt(ctx, at.x, at.z));
  out.label = out.dh ? (out.dh.spec.kind === 'tree' ? 'a tree' : out.height > 40 ? 'a tower' : 'a building') : tag?.kind === 'building' ? 'a building' : 'the ground';
  return out;
}

/** You (the body you drive / fly / are). False when this mode has no body. */
export function meEnd(ctx: GameContext, out: End): boolean {
  const b = playerBody(ctx);
  if (!b) return false;
  b.translation(_t);
  _p.set(_t.x, _t.y, _t.z);
  bodyEnd(ctx, b, _p, -1, out);
  out.local.set(0, 0, 0);
  out.kind = 'me';
  out.label = 'you';
  return true;
}

/**
 * What is under the crosshair (camera centre ray, STR.hookRange): a body, a sky plane (aim-assisted in a narrow cone
 * out to STR.skyRange), a building / ground point; nothing = YOU. Returns false only when even "you" has no body.
 */
export function pickAhead(ctx: GameContext, out: End): boolean {
  const cam = ctx.engine.camera;
  cam.getWorldPosition(_o);
  cam.getWorldDirection(_d);
  const me = playerBody(ctx);
  const range = STR.hookRange;
  let hit: { toi: number; collider: RAPIER_T.Collider } | null = null;
  try {
    hit = ctx.physics.raycast(_o, _d, range, HIT_FILTER, me ?? undefined);
  } catch {
    hit = null;
  }
  // sky planes in the cone (they may be beyond the ray, or the ray missed a thin wing)
  const sky = skyInCone(ctx, _o, _d, hit ? hit.toi : STR.skyRange);
  if (sky) {
    const tr = missileSystem(ctx)?.traffic;
    const b = tr?.body(sky) ?? null;
    if (b) {
      b.translation(_t);
      _p.set(_t.x, _t.y, _t.z);
      bodyEnd(ctx, b, _p, -1, out);
      out.local.set(0, 0, 0);
      return true;
    }
  }
  if (hit) {
    _p.copy(_o).addScaledVector(_d, hit.toi);
    const b = hit.collider.parent();
    if (b && !b.isFixed()) return !!bodyEnd(ctx, b, _p, hit.collider.handle, out);
    worldEnd(ctx, _p, out, hit.collider.handle);
    return true;
  }
  // far terrain (no colliders out there): a coarse march
  for (let d = 4, s = 4; d <= range; d += s, s = 4 + d * 0.03) {
    _p.copy(_o).addScaledVector(_d, d);
    if (_p.y <= groundAt(ctx, _p.x, _p.z)) {
      _p.y = groundAt(ctx, _p.x, _p.z) + 0.3;
      worldEnd(ctx, _p, out);
      return true;
    }
  }
  return meEnd(ctx, out);
}

function skyInCone(ctx: GameContext, o: THREE.Vector3, d: THREE.Vector3, maxDist: number): SkyPlane | null {
  const tr = missileSystem(ctx)?.traffic;
  if (!tr) return null;
  let best: SkyPlane | null = null;
  let bestA = STR.skyCone;
  for (const p of tr.planes) {
    if (p.gone || p.down) continue;
    const dx = p.pos.x - o.x, dy = p.pos.y - o.y, dz = p.pos.z - o.z;
    const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (dist < 5 || dist > Math.min(maxDist + 30, STR.skyRange)) continue;
    const c = (dx * d.x + dy * d.y + dz * d.z) / dist;
    if (c <= 0) continue;
    // a bigger allowance near (the plane's size), the cone far
    const a = Math.acos(Math.min(1, c)) - Math.atan2(Math.max(10, p.visual.dims?.span ?? 30) * 0.5, dist);
    if (a < bestA) {
      bestA = a;
      best = p;
    }
  }
  return best;
}

const KIND_MASS: Record<string, [number, number]> = {
  car: [600, 4500],
  cars: [600, 4500],
  bus: [7000, 40000],
  truck: [5000, 60000],
  prop: [2, 600],
  thing: [2, 1e9],
  anything: [2, 1e9],
  body: [2, 1e9],
};

/**
 * Bodies of a kind around a LOCAL point (≤ r m), nearest first → handles (≤ n), skipping `skip`. 'plane' / 'jet' =
 * real sky planes first. Cows are not physical bodies: an error.
 */
export function nearestBodies(ctx: GameContext, what: string, at: THREE.Vector3, r: number, n: number, skip: ReadonlySet<number>): number[] {
  const out: number[] = [];
  const dist: number[] = [];
  const push = (h: number, d: number) => {
    if (skip.has(h) || out.includes(h)) return;
    let i = out.length;
    while (i > 0 && dist[i - 1] > d) i--;
    out.splice(i, 0, h);
    dist.splice(i, 0, d);
    if (out.length > n) {
      out.length = n;
      dist.length = n;
    }
  };
  const w = KIND_MASS[what] ? what : what.replace(/s$/, '');
  if (w === 'plane' || w === 'jet' || w === 'airliner') {
    const tr = missileSystem(ctx)?.traffic;
    for (const p of tr?.planes ?? []) {
      if (p.gone || p.down || p.hit) continue;
      const b = tr?.body(p);
      if (!b) continue;
      push(b.handle, len3(p.pos.x - at.x, p.pos.y - at.y, p.pos.z - at.z));
    }
    if (out.length >= n) return out;
  }
  const win = KIND_MASS[w] ?? KIND_MASS[what] ?? (w === 'plane' || w === 'jet' ? [3000, 1e9] : KIND_MASS.anything);
  const me = playerBody(ctx);
  const world = ctx.physics.world;
  const seen = new Set<number>();
  // growing radii: a dense street fills the collider cap with props before the far ring is reached
  for (const R of [60, 200, r]) {
    if (R > r && R !== r) continue;
    ctx.physicsBudget.thawNear(at.x, at.y, at.z, Math.min(R, 200));
    const cols: number[] = [];
    _p.copy(at);
    try {
      world.intersectionsWithShape(_p, _rot, new RAPIER.Ball(R), (c) => {
        cols.push(c.handle);
        return cols.length < 400;
      }, undefined, BODY_FILTER, undefined, me ?? undefined);
    } catch {
      /* query failed */
    }
    for (const h of cols) {
      const c = world.getCollider(h);
      const b = c?.parent();
      if (!b || b.isFixed() || seen.has(b.handle)) continue;
      seen.add(b.handle);
      const tag = ctx.physics.tagOf(h);
      if (tag?.kind === 'npc') continue;
      const isPlane = tag?.kind === 'plane';
      if ((w === 'plane' || w === 'jet') !== isPlane && w !== 'thing' && w !== 'anything' && w !== 'body') continue;
      const m = b.isDynamic() ? b.mass() : 1500;
      if (m < win[0] || m > win[1]) continue;
      b.translation(_t);
      push(b.handle, len3(_t.x - at.x, _t.y - at.y, _t.z - at.z));
    }
    if (out.length >= n || R >= r) break;
  }
  return out;
}

function len3(x: number, y: number, z: number): number {
  return Math.sqrt(x * x + y * y + z * z);
}

/** A body end for a body handle (its centre). */
export function handleEnd(ctx: GameContext, h: number, out: End): boolean {
  const b = ctx.physics.world.getRigidBody(h);
  if (!b) return false;
  b.translation(_t);
  _p.set(_t.x, _t.y, _t.z);
  bodyEnd(ctx, b, _p, b.numColliders() ? b.collider(0).handle : -1, out);
  out.local.set(0, 0, 0);
  return true;
}

/** A sky plane by id (pinned real first): its body end. */
export function skyEnd(ctx: GameContext, id: number, out: End): boolean {
  const st = ctx.skyTraffic;
  const p = st?.pin(id, 600) ?? st?.byId(id) ?? null;
  const b = p ? missileSystem(ctx)?.traffic.body(p) ?? null : null;
  if (!p || !b) return false;
  return handleEnd(ctx, b.handle, out);
}

/**
 * A world point at ABSOLUTE (ax, az): `agl` m above the ground, or (NaN) the top of what stands there (a tower's aim
 * height / a roof under a downward ray) − 1 m, else 1.2 m above the ground (car height: a clothesline that flips cars).
 */
export function pointEnd(ctx: GameContext, ax: number, az: number, agl: number, out: End): End {
  const o = ctx.origin.offset;
  const x = ax - o.x, z = az - o.z;
  const g = groundAt(ctx, x, z);
  let y = g + 1.2;
  let col = -1;
  if (Number.isFinite(agl)) y = g + agl;
  else {
    const aim = ctx.commands.aimAt(ax, az);
    if (aim !== null && aim > g + 3) y = aim - 1;
    _p.set(x, Math.max(y, g) + 900, z);
    try {
      const hit = ctx.physics.raycast(_p, DOWN, 900 + Math.max(y, g) - g + 2, groups(G.ALL, G.WORLD));
      if (hit) {
        const top = _p.y - hit.toi;
        if (top > g + 3) {
          y = Math.max(y, top + 0.3);
          col = hit.collider.handle;
        }
      }
    } catch {
      /* no colliders out there */
    }
  }
  _p.set(x, y, z);
  return worldEnd(ctx, _p, out, col);
}
