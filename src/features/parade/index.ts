/**
 * T8-N02 · THE GIANT BALLOON PARADE: eight 18–42 m character balloons on rope teams, a 48-piece marching band whose
 * music dies with its players, four floats with gags, confetti cannons and two packed sidewalks, marching down the
 * city boulevard (or the road under the crosshair) and looping. Puncture, cut, pop, ride a rope. Puff puffs.
 * Spawn ▸ Spectacle · Chaos ▸ Parade · Teleport ▸ Places ▸ Parade · `parade …` · Codex N02.
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlace, registerSpawnable, registerTargetProvider, type PlaceDef, type SpawnHandle } from '../../game/registry';
import { BALLOONS, BALLOON_BY, BALLOON_IDS, type BalloonId } from './BalloonModels';
import { ParadeSystem } from './ParadeSystem';
import './config';

const NAME = 'parade';

declare module '../../core/events' {
  interface GameEvents {
    /** T8-N02: a balloon popped (LOCAL). */
    'parade.pop': { position: THREE.Vector3; balloon: string };
    /** T8-N02: a balloon broke free (riders = handlers still holding on). */
    'parade.free': { position: THREE.Vector3; balloon: string; riders: number };
    /** T8-N02: Puff puffed up (popped false) / popped into the confetti storm (true). */
    'parade.puff': { position: THREE.Vector3; popped: boolean };
    /** T8-N02: the last band player went down. */
    'parade.silence': { position: THREE.Vector3 };
  }
}

/** Public API: ctx.features.parade. */
export interface ParadeApi {
  /** F on foot near a rope team: take a rope / let go. True = handled (the foot playable's hook). */
  boardFrom(kind: 'foot' | 'hero' | 'button'): boolean;
  readonly live: boolean;
  info(): Record<string, unknown>;
}

declare module '../../game/features' {
  interface FeatureMap {
    parade: ParadeApi;
  }
}

let sys: ParadeSystem | null = null;
let gctx: GameContext | null = null;

registerFeature({
  name: NAME,
  ids: ['T8-N02'],
  slot: 'postVehicle',
  create(ctx) {
    gctx = ctx;
    sys = new ParadeSystem(ctx);
    const s = sys;
    ctx.features.parade = {
      boardFrom: (k) => s.boardFrom(k),
      get live() {
        return s.live;
      },
      info: () => s.info(),
    };
    ctx.ui.addButton({
      id: 'parade.rope', slot: 'context', label: 'ROPE', icon: '🎈', modes: ['foot'], priority: 4,
      visible: () => !!s.hold || ((s.live || false) && !!s.candidate()),
      onPress: () => void s.boardFrom('button'),
    });
    return s;
  },
});

const _v = new THREE.Vector3();
function toast(text: string | undefined): void {
  if (text && gctx) gctx.events.emit('toast', { text, ms: 2400 });
}

const handle = (): SpawnHandle => ({
  get alive() {
    return !!sys?.live;
  },
  get position() {
    return sys?.columnPoint(new THREE.Vector3()) ?? null;
  },
  despawn: () => void sys?.clear(),
});

registerSpawnable({
  id: 'parade.city', name: 'Balloon parade (the city boulevard)', icon: '🎈', group: 'Spectacle', feature: NAME, footprint: 40,
  cost: { draws: 20, bodies: 12 },
  spawn: () => {
    if (!sys) return null;
    toast(sys.spawnCity());
    return sys.live ? handle() : null;
  },
});
registerSpawnable({
  id: 'parade.here', name: 'Balloon parade here (along this road)', icon: '🎏', group: 'Spectacle', feature: NAME, footprint: 40,
  cost: { draws: 20, bodies: 12 },
  spawn: (at) => {
    if (!sys) return null;
    toast(sys.spawnAt(at.position, at.yaw));
    return handle();
  },
});
for (const b of BALLOONS) {
  registerSpawnable({
    id: `parade.balloon.${b.id}`, name: `One balloon here: ${b.name} (${b.blurb})`, icon: b.icon, group: 'Spectacle', feature: NAME, footprint: 14,
    cost: { draws: 2, bodies: 1 },
    spawn: (at) => {
      if (!sys) return null;
      toast(sys.oneBalloon(b, at.position));
      return { alive: true, position: null, despawn: () => {} };
    },
  });
}
registerSpawnable({
  id: 'parade.clear', name: 'Clear the parade', icon: '🧹', group: 'Spectacle', feature: NAME, footprint: 1,
  spawn: () => {
    toast(sys?.clear());
    return null;
  },
});

// ── God → Chaos → Parade ──
const god = (id: string, label: string, icon: string, command: string) =>
  registerGodItem({ id: `parade.${id}`, tab: 'chaos', section: 'Balloon parade', label, icon, feature: NAME, kind: 'button', command, onPress: () => toast(gctx?.commands.exec?.(command) as string | undefined) });
god('city', 'Balloon parade (city)', '🎈', 'parade city');
god('popPuff', 'Pop Puff (twice)', '🐡', 'parade pop puff');
god('holeRex', 'Rocket hole in Rex', '🦕', 'parade hole rex 0.6');
god('cutClank', 'Cut Clank loose', '🤖', 'parade cut clank');
god('finale', 'Fireworks finale', '🎆', 'parade finale');
god('clear', 'Clear the parade', '🧹', 'parade clear');

