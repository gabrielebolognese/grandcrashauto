#!/usr/bin/env node
/**
 * Land the current lane's work on main: ONE squashed commit per land, one land at a time machine-wide.
 *
 *   node scripts/lanes/land.mjs --title "Short commit title" --changelog "User-facing changelog line" [--id W01]
 *                               [--changelog-file notes.md] [--build] [--smoke] [--dry]
 *
 * Run it from your lane worktree (C:/gca/Tn, branch lane/Tn). Steps:
 *   1. commit any WIP on lane/Tn and squash the branch into one commit on top of its merge-base with main
 *   2. rebase onto main (conflict → exit 2, rebase left in progress: resolve, `git rebase --continue`, run again)
 *      2b. nogc sweep of the lane's own src files (scripts/perf/nogc.mjs: Math.hypot → len2/len3, update ranges →
 *      core/nogc; reverted if it breaks the typecheck; --no-sweep or config "nogcSweep": false turns it off)
 *   3. npm run typecheck (exit 3): THE gate (part-4 rule: build, don't test), then the boot-order check
 *      (src/terrain/smoke/cycles.mjs, static ~5 s: an import cycle that throws a TDZ ReferenceError while the dev
 *      server loads = exit 3; off: --no-cycles or config "cyclesGate": false). Opt-in: --build (vite build, exit 4),
 *      --smoke (headless run, counts as the task's one smoke run). --no-smoke is accepted and ignored.
 *   4. [land lock] if main moved meanwhile: rebase again + typecheck
 *   5. endpoint: raise "Endpoint version", add the Changelog line, regenerate the part-4 features section from
 *      public/endpoint/features/*.md → commit → fast-forward main (exit 5 if the main checkout is dirty)
 *   6. push main → origin/<pushBranch> (part4, never origin main: that is the live Netlify app) (throttled by control/config.json pushEveryMin) → record in control/landed.log
 * Exit 0 = landed (or nothing to land).
 */
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  MAIN, CTRL, config, git, laneFromBranch, acquireLock, setLaneState, laneState, appendLine, readJson, writeJson,
} from './paths.mjs';

const args = process.argv.slice(2);
const opt = (n, d) => {
  const i = args.indexOf('--' + n);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : d;
};
const flag = (n) => args.includes('--' + n);
const cwd = process.cwd();
const cfg = config();
const say = (s) => console.log(`[land] ${s}`);

function fail(code, msg, extra = '') {
  console.log(`\n[land] FAILED (exit ${code}): ${msg}`);
  if (extra) console.log(extra.slice(-6000));
  process.exit(code);
}

const lane = laneFromBranch(cwd);
if (!lane) fail(1, 'not on a lane/Tn branch: run land.mjs from your lane worktree (C:/gca/Tn).');
const st = laneState(lane);
const id = opt('id', st.task || 'misc');
const title = opt('title');
let changelog = opt('changelog', '');
const clFile = opt('changelog-file');
if (clFile) changelog = readFileSync(clFile, 'utf8').trim();
if (!title) fail(1, '--title "…" is required (short, user-facing commit title).');
if (!changelog) changelog = title;
const dry = flag('dry');

const gitDir = git(['rev-parse', '--git-dir'], cwd).out;
for (const f of ['rebase-merge', 'rebase-apply', 'MERGE_HEAD']) {
  if (existsSync(join(cwd, gitDir, f)) || existsSync(join(gitDir, f))) {
    fail(2, `a ${f.startsWith('rebase') ? 'rebase' : 'merge'} is in progress: resolve the conflicts, \`git add\` them, \`git rebase --continue\`, then run land.mjs again.`);
  }
}

function run(cmd, a, label, timeoutMin = 15) {
  say(`${label}…`);
  const r = spawnSync(cmd, a, {
    cwd, encoding: 'utf8', shell: cmd === 'npm', timeout: timeoutMin * 60_000, maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, SMOKE_SLOTS: String(cfg.smokeSlots ?? 1) },
  });
  return { ok: r.status === 0, out: (r.stdout || '') + (r.stderr || '') };
}

