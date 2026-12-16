#!/usr/bin/env node
/**
 * Z01 · Perf compare: perf/last.json (scripts/perf/run.mjs) vs the committed perf/baseline.json → one table, owner
 * hints, exit 1 on any ✗.
 *
 *   node scripts/perf/compare.mjs            compare (run.mjs calls this at the end)
 *   node scripts/perf/compare.mjs --accept   rewrite the baseline entries of last.json's profile (Z11 only)
 *
 * Rules (Z01 spec): counters (draw calls p95, triangles p95, awake bodies max, bodies, programs, geometries) fail when
 * > 10 % (and a small absolute step) over the baseline or over the budget; timings (JS / frame / physics p95, the
 * worst system p95, frames > 33 ms per minute) use a 20 % tolerance and are judged only on --gpu runs (SwiftShader's
 * timings are printed, never judged); heap growth is judged on its budget. A budget already broken when the baseline
 * was accepted is "known" (⚠, waived) until it gets worse. Owner hints: the draw-call owners that grew (per-scenario
 * one-frame attribution from ctx.perf.drawOwners), the systems / features with the highest p95 ms.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { BUDGETS } from './scenarios.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

const k = (v) => (v >= 1e6 ? `${(v / 1e6).toFixed(2)}M` : v >= 1e4 ? `${Math.round(v / 1000)}k` : String(Math.round(v * 10) / 10));
const ms = (v) => (Math.round(v * 100) / 100).toString();

/** What is judged, how. kind: counter (exact-ish), timing (gpu runs only), memory (budget only). */
const SPECS = [
  { key: 'calls', label: 'calls', kind: 'counter', tol: 0.1, abs: 4, fmt: k, owners: 'draws' },
  { key: 'tris', label: 'tris', kind: 'counter', tol: 0.1, abs: 5000, fmt: k, owners: 'tris' },
  { key: 'awakeMax', label: 'awake', kind: 'counter', tol: 0.1, abs: 4, fmt: k },
  { key: 'bodiesMax', label: 'bodies', kind: 'counter', tol: 0.1, abs: 6, fmt: k },
  { key: 'programs', label: 'programs', kind: 'counter', tol: 0.1, abs: 3, fmt: k },
  { key: 'geometries', label: 'geo', kind: 'counter', tol: 0.1, abs: 10, fmt: k },
  { key: 'jsP95', label: 'JS p95', kind: 'timing', tol: 0.2, abs: 0.3, fmt: ms, systems: true },
  { key: 'frameP95', label: 'frame p95', kind: 'timing', tol: 0.2, abs: 1, fmt: ms, systems: true },
  { key: 'physicsP95', label: 'physics p95', kind: 'timing', tol: 0.2, abs: 0.3, fmt: ms },
  { key: 'sysMaxP95', label: 'worst sys', kind: 'timing', tol: 0.2, abs: 0.2, fmt: ms, systems: true },
  { key: 'over33Per60s', label: '>33ms/min', kind: 'timing', tol: 0.5, abs: 2, fmt: k },
  { key: 'heapGrowthMB', label: 'heap Δ MB', kind: 'memory', fmt: k },
];
/** Fewer frames than this in the run's or the baseline's window → a counter regression is a warning, not a failure. */
const MIN_FRAMES = 8;
/** Columns of the table (the rest only shows up when it fails). */
const COLS = ['calls', 'tris', 'awakeMax', 'programs', 'geometries', 'jsP95', 'frameP95', 'sysMaxP95', 'heapGrowthMB'];

function readJson(p, d = null) {
  try {
    return JSON.parse(readFileSync(p, 'utf8'));
  } catch {
    return d;
  }
}

/** Z03: perf/audit.json (scripts/perf/audit.mjs): flags per owner over every profile / viewpoint, for the hints. */
let auditFlags = null;
function flagsOf(owner) {
  if (auditFlags === null) {
    auditFlags = new Map();
    const a = readJson(join(root, 'perf', 'audit.json'));
    for (const p of Object.values(a?.profiles ?? {}))
      for (const v of Object.values(p?.viewpoints ?? {}))
        for (const f of v?.flags ?? []) {
          if (f.kind === 'untagged' || f.kind === 'casters') continue;
          for (const o of String(f.owner).split(', ')) {
            const name = o.replace(/ ×\d+$/, '');
            const set = auditFlags.get(name) ?? new Set();
            set.add(f.kind === 'budget' ? 'over budget' : `${f.kind} me`);
            auditFlags.set(name, set);
          }
        }
  }
  const s = auditFlags.get(owner);
  return s?.size ? ` [audit: ${[...s].join(', ')}]` : '';
}

