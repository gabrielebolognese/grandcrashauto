#!/usr/bin/env node
/**
 * Z02 · CDP profiles of the game (one build, one headless Chromium through the smoke slot = the task's ONE smoke run).
 *
 *   node scripts/perf/profile.mjs --cpu "spawn tanker"         CPU profile around one gca command (4 s, --seconds N)
 *                                                              → .smoke/perf/<action>.cpuprofile (open in DevTools ›
 *                                                              Performance › Load profile) + the top 15 self-time sites
 *   node scripts/perf/profile.mjs --alloc city-drive           allocation sampling for 10 s (--seconds N) while the
 *                                                              scenario runs (scripts/perf/scenarios.mjs) → the top 15
 *                                                              allocation sites (function, src file:line, kB/s) + total
 *                                                              kB/s (budget while driving in the city: < 50 kB/s)
 *   options: --gpu (real GPU) · --mobile (phone profile) · --no-build · --setup "gca; script" (before --cpu)
 *
 * Builds with GCA_SOURCEMAP=1 so every site resolves to src/…:line (scripts/perf/sourcemap.mjs). Also usable as a smoke
 * script (env GCA_PROFILE = JSON {mode, arg, seconds, setup}); hitch-tour.mjs imports allocSample / cpuSample.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CALM, SCENARIOS } from './scenarios.mjs';
import { makeResolver, where } from './sourcemap.mjs';
import { parse, runSteps } from './suite.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT_DIR = join(root, '.smoke', 'perf');
const say = (s) => console.log(`[profile] ${s}`);
const r1 = (v) => Math.round(v * 10) / 10;

/** A CDP session on the page (Playwright). */
async function cdpOf(page) {
  return page.context().newCDPSession(page);
}

/**
 * Allocation sampling for `seconds` (objects collected by GC included, so it is the allocation RATE, not what
 * survives). Returns { seconds, totalKB, kbPerS, top: [{ site, kb, kbPerS }] } (top 15 by bytes).
 */
export async function allocSample(page, seconds = 10, during = null) {
  const cdp = await cdpOf(page);
  await cdp.send('HeapProfiler.enable');
  try {
    await cdp.send('HeapProfiler.collectGarbage');
  } catch {
    /* optional */
  }
  const params = { samplingInterval: 16384, includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true };
  try {
    await cdp.send('HeapProfiler.startSampling', params);
  } catch {
    await cdp.send('HeapProfiler.startSampling', { samplingInterval: 16384 }); // older Chrome: live objects only
  }
  const t0 = Date.now();
  if (during) await during();
  const left = seconds * 1000 - (Date.now() - t0);
  if (left > 0) await page.waitForTimeout(left);
  const { profile } = await cdp.send('HeapProfiler.stopSampling');
  const secs = (Date.now() - t0) / 1000;
  await cdp.send('HeapProfiler.disable').catch(() => {});
  await cdp.detach().catch(() => {});
  // aggregate self sizes per call site
  const r = makeResolver();
  const urls = new Set();
  const walk = (n) => {
    if (n.callFrame?.url) urls.add(n.callFrame.url);
    for (const c of n.children ?? []) walk(c);
  };
  walk(profile.head);
  for (const u of urls) await r.load(u);
  const by = new Map();
  let total = 0;
  // a site inside a library (three, rapier, native) is named with the nearest game frame above it ("via src/…:line"),
  // so "setValueV3f three.module.js" becomes actionable
  const isGame = (site) => / src\//.test(site) || /^[^ ]+ src\//.test(site);
  const add = (n, gameCaller) => {
    const k0 = where(r, n.callFrame);
    const mine = isGame(k0);
    if (n.selfSize > 0) {
      const k = mine || !gameCaller ? k0 : `${k0} ← ${gameCaller}`;
      by.set(k, (by.get(k) ?? 0) + n.selfSize);
      total += n.selfSize;
    }
    for (const c of n.children ?? []) add(c, mine ? k0 : gameCaller);
  };
  add(profile.head, '');
  const top = [...by.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 15)
    .map(([site, bytes]) => ({ site, kb: r1(bytes / 1024), kbPerS: r1(bytes / 1024 / secs) }));
  return { seconds: r1(secs), totalKB: r1(total / 1024), kbPerS: r1(total / 1024 / secs), top };
}

/**
 * CPU profile for `seconds` around `during()` (a gca command). Writes `.smoke/perf/<name>.cpuprofile` and returns the
 * top 15 self-time sites { site, ms, pct }.
 */
