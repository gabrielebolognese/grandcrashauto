import type { BodyRecipe, VehicleDef } from '../types';

/**
 * V01 · Recipe → side profile. Pure numbers (no THREE): the body outline (z, y) with wheel arches, the greenhouse
 * polygon, and the key stations (cowl, roof, rear glass, door zone, slice cuts) every builder reads.
 * Vehicles face +Z; zf = front end, zr = rear end; y = 0 is the ground under the vehicle.
 */

export interface Profile {
  L: number; W: number; H: number; zf: number; zr: number; ground: number;
  noseH: number; tailH: number; hoodH: number; belt: number; beltR: number;
  zHood: number; // hood front edge (top of the nose)
  zCowl: number; zAT: number; zRoofR: number; zRG: number; zTail: number;
  oneBox: boolean;
  tumble: number;
  /** Top contour (z, y) front-bottom → over the top → rear-bottom. */
  top: number[][];
  /** Greenhouse polygon (z, y). */
  cabin: number[][];
  /** Door zone (front edge, split for 4 doors or NaN, rear edge); NaN when the vehicle has no side doors. */
  door: [number, number, number];
  /** Slice cuts front|mid and mid|rear. */
  cut1: number; cut2: number;
  /** Bed floor / chassis deck height behind the cab (bed + box vehicles), else NaN. */
  floorY: number;
  bevel: number;
}

const ONE_BOX = new Set(['van', 'bus', 'truck', 'machine', 'trailer']);
const clamp = (x: number, a: number, b: number) => (x < a ? a : x > b ? b : x);
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

