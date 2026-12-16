#!/usr/bin/env node
/**
 * nogc · per-call allocation sites in src, by owner lane, and a safe codemod (T1, ASK-T8-mxpxvlfy, Z02 rule
 * "no per-frame allocations"). Every site below allocates garbage on EVERY call in V8:
 *  - `Math.hypot(a, b[, c])`: a FixedDoubleArray for the arguments + a boxed result (~40 B) and ~19× slower than
 *    sqrt; TurboFan never inlines it. AUTO: → `len2(a, b)` / `len3(a, b, c)` (src/core/math.ts; same evaluation
 *    order, args untouched). Manual: other arities, spreads.
 *  - `x.clearUpdateRanges(); x.addUpdateRange(s, c)`: a `{ start, count }` per call + a new backing store per frame
 *    (three's clear sets length = 0). AUTO: → `setUpdateRange(x, c, s)`; a lone `x.addUpdateRange(s, c)` →
 *    `addUpdateRange(x, s, c)` (src/core/nogc.ts, pooled; x = a plain member chain). Manual: casts / calls as x.
 *  - Rapier getters without a target: `body.translation()` / `linvel()` / `angvel()` / `rotation()` /
 *    `nextTranslation()` / `nextRotation()` = a new object per call. MANUAL (pass a module-level temp:
 *    `body.translation(_v)`), listed with the enclosing method; "per-frame" = update / step / tick / frame / sync…
 *
 *   node scripts/perf/nogc.mjs                         per-lane table (counts)
 *   node scripts/perf/nogc.mjs --list [--lane T5] [--manual]   every site: file:line kind (method)
 *   node scripts/perf/nogc.mjs --fix --mine | --lane T5 | <file|dir>…   rewrite the AUTO sites (+ imports), then
 *                                                      run `npm run typecheck`
 *   node scripts/perf/nogc.mjs --json
 * land.mjs calls `sweepLane()` on the landing lane's own files before its typecheck (reverted if it breaks it).
 */
import { readFileSync, writeFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, resolve, dirname, relative, posix } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { loadOwners } from '../lib/owners.mjs';

// ───────────────────────────── lexer: blank comments, strings, regex and template text ─────────────────────────────

const KW_BEFORE_REGEX = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await']);
const isIdent = (c) => (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c === '_' || c === '$';

/**
 * Same length as `s`; comments, string / template-text contents and regex literals are spaces (newlines kept), so
 * every index maps 1:1 to the source and code-only regexes can run on it. `${…}` expressions stay code.
 */
export function mask(s) {
  const out = s.split('');
  const n = s.length;
  const blank = (a, b) => {
    for (let k = a; k < b && k < n; k++) if (out[k] !== '\n' && out[k] !== '\r') out[k] = ' ';
  };
  const stack = []; // one entry per open template literal: -1 = in its text, ≥ 0 = in a ${ } with that brace depth
  let prevSig = '';
  let prevWord = '';
  let i = 0;
  while (i < n) {
    const c = s[i];
    const top = stack.length ? stack[stack.length - 1] : null;
    if (top === -1) {
      if (c === '\\') {
        blank(i, i + 2);
        i += 2;
      } else if (c === '`') {
        stack.pop();
        prevSig = '`';
        prevWord = '';
        i++;
      } else if (c === '$' && s[i + 1] === '{') {
        stack[stack.length - 1] = 0;
        prevSig = '{';
        prevWord = '';
        i += 2;
      } else {
        blank(i, i + 1);
        i++;
      }
      continue;
    }
    if (c === '/' && s[i + 1] === '/') {
      const e = s.indexOf('\n', i);
      const end = e < 0 ? n : e;
      blank(i, end);
      i = end;
      continue;
    }
    if (c === '/' && s[i + 1] === '*') {
      const e = s.indexOf('*/', i + 2);
      const end = e < 0 ? n : e + 2;
      blank(i, end);
      i = end;
      continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < n && s[j] !== c && s[j] !== '\n') j += s[j] === '\\' ? 2 : 1;
      blank(i + 1, j);
      i = j + 1;
      prevSig = c;
      prevWord = '';
      continue;
    }
    if (c === '`') {
      stack.push(-1);
      i++;
      continue;
    }
    if (c === '/' && (prevSig === '' || '(,=:[!&|?{};+-*%<>~^'.includes(prevSig) || KW_BEFORE_REGEX.has(prevWord))) {
      let j = i + 1;
      let cls = false;
      while (j < n && s[j] !== '\n') {
        if (s[j] === '\\') {
          j += 2;
          continue;
        }
        if (s[j] === '[') cls = true;
        else if (s[j] === ']') cls = false;
        else if (s[j] === '/' && !cls) break;
        j++;
      }
      j++;
      while (j < n && isIdent(s[j])) j++;
      blank(i, j);
      i = j;
      prevSig = 'a';
      prevWord = '';
      continue;
    }
    if (c === '{' && top !== null) stack[stack.length - 1]++;
    else if (c === '}' && top !== null) {
      if (top === 0) {
        stack[stack.length - 1] = -1; // back to the template's text
        i++;
        continue;
      }
      stack[stack.length - 1]--;
    }
    if (isIdent(c)) {
      let j = i + 1;
      while (j < n && isIdent(s[j])) j++;
      prevWord = s.slice(i, j);
      prevSig = 'a';
      i = j;
      continue;
    }
    if (c !== ' ' && c !== '\t' && c !== '\n' && c !== '\r') {
      prevSig = c;
      prevWord = '';
    }
    i++;
  }
  return out.join('');
}

