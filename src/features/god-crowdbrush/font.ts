/**
 * G05 · A 5 × 7 block font for words spelled in people (text mode). Each glyph = 7 rows (top first) of 5 cells
 * ('#' = a person stands there). Uppercase letters, digits, a few marks and a heart (typed as <3 or ♥).
 */
const RAW: Record<string, string> = {
  A: '.###. #...# #...# ##### #...# #...# #...#',
  B: '####. #...# #...# ####. #...# #...# ####.',
  C: '.###. #...# #.... #.... #.... #...# .###.',
  D: '###.. #..#. #...# #...# #...# #..#. ###..',
  E: '##### #.... #.... ####. #.... #.... #####',
  F: '##### #.... #.... ####. #.... #.... #....',
  G: '.###. #...# #.... #.### #...# #...# .####',
  H: '#...# #...# #...# ##### #...# #...# #...#',
  I: '.###. ..#.. ..#.. ..#.. ..#.. ..#.. .###.',
  J: '..### ...#. ...#. ...#. ...#. #..#. .##..',
  K: '#...# #..#. #.#.. ##... #.#.. #..#. #...#',
  L: '#.... #.... #.... #.... #.... #.... #####',
  M: '#...# ##.## #.#.# #.#.# #...# #...# #...#',
  N: '#...# #...# ##..# #.#.# #..## #...# #...#',
  O: '.###. #...# #...# #...# #...# #...# .###.',
  P: '####. #...# #...# ####. #.... #.... #....',
  Q: '.###. #...# #...# #...# #.#.# #..#. .##.#',
  R: '####. #...# #...# ####. #.#.. #..#. #...#',
  S: '.#### #.... #.... .###. ....# ....# ####.',
  T: '##### ..#.. ..#.. ..#.. ..#.. ..#.. ..#..',
  U: '#...# #...# #...# #...# #...# #...# .###.',
  V: '#...# #...# #...# #...# #...# .#.#. ..#..',
  W: '#...# #...# #...# #.#.# #.#.# #.#.# .#.#.',
  X: '#...# #...# .#.#. ..#.. .#.#. #...# #...#',
  Y: '#...# #...# .#.#. ..#.. ..#.. ..#.. ..#..',
  Z: '##### ....# ...#. ..#.. .#... #.... #####',
  '0': '.###. #...# #..## #.#.# ##..# #...# .###.',
  '1': '..#.. .##.. ..#.. ..#.. ..#.. ..#.. .###.',
  '2': '.###. #...# ....# ...#. ..#.. .#... #####',
  '3': '##### ...#. ..#.. ...#. ....# #...# .###.',
  '4': '...#. ..##. .#.#. #..#. ##### ...#. ...#.',
  '5': '##### #.... ####. ....# ....# #...# .###.',
  '6': '..##. .#... #.... ####. #...# #...# .###.',
  '7': '##### ....# ...#. ..#.. .#... .#... .#...',
  '8': '.###. #...# #...# .###. #...# #...# .###.',
  '9': '.###. #...# #...# .#### ....# ...#. .##..',
  '!': '..#.. ..#.. ..#.. ..#.. ..#.. ..... ..#..',
  '?': '.###. #...# ....# ...#. ..#.. ..... ..#..',
  '.': '..... ..... ..... ..... ..... .##.. .##..',
  ',': '..... ..... ..... ..... .##.. ..#.. .#...',
  '-': '..... ..... ..... ##### ..... ..... .....',
  '+': '..... ..#.. ..#.. ##### ..#.. ..#.. .....',
  "'": '..#.. ..#.. .#... ..... ..... ..... .....',
  ':': '..... .##.. .##.. ..... .##.. .##.. .....',
  '♥': '..... .#.#. ##### ##### .###. ..#.. .....',
  ' ': '..... ..... ..... ..... ..... ..... .....',
};

/** glyph → 7 rows of 5 booleans (row 0 = top). */
const GLYPHS = new Map<string, boolean[][]>();
for (const [ch, s] of Object.entries(RAW)) GLYPHS.set(ch, s.split(' ').map((row) => [...row].map((c) => c === '#')));

/** The word as the font can draw it: uppercase, <3 → ♥, unknown characters dropped, at most `max` glyphs. */
export function normalizeWord(word: string, max: number): string {
  const w = word.replace(/<3/g, '♥').toUpperCase();
  let out = '';
  for (const ch of w) {
    if (!GLYPHS.has(ch)) continue;
    out += ch;
    if ([...out].length >= max) break;
  }
  return out.trim();
}

/** Lit cells of a word, left to right, glyph by glyph (col = absolute column, row 0 = top). Gap of one column. */
export function wordCells(word: string, out: number[]): { cols: number; cells: number } {
  out.length = 0;
  let col = 0;
  let first = true;
  for (const ch of word) {
    const g = GLYPHS.get(ch);
    if (!g) continue;
    if (!first) col += 1;
    first = false;
    // column-major inside a glyph (domino chains run down each stroke of a letter)
    for (let c = 0; c < 5; c++) for (let r = 0; r < 7; r++) if (g[r][c]) out.push(col + c, r);
    col += 5;
  }
  return { cols: col, cells: out.length / 2 };
}

/** A glyph's 7 rows of 5 cells (row 0 = top), or undefined (T2-N01's wrath words trace them as strokes). */
export function glyphRows(ch: string): readonly (readonly boolean[])[] | undefined {
  return GLYPHS.get(ch);
}
