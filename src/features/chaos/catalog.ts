import * as THREE from 'three';
import type RAPIER from '@dimforge/rapier3d-compat';
import { CONFIG } from '../../config';
import { G } from '../../core/Physics';
import { CELL, RAMP } from '../../fx/textures';
import type { BlastOpts, BlastTier } from '../../fx/blast/types';
import type { GameContext } from '../../game/contracts';
import { fxKit } from '../meteors/util';
import { clamp, groundAt, nearestRoad, roadDir, rr, walkRoad } from './place';
import { registerChaosCombo, registerChaosEvent } from './registry';
import type { ChaosRunOpts, ChaosRunning, ChaosWhere, PlaceRequest } from './types';

/**
 * F06 built-in catalogue. Each entry delegates to the feature that owns the effect (E03/F05 lightning, F04 meteors,
 * P04 sky traffic, R04 traffic, V01 fleet, F01 blasts, D01 damage) and carries a fallback when the proper owner has
 * not landed yet (D08 gas mains, R04+V03 tanker, F13 quake: those features replace these entries with
 * `registerChaosEvent({ id, override: true })`). Tornado (F07), sinkhole (F13), UFO (Y04), kaiju (Y05), eruption
 * (E01), tsunami (E04) and landslide (E05) register from their own folders.
 */

const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _pts: THREE.Vector3[] = [];
const _rh = { graph: { nodes: [], edges: [] }, edge: null, seg: 0, t: 0, highway: false } as unknown as import('./types').RoadHit;
const _rp = new THREE.Vector3();
const _half = new THREE.Vector3();
/** Blast source velocities (never written after creation). */
const UP8 = new THREE.Vector3(0, 8, 0);

// ─────────────────────────────── shared effects ───────────────────────────────

/** A cinematic F01 blast (or the pre-F01 fallback: explosionEx + D01 damage / the legacy event). */
export function boom(ctx: GameContext, p: THREE.Vector3, tier: BlastTier, source: string, extra?: Partial<BlastOpts>): void {
  const fx = ctx.fx;
  if (fx.blast) {
    fx.blast({ position: p.clone(), tier, source, ...extra });
    return;
  }
  const r = tier === 'small' ? 4 : tier === 'medium' ? 8 : tier === 'huge' ? 18 : 60;
  if (fx.explosionEx) fx.explosionEx({ position: p, radius: r, kind: 'secondary', nearSurface: 'ground' });
  else fx.explosion(p, r / 6);
  if (ctx.damage) ctx.damage.apply({ position: p, radius: r * 2.5, impulse: 10 + r, kind: 'explosion', source, legacyEvent: true });
  else ctx.events.emit('explosion', { position: p, radius: r * 2, force: r * 1200 });
}

function fire(ctx: GameContext, p: THREE.Vector3, size: number, seconds: number): void {
  ctx.fx.fuelFire?.({ position: p, size, duration: seconds, onWater: false });
}

/** A dark scorch blotch on the ground (fx decal pool, 0 draw calls). */
function scorch(ctx: GameContext, p: THREE.Vector3, size: number, life = 90, a = 0.85): void {
  const k = fxKit(ctx);
  if (!k) return;
  const s = k.s.reset();
  s.x = p.x;
  s.y = groundAt(ctx, p.x, p.z) + 0.07;
  s.z = p.z;
  s.vy = 1;
  s.stretch = -2;
  s.rot = rr(0, Math.PI * 2);
  s.size0 = s.size1 = size;
  s.life = life;
  s.cell = CELL.SCORCH;
  s.ramp = RAMP.SCORCH;
  s.tint(0.04, 0.035, 0.035, a);
  k.decals.emit(s, k.time);
}

/** A column of flame shooting up (gas mains): a short burst of rising flame particles. */
function flameJet(ctx: GameContext, p: THREE.Vector3, height: number): void {
  const k = fxKit(ctx);
  if (!k) return;
  const n = Math.max(4, Math.round(14 * k.q));
  for (let i = 0; i < n; i++) {
    const s = k.s.reset();
    s.x = p.x + rr(-0.5, 0.5);
    s.y = p.y + 0.3;
    s.z = p.z + rr(-0.5, 0.5);
    s.vx = rr(-1.2, 1.2);
    s.vy = height * rr(1.1, 1.7);
    s.vz = rr(-1.2, 1.2);
    s.delay = i * 0.03;
    s.drag = 1.2;
    s.life = rr(0.5, 0.9);
    s.size0 = rr(1.2, 2);
    s.size1 = rr(3, 4.5);
    s.rot = rr(0, Math.PI * 2);
    s.spin = rr(-2, 2);
    s.cell = i & 1 ? CELL.FLAME_A : CELL.FLAME_B;
    s.ramp = RAMP.FLAME;
    s.heat = 1.6;
    k.glow.emit(s, k.time);
  }
}

/** A red ring pulsing on the ground where something is about to come down (fx glow pool, flat, 0 draw calls). */
function warnRing(ctx: GameContext, p: THREE.Vector3, radius: number, urgency: number): void {
  const k = fxKit(ctx);
  if (!k) return;
  const s = k.s.reset().pos(p);
  s.y = groundAt(ctx, p.x, p.z) + 0.4;
  s.stretch = -1;
  s.cell = CELL.RING;
  s.ramp = RAMP.SHOCK;
  s.size0 = radius * 2.4;
  s.size1 = radius * 0.35;
  s.life = 0.6;
  s.heat = 1.4 + urgency;
  s.tint(1, 0.2, 0.08, 0.55 + 0.4 * urgency);
  k.glow.emit(s, k.time);
}

