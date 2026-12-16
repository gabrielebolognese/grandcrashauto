import * as THREE from 'three';
import type { PlaneTypeId } from '../types';
import { curve, plin, rgb, type Curve, type RGB, v3 } from './builder';
import type { FusLivery, FusProfile, FusRect } from './fuselage';
import type { GearDef } from './gear';
import type { WindowLayout } from './material';
import { atlasRegion } from './atlas';

/**
 * The four original planes, as data. Design frame: nose +Z, LEFT wing +X, y up; the assembler moves the origin to
 * the centre of mass afterwards. Lengths in metres.
 */

export interface WingDef {
  x0: number; // root station (inside the fuselage)
  x1: number; // tip
  le: Curve; // x → z of the leading edge
  chord: Curve;
  y: Curve; // x → height of the chord line (dihedral)
  thick: Curve;
  camber: number;
  breaks: number[]; // segment boundaries (x)
  extraX?: number[];
  flaps: { x0: number; x1: number; uh: number }[];
  aileron: { x0: number; x1: number; uh: number } | null;
  winglet?: { h: number; cant: number; sweep: number; tipChord: number };
  tipColor?: RGB;
}

export interface FinDef {
  y0: number;
  y1: number;
  le: Curve; // y → z
  chord: Curve;
  thick: number;
  rudder: { y0: number; y1: number; uh: number };
}

export interface FanDef {
  kind: 'fan';
  front: THREE.Vector3; // intake lip centre (left engines; right ones mirrored by the list)
  length: number;
  rMax: number;
  rLip: number;
  rFan: number;
  blades: number;
  mount: string;
  pylon: 'wing' | 'side';
  pylonTop?: number; // wing underside y at the pylon (wing pylons)
  pylonBack?: number; // z where the pylon meets the wing trailing area
}

export interface PropDef {
  kind: 'prop';
  front: THREE.Vector3; // prop disc centre
  spinnerR: number;
  spinnerLen: number;
  bladeLen: number;
  bladeChord: number;
  blades: number;
  mount: string;
}

/** P01 · buried jet engine: the nozzle can (part engineN) bolted to the fuselage end; the engine itself is inside. */
export interface JetDef {
  kind: 'jet';
  front: THREE.Vector3; // can front centre, where it meets the fuselage (left engines; listed per engine)
  length: number; // can length (aft)
  rFront: number; // radius at the fuselage
  rNozzle: number; // exit radius
  mount: string; // part it hangs on (joint `${mount}|engineN`)
  serrated?: boolean; // sawtooth (stealth) nozzle lip
}

/** P01 · intake duct mouth on the fuselage side (or chin), dark inside; mirrored to the right side if `mirror`. */
export interface IntakeDef {
  part: string;
  zMouth: number; // lip z (front)
  zEnd: number; // where the duct fairs into the body (aft)
  x: number; // mouth centre x (left side)
  y: number;
  hw: number; // mouth half-width / half-height
  hh: number;
  mirror: boolean;
  color: RGB;
}

/** P01 · twin fins canted outward (Hammerhead): root at ±x, leaning out by cantDeg. Parts finL (+X) and finR. */
export interface CantedFinDef extends FinDef {
  x: number;
  cantDeg: number;
}

/** P01 · fighter extras: ejection seat, spine speed brake, tail hook, wingtip rails, AB glow colour. */
export interface JetExtras {
  seat: THREE.Vector3; // seat pan centre (design space)
  speedBrake: { part: string; z0: number; z1: number; theta: number }; // spine panel (θ half-width, rad)
  hook: { part: string; pivot: THREE.Vector3; length: number };
  rails?: { x: number; z0: number; z1: number; y: number }; // wingtip missile rails (Viper)
  bays?: { z0: number; z1: number; theta: number }; // internal weapon bay doors (Wraith), painted on the belly
}

export interface CockpitDef {
  eye: THREE.Vector3;
  dashZ: number; // face of the instrument panel
  dashTop: number; // glareshield top
  floorY: number;
  zFront: number; // forward closure of the cockpit shell
  seatX: number;
  glass: boolean; // glass cockpit (jets) vs analogue gauges (prop)
  panelW: number; // instrument face width
  /** P01 fighters: one seat on the centreline, a centre stick, side throttle, no overhead panel. */
  single?: boolean;
}

export interface Design {
  type: PlaneTypeId;
  name: string;
  livery: string;
  description: string;
  length: number;
  span: number;
  height: number;
  profile: FusProfile;
  liv: FusLivery;
  cuts: [number, number, number, number, number];
  ring: [number, number, number];
  step: [number, number, number];
  win: WindowLayout | null;
  wing: WingDef;
  tailplane: WingDef;
  /** null: no centre fin (twin canted fins in `fins`, or a V-tail made of the tailplanes). */
  fin: FinDef | null;
  tTail: boolean;
  /** P01: twin canted fins (parts finL / finR). */
  fins?: CantedFinDef;
  /** P01: the tailplanes are a V-tail (ruddervators): they move as elevators AND rudders, and act as the fin. */
  vtail?: boolean;
  intakes?: IntakeDef[];
  jet?: JetExtras;
  /** P06: a belly bomb bay on fuselageCenter: two clamshell doors (SurfRole 'bay', hinged at their outer edges),
   * z range + half-angle from the keel (θ = π is the bottom), and a dark well painted under them. */
  bay?: { z0: number; z1: number; theta: number };
  fairing?: { z0: number; z1: number; w: number; yTop: number; yBot: number };
  engines: (FanDef | PropDef | JetDef)[];
  gear: GearDef[];
  struts?: { from: THREE.Vector3; to: THREE.Vector3; r: number };
  colors: {
    wingTop: RGB;
    wingBottom: RGB;
    wingLE: RGB;
    flap: RGB;
    tail: RGB;
    nacelle: RGB;
    nacelleLip?: RGB;
    pylon: RGB;
    gearDoor: RGB;
    belly: RGB;
    tailEnd: RGB;
    interior: { wall: RGB; ceiling: RGB; floor: RGB; seat: RGB; seatAccent: RGB };
  };
  weights: Record<string, number>;
  fuelFrac: Record<string, number>;
  cockpit: CockpitDef;
  /** Small cabin seen from the cockpit (prop): cabin interiors always shown, bulkhead behind the rear seats. */
  openCabin?: boolean;
  floorY: number;
  upperFloorY?: number;
  seatPitch: number;
  seatsAbreast: number[]; // seat block sizes (e.g. [3, 3])
  lightSize: number;
  doorL1: number; // z of the boarding door (left side)
  ground: number; // y of the ground with the gear down
}

const C = {
  white: rgb(0xfbfbfa),
  pearl: rgb(0xf7f5f2),
  cream: rgb(0xfff4e0),
  coral: rgb(0xff7a6b),
  coralDeep: rgb(0xf0645a),
  aqua: rgb(0x5cc8d6),
  aquaDeep: rgb(0x2fa9bb),
  mint: rgb(0x9ee0c8),
  butter: rgb(0xffe39a),
  lilac: rgb(0xb8a6e8),
  gold: rgb(0xe8c870),
  lgrey: rgb(0xd6dade),
  mgrey: rgb(0xb5bbc2),
  wingGrey: rgb(0xc9cfd6),
  belly: rgb(0xc9c3e0),
  dark: rgb(0x3a3f47),
};

const uv = (t: PlaneTypeId, w: 'title' | 'reg') => {
  const r = atlasRegion(t, w);
  return { u0: r.u0, v0: r.v0, u1: r.u1, v1: r.v1 };
};