export function profileOf(def: VehicleDef): Profile {
  const r = def.body;
  const L = r.length, W = r.width, H = r.height, ground = r.ground;
  const zf = L / 2, zr = -L / 2;
  // service vehicles: car-shaped ones (taxi, police) keep a glass greenhouse, tall ones (ambulance, fire / tow truck) are one-box
  const oneBox = ONE_BOX.has(def.cls) || (r.hoodLen < 0.7 && r.height > 1.85) || (def.cls === 'service' && r.height > 2.1);
  let hood = r.hoodLen, ws = r.wsRake, roof = r.roofLen, rear = r.rearRake, deck = r.deckLen;
  const sum = hood + ws + roof + rear + deck;
  if (sum > L - 0.08) {
    const k = (L - 0.08) / sum;
    hood *= k, ws *= k, roof *= k, rear *= k, deck *= k;
  }
  let slack = L - (hood + ws + roof + rear + deck);
  if (slack > 0.5) {
    hood += (slack - 0.5) * 0.5;
    deck += (slack - 0.5) * 0.5;
    slack = 0.5;
  }
  const noseRun = clamp(slack * 0.45, 0.04, 0.3);
  const tailRun = Math.max(0.04, slack - noseRun);
  const noseH = clamp(r.noseH, ground + 0.12, H - 0.2);
  const hoodH = clamp(r.hoodH, noseH - 0.05, H - 0.25);
  const belt = hoodH;
  const beltR = oneBox ? belt : Math.min(H - 0.3, belt + 0.03 + r.wedge * 0.1);
  const zHood = zf - noseRun;
  const zCowl = zHood - hood;
  const zAT = zCowl - ws;
  const zRoofR = zAT - roof;
  const zRG = zRoofR - rear;
  const zTail = zr + tailRun;
  const tailH = clamp(r.tailH, ground + 0.12, H - 0.15);
  const rn = 0.035 + 0.17 * r.round;
  const rt = 0.03 + 0.12 * r.round;

  // ── top contour
  const top: number[][] = [];
  top.push([zf - 0.025, ground + 0.05], [zf, ground + (noseH - ground) * 0.35], [zf, noseH - rn * 0.75], [zf - noseRun * 0.4, noseH - rn * 0.18], [zHood, noseH]);
  // hood crown
  top.push([zHood - hood * 0.5, lerp(noseH, hoodH, 0.62) + 0.015 * r.round]);
  top.push([zCowl, hoodH]);
  let floorY = NaN;
  if (r.bed || r.box) {
    // cab back, then the bed floor / chassis deck to the tail, with a wheel tub over every axle back there
    floorY = r.bed ? Math.max(ground + 0.3, beltR - r.bed.h) : ground + 0.28;
    top.push([zRG, beltR], [zRG - 0.02, floorY]);
    const bev = 0.018 + 0.045 * r.round;
    const tubs = def.axles.filter((a) => a.z < zRG - 0.3).sort((a, b) => b.z - a.z);
    for (const a of tubs) {
      const ra = a.radius + 0.06 + bev;
      const tubTop = a.radius + ra + 0.07;
      if (tubTop <= floorY) continue;
      const z0 = Math.min(zRG - 0.06, a.z + ra + 0.08), z1 = Math.max(zr + 0.06, a.z - ra - 0.08);
      top.push([z0, floorY], [z0 - 0.04, tubTop], [z1 + 0.04, tubTop], [z1, floorY]);
    }
    top.push([zr + 0.02, floorY], [zr, floorY - 0.04]);
    top.push([zr, ground + 0.2], [zr + 0.02, ground + 0.05]);
  } else {
    top.push([zRG, beltR]);
    if (deck > 0.2) top.push([lerp(zRG, zTail, 0.55), lerp(beltR, tailH, 0.4) + 0.01 * r.round]);
    top.push([zTail, tailH], [zr + tailRun * 0.3, tailH - rt * 0.25], [zr, tailH - rt * 0.8]);
    top.push([zr, ground + (tailH - ground) * 0.3], [zr + 0.025, ground + 0.05]);
  }

  // ── greenhouse
  const rr = 0.03 + 0.11 * r.round;
  const cabin: number[][] = [
    [zCowl + 0.03, belt - 0.03],
    [zAT + rr * 0.55, H - rr * 0.45],
    [zAT - rr * 0.45, H],
    [zRoofR + rr * 0.45, H],
    [zRoofR - rr * 0.55, H - rr * 0.45],
    [zRG - 0.03, beltR - 0.03],
  ];
  if (oneBox && rear < 0.12) {
    // square back (vans, buses): no corner rounding to shave off the rear face
    cabin[4] = [zRoofR - 0.01, H - rr * 0.3];
  }

  // ── doors + slices
  const ax = def.axles;
  const fa = ax[0];
  const ra0 = fa ? fa.radius + 0.07 : 0.4;
  const last = ax[ax.length - 1];
  let door: [number, number, number] = [NaN, NaN, NaN];
  let cut1 = lerp(zr, zf, 0.68), cut2 = lerp(zr, zf, 0.32);
  if (r.doors > 0 && fa && last && def.cls !== 'bus') {
    const dF = Math.min(zCowl + 0.04, fa.z - ra0 - 0.04);
    const rearArch = last.z + last.radius + 0.1;
    let dR: number;
    let split = NaN;
    if (oneBox) {
      // cab doors only (vans, trucks): one door per side from the cowl back over the cab
      dR = Math.max(rearArch, dF - clamp((dF - zRoofR) * 0.55, 0.8, 1.25));
      if (r.doors >= 4 && dF - dR > 1.7) split = (dF + dR) / 2;
    } else if (r.doors >= 4) {
      dR = Math.max(rearArch, zRG + 0.08);
      split = lerp(dF, dR, 0.52);
    } else {
      dR = Math.max(rearArch, dF - clamp((dF - rearArch) * 0.66, 0.9, 1.35));
    }
    if (dF - dR > 0.5) {
      door = [dF, split, dR];
      cut1 = dF;
      cut2 = dR;
    }
  }
  return {
    L, W, H, zf, zr, ground, noseH, tailH, hoodH, belt, beltR, zHood, zCowl, zAT, zRoofR, zRG, zTail, oneBox,
    tumble: oneBox ? 0.015 : 0.06 + 0.06 * r.round, top, cabin, door, cut1, cut2, floorY,
    bevel: 0.018 + 0.045 * r.round,
  };
}

