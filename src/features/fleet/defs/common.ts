import { CONFIG } from '../../../config';
import type { AxleDef, BodyRecipe, VehicleDef } from '../types';

/**
 * V02 · helpers for the vehicle defs (cars.ts, service.ts, big.ts). All makes and models are original and fictional.
 * Numbers: metres, kg, km/h. engine.torquePerT = Nm per tonne; drag is solved from the top speed (autoDrag) so every
 * def really reaches its table speed with the shared drivetrain (5 gears, final drive solved from topKmh).
 */

/** One axle: z (m, +front), half track, wheel radius / width, steered?, drive share, dual rear tyres, steer share override. */
export const ax = (z: number, halfTrack: number, radius: number, width: number, front: boolean, drive: number, dual = false, steer?: number): AxleDef => ({
  z, halfTrack, radius, width, steer: steer ?? (front ? 1 : 0), drive, handbrake: !front, dual,
});

/** Pastel coastal palette (CLAUDE.md) + a few deep tones for variety. */
export const PASTEL = {
  coral: '#ff7a6b', peach: '#ffb38a', sand: '#f3dcb2', mint: '#9ee0c8', aqua: '#5cc8d6', lilac: '#b8a6e8',
  butter: '#ffe39a', cream: '#fff4e0', sky: '#8fd0ec', sea: '#2aa3c4', deep: '#146c94', palm: '#4f9a5a',
  white: '#f4f4f0', navy: '#2e3a55', black: '#1d1f24', red: '#c43d3d', silver: '#d7d0c4', orange: '#ff9a2a',
} as const;

/**
 * Air drag per tonne so the top speed lands on topKmh: at vTop (≈ 94 % of redline in 5th, torque curve ≈ 0.857)
 * the drive force per tonne is torquePerT × 0.857 × efficiency × ω_redline / (1.06 vTop); 10 % margin, minus rolling.
 */
export function autoDrag(torquePerT: number, redline: number, topKmh: number): number {
  const vTop = Math.max(5, topKmh / 3.6);
  const eff = CONFIG.vehicle.engine.efficiency;
  const rolling = CONFIG.vehicle.aero.rolling * 1000 * Math.abs(CONFIG.physics.gravity);
  const fTop = (torquePerT * 0.857 * eff * ((redline * 2 * Math.PI) / 60)) / (1.06 * vTop);
  return Math.max(0.05, (fTop / 1.1 - rolling) / (vTop * vTop));
}

type Body = Omit<BodyRecipe, 'palette'> & { palette: string[] };
type Engine = { torquePerT: number; redline: number; topKmh: number; brake?: number; turbo?: number };
type Handling = VehicleDef['handling'];

export interface DefSpec {
  id: string; name: string; brand: string; cls: VehicleDef['cls']; icon: string; mass: number; hp: number;
  axles: AxleDef[]; body: Body; engine: Engine; handling: Handling; seats: number; sound: VehicleDef['sound'];
  explodes?: VehicleDef['explodes']; special?: string;
}

/** A full VehicleDef from a compact spec (drag solved, final drive solved later by the drivetrain). */
export function def(d: DefSpec): VehicleDef {
  const e = d.engine;
  return {
    id: d.id, name: d.name, brand: d.brand, cls: d.cls, icon: d.icon, mass: d.mass, hp: d.hp,
    axles: d.axles, body: d.body,
    engine: { torquePerT: e.torquePerT, redline: e.redline, finalDrive: 4, topKmh: e.topKmh, drag: autoDrag(e.torquePerT, e.redline, e.topKmh), brake: e.brake ?? 1, turbo: e.turbo },
    handling: d.handling, seats: d.seats, sound: d.sound, explodes: d.explodes, special: d.special,
  };
}

/** Handling presets (multipliers of CONFIG.vehicle.suspension / tyre grip), tweaked per def with spreads. */
export const H = {
  car: { gripF: 1.04, gripR: 1.1, sideF: 1, sideR: 1, comH: 0.42, steerMax: 0.58, stiffness: 0.95, damping: 1 },
  sport: { gripF: 1.16, gripR: 1.24, sideF: 1.12, sideR: 1.1, comH: 0.36, steerMax: 0.6, stiffness: 1.15, damping: 1.08 },
  tall: { gripF: 0.98, gripR: 1.04, sideF: 0.95, sideR: 0.97, comH: 0.56, steerMax: 0.55, stiffness: 0.82, damping: 1.05 },
  van: { gripF: 0.98, gripR: 1.0, sideF: 0.95, sideR: 0.95, comH: 0.7, steerMax: 0.55, stiffness: 0.8, damping: 1.1 },
  heavy: { gripF: 0.95, gripR: 0.98, sideF: 0.9, sideR: 0.92, comH: 0.95, steerMax: 0.58, stiffness: 0.7, damping: 1.2 },
} as const;
