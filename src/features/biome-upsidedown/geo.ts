import * as THREE from 'three';
import { CEIL, hangDepth, plateRadius, topY, type CeilPlate } from '../../terrain/gen/ceiling';
import { hash2, sstep, type Noise2 } from '../../terrain/gen/noise';
import { UPSIDE } from '../../terrain/biomes/defs/b24-upsidedown';

/**
 * B24 · geometry of the upside-down lands. Every geometry carries position, color (linear), aKind (see material.ts).
 *  - `spikeGeometry`: a hanging peak (stalactite) in unit space: root disc at y = 0 (radius 1), tip at y = −1, ridged
 *    and grooved, rock with hanging-forest patches near the root; a piece [t0, t1] of it (t = 0 root … 1 tip) with
 *    torn caps for the drop.
 *  - `towerGeometry`: an inverted tower: body y ∈ [−1, 0] (facade windows), roof parapet + mast BELOW (roof lamps).
 *  - `boxGeometry`: a unit cube centred on 0 (decks, pylons, rubble).
 *  - `hangTreeGeometry`: a tree growing DOWN (trunk from y = 0, crown cones pointing at the ground, tip at −1).
 *  - `puffGeometry`: a flattened cloud puff (the plates' cloud fringe).
 *  - `PlateBuilder`: a plate as a closed radial shell (top meadow dome, rim lip, underside = the inverted mountain land
 *    of `hangDepth`), built in slices (`step()` returns true when done), with hanging-forest instances sampled on the
 *    underside (near LOD only).
 */

const _c = new THREE.Color();
function lin(hex: number, out: THREE.Color = _c): THREE.Color {
  return out.setHex(hex); // three's ColorManagement converts sRGB hex → linear
}

function finish(pos: number[], col: number[], kind: number[], idx: number[]): THREE.BufferGeometry {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  g.setAttribute('aKind', new THREE.Float32BufferAttribute(kind, 1));
  g.setIndex(idx);
  g.computeBoundingSphere();
  return g;
}

// ─────────────────────────────── hanging peak ───────────────────────────────

/** Radius multiplier of the spike surface at (θ, t). */
export function spikeRadius(th: number, t: number): number {
  const prof = Math.pow(Math.max(0, 1 - t), 1.22) * (1 + 0.25 * Math.exp(-t * 14));
  const ridge = 1 + 0.15 * Math.cos(5 * th + t * 3.1) + 0.07 * Math.cos(9 * th - t * 5.3) + 0.04 * Math.sin(13 * th + t * 11);
  return prof * ridge;
}

/**
 * The spike between t0 and t1 (unit space: y = −t), sectors × rings, caps where it is cut (torn rock faces). tint
 * 0 = rock (hanging peak), 1 = cream (a cathedral spire: pale stone with gold bands).
 */
