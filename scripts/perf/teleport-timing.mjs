#!/usr/bin/env node
/**
 * Z09-b · Teleport timing: how long a teleport takes from the command to control, and to a complete view.
 *
 *   node scripts/perf/teleport-timing.mjs [--swiftshader] [--mobile] [--no-build] [--quality high] [--tag perf-teleport]
 *   (GPU by default: smoke --gpu, which falls back to SwiftShader when the GPU process fails. First run, Z09-b,
 *   2026-12-17, SwiftShader + quality high: 1–2 fps in the terrain, every reveal took > 12 s (the warp counts at most
 *   0.1 s a frame, so its 3 s max wait = 30 frames) → no usable numbers. The `fr @ fps` column says when that happens.)
 *   node scripts/smoke.mjs --tag <t> --script scripts/perf/teleport-timing.mjs --quality high    (same run)
 *   (= one smoke run: build + one headless Chromium; ~3–5 min under SwiftShader)
 * DURATION (Z09-c, GPU, 2026-12-17): build ~6 min (shared machine) + ~20 s a hop = ~13 min. From an agent's Bash tool:
 *   run it with run_in_background and timeout >= 1500000, redirect to a file (`> .smoke/tt.log 2>&1`), never `| tail`
 *   (Z09-c's run was killed at the 10-min default with the table buffered in tail: no numbers, smoke budget spent).
 *   The rows are written to .smoke/perf/teleport-timing.json after EVERY hop (`partial: true` until the verdict).
 *
 * 20 hops = 10 destination pairs across the rings (registry places, grouped by W01 ring or distance band; synthetic
 * `teleport at X Z` points fill up when the world has too few places), interleaved:
 *   A (cold)     : wait 1.2 s, teleport <place> alt ground|500
 *   B (prefetch) : `streaming prefetch X Z`, wait 1.2 s (a god-menu hover then a click), teleport <place> alt …
 * so both passes see the same machine load and the same ring mix (each pass: 7 ground + 3 air arrivals; never the
 * same place twice: revisits would hit the tile cache). Per hop, read every frame in the page:
 *   control  = command → the reveal (teleport.last changes; also teleport.last.ms = the Teleporter's own number)
 *   stream   = ctx.streaming.last (prepare → ready ms, timed out?) = what the warp waited for
 *   complete = command → no tile holes in the view AND no terrain worker job pending (fine tiles + trees placed)
 *   holes@control, a screenshot at control (must show terrain), fall-through (player > 3 m under the ground 2.5 s
 *   after control), visible frames > 50 ms in the 5 s after control (meaningful with --gpu only).
 * Targets (Z09): median control ≤ 2.0 s desktop / 3.0 s phone on the ground, ≤ 0.8 s in the air (the warp's own
 * minimum hold is part of it: coverIn + minHold ≈ 0.75 s); complete ≤ 6 s / 9 s; prefetch cuts the ground median by
 * ≥ 25 %. Output: the table ("[tt] …"), .smoke/perf/teleport-timing.json, screenshots .smoke/<tag>/tt-NN-*.png,
 * one line in perf/history.jsonl (scenario "teleport-timing"). SwiftShader: the renderer starves the main thread
 * (uploads run per frame), the numbers are pessimistic; read the ratios (A vs B, stream vs control).
 */
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CALM } from './scenarios.mjs';
import { parse, runSteps, waitGame } from './suite.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT = join(root, '.smoke', 'perf', 'teleport-timing.json');
const say = (s) => console.log(`[tt] ${s}`);
const PAIRS = 10;
const HOVER_MS = 1200;
/** Command → complete cap (Z09-c: 15 → 10 s, so the run fits an agent's tool limit better). */
const COMPLETE_CAP_MS = 10000;
/** Command → reveal cap. Generous: SwiftShader can drop to 1–2 fps in terrain and the warp counts ≤ 0.1 s a frame. */
const CONTROL_CAP_MS = 45000;
/** Stop starting new hops after this (the smoke run must end). */
const RUN_CAP_S = 900;

const median = (a) => {
  const v = a.filter((x) => Number.isFinite(x) && x >= 0).sort((x, y) => x - y);
  if (!v.length) return null;
  const m = v.length >> 1;
  return Math.round(v.length & 1 ? v[m] : (v[m - 1] + v[m]) / 2);
};
/** Z09-d: a page that stops ticking (Z09-d's run hung 10 min in hop 6, rAF dead) must not eat the run: hop calls race this. */
const STALL_MS = 90000;
const orStall = (p, ms = STALL_MS) => Promise.race([p, new Promise((r) => setTimeout(() => r('__stall'), ms))]);
/**
 * Z09-h: where is the main thread when the page stops answering? Pause V8 over CDP (an interrupt: works inside a JS
 * loop), take the stack, resume; twice, 3 s apart (same frames = a loop / one huge job). The bundle is minified, so
 * each frame carries ~120 chars of source around it (property names + strings survive): grep src for them.
 */
