import * as THREE from 'three';
import { GeoBuilder, METAL, DARK, MATTE, PAINT, type RGB, rgb, v3, mix } from './builder';
import { fusPoint, fusNormal, profileAt, type FusProfile } from './fuselage';
import type { IntakeDef, JetDef } from './designs';

/**
 * P01 · fighter-jet pieces for the procedural plane builder (design space, nose +Z, left +X):
 * buried-engine nozzle cans (petals, serrated stealth lip, flame holder seen from behind), intake ducts with dark
 * mouths, the spine speed-brake panel (a hinged surface), wingtip launch rails, the tail hook (a hinged surface).
 * Lathe profiles run with z ascending so normals face outward (see GeoBuilder.lathe).
 */

const TI: RGB = rgb(0x8f8a84);
const TI_DARK: RGB = rgb(0x5e5955);
const BURNT: RGB = rgb(0x4a4440);
const HOLDER: RGB = rgb(0x2a2624);
const MOUTH: RGB = [0.02, 0.02, 0.025];

/** Nozzle can of a buried engine (part engineN), built at its design position. */
export function buildJetNozzle(b: GeoBuilder, E: JetDef, detail: 0 | 1 | 2): void {
  const seg = detail === 0 ? 28 : detail === 1 ? 14 : 8;
  const L = E.length;
  const r0 = E.rFront;
  const r1 = E.rNozzle;
  b.push(new THREE.Matrix4().makeTranslation(E.front.x, E.front.y, E.front.z));
  // front of the can (z = 0 at the fuselage end, aft = −z)
  b.set({ color: TI, mat: METAL });
  b.lathe([[r1 * 1.06, -0.84 * L], [r0 * 0.97, -0.55 * L], [r0, -0.25 * L], [r0 * 1.01, 0.03]], seg);
  // converging petals: alternating tones (turkey feathers)
  const petals = detail === 0 ? 16 : detail === 1 ? 8 : 0;
  if (petals) {
    for (let i = 0; i < petals; i++) {
      const a0 = (i / petals) * Math.PI * 2;
      const a1 = ((i + 1) / petals) * Math.PI * 2;
      b.set({ color: i % 2 ? TI : TI_DARK, mat: METAL });
      b.lathe([[r1, -L], [r1 * 1.06, -0.84 * L]], 2, { a0, a1 });
    }
  } else {
    b.set({ color: TI_DARK, mat: METAL });
    b.lathe([[r1, -L], [r1 * 1.06, -0.84 * L]], seg);
  }
  // inside of the can (seen from behind): burnt liner, flame holder ring, turbine cone
  b.set({ color: BURNT, mat: MATTE });
  b.lathe([[r1 * 0.97, -L], [r1 * 0.9, -0.62 * L]], seg, { flip: true });
  b.set({ color: HOLDER, mat: DARK });
  b.disc(r1 * 0.9, -0.62 * L, seg, -1, r1 * 0.32);
  if (detail < 2) {
    b.set({ color: rgb(0x3c3633), mat: METAL });
    b.lathe([[0.002, -0.78 * L], [r1 * 0.33, -0.62 * L]], Math.max(6, seg >> 1));
    // flame-holder spokes
    b.set({ color: rgb(0x55504c), mat: METAL });
    for (let i = 0; i < 6; i++) {
      const a = (i / 6) * Math.PI * 2;
      b.cylinder(v3(Math.cos(a) * r1 * 0.32, Math.sin(a) * r1 * 0.32, -0.63 * L), v3(Math.cos(a) * r1 * 0.88, Math.sin(a) * r1 * 0.88, -0.63 * L), 0.018, 0.018, 4, false);
    }
  }
  // serrated (sawtooth) stealth lip
  if (E.serrated) {
    const teeth = 12;
    const zb = -L;
    const zt = -L - 0.16 * L;
    b.set({ color: TI_DARK, mat: METAL });
    for (let i = 0; i < teeth; i++) {
      const a0 = (i / teeth) * Math.PI * 2;
      const a1 = ((i + 1) / teeth) * Math.PI * 2;
      const am = (a0 + a1) / 2;
      const p0 = v3(Math.cos(a0) * r1, Math.sin(a0) * r1, zb);
      const p1 = v3(Math.cos(a1) * r1, Math.sin(a1) * r1, zb);
      const tip = v3(Math.cos(am) * r1 * 0.94, Math.sin(am) * r1 * 0.94, zt);
      b.ftri(p0, p1, tip);
      b.ftri(p0, tip, p1);
    }
  }
  b.pop();
}

