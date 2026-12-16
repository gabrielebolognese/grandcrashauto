import type { ShipTemplate } from '../models/template';
import { SHIPS_CFG } from '../config';

/**
 * SH03 · watertight compartments of one free ship body (whole hull or a split piece). Every hull section of the body
 * is split by a centreline bulkhead into a PORT (+X) and a STARBOARD (−X) compartment (liner 12, tanker 4 + 10 cargo
 * tanks, speedboat 2). Capacity = Σ section volume ½ × permeability (0.85 cabins / cargo, 0.95 tanks, 0.6 engine
 * room). Per fixed step (allocation free, ~24 compartments):
 *  - holes: Torricelli Q = 0.6 A √(2 g h), h = sea surface at the hole − max(hole y, inside level) (a lifted
 *    compartment drains the other way at half rate);
 *  - downflooding: the sea above the lowest deck corner pours in over a weir (hatches, doors, vents):
 *    Q = 1.7 w h^1.5, w = `downflood` × compartment length;
 *  - progressive flooding: water above a bulkhead crest (the bulkhead deck, 75 % of the freeboard) spills into the
 *    neighbour fore / aft / across (weir flow);
 *  - × sinkSpeed (time scale, default 6).
 * Outputs: fill / inside level per compartment, the station flood shares, Σ free-surface inertia (GM loss), inflow.
 * ShipFloat turns the water into weight at each compartment centroid (one side → list, the bow → trim).
 */

/** What Flooding reads of its body's stations (ShipFloat satisfies it). Root space. */
export interface FloodStations {
  readonly n: number;
  readonly z: Float32Array;
  readonly keel: Float32Array;
  readonly deck: Float32Array;
  readonly hb: Float32Array;
  readonly vol: Float32Array;
  readonly wl: number;
}

/** The sea surface (world y, NaN = dry) at a root z of the body and a world x / z (still level + the waves). */
export interface FloodSea {
  seaAt(zRoot: number, wx: number, wz: number): number;
  /** the still level at a root z (no waves: spray over the deck doesn't count as downflooding) */
  stillAt(zRoot: number): number;
}

const PERM_CABIN = 0.85;
const PERM_TANK = 0.95;
const PERM_ENGINE = 0.6;
/** engine room: the hull section under this share of the length from the stern */
export const ENGINE_U = 0.3;

export class Flooding {
  /** compartments */
  readonly nc: number;
  /** +1 port (+X), −1 starboard */
  readonly side: Float32Array;
  /** template part index of its hull section */
  readonly part: Int16Array;
  /** station bins [b0, b1) */
  readonly b0: Int16Array;
  readonly b1: Int16Array;
  /** root-space z range, centre, length */
  readonly z0: Float32Array;
  readonly z1: Float32Array;
  readonly zc: Float32Array;
  readonly len: Float32Array;
  /** capacity-weighted root keel / deck y and half breadth */
  readonly keel: Float32Array;
  readonly deck: Float32Array;
  readonly hb: Float32Array;
  /** bulkhead crest (root y): spills to the neighbours above it */
  readonly bh: Float32Array;
  /** m³ it can hold (× permeability), m³ now, share 0..1, inside level (world y) */
  readonly cap: Float32Array;
  readonly water: Float32Array;
  readonly fill: Float32Array;
  readonly lvl: Float32Array;
  readonly perm: Float32Array;
  /** hole area (m²) and the root point of its lowest hole */
  readonly hole: Float32Array;
  readonly hx: Float32Array;
  readonly hy: Float32Array;
  readonly hz: Float32Array;
  /** torn face (split) */
  readonly open: Uint8Array;
  /** cargo tank (oil) / engine room */
  readonly tank: Uint8Array;
  readonly engine: Uint8Array;
  /** neighbours: same side toward the bow / stern, the other side (−1 = none) */
  readonly fore: Int16Array;
  readonly aft: Int16Array;
  readonly other: Int16Array;
  /** per station: its port / starboard compartment, its share of that compartment's capacity */
  readonly binP: Int16Array;
  readonly binS: Int16Array;
  readonly vshare: Float32Array;
  /** Σ capacity, Σ water (m³) */
  capAll: number;
  waterAll = 0;
  /** Σ free-surface inertia (m⁴) of the partly filled compartments (GM loss = fsI / ∇) */
  fsI = 0;
  /** compartments with a hole (this step / the last one: the pumps only run on an intact hull) */
  holed = 0;
  private holedAll = 0;
  /** inflow of the last step (m³/s of game time, × sinkSpeed) */
  inflow = 0;
  /** torn faces open progressively (× their hole area: the stern sequence starts it low) */
  openK = 1;

