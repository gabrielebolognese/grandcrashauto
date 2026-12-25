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
 *   --serve <dir | .zip>  film a static build of the game with no dev server and no internet: the recorder serves the
 *                         folder (or the zip, straight from the file) on 127.0.0.1 for the run. The folder = dist/ of
 *                         "npm run build"; the zip = "node scripts/film-pack.mjs" in the game repo (it carries this
 *                         recorder and the cloud setup script too). --serve-port N = that exact port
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
 *   --gpu auto            how WebGL reaches the graphics card: auto (default: d3d11 on Windows, metal on a Mac, on Linux
 *                         vulkan, anglevk, egl in turn: the first that draws on the GPU, remembered for the next run)
 *                         | vulkan | anglevk | egl | gl (needs a display) | d3d11 | metal | default
 *                         | software (film on the CPU all the same)
 *   --gpu-check           no take: starts the browser in every mode of this machine and prints each WebGL renderer.
 *                         Exit 0 = one of them draws on the GPU (last line: JSON with the mode the takes will use)
 *   --no-sandbox          Chrome without its sandbox (always when the recorder runs as root on Linux: Kaggle, Colab)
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
 * FASTER TAKES (recorder v10, game endpoint v1260+, all of it from v1261; nothing to add to the command line): the frame loop runs in the page, a
 * frame is read back from the GPU while the next one is simulated, raw frames go straight into ffmpeg while the shot still
 * runs (no image files, no encode afterwards), a --dry rehearsal draws only the 16 pictures of its contact sheet, and real
 * time is given to loading only while something loads. Same steps, same events, same sound as before.
 *   --keep [minutes]      leave the loaded game open for the next run of this recorder (same --url and --quality): that run
 *                         starts with a world reset (seconds) instead of a page load (minutes). The page closes by itself
 *                         after that many idle minutes (default 15) · --keep-stop closes it now
 *   --classic             the old frame loop (a JPEG per frame through DevTools, image files, encode at the end). The
 *                         recorder falls back to it by itself on an older game build or when the fast loop fails
 *   --preset veryfast     x264 preset of the MP4, CRF 17 either way (default: veryfast in the fast loop, where the encoder
 *                         shares the machine with the game: a third of the CPU of "slow" for a 5 % bigger file; slow in
 *                         the classic loop)
 * Every take's .txt ends with "time": where its real seconds went (events.json "timing").
 * Recorder v11: a kept browser that is slow to answer while it loads a page is in use, not dead (its idle watchdog looks at
 * the process, not at one unanswered call), and a browser or page that dies during a take is noticed at once: the take
 * starts over in a new browser (2 times at most) instead of waiting out --load-timeout.
 * FILM ON A CLOUD GPU (recorder v12: Linux, NVIDIA, no display; Kaggle T4, Colab T4 / L4): "bash film-cloud-setup.sh" once per
 * machine (Chrome, ffmpeg, fonts, Node 22, the NVIDIA Vulkan / EGL loader files, then --gpu-check), then
 *   gca-film --serve gca-film-kit.zip --vertical --fast-preroll --strict --seed 7 --out-dir takes --batch s1.scene s2.scene
 * Every run starts with a check: the WebGL renderer is printed ("gpu" in the .txt and in events.json), and a browser that
 * draws in software (SwiftShader, llvmpipe) stops the run with exit 1 before anything loads, on every OS.
 * FFMPEG_PATH = the ffmpeg to use when it is not the one on PATH.
 * RECORD ONCE, RENDER ANY CAMERA LATER (recorder v13, game endpoint v1264+):
 *   --tape                also write <name>.replay next to the take: the world as it was drawn, once per simulation tick
 *                         (every object, particle, light and the sky; 1/30 s at any --fps). Works with --dry: a 10 fps
 *                         rehearsal records the same ticks as a 30 fps take. Record with the --quality of the final video
 *   --replay <file>       render a .replay again WITHOUT simulating: the same run to the last shard, from any cameras, at
 *                         any --fps / --size / --quality. No --scene needed, no preroll, no seed. Cameras:
 *     --cam "<camera>"      the main video (default: main = the take's own camera as it was recorded)
 *     --cams "low: at 7 -1868 up 9 look 5 -1790 fov 48; ride: track side dist 8 up 2; hood"
 *                           more videos, <name>-<cam>.mp4 each. <camera> = main · a camera the take had (its name) ·
 *                           at X Z up H look X Z up H | look me [to X Z up H over S from T] · track side|behind|front|left
 *                           dist D up H · orbit dist D up H spin S · chase · hood, each with fov F / roll D.
 *                           A --scene with "cams add <name> <camera>" lines names the same cameras ("freecam …" = main)
 *     --start S             begin S seconds into the tape · --seconds N (default: to its end)
 *     --slow [X]            (v14) SLOW MOTION: the tape plays at X × (0.02–4; default 0.2 = five times slower, drawn between its
 *                           ticks, so it stays smooth at any --fps). The whole render, or only a part of the tape:
 *                           --slow-from S --slow-to S (tape seconds; the speed eases in and out over --slow-ease 0.25 s):
 *                           full speed up to the blast, slow through it, full speed again. --seconds = the video's
 *                           length (default: to the end of the tape). The cameras keep the film's clock (an orbit
 *                           circles on through the slow motion). Events land on their new frames (each keeps `tapeT`),
 *                           the take's sound is slowed with the picture (deeper, like film slow motion)
 *     --smooth rigid|off    (v14) what is drawn between two ticks: default everything that moves (bodies, crowds, lamps,
 *                           cameras, shader clocks, particles and trails) · rigid = no particle places · off = each
 *                           tick exactly as recorded
 *                         Outputs like a take: MP4 + contact sheet per camera, .txt, .events.json (the take's events on
 *                         the new frames, their place in every new camera), the take's .wav / .sfx.wav copied.
 * CUE SOUNDS (recorder v15, game endpoint v1269+; nothing to add to the command line): in the .wav every fire_start has an ignition
 *   whoomph and every part_torn_off a metal tear ON its frame, mixed for the film camera. Those events carry "cue" in
 *   events.json; audio.cueSync = this recorder's measurement of the finished .wav (events that stand alone: how many have
 *   their sound within 2 frames; "off" lists the others and should be empty).
 * Last stdout line: one JSON object {"ok", "video", "events", "audio", "sfx", "sheet", "log", "cameras", "tape", "missing", "error", "took"}.
 * With --batch each shot prints its object (plus "take", "of", "name") when it is done; the last line is {"ok", "takes": [...]}.
 * Exit codes: 0 = every requested file written · 1 = setup / browser / game failure · 2 = --strict stopped the take ·
 * 3 = the take ran but a requested output is missing (see "missing").
 * Docs: docs/FILMING.md in the game repo (https://grandcrashauto.netlify.app/endpoint.md § 10).
 * A take survives a new game version landing on the dev server: once the game is loaded, page reloads are held until the
 * film is done (it films the version it loaded). Should the page be lost anyway, the take starts over by itself (twice at most).
 * One headless Chrome at a time on this machine: runs queue on the same lock files as the game's own smoke tests.
 */
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, copyFileSync, createReadStream, createWriteStream, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync, writeSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { createGunzip, createGzip, inflateRawSync } from 'node:zlib';
import { basename, dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const RECORDER_VERSION = 15;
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
/** (let: --serve sets it to its own local server once that listens) */
let base = (() => {
  const u = opt('url') ?? (flag('local') ? 'http://localhost:5999/' : 'https://grandcrashauto.netlify.app/');
  return u.includes('://') ? u : 'https://' + u;
})();
/** v12: the ffmpeg to run (FFMPEG_PATH when the one on PATH is not the right one: no libx264, an old build). */
const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const batch = flag('batch');
/** v10: --keep [minutes] = the loaded page stays open for the next run (0 = off). */
const keepMin = flag('keep') ? Math.max(1, Number(opt('keep', 15)) || 15) : 0;
/** Not a take: --keep-stop (close the kept page) or the kept page's own idle watchdog. */
const service = flag('keep-stop') || flag('gpu-check') || args[0] === '--kept-watchdog';
const tmr = () => {
  const t0 = Date.now();
  return () => (Date.now() - t0) / 1000;
};
const r1 = (v) => Math.round(v * 10) / 10;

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
  // v13: a replay renders a recorded take: its scene is optional (camera lines only)
  const replay = o('replay') ? resolve(o('replay')) : null;
  if (!scene && !replay) fail(`the scene ${defName ? `"${defName}" ` : ''}is empty`);
  const dry = f('dry');
  const fps = Number(o('fps', dry ? 15 : 30));
  const seconds = Number(o('seconds', replay ? 0 : 15));
  const preroll = Number(o('preroll', 0.6));
  const seedArg = o('seed');
  const sizeArg = f('vertical') ? '1080x1920' : f('square') ? '1080x1080' : o('size', '1920x1080');
  let [W, H] = sizeArg.split('x').map(Number);
  if (dry) {
    const k = Math.min(1, 960 / Math.max(W, H)); // rehearsals render small: same framing, much faster
    W = Math.round((W * k) / 2) * 2;
    H = Math.round((H * k) / 2) * 2;
  }
  if (!(W > 0 && H > 0 && fps > 0 && (seconds > 0 || (replay && seconds === 0)) && preroll >= 0)) fail(`bad --size / --fps / --seconds / --preroll${defName ? ` for "${defName}"` : ''}`);
  W -= W % 2;
  H -= H % 2;
  const name = (reader(own, src.own, batch ? [] : args).opt('name') || defName || (replay ? basename(replay).replace(/\.replay$/i, '') + '-replay' : dry ? 'rehearsal' : 'scene')).replace(/[^\w.-]+/g, '-');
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
    classic: f('classic'), preset: o('preset', ''), fellBack: '',
    logEvery: Number(o('log-every', dry ? 0.5 : 1)),
    out: batch ? stem + '.mp4' : out,
    logFile: stem + '.txt', sheetFile: stem + '.sheet.jpg', eventsFile: stem + '.events.json', wavFile: stem + '.wav', sfxFile: stem + '.sfx.wav',
    // v13: --tape writes <name>.replay · --replay <file> renders one (cameras: --cam, --cams, the scene's "cams add" lines)
    tape: (f('tape') || f('record')) && !replay, tapeFile: stem + '.replay', tapeOut: null,
    replay, start: Math.max(0, Number(o('start', 0)) || 0), camArg: o('cam', ''), camsArg: o('cams', ''),
    // v14: --slow X [--slow-from S --slow-to S --slow-ease E] = a replay in slow motion / with a time ramp · --smooth rigid|off
    slow: replay ? slowOf(o, f) : null, smooth: replay ? String(o('smooth', '')).toLowerCase() : '',
    log: [], missing: {}, framesDir: null, retakes: 0, result: null, code: 0,
  };
}

/** v14: --slow X [--slow-from S] [--slow-to S] [--slow-ease E] → { x, from, to, ease } (tape seconds), null = full speed. */
function slowOf(o, f) {
  if (!f('slow')) return null;
  // (--slow alone = 0.2 ×)
  const raw = o('slow', '0.2');
  let x = Number(raw);
  if (!(x > 0)) fail(`bad --slow "${raw}" (a speed: 0.2 = five times slower, 0.02–4)`);
  x = Math.min(4, Math.max(0.02, x));
  const from = o('slow-from') !== undefined ? Math.max(0, Number(o('slow-from')) || 0) : null;
  const to = o('slow-to') !== undefined ? Number(o('slow-to')) : null;
  if (to !== null && !(to > (from ?? 0))) fail('bad --slow-to (a tape second after --slow-from)');
  const ease = from === null && to === null ? 0 : Math.max(0, Number(o('slow-ease', 0.25)) || 0);
  return Math.abs(x - 1) < 1e-6 ? null : { x, from, to, ease };
}

/** v14: the tape's speed at tape second tt under a --slow (1 outside its part, eased at both ends). */
function slowAt(sl, tt) {
  if (!sl) return 1;
  const step = (u) => (u <= 0 ? 0 : u >= 1 ? 1 : u * u * (3 - 2 * u));
  let w = 1;
  if (sl.from !== null) w *= sl.ease > 0 ? step((tt - (sl.from - sl.ease)) / sl.ease) : tt >= sl.from ? 1 : 0;
  if (sl.to !== null) w *= sl.ease > 0 ? 1 - step((tt - sl.to) / sl.ease) : tt < sl.to ? 1 : 0;
  return Math.exp(Math.log(sl.x) * w);
}

/** v14: the tape second of every film frame of a slowed render: `n` frames, or (n = 0) up to the end of the tape. */
function slowTimes(sl, start, fps, n, end) {
  const times = [];
  let tt = start;
  const cap = n > 0 ? n : 60 * 60 * fps;
  while (times.length < cap) {
    if (n <= 0 && tt >= end - 1e-6 && times.length) break;
    times.push(Math.round(tt * 1e6) / 1e6);
    const s1 = slowAt(sl, tt);
    tt += slowAt(sl, tt + s1 / (2 * fps)) / fps;
  }
  return times;
}

/** v14: tape second x → the film second that shows it (times = slowTimes). */
function slowOut(times, fps, x) {
  const n = times.length;
  if (n < 2) return 0;
  if (x <= times[0]) return 0;
  if (x >= times[n - 1]) return (n - 1 + (x - times[n - 1]) / Math.max(1e-6, times[n - 1] - times[n - 2])) / fps;
  let lo = 0, hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (times[mid] <= x) lo = mid;
    else hi = mid;
  }
  return (lo + (x - times[lo]) / Math.max(1e-9, times[hi] - times[lo])) / fps;
}

/**
 * v14: the take's sound for a render with its own timing: `from` cut and slowed like the picture into `to` (ffmpeg:
 * one piece per stretch of equal speed, played at that rate, so slow motion sounds deeper). → null or why it failed.
 */
