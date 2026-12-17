/**
 * T8-N09 · formation shapes: N slots (x, z pairs, metres, centred) in a horizontal plane + the link graph (slot
 * adjacency). Pure, build-time only (allocations fine here).
 */
export type ShapeId = 'snowflake' | 'mandala' | 'heart' | 'star' | 'ring' | 'word';
export const SHAPES: readonly ShapeId[] = ['snowflake', 'mandala', 'heart', 'star', 'ring', 'word'];

type Poly = number[]; // x0, z0, x1, z1 … (open polyline; closed ones repeat the first point)

function polyLen(p: Poly): number {
  let L = 0;
  for (let i = 2; i < p.length; i += 2) L += Math.sqrt((p[i] - p[i - 2]) ** 2 + (p[i + 1] - p[i - 1]) ** 2);
  return L;
}

/** n points spread by arc length over several polylines (unit space). */
function sampleLines(lines: Poly[], n: number): Float32Array {
  const lens = lines.map(polyLen);
  const total = lens.reduce((a, b) => a + b, 0) || 1;
  const out = new Float32Array(n * 2);
  for (let i = 0; i < n; i++) {
    let s = ((i + 0.5) / n) * total;
    let li = 0;
    while (li < lines.length - 1 && s > lens[li]) s -= lens[li++];
    const p = lines[li];
    let x = p[0], z = p[1];
    for (let k = 2; k < p.length; k += 2) {
      const sl = Math.sqrt((p[k] - p[k - 2]) ** 2 + (p[k + 1] - p[k - 1]) ** 2);
      if (s <= sl || k === p.length - 2) {
        const t = sl > 0 ? Math.min(1, s / sl) : 0;
        x = p[k - 2] + (p[k] - p[k - 2]) * t;
        z = p[k - 1] + (p[k + 1] - p[k - 1]) * t;
        break;
      }
      s -= sl;
    }
    out[i * 2] = x;
    out[i * 2 + 1] = z;
  }
  return out;
}

/** Scale unit points so the line spacing is ≈ `spacing` (total length / n), capped to `size` across. */
function fit(pts: Float32Array, unitLen: number, n: number, spacing: number, size: number): Float32Array {
  let r = 0;
  for (let i = 0; i < pts.length; i += 2) r = Math.max(r, Math.sqrt(pts[i] ** 2 + pts[i + 1] ** 2));
  let s = (n * spacing) / Math.max(1e-3, unitLen);
  if (r * s * 2 > size) s = size / (2 * r);
  for (let i = 0; i < pts.length; i++) pts[i] *= s;
  return pts;
}

function circle(r: number, seg: number, phase = 0, cx = 0, cz = 0): Poly {
  const p: Poly = [];
  for (let i = 0; i <= seg; i++) {
    const a = phase + (i / seg) * Math.PI * 2;
    p.push(cx + Math.cos(a) * r, cz + Math.sin(a) * r);
  }
  return p;
}

function snowflake(): Poly[] {
  const L: Poly[] = [circle(0.16, 6, Math.PI / 6)];
  for (let k = 0; k < 6; k++) {
    const a = (k / 6) * Math.PI * 2;
    const c = Math.cos(a), s = Math.sin(a);
    const at = (r: number, side: number): [number, number] => [c * r - s * side, s * r + c * side];
    L.push([...at(0.16, 0), ...at(1, 0)]);
    for (const [r0, len] of [[0.42, 0.3], [0.7, 0.22]] as const) {
      const b = at(r0, 0);
      const t1 = at(r0 + len * 0.7, len * 0.7);
      const t2 = at(r0 + len * 0.7, -len * 0.7);
      L.push([b[0], b[1], t1[0], t1[1]], [b[0], b[1], t2[0], t2[1]]);
    }
  }
  return L;
}

function heart(): Poly[] {
  const outer: Poly = [];
  const inner: Poly = [];
  const seg = 120;
  for (let i = 0; i <= seg; i++) {
    const t = (i / seg) * Math.PI * 2;
    const s = Math.sin(t);
    const x = (16 * s * s * s) / 17;
    const z = -((13 * Math.cos(t) - 5 * Math.cos(2 * t) - 2 * Math.cos(3 * t) - Math.cos(4 * t)) / 17 + 0.1);
    outer.push(x, z);
    inner.push(x * 0.82, z * 0.82 - 0.03);
  }
  return [outer, inner];
}