// ------------------------------------------------------------------------------------------------ light prop plane
function propDesign(): Design {
  const profile: FusProfile = {
    zTail: -3.9,
    zNose: 3.56,
    w: curve([[-3.9, 0.07], [-3.0, 0.19], [-1.8, 0.35], [-0.6, 0.51], [0.2, 0.56], [2.3, 0.56], [2.75, 0.52], [3.2, 0.42], [3.56, 0.27]]),
    yTop: curve([[-3.9, 0.29], [-2.5, 0.37], [-1.0, 0.58], [-0.15, 0.8], [0.2, 0.84], [1.6, 0.84], [1.85, 0.79], [2.2, 0.6], [2.48, 0.45], [3.0, 0.33], [3.56, 0.19]]),
    yBot: curve([[-3.9, 0.14], [-2.8, -0.04], [-1.4, -0.34], [-0.3, -0.6], [0.4, -0.66], [2.4, -0.66], [3.05, -0.57], [3.56, -0.37]]),
    n: curve([[-3.9, 2.4], [-1.5, 2.8], [0, 3.0], [2.5, 3.0], [3.56, 2.3]]),
  };
  const b0 = curve([[-3.9, 0.32], [-2.2, -0.04], [-0.5, -0.12], [3.6, -0.12]]);
  const rects: FusRect[] = [
    { z0: 1.68, z1: 2.5, t0: 0, t1: 1.02, kind: 'glass' },
    { z0: 1.05, z1: 1.6, t0: 0.66, t1: 1.38, kind: 'glass' },
    { z0: 0.08, z1: 0.92, t0: 0.66, t1: 1.3, kind: 'glass' },
    { z0: -2.35, z1: -1.0, t0: 0.78, t1: 1.36, kind: 'uv', uv: uv('prop', 'reg') },
    { z0: 2.52, z1: 3.42, t0: 1.06, t1: 1.34, kind: 'uv', uv: uv('prop', 'title') },
  ];
  const liv: FusLivery = { bounds: [b0, (z) => b0(z) - 0.08], colors: [C.cream, C.coral, C.mint], rects };
  return {
    type: 'prop', name: 'Saltwing S2', livery: 'Coastline Flying Club', description: 'Two-seat high-wing trainer',
    length: 8, span: 11, height: 2.7,
    profile, liv,
    cuts: [2.56, 1.55, 1.15, -0.45, -2.0],
    ring: [40, 18, 8], step: [0.16, 0.42, 1.4],
    win: null,
    wing: {
      x0: 0, x1: 5.45,
      le: plin([[0, 1.45], [2.7, 1.45], [5.45, 1.33]]),
      chord: plin([[0, 1.5], [2.7, 1.5], [5.45, 1.15]]),
      y: plin([[0, 0.9], [5.45, 1.02]]),
      thick: plin([[0, 0.15], [5.45, 0.12]]),
      camber: 0.035,
      breaks: [2.7],
      flaps: [{ x0: 0.62, x1: 2.6, uh: 0.72 }],
      aileron: { x0: 2.85, x1: 5.0, uh: 0.72 },
      tipColor: C.coral,
    },
    tailplane: {
      x0: 0.08, x1: 1.75,
      le: plin([[0, -3.0], [1.75, -3.12]]),
      chord: plin([[0, 0.85], [1.75, 0.58]]),
      y: plin([[0, 0.14], [1.75, 0.14]]),
      thick: plin([[0, 0.1], [1.75, 0.09]]),
      camber: 0,
      breaks: [],
      flaps: [],
      aileron: { x0: 0.18, x1: 1.68, uh: 0.62 },
      tipColor: C.coral,
    },
    fin: { y0: 0.12, y1: 1.27, le: plin([[0.12, -2.72], [1.27, -3.25]]), chord: plin([[0.12, 1.18], [1.27, 0.64]]), thick: 0.1, rudder: { y0: 0.2, y1: 1.2, uh: 0.6 } },
    tTail: false,
    engines: [{ kind: 'prop', front: v3(0, -0.02, 3.62), spinnerR: 0.21, spinnerLen: 0.42, bladeLen: 0.72, bladeChord: 0.15, blades: 2, mount: 'nose' }],
    gear: [
      { name: 'gearNose', mount: 'nose', top: v3(0, -0.4, 3.05), wheel: v3(0, -1.2, 3.12), wheelR: 0.2, wheelW: 0.12, layout: 'single', strutR: 0.035, steerable: true, pant: C.coral },
      { name: 'gearL', mount: 'fuselageCenter', top: v3(0.32, -0.6, 0.42), wheel: v3(1.18, -1.17, 0.42), wheelR: 0.25, wheelW: 0.14, layout: 'single', strutR: 0.03, steerable: false, pant: C.coral, spring: true },
      { name: 'gearR', mount: 'fuselageCenter', top: v3(-0.32, -0.6, 0.42), wheel: v3(-1.18, -1.17, 0.42), wheelR: 0.25, wheelW: 0.14, layout: 'single', strutR: 0.03, steerable: false, pant: C.coral, spring: true },
    ],
    struts: { from: v3(0.5, -0.42, 0.95), to: v3(2.55, 0.86, 1.08), r: 0.04 },
    colors: {
      wingTop: C.cream, wingBottom: rgb(0xf2e8d6), wingLE: C.cream, flap: C.cream, tail: C.cream, nacelle: C.mint,
      pylon: C.cream, gearDoor: C.cream, belly: C.mint, tailEnd: C.cream,
      interior: { wall: rgb(0x8c8a86), ceiling: rgb(0xd8d2c8), floor: rgb(0x3b3d44), seat: rgb(0x355c7a), seatAccent: rgb(0x9ee0c8) },
    },
    weights: {
      nose: 4, cockpit: 14, fuselageFwd: 5, fuselageCenter: 11, fuselageRear: 6, tailCone: 3, fin: 1.5, tailplaneL: 1.4, tailplaneR: 1.4,
      wingL1: 7, wingR1: 7, wingL2: 4, wingR2: 4, strutL: 0.8, strutR: 0.8, engine1: 18, gearNose: 2, gearL: 2.5, gearR: 2.5,
    },
    fuelFrac: { wingL1: 0.4, wingR1: 0.4, wingL2: 0.1, wingR2: 0.1 },
    cockpit: { eye: v3(0, 0.56, 1.72), dashZ: 2.2, dashTop: 0.42, floorY: -0.45, zFront: 2.43, seatX: 0.27, glass: false, panelW: 0.9 },
    openCabin: true,
    floorY: -0.45,
    seatPitch: 0.9,
    seatsAbreast: [1, 1],
    lightSize: 0.22,
    doorL1: 1.4,
    ground: -1.45,
  };
}

// ------------------------------------------------------------------------------------------------ business jet
function bizjetDesign(): Design {
  const profile: FusProfile = {
    zTail: -8.2,
    zNose: 8.8,
    w: curve([[-8.2, 0.15], [-7.3, 0.35], [-6, 0.61], [-4.5, 0.86], [-3, 0.97], [-2, 0.98], [5.4, 0.98], [6.4, 0.92], [7.3, 0.74], [8.0, 0.48], [8.5, 0.25], [8.8, 0]]),
    yTop: curve([[-8.2, 0.52], [-7, 0.69], [-5.5, 0.9], [-4, 1.03], [-3, 1.08], [5.2, 1.08], [5.85, 1.03], [6.45, 0.88], [7.05, 0.64], [7.7, 0.4], [8.3, 0.17], [8.65, 0.03], [8.8, -0.08]]),
    yBot: curve([[-8.2, 0.2], [-7.4, -0.04], [-6, -0.44], [-4.5, -0.8], [-3, -0.92], [5.5, -0.92], [6.6, -0.86], [7.5, -0.67], [8.2, -0.41], [8.6, -0.21], [8.8, -0.08]]),
    n: curve([[-8.2, 2.0], [-4, 2.15], [6, 2.15], [8.8, 2.0]]),
  };
  const b0 = curve([[-8.2, 0.6], [-6.5, 0.35], [-4, -0.12], [-1, -0.44], [4, -0.55], [8.8, -0.55]]);
  const rects: FusRect[] = [
    { z0: 6.3, z1: 7.6, t0: 0.02, t1: 0.56, kind: 'glass' },
    { z0: 5.78, z1: 6.75, t0: 0.64, t1: 1.03, kind: 'glass' },
    { z0: 5.28, z1: 5.72, t0: 0.68, t1: 0.99, kind: 'glass' },
    { z0: 0.9, z1: 3.55, t0: 0.69, t1: 1.03, kind: 'uv', uv: uv('bizjet', 'title') },
    { z0: -7.75, z1: -6.55, t0: 1.28, t1: 1.72, kind: 'uv', uv: uv('bizjet', 'reg') },
  ];
  const liv: FusLivery = { bounds: [b0, (z) => b0(z) - 0.055], colors: [C.pearl, C.gold, C.lilac], rects };
  return {
    type: 'bizjet', name: 'Swiftlet 7', livery: 'Palmhaven Jet Charter', description: 'Twin rear-engine business jet',
    length: 18, span: 16, height: 5.5,
    profile, liv,
    cuts: [7.75, 5.0, 1.95, -1.7, -5.3],
    ring: [44, 20, 10], step: [0.3, 0.8, 2.4],
    win: { pitch: 0.95, halfW: 0.17, halfH: 0.22, corner: 0.16, rows: [{ y: 0.17, sMin: -3.85, sMax: 3.3 }], doors: [{ s: 4.45, y: -0.1, halfW: 0.38, halfH: 0.72 }] },
    wing: {
      x0: 0.4, x1: 7.85,
      le: plin([[0, 2.05], [7.85, 2.05 - 7.85 * 0.47]]),
      chord: plin([[0, 3.45], [7.85, 1.0]]),
      y: plin([[0, -0.62], [7.85, -0.2]]),
      thick: plin([[0, 0.13], [7.85, 0.1]]),
      camber: 0.02,
      breaks: [4.4],
      flaps: [{ x0: 1.1, x1: 4.3, uh: 0.72 }],
      aileron: { x0: 4.7, x1: 7.2, uh: 0.74 },
      winglet: { h: 1.15, cant: 0.22, sweep: 0.75, tipChord: 0.42 },
      tipColor: C.lilac,
    },
    tailplane: {
      x0: 0, x1: 2.95,
      le: plin([[0, -7.12], [2.95, -7.12 - 2.95 * 0.5]]),
      chord: plin([[0, 1.4], [2.95, 0.72]]),
      y: plin([[0, 3.6], [2.95, 3.52]]),
      thick: plin([[0, 0.1], [2.95, 0.09]]),
      camber: 0,
      breaks: [],
      flaps: [],
      aileron: { x0: 0.3, x1: 2.85, uh: 0.66 },
      tipColor: C.lilac,
    },
    fin: { y0: 0.65, y1: 3.62, le: plin([[0.65, -4.72], [3.62, -4.72 - 2.97 * 0.86]]), chord: plin([[0.65, 2.85], [3.62, 1.5]]), thick: 0.12, rudder: { y0: 1.0, y1: 3.4, uh: 0.68 } },
    tTail: true,
    fairing: { z0: 2.4, z1: -2.2, w: 1.06, yTop: -0.35, yBot: -1.02 },
    engines: [
      { kind: 'fan', front: v3(1.62, 0.44, -3.72), length: 2.7, rMax: 0.5, rLip: 0.44, rFan: 0.4, blades: 18, mount: 'fuselageRear', pylon: 'side' },
      { kind: 'fan', front: v3(-1.62, 0.44, -3.72), length: 2.7, rMax: 0.5, rLip: 0.44, rFan: 0.4, blades: 18, mount: 'fuselageRear', pylon: 'side' },
    ],
    gear: [
      { name: 'gearNose', mount: 'cockpit', top: v3(0, -0.72, 6.95), wheel: v3(0, -1.47, 6.95), wheelR: 0.24, wheelW: 0.13, layout: 'twin', track: 0.3, strutR: 0.05, steerable: true, retractAxis: v3(-1, 0, 0), retractAngle: 1.75, door: C.pearl },
      { name: 'gearL', mount: 'fuselageCenter', top: v3(1.45, -0.62, -0.55), wheel: v3(1.45, -1.38, -0.55), wheelR: 0.33, wheelW: 0.18, layout: 'single', strutR: 0.065, steerable: false, retractAxis: v3(0, 0, -1), retractAngle: 1.6, door: C.lilac },
      { name: 'gearR', mount: 'fuselageCenter', top: v3(-1.45, -0.62, -0.55), wheel: v3(-1.45, -1.38, -0.55), wheelR: 0.33, wheelW: 0.18, layout: 'single', strutR: 0.065, steerable: false, retractAxis: v3(0, 0, 1), retractAngle: 1.6, door: C.lilac },
    ],
    colors: {
      wingTop: C.pearl, wingBottom: rgb(0xe9e7ee), wingLE: rgb(0xc8ccd2), flap: C.pearl, tail: C.pearl, nacelle: C.pearl, nacelleLip: rgb(0xc9cdd3),
      pylon: C.pearl, gearDoor: C.lilac, belly: C.lilac, tailEnd: rgb(0x8d8f96),
      interior: { wall: rgb(0xe8e0d2), ceiling: rgb(0xf3eee6), floor: rgb(0x6b5a4a), seat: rgb(0xd9c8a8), seatAccent: rgb(0xb8a6e8) },
    },
    weights: {
      nose: 2, cockpit: 8, fuselageFwd: 10, fuselageCenter: 14, fuselageRear: 11, tailCone: 3, fin: 2.6, tailplaneL: 1, tailplaneR: 1,
      wingL1: 8, wingR1: 8, wingL2: 3.5, wingR2: 3.5, engine1: 7, engine2: 7, gearNose: 0.8, gearL: 2, gearR: 2,
    },
    fuelFrac: { fuselageCenter: 0.3, wingL1: 0.28, wingR1: 0.28, wingL2: 0.07, wingR2: 0.07 },
    cockpit: { eye: v3(0, 0.66, 5.6), dashZ: 6.25, dashTop: 0.36, floorY: -0.5, zFront: 6.75, seatX: 0.42, glass: true, panelW: 1.2 },
    floorY: -0.55,
    seatPitch: 1.25,
    seatsAbreast: [1, 1],
    lightSize: 0.32,
    doorL1: 4.45,
    ground: -1.85,
  };
}

