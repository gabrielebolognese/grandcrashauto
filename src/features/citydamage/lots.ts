import * as THREE from 'three';
import type RAPIER from '@dimforge/rapier3d-compat';
import type { DamageMaterial, DestructibleHandle } from '../damage/types';
import type { BuildingSetSpec, LotSpec, SectionLike } from './types';
import type { LiveBuilding } from './LiveBuilding';
import { CITY } from './config';

/** Facade styles (src/world/gen/model.ts Facade). */
export const F_GLASS = 1, F_HOUSE = 2, F_SOLID = 4, F_AWNING = 5, F_NEON = 6, F_APARTMENT = 10;
/** Max sections per lot / slabs per lot (index spaces of LiveBuilding). */
export const MAX_SEC = 64;
export const MAX_SLAB = 32;

const tmpC = new THREE.Color();

/** One section of a lot, ABSOLUTE centre, colours pre-converted (linear) for instance writes. */
export interface Sec {
  ax: number; az: number; y: number; w: number; h: number; d: number; yaw: number; cos: number; sin: number;
  style: number; seed: number; floorH: number; baseOff: number; groundH: number; lit: number; tower: number;
  color: number; accent: number;
  cr: number; cg: number; cb: number; ar: number; ag: number; ab: number;
  structural: boolean; nx: number; nz: number;
}
export interface AbsRoof { ax: number; az: number; y: number; w: number; d: number; h: number; yaw: number; color: number }
export interface AbsTank { ax: number; az: number; y: number; r: number; h: number; color: number }

export interface SetRec {
  spec: BuildingSetSpec;
  name: string;
  lots: Map<number, LotRec>;
}

/** A registered lot (one D01 handle with one part per slab). ABSOLUTE x/z. */
export class LotRec {
  readonly set: SetRec;
  readonly id: number;
  ax = 0;
  az = 0;
  y = 0;
  w = 1;
  d = 1;
  h = 1;
  yaw = 0;
  cos = 1;
  sin = 0;
  /** Top of everything (m above y) and of the slab grid. */
  top = 1;
  secs: Sec[] = [];
  roofs: AbsRoof[] = [];
  tanks: AbsTank[] = [];
  /** Slab boundaries (m above y), nSlabs + 1 values. */
  slabY = new Float32Array(2);
  nSlabs = 1;
  /** Main section: floor height and storefront height (floor numbering for `city blast … floor N`). */
  floorH = 3.3;
  groundH = 0;
  material: DamageMaterial = 'concrete';
  /** Most fragile chunk resist class present: 2 = glass, 1 = brick, 0 = concrete (activation estimate). */
  fragile = 0;
  handle: DestructibleHandle | null = null;
  live: LiveBuilding | null = null;
  ruined = false;
  /** The generator's own lot collider: undefined = not looked up yet. */
  lotCol: RAPIER.Collider | null | undefined = undefined;
  /** Main wall colour (rubble tint). */
  wall = 0xb9b3a8;
  /** Chunks of its fracture set (ChunkMesh slots), roofs + tanks (RoofMesh slots). */
  nChunks = 0;
  /** Waiting in the system's pending queue for activation / in the overkill ruin queue. */
  pendingAct = false;
  ruinQueued = false;
  /** dp of small hits on the intact building so far (sustained fire activates it). */
  acc = 0;

  constructor(set: SetRec, spec: LotSpec, ox: number, oz: number) {
    this.set = set;
    this.id = spec.id;
    this.ax = spec.x + ox;
    this.az = spec.z + oz;
    this.y = spec.y;
    this.w = Math.max(0.5, spec.w);
    this.d = Math.max(0.5, spec.d);
    this.h = Math.max(0.5, spec.h);
    this.yaw = spec.yaw || 0;
    this.cos = Math.cos(this.yaw);
    this.sin = Math.sin(this.yaw);
    const n = Math.min(MAX_SEC, spec.sections.length);
    for (let i = 0; i < n; i++) this.secs.push(toSec(spec.sections[i], ox, oz));
    for (const r of spec.roofs ?? []) this.roofs.push({ ax: r.cx + ox, az: r.cz + oz, y: r.y, w: r.w, d: r.d, h: r.h, yaw: r.yaw, color: r.color });
    for (const t of spec.tanks ?? []) this.tanks.push({ ax: t.cx + ox, az: t.cz + oz, y: t.y, r: t.r, h: t.h, color: t.color });
    layoutSlabs(this);
    this.material = spec.material ?? (this.secs.some((s) => s.structural && s.style === F_GLASS && s.h > this.top * 0.5) ? 'glass' : 'concrete');
  }

  /** Floor N (1 = ground floor) mid-height above y. */
  floorMid(n: number): number {
    const k = Math.max(1, Math.round(n));
    const G = this.groundH;
    if (G > 0) return k === 1 ? G * 0.5 : G + (k - 1.5) * this.floorH;
    return (k - 0.5) * this.floorH;
  }

  /** Slab containing height yRel (m above y). */
  slabAt(yRel: number): number {
    const b = this.slabY;
    for (let j = 0; j < this.nSlabs; j++) if (yRel < b[j + 1]) return j;
    return this.nSlabs - 1;
  }
}

