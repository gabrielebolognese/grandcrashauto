#!/usr/bin/env node
/**
 * Headless smoke test + screenshots. Safe to run concurrently (unique build dir + random port per run).
 *
 *   node scripts/smoke.mjs [--tag name] [--no-build] [--params "a=1&b=2"] [--mobile] [--desktop-only]
 *                          [--scenario default|idle|garage|menu|none] [--script path/to/scenario.mjs] [--seconds 4]
 *                          [--quality low|medium|high] [--gpu]
 *
 * Output: screenshots + summary.json in .smoke/<tag>/ ; prints a JSON summary; exit code 1 on page errors.
 * Custom scenario: --script file exporting `default async function (page, h)` where h = { shot(name), wait(ms),
 * hold(key, ms), state(), game(js) } — game(js) evaluates `js` with `g` = window.__game ({game, ctx, CONFIG}).
 */
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { readFile, mkdir, writeFile, rm, stat } from 'node:fs/promises';
import { existsSync, openSync, writeSync, closeSync, unlinkSync, readFileSync, writeFileSync, statSync, utimesSync } from 'node:fs';
import { tmpdir, cpus, freemem, totalmem } from 'node:os';
import { join, extname, resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { headlessStabilityArgs } from './chromeArgs.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const flag = (n) => args.includes('--' + n);
const opt = (n, d) => {
  const i = args.indexOf('--' + n);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : d;
};

const tag = opt('tag', 'default');
const outDir = join(root, '.smoke', tag);
// Z11: a health run builds once and every browser step (own --tag, own screenshots) reuses that build
const buildDir = join(tmpdir(), `crashgame-smoke-${process.env.GCA_SMOKE_BUILD_TAG || tag}`);
const scenario = opt('scenario', 'default');
const seconds = Number(opt('seconds', '3'));
const quality = opt('quality', 'medium');
const extraParams = opt('params', '');

await mkdir(outDir, { recursive: true });

// 0) Machine-wide concurrency limit: many agents share one laptop. At most SMOKE_SLOTS (default 2) build+browser
//    runs at once; others wait. Lock files carry the owner PID so locks of killed processes are reclaimed.
const SLOTS = Number(process.env.SMOKE_SLOTS || 1); // user: keep headless Chrome to ONE instance machine-wide
let lockPath = null;
// Z11: a run that waits for the slot says so (mtime = since when): a long health run lets it go first (healthRun.mjs)
const waitPath = join(tmpdir(), `crashgame-smoke-wait-${process.pid}.txt`);
const stopWaiting = () => {
  try {
    unlinkSync(waitPath);
  } catch {
    /* was not waiting */
  }
};
function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}
async function acquireSlot() {
  const t0 = Date.now();
  let warned = false;
  for (;;) {
    for (let i = 0; i < SLOTS; i++) {
      const p = join(tmpdir(), `crashgame-smoke-slot-${i}.lock`);
      try {
        const fd = openSync(p, 'wx');
        writeSync(fd, `${process.pid} ${tag}`);
        closeSync(fd);
        lockPath = p;
        stopWaiting();
        return;
      } catch {
        try {
          const [pid] = readFileSync(p, 'utf8').split(' ');
          const old = Date.now() - statSync(p).mtimeMs > 20 * 60 * 1000;
          if (!pidAlive(Number(pid)) || old) unlinkSync(p);
        } catch {
          /* raced with another process */
        }
      }
    }
    if (!warned) {
      console.error(`[smoke] waiting for a free smoke slot (max ${SLOTS} concurrent runs on this machine)…`);
      warned = true;
      try {
        writeFileSync(waitPath, `${process.pid} ${tag}`);
      } catch {
        /* only a courtesy marker */
      }
    }
    if (Date.now() - t0 > 40 * 60 * 1000) throw new Error('timed out waiting for a smoke slot');
    await new Promise((r) => setTimeout(r, 1500 + Math.random() * 2000));
  }
}
function releaseSlot() {
  if (!lockPath) return;
  try {
    unlinkSync(lockPath);
  } catch {
    /* already gone */
  }
  lockPath = null;
}
process.on('exit', releaseSlot);
process.on('exit', stopWaiting);
for (const sig of ['SIGINT', 'SIGTERM', 'SIGBREAK']) process.on(sig, () => process.exit(130));
// Part-4 rule (user): BUILD, don't test. A lane session gets at most control/config.json smokePerTask (default 1)
// smoke runs per task; more are skipped (exit 0) so nobody loops on screenshots.
let budgetCount = () => {};
if (process.env.GCA_LANE && process.env.GCA_TASK) {
  const fs = await import('node:fs');
  const ctrl = 'C:/gca/control';
  let max = 1;
  try {
    max = JSON.parse(fs.readFileSync(ctrl + '/config.json', 'utf8').replace(/^\uFEFF/, '')).smokePerTask ?? 1;
  } catch {}
  const f = ctrl + '/state/smokes-' + process.env.GCA_LANE + '.json';
  let s = { task: '', n: 0 };
  try {
    s = JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch {}
  if (s.task !== process.env.GCA_TASK) s = { task: process.env.GCA_TASK, n: 0 };
  if (s.n >= max) {
    console.log('[smoke] SKIPPED, not a failure: the smoke budget of task ' + s.task + ' (' + max + ' run) is used up. '
      + 'Part-4 rule: the check is npm run typecheck. Do not retry; keep building.');
    console.log(JSON.stringify({ ok: true, skipped: true, reason: 'smoke budget used' }));
    process.exit(0);
  }
  // Z08-c: counted once the slot is ACQUIRED (below): a run stopped while it still waits for the slot ran nothing
  budgetCount = () => {
    s.n++;
    try {
      fs.writeFileSync(f, JSON.stringify(s));
    } catch {}
  };
}
await acquireSlot();
budgetCount();
console.error(`[smoke] slot acquired (${tag})`);
// Z08: long runs (the 30-min leak flight) keep their lock fresh: others reclaim a lock untouched for 20 min
const lockBeat = setInterval(() => {
  try {
    if (lockPath) utimesSync(lockPath, new Date(), new Date());
  } catch {
    /* lock gone */
  }
}, 60000);
lockBeat.unref();

// 1) Build into a private temp dir (does not touch dist/, safe in parallel).
if (!flag('no-build') || !existsSync(join(buildDir, 'index.html'))) {
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [join(root, 'node_modules', 'vite', 'bin', 'vite.js'), 'build', '--logLevel', 'error'], {
    cwd: root,
    env: { ...process.env, OUT_DIR: buildDir },
    encoding: 'utf8',
  });
  if (r.status !== 0) {
    console.log(JSON.stringify({ ok: false, stage: 'build', output: (r.stdout + r.stderr).slice(-4000) }, null, 2));
    process.exit(1);
  }
  console.error(`[smoke] build ok in ${((Date.now() - t0) / 1000).toFixed(1)}s → ${buildDir}`);
}

