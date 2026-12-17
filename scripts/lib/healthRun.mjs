/**
 * Z11 · the health run orchestrator behind `node scripts/health.mjs --quick | --full | --step <name>[,<name>…]`.
 *
 * Quick (every merge, ≤ 8 min): typecheck → static (endpoint, commands, registry, CSS scoping, contracts, ownership
 * since the last run) → owners (docs/part4/OWNERS.json) → smoke (build + desktop boot + drive + explode + reset; page
 * errors and the debug overlay must be empty: boot errors name both owners of a duplicate key / slot / id) → overlap
 * (U01 HUD overlap scenario on the same build) → perf (scripts/perf/run.mjs --quick compare vs perf/baseline.json).
 * Full (every ~6 merges / twice a day, ≤ 25 min) adds: mobile (Z07 phone tour), scenarios (12 rotating
 * scripts/scenarios/*.mjs), leak (Z08 explode loop), hitch (Z02 tour), audit (Z03 draws), load (Z12 throttled phone),
 * bundle (Z12 sizes) and fuzz (the seeded chaos soak → health/soak-strip.png).
 * One build per run: smoke builds into the `health` dir, later browser steps reuse it (--no-build). Browser steps hold
 * the machine-wide smoke slot (smoke.mjs); the run itself holds a health lock (never two runs at once). In a lane
 * session the smoke budget may skip browser steps: they report "skip", not "fail".
 * Writes health/last.json and appends one line to health/history.jsonl: { date, commit, mode, steps: { name: { ok,
 * ms, notes } } }; prints a ≤ 15-line summary. Exit 1 when a step fails.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync, openSync, writeSync, closeSync, unlinkSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadOwners, DIRS } from './owners.mjs';

const QUICK = ['typecheck', 'static', 'owners', 'smoke', 'overlap', 'perf'];
const FULL = [...QUICK, 'mobile', 'scenarios', 'leak', 'hitch', 'audit', 'bundle', 'load', 'fuzz'];

/** docs/part4/OWNERS.json: dir globs → lane, feature folders → { lane, ids } (regenerated each run). */
export function writeOwners(root) {
  const { ownerOf } = loadOwners(root);
  const dirs = {};
  for (const [pre, l] of [...DIRS].sort((a, b) => a[0].localeCompare(b[0]))) dirs[pre.endsWith('/') ? pre + '**' : pre] = l;
  const features = {};
  const fr = join(root, 'src', 'features');
  for (const name of readdirSync(fr).sort()) {
    if (name.startsWith('_') || !existsSync(join(fr, name, 'index.ts'))) continue;
    const src = readFileSync(join(fr, name, 'index.ts'), 'utf8');
    const m = /\bids:\s*\[([^\]]*)\]/.exec(src);
    const ids = m ? [...m[1].matchAll(/['"]([A-Za-z0-9-]+)['"]/g)].map((x) => x[1]) : [];
    features[`src/features/${name}/**`] = { lane: ownerOf(`src/features/${name}/index.ts`), ids };
  }
  const out = { generated: 'node scripts/health.mjs --step owners (from scripts/lib/owners.mjs + each feature index.ts); do not edit by hand', dirs, features };
  writeFileSync(join(root, 'docs', 'part4', 'OWNERS.json'), JSON.stringify(out, null, 1) + '\n');
  return Object.keys(features).length;
}

export async function runHealth(root, args) {
  const opt = (n, d) => (args.indexOf('--' + n) >= 0 ? args[args.indexOf('--' + n) + 1] : d);
  const mode = args.includes('--full') ? 'full' : args.includes('--quick') ? 'quick' : 'step';
  const steps = mode === 'full' ? FULL : mode === 'quick' ? QUICK : String(opt('step', '')).split(',').filter(Boolean);
  const bad = steps.filter((s) => !FULL.includes(s));
  if (!steps.length || bad.length) {
    console.log(`usage: node scripts/health.mjs --static [--since <rev>] | --quick | --full | --step <${FULL.join('|')}>[,…] [--since <rev>] [--seed N]`);
    return 2;
  }
  const healthDir = join(root, 'health');
  mkdirSync(healthDir, { recursive: true });
  // one health run at a time (machine-wide)
  const lock = join(tmpdir(), 'crashgame-health.lock');
  try {
    const fd = openSync(lock, 'wx');
    writeSync(fd, String(process.pid));
    closeSync(fd);
  } catch {
    let pid = 0;
    try {
      pid = Number(readFileSync(lock, 'utf8'));
      process.kill(pid, 0);
      console.log(`[health] another health run is going (pid ${pid}): not starting a second one`);
      return 3;
    } catch {
      try {
        unlinkSync(lock); // stale
      } catch {}
      return runHealth(root, args);
    }
  }
  const release = () => {
    try {
      unlinkSync(lock);
    } catch {}
  };
  process.on('exit', release);

  const git = (a) => spawnSync('git', a, { cwd: root, encoding: 'utf8' }).stdout?.trim() ?? '';
  const commit = git(['rev-parse', '--short=8', 'HEAD']);
  let prev = null;
  try {
    prev = JSON.parse(readFileSync(join(healthDir, 'last.json'), 'utf8'));
  } catch {}
  const since = opt('since', prev?.commit && prev.commit !== commit ? prev.commit : null);
  const node = (script, a, env = {}) => {
    const r = spawnSync(process.execPath, [join(root, script), ...a], { cwd: root, encoding: 'utf8', env: { ...process.env, ...env }, maxBuffer: 256 << 20, timeout: 30 * 60 * 1000 });
    return { code: r.status ?? 1, out: (r.stdout || '') + (r.stderr || ''), stdout: r.stdout || '' };
  };
  /** last JSON object printed by a smoke-like script */
  const lastJson = (out) => {
    const starts = out.startsWith('{') ? [0] : [];
    for (let i = out.indexOf('\n{'); i >= 0; i = out.indexOf('\n{', i + 1)) starts.push(i + 1);
    for (let k = starts.length - 1; k >= 0; k--) {
      try {
        return JSON.parse(out.slice(starts[k]).trim());
      } catch {}
    }
    return null;
  };
  let built = false;
  const smokeRun = (extra, env) => {
    const r = node('scripts/smoke.mjs', ['--tag', 'health', ...(built ? ['--no-build'] : []), ...extra], env);
    const j = lastJson(r.stdout);
    if (j && !j.skipped && j.ok !== undefined) built = true;
    return { ...r, j };
  };
  const smokeVerdict = (r) => {
    if (r.j?.skipped) return { ok: null, notes: 'skipped: ' + (r.j.reason ?? 'smoke budget') };
    if (!r.j) return { ok: false, notes: 'no summary: ' + r.out.slice(-400).replace(/\s+/g, ' ') };
    const errs = [];
    for (const run of r.j.runs ?? []) {
      for (const e of run.pageErrors ?? []) errs.push(`${run.name}: ${e.split('\n')[0]}`);
      if (run.errorOverlay) errs.push(`${run.name} overlay: ${String(run.errorOverlay).split('\n').filter(Boolean).slice(0, 3).join(' | ')}`);
    }
    if (r.j.stage === 'build') return { ok: false, notes: 'build failed: ' + String(r.j.output ?? '').slice(-300) };
    return { ok: r.j.ok !== false && !errs.length, notes: errs.length ? errs.slice(0, 6).join(' · ') : `${(r.j.runs ?? []).length} run(s), 0 errors` };
  };

  const STEP = {
    typecheck: () => {
      const r = spawnSync('npm', ['run', 'typecheck'], { cwd: root, encoding: 'utf8', shell: process.platform === 'win32' });
      const out = (r.stdout || '') + (r.stderr || '');
      const n = (out.match(/error TS\d+/g) || []).length;
      return { ok: r.status === 0, notes: r.status === 0 ? 'clean' : `${n} errors: ${out.split('\n').find((l) => /error TS/.test(l)) ?? ''}` };
    },
    static: () => {
      const r = node('scripts/health.mjs', ['--static', ...(since ? ['--since', since] : [])]);
      const fails = r.out.split('\n').filter((l) => /^\s+FAIL/.test(l)).map((l) => l.trim().slice(6));
      const warns = r.out.split('\n').filter((l) => /^\s+WARN/.test(l)).length;
      return { ok: r.code === 0, notes: fails.length ? fails.slice(0, 5).join(' · ') : `no FAIL, ${warns} WARN${since ? ` (since ${since})` : ''}` };
    },
    owners: () => ({ ok: true, notes: `docs/part4/OWNERS.json: ${writeOwners(root)} feature folders` }),
    smoke: () => smokeVerdict(smokeRun(['--seconds', '3'])),
    overlap: () => {
      const r = smokeRun(['--script', 'scripts/scenarios/hudlayout.mjs']);
      const v = smokeVerdict(r);
      const lines = r.out.split('\n').filter((l) => /\sX\s/.test(l)).slice(0, 4);
      if (v.ok && lines.length) return { ok: false, notes: 'overlapping HUD: ' + lines.join(' · ') };
      return v;
    },
    perf: () => {
      const r = node('scripts/perf/run.mjs', ['--quick']);
      if (/SKIPPED/.test(r.out)) return { ok: null, notes: 'skipped (smoke budget)' };
      const reg = r.out.split('\n').filter((l) => /regress|✗|FAIL/i.test(l)).slice(0, 4);
      return { ok: r.code === 0, notes: r.code === 0 ? 'within budgets vs perf/baseline.json' : reg.join(' · ') || r.out.slice(-300) };
    },
    mobile: () => smokeVerdict(smokeRun(['--mobile-only', '--script', 'scripts/perf/mobile-tour.mjs'])),
    scenarios: () => {
      const dir = join(root, 'scripts', 'scenarios');
      const all = readdirSync(dir).filter((f) => /^[a-z]+\d+[a-z-]*\.mjs$/.test(f)).sort();
      const runs = Number(prev?.scenarioCursor ?? 0);
      const pick = [];
      for (let i = 0; i < Math.min(12, all.length); i++) pick.push(all[(runs + i) % all.length]);
      scenarioCursor = (runs + pick.length) % Math.max(1, all.length);
      const failed = [];
      for (const f of pick) {
        const v = smokeVerdict(smokeRun(['--script', `scripts/scenarios/${f}`]));
        if (v.ok === null) return { ok: null, notes: v.notes };
        if (!v.ok) failed.push(`${f}: ${v.notes.slice(0, 120)}`);
      }
      return { ok: !failed.length, notes: failed.length ? failed.join(' · ') : `${pick.length} scenarios ok (${pick.join(' ')})` };
    },
    leak: () => {
      const r = node('scripts/perf/leak.mjs', ['--mode', 'explode']);
      if (/SKIPPED/.test(r.out)) return { ok: null, notes: 'skipped (smoke budget)' };
      return { ok: r.code === 0, notes: r.out.split('\n').filter((l) => /PASS|FAIL|leak/i.test(l)).slice(-2).join(' · ').slice(0, 300) };
    },
    hitch: () => {
      const r = node('scripts/perf/hitch-tour.mjs', []);
      if (/SKIPPED/.test(r.out)) return { ok: null, notes: 'skipped (smoke budget)' };
      return { ok: r.code === 0, notes: r.out.split('\n').filter(Boolean).slice(-2).join(' · ').slice(0, 300) };
    },
    audit: () => {
      const r = node('scripts/perf/audit.mjs', ['--both']);
      if (/SKIPPED/.test(r.out)) return { ok: null, notes: 'skipped (smoke budget)' };
      return { ok: r.code === 0, notes: 'perf/audit.json · ' + r.out.split('\n').filter((l) => /over budget|calls/i.test(l)).slice(0, 2).join(' · ').slice(0, 250) };
    },
    bundle: () => {
      const r = node('scripts/perf/bundle.mjs', []);
      return { ok: r.code === 0, notes: (r.out.split('\n').find((l) => l.startsWith('bundle @')) ?? r.out.slice(-200)).trim() };
    },
    load: () => {
      const r = node('scripts/perf/load.mjs', []);
      const j = lastJson(r.stdout);
      if (!j) return { ok: false, notes: r.out.slice(-300) };
      return { ok: !!j.ok, notes: `paint ${j.paintMs} ms · title ${j.titleMs} ms · drive ${j.driveAfterTapMs} ms · initial ${j.initialMB} MB${j.error ? ' · ' + j.error.slice(0, 120) : ''}` };
    },
    fuzz: () => {
      const seed = opt('seed', String((Date.now() / 86400000) | 0)); // one seed per day unless given
      const v = smokeVerdict(smokeRun(['--script', 'scripts/fuzz.mjs'], { GCA_FUZZ_SEED: seed }));
      let f = null;
      try {
        f = JSON.parse(readFileSync(join(healthDir, 'fuzz.json'), 'utf8'));
      } catch {}
      return { ...v, notes: `seed ${seed}: ${f ? `${f.commands.length} commands, ${f.failed} failed, strip ${f.frames} frames` : 'no report'} · ${v.notes}`.slice(0, 400) };
    },
  };
  let scenarioCursor = prev?.scenarioCursor ?? 0;

  const t0 = Date.now();
  const res = {};
  let failed = 0;
  console.log(`[health] ${mode} @ ${commit}${since ? ` (since ${since})` : ''}: ${steps.join(' → ')}`);
  for (const s of steps) {
    const ts = Date.now();
    let r;
    try {
      r = await STEP[s]();
    } catch (err) {
      r = { ok: false, notes: 'step threw: ' + String(err?.message ?? err).slice(0, 300) };
    }
    r.ms = Date.now() - ts;
    res[s] = r;
    if (r.ok === false) failed++;
    console.log(`[health] ${r.ok === null ? 'skip' : r.ok ? ' ok ' : 'FAIL'}  ${s.padEnd(9)} ${(r.ms / 1000).toFixed(0).padStart(4)} s  ${r.notes}`);
    if (s === 'typecheck' && r.ok === false) break; // nothing else means anything
  }
  const out = { date: new Date().toISOString(), commit, mode, since, ok: failed === 0, wallS: Math.round((Date.now() - t0) / 1000), steps: res, scenarioCursor };
  if (mode !== 'step' || !prev) writeFileSync(join(healthDir, 'last.json'), JSON.stringify(out, null, 1));
  appendFileSync(join(healthDir, 'history.jsonl'), JSON.stringify({ date: out.date, commit, mode, ok: out.ok, wallS: out.wallS, steps: Object.fromEntries(Object.entries(res).map(([k, v]) => [k, { ok: v.ok, ms: v.ms, notes: v.notes.slice(0, 160) }])) }) + '\n');
  console.log(`[health] ${out.ok ? 'GREEN' : 'RED'} · ${failed} failed · ${out.wallS} s · health/last.json${failed ? ' → HEALTH-LOG entry: what broke, repro, owner IDs (scripts/ownership.mjs names the lane)' : ''}`);
  release();
  return out.ok ? 0 : 1;
}
