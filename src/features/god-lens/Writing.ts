/**
 * T2-N21 · "Burn-in": a tiny stroke font (4 × 6 grid, y up) so the lens can WRITE words in fire across the city.
 * layoutText() → flat [x, z, pen] triples (ABSOLUTE; pen 1 = this segment burns, 0 = travel with the pen up).
 */
type Stroke = number[]; // x0, y0, x1, y1, …
const O: Stroke = [1, 0, 0, 1, 0, 5, 1, 6, 3, 6, 4, 5, 4, 1, 3, 0, 1, 0];
const P: Stroke = [0, 0, 0, 6, 3, 6, 4, 5, 4, 4, 3, 3, 0, 3];
const DOT: Stroke = [2, 0.5, 2, 0];

export const FONT: Record<string, Stroke[]> = {
  A: [[0, 0, 0, 4, 2, 6, 4, 4, 4, 0], [0, 3, 4, 3]],
  B: [[0, 0, 0, 6, 3, 6, 4, 5, 4, 4, 3, 3, 0, 3], [3, 3, 4, 2, 4, 1, 3, 0, 0, 0]],
  C: [[4, 5, 3, 6, 1, 6, 0, 5, 0, 1, 1, 0, 3, 0, 4, 1]],
  D: [[0, 0, 0, 6, 2, 6, 4, 4, 4, 2, 2, 0, 0, 0]],
  E: [[4, 6, 0, 6, 0, 0, 4, 0], [0, 3, 3, 3]],
  F: [[4, 6, 0, 6, 0, 0], [0, 3, 3, 3]],
  G: [[4, 5, 3, 6, 1, 6, 0, 5, 0, 1, 1, 0, 3, 0, 4, 1, 4, 3, 2, 3]],
  H: [[0, 0, 0, 6], [4, 0, 4, 6], [0, 3, 4, 3]],
  I: [[1, 6, 3, 6], [2, 6, 2, 0], [1, 0, 3, 0]],
  J: [[4, 6, 4, 1, 3, 0, 1, 0, 0, 1]],
  K: [[0, 0, 0, 6], [4, 6, 0, 2], [1, 3, 4, 0]],
  L: [[0, 6, 0, 0, 4, 0]],
  M: [[0, 0, 0, 6, 2, 3, 4, 6, 4, 0]],
  N: [[0, 0, 0, 6, 4, 0, 4, 6]],
  O: [O],
  P: [P],
  Q: [O, [2, 2, 4, 0]],
  R: [P, [2, 3, 4, 0]],
  S: [[4, 5, 3, 6, 1, 6, 0, 5, 0, 4, 1, 3, 3, 3, 4, 2, 4, 1, 3, 0, 1, 0, 0, 1]],
  T: [[0, 6, 4, 6], [2, 6, 2, 0]],
  U: [[0, 6, 0, 1, 1, 0, 3, 0, 4, 1, 4, 6]],
  V: [[0, 6, 2, 0, 4, 6]],
  W: [[0, 6, 1, 0, 2, 3, 3, 0, 4, 6]],
  X: [[0, 0, 4, 6], [0, 6, 4, 0]],
  Y: [[0, 6, 2, 3, 4, 6], [2, 3, 2, 0]],
  Z: [[0, 6, 4, 6, 0, 0, 4, 0]],
  '0': [O, [0, 1, 4, 5]],
  '1': [[1, 5, 2, 6, 2, 0], [1, 0, 3, 0]],
  '2': [[0, 5, 1, 6, 3, 6, 4, 5, 4, 4, 0, 0, 4, 0]],
  '3': [[0, 5, 1, 6, 3, 6, 4, 5, 4, 4, 3, 3, 1, 3], [3, 3, 4, 2, 4, 1, 3, 0, 1, 0, 0, 1]],
  '4': [[3, 0, 3, 6, 0, 2, 4, 2]],
  '5': [[4, 6, 0, 6, 0, 3, 3, 3, 4, 2, 4, 1, 3, 0, 0, 0]],
  '6': [[4, 5, 3, 6, 1, 6, 0, 5, 0, 1, 1, 0, 3, 0, 4, 1, 4, 2, 3, 3, 0, 3]],
  '7': [[0, 6, 4, 6, 1, 0]],
  '8': [[1, 3, 0, 4, 0, 5, 1, 6, 3, 6, 4, 5, 4, 4, 3, 3, 1, 3, 0, 2, 0, 1, 1, 0, 3, 0, 4, 1, 4, 2, 3, 3]],
  '9': [[4, 3, 1, 3, 0, 4, 0, 5, 1, 6, 3, 6, 4, 5, 4, 1, 3, 0, 1, 0]],
  '!': [[2, 6, 2, 2], DOT],
  '-': [[1, 3, 3, 3]],
  '.': [DOT],
  '?': [[0, 5, 1, 6, 3, 6, 4, 5, 4, 4, 2, 3, 2, 2], DOT],
  '+': [[2, 1, 2, 5], [0, 3, 4, 3]],
  '*': [[2, 1, 2, 5], [0, 2, 4, 4], [0, 4, 4, 2]],
  '<': [[4, 5, 0, 3, 4, 1]],
  '>': [[0, 5, 4, 3, 0, 1]],
  '/': [[0, 0, 4, 6]],
  '#': [[1, 0, 1, 6], [3, 0, 3, 6], [0, 2, 4, 2], [0, 4, 4, 4]],
};

/**
 * Lay `text` (A–Z 0–9 ! - . ? + * < > / #, spaces) on the ground: centred on (cx, cz) ABSOLUTE, letters H m tall,
 * reading along (rx, rz) (unit, ground "right") with "up" = (fx, fz). Returns [x, z, pen] triples and the length burnt.
 */
export function layoutText(text: string, cx: number, cz: number, H: number, rx: number, rz: number, fx: number, fz: number): { pts: number[]; burn: number; chars: number } {
  const s = H / 6;
  const adv = 6 * s;
  const chars = [...text.toUpperCase()].slice(0, 24);
  const total = chars.length * adv - 2 * s;
  const x0 = -total / 2;
  const y0 = -H / 2;
  const pts: number[] = [];
  let burn = 0;
  let n = 0;
  chars.forEach((ch, k) => {
    const glyph = FONT[ch];
    if (!glyph) return;
    n++;
    for (const st of glyph) {
      for (let i = 0; i + 1 < st.length; i += 2) {
        const gx = x0 + k * adv + st[i] * s;
        const gy = y0 + st[i + 1] * s;
        const ax = cx + rx * gx + fx * gy;
        const az = cz + rz * gx + fz * gy;
        if (i > 0) {
          const L = pts.length;
          burn += Math.sqrt((ax - pts[L - 3]) ** 2 + (az - pts[L - 2]) ** 2);
        }
        pts.push(ax, az, i === 0 ? 0 : 1);
      }
    }
  });
  return { pts, burn, chars: n };
}
