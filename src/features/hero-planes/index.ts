/**
 * H05 · Hero vs planes (owner T8). Slice C first: PUPPET, hero-independent (the ki hero H01 adds G / crosshair picks
 * and the strings from his hand through `setAnchor`). This file: the feature (slot fx: the strings face the final
 * camera; the puppet cam is composed by the director's lateUpdate, or here without it), the map card action
 * 🪄 Puppet on sky planes (U02 registerMapAction + pickTarget), god-menu items, Codex H05, the `puppet` command and
 * gca.json().features.puppet.
 */
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem } from '../../game/registry';
import { registerMapAction, type MapTarget } from '../../ui/map/actions';
import { gatherMarkers } from '../../ui/map/live';
import { HP } from './config';
import { PuppetSystem } from './Puppet';
import type { PuppetTargetSpec } from './types';
import './types';

const NAME = 'heroPlanes';
let sys: PuppetSystem | null = null;

registerFeature({
  name: NAME,
  ids: ['H05'],
  slot: 'fx',
  create: (ctx) => {
    sys = new PuppetSystem(ctx);
    return sys;
  },
});

const gctx = () => sys?.ctx ?? null;

function toast(ctx: GameContext, r: string): void {
  if (!r) return;
  const err = r.startsWith('error');
  ctx.events.emit('toast', { text: err ? `⚠ ${r.replace(/^error:?\s*/, '')}` : r, ms: err ? 2200 : 2800 });
}

/** The live sky plane behind a map 'plane' target (not hit), else null. */
function skyLive(t: MapTarget, ctx: GameContext): boolean {
  const id = Number(t.id);
  const sky = ctx.missiles?.sky;
  if (!sky || !Number.isFinite(id)) return false;
  for (const p of sky) if (p.id === id) return !p.hit;
  return false;
}

const isPuppet = (id: number) => !!sys && sys.slots.some((s) => s.flying && s.id === id);

// ─────────────────────────────── U02 · the sky plane card ───────────────────────────────
registerMapAction({
  id: 'plane.puppet',
  label: (t) => (isPuppet(Number(t.id)) ? 'Re-aim puppet' : 'Puppet'),
  icon: '🪄',
  targets: ['plane'],
  feature: NAME,
  order: 15,
  tone: 'mint',
  keepOpen: true,
  toast: 'none',
  aliases: ['puppet'],
  doc: 'violet ki strings take that plane: then pick what it crashes into (a place, a spot, another plane, a ship); the camera rides it in',
  when: (t, ctx) => !!sys && !!ctx.skyTraffic && skyLive(t, ctx),
  run: (t, ctx) => {
    if (!sys) return 'error: puppet strings are off';
    const id = Number(t.id);
    if (!Number.isFinite(id)) return 'error: which plane?';
    return sys.pickTargetFor(id) ? `🪄 pick what the ${t.name} crashes into` : (ctx.features.map ? 'error: the map cannot pick now' : 'error: no map');
  },
});

// ─────────────────────────────── god menu (Chaos → Puppet strings) ───────────────────────────────
registerGodItem({
  id: 'heroPlanes.pick', tab: 'chaos', section: 'Puppet strings', label: 'Puppet a plane (pick it on the map)', icon: '🪄', feature: NAME, kind: 'button',
  onPress: () => {
    const ctx = gctx();
    if (!ctx || !sys) return;
    // after the god menu has closed
    window.setTimeout(() => {
      if (!sys?.pickPlane()) toast(ctx, 'error: the map cannot open now');
    }, 90);
  },
  command: 'puppet pick',
});
registerGodItem({
  id: 'heroPlanes.jumbo', tab: 'chaos', section: 'Puppet strings', label: 'A jumbo on the strings → downtown', icon: '✈️', feature: NAME, kind: 'button',
  onPress: () => {
    const ctx = gctx();
    if (ctx) toast(ctx, ctx.commands.exec('puppet spawn jumbo to downtown in 16'));
  },
  command: 'puppet spawn jumbo to downtown in 16',
});
registerGodItem({
  id: 'heroPlanes.me', tab: 'chaos', section: 'Puppet strings', label: 'The nearest plane → into you', icon: '😈', feature: NAME, kind: 'button',
  onPress: () => {
    const ctx = gctx();
    if (ctx) toast(ctx, ctx.commands.exec('puppet nearest to me'));
  },
  command: 'puppet nearest to me',
});
registerGodItem({
  id: 'heroPlanes.release', tab: 'chaos', section: 'Puppet strings', label: 'Let go of every puppet', icon: '✂️', feature: NAME, kind: 'button',
  onPress: () => {
    const ctx = gctx();
    if (ctx && sys) toast(ctx, sys.release());
  },
  command: 'puppet release',
});

