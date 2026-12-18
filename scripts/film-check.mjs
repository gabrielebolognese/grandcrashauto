#!/usr/bin/env node
/**
 * Z13 · proves a recorder take is frame-exact and sample-aligned (docs/FILMING.md "The checks"). No browser.
 *
 *   node scripts/film-check.mjs film/channel-tests/sync-check.mp4 [--type explosion] [--event N]
 *
 * Reads <name>.mp4, <name>.events.json and <name>.wav (written by public/endpoint/film.mjs) and measures:
 *  - VIDEO: mean luma of every MP4 frame (ffmpeg signalstats) in a square around the event's logged screen point
 *    (the whole frame when it has none). The flash = the first frame (±15 around the logged one)
 *    whose luma rises by ≥ 30 % of the biggest frame-to-frame rise there. PASS when it is the logged frame.
 *  - SOUND: the boom's onset in the .wav = the first 1 ms window where the energy of the next 10 ms rises above
 *    4× the energy of the 150 ms before it (searched from 0.25 s before the event's soundT). PASS when within one frame
 *    (1 / fps) of the event's soundT (= its frame time, plus the speed-of-sound delay unless --sound-sync).
 * Prints a table and one JSON line; exit 0 = both pass, 1 = a check failed, 2 = missing files.
 * The event: the first (or --event N, 0-based among those of --type) event of --type (default explosion, else the
 * biggest).
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';

const args = process.argv.slice(2);
const opt = (n, d) => {
  const i = args.indexOf('--' + n);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : d;
};
const mp4 = args.find((a) => /\.mp4$/i.test(a));
if (!mp4) {
  console.error('usage: node scripts/film-check.mjs <take.mp4> [--type explosion] [--event N]');
  process.exit(2);
}
const stem = mp4.replace(/\.mp4$/i, '');
for (const f of [mp4, stem + '.events.json', stem + '.wav']) if (!existsSync(f)) {
  console.error('missing ' + f);
  process.exit(2);
}
const ev = JSON.parse(readFileSync(stem + '.events.json', 'utf8'));
const fps = ev.fps;
const type = opt('type', 'explosion');
const list = ev.events.filter((e) => e.type === type && !e.merged);
const pick = list[Number(opt('event', 0))] ?? ev.events.find((e) => e.frame === ev.biggest?.frame);
if (!pick) {
  console.error(`no ${type} event in ${stem}.events.json`);
  process.exit(2);
}

// ── video: luma per frame ──
// a window around the event's logged screen point (a small fireball in a bright frame barely moves the whole frame)
const sc = pick.where?.screen;
const box = Math.round(Math.min(ev.width, ev.height) * 0.22) & ~1;
const crop = sc ? `crop=${box}:${box}:${Math.max(0, Math.min(ev.width - box, sc[0] - box / 2))}:${Math.max(0, Math.min(ev.height - box, sc[1] - box / 2))},` : '';
const r = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', mp4, '-vf', `${crop}signalstats,metadata=print:key=lavfi.signalstats.YAVG:file=-`, '-f', 'null', '-'], { encoding: 'utf8', maxBuffer: 64 << 20 });
const luma = [...r.stdout.matchAll(/YAVG=([\d.]+)/g)].map((m) => Number(m[1]));
// the flash = the FIRST frame whose luma rises by ≥ 30 % of the biggest rise in the window (a fireball keeps growing)
let flash = -1, jump = 0;
const lo = Math.max(1, pick.frame - 15), hi = Math.min(luma.length - 1, pick.frame + 15);
for (let i = lo; i <= hi; i++) jump = Math.max(jump, luma[i] - luma[i - 1]);
for (let i = lo; i <= hi; i++) if (luma[i] - luma[i - 1] >= Math.max(1.5, jump * 0.3)) {
  flash = i;
  break;
}

// ── sound: onset ──
const wav = readFileSync(stem + '.wav');
const sr = wav.readUInt32LE(24), ch = wav.readUInt16LE(22);
let off = 12;
while (off < wav.length - 8 && wav.toString('ascii', off, off + 4) !== 'data') off += 8 + wav.readUInt32LE(off + 4);
const data = off + 8, n = Math.floor((wav.length - data) / (2 * ch));
const win = Math.round(sr / 1000); // 1 ms windows
const W = Math.floor(n / win);
const e = new Float64Array(W);
for (let w = 0; w < W; w++) {
  let s = 0;
  for (let i = w * win; i < (w + 1) * win; i++) for (let c = 0; c < ch; c++) {
    const v = wav.readInt16LE(data + (i * ch + c) * 2) / 32768;
    s += v * v;
  }
  e[w] = s / (win * ch);
}
const soundT = pick.soundT ?? pick.t;
let onset = -1;
for (let w = Math.max(150, Math.round((soundT - 0.25) * 1000)); w < W - 10; w++) {
  let pre = 0, post = 0;
  for (let k = w - 150; k < w; k++) pre += e[k];
  for (let k = w; k < w + 10; k++) post += e[k];
  if (post / 10 > 4 * (pre / 150) + 1e-7) {
    onset = w / 1000;
    break;
  }
}
const frameS = 1 / fps;
const videoOk = flash === pick.frame;
const soundOk = onset >= 0 && Math.abs(onset - soundT) <= frameS;
const out = {
  take: mp4, event: { type: pick.type, frame: pick.frame, t: pick.t, soundT, dist: pick.dist ?? null },
  video: { flashFrame: flash, lumaJump: Math.round(jump * 10) / 10, ok: videoOk },
  sound: { onset: onset >= 0 ? Math.round(onset * 1000) / 1000 : null, offsetMs: onset >= 0 ? Math.round((onset - soundT) * 1000) : null, offsetFrames: onset >= 0 ? Math.round(((onset - soundT) / frameS) * 100) / 100 : null, ok: soundOk },
  wav: { sampleRate: sr, channels: ch, seconds: Math.round((n / sr) * 1000) / 1000, videoSeconds: Math.round((luma.length / fps) * 1000) / 1000 },
};
console.log(`event   ${pick.type} on frame ${pick.frame} (t ${pick.t} s, sound expected at ${soundT} s${pick.dist !== undefined ? `, ${pick.dist} m from the camera` : ''})`);
console.log(`video   ${crop ? `window ${box}px around [${sc}]` : 'whole frame'}`);
console.log(`video   flash starts on frame ${flash} (luma ${luma[flash - 1]?.toFixed(1)} → ${luma[flash]?.toFixed(1)}; biggest rise +${out.video.lumaJump})  → ${videoOk ? 'PASS' : 'FAIL'}`);
console.log(`sound   onset at ${out.sound.onset} s (${out.sound.offsetMs} ms = ${out.sound.offsetFrames} frames from soundT)  → ${soundOk ? 'PASS' : 'FAIL'}`);
console.log(`length  wav ${out.wav.seconds} s · video ${luma.length} frames = ${out.wav.videoSeconds} s`);
console.log(JSON.stringify(out));
process.exit(videoOk && soundOk ? 0 : 1);
