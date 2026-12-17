/**
 * T5-N07 · Sea Tube: undersea motorway tunnels. Some highway edges that cross too much open water for a bridge go
 * UNDER it: cut-and-cover ramps dive from each shore, twin bores lie in a trench on the sea floor 20–45 m down, vent
 * islands with white towers break the surface, and near the middle a glass gallery lets you drive through the sea.
 * Crack the glass and race the flood, bomb a vent island, or cut a segment free and watch it breach like a whale.
 * Code: pure placement + profile src/highway/net/seatube.ts (+ lattice.ts `tubeRoll`, route.ts profile / trench
 * corridor, plan.ts straight plan, chunkBuild lining skip, Highways POI), kit.ts (geometries + materials), Tube.ts (one
 * built tube), Flood.ts (the 1D flood + water mesh + fx), Float.ts (a segment cut free), TubeSystem.ts (scan, build,
 * shelter, go), Outside.ts (the sea outside the gallery). Hooks: src/world/shelter.ts ← T3 WaterSystem, T7 Underwater.
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlace, registerTargetProvider, type PlaceDef } from '../../game/registry';
import { CONFIG } from '../../config';
import { flatHint } from '../../world/flat';
import { tubePointAt, type TubePt } from '../../highway/net/seatube';
import { TubeSystem, type GoWhere, type TubeRec } from './TubeSystem';

const NAME = 'seatube';
let sys: TubeSystem | null = null;
let ctxRef: GameContext | null = null;
const _pt: TubePt = { x: 0, y: 0, z: 0, tx: 0, tz: 1 };

export interface SeatubeApi {
  readonly stats: TubeSystem['stats'];
  /** Nearest known tube: id, name, distance (m), built, flooded fraction. */
  nearest(): { id: string; name: string; dist: number; built: boolean; flooded: number } | null;
}

declare module '../../game/features' {
  interface FeatureMap {
    seatube: SeatubeApi;
  }
}

registerFeature({
  name: NAME,
  ids: ['T5-N07'],
  slot: 'postVehicle',
  order: 10,
  create(ctx) {
    ctxRef = ctx;
    sys = new TubeSystem(ctx);
    const s = sys;
    return Object.assign(s, {
      nearest: () => {
        const r = s.nearestRec();
        return r ? { id: r.t.id, name: r.t.name, dist: Math.round(r.dist), built: !!r.tube?.ready, flooded: r.flood?.floodedFrac.v ?? 0 } : null;
      },
    });
  },
});

