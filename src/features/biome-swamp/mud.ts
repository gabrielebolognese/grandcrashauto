import type RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import '../../terrain/api';
import { CFG } from './config';

/**
 * B10 · Mud (the V01 fallback: src/vehicle does not read `surfaceInfoAt().sink` yet). The player's car on swamp mud
 * (the biome's `surface.sink` > 0, ≥ 2 wheels on dirt / under water, not on a road) below 8 m/s settles into it at
 * 0.4 m/s down to 1.1 m (the doors): the body drags (linear damping ramped up to 2.5 with the depth), the wheels throw
 * mud while you floor it, and full throttle still crawls it out onto firmer ground (grass tops, roads) where it rises
 * again. Left stuck to the doors without throttle for 10 s, the swamp SWALLOWS it: bubbles, it slides under, reset.
 * The sinking is visual (the interpolated car root is lowered after the vehicle's update): the raycast suspension
 * keeps the physics stable. TODO(V01): replace with the vehicle reading `surfaceInfoAt().sink` itself.
 */

const FIRM = new Set(['asphalt', 'concrete', 'wood', 'metal', 'glass', 'rock', 'gravel', 'snow']);
const _p = new THREE.Vector3();
const _v = new THREE.Vector3();

export class SwampMud {
  /** Metres the car's visual sits in the mud right now. */
  sunk = 0;
  /** On mud this frame (the fallback is acting). */
  onMud = false;
  /** Seconds stuck at the cap (swallow timer). */
  stuckT = 0;
  /** > 0 while the swamp swallows the car (s elapsed). */
  swallowT = 0;
  /** Cars swallowed this session. */
  swallowed = 0;
  private body: RAPIER.RigidBody | null = null;
  private savedDamp = NaN;
  private sprayT = 0;
  private bubbleT = 0;
  private readonly unsub: (() => void)[] = [];

  constructor(private ctx: GameContext) {
    this.unsub.push(ctx.events.on('carReset', () => this.clear()));
    this.unsub.push(ctx.events.on('modeChanged', () => this.clear()));
  }

  /** Back to normal at once (reset, mode change, module asleep). */
  clear(): void {
    this.restoreDamping();
    this.sunk = 0;
    this.onMud = false;
    this.stuckT = 0;
    this.swallowT = 0;
  }

  private restoreDamping(): void {
    const b = this.body;
    if (b && this.savedDamp === this.savedDamp) {
      try {
        b.setLinearDamping(this.savedDamp);
      } catch {
        /* body gone */
      }
    }
    this.savedDamp = NaN;
    this.body = null;
  }

  /** Is the car on swamp mud right now (≥ 2 wheels on soft ground of a sinking biome, not on a road)? */
  private mudUnder(): boolean {
    const v = this.ctx.vehicle;
    const t = this.ctx.terrain;
    if (!t?.surfaceInfoAt) return false;
    const s = v.state;
    const S = t.surfaceInfoAt(s.position.x, s.position.z);
    if (!(S.sink > 0) || S.surf === 'asphalt' || S.surf === 'concrete') return false;
    if (S.cover !== 'mud' && S.surf !== 'water') return false;
    if (this.ctx.highways?.isOnHighway?.(s.position.x, s.position.z)) return false;
    let soft = 0;
    for (const w of s.wheels) if (w.contact && !FIRM.has(w.surface)) soft++;
    return soft >= 2;
  }

