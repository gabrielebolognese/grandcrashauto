#!/usr/bin/env node
/**
 * FR-0029 · where does a take's time go? Films the same 15 s vertical shot four times with the endpoint recorder
 * (public/endpoint/film.mjs) and prints the real seconds per phase, classic loop against fast loop:
 *
 *   run A  --classic --keep --batch  rehearsal (--dry --fps 10)  +  take (--fps 30 --quality medium)   ← a fresh page
 *   run B            --keep --batch  the same two shots, fast loop, in the page run A left open        ← a kept page
 *   then   --keep-stop
 *
 *   node scripts/perf/film-timing.mjs --url http://localhost:600N/ [--out .smoke/film-timing] [--seconds 15] [--only A|B] [--no-audio] [--no-stop]
 *
 * It IS a browser run (two recorder runs, one page load, about 10–15 min on a busy machine): your ONE smoke run of the
 * task. Needs a dev server (or a static build) of the checkout you want to measure; never point it at port 5999 while
 * the lead's preview is being watched. Results: the table on stdout, <out>/film-timing.json, perf/history.jsonl.
 */
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const args = process.argv.slice(2);
const opt = (n, d) => {
  const i = args.indexOf('--' + n);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : d;
};
const url = opt('url');
if (!url) {
  console.error('film-timing: --url http://localhost:600N/ (your own dev server) is required');
  process.exit(1);
}
const out = resolve(root, opt('out', '.smoke/film-timing'));
const seconds = opt('seconds', '15');
const only = opt('only', '');
mkdirSync(out, { recursive: true });

// the channel's usual shot: a teleport into open country, the world loaded, three tanks bombed twice, a fixed camera
const scene = [
  'director off; autoslowmo off; day; weather clear',
  'teleport at 2600 -2600; wait loaded',
  'spawn heavy.tank x3 at 2600 -2660; freecam at 2560 -2615 up 22 look 2600 -2660; photo time 1',
  'wait 1.6; bombs 10 on spawned; wait 6; bombs 30 on spawned',
].join('\n');
const sceneFile = join(out, 'tanks.scene');
writeFileSync(sceneFile, scene + '\n');
const shots = (tag) => {
  const f = join(out, `${tag}.json`);
  writeFileSync(f, JSON.stringify([
    { sceneFile, name: `${tag}-dry`, dry: true, fps: 10 },
    { sceneFile, name: `${tag}-take`, fps: 30 },
  ]));
  return f;
};

