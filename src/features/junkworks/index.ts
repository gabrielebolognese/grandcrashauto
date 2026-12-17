/**
 * T6-N15 · Junkworks: bolt anything to anything, drive it, watch it shed its parts. Garage ▸ Junkworks builds a
 * machine out of ~40 parts on a 0.5 m grid; DRIVE turns it into the player vehicle (PlayerVehicle via JUNK_HOOK);
 * parts tear off at their bolts; X = the exploded view. Feature 'junkworks', `ctx.features.junkworks` (IJunkworks).
 */
import type { GameContext } from '../../game/contracts';
import type { Playable } from '../../game/registry';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlayable, registerSpawnable } from '../../game/registry';
import { BLUEPRINTS } from './blueprints';
import { JunkSystem } from './System';
import { JUNK_DOC, junkCommand } from './agent';

let sys: JunkSystem | null = null;
let live: GameContext | null = null;

registerFeature({
  name: 'junkworks',
  ids: ['T6-N15'],
  slot: 'preVehicle',
  order: 6,
  create: (ctx) => {
    live = ctx;
    sys = new JunkSystem(ctx);
    return sys;
  },
});

// Become ▸ Machines ▸ Junkworks: the current studio build + every blueprint
registerPlayable({
  id: 'junkworks.drive', name: 'Junkworks: my build', icon: '🔩', group: 'Machines', mode: 'car', feature: 'junkworks',
  get: () => {
    if (!sys) throw new Error('junkworks not created');
    return sys.playable;
  },
});
const bpPlay = new Map<string, Playable>();
for (const bp of BLUEPRINTS) {
  registerPlayable({
    id: `junkworks.${bp.id}`, name: `Junkworks: ${bp.name}`, icon: bp.icon, group: 'Machines', mode: 'car', feature: 'junkworks',
    get: () => {
      if (!sys) throw new Error('junkworks not created');
      let p = bpPlay.get(bp.id);
      if (!p) bpPlay.set(bp.id, (p = sys.blueprintPlayable(bp)));
      return p;
    },
  });
}

// Spawn ▸ Junkworks: parked machines (no driver)
for (const bp of BLUEPRINTS) {
  registerSpawnable({
    id: `junkworks.${bp.id}`, name: bp.name, icon: bp.icon, group: 'Junkworks', feature: 'junkworks', cost: { bodies: 1, draws: 4 }, footprint: 8,
    spawn: (at) => sys?.spawnParked(bp.build, at.position, at.yaw) ?? null,
  });
}

registerAgentCommand('junk', (args, raw) => (sys ? junkCommand(sys, args, raw) : 'error: junkworks not created'), JUNK_DOC, { feature: 'junkworks', aliases: ['junkworks'] });
registerAgentState('junkworks', () => (sys ? sys.state() : null));

registerCodex({
  id: 'T6-N15', title: 'Junkworks', category: 'Vehicles', feature: 'junkworks',
  pitch:
    'Bolt anything to anything. Drive it. Watch it shed its parts. Garage ▸ Junkworks is a workshop: girders, decks, wheels from go-kart to 3 m mining tyres, crawler tracks, jet engines, rocket boosters, propellers, wings, spoilers, saw blades, a spiked ram, a wrecking ball on a real chain, a whole bus body, shipping containers, armour, fuel tanks that explode, a sofa, a bathtub, balloons, a magnet, a drag chute. Snap them to a 0.5 m grid, mirror them, press DRIVE. Every part is its own collider with its own bolts: crash and the machine comes apart the way you built it: a wing snaps, a wheel rolls away down the hill, a rocket tears off its mount and flies on by itself. Press X and instead of one blast every bolt lets go at once in slow motion: the EXPLODED VIEW, your build drawn in the air like a technical drawing with leader lines and part labels, then it all crashes down. 12 ready-made machines: rocket truck, battering-ram bus, twin-jet bathtub, saw-blade harvester, monowheel, wingcar, 30-wheel centipede, tank-tread sofa, pendulum demolisher, container tower, rocket bobsled and Everything.',
  controls: {
    pc: 'Garage ▸ Junkworks: click a part, click the build to bolt it (R rotate, Shift+R tip over, M mirror, right click remove, Ctrl+Z undo, wheel zoom, drag orbit), DRIVE · driving: normal car keys, Shift = all jets / rockets, ALT (right mouse / I) = swing the ball · open the chute · magnet, X = exploded view',
    pad: 'studio: left stick moves the ghost, A bolt, B remove, X rotate, Y mirror, LB / RB part category · driving: BOOST = boosters, ALT = ball / chute / magnet, EXPLODE = exploded view',
    phone: 'studio: tap a part on the shelf, tap the build (ghost first, tap again to bolt), long-press = remove, ROTATE / MIRROR, DRIVE · driving: TURBO = boosters, ALT button, the explode button',
  },
  actions: ['weapon.alt'],
  tryIt: 'junk drive rocket-truck; teleport highway; junk boost 8; wait 6; junk explode',
});

const god = (cmd: string) => () => {
  if (!live) return;
  live.events.emit('toast', { text: live.commands.run(cmd).replace(/^error: /, '⚠️ ').split('\n')[0].slice(0, 160), ms: 2600 });
};
registerGodItem({ id: 'junkworks.explode', tab: 'world', section: 'Junkworks', label: 'Exploded view (every Junkworks machine)', icon: '💥', feature: 'junkworks', kind: 'button', onPress: god('junk explode'), command: 'junk explode' });
registerGodItem({ id: 'junkworks.mine', tab: 'world', section: 'Junkworks', label: 'Drive my Junkworks build', icon: '🔩', feature: 'junkworks', kind: 'button', onPress: god('junk drive'), command: 'junk drive' });
registerGodItem({ id: 'junkworks.boost', tab: 'world', section: 'Junkworks', label: 'All boosters for 6 s', icon: '🚀', feature: 'junkworks', kind: 'button', onPress: god('junk boost 6'), command: 'junk boost 6' });
registerGodItem({
  id: 'junkworks.blueprint', tab: 'world', section: 'Junkworks', label: 'Drive a blueprint', icon: '📐', feature: 'junkworks', kind: 'choice',
  options: BLUEPRINTS.map((b) => ({ value: b.id, label: b.name })),
  get: () => '',
  set: (v) => god(`junk drive ${String(v)}`)(),
});
