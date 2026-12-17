import { CONFIG } from '../../config';
import { newSeaInfo, seaSigned } from './geo';
import { noiseFor, sstep } from './noise';
import { newRiverInfo, riverAt, riversInRect, type RiverSample } from './river';
import { len2 } from '../../core/math';
import { beginGenRect, endGenRect, mixInto, newInfo } from './height';
import { waterGlowAny, waterGlowMix, waterLavaAny, waterLavaOf } from './waterGlow';

/**
 * O01 Slice C · river water strips. PURE + worker-safe, ABSOLUTE in, block-local geometry out.
 *
 * Per block (CONFIG.terrain.river.block m, absolute grid): W01's centreline samples (`riversInRect`, grid aligned to
 * absolute multiples of the step so neighbouring blocks see the SAME samples in their overlap) are chained into
 * polylines (nearest sample ahead along the flow), lightly smoothed, then cut exactly at the block border (the cut
 * points are identical from both sides → strips meet without gaps or overlaps). Each point becomes 3 vertices across
 * (bank, centre, bank) at the water level; at a sea mouth the level eases down to the sea and the strip ends offshore.
 * Attributes: position (block-local x, absolute y, block-local z), aRiver (across −1/0/1, foam 0..1, speed m/s,
 * half width), aFlow (downstream unit XZ), aGlowC (ASK-T4 B26 "liquid light": the biome mix's shallow colour ×
 * `water.glow`, linear, 0 where nothing glows; the shader × night). Foam = rapids (level slope > rapidsSlope, the
 * spec's 1.5 %), seeded gorge rapids on narrow rivers, the mouth.
 */

export interface RiverBlockData {
  bi: number;
  bj: number;
  /** vertex count (0 = no river in this block) */
  count: number;
  positions: Float32Array;
  river: Float32Array;
  flow: Float32Array;
  /** per vertex RGB glow (linear, × water.glow; zeros where no biome of the mix glows) */
  glow: Float32Array;
  index: Uint32Array;
  /** centreline points (block-local x, z, level, flowX, flowZ, halfWidth) for the surge walker / video maker */
  line: Float32Array;
}

const SEA = newSeaInfo();

interface Pt {
  x: number;
  z: number;
  y: number;
  w: number;
  fx: number;
  fz: number;
  v: number;
  c: number;
  /** liquid-light glow colour (linear RGB × water.glow) */
  gr: number;
  gg: number;
  gb: number;
}

const GI = newInfo();
const GC = [0, 0, 0];

function speedOf(halfWidth: number): number {
  const R = CONFIG.terrain.river;
  const t = (halfWidth - R.widthInland) / Math.max(1, R.widthMouth - R.widthInland);
  return 6 - 4 * Math.min(1, Math.max(0, t));
}

/** Seeded rapids sections of narrow (gorge) rivers, 0..1 (the strips and the water feature's mist agree). */
export function gorgeFoam(n: ReturnType<typeof noiseFor>, ax: number, az: number, halfWidth: number): number {
  const g = n.n(ax / 240 + 7.7, az / 240 - 3.1);
  return sstep(0.5, 0.75, g) * (1 - sstep(24, 40, halfWidth)) * CONFIG.terrain.river.gorgeRapids;
}

const PROBE = newRiverInfo();
function mayHaveRiver(x0: number, z0: number, x1: number, z1: number, seed: number): boolean {
  for (let j = 0; j < 6; j++) {
    for (let i = 0; i < 6; i++) {
      const x = x0 + ((x1 - x0) * i) / 5;
      const z = z0 + ((z1 - z0) * j) / 5;
      if (riverAt(x, z, seed, PROBE).d < 1e9) return true;
    }
  }
  return false;
}

/** Chain unordered centreline samples into polylines (downstream order). */
function chain(samples: RiverSample[], link: number): RiverSample[][] {
  const n = samples.length;
  const used = new Uint8Array(n);
  const out: RiverSample[][] = [];
  const near = (from: RiverSample, dx: number, dz: number): number => {
    let best = -1;
    let bd = link * link;
    for (let j = 0; j < n; j++) {
      if (used[j]) continue;
      const s = samples[j];
      const ex = s.x - from.x;
      const ez = s.z - from.z;
      const d2 = ex * ex + ez * ez;
      if (d2 >= bd || d2 < 1e-6) continue;
      if (ex * dx + ez * dz < 0.35 * Math.sqrt(d2)) continue; // ahead only
      bd = d2;
      best = j;
    }
    return best;
  };
  for (let i = 0; i < n; i++) {
    if (used[i]) continue;
    used[i] = 1;
    const line: RiverSample[] = [samples[i]];
    // forward (downstream), then backward (upstream)
    for (const sgn of [1, -1]) {
      let cur = samples[i];
      let dx = cur.flowX * sgn;
      let dz = cur.flowZ * sgn;
      for (let guard = 0; guard < 4000; guard++) {
        const j = near(cur, dx, dz);
        if (j < 0) break;
        used[j] = 1;
        const s = samples[j];
        const ex = s.x - cur.x;
        const ez = s.z - cur.z;
        const l = len2(ex, ez);
        if (l < 5) continue; // a coincident x/z crossing: skip it, keep looking from the same point
        // blend the heading with the river's own flow (robust in bends)
        const f = s.flowX * dx + s.flowZ * dz >= 0 ? 1 : -1;
        dx = ex / l + s.flowX * f * 0.5;
        dz = ez / l + s.flowZ * f * 0.5;
        const dl = len2(dx, dz) || 1;
        dx /= dl;
        dz /= dl;
        if (sgn > 0) line.push(s);
        else line.unshift(s);
        cur = s;
      }
    }
    if (line.length >= 3) out.push(line);
  }
  return out;
}