// ------------------------------------------------------------------------------------------------ narrow-body airliner
function airlinerDesign(): Design {
  const profile: FusProfile = {
    zTail: -19,
    zNose: 19,
    w: curve([[-19, 0.22], [-18.2, 0.48], [-16.5, 0.95], [-14, 1.5], [-11.5, 1.86], [-8.5, 1.98], [12.5, 1.98], [14.5, 1.9], [16.2, 1.62], [17.4, 1.22], [18.3, 0.78], [18.8, 0.42], [19, 0]]),
    yTop: curve([[-19, 0.95], [-17.5, 1.25], [-15, 1.62], [-12, 1.92], [-8.5, 2.05], [12.9, 2.05], [14.3, 1.98], [15.0, 1.83], [15.65, 1.57], [16.3, 1.27], [16.95, 1.0], [17.6, 0.74], [18.3, 0.46], [18.8, 0.18], [19, -0.05]]),
    yBot: curve([[-19, 0.62], [-17.5, 0.2], [-15, -0.65], [-12, -1.55], [-9, -1.92], [-7, -1.95], [13, -1.95], [15, -1.85], [16.5, -1.58], [17.6, -1.2], [18.4, -0.78], [18.85, -0.38], [19, -0.05]]),
    n: curve([[-19, 2.0], [0, 2.05], [19, 2.0]]),
  };
  const b0 = curve([[-19, 0.86], [-15, 0.55], [-11, 0.12], [-6, -0.3], [2, -0.42], [19, -0.44]]);
  const rects: FusRect[] = [
    { z0: 14.98, z1: 16.3, t0: 0, t1: 0.5, kind: 'glass' },
    { z0: 14.5, z1: 15.75, t0: 0.57, t1: 0.99, kind: 'glass' },
    { z0: 13.8, z1: 14.42, t0: 0.6, t1: 0.95, kind: 'glass' },
    { z0: 0.6, z1: 7.6, t0: 0.72, t1: 1.08, kind: 'uv', uv: uv('airliner', 'title') },
    { z0: -11.3, z1: -8.9, t0: 0.8, t1: 1.0, kind: 'uv', uv: uv('airliner', 'reg') },
  ];
  const liv: FusLivery = { bounds: [b0, (z) => b0(z) - 0.075], colors: [C.white, C.coral, C.aqua], rects };
  const le = (x: number) => 4.4 - 0.51 * x;
  return {
    type: 'airliner', name: 'Tidewing 38', livery: 'Seaglass Air', description: 'Narrow-body twinjet airliner',
    length: 38, span: 35, height: 12,
    profile, liv,
    cuts: [16.7, 13.0, 4.4, -3.9, -12.0],
    ring: [52, 22, 10], step: [0.55, 1.6, 5],
    win: {
      pitch: 0.53, halfW: 0.125, halfH: 0.17, corner: 0.09, rows: [{ y: 0.55, sMin: -11.6, sMax: 11.6 }],
      doors: [
        { s: 12.1, y: 0.12, halfW: 0.42, halfH: 0.95 },
        { s: 0.85, y: 0.45, halfW: 0.24, halfH: 0.48 },
        { s: 0.05, y: 0.45, halfW: 0.24, halfH: 0.48 },
        { s: -12.55, y: 0.12, halfW: 0.38, halfH: 0.92 },
      ],
    },
    wing: {
      x0: 1.0, x1: 17.25,
      le: (x) => le(x),
      chord: plin([[0, 7.2], [6.5, 4.6], [17.25, 1.45]]),
      y: (x) => -1.15 + 0.0875 * x,
      thick: plin([[0, 0.145], [6.5, 0.115], [17.25, 0.095]]),
      camber: 0.02,
      breaks: [7.4, 12.6],
      extraX: [6.5],
      flaps: [{ x0: 2.15, x1: 7.25, uh: 0.72 }, { x0: 7.55, x1: 12.45, uh: 0.74 }],
      aileron: { x0: 12.75, x1: 16.3, uh: 0.75 },
      winglet: { h: 1.75, cant: 0.12, sweep: 1.1, tipChord: 0.45 },
      tipColor: C.aqua,
    },
    tailplane: {
      x0: 0.4, x1: 6.25,
      le: plin([[0, -12.8], [6.25, -12.8 - 6.25 * 0.55]]),
      chord: plin([[0, 4.0], [6.25, 1.35]]),
      y: plin([[0, 0.55], [6.25, 1.2]]),
      thick: plin([[0, 0.11], [6.25, 0.09]]),
      camber: 0,
      breaks: [],
      flaps: [],
      aileron: { x0: 1.3, x1: 6.0, uh: 0.7 },
    },
    fin: { y0: 1.2, y1: 8.0, le: plin([[1.2, -10.9], [8.0, -10.9 - 6.8 * 0.68]]), chord: plin([[1.2, 5.9], [8.0, 1.9]]), thick: 0.11, rudder: { y0: 2.3, y1: 7.7, uh: 0.68 } },
    tTail: false,
    fairing: { z0: 5.4, z1: -5.6, w: 2.22, yTop: -0.7, yBot: -2.2 },
    engines: [
      { kind: 'fan', front: v3(5.8, -2.32, le(5.8) + 2.6), length: 4.2, rMax: 1.05, rLip: 0.95, rFan: 0.87, blades: 22, mount: 'wingL1', pylon: 'wing', pylonTop: -0.85, pylonBack: le(5.8) - 2.6 },
      { kind: 'fan', front: v3(-5.8, -2.32, le(5.8) + 2.6), length: 4.2, rMax: 1.05, rLip: 0.95, rFan: 0.87, blades: 22, mount: 'wingR1', pylon: 'wing', pylonTop: -0.85, pylonBack: le(5.8) - 2.6 },
    ],
    gear: [
      { name: 'gearNose', mount: 'cockpit', top: v3(0, -1.55, 14.4), wheel: v3(0, -3.6, 14.4), wheelR: 0.38, wheelW: 0.24, layout: 'twin', track: 0.5, strutR: 0.1, steerable: true, retractAxis: v3(-1, 0, 0), retractAngle: 1.62, door: C.aqua },
      { name: 'gearL', mount: 'fuselageCenter', top: v3(3.8, -1.0, -1.3), wheel: v3(3.8, -3.42, -1.3), wheelR: 0.58, wheelW: 0.36, layout: 'twin', track: 0.88, strutR: 0.15, steerable: false, retractAxis: v3(0, 0, -1), retractAngle: 1.72, door: C.aqua },
      { name: 'gearR', mount: 'fuselageCenter', top: v3(-3.8, -1.0, -1.3), wheel: v3(-3.8, -3.42, -1.3), wheelR: 0.58, wheelW: 0.36, layout: 'twin', track: 0.88, strutR: 0.15, steerable: false, retractAxis: v3(0, 0, 1), retractAngle: 1.72, door: C.aqua },
    ],
    colors: {
      wingTop: C.wingGrey, wingBottom: rgb(0xb9c0c8), wingLE: rgb(0xe2e5e8), flap: rgb(0xbfc6ce), tail: C.white, nacelle: C.aqua, nacelleLip: rgb(0xd5d9de),
      pylon: C.white, gearDoor: C.aqua, belly: C.aqua, tailEnd: rgb(0x8d8f96),
      interior: { wall: rgb(0xe9e6df), ceiling: rgb(0xf4f2ee), floor: rgb(0x46607a), seat: rgb(0x2f6f8a), seatAccent: rgb(0x9ee0c8) },
    },
    weights: {
      nose: 1.5, cockpit: 5, fuselageFwd: 12, fuselageCenter: 16, fuselageRear: 10, tailCone: 3, fin: 1.6, tailplaneL: 1.2, tailplaneR: 1.2,
      wingL1: 9, wingR1: 9, wingL2: 4, wingR2: 4, wingL3: 1.6, wingR3: 1.6, engine1: 6, engine2: 6, gearNose: 0.7, gearL: 2.2, gearR: 2.2,
    },
    fuelFrac: { fuselageCenter: 0.4, wingL1: 0.22, wingR1: 0.22, wingL2: 0.08, wingR2: 0.08 },
    cockpit: { eye: v3(0, 1.55, 14.55), dashZ: 15.25, dashTop: 1.28, floorY: -0.15, zFront: 15.95, seatX: 0.55, glass: true, panelW: 1.9 },
    floorY: -0.55,
    seatPitch: 0.81,
    seatsAbreast: [3, 3],
    lightSize: 0.45,
    doorL1: 12.1,
    ground: -4.0,
  };
}

