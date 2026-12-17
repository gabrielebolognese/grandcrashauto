/**
 * C06 · GIANT CREATURES (owner T8, feature 'creatures'). Striders (300 m four-legged walkers with a village on the
 * back) roam the land beyond 30 km, 30 m whale pods breach far offshore, 200 m sky whales glide over the floating isles.
 * All solid (kinematic capsules tagged building / rock), all crashable: stagger → flinch / stumble / topple (30 s fall,
 * dust wall, the village pours off), 3 hits in 20 s → a soft lantern beam at the attacker (H10 caster, struggle-able).
 * The `giant` verbs spawn / walk / topple / list / clear are routed here by a marked T8 hook in T3's giants feature
 * (`giant fell <giant id>` stays T3's W04 horizon giants); our own command is `creature`. See docs/part4/C06.md.
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerAimProvider, registerCodex, registerPlace, registerSpawnable, registerTargetProvider, type SpawnAt } from '../../game/registry';
import type { CreatureKind } from './Giant';
import { CreaturesSystem } from './system';
import './types';
import { len2 } from '../../core/math';

const NAME = 'creatures';
let sys: CreaturesSystem | null = null;
const _v = new THREE.Vector3();

registerFeature({
  name: NAME,
  ids: ['C06'],
  slot: 'postVehicle',
  create: (ctx: GameContext) => (sys = new CreaturesSystem(ctx)),
});

function spawnAt(kind: CreatureKind, at: SpawnAt, ctx: GameContext) {
  if (!sys) return null;
  const h = ctx.control.handoff();
  let x = at.position.x, z = at.position.z;
  // a 300 m walker needs room: never on top of you
  const minD = kind === 'strider' ? 900 : kind === 'skywhale' ? 600 : 0;
  const dx = x - h.position.x, dz = z - h.position.z;
  const d = len2(dx, dz);
  if (d < minD) {
    const fx = d > 1 ? dx / d : Math.sin(h.yaw), fz = d > 1 ? dz / d : Math.cos(h.yaw);
    x = h.position.x + fx * minD * 1.6;
    z = h.position.z + fz * minD * 1.6;
  }
  const info = sys.spawn(kind, x, z, Math.atan2(h.position.x - x, h.position.z - z) + Math.PI / 2);
  if (!info) {
    ctx.events.emit('toast', { text: kind === 'whale' ? '🐋 Whales need the open sea (none within 4 km)' : 'Could not spawn' });
    return null;
  }
  const s = sys;
  const id = info.id;
  return {
    get alive() {
      return !!s.byId(id);
    },
    get position() {
      return s.byId(id)?.center ?? null;
    },
    despawn: () => {
      const c = s.byId(id);
      if (c) {
        s.list_.splice(s.list_.indexOf(c), 1);
        c.dispose();
      }
    },
  };
}

registerSpawnable({ id: 'creatures.strider', name: 'Strider (300 m walker)', icon: '🦕', group: 'Giants', feature: NAME, footprint: 400, cost: { bodies: 13, draws: 1 }, spawn: (at, ctx) => spawnAt('strider', at, ctx) });
registerSpawnable({ id: 'creatures.whale', name: 'Whale pod', icon: '🐋', group: 'Giants', feature: NAME, footprint: 120, cost: { bodies: 5, draws: 1 }, spawn: (at, ctx) => spawnAt('whale', at, ctx) });
registerSpawnable({ id: 'creatures.skywhale', name: 'Sky whale (200 m)', icon: '🌌', group: 'Giants', feature: NAME, footprint: 300, cost: { bodies: 8, draws: 1 }, spawn: (at, ctx) => spawnAt('skywhale', at, ctx) });

registerPlace(() => sys?.places() ?? []);

registerCodex({
  id: 'C06',
  title: 'Giants',
  pitch: 'Mountain-sized gentle creatures walking the land, whales in the seas and the sky: crashable.',
  category: 'World',
  feature: NAME,
  controls: {
    pc: 'None: Teleport → Wonders (Strider path, Whale waters, Sky whale isles) or Spawn → Giants, then crash into them',
    pad: 'None: through the god menu (Teleport / Spawn → Giants)',
    phone: 'None: ☰ GOD → Teleport / Spawn → Giants',
  },
  tryIt: 'giant spawn walker ahead 3000; wait 1; fly jumbo target strider in 25',
});

const DOC =
  'creature (also: giant spawn|walk|topple|breach|beam|list|clear) · giant spawn walker|whale|skywhale [at <target> | at X Z | ahead N] · ' +
  'giant walk to <target> (the nearest Strider walks there at 6 m/s) · giant topple [walker|skywhale|c<id>] [n|e|s|w] (30 s fall, village pours off, dust wall; sky whale: glides down into sea / ground) · ' +
  'giant breach (the nearest whale pod) · giant beam (provoked lantern beam at you) · giant stagger N · giant list · giant clear [all] · targets: `target strider` / `fly jumbo target strider in 25` aim at a leg';
registerAgentCommand('creature', (args) => sys?.command(args) ?? 'error: creatures not ready', DOC, { feature: NAME, aliases: ['creatures'] });

registerAgentState(NAME, () => sys?.list() ?? []);

// `target strider` / `fly jumbo target skywhale`: the nearest live creature (a Strider's front leg)
registerTargetProvider((words, ctx) => {
  if (!sys || !words.length) return null;
  const w = words[0];
  const kind: CreatureKind | null = w === 'strider' || w === 'walker' || w === 'creature' ? 'strider' : w === 'skywhale' ? 'skywhale' : w === 'whale' || w === 'whales' ? 'whale' : null;
  if (!kind) return null;
  const c = sys.nearest(kind, ctx.engine.camera.position);
  if (!c) return null;
  sys.aimOf(c, _v);
  return { x: _v.x + ctx.origin.offset.x, z: _v.z + ctx.origin.offset.z, name: c.label };
}, NAME);

registerAimProvider((ax, az, ctx) => {
  if (!sys) return null;
  const lx = ax - ctx.origin.offset.x, lz = az - ctx.origin.offset.z;
  for (const c of sys.list_) {
    if (c.kind === 'whale') continue;
    sys.aimOf(c, _v);
    if (len2(_v.x - lx, _v.z - lz) < 80) return _v.y;
  }
  return null;
}, NAME);
