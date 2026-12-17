import * as THREE from 'three';
import type { GameContext } from '../../../game/contracts';
import { SHIPS_CFG } from '../config';

const CAP = 32;
const _p = new THREE.Vector3();

/**
 * SH03 · burning oil on the sea: a holed tanker tank leaks a floating `fx.fuelFire` slick (8–20 m, burns 90–180 s,
 * drifts with the wind: fx's pooled emitters, no draw of ours) every 4–6 s at the hole, along the ship's drift. At most
 * `oilMax` (phones `oilMaxPhone`) alive at once: the expiry times are kept here (game clock).
 */
export class OilSpill {
  private readonly exp = new Float64Array(CAP);
  private clock = 0;
  /** slicks lit since the start (agent state / acceptance) */
  total = 0;

  constructor(private ctx: GameContext) {}

  update(dt: number): void {
    this.clock += dt;
  }

  alive(): number {
    let n = 0;
    for (let i = 0; i < CAP; i++) if (this.exp[i] > this.clock) n++;
    return n;
  }

  private cap(): number {
    const C = SHIPS_CFG;
    const q = this.ctx.quality;
    const n = q.isMobile ? C.oilMaxPhone : C.oilMax;
    return Math.max(1, Math.min(CAP, Math.round(n * Math.max(0.4, Math.min(1, q.current.particleScale ?? 1)))));
  }

  /** A slick at a LOCAL point (y is snapped to the water by fx); false = at the cap / no fx. */
  leak(at: THREE.Vector3, vel: THREE.Vector3, size: number): boolean {
    const fx = this.ctx.fx;
    if (!fx.fuelFire) return false;
    let slot = -1;
    let n = 0;
    for (let i = 0; i < CAP; i++) {
      if (this.exp[i] > this.clock) n++;
      else if (slot < 0) slot = i;
    }
    if (slot < 0 || n >= this.cap()) return false;
    const dur = 90 + Math.random() * 90;
    _p.copy(at);
    try {
      fx.fuelFire({ position: _p, velocity: vel, size: Math.max(6, Math.min(24, size)), duration: dur, onWater: true });
    } catch {
      return false;
    }
    this.exp[slot] = this.clock + dur;
    this.total++;
    this.ctx.events.emit('shipSlick', { position: _p, size });
    return true;
  }

  /** R / clear: fx.clearAll() puts the fires out; forget them. */
  clear(): void {
    this.exp.fill(0);
  }
}