export function spikeGeometry(sectors: number, rings: number, t0 = 0, t1 = 1, tint = 0): THREE.BufferGeometry {
  const pos: number[] = [];
  const col: number[] = [];
  const kind: number[] = [];
  const idx: number[] = [];
  const rock = lin(tint ? UPSIDE.cream : UPSIDE.rock, new THREE.Color());
  const dark = lin(tint ? 0xd8c090 : UPSIDE.rockDark, new THREE.Color());
  const moss = lin(tint ? 0xe8c070 : UPSIDE.forest, new THREE.Color());
  const scar = lin(0xa89a88, new THREE.Color());
  const c = new THREE.Color();
  const tipT = 0.997;
  const top = Math.min(t1, tipT);
  for (let r = 0; r <= rings; r++) {
    const t = t0 + (top - t0) * (r / rings);
    for (let s = 0; s < sectors; s++) {
      const th = (s / sectors) * Math.PI * 2;
      const k = spikeRadius(th, t);
      pos.push(Math.cos(th) * k, -t, Math.sin(th) * k);
      const groove = 0.5 + 0.5 * Math.cos(5 * th + t * 3.1);
      c.copy(rock).lerp(dark, (1 - groove) * 0.75 + t * 0.25);
      if (!tint) {
        const patch = Math.sin(th * 3 + t * 21) * 0.5 + Math.sin(th * 7 - t * 9) * 0.5;
        if (t < 0.24 && patch > 0.1 - t) c.lerp(moss, 0.8);
        else if (t < 0.5 && patch > 0.75) c.lerp(moss, 0.5);
      } else if (Math.abs(((t * 9) % 1) - 0.5) < 0.06) c.lerp(moss, 0.8);
      const j = 0.92 + 0.12 * Math.abs(Math.sin(s * 12.9898 + r * 78.233) * 43758.5453 % 1);
      col.push(c.r * j, c.g * j, c.b * j);
      kind.push(0);
    }
  }
  for (let r = 0; r < rings; r++) {
    for (let s = 0; s < sectors; s++) {
      const a = r * sectors + s;
      const b = r * sectors + ((s + 1) % sectors);
      const cc = a + sectors;
      const d = b + sectors;
      idx.push(a, b, cc, b, d, cc);
    }
  }
  // caps: the root disc (or a torn face) at t0, the tip point (or a torn face) at t1
  const capAt = (t: number, ring: number, down: boolean, torn: boolean) => {
    const ci = pos.length / 3;
    const k = torn ? spikeRadius(0, t) * 0.15 : 0;
    pos.push(Math.sin(t * 40) * k, -t + (torn ? (down ? -0.01 : 0.01) * (1 - t) : 0), Math.cos(t * 30) * k);
    const cc = torn ? scar : dark;
    col.push(cc.r, cc.g, cc.b);
    kind.push(0);
    for (let s = 0; s < sectors; s++) {
      const a = ring * sectors + s;
      const b = ring * sectors + ((s + 1) % sectors);
      if (down) idx.push(a, b, ci);
      else idx.push(b, a, ci);
    }
  };
  capAt(t0, 0, false, t0 > 0.001);
  if (t1 >= tipT) {
    const ci = pos.length / 3;
    pos.push(0, -1, 0);
    col.push(dark.r * 0.8, dark.g * 0.8, dark.b * 0.8);
    kind.push(0);
    for (let s = 0; s < sectors; s++) {
      const a = rings * sectors + s;
      const b = rings * sectors + ((s + 1) % sectors);
      idx.push(a, b, ci);
    }
  } else capAt(t1, rings, true, true);
  return finish(pos, col, kind, idx);
}

// ─────────────────────────────── inverted tower ───────────────────────────────

/** Faces of an axis-aligned box [x0,x1]×[y0,y1]×[z0,z1] with one kind for the sides, another for the bottom. */
function boxInto(pos: number[], col: number[], kind: number[], idx: number[], x0: number, x1: number, y0: number, y1: number, z0: number, z1: number, c: THREE.Color, sideKind: number, bottomKind: number, topKind = 0, bottomTint = 1): void {
  const quad = (a: number[], b: number[], cc: number[], d: number[], k: number, tint = 1) => {
    const i = pos.length / 3;
    pos.push(...a, ...b, ...cc, ...d);
    for (let q = 0; q < 4; q++) {
      col.push(c.r * tint, c.g * tint, c.b * tint);
      kind.push(k);
    }
    idx.push(i, i + 1, i + 2, i, i + 2, i + 3);
  };
  // +X, −X, +Z, −Z (counter-clockwise seen from outside)
  quad([x1, y0, z1], [x1, y0, z0], [x1, y1, z0], [x1, y1, z1], sideKind);
  quad([x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0], sideKind);
  quad([x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1], sideKind);
  quad([x1, y0, z0], [x0, y0, z0], [x0, y1, z0], [x1, y1, z0], sideKind);
  // top (+Y) and bottom (−Y)
  quad([x0, y1, z1], [x1, y1, z1], [x1, y1, z0], [x0, y1, z0], topKind);
  quad([x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1], bottomKind, bottomTint);
}

export function towerGeometry(): THREE.BufferGeometry {
  const pos: number[] = [];
  const col: number[] = [];
  const kind: number[] = [];
  const idx: number[] = [];
  const white = new THREE.Color(1, 1, 1);
  const trim = new THREE.Color(0.78, 0.76, 0.82);
  // body hangs from the deck: y 0 … −1 (facades), its bottom = the roof (lamps at night)
  boxInto(pos, col, kind, idx, -0.5, 0.5, -1, 0, -0.5, 0.5, white, 1, 2);
  // a parapet below the roof, a mast pointing at the ground
  boxInto(pos, col, kind, idx, -0.42, 0.42, -1.035, -1, -0.42, 0.42, trim, 0, 2, 0, 0.9);
  boxInto(pos, col, kind, idx, -0.04, 0.04, -1.13, -1.035, -0.04, 0.04, trim, 0, 3);
  return finish(pos, col, kind, idx);
}