/** Pulses quicken as the impact nears: a ring every 0.9 s → 0.25 s for `seconds`. */
function warnRings(ctx: GameContext, o: ChaosRunOpts, at: THREE.Vector3, radius: number, seconds: number): void {
  let t = 0;
  for (let i = 0; i < 40 && t < seconds - 0.2; i++) {
    const left = seconds - t;
    const u = clamp(1 - left / Math.max(1, seconds), 0, 1);
    o.after(t, at, (q) => warnRing(ctx, q, radius, u));
    t += clamp(left * 0.12, 0.25, 0.9);
  }
}

/** Physical debris from D01's pool (manhole covers, tank shell plates). */
function chunk(ctx: GameContext, p: THREE.Vector3, half: THREE.Vector3, shape: 'box' | 'slab' | 'cylinder', look: 'metal' | 'concrete', up: number, spin: number, hot = 0.2, color?: number): void {
  const D = ctx.damage;
  if (!D) return;
  D.debris.spawn({
    position: p.clone(),
    half: half.clone(),
    shape,
    look,
    color,
    velocity: new THREE.Vector3(rr(-4, 4), up, rr(-4, 4)),
    angular: new THREE.Vector3(rr(-spin, spin), rr(-spin * 0.3, spin * 0.3), rr(-spin, spin)),
    mass: 80,
    life: 30,
    hot,
    collide: 'full',
    settle: 'fade',
  });
}

/** Car in car mode within `reach`: a jolt (quakes, near misses). */
function joltCar(ctx: GameContext, from: THREE.Vector3, reach: number, dv: number): void {
  if (ctx.game.mode !== 'car' || !ctx.vehicle.active) return;
  const b = ctx.vehicle.chassis;
  if (!b) return;
  const c = ctx.vehicle.state.position;
  const d = Math.hypot(c.x - from.x, c.z - from.z);
  if (d > reach) return;
  const k = 1 - d / reach;
  const m = b.mass();
  try {
    b.applyImpulse({ x: rr(-0.4, 0.4) * m * dv * k, y: m * dv * k * rr(0.8, 1.2), z: rr(-0.4, 0.4) * m * dv * k }, true);
    b.applyTorqueImpulse({ x: rr(-1, 1) * m * dv * k * 0.25, y: rr(-1, 1) * m * dv * k * 0.1, z: rr(-1, 1) * m * dv * k * 0.25 }, true);
  } catch {
    /* body gone */
  }
}

const quality = (ctx: GameContext): number => (ctx.quality.isMobile ? 0.55 : ctx.quality.level === 'low' ? 0.6 : ctx.quality.level === 'medium' ? 0.8 : 1);

/** Road placement: try the kinds in order (street → road, highway → road). */
function placeRoadFirst(kinds: PlaceRequest['kind'][]) {
  return (ctx: GameContext, req: PlaceRequest, out: ChaosWhere): boolean => {
    const P = ctx.features.chaos as unknown as { placer?: { place(r: PlaceRequest, o: ChaosWhere): boolean } } | undefined;
    const placer = P?.placer;
    if (!placer) return false;
    for (const kind of kinds) if (placer.place({ ...req, kind }, out)) return true;
    return false;
  };
}

// ─────────────────────────────── lightning (E03 / F05) ───────────────────────────────

registerChaosEvent({
  id: 'lightning',
  title: 'Lightning strike',
  icon: '⚡',
  feature: 'chaos',
  weight: 3,
  minLevel: 1,
  cooldown: 5,
  place: 'any',
  needs: (ctx) => !!ctx.features.stormstrike,
  headline: (w) => `Lightning strikes ${w.label}`,
  run(ctx, w, o) {
    const S = ctx.features.stormstrike;
    if (!S) return null;
    // combo hook: a falling plane nearby draws the bolt (chaos combos below)
    const ok = S.strike({ to: w.position, source: 'chaos', superbolt: o.variant === 'super' || (o.level >= 3 && Math.random() < 0.3) });
    return ok ? { duration: 3 } : null;
  },
});

registerChaosEvent({
  id: 'storm',
  title: 'Lightning burst',
  icon: '🌩️',
  feature: 'chaos',
  weight: 1.4,
  minLevel: 2,
  cooldown: 40,
  // the burst crackles all around you (F05 picks the strike points); the event itself is marked out in front
  place: 'any',
  range: [150, 400],
  rangeFlying: [300, 900],
  favour: false,
  needs: (ctx) => !!ctx.features.lightning,
  headline: 'Lightning storm erupts all around you',
  run(ctx, _w, o) {
    const L = ctx.features.lightning;
    if (!L) return null;
    const n = Math.round(clamp(4 + o.level * 1.5 * o.power, 5, 12));
    L.burst(n, 10);
    return { duration: 11 };
  },
});

// ─────────────────────────────── meteors (F04) ───────────────────────────────

type Size = 'small' | 'big' | 'giant' | 'extinction';
const SIZES: Size[] = ['small', 'big', 'giant', 'extinction'];

