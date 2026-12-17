/**
 * T5-N08 · Gridlock Gate: mega toll plazas on the trunk highways. Six lanes fan out to 48 booths under a wave-shaped
 * canopy with LED lane signals, then funnel back; in front of the gate the outbound side is a 4 km holiday jam (dormant
 * instanced cars that turn real near you), a queue of 12 fuel tankers in the truck lane, people out of their cars on
 * the shoulder. Snap the barrier arms, burst the booths, cook off the tankers, fold the canopy, pancake the toll tower,
 * then read the itemized receipt.
 * Code: pure placement src/highway/net/tollgate.ts (+ TOLL_HOOK cuts in knot.ts, net.ts import, corridors.ts pad,
 * chunkBuild rail gaps; R04 Lanes ETC piece speed), kit.ts (geometries + LED / jam shaders), Plaza.ts (the plaza and
 * how it breaks, booth roads + cash stops), Jam.ts (the jam, tankers, people), Receipt.ts, TollSystem.ts, tow.ts.
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlace, registerSpawnable, registerTargetProvider, type PlaceDef } from '../../game/registry';
import { TOLL } from '../../highway/net/tollgate';
import { flatHint } from '../../world/flat';
import { TollSystem, type TollRec } from './TollSystem';
import { receiptTotal, short } from './Receipt';

const NAME = 'tollgate';
let sys: TollSystem | null = null;
let ctxRef: GameContext | null = null;

export interface TollgateApi {
  readonly stats: TollSystem['stats'];
  /** Nearest known toll gate: id, name, distance (m), built. */
  nearest(): { id: string; name: string; dist: number; built: boolean } | null;
  /** Print the receipt of the nearest gate now (its total). */
  printReceipt(): number;
}

declare module '../../game/features' {
  interface FeatureMap {
    tollgate: TollgateApi;
  }
}

registerFeature({
  name: NAME,
  ids: ['T5-N08'],
  slot: 'postVehicle',
  order: 11,
  create(ctx) {
    ctxRef = ctx;
    sys = new TollSystem(ctx);
    const s = sys;
    return Object.assign(s, {
      nearest: () => {
        const r = s.nearestRec();
        return r ? { id: r.g.id, name: r.g.name, dist: Math.round(r.dist), built: !!r.plaza?.ready } : null;
      },
      printReceipt: () => {
        const r = s.nearestRec();
        return r ? s.print(r) : 0;
      },
    });
  },
});

const km = (m: number) => (m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(1)} km`);

function describe(r: TollRec): string {
  const g = r.g, p = r.plaza;
  const st = p?.ready
    ? `built · arms ${p.stats.arms} · booths ${p.stats.booths} · columns ${p.stats.columns} · panels ${p.stats.panels}${p.folding ? ' (FOLDED)' : ''} · tower ${p.towerDown ? 'DOWN' : `${p.stats.storeys} storeys lost`} · jam ${r.jam ? `${km(r.jam.length)} (${r.jam.stats.dormant} dormant, ${r.jam.stats.promoted} real, ${r.jam.stats.tankers} tankers)` : 'none'}`
    : 'far';
  return `${g.name} (${g.id})${g.guaranteed ? ' ★' : ''} · ${TOLL.booths * 2} booths · ${km(r.dist)} away · ${st} · best receipt ${short(sys!.bestOf(g.id))}`;
}

/** Commands that need the plaza built: queued until you arrive when a `toll go` is under way. */
function needNear(raw: string): string | null {
  const s = sys!;
  const r = s.nearestRec();
  if (r?.plaza?.ready && r.dist < 3000) return null;
  if (s.pendingGo || ctxRef?.features.teleport?.busy) {
    s.pendingCmds.push(raw);
    return `🚧 queued until you arrive at the gate: ${raw}`;
  }
  return `error: no toll gate built near you ("toll go plaza" first)${ctxRef ? flatHint(ctxRef) : ''}`;
}

const WHERE = ['plaza', 'booths', 'tail', 'tankers', 'shoulder', 'run'];

function cmdGate(args: string[], raw: string, ctx: GameContext): string {
  const s = sys;
  if (!s) return 'error: tollgate off';
  const sub = (args[0] ?? 'list').toLowerCase();
  if (sub === 'list' || sub === 'info') {
    const L = [...s.recs.values()].sort((a, b) => a.dist - b.dist).slice(0, 6);
    if (!L.length) return `no toll gate known near you (they sit on long straight highway edges; "toll go plaza" finds the trunk's gate)${flatHint(ctx)}`;
    return `🚧 ${L.length} toll gate${L.length > 1 ? 's' : ''}:\n${L.map((r, i) => `${i + 1}. ${describe(r)}`).join('\n')}\ntoll go plaza|booths|tail|tankers|shoulder · toll jam fill|clear · toll fold · toll tankers · toll crash [n] · toll receipt · toll reset`;
  }
  if (sub === 'go') {
    const what = (args[1] ?? 'plaza').toLowerCase();
    if (!WHERE.includes(what)) return `error: toll go ${WHERE.join('|')}`;
    const r = s.nearestRec();
    if (r && r.dist < 40000) return s.go(r, what);
    return s.goFar(what);
  }
  if (sub === 'reset' || sub === 'restore') {
    s.restoreAll();
    return '🚧 toll gates restored (booths, arms, canopy, columns, tower, footbridge; jam refilled, tankers re-queued)';
  }
  const wait = needNear(raw);
  if (wait) return wait;
  const r = s.nearestRec()!;
  const p = r.plaza!;
  if (sub === 'jam') {
    const mode = (args[1] ?? 'fill').toLowerCase();
    if (!r.jam) return 'error: no jam at this gate';
    if (mode === 'clear' || mode === 'off') {
      r.jam.setOn(false);
      return `🚗 the holiday jam at ${r.g.name} cleared`;
    }
    r.jam.setOn(true);
    return `🚗 holiday rush: ${km(r.jam.length)} of stopped cars in front of ${r.g.name} (${r.jam.stats.dormant} cars, tankers in the truck lane)`;
  }
  if (sub === 'fold' || sub === 'canopy') {
    const n = p.fold();
    return n ? `🏗️ two column lines knocked out: the canopy of ${r.g.name} folds across ${TOLL.booths * 2} lanes` : 'the canopy is already down ("toll reset")';
  }
  if (sub === 'tankers' || sub === 'tanker') {
    const n = r.jam?.lightTankers() ?? 0;
    return n ? `🔥 the first of ${n} tankers is leaking: the queue cooks off one after another` : 'error: no tanker queue here yet (it forms when you are within 1.5 km of the gate)';
  }
  if (sub === 'crash' || sub === 'crasher') {
    const n = Math.max(1, Math.min(40, parseInt(args[1] ?? '20', 10) || 20));
    return s.crash(r, n);
  }
  if (sub === 'receipt' || sub === 'bill') {
    const t = s.print(r);
    return `🧾 receipt printed: ${short(t)} (best at this gate ${short(s.bestOf(r.g.id))})`;
  }
  if (sub === 'smash' || sub === 'booths') {
    const n = p.smashBooths(Math.max(1, Math.min(48, parseInt(args[1] ?? '6', 10) || 6)));
    return `💥 ${n} booths burst`;
  }
  return 'error: toll [list|go plaza|booths|tail|tankers|shoulder|jam fill|clear|fold|tankers|crash [n]|smash [n]|receipt|reset]';
}

