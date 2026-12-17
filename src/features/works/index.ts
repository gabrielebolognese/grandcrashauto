/**
 * T5-N06 · Viaduct Works: new elevated highways under construction beside ~1 in 6 long highway edges. Concrete piers
 * 30–70 m tall, a finished deck that ends in mid-air (or two decks with a jumpable gap), the Launcher (a 120 m, 600 t
 * walking girder machine) laying a 900 t precast span every cycle: the deck grows while you play. Cut a pier, drop the
 * girder on the old road, topple the Launcher, or unzip the whole deck behind you and outrun it.
 * Code: pure placement src/highway/net/works.ts (+ the guardrail gap in chunkBuild), Site.ts (instanced site, D03,
 * colliders), Launcher.ts (the machine), WorksSystem.ts (streaming, cycle clocks, unzip, gap assist, far LOD).
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlace, registerTargetProvider, type PlaceDef } from '../../game/registry';
import { len2 } from '../../core/math';
import { getNode } from '../../highway/net/lattice';
import { frontOf, spansLeft, worksEdgesNear } from '../../highway/net/works';
import { flatHint } from '../../world/flat';
import { WorksSystem, type WorksRec } from './WorksSystem';
import { WORKSCFG } from './config';

const NAME = 'works';
let sys: WorksSystem | null = null;
let ctxRef: GameContext | null = null;

export interface WorksApi {
  readonly stats: WorksSystem['stats'];
  /** Nearest known works site (ABSOLUTE deck start), null = none streamed yet. */
  nearest(): { id: string; name: string; pattern: string; x: number; z: number; y: number } | null;
}

declare module '../../game/features' {
  interface FeatureMap {
    works: WorksApi;
  }
}

registerFeature({
  name: NAME,
  ids: ['T5-N06'],
  slot: 'postVehicle',
  order: 7, // after D03 (collapse), the bridges and the knots
  create(ctx) {
    ctxRef = ctx;
    sys = new WorksSystem(ctx);
    const s = sys;
    return Object.assign(s, {
      nearest: () => {
        const r = s.nearestRec();
        if (!r) return null;
        const k = r.w.r0;
        return { id: r.w.id, name: r.w.name, pattern: r.w.pattern, x: r.w.x[k], z: r.w.z[k], y: r.w.y[k] };
      },
    });
  },
});

