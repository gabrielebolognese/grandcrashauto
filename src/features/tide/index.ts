/**
 * T8-N07 · Human Tide: twenty thousand people poured like water. They flood the streets (a crowd fluid on a grid that
 * follows them), go round corners (a goal field), pile up against walls, climb the facades floor by floor (glass
 * bursts) until the overloaded tower topples toward them (D03), part around vehicles in a bow wave (C03 ragdolls,
 * drag, stalled cars float), get blasted into craters that refill, follow you (Lead), build a pyramid, carry you on
 * ten thousand hands (crowd-surf) and drain away. Feature 'tide' (slot preVehicle) = ctx.features.tide.
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerSpawnable, type SpawnHandle } from '../../game/registry';
import { len2 } from '../../core/math';
import { TIDE } from './config';
import { TideSystem, type TideStats } from './TideSystem';

const NAME = 'tide';

/** Public API (ctx.features.tide). Positions LOCAL. */
export interface TideApi {
  /** Pour n people at a LOCAL point flowing along a direction. */
  pour(at: { x: number; z: number }, dir: { x: number; z: number }, n: number): string;
  lead(on: boolean): void;
  /** Climb the building under a LOCAL point ('tallest' = the tallest near the tide). */
  climb(target: { x: number; z: number } | 'tallest'): string;
  pyramid(at: { x: number; z: number }, height?: number): string;
  drain(): string;
  stats(): TideStats;
  readonly alive: boolean;
}

declare module '../../game/features' {
  interface FeatureMap {
    tide: TideApi;
  }
}

let sys: TideSystem | null = null;

registerFeature({
  name: NAME,
  ids: [],
  slot: 'preVehicle',
  create: (ctx: GameContext) => {
    const s = (sys = new TideSystem(ctx));
    ctx.features.tide = {
      pour: (at, dir, n) => s.pour(at.x, at.z, dir.x, dir.z, n),
      lead: (on) => s.setLead(on),
      climb: (target) => climbAt(ctx, s, target),
      pyramid: (at, height) => s.pyramid(at.x, at.z, height),
      drain: () => s.drain(),
      stats: () => s.stats(),
      get alive() {
        return s.alive;
      },
    };
    return s;
  },
});

const _o = new THREE.Vector3();
const _d = new THREE.Vector3();

/** The crosshair point (LOCAL): the view ray onto the world, else ~d m ahead on the ground. Plus the view direction. */
function crosshair(ctx: GameContext, d = 70): { x: number; z: number; dx: number; dz: number } {
  const cam = ctx.engine.camera;
  cam.getWorldDirection(_d);
  _o.copy(cam.position);
  let x: number, z: number;
  const hit = ctx.physics.raycast(_o, _d, 600);
  if (hit && hit.toi > 4) {
    x = _o.x + _d.x * hit.toi;
    z = _o.z + _d.z * hit.toi;
  } else {
    const h = ctx.control.handoff();
    const hl = len2(_d.x, _d.z) || 1;
    x = h.position.x + (_d.x / hl) * d;
    z = h.position.z + (_d.z / hl) * d;
  }
  let dx = _d.x, dz = _d.z;
  const l = len2(dx, dz);
  if (l < 1e-3) {
    const h = ctx.control.handoff();
    dx = Math.sin(h.yaw);
    dz = Math.cos(h.yaw);
  } else {
    dx /= l;
    dz /= l;
  }
  return { x, z, dx, dz };
}

/** A place phrase → LOCAL x/z (null = not found). 'me' / 'here' = the player. */
function placeOf(ctx: GameContext, words: string[]): { x: number; z: number; name: string } | null {
  if (!words.length || words[0] === 'here' || words[0] === 'me') {
    const h = ctx.control.handoff();
    return { x: h.position.x, z: h.position.z, name: 'you' };
  }
  if (words[0] === 'crosshair' || words[0] === 'ahead') {
    const c = crosshair(ctx);
    return { x: c.x, z: c.z, name: 'the crosshair' };
  }
  const t = ctx.commands.findTarget(words);
  if (!t) return null;
  return { x: t.x - ctx.origin.offset.x, z: t.z - ctx.origin.offset.z, name: t.name };
}