export function buildRiverBlock(bi: number, bj: number, seed = CONFIG.game.seed): RiverBlockData {
  const R = CONFIG.terrain.river;
  const B = R.block;
  const step = 24;
  const x0 = bi * B;
  const z0 = bj * B;
  const x1 = x0 + B;
  const z1 = z0 + B;
  const m = 72;
  const gx0 = Math.floor((x0 - m) / step) * step;
  const gz0 = Math.floor((z0 - m) / step) * step;
  const gx1 = Math.ceil((x1 + m) / step) * step;
  const gz1 = Math.ceil((z1 + m) / step) * step;
  const empty: RiverBlockData = { bi, bj, count: 0, positions: new Float32Array(0), river: new Float32Array(0), flow: new Float32Array(0), glow: new Float32Array(0), index: new Uint32Array(0), line: new Float32Array(0) };
  // cheap reject: a 6 × 6 probe (≤ 440 m apart) finds any river within its valley reach (≥ 490 m) → else no river
  if (!mayHaveRiver(gx0, gz0, gx1, gz1, seed)) return empty;
  const raw = riversInRect(gx0, gz0, gx1, gz1, seed, [], step).filter((s) => s.level === s.level && s.weight > 0.3);
  if (raw.length < 3) return empty;
  const lines = chain(raw, step * 2.4);
  if (!lines.length) return empty;
  const n = noiseFor(seed);
  const pos: number[] = [];
  const riv: number[] = [];
  const flw: number[] = [];
  const glw: number[] = [];
  const idx: number[] = [];
  const cl: number[] = [];
  const inside = (x: number, z: number) => x >= x0 && x < x1 && z >= z0 && z < z1;
  const rapids = R.rapidsSlope;
  // liquid light: the biome mix per centreline point (one uniform-rect claim makes it O(1) inside one biome; the
  // claim is rigorous, so both blocks of a border agree on the shared cut points)
  // B09: a lava biome's rivers carry a NEGATIVE red channel (−lava share): the river shader draws molten rock
  const glows = waterGlowAny() || waterLavaAny();
  if (glows) beginGenRect(gx0, gz0, gx1, gz1, seed);
  const glowAt = (x: number, z: number, p: Pt): void => {
    if (!glows) return;
    mixInto(x, z, seed, GI);
    const lava = waterLavaOf(GI.ba, GI.bb, GI.bc, GI.bt, GI.bu);
    if (lava > 0.01) {
      p.gr = -lava;
      p.gg = 0;
      p.gb = 0;
      return;
    }
    waterGlowMix(GI, GC);
    p.gr = GC[0];
    p.gg = GC[1];
    p.gb = GC[2];
  };
  try {
    for (const line of lines) {
      // points with sea distance + smoothed level / width
      const P: Pt[] = line.map((s) => {
        const p: Pt = { x: s.x, z: s.z, y: s.level, w: s.halfWidth, fx: s.flowX, fz: s.flowZ, v: speedOf(s.halfWidth), c: seaSigned(s.x, s.z, seed, SEA).c, gr: 0, gg: 0, gb: 0 };
        glowAt(s.x, s.z, p);
        return p;
      });
      for (let it = 0; it < 2; it++) {
        for (let k = 1; k < P.length - 1; k++) {
          P[k].y = (P[k - 1].y + 2 * P[k].y + P[k + 1].y) / 4;
          P[k].w = (P[k - 1].w + 2 * P[k].w + P[k + 1].w) / 4;
        }
      }
      // at a sea mouth the level eases down to the sea; the strip ends at the shoreline (the ocean takes over)
      for (const p of P) p.y = 0.08 + (p.y - 0.08) * sstep(-5, 120, p.c);
      // cut at the block border (identical interpolation from both sides)
      const parts: Pt[][] = [];
      let cur: Pt[] = [];
      for (let k = 0; k < P.length; k++) {
        const p = P[k];
        const inP = inside(p.x, p.z) && p.c > -5;
        if (k > 0) {
          const q = P[k - 1];
          const inQ = inside(q.x, q.z) && q.c > -5;
          if (inP !== inQ) {
            // boundary crossing: the parameter where the segment leaves / enters the rect (or the sea cut)
            const t = cutParam(q, p, x0, z0, x1, z1);
            const cp = lerpPt(q, p, t);
            cur.push(cp);
            if (!inP) {
              if (cur.length >= 2) parts.push(cur);
              cur = [];
            }
          }
        }
        if (inP) cur.push(p);
      }
      if (cur.length >= 2) parts.push(cur);
      for (const part of parts) emitStrip(part, x0, z0, n, rapids, pos, riv, flw, glw, idx, cl);
    }
  } finally {
    if (glows) endGenRect();
  }
  if (!pos.length) return empty;
  return {
    bi,
    bj,
    count: pos.length / 3,
    positions: new Float32Array(pos),
    river: new Float32Array(riv),
    flow: new Float32Array(flw),
    glow: new Float32Array(glw),
    index: new Uint32Array(idx),
    line: new Float32Array(cl),
  };
}

