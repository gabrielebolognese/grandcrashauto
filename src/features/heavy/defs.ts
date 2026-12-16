import type { VehicleDef } from '../fleet/types';
import { PART } from '../fleet/types';
import { ax, def } from '../fleet/defs/common';
import { buildMiner, buildTank, MINER, TANK } from './geo';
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
  hidden: true, // Spawn / Become: heavy.* entries (machine mode, the right scale)
  colliders: [
    { x: 0, y: 1.11, z: 0.04, hx: 1.79, hy: 0.62, hz: 3.86 }, // hull over the tracks
    { x: 0, y: 2.2, z: TANK.ring.z - 0.15, hx: 1.3, hy: 0.44, hz: 2.1 }, // turret
  ],
  exhausts: [{ x: 0.6, y: 1.5, z: -3.85 }, { x: -0.6, y: 1.5, z: -3.85 }],
};

/** Ferro Colossus: a 220 t mining haul truck, true size (scale 1), driven like a car (mode 'car') with wheel crush. */
export const MINER_DEF: VehicleDef = {
  ...def({
    id: 'miner', name: 'Ferro Colossus', brand: 'Ferro', cls: 'machine', icon: '⛏️', mass: 220000, hp: 4000,
    axles: [
      ax(MINER.frontZ, MINER.frontTrack, MINER.wheelR, MINER.frontW, true, 0),
      ax(MINER.rearZ, MINER.rearTrack, MINER.wheelR, MINER.rearW, false, 1, true),
    ],
    body: {
      length: MINER.L, width: MINER.W, height: MINER.H, ground: 1.4, noseH: 4.3, tailH: 4, hoodLen: 3, hoodH: 4.4, wsRake: 0.1,
      roofLen: 10, rearRake: 0.1, deckLen: 1, cabinInset: 0.02, round: 0.05, wedge: 0, doors: 0, lamps: 'square', trim: 'black',
      palette: ['#f2b705', '#f5c12e', '#e8a400', '#ff9a2a', '#f4f4f0'],
    },
    engine: { torquePerT: 105, redline: 2100, topKmh: 64, brake: 0.9 },
    handling: { gripF: 1.0, gripR: 1.05, sideF: 0.95, sideR: 1.0, comH: 3.0, steerMax: 0.5, stiffness: 0.18, damping: 1.1, rollAssist: 0.4, rest: 0.9, travel: 0.5 },
    seats: 1, sound: 'diesel', explodes: { radius: 22, impulse: 20 },
  }),
  build: buildMiner,
  hidden: true,
  colliders: [
    { x: 0, y: 3.0, z: 5.6, hx: 4.45, hy: 1.55, hz: 1.95 }, // front + deck
    { x: 0, y: 6.2, z: 5.9, hx: 4.6, hy: 1.5, hz: 1.75 }, // cab + canopy
    { x: 0, y: 5.05, z: -1.5, hx: 4.55, hy: 1.95, hz: 5.95 }, // bed
    { x: 0, y: 2.3, z: -1.8, hx: 1.3, hy: 0.75, hz: 5.4 }, // frame under the bed
  ],
  exhausts: [{ x: -2.4, y: MINER.deckY + 1.8, z: 5.6 }],
};

/**
 * Rook Behemoth: the 20 m monster truck. A generated body (the V02 monster recipe, giant wheels, no wheel wells)
 * spawned at BEHEMOTH_SCALE: 80 t, wheels r 5 m with 3 m of travel, 4-wheel steer, 110 km/h. Its landings shake the
 * ground (HeavySystem quake).
 */
export const BEHEMOTH_SCALE = 3.2;
export const BEHEMOTH_DEF: VehicleDef = {
  ...def({
  // class 'offroad': the generator builds the monster pickup body (class 'machine' would make it a one-box)
  id: 'behemoth', name: 'Rook Behemoth', brand: 'Rook', cls: 'offroad', icon: '👹', mass: Math.round(80000 / BEHEMOTH_SCALE ** 3), hp: 350,
  axles: [ax(1.62, 1.75, 1.55, 1.1, true, 0.5), ax(-1.62, 1.75, 1.55, 1.1, false, 0.5, false, -0.45)],
  body: {
    length: 5.4, width: 2.3, height: 3.95, ground: 2.05, noseH: 2.85, tailH: 2.85, hoodLen: 1.5, hoodH: 3.0, wsRake: 0.5, roofLen: 1.0,
    rearRake: 0.08, deckLen: 1.9, cabinInset: 0.1, round: 0.3, wedge: 0, bed: { len: 1.8, h: 0.4 }, doors: 2, lamps: 'round', trim: 'chrome',
    extras: ['monsterChassis', 'roofLights'], palette: ['#7a3cff', '#ff7a6b', '#5cc8d6', '#ffe39a', '#9ee0c8', '#1d1f24'],
  },
  engine: { torquePerT: 300, redline: 6000, topKmh: Math.round(110 / Math.sqrt(BEHEMOTH_SCALE)), turbo: 0.3 },
  handling: { gripF: 1.15, gripR: 1.18, sideF: 1.0, sideR: 1.0, comH: 2.1, steerMax: 0.5, stiffness: 0.24, damping: 0.75, rollAssist: 0.45, rest: 1.05, travel: 0.94 },
  seats: 2, sound: 'v8', explodes: { radius: 14, impulse: 16 },
  }),
  hidden: true,
};

export const MACHINE_DEFS: VehicleDef[] = [TANK_DEF, MINER_DEF, BEHEMOTH_DEF];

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
