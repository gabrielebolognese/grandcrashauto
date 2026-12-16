import * as THREE from 'three';
import { box, cyl, cylX, cylZ, extrude, lathe } from '../../../world/props/GeoBuilder';
import { PART, QUIRK, type VehicleDef } from '../types';
import { M, seg, VehGeoBuilder } from './VehGeoBuilder';
import { cabinHalf, clipZ, outline, profileOf, topAt, type Profile } from './recipe';
import { len2 } from '../../../core/math';

/**
 * V01 · Vehicle geometry from a recipe. L0 (1.5–2.5k tris, sliced body + proud doors / hood / trunk over a dark
 * cavity, greenhouse, pillars, bumpers, lamps, extras, personality quirks; NO wheels: they are one shared instanced
 * mesh), L1 (≈ 150–300 tris, wheels baked), far class silhouettes (≈ 120 tris, scaled per instance) and the unit
 * wheel. All in the aVeh layout of VehGeoBuilder. Builds are cached per def (FleetRenderer).
 */

const PAINT = 0xffffff;
const GLASS = 0x223040;
const CAVITY = 0x17191c;
const TRIM = 0x2c3036;
const CHROME = 0xc9ced3;
const HEAD = 0xfff3d9;
const TAIL = 0xe2251f;
const AMBER = 0xff9a2a;
const DARK = 0x15171a;
const UNDER = 0x121417;
const TYRE = 0x1b1d20;
const CREAM = 0xf2eee4;
const LAMP = 0.25;
const BEACON = 0.15;

const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

/** Side profile (z, y) extruded across the width (x). */
function side(pts: number[][], width: number, bevel: number, curve = 2): THREE.BufferGeometry {
  return extrude(dedupe(pts), width, bevel, curve).rotateY(-Math.PI / 2);
}

function dedupe(pts: number[][]): number[][] {
  const out: number[][] = [];
  for (const q of pts) {
    const l = out[out.length - 1];
    if (l && Math.abs(l[0] - q[0]) < 1e-4 && Math.abs(l[1] - q[1]) < 1e-4) continue;
    out.push(q);
  }
  const f = out[0], l = out[out.length - 1];
  if (out.length > 3 && Math.abs(f[0] - l[0]) < 1e-4 && Math.abs(f[1] - l[1]) < 1e-4) out.pop();
  return out;
}

/** Tumblehome: lean the greenhouse sides inward above the beltline (in place). */
function tumble(g: THREE.BufferGeometry, p: Profile): THREE.BufferGeometry {
  const pos = g.getAttribute('position') as THREE.BufferAttribute;
  const span = Math.max(0.05, p.H - p.belt);
  for (let i = 0; i < pos.count; i++) {
    const y = pos.getY(i);
    const t = Math.min(1, Math.max(0, (y - p.belt) / span));
    pos.setX(i, pos.getX(i) * (1 - p.tumble * t));
  }
  g.deleteAttribute('normal');
  g.computeVertexNormals();
  return g;
}

export interface BuiltGeo {
  geo: THREE.BufferGeometry;
  tris: number;
  /** Per part bit: centre xyz + half extents xyz (local), NaN when the part has no triangles. */
  partBox: Float32Array;
}

function finish(b: VehGeoBuilder): BuiltGeo {
  const geo = b.build();
  const partBox = new Float32Array(16 * 6).fill(NaN);
  for (let i = 0; i < 16; i++) {
    const mn = i * 3;
    if (!(b.partMax[mn] >= b.partMin[mn])) continue;
    for (let k = 0; k < 3; k++) {
      partBox[i * 6 + k] = (b.partMin[mn + k] + b.partMax[mn + k]) / 2;
      partBox[i * 6 + 3 + k] = Math.max(0.03, (b.partMax[mn + k] - b.partMin[mn + k]) / 2);
    }
  }
  return { geo, tris: b.triangles, partBox };
}

// ─────────────────────────────── L0 ───────────────────────────────
/** V03: a custom build that already carries the aVeh layout (VehGeoBuilder output) is used as-is. */
function passThrough(g: THREE.BufferGeometry): BuiltGeo | null {
  const veh = g.getAttribute('aVeh') as THREE.BufferAttribute | undefined;
  const pos = g.getAttribute('position') as THREE.BufferAttribute | undefined;
  if (!veh || !pos || !g.getAttribute('color') || !g.getAttribute('normal')) return null;
  const mn = new Float32Array(16 * 3).fill(Infinity);
  const mx = new Float32Array(16 * 3).fill(-Infinity);
  for (let i = 0; i < pos.count; i++) {
    const part = Math.max(0, Math.min(15, Math.round(veh.getY(i)))) * 3;
    const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
    if (x < mn[part]) mn[part] = x;
    if (y < mn[part + 1]) mn[part + 1] = y;
    if (z < mn[part + 2]) mn[part + 2] = z;
    if (x > mx[part]) mx[part] = x;
    if (y > mx[part + 1]) mx[part + 1] = y;
    if (z > mx[part + 2]) mx[part + 2] = z;
  }
  const partBox = new Float32Array(16 * 6).fill(NaN);
  for (let i = 0; i < 16; i++) {
    if (!(mx[i * 3] >= mn[i * 3])) continue;
    for (let k = 0; k < 3; k++) {
      partBox[i * 6 + k] = (mn[i * 3 + k] + mx[i * 3 + k]) / 2;
      partBox[i * 6 + 3 + k] = Math.max(0.03, (mx[i * 3 + k] - mn[i * 3 + k]) / 2);
    }
  }
  if (!g.boundingSphere) g.computeBoundingSphere();
  if (!g.boundingBox) g.computeBoundingBox();
  return { geo: g, tris: Math.floor(pos.count / 3), partBox };
}