function slowSound(from, to, times, fps, seconds) {
  let sr = 48000, codec = 'pcm_s16le';
  try {
    const h = Buffer.alloc(44);
    const fd = openSync(from, 'r');
    readSync(fd, h, 0, 44, 0);
    closeSync(fd);
    if (h.toString('latin1', 0, 4) === 'RIFF' && h.toString('latin1', 12, 16) === 'fmt ') {
      sr = h.readUInt32LE(24) || sr;
      const fmt = h.readUInt16LE(20), bits = h.readUInt16LE(34);
      codec = fmt === 3 ? (bits === 64 ? 'pcm_f64le' : 'pcm_f32le') : bits === 24 ? 'pcm_s24le' : bits === 32 ? 'pcm_s32le' : 'pcm_s16le';
    }
  } catch {
    /* an unusual header: ffmpeg's defaults */
  }
  // stretches of (nearly) one speed: 4 % steps are not heard as steps
  const segs = [];
  for (let i = 0; i < times.length; i++) {
    const b = i + 1 < times.length ? times[i + 1] : times[i] + (i > 0 ? times[i] - times[i - 1] : 1 / fps);
    const sp = Math.max(0.01, (b - times[i]) * fps);
    const q = Math.round(Math.log(sp) / 0.04);
    const last = segs[segs.length - 1];
    if (last && last.q === q) last.b = b;
    else segs.push({ a: times[i], b, q });
  }
  if (segs.length > 400) return 'too many speed changes for the sound';
  let i0 = 0;
  const chain = [];
  segs.forEach((g, k) => {
    // the piece's true speed: its tape seconds over the film seconds it fills
    let i1 = i0;
    while (i1 < times.length && times[i1] < g.b - 1e-9) i1++;
    const filmS = Math.max(1, i1 - i0) / fps;
    i0 = i1;
    const sp = (g.b - g.a) / filmS;
    const rate = Math.max(1000, Math.round(sr * sp));
    chain.push(`[0:a]atrim=start=${g.a.toFixed(6)}:end=${g.b.toFixed(6)},asetpts=PTS-STARTPTS${Math.abs(sp - 1) > 0.002 ? `,asetrate=${rate},aresample=${sr}` : ''}[s${k}]`);
  });
  const tail = `apad=whole_dur=${seconds.toFixed(6)},atrim=end=${seconds.toFixed(6)}[out]`;
  const graph = segs.length === 1 ? chain[0].replace(/\[s0\]$/, ',' + tail) : `${chain.join(';')};${segs.map((_, k) => `[s${k}]`).join('')}concat=n=${segs.length}:v=0:a=1,${tail}`;
  const tmp = to + '.part.wav';
  const r = spawnSync(FFMPEG, ['-y', '-loglevel', 'error', '-i', from, '-filter_complex', graph, '-map', '[out]', '-c:a', codec, '-ar', String(sr), tmp], { encoding: 'utf8' });
  if (r.status !== 0 || !existsSync(tmp)) {
    try {
      unlinkSync(tmp);
    } catch {
      /* nothing was written */
    }
    return (r.stderr || '').trim().split('\n')[0] || 'ffmpeg failed';
  }
  renameSync(tmp, to);
  return null;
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
if (service) {
  /* no scene */
} else if (batch) {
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
  const text = opt('scene') ?? (opt('scene-file') ? readText(resolve(opt('scene-file'))) : opt('replay') ? '' : null);
  if (!text && !opt('replay')) fail('missing --scene "<commands>" (or --scene-file). Example: --scene "night; fly jumbo agl 9; wait 3.5; pitch up 1.6; wait 1.6; split"');
  takes.push(makeTake(text, [], null));
}
/** --strict: stop the take, keep only the .txt (with the error), exit 2. */
class StrictStop extends Error {}
/** v10: the fast frame loop failed (a frame not read / not delivered): the take is filmed again the classic way. */
class FastFail extends Error {}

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

/**
 * v15 (FR-0034): are the cue sounds where their events are? Measured in the finished .wav the way an editor's onset
 * check does it: the loudness every 5 ms (RMS of the mono mix, smoothed over 3 hops), and around each cued event
 * (`cue`: a fire start's whoomph, a torn part's metal tear) the steepest rise within ± 0.3 s. Only events ALONE in
 * that window count (another event's sound would be measured instead). null = nothing rose there (< 2 % of the loudest hop).
 */
function cueSync(wav, events, fps) {
  if (!wav || wav.length < 44 + 4800 || wav.toString('latin1', 0, 4) !== 'RIFF') return null;
  const ch = wav.readUInt16LE(22) || 2, sr = wav.readUInt32LE(24) || 48000;
  const pcm = new Int16Array(wav.buffer.slice(wav.byteOffset + 44, wav.byteOffset + 44 + Math.floor((wav.length - 44) / (2 * ch)) * 2 * ch));
  const HOP = 0.005, hop = Math.round(sr * HOP), hops = Math.floor(pcm.length / ch / hop);
  if (hops < 4) return null;
  const raw = new Float64Array(hops);
  for (let h = 0, o = 0; h < hops; h++) {
    let sum = 0;
    for (let i = 0; i < hop; i++) {
      let m = 0;
      for (let c = 0; c < ch; c++) m += pcm[o++];
      m /= ch * 32768;
      sum += m * m;
    }
    raw[h] = Math.sqrt(sum / hop);
  }
  const env = new Float64Array(hops);
  let max = 0;
  for (let h = 0; h < hops; h++) {
    env[h] = ((h > 0 ? raw[h - 1] : 0) + raw[h] + (h + 1 < hops ? raw[h + 1] : 0)) / 3;
    if (env[h] > max) max = env[h];
  }
  const onset = (t) => {
    const i0 = Math.max(1, Math.floor((t - 0.3) / HOP)), i1 = Math.min(hops - 1, Math.floor((t + 0.3) / HOP));
    let k = -1, best = 0;
    for (let i = i0; i < i1; i++) {
      const d = env[i] - env[i - 1];
      if (d > best) {
        best = d;
        k = i;
      }
    }
    return k < 0 || best < 0.02 * (max + 1e-9) ? null : k * HOP;
  };
  const tol = 2 / fps + HOP;
  const cued = events.filter((e) => e.cue);
  const alone = cued.filter((e) => !events.some((o) => o !== e && Math.abs(o.t - e.t) < 0.3));
  const off = [];
  let onFrame = 0, worst = 0;
  for (const e of alone) {
    const on = onset(e.t);
    const d = on === null ? null : round3(on - e.t);
    if (d !== null && Math.abs(d) <= tol) onFrame++;
    else off.push({ frame: e.frame, t: e.t, type: e.type, cue: e.cue, offsetS: d });
    if (d !== null) worst = Math.max(worst, Math.abs(d));
  }
  return { cued: cued.length, ignite: cued.filter((e) => e.cue === 'ignite').length, tear: cued.filter((e) => e.cue === 'tear').length, alone: alone.length, onFrame, toleranceS: round3(tol), worstS: round3(worst), off: off.slice(0, 12) };
}
const SLOTS = Number(process.env.SMOKE_SLOTS || 1);
let lockPath = null;
let lockedAt = 0;
// a long batch keeps its lock fresh: other runs take a lock for dead when its file is 20–40 minutes old
setInterval(() => {
  const now = new Date();
  // (a kept page in use is not idle: its watchdog reads this file's age)
  for (const f of [lockPath, kept ? keptFile() : null]) {
    if (!f) continue;
    try {
      utimesSync(f, now, now);
    } catch {
      /* gone */
    }
  }
}, 20000).unref();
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
  const home = process.env.HOME || '';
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
        : [
            // (film-cloud-setup.sh: the apt package, or Chrome for Testing under /opt/gca-film or ~/.gca-film)
            '/usr/bin/google-chrome-stable', '/usr/bin/google-chrome', '/opt/google/chrome/chrome', '/opt/gca-film/chrome-linux64/chrome',
            join(home, '.gca-film/chrome-linux64/chrome'), '/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium',
          ];
  return list.find((p) => existsSync(p));
}

class Cdp {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.id = 0;
    this.waiting = new Map();
    this.listeners = [];
    /** v11: why no call can be answered any more (the browser is gone, the page crashed). */
    this.dead = null;
  }
  /** Every call that waits, and every later one, fails now with this reason. */
  fail(why) {
    this.dead ??= why;
    for (const w of this.waiting.values()) {
      clearTimeout(w.timer);
      w.rej(new Error(why));
    }
    this.waiting.clear();
  }
  open() {
    return new Promise((res, rej) => {
      this.ws.onopen = () => res();
      this.ws.onerror = () => rej(new Error('could not connect to the browser (DevTools websocket)'));
      this.ws.onclose = () => this.fail('the browser closed the connection');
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
    // (a closed WebSocket swallows what is sent: without this every call would wait for its timeout)
    if (this.dead) return Promise.reject(new Error(this.dead));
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

// ── v10: the kept page (--keep): one loaded game for every run of the recorder on this machine ──
/** The kept browser this run started or took over: { pid, port, profile, … } (null = none: the browser dies with the run). */
let kept = null;
const keptFile = () => {
  let h = 5381;
  for (const c of `${base}|${quality}`) h = ((h * 33) ^ c.charCodeAt(0)) >>> 0;
  return join(tmpdir(), `gca-film-kept-${h.toString(16)}.json`);
};
function readKept(file = keptFile()) {
  try {
    const k = JSON.parse(readFileSync(file, 'utf8'));
    return k && k.pid && k.port ? k : null;
  } catch {
    return null;
  }
}
/**
 * Its DevTools websocket, or null when that browser is gone. v11: a browser whose process lives but does not answer within
 * 3 s (a page loading on a busy machine) is asked again, `tries` times in all.
 */
async function keptAlive(k, tries = 1) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${k.port}/json/version`, { signal: AbortSignal.timeout(3000) });
      const v = r.ok ? await r.json() : null;
      return v && /Chrome|Edg/i.test(String(v.Browser)) && v.webSocketDebuggerUrl ? v.webSocketDebuggerUrl : null;
    } catch {
      /* no answer */
    }
    if (!pidAlive(k.pid)) return null;
    if (i + 1 < tries) await sleep(1500);
  }
  return null;
}
/** Close a kept browser for good (asked to quit; killed only if it is still there after that). Returns whether one was open. */
async function dropKept(k, file = keptFile()) {
  if (!k) return false;
  const ws = await keptAlive(k, 3);
  if (ws) {
    try {
      const c = new Cdp(ws);
      await c.open();
      await c.send('Browser.close', {}, undefined, 5000).catch(() => {});
      c.ws.close();
    } catch {
      /* killed below */
    }
    await sleep(800);
    if (await keptAlive(k)) {
      try {
        process.kill(k.pid);
      } catch {
        /* gone */
      }
    }
  }
  for (const f of [file]) {
    try {
      unlinkSync(f);
    } catch {
      /* gone */
    }
  }
  try {
    rmSync(k.profile, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    /* the browser may still hold a file for a moment: it is in the temp dir */
  }
  return !!ws;
}
/** The kept page's own process (`film.mjs --kept-watchdog <state file>`): closes it when no recorder used it for its minutes. */
async function watchdog(file, pid) {
  for (;;) {
    await sleep(20000);
    const k = readKept(file);
    if (!k) return; // a recorder closed it
    if (pid && k.pid !== pid) return; // another browser has this file now: it came with its own watchdog
    let idle = Infinity;
    try {
      idle = Date.now() - statSync(file).mtimeMs;
    } catch {
      return;
    }
    // v11: gone = its process is gone. A browser that is slow to answer is loading a page for a recorder: one missed
    // answer used to close it in the middle of that run
    if (!pidAlive(k.pid) || idle > (k.ttlMin || 15) * 60000) {
      await dropKept(k, file);
      return;
    }
  }
}

let chrome = null;
let profile = null;
let cdp = null;
function cleanup() {
  if (kept) {
    // the run ends without handing the kept page on (a failure, Ctrl+C): it goes with the run
    try {
      process.kill(kept.pid);
    } catch {
      /* gone */
    }
    try {
      unlinkSync(keptFile());
    } catch {
      /* gone */
    }
    kept = null;
  }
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

// ── v12: the GPU: which ANGLE backend the browser starts with, and the check that WebGL is not drawn in software ──
const NO_BROWSER = 'no Chrome / Edge found — pass --chrome <path to chrome.exe> or set CHROME_PATH (Linux: "bash film-cloud-setup.sh" installs Chrome)';
/** Chrome's switches per mode. */
const GPU_MODES = {
  d3d11: ['--use-angle=d3d11'],
  metal: ['--use-angle=metal'],
  // Linux with no display (Chrome's own recipe for a Colab T4): ANGLE on Vulkan, no window surface (+ the Vulkan feature)
  vulkan: ['--use-angle=vulkan', '--disable-vulkan-surface'],
  // the same for WebGL alone: the browser's own compositing stays off Vulkan (for drivers where the full recipe fails)
  anglevk: ['--use-angle=vulkan'],
  // ANGLE on the driver's own OpenGL ES through EGL (NVIDIA's libEGL needs no X server)
  egl: ['--use-gl=angle', '--use-angle=gl-egl'],
  // ANGLE on desktop OpenGL: only with an X display
  gl: ['--use-gl=angle', '--use-angle=gl'],
  default: [],
  software: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
};
/** Renderer names that mean "the CPU draws this". */
const SOFTWARE_GL = /swiftshader|llvmpipe|lavapipe|softpipe|swrast|software|basic render/i;
const gpuAsk = String(opt('gpu', process.env.GCA_FILM_GPU || 'auto')).toLowerCase();
if (gpuAsk !== 'auto' && !GPU_MODES[gpuAsk]) fail(`--gpu ${gpuAsk}: unknown mode (auto | ${Object.keys(GPU_MODES).join(' | ')})`);
/** The modes of this OS, best first. */
const gpuModes = () =>
  process.platform === 'win32' ? ['d3d11', 'default'] : process.platform === 'darwin' ? ['metal', 'default'] : ['vulkan', 'anglevk', 'egl', ...(process.env.DISPLAY ? ['gl'] : []), 'default'];
/** The mode that drew on the GPU last time on this machine, per browser: the next run starts with it. */
const gpuMemoFile = () => join(tmpdir(), 'gca-film-gpu.json');
function gpuMemo(exe, mode) {
  try {
    if (mode) return writeFileSync(gpuMemoFile(), JSON.stringify({ exe, mode, at: Date.now() }));
    const m = JSON.parse(readFileSync(gpuMemoFile(), 'utf8'));
    return m.exe === exe && GPU_MODES[m.mode] ? m.mode : null;
  } catch {
    return null;
  }
}
/** Linux: root (Kaggle, Colab) and most containers cannot run Chrome's sandbox. */
let noSandbox = flag('no-sandbox') || !!process.env.GCA_FILM_NO_SANDBOX || (process.platform === 'linux' && process.getuid?.() === 0);
/** What this run's browser draws with: { mode, renderer, vendor, version, software, browser } (null = an older kept browser). */
let gpu = null;
/** Why no browser on this machine can film: said once, every later take of the run fails with it at once. */
let gpuError = null;
/** The end of the browser's own stderr (its GPU process says there why a backend failed). */
let browserLog = '';
const gpuLines = () => [...new Set(browserLog.split(/\r?\n/).filter((l) => /gpu|vulkan|egl|angle|gles|opengl|swiftshader|sandbox|display|libGL/i.test(l) && !/dbus|DevTools listening|PersistentCache/i.test(l)).map((l) => l.trim().slice(0, 260)))].slice(-8);
/** Runs in a blank page: the renderer behind a WebGL 2 context. */
const GPU_PROBE = `(() => {
  try {
    const g = document.createElement('canvas').getContext('webgl2');
    if (!g) return { webgl2: false, renderer: '', vendor: '', version: '' };
    const e = g.getExtension('WEBGL_debug_renderer_info');
    const o = { webgl2: true, renderer: String(g.getParameter(e ? e.UNMASKED_RENDERER_WEBGL : g.RENDERER)), vendor: String(g.getParameter(e ? e.UNMASKED_VENDOR_WEBGL : g.VENDOR)), version: String(g.getParameter(g.VERSION)), maxTexture: g.getParameter(g.MAX_TEXTURE_SIZE) };
    const l = g.getExtension('WEBGL_lose_context');
    if (l) l.loseContext();
    return o;
  } catch (err) {
    return { webgl2: false, renderer: '', vendor: '', version: '', error: String(err) };
  }
})()`;

/** Start the browser in one GPU mode: `chrome` + `profile` are set, returns its DevTools websocket (and port). */
async function launchBrowser(exe, mode, detach) {
  profile = mkdtempSync(join(tmpdir(), 'gca-film-profile-'));
  browserLog = '';
  const size = takes[0] ? `${takes[0].W},${takes[0].H}` : '1280,720';
  const flags = [
    '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, `--window-size=${size}`,
    '--hide-scrollbars', '--mute-audio', '--no-first-run', '--no-default-browser-check', '--disable-extensions',
    '--disable-background-networking', '--disable-component-update', '--disable-sync', '--disable-default-apps',
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
    // CalculateNativeWinOcclusion / ApplyNativeOcclusionToCompositor: a locked or sleeping Windows screen must not
    // mark the page occluded (no frames → the render stalls). The last three: the page may POST its frames to the
    // recorder's own port on this machine (v10) from a public site too.
    '--renderer-process-limit=1', '--disable-features=Translate,MediaRouter,OptimizationHints,CalculateNativeWinOcclusion,ApplyNativeOcclusionToCompositor,LocalNetworkAccessChecks,PrivateNetworkAccessSendPreflights,BlockInsecurePrivateNetworkRequests',
    // (Chrome keeps only the LAST --enable-features switch: one list)
    ...(mode === 'vulkan' ? ['--enable-features=Vulkan'] : []),
    '--enable-gpu', '--ignore-gpu-blocklist', ...GPU_MODES[mode],
    // Linux: a container's /dev/shm (64 MB) is too small for the frames of a 1080p page
    ...(process.platform === 'linux' ? ['--disable-dev-shm-usage'] : []),
    ...(noSandbox ? ['--no-sandbox'] : []),
    'about:blank',
  ];
  if (detach) {
    // it outlives this run: no pipe to this process, its DevTools port is read from its profile folder
    chrome = spawn(exe, flags, { stdio: 'ignore', detached: true, windowsHide: true });
    chrome.unref();
    const portFile = join(profile, 'DevToolsActivePort');
    let died = null;
    chrome.on('exit', (code) => (died = code ?? 'killed'));
    chrome.on('error', (e) => (died = `cannot start ${exe}: ${e.message}`));
    for (const t0 = Date.now(); ; ) {
      if (died !== null) throw new Error(`the browser exited (${died})`);
      if (Date.now() - t0 > 30000) throw new Error('the browser did not start within 30 s');
      await sleep(100);
      try {
        const [port, path] = readFileSync(portFile, 'utf8').trim().split(/\r?\n/);
        if (Number(port) > 0 && path) return { wsUrl: `ws://127.0.0.1:${port}${path}`, port: Number(port) };
      } catch {
        /* not written yet */
      }
    }
  }
  const c = (chrome = spawn(exe, flags, { stdio: ['ignore', 'ignore', 'pipe'] }));
  const wsUrl = await new Promise((res, rej) => {
    let found = false;
    const timer = setTimeout(() => rej(new Error('the browser did not start within 30 s')), 30000);
    // (kept draining after the start so the browser never blocks on a full pipe)
    c.stderr.on('data', (d) => {
      if (chrome === c) browserLog = (browserLog + d).slice(-12000);
      if (found) return;
      const m = /DevTools listening on (ws:\/\/\S+)/.exec(browserLog);
      if (m) {
        found = true;
        clearTimeout(timer);
        res(m[1]);
      }
    });
    c.on('error', (e) => rej(new Error(`cannot start the browser ${exe}: ${e.message}`)));
    c.on('exit', (code) => !found && rej(new Error(`the browser exited (${code}): ${browserLog.slice(-1500)}`)));
  });
  return { wsUrl, port: 0 };
}

