/**
 * T8-N03 · BIG TOP: a whole travelling circus on the meadow east of the city (and anywhere you pitch one): a striped
 * big top on 4 king poles and 24 side poles that sags, kites and burns; 1,200 people in the bleachers; a 120 s show
 * (stilts, fire juggler, flying trapeze, human pyramid, high wire, the Globe of Speed, the human cannonball); a cannon
 * that takes you or your car; a Globe of Speed and a ferris wheel that break loose and roll.
 * Teleport ▸ Places ▸ Big Top · Spawn ▸ Spectacle · Chaos ▸ Circus · `circus …` · Codex N03.
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlace, registerPlayable, registerSpawnable, registerTargetProvider, type PlaceDef, type SpawnHandle } from '../../game/registry';
import type { ActId } from './Acts';
import { ACTS } from './Acts';
import { CircusSystem } from './CircusSystem';
import { L } from './layout';
import type { Site } from './Site';

const NAME = 'circus';

declare module '../../game/contracts' {
  interface PlayerModes {
    /** T8-N03: in the human cannon / on a bike in the Globe of Speed. */
    circus: true;
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** T8-N03: the cannon fired (LOCAL muzzle, m/s). */
    'circus.fired': { position: THREE.Vector3; speed: number };
    /** T8-N03: the big top came down (poles / fire). LOCAL ring centre. */
    'circus.collapse': { position: THREE.Vector3; why: string };
    /** T8-N03: the canvas lifted off as a kite. */
    'circus.kite': { position: THREE.Vector3 };
    /** T8-N03: a Globe of Speed broke loose. */
    'circus.globe': { position: THREE.Vector3 };
  }
}

/** Public API: ctx.features.circus. */
export interface CircusApi {
  /** F next to the cannon / the Globe / your car on the loading ramp: true = handled (foot / hero / car hooks). */
  boardFrom(kind: 'car' | 'foot' | 'hero'): boolean;
  info(): Record<string, unknown>;
}

declare module '../../game/features' {
  interface FeatureMap {
    circus: CircusApi;
  }
}

let sys: CircusSystem | null = null;
let gctx: GameContext | null = null;

registerFeature({
  name: NAME,
  ids: ['T8-N03'],
  slot: 'postVehicle',
  create(ctx) {
    gctx = ctx;
    sys = new CircusSystem(ctx);
    ctx.features.circus = { boardFrom: (k) => sys?.boardFrom(k) ?? false, info: () => sys?.info() ?? {} };
    return sys;
  },
});

registerPlayable({
  id: 'circus.cannon',
  name: 'Human cannonball',
  icon: '🎪',
  group: 'Characters',
  mode: 'circus',
  feature: NAME,
  get: () => {
    if (!sys) throw new Error('the circus is off');
    return sys.playable;
  },
});

// ── helpers ──
const _v = new THREE.Vector3();
function toast(text: string | undefined): void {
  if (text && gctx) gctx.events.emit('toast', { text, ms: 2400 });
}

function site(): Site | null {
  if (!sys) return null;
  return sys.nearest() ?? sys.ensureCity();
}

function siteHandle(s: Site | null): SpawnHandle | null {
  if (!s) return null;
  const id = s.anchor.id;
  return {
    get alive() {
      return !!sys?.sites.has(id);
    },
    get position() {
      return sys?.sites.get(id)?.center ?? null;
    },
    despawn: () => void sys?.clear(),
  };
}

registerSpawnable({
  id: 'circus.here', name: 'Circus here (the whole lot: big top, cannon, Globe, ferris wheel)', icon: '🎪', group: 'Spectacle', feature: NAME, footprint: 70,
  cost: { draws: 14, bodies: 0 },
  spawn: (at) => {
    if (!sys) return null;
    const r = sys.pitchAt(at.position, at.yaw + Math.PI);
    toast(r);
    return siteHandle(sys.nearest());
  },
});
registerSpawnable({
  id: 'circus.globe', name: 'Globe of Speed (rolling, bikes looping inside)', icon: '🌐', group: 'Spectacle', feature: NAME, footprint: 6,
  cost: { draws: 2, bodies: 1 },
  spawn: (at) => {
    if (!sys) return null;
    toast(sys.spawnGlobe(at.position, at.yaw));
    return { alive: true, position: null, despawn: () => {} };
  },
});
registerSpawnable({
  id: 'circus.clear', name: 'Clear circus', icon: '🧹', group: 'Spectacle', feature: NAME, footprint: 1,
  spawn: () => {
    toast(sys?.clear());
    return null;
  },
});

