/**
 * G08 · Contraption kit (T2): domino walls, skyscraper rows that fall like dominoes, ramps, loops, half-pipes, walls
 * of parked cars, barrel pyramids, 10 m bowling pins, a car cannon, boost pads, trampolines and explosive crates.
 * Each is ONE spawnable (`kit.<type>`, group 'Contraptions', with params for the G06 inspector) that turns into many
 * physics pieces when it goes live. Kit.ts (prefabs, placement, caps, the `kit` command), Pieces.ts (instanced
 * pieces + bodies), Statics.ts (ramps, loops, half-pipes), parts/* (towers, car walls, cannon, pads, trampolines, loop
 * assist), build.ts (pure layouts), shapes.ts (looks), sound.ts.
 */
import type * as THREE from 'three';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerBookmarkPart, registerCodex, registerSpawnable } from '../../game/registry';
import './config';
import { KIT_DEFS } from './defs';
import { Kit, type KitApi } from './Kit';
import { installParts, NEEDS_PART, PART_TYPES } from './parts';

const NAME = 'contraptions';

declare module '../../game/features' {
  interface FeatureMap {
    contraptions: KitApi;
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** A contraption was built (position LOCAL = its placement point). */
    'contraptions.spawned': { type: string; position: THREE.Vector3; pieces: number; frozen: boolean };
    /** A trampoline threw something (LOCAL point, the new up speed m/s, plane = the player's / a sky plane's body). */
    'contraptions.bounce': { position: THREE.Vector3; speed: number; size: number; plane: boolean; body: number };
    /** A boost pad fired (LOCAL point, the speed it gave). */
    'contraptions.boost': { position: THREE.Vector3; speed: number };
    /** The cannon fired (LOCAL muzzle, ammo kind). */
    'contraptions.fired': { position: THREE.Vector3; ammo: string };
  }
}

let sys: Kit | null = null;

registerFeature({
  name: NAME,
  ids: ['G08'],
  slot: 'postVehicle',
  create: (ctx) => {
    sys = new Kit(ctx);
    installParts(sys);
    return sys;
  },
});

for (const d of KIT_DEFS) {
  if (NEEDS_PART.has(d.type) && !PART_TYPES.has(d.type)) continue; // not built yet
  registerSpawnable({
    id: `kit.${d.type}`,
    name: d.name,
    icon: d.icon,
    group: 'Contraptions',
    feature: NAME,
    cost: d.cost,
    footprint: d.footprint,
    params: d.params,
    spawn: (at) => sys?.spawnFor(d, at) ?? null,
  });
}

const KIT_DOC =
  'kit [list] | kit <type> [ahead D | at X Z | here | crosshair] [yaw D] [scale S] [key value | key=value …] [frozen] [quiet] | kit params <type> | kit reset | kit clear [all] · ' +
  'G08 contraption kit, spawned LIVE: dominowall (count 10–200, height 2–14, path straight|arc|spiral, color), towerrow (count 3–20, height 40–220), ramp (kind kicker|mega|curved, lip 10–35, height 1–20), ' +
  'loop (radius 8–30), halfpipe (length 20–120, height 4–12), carwall (rows 1–4, cols 5–40, mix), barrelpyramid (levels 3–10, explosive 0–100 %), pins (height 2–20), ' +
  'cannon (range 30–600, rate 1–60 /min, ammo car|barrel|cow|person), boostpad (strength 20–120 m/s), trampoline (size 6–60, bounce 0.6–1.6), crate (blast 5–60, fuse 0–5 s). ' +
  'kit list = live pieces and how many fell; kit reset stands everything back up; ids are case-insensitive (kit dominoWall = kit dominowall)';

registerAgentCommand('kit', (args) => (sys ? sys.command(args) : 'error: the contraption kit is off (?no=contraptions)'), KIT_DOC, { feature: NAME, aliases: ['contraption', 'contraptions'] });

registerCodex({
  id: 'G08',
  title: 'Contraption kit',
  pitch: 'Dominoes, tower rows, cannons, trampolines: Rube Goldberg for crashes.',
  category: 'God mode',
  feature: NAME,
  controls: {
    pc: 'Tab → Spawn → Contraptions (U repeats the last one at the crosshair) · in the world editor (`): palette → Contraptions, sliders in the inspector',
    pad: 'GOD → Spawn → Contraptions · editor: WHEEL hold for the palette, the inspector follows the selection',
    phone: '☰ GOD → Spawn → Contraptions · editor ➕ palette, parameter sliders in the bottom sheet',
  },
  tryIt: 'flat salt; wait 1; kit dominowall ahead 45 count 120 path spiral height 5; kit ramp ahead 22 lip 18 height 2; wait 1; gas 6',
  caption: { pc: 'Drive into the spiral (Shift = turbo)', pad: 'Drive into the spiral (A = turbo)', phone: 'Drive into the spiral (TURBO)' },
  icon: '🁢',
});

registerAgentState(NAME, () => sys?.json() ?? { off: true });
registerBookmarkPart('kit', () => sys?.bookmarkLines() ?? '');
