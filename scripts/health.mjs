#!/usr/bin/env node
/**
 * Z11 · integration health (T1). The STATIC checks of a HEALTH-N task (no browser, a few seconds), and the full runs:
 *
 *   node scripts/health.mjs --static [--since <rev>]     (rev = the previous health run's main hash, e.g. e17a28f)
 *   node scripts/health.mjs --quick | --full | --step smoke,fuzz [--seed N]   (scripts/lib/healthRun.mjs: steps,
 *        more options, a repro line per failure, "no verdict" when the PC was too busy: see there;
 *        health/last.json + health/history.jsonl, docs/part4/OWNERS.json, the fuzz soak strip health/soak-strip.png)
 *
 * Checks (exit 1 when one FAILs; WARN lines are drift to note in docs/part4/HEALTH-LOG.md):
 *  - endpoint: "Endpoint version" = changelog head, v1..vN contiguous + newest first, §13 block = the fragments
 *    (public/endpoint/features/*.md, sorted, as land.mjs compiles them)
 *  - commands: every registerAgentCommand name / alias in src (not _template) appears in public/endpoint.md; no name or
 *    alias registered twice (a duplicate is a boot error on every load)
 *  - keys: two registered actions (or one and a core key) on the same key in the same mode = a boot error, and the
 *    second one is dead (scripts/lib/keyClash.mjs, TODO-NOTES: Digit0 was the shrapnel ride's and the Hive's recall)
 *  - registry: every src/features/<name> has ids, a Codex entry, an agent command or state, a fragment per id
 *  - since <rev>: shared files add-only (removed lines listed), new backdrop-filter, runtime lights, cross-lane edits
 *    = marked hooks ≤ 30 lines (scripts/ownership.mjs), feature CSS
 *    selectors without the feature's prefix, duplicate @keyframes names (whole tree)
 *  - contracts: `damage.restored` listeners / D01 `onRestore` hooks that ignore their argument (WARN: a partial
 *    restore near one chain site would rebuild the whole world, HEALTH-245); Rapier handles stored in int / float32
 *    typed arrays (FAIL: 0.21 handles are bit-cast f64s, an Int32Array / Float32Array makes every one 0, HEALTH-257)
 *  - nogc (ASK-T8-mxpxvlfy): per-call allocation sites left (scripts/perf/nogc.mjs; land.mjs sweeps the auto ones in
 *    the landing lane's files) + since <rev>: added lines with Math.hypot / addUpdateRange / a target-less Rapier getter
 * The smoke run (one per task) stays separate: node scripts/smoke.mjs --tag T1-healthN --mobile --seconds 3
 */
