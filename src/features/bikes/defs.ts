import type { VehicleDef } from '../fleet/types';
import { ax, def, PASTEL } from '../fleet/defs/common';
import { buildBike } from './BikeBuilder';
import type { BikeKind } from './types';

/**
 * V06 · Bike specs (geometry + ride numbers) and their V01 VehicleDefs (class 'bike', custom `build`, one chassis box,
 * hidden from the fleet's random traffic / Spawn / Become lists: bikes.* entries own those). Model space: +Z forward,
 * +X = left, origin on the ground under the centre. A two-wheeler's "axle" is a pair of half tyres back to back (half
 * track = a quarter of the tyre width): the fleet draws them as ONE tyre and suspends it on two rays.
 */

export interface BikeSpec {
  kind: BikeKind;
  id: string;
  name: string;
  brand: string;
  icon: string;
  mass: number;
  topKmh: number;
  /** 0–100 km/h (s). */
  t100: number;
  zF: number;
  zR: number;
  rF: number;
  rR: number;
  /** Tyre widths (m). */
  wF: number;
  wR: number;
  /** Quad: half track (m); two-wheelers: 0. */
  track: number;
  /** Seat top (y, z), handlebar grips (y, z, half width), rider's forward lean (deg). */
  seatY: number;
  seatZ: number;
  barY: number;
  barZ: number;
  barW: number;
  lean: number;
  /** Fork rake (deg). */
  rake: number;
  rest: number;
  travel: number;
  comH: number;
  steerMax: number;
  length: number;
  width: number;
  height: number;
  palette: string[];
  /** Engine voice: idle → redline pitch (Hz of the firing fundamental), buzz (0 thump … 1 scream). */
  voice: { idle: number; red: number; buzz: number };
}

export const BIKE_SPECS: Record<BikeKind, BikeSpec> = {
  sport: {
    kind: 'sport', id: 'bikes.sport', name: 'Kestrel R9', brand: 'Kestrel', icon: '🏍️', mass: 190, topKmh: 265, t100: 3.1,
    zF: 0.71, zR: -0.69, rF: 0.3, rR: 0.31, wF: 0.12, wR: 0.19, track: 0, seatY: 0.84, seatZ: -0.3, barY: 0.9, barZ: 0.36, barW: 0.3,
    lean: 40, rake: 24, rest: 0.22, travel: 0.13, comH: 0.1, steerMax: 0.42, length: 2.1, width: 0.72, height: 1.15,
    palette: [PASTEL.coral, PASTEL.aqua, PASTEL.butter, PASTEL.white, PASTEL.navy, PASTEL.red, PASTEL.mint],
    voice: { idle: 38, red: 230, buzz: 0.85 },
  },
  scooter: {
    kind: 'scooter', id: 'bikes.scooter', name: 'Lumo Zip', brand: 'Lumo', icon: '🛵', mass: 110, topKmh: 95, t100: 7.5,
    zF: 0.62, zR: -0.58, rF: 0.21, rR: 0.21, wF: 0.11, wR: 0.12, track: 0, seatY: 0.8, seatZ: -0.24, barY: 1.0, barZ: 0.42, barW: 0.33,
    lean: 6, rake: 26, rest: 0.2, travel: 0.1, comH: 0.1, steerMax: 0.55, length: 1.8, width: 0.68, height: 1.22,
    palette: [PASTEL.mint, PASTEL.peach, PASTEL.lilac, PASTEL.sky, PASTEL.butter, PASTEL.cream],
    voice: { idle: 55, red: 160, buzz: 1 },
  },
  dirt: {
    kind: 'dirt', id: 'bikes.dirt', name: 'Rook Scrambler', brand: 'Rook', icon: '🏍️', mass: 120, topKmh: 150, t100: 3.9,
    zF: 0.75, zR: -0.72, rF: 0.36, rR: 0.34, wF: 0.09, wR: 0.12, track: 0, seatY: 0.96, seatZ: -0.22, barY: 1.12, barZ: 0.38, barW: 0.4,
    lean: 22, rake: 26, rest: 0.34, travel: 0.3, comH: 0.12, steerMax: 0.5, length: 2.15, width: 0.82, height: 1.28,
    palette: [PASTEL.orange, PASTEL.butter, PASTEL.white, PASTEL.aqua, PASTEL.palm],
    voice: { idle: 46, red: 210, buzz: 0.95 },
  },
  cruiser: {
    kind: 'cruiser', id: 'bikes.cruiser', name: 'Ferro Drifter', brand: 'Ferro', icon: '🏍️', mass: 300, topKmh: 200, t100: 4.2,
    zF: 0.92, zR: -0.78, rF: 0.33, rR: 0.33, wF: 0.13, wR: 0.2, track: 0, seatY: 0.68, seatZ: -0.32, barY: 1.12, barZ: 0.38, barW: 0.42,
    lean: -2, rake: 33, rest: 0.2, travel: 0.11, comH: 0.1, steerMax: 0.45, length: 2.45, width: 0.92, height: 1.18,
    palette: [PASTEL.black, PASTEL.deep, PASTEL.red, PASTEL.cream, PASTEL.silver, PASTEL.lilac],
    voice: { idle: 26, red: 120, buzz: 0.35 },
  },
  quad: {
    kind: 'quad', id: 'bikes.quad', name: 'Tundra Mule', brand: 'Tundra', icon: '🛻', mass: 300, topKmh: 110, t100: 5.2,
    zF: 0.62, zR: -0.6, rF: 0.3, rR: 0.31, wF: 0.22, wR: 0.25, track: 0.5, seatY: 0.9, seatZ: -0.2, barY: 1.06, barZ: 0.38, barW: 0.38,
    lean: 14, rake: 18, rest: 0.26, travel: 0.2, comH: 0.42, steerMax: 0.55, length: 1.95, width: 1.22, height: 1.15,
    palette: [PASTEL.palm, PASTEL.orange, PASTEL.red, PASTEL.sand, PASTEL.navy],
    voice: { idle: 34, red: 140, buzz: 0.55 },
  },
};