/** Intake duct: rounded-rectangle shell from the mouth back into the body, dark recessed mouth. */
export function buildIntake(b: GeoBuilder, I: IntakeDef, sx: 1 | -1, detail: 0 | 1 | 2): void {
  const ns = detail === 0 ? 20 : detail === 1 ? 12 : 8;
  const nz = detail === 0 ? 6 : 3;
  const sq = 3.2; // superellipse exponent of the duct section (rounded rectangle)
  const ring = (t: number): { c: THREE.Vector3; pts: THREE.Vector3[]; nrm: THREE.Vector3[] } => {
    const z = I.zMouth + (I.zEnd - I.zMouth) * t;
    const shrink = 1 - 0.65 * t * t;
    const c = v3(sx * (I.x - (I.x * 0.22) * t * t), I.y, z);
    const hw = I.hw * shrink;
    const hh = I.hh * (1 - 0.4 * t * t);
    const pts: THREE.Vector3[] = [];
    const nrm: THREE.Vector3[] = [];
    for (let k = 0; k < ns; k++) {
      const a = (k / ns) * Math.PI * 2;
      const ca = Math.cos(a);
      const sa = Math.sin(a);
      const e = 2 / sq;
      const px = Math.sign(ca) * Math.pow(Math.abs(ca), e) * hw;
      const py = Math.sign(sa) * Math.pow(Math.abs(sa), e) * hh;
      pts.push(v3(c.x + px, c.y + py, z));
      // superellipse normal ∝ (|x|^(n−1) sign x / a^n, …)
      const nx = (Math.sign(px) * Math.pow(Math.abs(px) / hw, sq - 1)) / hw;
      const ny = (Math.sign(py) * Math.pow(Math.abs(py) / hh, sq - 1)) / hh;
      nrm.push(v3(nx, ny, 0).normalize());
    }
    return { c, pts, nrm };
  };
  const rings: ReturnType<typeof ring>[] = [];
  for (let i = 0; i <= nz; i++) rings.push(ring(i / nz));
  b.set({ color: I.color, mat: PAINT });
  for (let i = 0; i < nz; i++) {
    const A = rings[i];
    const B = rings[i + 1];
    const base = b.count;
    for (let k = 0; k <= ns; k++) {
      const kk = k % ns;
      b.vtxV(A.pts[kk], A.nrm[kk]);
      b.vtxV(B.pts[kk], B.nrm[kk]);
    }
    for (let k = 0; k < ns; k++) {
      const a = base + k * 2;
      // ring A is ahead (larger z) of ring B: (A_k, B_k, B_k+1, A_k+1) winds outward
      b.quad(a, a + 1, a + 3, a + 2);
    }
  }
  // lip: a short inward step, then the dark recessed mouth
  const M = rings[0];
  const inset = Math.min(I.hw, I.hh) * 0.16;
  const zr = I.zMouth - Math.max(0.1, I.hh * 0.6);
  b.set({ color: mix(I.color, [0.2, 0.2, 0.22], 0.35), mat: METAL });
  const inner = M.pts.map((p) => v3(M.c.x + (p.x - M.c.x) * (1 - inset / I.hw), M.c.y + (p.y - M.c.y) * (1 - inset / I.hh), I.zMouth));
  for (let k = 0; k < ns; k++) {
    const k2 = (k + 1) % ns;
    b.fquadF(M.pts[k], M.pts[k2], inner[k2], inner[k], v3(0, 0, 1));
  }
  b.set({ color: MOUTH, mat: DARK });
  for (let k = 0; k < ns; k++) {
    const k2 = (k + 1) % ns;
    const d0 = inner[k].clone().setZ(zr);
    const d1 = inner[k2].clone().setZ(zr);
    const inward = v3(M.c.x - inner[k].x, M.c.y - inner[k].y, 0);
    b.fquadF(inner[k], inner[k2], d1, d0, inward);
  }
  const ci = b.vtxV(v3(M.c.x, M.c.y, zr), v3(0, 0, 1));
  const base = b.count;
  for (const p of inner) b.vtxV(v3(p.x, p.y, zr), v3(0, 0, 1));
  for (let k = 0; k < ns; k++) {
    const a = base + k;
    const c = base + ((k + 1) % ns);
    const n = new THREE.Vector3().subVectors(inner[k], M.c).cross(new THREE.Vector3().subVectors(inner[(k + 1) % ns], M.c));
    if (n.z >= 0) b.tri(ci, a, c);
    else b.tri(ci, c, a);
  }
}

