// Z00 plug-in infrastructure. Run with: --params "agent&featuretest"
// Checks: registry / help / json().features / spawn test.cube x5 sky (5 cubes falling) / HUD chip + key action /
// become plane ↔ car / time-scale holds / CONFIG.features; then reloads with ?featuretest=dupes&only=dupes to show the
// duplicate-binding boot errors (both owners) and that ?only= creates only that feature.
export default async function (page, h) {
  await h.wait(2000);
  const say = async (label, js) => {
    const r = await h.game(js);
    console.log(`\n===== ${label}\n${typeof r === 'string' ? r : JSON.stringify(r, null, 1)}`);
    return r;
  };
  await say('panel off', `return gca.do("panel off; day; weather clear")`);
  await say('features + control', `const j = gca.json(); return { features: j.features, control: j.control, names: j.featureNames, ctxFeatures: Object.keys(g.ctx.features), config: Object.keys(g.CONFIG.features) }`);
  await say('help has registered', `const t = gca.help(); return { testping: t.includes('testping'), become: t.includes('become <id>'), tail: t.slice(t.indexOf('REGISTERED')) }`);
  await say('registry', `return gca.do("registry")`);
  await say('keys', `return gca.do("keys")`);
  // spawn 5 cubes from the sky in front of the car
  await say('spawn', `return gca.do("spawn test.cube x5 sky")`);
  await h.wait(900);
  await h.shot('01-cubes-falling');
  await h.wait(900);
  await h.shot('02-cubes-lower');
  await say('cubes', `return gca.json().features.test`);
  // HUD chip + key action
  await say('chip', `const b = document.querySelector('[data-id="test.ping"]'); return { exists: !!b, hidden: b?.hidden, kbd: b?.querySelector('kbd')?.textContent }`);
  await page.keyboard.press('F9');
  await h.wait(400);
  await say('ping via F9', `return gca.json().features.test`);
  await say('ping via chip', `const b = document.querySelector('[data-id="test.ping"]'); const r = b.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }`).then(async (p) => {
    if (p && p.x) {
      await page.mouse.click(p.x, p.y);
      await h.wait(400);
    }
  });
  await say('after chip', `return gca.json().features.test`);
  await h.shot('03-chip');
  // time-scale holds: min(holds) x dip
  await say('timescale', `g.game.holdTimeScale('z00', 0.5); const a = g.ctx.engine.timeScale; g.game.holdTimeScale('z00b', 0.25); const b = g.ctx.engine.timeScale; g.game.holdTimeScale('z00', null); g.game.holdTimeScale('z00b', null); return { a, b, after: g.ctx.engine.timeScale }`);
  // become: plane and back to the car (falls from the sky)
  await say('become jumbo', `return gca.do("become plane.jumbo")`);
  await h.wait(3500);
  await say('control (plane)', `return gca.json().control`);
  await h.shot('04-become-jumbo');
  await say('become car', `return gca.do("become car")`);
  await h.wait(1500);
  await say('control (car)', `const j = gca.json(); return { control: j.control, car: j.car, y: g.ctx.vehicle.state.position.y }`);
  await h.shot('05-car-falls');
  await say('teleport registered place', `return gca.do("teleport test.plaza")`);
  await h.wait(2500);
  await say('after teleport', `const p = g.ctx.vehicle.state.position, o = g.ctx.origin.offset; return { x: p.x + o.x, z: p.z + o.z }`);
  await say('try', `return gca.do("try core.featuretest")`);
  await h.wait(1200);
  await h.shot('06-try');
  await say('overlay (should be empty)', `return document.getElementById('debug-errors')?.innerText ?? ''`);

  // ── reload: duplicates + ?only ──
  const url = new URL(page.url());
  url.searchParams.set('featuretest', 'dupes');
  url.searchParams.set('only', 'dupes');
  await page.goto(url.toString().replace(/=(&|$)/g, '$1'));
  await page.waitForFunction(() => window.__game?.game?.state && window.__game.game.state !== 'boot' && window.__game.game.settling !== true, null, { timeout: 180000 });
  await h.wait(1500);
  await say('only=dupes features', `return Object.keys(g.ctx.features)`);
  await say('dupes overlay', `return document.getElementById('debug-errors')?.innerText ?? '(no overlay)'`);
  await h.shot('07-dupes-overlay');
}
