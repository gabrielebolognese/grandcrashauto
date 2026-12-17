import { ax, def, H } from '../fleet/defs/common';
import type { VehicleDef } from '../fleet/types';

/**
 * T5-N06 · the girder carrier: a 32 m self-propelled 7-axle transporter (all axles steer a little) whose brakes are
 * mostly theoretical. Registered into V01's fleet (`ctx.fleet.registerDef`) by the works feature: it gets Spawn ▸
 * "Girder carrier" and Become (`fleet.girdercarrier`) from the fleet like every other vehicle.
 */
export const CARRIER_DEF: VehicleDef = def({
  id: 'girdercarrier', name: 'Girder carrier', brand: 'Viaduct Works', cls: 'truck', icon: '🏗️', mass: 42000, hp: 700,
  axles: [
    ax(13.5, 1.9, 0.55, 0.45, true, 0.15, false, 1),
    ax(9.6, 1.9, 0.55, 0.45, true, 0.15, false, 0.7),
    ax(5.7, 1.9, 0.55, 0.45, false, 0.15, true, 0.35),
    ax(1.8, 1.9, 0.55, 0.45, false, 0.15, true, 0),
    ax(-2.1, 1.9, 0.55, 0.45, false, 0.15, true, -0.1),
    ax(-6, 1.9, 0.55, 0.45, false, 0.15, true, -0.25),
    ax(-9.9, 1.9, 0.55, 0.45, false, 0.1, true, -0.4),
  ],
  body: {
    length: 32, width: 4.6, height: 3.6, ground: 0.7, noseH: 1.6, tailH: 1.5, hoodLen: 0.4, hoodH: 2.4, wsRake: 0.3, roofLen: 2.2, rearRake: 0.1, deckLen: 28.5,
    cabinInset: 0.05, round: 0.08, wedge: 0, bed: { len: 28, h: 0.5 }, doors: 2, lamps: 'square', trim: 'black', extras: ['beacon', 'sideStripe', 'mudFlaps'],
    palette: ['#f2b21a', '#f5a300', '#ffcc33'],
  },
  engine: { torquePerT: 70, redline: 2300, topKmh: 60, brake: 0.18 },
  handling: { ...H.heavy, comH: 1.1, steerMax: 0.42, rollAssist: 0.8 },
  seats: 2, sound: 'diesel', explodes: { radius: 14, impulse: 15 },
});
