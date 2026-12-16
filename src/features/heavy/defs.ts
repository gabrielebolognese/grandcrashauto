import type { VehicleDef } from '../fleet/types';
import { PART } from '../fleet/types';
import { ax, def } from '../fleet/defs/common';
import { buildTank, TANK } from './geo';
import type { HeavyKind, MachineKind } from './types';

/**
 * V04 · Heavy machine defs (V01 `VehicleDef`s, class 'machine', registered into ctx.fleet by HeavySystem): custom
 * geometry (geo.ts), chassis boxes, road wheels as axles (the fleet draws and suspends them). A parked / spawned
 * machine is a plain fleet vehicle; the one you drive is the same fleet vehicle, pinned, driven by TrackedRig, with
 * its moving parts (turret, gun, blade, arm, plough) drawn as show-only slots of its own def.
 */

const H = { gripF: 1.3, gripR: 1.3, sideF: 1.2, sideR: 1.2, steerMax: 0.3, rollAssist: 1 };

export const TANK_DEF: VehicleDef = {
  ...def({
    id: 'tank', name: 'Ferro Bastion', brand: 'Ferro', cls: 'machine', icon: '🛡️', mass: 60000, hp: 2500,
    axles: TANK.wheelZ.map((z) => ax(z, TANK.trackX, TANK.wheelR, TANK.wheelW, false, 1 / 6)),
    body: {
      length: TANK.L, width: TANK.W, height: TANK.height, ground: 0.45, noseH: 1.2, tailH: 1.6, hoodLen: 1.6, hoodH: 1.74, wsRake: 0.1,
      roofLen: 4, rearRake: 0.1, deckLen: 1.5, cabinInset: 0.1, round: 0.05, wedge: 0.2, doors: 0, lamps: 'square', trim: 'black',
      palette: ['#6b7350', '#c8b48a', '#7d8590', '#4f6b45', '#9ee0c8', '#e4dfd2'],
    },
    engine: { torquePerT: 30, redline: 2600, topKmh: 70, brake: 1 },
    handling: { ...H, comH: 0.95, stiffness: 1.1, damping: 1.4, rest: 0.42, travel: 0.26 },
    seats: 4, sound: 'diesel', explodes: { radius: 16, impulse: 18 },
  }),
  build: buildTank,
  colliders: [
    { x: 0, y: 1.11, z: 0.04, hx: 1.79, hy: 0.62, hz: 3.86 }, // hull over the tracks
    { x: 0, y: 2.2, z: TANK.ring.z - 0.15, hx: 1.3, hy: 0.44, hz: 2.1 }, // turret
  ],
  exhausts: [{ x: 0.6, y: 1.5, z: -3.85 }, { x: -0.6, y: 1.5, z: -3.85 }],
};

export const MACHINE_DEFS: VehicleDef[] = [TANK_DEF];

/** Def id per heavy kind. */
export const DEF_ID: Record<HeavyKind, string> = {
  tank: 'tank', dozer: 'dozer', excavator: 'excavator', tractor: 'tractor', miner: 'miner', behemoth: 'behemoth',
};

/** Part bits of the moving parts (hidden on the hull slot, drawn as show-only slots). */
export const MOVING: Record<MachineKind, number[]> = {
  tank: [PART.roof, PART.box],
  dozer: [PART.bumperF],
  excavator: [PART.roof, PART.box, PART.trunk, PART.hood],
  tractor: [PART.bumperR],
};

export const NAMES: Record<HeavyKind, [string, string]> = {
  tank: ['Ferro Bastion (battle tank)', '🛡️'],
  dozer: ['Rook Grader (bulldozer)', '🚜'],
  excavator: ['Rook Reach (excavator)', '🏗️'],
  tractor: ['Bramble Furrow (tractor)', '🌾'],
  miner: ['Ferro Colossus (220 t mining truck)', '⛏️'],
  behemoth: ['Rook Behemoth (20 m monster truck)', '👹'],
};
