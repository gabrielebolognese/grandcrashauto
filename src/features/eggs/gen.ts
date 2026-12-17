/**
 * O03 · Easter-egg islands: the PURE part (worker-safe, no imports): the eight kinds, their island masks (read by
 * src/terrain/gen/islands.ts → height.ts, so the terrain, colliders, horizon ring and shading see them as land) and
 * the shared layout numbers the live builders (src/features/eggs/build/*) use.
 *
 * Egg frame: origin = the egg's centre (ABSOLUTE ax, az at sea level), x' / z' rotated by `yaw` exactly like a three.js
 * Object3D with rotation.y = yaw (world.x = cos·x' + sin·z', world.z = −sin·x' + cos·z'): +z' = the egg's "front".
 */

export type EggKind = 'duck' | 'skull' | 'bowling' | 'pyramid' | 'ufo' | 'dummy' | 'domino' | 'car';
export const EGG_KINDS: readonly EggKind[] = ['duck', 'skull', 'bowling', 'pyramid', 'ufo', 'dummy', 'domino', 'car'];

export interface EggKindInfo {
  name: string;
  icon: string;
  /** TerrainInfo.isle code the land is shaded as (2 volcanic, 3 sandbar, 4 cliff, 5 resort); 0 = no land. */
  code: number;
  /** Plateau height (m above sea level). */
  top: number;
  /** Land half extent (m: farthest dry point from the centre). */
  land: number;
  /** Influence radius (land + underwater flanks, m). */
  ext: number;
  blurb: string;
}

export const EGG_INFO: Readonly<Record<EggKind, EggKindInfo>> = {
  duck: { name: 'Duck Island', icon: '🦆', code: 3, top: 1.6, land: 420, ext: 760, blurb: 'a 120 m rubber duck bobbing in open water' },
  skull: { name: 'Skull Island', icon: '💀', code: 4, top: 7, land: 380, ext: 820, blurb: 'a 300 m rock skull: fly through its eyes' },
  bowling: { name: 'Bowling Island', icon: '🎳', code: 5, top: 3, land: 400, ext: 840, blurb: 'a 600 m lane, ten 50 m pins, a 30 m ball' },
  pyramid: { name: 'Pyramid Island', icon: '🔺', code: 3, top: 3, land: 400, ext: 840, blurb: 'a stepped 400 m pyramid with a gold cap' },
  ufo: { name: 'Crashed UFO', icon: '🛸', code: 2, top: 14, land: 330, ext: 770, blurb: 'a 180 m saucer in a smoking crater. Do not poke it' },
  dummy: { name: 'Golden Dummy', icon: '🏆', code: 5, top: 4, land: 230, ext: 670, blurb: 'a 220 m gold crash-test dummy, saluting' },
  domino: { name: 'Domino Island', icon: '🁫', code: 5, top: 3, land: 225, ext: 665, blurb: '300 dominoes, 14 m tall, in a spiral' },
  car: { name: 'Car Island', icon: '🚗', code: 5, top: 12, land: 1300, ext: 1750, blurb: 'a 2.4 km island shaped like a car' },
};

/** Largest `ext` of any kind (neighbourhood padding). */
export const EGG_MAX_EXT = 1750;

/** Placement (spec): slot k at 9 + 3.5·k km, sea ≥ 1.5 km offshore, spiral ≤ 10 km; repeats beyond 45 km. */
export const EGG_PLACE = {
  r0: 9000,
  dr: 3500,
  offshore: 1500,
  spiralMax: 10000,
  spiralStep: 500,
  repeatFrom: 45000,
  repeatCell: 12000,
  repeatChance: 0.15,
  repeatSameKind: 40000,
} as const;

const sst = (a: number, b: number, x: number): number => {
  const t = (x - a) / (b - a);
  const c = t < 0 ? 0 : t > 1 ? 1 : t;
  return c * c * (3 - 2 * c);
};

function roundRect(x: number, z: number, hx: number, hz: number, r: number): number {
  const qx = (x < 0 ? -x : x) - hx + r;
  const qz = (z < 0 ? -z : z) - hz + r;
  const ox = qx > 0 ? qx : 0;
  const oz = qz > 0 ? qz : 0;
  const inside = qx > qz ? qx : qz;
  return Math.sqrt(ox * ox + oz * oz) + (inside < 0 ? inside : 0) - r;
}

// ─────────────────────────────── layout numbers (shared with the builders) ───────────────────────────────

/** Duck Island's viewing islet (egg frame): a sandbar behind the duck. */
export const DUCK_ISLET = { z: -330, r: 75 } as const;

