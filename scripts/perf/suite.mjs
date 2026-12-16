/**
 * Z01 · Perf suite: a smoke `--script` (node scripts/smoke.mjs --tag perf --script scripts/perf/suite.mjs), normally
 * started by scripts/perf/run.mjs. ONE page runs every chosen scenario (scripts/perf/scenarios.mjs) in turn:
 *   calm prefix + setup (gca commands through ctx.commands; "wait N" = N s of game time) → warm-up (5 s real) →
 *   gc → ctx.perf.reset() → measure `seconds` → ctx.perf.summary() + ctx.perf.drawOwners() → gc → heap → screenshot
 *   (.smoke/perf/<run>-<scenario>.png).
 * Env (set by run.mjs): GCA_PERF_ONLY=a,b · GCA_PERF_QUICK=1 · GCA_PERF_OUT=<json path> · GCA_PERF_SECONDS=<override>
 * · GCA_PERF_WARMUP=<s>. Output: GCA_PERF_OUT (default .smoke/perf/suite.json) = { profiles: { desktop | phone: {…} } }.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CALM, QUICK, SCENARIOS } from './scenarios.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const env = process.env;
const OUT = env.GCA_PERF_OUT || resolve(root, '.smoke', 'perf', 'suite.json');
const WARMUP = Number(env.GCA_PERF_WARMUP || 4);
const say = (s) => console.log(`[perf] ${s}`);

function chosen() {
  const only = (env.GCA_PERF_ONLY || '').split(',').map((s) => s.trim()).filter(Boolean);
  const names = only.length ? only : env.GCA_PERF_QUICK ? QUICK : SCENARIOS.map((s) => s.name);
  return names.map((n) => SCENARIOS.find((s) => s.name === n) ?? { name: n, unknown: true });
}

/** "a; ?b c; wait 2" → steps. (Z02: shared with hitch-tour.mjs / profile.mjs) */
export function parse(script) {
  return script
    .split(/[;\n]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((raw) => {
      const w = /^(?:wait|sleep)\s+([\d.]+)\s*s?$/i.exec(raw);
      if (w) return { wait: Number(w[1]) };
      const optional = raw.startsWith('?');
      const cmd = optional ? raw.slice(1).trim() : raw;
      return { cmd, optional, word: cmd.split(/\s+/)[0].toLowerCase() };
    });
}

export const gameTime = (page) => page.evaluate(() => window.__game.ctx.engine.time);

/** Wait `secs` of GAME time (SwiftShader runs slower than real time), capped in real time. */
export async function waitGame(page, secs) {
  const t0 = await gameTime(page);
  const deadline = Date.now() + 4000 + secs * 5000;
  while (Date.now() < deadline) {
    await page.waitForTimeout(150);
    if ((await gameTime(page)) - t0 >= secs) return;
  }
}

export async function runSteps(page, steps) {
  const log = [];
  let errors = 0;
  for (const s of steps) {
    if (s.wait !== undefined) {
      await waitGame(page, s.wait);
      continue;
    }
    const r = await page.evaluate(
      ([cmd, word, optional]) => {
        const cm = window.__game.ctx.commands;
        if (!cm.has(word)) return optional ? null : `error: "${word}" is not registered`;
        try {
          return String(cm.exec(cmd));
        } catch (e) {
          return `error: ${e?.message ?? e}`;
        }
      },
      [s.cmd, s.word, s.optional],
    );
    if (r === null) continue;
    const line = r.split('\n')[0].slice(0, 180);
    if (line.startsWith('error')) errors++;
    log.push(`${s.cmd} → ${line}`);
  }
  return { log, errors };
}

const heapNow = (page) =>
  page.evaluate(() => {
    try {
      window.gc?.();
    } catch {
      /* no --expose-gc */
    }
    return performance.memory ? performance.memory.usedJSHeapSize : null;
  });

const r1 = (v) => Math.round(v * 10) / 10;

/** The flat numbers compare.mjs judges (see BUDGETS in scenarios.mjs). */
function metricsOf(s, heap0, heap1) {
  const sys = s.systems.filter((x) => x.name !== 'physics'); // the physics step has its own number
  return {
    calls: Math.round(s.calls.p95),
    callsMax: Math.round(s.calls.max),
    tris: Math.round(s.tris.p95),
    trisMax: Math.round(s.tris.max),
    awakeMax: s.counters.awakeMax,
    bodiesMax: s.counters.bodiesMax,
    colliders: s.counters.colliders,
    programs: s.counters.programsMax,
    geometries: s.counters.geometries,
    textures: s.counters.textures,
    frameP50: s.frameMs.p50,
    frameP95: s.frameMs.p95,
    jsP95: s.jsMs.p95,
    fixedP95: s.fixedMs.p95,
    physicsP95: s.physicsMs.p95,
    updateP95: s.updateMs.p95,
    renderP95: s.renderMs.p95,
    sysMaxP95: sys[0]?.p95 ?? 0,
    sysMax: sys[0]?.name ?? '',
    over33Per60s: s.over33Per60s,
    over33: s.over33,
    fps: s.fps,
    frames: s.frames,
    seconds: s.seconds,
    heapGrowthMB: heap0 != null && heap1 != null ? r1((heap1 - heap0) / 1048576) : s.counters.heapGrowthMB,
    heapMB: heap1 != null ? Math.round(heap1 / 1048576) : s.counters.heapMB,
  };
}

export default async function (page, h) {
  const t0 = Date.now();
  const info = await page.evaluate(() => {
    const c = window.__game.ctx;
    return { mobile: c.quality.isMobile, quality: c.quality.level, gpu: c.quality.gpuName };
  });
  const profile = info.mobile ? 'phone' : 'desktop';
  const gpu = !/swiftshader|llvmpipe|software/i.test(info.gpu);
  say(`${profile} · quality ${info.quality} · ${gpu ? 'GPU' : 'SwiftShader (timings informative only)'} · ${info.gpu}`);
  // the game boots with ?autostart: give it a moment, then make sure the recorder is on
  await page.waitForTimeout(1500);
  await page.evaluate(() => window.__game.ctx.perf.start());
  // SwiftShader renders on the CPU of a shared laptop (the first baseline got 3 frames in 10 s at full res): counters
  // (calls, triangles, bodies, programs) do not depend on the resolution, so draw at the minimum render scale there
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
  const res = { profile, quality: info.quality, gpu, gpuName: info.gpu, startedAt: new Date().toISOString(), scenarios: {} };
  for (const sc of chosen()) {
    if (sc.unknown) {
      say(`${sc.name}: unknown scenario (scripts/perf/scenarios.mjs)`);
      res.scenarios[sc.name] = { status: 'unknown' };
      continue;
    }
    if (sc.profiles && !sc.profiles.includes(profile)) continue;
    const steps = parse(`${CALM}; ${sc.setup}`);
    const words = [...new Set(steps.filter((s) => s.cmd && !s.optional).map((s) => s.word))];
    const missing = await page.evaluate((ws) => ws.filter((w) => !window.__game.ctx.commands.has(w)), words);
    if (missing.length) {
      say(`${sc.name}: n/a (not registered yet: ${missing.join(', ')})`);
      res.scenarios[sc.name] = { status: 'n/a', missing };
      continue;
    }
    const ts = Date.now();
    try {
      const setup = await runSteps(page, steps);
      await page.waitForTimeout((sc.warmup ?? WARMUP) * 1000);
      const heap0 = await heapNow(page);
      await page.waitForTimeout(400); // the gc pause lands before the window
      await page.evaluate(() => {
        const p = window.__game.ctx.perf;
        p.reset();
        p.start();
      });
      const secs = Number(env.GCA_PERF_SECONDS || sc.seconds || 8);
      await page.waitForTimeout(secs * 1000);
      const got = await page.evaluate(() => {
        const c = window.__game.ctx;
        const s = c.perf.summary();
        let owners = [];
        try {
          owners = c.perf.drawOwners().slice(0, 30);
        } catch (e) {
          owners = [{ owner: `error: ${e?.message ?? e}`, draws: 0, tris: 0, shadow: 0 }];
        }
        return { s, owners, state: c.game.state, mode: c.game.mode, playable: c.control?.active?.id ?? null, renderScale: c.engine.stats.renderScale };
      });
      const heap1 = await heapNow(page);
      const m = metricsOf(got.s, heap0, heap1);
      let shot = null;
      try {
        await h.shot(sc.name);
        shot = `.smoke/perf/${profile === 'phone' ? 'mobile' : 'desktop'}-${sc.name}.png`;
      } catch (e) {
        setup.log.push(`screenshot failed: ${String(e?.message ?? e).split('\n')[0]}`);
      }
      res.scenarios[sc.name] = {
        status: setup.errors ? 'warn' : 'ok',
        wallS: Math.round((Date.now() - ts) / 1000),
        state: `${got.state}/${got.mode}${got.playable ? `/${got.playable}` : ''}`,
        renderScale: got.renderScale,
        metrics: m,
        systems: got.s.systems.slice(0, 15).map((x) => [x.name, x.p95, x.avg]),
        owners: got.owners.map((o) => [o.owner, o.draws, o.tris, o.shadow]),
        setup: setup.log,
        shot,
      };
      say(`${sc.name}: ${m.frames} frames · calls p95 ${m.calls} · tris ${Math.round(m.tris / 1000)}k · awake ${m.awakeMax} · programs ${m.programs} · js p95 ${m.jsP95} ms · top ${m.sysMax} ${m.sysMaxP95} ms${setup.errors ? ` · ${setup.errors} setup error(s)` : ''} (${Math.round((Date.now() - ts) / 1000)} s)`);
    } catch (e) {
      say(`${sc.name}: FAILED ${String(e?.message ?? e).split('\n')[0]}`);
      res.scenarios[sc.name] = { status: 'error', error: String(e?.stack ?? e).slice(0, 800) };
    }
  }
  res.wallS = Math.round((Date.now() - t0) / 1000);
  // merge with the other profile of the same run (smoke --mobile runs desktop then phone)
  let all = { profiles: {} };
  try {
    if (existsSync(OUT)) all = JSON.parse(readFileSync(OUT, 'utf8'));
  } catch {
    all = { profiles: {} };
  }
  if (!all.profiles) all.profiles = {};
  all.profiles[profile] = res;
  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT, JSON.stringify(all, null, 1));
  say(`${profile} done in ${res.wallS} s → ${OUT}`);
}