  /** a broken piece: its torn internal bulkheads leak (low crests, faster spill) */
  readonly leaky: boolean;

  constructor(tpl: ShipTemplate, st: FloodStations, parts: readonly number[], leaky = false) {
    this.leaky = leaky;
    const n = st.n;
    const secs = parts.filter((k) => !!tpl.parts[k] && (tpl.parts[k].kind === 'hull' || tpl.parts[k].kind === 'cargo')).sort((a, b) => tpl.parts[a].z0 - tpl.parts[b].z0);
    // station bin extents (root z)
    const lo = new Float32Array(n);
    const hi = new Float32Array(n);
    for (let b = 0; b < n; b++) {
      const dzA = b > 0 ? (st.z[b] - st.z[b - 1]) / 2 : n > 1 ? (st.z[1] - st.z[0]) / 2 : 1;
      const dzB = b < n - 1 ? (st.z[b + 1] - st.z[b]) / 2 : n > 1 ? (st.z[n - 1] - st.z[n - 2]) / 2 : 1;
      lo[b] = st.z[b] - Math.max(0.05, dzA);
      hi[b] = st.z[b] + Math.max(0.05, dzB);
    }
    // bin → section: the section containing the bin centre, else the nearest one (monotonic: bins are sorted)
    const binSec = new Int16Array(n).fill(-1);
    for (let b = 0; b < n; b++) {
      const z = st.z[b];
      let best = -1;
      let bd = Infinity;
      for (let s = 0; s < secs.length; s++) {
        const p = tpl.parts[secs[s]];
        const d = z < p.z0 ? p.z0 - z : z > p.z1 ? z - p.z1 : 0;
        if (d < bd) {
          bd = d;
          best = s;
        }
      }
      binSec[b] = best;
    }
    // sections that own bins, in order
    const used: number[] = [];
    for (let s = 0; s < secs.length; s++) {
      for (let b = 0; b < n; b++) {
        if (binSec[b] === s) {
          used.push(s);
          break;
        }
      }
    }
    if (!used.length && n > 0) {
      // no hull section in this body (odd piece): one pair over every station
      used.push(-1);
      binSec.fill(-1);
    }
    const nc = used.length * 2;
    this.nc = nc;
    this.side = new Float32Array(nc);
    this.part = new Int16Array(nc);
    this.b0 = new Int16Array(nc);
    this.b1 = new Int16Array(nc);
    this.z0 = new Float32Array(nc);
    this.z1 = new Float32Array(nc);
    this.zc = new Float32Array(nc);
    this.len = new Float32Array(nc);
    this.keel = new Float32Array(nc);
    this.deck = new Float32Array(nc);
    this.hb = new Float32Array(nc);
    this.bh = new Float32Array(nc);
    this.cap = new Float32Array(nc);
    this.water = new Float32Array(nc);
    this.fill = new Float32Array(nc);
    this.lvl = new Float32Array(nc);
    this.perm = new Float32Array(nc);
    this.hole = new Float32Array(nc);
    this.hx = new Float32Array(nc);
    this.hy = new Float32Array(nc);
    this.hz = new Float32Array(nc);
    this.open = new Uint8Array(nc);
    this.tank = new Uint8Array(nc);
    this.engine = new Uint8Array(nc);
    this.fore = new Int16Array(nc).fill(-1);
    this.aft = new Int16Array(nc).fill(-1);
    this.other = new Int16Array(nc).fill(-1);
    this.binP = new Int16Array(n).fill(-1);
    this.binS = new Int16Array(n).fill(-1);
    this.vshare = new Float32Array(n);
    const zEng = tpl.sternZ + (tpl.bowZ - tpl.sternZ) * ENGINE_U;
    let capAll = 0;
    for (let u = 0; u < used.length; u++) {
      const s = used[u];
      const pk = s >= 0 ? secs[s] : -1;
      const P = pk >= 0 ? tpl.parts[pk] : null;
      let b0 = -1;
      let b1 = -1;
      for (let b = 0; b < n; b++) {
        if (binSec[b] !== s) continue;
        if (b0 < 0) b0 = b;
        b1 = b + 1;
      }
      if (b0 < 0) {
        b0 = 0;
        b1 = n;
      }
      let vs = 0;
      let kw = 0;
      let dw = 0;
      let hw = 0;
      let zw = 0;
      for (let b = b0; b < b1; b++) {
        const v = st.vol[b];
        vs += v;
        kw += v * st.keel[b];
        dw += v * st.deck[b];
        hw += v * st.hb[b];
        zw += v * st.z[b];
      }
      const vv = Math.max(1e-3, vs);
      for (let b = b0; b < b1; b++) this.vshare[b] = st.vol[b] / vv;
      const keel = kw / vv;
      const deck = dw / vv;
      const hb = Math.max(0.2, hw / vv);
      const isTank = P?.kind === 'cargo';
      const isEngine = secs.length > 1 && !!P && zEng >= P.z0 && zEng <= P.z1;
      const perm = isTank ? PERM_TANK : isEngine ? PERM_ENGINE : PERM_CABIN;
      const z0 = lo[b0];
      const z1 = hi[b1 - 1];
      const wl = st.wl;
      const bh = leaky ? keel + SHIPS_CFG.pieceCrest * (deck - keel) : Math.max(keel + 0.3 * (deck - keel), Math.min(deck, wl + 0.75 * (deck - wl)));
      for (let k = 0; k < 2; k++) {
        const c = u * 2 + k;
        this.side[c] = k === 0 ? 1 : -1;
        this.part[c] = pk;
        this.b0[c] = b0;
        this.b1[c] = b1;
        this.z0[c] = z0;
        this.z1[c] = z1;
        this.zc[c] = zw / vv;
        this.len[c] = Math.max(0.5, z1 - z0);
        this.keel[c] = keel;
        this.deck[c] = deck;
        this.hb[c] = hb;
        this.bh[c] = bh;
        this.perm[c] = perm;
        this.cap[c] = Math.max(0.01, (vs / 2) * perm);
        this.tank[c] = isTank ? 1 : 0;
        this.engine[c] = isEngine ? 1 : 0;
        this.other[c] = u * 2 + (1 - k);
        if (u > 0) this.aft[c] = (u - 1) * 2 + k;
        if (u < used.length - 1) this.fore[c] = (u + 1) * 2 + k;
        capAll += this.cap[c];
      }
      for (let b = b0; b < b1; b++) {
        this.binP[b] = u * 2;
        this.binS[b] = u * 2 + 1;
      }
    }
    this.capAll = Math.max(0.01, capAll);
  }