// ── God → Chaos → Circus ──
const SECTION = 'Circus';
const god = (id: string, label: string, icon: string, command: string) =>
  registerGodItem({ id: `circus.${id}`, tab: 'chaos', section: SECTION, label, icon, feature: NAME, kind: 'button', command, onPress: () => toast(gctx?.commands.exec?.(command) as string | undefined) });
god('burn', 'Set the big top on fire', '🔥', 'circus burn');
god('kite', 'Lift the big top off (kite)', '🪁', 'circus kite');
god('pole', 'Knock out a king pole', '🪓', 'circus pole');
god('globe', 'Globe of Speed breaks loose', '🌐', 'circus loose globe');
god('wheel', 'Ferris wheel breaks loose', '🎡', 'circus loose wheel');
god('cannon', 'Fire the cannonball', '🎯', 'circus cannon');

// ── Teleport ▸ Places ──
registerPlace((ctx: GameContext): PlaceDef[] => {
  if (!sys) return [];
  const out: PlaceDef[] = [];
  for (const a of sys.anchors) {
    // arrive at the arch, facing the big top
    _v.set(0, 0, L.arch.z + 14).applyAxisAngle(new THREE.Vector3(0, 1, 0), a.yaw);
    out.push({
      id: `circus-${a.id}`, name: a.name, icon: '🎪', category: 'site', feature: NAME, ax: a.ax + _v.x, az: a.az + _v.z, ay: a.ay,
      yaw: a.yaw + Math.PI, blurb: 'The circus: a big top that comes apart, the human cannon, the Globe of Speed, a ferris wheel.',
      arrive: { heading: ((((-a.yaw * 180) / Math.PI) % 360) + 540) % 360 - 180 },
    });
  }
  void ctx;
  return out;
});

registerTargetProvider((words) => {
  if (!sys) return null;
  const w = words.join(' ');
  if (!/\b(circus|big ?top|circus tent|globe of speed|human cannon|cannonball)\b/.test(w)) return null;
  const s = sys.nearest();
  const a = s?.anchor ?? sys.anchors[0];
  if (!a) return null;
  return { x: a.ax, z: a.az, name: a.name };
}, NAME);

// ── commands ──
const ACT_IDS: ActId[] = ['band', 'stilts', 'juggler', 'trapeze', 'pyramid', 'wire', 'globe', 'cannon', 'bow'];
const DOC =
  'circus [status|city|here|clear] — the Big Top (status = sites, show time, act) · circus act <stilts|juggler|trapeze|pyramid|wire|globe|cannon|bow> — start that act now at the nearest circus · ' +
  'circus cannon [yaw° elev° power0..1] — fire the NPC cannonball (aimed at the net without numbers), or YOU if you are in it · circus load me|car — climb in / put your car in the breech (from anywhere: you are moved there) · ' +
  'circus pole [1..4] — knock out a king pole (the canvas sags; 3 = full collapse) · circus burn — light the canvas (the flames climb the red stripes) · circus loose globe|wheel — break the Globe of Speed / the ferris wheel loose · ' +
  'circus kite — the whole canvas lifts off like a kite · circus ride — ride a bike inside the Globe of Speed';