/** Close a browser this run started and will not use (its GPU mode draws in software). */
async function dropBrowser() {
  try {
    await cdp?.send('Browser.close', {}, undefined, 5000);
  } catch {
    /* killed below */
  }
  if (cdp) {
    cdp.ws.onclose = null;
    try {
      cdp.ws.close();
    } catch {
      /* closed */
    }
  }
  cdp = null;
  const c = chrome;
  chrome = null;
  if (c && c.exitCode === null) {
    await Promise.race([new Promise((r) => c.once('exit', r)), sleep(3000)]);
    try {
      c.kill();
    } catch {
      /* gone */
    }
  }
  if (profile) {
    try {
      rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      /* the browser may still hold a file for a moment: it is in the temp dir */
    }
    profile = null;
  }
}

/**
 * One start in one mode, and what a WebGL 2 context reports there. The browser is left running (`cdp` open) when it
 * started: the caller keeps it or drops it. `error` = it did not start.
 */
async function tryGpuMode(exe, mode, detach) {
  for (;;) {
    try {
      const b = await launchBrowser(exe, mode, detach);
      cdp = new Cdp(b.wsUrl);
      await cdp.open();
      const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
      const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
      let g = null;
      for (let i = 0; i < 2 && !g?.webgl2; i++) {
        if (i) await sleep(800); // the GPU process may just have started again in another backend
        g = (await cdp.send('Runtime.evaluate', { expression: GPU_PROBE, returnByValue: true }, sessionId, 30000)).result?.value ?? { webgl2: false, renderer: '' };
      }
      await cdp.send('Target.closeTarget', { targetId }).catch(() => {});
      const browser = (await cdp.send('Browser.getVersion', {}, undefined, 10000).catch(() => null))?.product ?? '';
      const software = !g.webgl2 || SOFTWARE_GL.test(g.renderer);
      return { mode, webgl2: !!g.webgl2, renderer: g.renderer || '', vendor: g.vendor || '', version: g.version || '', software, browser, port: b.port, log: software ? gpuLines() : undefined };
    } catch (e) {
      const msg = String(e?.message ?? e);
      const log = gpuLines();
      await dropBrowser();
      // Linux without user namespaces (a container, a hardened kernel): Chrome will not start with its sandbox
      if (!noSandbox && process.platform === 'linux' && /sandbox/i.test(msg + browserLog)) {
        noSandbox = true;
        console.error('[film] the browser cannot use its sandbox here: starting it with --no-sandbox');
        continue;
      }
      return { mode, webgl2: false, renderer: '', software: true, error: msg.split('\n')[0].slice(0, 300), log };
    }
  }
}
const gpuRow = (t) => `${t.mode.padEnd(8)} ${t.error ? 'did not start: ' + t.error : !t.webgl2 ? 'no WebGL 2 context' : t.renderer}`;
const GPU_HELP =
  process.platform === 'linux'
    ? 'Linux: "bash film-cloud-setup.sh" installs the NVIDIA Vulkan / EGL loader files Chrome needs; then check "nvidia-smi", "vulkaninfo --summary" and "node film.mjs --gpu-check" (it prints what the browser\'s GPU process said).'
    : 'Check the graphics driver, and that no remote-desktop session or other program took the GPU; "node film.mjs --gpu-check" prints every mode.';

/** v12: a browser whose WebGL is on the graphics card: the asked mode, else this OS's modes in turn. Returns its DevTools port (detached). */
async function startBrowser(exe, detach) {
  if (gpuError) throw new Error(gpuError);
  let modes = gpuAsk === 'auto' ? gpuModes() : [gpuAsk];
  const last = gpuAsk === 'auto' ? gpuMemo(exe) : null;
  if (last && modes.includes(last)) modes = [last, ...modes.filter((m) => m !== last)];
  const tried = [];
  for (const mode of modes) {
    const t = await tryGpuMode(exe, mode, detach);
    tried.push(t);
    if (t.error) continue;
    if (t.webgl2 && (!t.software || mode === 'software')) {
      gpu = { mode, renderer: t.renderer, vendor: t.vendor, version: t.version, software: t.software, browser: t.browser };
      if (gpuAsk === 'auto') gpuMemo(exe, mode);
      console.error(`[film] gpu     ${t.renderer} · mode ${mode}${t.software ? ' · SOFTWARE rendering (asked for with --gpu software)' : ''}${t.browser ? ' · ' + t.browser : ''}`);
      return t.port;
    }
    await dropBrowser();
  }
  // it never started at all: that is not a GPU question
  if (tried.every((t) => t.error)) throw new Error(`${tried[0].error}${browserLog ? '\n' + browserLog.slice(-800) : ''}`);
  const said = tried.flatMap((t) => t.log || []);
  gpuError =
    `WebGL is not on the graphics card: this browser draws in software, a take would need hours instead of minutes (${exe}).\n` +
    tried.map((t) => '  ' + gpuRow(t)).join('\n') +
    (said.length ? '\nthe browser said:\n' + [...new Set(said)].slice(-8).map((l) => '  ' + l).join('\n') : '') +
    `\n${GPU_HELP}\nTo film on the CPU all the same: --gpu software`;
  throw new Error(gpuError);
}

/** --gpu-check: every mode of this machine, what WebGL reports in each, and the one the takes will use. */
async function gpuCheck() {
  const exe = findBrowser();
  if (!exe) fail(NO_BROWSER);
  console.error(`[film] recorder v${RECORDER_VERSION} · GPU check · ${process.platform} ${process.arch} · node ${process.versions.node} · ${exe}`);
  const rows = [];
  for (const mode of gpuAsk === 'auto' ? gpuModes() : [gpuAsk]) {
    const t = await tryGpuMode(exe, mode, false);
    if (!t.error) {
      // what the browser itself says about its GPU process (chrome://gpu, in short)
      const info = await cdp.send('SystemInfo.getInfo', {}, undefined, 15000).catch(() => null);
      if (info?.gpu) {
        t.devices = (info.gpu.devices || []).map((d) => [d.vendorString, d.deviceString, d.driverVersion].filter(Boolean).join(' ').trim() || `${d.vendorId}:${d.deviceId}`);
        const f = info.gpu.featureStatus || {};
        t.features = Object.fromEntries(['gpu_compositing', 'webgl', 'webgl2', 'vulkan', 'webgpu'].filter((k) => f[k]).map((k) => [k, f[k]]));
      }
      t.log = gpuLines();
      await dropBrowser();
    }
    delete t.port;
    t.ok = !t.error && t.webgl2 && !t.software;
    rows.push(t);
    console.log(`${t.ok ? 'GPU     ' : t.error || !t.webgl2 ? 'FAILED  ' : 'SOFTWARE'}  ${gpuRow(t)}${t.browser && rows.length === 1 ? `   (${t.browser})` : ''}`);
    if (t.devices?.length) console.log(`            devices: ${t.devices.join(' | ')}${t.features ? ' · ' + Object.entries(t.features).map(([k, v]) => `${k} ${v}`).join(', ') : ''}`);
    if (!t.ok) for (const l of t.log || []) console.log('            ' + l);
  }
  const best = rows.find((r) => r.ok) ?? null;
  if (best && gpuAsk === 'auto') gpuMemo(exe, best.mode);
  console.log(best ? `the takes will use: --gpu ${best.mode} (found by itself, nothing to pass)` : `no mode draws on the graphics card. ${GPU_HELP}`);
  result({ ok: !!best, gpu: best ? { mode: best.mode, renderer: best.renderer, vendor: best.vendor, browser: best.browser } : null, modes: rows, chrome: exe, platform: process.platform, recorder: RECORDER_VERSION });
  return best ? 0 : 1;
}

