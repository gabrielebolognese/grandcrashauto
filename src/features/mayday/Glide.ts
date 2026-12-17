import type { GameContext } from '../../game/contracts';
import type { AutopilotCmd } from '../../plane/types';
import { len2 } from '../../core/math';
import { MCFG } from './config';
import type { Site } from './types';

const DEG = Math.PI / 180;
const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v);
const wrapDeg = (a: number) => ((((a + 180) % 360) + 360) % 360) - 180;

export type GlidePhase = 'toFix' | 'orbit' | 'final' | 'flare';

/**
 * T7-N05 · the Mayday glide autopilot (P02 AutopilotCmd: bank / gamma / speed). It flies to a final approach fix
 * `finalM` before the touchdown point, spirals down (bank 30°, spoilers) while it is too high for the fix, then tracks
 * the centreline aiming at the touchdown point (≈ 5° path, spoilers when high), flares below `flareAgl`. At `handAgl`
 * it calls "YOUR AIRCRAFT" (onHand) and keeps flying until the pilot moves the stick. Pure function of the live pose:
 * no allocation. `site` is ABSOLUTE (copied by the caller); positions handed in are LOCAL.
 */
export class GlideAp {
  site: Site | null = null;
  phase: GlidePhase = 'toFix';
  handed = false;
  /** Spoilers out this step (0..1): the caller writes them into PlaneFailures.drag. */
  spoiler = 0;
  /** The plane's stall speed (m/s) for the approach speed (engines that still work fly 1.35 Vs). */
  vStall = 60;
  onHand: (() => void) | null = null;
  private orbitDir = 1;

  constructor(private ctx: GameContext) {}

  reset(site: Site, vStall: number): void {
    this.site = site;
    this.phase = 'toFix';
    this.handed = false;
    this.spoiler = 0;
    this.vStall = vStall;
  }

  /** One fixed step. heading = compass deg (0 = north = −Z). Returns false = hands off. */
  step(pos: { x: number; y: number; z: number }, vel: { x: number; y: number; z: number }, heading: number, pilot: number, out: AutopilotCmd): boolean {
    const s = this.site;
    if (!s) return false;
    if (this.handed && pilot > 0.15) return false; // the pilot took it
    const off = this.ctx.origin.offset;
    const ax = pos.x + off.x, az = pos.z + off.z;
    const rx = ax - s.ax, rz = az - s.az;
    const along = rx * s.ux + rz * s.uz; // < 0 before the touchdown point
    const cross = rx * s.uz - rz * s.ux; // + = left of the centreline... sign only matters consistently
    const h = pos.y - s.y;
    const F = MCFG.finalM;
    const path = MCFG.pathDeg * DEG;
    const hdgLand = (Math.atan2(s.ux, -s.uz) * 180) / Math.PI;
    let brg: number;
    let gamma: number;
    let bankLim = 30;
    this.spoiler = 0;
    if (h < MCFG.handAgl && !this.handed) {
      this.handed = true;
      this.onHand?.();
    }
    if (this.phase === 'toFix' || this.phase === 'orbit') {
      const fx = s.ax - s.ux * F, fz = s.az - s.uz * F;
      const dF = Math.max(1, len2(fx - ax, fz - az));
      const hF = F * Math.tan(path);
      const need = Math.atan2(h - hF, dF); // descent angle to arrive at the fix on the path
      const onFinalCone = along < -F * 0.35 && along > -F * 1.6 && Math.abs(cross) < Math.max(300, -along * 0.35);
      if (this.phase === 'toFix' && need > 11 * DEG && h - hF > 250) {
        this.phase = 'orbit';
        this.orbitDir = cross >= 0 ? 1 : -1;
      } else if (this.phase === 'orbit' && need < 7 * DEG) this.phase = 'toFix';
      if ((dF < 700 || onFinalCone) && this.phase === 'toFix') this.phase = 'final';
      if (this.phase === 'orbit') {
        out.bank = 32 * DEG * this.orbitDir;
        out.gamma = -6 * DEG;
        this.spoiler = 1;
        out.speed = this.vStall * 1.5;
        out.brake = 0;
        return true;
      }
      brg = (Math.atan2(fx - ax, -(fz - az)) * 180) / Math.PI;
      gamma = -clamp(need, 3 * DEG, 10 * DEG);
      if (need > 5 * DEG) this.spoiler = clamp((need - 5 * DEG) / (4 * DEG), 0, 1);
    } else {
      // final: centreline tracking, aim at the touchdown point
      const corr = clamp(cross * 0.12, -40, 40);
      brg = hdgLand + corr; // cross > 0 = left of the line: steer right
      const dist = Math.max(60, -along);
      const want = Math.atan2(Math.max(0, h), dist);
      gamma = -clamp(want, 1.5 * DEG, 11 * DEG);
      if (want > path + 2 * DEG) this.spoiler = clamp((want - path) / (5 * DEG), 0, 1);
      bankLim = h < 60 ? 8 : 25;
      if (h < MCFG.flareAgl && along > -1500) {
        this.phase = 'flare';
        gamma = -Math.max(0.7 * DEG, 3.5 * DEG * (h / MCFG.flareAgl));
        bankLim = 4;
        this.spoiler = 0;
      }
    }
    const err = wrapDeg(brg - heading);
    out.bank = clamp(err * 1.4, -bankLim, bankLim) * DEG;
    out.gamma = gamma;
    out.speed = this.vStall * (this.phase === 'final' || this.phase === 'flare' ? 1.32 : 1.5);
    out.brake = 0;
    void vel;
    return true;
  }
}
