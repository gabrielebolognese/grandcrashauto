import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { TRUCKS } from './config';
import { len2 } from '../../core/math';

/**
 * V03 · The fire river: a ruptured tanker's fuel runs downhill along the ground and burns. Burning patches are laid
 * every 8 m on a greedy downhill walk (3 headings ±30° per step, `world.groundHeightAt`), one every 0.3 s so the
 * river visibly advances; each burns 40 s (fx.fuelFire visuals + D05 `ctx.fire.ignite` when it exists) and hits
 * whatever stands in it with D01 'fire' (6 dp/s, r 6: parked cars cook off, chains run by themselves).
 * Patch positions are LOCAL and shifted on originShift.
 */

interface Patch {
  p: THREE.Vector3;
  /** s until it lights (the river advancing), then s left burning. */
  delay: number;
  life: number;
  tick: number;
  size: number;
}

/** D05's fire API (duck-typed until it lands). TODO(D05): replace with the typed ctx.fire. */
interface FireLike {
  ignite?(pos: THREE.Vector3, radius: number, intensity?: number): void;
}

const MAX = 48;
const _d = new THREE.Vector3();

export class FireRiver {
  private patches: Patch[] = [];
  /** Rivers started (stats). */
  count = 0;

  constructor(private ctx: GameContext) {}

  get burning(): number {
    let n = 0;
    for (const p of this.patches) if (p.delay <= 0) n++;
    return n;
  }

  private ground(x: number, z: number, fallback: number): number {
    try {
      const g = this.ctx.world.groundHeightAt(x, z);
      return Number.isFinite(g) ? g : fallback;
    } catch {
      return fallback;
    }
  }

  /**
   * Pour from `at` (LOCAL): the first heading is downhill (else along `dir`, the way the tanker moved). Returns the
   * number of patches laid.
   */
  start(at: THREE.Vector3, dir: THREE.Vector3): number {
    const n = Math.max(1, Math.round(TRUCKS.riverPatches));
    const step = Math.max(2, TRUCKS.riverSpacing);
    while (this.patches.length + n > MAX) this.patches.shift();
    let x = at.x, z = at.z;
    let y = this.ground(x, z, at.y);
    // initial heading: the lowest of 8 directions if the ground falls away, else the given direction
    let hx = dir.x, hz = dir.z;
    const hl = len2(hx, hz);
    if (hl > 1e-3) (hx /= hl), (hz /= hl);
    else (hx = 0), (hz = 1);
    let best = 0.12;
    for (let k = 0; k < 8; k++) {
      const a = (k / 8) * Math.PI * 2;
      const cx = Math.sin(a), cz = Math.cos(a);
      const drop = y - this.ground(x + cx * step, z + cz * step, y);
      if (drop > best) {
        best = drop;
        hx = cx;
        hz = cz;
      }
    }
    for (let i = 0; i < n; i++) {
      // greedy downhill: of the three headings ahead (−30°, 0, +30°) take the lowest ground
      let bx = hx, bz = hz, by = Infinity;
      for (const da of [0, -0.52, 0.52]) {
        const c = Math.cos(da), s = Math.sin(da);
        const cx = hx * c - hz * s, cz = hx * s + hz * c;
        const gy = this.ground(x + cx * step, z + cz * step, y);
        if (gy < by - 0.05 || (da === 0 && gy <= by)) {
          by = gy;
          bx = cx;
          bz = cz;
        }
      }
      if (by > y + 1.5) break; // a wall / a climb: the fuel pools here
      x += bx * step;
      z += bz * step;
      y = by;
      hx = bx;
      hz = bz;
      this.patches.push({ p: new THREE.Vector3(x, y + 0.05, z), delay: TRUCKS.riverStagger * (i + 1), life: TRUCKS.riverTime, tick: 0, size: 5.5 - i * 0.35 });
    }
    // the pool where it ruptured burns too
    this.patches.push({ p: new THREE.Vector3(at.x, this.ground(at.x, at.z, at.y) + 0.05, at.z), delay: 0, life: TRUCKS.riverTime, tick: 0, size: 7 });
    this.count++;
    return n;
  }

  update(dt: number): void {
    const ps = this.patches;
    if (!ps.length) return;
    const dmg = this.ctx.damage;
    for (let i = ps.length - 1; i >= 0; i--) {
      const q = ps[i];
      if (q.delay > 0) {
        q.delay -= dt;
        if (q.delay <= 0) this.light(q);
        continue;
      }
      q.life -= dt;
      if (q.life <= 0) {
        ps.splice(i, 1);
        continue;
      }
      // D01 fire every 0.5 s (6 dp/s): what stands in it cooks off and chains
      q.tick -= dt;
      if (q.tick <= 0 && dmg) {
        q.tick = 0.5;
        dmg.apply({ position: q.p, radius: TRUCKS.riverReach, impulse: 0, damage: TRUCKS.riverDps * 0.5, kind: 'fire', source: 'trucks.fire', falloff: 'smooth', push: false, noDedupe: true });
      }
    }
  }

  private light(q: Patch): void {
    const fx = this.ctx.fx;
    try {
      fx.fuelFire?.({ position: q.p.clone(), velocity: _d.set(0, 0, 0), size: Math.max(2.5, q.size), duration: q.life, onWater: false });
      fx.smoke(q.p, 1);
    } catch {
      /* fx not ready */
    }
    const fire = (this.ctx as unknown as { fire?: FireLike }).fire; // TODO(D05): typed ctx.fire
    try {
      fire?.ignite?.(q.p, q.size * 0.8, 1);
    } catch {
      /* D05 not ready */
    }
  }

  shift(dx: number, dz: number): void {
    for (const q of this.patches) {
      q.p.x -= dx;
      q.p.z -= dz;
    }
  }

  clear(): void {
    this.patches.length = 0;
  }
}
