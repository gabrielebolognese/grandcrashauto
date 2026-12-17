/**
 * T5-N01 · The Knot: five-level stack interchanges at the big highway junctions. Seaview Junction (just east of the
 * start city) is the hero: five levels of flyovers up to 64 m, ~11 ramps full of traffic, the Ramp to Nowhere aimed at
 * downtown. Every 4-way highway junction is a 3–4-level stack (seeded), 3-way ones sometimes a trumpet-stack. Every
 * deck is a D03 chain on its own piers: knock a pier out and the decks pancake level by level.
 * Code: pure layout src/highway/net/knot.ts (topology, cuts, ramps), hooks in Highways (nav split + ramp edges),
 * traffic Lanes (route split + ramp roads), chunkBuild (rail gaps), KnotSystem.ts (runtime), KnotMesh.ts (geometry).
 */
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlace, registerTargetProvider, type PlaceDef } from '../../game/registry';
import { CONFIG } from '../../config';
import { len2 } from '../../core/math';
import { knotKeysNear, knotTopo } from '../../highway/net/knot';
import { flatHint } from '../../world/flat';
import { KnotSystem, type KnotRt } from './KnotSystem';
import './config';

const NAME = 'knots';
let sys: KnotSystem | null = null;
let ctxRef: GameContext | null = null;

export interface KnotsApi {
  readonly stats: KnotSystem['stats'];
  /** ABSOLUTE node position of the nearest knot (null = none known). */
  nearest(): { key: string; name: string; x: number; z: number; levels: number } | null;
}

declare module '../../game/features' {
  interface FeatureMap {
    knots: KnotsApi;
  }
}

registerFeature({
  name: NAME,
  ids: ['T5-N01'],
  slot: 'postVehicle',
  order: 6, // after D03 (collapse) and the bridges
  create(ctx) {
    ctxRef = ctx;
    sys = new KnotSystem(ctx);
    const s = sys;
    return Object.assign(s, {
      nearest: () => {
        const k = s.pick('nearest');
        return k ? { key: k.key, name: k.topo.name, x: k.topo.x, z: k.topo.z, levels: k.topo.levels } : null;
      },
    });
  },
});

