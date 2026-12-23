/**
 * Z11 · chaos soak (a smoke --script; = a smoke run):
 *
 *   node scripts/smoke.mjs --tag health --no-build --script scripts/fuzz.mjs [--params "seed=7"]
 *   GCA_FUZZ_SEED=42 GCA_FUZZ_SECONDS=120 GCA_FUZZ_EVERY=2 …     (env knobs; defaults 1337 / 120 s / 2 s)
 *
 * Every GCA_FUZZ_EVERY seconds one random command drawn from ALL registries: `become <playable>`, `teleport <place>`,
 * `spawn <spawnable> sky`, `explode` (seeded: the same seed = the same sequence, printed up front). Page errors and
 * the debug overlay's errors are collected per command; a screenshot every 10 s; at the end the screenshots become
 * one strip, `health/soak-strip.png`, drawn into a page canvas (no new dependency): a random tour of destruction.
 * Writes health/fuzz.json { seed, commands: [{ t, cmd, reply, errors }], errors, overlay }.
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
/** Where the report and the strip go (the merge referee keeps them in the control room). */
const HEALTH_DIR = process.env.GCA_HEALTH_DIR || join(root, 'health');

/** mulberry32: tiny seeded PRNG (same seed → same sequence everywhere). */
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The command list a seed gives for these registries (pure: printed before the run, reproducible). */
export function fuzzPlan(seed, reg, n) {
  const r = rng(seed);
  const pick = (a) => a[Math.floor(r() * a.length)];
  const out = [];
  for (let i = 0; i < n; i++) {
    const k = r();
    if (k < 0.25 && reg.playables.length) out.push(`become ${pick(reg.playables)}`);
    else if (k < 0.5 && reg.places.length) out.push(`teleport ${pick(reg.places)}`);
    else if (k < 0.85 && reg.spawnables.length) out.push(`spawn ${pick(reg.spawnables)} sky`);
    else out.push('explode');
  }
  return out;
}

export default async function (page, h) {
  const seed = Number(process.env.GCA_FUZZ_SEED || 1337);
  const seconds = Number(process.env.GCA_FUZZ_SECONDS || 120);
  const every = Number(process.env.GCA_FUZZ_EVERY || 2);
  const n = Math.max(1, Math.floor(seconds / every));
  const reg = await h.game(`
    const r = g.registry;
    const skip = /^test\\.|^core\\.demo$/;
    return {
      playables: r.playables().map((p) => p.id).filter((id) => !skip.test(id)),
      spawnables: r.spawnables().map((s) => s.id).filter((id) => !skip.test(id)),
      places: r.places(g.ctx).map((p) => p.id).slice(0, 400),
    };`);
  const plan = fuzzPlan(seed, reg, n);
  console.error(`[fuzz] seed ${seed}: ${plan.length} commands over ${seconds} s (${reg.playables.length} playables, ${reg.spawnables.length} spawnables, ${reg.places.length} places)`);
  plan.forEach((c, i) => console.error(`[fuzz] ${String(i + 1).padStart(3)} ${c}`));
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e).slice(0, 300)));
  const log = [];
  const shots = [];
  const outDir = HEALTH_DIR;
  mkdirSync(outDir, { recursive: true });
  let nextShot = 0;
  const t0 = Date.now();
  for (let i = 0; i < plan.length; i++) {
    const before = pageErrors.length;
    let reply = '';
    try {
      reply = String(await Promise.race([h.game(`return String(g.ctx.commands.run(${JSON.stringify(plan[i])}) ?? '')`), new Promise((r) => setTimeout(r, 8000, 'timeout (8 s)'))]));
    } catch (err) {
      reply = 'THREW ' + String(err?.message ?? err).slice(0, 200);
    }
    const t = (Date.now() - t0) / 1000;
    log.push({ t: +t.toFixed(1), cmd: plan[i], reply: reply.slice(0, 160), errors: pageErrors.slice(before) });
    await h.wait(every * 1000);
    if ((Date.now() - t0) / 1000 >= nextShot && shots.length < 12) {
      nextShot += 10;
      try {
        shots.push((await page.screenshot({ type: 'jpeg', quality: 70, timeout: 20000 })).toString('base64'));
      } catch {
        /* starved: the strip just has fewer frames */
      }
    }
  }
  const overlay = await h.game(`return (document.getElementById('debug-errors')?.innerText ?? '').split('\\n').filter(Boolean).slice(0, 40)`).catch(() => []);
  // the strip: 12 frames in a 4×3 grid, drawn into a canvas of the page
  if (shots.length) {
    const png = await page.evaluate(async (list) => {
      const imgs = await Promise.all(list.map((b) => new Promise((res) => {
        const im = new Image();
        im.onload = () => res(im);
        im.onerror = () => res(null);
        im.src = 'data:image/jpeg;base64,' + b;
      })));
      const ok = imgs.filter(Boolean);
      if (!ok.length) return '';
      const w = 480, hh = Math.round((w * ok[0].height) / ok[0].width);
      const cols = Math.min(4, ok.length), rows = Math.ceil(ok.length / cols);
      const c = document.createElement('canvas');
      c.width = cols * w;
      c.height = rows * hh;
      const g = c.getContext('2d');
      g.fillStyle = '#101424';
      g.fillRect(0, 0, c.width, c.height);
      ok.forEach((im, i) => g.drawImage(im, (i % cols) * w, Math.floor(i / cols) * hh, w, hh));
      return c.toDataURL('image/png').split(',')[1];
    }, shots);
    if (png) writeFileSync(join(outDir, 'soak-strip.png'), Buffer.from(png, 'base64'));
  }
  const bad = log.filter((l) => l.errors.length || /^THREW|timeout/.test(l.reply));
  const report = { seed, seconds, every, registry: reg, commands: log, failed: bad.length, pageErrors, overlay, frames: shots.length };
  writeFileSync(join(outDir, 'fuzz.json'), JSON.stringify(report, null, 1));
  console.error(`[fuzz] done: ${log.length} commands, ${bad.length} with errors, ${pageErrors.length} page errors, ${overlay.length} overlay lines, strip ${shots.length} frames`);
  for (const b of bad.slice(0, 10)) console.error(`[fuzz] ✗ ${b.t} s ${b.cmd}: ${b.errors[0] ?? b.reply}`);
  if (pageErrors.length) throw new Error(`fuzz: ${pageErrors.length} page errors (seed ${seed}); first: ${pageErrors[0]}`);
}

// node scripts/fuzz.mjs --plan <seed> health/fuzz.json: print the sequence a seed gives (reproduce a failing soak)
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const i = process.argv.indexOf('--plan');
  if (i < 0) {
    console.log('usage: node scripts/smoke.mjs --tag health --script scripts/fuzz.mjs   (GCA_FUZZ_SEED=N)\n       node scripts/fuzz.mjs --plan <seed> health/fuzz.json   (the registries of that run)');
    process.exit(2);
  }
  const j = JSON.parse(readFileSync(process.argv[i + 2], 'utf8'));
  const reg = j.registry ?? j;
  console.log(fuzzPlan(Number(process.argv[i + 1]), reg, Number(process.env.GCA_FUZZ_N || 60)).join('\n'));
}