async function openBrowser() {
  const exe = findBrowser();
  if (!exe) throw new Error(NO_BROWSER);
  await acquireSlot();
  const started = tmr();
  // v10 (--keep): the browser an earlier run left open, with the game loaded
  let wsUrl = null;
  let was = keepMin ? readKept() : null;
  if (was) {
    wsUrl = await keptAlive(was, 3);
    if (!wsUrl) {
      await dropKept(was);
      was = null;
    }
  }
  if (!wsUrl) {
    // v12: started in the GPU mode that draws on the graphics card (throws when none does)
    const port = await startBrowser(exe, !!keepMin);
    if (keepMin) {
      kept = { pid: chrome.pid, port, profile, ttlMin: keepMin, gpu };
      writeFileSync(keptFile(), JSON.stringify(kept));
      spawn(process.execPath, [fileURLToPath(import.meta.url), '--kept-watchdog', keptFile(), String(chrome.pid)], { stdio: 'ignore', detached: true, windowsHide: true }).unref();
    }
  } else {
    kept = { ...was, ttlMin: keepMin };
    profile = was.profile;
    gpu = was.gpu ?? null; // checked by the run that started it
    cdp = new Cdp(wsUrl);
    await cdp.open();
  }
  let targetId = null;
  if (was) {
    const { targetInfos } = await cdp.send('Target.getTargets');
    targetId = (targetInfos.find((x) => x.targetId === was.targetId) ?? targetInfos.find((x) => x.type === 'page'))?.targetId ?? null;
  }
  if (!targetId) ({ targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' }));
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
    // v11: a crashed page (out of memory) answers nothing any more: its calls fail now, the take starts over in a new browser
    if (msg.method === 'Inspector.targetCrashed') cdp?.fail('the page crashed (the machine was out of memory?)');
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
  page = { S, js, pageErrors, targetId, loaded: false, clean: false, size: '', url: '', served: null, version: 0, build: '', loadS: 0, startS: 0, kept: false };
  // the kept page is used as it is when the game in it is still the version the server serves
  if (was && was.url && was.targetId === targetId) {
    const there = await js(`typeof gca === 'object' && !!gca.film && gca.ready() && typeof gca.film.reset === 'function'`, 15000).catch(() => false);
    const now = await servedVersion();
    if (there && (now === null || was.served === null || now === was.served)) {
      hold = true;
      await S('Fetch.enable', { patterns: [{ urlPattern: '*', resourceType: 'Document' }] });
      await js('window.__gcaHold = true', 15000);
      pageErrors.length = 0;
      Object.assign(page, { loaded: true, clean: false, kept: true, url: was.url, served: was.served, version: was.version, build: was.build });
    } else console.error(`[film] the kept page ${there ? `has endpoint v${was.served}, the server now serves v${now}` : 'is not usable'}: loading the game again`);
  }
  page.startS = started();
}

/** v10 (--keep): hand the loaded page on to the next run: the browser stays, this run lets go of it. */
async function leaveBrowser() {
  if (!kept || !page) return closeBrowser();
  try {
    writeFileSync(keptFile(), JSON.stringify({ ...kept, ttlMin: keepMin, targetId: page.targetId, url: page.url, served: page.served, version: page.version, build: page.build, at: Date.now() }));
    cdp.ws.onclose = null;
    cdp.ws.close();
  } catch {
    return closeBrowser();
  }
  console.error(`[film] the loaded game stays open for the next run (closes after ${keepMin} idle min · --keep-stop closes it now)`);
  kept = null;
  chrome = null;
  profile = null;
  cdp = null;
  cleanup(); // the browser slot
  page = null;
  hold = pageLost = false;
  heldNavigations = 0;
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
    if (cdp?.dead) throw new Error(cdp.dead + ' while the game was loading');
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
  // world settles + first streaming: up to 2.5 s, and (v10) no longer than the ground under the car takes
  const settle = tmr();
  const canAsk = await js(`typeof gca.film.waiting === 'function' && typeof gca.film.caps === 'function'`).catch(() => false);
  for (let k = 0; k < 10; k++) {
    await sleep(250);
    if (canAsk && k >= 1 && (await js('gca.film.waiting()').catch(() => 1)) === 0) break;
  }
  page.settleS = settle();
  await js('gca.film.start()');
  if ((batch || keepMin) && !flag('batch-fresh') && (await js(`typeof gca.film.baseline === 'function'`))) await js('gca.film.baseline()');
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
        note(`reset   the world is back as it was after loading (${s.toFixed(1)} s${r.gameSeconds ? ` for ${r.gameSeconds} s of game time, ${(r.waitedMs / 1000).toFixed(1)} s of it waiting for loading` : ''}, ${heap} MB)`);
        const how = page.kept ? 'kept' : 'reset';
        page.kept = false;
        return { page: how, s: round3(s) };
      }
      note(`reset   not clean (${why.join(' · ')}): loading a fresh page`);
    } catch (e) {
      if (pageLost) throw e;
      note(`reset   failed (${String(e?.message ?? e).split('\n')[0]}): loading a fresh page`);
    }
  }
  if (!page.loaded || !page.clean) await loadPage();
  page.kept = false;
  return { page: 'loaded', s: round3(page.loadS), settleS: round3(page.settleS || 0) };
}
/** A page that grew past this is loaded again instead of reset (MB of JS heap). */
const MAX_HEAP_MB = 1800;

// ── v12: --serve: a static build of the game (a folder, or a zip read straight from the file) on 127.0.0.1 ──
const MIME = {
  html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8',
  json: 'application/json', map: 'application/json', md: 'text/markdown; charset=utf-8', txt: 'text/plain; charset=utf-8', sh: 'text/plain; charset=utf-8',
  wasm: 'application/wasm', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', svg: 'image/svg+xml', ico: 'image/x-icon',
  woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', mp3: 'audio/mpeg', ogg: 'audio/ogg', wav: 'audio/wav', mp4: 'video/mp4', webm: 'video/webm',
  webmanifest: 'application/manifest+json', glb: 'model/gltf-binary',
};
/** The files of a zip: name → () => its bytes (stored or deflated entries, read from the central directory). */
function readZip(file) {
  const buf = readFileSync(file);
  let e = buf.length - 22;
  while (e >= 0 && buf.readUInt32LE(e) !== 0x06054b50) e--;
  if (e < 0) fail(`--serve: ${file} is not a zip file (pass the folder of the build, or a .zip)`);
  const count = buf.readUInt16LE(e + 10);
  let p = buf.readUInt32LE(e + 16);
  if (count === 0xffff || p === 0xffffffff) fail(`--serve: ${file} is a zip64 archive: unpack it and pass the folder`);
  const files = new Map();
  for (let i = 0; i < count && buf.readUInt32LE(p) === 0x02014b50; i++) {
    const method = buf.readUInt16LE(p + 10);
    const size = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen).replace(/\\/g, '/');
    p += 46 + nameLen + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
    if (name.endsWith('/')) continue;
    files.set(name, () => {
      const at = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
      const raw = buf.subarray(at, at + size);
      if (method === 0) return raw;
      if (method === 8) return inflateRawSync(raw);
      throw new Error(`zip method ${method}`);
    });
  }
  return files;
}
/** Serves the build for this run; returns its URL. The port follows from the path, so --keep finds its page again. */
async function serveGame(arg) {
  const src = resolve(arg);
  if (!existsSync(src)) fail(`--serve: ${src} does not exist (a folder with the build's index.html, or the kit zip)`);
  let get;
  if (statSync(src).isFile()) {
    const files = readZip(src);
    // the build may sit in a folder of the zip: the shortest path to an index.html is its root
    const index = [...files.keys()].filter((n) => n === 'index.html' || n.endsWith('/index.html')).sort((a, b) => a.length - b.length)[0];
    if (index === undefined) fail(`--serve: no index.html in ${src}`);
    const root = index.slice(0, -'index.html'.length);
    const cache = new Map();
    get = (p) => {
      if (!cache.has(p)) cache.set(p, files.get(root + p)?.() ?? null);
      return cache.get(p);
    };
  } else {
    const root = [src, join(src, 'dist'), join(src, 'game')].find((r) => existsSync(join(r, 'index.html')));
    if (!root) fail(`--serve: no index.html in ${src} (run "npm run build" and pass its dist folder)`);
    get = (p) => {
      const file = resolve(root, p);
      // (never a file outside the build)
      if (!file.startsWith(root + sep) || !existsSync(file) || !statSync(file).isFile()) return null;
      return readFileSync(file);
    };
  }
  const srv = createServer((req, res) => {
    let p = '';
    let body = null;
    try {
      p = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname).replace(/^\/+/, '');
      if (p === '' || p.endsWith('/')) p += 'index.html';
      body = p.split('/').includes('..') ? null : get(p);
    } catch {
      body = null;
    }
    if (!body) {
      res.writeHead(404, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
      return res.end('not found');
    }
    res.writeHead(200, { 'Content-Type': MIME[extname(p).slice(1).toLowerCase()] ?? 'application/octet-stream', 'Content-Length': body.length, 'Cache-Control': 'no-cache', 'Access-Control-Allow-Origin': '*' });
    res.end(req.method === 'HEAD' ? undefined : body);
  });
  const listen = (port) =>
    new Promise((res) => {
      const bad = () => res(false);
      srv.once('error', bad);
      srv.listen(port, '127.0.0.1', () => {
        srv.off('error', bad);
        res(true);
      });
    });
  let h = 5381;
  for (const c of src) h = ((h * 33) ^ c.charCodeAt(0)) >>> 0;
  const asked = Number(opt('serve-port', 0)) || 0;
  if (!(await listen(asked || 20000 + (h % 12000)))) {
    if (asked) fail(`--serve-port ${asked}: that port is taken`);
    // (another recorder serves the same build right now: any free port; only a --keep page would not be found again)
    if (!(await listen(0))) fail('--serve: cannot open a local port');
  }
  srv.unref();
  const url = `http://127.0.0.1:${srv.address().port}/`;
  const md = get('endpoint.md');
  const v = md ? /^Endpoint version:\s*(\d+)/m.exec(md.toString('utf8', 0, Math.min(md.length, 4000))) : null;
  console.error(`[film] serving ${src} at ${url}${v ? ` (game endpoint v${v[1]})` : ''}`);
  return url;
}

// ── v10: the frame sink: the page POSTs raw frames to this process, which pipes them into ffmpeg while the shot runs ──
let sink = null;
async function openSink() {
  const k = { url: '', take: null, probes: 0, tape: null, tapeFile: null };
  const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Private-Network': 'true', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': '*', 'Cache-Control': 'no-store' };
  const srv = createServer((req, res) => {
    const reply = (code, text) => {
      res.writeHead(code, cors);
      res.end(text);
    };
    if (req.method === 'OPTIONS') return reply(204);
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/tape' && req.method === 'GET') {
      // v13: --replay: the tape as a plain stream (un-gzipped here; the page pulls it as it renders)
      const file = k.tapeFile;
      if (!file || !existsSync(file)) return reply(404, 'no replay file');
      let gz = false;
      try {
        const fd = openSync(file, 'r');
        const two = Buffer.alloc(2);
        gz = readSync(fd, two, 0, 2, 0) === 2 && two[0] === 0x1f && two[1] === 0x8b;
        closeSync(fd);
      } catch {
        return reply(404, 'the replay file cannot be read');
      }
      res.writeHead(200, { ...cors, 'Content-Type': 'application/octet-stream' });
      const src = createReadStream(file, { highWaterMark: 1 << 20 });
      const body = gz ? src.pipe(createGunzip()) : src;
      const stop = () => {
        src.destroy();
        res.destroy();
      };
      src.on('error', stop);
      body.on('error', stop);
      res.on('close', () => src.destroy());
      body.pipe(res);
      return;
    }
    if (req.method !== 'POST' || (u.pathname !== '/frame' && u.pathname !== '/tape')) return reply(404);
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('error', () => reply(400));
    req.on('end', () => {
      if (u.pathname === '/tape') {
        // v13: --tape: the records of the take's replay file, in order
        if (!k.tape) return reply(409, 'no tape is being recorded');
        return k.tape.write(chunks).then(() => reply(204), (e) => reply(500, String(e?.message ?? e)));
      }
      if (u.searchParams.get('cam') === 'probe') {
        k.probes++;
        return reply(204);
      }
      if (!k.take) return reply(409, 'no take is being filmed');
      k.take(u.searchParams, chunks).then(() => reply(204), (e) => reply(500, String(e?.message ?? e)));
    });
  });
  // a rehearsal sends a frame per game second: the connection stays open between them
  srv.keepAliveTimeout = 0;
  srv.requestTimeout = 0;
  await new Promise((res, rej) => {
    srv.once('error', rej);
    srv.listen(0, '127.0.0.1', res);
  });
  srv.unref();
  k.url = `http://127.0.0.1:${srv.address().port}/frame`;
  return k;
}
/** Can the page deliver frames to the sink (a public https page, a content policy or an old browser may not)? */
async function sinkReady() {
  try {
    sink ??= await openSink();
    const n = sink.probes;
    const ok = await page.js(`fetch(${JSON.stringify(sink.url + '?cam=probe&i=0')}, { method: 'POST', body: new Uint8Array(64), cache: 'no-store' }).then((r) => r.ok, () => false)`, 15000);
    return ok === true && sink.probes > n;
  } catch {
    return false;
  }
}

/** v13: the take's replay file, written while the shot runs: gzip of the page's records, <name>.replay.part until complete. */
function openTape(file) {
  const part = file + '.part';
  const gz = createGzip({ level: 1 });
  const out = createWriteStream(part);
  const o = { file, part, bytes: 0, records: 0, error: null, write: null, finish: null, abort: null };
  const closed = new Promise((res) => out.on('close', res));
  gz.on('error', (e) => (o.error ||= String(e.message)));
  out.on('error', (e) => (o.error ||= String(e.message)));
  gz.pipe(out);
  o.write = (chunks) =>
    new Promise((res, rej) => {
      if (o.error) return rej(new Error(o.error));
      const buf = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
      o.bytes += buf.length;
      o.records++;
      gz.write(buf, (e) => (e ? rej(e) : res()));
    });
  /** Close the file → true when <name>.replay is complete. */
  o.finish = async (keep) => {
    gz.end();
    await Promise.race([closed, sleep(120000)]);
    try {
      rmSync(file, { force: true });
      if (keep && !o.error && existsSync(part)) {
        renameSync(part, file);
        return true;
      }
      rmSync(part, { force: true });
    } catch (e) {
      o.error ||= String(e.message);
    }
    return false;
  };
  o.abort = () => o.finish(false);
  return o;
}

/**
 * v10: the outputs of a fast take, fed while the shot runs: per camera one x264 encoder (not --dry) and one contact sheet,
 * each an ffmpeg that reads raw RGBA frames (bottom row first) on stdin. Files are written as <name>.part.<ext> and
 * renamed when they are complete.
 */