registerAgentCommand(
  NAME,
  (args, _raw, ctx) => {
    gctx = ctx;
    if (!sys) return 'error: circus feature not loaded';
    const sub = args[0] ?? 'status';
    if (sub === 'status' || sub === 'state') return JSON.stringify(sys.info());
    if (sub === 'clear' || sub === 'off') return sys.clear();
    if (sub === 'here') {
      const p = ctx.control.handoff().position;
      const fwd = ctx.control.handoff().yaw;
      _v.set(p.x + Math.sin(fwd) * 75, p.y, p.z + Math.cos(fwd) * 75);
      return sys.pitchAt(_v, fwd + Math.PI);
    }
    if (sub === 'city') {
      const s = sys.ensureCity();
      return s ? `🎪 the city circus is up at ${Math.round(s.anchor.ax)}, ${Math.round(s.anchor.az)} (teleport circus)` : 'error: the city lot is not found yet (terrain loading): try again in a second';
    }
    if (sub === 'act') {
      const id = args[1] as ActId;
      if (!ACT_IDS.includes(id)) return `error: circus act ${ACT_IDS.join('|')}`;
      const s = site();
      if (!s) return 'error: no circus';
      sys.startAct(s, id);
      return `🎪 ${ACTS.find((a) => a.id === id)!.name} — now`;
    }
    if (sub === 'cannon' || sub === 'fire') {
      const nums = args.slice(1).map(Number).filter((n) => Number.isFinite(n));
      if (sys.op?.kind === 'cannon') {
        const c = sys.op.site.cannon;
        if (nums.length >= 2) {
          c.tYaw = c.yaw = (nums[0] * Math.PI) / 180;
          c.tElev = c.elev = (nums[1] * Math.PI) / 180;
        }
        if (nums.length >= 3) c.power = Math.max(0, Math.min(1, nums[2]));
        sys.fireOp();
        return '🎪 BOOM — you are the cannonball';
      }
      const s = site();
      if (!s) return 'error: no circus';
      return nums.length >= 2 ? s.npcShot(nums[0], nums[1], nums[2]) : s.npcShot();
    }
    if (sub === 'load') {
      const what = args[1] ?? 'me';
      const s = site();
      if (!s) return 'error: no circus';
      if (what === 'car') {
        if (ctx.game.mode !== 'car' || !ctx.vehicle.active) return 'error: drive your car first (become car)';
        return sys.board(s, 'cannon', 'car') === 'ok' ? '🎪 car loaded: circus cannon <yaw> <elev> <power> or FIRE' : 'error: could not load';
      }
      return sys.board(s, 'cannon', 'me') === 'ok' ? '🎪 in the cannon: aim, then FIRE (or circus cannon …)' : 'error: could not climb in';
    }
    if (sub === 'ride') {
      const s = site();
      if (!s) return 'error: no circus';
      return sys.board(s, 'globe', 'me') === 'ok' ? '🌐 riding the wall of death' : 'error: could not get on';
    }
    if (sub === 'pole') {
      const s = site();
      if (!s) return 'error: no circus';
      const n = Math.max(1, Math.min(4, Number(args[1]) || 1 + s.tent.kingsDown()));
      const [kx, kz] = L.kings[n - 1];
      s.toWorld(kx, 4, kz, _v);
      ctx.damage?.apply({ position: _v, radius: 2.5, impulse: 30, damage: 5000, kind: 'impact', source: 'agent', falloff: 'none' });
      ctx.fx.dust(_v, 1);
      return `🪓 king pole ${n} down (${s.tent.kingsDown()}/4)`;
    }
    if (sub === 'burn' || sub === 'fire!' || sub === 'light') {
      const s = site();
      if (!s) return 'error: no circus';
      const n = s.burn();
      return n > 0 ? '🔥 the big top is burning' : 'error: nothing left to burn';
    }
    if (sub === 'kite' || sub === 'lift') {
      const s = site();
      if (!s) return 'error: no circus';
      if (s.tent.state !== 'up') return `error: the canvas is ${s.tent.state}`;
      ctx.control.handoff();
      s.toSite(ctx.engine.camera.position, _v);
      s.tent.forceKite(_v.x, _v.z);
      return '🪁 the guy ropes are snapping…';
    }
    if (sub === 'loose' || sub === 'break') {
      const s = site();
      if (!s) return 'error: no circus';
      const what = args[1] ?? 'globe';
      if (what === 'wheel' || what === 'ferris') return s.looseWheel(null) ? '🎡 the ferris wheel rolls' : 'error: the wheel is already loose';
      return s.looseGlobe(null) ? '🌐 the Globe of Speed breaks loose' : 'error: the Globe is already loose';
    }
    return `error: ${DOC}`;
  },
  DOC,
  { feature: NAME, aliases: ['bigtop'] },
);

registerAgentState(NAME, () => (sys ? sys.info() : null));

registerCodex({
  id: 'T8-N03',
  title: 'Big Top',
  pitch: 'A whole circus, made to come apart. Fire yourself out of the cannon.',
  category: 'Spectacle',
  feature: NAME,
  controls: {
    pc: 'F at the cannon (or drive up the ramp behind it and F: the cannon takes your car) · aim WASD / mouse · hold Shift for powder · Space or click FIRE · F climbs out · X blows the cannon up with you in it · F at the Globe of Speed gate = ride a bike inside (A / D lean). Chaos ▸ Circus: burn, kite, pole, loose Globe / wheel.',
    pad: 'INTERACT at the cannon / the Globe · left stick aim · hold BOOST = powder · FIRE (release) = fire · INTERACT climbs out.',
    phone: 'CANNON 🎪 / GLOBE 🌐 / LOAD context button near them · drag + stick aim · hold FIRE builds powder, release fires · 🧨 POWDER · 🚪 EXIT.',
  },
  tryIt: 'teleport circus; wait 2; circus load me',
});