let stall = null;
async function stallStacks(page, label) {
  const out = { label, samples: [] };
  let cdp = null;
  try {
    cdp = await page.context().newCDPSession(page);
    const urls = new Map();
    const src = new Map();
    cdp.on('Debugger.scriptParsed', (e) => urls.set(e.scriptId, e.url));
    await Promise.race([cdp.send('Debugger.enable'), new Promise((_, x) => setTimeout(() => x(new Error('Debugger.enable timed out')), 15000))]);
    for (let k = 0; k < 2; k++) {
      if (k) await new Promise((r) => setTimeout(r, 3000));
      const paused = new Promise((r) => cdp.once('Debugger.paused', r));
      await cdp.send('Debugger.pause');
      const ev = await Promise.race([paused, new Promise((r) => setTimeout(() => r(null), 10000))]);
      if (!ev) {
        out.samples.push([{ fn: 'no pause in 10 s (main thread not in JS: GPU / layout / native?)' }]);
        continue;
      }
      const frames = [];
      for (const f of ev.callFrames.slice(0, 16)) {
        const { scriptId, lineNumber, columnNumber } = f.location;
        let snip = '';
        try {
          if (!src.has(scriptId)) src.set(scriptId, (await cdp.send('Debugger.getScriptSource', { scriptId })).scriptSource.split('\n'));
          const ln = src.get(scriptId)[lineNumber] ?? '';
          snip = ln.slice(Math.max(0, columnNumber - 60), columnNumber + 60);
        } catch {
          /* source */
        }
        frames.push({ fn: f.functionName || '(anon)', at: `${String(urls.get(scriptId) || f.url || '').split('/').pop()}:${lineNumber + 1}:${columnNumber + 1}`, snip });
      }
      out.samples.push(frames);
      await cdp.send('Debugger.resume').catch(() => {});
    }
    await cdp.send('Debugger.disable').catch(() => {});
  } catch (e) {
    out.error = String(e?.message ?? e);
  }
  for (const [k, fr] of out.samples.entries()) {
    say(`stall stack ${k + 1} (${label}):`);
    for (const f of fr) say(`   ${f.fn} ${f.at ?? ''}  ${f.snip ? '‹' + f.snip.replace(/\s+/g, ' ') + '›' : ''}`);
  }
  if (out.error) say(`stall stack failed: ${out.error}`);
  stall = out;
  return out;
}
const s1 = (ms) => (ms == null || ms < 0 ? '  —  ' : (ms / 1000).toFixed(2).padStart(5));

/** 2 × PAIRS destinations, round-robin across the rings, ≥ 3 km apart (ABSOLUTE). */
async function destinations(page) {
  return page.evaluate((n) => {
    const g = window.__game;
    const c = g.ctx;
    let all = [];
    try {
      all = g.registry.places(c).filter((p) => p.category !== 'custom' && !p.id.endsWith('-rwy') && Number.isFinite(p.ax) && Number.isFinite(p.az));
    } catch {
      all = [];
    }
    const band = (p) => {
      if (Number.isFinite(p.ring)) return p.ring;
      const d = Math.sqrt(p.ax * p.ax + p.az * p.az);
      return d < 6000 ? 0 : d < 15000 ? 1 : d < 40000 ? 2 : d < 100000 ? 3 : 4;
    };
    const groups = new Map();
    for (const p of all) {
      const r = band(p);
      if (!groups.has(r)) groups.set(r, []);
      groups.get(r).push(p);
    }
    // spread inside a ring: alternate far / near so both passes get both
    for (const list of groups.values()) list.sort((a, b) => Math.sqrt(a.ax * a.ax + a.az * a.az) - Math.sqrt(b.ax * b.ax + b.az * b.az));
    const rings = [...groups.keys()].sort((a, b) => a - b);
    const picked = [];
    const far = (x, z) => Math.sqrt(x * x + z * z) > 1500 && picked.every((q) => Math.sqrt((q.ax - x) ** 2 + (q.az - z) ** 2) > 3000);
    const idx = new Map(rings.map((r) => [r, 0]));
    for (let guard = 0; picked.length < 2 * n && guard < 400; guard++) {
      let any = false;
      for (const r of rings) {
        const list = groups.get(r);
        let i = idx.get(r);
        while (i < list.length && !far(list[i].ax, list[i].az)) i++;
        if (i < list.length) {
          const p = list[i];
          picked.push({ id: p.id, name: p.name, ax: Math.round(p.ax), az: Math.round(p.az), ring: r, cat: p.category });
          any = true;
          i++;
        }
        idx.set(r, i);
        if (picked.length >= 2 * n) break;
      }
      if (!any) break;
    }
    // too few places: synthetic points north / east (the endless side), 5 … 120 km
    const D = [5000, 9000, 14000, 22000, 35000, 50000, 70000, 95000, 120000];
    for (let k = 0; picked.length < 2 * n && k < 60; k++) {
      const d = D[k % D.length] * (1 + 0.13 * Math.floor(k / D.length));
      const a = -Math.PI / 2 + ((k * 0.61803) % 1) * (Math.PI / 2); // between north (-Z) and east (+X)
      const x = Math.round(Math.cos(a) * d);
      const z = Math.round(Math.sin(a) * d);
      if (far(x, z)) picked.push({ id: '', name: `at ${x} ${z}`, ax: x, az: z, ring: d < 6000 ? 0 : d < 15000 ? 1 : d < 40000 ? 2 : d < 100000 ? 3 : 4, cat: 'synthetic' });
    }
    return { places: all.length, picked };
  }, PAIRS);
}

