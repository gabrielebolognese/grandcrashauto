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
 * A failing browser step runs once more (a pass then = a flake, noted). `ok: null` = no verdict: the smoke budget
 * skipped it, or only timeouts while OTHER programs kept the CPU busy (sampled after the browser closed): never proof
 * of a game bug. Between browser steps the run lets a smoke that waited > 10 min for the slot go first.
 * Options (the merge referee, scripts/lanes/referee.mjs, uses them): --out <file> (the whole result as JSON) ·
 * --scenarios a.mjs,b.mjs · --scenario-cursor N · --leak <mode> · --params "no=x" (smoke) · --perf-baseline <file> ·
 * --no-retry. Env GCA_HEALTH_DIR = where last.json / history.jsonl / fuzz.json / soak-strip.png go (default health/).
 * Every step's result carries `args` = the options that repeat exactly that check, `repro` = the command line.
 * Writes health/last.json and appends one line to health/history.jsonl: { date, commit, mode, steps: { name: { ok,
 * ms, notes } } }; prints a ≤ 15-line summary. Exit 1 when a step fails.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync, openSync, writeSync, closeSync, unlinkSync, readdirSync, statSync } from 'node:fs';
import { tmpdir, cpus } from 'node:os';
import { basename, join } from 'node:path';
import { loadOwners, DIRS } from './owners.mjs';

export const QUICK = ['typecheck', 'static', 'owners', 'smoke', 'overlap', 'perf'];
export const FULL = [...QUICK, 'mobile', 'scenarios', 'leak', 'hitch', 'audit', 'bundle', 'load', 'fuzz'];
/** Steps that need the headless browser (the smoke slot, a calm CPU). */
export const BROWSER = new Set(['smoke', 'overlap', 'perf', 'mobile', 'scenarios', 'leak', 'hitch', 'audit', 'load', 'fuzz']);
/** Explode every full run + one of these, a different one each day. */
const LEAK_ROTATION = ['teleport', 'become', 'spawn'];
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** Busy % of all cores over `ms` (every process of the machine). */
export async function cpuBusy(ms = 4000) {
  const read = () => cpus().reduce((a, c) => {
    const t = c.times;
    return { idle: a.idle + t.idle, all: a.all + t.user + t.nice + t.sys + t.idle + t.irq };
  }, { idle: 0, all: 0 });
  const a = read();
  await sleep(ms);
  const b = read();
  return b.all > a.all ? Math.round(100 * (1 - (b.idle - a.idle) / (b.all - a.all))) : 0;
}

