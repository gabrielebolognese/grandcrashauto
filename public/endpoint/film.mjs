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
 *   --fast-preroll        play the preroll as fast as the machine allows: not drawn (but its last second), no waiting unless
 *                         the scene loads. Same game time, same physics steps, same first frame
 *   --batch a.scene b.scene …   film several scene files in one page load; the game world is reset between them (a reset
 *                         that does not come out clean loads the page again by itself). A .json file = a list of shots:
 *                         [{ "sceneFile": "a.scene", "name": "a", "seconds": 8, "preroll": 40, "seed": 7 }, …]
 *                         All other options are the defaults of every shot. One result line per shot, then the summary line
 *   --batch-fresh         with --batch: a fresh page load for every shot (an exact reset) in the same browser
 *   --out-dir <dir>       folder for the outputs (default videos/): <dir>/<name>.mp4 with --batch
 *                         A scene file may carry its own options in lines that start with "#!": "#! --seconds 8 --preroll 40"
 *                         (they win over the command line; other lines that start with "#" are comments)
 *   --dry                 rehearsal: no video, small + fast; writes the state timeline + a contact sheet
 *                         (game time = film time at any --fps: a 10 fps rehearsal has the timing of the 30 fps take)
 *   --no-open             don't open the video          --no-sheet  no contact sheet        --keep-frames
 *   --log-every 1         game seconds between state snapshots in the .txt timeline
 *   --chrome <path>       browser executable (else CHROME_PATH, else Chrome / Edge in the usual places)
 *   --load-timeout 300    seconds to wait for the game to boot (exit 1 after that)
 *   --strict              a scene command that replies "error…" or a page error (after the scene started; the game's
 *                         "worker stopped answering" notice excepted) stops the take: only the .txt is written (with
 *                         the error) and the exit code is 2
 *   --seed N              seeded randomness in the page: a rehearsal and its take with the same seed (and the same
 *                         --preroll / --fast-preroll) get the same paint, the same traffic and the same things broken,
 *                         at any --fps
 *   --like <file>         a rehearsal's .events.json: the take's outcome (buildings, structures, spawned cars) is compared
 *                         with it: "repeat" in the .events.json and in the result line ("same" | "different"), differences
 *                         in the .txt. Never fails the take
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
 * MULTI-CAMERA TAKES (recorder v9): a scene that names extra cameras films ONE run from all of them:
 *   cams add low freecam at 7.4 -1868 up 9 look 5 -1790 up 0 fov 48; cams add top freecam at 0 -1902 up 28 look 3 -1800 up 0 fov 46; cams add hood cam hood
 * → <name>.mp4 (the scene's own camera) + <name>-low.mp4, <name>-top.mp4, <name>-hood.mp4 and a <name>-<cam>.sheet.jpg each;
 * one .events.json ("cameras" + every event's place in each frame: where.cams), one .wav (heard from the scene's own camera).
 * Every tick is simulated once and drawn once per camera. Name the cameras before frame 0 (in the preroll). Works with
 * --dry and --batch (each shot names its own cameras). Up to 3 extra cameras.
 * Last stdout line: one JSON object {"ok", "video", "events", "audio", "sfx", "sheet", "log", "cameras", "missing", "error"}.
 * With --batch each shot prints its object (plus "take", "of", "name") when it is done; the last line is {"ok", "takes": [...]}.
 * Exit codes: 0 = every requested file written · 1 = setup / browser / game failure · 2 = --strict stopped the take ·
 * 3 = the take ran but a requested output is missing (see "missing").
 * Docs: docs/FILMING.md in the game repo (https://grandcrashauto.netlify.app/endpoint.md § 10).
 * A take survives a new game version landing on the dev server: once the game is loaded, page reloads are held until the
 * film is done (it films the version it loaded). Should the page be lost anyway, the take starts over by itself (twice at most).
 * One headless Chrome at a time on this machine: runs queue on the same lock files as the game's own smoke tests.
 */
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join, resolve } from 'node:path';

const RECORDER_VERSION = 9;
const args = process.argv.slice(2);
/** Option readers over several argument lists: the first list that has the option wins. */
const reader = (...lists) => ({
  opt(n, d) {
    for (const a of lists) {
      const i = a.indexOf('--' + n);
      if (i >= 0 && a[i + 1] !== undefined && !a[i + 1].startsWith('--')) return a[i + 1];
    }
    return d;
  },
  flag: (n) => lists.some((a) => a.includes('--' + n)),
});
const { opt, flag } = reader(args);
if (flag('help') || flag('h')) {
  console.log(readFileSync(new URL(import.meta.url), 'utf8').split('*/')[0]);
  process.exit(0);
}

/** Seconds to wait for the game to boot (a machine shared with other GPU jobs can take minutes). */
const loadTimeout = Math.max(30, Number(opt('load-timeout', 300)) || 300);
const quality = opt('quality', 'medium');
const base = (() => {
  const u = opt('url') ?? (flag('local') ? 'http://localhost:5999/' : 'https://grandcrashauto.netlify.app/');
  return u.includes('://') ? u : 'https://' + u;
})();
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const batch = flag('batch');

/** The take being filmed (note() writes into its log). */
let T = null;
const note = (s) => {
  T?.log.push(s);
  console.log(s);
};
/** The last stdout line: every output path (null = not written) for scripts. */
function result(o) {
  console.log(JSON.stringify(o));
}
const failed = (msg, t) => ({ ok: false, error: String(msg), video: null, events: null, audio: null, sfx: null, sheet: null, log: t && existsSync(t.logFile) ? t.logFile : null });
/** Before the browser starts: say it and stop. */
function fail(msg, code = 1) {
  console.error('[film] ' + msg);
  result(batch ? { ...failed(msg), takes: [] } : failed(msg));
  process.exit(code);
}

/** "#! --seconds 8 --name x" lines → arguments; every line that starts with # leaves the scene. */
function readScene(text) {
  const own = [];
  const lines = [];
  for (const l of String(text).split(/\r?\n/)) {
    const m = /^\s*#(!?)(.*)$/.exec(l);
    if (!m) lines.push(l);
    else if (m[1]) for (const w of m[2].matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)) own.push(w[1] ?? w[2] ?? w[3]);
  }
  return { own, scene: lines.join('\n').trim() };
}
const readText = (f) => {
  try {
    return readFileSync(f, 'utf8').replace(/^\uFEFF/, '');
  } catch (e) {
    return fail(`cannot read ${f}: ${e.message}`);
  }
};