export function buildL0(def: VehicleDef): BuiltGeo {
  if (def.build) {
    const g = def.build(0);
    const own = passThrough(g);
    if (own) return own;
    const b = new VehGeoBuilder(0, 0);
    b.add(g, PAINT, { paint: 1, part: PART.mid });
    return finish(b);
  }
  if (def.cls === 'kart') return buildKart(def, 0);
  const r = def.body;
  const p = profileOf(def);
  const b = new VehGeoBuilder(0.22, 0.2);
  const W = p.W;
  const bev = p.bevel;
  const ex = new Set(r.extras ?? []);
  const bodyPoly = outline(p, def, 7, bev);
  const hasHood = !p.oneBox && p.zHood - p.zCowl > 0.35;
  const hasTrunk = !p.oneBox && !r.bed && !r.box && p.zRG - p.zTail > 0.25;
  const doorsOn = !Number.isNaN(p.door[0]);
  const bus = def.cls === 'bus';

  // ── body: three slices (front / mid / rear); the dark cavity sits under hood, doors and trunk lid
  const front = clipZ(bodyPoly, p.cut1, p.zf + 1);
  const mid = clipZ(bodyPoly, p.cut2, p.cut1);
  const rear = clipZ(bodyPoly, p.zr - 1, p.cut2);
  if (front.length >= 3) {
    b.add(side(front, W, bev), PAINT, {
      paint: 1, part: PART.front,
      triColor: hasHood ? (_cx, cy, cz, _nx, ny) => (ny > 0.45 && cz < p.zHood + 0.02 && cz > p.zCowl - 0.06 && cy > p.noseH - 0.25 ? CAVITY : null) : undefined,
    });
  }
  if (mid.length >= 3) {
    b.add(side(mid, W, bev), PAINT, {
      paint: 1, part: PART.mid,
      triColor: doorsOn ? (_cx, cy, _cz, nx) => (Math.abs(nx) > 0.6 && cy < p.belt ? CAVITY : null) : undefined,
    });
  }
  if (rear.length >= 3) {
    b.add(side(rear, W, bev), PAINT, {
      paint: 1, part: PART.rear,
      triColor: hasTrunk ? (_cx, cy, cz, _nx, ny) => (ny > 0.45 && cz > p.zTail - 0.03 && cz < p.zRG + 0.06 && cy > p.tailH - 0.25 ? CAVITY : null) : undefined,
    });
  }

  // ── greenhouse (glass for cars, painted upper body for one-box vehicles)
  const Wg = W - 2 * r.cabinInset;
  if (r.open) {
    openTop(b, def, p, Wg, ex);
  } else {
    const cab = tumble(side(p.cabin, Wg, p.oneBox ? 0.03 : 0.02, 2), p);
    if (p.oneBox) b.add(cab, PAINT, { paint: 1, part: PART.roof });
    else b.add(cab, GLASS, { paint: 0.5, part: PART.glass });
  }
  if (r.open) {
    // V02 open tops: windshield frame, cockpit, seats (openTop)
  } else if (!p.oneBox) {
    const hw = cabinHalf(p, r, p.H);
    b.add(box(hw * 2 + 0.04, 0.05, p.zAT - p.zRoofR + 0.06), PAINT, { paint: 1, part: PART.roof }, M(0, p.H - 0.012, (p.zAT + p.zRoofR) / 2));
    for (const s of [-1, 1]) {
      const pillar = (z0: number, y0: number, z1: number, y1: number, t: number) =>
        b.add(box(1, 1, 1), PAINT, { paint: 1, part: PART.roof }, seg(s * (cabinHalf(p, r, y0) + 0.006), y0, z0, s * (cabinHalf(p, r, y1) + 0.006), y1, z1, 0.05, t));
      pillar(p.zCowl + 0.02, p.belt - 0.01, p.zAT, p.H - 0.01, 0.07);
      pillar(p.zRoofR + 0.02, p.H - 0.01, p.zRG - 0.02, p.beltR - 0.01, 0.13);
      if (doorsOn) {
        const bz = Number.isNaN(p.door[1]) ? p.door[2] + 0.03 : p.door[1];
        if (bz < p.zAT - 0.2 && bz > p.zRoofR + 0.1) pillar(bz, p.belt - 0.01, bz - 0.04, p.H - 0.01, 0.09);
      }
      if (ex.has('stretch')) {
        // limousine: extra pillars along the long roof + a chrome belt strip
        for (const t of [0.3, 0.62]) {
          const z = lerp(p.zAT, p.zRoofR, t);
          pillar(z, p.belt - 0.01, z - 0.03, p.H - 0.01, 0.1);
        }
        b.add(box(0.014, 0.025, p.zCowl - p.zRG), CHROME, { part: PART.mid }, M(s * (W / 2 + 0.024), p.belt - 0.05, (p.zCowl + p.zRG) / 2));
      }
    }
  } else {
    glassOneBox(b, def, p, Wg);
  }

  // ── doors (proud panels; the mid slice under them is the cavity)
  if (doorsOn) {
    const [dF, split, dR] = p.door;
    const sill = p.ground + 0.1;
    const topY = p.belt - 0.035;
    const zones = Number.isNaN(split) ? [[dF, dR]] : [[dF, split], [split, dR]];
    zones.forEach(([z0, z1], k) => {
      for (const s of [1, -1]) {
        const part = k === 0 ? (s > 0 ? PART.doorL : PART.doorR) : s > 0 ? PART.doorL2 : PART.doorR2;
        b.add(box(0.04, topY - sill, z0 - z1 - 0.012), PAINT, { paint: 1, part }, M(s * (W / 2), (topY + sill) / 2, (z0 + z1) / 2));
        b.add(box(0.03, 0.03, 0.13), DARK, { part }, M(s * (W / 2 + 0.025), topY - 0.1, z1 + 0.2));
      }
    });
    for (const s of [1, -1]) {
      b.add(box(0.14, 0.09, 0.11), PAINT, { paint: 1, part: s > 0 ? PART.doorL : PART.doorR }, M(s * (W / 2 + 0.085), p.belt + 0.06, dF - 0.14));
    }
  } else if (bus) {
    // glass folding doors on the curb side (−X): front + middle
    // front door: ahead of the front axle (city bus) or, behind a hood, just behind the front wheel (school bus)
    const fa = def.axles[0];
    let zDoor = Math.min(p.zf - 0.75, p.zCowl - 0.66);
    if (fa && Math.abs(zDoor - fa.z) < fa.radius + 0.7) zDoor = fa.z - (fa.radius + 0.7);
    const busDoors = [zDoor];
    if (!ex.has('oneDoor')) busDoors.push(lerp(p.zf, p.zr, 0.47));
    for (const zc of busDoors) {
      b.add(box(0.04, p.H - 0.55 - p.ground, 1.15), GLASS, { paint: 0.5, part: PART.doorR }, M(-W / 2 - 0.006, (p.H - 0.45 + p.ground + 0.1) / 2, zc));
      b.add(box(0.05, p.H - 0.5 - p.ground, 0.05), TRIM, { part: PART.doorR }, M(-W / 2 - 0.012, (p.H - 0.45 + p.ground + 0.1) / 2, zc));
    }
  }

  // ── hood, trunk lid, tailgate
  if (hasHood) b.add(lid(p, p.zHood, p.zCowl + 0.01, W + 0.004), PAINT, { paint: 1, part: PART.hood });
  if (hasTrunk) b.add(lid(p, p.zRG - 0.01, p.zTail, W + 0.004), PAINT, { paint: 1, part: PART.trunk });
  else if (!r.bed && !r.box) {
    const y0 = p.ground + 0.3;
    const y1 = Math.max(y0 + 0.2, p.beltR - 0.04);
    b.add(box(W - 0.16, y1 - y0, 0.04), PAINT, { paint: 1, part: PART.trunk }, M(0, (y0 + y1) / 2, p.zr - 0.006));
  }

  // ── bumpers, plates, grille, lamps
  const trimC = r.trim === 'chrome' ? CHROME : r.trim === 'black' ? TRIM : PAINT;
  const trimP = r.trim === 'body' ? 1 : 0;
  const bh = p.oneBox ? 0.3 : 0.17;
  const by = p.ground + bh * 0.5;
  const bumper = (z: number, sgn: number, part: number) =>
    b.add(side([[-0.08 * sgn, -bh / 2], [0.06 * sgn, -bh / 2], [0.09 * sgn, 0], [0.06 * sgn, bh / 2], [-0.08 * sgn, bh / 2]], W * 0.985, 0.012, 1), trimC, { paint: trimP, part }, M(0, by, z));
  bumper(p.zf - 0.03, 1, PART.bumperF);
  bumper(p.zr + 0.03, -1, PART.bumperR);
  b.add(box(0.46, 0.11, 0.02), 0xf2efe4, { part: PART.bumperF }, M(0, by + 0.01, p.zf + 0.065));
  b.add(box(0.46, 0.11, 0.02), 0xf2efe4, { part: PART.bumperR }, M(0, Math.max(by + bh * 0.5 + 0.1, p.ground + 0.3), p.zr - 0.02));
  const hlY = Math.max(p.ground + 0.22, (p.oneBox ? Math.min(p.noseH, p.belt) : p.noseH) - 0.12);
  const tlY = Math.max(p.ground + 0.25, (r.bed || r.box ? p.floorY + 0.1 : p.tailH) - 0.12);
  b.add(box(W * 0.4, Math.max(0.08, (p.noseH - p.ground) * 0.28), 0.04), r.trim === 'chrome' ? CHROME : 0x16191c, { part: PART.front }, M(0, hlY - 0.05, p.zf + 0.004));
  lamps(b, r.lamps, W, hlY, tlY, p, def);

  // ── underbody, wheel wells, exhaust
  b.add(box(W - 0.25, 0.08, p.L - 0.5), UNDER, { part: PART.misc }, M(0, p.ground + 0.04, 0));
  for (const a of ex.has('monsterChassis') ? [] : def.axles) {
    const tw = a.dual ? a.width * 2 + 0.04 : a.width;
    const wellW = Math.max(0.3, a.halfTrack * 2 - tw - 0.1);
    b.add(box(wellW, a.radius * 1.5, a.radius * 1.9), DARK, { part: PART.misc, ao: false }, M(0, a.radius + 0.05, a.z));
  }
  if (def.sound !== 'electric') b.add(cylZ(0.04, 0.22, 6), CHROME, { part: PART.bumperR }, M(W / 2 - 0.35, p.ground + 0.1, p.zr - 0.02));

  // ── bed / box
  if (r.bed) bed(b, p, W);
  if (r.box) cargoBox(b, p, r.box, ex);

  // ── extras (part 13)
  extras(b, def, p, ex, Wg);
  // ── personality quirks (shown per instance)
  quirks(b, def, p, Wg);
  return finish(b);
}

/** A 2–4 cm thick lid following the top contour between z0 (front) and z1. */
function lid(p: Profile, z0: number, z1: number, width: number): THREE.BufferGeometry {
  const N = 4;
  const up: number[][] = [];
  const lo: number[][] = [];
  for (let i = 0; i <= N; i++) {
    const z = lerp(z0, z1, i / N);
    const y = topAt(p, z);
    up.push([z, y + 0.018]);
    lo.push([z, y - 0.026]);
  }
  return side([...up, ...lo.reverse()], width, 0.012, 1);
}