registerAgentCommand(
  'toll',
  cmdGate,
  'toll [list] · Gridlock Gate toll plazas near you (booths, jam, tankers, best receipt) · toll go plaza|booths|tail|tankers|shoulder · the outbound approach / in front of the booths / the tail of the 4 km jam / beside the tanker queue / the empty shoulder 1.5 km out at 40 m/s (far: finds the trunk gate) · toll jam fill|clear · the holiday rush on / off · toll fold · two column lines go: the canopy folds over 48 lanes · toll tankers · the tanker queue cooks off · toll crash [n] · n cars ram the booths · toll smash [n] · burst n booths · toll receipt · print the bill now · toll reset · rebuild everything',
  { feature: NAME, aliases: ['gridlock', 'tolls'] },
);

registerAgentState(NAME, () => {
  if (!sys) return null;
  return { gates: sys.recs.size, near: sys.nearState(), stats: { ...sys.stats } };
});

registerCodex({
  id: 'T5-N08',
  title: 'Gridlock Gate',
  pitch: 'Mega toll plazas on the trunk highways: 48 booths, a 300 m wave canopy and a 4 km holiday jam. Smash the arms, cook off the tanker queue, fold the roof, then read the bill.',
  category: 'Places',
  feature: NAME,
  controls: {
    pc: 'Drive (car keys). Within 5 km of a gate on a highway the 🚧 GATE RUN button drops you on the empty shoulder 1.5 km out at 40 m/s. Through the barrier arms at speed: the 🚧 ARMS chip counts them. Ram the booths, the canopy columns, the tower. Leave the plaza (or stop 6 s in it): the receipt prints; any key folds it. Tab ▸ Teleport ▸ Places (toll gate, jam tail, tanker queue), World ▸ Traffic / Destruction, Chaos ▸ Gate crasher.',
    pad: 'Drive (RT / LT); the 🚧 GATE RUN button appears near a gate. Any button folds the receipt. GOD ▸ World ▸ Traffic: holiday rush / clear; ▸ Destruction: fold the canopy, light the tanker queue.',
    phone: 'Drive; tap 🚧 GATE RUN near a gate. A tap folds the receipt into the 🧾 chip (tap the chip to read it again). ☰ ▸ World for the jam, the canopy and the tankers.',
  },
  tryIt: 'toll go shoulder; turbo 6',
});

