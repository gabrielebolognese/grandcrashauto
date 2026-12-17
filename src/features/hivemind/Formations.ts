import { normalizeWord, wordCells } from '../god-crowdbrush/font';

/**
 * T7-N03 · Show formations (pure). Every shape writes `n` points into `out` (x right, y up, z toward the viewer,
 * metres, centred on the formation's middle) for a formation `w` metres wide. The galaxy spins at runtime (the Hive
 * rotates its points in the x/y plane); text uses G05's 5 × 7 block font (one lit cell = a little cluster of lights).
 */

export type ShapeId = 'heart' | 'ring' | 'galaxy' | 'wall' | 'text' | 'arrow' | 'sphere';
export const SHAPES: readonly ShapeId[] = ['heart', 'galaxy', 'ring', 'wall', 'sphere'];

/** Deterministic 0..1 hash (no Math.random: the same show twice looks the same). */
export function hash01(i: number, salt: number): number {
  let h = (i * 374761393 + salt * 668265263) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

function heart(n: number, w: number, out: Float32Array): void {
  const k = w / 34;
  const outline = Math.floor(n * 0.62);
  for (let i = 0; i < n; i++) {
    const inner = i >= outline;
    const t = inner ? hash01(i, 3) * Math.PI * 2 : (i / Math.max(1, outline)) * Math.PI * 2;
    const s = inner ? 0.15 + 0.8 * Math.sqrt(hash01(i, 5)) : 1;
    const sx = Math.sin(t);
    const x = 16 * sx * sx * sx;
    const y = 13 * Math.cos(t) - 5 * Math.cos(2 * t) - 2 * Math.cos(3 * t) - Math.cos(4 * t);
    out[i * 3] = x * k * s;
    out[i * 3 + 1] = (y + 3) * k * s;
    out[i * 3 + 2] = inner ? (hash01(i, 7) - 0.5) * w * 0.08 : 0;
  }
}

function ring(n: number, w: number, out: Float32Array): void {
  const R = w * 0.5;
  for (let i = 0; i < n; i++) {
    const band = i % 3;
    const r = band === 0 ? R : band === 1 ? R * 0.82 : R * (0.35 + 0.1 * hash01(i, 11));
    const a = (i / n) * Math.PI * 2 * (band === 2 ? 1 : 3) + band * 0.4;
    out[i * 3] = Math.cos(a) * r;
    out[i * 3 + 1] = Math.sin(a) * r;
    out[i * 3 + 2] = band === 2 ? Math.sin(a * 3) * w * 0.05 : 0;
  }
}

function galaxy(n: number, w: number, out: Float32Array): void {
  const R = w * 0.5;
  const core = Math.floor(n * 0.16);
  for (let i = 0; i < n; i++) {
    if (i < core) {
      const r = R * 0.16 * Math.sqrt(hash01(i, 13));
      const a = hash01(i, 17) * Math.PI * 2;
      out[i * 3] = Math.cos(a) * r;
      out[i * 3 + 1] = Math.sin(a) * r;
      out[i * 3 + 2] = (hash01(i, 19) - 0.5) * R * 0.12;
      continue;
    }
    const u = (i - core) / Math.max(1, n - core);
    const arm = i % 2;
    const r = R * (0.12 + 0.88 * u);
    const a = arm * Math.PI + u * Math.PI * 3.2 + (hash01(i, 23) - 0.5) * 0.5 * (1 - u * 0.4);
    const j = (hash01(i, 29) - 0.5) * R * 0.08;
    out[i * 3] = Math.cos(a) * r + j;
    out[i * 3 + 1] = Math.sin(a) * r + j;
    out[i * 3 + 2] = (hash01(i, 31) - 0.5) * R * 0.05;
  }
}

function wall(n: number, w: number, out: Float32Array): void {
  const cols = Math.max(2, Math.round(Math.sqrt(n * 2)));
  const rows = Math.max(1, Math.ceil(n / cols));
  const h = w * 0.5;
  for (let i = 0; i < n; i++) {
    const c = i % cols;
    const r = Math.floor(i / cols);
    out[i * 3] = (c / (cols - 1) - 0.5) * w;
    out[i * 3 + 1] = (0.5 - r / Math.max(1, rows - 1)) * h;
    out[i * 3 + 2] = 0;
  }
}

function sphere(n: number, w: number, out: Float32Array): void {
  const R = w * 0.4;
  const ga = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < n; i++) {
    const y = 1 - (i / Math.max(1, n - 1)) * 2;
    const r = Math.sqrt(Math.max(0, 1 - y * y));
    const a = i * ga;
    out[i * 3] = Math.cos(a) * r * R;
    out[i * 3 + 1] = y * R;
    out[i * 3 + 2] = Math.sin(a) * r * R;
  }
}

