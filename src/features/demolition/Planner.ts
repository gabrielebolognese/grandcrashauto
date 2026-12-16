import { CITY } from '../citydamage/config';
import { ChunkLayout } from '../citydamage/layout';
import { F_NX, F_NZ, F_PX, F_PZ, K_ATTACH, K_CORE, K_PERIM, MAT_NAME, SL_STAND, ST_ALIVE, ST_BROKEN, resistOf } from '../citydamage/LiveBuilding';
import { MAX_SEC, type LotRec } from '../citydamage/lots';
import { slabFails } from '../citydamage/rules';
import { toppleDecision } from '../collapse/buildingTopple';
import { DAMAGE } from '../damage/config';
import { len2, len3 } from '../../core/math';
import { DEMO } from './config';

/**
 * D07 planner (PURE: no scene, no physics). It runs D02 / D03's OWN rules on a copy of a building's chunk state: the
 * charges go off group by group in the sequence's order (slab ascending, core before perimeter), each one is D02's
 * per-chunk hit formula (falloff × material resist vs hp, the sag cascade into the chunk above, facade peel), the
 * support rule (`slabFails`) runs after every group like D02's fixed step does, and the first failing slab goes
 * through D03's `toppleDecision`. Preview = result: the sequence fires exactly these groups, one per frame at most,
 * with a fixed step between them.
 */

export type Outcome = 'IMPLOSION' | 'TOPPLE' | 'KINK' | 'FIZZLE';

/** Chunk geometry both a ChunkLayout and a LiveBuilding expose (section frame boxes, outer faces, kinds). */
export interface ChunkGeo {
  readonly sec: Uint8Array;
  readonly kind: Uint8Array;
  readonly face: Uint8Array;
  readonly px: Float32Array;
  readonly py: Float32Array;
  readonly pz: Float32Array;
  readonly sx: Float32Array;
  readonly sy: Float32Array;
  readonly sz: Float32Array;
}

const SIDES = [F_PX, F_NX, F_PZ, F_NZ];

/** The outer face a charge on chunk i sits on: the wanted one if the chunk still has it, else its first outer face. */
export function sideOf(g: ChunkGeo, i: number, want: number): number {
  const f = g.face[i];
  if (want && f & want) return want;
  for (const s of SIDES) if (f & s) return s;
  return 0;
}

/**
 * Where a charge's blast goes off (ABSOLUTE x / z, world y): perimeter bay = the middle of its outer face, 5 cm in;
 * core = the core's centre (the perimeter ring stays out of its 2.5 m reach). Section frame → ABSOLUTE.
 */
export function anchorOf(g: ChunkGeo, lot: LotRec, i: number, want: number, out: { x: number; y: number; z: number }): void {
  const s = lot.secs[g.sec[i]];
  let px = g.px[i], pz = g.pz[i];
  const py = g.py[i] + g.sy[i] * 0.5;
  if (g.kind[i] !== K_CORE) {
    const side = sideOf(g, i, want);
    if (side === F_PX) px += g.sx[i] / 2 - 0.05;
    else if (side === F_NX) px -= g.sx[i] / 2 - 0.05;
    else if (side === F_PZ) pz += g.sz[i] / 2 - 0.05;
    else if (side === F_NZ) pz -= g.sz[i] / 2 - 0.05;
  }
  out.x = s.ax + s.cos * px + s.sin * pz;
  out.y = s.y + py;
  out.z = s.az - s.sin * px + s.cos * pz;
}

/** D02's hit numbers for a charge right now: base damage and reach (the G09 explosion slider scales both, like D02). */
export function chargeHit(core: boolean, sliders: number | undefined): { base: number; radius: number } {
  const exP = typeof sliders === 'number' && Number.isFinite(sliders) ? Math.max(0, sliders) : 1;
  const power = (Number.isFinite(DAMAGE.powerScale) ? Math.max(0, DAMAGE.powerScale) : 1) * exP;
  const C = DEMO.charge;
  _hit.base = (core ? C.coreDamage : C.damage) * power;
  _hit.radius = Math.max(0, C.radius) * (exP !== 1 ? Math.cbrt(exP) : 1);
  return _hit;
}
const _hit = { base: 0, radius: 0 };

/** A building's charges as the planner and the sequence read them. order = pool indices by step; steps by start. */
export interface ChargeSet {
  n: number;
  /** Per charge (0..n-1): chunk, core flag, wanted face. */
  chunk: Int16Array;
  core: Uint8Array;
  want: Uint8Array;
  /** Step groups: charges order[stepStart[s] .. stepStart[s + 1]) go off together. */
  order: Int16Array;
  stepStart: Int16Array;
  nSteps: number;
}