  /** Per frame, AFTER the vehicle's update (the feature runs in the postVehicle slot). `active` = the swamp is near. */
  update(dt: number, active: boolean): void {
    const ctx = this.ctx;
    const v = ctx.vehicle;
    const M = CFG.mud;
    const driving = active && v?.active && !!v.chassis && (ctx.game.mode ?? 'car') === 'car' && !v.state.exploded && ctx.game.state === 'driving';
    if (!driving) {
      if (this.sunk > 0 || this.body) this.clear();
      return;
    }
    const s = v.state;
    const speed = Math.abs(s.speed);
    // swallowed: stay under until the reset's carReset (or 4 s, if none comes)
    if (this.swallowT < 0) {
      this.swallowT -= dt;
      if (this.swallowT < -4) this.clear();
      else this.apply();
      return;
    }
    // the swamp swallows it: slide under, bubbles, then the usual reset
    if (this.swallowT > 0) {
      this.swallowT += dt;
      this.sunk = Math.min(M.swallowDepth, M.maxSink + ((M.swallowDepth - M.maxSink) * this.swallowT) / M.swallowTime);
      this.bubbles(dt, 0.08, 1.6);
      this.apply();
      if (this.swallowT >= M.swallowTime) {
        this.swallowT = -1e-3;
        this.swallowed++;
        ctx.game.requestReset({ keepScene: true }); // T4 hook (FR-0019)
      }
      return;
    }
    const mud = !s.airborne && this.mudUnder();
    this.onMud = mud;
    if (mud && speed < M.slowSpeed) {
      const k = Math.min(1, (M.slowSpeed - speed) / (M.slowSpeed * 0.75));
      this.sunk = Math.min(M.maxSink, this.sunk + M.rate * k * dt);
    } else {
      this.sunk = Math.max(0, this.sunk - M.rise * dt * (mud ? 0.5 : 1));
    }
    // drag: linear damping ramped with the depth (set once per change, restored when out)
    const chassis = v.chassis!;
    if (this.body && this.body !== chassis) this.restoreDamping();
    if (this.sunk > 0.02 && mud) {
      if (!this.body) {
        this.body = chassis;
        this.savedDamp = chassis.linearDamping();
      }
      const d = M.damping * Math.min(1, M.dampStart + (1 - M.dampStart) * (this.sunk / M.maxSink));
      chassis.setLinearDamping(Math.max(this.savedDamp || 0, d));
    } else if (this.body) this.restoreDamping();
    // wheels spinning in the mud: brown spray off the driven wheels, bubbles when it settles
    const thr = Math.abs(s.throttle);
    if (mud && this.sunk > 0.05) {
      this.sprayT -= dt;
      if (thr > 0.3 && this.sprayT <= 0) {
        this.sprayT = M.sprayEvery;
        const n = s.wheels.length;
        for (let i = Math.max(0, n - 2); i < n; i++) {
          const w = s.wheels[i];
          _p.copy(w.position);
          _p.y += 0.2;
          ctx.fx.dust(_p, 0.5 + thr * 0.9, M.color);
        }
      }
      if (thr < 0.2 && speed < 2) this.bubbles(dt, 0.6, 0.5);
    }
    // stuck at the doors without throttle → swallow
    if (M.swallowS > 0 && mud && this.sunk >= M.maxSink - 0.01 && speed < M.swallowSpeed && thr < 0.15) {
      this.stuckT += dt;
      if (this.stuckT >= M.swallowS) {
        this.stuckT = 0;
        this.swallowT = 1e-3;
        ctx.events.emit('toast', { text: '🐊 The swamp swallows your car…', ms: 2600 });
      }
    } else this.stuckT = 0;
    this.apply();
  }

  private bubbles(dt: number, every: number, size: number): void {
    this.bubbleT -= dt;
    if (this.bubbleT > 0) return;
    this.bubbleT = every;
    const s = this.ctx.vehicle.state;
    _v.set((Math.random() - 0.5) * 2.2, 0, (Math.random() - 0.5) * 3.6).applyQuaternion(s.quaternion);
    _p.set(s.position.x + _v.x, s.position.y - this.sunk * 0.4, s.position.z + _v.z);
    this.ctx.fx.bubbles?.(_p, size);
  }

  /** Lower the interpolated car root (the vehicle set it this frame). */
  private apply(): void {
    const o = this.ctx.vehicle.object;
    if (o && this.sunk > 0) o.position.y -= this.sunk;
  }

  dispose(): void {
    for (const u of this.unsub) u();
    this.unsub.length = 0;
    this.clear();
  }
}