const km = (m: number) => (m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(1)} km`);

function describe(r: TubeRec): string {
  const t = r.t, f = r.flood, tb = r.tube;
  const st = tb?.ready
    ? `built · ${f?.active ? `FLOODING ${Math.round((f.floodedFrac.v ?? 0) * 100)} % (${f.breaches.length} breach${f.breaches.length > 1 ? 'es' : ''})` : 'dry'}${tb.segIn.includes(0) ? ` · ${tb.segIn.length - tb.segIn.reduce((a, b) => a + b, 0)} segment(s) floated` : ''}`
    : 'far';
  return `${t.name} (${t.id}) · ${km(t.c1 - t.c0)} · ${Math.round(t.depth)} m down · ${t.nSeg} segments · gallery ${km(t.gal1 - t.gal0)} · ${t.vents.length} vent island${t.vents.length === 1 ? '' : 's'} · ${km(r.dist)} away · ${st}`;
}

/** Commands that need the tube built: queued until you arrive when a `tube go` is under way. */
function needNear(raw: string): string | null {
  const s = sys!;
  const r = s.nearestRec();
  if (r?.tube?.ready && r.dist < 3000) return null;
  if (s.pendingGo || s.searching || ctxRef?.features.teleport?.busy) {
    s.pendingCmds.push(raw);
    return `🌊 queued until you arrive at the tube: ${raw}`;
  }
  return `error: no sea tube built near you ("tube go gallery" first)${ctxRef ? flatHint(ctxRef) : ''}`;
}

function cmdTube(args: string[], raw: string, ctx: GameContext): string {
  const s = sys;
  if (!s) return 'error: seatube off';
  const sub = (args[0] ?? 'list').toLowerCase();
  if (sub === 'list' || sub === 'info') {
    const L = [...s.recs.values()].sort((a, b) => a.dist - b.dist).slice(0, 6);
    if (!L.length) return `no sea tube known near you (they replace the highway crossings too wide for a bridge; "tube go gallery" finds the nearest)${flatHint(ctx)}`;
    return `🌊 ${L.length} sea tube${L.length > 1 ? 's' : ''}:\n${L.map((r, i) => `${i + 1}. ${describe(r)}`).join('\n')}\ntube go gallery|portal|vent · tube breach [gallery|s <m>|joint] · tube flood · tube float [n] · tube blast · tube watch · tube reset`;
  }
  if (sub === 'go') {
    const w = (args[1] ?? 'gallery').toLowerCase();
    const what: GoWhere = w === 'portal' || w === 'ramp' ? 'portal' : w === 'vent' || w === 'island' ? 'vent' : 'gallery';
    const r = s.nearestRec();
    if (r && r.dist < 30000 && (what !== 'vent' || r.t.vents.length)) return s.go(r, what);
    // (a vent island: the nearest tube WITH one; else search)
    if (what === 'vent') for (const q of [...s.recs.values()].sort((a, b) => a.dist - b.dist)) if (q.t.vents.length && q.dist < 30000) return s.go(q, 'vent');
    return s.goFar(what);
  }
  if (sub === 'reset' || sub === 'restore' || sub === 'drain') {
    for (const r of s.list) s.resetRec(r);
    return '🌊 sea tubes restored: water pumped out, glass and joints mended, lights on, signals green';
  }
  const wait = needNear(raw);
  if (wait) return wait;
  const r = s.nearestRec()!;
  const tb = r.tube!, t = r.t;
  if (sub === 'breach' || sub === 'crack' || sub === 'break') {
    const what = (args[1] ?? 'gallery').toLowerCase();
    if (what === 's' || /^\d/.test(what)) {
      const sv = parseFloat(what === 's' ? args[2] ?? '' : what);
      if (!Number.isFinite(sv)) return 'error: tube breach s <metres from the portal>';
      const st = Math.max(t.c0 + 10, Math.min(t.c1 - 10, t.c0 + sv));
      // a gallery pane there, else the nearest joint
      if (st >= t.gal0 && st <= t.gal1) {
        const p = Math.floor(((st - t.gal0) / (t.gal1 - t.gal0)) * 40);
        tb.killPane(Math.max(0, Math.min(39, p)));
      } else {
        let k = 1, bd = Infinity;
        for (let j = 1; j < t.nSeg; j++) if (Math.abs(t.joints[j] - st) < bd) {
          bd = Math.abs(t.joints[j] - st);
          k = j;
        }
        tb.killJoint(k);
      }
      return `💥 the ${t.name} is breached ${Math.round(st - t.c0)} m from the portal: the sea is coming in`;
    }
    if (what === 'joint') {
      const k = Math.max(1, Math.min(t.nSeg - 1, t.galSeg - 2));
      tb.killJoint(k);
      return `💥 a segment joint of the ${t.name} gives way: the sea pours in`;
    }
    // the gallery: a star in the glass near the middle, the cracks race on
    const p = 18 + Math.floor(Math.random() * 4);
    tb.killPane(p);
    return `💥 the glass gallery of the ${t.name} stars and bursts: race the flood to the portal`;
  }
  if (sub === 'flood') {
    tb.killPane(10);
    tb.killPane(30);
    const k = Math.max(1, Math.min(t.nSeg - 1, Math.round(t.nSeg / 4)));
    tb.killJoint(k);
    return `🌊 the ${t.name} floods from three breaches`;
  }
  if (sub === 'float') {
    const n = parseInt(args[1] ?? '', 10);
    const msg = r.flood ? s.floatSegment(r, Number.isFinite(n) ? n : -1) : null;
    return msg ?? 'error: no intact dry segment to float here';
  }
  if (sub === 'blast') {
    return s.forceBlast(r);
  }
  if (sub === 'watch') {
    return s.watch(r);
  }
  if (sub === 'vents' || sub === 'towers') {
    if (!t.vents.length) return 'error: this tube has no vent island';
    for (let i = 0; i < t.vents.length * 2; i++) tb.killTower(i);
    return `🗼 the vent towers of the ${t.name} fold into the sea`;
  }
  return 'error: tube [list|go gallery|portal|vent|breach [gallery|s <m>|joint]|flood|float [n]|blast|vents|watch|reset]';
}

registerAgentCommand(
  'tube',
  cmdTube,
  'tube [list] · Sea Tubes near you (undersea motorways: length, depth, gallery, vent islands, flood state) · tube go gallery|portal|vent · into the tube 300 m before the glass gallery at 30 m/s / the approach ramp / the vent island helipad (far: finds the nearest tube) · tube breach [gallery|s <m>|joint] · crack the gallery glass / breach at s m from the portal / blow a segment joint: the sea comes in · tube flood · three breaches at once · tube float [n] · cut segment n (default: an intact one near the middle) free: it rises and breaches the surface · tube blast · the trapped air blows out of the far portal · tube vents · fold the vent towers · tube watch · camera on the flood front · tube reset · drain and mend everything',
  { feature: NAME, aliases: ['seatube', 'tubes'] },
);

registerAgentState(NAME, () => {
  if (!sys) return null;
  const r = sys.nearestRec();
  return {
    tubes: sys.recs.size,
    near: r
      ? {
          id: r.t.id, name: r.t.name, length: Math.round(r.t.c1 - r.t.c0), depth: Math.round(r.t.depth), dist: Math.round(r.dist), built: !!r.tube?.ready,
          flooded: Math.round((r.flood?.floodedFrac.v ?? 0) * 100) / 100,
          front: r.flood?.active && Number.isFinite(r.flood.frontHi) ? Math.round(r.flood.frontHi - r.t.c0) : null,
          floated: r.tube ? r.tube.segIn.length - r.tube.segIn.reduce((a, b) => a + b, 0) : 0,
        }
      : null,
    stats: { ...sys.stats },
  };
});

registerCodex({
  id: 'T5-N07',
  title: 'Sea Tube',
  pitch: 'Motorways under the sea: twin bores in a trench, vent islands, and a glass gallery where you drive through the ocean. Crack the glass and race the flood, or cut a segment free and watch it breach like a whale.',
  category: 'Places',
  feature: NAME,
  controls: {
    pc: 'Drive (car keys). Near a tube portal (on its approach road) the 🌊 TUBE button drops you inside, 300 m before the glass gallery at 30 m/s. Any weapon / explosive / hero punch on the gallery glass, a segment joint or a vent tower breaches it. Tab ▸ Teleport ▸ Places (sea tube portal / gallery / vent island), World ▸ Destruction (breach, flood, float a segment), World ▸ Roads (sea tubes).',
    pad: 'Drive (RT / LT); the 🌊 TUBE button appears near a portal. FIRE at the glass. GOD ▸ World ▸ Destruction: breach the gallery, flood the tube, float a segment.',
    phone: 'Drive; tap 🌊 TUBE near a portal. FIRE at the glass. ☰ ▸ World ▸ Destruction for the breach, the flood and the floating segment.',
  },
  tryIt: 'tube go gallery; tube breach',
});

const GOD: { id: string; label: string; icon: string; cmd: string; section: string }[] = [
  { id: 'breach', label: 'Breach the glass gallery', icon: '💥', cmd: 'tube breach gallery', section: 'Destruction' },
  { id: 'flood', label: 'Flood the tube', icon: '🌊', cmd: 'tube flood', section: 'Destruction' },
  { id: 'float', label: 'Float a tube segment', icon: '🐋', cmd: 'tube float', section: 'Destruction' },
  { id: 'vents', label: 'Topple the vent towers', icon: '🗼', cmd: 'tube vents', section: 'Destruction' },
  { id: 'reset', label: 'Drain + mend the sea tube', icon: '🔁', cmd: 'tube reset', section: 'Destruction' },
  { id: 'go', label: 'Drive into the nearest sea tube', icon: '🌊', cmd: 'tube go gallery', section: 'Roads' },
];
for (const it of GOD) {
  registerGodItem({
    id: `seatube.${it.id}`, tab: 'world', section: it.section, label: it.label, icon: it.icon, feature: NAME, kind: 'button', command: it.cmd,
    onPress: () => {
      const ctx = ctxRef;
      if (!ctx) return;
      const out = cmdTube(it.cmd.split(/\s+/).slice(1), it.cmd, ctx);
      ctx.events.emit('toast', { text: out.split('\n')[0].slice(0, 110), ms: 2600 });
    },
  });
}
registerGodItem({
  id: 'seatube.on', tab: 'world', section: 'Roads', label: 'Sea tubes (new areas)', icon: '🌊', feature: NAME, kind: 'toggle', command: 'tube list',
  get: () => CONFIG.highway.tube.on,
  set: (v) => {
    CONFIG.highway.tube.on = !!v;
  },
});

// Teleport ▸ Places: the nearest tubes (portal, gallery, vent island)
registerPlace(
  Object.assign(
    (_ctx: GameContext): PlaceDef[] => {
      const out: PlaceDef[] = [];
      if (!sys) return out;
      const L = [...sys.recs.values()].sort((a, b) => a.dist - b.dist).slice(0, 3);
      for (const r of L) {
        for (const [what, label, icon] of [['portal', ' (portal)', '🚇'], ['gallery', ' (glass gallery)', '🌊'], ['vent', ' (vent island)', '🗼']] as const) {
          if (what === 'vent' && !r.t.vents.length) continue;
          const pose = sys.poseFor(r, what);
          out.push({
            id: `tube-${r.t.id}-${what}`, name: `${r.t.name}${label}`, icon, category: 'road', feature: NAME,
            ax: pose.x, az: pose.z, ay: pose.y, arrive: { agl: 0, speed: pose.speed, heading: ((pose.yaw * 180) / Math.PI + 360) % 360 },
            blurb: `${km(r.t.c1 - r.t.c0)} undersea motorway · ${Math.round(r.t.depth)} m down · glass gallery`,
          });
        }
      }
      return out;
    },
    { feature: NAME },
  ),
);

// `target sea tube|tube|gallery|vent island`
registerTargetProvider((words, _ctx) => {
  const s = sys;
  if (!s) return null;
  const q = words.join(' ').trim().toLowerCase().replace(/^(the |nearest )/, '');
  if (!/^(sea tube|tube|undersea tunnel|gallery|glass gallery|vent island|vent|vent tower)$/.test(q)) return null;
  const r = s.nearestRec();
  if (!r) return null;
  const t = r.t;
  if (q.startsWith('vent') && t.vents.length) {
    tubePointAt(t.route, t.joints[t.vents[0]], 0, _pt);
    return { x: _pt.x, z: _pt.z, name: `${t.name} vent island` };
  }
  tubePointAt(t.route, (t.gal0 + t.gal1) / 2, 0, _pt);
  return { x: _pt.x, z: _pt.z, name: `${t.name} glass gallery` };
}, NAME);

void THREE;
