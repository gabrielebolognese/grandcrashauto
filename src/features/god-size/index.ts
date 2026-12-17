/**
 * T2-N10 · Size ray (T2): grow anything that moves up to ×24 or shrink it to a toy. A ribbon of light hits it, it
 * shivers, overshoots like a spring and settles; mass follows size (s^2.2), a grown thing landing hard hits like a
 * meteor. Files: Size.ts (system: targeting, the scaled list + springs, collider writes at 20 Hz, bottom-anchored
 * growth, neighbour shove, impacts, me, input), generic.ts (any Rapier body's colliders scaled), registry.ts
 * (`registerScalable`: owners plug richer objects in), builtins.ts (G04 crates / dumb cars, V01 fleet, P04 sky hook),
 * Look.ts (beam + fresnel shells: 2 draws), Sound.ts, config.ts.
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem } from '../../game/registry';
import { registerMapAction, type MapTarget } from '../../ui/map/actions';
import { missileSystem } from '../weapons/compat';
import { nearestBodies, playerBody } from '../god-strings/Ends';
import { MODES, SizeSystem, type SizeApi } from './Size';
import './builtins';

export { registerScalable, type ScalableDef } from './registry';

const NAME = 'size';

declare module '../../game/features' {
  interface FeatureMap {
    size: SizeApi;
  }
}

let sys: SizeSystem | null = null;

registerFeature({
  name: NAME,
  ids: ['T2-N10'],
  slot: 'postVehicle',
  order: 12,
  create: (ctx: GameContext) => {
    sys = new SizeSystem(ctx);
    ctx.features.size = sys;
    return sys;
  },
});

// ─────────────────────────────── god menu: World → Size ray ───────────────────────────────
const SEC = 'Size ray';
/** Menu presses: the menu blocks input this frame, so act on the next one. */
function soon(fn: (s: SizeSystem) => string): void {
  const s = sys;
  if (!s) return;
  s.armedTouch = true;
  window.setTimeout(() => s.toast(fn(s)), 60);
}
registerGodItem({ id: 'size.grow', tab: 'world', section: SEC, label: 'Grow ahead', icon: '📏', feature: NAME, kind: 'button', onPress: () => soon((s) => (s.setMode(pickGrow(s)), s.fire())), command: 'sizeray grow x4' });
registerGodItem({ id: 'size.shrink', tab: 'world', section: SEC, label: 'Shrink ahead', icon: '🔬', feature: NAME, kind: 'button', onPress: () => soon((s) => (s.setMode(pickShrink(s)), s.fire())), command: 'sizeray shrink x0.1' });
registerGodItem({ id: 'size.meBig', tab: 'world', section: SEC, label: 'Make me huge', icon: '🦖', feature: NAME, kind: 'button', onPress: () => soon((s) => s.me('mul', 4)), command: 'sizeray me 8' });
registerGodItem({ id: 'size.meTiny', tab: 'world', section: SEC, label: 'Make me tiny', icon: '🐜', feature: NAME, kind: 'button', onPress: () => soon((s) => s.me('mul', 0.25)), command: 'sizeray me 0.2' });
registerGodItem({ id: 'size.reset', tab: 'world', section: SEC, label: 'Reset sizes', icon: '↺', feature: NAME, kind: 'button', onPress: () => soon((s) => s.reset('all')), command: 'sizeray reset all' });
registerGodItem({
  id: 'size.factor', tab: 'world', section: SEC, label: 'Ray (📏 button / 5 / POWER)', icon: '📐', feature: NAME, kind: 'choice',
  options: MODES.map((m) => ({ value: m.id, label: `${m.icon} ${m.label}` })),
  get: () => sys?.mode.id ?? 'grow',
  set: (v) => {
    const s = sys;
    if (!s) return;
    s.setMode(String(v));
    s.armedTouch = true;
    s.used();
  },
  command: 'sizeray mode set16',
});

/** The god card's grow keeps a grow mode the player picked (×2 / ×4 / =16), else ×4. */
function pickGrow(s: SizeSystem): string {
  const m = s.mode;
  return (m.op === 'mul' || m.op === 'set') && m.k > 1 ? m.id : 'grow4';
}
function pickShrink(s: SizeSystem): string {
  const m = s.mode;
  return (m.op === 'mul' || m.op === 'set') && m.k < 1 ? m.id : 'shrink';
}