const film = join(root, 'public', 'endpoint', 'film.mjs');
const common = [...(args.includes('--no-audio') ? ['--no-audio'] : []), '--url', url, '--vertical', '--quality', 'medium', '--seconds', seconds, '--preroll', '2', '--fast-preroll', '--strict', '--seed', '7', '--sound-sync', '--no-open', '--out-dir', out, '--keep', '10'];
function run(tag, extra) {
  const t0 = Date.now();
  console.error(`\n[film-timing] run ${tag}: ${extra.join(' ') || '(fast loop)'}`);
  const r = spawnSync(process.execPath, [film, ...common, ...extra, '--batch', shots(tag)], { cwd: root, stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8', maxBuffer: 1 << 28 });
  const last = (r.stdout || '').trim().split('\n').pop() || '{}';
  let res = {};
  try {
    res = JSON.parse(last);
  } catch {
    /* no result line */
  }
  return { tag, code: r.status, wallS: (Date.now() - t0) / 1000, res };
}

const runs = [];
if (only !== 'B') runs.push(run('classic', ['--classic']));
if (only !== 'A') runs.push(run('fast', []));
// --no-stop: leave the kept page for the next film-timing run (its rehearsal then starts with a world reset, not a page load)
if (!args.includes('--no-stop')) spawnSync(process.execPath, [film, '--keep-stop'], { cwd: root, stdio: 'ignore' });

const rows = [];
for (const r of runs) {
  for (const kind of ['dry', 'take']) {
    const f = join(out, `${r.tag}-${kind}.events.json`);
    if (!existsSync(f)) {
      rows.push({ shot: `${r.tag} ${kind}`, error: (r.res.takes || []).find((t) => t.name === `${r.tag}-${kind}`)?.error || `no events.json (exit ${r.code})` });
      continue;
    }
    const e = JSON.parse(readFileSync(f, 'utf8'));
    const t = e.timing || {};
    rows.push({ shot: `${r.tag} ${kind}`, loop: e.loop, fps: e.fps, size: e.size, frames: e.frames, page: t.page, timing: t, repeat: e.outcome ? JSON.stringify(e.outcome).length : 0, events: (e.events || []).length, counts: e.counts });
  }
}
const s1 = (v) => (typeof v === 'number' ? v.toFixed(1) : '–');
const ms = (v) => (typeof v === 'number' ? (v / 1000).toFixed(1) : '–');
console.log('\n| Shot | Loop | Browser | Page | Bakes | Preroll | Shot | Log + sound + files | Total |');
console.log('|---|---|---|---|---|---|---|---|---|');
for (const r of rows) {
  if (r.error) {
    console.log(`| ${r.shot} | FAILED: ${r.error} | | | | | | | |`);
    continue;
  }
  const t = r.timing;
  console.log(`| ${r.shot} (${r.size} @ ${r.fps}) | ${r.loop} | ${s1(t.browserS)} | ${t.page} ${s1(t.pageS)}${t.settleS ? ` + ${s1(t.settleS)}` : ''} | ${s1(t.bakesS)} | ${s1(t.prerollS)} | ${s1(t.shotS)} | ${s1(t.finishS + (t.filesS || 0))} | **${s1(t.totalS)}** |`);
}
console.log('\n| Shot | Steps (drawn / filmed) | Simulation | Drawing | Readback | JPEG in page | Wait GPU | Wait recorder | Sound | Recorder side |');
console.log('|---|---|---|---|---|---|---|---|---|---|');
for (const r of rows) {
  const x = r.timing?.shot;
  if (r.error || !x) continue;
  const rec = r.timing.recorder ? `frame calls ${ms(r.timing.recorder.evalMs)}, image files ${ms(r.timing.recorder.writeMs)}, sheets + encode ${s1(r.timing.encodeS)}` : r.timing.pipe ? `ffmpeg pipes ${ms(r.timing.pipe.ms)}, encoder tail ${s1(r.timing.pipe.tailS)}` : '';
  console.log(`| ${r.shot} | ${x.steps} (${x.drawn} / ${x.grabbed}) | ${ms(x.simMs)} | ${ms(x.renderMs)} | ${ms(x.readMs)} | ${ms(x.encodeMs)} | ${ms(x.gpuWaitMs)} | ${ms(x.sinkWaitMs)} | ${ms(x.soundMs)} | ${rec} |`);
}
console.log('\n(seconds; "Page" = the page load + settling, or the world reset of a batch / kept page)');
for (const r of runs) console.log(`run ${r.tag}: exit ${r.code}, ${r.wallS.toFixed(0)} s wall`);

const doc = { at: new Date().toISOString(), url, seconds: Number(seconds), audio: !args.includes('--no-audio'), runs: runs.map((r) => ({ tag: r.tag, code: r.code, wallS: Math.round(r.wallS) })), rows };
writeFileSync(join(out, 'film-timing.json'), JSON.stringify(doc, null, 1) + '\n');
try {
  appendFileSync(join(root, 'perf', 'history.jsonl'), JSON.stringify({ kind: 'film-timing', ...doc, rows: rows.map((r) => ({ shot: r.shot, loop: r.loop, error: r.error, timing: r.timing })) }) + '\n');
} catch {
  /* no perf folder */
}
process.exit(runs.some((r) => r.code !== 0) ? 1 : 0);