/** One hop: resolves at control (screenshot time); the page keeps measuring until complete. */
function hop(page, cmd, capMs) {
  return page.evaluate(
    ([cmd, capMs, COMPLETE_CAP]) =>
      new Promise((done) => {
        const g = window.__game;
        const c = g.ctx;
        const rd = g.registry.agentStateReaders().get('teleport');
        const tp = () => {
          try {
            return rd ? rd.read(c) : null;
          } catch {
            return null;
          }
        };
        const terr = c.terrain;
        const holes = () => terr?.tiles?.stats?.holes ?? -1;
        // tile + scatter jobs queued or in flight (rings / rivers / giants / chunks have their own rhythm)
        const pending = () => {
          const pool = terr?.pool;
          if (!pool?.queue || !pool?.inFlight) return pool?.pending ?? -1;
          let n = 0;
          for (const j of pool.queue.values()) if (j.msg?.type === 'tile' || j.msg?.type === 'scatter') n++;
          for (const f of pool.inFlight.values()) if (f.type === 'tile' || f.type === 'scatter') n++;
          return n;
        };
        const j0 = tp();
        const last0 = j0?.last ?? null;
        const key0 = last0 ? JSON.stringify(last0) : '';
        const count0 = j0?.count ?? 0;
        window.__ttHere0 = terr?.pool?.stats?.here ?? 0; // Z09-l
        // Z09-u: provisional collider chunks (Z09-t): got / swapped / resnapped this hop + the car around each exact swap
        const provNow = () => terr?.provisionalStats ?? null;
        const pv0 = provNow() ? { ...provNow() } : null;
        const focusY = () => {
          const f = c.control?.active?.focus;
          return f && Number.isFinite(f.y) ? f.y : NaN;
        };
        const aglNow = () => {
          try {
            const f = c.control?.active?.focus;
            if (!f) return NaN;
            const gy = c.world.groundHeightAt(f.x, f.z);
            return Number.isFinite(gy) ? f.y - gy : NaN;
          } catch {
            return NaN;
          }
        };
        const T = (window.__tt = { cmd, reply: '', t0: performance.now(), frames: 0, framesToControl: null, fps: null, control: null, complete: null, tpMs: null, stream: null, holesAtControl: null, pendingAtControl: null, oldestAtControl: null, farAtControl: null, fastAtControl: null, hereAtControl: null, prov: null, swaps: 0, swapsPre: 0, swapDy: 0, fellInfo: null, swapAglMin: null, swapAglMax: null, holesMax: 0, slow50: 0, worstMs: 0, fell: null, agl: null, done: false });
        try {
          T.reply = String(c.commands.exec(cmd)).split('\n')[0].slice(0, 160);
        } catch (e) {
          T.reply = `error: ${e?.message ?? e}`;
        }
        if (/^error/i.test(T.reply)) {
          T.done = true;
          done({ ...T });
          return;
        }
        let prev = performance.now();
        let resolved = false;
        let aglAt = 0;
        let swPrev = pv0?.swapped ?? 0;
        let yPrev = focusY();
        let swapCheck = 0;
        const tick = () => {
          const now = performance.now();
          const dtf = now - prev;
          prev = now;
          const el = now - T.t0;
          T.frames++;
          const h = holes();
          if (h > T.holesMax) T.holesMax = h;
          // Z09-u: an exact chunk swapped over a provisional one this frame → the car's jump + its height above ground 10 frames later
          const pv = provNow();
          const yNow = focusY();
          if (pv && pv0) {
            T.prov = { got: pv.got - pv0.got, swapped: pv.swapped - pv0.swapped, resnapped: pv.resnapped - pv0.resnapped };
            if (pv.swapped > swPrev && !(T.control !== null && T.control >= 0)) T.swapsPre += pv.swapped - swPrev; // behind the warp: the reveal poses the car
            else if (pv.swapped > swPrev) {
              T.swaps += pv.swapped - swPrev;
              const dy = Math.abs(yNow - yPrev);
              if (Number.isFinite(dy) && dy > T.swapDy) T.swapDy = Math.round(dy * 100) / 100;
              swapCheck = T.frames + 10;
            }
            swPrev = pv.swapped;
          }
          if (swapCheck && T.frames >= swapCheck) {
            swapCheck = 0;
            const a = aglNow();
            if (Number.isFinite(a)) {
              const ar = Math.round(a * 10) / 10;
              if (T.swapAglMin === null || ar < T.swapAglMin) T.swapAglMin = ar;
              if (T.swapAglMax === null || ar > T.swapAglMax) T.swapAglMax = ar;
            }
          }
          yPrev = yNow;
          if (T.control === null) {
            const j = tp();
            // the reveal writes a new teleport.last (count moves at the command, last at the reveal)
            if (j && j.last && (j.count ?? 0) > count0 && (j.last !== last0 || JSON.stringify(j.last) !== key0)) {
              T.control = Math.round(el);
              T.framesToControl = T.frames;
              T.fps = Math.round((T.frames * 10000) / Math.max(1, el)) / 10;
              T.tpMs = j.last.ms ?? null;
              T.stream = c.streaming?.last ? { ...c.streaming.last } : null;
              T.holesAtControl = h;
              T.pendingAtControl = pending();
              T.oldestAtControl = terr?.pool?.oldestInFlightMs ?? null; // Z09-j: a worker stuck on a long job
              T.farAtControl = terr?.pool?.farJobMs ?? null; // Z09-k: the far worker's giants / ring job (not a tile worker)
              T.fastAtControl = terr?.pool?.fastJobMs ?? null; // Z09-l: the fast lane's current job
              T.hereAtControl = terr?.pool?.stats ? terr.pool.stats.here - (window.__ttHere0 ?? 0) : null; // Z09-l: emergency main-thread cover tiles this hop
              aglAt = now + 2500;
            } else if (el > capMs) {
              T.control = -1;
            }
            if (T.control !== null && !resolved) {
              resolved = true;
              done({ ...T });
            }
          } else if (T.control >= 0) {
            if (now - T.t0 - T.control < 5000 && dtf > 50) {
              T.slow50++;
              if (dtf > T.worstMs) T.worstMs = Math.round(dtf);
            }
            if (aglAt && now >= aglAt) {
              aglAt = 0;
              try {
                const f = c.control?.active?.focus;
                if (f) {
                  const gy = c.world.groundHeightAt(f.x, f.z);
                  T.agl = Math.round(f.y - gy);
                  const below = Number.isFinite(gy) && f.y < gy - 3;
                  T.fell = below;
                  if (below) {
                    // Z09-u: what was (not) under the car: the first solid surface from 600 m above, the terrain's exact / any data
                    let rayY = null;
                    let under = null;
                    try {
                      const hit = c.physics.raycast({ x: f.x, y: f.y + 600, z: f.z }, { x: 0, y: -1, z: 0 }, 2000);
                      rayY = hit ? Math.round((f.y + 600 - hit.toi) * 10) / 10 : null;
                      // Z09-v: a solid surface right under the car (≤ 4 m) = it STANDS on something real: the exact height
                      // (groundHeightAt: W05 landmark pads / a deck) is not built under it yet (a provisional natural-ground
                      // chunk, a highway deck still streaming) = no fall-through. Fell = nothing under it.
                      const h2 = c.physics.raycast({ x: f.x, y: f.y + 0.5, z: f.z }, { x: 0, y: -1, z: 0 }, 4.5);
                      under = h2 ? Math.round((f.y + 0.5 - h2.toi) * 10) / 10 : null;
                    } catch {
                      /* physics */
                    }
                    if (under !== null) T.fell = false;
                    const road = (() => {
                      try {
                        const r = c.highways?.roadHeightAt?.(f.x, f.z);
                        return r == null ? null : Math.round(r * 10) / 10;
                      } catch {
                        return null;
                      }
                    })();
                    const ex = terr?.exactReady ? terr.exactReady(f.x, f.z, 8) : null;
                    const any = terr?.isReady ? terr.isReady(f.x, f.z, 8) : null;
                    T.fellInfo = { y: Math.round(f.y * 10) / 10, gy: Math.round(gy * 10) / 10, rayY, under, road, standing: under !== null, exact: ex, ready: any, mode: c.game?.mode ?? null, active: c.control?.active?.id ?? null };
                  }
                }
              } catch {
                /* world */
              }
            }
            if (T.complete === null && h === 0 && pending() === 0 && !c.streaming?.busy) T.complete = Math.round(el);
          }
          const finished = T.control === -1 || ((T.complete !== null || now - T.t0 - (T.control ?? 0) > COMPLETE_CAP) && !aglAt && now - T.t0 - (T.control ?? 0) >= 5000);
          if (finished) {
            T.done = true;
            return;
          }
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      }),
    [cmd, capMs, COMPLETE_CAP_MS],
  );
}

/** Smoke script: the timing run. */
export default async function (page, h) {
  const tStart = Date.now();
  await page.waitForTimeout(1500);
  const info = await page.evaluate(() => {
    const c = window.__game.ctx;
    return { mobile: c.quality.isMobile, quality: c.quality.level, gpu: c.quality.gpuName, streaming: { ...window.__game.CONFIG.streaming } };
  });
  const gpu = !/swiftshader|llvmpipe|software/i.test(info.gpu ?? '');
  const profile = info.mobile ? 'phone' : 'desktop';
  const T = info.mobile ? { ground: 3000, air: 800, complete: 9000 } : { ground: 2000, air: 800, complete: 6000 };
  say(`${profile} · quality ${info.quality} · ${gpu ? 'GPU' : 'SwiftShader: absolute times pessimistic, compare A vs B'} · ${info.gpu}`);
  if (!gpu) {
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
  await runSteps(page, parse(`${CALM}; car; teleport downtown alt ground; wait 2`));
  const D = await destinations(page);
  say(`${D.places} registry places · ${D.picked.length} destinations picked (rings ${[...new Set(D.picked.map((p) => p.ring))].join(', ')})`);
  const hops = [];
  for (let i = 0; i < D.picked.length; i++) {
    if ((Date.now() - tStart) / 1000 > RUN_CAP_S) {
      say(`run cap ${RUN_CAP_S} s reached: ${D.picked.length - i} hops skipped`);
      break;
    }
    const p = D.picked[i];
    const pass = i % 2 === 0 ? 'A' : 'B';
    const j = i >> 1; // index inside the pass
    const air = j % 3 === 2;
    const where = p.id ? p.id : `at ${p.ax} ${p.az}`;
    let cmd = `teleport ${where} alt ${air ? '500' : 'ground'}`;
    // the previous hop must be idle (reveal finished) before the next command
    await page.waitForFunction(() => {
      const g = window.__game;
      const r = g.registry.agentStateReaders().get('teleport');
      return !(r && r.read(g.ctx)?.busy);
    }, null, { timeout: 30000 }).catch(() => {});
    if (pass === 'B' && (await orStall(runSteps(page, parse(`streaming prefetch ${p.ax} ${p.az}`)))) === '__stall') {
      say(`hop ${i + 1}: the page stopped answering (prefetch): run ends here`);
      await stallStacks(page, `hop ${i + 1} prefetch ${p.ax} ${p.az}`);
      break;
    }
    await page.waitForTimeout(HOVER_MS);
    let r0 = await orStall(hop(page, cmd, CONTROL_CAP_MS));
    if (r0 === '__stall') {
      say(`hop ${i + 1} (${cmd}): the page stopped answering for ${STALL_MS / 1000} s: run ends here`);
      await stallStacks(page, `hop ${i + 1} ${cmd} (${p.ax} ${p.az})`);
      break;
    }
    if (r0.control === null && /^error/i.test(r0.reply) && p.id) {
      // a place id the teleport parser misreads (e.g. "anchorage.-1_-1"): same spot by coordinates
      cmd = `teleport at ${p.ax} ${p.az} alt ${air ? '500' : 'ground'}`;
      r0 = await orStall(hop(page, cmd, CONTROL_CAP_MS));
      if (r0 === '__stall') {
        await stallStacks(page, `hop ${i + 1} ${cmd}`);
        break;
      }
    }
    const reached = typeof r0.control === 'number' && r0.control >= 0;
    const shot = `tt-${String(i + 1).padStart(2, '0')}-${pass}-${(p.id || 'xz').replace(/[^a-z0-9]+/gi, '_').slice(0, 24)}`;
    if (reached) await h.shot(shot).catch(() => {});
    await page.waitForFunction(() => window.__tt?.done, null, { timeout: COMPLETE_CAP_MS + 30000 }).catch(() => {});
    // Z09-e: who ran the slow frames of this hop (perf hitches since the command: covered = behind the fade)
    const r = await orStall(
      page.evaluate(() => {
        const T = window.__tt;
        const hz = { n: 0, covered: 0, ms: 0, kinds: {}, owners: {}, places: {}, worst: '' };
        try {
          const perf = window.__game.ctx.perf;
          let worst = 0;
          for (const x of perf?.hitches ?? []) {
            if (x.at * 1000 < T.t0) continue;
            hz.n++;
            if (x.covered) hz.covered++;
            hz.ms += x.ms;
            hz.kinds[x.kind] = (hz.kinds[x.kind] ?? 0) + 1;
            for (const [o, ms] of x.top ?? []) hz.owners[o] = Math.round((hz.owners[o] ?? 0) + ms);
            if (x.span) hz.owners[`span:${x.span[0]}`] = Math.round((hz.owners[`span:${x.span[0]}`] ?? 0) + x.span[1]);
            // Z09-e: a slow place provider leaves a "place:<feature>" mark (registry.askProvider)
            for (const m of x.marks ?? []) if (m.startsWith('place:')) hz.places[m.split(' ')[0].slice(6)] = (hz.places[m.split(' ')[0].slice(6)] ?? 0) + 1;
            if (x.ms > worst) {
              worst = x.ms;
              hz.worst = `${Math.round(x.ms)} ms ${x.culprit}`.slice(0, 140);
            }
          }
          hz.ms = Math.round(hz.ms);
        } catch {
          /* perf off */
        }
        return { ...T, hitch: hz };
      }),
    );
    if (r === '__stall') {
      say(`hop ${i + 1}: the page stopped answering after control: run ends here`);
      await stallStacks(page, `hop ${i + 1} after control ${cmd}`);
      break;
    }
    const row = { i: i + 1, pass, air, id: p.id, name: p.name, ring: p.ring, ax: p.ax, az: p.az, cmd, reply: r.reply, control: r.control ?? -1, frames: r.framesToControl, fps: r.fps, tpMs: r.tpMs, stream: r.stream, complete: r.complete, holesAtControl: r.holesAtControl, pendingAtControl: r.pendingAtControl, oldestAtControl: r.oldestAtControl, farAtControl: r.farAtControl, fastAtControl: r.fastAtControl, hereAtControl: r.hereAtControl, holesMax: r.holesMax, slow50: r.slow50, worstMs: r.worstMs, agl: r.agl, prov: r.prov, swaps: r.swaps, swapDy: r.swapDy, swapAglMin: r.swapAglMin, swapAglMax: r.swapAglMax, swapsPre: r.swapsPre, fellInfo: r.fellInfo, fell: r.fell, hitch: r.hitch, shot: reached ? shot : null };
    hops.push(row);
    // Z09-c: the rows so far, after every hop (a run stopped by a tool timeout still leaves its numbers)
    try {
      mkdirSync(dirname(OUT), { recursive: true });
      writeFileSync(OUT, JSON.stringify({ at: new Date().toISOString(), partial: true, profile, gpu, gpuName: info.gpu, quality: info.quality, config: info.streaming, hops, verdict: 'PARTIAL' }, null, 2));
    } catch {
      /* fs */
    }
    say(
      `${String(row.i).padStart(2)} ${pass} ${air ? 'air ' : 'gnd '} r${row.ring} ${String(p.name).padEnd(24).slice(0, 24)} control ${s1(row.control)} s · stream ${s1(row.stream?.ms)}${row.stream?.timedOut ? ` TO(${row.stream.why ?? '?'})` : '   '} · complete ${s1(row.complete)} · holes@ctl ${row.holesAtControl ?? '-'} · jobs@ctl ${row.pendingAtControl ?? '-'} · oldest ${row.oldestAtControl ?? '-'} ms (far ${row.farAtControl ?? '-'} fast ${row.fastAtControl ?? '-'}) · here ${row.hereAtControl ?? '-'} · agl ${row.agl ?? '-'} · prov ${row.prov ? `${row.prov.got}/${row.prov.swapped}/${row.prov.resnapped} (pre ${row.swapsPre ?? 0})` : '-'}${row.swaps ? ` (swap dy ${row.swapDy} agl ${row.swapAglMin}..${row.swapAglMax})` : ''} · ${row.frames ?? '-'} fr @ ${row.fps ?? '-'} fps${row.fell ? ` FELL ${JSON.stringify(row.fellInfo ?? {})}` : row.fellInfo ? ` BELOW-EXACT (standing) ${JSON.stringify(row.fellInfo)}` : ''}${/^error/i.test(row.reply) ? ` · ${row.reply}` : ''}`,
    );
    const ho = Object.entries(r.hitch?.owners ?? {}).sort((a, b) => b[1] - a[1]).slice(0, 4);
    if (r.hitch?.n) say(`     hitches ${r.hitch.n} (${r.hitch.covered} covered, ${r.hitch.ms} ms) ${Object.entries(r.hitch.kinds).map(([k, v]) => `${k} ${v}`).join(' ')} · top ${ho.map(([o, ms]) => `${o} ${ms}`).join(' · ')} · worst ${r.hitch.worst}${Object.keys(r.hitch.places ?? {}).length ? ` · places ${Object.keys(r.hitch.places).join(' ')}` : ''}`);
  }
  // ── verdict ──
  const sel = (pass, air) => hops.filter((x) => x.pass === pass && x.air === air && x.control >= 0);
  const sum = {};
  for (const pass of ['A', 'B']) {
    for (const air of [false, true]) {
      const l = sel(pass, air);
      sum[`${pass}${air ? 'air' : 'gnd'}`] = {
        n: l.length,
        control: median(l.map((x) => x.control)),
        stream: median(l.map((x) => x.stream?.ms)),
        complete: median(l.map((x) => x.complete)),
        timeouts: l.filter((x) => x.stream?.timedOut).length,
      };
    }
  }
  const allGnd = hops.filter((x) => !x.air && x.control >= 0);
  const allAir = hops.filter((x) => x.air && x.control >= 0);
  const gndMed = median(sel('A', false).map((x) => x.control));
  const airMed = median(allAir.map((x) => x.control));
  const cmpMed = median(allGnd.map((x) => x.complete));
  const gain = sum.Agnd.control && sum.Bgnd.control ? Math.round((1 - sum.Bgnd.control / sum.Agnd.control) * 100) : null;
  const gainStream = sum.Agnd.stream && sum.Bgnd.stream ? Math.round((1 - sum.Bgnd.stream / sum.Agnd.stream) * 100) : null;
  const fell = hops.filter((x) => x.fell).length;
  const lost = hops.filter((x) => x.control < 0).length;
  const voidRisk = hops.filter((x) => (x.holesAtControl ?? 0) > 0).length;
  // Z09-u: provisional chunks: every one should be swapped for the exact one; a swap must not pop / drop the car
  const pvSum = hops.reduce((a, x) => (x.prov ? { got: a.got + x.prov.got, swapped: a.swapped + x.prov.swapped, resnapped: a.resnapped + x.prov.resnapped } : a), { got: 0, swapped: 0, resnapped: 0 });
  const swapBad = hops.filter((x) => !x.air && x.swaps && ((x.swapAglMin ?? 0) < -0.5 || (x.swapAglMax ?? 0) > 3)).length;
  const swapDyMax = Math.max(0, ...hops.map((x) => x.swapDy ?? 0));
  say('');
  say(`pass        n  control  stream complete  timeouts   (medians, s)`);
  for (const [k, v] of Object.entries(sum)) say(`${k.padEnd(10)} ${String(v.n).padStart(2)}   ${s1(v.control)}   ${s1(v.stream)}   ${s1(v.complete)}   ${v.timeouts}`);
  const checks = [
    { what: `ground control median (cold) ≤ ${T.ground / 1000} s`, ok: gndMed != null && gndMed <= T.ground, val: s1(gndMed) },
    { what: `air control median ≤ ${T.air / 1000} s`, ok: airMed != null && airMed <= T.air, val: s1(airMed) },
    { what: `complete median ≤ ${T.complete / 1000} s`, ok: cmpMed != null && cmpMed <= T.complete, val: s1(cmpMed) },
    { what: 'prefetch cuts the ground control median ≥ 25 %', ok: gain != null && gain >= 25, val: gain == null ? '—' : `${gain} % (stream ${gainStream ?? '—'} %)` },
    { what: 'no fall-through', ok: fell === 0, val: String(fell) },
    { what: 'every hop reached control', ok: lost === 0, val: String(lost) },
    { what: 'no tile holes at control (void)', ok: voidRisk === 0, val: String(voidRisk) },
    { what: 'provisional chunks swapped for exact ones (≥ 90 %)', ok: pvSum.got === 0 || pvSum.swapped >= 0.9 * pvSum.got, val: `got ${pvSum.got} · swapped ${pvSum.swapped} · resnapped ${pvSum.resnapped}` },
    { what: 'no car pop / drop at an exact swap (agl −0.5…3 m)', ok: swapBad === 0, val: `${swapBad} bad · max swap-frame dy ${swapDyMax} m` },
  ];
  for (const c of checks) say(`${c.ok ? 'ok  ' : 'MISS'} ${c.what}: ${c.val}`);
  // Z09-e: the owners of every slow frame of the run (exclusive ms summed over hitches, top 3 per hitch)
  const own = {};
  let hn = 0;
  for (const x of hops) {
    hn += x.hitch?.n ?? 0;
    for (const [o, ms] of Object.entries(x.hitch?.owners ?? {})) own[o] = (own[o] ?? 0) + ms;
  }
  const ownTop = Object.entries(own).sort((a, b) => b[1] - a[1]).slice(0, 10);
  if (hn) say(`hitch owners over ${hn} slow frames (ms): ${ownTop.map(([o, ms]) => `${o} ${ms}`).join(' · ')}`);
  // Z09-e: the place providers by their slowest call (registry.placeStats): who to ask when wondersUi / teleport lead
  const placeStats = await orStall(page.evaluate(() => window.__game.registry.placeStats?.(10) ?? []), 15000).catch(() => []);
  if (Array.isArray(placeStats) && placeStats.length) say(`place providers, slowest call (ms): ${placeStats.map((p) => `${p.feature} ${p.maxMs} (×${p.n}, held ${p.held})`).join(' · ')}`);
  const fm = median(hops.map((x) => (x.fps == null ? NaN : x.fps * 10)));
  const fpsMed = fm == null ? NaN : fm / 10;
  if (Number.isFinite(fpsMed) && fpsMed < 15) say(`median ${fpsMed} fps from command to control: the warp counts ≤ 0.1 s a frame, times are inflated (read the frame counts)`);
  const verdict = checks.every((c) => c.ok) ? 'PASS' : gpu ? 'FAIL' : 'INFO';
  say(`verdict ${verdict}${gpu ? '' : ' (SwiftShader: informative)'} · ${Math.round((Date.now() - tStart) / 1000)} s`);
  const result = { at: new Date().toISOString(), profile, gpu, gpuName: info.gpu, quality: info.quality, config: info.streaming, hops, sum, checks, hitchOwners: ownTop, placeStats: Array.isArray(placeStats) ? placeStats : [], stall, verdict };
  try {
    mkdirSync(dirname(OUT), { recursive: true });
    writeFileSync(OUT, JSON.stringify(result, null, 2));
    const git = (a) => spawnSync('git', a, { cwd: root, encoding: 'utf8' }).stdout?.trim() ?? '';
    const metrics = { fps: Number.isFinite(fpsMed) ? fpsMed : null, ctlGnd: sum.Agnd.control, ctlGndPrefetch: sum.Bgnd.control, ctlAir: airMed, streamGnd: sum.Agnd.stream, complete: cmpMed, prefetchGain: gain, timeouts: hops.filter((x) => x.stream?.timedOut).length, prov: pvSum, swapBad, fell, lost, voidRisk, verdict };
    mkdirSync(join(root, 'perf'), { recursive: true });
    appendFileSync(join(root, 'perf', 'history.jsonl'), JSON.stringify({ date: result.at, commit: git(['rev-parse', '--short', 'HEAD']), profile, gpu, scenario: 'teleport-timing', metrics }) + '\n');
  } catch (e) {
    say(`result not written: ${e?.message ?? e}`);
  }
  await waitGame(page, 0.1);
}

// ─────────────────────────────── CLI ───────────────────────────────
const isMain = !!process.argv[1] && import.meta.url.toLowerCase() === pathToFileURL(resolve(process.argv[1])).href.toLowerCase();
if (isMain) {
  const args = process.argv.slice(2);
  const flag = (n) => args.includes('--' + n);
  const opt = (n, d) => {
    const i = args.indexOf('--' + n);
    return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : d;
  };
  const smokeArgs = [join(root, 'scripts', 'smoke.mjs'), '--tag', opt('tag', 'perf-teleport'), '--script', fileURLToPath(import.meta.url), '--quality', opt('quality', flag('mobile') ? 'medium' : 'high')];
  if (flag('mobile')) smokeArgs.push('--mobile-only');
  if (!flag('swiftshader')) smokeArgs.push('--gpu');
  if (flag('no-build')) smokeArgs.push('--no-build');
  rmSync(OUT, { force: true });
  console.log(`[tt] teleport timing${flag('swiftshader') ? ' (SwiftShader)' : ' on the GPU'}: build + one headless Chromium (waits for the smoke slot)…`);
  const code = await new Promise((done) => {
    const child = spawn(process.execPath, smokeArgs, { cwd: root, stdio: ['ignore', 'pipe', 'inherit'] });
    let buf = '';
    child.stdout.on('data', (d) => {
      buf += d.toString();
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (line.startsWith('[tt]') || line.startsWith('[smoke] SKIPPED')) console.log(line);
      }
    });
    child.on('close', (c) => done(c));
  });
  if (!existsSync(OUT)) {
    console.log(`[tt] no result (smoke exit ${code}); see .smoke/${opt('tag', 'perf-teleport')}/summary.json`);
    process.exit(1);
  }
  const res = JSON.parse(readFileSync(OUT, 'utf8'));
  process.exit(res.verdict === 'FAIL' ? 1 : 0);
}