/**
 * T1 (ASK-T3-mxqa9o9u): boot-order gate. `node src/terrain/smoke/cycles.mjs` replays the native ES-module evaluation
 * (dev-server semantics) and exits 1 when an import cycle reads an uninitialised binding at load time: the :5999
 * preview hangs at 0 % while tsc, vite build and smoke all pass (the build turns let/const into var). Exit 1 = block;
 * any other failure of the checker itself (missing file, rolldown API change, crash) only warns, never blocks a land.
 */
function cyclesGate() {
  if (flag('no-cycles') || cfg.cyclesGate === false) return null;
  const script = join(cwd, 'src', 'terrain', 'smoke', 'cycles.mjs');
  if (!existsSync(script)) return null;
  say('boot-order check (import cycles read at load time, dev-server semantics)…');
  const c = spawnSync(process.execPath, [script, '--root', cwd], { cwd, encoding: 'utf8', timeout: 3 * 60_000, maxBuffer: 16 * 1024 * 1024 });
  const out = ((c.stdout || '') + (c.stderr || '')).trim();
  if (c.status === 1 && /BOOT CRASH/.test(out)) return out;
  if (c.status === 0) {
    const last = out.split('\n').filter(Boolean).pop();
    if (last) say(last);
  } else {
    say(`boot-order check did not run cleanly (exit ${c.status ?? c.signal}), not blocking: ${out.split('\n').slice(-3).join(' | ').slice(0, 300)}`);
  }
  return null;
}
const CYCLES_MSG = 'boot-order check failed: an import cycle reads a binding before it is initialised, so the dev server '
  + '(the :5999 preview) crashes at load (stuck at 0 %) even though tsc / vite build pass. Fix: never read a cycle '
  + 'partner\'s exports at module top level (fill registries lazily), or move the shared value into a leaf module. '
  + 'Details: node src/terrain/smoke/cycles.mjs --cycles; --trace src/x.ts shows how main reaches a module.';

const conflictFiles = () => git(['diff', '--name-only', '--diff-filter=U'], cwd).out;

/** Squash the lane branch into one commit on its merge-base with main, then rebase it onto main. */
function squashAndRebase() {
  git(['add', '-A'], cwd);
  if (git(['diff', '--cached', '--quiet'], cwd).code !== 0) {
    const c = git(['commit', '-q', '-m', `wip(${lane}): ${id}`], cwd);
    if (c.code !== 0) fail(1, 'could not commit the work in progress', c.out + c.err);
  }
  const base = git(['merge-base', 'HEAD', 'main'], cwd).out;
  const ahead = Number(git(['rev-list', '--count', `${base}..HEAD`], cwd).out || 0);
  if (ahead > 1) {
    git(['reset', '-q', '--soft', base], cwd);
    const c = git(['commit', '-q', '-m', `wip(${lane}): ${id} (squashed)`], cwd);
    if (c.code !== 0) fail(1, 'could not squash the lane branch', c.out + c.err);
  }
  if (git(['merge-base', '--is-ancestor', 'main', 'HEAD'], cwd).code === 0) return;
  say('rebasing onto main…');
  const r = git(['rebase', 'main'], cwd);
  if (r.code !== 0) {
    return conflictFiles() || r.out + r.err;
  }
  return null;
}

// 1–2: squash + rebase
let conflict = squashAndRebase();
if (conflict) {
  fail(2, 'rebase conflict with main. The rebase is left in progress in your worktree. Resolve every conflicted file '
    + '(keep BOTH sides\' intent; other lanes\' code must keep working), `git add` them, `git rebase --continue`, then run land.mjs again.',
    `Conflicted files:\n${conflict}`);
}
const diffToMain = git(['diff', '--stat', 'main', 'HEAD'], cwd).out;
if (!diffToMain) {
  say('nothing to land: your branch equals main.');
  process.exit(0);
}

