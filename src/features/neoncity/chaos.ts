import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerChaosEvent } from '../chaos/registry';
import type { ChaosWhere, PlaceRequest } from '../chaos/types';
import type { NeonCity } from './NeonCity';
import type { Site } from './Power';
import { NEON_DISTRICT_NAMES } from '../../terrain/neon/kit';
import { neonDistrictAt } from '../../terrain/neon/districts';

/**
 * B27-b · F06 chaos event `blackout`: inside a neon metropolis a substation blows (neon blast) and the blackout wave
 * rolls out 2.5 km at 400 m/s: towers, billboards, holograms, the grid ground and the R02 neon roads go dark, then
 * flicker back 6–10 s later. Mayhem+ (or variant `reactor`): 25 % the reactor itself goes and the whole city stays
 * dark until a restore. Nothing left to blow → a rolling wave from the placement.
 */

let getSys: () => NeonCity | null = () => null;

/** index.ts hands the live system over (the feature owns it). */
export function bindNeonChaos(fn: () => NeonCity | null): void {
  getSys = fn;
}

const _f = new THREE.Vector3();

function focus(ctx: GameContext): THREE.Vector3 {
  return _f.copy(ctx.control?.active?.focus ?? ctx.engine.camera.position);
}

/** The metropolis is around the player (within its radius + 2 km). */
function near(ctx: GameContext): boolean {
  const s = getSys();
  const m = s?.metro;
  if (!s || !m) return false;
  const f = focus(ctx);
  const o = ctx.origin.offset;
  return (f.x + o.x - m.ax) ** 2 + (f.z + o.z - m.az) ** 2 < (m.R + 2000) ** 2;
}

/** The live substation to blow: in front of the camera and 300–3000 m out preferred, else the nearest alive. */
function pickSub(ctx: GameContext, s: NeonCity): Site | null {
  const o = ctx.origin.offset;
  const f = focus(ctx);
  const cam = ctx.engine.camera;
  const fwd = cam.getWorldDirection(new THREE.Vector3());
  let best: Site | null = null;
  let bs = -Infinity;
  for (const site of s.power.sites) {
    if (site.id === 0 || site.dead) continue;
    const dx = site.ax - o.x - f.x;
    const dz = site.az - o.z - f.z;
    const d = Math.sqrt(dx * dx + dz * dz);
    const ahead = (dx * fwd.x + dz * fwd.z) / Math.max(1, d);
    const band = d < 250 ? -1.5 : d > 3500 ? -(d - 3500) / 1000 : 0;
    const score = ahead + band + Math.random() * 0.4;
    if (score > bs) {
      bs = score;
      best = site;
    }
  }
  return best;
}

function label(ax: number, az: number): string {
  const name = NEON_DISTRICT_NAMES[neonDistrictAt(ax, az).index] ?? 'neon';
  return `in the ${name} district`;
}

function place(ctx: GameContext, _req: PlaceRequest, out: ChaosWhere): boolean {
  const s = getSys();
  const m = s?.metro;
  if (!s || !m) return false;
  const o = ctx.origin.offset;
  const site = pickSub(ctx, s);
  const ax = site ? site.ax : m.plantX;
  const az = site ? site.az : m.plantZ;
  const f = focus(ctx);
  out.position.set(ax - o.x, m.y, az - o.z);
  out.dir.set(out.position.x - f.x, 0, out.position.z - f.z);
  out.dist = out.dir.length();
  if (out.dist > 1e-3) out.dir.multiplyScalar(1 / out.dist);
  else out.dir.set(0, 0, 1);
  out.road = null;
  out.water = false;
  out.near = false;
  out.flying = ctx.game.mode === 'plane';
  out.label = label(ax, az);
  return true;
}

registerChaosEvent({
  id: 'blackout',
  title: 'City blackout',
  icon: '🌃',
  feature: 'neoncity',
  weight: 3,
  minLevel: 1,
  cooldown: 50,
  favour: false,
  place,
  needs: near,
  headline: (w) => `Power grid fails ${w.label}: the neon metropolis goes dark`,
  run(ctx, w, o) {
    const s = getSys();
    const m = s?.metro;
    if (!s || !m) return null;
    const off = ctx.origin.offset;
    const reactor = s.power.sites[0];
    const wantReactor = o.variant === 'reactor' || o.variant === 'city' || (o.level >= 3 && Math.random() < 0.25);
    if (wantReactor && reactor && !reactor.dead) {
      if (reactor.handle) reactor.handle.kill();
      else s.power.kill(reactor);
      return { duration: 30, headline: 'The neon metropolis reactor explodes: the whole city goes dark', position: new THREE.Vector3(m.plantX - off.x, m.y, m.plantZ - off.z) };
    }
    const ax = w.position.x + off.x;
    const az = w.position.z + off.z;
    const site = s.power.sites.find((x) => x.id > 0 && !x.dead && Math.abs(x.ax - ax) < 1 && Math.abs(x.az - az) < 1);
    if (site) {
      // D01 kill → Power.kill → the wave + NeonCity.onSub (neon blast, `blackout` event)
      if (site.handle) site.handle.kill();
      else s.power.kill(site);
    } else {
      const R = Math.min(5000, 2000 + 600 * o.power);
      s.blackoutAt(ax, az, R);
    }
    return { duration: 2500 / 400 + 10 };
  },
});
