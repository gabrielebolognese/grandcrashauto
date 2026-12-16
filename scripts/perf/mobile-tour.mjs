/**
 * Z07 · The daily phone tour (ONE run per day, scheduled by Z11; a lane runs it only with `--only <mode>` for its own
 * layout). A smoke `--script` on the phone profile (844×390, DPR 2, Pixel UA, quality medium):
 *
 *   node scripts/smoke.mjs --mobile-only --tag mobile --script scripts/perf/mobile-tour.mjs [--only hero,plane]
 *
 *   1. tier: `phone json` (quality.current with the phone multipliers applied: every part-4 cap) → the JSON
 *   2. city-drive measure (Z01 scenario, 8 s) on the FRESH world (first run: after 7 Becomes the same drive drew
 *      244 calls / 754k tris vs 130 / 360k at boot) + the top draw owners
 *   3. layouts: car → plane (`fly airliner`) → foot → god menu → Codex → map → slow-mo chip → one playable per
 *      registered player mode (`phone modes`) while the wall clock allows: per screen a screenshot
 *      (.smoke/<tag>/mobile-NN-<name>.png), the U01 overlap check (visible, topmost HUD buttons whose boxes intersect by
 *      > 2 px) and calls / tris / awake bodies vs the phone budget (150 / 300 k / 150), top owners when over it.
 *      Settles are REAL time (a game-time wait costs ~5 s per game second under SwiftShader's 2 fps)
 *   4. chain measure (8 s, destructive: after the layouts)
 *   5. battery saver: frame interval p50 ≈ 33 ms while fixed steps stay 60 / s (on a GPU; SwiftShader frames are
 *      slower than 33 ms by themselves: informative there)
 *   6. haptics (navigator.vibrate stubbed): a car explosion next to the camera, a tanker blast 120 m ahead → patterns
 *      + the shock-front delay
 *   7. context loss: `gpu lose` → the "Tap to restore" overlay (screenshot) → tap → reload → back in 'driving'
 *
 * Output: GCA_TOUR_OUT or .smoke/mobile/tour.json; one line per step on stdout. Wall budget ≤ 5 min: the layout
 * loop stops adding modes after MODES_UNTIL_S.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CALM, SCENARIOS } from './scenarios.mjs';
import { parse, runSteps } from './suite.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT = process.env.GCA_TOUR_OUT || resolve(root, '.smoke', 'mobile', 'tour.json');
const BUDGET = { calls: 150, tris: 300000, awake: 150 };
/** Script wall seconds after which no more extra modes are toured (the boot is not counted; total budget 5 min). */
const MODES_UNTIL_S = 150;
const say = (s) => console.log(`[tour] ${s}`);

const argv = process.argv.slice(2);
const onlyArg = (() => {
  const i = argv.indexOf('--only');
  return i >= 0 && argv[i + 1] ? argv[i + 1].split(',').map((s) => s.trim().toLowerCase()).filter(Boolean) : null;
})();

/** gca commands, ";"-separated, "wait N" = game seconds, "?word" optional. */
async function gca(page, script) {
  return runSteps(page, parse(script));
}

/** U01 overlap check: visible, topmost buttons / HUD pieces whose boxes overlap by more than 2 px on both axes. */
const overlapJs = `
  const sel = 'button, .hs-btn, .tb-cluster, .speed-card, .fl-top, .boom-wrap, .airborne-btn, .cam-label, .minimap, .wpn-chip, .pedal, .steer-slider, .throttle, .stick';
  const W = innerWidth, H = innerHeight;
  const seen = (e) => {
    const r = e.getBoundingClientRect();
    if (r.width < 4 || r.height < 4 || r.right <= 0 || r.bottom <= 0 || r.left >= W || r.top >= H) return false;
    for (let p = e; p; p = p.parentElement) { const s = getComputedStyle(p); if (s.display === 'none' || s.visibility === 'hidden' || +s.opacity < 0.05) return false; }
    const cx = Math.min(W - 1, Math.max(0, (r.left + r.right) / 2)), cy = Math.min(H - 1, Math.max(0, (r.top + r.bottom) / 2));
    const top = document.elementFromPoint(cx, cy);
    if (!top) return false;
    if (top === e || e.contains(top) || top.contains(e)) return true;
    // pointer-events: none pieces (HUD cards) are skipped by elementFromPoint: count them only when nothing opaque covers them
    return getComputedStyle(e).pointerEvents === 'none' && !top.closest('.god-menu, .gm, .gm-sheet, .codex, .map-screen, .panel, .ctx-lost');
  };
  // the DEBUG tab exists only under ?debug (the smoke URL), never on a player's phone
  const els = [...document.querySelectorAll(sel)].filter((e) => !e.closest('.dbg-tab, .dbg-panel') && seen(e));
  const name = (e) => (e.id ? '#' + e.id : (typeof e.className === 'string' && e.className.trim() ? '.' + e.className.trim().split(/\\s+/).slice(0, 2).join('.') : e.tagName.toLowerCase())) + (e.textContent ? ' "' + e.textContent.trim().replace(/\\s+/g, ' ').slice(0, 16) + '"' : '');
  const out = [];
  for (let i = 0; i < els.length; i++) for (let j = i + 1; j < els.length; j++) {
    const a = els[i], b = els[j];
    if (a.contains(b) || b.contains(a)) continue;
    const r = a.getBoundingClientRect(), s = b.getBoundingClientRect();
    const ox = Math.min(r.right, s.right) - Math.max(r.left, s.left), oy = Math.min(r.bottom, s.bottom) - Math.max(r.top, s.top);
    if (ox > 2 && oy > 2) out.push(name(a) + ' × ' + name(b) + ' (' + Math.round(ox) + '×' + Math.round(oy) + ')');
  }
  return { checked: els.length, overlaps: out.slice(0, 12), count: out.length };
`;

