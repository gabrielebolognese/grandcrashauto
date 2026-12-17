import { VOID_DATA, VOID_MAX, VOID_PRIMS, VOID_UNIFORMS } from './uniforms';

/**
 * T2-N16 · The Void: a void = a union of capsules (a stroke segment, or a disc when a = b), ABSOLUTE x/z. `r` is the
 * target radius, `cur` the live one (opens outward from the axis at openSpeed, heals back to 0). The SDF (< 0 =
 * inside) is the same formula as the ground shader's `gcaVoid` (uniforms.ts), packed by `packVoids`.
 */
export interface Prim {
  ax: number;
  az: number;
  bx: number;
  bz: number;
  r: number;
  cur: number;
}

/** A hungry finger: a chain of capsules whose head eats outward. */
export interface Finger {
  /** Index of its head prim in shape.prims (-1 = dead). */
  head: number;
  dirX: number;
  dirZ: number;
  r: number;
  seed: number;
}

export type VoidState = 'open' | 'healing';

let nextId = 1;

export class VoidShape {
  readonly id = nextId++;
  readonly prims: Prim[] = [];
  state: VoidState = 'open';
  hungry = false;
  fingers: Finger[] = [];
  /** Anchor (ABSOLUTE): the first point; meshes are built relative to it. */
  readonly x0: number;
  readonly z0: number;
  /** Game seconds alive; seconds since the shape last changed. */
  age = 0;
  swallowed = 0;
  /** Lowest / highest rim ground (absolute y), from the last shaft build (NaN = not built). */
  rimMin = NaN;
  rimMax = NaN;
  /** Shape changed since the last shaft build / statics pass. */
  dirtyMesh = true;
  dirtyStatics = true;
  dirtyMap = true;
  /** Heal speed (m/s of radius). */
  healRate = 10;
  /** Glow 0..1 (shader rim band): high while opening / healing / eating. */
  glow = 1;
  /** Bounds of the TARGET shape (ABSOLUTE): axis box ± r. */
  minX = Infinity;
  minZ = Infinity;
  maxX = -Infinity;
  maxZ = -Infinity;
  /** The player car was swallowed here once (hit-stop only the first time). */
  hitPlayer = false;
  /** Bodies swallowed recently (game time stamps, crowd detection). */
  recent: number[] = [];
  /** Sky mouth: last time something came out of it (game s), -1 = never. */
  mouthT = -1;
  /** Sky mouth pose (ABSOLUTE x/z, absolute y) and radius, fixed once picked. */
  mouthX = NaN;
  mouthZ = NaN;
  mouthY = NaN;
  mouthR = 60;
  /** The rub that is adding to it now (cleared on release). */
  rubbing = false;

  constructor(x0: number, z0: number) {
    this.x0 = x0;
    this.z0 = z0;
  }

  add(ax: number, az: number, bx: number, bz: number, r: number, cur = 0): Prim {
    const p: Prim = { ax, az, bx, bz, r, cur };
    this.prims.push(p);
    this.grow(p);
    this.dirtyMesh = true;
    this.dirtyStatics = true;
    return p;
  }

  grow(p: Prim): void {
    this.minX = Math.min(this.minX, Math.min(p.ax, p.bx) - p.r);
    this.minZ = Math.min(this.minZ, Math.min(p.az, p.bz) - p.r);
    this.maxX = Math.max(this.maxX, Math.max(p.ax, p.bx) + p.r);
    this.maxZ = Math.max(this.maxZ, Math.max(p.az, p.bz) + p.r);
  }

  recomputeBounds(): void {
    this.minX = this.minZ = Infinity;
    this.maxX = this.maxZ = -Infinity;
    for (const p of this.prims) this.grow(p);
  }

  get cx(): number {
    return (this.minX + this.maxX) * 0.5;
  }
  get cz(): number {
    return (this.minZ + this.maxZ) * 0.5;
  }
  /** Half the larger side of the bounds. */
  get extent(): number {
    return Math.max(this.maxX - this.minX, this.maxZ - this.minZ) * 0.5;
  }
  get span(): number {
    return Math.max(this.maxX - this.minX, this.maxZ - this.minZ);
  }

  /** Largest live radius. */
  maxCur(): number {
    let m = 0;
    for (const p of this.prims) if (p.cur > m) m = p.cur;
    return m;
  }

  /** Any prim still opening. */
  opening(): boolean {
    for (const p of this.prims) if (p.cur < p.r - 0.01) return true;
    return false;
  }

