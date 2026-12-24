// FR-0025: a hit on the flown plane, cockpit and chase. Run with --scenario none --params "agent&seed=7".
export default async function (page, h) {
  await page.setViewportSize({ width: 540, height: 960 }); // the shape of the videos
  const run = (c) => h.game(`return g.ctx.commands.run(${JSON.stringify(c)})`);
  const info = async (n) => console.error(`[hit] ${n} ` + JSON.stringify(await h.game(`const P = g.ctx.features.planehit; const p = g.ctx.planes; return { s: P.state(), kmh: Math.round(p.state.airspeedKmh), agl: Math.round(p.state.altitudeAgl), view: g.ctx.cameraRig.view, crashed: p.crashed };`)));
  // step game time exactly, then hold it for the screenshot
  const at = async (cmd, s, name) => {
    await run(`${cmd}; run ${s}`);
    for (let i = 0; i < 60 && !(await h.game('return !!window.gca && window.gca.json().frozen !== false')); i++) await h.wait(250);
    await info(name);
    await h.shot(name);
  };
  console.error('[hit] ' + JSON.stringify(await run('director off; autoslowmo off; day; weather clear; fly hammerhead agl 600 speed 520 kmh heading w at -10200 -300')));
  await h.wait(5000);
  await run('cam cockpit');
  await at('blast medium here visual', 0.12, '1-cockpit-flash');
  await at('go', 1.0, '2-cockpit-glance');
  await at('go', 3.2, '3-cockpit-front');
  await run('cam chase');
  await at('go', 0.8, '4-chase-burning');
  await at('hit me wing left big', 0.15, '5-chase-flash');
  await at('go', 1.6, '6-chase-two');
}