const usedStems = new Set();
/** One shot: its options = the shot's own list, the "#!" lines of its scene, then the command line. */
function makeTake(text, own, defName) {
  const src = readScene(text);
  const { opt: o, flag: f } = reader(own, src.own, args);
  const scene = src.scene;
  if (!scene) fail(`the scene ${defName ? `"${defName}" ` : ''}is empty`);
  const dry = f('dry');
  const fps = Number(o('fps', dry ? 15 : 30));
  const seconds = Number(o('seconds', 15));
  const preroll = Number(o('preroll', 0.6));
  const seedArg = o('seed');
  const sizeArg = f('vertical') ? '1080x1920' : f('square') ? '1080x1080' : o('size', '1920x1080');
  let [W, H] = sizeArg.split('x').map(Number);
  if (dry) {
    const k = Math.min(1, 960 / Math.max(W, H)); // rehearsals render small: same framing, much faster
    W = Math.round((W * k) / 2) * 2;
    H = Math.round((H * k) / 2) * 2;
  }
  if (!(W > 0 && H > 0 && fps > 0 && seconds > 0 && preroll >= 0)) fail(`bad --size / --fps / --seconds / --preroll${defName ? ` for "${defName}"` : ''}`);
  W -= W % 2;
  H -= H % 2;
  const name = (reader(own, src.own, batch ? [] : args).opt('name') || defName || (dry ? 'rehearsal' : 'scene')).replace(/[^\w.-]+/g, '-');
  const ownOut = reader(own, src.own, batch ? [] : args).opt('out');
  const dir = o('out-dir', 'videos');
  const out = resolve(ownOut ?? join(dir, batch ? `${name}.mp4` : `${name}-${stamp}.mp4`));
  let stem = out.replace(/\.mp4$/i, '');
  if (batch) for (let k = 2, s0 = stem; usedStems.has(stem.toLowerCase()); k++) stem = `${s0}-${k}`;
  usedStems.add(stem.toLowerCase());
  return {
    scene, name, dry, fps, seconds, preroll, W, H, flag: f,
    strict: f('strict'),
    seed: seedArg !== undefined && Number.isFinite(Number(seedArg)) ? Math.trunc(Number(seedArg)) : null,
    like: o('like') ? resolve(o('like')) : null,
    wantAudio: !f('no-audio'),
    fastPreroll: f('fast-preroll'),
    logEvery: Number(o('log-every', dry ? 0.5 : 1)),
    out: batch ? stem + '.mp4' : out,
    logFile: stem + '.txt', sheetFile: stem + '.sheet.jpg', eventsFile: stem + '.events.json', wavFile: stem + '.wav', sfxFile: stem + '.sfx.wav',
    log: [], missing: {}, framesDir: null, retakes: 0, result: null, code: 0,
  };
}

/** A .json shot list: { scene | sceneFile, name, seconds, preroll, … } = the long options, camelCase or dashed. */
function listTakes(file) {
  let list;
  try {
    list = JSON.parse(readText(file));
  } catch (e) {
    fail(`${file} is not valid JSON: ${e.message}`);
  }
  if (!Array.isArray(list)) list = list?.shots ?? list?.takes;
  if (!Array.isArray(list)) fail(`${file}: expected a list of shots [{ "sceneFile": "a.scene", "seconds": 8 }, …]`);
  return list.map((x, i) => {
    const e = typeof x === 'string' ? { sceneFile: x } : x;
    const own = [];
    for (const [k, v] of Object.entries(e)) {
      if (k === 'scene' || k === 'sceneFile' || k === 'scene-file' || v === false || v === null) continue;
      own.push('--' + k.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase()));
      if (v !== true) own.push(String(v));
    }
    const f = e.sceneFile ?? e['scene-file'];
    if (!f && !e.scene) fail(`${file}: shot ${i + 1} has no "scene" / "sceneFile"`);
    return makeTake(e.scene ?? readText(resolve(dirname(file), f)), own, f ? basename(f, extname(f)) : `shot-${i + 1}`);
  });
}

const takes = [];
if (batch) {
  const files = [];
  for (let i = args.indexOf('--batch') + 1; i < args.length && !args[i].startsWith('--'); i++) files.push(resolve(args[i]));
  if (!files.length) fail('--batch needs scene files: --batch a.scene b.scene … (or a .json list of shots)');
  if (opt('out')) fail('--batch writes one set of files per shot: use --out-dir <folder> (and "name" / "out" per shot)');
  for (const f of files) {
    if (/\.json$/i.test(f)) takes.push(...listTakes(f));
    else takes.push(makeTake(readText(f), [], basename(f, extname(f))));
  }
  if (!takes.length) fail('--batch: no shots');
} else {
  const text = opt('scene') ?? (opt('scene-file') ? readText(resolve(opt('scene-file'))) : null);
  if (!text) fail('missing --scene "<commands>" (or --scene-file). Example: --scene "night; fly jumbo agl 9; wait 3.5; pitch up 1.6; wait 1.6; split"');
  takes.push(makeTake(text, [], null));
}
/** --strict: stop the take, keep only the .txt (with the error), exit 2. */
class StrictStop extends Error {}

