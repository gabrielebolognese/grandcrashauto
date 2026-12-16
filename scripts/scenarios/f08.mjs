// F08 · Slow-mo button: acceptance 1–5 (docs/part4/F08.md).
//   node scripts/smoke.mjs --tag T2-f08 --params "agent" --mobile --script scripts/scenarios/f08.mjs
// Desktop: fireball + bullet time with Game's explosion dip (1, 4), freeze + cam orbit (2), auto slow-mo (3),
// ghosts behind a fast jumbo, K / Shift+K / Alt+wheel (5). Phone: the ⏱ chip (tap, long-press speed sheet).
// Every check prints PASS/FAIL; the last block prints the RESULT line.
const SM = 'const sm = g.ctx.features.slowmo;';

export default async function (page, h) {
  const vp = page.viewportSize() ?? { width: 1280, height: 720 };
  const mobile = vp.height < 500;
  const log = (label, v) => console.log(`\n===== ${label}\n${typeof v === 'string' ? v : JSON.stringify(v)}`);
  const cmd = async (c) => {
    const r = await h.game(`return gca.do(${JSON.stringify(c)})`);
    log(c, String(r).split('\nFORECAST')[0]);
    return String(r);
  };
  const st = () => h.game('return gca.json().features?.slowmo ?? null');
  const until = async (js, ms = 20000, step = 250) => {
    const t0 = Date.now();
    for (;;) {
      if (await h.game(js)) return true;
      if (Date.now() - t0 > ms) return false;
      await h.wait(step);
    }
  };
  const fails = [];
  const check = (ok, what) => {
    console.log(`${ok ? 'PASS' : 'FAIL'} ${what}`);
    if (!ok) fails.push(what);
  };
  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

  // Note: on an idle/locked Windows session Chrome's native occlusion tracking can mark the headless page hidden
  // (no frames → page.screenshot() times out, or the loop stops without ?agent's worker clock). smoke.mjs needs
  // --disable-features=CalculateNativeWinOcclusion --disable-backgrounding-occluded-windows (asked T1).
  await h.wait(2500);
  check(!!(await st()), 'gca.json().features.slowmo exists');

  if (mobile) {
    // ── 5 (phone): the ⏱ chip ──
    const box = await h.game(
      "const b = document.querySelector('.slowmo-chip'); if (!b) return null; const r = b.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height, vis: getComputedStyle(b).display !== 'none' && r.width > 0 };",
    );
    log('chip rect', box);
    check(!!box && box.vis && box.w >= 36 && box.h >= 36, 'chip visible on the phone (≥ 36 px)');
    if (!box) {
      log('RESULT', `FAILED: ${fails.join(' | ')}`);
      return;
    }
    const overlaps = await h.game(
      "const c = document.querySelector('.slowmo-chip').getBoundingClientRect(); const out = []; for (const e of document.querySelectorAll('#ui-root button')) { if (e.classList.contains('slowmo-chip') || e.closest('.slowmo-sheet')) continue; const r = e.getBoundingClientRect(); const cs = getComputedStyle(e); if (r.width < 1 || cs.visibility === 'hidden' || cs.display === 'none' || +cs.opacity === 0) continue; if (r.left < c.right - 1 && r.right > c.left + 1 && r.top < c.bottom - 1 && r.bottom > c.top + 1) out.push(e.getAttribute('aria-label') || e.className); } return out;",
    );
    check(overlaps.length === 0, `chip overlaps no other button ${JSON.stringify(overlaps)}`);
    await page.touchscreen.tap(box.x + box.w / 2, box.y + box.h / 2);
    await h.wait(900);
    check(await h.game(`${SM} return sm.on && !sm.frozen`), 'tap ⏱ → bullet time on');
    await h.shot('m1-chip-on');
    await page.touchscreen.tap(box.x + box.w / 2, box.y + box.h / 2);
    await h.wait(600);
    check(await h.game(`${SM} return !sm.on`), 'tap ⏱ again → off');
    await h.game(
      "const b = document.querySelector('.slowmo-chip'); const r = b.getBoundingClientRect(); const o = { pointerId: 7, pointerType: 'touch', isPrimary: true, bubbles: true, cancelable: true, clientX: r.x + r.width / 2, clientY: r.y + r.height / 2 }; b.dispatchEvent(new PointerEvent('pointerdown', o)); setTimeout(() => b.dispatchEvent(new PointerEvent('pointerup', o)), 700); return 1;",
    );
    await h.wait(1100);
    check(await h.game("return !!document.querySelector('.slowmo-sheet.open')"), 'long-press ⏱ → speed sheet');
    await h.shot('m2-sheet');
    const btn = await h.game(
      "const b = [...document.querySelectorAll('.slowmo-sheet .sms-speed')].find((e) => e.dataset.s === '0.25'); if (!b) return null; const r = b.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 };",
    );
    if (btn) await page.touchscreen.tap(btn.x, btn.y);
    await h.wait(900);
    check(await h.game(`${SM} return sm.on && Math.abs(sm.target - 0.25) < 1e-3`), 'sheet 25 % → bullet time at 25 %');
    check(await h.game("return !document.querySelector('.slowmo-sheet.open')"), 'sheet closes after a choice');
    await h.shot('m3-25pct');
    await cmd('bullettime off');
    log('RESULT', fails.length ? `FAILED: ${fails.join(' | ')}` : 'ALL PASS');
    return;
  }

  // ── 1 + 4: a fireball, then bullet time (with Game's explosion dip on top) ──
  await cmd('day; weather clear; gas 3');
  await h.wait(2200);
  const r = await cmd('blast huge ahead 200');
  const viaBlast = !/error/i.test(r);
  if (!viaBlast) await cmd('explode'); // F01 not on main yet: the car's own fireball (+ Game's 0.3 dip)
  await h.wait(200);
  await h.shot('01-boom');
  await cmd('bullettime on');
  const series = [];
  for (let i = 0; i < 9; i++) {
    series.push(
      await h.game(
        `${SM} const gm = g.game; const dip = typeof gm.dip === 'number' ? gm.dip : 1; return { eff: +g.ctx.engine.timeScale.toFixed(4), cur: +sm.current.toFixed(4), dip: +dip.toFixed(4) };`,
      ),
    );
    if (i === 3) await h.shot('02-bt-0.5s');
    await h.wait(130);
  }
  log('effective / manual ramp / Game dip', series);
  check(series.every((x) => Math.abs(x.eff - x.cur * x.dip) < 0.03), 'effective = min(bullet time) × explosion dip at every sample');
  await h.wait(800);
  await h.shot('03-bt-2s');
  check(await until('return Math.abs(g.ctx.engine.timeScale - 0.1) < 0.006', 15000), 'effective ≈ 0.10 once the dip is over');
  log('state', await st());
  await cmd('bullettime off');
  check(await until('return g.ctx.engine.timeScale === 1', 15000), 'bullettime off restores 1.0');

  // ── 2: freeze — the car holds still while the orbit camera moves ──
  await cmd('reset');
  await h.wait(2500);
  await cmd('gas 2');
  await h.wait(1500);
  await cmd('bullettime freeze; cam orbit');
  check(await until('return g.ctx.engine.timeScale === 0', 8000), 'bullettime freeze → effective 0');
  await h.wait(400);
  const snapJs = 'const v = g.ctx.vehicle.state.position, c = g.ctx.engine.camera.position; return { car: [v.x, v.y, v.z], cam: [c.x, c.y, c.z], t: g.ctx.engine.time };';
  const a = await h.game(snapJs);
  await h.wait(2000);
  await page.mouse.move(640, 380);
  await page.mouse.down();
  await page.mouse.move(780, 350, { steps: 8 });
  await page.mouse.up();
  await h.wait(300);
  const b = await h.game(snapJs);
  log('freeze before/after', { a, b });
  check(dist(a.car, b.car) < 0.005 && a.t === b.t, 'freeze: car unchanged over 2 s real time, game clock stopped');
  check(dist(a.cam, b.cam) > 0.3, 'freeze: the camera still moves (orbit)');
  await h.shot('04-freeze-orbit');
  await cmd('bullettime off; cam chase');
  check(await until('return g.ctx.engine.timeScale === 1', 10000), 'unfreeze back to 1.0');

  // ── 3: auto slow-mo (synthetic F01 `blast` events 300 m ahead of the camera) ──
  await cmd('autoslowmo on');
  const emit = (tier, d) =>
    h.game(
      `const c = g.ctx.engine.camera.position; const f = c.clone(); g.ctx.engine.camera.getWorldDirection(f); f.y = 0; f.normalize(); const p = c.clone().addScaledVector(f, ${d}); p.y = g.ctx.world.groundHeightAt(p.x, p.z); g.ctx.events.emit('blast', { position: p, tier: '${tier}', radius: 40, style: 'auto' }); return true;`,
    );
  const n0 = (await st()).autoCount;
  await emit('medium', 300);
  await h.wait(300);
  check((await st()).autoCount === n0, 'no auto dip for a medium blast');
  await emit('huge', 300);
  await h.wait(250);
  const s3 = await st();
  log('after huge', s3);
  check(s3.autoCount === n0 + 1 && s3.autoActive && s3.effective < 0.9, 'one auto dip for a huge blast at 300 m');
  await h.shot('05-auto');
  await emit('huge', 300);
  await h.wait(250);
  check((await st()).autoCount === n0 + 1, 'never twice within 5 s');
  await until(`${SM} return sm.clock - sm.lastAutoAt > 5.2 && !sm.autoActive`, 40000);
  await emit('huge', 900);
  await h.wait(250);
  check((await st()).autoCount === n0 + 1, 'no auto dip for a huge blast 900 m away');
  await emit('huge', 300);
  await h.wait(250);
  check((await st()).autoCount === n0 + 2, 'dips again after the cooldown');
  check(await until('return !gca.json().features.slowmo.autoActive && g.ctx.engine.timeScale === 1', 20000), 'auto dip releases back to 1.0');

  // ── ghosts: a fast jumbo in bullet time ──
  await cmd('fly jumbo agl 90 speed 150');
  await h.wait(3000);
  await cmd('bullettime on 0.1');
  await h.wait(2000);
  const sg = await st();
  log('ghosts', sg);
  check(sg.ghosts > 0, 'after-images behind the fast jumbo');
  await h.shot('06-ghosts-chase');
  await cmd('cam orbit');
  await h.wait(1800);
  await h.shot('07-ghosts-orbit');
  await cmd('bullettime off; car');
  await h.wait(2500);

  // ── 5 (desktop): K / Shift+K / Alt+wheel. ?agent keeps K for its freeze until U01, so hide the agent meanwhile ──
  await h.game('g.__agent = g.ctx.agent; g.ctx.agent = undefined; return 1');
  await page.keyboard.press('KeyK');
  await h.wait(600);
  check(await h.game(`${SM} return sm.on && !sm.frozen`), 'K → bullet time');
  await page.keyboard.down('ShiftLeft');
  await page.keyboard.press('KeyK');
  await page.keyboard.up('ShiftLeft');
  await h.wait(600);
  check(await h.game(`${SM} return sm.frozen && g.ctx.engine.timeScale === 0`), 'Shift+K → freeze');
  await page.mouse.move(640, 360);
  await page.keyboard.down('AltLeft');
  await page.mouse.wheel(0, -120);
  await h.wait(120);
  await page.mouse.wheel(0, -120);
  await page.keyboard.up('AltLeft');
  await h.wait(600);
  check(await h.game(`${SM} return !sm.frozen && Math.abs(sm.target - 0.04) < 1e-3`), 'Alt+wheel up ×2 from frozen → 4 %');
  await h.shot('08-keys');
  await page.keyboard.press('KeyK');
  await h.wait(400);
  check(await h.game(`${SM} return !sm.on`), 'K again → off');
  await h.game('g.ctx.agent = g.__agent; return 1');
  log('RESULT', fails.length ? `FAILED: ${fails.join(' | ')}` : 'ALL PASS');
}
