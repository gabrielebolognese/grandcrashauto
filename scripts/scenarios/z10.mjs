// Z10 auto quality governor: a page-side burn makes frames slow (outside the tick = looks GPU-bound, inside it = CPU-bound),
// then stops; the governor must go down on the right ladder, come back to 0, compile nothing, and rest while recording.
// node scripts/smoke.mjs --tag T1-z10 --quality high --params agent --script scripts/scenarios/z10.mjs --scenario none
// Timings are a quarter of the live ones and every wait ends early, so the scenario takes about a minute.
export default async function (page, h) {
  const out = [];
  const check = (name, ok, info = '') => { out.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  ${typeof info === 'string' ? info : JSON.stringify(info)}`); };
  const until = async (js, seconds) => {
    for (const t0 = Date.now(); Date.now() - t0 < seconds * 1000; await h.wait(400)) if (await h.game(js)) return true;
    return false;
  };
  const Q = `const q = g.ctx.quality, gov = q.governor, e = g.ctx.engine;`;
  await h.wait(5000);
  // the budget is set from this machine's own pace, so the result does not depend on how fast it is
  const idle = await h.game(`${Q}
    const c = g.CONFIG.quality; Object.assign(c.governor, { downAfter: 0.5, upAfter: 2, minGap: 0.75, quietS: 1, retryS: 4 });
    Object.assign(c.dynRes, { downAfter: 0.4, upAfter: 1 });
    q.resetGovernor('z10'); q.probing = false;
    const idle = e.stats.frameMs; q.base.targetFps = q.current.targetFps = 1000 / (idle * 1.7);
    const spin = (ms) => { for (const t = performance.now(); performance.now() - t < ms;); };
    const W = window.__z10 = { out: 0, inside: 0 };
    const loop = () => { spin(W.out); requestAnimationFrame(loop); }; requestAnimationFrame(loop);
    const upd = e.onUpdate; e.onUpdate = (a, b, d) => { spin(W.inside); upd(a, b, d); };
    return idle;`);
  if (!(idle < 45)) return console.log(`SKIP  this machine idles at ${idle} ms: a burn would pass the 100 ms frame clamp`);
  const state = `${Q} return { step: gov.step, bound: gov.bound, scale: e.getRenderScale(), counts: gov.json(true).counts, programs: e.renderer.info.programs.length, ms: e.stats.frameMs, js: e.stats.jsMs };`;
  const s0 = await h.game(state);

  await h.game(`window.__z10.out = ${idle * 1.6};`);
  check('GPU-like load: step ≤ -2', await until(`${Q} return gov.step <= -2;`, 14));
  const s1 = await h.game(state);
  check('  resolution went first, no simulation knob', s1.scale < s0.scale && !s1.counts.crowd && !s1.counts.bodies, s1);
  await h.game(`${Q} window.__z10.ps = q.current.particleScale; gov.onSpectacle();`);
  await h.wait(2000);
  check('spectacle keeps particleScale', await h.game(`${Q} return q.current.particleScale === window.__z10.ps;`));
  await h.game(`gca.film.start();`);
  const f = await h.game(`${Q} return { step: gov.step, scale: e.getRenderScale() };`);
  check('film: step 0, full resolution', f.step === 0 && f.scale === 1, f);
  await h.game(`gca.film.stop(); window.__z10.out = 0; window.__z10.inside = ${idle * 1.6};`);
  check('CPU load: a simulation knob goes first', await until(`${Q} return gov.counts[1] > 0;`, 10), await h.game(state));
  await h.game(`window.__z10.inside = 0;`);
  check('load gone: back to step 0', await until(`${Q} return gov.step === 0;`, 20), await h.game(state));
  await h.game(`${Q} q.setRecording(true); window.__z10.out = ${idle * 1.6};`);
  await h.wait(4000);
  check('recording mode: no step', await h.game(`${Q} return gov.step === 0;`));
  await h.game(`${Q} window.__z10.out = 0; q.setRecording(false);`);
  const s2 = await h.game(state);
  console.log(`programs ${s0.programs} → ${s2.programs} (governed steps must add none: compare with "perf hitches", other content may stream in)`);
  console.log(await h.game(`return gca.do('quality governor');`));
  console.log(`z10: ${out.filter(Boolean).length} / ${out.length} passed`);
  if (out.includes(false)) process.exitCode = 1;
}