export function newChargeSet(cap: number): ChargeSet {
  return { n: 0, chunk: new Int16Array(cap), core: new Uint8Array(cap), want: new Uint8Array(cap), order: new Int16Array(cap), stepStart: new Int16Array(cap + 1), nSteps: 0 };
}

/** Sort the charges into step groups: slab ascending, core before perimeter (insertion sort, n ≤ 40). */
export function orderSteps(cs: ChargeSet, slabOf: Uint8Array): void {
  const o = cs.order;
  const key = (k: number) => slabOf[cs.chunk[k]] * 2 + (cs.core[k] ? 0 : 1);
  for (let k = 0; k < cs.n; k++) {
    let j = k;
    const kk = key(k);
    while (j > 0 && key(o[j - 1]) > kk) {
      o[j] = o[j - 1];
      j--;
    }
    o[j] = k;
  }
  let ns = 0, prev = -1;
  for (let q = 0; q < cs.n; q++) {
    const kk = key(o[q]);
    if (kk !== prev) {
      cs.stepStart[ns++] = q;
      prev = kk;
    }
  }
  cs.stepStart[ns] = cs.n;
  cs.nSteps = ns;
}

export interface Plan {
  outcome: Outcome;
  /** Lowest failed slab (-1 = none) and the step group whose blasts fail it. */
  failSlab: number;
  failStep: number;
  topple: boolean;
  /** Fall direction (unit, x / z) when it topples. */
  dx: number;
  dz: number;
  /** Hinge: the footprint's fall-side edge (ABSOLUTE x / z, world y); the falling block's height. */
  hx: number;
  hy: number;
  hz: number;
  stackH: number;
  /** D02's lean rule on what is left of the failed slab (a pancake that drifts: not a perfect implosion). */
  unbalanced: boolean;
  /** Chunks the charges + sag break before the failure. */
  broken: number;
  steps: number;
}

export function newPlan(): Plan {
  return { outcome: 'FIZZLE', failSlab: -1, failStep: -1, topple: false, dx: 0, dz: 0, hx: 0, hy: 0, hz: 0, stackH: 0, unbalanced: false, broken: 0, steps: 0 };
}

export class Planner {
  private st = new ChunkLayout();
  private slx = new Float32Array(MAX_SEC);
  private sly = new Float32Array(MAX_SEC);
  private slz = new Float32Array(MAX_SEC);
  private res = new Float32Array(5);
  private p = { x: 0, y: 0, z: 0 };
  private bal = { sx: 0, sz: 0, cx: 0, cy: 0, cz: 0, n: 0 };
  private dir = { dx: 0, dz: 0 };
  /** ms of the last run (budget ≤ 0.2 ms for ≤ 400 chunks). */
  lastMs = 0;

  /** Run the sequence on a copy of `lay` (not modified). `slider` = G09's explosion slider value (or undefined). */
  run(lay: ChunkLayout, lot: LotRec, cs: ChargeSet, slider: number | undefined, out: Plan): Plan {
    const t0 = performance.now();
    const st = this.st.copy(lay);
    for (let m = 0; m < 5; m++) this.res[m] = resistOf(MAT_NAME[m], 'explosion');
    out.outcome = 'FIZZLE';
    out.failSlab = -1;
    out.failStep = -1;
    out.topple = false;
    out.dx = out.dz = 0;
    out.unbalanced = false;
    out.broken = 0;
    out.steps = cs.nSteps;
    out.stackH = 0;
    out.hx = lot.ax;
    out.hy = lot.y;
    out.hz = lot.az;
    for (let s = 0; s < cs.nSteps; s++) {
      let broken = 0;
      for (let q = cs.stepStart[s]; q < cs.stepStart[s + 1]; q++) {
        const k = cs.order[q];
        const i = cs.chunk[k];
        if (i < 0 || i >= st.n) continue;
        const h = chargeHit(cs.core[k] === 1, slider);
        anchorOf(st, lot, i, cs.want[k], this.p);
        broken += this.hit(st, lot, this.p.x, this.p.y, this.p.z, h.base, h.radius);
      }
      out.broken += broken;
      if (broken <= 0) continue;
      const k = this.failing(st);
      if (k < 0) continue;
      this.decide(st, lot, k, s, out);
      break;
    }
    this.lastMs = performance.now() - t0;
    return out;
  }

  /** D02 LiveBuilding.failingSlab on the scratch state. */
  private failing(st: ChunkLayout): number {
    for (let j = 0; j < st.nSlabs; j++) {
      if (st.slabState[j] !== SL_STAND) continue;
      if (slabFailsNow(st, j)) return j;
    }
    return -1;
  }