// ------------------------------------------------------------------------------------------------ four-engine jumbo
function jumboDesign(): Design {
  const profile: FusProfile = {
    zTail: -35,
    zNose: 35,
    w: curve([[-35, 0.32], [-33.5, 0.85], [-30, 1.85], [-26, 2.65], [-21, 3.1], [-17, 3.25], [27, 3.25], [29.5, 3.1], [31.5, 2.7], [33.0, 2.05], [34.2, 1.25], [34.8, 0.6], [35, 0]]),
    yTop: curve([[-35, 1.45], [-32, 2.05], [-27, 2.85], [-22, 3.3], [-17, 3.45], [3, 3.45], [6, 3.62], [9, 4.15], [12, 4.68], [15, 4.92], [26.4, 4.92], [28.4, 4.76], [29.9, 4.38], [30.9, 3.9], [32.1, 3.08], [33.3, 2.17], [34.2, 1.27], [34.75, 0.45], [35, -0.25]]),
    yBot: curve([[-35, 1.0], [-32, 0.15], [-28, -1.2], [-23, -2.5], [-19, -3.0], [-15, -3.15], [27, -3.15], [30, -2.95], [32.2, -2.5], [33.6, -1.75], [34.5, -1.0], [34.9, -0.5], [35, -0.25]]),
    yMid: curve([[-35, 1.2], [-30, 0.55], [-22, 0.0], [-17, -0.05], [27, -0.05], [31, 0.0], [33.5, -0.1], [35, -0.25]]),
    n: curve([[-35, 2.0], [3, 2.0], [10, 2.3], [27, 2.3], [31, 2.15], [35, 2.0]]),
    pinch: curve([[3, 0], [6, 0.05], [10, 0.13], [14, 0.16], [27, 0.16], [30, 0.12], [32.5, 0.05], [34, 0]]),
  };
  const b0 = curve([[-35, 0.85], [-28, 0.62], [-21, 0.22], [-15, 0.11], [3, 0.11], [11, 0.08], [28, 0.08], [33, 0.02], [35, -0.1]]);
  const rects: FusRect[] = [
    { z0: 30.25, z1: 31.25, t0: 0, t1: 0.42, kind: 'glass' },
    { z0: 29.55, z1: 30.75, t0: 0.49, t1: 0.82, kind: 'glass' },
    { z0: 28.9, z1: 29.5, t0: 0.52, t1: 0.78, kind: 'glass' },
    { z0: 14.2, z1: 24.4, t0: 0.97, t1: 1.27, kind: 'uv', uv: uv('jumbo', 'title') },
    { z0: -24.2, z1: -20.6, t0: 0.88, t1: 1.11, kind: 'uv', uv: uv('jumbo', 'reg') },
  ];
  const liv: FusLivery = {
    bounds: [b0, (z) => b0(z) - 0.2, (z) => b0(z) - 0.26, () => -0.62],
    colors: [C.white, C.coral, C.butter, C.white, C.belly],
    rects,
  };
  const le = (x: number) => 10.5 - 0.767 * x;
  return {
    type: 'jumbo', name: 'Pelagic 700', livery: 'Coral Crown International', description: 'Four-engine wide-body jumbo jet',
    length: 70, span: 64, height: 19,
    profile, liv,
    cuts: [32.0, 26.0, 8.6, -6.8, -22.5],
    ring: [60, 24, 12], step: [0.9, 2.6, 8],
    win: {
      pitch: 0.52, halfW: 0.13, halfH: 0.19, corner: 0.1,
      rows: [{ y: 0.9, sMin: -21.6, sMax: 28.6 }, { y: 3.78, sMin: 13.2, sMax: 25.4 }],
      doors: [
        { s: 27.4, y: 0.35, halfW: 0.55, halfH: 1.0 },
        { s: 17.0, y: 0.35, halfW: 0.55, halfH: 1.0 },
        { s: 4.4, y: 0.35, halfW: 0.55, halfH: 1.0 },
        { s: -8.2, y: 0.35, halfW: 0.55, halfH: 1.0 },
        { s: -17.6, y: 0.35, halfW: 0.5, halfH: 1.0 },
        { s: 19.6, y: 3.62, halfW: 0.4, halfH: 0.72 },
      ],
    },
    wing: {
      x0: 1.5, x1: 31.4,
      le: (x) => le(x),
      chord: plin([[0, 15.5], [12, 9.0], [31.4, 3.4]]),
      y: (x) => -2.0 + 0.123 * x,
      thick: plin([[0, 0.135], [12, 0.105], [31.4, 0.08]]),
      camber: 0.02,
      breaks: [13.6, 23.8],
      extraX: [12],
      flaps: [{ x0: 3.4, x1: 13.4, uh: 0.74 }, { x0: 13.8, x1: 23.6, uh: 0.76 }],
      aileron: { x0: 24.2, x1: 30.4, uh: 0.76 },
      winglet: { h: 1.9, cant: 0.5, sweep: 1.5, tipChord: 0.9 },
      tipColor: C.coral,
    },
    tailplane: {
      x0: 0.8, x1: 11.0,
      le: plin([[0, -25.3], [11, -25.3 - 11 * 0.75]]),
      chord: plin([[0, 8.3], [11, 2.6]]),
      y: plin([[0, 1.2], [11, 2.55]]),
      thick: plin([[0, 0.11], [11, 0.09]]),
      camber: 0,
      breaks: [],
      flaps: [],
      aileron: { x0: 1.8, x1: 10.6, uh: 0.7 },
    },
    fin: { y0: 2.4, y1: 13.2, le: plin([[2.4, -22.3], [13.2, -22.3 - 10.8 * 0.98]]), chord: plin([[2.4, 12.6], [13.2, 4.2]]), thick: 0.11, rudder: { y0: 3.5, y1: 12.8, uh: 0.7 } },
    tTail: false,
    fairing: { z0: 11.5, z1: -9.5, w: 3.62, yTop: -1.2, yBot: -3.5 },
    engines: [
      { kind: 'fan', front: v3(21.2, -1.55, le(21.2) + 3.4), length: 6.0, rMax: 1.45, rLip: 1.32, rFan: 1.2, blades: 24, mount: 'wingL2', pylon: 'wing', pylonTop: 0.25, pylonBack: le(21.2) - 3.0 },
      { kind: 'fan', front: v3(11.6, -2.7, le(11.6) + 3.7), length: 6.2, rMax: 1.5, rLip: 1.36, rFan: 1.24, blades: 24, mount: 'wingL1', pylon: 'wing', pylonTop: -0.95, pylonBack: le(11.6) - 3.5 },
      { kind: 'fan', front: v3(-11.6, -2.7, le(11.6) + 3.7), length: 6.2, rMax: 1.5, rLip: 1.36, rFan: 1.24, blades: 24, mount: 'wingR1', pylon: 'wing', pylonTop: -0.95, pylonBack: le(11.6) - 3.5 },
      { kind: 'fan', front: v3(-21.2, -1.55, le(21.2) + 3.4), length: 6.0, rMax: 1.45, rLip: 1.32, rFan: 1.2, blades: 24, mount: 'wingR2', pylon: 'wing', pylonTop: 0.25, pylonBack: le(21.2) - 3.0 },
    ],
    gear: [
      { name: 'gearNose', mount: 'cockpit', top: v3(0, -2.4, 29.4), wheel: v3(0, -5.22, 29.4), wheelR: 0.6, wheelW: 0.36, layout: 'twin', track: 0.72, strutR: 0.16, steerable: true, retractAxis: v3(-1, 0, 0), retractAngle: 1.62, door: C.white },
      { name: 'gearL', mount: 'fuselageCenter', top: v3(5.6, -1.6, -2.4), wheel: v3(5.6, -5.22, -2.4), wheelR: 0.62, wheelW: 0.38, layout: 'bogie', track: 1.12, axleSpacing: 1.48, strutR: 0.22, steerable: false, retractAxis: v3(0, 0, -1), retractAngle: 1.57, door: C.belly },
      { name: 'gearR', mount: 'fuselageCenter', top: v3(-5.6, -1.6, -2.4), wheel: v3(-5.6, -5.22, -2.4), wheelR: 0.62, wheelW: 0.38, layout: 'bogie', track: 1.12, axleSpacing: 1.48, strutR: 0.22, steerable: false, retractAxis: v3(0, 0, 1), retractAngle: 1.57, door: C.belly },
      { name: 'gearL2', mount: 'fuselageCenter', top: v3(1.9, -2.2, -5.6), wheel: v3(1.9, -5.22, -5.6), wheelR: 0.62, wheelW: 0.38, layout: 'bogie', track: 1.12, axleSpacing: 1.48, strutR: 0.22, steerable: false, retractAxis: v3(-1, 0, 0), retractAngle: 1.62 },
      { name: 'gearR2', mount: 'fuselageCenter', top: v3(-1.9, -2.2, -5.6), wheel: v3(-1.9, -5.22, -5.6), wheelR: 0.62, wheelW: 0.38, layout: 'bogie', track: 1.12, axleSpacing: 1.48, strutR: 0.22, steerable: false, retractAxis: v3(-1, 0, 0), retractAngle: 1.62 },
    ],
    colors: {
      wingTop: C.wingGrey, wingBottom: rgb(0xb9c0c8), wingLE: rgb(0xe2e5e8), flap: rgb(0xbfc6ce), tail: C.white, nacelle: C.white, nacelleLip: C.coral,
      pylon: C.white, gearDoor: C.belly, belly: C.belly, tailEnd: rgb(0x8d8f96),
      interior: { wall: rgb(0xebe5dc), ceiling: rgb(0xf5f1ea), floor: rgb(0x7a4e5a), seat: rgb(0xc9503f), seatAccent: rgb(0xffe39a) },
    },
    weights: {
      nose: 1, cockpit: 4, fuselageFwd: 11, fuselageCenter: 14, fuselageRear: 9, tailCone: 2.5, fin: 1.5, tailplaneL: 1.2, tailplaneR: 1.2,
      wingL1: 8.5, wingR1: 8.5, wingL2: 4, wingR2: 4, wingL3: 1.5, wingR3: 1.5,
      engine1: 3, engine2: 3, engine3: 3, engine4: 3, gearNose: 0.6, gearL: 1.6, gearR: 1.6, gearL2: 1.6, gearR2: 1.6,
    },
    fuelFrac: { fuselageCenter: 0.4, wingL1: 0.22, wingR1: 0.22, wingL2: 0.08, wingR2: 0.08 },
    cockpit: { eye: v3(0, 4.02, 29.7), dashZ: 30.42, dashTop: 3.82, floorY: 2.95, zFront: 31.15, seatX: 0.6, glass: true, panelW: 2.0 },
    floorY: -0.6,
    upperFloorY: 2.95,
    seatPitch: 0.84,
    seatsAbreast: [3, 4, 3],
    lightSize: 0.62,
    doorL1: 27.4,
    ground: -5.82,
  };
}