function lamps(b: VehGeoBuilder, style: string, W: number, hlY: number, tlY: number, p: Profile, def: VehicleDef): void {
  const xo = W / 2 - 0.3;
  for (const s of [-1, 1]) {
    if (style === 'round') {
      b.add(cylZ(0.095, 0.06, 10), HEAD, { paint: LAMP, part: PART.front }, M(s * xo, hlY, p.zf - 0.005));
      b.add(cylZ(0.085, 0.06, 10), TAIL, { paint: LAMP, part: PART.rear }, M(s * xo, tlY, p.zr + 0.005));
    } else if (style === 'bar') {
      if (s > 0) {
        b.add(box(W * 0.82, 0.06, 0.05), HEAD, { paint: LAMP, part: PART.front }, M(0, hlY, p.zf - 0.005));
        b.add(box(W * 0.86, 0.07, 0.05), TAIL, { paint: LAMP, part: PART.rear }, M(0, tlY, p.zr + 0.005));
      }
    } else {
      const sq = style === 'square';
      b.add(box(sq ? 0.3 : 0.42, sq ? 0.16 : 0.07, 0.06), HEAD, { paint: LAMP, part: PART.front }, M(s * xo, hlY, p.zf - 0.008));
      if (p.oneBox && !def.body.bed && !def.body.box) b.add(box(0.14, 0.42, 0.06), TAIL, { paint: LAMP, part: PART.rear }, M(s * (W / 2 - 0.11), tlY + 0.12, p.zr + 0.006));
      else b.add(box(sq ? 0.3 : 0.44, sq ? 0.14 : 0.08, 0.06), TAIL, { paint: LAMP, part: PART.rear }, M(s * xo, tlY, p.zr + 0.006));
    }
    b.add(box(0.12, 0.05, 0.05), AMBER, { part: PART.front }, M(s * (W / 2 - 0.1), hlY - 0.07, p.zf - 0.01));
  }
}

function glassOneBox(b: VehGeoBuilder, def: VehicleDef, p: Profile, Wg: number): void {
  const r = def.body;
  // windshield: along the greenhouse front edge, pushed 1.5 cm out
  const az = p.zCowl, ay = p.belt, bz = p.zAT, by = p.H;
  const dz = bz - az, dy = by - ay;
  const len = len2(dz, dy) || 1;
  const nz = dy / len, ny = -dz / len;
  const pa = (t: number, o: number) => [az + dz * t + nz * o, ay + dy * t + ny * o];
  const [z0, y0] = pa(0.08, 0.016);
  const [z1, y1] = pa(def.cls === 'bus' ? 0.94 : 0.9, 0.016);
  b.add(box(1, 1, 1), GLASS, { paint: 0.5, part: PART.glass }, seg(0, y0, z0, 0, y1, z1, Wg * 0.9, 0.03));
  if ((r.decks ?? 1) === 2) {
    // V02 double-decker: the upper deck floor shows across the front, splitting the glass into two decks
    const yb = (p.belt + p.H) / 2;
    const zb = az + dz * ((yb - ay) / (dy || 1)) + nz * 0.035;
    b.add(box(Wg * 0.95, 0.26, 0.05), PAINT, { paint: 1, part: PART.roof }, M(0, yb, zb));
  }
  // side windows: cab window + passenger rows (one or two decks)
  const rows = r.windowRows ?? 0;
  const decks = r.decks ?? 1;
  const bands: [number, number][] = decks === 2 ? [[p.belt + 0.1, (p.belt + p.H) / 2 - 0.12], [(p.belt + p.H) / 2 + 0.12, p.H - 0.2]] : [[p.belt + 0.1, p.H - 0.22]];
  const cabEnd = Number.isNaN(p.door[0]) ? p.zAT - 0.6 : p.door[2] + 0.05;
  for (const s of [-1, 1]) {
    for (const [ya, yb] of bands) {
      const x = s * (cabinHalf(p, r, (ya + yb) / 2) + 0.006);
      if (decks === 1 || ya < p.belt + 0.2) {
        // cab window (front door)
        const cz0 = p.zAT - 0.05;
        const cz1 = Math.min(cz0 - 0.4, cabEnd);
        b.add(box(0.03, yb - ya, cz0 - cz1), GLASS, { paint: 0.5, part: PART.glass }, M(x, (ya + yb) / 2, (cz0 + cz1) / 2));
      }
      if (rows > 0) {
        const pz0 = Math.min(p.zAT - 0.2, cabEnd - 0.12);
        const pz1 = p.zRG + 0.25;
        if (pz0 - pz1 > 0.5) {
          b.add(box(0.03, yb - ya, pz0 - pz1), GLASS, { paint: 0.5, part: PART.glass }, M(x, (ya + yb) / 2, (pz0 + pz1) / 2));
          const n = Math.max(1, Math.round((pz0 - pz1) / 1.25));
          for (let i = 1; i < n; i++) b.add(box(0.035, yb - ya + 0.02, 0.07), TRIM, { part: PART.roof }, M(x + s * 0.004, (ya + yb) / 2, lerp(pz0, pz1, i / n)));
        }
      }
    }
  }
  // rear window
  if (rows > 0 || def.cls === 'van') {
    const [ya, yb] = bands[bands.length - 1];
    b.add(box(Wg * 0.74, (yb - ya) * 0.8, 0.03), GLASS, { paint: 0.5, part: PART.glass }, M(0, (ya + yb) / 2, Math.min(p.zRoofR, p.zRG) - 0.016));
  }
  if (def.cls === 'bus') {
    // destination sign
    b.add(box(Wg * 0.7, 0.24, 0.04), 0xffd34d, { paint: LAMP, part: PART.roof }, M(0, p.H - 0.2, p.zAT + 0.06));
  }
}

function bed(b: VehGeoBuilder, p: Profile, W: number): void {
  const fy = p.floorY;
  const top = p.beltR - 0.02;
  const z0 = p.zRG - 0.03, z1 = p.zr + 0.02;
  const h = top - fy;
  for (const s of [-1, 1]) b.add(box(0.07, h, z0 - z1), PAINT, { paint: 1, part: PART.box }, M(s * (W / 2 - 0.035), fy + h / 2, (z0 + z1) / 2));
  b.add(box(W - 0.1, h, 0.06), PAINT, { paint: 1, part: PART.box }, M(0, fy + h / 2, z0 - 0.03));
  b.add(box(W - 0.14, 0.03, z0 - z1 - 0.1), 0x2a2d31, { part: PART.box }, M(0, fy + 0.02, (z0 + z1) / 2));
  b.add(box(W - 0.12, h, 0.05), PAINT, { paint: 1, part: PART.trunk }, M(0, fy + h / 2, z1 + 0.01));
}

function cargoBox(b: VehGeoBuilder, p: Profile, bx: { len: number; h: number; w: number; gap: number; style?: string }, ex: Set<string>): void {
  const z0 = p.zRG - bx.gap, z1 = Math.max(p.zr, z0 - bx.len);
  const y0 = p.floorY + 0.06;
  const zc = (z0 + z1) / 2;
  const len = z0 - z1;
  const style = bx.style ?? 'cargo';
  if (style === 'cargo') {
    b.add(box(bx.w, bx.h, len), CREAM, { part: PART.box }, M(0, y0 + bx.h / 2, zc));
    b.add(box(bx.w + 0.03, 0.36, len + 0.02), PAINT, { paint: 1, part: PART.box }, M(0, y0 + 0.24, zc));
    b.add(box(bx.w + 0.03, 0.08, len + 0.02), PAINT, { paint: 1, part: PART.box }, M(0, y0 + bx.h - 0.03, zc));
    b.add(box(bx.w - 0.1, bx.h - 0.12, 0.03), 0xd8d4ca, { part: PART.trunk }, M(0, y0 + bx.h / 2, z1 - 0.012));
  } else {
    // V02: body-coloured box (ambulance, fire truck) with a dark seam at the bottom and a rear door pair
    b.add(box(bx.w, bx.h, len), PAINT, { paint: 1, part: PART.box }, M(0, y0 + bx.h / 2, zc));
    b.add(box(bx.w + 0.02, 0.05, len + 0.02), TRIM, { part: PART.box }, M(0, y0 + 0.03, zc));
    b.add(box(bx.w - 0.1, bx.h - 0.14, 0.03), PAINT, { paint: 1, part: PART.trunk }, M(0, y0 + bx.h / 2 + 0.02, z1 - 0.012));
    for (const s of [-1, 1]) b.add(box(bx.w * 0.3, bx.h * 0.22, 0.02), GLASS, { paint: 0.5, part: PART.glass }, M(s * bx.w * 0.22, y0 + bx.h * 0.68, z1 - 0.03));
    if (style === 'lockers') {
      // roller-shutter lockers along both sides (aluminium, ribbed)
      const n = Math.max(2, Math.round(len / 1.9));
      const segL = len / n;
      for (const s of [-1, 1]) {
        for (let i = 0; i < n; i++) {
          const z = z0 - segL * (i + 0.5);
          const lh = bx.h * 0.66;
          b.add(box(0.03, lh, segL - 0.16), 0xb9c0c7, { part: PART.box }, M(s * (bx.w / 2 + 0.012), y0 + 0.14 + lh / 2, z));
          for (let k = 1; k < 4; k++) b.add(box(0.034, 0.025, segL - 0.18), 0x7d858d, { part: PART.box }, M(s * (bx.w / 2 + 0.014), y0 + 0.14 + (lh * k) / 4, z));
          b.add(box(0.04, 0.05, 0.24), 0x2c3036, { part: PART.box }, M(s * (bx.w / 2 + 0.02), y0 + 0.22, z));
        }
      }
    }
  }
  b.add(box(0.03, bx.h - 0.16, 0.03), 0x8f8a80, { part: PART.trunk }, M(0, y0 + bx.h / 2, z1 - 0.03));
  for (const s of [-1, 1]) b.add(box(0.16, 0.2, 0.05), TAIL, { paint: LAMP, part: PART.rear }, M(s * (bx.w / 2 - 0.2), y0 + 0.1, z1 - 0.03));
  if (ex.has('rescueStripe')) {
    // coral band around the box + a blue / white checker row (original rescue livery)
    b.add(box(bx.w + 0.03, 0.3, len + 0.02), 0xff5a4e, { part: PART.box }, M(0, y0 + bx.h * 0.46, zc));
    const n = Math.max(6, Math.round(len / 0.32));
    for (const s of [-1, 1]) {
      for (let i = 0; i < n; i++) {
        b.add(box(0.012, 0.16, (len / n) * 0.99), i % 2 ? 0x2a5cff : 0xf4f4f0, { part: PART.box }, M(s * (bx.w / 2 + 0.02), y0 + 0.26, z0 - (len / n) * (i + 0.5)));
      }
    }
  }
  if (ex.has('beacons')) {
    // corner beacons on the box top: red / blue (flash with LIGHT.beacon)
    const yt = y0 + bx.h + 0.07;
    for (const s of [-1, 1]) {
      for (const z of [z0 - 0.12, z1 + 0.12]) b.add(box(0.2, 0.12, 0.16), (s > 0) === z > zc ? 0xe2251f : 0x2a5cff, { paint: BEACON, part: PART.extras }, M(s * (bx.w / 2 - 0.14), yt, z));
    }
  }
}

