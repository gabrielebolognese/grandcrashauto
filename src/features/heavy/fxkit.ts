import * as THREE from 'three';
import type { FxKit } from '../../fx/kit';
import { CELL, RAMP } from '../../fx/textures';
import type { GameContext } from '../../game/contracts';

/**
 * V04 · thin helpers over T8's fx particle kit (duck-typed, optional: 0 extra draw calls, the shared GPU pools).
 * Every emitter is allocation-free and returns quietly without the kit.
 */

export function fxKit(ctx: GameContext): FxKit | null {
  const k = ctx.fx as unknown as Partial<FxKit>;
  return k && k.s && k.glow && k.main && typeof k.time === 'number' ? (k as FxKit) : null;
}

const rnd = (a: number, b: number) => a + Math.random() * (b - a);

/** One dust / smoke puff at p drifting along dir at `speed`; gray 0..1 tint, size m. */
export function emitPuff(ctx: GameContext, p: THREE.Vector3, dir: THREE.Vector3, speed: number, gray: number, size: number, life = 3.5): void {
  const k = fxKit(ctx);
  if (!k) return;
  const s = k.s.reset();
  s.x = p.x + rnd(-0.3, 0.3);
  s.y = p.y + rnd(-0.3, 0.3);
  s.z = p.z + rnd(-0.3, 0.3);
  s.vx = dir.x * speed + rnd(-0.6, 0.6);
  s.vy = dir.y * speed + rnd(0, 0.8);
  s.vz = dir.z * speed + rnd(-0.6, 0.6);
  s.air(0.6, k.wind, 0.15);
  s.size0 = size * 0.6;
  s.size1 = size * rnd(1.8, 2.6);
  s.life = life * rnd(0.8, 1.2);
  s.rot = rnd(0, 6.28);
  s.spin = rnd(-0.4, 0.4);
  s.turb = 0.25;
  s.cell = CELL.DUST;
  s.ramp = RAMP.DUST;
  s.tint(gray, gray * 0.96, gray * 0.9, 0.7);
  k.main.emit(s, k.time);
}

/** A ring of ground dust thrown outward from c (radius r, n puffs): cannon blast, landings, track spin. */
export function emitDustRing(ctx: GameContext, c: THREE.Vector3, r: number, n: number, speed: number, gray = 0.72, size = 1.6): void {
  const k = fxKit(ctx);
  if (!k) return;
  const m = Math.max(3, Math.round(n * Math.max(0.35, k.q)));
  for (let i = 0; i < m; i++) {
    const a = (i / m) * Math.PI * 2 + rnd(-0.2, 0.2);
    const ca = Math.cos(a), sa = Math.sin(a);
    const s = k.s.reset();
    s.x = c.x + ca * r * rnd(0.2, 0.6);
    s.z = c.z + sa * r * rnd(0.2, 0.6);
    s.y = k.ground(s.x, s.z) + 0.3;
    s.vx = ca * speed * rnd(0.6, 1.2);
    s.vy = rnd(0.4, 1.6);
    s.vz = sa * speed * rnd(0.6, 1.2);
    s.air(1.1, k.wind, 0.1);
    s.size0 = size * 0.7;
    s.size1 = size * rnd(2.4, 3.4);
    s.life = rnd(2.5, 4.5);
    s.rot = rnd(0, 6.28);
    s.spin = rnd(-0.5, 0.5);
    s.turb = 0.3;
    s.cell = CELL.DUST;
    s.ramp = RAMP.DUST;
    s.tint(gray, gray * 0.95, gray * 0.88, 0.75);
    k.main.emit(s, k.time);
  }
}

/** Muzzle: a hot cone of flame along dir, a smoke cloud, a light flash. */
export function emitMuzzle(ctx: GameContext, p: THREE.Vector3, dir: THREE.Vector3, size: number): void {
  const k = fxKit(ctx);
  if (!k) return;
  k.flash(p.x, p.y, p.z, 9 * size, 9, 40 * size);
  for (let i = 0; i < 7; i++) {
    const s = k.s.reset();
    const f = i / 6;
    s.x = p.x + dir.x * f * 2.4 * size;
    s.y = p.y + dir.y * f * 2.4 * size;
    s.z = p.z + dir.z * f * 2.4 * size;
    s.vx = dir.x * rnd(12, 26) * size;
    s.vy = dir.y * rnd(12, 26) * size;
    s.vz = dir.z * rnd(12, 26) * size;
    s.air(5, k.wind, 0);
    s.size0 = size * (1.3 - f * 0.6);
    s.size1 = size * (0.4 + f);
    s.life = rnd(0.09, 0.16);
    s.rot = rnd(0, 6.28);
    s.cell = i % 2 ? CELL.FLAME_A : CELL.FLAME_B;
    s.ramp = RAMP.FIREBALL;
    s.heat = 2.4;
    s.tint(1, 0.8, 0.5, 1);
    k.glow.emit(s, k.time);
  }
  for (let i = 0; i < 9; i++) {
    const s = k.s.reset();
    const f = Math.random();
    s.x = p.x + dir.x * f * 3 * size;
    s.y = p.y + dir.y * f * 3 * size;
    s.z = p.z + dir.z * f * 3 * size;
    s.vx = dir.x * rnd(4, 11) + rnd(-2.5, 2.5);
    s.vy = dir.y * rnd(4, 11) + rnd(-0.5, 2);
    s.vz = dir.z * rnd(4, 11) + rnd(-2.5, 2.5);
    s.air(1.4, k.wind, 0.4);
    s.size0 = size * rnd(0.8, 1.4);
    s.size1 = size * rnd(3.5, 5.5);
    s.life = rnd(2.5, 4.5);
    s.rot = rnd(0, 6.28);
    s.spin = rnd(-0.5, 0.5);
    s.turb = 0.35;
    s.cell = Math.random() < 0.5 ? CELL.SMOKE_A : CELL.SMOKE_B;
    s.ramp = RAMP.SMOKE_LIGHT;
    s.tint(0.62, 0.6, 0.57, 0.55);
    k.main.emit(s, k.time);
  }
}

/** Clods of dirt / gravel kicked up at p (tracks digging, a blade cutting). */
export function emitClods(ctx: GameContext, p: THREE.Vector3, vel: THREE.Vector3, n: number, color = 0x6b5a45): void {
  const k = fxKit(ctx);
  if (!k) return;
  const r = ((color >> 16) & 255) / 255, g = ((color >> 8) & 255) / 255, b = (color & 255) / 255;
  for (let i = 0; i < n; i++) {
    const s = k.s.reset();
    s.x = p.x + rnd(-0.5, 0.5);
    s.y = p.y + rnd(0, 0.4);
    s.z = p.z + rnd(-0.5, 0.5);
    s.vx = vel.x + rnd(-2, 2);
    s.vy = vel.y + rnd(1.5, 4.5);
    s.vz = vel.z + rnd(-2, 2);
    s.air(0.3, k.wind, k.gravity);
    s.floor = k.ground(s.x, s.z) + 0.05;
    s.size0 = s.size1 = rnd(0.08, 0.22);
    s.life = rnd(1.2, 2.4);
    s.rot = rnd(0, 6.28);
    s.spin = rnd(-10, 10);
    s.cell = CELL.CHIP;
    s.ramp = RAMP.SOLID;
    s.tint(r, g, b, 1);
    k.main.emit(s, k.time);
  }
}