  private decide(st: ChunkLayout, lot: LotRec, k: number, step: number, out: Plan): void {
    out.failSlab = k;
    out.failStep = step;
    out.stackH = Math.max(0, lot.top - lot.slabY[k]);
    // D03: support centroid of what is left of slab k vs the mass centroid of everything from k up (ABSOLUTE)
    const b = this.bal;
    let sw = 0, sx = 0, sz = 0, mw = 0, cx = 0, cy = 0, cz = 0, n = 0;
    // D02's lean rule (startCollapse): mass of slab k's remains left / right / front / back in the lot frame
    let L = 0, R = 0, F = 0, B = 0;
    for (let i = 0; i < st.n; i++) {
      if (st.state[i] !== ST_ALIVE) continue;
      const j = st.slab[i];
      if (j < k || st.slabState[j] !== SL_STAND) continue;
      const s = lot.secs[st.sec[i]];
      const px = st.px[i], pz = st.pz[i];
      const x = s.ax + s.cos * px + s.sin * pz, z = s.az - s.sin * px + s.cos * pz, y = s.y + st.py[i] + st.sy[i] * 0.5;
      const m = st.sx[i] * st.sy[i] * st.sz[i];
      mw += m;
      cx += x * m;
      cy += y * m;
      cz += z * m;
      if (j === k && st.kind[i] !== K_ATTACH) {
        sw += m;
        sx += x * m;
        sz += z * m;
        n++;
        const dx = x - lot.ax, dz = z - lot.az;
        const lx = lot.cos * dx - lot.sin * dz, lz = lot.sin * dx + lot.cos * dz;
        if (lx < 0) L += m;
        else R += m;
        if (lz < 0) B += m;
        else F += m;
      }
    }
    b.n = n;
    b.sx = sw > 0 ? sx / sw : 0;
    b.sz = sw > 0 ? sz / sw : 0;
    b.cx = mw > 0 ? cx / mw : 0;
    b.cy = mw > 0 ? cy / mw : 0;
    b.cz = mw > 0 ? cz / mw : 0;
    const topple = toppleDecision(lot, k, b, this.dir);
    out.topple = topple;
    const ix = L + R > 0 ? (R - L) / (L + R) : 0, iz = F + B > 0 ? (F - B) / (F + B) : 0;
    const bal = CITY.pancake.balance;
    out.unbalanced = Math.abs(ix) > bal || Math.abs(iz) > bal;
    out.hy = lot.y + lot.slabY[k];
    if (topple) {
      const dx = this.dir.dx, dz = this.dir.dz;
      out.dx = dx;
      out.dz = dz;
      // hinge = the footprint's fall-side edge (D03: the farthest corner along the fall)
      let far = -Infinity;
      for (let e = 0; e < 4; e++) {
        const ex = e & 1 ? lot.w / 2 : -lot.w / 2, ez = e & 2 ? lot.d / 2 : -lot.d / 2;
        const px = lot.cos * ex + lot.sin * ez, pz = -lot.sin * ex + lot.cos * ez;
        const along = px * dx + pz * dz;
        if (along > far) far = along;
      }
      out.hx = lot.ax + dx * far;
      out.hz = lot.az + dz * far;
    }
    const kink = lot.slabY[k] >= Math.max(0, DEMO.kinkK) * lot.top;
    out.outcome = kink ? 'KINK' : topple ? 'TOPPLE' : 'IMPLOSION';
  }

  /** D02 LiveBuilding.applyHit for a direct explosion (no beam, linear falloff, no annulus) on the scratch state. */
  private hit(st: ChunkLayout, lot: LotRec, bx: number, by: number, bz: number, base: number, r0: number): number {
    const ns = Math.min(lot.secs.length, MAX_SEC);
    for (let si = 0; si < ns; si++) {
      const s = lot.secs[si];
      const dx = bx - s.ax, dz = bz - s.az;
      this.slx[si] = s.cos * dx - s.sin * dz;
      this.slz[si] = s.sin * dx + s.cos * dz;
      this.sly[si] = by - s.y;
    }
    const r = Math.max(0.05, r0);
    const P = CITY.peel;
    let peels = 0, broken = 0;
    for (let i = 0; i < st.n; i++) {
      if (st.state[i] !== ST_ALIVE || st.slabState[st.slab[i]] !== SL_STAND) continue;
      const si = st.sec[i];
      const qx = this.slx[si], qy = this.sly[si], qz = this.slz[si];
      const y0 = st.py[i], y1 = y0 + st.sy[i];
      // out of reach vertically (same result as the full test below, cheaper: most chunks are on other floors)
      if (qy < y0 - r - 0.6 || qy > y1 + r + 0.6) continue;
      const hx = st.sx[i] / 2, hz = st.sz[i] / 2;
      const cx = st.px[i], cz = st.pz[i];
      const kx = qx < cx - hx ? cx - hx : qx > cx + hx ? cx + hx : qx;
      const ky = qy < y0 ? y0 : qy > y1 ? y1 : qy;
      const kz = qz < cz - hz ? cz - hz : qz > cz + hz ? cz + hz : qz;
      const d = len3(qx - kx, qy - ky, qz - kz);
      const touching = d < 0.6; // a directed hit: D02's `direct`
      if (d > r && !touching) continue;
      let f = 1;
      if (!touching) {
        f = 1 - d / r;
        if (f <= 0) continue;
      }
      const amount = base * f * this.res[st.mat[i]];
      if (!(amount >= 1)) continue;
      if (amount >= st.hp[i]) {
        const excess = amount - st.hp[i];
        st.hp[i] = 0;
        this.brk(st, i);
        broken++;
        if (excess > 1 && st.kind[i] !== K_ATTACH) broken += this.sag(st, i, excess * CITY.sag);
      } else {
        st.hp[i] -= amount;
        if (peels < P.max && f >= P.fMin && f <= P.fMax && st.kind[i] !== K_CORE && this.peel(st, lot, i, bx, bz)) peels++;
      }
    }
    return broken;
  }