/**
 * Spine speed brake: a panel following the fuselage top between z0 (aft) and z1 (front), ±theta around the top
 * centre, hinged at its front edge (surface id `surf`: rotation about +X lifts the aft edge). Returns the hinge.
 */
export function buildSpinePanel(b: GeoBuilder, P: FusProfile, sb: { z0: number; z1: number; theta: number }, color: RGB, surf: number, detail: 0 | 1 | 2): { pivot: THREE.Vector3; axis: THREE.Vector3 } {
  const nz = detail === 0 ? 4 : 2;
  const nt = detail === 0 ? 8 : 4;
  const off = 0.014;
  const grid: THREE.Vector3[][] = [];
  const norm: THREE.Vector3[][] = [];
  for (let i = 0; i <= nz; i++) {
    const z = sb.z0 + ((sb.z1 - sb.z0) * i) / nz;
    const row: THREE.Vector3[] = [];
    const nrow: THREE.Vector3[] = [];
    for (let j = 0; j <= nt; j++) {
      const t = -sb.theta + (2 * sb.theta * j) / nt;
      const th = t < 0 ? Math.PI * 2 + t : t;
      const n = fusNormal(P, z, th);
      row.push(fusPoint(P, z, th).addScaledVector(n, off));
      nrow.push(n);
    }
    grid.push(row);
    norm.push(nrow);
  }
  b.surf = surf;
  // outer skin
  b.set({ color, mat: PAINT });
  for (let i = 0; i < nz; i++) {
    for (let j = 0; j < nt; j++) {
      const a = grid[i][j], c = grid[i][j + 1], d = grid[i + 1][j + 1], e = grid[i + 1][j];
      b.fquadF(a, c, d, e, norm[i][j]);
    }
  }
  // underside (seen when open) + aft edge
  b.set({ color: rgb(0x3b3e44), mat: MATTE });
  for (let i = 0; i < nz; i++) {
    for (let j = 0; j < nt; j++) {
      const a = grid[i][j], c = grid[i][j + 1], d = grid[i + 1][j + 1], e = grid[i + 1][j];
      const sh = (p: THREE.Vector3, n: THREE.Vector3) => p.clone().addScaledVector(n, -0.03);
      b.fquadF(sh(a, norm[i][j]), sh(c, norm[i][j + 1]), sh(d, norm[i + 1][j + 1]), sh(e, norm[i + 1][j]), norm[i][j].clone().negate());
    }
  }
  for (let j = 0; j < nt; j++) {
    const a = grid[0][j], c = grid[0][j + 1];
    b.fquadF(a, c, c.clone().addScaledVector(norm[0][j + 1], -0.03), a.clone().addScaledVector(norm[0][j], -0.03), v3(0, 0, -1));
  }
  b.surf = 0;
  const pa = profileAt(P, sb.z1);
  return { pivot: v3(0, pa.mid + pa.top + off * 0.5, sb.z1), axis: v3(1, 0, 0) };
}

