/**
 * Shared formation module (Y11 jumbo formation; SH04 carrier launches and Y14's air show may reuse it): pure slot
 * tables. A slot is an offset in the LEADER's frame: r = metres to its right, u = up, b = back (behind it). Slot 0 is
 * always the leader (0, 0, 0). No THREE, no ctx: worker-safe, deterministic.
 */

export type FormationShape = 'line' | 'v' | 'wall' | 'column' | 'diamond';
export const FORMATION_SHAPES: readonly FormationShape[] = ['wall', 'v', 'line', 'column', 'diamond'];

export const SHAPE_LABEL: Record<FormationShape, string> = {
  wall: 'Wall (5 wide)',
  v: 'Giant V',
  line: 'Line abreast',
  column: 'Column',
  diamond: 'Diamond',
};

export interface Slot {
  r: number;
  u: number;
  b: number;
}

/** Shape word → shape (aliases the video maker may type). */
export function shapeOf(w: string): FormationShape | null {
  switch (w) {
    case 'line':
    case 'abreast':
    case 'lineabreast':
      return 'line';
    case 'v':
    case 'vee':
    case 'chevron':
      return 'v';
    case 'wall':
    case 'grid':
    case 'box':
      return 'wall';
    case 'column':
    case 'trail':
    case 'file':
      return 'column';
    case 'diamond':
      return 'diamond';
  }
  return null;
}

/**
 * The slots of `n` planes in `shape`: `lat` m between neighbours side by side, `depth` m between rows. Rows of the
 * wall and the diamond step UP (`rise` m per row) so a head-on lens sees every jet (a wall in the sky, not a queue).
 */
export function formationSlots(shape: FormationShape, n: number, lat: number, depth: number, rise = 0): Slot[] {
  const out: Slot[] = [];
  n = Math.max(1, Math.floor(n));
  switch (shape) {
    case 'line':
      for (let k = 0; k < n; k++) {
        const side = k === 0 ? 0 : k % 2 ? 1 : -1;
        out.push({ r: side * Math.ceil(k / 2) * lat, u: 0, b: 0 });
      }
      break;
    case 'v': {
      // arms swept 35° back from the wing line
      const t = Math.tan((35 * Math.PI) / 180);
      for (let k = 0; k < n; k++) {
        const side = k === 0 ? 0 : k % 2 ? 1 : -1;
        const i = Math.ceil(k / 2);
        out.push({ r: side * i * lat, u: i * rise * 0.25, b: i * lat * t });
      }
      break;
    }
    case 'wall': {
      const cols = Math.min(5, n);
      // the front row's centre is the leader; columns fill centre-out (0, +1, −1, +2, −2)
      for (let k = 0; k < n; k++) {
        const row = Math.floor(k / cols);
        const c = k % cols;
        const side = c === 0 ? 0 : c % 2 ? 1 : -1;
        out.push({ r: side * Math.ceil(c / 2) * lat, u: row * rise, b: row * depth });
      }
      break;
    }
    case 'column':
      for (let k = 0; k < n; k++) out.push({ r: 0, u: -k * 6, b: k * depth });
      break;
    case 'diamond': {
      // row widths 1, 2, …, m, m, …, 2, 1 (the smallest m with m(m+1) ≥ n); rows staggered half a slot
      let m = 1;
      while (m * (m + 1) < n) m++;
      const widths: number[] = [];
      for (let w = 1; w <= m; w++) widths.push(w);
      for (let w = m; w >= 1; w--) widths.push(w);
      let k = 0;
      for (let row = 0; row < widths.length && k < n; row++) {
        const w = widths[row];
        // centre-out inside the row
        for (let c = 0; c < w && k < n; c++, k++) {
          out.push({ r: (c - (w - 1) / 2) * lat, u: row * rise * 0.5, b: row * depth * 0.75 });
        }
      }
      // the apex is the leader (row 0 has one plane at r 0)
      break;
    }
  }
  return out;
}

/** Widest lateral offset and deepest back offset of a slot table (aim spreads, cameras). */
export function slotExtent(slots: readonly Slot[]): { r: number; b: number; u: number } {
  let r = 0, b = 0, u = 0;
  for (const s of slots) {
    r = Math.max(r, Math.abs(s.r));
    b = Math.max(b, s.b);
    u = Math.max(u, Math.abs(s.u));
  }
  return { r, b, u };
}
