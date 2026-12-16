import type * as THREE from 'three';
import type { FxKit } from '../../fx/kit';
import { CELL, RAMP } from '../../fx/textures';
import type { GameContext } from '../../game/contracts';

/**
 * H02 · particle layers of the ki powers, all through the fx GPU pools (0 extra draw calls, closed-form, no CPU per
 * particle): charge gathering (motes spiralling into the ball, a dust vortex at the feet, pebbles lifting), the beam's
 * sparks and the molten spray where it bites, the blast trails, the pound's ring + dust wall + crater, the glassed
 * trench's molten glow. Every emitter is a one-shot call with an explicit count (callers pace them at 15–30 Hz).
 */

const TAU = Math.PI * 2;
const rr = (a: number, b: number) => a + Math.random() * (b - a);
const DUST = new Float32Array(3);

export function kitOf(ctx: GameContext): FxKit | null {
  const k = (ctx.fx as unknown as { particleKit?: FxKit | null }).particleKit;
  return k && k.s && k.main && k.glow ? k : null;
}

export function dustAt(ctx: GameContext, x: number, z: number): Float32Array {
  const f = (ctx.fx as unknown as { dustColorAt?: (x: number, z: number, out: Float32Array) => void }).dustColorAt;
  if (f) {
    try {
      f.call(ctx.fx, x, z, DUST);
      return DUST;
    } catch {
      /* world not ready */
    }
  }
  DUST[0] = 0.62;
  DUST[1] = 0.56;
  DUST[2] = 0.48;
  return DUST;
}

/** Ki motes converging on the charge ball from a shell of radius r0..r1 (they arrive as they die). */
export function gather(k: FxKit, ball: THREE.Vector3, n: number, r0: number, r1: number, col: readonly number[], c: number): void {
  const s = k.s;
  for (let i = 0; i < n; i++) {
    const a = rr(0, TAU), b = rr(-1, 1);
    const sb = Math.sqrt(1 - b * b);
    const r = rr(r0, r1);
    const ox = Math.cos(a) * sb * r, oy = b * r * 0.7, oz = Math.sin(a) * sb * r;
    const life = rr(0.28, 0.42);
    s.reset();
    s.x = ball.x + ox;
    s.y = ball.y + oy;
    s.z = ball.z + oz;
    // inward + a swirl (tangent about Y): arrives at the ball when it dies
    s.vx = -ox / life - oz * 0.9;
    s.vy = -oy / life;
    s.vz = -oz / life + ox * 0.9;
    s.life = life;
    s.size0 = rr(0.08, 0.16) * (0.7 + 0.6 * c);
    s.size1 = 0.03;
    s.stretch = 0.03;
    s.cell = CELL.SPARK;
    s.ramp = RAMP.SPARK;
    s.heat = 1.4;
    s.tint(col[0], col[1], col[2], 1);
    k.glow.emit(s, k.time);
  }
}

/** The dust vortex around the feet while charging (ground within 4 m): puffs on a ring swirling and rising. */
export function vortex(k: FxKit, ctx: GameContext, feet: THREE.Vector3, n: number, c: number): void {
  const s = k.s;
  const col = dustAt(ctx, feet.x, feet.z);
  for (let i = 0; i < n; i++) {
    const a = rr(0, TAU);
    const r = rr(1.2, 2.6 + 2 * c);
    const tang = rr(4, 8) * (0.6 + c);
    s.reset();
    s.x = feet.x + Math.cos(a) * r;
    s.y = feet.y + 0.2;
    s.z = feet.z + Math.sin(a) * r;
    // tangential (counter-clockwise from above) + slightly inward + up
    s.vx = -Math.sin(a) * tang - Math.cos(a) * 1.2;
    s.vy = rr(0.6, 2.2) * (0.6 + c);
    s.vz = Math.cos(a) * tang - Math.sin(a) * 1.2;
    s.air(1.4, k.wind, -0.2);
    s.floor = feet.y;
    s.life = rr(0.9, 1.6);
    s.size0 = rr(0.35, 0.6);
    s.size1 = rr(1.6, 2.6) * (0.7 + 0.5 * c);
    s.rot = rr(0, TAU);
    s.spin = rr(1.5, 3);
    s.turb = 0.15;
    s.cell = i & 1 ? CELL.DUST : CELL.WISP;
    s.ramp = RAMP.DUST;
    s.tint(col[0], col[1], col[2], 0.7);
    k.main.emit(s, k.time);
  }
}