/** Hip pivot of the seated character above its feet origin (C01 sit clips: SEAT_H 0.46 + pelvis offset). */
export const RIDER_HIP = 0.54;

function bikeDef(s: BikeSpec): VehicleDef {
  const two = s.track <= 0;
  const hF = two ? s.wF / 4 : s.track, hR = two ? s.wR / 4 : s.track;
  const d = def({
    id: s.id, name: s.name, brand: s.brand, cls: 'bike', icon: s.icon, mass: s.mass, hp: 60,
    axles: [ax(s.zF, hF, s.rF, two ? s.wF / 2 : s.wF, true, 0), ax(s.zR, hR, s.rR, two ? s.wR / 2 : s.wR, false, 1)],
    body: {
      length: s.length, width: s.width, height: s.height, ground: 0.15, noseH: 0.7, tailH: 0.8, hoodLen: 0.5, hoodH: 0.9, wsRake: 0.1,
      roofLen: 0.5, rearRake: 0.1, deckLen: 0.4, cabinInset: 0.05, round: 0.3, wedge: 0, doors: 0, lamps: 'round', trim: 'chrome', palette: s.palette,
    },
    engine: { torquePerT: 900, redline: 11000, topKmh: s.topKmh, brake: 1 },
    handling: { gripF: 1.5, gripR: 1.55, sideF: 1.6, sideR: 1.6, comH: s.comH, steerMax: s.steerMax, stiffness: 1, damping: 1.1, rollAssist: 1, rest: s.rest, travel: s.travel },
    seats: two ? 1 : 2, sound: 'small', explodes: { radius: 6, impulse: 8 },
  });
  return {
    ...d,
    build: (lod) => buildBike(s, lod),
    hidden: true,
    colliders: [two
      ? { x: 0, y: 0.68, z: 0, hx: 0.35, hy: 0.5, hz: s.length / 2 - 0.08 }
      : { x: 0, y: 0.62, z: 0, hx: s.width / 2 - 0.05, hy: 0.36, hz: s.length / 2 - 0.05 }],
    exhausts: [{ x: -0.16, y: s.kind === 'dirt' ? 0.78 : 0.42, z: s.zR - 0.2 }],
  };
}

export const BIKE_DEFS: VehicleDef[] = (Object.keys(BIKE_SPECS) as BikeKind[]).map((k) => bikeDef(BIKE_SPECS[k]));