// ── Teleport ▸ Places ──
registerPlace((ctx: GameContext): PlaceDef[] => {
  if (!sys?.live) return [];
  const p = sys.columnPoint(_v);
  if (!p) return [];
  const o = ctx.origin.offset;
  return [{ id: 'parade', name: 'Parade (city)', icon: '🎈', category: 'site', feature: NAME, ax: p.x + o.x + 18, az: p.z + o.z, ay: p.y + 2, blurb: 'The Giant Balloon Parade, marching now.' }];
});

registerTargetProvider((words) => {
  if (!sys?.live) return null;
  const w = words.join(' ');
  if (!/\b(parade|marching band)\b/.test(w) || !gctx) return null;
  const o = gctx.origin.offset;
  for (const id of BALLOON_IDS) {
    if (w.includes(id)) {
      const b = sys.findBalloon(id);
      if (b) return { x: b.center.x + o.x, z: b.center.z + o.z, name: b.def.name };
    }
  }
  const p = sys.columnPoint(_v);
  return p ? { x: p.x + o.x, z: p.z + o.z, name: 'the balloon parade' } : null;
}, NAME);

// ── commands ──
const DOC =
  'parade [city|here|clear|status] — the Giant Balloon Parade (city = down the city boulevard, here = along the road ahead of you) · ' +
  'parade balloon <sunny|clank|puff|toast|glim|rex|nana|comet> [here] — one tethered balloon ahead of you · ' +
  'parade pop <name> — burst it (Puff: the first pop puffs it up, the second is the big bang + a 20 s confetti storm) · ' +
  'parade cut <name> — cut every rope (it rises; up to 3 handlers hang on and let go at 40–260 m) · ' +
  'parade hole <name> [size 0.05..1.2] — a hole: leak + thrust (0.6 = a rocket hit: wild flight) · ' +
  'parade band — each section: alive/total (the music follows) · parade finale — Y10 fireworks over the last float · parade rope — take / drop the nearest rope (on foot)';

registerAgentCommand(
  NAME,
  (args, _raw, ctx) => {
    gctx = ctx;
    if (!sys) return 'error: parade feature not loaded';
    const sub = args[0] ?? 'city';
    if (sub === 'status' || sub === 'state' || sub === 'info') return JSON.stringify(sys.info());
    if (sub === 'clear' || sub === 'off' || sub === 'stop') return sys.clear();
    if (sub === 'city' || sub === 'start' || sub === 'on') return sys.spawnCity();
    if (sub === 'here') {
      const h = ctx.control.handoff();
      _v.set(h.position.x + Math.sin(h.yaw) * 30, h.position.y, h.position.z + Math.cos(h.yaw) * 30);
      return sys.spawnAt(_v, h.yaw);
    }
    if (sub === 'balloon') {
      const id = args[1] as BalloonId;
      const def = BALLOON_BY[id];
      if (!def) return `error: parade balloon ${BALLOON_IDS.join('|')}`;
      const h = ctx.control.handoff();
      _v.set(h.position.x + Math.sin(h.yaw) * 45, h.position.y, h.position.z + Math.cos(h.yaw) * 45);
      try {
        _v.y = ctx.world.groundHeightAt(_v.x, _v.z);
      } catch {
        /* world */
      }
      return sys.oneBalloon(def, _v);
    }
    const name = (args[1] ?? '') as BalloonId;
    if (sub === 'pop' || sub === 'cut' || sub === 'hole') {
      if (!BALLOON_BY[name]) return `error: parade ${sub} ${BALLOON_IDS.join('|')}`;
      if (sub === 'pop') return sys.pop(name);
      if (sub === 'cut') return sys.cut(name);
      const size = Math.max(0.05, Math.min(1.2, Number(args[2]) || 0.6));
      return sys.hole(name, size);
    }
    if (sub === 'band') return JSON.stringify(sys.bandStatus());
    if (sub === 'finale' || sub === 'fireworks') return sys.finale();
    if (sub === 'rope') return sys.boardFrom('button') ? (sys.hold ? '🎈 you hold a rope' : '🎈 you let go') : 'error: no rope within 7 m (walk up to a rope team on foot)';
    return `error: ${DOC}`;
  },
  DOC,
  { feature: NAME },
);

registerAgentState(NAME, () => (sys?.live ? sys.info() : null));

registerCodex({
  id: 'T8-N02',
  title: 'The Giant Balloon Parade',
  pitch: 'Eight 40-metre balloons, a marching band and 3,000 fans. Pop Puff twice.',
  category: 'Spectacle',
  feature: NAME,
  controls: {
    pc: 'Tab ▸ Spawn ▸ Spectacle ▸ Balloon parade (or Chaos ▸ Balloon parade) · then crash, shoot, cut · on foot F next to a rope team = take a rope (walk to steer the balloon), Space / F = let go.',
    pad: 'God menu ▸ Spawn ▸ Spectacle · INTERACT next to a rope team = take a rope · UP (jump) = let go.',
    phone: '☰ GOD ▸ Spawn ▸ Spectacle · on foot near a rope team the ROPE 🎈 button takes / drops a rope.',
  },
  tryIt: 'parade city; wait 1; teleport parade',
});