// ─────────────────────────────── Codex ───────────────────────────────
registerCodex({
  id: 'T2-N10',
  title: 'Size ray',
  pitch: 'Grow a bus to 190 m, the traffic jam ahead into a wall of giants, your own car into a monster. Shrink a jumbo to a toy. Then crash into it.',
  category: 'God mode',
  feature: NAME,
  controls: {
    pc: '5 fires the ray at the crosshair (mouse wheel while 5 is held = mode: GROW ×2 / ×4 · SHRINK ×½ · SET ×16 / ×0.1 · ME bigger / smaller · RESET) · hold 5 on a target = keeps growing (or shrinking) while held, release = springy settle · Shift+5 = everything back to its own size · below ×0.05 things pop out of existence',
    pad: 'View + RB (POWER) when the size ray was the last god power: tap = fire, hold = continuous · while View is held: LT = shrink ×½, RT = grow ×2 (aim with the camera stick)',
    phone: '☰ GOD → World → Size ray: 📏 Grow ahead, 🔬 Shrink ahead, 🦖 Make me huge, 🐜 Make me tiny, ↺ Reset, the ray mode · then the 📏 button: tap = fire at the screen centre, long-press = next mode · on the map: 📏 Grow / 🔬 Shrink on cars, planes and ships',
  },
  actions: ['god.power'],
  tryIt: 'teleport city; spawn bus x3 ahead 45; wait 1.5; sizeray grow x8 bus nearest; wait 3; sizeray shrink x0.1 bus nearest',
  caption: { pc: 'Aim at a bus, tap 5 three times', pad: 'View + RB on a bus, then RT, RT', phone: '☰ → World → Size ray → 📏 Grow ahead' },
  icon: '📏',
});

registerAgentState(NAME, () => (sys ? sys.json() : { off: true }));

// ─────────────────────────────── map: 📏 Grow / 🔬 Shrink ───────────────────────────────
for (const grow of [true, false]) {
  registerMapAction({
    id: grow ? 'size.grow' : 'size.shrink',
    label: grow ? '📏 Grow' : '🔬 Shrink',
    icon: grow ? '📏' : '🔬',
    targets: ['vehicle', 'plane', 'ship'],
    feature: NAME,
    order: 40,
    toast: 'all',
    aliases: grow ? ['grow', 'bigger'] : ['shrink', 'smaller'],
    doc: grow ? 'the size ray from the sky: this car / plane / ship ×4' : 'the size ray from the sky: this car / plane / ship ×¼',
    run: (t: MapTarget, ctx: GameContext) => {
      const s = sys;
      if (!s) return 'error: the size ray is off';
      const h = mapBody(ctx, t);
      if (h === null) return `error: nothing to size at ${t.name}`;
      return s.sizeBody(h, 'mul', grow ? 4 : 0.25, 'sky');
    },
  });
}

/** The body behind a map target (sky planes pinned real first), or null. */
function mapBody(ctx: GameContext, t: MapTarget): number | null {
  if (t.kind === 'plane' && t.id !== undefined) {
    const id = Number(t.id);
    const st = ctx.skyTraffic;
    const p = st && Number.isFinite(id) ? st.pin(id, 900) : null;
    const b = p ? missileSystem(ctx)?.traffic?.body(p) : null;
    if (b) return b.handle;
  }
  const o = ctx.origin.offset;
  const p = new THREE.Vector3(t.ax - o.x, 0, t.az - o.z);
  p.y = groundAt(ctx, p.x, p.z) + 2;
  const h = nearestBodies(ctx, 'thing', p, 40, 1, new Set());
  return h.length ? h[0] : null;
}

function groundAt(ctx: GameContext, x: number, z: number): number {
  try {
    const g = ctx.world.groundHeightAt(x, z);
    return Number.isFinite(g) ? g : 0;
  } catch {
    return 0;
  }
}

// ─────────────────────────────── commands ───────────────────────────────
const DOC =
  'sizeray grow|shrink [xN] [target] (grow = ×2, shrink = ×½ by default; xN multiplies, shrink x4 = ÷4) · sizeray set <s> <target> · ' +
  'sizeray me <s> | me bigger|smaller · sizeray reset [all|<target>] · sizeray list · sizeray mode grow|grow4|shrink|set16|set01|mebig|mesmall|reset · sizeray fire. ' +
  'Targets: nothing = the crosshair · ahead N · at <ax> <az> · spawned last · bus|car|truck|plane|thing nearest · me · a place phrase (the nearest thing there)';

// 'size' is T7's X08 weapon command: the god ray is `sizeray` (alias godsize)
registerAgentCommand('sizeray', (w, _raw, ctx) => command(w, ctx), DOC, { feature: NAME, aliases: ['godsize', 'sizegod'] });

function factor(w: string): number {
  const m = /^[x×*]?(\d*\.?\d+)$/.exec(w);
  return m ? Number(m[1]) : NaN;
}

type Target = { me: true } | { handle: number } | { aim: true } | { error: string };