  /** The port compartment of the section nearest a root z (−1 = none). */
  pairAt(z: number): number {
    let best = -1;
    let bd = Infinity;
    for (let c = 0; c < this.nc; c += 2) {
      const d = z < this.z0[c] ? this.z0[c] - z : z > this.z1[c] ? z - this.z1[c] : 0;
      if (d < bd) {
        bd = d;
        best = c;
      }
    }
    return best;
  }

  /** The compartment a root point falls in (its side by x; the centreline → port). */
  compAt(x: number, z: number): number {
    const c = this.pairAt(z);
    if (c < 0) return -1;
    return x < 0 && this.other[c] >= 0 ? this.other[c] : c;
  }

  /**
   * A hole at a root-space point (m²): its section by z, its side by x (within 15 % of the half breadth of the
   * centreline: both sides share it). Returns the (port-side) compartment index, −1 = none.
   */
  addHole(x: number, y: number, z: number, area: number): number {
    const c = this.pairAt(z);
    if (c < 0 || !(area > 0)) return -1;
    const o = this.other[c];
    const k = x / Math.max(0.3, this.hb[c]);
    if (k > 0.15 || o < 0) this.holeIn(c, x, y, z, area);
    else if (k < -0.15) this.holeIn(o, x, y, z, area);
    else {
      this.holeIn(c, Math.abs(x), y, z, area / 2);
      this.holeIn(o, -Math.abs(x), y, z, area / 2);
    }
    return c;
  }

  private holeIn(c: number, x: number, y: number, z: number, area: number): void {
    const H = Math.max(0.5, this.deck[c] - this.keel[c]);
    const face = Math.max(1, this.len[c] * H + this.hb[c] * this.len[c]);
    const fresh = this.hole[c] <= 0;
    this.hole[c] = Math.min(face, this.hole[c] + area);
    this.holedAll++;
    if (fresh || y < this.hy[c]) {
      // the lowest hole sets the head (its x stays on this compartment's side)
      this.hx[c] = this.side[c] * Math.min(this.hb[c], Math.abs(x));
      this.hy[c] = Math.max(this.keel[c], Math.min(this.deck[c], y));
      this.hz[c] = Math.max(this.z0[c], Math.min(this.z1[c], z));
    }
  }

