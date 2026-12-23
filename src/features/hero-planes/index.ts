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
import type { PuppetSystem } from './Puppet';
import { shipsOf } from './shipLink';
import type { PuppetTargetSpec } from './types';
import './types';

const NAME = 'heroPlanes';
let sys: PuppetSystem | null = null;

registerFeature({
  name: NAME,
  ids: ['H05'],
  slot: 'fx',
  load: 'firstUse', // T1 hook (Z12): the heavy code is its own chunk, fetched on first use / in idle time
  group: 'hero',
  module: async () => {
    const { PuppetSystem } = await import('./Puppet');
    return {
      default: (ctx: GameContext) => {
        sys = new PuppetSystem(ctx);
        return sys;
      },
    };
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

// ─────────────────────────────── U02 · the ship card (slice D: T7's helm rams it into a coast) ───────────────────────────────
registerMapAction({
  id: 'ship.puppet',
  label: 'Puppet: ram a coast',
  icon: '🪄',
  targets: ['ship'],
  feature: NAME,
  order: 15,
  tone: 'mint',
  keepOpen: true,
  toast: 'none',
  doc: 'violet ki strings take that ship: pick the coast / place it rams at flank speed (it beaches there)',
  when: (_t, ctx) => !!sys && !!shipsOf(ctx)?.ram,
  run: (t, ctx) => {
    if (!sys || !t.id) return 'error: which ship?';
    return sys.link.pickShipTargetFor(t.id, t.name) ? `🪄 pick where ${t.name} rams` : (ctx.features.map ? 'error: the map cannot pick now' : 'error: no map');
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
  id: 'heroPlanes.ride', tab: 'chaos', section: 'Puppet strings', label: 'Kestrel rides the nearest jumbo’s wing', icon: '🛩', feature: NAME, kind: 'button',
  onPress: () => {
    const ctx = gctx();
    if (ctx) toast(ctx, ctx.commands.exec('hero ride wing left'));
  },
  command: 'hero ride wing left',
});
registerGodItem({
  id: 'heroPlanes.grab', tab: 'chaos', section: 'Puppet strings', label: 'Kestrel grabs the nearest plane', icon: '✊', feature: NAME, kind: 'button',
  onPress: () => {
    const ctx = gctx();
    if (ctx) toast(ctx, ctx.commands.exec('hero grab nearest plane'));
  },
  command: 'hero grab nearest plane',
});
registerGodItem({
  id: 'heroPlanes.ship', tab: 'chaos', section: 'Puppet strings', label: 'Kestrel lifts the nearest ship out of the sea', icon: '⚓', feature: NAME, kind: 'button',
  onPress: () => {
    const ctx = gctx();
    if (ctx) toast(ctx, ctx.commands.exec('hero grab nearest ship'));
  },
  command: 'hero grab nearest ship',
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
  title: 'Hero vs planes & ships',
  pitch: 'Grab a jumbo, ride its wing, punch through it, puppet any plane into any target, lift a tanker out of the sea and throw it.',
  category: 'Hero',
  feature: NAME,
  controls: {
    pc:
      'As Kestrel: E grabs a plane within 30 m (or dashes to the one under the crosshair, ≤ 800 m) · holding: WASD / mouse swing it, Ctrl drags it down into the ground, E or left click throws it where you aim, hold right mouse 1 s snaps it in half · ' +
      'land on a plane (or E just above it) to RIDE: WASD walk, Ctrl crouch, click punches what you face (an engine off its pylon, a wing off, the roof = punch through), Q stomps through, E lifts it, Space jumps off · ' +
      'G on a plane picks it (violet strings), aim at a building / the ground / another plane, G sends it · C plane cam ↔ hero cam · any mode: N map → plane → 🪄 Puppet · ' +
      'SHIPS: E on a hull lifts it out of the sea (base form ≤ 600 t, 1 Gold ≤ 20 kt, 2 / 3 any ship), E / click throws it, hold right mouse snaps it in two, Ctrl slams it in · G on a ship + G at a coast = it rams it (map → ship → 🪄)',
    pad: 'BRAKE grab / throw (planes and ships) · DOWN while holding = drag / slam it down · ALT hold = snap · FIRE on a wing = punch · HORN (L3) picks the plane or ship in your sights, FIRE / L3 sends it to the crosshair · CAM toggles the puppet cam',
    phone: 'GRAB (r3, reads THROW while holding, LIFT on a wing; ⚓ near a ship) · DOWN drags / slams it down · hold ⚡ snaps it · FIRE punches on a wing · POWER long-press picks the plane or ship in your sights (none: tap one on screen, then tap what it hits; POWER again: the map), 🪄 SEND throws it at the crosshair · 🎥 / ↩ switches cameras',
  },
  actions: ['hero.grab', 'weapon.fire', 'weapon.alt', 'hero.puppet', 'heroPlanes.cam'],
  tryIt: 'sunset; hero at downtown agl 600; wait 1.5; hero ride wing left; wait 2; hero punch engine 1',
});

// ─────────────────────────────── video maker: puppet ───────────────────────────────
const DOC =
  'puppet nearest [type] to <target> [cam off] · puppet <plane id> to <target> · puppet spawn <type> to <target> [in <s>] [from <n|ne|e|…|deg>] · ' +
  'puppet ship <id|nearest> to <target> (T7\'s helm rams it there at flank speed) · ' +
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
  if (verb === 'ship') {
    // puppet ship <id|nearest> to <target>: T7's helm rams it there at flank speed
    const toS = w.findIndex((x) => x === 'to' || x === 'into' || x === 'at' || x === 'on');
    if (toS < 0) return 'error: puppet ship <id | nearest> to <place | here | x z>';
    const tgt = parseTarget(w.slice(toS + 1), ctx);
    if (typeof tgt === 'string') return tgt;
    const ships = shipsOf(ctx);
    if (!ships) return 'error: no ships in this world yet';
    let sid = w[1] && w[1] !== 'to' && w[1] !== 'nearest' ? w[1].replace(/^#/, '') : '';
    if (!sid) {
      const o = ctx.origin.offset;
      const me = ctx.control.handoff().position;
      let bd = Infinity;
      for (const sh of ships.list()) {
        const d = (sh.ax - me.x - o.x) ** 2 + (sh.az - me.z - o.z) ** 2;
        if (d < bd) {
          bd = d;
          sid = sh.id;
        }
      }
      if (!sid) return 'error: no ship anywhere ("ship spawn tanker" makes one)';
    }
    return sys.link.rammingShip(sid, tgt.ax, tgt.az, tgt.name);
  }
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
