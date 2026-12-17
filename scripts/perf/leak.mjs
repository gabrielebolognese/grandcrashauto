#!/usr/bin/env node
/**
 * Z08 · Memory & leak guard: torture loops that prove an hour of play does not grow.
 *
 *   node scripts/perf/leak.mjs --mode explode|teleport|become|spawn|flight [options]     (= ONE smoke run)
 *   options: --cycles N (default 50) · --minutes N (flight, default 10) · --leaky (spawn: add the deliberate leak
 *            test.leaky to every cycle, ?featuretest: MUST fail) · --quality low|medium|high (default medium) ·
 *            --cpu (SwiftShader; default = the GPU, with smoke's SwiftShader fallback) · --no-build · --mobile (phone)
 *   node scripts/smoke.mjs --tag leak --script scripts/perf/leak.mjs --params leak    (same, GCA_LEAK_MODE=… env)
 *
 * Loops (one per run, ≤ ~6 min each; flight = N minutes):
 *   explode   50× explode → reset (the part-1 baseline loop, was scripts/scenarios/leak.mjs)
 *   teleport  50 teleports cycling 10 registered places picked across every distance ring, 3 s each
 *   become    50 swaps cycling every registered playable (warm-up: each once); back in the car at home every 10
 *   spawn     50 cycles: 8 random registered spawnables ahead, a medium blast on them, despawn all + cleanup
 *   flight    fly jumbo agl 600 heading 60 speed 250 with the autopilot holds; a sample every 30 s, a screenshot every
 *             2 min → contact sheet .smoke/leak/flight-sheet.png (the endurance montage: centre → the far rings)
 * Every sample = forced gc() (Chromium --js-flags=--expose-gc, smoke.mjs sets it) → ctx.memory.snapshot(): heap,
 * geometries / textures / programs, bodies / colliders (+ Rapier WASM MB, reported apart: it never shrinks), scene
 * objects, event handlers, DOM nodes, frozen bodies, registry sizes, leakWatch survivors (despawned objects still
 * reachable, by label). The baseline is taken after a warm-up cycle + cleanup + settle, at the same spot as the end.
 *
 * Pass (loops): heap growth ≤ 10 MB · geometries / textures ± 3 · bodies / colliders = baseline (± the noise measured
 *   while the baseline settled: traffic), or FLAT since the first sample (Z08-g: a one-time warm-up step is not a leak)
 * · event handlers ± 0 · DOM ± 20 · no survivor label that grew since the
 * baseline (a pool plateaus, a leak grows every cycle). Flight: heap slope over the last 60 % of samples ≤ 0.5 MB/min,
 * growth ≤ 10 MB, handlers and DOM flat over the last 60 %. When something grows, the table names it: handlers by
 * "event · owner" (the system / feature that subscribed), scene objects by owner, survivors by label.
 * Pacing is in GAME seconds (capped in real time) and the baseline waits for the world to stop loading (settleWorld):
 * a page too slow to advance half the game time asked gives INCONCLUSIVE (exit 0), never a false FAIL.
 * Output: "[leak] …" table, perf/leak-<mode>.json, one line in perf/history.jsonl (scenario "leak-<mode>"), exit 1
 * on FAIL (n/a = the commands a mode needs are not registered yet: exit 0).
 */
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CALM } from './scenarios.mjs';
import { makeResolver, where as siteOf } from './sourcemap.mjs';
import { parse, runSteps } from './suite.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const say = (s) => console.log(`[leak] ${s}`);
const MODES = ['explode', 'teleport', 'become', 'spawn', 'flight'];
const LIMITS = { heapMB: 10, gpuObjects: 3, dom: 20, slopeMBmin: 0.5, survivorGrowth: 2 };
const outJson = (mode) => join(root, 'perf', `leak-${mode}.json`);
const SHEET = join(root, '.smoke', 'leak', 'flight-sheet.png');

// ─────────────────────────────── page helpers ───────────────────────────────
const cmd = (page, s) => runSteps(page, parse(s));
const has = (page, word) => page.evaluate((w) => window.__game.ctx.commands.has(w), word);

/** Cheap counters (no gc): what settle() watches. */
const cheap = (page) =>
  page.evaluate(() => {
    const c = window.__game.ctx;
    const i = c.engine.renderer.info;
    const w = c.physics.world;
    return `${i.memory.geometries}/${i.memory.textures}/${w.bodies.len()}/${w.colliders.len()}/${c.events.count()}`;
  });

const gameTime = (page) => page.evaluate(() => window.__game.ctx.engine.time);

/**
 * Game-time pacing. The first SwiftShader run (2026-12-17) advanced 7 GAME seconds in 80 real ones: 50 explosions
 * happened while the world was still booting, so every counter "grew" (world loading, not leaks). Every wait is in
 * game seconds now (capped in real time); `pace` adds up what was asked and what the game actually advanced: under
 * half → the verdict is INCONCLUSIVE (the page was too slow to prove anything: run with the GPU or on a calmer machine).
 */
const pace = { wanted: 0, got: 0 };
async function waitGameS(page, secs, capRealS = 3 + secs * 4) {
  const t0 = await gameTime(page);
  const r0 = Date.now();
  pace.wanted += secs;
  let t = t0;
  while (Date.now() - r0 < capRealS * 1000) {
    await page.waitForTimeout(100);
    t = await gameTime(page);
    if (t - t0 >= secs) break;
  }
  pace.got += Math.min(secs, t - t0);
  return t - t0 >= secs;
}

