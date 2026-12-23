// TODO-Z04-c: far towns (far silhouette vs the real town, day + night) and far ships (impostor card vs LOD 2 mesh, close + at the size cards are used).
// node scripts/smoke.mjs --tag T1-z04c --gpu --params agent --script scripts/scenarios/z04-look.mjs  → .smoke/z04-look/{ships-close,ships-real,towns}.png + log.txt
import { writeFileSync, mkdirSync } from 'node:fs';
const OUT = '.smoke/z04-look/';
mkdirSync(OUT, { recursive: true });
const LIB = `
const W = window.__z ??= {};
const e = g.ctx.engine, r = e.renderer;
const off = () => g.ctx.origin.offset;
// ABSOLUTE camera, render to the canvas, copy a centred crop (cw x ch px) scaled to dw x dh
W.snap = (p, t, fov, cw, ch, dw, dh) => {
  const o = off(), c = e.camera.clone();
  c.position.set(p[0] - o.x, p[1], p[2] - o.z); c.up.set(0, 1, 0); c.lookAt(t[0] - o.x, t[1], t[2] - o.z);
  c.fov = fov; c.updateProjectionMatrix(); c.updateMatrixWorld(true);
  const rt = r.getRenderTarget(); r.setRenderTarget(null); r.clear(); r.render(e.scene, c);
  const s = r.domElement, k = s.height / 720;
  const d = document.createElement('canvas'); d.width = dw; d.height = dh;
  const x = d.getContext('2d'); x.imageSmoothingEnabled = cw * k > dw;
  x.drawImage(s, (s.width - cw * k) / 2, (s.height - ch * k) / 2, cw * k, ch * k, 0, 0, dw, dh);
  r.setRenderTarget(rt); return d;
};
W.sheets ??= {};
W.put = (sheet, col, row, cols, rows, cw, ch, d, label) => {
  let s = W.sheets[sheet];
  if (!s) { s = W.sheets[sheet] = document.createElement('canvas'); s.width = cols * cw; s.height = rows * ch; }
  const x = s.getContext('2d'); x.drawImage(d, col * cw, row * ch);
  x.font = '12px sans-serif'; x.fillStyle = '#000'; x.fillText(label, col * cw + 5, row * ch + 14); x.fillStyle = '#ff0'; x.fillText(label, col * cw + 4, row * ch + 13);
};
`;
const TYPES = ['liner', 'container', 'carrier', 'tanker', 'ferry', 'yacht'];
export default async function (page, h) {
  const log = [];
  const say = (n, v) => { log.push(n + ': ' + (typeof v === 'string' ? v : JSON.stringify(v))); console.log(log[log.length - 1]); writeFileSync(OUT + 'log.txt', log.join('\n')); };
  const t0 = Date.now();
  // a page command that doesn't answer in 60 s is logged and skipped: a stall never eats the whole run
  const ask = (js) => {
    let t;
    return Promise.race([h.game(js), new Promise((_, no) => (t = setTimeout(no, 60000, new Error('no answer in 60 s'))))]).finally(() => clearTimeout(t));
  };
  const step = async (n, js) => { try { const v = await ask(LIB + js); if (v !== undefined) say(n + ' @' + ((Date.now() - t0) / 1000 | 0) + 's', v); return v; } catch (err) { say(n + ' FAILED', String(err?.message ?? err).slice(0, 500)); } };
  const dump = async (n) => {
    try {
      const u = await ask(`const s = window.__z?.sheets?.['${n}']; return s ? s.toDataURL('image/png') : null`);
      if (u) writeFileSync(OUT + n + '.png', Buffer.from(u.split(',')[1], 'base64')); else say(n, 'no sheet');
    } catch (err) { say('dump ' + n, String(err).slice(0, 200)); }
  };
  await step('setup', `g.CONFIG.features.lod.towns.maxHaze = 2; g.CONFIG.features.ships.cards = true; g.CONFIG.features.ships.cardShare = 50;
    return [r.domElement.width, r.domElement.height, g.ctx.quality.gpuName, gca.do('day; weather clear')];`);
  await step('spawn', `return ${JSON.stringify(TYPES)}.map((t, i) => gca.do('ship spawn ' + t + ' at ' + (-1500 + i * 900) + ' 7400 heading ' + (i % 2 ? 60 : 90) + ' anchored'));`);
  for (let i = 0; i < 40; i++) {
    await h.wait(1500);
    const ok = await ask(`const L = g.ctx.lod.stats, ft = g.ctx.features.lod.towns; const n = g.ctx.features.ships.recs.filter((r) => r.spawned && g.ctx.lod.impostorReady('ships.' + r.type)).length;
      return n >= ${TYPES.length} && ft.shown.length > 0 && !L.levels[4]`).catch(() => false);
    if (ok) break;
  }
  await step('state', `return [gca.do('lod'), gca.do('ships stats'), g.ctx.features.ships.recs.filter((r) => r.spawned).map((r) => [r.type, r.ax | 0, r.az | 0, !!r.rail, r.dist | 0])];`);
  // rows = types; close: 4 columns (card / mesh day, card / mesh night). real: the size cards are really used at (32 px), 2 angles
  const ships = (mode, night) => step('ships ' + mode + (night ? ' night' : ' day'), `
    const types = ${JSON.stringify(TYPES)}, m = ${mode === 'card' ? 0 : 1}, n = ${night ? 1 : 0};
    const out = [];
    types.forEach((ty, i) => {
      const s = g.ctx.features.ships.recs.find((q) => q.spawned && q.type === ty); if (!s) return out.push('missing ' + ty);
      const R = g.ctx.features.ships.factory?.template(ty)?.radius ?? 160;
      const lab = ty + ' ${mode} ${night ? 'night' : 'day'}';
      const at = (a, d, y) => [s.ax + Math.sin(a) * d, y, s.az + Math.cos(a) * d];
      const T = [s.ax, 15, s.az];
      W.put('ships-close', m + n * 2, i, 4, types.length, 400, 190, W.snap(at(s.yaw + 1.2, R * 7, R * 0.9), T, 20, 1280, 608, 400, 190), lab);
      const D = (R * 720) / Math.tan(Math.PI / 6) / 31;
      [[1.2, 120], [0.35, 700], [2.0, 2500]].forEach(([a, y], j) =>
        W.put('ships-real', j * 2 + m, i + n * types.length, 6, types.length * 2, 240, 120, W.snap(at(s.yaw + a, D, y), T, 60, 60, 30, 240, 120), lab));
    });
    return out;`);
  const pose = `const T = W.town; const at = [T.ax + T.ux * 1000, T.y + 330, T.az + T.uz * 1000], to = [T.ax, T.y, T.az];`;
  const town = (what, night) => step('town ' + what + (night ? ' night' : ' day'), `if (!W.town) return 'no town'; ${pose}
    W.put('towns', ${what === 'far' ? 0 : 1}, ${night ? 1 : 0}, 2, 2, 800, 450, W.snap(at, to, 40, 1280, 720, 800, 450), 'town ${what} ${night ? 'night' : 'day'}');`);
  await step('pick town', `const c = e.camera.position, o = off(); const t = g.ctx.features.lod.towns.shown[0]; if (!t) return 'none';
    const dx = c.x + o.x - t.ax, dz = c.z + o.z - t.az, k = Math.sqrt(dx * dx + dz * dz); W.town = { key: t.key, ax: t.ax, az: t.az, y: t.y, ux: dx / k, uz: dz / k }; return [W.town, k | 0, t.n];`);
  await ships('card', false);
  await town('far', false);
  await dump('ships-close'); await dump('ships-real'); await dump('towns');
  await step('mesh', `g.CONFIG.features.ships.cards = false;`); await h.wait(1500);
  await ships('mesh', false);
  await dump('ships-close'); await dump('ships-real');
  await step('night', `return gca.do('night')`); await h.wait(5000);
  await step('night?', `return [g.ctx.env.weather?.kind, g.ctx.features.lod.towns.stats];`);
  await ships('mesh', true);
  await town('far', true);
  await step('cards', `g.CONFIG.features.ships.cards = true;`); await h.wait(2500);
  await ships('card', true);
  await dump('ships-close'); await dump('ships-real'); await dump('towns');
  // the real town from the same pose
  await step('go', `return W.town ? gca.do('teleport at ' + (W.town.ax + W.town.ux * 500 | 0) + ' ' + (W.town.az + W.town.uz * 500 | 0)) : 'no town'`);
  for (let i = 0; i < 25; i++) { await h.wait(1500); if (await ask(`return !!g.ctx.features.towns.nearest().find((t) => t.key === window.__z.town?.key)`).catch(() => false)) break; }
  await h.wait(5000);
  await town('real', true);
  await step('day', `return gca.do('day')`); await h.wait(5000);
  await town('real', false);
  await dump('towns');
  // as the player sees it: a jet at 900 m, the default haze limit
  await step('jet', `g.CONFIG.features.lod.towns.maxHaze = 0.96; g.CONFIG.features.ships.cardShare = 0.25; return gca.do('fly jet agl 1500 heading n')`);
  await h.wait(5000);
  await step('jet state', `return gca.do('lod')`);
  await h.shot('jet');
}
