#!/usr/bin/env node
/**
 * Z03 · Draw-call audit at 3 viewpoints (city street, over the highway at 300 m, 3 km up): the owner table + flags of
 * ONE audited frame each (core/drawAudit.ts, the `draws json` command) → perf/audit.json (+ a short table on stdout).
 * compare.mjs reads perf/audit.json for its owner hints ("instance me / over budget" next to a grown owner).
 *
 *   node scripts/perf/audit.mjs [--mobile | --both] [--gpu] [--no-build]   = one smoke run (through the slot lock + lane budget)
 *   node scripts/smoke.mjs --tag audit --script scripts/perf/audit.mjs [--mobile] …   (the same, by hand)
 *
 * perf/audit.json: { date, commit, profiles: { desktop | phone: { quality, gpu, viewpoints: { city | highway300 |
 * sky3000: { status, camera, calls, tris, mainDraws, shadowDraws, programs, owners: [[owner, draws, tris, shadow,
 * programs, materials, geometries, instancedDraws, instances]], kinds: { owner: [[path, draws]] }, flags: [{kind, owner, count, text, objects}],
 * untagged: [...] } } } }. Owner: T1.
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parse, runSteps, waitGame } from './suite.mjs';
import { CALM } from './scenarios.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT = process.env.GCA_AUDIT_OUT || join(root, 'perf', 'audit.json');
const say = (s) => console.log(`[audit] ${s}`);

/** The viewpoints. `pre(page)` may return extra commands computed in the page (the highway fly-over).
 * HEALTH-909-b: `spawn` = the boot pose untouched (no CALM, no teleport) = what the health smoke's first screenshot
 * frames, with the first seconds' frame stats + hitches (perf records from frame 1 under ?debug). */
const VIEWS = [
  { name: 'spawn', raw: true, setup: '' },
  { name: 'city', setup: 'car; teleport downtown; wait 2; gas 15 0.35; wait 2' },
  {
    name: 'highway300',
    setup: 'car; teleport highway; wait 1.5',
    // fly along the road the car stands on, 300 m up
    then: async (page) =>
      page.evaluate(() => {
        const c = window.__game.ctx;
        const p = c.vehicle.state.position;
        const o = c.origin.offset;
        const f = c.vehicle.state.forward; // heading 0 = north (-Z), 90 = east (+X)
        const hdg = ((((Math.atan2(f.x, -f.z) * 180) / Math.PI) % 360) + 360) % 360;
        return `fly jumbo at ${Math.round(p.x + o.x)} ${Math.round(p.z + o.z)} agl 300 heading ${Math.round(hdg)}; wait 3`;
      }),
  },
  { name: 'sky3000', setup: 'fly jumbo agl 3000; wait 4' },
];

const pick = (r) => ({
  status: 'ok',
  camera: r.camera,
  calls: r.calls,
  tris: r.tris,
  mainDraws: r.mainDraws,
  shadowDraws: r.shadowDraws,
  programs: r.programs,
  owners: r.byOwner.map((o) => [o.owner, o.draws, o.tris, o.shadowDraws, o.programs, o.materials, o.geometries, o.instancedDraws, o.instances]),
  kinds: Object.fromEntries(r.byOwner.filter((o) => o.draws >= 4).map((o) => [o.owner, o.kinds])),
  flags: r.flags,
  untagged: r.untagged,
  auditMs: r.ms,
});

