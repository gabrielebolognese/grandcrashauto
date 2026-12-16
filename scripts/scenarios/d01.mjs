// D01 · Destruction core: legacy bridge + dedupe (explode / damage blast = exactly one hit each), the TRY IT chain
// reaction of six propane spheres, hot debris + drivable rubble, settle after 20 s, floating-origin round trip,
// 50× blast + restore (no leaks).
//   node scripts/smoke.mjs --tag T6-d01 --script scripts/scenarios/d01.mjs
export default async function (page, h) {
  const R = {};
  const cmd = (c) => h.game(`const d = g.ctx.damage; return d && d.command ? d.command(${JSON.stringify(c)}) : (window.gca ? gca.do('damage ' + ${JSON.stringify(c)}) : 'no damage')`);
  const stats = () => h.game('const d = g.ctx.damage; return d ? { ...d.stats, pending: d.pendingCount, clock: +d.clock.toFixed(2) } : null');
  const log = (k, v) => {
    R[k] = v;
    console.error(`[d01] ${k}: ${JSON.stringify(v)}`);
  };
  await h.wait(1500);
  log('boot', await stats());
  // downtown, midday, clear sky
  await h.game(`const p = g.ctx.world.data.pois.find((q) => q.id === 'downtown'); g.ctx.env.setTime?.(12.5);
    g.ctx.game.teleportCar({ position: { x: p.pose.position.x, y: p.pose.position.y, z: p.pose.position.z }, yaw: p.pose.yaw }); return 1`);
  await h.wait(3500);

  // 1) car explode → exactly one hit (legacy bridge)
  let s0 = await stats();
  await page.keyboard.press('KeyX');
  await h.wait(1500);
  let s1 = await stats();
  log('explodeHits', s1.hits - s0.hits);
  await page.keyboard.press('KeyR');
  await h.wait(3500);

  // 2) damage blast in the open → exactly one hit (apply + guarded legacy event)
  s0 = await stats();
  log('blastReply', await cmd('blast ahead 30 r 6 power 8'));
  await h.wait(800);
  s1 = await stats();
  log('blastHits', s1.hits - s0.hits);

  // 3) TRY IT: six propane spheres, one blast, the chain runs by itself (slow-mo to film it)
  log('tanks', await cmd('tanks 6 ahead 40'));
  await h.wait(1500);
  await h.shot('00-tanks');
  s0 = await stats();
  await h.game('g.ctx.game.slowMo(0.45, 7); return 1');
  log('chainBlast', await cmd('blast ahead 40 r 8 power 10'));
  await h.wait(900);
  await h.shot('01-chain');
  await h.wait(900);
  await h.shot('01b-chain');
  await h.wait(1300);
  await h.shot('01c-chain');
  await h.wait(5000);
  s1 = await stats();
  log('chainDestroyed', s1.destroyed - s0.destroyed);
  log('destroyedTotal', s1.destroyed);
  log('afterChain', s1);
  await h.shot('02-rubble');

  // 4) a drivable rubble pile + a burst of hot chunks
  log('pile', await cmd('pile ahead 16 size 9'));
  log('debris', await cmd('debris 24 ahead 24'));
  await h.wait(1400);
  await h.shot('03-hot');

  // 5) 20 s later: every body settled, the rubble instances stay
  await h.wait(20000);
  log('after20', await stats());
  await h.shot('04-settled');

  // 6) floating origin round trip: settled debris + rubble keep their ABSOLUTE positions
  const snap = `const d = g.ctx.damage, o = g.ctx.origin.offset, out = [];
    for (const m of d.debris.meshes) { const a = m.mesh.instanceMatrix.array, rp = m.mesh.parent.position;
      for (let i = 0; i < Math.min(m.count, 6); i++) out.push([a[i*16+12] + rp.x + o.x, a[i*16+13] + rp.y, a[i*16+14] + rp.z + o.z]); }
    const rm = d.rubble.mesh; if (rm) { const a = rm.instanceMatrix.array, rp = rm.parent.position;
      for (let i = 0; i < rm.count; i++) out.push([a[i*16+12] + rp.x + o.x, a[i*16+13] + rp.y, a[i*16+14] + rp.z + o.z]); }
    return out;`;
  const before = await h.game(snap);
  const shifts0 = await h.game('return g.ctx.origin.shifts');
  await h.game('g.ctx.origin.shift(3072, 0); return 1');
  await h.wait(2000); // the game shifts back by itself (the focus is > 2 km from the local origin)
  const after = await h.game(snap);
  const shifts1 = await h.game('return g.ctx.origin.shifts');
  let maxErr = 0;
  for (let i = 0; i < Math.min(before.length, after.length); i++) for (let k = 0; k < 3; k++) maxErr = Math.max(maxErr, Math.abs(before[i][k] - after[i][k]));
  log('originShift', { points: before.length, after: after.length, shifts: shifts1 - shifts0, maxErr: +maxErr.toFixed(4) });
  await h.shot('05-after-shift');

  // 7) 50× (blast + debris + pile + restore): back to zero, heap flat
  const heap = () => h.game('return performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1e5) / 10 : null');
  let heap0 = null;
  for (let i = 0; i < 50; i++) {
    await cmd('blast ahead 30 r 12 power 14');
    await cmd('debris 10 ahead 30');
    await cmd('pile ahead 30 size 6');
    await h.wait(120);
    await cmd('restore');
    if (i === 0) heap0 = await heap();
  }
  await h.wait(600);
  log('loop', { ...(await stats()), heap0, heap1: await heap() });
  await h.shot('06-restored');
  console.error('[d01] RESULT ' + JSON.stringify(R));
}
