import { newWaterInfo, waterInfoAbs } from '../../terrain/gen/water';
import { SHIP_SPECS } from './config';
import type { ShipRec } from './Ships';

/**
 * SH02 · the autopilot: it drives a Helm exactly like the player's hands would (course + speed holds, OVERDRIVE), so
 * every ship — yours under `ship ram` / `beach`, AI traffic later — goes through the same ShipDynamics. Pure pursuit on
 * a point (ABSOLUTE) or a moving ship (aims where she will be), OVERDRIVE all the way in; a beaching run keeps the
 * engines at OVERDRIVE until the hull grinds to a stop in the sand, a ram until the hit (or 20 s past the target).
 */

const WI = newWaterInfo();

export interface AutoTarget {
  kind: 'ram' | 'beach' | 'course';
  /** ABSOLUTE aim point (ram a point / beach) */
  ax: number;
  az: number;
  /** ram a ship: its record (moves) */
  ship: ShipRec | null;
  t: number;
  /** seconds since the hull first touched ground (beach) / the closest pass (ram) */
  after: number;
  done: boolean;
  note: string;
}

export class ShipAutopilot {
  target: AutoTarget | null = null;

  /** Ram / beach: OVERDRIVE toward an ABSOLUTE point or a ship. */
  set(kind: AutoTarget['kind'], ax: number, az: number, ship: ShipRec | null = null): void {
    this.target = { kind, ax, az, ship, t: 0, after: 0, done: false, note: '' };
  }

  cancel(): void {
    this.target = null;
  }

  /**
   * Per frame: steer `r` (its Helm's course hold + OVERDRIVE). Returns a report once when the run ends ('' otherwise).
   * `taken` = the player grabbed the controls (the helm dropped the course hold): the autopilot lets go.
   */
  step(r: ShipRec, dt: number): string {
    const T = this.target;
    const wheel = r.wheel;
    const dyn = r.dyn;
    const f = r.rail?.float;
    if (!T || !wheel || !dyn || !f) return '';
    T.t += dt;
    if (T.t > 0.5 && wheel.courseYaw === null) {
      // the player took the wheel
      this.target = null;
      wheel.overdriveHold = false;
      return 'autopilot off: your helm';
    }
    let tx = T.ax;
    let tz = T.az;
    if (T.ship) {
      const s = T.ship;
      if (s.dead) {
        this.target = null;
        wheel.overdriveHold = false;
        return 'target gone';
      }
      // lead: where she will be when we get there
      const dx = s.ax - r.ax;
      const dz = s.az - r.az;
      const d = Math.sqrt(dx * dx + dz * dz);
      const tt = Math.min(120, d / Math.max(2, Math.abs(dyn.vl) + 0.5));
      tx = s.ax + Math.sin(s.yaw) * s.v * tt * 0.8;
      tz = s.az + Math.cos(s.yaw) * s.v * tt * 0.8;
    }
    const dx = tx - r.ax;
    const dz = tz - r.az;
    wheel.courseYaw = Math.atan2(dx, dz);
    wheel.speedHold = null;
    wheel.overdriveHold = true;
    if (T.kind === 'beach') {
      if (f.grounded > 0.05) T.after += dt;
      // ground in, then let the engines push a few seconds more
      if ((T.after > 1 && Math.abs(dyn.vl) < 0.8) || T.after > 25 || T.t > 900) return this.finish(wheel, `beached after ${Math.round(T.t)} s`);
    } else if (T.kind === 'ram') {
      const spec = SHIP_SPECS[r.type];
      const fx = Math.sin(r.yaw);
      const fz = Math.cos(r.yaw);
      const ahead = dx * fx + dz * fz;
      if (ahead < -spec.L * 0.5) T.after += dt;
      if (T.after > 20 || T.t > 900) return this.finish(wheel, 'ram run over');
    }
    return '';
  }

  private finish(wheel: NonNullable<ShipRec['wheel']>, note: string): string {
    this.target = null;
    wheel.overdriveHold = false;
    wheel.courseYaw = null;
    return note;
  }
}

/** The nearest dry land from an ABSOLUTE point (rings every 100 m, ≤ 8 km): a point `inland` m past the shoreline. */
export function coastPoint(ax: number, az: number, inland: number): { ax: number; az: number } | null {
  for (let rr = 100; rr <= 8000; rr += 100) {
    const n = Math.max(12, Math.min(72, Math.ceil((2 * Math.PI * rr) / 160)));
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2;
      const I = waterInfoAbs(ax + Math.sin(a) * rr, az + Math.cos(a) * rr, WI);
      if (I.kind !== 'none') continue;
      return { ax: ax + Math.sin(a) * (rr + inland), az: az + Math.cos(a) * (rr + inland) };
    }
  }
  return null;
}