function extras(b: VehGeoBuilder, def: VehicleDef, p: Profile, ex: Set<string>, Wg: number): void {
  const r = def.body;
  const E = PART.extras;
  const roofY = p.H;
  const roofZ = (p.zAT + p.zRoofR) / 2;
  const hw = cabinHalf(p, r, roofY);
  if (ex.has('roofSign')) {
    b.add(box(0.66, 0.04, 0.3), 0x222222, { part: E }, M(0, roofY + 0.03, roofZ + 0.1));
    b.add(box(0.62, 0.2, 0.26), 0xffd34d, { paint: LAMP, part: E }, M(0, roofY + 0.15, roofZ + 0.1));
  }
  if (ex.has('checker')) {
    for (const s of [-1, 1]) {
      for (let i = 0; i < 10; i++) {
        const z = lerp(p.door[0] || p.zCowl, p.door[2] || p.zRG, (i + 0.5) / 10);
        b.add(box(0.012, 0.06, (Math.abs((p.door[0] || p.zCowl) - (p.door[2] || p.zRG)) / 10) * 0.98), i % 2 ? 0x111111 : 0xf4f4f0, { part: E }, M(s * (p.W / 2 + 0.024), p.belt - 0.16, z));
      }
    }
  }
  if (ex.has('lightbar')) {
    b.add(box(hw * 1.6, 0.06, 0.26), 0x1c1e22, { part: E }, M(0, roofY + 0.04, roofZ + 0.2));
    b.add(box(hw * 0.75, 0.09, 0.22), 0xe2251f, { paint: BEACON, part: E }, M(hw * 0.4, roofY + 0.11, roofZ + 0.2));
    b.add(box(hw * 0.75, 0.09, 0.22), 0x2a5cff, { paint: BEACON, part: E }, M(-hw * 0.4, roofY + 0.11, roofZ + 0.2));
  }
  if (ex.has('beacon')) {
    b.add(cyl(0.12, 0.14, 0.16, 10), 0xff9a2a, { paint: BEACON, part: E }, M(0, roofY + 0.1, p.zAT - 0.25));
  }
  if (ex.has('ladder')) {
    for (const s of [-1, 1]) b.add(box(0.05, 0.05, p.zAT - p.zRG - 0.2), 0xc9ced3, { part: E }, M(s * hw * 0.55, roofY + 0.14, (p.zAT + p.zRG) / 2 - 0.1));
    for (let z = p.zAT - 0.3; z > p.zRG + 0.1; z -= 0.4) b.add(box(hw * 1.1, 0.03, 0.03), 0xc9ced3, { part: E }, M(0, roofY + 0.14, z));
    for (const z of [p.zAT - 0.3, p.zRG + 0.3]) for (const s of [-1, 1]) b.add(box(0.04, 0.14, 0.04), 0x8a9096, { part: E }, M(s * hw * 0.55, roofY + 0.07, z));
  }
  if (ex.has('roofRack')) roofRack(b, p, hw, roofY, E, 0);
  if (ex.has('spoiler') && !p.oneBox) {
    const z = p.zTail + 0.12;
    const y = topAt(p, z);
    b.add(box(p.W * 0.9, 0.04, 0.26), PAINT, { paint: 1, part: E }, M(0, y + 0.24, z));
    for (const s of [-1, 1]) b.add(box(0.05, 0.22, 0.12), 0x1c1e22, { part: E }, M(s * p.W * 0.32, y + 0.11, z));
  }
  if (ex.has('bullbar')) {
    const y = p.ground + 0.45;
    for (const s of [-1, 1]) b.add(cyl(0.035, 0.035, 0.6, 6), 0x2c3036, { part: E }, M(s * 0.4, y, p.zf + 0.12));
    b.add(cylX(0.035, p.W * 0.72, 6), 0x2c3036, { part: E }, M(0, y + 0.28, p.zf + 0.12));
    b.add(cylX(0.035, p.W * 0.8, 6), 0x2c3036, { part: E }, M(0, y - 0.1, p.zf + 0.14));
  }
  if (ex.has('stopArm')) {
    b.add(cylX(0.2, 0.03, 8), 0xd8231c, { part: E }, M(p.W / 2 + 0.06, p.belt + 0.1, p.zf - 1.6));
  }
  if (ex.has('hook')) {
    const fy = Number.isNaN(p.floorY) ? p.ground + 0.45 : p.floorY;
    b.add(box(0.18, 0.18, 1.6), 0x3a3f46, { part: E }, M(0, fy + 0.5, p.zr + 0.4, -0.5));
    b.add(box(0.08, 0.5, 0.08), 0x8a9096, { part: E }, M(0, fy + 0.55, p.zr - 0.3));
    b.add(box(0.14, 0.12, 0.1), 0xe8b020, { part: E }, M(0, fy + 0.28, p.zr - 0.3));
  }
  if (ex.has('snorkel')) {
    b.add(box(0.1, p.H - p.belt + 0.1, 0.1), 0x1c1e22, { part: E }, M(-(p.W / 2 + 0.02), (p.H + p.belt) / 2, p.zCowl - 0.08));
  }
  if (ex.has('spareWheel')) {
    b.add(cylZ(0.34, 0.2, 10), TYRE, { part: E }, M(0, (p.ground + p.beltR) / 2 + 0.1, p.zr - 0.12));
  }
  if (ex.has('sideStripe')) {
    for (const s of [-1, 1]) b.add(box(0.012, 0.07, p.L * 0.74), 0xf4f4f0, { part: E }, M(s * (p.W / 2 + 0.024), lerp(p.ground, p.belt, 0.62), 0));
  }
  if (ex.has('acPod')) b.add(box(Wg * 0.6, 0.26, Math.min(2.6, p.L * 0.25)), 0xe8e6e0, { part: E }, M(0, roofY + 0.13, roofZ));
  extrasV02(b, def, p, ex, Wg);
}

function roofRack(b: VehGeoBuilder, p: Profile, hw: number, roofY: number, part: number, quirk: number): void {
  const len = Math.min(1.5, (p.zAT - p.zRoofR) * 0.8);
  const zc = (p.zAT + p.zRoofR) / 2;
  for (const s of [-1, 1]) b.add(box(0.04, 0.05, len), 0x1c1e22, { part, quirk }, M(s * hw * 0.8, roofY + 0.06, zc));
  for (const dz of [-len * 0.35, len * 0.35]) b.add(box(hw * 1.75, 0.035, 0.05), 0x1c1e22, { part, quirk }, M(0, roofY + 0.1, zc + dz));
}