/** Bowling lane (egg frame): lane half width / half length, the ball cradle and the pin deck. */
export const BOWL = {
  laneHX: 80,
  laneHZ: 370,
  /** car start (z'), the approach wedge (z0 → z1, rises to `h`), the cradle wedge (z1 → z2, falls 6° toward +z'). */
  startZ: -350,
  rampZ0: -300,
  rampZ1: -215,
  rampZ2: -120,
  rampH: 10,
  rampHW: 34,
  ballR: 15,
  pinZ: 225,
  pinRow: 31,
  pinH: 50,
} as const;

/** Domino spiral (egg frame): Archimedean, outer end first. */
export const DOMINO = { count: 300, lowCount: 150, spacing: 9, r0: 42, armGap: 28, w: 7, h: 14, t: 2, mass: 25000 } as const;

/**
 * The domino spiral (egg frame): x', z', yaw' (the fall direction = (sin yaw', cos yaw')) per domino, outer end first
 * (index 0 = the first to fall). Pure, cached per count.
 */
const SPIRALS = new Map<number, Float64Array>();
export function dominoLayout(count: number): Float64Array {
  let L = SPIRALS.get(count);
  if (L) return L;
  L = new Float64Array(count * 3);
  const b = DOMINO.armGap / (Math.PI * 2);
  // walk inward from the outer radius so the chain ends near the centre
  const total = (count - 1) * DOMINO.spacing;
  const r1 = Math.sqrt(DOMINO.r0 * DOMINO.r0 + 2 * b * total);
  let th = (r1 - DOMINO.r0) / b; // θ at the outer end (r = r0 + bθ)
  for (let i = 0; i < count; i++) {
    const r = DOMINO.r0 + b * th;
    const x = Math.cos(th) * r;
    const z = Math.sin(th) * r;
    // direction of travel (θ decreasing): d/dθ of (r cos θ, r sin θ) negated
    const dx = -(b * Math.cos(th) - r * Math.sin(th));
    const dz = -(b * Math.sin(th) + r * Math.cos(th));
    L[i * 3] = x;
    L[i * 3 + 1] = z;
    L[i * 3 + 2] = Math.atan2(dx, dz);
    th -= DOMINO.spacing / Math.sqrt(r * r + b * b);
    if (th < 0) th = 0;
  }
  SPIRALS.set(count, L);
  return L;
}

/** Skull (egg frame): faces +z'. Eye tunnels: entry centres, dive slope (10°, the `fly … target` glide), radius. */
export const SKULL = { eyeX: 50, eyeY: 175, eyeZ: 118, tunnelR: 30, colliderR: 34, slope: (10 * Math.PI) / 180, height: 300 } as const;

/** Crashed UFO (egg frame): crater + saucer. */
export const UFO_EGG = { craterR: 150, craterD: 12, rimR: 168, rimH: 6, saucerR: 90, tilt: 0.3, sink: 10 } as const;
/** The saucer centre's height (m): crater floor + sink. */
export const UFO_Y = 14 - UFO_EGG.craterD + UFO_EGG.sink;

/** Car island (egg frame, front = +z'). */
export const CARI = {
  hw: 480,
  hl: 1200,
  corner: 230,
  wheelX: 470,
  wheelZ: 760,
  tyreR: 175,
  hubR: 95,
  roofZ: -80,
  roofHX: 330,
  roofHZ: 420,
  roofH: 30,
  lightX: 330,
  lightZ: 1110,
} as const;

// ─────────────────────────────── the island masks ───────────────────────────────

export interface EggLand {
  /** Height (m). */
  h: number;
  /** Signed shore distance (m, > 0 on land). */
  coast: number;
  /** Normalised radius (0 centre, 1 shore, > 1 offshore). */
  q: number;
  cliff: number;
  /** Shading extra (resort strip / volcanic crater). */
  k: number;
}

/** Offshore profile beyond the shore (d m out): shelf, then below the deepest seabed before `ext`. */
function offshore(d: number, steep: number): number {
  return -(0.6 + steep * 0.4 * d + 40 * sst(0, 140, d) + 200 * sst(140, 420, d));
}

/**
 * The land of an egg at an egg-frame point (x', z'); `out` filled, returns the height (−1e9 = nothing there).
 * Each mask keeps its land inside `land` and falls below any seabed before `ext`.
 */