export async function cpuSample(page, name, seconds = 4, during = null) {
  const cdp = await cdpOf(page);
  await cdp.send('Profiler.enable');
  await cdp.send('Profiler.setSamplingInterval', { interval: 200 });
  await cdp.send('Profiler.start');
  const t0 = Date.now();
  if (during) await during();
  const left = seconds * 1000 - (Date.now() - t0);
  if (left > 0) await page.waitForTimeout(left);
  const { profile } = await cdp.send('Profiler.stop');
  await cdp.send('Profiler.disable').catch(() => {});
  await cdp.detach().catch(() => {});
  mkdirSync(OUT_DIR, { recursive: true });
  const file = join(OUT_DIR, `${name.replace(/[^a-z0-9._-]+/gi, '_').slice(0, 60) || 'profile'}.cpuprofile`);
  writeFileSync(file, JSON.stringify(profile));
  // self time per node: samples × their time deltas
  const self = new Map();
  const samples = profile.samples ?? [];
  const deltas = profile.timeDeltas ?? [];
  for (let i = 0; i < samples.length; i++) self.set(samples[i], (self.get(samples[i]) ?? 0) + (deltas[i] ?? 0));
  const r = makeResolver();
  for (const u of new Set(profile.nodes.map((n) => n.callFrame.url).filter(Boolean))) await r.load(u);
  const by = new Map();
  let total = 0;
  for (const n of profile.nodes) {
    const us = self.get(n.id) ?? 0;
    if (!us) continue;
    const fn = n.callFrame.functionName;
    const k = fn === '(idle)' || fn === '(program)' || fn === '(garbage collector)' ? fn : where(r, n.callFrame);
    by.set(k, (by.get(k) ?? 0) + us);
    total += us;
  }
  const top = [...by.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 15)
    .map(([site, us]) => ({ site, ms: r1(us / 1000), pct: total ? r1((us * 100) / total) : 0 }));
  // Z09-g: INCLUSIVE (total) time per function and per source folder: what a slow caller spends under itself
  const parent = new Map();
  for (const n of profile.nodes) for (const c of n.children ?? []) parent.set(c, n.id);
  const nodeById = new Map(profile.nodes.map((n) => [n.id, n]));
  const siteOf = new Map();
  const keyOf = (id) => {
    let k = siteOf.get(id);
    if (k === undefined) {
      const cf = nodeById.get(id).callFrame;
      k = cf.url ? where(r, cf) : '';
      siteOf.set(id, k);
    }
    return k;
  };
  const incl = new Map();
  const inclDir = new Map();
  const seen = new Set();
  const seenDir = new Set();
  for (let i = 0; i < samples.length; i++) {
    const us = deltas[i] ?? 0;
    if (!us) continue;
    seen.clear();
    seenDir.clear();
    for (let id = samples[i]; id !== undefined; id = parent.get(id)) {
      const k = keyOf(id);
      if (!k) continue;
      if (!seen.has(k)) {
        seen.add(k);
        incl.set(k, (incl.get(k) ?? 0) + us);
      }
      const m = /(src\/(?:features\/)?[^/:]+)/.exec(k);
      const d = m ? m[1] : null;
      if (d && !seenDir.has(d)) {
        seenDir.add(d);
        inclDir.set(d, (inclDir.get(d) ?? 0) + us);
      }
    }
  }
  const rank = (map, n) =>
    [...map.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, n)
      .map(([site, us]) => ({ site, ms: r1(us / 1000), pct: total ? r1((us * 100) / total) : 0 }));
  return { file, totalMs: r1(total / 1000), top, inclusive: rank(incl, 60), folders: rank(inclDir, 40) };
}

/** The scenario's setup as gca steps (CALM prefix included). */
function scenarioSteps(name) {
  const sc = SCENARIOS.find((s) => s.name === name);
  if (!sc) return null;
  return parse(`${CALM}; ${sc.setup}`);
}

