// E03 · Lightning vs planes. Run with --params "agent&debug" (gca + debug overlay).
// Shots: 01-realm (branching bolts, lit clouds) · 02-corona (blue wingtips) · 03-hit (bolt touching the plane)
//        04-engine-fire · 05-wing-off · 06-plaza (crowd strike) · 07-magnet (status after 30 s of magnet)
export default async function (page, h) {
  const log = (label, v) => console.error(`[e03] ${label}: ${typeof v === 'string' ? v : JSON.stringify(v)}`);
  const gdo = async (cmd) => {
    const r = await h.game(`return gca.do(${JSON.stringify(cmd)})`);
    log(cmd, String(r).split('\nFORECAST')[0].slice(0, 400));
    return r;
  };
  const status = async () => JSON.parse(await h.game(`return gca.do("lightning status").split('→ ')[1].split('\\nFORECAST')[0]`));
  const plane = () => h.game(`const p = g.ctx.planes, t = p.currentTracked; return { engines: p.state.engines.map((e) => e.status), broken: t ? [...t.brokenJoints] : [], tailLost: p.state.damage.tailLost, crashed: p.crashed, agl: Math.round(p.state.altitudeAgl) }`);

  await h.wait(2500);
  await gdo('weather storm; time 18:40; fly jumbo agl 420 speed 150 over city');
  await h.wait(2500);
  await gdo('alt 420');

  // 01: storm strikes ahead of the plane (branching bolts, the sky flashes)
  await h.game(`const S = g.ctx.features.stormstrike, P = g.ctx.planes.state, f = P.forward;
    const T = (d, s) => { const x = P.position.x + f.x * d - f.z * s, z = P.position.z + f.z * d + f.x * s; S.strike({ to: new g.ctx.planes.state.position.constructor(x, 0, z), crawler: true }); };
    T(900, -250); T(1300, 380); T(700, 120);`);
  await gdo('run 0.22');
  await h.shot('01-realm');
  await gdo('go');
  await h.wait(1200);

  // 02: St. Elmo's fire on the wingtips (warned strike, frozen mid-warning)
  await gdo('lightning strike plane wingl3');
  await gdo('run 0.9');
  await h.shot('02-corona');
  await gdo('go');
  await h.wait(2500);

  // 03: a bolt straight into the plane (no warning), frozen while it touches
  await gdo('lightning strike plane wingr3 nowarn');
  await gdo('run 0.16');
  await h.shot('03-hit');
  await gdo('go');
  await h.wait(800);
  log('after 03', await plane());

  // 04: engine 2 takes two bolts → fire
  await gdo('lightning strike plane engine2 nowarn');
  await h.wait(1200);
  await gdo('lightning strike plane engine2 nowarn');
  await h.wait(2500);
  log('after engine', await plane());
  await h.shot('04-engine-fire');

  // 05: the left wing tip, then the fin (tail lost)
  await gdo('lightning strike plane wingl3 nowarn');
  await h.wait(1000);
  await gdo('lightning strike plane wingl3 nowarn');
  await h.wait(1500);
  await gdo('lightning strike plane fin nowarn');
  await h.wait(1000);
  await gdo('lightning strike plane fin nowarn');
  await h.wait(2000);
  log('after wing+tail', await plane());
  log('status', await status());
  await h.shot('05-wing-off');

  // superbolt with total charge ≥ 3.5 → fuel tank explosion through the breakup
  await gdo('lightning strike plane super nowarn');
  await h.wait(2500);
  log('after superbolt', await plane());
  log('status', await status());

  // magnet: a fresh plane, struck again and again
  await gdo('fly airliner agl 900 speed 150 over city');
  await h.wait(2000);
  await gdo('alt 900; lightning magnet on');
  const t0 = await h.game('return gca.json().t');
  for (let i = 0; i < 6; i++) {
    await h.wait(5000);
    const st = await status();
    const t = await h.game('return gca.json().t');
    log(`magnet +${(t - t0).toFixed(1)} s`, { strikes: st.strikes, last: st.lastTarget, plane: st.plane, fails: st.failures.slice(-3) });
  }
  await h.shot('07-magnet');
  await gdo('lightning magnet off');

  // 06: a crowd in the city: the bolt lands among the people
  await gdo('car');
  await h.wait(1500);
  const crowd = await h.game(`const s = g.ctx.npcs.crowdSpots?.() ?? []; const c = g.ctx.engine.camera.position; let b = null, bd = 1e9;
    for (const x of s) { const d = Math.hypot(x.x - c.x, x.z - c.z); if (x.count >= 4 && d < bd) { bd = d; b = x; } } return b;`);
  log('crowd', crowd);
  if (crowd) {
    await h.game(`const v = g.ctx.vehicle; const x = ${crowd.x}, z = ${crowd.z}; const gy = g.ctx.world.groundHeightAt(x + 30, z + 30);
      g.game.teleportCar({ position: { x: x + 30, y: gy + 0.5, z: z + 30 }, yaw: Math.atan2(-30, -30) });`);
    await h.wait(3000);
    await h.game(`const S = g.ctx.features.stormstrike; const p = g.ctx.engine.camera.position.clone(); p.set(${crowd.x}, g.ctx.world.groundHeightAt(${crowd.x}, ${crowd.z}), ${crowd.z}); S.strike({ to: p });`);
    await gdo('run 0.2');
    await h.shot('06-plaza');
    await gdo('go');
    await h.wait(1500);
    await h.shot('06b-plaza-after');
  }
  log('final status', await status());
  const info = await h.game('const r = g.ctx.engine.renderer.info.render; return { calls: r.calls, tris: r.triangles }');
  log('render', info);
}