const statsJs = `
  const c = g.ctx;
  const st = c.engine.stats;
  const pb = c.physicsBudget?.stats;
  return {
    state: c.game.state, mode: c.game.mode, playable: c.control?.active?.id ?? null,
    calls: st.calls, tris: st.triangles, awake: pb ? pb.active : null,
    bodies: c.physics.world?.bodies.len?.() ?? null, renderScale: +st.renderScale.toFixed(2),
  };
`;

const ownersJs = (n) => `try { return g.ctx.perf.drawOwners().slice(0, ${n}).map((o) => [o.owner, o.draws, Math.round(o.tris / 1000) + 'k', o.shadow]); } catch (e) { return [['error ' + (e?.message ?? e), 0, 0, 0]]; }`;

export default async function (page, h) {
  const t0 = Date.now();
  const res = { startedAt: new Date().toISOString(), only: onlyArg, tier: null, screens: [], measures: {}, battery: null, haptics: null, contextLoss: null, overlaps: 0, overBudget: [], wallS: 0 };
  const elapsed = () => Math.round((Date.now() - t0) / 1000);
  let n = 0;

  // navigator.vibrate stub (Chrome headless has none on desktop builds; the phone UA alone doesn't add one)
  await page.evaluate(() => {
    window.__vib = [];
    try {
      Object.defineProperty(navigator, 'vibrate', { configurable: true, value: (p) => (window.__vib.push({ t: Math.round(performance.now()), p }), true) });
    } catch {
      /* read-only: the game's haptics log still records */
    }
  });
  await page.waitForTimeout(1500);
  const info = await h.game('const c = g.ctx; return { mobile: c.quality.isMobile, gpu: c.quality.gpuName, level: c.quality.level };');
  const gpu = !/swiftshader|llvmpipe|software/i.test(info.gpu);
  say(`${info.mobile ? 'phone' : 'NOT A PHONE UA'} · ${info.level} · ${gpu ? 'GPU' : 'SwiftShader (timings informative only)'}`);
  if (!gpu) await h.game('try { g.ctx.settings.set({ dynamicResolution: false }); } catch {} g.ctx.engine.setRenderScale(0.4); return 1;');

  // 1 · tier
  res.tier = JSON.parse((await h.game('return g.ctx.commands.exec("phone json")')) || 'null');
  say(`tier: ${JSON.stringify(res.tier?.caps ?? {})}`);

  // layouts helper (step 3)
  const screen = async (name, setup, opts = {}) => {
    if (onlyArg && !opts.always && !onlyArg.includes(name) && !onlyArg.includes(opts.mode ?? '')) return;
    if (opts.extra && elapsed() > MODES_UNTIL_S) {
      say(`${name}: skipped (wall budget: ${elapsed()} s spent)`);
      res.screens.push({ name, skipped: true });
      return;
    }
    const ts = Date.now();
    const setupLog = setup ? await gca(page, setup) : { log: [], errors: 0 };
    if (opts.js) await h.game(opts.js);
    await page.waitForTimeout(opts.settle ?? 1200);
    const id = `${String(++n).padStart(2, '0')}-${name.replace(/[^a-z0-9.-]+/gi, '_')}`;
    let shot = true;
    try {
      await h.shot(id);
    } catch (e) {
      shot = String(e?.message ?? e).split('\n')[0];
    }
    const ov = await h.game(overlapJs);
    const st = await h.game(statsJs);
    const over = [];
    if (st.calls > BUDGET.calls) over.push(`calls ${st.calls}`);
    if (st.tris > BUDGET.tris) over.push(`tris ${Math.round(st.tris / 1000)}k`);
    if (st.awake != null && st.awake > BUDGET.awake) over.push(`awake ${st.awake}`);
    const owners = over.length ? await h.game(ownersJs(6)) : null;
    res.overlaps += ov.count;
    if (over.length) res.overBudget.push(`${name}: ${over.join(', ')}`);
    res.screens.push({ name, id, shot, ...st, overlaps: ov.overlaps, overlapCount: ov.count, checked: ov.checked, over, owners, setup: setupLog.log, wallS: Math.round((Date.now() - ts) / 1000) });
    say(`${id}: ${st.state}/${st.mode}${st.playable ? '/' + st.playable : ''} · calls ${st.calls} · tris ${Math.round(st.tris / 1000)}k · awake ${st.awake} · ${ov.count ? `${ov.count} OVERLAP(S): ${ov.overlaps.slice(0, 3).join(' | ')}` : `no overlaps (${ov.checked} checked)`}${over.length ? ` · OVER ${over.join(', ')} (${(owners ?? []).slice(0, 4).map((o) => `${o[0]} ${o[1]}/${o[2]}`).join(', ')})` : ''}${setupLog.errors ? ` · ${setupLog.errors} setup error(s)` : ''}`);
    if (opts.after) await gca(page, opts.after);
  };

  await h.game('g.ctx.perf.start(); return 1;');
  const measure = async (name) => {
    const sc = SCENARIOS.find((x) => x.name === name);
    if (!sc) return;
    const ts = Date.now();
    const setup = await gca(page, `${CALM}; ${sc.setup}`);
    await page.waitForTimeout(2000);
    await h.game('const p = g.ctx.perf; p.reset(); p.start(); return 1;');
    await page.waitForTimeout(8000);
    const s = await h.game('const s = g.ctx.perf.summary(); return { calls: s.calls, tris: s.tris, frames: s.frames, js: s.jsMs, awakeMax: s.counters.awakeMax, gpuMB: s.counters.gpuMB, top: s.systems.slice(0, 5).map((x) => [x.name, x.p95]) };');
    const owners = await h.game(ownersJs(12));
    const m = { calls: Math.round(s.calls.p95), callsMax: Math.round(s.calls.max), tris: Math.round(s.tris.p95), awakeMax: s.awakeMax, jsP95: s.js.p95, frames: s.frames, gpuMB: s.gpuMB, top: s.top, owners, setupErrors: setup.errors, setup: setup.log, wallS: Math.round((Date.now() - ts) / 1000) };
    m.ok = m.calls <= BUDGET.calls && m.tris <= BUDGET.tris && m.awakeMax <= BUDGET.awake;
    res.measures[name] = m;
    say(`${name}: ${m.frames} frames · calls p95 ${m.calls} · tris p95 ${Math.round(m.tris / 1000)}k · awake max ${m.awakeMax} · js p95 ${m.jsP95} ms · GPU ≈ ${m.gpuMB} MB · ${m.ok ? 'within' : 'OVER'} the phone budget · owners ${owners.slice(0, 6).map((o) => `${o[0]} ${o[1]}/${o[2]}`).join(', ')}`);
    try {
      await h.shot(`${String(++n).padStart(2, '0')}-measure-${name}`);
    } catch {
      /* the numbers matter here */
    }
  };

  // 2 · the drive on a fresh world (the acceptance numbers)
  if (!onlyArg) await measure('city-drive');

  // 3 · layouts (real-time settles; one game-time wait per teleport)
  await gca(page, CALM);
  await screen('car', 'car; teleport downtown; wait 1', { mode: 'car', settle: 1500 });
  await screen('plane', 'fly airliner agl 300 speed 120', { mode: 'plane', settle: 2500 });
  await screen('foot', 'car; become foot', { mode: 'foot', settle: 2000 });
  await gca(page, 'car');
  await screen('god', '?god open', { settle: 1200, after: '?god close' });
  await screen('codex', '?codex open core.phone', { settle: 1200, after: '?codex close' });
  await screen('map', null, { js: 'g.ctx.nav.openMap(); return 1;', settle: 1200 });
  await h.game('g.ctx.nav.closeMap(); return 1;');
  await screen('slowmo', '?bullettime on 0.3', { settle: 1000, after: '?bullettime off' });
  let modes = [];
  try {
    modes = JSON.parse((await h.game('return g.ctx.commands.exec("phone modes")')) || '[]');
  } catch {
    modes = [];
  }
  for (const m of modes) {
    if (m.mode === 'car' || m.mode === 'plane' || m.mode === 'foot') continue;
    await screen(m.mode, `become ${m.id}`, { mode: m.mode, settle: m.air ? 2500 : 1800, extra: true });
  }

  if (!onlyArg) {
    // 4 · the convoy (destructive: last of the measures)
    await gca(page, 'car');
    await measure('chain');
    await gca(page, '?cleanup; car; teleport downtown; wait 1');

    // 5 · battery saver
    await gca(page, 'battery on');
    await page.waitForTimeout(1000);
    await h.game('const p = g.ctx.perf; p.reset(); p.start(); return 1;');
    await page.waitForTimeout(4000);
    res.battery = await h.game(`
      const s = g.ctx.perf.summary();
      const stepsPerS = s.fixedSteps.avg / Math.max(1e-3, s.frameMs.avg / 1000);
      return { frameP50: s.frameMs.p50, frameAvg: s.frameMs.avg, stepsAvg: s.fixedSteps.avg, stepsPerS: Math.round(stepsPerS * 10) / 10, capSkips: g.ctx.engine.capSkips, minFrameMs: g.ctx.engine.minFrameMs };`);
    await gca(page, 'battery off');
    say(`battery saver: frame p50 ${res.battery.frameP50} ms (cap ${res.battery.minFrameMs.toFixed(1)}) · ${res.battery.stepsPerS} fixed steps / s · ${res.battery.capSkips} rAF skipped${gpu ? '' : ' (SwiftShader: frames are slower than the cap by themselves)'}`);

    // 6 · haptics (stubbed navigator.vibrate + the game's own log; the chain's blasts are cleared first)
    await h.game('window.__vib.length = 0; const l = g.ctx.ui.haptics?.log; if (l) l.length = 0; return 1;');
    await gca(page, 'car; wait 0.5; explode; wait 2');
    await page.keyboard.press('KeyR');
    await page.waitForTimeout(2500);
    await gca(page, 'teleport highway; wait 1.5; ?damage tanks 1 ahead 120; wait 0.5; ?blast medium ahead 120; wait 2.5');
    await gca(page, 'haptics blast 30 300; wait 1.5');
    res.haptics = await h.game('return { vibrate: window.__vib.slice(), log: g.ctx.ui.haptics?.log?.slice() ?? [] };');
    say(`haptics: ${res.haptics.log.map((e) => `r ${e.r} d ${e.d} +${e.delayS}s [${e.pattern.slice(0, 6).join(',')}${e.pattern.length > 6 ? ',…' : ''}]${e.fired ? '' : ' (gap)'}`).join(' · ') || 'none'} · navigator.vibrate calls ${res.haptics.vibrate.length}`);

    // 7 · context loss → overlay → tap → reload → driving again
    const lost = await h.game('return g.ctx.commands.exec("gpu lose")');
    await page.waitForTimeout(1200);
    const overlay = await page.evaluate(() => !!document.querySelector('.ctx-lost'));
    try {
      await h.shot(`${String(++n).padStart(2, '0')}-context-lost`);
    } catch {
      /* a lost context can stall the screenshot: the DOM check decides */
    }
    let restored = false;
    let afterState = null;
    if (overlay) {
      const box = await page.evaluate(() => {
        const r = document.querySelector('.ctx-lost-btn')?.getBoundingClientRect();
        return r ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null;
      });
      const nav = page.waitForNavigation({ timeout: 30000 }).catch(() => null);
      if (box) await page.touchscreen.tap(box.x, box.y).catch(() => page.mouse.click(box.x, box.y));
      await nav;
      try {
        await page.waitForFunction(() => window.__game?.game?.state === 'driving', null, { timeout: 120000 });
        restored = true;
      } catch {
        restored = false;
      }
      await page.waitForTimeout(2500);
      afterState = await page.evaluate(() => ({ state: window.__game?.game?.state ?? null, note: sessionStorage.getItem('gca.ctxRestore') }));
    }
    res.contextLoss = { command: lost, overlay, restored, after: afterState };
    say(`context loss: ${lost} · overlay ${overlay ? 'shown' : 'MISSING'} · ${restored ? 'tap → reload → driving again' : 'NOT restored'}`);
  }

  res.wallS = elapsed();
  const cd = res.measures['city-drive'];
  res.verdict = {
    overlaps: res.overlaps === 0,
    cityDrive: cd ? cd.calls <= BUDGET.calls && cd.tris <= BUDGET.tris : null,
    wallOk: res.wallS <= 300,
  };
  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT, JSON.stringify(res, null, 1));
  say(`done in ${res.wallS} s · ${res.screens.filter((s) => !s.skipped).length} screens · ${res.overlaps} overlap(s) · city-drive ${cd ? `${cd.calls} calls / ${Math.round(cd.tris / 1000)}k tris` : 'n/a'} → ${OUT}`);
}