function target(ctx: GameContext, words: string[]): Target {
  const w0 = words[0] ?? '';
  if (!w0 || w0 === 'crosshair' || w0 === 'aim' || w0 === 'there') return { aim: true };
  if (w0 === 'me' || w0 === 'myself' || w0 === 'you') return { me: true };
  const me = playerBody(ctx);
  const here = new THREE.Vector3();
  if (me) {
    const t = me.translation();
    here.set(t.x, t.y, t.z);
  } else ctx.engine.camera.getWorldPosition(here);
  const first = (p: THREE.Vector3, r: number, kind = 'thing'): Target => {
    const skip = new Set<number>();
    if (me) skip.add(me.handle);
    const h = nearestBodies(ctx, kind, p, r, 1, skip);
    return h.length ? { handle: h[0] } : { error: `error: no ${kind === 'thing' ? 'moving thing' : kind} there` };
  };
  if (w0 === 'ahead') {
    const n = Number(words[1]) || 30;
    const d = new THREE.Vector3();
    ctx.engine.camera.getWorldDirection(d);
    d.y = 0;
    if (d.lengthSq() < 1e-6) d.set(0, 0, 1);
    d.normalize();
    const p = here.clone().addScaledVector(d, n);
    p.y = Math.max(groundAt(ctx, p.x, p.z) + 2, here.y);
    return first(p, Math.max(12, n * 0.35));
  }
  if (w0 === 'at') {
    const ax = Number(words[1]), az = Number(words[2]);
    if (!Number.isFinite(ax) || !Number.isFinite(az)) return { error: 'error: sizeray … at <ax> <az>' };
    const o = ctx.origin.offset;
    const p = new THREE.Vector3(ax - o.x, 0, az - o.z);
    p.y = groundAt(ctx, p.x, p.z) + 2;
    return first(p, 20);
  }
  if ((w0 === 'spawned' || w0 === 'last') && (words[1] === 'last' || words[1] === undefined || w0 === 'last')) {
    const log = ctx.features.spawn?.log() ?? [];
    for (let i = log.length - 1; i >= 0; i--) {
      const pos = log[i].handle.alive ? log[i].handle.position : null;
      if (pos) return first(pos.clone(), 8);
    }
    return { error: 'error: nothing spawned is alive' };
  }
  const kind = w0 === 'nearest' || w0 === 'closest' ? words[1] : words[1] === 'nearest' || words[1] === 'closest' ? w0 : null;
  if (kind) {
    const plane = kind === 'plane' || kind === 'jet' || kind === 'planes';
    return first(here, plane ? 20000 : 800, kind);
  }
  const t = ctx.commands.findTarget(words);
  if (!t) return { error: `error: no target "${words.join(' ')}"` };
  const o = ctx.origin.offset;
  const p = new THREE.Vector3(t.x - o.x, 0, t.z - o.z);
  p.y = groundAt(ctx, p.x, p.z) + 2;
  return first(p, 40);
}

function command(w: string[], ctx: GameContext): string {
  const s = sys;
  if (!s) return 'error: the size ray is off';
  const verb = w[0] ?? 'list';
  const rest = w.slice(1);
  switch (verb) {
    case 'list':
    case 'status':
      return JSON.stringify(s.json());
    case 'mode':
      return s.setMode(rest[0] ?? '');
    case 'fire':
      return s.fire(rest[0]);
    case 'grow':
    case 'bigger':
    case 'shrink':
    case 'smaller': {
      const grow = verb === 'grow' || verb === 'bigger';
      let k = grow ? 2 : 0.5;
      let words = rest;
      const f = rest.length ? factor(rest[0]) : NaN;
      if (Number.isFinite(f) && f > 0) {
        k = grow ? f : f > 1 ? 1 / f : f;
        words = rest.slice(1);
      }
      return apply(s, ctx, words, 'mul', k);
    }
    case 'set': {
      const v = factor(rest[0] ?? '');
      if (!(v > 0)) return 'error: sizeray set <s> <target>';
      return apply(s, ctx, rest.slice(1), 'set', v);
    }
    case 'me': {
      const a = rest[0] ?? '';
      if (a === 'bigger' || a === 'huge' || a === 'grow') return s.me('mul', 2);
      if (a === 'smaller' || a === 'tiny' || a === 'shrink') return s.me('mul', 0.5);
      if (a === 'reset') return s.me('set', 1);
      const v = factor(a);
      return v > 0 ? s.me('set', v) : 'error: sizeray me <s> | bigger | smaller | reset';
    }
    case 'reset': {
      if (!rest.length || rest[0] === 'all') return s.reset('all');
      if (rest[0] === 'now') return s.reset('all', true);
      const t = target(ctx, rest);
      if ('error' in t) return t.error;
      if ('me' in t) return s.me('set', 1);
      if ('aim' in t) return s.fire('reset');
      return s.reset(t.handle);
    }
    default: {
      // `sizeray x4 bus nearest` / `size 0.1 …` = set
      const v = factor(verb);
      if (v > 0) return apply(s, ctx, rest, 'set', v);
      return `error: ${DOC}`;
    }
  }
}

function apply(s: SizeSystem, ctx: GameContext, words: string[], op: 'mul' | 'set', k: number): string {
  const t = target(ctx, words);
  if ('error' in t) return t.error;
  if ('me' in t) return s.me(op, k);
  if ('aim' in t) return s.fireAt(op, k);
  return s.sizeBody(t.handle, op, k);
}
