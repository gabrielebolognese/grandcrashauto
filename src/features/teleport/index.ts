/**
 * G02 · Teleport anywhere (T2): any city, airport, biome, wonder, island, tower, site, road or map point, in whatever
 * you are, on the ground or at 500 m / 3 km / 10 km, or ☄ as a meteor; you arrive already moving (cars rolling at
 * 60 km/h on a road, planes level at cruise) behind a one-second warp. Nothing is gated. Entry points: god menu
 * Teleport tab (src/features/god/tabs/teleport.ts), the map (Nav.teleport / teleportAbs delegate here), `teleport`.
 * Files: Teleporter.ts (the flow), MeteorRide.ts (the ☄ camera), WarpCover.ts + teleport.css, places.ts (registry
 * adapters + resolver), commands.ts. Docs: docs/part4/G02.md, endpoint fragment public/endpoint/features/G02.md.
 */
import type * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex } from '../../game/registry';
import { PLACES_DOC, placesCommand, TELEPORT_DOC, teleportCommand } from './commands';
import './config';
import './places';
import { Teleporter, type TeleportApi } from './Teleporter';

const NAME = 'teleport';

declare module '../../game/features' {
  interface FeatureMap {
    teleport: TeleportApi;
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /**
     * G02: you have control at the destination. position = LOCAL arrival point (Z09's arrival boom uses it), ax/az
     * ABSOLUTE, alt 'ground' | metres | 'meteor', kind plane | air | vehicle | char, ms = request → control.
     */
    'teleport.arrived': { position: THREE.Vector3; id: string; ax: number; az: number; alt: string; kind: string; ms: number };
  }
}

let sys: Teleporter | null = null;

registerFeature({
  name: NAME,
  ids: ['G02'],
  slot: 'postCamera',
  order: 50, // after the camera drivers, before the director (order 100) composes the rig override
  create(ctx: GameContext) {
    sys = new Teleporter(ctx);
    // registered here (after core's commands): override replaces core's minimal teleport / places
    registerAgentCommand('teleport', (args, _raw, c) => (sys ? teleportCommand(sys, args, c) : 'error: teleport is off (?no=teleport)'), TELEPORT_DOC, {
      feature: NAME,
      aliases: ['goto', 'tp'],
      override: true,
    });
    registerAgentCommand('places', (args, _raw, c) => placesCommand(args, c), PLACES_DOC, { feature: NAME, override: true });
    return sys;
  },
});

registerCodex({
  id: 'G02',
  title: 'Teleport anywhere',
  pitch: 'Any place in an endless world, on the ground or at 10 km, in 2 seconds.',
  category: 'God mode',
  feature: NAME,
  controls: {
    pc: 'Tab → Teleport · pick the arrival chip (Ground · 500 m · 3 km · 10 km · ☄ Meteor) and As (you / on foot) · click a place or Enter · type "12000 -40000" for a point · Pick on map',
    pad: 'View → Teleport (LB/RB) · LT/RT change the arrival · A go',
    phone: '☰ → Teleport · tap an arrival chip · tap a place (it goes) · Pick on map → tap the map',
  },
  actions: ['god.menu'],
  tryIt: 'teleport city.downtown alt meteor',
  caption: { pc: 'Tab → Teleport: pick any place', pad: 'View → Teleport: pick any place', phone: '☰ → Teleport: tap any place' },
  icon: '🌍',
});

registerAgentState(NAME, () => sys?.json() ?? { busy: false });
