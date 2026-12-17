import { ax, def, H } from '../fleet/defs/common';
import type { VehicleDef } from '../fleet/types';

/**
 * T5-N08 · the Gridlock Gate tow truck: a heavy 3-axle wrecker with a crane boom (the fleet's tow special: it hooks
 * what you back into). Registered into V01's fleet by the tollgate feature (`ctx.fleet.registerDef`): Spawn ▸
 * "Gate wrecker" and Become `fleet.gatewrecker` come from the fleet like every other vehicle.
 */
export const TOW_DEF: VehicleDef = def({
  id: 'gatewrecker', name: 'Gate wrecker', brand: 'Gridlock Gate', cls: 'service', icon: '🪝', mass: 16000, hp: 650,
  axles: [ax(3.1, 1.15, 0.55, 0.35, true, 0), ax(-1.6, 1.15, 0.55, 0.32, false, 1, true), ax(-3.1, 1.15, 0.55, 0.32, false, 1, true)],
  body: {
    length: 9.4, width: 2.55, height: 3.2, ground: 0.45, noseH: 1.4, tailH: 1.3, hoodLen: 1.3, hoodH: 1.7, wsRake: 0.35, roofLen: 1.4, rearRake: 0.05, deckLen: 5.2,
    cabinInset: 0.06, round: 0.12, wedge: 0, bed: { len: 4.8, h: 0.45 }, doors: 2, lamps: 'square', trim: 'chrome', extras: ['beacon', 'towBoom', 'mudFlaps', 'sideStripe'],
    palette: ['#ffcc33', '#f5a300', '#ff7a6b'],
  },
  engine: { torquePerT: 120, redline: 2600, topKmh: 120, brake: 0.75 },
  handling: { ...H.heavy, comH: 1.0, stiffness: 0.8, rollAssist: 0.7 },
  seats: 2, sound: 'diesel', special: 'tow', explodes: { radius: 13, impulse: 15 },
});
