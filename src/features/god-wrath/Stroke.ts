import type * as THREE from 'three';
import { glyphRows, normalizeWord } from '../god-crowdbrush/font';

/**
 * T2-N01 · Strokes: ABSOLUTE polylines (x, z interleaved, Float64) with their cumulative arc length, the power that
 * runs along them, its width and speed, and when (s after the unleash) its front starts. Pure maths, no scene access.
 */

export type PowerId = 'rift' | 'fire' | 'lightning' | 'meteors' | 'tornado' | 'force' | 'sinkholes' | 'airstrike';

export interface PowerDef {
  id: PowerId;
  label: string;
  icon: string;
  /** Ribbon colour. */
  color: number;
  /** Width range / default (m). */
  minW: number;
  maxW: number;
  defW: number;
  /** One-line "what happens". */
  blurb: string;
}

export const POWERS: readonly PowerDef[] = [
  { id: 'rift', label: 'Rift', icon: '🌋', color: 0xff7a2a, minW: 6, maxW: 60, defW: 24, blurb: 'the ground tears open along the line' },
  { id: 'fire', label: 'Firewall', icon: '🔥', color: 0xff3b2a, minW: 4, maxW: 40, defW: 16, blurb: 'a wall of fire races down it' },
  { id: 'lightning', label: 'Lightning fence', icon: '⚡', color: 0x6ff0ff, minW: 10, maxW: 10, defW: 10, blurb: 'bolts walk the line, arcs between them' },
  { id: 'meteors', label: 'Meteor stitch', icon: '☄️', color: 0xffcf4a, minW: 10, maxW: 80, defW: 30, blurb: 'meteors stitch it like a sewing machine' },
  { id: 'tornado', label: 'Tornado path', icon: '🌪️', color: 0xb9c2cc, minW: 10, maxW: 60, defW: 30, blurb: 'a tornado follows the exact path' },
  { id: 'force', label: 'Force wall', icon: '💨', color: 0xf4f8ff, minW: 8, maxW: 60, defW: 24, blurb: 'a wall of force sweeps everything aside' },
  { id: 'sinkholes', label: 'Sinkholes', icon: '🕳️', color: 0x9a6a3e, minW: 10, maxW: 40, defW: 24, blurb: 'the ground caves in, hole after hole' },
  { id: 'airstrike', label: 'Airstrike', icon: '🎯', color: 0xff2a3a, minW: 20, maxW: 20, defW: 20, blurb: 'artillery walks the line' },
];

export const POWER_IDS = POWERS.map((p) => p.id);
export const powerDef = (id: PowerId): PowerDef => POWERS.find((p) => p.id === id) ?? POWERS[0];
const ALIASES: Record<string, PowerId> = {
  rift: 'rift', fault: 'rift', crack: 'rift', quake: 'rift', trench: 'rift',
  fire: 'fire', firewall: 'fire', flames: 'fire', burn: 'fire',
  lightning: 'lightning', bolt: 'lightning', bolts: 'lightning', fence: 'lightning', zap: 'lightning',
  meteors: 'meteors', meteor: 'meteors', stitch: 'meteors', rocks: 'meteors',
  tornado: 'tornado', twister: 'tornado', tornadoes: 'tornado',
  force: 'force', wall: 'force', forcewall: 'force', broom: 'force', push: 'force',
  sinkholes: 'sinkholes', sinkhole: 'sinkholes', holes: 'sinkholes', sink: 'sinkholes',
  airstrike: 'airstrike', artillery: 'airstrike', strike: 'airstrike', barrage: 'airstrike',
};
export function parsePower(w: string | undefined): PowerId | null {
  if (!w) return null;
  const n = Number(w);
  if (Number.isInteger(n) && n >= 1 && n <= POWERS.length) return POWERS[n - 1].id;
  return ALIASES[w.toLowerCase()] ?? null;
}

export interface Stroke {
  id: number;
  power: PowerId;
  width: number;
  speed: number;
  /** ABSOLUTE x, z pairs (≥ 1 point). */
  pts: Float64Array;
  /** Cumulative length at each point (cum[0] = 0). */
  cum: Float64Array;
  n: number;
  len: number;
  /** Seconds after the unleash when the front starts (set at unleash). */
  delay: number;
  /** Strokes with the same group id were added together (a word, a ring): undo removes the group. */
  group: number;
  /** A word's letters (label) or ''. */
  word: string;
}

let nextId = 1;

