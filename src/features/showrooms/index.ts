/**
 * S04 · Car garages & showrooms: glass dealerships (start city + S05 towns via `ctx.showrooms.addSite`) with turning
 * display platforms, a neon sign, a paint booth and a service door that opens the garage on its Showroom tab
 * (every V02 def + the hero cars; drive out of the door in it). Slot postVehicle (after the fleet / damage cores).
 */
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlace } from '../../game/registry';
import { SHOWROOM_DOC } from './agent';
import { ShowroomSystem } from './Sites';
import './types';

let sys: ShowroomSystem | null = null;

registerFeature({
  name: 'showrooms',
  ids: ['S04'],
  slot: 'postVehicle',
  order: 6,
  create(ctx) {
    sys = new ShowroomSystem(ctx);
    return sys;
  },
});

registerAgentCommand('showroom', (_a, raw) => (sys ? sys.command(raw.replace(/^\s*\S+/, '')) : 'error: showrooms not ready'), SHOWROOM_DOC, {
  feature: 'showrooms',
  aliases: ['showrooms'],
});

registerAgentState('showrooms', () => sys?.stateJson() ?? null);

registerPlace((ctx) => {
  if (!sys) return [];
  const o = ctx.origin.offset;
  return sys.sites.map((s) => {
    const site = sys!.byName(String(s.id))!;
    const f = site.forecourt(40);
    return {
      id: `showrooms.${s.id}`, name: s.name, icon: '🚘', category: 'site' as const, feature: 'showrooms',
      ax: f.position.x + o.x, az: f.position.z + o.z, yaw: f.yaw, arrive: { speed: 0 },
      blurb: 'Glass car showroom: drive in at the side door (F), or through the glass',
    };
  });
});

registerGodItem({
  id: 'showrooms.smash', tab: 'chaos', section: 'Vehicles', label: 'Smash through a showroom', icon: '🚘', feature: 'showrooms',
  kind: 'button', onPress: () => sys?.command('smash'), command: 'showroom smash',
});
registerGodItem({
  id: 'showrooms.collapse', tab: 'world', section: 'Destruction', label: 'Collapse the showroom roof', icon: '🏚️', feature: 'showrooms',
  kind: 'button', onPress: () => sys?.command('collapse'), command: 'showroom collapse',
});
registerGodItem({
  id: 'showrooms.paint', tab: 'chaos', section: 'Vehicles', label: 'Paint booth: random paint job', icon: '🎨', feature: 'showrooms',
  kind: 'button', onPress: () => sys?.command('paint'), command: 'showroom paint',
});

registerCodex({
  id: 'S04',
  title: 'Showrooms',
  pitch: 'Drive in to pick any car and paint it — or drive in through the glass.',
  category: 'Places',
  feature: 'showrooms',
  controls: {
    pc: 'Roll up to the side service door (or stop inside the hall) under 25 km/h: F opens the Showroom. Drive through the paint booth at the back for a random two-tone job. Tab ▸ Teleport ▸ Sites lists them.',
    pad: 'INTERACT at the door; the garage is pad-navigable. GOD ▸ Teleport ▸ Sites.',
    phone: 'SHOWROOM button at the door. ☰ GOD ▸ Teleport ▸ Sites.',
  },
  actions: ['interact'],
  tryIt: 'showroom go nearest; wait 1; showroom smash',
});
