import { Rng } from '../../core/rng';
import type { Formation } from './resolve';
import { len2 } from '../../core/math';

/**
 * G04 · Formation offsets (pure). Frame: `along` = metres along the formation heading (+ = away from you), `across` =
 * metres to the RIGHT of it. Every item also gets a facing offset (rad, relative to the heading): rings face their
 * centre. Writes into `out` (reused): [across0, along0, face0, across1, …].
 */
export interface LayoutOpts {
  formation: Formation;
  n: number;
  /** Item footprint (radius, m). */
  foot: number;
  /** spacing = foot × k */
  spacingK: number;
  ringMin: number;
  ringK: number;
  /** Minimum ring radius (ONCOMING rings close in from further out). */
  ringAtLeast?: number;
  scatterRadius: number;
  /** A line ACROSS the heading (a wall facing you: ONCOMING) instead of along it. */
  wall?: boolean;
  seed: number;
  sky?: boolean;
}

export interface LayoutResult {
  /** The formation actually used (auto resolved). */
  formation: Formation;
  /** Closest item to the formation centre along -heading (m, ≤ 0): front placement pushes the target beyond it. */
  minAlong: number;
  /** Radius of the formation (m). */
  radius: number;
}

export function layout(o: LayoutOpts, out: Float32Array): LayoutResult {
  const n = Math.max(1, o.n);
  const foot = Math.max(0.5, o.foot);
  const sp = foot * o.spacingK;
  let form: Formation = o.formation;
  if (form === 'auto') form = n === 1 ? 'grid' : o.sky ? 'scatter' : 'grid';
  let minAlong = 0;
  let radius = 0;
  const set = (i: number, across: number, along: number, face: number) => {
    out[i * 3] = across;
    out[i * 3 + 1] = along;
    out[i * 3 + 2] = face;
    if (along < minAlong) minAlong = along;
    const r = len2(across, along);
    if (r > radius) radius = r;
  };
  if (n === 1) {
    set(0, 0, 0, 0);
    return { formation: form, minAlong: -foot, radius: foot };
  }
  if (form === 'line') {
    for (let i = 0; i < n; i++) {
      const k = (i - (n - 1) / 2) * sp;
      if (o.wall) set(i, k, 0, 0);
      else set(i, 0, k, 0);
    }
  } else if (form === 'grid') {
    const cols = Math.ceil(Math.sqrt(n));
    const rows = Math.ceil(n / cols);
    for (let i = 0; i < n; i++) {
      const c = i % cols;
      const r = Math.floor(i / cols);
      // the last row is centred when it is not full
      const inRow = r === rows - 1 ? n - r * cols : cols;
      set(i, (c - (inRow - 1) / 2) * sp, (r - (rows - 1) / 2) * sp, 0);
    }
  } else if (form === 'ring') {
    const R = Math.max(o.ringMin, n * foot * o.ringK, foot * 2 + 4, o.ringAtLeast ?? 0);
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2;
      const across = Math.sin(a) * R;
      const along = -Math.cos(a) * R; // item 0 on your side of the centre
      // face the centre: the heading points along +along, the item at (across, along) looks back at (0, 0)
      set(i, across, along, Math.atan2(across, along) + Math.PI);
    }
  } else {
    // scatter: seeded, in a disc, with a soft minimum distance (12 tries per item)
    const R = Math.max(o.scatterRadius, Math.sqrt(n) * sp * 1.25);
    const rng = Rng.from(o.seed, n, 0x5ca7);
    const min2 = sp * 0.9 * (sp * 0.9);
    for (let i = 0; i < n; i++) {
      let bx = 0;
      let bz = 0;
      let bestD = -1;
      for (let t = 0; t < 12; t++) {
        const a = rng.next() * Math.PI * 2;
        const r = Math.sqrt(rng.next()) * R;
        const x = Math.sin(a) * r;
        const z = Math.cos(a) * r;
        let d = Infinity;
        for (let j = 0; j < i; j++) {
          const dx = out[j * 3] - x;
          const dz = out[j * 3 + 1] - z;
          const dd = dx * dx + dz * dz;
          if (dd < d) d = dd;
        }
        if (d > bestD) {
          bestD = d;
          bx = x;
          bz = z;
        }
        if (d >= min2) break;
      }
      set(i, bx, bz, (rng.next() - 0.5) * 0.8);
    }
  }
  return { formation: form, minAlong, radius };
}
