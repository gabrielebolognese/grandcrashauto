import { CITY } from './config';
import { F_AWNING, F_GLASS, F_HOUSE, F_APARTMENT, F_NEON, MAX_SEC, MAX_SLAB, forEachLayer, type LotRec } from './lots';
import {
  F_NX, F_NZ, F_PX, F_PZ, F_TOP, K_ATTACH, K_CORE, K_PERIM, M_BRICK, M_CONCRETE, M_GLASS, M_NEON, M_SOFT, MAXC, MAXL,
  SL_STAND, ST_ALIVE, type LiveBuilding,
} from './LiveBuilding';
import { len3 } from '../../core/math';

/**
 * D02 chunk layout of a lot, PURE (no activation, no instances, no colliders): the exact pieces LiveBuilding.build cuts
 * (same loops, same order = the same chunk indices), or a copy of a live building's current state. D07 (controlled
 * demolition) draws its overlay from it, places charges by chunk index and runs the support rules on a copy of it.
 * Keep `fromLot` in step with LiveBuilding.build / addChunk.
 */
export class ChunkLayout {
  n = 0;
  nSlabs = 1;
  readonly sec = new Uint8Array(MAXC);
  readonly slab = new Uint8Array(MAXC);
  readonly kind = new Uint8Array(MAXC);
  readonly state = new Uint8Array(MAXC);
  readonly mat = new Uint8Array(MAXC);
  readonly hp = new Float32Array(MAXC);
  readonly gx = new Uint8Array(MAXC);
  readonly gz = new Uint8Array(MAXC);
  readonly face = new Uint8Array(MAXC);
  /** Section-frame box: bottom-centre (px, py above the section base, pz) and size. */
  readonly px = new Float32Array(MAXC);
  readonly py = new Float32Array(MAXC);
  readonly pz = new Float32Array(MAXC);
  readonly sx = new Float32Array(MAXC);
  readonly sy = new Float32Array(MAXC);
  readonly sz = new Float32Array(MAXC);
  /** The chunk directly above (same section, next slab, same bay / core / trim), -1 = none (D02's sag path). */
  readonly up = new Int16Array(MAXC);
  readonly perimT = new Uint16Array(MAX_SLAB);
  readonly perimA = new Uint16Array(MAX_SLAB);
  readonly coreT = new Uint16Array(MAX_SLAB);
  readonly coreA = new Uint16Array(MAX_SLAB);
  readonly slabState = new Uint8Array(MAX_SLAB);
  /** Live building it was copied from (null = intact lot, built from its data). */
  live: LiveBuilding | null = null;

  /** The pieces LiveBuilding.build would cut out of this lot right now (all intact). */
  fromLot(lot: LotRec): this {
    this.live = null;
    this.n = 0;
    this.nSlabs = lot.nSlabs;
    this.perimT.fill(0);
    this.coreT.fill(0);
    this.slabState.fill(SL_STAND);
    const cap = Math.min(MAXC, Math.max(1, lot.nChunks || MAXC));
    const H = CITY.hp;
    let nL = 0;
    for (let si = 0; si < lot.secs.length && si < MAX_SEC; si++) {
      const s = lot.secs[si];
      const y0 = s.y - lot.y;
      forEachLayer(lot, s, (j, a, e) => {
        if (nL >= MAXL) return;
        nL++;
        const ly = a - y0, lh = e - a;
        if (!s.structural) {
          const i = this.add(lot, cap, si, j, K_ATTACH, 0, 0, 0, ly, 0, s.w, lh, s.d);
          if (i >= 0) {
            this.mat[i] = s.style === F_NEON ? M_NEON : s.style === F_AWNING ? M_SOFT : M_CONCRETE;
            this.hp[i] = H.attach;
          }
          return;
        }
        const nx = s.nx, nz = s.nz;
        const cw = s.w / nx, cd = s.d / nz;
        const store = s.groundH > 0 && s.baseOff < 0.01 && ly < s.groundH - 0.2;
        const pm = s.style === F_GLASS ? M_GLASS : store ? M_GLASS : s.style === F_HOUSE || s.style === F_APARTMENT ? M_BRICK : M_CONCRETE;
        const php = s.style === F_GLASS ? H.glass : store ? H.storefront : pm === M_BRICK ? H.brick : H.concrete;
        for (let gz = 0; gz < nz; gz++) {
          for (let gx = 0; gx < nx; gx++) {
            const per = gx === 0 || gx === nx - 1 || gz === 0 || gz === nz - 1;
            if (!per) continue;
            const i = this.add(lot, cap, si, j, K_PERIM, gx, gz, -s.w / 2 + (gx + 0.5) * cw, ly, -s.d / 2 + (gz + 0.5) * cd, cw, lh, cd);
            if (i < 0) continue;
            this.mat[i] = pm;
            this.hp[i] = php;
            this.perimT[j]++;
          }
        }
        if (nx > 2 && nz > 2) {
          const i = this.add(lot, cap, si, j, K_CORE, 0, 0, 0, ly, 0, s.w - 2 * cw, lh, s.d - 2 * cd);
          if (i >= 0) {
            this.mat[i] = M_CONCRETE;
            this.hp[i] = H.core;
            this.coreT[j]++;
          }
        }
      });
    }
    this.perimA.set(this.perimT);
    this.coreA.set(this.coreT);
    this.link();
    return this;
  }

