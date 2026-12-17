/**
 * T6-N12 · an original single-stroke font for `fuse write`: each glyph = strokes ('|'-separated polylines of x,y
 * points in a 0.6 × 1 em box, y up). A stroke starting with '*' is a dot: laid as a knot charge. Closed strokes (O, D,
 * 0, 8…) come back to their start: they become ring charges when they enclose enough ground.
 */
const GLYPHS: Record<string, string> = {
  A: '0,0 .3,1 .6,0|.12,.4 .48,.4',
  B: '0,0 0,1 .42,1 .56,.88 .56,.64 .42,.52 0,.52|.42,.52 .6,.4 .6,.12 .46,0 0,0',
  C: '.6,.85 .45,1 .15,1 0,.8 0,.2 .15,0 .45,0 .6,.15',
  D: '0,0 0,1 .35,1 .6,.75 .6,.25 .35,0 0,0',
  E: '.6,1 0,1 0,0 .6,0|0,.52 .45,.52',
  F: '.6,1 0,1 0,0|0,.52 .45,.52',
  G: '.6,.85 .45,1 .15,1 0,.8 0,.2 .15,0 .45,0 .6,.15 .6,.45 .32,.45',
  H: '0,1 0,0|.6,1 .6,0|0,.52 .6,.52',
  I: '.1,1 .5,1|.3,1 .3,0|.1,0 .5,0',
  J: '.6,1 .6,.2 .45,0 .15,0 0,.2',
  K: '0,1 0,0|.6,1 0,.45 .6,0',
  L: '0,1 0,0 .6,0',
  M: '0,0 0,1 .3,.45 .6,1 .6,0',
  N: '0,0 0,1 .6,0 .6,1',
  O: '.3,1 .1,.92 0,.7 0,.3 .1,.08 .3,0 .5,.08 .6,.3 .6,.7 .5,.92 .3,1',
  P: '0,0 0,1 .45,1 .6,.85 .6,.62 .45,.48 0,.48',
  Q: '.3,1 .1,.92 0,.7 0,.3 .1,.08 .3,0 .5,.08 .6,.3 .6,.7 .5,.92 .3,1|.38,.22 .65,-.05',
  R: '0,0 0,1 .45,1 .6,.85 .6,.62 .45,.48 0,.48|.3,.48 .6,0',
  S: '.6,.85 .45,1 .15,1 0,.85 0,.65 .15,.52 .45,.48 .6,.35 .6,.15 .45,0 .15,0 0,.15',
  T: '0,1 .6,1|.3,1 .3,0',
  U: '0,1 0,.2 .15,0 .45,0 .6,.2 .6,1',
  V: '0,1 .3,0 .6,1',
  W: '0,1 .15,0 .3,.6 .45,0 .6,1',
  X: '0,1 .6,0|.6,1 0,0',
  Y: '0,1 .3,.5 .6,1|.3,.5 .3,0',
  Z: '0,1 .6,1 0,0 .6,0',
  '0': '.3,1 .08,.9 0,.6 0,.4 .08,.1 .3,0 .52,.1 .6,.4 .6,.6 .52,.9 .3,1|.1,.2 .5,.8',
  '1': '.12,.8 .3,1 .3,0|.1,0 .5,0',
  '2': '0,.8 .15,1 .45,1 .6,.8 .6,.6 0,0 .6,0',
  '3': '0,.9 .15,1 .45,1 .6,.85 .6,.65 .45,.52 .2,.52|.45,.52 .6,.38 .6,.15 .45,0 .15,0 0,.1',
  '4': '.45,0 .45,1 0,.3 .6,.3',
  '5': '.6,1 0,1 0,.55 .4,.58 .6,.42 .6,.15 .45,0 .1,0 0,.1',
  '6': '.55,.95 .4,1 .15,1 0,.8 0,.2 .15,0 .45,0 .6,.15 .6,.4 .45,.55 .15,.55 0,.4',
  '7': '0,1 .6,1 .2,0',
  '8': '.3,.52 .08,.65 .05,.85 .2,1 .4,1 .55,.85 .52,.65 .3,.52 .05,.38 0,.15 .15,0 .45,0 .6,.15 .55,.38 .3,.52',
  '9': '.6,.6 .45,.45 .15,.45 0,.6 0,.85 .15,1 .45,1 .6,.85 .6,.2 .45,0 .15,0 .05,.05',
  '!': '.3,1 .3,.3|*.3,.1 .3,0',
  '?': '0,.8 .15,1 .45,1 .6,.85 .6,.65 .3,.45 .3,.3|*.3,.1 .3,0',
  '.': '*.3,.1 .3,0',
  '-': '.1,.5 .5,.5',
};

/** Glyph advance (em) and the space width. */
export const ADVANCE = 0.85;

export interface Stroke {
  /** Flat x, y pairs in em. */
  pts: number[];
  knot: boolean;
}

const cache = new Map<string, Stroke[]>();

/** The strokes of a character (upper-cased; unknown = none). */
export function glyph(ch: string): Stroke[] {
  const c = ch.toUpperCase();
  const hit = cache.get(c);
  if (hit) return hit;
  const src = GLYPHS[c];
  const out: Stroke[] = [];
  if (src) {
    for (let s of src.split('|')) {
      const knot = s.startsWith('*');
      if (knot) s = s.slice(1);
      const pts: number[] = [];
      for (const p of s.trim().split(/\s+/)) {
        const [x, y] = p.split(',').map(Number);
        if (Number.isFinite(x) && Number.isFinite(y)) pts.push(x, y);
      }
      if (pts.length >= 4) out.push({ pts, knot });
    }
  }
  cache.set(c, out);
  return out;
}

/** Stroke length of a text in em (for spacing budgets). */
export function textLength(text: string): number {
  let L = 0;
  for (const ch of text) {
    for (const s of glyph(ch)) {
      for (let i = 2; i < s.pts.length; i += 2) L += Math.sqrt((s.pts[i] - s.pts[i - 2]) ** 2 + (s.pts[i + 1] - s.pts[i - 1]) ** 2);
    }
  }
  return L;
}