/** Douglas–Peucker on an (x, z) list: indices kept → a new list. */
export function simplify(p: readonly number[], eps: number): number[] {
  const n = p.length >> 1;
  if (n <= 2 || eps <= 0) return p.slice();
  const keep = new Uint8Array(n);
  keep[0] = keep[n - 1] = 1;
  const stack: number[] = [0, n - 1];
  while (stack.length) {
    const b = stack.pop()!;
    const a = stack.pop()!;
    const ax = p[a * 2];
    const az = p[a * 2 + 1];
    const dx = p[b * 2] - ax;
    const dz = p[b * 2 + 1] - az;
    const l2 = dx * dx + dz * dz;
    let best = -1;
    let bd = eps * eps;
    for (let i = a + 1; i < b; i++) {
      const px = p[i * 2] - ax;
      const pz = p[i * 2 + 1] - az;
      let d2: number;
      if (l2 < 1e-9) d2 = px * px + pz * pz;
      else {
        const t = Math.max(0, Math.min(1, (px * dx + pz * dz) / l2));
        const ex = px - dx * t;
        const ez = pz - dz * t;
        d2 = ex * ex + ez * ez;
      }
      if (d2 > bd) {
        bd = d2;
        best = i;
      }
    }
    if (best > 0) {
      keep[best] = 1;
      stack.push(a, best, best, b);
    }
  }
  const out: number[] = [];
  for (let i = 0; i < n; i++) if (keep[i]) out.push(p[i * 2], p[i * 2 + 1]);
  return out;
}

/** Length of an (x, z) list. */
export function polyLength(p: readonly number[] | Float64Array): number {
  let l = 0;
  for (let i = 2; i + 1 < p.length; i += 2) l += Math.sqrt((p[i] - p[i - 2]) ** 2 + (p[i + 1] - p[i - 1]) ** 2);
  return l;
}

/** Cut an (x, z) list to `max` metres. */
export function trimTo(p: number[], max: number): number[] {
  let l = 0;
  for (let i = 2; i + 1 < p.length; i += 2) {
    const d = Math.sqrt((p[i] - p[i - 2]) ** 2 + (p[i + 1] - p[i - 1]) ** 2);
    if (l + d > max) {
      const f = d > 1e-6 ? (max - l) / d : 0;
      const out = p.slice(0, i);
      out.push(p[i - 2] + (p[i] - p[i - 2]) * f, p[i - 1] + (p[i + 1] - p[i - 1]) * f);
      return out;
    }
    l += d;
  }
  return p;
}

/** A stroke from ABSOLUTE (x, z) points (already simplified). */
export function makeStroke(p: readonly number[], power: PowerId, width: number, speed: number, group: number, word = ''): Stroke {
  const n = Math.max(1, p.length >> 1);
  const pts = new Float64Array(n * 2);
  for (let i = 0; i < n * 2; i++) pts[i] = p[i] ?? 0;
  const cum = new Float64Array(n);
  for (let i = 1; i < n; i++) cum[i] = cum[i - 1] + Math.sqrt((pts[i * 2] - pts[i * 2 - 2]) ** 2 + (pts[i * 2 + 1] - pts[i * 2 - 1]) ** 2);
  return { id: nextId++, power, width, speed, pts, cum, n, len: cum[n - 1], delay: 0, group, word };
}

/**
 * Point at arc length s (clamped) → out.x/z ABSOLUTE (y untouched), unit tangent → tan (x/z). `hint` = the segment
 * index to start the search from (fronts advance monotonically): returns the segment used.
 */
export function evalAt(st: Stroke, s: number, out: THREE.Vector3, tan: THREE.Vector3 | null, hint = 0): number {
  const n = st.n;
  const p = st.pts;
  if (n === 1) {
    out.x = p[0];
    out.z = p[1];
    if (tan) tan.set(0, 0, 1);
    return 0;
  }
  const c = st.cum;
  s = Math.max(0, Math.min(st.len, s));
  let i = Math.max(0, Math.min(n - 2, hint));
  if (c[i] > s) i = 0;
  while (i < n - 2 && c[i + 1] < s) i++;
  const seg = c[i + 1] - c[i];
  const f = seg > 1e-9 ? (s - c[i]) / seg : 0;
  const dx = p[i * 2 + 2] - p[i * 2];
  const dz = p[i * 2 + 3] - p[i * 2 + 1];
  out.x = p[i * 2] + dx * f;
  out.z = p[i * 2 + 1] + dz * f;
  if (tan) {
    const l = Math.sqrt(dx * dx + dz * dz) || 1;
    tan.set(dx / l, 0, dz / l);
  }
  return i;
}

// ─────────────────────────────── shapes ───────────────────────────────