function openPipes(t, cams, sheetList, total) {
  const { W, H, fps, dry } = t;
  const stem = t.out.replace(/\.mp4$/i, '');
  const noSheet = t.flag('no-sheet') || ff.status !== 0;
  const tw = Math.round(Math.min(W, 1920) / 4 / 2) * 2;
  // what the page sends: I420, upright, a JPEG's full-range colours (game v1261+) · RGBA, bottom row first (v1260)
  const FMT = {
    i420: { size: (W * H * 3) / 2, pix: 'yuvj420p', flip: '' },
    rgba: { size: W * H * 4, pix: 'rgb0', flip: 'vflip' },
  };
  const rawIn = (f) => ['-y', '-loglevel', 'error', '-f', 'rawvideo', '-pixel_format', f.pix, '-video_size', `${W}x${H}`];
  const preset = t.preset || 'veryfast';
  const sheetNo = new Map(sheetList.map((i, k) => [i, k]));
  const P = { error: null, pipeMs: 0, tailS: 0, frames: 0, outs: new Map(), take: null, finish: null, abort: null };
  const proc = (argv, file) => {
    const part = file.replace(/(\.[a-z0-9]+)$/i, '.part$1');
    const c = spawn(FFMPEG, [...argv, part], { stdio: ['pipe', 'ignore', 'pipe'] });
    const o = { c, file, part, err: '', ok: false, done: null };
    c.stderr.on('data', (d) => (o.err = (o.err + d).slice(-2000)));
    c.stdin.on('error', (e) => (o.err ||= String(e.message))); // ffmpeg went away: its exit code says so
    o.done = new Promise((res) => {
      c.on('error', (e) => {
        o.err ||= String(e.message);
        res(1);
      });
      c.on('close', (code) => res(code ?? 1));
    });
    return o;
  };
  const out = (name, f) => {
    let o = P.outs.get(name);
    if (o) return o;
    const s = name === 'main' ? stem : `${stem}-${name}`;
    o = { name, fmt: f, video: null, sheet: null, next: 0, tiles: 0, last: null, repeated: 0, frames: 0, stills: [], videoFile: s + '.mp4', sheetFile: s + '.sheet.jpg' };
    // (yuvj420p out = full range, like the classic loop's JPEG frames)
    if (!dry) o.video = proc([...rawIn(f), '-framerate', String(fps), '-i', 'pipe:0', ...(f.flip ? ['-vf', f.flip] : []), '-c:v', 'libx264', '-preset', preset, '-crf', '17', '-pix_fmt', 'yuvj420p', '-movflags', '+faststart'], o.videoFile);
    if (!noSheet) o.sheet = proc([...rawIn(f), '-framerate', '1', '-i', 'pipe:0', '-vf', `${f.flip ? f.flip + ',' : ''}scale=${tw}:-2,tile=4x4`, '-frames:v', '1', '-q:v', '3'], o.sheetFile);
    P.outs.set(name, o);
    return o;
  };
  const write = (p, buf) =>
    new Promise((res, rej) => {
      const gone = () => new Error(`ffmpeg stopped (${basename(p.file)}): ${p.err.trim().split('\n')[0] || 'its pipe closed'}`);
      if (p.c.stdin.destroyed || p.c.exitCode !== null) return rej(gone());
      p.c.stdin.write(buf, (e) => (e ? rej(gone()) : res()));
    });
  const tile = async (o, buf) => {
    await write(o.sheet, buf);
    o.stills.push(sheetList[o.tiles] / fps);
    o.tiles++;
  };
  /** One frame from the page (they come in frame order, one request at a time). */
  const take = async (q, chunks) => {
    const name = q.get('cam');
    const i = Number(q.get('i'));
    const t0 = Date.now();
    const buf = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
    const f = FMT[q.get('fmt') || 'rgba'];
    if (!f) throw new Error(`frame ${i} of ${name}: unknown frame format "${q.get('fmt')}" (a newer game than this recorder: fetch film.mjs again)`);
    if (buf.length !== f.size || Number(q.get('w')) !== W || Number(q.get('h')) !== H) throw new Error(`frame ${i} of ${name} is ${q.get('w')}x${q.get('h')} (${buf.length} bytes), the take is ${W}x${H}`);
    if (name !== 'main' && !cams.some((c) => c.name === name)) throw new Error(`a frame of an unknown camera "${name}"`);
    const o = out(name, f);
    if (o.fmt !== f) throw new Error(`frame ${i} of ${name} changed its format`);
    if (!(i >= o.next && i < total)) throw new Error(`frame ${i} of ${name} came after frame ${o.next - 1}`);
    if (o.video) {
      // a camera the scene took away for a while holds its last picture, in step with the others
      for (let k = o.next; k < i; k++) {
        await write(o.video, o.last ?? buf);
        o.repeated++;
      }
      await write(o.video, buf);
    }
    const k = sheetNo.get(i);
    if (o.sheet && k !== undefined) {
      while (o.tiles < k) await tile(o, o.last ?? buf);
      await tile(o, buf);
    }
    o.next = i + 1;
    o.last = buf;
    o.frames++;
    P.frames++;
    P.pipeMs += Date.now() - t0;
  };
  P.take = (q, chunks) =>
    take(q, chunks).catch((e) => {
      P.error ||= String(e?.message ?? e);
      throw e;
    });
  /** After the last frame: close the pipes, wait for the files. */
  P.finish = async () => {
    const t0 = Date.now();
    for (const o of P.outs.values()) {
      try {
        // a camera that stopped drawing before the end holds its last picture to the last frame
        if (o.video && o.last) for (let k = o.next; k < total; k++, o.repeated++) await write(o.video, o.last);
        if (o.sheet && o.last) while (o.tiles < sheetList.length) await tile(o, o.last);
      } catch (e) {
        P.error ||= String(e?.message ?? e);
      }
      o.video?.c.stdin.end();
      o.sheet?.c.stdin.end();
    }
    for (const o of P.outs.values()) {
      for (const p of [o.video, o.sheet]) {
        if (!p) continue;
        const code = await p.done;
        p.ok = code === 0 && existsSync(p.part);
        try {
          rmSync(p.file, { force: true });
          if (p.ok) renameSync(p.part, p.file);
          else rmSync(p.part, { force: true });
        } catch (e) {
          p.ok = false;
          p.err ||= String(e.message);
        }
      }
    }
    P.tailS = (Date.now() - t0) / 1000;
    return P;
  };
  /** The take is given up: no half-written files stay behind. */
  P.abort = async () => {
    const all = [...P.outs.values()].flatMap((o) => [o.video, o.sheet]).filter(Boolean);
    for (const p of all) {
      try {
        p.c.stdin.destroy();
        p.c.kill();
      } catch {
        /* gone */
      }
    }
    await Promise.race([Promise.all(all.map((p) => p.done)), sleep(4000)]);
    for (const p of all) {
      try {
        rmSync(p.part, { force: true });
      } catch {
        /* still open: it is a .part file */
      }
    }
  };
  return P;
}

