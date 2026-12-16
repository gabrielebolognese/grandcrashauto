// X01 · Weapon system & wheel. Run: node scripts/smoke.mjs --tag T7-x01 --params "agent" --mobile --script scripts/scenarios/x01.mjs
// MG tracers + sparks · rocket at the nearest parked car · state in gca.json() · wheel (PC: hold Z / phone: long-press)
// · reset clears projectiles · sustained fire keeps heap / draw calls flat · flying a jumbo, MG on a sky plane.
export default async function (page, h) {
  const say = async (label, js) => console.log(`\n===== ${label}\n` + (await h.game(js)));
  const mobile = (await page.evaluate(() => window.innerWidth)) < 900;
  await h.wait(2500);
  await say('state', 'return JSON.stringify(gca.json().features?.weapons)');
  await say('list', 'return gca.do("weapon list")');

  // 1) MG: tracers + sparks
  await say('mg', 'return gca.do("gas 1.5; weapon mg; aim off; trigger 2.5")');
  await h.wait(900);
  await h.shot('01-mg');
  await h.wait(1600);

  // 2) rocket at the nearest parked car: trail, then the blast
  await say('rocket', 'return gca.do("weapon rocket; aim nearest car; trigger tap")');
  await h.wait(250);
  await h.shot('02-rocket');
  await h.wait(900);
  await h.shot('03-boom');
  await say('after rocket', 'return JSON.stringify(gca.json().features?.weapons)');
  await h.game('gca.do("aim off")');

  // 3) the wheel
  if (!mobile) {
    await page.mouse.move(640, 360);
    await page.keyboard.down('KeyZ');
    await h.wait(500);
    await page.mouse.move(760, 470, { steps: 4 });
    await h.wait(400);
    await h.shot('04-wheel');
    await page.keyboard.up('KeyZ');
    await h.wait(300);
  } else {
    const box = await page.locator('.wpn-wpn').boundingBox();
    if (box) {
      const x = box.x + box.width / 2, y = box.y + box.height / 2;
      await page.mouse.move(x, y);
      await page.mouse.down();
      await h.wait(800);
      await page.mouse.move(x - 40, y - 110, { steps: 5 });
      await h.wait(300);
      await h.shot('04-wheel');
      await page.mouse.up();
      await h.wait(300);
    } else console.log('no .wpn-wpn chip on mobile');
    await h.shot('04b-touch-layout');
  }
  await say('after wheel', 'return gca.do("weapon")');

  // 4) everything at once + sticky bombs, then Reset clears every projectile
  await say('sticky', 'return gca.do("weapon stickyBomb; trigger tap 3")');
  await h.wait(900);
  await say('chord', 'return gca.do("weapon rocket; trigger both 1.4")');
  await h.wait(1800);
  await h.shot('05-chord');
  await say('live before reset', 'return gca.json().features.weapons.live');
  await page.keyboard.press('KeyR');
  await h.wait(2200);
  await say('live after reset', 'return gca.json().features.weapons.live');

  // 5) sustained fire: heap + draw calls stay flat
  const sample = 'const c = g.ctx; return JSON.stringify({ heap: performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1e6) : null, calls: c.engine.stats.calls, tris: c.engine.stats.triangles, live: c.weapons.live })';
  await say('minigun t0', 'gca.do("weapon minigun; trigger 14"); ' + sample);
  await h.wait(4000);
  await say('minigun t4', sample);
  await h.wait(5000);
  await h.shot('06-minigun');
  await say('minigun t9', sample);
  await h.wait(5500);
  await say('minigun t14', sample);

  if (mobile) return;
  // 6) flying a jumbo next to a sky plane: MG on it until parts break
  const sky = await h.game(`const M = g.ctx.missiles, o = g.ctx.origin.offset;
    const s = M.sky.filter((p) => !p.hit && p.type !== 'prop').sort((a, b) => a.alt - b.alt)[0];
    if (!s) return null;
    const r = s.heading * Math.PI / 180, back = 380;
    const ax = s.ax - Math.sin(r) * back + Math.cos(r) * 60, az = s.az + Math.cos(r) * back + Math.sin(r) * 60;
    const gy = g.ctx.world.groundHeightAt(ax - o.x, az - o.z) || 0;
    return { id: s.id, ax: Math.round(ax), az: Math.round(az), agl: Math.round(s.alt - gy), hdg: Math.round(s.heading), speed: Math.round(s.speed) };`);
  console.log('\n===== sky target ' + JSON.stringify(sky));
  if (!sky) return;
  await say('fly', `return gca.do("fly jumbo at ${sky.ax} ${sky.az} agl ${sky.agl} heading ${sky.hdg} speed ${sky.speed}")`);
  await h.wait(1500);
  await say('plane state', 'return JSON.stringify(gca.json().features?.weapons)');
  await say('mg plane', `return gca.do("weapon mg; aim #${sky.id}; trigger 3.5")`);
  await h.wait(1200);
  await h.shot('07-plane-mg');
  await h.wait(3500);
  await say('sky hit', `const p = g.ctx.missiles.sky.find((x) => x.id === ${sky.id}); return JSON.stringify({ hit: p?.hit, weapons: gca.json().features.weapons })`);
  await h.shot('08-plane-hit');
  await say('rocket plane', `return gca.do("weapon homing; aim #${sky.id}; trigger tap 2")`);
  await h.wait(2500);
  await h.shot('09-plane-homing');
}
