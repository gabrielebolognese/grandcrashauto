/**
 * T2 · U02 slice B · the map's built-in actions (registerMapAction, src/ui/map/actions.ts). They show as buttons on
 * the map cards and run with `map act <action> <target>`:
 *  - teleport · teleport.ground / .500 / .3k / .10k · directions: commands only (the card has its own Teleport +
 *    height chips and Directions buttons).
 *  - place / ground: 🛫 Take off here (airports, asked by T5: replaces the S02-b pill), ☄️ Meteor here, ☢️ Nuke here.
 *  - plane (sky traffic, migrated from the old sky card): 🎯 Shoot (pick a turret), ✈ Shoot down (T7 P02),
 *    💥 Ram it + 👁 Watch it (while flying), ☄️ Meteor it, ☢️ Nuke.
 * Adapters over other lanes' public APIs (airports, missiles, meteors) live here until their owners register their
 * own: an owner registering the same id makes a duplicate (boot error), so move it, don't copy it.
 */
import * as THREE from 'three';
import type { GameContext, SkyPlaneInfo } from '../../game/contracts';
import type { Nav } from '../../nav/Nav';
import { registerMapAction, type MapTarget } from '../../ui/map/actions';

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
    targets: ['place', 'ground'],
    feature: FEATURE,
    order: 1,
    inCard: false,
    aliases,
    doc: agl === undefined ? 'teleport there at the height picked on the card (else the place’s own)' : `teleport there, ${agl ? `${agl} m up (a car flies in by jet)` : 'on the ground'}`,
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
  label: 'Meteor here',
  icon: '☄️',
  targets: ['ground', 'place'],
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
  label: 'Nuke here',
  icon: '☢️',
  targets: ['ground', 'place'],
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
      const d = Math.hypot(s.ax - p.ax, s.az - p.az) * (s.ready > 0 ? 1 : 10);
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
