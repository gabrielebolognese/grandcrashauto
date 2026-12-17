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

/** Sled: drag solved for the rocket alone (thrust = drag × v² at 1,450 km/h: rolling + skid losses take it to ≈ 1,400).
 *  V07-b: 60 kN (ABSURD.sled.thrust) → v(t) = vt·tanh(a0·t / vt), a0 = 75 m/s², vt = 403 m/s → Mach 1 at ≈ 6.8 s. */
const SLED_THRUST = 60000;
const SLED_TOP_MS = 1450 / 3.6;

export const SLED_DEF: VehicleDef = {
  id: DEF_IDS.sled, name: 'Comet Sled', brand: 'Halcyon', cls: 'absurd', icon: '🚀', mass: 800, hp: 150,
  axles: [ax(1.75, 0.78, 0.14, 0.1, true, 0.5), ax(-1.65, 0.78, 0.14, 0.1, false, 0.5)],
  body: {
    length: 5.1, width: 1.7, height: 1.25, ground: 0.12, noseH: 0.5, tailH: 0.9, hoodLen: 1.8, hoodH: 0.9, wsRake: 0.6,
    roofLen: 0.8, rearRake: 0.6, deckLen: 1.2, cabinInset: 0.3, round: 0.9, wedge: 0.6, doors: 0, lamps: 'round', trim: 'body',
    palette: [PASTEL.coral, PASTEL.butter, PASTEL.aqua, PASTEL.white, PASTEL.orange],
  },
  // a weak push motor (rolls at walking pace without the rocket); the rocket (Shift) is the V07 special hook
  engine: { torquePerT: 120, redline: 6000, finalDrive: 4, topKmh: 60, drag: SLED_THRUST / (SLED_TOP_MS * SLED_TOP_MS) / 0.8, brake: 0.7 },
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

// ─────────────────────────────── Bramble Swing (wrecking-ball truck) ───────────────────────────────
/** The boom tip the chain hangs from (model space, in front of the cab). */
export const BALL_TIP = new THREE.Vector3(0, 8.9, 6.9);
const BALL_BASE: VehicleDef = {
  id: 'brambleswing.base', name: 'Bramble Swing', brand: 'Haulwell', cls: 'truck', icon: '🏗️', mass: 16000, hp: 150,
  axles: [ax(3.0, 1.05, 0.52, 0.32, true, 0), ax(-2.0, 1.0, 0.52, 0.3, false, 0.5, true), ax(-3.35, 1.0, 0.52, 0.3, false, 0.5, true)],
  body: {
    length: 8.6, width: 2.5, height: 3.1, ground: 0.45, noseH: 1.3, tailH: 1.3, hoodLen: 0.3, hoodH: 1.45, wsRake: 0.35, roofLen: 1.5,
    rearRake: 0.05, deckLen: 5.7, cabinInset: 0.05, round: 0.15, wedge: 0, bed: { len: 5.4, h: 0.45 }, doors: 2, lamps: 'square', trim: 'black',
    extras: ['beacon', 'mudFlaps'], palette: [PASTEL.butter, PASTEL.orange, PASTEL.coral, PASTEL.mint],
  },
  engine: { torquePerT: 120, redline: 2800, finalDrive: 4, topKmh: 105, drag: autoDrag(120, 2800, 105), brake: 0.85 },
  handling: { ...H.heavy, comH: 0.9, rollAssist: 1.4 },
  seats: 2, sound: 'diesel',
};

function lattice(b: VehGeoBuilder, ax0: number, ay0: number, az0: number, ax1: number, ay1: number, az1: number, w0: number, w1: number, h0: number, h1: number, bays: number, chord: number, lace: number): void {
  // 4 chords: (±w, ±h) at each end, lacing zig-zags on the two sides and the top
  const at = (t: number, sx: number, sy: number): [number, number, number] => {
    const w = w0 + (w1 - w0) * t, h = h0 + (h1 - h0) * t;
    return [ax0 + (ax1 - ax0) * t + sx * w, ay0 + (ay1 - ay0) * t + sy * h, az0 + (az1 - az0) * t];
  };
  for (const sx of [-1, 1]) for (const sy of [-1, 1]) {
    const a = at(0, sx, sy), c = at(1, sx, sy);
    b.add(box(1, 1, 1), PAINT, { paint: 1, part: PART.roof }, seg(a[0], a[1], a[2], c[0], c[1], c[2], chord, chord));
  }
  for (let i = 0; i < bays; i++) {
    const t0 = i / bays, t1 = (i + 1) / bays;
    for (const sx of [-1, 1]) {
      const a = at(t0, sx, i & 1 ? 1 : -1), c = at(t1, sx, i & 1 ? -1 : 1);
      b.add(box(1, 1, 1), CREAM, { part: PART.roof }, seg(a[0], a[1], a[2], c[0], c[1], c[2], lace, lace));
    }
    const a = at(t0, i & 1 ? 1 : -1, 1), c = at(t1, i & 1 ? -1 : 1, 1);
    b.add(box(1, 1, 1), CREAM, { part: PART.roof }, seg(a[0], a[1], a[2], c[0], c[1], c[2], lace, lace));
  }
}

function buildBallTruck(lod: 0 | 1): THREE.BufferGeometry {
  const base = lod ? buildL1(BALL_BASE) : buildL0(BALL_BASE);
  const b = new VehGeoBuilder(0, 0);
  b.addRaw(base.geo);
  base.geo.dispose();
  const T = BALL_TIP;
  // slewing deck + cab on the bed, counterweight at the rear
  b.add(cyl(1.0, 1.1, 0.3, lod ? 8 : 16), TRIM, { part: PART.box }, M(0, 1.55, -1.3));
  b.add(box(2.1, 1.25, 2.0), PAINT, { paint: 1, part: PART.box }, M(0, 2.3, -1.6));
  b.add(box(0.9, 1.0, 1.1), GLASS, { paint: 0.5, part: PART.glass }, M(0.62, 2.45, -0.75));
  b.add(box(2.3, 1.1, 1.0), DARK, { part: PART.box }, M(0, 2.2, -3.4));
  for (let i = 0; i < 5; i++) b.add(box(0.28, 1.12, 0.02), 0xffd34d, { part: PART.box }, M(-0.9 + i * 0.45, 2.2, -3.91, 0, 0, 0.6));
  // the lattice boom from the deck, over the cab, to the tip in front
  if (lod) b.add(box(1, 1, 1), PAINT, { paint: 1, part: PART.roof }, seg(0, 2.4, -1.2, T.x, T.y, T.z, 0.7, 0.55));
  else lattice(b, 0, 2.45, -1.2, T.x, T.y - 0.25, T.z - 0.3, 0.42, 0.18, 0.36, 0.16, 9, 0.11, 0.045);
  // A-frame + pendant cables to the tip, tip sheave + a hook block
  for (const sx of [-1, 1]) b.add(box(1, 1, 1), TRIM, { part: PART.roof }, seg(sx * 0.85, 2.9, -2.6, 0, 5.2, -2.2, 0.12, 0.12));
  for (const sx of [-1, 1]) b.add(box(1, 1, 1), DARK, { part: PART.roof }, seg(0, 5.2, -2.2, sx * 0.12, T.y + 0.15, T.z - 0.25, 0.035, 0.035));
  b.add(cylX(0.32, 0.36, lod ? 8 : 14), STEEL, { part: PART.roof }, M(T.x, T.y + 0.05, T.z));
  b.add(box(0.36, 0.5, 0.36), 0xffd34d, { part: PART.roof }, M(T.x, T.y - 0.35, T.z));
  return b.build();
}

export const BALLTRUCK_DEF: VehicleDef = {
  ...BALL_BASE,
  id: DEF_IDS.balltruck, cls: 'absurd',
  special: 'absurd.balltruck', hidden: true,
  build: buildBallTruck,
};

// ─────────────────────────────── Lumo Plow 30 (hatchback + 30 m V-blade) ───────────────────────────────
/** The blade: apex (model z), half span, wing sweep (rad), height, the moldboard cross-section [forward, y]. */
export const PLOW = {
  apexZ: 3.05, half: 15, sweep: 0.3, y0: 0.06,
  section: [[0.55, 0], [0.42, 0.7], [0.24, 1.5], [0.06, 2.15], [-0.08, 2.5], [-0.32, 2.45], [-0.22, 1.3], [0.2, 0]] as number[][],
};

/** Per wing (side +1 = left / +X, −1 = right): its centre and yaw (the section's forward axis = the wing normal). */
export function plowWing(side: 1 | -1): { cx: number; cz: number; yaw: number; len: number } {
  const len = PLOW.half / Math.cos(PLOW.sweep);
  const cx = (side * PLOW.half) / 2;
  const cz = PLOW.apexZ - (Math.tan(PLOW.sweep) * PLOW.half) / 2;
  return { cx, cz, yaw: side * PLOW.sweep, len: len + 0.4 };
}

const PLOW_BASE: VehicleDef = {
  id: 'lumoplow.base', name: 'Lumo Plow 30', brand: 'Kestrel', cls: 'compact', icon: '🚜', mass: 6000, hp: 150,
  axles: [ax(1.27, 0.8, 0.36, 0.26, true, 0.5), ax(-1.22, 0.8, 0.36, 0.26, false, 0.5)],
  body: {
    length: 3.95, width: 1.8, height: 1.62, ground: 0.24, noseH: 0.78, tailH: 1.0, hoodLen: 0.95, hoodH: 0.92, wsRake: 0.7, roofLen: 1.45,
    rearRake: 0.35, deckLen: 0.05, cabinInset: 0.11, round: 0.65, wedge: 0.1, doors: 5, lamps: 'round', trim: 'black',
    extras: ['roofLights', 'beacon', 'pushBar'], palette: [PASTEL.mint, PASTEL.butter, PASTEL.lilac, PASTEL.coral],
  },
  engine: { torquePerT: 230, redline: 6200, finalDrive: 4, topKmh: 150, drag: autoDrag(230, 6200, 150), brake: 1 },
  handling: { ...H.tall, comH: 0.45, stiffness: 1.4, damping: 1.2, rollAssist: 1.5 },
  seats: 2, sound: 'diesel',
};

export const PLOW_DEF: VehicleDef = {
  ...PLOW_BASE,
  id: DEF_IDS.plow, cls: 'absurd',
  special: 'absurd.plow', hidden: true,
  build(lod) {
    const base = lod ? buildL1(PLOW_BASE) : buildL0(PLOW_BASE);
    const b = new VehGeoBuilder(0, 0);
    b.addRaw(base.geo);
    base.geo.dispose();
    // the push frame on the nose (the blade itself is its own mesh: it lifts)
    for (const sx of [-1, 1]) b.add(box(1, 1, 1), TRIM, { part: PART.bumperF }, seg(sx * 0.55, 0.45, 1.8, sx * 0.9, 0.7, PLOW.apexZ - 0.25, 0.14, 0.14));
    b.add(box(2.2, 0.16, 0.16), TRIM, { part: PART.bumperF }, M(0, 0.6, 2.2));
    return b.build();
  },
};

/** The blade mesh (vertex colours, unit scale, model space at lift 0). */
export function buildBlade(): THREE.BufferGeometry {
  const b = new VehGeoBuilder(0, 0);
  const sec = PLOW.section;
  for (const side of [1, -1] as const) {
    const w = plowWing(side);
    const g = extrude(sec, w.len, 0.02, 1).rotateY(-Math.PI / 2); // section forward → +Z, length along X
    b.add(g, 0xffc83a, { part: PART.misc }, M(w.cx, PLOW.y0, w.cz, 0, w.yaw, 0));
    g.dispose();
    // cutting edge + a hazard band on top + an end plate
    b.add(box(w.len, 0.16, 0.2), 0x2c3036, { part: PART.misc }, M(w.cx, PLOW.y0 + 0.08, w.cz, 0, w.yaw, 0).multiply(M(0, 0, 0.47)));
    for (let i = 0; i < 12; i++) {
      const u = (i / 12 - 0.5) * w.len + w.len / 24;
      b.add(box(w.len / 24, 0.2, 0.26), i & 1 ? 0x1d1f24 : 0xfff4e0, { part: PART.misc }, M(w.cx, PLOW.y0, w.cz, 0, w.yaw, 0).multiply(M(u, 2.4, -0.2)));
    }
    b.add(box(0.08, 2.6, 1.0), 0x2c3036, { part: PART.misc }, M(w.cx, PLOW.y0, w.cz, 0, w.yaw, 0).multiply(M(side * (w.len / 2), 1.25, 0.1)));
    // ribs on the back
    for (let i = 0; i < 6; i++) {
      const u = (i / 5 - 0.5) * (w.len - 1);
      b.add(box(0.1, 2.2, 0.3), 0x8d939a, { part: PART.misc }, M(w.cx, PLOW.y0, w.cz, 0, w.yaw, 0).multiply(M(u, 1.2, -0.38)));
    }
  }
  return b.build();
}

// ─────────────────────────────── Couch Rocket (racing sofa) ───────────────────────────────
/** Seats (feet, model space, facing +Z) of the two couch potatoes; the TV (part bit PART.hood) on its stand in front. */
export const SOFA_SEATS: readonly THREE.Vector3[] = [new THREE.Vector3(0.5, 0.2, -0.02), new THREE.Vector3(-0.5, 0.2, -0.02)];
export const SOFA_TV = { x: 0, y: 1.0, z: 1.02, w: 1.0, h: 0.62, d: 0.1 };
const WOOD = 0x8a5a33;
const FABRIC2 = 0xfff4e0;

function buildSofa(lod: 0 | 1): THREE.BufferGeometry {
  const b = new VehGeoBuilder(0, 0);
  const sg = lod ? 6 : 12;
  // the couch: base, two seat cushions, a reclined back, rolled arms, throw pillows
  b.add(box(2.2, 0.32, 0.95), PAINT, { paint: 1, part: PART.mid }, M(0, 0.3, -0.18));
  for (const sx of [-1, 1]) b.add(box(0.98, 0.2, 0.78), PAINT, { paint: 1, part: PART.mid }, M(sx * 0.5, 0.55, -0.08));
  b.add(box(2.2, 0.72, 0.26), PAINT, { paint: 1, part: PART.roof }, M(0, 0.82, -0.58, -0.16, 0, 0));
  for (const sx of [-1, 1]) {
    b.add(box(0.24, 0.42, 0.95), PAINT, { paint: 1, part: PART.mid }, M(sx * 1.0, 0.62, -0.18));
    b.add(cylZ(0.14, 0.95, sg), PAINT, { paint: 1, part: PART.mid }, M(sx * 1.0, 0.84, -0.18));
  }
  b.add(box(0.42, 0.38, 0.12), FABRIC2, { part: PART.roof }, M(0.62, 0.82, -0.42, -0.3, 0.2, 0.15));
  b.add(box(0.4, 0.36, 0.12), 0xff7a6b, { part: PART.roof }, M(-0.66, 0.8, -0.42, -0.25, -0.25, -0.1));
  // popcorn bowl on the left arm
  b.add(cyl(0.13, 0.08, 0.1, sg), 0xc43d3d, { part: PART.extras }, M(1.0, 1.03, 0.05));
  b.add(new THREE.IcosahedronGeometry(0.12, 0), 0xffe39a, { part: PART.extras, flat: true }, M(1.0, 1.1, 0.05, 0, 0, 0, 1, 0.45, 1));
  // casters
  for (const sx of [-1, 1]) for (const z of [0.25, -0.62]) b.add(cyl(0.05, 0.05, 0.12, 6), DARK, { part: PART.misc }, M(sx * 0.98, 0.16, z));
  // the mower engine bolted on the back + its exhaust and pull-start
  b.add(box(0.52, 0.4, 0.42), 0xc43d3d, { part: PART.rear }, M(0, 0.42, -0.92));
  b.add(cyl(0.16, 0.18, 0.16, sg), TRIM, { part: PART.rear }, M(0, 0.7, -0.92));
  b.add(cyl(0.035, 0.035, 0.5, 6), CHROME, { part: PART.rear }, M(0.2, 0.75, -1.06, 0.25, 0, 0));
  b.add(box(0.12, 0.04, 0.04), DARK, { part: PART.rear }, M(-0.18, 0.66, -1.14));
  // the TV stand + the TV (flies off first in any crash)
  b.add(box(1.1, 0.06, 0.42), WOOD, { part: PART.front }, M(0, 0.62, 1.0));
  for (const sx of [-1, 1]) for (const z of [0.84, 1.16]) b.add(box(0.05, 0.42, 0.05), WOOD, { part: PART.front }, M(sx * 0.5, 0.4, z));
  b.add(box(1, 1, 1), TRIM, { part: PART.front }, seg(0, 0.25, 0.55, 0, 0.6, 0.95, 0.1, 0.1));
  const T = SOFA_TV;
  b.add(box(T.w, T.h, T.d), 0x1d1f24, { part: PART.hood }, M(T.x, T.y, T.z));
  b.add(box(T.w - 0.08, T.h - 0.08, 0.02), 0x2f6fb0, { paint: 0.25, part: PART.hood }, M(T.x, T.y, T.z - 0.06));
  b.add(box(0.3, 0.05, 0.2), 0x1d1f24, { part: PART.hood }, M(T.x, T.y - T.h / 2 - 0.03, T.z));
  return b.build();
}

export const SOFA_DEF: VehicleDef = {
  id: DEF_IDS.sofa, name: 'Couch Rocket', brand: 'Lumo', cls: 'absurd', icon: '🛋️', mass: 280, hp: 150,
  axles: [ax(0.25, 0.98, 0.1, 0.08, true, 0), ax(-0.62, 0.98, 0.1, 0.08, false, 1)],
  body: {
    length: 2.5, width: 2.3, height: 1.25, ground: 0.08, noseH: 0.6, tailH: 0.9, hoodLen: 0.6, hoodH: 0.7, wsRake: 0.2, roofLen: 1.0,
    rearRake: 0.2, deckLen: 0.3, cabinInset: 0.05, round: 0.5, wedge: 0, doors: 0, open: true, lamps: 'round', trim: 'body',
    palette: [PASTEL.lilac, PASTEL.coral, PASTEL.mint, '#6b8f4e', PASTEL.navy, PASTEL.peach],
  },
  engine: { torquePerT: 260, redline: 3800, finalDrive: 4, topKmh: 90, drag: autoDrag(260, 3800, 90), brake: 0.9 },
  handling: { gripF: 0.95, gripR: 0.92, sideF: 0.9, sideR: 0.85, comH: 0.35, steerMax: 0.6, stiffness: 0.5, damping: 0.55, rollAssist: 1.3, rest: 0.32, travel: 0.24 },
  seats: 2, sound: 'small', special: 'absurd.sofa', hidden: true,
  build: buildSofa,
};

export const ABSURD_DEFS: VehicleDef[] = [SLED_DEF, JETCAR_DEF, BALLTRUCK_DEF, PLOW_DEF, SOFA_DEF];

/** Unused helper kept tiny: an L1 wheel row (cylinders) for custom builds that need baked wheels. */
export function l1Wheels(b: VehGeoBuilder, axles: { z: number; halfTrack: number; radius: number; width: number }[]): void {
  for (const a of axles) for (const s of [-1, 1]) b.add(cylX(a.radius, a.width, 7), 0x1b1d20, { part: PART.misc, ao: false }, M(s * a.halfTrack, a.radius, a.z));
}

export { DARK };