/** smoke --script entry. */
export default async function (page, h) {
  const info = await page.evaluate(() => {
    const c = window.__game.ctx;
    return { mobile: c.quality.isMobile, quality: c.quality.level, gpu: c.quality.gpuName };
  });
  const profile = info.mobile ? 'phone' : 'desktop';
  const gpu = !/swiftshader|llvmpipe|software/i.test(info.gpu);
  say(`${profile} · quality ${info.quality} · ${info.gpu}`);
  await page.waitForTimeout(1500);
  const res = { quality: info.quality, gpu, gpuName: info.gpu, viewpoints: {} };
  for (const v of VIEWS) {
    try {
      const setup = v.raw ? { log: [] } : await runSteps(page, parse(`${CALM}; ${v.setup}`));
      if (v.name === 'spawn') {
        // the first seconds after boot, before anything else runs: frame times + every hitch with its culprit
        const boot = await page.evaluate(() => {
          const c = window.__game.ctx;
          const s = c.perf.summary();
          const pick = (x) => (x ? { p50: x.p50, p95: x.p95, max: x.max } : null);
          return {
            sinceReset: s.sinceReset,
            frames: s.frames,
            fps: s.fps,
            frameMs: pick(s.frameMs),
            jsMs: pick(s.jsMs),
            renderMs: pick(s.renderMs),
            physicsMs: pick(s.physicsMs),
            over33: s.over33,
            over100: s.over100,
            hitchCount: s.hitchCount,
            hitches: s.hitches.slice(0, 12).map((x) => `${x.at.toFixed(1)}s ${x.ms}ms ${x.kind}${x.covered ? ' (covered)' : ''}: ${x.culprit}`),
            top: s.systems.slice().sort((a, b) => b.max - a.max).slice(0, 10).map((y) => `${y.name} p50 ${y.p50} p95 ${y.p95} max ${y.max}`),
          };
        });
        res.boot = boot;
        say(`spawn boot: ${boot.frames} frames in ${boot.sinceReset}s · fps ${boot.fps} · frame p50/p95/max ${JSON.stringify(boot.frameMs)} · js ${JSON.stringify(boot.jsMs)} · render ${JSON.stringify(boot.renderMs)} · >33 ${boot.over33} >100 ${boot.over100} · hitches ${boot.hitchCount}`);
        for (const x of boot.hitches) say(`   hitch ${x}`);
        for (const x of boot.top) say(`   sys ${x}`);
      }
      if (v.then) {
        const more = await v.then(page);
        const r2 = await runSteps(page, parse(more));
        setup.log.push(...r2.log);
      }
      await waitGame(page, 1);
      const json = await page.evaluate(() => window.__game.ctx.commands.exec('draws json'));
      const r = JSON.parse(json);
      const out = pick(r);
      out.setup = setup.log;
      res.viewpoints[v.name] = out;
      try {
        await h.shot(`audit-${v.name}`);
      } catch (e) {
        out.setup.push(`screenshot failed: ${String(e?.message ?? e).split('\n')[0]}`);
      }
      say(`${v.name}: ${r.mainDraws} main + ${r.shadowDraws} shadow draws · ${Math.round(r.tris / 1000)}k tris · ${r.programs} programs · ${r.flags.length} flags · cam ${r.camera.x} ${r.camera.y} ${r.camera.z}`);
      for (const o of r.byOwner.slice(0, 12)) say(`   ${o.owner.padEnd(22).slice(0, 22)} ${String(o.draws).padStart(4)} draws ${String(Math.round(o.tris / 1000)).padStart(5)}k tris ${String(o.shadowDraws).padStart(4)} shadow`);
      for (const f of r.flags.slice(0, 12)) say(`   [${f.kind}] ${f.owner}: ${f.text}`);
    } catch (e) {
      say(`${v.name}: FAILED ${String(e?.message ?? e).split('\n')[0]}`);
      res.viewpoints[v.name] = { status: 'error', error: String(e?.stack ?? e).slice(0, 600) };
    }
  }
  let all = { profiles: {} };
  try {
    if (existsSync(OUT)) all = JSON.parse(readFileSync(OUT, 'utf8'));
  } catch {
    all = { profiles: {} };
  }
  if (!all.profiles) all.profiles = {};
  const git = spawnSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: root, encoding: 'utf8' });
  all.date = new Date().toISOString();
  all.commit = (git.stdout || '').trim();
  all.profiles[profile] = res;
  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT, JSON.stringify(all, null, 1));
  say(`${profile} → ${OUT}`);
}

// run directly: one smoke run with this file as its script
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const mobile = args.includes('--mobile');
  const smokeArgs = [join(root, 'scripts', 'smoke.mjs'), '--tag', 'audit', '--script', fileURLToPath(import.meta.url), '--quality', mobile ? 'medium' : 'high'];
  if (mobile) smokeArgs.push('--mobile-only');
  else if (args.includes('--both')) smokeArgs.push('--mobile'); // desktop + phone in the same smoke run (phone at --quality high then)
  for (const f of ['--gpu', '--no-build']) if (args.includes(f)) smokeArgs.push(f);
  const code = await new Promise((done) => {
    const child = spawn(process.execPath, smokeArgs, { cwd: root, stdio: 'inherit' });
    child.on('exit', (c) => done(c ?? 1));
  });
  process.exit(code);
}
