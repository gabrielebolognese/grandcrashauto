/**
 * T2 · U02 slice B · the map's built-in actions (registerMapAction, src/ui/map/actions.ts). They show as buttons on
 * the map cards and run with `map act <action> <target>`:
 *  - teleport · teleport.ground / .500 / .3k / .10k · directions: commands only (the card has its own Teleport +
 *    height chips and Directions buttons).
 *  - place / ground: 🛫 Take off here (airports, asked by T5: replaces the S02-b pill), ☄️ Meteor here, ☢️ Nuke here.
 *  - plane (sky traffic, migrated from the old sky card): 🎯 Shoot (pick a turret), ✈ Shoot down (T7 P02),
 *    💥 Ram it + 👁 Watch it (while flying), ☄️ Meteor it, ☢️ Nuke.
 *  - ship (SH01 markers): ☄️ Meteor it, ☢️ Nuke it (+ teleport commands).
 *  - line (right-drag / long-press + drag, `map line …`): ☄️ Meteor rain walks down it, ✈ Strafe run lines a jet up
 *    on it (P06 bomber run, X06 laser register theirs).
 *  - ground / place (U02-d): 🎭 Be <your last Become pick> here (G03 recents, else a jumbo; at the card's height),
 *    ↻ <your last spawn> here (G04; far spots: you warp there and it is waiting), 🔖 Bookmark (G14: a bookmark of
 *    the spot as what you are now).
 * Adapters over other lanes' public APIs (airports, missiles, meteors) live here until their owners register their
 * own: an owner registering the same id makes a duplicate (boot error), so move it, don't copy it.
 */
import * as THREE from 'three';
import type { GameContext, SkyPlaneInfo } from '../../game/contracts';
import type { Nav } from '../../nav/Nav';
import { registerMapAction, type MapTarget } from '../../ui/map/actions';
import { lineLength, pointAlong } from '../../ui/map/pick';
import { len2 } from '../../core/math';
import { registry } from '../../game/registry';

const FEATURE = 'map';
const nav = (ctx: GameContext) => ctx.nav as unknown as Nav;

/** The live sky plane behind a 'plane' target (null when it is gone / hit). */
function skyPlane(t: MapTarget, ctx: GameContext): SkyPlaneInfo | null {
  const id = Number(t.id);
  const sky = ctx.missiles?.sky;
  if (!sky || !Number.isFinite(id)) return null;
  for (const p of sky) if (p.id === id && !p.hit) return p;
  return null;
}

/** You are flying a plane that can still ram / keep station. */
const flying = (ctx: GameContext) => ctx.game.mode === 'plane' && !!ctx.planes.active && !ctx.planes.crashed;

/** LOCAL point of an ABSOLUTE target (ground height left to the caller). */
const local = (t: MapTarget, ctx: GameContext, y = 0) => new THREE.Vector3(t.ax - ctx.origin.offset.x, y, t.az - ctx.origin.offset.z);

// ─────────────────────────────── teleport + directions (commands; the card has its own buttons) ───────────────────────────────

const TELEPORTS: [string, number | undefined, string, string[]][] = [
  ['teleport', undefined, 'Teleport', ['tp', 'go']],
  ['teleport.ground', 0, 'Teleport · ground', ['teleportground', 'ground']],
  ['teleport.500', 500, 'Teleport · 500 m', ['teleport500']],
  ['teleport.3k', 3000, 'Teleport · 3 km', ['teleport3k', 'teleport3000']],
  ['teleport.10k', 10000, 'Teleport · 10 km', ['teleport10k', 'teleport10000']],
];
for (const [id, agl, label, aliases] of TELEPORTS) {
  registerMapAction({
    id,
    label,
    icon: '🌀',
    targets: ['place', 'ground', 'ship'],
    feature: FEATURE,
    order: 1,
    inCard: false,
    aliases,
    doc: agl === undefined ? 'teleport there at the height picked on the card (else the place’s own)' : `teleport there, ${agl ? `${agl} m up (planes level at cruise, a car falls)` : 'on the ground (a car rolls in on the road)'}`,
    run: (t, ctx) => {
      const a = agl ?? t.agl;
      const n = nav(ctx);
      if (t.id && n.entry(t.id)) return n.teleport(t.id, a);
      return n.teleportAbs({ ax: t.ax, az: t.az, agl: a ?? 0, name: t.name });
    },
  });
}