function quirks(b: VehGeoBuilder, def: VehicleDef, p: Profile, _Wg: number): void {
  const r = def.body;
  if (r.open || def.cls === 'bike' || def.cls === 'kart') return;
  const roofY = p.H;
  const hw = cabinHalf(p, r, roofY);
  const zc = (p.zAT + p.zRoofR) / 2;
  const E = PART.extras;
  roofRack(b, p, hw, roofY, E, QUIRK.roofBox | QUIRK.surfboard);
  // roof box
  b.add(side([[0.75, 0], [0.62, 0.3], [-0.65, 0.32], [-0.78, 0]], Math.min(0.9, hw * 1.3), 0.05, 1), 0x24272c, { part: E, quirk: QUIRK.roofBox }, M(0, roofY + 0.12, zc - 0.05));
  // surfboard (bright, flattened lathe)
  const board = lathe([[0, -1.1], [0.16, -0.9], [0.26, -0.3], [0.27, 0.3], [0.17, 0.9], [0, 1.15]], 8, 60).rotateX(Math.PI / 2);
  b.add(board, 0xffb38a, { part: E, quirk: QUIRK.surfboard }, M(0, roofY + 0.17, zc, 0, 0, 0, 1, 0.12, 1));
  b.add(box(0.06, 0.012, 2.0), 0x5cc8d6, { part: E, quirk: QUIRK.surfboard }, M(0, roofY + 0.2, zc));
  // stickers (side + rear)
  const stick = [0x5cc8d6, 0xffe39a, 0xb8a6e8];
  stick.forEach((c, i) => {
    b.add(box(0.012, 0.12, 0.22), c, { part: E, quirk: QUIRK.stickers }, M(p.W / 2 + 0.03, lerp(p.ground, p.belt, 0.55) + i * 0.05, lerp(p.zRG, p.zr, 0.35) - i * 0.3));
    b.add(box(0.2, 0.09, 0.012), c, { part: E, quirk: QUIRK.stickers }, M(-0.35 + i * 0.3, Math.max(p.ground + 0.45, p.tailH - 0.05), p.zr - 0.02));
  });
  // bike rack on the back
  if (!r.box && !r.bed) {
    b.add(box(0.9, 0.04, 0.4), 0x2c3036, { part: E, quirk: QUIRK.bikeRack }, M(0, p.ground + 0.42, p.zr - 0.25));
    for (const x of [-0.32, 0.32]) b.add(cylX(0.3, 0.04, 8), TYRE, { part: E, quirk: QUIRK.bikeRack }, M(x, p.ground + 0.78, p.zr - 0.25, 0, Math.PI / 2, 0));
    b.add(box(0.62, 0.04, 0.04), 0x5cc8d6, { part: E, quirk: QUIRK.bikeRack }, M(0, p.ground + 0.92, p.zr - 0.25));
  }
}

// ─────────────────────────────── L1 ───────────────────────────────
export function buildL1(def: VehicleDef): BuiltGeo {
  if (def.build) {
    const g = def.build(1);
    const own = passThrough(g);
    if (own) return own;
    const b = new VehGeoBuilder(0, 0);
    b.add(g, PAINT, { paint: 1, part: PART.mid });
    return finish(b);
  }
  if (def.cls === 'kart') return buildKart(def, 1);
  const r = def.body;
  const p = profileOf(def);
  const b = new VehGeoBuilder(0.2, 0.18);
  const W = p.W;
  b.add(side(outline(p, def, 3, 0), W, 0, 1), PAINT, { paint: 1, part: PART.mid });
  const Wg = W - 2 * r.cabinInset;
  const cab = tumble(side(p.cabin, Wg, 0, 1), p);
  if (r.open) {
    b.add(box(1, 1, 1), GLASS, { paint: 0.5, part: PART.glass }, seg(0, p.belt, p.zCowl, 0, p.H - 0.03, p.zAT, Wg * 0.94, 0.03));
    b.add(box(1, 1, 1), CAVITY, { part: PART.mid }, seg(0, p.belt + 0.01, p.zCowl - 0.12, 0, p.beltR + 0.01, p.zRG + 0.12, W - 0.32, 0.014));
  } else if (p.oneBox) {
    b.add(cab, PAINT, { paint: 1, part: PART.roof });
    const ya = p.belt + 0.1, yb = p.H - 0.22;
    for (const s of [-1, 1]) b.add(box(0.03, yb - ya, (r.windowRows ?? 0) > 0 ? p.zAT - p.zRG - 0.3 : 0.9), GLASS, { paint: 0.5, part: PART.glass }, M(s * (cabinHalf(p, r, (ya + yb) / 2) + 0.006), (ya + yb) / 2, (r.windowRows ?? 0) > 0 ? (p.zAT + p.zRG) / 2 : p.zAT - 0.5));
    b.add(box(Wg * 0.9, (yb - ya) * 0.9, 0.03), GLASS, { paint: 0.5, part: PART.glass }, M(0, (ya + yb) / 2, Math.max(p.zAT, p.zCowl - 0.05) + 0.03));
  } else {
    b.add(cab, GLASS, { paint: 0.5, part: PART.glass });
    const hw = cabinHalf(p, r, p.H);
    b.add(box(hw * 2 + 0.04, 0.05, p.zAT - p.zRoofR + 0.06), PAINT, { paint: 1, part: PART.roof }, M(0, p.H - 0.012, (p.zAT + p.zRoofR) / 2));
  }
  const hlY = Math.max(p.ground + 0.22, (p.oneBox ? Math.min(p.noseH, p.belt) : p.noseH) - 0.12);
  const tlY = Math.max(p.ground + 0.25, (r.bed || r.box ? p.floorY + 0.1 : p.tailH) - 0.12);
  for (const s of [-1, 1]) {
    b.add(box(0.36, 0.12, 0.04), HEAD, { paint: LAMP, part: PART.front }, M(s * (W / 2 - 0.3), hlY, p.zf + 0.005));
    b.add(box(0.36, 0.12, 0.04), TAIL, { paint: LAMP, part: PART.rear }, M(s * (W / 2 - 0.3), tlY, p.zr - 0.005));
  }
  if (r.box) {
    const bx = r.box;
    const z0 = p.zRG - bx.gap, z1 = Math.max(p.zr, z0 - bx.len);
    const painted = bx.style === 'paint' || bx.style === 'lockers';
    b.add(box(bx.w, bx.h, z0 - z1), painted ? PAINT : CREAM, { paint: painted ? 1 : 0, part: PART.box }, M(0, p.floorY + 0.06 + bx.h / 2, (z0 + z1) / 2));
  }
  if (r.bed) {
    const h = p.beltR - 0.02 - p.floorY;
    for (const s of [-1, 1]) b.add(box(0.07, h, p.zRG - p.zr), PAINT, { paint: 1, part: PART.box }, M(s * (W / 2 - 0.035), p.floorY + h / 2, (p.zRG + p.zr) / 2));
  }
  const ex = new Set(r.extras ?? []);
  const roofZ = (p.zAT + p.zRoofR) / 2;
  if (ex.has('roofSign')) b.add(box(0.62, 0.2, 0.26), 0xffd34d, { paint: LAMP, part: PART.extras }, M(0, p.H + 0.13, roofZ + 0.1));
  if (ex.has('lightbar')) b.add(box(1.0, 0.1, 0.24), 0xe2251f, { paint: BEACON, part: PART.extras }, M(0, p.H + 0.08, roofZ + 0.2));
  for (const a of def.axles) {
    for (const s of [-1, 1]) {
      b.add(cylX(a.radius, a.dual ? a.width * 2 : a.width, 6), TYRE, { part: PART.misc, ao: false }, M(s * (a.halfTrack - (a.dual ? a.width / 2 : 0)), a.radius, a.z));
    }
  }
  return finish(b);
}

// ─────────────────────────────── far class silhouettes ───────────────────────────────
export type FarClass = 0 | 1 | 2 | 3 | 4 | 5; // car, suv, van, bus, truck, bike
export const FAR_REF: { L: number; W: number; H: number }[] = [
  { L: 4.5, W: 1.8, H: 1.45 },
  { L: 4.6, W: 1.95, H: 1.8 },
  { L: 5.2, W: 2.0, H: 2.3 },
  { L: 12, W: 2.55, H: 3.2 },
  { L: 8, W: 2.45, H: 3.4 },
  { L: 2.1, W: 0.7, H: 1.2 },
];

export function farClassOf(def: VehicleDef): FarClass {
  switch (def.cls) {
    case 'suv': case 'pickup': case 'offroad': return 1;
    case 'van': return 2;
    case 'bus': return 3;
    case 'truck': case 'trailer': case 'machine': return 4;
    case 'bike': return 5;
    case 'service': return def.body.height > 2.1 ? (def.body.length > 6.5 ? 4 : 2) : 0;
    case 'kart': return 0;
    case 'absurd': return def.body.length > 7 ? 4 : def.body.height > 1.9 ? 2 : 0;
    default: return 0;
  }
}