function meteorSize(level: number, variant: string): Size {
  if ((SIZES as string[]).includes(variant)) return variant as Size;
  const r = Math.random();
  if (level >= 4) return r < 0.5 ? 'big' : 'giant';
  if (level >= 3) return r < 0.2 ? 'small' : r < 0.82 ? 'big' : 'giant';
  return r < 0.35 ? 'small' : 'big';
}

function meteorEta(ctx: GameContext, id: number): number {
  const f = ctx.features.meteors?.status().flying.find((m) => m.id === id);
  return f ? f.eta : 9;
}

registerChaosEvent({
  id: 'meteor',
  title: 'Meteor',
  icon: '☄️',
  feature: 'chaos',
  weight: 2.6,
  minLevel: 2,
  cooldown: 9,
  place: 'any',
  needs: (ctx) => !!ctx.features.meteors,
  run(ctx, w, o) {
    const M = ctx.features.meteors;
    if (!M) return null;
    const size = meteorSize(o.level, o.variant);
    // chaos favours you: a third of the favoured rocks hunt you on the ground
    const homing = w.near && !w.flying && Math.random() < 0.35;
    const id = M.drop({ target: w.position, size, source: 'chaos', homing });
    if (!id) return null;
    const eta = meteorEta(ctx, id);
    const what = size === 'small' ? 'Meteorite' : size === 'big' ? 'Meteor' : size === 'giant' ? 'Giant meteor' : 'EXTINCTION-class meteor';
    return {
      duration: eta + 7,
      ref: { meteorId: id, impactIn: eta },
      headline: homing ? `${what} locked on YOU: impact in ${Math.round(eta)} s, swerve!` : `${what} inbound: impact ${w.label} in ${Math.round(eta)} s`,
    };
  },
});

registerChaosEvent({
  id: 'shower',
  title: 'Meteor shower',
  icon: '🌠',
  feature: 'chaos',
  weight: 1.3,
  minLevel: 3,
  cooldown: 70,
  place: 'ground',
  range: [250, 700],
  rangeFlying: [600, 2000],
  favour: false,
  needs: (ctx) => !!ctx.features.meteors && !ctx.features.meteors.showering,
  headline: (w) => `Meteor shower ${w.label.replace(/^(in|on|by) /, 'over ')}`,
  run(ctx, w, o) {
    const M = ctx.features.meteors;
    if (!M) return null;
    const seconds = 22;
    M.shower({
      center: w.position,
      radius: 450 + 150 * o.level,
      count: Math.round(clamp(10 * o.power * quality(ctx) * 1.4, 6, 40)),
      seconds,
      bigShare: o.level >= 4 ? 0.35 : 0.22,
      giantShare: o.level >= 4 ? 0.06 : 0,
    });
    return { duration: seconds + 8, cancel: () => M.stopShower() };
  },
});

// ─────────────────────────────── falling plane (P04 sky traffic) ───────────────────────────────

/** TODO(P04): replace with ctx.skyTraffic (adopt a plane at a pose + control(id) for the dive). */
interface SkyPlaneLike {
  id: number;
  name?: string;
  hit: boolean;
  down?: boolean;
  yaw: number;
  pos: THREE.Vector3;
  tracked: { body: RAPIER.RigidBody | null };
  visual: { root: THREE.Object3D; partByName: Record<string, { com: THREE.Vector3; kind?: string } | undefined> };
}
interface MissilesLike {
  traffic?: { planes: SkyPlaneLike[] };
  strike?(plane: SkyPlaneLike | number, pos: THREE.Vector3, part: string, warhead?: 'small' | 'medium' | 'big' | 'nuke'): boolean;
}

function skyPlanes(ctx: GameContext): { ms: MissilesLike; planes: SkyPlaneLike[] } | null {
  const ms = ctx.missiles as unknown as MissilesLike | undefined;
  const planes = ms?.traffic?.planes;
  if (!ms || !planes?.length || typeof ms.strike !== 'function') return null;
  return { ms, planes };
}

function bodyOf(p: SkyPlaneLike): RAPIER.RigidBody | null {
  const b = p.tracked?.body;
  if (!b) return null;
  try {
    return b.isValid() ? b : null;
  } catch {
    return null;
  }
}

/**
 * Bring a sky plane down onto `target` (LOCAL ground point): the best-placed unhit plane gets a ballistic dive that
 * ends there (hit planes fall at CONFIG.planes.gravity with no drag), faces its dive, then loses an engine (fire +
 * smoke trail, the joints around it break) through the missiles system's warhead hook. Returns the plane + fall time.
 */
