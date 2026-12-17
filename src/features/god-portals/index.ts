/**
 * T2-N07 · Wormhole gates (T2): two glowing rings anywhere. Whatever crosses one disc comes out of the other with the
 * same speed, turned into the exit's frame. Up to 3 pairs; shutting a ring is a guillotine (planes split, cars wreck,
 * towers shear); a flat ring under a face-down twin is the infinite drop (faster every pass, 7 / 🚀 fires it sideways).
 * Files: Portals.ts (system: placement, candidates, crossings, far exits, guillotine, loop, meteors, input, save),
 * Rings.ts (data + mapping maths), RingMesh.ts (2 draw calls + speed lines), PortalView.ts (live view, high only),
 * Sound.ts, config.ts. Hooks: core `BodyInterpolator.snap` (T2 hook in Physics.ts), CameraRig.extraFov (mine).
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerBookmarkPart, registerCodex, registerGodItem, registerPlace, type PlaceDef } from '../../game/registry';
import { registerMapAction, type MapTarget } from '../../ui/map/actions';
import { registerMapLinks, type MapLink } from '../../ui/map/live';
import { PT } from './config';
import { PLACE_ACTION, Portals, type PlaceOpts, type PlaceStyle, type PortalsApi } from './Portals';
import type { Which } from './Rings';

const NAME = 'portals';

declare module '../../game/features' {
  interface FeatureMap {
    portals: PortalsApi;
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** T2-N07: a ring was placed / moved (LOCAL centre). */
    'portals.placed': { id: number; pair: number; which: 'a' | 'b'; position: THREE.Vector3; radius: number };
    /** T2-N07: something fast (> 40 m/s) or heavy (> 5 t) went through (LOCAL exit point). kind: player | heavy | body. */
    'portals.crossed': { from: number; to: number; speed: number; mass: number; kind: string; position: THREE.Vector3 };
  }
}

let sys: Portals | null = null;

registerFeature({
  name: NAME,
  ids: ['T2-N07'],
  slot: 'postVehicle',
  order: 8,
  create: (ctx: GameContext) => {
    sys = new Portals(ctx);
    ctx.features.portals = sys;
    return sys;
  },
});

/** Menu presses: the menu blocks input this frame, so act on the next one. */
function soon(fn: () => string | undefined): void {
  window.setTimeout(() => {
    const r = fn();
    if (r) sys?.toast(r);
  }, 60);
}

// ─────────────────────────────── god menu: World → Portals ───────────────────────────────
const SEC = 'Portals';
registerGodItem({ id: 'portals.here', tab: 'world', section: SEC, label: 'Ring here', icon: '🌀', feature: NAME, kind: 'button', onPress: () => soon(() => sys?.placeHere('upright')), command: 'portal a ahead 60' });
registerGodItem({ id: 'portals.hole', tab: 'world', section: SEC, label: 'Hole here', icon: '🕳', feature: NAME, kind: 'button', onPress: () => soon(() => sys?.placeHere('flat')), command: 'portal a ahead 60 flat' });
registerGodItem({ id: 'portals.sky', tab: 'world', section: SEC, label: 'Ring in the sky above me', icon: '☁', feature: NAME, kind: 'button', onPress: () => soon(() => sys?.placeSky()), command: 'portal b sky' });
registerGodItem({
  id: 'portals.map',
  tab: 'world',
  section: SEC,
  label: 'Pick on the map (A, then B)',
  icon: '🎯',
  feature: NAME,
  kind: 'button',
  onPress: () => {
    const s = sys;
    if (!s) return;
    window.setTimeout(() => pickPair(s.ctx), 90);
  },
  command: 'portal a at 0 -400; portal b at 300 -900 alt 400 down',
});
registerGodItem({ id: 'portals.drop', tab: 'world', section: SEC, label: 'Infinite drop', icon: '♾', feature: NAME, kind: 'button', onPress: () => soon(() => sys?.drop()), command: 'portal drop' });
registerGodItem({ id: 'portals.eject', tab: 'world', section: SEC, label: 'Eject (fire the drop sideways)', icon: '🚀', feature: NAME, kind: 'button', onPress: () => soon(() => sys?.eject()), command: 'portal eject' });
registerGodItem({ id: 'portals.shut', tab: 'world', section: SEC, label: 'Shut / reopen the nearest (the guillotine)', icon: '✂', feature: NAME, kind: 'button', onPress: () => soon(() => shutOrOpen()), command: 'portal shut nearest' });
registerGodItem({ id: 'portals.new', tab: 'world', section: SEC, label: 'New pair', icon: '➕', feature: NAME, kind: 'button', onPress: () => soon(() => sys?.newPair()), command: 'portal new' });
registerGodItem({
  id: 'portals.size',
  tab: 'world',
  section: SEC,
  label: 'Ring size',
  icon: '⭕',
  feature: NAME,
  kind: 'choice',
  options: [12, 24, 50, 100, 200].map((v) => ({ value: String(v), label: `${v} m` })),
  get: () => String(nearestSize(sys?.size ?? PT.size)),
  set: (v) => {
    sys?.setSize(Number(v));
  },
  command: 'portal size 50',
});
registerGodItem({ id: 'portals.clear', tab: 'world', section: SEC, label: 'Clear portals', icon: '🧹', feature: NAME, kind: 'button', onPress: () => soon(() => sys?.clear()), command: 'portal clear' });