  /** A torn face at root z (split): the whole half-section of both compartments there is open (× k). */
  openFace(z: number, k: number): void {
    const c = this.pairAt(z);
    if (c < 0) return;
    for (const i of [c, this.other[c]]) {
      if (i < 0) continue;
      const H = Math.max(0.5, this.deck[i] - this.keel[i]);
      // torn open: the machinery / cabins there are wreckage, the section holds water fully
      if (this.perm[i] < 1) {
        const raw = this.cap[i] / this.perm[i];
        this.capAll += raw - this.cap[i];
        this.perm[i] = 1;
        this.cap[i] = raw;
      }
      this.open[i] = 1;
      this.hole[i] += this.hb[i] * H * k;
      this.holedAll++;
      this.hx[i] = this.side[i] * this.hb[i] * 0.5;
      this.hy[i] = this.keel[i];
      this.hz[i] = Math.max(this.z0[i], Math.min(this.z1[i], z));
    }
  }

  /** Copy water + holes of the matching compartments (same section + side) of the body this one split from. */
  inherit(o: Flooding): void {
    for (let c = 0; c < this.nc; c++) {
      for (let j = 0; j < o.nc; j++) {
        if (o.part[j] !== this.part[c] || o.side[j] !== this.side[c]) continue;
        this.water[c] = Math.min(this.cap[c], Math.max(this.water[c], o.water[j] * (this.cap[c] / Math.max(0.01, o.cap[j]))));
        if (o.hole[j] > 0 && !this.open[c]) {
          this.hole[c] = Math.max(this.hole[c], o.hole[j]);
          this.hx[c] = o.hx[j];
          this.hy[c] = o.hy[j];
          this.hz[c] = o.hz[j];
        }
        break;
      }
      this.fill[c] = this.water[c] / this.cap[c];
    }
  }

  /** Dry and sealed (R / repair). */
  clear(): void {
    this.water.fill(0);
    this.fill.fill(0);
    this.hole.fill(0);
    this.open.fill(0);
    this.waterAll = 0;
    this.fsI = 0;
    this.holed = 0;
    this.holedAll = 0;
    this.inflow = 0;
  }

