#!/usr/bin/env node
/**
 * Z02 · The hitch tour: pokes every risky first-time action and names what stuttered.
 *
 *   node scripts/perf/hitch-tour.mjs [--gpu] [--mobile] [--no-build]       (= one smoke run: build + one Chromium)
 *   node scripts/smoke.mjs --tag <t> --script scripts/perf/hitch-tour.mjs --params perf --quality high   (same tour)
 *
 * Tour (≤ ~4 min of real time): city drive with 10 s of allocation sampling (CDP, top 15 sites, kB/s; budget < 50) →
 * new perf window → drive → FIRST explosion → reset → fly jumbo (first plane) → split → become every registered
 * playable → spawn every spawnable once → teleport to 5 places (60 km away included) → cross origin shifts at speed →
 * FIRST nuke (blast nuke, if registered). After each action: frames, frames over 33 / 50 / 100 ms, the worst frame and
 * the hitch records (ctx.perf: kind shader / gc / physics / upload / render / browser / system + culprit + top owners,
 * owner → lane via SPEC-PART4 §3 and the features' ids). The origin shift's cost (core + listeners) is read too.
 *
 * Targets (desktop --gpu): 0 frames > 100 ms after the title · ≤ 1 frame > 50 ms per action · 0 frames > 33 ms in the
 * windows of the first explosion / first plane / first Become / first nuke · origin shift ≤ 8 ms. Phone: 50 / 100.
 * Z02-b: frames that ran while the teleport / reset fade covered the screen completely (perf.covered) are invisible
 * stalls: reported apart ("behind the fade", ~ in the lists), not judged. The strict 33 ms is relative to the machine:
 * max(33.4, 1.6 × the first drive's visible p50) (a shared iGPU's normal frame is 25–35 ms; phones: floor 50).
 * SwiftShader (no --gpu): every frame is slow, the verdict is informative (exit 0); attribution still works.
 * Output: the table on stdout ("[tour] …"), .smoke/perf/hitch-tour.json, one line in perf/history.jsonl (scenario
 * "hitch-tour"). Env: GCA_TOUR_CPU=<label part> also writes a CPU profile of that action (.smoke/perf/*.cpuprofile).
 */
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { allocSample, cpuSample } from './profile.mjs';
import { CALM } from './scenarios.mjs';
import { parse, runSteps, waitGame } from './suite.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT = join(root, '.smoke', 'perf', 'hitch-tour.json');
const say = (s) => console.log(`[tour] ${s}`);
const MAX_BECOME = 24;
const MAX_SPAWN = 60;
const TOUR_BUDGET_S = 240;

/** Terminal of a feature id (SPEC-PART4 §3). */
function laneOf(id) {
  const m = /^([A-Z]+)(\d+)?/.exec(String(id || ''));
  if (!m) return '';
  const [, p, nStr] = m;
  const n = Number(nStr ?? 0);
  if (p === 'Z' || p === 'HEALTH' || (p === 'U' && (n === 1 || n === 3))) return 'T1';
  if (p === 'U' && n === 2) return 'T2';
  if (p === 'G') return n === 10 ? 'T3' : 'T2';
  if (p === 'W' || p === 'O') return n === 3 ? 'T4' : 'T3';
  if (p === 'B') return n <= 15 ? 'T3' : 'T4';
  if (p === 'E') return 'T4';
  if (p === 'R') return n === 3 ? 'T6' : 'T5';
  if (p === 'S') return n === 1 ? 'T4' : n === 4 ? 'T6' : 'T5';
  if (p === 'D' || p === 'V') return 'T6';
  if (p === 'P' || p === 'X' || p === 'SH') return 'T7';
  if (p === 'H') return 'T8';
  if (p === 'C') return n === 5 ? 'T5' : 'T8';
  if (p === 'F') return [3, 8, 12].includes(n) ? 'T2' : [4, 5, 6, 7, 13].includes(n) ? 'T4' : n >= 16 ? 'T3' : 'T8';
  if (p === 'Y') return [2, 12, 13].includes(n) ? 'T2' : [3, 7, 9].includes(n) ? 'T5' : [6, 8].includes(n) ? 'T6' : [1, 11, 14].includes(n) ? 'T7' : 'T8';
  return '';
}