export function boxGeometry(): THREE.BufferGeometry {
  const pos: number[] = [];
  const col: number[] = [];
  const kind: number[] = [];
  const idx: number[] = [];
  boxInto(pos, col, kind, idx, -0.5, 0.5, -0.5, 0.5, -0.5, 0.5, new THREE.Color(1, 1, 1), 0, 0);
  return finish(pos, col, kind, idx);
}

// ─────────────────────────────── hanging tree, cloud puff ───────────────────────────────

export function hangTreeGeometry(): THREE.BufferGeometry {
  const pos: number[] = [];
  const col: number[] = [];
  const kind: number[] = [];
  const idx: number[] = [];
  const bark = lin(0x6a5040, new THREE.Color());
  const leaf = lin(UPSIDE.forest, new THREE.Color());
  const leaf2 = lin(0x5f9a52, new THREE.Color());
  const cone = (yTop: number, yTip: number, r: number, sides: number, c: THREE.Color, rot: number) => {
    const base = pos.length / 3;
    for (let s = 0; s < sides; s++) {
      const a = (s / sides) * Math.PI * 2 + rot;
      pos.push(Math.cos(a) * r, yTop, Math.sin(a) * r);
      col.push(c.r, c.g, c.b);
      kind.push(0);
    }
    const tip = pos.length / 3;
    pos.push(0, yTip, 0);
    col.push(c.r * 0.8, c.g * 0.8, c.b * 0.8);
    kind.push(0);
    const top = pos.length / 3;
    pos.push(0, yTop, 0);
    col.push(c.r * 0.7, c.g * 0.7, c.b * 0.7);
    kind.push(0);
    for (let s = 0; s < sides; s++) {
      const a = base + s;
      const b = base + ((s + 1) % sides);
      idx.push(a, b, tip, a, top, b);
    }
  };
  cone(0.05, -0.3, 0.06, 4, bark, 0);
  cone(-0.18, -0.72, 0.36, 6, leaf, 0.3);
  cone(-0.45, -1, 0.26, 6, leaf2, 0.8);
  return finish(pos, col, kind, idx);
}

export function puffGeometry(): THREE.BufferGeometry {
  const g = new THREE.IcosahedronGeometry(1, 1);
  const P = g.getAttribute('position');
  const n = P.count;
  const col = new Float32Array(n * 3);
  const kind = new Float32Array(n);
  const a = lin(UPSIDE.fringe, new THREE.Color());
  const b = lin(0xf8f6ff, new THREE.Color());
  for (let i = 0; i < n; i++) {
    const y = P.getY(i);
    // flatter underside, whiter tops
    if (y < 0) P.setY(i, y * 0.55);
    const t = sstep(-0.6, 0.8, y);
    col[i * 3] = a.r + (b.r - a.r) * t;
    col[i * 3 + 1] = a.g + (b.g - a.g) * t;
    col[i * 3 + 2] = a.b + (b.b - a.b) * t;
  }
  g.deleteAttribute('normal');
  g.deleteAttribute('uv');
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  g.setAttribute('aKind', new THREE.BufferAttribute(kind, 1));
  g.computeBoundingSphere();
  return g;
}

// ─────────────────────────────── plates ───────────────────────────────

export interface PlateLod {
  sectors: number;
  topRings: number;
  bottomRings: number;
  /** Hanging-forest probability per underside vertex (0 = none). */
  forest: number;
}

export const PLATE_NEAR: PlateLod = { sectors: 128, topRings: 14, bottomRings: 38, forest: 0.3 };
/** Low quality's near shell (fewer rings, denser trees per vertex). */
export const PLATE_NEAR_LOW: PlateLod = { sectors: 72, topRings: 8, bottomRings: 22, forest: 0.45 };
export const PLATE_MID: PlateLod = { sectors: 64, topRings: 6, bottomRings: 16, forest: 0 };
export const PLATE_FAR: PlateLod = { sectors: 24, topRings: 2, bottomRings: 5, forest: 0 };

