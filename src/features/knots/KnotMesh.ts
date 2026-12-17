import { H } from '../../highway/net/terrainSample';
import { KNOT, type KnotModel, type KnotRamp } from '../../highway/net/knot';

/**
 * T5-N01 · Knot geometry (no three.js: typed arrays relative to the knot anchor, ABSOLUTE − anchor).
 *  - near mesh: every ramp's deck sweep (asphalt, edge lines, parapets + fascia, soffit), its piers (column(s) +
 *    hammerhead) and the sodium lamps (vertex colour SODIUM = emissive in the deck material), the Ramp to Nowhere's
 *    rebar, cones and the ROAD CLOSED sawhorse. Every D03 segment (deck piece / pier) owns a vertex range so a
 *    falling piece can be hidden (the stand-in takes over); the lamps ride their deck piece (dark when it goes).
 *  - far silhouette: ~600 tris per knot (deck tops + fascias every ~60 m, a few piers).
 */

export const SODIUM: [number, number, number] = [1, 0.6, 0.2];
const ASPH: [number, number, number] = [0.085, 0.09, 0.105];
const ASPH_HI: [number, number, number] = [0.11, 0.115, 0.13];
const LINE: [number, number, number] = [0.85, 0.85, 0.8];
const YEL: [number, number, number] = [0.95, 0.72, 0.18];
const CONC: [number, number, number] = [0.72, 0.68, 0.62];
const CONC_D: [number, number, number] = [0.52, 0.5, 0.48];
const SOFF: [number, number, number] = [0.42, 0.41, 0.43];
const POLE: [number, number, number] = [0.3, 0.31, 0.33];
const RUST: [number, number, number] = [0.35, 0.16, 0.08];
const CONE: [number, number, number] = [1, 0.32, 0.04];
const WHITE: [number, number, number] = [0.95, 0.95, 0.92];
const RED: [number, number, number] = [0.75, 0.06, 0.05];

class Buf {
  p: number[] = [];
  c: number[] = [];
  constructor(private ax: number, private az: number) {}
  get verts(): number {
    return this.p.length / 3;
  }
  tri(ax: number, ay: number, az: number, bx: number, by: number, bz: number, cx: number, cy: number, cz: number, col: readonly number[]): void {
    const X = this.ax, Z = this.az;
    this.p.push(ax - X, ay, az - Z, bx - X, by, bz - Z, cx - X, cy, cz - Z);
    for (let k = 0; k < 3; k++) this.c.push(col[0], col[1], col[2]);
  }
  /** quad a b c d (any winding: the material is double-sided, flat shading) */
  quad(q: readonly number[], col: readonly number[]): void {
    this.tri(q[0], q[1], q[2], q[3], q[4], q[5], q[6], q[7], q[8], col);
    this.tri(q[0], q[1], q[2], q[6], q[7], q[8], q[9], q[10], q[11], col);
  }
  /** oriented box: centre, forward (fx, fz) unit horizontal, half extents (hx across, hy up, hz along) */
  box(cx: number, cy: number, cz: number, fx: number, fz: number, hx: number, hy: number, hz: number, col: readonly number[], topCol?: readonly number[], botCol?: readonly number[]): void {
    const rx = -fz, rz = fx;
    const P = (sx: number, sy: number, sz: number, o: number[]): void => {
      o.push(cx + rx * hx * sx + fx * hz * sz, cy + hy * sy, cz + rz * hx * sx + fz * hz * sz);
    };
    const c: number[] = [];
    for (const sy of [-1, 1]) for (const sz of [-1, 1]) for (const sx of [-1, 1]) P(sx, sy, sz, c);
    const v = (i: number) => [c[i * 3], c[i * 3 + 1], c[i * 3 + 2]];
    const face = (a: number, b: number, d: number, e: number, col2: readonly number[]) => this.quad([...v(a), ...v(b), ...v(d), ...v(e)], col2);
    // index = sy*4 + sz*2 + sx (bits: sx 1, sz 2, sy 4; 0 = −1)
    face(4, 5, 7, 6, topCol ?? col); // top
    face(0, 1, 3, 2, botCol ?? col); // bottom
    face(0, 1, 5, 4, col); // back (−z)
    face(2, 3, 7, 6, col); // front
    face(0, 2, 6, 4, col); // left
    face(1, 3, 7, 5, col); // right
  }
}

export interface KnotGeo {
  ax: number;
  az: number;
  pos: Float32Array;
  col: Float32Array;
  /** per ramp (model order): vertex ranges [v0, v1) of each deck piece, then of each pier (D03 order) */
  deck: Int32Array[];
  pier: Int32Array[];
  /** per ramp: per deck piece [left v0, v1, right v0, v1] of its parapet walls (inside the piece's deck range) */
  parapet: Int32Array[];
  /** the Ramp to Nowhere's barricade (cones + sawhorse + sign): vertex range, centre (ABSOLUTE) */
  barricade: { v0: number; v1: number; x: number; y: number; z: number } | null;
  tris: number;
}