function nearestSize(r: number): number {
  let best = 24;
  for (const v of [12, 24, 50, 100, 200]) if (Math.abs(v - r) < Math.abs(best - r)) best = v;
  return best;
}

function shutOrOpen(): string {
  const s = sys;
  if (!s) return 'error: the portals feature is off';
  const any = s.rings.some((r) => r.open);
  return any ? s.shut('nearest') : s.open('nearest');
}

/** Two map taps: A, then B (upright, standing on the ground, facing you / the first ring). */
function pickPair(ctx: GameContext): void {
  const s = sys;
  const map = ctx.features.map;
  if (!s || !map) return;
  s.newPair();
  const ok = map.pickPoint(
    (p) => {
      if (!p) return;
      s.toast(placeAbs(ctx, 'a', p.ax, p.az, NaN, { style: 'upright' }));
      window.setTimeout(() => {
        const ok2 = map.pickPoint(
          (q) => {
            if (q) s.toast(placeAbs(ctx, 'b', q.ax, q.az, NaN, { style: 'upright', heading: headingFrom(p.ax, p.az, q.ax, q.az) }));
          },
          { title: 'Ring B: where do things come out?', icon: '🌀' },
        );
        if (!ok2) s.toast('error: the map cannot open now');
      }, 160);
    },
    { title: 'Ring A: where do things go in?', icon: '🌀' },
  );
  if (!ok) s.toast('error: the map cannot open now');
}

/** Compass heading (deg) from one ABSOLUTE point toward another. */
function headingFrom(ax: number, az: number, bx: number, bz: number): number {
  return ((Math.atan2(bx - ax, -(bz - az)) * 180) / Math.PI + 360) % 360;
}

// ─────────────────────────────── Codex ───────────────────────────────
registerCodex({
  id: 'T2-N07',
  title: 'Wormhole gates',
  pitch: 'Two rings. Whatever goes in one comes out of the other. At the same speed.',
  category: 'God mode',
  feature: NAME,
  controls: {
    pc: '7 places ring A where you aim, 7 again ring B, then it moves the older one (Shift+7 = flat: a hole in the ground, or face-down aimed at the sky) · mouse wheel while 7 is held = size · hold 7 = snap the nearest ring shut (the guillotine), hold again = reopen · tap 7 while something falls through the infinite drop = EJECT',
    pad: 'View + RB (POWER) when portals were the last god power: tap = place A / B where you aim, hold = shut / reopen the nearest · size, holes and the infinite drop in View → World → Portals',
    phone: '☰ GOD → World → Portals: 🌀 Ring here, 🕳 Hole here, ☁ Ring in the sky above me, 🎯 Pick on the map, ♾ Infinite drop, ✂ Shut · after ring A the 🌀 Place B button · on the map: long-press → 🌀 Portal here',
  },
  actions: [PLACE_ACTION, 'god.power'],
  tryIt: 'teleport city; portal a ahead 150 flat size 30; portal b sky; spawn bus x4 ahead 150 sky',
  caption: { pc: 'Press 7 on the road, 7 again in the sky, drive in', pad: 'View + RB ahead, then at the sky, drive in', phone: '☰ → World → Portals → 🕳 Hole here, then ☁ sky' },
  icon: '🌀',
});

registerAgentState(NAME, () => (sys ? sys.json() : { off: true }));
registerBookmarkPart(NAME, () => sys?.bookmarkLines() ?? '');

