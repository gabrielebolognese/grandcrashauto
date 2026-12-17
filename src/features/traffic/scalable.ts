import type { GameContext } from '../../game/contracts';
import { registerScalable } from '../god-size/registry';
import { KINDS } from './kinds';
import { F_ALIVE } from './TrafficSim';
import type { TrafficSystem } from './TrafficSystem';

/**
 * T5 · ASK-T2 (T2-N10 size ray): R04 traffic cars re-size in place: `sim.scale[i]` drives the render (near mesh, far
 * silhouette, glow, beams), the pooled box (× scale about the ground point, mass × s^2.2, re-applied whenever the car
 * gets a body again) and its half length in the lane model (a giant car keeps the queue behind it at a distance).
 * A kinematic car keeps driving its lane at the new size; frozen wrecks lose their body (the ray lets go).
 */
interface CarHandle {
  i: number;
  seed: number;
  t: TrafficSystem;
}

function sys(ctx: GameContext): TrafficSystem | null {
  const t = ctx.features.traffic as unknown as TrafficSystem | undefined;
  return t && t.phys && t.sim ? t : null;
}

const alive = (h: CarHandle): boolean => (h.t.sim.flags[h.i] & F_ALIVE) !== 0 && h.t.sim.seed[h.i] === h.seed;

registerScalable<CarHandle>({
  id: 'traffic',
  feature: 'traffic',
  order: 35,
  match: (body, ctx, collider) => {
    const t = sys(ctx);
    if (!t) return null;
    let i = collider !== -1 && Number.isFinite(collider) ? t.phys.carOf(collider) : -1;
    if (i < 0) {
      const n = body.numColliders();
      for (let k = 0; k < n && i < 0; k++) i = t.phys.carOf(body.collider(k).handle);
    }
    if (i < 0 || !(t.sim.flags[i] & F_ALIVE)) return null;
    const b = t.phys.bodyOfCar(i);
    return b && b.handle === body.handle ? { i, seed: t.sim.seed[i], t } : null;
  },
  scaleOf: (h) => h.t.sim.scale[h.i] || 1,
  setScale: (h, s) => {
    if (!alive(h)) return false;
    const sim = h.t.sim;
    sim.scale[h.i] = Math.min(24, Math.max(0.05, s));
    sim.setKind(h.i, sim.kind[h.i]); // half length × scale (lane gaps)
    return !!h.t.phys.resize(h.i);
  },
  alive: (h) => alive(h) && !!h.t.phys.bodyOfCar(h.i),
  despawn: (h) => {
    if (alive(h)) h.t.sim.remove(h.i);
  },
  bodyOf: (h) => (alive(h) ? h.t.phys.bodyOfCar(h.i) : null),
  label: (h) => {
    const k = KINDS[h.t.sim.kind[h.i]];
    return k && k.heavy ? String(k.id) : 'car';
  },
});