/** detail 0 = phone / low (14 m quads, no markings), 1 = medium (14 m quads), 2 = high (7 m quads). */
export function* knotGeoGen(m: KnotModel, detail: number): Generator<void, KnotGeo> {
  const lowDetail = detail <= 0;
  const ax = Math.round(m.topo.x), az = Math.round(m.topo.z);
  const b = new Buf(ax, az);
  const deck: Int32Array[] = [];
  const pier: Int32Array[] = [];
  const parapet: Int32Array[] = [];
  let barricade: KnotGeo['barricade'] = null;
  const Q: number[] = new Array(12).fill(0);
  for (const r of m.ramps) {
    const nP = r.points.length - 1;
    const dr = new Int32Array(nP * 2);
    const hw = r.width / 2;
    const th = KNOT.thick, ph = KNOT.parapet;
    const step = detail >= 2 ? 1 : 2;
    const lampAt = new Map<number, number>();
    for (let q = 0; q < r.lamps.length; q += 2) lampAt.set(r.lamps[q], r.lamps[q + 1]);
    const top = r.level >= 4 ? ASPH_HI : ASPH;
    let i = 0, j = 0;
    const L = (k: number, l: number, h: number, o: number) => {
      Q[o] = r.x[k] - r.tz[k] * l;
      Q[o + 1] = r.y[k] + h;
      Q[o + 2] = r.z[k] + r.tx[k] * l;
    };
    const strip = (la: number, lb: number, ha: number, hb: number, col: readonly number[]) => {
      L(i, la, ha, 0);
      L(i, lb, hb, 3);
      L(j, lb, hb, 6);
      L(j, la, ha, 9);
      b.quad(Q, col);
    };
    const par = new Int32Array(nP * 4);
    for (let p = 0; p < nP; p++) {
      dr[p * 2] = b.verts;
      const i0 = r.points[p], i1 = r.points[p + 1];
      // parapets first, each side its own vertex range (a car punching through hides just that wall)
      for (const sd of [-1, 1]) {
        par[p * 4 + (sd < 0 ? 0 : 2)] = b.verts;
        for (i = i0; i < i1; i += step) {
          j = Math.min(i1, i + step);
          // the gore: no highway-side (left) parapet where the ramp leaves / joins the carriageway
          const sm = i * r.ds;
          const gore = sm < KNOT.gore || (r.cutB !== null && r.L - sm < KNOT.gore);
          if (sd < 0 && gore) continue;
          strip(sd * (hw - 0.35), sd * (hw - 0.35), 0, ph, CONC); // parapet inner face
          strip(sd * (hw - 0.35), sd * hw, ph, ph, CONC); // parapet top
          strip(sd * hw, sd * hw, ph, 0, CONC_D); // its outer face
        }
        par[p * 4 + (sd < 0 ? 1 : 3)] = b.verts;
      }
      for (i = i0; i < i1; i += step) {
        j = Math.min(i1, i + step);
        strip(-hw, hw, 0, 0, top); // deck top
        strip(-hw, hw, -th, -th, SOFF); // soffit
        for (const sd of [-1, 1]) {
          strip(sd * hw, sd * hw, 0, -th, CONC_D); // fascia
          if (!lowDetail) strip(sd * (hw - 0.75), sd * (hw - 0.57), 0.02, 0.02, r.lanes >= 2 ? LINE : sd < 0 ? YEL : LINE); // edge line
        }
        if (!lowDetail && r.lanes >= 2 && i % 2 === 0) strip(-0.09, 0.09, 0.02, 0.02, LINE); // dashes
        // lamps on this sample
        for (let k = i; k < j; k++) {
          const side = lampAt.get(k);
          if (side === undefined) continue;
          const fx = r.tx[k], fz = r.tz[k];
          const lx = -fz * side, lz = fx * side; // toward the side
          const px = r.x[k] + lx * (hw - 0.2), pz = r.z[k] + lz * (hw - 0.2);
          const y0 = r.y[k] + ph;
          b.box(px, y0 + 4.5, pz, fx, fz, 0.11, 4.5, 0.11, POLE);
          // the arm + head across the deck (glowing underside)
          b.box(px - lx * 1.3, y0 + 8.95, pz - lz * 1.3, fx, fz, 1.3, 0.1, 0.18, POLE, POLE, SODIUM);
        }
      }
      dr[p * 2 + 1] = b.verts;
    }
    deck.push(dr);
    parapet.push(par);
    // piers (D03 order = the model's pier list)
    const pr = new Int32Array(r.piers.length * 2);
    r.piers.forEach((pIdx, q) => {
      pr[q * 2] = b.verts;
      const i = r.points[pIdx];
      const fx = r.tx[i], fz = r.tz[i];
      const x = r.x[i], z = r.z[i];
      const bottom = r.y[i] - th;
      const g = H(x, z) - 3;
      // hammerhead under the deck
      b.box(x, bottom - 0.8, z, fx, fz, hw * 0.78, 0.8, 1.4, CONC);
      const h = bottom - 1.6 - g;
      if (h > 0.5) {
        if (r.level >= 4 || h > 44) {
          for (const sd of [-1, 1]) b.box(x - fz * sd * hw * 0.45, g + h / 2, z + fx * sd * hw * 0.45, fx, fz, 0.9, h / 2, 1.1, CONC_D);
        } else b.box(x, g + h / 2, z, fx, fz, 1.15, h / 2, 1.3, CONC_D);
      }
      pr[q * 2 + 1] = b.verts;
    });
    pier.push(pr);
    // the Ramp to Nowhere: rebar out of the broken end, a row of knocked-over cones, ROAD CLOSED on a sawhorse
    if (r.kind === 'nowhere') {
      const n = r.n;
      const fx = r.tx[n], fz = r.tz[n], rx = -fz, rz = fx;
      const ex = r.x[n], ez = r.z[n], ey = r.y[n];
      for (let k = 0; k < 9; k++) {
        const l = -hw + 0.6 + (k * (r.width - 1.2)) / 8;
        const len = 1.6 + ((k * 7) % 5) * 0.45;
        const droop = ((k * 3) % 4) * 0.12;
        b.box(ex + rx * l + fx * len * 0.5, ey - 0.6 - droop, ez + rz * l + fz * len * 0.5, fx, fz, 0.035, 0.035, len * 0.5, RUST);
      }
      // jagged broken edge (a darker concrete lip)
      b.box(ex, ey - th * 0.5, ez, fx, fz, hw, th * 0.5, 0.25, CONC_D);
      const v0 = b.verts;
      const bi = Math.max(0, n - 9); // ~60 m before the lip
      const bx = r.x[bi], bz = r.z[bi], by = r.y[bi];
      for (let k = 0; k < 6; k++) {
        const l = -hw + 1 + k * ((r.width - 2) / 5);
        const tipped = k % 2 === 1;
        const cx = bx + rx * l + fx * (k % 3) * 1.4, cz = bz + rz * l + fz * (k % 3) * 1.4;
        if (tipped) b.box(cx, by + 0.18, cz, rx, rz, 0.18, 0.18, 0.38, CONE, WHITE);
        else b.box(cx, by + 0.38, cz, fx, fz, 0.2, 0.38, 0.2, CONE, WHITE);
      }
      // sawhorse + sign
      const sx = bx + fx * 6, sz = bz + fz * 6;
      for (const sd of [-1, 1]) b.box(sx + rx * sd * 1.6, by + 0.55, sz + rz * sd * 1.6, fx, fz, 0.06, 0.55, 0.35, WHITE);
      b.box(sx, by + 1.0, sz, fx, fz, 1.9, 0.14, 0.05, RED, WHITE);
      b.box(sx, by + 1.55, sz, fx, fz, 1.3, 0.38, 0.04, WHITE, RED);
      b.box(sx, by + 1.55, sz - 0.001, fx, fz, 1.1, 0.12, 0.045, RED);
      barricade = { v0, v1: b.verts, x: sx, y: by + 1, z: sz };
    }
    yield;
  }
  return {
    ax, az, pos: Float32Array.from(b.p), col: Float32Array.from(b.c), deck, pier, parapet, barricade, tris: b.p.length / 9,
  };
}