// ─────────────────────────────── Codex ───────────────────────────────
registerCodex({
  id: 'H05',
  title: 'Puppet strings',
  pitch: 'Pick any plane in the sky, pick anything on the map: violet ki strings fly it in while the camera rides along.',
  category: 'Hero',
  feature: NAME,
  controls: {
    pc: 'N map → click a plane → 🪄 Puppet → click what it crashes into (a place, a spot, another plane) · C back to your camera · 🎥 PUPPET CAM button rides again',
    pad: 'MAP → plane card → 🪄 Puppet (RB / A) → A on a target · CAM toggles the puppet cam while one flies',
    phone: 'MAP → tap a plane → 🪄 Puppet → tap a target · 🎥 / ↩ button switches cameras · god menu → Chaos → Puppet strings',
  },
  actions: ['heroPlanes.cam'],
  tryIt: 'puppet spawn jumbo to downtown in 16',
});

// ─────────────────────────────── video maker: puppet ───────────────────────────────
const DOC =
  'puppet nearest [type] to <target> [cam off] · puppet <plane id> to <target> · puppet spawn <type> to <target> [in <s>] [from <n|ne|e|…|deg>] · ' +
  'targets: a place (downtown, airport, a tower, places), "x z" absolute, me (whatever you control, live), here, plane <id> (a mid-air), ship <id> · ' +
  'puppet list · puppet release [id] · puppet cam on|off · puppet pick [id] (the map flow) · ' +
  'violet strings take the plane: it turns, holds height until the glide slope reaches 14°, dives at 1.3 × cruise and slams in (towers at 60 % height, the tallest building near a place); the camera rides behind it, cuts wide 1.5 s before impact in slow motion and holds on the fireball';

const COMPASS: Record<string, number> = { n: 0, north: 0, ne: 45, e: 90, east: 90, se: 135, s: 180, south: 180, sw: 225, w: 270, west: 270, nw: 315 };
const STOP = new Set(['cam', 'camera', 'in', 'from']);

/** Parse the target words (after "to" / "into" / "at"). */
function parseTarget(words: string[], ctx: GameContext): PuppetTargetSpec | string {
  const o = ctx.origin.offset;
  const q = words.join(' ').trim();
  if (!q) return 'error: puppet … to <place | me | here | plane <id> | ship <id> | x z>';
  if (q === 'me' || q === 'you' || q === 'myself') {
    const me = ctx.control.handoff().position;
    return { kind: 'me', ax: me.x + o.x, az: me.z + o.z, name: 'you' };
  }
  if (q === 'here') {
    const me = ctx.control.handoff().position;
    return { kind: 'ground', ax: me.x + o.x, az: me.z + o.z, name: 'right here' };
  }
  if (words[0] === 'plane' || words[0] === 'flight') {
    const id = Number(words[1]);
    const p = ctx.missiles?.sky.find((s) => s.id === id && !s.hit);
    if (!p) return `error: no sky plane #${words[1] ?? '?'} ("traffic" lists them)`;
    return { kind: 'plane', ax: p.ax, az: p.az, ay: p.alt, name: `the ${p.name.split(' · ')[0]} #${id}`, id: String(id) };
  }
  if (words[0] === 'ship') {
    const m = words[1] ? gatherMarkers(ctx, [], 'ship').find((x) => x.id === words[1]) : undefined;
    if (!m) return `error: no ship ${words[1] ?? '<id>'} on the map (ships: map ships)`;
    return { kind: 'ship', ax: m.ax, az: m.az, name: m.name || `ship ${m.id}`, id: m.id };
  }
  const t = ctx.commands.findTarget(words);
  if (!t) return `error: no place "${q}" (places lists them, or give "x z")`;
  return { kind: 'place', ax: t.x, az: t.z, name: t.name };
}

