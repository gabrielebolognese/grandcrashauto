import type { AxleDef, BodyRecipe, VehicleDef } from './types';

/**
 * V01 · Starter vehicle defs (original, fictional makes). V02 adds 25+ cars, V03 trucks, V04 machines, V07 absurd toys
 * through `fleet.registerDef`. Numbers: metres, kg; engine.torquePerT = Nm per tonne, drag per tonne (the hero cars'
 * CONFIG.vehicle.models scale), handling.stiffness / damping = multipliers of CONFIG.vehicle.suspension.
 */

const ax = (z: number, halfTrack: number, radius: number, width: number, front: boolean, drive: number, dual = false): AxleDef => ({
  z, halfTrack, radius, width, steer: front ? 1 : 0, drive, handbrake: !front, dual,
});

type Body = Omit<BodyRecipe, 'palette'> & { palette?: string[] };
const CAR_PALETTE = ['#ff7a6b', '#5cc8d6', '#ffe39a', '#f4f4f0', '#b8a6e8', '#2e3a55', '#9ee0c8', '#c43d3d', '#1d1f24', '#8fd0ec', '#d7d0c4', '#4f9a5a'];

function body(b: Body): BodyRecipe {
  return { palette: CAR_PALETTE, ...b };
}

export const STARTER_DEFS: VehicleDef[] = [
  {
    id: 'sedan', name: 'Aurelia Sedan', brand: 'Vellum', cls: 'sedan', icon: '🚘', mass: 1450, hp: 100,
    axles: [ax(1.42, 0.78, 0.33, 0.22, true, 0), ax(-1.38, 0.78, 0.33, 0.22, false, 1)],
    body: body({ length: 4.75, width: 1.84, height: 1.45, ground: 0.17, noseH: 0.74, tailH: 0.86, hoodLen: 1.25, hoodH: 0.88, wsRake: 0.72, roofLen: 1.15, rearRake: 0.55, deckLen: 0.85, cabinInset: 0.12, round: 0.5, wedge: 0.2, doors: 4, lamps: 'slit', trim: 'chrome' }),
    engine: { torquePerT: 215, redline: 6400, finalDrive: 4.1, topKmh: 195, drag: 0.5, brake: 1 },
    handling: { gripF: 1.04, gripR: 1.1, sideF: 1, sideR: 1, comH: 0.42, steerMax: 0.58, stiffness: 0.95, damping: 1 },
    seats: 5, sound: 'v6',
  },
  {
    id: 'taxi', name: 'Aurelia Cab', brand: 'Vellum', cls: 'sedan', icon: '🚕', mass: 1480, hp: 100,
    axles: [ax(1.42, 0.78, 0.33, 0.22, true, 0), ax(-1.38, 0.78, 0.33, 0.22, false, 1)],
    body: body({ length: 4.75, width: 1.84, height: 1.45, ground: 0.17, noseH: 0.74, tailH: 0.86, hoodLen: 1.25, hoodH: 0.88, wsRake: 0.72, roofLen: 1.15, rearRake: 0.55, deckLen: 0.85, cabinInset: 0.12, round: 0.5, wedge: 0.2, doors: 4, lamps: 'slit', trim: 'chrome', extras: ['roofSign', 'checker'], palette: ['#ffd34d', '#ffc83a', '#ffe39a'] }),
    engine: { torquePerT: 215, redline: 6400, finalDrive: 4.1, topKmh: 195, drag: 0.5, brake: 1 },
    handling: { gripF: 1.04, gripR: 1.1, sideF: 1, sideR: 1, comH: 0.42, steerMax: 0.58, stiffness: 0.95, damping: 1 },
    seats: 5, sound: 'v6',
  },
  {
    id: 'hatch', name: 'Pip', brand: 'Kestrel', cls: 'compact', icon: '🚗', mass: 1100, hp: 80,
    axles: [ax(1.27, 0.74, 0.31, 0.2, true, 1), ax(-1.22, 0.74, 0.31, 0.2, false, 0)],
    body: body({ length: 3.95, width: 1.74, height: 1.48, ground: 0.16, noseH: 0.72, tailH: 0.95, hoodLen: 0.95, hoodH: 0.86, wsRake: 0.72, roofLen: 1.45, rearRake: 0.35, deckLen: 0.05, cabinInset: 0.11, round: 0.65, wedge: 0.1, doors: 5, lamps: 'square', trim: 'black' }),
    engine: { torquePerT: 200, redline: 7000, finalDrive: 4.8, topKmh: 180, drag: 0.55, brake: 1 },
    handling: { gripF: 1.06, gripR: 1.12, sideF: 1.04, sideR: 1, comH: 0.4, steerMax: 0.63, stiffness: 1, damping: 1 },
    seats: 4, sound: 'small',
  },
  {
    id: 'wagon', name: 'Fjord Estate', brand: 'Lindqvist', cls: 'wagon', icon: '🚙', mass: 1580, hp: 105,
    axles: [ax(1.45, 0.78, 0.33, 0.22, true, 0.5), ax(-1.45, 0.78, 0.33, 0.22, false, 0.5)],
    body: body({ length: 4.85, width: 1.84, height: 1.5, ground: 0.17, noseH: 0.74, tailH: 0.92, hoodLen: 1.2, hoodH: 0.88, wsRake: 0.7, roofLen: 2.05, rearRake: 0.25, deckLen: 0.05, cabinInset: 0.12, round: 0.4, wedge: 0.1, doors: 5, lamps: 'slit', trim: 'chrome', extras: ['roofRack'] }),
    engine: { torquePerT: 210, redline: 6200, finalDrive: 4.0, topKmh: 190, drag: 0.55, brake: 1 },
    handling: { gripF: 1.02, gripR: 1.08, sideF: 1, sideR: 1, comH: 0.44, steerMax: 0.57, stiffness: 0.92, damping: 1 },
    seats: 5, sound: 'v6',
  },
  {
    id: 'suv', name: 'Oakridge Trail', brand: 'Oakridge', cls: 'suv', icon: '🚙', mass: 2000, hp: 130,
    axles: [ax(1.45, 0.84, 0.38, 0.25, true, 0.45), ax(-1.42, 0.84, 0.38, 0.25, false, 0.55)],
    body: body({ length: 4.7, width: 1.95, height: 1.78, ground: 0.26, noseH: 0.95, tailH: 1.1, hoodLen: 1.15, hoodH: 1.1, wsRake: 0.65, roofLen: 1.95, rearRake: 0.28, deckLen: 0.05, cabinInset: 0.12, round: 0.35, wedge: 0, doors: 5, lamps: 'square', trim: 'black', extras: ['roofRack', 'spareWheel'] }),
    engine: { torquePerT: 220, redline: 6000, finalDrive: 4.3, topKmh: 185, drag: 0.62, brake: 0.95 },
    handling: { gripF: 0.98, gripR: 1.05, sideF: 0.95, sideR: 0.98, comH: 0.52, steerMax: 0.55, stiffness: 0.8, damping: 1.05 },
    seats: 5, sound: 'v6',
  },
  {
    id: 'pickup', name: 'Ridgeback', brand: 'Oakridge', cls: 'pickup', icon: '🛻', mass: 2200, hp: 140,
    axles: [ax(1.7, 0.86, 0.4, 0.26, true, 0.3), ax(-1.6, 0.86, 0.4, 0.26, false, 0.7)],
    body: body({ length: 5.3, width: 1.98, height: 1.85, ground: 0.3, noseH: 1.05, tailH: 1.0, hoodLen: 1.45, hoodH: 1.15, wsRake: 0.6, roofLen: 0.95, rearRake: 0.06, deckLen: 1.95, cabinInset: 0.1, round: 0.2, wedge: 0, bed: { len: 1.9, h: 0.5 }, doors: 4, lamps: 'square', trim: 'chrome', extras: ['bullbar'] }),
    engine: { torquePerT: 230, redline: 5600, finalDrive: 4.0, topKmh: 175, drag: 0.66, brake: 0.95 },
    handling: { gripF: 0.98, gripR: 1.02, sideF: 0.95, sideR: 0.92, comH: 0.55, steerMax: 0.54, stiffness: 0.75, damping: 1.05 },
    seats: 5, sound: 'v8',
  },
  {
    id: 'sports', name: 'Stiletto', brand: 'Ferro', cls: 'sports', icon: '🏎️', mass: 1350, hp: 90,
    axles: [ax(1.38, 0.82, 0.33, 0.26, true, 0), ax(-1.32, 0.82, 0.34, 0.28, false, 1)],
    body: body({ length: 4.45, width: 1.92, height: 1.18, ground: 0.12, noseH: 0.66, tailH: 0.92, hoodLen: 1.35, hoodH: 0.8, wsRake: 0.85, roofLen: 0.7, rearRake: 0.9, deckLen: 0.4, cabinInset: 0.17, round: 0.75, wedge: 0.6, doors: 2, lamps: 'slit', trim: 'black', extras: ['spoiler'] }),
    engine: { torquePerT: 330, redline: 7800, finalDrive: 4.4, topKmh: 260, drag: 0.42, brake: 1.15, turbo: 0.15 },
    handling: { gripF: 1.16, gripR: 1.24, sideF: 1.12, sideR: 1.1, comH: 0.36, steerMax: 0.6, stiffness: 1.15, damping: 1.08 },
    seats: 2, sound: 'v8',
  },
  {
    id: 'micro', name: 'Bubbl', brand: 'Kestrel', cls: 'micro', icon: '🚗', mass: 800, hp: 60,
    axles: [ax(0.9, 0.66, 0.27, 0.17, true, 0), ax(-0.88, 0.66, 0.27, 0.17, false, 1)],
    body: body({ length: 2.7, width: 1.55, height: 1.52, ground: 0.14, noseH: 0.68, tailH: 0.9, hoodLen: 0.35, hoodH: 0.78, wsRake: 0.65, roofLen: 1.05, rearRake: 0.25, deckLen: 0.05, cabinInset: 0.1, round: 0.9, wedge: 0, doors: 2, lamps: 'round', trim: 'body' }),
    engine: { torquePerT: 160, redline: 7200, finalDrive: 5.2, topKmh: 140, drag: 0.6, brake: 1 },
    handling: { gripF: 1.04, gripR: 1.08, sideF: 1.05, sideR: 1.0, comH: 0.42, steerMax: 0.66, stiffness: 1, damping: 1 },
    seats: 2, sound: 'small',
  },
  {
    id: 'van', name: 'Porter', brand: 'Haulwell', cls: 'van', icon: '🚐', mass: 2300, hp: 150,
    axles: [ax(1.65, 0.86, 0.36, 0.24, true, 1), ax(-1.6, 0.86, 0.36, 0.24, false, 0)],
    body: body({ length: 5.2, width: 2.0, height: 2.3, ground: 0.22, noseH: 0.9, tailH: 1.05, hoodLen: 0.6, hoodH: 1.05, wsRake: 0.7, roofLen: 3.65, rearRake: 0.05, deckLen: 0, cabinInset: 0.04, round: 0.35, wedge: 0, doors: 4, windowRows: 0, lamps: 'square', trim: 'black' }),
    engine: { torquePerT: 175, redline: 5200, finalDrive: 4.3, topKmh: 160, drag: 0.8, brake: 0.9 },
    handling: { gripF: 0.98, gripR: 1.0, sideF: 0.95, sideR: 0.95, comH: 0.7, steerMax: 0.55, stiffness: 0.8, damping: 1.1 },
    seats: 3, sound: 'diesel',
  },
  {
    id: 'bus', name: 'Metro 12', brand: 'Civica', cls: 'bus', icon: '🚌', mass: 12000, hp: 400,
    axles: [ax(3.55, 1.07, 0.5, 0.3, true, 0), ax(-3.35, 1.07, 0.5, 0.28, false, 1, true)],
    body: body({ length: 12, width: 2.55, height: 3.15, ground: 0.35, noseH: 1.0, tailH: 1.1, hoodLen: 0.15, hoodH: 1.1, wsRake: 0.25, roofLen: 11.3, rearRake: 0.1, deckLen: 0, cabinInset: 0.03, round: 0.25, wedge: 0, doors: 2, windowRows: 1, lamps: 'square', trim: 'black', extras: ['acPod'], palette: ['#ff7a6b', '#5cc8d6', '#ffe39a', '#9ee0c8', '#f4f4f0', '#b8a6e8'] }),
    engine: { torquePerT: 120, redline: 2600, finalDrive: 5.4, topKmh: 100, drag: 0.9, brake: 0.8 },
    handling: { gripF: 0.95, gripR: 0.98, sideF: 0.9, sideR: 0.92, comH: 0.9, steerMax: 0.6, stiffness: 0.7, damping: 1.2 },
    seats: 40, sound: 'diesel', explodes: { radius: 14, impulse: 16 },
  },
  {
    id: 'boxtruck', name: 'Haulwell 7.5', brand: 'Haulwell', cls: 'truck', icon: '🚚', mass: 7500, hp: 300,
    axles: [ax(2.55, 1.0, 0.46, 0.3, true, 0), ax(-2.0, 1.0, 0.46, 0.28, false, 1, true)],
    body: body({ length: 7.4, width: 2.35, height: 2.9, ground: 0.4, noseH: 1.2, tailH: 1.0, hoodLen: 0.25, hoodH: 1.35, wsRake: 0.35, roofLen: 1.35, rearRake: 0.05, deckLen: 5.2, cabinInset: 0.05, round: 0.15, wedge: 0, box: { len: 5.0, h: 2.45, w: 2.45, gap: 0.12 }, doors: 2, lamps: 'square', trim: 'black', extras: ['beacon'], palette: ['#f4f4f0', '#ff7a6b', '#5cc8d6', '#ffe39a', '#2e3a55'] }),
    engine: { torquePerT: 130, redline: 2800, finalDrive: 5.0, topKmh: 110, drag: 0.85, brake: 0.8 },
    handling: { gripF: 0.95, gripR: 0.98, sideF: 0.9, sideR: 0.92, comH: 0.95, steerMax: 0.55, stiffness: 0.7, damping: 1.2 },
    seats: 2, sound: 'diesel', explodes: { radius: 13, impulse: 15 },
  },
];

/** Classes grouped for the Spawn menu. */
export function spawnGroup(d: VehicleDef): string {
  if (d.cls === 'machine') return 'Machines'; // V04
  if (d.cls === 'bus' || d.cls === 'truck' || d.cls === 'trailer') return 'Big';
  if (d.cls === 'offroad' && d.body.length > 5.5) return 'Big';
  if (d.cls === 'service') return 'Service';
  return 'Cars';
}

/** Become group: buses, trucks, the fire truck, the monster truck, the 6×6 and the tow truck drive as 'Trucks'. */
export function becomeGroup(d: VehicleDef): 'Trucks' | 'Cars' {
  const big = d.cls === 'bus' || d.cls === 'truck' || d.cls === 'trailer' || d.cls === 'machine';
  return big || d.cls === 'offroad' || d.id === 'firetruck' || d.id === 'tow' ? 'Trucks' : 'Cars';
}
