#!/usr/bin/env node
/**
 * Z12 · load time on a throttled phone (one build + one headless Chromium through the smoke slot = a smoke run).
 *
 *   node scripts/perf/load.mjs [--no-build] [--fast] [--tag load]
 *
 * Profile: 4 Mbps down / 1.5 Mbps up / 150 ms RTT (CDP Network.emulateNetworkConditions), CPU throttled ×4, a 390×844
 * touch viewport, cold cache; the local server gzips text assets like Netlify does. `--fast` = no throttling (desktop
 * Wi-Fi baseline). Records: first paint (the boot screen), title (state leaves 'boot' and the settle ends), first
 * drivable frame after a tap, bytes transferred + requests per type, which on-demand chunks were fetched before / after the
 * title, when the loading screen took the first tap (armMs), where the boot time went (`boot`: Game.bootStats, e.g.
 * compileWaitMs) and how long the first Become of an on-demand feature takes (firstUseMs, `hero`).
 * Targets (SPEC Z12): boot paint ≤ 1.5 s · title ≤ 8 s · drivable ≤ 1 s after the tap · initial transfer ≤ 8 MB.
 * Appends a "load" line to perf/history.jsonl and writes .smoke/<tag>/load.json.
 */
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { readFile, stat, mkdir, writeFile } from 'node:fs/promises';
import { existsSync, openSync, writeSync, closeSync, unlinkSync, readFileSync, appendFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import { join, extname, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { headlessStabilityArgs } from '../chromeArgs.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const args = process.argv.slice(2);
const flag = (n) => args.includes('--' + n);
const opt = (n, d) => (args.indexOf('--' + n) >= 0 ? args[args.indexOf('--' + n) + 1] : d);
const tag = opt('tag', 'load');
const fast = flag('fast');
const outDir = join(root, '.smoke', tag);
const buildDir = join(tmpdir(), `crashgame-smoke-${process.env.GCA_SMOKE_BUILD_TAG || tag}`); // Z11: one build per health run
await mkdir(outDir, { recursive: true });

// one headless browser machine-wide (the smoke slot lock, same files as smoke.mjs)
function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}
let lockPath = null;
for (let warned = false; !lockPath; ) {
  const p = join(tmpdir(), 'crashgame-smoke-slot-0.lock');
  try {
    const fd = openSync(p, 'wx');
    writeSync(fd, `${process.pid} ${tag}`);
    closeSync(fd);
    lockPath = p;
    break;
  } catch {
    try {
      const pid = Number(readFileSync(p, 'utf8').split(' ')[0]);
      if (pid && !pidAlive(pid)) {
        unlinkSync(p);
        continue;
      }
    } catch {}
  }
  if (!warned) console.error('[load] waiting for the smoke slot…');
  warned = true;
  await new Promise((r) => setTimeout(r, 3000));
}
const release = () => {
  try {
    if (lockPath) unlinkSync(lockPath);
  } catch {}
  lockPath = null;
};
process.on('exit', release);
process.on('SIGINT', () => process.exit(130));

if (!flag('no-build') || !existsSync(join(buildDir, 'index.html'))) {
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [join(root, 'node_modules', 'vite', 'bin', 'vite.js'), 'build', '--logLevel', 'error'], { cwd: root, env: { ...process.env, OUT_DIR: buildDir }, encoding: 'utf8' });
  if (r.status !== 0) {
    console.log(JSON.stringify({ ok: false, stage: 'build', output: (r.stdout + r.stderr).slice(-3000) }));
    process.exit(1);
  }
  console.error(`[load] build ok in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
}

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm', '.png': 'image/png', '.svg': 'image/svg+xml', '.json': 'application/json', '.md': 'text/markdown' };
const GZ = new Set(['.html', '.js', '.mjs', '.css', '.json', '.md', '.svg', '.wasm']);
const gzCache = new Map();
const server = createServer(async (req, res) => {
  try {
    let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (p.endsWith('/')) p += 'index.html';
    const file = join(buildDir, p);
    if (!file.startsWith(buildDir) || !(await stat(file)).isFile()) throw new Error('404');
    const ext = extname(file);
    const head = { 'content-type': MIME[ext] || 'application/octet-stream', 'cache-control': 'no-store' };
    if (GZ.has(ext) && /gzip/.test(req.headers['accept-encoding'] || '')) {
      let body = gzCache.get(file);
      if (!body) gzCache.set(file, (body = gzipSync(await readFile(file), { level: 6 })));
      res.writeHead(200, { ...head, 'content-encoding': 'gzip' });
      res.end(body);
      return;
    }
    res.writeHead(200, head);
    res.end(await readFile(file));
  } catch {
    res.writeHead(404);
    res.end('not found');
  }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;

const { chromium } = await import('playwright');
const browser = await chromium.launch({
  headless: true,
  args: ['--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--ignore-gpu-blocklist', '--renderer-process-limit=1', ...headlessStabilityArgs('site-per-process', 'IsolateOrigins', 'Translate'), '--disable-extensions', '--no-first-run'],
});
const result = { ok: true, fast, profile: fast ? 'unthrottled' : '4G 4 Mbps / 150 ms RTT, CPU ×4, 390×844 touch' };
try {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, userAgent: 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Mobile Safari/537.36' });
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send('Network.enable');
  await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
  if (!fast) {
    await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 150, downloadThroughput: (4e6 / 8) | 0, uploadThroughput: (1.5e6 / 8) | 0 });
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
  }
  const reqs = new Map();
  const byType = {};
  let bytes = 0;
  cdp.on('Network.responseReceived', (e) => reqs.set(e.requestId, { url: e.response.url, type: e.type }));
  cdp.on('Network.loadingFinished', (e) => {
    const r = reqs.get(e.requestId);
    if (!r) return;
    r.bytes = e.encodedDataLength;
    bytes += e.encodedDataLength;
    const t = (byType[r.type] ??= { requests: 0, bytes: 0 });
    t.requests++;
    t.bytes += e.encodedDataLength;
  });
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e).slice(0, 400)));
  const t0 = Date.now();
  await page.goto(`http://127.0.0.1:${port}/?quality=medium&debug&lazy`, { waitUntil: 'commit', timeout: 300000 });
  await page.waitForFunction(() => performance.getEntriesByType('paint').length > 0, null, { timeout: 120000 }).catch(() => null);
  const paint = await page.evaluate(() => {
    const p = performance.getEntriesByType('paint');
    return Math.round((p.find((x) => x.name === 'first-contentful-paint') ?? p[0])?.startTime ?? -1);
  });
  let titleMs = -1;
  try {
    await page.waitForFunction(() => document.documentElement.dataset.gcaReady === '1', null, { timeout: 240000, polling: 250 });
    titleMs = Date.now() - t0;
  } catch {
    errors.push('title not detected within 240 s');
  }
  const atTitle = { bytes, requests: reqs.size };
  const js = () => [...reqs.values()].filter((r) => /assets\/.*\.js/.test(r.url)).map((r) => r.url.split('/').pop());
  const jsAtTitle = js();
  const boot = await page.evaluate(() => JSON.parse(document.documentElement.dataset.gcaBoot || '{}')).catch(() => ({}));
  // first drivable frame after the tap: tap → state 'driving' (play) → two rAFs
  let driveMs = -1;
  if (titleMs > 0) {
    const t1 = Date.now();
    await page.mouse.click(195, 600);
    await page.waitForTimeout(300);
    await page.evaluate(() => window.__game?.game?.play?.()).catch(() => null);
    await page.waitForFunction(() => window.__game?.game?.state === 'driving', null, { timeout: 60000 }).catch(() => null);
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    driveMs = Date.now() - t1;
  }
  // first use of an on-demand feature (?lazy keeps it out of the boot; the idle prefetch starts 3 s after the title)
  let firstUse = null;
  if (driveMs > 0) {
    firstUse = await page
      .evaluate(async () => {
        const { ctx } = window.__game;
        const before = ctx.lazy.json().hero;
        const t = performance.now();
        const reply = await ctx.control.become('hero');
        return { before, ms: Math.round(performance.now() - t), reply, mode: ctx.game.mode };
      })
      .catch((e) => ({ error: String(e).slice(0, 200) }));
  }
  const lazy = [...reqs.values()].filter((r) => /assets\/.*\.js$/.test(r.url)).map((r) => ({ file: r.url.split('/').pop(), kB: Math.round((r.bytes ?? 0) / 1024) }));
  Object.assign(result, {
    paintMs: paint,
    titleMs,
    driveAfterTapMs: driveMs,
    armMs: boot.armMs ?? -1,
    boot,
    firstUse,
    chunksAfterTitle: js().filter((f) => !jsAtTitle.includes(f)),
    initialMB: +(atTitle.bytes / 1048576).toFixed(2),
    requestsAtTitle: atTitle.requests,
    totalMB: +(bytes / 1048576).toFixed(2),
    byType: Object.fromEntries(Object.entries(byType).map(([k, v]) => [k, { requests: v.requests, kB: Math.round(v.bytes / 1024) }])),
    scripts: lazy,
    errors,
    targets: { paint: paint >= 0 && paint <= 1500, title: titleMs > 0 && titleMs <= 8000, drive: driveMs >= 0 && driveMs <= 1000, transfer: atTitle.bytes <= 8 * 1048576, firstUse: fast ? (firstUse?.ms ?? 1e9) <= 500 : null },
  });
  result.ok = errors.length === 0;
} catch (err) {
  result.ok = false;
  result.error = String(err?.stack || err).slice(0, 1500);
} finally {
  await browser.close().catch(() => {});
  server.close();
  release();
}
let commit = '';
try {
  commit = spawnSync('git', ['rev-parse', '--short=8', 'HEAD'], { cwd: root, encoding: 'utf8' }).stdout.trim();
} catch {}
await writeFile(join(outDir, 'load.json'), JSON.stringify(result, null, 1));
appendFileSync(join(root, 'perf', 'history.jsonl'), JSON.stringify({ date: new Date().toISOString(), commit, profile: fast ? 'desktop' : 'phone-4g', scenario: 'load', metrics: { paintMs: result.paintMs, titleMs: result.titleMs, driveMs: result.driveAfterTapMs, armMs: result.armMs, compileWaitMs: result.boot?.compileWaitMs, firstUseMs: result.firstUse?.ms, initialMB: result.initialMB, totalMB: result.totalMB } }) + '\n');
console.log(JSON.stringify(result, null, 1));
process.exit(result.ok ? 0 : 1);