const km = (m: number) => (m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(1)} km`);

function describe(k: KnotRt): string {
  const st = k.nearReady ? `${k.ramps.length} ramps live, ${k.fallen} deck pieces down` : k.model ? 'far silhouette' : 'routing…';
  return `${k.topo.name} (${k.key}) · ${k.topo.levels} levels · ${k.model?.ramps.length ?? k.topo.ramps.length} ramps · top deck ${Math.round((k.model?.maxY ?? k.topo.y) - k.topo.y)} m · ${km(k.dist)} · ${st}`;
}

/** Teleport to a knot node far away, then the command finishes once the knot is built. */
function goFar(ctx: GameContext, key: string, what: 'ramp' | 'seaview' | 'deck'): string {
  const t = knotTopo(key);
  const tp = ctx.features.teleport;
  if (!t || !tp || !sys) return 'error: no knot there';
  sys.pendingGo = { key, what, until: performance.now() / 1000 + 1e9 };
  const r = tp.go({ id: `knot-${key}`, name: t.name, icon: '🏗️', ax: t.x, az: t.z }, { alt: 'ground' });
  return r.startsWith('error') ? r : `🏗️ to ${t.name} · it streams in, then you are put on ${what === 'ramp' ? 'the Ramp to Nowhere' : 'its top deck'}`;
}

function cmdKnot(args: string[], _raw: string, ctx: GameContext): string {
  if (!sys) return 'error: knots off';
  const sub = (args[0] ?? 'list').toLowerCase();
  const s = sys;
  if (sub === 'list' || sub === 'info' || sub === 'knots') {
    const L = [...s.knots.values()].sort((a, b) => a.dist - b.dist).slice(0, 8);
    if (!L.length) return `no knot within ${km(CONFIG.features.knots?.farRadius as number ?? 7400)} (they stand at the big highway junctions: "knot go seaview" = the hero east of the city)${flatHint(ctx)}`;
    return `🏗️ ${L.length} knot${L.length > 1 ? 's' : ''} near you:\n${L.map((k, i) => `${i + 1}. ${describe(k)}`).join('\n')}\nknot go seaview|ramp|nearest · knot collapse [level n] · knot cascade · knot rush · knot rebuild`;
  }
  if (sub === 'rebuild' || sub === 'reset' || sub === 'restore') {
    const n = s.restoreAll();
    return n ? `🏗️ ${n} knot ramp${n > 1 ? 's' : ''} rebuilt` : 'every knot is standing';
  }
  if (sub === 'go') {
    const what = (args[1] ?? 'seaview').toLowerCase();
    if (what === 'ramp' || what === 'nowhere') {
      const k = s.knots.get('jCE');
      if (k?.nearReady) return s.go(k, 'ramp');
      return goFar(ctx, 'jCE', 'ramp');
    }
    if (what === 'nearest' || what === 'near') {
      const k = s.pick('nearest');
      if (k?.nearReady) return s.go(k, 'deck');
      if (k) return goFar(ctx, k.key, 'deck');
      const f = ctx.engine.camera.position, o = ctx.origin.offset;
      const keys = knotKeysNear(f.x + o.x, f.z + o.z, 20000, CONFIG.highway.cell, CONFIG.highway.rowZ0);
      let best = '', bd = Infinity;
      for (const kk of keys) {
        const t = knotTopo(kk)!;
        const d = len2(t.x - f.x - o.x, t.z - f.z - o.z);
        if (d < bd) {
          bd = d;
          best = kk;
        }
      }
      return best ? goFar(ctx, best, 'deck') : 'error: no knot within 20 km';
    }
    const k = s.knots.get('jCE');
    if (k?.nearReady) return s.go(k, 'deck');
    return goFar(ctx, 'jCE', 'deck');
  }
  const k = s.pick('nearest');
  if (!k) return 'error: no knot near you ("knot go seaview")';
  if (sub === 'collapse' || sub === 'blow' || sub === 'cascade') {
    if (!k.nearReady) return `error: ${k.topo.name} is ${km(k.dist)} away (it is breakable within ${km(CONFIG.features.knots?.nearRadius as number ?? 3000)}): "knot go nearest" first`;
    const li = args.indexOf('level');
    const lv = li >= 0 ? parseInt(args[li + 1] ?? '', 10) : -1;
    const n = s.collapse(k, Number.isFinite(lv) ? lv : -1);
    if (!n) return `${k.topo.name}: nothing left to charge on that level`;
    if (sub === 'cascade') {
      // the director films it (when it exists)
      try {
        if (ctx.commands.has('director')) ctx.commands.run('director on');
      } catch {
        /* no director */
      }
    }
    return `🧨 ${k.topo.name}: ${n} piers charged, ${(CONFIG.features.knots?.chargeGap as number ?? 0.4).toFixed(1)} s apart · the decks above pancake level by level`;
  }
  if (sub === 'rush' || sub === 'jam') {
    if (!k.nearReady) return `error: ${k.topo.name} is not built near you yet`;
    const n = s.rush(k);
    return n ? `🚗 rush hour on ${k.topo.name}: ${n} cars on its ramps` : 'error: traffic is off (cars on)';
  }
  return 'error: knot [list|go seaview|ramp|nearest|collapse [level n]|cascade|rush|rebuild]';
}

registerAgentCommand(
  'knot',
  cmdKnot,
  'knot [list] · the stack interchanges near you · knot go seaview|ramp|nearest · on the top deck of the hero knot / 420 m before the Ramp to Nowhere\'s lip / the nearest knot · knot collapse [level n] · every pier of the top level (or level n) blows, 0.4 s apart: the decks pancake level by level · knot cascade · the same, director on · knot rush · rush hour on every ramp · knot rebuild',
  { feature: NAME, aliases: ['knots'] },
);

registerAgentState(NAME, () => {
  if (!sys) return null;
  const k = sys.pick('nearest');
  return {
    near: k ? { key: k.key, name: k.topo.name, d: Math.round(k.dist), built: k.nearReady } : null,
    levels: k?.topo.levels ?? 0,
    ramps: k?.model?.ramps.length ?? 0,
    fallen: k?.fallen ?? 0,
    cascadeStage: k?.stage ?? 0,
    carsOnDecks: sys.carsOnDecks(),
    stats: { ...sys.stats },
  };
});

registerCodex({
  id: 'T5-N01',
  title: 'The Knot',
  pitch: 'Five levels of flyovers, full of traffic. Knock out one pier and they pancake.',
  category: 'Destruction',
  feature: NAME,
  controls: {
    pc: 'Just drive: every big highway junction is a stack of curved flyovers (the hero, Seaview Junction, is 1 km east of the city: five levels, 64 m up). Shoot a pier (missiles, any weapon, X next to it): its spans drop onto the deck below, which goes too, level by level. The Ramp to Nowhere ends in mid-air: smash the ROAD CLOSED sign and launch (🚧 RAMP context button = launch assist). Tab ▸ Teleport ▸ Places, Tab ▸ World ▸ Roads.',
    pad: 'Drive (RT / LT), FIRE at a pier. GOD ▸ World ▸ Roads: collapse the nearest knot, rebuild, rush hour; Teleport ▸ Places ▸ The Knot / Ramp to Nowhere.',
    phone: 'Drive; FIRE at a pier or 💥 next to it. 🚧 RAMP appears on the top deck near the Ramp to Nowhere. ☰ ▸ World ▸ Roads for the collapse.',
  },
  tryIt: 'knot go ramp; time 22:30; car; gas 8',
});

for (const it of [
  { id: 'seaview', label: 'The Knot (Seaview): top deck', icon: '🏗️', cmd: 'knot go seaview', section: 'Roads' },
  { id: 'ramp', label: 'Ramp to Nowhere', icon: '🚧', cmd: 'knot go ramp', section: 'Roads' },
  { id: 'nearest', label: 'Nearest knot', icon: '🧭', cmd: 'knot go nearest', section: 'Roads' },
  { id: 'collapse', label: 'Collapse the nearest knot', icon: '🧨', cmd: 'knot collapse', section: 'Roads' },
  { id: 'cascade', label: 'Knot cascade (director)', icon: '🎬', cmd: 'knot cascade', section: 'Roads' },
  { id: 'rush', label: 'Rush hour on the knot', icon: '🚗', cmd: 'knot rush', section: 'Roads' },
  { id: 'rebuild', label: 'Rebuild knots', icon: '🏗️', cmd: 'knot rebuild', section: 'Roads' },
]) {
  registerGodItem({
    id: `knots.${it.id}`,
    tab: 'world',
    section: it.section,
    label: it.label,
    icon: it.icon,
    feature: NAME,
    kind: 'button',
    command: it.cmd,
    onPress: () => {
      const ctx = ctxRef;
      if (!ctx) return;
      const out = cmdKnot(it.cmd.split(/\s+/).slice(1), it.cmd, ctx);
      ctx.events.emit('toast', { text: out.split('\n')[0].slice(0, 110), ms: 2600 });
    },
  });
}

// Teleport ▸ Places: the hero, its Ramp to Nowhere (on the deck), the nearest knots
registerPlace(
  Object.assign(
    (ctx: GameContext): PlaceDef[] => {
      const out: PlaceDef[] = [];
      const hero = knotTopo('jCE');
      if (hero) out.push({ id: 'knot-seaview', name: 'The Knot (Seaview)', icon: '🏗️', category: 'road', feature: NAME, ax: hero.x, az: hero.z, blurb: 'five levels of flyovers under you' });
      const k = sys?.knots.get('jCE');
      const r = k?.model?.ramps.find((q) => q.kind === 'nowhere');
      if (r) {
        const i = Math.max(0, r.n - 60);
        const heading = ((Math.atan2(r.tx[i], -r.tz[i]) * 180) / Math.PI + 360) % 360;
        out.push({
          id: 'knot-ramp', name: 'Ramp to Nowhere', icon: '🚧', category: 'road', feature: NAME, ax: r.x[i], az: r.z[i], ay: r.y[i],
          arrive: { agl: 0, speed: 0, heading }, blurb: `${Math.round(r.y[r.n] - (k?.topo.y ?? 0))} m up, the lip 420 m ahead`,
        });
      }
      if (sys) {
        const L = [...sys.knots.values()].filter((q) => q.key !== 'jCE').sort((a, b) => a.dist - b.dist).slice(0, 3);
        for (const q of L) out.push({ id: `knot-${q.key}`, name: q.topo.name, icon: '🏗️', category: 'road', feature: NAME, ax: q.topo.x, az: q.topo.z, blurb: `${q.topo.levels}-level stack` });
      }
      void ctx;
      return out;
    },
    { feature: NAME },
  ),
);

// `target knot` / `fly … target knot`: a standing pier of the nearest knot
registerTargetProvider((words, ctx) => {
  if (!sys) return null;
  const q = words.join(' ').trim().toLowerCase().replace(/^(the |nearest )/, '');
  if (!/^(knot|knots|stack|interchange|knot pier|flyover)$/.test(q)) return null;
  const k = sys.pick('nearest');
  if (!k?.model) return null;
  // a pier on the middle level
  const rs = [...k.model.ramps].filter((r) => r.piers.length).sort((a, b) => Math.abs(a.level - 2) - Math.abs(b.level - 2));
  const r = rs[0];
  if (!r) return { x: k.topo.x, z: k.topo.z, name: k.topo.name };
  const i = r.points[r.piers[Math.floor(r.piers.length / 2)]];
  void ctx;
  return { x: r.x[i], z: r.z[i], name: `${k.topo.name} pier` };
}, NAME);