/** From the index of an opening `(` in the mask: { close, commas } (top-level commas), or null when unbalanced. */
function callArgs(m, open) {
  let depth = 0;
  const commas = [];
  for (let i = open; i < m.length; i++) {
    const c = m[i];
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') {
      depth--;
      if (depth === 0) return c === ')' ? { close: i, commas } : null;
      if (depth < 0) return null;
    } else if (c === ',' && depth === 1) commas.push(i);
  }
  return null;
}

/** Argument source texts of a call (trimmed), or null. A trailing comma does not count as an argument. */
function argTexts(s, m, open) {
  const a = callArgs(m, open);
  if (!a) return null;
  const cuts = [open, ...a.commas, a.close];
  const out = [];
  for (let k = 0; k + 1 < cuts.length; k++) out.push({ text: s.slice(cuts[k] + 1, cuts[k + 1]).trim(), mask: m.slice(cuts[k] + 1, cuts[k + 1]).trim() });
  if (out.length && out[out.length - 1].mask === '') out.pop();
  if (out.length === 1 && out[0].mask === '') out.pop();
  return { args: out, close: a.close };
}

const lineOf = (s, idx) => {
  let n = 1;
  for (let i = s.indexOf('\n'); i >= 0 && i < idx; i = s.indexOf('\n', i + 1)) n++;
  return n;
};

