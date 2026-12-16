/**
 * D06 · window layout of one facade box, a TypeScript MIRROR of the facade shader in `src/world/render/materials.ts`
 * (`createFacadeMaterial`, the `#include <color_fragment>` block: "styles: 0 deco, 1 glass, 2 house…"). KEEP IN STEP:
 *  - grid styles 0 / 2 / 3 / 7 / 9 / 10: colW 3.0 (house 3.4, hotel 3.2), nC = max(1, floor((fw − 1) / colW)) centred,
 *    rowBase = groundH > 0 ? groundH : (house 0.9 : 0.7), rows every floorH (= max(2.4, floorH)) up to topV − 0.9,
 *    window u ∈ [0.2, 0.8] (house 0.26–0.74), v ∈ [0.26, 0.84] of the cell, inner glass inset by the 0.085 frame;
 *    hotel: no windows in |u| < 1.1; house door (+Z face, ground part): |u| < 1.3, v < 2.6; garage door |u| < 4.2, v < 5.6.
 *  - storefront (groundH > 0, baseOff < 0.01): sc = max(1, floor(fw / 4.2)) shops per face, fract(su) ∈ [0.07, 0.93],
 *    v ∈ [0.35, groundH − 1.15].
 *  - glass towers (style 1): curtain panes 1.55 m × floorH, rows from v = 0 (v / floorH), spandrel lower 22 %.
 * Face frame (vertex shader): +Z face u = lx · +X face u = −lz · −Z face u = −lx · −X face u = lz; v = ly + baseOff,
 * box from y (bottom) to y + h, centred on (cx, cz), yaw about +Y. Pure: no three, no ctx.
 */

/** The section fields used here (= SectionLike / BoxPart). */
export interface SecGeom {
  w: number; h: number; d: number; style: number; floorH: number; baseOff: number; groundH: number;
}

export const K_WINDOW = 0, K_SHOP = 1, K_PANE = 2;
const PANE_W = 1.55;
const FRAME = 0.085;

/** Face order: 0 = +Z (ft 3), 1 = +X (ft 4), 2 = −Z (ft 6), 3 = −X (ft 5). */
export const FACE_FT = [3, 4, 6, 5] as const;
/** Yaw of the face's outward normal in the section frame (forward = (sin, 0, cos)). */
export const FACE_YAW = [0, Math.PI / 2, Math.PI, -Math.PI / 2] as const;

/** Layout of one face (reused: `FaceLayout.set` fills it). */
export class FaceLayout {
  kind = -1; // -1 none · 0 grid · 1 glass
  face = 0;
  fw = 0;
  floorH = 3;
  topV = 0;
  baseOff = 0;
  style = 0;
  // grid
  colW = 3;
  nC = 0;
  gw = 0;
  rowBase = 0.7;
  rLo = 0;
  rHi = -1;
  wx0 = 0.2;
  vCut = 0;
  // storefront
  sc = 0;
  shopV0 = 0;
  shopV1 = 0;
  // glass
  pLo = 0;
  pHi = -1;
  gLo = 0;
  gHi = -1;
  /** Windows on this face (index space). */
  count = 0;

  set(s: SecGeom, face: number): this {
    this.face = face;
    this.kind = -1;
    this.count = 0;
    const st = Math.round(s.style);
    this.style = st;
    this.fw = face === 0 || face === 2 ? s.w : s.d;
    this.floorH = Math.max(2.4, s.floorH);
    this.baseOff = s.baseOff;
    this.topV = s.baseOff + s.h;
    if (s.h < 1.8 || this.fw < 1.2) return this;
    if (st === 0 || st === 3 || st === 9 || st === 10 || st === 2 || st === 7) {
      this.kind = 0;
      const colW = st === 2 ? 3.4 : st === 3 ? 3.2 : 3.0;
      this.colW = colW;
      this.nC = Math.max(1, Math.floor((this.fw - 1) / colW));
      this.gw = this.nC * colW;
      this.rowBase = s.groundH > 0 ? s.groundH : st === 2 ? 0.9 : 0.7;
      this.wx0 = st === 2 ? 0.26 : 0.2;
      this.vCut = this.topV - 0.9;
      const fh = this.floorH;
      // a row exists when part of its window lies inside [max(baseOff, rowBase), vCut]
      this.rLo = Math.max(0, Math.ceil((s.baseOff - this.rowBase) / fh - 0.84));
      this.rHi = Math.floor((this.vCut - this.rowBase) / fh - 0.26);
      const rows = Math.max(0, this.rHi - this.rLo + 1);
      this.sc = 0;
      if (s.groundH > 0 && s.baseOff < 0.01 && s.groundH - 1.15 > 0.6) {
        this.sc = Math.max(1, Math.floor(this.fw / 4.2));
        this.shopV0 = 0.35;
        this.shopV1 = Math.min(s.groundH - 1.15, this.topV);
      }
      this.count = this.sc + rows * this.nC;
    } else if (st === 1) {
      this.kind = 1;
      const hw = this.fw * 0.5;
      this.pLo = Math.floor(-hw / PANE_W);
      this.pHi = Math.ceil(hw / PANE_W) - 1;
      this.gLo = Math.floor(s.baseOff / this.floorH);
      this.gHi = Math.ceil(this.topV / this.floorH) - 1;
      this.count = Math.max(0, this.pHi - this.pLo + 1) * Math.max(0, this.gHi - this.gLo + 1);
    }
    return this;
  }