/** Where along q→p the in/out state flips: the block border (or the sea cut, c = −5, linear in c). */
function cutParam(q: Pt, p: Pt, x0: number, z0: number, x1: number, z1: number): number {
  let t = 1;
  const dx = p.x - q.x;
  const dz = p.z - q.z;
  const test = (num: number, den: number) => {
    if (Math.abs(den) < 1e-9) return;
    const u = num / den;
    if (u >= 0 && u <= 1 && u < t) {
      const x = q.x + dx * u;
      const z = q.z + dz * u;
      if (x >= x0 - 1e-6 && x <= x1 + 1e-6 && z >= z0 - 1e-6 && z <= z1 + 1e-6) t = u;
    }
  };
  test(x0 - q.x, dx);
  test(x1 - q.x, dx);
  test(z0 - q.z, dz);
  test(z1 - q.z, dz);
  const cq = q.c + 5;
  const cp = p.c + 5;
  if ((cq > 0) !== (cp > 0) && Math.abs(cq - cp) > 1e-6) {
    const u = cq / (cq - cp);
    if (u >= 0 && u <= 1 && u < t) t = u;
  }
  return t === 1 ? 0.5 : t;
}

function lerpPt(a: Pt, b: Pt, t: number): Pt {
  const fx = a.fx + (b.fx - a.fx) * t;
  const fz = a.fz + (b.fz - a.fz) * t;
  const fl = len2(fx, fz) || 1;
  return {
    x: a.x + (b.x - a.x) * t, z: a.z + (b.z - a.z) * t, y: a.y + (b.y - a.y) * t, w: a.w + (b.w - a.w) * t, fx: fx / fl, fz: fz / fl, v: a.v + (b.v - a.v) * t, c: a.c + (b.c - a.c) * t,
    gr: a.gr + (b.gr - a.gr) * t, gg: a.gg + (b.gg - a.gg) * t, gb: a.gb + (b.gb - a.gb) * t,
  };
}

function emitStrip(P: Pt[], x0: number, z0: number, n: ReturnType<typeof noiseFor>, rapids: number, pos: number[], riv: number[], flw: number[], glw: number[], idx: number[], cl: number[]): void {
  const base = pos.length / 3;
  const N = P.length;
  // geometry follows the chain order (consistent winding); the flow attribute takes the majority downstream sign
  let vote = 0;
  for (let k = 0; k < N; k++) {
    const a = P[Math.max(0, k - 1)];
    const b = P[Math.min(N - 1, k + 1)];
    vote += (b.x - a.x) * P[k].fx + (b.z - a.z) * P[k].fz;
  }
  const sgn = vote >= 0 ? 1 : -1;
  for (let k = 0; k < N; k++) {
    const p = P[k];
    const a = P[Math.max(0, k - 1)];
    const b = P[Math.min(N - 1, k + 1)];
    let tx = b.x - a.x;
    let tz = b.z - a.z;
    const tl = len2(tx, tz) || 1;
    tx /= tl;
    tz /= tl;
    const nx = -tz;
    const nz = tx;
    // rapids: level slope over the neighbours, seeded gorge rapids on narrow rivers, choppy mouths
    const slope = Math.abs(b.y - a.y) / tl;
    let foam = sstep(rapids * 0.6, rapids, slope);
    foam = Math.max(foam, gorgeFoam(n, p.x, p.z, p.w));
    foam = Math.max(foam, 0.35 * (1 - sstep(0, 120, p.c)));
    const w = Math.max(6, p.w);
    const lx = p.x - x0;
    const lz = p.z - z0;
    for (let s = -1; s <= 1; s++) {
      pos.push(lx + nx * w * s, p.y, lz + nz * w * s);
      riv.push(s, foam, p.v, w);
      flw.push(tx * sgn, tz * sgn);
      glw.push(p.gr, p.gg, p.gb);
    }
    cl.push(lx, lz, p.y, tx * sgn, tz * sgn, w);
  }
  for (let k = 0; k < N - 1; k++) {
    const r0 = base + k * 3;
    const r1 = r0 + 3;
    // two quads across (left half, right half); winding: +Y up with x = −n side first
    for (let s = 0; s < 2; s++) {
      const a = r0 + s;
      const b = r0 + s + 1;
      const c = r1 + s;
      const d = r1 + s + 1;
      idx.push(a, b, c, b, d, c); // (b − a) × (c − a) = n × t = +Y: faces up
    }
  }
}
