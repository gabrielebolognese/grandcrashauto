/**
 * T5-N09 · Switchback Pass: above long mountain tunnels of the highway network, the old road goes over the top: 12–36
 * hairpins stacked up a cliff face, stone parapets over the void, avalanche galleries, rockfall nets full of loose rock,
 * a windy col with a stone hut, a radio mast and a kicker out over the drop, runaway truck ramps at the bottom, trucks
 * whose brakes fail, and a valley that echoes every horn and crash.
 * Code: pure placement + ladder src/highway/net/pass.ts (+ route.ts / net.ts / chunkBuild hooks: the road itself is an
 * R01 country route), Site.ts (everything beside the road), Rocks.ts (analytic rockfall + avalanche lumps), Runaway.ts
 * (pass trucks), echo.ts (the valley), PassSystem.ts (streaming, tumble tracker, damage, go), playables.ts (fleet defs).
 */
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlace, registerTargetProvider, type PlaceDef } from '../../game/registry';
import { CONFIG } from '../../config';
import { passPointAt } from '../../highway/net/pass';
import { flatHint } from '../../world/flat';
import { PassSystem, type PassRec } from './PassSystem';
import { PASSCFG } from './config';
import { TRUCK_TYPES, type TruckType } from './Runaway';
import { len2 } from '../../core/math';

const NAME = 'pass';
let sys: PassSystem | null = null;
let ctxRef: GameContext | null = null;

export interface PassApi {
  readonly stats: PassSystem['stats'];
  /** Nearest known pass: id, name, col altitude (m), hairpins, legs, distance (m). */
  nearest(): { id: string; name: string; alt: number; hairpins: number; legs: number; dist: number } | null;
  /** Release every rockfall net of the nearest built pass; returns the rocks set loose. */
  releaseNets(): number;
}

declare module '../../game/features' {
  interface FeatureMap {
    pass: PassApi;
  }
}

registerFeature({
  name: NAME,
  ids: ['T5-N09'],
  slot: 'postVehicle',
  order: 12,
  create(ctx) {
    ctxRef = ctx;
    sys = new PassSystem(ctx);
    const s = sys;
    return Object.assign(s, {
      nearest: () => {
        const r = s.nearestRec();
        if (!r) return null;
        return { id: r.p.id, name: r.p.name, alt: Math.round(r.p.alt), hairpins: r.p.bends.length, legs: r.p.legs.length, dist: Math.round(r.dist) };
      },
      releaseNets: () => releaseNets(),
    });
  },
});

