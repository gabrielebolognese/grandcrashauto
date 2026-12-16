import type { VehicleDef } from '../types';
import { ax, def, H, PASTEL as P } from './common';

/**
 * V02 · Service vehicles with jobs: the taxi (roof sign glows at night), the police interceptor and the ambulance
 * (light bars + sirens, V `fleet.special`), the fire truck (siren + a working water cannon: its X01 weapon), the tow
 * truck (G hooks the car behind it, `fleet.special2`). Specials: src/features/fleet/special/.
 */

export const SERVICE_DEFS: VehicleDef[] = [
  def({
    id: 'taxi', name: 'Corvan Taxi', brand: 'Corvan', cls: 'service', icon: '🚕', mass: 1450, hp: 120,
    axles: [ax(1.4, 0.78, 0.33, 0.22, true, 0), ax(-1.36, 0.78, 0.33, 0.22, false, 1)],
    body: { length: 4.7, width: 1.84, height: 1.45, ground: 0.17, noseH: 0.74, tailH: 0.86, hoodLen: 1.23, hoodH: 0.88, wsRake: 0.72, roofLen: 1.15, rearRake: 0.55, deckLen: 0.84, cabinInset: 0.12, round: 0.5, wedge: 0.2, doors: 4, lamps: 'slit', trim: 'chrome', extras: ['roofSign', 'checker'], palette: ['#ffd34d', '#ffc83a', P.butter, '#f5c518'] },
    engine: { torquePerT: 215, redline: 6400, topKmh: 195 },
    handling: { ...H.car },
    seats: 5, sound: 'v6',
  }),
  def({
    id: 'police', name: 'Corvan Interceptor', brand: 'Corvan', cls: 'service', icon: '🚓', mass: 1600, hp: 120,
    axles: [ax(1.43, 0.8, 0.34, 0.24, true, 0), ax(-1.38, 0.8, 0.34, 0.25, false, 1)],
    body: { length: 4.8, width: 1.88, height: 1.46, ground: 0.16, noseH: 0.74, tailH: 0.88, hoodLen: 1.28, hoodH: 0.89, wsRake: 0.72, roofLen: 1.15, rearRake: 0.55, deckLen: 0.86, cabinInset: 0.12, round: 0.45, wedge: 0.25, doors: 4, lamps: 'slit', trim: 'black', extras: ['lightbar', 'pushBar', 'policeLivery'], palette: ['#1f2a44', P.black, P.navy, '#24364f'] },
    engine: { torquePerT: 290, redline: 6800, topKmh: 240, brake: 1.15 },
    handling: { ...H.car, gripF: 1.1, gripR: 1.16, sideF: 1.06, sideR: 1.04, comH: 0.4, stiffness: 1.05, damping: 1.05 },
    seats: 5, sound: 'v8', special: 'siren',
  }),
  def({
    id: 'ambulance', name: 'Pelican Rescue', brand: 'Pelican', cls: 'service', icon: '🚑', mass: 3200, hp: 180,
    axles: [ax(2.05, 0.9, 0.37, 0.24, true, 0), ax(-1.75, 0.9, 0.37, 0.22, false, 1, true)],
    body: { length: 5.9, width: 2.1, height: 2.3, ground: 0.26, noseH: 0.95, tailH: 1.0, hoodLen: 0.85, hoodH: 1.15, wsRake: 0.55, roofLen: 1.1, rearRake: 0.05, deckLen: 3.2, cabinInset: 0.05, round: 0.35, wedge: 0, box: { len: 3.35, h: 2.15, w: 2.2, gap: 0.08, style: 'paint' }, doors: 2, lamps: 'square', trim: 'black', extras: ['lightbar', 'beacons', 'rescueStripe'], palette: [P.white, P.cream, P.butter, P.mint] },
    engine: { torquePerT: 160, redline: 5000, topKmh: 160, brake: 0.9 },
    handling: { ...H.van, comH: 0.85, stiffness: 0.78 },
    seats: 4, sound: 'diesel', special: 'siren', explodes: { radius: 12, impulse: 13 },
  }),
  def({
    id: 'firetruck', name: 'Ferro Blaze', brand: 'Ferro', cls: 'service', icon: '🚒', mass: 14000, hp: 500,
    axles: [ax(3.25, 1.05, 0.52, 0.32, true, 0), ax(-1.85, 1.05, 0.52, 0.3, false, 0.5, true), ax(-3.25, 1.05, 0.52, 0.3, false, 0.5, true)],
    body: { length: 9.5, width: 2.5, height: 3.0, ground: 0.38, noseH: 1.25, tailH: 1.1, hoodLen: 0.3, hoodH: 1.45, wsRake: 0.35, roofLen: 2.1, rearRake: 0.05, deckLen: 6.6, cabinInset: 0.04, round: 0.22, wedge: 0, box: { len: 6.4, h: 2.3, w: 2.5, gap: 0.1, style: 'lockers' }, doors: 4, lamps: 'square', trim: 'chrome', extras: ['lightbar', 'fireLadder', 'monitor', 'sideStripe'], palette: ['#d8352a', '#c8281f', '#e04a2f', P.butter] },
    engine: { torquePerT: 100, redline: 2600, topKmh: 120, brake: 0.85 },
    handling: { ...H.heavy, comH: 1.1, steerMax: 0.55, rollAssist: 0.7 },
    seats: 6, sound: 'diesel', special: 'firetruck', explodes: { radius: 16, impulse: 18 },
  }),
  def({
    id: 'tow', name: 'Bramble Hook', brand: 'Bramble', cls: 'service', icon: '🪝', mass: 4200, hp: 300,
    axles: [ax(2.2, 1.0, 0.45, 0.28, true, 0), ax(-1.7, 1.0, 0.45, 0.26, false, 1, true)],
    body: { length: 6.4, width: 2.3, height: 2.55, ground: 0.35, noseH: 1.15, tailH: 1.05, hoodLen: 1.15, hoodH: 1.4, wsRake: 0.5, roofLen: 1.25, rearRake: 0.05, deckLen: 3.3, cabinInset: 0.06, round: 0.2, wedge: 0, bed: { len: 3.0, h: 0.35 }, doors: 2, lamps: 'square', trim: 'chrome', extras: ['beacon', 'towBoom', 'mudFlaps'], palette: [P.butter, P.orange, P.white, P.red, P.navy] },
    engine: { torquePerT: 165, redline: 3400, topKmh: 140, brake: 0.9 },
    handling: { ...H.heavy, comH: 0.85, stiffness: 0.75 },
    seats: 2, sound: 'diesel', special: 'tow', explodes: { radius: 12, impulse: 14 },
  }),
];