function downPlane(ctx: GameContext, target: THREE.Vector3, exclude?: Set<number>): { p: SkyPlaneLike; t: number } | null {
  const sky = skyPlanes(ctx);
  if (!sky) return null;
  const g = Math.abs(CONFIG.planes.gravity || 9.81);
  let best: SkyPlaneLike | null = null;
  let bestT = 0;
  let bestScore = Infinity;
  for (const p of sky.planes) {
    if (p.hit || exclude?.has(p.id)) continue;
    const b = bodyOf(p);
    if (!b) continue;
    const P = b.translation();
    const drop = P.y - target.y;
    if (drop < 200) continue;
    const dx = target.x - P.x, dz = target.z - P.z;
    const D = Math.hypot(dx, dz);
    const tMax = Math.sqrt((2 * drop) / g); // longer would climb first
    const t = clamp(D / 170, Math.min(6, tMax), tMax);
    const hs = D / Math.max(0.5, t);
    if (hs > 330) continue;
    let dh = Math.atan2(dx, dz) - p.yaw;
    dh = Math.atan2(Math.sin(dh), Math.cos(dh));
    const score = Math.abs(hs - 170) / 170 + (Math.abs(dh) / Math.PI) * 1.4 + t / 45;
    if (score < bestScore) {
      bestScore = score;
      best = p;
      bestT = t;
    }
  }
  if (!best) return null;
  const b = bodyOf(best)!;
  const P = b.translation();
  const t = bestT;
  _v.set((target.x - P.x) / t, (target.y + 2 - P.y) / t + 0.5 * g * t, (target.z - P.z) / t);
  try {
    b.setLinvel({ x: _v.x, y: _v.y, z: _v.z }, true);
    // nose along the dive
    const hs = Math.hypot(_v.x, _v.z);
    _e.set(Math.atan2(-_v.y, hs) * 0.7, Math.atan2(_v.x, _v.z), rr(-0.3, 0.3));
    _q.setFromEuler(_e);
    b.setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }, true);
  } catch {
    return null;
  }
  // lose an engine: fire, smoke, the joints around it break; markHit → it falls
  const parts = best.visual.partByName;
  const engines = ['engine1', 'engine2', 'engine3', 'engine4'].filter((n) => parts[n]);
  const part = engines.length ? engines[Math.floor(Math.random() * engines.length)] : 'fuselageCenter';
  const info = parts[part];
  const at = new THREE.Vector3();
  if (info) {
    best.visual.root.updateMatrixWorld(true);
    at.copy(info.com).applyMatrix4(best.visual.root.matrixWorld);
  } else at.set(P.x, P.y, P.z);
  try {
    sky.ms.strike!(best, at, part, 'small');
  } catch {
    return null;
  }
  // the director films the dive: anticipation on the impact point, looking back at the plane
  ctx.director?.request({ position: target.clone(), subject: best.visual.root, predictedAt: t, kind: 'chaos.plane', score: 1.6, radius: 40 });
  return { p: best, t };
}

registerChaosEvent({
  id: 'plane',
  title: 'Falling plane',
  icon: '✈️',
  feature: 'chaos',
  weight: 2,
  minLevel: 1,
  cooldown: 35,
  place: 'land',
  range: [450, 900],
  rangeFlying: [700, 2500],
  needs: (ctx) => {
    const s = skyPlanes(ctx);
    return !!s && s.planes.some((p) => !p.hit && !!p.tracked?.body);
  },
  run(ctx, w, o) {
    const r = downPlane(ctx, w.position);
    if (!r) return null;
    warnRings(ctx, o, w.position.clone(), 45, r.t);
    const name = r.p.name ?? 'An airliner';
    return {
      duration: r.t + 12,
      position: r.p.pos,
      ref: { skyPlaneId: r.p.id },
      headline: w.near
        ? `${name} on fire, diving across the road ahead of you!`
        : `${name} loses an engine and goes down ${w.label}`,
    };
  },
});

registerChaosEvent({
  id: 'skyfall',
  title: 'Planes falling everywhere',
  icon: '🛬',
  feature: 'chaos',
  weight: 0.8,
  minLevel: 4,
  cooldown: 75,
  place: 'land',
  range: [500, 1200],
  rangeFlying: [900, 2600],
  favour: false,
  needs: (ctx) => {
    const s = skyPlanes(ctx);
    return !!s && s.planes.filter((p) => !p.hit && !!p.tracked?.body).length >= 2;
  },
  headline: 'Mid-air catastrophe: airliners falling out of the sky',
  run(ctx, w, o) {
    const used = new Set<number>();
    let n = 0;
    let tMax = 0;
    for (let i = 0; i < 3; i++) {
      const a = rr(-Math.PI, Math.PI), d = i === 0 ? 0 : rr(250, 600);
      _w.set(w.position.x + Math.sin(a) * d, 0, w.position.z + Math.cos(a) * d);
      _w.y = groundAt(ctx, _w.x, _w.z);
      const target = _w.clone();
      const go = (): void => {
        const r = downPlane(ctx, target, used);
        if (r) {
          used.add(r.p.id);
          tMax = Math.max(tMax, r.t);
        }
      };
      if (i === 0) {
        go();
        if (!used.size) return null;
        n++;
      } else {
        o.after(i * 1.3, target, (q) => {
          target.copy(q);
          go();
        });
        n++;
      }
    }
    return n ? { duration: 30 } : null;
  },
});

// ─────────────────────────────── gas main (D08 fallback) ───────────────────────────────

/** One manhole popping: blast, the cover flying, a flame jet, a lingering fire, asphalt chunks, a scorch. */
function manhole(ctx: GameContext, p: THREE.Vector3, power: number, first: boolean): void {
  boom(ctx, p, power > 1.3 && Math.random() < 0.3 ? 'huge' : 'medium', 'chaos.gasmain', { velocity: UP8 });
  chunk(ctx, _w.copy(p).setY(p.y + 0.6), _half.set(0.38, 0.045, 0.38), 'cylinder', 'metal', rr(24, 36), 26, 0.35, 0x2c2a2a);
  if (first || Math.random() < 0.5) chunk(ctx, _w.copy(p).setY(p.y + 0.5), _half.set(0.5, 0.12, 0.35), 'slab', 'concrete', rr(12, 20), 10, 0.1, 0x4a4d57);
  flameJet(ctx, p, 12 + 8 * power);
  fire(ctx, p, 2.4, rr(14, 26));
  scorch(ctx, p, rr(5, 7));
  ctx.features.traffic?.panic(p, 70);
}

