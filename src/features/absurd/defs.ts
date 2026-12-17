import * as THREE from 'three';
import { box, cyl, cylX, cylZ, extrude, lathe } from '../../world/props/GeoBuilder';
import { buildL0, buildL1 } from '../fleet/gen/build';
import { M, seg, VehGeoBuilder } from '../fleet/gen/VehGeoBuilder';
import { ax, autoDrag, H, PASTEL } from '../fleet/defs/common';
import { PART, type VehicleDef } from '../fleet/types';

/**
 * V07 · Absurd vehicle defs (V01 VehicleDefs, `hidden`: no fleet Spawn / Become entries and never in traffic: V07
 * registers its own `absurd.*` playables and spawnables). Geometry in the VehGeoBuilder layout (paint mask, part bits),
 * model space +Z forward, +X left, origin on the ground under the centre. All designs original.
 */

const PAINT = 0xffffff;
const GLASS = 0x223040;
const DARK = 0x15171a;
const TRIM = 0x2c3036;
const CHROME = 0xc9ced3;
const STEEL = 0x8d939a;
const CREAM = 0xf2eee4;
const HEAD = 0xfff3d9;
const TAIL = 0xe2251f;
const SOOT = 0x0b0b0d;
const LAMP = 0.25;

export const DEF_IDS = {
  sled: 'cometsled',
  jetcar: 'ferrothrust',
  balltruck: 'brambleswing',
  plow: 'lumoplow',
  sofa: 'couchrocket',
} as const;
export type AbsurdCar = keyof typeof DEF_IDS;

// ─────────────────────────────── shared points (model space, unscaled) ───────────────────────────────
/** Comet Sled: the three rocket nozzles (exit planes, pointing −Z). */
export const SLED_NOZZLES: readonly THREE.Vector3[] = [
  new THREE.Vector3(0, 0.78, -2.62),
  new THREE.Vector3(0.3, 0.56, -2.56),
  new THREE.Vector3(-0.3, 0.56, -2.56),
];
/** Comet Sled: the chute canister (the canopy streams behind it). */
export const SLED_CHUTE = new THREE.Vector3(0, 1.05, -2.3);
/** Ferro Thrust: the roof turbojet's nozzle exit (pointing −Z) and its intake. */
export const JET_NOZZLE = new THREE.Vector3(0, 1.98, -1.72);
export const JET_INTAKE = new THREE.Vector3(0, 1.98, 0.62);

