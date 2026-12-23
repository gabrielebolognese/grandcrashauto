#!/usr/bin/env node
/**
 * Z01 · Perf run: ONE build, ONE headless Chromium, the chosen scenarios in ONE page (through the machine-wide smoke
 * slot lock and the lane smoke budget), then the comparison with the committed baseline.
 *
 *   node scripts/perf/run.mjs --quick                 city-drive, flight-low, chain (what lanes run)
 *   node scripts/perf/run.mjs --only crowd,chain      just these
 *   node scripts/perf/run.mjs                         every scenario (the full suite: Z11 only)
 *   options: --mobile (phone profile: 844×390 touch, quality medium; default desktop = quality high)
 *            --gpu (real GPU: timings are judged too) · --seconds N (override every window) · --no-build
 *            --accept (rewrite perf/baseline.json from this run: Z11 only) · --no-compare
 *            --baseline <file> (compare with this file instead; created from this run when it does not exist yet:
 *            the merge referee's baseline of main, scripts/lanes/referee.mjs)
 *
 * Writes perf/last.json (local, git-ignored), appends one line per scenario to perf/history.jsonl
 * ({date, commit, profile, gpu, scenario, metrics}; merge=union, so lanes never conflict on it), prints the table and
 * exits 1 when anything is over budget or regressed (scripts/perf/compare.mjs). Screenshots: .smoke/perf/*.png.
 */
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compare } from './compare.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const args = process.argv.slice(2);
const flag = (n) => args.includes('--' + n);
const opt = (n, d) => {
  const i = args.indexOf('--' + n);
  return i >= 0 && args[i + 1] !== undefined && !args[i + 1].startsWith('--') ? args[i + 1] : d;
};

const mobile = flag('mobile');
const profile = mobile ? 'phone' : 'desktop';
const out = join(root, '.smoke', 'perf', 'suite.json');
const perfDir = join(root, 'perf');
const t0 = Date.now();

const smokeArgs = [join(root, 'scripts', 'smoke.mjs'), '--tag', 'perf', '--script', join(root, 'scripts', 'perf', 'suite.mjs'), '--quality', mobile ? 'medium' : 'high', '--params', 'perf'];
if (mobile) smokeArgs.push('--mobile-only');
if (flag('gpu')) smokeArgs.push('--gpu');
if (flag('no-build')) smokeArgs.push('--no-build');
const env = { ...process.env, GCA_PERF_OUT: out };
if (opt('only')) env.GCA_PERF_ONLY = opt('only');
else if (flag('quick')) env.GCA_PERF_QUICK = '1';
if (opt('seconds')) env.GCA_PERF_SECONDS = opt('seconds');

rmSync(out, { force: true });
console.log(`[perf] ${profile} run${flag('quick') ? ' (quick)' : opt('only') ? ` (only ${opt('only')})` : ' (full suite)'}${flag('gpu') ? ' on the GPU' : ''}: build + one headless Chromium (waits for the smoke slot)…`);

const code = await new Promise((done) => {
  const child = spawn(process.execPath, smokeArgs, { cwd: root, env, stdio: ['ignore', 'pipe', 'inherit'] });
  let buf = '';
  let skipped = false;
  child.stdout.on('data', (d) => {
    buf += d.toString();
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (line.startsWith('[perf]')) console.log(line);
      else if (line.startsWith('[smoke] SKIPPED')) {
        skipped = true;
        console.log(line);
      }
    }
  });
  child.on('close', (c) => done(skipped ? 'skipped' : c));
});

if (code === 'skipped') {
  console.log('[perf] not run: this task\'s smoke budget is used up (part-4 rule). Nothing compared; exit 0.');
  process.exit(0);
}
let suite = null;
try {
  suite = JSON.parse(readFileSync(out, 'utf8'));
} catch {
  /* no results */
}
const res = suite?.profiles?.[profile];
if (!res) {
  console.log(`[perf] FAILED: no results (smoke exit ${code}). See .smoke/perf/summary.json`);
  process.exit(1);
}
// page errors during the run: reported (the smoke summary has them), not a perf verdict
try {
  const sm = JSON.parse(readFileSync(join(root, '.smoke', 'perf', 'summary.json'), 'utf8'));
  const errs = (sm.runs ?? []).flatMap((r) => r.pageErrors ?? []);
  if (errs.length) console.log(`[perf] ⚠ ${errs.length} page error(s) during the run (first: ${String(errs[0]).split('\n')[0].slice(0, 200)}) · .smoke/perf/summary.json`);
} catch {
  /* no summary */
}

const git = (a) => spawnSync('git', a, { cwd: root, encoding: 'utf8' }).stdout?.trim() ?? '';
const commit = git(['rev-parse', '--short', 'HEAD']);
const dirty = git(['status', '--porcelain', '--untracked-files=no']) !== '';
const date = new Date().toISOString();
const last = {
  date,
  commit: dirty ? `${commit}+dirty` : commit,
  branch: git(['rev-parse', '--abbrev-ref', 'HEAD']),
  profile,
  gpu: res.gpu,
  gpuName: res.gpuName,
  quality: res.quality,
  wallS: Math.round((Date.now() - t0) / 1000),
  scenarios: res.scenarios,
};
mkdirSync(perfDir, { recursive: true });
writeFileSync(join(perfDir, 'last.json'), JSON.stringify(last, null, 1) + '\n');
const lines = Object.entries(res.scenarios)
  .filter(([, s]) => s.metrics)
  .map(([name, s]) => JSON.stringify({ date, commit: last.commit, profile, gpu: res.gpu, scenario: name, metrics: s.metrics }));
if (lines.length) appendFileSync(join(perfDir, 'history.jsonl'), lines.join('\n') + '\n');
console.log(`[perf] ${Object.keys(res.scenarios).length} scenario(s) in ${last.wallS} s wall → perf/last.json${lines.length ? ` + ${lines.length} line(s) in perf/history.jsonl` : ''}`);
if (flag('no-compare')) process.exit(0);
const baselinePath = opt('baseline') ? resolve(opt('baseline')) : undefined;
process.exit(compare({ accept: flag('accept') || (!!baselinePath && !existsSync(baselinePath)), ...(baselinePath ? { baselinePath } : {}) }));