const km = (m: number) => (m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(1)} km`);
const PATTERN: Record<string, string> = { A: 'deck ends in mid-air', B: 'two decks, a gap to jump', C: 'long deck + a tail of lone piers' };

function describe(r: WorksRec): string {
  const w = r.w;
  const f = frontOf(w, r.built);
  const deck = r.site ? Math.round(r.site.alongOf(f) - r.site.alongOf(w.r0)) : 0;
  const gap = w.gap && f < w.gap.k1 ? ` · gap ${Math.round(w.gap.len)} m` : w.gap ? ' · gap closed' : '';
  const st = r.site?.ready ? `built, ${deck} m of sky deck, ${r.site.fallen} spans down` : 'far';
  return `${w.name} (${w.id}) · ${w.pattern}: ${PATTERN[w.pattern]} · ${w.n - 1} spans, ${r.built} laid this session${gap} · Launcher ${sys?.phaseName(r)} · deck ${Math.round(w.y[w.r0] - w.g[w.r0])}–${Math.round(Math.max(...Array.from(w.y).map((y, i) => y - w.g[i])))} m up · ${km(r.dist)} · ${st}`;
}

/** Far: teleport to the nearest edge that rolls a works site; the command finishes once it streams in. */
function goFar(ctx: GameContext, what: string): string {
  const s = sys;
  const tp = ctx.features.teleport;
  if (!s || !tp) return 'error: teleport off';
  const c = ctx.engine.camera.position, o = ctx.origin.offset;
  const fx = c.x + o.x, fz = c.z + o.z;
  let best: { x: number; z: number; key: string } | null = null, bd = Infinity;
  for (const e of worksEdgesNear(fx, fz, 25000)) {
    const A = getNode(e.a), B = getNode(e.b);
    if (!A || !B) continue;
    const mx = (A.x + B.x) / 2, mz = (A.z + B.z) / 2;
    const d = len2(mx - fx, mz - fz);
    if (d < bd && d > 600) {
      bd = d;
      best = { x: mx, z: mz, key: e.key };
    }
  }
  if (!best) return 'error: no works site within 25 km';
  s.armGo('', what);
  const r = tp.go({ id: `works-${best.key}`, name: 'Viaduct works', icon: '🏗️', ax: best.x, az: best.z }, { alt: 'ground' });
  return r.startsWith('error') ? r : `🏗️ to the works on ${best.key} (${km(bd)}) · it streams in, then you are put on the deck (${what})`;
}

function cmdWorks(args: string[], _raw: string, ctx: GameContext): string {
  const s = sys;
  if (!s) return 'error: works off';
  const sub = (args[0] ?? 'list').toLowerCase();
  if (sub === 'list' || sub === 'info') {
    const L = [...s.recs.values()].sort((a, b) => a.dist - b.dist).slice(0, 8);
    if (!L.length) return `no viaduct works streamed near you (they stand beside ~1 in 6 long highway edges: "works go start" finds the nearest within 25 km)${flatHint(ctx)}`;
    return `🏗️ ${L.length} works site${L.length > 1 ? 's' : ''}:\n${L.map((r, i) => `${i + 1}. ${describe(r)}`).join('\n')}\nworks go start|gap|launcher|yard|end · works unzip [speed] · works drop · works topple · works cycle <s|pause> · works build <n> · works reset`;
  }
  const r = s.nearestRec();
  if (sub === 'go') {
    const what = (args[1] ?? 'start').toLowerCase();
    let tgt = r;
    if (what === 'gap') {
      const withGap = [...s.recs.values()].filter((q) => q.w.gap && frontOf(q.w, q.built) < q.w.gap.k1).sort((a, b) => a.dist - b.dist)[0];
      if (withGap) tgt = withGap;
    }
    if (tgt?.site?.ready) return s.go(tgt, what);
    if (tgt && tgt.dist < 20000) {
      s.armGo(tgt.w.id, what);
      const k = tgt.w.r0;
      const tp = ctx.features.teleport;
      if (!tp) return 'error: teleport off';
      const out = tp.go({ id: `works-${tgt.w.id}`, name: tgt.w.name, icon: '🏗️', ax: tgt.w.x[k], az: tgt.w.z[k] }, { alt: 'ground' });
      return out.startsWith('error') ? out : `🏗️ to ${tgt.w.name} · it streams in, then you are put on the deck (${what})`;
    }
    return goFar(ctx, what);
  }
  if (!r) return 'error: no works site near you ("works go start")';
  if (sub === 'cycle') {
    const v = (args[1] ?? '').toLowerCase();
    if (v === 'pause' || v === 'paused' || v === '0') WORKSCFG.cycleS = 0;
    else {
      const n = parseFloat(v);
      if (!Number.isFinite(n) || n < 10) return 'error: works cycle <seconds ≥ 10|pause>';
      // keep each site's phase fraction
      for (const q of s.recs.values()) if (WORKSCFG.cycleS > 0) q.cycleT = (q.cycleT / WORKSCFG.cycleS) * n;
      WORKSCFG.cycleS = n;
    }
    return WORKSCFG.cycleS > 0 ? `🏗️ Launcher cycle ${WORKSCFG.cycleS} s (pick 17 % · run 21 % · lower 21 % · launch 33 % · next girder 8 %)` : '🏗️ Launchers paused';
  }
  if (sub === 'build') {
    const n = Math.max(1, Math.min(40, parseInt(args[1] ?? '1', 10) || 1));
    const k = s.buildN(r, n);
    return k ? `🏗️ ${r.w.name}: ${k} span${k > 1 ? 's' : ''} laid (${spansLeft(r.w, r.built)} left before the Launcher stops)` : `${r.w.name}: nothing left to lay (no caps ahead${r.w.gap ? ' / the gap is closed' : ''})`;
  }
  if (sub === 'reset' || sub === 'restore' || sub === 'rebuild') {
    const once = () => {
      for (const q of s.recs.values()) s.reset(q);
    };
    ctx.ui.fade(once);
    return `🏗️ works sites restored (deck, piers, Launcher, barriers)`;
  }
  if (!r.site?.ready) return `error: ${r.w.name} is ${km(r.dist)} away (built within ${km(WORKSCFG.nearRadius)}): "works go start" first`;
  if (sub === 'unzip' || sub === 'zip') {
    const v = parseFloat(args[1] ?? '');
    return s.startUnzip(r, Number.isFinite(v) && v > 3 ? v : WORKSCFG.unzipSpeed, 250);
  }
  if (sub === 'drop' || sub === 'girder') return s.dropGirder(r);
  if (sub === 'topple' || sub === 'launcher') return s.topple(r) ? `🏗️ ${r.w.name}: the Launcher's front leg buckles` : 'error: the Launcher is already down ("works reset")';
  return 'error: works [list|go start|gap|launcher|yard|end|unzip [speed]|drop|topple|cycle <s|pause>|build <n>|reset]';
}