const COL = {
  meadow: lin(UPSIDE.meadow, new THREE.Color()),
  bright: lin(UPSIDE.meadowBright, new THREE.Color()),
  under: lin(UPSIDE.underside, new THREE.Color()),
  fringe: lin(UPSIDE.fringe, new THREE.Color()),
  rock: lin(UPSIDE.rock, new THREE.Color()),
  rockD: lin(UPSIDE.rockDark, new THREE.Color()),
  forest: lin(UPSIDE.forest, new THREE.Color()),
  city: lin(0xa8a0c0, new THREE.Color()),
};

/** Hanging-forest instance stride: x, y, z (relative to the plate centre), scale, yaw, tint 0..1. */
export const TREE_STRIDE = 6;

/**
 * Sliced radial shell builder (positions relative to the plate centre, Y absolute). Ring layout: top centre, top rings
 * 1..T (T = the rim), then underside rings B−1..1 and the underside centre. `step(budget)` builds `budget` rings per
 * call; `geometry()` when done.
 */
export class PlateBuilder {
  private pos: Float32Array;
  private col: Float32Array;
  private kind: Float32Array;
  private ring = 0;
  private readonly rings: number;
  private readonly S: number;
  readonly trees: number[] = [];
  done = false;
  private c = new THREE.Color();

  constructor(
    readonly P: CeilPlate,
    private n: Noise2,
    readonly lod: PlateLod,
    private seed: number,
    private treeCap: number,
  ) {
    this.S = lod.sectors;
    // rows: top centre (1) + top rings T + underside rings B−1 + underside centre (1)
    this.rings = 1 + lod.topRings + (lod.bottomRings - 1) + 1;
    const nv = (lod.topRings + lod.bottomRings - 1) * this.S + 2;
    this.pos = new Float32Array(nv * 3);
    this.col = new Float32Array(nv * 3);
    this.kind = new Float32Array(nv);
  }

  /** Radius fraction of top ring i (1..T) / underside ring j (1..B): denser toward the rim. */
  private fTop(i: number): number {
    return 1 - Math.pow(1 - i / this.lod.topRings, 1.35);
  }
  private fBot(j: number): number {
    return 1 - Math.pow(1 - j / this.lod.bottomRings, 1.5);
  }

  /** Vertex index of row r (0 = top centre … rings − 1 = underside centre), sector s. */
  private vi(row: number, s: number): number {
    if (row === 0) return 0;
    if (row === this.rings - 1) return (this.lod.topRings + this.lod.bottomRings - 1) * this.S + 1;
    return 1 + (row - 1) * this.S + (s % this.S);
  }

  private put(v: number, x: number, y: number, z: number, c: THREE.Color): void {
    this.pos[v * 3] = x;
    this.pos[v * 3 + 1] = y;
    this.pos[v * 3 + 2] = z;
    this.col[v * 3] = c.r;
    this.col[v * 3 + 1] = c.g;
    this.col[v * 3 + 2] = c.b;
  }

  private topVertex(v: number, x: number, z: number, e: number): void {
    const P = this.P;
    const ax = P.ax + x;
    const az = P.az + z;
    const y = topY(P, this.n, ax, az, e);
    const c = this.c.copy(COL.meadow);
    const patch = this.n.n(ax / 520 + 1.7, az / 520 - 3.1);
    c.lerp(COL.bright, sstep(-0.1, 0.6, patch) * 0.8);
    c.lerp(COL.fringe, 1 - sstep(0.0, 0.07, e));
    this.put(v, x, y, z, c);
  }