const GOD: { id: string; label: string; icon: string; cmd: string; section: string; tab?: string }[] = [
  { id: 'rush', label: 'Holiday rush at the nearest gate', icon: '🚗', cmd: 'toll jam fill', section: 'Traffic' },
  { id: 'clear', label: 'Clear the jam at the gate', icon: '🧹', cmd: 'toll jam clear', section: 'Traffic' },
  { id: 'fold', label: 'Fold the toll canopy', icon: '🏗️', cmd: 'toll fold', section: 'Destruction' },
  { id: 'tankers', label: 'Light the tanker queue', icon: '🔥', cmd: 'toll tankers', section: 'Destruction' },
  { id: 'reset', label: 'Rebuild the toll gate', icon: '🔁', cmd: 'toll reset', section: 'Destruction' },
  { id: 'crash', label: 'Gate crasher (20 cars ram the booths)', icon: '💥', cmd: 'toll crash 20', section: 'Chaos' },
  { id: 'go', label: 'Nearest toll gate', icon: '🚧', cmd: 'toll go plaza', section: 'Roads' },
  { id: 'run', label: 'Gate run (shoulder, 40 m/s)', icon: '🚧', cmd: 'toll go shoulder', section: 'Roads' },
  { id: 'receipt', label: 'Print the toll receipt', icon: '🧾', cmd: 'toll receipt', section: 'Destruction' },
];
for (const it of GOD) {
  registerGodItem({
    id: `tollgate.${it.id}`, tab: 'world', section: it.section, label: it.label, icon: it.icon, feature: NAME, kind: 'button', command: it.cmd,
    onPress: () => {
      const ctx = ctxRef;
      if (!ctx) return;
      const out = cmdGate(it.cmd.split(/\s+/).slice(1), it.cmd, ctx);
      ctx.events.emit('toast', { text: out.split('\n')[0].slice(0, 110), ms: 2600 });
    },
  });
}
registerGodItem({
  id: 'tollgate.on', tab: 'world', section: 'Roads', label: 'Toll gates (new areas)', icon: '🚧', feature: NAME, kind: 'toggle', command: 'toll list',
  get: () => TOLL.on,
  set: (v) => {
    TOLL.on = !!v;
  },
});

// Teleport ▸ Places: the nearest gates (plaza, jam tail, tanker queue)
registerPlace(
  Object.assign(
    (_ctx: GameContext): PlaceDef[] => {
      const out: PlaceDef[] = [];
      if (!sys) return out;
      const L = [...sys.recs.values()].sort((a, b) => a.dist - b.dist).slice(0, 3);
      for (const r of L) {
        for (const [what, label, icon] of [['plaza', '', '🚧'], ['tail', ' (jam tail)', '🚗'], ['tankers', ' (tanker queue)', '⛽']] as const) {
          const pose = sys.poseFor(r, what);
          const best = sys.bestOf(r.g.id);
          out.push({
            id: `toll-${r.g.id}${what === 'plaza' ? '' : `-${what}`}`, name: `${r.g.name}${label}`, icon, category: 'road', feature: NAME,
            ax: pose.x, az: pose.z, ay: pose.y, arrive: { agl: 0, speed: 0, heading: ((pose.yaw * 180) / Math.PI + 360) % 360 },
            blurb: `${TOLL.booths * 2} booths · 4 km holiday jam${best > 0 ? ` · best receipt ${short(best)}` : ''}`,
          });
        }
      }
      return out;
    },
    { feature: NAME },
  ),
);

// `target toll gate|toll booth|canopy|tanker queue|toll tower`
const _t = new THREE.Vector3();
registerTargetProvider((words, ctx) => {
  const s = sys;
  if (!s) return null;
  const q = words.join(' ').trim().toLowerCase().replace(/^(the |nearest )/, '');
  if (!/^(toll gate|toll|gate|toll plaza|toll booth|booth|booths|canopy|tanker queue|tankers|toll tower)$/.test(q)) return null;
  const r = s.nearestRec();
  if (!r) return null;
  const o = ctx.origin.offset;
  if ((q === 'tanker queue' || q === 'tankers') && r) {
    const p = s.poseFor(r, 'tankers');
    return { x: p.x, z: p.z, name: `${r.g.name} tanker queue` };
  }
  if (q === 'toll tower' && r.plaza?.ready) {
    r.plaza.pointOf('tower', _t);
    return { x: _t.x + o.x, z: _t.z + o.z, name: `${r.g.name} toll tower` };
  }
  if (q === 'canopy' && r.plaza?.ready) {
    r.plaza.pointOf('canopy', _t);
    return { x: _t.x + o.x, z: _t.z + o.z, name: `${r.g.name} canopy` };
  }
  return { x: r.g.cx, z: r.g.cz, name: r.g.name };
}, NAME);

// Spawn ▸ the gate wrecker (the fleet's def: Become fleet.gatewrecker)
registerSpawnable({
  id: 'tollgate.tow', name: 'Gate wrecker (tow truck)', icon: '🪝', group: 'Vehicles', feature: NAME, footprint: 12, cost: { bodies: 1, draws: 1 },
  spawn: (at, ctx) => {
    const fleet = ctx.fleet;
    if (!fleet) return null;
    return fleet.spawn('gatewrecker', { position: { x: at.position.x, y: at.position.y + 0.3, z: at.position.z }, yaw: at.yaw }, { ai: 'parked' });
  },
});

void receiptTotal;