/** Film one take in the open page. Returns what finishTake() writes. */
async function captureTake(t) {
  const { js, pageErrors } = page;
  const { fps, seconds, seed, strict, dry, missing, flag } = t; // flag: this shot's own (its list / "#!" lines, then the command line)
  T = t;
  const took = tmr();
  /** v10: where this take's real seconds go (the "time" lines of the .txt, "timing" in events.json). */
  const tm = { loop: 'classic', browserS: t.browserS || 0, page: '', pageS: 0, settleS: 0, bakesS: 0, sceneS: 0, prerollS: 0, shotS: 0, finishS: 0, preroll: null, shot: null, recorder: null, pipe: null };
  note(`GRAND CRASH AUTO recorder v${RECORDER_VERSION} · ${dry ? 'DRY RUN (no video)' : 'filming'} · ${t.W}x${t.H} @ ${fps} fps · ${seconds} s${takes.length > 1 ? ` · shot ${takes.indexOf(t) + 1} of ${takes.length}: ${t.name}` : ''}`);
  note(`scene   ${t.scene.replace(/\s*\n\s*/g, '; ')}`);
  if (gpu) note(`gpu     ${gpu.renderer} · mode ${gpu.mode}${gpu.software ? ' · SOFTWARE rendering (--gpu software)' : ''}${gpu.browser ? ' · ' + gpu.browser : ''}`);
  const ready = await preparePage(t);
  const { version, build, served, url } = page;
  note(`url     ${url}`);
  note(`game    endpoint version ${version}${served !== null && served !== version ? ` (code of v${served})` : ''} · build ${build} · ${ready.page === 'reset' ? 'same page, world reset' : ready.page === 'kept' ? 'the page an earlier run left open (--keep), world reset' : 'loaded'} in ${ready.s.toFixed(1)} s`);
  page.clean = false;
  Object.assign(tm, { page: ready.page, pageS: ready.s, settleS: ready.settleS || 0 });
  const held0 = heldNavigations + (await js('window.__gcaHeld || 0').catch(() => 0));
  let sceneErrors0 = pageErrors.length;
  const sceneCommands = () => js(`gca.film && gca.film.log && gca.film.log.commands ? gca.film.log.commands() : []`).catch(() => []);
  const strictStop = (bad, where) => {
    throw new StrictStop(`--strict: "${bad.cmd}" replied "${bad.reply}" (game clock ${bad.gameT} s, ${where})`);
  };
  const checkStrict = (cmds, where) => {
    if (!strict) return;
    const bad = (cmds || []).find((c) => !c.ok);
    if (bad) strictStop(bad, where);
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
  // v13: --tape: from here on nothing is culled by hand, so the tape holds what any camera could see
  let tapeOn = false;
  if (t.tape) {
    if (!(await js(`!!(gca.film && gca.film.tape)`).catch(() => false))) missing.tape = 'this game build has no replay tape (older than endpoint v' + MIN_TAPE_VERSION + ')';
    else if (!(await sinkReady())) missing.tape = "the page cannot reach the recorder's port on this machine (use --local or --serve)";
    else {
      await js('gca.film.tape.arm(true)');
      tapeOn = true;
    }
  }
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
      while (!(await js('gca.film.audio.ready()')) && Date.now() - ta < 30000) await sleep(60);
      tm.bakesS = (Date.now() - ta) / 1000;
      note(`sound   ${r} · bakes ready in ${tm.bakesS.toFixed(1)} s`);
    }
  } else if (t.wantAudio) missing.audio = 'this game build has no offline sound (older than endpoint v' + MIN_VERSION + ')';
  // v10: the fast loop = the frame loop in the page, raw frames to this process, ffmpeg fed while the shot runs
  const caps = t.classic ? null : await js(`typeof gca.film.caps === 'function' ? gca.film.caps() : null`).catch(() => null);
  let fast = !!(caps && caps.run >= 1 && caps.raw);
  let whyNot = t.fellBack ? `the fast loop failed (${t.fellBack})` : t.classic ? '--classic' : !caps ? 'this game build has no gca.film.run: it is older than the recorder' : !caps.raw ? 'no WebGL2 pixel buffers in this browser' : '';
  if (fast && !(await sinkReady())) {
    fast = false;
    whyNot = 'the page cannot reach the recorder\'s frame port on this machine';
  }
  tm.loop = fast ? 'fast' : 'classic';
  note(`loop    ${fast ? 'fast (frames read back asynchronously, raw into ffmpeg while the shot runs)' : `classic (${whyNot}): a JPEG per frame, image files, encoding at the end`}`);
  const hasTiming = await js(`typeof gca.film.timing === 'function'`).catch(() => false);
  const pageTiming = async () => (hasTiming ? await js('gca.film.timing(true)').catch(() => null) : null);
  /** Classic loop: real ms inside the frame calls (page + DevTools) · decoding and writing image files. */
  const rec = { evalMs: 0, writeMs: 0 };
  sceneErrors0 = pageErrors.length;
  const tScene = tmr();
  const reply = await js(`gca.do(${JSON.stringify(t.scene)})`);
  tm.sceneS = tScene();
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
  let fastPre = false;
  if (t.fastPreroll && prerollFrames) {
    fastPre = await js(`typeof gca.film.skip === 'function'`).catch(() => false);
    if (!fastPre) note('preroll this game build has no gca.film.skip: played in real time');
    // the last second is drawn and gets real time as always: shaders, uploads and far terrain are in for frame 0
    const undrawn = fastPre ? Math.max(0, prerollFrames - Math.ceil(fps * FAST_TAIL_S)) : 0;
    while (i0 - held < undrawn) {
      const r = await js(`gca.film.skip(${undrawn - (i0 - held)}, ${dt}, 2000)`);
      i0 += r.done;
      held += r.held ?? 0;
      waitedMs += r.waitedMs;
      checkStrict(await sceneCommands(), `preroll ${(i0 / fps).toFixed(1)} s`);
    }
    if (fastPre) loading = 'gca.film.waiting() > 0';
  }
  if (fast) {
    // drawn preroll steps, played in the page: loading gets real time only while something loads
    while (i0 - held < prerollFrames) {
      const r = await js(`gca.film.run(${JSON.stringify({ n: prerollFrames - (i0 - held), dt, grab: 'none', drawAll: true, pace: true, strict, budgetMs: 1500 })})`);
      i0 += r.done;
      held += r.held;
      waitedMs += r.waitedMs;
      if (r.bad) strictStop(r.bad, 'the preroll');
      checkStrict(null, 'the preroll');
      if (r.error || !r.done) throw new FastFail(r.error || 'gca.film.run played nothing');
    }
  } else {
    for (let i = i0; i - held < prerollFrames; i++) {
      const e0 = Date.now();
      await js(`gca.film.advance(1, ${dt})`);
      rec.evalMs += Date.now() - e0;
      if (holds) {
        held = await js('gca.film.held()');
        if (held && i % 15 === 0) checkStrict(await sceneCommands(), 'the preroll');
      }
      await pace(30);
    }
  }
  if (holds) {
    const w = (await sceneCommands()).filter((c) => /^wait\s/i.test(c.cmd));
    note(`loaded  ${w.length ? w.map((c) => c.reply).join(' · ') : 'wait loaded comes after frame 0: it holds the scene inside the shot (raise --preroll)'}${held ? ` · ${(held / fps).toFixed(1)} s of game time on top of the preroll` : ''}`);
  }
  loading = 'gca.film.busy()';
  const prerollRealS = Math.round((Date.now() - tPre) / 100) / 10;
  note(`\npreroll ${t.preroll} s of game time in ${prerollRealS} s${fastPre ? ` (fast: all but its last second not drawn, ${(waitedMs / 1000).toFixed(1)} s spent waiting for loading)` : fast ? ` (${(waitedMs / 1000).toFixed(1)} s spent waiting for loading)` : ''}`);
  tm.prerollS = prerollRealS;
  tm.preroll = await pageTiming();
  if (tm.preroll && !fast) tm.preroll.evalMs = rec.evalMs;
  rec.evalMs = 0;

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
  const sheetList = [...sheetAt].sort((a, b) => a - b);
  const frames = fast ? null : (t.framesDir = mkdtempSync(join(tmpdir(), 'gca-film-frames-')));
  const stills = [];
  for (const c of cams) {
    c.stills = [];
    c.last = null;
    c.repeated = 0;
    if (fast) continue;
    c.dir = join(frames, c.name);
    mkdirSync(c.dir);
  }
  // v13: the tape starts with frame 0: its first tick is the whole visible world, every later one what changed
  let tapeOut = null;
  if (tapeOn) {
    tapeOut = t.tapeOut = openTape(t.tapeFile);
    sink.tape = tapeOut;
    const per = Math.max(1, Math.ceil(dt * 30 - 0.01));
    const r = await js(`gca.film.tape.begin(${JSON.stringify({ sink: sink.url.replace(/\/frame$/, '/tape'), ticks: total * per, quality, game: version, build, take: { name: t.name, scene: t.scene, seed, fps, seconds, size: `${t.W}x${t.H}`, preroll: t.preroll, dry, recorder: RECORDER_VERSION } })})`);
    note(`\ntape    ${String(r).replace(/^tape: /, '')}: ${total * per} ticks of 1/${Math.round(per * fps)} s → ${t.tapeFile}`);
    if (String(r).startsWith('error')) {
      missing.tape = String(r);
      await tapeOut.abort();
      sink.tape = tapeOut = t.tapeOut = null;
    }
  }
  const tStart = Date.now();
  let pipe = null;
  let pipeDone = null;
  if (fast) {
    pipe = t.pipe = openPipes(t, cams, sheetList, total);
    sink.take = pipe.take;
    let said = Date.now();
    for (let i = 0; i < total; ) {
      const r = await js(`gca.film.run(${JSON.stringify({ n: total - i, dt, from: i, grab: dry ? sheetList : 'all', sink: sink.url, cams: cams.length > 0, stateEvery: every, strict, budgetMs: 1500 })})`);
      for (const st of r.states) note(`\n===== shot ${(st.i / fps).toFixed(1)} s\n` + st.text);
      i += r.done;
      if (r.bad) strictStop(r.bad, `shot ${(i / fps).toFixed(2)} s`);
      checkStrict(null, `shot ${(i / fps).toFixed(2)} s`);
      if (r.error || pipe.error || !r.done) throw new FastFail(r.error || pipe.error || 'gca.film.run played nothing');
      if (!dry && i < total && Date.now() - said > 10000) {
        said = Date.now();
        const el = (said - tStart) / 1000;
        console.error(`[film] frame ${i}/${total}${cams.length ? ` × ${cams.length + 1} cameras` : ''} · ${el.toFixed(0)} s · about ${((el / i) * (total - i)).toFixed(0)} s left`);
      }
    }
    const d = await js('gca.film.drain()', 120000);
    if (!d || d.error || pipe.error) throw new FastFail(d?.error || pipe.error || 'the frames were not delivered');
    tm.shot = d.timing;
    // the encoders finish while the event log and the sound are fetched
    pipeDone = pipe.finish();
    pipeDone.catch(() => {});
  }
  for (let i = 0; i < total && !fast; i++) {
    if (strict && (i % 10 === 0 || pageErrors.length > sceneErrors0)) checkStrict(await sceneCommands(), `shot ${(i / fps).toFixed(2)} s`);
    if (i % every === 0) note(`\n===== shot ${(i / fps).toFixed(1)} s\n` + (await js('gca.state()')));
    const grab = !dry || sheetAt.has(i);
    if (grab) {
      const fname = dry ? `s${String(stills.length).padStart(2, '0')}.jpg` : `f${String(i).padStart(5, '0')}.jpg`;
      // one step of the game, then the same tick once more per extra camera (nothing moves in between)
      const e0 = Date.now();
      const got = cams.length ? await js(`(async () => ({ main: await gca.film.frame(${dt}, 0.94), cams: gca.film.shots(0.94) }))()`) : { main: await js(`gca.film.frame(${dt}, 0.94)`), cams: {} };
      const w0 = Date.now();
      rec.evalMs += w0 - e0;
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
      rec.writeMs += Date.now() - w0;
    } else {
      const e0 = Date.now();
      await js(`gca.film.advance(1, ${dt})`);
      rec.evalMs += Date.now() - e0;
    }
    await pace(0);
    if (i % 60 === 59 && !dry) {
      const el = (Date.now() - tStart) / 1000;
      console.error(`[film] frame ${i + 1}/${total}${cams.length ? ` × ${cams.length + 1} cameras` : ''} · ${el.toFixed(0)} s · about ${((el / (i + 1)) * (total - i - 1)).toFixed(0)} s left`);
    }
  }
  const shotRealS = Math.round((Date.now() - tStart) / 100) / 10;
  tm.shotS = shotRealS;
  // v13: the tape's last records, then its file
  let tape = null;
  if (tapeOut) {
    const tTape = tmr();
    const rep = await js('gca.film.tape.end()', 900000).catch((e) => ({ error: String(e.message), ticks: 0, notes: {} }));
    const ok = await tapeOut.finish(!rep.error);
    sink.tape = null;
    t.tapeOut = null;
    if (rep.error || tapeOut.error || !ok) missing.tape = rep.error || tapeOut.error || 'the replay file was not written';
    else {
      tape = { file: t.tapeFile, ticks: rep.ticks, tickS: round3(seconds / Math.max(1, rep.ticks)), bytes: statSync(t.tapeFile).size, rawBytes: rep.bytes, objects: rep.objects, geometries: rep.geometries, materials: rep.materials, textures: rep.textures, lights: rep.lights, recordMs: Math.round(rep.ms), firstTickMs: Math.round(rep.firstMs), notes: rep.notes || {} };
      const nn = Object.entries(tape.notes);
      note(`\ntape    ${t.tapeFile} (${(tape.bytes / 1e6).toFixed(1)} MB on disk, ${(rep.bytes / 1e6).toFixed(1)} MB raw) · ${rep.ticks} ticks · ${rep.objects} objects, ${rep.geometries} geometries, ${rep.materials} materials, ${rep.textures} textures, ${rep.lights} lights` +
        `\n        recording took ${(rep.ms / 1000).toFixed(1)} s of the shot (${(rep.firstMs / 1000).toFixed(1)} s for the first tick) + ${tTape().toFixed(1)} s to close the file` +
        (nn.length ? `\n        not in the tape: ${nn.map(([k, v]) => `${k}${v > 1 ? ` ×${v}` : ''}`).join(' · ')}` : '') +
        `\n        render it again: node film.mjs --replay "${t.tapeFile}" --fps 30 --cams "low: at X Z up 2 look me; ride: track side dist 8 up 2"`);
    }
  }
  if (!fast) {
    tm.shot = await pageTiming();
    tm.recorder = rec;
  }
  const tFin = tmr();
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
  if (pipeDone) {
    await pipeDone;
    sink.take = null;
    t.pipe = null;
    tm.pipe = { ms: Math.round(pipe.pipeMs), tailS: round3(pipe.tailS), frames: pipe.frames };
  }
  tm.finishS = tFin();
  tm.tookS = took();
  return { tape, tm, pipe, ready, version, build, served, url, total, prerollFrames, heldFrames: held, prerollRealS, shotRealS, cams, clock0, mark, gameSeconds, stills, frames, tStart, logData, audio, hasLog, hasAudio, heldReloads, pageErrors: pageErrors.slice() };
}
/** v13: the first endpoint version with the replay tape (gca.film.tape, gca.film.run({ replay })). */
const MIN_TAPE_VERSION = 1264;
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
  const { version, build, served, url, total, prerollFrames, clock0, mark, gameSeconds, stills, frames, tStart, logData, audio, hasLog, hasAudio, heldReloads, pageErrors, tm, pipe } = c;
  const cams = c.cams || [];
  const tFiles = tmr();
  const stem = out.replace(/\.mp4$/i, '');
  // contact sheet: 16 frames across the shot (one per camera)
  const makeSheet = (list, file, label) => {
    if (flag('no-sheet') || ff.status !== 0 || !list.length) return;
    const sheetDir = mkdtempSync(join(tmpdir(), 'gca-film-sheet-'));
    list.forEach((s, k) => copyFileSync(s.file, join(sheetDir, `s${String(k).padStart(2, '0')}.jpg`)));
    const tw = Math.round(Math.min(W, 1920) / 4 / 2) * 2;
    const r = spawnSync(FFMPEG, ['-y', '-loglevel', 'error', '-i', join(sheetDir, 's%02d.jpg'), '-vf', `scale=${tw}:-2,tile=4x4`, '-frames:v', '1', '-q:v', '3', file], { encoding: 'utf8' });
    rmSync(sheetDir, { recursive: true, force: true });
    if (r.status === 0) note(`\nsheet   ${file}${label ? ` (camera ${label})` : ''}\n        tiles left→right, top→bottom at t = ${list.map((s) => s.t.toFixed(1)).join(', ')} s`);
    else note(`\nsheet   ${label ? `camera ${label}: ` : ''}failed: ` + r.stderr);
  };
  const encode = (dir, file) => spawnSync(FFMPEG, ['-y', '-loglevel', 'error', '-framerate', String(fps), '-i', join(dir, 'f%05d.jpg'), '-c:v', 'libx264', '-preset', t.preset || 'slow', '-crf', '17', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', file], { encoding: 'utf8' });
  const tEnc = Date.now();
  const why = (p) => (p ? p.err.trim().split('\n')[0] || 'no output' : 'no frames');
  if (pipe) {
    // v10 fast loop: the sheets and the videos were written while the shot ran
    const said = (o, label) => {
      if (!o?.sheet) return;
      if (o.sheet.ok) note(`\nsheet   ${o.sheetFile}${label ? ` (camera ${label})` : ''}\n        tiles left→right, top→bottom at t = ${o.stills.map((s) => s.toFixed(1)).join(', ')} s`);
      else note(`\nsheet   ${label ? `camera ${label}: ` : ''}failed: ` + why(o.sheet));
    };
    const m = pipe.outs.get('main');
    said(m, cams.length ? 'main' : '');
    for (const k of cams) {
      const o = pipe.outs.get(k.name);
      k.sheetFile = `${stem}-${k.name}.sheet.jpg`;
      k.out = `${stem}-${k.name}.mp4`;
      k.last = o && o.frames > 0 ? k.out : null;
      k.repeated = o?.repeated ?? 0;
      said(o, k.name);
      if (!dry && !o?.video?.ok) missing['video-' + k.name] = 'ffmpeg failed: ' + why(o?.video);
    }
    if (!dry && !m?.video?.ok) throw new FastFail('ffmpeg did not write the video from raw frames: ' + why(m?.video));
  } else {
  makeSheet(stills, sheetFile, cams.length ? 'main' : '');
  for (const k of cams) {
    k.sheetFile = `${stem}-${k.name}.sheet.jpg`;
    k.out = `${stem}-${k.name}.mp4`;
    makeSheet(k.stills, k.sheetFile, k.name);
  }
  }
  if (!dry && !pipe) {
    const r = encode(frames, out);
    if (r.status !== 0 || !existsSync(out)) throw new Error('ffmpeg failed: ' + (r.stderr || r.error));
    for (const k of cams) {
      // a camera that never drew has no frames: its video is reported missing, the others are kept
      const rk = k.last ? encode(k.dir, k.out) : { status: 1, stderr: 'no frames' };
      if (rk.status !== 0 || !existsSync(k.out)) missing['video-' + k.name] = 'ffmpeg failed: ' + String(rk.stderr || rk.error).trim().split('\n')[0];
    }
  }
  const encodeRealS = pipe ? r1(pipe.tailS) : Math.round((Date.now() - tEnc) / 100) / 10;
  if (!frames) {
    if (flag('keep-frames')) note('frames  not kept: the fast loop writes no image files (--classic --keep-frames does)');
  } else if (flag('keep-frames')) note(`frames  kept in ${frames}`);
  else rmSync(frames, { recursive: true, force: true });
  t.framesDir = null;
  // ── v10: where the real seconds went ──
  const sec = (ms) => `${(ms / 1000).toFixed(1)} s`;
  const split = (x, wallS, loop) => {
    if (!x || !x.steps) return '';
    const parts = [
      ['simulation', x.simMs], ['drawing', x.renderMs], ['extra cameras', x.camsMs], ['reading frames back', x.readMs], ['JPEG in the page', x.encodeMs], ['frames to the recorder', x.sendMs],
      ['waiting for the GPU', x.gpuWaitMs], ['waiting for the recorder', x.sinkWaitMs], ['sound', x.soundMs], ['text views', x.stateMs], ['waiting for loading', x.paceMs],
    ].filter(([, v]) => v >= 50);
    const known = parts.reduce((n, [, v]) => n + v, 0);
    const rest = wallS * 1000 - known;
    return `${x.steps} steps (${x.drawn} drawn, ${x.grabbed} filmed) · ${parts.map(([k, v]) => `${k} ${sec(v)}`).join(' · ')}${rest >= 100 ? ` · ${loop === 'fast' ? 'the rest (DevTools calls, the loop)' : 'the rest (DevTools transfer, base64, pacing calls)'} ${sec(rest)}` : ''}`;
  };
  tm.encodeS = encodeRealS;
  tm.filesS = round3(tFiles());
  tm.totalS = r1(tm.browserS + tm.tookS + tm.filesS);
  for (const k of ['browserS', 'pageS', 'settleS', 'bakesS', 'sceneS', 'prerollS', 'shotS', 'finishS', 'tookS']) tm[k] = round3(tm[k]);
  note(`\ntime    ${tm.totalS} s in all (${tm.loop} loop): ${tm.browserS ? `browser start ${tm.browserS.toFixed(1)} s · ` : ''}${tm.page === 'loaded' ? `page load ${tm.pageS.toFixed(1)} s + ${tm.settleS.toFixed(1)} s settling` : `world reset ${tm.pageS.toFixed(1)} s${tm.page === 'kept' ? ' (kept page)' : ''}`} · sound bakes ${tm.bakesS.toFixed(1)} s · scene ${tm.sceneS.toFixed(1)} s · preroll ${tm.prerollS.toFixed(1)} s · shot ${tm.shotS.toFixed(1)} s · log + sound + closing the files ${tm.finishS.toFixed(1)} s · ${pipe ? `of that the encoders' tail ${encodeRealS} s` : `sheets + encoding ${encodeRealS} s`}` +
    (split(tm.preroll, tm.prerollS, tm.loop) ? `\n        preroll: ${split(tm.preroll, tm.prerollS, tm.loop)}` : '') +
    (split(tm.shot, tm.shotS, tm.loop) ? `\n        shot:    ${split(tm.shot, tm.shotS, tm.loop)}` : '') +
    (tm.recorder ? `\n        recorder: frame calls ${sec(tm.recorder.evalMs)} (page work + DevTools transfer) · decoding + writing image files ${sec(tm.recorder.writeMs)}` : '') +
    (tm.pipe ? `\n        recorder: ${tm.pipe.frames} raw frames into ffmpeg in ${sec(tm.pipe.ms)} (while the shot ran)` : ''));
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
      recorder: RECORDER_VERSION, endpointVersion: version, servedVersion: served, heldReloads, retakes: t.retakes, build, url, quality, gpu, fps, size: `${W}x${H}`, width: W, height: H,
      seconds, gameSeconds, preroll, prerollFrames, heldFrames: c.heldFrames, fastPreroll: t.fastPreroll, prerollRealSeconds: c.prerollRealS, shotRealSeconds: c.shotRealS, encodeRealSeconds: encodeRealS, loop: tm.loop, timing: tm, start: c.ready, batch: batch ? { shot: takes.indexOf(t) + 1, of: takes.length } : null, frames: total, dry, seed, scene,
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
      // v13: the take's replay file (--tape): film.mjs --replay <file> renders this run again from any cameras
      tape: c.tape ? { ...c.tape, file: basename(c.tape.file) } : null,
      // v9: one entry per filmed camera ("main" = the scene's own; events[].where.screen is its frame, where.cams.<name> the others')
      cameras: cams.length ? cameraList() : null,
      repeat,
      prerollEvents: logData.prerollEvents || [],
      audio: audio ? { file: basename(wavFile), sfx: basename(sfxFile), sampleRate: 48000, channels: 2, bits: 16, seconds: audio.seconds, peak: audio.peak, sfxPeak: audio.sfxPeak, music: flag('music'), voices: flag('voices'), alarms: flag('alarms'), carAlarms: audio.alarms ?? null, soundSync: flag('sound-sync'), cueSync: null } : null,
      pageErrors,
    };
    // v15 (FR-0034): the cue sounds (fire start = whoomph, torn part = metal tear) measured in the finished .wav
    if (audio) {
      try {
        doc.audio.cueSync = cueSync(Buffer.from(audio.wav, 'base64'), doc.events, fps);
      } catch (e) {
        note(`sound   cue check failed: ${e.message}`);
      }
    }
    writeFileSync(eventsFile, JSON.stringify(doc, null, 1) + '\n');
    written.events = eventsFile;
    const ev = doc.events;
    note(`\nevents  ${eventsFile}\n        ${ev.length} events · ${Object.entries(doc.counts).map(([k, v]) => `${k} ${v}`).join(' · ') || 'none'}` +
      (doc.biggest ? `\n        biggest: ${doc.biggest.type} at frame ${doc.biggest.frame} (${doc.biggest.t} s), size ${doc.biggest.size}` : '') +
      (doc.targets.length ? `\n        bombs: ${doc.targets.map((b) => `${b.id} (${b.kind}) ${b.landed} of ${b.asked}${b.preroll ? `, ${b.preroll} before frame 0` : ''}`).join(' · ')}` : '') +
      (doc.flags.length ? `\n        FLAGS (never use): ${doc.flags.map((f) => `${f.kind} @ frame ${f.frame}: ${f.what}`).join(' · ')}` : '\n        flags: none'));
    const cs = doc.audio?.cueSync;
    if (cs && cs.cued) note(`        cue sounds: ${cs.ignite} whoomph (fire starts) · ${cs.tear} metal tear (torn parts) · ${cs.onFrame} of ${cs.alone} events that stand alone have their sound within ${Math.round(cs.toleranceS * 1000)} ms` +
      (cs.off.length ? ` · off: ${cs.off.slice(0, 4).map((o) => `${o.type} at ${o.t} s (${o.offsetS === null ? 'no rise' : `${o.offsetS} s`})`).join(', ')}` : ''));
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
  if (Object.keys(missing).length) note(`\nmissing ${Object.entries(missing).map(([k, v]) => `${k}: ${v}`).join('\n        ')}`);
  writeFileSync(logFile, t.log.join('\n') + '\n');
  console.log(`log     ${logFile}`);
  written.log = logFile;
  if (!dry && existsSync(out)) written.video = out;
  if (existsSync(sheetFile) && !flag('no-sheet')) written.sheet = sheetFile;
  if (c.tape && existsSync(c.tape.file)) written.tape = c.tape.file;
  // v9: what each extra camera left behind
  const cameras = cams.length ? Object.fromEntries(cams.map((k) => [k.name, { video: !dry && existsSync(k.out) ? k.out : null, sheet: existsSync(k.sheetFile) && !flag('no-sheet') ? k.sheetFile : null }])) : undefined;
  // requested = the MP4 (not --dry) of every camera, the log, and what this build supports (events; sound unless --no-audio)
  const need = [!dry && !written.video && 'video', hasLog && !written.events && 'events', t.wantAudio && hasAudio && !written.audio && 'audio', t.tape && !written.tape && 'tape', ...cams.map((k) => !dry && !existsSync(k.out) && 'video-' + k.name)].filter(Boolean);
  for (const k of need) missing[k] ??= 'not written';
  t.code = need.length ? 3 : 0;
  return { ok: need.length === 0, ...written, cameras, repeat: repeat ? repeat.result : undefined, missing: Object.keys(missing).length ? missing : undefined, took: tm.totalS, loop: tm.loop, page: tm.page };
}