/** Pebbles lifting off the ground around the feet (they float up slowly and fall back when they die). */
export function pebbles(k: FxKit, ctx: GameContext, feet: THREE.Vector3, n: number, c: number): void {
  const s = k.s;
  const col = dustAt(ctx, feet.x, feet.z);
  for (let i = 0; i < n; i++) {
    const a = rr(0, TAU);
    const r = rr(0.8, 3.5);
    s.reset();
    s.x = feet.x + Math.cos(a) * r;
    s.y = feet.y + 0.05;
    s.z = feet.z + Math.sin(a) * r;
    s.vx = rr(-0.3, 0.3);
    s.vy = rr(0.4, 1.4) * (0.6 + c);
    s.vz = rr(-0.3, 0.3);
    s.ay = rr(0.2, 0.9) * c; // anti-gravity: ki lifts them
    s.drag = 0.4;
    s.life = rr(1.2, 2.2);
    s.size0 = s.size1 = rr(0.05, 0.16);
    s.rot = rr(0, TAU);
    s.spin = rr(-4, 4);
    s.cell = CELL.CHIP;
    s.ramp = RAMP.SOLID;
    s.tint(col[0] * 0.75, col[1] * 0.75, col[2] * 0.75, 1);
    k.main.emit(s, k.time);
  }
}

/** Ki sparks peeling off the beam near the hero (along the first `len` m). */
export function beamSparks(k: FxKit, o: THREE.Vector3, d: THREE.Vector3, len: number, r: number, n: number, col: readonly number[]): void {
  const s = k.s;
  // a perpendicular pair from d
  const ax = Math.abs(d.y) < 0.9 ? 0 : 1, ay = Math.abs(d.y) < 0.9 ? 1 : 0;
  let px = ay * d.z - 0 * d.y, py = 0 * d.x - ax * d.z, pz = ax * d.y - ay * d.x;
  const pl = Math.sqrt(px * px + py * py + pz * pz) || 1;
  px /= pl;
  py /= pl;
  pz /= pl;
  const qx = d.y * pz - d.z * py, qy = d.z * px - d.x * pz, qz = d.x * py - d.y * px;
  for (let i = 0; i < n; i++) {
    const t = rr(1, len);
    const a = rr(0, TAU);
    const ca = Math.cos(a), sa = Math.sin(a);
    const ex = px * ca + qx * sa, ey = py * ca + qy * sa, ez = pz * ca + qz * sa;
    const sp = rr(6, 18);
    s.reset();
    s.x = o.x + d.x * t + ex * r * 0.9;
    s.y = o.y + d.y * t + ey * r * 0.9;
    s.z = o.z + d.z * t + ez * r * 0.9;
    s.vx = ex * sp + d.x * rr(10, 40);
    s.vy = ey * sp + d.y * rr(10, 40);
    s.vz = ez * sp + d.z * rr(10, 40);
    s.drag = 2.5;
    s.life = rr(0.2, 0.45);
    s.size0 = rr(0.12, 0.3);
    s.size1 = 0.02;
    s.stretch = 0.03;
    s.cell = CELL.SPARK;
    s.ramp = RAMP.SPARK;
    s.heat = 1.5;
    s.tint(col[0], col[1], col[2], 1);
    k.glow.emit(s, k.time);
  }
}

