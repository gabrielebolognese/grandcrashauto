import { ax, def, H, PASTEL as P } from '../fleet/defs/common';
import type { VehicleDef } from '../fleet/types';

/**
 * R06 · extra pursuit vehicles (V01 recipes, registered into the fleet at init: they also show up in Spawn / Become).
 * Original makes: Corvan Warden (pursuit SUV), Corvan Bastion (tactical van, heat 4), Ferro Rampart (armoured
 * ram truck, heat 5). Sirens + light bars through V02's 'siren' special.
 */
export const POLICE_DEFS: VehicleDef[] = [
  def({
    id: 'policesuv', name: 'Corvan Warden', brand: 'Corvan', cls: 'service', icon: '🚓', mass: 2250, hp: 150,
    axles: [ax(1.5, 0.86, 0.4, 0.27, true, 0.5), ax(-1.45, 0.86, 0.4, 0.27, false, 0.5)],
    body: { length: 4.9, width: 1.98, height: 1.86, ground: 0.27, noseH: 1.0, tailH: 1.1, hoodLen: 1.15, hoodH: 1.12, wsRake: 0.55, roofLen: 2.1, rearRake: 0.15, deckLen: 0.05, cabinInset: 0.08, round: 0.2, wedge: 0.05, doors: 5, lamps: 'slit', trim: 'black', extras: ['lightbar', 'pushBar', 'policeLivery'], palette: ['#1f2a44', P.white, P.navy] },
    engine: { torquePerT: 260, redline: 6200, topKmh: 225, brake: 1.1 },
    handling: { ...H.tall, gripF: 1.06, gripR: 1.1, comH: 0.56, rollAssist: 1.2 },
    seats: 5, sound: 'v8', special: 'siren',
  }),
  def({
    id: 'swatvan', name: 'Corvan Bastion', brand: 'Corvan', cls: 'service', icon: '🚐', mass: 4200, hp: 320,
    axles: [ax(1.75, 0.92, 0.42, 0.28, true, 0.5), ax(-1.7, 0.92, 0.42, 0.28, false, 0.5)],
    body: { length: 5.6, width: 2.1, height: 2.45, ground: 0.3, noseH: 1.0, tailH: 1.1, hoodLen: 0.8, hoodH: 1.15, wsRake: 0.55, roofLen: 3.6, rearRake: 0.05, deckLen: 0, cabinInset: 0.04, round: 0.15, wedge: 0, doors: 4, windowRows: 0, lamps: 'square', trim: 'black', extras: ['lightbar', 'bullbar', 'sideStripe', 'roofRack'], palette: [P.black, '#26303f', P.navy] },
    engine: { torquePerT: 190, redline: 5000, topKmh: 185, brake: 1 },
    handling: { ...H.van, comH: 0.75, stiffness: 0.9 },
    seats: 8, sound: 'diesel', special: 'siren', explodes: { radius: 12, impulse: 13 },
  }),
  def({
    id: 'armored', name: 'Ferro Rampart', brand: 'Ferro', cls: 'service', icon: '🛡️', mass: 9800, hp: 700,
    axles: [ax(2.3, 1.05, 0.55, 0.36, true, 0.5), ax(-2.0, 1.05, 0.55, 0.36, false, 0.5, true)],
    body: { length: 6.9, width: 2.45, height: 2.9, ground: 0.45, noseH: 1.35, tailH: 1.3, hoodLen: 1.3, hoodH: 1.6, wsRake: 0.35, roofLen: 1.6, rearRake: 0.05, deckLen: 3.4, cabinInset: 0.04, round: 0.1, wedge: 0, box: { len: 3.6, h: 2.35, w: 2.45, gap: 0.06, style: 'paint' }, doors: 2, lamps: 'square', trim: 'black', extras: ['lightbar', 'bullbar', 'beacons', 'mudFlaps'], palette: ['#2b3140', '#3a4150', P.black] },
    engine: { torquePerT: 140, redline: 3200, topKmh: 160, brake: 0.95 },
    handling: { ...H.heavy, comH: 1.0, rollAssist: 1.4 },
    seats: 6, sound: 'diesel', special: 'siren', explodes: { radius: 16, impulse: 18 },
  }),
];