// ================================================================================================ P01 fighter jets
const J = {
  sand: rgb(0xf3dcb2),
  sandDeep: rgb(0xe2c89a),
  coral: rgb(0xff7a6b),
  coralSoft: rgb(0xf6a48f),
  mint: rgb(0x9ee0c8),
  greyBlue: rgb(0x7d8fa8),
  greyBlueLt: rgb(0xa9b6c8),
  greyBlueDk: rgb(0x5f7089),
  butter: rgb(0xffe39a),
  graphite: rgb(0x4a4656),
  graphiteLt: rgb(0x5a5568),
  graphiteDk: rgb(0x38353f),
  radome: rgb(0x8c8478),
  antiGlare: rgb(0x2a2b30),
  frame: rgb(0x34363c),
  metal: rgb(0x6e6a66),
  bay: rgb(0x2c2a33),
};
const canopyGlass = (z0: number, z1: number, t1: number): FusRect => ({ z0, z1, t0: 0, t1, kind: 'glass', color: [0.05, 0.07, 0.1] });
const jetInterior = { wall: rgb(0x3a3d44), ceiling: rgb(0x4a4d55), floor: rgb(0x26282d), seat: rgb(0x2f3238), seatAccent: rgb(0x9ee0c8) };

// ------------------------------------------------------------------------------------------------ Viper (Saltworks V-1)
function viperDesign(): Design {
  const profile: FusProfile = {
    zTail: -6.6,
    zNose: 7.4,
    w: curve([[-6.6, 0.56], [-5.2, 0.7], [-3, 0.86], [0, 0.92], [1.6, 0.86], [2.6, 0.64], [3.6, 0.56], [4.8, 0.52], [5.8, 0.42], [6.7, 0.24], [7.2, 0.09], [7.4, 0]]),
    yTop: curve([[-6.6, 0.55], [-5.4, 0.62], [-3, 0.68], [0, 0.72], [1.8, 0.78], [2.4, 0.9], [3.0, 1.06], [3.6, 1.12], [4.2, 1.02], [4.7, 0.7], [5.4, 0.42], [6.4, 0.22], [7.1, 0.06], [7.4, -0.02]]),
    yBot: curve([[-6.6, -0.56], [-5.2, -0.6], [-3, -0.66], [0, -0.7], [2, -0.68], [3.6, -0.6], [5, -0.48], [6.2, -0.32], [7.0, -0.14], [7.4, -0.02]]),
    yMid: curve([[-6.6, 0], [-3, 0.02], [0, 0.02], [3, 0.04], [5, -0.03], [7.4, -0.02]]),
    n: curve([[-6.6, 2.1], [-2, 2.3], [1.5, 2.4], [3.5, 2.1], [6, 2.0], [7.4, 2.0]]),
    pinch: curve([[1.9, 0], [2.6, 0.34], [3.2, 0.5], [4.2, 0.48], [4.8, 0.25], [5.3, 0]]),
  };
  const b0 = curve([[-6.6, -0.2], [0, -0.22], [4, -0.3], [7.4, -0.3]]);
  const rects: FusRect[] = [
    canopyGlass(2.45, 4.62, 1.0),
    { z0: 6.65, z1: 7.4, t0: 0, t1: Math.PI, kind: 'paint', color: J.radome },
    { z0: 4.62, z1: 5.5, t0: 0, t1: 0.42, kind: 'paint', color: J.antiGlare, mat: { r: 0.85, m: 0 } },
    { z0: -3.25, z1: -1.65, t0: 0, t1: 0.42, kind: 'paint', color: J.bay }, // speed-brake well (seen when it opens)
  ];
  const liv: FusLivery = { bounds: [b0], colors: [J.sand, J.coral], rects };
  return {
    type: 'viper', name: 'Viper', livery: 'Saltworks V-1', description: 'Light single-engine dogfighter',
    length: 15.2, span: 9.8, height: 4.9,
    profile, liv,
    cuts: [5.2, 2.2, 0.4, -2.4, -4.3],
    ring: [36, 16, 8], step: [0.3, 0.8, 2.4],
    win: null,
    wing: {
      x0: 0.4, x1: 4.55,
      le: plin([[0, 2.2], [1.0, 0.6], [4.55, -2.0]]),
      chord: plin([[0, 5.6], [1.0, 3.8], [4.55, 1.2]]),
      y: plin([[0, -0.05], [4.55, -0.12]]),
      thick: plin([[0, 0.05], [4.55, 0.04]]),
      camber: 0.01,
      breaks: [2.6],
      flaps: [{ x0: 1.05, x1: 2.5, uh: 0.76 }],
      aileron: { x0: 2.7, x1: 4.3, uh: 0.76 },
      tipColor: J.coral,
    },
    tailplane: {
      x0: 0.3, x1: 2.6,
      le: plin([[0, -4.6], [2.6, -6.2]]),
      chord: plin([[0, 2.3], [2.6, 0.9]]),
      y: plin([[0, -0.12], [2.6, -0.3]]),
      thick: plin([[0, 0.045], [2.6, 0.04]]),
      camber: 0,
      breaks: [],
      flaps: [],
      aileron: { x0: 0.45, x1: 2.5, uh: 0.3 },
      tipColor: J.coral,
    },
    fin: { y0: 0.5, y1: 2.95, le: plin([[0.5, -2.8], [2.95, -5.4]]), chord: plin([[0.5, 3.4], [2.95, 1.1]]), thick: 0.06, rudder: { y0: 0.9, y1: 2.8, uh: 0.7 } },
    tTail: false,
    intakes: [{ part: 'fuselageFwd', zMouth: 1.95, zEnd: -0.6, x: 0.82, y: -0.3, hw: 0.22, hh: 0.3, mirror: true, color: J.coral }],
    engines: [{ kind: 'jet', front: v3(0, 0, -6.6), length: 1.25, rFront: 0.56, rNozzle: 0.47, mount: 'tailCone' }],
    gear: [
      { name: 'gearNose', mount: 'cockpit', top: v3(0, -0.45, 3.6), wheel: v3(0, -1.68, 3.7), wheelR: 0.28, wheelW: 0.16, layout: 'single', strutR: 0.06, steerable: true, retractAxis: v3(-1, 0, 0), retractAngle: 1.75, door: J.coral },
      { name: 'gearL', mount: 'fuselageCenter', top: v3(0.72, -0.55, -1.8), wheel: v3(1.1, -1.66, -1.8), wheelR: 0.34, wheelW: 0.2, layout: 'single', strutR: 0.07, steerable: false, retractAxis: v3(0, 0, -1), retractAngle: 1.6, door: J.coral },
      { name: 'gearR', mount: 'fuselageCenter', top: v3(-0.72, -0.55, -1.8), wheel: v3(-1.1, -1.66, -1.8), wheelR: 0.34, wheelW: 0.2, layout: 'single', strutR: 0.07, steerable: false, retractAxis: v3(0, 0, 1), retractAngle: 1.6, door: J.coral },
    ],
    colors: {
      wingTop: J.sand, wingBottom: J.coralSoft, wingLE: J.sandDeep, flap: J.sand, tail: J.sand, nacelle: J.metal, nacelleLip: J.metal,
      pylon: J.sand, gearDoor: J.coral, belly: J.coral, tailEnd: J.metal, interior: jetInterior,
    },
    weights: {
      nose: 3, cockpit: 8, fuselageFwd: 10, fuselageCenter: 14, fuselageRear: 12, tailCone: 7, fin: 1.2, tailplaneL: 1, tailplaneR: 1,
      wingL1: 4.5, wingR1: 4.5, wingL2: 2, wingR2: 2, engine1: 8, gearNose: 0.6, gearL: 1, gearR: 1,
    },
    fuelFrac: { fuselageFwd: 0.2, fuselageCenter: 0.4, fuselageRear: 0.12, wingL1: 0.11, wingR1: 0.11, wingL2: 0.03, wingR2: 0.03 },
    cockpit: { eye: v3(0, 0.84, 3.25), dashZ: 4.25, dashTop: 0.6, floorY: -0.32, zFront: 4.55, seatX: 0, glass: true, panelW: 0.5, single: true },
    floorY: -0.32,
    seatPitch: 1,
    seatsAbreast: [1],
    lightSize: 0.22,
    doorL1: 3.2,
    ground: -2.0,
    jet: {
      seat: v3(0, 0.12, 2.95),
      speedBrake: { part: 'fuselageRear', z0: -3.2, z1: -1.7, theta: 0.4 },
      hook: { part: 'tailCone', pivot: v3(0, -0.5, -5.2), length: 1.4 },
      rails: { x: 4.62, z0: -2.3, z1: 0.2, y: -0.12 },
    },
  };
}