function toSec(s: SectionLike, ox: number, oz: number): Sec {
  tmpC.setHex(s.color);
  const cr = tmpC.r, cg = tmpC.g, cb = tmpC.b;
  tmpC.setHex(s.accent);
  const style = s.style | 0;
  const w = Math.max(0.05, s.w), h = Math.max(0.05, s.h), d = Math.max(0.05, s.d);
  const structural = style !== F_AWNING && style !== F_NEON && Math.min(w, d) >= 3.2 && h >= 2;
  const bay = Math.max(2, CITY.bay), mb = Math.max(1, CITY.maxBays);
  return {
    ax: s.cx + ox, az: s.cz + oz, y: s.y, w, h, d, yaw: s.yaw || 0, cos: Math.cos(s.yaw || 0), sin: Math.sin(s.yaw || 0),
    style, seed: s.seed, floorH: s.floorH, baseOff: s.baseOff, groundH: s.groundH, lit: s.lit, tower: s.tower ? 1 : 0,
    color: s.color, accent: s.accent, cr, cg, cb, ar: tmpC.r, ag: tmpC.g, ab: tmpC.b,
    structural,
    nx: Math.min(mb, Math.max(1, Math.round(w / bay))),
    nz: Math.min(mb, Math.max(1, Math.round(d / bay))),
  };
}

/** Perimeter cells + core of an nx × nz grid. */
export function gridCount(nx: number, nz: number): { per: number; core: number } {
  const inner = Math.max(0, nx - 2) * Math.max(0, nz - 2);
  return { per: nx * nz - inner, core: inner > 0 ? 1 : 0 };
}

/** Layers of a section: [slab, a, e] intervals (m above lot.y) — the ONE rule LiveBuilding.build uses too. */
export function forEachLayer(lot: LotRec, s: Sec, fn: (slab: number, a: number, e: number) => void): void {
  const b = lot.slabY, ns = lot.nSlabs;
  const y0 = s.y - lot.y, y1 = y0 + s.h;
  for (let j = 0; j < ns; j++) {
    const a = Math.max(y0, j === 0 ? -1e9 : b[j]);
    const e = j === ns - 1 ? y1 : Math.min(y1, b[j + 1]);
    if (e - a < 0.05) continue;
    fn(j, a, e);
  }
}

function chunkCount(lot: LotRec): number {
  let n = 0;
  for (const s of lot.secs) {
    const g = gridCount(s.nx, s.nz);
    forEachLayer(lot, s, () => {
      n += s.structural ? g.per + g.core : 1;
    });
  }
  return n;
}

/**
 * Slab boundaries: the storefront floor (if any), then every k floors of the main section; slabs ≤ maxSlabs and the
 * chunk count ≤ maxChunks (k grows: taller towers group more floors per slab).
 */
function layoutSlabs(lot: LotRec): void {
  let main: Sec | null = null;
  let mainV = 0, G = 0, H = 0, top = 0;
  for (const s of lot.secs) {
    const t = s.y + s.h - lot.y;
    top = Math.max(top, t);
    if (!s.structural) continue;
    H = Math.max(H, t);
    const v = s.w * s.d * s.h;
    if (v > mainV) {
      mainV = v;
      main = s;
    }
    if (s.groundH > 0 && s.baseOff < 0.01 && s.y - lot.y < 0.6) G = Math.max(G, s.groundH);
  }
  if (!main) H = Math.max(top, lot.h);
  lot.top = Math.max(top, H, 0.5);
  const floorH = Math.max(2.4, main?.floorH ?? 3.3);
  lot.floorH = floorH;
  if (G > H - 1) G = 0;
  lot.groundH = G;
  lot.wall = main?.color ?? 0xb9b3a8;
  let fragile = 0;
  for (const s of lot.secs) {
    if (!s.structural) continue;
    if (s.style === F_GLASS || (s.groundH > 0 && s.baseOff < 0.01)) fragile = 2;
    else if ((s.style === F_HOUSE || s.style === F_APARTMENT) && fragile < 1) fragile = 1;
  }
  lot.fragile = fragile;
  const maxSlabs = Math.max(1, Math.min(MAX_SLAB - 1, CITY.maxSlabs));
  const maxChunks = Math.max(16, CITY.maxChunks);
  const b: number[] = [];
  for (let k = 1; k <= 16; k++) {
    b.length = 0;
    b.push(0);
    const step = k * floorH;
    let y = 0;
    if (G > 0) {
      b.push(G);
      y = G;
    }
    y += step;
    while (y < H - 0.45 * step) {
      b.push(y);
      y += step;
    }
    if (H - b[b.length - 1] < 0.3 && b.length > 1) b.pop();
    b.push(H);
    lot.slabY = Float32Array.from(b);
    lot.nSlabs = b.length - 1;
    if (lot.nSlabs > maxSlabs) continue;
    lot.nChunks = chunkCount(lot);
    if (lot.nChunks > maxChunks && k < 16) continue;
    break;
  }
  lot.nChunks = Math.min(lot.nChunks, 400);
}
