// R04 dense traffic: city density + red lights + gaps, highway pileup in fog, blast panic, origin shift.
// node scripts/smoke.mjs --tag T5-r04 --params "agent" --script scripts/scenarios/r04.mjs --seconds 2
export default async function (page, h) {
  const say = async (label, js) => {
    const r = await h.game(js);
    console.log(`\n===== ${label}\n${typeof r === 'string' ? r : JSON.stringify(r)}`);
    return r;
  };
  const T = `const T = window.__traffic || g.ctx.traffic || g.ctx.features?.traffic; const sim = T.sim, net = T.net, o = g.ctx.origin.offset;`;
  await h.wait(3000);
  await say('stats at spawn', `${T} return T.describe() + ' · multi_draw ' + g.ctx.engine.renderer.extensions.has('WEBGL_multi_draw');`);

  // ── 1. city at Normal: a signalised intersection approach ──
  await say('to signal', `${T}
    const data = g.ctx.world.data;
    const nodes = data.roads.nodes.filter((n) => n.trafficLight && n.edges.length >= 4).sort((a, b) => (a.p.x + 20) ** 2 + (a.p.z + 40) ** 2 - ((b.p.x + 20) ** 2 + (b.p.z + 40) ** 2));
    const n = nodes[0];
    let e = null;
    for (const id of n.edges) { const ed = data.roads.edges[id]; if (ed.kind !== 'lot' && ed.points.length >= 2) { e = ed; break; } }
    const other = data.roads.nodes[e.a === n.id ? e.b : e.a];
    const dx = n.p.x - other.p.x, dz = n.p.z - other.p.z, L = Math.hypot(dx, dz), ux = dx / L, uz = dz / L;
    const back = Math.min(50, L * 0.6), lat = (e.laneOffset ?? 1.6) + (e.laneW ?? 3.3) * (e.lanes >= 4 ? 1 : 0);
    const x = n.p.x - ux * back + -uz * lat, z = n.p.z - uz * back + ux * lat;
    g.game.teleportCar({ position: { x, y: n.p.y + 0.3, z }, yaw: Math.atan2(ux, uz) });
    window.__r04node = n.id;
    return 'node ' + n.id + ' at ' + n.p.x.toFixed(0) + ',' + n.p.z.toFixed(0) + ' edge ' + e.kind + ' lanes ' + e.lanes;`);
  await h.wait(6000);
  await h.shot('01-city-signal');
  const cityJs = `${T}
    let near400 = 0;
    for (let i = 0; i < sim.cap; i++) if (sim.flags[i] & 1 && sim.d2[i] < 400 * 400) near400++;
    let stoppedRed = 0, redFronts = 0, runRed = 0, minGap = 1e9, pairs = 0;
    for (const lane of net.lanes) {
      if (!lane || lane.n === 0) continue;
      const r = lane.road;
      for (let k = 0; k + 1 < lane.n; k++) {
        const a = lane.ids[k], b = lane.ids[k + 1];
        if ((sim.flags[a] | sim.flags[b]) & (64 | 128)) continue;
        const gap = sim.p[b] - sim.p[a] - sim.halfLen(a) - sim.halfLen(b);
        pairs++;
        if (gap < minGap) minGap = gap;
      }
      const J = lane.dir > 0 ? r.jB : r.jA;
      if (!J.signal) continue;
      const iEnd = lane.dir > 0 ? r.n : 0;
      const st = net.signalState(J, r.tx[iEnd], r.tz[iEnd], sim.time);
      const f = lane.ids[lane.n - 1];
      const toEnd = r.L - sim.p[f] - sim.halfLen(f);
      if (st === 2 && toEnd < J.box + 12) { redFronts++; if (sim.v[f] < 0.6) stoppedRed++; }
      if (st === 2 && toEnd < J.box - 1 && sim.v[f] > 3 && !(sim.flags[f] & 512)) runRed++;
    }
    return JSON.stringify({ near400, stoppedRed, redFronts, runRed, minGap: +minGap.toFixed(2), pairs, stats: T.stats });`;
  await say('city check', cityJs);
  await h.wait(5000);
  await h.shot('02-city-signal-later');
  await say('city check 2', cityJs);

  // ── 2. blast 50 m from a queue: panic within 150 m ──
  await say('blast', `${T}
    const v = g.ctx.vehicle.state.position;
    const fwd = g.ctx.vehicle.state.forward;
    const pos = v.clone().addScaledVector(fwd, 45); pos.y += 1;
    let before = 0; for (let i = 0; i < sim.cap; i++) if (sim.flags[i] & 1 && !(sim.flags[i] & 128) && Math.hypot(sim.x[i] - (pos.x + o.x), sim.z[i] - (pos.z + o.z)) < 150 && sim.v[i] > 2) before++;
    g.ctx.fx.explosion(pos, 1.2);
    g.ctx.events.emit('explosion', { position: pos, radius: 8, force: 1.5 });
    window.__r04blast = { x: pos.x + o.x, z: pos.z + o.z };
    return 'moving cars within 150 m before: ' + before;`);
  await h.wait(600);
  await h.shot('03-blast');
  await h.wait(2400);
  await say('panic check', `${T}
    const b = window.__r04blast;
    let inR = 0, panic = 0, slow = 0, swerved = 0;
    for (let i = 0; i < sim.cap; i++) {
      if (!(sim.flags[i] & 1) || sim.flags[i] & 128) continue;
      if (Math.hypot(sim.x[i] - b.x, sim.z[i] - b.z) > 150) continue;
      inR++;
      if (sim.flags[i] & 16) panic++;
      if (sim.v[i] < 1.5) slow++;
      if (Math.abs(sim.swerve[i]) > 0.5) swerved++;
    }
    return JSON.stringify({ inR, panic, slow, swerved, stats: T.stats });`);
  await h.shot('04-after-blast');

  // ── 3. highway: foggy pileup ──
  await say('to highway', `${T}
    const pose = g.ctx.highways.findRespawn(new g.ctx.engine.camera.position.constructor(0, 0, -1300), Math.PI, 2500);
    if (!pose) return 'no highway';
    g.game.teleportCar(pose);
    return JSON.stringify(pose);`);
  await h.wait(5000);
  await say('highway stats', `${T} return T.describe();`);
  await h.shot('05-highway');
  await say('pileup setup', `${T} return T.pileupSetup();`);
  await h.wait(1500);
  await h.hold('KeyW', 8000);
  await say('after gas', `${T} return T.describe();`);
  await h.shot('06-pileup-drive');
  for (let k = 0; k < 4; k++) {
    await h.wait(5000);
    await say('pileup t+' + (k + 1) * 5, `${T} return JSON.stringify(T.stats);`);
  }
  await h.shot('07-pileup');
  // look at the pileup from behind the jam
  await say('to pileup', `${T}
    let best = -1, bd = 1e9;
    const pp = g.ctx.vehicle.state.position;
    for (let i = 0; i < sim.cap; i++) if (sim.flags[i] & 1 && sim.flags[i] & (64 | 128)) { const d = Math.hypot(sim.x[i] - o.x - pp.x, sim.z[i] - o.z - pp.z); if (d < bd) { bd = d; best = i; } }
    if (best < 0) return 'no wrecks';
    const yaw = sim.yaw[best];
    const x = sim.x[best] - o.x - Math.sin(yaw) * 40, z = sim.z[best] - o.z - Math.cos(yaw) * 40;
    g.game.teleportCar({ position: { x, y: sim.y[best] + 0.5, z }, yaw });
    return 'wreck ' + best + ' ' + T.sim.kindId(best) + ' at ' + bd.toFixed(0) + ' m';`);
  await h.wait(3500);
  await h.shot('08-pileup-close');

  // ── 4. origin shift: no jumps, no duplicates ──
  await say('origin shift', `${T}
    const snap = () => { const a = []; for (let i = 0; i < sim.cap; i++) if (sim.flags[i] & 1) a.push([i, sim.x[i], sim.z[i]]); return a; };
    const before = snap();
    g.ctx.origin.shift(256, 128);
    const after = snap();
    let jumps = 0; const m = new Map(after.map((q) => [q[0], q]));
    for (const q of before) { const r = m.get(q[0]); if (r && Math.hypot(r[1] - q[1], r[2] - q[2]) > 3) jumps++; }
    return JSON.stringify({ before: before.length, after: after.length, jumps });`);
  await h.wait(1500);
  await say('after shift', `${T} return T.describe();`);
  await h.shot('09-after-shift');
}