function star(): Poly[] {
  const mk = (R: number, r: number): Poly => {
    const p: Poly = [];
    for (let i = 0; i <= 10; i++) {
      const a = -Math.PI / 2 + (i / 10) * Math.PI * 2;
      const rr = i % 2 ? r : R;
      p.push(Math.cos(a) * rr, Math.sin(a) * rr);
    }
    return p;
  };
  return [mk(1, 0.42), mk(0.8, 0.32)];
}

/** Concentric rings filled from the inside (mandala: phase offsets per ring) or only the outer 3 (ring). */
function rings(n: number, spacing: number, mode: 'mandala' | 'ring', size: number): Float32Array {
  const gap = spacing * 1.45;
  const out = new Float32Array(n * 2);
  if (mode === 'ring') {
    // 3 rings whose total length holds n at `spacing`
    const R = Math.min(size / 2, (n * spacing) / (2 * Math.PI * 3) + gap);
    const radii = [R, R - gap, R - 2 * gap];
    const lens = radii.map((r) => 2 * Math.PI * r);
    const tot = lens[0] + lens[1] + lens[2];
    let k = 0;
    for (let ri = 0; ri < 3; ri++) {
      const m = ri === 2 ? n - k : Math.round((n * lens[ri]) / tot);
      for (let i = 0; i < m && k < n; i++, k++) {
        const a = (i / m) * Math.PI * 2 + ri * 0.4;
        out[k * 2] = Math.cos(a) * radii[ri];
        out[k * 2 + 1] = Math.sin(a) * radii[ri];
      }
    }
    return out;
  }
  // mandala: a hub, then rings; every second ring in 6 petals (gaps) so the picture reads at distance
  let k = 0;
  out[0] = out[1] = 0;
  k = 1;
  for (let ring = 1; k < n; ring++) {
    const r = ring * gap;
    let m = Math.max(6, Math.floor((2 * Math.PI * r) / spacing));
    const petals = ring % 3 === 2;
    for (let i = 0; i < m && k < n; i++) {
      const u = i / m;
      if (petals && (u * 6) % 1 > 0.72) continue; // the gaps between petals
      const a = u * Math.PI * 2 + ring * 0.37;
      out[k * 2] = Math.cos(a) * r;
      out[k * 2 + 1] = Math.sin(a) * r;
      k++;
    }
    m = 0;
  }
  return out;
}

/** 5 × 7 bitmap glyphs (original pixel letters), rows top → bottom. */
const G: Record<string, string> = {
  A: '.###.#...##...#######...##...##...#', B: '####.#...##...#####.#...##...#####.', C: '.###.#...##....#....#....#...#.###.',
  D: '####.#...##...##...##...##...#####.', E: '######....#....####.#....#....#####', F: '######....#....####.#....#....#....',
  G: '.###.#...##....#.####...##...#.###.', H: '#...##...##...#######...##...##...#', I: '.###...#....#....#....#....#...###.',
  J: '..###...#....#....#....##...#.###..', K: '#...##..#.#.#..##...#.#..#..#.#...#', L: '#....#....#....#....#....#....#####',
  M: '#...###.###.#.##...##...##...##...#', N: '#...###..##.#.##..###...##...##...#', O: '.###.#...##...##...##...##...#.###.',
  P: '####.#...##...#####.#....#....#....', Q: '.###.#...##...##...##.#.##..#..##.#', R: '####.#...##...#####.#.#..#..#.#...#',
  S: '.####.....#.....###......#....####.', T: '#####..#....#....#....#....#....#..', U: '#...##...##...##...##...##...#.###.',
  V: '#...##...##...##...#.#.#..#.#...#..', W: '#...##...##...##.#.##.#.###.###...#', X: '#...##...#.#.#...#...#.#.#...##...#',
  Y: '#...##...#.#.#...#....#....#....#..', Z: '#####....#...#...#...#...#....#####', '0': '.###.#..###.#.###..##...##...#.###.',
  '1': '..#...##....#....#....#....#...###.', '2': '.###.#...#....#...#...#...#...#####', '3': '####.....#....#.###.....#....#####.',
  '4': '...#...##..#.#.#..#.#####...#....#.', '5': '######....####.....#....#....#####.', '6': '.###.#....#....####.#...##...#.###.',
  '7': '#####....#...#...#...#....#....#...', '8': '.###.#...##...#.###.#...##...#.###.', '9': '.###.#...##...#.####....#....#.###.',
  '♥': '.#.#.##########.###...###....#.....',
};