/** v13: the cameras of a replay: --cam (the main video), --cams "name: camera; …", and the camera lines of a --scene. */
function replayCams(t) {
  const extra = [];
  const ignored = [];
  let main = t.camArg.trim() || 'main';
  const add = (name, spec) => {
    const n = name.toLowerCase();
    if (n === 'main') main = spec;
    else if (!extra.some((c) => c.name === n)) extra.push({ name: n, spec });
  };
  for (const part of String(t.camsArg).split(/[;\n]/)) {
    const p = part.trim();
    if (!p) continue;
    const m = /^([\w-]+)\s*[:=]\s*(.+)$/.exec(p);
    if (m) add(m[1], m[2].trim());
    else if (/^[\w-]+$/.test(p)) add(p, p); // a camera the take had, by its name
    else ignored.push(p);
  }
  for (const st of t.scene.split(/[;\n]/)) {
    const p = st.trim();
    if (!p) continue;
    const m = /^(?:cams|multicam|angles)\s+(?:add|new)\s+([\w-]+)\s+(.+)$/i.exec(p);
    if (m) add(m[1], m[2].trim());
    else if (/^(freecam|cam|camera)\s+\S/i.test(p)) main = p;
    else ignored.push(p);
  }
  return { list: [{ name: 'main', spec: main }, ...extra.slice(0, 7)], ignored };
}