function climbAt(ctx: GameContext, s: TideSystem, target: { x: number; z: number } | 'tallest'): string {
  if (!s.alive) return 'error: no tide (pour one first: humantide 20000)';
  let li = -1;
  if (target === 'tallest') {
    const f = s.front(_o) ?? ctx.control.handoff().position;
    li = s.tallestLot(f.x, f.z, 450);
  } else {
    li = s.lotAt(target.x, target.z);
    if (li < 0) li = s.tallestLot(target.x, target.z, 40);
  }
  if (li < 0) return 'error: no building there inside the tide\'s reach';
  return s.climbLot(li);
}

function toast(ctx: GameContext, r: string): void {
  ctx.events.emit('toast', { text: r.startsWith('error') ? r.slice(7) : `🌊 ${r.replace(/^tide: /, '')}`, ms: 2600 });
}

function pourHere(n: number): void {
  const s = sys;
  if (!s) return;
  const ctx = (s as unknown as { ctx: GameContext }).ctx;
  const c = crosshair(ctx);
  toast(ctx, s.pour(c.x, c.z, c.dx, c.dz, n));
}

// ─────────────────────────────── god menu ───────────────────────────────
const SECTION = 'Human Tide';
registerGodItem({
  id: 'tide.pour5', tab: 'world', section: SECTION, label: 'Human Tide 5k', icon: '🌊', feature: NAME, kind: 'button',
  command: 'humantide 5000', onPress: () => pourHere(TIDE.small),
});
registerGodItem({
  id: 'tide.pour10', tab: 'world', section: SECTION, label: 'Human Tide 10k', icon: '🌊', feature: NAME, kind: 'button',
  command: 'humantide 10000', onPress: () => pourHere(TIDE.medium),
});
registerGodItem({
  id: 'tide.pour20', tab: 'world', section: SECTION, label: 'Human Tide 20k', icon: '🌊', feature: NAME, kind: 'button',
  command: 'humantide 20000', onPress: () => pourHere(TIDE.big),
});
registerGodItem({
  id: 'tide.lead', tab: 'world', section: SECTION, label: 'Lead the tide', icon: '🧲', feature: NAME, kind: 'toggle',
  command: 'humantide lead on', get: () => !!sys?.leadOn, set: (v) => sys?.setLead(!!v),
});
registerGodItem({
  id: 'tide.ride', tab: 'world', section: SECTION, label: 'Ride the tide (hero)', icon: '🏄', feature: NAME, kind: 'button',
  command: 'humantide ride', onPress: () => {
    const s = sys;
    if (!s) return;
    toast((s as unknown as { ctx: GameContext }).ctx, s.surfNow(true, true));
  },
});
registerGodItem({
  id: 'tide.climb', tab: 'world', section: SECTION, label: 'Climb target', icon: '🧗', feature: NAME, kind: 'button',
  command: 'humantide climb crosshair', onPress: () => {
    const s = sys;
    if (!s) return;
    const ctx = (s as unknown as { ctx: GameContext }).ctx;
    const c = crosshair(ctx, 120);
    toast(ctx, climbAt(ctx, s, { x: c.x, z: c.z }));
  },
});
registerGodItem({
  id: 'tide.pyramid', tab: 'world', section: SECTION, label: 'Pyramid here', icon: '🔺', feature: NAME, kind: 'button',
  command: 'humantide pyramid', onPress: () => {
    const s = sys;
    if (!s) return;
    const ctx = (s as unknown as { ctx: GameContext }).ctx;
    const c = crosshair(ctx);
    toast(ctx, s.pyramid(c.x, c.z));
  },
});
registerGodItem({
  id: 'tide.drain', tab: 'world', section: SECTION, label: 'Drain', icon: '🚿', feature: NAME, kind: 'button',
  command: 'humantide drain', onPress: () => {
    const s = sys;
    if (!s) return;
    toast((s as unknown as { ctx: GameContext }).ctx, s.drain());
  },
});