export function buildFar(cls: FarClass): THREE.BufferGeometry {
  const ref = FAR_REF[cls];
  const b = new VehGeoBuilder(0, 0);
  const L = ref.L, W = ref.W, H = ref.H;
  const zf = L / 2, zr = -L / 2;
  if (cls === 5) {
    b.add(box(0.3, 0.45, L * 0.7), PAINT, { paint: 1, part: PART.mid }, M(0, 0.7, 0));
    b.add(cylX(0.33, 0.12, 6), TYRE, { part: PART.misc }, M(0, 0.33, zf - 0.35));
    b.add(cylX(0.33, 0.14, 6), TYRE, { part: PART.misc }, M(0, 0.33, zr + 0.35));
    b.add(box(0.36, 0.3, 0.4), 0x3a3f46, { part: PART.misc }, M(0, 1.05, -0.1));
    return b.build();
  }
  const oneBox = cls >= 2;
  const belt = oneBox ? H * 0.42 : H * 0.55;
  const g = 0.25;
  const top = oneBox
    ? [[zf, g], [zf, belt], [zf - 0.3, H * 0.95], [zf - 0.45, H], [zr, H], [zr, g]]
    : [[zf, g], [zf, belt * 0.85], [zf * 0.45, belt], [zr, belt * 1.05], [zr, g]];
  b.add(side(top, W, 0, 1), PAINT, { paint: 1, part: PART.mid });
  if (!oneBox) {
    const cab = [[zf * 0.42, belt - 0.02], [zf * 0.05, H], [zr * 0.55, H], [zr * 0.85, belt * 1.04]];
    b.add(side(cab, W * 0.86, 0, 1), GLASS, { paint: 0.5, part: PART.glass });
  } else {
    for (const s of [-1, 1]) b.add(box(0.02, (H - belt) * 0.5, L * (cls === 3 ? 0.85 : 0.3)), GLASS, { paint: 0.5, part: PART.glass }, M(s * (W / 2 + 0.01), belt + (H - belt) * 0.45, cls === 3 ? 0 : zf - L * 0.2));
    b.add(box(W * 0.9, (H - belt) * 0.5, 0.02), GLASS, { paint: 0.5, part: PART.glass }, M(0, belt + (H - belt) * 0.45, zf + 0.01));
  }
  b.add(box(W * 0.84, 0.08, 0.02), HEAD, { paint: LAMP, part: PART.front }, M(0, belt * 0.7, zf + 0.012));
  b.add(box(W * 0.84, 0.09, 0.02), TAIL, { paint: LAMP, part: PART.rear }, M(0, belt * 0.75, zr - 0.012));
  b.add(box(W + 0.02, 0.5, 0.75), TYRE, { part: PART.misc }, M(0, 0.3, zf - L * 0.2));
  b.add(box(W + 0.02, 0.5, 0.75), TYRE, { part: PART.misc }, M(0, 0.3, zr + L * 0.2));
  return b.build();
}

// ─────────────────────────────── wheel ───────────────────────────────
/** Unit wheel: radius 1, width 1, axle along X, outer face toward +X. Rim tinted per instance (paint). */
export function buildWheelUnit(): THREE.BufferGeometry {
  const b = new VehGeoBuilder(0, 0);
  const prof = [[0.6, -0.5], [0.94, -0.5], [1, 0], [0.94, 0.5], [0.6, 0.5]];
  b.add(lathe(prof, 10, 50).rotateZ(-Math.PI / 2), TYRE, { part: PART.misc, ao: false });
  b.add(cylX(0.62, 0.9, 8), PAINT, { paint: 1, part: PART.misc, ao: false });
  b.add(cylX(0.2, 0.96, 6), 0x5d636a, { part: PART.misc, ao: false });
  return b.build();
}

// ─────────────────────────────── V02 · open tops, kart, extra details ───────────────────────────────
const SEAT = 0xc89f74;
const WAFFLE = 0xd9a066;
const WAFFLE_D = 0xb98048;
const YELLOW = 0xe8b020;
const NOZZLE_TILT = 0.35;

/** Open top (cabrio, roadster): windshield in a painted frame, a dark cockpit on the deck, seats with headrests, a steering wheel. */
function openTop(b: VehGeoBuilder, def: VehicleDef, p: Profile, Wg: number, ex: Set<string>): void {
  const W = p.W;
  const az = p.zCowl, ay = p.belt, bz = p.zAT, by = p.H;
  b.add(box(1, 1, 1), GLASS, { paint: 0.5, part: PART.glass }, seg(0, ay + 0.02, az - 0.02, 0, by - 0.035, bz, Wg * 0.94, 0.025));
  b.add(box(Wg * 0.97, 0.045, 0.06), PAINT, { paint: 1, part: PART.roof }, M(0, by - 0.01, bz));
  for (const s of [-1, 1]) b.add(box(1, 1, 1), PAINT, { paint: 1, part: PART.roof }, seg(s * Wg * 0.485, ay, az, s * Wg * 0.485, by - 0.01, bz, 0.05, 0.06));
  // cockpit (dark) along the deck between the windshield and the rear deck
  const zc0 = p.zCowl - 0.1, zc1 = p.zRG + 0.14;
  const deckY = (z: number) => lerp(p.belt, p.beltR, (p.zCowl - z) / Math.max(0.1, p.zCowl - p.zRG));
  b.add(box(1, 1, 1), CAVITY, { part: PART.mid }, seg(0, deckY(zc0) + 0.008, zc0, 0, deckY(zc1) + 0.008, zc1, W - 0.3, 0.016));
  b.add(box(W - 0.3, 0.12, 0.26), 0x24272c, { part: PART.mid }, M(0, p.belt + 0.03, p.zCowl - 0.16));
  // seats
  const zs = lerp(p.zCowl, p.zRG, 0.56);
  for (const s of [-1, 1]) {
    const x = s * W * 0.22;
    b.add(box(0.46, 0.56, 0.11), SEAT, { part: PART.mid }, M(x, deckY(zs) + 0.22, zs, -0.24));
    b.add(box(0.26, 0.17, 0.1), SEAT, { part: PART.mid }, M(x, deckY(zs) + 0.58, zs - 0.1, -0.24));
  }
  if (p.zCowl - p.zRG > 1.85) b.add(box(W * 0.66, 0.36, 0.1), SEAT, { part: PART.mid }, M(0, deckY(zs - 0.75) + 0.14, zs - 0.75, -0.2));
  // steering wheel (driver on the left, +X)
  b.add(new THREE.TorusGeometry(0.17, 0.024, 4, 14), 0x1c1e22, { part: PART.mid }, M(W * 0.22, p.belt + 0.2, p.zCowl - 0.42, -0.5));
  if (ex.has('rollBar')) {
    for (const s of [-1, 1]) {
      const x = s * W * 0.22;
      b.add(box(1, 1, 1), CHROME, { part: PART.mid }, seg(x - 0.2, deckY(zs - 0.22), zs - 0.22, x - 0.18, deckY(zs) + 0.78, zs - 0.26, 0.05));
      b.add(box(1, 1, 1), CHROME, { part: PART.mid }, seg(x + 0.2, deckY(zs - 0.22), zs - 0.22, x + 0.18, deckY(zs) + 0.78, zs - 0.26, 0.05));
      b.add(box(0.4, 0.05, 0.05), CHROME, { part: PART.mid }, M(x, deckY(zs) + 0.78, zs - 0.26));
    }
  }
}

/** Kart: an open tubular frame with nose fairing, side pods, a seat, a steering wheel and the engine out back. */
function buildKart(def: VehicleDef, lod: 0 | 1): BuiltGeo {
  const b = new VehGeoBuilder(lod ? 0 : 0.1, 0.15);
  const L = def.body.length;
  const zf = L / 2, zr = -L / 2;
  const fa = def.axles[0];
  b.add(box(0.78, 0.035, L - 0.4), 0x2c3036, { part: PART.mid }, M(0, 0.075, -0.02));
  b.add(side([[zf, 0.07], [zf, 0.19], [zf - 0.16, 0.29], [fa.z - 0.04, 0.31], [fa.z - 0.24, 0.27], [fa.z - 0.24, 0.07]], 0.9, lod ? 0 : 0.03, lod ? 1 : 2), PAINT, { paint: 1, part: PART.hood });
  for (const s of [1, -1]) {
    b.add(side([[0.4, 0.06], [0.36, 0.23], [-0.32, 0.25], [-0.38, 0.06]], 0.2, lod ? 0 : 0.03, lod ? 1 : 2), PAINT, { paint: 1, part: s > 0 ? PART.doorL : PART.doorR }, M(s * 0.5, 0, -0.05));
  }
  b.add(box(1.12, 0.08, 0.1), 0x2c3036, { part: PART.bumperR }, M(0, 0.15, zr + 0.06));
  b.add(box(0.14, 0.05, 0.03), TAIL, { paint: LAMP, part: PART.rear }, M(0.32, 0.2, zr + 0.01));
  b.add(box(0.14, 0.05, 0.03), TAIL, { paint: LAMP, part: PART.rear }, M(-0.32, 0.2, zr + 0.01));
  b.add(box(0.42, 0.46, 0.08), 0x1c1e22, { part: PART.mid }, M(0, 0.36, -0.5, -0.28));
  if (lod === 0) {
    b.add(cylX(0.022, 1.02, 6), CHROME, { part: PART.bumperF }, M(0, 0.12, zf + 0.03));
    b.add(box(0.4, 0.07, 0.42), 0x1c1e22, { part: PART.mid }, M(0, 0.14, -0.27));
    b.add(box(1, 1, 1), 0x2c3036, { part: PART.mid }, seg(0, 0.12, 0.4, 0, 0.46, 0.15, 0.035));
    b.add(new THREE.TorusGeometry(0.15, 0.024, 4, 12), 0x1c1e22, { part: PART.mid }, M(0, 0.49, 0.13, -0.55));
    b.add(box(0.26, 0.24, 0.3), 0x8a9096, { part: PART.rear }, M(-0.32, 0.24, -0.52));
    b.add(cylZ(0.035, 0.3, 6), CHROME, { part: PART.rear }, M(-0.32, 0.22, -0.8));
    b.add(box(0.24, 0.16, 0.02), CREAM, { part: PART.hood }, M(0, 0.26, zf - 0.13, -0.62));
    b.add(box(0.9, 0.05, 0.05), 0x2c3036, { part: PART.mid }, M(0, 0.13, fa.z));
  } else {
    for (const a of def.axles) for (const s of [-1, 1]) b.add(cylX(a.radius, a.width, 6), TYRE, { part: PART.misc, ao: false }, M(s * a.halfTrack, a.radius, a.z));
  }
  return finish(b);
}