  /**
   * One fixed step. R = row-major rotation (column j = the body's axis j in world), (tx, ty, tz) = body origin (LOCAL).
   * `flood` (per station, out) = mean fill of its two compartments.
   */
  step(sea: FloodSea, R: Float64Array, tx: number, ty: number, tz: number, dt: number, g: number, flood: Float32Array): void {
    const C = SHIPS_CFG;
    const sink = C.sinkSpeed;
    const k = dt * sink;
    const dfW = C.downflood;
    const spillW = C.spillOpen * (this.leaky ? C.pieceSpill : 1);
    const r0 = R[0], r1 = R[1], r2 = R[2], r3 = R[3], r4 = R[4], r5 = R[5], r6 = R[6], r7 = R[7], r8 = R[8];
    let inflow = 0;
    let holed = 0;
    const nc = this.nc;
    // ── 1. levels, holes, downflooding ──
    for (let c = 0; c < nc; c++) {
      const s = this.side[c];
      const hb = this.hb[c];
      const kl = this.keel[c];
      const dk = this.deck[c];
      const za = this.z0[c];
      const zb = this.z1[c];
      const rx = r3 * s * hb;
      const rk = r4 * kl;
      const rd = r4 * dk;
      const ra = r5 * za;
      const rb = r5 * zb;
      const ylo = ty + (rx < 0 ? rx : 0) + (rk < rd ? rk : rd) + (ra < rb ? ra : rb);
      const yhi = ty + (rx > 0 ? rx : 0) + (rk > rd ? rk : rd) + (ra > rb ? ra : rb);
      let w = this.water[c];
      const cap = this.cap[c];
      let level = ylo + (yhi - ylo) * (w / cap);
      // sea surface at the compartment centre
      const xm = s * hb * 0.5;
      const ym = (kl + dk) * 0.5;
      const zm = this.zc[c];
      const seaC = sea.seaAt(zm, tx + r0 * xm + r1 * ym + r2 * zm, tz + r6 * xm + r7 * ym + r8 * zm);
      let q = 0;
      // holes (Torricelli), both ways
      const A = this.hole[c] * (this.open[c] ? this.openK : 1);
      if (A > 0) {
        holed++;
        const hx = this.hx[c];
        const hy = this.hy[c];
        const hz = this.hz[c];
        const hyW = ty + r3 * hx + r4 * hy + r5 * hz;
        const seaH = sea.seaAt(hz, tx + r0 * hx + r1 * hy + r2 * hz, tz + r6 * hx + r7 * hy + r8 * hz);
        const top = level > hyW ? level : hyW;
        if (seaH === seaH && seaH > top) q += 0.6 * A * Math.sqrt(2 * g * (seaH - top));
        else if (level > hyW + 0.02 && w > 0) {
          const out = seaH === seaH && seaH > hyW ? seaH : hyW;
          if (level > out) q -= 0.3 * A * Math.sqrt(2 * g * (level - out));
        }
      }
      // downflooding over the lowest deck corner (hatches, doors, vents) once it is under the still level
      let down = false;
      const still = seaC === seaC ? sea.stillAt(zm) : NaN;
      if (still === still && w < cap) {
        const dmin = ty + (rx < 0 ? rx : 0) + rd + (ra < rb ? ra : rb);
        const sill = level > dmin ? level : dmin;
        if (still > sill + C.downfloodSill) {
          const h = still - sill;
          q += 1.7 * dfW * this.len[c] * h * Math.sqrt(h);
          down = true;
        }
      }
      // an intact hull's bilge pumps clear what sloshed in (never against a hole or the sea pouring in)
      if (!down && A <= 0 && w > 0 && this.holedAll === 0) q -= cap * C.pumpRate / Math.max(0.1, sink);
      if (q !== 0) {
        w = Math.max(0, Math.min(cap, w + q * k));
        if (q > 0) inflow += q * sink;
        level = ylo + (yhi - ylo) * (w / cap);
      }
      this.water[c] = w;
      this.lvl[c] = level;
    }
    // ── 2. progressive flooding: over the bulkhead crests into the neighbours (weir flow) ──
    for (let c = 0; c < nc; c++) {
      if (this.water[c] <= 0) continue;
      const s = this.side[c];
      const rx = r3 * s * this.hb[c];
      const rh = r4 * this.bh[c];
      for (let j = 0; j < 3; j++) {
        const nb = j === 0 ? this.fore[c] : j === 1 ? this.aft[c] : this.other[c];
        if (nb < 0) continue;
        let crest: number;
        let wLen: number;
        if (j < 2) {
          const zj = j === 0 ? this.z1[c] : this.z0[c];
          crest = ty + (rx < 0 ? rx : 0) + rh + r5 * zj;
          wLen = this.hb[c];
        } else {
          // the centreline bulkhead runs up to the deck (one-sided flooding stays one-sided: she lists, then rolls)
          const ra = r5 * this.z0[c];
          const rb = r5 * this.z1[c];
          crest = ty + r4 * (this.leaky ? this.bh[c] : this.deck[c]) + (ra < rb ? ra : rb);
          wLen = this.len[c];
        }
        const L = this.lvl[c];
        const Ln = this.lvl[nb];
        if (j === 2 && L > Ln + 0.05 && !this.leaky) {
          // cross-flooding ducts through the centreline bulkhead: a slow pipe that evens the sides out
          const room0 = this.cap[nb] - this.water[nb];
          if (room0 > 0) {
            const A = C.crossDuct * Math.cbrt(this.cap[c] * this.cap[c]);
            let mv = 0.6 * A * Math.sqrt(2 * g * (L - Ln)) * k;
            const lim = Math.min(this.water[c] * 0.25, room0, (this.water[c] - this.water[nb]) * 0.5);
            if (mv > lim) mv = lim;
            if (mv > 0) {
              this.water[c] -= mv;
              this.water[nb] += mv;
            }
          }
        }
        if (L <= crest || L <= Ln + 0.01) continue;
        const h = L - (crest > Ln ? crest : Ln);
        const room = this.cap[nb] - this.water[nb];
        if (room <= 0) continue;
        let mv = 1.7 * spillW * wLen * h * Math.sqrt(h) * k;
        const lim = this.water[c] * 0.25;
        if (mv > lim) mv = lim;
        if (mv > room) mv = room;
        this.water[c] -= mv;
        this.water[nb] += mv;
      }
    }
    // ── 3. outputs ──
    let wAll = 0;
    let fs = 0;
    for (let c = 0; c < nc; c++) {
      const f = this.water[c] / this.cap[c];
      this.fill[c] = f;
      wAll += this.water[c];
      if (f > 0.01 && f < 0.99) {
        const hb = this.hb[c];
        fs += ((this.len[c] * hb * hb * hb) / 12) * 4 * f * (1 - f);
      }
    }
    for (let b = 0; b < flood.length; b++) {
      const p = this.binP[b];
      const sb = this.binS[b];
      flood[b] = p >= 0 && sb >= 0 ? (this.fill[p] + this.fill[sb]) * 0.5 : p >= 0 ? this.fill[p] : 0;
    }
    this.waterAll = wAll;
    this.fsI = fs;
    this.holed = holed;
    this.holedAll = holed;
    this.inflow = inflow;
  }
}
