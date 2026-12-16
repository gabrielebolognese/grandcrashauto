import type { VehicleDef } from '../types';
import { ax, def, H, PASTEL as P } from './common';

/**
 * V02 · Big ones: the city bus, the school bus full of crash-test dummies (special 'dummies'), the double-decker
 * that tips over in fast turns (comH 1.4, weak anti-roll), the monster truck on 1.6 m wheels with 0.9 m of
 * suspension, and the 6×6 off-roader. 3-axle defs drive on their first + last axle until V03's N-wheel car.
 */

export const BIG_DEFS: VehicleDef[] = [
  def({
    id: 'bus', name: 'Orca Metro', brand: 'Orca', cls: 'bus', icon: '🚌', mass: 11000, hp: 400,
    axles: [ax(3.55, 1.07, 0.5, 0.3, true, 0), ax(-3.35, 1.07, 0.5, 0.28, false, 1, true)],
    body: { length: 12, width: 2.55, height: 3.15, ground: 0.35, noseH: 1.0, tailH: 1.1, hoodLen: 0.15, hoodH: 1.1, wsRake: 0.25, roofLen: 11.3, rearRake: 0.1, deckLen: 0, cabinInset: 0.03, round: 0.25, wedge: 0, doors: 2, windowRows: 1, lamps: 'square', trim: 'black', extras: ['acPod'], palette: [P.coral, P.aqua, P.butter, P.mint, P.white, P.lilac] },
    engine: { torquePerT: 120, redline: 2600, topKmh: 100, brake: 0.8 },
    handling: { ...H.heavy, comH: 1.0, steerMax: 0.6, rollAssist: 0.75 },
    seats: 40, sound: 'diesel', explodes: { radius: 14, impulse: 16 },
  }),
  def({
    id: 'schoolbus', name: 'Marlin Scholar', brand: 'Marlin', cls: 'bus', icon: '🚸', mass: 10000, hp: 400,
    axles: [ax(4.3, 1.04, 0.5, 0.3, true, 0), ax(-2.55, 1.04, 0.5, 0.28, false, 1, true)],
    body: { length: 11, width: 2.45, height: 3.1, ground: 0.42, noseH: 1.2, tailH: 1.2, hoodLen: 1.3, hoodH: 1.5, wsRake: 0.3, roofLen: 9.05, rearRake: 0.05, deckLen: 0, cabinInset: 0.03, round: 0.3, wedge: 0, doors: 2, windowRows: 1, lamps: 'round', trim: 'black', extras: ['stopArm', 'schoolStripes', 'oneDoor'], palette: ['#f5b800', '#ffc21a', '#f2a900', '#ffd23f'] },
    engine: { torquePerT: 115, redline: 2600, topKmh: 95, brake: 0.8 },
    handling: { ...H.heavy, comH: 1.05, steerMax: 0.6, rollAssist: 0.6 },
    seats: 40, sound: 'diesel', special: 'dummies', explodes: { radius: 14, impulse: 16 },
  }),
  def({
    id: 'decker', name: 'Orca Twin', brand: 'Orca', cls: 'bus', icon: '🚍', mass: 12500, hp: 400,
    axles: [ax(3.2, 1.07, 0.5, 0.3, true, 0), ax(-2.45, 1.07, 0.5, 0.28, false, 1, true)],
    body: { length: 11, width: 2.55, height: 4.35, ground: 0.35, noseH: 1.0, tailH: 1.1, hoodLen: 0.15, hoodH: 1.1, wsRake: 0.2, roofLen: 10.4, rearRake: 0.05, deckLen: 0, cabinInset: 0.03, round: 0.3, wedge: 0, doors: 2, windowRows: 1, decks: 2, lamps: 'square', trim: 'black', palette: ['#d8352a', P.sea, P.palm, P.coral, P.navy] },
    engine: { torquePerT: 105, redline: 2500, topKmh: 90, brake: 0.8 },
    handling: { ...H.heavy, comH: 1.4, steerMax: 0.6, rollAssist: 0.2, stiffness: 0.65 },
    seats: 70, sound: 'diesel', explodes: { radius: 15, impulse: 17 },
  }),
  def({
    id: 'monster', name: 'Rook Titan', brand: 'Rook', cls: 'offroad', icon: '👹', mass: 4500, hp: 260,
    axles: [ax(1.8, 1.3, 0.8, 0.72, true, 0.5), ax(-1.8, 1.3, 0.8, 0.72, false, 0.5)],
    body: { length: 6.0, width: 2.25, height: 3.0, ground: 1.3, noseH: 2.15, tailH: 2.15, hoodLen: 1.6, hoodH: 2.3, wsRake: 0.55, roofLen: 1.0, rearRake: 0.08, deckLen: 2.1, cabinInset: 0.1, round: 0.25, wedge: 0, bed: { len: 2.0, h: 0.45 }, doors: 2, lamps: 'round', trim: 'chrome', extras: ['monsterChassis', 'roofLights'], palette: [P.aqua, P.coral, P.butter, P.mint, P.lilac, P.black] },
    engine: { torquePerT: 260, redline: 6200, topKmh: 150, turbo: 0.2 },
    handling: { gripF: 1.1, gripR: 1.12, sideF: 1.0, sideR: 0.98, comH: 1.25, steerMax: 0.5, stiffness: 0.55, damping: 0.85, rollAssist: 0.7, rest: 0.9, travel: 0.75 },
    seats: 2, sound: 'v8', explodes: { radius: 13, impulse: 15 },
  }),
  def({
    id: 'sixbysix', name: 'Tundra Goliath', brand: 'Tundra', cls: 'offroad', icon: '🦏', mass: 4000, hp: 300,
    axles: [ax(2.2, 0.95, 0.47, 0.3, true, 0.34), ax(-0.85, 0.95, 0.47, 0.3, false, 0.33), ax(-2.2, 0.95, 0.47, 0.3, false, 0.33)],
    body: { length: 6.2, width: 2.15, height: 2.15, ground: 0.42, noseH: 1.2, tailH: 1.2, hoodLen: 1.45, hoodH: 1.32, wsRake: 0.55, roofLen: 1.25, rearRake: 0.08, deckLen: 2.75, cabinInset: 0.1, round: 0.15, wedge: 0, bed: { len: 2.65, h: 0.45 }, doors: 4, lamps: 'round', trim: 'black', extras: ['snorkel', 'bullbar', 'roofLights', 'mudFlaps'], palette: ['#6b7350', '#c8b48a', P.navy, P.black, P.white] },
    engine: { torquePerT: 230, redline: 5200, topKmh: 160 },
    handling: { ...H.tall, gripF: 1.05, gripR: 1.08, comH: 0.75, stiffness: 0.72, rest: 0.42, travel: 0.32 },
    seats: 5, sound: 'diesel', explodes: { radius: 12, impulse: 14 },
  }),
];