/** v13: render a replay file: no simulation, the take's own ticks, any cameras / fps / size / quality. */
async function replayTake(t) {
  const { fps, dry, missing, flag } = t;
  T = t;
  const took = tmr();
  note(`GRAND CRASH AUTO recorder v${RECORDER_VERSION} · REPLAY${dry ? ' (contact sheets only)' : ''} · ${t.W}x${t.H} @ ${fps} fps`);
  note(`replay  ${t.replay} (${(statSync(t.replay).size / 1e6).toFixed(1)} MB)`);
  if (gpu) note(`gpu     ${gpu.renderer} · mode ${gpu.mode}${gpu.software ? ' · SOFTWARE rendering (--gpu software)' : ''}`);
  const ready = await preparePage(t);
  const { js, pageErrors } = page;
  note(`url     ${page.url}`);
  note(`game    endpoint version ${page.version} · build ${page.build} · ${ready.page === 'loaded' ? 'loaded' : 'same page, world reset'} in ${ready.s.toFixed(1)} s`);
  page.clean = false;
  if (!(await js(`!!(gca.film && gca.film.tape && gca.film.caps && gca.film.caps().raw)`).catch(() => false))) throw new Error('this game build cannot render a replay file (older than endpoint v' + MIN_TAPE_VERSION + ')');
  if (!(await sinkReady())) throw new Error("the page cannot reach the recorder's port on this machine, and a replay is read through it (use --local or --serve)");
  sink.tapeFile = t.replay;
  const tOpen = tmr();
  const info = await js(`gca.film.tape.open(${JSON.stringify(sink.url.replace(/\/frame$/, '/tape'))})`, 1800000);
  if (!info || !info.ok) throw new Error('the replay file could not be opened: ' + (info?.error || 'no answer'));
  const openS = tOpen();
  const take = info.take || {};
  note(`tape    ${info.ticks} ticks of ${round3(info.tickS)} s = ${info.seconds.toFixed(2)} s · recorded by game v${info.game} at quality ${info.quality || '?'} · take "${take.name ?? '?'}"${take.seed != null ? `, seed ${take.seed}` : ''} · ${info.objects} objects in its first tick · opened in ${openS.toFixed(1)} s`);
  if (take.scene) note(`scene   (as recorded) ${String(take.scene).replace(/\s*\n\s*/g, '; ')}`);
  if (info.recorded.length > 1) note(`        cameras the take had: ${info.recorded.join(', ')}`);
  const { list, ignored } = replayCams(t);
  if (ignored.length) note(`        not camera lines, ignored (a replay simulates nothing): ${ignored.join(' · ')}`);
  const replies = await js(`gca.film.tape.cams(${JSON.stringify(list)})`);
  for (const r of replies) note(`camera  ${r.name}: ${r.spec} → ${r.reply}`);
  const bad = replies.filter((r) => !r.ok);
  if (bad.some((r) => r.name === 'main') || (bad.length && t.strict)) throw new StrictStop(`camera "${bad[0].name}": ${bad[0].reply}`);
  for (const b of bad) missing['video-' + b.name] = b.reply;
  const cams = replies.filter((r) => r.ok && r.name !== 'main').map((r) => ({ name: r.name, spec: r.spec, kind: 'replay' }));
  const start = Math.min(t.start, Math.max(0, info.seconds - 1 / fps));
  // v14: --slow: the tape second of every film frame (null = frame / fps from --start)
  const sl = t.slow;
  if (sl && !(await js(`typeof gca.film.tape.warp === 'function'`).catch(() => false))) throw new Error('this game build cannot slow a replay (older than the recorder: wait for the new deploy or use --local)');
  const times = sl ? slowTimes(sl, start, fps, t.seconds > 0 ? Math.max(1, Math.round(t.seconds * fps)) : 0, info.seconds) : null;
  const seconds = times ? times.length / fps : t.seconds > 0 ? t.seconds : Math.max(1 / fps, info.seconds - start);
  const total = times ? times.length : Math.max(1, Math.round(seconds * fps));
  const dt = 1 / fps;
  /** The tape second after the last film frame, and the film second of a tape second. */
  const tapeEnd = times ? times[total - 1] + slowAt(sl, times[total - 1]) / fps : start + seconds;
  const outT = (x) => (times ? slowOut(times, fps, x) : x - start);
  if (times) {
    await js(`gca.film.tape.warp(${JSON.stringify(times)})`);
    note(`slow    ${sl.x} × ${sl.from === null && sl.to === null ? 'for the whole render' : `from tape second ${sl.from ?? 0} to ${sl.to ?? 'the end'} (eased over ${sl.ease} s)`}: tape ${start.toFixed(2)}–${tapeEnd.toFixed(2)} s in ${seconds.toFixed(2)} s of film · drawn between the ticks · the cameras keep the film's clock`);
  }
  // (always said: a kept page remembers the last render's choice)
  const sm = await js(`gca.film.tape.smooth ? gca.film.tape.smooth(${JSON.stringify(t.smooth || 'on')}) : 'this game build has no --smooth'`).catch((e) => String(e));
  if (t.smooth) note(`smooth  ${String(sm).replace(/^tape: /, '')}`);
  if (tapeEnd > info.seconds + 1e-6) note(`        the tape ends at ${info.seconds.toFixed(2)} s: frames after it hold its last tick`);
  // the take's own event log and sound, when they lie next to the tape
  const stem0 = t.replay.replace(/\.replay$/i, '');
  let src = null;
  try {
    src = JSON.parse(readFileSync(stem0 + '.events.json', 'utf8'));
  } catch {
    src = null;
  }
  const evs = src ? (src.events || []).filter((e) => e.t >= start - 1e-6 && e.t < tapeEnd).map((e) => ({ e, f: Math.min(total - 1, Math.max(0, Math.round(outT(e.t) * fps))) })) : [];
  if (evs.length) await js(`gca.film.tape.marks(${JSON.stringify(evs.map((x) => ({ f: x.f, x: x.e.where?.x ?? 0, y: x.e.where?.y ?? 0, z: x.e.where?.z ?? 0 })))})`);
  const sheetList = [...new Set(Array.from({ length: 16 }, (_, k) => Math.min(total - 1, Math.round((k * (total - 1)) / 15))))].sort((a, b) => a - b);
  const pipe = (t.pipe = openPipes(t, cams, sheetList, total));
  sink.take = pipe.take;
  await js('gca.film.timing(true)').catch(() => null); // (this render's own times)
  const tStart = Date.now();
  let said = Date.now();
  for (let i = 0; i < total; ) {
    const r = await js(`gca.film.run(${JSON.stringify({ n: total - i, dt, from: i, grab: dry ? sheetList : 'all', sink: sink.url, cams: cams.length > 0, replay: true, replayFrom: Math.round(start * fps), budgetMs: 1500 })})`, 600000);
    i += r.done;
    const pe = pageErrors.filter((e) => !/worker stopped answering/.test(e));
    if (t.strict && pe.length) throw new StrictStop(`--strict: page error (replay frame ${i}): ${pe[0]}`);
    if (r.error || pipe.error || !r.done) throw new Error(r.error || pipe.error || 'the replay played nothing');
    if (!dry && i < total && Date.now() - said > 10000) {
      said = Date.now();
      const el = (said - tStart) / 1000;
      console.error(`[film] replay frame ${i}/${total}${cams.length ? ` × ${cams.length + 1} cameras` : ''} · ${el.toFixed(0)} s · about ${((el / i) * (total - i)).toFixed(0)} s left`);
    }
  }
  const d = await js('gca.film.drain()', 120000);
  if (!d || d.error || pipe.error) throw new Error(d?.error || pipe.error || 'the frames were not delivered');
  const marked = evs.length ? await js('gca.film.tape.marked()').catch(() => []) : [];
  await pipe.finish();
  sink.take = null;
  sink.tapeFile = null;
  t.pipe = null;
  const state = await js(`gca.json().features.scenetape`).catch(() => null);
  await js('gca.film.tape.close()').catch(() => {});
  const shotS = (Date.now() - tStart) / 1000;
  const stem = t.out.replace(/\.mp4$/i, '');
  const why = (p) => (p ? p.err.trim().split('\n')[0] || 'no output' : 'no frames');
  const main = pipe.outs.get('main');
  if (!dry && !main?.video?.ok) throw new Error('ffmpeg did not write the video: ' + why(main?.video));
  const written = { video: !dry ? t.out : null, events: null, audio: null, sfx: null, sheet: main?.sheet?.ok ? t.sheetFile : null, log: null };
  const cameras = {};
  for (const k of cams) {
    const o = pipe.outs.get(k.name);
    k.out = `${stem}-${k.name}.mp4`;
    k.sheetFile = `${stem}-${k.name}.sheet.jpg`;
    if (!dry && !o?.video?.ok) missing['video-' + k.name] = 'ffmpeg failed: ' + why(o?.video);
    cameras[k.name] = { video: !dry && o?.video?.ok ? k.out : null, sheet: o?.sheet?.ok ? k.sheetFile : null };
  }
  const d2 = d.timing || {};
  note(`\ntime    ${took().toFixed(1)} s in all: ${ready.page === 'loaded' ? 'page load' : 'world reset'} ${ready.s.toFixed(1)} s · opening the tape ${openS.toFixed(1)} s · ${total} frames${cams.length ? ` × ${cams.length + 1} cameras` : ''} in ${shotS.toFixed(1)} s (reading the tape + drawing ${((d2.renderMs || 0) / 1000).toFixed(1)} s · reading frames back ${((d2.readMs || 0) / 1000).toFixed(1)} s) · no simulation, no sound render`);
  // the take's events on the new frames, with their place in every camera of this render
  if (src) {
    const camList = [{ name: 'main', spec: list[0].spec, video: dry ? null : basename(t.out), sheet: written.sheet ? basename(t.sheetFile) : null }, ...cams.map((k) => ({ name: k.name, spec: k.spec, video: cameras[k.name].video ? basename(k.out) : null, sheet: cameras[k.name].sheet ? basename(k.sheetFile) : null }))];
    const byF = new Map();
    for (const m of marked) (byF.get(m.f) ?? byF.set(m.f, []).get(m.f)).push(m);
    const used = new Map();
    const events = evs.map(({ e, f }) => {
      const n = used.get(f) ?? 0;
      used.set(f, n + 1);
      const at = byF.get(f)?.[n]?.at ?? {};
      const camsAt = {};
      for (const k of cams) camsAt[k.name] = at[k.name] ?? null;
      const tt = round3(f / fps);
      // (a slowed render: the bang travels through the slow motion too)
      const boom = times ? round3(Math.max(tt, outT(e.t + ((e.boomT ?? e.t) - (e.soundT ?? e.t))))) : round3(tt + ((e.boomT ?? e.t) - (e.soundT ?? e.t)));
      return { ...e, frame: f, t: tt, tapeT: e.t, soundT: tt, boomT: boom, where: { x: e.where?.x, y: e.where?.y, z: e.where?.z, screen: at.main ?? null, cams: cams.length ? camsAt : undefined } };
    });
    for (const c of camList) c.eventsInFrame = events.filter((e) => (c.name === 'main' ? e.where.screen : e.where.cams?.[c.name])).length;
    const doc = {
      ...src, recorder: RECORDER_VERSION, replay: { file: basename(t.replay), of: basename(stem0), start, end: round3(tapeEnd), slow: sl ?? undefined, smooth: t.smooth || undefined, mixed: state?.mixed, recordedFps: src.fps, recordedSize: src.size, tape: info }, endpointVersion: page.version, url: page.url, quality, gpu, fps, size: `${t.W}x${t.H}`, width: t.W, height: t.H,
      seconds, frames: total, dry, events, cameras: camList, timing: { loop: 'replay', totalS: round3(took()), openS: round3(openS), shotS: round3(shotS), shot: d.timing }, pageErrors: pageErrors.slice(),
    };
    // v15: the take's cue check was measured on the take's own times: gone when this render cuts or slows the sound
    if (doc.audio && (start !== 0 || times)) doc.audio = { ...doc.audio, cueSync: null };
    writeFileSync(t.eventsFile, JSON.stringify(doc, null, 1) + '\n');
    written.events = t.eventsFile;
    note(`\nevents  ${t.eventsFile}\n        ${events.length} events of the take on the new frames · in frame: ${camList.map((c) => `${c.name} ${c.eventsInFrame}`).join(' · ')}`);
    // the take's sound fits every render of its tape that starts at 0 (same run, same times)
    if (t.wantAudio && start === 0 && !times) {
      for (const [ext, key] of [['.wav', 'audio'], ['.sfx.wav', 'sfx']]) {
        const from = stem0 + ext;
        if (!existsSync(from)) continue;
        const to = key === 'audio' ? t.wavFile : t.sfxFile;
        if (resolve(from) !== resolve(to)) copyFileSync(from, to);
        written[key] = to;
      }
      if (written.audio) note(`sound   ${written.audio} (the take's own, copied: it is the same run${Math.abs((src.seconds ?? seconds) - seconds) > 0.05 ? `; it is ${src.seconds} s long, this render ${seconds} s` : ''})`);
    } else if (t.wantAudio) {
      // v14: a render that starts later (--start) or runs at its own speed (--slow): the take's sound cut and slowed like the picture
      const tl = times ?? Array.from({ length: total }, (_, k) => start + k / fps);
      for (const [ext, key] of [['.wav', 'audio'], ['.sfx.wav', 'sfx']]) {
        const from = stem0 + ext;
        if (!existsSync(from)) continue;
        const to = key === 'audio' ? t.wavFile : t.sfxFile;
        if (resolve(from) === resolve(to)) continue;
        const err = slowSound(from, to, tl, fps, seconds);
        if (err) missing[key] = "the take's sound could not be fitted: " + err;
        else written[key] = to;
      }
      if (written.audio) note(`sound   ${written.audio} (the take's own, ${times ? 'slowed with the picture: slow motion sounds deeper' : `cut from second ${start}`})`);
    }
  } else note(`\nevents  none: ${basename(stem0)}.events.json is not next to the replay file (keep the take's files together to get its events and sound)`);
  const pe = pageErrors.filter((e) => !/worker stopped answering/.test(e));
  note(`\nerrors  ${pe.length ? '\n' + pe.join('\n') : 'none'}`);
  if (state?.error) note(`        tape: ${state.error}`);
  if (state?.mixed) note(`        drawn between ticks: ${state.mixed.bodies} body moves · ${state.mixed.instances} instance moves · ${state.mixed.bones} bones · ${state.mixed.places} particle / trail places`);
  if (!dry) note(`\nvideo   ${t.out} (${(statSync(t.out).size / 1e6).toFixed(1)} MB, ${seconds.toFixed(2)} s @ ${fps} fps, ${t.W}x${t.H}, rendered in ${shotS.toFixed(0)} s)`);
  for (const k of cams) if (cameras[k.name].video) note(`video   ${k.out} (${(statSync(k.out).size / 1e6).toFixed(1)} MB, camera ${k.name}: ${k.spec})`);
  if (main?.sheet?.ok) note(`sheet   ${t.sheetFile}`);
  if (Object.keys(missing).length) note(`\nmissing ${Object.entries(missing).map(([k, v]) => `${k}: ${v}`).join('\n        ')}`);
  writeFileSync(t.logFile, t.log.join('\n') + '\n');
  console.log(`log     ${t.logFile}`);
  written.log = t.logFile;
  const need = Object.keys(missing).filter((k) => k.startsWith('video'));
  t.code = need.length ? 3 : 0;
  return { ok: need.length === 0, ...written, cameras: cams.length ? cameras : undefined, replay: t.replay, missing: Object.keys(missing).length ? missing : undefined, took: round3(took()), loop: 'replay', page: ready.page };
}

async function closeBrowser() {
  try {
    await cdp?.send('Browser.close', {}, undefined, 5000);
  } catch {
    /* killed below */
  }
  if (kept) {
    // a kept browser was started detached: make sure it is gone, with its state file and profile
    const k = kept;
    kept = null;
    await sleep(300);
    await dropKept(k);
    if (profile === k.profile) profile = null;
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
  if (opt('serve')) base = await serveGame(opt('serve'));
  ff = spawnSync(FFMPEG, ['-version'], { encoding: 'utf8' });
  for (const t of takes) if (t.replay && !existsSync(t.replay)) fail(`no such replay file: ${t.replay}`);
  if (ff.status !== 0 && takes.some((t) => !t.dry)) fail('ffmpeg not found on PATH (needed to assemble the MP4). Windows: winget install Gyan.FFmpeg · Linux: sudo apt-get install -y ffmpeg (film-cloud-setup.sh does it) · or set FFMPEG_PATH');
  for (const t of takes) mkdirSync(dirname(t.out), { recursive: true });
  for (let k = 0; k < takes.length; k++) {
    const t = (T = takes[k]);
    const last = k === takes.length - 1;
    try {
      t.browserS = 0;
      if (!page) {
        await openBrowser();
        t.browserS = page.startS;
      } else await letOthersIn();
      if (t.replay) {
        // v13: a replay simulates nothing: its files are complete when its last frame is drawn
        t.result = await replayTake(t);
        if (last) await (keepMin ? leaveBrowser() : closeBrowser());
        if (batch) result({ take: k + 1, of: takes.length, name: t.name, ...t.result });
        continue;
      }
      const c = await captureTake(t);
      if (last) await (keepMin ? leaveBrowser() : closeBrowser()); // the machine is free for ffmpeg, the slot for the next run
      t.result = finishTake(t, c);
    } catch (e) {
      // v10: no encoder keeps running, no half-written file stays
      if (t.pipe) await t.pipe.abort().catch(() => {});
      t.pipe = null;
      if (t.tapeOut) await t.tapeOut.abort().catch(() => {});
      t.tapeOut = null;
      if (sink) sink.take = sink.tape = sink.tapeFile = null;
      // the evaluate that was running can fail a moment before the browser reports the navigation
      if (hold && /context was destroyed|Cannot find context|navigated or closed|gca is not defined/.test(String(e?.message))) pageLost = true;
      const lost = pageLost;
      const gone = /browser closed the connection|the page crashed|browser did not start|browser exited|could not connect|timed out after/.test(String(e?.message));
      // v11: the browser or its page died under the take (closed, crashed, out of memory)
      const died = /browser closed the connection|the page crashed/.test(String(e?.message));
      if (page) page.loaded = false; // whatever the take left behind: the next one gets a fresh page
      if (e instanceof FastFail && !t.classic && !lost && !gone) {
        // v10: the fast loop lost a frame: the same take again the old way (a fresh page, the same seed)
        t.classic = true;
        t.fellBack = String(e.message).split('\n')[0];
        if (t.framesDir) rmSync(t.framesDir, { recursive: true, force: true });
        t.framesDir = null;
        t.log.length = 0;
        for (const m of Object.keys(t.missing)) delete t.missing[m];
        console.error(`[film] the fast loop failed (${t.fellBack}): filming this take again the classic way`);
        k--;
        continue;
      }
      if ((lost || died) && t.retakes < MAX_RETAKES) {
        t.retakes++;
        await closeBrowser();
        if (t.framesDir) rmSync(t.framesDir, { recursive: true, force: true });
        t.framesDir = null;
        t.log.length = 0;
        for (const m of Object.keys(t.missing)) delete t.missing[m];
        note(`retake  ${t.retakes}/${MAX_RETAKES}: ${died ? `${String(e.message).split('\n')[0]}: starting over in a new browser` : 'the page was reloaded during the take, starting over'}`);
        if (died) console.error(`[film] ${String(e.message).split('\n')[0]}: filming this take again in a new browser (${t.retakes}/${MAX_RETAKES})`);
        k--;
        continue;
      }
      // (--keep: a take stopped by --strict leaves a usable page: the next run resets it)
      if (last || lost || gone || !page) await (keepMin && page && e instanceof StrictStop && !lost && !gone ? leaveBrowser() : closeBrowser());
      giveUp(t, e);
    }
    if (batch) result({ take: k + 1, of: takes.length, name: t.name, ...t.result });
  }
}

if (args[0] === '--kept-watchdog') {
  // the kept page's own idle timer (started by --keep, detached)
  watchdog(args[1], Number(args[2]) || 0).then(() => process.exit(0), () => process.exit(0));
} else if (flag('gpu-check')) {
  gpuCheck().then(
    (code) => process.exit(code),
    (e) => fail(String(e?.message || e)),
  );
} else if (flag('keep-stop')) {
  // every kept page of this machine (whatever its --url / --quality)
  (async () => {
    let closed = 0;
    for (const f of readdirSync(tmpdir())) {
      if (!/^gca-film-kept-[0-9a-f]+\.json$/.test(f)) continue;
      const file = join(tmpdir(), f);
      const k = readKept(file);
      if (k && (await dropKept(k, file))) closed++;
      else rmSync(file, { force: true });
    }
    return closed;
  })().then(
    (closed) => {
      result({ ok: true, closed });
      process.exit(0);
    },
    (e) => fail(String(e?.message || e)),
  );
} else film().then(
  () => {
    if (!batch) result(takes[0].result);
    else result({ ok: takes.every((t) => t.result.ok), takes: takes.map((t) => ({ name: t.name, code: t.code, ...t.result })) });
    const codes = takes.map((t) => t.code);
    // (a Linux machine with no display has nothing to open it with)
    const screen = process.platform !== 'linux' || !!(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
    if (!batch && takes[0].result.video && !takes[0].dry && !flag('no-open') && screen) {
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