// the newest pair on the map / in the Teleport tab: portal.a / portal.b (older pairs: portal.<pair>.a)
registerPlace(() => {
  const s = sys;
  if (!s) return [];
  const rings = s.rings;
  if (!rings.length) return [];
  const newest = rings.reduce((m, r) => Math.max(m, r.pair), 0);
  const out: PlaceDef[] = [];
  for (const r of rings) {
    const tag = r.pair === newest ? r.which : `${r.pair}.${r.which}`;
    out.push({
      id: `portal.${tag}`,
      name: `Portal ${r.which.toUpperCase()}${r.pair === newest ? '' : ` (pair ${r.pair})`}`,
      icon: '🌀',
      category: 'custom',
      feature: NAME,
      ax: r.ax,
      az: r.az,
      ay: r.ay,
      blurb: `${r.r} m ring · ${r.hole ? 'a hole in the ground' : r.facing === 'up' ? 'flat' : r.facing === 'down' ? 'face-down' : `facing ${r.facing}°`}${r.open ? '' : ' · shut'}`,
      arrive: { agl: Math.max(0, r.ay - groundAbs(s.ctx, r.ax, r.az)) + (r.facing === 'down' ? 40 : 0) },
    });
  }
  return out;
});

// the map: each pair = two ring glyphs joined by a dashed arc
const CSS: readonly [string, string][] = [
  ['#ff7a1a', '#1ad6c8'],
  ['#ff4a5a', '#3aa8ff'],
  ['#ffc23a', '#5affa0'],
];
const links: MapLink[] = [];
registerMapLinks({
  id: 'portals.pairs',
  feature: NAME,
  list: () => {
    links.length = 0;
    const s = sys;
    if (!s) return links;
    const rings = s.rings;
    for (const a of rings) {
      if (a.which !== 'a') continue;
      const b = rings.find((r) => r.pair === a.pair && r.which === 'b');
      const c = CSS[(a.pair - 1) % CSS.length];
      if (!b) {
        links.push({ ax: a.ax, az: a.az, bx: a.ax, bz: a.az, colorA: c[0], colorB: c[0], labelA: 'A', labelB: 'A', dimA: !a.open, dimB: !a.open });
        continue;
      }
      links.push({ ax: a.ax, az: a.az, bx: b.ax, bz: b.az, colorA: c[0], colorB: c[1], labelA: 'A', labelB: 'B', dimA: !a.open, dimB: !b.open });
    }
    for (const b of rings) {
      if (b.which === 'b' && !rings.some((r) => r.pair === b.pair && r.which === 'a')) {
        const c = CSS[(b.pair - 1) % CSS.length];
        links.push({ ax: b.ax, az: b.az, bx: b.ax, bz: b.az, colorA: c[1], colorB: c[1], labelA: 'B', labelB: 'B', dimA: !b.open, dimB: !b.open });
      }
    }
    return links;
  },
});

function groundAbs(ctx: GameContext, ax: number, az: number): number {
  const o = ctx.origin.offset;
  return sys?.groundAt(ax - o.x, az - o.z) ?? 0;
}

// ─────────────────────────────── map: 🌀 Portal here ───────────────────────────────
registerMapAction({
  id: 'portal.here',
  label: (t) => {
    const s = sys;
    if (!s) return null;
    const rings = s.rings;
    const newest = rings.reduce((m, r) => Math.max(m, r.pair), 0);
    const mine = rings.filter((r) => r.pair === newest);
    return mine.length === 1 ? '🌀 Portal B here' : '🌀 Portal here';
  },
  icon: '🌀',
  targets: ['ground', 'place'],
  feature: NAME,
  order: 36,
  toast: 'all',
  aliases: ['portal', 'wormhole'],
  doc: 'a portal ring (A, then B: the key rule) standing on the spot / place, facing you (with an altitude from the card: in the air)',
  run: (t: MapTarget, ctx: GameContext) => {
    const s = sys;
    if (!s) return 'error: the portals feature is off';
    const o = ctx.origin.offset;
    const me = s.me(new THREE.Vector3());
    const head = headingFrom(t.ax, t.az, me.x + o.x, me.z + o.z);
    return placeAbs(ctx, 'next', t.ax, t.az, t.agl && t.agl > 0 ? t.agl : NaN, { style: 'upright', heading: head });
  },
});

/** A ring at an ABSOLUTE x/z: alt (m above the ground) NaN = standing on it (upright) / on it (flat) / skyAlt (down). */
function placeAbs(ctx: GameContext, which: Which | 'next', ax: number, az: number, alt: number, o: PlaceOpts): string {
  const s = sys;
  if (!s) return 'error: the portals feature is off';
  const off = ctx.origin.offset;
  const x = ax - off.x, z = az - off.z;
  const g = s.groundAt(x, z);
  const r = o.r ?? s.size;
  const style = o.style ?? 'upright';
  let y: number;
  if (Number.isFinite(alt)) y = g + alt;
  else if (style === 'flat') y = g + 0.08;
  else if (style === 'down') y = g + PT.skyAlt;
  else y = g + r * PT.standLift;
  if (style === 'upright' && y - r < g) y = g + r * PT.standLift;
  return s.place(which, new THREE.Vector3(x, y, z), { ...o, r });
}