// ─────────────────────────────── Comet Sled ───────────────────────────────
function buildSled(lod: 0 | 1): THREE.BufferGeometry {
  const b = new VehGeoBuilder(0, 0);
  const sg = lod ? 8 : 18;
  // fuselage: a lathe along Z (needle nose at +Z), flattened
  const prof = [[0, -2.45], [0.4, -2.45], [0.47, -1.9], [0.5, -0.2], [0.46, 0.9], [0.34, 1.7], [0.16, 2.25], [0.0, 2.55]];
  const fus = lathe(prof, sg).rotateX(Math.PI / 2);
  b.add(fus, PAINT, { paint: 1, part: PART.mid }, M(0, 0.66, 0, 0, 0, 0, 1.3, 0.82, 1));
  // a cream racing stripe over the spine
  b.add(box(0.22, 0.03, 3.6), CREAM, { part: PART.mid }, M(0, 1.07, -0.3));
  // canopy
  const dome = new THREE.SphereGeometry(0.4, sg, lod ? 4 : 8, 0, Math.PI * 2, 0, Math.PI / 2);
  b.add(dome, GLASS, { paint: 0.5, part: PART.glass }, M(0, 1.0, 0.55, 0, 0, 0, 1, 0.75, 2.1));
  dome.dispose();
  // skids + struts (the raycast "wheels" are rollers hidden inside the skid shoes)
  for (const s of [-1, 1]) {
    b.add(box(0.13, 0.2, 4.3), STEEL, { part: PART.misc }, M(s * 0.78, 0.15, -0.1));
    b.add(box(0.13, 0.14, 0.7), STEEL, { part: PART.misc }, M(s * 0.78, 0.33, 2.25, -0.55, 0, 0));
    for (const z of [1.3, -1.5]) b.add(box(1, 1, 1), TRIM, { part: PART.misc }, seg(s * 0.78, 0.24, z, s * 0.42, 0.55, z + 0.15, 0.08, 0.16));
    // canards + rear wings
    b.add(box(0.85, 0.05, 0.42), PAINT, { paint: 1, part: PART.front }, M(s * 0.85, 0.55, 1.35, 0, 0, s * -0.12));
    b.add(box(0.75, 0.06, 0.7), PAINT, { paint: 1, part: PART.rear }, M(s * 0.88, 0.62, -1.9, 0, 0, s * 0.18));
  }
  // tail fin
  const fin = extrude([[-2.45, 0], [-1.25, 0], [-2.05, 0.95], [-2.5, 0.95]], 0.06, 0.01, 1).rotateY(-Math.PI / 2);
  b.add(fin, PAINT, { paint: 1, part: PART.rear }, M(0, 1.02, 0));
  // engine block + three nozzles (bells), dark throats
  b.add(cylZ(0.46, 0.5, sg, 0.5), TRIM, { part: PART.rear }, M(0, 0.66, -2.3, 0, 0, 0, 1.3, 0.82, 1));
  for (const n of SLED_NOZZLES) {
    const r = n.y > 0.7 ? 0.2 : 0.16;
    b.add(cylZ(r, 0.42, sg, r * 0.62), CHROME, { part: PART.rear }, M(n.x, n.y, n.z + 0.2));
    b.add(cylZ(r * 0.86, 0.03, sg), SOOT, { part: PART.rear }, M(n.x, n.y, n.z + 0.005));
  }
  // chute canister on the spine
  b.add(cylZ(0.13, 0.4, lod ? 6 : 10), CREAM, { part: PART.rear }, M(SLED_CHUTE.x, SLED_CHUTE.y, SLED_CHUTE.z));
  // nose lamp + tail lamps
  b.add(box(0.18, 0.06, 0.05), HEAD, { paint: LAMP, part: PART.bumperF }, M(0, 0.6, 2.33));
  for (const s of [-1, 1]) b.add(box(0.14, 0.06, 0.05), TAIL, { paint: LAMP, part: PART.bumperR }, M(s * 0.5, 0.64, -2.36));
  fus.dispose();
  fin.dispose();
  return b.build();
}

/** Sled: drag solved for the rocket alone (thrust = drag × v² at 1,360 km/h: rolling + skid losses take it to ≈ 1,320). */
const SLED_TOP_MS = 1360 / 3.6;

export const SLED_DEF: VehicleDef = {
  id: DEF_IDS.sled, name: 'Comet Sled', brand: 'Halcyon', cls: 'absurd', icon: '🚀', mass: 800, hp: 150,
  axles: [ax(1.75, 0.78, 0.14, 0.1, true, 0.5), ax(-1.65, 0.78, 0.14, 0.1, false, 0.5)],
  body: {
    length: 5.1, width: 1.7, height: 1.25, ground: 0.12, noseH: 0.5, tailH: 0.9, hoodLen: 1.8, hoodH: 0.9, wsRake: 0.6,
    roofLen: 0.8, rearRake: 0.6, deckLen: 1.2, cabinInset: 0.3, round: 0.9, wedge: 0.6, doors: 0, lamps: 'round', trim: 'body',
    palette: [PASTEL.coral, PASTEL.butter, PASTEL.aqua, PASTEL.white, PASTEL.orange],
  },
  // a weak push motor (rolls at walking pace without the rocket); the rocket (Shift) is the V07 special hook
  engine: { torquePerT: 120, redline: 6000, finalDrive: 4, topKmh: 60, drag: 45000 / (SLED_TOP_MS * SLED_TOP_MS) / 0.8, brake: 0.7 },
  handling: { gripF: 0.7, gripR: 0.7, sideF: 0.6, sideR: 0.6, comH: 0.3, steerMax: 0.22, stiffness: 1.3, damping: 1.3, rollAssist: 1.6, rest: 0.18, travel: 0.1 },
  seats: 1, sound: 'jet', special: 'absurd.sled', hidden: true,
  explodes: { radius: 14, impulse: 16 },
  build: buildSled,
};