  /**
   * Hole rect of window `idx` in face coords (u across, v up from the building's ground) → out[0..3] = u0 u1 v0 v1,
   * out[4] = kind. false = no glass there (door, hotel band, clipped away).
   */
  rect(idx: number, out: Float64Array): boolean {
    if (this.kind === 0) {
      if (idx < this.sc) {
        const fw = this.fw;
        out[0] = ((idx + 0.09) / this.sc - 0.5) * fw;
        out[1] = ((idx + 0.91) / this.sc - 0.5) * fw;
        out[2] = this.shopV0 + 0.04;
        out[3] = this.shopV1 - 0.04;
        out[4] = K_SHOP;
        return out[3] - out[2] > 0.3 && out[1] > out[0];
      }
      const g = idx - this.sc;
      const c = g % this.nC, r = this.rLo + Math.floor(g / this.nC);
      return this.gridRect(c, r, out);
    }
    if (this.kind === 1) {
      const nP = this.pHi - this.pLo + 1;
      const k = this.pLo + (idx % nP), r = this.gLo + Math.floor(idx / nP);
      return this.paneRect(k, r, out);
    }
    return false;
  }

  private gridRect(c: number, r: number, out: Float64Array): boolean {
    const colW = this.colW, fh = this.floorH;
    const wx0 = this.wx0, wx1 = 1 - wx0;
    const fr = FRAME * (wx1 - wx0);
    let u0 = (c + wx0) * colW + fr * colW - this.gw * 0.5;
    let u1 = (c + wx1) * colW - fr * colW - this.gw * 0.5;
    const fv = FRAME * (0.84 - 0.26);
    let v0 = this.rowBase + (r + 0.26 + fv) * fh;
    let v1 = this.rowBase + (r + 0.84 - fv) * fh;
    if (v1 > this.vCut) v1 = this.vCut;
    if (v0 < this.baseOff) v0 = this.baseOff;
    if (v1 - v0 < 0.3) return false;
    const st = this.style;
    if (st === 3 && u1 > -1.1 && u0 < 1.1) {
      // hotel centre band: keep the side of the window outside it
      if (u0 > -1.1 && u1 < 1.1) return false;
      if (u0 < -1.1) u1 = Math.min(u1, -1.1);
      else u0 = Math.max(u0, 1.1);
      if (u1 - u0 < 0.3) return false;
    }
    if (this.face === 0 && this.baseOff < 0.01) {
      if (st === 2 && u1 > -1.3 && u0 < 1.3 && v0 < 2.6) return false;
      if (st === 7 && u1 > -4.2 && u0 < 4.2 && v0 < 5.6) return false;
    }
    out[0] = u0;
    out[1] = u1;
    out[2] = v0;
    out[3] = v1;
    out[4] = K_WINDOW;
    return true;
  }

  private paneRect(k: number, r: number, out: Float64Array): boolean {
    const fh = this.floorH, hw = this.fw * 0.5;
    let u0 = (k + 0.05) * PANE_W, u1 = (k + 0.95) * PANE_W;
    let v0 = (r + 0.22) * fh, v1 = (r + 0.93) * fh;
    if (u0 < -hw) u0 = -hw;
    if (u1 > hw) u1 = hw;
    if (v0 < this.baseOff) v0 = this.baseOff;
    if (v1 > this.topV) v1 = this.topV;
    if (u1 - u0 < 0.3 || v1 - v0 < 0.4) return false;
    out[0] = u0;
    out[1] = u1;
    out[2] = v0;
    out[3] = v1;
    out[4] = K_PANE;
    return true;
  }