/** Points walking along the road from a hit, away from the player. */
function chainPoints(w: ChaosWhere, n: number, spacing: number, start: number): number {
  if (!w.road) {
    for (let i = 0; i < n; i++) {
      if (!_pts[i]) _pts[i] = new THREE.Vector3();
      _pts[i].copy(w.position).addScaledVector(w.dir, start + i * spacing);
    }
    return n;
  }
  const sign = roadDir(w.road, _v).dot(w.dir) >= 0 ? 1 : -1;
  return walkRoad(w.road, start, spacing, n, sign, _pts);
}

/** n manholes 25 m apart walking along the road away from you, one every 0.4 s (after `delay`, from `start` m). */
export function gasChain(ctx: GameContext, w: ChaosWhere, o: ChaosRunOpts, n: number, delay = 0, start = 0): number {
  const got = chainPoints(w, n, 25, start);
  for (let i = 0; i < got; i++) {
    const at = _pts[i].clone();
    o.after(delay + i * 0.4, at, (q) => manhole(ctx, q, o.power, i === 0));
  }
  return got;
}

registerChaosEvent({
  id: 'gasmain',
  title: 'Gas main explosion',
  icon: '🔥',
  feature: 'chaos',
  weight: 2,
  minLevel: 1,
  cooldown: 25,
  place: placeRoadFirst(['street', 'road']),
  range: [140, 700],
  rangeFlying: [300, 1500],
  needs: (ctx) => !!(ctx.world?.data?.roads?.edges?.length || ctx.highways?.graph?.edges?.length),
  headline: (w) => `Gas main explodes under ${w.label.replace(/^on /, '')}`,
  run(ctx, w, o) {
    const n = clamp(Math.round(Number(o.variant) || (o.level >= 4 ? 8 : 6)), 2, 16);
    const got = gasChain(ctx, w, o, n);
    if (!got) return null;
    return { duration: got * 0.4 + 8 };
  },
});

// ─────────────────────────────── tanker crash (R04 + V03 fallback) ───────────────────────────────

function fireRiver(ctx: GameContext, w: ChaosWhere, o: ChaosRunOpts, from: THREE.Vector3): void {
  for (let k = 1; k <= 3; k++) {
    for (const s of [1, -1]) {
      const at = from.clone().addScaledVector(w.dir, s * k * 7);
      at.y = groundAt(ctx, at.x, at.z);
      o.after(0.15 * k, at, (q) => fire(ctx, q, 5 - k, rr(30, 50)));
    }
  }
}

export function tankerBlast(ctx: GameContext, w: ChaosWhere, o: ChaosRunOpts, at: THREE.Vector3): void {
  boom(ctx, at, 'huge', 'chaos.tanker', { impulse: 30 });
  ctx.features.traffic?.blast(at, 45, 1.3);
  fire(ctx, at, 7, rr(40, 60));
  scorch(ctx, at, 16, 150, 0.9);
  for (let i = 0; i < 4; i++) chunk(ctx, _w.copy(at).setY(at.y + 2), _half.set(rr(0.8, 1.6), rr(0.05, 0.1), rr(0.6, 1.2)), 'slab', 'metal', rr(14, 28), 8, 0.8, 0xd8d4cc);
  fireRiver(ctx, w, o, at);
}

registerChaosEvent({
  id: 'tanker',
  title: 'Tanker crash',
  icon: '🚛',
  feature: 'chaos',
  weight: 1.7,
  minLevel: 2,
  cooldown: 45,
  place: placeRoadFirst(['highway', 'road']),
  range: [220, 750],
  rangeFlying: [400, 1800],
  needs: (ctx) => !!(ctx.world?.data?.roads?.edges?.length || ctx.highways?.graph?.edges?.length),
  headline: (w) => `Tanker jackknifes and explodes ${w.label}`,
  run(ctx, w, o) {
    const p = w.position.clone();
    // a truck slews across the lanes (V01 fleet), then the fuel goes up
    const yaw = Math.atan2(w.dir.x, w.dir.z) + (Math.random() < 0.5 ? 1 : -1) * rr(0.9, 1.4);
    const truck = ctx.fleet?.spawn('boxtruck', { position: { x: p.x, y: p.y + 0.4, z: p.z }, yaw }, { ai: 'none' }) ?? null;
    ctx.features.traffic?.panic(p, 160);
    o.after(0.7, p, (q) => {
      tankerBlast(ctx, w, o, q);
      try {
        if (truck?.alive) truck.explode();
      } catch {
        /* gone */
      }
    });
    const b1 = p.clone().addScaledVector(w.dir, 12);
    o.after(2.2, b1, (q) => boom(ctx, q, 'medium', 'chaos.tanker'));
    const b2 = p.clone().addScaledVector(w.dir, -10);
    o.after(3.9, b2, (q) => boom(ctx, q, 'small', 'chaos.tanker'));
    return { duration: 14 };
  },
});

// ─────────────────────────────── raining cars (Y02 fallback via V01 fleet) ───────────────────────────────