/** Far silhouette (~600 tris): deck tops + outer fascias every ~10 samples, the tallest piers. */
export function knotFarGeo(m: KnotModel, ax: number, az: number): { pos: Float32Array; col: Float32Array } {
  const b = new Buf(ax, az);
  const Q: number[] = new Array(12).fill(0);
  let budget = 900;
  for (const r of m.ramps) {
    const hw = r.width / 2 + 0.3;
    const step = Math.max(6, Math.round(r.n / 14));
    for (let i = 0; i < r.n && budget > 0; i += step) {
      const j = Math.min(r.n, i + step);
      const L = (k: number, l: number, h: number, o: number) => {
        Q[o] = r.x[k] - r.tz[k] * l;
        Q[o + 1] = r.y[k] + h;
        Q[o + 2] = r.z[k] + r.tx[k] * l;
      };
      L(i, -hw, 0.6, 0);
      L(i, hw, 0.6, 3);
      L(j, hw, 0.6, 6);
      L(j, -hw, 0.6, 9);
      b.quad(Q, CONC);
      L(i, hw, 1, 0);
      L(i, hw, -KNOT.thick, 3);
      L(j, hw, -KNOT.thick, 6);
      L(j, hw, 1, 9);
      b.quad(Q, CONC_D);
      L(i, -hw, 1, 0);
      L(i, -hw, -KNOT.thick, 3);
      L(j, -hw, -KNOT.thick, 6);
      L(j, -hw, 1, 9);
      b.quad(Q, CONC_D);
      budget -= 6;
    }
    for (let q = 0; q < r.piers.length && budget > 0; q += 3) {
      const i = r.points[r.piers[q]];
      const g = H(r.x[i], r.z[i]) - 3;
      const h = r.y[i] - KNOT.thick - g;
      if (h < 8) continue;
      b.box(r.x[i], g + h / 2, r.z[i], r.tx[i], r.tz[i], 1.3, h / 2, 1.3, CONC_D);
      budget -= 12;
    }
  }
  return { pos: Float32Array.from(b.p), col: Float32Array.from(b.c) };
}

export type { KnotRamp };