  /** A copy of a live building's current chunk state (broken chunks, peeled skins, hp, falling slabs). */
  fromLive(b: LiveBuilding): this {
    const n = Math.min(MAXC, b.n);
    this.live = b;
    this.n = n;
    this.nSlabs = b.lot.nSlabs;
    this.sec.set(b.sec.subarray(0, n));
    this.slab.set(b.slab.subarray(0, n));
    this.kind.set(b.kind.subarray(0, n));
    this.state.set(b.state.subarray(0, n));
    this.mat.set(b.mat.subarray(0, n));
    this.hp.set(b.hp.subarray(0, n));
    this.gx.set(b.gx.subarray(0, n));
    this.gz.set(b.gz.subarray(0, n));
    this.face.set(b.face.subarray(0, n));
    this.px.set(b.px.subarray(0, n));
    this.py.set(b.py.subarray(0, n));
    this.pz.set(b.pz.subarray(0, n));
    this.sx.set(b.sx.subarray(0, n));
    this.sy.set(b.sy.subarray(0, n));
    this.sz.set(b.sz.subarray(0, n));
    this.perimT.set(b.perimT);
    this.perimA.set(b.perimA);
    this.coreT.set(b.coreT);
    this.coreA.set(b.coreA);
    this.slabState.set(b.slabState);
    this.link();
    return this;
  }

  /** Copy every array of `o` into this (the planner's scratch state). */
  copy(o: ChunkLayout): this {
    const n = o.n;
    this.live = o.live;
    this.n = n;
    this.nSlabs = o.nSlabs;
    this.sec.set(o.sec.subarray(0, n));
    this.slab.set(o.slab.subarray(0, n));
    this.kind.set(o.kind.subarray(0, n));
    this.state.set(o.state.subarray(0, n));
    this.mat.set(o.mat.subarray(0, n));
    this.hp.set(o.hp.subarray(0, n));
    this.gx.set(o.gx.subarray(0, n));
    this.gz.set(o.gz.subarray(0, n));
    this.face.set(o.face.subarray(0, n));
    this.px.set(o.px.subarray(0, n));
    this.py.set(o.py.subarray(0, n));
    this.pz.set(o.pz.subarray(0, n));
    this.sx.set(o.sx.subarray(0, n));
    this.sy.set(o.sy.subarray(0, n));
    this.sz.set(o.sz.subarray(0, n));
    this.up.set(o.up.subarray(0, n));
    this.perimT.set(o.perimT);
    this.perimA.set(o.perimA);
    this.coreT.set(o.coreT);
    this.coreA.set(o.coreA);
    this.slabState.set(o.slabState);
    return this;
  }