// ------------------------------------------------------------------------------------------------ Hammerhead (Brightwater HX-2)
function hammerheadDesign(): Design {
  const profile: FusProfile = {
    zTail: -8.0,
    zNose: 9.0,
    // the forebody chine flares into the "hammerhead" ahead of the canopy, then the wide twin-engine body
    w: curve([[-8.0, 1.56], [-6, 1.7], [-3, 1.75], [0, 1.6], [2.4, 1.2], [3.6, 0.98], [4.6, 1.05], [5.4, 1.45], [6.4, 1.62], [7.4, 1.5], [8.3, 0.9], [8.8, 0.36], [9.0, 0]]),
    yTop: curve([[-8.0, 0.62], [-5, 0.7], [-2, 0.74], [0.8, 0.8], [2.6, 0.95], [3.4, 1.28], [4.2, 1.38], [5.0, 1.2], [5.6, 0.72], [6.6, 0.42], [7.8, 0.26], [8.6, 0.12], [9.0, -0.02]]),
    yBot: curve([[-8.0, -0.64], [-4, -0.72], [0, -0.78], [3, -0.76], [5, -0.5], [6.4, -0.3], [7.8, -0.22], [8.6, -0.12], [9.0, -0.02]]),
    yMid: curve([[-8.0, 0], [0, 0.02], [3.0, 0.08], [5.4, -0.02], [9.0, -0.02]]),
    n: curve([[-8.0, 2.6], [-2, 2.8], [2.5, 2.6], [4.2, 2.2], [5.6, 3.2], [7.4, 3.6], [8.6, 3.0], [9.0, 2.6]]),
    pinch: curve([[2.3, 0], [3.0, 0.4], [3.8, 0.56], [4.8, 0.5], [5.5, 0.3], [6.0, 0]]),
  };
  const b0 = curve([[-8.0, -0.15], [0, -0.15], [9.0, -0.15]]);
  const rects: FusRect[] = [
    canopyGlass(2.95, 5.4, 1.02),
    { z0: 8.3, z1: 9.0, t0: 0, t1: Math.PI, kind: 'paint', color: J.radome },
    { z0: 6.3, z1: 7.2, t0: 0, t1: Math.PI, kind: 'paint', color: J.butter }, // butter-yellow nose band
    { z0: 5.4, z1: 6.3, t0: 0, t1: 0.35, kind: 'paint', color: J.antiGlare, mat: { r: 0.85, m: 0 } },
    { z0: -3.9, z1: -2.1, t0: 0, t1: 0.36, kind: 'paint', color: J.bay },
  ];
  const liv: FusLivery = { bounds: [b0], colors: [J.greyBlue, J.greyBlueLt], rects };
  return {
    type: 'hammerhead', name: 'Hammerhead', livery: 'Brightwater HX-2', description: 'Heavy twin-engine striker',
    length: 19.4, span: 13.6, height: 5.6,
    profile, liv,
    cuts: [6.2, 2.6, 0.6, -3.0, -5.4],
    ring: [40, 18, 8], step: [0.35, 0.9, 2.6],
    win: null,
    wing: {
      x0: 1.3, x1: 6.55,
      le: plin([[0, 2.4], [6.55, -2.65]]),
      chord: plin([[0, 6.0], [6.55, 1.7]]),
      y: plin([[0, 0.05], [6.55, -0.05]]),
      thick: plin([[0, 0.055], [6.55, 0.04]]),
      camber: 0.012,
      breaks: [3.6],
      flaps: [{ x0: 1.75, x1: 3.5, uh: 0.75 }],
      aileron: { x0: 3.8, x1: 6.1, uh: 0.76 },
      tipColor: J.butter,
    },
    tailplane: {
      x0: 1.1, x1: 3.75,
      le: plin([[0, -5.4], [3.75, -7.6]]),
      chord: plin([[0, 2.8], [3.75, 1.1]]),
      y: plin([[0, -0.05], [3.75, -0.12]]),
      thick: plin([[0, 0.045], [3.75, 0.04]]),
      camber: 0,
      breaks: [],
      flaps: [],
      aileron: { x0: 1.3, x1: 3.6, uh: 0.3 },
      tipColor: J.butter,
    },
    fin: null,
    fins: { x: 1.15, cantDeg: 25, y0: 0.45, y1: 3.45, le: plin([[0.45, -3.7], [3.45, -6.5]]), chord: plin([[0.45, 3.3], [3.45, 1.25]]), thick: 0.055, rudder: { y0: 0.8, y1: 3.3, uh: 0.7 } },
    tTail: false,
    intakes: [{ part: 'fuselageFwd', zMouth: 2.45, zEnd: -0.9, x: 1.55, y: -0.25, hw: 0.32, hh: 0.4, mirror: true, color: J.greyBlueDk }],
    engines: [
      { kind: 'jet', front: v3(0.86, 0, -8.0), length: 1.55, rFront: 0.6, rNozzle: 0.5, mount: 'tailCone' },
      { kind: 'jet', front: v3(-0.86, 0, -8.0), length: 1.55, rFront: 0.6, rNozzle: 0.5, mount: 'tailCone' },
    ],
    gear: [
      { name: 'gearNose', mount: 'cockpit', top: v3(0, -0.6, 4.4), wheel: v3(0, -1.95, 4.5), wheelR: 0.32, wheelW: 0.18, layout: 'twin', track: 0.34, strutR: 0.07, steerable: true, retractAxis: v3(-1, 0, 0), retractAngle: 1.75, door: J.greyBlueLt },
      { name: 'gearL', mount: 'fuselageCenter', top: v3(1.4, -0.7, -2.6), wheel: v3(1.75, -1.9, -2.6), wheelR: 0.42, wheelW: 0.26, layout: 'single', strutR: 0.09, steerable: false, retractAxis: v3(0, 0, -1), retractAngle: 1.6, door: J.greyBlueLt },
      { name: 'gearR', mount: 'fuselageCenter', top: v3(-1.4, -0.7, -2.6), wheel: v3(-1.75, -1.9, -2.6), wheelR: 0.42, wheelW: 0.26, layout: 'single', strutR: 0.09, steerable: false, retractAxis: v3(0, 0, 1), retractAngle: 1.6, door: J.greyBlueLt },
    ],
    colors: {
      wingTop: J.greyBlue, wingBottom: J.greyBlueLt, wingLE: J.greyBlueDk, flap: J.greyBlue, tail: J.greyBlue, nacelle: J.metal, nacelleLip: J.metal,
      pylon: J.greyBlueLt, gearDoor: J.greyBlueLt, belly: J.greyBlueLt, tailEnd: J.metal, interior: jetInterior,
    },
    weights: {
      nose: 3, cockpit: 8, fuselageFwd: 11, fuselageCenter: 16, fuselageRear: 12, tailCone: 9, finL: 1, finR: 1, tailplaneL: 1.1, tailplaneR: 1.1,
      wingL1: 5, wingR1: 5, wingL2: 2.2, wingR2: 2.2, engine1: 6, engine2: 6, gearNose: 0.7, gearL: 1.1, gearR: 1.1,
    },
    fuelFrac: { fuselageFwd: 0.18, fuselageCenter: 0.38, fuselageRear: 0.14, wingL1: 0.12, wingR1: 0.12, wingL2: 0.03, wingR2: 0.03 },
    cockpit: { eye: v3(0, 1.08, 3.85), dashZ: 4.85, dashTop: 0.82, floorY: -0.2, zFront: 5.2, seatX: 0, glass: true, panelW: 0.55, single: true },
    floorY: -0.2,
    seatPitch: 1,
    seatsAbreast: [1],
    lightSize: 0.26,
    doorL1: 3.8,
    ground: -2.32,
    jet: {
      seat: v3(0, 0.3, 3.5),
      speedBrake: { part: 'fuselageRear', z0: -3.8, z1: -2.2, theta: 0.42 },
      hook: { part: 'tailCone', pivot: v3(0, -0.6, -6.2), length: 1.6 },
    },
  };
}

