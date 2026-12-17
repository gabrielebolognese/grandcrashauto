import * as THREE from 'three';
import { G } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { blastFx, damageCore, explosionScale } from '../weapons/compat';
import { HCFG } from './config';
import type { HiveRender } from './Render';
import type { HiveSound } from './Sound';

/**
 * T7-N03 · drone impacts, coalesced. Every detonation of a fixed step lands here; flush() merges hits within
 * HCFG.mergeDist into one D01 apply whose radius grows by ∛n (cap HCFG.appliesPerStep applies per step), the first
 * HCFG.blastsPerStep of them as F01 blasts (fireball + boom + the legacy reactions), the rest as pooled flashes.
 * One pooled fx light rides the centroid of each step's hits (≤ 8 / s). Allocation-free except F01's handle.
 */

const CAP = 256;

export class Hits {
  // x y z n per queued hit
  private q = new Float32Array(CAP * 4);
  private col = new Float64Array(CAP);
  private team = new Uint8Array(CAP);
  private qn = 0;
  private lightT = 0;
  /** Applies flushed so far (agent state). */
  applies = 0;
  total = 0;
  private readonly p = new THREE.Vector3();
  private readonly v0 = new THREE.Vector3();

  constructor(private ctx: GameContext, private render: HiveRender, private sound: HiveSound) {}

  add(x: number, y: number, z: number, collider: number, team: number): void {
    this.total++;
    // merge into a queued hit close by (same team)
    const q = this.q;
    const m2 = HCFG.mergeDist * HCFG.mergeDist;
    for (let k = 0; k < this.qn; k++) {
      const o = k * 4;
      const dx = q[o] - x, dy = q[o + 1] - y, dz = q[o + 2] - z;
      if (this.team[k] === team && dx * dx + dy * dy + dz * dz < m2) {
        const n = q[o + 3];
        q[o] = (q[o] * n + x) / (n + 1);
        q[o + 1] = (q[o + 1] * n + y) / (n + 1);
        q[o + 2] = (q[o + 2] * n + z) / (n + 1);
        q[o + 3] = n + 1;
        if (this.col[k] < 0 && collider >= 0) this.col[k] = collider;
        return;
      }
    }
    if (this.qn >= CAP) return;
    const o = this.qn * 4;
    q[o] = x;
    q[o + 1] = y;
    q[o + 2] = z;
    q[o + 3] = 1;
    this.col[this.qn] = collider;
    this.team[this.qn] = team;
    this.qn++;
  }

  flush(dt: number): void {
    this.lightT -= dt;
    const n = this.qn;
    if (!n) return;
    this.qn = 0;
    const { ctx } = this;
    const core = damageCore(ctx);
    const blast = blastFx(ctx);
    const k = explosionScale(ctx);
    const cam = ctx.engine.camera.position;
    const maxA = HCFG.appliesPerStep;
    let blasts = 0;
    let cx = 0, cy = 0, cz = 0, cw = 0;
    const q = this.q;
    for (let i = 0; i < n && i < maxA; i++) {
      const o = i * 4;
      const cnt = q[o + 3];
      const p = this.p.set(q[o], q[o + 1], q[o + 2]);
      const grow = Math.cbrt(cnt);
      const radius = Math.min(9, HCFG.radius * grow) * Math.cbrt(k);
      const dv = HCFG.dv * Math.min(3, Math.sqrt(cnt)) * k;
      const dp = HCFG.dp * cnt;
      const col = this.col[i];
      cx += p.x * cnt;
      cy += p.y * cnt;
      cz += p.z * cnt;
      cw += cnt;
      const dx = p.x - cam.x, dy = p.y - cam.y, dz = p.z - cam.z;
      const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (blast && blasts < HCFG.blastsPerStep && (cnt >= 2 || i === 0)) {
        blasts++;
        blast({
          position: p, velocity: this.v0, radius, tier: 'small', fireball: Math.min(4.5, 1.1 * grow),
          impulse: dv, dp, collider: col >= 0 ? col : undefined, damage: true, source: 'hivemind',
          chunks: cnt >= 4, fires: false, shock: false, camera: dist < 80,
        });
      } else if (core) {
        core.apply({ position: p, radius, impulse: dv, kind: 'explosion', source: 'hivemind', damage: dp, collider: col >= 0 ? col : undefined, legacyEvent: false });
      } else {
        ctx.physics.applyRadialImpulse(p, radius, dv * 60, G.PROP | G.PARKED | G.DEBRIS | G.NPC, 0.5);
      }
      this.render.flash(p.x, p.y, p.z, 2.6 * grow);
      this.sound.tick(dist, cnt >= 6);
      this.applies++;
    }
    // the one pooled light on the centroid of this step's hits
    if (cw > 0 && this.lightT <= 0) {
      this.lightT = 0.12;
      ctx.fx.flash?.(cx / cw, cy / cw + 1, cz / cw, 4 + Math.min(14, cw * 0.8), 9, 30 + Math.min(60, cw * 2));
    }
  }

  clear(): void {
    this.qn = 0;
  }

  shift(dx: number, dz: number): void {
    for (let k = 0; k < this.qn; k++) {
      this.q[k * 4] -= dx;
      this.q[k * 4 + 2] -= dz;
    }
  }
}
