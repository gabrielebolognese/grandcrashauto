#!/usr/bin/env node
/**
 * Z11 · The merge referee: checks every merge on main by itself, finds the one that broke something, takes it back and
 * files the repro task with its lane. No Claude session, no tokens: a loop in its own terminal tab and worktree.
 *
 *   node scripts/lanes/referee.mjs            the loop (start.ps1 opens it; does nothing while config "on" is false)
 *   node scripts/lanes/referee.mjs --once     one pass over whatever is due now, even when "on" is false
 *   node scripts/lanes/referee.mjs --full     the same + the full run now (--once --full: just that)
 *   node scripts/lanes/referee.mjs --dry      a revert is prepared and verified, never published; no task is filed;
 *                                             its own state file, so a dry run changes nothing for the real one
 *
 * Switch: C:/gca/control/config.json → "referee": { "on": true } (every knob: DEFAULT_CONFIG in paths.mjs, read live).
 * Worktree: C:/gca/ref, detached (setup.ps1 creates it). Only this script uses it: checkouts there drop local changes.
 *
 * Every merge (scripts/health.mjs --step …, on main's newest commit; merges that arrive during a run share the next):
 *   typecheck, static                at once
 *   smoke, overlap, perf compare     when the PC is calm (CPU below maxCpu, nobody filming from the live preview)
 * Perf compares with control/referee/perf-main.json = main as last accepted, NOT the committed perf/baseline.json: a
 * slow drift adds up against it until it fails; then a task is filed and the numbers are accepted, so it reports once.
 * Every fullEveryMerges merges (or fullEveryHours): the full run (phone tour, 12 rotating scenarios, leak loops, hitch
 * tour, draw audit, bundle, load, fuzz soak), in the quiet hours unless it is long overdue.
 *
 * A step that fails (health.mjs has already tried it twice):
 *   1. same failure as before → its task is already filed, nothing new
 *   2. blame: bisect the merges since the step last passed; first `?no=<features they touched>` narrows them down
 *   3. control run: the merge before the culprit must PASS on this machine now; otherwise nobody is blamed
 *   4. step in `revertOn` → revert on top of main, typecheck + the failed step must pass there, then under the land lock:
 *      endpoint bump, HEALTH-LOG entry, fast-forward main, push (like land.mjs). Never reverted: a revert, a merge that
 *      touches the lane / health scripts, a commit no lane landed, anything later work conflicts with, or more than
 *      maxRevertsPerDay in 24 h
 *   5. a FIX- task at the top of the owner lane's queue (T1's when that lane's runner is stopped) + control/alerts.md
 * "No verdict" (timeouts while other programs hog the CPU, smoke skipped) never blames anyone: tried again later.
 *
 * Files in control/referee/: state.json (per step: last good / last tested commit, open failure), alive.json
 * (heartbeat, status.mjs shows it), log.jsonl (every verdict), reports/*.md (full output + repro), health/ (last.json,
 * history.jsonl, fuzz.json, soak-strip.png).
 */
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  CTRL, LANES, MAIN, ROOT, acquireLock, appendLine, config, ensureDir, git, laneState, pushQueueTop, readJson,
  refereeAlive, refereeDir as DIR, writeJson,
} from './paths.mjs';
import { bumpEndpoint, fastForwardMain, pushMain } from './mainline.mjs';
import { BROWSER, FULL, QUICK, cpuBusy } from '../lib/healthRun.mjs';
import { loadOwners } from '../lib/owners.mjs';

const ONCE = process.argv.includes('--once');
const DRY = process.argv.includes('--dry');
let fullNow = process.argv.includes('--full');
const REF = join(ROOT, 'ref');
const STATE = join(DIR, DRY ? 'state-dry.json' : 'state.json');
const PERF_BASE = join(DIR, DRY ? 'perf-main-dry.json' : 'perf-main.json');
const CHEAP = ['typecheck', 'static'];
const EVERY_MERGE = QUICK.filter((s) => BROWSER.has(s)); // smoke, overlap, perf
const FULL_ONLY = FULL.filter((s) => !QUICK.includes(s));
/** Steps whose verdict means the same on an older commit. (perf / leak / hitch / audit / load drift; fuzz draws its
 * commands from the registries, so the same seed plays another sequence on another commit.) */