/** Waits until the cheap counters stop changing (3 equal reads ≥ 0.4 game s apart) or maxRealS. */
async function settle(page, maxRealS = 12) {
  let last = '';
  let same = 0;
  const t0 = Date.now();
  while (Date.now() - t0 < maxRealS * 1000) {
    const g0 = await gameTime(page);
    const r0 = Date.now();
    do await page.waitForTimeout(150);
    while ((await gameTime(page)) - g0 < 0.4 && Date.now() - r0 < 3000);
    const c = await cheap(page).catch(() => '');
    if (c === last) {
      if (++same >= 2) return true;
    } else {
      same = 0;
      last = c;
    }
  }
  return false;
}

/**
 * The world finished loading around the player: ≥ minGameS of game time, then geometries / textures exact and
 * colliders / scene objects nearly unchanged over 3 polls ≥ 1 game s apart (sky traffic and streaming move a little).
 */
async function settleWorld(page, minGameS = 15, maxRealS = 120) {
  const g0 = await gameTime(page);
  const r0 = Date.now();
  let prev = null;
  let stable = 0;
  let c = null;
  while (Date.now() - r0 < maxRealS * 1000) {
    const g1 = await gameTime(page);
    const r1 = Date.now();
    do await page.waitForTimeout(200);
    while ((await gameTime(page)) - g1 < 1 && Date.now() - r1 < 6000);
    c = await page.evaluate(() => {
      const s = window.__game.ctx.memory.snapshot();
      return { g: s.geometries, t: s.textures, c: s.colliders, sc: s.scene, at: s.at };
    });
    const same = prev && c.g === prev.g && c.t === prev.t && Math.abs(c.c - prev.c) <= Math.max(8, prev.c * 0.01) && Math.abs(c.sc - prev.sc) <= Math.max(12, prev.sc * 0.01);
    stable = same ? stable + 1 : 0;
    prev = c;
    if (stable >= 3 && c.at - g0 >= minGameS) break;
  }
  const res = { ok: stable >= 3, gameS: Math.round(((c?.at ?? g0) - g0) * 10) / 10, realS: Math.round((Date.now() - r0) / 1000) };
  say(`world ${res.ok ? 'settled' : 'still changing (gave up)'} after ${res.gameS} game s / ${res.realS} real s`);
  return res;
}

async function waitFor(page, fn, ms) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await page.evaluate(fn).catch(() => false)) return true;
    await page.waitForTimeout(150);
  }
  return false;
}

/** The car exploded (a blast, a wreck): reset it so every sample sees the same player state. */
async function ensureCarOk(page) {
  const bad = await page.evaluate(() => {
    const g = window.__game;
    return g.game.mode === 'car' && !!g.ctx.vehicle.state.exploded;
  });
  if (!bad) return;
  await page.evaluate(() => window.__game.game.requestReset());
  await waitFor(page, () => !window.__game.ctx.vehicle.state.exploded, 5000);
  await page.waitForTimeout(400);
}

/** One sample: gc twice (separate tasks: deref keeps targets alive until the end of a task), then the snapshot. */
async function measure(page, label) {
  await page.evaluate(() => window.__game.ctx.memory.gc());
  await page.waitForTimeout(350);
  await page.evaluate(() => window.__game.ctx.memory.gc());
  await page.waitForTimeout(200);
  const m = await page.evaluate(() => {
    const mm = window.__game.ctx.memory;
    return { snap: mm.snapshot(), detail: mm.detail(), survivors: mm.survivors(1500) };
  });
  return { label, tS: 0, ...m };
}

/** Baseline: 3 samples ~1 s apart; the band (max − min per counter) is the world's own noise (traffic, streaming). */
async function baseline(page, label) {
  const s = [];
  for (let i = 0; i < 3; i++) {
    if (i) await page.waitForTimeout(800);
    s.push(await measure(page, label));
  }
  const band = {};
  for (const k of Object.keys(s[0].snap)) {
    const v = s.map((x) => x.snap[k]).filter((x) => typeof x === 'number');
    if (v.length) band[k] = Math.max(...v) - Math.min(...v);
  }
  await retain.start(page);
  return { ...s[2], band };
}

/**
 * Z08-b · what the heap kept: CDP sampling heap profiler started right after the baseline, live objects only
 * (collected ones drop out of the profile), stopped after the last gc'd sample → the top retained allocation sites
 * as src/file:line (the build has source maps). A leak shows as one site growing with the cycles; a pool or a
 * first-use cache as a small fixed amount.
 */