/** Where the beam bites: molten spray (embers), white sparks, a dust / smoke plume, chips. n = intensity count. */
export function bite(k: FxKit, ctx: GameContext, at: THREE.Vector3, n: THREE.Vector3, d: THREE.Vector3, r: number, count: number, col: readonly number[]): void {
  const s = k.s;
  const dust = dustAt(ctx, at.x, at.z);
  // reflect-ish direction: away from the surface, against the beam
  const rx = n.x - d.x * 0.6, ry = n.y - d.y * 0.6 + 0.3, rz = n.z - d.z * 0.6;
  for (let i = 0; i < count; i++) {
    const sp = rr(8, 30);
    s.reset().pos(at);
    s.vx = (rx + rr(-0.9, 0.9)) * sp;
    s.vy = (ry + rr(-0.3, 0.9)) * sp;
    s.vz = (rz + rr(-0.9, 0.9)) * sp;
    s.air(0.6, k.wind, k.gravity);
    s.floor = at.y - 2;
    s.life = rr(0.5, 1.3);
    s.size0 = rr(0.12, 0.3) * (0.6 + r * 0.12);
    s.size1 = 0.03;
    s.stretch = 0.02;
    s.cell = CELL.SPARK;
    s.ramp = i & 1 ? RAMP.EMBER : RAMP.SPARK;
    s.heat = 2;
    if (i % 3 === 0) s.tint(col[0], col[1], col[2], 1);
    k.glow.emit(s, k.time);
  }
  // plume: dust + dark smoke rolling up from the bite
  const m = Math.max(1, Math.round(count * 0.35));
  for (let i = 0; i < m; i++) {
    s.reset().pos(at);
    s.x += rr(-r, r) * 0.6;
    s.z += rr(-r, r) * 0.6;
    s.vx = rx * rr(2, 6) + rr(-2, 2);
    s.vy = rr(3, 9);
    s.vz = rz * rr(2, 6) + rr(-2, 2);
    s.air(1.1, k.wind, 0.6);
    s.life = rr(1.6, 3);
    s.size0 = r * rr(0.5, 0.9);
    s.size1 = r * rr(2.2, 3.4);
    s.rot = rr(0, TAU);
    s.spin = rr(-0.6, 0.6);
    s.turb = 0.3;
    s.cell = i & 1 ? CELL.BILLOW : CELL.SMOKE_A;
    s.ramp = i & 1 ? RAMP.DUST : RAMP.FIRE_SMOKE;
    if (i & 1) s.tint(dust[0], dust[1], dust[2], 0.85);
    k.main.emit(s, k.time);
  }
  // chips
  for (let i = 0; i < m; i++) {
    const sp = rr(6, 16);
    s.reset().pos(at);
    s.vx = (rx + rr(-1, 1)) * sp;
    s.vy = (ry + rr(0, 1)) * sp;
    s.vz = (rz + rr(-1, 1)) * sp;
    s.air(0.3, k.wind, k.gravity);
    s.floor = at.y - 3;
    s.life = rr(1, 2);
    s.size0 = s.size1 = rr(0.1, 0.3);
    s.rot = rr(0, TAU);
    s.spin = rr(-10, 10);
    s.cell = CELL.CHIP;
    s.ramp = RAMP.SOLID;
    s.tint(dust[0] * 0.7, dust[1] * 0.7, dust[2] * 0.7, 1);
    k.main.emit(s, k.time);
  }
}

/** A short glowing wake behind a flying ki orb (one or two motes). */
export function orbTrail(k: FxKit, x: number, y: number, z: number, vx: number, vy: number, vz: number, col: readonly number[]): void {
  const s = k.s;
  s.reset();
  s.x = x;
  s.y = y;
  s.z = z;
  s.vx = vx * 0.06;
  s.vy = vy * 0.06;
  s.vz = vz * 0.06;
  s.drag = 5;
  s.life = rr(0.16, 0.26);
  s.size0 = rr(0.5, 0.7);
  s.size1 = 0.05;
  s.cell = CELL.GLOW;
  s.ramp = RAMP.SPARK;
  s.heat = 1.3;
  s.tint(col[0], col[1], col[2], 0.9);
  k.glow.emit(s, k.time);
}

