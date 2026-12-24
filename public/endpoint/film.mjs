#!/usr/bin/env node
/**
 * GRAND CRASH AUTO — scene recorder. Read https://grandcrashauto.netlify.app/endpoint.md first.
 *
 * Plays an agent-mode scene in headless Chrome and renders it frame-exact to an MP4 (every frame = exactly 1/fps s
 * of game time, so the video is perfectly smooth however slow the machine is), then opens it.
 * Zero npm dependencies: Node 22+ (built-in WebSocket), Google Chrome or Microsoft Edge, ffmpeg on PATH.
 *
 *   node film.mjs --scene "night; fly jumbo agl 9 speed 140; wait 3.5; pitch up 1.6; wait 1.6; split" --seconds 15
 *
 *   --scene "<cmds>"      agent commands (gca.do syntax: ";" separates, "wait N" = N s of game time later)
 *   --scene-file <path>   the same, read from a text file (newlines also separate commands)
 *   --seconds 15          length of the shot              --fps 30         frames per second
 *   --size 1920x1080      landscape (default) · --vertical = 1080x1920 (Reels/TikTok/Shorts) · --square = 1080x1080
 *   --name low-split      file name → videos/low-split-<time>.mp4        --out <file.mp4>  exact output path
 *   --url <game url>      default https://grandcrashauto.netlify.app/ · --local = http://localhost:5999/ (dev server)
 *   --quality medium      low|medium|high (high's bloom can come out half-drawn in headless Chrome)
 *   --preroll 0.6         game seconds played before the first frame (spawn settles, world streams)
 *   --dry                 rehearsal: no video, small + fast; writes the state timeline + a contact sheet
 *                         (game time = film time at any --fps: a 10 fps rehearsal has the timing of the 30 fps take)
 *   --no-open             don't open the video          --no-sheet  no contact sheet        --keep-frames
 *   --log-every 1         game seconds between state snapshots in the .txt timeline
 *   --chrome <path>       browser executable (else CHROME_PATH, else Chrome / Edge in the usual places)
 *   --load-timeout 300    seconds to wait for the game to boot (exit 1 after that)
 *   --strict              a scene command that replies "error…" or a page error (after the scene started; the game's
 *                         "worker stopped answering" notice excepted) stops the take: only the .txt is written (with
 *                         the error) and the exit code is 2
 *   --seed N              seeded randomness in the page (debris, sparks, bomb spread…): a rehearsal and its take with
 *                         the same seed come out much closer (not identical: physics + streaming timing still vary)
 *   --no-audio            no sound render (.wav / .sfx.wav)       --music  include the game's music in the .wav
 *   --voices              include people's screams / shouts in the .wav (left out by default)
 *   --alarms              include car alarms in the .wav / .sfx.wav (left out by default: parked cars set off by
 *                         blasts, crashes, lightning, parking decks, quakes, pileups, the exodus wave)
 *   --sound-sync          no speed-of-sound delay: every sound starts on its event's frame (default: like the game,
 *                         a boom 340 m away is heard 1 s after its flash; events.json gives each event's boomT)
 *
 * Outputs (next to the video): <name>.mp4 · <name>.sheet.jpg (4×4 frames across the shot, left→right, top→bottom)
 * · <name>.txt (scene, command replies, the game's text view every --log-every s, page errors)
 * · <name>.events.json (every visible event on its exact 0-based MP4 frame, subjects, biggest, never-use flags)
 * · <name>.wav (48 kHz 16-bit stereo, exactly frames / fps long, sample-aligned: a sound triggered on frame N starts
 *   at N / fps s) · <name>.sfx.wav (the same without engine loops / ambience beds). --dry writes all but the MP4.
 * Last stdout line: one JSON object {"ok", "video", "events", "audio", "sfx", "sheet", "log", "missing", "error"}.
 * Exit codes: 0 = every requested file written · 1 = setup / browser / game failure · 2 = --strict stopped the take ·
 * 3 = the take ran but a requested output is missing (see "missing").
 * Docs: docs/FILMING.md in the game repo (https://grandcrashauto.netlify.app/endpoint.md § 10).
 * A take survives a new game version landing on the dev server: once the game is loaded, page reloads are held until the
 * film is done (it films the version it loaded). Should the page be lost anyway, the take starts over by itself (twice at most).
 * One headless Chrome at a time on this machine: runs queue on the same lock files as the game's own smoke tests.
 */
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