// ─────────────────────────────── commands ───────────────────────────────
const DOC =
  'portal a|b here | ahead N | sky | at <ax> <az> [alt A] [size S] [flat|down|face H] (ABSOLUTE; flat = a hole / lying flat, ' +
  'down = face-down, face H = upright facing compass heading H; default upright facing you) · portal next … (the key rule: A, B, then the older) · ' +
  'portal pair <place> <place> (any place phrase: portal pair pier tower.0; long phrases: … to …) · portal drop [gap] (the infinite drop in front of you) · ' +
  'portal eject · portal shut [a|b|nearest|<id>] · portal open … · portal new (a new pair) · portal size <m> · portal clear · portal list';

registerAgentCommand('portal', (w, _raw, ctx) => command(w, ctx), DOC, { feature: NAME, aliases: ['portals', 'wormhole'] });

interface Mods {
  r: number;
  alt: number;
  style: PlaceStyle | null;
  face: number;
  words: string[];
}

function mods(w: string[]): Mods {
  const m: Mods = { r: NaN, alt: NaN, style: null, face: NaN, words: [] };
  for (let i = 0; i < w.length; i++) {
    const x = w[i];
    if ((x === 'size' || x === 'r' || x === 'radius') && Number.isFinite(Number(w[i + 1]))) m.r = Number(w[++i]);
    else if ((x === 'alt' || x === 'height') && Number.isFinite(Number(w[i + 1]))) m.alt = Number(w[++i]);
    else if ((x === 'face' || x === 'facing' || x === 'heading') && Number.isFinite(Number(w[i + 1]))) {
      m.face = Number(w[++i]);
      m.style = 'upright';
    } else if (x === 'flat' || x === 'hole' || x === 'up') m.style = 'flat';
    else if (x === 'down' || x === 'facedown' || x === 'face-down') m.style = 'down';
    else if (x === 'upright' || x === 'standing') m.style = 'upright';
    else m.words.push(x);
  }
  return m;
}

function forward(ctx: GameContext, out: THREE.Vector3): THREE.Vector3 {
  ctx.engine.camera.getWorldDirection(out);
  try {
    const f = ctx.vehicle.state?.forward;
    if (ctx.game.mode === 'car' && f && f.lengthSq() > 1e-6) out.copy(f);
  } catch {
    /* no car */
  }
  out.y = 0;
  if (out.lengthSq() < 1e-6) out.set(0, 0, 1);
  return out.normalize();
}

function command(w: string[], ctx: GameContext): string {
  const s = sys;
  if (!s) return 'error: the portals feature is off';
  const verb = w[0] ?? '';
  switch (verb) {
    case '':
    case 'list':
    case 'status':
      return JSON.stringify(s.json());
    case 'clear':
    case 'off':
      return s.clear();
    case 'new':
      return s.newPair();
    case 'drop':
    case 'loop':
    case 'infinite': {
      const g = Number(w[1]);
      return s.drop(Number.isFinite(g) && g > 0 ? g : PT.dropGap);
    }
    case 'eject':
    case 'fire':
      return s.eject();
    case 'size':
    case 'radius': {
      const v = Number(w[1]);
      return Number.isFinite(v) && v > 0 ? s.setSize(v) : `ring size ${Math.round(s.size)} m (${PT.minSize}–${PT.maxSize})`;
    }
    case 'shut':
    case 'close':
    case 'cut':
    case 'open':
    case 'reopen': {
      const a = w[1] ?? 'nearest';
      const id: number | 'nearest' | Which = a === 'a' || a === 'b' ? a : a === 'nearest' || a === 'near' ? 'nearest' : Number(a.replace('#', ''));
      if (typeof id === 'number' && !Number.isFinite(id)) return `error: portal ${verb} [a|b|nearest|<id>]`;
      return verb === 'open' || verb === 'reopen' ? s.open(id) : s.shut(id);
    }
    case 'pair': {
      const rest = w.slice(1);
      const m = mods(rest);
      let pa: string[], pb: string[];
      const cut = m.words.findIndex((x) => x === 'to' || x === 'and' || x === ',');
      if (cut > 0) {
        pa = m.words.slice(0, cut);
        pb = m.words.slice(cut + 1);
      } else {
        pa = m.words.slice(0, 1);
        pb = m.words.slice(1);
      }
      if (!pa.length || !pb.length) return 'error: portal pair <place> <place>';
      const ta = ctx.commands.findTarget(pa);
      const tb = ctx.commands.findTarget(pb);
      if (!ta) return `error: no place "${pa.join(' ')}"`;
      if (!tb) return `error: no place "${pb.join(' ')}"`;
      s.newPair();
      const opts: PlaceOpts = { r: Number.isFinite(m.r) ? m.r : undefined, style: m.style ?? 'upright' };
      const hb = headingFrom(ta.x, ta.z, tb.x, tb.z);
      const ra = placeAbs(ctx, 'a', ta.x, ta.z, m.alt, { ...opts, heading: (hb + 180) % 360 });
      if (ra.startsWith('error')) return ra;
      const rb = placeAbs(ctx, 'b', tb.x, tb.z, m.alt, { ...opts, heading: hb });
      return `${ra} → ${rb}`;
    }
    case 'a':
    case 'b':
    case 'next':
      return placeCmd(verb as Which | 'next', mods(w.slice(1)), ctx, s);
    default:
      // `portal here` / `portal ahead 50` = the key rule
      return placeCmd('next', mods(w), ctx, s);
  }
}