  private add(lot: LotRec, cap: number, si: number, slab: number, kind: number, gx: number, gz: number, px: number, py: number, pz: number, sx: number, sy: number, sz: number): number {
    if (this.n >= cap) return -1;
    const i = this.n++;
    const s = lot.secs[si];
    this.sec[i] = si;
    this.slab[i] = slab;
    this.kind[i] = kind;
    this.state[i] = ST_ALIVE;
    this.gx[i] = gx;
    this.gz[i] = gz;
    this.px[i] = px;
    this.py[i] = py;
    this.pz[i] = pz;
    this.sx[i] = Math.max(0.05, sx);
    this.sy[i] = Math.max(0.05, sy);
    this.sz[i] = Math.max(0.05, sz);
    const e = 0.02;
    let f = 0;
    if (px + sx / 2 >= s.w / 2 - e) f |= F_PX;
    if (px - sx / 2 <= -s.w / 2 + e) f |= F_NX;
    if (pz + sz / 2 >= s.d / 2 - e) f |= F_PZ;
    if (pz - sz / 2 <= -s.d / 2 + e) f |= F_NZ;
    if (py + sy >= s.h - e) f |= F_TOP;
    if (kind === K_CORE) f &= F_TOP;
    this.face[i] = f;
    return i;
  }

  /** up[] = the chunk directly above (LiveBuilding.above): same section, next slab, same kind and bay. */
  private link(): void {
    const K = KEY;
    const n = this.n;
    const idx = (i: number, j: number) => ((this.sec[i] * MAX_SLAB + j) * 3 + this.kind[i]) * 64 + (this.gz[i] & 7) * 8 + (this.gx[i] & 7);
    for (let i = 0; i < n; i++) K[idx(i, this.slab[i])] = -1;
    for (let i = 0; i < n; i++) {
      const j = this.slab[i] + 1;
      if (j < MAX_SLAB) K[idx(i, j)] = -1;
    }
    for (let i = 0; i < n; i++) K[idx(i, this.slab[i])] = i;
    for (let i = 0; i < n; i++) {
      const j = this.slab[i] + 1;
      this.up[i] = j < MAX_SLAB ? K[idx(i, j)] : -1;
    }
  }

  alive(i: number): boolean {
    return this.state[i] === ST_ALIVE && this.slabState[this.slab[i]] === SL_STAND;
  }
}

/** (section, slab, kind, bay) → chunk index scratch, shared by every layout (link() only touches its own keys). */
const KEY = new Int16Array(MAX_SEC * MAX_SLAB * 3 * 64);

/** Section frame (lot section si) → ABSOLUTE x / z: x = ax + c px + s pz, z = az − s px + c pz. */
export function secToAbs(lot: LotRec, si: number, px: number, pz: number, out: { x: number; z: number }): void {
  const s = lot.secs[si];
  out.x = s.ax + s.cos * px + s.sin * pz;
  out.z = s.az - s.sin * px + s.cos * pz;
}

/**
 * D02 helper (pure): the chunk a point on / in the building belongs to: the nearest intact structural chunk (perimeter
 * bay or core) of the layout; `core` = snap to the core of that height (its own slab's core when the section has one).
 * Point ABSOLUTE x / z, y world. -1 = nothing within `maxD` m.
 */
export function chunkAt(lay: ChunkLayout, lot: LotRec, ax: number, y: number, az: number, core = false, maxD = 8): number {
  let best = -1, bestD = maxD;
  let bestCore = -1, bestCoreD = Infinity;
  for (let i = 0; i < lay.n; i++) {
    if (!lay.alive(i) || lay.kind[i] === K_ATTACH) continue;
    const s = lot.secs[lay.sec[i]];
    const dx = ax - s.ax, dz = az - s.az;
    const lx = s.cos * dx - s.sin * dz, lz = s.sin * dx + s.cos * dz, ly = y - s.y;
    const hx = lay.sx[i] / 2, hz = lay.sz[i] / 2;
    const cx = lay.px[i], cz = lay.pz[i], y0 = lay.py[i], y1 = y0 + lay.sy[i];
    const kx = lx < cx - hx ? cx - hx : lx > cx + hx ? cx + hx : lx;
    const ky = ly < y0 ? y0 : ly > y1 ? y1 : ly;
    const kz = lz < cz - hz ? cz - hz : lz > cz + hz ? cz + hz : lz;
    const d = len3(lx - kx, ly - ky, lz - kz);
    if (lay.kind[i] === K_CORE) {
      // the core of this height: vertical distance first, then horizontal
      const dv = ly < y0 ? y0 - ly : ly > y1 ? ly - y1 : 0;
      const score = dv * 100 + d;
      if (score < bestCoreD) {
        bestCoreD = score;
        bestCore = i;
      }
    }
    if (d < bestD) {
      bestD = d;
      best = i;
    }
  }
  if (core && bestCore >= 0) return bestCore;
  return best;
}