/** Owners whose draws / tris grew the most vs the baseline (or the biggest ones when there is no baseline). */
function ownerHint(last, base, field) {
  const col = field === 'tris' ? 2 : 1;
  const now = new Map((last?.owners ?? []).map((o) => [o[0], o[col]]));
  if (!now.size) return '';
  if (base?.owners?.length) {
    const was = new Map(base.owners.map((o) => [o[0], o[col]]));
    const d = [...now].map(([o, v]) => [o, v - (was.get(o) ?? 0)]).filter(([, dv]) => dv > 0).sort((a, b) => b[1] - a[1]).slice(0, 3);
    if (d.length) return `owner: ${d.map(([o, dv]) => `${o} +${k(dv)}${flagsOf(o)}`).join(', ')}`;
  }
  return `top owners: ${[...now].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([o, v]) => `${o} ${k(v)}${flagsOf(o)}`).join(', ')}`;
}

function systemsHint(last, base) {
  const now = last?.systems ?? [];
  if (!now.length) return '';
  const was = new Map((base?.systems ?? []).map((s) => [s[0], s[1]]));
  return `top systems p95: ${now.slice(0, 3).map(([n, p95]) => `${n} ${ms(p95)}${was.has(n) ? ` (was ${ms(was.get(n))})` : ''}`).join(', ')}`;
}