registerMapAction({
  id: 'directions',
  label: 'Directions',
  icon: '🧭',
  targets: ['place', 'ground'],
  feature: FEATURE,
  order: 2,
  inCard: false,
  aliases: ['route'],
  doc: 'a route there (glowing chevrons on the road)',
  run: (t, ctx) => {
    const n = nav(ctx);
    let id = t.id && n.entry(t.id) ? t.id : '';
    if (!id) id = n.setPin(t.ax, t.az).id;
    n.directionsFromMap(id);
    return n.destination ? `🧭 route to ${t.name}` : `error: no road route to ${t.name}`;
  },
});

// ─────────────────────────────── place / ground ───────────────────────────────

// T5 asked (S02-b): airports get "🛫 Take off here · <plane>": fade, lined up on that airport's runway into the wind
registerMapAction({
  id: 'airport.takeoff',
  label: (t, ctx) => ctx.airports?.takeOffLabel(t.id ?? '') ?? null,
  icon: '🛫',
  targets: ['place'],
  feature: FEATURE,
  order: 5,
  primary: true,
  tone: 'primary',
  toast: 'none', // takeOff() toasts its own report
  aliases: ['takeoff'],
  doc: 'fade, then lined up on this airport’s active runway (into the wind) in the take-off plane (god menu World → Airports)',
  run: (t, ctx) => ctx.airports?.takeOff(t.id ?? '') ?? 'error: airports are off',
});

registerMapAction({
  id: 'meteor.here',
  label: (t) => (t.kind === 'ship' ? 'Meteor it' : 'Meteor here'),
  icon: '☄️',
  targets: ['ground', 'place', 'ship'],
  feature: FEATURE,
  order: 20,
  tone: 'danger',
  toast: 'all',
  aliases: ['meteor'],
  doc: 'a big meteor falls on that spot (watch it from the map spot: teleport there first)',
  when: (_t, ctx) => !!ctx.features.meteors,
  run: (t, ctx) => {
    const M = ctx.features.meteors;
    if (!M) return 'error: meteors are off';
    const id = M.drop({ target: local(t, ctx), size: 'big', source: 'map' });
    if (!id) return 'error: no meteor slot free';
    let eta = 0;
    for (const f of M.status().flying) if (f.id === id) eta = f.eta;
    return `☄️ Meteor incoming on ${t.name}${eta ? ` · impact in ${eta.toFixed(0)} s` : ''}`;
  },
});

registerMapAction({
  id: 'nuke.here',
  label: (t) => (t.kind === 'ship' ? 'Nuke it' : 'Nuke here'),
  icon: '☢️',
  targets: ['ground', 'place', 'ship'],
  feature: FEATURE,
  order: 30,
  tone: 'ghost',
  toast: 'all',
  aliases: ['nukehere'],
  doc: 'the nuke turret fires at that spot (an airburst 30 m up; C / NUKE CAM rides it)',
  when: (_t, ctx) => !!ctx.missiles,
  run: (t, ctx) => {
    const M = ctx.missiles;
    if (!M) return 'error: no missiles';
    const r = M.nuke(null, { x: t.ax, z: t.az });
    return r.startsWith('nuke launched') ? `☢️ ${r}` : `error: ${r}`;
  },
});

// ─────────────────────────────── sky planes (the old sky card, now registered) ───────────────────────────────

registerMapAction({
  id: 'sky.shoot',
  label: 'Shoot',
  icon: '🎯',
  targets: ['plane'],
  feature: FEATURE,
  order: 10,
  tone: 'primary',
  keepOpen: true,
  aliases: ['shoot', 'turret'],
  doc: 'pick an air-defence turret on the map: you are in its control room, aiming at that plane',
  when: (t, ctx) => !!skyPlane(t, ctx) && !!ctx.missiles?.sites.length,
  run: (t, ctx) => {
    const p = skyPlane(t, ctx);
    const M = ctx.missiles;
    if (!p || !M) return 'error: that plane is gone';
    const map = nav(ctx).mapScreen;
    if (map?.isOpen) return map.startShootPick(p.id);
    // from a command with the map closed: the nearest turret that has a missile ready
    let best: string | null = null;
    let bd = Infinity;
    for (const s of M.sites) {
      const d = len2(s.ax - p.ax, s.az - p.az) * (s.ready > 0 ? 1 : 10);
      if (d < bd) {
        bd = d;
        best = s.id;
      }
    }
    if (!best) return 'error: no air-defence turret';
    const err = M.enterControl(best, p.id);
    return err ? `error: ${err}` : `🎯 in the control room of ${best}, aiming at the ${p.name} (Space fires)`;
  },
});