// 2b (T1, ASK-T8-mxpxvlfy): allocation-free rewrite of the landing lane's OWN src files (scripts/perf/nogc.mjs):
// Math.hypot → len2 / len3, three update ranges → core/nogc (same evaluation order, arguments untouched). It lands in
// this commit; if the typecheck fails in a swept file the sweep is reverted (and reported to T1), never the lane's work.
// Off: --no-sweep or control/config.json "nogcSweep": false.
let sweep = null;
if (!flag('no-sweep') && cfg.nogcSweep !== false) {
  try {
    const top = git(['rev-parse', '--show-toplevel'], cwd).out || cwd;
    const { sweepLane } = await import('../perf/nogc.mjs');
    sweep = sweepLane(top, lane);
    if (sweep.files.length) {
      say(`nogc sweep: ${sweep.hypot} Math.hypot → len2/len3, ${sweep.ranges} update ranges → core/nogc in ${sweep.files.length} of your files (no per-call garbage; files changed on disk: re-read before editing them)`);
    }
    if (sweep.manual.rapierHot) {
      say(`nogc: ${sweep.manual.rapierHot} Rapier getters without a target in per-frame methods of your files (a new object per call): node scripts/perf/nogc.mjs --list --mine --manual`);
    }
  } catch (e) {
    say(`nogc sweep skipped: ${String(e?.message || e).split('\n')[0]}`);
    sweep = null;
  }
}