/** Core system / timing names → their terminal. */
const CORE = {
  env: 'T3', world: 'T5', terrain: 'T3', highways: 'T5', props: 'T5', npcs: 'T8', cars: 'T6', vehicle: 'T6',
  planeModels: 'T7', planes: 'T7', breakup: 'T7', nav: 'T2', camera: 'T2', walker: 'T8', replay: 'T2', missiles: 'T7',
  towers: 'T5', agent: 'T1', fx: 'T8', audio: 'T8', ui: 'T1', garage: 'T6', physics: 'core (Rapier)', input: 'T1',
  focus: 'T1 (streaming focus + origin shift)', quality: 'T1', control: 'T1', tasks: 'T1',
};

function ownerOf(name, features) {
  if (!name) return '';
  if (name.startsWith('cmd:')) return `T1 command ${name.slice(4)}`;
  if (CORE[name]) return `${CORE[name]} ${name}`;
  const fname = name.startsWith('feature:') ? name.slice(8) : name.split('.')[0];
  const f = features[fname];
  if (f) {
    const lane = laneOf(f.ids?.[0]);
    return `${lane ? lane + ' ' : ''}${f.ids?.length ? f.ids.join('/') + ' ' : ''}${name}`;
  }
  return name;
}

/** Where the frame counters stand now. */
const startMark = (page) => page.evaluate(() => ({ frame: window.__game.ctx.perf.frameNo }));

/** Frames + hitch records since `start`. */
const measure = (page, start) =>
  page.evaluate((s) => {
    const p = window.__game.ctx.perf;
    const n = Math.max(0, Math.min(p.count, p.frameNo - s.frame));
    let o33 = 0;
    let o50 = 0;
    let o100 = 0;
    let o200 = 0;
    let max = 0;
    let c100 = 0; // Z02-b: frames under the full-screen fade (invisible stalls) are counted apart
    let cmax = 0;
    const vis = []; // Z02-b: visible frame intervals (p50 + the slow ones: relative strict threshold)
    for (let i = 0; i < n; i++) {
      const ms = p.last(p.frameMs, i);
      if (p.covered && p.last(p.covered, i) === 1) {
        if (ms > 100) c100++;
        if (ms > cmax) cmax = ms;
        continue;
      }
      vis.push(ms);
      if (ms > 33.4) o33++;
      if (ms > 50) o50++;
      if (ms > 100) o100++;
      if (ms > 200) o200++;
      if (ms > max) max = ms;
    }
    const hitches = p.hitches
      .filter((h) => h.frame >= s.frame)
      .map((h) => ({ frame: h.frame, ms: h.ms, kind: h.kind, culprit: h.culprit, top: h.top, marks: h.marks, severe: h.severe, covered: !!h.covered, programs: h.programs ?? null, owners: h.owners ?? null, jsMs: h.jsMs, renderMs: h.renderMs }));
    const c = window.__game.ctx.origin.lastCost;
    const sorted = vis.slice().sort((x, y) => x - y);
    const p50 = sorted.length ? Math.round(sorted[Math.floor(sorted.length / 2)] * 10) / 10 : 0;
    const slow = sorted.filter((ms) => ms > 25).map((ms) => Math.round(ms * 10) / 10);
    return { frames: n, o33, o50, o100, o200, max: Math.round(max * 10) / 10, p50, slow, c100, cmax: Math.round(cmax), hitches, shift: c ? { ...c, at: window.__game.ctx.origin.shifts } : null, state: `${window.__game.game.state}/${window.__game.game.mode}` };
  }, start);

/**
 * The playables and spawnables registered right now. Z02-b: read from the core `registry` dump ("PLAYABLES id (feature)
 * · …", T1's own format): the `become` / `spawn` listings belong to features (G03 regroups them) and change shape.
 */
