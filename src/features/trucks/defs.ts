import type { VehicleDef } from '../fleet/types';
import { ax, def, PASTEL as P } from '../fleet/defs/common';
import { buildCarrier, buildContainerTrailer, buildLogTrailer, buildSemi, buildTanker, CARRIER, CONTAINER, LOGS, SEMI, TANKER } from './geo';

/**
 * V03 · Truck defs (V01 `VehicleDef`s registered into ctx.fleet): the "Ferro Hauler" semi tractor (3 axles: steer +
 * a driven tandem on twin tyres, 9 t) and its trailers (class 'trailer', no engine). Custom geometry (geo.ts), the
 * chassis as boxes (cab + low rails / tank above its kingpin) so a hitched trailer swings over the fifth wheel.
 * Trailer data the rig needs (kingpin, landing legs, cargo) lives in TRAILERS.
 */

export type TrailerKind = 'tanker' | 'carrier' | 'logs' | 'container' | 'flatbed' | 'dolly';
export type RigKind = 'tanker' | 'carrier' | 'logs' | 'container' | 'mixer' | 'dump' | 'roadtrain';

export interface TrailerSpec {
  kind: TrailerKind;
  defId: string;
  /** Kingpin (model m): its underside rests on the fifth wheel. */
  kingpin: { y: number; z: number };
  /** Landing legs (model z) and the support box they become when lowered. */
  legsZ: number;
  /** Cargo function on V (fleet.special): label + icon, null = none. */
  fn: { label: string; icon: string } | null;
}

export const SEMI_ID = 'semi';

export const SEMI_DEF: VehicleDef = {
  ...def({
    id: SEMI_ID, name: 'Ferro Hauler', brand: 'Ferro', cls: 'truck', icon: '🚛', mass: 9000, hp: 700,
    axles: [ax(SEMI.frontZ, 1.04, SEMI.wheelR, 0.32, true, 0), ax(SEMI.rearZ[0], 1.0, SEMI.wheelR, 0.3, false, 0.5, true), ax(SEMI.rearZ[1], 1.0, SEMI.wheelR, 0.3, false, 0.5, true)],
    body: {
      length: SEMI.L, width: SEMI.W, height: SEMI.fairing, ground: 0.45, noseH: 1.6, tailH: 1.1, hoodLen: 0.1, hoodH: 1.6, wsRake: 0.15,
      roofLen: 2.3, rearRake: 0.05, deckLen: 3.6, cabinInset: 0.03, round: 0.15, wedge: 0, doors: 2, lamps: 'square', trim: 'chrome',
      palette: [P.coral, P.aqua, '#d8352a', P.navy, P.white, P.butter, P.palm, P.black],
    },
    engine: { torquePerT: 1200, redline: 2600, topKmh: 125, brake: 0.85 },
    handling: { gripF: 0.95, gripR: 1.0, sideF: 0.9, sideR: 0.95, comH: 1.05, steerMax: 0.6, stiffness: 0.75, damping: 1.2, rollAssist: 0.85, rest: 0.34, travel: 0.24 },
    seats: 2, sound: 'diesel', special: 'trucks.rig', explodes: { radius: 13, impulse: 15 },
  }),
  build: buildSemi,
  colliders: [
    { x: 0, y: 2.1, z: 2.0, hx: 1.25, hy: 1.6, hz: 1.35 }, // cab (bumper to fairing)
    { x: 0, y: 0.785, z: -1.275, hx: 1.25, hy: 0.335, hz: 1.925 }, // rails, tanks, tandem (below the trailer nose)
  ],
};

const T = TANKER;
export const TANKER_DEF: VehicleDef = {
  ...def({
    id: 'tanker', name: 'Haulwell Tanker', brand: 'Haulwell', cls: 'trailer', icon: '⛽', mass: 32000, hp: 150,
    axles: T.axles.map((z) => ax(z, 1.0, 0.52, 0.3, false, 0, true)),
    body: {
      length: T.L, width: T.W, height: T.tankY + T.ry + 0.4, ground: 0.5, noseH: 3.4, tailH: 3.4, hoodLen: 0.1, hoodH: 3.4, wsRake: 0.1,
      roofLen: 12, rearRake: 0.1, deckLen: 0, cabinInset: 0.02, round: 0.5, wedge: 0, doors: 0, lamps: 'square', trim: 'black',
      palette: [P.silver, P.white, '#c9ced3', P.coral, P.aqua, P.butter],
    },
    engine: { torquePerT: 0, redline: 2000, topKmh: 120 },
    handling: { gripF: 1, gripR: 1, sideF: 1, sideR: 1, comH: 2.0, steerMax: 0, stiffness: 1.1, damping: 1.2, rest: 0.34, travel: 0.24 },
    seats: 0, sound: 'diesel', explodes: { radius: 20, impulse: 14, delay: [0, 0.03] },
  }),
  build: buildTanker,
  colliders: [
    { x: 0, y: T.tankY, z: 0, hx: 1.24, hy: T.ry + 0.02, hz: T.L / 2 - 0.05 }, // the tank
    { x: 0, y: 1.15, z: -4.25, hx: 1.1, hy: 0.25, hz: 1.75 }, // rear frame over the tandem
  ],
};