/** Body outline = top contour + bottom edge (rear → front) with a semicircular arch over each axle. */
export function outline(p: Profile, def: VehicleDef, archSegs: number, archPad: number): number[][] {
  const pts = p.top.map((q) => [q[0], q[1]]);
  const yb = p.ground;
  const axles = [...def.axles].sort((a, b) => a.z - b.z);
  for (const a of axles) {
    // the arch never cuts through the top (low hoods over big wheels: a tighter arch)
    const roomTop = topMax(p, a.z) - 0.045 - a.radius;
    const ra = Math.max(a.radius + 0.012, Math.min(a.radius + 0.06 + archPad, roomTop));
    if (yb >= a.radius + ra * 0.96) continue; // the wheel sits fully under the body
    const d = Math.asin(clamp((a.radius - yb) / ra, -0.99, 0.99));
    const a0 = Math.PI + d, a1 = -d;
    for (let k = 0; k <= archSegs; k++) {
      const t = a0 + ((a1 - a0) * k) / archSegs;
      pts.push([a.z + ra * Math.cos(t), a.radius + ra * Math.sin(t)]);
    }
  }
  return pts;
}

/** Highest y of the top contour over z (any segment spanning z). */
export function topMax(p: Profile, z: number): number {
  const t = p.top;
  let best = -Infinity;
  for (let i = 0; i < t.length - 1; i++) {
    const a = t[i], b = t[i + 1];
    const lo = Math.min(a[0], b[0]), hi = Math.max(a[0], b[0]);
    if (z < lo || z > hi) continue;
    const k = hi - lo < 1e-6 ? 1 : (z - a[0]) / (b[0] - a[0]);
    const y = hi - lo < 1e-6 ? Math.max(a[1], b[1]) : a[1] + (b[1] - a[1]) * k;
    if (y > best) best = y;
  }
  return Number.isFinite(best) ? best : p.belt;
}

/** Sutherland–Hodgman clip of a (z-monotone) polygon to z ∈ [z0, z1]. */
export function clipZ(poly: number[][], z0: number, z1: number): number[][] {
  const clip = (src: number[][], keep: (z: number) => boolean, zc: number): number[][] => {
    const out: number[][] = [];
    for (let i = 0; i < src.length; i++) {
      const a = src[i], b = src[(i + 1) % src.length];
      const ka = keep(a[0]), kb = keep(b[0]);
      if (ka) out.push(a);
      if (ka !== kb) {
        const t = (zc - a[0]) / (b[0] - a[0] || 1e-9);
        out.push([zc, a[1] + (b[1] - a[1]) * t]);
      }
    }
    return out;
  };
  return clip(clip(poly, (z) => z >= z0, z0), (z) => z <= z1, z1);
}

/** y of the top contour at z (hood / beltline / deck range; linear between contour points). */
export function topAt(p: Profile, z: number): number {
  const t = p.top;
  // the monotone run is from the hood front edge (index 4) to the tail top
  for (let i = 4; i < t.length - 1; i++) {
    const a = t[i], b = t[i + 1];
    if ((z <= a[0] && z >= b[0]) || (z >= a[0] && z <= b[0])) {
      const k = (z - a[0]) / (b[0] - a[0] || 1e-9);
      return a[1] + (b[1] - a[1]) * k;
    }
  }
  return p.belt;
}

/** Greenhouse half-width at height y (tumblehome). */
export function cabinHalf(p: Profile, r: BodyRecipe, y: number): number {
  const base = p.W / 2 - r.cabinInset;
  const t = clamp((y - p.belt) / Math.max(0.05, p.H - p.belt), 0, 1);
  return base * (1 - p.tumble * t);
}