// enclosing method / function of a line (for the per-frame guess): nearest less-indented header above it
const HEADER = /^\s*(?:(?:export|default|public|private|protected|static|async|override|readonly|get|set)\s+)*(?:function\s*\*?\s*)?([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\(|^\s*(?:(?:export|public|private|protected|static|readonly)\s+)*(?:const|let|var)?\s*([A-Za-z_$][\w$]*)\s*[:=][^=]*=>|^\s*(?:(?:public|private|protected|static|readonly)\s+)*([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\(/;
const NOT_NAMES = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'with', 'function', 'new', 'await', 'typeof']);
const HOT = /^(update|fixedUpdate|postStep|preStep|step|tick|frame|uiUpdate|render|sync|simulate|integrate|animate|advance|follow|drive|fly|poll|onFrame|loop|run)|Update$|Step$|Tick$|Frame$|Sync$/i;
function enclosing(lines, li) {
  const ind = (l) => l.length - l.trimStart().length;
  let want = ind(lines[li]);
  for (let k = li - 1; k >= 0; k--) {
    const l = lines[k];
    if (!l.trim() || ind(l) >= want) continue;
    want = ind(l);
    const h = HEADER.exec(l);
    const name = h && (h[1] || h[2] || h[3]);
    if (name && !NOT_NAMES.has(name)) return name;
    if (want === 0) break;
  }
  return '';
}

// ───────────────────────────── scan + fix one file ─────────────────────────────

const RAPIER_GET = /\.(translation|linvel|angvel|rotation|nextTranslation|nextRotation)\s*\(\s*\)/g;
// a plain member chain (no calls / casts): `a`, `this.x.y`, `m.instanceColor!`
const CHAIN = String.raw`((?:[A-Za-z_$][\w$]*)(?:!?\.[A-Za-z_$][\w$]*)*!?)`;
const PAIR = new RegExp(String.raw`(?<![\w$.\])])${CHAIN}\.clearUpdateRanges\(\s*\)\s*;(\s*)\1\.addUpdateRange\(`, 'g');
const ADD = new RegExp(String.raw`(?<![\w$.\])])${CHAIN}\.addUpdateRange\(`, 'g');
const ADD_ANY = /\.addUpdateRange\s*\(/g;
const HYPOT = /(?<![\w$.])Math\s*\.\s*hypot\s*\(/g;

/**
 * Scan (and with `fix`, rewrite) one file. `rel` = repo-relative posix path (for import specifiers).
 * Returns { text, changed, auto: { hypot, ranges }, manual: [{ kind, line, method, hot, what }] }.
 */
export function processFile(text, rel, { fix = false } = {}) {
  const res = { text, changed: false, auto: { hypot: 0, ranges: 0 }, manual: [], sites: [] };
  if (!/Math\s*\.\s*hypot|UpdateRange|\.(translation|linvel|angvel|rotation|nextTranslation|nextRotation)\s*\(\s*\)/.test(text)) return res;
  const m = mask(text);
  const lines = text.split('\n');
  const edits = []; // { start, end, render: (names) => string, kind }
  const site = (kind, idx, auto, what) => {
    const line = lineOf(text, idx);
    const method = enclosing(lines, line - 1);
    const rec = { kind, line, method, hot: HOT.test(method), auto, what };
    res.sites.push(rec);
    if (!auto) res.manual.push(rec);
  };

  // Math.hypot
  for (const h of m.matchAll(HYPOT)) {
    const open = h.index + h[0].length - 1;
    const a = argTexts(text, m, open);
    const n = a ? a.args.length : -1;
    const ok = a && (n === 2 || n === 3) && !a.args.some((x) => x.mask.startsWith('...'));
    site('hypot', h.index, !!ok, ok ? `len${n}` : `Math.hypot with ${n < 0 ? '?' : n} args`);
    if (ok) edits.push({ start: h.index, end: open, need: n === 2 ? 'len2' : 'len3', render: (L) => L[n === 2 ? 'len2' : 'len3'] });
  }
  // clearUpdateRanges(); addUpdateRange(s, c) pairs on the same plain chain
  const pairAdds = new Set();
  for (const p of m.matchAll(PAIR)) {
    const x = text.slice(p.index, p.index + p[1].length);
    const open = p.index + p[0].length - 1;
    // only whitespace between the two statements in the SOURCE (the mask blanks comments: they would be deleted)
    if (!/^[\w$.!]+\.clearUpdateRanges\(\s*\)\s*;\s*[\w$.!]+\.addUpdateRange\($/.test(text.slice(p.index, open + 1))) continue;
    const a = argTexts(text, m, open);
    if (!a || a.args.length !== 2 || a.args.some((q) => q.mask.startsWith('...'))) continue;
    pairAdds.add(open);
    const [st, cnt] = a.args.map((q) => q.text);
    site('range', p.index, true, 'setUpdateRange');
    edits.push({ start: p.index, end: a.close + 1, need: 'setUpdateRange', render: (L) => `${L.setUpdateRange}(${x}, ${cnt}${st === '0' ? '' : `, ${st}`})` });
  }
  // lone addUpdateRange
  const loneOk = new Set();
  for (const p of m.matchAll(ADD)) {
    const open = p.index + p[0].length - 1;
    if (pairAdds.has(open)) continue;
    const a = argTexts(text, m, open);
    if (!a || a.args.length !== 2 || a.args.some((q) => q.mask.startsWith('...'))) continue;
    loneOk.add(open);
    const x = text.slice(p.index, p.index + p[1].length);
    site('range', p.index, true, 'addUpdateRange');
    edits.push({ start: p.index, end: open + 1, need: 'addUpdateRange', render: (L) => `${L.addUpdateRange}(${x}, ` });
  }
  for (const p of m.matchAll(ADD_ANY)) {
    const open = p.index + p[0].length - 1;
    if (!pairAdds.has(open) && !loneOk.has(open)) site('range', p.index, false, '.addUpdateRange on a cast / call result');
  }
  // Rapier getters without a target (manual)
  for (const g of m.matchAll(RAPIER_GET)) site('rapier', g.index, false, `.${g[1]}() without a target`);

  // overlapping edits (a hypot inside a pair's arguments): keep the inner ones, drop the outer
  edits.sort((a, b) => a.start - b.start);
  const keep = [];
  for (const e of edits) {
    const inner = edits.some((o) => o !== e && o.start >= e.start && o.end <= e.end && (o.start > e.start || o.end < e.end));
    if (!inner) keep.push(e);
  }
  res.auto.hypot = keep.filter((e) => e.need === 'len2' || e.need === 'len3').length;
  res.auto.ranges = keep.length - res.auto.hypot;
  if (!fix || !keep.length) return res;

  // ── names + imports ──
  const FROM = { len2: 'src/core/math', len3: 'src/core/math', setUpdateRange: 'src/core/nogc', addUpdateRange: 'src/core/nogc' };
  const SAME = { 'src/core/math': ['src/core/math', 'src/npc/nogc'], 'src/core/nogc': ['src/core/nogc', 'src/npc/nogc'] };
  const dir = posix.dirname(rel);
  const resolveSpec = (spec) => (spec.startsWith('.') ? posix.normalize(posix.join(dir, spec)).replace(/\.(ts|js)$/, '') : spec);
  const imports = []; // { start, end, type, names: [{ name, local }], spec, mod, braceClose }
  const IMP = /\bimport\b/g;
  for (const im of m.matchAll(IMP)) {
    const st = im.index;
    if (st > 0 && m[st - 1] !== '\n' && !/^\s*$/.test(m.slice(m.lastIndexOf('\n', st - 1) + 1, st))) continue; // statement start only
    const rest = /^import\b[^'"]*?(['"])([^'"\n]*)\1[ \t]*;?/.exec(text.slice(st));
    if (!rest || /^import\s*[(.]/.test(text.slice(st, st + 12))) continue;
    const decl = rest[0];
    const type = /^import\s+type\b/.test(decl);
    const b = decl.indexOf('{');
    const names = [];
    let braceClose = -1;
    if (b >= 0 && decl.indexOf('}') > b) {
      braceClose = st + decl.indexOf('}');
      for (const part of decl.slice(b + 1, decl.indexOf('}')).split(',')) {
        const t = part.trim().replace(/^type\s+/, '');
        if (!t) continue;
        const mm = /^([\w$]+)(?:\s+as\s+([\w$]+))?$/.exec(t);
        if (mm) names.push({ name: mm[1], local: mm[2] ?? mm[1], typeOnly: /^type\s/.test(part.trim()) });
      }
    }
    imports.push({ start: st, end: st + decl.length, type, names, spec: rest[2], mod: resolveSpec(rest[2]), braceClose });
  }
  const codeIdents = new Set();
  for (const w of m.matchAll(/(?<![\w$.])[A-Za-z_$][\w$]*/g)) codeIdents.add(w[0]);
  const L = {};
  const add = new Map(); // module → [spec text]
  for (const need of new Set(keep.map((e) => e.need))) {
    const mod = FROM[need];
    let local = null;
    for (const im of imports) {
      if (im.type || !SAME[mod].includes(im.mod)) continue;
      const hit = im.names.find((x) => x.name === need && !x.typeOnly);
      if (hit) local = hit.local;
    }
    if (!local) {
      const alias = 'nogc' + need[0].toUpperCase() + need.slice(1);
      if (!codeIdents.has(need)) local = need;
      else if (!codeIdents.has(alias)) local = alias;
      else return { ...res, manual: res.manual.concat(keep.map((e) => ({ kind: 'name', line: lineOf(text, e.start), method: '', hot: false, auto: false, what: `${need} and ${alias} both taken` }))) };
      if (!add.has(mod)) add.set(mod, []);
      add.get(mod).push(local === need ? need : `${need} as ${local}`);
    }
    L[need] = local;
  }
  const all = keep.map((e) => ({ start: e.start, end: e.end, text: e.render(L) }));
  const lastImport = imports.length ? imports.reduce((a, b) => (b.end > a.end ? b : a)) : null;
  for (const [mod, specs] of add) {
    const target = imports.find((im) => !im.type && im.mod === mod && im.braceClose >= 0);
    if (target) {
      // into the existing `import { … } from '<mod>'`: before the `}` (keeps a trailing comma / multi-line layout)
      const inner = text.slice(text.lastIndexOf('{', target.braceClose) + 1, target.braceClose);
      const multi = inner.includes('\n');
      const trailing = /,\s*$/.test(inner);
      if (!inner.trim()) all.push({ start: target.braceClose, end: target.braceClose, text: ` ${specs.join(', ')} ` });
      else if (multi) {
        const indent = (/\n([ \t]*)\S[^\n]*\s*$/.exec(inner) || [, '  '])[1];
        const at = target.braceClose - (inner.length - inner.trimEnd().length);
        all.push({ start: at, end: at, text: (trailing ? '' : ',') + specs.map((x) => `\n${indent}${x},`).join('').replace(/,$/, trailing ? ',' : '') });
      } else {
        const at = target.braceClose - (inner.length - inner.trimEnd().length);
        all.push({ start: at, end: at, text: (trailing ? ' ' : ', ') + specs.join(', ') });
      }
    } else {
      let spec = posix.relative(dir, mod);
      if (!spec.startsWith('.')) spec = './' + spec;
      const line = `import { ${specs.join(', ')} } from '${spec}';`;
      if (lastImport) all.push({ start: lastImport.end, end: lastImport.end, text: '\n' + line });
      else {
        // no imports: after a leading comment block, else at the top
        const lead = /^(?:\s*(?:\/\/[^\n]*|\/\*[\s\S]*?\*\/))*\s*/.exec(text)[0];
        all.push({ start: lead.length, end: lead.length, text: line + '\n' + (lead.length ? '' : '\n') });
      }
    }
  }
  all.sort((a, b) => b.start - a.start || b.end - a.end);
  let out = text;
  for (const e of all) out = out.slice(0, e.start) + e.text + out.slice(e.end);
  res.text = out;
  res.changed = out !== text;
  return res;
}

// ───────────────────────────── tree walk, owners, sweep ─────────────────────────────

const walk = (d, out = []) => {
  for (const f of readdirSync(d)) {
    const p = join(d, f);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (f.endsWith('.ts') && !f.endsWith('.d.ts')) out.push(p);
  }
  return out;
};
const relOf = (root, p) => relative(root, p).replace(/\\/g, '/');
const srcFiles = (root) => walk(join(root, 'src')).map((p) => relOf(root, p)).filter((r) => !r.includes('/_template/'));

/**
 * land.mjs: rewrite the AUTO sites in every src file `lane` owns (scripts/lib/owners.mjs: creator lane, else
 * SPEC-PART4 §3). Writes the files; returns { files, hypot, ranges, manual: { hypot, ranges, rapier, rapierHot } }.
 */
export function sweepLane(root, lane) {
  const own = loadOwners(root, { branchLane: lane });
  const out = { files: [], hypot: 0, ranges: 0, manual: { hypot: 0, ranges: 0, rapier: 0, rapierHot: 0 } };
  for (const rel of srcFiles(root)) {
    if (own.owner(rel) !== lane) continue;
    const p = join(root, rel);
    const text = readFileSync(p, 'utf8');
    const r = processFile(text, rel, { fix: true });
    for (const x of r.manual) {
      if (x.kind === 'rapier') (out.manual.rapier++, x.hot && out.manual.rapierHot++);
      else if (x.kind === 'hypot') out.manual.hypot++;
      else if (x.kind === 'range') out.manual.ranges++;
    }
    if (!r.changed) continue;
    writeFileSync(p, r.text);
    out.files.push(rel);
    out.hypot += r.auto.hypot;
    out.ranges += r.auto.ranges;
  }
  return out;
}

// ───────────────────────────── CLI ─────────────────────────────

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const args = process.argv.slice(2);
  const flag = (n) => args.includes('--' + n);
  const opt = (n) => (args.indexOf('--' + n) >= 0 ? args[args.indexOf('--' + n) + 1] : null);
  const paths = args.filter((a, i) => !a.startsWith('--') && !(i > 0 && args[i - 1] === '--lane'));
  let lane = opt('lane');
  if (flag('mine')) {
    const b = spawnSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: root, encoding: 'utf8' }).stdout.trim();
    lane = /^lane\/(T\d)$/.exec(b)?.[1] ?? null;
    if (!lane) {
      console.log(`--mine: not on a lane/Tn branch (${b})`);
      process.exit(2);
    }
  }
  const own = loadOwners(root, lane ? { branchLane: lane } : {});
  let files = srcFiles(root);
  if (paths.length) {
    const want = paths.map((p) => relOf(root, resolve(p)));
    files = files.filter((f) => want.some((w) => f === w || f.startsWith(w.replace(/\/$/, '') + '/')));
  }
  if (lane) files = files.filter((f) => own.owner(f) === lane);
  if (flag('fix') && !lane && !paths.length) {
    console.log('--fix needs --mine, --lane Tn or paths: only rewrite files your lane owns (land.mjs sweeps each lane at its land).');
    process.exit(2);
  }
  const rows = new Map(); // lane → counts
  const list = [];
  let changedFiles = 0;
  for (const rel of files) {
    const text = readFileSync(join(root, rel), 'utf8');
    const r = processFile(text, rel, { fix: flag('fix') });
    if (!r.sites.length) continue;
    const ln = own.owner(rel) ?? '—';
    const row = rows.get(ln) ?? { hypotAuto: 0, hypotManual: 0, rangeAuto: 0, rangeManual: 0, rapier: 0, rapierHot: 0, files: 0 };
    row.files++;
    for (const x of r.sites) {
      if (x.kind === 'hypot') x.auto ? row.hypotAuto++ : row.hypotManual++;
      else if (x.kind === 'range') x.auto ? row.rangeAuto++ : row.rangeManual++;
      else if (x.kind === 'rapier') (row.rapier++, x.hot && row.rapierHot++);
      if (!flag('manual') || !x.auto) list.push({ lane: ln, file: rel, ...x });
    }
    rows.set(ln, row);
    if (flag('fix') && r.changed) {
      writeFileSync(join(root, rel), r.text);
      changedFiles++;
      console.log(`  fixed ${rel}: ${r.auto.hypot} hypot, ${r.auto.ranges} ranges`);
    }
  }
  if (flag('json')) {
    console.log(JSON.stringify({ rows: Object.fromEntries(rows), sites: list }, null, 1));
    process.exit(0);
  }
  if (flag('list')) {
    for (const x of list.sort((a, b) => a.lane.localeCompare(b.lane) || a.file.localeCompare(b.file) || a.line - b.line)) {
      console.log(`${x.lane}  ${x.file}:${x.line}  ${x.kind.padEnd(6)} ${x.auto ? 'auto  ' : 'MANUAL'}  ${x.what}${x.method ? `  (in ${x.method}${x.hot ? ', per-frame' : ''})` : ''}`);
    }
  }
  const tot = { hypotAuto: 0, hypotManual: 0, rangeAuto: 0, rangeManual: 0, rapier: 0, rapierHot: 0, files: 0 };
  console.log(`nogc · per-call allocation sites in src${lane ? ` (${lane}'s files)` : ''}: auto = rewritten by --fix / at the lane's next land`);
  console.log('lane  files  hypot auto/manual  ranges auto/manual  rapier getters (per-frame)');
  for (const [ln, r] of [...rows].sort((a, b) => a[0].localeCompare(b[0]))) {
    for (const k in tot) tot[k] += r[k];
    console.log(`${ln.padEnd(4)}  ${String(r.files).padStart(5)}  ${`${r.hypotAuto} / ${r.hypotManual}`.padStart(17)}  ${`${r.rangeAuto} / ${r.rangeManual}`.padStart(18)}  ${String(r.rapier).padStart(5)} (${r.rapierHot})`);
  }
  console.log(`all   ${String(tot.files).padStart(5)}  ${`${tot.hypotAuto} / ${tot.hypotManual}`.padStart(17)}  ${`${tot.rangeAuto} / ${tot.rangeManual}`.padStart(18)}  ${String(tot.rapier).padStart(5)} (${tot.rapierHot})`);
  if (flag('fix')) console.log(`${changedFiles} files rewritten: now run npm run typecheck`);
}