/** Smoke runs of other sessions that have waited > 10 min for the slot (marker files of smoke.mjs). */
function starvedSmokes() {
  let n = 0;
  for (const f of readdirSync(tmpdir())) {
    const m = /^crashgame-smoke-wait-(\d+)\.txt$/.exec(f);
    if (!m) continue;
    try {
      process.kill(Number(m[1]), 0);
      if (Date.now() - statSync(join(tmpdir(), f)).mtimeMs > 10 * 60_000) n++;
    } catch {
      /* gone: its marker means nothing */
    }
  }
  return n;
}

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
  const healthDir = process.env.GCA_HEALTH_DIR || join(root, 'health');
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
  // one build for every browser step, private to this worktree; with source maps when leak / hitch want names
  const buildEnv = { GCA_SMOKE_BUILD_TAG: `health-${basename(root)}`, ...(steps.some((s) => s === 'leak' || s === 'hitch') ? { GCA_SOURCEMAP: '1' } : {}) };
  /** a perf / leak / … script that starts smoke.mjs itself: same build */
  const perfScript = (script, a) => {
    const r = node(script, [...a, ...(built ? ['--no-build'] : [])], buildEnv);
    if (!/"stage": ?"build"/.test(r.out) && existsSync(join(tmpdir(), `crashgame-smoke-${buildEnv.GCA_SMOKE_BUILD_TAG}`, 'index.html')) && r.code === 0) built = true;
    return r;
  };
  /** Only timeouts in the errors: the page was slow, maybe because of other programs. */
  const SOFT = /timeout|timed out|starved|saturated|not responding|stopped answering|too slow/i;
  const smokeRun = (extra, env) => {
    const r = node('scripts/smoke.mjs', ['--tag', 'health', ...(built ? ['--no-build'] : []), ...extra], { ...buildEnv, ...env });
    const j = lastJson(r.stdout);
    if (j && !j.skipped && j.ok !== undefined && j.stage !== 'build') built = true;
    return { ...r, j };
  };
  const smokeVerdict = (r) => {
    if (r.j?.skipped) return { ok: null, notes: 'skipped: ' + (r.j.reason ?? 'smoke budget') };
    if (!r.j) return { ok: false, soft: true, notes: 'no summary: ' + r.out.slice(-400).replace(/\s+/g, ' ') };
    const errs = [];
    for (const run of r.j.runs ?? []) {
      for (const e of run.pageErrors ?? []) errs.push(`${run.name}: ${e.split('\n')[0]}`);
      if (run.errorOverlay) errs.push(`${run.name} overlay: ${String(run.errorOverlay).split('\n').filter(Boolean).slice(0, 3).join(' | ')}`);
    }
    if (r.j.stage === 'build' && /heap out of memory|ENOSPC|ENOMEM|EBUSY|EPERM/i.test(String(r.j.output ?? ''))) return { ok: null, notes: 'the build ran out of memory / disk, or a file was locked: ' + String(r.j.output).slice(-200) };
    if (r.j.stage === 'build') return { ok: false, hard: true, notes: 'build failed: ' + String(r.j.output ?? '').slice(-300), detail: String(r.j.output ?? '') };
    return {
      ok: r.j.ok !== false && !errs.length,
      soft: errs.length > 0 && errs.every((e) => SOFT.test(e)),
      notes: errs.length ? errs.slice(0, 6).join(' · ') : `${(r.j.runs ?? []).length} run(s), 0 errors`,
      detail: errs.length ? (r.j.runs ?? []).flatMap((x) => [...(x.pageErrors ?? []), x.errorOverlay || '']).filter(Boolean).join('\n\n') : '',
    };
  };

  const STEP = {
    typecheck: () => {
      const r = spawnSync('npm', ['run', 'typecheck'], { cwd: root, encoding: 'utf8', shell: process.platform === 'win32' });
      const out = (r.stdout || '') + (r.stderr || '');
      const n = (out.match(/error TS\d+/g) || []).length;
      if (r.status !== 0 && !n) return { ok: null, notes: 'tsc did not finish (no TypeScript error printed): ' + out.slice(-200).replace(/\s+/g, ' ') };
      return { ok: r.status === 0, detail: r.status === 0 ? '' : out.slice(-8000), notes: r.status === 0 ? 'clean' : `${n} errors: ${out.split('\n').find((l) => /error TS/.test(l)) ?? ''}` };
    },
    static: () => {
      const r = node('scripts/health.mjs', ['--static', ...(since ? ['--since', since] : [])]);
      const fails = r.out.split('\n').filter((l) => /^\s+FAIL/.test(l)).map((l) => l.trim().slice(6));
      const warns = r.out.split('\n').filter((l) => /^\s+WARN/.test(l)).length;
      return { ok: r.code === 0, detail: fails.join('\n'), args: since ? ['--since', since] : [], notes: fails.length ? fails.slice(0, 5).join(' · ') : r.code !== 0 ? 'health.mjs --static crashed: ' + r.out.slice(-300) : `no FAIL, ${warns} WARN${since ? ` (since ${since})` : ''}` };
    },
    owners: () => ({ ok: true, notes: `docs/part4/OWNERS.json: ${writeOwners(root)} feature folders` }),
    smoke: () => {
      const params = opt('params', '');
      return { ...smokeVerdict(smokeRun(['--seconds', '3', ...(params ? ['--params', params] : [])])), args: params ? ['--params', params] : [] };
    },
    overlap: () => {
      const r = smokeRun(['--script', 'scripts/scenarios/hudlayout.mjs']);
      const v = smokeVerdict(r);
      const lines = r.out.split('\n').filter((l) => /\sX\s/.test(l)).slice(0, 4);
      if (v.ok && lines.length) return { ok: false, notes: 'overlapping HUD: ' + lines.join(' · ') };
      return v;
    },
    perf: () => {
      const base = opt('perf-baseline', null);
      const r = perfScript('scripts/perf/run.mjs', ['--quick', ...(base ? ['--baseline', base] : [])]);
      if (/SKIPPED/.test(r.out)) return { ok: null, notes: 'skipped (smoke budget)' };
      const reg = r.out.split('\n').filter((l) => /^\s+✗ /.test(l)).map((l) => l.trim().slice(2)); // compare.mjs: one line per regression, with owner hints
      const none = /FAILED: no results/.test(r.out);
      return {
        ok: r.code === 0,
        soft: none || (reg.length > 0 && reg.every((l) => SOFT.test(l))),
        detail: r.code === 0 ? '' : r.out.slice(-6000),
        notes: r.code === 0 ? `within budgets vs ${base ? 'the last accepted main' : 'perf/baseline.json'}` : reg.slice(0, 4).join(' · ') || r.out.slice(-300),
      };
    },
    mobile: () => smokeVerdict(smokeRun(['--mobile-only', '--script', 'scripts/perf/mobile-tour.mjs'])),
    scenarios: () => {
      const dir = join(root, 'scripts', 'scenarios');
      const all = readdirSync(dir).filter((f) => /^[a-z]+\d+[a-z-]*\.mjs$/.test(f)).sort();
      const runs = Number(opt('scenario-cursor', prev?.scenarioCursor ?? 0)) || 0;
      const only = opt('scenarios', null);
      const pick = only ? only.split(',').filter((f) => all.includes(f)) : [];
      if (!only) {
        for (let i = 0; i < Math.min(12, all.length); i++) pick.push(all[(runs + i) % all.length]);
        scenarioCursor = (runs + pick.length) % Math.max(1, all.length);
      }
      const failed = [];
      const names = [];
      let soft = true;
      let detail = '';
      for (const f of pick) {
        let v = smokeVerdict(smokeRun(['--script', `scripts/scenarios/${f}`]));
        if (v.ok === false && !v.hard && retry) v = smokeVerdict(smokeRun(['--script', `scripts/scenarios/${f}`])); // only this one again
        if (v.ok === null) return { ok: null, notes: v.notes };
        if (v.hard) return v;
        if (!v.ok) {
          failed.push(`${f}: ${v.notes.slice(0, 120)}`);
          names.push(f);
          soft &&= !!v.soft;
          detail += `${f}\n${v.detail || v.notes}\n\n`;
        }
      }
      return { ok: !failed.length, soft: failed.length > 0 && soft, retried: true, detail, args: ['--scenarios', (names.length ? names : pick).join(',')], notes: failed.length ? failed.join(' · ') : `${pick.length} scenarios ok (${pick.join(' ')})` };
    },
    leak: () => {
      const modes = opt('leak', null) ? [opt('leak')] : ['explode', LEAK_ROTATION[Math.floor(Date.now() / 86400000) % LEAK_ROTATION.length]];
      const out = [];
      const bad = [];
      let detail = '';
      let open = false;
      for (const m of modes) {
        const r = perfScript('scripts/perf/leak.mjs', ['--mode', m]);
        if (/SKIPPED/.test(r.out)) return { ok: null, notes: 'skipped (smoke budget)' };
        const line = r.out.split('\n').filter((l) => /verdict:|no result|INCONCLUSIVE/i.test(l)).slice(-1)[0] ?? `exit ${r.code}`;
        out.push(`${m}: ${line.replace(/^\[leak\]\s*/, '').slice(0, 140)}`);
        if (/INCONCLUSIVE/.test(r.out)) open = true;
        else if (r.code !== 0) {
          bad.push(m);
          detail += r.out.slice(-4000) + '\n';
        }
      }
      return { ok: bad.length ? false : open ? null : true, soft: /no result/.test(detail), detail, args: ['--leak', bad[0] ?? modes[0]], notes: out.join(' · ').slice(0, 400) };
    },
    hitch: () => {
      const r = perfScript('scripts/perf/hitch-tour.mjs', []);
      if (/SKIPPED/.test(r.out)) return { ok: null, notes: 'skipped (smoke budget)' };
      return { ok: r.code === 0, notes: r.out.split('\n').filter(Boolean).slice(-2).join(' · ').slice(0, 300) };
    },
    audit: () => {
      const r = perfScript('scripts/perf/audit.mjs', ['--both']);
      if (/SKIPPED/.test(r.out)) return { ok: null, notes: 'skipped (smoke budget)' };
      return { ok: r.code === 0, notes: 'perf/audit.json · ' + r.out.split('\n').filter((l) => /over budget|calls/i.test(l)).slice(0, 2).join(' · ').slice(0, 250) };
    },
    bundle: () => {
      const r = node('scripts/perf/bundle.mjs', []);
      return { ok: r.code === 0, notes: (r.out.split('\n').find((l) => l.startsWith('bundle @')) ?? r.out.slice(-200)).trim() };
    },
    load: () => {
      const r = perfScript('scripts/perf/load.mjs', []);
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
      return { ...v, args: ['--seed', seed], notes: `seed ${seed}: ${f ? `${f.commands.length} commands, ${f.failed} failed, strip ${f.frames} frames` : 'no report'} · ${v.notes}`.slice(0, 400) };
    },
  };
  let scenarioCursor = prev?.scenarioCursor ?? 0;
  const retry = !args.includes('--no-retry');
  const RETRY = new Set(['smoke', 'overlap', 'perf', 'mobile', 'hitch', 'audit', 'load', 'fuzz']); // (leak: 6+ min per loop and it re-checks itself)

  const t0 = Date.now();
  const res = {};
  let failed = 0;
  console.log(`[health] ${mode} @ ${commit}${since ? ` (since ${since})` : ''}: ${steps.join(' → ')}`);
  for (const s of steps) {
    for (let i = 0; BROWSER.has(s) && i < 40 && starvedSmokes(); i++) {
      if (!i) console.log('[health] a lane has waited > 10 min for the smoke slot: it goes first');
      await sleep(30_000);
    }
    const ts = Date.now();
    const go = async () => {
      try {
        return await STEP[s]();
      } catch (err) {
        return { ok: false, notes: 'step threw: ' + String(err?.message ?? err).slice(0, 300) };
      }
    };
    let r = await go();
    if (r.ok === false && !r.hard && !r.retried && retry && RETRY.has(s)) {
      console.log(`[health] ${s} failed, once more (flake check): ${r.notes.slice(0, 200)}`);
      const first = r.notes;
      r = await go();
      if (r.ok) r = { ...r, flake: true, notes: `${r.notes} (flake: the first try said ${first.slice(0, 160)})` };
    }
    if (r.ok === false && r.soft && BROWSER.has(s)) {
      const busy = await cpuBusy(); // the browser is closed by now: this is everybody else
      if (busy >= 80) r = { ...r, ok: null, notes: `no verdict, only timeouts with the CPU ${busy} % busy by other programs: ${r.notes}` };
    }
    r.repro = `node scripts/health.mjs --step ${s}${(r.args ?? []).map((a) => ' ' + (/[^\w.,=/-]/.test(a) ? JSON.stringify(a) : a)).join('')}`;
    r.ms = Date.now() - ts;
    res[s] = r;
    if (r.ok === false) failed++;
    console.log(`[health] ${r.ok === null ? 'skip' : r.ok ? ' ok ' : 'FAIL'}  ${s.padEnd(9)} ${(r.ms / 1000).toFixed(0).padStart(4)} s  ${r.notes}`);
    if (s === 'typecheck' && r.ok === false) break; // nothing else means anything
  }
  const out = { date: new Date().toISOString(), commit, mode, since, ok: failed === 0, wallS: Math.round((Date.now() - t0) / 1000), steps: res, scenarioCursor };
  if (opt('out', null)) writeFileSync(opt('out'), JSON.stringify(out, null, 1));
  if (mode !== 'step' || !prev) writeFileSync(join(healthDir, 'last.json'), JSON.stringify(out, null, 1));
  appendFileSync(join(healthDir, 'history.jsonl'), JSON.stringify({ date: out.date, commit, mode, ok: out.ok, wallS: out.wallS, steps: Object.fromEntries(Object.entries(res).map(([k, v]) => [k, { ok: v.ok, ms: v.ms, notes: v.notes.slice(0, 160) }])) }) + '\n');
  console.log(`[health] ${out.ok ? 'GREEN' : 'RED'} · ${failed} failed · ${out.wallS} s · ${process.env.GCA_HEALTH_DIR ? '' : 'health/last.json'}${failed ? ' → HEALTH-LOG entry: what broke, repro, owner IDs (scripts/ownership.mjs names the lane)' : ''}`);
  release();
  return out.ok ? 0 : 1;
}