import { readFileSync as readRaw, readdirSync, statSync, existsSync } from 'node:fs';
import { join, resolve, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { keyClashes } from './lib/keyClash.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const opt = (n, d) => (args.indexOf('--' + n) >= 0 ? args[args.indexOf('--' + n) + 1] : d);
if (!args.includes('--static')) {
  // Z11: the full health run (typecheck, static, smoke, overlap, perf…; --full adds phone, scenarios, leak, hitch,
  // audit, bundle, load, fuzz): scripts/lib/healthRun.mjs
  if (args.includes('--quick') || args.includes('--full') || args.includes('--step')) {
    const { runHealth } = await import('./lib/healthRun.mjs');
    process.exit(await runHealth(root, args));
  }
  console.log('usage: node scripts/health.mjs --static [--since <rev>] | --quick | --full | --step <name>[,…] [--since <rev>] [--seed N]');
  process.exit(2);
}
const since = opt('since', null);
let fails = 0;
const ok = (m) => console.log('  ok    ' + m);
const warn = (m) => console.log('  WARN  ' + m);
const fail = (m) => (fails++, console.log('  FAIL  ' + m));
const rel = (p) => relative(root, p).replace(/\\/g, '/');
// HEALTH-1207: every rule walks the same tree: list each directory and read each file once per run
const dirCache = new Map();
const listDir = (d) => {
  let l = dirCache.get(d);
  if (!l) dirCache.set(d, (l = readdirSync(d, { withFileTypes: true }).map((e) => {
    const p = join(d, e.name);
    return { name: e.name, p, dir: e.isSymbolicLink() ? statSync(p).isDirectory() : e.isDirectory() };
  })));
  return l;
};
const walk = (d, re, out = []) => {
  for (const e of listDir(d)) {
    if (e.dir) walk(e.p, re, out);
    else if (re.test(e.name)) out.push(e.p);
  }
  return out;
};
const fileCache = new Map();
const readFileSync = (p, enc) => {
  let t = fileCache.get(p);
  if (t === undefined) fileCache.set(p, (t = readRaw(p, enc)));
  return t;
};
const git = (a) => spawnSync('git', a, { cwd: root, encoding: 'utf8', maxBuffer: 256 << 20 }).stdout || '';

// ── endpoint ──
console.log('endpoint');
const ep = readFileSync(join(root, 'public/endpoint.md'), 'utf8');
const ver = Number((/^Endpoint version:\s*(\d+)/m.exec(ep) || [])[1] || 0);
const clAt = ep.search(/^## Changelog/m);
const vs = clAt < 0 ? [] : [...ep.slice(clAt).matchAll(/^- \*\*v(\d+) · /gm)].map((m) => Number(m[1]));
if (vs[0] === ver) ok(`version ${ver} = changelog head`);
else fail(`version ${ver} but changelog head v${vs[0]}`);
const seen = new Set(vs);
const missing = [];
for (let v = 1; v <= ver; v++) if (!seen.has(v)) missing.push(v);
const dupes = vs.filter((v, i) => vs.indexOf(v) !== i);
const order = vs.some((v, i) => i > 0 && v >= vs[i - 1]);
if (!missing.length && !dupes.length && !order) ok(`changelog v1–v${ver} contiguous, newest first`);
else fail(`changelog: missing [${missing.join(',')}] dupes [${dupes.join(',')}]${order ? ' · not newest-first' : ''}`);
const fragDir = join(root, 'public/endpoint/features');
const fragFiles = existsSync(fragDir) ? readdirSync(fragDir).filter((f) => f.endsWith('.md')).sort() : [];
const body = fragFiles.map((f) => readFileSync(join(fragDir, f), 'utf8').trim()).filter(Boolean).join('\n\n');
const B = '<!-- features:begin -->';
const E = '<!-- features:end -->';
const cur = ep.includes(B) ? ep.slice(ep.indexOf(B) + B.length, ep.indexOf(E)).trim() : '';
if (cur === body.trim()) ok(`§13 = the ${fragFiles.length} fragments`);
else warn(`§13 differs from the ${fragFiles.length} fragments (fine if a fragment changed since the last land: land.mjs regenerates it)`);

// ── commands ──
console.log('commands');
const src = walk(join(root, 'src'), /\.tsx?$/).filter((p) => !p.includes('_template'));
const texts = src.map((p) => [rel(p), readFileSync(p, 'utf8')]);
const names = new Map();
// a name registered twice (command or alias, any feature) = a boot error on every load (registry.ts), unless a
// feature replaces core's fallback (src/game/coreCommands.ts) with `override: true`
const cmdDupes = [];
const CORE_CMDS = 'src/game/coreCommands.ts';
const put = (n, f, override) => {
  const prev = names.get(n);
  const coreSwap = prev && (prev.f.startsWith(CORE_CMDS) ? override : f.startsWith(CORE_CMDS) && prev.override);
  if (prev && !coreSwap && !f.includes('featureTest') && !prev.f.includes('featureTest')) cmdDupes.push(`"${n}": ${prev.f} and ${f}`);
  if (!prev || !f.startsWith(CORE_CMDS)) names.set(n, { f, override });
};
// end of a call's argument list (strings and comments skipped): the aliases / override of THIS call only
const callEnd = (s, i) => {
  let depth = 1;
  let q = null;
  for (; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === '\\') i++;
      else if (c === q) q = null;
    } else if (c === '"' || c === "'" || c === '`') q = c;
    else if (c === '/' && s[i + 1] === '/') i = s.indexOf('\n', i) < 0 ? s.length : s.indexOf('\n', i);
    else if (c === '/' && s[i + 1] === '*') i = s.indexOf('*/', i + 2) < 0 ? s.length : s.indexOf('*/', i + 2) + 1;
    else if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return i;
  }
  return s.length;
};
for (const [f, s] of texts) {
  const consts = new Map([...s.matchAll(/const\s+([A-Z_]+)\s*=\s*['"]([^'"]+)['"]/g)].map((m) => [m[1], m[2]]));
  for (const m of s.matchAll(/registerAgentCommand\(\s*(?:(['"`])([^'"`]+)\1|([A-Z_]+)\s*,)/g)) {
    const n = m[2] ?? consts.get(m[3]);
    const open = m.index + 'registerAgentCommand('.length;
    const call = s.slice(open, callEnd(s, open));
    const override = /\boverride:\s*true\b/.test(call);
    if (n) put(n, f, override);
    const a = /aliases:\s*\[([^\]]*)\]/.exec(call);
    if (a) for (const x of a[1].matchAll(/(['"`])([^'"`]+)\1/g)) put(x[2], f + ' (alias)', override);
  }
}
for (const d of cmdDupes) fail(`command name registered twice (boot error on every load): ${d}`);
// HEALTH-694: a name / alias equal to a built-in agent word (Agent.ts BUILTIN_COMMANDS) without override = boot error too
const agentSrc = texts.find(([f]) => f === 'src/agent/Agent.ts')?.[1] ?? '';
const builtinBlock = /const BUILTIN_COMMANDS = new Set\(\[([\s\S]*?)\]\)/.exec(agentSrc);
const builtins = new Set(builtinBlock ? [...builtinBlock[1].matchAll(/'([^']+)'/g)].map((m) => m[1]) : []);
if (!builtins.size) warn('built-in agent words not found in src/agent/Agent.ts (BUILTIN_COMMANDS): shadow check skipped');
const shadowed = [...names].filter(([n, { f, override }]) => builtins.has(n) && !override && !f.includes('featureTest'));
for (const [n, { f }] of shadowed) fail(`command "${n}" (${f}) is a built-in agent word without override: true (boot error on every load)`);
const docs = ep + '\n' + body; // fragments count: land.mjs compiles them into §13
// indexOf + a look at the neighbours (= /(^|[^\w.-])name([^\w-]|$)/m; ~900 regex scans of a 2 MB doc were the slow part)
const inDocs = (n) => {
  for (let i = docs.indexOf(n); i >= 0; i = docs.indexOf(n, i + 1))
    if ((i === 0 || /[^\w.-]/.test(docs[i - 1])) && (i + n.length >= docs.length || /[^\w-]/.test(docs[i + n.length]))) return true;
  return false;
};
const undoc = [...names].filter(([n, { f }]) => !/featureTest|z03Test/.test(f) && !inDocs(n));
if (!undoc.length) ok(`${names.size} registered command names / aliases all in endpoint.md`);
else for (const [n, { f }] of undoc) fail(`command "${n}" (${f}) is not in endpoint.md`);

// ── keys (registerAction) ──
console.log('keys');
const kc = keyClashes(texts);
for (const c of kc.clashes) fail(`key bound twice (boot error, the second action is dead): ${c}`);
if (!kc.clashes.length) ok(`${kc.read} registered actions with keys, no key bound twice in one mode${kc.skipped ? ` (${kc.skipped} with computed keys / modes not read)` : ''}`);

// ── registry (per feature folder) ──
console.log('registry');
const featRoot = join(root, 'src/features');
// Z11: a feature folder touched since <rev> that lacks its Codex / command / fragment FAILs (new breakage); older gaps WARN
const touched = new Set(since ? git(['diff', '--name-only', `${since}..HEAD`, '--', 'src/features']).split('\n').map((l) => l.split('/')[2]).filter(Boolean) : []);
for (const name of readdirSync(featRoot).filter((n) => !n.startsWith('_') && statSync(join(featRoot, n)).isDirectory())) {
  const t = walk(join(featRoot, name), /\.ts$/).map((p) => readFileSync(p, 'utf8')).join('\n');
  // deduped (a doc comment may quote the feature's own `ids: ['S01']` again)
  const ids = [...new Set([...t.matchAll(/ids:\s*\[([^\]]*)\]/g)].flatMap((m) => [...m[1].matchAll(/['"]([^'"]+)['"]/g)].map((x) => x[1])))];
  // an explicit `ids: []` = a host feature (a service other features plug into, e.g. structures → wonders):
  // its Codex / fragment belong to the features it hosts, it only needs a command or state
  const host = !ids.length && /ids:\s*\[\s*\]/.test(t);
  const lack = [];
  if (!ids.length && !host) lack.push('ids');
  if (!host && !/registerCodex\(/.test(t)) lack.push('Codex');
  if (!/registerAgentCommand\(|registerAgentState\(|install\w*Commands\(/.test(t)) lack.push('command/state');
  for (const id of ids) if (!fragFiles.some((f) => f === id + '.md' || f.startsWith(id + '-'))) lack.push(`fragment ${id}.md`);
  if (lack.length) (touched.has(name) ? fail : warn)(`${name} (${ids.join(',') || '?'}) lacks ${lack.join(', ')}${touched.has(name) ? ` (feature "${name}" changed since ${since}: owner ${ids.join(',') || name})` : ''}`);
  else ok(`${name} (${host ? 'host feature, no ids' : ids.join(',')})`);
}

// ── keyframes (whole tree) ──
const kf = new Map();
for (const p of walk(join(root, 'src'), /\.(css|ts)$/)) {
  if (p.includes('_template')) continue;
  for (const m of readFileSync(p, 'utf8').matchAll(/@keyframes\s+([\w-]+)/g)) kf.set(m[1], [...(kf.get(m[1]) ?? []), rel(p)]);
}
const kdup = [...kf].filter(([, f]) => f.length > 1);
console.log('css');
if (!kdup.length) ok(`${kf.size} @keyframes names, no duplicates`);
else for (const [k, f] of kdup) fail(`@keyframes ${k} defined twice: ${f.join(' · ')}`);
for (const p of walk(featRoot, /\.css$/)) {
  const css = readFileSync(p, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const bad = [];
  for (const m of css.matchAll(/(^|[{}])\s*([^{}]+)\{/g)) {
    // an at-rule prelude is no selector list: `@media (a), (b)` split on commas gave "(b)" (HEALTH-277 false WARN)
    if (m[2].trim().startsWith('@')) continue;
    const sels = m[2].split(',').map((x) => x.trim()).filter((x) => x && !/^(from|to|[\d.]+%)$/.test(x));
    // scoped = starts with a class / attribute / #ui-root.<class> (a feature class), not a bare element or :root
    for (const s of sels) if (!/^(\.|\[data-feature|#ui-root\.)/.test(s)) bad.push(s);
  }
  // Z11: feature CSS must be scoped ([data-feature="<name>"] / .feat-<name> / the feature's classes): a global rule leaks into the shell
  if (bad.length) fail(`${rel(p)}: unscoped selectors ${bad.slice(0, 4).join(' | ')} (feature "${rel(p).split('/')[2]}": prefix them with a feature class)`);
}

// ── D01 partial restores (HEALTH-245): restoreAll({ near, radius }) emits `damage.restored` { near } and runs every
// onRestore hook with o.near; a listener / hook with no parameter cannot tell it from a world-wide restore ──
console.log('contracts');
const blind = [];
for (const p of walk(join(root, 'src'), /\.ts$/)) {
  if (p.includes('_template') || /[\\/]features[\\/]damage[\\/]/.test(p)) continue;
  const lines = readFileSync(p, 'utf8').split('\n');
  lines.forEach((l, i) => {
    if (/on\(\s*['"]damage\.restored['"]\s*,\s*(\(\s*\)|async\s*\(\s*\))\s*=>/.test(l) || /\bonRestore\??\.?\(\s*\(\s*\)\s*=>/.test(l)) blind.push(`${rel(p)}:${i + 1}`);
  });
}
if (!blind.length) ok('every damage.restored listener / D01 onRestore hook reads its argument (partial restores)');
else for (const b of blind) warn(`${b}: D01 restore listener ignores its argument (a partial restore near one site would rebuild everything): skip when e.near / o?.near is set`);
// Rapier handles (ASK-T7-mxq2kicv, HEALTH-257): 0.21 handles are bit-cast f64s (index | generation << 32 read as a
// double: 5e-324, 1e-323…); an Int* / Uint* typed array truncates every one to 0 = body / collider index 0, and a
// Float32Array / Float16Array rounds the denormal to 0 the same way. Arrays declared as `x = new …Array`,
// `x: T = new …Array` or as an object-literal property `x: new …Array` (pools).
// `.handle` stored into one = FAIL; a bare `handle` / `…Handle` (and `h` for the int arrays: in a float array
// `h` is usually a height) stored into one = WARN (probably a handle). Since then core makes every lookup exact
// (Physics.ts exactHandleLookup: a stale / -1 / NaN handle returns null instead of another object).
const lossyArr = /(\w+)\s*(?:(?::[^=;\n]*)?=|:)\s*new\s+(Int8|Uint8|Uint8Clamped|Int16|Uint16|Int32|Uint32|Float16|Float32)Array\b/g;
let handleHits = 0;
for (const p of walk(join(root, 'src'), /\.ts$/)) {
  if (p.includes('_template')) continue;
  const s = readFileSync(p, 'utf8');
  const lossy = new Map([...s.matchAll(lossyArr)].map((m) => [m[1], m[2]]));
  if (!lossy.size) continue;
  s.split('\n').forEach((l, i) => {
    for (const m of l.matchAll(/(\w+)(?:\[[^\]]+\]\s*=(?!=)|\.fill\(|\.set\()\s*([^;]+)/g)) {
      const kind = lossy.get(m[1]);
      if (!kind) continue;
      const what = kind.startsWith('Float') ? 'a ' + kind + 'Array' : 'an int typed array';
      const bare = kind.startsWith('Float') ? /^\s*(handle|\w+Handle)\s*\)?\s*$/ : /^\s*(h|handle|\w+Handle)\s*\)?\s*$/;
      if (/\.handle\b/.test(m[2])) (handleHits++, fail(`${rel(p)}:${i + 1}: a Rapier handle stored in ${what} (rounded to 0): use a Float64Array`));
      else if (bare.test(m[2])) (handleHits++, warn(`${rel(p)}:${i + 1}: \`${m[1]}\` (${what}) gets \`${m[2].trim()}\`: if that is a Rapier handle use a Float64Array`));
    }
  });
}
if (!handleHits) ok('no Rapier handle stored in an int / float32 typed array (bit-cast f64s)');
// Origin-shift forwarding (HEALTH-257 X04 ChainCam, HEALTH-277 H05 PuppetCam + P03 BombCam + X02 BusterCam): a class
// with a `shift(dx: number, …)` method promises that its owner forwards 'originShift' to it; nobody calling it =
// cameras / effects that jump ≥ 128 m on a shift. Users = the defining file + files importing the class or its module;
// holders = their fields / variables typed, `new`-ed or held in a container (`Map<…, X>`, `X[]`) as the class;
// "called" = an argument-taking `.shift(` on a line of a user that mentions a holder or within the 6 lines after it
// (`const S = this.solver; … S.shift(…)`, `for (const b of this.batches.values()) b.shift(…)`), or the class calling
// `this.shift(…)` itself. Abstract classes are skipped (their subclasses are held). Heuristic: WARN only.
{
  const text = new Map(walk(join(root, 'src'), /\.ts$/).filter((p) => !p.includes('_template')).map((p) => [p, readFileSync(p, 'utf8')]));
  const orphans = [];
  // one pass over the tree: which files contain a class name / module base name as a whole word (HEALTH-1207)
  const baseOf = (p) => p.replace(/^.*[\\/]/, '').replace(/\.ts$/, '');
  const inFiles = new Map();
  for (const [p, t] of text) {
    inFiles.set(baseOf(p), new Set());
    for (const m of t.matchAll(/\bclass\s+(\w+)/g)) inFiles.set(m[1], new Set());
  }
  for (const [q, u] of text) for (const m of u.matchAll(/\w+/g)) inFiles.get(m[0])?.add(q);
  const has = (w, q, u) => (/^\w+$/.test(w) ? !!inFiles.get(w)?.has(q) : u.includes(w));
  for (const [p, t] of text) {
    for (const m of t.matchAll(/(?:^|\n)(?:export\s+)?(abstract\s+)?class\s+(\w+)[^{\n]*\{/g)) {
      const name = m[2];
      const rest = t.slice(m.index + m[0].length);
      const end = rest.search(/\n(?:export\s+)?(?:abstract\s+)?class\s+\w+/);
      const body = end < 0 ? rest : rest.slice(0, end);
      if (m[1] || !/\n(?: {2}|\t)(?:public\s+)?shift\s*\(\s*\w+\s*:\s*number\s*,/.test(body) || /\bthis\.shift\s*\(\s*[\w.$-]/.test(body)) continue;
      // HEALTH-446: an empty `shift(_dx, _dz) {}` (relative-only state, e.g. ShipCam) needs no caller; a class that
      // implements an interface declaring `shift(` is called through it (biome-violet structures: `r.s?.shift(…)`)
      // HEALTH-810: optional `shift?(` counts (CameraOverride: the rig forwards it); a `shift(` nested deeper than a
      // class member (an object-literal override built inside a method) is not the class's own
      if (/\n\s+(?:public\s+)?shift\s*\([^)]*\)\s*(?::\s*void\s*)?\{\s*\}/.test(body)) continue;
      const impl = /\bimplements\s+([^{]+)/.exec(m[0]);
      if (impl && impl[1].split(',').map((x) => x.trim().replace(/<.*$/, '')).some((n) => [...text.values()].some((u) => u.includes(n) && new RegExp('interface\\s+' + n + '\\b[^{]*\\{[^}]*\\bshift\\??\\s*\\(').test(u)))) continue;
      const base = p.replace(/^.*[\\/]/, '').replace(/\.ts$/, '');
      const impName = new RegExp('import[^;]*\\b' + name + '\\b[^;]*from');
      const impMod = new RegExp('from\\s+[\'"][^\'"]*/' + base + '[\'"]');
      const holderRe = new RegExp('(\\w+)\\s*(?:\\??:\\s*[^=;\\n]*\\b' + name + '\\b|=\\s*new\\s+(?:' + name + '\\s*[(<]|\\w+<[^;\\n]*\\b' + name + '\\b))', 'g');
      const users = [...text].filter(([q, u]) => q === p || (has(name, q, u) && impName.test(u)) || (base !== 'index' && has(base, q, u) && impMod.test(u)));
      const hs = [...new Set(users.flatMap(([, u]) => [...u.matchAll(holderRe)].map((h) => h[1])))].map((h) => new RegExp('\\b' + h + '\\b'));
      if (!hs.length) continue;
      let called = false;
      for (const [, u] of users) {
        const lines = u.split('\n');
        for (let i = 0; i < lines.length && !called; i++) {
          if (!hs.some((h) => h.test(lines[i]))) continue;
          for (let j = i; j < Math.min(lines.length, i + 7); j++) if (/\.shift\s*\(\s*[\w.$-]/.test(lines[j])) (called = true);
        }
        if (called) break;
      }
      if (!called) orphans.push(`${rel(p)}: ${name}.shift() is never called: forward 'originShift' to it (cameras / effects jump ≥ 128 m on a shift)`);
    }
  }
  if (!orphans.length) ok('every class with a shift(dx, dz) method is called on originShift (heuristic)');
  else for (const o of orphans) warn(o);
}

// ── nogc (ASK-T8-mxpxvlfy): what the land-time sweep has not reached yet + the manual sites ──
console.log('nogc');
{
  const { processFile } = await import('./perf/nogc.mjs');
  const tot = { hypot: 0, ranges: 0, manual: 0, rapier: 0, hot: 0 };
  for (const p of walk(join(root, 'src'), /\.ts$/)) {
    const r = rel(p);
    if (r.includes('/_template/') || r.endsWith('.d.ts')) continue;
    const x = processFile(readFileSync(p, 'utf8'), r);
    tot.hypot += x.auto.hypot;
    tot.ranges += x.auto.ranges;
    for (const s of x.manual) s.kind === 'rapier' ? (tot.rapier++, s.hot && tot.hot++) : tot.manual++;
  }
  console.log(`  info  ${tot.hypot} Math.hypot + ${tot.ranges} update ranges wait for their lane's land-time sweep · ${tot.rapier} Rapier getters without a target (${tot.hot} in per-frame methods) · ${tot.manual} other manual sites (node scripts/perf/nogc.mjs [--list --manual])`);
}

// ── since <rev> ──
if (since) {
  console.log(`since ${since}`);
  const shared = ['src/config.ts', 'src/game/contracts.ts', 'src/core/events.ts', 'src/world/types.ts', 'src/plane/types.ts'];
  const removed = git(['diff', '-U0', `${since}..HEAD`, '--', ...shared]).split('\n').filter((l) => l.startsWith('-') && !l.startsWith('---'));
  if (!removed.length) ok('shared files add-only');
  else warn(`shared files: ${removed.length} removed/changed lines (check they only widen):\n        ` + removed.slice(0, 12).map((l) => l.slice(0, 140)).join('\n        '));
  const added = git(['diff', '-U0', `${since}..HEAD`, '--', 'src']).split('\n').filter((l) => l.startsWith('+') && !l.startsWith('+++'));
  const bf = added.filter((l) => /backdrop-filter\s*:/.test(l) && !/^\+\s*(\/\/|\/\*|\*)/.test(l) && !/backdrop-filter\s*:\s*none/.test(l));
  if (bf.length) warn(`new backdrop-filter (over the canvas = GPU read-back):\n        ${bf.slice(0, 6).join('\n        ')}`);
  else ok('no new backdrop-filter');
  const lights = added.filter((l) => /new (THREE\.)?(PointLight|SpotLight|DirectionalLight|HemisphereLight|AmbientLight|RectAreaLight)\(/.test(l));
  if (lights.length) warn(`new lights (must be pooled at init, never added at runtime):\n        ${lights.slice(0, 6).join('\n        ')}`);
  else ok('no new light constructors');
  // nogc: lines that still allocate per call after the land-time sweep (other lanes' files = hooks, casts, Rapier)
  const ALLOC = /(?<![\w$.])Math\s*\.\s*hypot\s*\(|\.addUpdateRange\s*\(|\.(translation|linvel|angvel|rotation|nextTranslation|nextRotation)\s*\(\s*\)/;
  const allocHits = [];
  let curF = '';
  for (const l of git(['diff', '-U0', `${since}..HEAD`, '--', 'src']).split('\n')) {
    if (l.startsWith('+++ ')) curF = l.slice(6);
    else if (l.startsWith('+') && ALLOC.test(l) && !/^\+\s*(\/\/|\/\*|\*)/.test(l)) allocHits.push(`${curF}: ${l.slice(1).trim().slice(0, 110)}`);
  }
  if (allocHits.length) warn(`${allocHits.length} added lines allocate per call (Math.hypot / addUpdateRange / Rapier getter without a target: per frame = garbage; nogc.mjs):\n        ${allocHits.slice(0, 8).join('\n        ')}`);
  else ok('no new per-call allocation sites (hypot / update ranges / target-less Rapier getters)');
  const files = git(['diff', '--name-only', `${since}..HEAD`]).split('\n').filter(Boolean);
  console.log(`  info  ${files.length} files changed, ${git(['rev-list', '--count', `${since}..HEAD`]).trim()} commits`);
  // cross-lane edits (scripts/ownership.mjs): every edit in another lane's file must be a marked hook, ≤ 30 lines
  const own = spawnSync(process.execPath, [join(root, 'scripts/ownership.mjs'), '--since', since], { cwd: root, encoding: 'utf8', maxBuffer: 64 << 20 });
  const ol = (own.stdout || '').trim().split('\n');
  const ow = ol.filter((l) => l.trimStart().startsWith('WARN'));
  if (own.status !== 0) warn(`ownership lint failed: ${(own.stderr || '').trim().split('\n')[0]}`);
  else if (ow.length) warn(`${ol[0]}\n        ${ow.map((l) => l.trim().replace(/^WARN\s+/, '')).join('\n        ')}`);
  else ok(ol[0].replace(/^ownership /, 'ownership ') + ' (all marked hooks, ≤ 30 lines)');
}

console.log(fails ? `\n${fails} FAIL` : '\nstatic checks: no FAIL');
process.exit(fails ? 1 : 0);
