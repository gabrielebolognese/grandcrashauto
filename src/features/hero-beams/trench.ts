import * as THREE from 'three';
import type { FxKit } from '../../fx/kit';
import type { GameContext } from '../../game/contracts';
import { BEAMS } from './config';
import { molten, trenchSmoke } from './kifx';

/**
 * H02 surprise · GLASSING: wherever a piercing (c ≥ 0.7) Nova Beam's end point drags across the ground it leaves a
 * molten trench: a dark gouge ribbon (fx skid buffer) under flat glowing blobs that cool white → orange → red → black
 * glass over ~20 s (fx glow pool, RAMP.MOLTEN), heat wisps, and small fires every 30 m (none on low quality).
 * LOCAL coordinates; `shift` on originShift.
 */
export class Trench {
  private readonly last = new THREE.Vector3();
  private has = false;
  private fireAcc = 0;
  private fires = 0;
  private smokeAcc = 0;
  /** Trench metres laid this session (status). */
  metres = 0;

  constructor(private ctx: GameContext) {}

  /** A new beam: a new trench. */
  reset(): void {
    this.has = false;
    this.fires = 0;
    this.fireAcc = 0;
    this.smokeAcc = 0;
  }

  /** The end left the ground (open sky, a wall): the next ground contact starts a new strip. */
  lift(): void {
    this.has = false;
  }

  shift(dx: number, dz: number): void {
    this.last.x -= dx;
    this.last.z -= dz;
  }

  /** Per fixed step while the end point drags across ground; w = trench width (m). */
  feed(k: FxKit | null, at: THREE.Vector3, w: number): void {
    if (!this.has) {
      this.last.copy(at);
      this.has = true;
      return;
    }
    const d = at.distanceTo(this.last);
    if (d < 1.5) return;
    if (d > 60) {
      // jumped (across a gap / a wall): a new strip from here
      this.last.copy(at);
      return;
    }
    const ctx = this.ctx;
    const T = BEAMS.trench;
    const low = ctx.quality.level === 'low';
    try {
      ctx.fx.gouge?.(this.last, at, w);
    } catch {
      /* fx not ready */
    }
    if (k) {
      molten(k, this.last, at, w * 0.85, low ? T.life * 0.6 : T.life, low ? 2 : 5);
      this.smokeAcc += d;
      if (this.smokeAcc > 9) {
        this.smokeAcc = 0;
        trenchSmoke(k, at, w);
      }
    }
    this.fireAcc += d;
    if (this.fireAcc >= T.fireEvery) {
      this.fireAcc = 0;
      if (!low && this.fires < T.maxFires) {
        this.fires++;
        try {
          ctx.fx.fuelFire?.({ position: at, size: 1.1 + w * 0.12, duration: 12 + Math.random() * 6, onWater: false });
        } catch {
          /* fx */
        }
      }
    }
    this.metres += d;
    this.last.copy(at);
  }
}