function wordPts(text: string, n: number, spacing: number, size: number): Float32Array {
  const chars = [...text.toUpperCase()].filter((c) => G[c] || c === ' ').slice(0, 8);
  if (!chars.length) chars.push('G', 'C', 'A');
  const cells: number[] = [];
  const adv = 6.5;
  const w = chars.length * adv - 1.5;
  chars.forEach((c, l) => {
    const g = G[c];
    if (!g) return;
    for (let r = 0; r < 7; r++)
      for (let col = 0; col < 5; col++) if (g[r * 5 + col] === '#') cells.push(l * adv + col - w / 2 + 0.5, r - 3);
  });
  const nc = cells.length / 2 || 1;
  let k = Math.max(1, Math.ceil(Math.sqrt(n / nc)));
  let cell = k * spacing;
  if (cell * w > size * 1.6) cell = (size * 1.6) / w;
  const sub = cell / k;
  const all: number[] = [];
  for (let i = 0; i < cells.length; i += 2)
    for (let a = 0; a < k; a++)
      for (let b = 0; b < k; b++) all.push(cells[i] * cell + (a - (k - 1) / 2) * sub, cells[i + 1] * cell + (b - (k - 1) / 2) * sub);
  const m = all.length / 2;
  const out = new Float32Array(n * 2);
  for (let i = 0; i < n; i++) {
    const j = Math.min(m - 1, Math.floor((i * m) / n));
    out[i * 2] = all[j * 2];
    out[i * 2 + 1] = all[j * 2 + 1];
  }
  k = 0;
  return out;
}

/** Exactly n slots of a shape (metres, centred, +x east, +z south). */
export function shapeSlots(shape: ShapeId, n: number, spacing: number, size: number, word = 'GCA'): Float32Array {
  switch (shape) {
    case 'mandala':
      return rings(n, spacing, 'mandala', size);
    case 'ring':
      return rings(n, spacing, 'ring', size);
    case 'word':
      return wordPts(word, n, spacing, size);
    default: {
      const lines = shape === 'heart' ? heart() : shape === 'star' ? star() : snowflake();
      const unit = lines.reduce((a, p) => a + polyLen(p), 0);
      return fit(sampleLines(lines, n), unit, n, spacing, size);
    }
  }
}

/** The second point of a two-point record. */
export function secondShape(s: ShapeId): ShapeId {
  return s === 'mandala' ? 'ring' : 'mandala';
}

/**
 * Links: each slot to its ≤ 4 nearest neighbours within `reach` (undirected, deduped). CSR adjacency for ripples.
 */
export interface LinkGraph {
  a: Uint16Array;
  b: Uint16Array;
  /** adjacency: start[i] .. start[i + 1] into `adj` (neighbour slot) / `edge` (link index). */
  start: Uint32Array;
  adj: Uint16Array;
  edge: Uint16Array;
}

export function buildLinks(pts: Float32Array, n: number, reach: number): LinkGraph {
  const near: number[][] = [];
  const r2 = reach * reach;
  for (let i = 0; i < n; i++) {
    const cand: [number, number][] = [];
    for (let j = 0; j < n; j++) {
      if (i === j) continue;
      const d = (pts[i * 2] - pts[j * 2]) ** 2 + (pts[i * 2 + 1] - pts[j * 2 + 1]) ** 2;
      if (d < r2) cand.push([d, j]);
    }
    cand.sort((x, y) => x[0] - y[0]);
    near.push(cand.slice(0, 4).map((c) => c[1]));
  }
  const A: number[] = [];
  const B: number[] = [];
  const seen = new Set<number>();
  for (let i = 0; i < n; i++)
    for (const j of near[i]) {
      const key = Math.min(i, j) * 65536 + Math.max(i, j);
      if (seen.has(key)) continue;
      seen.add(key);
      A.push(i);
      B.push(j);
    }
  const deg = new Uint32Array(n + 1);
  for (let e = 0; e < A.length; e++) {
    deg[A[e]]++;
    deg[B[e]]++;
  }
  const start = new Uint32Array(n + 1);
  for (let i = 0; i < n; i++) start[i + 1] = start[i] + deg[i];
  const fill = start.slice(0, n);
  const adj = new Uint16Array(A.length * 2);
  const edge = new Uint16Array(A.length * 2);
  for (let e = 0; e < A.length; e++) {
    adj[fill[A[e]]] = B[e];
    edge[fill[A[e]]++] = e;
    adj[fill[B[e]]] = A[e];
    edge[fill[B[e]]++] = e;
  }
  return { a: Uint16Array.from(A), b: Uint16Array.from(B), start, adj, edge };
}