registerChaosEvent({
  id: 'rain',
  title: 'Raining cars',
  icon: '🌧️',
  feature: 'chaos',
  weight: 1.3,
  minLevel: 3,
  cooldown: 50,
  place: 'land',
  range: [150, 450],
  rangeFlying: [300, 1100],
  needs: (ctx) => !!ctx.fleet,
  headline: (w) => `It's raining cars ${w.label}`,
  run(ctx, w, o) {
    const F = ctx.fleet;
    if (!F) return null;
    const n = Math.round(clamp(10 * o.power * quality(ctx), 5, 18));
    const GOLD = Math.PI * (3 - Math.sqrt(5));
    for (let i = 0; i < n; i++) {
      const r = 5 * Math.sqrt(i + 0.5), a = i * GOLD;
      const x = w.position.x + Math.cos(a) * r, z = w.position.z + Math.sin(a) * r;
      const at = new THREE.Vector3(x, groundAt(ctx, x, z) + rr(70, 140), z);
      o.after(i * 0.16, at, (q) => {
        const h = F.spawn('random', { position: { x: q.x, y: q.y, z: q.z }, yaw: rr(0, Math.PI * 2) }, { velocity: new THREE.Vector3(rr(-2, 2), -rr(6, 12), rr(-2, 2)) });
        h?.body?.setAngvel({ x: rr(-1.6, 1.6), y: rr(-1, 1), z: rr(-1.6, 1.6) }, true);
      });
    }
    return { duration: 12 };
  },
});

// ─────────────────────────────── highway pileup (R04) ───────────────────────────────

registerChaosEvent({
  id: 'pileup',
  title: 'Highway pileup',
  icon: '💥',
  feature: 'chaos',
  weight: 1,
  minLevel: 3,
  cooldown: 90,
  place: placeRoadFirst(['highway', 'road']),
  range: [300, 900],
  rangeFlying: [500, 1800],
  needs: (ctx) => !!ctx.features.traffic,
  headline: (w) => `Massive pileup ${w.label}`,
  run(ctx, w, o) {
    const T = ctx.features.traffic;
    if (!T) return null;
    const off = ctx.origin.offset;
    // a jam whose head sits on the crash: start 480 m before it, 400 m long (+80 m lead)
    const sx = w.position.x - w.dir.x * 480 + off.x, sz = w.position.z - w.dir.z * 480 + off.z;
    try {
      T.spawnJam(`at ${Math.round(sx)} ${Math.round(sz)}${w.road?.highway ? ' highway' : ''}`, 400);
    } catch {
      /* no lanes here */
    }
    // cars slamming into each other, back down the lanes toward you
    const steps: [number, number, BlastTier][] = [[0.2, 0, 'medium'], [1.3, -14, 'small'], [2.5, -30, 'small'], [3.6, -44, 'medium']];
    for (const [t, d, tier] of steps) {
      const at = w.position.clone().addScaledVector(w.dir, d);
      at.y = groundAt(ctx, at.x, at.z) + 0.6;
      o.after(t, at, (q) => {
        boom(ctx, q, tier, 'chaos.pileup');
        T.blast(q, tier === 'medium' ? 34 : 22, tier === 'medium' ? 1.2 : 0.8);
      });
    }
    return { duration: 25 };
  },
});

// ─────────────────────────────── earthquake (F13 fallback) ───────────────────────────────

/** A jagged line of dark decals through the epicentre (the ground splits), dust puffing along it. */
function fissure(ctx: GameContext, c: THREE.Vector3, len: number): void {
  const a0 = rr(0, Math.PI);
  let x = c.x - Math.sin(a0) * len * 0.5, z = c.z - Math.cos(a0) * len * 0.5;
  let a = a0;
  const n = Math.max(6, Math.round(len / 7));
  for (let i = 0; i < n; i++) {
    a += rr(-0.35, 0.35);
    x += Math.sin(a) * 7;
    z += Math.cos(a) * 7;
    _w.set(x, groundAt(ctx, x, z), z);
    scorch(ctx, _w, rr(4, 6.5), 120, 0.95);
    if (i % 2 === 0) ctx.fx.dust(_w, 2.2, 0x9a8a74);
  }
}

registerChaosEvent({
  id: 'quake',
  title: 'Earthquake',
  icon: '🫨',
  feature: 'chaos',
  weight: 1.2,
  minLevel: 3,
  cooldown: 70,
  place: 'land',
  range: [150, 700],
  rangeFlying: [300, 1500],
  run(ctx, w, o) {
    const epi = w.position.clone();
    const amp = clamp(o.power, 0.7, 1.6);
    const dur = 6.5 * amp;
    const mag = (5.6 + 0.5 * o.level + Math.random() * 0.6).toFixed(1);
    fissure(ctx, epi, 60 + 50 * amp);
    ctx.features.traffic?.panic(epi, 500);
    for (let k = 0; k * 0.5 < dur; k++) {
      const env = k < 3 ? (k + 1) / 3 : Math.max(0.25, 1 - (k * 0.5) / dur);
      o.after(k * 0.5, epi, (q) => {
        ctx.damage?.apply({ position: q, radius: 260 * amp, impulse: (4 + 4 * amp) * env, kind: 'shake', source: 'chaos.quake', falloff: 'smooth' });
        try {
          ctx.physics.applyRadialImpulse(q, 320, 2.6 * amp * env, G.PROP | G.PARKED | G.DEBRIS, 1.2);
        } catch {
          /* physics busy */
        }
        joltCar(ctx, q, 900, 2.4 * amp * env * rr(0.6, 1.2));
        // the camera feels it by distance
        const cam = ctx.engine.camera.position;
        const d = Math.hypot(cam.x - q.x, cam.z - q.z);
        const f = clamp(1 - d / 1600, 0, 1);
        if (f > 0) ctx.cameraRig.shake(0.55 * f * env * amp, 0.7);
        for (let i = 0; i < 3; i++) {
          const a = rr(0, Math.PI * 2), r = rr(10, 220 * amp);
          _w.set(q.x + Math.sin(a) * r, 0, q.z + Math.cos(a) * r);
          _w.y = groundAt(ctx, _w.x, _w.z) + 0.5;
          ctx.fx.dust(_w, 2.5 * env, 0xa89880);
        }
      });
    }
    // the city's gas mains rupture (aftershock): a chain on the nearest street
    if (nearestRoad(ctx, epi.x, epi.z, 350, 'street', _rh, _rp) < 350) {
      const gw: ChaosWhere = { ...w, position: _rp.clone(), road: { ..._rh }, dir: roadDir(_rh, new THREE.Vector3()), label: w.label };
      gasChain(ctx, gw, o, 4, 2.6);
    }
    return { duration: dur + 3, headline: `Earthquake! Magnitude ${mag} ${w.label}` };
  },
});