/** A ring (ABSOLUTE centre, radius m), counter-clockwise from the side facing `startYaw`. */
export function ringPoints(cx: number, cz: number, r: number, startYaw = 0): number[] {
  const n = Math.max(12, Math.min(96, Math.round((2 * Math.PI * r) / 12)));
  const out: number[] = [];
  for (let i = 0; i <= n; i++) {
    const a = startYaw + (i / n) * Math.PI * 2;
    out.push(cx + Math.sin(a) * r, cz + Math.cos(a) * r);
  }
  return out;
}

/** A spiral from radius r0 in to ~0 around (cx, cz) (the tornado's ring-of-fire finale). */
export function spiralPoints(cx: number, cz: number, r0: number, turns = 1.5, startYaw = 0): number[] {
  const n = Math.max(24, Math.round(turns * 48));
  const out: number[] = [];
  for (let i = 0; i <= n; i++) {
    const k = i / n;
    const a = startYaw + k * turns * Math.PI * 2;
    const r = r0 * (1 - k * 0.92);
    out.push(cx + Math.sin(a) * r, cz + Math.cos(a) * r);
  }
  return out;
}

/**
 * A word as glyph strokes (G05's 5 × 7 font): straight runs of lit cells (rows, columns, clean diagonals; lone
 * cells = a dot). ABSOLUTE, laid out for a reader at `yaw` (the reader looks along yaw: letters run to the reader's
 * right, the tops of the letters are away from the reader), centred on (cx, cz), letter height `h` m.
 * Returns one (x, z) list per stroke, in writing order (letter by letter).
 */
export function wordStrokes(word: string, cx: number, cz: number, h: number, yaw: number): { text: string; strokes: number[][] } {
  const text = normalizeWord(word, 14);
  const cell = h / 7;
  const fx = Math.sin(yaw);
  const fz = Math.cos(yaw);
  const rx = -Math.cos(yaw);
  const rz = Math.sin(yaw);
  const glyphs = [...text];
  const cols = glyphs.length * 6 - 1;
  const strokes: number[][] = [];
  // cell (col, row) → ABSOLUTE point (cell centre)
  const at = (col: number, row: number, out: number[]) => {
    const u = (col + 0.5 - cols / 2) * cell;
    const v = (3 - row) * cell; // row 0 = top = away from the reader
    out.push(cx + rx * u + fx * v, cz + rz * u + fz * v);
  };
  let col0 = 0;
  for (const ch of glyphs) {
    const g = glyphRows(ch);
    if (g) {
      const lit = (c: number, r: number) => c >= 0 && c < 5 && r >= 0 && r < 7 && g[r][c];
      const used = new Uint8Array(35);
      // columns (vertical runs ≥ 2), then rows, then diagonals
      for (let c = 0; c < 5; c++) {
        let r = 0;
        while (r < 7) {
          if (!lit(c, r)) {
            r++;
            continue;
          }
          let e = r;
          while (lit(c, e + 1)) e++;
          if (e > r) {
            const s: number[] = [];
            at(col0 + c, r, s);
            at(col0 + c, e, s);
            strokes.push(s);
            for (let k = r; k <= e; k++) used[k * 5 + c] = 1;
          }
          r = e + 1;
        }
      }
      for (let r = 0; r < 7; r++) {
        let c = 0;
        while (c < 5) {
          if (!lit(c, r)) {
            c++;
            continue;
          }
          let e = c;
          while (lit(e + 1, r)) e++;
          if (e > c) {
            const s: number[] = [];
            at(col0 + c, r, s);
            at(col0 + e, r, s);
            strokes.push(s);
            for (let k = c; k <= e; k++) used[r * 5 + k] = 1;
          }
          c = e + 1;
        }
      }
      // diagonals: a step (c, r) → (c + 1, r + d) whose two corner cells are both dark
      const diagOk = (c: number, r: number, d: number) => lit(c, r) && lit(c + 1, r + d) && !lit(c + 1, r) && !lit(c, r + d);
      for (const d of [1, -1]) {
        for (let r = 0; r < 7; r++) {
          for (let c = 0; c < 4; c++) {
            if (!diagOk(c, r, d) || diagOk(c - 1, r - d, d)) continue; // start of a run only
            let k = 0;
            while (diagOk(c + k, r + k * d, d)) k++;
            const s: number[] = [];
            at(col0 + c, r, s);
            at(col0 + c + k, r + k * d, s);
            strokes.push(s);
            for (let q = 0; q <= k; q++) used[(r + q * d) * 5 + c + q] = 1;
          }
        }
      }
      // lone cells: a dot
      for (let r = 0; r < 7; r++) for (let c = 0; c < 5; c++) if (lit(c, r) && !used[r * 5 + c]) {
        const s: number[] = [];
        at(col0 + c, r, s);
        strokes.push(s);
      }
    }
    col0 += 6;
  }
  return { text, strokes };
}