/** The finale arrow: a long shaft pointing at +x with a head (the Hive orients it at the tower). */
function arrow(n: number, w: number, out: Float32Array): void {
  const shaft = Math.floor(n * 0.6);
  const L = w * 0.6;
  for (let i = 0; i < n; i++) {
    if (i < shaft) {
      out[i * 3] = (i / shaft - 0.5) * L;
      out[i * 3 + 1] = (hash01(i, 37) - 0.5) * w * 0.03;
      out[i * 3 + 2] = (hash01(i, 41) - 0.5) * w * 0.03;
    } else {
      const u = (i - shaft) / Math.max(1, n - shaft);
      const side = i % 2 ? 1 : -1;
      out[i * 3] = L * 0.5 - u * w * 0.12;
      out[i * 3 + 1] = side * u * w * 0.1;
      out[i * 3 + 2] = 0;
    }
  }
}

const cellBuf: number[] = [];

/** Text in the block font. Returns the normalised word actually drawn ('' = nothing drawable → a heart instead). */
function text(word: string, n: number, w: number, out: Float32Array): string {
  const wd = normalizeWord(word, 12);
  const { cols, cells } = wordCells(wd, cellBuf);
  if (!cells) {
    heart(n, w, out);
    return '';
  }
  const cs = w / Math.max(5, cols);
  const h = cs * 7;
  for (let i = 0; i < n; i++) {
    const c = Math.floor((i * cells) / n);
    const cx = cellBuf[c * 2];
    const cy = cellBuf[c * 2 + 1];
    out[i * 3] = (cx + 0.15 + 0.7 * hash01(i, 43) - cols * 0.5) * cs;
    out[i * 3 + 1] = (3.5 - cy - 0.15 - 0.7 * hash01(i, 47)) * cs + h * 0.0;
    out[i * 3 + 2] = (hash01(i, 53) - 0.5) * cs * 0.3;
  }
  return wd;
}

/** Fill `out` (3 × n) with `shape` (text: `word`). Returns the label shown ('CRASH', 'heart'…). */
export function formation(shape: ShapeId, n: number, w: number, out: Float32Array, word = ''): string {
  switch (shape) {
    case 'heart': heart(n, w, out); return 'heart';
    case 'ring': ring(n, w, out); return 'ring';
    case 'galaxy': galaxy(n, w, out); return 'galaxy';
    case 'wall': wall(n, w, out); return 'wall';
    case 'sphere': sphere(n, w, out); return 'sphere';
    case 'arrow': arrow(n, w, out); return 'arrow';
    case 'text': {
      const t = text(word, n, w, out);
      return t ? `"${t}"` : 'heart';
    }
  }
}

/** Bounds of the first n points of a formation: out = [minX, maxX, minY, maxY, maxAbsZ]. */
export function formBounds(n: number, pts: Float32Array, out: Float32Array): Float32Array {
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, z = 0;
  for (let i = 0; i < n; i++) {
    const x = pts[i * 3], y = pts[i * 3 + 1], az = Math.abs(pts[i * 3 + 2]);
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
    if (az > z) z = az;
  }
  if (!(x1 >= x0)) x0 = x1 = y0 = y1 = 0;
  out[0] = x0; out[1] = x1; out[2] = y0; out[3] = y1; out[4] = z;
  return out;
}