  private bottomVertex(v: number, x: number, z: number, e: number, s: number, j: number): void {
    const P = this.P;
    const ax = P.ax + x;
    const az = P.az + z;
    const d = hangDepth(P, this.n, ax, az, e);
    const y = P.under - d;
    const k = d / CEIL.reliefMax;
    const c = this.c.copy(COL.under);
    c.lerp(COL.rock, sstep(0.08, 0.3, k));
    c.lerp(COL.rockD, sstep(0.45, 0.85, k) * 0.7);
    const patch = this.n.n(ax / 380 - 4.4, az / 380 + 6.6);
    const forest = sstep(0.04, 0.12, k) * (1 - sstep(0.45, 0.6, k)) * sstep(-0.15, 0.25, patch);
    c.lerp(COL.forest, forest * 0.85);
    const C = P.city;
    if (C) {
      const dc = Math.sqrt((ax - C.ax) * (ax - C.ax) + (az - C.az) * (az - C.az));
      c.lerp(COL.city, 1 - sstep(C.R * 0.95, C.R * 1.25, dc));
    }
    c.lerp(COL.fringe, 1 - sstep(0.0, 0.05, e));
    this.put(v, x, y, z, c);
    // hanging trees on this vertex's patch (jittered inside its cell)
    if (this.lod.forest > 0 && forest > 0.35 && this.trees.length < this.treeCap * TREE_STRIDE) {
      const h = hash2(this.seed, P.ci * 4096 + s, P.cj * 4096 + j, 7980);
      if (h < this.lod.forest * forest) {
        const th = ((s + (hash2(this.seed, s, j, 7981) - 0.5) * 0.9) / this.S) * Math.PI * 2;
        const f = Math.min(0.97, this.fBot(j) + (hash2(this.seed, s, j, 7982) - 0.5) * 0.02);
        const R = plateRadius(P, th) * f;
        const tx = Math.cos(th) * R;
        const tz = Math.sin(th) * R;
        const te = 1 - f;
        const ty = P.under - hangDepth(P, this.n, P.ax + tx, P.az + tz, te) + 3;
        this.trees.push(tx, ty, tz, 16 + 22 * hash2(this.seed, s, j, 7983), hash2(this.seed, s, j, 7984) * 6.2832, hash2(this.seed, s, j, 7985));
      }
    }
  }

  /** Build `budget` rows; true when done. */
  step(budget: number): boolean {
    const P = this.P;
    const S = this.S;
    const T = this.lod.topRings;
    const B = this.lod.bottomRings;
    let left = budget;
    while (left-- > 0 && this.ring < this.rings) {
      const row = this.ring++;
      if (row === 0) {
        this.topVertex(0, 0, 0, 1);
        continue;
      }
      if (row === this.rings - 1) {
        this.bottomVertex(this.vi(row, 0), 0, 0, 1, 0, 0);
        continue;
      }
      for (let s = 0; s < S; s++) {
        const th = (s / S) * Math.PI * 2;
        const R = plateRadius(P, th);
        if (row <= T) {
          const f = this.fTop(row);
          this.topVertex(this.vi(row, s), Math.cos(th) * R * f, Math.sin(th) * R * f, 1 - f);
        } else {
          // underside ring j = B − (row − T): from the rim inward
          const j = B - (row - T);
          const f = this.fBot(j);
          this.bottomVertex(this.vi(row, s), Math.cos(th) * R * f, Math.sin(th) * R * f, 1 - f, s, j);
        }
      }
    }
    this.done = this.ring >= this.rings;
    return this.done;
  }

  /** The finished shell (call after step() returned true). */
  geometry(): THREE.BufferGeometry {
    const S = this.S;
    const idx: number[] = [];
    for (let row = 0; row < this.rings - 1; row++) {
      for (let s = 0; s < S; s++) {
        const s1 = s + 1;
        if (row === 0) {
          idx.push(0, this.vi(1, s1), this.vi(1, s));
        } else if (row === this.rings - 2) {
          const c = this.vi(this.rings - 1, 0);
          idx.push(this.vi(row, s), this.vi(row, s1), c);
        } else {
          const a = this.vi(row, s);
          const b = this.vi(row, s1);
          const c = this.vi(row + 1, s);
          const d = this.vi(row + 1, s1);
          idx.push(a, b, c, b, d, c);
        }
      }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(this.pos, 3));
    g.setAttribute('color', new THREE.BufferAttribute(this.col, 3));
    g.setAttribute('aKind', new THREE.BufferAttribute(this.kind, 1));
    g.setIndex(idx);
    g.computeBoundingSphere();
    return g;
  }
}