// ─────────────────────────────── Ferro Thrust (sedan + roof turbojet) ───────────────────────────────
const JET_BASE: VehicleDef = {
  id: 'ferrothrust.base', name: 'Ferro Thrust', brand: 'Ferro', cls: 'sedan', icon: '✈️', mass: 1700, hp: 150,
  axles: [ax(1.42, 0.8, 0.34, 0.24, true, 0), ax(-1.38, 0.8, 0.35, 0.27, false, 1)],
  body: {
    length: 4.75, width: 1.86, height: 1.42, ground: 0.15, noseH: 0.72, tailH: 0.88, hoodLen: 1.3, hoodH: 0.86, wsRake: 0.75, roofLen: 1.1,
    rearRake: 0.6, deckLen: 0.8, cabinInset: 0.13, round: 0.55, wedge: 0.3, doors: 4, lamps: 'slit', trim: 'chrome', extras: ['spoiler', 'raceStripes'],
    palette: [PASTEL.navy, PASTEL.coral, PASTEL.silver, PASTEL.black, PASTEL.aqua],
  },
  engine: { torquePerT: 200, redline: 6400, finalDrive: 4, topKmh: 240, drag: autoDrag(200, 6400, 240), brake: 1.1 },
  handling: { ...H.car, gripF: 1.08, gripR: 1.12, stiffness: 1.05 },
  seats: 4, sound: 'v6',
};

function jetPod(b: VehGeoBuilder, lod: 0 | 1): void {
  const sg = lod ? 8 : 16;
  const y = JET_NOZZLE.y;
  // nacelle: intake lip → body → afterburner can
  const prof = [[0.33, -1.25], [0.36, -0.8], [0.41, 0.2], [0.42, 0.95], [0.38, 1.12], [0.3, 1.14]];
  const nac = lathe(prof, sg).rotateX(Math.PI / 2);
  b.add(nac, CHROME, { part: PART.roof }, M(0, y, -0.55));
  nac.dispose();
  b.add(cylZ(0.3, 0.06, sg), SOOT, { part: PART.roof }, M(0, y, JET_INTAKE.z - 0.02)); // intake throat
  b.add(cyl(0.06, 0.12, 0.08, sg), STEEL, { part: PART.roof }, M(0, y, JET_INTAKE.z - 0.1, Math.PI / 2, 0, 0)); // spinner
  b.add(cylZ(0.3, 0.42, sg, 0.33), TRIM, { part: PART.roof }, M(0, y, JET_NOZZLE.z + 0.2)); // nozzle petals
  b.add(cylZ(0.26, 0.02, sg), SOOT, { part: PART.roof }, M(0, y, JET_NOZZLE.z + 0.01));
  // pylons to the roof rails + a painted fairing band
  for (const s of [-1, 1]) for (const z of [0.15, -0.95]) b.add(box(1, 1, 1), TRIM, { part: PART.roof }, seg(s * 0.62, 1.4, z, s * 0.2, y - 0.25, z, 0.06, 0.24));
  b.add(cylZ(0.43, 0.32, sg), PAINT, { paint: 1, part: PART.roof }, M(0, y, -0.2));
  // a little warning chevron on the can
  b.add(box(0.5, 0.02, 0.18), 0xffd34d, { part: PART.roof }, M(0, y + 0.43, -0.2));
}

function buildJetCar(lod: 0 | 1): THREE.BufferGeometry {
  const base = lod ? buildL1(JET_BASE) : buildL0(JET_BASE);
  const b = new VehGeoBuilder(0, 0);
  b.addRaw(base.geo);
  base.geo.dispose();
  jetPod(b, lod);
  return b.build();
}

/** Jet car top speed: thrust (afterburner) + the wheels ≈ drag × v² at 420 km/h. */
const JET_TOP_MS = 420 / 3.6;

export const JETCAR_DEF: VehicleDef = {
  ...JET_BASE,
  id: DEF_IDS.jetcar, cls: 'absurd',
  engine: { ...JET_BASE.engine, topKmh: 240, drag: 30000 / (JET_TOP_MS * JET_TOP_MS) / 1.7 },
  special: 'absurd.jetcar', hidden: true,
  explodes: { radius: 14, impulse: 16 },
  build: buildJetCar,
};

export const ABSURD_DEFS: VehicleDef[] = [SLED_DEF, JETCAR_DEF];

/** Unused helper kept tiny: an L1 wheel row (cylinders) for custom builds that need baked wheels. */
export function l1Wheels(b: VehGeoBuilder, axles: { z: number; halfTrack: number; radius: number; width: number }[]): void {
  for (const a of axles) for (const s of [-1, 1]) b.add(cylX(a.radius, a.width, 7), 0x1b1d20, { part: PART.misc, ao: false }, M(s * a.halfTrack, a.radius, a.z));
}

export { DARK };