// ── immune to landings: the dev server reloads its pages when a game version lands ──
/** On while the take runs: the page may not navigate. */
let hold = false;
/** The page was replaced although it was held: this take is lost (main() starts over, MAX_RETAKES times). */
let pageLost = false;
let heldNavigations = 0;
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
const round3 = (v) => Math.round(v * 1000) / 1000;
const SLOTS = Number(process.env.SMOKE_SLOTS || 1);
let lockPath = null;
let lockedAt = 0;
// a long batch keeps its lock fresh: other runs take a lock for dead when its file is 20–40 minutes old
setInterval(() => {
  if (!lockPath) return;
  try {
    const now = new Date();
    utimesSync(lockPath, now, now);
  } catch {
    /* gone */
  }
}, 60000).unref();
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
        lockedAt = Date.now();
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
/** Between two shots of a long batch: the game repo's smoke tests that wait for the browser slot go first. */
async function letOthersIn() {
  if (!lockPath || Date.now() - lockedAt < 15 * 60 * 1000) return;
  let waits = false;
  try {
    for (const f of readdirSync(tmpdir())) {
      const m = /^crashgame-smoke-wait-(\d+)\.txt$/.exec(f);
      if (m && pidAlive(Number(m[1]))) waits = true;
    }
  } catch {
    /* no temp listing: carry on */
  }
  if (!waits) return;
  console.error('[film] a smoke test is waiting for the browser slot: it goes first, the batch goes on after it');
  unlinkSync(lockPath);
  lockPath = null;
  await sleep(6000);
  await acquireSlot();
}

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

let ff = null;
/** The open page: S = a DevTools call, js = evaluate, plus what the takes share. */
let page = null;