/** Compare (and with accept: first rewrite the baseline from last). Returns the exit code. */
export function compare({ accept = false, lastPath = join(root, 'perf', 'last.json'), baselinePath = join(root, 'perf', 'baseline.json'), log = console.log } = {}) {
  const tty = !!process.stdout.isTTY;
  const c = (code, s) => (tty ? `\x1b[${code}m${s}\x1b[0m` : s);
  const red = (s) => c(31, s);
  const green = (s) => c(32, s);
  const yellow = (s) => c(33, s);
  const dim = (s) => c(2, s);
  const last = readJson(lastPath);
  if (!last?.scenarios) {
    log(red(`perf compare: no ${lastPath} (run node scripts/perf/run.mjs first)`));
    return 1;
  }
  const profile = last.profile ?? 'desktop';
  const budgets = BUDGETS[profile] ?? {};
  let baseline = readJson(baselinePath, null) ?? { note: '', profiles: {} };
  baseline.profiles ??= {};

  if (accept) {
    const entries = (baseline.profiles[profile] ??= {});
    const waivedAll = [];
    for (const [name, s] of Object.entries(last.scenarios)) {
      if (!s.metrics) continue;
      const waived = SPECS.filter((sp) => budgets[sp.key] !== undefined && (sp.kind !== 'timing' || last.gpu) && s.metrics[sp.key] > budgets[sp.key]).map((sp) => sp.key);
      if (waived.length) waivedAll.push(`${name}: ${waived.map((w) => `${w} ${k(s.metrics[w])} > ${k(budgets[w])}`).join(', ')}`);
      entries[name] = { date: last.date, commit: last.commit, gpu: !!last.gpu, quality: last.quality, metrics: s.metrics, owners: (s.owners ?? []).slice(0, 20), systems: (s.systems ?? []).slice(0, 15), waived };
    }
    baseline.note = 'Z01 perf baseline. Rewritten only by `node scripts/perf/compare.mjs --accept` (or run.mjs --accept): Z11. waived = budgets already broken when accepted (⚠ until they get worse).';
    baseline.updated = last.date;
    writeFileSync(baselinePath, JSON.stringify(baseline, null, 1) + '\n');
    log(`perf baseline ← ${last.commit} (${profile}, ${Object.keys(last.scenarios).length} scenario(s))${waivedAll.length ? `\n  waived (over budget now, watched for getting worse):\n    ${waivedAll.join('\n    ')}` : ''}`);
    baseline = readJson(baselinePath);
  }

  const base = baseline.profiles?.[profile] ?? {};
  const judgedTimings = !!last.gpu;
  log(
    `perf · ${profile} · quality ${last.quality ?? '?'} · ${judgedTimings ? 'GPU: timings judged' : 'SwiftShader: timings shown, not judged'} · ${last.commit} ${String(last.date).slice(0, 16)}`,
  );
  const head = ['scenario'.padEnd(14), ...COLS.map((key) => SPECS.find((s) => s.key === key).label.padStart(13))].join('');
  log(dim(head));
  const fails = [];
  const warns = [];
  for (const [name, s] of Object.entries(last.scenarios)) {
    if (!s.metrics) {
      log(`${name.padEnd(14)}${dim(s.status === 'n/a' ? `n/a (not registered yet: ${(s.missing ?? []).join(', ')})` : `${s.status}${s.error ? `: ${String(s.error).split('\n')[0].slice(0, 120)}` : ''}`)}`);
      if (s.status === 'error') fails.push(`${name}: scenario failed (${String(s.error).split('\n')[0].slice(0, 160)})`);
      continue;
    }
    const b = base[name];
    const cells = new Map();
    for (const sp of SPECS) {
      const v = s.metrics[sp.key];
      if (v === undefined || v === null) continue;
      const bud = budgets[sp.key];
      const bv = b?.metrics?.[sp.key];
      const judged = sp.kind !== 'timing' || judgedTimings;
      const baseComparable = sp.kind !== 'timing' || (!!b?.gpu && judgedTimings);
      const over = bud !== undefined && v > bud;
      const regress = sp.kind !== 'memory' && baseComparable && bv !== undefined && v > bv * (1 + sp.tol) && v - bv >= sp.abs;
      const known = over && !regress && (b?.waived ?? []).includes(sp.key);
      // a window of a few frames (SwiftShader on a busy machine) can't tell a 10 % change from noise: warn only
      const thin = regress && Math.min(s.metrics.frames ?? 99, b?.metrics?.frames ?? 99) < MIN_FRAMES;
      let mark = '✓';
      if (!judged) mark = '·';
      else if ((regress && !thin) || (over && !known)) mark = '✗';
      else if (known || thin) mark = '⚠';
      cells.set(sp.key, { v, mark });
      if (mark === '✗' || mark === '⚠') {
        const delta = bv !== undefined ? ` (${v >= bv ? '+' : '−'}${sp.fmt(Math.abs(v - bv))} vs ${sp.fmt(bv)}${bv > 0 ? `, ${v >= bv ? '+' : '−'}${Math.round((Math.abs(v - bv) / bv) * 100)} %` : ''}` : ' (no baseline';
        const budTxt = bud !== undefined ? `, budget ${sp.fmt(bud)} ${profile}` : '';
        const hint = sp.owners ? ownerHint(s, b, sp.owners) : sp.systems ? systemsHint(s, b) : systemsHint(s, b);
        const why = known ? ' known since the baseline' : thin && mark === '⚠' ? ` few frames (< ${MIN_FRAMES} in a window): re-run, or Z11 re-accepts` : '';
        const line = `${name} ${sp.label} ${sp.fmt(v)}${delta}${budTxt}) ${mark}${why}${hint ? ` ${hint}` : ''}`;
        (mark === '✗' ? fails : warns).push(line);
      }
    }
    const row = [name.padEnd(14)];
    for (const key of COLS) {
      const cell = cells.get(key);
      const sp = SPECS.find((x) => x.key === key);
      if (!cell) {
        row.push(''.padStart(13));
        continue;
      }
      const txt = `${sp.fmt(cell.v)} ${cell.mark}`.padStart(13);
      row.push(cell.mark === '✗' ? red(txt) : cell.mark === '⚠' ? yellow(txt) : cell.mark === '·' ? dim(txt) : txt);
    }
    log(row.join('') + (b ? '' : dim('  (new: no baseline yet)')));
  }
  for (const w of warns) log(yellow(`  ⚠ ${w}`));
  for (const f of fails) log(red(`  ✗ ${f}`));
  if (fails.length) {
    log(red(`perf: ${fails.length} failure(s) → exit 1. Fix it in the lane that caused it (owner hints above), or ask T1.`));
    return 1;
  }
  log(green(`perf: ✓ within budget and baseline${warns.length ? ` (${warns.length} known budget breach(es), ⚠)` : ''}`));
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const a = process.argv.slice(2);
  const opt = (n) => {
    const i = a.indexOf('--' + n);
    return i >= 0 ? a[i + 1] : undefined;
  };
  const last = opt('last');
  const base = opt('baseline');
  if (last && !existsSync(last)) {
    console.log(`no such file: ${last}`);
    process.exit(1);
  }
  process.exit(compare({ accept: a.includes('--accept'), ...(last ? { lastPath: resolve(last) } : {}), ...(base ? { baselinePath: resolve(base) } : {}) }));
}