function placeCmd(which: Which | 'next', m: Mods, ctx: GameContext, s: Portals): string {
  const where = m.words[0] ?? 'aim';
  const r = Number.isFinite(m.r) ? THREE.MathUtils.clamp(m.r, PT.minSize, PT.maxSize) : s.size;
  const opts: PlaceOpts = { r, style: m.style ?? undefined };
  if (Number.isFinite(m.face)) opts.heading = m.face;
  const o = ctx.origin.offset;
  switch (where) {
    case 'aim':
    case 'crosshair':
    case 'there': {
      const q = new THREE.Quaternion();
      const p = new THREE.Vector3();
      s.aimPose(m.style === 'flat' || m.style === 'down', r, p, q);
      return s.place(which, p, { r, quat: Number.isFinite(m.face) ? undefined : q, style: m.style ?? 'upright', heading: opts.heading });
    }
    case 'here':
    case 'ahead':
    case 'front': {
      const n = Number(m.words[1]);
      const me = s.me(new THREE.Vector3());
      const f = forward(ctx, new THREE.Vector3());
      const style = m.style ?? 'upright';
      const k = Number.isFinite(n) && n >= 0 ? n : style === 'flat' ? r * 1.6 + 10 : r * 2.5 + 20;
      const ax = me.x + f.x * k + o.x, az = me.z + f.z * k + o.z;
      if (opts.heading === undefined && style === 'upright') {
        // facing you (its front toward where you come from)
        opts.heading = ((Math.atan2(-f.x, f.z) * 180) / Math.PI + 360) % 360;
      }
      let alt = m.alt;
      if (!Number.isFinite(alt) && style === 'upright') {
        // in the air when you are (a plane / a skydive): at your height
        const g = s.groundAt(ax - o.x, az - o.z);
        if (me.y - g > r * 1.5) alt = me.y - g;
      }
      return placeAbs(ctx, which, ax, az, alt, { ...opts, style });
    }
    case 'sky':
    case 'above':
    case 'up': {
      const me = s.me(new THREE.Vector3());
      const style = m.style ?? 'down';
      const g = s.groundAt(me.x, me.z);
      const alt = Number.isFinite(m.alt) ? m.alt : Math.max(PT.skyAlt, me.y - g + PT.skyAlt * 0.5);
      return placeAbs(ctx, which, me.x + o.x, me.z + o.z, alt, { ...opts, style });
    }
    case 'at': {
      const ax = Number(m.words[1]), az = Number(m.words[2]);
      if (!Number.isFinite(ax) || !Number.isFinite(az)) return 'error: portal a|b at <ax> <az> [alt A] [size S] [flat|down|face H]';
      return placeAbs(ctx, which, ax, az, m.alt, { ...opts, style: m.style ?? 'upright' });
    }
    case 'on': {
      const t = ctx.commands.findTarget(m.words.slice(1));
      if (!t) return `error: no place "${m.words.slice(1).join(' ')}"`;
      return placeAbs(ctx, which, t.x, t.z, m.alt, { ...opts, style: m.style ?? 'upright' });
    }
    default: {
      // a place phrase
      const t = ctx.commands.findTarget(m.words);
      if (!t) return `error: ${DOC}`;
      return placeAbs(ctx, which, t.x, t.z, m.alt, { ...opts, style: m.style ?? 'upright' });
    }
  }
}