// T7 (P02) SHOOT DOWN, moved here from MapScreen.fillSky: a jet flies you onto its tail (car / on foot: a Viper behind it)
registerMapAction({
  id: 'sky.shootdown',
  label: 'Shoot down',
  icon: '✈',
  targets: ['plane'],
  feature: FEATURE,
  order: 12,
  primary: true,
  tone: 'primary',
  aliases: ['shootdown'],
  doc: 'a jet flies you onto its tail (from the car / on foot you arrive in a Viper behind it), guns and missiles ready',
  when: (t, ctx) => !!ctx.missiles?.shootDown && !!skyPlane(t, ctx),
  run: (t, ctx) => ctx.missiles?.shootDown?.(Number(t.id)) ?? 'error: SHOOT DOWN is not available',
});

registerMapAction({
  id: 'sky.ram',
  label: 'Ram it',
  icon: '💥',
  targets: ['plane'],
  feature: FEATURE,
  order: 20,
  tone: 'mint',
  toast: 'all',
  aliases: ['ram'],
  doc: 'while flying: the autopilot rams your plane into it',
  when: (t, ctx) => flying(ctx) && !!skyPlane(t, ctx),
  run: (t, ctx) => ctx.missiles?.ram(Number(t.id)) ?? 'error: no missiles',
});

// WATCH IT (user request): your plane keeps a good distance (far enough for a nuke), your camera on it
registerMapAction({
  id: 'sky.watch',
  label: 'Watch it',
  icon: '👁',
  targets: ['plane'],
  feature: FEATURE,
  order: 30,
  toast: 'all',
  aliases: ['watch'],
  doc: 'while flying: your plane keeps station far enough for a nuke, your camera on it',
  when: (t, ctx) => flying(ctx) && !!ctx.missiles?.watchPlane && !!skyPlane(t, ctx),
  run: (t, ctx) => ctx.missiles?.watchPlane?.(Number(t.id)) ?? 'error: not available',
});

registerMapAction({
  id: 'sky.meteor',
  label: 'Meteor it',
  icon: '☄️',
  targets: ['plane'],
  feature: FEATURE,
  order: 35,
  tone: 'danger',
  toast: 'all',
  aliases: ['meteorit'],
  doc: 'a meteor hunts that plane (aimed where it will be, corrected on the way)',
  when: (t, ctx) => !!ctx.features.meteors && !!skyPlane(t, ctx),
  run: (t, ctx) => {
    const M = ctx.features.meteors;
    const p = skyPlane(t, ctx);
    if (!M || !p) return 'error: that plane is gone';
    const id = M.drop({ target: local(t, ctx, p.alt), air: true, skyPlaneId: p.id, size: 'big', source: 'map' });
    return id ? `☄️ A meteor is hunting the ${p.name}` : 'error: no meteor slot free';
  },
});

registerMapAction({
  id: 'sky.nuke',
  label: 'Nuke',
  icon: '☢️',
  targets: ['plane'],
  feature: FEATURE,
  order: 40,
  toast: 'all',
  aliases: ['nukeplane'],
  doc: 'the nuke turret fires at that plane (C / NUKE CAM rides it)',
  when: (t, ctx) => !!ctx.missiles && !!skyPlane(t, ctx),
  run: (t, ctx) => ctx.missiles?.nuke(Number(t.id)) ?? 'error: no missiles',
});

// ─────────────────────────────── lines (U02 slice C) ───────────────────────────────

/** Meteors per line: one every ~110 m, 3–8 (the meteor pool caps the rest). */
const rainCount = (len: number) => Math.max(3, Math.min(8, Math.round(len / 110)));

