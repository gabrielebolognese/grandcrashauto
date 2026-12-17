import { ax, def, H } from '../fleet/defs/common';
import type { VehicleDef } from '../fleet/types';

/**
 * T5-N09 · the two pass vehicles you can Become, registered into V01's fleet (`ctx.fleet.registerDef`): Spawn + Become
 * come from the fleet (ids `fleet.passbus`, `fleet.passlogger`; decision: the fleet's drivable chassis instead of a
 * second vehicle stack under `pass.*`).
 *  - Col Rider: the 12 m yellow mountain bus, top-heavy (roll assist 0.25: it leans and tips in hairpins), a three-tone
 *    alpine horn on H (the pass feature voices it, and the valley answers).
 *  - Timber Mule: a logging truck with 12 logs on its bed held by two chains; special (G / pad SPECIAL / phone r5) cuts
 *    the chains and the logs roll (dynamic bodies, the pass feature).
 */
export const PASS_BUS_DEF: VehicleDef = def({
  id: 'passbus', name: 'Col Rider', brand: 'Verne Alpine', cls: 'bus', icon: '🚌', mass: 13000, hp: 420,
  axles: [ax(3.7, 1.07, 0.52, 0.3, true, 0), ax(-3.5, 1.07, 0.52, 0.3, false, 1, true)],
  body: {
    length: 12, width: 2.55, height: 3.3, ground: 0.4, noseH: 1.0, tailH: 1.1, hoodLen: 0.2, hoodH: 1.15, wsRake: 0.3, roofLen: 11.1, rearRake: 0.15, deckLen: 0,
    cabinInset: 0.03, round: 0.35, wedge: 0, doors: 2, windowRows: 1, lamps: 'round', trim: 'chrome', extras: ['roofRack', 'sideStripe'],
    palette: ['#f5c518', '#f2b705', '#ffd23f'],
  },
  engine: { torquePerT: 105, redline: 2500, topKmh: 95, brake: 0.75 },
  handling: { ...H.heavy, comH: 1.35, steerMax: 0.64, rollAssist: 0.25 },
  seats: 36, sound: 'diesel', special: 'pass.bus', explodes: { radius: 14, impulse: 16 },
});

export const PASS_LOGGER_DEF: VehicleDef = def({
  id: 'passlogger', name: 'Timber Mule', brand: 'Verne Alpine', cls: 'truck', icon: '🪵', mass: 26000, hp: 520,
  axles: [ax(4.4, 1.1, 0.55, 0.38, true, 0.2), ax(-1.4, 1.1, 0.55, 0.38, false, 0.4, true), ax(-3.0, 1.1, 0.55, 0.38, false, 0.4, true)],
  body: {
    length: 11.5, width: 2.5, height: 3.2, ground: 0.55, noseH: 1.3, tailH: 1.2, hoodLen: 1.4, hoodH: 1.9, wsRake: 0.25, roofLen: 1.6, rearRake: 0.1, deckLen: 7.6,
    cabinInset: 0.05, round: 0.15, wedge: 0, bed: { len: 7.4, h: 0.4 }, doors: 2, lamps: 'square', trim: 'black', extras: ['mudFlaps', 'beacon'],
    palette: ['#2e6b3a', '#7a2b1e', '#3a3f4a'],
  },
  engine: { torquePerT: 75, redline: 2300, topKmh: 90, brake: 0.55 },
  handling: { ...H.heavy, comH: 1.15, steerMax: 0.5, rollAssist: 0.6 },
  seats: 2, sound: 'diesel', special: 'pass.logs', explodes: { radius: 13, impulse: 15 },
});