// ─────────────────────────────── spawn ───────────────────────────────
function tideHandle(s: TideSystem): SpawnHandle {
  return {
    get alive() {
      return s.alive;
    },
    get position() {
      return s.front(new THREE.Vector3());
    },
    despawn: () => void s.drain(),
  };
}
for (const [id, name, n] of [
  ['tide.small', 'Human Tide (5 000)', () => TIDE.small],
  ['tide.big', 'Human Tide (20 000)', () => TIDE.big],
] as const) {
  registerSpawnable({
    id, name, icon: '🌊', group: 'People', feature: NAME, cost: { draws: 2 }, footprint: 20,
    spawn(at, ctx) {
      const s = sys;
      if (!s) return null;
      // a live tide: another pour of `more` (U = spawn again) at the spot
      const k = s.alive ? Math.min(n(), TIDE.more) : n();
      const yaw = at.yaw;
      const r = s.pour(at.position.x, at.position.z, Math.sin(yaw), Math.cos(yaw), k, s.alive);
      if (r.startsWith('error')) {
        toast(ctx, r);
        return null;
      }
      return tideHandle(s);
    },
  });
}
registerSpawnable({
  id: 'tide.pyramid', name: 'Human pyramid', icon: '🔺', group: 'People', feature: NAME, cost: { draws: 2 }, footprint: 12,
  spawn(at, ctx) {
    const s = sys;
    if (!s) return null;
    const r = s.pyramid(at.position.x, at.position.z);
    if (r.startsWith('error')) {
      toast(ctx, r);
      return null;
    }
    return tideHandle(s);
  },
});

// ─────────────────────────────── codex ───────────────────────────────
registerCodex({
  id: 'tide', title: 'Human Tide', category: 'People', feature: NAME,
  pitch: 'Twenty thousand people, poured like water: they flood, pile, climb and pull towers down.',
  controls: {
    pc: 'Tab ▸ World ▸ Human Tide: 5k / 10k / 20k at the crosshair (along the view) · Lead the tide · Ride the tide · Climb target · Pyramid here · Drain. U (spawn again) pours 2 000 more. Walk onto a deep pile to crowd-surf (Space jumps off, Shift runs across the heads). As the hero (or on foot) with Lead on, stand on the pile: it runs where you look and carries you.',
    pad: 'GOD ▸ World ▸ Human Tide (same entries) · AGAIN pours more · walk onto the pile to surf, A jumps off',
    phone: '☰ GOD ▸ World ▸ Human Tide · the 🌊 TIDE chip: tap = director cam on the front, hold = drain · SURF OFF while carried',
  },
  tryIt: 'teleport downtown; wait 2; humantide 20000 toward tallest; wait 6; humantide climb tallest; wait 8; humantide ride',
});

// ─────────────────────────────── commands ───────────────────────────────
const DOC =
  'humantide [n] [at <place>] [toward <place>|tallest|me] · humantide more · humantide lead on|off · humantide climb <place|tallest|crosshair> · humantide pyramid [at <place>] [height] · ' +
  'humantide drain · humantide clear · humantide surf [hero] [lead] · humantide ride [foot] · humantide stats · T8-N07 Human Tide: n people (default 20000, cap 20k desktop / 5k phones) pour out of a dust burst ' +
  'at the place (default: the crosshair) and flow like water along the view (or toward a place: round corners, filling the streets), pile up against walls, ' +
  'climb facades floor by floor (windows burst) and topple an overloaded tower toward the crowd. Drive through it (bow wave, ragdolls, drag), blast craters into it, ' +
  'lead it (it follows you), build a pyramid, crowd-surf on top of it, drain it. ' +
  'ride = the hero (or you on foot) stands on the deepest pile with Lead on: the tide runs where you look and carries you (wave-riding). ' +
  'The ~40 nearest piled people are full C01 bodies (shoulder-climbing, hands up); blasted people come out sooty.';