// ------------------------------------------------------------------------------------------------ Wraith (Lumen W-9)
function wraithDesign(): Design {
  const profile: FusProfile = {
    zTail: -9.2,
    zNose: 10.0,
    // faceted chined body: a low superellipse exponent gives the sharp side chines
    w: curve([[-9.2, 1.5], [-6.5, 1.75], [-3, 1.95], [0, 1.85], [2.5, 1.45], [4.5, 1.12], [6.5, 0.9], [8.2, 0.6], [9.4, 0.26], [10.0, 0]]),
    yTop: curve([[-9.2, 0.5], [-6, 0.62], [-2, 0.7], [1.5, 0.82], [3.2, 1.02], [4.4, 1.22], [5.6, 1.1], [6.4, 0.7], [7.6, 0.42], [9.0, 0.14], [10.0, -0.02]]),
    yBot: curve([[-9.2, -0.5], [-5, -0.62], [0, -0.7], [3, -0.66], [5.5, -0.5], [7.5, -0.32], [9.2, -0.12], [10.0, -0.02]]),
    yMid: curve([[-9.2, 0], [0, 0], [5, 0.02], [10.0, -0.02]]),
    n: curve([[-9.2, 1.45], [0, 1.4], [3.5, 1.6], [4.8, 1.9], [6.2, 1.5], [10.0, 1.35]]),
    pinch: curve([[2.9, 0], [3.6, 0.3], [4.4, 0.42], [5.4, 0.4], [6.1, 0.2], [6.5, 0]]),
  };
  const b0 = curve([[-9.2, -0.05], [10.0, -0.05]]);
  const rects: FusRect[] = [
    { z0: 3.35, z1: 6.25, t0: 0, t1: 0.95, kind: 'glass', color: [0.12, 0.08, 0.06], mat: { r: 0.05, m: 0.9 } }, // gold-tinted canopy
    { z0: 9.3, z1: 10.0, t0: 0, t1: Math.PI, kind: 'paint', color: J.graphiteDk },
    { z0: -3.6, z1: 1.2, t0: 2.72, t1: Math.PI, kind: 'paint', color: J.bay }, // internal bay doors
    { z0: -5.4, z1: -3.9, t0: 0, t1: 0.34, kind: 'paint', color: J.bay },
  ];
  const liv: FusLivery = { bounds: [b0], colors: [J.graphiteLt, J.graphite], rects };
  return {
    type: 'wraith', name: 'Wraith', livery: 'Lumen W-9', description: 'Stealth interceptor, the fastest thing in the sky',
    length: 21.0, span: 15.0, height: 4.6,
    profile, liv,
    cuts: [7.0, 2.8, 0.2, -3.4, -6.2],
    ring: [40, 18, 8], step: [0.35, 0.9, 2.6],
    win: null,
    wing: {
      // forward-swept: the leading edge runs FORWARD toward the tips (LE sweep −25°)
      x0: 1.4, x1: 7.4,
      le: plin([[0, -1.6], [1.4, -1.25], [7.4, 1.55]]),
      chord: plin([[0, 6.2], [1.4, 5.4], [7.4, 1.65]]),
      y: plin([[0, 0.0], [7.4, 0.12]]),
      thick: plin([[0, 0.05], [7.4, 0.04]]),
      camber: 0.01,
      breaks: [4.2],
      flaps: [{ x0: 1.8, x1: 4.1, uh: 0.76 }],
      aileron: { x0: 4.4, x1: 7.0, uh: 0.76 },
    },
    tailplane: {
      // V-tail: two ruddervators at 40° dihedral
      x0: 0.6, x1: 2.95,
      le: plin([[0, -5.9], [2.95, -8.3]]),
      chord: plin([[0, 3.3], [2.95, 1.25]]),
      y: plin([[0, 0.0], [2.95, 2.95 * Math.tan(40 * Math.PI / 180)]]),
      thick: plin([[0, 0.05], [2.95, 0.045]]),
      camber: 0,
      breaks: [],
      flaps: [],
      aileron: { x0: 0.8, x1: 2.85, uh: 0.62 },
    },
    fin: null,
    vtail: true,
    tTail: false,
    intakes: [{ part: 'fuselageFwd', zMouth: 2.7, zEnd: -1.2, x: 1.35, y: 0.32, hw: 0.36, hh: 0.24, mirror: true, color: J.graphiteDk }],
    engines: [
      { kind: 'jet', front: v3(0.72, 0, -9.2), length: 1.8, rFront: 0.56, rNozzle: 0.5, mount: 'tailCone', serrated: true },
      { kind: 'jet', front: v3(-0.72, 0, -9.2), length: 1.8, rFront: 0.56, rNozzle: 0.5, mount: 'tailCone', serrated: true },
    ],
    gear: [
      { name: 'gearNose', mount: 'cockpit', top: v3(0, -0.55, 5.4), wheel: v3(0, -1.65, 5.5), wheelR: 0.3, wheelW: 0.17, layout: 'single', strutR: 0.07, steerable: true, retractAxis: v3(-1, 0, 0), retractAngle: 1.75, door: J.graphite },
      { name: 'gearL', mount: 'fuselageCenter', top: v3(1.5, -0.6, -3.2), wheel: v3(1.85, -1.55, -3.2), wheelR: 0.4, wheelW: 0.24, layout: 'single', strutR: 0.085, steerable: false, retractAxis: v3(0, 0, -1), retractAngle: 1.6, door: J.graphite },
      { name: 'gearR', mount: 'fuselageCenter', top: v3(-1.5, -0.6, -3.2), wheel: v3(-1.85, -1.55, -3.2), wheelR: 0.4, wheelW: 0.24, layout: 'single', strutR: 0.085, steerable: false, retractAxis: v3(0, 0, 1), retractAngle: 1.6, door: J.graphite },
    ],
    colors: {
      wingTop: J.graphiteLt, wingBottom: J.graphite, wingLE: J.graphiteDk, flap: J.graphiteLt, tail: J.graphiteLt, nacelle: J.metal, nacelleLip: J.metal,
      pylon: J.graphite, gearDoor: J.graphite, belly: J.graphite, tailEnd: J.graphiteDk, interior: jetInterior,
    },
    weights: {
      nose: 3, cockpit: 8, fuselageFwd: 11, fuselageCenter: 16, fuselageRear: 12, tailCone: 9, tailplaneL: 1.3, tailplaneR: 1.3,
      wingL1: 5, wingR1: 5, wingL2: 2.2, wingR2: 2.2, engine1: 6, engine2: 6, gearNose: 0.6, gearL: 1, gearR: 1,
    },
    fuelFrac: { fuselageFwd: 0.18, fuselageCenter: 0.4, fuselageRear: 0.14, wingL1: 0.11, wingR1: 0.11, wingL2: 0.03, wingR2: 0.03 },
    cockpit: { eye: v3(0, 0.98, 4.5), dashZ: 5.5, dashTop: 0.74, floorY: -0.25, zFront: 5.95, seatX: 0, glass: true, panelW: 0.55, single: true },
    floorY: -0.25,
    seatPitch: 1,
    seatsAbreast: [1],
    lightSize: 0.2,
    doorL1: 4.4,
    ground: -1.95,
    jet: {
      seat: v3(0, 0.22, 4.15),
      speedBrake: { part: 'fuselageRear', z0: -5.3, z1: -3.95, theta: 0.33 },
      hook: { part: 'tailCone', pivot: v3(0, -0.45, -7.2), length: 1.6 },
      bays: { z0: -3.6, z1: 1.2, theta: 2.72 },
    },
  };
}