registerAgentCommand(
  'works',
  cmdWorks,
  'works [list] · viaduct works near you (pattern, spans, the gap, the Launcher phase) · works go start|gap|launcher|yard|end · on the deck start / 330 m before the gap / behind the Launcher / at the girder yard / 200 m before the mid-air end (far: teleports to the nearest works within 25 km first) · works unzip [speed] · the tendons snap span after span 250 m behind you at speed m/s (default 30): outrun it · works drop · the 900 t girder falls (onto the old road) · works topple · the Launcher pitches off the deck · works cycle <s|pause> · Launcher cycle length · works build <n> · n cycles at once · works reset',
  { feature: NAME, aliases: ['viaduct'] },
);

registerAgentState(NAME, () => {
  if (!sys) return null;
  const r = sys.nearestRec();
  const u = sys.unzip;
  return {
    sites: sys.recs.size,
    near: r ? {
      id: r.w.id, name: r.w.name, pattern: r.w.pattern, spans: r.w.n - 1, built: r.built, front: frontOf(r.w, r.built),
      gap: r.w.gap ? Math.round(r.w.gap.len) : 0, gapOpen: !!r.w.gap && frontOf(r.w, r.built) < r.w.gap.k1,
      launcherPhase: sys.phaseName(r), d: Math.round(r.dist), ready: !!r.site?.ready, fallen: r.site?.fallen ?? 0,
    } : null,
    unzip: { on: !!u, front: u ? Math.round(u.front) : 0, outran: u?.outran ?? false },
    gapFlight: sys.gapFlight ? Math.round(sys.gapFlight.t * 10) / 10 : 0,
    stats: { ...sys.stats },
  };
});

registerCodex({
  id: 'T5-N06',
  title: 'Viaduct Works',
  pitch: 'New sky highways under construction beside the old roads: decks that end in mid-air, gaps to jump, and a 600 t walking machine laying 900 t girders. Cut a pier, or unzip the whole deck behind you.',
  category: 'Destruction',
  feature: NAME,
  controls: {
    pc: 'Drive a highway: some long stretches have a new viaduct being built beside them. Its access ramp peels off your carriageway (or press the ⬆ DECK button near the ramp foot): smash the ROAD CLOSED barriers, floor it to the mid-air end and fly (gap sites: an assisted jump to the far deck). On the deck above 15 m/s: ⚡ UNZIP and outrun the collapse. Shoot the Launcher\'s legs or slings (any weapon) to drop the girder and topple the machine; shoot a pier to bring its spans down. Tab ▸ World ▸ Destruction / Roads, Tab ▸ Teleport ▸ Places.',
    pad: 'Drive (RT / LT); FIRE at the Launcher\'s legs / slings or a pier. The ⬆ DECK and ⚡ UNZIP context buttons appear when they apply. GOD ▸ World ▸ Destruction: unzip, drop the girder, topple the Launcher.',
    phone: 'Drive; ⬆ DECK near a ramp foot, ⚡ UNZIP on the deck. FIRE at the Launcher\'s legs. ☰ ▸ World ▸ Destruction for the big ones.',
  },
  tryIt: 'works go start; works unzip',
});