// ─────────────────────────────── airport fuel farm (S02) ───────────────────────────────

interface AirportsLike {
  list(maxKm?: number): { name: string; ax: number; az: number; elevation: number; distance: number; loaded: boolean }[];
  listKnown?(maxKm?: number): { name: string; ax: number; az: number; elevation: number; distance: number; loaded: boolean }[];
}

function nearAirport(ctx: GameContext): { name: string; ax: number; az: number } | null {
  const A = ctx.features.airports as unknown as AirportsLike | undefined;
  if (!A) return null;
  try {
    const l = A.listKnown ? A.listKnown(3) : A.list(3);
    return l.find((a) => a.loaded && a.distance < 3000) ?? null;
  } catch {
    return null;
  }
}

registerChaosEvent({
  id: 'airport',
  title: 'Airport fuel farm fire',
  icon: '⛽',
  feature: 'chaos',
  weight: 1.4,
  minLevel: 2,
  cooldown: 150,
  favour: false,
  needs: (ctx) => !!nearAirport(ctx),
  place: (ctx, req, out) => {
    const a = nearAirport(ctx);
    const placer = (ctx.features.chaos as unknown as { placer?: { place(r: PlaceRequest, o: ChaosWhere): boolean } } | undefined)?.placer;
    if (!a || !placer) return false;
    const off = ctx.origin.offset;
    if (!placer.place({ ...req, kind: 'ground', at: new THREE.Vector3(a.ax - off.x, 0, a.az - off.z) }, out)) return false;
    out.label = `at ${a.name}`;
    return true;
  },
  headline: (w) => `Fuel farm explodes ${w.label}: the parked planes are going up one by one`,
  run(ctx) {
    const r = ctx.commands.exec('airport ignite');
    return r.startsWith('error') ? null : { duration: 40 };
  },
});

// ─────────────────────────────── building collapse (D01; D02/D03 bring the buildings) ───────────────────────────────

type Handle = import('../damage/types').DestructibleHandle;
const _hs: Handle[] = [];

function buildingsNear(ctx: GameContext, c: THREE.Vector3, r: number): number {
  const D = ctx.damage;
  if (!D) return 0;
  _hs.length = 0;
  try {
    return D.query(c, r, _hs, ['building', 'structure', 'wonder']);
  } catch {
    return 0;
  }
}