/** The pound: the flat shock ring (fallback when F02 is off it also carries the wave), dust wall, crater, chips. */
export function poundFx(k: FxKit, ctx: GameContext, at: THREE.Vector3, R: number, col: readonly number[], ring: boolean): void {
  const s = k.s;
  const dust = dustAt(ctx, at.x, at.z);
  if (ring) {
    for (let i = 0; i < 2; i++) {
      s.reset();
      s.x = at.x;
      s.y = at.y + 0.12 + i * 0.05;
      s.z = at.z;
      s.stretch = -1;
      s.life = 0.55 + i * 0.25;
      s.size0 = 1.5;
      s.size1 = R * (2.2 + i * 0.5);
      s.rot = rr(0, TAU);
      s.cell = CELL.RING;
      s.ramp = i === 0 ? RAMP.SHOCK : RAMP.RING_DUST;
      s.heat = 0.5;
      if (i === 0) s.tint(col[0] * 0.6 + 0.4, col[1] * 0.6 + 0.4, col[2] * 0.6 + 0.4, 0.95);
      else s.tint(dust[0], dust[1], dust[2], 0.9);
      (i === 0 ? k.glow : k.main).emit(s, k.time);
    }
  }
  // the dust wall racing outward (16 + puffs)
  const n = Math.max(16, Math.round((22 + R * 0.6) * k.q));
  for (let i = 0; i < n; i++) {
    const a = (i / n) * TAU + rr(-0.12, 0.12);
    const sp = rr(16, 30) * (0.6 + R / 50);
    s.reset();
    s.x = at.x + Math.cos(a) * 2;
    s.y = at.y + 0.4;
    s.z = at.z + Math.sin(a) * 2;
    s.vx = Math.cos(a) * sp;
    s.vy = rr(1, 4);
    s.vz = Math.sin(a) * sp;
    s.air(1.7, k.wind, -0.4);
    s.floor = at.y;
    s.life = rr(1.8, 3.2);
    s.size0 = rr(1, 2);
    s.size1 = rr(4, 7.5) * (0.7 + R / 60);
    s.rot = rr(0, TAU);
    s.spin = rr(-0.5, 0.5);
    s.turb = 0.3;
    s.cell = i & 1 ? CELL.BILLOW : CELL.DUST;
    s.ramp = RAMP.DUST;
    s.tint(dust[0], dust[1], dust[2], 0.9);
    k.main.emit(s, k.time);
  }
  // crater: a dark scorch + crack decal (r 6)
  s.reset();
  s.x = at.x;
  s.y = at.y + 0.05;
  s.z = at.z;
  s.vy = 1;
  s.stretch = -2;
  s.rot = rr(0, TAU);
  s.size0 = s.size1 = 12;
  s.life = 90;
  s.cell = CELL.SCORCH;
  s.ramp = RAMP.SCORCH;
  s.tint(0.11, 0.1, 0.095, 0.9);
  k.decals.emit(s, k.time);
  // chips + a column of dust at the fist
  for (let i = 0; i < 22; i++) {
    const a = rr(0, TAU);
    const sp = rr(6, 16);
    s.reset().pos(at);
    s.vx = Math.cos(a) * sp * 0.6;
    s.vy = rr(5, 14);
    s.vz = Math.sin(a) * sp * 0.6;
    s.air(0.3, k.wind, k.gravity);
    s.floor = at.y - 0.3;
    s.life = rr(1, 2);
    s.size0 = s.size1 = rr(0.1, 0.32);
    s.rot = rr(0, TAU);
    s.spin = rr(-10, 10);
    s.cell = CELL.CHIP;
    s.ramp = RAMP.SOLID;
    s.tint(dust[0] * 0.75, dust[1] * 0.75, dust[2] * 0.75, 1);
    k.main.emit(s, k.time);
  }
  for (let i = 0; i < 6; i++) {
    s.reset().pos(at);
    s.x += rr(-1, 1);
    s.z += rr(-1, 1);
    s.vx = rr(-2, 2);
    s.vy = rr(6, 12);
    s.vz = rr(-2, 2);
    s.air(1.2, k.wind, -1);
    s.life = rr(1.8, 3);
    s.size0 = 1.4;
    s.size1 = rr(4, 7);
    s.rot = rr(0, TAU);
    s.cell = CELL.SMOKE_A;
    s.ramp = RAMP.DUST;
    s.tint(dust[0] * 0.9, dust[1] * 0.9, dust[2] * 0.9, 0.8);
    k.main.emit(s, k.time);
  }
  k.flash(at.x, at.y + 1.5, at.z, 1200 + R * 40, 6, 25 + R * 1.5, 0, col[0] * 0.5 + 0.5, col[1] * 0.5 + 0.5, col[2] * 0.5 + 0.5);
}

/** Glassing: molten glow blobs along a trench segment a → b (flat, cooling white → orange → black over `life` s). */
export function molten(k: FxKit, a: THREE.Vector3, b: THREE.Vector3, w: number, life: number, max: number): number {
  const s = k.s;
  const dx = b.x - a.x, dy = b.y - a.y, dz = b.z - a.z;
  const len = Math.sqrt(dx * dx + dy * dy + dz * dz);
  const n = Math.min(max, Math.max(1, Math.round(len / Math.max(1.2, w * 0.8))));
  for (let i = 0; i < n; i++) {
    const t = (i + Math.random()) / n;
    s.reset();
    s.x = a.x + dx * t + rr(-0.2, 0.2) * w;
    s.y = a.y + dy * t + 0.08;
    s.z = a.z + dz * t + rr(-0.2, 0.2) * w;
    s.stretch = -1;
    s.rot = rr(0, TAU);
    s.size0 = w * rr(1.0, 1.3);
    s.size1 = w * rr(1.1, 1.5);
    s.life = life * rr(0.85, 1.15);
    s.cell = CELL.GLOW;
    s.ramp = RAMP.MOLTEN;
    s.heat = 2.4;
    s.tint(1, 1, 1, 1);
    k.glow.emit(s, k.time);
  }
  return n;
}

/** Heat shimmer / steam wisps rising off a fresh trench point. */
export function trenchSmoke(k: FxKit, at: THREE.Vector3, w: number): void {
  const s = k.s;
  s.reset().pos(at);
  s.vx = rr(-0.5, 0.5);
  s.vy = rr(1.5, 3.5);
  s.vz = rr(-0.5, 0.5);
  s.air(0.9, k.wind, 0.5);
  s.life = rr(2.5, 4.5);
  s.delay = rr(0, 0.4);
  s.size0 = w * 0.6;
  s.size1 = w * rr(2, 3);
  s.rot = rr(0, TAU);
  s.spin = rr(-0.3, 0.3);
  s.turb = 0.3;
  s.cell = CELL.SMOKE_B;
  s.ramp = RAMP.FIRE_SMOKE;
  k.main.emit(s, k.time);
}
