import type { VehicleDef } from '../fleet/types';
import { PART } from '../fleet/types';
import { ax, def } from '../fleet/defs/common';
import { buildDozer, buildExcavator, buildMiner, buildTank, buildTractor, DOZER, EXCAV, MINER, TANK, TRACTOR } from './geo';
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

const BUILDER_PAL = ['#f2b705', '#ff9a2a', '#e8e3d6', '#ff7a6b', '#9ee0c8', '#5cc8d6'];

/** Rook Grader: a 32 t bulldozer, 18 km/h, 4.4 m blade with 1.2 m of lift (the blade box = the 4th collider). */
export const DOZER_DEF: VehicleDef = {
  ...def({
    id: 'dozer', name: 'Rook Grader', brand: 'Rook', cls: 'machine', icon: '🚜', mass: 32000, hp: 1500,
    axles: DOZER.wheelZ.map((z) => ax(z, DOZER.trackX, DOZER.wheelR, DOZER.wheelW, false, 1 / 5)),
    body: {
      length: DOZER.L, width: DOZER.W, height: DOZER.height, ground: 0.4, noseH: 1.6, tailH: 1.6, hoodLen: 2.3, hoodH: 2.1, wsRake: 0.1,
      roofLen: 1.7, rearRake: 0.1, deckLen: 0.6, cabinInset: 0.1, round: 0.05, wedge: 0, doors: 0, lamps: 'square', trim: 'black', palette: BUILDER_PAL,
    },
    engine: { torquePerT: 40, redline: 2200, topKmh: 18, brake: 1 },
    handling: { ...H, comH: 1.0, stiffness: 1.2, damping: 1.4, rest: 0.36, travel: 0.2 },
    seats: 1, sound: 'diesel', explodes: { radius: 12, impulse: 14 },
  }),
  build: buildDozer,
  hidden: true,
  colliders: [
    { x: 0, y: 1.2, z: -0.2, hx: 1.7, hy: 0.7, hz: 2.35 }, // tracks + frame
    { x: 0, y: 2.45, z: -0.95, hx: 0.95, hy: 0.85, hz: 0.85 }, // cab
    { x: 0, y: 1.6, z: 1.15, hx: 0.85, hy: 0.55, hz: 1.2 }, // hood
    { x: 0, y: DOZER.blade.y + 0.15, z: DOZER.blade.z, hx: DOZER.blade.hx, hy: 0.65, hz: DOZER.blade.hz }, // blade (Blade moves it)
  ],
  exhausts: [{ x: -0.45, y: 3.3, z: 1.6 }],
};

/** Rook Reach: a 36 t excavator, 12 km/h, house slews 360°, boom + stick + bucket ≈ 11 m (house box = 2nd collider). */
export const EXCAV_DEF: VehicleDef = {
  ...def({
    id: 'excavator', name: 'Rook Reach', brand: 'Rook', cls: 'machine', icon: '🏗️', mass: 36000, hp: 1200,
    axles: EXCAV.wheelZ.map((z) => ax(z, EXCAV.trackX, EXCAV.wheelR, EXCAV.wheelW, false, 1 / 5)),
    body: {
      length: EXCAV.L, width: EXCAV.W, height: EXCAV.height, ground: 0.4, noseH: 2.2, tailH: 2.4, hoodLen: 1, hoodH: 2.3, wsRake: 0.1,
      roofLen: 2, rearRake: 0.1, deckLen: 1, cabinInset: 0.05, round: 0.05, wedge: 0, doors: 0, lamps: 'square', trim: 'black', palette: BUILDER_PAL,
    },
    engine: { torquePerT: 30, redline: 2000, topKmh: 12, brake: 1 },
    handling: { ...H, comH: 1.1, stiffness: 1.1, damping: 1.4, rest: 0.36, travel: 0.2 },
    seats: 1, sound: 'diesel', explodes: { radius: 12, impulse: 14 },
  }),
  build: buildExcavator,
  hidden: true,
  colliders: [
    { x: 0, y: 0.75, z: 0, hx: 1.6, hy: 0.45, hz: 2.3 }, // undercarriage
    { x: 0, y: 2.05, z: -0.45, hx: 1.45, hy: 0.75, hz: 2.0 }, // house (Arm turns it with the slew)
  ],
  exhausts: [{ x: -1.0, y: 3.2, z: -1.2 }],
};

/** Bramble Furrow: a 7 t farm tractor, 45 km/h, a 4 m five-furrow plough on its hitch (the plough box = 4th collider). */
export const TRACTOR_DEF: VehicleDef = {
  ...def({
    id: 'tractor', name: 'Bramble Furrow', brand: 'Bramble', cls: 'machine', icon: '🌾', mass: 7000, hp: 300,
    axles: [
      ax(TRACTOR.frontZ, TRACTOR.frontTrack, TRACTOR.frontR, TRACTOR.frontW, true, 0.3),
      ax(TRACTOR.rearZ, TRACTOR.rearTrack, TRACTOR.rearR, TRACTOR.rearW, false, 0.7),
    ],
    body: {
      length: TRACTOR.L, width: TRACTOR.W, height: TRACTOR.height, ground: 0.45, noseH: 1.4, tailH: 1.8, hoodLen: 2.4, hoodH: 1.7, wsRake: 0.05,
      roofLen: 1.5, rearRake: 0.05, deckLen: 0.5, cabinInset: 0.25, round: 0.1, wedge: 0, doors: 0, lamps: 'round', trim: 'black',
      palette: ['#4f9a5a', '#d8352a', '#2a6fdb', '#f2b705', '#9ee0c8', '#ff7a6b'],
    },
    engine: { torquePerT: 160, redline: 2300, topKmh: 45, brake: 1 },
    handling: { ...H, gripF: 1.1, gripR: 1.2, comH: 0.95, stiffness: 0.9, damping: 1.2, rest: 0.36, travel: 0.22 },
    seats: 1, sound: 'diesel', explodes: { radius: 9, impulse: 12 },
  }),
  build: buildTractor,
  hidden: true,
  colliders: [
    { x: 0, y: 1.2, z: 0.4, hx: 0.62, hy: 0.5, hz: 2.05 }, // engine + hood
    { x: 0, y: 2.15, z: -0.95, hx: 0.78, hy: 0.82, hz: 0.8 }, // cab
    { x: 0, y: 1.0, z: TRACTOR.rearZ, hx: 1.3, hy: 0.6, hz: 0.85 }, // rear wheels
    { x: 0, y: 0.62, z: TRACTOR.plough.z, hx: TRACTOR.plough.width / 2, hy: 0.28, hz: 0.85 }, // plough (Plough moves it)
  ],
  exhausts: [{ x: 0.33, y: 2.95, z: 1.65 }],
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
    seats: 1, sound: 'diesel', explodes: { radius: 22, impulse: 20 }, special: 'heavy.miner',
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
  seats: 2, sound: 'v8', explodes: { radius: 14, impulse: 16 }, special: 'heavy.behemoth',
  }),
  hidden: true,
};

export const MACHINE_DEFS: VehicleDef[] = [TANK_DEF, DOZER_DEF, EXCAV_DEF, TRACTOR_DEF, MINER_DEF, BEHEMOTH_DEF];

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