const km = (m: number) => (m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(1)} km`);

function describe(r: PassRec): string {
  const p = r.p;
  const s = r.site;
  const st = s?.ready ? `built · ${s.brokenCount} parapet panels down · ${s.netReleased.filter((v) => v).length}/${p.nets.length} nets released` : 'far';
  return `${p.name} (${p.id}) · col ${Math.round(p.alt)} m · climb ${Math.round(p.climb)} m · ${p.bends.length} hairpins · ${p.legs.length} legs · ${p.galleries.length} galleries · ${p.nets.length} rockfall nets · ${p.ramps.length} runaway ramps · ${km(p.L)} of road · ${km(r.dist)} away · ${st}`;
}

function releaseNets(): number {
  const r = sys?.near;
  if (!sys || !r?.site?.ready) return 0;
  let n = 0;
  for (let k = 0; k < r.p.nets.length; k++) n += sys.releaseNet(r, k);
  return n;
}

/** Commands that need the pass built: queued until you arrive when a `pass go` is under way. */
function needNear(raw: string): string | null {
  const s = sys!;
  const r = s.near;
  if (r?.site?.ready && r.dist < 2500) return null;
  if (s.pendingGo || ctxRef?.features.teleport?.busy) {
    s.pendingCmds.push(raw);
    return `⛰ queued until you arrive on the pass: ${raw}`;
  }
  return `error: no switchback pass built near you ("pass go face" first)${ctxRef ? flatHint(ctxRef) : ''}`;
}

function cmdPass(args: string[], raw: string, ctx: GameContext): string {
  const s = sys;
  if (!s) return 'error: pass off';
  const sub = (args[0] ?? 'list').toLowerCase();
  if (sub === 'list' || sub === 'info') {
    const L = [...s.recs.values()].sort((a, b) => a.dist - b.dist).slice(0, 6);
    if (!L.length) return `no switchback pass known near you (they sit over long mountain tunnels of the highways: "pass go summit" searches the nearest)${flatHint(ctx)}`;
    return `⛰ ${L.length} pass${L.length > 1 ? 'es' : ''}:\n${L.map((r, i) => `${i + 1}. ${describe(r)}`).join('\n')}\npass go summit|face|ramp|foot · pass runaway [tanker|logger|bus|gravel] · pass fail · pass convoy · pass nets · pass avalanche · pass echo · pass reset`;
  }
  if (sub === 'go') {
    const what = (args[1] ?? 'summit').toLowerCase();
    if (!['summit', 'face', 'ramp', 'foot'].includes(what)) return 'error: pass go summit|face|ramp|foot';
    const r = s.nearestRec();
    if (r && r.dist < 30000) return s.go(r, what);
    return s.goFar(what);
  }
  if (sub === 'reset' || sub === 'restore') {
    s.restoreAll();
    return '⛰ passes restored (parapets, galleries, slabs, nets, hut roof, mast, barrels; rocks and trucks cleared)';
  }
  const wait = needNear(raw);
  if (wait) return wait;
  const r = s.near!;
  if (sub === 'runaway') {
    const t = (args[1] ?? 'tanker').toLowerCase() as TruckType;
    if (!TRUCK_TYPES.includes(t)) return 'error: pass runaway [tanker|logger|bus|gravel]';
    return s.spawnRunaway(t, false);
  }
  if (sub === 'fail') return s.runaway?.failRandom() ?? 'error';
  if (sub === 'cut') return s.runaway?.cutNearest() ?? 'error';
  if (sub === 'convoy') return s.runaway?.convoy(r, Math.max(2, Math.min(5, parseInt(args[1] ?? '4', 10) || 4))) ?? 'error';
  if (sub === 'truck' || sub === 'spawn') {
    const t = (args[1] ?? 'logger').toLowerCase() as TruckType;
    if (!TRUCK_TYPES.includes(t)) return 'error: pass truck [tanker|logger|bus|gravel]';
    return s.spawnRunaway(t, true);
  }
  if (sub === 'nets' || sub === 'rockfall') {
    const n = releaseNets();
    return n ? `🪨 ${r.p.nets.length} rockfall nets let go: ${n} boulders pour down ${r.p.name}` : 'the nets are already empty ("pass reset")';
  }
  if (sub === 'avalanche' || sub === 'snow') {
    const site = r.site!;
    const outs: string[] = [];
    for (let k = 0; k < r.p.slabs.length; k++) if (!site.slabDown[k]) outs.push(s.avalanche(r, k));
    return outs.length ? outs[0] + (outs.length > 1 ? ` (+${outs.length - 1} more slabs)` : '') : r.p.slabs.length ? 'the slabs already went ("pass reset")' : 'this pass has no snow slab';
  }
  if (sub === 'echo') {
    const c = ctx.engine.camera.position;
    const f = r.p.faces;
    s.echo.sound('boom', c, 1.2, f);
    const o = ctx.origin.offset;
    const d = f.map((q) => Math.round(len2(q.x - c.x - o.x, q.z - c.z - o.z))).sort((a, b) => a - b);
    return `🔊 echo test: faces at ${d.join(' / ')} m → the first echo after ~${s.echo.stats.lastDelay.toFixed(1)} s (hold the horn on the col: the mountains answer)`;
  }
  return 'error: pass [list|go summit|face|ramp|foot|runaway [type]|fail|cut|convoy|truck [type]|nets|avalanche|echo|reset]';
}

registerAgentCommand(
  'pass',
  cmdPass,
  'pass [list] · switchback passes near you (col, hairpins, legs, nets) · pass go summit|face|ramp|foot · the col (on the road heading down) / a middle leg of the stacked face / leg 1 above the runaway ramp / the foot by the highway (far: searches the nearest pass, then teleports) · pass runaway [tanker|logger|bus|gravel] · a truck with no brakes comes down from high up the face · pass fail · the next descending truck loses its brakes · pass cut · CUT BRAKES on the truck next to you · pass convoy [n] · trucks climbing from the foot · pass truck [type] · a crawler · pass nets · every rockfall net lets go · pass avalanche · the snow slabs above the galleries let go · pass echo · test the valley echo · pass reset · rebuild everything',
  { feature: NAME, aliases: ['switchback', 'switchbacks'] },
);

registerAgentState(NAME, () => {
  if (!sys) return null;
  const r = sys.nearestRec();
  return {
    passes: sys.recs.size,
    near: r ? {
      id: r.p.id, name: r.p.name, alt: Math.round(r.p.alt), hairpins: r.p.bends.length, legs: r.p.legs.length, d: Math.round(r.dist), built: !!r.site?.ready,
      runaway: sys.runaway?.trucks.filter((t) => t.mode === 1 || t.mode === 2).length ?? 0,
      trucks: sys.runaway?.trucks.length ?? 0, rocks: sys.rocks?.alive ?? 0,
      nets: r.p.nets.length, netsReleased: r.site?.netReleased.filter((v) => v).length ?? 0, parapetsDown: r.site?.brokenCount ?? 0,
    } : null,
    stats: { ...sys.stats },
  };
});

registerCodex({
  id: 'T5-N09',
  title: 'Switchback Pass',
  pitch: 'Old mountain roads over the highway tunnels: up to 36 hairpins stacked up a cliff, runaway trucks, rockfall nets and avalanche galleries, and a valley that throws every crash back at you.',
  category: 'Places',
  feature: NAME,
  controls: {
    pc: 'Drive: near a pass foot beside a highway the ⛰ PASS button takes you to the col. Over a parapet at speed (> 9 m/s the stone bursts) and tumble down the legs below: the ⬇ LEGS chip counts them. Behind a truck: 🛑 CUT BRAKES. Shoot the rockfall net anchors (left mouse / J) or the snow slabs above the galleries. H on the col: the mountains answer. Become ▸ Col Rider (three-tone horn) or Timber Mule (G cuts the log chains). Tab ▸ Teleport ▸ Places, World ▸ Traffic / Destruction / Roads.',
    pad: 'Drive (RT / LT); the ⛰ PASS and 🛑 CUT BRAKES buttons appear when they apply. FIRE at net anchors and slabs. In the Timber Mule, SPECIAL cuts the chains. GOD ▸ World ▸ Traffic: runaway tanker, convoy; ▸ Destruction: rockfall, avalanche.',
    phone: 'Drive; ⛰ PASS near a pass foot, 🛑 CUT BRAKES behind a truck. FIRE at net anchors. Timber Mule: r5 cuts the chains. ☰ ▸ World for the runaway tanker, the rockfall and the avalanche.',
  },
  tryIt: 'pass go face; pass runaway tanker',
});

const GOD: { id: string; label: string; icon: string; cmd: string; section: string }[] = [
  { id: 'runaway', label: 'Runaway tanker down the pass', icon: '⛽', cmd: 'pass runaway tanker', section: 'Traffic' },
  { id: 'logger', label: 'Runaway logging truck down the pass', icon: '🪵', cmd: 'pass runaway logger', section: 'Traffic' },
  { id: 'convoy', label: 'Truck convoy over the pass', icon: '🚚', cmd: 'pass convoy 4', section: 'Traffic' },
  { id: 'nets', label: 'Release the rockfall nets', icon: '🪨', cmd: 'pass nets', section: 'Destruction' },
  { id: 'avalanche', label: 'Avalanche on the pass', icon: '❄️', cmd: 'pass avalanche', section: 'Destruction' },
  { id: 'reset', label: 'Rebuild the switchback pass', icon: '🔁', cmd: 'pass reset', section: 'Destruction' },
  { id: 'summit', label: 'Nearest switchback pass (summit)', icon: '⛰', cmd: 'pass go summit', section: 'Roads' },
  { id: 'face', label: 'Switchback pass: the stacked face', icon: '⛰', cmd: 'pass go face', section: 'Roads' },
  { id: 'ramp', label: 'Switchback pass: the runaway ramp', icon: '🟫', cmd: 'pass go ramp', section: 'Roads' },
];
for (const it of GOD) {
  registerGodItem({
    id: `pass.${it.id}`, tab: 'world', section: it.section, label: it.label, icon: it.icon, feature: NAME, kind: 'button', command: it.cmd,
    onPress: () => {
      const ctx = ctxRef;
      if (!ctx) return;
      const out = cmdPass(it.cmd.split(/\s+/).slice(1), it.cmd, ctx);
      ctx.events.emit('toast', { text: out.split('\n')[0].slice(0, 110), ms: 2600 });
    },
  });
}
registerGodItem({
  id: 'pass.on', tab: 'world', section: 'Roads', label: 'Switchback passes (new areas; carving stays until reload)', icon: '⛰', feature: NAME, kind: 'toggle', command: 'pass list',
  get: () => !!CONFIG.highway.pass?.on,
  set: (v) => {
    CONFIG.highway.pass.on = !!v;
  },
});
registerGodItem({
  id: 'pass.fail', tab: 'world', section: 'Traffic', label: 'Pass trucks: brake failure every (s)', icon: '🛑', feature: NAME, kind: 'slider', min: 0, max: 600, step: 30, command: 'pass fail',
  get: () => PASSCFG.failEvery,
  set: (v) => {
    PASSCFG.failEvery = Number(v);
  },
});

// Teleport ▸ Places: the nearest passes (summit, the stacked face, the runaway ramp)
registerPlace(
  Object.assign(
    (_ctx: GameContext): PlaceDef[] => {
      const out: PlaceDef[] = [];
      if (!sys) return out;
      const L = [...sys.recs.values()].sort((a, b) => a.dist - b.dist).slice(0, 3);
      const pt = { x: 0, y: 0, z: 0, tx: 0, tz: 1 };
      for (const r of L) {
        const p = r.p;
        for (const [what, label, icon] of [['summit', 'summit', '⛰'], ['face', 'the stacked face', '⛰'], ['ramp', 'runaway ramp', '🟫']] as const) {
          const pose = sys.poseFor(p, what);
          passPointAt(p, pose.s, pt);
          const hd = ((Math.atan2(pt.tx * pose.dir, -pt.tz * pose.dir) * 180) / Math.PI + 360) % 360;
          out.push({
            id: `pass-${p.id}-${what}`, name: `${p.name} (${label})`, icon, category: 'road', feature: NAME,
            ax: pt.x, az: pt.z, ay: pt.y, arrive: { agl: 0, speed: 0, heading: hd }, blurb: `${Math.round(p.alt)} m col · ${p.bends.length} hairpins`,
          });
        }
      }
      return out;
    },
    { feature: NAME },
  ),
);

// `target pass|hairpin|rockfall net|gallery|summit`
registerTargetProvider((words) => {
  const s = sys;
  if (!s) return null;
  const q = words.join(' ').trim().toLowerCase().replace(/^(the |nearest )/, '');
  if (!/^(pass|switchback|switchback pass|hairpin|bend|rockfall net|net|gallery|summit|col|mast|hut)$/.test(q)) return null;
  const r = s.nearestRec();
  if (!r) return null;
  const p = r.p;
  if (q === 'rockfall net' || q === 'net') {
    const n = p.nets[0];
    return n ? { x: n.x, z: n.z, name: `${p.name} rockfall net` } : null;
  }
  if (q === 'gallery') {
    const g = p.galleries[0];
    if (!g) return null;
    const i = Math.round((g.s0 + g.s1) / 2 / p.ds);
    return { x: p.x[i], z: p.z[i], name: `${p.name} gallery` };
  }
  if (q === 'hairpin' || q === 'bend') {
    const b = p.bends[Math.floor(p.bends.length / 3)] ?? p.bends[0];
    return b ? { x: b.x, z: b.z, name: `${p.name} bend ${b.num}` } : null;
  }
  if (q === 'mast') return { x: p.mast.x, z: p.mast.z, name: `${p.name} radio mast` };
  if (q === 'hut') return { x: p.hut.x, z: p.hut.z, name: `${p.name} hut` };
  const i = Math.round(p.summitS / p.ds);
  return { x: p.x[i], z: p.z[i], name: p.name };
}, NAME);
