import { SHIPS_CFG } from './config';
import { DMAX, type ShipDynamics } from './ShipDynamics';

/**
 * SH02 · the helm: telegraph / throttle / rudder / crash stop / OVERDRIVE from one frame of ShipInputs (the player's
 * keys / pad / stick or the autopilot: same path) → the ShipDynamics commands. Big ships ring a 9-position telegraph
 * (W / S tap = one step, held = a step every 0.35 s; Space = crash stop to FULL ASTERN, STOP is rung once she stops);
 * small boats (speedboat, jet ski) are a throttle (W gas, S brake / reverse). Agent holds (rudder angle, course, speed)
 * drive the same commands until the player touches the controls.
 */

export const TELEGRAPH = [-1, -2 / 3, -1 / 3, 0, 1 / 3, 2 / 3, 1, 1.1] as const;
export const TELEGRAPH_NAMES = ['FULL ASTERN', 'HALF ASTERN', 'SLOW ASTERN', 'STOP', 'SLOW AHEAD', 'HALF AHEAD', 'FULL AHEAD', 'FLANK'] as const;
export const TEL_ASTERN = 0;
export const TEL_STOP = 3;
export const TEL_FULL = 6;
export const TEL_FLANK = 7;

const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v);
const wrap = (a: number) => {
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
};

/** One frame of helm input (player or autopilot). */
export interface ShipInputs {
  /** −1 … 1: W / S, stick, triggers (small boats: gas / brake; big ships: telegraph steps) */
  throttle: number;
  /** −1 … 1, + = starboard (D) */
  rudder: number;
  /** crash stop (Space) */
  crash: boolean;
  /** OVERDRIVE / turbo held (Shift, pad BOOST, phone BOOST) */
  overdrive: boolean;
}

export class Helm {
  /** telegraph index into TELEGRAPH (big ships; small boats: the nearest position, for the HUD) */
  tel = TEL_STOP;
  /** a crash stop is running (big ships: STOP is rung once she stops; small boats: full reverse until stopped) */
  crashing = false;
  /** agent holds: rudder angle (deg, + starboard), course (yaw rad), speed (m/s); null = off */
  rudderHold: number | null = null;
  courseYaw: number | null = null;
  speedHold: number | null = null;
  overdriveHold = false;
  /** small boats: the throttle being applied (−1 … 1), for the HUD */
  throttle = 0;
  /** telegraph rung (player hears the bell, the deck shudders) */
  onTelegraph: ((tel: number, crash: boolean) => void) | null = null;
  private dir = 0;
  private repT = 0;
  private crashWas = false;

  constructor(readonly small: boolean) {}

  /** Ring a telegraph position (0 … 7). */
  ring(tel: number, crash = false): void {
    const t = clamp(Math.round(tel), TEL_ASTERN, TEL_FLANK);
    if (t === this.tel) return;
    this.tel = t;
    this.onTelegraph?.(t, crash);
  }

  /** Crash stop now (Space / `telegraph crash`). */
  crash(): void {
    this.speedHold = null;
    this.crashing = true;
    if (!this.small) this.ring(TEL_ASTERN, true);
    else this.onTelegraph?.(TEL_ASTERN, true);
  }

  /** Player let go of the ship: holds off. */
  clearHolds(): void {
    this.rudderHold = null;
    this.courseYaw = null;
    this.speedHold = null;
    this.overdriveHold = false;
  }

  step(dyn: ShipDynamics, inp: ShipInputs, yaw: number, dt: number): void {
    // the player's hands on the controls release the agent holds
    if (Math.abs(inp.rudder) > 0.2) {
      this.rudderHold = null;
      this.courseYaw = null;
    }
    if (Math.abs(inp.throttle) > 0.5) this.speedHold = null;
    const vl = dyn.vl;
    const vTop = dyn.vTop;
    if (inp.crash && !this.crashWas) this.crash();
    this.crashWas = inp.crash;
    const od = inp.overdrive || this.overdriveHold;
    // ── engine order ──
    let nCmd: number;
    if (this.crashing) {
      nCmd = -1;
      if (vl < 0.3) {
        this.crashing = false;
        if (!this.small) this.ring(TEL_STOP);
        nCmd = 0;
      }
    } else if (this.speedHold !== null) {
      const v = this.speedHold;
      nCmd = clamp(v / vTop + (0.8 * (v - vl)) / vTop, -1, 1.1);
      this.tel = nearestTel(nCmd);
    } else if (this.small) {
      nCmd = clamp(inp.throttle, -1, 1);
      this.throttle = nCmd;
      this.tel = nearestTel(nCmd);
    } else {
      const want = inp.throttle > 0.5 ? 1 : inp.throttle < -0.5 ? -1 : 0;
      if (want !== this.dir) {
        this.dir = want;
        if (want !== 0) {
          this.ring(this.tel + want);
          this.repT = SHIPS_CFG.telegraphRepeat;
        }
      } else if (want !== 0) {
        this.repT -= dt;
        if (this.repT <= 0) {
          this.repT = SHIPS_CFG.telegraphRepeat;
          this.ring(this.tel + want);
        }
      }
      nCmd = TELEGRAPH[this.tel];
    }
    if (od && !this.crashing) nCmd = Math.max(nCmd, 1);
    dyn.nCmd = nCmd;
    dyn.overdrive = od && !this.crashing;
    // ── rudder ──
    let rud = clamp(inp.rudder, -1, 1);
    if (this.rudderHold !== null) rud = clamp(this.rudderHold / (DMAX * 57.29578), -1, 1);
    else if (this.courseYaw !== null) {
      // heading hold: aim where the bow will point one yaw lag from now
      const tau = Math.min(60, (SHIPS_CFG.yawT * dyn.L) / Math.max(1, Math.abs(vl)));
      const e = wrap(this.courseYaw - yaw - dyn.r * tau * 0.8);
      rud = clamp(-e / 0.3, -1, 1) * (vl < -0.3 ? -1 : 1);
    }
    dyn.rudderCmd = rud;
    dyn.thrusterCmd = rud;
  }
}

/** Nearest telegraph position to a shaft order (HUD for throttle boats / speed holds). */
export function nearestTel(n: number): number {
  let best = TEL_STOP;
  let bd = Infinity;
  for (let i = 0; i < TELEGRAPH.length; i++) {
    const d = Math.abs(TELEGRAPH[i] - n);
    if (d < bd) {
      bd = d;
      best = i;
    }
  }
  return best;
}