const GOD: { id: string; label: string; icon: string; cmd: string; section: string; tab?: 'world' | 'teleport' }[] = [
  { id: 'unzip', label: 'Unzip the viaduct', icon: '⚡', cmd: 'works unzip', section: 'Destruction' },
  { id: 'drop', label: 'Drop the girder', icon: '⛓️', cmd: 'works drop', section: 'Destruction' },
  { id: 'topple', label: 'Topple the Launcher', icon: '🏗️', cmd: 'works topple', section: 'Destruction' },
  { id: 'reset', label: 'Rebuild viaduct works', icon: '🔁', cmd: 'works reset', section: 'Destruction' },
  { id: 'go', label: 'Nearest viaduct works (deck start)', icon: '🏗️', cmd: 'works go start', section: 'Roads' },
  { id: 'gap', label: 'Viaduct works: the gap', icon: '🌉', cmd: 'works go gap', section: 'Roads' },
  { id: 'launcher', label: 'Viaduct works: on the Launcher', icon: '🏗️', cmd: 'works go launcher', section: 'Roads' },
  { id: 'build', label: 'Launcher: lay 5 spans now', icon: '⏩', cmd: 'works build 5', section: 'Roads' },
];
for (const it of GOD) {
  registerGodItem({
    id: `works.${it.id}`, tab: 'world', section: it.section, label: it.label, icon: it.icon, feature: NAME, kind: 'button', command: it.cmd,
    onPress: () => {
      const ctx = ctxRef;
      if (!ctx) return;
      const out = cmdWorks(it.cmd.split(/\s+/).slice(1), it.cmd, ctx);
      ctx.events.emit('toast', { text: out.split('\n')[0].slice(0, 110), ms: 2600 });
    },
  });
}
// World ▸ Roads ▸ Launcher speed: cycles 30 s / 2 min / 4 min / paused
{
  const steps = [30, 120, 240, 0];
  registerGodItem({
    id: 'works.speed', tab: 'world', section: 'Roads', label: 'Launcher speed (30 s / 2 min / 4 min / paused)', icon: '⏱️', feature: NAME, kind: 'button', command: 'works cycle 30',
    onPress: () => {
      const ctx = ctxRef;
      if (!ctx) return;
      const i = steps.indexOf(WORKSCFG.cycleS);
      const next = steps[(i + 1) % steps.length];
      const out = cmdWorks(['cycle', next ? String(next) : 'pause'], '', ctx);
      ctx.events.emit('toast', { text: out, ms: 2000 });
    },
  });
}

// Teleport ▸ Places: the nearest works (deck start, the gap, on the Launcher)
registerPlace(
  Object.assign(
    (ctx: GameContext): PlaceDef[] => {
      const out: PlaceDef[] = [];
      if (!sys) return out;
      const L = [...sys.recs.values()].sort((a, b) => a.dist - b.dist).slice(0, 3);
      for (const r of L) {
        const w = r.w;
        const k = w.r0;
        const hd = (i: number) => ((Math.atan2(w.dx[i], -w.dz[i]) * 180) / Math.PI + 360) % 360;
        out.push({ id: `works-${w.id}-start`, name: `${w.name} (deck start)`, icon: '🏗️', category: 'road', feature: NAME, ax: w.x[k], az: w.z[k], ay: w.y[k], arrive: { agl: 0, speed: 0, heading: hd(k) }, blurb: `${Math.round(w.y[k] - w.g[k])} m up, ${PATTERN[w.pattern]}` });
        const f = frontOf(w, r.built);
        if (w.gap && f < w.gap.k1) {
          const g = Math.max(k, f - 8);
          out.push({ id: `works-${w.id}-gap`, name: `${w.name} (the gap · ${Math.round(w.gap.len)} m)`, icon: '🌉', category: 'road', feature: NAME, ax: w.x[g], az: w.z[g], ay: w.y[g], arrive: { agl: 0, speed: 0, heading: hd(g) }, blurb: 'floor it: the far deck is waiting' });
        }
        const lk = Math.max(k, f - 4);
        out.push({ id: `works-${w.id}-launcher`, name: `${w.name} (on the Launcher)`, icon: '🏗️', category: 'road', feature: NAME, ax: w.x[lk], az: w.z[lk], ay: w.y[lk], arrive: { agl: 0, speed: 0, heading: hd(lk) }, blurb: 'the 600 t girder machine ahead' });
      }
      void ctx;
      return out;
    },
    { feature: NAME },
  ),
);

// `target launcher|viaduct pier|girder`
registerTargetProvider((words, ctx) => {
  if (!sys) return null;
  const q = words.join(' ').trim().toLowerCase().replace(/^(the |nearest )/, '');
  if (!/^(launcher|girder|works|viaduct works|works pier|launcher leg)$/.test(q)) return null;
  const r = sys.nearestRec();
  if (!r) return null;
  const w = r.w;
  const f = frontOf(w, r.built);
  if (q === 'works pier') {
    const k = Math.max(0, w.r0 + 1);
    return { x: w.x[k], z: w.z[k], name: `${w.name} pier` };
  }
  const k = Math.min(w.n - 1, q === 'launcher leg' ? f + 1 : f);
  void ctx;
  void THREE;
  return { x: w.x[k], z: w.z[k], name: `${w.name} Launcher` };
}, NAME);