// `tide` is O01's sea rise (src/features/water): the people are `humantide`
registerAgentCommand(
  'humantide',
  (args, _raw, ctx) => {
    const s = sys;
    if (!s) return 'error: the tide feature is off';
    const a = args.map((x) => x.toLowerCase());
    const w = a[0] ?? '';
    if (w === 'stats' || w === 'state' || w === 'status') return `tide: ${JSON.stringify(s.stats())}`;
    if (w === 'drain' || w === 'off') return s.drain();
    if (w === 'clear') {
      s.clear();
      return 'tide: cleared';
    }
    if (w === 'lead') {
      const v = a[1];
      const on = v === 'off' || v === 'false' || v === '0' ? false : v === 'on' || v === 'true' || v === '1' ? true : !s.leadOn;
      s.setLead(on);
      return `tide: lead ${on ? 'on (the tide follows you)' : 'off'}`;
    }
    if (w === 'climb') {
      const rest = a.slice(1);
      if (!rest.length || rest[0] === 'tallest' || rest[0] === 'tower') return climbAt(ctx, s, 'tallest');
      const p = placeOf(ctx, rest);
      if (!p) return `error: no place "${rest.join(' ')}"`;
      return climbAt(ctx, s, p);
    }
    if (w === 'pyramid') {
      let rest = a.slice(1);
      let hgt: number | undefined;
      const last = rest[rest.length - 1];
      if (last !== undefined && Number.isFinite(Number(last))) {
        hgt = Number(last);
        rest = rest.slice(0, -1);
      }
      if (rest[0] === 'at') rest = rest.slice(1);
      const p = rest.length ? placeOf(ctx, rest) : placeOf(ctx, ['crosshair']);
      if (!p) return `error: no place "${rest.join(' ')}"`;
      return s.pyramid(p.x, p.z, hgt);
    }
    if (w === 'surf') return s.surfNow(a[1] === 'hero', a.includes('lead'));
    // T8-N07-b: Kestrel on top of the deepest pile, Lead on: the tide runs where he looks and carries him (wave-riding)
    if (w === 'ride') return s.surfNow(a[1] !== 'foot' && a[1] !== 'me', true);
    if (w === 'more') {
      const c = crosshair(ctx);
      return s.pour(c.x, c.z, c.dx, c.dz, TIDE.more, true);
    }
    // humantide [n] [at <place>] [toward <place>]
    let n = TIDE.big;
    let rest = a;
    if (rest.length && Number.isFinite(Number(rest[0].replace(/k$/, '')))) {
      n = Number(rest[0].replace(/k$/, '')) * (rest[0].endsWith('k') ? 1000 : 1);
      rest = rest.slice(1);
    }
    if (rest[0] === 'pour') rest = rest.slice(1);
    const ti = rest.indexOf('toward') >= 0 ? rest.indexOf('toward') : rest.indexOf('to');
    const atWords = rest[0] === 'at' ? rest.slice(1, ti >= 0 ? ti : undefined) : ti > 0 ? rest.slice(0, ti) : ti < 0 ? rest : [];
    const toWords = ti >= 0 ? rest.slice(ti + 1) : [];
    let at: { x: number; z: number } | null;
    let dir = crosshair(ctx);
    if (atWords.length) {
      at = placeOf(ctx, atWords);
      if (!at) return `error: no place "${atWords.join(' ')}"`;
    } else at = { x: dir.x, z: dir.z };
    // the goal
    let goal: { x: number; z: number } | null = null;
    let tallest = false;
    let lead = false;
    if (toWords.length) {
      if (toWords[0] === 'tallest' || toWords[0] === 'tower') tallest = true;
      else if (toWords[0] === 'me' || toWords[0] === 'you') lead = true;
      else {
        goal = placeOf(ctx, toWords);
        if (!goal) return `error: no place "${toWords.join(' ')}"`;
      }
    }
    if (goal) {
      const dx = goal.x - at.x, dz = goal.z - at.z;
      const l = len2(dx, dz) || 1;
      dir = { x: at.x, z: at.z, dx: dx / l, dz: dz / l };
    }
    let r = s.pour(at.x, at.z, dir.dx, dir.dz, Math.max(1, n));
    if (r.startsWith('error')) return r;
    if (goal) s.toward(goal.x, goal.z);
    if (lead) {
      s.setLead(true);
      r += ' · leading: it follows you';
    }
    if (tallest) {
      const li = s.tallestLot(at.x, at.z, 500);
      if (li >= 0) r += ' · ' + s.climbLot(li).replace(/^tide: /, '');
      else r += ' · no building to climb near';
    }
    return r;
  },
  DOC,
  { feature: NAME, aliases: ['horde', 'throng'] },
);

registerAgentState(NAME, () => (sys ? sys.stats() : { off: true }));