/** Water-cannon monitor base (model space): box vehicles on the box roof (front, curb side), else on the roof. */
function monitorBase(def: VehicleDef, p: Profile): [number, number, number] {
  const bx = def.body.box;
  if (bx) return [-(bx.w / 2 - 0.42), p.floorY + 0.06 + bx.h, p.zRG - bx.gap - 0.6];
  return [0, p.H, (p.zAT + p.zRoofR) / 2 - 0.3];
}

/** Tow boom tip (model space). */
function boomTip(p: Profile): [number, number, number] {
  const fy = Number.isNaN(p.floorY) ? p.ground + 0.45 : p.floorY;
  return [0, fy + 1.55, p.zr - 0.25];
}

/** V02 · model-space points the vehicle specials use: the water-cannon nozzle and the tow hook. */
export function specialPoint(def: VehicleDef, which: 'nozzle' | 'hook', out: THREE.Vector3): THREE.Vector3 {
  const p = profileOf(def);
  if (which === 'nozzle') {
    const [x, y, z] = monitorBase(def, p);
    return out.set(x, y + 0.42 + 0.52 * Math.sin(NOZZLE_TILT), z + 0.52 * Math.cos(NOZZLE_TILT));
  }
  const [x, y, z] = boomTip(p);
  return out.set(x, y - 0.78, z);
}

