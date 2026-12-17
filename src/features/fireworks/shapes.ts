/**
 * Y10 · 2D point sets for shaped bursts (x, y pairs, roughly in [-1, 1], y up). Built once at module load: the burst
 * places them in the plane facing the camera.
 */

function heart(n: number): Float32Array {
  const out = new Float32Array(n * 2);
  for (let i = 0; i < n; i++) {
    const t = (i / n) * Math.PI * 2;
    const s = Math.sin(t);
    out[i * 2] = (16 * s * s * s) / 17;
    out[i * 2 + 1] = (13 * Math.cos(t) - 5 * Math.cos(2 * t) - 2 * Math.cos(3 * t) - Math.cos(4 * t)) / 17 + 0.12;
  }
  return out;
}

function smiley(): Float32Array {
  const pts: number[] = [];
  const face = 30;
  for (let i = 0; i < face; i++) {
    const a = (i / face) * Math.PI * 2;
    pts.push(Math.cos(a), Math.sin(a));
  }
  for (const ex of [-0.36, 0.36]) for (let k = 0; k < 4; k++) pts.push(ex + (k % 2 ? 0.05 : -0.05), 0.32 + (k < 2 ? 0.06 : -0.06));
  const smile = 12;
  for (let i = 0; i <= smile; i++) {
    const a = Math.PI * (1.18 + (0.64 * i) / smile);
    pts.push(Math.cos(a) * 0.58, Math.sin(a) * 0.58 + 0.04);
  }
  return new Float32Array(pts);
}

/** 5 × 7 bitmap letters (rows top → bottom), original glyphs. */
const GLYPHS: Record<string, string[]> = {
  G: ['.###.', '#...#', '#....', '#.###', '#...#', '#...#', '.###.'],
  C: ['.###.', '#...#', '#....', '#....', '#....', '#...#', '.###.'],
  A: ['.###.', '#...#', '#...#', '#####', '#...#', '#...#', '#...#'],
};

/** A word as points: letters 5 wide + 1.6 gap, centred, scaled so the height is 2 (y ∈ [-1, 1]). */
function word(text: string): Float32Array {
  const pts: number[] = [];
  const adv = 6.6;
  const w = text.length * adv - 1.6;
  for (let l = 0; l < text.length; l++) {
    const g = GLYPHS[text[l]];
    if (!g) continue;
    for (let r = 0; r < 7; r++)
      for (let c = 0; c < 5; c++) {
        if (g[r][c] !== '#') continue;
        pts.push((l * adv + c - w / 2 + 0.5) / 3.5, (3 - r) / 3.5);
      }
  }
  return new Float32Array(pts);
}

export const HEART = heart(48);
export const SMILEY = smiley();
export const SKY_WORD = word('GCA');
