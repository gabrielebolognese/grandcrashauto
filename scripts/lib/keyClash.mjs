/**
 * TODO-NOTES (T1) · static twin of Input.findClash: which registered actions share a key in the same player mode.
 * Input reports it on the boot overlay and ignores the second registration (that action is dead); this finds it in the
 * source. Input: [[file, text], …]. Keys / modes that aren't literals or a const array of the same file are skipped.
 */
const STR = /(['"`])([^'"`]+)\1/g;
const strings = (s) => [...s.matchAll(STR)].map((m) => m[2]);

/** End of the argument list that starts at i (strings and comments skipped). */
function callEnd(s, i) {
  let depth = 1;
  let q = null;
  for (; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === '\\') i++;
      else if (c === q) q = null;
    } else if (c === '"' || c === "'" || c === '`') q = c;
    else if (c === '/' && (s[i + 1] === '/' || s[i + 1] === '*')) {
      const e = s[i + 1] === '/' ? s.indexOf('\n', i) : s.indexOf('*/', i + 2) + 1;
      i = e <= 0 ? s.length : e;
    } else if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return i;
  }
  return s.length;
}

/** `name: [...]`, `name: 'all'` or `name: CONST` (a const array / 'all' in the same file). null = not readable. */
function listOf(call, name, text) {
  const m = new RegExp(`\\b${name}:\\s*(?:\\[([^\\]]*)\\]|'(all)'|([A-Za-z_]\\w*))`).exec(call);
  if (!m) return undefined;
  if (m[2]) return 'all';
  if (m[1] !== undefined) return /\.\.\.|\b[a-z]\w*\b(?=\s*(,|$))/.test(m[1].replace(STR, '')) ? null : strings(m[1]);
  const c = new RegExp(`\\bconst\\s+${m[3]}\\b[^=\\n]*=\\s*(?:\\[([^\\]]*)\\]|'(all)')`).exec(text);
  return c ? (c[2] ? 'all' : strings(c[1])) : null;
}

const generic = (m) => m !== 'car' && m !== 'plane';
/** A mode both sets have, or null. 'generic' = every mode but car and plane. */
function meets(a, b) {
  if (a === 'generic') return b === 'all' ? 'the part-4 modes' : b === 'generic' ? 'the part-4 modes' : b.find(generic) ?? null;
  if (b === 'generic') return meets(b, a);
  if (a === 'all') return b === 'all' ? 'every mode' : b[0] ?? null;
  if (b === 'all') return a[0] ?? null;
  return a.find((m) => b.includes(m)) ?? null;
}

export function keyClashes(texts) {
  const acts = [];
  let skipped = 0;
  const input = texts.find(([f]) => f === 'src/core/Input.ts')?.[1] ?? '';
  const move = strings(/const MOVE = \[([^\]]*)\]/.exec(input)?.[1] ?? '');
  for (const m of input.matchAll(/^\s*core\('([^']+)', '(?:[^'\\]|\\.)*', (?:\[([^\]]*)\]|MOVE), (?:'(all)'|(GENERIC)|\[([^\]]*)\])/gm)) {
    acts.push({ id: `core's ${m[1]}`, file: 'src/core/Input.ts', core: true, keys: m[2] === undefined ? move : strings(m[2]), modes: m[3] ? 'all' : m[4] ? 'generic' : strings(m[5]) });
  }
  for (const [file, s] of texts) {
    if (file === 'src/core/Input.ts') continue;
    for (const m of s.matchAll(/\bregisterAction\(\s*/g)) {
      const open = m.index + m[0].length;
      const call = s.slice(open, callEnd(s, open));
      if (!call.includes('{')) continue; // a wrapper passing its arguments on
      const keys = listOf(call, 'keys', s);
      if (keys === undefined) continue; // pad / touch only
      const modes = listOf(call, 'modes', s);
      if (!keys || !modes || !keys.length) {
        skipped++;
        continue;
      }
      acts.push({ id: call.slice(0, call.indexOf(',')).trim().replace(/^['"`]|['"`]$/g, ''), file, keys, modes });
    }
  }
  const clashes = [];
  for (let i = 0; i < acts.length; i++) {
    for (let j = i + 1; j < acts.length; j++) {
      const a = acts[i];
      const b = acts[j];
      if (a.core && b.core) continue;
      const k = a.keys.find((x) => b.keys.includes(x));
      const mode = k && meets(a.modes, b.modes);
      if (mode) clashes.push(`${k} in ${mode}: "${a.id}" (${a.file}) and "${b.id}" (${b.file})`);
    }
  }
  return { clashes, read: acts.filter((a) => !a.core).length, core: acts.filter((a) => a.core).length, skipped };
}