/** Trailer bodies share these recipe numbers (the geometry is custom; the recipe sizes D01 bounds and far LODs). */
const trailerBody = (L: number, H: number, palette: string[]) => ({
  length: L, width: 2.55, height: H, ground: 0.5, noseH: H - 0.2, tailH: H - 0.2, hoodLen: 0.1, hoodH: H - 0.2, wsRake: 0.1,
  roofLen: L - 0.5, rearRake: 0.1, deckLen: 0, cabinInset: 0.02, round: 0.1, wedge: 0, doors: 0 as const, lamps: 'square' as const, trim: 'black' as const, palette,
});
const trailerHandling = (comH: number) => ({ gripF: 1, gripR: 1, sideF: 1, sideR: 1, comH, steerMax: 0, stiffness: 1.1, damping: 1.2, rest: 0.34, travel: 0.24 });

const C = CARRIER;
export const CARRIER_DEF: VehicleDef = {
  ...def({
    id: 'carrier', name: 'Haulwell Stacker', brand: 'Haulwell', cls: 'trailer', icon: '🚗', mass: 24000, hp: 300,
    axles: C.axles.map((z) => ax(z, 1.0, 0.48, 0.3, false, 0, true)),
    body: trailerBody(C.L, 4.4, [P.navy, '#d8352a', P.white, P.aqua, P.coral, P.butter]),
    engine: { torquePerT: 0, redline: 2000, topKmh: 120 },
    handling: trailerHandling(1.9),
    seats: 0, sound: 'diesel', explodes: { radius: 12, impulse: 13 },
  }),
  build: buildCarrier,
  colliders: [
    { x: 0, y: (C.lowerY - 0.2 + C.lowerY) / 2, z: (C.lowerFront - C.L / 2) / 2, hx: 1.27, hy: 0.1, hz: (C.lowerFront + C.L / 2) / 2 }, // lower deck
    { x: 0, y: 1.6, z: (C.lowerFront - 0.2 + C.L / 2) / 2, hx: 1.27, hy: 0.25, hz: (C.L / 2 - C.lowerFront + 0.2) / 2 }, // gooseneck
    { x: 0, y: C.upperY - 0.05, z: (C.upperFront - C.L / 2) / 2, hx: 1.27, hy: 0.05, hz: (C.upperFront + C.L / 2) / 2 }, // upper deck
  ],
};

const Lg = LOGS;
export const LOGS_DEF: VehicleDef = {
  ...def({
    id: 'logtrailer', name: 'Haulwell Timber', brand: 'Haulwell', cls: 'trailer', icon: '🪵', mass: 16800, hp: 220,
    axles: Lg.axles.map((z) => ax(z, 1.0, 0.52, 0.3, false, 0, true)),
    body: trailerBody(Lg.L, 4.5, ['#d8352a', P.palm, P.butter, P.navy, P.orange]),
    engine: { torquePerT: 0, redline: 2000, topKmh: 120 },
    handling: trailerHandling(2.2),
    seats: 0, sound: 'diesel', explodes: { radius: 10, impulse: 12 },
  }),
  build: buildLogTrailer,
  colliders: [
    { x: 0, y: 1.42, z: -0.1, hx: 1.2, hy: 0.1, hz: Lg.L / 2 - 0.2 }, // spine + bolsters
    { x: 0, y: Lg.bedY + 0.8, z: Lg.L / 2 - 0.35, hx: 1.2, hy: 0.8, hz: 0.12 }, // headboard
  ],
};

const Ct = CONTAINER;
export const CONTAINER_DEF: VehicleDef = {
  ...def({
    id: 'container', name: 'Haulwell Box 40', brand: 'Haulwell', cls: 'trailer', icon: '📦', mass: 14000, hp: 240,
    axles: Ct.axles.map((z) => ax(z, 1.0, 0.52, 0.3, false, 0, true)),
    body: trailerBody(Ct.L, Ct.boxY + Ct.boxH, ['#b5452e', '#2a6db0', '#3d8c4a', '#e0782a', '#d8c23a', '#7a3d8c', '#8a8f96']),
    engine: { torquePerT: 0, redline: 2000, topKmh: 120 },
    handling: trailerHandling(2.0),
    seats: 0, sound: 'diesel', explodes: { radius: 10, impulse: 12 },
  }),
  build: buildContainerTrailer,
  colliders: [
    { x: 0, y: 1.41, z: 0, hx: 1.25, hy: 0.07, hz: Ct.L / 2 - 0.1 }, // skeleton chassis (above the fifth wheel)
    { x: 0, y: 1.15, z: -4.25, hx: 1.1, hy: 0.25, hz: 1.75 }, // rear frame over the tandem
  ],
};

export const TRAILERS: Record<string, TrailerSpec> = {
  tanker: { kind: 'tanker', defId: 'tanker', kingpin: { y: SEMI.hitch.y, z: T.kingZ }, legsZ: T.legsZ, fn: null },
  carrier: { kind: 'carrier', defId: 'carrier', kingpin: { y: SEMI.hitch.y, z: C.kingZ }, legsZ: C.legsZ, fn: { label: 'RAMP', icon: '🚗' } },
  logs: { kind: 'logs', defId: 'logtrailer', kingpin: { y: SEMI.hitch.y, z: Lg.kingZ }, legsZ: Lg.legsZ, fn: { label: 'LOGS', icon: '🪵' } },
  container: { kind: 'container', defId: 'container', kingpin: { y: SEMI.hitch.y, z: Ct.kingZ }, legsZ: Ct.legsZ, fn: { label: 'DOORS', icon: '📦' } },
};

export const TRUCK_DEFS: VehicleDef[] = [SEMI_DEF, TANKER_DEF, CARRIER_DEF, LOGS_DEF, CONTAINER_DEF];

/** Which trailer def (and spec) a rig kind pulls. */
export function trailerFor(kind: RigKind): TrailerSpec | null {
  return TRAILERS[kind] ?? null;
}
