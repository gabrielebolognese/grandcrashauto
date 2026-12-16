import { Rng } from '../../core/rng';
import { CB } from './config';
import { normalizeWord, wordCells } from './font';
import type { StrokeDef } from './types';

/**
 * G05 · Where the people of a stroke stand: pure placement maths (no scene access). Output LOCAL x/z + facing yaw +
 * k (0..1, order along the stroke) into a pooled `Placements` (the brush preview regenerates it on every drag move).
 * Same def + same origin = the same placements (seeded per stroke), so undo / redo / bookmarks rebuild exactly.
 */

export const PLACE_CAP = 1200;

export class Placements {
  n = 0;
  readonly x = new Float32Array(PLACE_CAP);
  readonly z = new Float32Array(PLACE_CAP);
  readonly yaw = new Float32Array(PLACE_CAP);
  readonly k = new Float32Array(PLACE_CAP);
  /** Stroke centroid + major axis (yaw of the long side) + half extents along / across it (LOCAL). */
  cx = 0;
  cz = 0;
  axis = 0;
  halfLong = 0;
  halfShort = 0;

  clear(): void {
    this.n = 0;
  }

  push(x: number, z: number, yaw: number, k: number): boolean {
    if (this.n >= PLACE_CAP) return false;
    const i = this.n++;
    this.x[i] = x;
    this.z[i] = z;
    this.yaw[i] = yaw;
    this.k[i] = k;
    return true;
  }

  /** Centroid, principal axis and extents (after placing). */
  finish(): void {
    const n = this.n;
    if (!n) return;
    let sx = 0;
    let sz = 0;
    for (let i = 0; i < n; i++) {
      sx += this.x[i];
      sz += this.z[i];
    }
    const cx = sx / n;
    const cz = sz / n;
    let xx = 0;
    let zz = 0;
    let xz = 0;
    for (let i = 0; i < n; i++) {
      const dx = this.x[i] - cx;
      const dz = this.z[i] - cz;
      xx += dx * dx;
      zz += dz * dz;
      xz += dx * dz;
    }
    // major axis angle from +X, as a yaw (direction (sin a, cos a))
    const ang = 0.5 * Math.atan2(2 * xz, xx - zz);
    const ax = Math.cos(ang);
    const az = Math.sin(ang);
    let l0 = Infinity;
    let l1 = -Infinity;
    let s0 = Infinity;
    let s1 = -Infinity;
    for (let i = 0; i < n; i++) {
      const dx = this.x[i] - cx;
      const dz = this.z[i] - cz;
      const l = dx * ax + dz * az;
      const s = -dx * az + dz * ax;
      if (l < l0) l0 = l;
      if (l > l1) l1 = l;
      if (s < s0) s0 = s;
      if (s > s1) s1 = s;
    }
    this.cx = cx;
    this.cz = cz;
    this.axis = Math.atan2(ax, az);
    this.halfLong = Math.max(0.5, (l1 - l0) / 2);
    this.halfShort = Math.max(0.5, (s1 - s0) / 2);
  }
}

const TAU = Math.PI * 2;
const yawTo = (x: number, z: number, tx: number, tz: number) => Math.atan2(tx - x, tz - z);
const cellsTmp: number[] = [];

/** Max people a stroke may hold (count slider cap, and the placement pool). */
export function strokeCap(): number {
  return Math.max(1, Math.min(PLACE_CAP, Math.round(CB.strokeMax)));
}

/** Text: the sub-grid per lit cell (k × k people) that fits `n` people. */
export function textGrid(cells: number, cell: number, n: number): number {
  let k = Math.max(1, Math.min(4, Math.round(cell / Math.max(0.5, CB.text.per))));
  while (k > 1 && cells * k * k > n) k--;
  return k;
}

/**
 * Fill `out` with the placements of `def` (LOCAL = ABSOLUTE − (ox, oz)). The facing follows def.face / the behaviour:
 * march + domino look along the stroke, film at the focus, the rest face the reader / the focus side.
 */