const RECORDER_VERSION = 4;
const args = process.argv.slice(2);
const opt = (n, d) => {
  const i = args.indexOf('--' + n);
  return i >= 0 && args[i + 1] !== undefined && !args[i + 1].startsWith('--') ? args[i + 1] : d;
};
const flag = (n) => args.includes('--' + n);
if (flag('help') || flag('h')) {
  console.log(readFileSync(new URL(import.meta.url), 'utf8').split('*/')[0]);
  process.exit(0);
}

const dry = flag('dry');
const strict = flag('strict');
const seedArg = opt('seed');
const seed = seedArg !== undefined && seedArg !== null && Number.isFinite(Number(seedArg)) ? Math.trunc(Number(seedArg)) : null;
const wantAudio = !flag('no-audio');
/** Seconds to wait for the game to boot (a machine shared with other GPU jobs can take minutes). */
const loadTimeout = Math.max(30, Number(opt('load-timeout', 300)) || 300);
let scene = opt('scene') ?? (opt('scene-file') ? readFileSync(resolve(opt('scene-file')), 'utf8') : null);
if (!scene) fail('missing --scene "<commands>" (or --scene-file). Example: --scene "night; fly jumbo agl 9; wait 3.5; pitch up 1.6; wait 1.6; split"');
scene = scene.trim();
const fps = Number(opt('fps', dry ? 15 : 30));
const seconds = Number(opt('seconds', 15));
const preroll = Number(opt('preroll', 0.6));
const logEvery = Number(opt('log-every', dry ? 0.5 : 1));
const quality = opt('quality', 'medium');
const sizeArg = flag('vertical') ? '1080x1920' : flag('square') ? '1080x1080' : opt('size', '1920x1080');
let [W, H] = sizeArg.split('x').map(Number);
if (dry) {
  const k = Math.min(1, 960 / Math.max(W, H)); // rehearsals render small: same framing, much faster
  W = Math.round((W * k) / 2) * 2;
  H = Math.round((H * k) / 2) * 2;
}
if (!(W > 0 && H > 0 && fps > 0 && seconds > 0)) fail('bad --size / --fps / --seconds');
W -= W % 2;
H -= H % 2;
const base = (() => {
  const u = opt('url') ?? (flag('local') ? 'http://localhost:5999/' : 'https://grandcrashauto.netlify.app/');
  return u.includes('://') ? u : 'https://' + u;
})();
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const name = (opt('name', dry ? 'rehearsal' : 'scene') || 'scene').replace(/[^\w.-]+/g, '-');
const out = resolve(opt('out') ?? join('videos', `${name}-${stamp}.mp4`));
const stem = out.replace(/\.mp4$/i, '');
const logFile = stem + '.txt';
const sheetFile = stem + '.sheet.jpg';
const eventsFile = stem + '.events.json';
const wavFile = stem + '.wav';
const sfxFile = stem + '.sfx.wav';
const log = [];
const note = (s) => {
  log.push(s);
  console.log(s);
};
/** The last stdout line: every output path (null = not written) for scripts. */
function result(o) {
  console.log(JSON.stringify(o));
}
function fail(msg, code = 1) {
  console.error('[film] ' + msg);
  result({ ok: false, error: String(msg), video: null, events: null, audio: null, sfx: null, sheet: null, log: existsSync(logFile) ? logFile : null });
  process.exit(code);
}
/** --strict: stop the take, keep only the .txt (with the error), exit 2. */
class StrictStop extends Error {}