/**
 * P06 · one clamshell bomb-bay door (surface id `surf`) on the belly: `side` +1 = the left (+X) door, spanning θ from
 * π − theta (its hinge, the outer edge) to the keel at π. Axis +Z (left) / −Z (right): a positive angle swings the
 * inner edge DOWN and out. Skin outside, a dark ribbed inner face (seen open), the inner edge strip. Design space.
 */
export function buildBayDoor(b: GeoBuilder, P: FusProfile, bay: { z0: number; z1: number; theta: number }, color: RGB, surf: number, side: number, detail: 0 | 1): { pivot: THREE.Vector3; axis: THREE.Vector3 } {
  const nz = detail === 0 ? 10 : 4;
  const nt = detail === 0 ? 4 : 2;
  const off = 0.02;
  const grid: THREE.Vector3[][] = [];
  const norm: THREE.Vector3[][] = [];
  for (let i = 0; i <= nz; i++) {
    const z = bay.z0 + ((bay.z1 - bay.z0) * i) / nz;
    const row: THREE.Vector3[] = [];
    const nrow: THREE.Vector3[] = [];
    for (let j = 0; j <= nt; j++) {
      // left door: θ from the hinge (π − theta) to the keel (π − 0.004); right door mirrored (θ > π)
      const t = Math.PI - side * (bay.theta - ((bay.theta - 0.004) * j) / nt);
      const n = fusNormal(P, z, t);
      row.push(fusPoint(P, z, t).addScaledVector(n, off));
      nrow.push(n);
    }
    grid.push(row);
    norm.push(nrow);
  }
  b.surf = surf;
  b.set({ color, mat: PAINT });
  for (let i = 0; i < nz; i++) {
    for (let j = 0; j < nt; j++) {
      const a = grid[i][j], c = grid[i][j + 1], d = grid[i + 1][j + 1], e = grid[i + 1][j];
      b.fquadF(a, c, d, e, norm[i][j]);
    }
  }
  // inner face: dark, with a lighter rib every other row
  const sh = (p: THREE.Vector3, n: THREE.Vector3) => p.clone().addScaledVector(n, -0.05);
  for (let i = 0; i < nz; i++) {
    b.set({ color: i % 2 ? rgb(0x34363d) : rgb(0x2a2b31), mat: MATTE });
    for (let j = 0; j < nt; j++) {
      const a = grid[i][j], c = grid[i][j + 1], d = grid[i + 1][j + 1], e = grid[i + 1][j];
      b.fquadF(sh(a, norm[i][j]), sh(c, norm[i][j + 1]), sh(d, norm[i + 1][j + 1]), sh(e, norm[i + 1][j]), norm[i][j].clone().negate());
    }
  }
  // inner edge strip (the keel side) + both ends
  b.set({ color: rgb(0x3b3e44), mat: METAL });
  for (let i = 0; i < nz; i++) {
    const a = grid[i][nt], c = grid[i + 1][nt];
    b.fquadF(a, c, sh(c, norm[i + 1][nt]), sh(a, norm[i][nt]), v3(-side, 0, 0));
  }
  for (const i of [0, nz]) {
    for (let j = 0; j < nt; j++) {
      const a = grid[i][j], c = grid[i][j + 1];
      b.fquadF(a, c, sh(c, norm[i][j + 1]), sh(a, norm[i][j]), v3(0, 0, i === 0 ? -1 : 1));
    }
  }
  b.surf = 0;
  const h = fusPoint(P, (bay.z0 + bay.z1) / 2, Math.PI - side * bay.theta);
  return { pivot: v3(h.x, h.y, 0), axis: v3(0, 0, side) };
}