  private brk(st: ChunkLayout, i: number): void {
    st.state[i] = ST_BROKEN;
    const j = st.slab[i];
    if (st.kind[i] === K_PERIM && st.perimA[j] > 0) st.perimA[j]--;
    else if (st.kind[i] === K_CORE && st.coreA[j] > 0) st.coreA[j]--;
  }

  /** D02 sagFrom: excess damage into the chunks above. */
  private sag(st: ChunkLayout, i: number, dmg: number): number {
    let n = 0, j = i, guard = 0;
    while (dmg > 1 && guard++ < 6) {
      const up = st.up[j];
      if (up < 0 || st.state[up] !== ST_ALIVE || st.slabState[st.slab[up]] !== SL_STAND) break;
      if (dmg < st.hp[up]) {
        st.hp[up] -= dmg;
        break;
      }
      dmg = (dmg - st.hp[up]) * CITY.sag;
      st.hp[up] = 0;
      this.brk(st, up);
      n++;
      j = up;
    }
    return n;
  }

  /** D02 peel (geometry only: the chunk shrinks away from the blast and loses that outer face). */
  private peel(st: ChunkLayout, lot: LotRec, i: number, bx: number, bz: number): boolean {
    const f = st.face[i] & (F_PX | F_NX | F_PZ | F_NZ);
    if (!f) return false;
    const s = lot.secs[st.sec[i]];
    const dx = bx - s.ax, dz = bz - s.az;
    const lx = s.cos * dx - s.sin * dz - st.px[i], lz = s.sin * dx + s.cos * dz - st.pz[i];
    const l = len2(lx, lz) || 1;
    const nx = lx / l, nz = lz / l;
    let best = 0, bestDot = 0.3;
    if (f & F_PX && nx > bestDot) {
      best = F_PX;
      bestDot = nx;
    }
    if (f & F_NX && -nx > bestDot) {
      best = F_NX;
      bestDot = -nx;
    }
    if (f & F_PZ && nz > bestDot) {
      best = F_PZ;
      bestDot = nz;
    }
    if (f & F_NZ && -nz > bestDot) {
      best = F_NZ;
      bestDot = -nz;
    }
    if (!best) return false;
    const depth = Math.min(CITY.peel.depth, (best === F_PX || best === F_NX ? st.sx[i] : st.sz[i]) * 0.3);
    if (depth < 0.08) return false;
    if (best === F_PX) {
      st.px[i] -= depth / 2;
      st.sx[i] -= depth;
    } else if (best === F_NX) {
      st.px[i] += depth / 2;
      st.sx[i] -= depth;
    } else if (best === F_PZ) {
      st.pz[i] -= depth / 2;
      st.sz[i] -= depth;
    } else {
      st.pz[i] += depth / 2;
      st.sz[i] -= depth;
    }
    st.face[i] &= ~best;
    return true;
  }
}

/** The D02 support rule on slab j of a layout. */
export function slabFailsNow(st: ChunkLayout, j: number): boolean {
  return slabFails(st.perimA[j], st.perimT[j], st.coreA[j], st.coreT[j]);
}

/** Compass label of a horizontal direction (heading 0 = north = −Z). */
export function compass(dx: number, dz: number): string {
  const deg = ((Math.atan2(dx, -dz) * 180) / Math.PI + 360) % 360;
  const names = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
  return names[Math.round(deg / 45) % 8];
}