// ── immune to landings: the dev server reloads its pages when a game version lands ──
/** On while the take runs: the page may not navigate. */
let hold = false;
/** The page was replaced although it was held: this take is lost (main() starts over, MAX_RETAKES times). */
let pageLost = false;
let heldNavigations = 0;
let retakes = 0;
const MAX_RETAKES = 2;
/** Runs before the page's own scripts: while window.__gcaHold is set, Vite's client hears neither "reload" nor "server gone". */
const HOLD_SCRIPT = `(() => {
  const add = WebSocket.prototype.addEventListener;
  WebSocket.prototype.addEventListener = function (type, fn, opts) {
    if ((type !== 'message' && type !== 'close') || typeof fn !== 'function') return add.call(this, type, fn, opts);
    return add.call(this, type, function (e) {
      if (window.__gcaHold && this.protocol === 'vite-hmr') {
        if (type === 'close' || String(e.data).includes('"full-reload"')) window.__gcaHeld = (window.__gcaHeld || 0) + 1;
        return;
      }
      return fn.call(this, e);
    }, opts);
  };
})()`;
/** The endpoint version a local dev server serves right now (gca.version is baked when that server starts). null = unknown. */
async function servedVersion() {
  if (!/^(localhost|127\.0\.0\.1|\[::1\])$/.test(new URL(base).hostname)) return null;
  try {
    const r = await fetch(new URL('endpoint.md', base), { cache: 'no-store', signal: AbortSignal.timeout(5000) });
    const m = r.ok ? /^Endpoint version:\s*(\d+)/m.exec(await r.text()) : null;
    return m ? Number(m[1]) : null;
  } catch {
    return null;
  }
}

// ── machine-wide lock: one headless Chrome at a time (same lock files as the game repo's smoke tests) ──
/** The first endpoint version with events.json / .wav / --seed (older builds film as before, those files are missing). */
const MIN_VERSION = 1213;
const missing = {};
let exitCode = 0;
let checkStrict = () => {};
let framesDir = null;
let sceneErrors0 = 0;
const round3 = (v) => Math.round(v * 1000) / 1000;
const SLOTS = Number(process.env.SMOKE_SLOTS || 1);
let lockPath = null;
const pidAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
};
async function acquireSlot() {
  const t0 = Date.now();
  let warned = false;
  for (;;) {
    for (let i = 0; i < SLOTS; i++) {
      const p = join(tmpdir(), `crashgame-smoke-slot-${i}.lock`);
      try {
        const fd = openSync(p, 'wx');
        writeSync(fd, `${process.pid} film`);
        closeSync(fd);
        lockPath = p;
        return;
      } catch {
        try {
          const [pid] = readFileSync(p, 'utf8').split(' ');
          const old = Date.now() - statSync(p).mtimeMs > 40 * 60 * 1000;
          if (!pidAlive(Number(pid)) || old) unlinkSync(p);
        } catch {
          /* raced */
        }
      }
    }
    if (!warned) console.error('[film] another headless browser run is going on this machine — waiting for it to finish…');
    warned = true;
    if (Date.now() - t0 > 60 * 60 * 1000) fail('waited an hour for the browser slot — giving up');
    await sleep(1500 + Math.random() * 2000);
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── browser ──
function findBrowser() {
  const c = opt('chrome') || process.env.CHROME_PATH;
  if (c) return c;
  const L = process.env.LOCALAPPDATA || '';
  const list =
    process.platform === 'win32'
      ? [
          'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
          'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
          join(L, 'Google\\Chrome\\Application\\chrome.exe'),
          'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
          'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
        ]
      : process.platform === 'darwin'
        ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', '/Applications/Chromium.app/Contents/MacOS/Chromium']
        : ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium'];
  return list.find((p) => existsSync(p));
}

class Cdp {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.id = 0;
    this.waiting = new Map();
    this.listeners = [];
  }
  open() {
    return new Promise((res, rej) => {
      this.ws.onopen = () => res();
      this.ws.onerror = () => rej(new Error('could not connect to the browser (DevTools websocket)'));
      this.ws.onclose = () => {
        for (const w of this.waiting.values()) w.rej(new Error('the browser closed the connection'));
        this.waiting.clear();
      };
      this.ws.onmessage = (m) => {
        const msg = JSON.parse(typeof m.data === 'string' ? m.data : Buffer.from(m.data).toString());
        if (msg.id) {
          const w = this.waiting.get(msg.id);
          if (!w) return;
          this.waiting.delete(msg.id);
          clearTimeout(w.timer);
          if (msg.error) w.rej(new Error(`${w.method}: ${msg.error.message}`));
          else w.res(msg.result);
        } else for (const l of this.listeners) l(msg);
      };
    });
  }
  send(method, params = {}, sessionId, timeout = 120000) {
    const id = ++this.id;
    return new Promise((res, rej) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        rej(new Error(`${method} timed out after ${timeout / 1000} s`));
      }, timeout);
      this.waiting.set(id, { res, rej, timer, method });
      this.ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
    });
  }
}

