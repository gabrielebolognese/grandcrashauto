import * as THREE from 'three';
import type { GameContext } from '../contracts';
import type { Handoff, Playable } from '../registry';
import { blankHandoff } from './carPlayable';

const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _d = new THREE.Vector3();

/**
 * Z00 · Thin core adapter: the player on foot as a Playable (`become foot`). It drives the existing walker
 * (src/walk: fall, land, walk, run, jump, first / third person camera) in the world. From the car you step out beside
 * it; from a plane you jump out at its height and speed (skydive). Explode = a self-destruct blast that throws you into
 * the air; reset = back on your feet at the nearest road; F next to your parked car = get back in. Owner: T1.
 */
export function footPlayable(ctx: GameContext): Playable {
  const groundAt = (x: number, z: number) => {
    try {
      const g = ctx.world.groundHeightAt(x, z);
      return Number.isFinite(g) ? g : 0;
    } catch {
      return 0;
    }
  };
  const walker = ctx.walker;
  const put = (pos: THREE.Vector3, vel: THREE.Vector3, yaw: number) => {
    if (!walker.enterWorld) throw new Error('the walker has no world mode');
    walker.enterWorld(pos, vel, yaw);
  };
  const self: Playable = {
    id: 'foot',
    mode: 'foot',
    enter(h) {
      _p.copy(h.position);
      if (h.grounded && h.agl < 3) {
        // step out on the left of what you were driving (left = +X at yaw 0)
        _p.x += Math.cos(h.yaw) * 2.6;
        _p.z -= Math.sin(h.yaw) * 2.6;
      }
      put(_p, h.velocity, h.yaw);
    },
    exit() {
      const out = self.handoff(blankHandoff());
      walker.stop();
      return out;
    },
    place(h) {
      put(h.position, h.velocity, h.yaw);
    },
    handoff(out: Handoff) {
      const f = walker.focus;
      if (f) out.position.copy(f);
      else out.position.copy(ctx.engine.camera.position);
      out.velocity.copy(walker.worldVelocity ?? _v.set(0, 0, 0));
      out.yaw = walker.worldYaw ?? 0;
      out.pitch = 0;
      out.agl = Math.max(0, out.position.y - groundAt(out.position.x, out.position.z));
      out.grounded = walker.mode !== 'fall';
      return out;
    },
    get focus() {
      return walker.focus;
    },
    // T8 hook (ASK-T2): the rewind poses the walker exactly (pose, velocity, fall / ground, landing stage, clip)
    get rewindable() {
      return walker.rewindable;
    },
    explode() {
      if (ctx.features.skydive?.cutAway()) return; // T8 hook (C07): X under a canopy cuts it away
      // self-destruct: a car-sized blast where you stand, and it throws you high into the air
      const f = walker.focus;
      if (!f) return;
      _p.copy(f);
      // fx / audio / camera / npcs / props all react to the 'explosion' event (fireball, boom, shake, panic, debris)
      ctx.events.emit('explosion', { position: _p.clone().setY(_p.y + 0.6), radius: 9, force: 26000 });
      const a = Math.random() * Math.PI * 2;
      _d.set(Math.cos(a) * 7, 19 + Math.random() * 5, Math.sin(a) * 7);
      put(_p.setY(_p.y + 0.4), _d, walker.worldYaw ?? 0);
      ctx.game.slowMo(0.3, 1.2);
    },
    reset() {
      const f = walker.focus;
      _p.copy(f ?? ctx.vehicle.state.position);
      const pose = ctx.world.findRespawn(_p, walker.worldYaw ?? 0);
      ctx.ui.fade(() => {
        _p.set(pose.position.x, pose.position.y, pose.position.z);
        put(_p, _v.set(0, 0, 0), pose.yaw);
      });
    },
    interact() {
      if (walker.mode === 'fall' && ctx.features.skydive?.interact()) return true; // T8 hook (C07): F skydiving = a plane
      // T7 hook (SH02): F within reach of a ship's boarding point (12 m / big ships 30 m) takes her helm
      if (ctx.ships?.boardFrom?.('foot')) return true;
      if (ctx.features.heli?.boardFrom?.('foot')) return true; // T7 hook (P05): F next to a parked heli flies it
      if (ctx.features.halcyon?.boardFrom?.('foot')) return true; // T7 hook (T7-N02): F next to a parked jet on a Halcyon deck
      if (ctx.features.bases?.boardFrom?.('foot')) return true; // T5 hook (S09): F next to a parked base tank drives it
      if (ctx.features.circus?.boardFrom('foot')) return true; // T8 hook (T8-N03): F at the circus cannon / Globe of Speed
      if (ctx.features.parade?.boardFrom('foot')) return true; // T8 hook (T8-N02): F next to a balloon rope team = take / drop a rope
      if (ctx.features.bassquake?.boardFrom('foot')) return true; // T8 hook (T8-N11): F at the festival's DJ booth = take / leave the decks
      if (ctx.features.boarding?.boardFrom('foot')) return true; // T8 hook (FR-0004): F next to a parked car / truck / plane = climb in
      // F next to your parked car: get back in (the car stays where it is)
      const f = walker.focus;
      if (!f || !ctx.vehicle.active || ctx.vehicle.state.exploded) return false;
      if (f.distanceTo(ctx.vehicle.state.position) > 7) {
        ctx.events.emit('toast', { text: '🚗 Walk to your car and press F — or "become car" brings it to you', ms: 2200 });
        return false;
      }
      walker.stop();
      ctx.game.setMode('car');
      ctx.cameraRig.setMode('chase');
      ctx.cameraRig.snap();
      ctx.events.emit('controlChanged', { id: 'car', mode: 'car' });
      return true;
    },
  };
  // T8 hook (ASK-T2 Gulliver): the size ray's ME on foot grows / shrinks the walker (god-size reads control.active.setScale)
  Object.assign(self, { setScale: (s: number) => walker.setScale?.(s) });
  return self;
}