// 3: gates
let r = run('npm', ['run', 'typecheck'], 'typecheck (whole project, must be clean)');
if (!r.ok && sweep?.files.length && sweep.files.some((f) => r.out.includes(f + '(') || r.out.includes(f.replace(/\//g, '\\') + '('))) {
  const first = (r.out.split('\n').find((l) => /error TS\d+/.test(l)) || '').trim();
  for (let i = 0; i < sweep.files.length; i += 40) git(['checkout', '--', ...sweep.files.slice(i, i + 40)], cwd);
  appendLine(join(CTRL, 'alerts.md'), `- ${new Date().toISOString()} ${lane} ${id}: nogc sweep broke the typecheck, reverted (T1: fix scripts/perf/nogc.mjs): ${first.slice(0, 300)}`);
  say('the nogc sweep broke the typecheck in a swept file: reverted the sweep (reported to T1), typechecking again…');
  sweep = null;
  r = run('npm', ['run', 'typecheck'], 'typecheck without the sweep');
}
if (!r.ok) fail(3, 'typecheck failed. Fix every error (in your lane worktree the whole project must be clean), then land again.', r.out);
let cyc = cyclesGate();
if (cyc) fail(3, CYCLES_MSG, cyc);

// Part-4 rule (user): BUILD, don't test. The typecheck above is the gate; a build or a smoke run only on request.
let perf = null;
if (flag('build')) {
  r = run('npm', ['run', 'build'], 'build');
  if (!r.ok) fail(4, 'build failed.', r.out);
}
if (flag('smoke')) {
  r = run(process.execPath, ['scripts/smoke.mjs', '--tag', `land-${lane}`, '--seconds', '3'], 'smoke test (build + headless run; may wait for a slot)', 25);
  const jsonStart = r.out.lastIndexOf('\n{\n') >= 0 ? r.out.lastIndexOf('\n{\n') + 1 : r.out.indexOf('{');
  let sum = null;
  try {
    sum = JSON.parse(r.out.slice(jsonStart));
  } catch {}
  if (!r.ok || !sum || !sum.ok) {
    fail(4, 'smoke test failed (build error or page errors). Read the output, fix, land again.', r.out);
  }
  const info = sum.runs?.[0]?.info;
  perf = info ? { calls: info.calls, triangles: info.triangles, bodies: info.bodies, heapMB: info.heapMB, programs: info.programs } : null;
  const overlay = sum.runs?.[0]?.errorOverlay;
  if (overlay && overlay.trim()) {
    appendLine(join(CTRL, 'alerts.md'), `- ${new Date().toISOString()} ${lane} ${id}: error overlay during land smoke: ${overlay.trim().slice(0, 400).replace(/\n/g, ' | ')}`);
    say('WARNING: the debug error overlay showed errors (recorded in control/alerts.md). Fix them if they are yours.');
  }
}

if (dry) {
  say('dry run: gates passed, not landing.');
  process.exit(0);
}

// 4: lock, catch up with main if it moved
const release = await acquireLock('land', `${lane} ${id}`, { log: say });
let releasedOk = false;
const bail = (code, msg, extra) => {
  release();
  fail(code, msg, extra);
};
try {
  if (git(['merge-base', '--is-ancestor', 'main', 'HEAD'], cwd).code !== 0) {
    say('main moved while testing: catching up…');
    const c = squashAndRebase();
    if (c) bail(2, 'rebase conflict with main (it moved while you were testing). Resolve, `git rebase --continue`, land again.', `Conflicted files:\n${c}`);
    r = run('npm', ['run', 'typecheck'], 'typecheck again');
    if (!r.ok) bail(3, 'typecheck failed after catching up with main.', r.out);
    cyc = cyclesGate();
    if (cyc) bail(3, 'after catching up with main: ' + CYCLES_MSG, cyc);
    if (flag('build')) {
      r = run('npm', ['run', 'build'], 'build again');
      if (!r.ok) bail(4, 'build failed after catching up with main.', r.out);
    }
  }

  // 5: one commit with the endpoint bump
  git(['reset', '-q', '--soft', 'main'], cwd);
  const epPath = join(cwd, 'public', 'endpoint.md');
  let ep = readFileSync(epPath, 'utf8');
  const mainEp = readFileSync(join(MAIN, 'public', 'endpoint.md'), 'utf8');
  const ver = (s) => Number((/^Endpoint version:\s*(\d+)/m.exec(s) || [])[1] || 0);
  const N = Math.max(ver(ep), ver(mainEp)) + 1;
  const d = new Date();
  const date = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  ep = ep.replace(/^Endpoint version:.*$/m, `Endpoint version: ${N} · ${date}`);
  const clHead = /^## Changelog.*$/m.exec(ep);
  if (!clHead) bail(1, 'public/endpoint.md has no "## Changelog" heading.');
  const at = clHead.index + clHead[0].length;
  const entry = `\n\n- **v${N} · ${date}:** ${changelog.replace(/^\s+/, '')}`;
  ep = ep.slice(0, at) + entry + ep.slice(at).replace(/^\n+/, '\n\n');
  // generated part-4 features section
  const fragDir = join(cwd, 'public', 'endpoint', 'features');
  if (existsSync(fragDir)) {
    const frags = readdirSync(fragDir).filter((f) => f.endsWith('.md')).sort()
      .map((f) => readFileSync(join(fragDir, f), 'utf8').trim()).filter(Boolean);
    const body = frags.length ? frags.join('\n\n') : '_Nothing yet._';
    const B = '<!-- features:begin -->';
    const E = '<!-- features:end -->';
    if (ep.includes(B) && ep.includes(E)) {
      ep = ep.slice(0, ep.indexOf(B) + B.length) + '\n\n' + body + '\n\n' + ep.slice(ep.indexOf(E));
    }
  }
  writeFileSync(epPath, ep);
  git(['add', '-A'], cwd);
  const swept = sweep?.files.length ? `nogc sweep: ${sweep.hypot} Math.hypot → len2/len3, ${sweep.ranges} update ranges → core/nogc (${sweep.files.length} files)\n\n` : '';
  const msg = `${title}\n\n${changelog}\n\n${swept}Lane ${lane} · ${id} · endpoint v${N}\n\nCo-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>\n`;
  const msgFile = join(CTRL, 'locks', `msg-${lane}.txt`);
  writeFileSync(msgFile, msg);
  const c = git(['commit', '-q', '-F', msgFile], cwd);
  if (c.code !== 0) bail(1, 'commit failed', c.out + c.err);
  const hash = git(['rev-parse', '--short', 'HEAD'], cwd).out;

  // fast-forward main (the main checkout is what the live preview serves)
  const dirty = git(['status', '--porcelain', '-uno'], MAIN).out;
  if (dirty) bail(5, `the main checkout (${MAIN}) has local changes: nobody may edit it. Tell the control room. Your commit ${hash} is safe on lane/${lane}.`, dirty);
  let ff = null;
  for (let i = 0; i < 4; i++) {
    ff = git(['merge', '--ff-only', '-q', `lane/${lane}`], MAIN);
    if (ff.code === 0) break;
    await new Promise((res) => setTimeout(res, 4000)); // OneDrive may hold a file briefly
  }
  if (ff.code !== 0) bail(1, 'fast-forward of main failed', ff.out + ff.err);

  // 6: push (throttled), record
  const lastPush = readJson(join(CTRL, 'last-push.json'), { at: 0 });
  const every = cfg.pushEveryMin;
  let pushed = false;
  if (every === 0 || (every > 0 && Date.now() - lastPush.at > every * 60_000)) {
    const branch = cfg.pushBranch && cfg.pushBranch !== 'main' ? cfg.pushBranch : 'part4'; // never the live app
    const p = git(['push', '-q', 'origin', `main:refs/heads/${branch}`], MAIN, { timeout: 180_000 });
    if (p.code === 0) {
      pushed = true;
      writeJson(join(CTRL, 'last-push.json'), { at: Date.now(), hash });
    } else {
      appendLine(join(CTRL, 'alerts.md'), `- ${new Date().toISOString()} push failed: ${(p.err || p.out).slice(0, 300)}`);
    }
  }
  const s = laneState(lane);
  setLaneState(lane, { lands: [...(s.lands || []), { hash, version: N, id, title, at: new Date().toISOString() }].slice(-50), lastLand: hash });
  appendLine(join(CTRL, 'landed.log'), `${new Date().toISOString()}\t${lane}\t${id}\t${hash}\tv${N}\t${title}`);
  if (perf) {
    appendLine(join(CTRL, 'perf', 'trend.jsonl'), JSON.stringify({ at: new Date().toISOString(), lane, id, hash, ...perf }));
    const base = readJson(join(CTRL, 'perf', 'baseline.json'));
    if (!base) writeJson(join(CTRL, 'perf', 'baseline.json'), { ...perf, hash, note: 'first land; refresh deliberately' });
    else {
      const warn = [];
      if (perf.calls > base.calls * 1.25) warn.push(`draw calls ${base.calls} → ${perf.calls}`);
      if (perf.triangles > base.triangles * 1.3) warn.push(`triangles ${base.triangles} → ${perf.triangles}`);
      if (perf.heapMB && base.heapMB && perf.heapMB > base.heapMB * 1.4) warn.push(`heap ${base.heapMB} → ${perf.heapMB} MB`);
      if (warn.length) appendLine(join(CTRL, 'alerts.md'), `- ${new Date().toISOString()} PERF ${lane} ${id} ${hash}: ${warn.join(', ')} (default scenario vs baseline)`);
    }
  }
  release();
  releasedOk = true;
  console.log(`\n[land] LANDED ${hash} on main as endpoint v${N}${pushed ? ` (pushed to origin/${cfg.pushBranch || 'part4'})` : ' (push batched)'}: ${title}`);
} catch (e) {
  if (!releasedOk) release();
  fail(1, String(e?.stack || e));
}