// 2) Static server on a random port.
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm', '.png': 'image/png', '.svg': 'image/svg+xml', '.json': 'application/json', '.webp': 'image/webp', '.jpg': 'image/jpeg', '.ktx2': 'application/octet-stream', '.glb': 'model/gltf-binary' };
const server = createServer(async (req, res) => {
  try {
    let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (p.endsWith('/')) p += 'index.html';
    const file = join(buildDir, p);
    if (!file.startsWith(buildDir)) throw new Error('bad path');
    const s = await stat(file);
    if (!s.isFile()) throw new Error('not file');
    res.writeHead(200, { 'content-type': MIME[extname(file)] || 'application/octet-stream' });
    res.end(await readFile(file));
  } catch {
    res.writeHead(404);
    res.end('not found');
  }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;

// 3) Browser.
const { chromium } = await import('playwright');
const launchArgs = flag('gpu')
  ? ['--enable-gpu', '--ignore-gpu-blocklist', '--use-angle=d3d11', '--enable-unsafe-swiftshader'] // Z02: SwiftShader stays the fallback if the GPU process fails (the run still reports, gpuName says which)
  : ['--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--ignore-gpu-blocklist'];
// Fewer Chrome processes per browser (lighter on the shared PC). headlessStabilityArgs: ONE --disable-features switch
// (Playwright's defaults + ours: Chrome keeps only the last one) and the flags that keep the page rendering when an
// idle/locked Windows session would mark it occluded/hidden (scripts/chromeArgs.mjs).
launchArgs.push('--renderer-process-limit=1', ...headlessStabilityArgs('site-per-process', 'IsolateOrigins', 'Translate'), '--disable-extensions', '--disable-background-networking', '--disable-component-update', '--no-first-run', '--disable-sync');
// Z01 / Z08: window.gc() and exact performance.memory numbers (heap growth per scenario, leak checks)
launchArgs.push('--js-flags=--expose-gc', '--enable-precise-memory-info');
const browser = await chromium.launch({ headless: true, args: launchArgs });

const summary = { ok: true, tag, url: '', runs: [] };

/** `p`'s value, or null after `ms` (or when `p` rejects): never hangs on a stuck renderer. */
function within(p, ms) {
  let t;
  return Promise.race([Promise.resolve(p).catch(() => null), new Promise((r) => (t = setTimeout(r, ms, null)))]).finally(() => clearTimeout(t));
}

/** Summed CPU times of every logical core (machine-wide: all processes, this browser included). */
function cpuTimes() {
  let idle = 0;
  let total = 0;
  for (const c of cpus()) {
    const t = c.times;
    idle += t.idle;
    total += t.user + t.nice + t.sys + t.idle + t.irq;
  }
  return { idle, total };
}
/** Machine load since `from` (a cpuTimes()): busy % of all cores + free RAM. HEALTH-277: other jobs on the shared
 * laptop (not lanes) held the CPU at 100 %; SwiftShader renders on the CPU, so screenshots starved while the game ran. */
function machineSince(from) {
  const to = cpuTimes();
  const dt = to.total - from.total;
  return { cpuPct: dt > 0 ? Math.round(100 * (1 - (to.idle - from.idle) / dt)) : null, freeGB: +(freemem() / 1073741824).toFixed(1), totalGB: +(totalmem() / 1073741824).toFixed(1) };
}

/** Why page.screenshot() timed out: the two known causes, so the summary says it instead of a bare timeout. */
async function stallReason(page) {
  const r = await within(
    page.evaluate(() => {
      const blur = [];
      for (const el of document.querySelectorAll('body *')) {
        const s = getComputedStyle(el);
        if (!s.backdropFilter || s.backdropFilter === 'none' || s.visibility === 'hidden' || !el.getClientRects().length) continue;
        const cls = (el.getAttribute('class') || '').trim().split(/\s+/)[0];
        blur.push(el.id ? `#${el.id}` : `${el.tagName.toLowerCase()}${cls ? '.' + cls : ''}`);
      }
      return { visibility: document.visibilityState, blur };
    }),
    5000,
  );
  if (!r) return { hidden: false, text: 'page not responding (main thread busy or renderer hung)' };
  if (r.visibility !== 'visible') return { hidden: true, text: `page ${r.visibility}: no frames (Windows occlusion on an idle/locked session?)` };
  if (r.blur.length) return { hidden: false, text: `backdrop-filter over the WebGL canvas forces a read-back every frame, drop it: ${r.blur.slice(0, 6).join(' ')}` };
  const c0 = cpuTimes();
  await new Promise((res) => setTimeout(res, 1000));
  const m = machineSince(c0);
  const load = `machine CPU ${m.cpuPct} % busy (all processes), free RAM ${m.freeGB} of ${m.totalGB} GB`;
  if ((m.cpuPct ?? 0) >= 90 || m.freeGB < 1)
    return { hidden: false, text: `page visible, no backdrop-filter, ${load}: the machine is saturated and SwiftShader renders on the CPU, so the screenshot starved. Not proof of a game bug: read pageErrors (others), errorOverlay and info.state first; a smoke from a quieter moment decides` };
  return { hidden: false, text: `page visible, no backdrop-filter, ${load}: the renderer is too slow or stuck` };
}

async function run(name, contextOpts) {
  const context = await browser.newContext(contextOpts);
  const page = await context.newPage();
  const logs = [];
  const errors = [];
  page.on('console', (m) => {
    const t = m.type();
    if (t === 'error' || t === 'warning') logs.push(`[${t}] ${m.text()}`.slice(0, 600));
  });
  page.on('pageerror', (e) => errors.push(String(e.stack || e).slice(0, 1200)));
  const shots = [];
  const notes = [];
  const h = {
    async shot(n) {
      const f = join(outDir, `${name}-${n}.png`);
      try {
        await page.screenshot({ path: f });
      } catch (err) {
        const why = await stallReason(page);
        if (!why.hidden) throw new Error(`screenshot ${n}: ${why.text}\n${err?.message ?? err}`);
        // The page went hidden: bring it to the front and try once more (shorter timeout).
        notes.push(`screenshot ${n}: ${why.text}; retried after bringToFront`);
        await within(page.bringToFront(), 5000);
        await page.screenshot({ path: f, timeout: 15000 }).catch((e) => {
          throw new Error(`screenshot ${n} (retry): ${why.text}\n${e?.message ?? e}`);
        });
      }
      shots.push(f);
    },
    wait: (ms) => page.waitForTimeout(ms),
    async hold(key, ms) {
      await page.keyboard.down(key);
      await page.waitForTimeout(ms);
      await page.keyboard.up(key);
    },
    state: () => page.evaluate(() => window.__game?.game?.state ?? null),
    game: (js) => page.evaluate((code) => new Function('g', code)(window.__game), js),
  };
  const params = new URLSearchParams(extraParams);
  params.set('debug', '');
  if (!params.has('quality')) params.set('quality', quality);
  if (scenario !== 'menu' && scenario !== 'none' && !params.has('noautostart')) params.set('autostart', '');
  const url = `http://127.0.0.1:${port}/?${params.toString().replace(/=(&|$)/g, '$1')}`;
  summary.url = url;
  const t0 = Date.now();
  const cpu0 = cpuTimes();
  await page.goto(url, { timeout: 300000 }); // TODO-Z04-b: the 30 s default killed whole runs on a loaded PC
  let loaded = true;
  try {
    await page.waitForFunction(() => {
      const s = window.__game?.game?.state;
      return s && s !== 'boot' && window.__game.game.settling !== true; // HEALTH-909-b: first frames settle behind the loading screen
    }, null, { timeout: 420000 }); // (boot took 210 s at 100 % CPU, HEALTH-1207)
  } catch {
    loaded = false;
    errors.push('timeout: game never left boot state');
  }
  const loadMs = Date.now() - t0;
  // machine load DURING the boot (all processes, this browser included): a slow load + ~100 % = contention, not the game
  const machine = machineSince(cpu0);
  try {
    if (loaded) {
      if (opt('script')) {
        const mod = await import(pathToFileURL(resolve(opt('script'))).href);
        await mod.default(page, h);
      } else if (scenario === 'default') {
        await h.wait(800);
        await h.shot('01-start');
        await page.keyboard.down('KeyW');
        await h.wait(seconds * 1000);
        await h.shot('02-driving');
        await page.keyboard.down('KeyD');
        await h.wait(900);
        await page.keyboard.down('Space');
        await h.wait(500);
        await page.keyboard.up('Space');
        await page.keyboard.up('KeyD');
        await page.keyboard.up('KeyW');
        await h.shot('03-turn');
        await page.keyboard.press('KeyX');
        await h.wait(400);
        await h.shot('04-explode');
        await h.wait(1500);
        await h.shot('05-wreck');
        await page.keyboard.press('KeyR');
        await h.wait(1200);
        await h.shot('06-reset');
      } else if (scenario === 'idle') {
        await h.wait(seconds * 1000);
        await h.shot('idle');
      } else if (scenario === 'menu') {
        await h.wait(1500);
        await h.shot('title');
        await page.mouse.click(contextOpts.viewport.width / 2, contextOpts.viewport.height / 2);
        await h.wait(1500);
        await h.shot('menu');
      } else if (scenario === 'garage') {
        await h.game('g.game.openGarage()');
        await h.wait(2500);
        await h.shot('garage');
      }
    }
  } catch (err) {
    errors.push('scenario failed: ' + String(err?.stack || err).slice(0, 800));
  }
  const info = await page
    .evaluate(() => {
      const g = window.__game;
      if (!g) return null;
      const c = g.ctx;
      const st = c.engine.stats;
      const v = c.vehicle.state;
      const mem = performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1e6) : null;
      return {
        state: g.game.state,
        fps: +st.fps.toFixed(1),
        calls: st.calls,
        triangles: st.triangles,
        renderScale: st.renderScale,
        geometries: c.engine.renderer.info.memory.geometries,
        textures: c.engine.renderer.info.memory.textures,
        programs: c.engine.renderer.info.programs?.length ?? null,
        bodies: c.physics.world?.bodies.len?.() ?? null,
        colliders: c.physics.world?.colliders.len?.() ?? null,
        npcs: c.npcs.activeCount,
        car: { pos: [v.position.x, v.position.y, v.position.z].map((n) => +n.toFixed(1)), kmh: Math.round(v.speedKmh), gear: v.gear, exploded: v.exploded },
        heapMB: mem,
        gpu: c.quality.gpuName,
        quality: c.quality.level,
        visibility: document.visibilityState,
      };
    })
    .catch(() => null);
  const errorOverlay = await page.evaluate(() => document.getElementById('debug-errors')?.innerText ?? null).catch(() => null);
  summary.runs.push({ name, loadMs, machine, info, pageErrors: errors, consoleErrors: logs.slice(0, 30), errorOverlay, shots, ...(notes.length ? { notes } : {}) });
  if (errors.length) summary.ok = false;
  await context.close();
}

try {
  if (!flag('mobile-only')) await run('desktop', { viewport: { width: 1280, height: 720 } });
  if (flag('mobile') || flag('mobile-only'))
    await run('mobile', { viewport: { width: 844, height: 390 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 6) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Mobile Safari/537.36' });
} finally {
  await browser.close();
  server.close();
}
await writeFile(join(outDir, 'summary.json'), JSON.stringify(summary, null, 2));
console.log(JSON.stringify(summary, null, 2));
process.exit(summary.ok ? 0 : 1);