async function lists(page) {
  const raw = await page.evaluate(() => {
    const c = window.__game.ctx.commands;
    return { dump: c.exec('registry'), blast: c.has('blast') };
  });
  const ids = (head) => {
    const line = raw.dump.split('\n').find((l) => l.startsWith(`${head} `)) ?? '';
    return [...line.slice(head.length + 1).matchAll(/(?:^|·\s)([a-z0-9_.:-]+) \(/g)].map((m) => m[1]);
  };
  const become = ids('PLAYABLES').filter((id) => id !== 'car');
  return { become: [...new Set(become)], spawn: [...new Set(ids('SPAWNABLES'))], blast: raw.blast };
}

function fmtRow(a) {
  const h = a.res.hitches;
  const vis = h.filter((x) => !x.covered);
  const worst = vis.length ? vis.slice().sort((x, y) => y.ms - x.ms)[0] : null;
  const cov = a.res.c100 ? ` · behind the fade: ${a.res.c100} > 100 ms (max ${a.res.cmax})` : '';
  return `${a.label.padEnd(34).slice(0, 34)} ${String(a.res.frames).padStart(5)} ${String(a.res.o33).padStart(4)} ${String(a.res.o50).padStart(4)} ${String(a.res.o100).padStart(4)} ${String(a.res.max).padStart(7)}  ${a.fail ? '✗ ' : '  '}${worst ? `${worst.kind} ${worst.culprit}`.slice(0, 90) : '-'}${cov}`;
}

/** Smoke script: the tour. */
export default async function (page, h) {
  const t0 = Date.now();
  await page.waitForTimeout(1500);
  const info = await page.evaluate(() => {
    const g = window.__game;
    const c = g.ctx;
    c.perf.start();
    return { mobile: c.quality.isMobile, quality: c.quality.level, gpu: c.quality.gpuName, features: g.features ?? [] };
  });
  const features = Object.fromEntries((info.features ?? []).map((f) => [f.name, f]));
  const gpu = !/swiftshader|llvmpipe|software/i.test(info.gpu);
  const profile = info.mobile ? 'phone' : 'desktop';
  const TH = info.mobile ? { strict: 50, action: 100, ever: 200 } : { strict: 33.4, action: 50, ever: 100 };
  say(`${profile} · quality ${info.quality} · ${gpu ? 'GPU' : 'SwiftShader: timings informative only, attribution still valid'} · ${info.gpu}`);
  if (!gpu) {
    // SwiftShader renders on the CPU: the minimum render scale gives the tour more frames (counters don't depend on it)
    await page.evaluate(() => {
      const c = window.__game.ctx;
      try {
        c.settings.set({ dynamicResolution: false });
      } catch {
        /* settings */
      }
      c.engine.setRenderScale(0.4);
    });
  }

  // ── 0 · city drive + allocation sampling (the acceptance's < 50 kB/s) ──
  const setup0 = await runSteps(page, parse(`${CALM}; car; teleport downtown; wait 1.5; gas 40 0.5`));
  await page.waitForTimeout(3000);
  let alloc = null;
  try {
    alloc = await allocSample(page, 10);
    say(`allocation while driving in the city: ${alloc.kbPerS} kB/s (budget < 50) · top sites:`);
    alloc.top.forEach((t, i) => say(`  ${String(i + 1).padStart(2)}. ${String(t.kbPerS).padStart(7)} kB/s  ${t.site}`));
  } catch (e) {
    say(`allocation sampling failed: ${String(e?.message ?? e).split('\n')[0]}`);
  }
  await page.evaluate(() => {
    const p = window.__game.ctx.perf;
    p.reset();
    p.start();
  });
  await h.shot('01-start').catch(() => {});

  // ── the actions ──
  const L = await lists(page);
  say(`${L.become.length} playables · ${L.spawn.length} spawnables · blast ${L.blast ? 'yes' : 'no'}`);
  const actions = [
    { label: 'drive (city)', steps: 'gas 6 0.8', secs: 5 },
    { label: 'FIRST explosion', steps: 'explode', secs: 3, strict: true, shot: '04-explode' },
    { label: 'reset', steps: 'reset', secs: 3 },
    { label: 'FIRST plane (fly jumbo)', steps: 'fly jumbo agl 300', secs: 4, strict: true },
    { label: 'split', steps: 'split', secs: 4 },
  ];
  L.become.slice(0, MAX_BECOME).forEach((id, i) => actions.push({ label: `${i === 0 ? 'FIRST ' : ''}become ${id}`, steps: `become ${id}`, secs: 2.5, strict: i === 0 }));
  actions.push({ label: 'back in the car', steps: 'become car; teleport downtown', secs: 3 });
  actions.push({ label: `spawn ×${Math.min(MAX_SPAWN, L.spawn.length)} (one each)`, spawns: L.spawn.slice(0, MAX_SPAWN), secs: 1 });
  for (const t of ['downtown', 'airport', 'at 7000 -3000', 'at 15000 -12000', 'at 60000 -55000']) actions.push({ label: `teleport ${t}`, steps: `teleport ${t}`, secs: 4 });
  actions.push({ label: 'origin shifts at speed (fighter)', steps: 'fly viper agl 250 speed 300', secs: 10 });
  if (L.blast) actions.push({ label: 'FIRST nuke (blast nuke)', steps: 'blast nuke', secs: 6, strict: true, shot: 'nuke' });
  else actions.push({ label: 'FIRST nuke (silo)', steps: 'car; nuke city', secs: 12, strict: true, shot: 'nuke' });

  const cpuWant = (process.env.GCA_TOUR_CPU || '').toLowerCase();
  let calmP50 = null;
  let strictMs = TH.strict;
  const done = [];
  let worstShift = null;
  for (const a of actions) {
    if ((Date.now() - t0) / 1000 > TOUR_BUDGET_S && !a.label.startsWith('FIRST') && !a.label.startsWith('teleport') && !a.label.startsWith('origin')) {
      say(`skipped (tour budget): ${a.label}`);
      continue;
    }
    const start = await startMark(page);
    const log = [];
    const run = async () => {
      if (a.spawns) {
        a.sub = [];
        for (const id of a.spawns) {
          const s = await startMark(page);
          const r = await runSteps(page, parse(`spawn ${id}`));
          a.sub.push({ id, frame: s.frame, log: r.log[0] ?? '' });
          await page.waitForTimeout(a.secs * 1000);
        }
        return;
      }
      const r = await runSteps(page, parse(a.steps));
      log.push(...r.log);
      await page.waitForTimeout(a.secs * 1000);
    };
    if (cpuWant && a.label.toLowerCase().includes(cpuWant)) {
      const c = await cpuSample(page, `tour-${a.label}`, a.secs + 1, run);
      say(`CPU profile of "${a.label}" → ${c.file}`);
      c.top.slice(0, 8).forEach((t) => say(`    ${String(t.ms).padStart(8)} ms ${String(t.pct).padStart(5)}%  ${t.site}`));
    } else await run();
    a.res = await measure(page, start);
    a.log = log;
    // judge (timings judged on real GPUs only): never over 'ever', ≤ 1 over 'action', strict windows none over 'strict'
    // Z02-b: 'strict' is relative to this machine's calm pace (the first drive's visible p50 × 1.6, floor 33.4 / 50):
    // a GPU shared with other sessions runs 25–35 ms frames, which are its normal, not hitches
    if (calmP50 === null && a.res.p50 > 0) {
      calmP50 = a.res.p50;
      strictMs = Math.max(TH.strict, Math.round(calmP50 * 16) / 10);
      say(`strict windows: no visible frame over ${strictMs} ms (1.6 × this machine's calm p50 ${calmP50} ms, floor ${TH.strict})`);
    }
    const over = (ms) => (a.res.slow ?? []).filter((x) => x > ms).length;
    a.fail = gpu && (over(TH.ever) > 0 || over(TH.action) > 1 || (!!a.strict && over(strictMs) > 0));
    if (a.res.shift && (!worstShift || a.res.shift.total > worstShift.total)) worstShift = { ...a.res.shift, action: a.label };
    say(fmtRow(a));
    for (const hh of a.res.hitches.slice(0, 4)) {
      const owner = ownerOf(hh.top?.[0]?.[0], features);
      say(`      ${String(hh.ms).padStart(6)} ms ${hh.covered ? '~' : hh.severe ? '!' : ' '} ${hh.kind.padEnd(7)} ${hh.culprit}${owner ? ` → ${owner}` : ''}${hh.marks?.length ? ` · ${hh.marks.slice(0, 2).join(', ')}` : ''}`);
    }
    if (a.sub) {
      // which spawn each hitch followed (the spawn whose window holds the frame)
      for (const hh of a.res.hitches) {
        let who = null;
        for (const s of a.sub) if (s.frame <= hh.frame) who = s.id;
        hh.after = who;
      }
      const bad = a.res.hitches.filter((x) => x.ms > TH.action);
      if (bad.length) say(`      slow spawns: ${[...new Set(bad.map((x) => x.after))].join(', ')}`);
    }
    if (a.shot) await h.shot(a.shot).catch(() => {});
    done.push(a);
  }

  // ── summary ──
  const mats = await page.evaluate(() => {
    const c = window.__game.ctx.perf.counters();
    return { families: c.matFamilies ?? null, variants: c.matVariants ?? null, doublePass: c.matDoublePass ?? null, shadow: c.matShadow ?? null, alphaMixed: c.matAlphaMixed ?? null, shadowSubs: c.shadowSubs ?? null, programs: c.programs };
  }).catch(() => null);
  const all = done.map((a) => a.res);
  const sum = (k) => all.reduce((s, r) => s + r[k], 0);
  const kinds = {};
  for (const r of all) for (const x of r.hitches) kinds[x.kind] = (kinds[x.kind] ?? 0) + 1;
  const owners = {};
  for (const r of all) for (const x of r.hitches) {
    // Z02-b: a 'browser' (time outside the game loop: GPU / other processes) or 'gc' record is not its top owner's
    // fault: charging the whole frame to the busiest system made physics look like 23 s of hitches on a busy machine
    const o = x.kind === 'shader' ? `shader ${(x.owners ?? x.programs ?? ['?']).slice(0, 2).join(', ')}` : x.kind === 'browser' ? 'browser (GPU / outside the loop)' : x.kind === 'gc' ? 'gc (all allocators)' : ownerOf(x.top?.[0]?.[0], features) || x.kind;
    owners[o] = (owners[o] ?? 0) + x.ms;
  }
  const fails = done.filter((a) => a.fail).map((a) => a.label);
  const shiftOk = !worstShift || worstShift.total <= 8;
  const verdict = !gpu ? 'informative (SwiftShader)' : fails.length || !shiftOk ? 'FAIL' : 'PASS';
  say('');
  say(`${'action'.padEnd(34)} ${'frames'.padStart(5)} ${'>33'.padStart(4)} ${'>50'.padStart(4)} ${'>100'.padStart(4)} ${'max ms'.padStart(7)}  worst hitch`);
  for (const a of done) say(fmtRow(a));
  say('');
  say(`behind the full-screen fade (invisible, still worth fixing): ${sum('c100')} frames > 100 ms · worst ${Math.max(0, ...all.map((r) => r.cmax ?? 0))} ms (marked ~ above)`);
  say(`frames ${sum('frames')} · >33 ms ${sum('o33')} · >50 ms ${sum('o50')} · >100 ms ${sum('o100')} · hitch records ${Object.values(kinds).reduce((s, v) => s + v, 0)} (${Object.entries(kinds).map(([k, v]) => `${k} ${v}`).join(' · ') || 'none'})`);
  say(`origin shift: ${worstShift ? `worst ${worstShift.total} ms (budget 8) · bodies ${worstShift.bodies} (${worstShift.bodyCount}) · colliders ${worstShift.colliders} (${worstShift.colliderCount} parentless) · scene ${worstShift.scene} · CityData ${worstShift.data} · listeners ${worstShift.listeners}: ${worstShift.top.slice(0, 4).map((x) => `${x[0]} ${x[1]}`).join(', ')} (during "${worstShift.action}")` : 'none crossed'}`);
  say(`hitch ms by culprit: ${Object.entries(owners).sort((x, y) => y[1] - x[1]).slice(0, 8).map(([k, v]) => `${k} ${Math.round(v)}`).join(' · ') || '-'}`);
  if (alloc) say(`allocation city drive: ${alloc.kbPerS} kB/s (budget < 50)`);
  if (mats) say(`material variants (Z02-b): ${mats.families} materials drawn as several kinds / passes · ${mats.variants} variants · ${mats.doublePass} transparent DoubleSide (three's double pass) · programs ${mats.programs}`);
  if (mats && mats.shadowSubs != null) say(`shadow pass (Z02-c): ${mats.shadowSubs} depth substitutes (mesh kind × alphaTest > 0) · ${mats.shadow} custom / clone depth materials with kind variants · ${mats.alphaMixed} with casters mixing alphaTest > 0`);
  say(`verdict: ${verdict}${fails.length ? ` · over target: ${fails.join(', ')}` : ''}${shiftOk ? '' : ' · origin shift over 8 ms'} · ${Math.round((Date.now() - t0) / 1000)} s`);

  const result = {
    at: new Date().toISOString(),
    profile,
    gpu,
    gpuName: info.gpu,
    quality: info.quality,
    verdict,
    wallS: Math.round((Date.now() - t0) / 1000),
    alloc,
    setup: setup0.log,
    worstShift,
    mats,
    calmP50,
    strictMs,
    actions: done.map((a) => ({ label: a.label, strict: !!a.strict, fail: !!a.fail, log: a.log, ...a.res, sub: a.sub })),
  };
  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT, JSON.stringify(result, null, 1));
  // history (merge=union): one line, scenario "hitch-tour"
  try {
    const git = (args) => spawnSync('git', args, { cwd: root, encoding: 'utf8' }).stdout?.trim() ?? '';
    const dirty = git(['status', '--porcelain', '--untracked-files=no']) !== '';
    const metrics = {
      actions: done.length,
      frames: sum('frames'),
      over33: sum('o33'),
      over50: sum('o50'),
      over100: sum('o100'),
      maxFrameMs: Math.max(0, ...all.map((r) => r.max)),
      coveredOver100: sum('c100'),
      calmP50,
      strictMs,
      coveredMaxMs: Math.max(0, ...all.map((r) => r.cmax ?? 0)),
      hitches: Object.values(kinds).reduce((s, v) => s + v, 0),
      ...Object.fromEntries(Object.entries(kinds).map(([k, v]) => [`hitch_${k}`, v])),
      originShiftMs: worstShift?.total ?? null,
      originShiftCoreMs: worstShift ? Math.round((worstShift.total - worstShift.listeners) * 100) / 100 : null,
      matVariants: mats?.variants ?? null,
      shadowSubs: mats?.shadowSubs ?? null,
      allocKBs: alloc?.kbPerS ?? null,
      fails: fails.length,
      verdict,
    };
    mkdirSync(join(root, 'perf'), { recursive: true });
    appendFileSync(join(root, 'perf', 'history.jsonl'), JSON.stringify({ date: result.at, commit: `${git(['rev-parse', '--short', 'HEAD'])}${dirty ? '+dirty' : ''}`, profile, gpu, scenario: 'hitch-tour', metrics }) + '\n');
  } catch (e) {
    say(`history not written: ${e?.message ?? e}`);
  }
}