  /** Signed distance (ABSOLUTE x/z) with the live radii; Infinity when nothing is open. */
  sdf(x: number, z: number): number {
    let d = Infinity;
    for (let i = 0, n = this.prims.length; i < n; i++) {
      const p = this.prims[i];
      if (p.cur <= 0.01) continue;
      const dd = capsule(x, z, p.ax, p.az, p.bx, p.bz) - p.cur;
      if (dd < d) d = dd;
    }
    return d;
  }

  /** Signed distance with the TARGET radii (statics, prediction). */
  sdfTarget(x: number, z: number): number {
    let d = Infinity;
    for (let i = 0, n = this.prims.length; i < n; i++) {
      const p = this.prims[i];
      const dd = capsule(x, z, p.ax, p.az, p.bx, p.bz) - p.r;
      if (dd < d) d = dd;
    }
    return d;
  }

  /** Inside the live bounds (+ margin)? Cheap pre-test. */
  near(x: number, z: number, m: number): boolean {
    return x > this.minX - m && x < this.maxX + m && z > this.minZ - m && z < this.maxZ + m;
  }
}

/** Distance from (x, z) to the segment a–b. */
export function capsule(x: number, z: number, ax: number, az: number, bx: number, bz: number): number {
  const pax = x - ax, paz = z - az, bax = bx - ax, baz = bz - az;
  const bb = bax * bax + baz * baz;
  let h = bb > 1e-8 ? (pax * bax + paz * baz) / bb : 0;
  h = h < 0 ? 0 : h > 1 ? 1 : h;
  const dx = pax - bax * h, dz = paz - baz * h;
  return Math.sqrt(dx * dx + dz * dz);
}

/** Union SDF of every void (ABSOLUTE); Infinity = none. `skip` = a void to leave out (null = none). */
export function sdfAll(voids: readonly VoidShape[], x: number, z: number, skip: VoidShape | null = null): number {
  let d = Infinity;
  for (let i = 0; i < voids.length; i++) {
    const v = voids[i];
    if (v === skip || !v.near(x, z, 2)) continue;
    const dd = v.sdf(x, z);
    if (dd < d) d = dd;
  }
  return d;
}

/** The void containing (x, z) (ABSOLUTE), deepest first; null = none. */
export function voidAt(voids: readonly VoidShape[], x: number, z: number, inset = 0): VoidShape | null {
  let best: VoidShape | null = null;
  let bd = -inset;
  for (const v of voids) {
    if (!v.near(x, z, 1)) continue;
    const d = v.sdf(x, z);
    if (d < bd) {
      bd = d;
      best = v;
    }
  }
  return best;
}

/**
 * Writes every void into the shader data (LOCAL = ABSOLUTE − origin offset). Voids beyond VOID_MAX / prims beyond
 * VOID_PRIMS are left out (the caps keep them away). Returns the packed void count.
 */
export function packVoids(voids: readonly VoidShape[], ox: number, oz: number): number {
  const { texData, tex, boxes, infos } = VOID_DATA;
  let n = 0;
  let t = 0;
  for (const v of voids) {
    if (n >= VOID_MAX) break;
    const start = t;
    let mr = 0;
    for (const p of v.prims) {
      if (t >= VOID_PRIMS || t - start >= 64) break;
      if (p.cur <= 0.01) continue;
      const o = t * 4;
      texData[o] = p.ax - ox;
      texData[o + 1] = p.az - oz;
      texData[o + 2] = p.bx - ox;
      texData[o + 3] = p.bz - oz;
      const o2 = (VOID_PRIMS + t) * 4;
      texData[o2] = p.cur;
      texData[o2 + 1] = 0;
      texData[o2 + 2] = 0;
      texData[o2 + 3] = 0;
      if (p.cur > mr) mr = p.cur;
      t++;
    }
    if (t === start) continue;
    const m = 2;
    // the box of the axes grown by the largest live radius + the rim band
    let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
    for (let i = start; i < t; i++) {
      const o = i * 4;
      const r = texData[(VOID_PRIMS + i) * 4];
      x0 = Math.min(x0, texData[o] - r, texData[o + 2] - r);
      z0 = Math.min(z0, texData[o + 1] - r, texData[o + 3] - r);
      x1 = Math.max(x1, texData[o] + r, texData[o + 2] + r);
      z1 = Math.max(z1, texData[o + 1] + r, texData[o + 3] + r);
    }
    boxes[n].set(x0 - m, z0 - m, x1 + m, z1 + m);
    infos[n].set(start, t - start, v.glow, 0);
    n++;
  }
  VOID_UNIFORMS.uVoidN.value = n;
  tex.needsUpdate = true;
  return n;
}