/** Wingtip launch rail (Viper): a slim box with a dark slot, along z at |x|. */
export function buildRail(b: GeoBuilder, x: number, y: number, z0: number, z1: number, color: RGB): void {
  const zc = (z0 + z1) / 2;
  const hz = (z1 - z0) / 2;
  b.set({ color, mat: PAINT });
  b.box(x, y, zc, 0.06, 0.07, hz);
  b.set({ color: rgb(0x3a3c42), mat: METAL });
  b.box(x, y - 0.085, zc - 0.05, 0.025, 0.018, hz * 0.9);
}

/**
 * Tail hook (surface id `surf`, axis −X: a positive angle swings the tip DOWN). Stowed it lies along the belly aft of
 * the pivot. Returns the hinge and the root-space-ready tip (design space).
 */
export function buildHook(b: GeoBuilder, pivot: THREE.Vector3, length: number, surf: number, detail: 0 | 1 | 2): { pivot: THREE.Vector3; axis: THREE.Vector3; tip: THREE.Vector3 } {
  const tip = pivot.clone().add(v3(0, -0.02, -length));
  b.surf = surf;
  b.set({ color: rgb(0x2e3034), mat: METAL });
  b.cylinder(pivot, tip, 0.045, 0.04, detail === 0 ? 8 : 5, true);
  // black / yellow striped shank end + the hook shoe
  b.set({ color: rgb(0xffd23a), mat: PAINT });
  b.cylinder(tip.clone().add(v3(0, 0, 0.32)), tip.clone().add(v3(0, 0, 0.12)), 0.05, 0.05, detail === 0 ? 8 : 5, false);
  b.set({ color: rgb(0x1e1f22), mat: METAL });
  b.box(tip.x, tip.y - 0.05, tip.z - 0.02, 0.07, 0.06, 0.09);
  b.surf = 0;
  return { pivot: pivot.clone(), axis: v3(-1, 0, 0), tip };
}

const STORE_WHITE: RGB = rgb(0xeceae4);
const STORE_OLIVE: RGB = rgb(0x6f7560);
const STORE_DARK: RGB = rgb(0x2c2e33);
const STORE_BAND: RGB = rgb(0xffd23a);

/**
 * External store hung at a hardpoint (design space; the store's centre line passes through `c`): pylon blade up to
 * `topY`, then the store by P03 id — `aam` slim missile with fins, `rocketPod` drum with a dark honeycomb face,
 * `bomb` / `clusterBomb` / `guidedBomb` fat bodies with tail fins (+ strakes). Unknown ids: a small pod.
 * P03 replaces / animates these; until then they make the jets read as armed (and the cook-off has something to cook).
 */