// ================================================================================================ P06 Stormcrow B-12
const B = {
  slate: rgb(0x4b5261),
  slateDk: rgb(0x3a3f4b),
  slateLt: rgb(0x5d6574),
  lilac: rgb(0xb8a6e8),
  lilacDk: rgb(0x9d8bd2),
  butter: rgb(0xffe39a),
  coral: rgb(0xff7a6b),
  metal: rgb(0x6a6e76),
  well: rgb(0x23242a),
};

function bomberDesign(): Design {
  const profile: FusProfile = {
    zTail: -23,
    zNose: 23,
    w: curve([[-23, 0.3], [-22, 0.62], [-19.5, 1.22], [-16, 1.86], [-12, 2.25], [-8, 2.35], [14, 2.35], [16.5, 2.2], [18.5, 1.95], [20.3, 1.6], [21.6, 1.15], [22.5, 0.65], [23, 0]]),
    yTop: curve([[-23, 1.4], [-20, 1.75], [-16, 2.1], [-12, 2.35], [-8, 2.45], [13, 2.45], [14.6, 2.62], [15.8, 2.7], [17.0, 2.55], [17.8, 2.2], [18.6, 1.75], [19.6, 1.45], [21, 1.2], [22.2, 0.75], [23, 0.0]]),
    yBot: curve([[-23, 1.0], [-21, 0.4], [-18, -0.6], [-14, -1.7], [-10, -2.25], [-7, -2.35], [15, -2.35], [17.5, -2.15], [19.5, -1.75], [21, -1.25], [22.2, -0.7], [23, 0.0]]),
    n: curve([[-23, 2.0], [0, 2.1], [23, 2.0]]),
  };
  const bay = { z0: -4.6, z1: 6.6, theta: 0.62 };
  const rects: FusRect[] = [
    // glazed bombardier nose (the whole lower nose) + stepped cockpit glazing
    { z0: 20.1, z1: 23, t0: 0.42, t1: Math.PI, kind: 'glass' },
    { z0: 17.05, z1: 18.45, t0: 0, t1: 0.95, kind: 'glass' },
    { z0: 15.5, z1: 16.95, t0: 0.6, t1: 1.05, kind: 'glass' },
    { z0: 18.45, z1: 20.1, t0: 0, t1: 0.42, kind: 'paint', color: B.slateDk, mat: { r: 0.85, m: 0 } },
    // the bomb-bay well (seen when the clamshell doors swing open)
    { z0: bay.z0, z1: bay.z1, t0: Math.PI - bay.theta - 0.02, t1: Math.PI, kind: 'paint', color: B.well, mat: { r: 0.9, m: 0 } },
  ];
  const liv: FusLivery = { bounds: [() => -0.62, () => -0.8], colors: [B.slate, B.butter, B.lilac], rects };
  const le = (x: number) => 6.5 - 0.62 * x;
  return {
    type: 'bomber', name: 'Stormcrow B-12', livery: 'Stormcrow B-12', description: 'Four-engine heavy bomber',
    length: 46, span: 52, height: 12.5,
    profile, liv,
    cuts: [20.1, 14.0, 7.5, -6.5, -15.5],
    ring: [48, 20, 10], step: [0.7, 2.0, 6],
    win: null,
    wing: {
      x0: 1.5, x1: 26,
      le: (x) => le(x),
      chord: plin([[0, 9.5], [9, 6.0], [26, 2.4]]),
      y: (x) => 1.75 - 0.04 * x,
      thick: plin([[0, 0.13], [9, 0.11], [26, 0.09]]),
      camber: 0.02,
      breaks: [9.5, 19],
      extraX: [9],
      flaps: [{ x0: 2.6, x1: 9.3, uh: 0.72 }, { x0: 9.7, x1: 18.8, uh: 0.74 }],
      aileron: { x0: 19.3, x1: 25, uh: 0.75 },
      tipColor: B.coral,
    },
    tailplane: {
      x0: 0.5, x1: 9.5,
      le: plin([[0, -15.8], [9.5, -15.8 - 9.5 * 0.65]]),
      chord: plin([[0, 5.2], [9.5, 1.8]]),
      y: plin([[0, 0.9], [9.5, 1.5]]),
      thick: plin([[0, 0.11], [9.5, 0.09]]),
      camber: 0,
      breaks: [],
      flaps: [],
      aileron: { x0: 1.2, x1: 9.0, uh: 0.7 },
      tipColor: B.coral,
    },
    fin: { y0: 2.2, y1: 11.5, le: plin([[2.2, -13.6], [11.5, -13.6 - 9.3 * 0.8]]), chord: plin([[2.2, 7.4], [11.5, 2.6]]), thick: 0.11, rudder: { y0: 3.2, y1: 11.2, uh: 0.68 } },
    tTail: false,
    bay,
    engines: [
      { kind: 'fan', front: v3(15.5, -0.47, le(15.5) + 2.6), length: 4.8, rMax: 1.0, rLip: 0.9, rFan: 0.8, blades: 22, mount: 'wingL2', pylon: 'wing', pylonTop: 0.92, pylonBack: le(15.5) - 2.6 },
      { kind: 'fan', front: v3(7.5, -0.3, le(7.5) + 2.8), length: 5.0, rMax: 1.05, rLip: 0.95, rFan: 0.85, blades: 22, mount: 'wingL1', pylon: 'wing', pylonTop: 1.1, pylonBack: le(7.5) - 2.8 },
      { kind: 'fan', front: v3(-7.5, -0.3, le(7.5) + 2.8), length: 5.0, rMax: 1.05, rLip: 0.95, rFan: 0.85, blades: 22, mount: 'wingR1', pylon: 'wing', pylonTop: 1.1, pylonBack: le(7.5) - 2.8 },
      { kind: 'fan', front: v3(-15.5, -0.47, le(15.5) + 2.6), length: 4.8, rMax: 1.0, rLip: 0.9, rFan: 0.8, blades: 22, mount: 'wingR2', pylon: 'wing', pylonTop: 0.92, pylonBack: le(15.5) - 2.6 },
    ],
    gear: [
      { name: 'gearNose', mount: 'cockpit', top: v3(0, -2.0, 16.5), wheel: v3(0, -4.4, 16.5), wheelR: 0.55, wheelW: 0.3, layout: 'twin', track: 0.6, strutR: 0.14, steerable: true, retractAxis: v3(-1, 0, 0), retractAngle: 1.62, door: B.slate },
      { name: 'gearL', mount: 'fuselageCenter', top: v3(2.2, -1.6, -5.4), wheel: v3(2.9, -4.35, -5.4), wheelR: 0.62, wheelW: 0.38, layout: 'bogie', track: 1.0, axleSpacing: 1.4, strutR: 0.2, steerable: false, retractAxis: v3(0, 0, -1), retractAngle: 1.6, door: B.lilac },
      { name: 'gearR', mount: 'fuselageCenter', top: v3(-2.2, -1.6, -5.4), wheel: v3(-2.9, -4.35, -5.4), wheelR: 0.62, wheelW: 0.38, layout: 'bogie', track: 1.0, axleSpacing: 1.4, strutR: 0.2, steerable: false, retractAxis: v3(0, 0, 1), retractAngle: 1.6, door: B.lilac },
    ],
    colors: {
      wingTop: B.slate, wingBottom: B.lilac, wingLE: B.slateLt, flap: B.slate, tail: B.slate, nacelle: B.slateDk, nacelleLip: B.butter,
      pylon: B.slate, gearDoor: B.lilac, belly: B.lilac, tailEnd: B.metal, interior: jetInterior,
    },
    weights: {
      nose: 1.5, cockpit: 5, fuselageFwd: 9, fuselageCenter: 16, fuselageRear: 9, tailCone: 3, fin: 1.6, tailplaneL: 1.2, tailplaneR: 1.2,
      wingL1: 9, wingR1: 9, wingL2: 4, wingR2: 4, wingL3: 1.6, wingR3: 1.6, engine1: 3, engine2: 3, engine3: 3, engine4: 3, gearNose: 0.7, gearL: 2.2, gearR: 2.2,
    },
    fuelFrac: { fuselageCenter: 0.3, wingL1: 0.25, wingR1: 0.25, wingL2: 0.1, wingR2: 0.1 },
    cockpit: { eye: v3(0, 1.85, 17.2), dashZ: 17.9, dashTop: 1.6, floorY: 0.6, zFront: 18.6, seatX: 0.6, glass: true, panelW: 1.8 },
    floorY: 0.5,
    seatPitch: 1.2,
    seatsAbreast: [1, 1],
    lightSize: 0.5,
    doorL1: 12,
    ground: -4.97,
  };
}

let cache: Record<PlaneTypeId, Design> | null = null;
export function getDesign(t: PlaneTypeId): Design {
  if (!cache) {
    cache = {
      prop: propDesign(), bizjet: bizjetDesign(), airliner: airlinerDesign(), jumbo: jumboDesign(),
      viper: viperDesign(), hammerhead: hammerheadDesign(), wraith: wraithDesign(), bomber: bomberDesign(),
    };
  }
  return cache[t];
}