async function openBrowser() {
  const exe = findBrowser();
  if (!exe) throw new Error('no Chrome / Edge found — pass --chrome <path to chrome.exe> or set CHROME_PATH');
  await acquireSlot();
  profile = mkdtempSync(join(tmpdir(), 'gca-film-profile-'));
  const gpu = ['--enable-gpu', '--ignore-gpu-blocklist'];
  if (process.platform === 'win32') gpu.push('--use-angle=d3d11');
  if (process.platform === 'darwin') gpu.push('--use-angle=metal');
  chrome = spawn(
    exe,
    [
      '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, `--window-size=${takes[0].W},${takes[0].H}`,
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
  const js = async (expr, timeout = 300000) => {
    const r = await S('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }, timeout);
    if (pageLost) throw new Error('the page was reloaded during the take');
    if (r.exceptionDetails) throw new Error('in the page: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    return r.result.value;
  };
  page = { S, js, pageErrors, loaded: false, clean: false, size: '', url: '', served: null, version: 0, build: '', loadS: 0 };
}

/** The canvas size of this take. */
async function setSize(t) {
  const size = `${t.W}x${t.H}`;
  if (page.size === size) return;
  await page.S('Emulation.setDeviceMetricsOverride', { width: t.W, height: t.H, deviceScaleFactor: 1, mobile: false });
  page.size = size;
}

/** Load the game (again) and hold the page: whatever lands, it stays until releasePage(). */
async function loadPage() {
  const { S, js, pageErrors } = page;
  await releasePage();
  pageErrors.length = 0;
  Object.assign(page, { loaded: false, clean: false });
  const u = new URL(base);
  u.searchParams.set('agent', '');
  u.searchParams.set('autostart', '');
  if (!u.searchParams.has('quality')) u.searchParams.set('quality', quality);
  const url = (page.url = u.toString().replace(/=(&|$)/g, '$1'));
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
      await releasePage();
      continue;
    }
    if (st === 'old') throw new Error('this game build has no gca.film (older than the recorder) — wait for the new deploy or use --local');
    if (Date.now() - t0 > loadTimeout * 1000) {
      const why = await js(`typeof gca === 'object' ? 'gca ok, ready() false · state ' + (gca.json?.().state ?? '?') : document.title + ' · ' + (document.body?.innerText || '').slice(0, 300)`).catch((e) => 'page unreachable: ' + e.message);
      throw new Error(`the game did not load within ${loadTimeout} s (${st}: ${why}; a busy GPU / machine: retry later or raise --load-timeout)` + (pageErrors.length ? ':\n' + pageErrors.join('\n') : ''));
    }
    await sleep(500);
  }
  page.served = served;
  page.version = await js('gca.version');
  page.build = await js(`gca.build || 'unknown'`).catch(() => 'unknown');
  page.loadS = (Date.now() - t0) / 1000;
  await sleep(2500); // world settles + first streaming
  await js('gca.film.start()');
  if (batch && !flag('batch-fresh') && (await js(`typeof gca.film.baseline === 'function'`))) await js('gca.film.baseline()');
  page.loaded = page.clean = true;
}

/** The page may navigate again. */
async function releasePage() {
  if (!hold && !pageLost) return;
  hold = false;
  pageLost = false;
  await page.S('Fetch.disable').catch(() => {});
  await page.js('window.__gcaHold = false', 30000).catch(() => {});
}

/** Before a take: a page with the game as it was right after loading. Returns how it got there. */
async function preparePage(t) {
  const { js, pageErrors } = page;
  await setSize(t);
  if (page.loaded && !page.clean && !flag('batch-fresh')) {
    const t0 = Date.now();
    pageErrors.length = 0;
    try {
      if (!(await js(`typeof gca.film.reset === 'function'`))) throw new Error('this game build has no gca.film.reset');
      const r = await js('gca.film.reset()', 180000);
      const errs = pageErrors.filter((e) => !/worker stopped answering/.test(e));
      const heap = await js('performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1e6) : 0');
      const why = [...r.dirty, ...errs.slice(0, 2).map((e) => 'page error: ' + e.split('\n')[0]), ...(heap > MAX_HEAP_MB ? [`${heap} MB of memory in use`] : [])];
      if (!why.length) {
        page.clean = true;
        const s = (Date.now() - t0) / 1000;
        note(`reset   the world is back as it was after loading (${s.toFixed(1)} s, ${heap} MB)`);
        return { page: 'reset', s: round3(s) };
      }
      note(`reset   not clean (${why.join(' · ')}): loading a fresh page`);
    } catch (e) {
      if (pageLost) throw e;
      note(`reset   failed (${String(e?.message ?? e).split('\n')[0]}): loading a fresh page`);
    }
  }
  if (!page.loaded || !page.clean) await loadPage();
  return { page: 'loaded', s: round3(page.loadS) };
}
/** A page that grew past this is loaded again instead of reset (MB of JS heap). */
const MAX_HEAP_MB = 1800;

/** Film one take in the open page. Returns what finishTake() writes. */
async function captureTake(t) {
  const { js, pageErrors } = page;
  const { fps, seconds, seed, strict, dry, missing, flag } = t; // flag: this shot's own (its list / "#!" lines, then the command line)
  T = t;
  note(`GRAND CRASH AUTO recorder v${RECORDER_VERSION} · ${dry ? 'DRY RUN (no video)' : 'filming'} · ${t.W}x${t.H} @ ${fps} fps · ${seconds} s${takes.length > 1 ? ` · shot ${takes.indexOf(t) + 1} of ${takes.length}: ${t.name}` : ''}`);
  note(`scene   ${t.scene.replace(/\s*\n\s*/g, '; ')}`);
  const ready = await preparePage(t);
  const { version, build, served, url } = page;
  note(`url     ${url}`);
  note(`game    endpoint version ${version}${served !== null && served !== version ? ` (code of v${served})` : ''} · build ${build} · ${ready.page === 'reset' ? 'same page, world reset' : 'loaded'} in ${ready.s.toFixed(1)} s`);
  page.clean = false;
  const held0 = heldNavigations + (await js('window.__gcaHeld || 0').catch(() => 0));
  let sceneErrors0 = pageErrors.length;
  const sceneCommands = () => js(`gca.film && gca.film.log && gca.film.log.commands ? gca.film.log.commands() : []`).catch(() => []);
  const checkStrict = (cmds, where) => {
    if (!strict) return;
    const bad = (cmds || []).find((c) => !c.ok);
    if (bad) throw new StrictStop(`--strict: "${bad.cmd}" replied "${bad.reply}" (game clock ${bad.gameT} s, ${where})`);
    // page errors since the scene started; the game's "worker stopped answering" notice (a busy machine: it carries on
    // on the main thread) is not fatal
    const pe = pageErrors.slice(sceneErrors0).filter((e) => !/worker stopped answering/.test(e));
    if (pe.length) throw new StrictStop(`--strict: page error (${where}): ${pe[0]}`);
  };
  const total = Math.round(seconds * fps);
  const prerollFrames = Math.round(t.preroll * fps);
  const dt = 1 / fps;
  const hasLog = await js(`!!(gca.film && gca.film.log)`).catch(() => false);
  const hasAudio = await js(`!!(gca.film && gca.film.audio)`).catch(() => false);
  if (seed !== null) {
    if (await js(`typeof gca.film.seed === 'function'`).catch(() => false)) await js(`gca.film.seed(${seed})`);
    else missing.seed = 'this game build has no gca.film.seed (older than endpoint v' + MIN_VERSION + ')';
  }
  if (hasLog) await js(`gca.film.log.begin(${fps})`);
  else missing.events = 'this game build has no event log (older than endpoint v' + MIN_VERSION + ')';
  // v6: preroll steps held by the scene's `wait loaded` come on top of the preroll: frame 0 waits for the world
  const holds = /(^|[;\n])\s*wait\s+(until\s+|for\s+)?loaded\b/i.test(t.scene) && (await js(`typeof gca.film.holds === 'function' && gca.film.holds(true)`).catch(() => false));
  let held = 0;
  let audioOn = false;
  if (t.wantAudio && hasAudio) {
    const r = await js(`gca.film.audio.begin(${JSON.stringify({ fps, frames: prerollFrames + total, skipFrames: prerollFrames, holdFrames: holds ? Math.round(HOLD_SOUND_S * fps) : 0, music: flag('music'), voices: flag('voices'), alarms: flag('alarms'), sync: flag('sound-sync') })})`);
    if (String(r).startsWith('error')) missing.audio = String(r);
    else {
      audioOn = true;
      const ta = Date.now();
      while (!(await js('gca.film.audio.ready()')) && Date.now() - ta < 30000) await sleep(250);
      note(`sound   ${r} · bakes ready in ${((Date.now() - ta) / 1000).toFixed(1)} s`);
    }
  } else if (t.wantAudio) missing.audio = 'this game build has no offline sound (older than endpoint v' + MIN_VERSION + ')';
  sceneErrors0 = pageErrors.length;
  const reply = await js(`gca.do(${JSON.stringify(t.scene)})`);
  note('\n===== scene → game\n' + reply);
  checkStrict(await sceneCommands(), 'the scene');
  // Real time for the terrain workers, per game second and not per frame: a low-fps rehearsal gets as much as the take.
  // While the scene waits for loading (a teleport's warp) both get plenty, so the arrival comes at the same game time.
  const hasBusy = await js(`typeof gca.film.busy === 'function'`).catch(() => false);
  let loading = 'gca.film.busy()';
  const pace = async (calmMs) => {
    const perTick = hasBusy && (await js(loading)) ? 100 : calmMs; // ms per 1/30 s of game time
    if (perTick > 0) await sleep(Math.round(perTick * dt * 30));
  };
  const tPre = Date.now();
  let i0 = 0;
  let waitedMs = 0;
  let fast = false;
  if (t.fastPreroll && prerollFrames) {
    fast = await js(`typeof gca.film.skip === 'function'`).catch(() => false);
    if (!fast) note('preroll this game build has no gca.film.skip: played in real time');
    // the last second is drawn and gets real time as always: shaders, uploads and far terrain are in for frame 0
    const undrawn = fast ? Math.max(0, prerollFrames - Math.ceil(fps * FAST_TAIL_S)) : 0;
    while (i0 - held < undrawn) {
      const r = await js(`gca.film.skip(${undrawn - (i0 - held)}, ${dt}, 2000)`);
      i0 += r.done;
      held += r.held ?? 0;
      waitedMs += r.waitedMs;
      checkStrict(await sceneCommands(), `preroll ${(i0 / fps).toFixed(1)} s`);
    }
    if (fast) loading = 'gca.film.waiting() > 0';
  }
  for (let i = i0; i - held < prerollFrames; i++) {
    await js(`gca.film.advance(1, ${dt})`);
    if (holds) {
      held = await js('gca.film.held()');
      if (held && i % 15 === 0) checkStrict(await sceneCommands(), 'the preroll');
    }
    await pace(30);
  }
  if (holds) {
    const w = (await sceneCommands()).filter((c) => /^wait\s/i.test(c.cmd));
    note(`loaded  ${w.length ? w.map((c) => c.reply).join(' · ') : 'wait loaded comes after frame 0: it holds the scene inside the shot (raise --preroll)'}${held ? ` · ${(held / fps).toFixed(1)} s of game time on top of the preroll` : ''}`);
  }
  loading = 'gca.film.busy()';
  const prerollRealS = Math.round((Date.now() - tPre) / 100) / 10;
  note(`\npreroll ${t.preroll} s of game time in ${prerollRealS} s${fast ? ` (fast: ${(i0 / fps).toFixed(1)} s of it not drawn, ${(waitedMs / 1000).toFixed(1)} s spent waiting for loading)` : ''}`);

  // v9: the extra cameras the scene named (`cams add <name> <camera>`): every tick is drawn once more for each of them
  const wantsCams = /(^|[;\n])\s*(cams|multicam|angles)\s+(add|new)\s/i.test(t.scene);
  const hasCams = await js(`typeof gca.film.cams === 'function' && typeof gca.film.shots === 'function'`).catch(() => false);
  const cams = hasCams ? (await js('gca.film.cams()')).filter((c) => /^[\w-]+$/.test(c.name)) : [];
  if (wantsCams && !hasCams) missing.cameras = 'this game build has no extra film cameras (older than endpoint v' + MIN_CAMS_VERSION + '): only the scene\'s own camera was filmed';
  else if (wantsCams && !cams.length) missing.cameras = 'the scene names extra cameras but none had a picture at frame 0 (name them in the preroll; see the replies above)';
  if (cams.length) note(`\ncameras main (the scene's own) + ${cams.map((c) => `${c.name} (${c.spec})`).join(' + ')}: one simulated run, ${cams.length + 1} pictures per tick`);

  const clock0 = await js('gca.json().t');
  const mark = hasLog ? await js('gca.film.log.mark()') : null;
  note(`\nshot 0.0 s = game clock t ${clock0.toFixed(1)} s (the text view's t, EVENTS and QUEUE use the game clock)`);
  const every = Math.max(1, Math.round(t.logEvery * fps));
  const sheetAt = new Set(Array.from({ length: 16 }, (_, k) => Math.min(total - 1, Math.round((k * (total - 1)) / 15))));
  const frames = (t.framesDir = mkdtempSync(join(tmpdir(), 'gca-film-frames-')));
  const stills = [];
  for (const c of cams) {
    c.dir = join(frames, c.name);
    c.stills = [];
    c.last = null;
    c.repeated = 0;
    mkdirSync(c.dir);
  }
  const tStart = Date.now();
  for (let i = 0; i < total; i++) {
    if (strict && (i % 10 === 0 || pageErrors.length > sceneErrors0)) checkStrict(await sceneCommands(), `shot ${(i / fps).toFixed(2)} s`);
    if (i % every === 0) note(`\n===== shot ${(i / fps).toFixed(1)} s\n` + (await js('gca.state()')));
    const grab = !dry || sheetAt.has(i);
    if (grab) {
      const fname = dry ? `s${String(stills.length).padStart(2, '0')}.jpg` : `f${String(i).padStart(5, '0')}.jpg`;
      // one step of the game, then the same tick once more per extra camera (nothing moves in between)
      const got = cams.length ? await js(`(async () => ({ main: await gca.film.frame(${dt}, 0.94), cams: gca.film.shots(0.94) }))()`) : { main: await js(`gca.film.frame(${dt}, 0.94)`), cams: {} };
      const data = got.main;
      const file = join(frames, fname);
      writeFileSync(file, Buffer.from(data.slice(data.indexOf(',') + 1), 'base64'));
      if (sheetAt.has(i)) stills.push({ file, t: i / fps });
      for (const c of cams) {
        const d = got.cams?.[c.name];
        const f = join(c.dir, fname);
        if (d) writeFileSync(f, Buffer.from(d.slice(d.indexOf(',') + 1), 'base64'));
        else if (c.last) {
          // the scene took this camera away (or it failed to draw): its video holds its last picture, in step with the others
          copyFileSync(c.last, f);
          c.repeated++;
        } else continue;
        c.last = f;
        if (sheetAt.has(i)) c.stills.push({ file: f, t: i / fps });
      }
    } else await js(`gca.film.advance(1, ${dt})`);
    await pace(0);
    if (i % 60 === 59 && !dry) {
      const el = (Date.now() - tStart) / 1000;
      console.error(`[film] frame ${i + 1}/${total}${cams.length ? ` × ${cams.length + 1} cameras` : ''} · ${el.toFixed(0)} s · about ${((el / (i + 1)) * (total - i - 1)).toFixed(0)} s left`);
    }
  }
  const shotRealS = Math.round((Date.now() - tStart) / 100) / 10;
  note(`\n===== end of the shot (shot ${seconds.toFixed(1)} s)\n` + (await js('gca.state()')));
  for (const c of cams) if (c.repeated) note(`camera  ${c.name}: ${c.repeated} frames repeat its last picture (the scene removed it during the shot)`);
  // the moves the scene sent to the cameras during the shot (`cams low freecam move … over 4`)
  if (cams.length) for (const e of await js('gca.film.cams()').catch(() => [])) Object.assign(cams.find((c) => c.name === e.name) ?? {}, { moves: e.moves });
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
  const heldReloads = heldNavigations + (await js('window.__gcaHeld || 0').catch(() => 0)) - held0;
  if (heldReloads) note(`\nlanding the game was updated during the take: page reload held, filmed as loaded`);
  return { ready, version, build, served, url, total, prerollFrames, heldFrames: held, prerollRealS, shotRealS, cams, clock0, mark, gameSeconds, stills, frames, tStart, logData, audio, hasLog, hasAudio, heldReloads, pageErrors: pageErrors.slice() };
}
/** The first endpoint version with extra film cameras (`cams add`, gca.film.cams / shots). */
const MIN_CAMS_VERSION = 1258;
/** The most game seconds of `wait loaded` that get sound (cut from the .wav anyway). */
const HOLD_SOUND_S = 40;
/** --fast-preroll: the end of the preroll that is played drawn, at the usual pace (game seconds). */
const FAST_TAIL_S = 1;

/** FR-0027: what ended differently than in the rehearsal (`like` = its .events.json). null = nothing to compare. */
function compareOutcome(like, now) {
  let was;
  try {
    was = JSON.parse(readFileSync(like, 'utf8')).outcome;
  } catch (e) {
    return { like, result: 'unknown', differences: ['cannot read it: ' + e.message] };
  }
  if (!was || !now) return { like, result: 'unknown', differences: [!was ? 'the rehearsal has no outcome (recorded before recorder 8)' : 'this game build has no outcome'] };
  const differences = [];
  if (was.seed !== now.seed) differences.push(`seed ${was.seed} then, ${now.seed} now`);
  const things = (kind, share, text) => {
    const key = (x) => `${x.name} at ${x.x} ${x.z}`;
    const a = new Map((was[kind] || []).map((x) => [key(x), x])), b = new Map((now[kind] || []).map((x) => [key(x), x]));
    for (const k of new Set([...a.keys(), ...b.keys()])) {
      const p = a.get(k), q = b.get(k);
      // up to 5 % of its floors / pieces more or less looks the same
      if (Math.abs((p ? share(p) : 0) - (q ? share(q) : 0)) > 0.05 || (p?.down === true) !== (q?.down === true)) differences.push(`${k}: ${p ? text(p) : 'whole'} then, ${q ? text(q) : 'whole'} now`);
    }
  };
  things('buildings', (x) => x.floors / x.of, (x) => (x.down ? 'down' : `${x.floors} of ${x.of} floors gone`));
  things('structures', (x) => x.down / x.of, (x) => `${x.down} of ${x.of} pieces down`);
  const va = was.vehicles || [], vb = now.vehicles || [];
  if (va.length !== vb.length) differences.push(`${va.length} spawned vehicles then, ${vb.length} now`);
  else va.forEach((x, i) => {
    const y = vb[i];
    if (x.id !== y.id || x.paint !== y.paint || x.wrecked !== y.wrecked) differences.push(`vehicle ${i + 1}: ${x.id} ${x.paint}${x.wrecked ? ' wrecked' : ''} then, ${y.id} ${y.paint}${y.wrecked ? ' wrecked' : ''} now`);
  });
  return { like, result: differences.length ? 'different' : 'same', differences };
}

/** Write everything a take leaves behind. Returns its result object. */
function finishTake(t, c) {
  const { fps, seconds, preroll, seed, scene, dry, missing, flag, W, H, out, sheetFile, eventsFile, wavFile, sfxFile, logFile } = t;
  const { version, build, served, url, total, prerollFrames, clock0, mark, gameSeconds, stills, frames, tStart, logData, audio, hasLog, hasAudio, heldReloads, pageErrors } = c;
  const cams = c.cams || [];
  const stem = out.replace(/\.mp4$/i, '');
  // contact sheet: 16 frames across the shot (one per camera)
  const makeSheet = (list, file, label) => {
    if (flag('no-sheet') || ff.status !== 0 || !list.length) return;
    const sheetDir = mkdtempSync(join(tmpdir(), 'gca-film-sheet-'));
    list.forEach((s, k) => copyFileSync(s.file, join(sheetDir, `s${String(k).padStart(2, '0')}.jpg`)));
    const tw = Math.round(Math.min(W, 1920) / 4 / 2) * 2;
    const r = spawnSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', join(sheetDir, 's%02d.jpg'), '-vf', `scale=${tw}:-2,tile=4x4`, '-frames:v', '1', '-q:v', '3', file], { encoding: 'utf8' });
    rmSync(sheetDir, { recursive: true, force: true });
    if (r.status === 0) note(`\nsheet   ${file}${label ? ` (camera ${label})` : ''}\n        tiles left→right, top→bottom at t = ${list.map((s) => s.t.toFixed(1)).join(', ')} s`);
    else note(`\nsheet   ${label ? `camera ${label}: ` : ''}failed: ` + r.stderr);
  };
  const encode = (dir, file) => spawnSync('ffmpeg', ['-y', '-loglevel', 'error', '-framerate', String(fps), '-i', join(dir, 'f%05d.jpg'), '-c:v', 'libx264', '-preset', 'slow', '-crf', '17', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', file], { encoding: 'utf8' });
  const tEnc = Date.now();
  makeSheet(stills, sheetFile, cams.length ? 'main' : '');
  for (const k of cams) {
    k.sheetFile = `${stem}-${k.name}.sheet.jpg`;
    k.out = `${stem}-${k.name}.mp4`;
    makeSheet(k.stills, k.sheetFile, k.name);
  }
  if (!dry) {
    const r = encode(frames, out);
    if (r.status !== 0 || !existsSync(out)) throw new Error('ffmpeg failed: ' + (r.stderr || r.error));
    for (const k of cams) {
      // a camera that never drew has no frames: its video is reported missing, the others are kept
      const rk = k.last ? encode(k.dir, k.out) : { status: 1, stderr: 'no frames' };
      if (rk.status !== 0 || !existsSync(k.out)) missing['video-' + k.name] = 'ffmpeg failed: ' + String(rk.stderr || rk.error).trim().split('\n')[0];
    }
  }
  const encodeRealS = Math.round((Date.now() - tEnc) / 100) / 10;
  if (flag('keep-frames')) note(`frames  kept in ${frames}`);
  else rmSync(frames, { recursive: true, force: true });
  t.framesDir = null;
  // ── events.json ──
  const written = { video: null, events: null, audio: null, sfx: null, sheet: null, log: null };
  const repeat = t.like ? compareOutcome(t.like, logData?.outcome) : null;
  if (repeat) note(`\nrepeat  ${repeat.result} as ${repeat.like}${repeat.differences.map((d) => '\n        ' + d).join('')}`);
  const inFrame = (name) => (logData?.events || []).filter((e) => (name === 'main' ? e.where?.screen : e.where?.cams?.[name])).length;
  const cameraList = () => [
    { name: 'main', spec: "the scene's own camera", video: dry ? null : basename(out), sheet: existsSync(sheetFile) ? basename(sheetFile) : null, eventsInFrame: inFrame('main') },
    ...cams.map((k) => ({
      name: k.name, kind: k.kind, spec: k.spec, moves: k.moves || [], video: !dry && existsSync(k.out) ? basename(k.out) : null, sheet: existsSync(k.sheetFile) ? basename(k.sheetFile) : null,
      eventsInFrame: inFrame(k.name), repeatedFrames: k.repeated || 0,
    })),
  ];
  if (logData) {
    const doc = {
      recorder: RECORDER_VERSION, endpointVersion: version, servedVersion: served, heldReloads, retakes: t.retakes, build, url, quality, fps, size: `${W}x${H}`, width: W, height: H,
      seconds, gameSeconds, preroll, prerollFrames, heldFrames: c.heldFrames, fastPreroll: t.fastPreroll, prerollRealSeconds: c.prerollRealS, shotRealSeconds: c.shotRealS, encodeRealSeconds: encodeRealS, start: c.ready, batch: batch ? { shot: takes.indexOf(t) + 1, of: takes.length } : null, frames: total, dry, seed, scene,
      shotStart: mark ? { gameT: round3(mark.gameT), clock: round3(clock0) } : null,
      sizeUnit: 'm (about the radius of what you see: fireball, bolt glow, torn part, debris spread)',
      commands: logData.commands || [],
      // soundT: its first sound in the .wav (s) = the frame's time (the game's crack / cinematic layer is immediate);
      // boomT: the main boom after the speed-of-sound delay (dist / 343 m/s; = soundT with --sound-sync)
      events: (logData.events || []).map((e) => ({ ...e, soundT: e.t, boomT: round3(e.t + (flag('sound-sync') || typeof e.dist !== 'number' ? 0 : e.dist / 343)) })),
      biggest: logData.biggest || null,
      peak: logData.peak || null,
      subjects: logData.subjects || [],
      targets: logData.targets || [], // FR-0018: bombs per target, counted from the explosion events
      flags: logData.flags || [],
      counts: logData.counts || {},
      outcome: logData.outcome || null, // FR-0027: what is broken at the end
      // v9: one entry per filmed camera ("main" = the scene's own; events[].where.screen is its frame, where.cams.<name> the others')
      cameras: cams.length ? cameraList() : null,
      repeat,
      prerollEvents: logData.prerollEvents || [],
      audio: audio ? { file: basename(wavFile), sfx: basename(sfxFile), sampleRate: 48000, channels: 2, bits: 16, seconds: audio.seconds, peak: audio.peak, sfxPeak: audio.sfxPeak, music: flag('music'), voices: flag('voices'), alarms: flag('alarms'), carAlarms: audio.alarms ?? null, soundSync: flag('sound-sync') } : null,
      pageErrors,
    };
    writeFileSync(eventsFile, JSON.stringify(doc, null, 1) + '\n');
    written.events = eventsFile;
    const ev = doc.events;
    note(`\nevents  ${eventsFile}\n        ${ev.length} events · ${Object.entries(doc.counts).map(([k, v]) => `${k} ${v}`).join(' · ') || 'none'}` +
      (doc.biggest ? `\n        biggest: ${doc.biggest.type} at frame ${doc.biggest.frame} (${doc.biggest.t} s), size ${doc.biggest.size}` : '') +
      (doc.targets.length ? `\n        bombs: ${doc.targets.map((b) => `${b.id} (${b.kind}) ${b.landed} of ${b.asked}${b.preroll ? `, ${b.preroll} before frame 0` : ''}`).join(' · ')}` : '') +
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
  for (const k of cams) if (!dry && existsSync(k.out)) note(`video   ${k.out} (${(statSync(k.out).size / 1e6).toFixed(1)} MB, camera ${k.name}: ${k.spec}${logData ? `, ${inFrame(k.name)} of ${(logData.events || []).length} events in its frame` : ''})`);
  note(`\ntime    shot ${c.shotRealS} s for ${total} ticks × ${cams.length + 1} camera${cams.length ? 's' : ''} · sheets + encoding ${encodeRealS} s`);
  if (Object.keys(missing).length) note(`\nmissing ${Object.entries(missing).map(([k, v]) => `${k}: ${v}`).join('\n        ')}`);
  writeFileSync(logFile, t.log.join('\n') + '\n');
  console.log(`log     ${logFile}`);
  written.log = logFile;
  if (!dry && existsSync(out)) written.video = out;
  if (existsSync(sheetFile) && !flag('no-sheet')) written.sheet = sheetFile;
  // v9: what each extra camera left behind
  const cameras = cams.length ? Object.fromEntries(cams.map((k) => [k.name, { video: !dry && existsSync(k.out) ? k.out : null, sheet: existsSync(k.sheetFile) && !flag('no-sheet') ? k.sheetFile : null }])) : undefined;
  // requested = the MP4 (not --dry) of every camera, the log, and what this build supports (events; sound unless --no-audio)
  const need = [!dry && !written.video && 'video', hasLog && !written.events && 'events', t.wantAudio && hasAudio && !written.audio && 'audio', ...cams.map((k) => !dry && !existsSync(k.out) && 'video-' + k.name)].filter(Boolean);
  for (const k of need) missing[k] ??= 'not written';
  t.code = need.length ? 3 : 0;
  return { ok: need.length === 0, ...written, cameras, repeat: repeat ? repeat.result : undefined, missing: Object.keys(missing).length ? missing : undefined };
}

async function closeBrowser() {
  try {
    await cdp?.send('Browser.close', {}, undefined, 5000);
  } catch {
    /* killed below */
  }
  cleanup();
  page = null;
  hold = pageLost = false;
  heldNavigations = 0;
}

/** A take that ended without its files: keep the log, say why. */
function giveUp(t, e) {
  const stop = e instanceof StrictStop;
  if (t.framesDir && !flag('keep-frames')) rmSync(t.framesDir, { recursive: true, force: true });
  t.framesDir = null;
  if (t.log.length) {
    try {
      writeFileSync(t.logFile, t.log.join('\n') + (stop ? '\n\nSTOPPED (--strict): ' + e.message : '\n\nFAILED: ' + (e?.stack || e)) + '\n');
    } catch {
      /* no log */
    }
  }
  console.error('[film] ' + String(e?.message || e));
  t.code = stop ? 2 : 1;
  t.result = failed(e?.message || e, t);
}

/** Films every take. One whose page was lost all the same starts over at once instead of failing. */
async function film() {
  ff = spawnSync('ffmpeg', ['-version'], { encoding: 'utf8' });
  if (ff.status !== 0 && takes.some((t) => !t.dry)) fail('ffmpeg not found on PATH (needed to assemble the MP4). Windows: winget install Gyan.FFmpeg');
  for (const t of takes) mkdirSync(dirname(t.out), { recursive: true });
  for (let k = 0; k < takes.length; k++) {
    const t = (T = takes[k]);
    const last = k === takes.length - 1;
    try {
      if (!page) await openBrowser();
      else await letOthersIn();
      const c = await captureTake(t);
      if (last) await closeBrowser(); // the machine is free for ffmpeg, the slot for the next run
      t.result = finishTake(t, c);
    } catch (e) {
      // the evaluate that was running can fail a moment before the browser reports the navigation
      if (hold && /context was destroyed|Cannot find context|navigated or closed|gca is not defined/.test(String(e?.message))) pageLost = true;
      const lost = pageLost;
      const gone = /browser closed the connection|browser did not start|browser exited|could not connect|timed out after/.test(String(e?.message));
      if (page) page.loaded = false; // whatever the take left behind: the next one gets a fresh page
      if (lost && t.retakes < MAX_RETAKES) {
        t.retakes++;
        await closeBrowser();
        if (t.framesDir) rmSync(t.framesDir, { recursive: true, force: true });
        t.framesDir = null;
        t.log.length = 0;
        for (const m of Object.keys(t.missing)) delete t.missing[m];
        note(`retake  ${t.retakes}/${MAX_RETAKES}: the page was reloaded during the take, starting over`);
        k--;
        continue;
      }
      if (last || lost || gone || !page) await closeBrowser();
      giveUp(t, e);
    }
    if (batch) result({ take: k + 1, of: takes.length, name: t.name, ...t.result });
  }
}

film().then(
  () => {
    if (!batch) result(takes[0].result);
    else result({ ok: takes.every((t) => t.result.ok), takes: takes.map((t) => ({ name: t.name, code: t.code, ...t.result })) });
    const codes = takes.map((t) => t.code);
    if (!batch && takes[0].result.video && !takes[0].dry && !flag('no-open')) {
      const opener = process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
      spawn(opener, [takes[0].out], { detached: true, stdio: 'ignore' }).unref();
    }
    process.exit([1, 2, 3].find((c) => codes.includes(c)) ?? 0);
  },
  (e) => {
    cleanup();
    fail(String(e?.message || e));
  },
);