const BISECT = new Set(['typecheck', 'static', 'smoke', 'overlap', 'mobile', 'scenarios']);
const EXACT = new Set(CHEAP); // no control run needed: these cannot flake
/** Kept from main when a merge is taken back: history, notes, measurements. */
const KEEP = /^(public\/endpoint\.md|TODO\.md|GAME_OVERVIEW\.md|docs\/|health\/|perf\/)/;
/** A merge that touches these is never reverted by a script: it may be the referee's own ground. */
const HANDS_OFF = /^scripts\/(lanes|lib)\/|^scripts\/(health|smoke)\.mjs$|^\.githooks\//;
/** ctx.perf owner names that are systems, not feature folders → their lane (SPEC-PART4 §3). */
const SYSTEM_LANE = {
  terrain: 'T3', env: 'T3', sky: 'T3', water: 'T3', highways: 'T5', world: 'T5', props: 'T5', towers: 'T5', vehicle: 'T6',
  planes: 'T7', breakup: 'T7', missiles: 'T7', npcs: 'T8', walk: 'T8', fx: 'T8', audio: 'T8',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const short = (h) => String(h ?? '').slice(0, 8);
const one = (s, n = 300) => String(s ?? '').replace(/\s+/g, ' ').replace(/[⟨⟩]/g, '').trim().slice(0, n);
const say = (s) => console.log(`[${new Date().toLocaleTimeString('en-GB')} referee] ${s}`);
const uniq = (a) => [...new Set(a)];

let S = null; // state.json
const save = () => writeJson(STATE, S);
let doing = 'starting';
const beat = () => writeJson(join(DIR, 'alive.json'), { at: new Date().toISOString(), pid: process.pid, doing });
const now = (what) => {
  doing = what;
  beat();
  process.stdout.write(`\x1b]0;referee · ${what}\x07`);
};
const log = (o) => appendLine(join(DIR, 'log.jsonl'), JSON.stringify({ at: new Date().toISOString(), ...o }));
const alert = (s) => appendLine(join(CTRL, 'alerts.md'), `- ${new Date().toISOString()} REFEREE ${one(s, 600)}`);

// ---------------------------------------------------------------- git
const mainHead = () => git(['rev-parse', 'main'], MAIN).out;
/** Commits after `a` up to `b`, oldest first (main is linear: one commit = one merge). */
const merges = (a, b) => git(['rev-list', '--reverse', `${a}..${b}`], REF).out.split('\n').filter(Boolean);
const filesOf = (h) => git(['show', '--format=', '--name-only', h], REF).out.split('\n').filter(Boolean);
const titleOf = (h) => git(['show', '-s', '--format=%s', h], REF).out;
const describe = (h, o) => {
  const l = o.lane(h);
  return `${short(h)} "${titleOf(h)}"${l ? ` (${l.lane} ${l.id})` : ''}`;
};

/** Put the referee's own worktree on `hash`; whatever the last run left there goes (its perf lines are kept first). */
function checkout(hash) {
  if (git(['rev-parse', '--abbrev-ref', 'HEAD'], REF).out !== 'HEAD') throw new Error(`${REF} is on a branch, not detached: refusing to touch it`);
  const fresh = git(['diff', '-U0', '--', 'perf/history.jsonl'], REF).out.split('\n').filter((l) => /^\+\{/.test(l)).map((l) => l.slice(1));
  if (fresh.length) appendLine(join(CTRL, 'perf', 'history.jsonl'), fresh.join('\n'));
  git(['revert', '--quit'], REF);
  const r = git(['checkout', '-q', '--force', '--detach', hash], REF);
  if (r.code !== 0) throw new Error(`checkout ${short(hash)}: ${r.err}`);
}

// ---------------------------------------------------------------- the machine
/** Why the browser steps have to wait, or null. */
async function busyWith(cfg) {
  if (cfg.waitForFilming) {
    const r = spawnSync('powershell', ['-NoProfile', '-Command', "@(Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | ? { $_.CommandLine -match 'film\\.mjs' }).Count"], { encoding: 'utf8', timeout: 60_000 });
    if (Number(r.stdout) > 0) return 'film.mjs is recording';
  }
  const cpu = await cpuBusy(8000);
  return cpu > cfg.maxCpu ? `CPU ${cpu} % busy` : null;
}

/** Wait (≤ 2 h) for a calm PC between two runs of one investigation. False = still busy. */
async function calm() {
  for (const t0 = Date.now(); Date.now() - t0 < 2 * 3600_000; ) {
    const why = await busyWith(config().referee);
    if (!why) return true;
    now(`waiting for a calm PC: ${why}`);
    await sleep(120_000);
  }
  return false;
}

// ---------------------------------------------------------------- running steps
let child = null;
/** health.mjs --step … on `hash` → { step: result } (missing = not reached), or null when it could not run at all. */
async function runSteps(hash, steps, extra = []) {
  checkout(hash);
  const out = join(DIR, 'run.json');
  if (existsSync(out)) unlinkSync(out);
  const cfg = config();
  const env = { ...process.env, GCA_HEALTH_DIR: ensureDir(join(DIR, 'health')), SMOKE_SLOTS: String(cfg.smokeSlots ?? 1), HEAVY_SLOTS: String(cfg.heavySlots ?? 2) };
  delete env.GCA_LANE; // not a lane session: no smoke budget
  delete env.GCA_TASK;
  now(`${steps.join(', ')} @ ${short(hash)}`);
  await new Promise((done) => {
    child = spawn(process.execPath, [join(REF, 'scripts', 'health.mjs'), '--step', steps.join(','), '--out', out, ...extra], { cwd: REF, env, stdio: 'inherit' });
    child.on('error', done);
    child.on('exit', done);
  });
  child = null;
  const j = readJson(out);
  if (!j) return null; // another health run holds the lock, or it was stopped
  if (steps.includes('scenarios') && !extra.includes('--scenarios')) S.scenarioCursor = j.scenarioCursor;
  return j.steps;
}

/** One step on another commit, exactly as it ran before (`args` of the result that failed). null = no verdict. */
async function stepAt(hash, step, args = []) {
  if (BROWSER.has(step) && !(await calm())) return null;
  const r = (await runSteps(hash, [step], args))?.[step] ?? null;
  return r && r.ok !== null ? r : null;
}

/** What failed, without the numbers: the same text = the same failure. */
function signature(step, r) {
  return String(EXACT.has(step) ? r.detail || r.notes : r.notes).toLowerCase()
    .replace(/https?:\/\/\S+/g, '').replace(/[\w.-]+\.js\b/g, 'js').replace(/[\d.]+/g, '#').replace(/\s+/g, ' ').slice(0, 1500);
}

// ---------------------------------------------------------------- blame
/** `name` of the feature folders these commits touched (what `?no=` takes) → the commits that touched each. */
function featuresIn(range, head) {
  const out = new Map();
  for (const h of range) {
    for (const f of uniq(filesOf(h).map((p) => /^src\/features\/([^/_][^/]*)\//.exec(p)?.[1]).filter(Boolean))) {
      const src = git(['show', `${head}:src/features/${f}/index.ts`], REF).out;
      const name = /\bname:\s*['"]([^'"]+)['"]/.exec(src.slice(Math.max(0, src.indexOf('registerFeature('))))?.[1] ?? /const NAME\s*=\s*['"]([^'"]+)['"]/.exec(src)?.[1] ?? f;
      out.set(name, [...(out.get(name) ?? []), h]);
    }
  }
  return out;
}

/**
 * The merge that broke `step`, out of `range` (oldest first; `base` = the commit before it, where the step last
 * passed). Returns { culprit, note }: culprit null = nobody can be blamed, note says why.
 */
async function blame(step, r, base, range, isBad) {
  const at = (i) => (i < 0 ? base : range[i]);
  let lo = -1;
  let hi = range.length - 1;
  let loSeen = EXACT.has(step);
  let hiSeen = true;
  let note = '';
  if (step === 'smoke' && range.length > 2) {
    // cheap first cut (Z00 kill switches): is it one of the features these merges touched?
    const feats = featuresIn(range, at(hi));
    if (feats.size) {
      const x = await stepAt(at(hi), step, ['--params', `no=${[...feats.keys()].join(',')}`]);
      if (x?.ok) {
        const idx = uniq([...feats.values()].flat()).map((h) => range.indexOf(h)).sort((a, b) => a - b);
        lo = idx[0] - 1;
        hiSeen = idx[idx.length - 1] === hi;
        hi = idx[idx.length - 1];
        note = `gone with ?no=${[...feats.keys()].join(',')}. `;
      }
    }
  }
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    const x = await stepAt(at(mid), step, r.args);
    if (!x) return { culprit: null, note: `${note}bisect stopped: no verdict on ${short(at(mid))}` };
    if (isBad(x)) [hi, hiSeen] = [mid, true];
    else [lo, loSeen] = [mid, true];
  }
  if (!hiSeen) {
    const x = await stepAt(at(hi), step, r.args);
    if (!x || !isBad(x)) return { culprit: null, note: `${note}${short(at(hi))} was the suspect, but it passes` };
  }
  if (!loSeen) {
    const x = await stepAt(at(lo), step, r.args); // the control run
    if (!x) return { culprit: null, note: `${note}no verdict on the merge before the suspect ${short(at(hi))}` };
    if (isBad(x)) return { culprit: null, note: `${note}it fails on ${short(at(lo))} too, which passed before: not one of these merges (the machine, the date, chance?)` };
  }
  return { culprit: at(hi), note: `${note}${short(at(lo))} passes, ${short(at(hi))} fails` };
}

// ---------------------------------------------------------------- taking a merge back
function whyNotRevert(step, culprit, owners) {
  const cfg = config().referee;
  if (!cfg.revert) return 'reverts are switched off (config referee.revert)';
  if (!cfg.revertOn.includes(step)) return `a failing ${step} step files a task only (config referee.revertOn)`;
  const l = owners.lane(culprit);
  if (!l || !LANES.includes(l.lane)) return 'no lane landed it';
  if (l.id.startsWith('REVERT-')) return 'it is itself a revert';
  const own = filesOf(culprit).find((p) => HANDS_OFF.test(p));
  if (own) return `it changes ${own}, the referee's own ground`;
  const day = S.reverts.filter((x) => Date.now() - Date.parse(x.at) < 86400_000).length;
  if (day >= cfg.maxRevertsPerDay) return `${day} merges were taken back in 24 h already (config referee.maxRevertsPerDay)`;
  return null;
}

/** HEALTH-LOG entry (format at the top of that file), newest first. */
function logEntry(step, r, culprit, culpritTxt, lane) {
  const f = join(REF, 'docs', 'part4', 'HEALTH-LOG.md');
  if (!existsSync(f)) return;
  const s = readFileSync(f, 'utf8');
  const at = s.search(/^## \d{4}-/m);
  const entry = `## ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC · referee · main ${short(culprit)} · RED, taken back
- Checks: ${step} FAIL (twice; the merge before it passes)
- Broke: ${one(r.notes, 400)}
  Repro on ${short(culprit)}: \`${r.repro}\` · owner ${lane}
- Action: reverted ${culpritTxt}, task FIX-${short(culprit)}-${step} filed

`;
  writeFileSync(f, at < 0 ? `${s.trimEnd()}\n\n${entry}` : s.slice(0, at) + entry + s.slice(at));
}

/** { hash, version } = main no longer contains `culprit` · { fixed } = main is fine again by itself · { why } = not done. */
async function takeBack(head, culprit, step, r, owners) {
  const { lane, id } = owners.lane(culprit);
  const title = titleOf(culprit);
  let tested = head; // where the step is known to fail
  for (let round = 0; round < 3; round++) {
    const cur = mainHead();
    if (cur !== tested) {
      const x = await stepAt(cur, step, r.args);
      if (!x) return { why: `no verdict on main ${short(cur)}` };
      if (x.ok) return { fixed: cur };
      tested = cur;
    }
    checkout(cur);
    git(['revert', '--no-commit', culprit], REF); // endpoint.md always conflicts: main's version wins (KEEP)
    const touched = uniq([
      ...git(['diff', '--name-only', '--diff-filter=U'], REF).out.split('\n'),
      ...git(['diff', '--name-only', '--no-renames', 'HEAD'], REF).out.split('\n'),
    ].filter(Boolean));
    for (const p of touched.filter((x) => KEEP.test(x))) {
      if (git(['cat-file', '-e', `${cur}:${p}`], REF).code === 0) git(['checkout', cur, '--', p], REF);
      else git(['rm', '-q', '-f', '--', p], REF);
    }
    const stuck = git(['diff', '--name-only', '--diff-filter=U'], REF).out;
    if (stuck) return { why: `later merges changed the same lines: ${one(stuck, 200)}` };
    if (git(['diff', '--cached', '--quiet'], REF).code === 0) return { why: 'nothing of it is left on main' };
    logEntry(step, r, culprit, describe(culprit, owners), lane);
    const N = bumpEndpoint(REF, `Taken back for now: "${title}" broke the game (${step} check). Its terminal is fixing it; everything else stays as it was.`);
    git(['add', '--', 'public/endpoint.md', 'docs/part4/HEALTH-LOG.md'], REF);
    const msg = join(ensureDir(join(CTRL, 'locks')), 'msg-referee.txt');
    writeFileSync(msg, `Taken back: ${title}\n\nThis reverts commit ${culprit}: the ${step} check fails with it and passes without it.\n${one(r.notes, 500)}\n\nLane T1 · REVERT-${id} · endpoint v${N}\n`);
    const c = git(['commit', '-q', '-F', msg], REF);
    if (c.code !== 0) return { why: `commit failed: ${one(c.err || c.out)}` };
    const rev = git(['rev-parse', 'HEAD'], REF).out;

    // the proof, before main sees it
    for (const s of uniq(['typecheck', step])) {
      const x = await stepAt(rev, s, s === step ? r.args : []);
      if (!x) return { why: `no verdict on main without it (${s})` };
      if (!x.ok) return { why: `${s} fails on main without it too: ${one(x.notes, 200)}` };
    }
    if (DRY) return { why: `--dry: the revert ${short(rev)} is ready in ${REF} and passes, not published` };

    const release = await acquireLock('land', `referee revert ${short(culprit)}`, { log: say });
    try {
      if (mainHead() !== cur) {
        say('main moved while the revert was checked: once more on top of it');
        continue;
      }
      const bad = await fastForwardMain(rev);
      if (bad) return { why: bad.dirty ? `the main checkout has local changes: ${one(bad.dirty, 200)}` : `fast-forward failed: ${one(bad.error)}` };
      pushMain(config(), short(rev));
      appendLine(join(CTRL, 'landed.log'), `${new Date().toISOString()}\tT1\tREVERT-${id}\t${short(rev)}\tv${N}\tTaken back: ${title}`);
    } finally {
      release();
    }
    S.reverts = [...S.reverts, { at: new Date().toISOString(), hash: rev, culprit, step }].slice(-50);
    save();
    return { hash: rev, version: N };
  }
  return { why: 'main kept moving: three tries' };
}

// ---------------------------------------------------------------- filing the task
/** The lane whose queue is read: `lane`, or T1 when that lane is paused / its runner has been silent for 12 h. */
function reader(lane) {
  if (!LANES.includes(lane)) return 'T1';
  const st = laneState(lane);
  const silent = st.status !== 'running' && !(Date.now() - Date.parse(st.updated ?? 0) < 12 * 3600_000);
  return silent || (config().paused || []).includes(lane) ? 'T1' : lane;
}

/** Lane of the first perf owner compare.mjs names ("owner: ships +12, sky +3"). */
function perfLane(detail, owners) {
  for (const m of detail.matchAll(/owners?(?: p95)?: ([^\n]+)/g)) {
    for (const x of m[1].split(', ')) {
      const n = /^([\w.-]+)/.exec(x.trim())?.[1];
      const l = owners.featLane.get(n) ?? SYSTEM_LANE[n];
      if (LANES.includes(l)) return l;
    }
  }
  return null;
}

/** The report with everything a fixing session needs + the newest screenshots of the failed run. Returns its path. */
function report(name, body) {
  const dir = ensureDir(join(DIR, 'reports'));
  const f = join(dir, `${name}.md`);
  const shots = join(REF, '.smoke', 'health');
  const names = existsSync(shots) ? readdirSync(shots).filter((x) => x.endsWith('.png')).slice(0, 12) : [];
  if (names.length) {
    const to = ensureDir(join(dir, name));
    for (const n of names) {
      try {
        copyFileSync(join(shots, n), join(to, n));
      } catch {
        /* a screenshot less */
      }
    }
    body += `\n\nScreenshots of the last browser run: ${to.replace(/\\/g, '/')}/`;
  }
  writeFileSync(f, body + '\n');
  return f.replace(/\\/g, '/');
}

// ---------------------------------------------------------------- one failed step
/** Returns true when main changed (a merge was taken back): the other results of this run are about an old main. */
async function failed(head, step, r) {
  const st = S.steps[step];
  const sig = signature(step, r);
  if (st.open && st.open.sig === sig) {
    say(`${step}: still the failure of ${short(st.open.commit)} (task ${st.open.task})`);
    st.at = head;
    return false;
  }
  const before = st.open;
  const isBad = (x) => x.ok === false && (!before || signature(step, x) === sig);
  const base = before ? st.at : st.good;
  const range = base ? merges(base, head) : [];
  const owners = loadOwners(REF, { branchLane: null });
  say(`${step} FAILS on ${short(head)}: ${one(r.notes)}`);
  let culprit = null;
  let note = base ? '' : 'it has not passed since the referee started: no merge to blame';
  if (range.length && BISECT.has(step)) ({ culprit, note } = await blame(step, r, base, range, isBad));
  else if (range.length === 1) [culprit, note] = [range[0], 'the only merge since it last passed'];
  else if (range.length) note = `one of the ${range.length} merges since it last passed`;

  let back = null;
  const no = culprit ? whyNotRevert(step, culprit, owners) : null;
  if (culprit && !no) {
    say(`taking back ${describe(culprit, owners)}`);
    back = await takeBack(head, culprit, step, r, owners);
    if (back.fixed) {
      say(`${step} passes on the newer main ${short(back.fixed)}: already fixed, nothing to take back`);
      log({ step, head: short(head), verdict: 'fixed meanwhile', culprit: short(culprit), by: short(back.fixed) });
      return true; // main moved on: everything is due again there
    }
  }
  const undone = back?.hash ? back : null;
  const kept = undone || !culprit ? '' : back?.why ?? no;
  const owner = (culprit && owners.lane(culprit)?.lane) || (step === 'perf' ? perfLane(r.detail ?? '', owners) : null) || 'T1';
  const lane = reader(owner);
  const task = `FIX-${short(culprit ?? head)}-${step}`;
  const what = culprit ? describe(culprit, owners) : `main ${short(head)}`;
  const file = report(`${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}-${task}`, [
    `# ${task}: the ${step} check fails`,
    `- Broken by: ${culprit ? what : 'not known'} · ${note}`,
    undone
      ? `- Taken back in ${short(undone.hash)} (endpoint v${undone.version}). To bring the work back: \`git revert --no-commit ${short(undone.hash)}\`, \`git checkout HEAD -- public/endpoint.md docs\`, fix, land.`
      : `- Still on main${kept ? `: ${kept}` : ''}`,
    `- Repro (on ${short(culprit ?? head)}): \`${r.repro}\``,
    `- Owner: ${owner}${lane !== owner ? ` (its runner is stopped: filed with ${lane})` : ''}`,
    ...(range.length ? ['', `Merges since it last passed (${short(base)}):`, ...range.slice(-30).map((h) => `- ${describe(h, owners)}`)] : []),
    '', '## What it said', '', '```', String(r.detail || r.notes).slice(0, 12000), '```',
  ].join('\n'));
  const line = `${step} check fails: ${one(r.notes, 260)} · ${undone ? `${what} was TAKEN BACK in ${short(undone.hash)}: bring it back fixed` : culprit ? `broken by ${what}, still on main` : `cause not known (${one(note, 120)})`} · repro and how-to: ${file}`;
  if (DRY) say(`--dry, not filed: - [ ] ${task} ${line}`);
  else {
    await pushQueueTop(lane, `- [ ] ${task} ${one(line, 900)}`, 'referee');
    alert(`${undone ? 'RED, taken back' : 'RED'} ${task} → ${lane}: ${line}`);
  }
  log({ step, head: short(head), verdict: undone ? 'reverted' : 'filed', culprit: culprit && short(culprit), revert: undone && short(undone.hash), lane, task, note, notes: one(r.notes, 400) });
  say(`${undone ? `taken back in ${short(undone.hash)}, ` : ''}task ${task} filed with ${lane}`);
  if (undone) return true; // `good` stays where it was: main is tested again now
  if (step === 'perf' && /failure\(s\)/.test(r.detail ?? '')) {
    // reported once: from here on these numbers are the baseline
    spawnSync(process.execPath, [join(REF, 'scripts', 'perf', 'compare.mjs'), '--accept', '--last', join(REF, 'perf', 'last.json'), '--baseline', PERF_BASE], { cwd: REF, stdio: 'ignore' });
    Object.assign(st, { good: head, at: head, open: null });
  } else Object.assign(st, { at: head, open: { sig, commit: head, task } });
  return false;
}

/** Run steps on `head` and act on every verdict. */
async function judge(head, steps) {
  const extra = [];
  const good = S.steps.static?.good;
  if (steps.includes('static') && good && good !== head) extra.push('--since', good);
  if (steps.includes('perf')) extra.push('--perf-baseline', PERF_BASE);
  if (steps.includes('scenarios')) extra.push('--scenario-cursor', String(S.scenarioCursor ?? 0));
  const res = await runSteps(head, steps, extra);
  if (!res) {
    say('the health run did not start (another one is going?): again in 5 min');
    await sleep(300_000);
    return;
  }
  for (const s of steps) S.steps[s] ??= {};
  for (const s of steps) {
    const r = res[s];
    if (!r) continue; // not reached (typecheck broke): stays due
    const st = S.steps[s];
    if (r.ok === null) {
      st.retryAt = Date.now() + 20 * 60_000;
      st.nulls = (st.nulls ?? 0) + 1;
      if (st.nulls === 3) alert(`${s} gave no verdict three times on ${short(head)}: ${one(r.notes)}`);
      save();
      continue;
    }
    st.nulls = 0;
    st.retryAt = 0;
    if (r.ok) {
      if (st.open) say(`${s} passes again (${st.open.task})`);
      log({ step: s, head: short(head), verdict: st.open ? 'fixed' : 'ok', ...(r.flake ? { flake: one(r.notes, 300) } : {}) });
      Object.assign(st, { good: head, at: head, open: null });
      save();
      continue;
    }
    const mainChanged = await failed(head, s, r);
    save();
    if (mainChanged) return;
  }
}

// ---------------------------------------------------------------- what is due
/** One group of steps. Returns false when there is nothing to do right now. */
async function pass(cfg) {
  const head = mainHead();
  if (!head) return false;
  const due = (s) => S.steps[s]?.at !== head && !((S.steps[s]?.retryAt ?? 0) > Date.now());
  const cheap = CHEAP.filter(due);
  if (cheap.length) {
    await judge(head, cheap);
    return true;
  }
  const quick = EVERY_MERGE.filter(due);
  // the full run: every N merges or H hours; in the quiet hours unless twice overdue
  S.pending ??= [];
  if (!S.pending.length) {
    const n = S.fullAt ? merges(S.fullAt, head).length : cfg.fullEveryMerges;
    const h = S.fullDate ? (Date.now() - Date.parse(S.fullDate)) / 3600_000 : 0;
    const [from, to] = cfg.quietHours;
    const hour = new Date().getHours();
    const quiet = from <= to ? hour >= from && hour < to : hour >= from || hour < to;
    const load = Math.max(n / cfg.fullEveryMerges, n ? h / cfg.fullEveryHours : 0);
    if (fullNow || load >= (quiet ? 1 : 2)) {
      fullNow = false;
      S.pending = [...FULL_ONLY];
      S.fullAt = head;
      S.fullDate = new Date().toISOString();
      save();
    }
  }
  const full = S.pending.filter((s) => !((S.steps[s]?.retryAt ?? 0) > Date.now()));
  const steps = quick.length ? quick : full;
  if (!steps.length) return false;
  const why = await busyWith(cfg);
  if (why) {
    S.waiting ??= new Date().toISOString();
    if (!S.warned && Date.now() - Date.parse(S.waiting) > 6 * 3600_000) {
      S.warned = true;
      alert(`${steps.join(', ')} on main ${short(head)} have waited 6 h for a calm PC (${why}). Merges are only typechecked until then.`);
    }
    save();
    now(`waiting for a calm PC (${steps.join(', ')} @ ${short(head)}): ${why}`);
    if (!ONCE) await sleep(150_000);
    return false;
  }
  S.waiting = null;
  S.warned = false;
  await judge(head, steps);
  if (!quick.length) {
    S.pending = S.pending.filter((s) => S.steps[s]?.at !== head); // no verdict = still pending
    save();
  }
  return true;
}

// ---------------------------------------------------------------- main
const other = refereeAlive();
if (other) {
  console.log(`a referee is running already (pid ${other.pid}: ${other.doing})`);
  process.exit(3);
}
if (!existsSync(join(REF, 'node_modules'))) {
  console.log(`the referee needs its own worktree ${REF}: powershell -ExecutionPolicy Bypass -File scripts\\lanes\\setup.ps1`);
  process.exit(1);
}
ensureDir(DIR);
S = { steps: {}, reverts: [], ...readJson(STATE, {}) };
const beatTimer = setInterval(beat, 60_000);
const stop = (code) => {
  clearInterval(beatTimer);
  if (child) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); // our own health run + its browser
  try {
    unlinkSync(join(DIR, 'alive.json'));
  } catch {
    /* no heartbeat yet */
  }
  process.exit(code);
};
process.on('SIGINT', () => stop(130));
process.on('SIGBREAK', () => stop(130));
say(`up · worktree ${REF} · ${config().referee.on || ONCE ? 'on' : 'OFF: set "referee": { "on": true } in control/config.json'}${DRY ? ' · --dry' : ''}`);
for (;;) {
  const cfg = config().referee;
  if (!ONCE && (!cfg.on || existsSync(join(CTRL, 'STOP')))) {
    now(cfg.on ? 'paused (STOP file)' : 'off (config referee.on)');
    await sleep(60_000);
    continue;
  }
  let worked = false;
  try {
    worked = await pass(cfg);
  } catch (e) {
    say(`error: ${e?.stack ?? e}`);
    log({ verdict: 'referee error', error: one(e?.stack ?? e, 600) });
    if (ONCE) stop(1);
    await sleep(300_000);
  }
  if (!worked) {
    if (ONCE) break;
    now(`watching main @ ${short(mainHead())}`);
    await sleep(20_000);
  }
}
stop(0);