export function eggLand(kind: EggKind, x: number, z: number, out: EggLand): number {
  const I = EGG_INFO[kind];
  out.cliff = 0;
  out.k = 0;
  let d: number; // signed distance to the shore (< 0 = land)
  let R: number;
  switch (kind) {
    case 'duck': {
      // the duck floats at the centre; a little sandy viewing islet sits behind it
      const ix = x;
      const iz = z - DUCK_ISLET.z;
      d = Math.sqrt(ix * ix + iz * iz) - DUCK_ISLET.r;
      R = DUCK_ISLET.r;
      if (d > 0 && Math.sqrt(x * x + z * z) < 130) {
        // keep deep water under the duck
        out.coast = -d;
        out.q = 1 + d / R;
        out.h = -60;
        return -60;
      }
      break;
    }
    case 'bowling':
      d = roundRect(x, z, BOWL.laneHX, BOWL.laneHZ + 20, 40);
      R = BOWL.laneHZ;
      break;
    case 'car':
      d = carOutline(x, z);
      R = CARI.hl;
      break;
    default: {
      const r = Math.sqrt(x * x + z * z);
      // a little wobble so a round island doesn't look turned on a lathe (pure function of the angle)
      const a = Math.atan2(z, x);
      R = I.land * (1 + 0.035 * Math.sin(a * 3 + 1.3) + 0.02 * Math.sin(a * 7 - 0.4));
      d = r - R;
    }
  }
  out.coast = -d;
  out.q = 1 + d / R;
  if (d > 0) {
    out.cliff = kind === 'skull' || kind === 'car' ? 1 : 0;
    out.h = offshore(d, kind === 'skull' || kind === 'car' ? 2 : 1);
    return out.h;
  }
  let h = I.top;
  const e = -d; // metres inland
  if (kind === 'skull' || kind === 'car') {
    // cliffs straight into the sea
    h = I.top * sst(0, 16, e);
    out.cliff = 1 - sst(10, 20, e);
  } else {
    h = 0.5 + (I.top - 0.5) * sst(0, 45, e);
  }
  if (kind === 'ufo') {
    const r = Math.sqrt(x * x + z * z);
    const U = UFO_EGG;
    if (r < U.craterR) {
      const t = r / U.craterR;
      h -= U.craterD * (1 - t * t);
    }
    const rr = (r - U.rimR) / 32;
    h += U.rimH * Math.exp(-rr * rr);
    out.k = 1 - sst(U.craterR * 0.9, U.rimR + 20, r);
  } else if (kind === 'car') {
    h = carHeight(x, z, h);
    out.k = 1;
  } else if (I.code === 5) {
    out.k = sst(0, 30, e); // the pale prepared strip (no scatter, gravel surface)
  }
  out.h = h;
  return h;
}

function carBody(x: number, z: number): number {
  const C = CARI;
  // the nose and the tail taper a little (top view of a coupé)
  const az = z < 0 ? -z : z;
  const taper = 1 - 0.14 * sst(C.hl * 0.55, C.hl, az) * (z > 0 ? 1 : 0.6);
  return roundRect(x / taper, z, C.hw, C.hl, C.corner);
}

/** Signed distance to the car island's outline (body ∪ the four wheels). */
export function carOutline(x: number, z: number): number {
  const C = CARI;
  let d = carBody(x, z);
  const wx = (x < 0 ? -x : x) - C.wheelX;
  const wz = (z < 0 ? -z : z) - C.wheelZ;
  const w = Math.sqrt(wx * wx + wz * wz) - C.tyreR;
  if (w < d) d = w;
  return d;
}

/** The car island's relief on top of the 12 m deck: roof plateau, windshield + rear-window lagoons, wheel hubs. */
function carHeight(x: number, z: number, h: number): number {
  const C = CARI;
  // roof (cabin): +roofH over 40 m of slope
  const roof = roundRect(x, z - C.roofZ, C.roofHX, C.roofHZ, 170);
  if (roof < 40) h += C.roofH * sst(40, 0, roof);
  // windshield / rear window: shallow glassy lagoons just outside the roof
  const ws = roundRect(x, z - (C.roofZ + C.roofHZ + 62), C.roofHX - 30, 40, 30);
  const rw = roundRect(x, z - (C.roofZ - C.roofHZ - 52), C.roofHX - 50, 30, 25);
  const glass = ws < rw ? ws : rw;
  if (glass < 12) h = h + (-2.5 - h) * sst(12, -6, glass);
  // wheels: tyre ring (dark rock, a little lower) and the round hub lagoon
  const wx = (x < 0 ? -x : x) - C.wheelX;
  const wz = (z < 0 ? -z : z) - C.wheelZ;
  const wr = Math.sqrt(wx * wx + wz * wz);
  if (wr < C.tyreR) {
    if (wr < C.hubR + 14) h = h + (-8 - h) * sst(C.hubR + 14, C.hubR - 10, wr);
  }
  return h;
}