function extrasV02(b: VehGeoBuilder, def: VehicleDef, p: Profile, ex: Set<string>, Wg: number): void {
  const r = def.body;
  const E = PART.extras;
  const W = p.W;
  const roofZ = (p.zAT + p.zRoofR) / 2;
  const doorsOn = !Number.isNaN(p.door[0]);
  if (ex.has('pushBar')) {
    const y = p.ground + 0.42;
    for (const s of [-1, 1]) b.add(box(0.06, 0.5, 0.06), 0x1c1e22, { part: PART.bumperF }, M(s * 0.32, y, p.zf + 0.1));
    b.add(box(0.86, 0.07, 0.07), 0x1c1e22, { part: PART.bumperF }, M(0, y + 0.2, p.zf + 0.11));
    b.add(box(0.86, 0.07, 0.07), 0x1c1e22, { part: PART.bumperF }, M(0, y - 0.06, p.zf + 0.12));
  }
  if (ex.has('policeLivery') && doorsOn) {
    // two-tone: white door panels over the dark body colour
    const [dF, split, dR] = p.door;
    const zones = Number.isNaN(split) ? [[dF, dR]] : [[dF, split], [split, dR]];
    const y0 = p.ground + 0.16, y1 = p.belt - 0.05;
    zones.forEach(([za, zb], k) => {
      for (const s of [1, -1]) {
        const part = k === 0 ? (s > 0 ? PART.doorL : PART.doorR) : s > 0 ? PART.doorL2 : PART.doorR2;
        b.add(box(0.012, y1 - y0, za - zb - 0.05), 0xf4f4f0, { part }, M(s * (W / 2 + 0.027), (y0 + y1) / 2, (za + zb) / 2));
      }
    });
  }
  if (ex.has('fireLadder') && r.box) {
    const yb = p.floorY + 0.06 + r.box.h;
    const zBack = p.zr + 0.2, zFront = p.zAT - 0.1;
    const yl = yb + 0.34;
    const zt = p.zr + 1.15;
    b.add(cyl(0.72, 0.78, 0.2, 14), 0x8a9096, { part: E }, M(0, yb + 0.1, zt));
    for (const s of [-1, 1]) b.add(box(0.09, 0.34, 0.55), CHROME, { part: E }, M(s * 0.42, yb + 0.3, zt));
    const len = zFront - zBack;
    for (const s of [-1, 1]) b.add(box(0.07, 0.15, len), CHROME, { part: E }, M(s * 0.34, yl, (zFront + zBack) / 2));
    for (let z = zBack + 0.2; z < zFront - 0.1; z += 0.38) b.add(box(0.62, 0.035, 0.035), 0xdfe3e6, { part: E }, M(0, yl + 0.02, z));
    for (const s of [-1, 1]) b.add(box(0.05, yl - p.H, 0.05), 0x8a9096, { part: E }, M(s * 0.3, (p.H + yl) / 2, zFront - 0.35));
  }
  if (ex.has('monitor')) {
    const [x, y, z] = monitorBase(def, p);
    b.add(cyl(0.17, 0.2, 0.26, 10), 0xd8352a, { part: E }, M(x, y + 0.13, z));
    b.add(cyl(0.09, 0.09, 0.3, 8), CHROME, { part: E }, M(x, y + 0.36, z));
    const sy = Math.sin(NOZZLE_TILT), cz = Math.cos(NOZZLE_TILT);
    b.add(cylZ(0.075, 0.5, 8, 0.05), CHROME, { part: E }, M(x, y + 0.42 + 0.25 * sy, z + 0.25 * cz, -NOZZLE_TILT));
    b.add(cylZ(0.09, 0.08, 8), 0x2c3036, { part: E }, M(x, y + 0.42 + 0.48 * sy, z + 0.48 * cz, -NOZZLE_TILT));
  }
  if (ex.has('cone')) {
    // the giant ice-cream cone on the roof: waffle cone, three scoops, a cherry
    const y = p.H;
    const zc = roofZ;
    b.add(cyl(0.36, 0.32, 0.12, 12), 0xf4f4f0, { part: E }, M(0, y + 0.06, zc));
    const cone = lathe([[0.03, 0], [0.45, 1.05], [0.5, 1.1], [0, 1.1]], 12, 30);
    b.add(cone, WAFFLE, { part: E, triColor: (cx, cy, cz) => ((Math.floor(Math.atan2(cx, cz - zc) * 3.2) + Math.floor((cy - y) * 8)) & 1 ? WAFFLE_D : null) }, M(0, y + 0.04, zc));
    const scoop = (rad: number) => lathe([[0, -rad], [rad * 0.72, -rad * 0.7], [rad, 0], [rad * 0.72, rad * 0.7], [0, rad]], 10, 50);
    b.add(scoop(0.5), 0xffadc6, { part: E }, M(0, y + 1.32, zc));
    b.add(scoop(0.42), 0xa8e6cf, { part: E }, M(0.02, y + 1.88, zc - 0.04));
    b.add(scoop(0.32), 0xfff1c9, { part: E }, M(-0.02, y + 2.3, zc));
    b.add(scoop(0.1), 0xd8231c, { part: E }, M(0, y + 2.66, zc));
    for (let i = 0; i < 7; i++) {
      const a = (i / 7) * Math.PI * 2;
      b.add(box(0.03, 0.09, 0.03), [0xff7a6b, 0x5cc8d6, 0xffe39a, 0xb8a6e8][i % 4], { part: E }, M(Math.sin(a) * 0.38, y + 1.62 + (i % 3) * 0.05, zc + Math.cos(a) * 0.38, a, 0.4, 0));
    }
  }
  if (ex.has('serveWindow')) {
    const zc = lerp(p.zAT, p.zRG, 0.48);
    const x = -W / 2;
    const yw = p.belt + 0.6;
    b.add(box(0.03, 0.78, 1.7), GLASS, { paint: 0.5, part: PART.glass }, M(x - 0.006, yw, zc));
    b.add(box(0.05, 0.06, 1.84), 0xf4f4f0, { part: E }, M(x - 0.02, yw + 0.42, zc));
    b.add(box(0.3, 0.05, 1.74), 0xf4f4f0, { part: E }, M(x - 0.15, yw - 0.41, zc));
    for (let i = 0; i < 6; i++) b.add(box(0.64, 0.025, 0.31), i % 2 ? 0xf4f4f0 : 0xff8fb1, { part: E }, M(x - 0.3, yw + 0.6, zc - 0.78 + i * 0.31, 0, 0, 0.35));
  }
  if (ex.has('popTop')) {
    const zF = p.zAT - 0.25, zB = Math.max(p.zRoofR + 0.4, zF - 2.6);
    const y = p.H;
    b.add(side([[zF, y], [zF, y + 0.66], [zB, y + 0.1], [zB, y]], Wg * 0.86, 0.02, 1), 0xf0deb8, { part: E });
    b.add(box(1, 1, 1), 0xf4f4f0, { part: E }, seg(0, y + 0.69, zF + 0.06, 0, y + 0.13, zB - 0.06, Wg * 0.94, 0.06));
    for (const s of [-1, 1]) b.add(box(0.02, 0.2, 0.7), GLASS, { paint: 0.5, part: PART.glass }, M(s * Wg * 0.43, y + 0.34, zF - 0.55));
  }
  if (ex.has('awning')) {
    const zc = lerp(p.zAT, p.zRG, 0.5);
    b.add(box(0.13, 0.13, 2.8), 0xeeeeee, { part: E }, M(-(W / 2 + 0.05), p.H - 0.14, zc));
    b.add(box(0.135, 0.035, 2.8), 0xff7a6b, { part: E }, M(-(W / 2 + 0.05), p.H - 0.2, zc));
  }
  if (ex.has('slideTrack') && doorsOn) {
    for (const s of [-1, 1]) {
      const x = s * (W / 2 + 0.012);
      b.add(box(0.012, 0.03, 1.5), 0x1c1e22, { part: PART.mid }, M(x, p.belt + 0.05, p.door[2] - 0.95));
      for (const z of [p.door[2] - 0.04, p.door[2] - 1.15]) b.add(box(0.012, p.belt - p.ground - 0.22, 0.02), 0x1c1e22, { part: PART.mid }, M(x, (p.belt + p.ground + 0.2) / 2, z));
    }
  }
  if (ex.has('mudFlaps')) {
    for (const a of def.axles) {
      if (a.z > 0) continue;
      const tw = a.dual ? a.width * 2 + 0.04 : a.width;
      for (const s of [-1, 1]) b.add(box(Math.min(0.55, tw + 0.06), 0.34, 0.015), 0x1c1e22, { part: E }, M(s * (a.halfTrack - (a.dual ? a.width / 2 : 0)), 0.25, a.z - a.radius - 0.1));
    }
  }
  if (ex.has('lightPod')) {
    const y = p.noseH + 0.09, z = p.zHood - 0.03;
    b.add(box(1.24, 0.04, 0.04), 0x1c1e22, { part: PART.front }, M(0, y - 0.1, z));
    for (const x of [-0.48, -0.16, 0.16, 0.48]) {
      b.add(cylZ(0.1, 0.08, 10), 0x1c1e22, { part: PART.front }, M(x, y, z));
      b.add(cylZ(0.085, 0.02, 10), HEAD, { paint: LAMP, part: PART.front }, M(x, y, z + 0.045));
    }
  }
  if (ex.has('roofLights')) {
    const y = p.H + 0.13, z = p.zAT - 0.12;
    b.add(box(Wg * 0.8, 0.05, 0.05), 0x1c1e22, { part: E }, M(0, y - 0.09, z));
    for (const x of [-0.42, -0.14, 0.14, 0.42]) {
      b.add(cylZ(0.085, 0.07, 10), 0x1c1e22, { part: E }, M(x * Wg * 0.75, y, z));
      b.add(cylZ(0.072, 0.02, 10), HEAD, { paint: LAMP, part: E }, M(x * Wg * 0.75, y, z + 0.04));
    }
  }
  if (ex.has('scoop')) {
    const z = lerp(p.zHood, p.zCowl, 0.55);
    const y = topAt(p, z);
    b.add(side([[0.42, 0], [0.3, 0.11], [-0.32, 0.13], [-0.38, 0]], 0.62, 0.02, 1), PAINT, { paint: 1, part: PART.hood }, M(0, y - 0.01, z));
    b.add(box(0.5, 0.08, 0.03), DARK, { part: PART.hood }, M(0, y + 0.06, z + 0.34));
  }
  if (ex.has('raceStripes')) {
    for (const x of [-0.15, 0.15]) {
      b.add(lid(p, p.zHood, p.zCowl + 0.01, 0.16), 0xf4f4f0, { part: PART.hood }, M(x, 0.008, 0));
      b.add(box(0.16, 0.012, p.zAT - p.zRoofR), 0xf4f4f0, { part: PART.roof }, M(x, p.H + 0.02, roofZ));
      if (p.zRG - p.zTail > 0.25) b.add(lid(p, p.zRG - 0.01, p.zTail, 0.16), 0xf4f4f0, { part: PART.trunk }, M(x, 0.008, 0));
    }
  }
  if (ex.has('sideIntakes')) {
    const z = (doorsOn ? p.door[2] : p.zRG) - 0.4;
    for (const s of [-1, 1]) b.add(box(0.05, 0.2, 0.55), DARK, { part: PART.rear }, M(s * (W / 2 - 0.004), p.belt - 0.18, z));
  }
  if (ex.has('schoolStripes')) {
    const len = p.zCowl - p.zr - 0.1;
    for (const s of [-1, 1]) for (const y of [p.ground + 0.55, p.ground + 0.85, p.belt - 0.06]) b.add(box(0.016, 0.05, len), 0x15171a, { part: PART.mid }, M(s * (W / 2 + 0.01), y, p.zr + 0.05 + len / 2));
  }
  if (ex.has('towBoom')) {
    const fy = Number.isNaN(p.floorY) ? p.ground + 0.45 : p.floorY;
    const zb = p.zRG - 0.35;
    const [, ty, tz] = boomTip(p);
    for (const s of [-1, 1]) b.add(box(1, 1, 1), YELLOW, { part: E }, seg(s * 0.55, fy, zb, s * 0.12, ty + 0.04, tz + 0.28, 0.12, 0.12));
    b.add(box(1, 1, 1), 0x3a3f46, { part: E }, seg(0, fy + 0.35, zb + 0.1, 0, ty, tz, 0.16, 0.16));
    b.add(cylX(0.17, 0.72, 10), 0x2c3036, { part: E }, M(0, fy + 0.22, zb + 0.15));
    b.add(box(0.025, 0.7, 0.025), 0x1c1e22, { part: E }, M(0, ty - 0.38, tz));
    b.add(box(0.15, 0.16, 0.1), YELLOW, { part: E }, M(0, ty - 0.78, tz));
    b.add(box(1.5, 0.1, 0.45), YELLOW, { part: E }, M(0, 0.42, p.zr - 0.15));
    b.add(box(0.2, 0.12, 0.6), 0x3a3f46, { part: E }, M(0, 0.5, p.zr + 0.15));
  }
  if (ex.has('monsterChassis')) {
    for (const a of def.axles) {
      b.add(cylX(0.1, a.halfTrack * 2 - a.width, 8), 0x2c3036, { part: PART.misc, ao: false }, M(0, a.radius, a.z));
      b.add(cyl(0.22, 0.22, 0.34, 10), 0x3a3f46, { part: PART.misc, ao: false }, M(0, a.radius, a.z, Math.PI / 2));
      for (const s of [-1, 1]) {
        for (const dz of [-0.3, 0.3]) {
          b.add(box(1, 1, 1), CHROME, { part: PART.misc, ao: false }, seg(s * (a.halfTrack - a.width / 2 - 0.14), a.radius + 0.05, a.z + dz, s * (W / 2 - 0.32), p.ground + 0.02, a.z + dz * 1.5, 0.1, 0.1));
        }
      }
    }
    for (const s of [-1, 1]) b.add(box(0.16, 0.24, p.L * 0.82), 0x2c3036, { part: PART.misc, ao: false }, M(s * 0.52, p.ground - 0.08, 0));
  }
  if (ex.has('cargo') && !Number.isNaN(p.floorY)) {
    const fy = p.floorY;
    const z0 = p.zRG - 0.25, z1 = p.zr + 0.25;
    b.add(box(0.6, 0.45, 0.55), 0xb98a5a, { part: E }, M(0.36, fy + 0.25, z0 - 0.35, 0, 0.15, 0));
    b.add(box(0.5, 0.4, 0.5), 0xa8794b, { part: E }, M(-0.4, fy + 0.22, z0 - 0.48, 0, -0.2, 0));
    b.add(cyl(0.22, 0.22, 0.6, 10), 0x5cc8d6, { part: E }, M(-0.42, fy + 0.32, z1 + 0.42));
    b.add(box(0.85, 0.32, 0.7), 0x4f6b4a, { part: E }, M(0.32, fy + 0.18, z1 + 0.52, 0, 0.1, 0.05));
  }
  if (ex.has('roofVent')) b.add(box(0.42, 0.06, 0.32), 0x1c1e22, { part: PART.roof }, M(0, p.H + 0.03, p.zAT - 0.45));
}