registerChaosEvent({
  id: 'collapse',
  title: 'Building collapse',
  icon: '🏚️',
  feature: 'chaos',
  weight: 1.6,
  minLevel: 2,
  cooldown: 40,
  needs: (ctx) => buildingsNear(ctx, ctx.engine.camera.position, 1200) > 0,
  place: (ctx, req, out) => {
    const placer = (ctx.features.chaos as unknown as { placer?: { me: THREE.Vector3; place(r: PlaceRequest, o: ChaosWhere): boolean } } | undefined)?.placer;
    if (!placer) return false;
    // the point the director would pick, then the standing building nearest to it
    if (!placer.place({ ...req, kind: 'ground' }, out)) return false;
    const n = buildingsNear(ctx, out.position, 350);
    let best: Handle | null = null;
    let bd = Infinity;
    for (let i = 0; i < n; i++) {
      const h = _hs[i];
      if (h.dead) continue;
      const c = h.spec.center;
      const dm = Math.hypot(c.x - placer.me.x, c.z - placer.me.z);
      if (!req.at && dm < 60) continue;
      const d = Math.hypot(c.x - out.position.x, c.z - out.position.z);
      if (d < bd) {
        bd = d;
        best = h;
      }
    }
    if (!best) return false;
    const c = best.spec.center;
    return placer.place({ ...req, kind: 'ground', at: new THREE.Vector3(c.x, 0, c.z) }, out);
  },
  headline: (w) => `Building collapses ${w.label}`,
  run(ctx, w, o) {
    const n = buildingsNear(ctx, w.position, 40);
    let h: Handle | null = null;
    for (let i = 0; i < n; i++) if (!_hs[i].dead && (!h || _hs[i].spec.center.distanceTo(w.position) < h.spec.center.distanceTo(w.position))) h = _hs[i];
    if (!h) return null;
    const target = h;
    const height = target.spec.height ?? 30;
    const base = target.spec.center.clone();
    base.y = groundAt(ctx, base.x, base.z);
    const r = target.spec.radius ?? Math.max(target.spec.half?.x ?? 10, target.spec.half?.z ?? 10);
    // demolition charges race up the corners, then the core gives way
    for (let i = 0; i < 6; i++) {
      const a = (i / 6) * Math.PI * 2;
      const at = new THREE.Vector3(base.x + Math.cos(a) * r * 0.8, base.y + 1.5 + (i % 3) * Math.min(12, height * 0.15), base.z + Math.sin(a) * r * 0.8);
      o.after(i * 0.18, at, (q) => boom(ctx, q, 'small', 'chaos.collapse', { damage: false, chunks: true }));
    }
    o.after(1.3, base, (q) => {
      if (target.dead) return;
      // S01 wonders come down in stages from their weak spot (keystone, hood, tether 3 km up…)
      if (target.spec.kind === 'wonder' && ctx.features.wonders?.hitOwner(target.spec.owner)) {
        boom(ctx, q, 'medium', 'chaos.collapse', { damage: false });
        return;
      }
      ctx.damage?.apply({ position: q.clone(), radius: Math.max(14, r * 1.4), impulse: 70, kind: 'explosion', source: 'chaos.collapse', target, damage: Math.max(1, Number.isFinite(target.hp) ? target.hp * 1.5 : 1e6), legacyEvent: true });
      boom(ctx, q, 'medium', 'chaos.collapse', { damage: false });
      ctx.fx.dust(q, 6, 0xb8ab98);
    });
    ctx.director?.request({ position: base.clone().setY(base.y + height * 0.4), kind: 'chaos.collapse', prefer: 'side', score: 1.5, radius: Math.max(20, height * 0.6), predictedAt: 1.3 });
    const k = target.spec.kind;
    const headline = k === 'building' ? `Building collapses ${w.label}`
      : k === 'wonder' ? `A wonder is coming down ${w.label}`
      : height >= 25 ? `A ${Math.round(height)} m spire topples ${w.label}`
      : `Explosion rips through a fuel depot ${w.label}`;
    return { duration: 14, headline };
  },
});

// ─────────────────────────────── Apocalypse: nuclear flash ───────────────────────────────

registerChaosEvent({
  id: 'nuke',
  title: 'Nuclear flash',
  icon: '☢️',
  feature: 'chaos',
  weight: 0.45,
  minLevel: 4,
  cooldown: 150,
  place: 'land',
  range: [1800, 3200],
  rangeFlying: [2600, 4500],
  favour: false,
  needs: (ctx) => typeof ctx.fx.blast === 'function',
  headline: (w) => `Nuclear flash ${w.label}: do not look at the light`,
  run(ctx, w) {
    const p = w.position.clone();
    p.y += 40;
    ctx.director?.request({ position: p.clone(), kind: 'chaos.nuke', score: 2.4, radius: 400, prefer: 'wide' });
    boom(ctx, p, 'nuke', 'chaos.nuke');
    return { duration: 30 };
  },
});

// ─────────────────────────────── combos ───────────────────────────────

/** A meteor into a traffic jam / a tanker fire sets off a tanker (when the rock lands). */
function meteorIntoTraffic(ctx: GameContext, m: ChaosRunning, t: ChaosRunning, o: ChaosRunOpts): boolean {
  const ref = m.run?.ref as { impactIn?: number } | undefined;
  const wait = Math.max(0.2, m.startedAt + (ref?.impactIn ?? 8) - o.now) + 0.3;
  const at = m.position.clone();
  o.after(wait, at, (q) => tankerBlast(ctx, { ...t.where, position: q.clone() }, o, q));
  return true;
}

registerChaosCombo({ id: 'meteor-tanker', a: 'meteor', b: 'tanker', title: 'The meteor sets off a second tanker!', run: meteorIntoTraffic });
registerChaosCombo({ id: 'meteor-pileup', a: 'meteor', b: 'pileup', title: 'Meteor into the traffic jam: a tanker goes up!', run: meteorIntoTraffic });

/** Lightning near a falling plane goes for the plane. */
registerChaosCombo({
  id: 'lightning-plane',
  a: 'lightning',
  b: 'plane',
  radius: 2500,
  title: 'Lightning hits the falling plane!',
  run(ctx, _l, p) {
    const S = ctx.features.stormstrike;
    const id = (p.run?.ref as { skyPlaneId?: number } | undefined)?.skyPlaneId;
    if (!S || id === undefined) return false;
    return S.strike({ to: p.live ?? p.position, skyPlaneId: id, source: 'chaos.combo', superbolt: true, warn: false });
  },
});

/** A falling plane crashing into a burning street sets off the gas mains under it. */
registerChaosCombo({
  id: 'plane-gasmain',
  a: 'plane',
  b: 'gasmain',
  radius: 400,
  chance: 0.7,
  title: 'The wreck ruptures more gas mains!',
  run(ctx, plane, gas, o) {
    const ref = plane.run?.ref as { skyPlaneId?: number } | undefined;
    if (!ref) return false;
    const w: ChaosWhere = { ...gas.where, position: gas.position.clone() };
    // the plane's impact = its start + fall time (its run counts fall time + 12 s)
    gasChain(ctx, w, o, 4, Math.max(1, plane.until - 12 - o.now + 0.4), 160);
    return true;
  },
});