let chrome = null;
let profile = null;
let cdp = null;
function cleanup() {
  try {
    chrome?.kill();
  } catch {
    /* gone */
  }
  chrome = null;
  if (profile) {
    try {
      rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      /* Chrome may still hold a file for a moment: it is in the temp dir */
    }
    profile = null;
  }
  if (lockPath) {
    try {
      unlinkSync(lockPath);
    } catch {
      /* gone */
    }
    lockPath = null;
  }
}
process.on('exit', cleanup);
for (const sig of ['SIGINT', 'SIGTERM', 'SIGBREAK']) process.on(sig, () => process.exit(130));

async function main() {
  const exe = findBrowser();
  if (!exe) fail('no Chrome / Edge found — pass --chrome <path to chrome.exe> or set CHROME_PATH');
  const ff = spawnSync('ffmpeg', ['-version'], { encoding: 'utf8' });
  if (ff.status !== 0 && !dry) fail('ffmpeg not found on PATH (needed to assemble the MP4). Windows: winget install Gyan.FFmpeg');
  mkdirSync(dirname(out), { recursive: true });

  await acquireSlot();
  profile = mkdtempSync(join(tmpdir(), 'gca-film-profile-'));
  const gpu = ['--enable-gpu', '--ignore-gpu-blocklist'];
  if (process.platform === 'win32') gpu.push('--use-angle=d3d11');
  if (process.platform === 'darwin') gpu.push('--use-angle=metal');
  chrome = spawn(
    exe,
    [
      '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, `--window-size=${W},${H}`,
      '--hide-scrollbars', '--mute-audio', '--no-first-run', '--no-default-browser-check', '--disable-extensions',
      '--disable-background-networking', '--disable-component-update', '--disable-sync', '--disable-default-apps',
      '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
      // CalculateNativeWinOcclusion / ApplyNativeOcclusionToCompositor: a locked or sleeping Windows screen must not
      // mark the page occluded (no frames → the render stalls).
      '--renderer-process-limit=1', '--disable-features=Translate,MediaRouter,OptimizationHints,CalculateNativeWinOcclusion,ApplyNativeOcclusionToCompositor', ...gpu, 'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  );
  const wsUrl = await new Promise((res, rej) => {
    let buf = '';
    const timer = setTimeout(() => rej(new Error('the browser did not start within 30 s')), 30000);
    chrome.stderr.on('data', (d) => {
      if (buf === null) return; // keep draining stderr so the browser never blocks on a full pipe
      buf += d;
      const m = /DevTools listening on (ws:\/\/\S+)/.exec(buf);
      if (m) {
        clearTimeout(timer);
        buf = null;
        res(m[1]);
      }
    });
    chrome.on('exit', (code) => buf !== null && rej(new Error(`the browser exited (${code}): ${buf.slice(-1500)}`)));
  });
  cdp = new Cdp(wsUrl);
  await cdp.open();
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const S = (m, p, t) => cdp.send(m, p, sessionId, t);
  let mainFrame = null;
  const pageErrors = [];
  const sceneCommands = () => js(`gca.film && gca.film.log && gca.film.log.commands ? gca.film.log.commands() : []`).catch(() => []);
  checkStrict = (cmds, where) => {
    if (!strict) return;
    const bad = (cmds || []).find((c) => !c.ok);
    if (bad) throw new StrictStop(`--strict: "${bad.cmd}" replied "${bad.reply}" (game clock ${bad.gameT} s, ${where})`);
    // page errors since the scene started; the game's "worker stopped answering" notice (a busy machine: it carries on
    // on the main thread) is not fatal
    const pe = pageErrors.slice(sceneErrors0).filter((e) => !/worker stopped answering/.test(e));
    if (pe.length) throw new StrictStop(`--strict: page error (${where}): ${pe[0]}`);
  };
  cdp.listeners.push((msg) => {
    if (msg.sessionId !== sessionId) return;
    if (msg.method === 'Fetch.requestPaused') {
      const { requestId, frameId } = msg.params;
      if (hold && frameId === mainFrame) {
        // "204 No Content" = the browser drops the navigation and keeps the page it has
        heldNavigations++;
        S('Fetch.fulfillRequest', { requestId, responseCode: 204 }).catch(() => {});
      } else S('Fetch.continueRequest', { requestId }).catch(() => {});
      return;
    }
    if (msg.method === 'Page.frameNavigated' && hold && !msg.params.frame.parentId) pageLost = true;
    if (msg.method === 'Runtime.exceptionThrown') {
      const d = msg.params.exceptionDetails;
      pageErrors.push((d.exception?.description || d.text || 'exception').slice(0, 600));
    } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
      pageErrors.push(msg.params.args.map((a) => a.value ?? a.description ?? '').join(' ').slice(0, 600));
    }
  });
  await S('Runtime.enable');
  await S('Page.enable');
  mainFrame = (await S('Page.getFrameTree')).frameTree.frame.id;
  await S('Page.addScriptToEvaluateOnNewDocument', { source: HOLD_SCRIPT });
  await S('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 1, mobile: false });
  const js = async (expr, timeout = 300000) => {
    const r = await S('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }, timeout);
    if (pageLost) throw new Error('the page was reloaded during the take');
    if (r.exceptionDetails) throw new Error('in the page: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    return r.result.value;
  };

  const u = new URL(base);
  u.searchParams.set('agent', '');
  u.searchParams.set('autostart', '');
  if (!u.searchParams.has('quality')) u.searchParams.set('quality', quality);
  const url = u.toString().replace(/=(&|$)/g, '$1');
  note(`GRAND CRASH AUTO recorder v${RECORDER_VERSION} · ${dry ? 'DRY RUN (no video)' : 'filming'} · ${W}x${H} @ ${fps} fps · ${seconds} s`);
  note(`url     ${url}`);
  note(`scene   ${scene.replace(/\s*\n\s*/g, '; ')}`);
  let served = await servedVersion();
  await S('Page.navigate', { url });
  let t0 = Date.now();
  let st = 'none';
  let reloads = 0;
  for (;;) {
    st = await js(`typeof gca === 'object' ? (gca.film && gca.ready() ? 'ok' : gca.film ? 'boot' : 'old') : 'none'`, 30000).catch(() => 'none');
    if (st === 'ok') {
      // a version that landed while the page was loading may have left it with half old, half new code: load it again
      const now = await servedVersion();
      if (now !== null && served !== null && now !== served && reloads < 3) {
        reloads++;
        note(`landing v${now} landed while the game was loading: loading it again`);
        served = now;
        pageErrors.length = 0;
        await S('Page.navigate', { url });
        t0 = Date.now();
        continue;
      }
      // from here to the end of the take the page stays, whatever lands
      hold = true;
      await S('Fetch.enable', { patterns: [{ urlPattern: '*', resourceType: 'Document' }] });
      if (await js(`window.__gcaHold = true, typeof gca === 'object' && !!gca.film && gca.ready()`, 30000).catch(() => false)) break;
      // a reload slipped in just before: let it load
      hold = false;
      pageLost = false;
      await S('Fetch.disable');
      await js('window.__gcaHold = false', 30000).catch(() => {});
      continue;
    }
    if (st === 'old') fail('this game build has no gca.film (older than the recorder) — wait for the new deploy or use --local');
    if (Date.now() - t0 > loadTimeout * 1000) {
      const why = await js(`typeof gca === 'object' ? 'gca ok, ready() false · state ' + (gca.json?.().state ?? '?') : document.title + ' · ' + (document.body?.innerText || '').slice(0, 300)`).catch((e) => 'page unreachable: ' + e.message);
      fail(`the game did not load within ${loadTimeout} s (${st}: ${why}; a busy GPU / machine: retry later or raise --load-timeout)` + (pageErrors.length ? ':\n' + pageErrors.join('\n') : ''));
    }
    await sleep(500);
  }
  const version = await js('gca.version');
  const build = await js(`gca.build || 'unknown'`).catch(() => 'unknown');
  note(`game    endpoint version ${version}${served !== null && served !== version ? ` (code of v${served})` : ''} · build ${build} · loaded in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  await sleep(2500); // world settles + first streaming
  await js('gca.film.start()');
  const total = Math.round(seconds * fps);
  const prerollFrames = Math.round(preroll * fps);
  const dt = 1 / fps;
  const hasLog = await js(`!!(gca.film && gca.film.log)`).catch(() => false);
  const hasAudio = await js(`!!(gca.film && gca.film.audio)`).catch(() => false);
  if (seed !== null) {
    if (await js(`typeof gca.film.seed === 'function'`).catch(() => false)) await js(`gca.film.seed(${seed})`);
    else missing.seed = 'this game build has no gca.film.seed (older than endpoint v' + MIN_VERSION + ')';
  }
  if (hasLog) await js(`gca.film.log.begin(${fps})`);
  else missing.events = 'this game build has no event log (older than endpoint v' + MIN_VERSION + ')';
  let audioOn = false;
  if (wantAudio && hasAudio) {
    const r = await js(`gca.film.audio.begin(${JSON.stringify({ fps, frames: prerollFrames + total, skipFrames: prerollFrames, music: flag('music'), voices: flag('voices'), alarms: flag('alarms'), sync: flag('sound-sync') })})`);
    if (String(r).startsWith('error')) missing.audio = String(r);
    else {
      audioOn = true;
      const ta = Date.now();
      while (!(await js('gca.film.audio.ready()')) && Date.now() - ta < 30000) await sleep(250);
      note(`sound   ${r} · bakes ready in ${((Date.now() - ta) / 1000).toFixed(1)} s`);
    }
  } else if (wantAudio) missing.audio = 'this game build has no offline sound (older than endpoint v' + MIN_VERSION + ')';
  sceneErrors0 = pageErrors.length;
  const reply = await js(`gca.do(${JSON.stringify(scene)})`);
  note('\n===== scene → game\n' + reply);
  checkStrict(await sceneCommands(), 'the scene');
  // Real time for the terrain workers, per game second and not per frame: a low-fps rehearsal gets as much as the take.
  // While the scene waits for loading (a teleport's warp) both get plenty, so the arrival comes at the same game time.
  const hasBusy = await js(`typeof gca.film.busy === 'function'`).catch(() => false);
  const pace = async (calmMs) => {
    const perTick = hasBusy && (await js('gca.film.busy()')) ? 100 : calmMs; // ms per 1/30 s of game time
    if (perTick > 0) await sleep(Math.round(perTick * dt * 30));
  };
  for (let i = 0; i < prerollFrames; i++) {
    await js(`gca.film.advance(1, ${dt})`);
    await pace(30);
  }

  const clock0 = await js('gca.json().t');
  const mark = hasLog ? await js('gca.film.log.mark()') : null;
  note(`\nshot 0.0 s = game clock t ${clock0.toFixed(1)} s (the text view's t, EVENTS and QUEUE use the game clock)`);
  const every = Math.max(1, Math.round(logEvery * fps));
  const sheetAt = new Set(Array.from({ length: 16 }, (_, k) => Math.min(total - 1, Math.round((k * (total - 1)) / 15))));
  const frames = (framesDir = mkdtempSync(join(tmpdir(), 'gca-film-frames-')));
  const stills = [];
  const tStart = Date.now();
  for (let i = 0; i < total; i++) {
    if (strict && (i % 10 === 0 || pageErrors.length > sceneErrors0)) checkStrict(await sceneCommands(), `shot ${(i / fps).toFixed(2)} s`);
    if (i % every === 0) note(`\n===== shot ${(i / fps).toFixed(1)} s\n` + (await js('gca.state()')));
    const grab = !dry || sheetAt.has(i);
    if (grab) {
      const data = await js(`gca.film.frame(${dt}, 0.94)`);
      const file = join(frames, dry ? `s${String(stills.length).padStart(2, '0')}.jpg` : `f${String(i).padStart(5, '0')}.jpg`);
      writeFileSync(file, Buffer.from(data.slice(data.indexOf(',') + 1), 'base64'));
      if (sheetAt.has(i)) stills.push({ file, t: i / fps });
    } else await js(`gca.film.advance(1, ${dt})`);
    await pace(0);
    if (i % 60 === 59 && !dry) {
      const el = (Date.now() - tStart) / 1000;
      console.error(`[film] frame ${i + 1}/${total} · ${el.toFixed(0)} s · about ${((el / (i + 1)) * (total - i - 1)).toFixed(0)} s left`);
    }
  }
  note(`\n===== end of the shot (shot ${seconds.toFixed(1)} s)\n` + (await js('gca.state()')));
  const gameSeconds = Math.round(((await js('gca.json().t')) - clock0) * 100) / 100;
  note(`\nclock   ${gameSeconds} s of game time in ${seconds} s of film (less = slow motion in the scene)`);
  const cmdsEnd = await sceneCommands();
  checkStrict(cmdsEnd, 'end of the shot');
  const logData = hasLog ? await js('gca.film.log.end()').catch((e) => ((missing.events = 'event log failed: ' + e.message), null)) : null;
  let audio = null;
  if (audioOn) {
    // a few frames short (a dry run's skipped steps all advanced too): render the rest
    audio = await js('gca.film.audio.end()', 300000).catch((e) => ((missing.audio = 'sound render failed: ' + e.message), null));
    if (!audio && !missing.audio) missing.audio = 'sound render returned nothing';
  }
  await js('gca.film.stop()').catch(() => {});
  const heldReloads = heldNavigations + (await js('window.__gcaHeld || 0').catch(() => 0));
  if (heldReloads) note(`\nlanding the game was updated during the take: page reload held, filmed as loaded`);
  try {
    await cdp.send('Browser.close', {}, undefined, 5000);
  } catch {
    /* killed below */
  }
  cleanup();

  // contact sheet: 16 frames across the shot
  if (!flag('no-sheet') && ff.status === 0 && stills.length) {
    const sheetDir = mkdtempSync(join(tmpdir(), 'gca-film-sheet-'));
    stills.forEach((s, k) => copyFileSync(s.file, join(sheetDir, `s${String(k).padStart(2, '0')}.jpg`)));
    const tw = Math.round(Math.min(W, 1920) / 4 / 2) * 2;
    const r = spawnSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', join(sheetDir, 's%02d.jpg'), '-vf', `scale=${tw}:-2,tile=4x4`, '-frames:v', '1', '-q:v', '3', sheetFile], { encoding: 'utf8' });
    rmSync(sheetDir, { recursive: true, force: true });
    if (r.status === 0) note(`\nsheet   ${sheetFile}\n        tiles left→right, top→bottom at t = ${stills.map((s) => s.t.toFixed(1)).join(', ')} s`);
    else note('\nsheet   failed: ' + r.stderr);
  }
  if (!dry) {
    const r = spawnSync('ffmpeg', ['-y', '-loglevel', 'error', '-framerate', String(fps), '-i', join(frames, 'f%05d.jpg'), '-c:v', 'libx264', '-preset', 'slow', '-crf', '17', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', out], { encoding: 'utf8' });
    if (r.status !== 0 || !existsSync(out)) fail('ffmpeg failed: ' + (r.stderr || r.error));
  }
  if (flag('keep-frames')) note(`frames  kept in ${frames}`);
  else rmSync(frames, { recursive: true, force: true });
  // ── events.json ──
  const written = { video: null, events: null, audio: null, sfx: null, sheet: null, log: null };
  if (logData) {
    const doc = {
      recorder: RECORDER_VERSION, endpointVersion: version, servedVersion: served, heldReloads, retakes, build, url, quality, fps, size: `${W}x${H}`, width: W, height: H,
      seconds, gameSeconds, preroll, prerollFrames, frames: total, dry, seed, scene,
      shotStart: mark ? { gameT: round3(mark.gameT), clock: round3(clock0) } : null,
      sizeUnit: 'm (about the radius of what you see: fireball, bolt glow, torn part, debris spread)',
      commands: logData.commands || [],
      // soundT: its first sound in the .wav (s) = the frame's time (the game's crack / cinematic layer is immediate);
      // boomT: the main boom after the speed-of-sound delay (dist / 343 m/s; = soundT with --sound-sync)
      events: (logData.events || []).map((e) => ({ ...e, soundT: e.t, boomT: round3(e.t + (flag('sound-sync') || typeof e.dist !== 'number' ? 0 : e.dist / 343)) })),
      biggest: logData.biggest || null,
      peak: logData.peak || null,
      subjects: logData.subjects || [],
      flags: logData.flags || [],
      counts: logData.counts || {},
      prerollEvents: logData.prerollEvents || [],
      audio: audio ? { file: basename(wavFile), sfx: basename(sfxFile), sampleRate: 48000, channels: 2, bits: 16, seconds: audio.seconds, peak: audio.peak, sfxPeak: audio.sfxPeak, music: flag('music'), voices: flag('voices'), alarms: flag('alarms'), carAlarms: audio.alarms ?? null, soundSync: flag('sound-sync') } : null,
      pageErrors,
    };
    writeFileSync(eventsFile, JSON.stringify(doc, null, 1) + '\n');
    written.events = eventsFile;
    const ev = doc.events;
    note(`\nevents  ${eventsFile}\n        ${ev.length} events · ${Object.entries(doc.counts).map(([k, v]) => `${k} ${v}`).join(' · ') || 'none'}` +
      (doc.biggest ? `\n        biggest: ${doc.biggest.type} at frame ${doc.biggest.frame} (${doc.biggest.t} s), size ${doc.biggest.size}` : '') +
      (doc.flags.length ? `\n        FLAGS (never use): ${doc.flags.map((f) => `${f.kind} @ frame ${f.frame}: ${f.what}`).join(' · ')}` : '\n        flags: none'));
  }
  if (audio) {
    writeFileSync(wavFile, Buffer.from(audio.wav, 'base64'));
    writeFileSync(sfxFile, Buffer.from(audio.sfx, 'base64'));
    written.audio = wavFile;
    written.sfx = sfxFile;
    note(`sound   ${wavFile} (${audio.seconds.toFixed(3)} s, peak ${audio.peak}) · ${basename(sfxFile)} (one-shots, peak ${audio.sfxPeak})` +
      (audio.alarms ? ` · car alarms ${audio.alarms.played} played, ${audio.alarms.leftOut} left out${flag('alarms') ? '' : ' (--alarms keeps them)'}` : ''));
  }
  note(`\nerrors  ${pageErrors.length ? '\n' + pageErrors.join('\n') : 'none'}`);
  if (!dry) note(`\nvideo   ${out} (${(statSync(out).size / 1e6).toFixed(1)} MB, ${seconds} s @ ${fps} fps, ${W}x${H}, rendered in ${((Date.now() - tStart) / 1000).toFixed(0)} s)`);
  if (Object.keys(missing).length) note(`\nmissing ${Object.entries(missing).map(([k, v]) => `${k}: ${v}`).join('\n        ')}`);
  writeFileSync(logFile, log.join('\n') + '\n');
  console.log(`log     ${logFile}`);
  written.log = logFile;
  if (!dry && existsSync(out)) written.video = out;
  if (existsSync(sheetFile) && !flag('no-sheet')) written.sheet = sheetFile;
  // requested = the MP4 (not --dry), the log, and what this build supports (events; sound unless --no-audio)
  const need = [!dry && !written.video && 'video', hasLog && !written.events && 'events', wantAudio && hasAudio && !written.audio && 'audio'].filter(Boolean);
  for (const k of need) missing[k] ??= 'not written';
  result({ ok: need.length === 0, ...written, missing: Object.keys(missing).length ? missing : undefined });
  exitCode = need.length ? 3 : 0;
  if (!dry && !flag('no-open')) {
    const opener = process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
    spawn(opener, [out], { detached: true, stdio: 'ignore' }).unref();
  }
}

/** Films; a take whose page was lost all the same starts over at once instead of failing. */
async function film() {
  for (;;) {
    try {
      return await main();
    } catch (e) {
      // the evaluate that was running can fail a moment before the browser reports the navigation
      if (hold && /context was destroyed|Cannot find context|navigated or closed|gca is not defined/.test(String(e?.message))) pageLost = true;
      if (!pageLost || retakes >= MAX_RETAKES) throw e;
      retakes++;
      cleanup();
      if (framesDir) rmSync(framesDir, { recursive: true, force: true });
      framesDir = null;
      hold = pageLost = false;
      heldNavigations = 0;
      log.length = 0;
      for (const k of Object.keys(missing)) delete missing[k];
      note(`retake  ${retakes}/${MAX_RETAKES}: the page was reloaded during the take, starting over`);
    }
  }
}

film().then(
  () => process.exit(exitCode),
  (e) => {
    cleanup();
    const stop = e instanceof StrictStop;
    if (framesDir && !flag('keep-frames')) rmSync(framesDir, { recursive: true, force: true });
    if (log.length) {
      try {
        writeFileSync(logFile, log.join('\n') + (stop ? '\n\nSTOPPED (--strict): ' + e.message : '\n\nFAILED: ' + (e?.stack || e)) + '\n');
      } catch {
        /* no log */
      }
    }
    fail(String(e?.message || e), stop ? 2 : 1);
  },
);