// METEOR RAIN: big rocks land one after another down the line (0.55 s apart), all coming from behind its start
registerMapAction({
  id: 'line.meteors',
  label: (t) => (t.points && t.points.length >= 2 ? `Meteor rain · ${rainCount(lineLength(t.points))}` : null),
  icon: '☄️',
  targets: ['line'],
  feature: FEATURE,
  order: 10,
  primary: true,
  tone: 'danger',
  toast: 'all',
  aliases: ['meteorrain', 'rain'],
  doc: 'big meteors land one after another down the line (0.55 s apart, from behind its start): a carpet of craters',
  when: (_t, ctx) => !!ctx.features.meteors,
  run: (t, ctx) => {
    const M = ctx.features.meteors;
    const pts = t.points ?? [];
    if (!M) return 'error: meteors are off';
    if (pts.length < 2) return 'error: draw a line first';
    const len = lineLength(pts);
    const n = rainCount(len);
    const from = (pointAlong(pts, 0).heading + 180) % 360;
    let ok = 0;
    for (let i = 0; i < n; i++) {
      const p = pointAlong(pts, (len * (i + 0.5)) / n);
      const id = M.drop({ target: local({ kind: 'ground', ax: p.ax, az: p.az, name: '' }, ctx), size: 'big', from, angle: 38, eta: 7 + i * 0.55, source: 'map' });
      if (id) ok++;
    }
    if (!ok) return 'error: no meteor slot free (wait for the last ones to land)';
    return `☄️ Meteor rain: ${ok} rocks walking ${Math.round(len)} m down the line · first impact in 7 s`;
  },
});

// STRAFE RUN: a jet lined up on the line, 1.2 km short of its start, 260 m up, at cruise: dive in and follow it
registerMapAction({
  id: 'line.strafe',
  label: 'Strafe run',
  icon: '✈',
  targets: ['line'],
  feature: FEATURE,
  order: 20,
  tone: 'primary',
  toast: 'all',
  aliases: ['strafe', 'run'],
  doc: 'you arrive in a jet lined up on the line (1.2 km short of its start, 260 m up, at cruise): follow it in with guns and missiles',
  run: (t, ctx) => {
    const pts = t.points ?? [];
    if (pts.length < 2) return 'error: draw a line first';
    const h = pointAlong(pts, 0).heading;
    const rad = (h * Math.PI) / 180;
    const back = 1200;
    const n = nav(ctx);
    const r = n.teleportAbs({ ax: pts[0].ax - Math.sin(rad) * back, az: pts[0].az + Math.cos(rad) * back, agl: 260, heading: h, jet: true, name: 'the strafe run' });
    if (r.startsWith('error')) return r;
    // the route ribbon / map show where the line ends
    try {
      const end = pts[pts.length - 1];
      n.setPin(end.ax, end.az);
    } catch {
      /* no pin */
    }
    return `✈ Strafe run: lined up on the line, ${Math.round(lineLength(pts))} m long, heading ${Math.round(h)}°`;
  },
});

// ─────────────────────────────── Become · Spawn · Bookmark here (U02-d: G03 / G04 / G14 built-ins) ───────────────────────────────