export function placeStroke(def: StrokeDef, ox: number, oz: number, out: Placements): void {
  out.clear();
  const rng = Rng.from(def.seed, 0x47303550);
  const n = Math.max(1, Math.min(PLACE_CAP, Math.round(def.n)));
  const fx = def.fx - ox;
  const fz = def.fz - oz;
  const beh = def.beh;
  const along = def.face === 2 || (def.face === 0 && (beh === 'march' || beh === 'domino'));
  const jit = beh === 'domino' || beh === 'march' ? 0 : 1;
  switch (def.shape) {
    case 'line':
      placeLine(def, ox, oz, n, fx, fz, along, jit, rng, out);
      break;
    case 'block':
      placeBlock(def, ox, oz, n, fx, fz, along, jit, rng, out);
      break;
    case 'circle':
      placeCircle(def, ox, oz, n, fx, fz, jit, rng, out);
      break;
    case 'spray':
      placeSpray(def, ox, oz, fx, fz, rng, out);
      break;
    case 'text':
      placeText(def, ox, oz, n, fx, fz, along, jit, rng, out);
      break;
  }
  // dominoes lean toward the next one in the row (the chain runs in stroke order)
  if (beh === 'domino' && def.face === 0 && out.n > 1) {
    for (let i = 0; i < out.n - 1; i++) out.yaw[i] = yawTo(out.x[i], out.z[i], out.x[i + 1], out.z[i + 1]);
    out.yaw[out.n - 1] = out.yaw[out.n - 2];
  }
  if (def.face === 3) for (let i = 0; i < out.n; i++) out.yaw[i] = rng.next() * TAU;
  out.finish();
  if (def.face === 4 || def.face === 5) {
    for (let i = 0; i < out.n; i++) out.yaw[i] = yawTo(out.x[i], out.z[i], out.cx, out.cz) + (def.face === 5 ? Math.PI : 0);
  }
}

/** Facing of a person at (x, z) whose row runs along (tx, tz): the reader side (toward the focus), or the focus itself. */
function faceSide(def: StrokeDef, x: number, z: number, tx: number, tz: number, fx: number, fz: number, rng: Rng): number {
  if (def.face === 1 || def.beh === 'film') return yawTo(x, z, fx, fz) + rng.range(-0.12, 0.12);
  let nx = -tz;
  let nz = tx;
  if (nx * (fx - x) + nz * (fz - z) < 0) {
    nx = -nx;
    nz = -nz;
  }
  const j = def.beh === 'dance' ? 0.6 : 0.18;
  return Math.atan2(nx, nz) + rng.range(-j, j);
}

function placeLine(def: StrokeDef, ox: number, oz: number, n: number, fx: number, fz: number, along: boolean, jit: number, rng: Rng, out: Placements): void {
  const p = def.pts;
  const segs = Math.floor(p.length / 2) - 1;
  let len = 0;
  for (let i = 0; i < segs; i++) len += Math.sqrt((p[i * 2 + 2] - p[i * 2]) ** 2 + (p[i * 2 + 3] - p[i * 2 + 1]) ** 2);
  if (segs < 1 || len < 0.4) {
    // a click: one person facing the focus
    const x = (p[0] ?? fx + ox) - ox;
    const z = (p[1] ?? fz + oz) - oz;
    out.push(x, z, yawTo(x, z, fx, fz), 0);
    return;
  }
  const spacing = Math.max(0.5, def.w || CB.line.spacing);
  const s = n > 1 ? Math.max(spacing, len / (n - 1)) : len + 1;
  const count = Math.min(n, Math.floor(len / s + 1e-6) + 1);
  let seg = 0;
  let segStart = 0;
  let segLen = Math.sqrt((p[2] - p[0]) ** 2 + (p[3] - p[1]) ** 2);
  for (let i = 0; i < count; i++) {
    const d = i * s;
    while (seg < segs - 1 && d > segStart + segLen) {
      segStart += segLen;
      seg++;
      segLen = Math.sqrt((p[seg * 2 + 2] - p[seg * 2]) ** 2 + (p[seg * 2 + 3] - p[seg * 2 + 1]) ** 2);
    }
    const f = segLen > 1e-6 ? Math.min(1, (d - segStart) / segLen) : 0;
    const ax = p[seg * 2] - ox;
    const az = p[seg * 2 + 1] - oz;
    const tx0 = p[seg * 2 + 2] - p[seg * 2];
    const tz0 = p[seg * 2 + 3] - p[seg * 2 + 1];
    const tl = Math.sqrt(tx0 * tx0 + tz0 * tz0) || 1;
    const tx = tx0 / tl;
    const tz = tz0 / tl;
    const lat = jit * rng.range(-0.07, 0.07);
    const x = ax + tx0 * f - tz * lat;
    const z = az + tz0 * f + tx * lat;
    const yaw = along ? Math.atan2(tx, tz) : faceSide(def, x, z, tx, tz, fx, fz, rng);
    out.push(x, z, yaw, count > 1 ? i / (count - 1) : 0);
  }
}

