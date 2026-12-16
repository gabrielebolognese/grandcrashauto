#!/usr/bin/env node
/**
 * Z11 · ownership lint (T1). Which commit edited another terminal's files, and is every such edit a marked hook?
 *
 *   node scripts/ownership.mjs --since <rev> [--json] [--all]
 *
 * - Lane of a commit: its land.mjs footer "Lane Tn · ID · endpoint vN" (else control/landed.log; T0 = the lead: skipped).
 * - Owner of a path: the lane whose commit CREATED the file (T4 biome files under src/terrain, a lane's new
 *   helper), else `src/features/<name>/` = the lane that created the folder, `src/terrain/biomes/defs/bNN-*` = the
 *   lane of BNN, SPEC-PART4 §3 dirs (longest prefix wins), `docs/lanes/Tn-notes.md` = Tn, `docs/part4/<ID>*.md` + `public/endpoint/features/<ID>*.md` = the lane of
 *   that feature ID (parsed from the §3 table). Shared add-only files are health.mjs's job (removed lines), not listed.
 * - A cross-lane CODE edit is "marked" when a `Tn hook` comment is in its added lines or within 15 lines of every hunk
 *   (an edit inside an existing hook). WARN = unmarked or > 30 added lines. Docs edits are info lines (--all prints them).
 * Exit 0 (warnings are for the HEALTH-LOG); 2 = bad usage.
 */
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadOwners } from './lib/owners.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const opt = (n, d) => (args.indexOf('--' + n) >= 0 ? args[args.indexOf('--' + n) + 1] : d);
const since = opt('since', null);
if (!since) {
  console.log('usage: node scripts/ownership.mjs --since <rev> [--json] [--all]');
  process.exit(2);
}
// owner rules + commit lanes: scripts/lib/owners.mjs (shared with scripts/perf/nogc.mjs)
const { git, lane, unlanded, creator, ownerOf } = loadOwners(root);
let cur = null;

const MARK = /\bT\d hooks?\b/;
const isCode = (p) => /\.(ts|tsx|js|mjs|css|html|glsl)$/.test(p);
const markedEdit = (hash, p) => {
  const diff = git('show', '--format=', '-U0', hash, '--', p);
  const added = diff.split('\n').filter((l) => l.startsWith('+') && !l.startsWith('+++'));
  if (added.some((l) => MARK.test(l))) return true;
  let text;
  try {
    text = git('show', `${hash}:${p}`).split('\n');
  } catch {
    return false; // deleted
  }
  const hunks = [...diff.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)].map((m) => [+m[1], m[2] === undefined ? 1 : +m[2]]);
  return hunks.length > 0 && hunks.every(([s, n]) => text.slice(Math.max(0, s - 16), s + n + 15).some((l) => MARK.test(l)));
};

// ── walk the range ──
const rows = [];
let commits = 0;
cur = null;
for (const line of git('log', '--reverse', '--no-merges', '--format=@@C %H %s', '--numstat', `${since}..HEAD`).split('\n')) {
  if (line.startsWith('@@C ')) {
    commits++;
    const sp = line.indexOf(' ', 4);
    const h = line.slice(4, sp);
    cur = { hash: h, subject: line.slice(sp + 1), ...(lane(h) ?? unlanded(h) ?? { lane: '?', id: '?' }) };
    continue;
  }
  const c = line.split('\t');
  if (c.length < 3 || !cur || cur.lane === 'T0') continue;
  const p = c[2].replace(/\{([^}]*) => ([^}]*)\}/, '$2').replace(/^.* => /, '').replace(/\/\//g, '/');
  if (creator.get(p) === cur.lane) continue; // the lane's own file, wherever it lives
  const owner = ownerOf(p);
  if (!owner || owner === cur.lane || owner === '?' || cur.lane === '?') continue;
  const add = c[0] === '-' ? 0 : +c[0];
  const del = c[1] === '-' ? 0 : +c[1];
  const code = isCode(p);
  const marked = code ? markedEdit(cur.hash, p) : null;
  rows.push({ hash: cur.hash.slice(0, 7), lane: cur.lane, id: cur.id, subject: cur.subject, path: p, owner, add, del, code, marked, warn: code && (!marked || add > 30) });
}

if (args.includes('--json')) {
  console.log(JSON.stringify({ since, commits, rows }, null, 1));
  process.exit(0);
}
const code = rows.filter((r) => r.code);
const docs = rows.filter((r) => !r.code);
console.log(`ownership ${since}..HEAD: ${commits} commits · ${code.length} cross-lane code edits (${code.filter((r) => r.marked).length} marked) · ${docs.length} docs edits`);
for (const r of code) {
  const why = [!r.marked && 'UNMARKED', r.add > 30 && `> 30 lines`].filter(Boolean).join(', ');
  console.log(`  ${r.warn ? 'WARN' : 'ok  '}  ${r.lane} ${r.id.padEnd(16)} ${r.hash}  ${r.path} (${r.owner}) +${r.add} −${r.del}${why ? '  ' + why : ''}`);
}
if (args.includes('--all')) for (const r of docs) console.log(`  info  ${r.lane} ${r.id.padEnd(16)} ${r.hash}  ${r.path} (${r.owner}) +${r.add} −${r.del}`);
else if (docs.length) console.log(`  info  ${docs.length} docs / fragment edits in other lanes' files (--all lists them)`);
console.log(`${rows.filter((r) => r.warn).length} WARN`);