/** Smoke script entry: GCA_PROFILE = {mode: 'cpu' | 'alloc', arg, seconds, setup}. */
export default async function (page, h) {
  const job = JSON.parse(process.env.GCA_PROFILE || '{}');
  await page.waitForTimeout(1500);
  const info = await page.evaluate(() => ({ gpu: window.__game.ctx.quality.gpuName, q: window.__game.ctx.quality.level }));
  say(`${info.q} · ${info.gpu}`);
  const result = { mode: job.mode, arg: job.arg, gpu: info.gpu, quality: info.q, at: new Date().toISOString() };
  if (job.mode === 'alloc') {
    const steps = scenarioSteps(job.arg);
    if (!steps) {
      say(`unknown scenario "${job.arg}" (scripts/perf/scenarios.mjs)`);
      result.error = 'unknown scenario';
    } else {
      const setup = await runSteps(page, steps);
      await page.waitForTimeout(3000); // settle: streaming, first compiles
      const a = await allocSample(page, Number(job.seconds) || 10);
      Object.assign(result, a, { setup: setup.log });
      say(`allocation while "${job.arg}": ${a.kbPerS} kB/s (${a.totalKB} kB in ${a.seconds} s) · budget < 50 kB/s driving in the city`);
      a.top.forEach((t, i) => say(`${String(i + 1).padStart(2)}. ${String(t.kbPerS).padStart(7)} kB/s  ${t.site}`));
    }
  } else if (job.mode === 'cpu') {
    if (job.setup) await runSteps(page, parse(`${CALM}; ${job.setup}`));
    await page.waitForTimeout(2000);
    const c = await cpuSample(page, job.arg, Number(job.seconds) || 4, async () => {
      const r = await page.evaluate((cmd) => {
        try {
          return String(window.__game.ctx.commands.run(cmd));
        } catch (e) {
          return `error: ${e?.message ?? e}`;
        }
      }, job.arg);
      say(`${job.arg} → ${r.split('\n')[0].slice(0, 160)}`);
    });
    Object.assign(result, c);
    say(`CPU profile of "${job.arg}": ${c.totalMs} ms sampled → ${c.file} (DevTools › Performance › Load profile)`);
    c.top.forEach((t, i) => say(`${String(i + 1).padStart(2)}. ${String(t.ms).padStart(8)} ms ${String(t.pct).padStart(5)}%  ${t.site}`));
    say('inclusive (self + callees) by source folder:');
    c.folders.slice(0, 25).forEach((t, i) => say(`${String(i + 1).padStart(2)}. ${String(t.ms).padStart(8)} ms ${String(t.pct).padStart(5)}%  ${t.site}`));
    say('inclusive by function (all in profile.json):');
    c.inclusive.slice(0, 40).forEach((t, i) => say(`${String(i + 1).padStart(2)}. ${String(t.ms).padStart(8)} ms ${String(t.pct).padStart(5)}%  ${t.site}`));
  } else {
    say('nothing to do: GCA_PROFILE {mode: cpu | alloc}');
  }
  try {
    await h.shot(`profile-${job.mode}`);
  } catch {
    /* optional */
  }
  mkdirSync(OUT_DIR, { recursive: true });
  writeFileSync(join(OUT_DIR, 'profile.json'), JSON.stringify(result, null, 1));
}

// ─────────────────────────────── CLI ───────────────────────────────
const isMain = !!process.argv[1] && import.meta.url.toLowerCase() === pathToFileURL(resolve(process.argv[1])).href.toLowerCase();
if (isMain) {
  const args = process.argv.slice(2);
  const flag = (n) => args.includes('--' + n);
  const opt = (n, d) => {
    const i = args.indexOf('--' + n);
    return i >= 0 && args[i + 1] !== undefined && !args[i + 1].startsWith('--') ? args[i + 1] : d;
  };
  const mode = opt('cpu') !== undefined ? 'cpu' : opt('alloc') !== undefined ? 'alloc' : null;
  if (!mode) {
    console.log('usage: node scripts/perf/profile.mjs --cpu "<gca command>" [--setup "…"] [--seconds 4] | --alloc <scenario> [--seconds 10]  [--gpu] [--mobile] [--no-build]');
    process.exit(2);
  }
  const job = { mode, arg: opt(mode), seconds: Number(opt('seconds', mode === 'cpu' ? 4 : 10)), setup: opt('setup', '') };
  const smokeArgs = [join(root, 'scripts', 'smoke.mjs'), '--tag', 'perf-profile', '--script', fileURLToPath(import.meta.url), '--quality', flag('mobile') ? 'medium' : 'high', '--params', 'perf'];
  if (flag('mobile')) smokeArgs.push('--mobile-only');
  if (flag('gpu')) smokeArgs.push('--gpu');
  if (flag('no-build')) smokeArgs.push('--no-build');
  console.log(`[profile] ${mode} ${job.arg}: build (with source maps) + one headless Chromium (waits for the smoke slot)…`);
  const code = await new Promise((done) => {
    const child = spawn(process.execPath, smokeArgs, { cwd: root, env: { ...process.env, GCA_PROFILE: JSON.stringify(job), GCA_SOURCEMAP: '1' }, stdio: ['ignore', 'pipe', 'inherit'] });
    let buf = '';
    child.stdout.on('data', (d) => {
      buf += d.toString();
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (line.startsWith('[profile]') || line.startsWith('[smoke] SKIPPED')) console.log(line);
      }
    });
    child.on('close', (c) => done(c));
  });
  const out = join(OUT_DIR, 'profile.json');
  if (!existsSync(out)) {
    console.log(`[profile] no result (smoke exit ${code})`);
    process.exit(1);
  }
  const res = JSON.parse(readFileSync(out, 'utf8'));
  if (mode === 'alloc' && job.arg === 'city-drive' && typeof res.kbPerS === 'number') {
    const ok = res.kbPerS < 50;
    console.log(`[profile] city-drive allocation ${res.kbPerS} kB/s: ${ok ? 'within' : 'OVER'} the 50 kB/s budget`);
    process.exit(ok ? 0 : 1);
  }
  process.exit(code === 0 ? 0 : 1);
}