function placeBlock(def: StrokeDef, ox: number, oz: number, n: number, fx: number, fz: number, along: boolean, jit: number, rng: Rng, out: Placements): void {
  const cx = def.pts[0] - ox;
  const cz = def.pts[1] - oz;
  const w = Math.max(0.8, def.w);
  const d = Math.max(0.8, def.d);
  const ffx = Math.sin(def.rot);
  const ffz = Math.cos(def.rot);
  const rx = -ffz;
  const rz = ffx;
  // never denser than ~1.25 people / m² (shoulder to shoulder)
  const count = Math.max(1, Math.min(n, Math.floor(w * d * 1.25) + 1));
  const cols = Math.max(1, Math.min(count, Math.round(Math.sqrt((count * w) / d))));
  const rows = Math.max(1, Math.ceil(count / cols));
  const sx = w / cols;
  const sz = d / rows;
  const jj = jit * 0.12 * Math.min(sx, sz);
  let k = 0;
  // front row (the reader's side, −forward) first, boustrophedon: domino chains snake through the block
  for (let r = 0; r < rows && k < count; r++) {
    for (let c = 0; c < cols && k < count; c++) {
      const col = r % 2 ? cols - 1 - c : c;
      const lx = (col + 0.5) * sx - w / 2 + rng.range(-jj, jj);
      const lz = (r + 0.5) * sz - d / 2 + rng.range(-jj, jj);
      const x = cx + rx * lx + ffx * lz;
      const z = cz + rz * lx + ffz * lz;
      let yaw: number;
      if (along) yaw = def.rot;
      else if (def.face === 1 || def.beh === 'film') yaw = yawTo(x, z, fx, fz) + rng.range(-0.1, 0.1);
      else yaw = def.rot + Math.PI + rng.range(-1, 1) * (def.beh === 'dance' ? 0.6 : 0.2);
      out.push(x, z, yaw, k / Math.max(1, count - 1));
      k++;
    }
  }
}

function placeCircle(def: StrokeDef, ox: number, oz: number, n: number, fx: number, fz: number, jit: number, rng: Rng, out: Placements): void {
  const cx = def.pts[0] - ox;
  const cz = def.pts[1] - oz;
  const R = Math.max(0.8, def.w);
  const rows = Math.round(def.d);
  const beh = def.beh;
  const tangent = def.face === 2 || (def.face === 0 && (beh === 'march' || beh === 'domino'));
  const face = (x: number, z: number, a: number): number => {
    if (tangent) return a + Math.PI / 2; // counter-clockwise (the direction of increasing angle)
    if (def.face === 1) return yawTo(x, z, fx, fz);
    if (def.face === 5) return yawTo(x, z, cx, cz) + Math.PI;
    if (beh === 'dance' && def.face === 0) return rng.next() * TAU;
    return yawTo(x, z, cx, cz) + jit * rng.range(-0.22, 0.22); // in (the default ring of spectators)
  };
  if (rows <= 0) {
    // filled disc (sunflower spiral, even spacing), never denser than ~1.3 / m²
    const count = Math.max(1, Math.min(n, Math.floor(Math.PI * R * R * 1.3) + 1));
    for (let i = 0; i < count; i++) {
      const rr = R * Math.sqrt((i + 0.5) / count);
      const a = i * 2.399963229728653;
      const x = cx + Math.sin(a) * rr;
      const z = cz + Math.cos(a) * rr;
      out.push(x, z, face(x, z, a), i / Math.max(1, count - 1));
    }
    return;
  }
  const sp = Math.max(0.5, CB.circle.spacing);
  let k = 0;
  let total = 0;
  for (let r = 0; r < rows; r++) total += Math.max(6, Math.floor((TAU * (R + r * 0.9)) / sp));
  const count = Math.min(n, total);
  for (let r = 0; r < rows && k < count; r++) {
    const rr = R + r * 0.9;
    const per = Math.max(6, Math.floor((TAU * rr) / sp));
    // rows beyond the first only take what is left (an evenly spread partial ring)
    const here = Math.min(per, count - k);
    for (let i = 0; i < here; i++) {
      const a = ((i + (r % 2 ? 0.5 : 0)) / here) * TAU + jit * rng.range(-0.03, 0.03);
      const x = cx + Math.sin(a) * rr;
      const z = cz + Math.cos(a) * rr;
      out.push(x, z, face(x, z, a), k / Math.max(1, count - 1));
      k++;
    }
  }
}