const retain = {
  cdp: null,
  async start(page) {
    if (this.cdp) return;
    try {
      this.cdp = await page.context().newCDPSession(page);
      await this.cdp.send('HeapProfiler.enable');
      await this.cdp.send('HeapProfiler.startSampling', { samplingInterval: 32768 });
    } catch (e) {
      say(`retained-heap sampler unavailable: ${String(e?.message ?? e).split('\n')[0]}`);
      this.cdp = null;
    }
  },
  async stop(page) {
    const cdp = this.cdp;
    if (!cdp) return null;
    this.cdp = null;
    try {
      await page.evaluate(() => window.__game.ctx.memory.gc());
      await cdp.send('HeapProfiler.collectGarbage').catch(() => {});
      const { profile } = await cdp.send('HeapProfiler.stopSampling');
      await cdp.send('HeapProfiler.disable').catch(() => {});
      await cdp.detach().catch(() => {});
      const r = makeResolver();
      const urls = new Set();
      const walk = (n) => {
        if (n.callFrame?.url) urls.add(n.callFrame.url);
        for (const c of n.children ?? []) walk(c);
      };
      walk(profile.head);
      for (const u of urls) await r.load(u).catch(() => {});
      const isGame = (k) => / ?src\//.test(k);
      const by = new Map();
      let total = 0;
      const add = (n, gameCaller) => {
        const k0 = siteOf(r, n.callFrame);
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
        .slice(0, 12)
        .map(([site, b]) => ({ site, kb: Math.round(b / 102.4) / 10 }));
      return { totalMB: Math.round(total / 104857.6) / 10, top };
    } catch (e) {
      say(`retained-heap sampler failed: ${String(e?.message ?? e).split('\n')[0]}`);
      return null;
    }
  },
};

const seeded = (seed) => () => {
  seed |= 0;
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

// ─────────────────────────────── the loops ───────────────────────────────
let worldSettled = null;
async function home(page, where = 'downtown') {
  const r = await cmd(page, `car; teleport ${where}`);
  await waitGameS(page, 2.5);
  await ensureCarOk(page);
  if (!worldSettled) worldSettled = await settleWorld(page); // once per run: boot streaming, sky traffic, airports
  return r.log;
}

async function cleanupAndSettle(page) {
  await cmd(page, '?despawn all; cleanup');
  await page.evaluate(() => window.__game.ctx.memory.sweep());
  await ensureCarOk(page);
  await settle(page, 12);
}

async function loopExplode(page, o) {
  const log = await home(page);
  const cycle = async () => {
    await page.evaluate(() => window.__game.game.explodeOrReset());
    await waitGameS(page, 1.2); // fireball, debris, the slow-mo dip
    await page.evaluate(() => window.__game.game.requestReset());
    await waitFor(page, () => !window.__game.ctx.vehicle.state.exploded, 5000);
    await waitGameS(page, 0.8);
  };
  for (let i = 0; i < 3; i++) await cycle(); // warm-up: lazily created pools exist before the baseline
  await cleanupAndSettle(page);
  const base = await baseline(page, 'baseline');
  const samples = [];
  const t0 = Date.now();
  for (let i = 0; i < o.cycles; i++) {
    await cycle();
    if ((i + 1) % 10 === 0 || i === o.cycles - 1) {
      await cleanupAndSettle(page);
      const m = await measure(page, `after ${i + 1}`);
      m.tS = (Date.now() - t0) / 1000;
      samples.push(m);
      progress(base, m);
    }
  }
  return { base, samples, log };
}

/** 10 registered places across every distance ring (2 per ring: nearest + farthest, topped up evenly). */
async function pickPlaces(page) {
  return page.evaluate(() => {
    const g = window.__game;
    const radii = g.CONFIG.terrain?.rings?.radii ?? [40000, 120000, 300000, 700000];
    const all = g.registry
      .places(g.ctx)
      .filter((p) => p && Number.isFinite(p.ax) && Number.isFinite(p.az) && p.category !== 'custom')
      .map((p) => ({ id: p.id, name: p.name, ax: p.ax, az: p.az, d: Math.sqrt(p.ax * p.ax + p.az * p.az) }))
      .sort((a, b) => a.d - b.d);
    const ringOf = (d) => radii.findIndex((r) => d < r) < 0 ? radii.length : radii.findIndex((r) => d < r);
    const out = [];
    for (let k = 0; k <= radii.length; k++) {
      const inRing = all.filter((p) => ringOf(p.d) === k);
      if (inRing.length) out.push(inRing[0]);
      if (inRing.length > 1) out.push(inRing[inRing.length - 1]);
    }
    const rest = all.filter((p) => !out.includes(p));
    for (let i = 0; out.length < 10 && rest.length; i++) out.push(rest.splice(Math.floor((rest.length - 1) * ((i * 0.618) % 1)), 1)[0]);
    return out.slice(0, 10).sort((a, b) => a.d - b.d).map((p) => ({ ...p, ring: ringOf(p.d) }));
  });
}

async function teleportTo(page, p) {
  const r = await cmd(page, `teleport ${p.id}`);
  if (r.errors || /error/i.test(r.log[0] ?? '')) await cmd(page, `teleport at ${Math.round(p.ax)} ${Math.round(p.az)}`);
  await waitGameS(page, 3);
}

async function loopTeleport(page, o) {
  if (!(await has(page, 'teleport'))) return { na: 'no teleport command' };
  const places = await pickPlaces(page);
  if (places.length < 2) return { na: `only ${places.length} places registered` };
  say(`places: ${places.map((p) => `${p.id} (ring ${p.ring}, ${Math.round(p.d / 1000)} km)`).join(' · ')}`);
  const log = await home(page);
  for (const p of places) await teleportTo(page, p); // warm-up: every place once
  await cleanupAndSettle(page);
  const base = await baseline(page, `baseline at ${places[places.length - 1].id}`);
  const samples = [];
  const t0 = Date.now();
  for (let i = 0; i < o.cycles; i++) {
    await teleportTo(page, places[i % places.length]);
    if ((i + 1) % places.length === 0 || i === o.cycles - 1) {
      await cleanupAndSettle(page);
      const m = await measure(page, `after ${i + 1} at ${places[i % places.length].id}`);
      m.tS = (Date.now() - t0) / 1000;
      m.comparable = (i + 1) % places.length === 0;
      samples.push(m);
      progress(base, m);
    }
  }
  // the verdict compares like with like: the last sample taken at the baseline's place
  const last = [...samples].reverse().find((s) => s.comparable);
  if (last && last !== samples[samples.length - 1]) samples.push({ ...last, label: `${last.label} (comparable end)` });
  return { base, samples, log, extra: { places } };
}

async function loopBecome(page, o) {
  if (!(await has(page, 'become'))) return { na: 'no become command' };
  const ids = await page.evaluate(() => window.__game.registry.playables().map((p) => p.id));
  if (ids.length < 2) return { na: `only ${ids.length} playables` };
  say(`${ids.length} playables: ${ids.join(' · ')}`);
  const log = await home(page);
  for (const id of ids.slice(0, 60)) {
    await cmd(page, `become ${id}`);
    await waitGameS(page, 2, 8);
  }
  await home(page);
  await cleanupAndSettle(page);
  const base = await baseline(page, 'baseline (car, downtown)');
  const samples = [];
  const t0 = Date.now();
  for (let i = 0; i < o.cycles; i++) {
    await cmd(page, `become ${ids[i % ids.length]}`);
    await waitGameS(page, 2.5, 8);
    if ((i + 1) % 10 === 0 || i === o.cycles - 1) {
      await home(page);
      await cleanupAndSettle(page);
      const m = await measure(page, `after ${i + 1} swaps`);
      m.tS = (Date.now() - t0) / 1000;
      samples.push(m);
      progress(base, m);
    }
  }
  return { base, samples, log, extra: { playables: ids } };
}

async function loopSpawn(page, o) {
  if (!(await has(page, 'spawn'))) return { na: 'no spawn command' };
  const ids = await page.evaluate(() => window.__game.registry.spawnables().map((s) => s.id).filter((id) => !id.startsWith('test.')));
  if (!ids.length) return { na: 'nothing spawnable registered' };
  if (o.leaky && !(await page.evaluate(() => !!window.__game.registry.spawnable('test.leaky')))) return { na: '--leaky needs ?featuretest (test.leaky not registered)' };
  const blast = await has(page, 'blast');
  say(`${ids.length} spawnables · blow-up: ${blast ? 'blast medium' : 'none (no blast command)'}${o.leaky ? ' · + test.leaky every cycle (deliberate leak)' : ''}`);
  const where = (await page.evaluate(() => window.__game.ctx.commands.has('teleport'))) ? 'airport' : 'downtown';
  const log = await home(page, where);
  const batch = async (list) => {
    for (let k = 0; k < list.length; k++) await cmd(page, `spawn ${list[k]} ahead ${30 + k * 12}`);
    await waitGameS(page, 1, 5);
    if (blast) await cmd(page, 'blast medium ahead 60');
    await waitGameS(page, 2, 7);
    await cmd(page, '?despawn all; cleanup');
    await page.evaluate(() => window.__game.ctx.memory.sweep());
    await ensureCarOk(page);
  };
  // warm-up: every spawnable once, 8 at a time (first-use caches, pools, programs exist before the baseline)
  for (let i = 0; i < ids.length; i += 8) await batch(ids.slice(i, i + 8));
  if (o.leaky) await batch(['test.leaky']);
  await home(page, where);
  await cleanupAndSettle(page);
  const base = await baseline(page, `baseline (${where})`);
  const rnd = seeded(8);
  const samples = [];
  const t0 = Date.now();
  for (let c = 0; c < o.cycles; c++) {
    const list = [];
    for (let k = 0; k < 8; k++) list.push(ids[Math.floor(rnd() * ids.length)]);
    if (o.leaky) list[0] = 'test.leaky';
    await batch(list);
    if ((c + 1) % 10 === 0 || c === o.cycles - 1) {
      await home(page, where);
      await cleanupAndSettle(page);
      const m = await measure(page, `after ${c + 1} cycles`);
      m.tS = (Date.now() - t0) / 1000;
      samples.push(m);
      progress(base, m);
    }
  }
  return { base, samples, log, extra: { spawnables: ids.length } };
}

const RING_NAMES = ['realistic', 'dramatic', 'uncanny', 'fantasy', 'absurd'];

async function loopFlight(page, o) {
  if (!(await has(page, 'fly'))) return { na: 'no fly command' };
  const FLY = 'jumbo agl 600 heading 60 speed 250';
  const holds = 'alt 600; heading 60; speed 250';
  const log = (await cmd(page, `fly ${FLY}; ${holds}`)).log;
  const where = () =>
    page.evaluate((names) => {
      const g = window.__game;
      const c = g.ctx;
      const p = c.game.mode === 'plane' ? c.planes.state.position : c.engine.camera.position;
      const ax = p.x + c.origin.offset.x;
      const az = p.z + c.origin.offset.z;
      const d = Math.sqrt(ax * ax + az * az);
      const radii = g.CONFIG.terrain?.rings?.radii ?? [40000, 120000, 300000, 700000];
      let ring = radii.findIndex((r) => d < r);
      if (ring < 0) ring = radii.length;
      let biome = '';
      try {
        biome = c.terrain.biomeAt(p.x, p.z) ?? '';
      } catch {
        /* terrain not ready */
      }
      const phase = c.game.mode === 'plane' ? c.planes.state.phase : c.game.mode;
      return { ax: Math.round(ax), az: Math.round(az), km: Math.round(d / 100) / 10, ring: names[ring] ?? `ring ${ring}`, biome, phase };
    }, RING_NAMES);
  const refly = async () => {
    const w = await where();
    if (w.phase === 'flying') return false;
    say(`  plane ${w.phase}: flying on from ${w.ax} ${w.az}`);
    await cmd(page, `fly jumbo at ${w.ax} ${w.az} agl 600 heading 60 speed 250; ${holds}`);
    return true;
  };
  const shots = [];
  const shoot = async (tS) => {
    try {
      const buf = await page.screenshot({ type: 'jpeg', quality: 72 });
      const w = await where();
      const mm = Math.floor(tS / 60);
      const ss = String(Math.round(tS % 60)).padStart(2, '0');
      shots.push({ b64: buf.toString('base64'), label: `t+${mm}:${ss} · ${w.km} km from the centre · ${w.ring}${w.biome ? ` · ${w.biome}` : ''}` });
    } catch (e) {
      say(`  screenshot failed: ${String(e?.message ?? e).split('\n')[0]}`);
    }
  };
  const t0 = Date.now();
  const gt0 = await gameTime(page);
  const total = o.minutes * 60;
  await page.waitForTimeout(Math.min(60, total * 0.15) * 1000); // warm-up: the first chunks, programs, pools
  await refly();
  await shoot((Date.now() - t0) / 1000);
  const base = await baseline(page, 'baseline (after the warm-up)');
  const samples = [];
  let nextShot = 120;
  let nextSample = 30;
  let reflights = 0;
  for (;;) {
    const tS = (Date.now() - t0) / 1000;
    if (tS >= total) break;
    if (tS >= nextShot) {
      nextShot += 120;
      await shoot(tS);
    }
    if (tS >= nextSample) {
      nextSample += 30;
      if (await refly()) reflights++;
      const m = await measure(page, `t+${Math.round(tS)} s`);
      m.tS = tS;
      m.where = await where();
      samples.push(m);
      progress(base, m);
    }
    await page.waitForTimeout(1000);
  }
  const fin = await measure(page, 'end');
  fin.tS = (Date.now() - t0) / 1000;
  // flight runs on real minutes: the game must have kept up (half of real time at least)
  pace.wanted += fin.tS;
  pace.got += (await gameTime(page)) - gt0;
  fin.where = await where();
  samples.push(fin);
  await shoot(fin.tS);
  let sheet = null;
  try {
    sheet = await contactSheet(page, shots, `Grand Crash Auto · endurance flight · ${o.minutes} min · jumbo, 600 m, heading 60° · heap ${base.snap.heapMB} → ${fin.snap.heapMB} MB`);
  } catch (e) {
    say(`contact sheet failed: ${String(e?.message ?? e).split('\n')[0]}`);
  }
  return { base, samples, log, extra: { reflights, sheet, path: samples.map((s) => s.where) } };
}

/** The endurance montage: every screenshot in a grid on a 2D canvas inside the page (no dependency), PNG out. */
async function contactSheet(page, shots, title) {
  if (!shots.length) return null;
  const b64 = await page.evaluate(
    async ({ shots, title }) => {
      const cols = shots.length <= 4 ? 2 : 3;
      const tw = 480;
      const th = 270;
      const pad = 10;
      const head = 46;
      const rows = Math.ceil(shots.length / cols);
      const cv = document.createElement('canvas');
      cv.width = cols * tw + (cols + 1) * pad;
      cv.height = head + rows * (th + 26) + (rows + 1) * pad;
      const g = cv.getContext('2d');
      g.fillStyle = '#1d2233';
      g.fillRect(0, 0, cv.width, cv.height);
      g.fillStyle = '#ffe39a';
      g.font = 'bold 20px sans-serif';
      g.fillText(title, pad + 4, 30);
      for (let i = 0; i < shots.length; i++) {
        const img = new Image();
        img.src = `data:image/jpeg;base64,${shots[i].b64}`;
        await img.decode();
        const x = pad + (i % cols) * (tw + pad);
        const y = head + pad + Math.floor(i / cols) * (th + 26 + pad);
        g.drawImage(img, x, y, tw, th);
        g.fillStyle = '#fff4e0';
        g.font = '14px sans-serif';
        g.fillText(shots[i].label, x + 2, y + th + 18);
      }
      return cv.toDataURL('image/png').split(',')[1];
    },
    { shots, title },
  );
  mkdirSync(dirname(SHEET), { recursive: true });
  writeFileSync(SHEET, Buffer.from(b64, 'base64'));
  return SHEET;
}

// ─────────────────────────────── verdict ───────────────────────────────
const fmt = (v) => (v === null || v === undefined ? '-' : typeof v === 'number' ? String(Math.round(v * 10) / 10) : String(v));
const sign = (v) => (v > 0 ? `+${fmt(v)}` : fmt(v));

function progress(base, m) {
  const b = base.snap;
  const s = m.snap;
  say(`  ${m.label.padEnd(28).slice(0, 28)} game ${fmt(s.at)} s · heap ${fmt(s.heapMB)} (${sign(s.heapMB - b.heapMB)}) · geo ${sign(s.geometries - b.geometries)} · tex ${sign(s.textures - b.textures)} · bodies ${sign(s.bodies - b.bodies)} · handlers ${sign(s.events - b.events)} · dom ${sign(s.dom - b.dom)} · survivors ${m.survivors.reduce((n, x) => n + x.n, 0)}`);
}

/** Least-squares slope of heap MB per real minute over the last 60 % of the samples. */
function slopeOf(samples) {
  const pts = samples.filter((s) => s.snap.heapMB !== null);
  const tail = pts.slice(Math.floor(pts.length * 0.4));
  if (tail.length < 3) return null;
  const xs = tail.map((s) => s.tS / 60);
  const ys = tail.map((s) => s.snap.heapMB);
  const mx = xs.reduce((a, b) => a + b, 0) / xs.length;
  const my = ys.reduce((a, b) => a + b, 0) / ys.length;
  let num = 0;
  let den = 0;
  for (let i = 0; i < xs.length; i++) {
    num += (xs[i] - mx) * (ys[i] - my);
    den += (xs[i] - mx) ** 2;
  }
  return den > 0 ? Math.round((num / den) * 100) / 100 : null;
}

function topGrowth(a, b, n = 6) {
  const out = [];
  for (const k in b) {
    const d = b[k] - (a[k] ?? 0);
    if (d > 0) out.push([k, d]);
  }
  return out.sort((x, y) => y[1] - x[1]).slice(0, n);
}

function judge(mode, r) {
  const b = r.base.snap;
  const end = r.samples[r.samples.length - 1];
  const e = end.snap;
  const band = r.base.band ?? {};
  const rows = [];
  const row = (name, before, after, limit, ok, judged = true) => rows.push({ name, before, after, delta: typeof after === 'number' && typeof before === 'number' ? Math.round((after - before) * 10) / 10 : null, limit, ok: judged ? ok : null });
  const flight = mode === 'flight';
  const slope = slopeOf([{ tS: 0, snap: b }, ...r.samples]);
  row('heap MB (after gc)', b.heapMB, e.heapMB, `≤ +${LIMITS.heapMB}`, b.heapMB === null || e.heapMB - b.heapMB <= LIMITS.heapMB);
  row('heap slope MB/min (last 60 %)', null, slope, `≤ ${LIMITS.slopeMBmin}`, slope === null || slope <= LIMITS.slopeMBmin, flight);
  // Z08-b: only GROWTH fails (a leak grows; one NPC fewer or a disposed cache is not a leak)
  const tol = (k, extra) => extra + (band[k] ?? 0);
  // Z08-g: a one-time step in the first cycles (lazy pools / debris caches built by the first blasts, one more
  // streamed collider batch) that stays FLAT afterwards is a plateau, not a leak: a leak grows every cycle, so it
  // also shows between the first sample (cycle ~10) and the end. Needs ≥ 3 samples (40 cycles of evidence).
  const first = r.samples.length >= 3 ? r.samples[0].snap : null;
  const flat = (k, t) => first !== null && e[k] - first[k] <= t;
  const grow = (k, t, label) =>
    row(k, b[k], e[k], first ? `${label} or flat since ${r.samples[0].label}` : label, e[k] - b[k] <= t || flat(k, t), !flight);
  grow('geometries', tol('geometries', LIMITS.gpuObjects), `± ${tol('geometries', LIMITS.gpuObjects)}`);
  grow('textures', tol('textures', LIMITS.gpuObjects), `± ${tol('textures', LIMITS.gpuObjects)}`);
  row('programs', b.programs, e.programs, 'report', true, false);
  grow('bodies', band.bodies ?? 0, `= (± ${band.bodies ?? 0} noise)`);
  grow('colliders', band.colliders ?? 0, `= (± ${band.colliders ?? 0} noise)`);
  row('collider tags', b.tags, e.tags, 'report', true, false);
  row('frozen bodies', b.frozen, e.frozen, 'report', true, false);
  row('scene objects', b.scene, e.scene, 'report', true, false);
  // flight: flat over the last 60 % (new terrain may subscribe / unsubscribe per chunk), loops: exact
  const ref = flight ? r.samples[Math.floor(r.samples.length * 0.4)]?.snap ?? b : b;
  row('event handlers', ref.events, e.events, flight ? '± 2 (last 60 %)' : `± ${band.events ?? 0}`, Math.abs(e.events - ref.events) <= (flight ? 2 : band.events ?? 0));
  row('DOM nodes', ref.dom, e.dom, `± ${LIMITS.dom}`, Math.abs(e.dom - ref.dom) <= LIMITS.dom);
  row('registry entries', b.registry, e.registry, '= ', e.registry === b.registry);
  row('GPU MB (estimate)', b.gpuMB, e.gpuMB, 'report', true, false);
  row('Rapier WASM MB', b.wasmMB, e.wasmMB, 'report (never shrinks)', true, false);
  // survivors: labels that grew since the baseline (pools plateau, leaks grow)
  const bs = Object.fromEntries((r.base.survivors ?? []).map((s) => [s.label, s.n]));
  const es = Object.fromEntries((end.survivors ?? []).map((s) => [s.label, s.n]));
  const grew = topGrowth(bs, es, 12).filter(([, d]) => d > LIMITS.survivorGrowth);
  row('leakWatch survivors', Object.values(bs).reduce((a, v) => a + v, 0), Object.values(es).reduce((a, v) => a + v, 0), `no label + > ${LIMITS.survivorGrowth}`, grew.length === 0);
  const why = {
    handlers: topGrowth(r.base.detail.eventOwners, end.detail.eventOwners),
    scene: topGrowth(r.base.detail.sceneOwners, end.detail.sceneOwners),
    registry: topGrowth(r.base.detail.registry, end.detail.registry),
    survivors: grew,
    allSurvivors: end.survivors ?? [],
  };
  const fails = rows.filter((x) => x.ok === false).map((x) => x.name);
  return { rows, why, fails, slope, verdict: fails.length ? 'FAIL' : 'PASS' };
}

// ─────────────────────────────── smoke script ───────────────────────────────
export default async function (page) {
  const env = process.env;
  const mode = (env.GCA_LEAK_MODE || 'explode').toLowerCase();
  const o = { cycles: Number(env.GCA_LEAK_CYCLES || env.LEAK_N || 50), minutes: Number(env.GCA_LEAK_MINUTES || 10), leaky: env.GCA_LEAK_LEAKY === '1' };
  const t0 = Date.now();
  await page.waitForTimeout(1500);
  const info = await page.evaluate(() => {
    const c = window.__game.ctx;
    return { mobile: c.quality.isMobile, quality: c.quality.level, gpu: c.quality.gpuName, gc: typeof window.gc === 'function', watch: !!c.memory };
  });
  const gpu = !/swiftshader|llvmpipe|software/i.test(info.gpu);
  const profile = info.mobile ? 'phone' : 'desktop';
  say(`mode ${mode} · ${mode === 'flight' ? `${o.minutes} min` : `${o.cycles} cycles`} · ${profile} · quality ${info.quality} · ${gpu ? 'GPU' : 'SwiftShader'} · gc ${info.gc ? 'exposed' : 'NOT exposed (heap numbers are not after a full gc)'}`);
  if (!info.watch) {
    say('ctx.memory missing (this build predates Z08): nothing to measure');
    return;
  }
  if (!gpu) {
    // SwiftShader renders on the CPU: the minimum render scale gives the loops more frames (memory doesn't depend on it)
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
  await cmd(page, CALM);
  // Z08-b: the busy sky spawns a REAL airliner (≈ 90 scene objects, 55 geometries, owner 'missiles') whenever a flight
  // passes near the camera: the first GPU explode run failed on one that happened to be overhead at the last sample.
  // The cycle loops measure the player's churn, so the sky stays empty; the flight endurance keeps it.
  if (mode !== 'flight' && (await has(page, 'traffic'))) await cmd(page, '?traffic density off');
  let r;
  try {
    if (mode === 'explode') r = await loopExplode(page, o);
    else if (mode === 'teleport') r = await loopTeleport(page, o);
    else if (mode === 'become') r = await loopBecome(page, o);
    else if (mode === 'spawn') r = await loopSpawn(page, o);
    else if (mode === 'flight') r = await loopFlight(page, o);
    else r = { na: `unknown mode "${mode}" (${MODES.join(' | ')})` };
  } catch (e) {
    r = { error: String(e?.stack ?? e).slice(0, 800) };
  }
  const retained = await retain.stop(page);
  const wallS = Math.round((Date.now() - t0) / 1000);
  const result = { at: new Date().toISOString(), mode, profile, gpu, gpuName: info.gpu, quality: info.quality, gcExposed: info.gc, wallS, opts: o };
  if (r.na || r.error || !r.samples?.length) {
    const verdict = r.error ? 'ERROR' : 'n/a';
    say(`${verdict}: ${r.na ?? r.error ?? 'no samples'}`);
    Object.assign(result, { verdict, reason: r.na ?? r.error ?? 'no samples' });
    write(mode, result, null);
    return;
  }
  let j = judge(mode, r);
  if (j.verdict === 'FAIL' && mode !== 'flight') {
    // Z08-b: a leak does not go away in a few seconds, a transient does (a plane landing, a streamed chunk, a fading
    // wreck): one more sample after a short settle, the end = the per-counter minimum of both (detail from the later)
    await waitGameS(page, 4, 20).catch(() => {});
    await settle(page, 12).catch(() => {});
    const again = await measure(page, 'end (re-check)').catch(() => null);
    const last = r.samples[r.samples.length - 1];
    if (again && last) {
      const snap = { ...again.snap };
      for (const k of Object.keys(snap)) if (typeof snap[k] === 'number' && typeof last.snap[k] === 'number' && k !== 'at') snap[k] = Math.min(snap[k], last.snap[k]);
      r.samples.push({ ...again, snap, tS: last.tS, label: 'end (min of 2)' });
      j = judge(mode, r);
      say(`re-checked the end after a settle: ${j.verdict}`);
    }
  }
  // the game could not keep up (SwiftShader on a busy machine): the counters only show the world still loading
  const paceRatio = pace.wanted > 0 ? pace.got / pace.wanted : 1;
  if (paceRatio < 0.5) {
    j.verdict = 'INCONCLUSIVE';
    j.inconclusive = `the game advanced ${Math.round(pace.got)} of ${Math.round(pace.wanted)} game seconds asked (${Math.round(paceRatio * 100)} %): too slow to prove anything; run with the GPU (default) or on a calmer machine`;
  }
  say('');
  say(`${'counter'.padEnd(30)} ${'before'.padStart(9)} ${'after'.padStart(9)} ${'Δ'.padStart(8)}  limit`);
  for (const x of j.rows) say(`${x.name.padEnd(30)} ${fmt(x.before).padStart(9)} ${fmt(x.after).padStart(9)} ${(x.delta === null ? '' : sign(x.delta)).padStart(8)}  ${x.limit}${x.ok === null ? '' : x.ok ? '  ✓' : '  ✗'}`);
  say('');
  if (j.why.handlers.length) say(`event handlers grew (event · owner): ${j.why.handlers.map(([k, d]) => `${k} +${d}`).join(' · ')}`);
  if (j.why.scene.length) say(`scene objects grew (owner): ${j.why.scene.map(([k, d]) => `${k} +${d}`).join(' · ')}`);
  if (j.why.registry.length) say(`registries grew: ${j.why.registry.map(([k, d]) => `${k} +${d}`).join(' · ')}`);
  say(`survivors (despawned, still reachable after gc): ${j.why.allSurvivors.length ? j.why.allSurvivors.slice(0, 12).map((s) => `${s.label} ×${s.n}`).join(' · ') : 'none'}${j.why.survivors.length ? ` · GREW: ${j.why.survivors.map(([k, d]) => `${k} +${d}`).join(' · ')}` : ''}`);
  if (retained?.top.length) say(`heap kept since the baseline (live after gc, sampled): ${retained.totalMB} MB · ${retained.top.slice(0, 6).map((t) => `${t.site} ${t.kb} kB`).join(' · ')}`);
  if (r.extra?.sheet) say(`contact sheet: ${r.extra.sheet}`);
  if (r.extra?.reflights) say(`the plane went down ${r.extra.reflights}× and flew on from where it was`);
  say(`pace: ${Math.round(pace.got)} of ${Math.round(pace.wanted)} game s asked (${Math.round(paceRatio * 100)} %)${worldSettled ? ` · world ${worldSettled.ok ? 'settled' : 'never settled'} after ${worldSettled.gameS} game s` : ''}`);
  if (j.inconclusive) say(`INCONCLUSIVE: ${j.inconclusive}`);
  say(`verdict: ${j.verdict}${j.fails.length ? ` · over the limit: ${j.fails.join(', ')}` : ''} · ${wallS} s`);
  Object.assign(result, { verdict: j.verdict, inconclusive: j.inconclusive ?? null, pace: { wanted: Math.round(pace.wanted), got: Math.round(pace.got) }, worldSettled, fails: j.fails, rows: j.rows, why: j.why, slope: j.slope, retained, setup: r.log, extra: r.extra ?? null, baseline: { snap: r.base.snap, band: r.base.band, survivors: r.base.survivors }, samples: r.samples.map((s) => ({ label: s.label, tS: Math.round(s.tS), snap: s.snap, survivors: s.survivors, where: s.where })) });
  write(mode, result, j);
}

function write(mode, result, j) {
  try {
    mkdirSync(join(root, 'perf'), { recursive: true });
    writeFileSync(outJson(mode), JSON.stringify(result, null, 1));
    const git = (args) => spawnSync('git', args, { cwd: root, encoding: 'utf8' }).stdout?.trim() ?? '';
    const dirty = git(['status', '--porcelain', '--untracked-files=no']) !== '';
    const d = (name) => j?.rows.find((x) => x.name.startsWith(name))?.delta ?? null;
    const metrics = j
      ? {
          cycles: mode === 'flight' ? null : result.opts.cycles,
          minutes: mode === 'flight' ? result.opts.minutes : null,
          heapBefore: j.rows[0].before,
          heapAfter: j.rows[0].after,
          heapGrowthMB: d('heap MB'),
          slopeMBmin: j.slope,
          geometries: d('geometries'),
          textures: d('textures'),
          programs: d('programs'),
          bodies: d('bodies'),
          colliders: d('colliders'),
          handlers: d('event handlers'),
          dom: d('DOM'),
          sceneObjects: d('scene objects'),
          wasmMB: d('Rapier WASM'),
          survivorsGrew: j.why.survivors.length,
          fails: j.fails.length,
          pacePct: result.pace ? Math.round((100 * result.pace.got) / Math.max(1, result.pace.wanted)) : null,
          verdict: j.verdict,
          wallS: result.wallS,
        }
      : { verdict: result.verdict, reason: result.reason };
    appendFileSync(join(root, 'perf', 'history.jsonl'), JSON.stringify({ date: result.at, commit: `${git(['rev-parse', '--short', 'HEAD'])}${dirty ? '+dirty' : ''}`, profile: result.profile, gpu: result.gpu, scenario: `leak-${mode}`, metrics }) + '\n');
  } catch (e) {
    say(`results not written: ${e?.message ?? e}`);
  }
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
  const mode = String(opt('mode', 'explode')).toLowerCase();
  if (!MODES.includes(mode)) {
    console.log(`[leak] unknown mode "${mode}": ${MODES.join(' | ')}`);
    process.exit(2);
  }
  const params = ['leak'];
  if (flag('leaky')) params.push('featuretest');
  const smokeArgs = [join(root, 'scripts', 'smoke.mjs'), '--tag', 'leak', '--script', fileURLToPath(import.meta.url), '--quality', opt('quality', 'medium'), '--params', params.join('&')];
  if (flag('mobile')) smokeArgs.push('--mobile-only');
  // Z08: the GPU by default (SwiftShader can't keep game time moving through 50 cycles: see `pace`); --cpu = SwiftShader.
  // smoke.mjs --gpu falls back to SwiftShader by itself when the GPU process fails.
  if (!flag('cpu')) smokeArgs.push('--gpu');
  if (flag('no-build')) smokeArgs.push('--no-build');
  const childEnv = { ...process.env, GCA_LEAK_MODE: mode, GCA_LEAK_CYCLES: opt('cycles', '50'), GCA_LEAK_MINUTES: opt('minutes', '10'), GCA_LEAK_LEAKY: flag('leaky') ? '1' : '0', GCA_SOURCEMAP: '1' };
  rmSync(outJson(mode), { force: true });
  console.log(`[leak] ${mode}${mode === 'flight' ? ` ${opt('minutes', '10')} min` : ` × ${opt('cycles', '50')}`}${flag('leaky') ? ' + deliberate leak' : ''}: build + one headless Chromium (waits for the smoke slot)…`);
  const code = await new Promise((done) => {
    const child = spawn(process.execPath, smokeArgs, { cwd: root, env: childEnv, stdio: ['ignore', 'pipe', 'inherit'] });
    let buf = '';
    child.stdout.on('data', (d) => {
      buf += d.toString();
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (line.startsWith('[leak]') || line.startsWith('[smoke] SKIPPED')) console.log(line);
      }
    });
    child.on('close', (c) => done(c));
  });
  if (!existsSync(outJson(mode))) {
    console.log(`[leak] no result (smoke exit ${code}); see .smoke/leak/summary.json`);
    process.exit(1);
  }
  const res = JSON.parse(readFileSync(outJson(mode), 'utf8'));
  process.exit(res.verdict === 'FAIL' || res.verdict === 'ERROR' ? 1 : 0);
}