  /**
   * Every window index whose cell may intersect the disc of radius rp around (uc, vc) on this face (cheap ranges;
   * the caller checks the exact distance). Calls fn(idx) — no allocation.
   */
  forCells(uc: number, vc: number, rp: number, fn: (idx: number) => void): void {
    if (this.kind === 0) {
      if (this.sc > 0 && vc - rp < this.shopV1 && vc + rp > this.shopV0) {
        const sc = this.sc, fw = this.fw;
        const k0 = Math.max(0, Math.floor(((uc - rp) / fw + 0.5) * sc));
        const k1 = Math.min(sc - 1, Math.floor(((uc + rp) / fw + 0.5) * sc));
        for (let k = k0; k <= k1; k++) fn(k);
      }
      if (this.rHi < this.rLo) return;
      const half = this.gw * 0.5;
      const c0 = Math.max(0, Math.floor((uc - rp + half) / this.colW));
      const c1 = Math.min(this.nC - 1, Math.floor((uc + rp + half) / this.colW));
      const r0 = Math.max(this.rLo, Math.floor((vc - rp - this.rowBase) / this.floorH));
      const r1 = Math.min(this.rHi, Math.floor((vc + rp - this.rowBase) / this.floorH));
      for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) fn(this.sc + (r - this.rLo) * this.nC + c);
    } else if (this.kind === 1) {
      const nP = this.pHi - this.pLo + 1;
      const k0 = Math.max(this.pLo, Math.floor((uc - rp) / PANE_W));
      const k1 = Math.min(this.pHi, Math.floor((uc + rp) / PANE_W));
      const r0 = Math.max(this.gLo, Math.floor((vc - rp) / this.floorH));
      const r1 = Math.min(this.gHi, Math.floor((vc + rp) / this.floorH));
      for (let r = r0; r <= r1; r++) for (let k = k0; k <= k1; k++) fn((r - this.gLo) * nP + (k - this.pLo));
    }
  }

  /** Rough count of the cells in the disc (no exact check): wave estimates. */
  estimate(uc: number, vc: number, rp: number): number {
    if (this.kind === 0) {
      const cols = Math.min(this.nC, Math.ceil((2 * rp) / this.colW) + 1);
      const rows = Math.min(Math.max(0, this.rHi - this.rLo + 1), Math.ceil((2 * rp) / this.floorH) + 1);
      return cols * rows + (this.sc > 0 && vc - rp < this.shopV1 ? Math.min(this.sc, Math.ceil((2 * rp) / 4.2) + 1) : 0);
    }
    if (this.kind === 1) {
      const cols = Math.min(this.pHi - this.pLo + 1, Math.ceil((2 * rp) / PANE_W) + 1);
      const rows = Math.min(this.gHi - this.gLo + 1, Math.ceil((2 * rp) / this.floorH) + 1);
      return Math.max(0, cols) * Math.max(0, rows);
    }
    return 0;
  }
}

/**
 * Section-local point → face coords: (lx, ly, lz) in the box frame (origin = bottom centre) → out = [u, v, pd]
 * (pd = signed distance in front of the face plane).
 */
export function toFace(face: number, s: SecGeom, lx: number, ly: number, lz: number, out: Float64Array): void {
  const v = ly + s.baseOff;
  if (face === 0) { out[0] = lx; out[2] = lz - s.d * 0.5; }
  else if (face === 1) { out[0] = -lz; out[2] = lx - s.w * 0.5; }
  else if (face === 2) { out[0] = -lx; out[2] = -lz - s.d * 0.5; }
  else { out[0] = lz; out[2] = -lx - s.w * 0.5; }
  out[1] = v;
}

/** Face coords (u, v, outward lift) → section-local point (box frame, origin = bottom centre). */
export function fromFace(face: number, s: SecGeom, u: number, v: number, lift: number, out: Float64Array): void {
  const ly = v - s.baseOff;
  if (face === 0) { out[0] = u; out[2] = s.d * 0.5 + lift; }
  else if (face === 1) { out[0] = s.w * 0.5 + lift; out[2] = -u; }
  else if (face === 2) { out[0] = -u; out[2] = -s.d * 0.5 - lift; }
  else { out[0] = -s.w * 0.5 - lift; out[2] = u; }
  out[1] = ly;
}

/** Rect distance in the face plane from (uc, vc) to the face rectangle [−fw/2, fw/2] × [v0, v1]. */
export function faceRectDist(L: FaceLayout, uc: number, vc: number): number {
  const hw = L.fw * 0.5;
  const du = uc < -hw ? -hw - uc : uc > hw ? uc - hw : 0;
  const dv = vc < L.baseOff ? L.baseOff - vc : vc > L.topV ? vc - L.topV : 0;
  return Math.sqrt(du * du + dv * dv);
}