function placeSpray(def: StrokeDef, ox: number, oz: number, fx: number, fz: number, rng: Rng, out: Placements): void {
  const R = Math.max(0.5, def.w);
  const p = def.pts;
  let total = 0;
  for (let j = 2; j < p.length; j += 3) total += p[j];
  let k = 0;
  for (let j = 0; j + 2 < p.length; j += 3) {
    const bx = p[j] - ox;
    const bz = p[j + 1] - oz;
    const c = Math.round(p[j + 2]);
    for (let q = 0; q < c; q++) {
      let x = bx;
      let z = bz;
      for (let tries = 0; tries < 5; tries++) {
        const a = rng.next() * TAU;
        const r = R * Math.sqrt(rng.next());
        x = bx + Math.sin(a) * r;
        z = bz + Math.cos(a) * r;
        let ok = true;
        for (let m = Math.max(0, out.n - 40); m < out.n; m++) {
          if ((out.x[m] - x) ** 2 + (out.z[m] - z) ** 2 < 0.36) {
            ok = false;
            break;
          }
        }
        if (ok) break;
      }
      let yaw: number;
      if (def.face === 1 || def.beh === 'film' || (def.beh !== 'dance' && rng.chance(0.55))) yaw = yawTo(x, z, fx, fz) + rng.range(-0.3, 0.3);
      else yaw = rng.next() * TAU;
      if (!out.push(x, z, yaw, total > 1 ? k / (total - 1) : 0)) return;
      k++;
    }
  }
}

function placeText(def: StrokeDef, ox: number, oz: number, n: number, fx: number, fz: number, along: boolean, jit: number, rng: Rng, out: Placements): void {
  const word = normalizeWord(def.word || 'HI', Math.max(1, Math.round(CB.text.letters)));
  const { cols, cells } = wordCells(word, cellsTmp);
  if (!cells) return;
  const c = Math.max(0.6, def.w);
  const k = textGrid(cells, c, n);
  const cx = def.pts[0] - ox;
  const cz = def.pts[1] - oz;
  const ffx = Math.sin(def.rot);
  const ffz = Math.cos(def.rot);
  const rx = -ffz;
  const rz = ffx;
  const W = cols * c;
  const H = 7 * c;
  const total = cells * k * k;
  const jj = jit * 0.08 * (c / k);
  let idx = 0;
  for (let q = 0; q < cellsTmp.length; q += 2) {
    const col = cellsTmp[q];
    const row = cellsTmp[q + 1];
    for (let a = 0; a < k; a++) {
      for (let b = 0; b < k; b++) {
        const lx = (col + (a + 0.5) / k) * c - W / 2 + rng.range(-jj, jj);
        const lz = (6 - row + (b + 0.5) / k) * c - H / 2 + rng.range(-jj, jj);
        const x = cx + rx * lx + ffx * lz;
        const z = cz + rz * lx + ffz * lz;
        let yaw: number;
        if (along) yaw = def.rot;
        else if (def.face === 1 || def.beh === 'film') yaw = yawTo(x, z, fx, fz);
        else yaw = def.rot + Math.PI + rng.range(-1, 1) * (def.beh === 'dance' ? 0.6 : 0.15);
        if (!out.push(x, z, yaw, total > 1 ? idx / (total - 1) : 0)) return;
        idx++;
      }
    }
  }
}

/** People a text stroke places (for the panel's live count). */
export function textCount(word: string, cell: number, n: number): number {
  const w = normalizeWord(word || 'HI', Math.max(1, Math.round(CB.text.letters)));
  const { cells } = wordCells(w, cellsTmp);
  const k = textGrid(cells, cell, n);
  return cells * k * k;
}
