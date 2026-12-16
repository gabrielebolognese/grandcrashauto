import * as THREE from 'three';
import { CONFIG } from '../config';
import type { GameContext } from '../game/contracts';

/**
 * Z07 · Haptic destruction (Android: `navigator.vibrate`; iOS has no vibration API, so nothing happens there).
 * Every blast becomes a pattern from its radius r and its distance d to the camera: r < 8 m = a 20 ms tick (a car
 * pop), r < 40 m = a double thump [40, 30, 70] (a tanker), bigger = a rolling rumble [60, 40, 120, 40, tail] with
 * tail = 200 + min(600, r × 4) ms; from r ≥ 120 m (nukes, jumbo fireballs) the tail is a train of 40 ms cells whose
 * duty cycle swells and fades with the shockwave. Vibration lengths scale with 1 − d / (r × 30) (skipped < 0.1) and the
 * pattern waits for the shock front: d / 343 game seconds (the thunder rule), so slow-mo stretches it too.
 * At most one pattern per 250 ms (two reports of one blast — D01's bridge + the legacy event — keep the stronger).
 * Sources: 'explosion', 'planeExplosion' (nukes ≥ 300 m), D01's 'damage.hit' of kind 'explosion'. The UI's
 * `vibrate()` checks the Vibration setting. `log` keeps the last 16 patterns (the `haptics` command, the tour).
 */

interface Pending {
  at: number; // game time to fire
  strength: number; // r × scale, to keep the stronger of two reports
  pattern: number[];
  r: number;
  d: number;
}

export interface HapticLogEntry {
  t: number; // performance.now() when it fired (or was skipped)
  r: number;
  d: number;
  delayS: number;
  pattern: number[];
  fired: boolean;
}

const _v = new THREE.Vector3();

export class Haptics {
  readonly log: HapticLogEntry[] = [];
  private queue: Pending[] = [];
  private lastFire = -1e9;

  constructor(
    private ctx: GameContext,
    private out: (pattern: number | number[]) => void,
  ) {}

  /** The pattern for a blast of radius r at distance d (null = too far / too small to feel). Allocates (rare). */
  static patternFor(r: number, d: number): number[] | null {
    const H = CONFIG.quality.haptics;
    const reach = Math.max(1, r * H.reach);
    const s = 1 - d / reach;
    if (!(s >= H.minScale)) return null;
    const on = (ms: number, min = 8) => Math.max(min, Math.round(ms * s));
    if (r < H.smallR) return [on(20)];
    if (r < H.midR) return [on(40), 30, on(70)];
    const tail = 200 + Math.min(600, r * 4);
    const head = [on(60), 40, on(120), 40];
    if (r < H.rumbleR) return [...head, on(tail)];
    // rolling rumble: 40 ms cells whose "on" share swells in, holds, fades out (vibrate() has no amplitude: duty
    // cycle is the only loudness a phone motor understands)
    const cells = Math.max(4, Math.round(tail / 40));
    for (let i = 0; i < cells; i++) {
      const x = (i + 0.5) / cells;
      const env = x < 0.3 ? x / 0.3 : x > 0.6 ? (1 - x) / 0.4 : 1;
      const dur = Math.round(40 * (0.25 + 0.75 * env) * s);
      head.push(Math.max(6, dur), Math.max(4, 40 - dur));
    }
    head.pop(); // no trailing pause
    return head;
  }

  /** A blast at `pos` (LOCAL coords) with radius r (m). */
  blast(pos: THREE.Vector3, r: number): void {
    if (!(r > 0) || !this.ctx.settings.values.vibration) return;
    const H = CONFIG.quality.haptics;
    const cam = this.ctx.engine.camera;
    cam.getWorldPosition(_v);
    const d = _v.distanceTo(pos);
    const pattern = Haptics.patternFor(r, d);
    if (!pattern) return;
    const delay = Math.min(H.maxDelayS, d / H.speedOfSound);
    const at = this.ctx.engine.time + delay;
    const strength = r * (1 - d / Math.max(1, r * H.reach));
    const gap = H.gapMs / 1000;
    // one blast reported twice (D01 bridge + legacy event, plane + fireball): keep the stronger
    for (const p of this.queue) {
      if (Math.abs(p.at - at) < gap) {
        if (strength > p.strength) {
          p.at = at;
          p.strength = strength;
          p.pattern = pattern;
          p.r = r;
          p.d = d;
        }
        return;
      }
    }
    if (this.queue.length >= 8) this.queue.shift();
    this.queue.push({ at, strength, pattern, r, d });
  }

  /** Per frame (UI.update): fire what the shock front reached. */
  update(): void {
    if (!this.queue.length) return;
    const now = this.ctx.engine.time;
    for (let i = 0; i < this.queue.length; i++) {
      const p = this.queue[i];
      if (p.at > now) continue;
      this.queue.splice(i--, 1);
      const real = performance.now();
      const fired = real - this.lastFire >= CONFIG.quality.haptics.gapMs;
      if (fired) {
        this.lastFire = real;
        this.out(p.pattern);
      }
      this.log.push({ t: Math.round(real), r: Math.round(p.r), d: Math.round(p.d), delayS: +(p.d / CONFIG.quality.haptics.speedOfSound).toFixed(2), pattern: p.pattern, fired });
      if (this.log.length > 16) this.log.shift();
    }
  }

  /** Drop what has not fired yet (reset / state change). */
  clear(): void {
    this.queue.length = 0;
  }
}