/** The nearest sky plane (any tier, not hit, not a puppet, not parked) to what you control; optional type prefix. */
function nearestPlane(ctx: GameContext, type: string | null): number | null {
  const sky = ctx.missiles?.sky;
  if (!sky?.length) return null;
  const o = ctx.origin.offset;
  const me = ctx.control.handoff().position;
  const mx = me.x + o.x, my = me.y, mz = me.z + o.z;
  let best: number | null = null;
  let bd = HP.puppet.nearestRange;
  for (const p of sky) {
    if (p.hit || p.phase === 'parked' || isPuppet(p.id)) continue;
    if (type && !p.type.startsWith(type)) continue;
    const d = Math.sqrt((p.ax - mx) ** 2 + (p.alt - my) ** 2 + (p.az - mz) ** 2);
    if (d < bd) {
      bd = d;
      best = p.id;
    }
  }
  return best;
}

function command(args: string[], _raw: string, ctx: GameContext): string {
  if (!sys) return 'error: puppet strings are off';
  const w = args;
  if (!w.length) {
    const L = sys.puppets();
    return L.length ? `${L.length} puppet${L.length > 1 ? 's' : ''}: ${L.map((p) => `#${p.id} ${p.name} → ${p.target} (${p.phase}, ${p.dist} m)`).join(' · ')}` : DOC;
  }
  const verb = w[0];
  if (verb === 'list' || verb === 'status') {
    const L = sys.puppets();
    return L.length ? JSON.stringify(L) : 'no puppets (puppet nearest to <place>)';
  }
  if (verb === 'release' || verb === 'stop' || verb === 'off') {
    const id = Number(w[1]);
    return sys.release(Number.isFinite(id) ? id : undefined);
  }
  if (verb === 'cam' || verb === 'camera') return sys.setCam(w[1] !== 'off');
  if (verb === 'pick' || verb === 'map') {
    const id = Number(w[1]);
    const ok = Number.isFinite(id) ? sys.pickTargetFor(id) : sys.pickPlane();
    return ok ? '🪄 the map is open: pick on it (Esc cancels)' : 'error: the map cannot open now';
  }
  // options anywhere after the target: cam on|off · in <s> · from <dir>
  const camI = w.findIndex((x) => x === 'cam' || x === 'camera');
  const cam = camI >= 0 ? w[camI + 1] !== 'off' : true;
  const inI = w.indexOf('in');
  const secs = inI >= 0 ? parseFloat(w[inI + 1] ?? '') : NaN;
  const fromI = w.indexOf('from');
  const fw = fromI >= 0 ? (w[fromI + 1] ?? '') : '';
  const fromDeg = fw ? (COMPASS[fw] ?? parseFloat(fw)) : NaN;
  const toI = w.findIndex((x) => x === 'to' || x === 'into' || x === 'at' || x === 'on');
  if (toI < 0) return `error: puppet ${w.join(' ')} to <target>? · ${DOC}`;
  let end = w.length;
  for (let i = toI + 1; i < w.length; i++) {
    if (STOP.has(w[i])) {
      end = i;
      break;
    }
  }
  const target = parseTarget(w.slice(toI + 1, end), ctx);
  if (typeof target === 'string') return target;
  if (verb === 'spawn' || verb === 'new') {
    const type = w[1] && w[1] !== 'to' ? w[1] : 'jumbo';
    return sys.spawnPuppet(type, target, { seconds: Number.isFinite(secs) ? secs : undefined, fromDeg: Number.isFinite(fromDeg) ? fromDeg : undefined, cam });
  }
  let id: number | null;
  if (verb === 'nearest' || verb === 'closest' || verb === 'any') {
    const type = toI > 1 ? w[1] : null;
    id = nearestPlane(ctx, type);
    if (id === null) return `error: no ${type ?? 'plane'} in the sky within ${Math.round(HP.puppet.nearestRange / 1000)} km (puppet spawn <type> to <target>)`;
  } else {
    id = Number(verb.replace(/^#/, ''));
    if (!Number.isFinite(id)) return `error: puppet <nearest | plane id | spawn <type>> to <target> · ${DOC}`;
  }
  return sys.puppet(id, target, { cam });
}

registerAgentCommand('puppet', command, DOC, { feature: NAME, aliases: ['puppets'] });

registerAgentState('puppet', () => {
  if (!sys) return null;
  return { puppets: sys.puppets(), cam: sys.camOn, flying: sys.flying, hits: sys.hits, started: sys.started };
});