export function buildStore(b: GeoBuilder, kind: string, c: THREE.Vector3, topY: number, detail: 0 | 1 | 2, variant = 0): void {
  const prevVariant = b.variant;
  const seg = detail === 0 ? 12 : detail === 1 ? 7 : 5;
  const fins = detail < 2;
  const dims: Record<string, { r: number; L: number; col: RGB }> = {
    aam: { r: 0.08, L: 2.9, col: STORE_WHITE },
    rocketPod: { r: 0.22, L: 2.0, col: STORE_OLIVE },
    bomb: { r: 0.2, L: 2.3, col: STORE_OLIVE },
    clusterBomb: { r: 0.21, L: 2.4, col: STORE_OLIVE },
    guidedBomb: { r: 0.18, L: 2.1, col: STORE_OLIVE },
  };
  const d = dims[kind] ?? { r: 0.15, L: 1.6, col: STORE_OLIVE };
  const { r, L } = d;
  // pylon blade from the store's top to the wing / fuselage underside
  const top = c.y + r * 0.9;
  if (topY > top + 0.02) {
    b.set({ color: STORE_DARK, mat: PAINT });
    b.box(c.x, (top + topY) / 2, c.z + L * 0.05, 0.035, (topY - top) / 2 + 0.02, L * 0.3);
  }
  // P03: the store itself (not its pylon) is a geometry variant: hidden while fired / reloading
  b.set({ variant });
  b.push(new THREE.Matrix4().makeTranslation(c.x, c.y, c.z));
  b.set({ color: d.col, mat: PAINT });
  const zt = -L / 2;
  const zn = L / 2;
  if (kind === 'rocketPod') {
    b.lathe([[r * 0.8, zt], [r, zt + 0.12], [r, zn - 0.12], [r * 0.9, zn]], seg);
    b.set({ color: STORE_DARK, mat: DARK });
    b.disc(r * 0.88, zn, seg, 1);
    b.disc(r * 0.78, zt, seg, -1);
  } else if (kind === 'aam') {
    b.lathe([[r * 0.7, zt], [r, zt + 0.06], [r, zn - 0.35], [r * 0.6, zn - 0.12], [0.004, zn]], seg);
    b.set({ color: STORE_DARK, mat: DARK });
    b.disc(r * 0.7, zt, seg, -1);
    if (fins) {
      b.set({ color: STORE_WHITE, mat: PAINT });
      for (let k = 0; k < 4; k++) {
        const a = Math.PI / 4 + (k * Math.PI) / 2;
        const ca = Math.cos(a), sa = Math.sin(a);
        const p0 = v3(ca * r, sa * r, zt + 0.02), p1 = v3(ca * r, sa * r, zt + 0.32), p2 = v3(ca * r * 2.6, sa * r * 2.6, zt + 0.08), p3 = v3(ca * r * 2.6, sa * r * 2.6, zt + 0.02);
        b.fquadF(p0, p1, p2, p3, v3(-sa, ca, 0));
        b.fquadF(p0, p1, p2, p3, v3(sa, -ca, 0));
        const q0 = v3(ca * r, sa * r, zn - 0.75), q1 = v3(ca * r, sa * r, zn - 0.55), q2 = v3(ca * r * 1.9, sa * r * 1.9, zn - 0.64);
        b.ftri(q0, q1, q2);
        b.ftri(q0, q2, q1);
      }
      b.set({ color: STORE_BAND, mat: PAINT });
      b.lathe([[r * 1.01, zn - 0.5], [r * 1.01, zn - 0.44]], seg);
    }
  } else {
    // bombs: ogive nose, cylindrical body, boat tail + fins
    b.lathe([[r * 0.55, zt], [r * 0.8, zt + 0.25], [r, zt + 0.55], [r, zn - 0.6], [r * 0.75, zn - 0.25], [r * 0.3, zn - 0.05], [0.004, zn]], seg);
    b.set({ color: STORE_BAND, mat: PAINT });
    b.lathe([[r * 1.01, zn - 0.5], [r * 1.01, zn - 0.42]], seg);
    if (kind === 'clusterBomb') b.lathe([[r * 1.01, -0.05], [r * 1.01, 0.03]], seg);
    if (fins) {
      b.set({ color: d.col, mat: PAINT });
      for (let k = 0; k < 4; k++) {
        const a = Math.PI / 4 + (k * Math.PI) / 2;
        const ca = Math.cos(a), sa = Math.sin(a);
        const s = kind === 'guidedBomb' ? 1.9 : 1.7;
        const p0 = v3(ca * r * 0.55, sa * r * 0.55, zt + 0.02), p1 = v3(ca * r * 0.8, sa * r * 0.8, zt + 0.4), p2 = v3(ca * r * s, sa * r * s, zt + 0.25), p3 = v3(ca * r * s, sa * r * s, zt + 0.02);
        b.fquadF(p0, p1, p2, p3, v3(-sa, ca, 0));
        b.fquadF(p0, p1, p2, p3, v3(sa, -ca, 0));
        if (kind === 'guidedBomb') {
          const q0 = v3(ca * r, sa * r, zn - 0.9), q1 = v3(ca * r, sa * r, zn - 0.6), q2 = v3(ca * r * 1.6, sa * r * 1.6, zn - 0.8);
          b.ftri(q0, q1, q2);
          b.ftri(q0, q2, q1);
        }
      }
    }
  }
  b.pop();
  b.set({ variant: prevVariant });
}