// ─────────────────────────────── CLI ───────────────────────────────
const isMain = !!process.argv[1] && import.meta.url.toLowerCase() === pathToFileURL(resolve(process.argv[1])).href.toLowerCase();
if (isMain) {
  const args = process.argv.slice(2);
  const flag = (n) => args.includes('--' + n);
  const smokeArgs = [join(root, 'scripts', 'smoke.mjs'), '--tag', 'perf-tour', '--script', fileURLToPath(import.meta.url), '--quality', flag('mobile') ? 'medium' : 'high', '--params', 'perf'];
  if (flag('mobile')) smokeArgs.push('--mobile-only');
  if (flag('gpu')) smokeArgs.push('--gpu');
  if (flag('no-build')) smokeArgs.push('--no-build');
  rmSync(OUT, { force: true });
  console.log(`[tour] hitch tour${flag('gpu') ? ' on the GPU' : ''}: build (with source maps) + one headless Chromium (waits for the smoke slot)…`);
  const code = await new Promise((done) => {
    const child = spawn(process.execPath, smokeArgs, { cwd: root, env: { ...process.env, GCA_SOURCEMAP: '1' }, stdio: ['ignore', 'pipe', 'inherit'] });
    let buf = '';
    child.stdout.on('data', (d) => {
      buf += d.toString();
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (line.startsWith('[tour]') || line.startsWith('[smoke] SKIPPED')) console.log(line);
      }
    });
    child.on('close', (c) => done(c));
  });
  if (!existsSync(OUT)) {
    console.log(`[tour] no result (smoke exit ${code}); see .smoke/perf-tour/summary.json`);
    process.exit(1);
  }
  const res = JSON.parse(readFileSync(OUT, 'utf8'));
  process.exit(res.verdict === 'FAIL' ? 1 : code === 0 ? 0 : 1);
}