/** "Jumbo Jet (Boeing 747)" → "Jumbo Jet": short card labels. */
const short = (name: string) => name.split(/ \(| · /)[0].slice(0, 22);

/** What "Be … here" offers: your newest Become pick that is not what you are now, else the jumbo / the Viper. */
function becomePick(ctx: GameContext): { id: string; name: string } | null {
  const B = ctx.features.become;
  if (!B) return null;
  const cur = B.current;
  for (const p of B.recent ?? []) {
    if (p.id === cur) continue;
    const d = registry.playable(p.id);
    if (d) return { id: d.id, name: d.name };
  }
  for (const id of ['plane.jumbo', 'plane.viper']) {
    const d = id !== cur ? registry.playable(id) : undefined;
    if (d) return { id: d.id, name: d.name };
  }
  return null;
}

// BE IT HERE: warp there as your last Become pick (the card's height chip: a jumbo at 3 km, a tank on the ground…)
registerMapAction({
  id: 'become.here',
  label: (_t, ctx) => {
    const p = becomePick(ctx);
    return p ? `Be ${short(p.name)} here` : null;
  },
  icon: '🎭',
  targets: ['ground', 'place'],
  feature: FEATURE,
  order: 8,
  tone: 'mint',
  aliases: ['becomehere', 'be'],
  doc: 'warp there as your last Become pick (G03 recents; else a jumbo) at the height picked on the card (planes come in level at cruise, a car from 3 km falls)',
  when: (_t, ctx) => !!ctx.features.become && !!ctx.features.teleport,
  run: (t, ctx) => {
    const p = becomePick(ctx);
    if (!p) return 'error: nothing to become (Tab → Become)';
    return nav(ctx).teleportAbs({ ax: t.ax, az: t.az, agl: t.agl ?? 0, name: t.name, as: p.id });
  },
});

/** The last spawn request (G04, U repeats it) and its spawnable. */
function lastSpawn(ctx: GameContext) {
  const a = ctx.features.spawn?.last;
  const d = a ? registry.spawnable(a.query) : undefined;
  return a && d ? { a, d } : null;
}

// SPAWN LAST HERE: your last spawn (count, formation, sky drop…) on that spot; far away you warp there and it waits for you
registerMapAction({
  id: 'spawn.here',
  label: (_t, ctx) => {
    const l = lastSpawn(ctx);
    if (!l) return null;
    const n = l.a.count ?? 1;
    return `${short(l.d.name)}${n > 1 ? ` ×${n}` : ''} here`;
  },
  icon: '↻',
  targets: ['ground', 'place', 'ship'],
  feature: FEATURE,
  order: 25,
  tone: 'danger',
  toast: 'all',
  aliases: ['spawnhere', 'spawn', 'again'],
  doc: 'your last spawn again on that spot (count, formation, sky drop kept); farther than 1.5 km you warp there (card height) and it is waiting for you',
  when: (_t, ctx) => !!lastSpawn(ctx),
  run: (t, ctx) => {
    const S = ctx.features.spawn;
    const l = lastSpawn(ctx);
    if (!S || !l) return 'error: spawn something first (Tab → Spawn)';
    const { query, ...rest } = l.a;
    void query;
    const make = () => S.spawnItem(l.d.id, { ...rest, how: 'at', at: { ax: t.ax, az: t.az } });
    const tp = ctx.features.teleport;
    const f = nav(ctx).focusAbs();
    if (!tp?.arm || !tp.disarm || len2(t.ax - f.x, t.az - f.z) < 1500) return make();
    // far: out of sight behind the warp cover, right before the reveal
    tp.arm({
      beforeReveal: () => {
        const r = make();
        const first = r.split('\n')[0];
        ctx.events.emit('toast', { text: first.startsWith('error') ? `⚠ ${first.replace(/^error:?\s*/, '')}` : `${l.d.icon} ${first}`, ms: 2200 });
      },
    });
    const r = nav(ctx).teleportAbs({ ax: t.ax, az: t.az, agl: t.agl ?? 0, name: t.name });
    tp.disarm();
    return r.startsWith('error') ? r : `${l.d.icon} ${short(l.d.name)} waits for you at ${t.name}`;
  },
});

// BOOKMARK: the spot as a G14 bookmark (god menu → Bookmarks, `bookmark load …`, share link), as what you are now
registerMapAction({
  id: 'bookmark.here',
  label: 'Bookmark',
  icon: '🔖',
  targets: ['ground', 'place'],
  feature: FEATURE,
  order: 60,
  toast: 'all',
  aliases: ['bookmark', 'save'],
  doc: 'save the spot as a bookmark (G14: god menu → Bookmarks, a share link) that warps you there at the card’s height as what you are now',
  when: (t, ctx) => !!ctx.features.bookmarks?.savePlace && !t.id?.startsWith('bm.'), // a 🔖 pin already is one (Open moment)
  run: (t, ctx) => {
    const B = ctx.features.bookmarks;
    const r = B?.savePlace?.({ name: t.name, ax: t.ax, az: t.az, agl: t.agl ?? 0 });
    if (!r) return 'error: bookmarks are off';
    return typeof r === 'string' ? r : `🔖 Bookmarked "${r.name}" (god menu → Bookmarks)`;
  },
});
