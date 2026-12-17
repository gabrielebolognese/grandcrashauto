/**
 * T6-N11 · Clingtread: tyres that stick to anything. Up the tower, across the ceiling, around the titan tree, then let
 * go and fall. Hold the horn on a wall and the traffic follows you up (Follow me). Feature 'clingtread',
 * `ctx.features.clingtread` (IClingtread).
 */
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlace, type PlaceDef } from '../../game/registry';
import { CLING } from './config';
import { CLING_DOC, ClingtreadSystem, type IClingtread } from './Clingtread';

declare module '../../game/features' {
  interface FeatureMap {
    clingtread: IClingtread;
  }
}

let sys: ClingtreadSystem | null = null;
let live: GameContext | null = null;

registerFeature({
  name: 'clingtread',
  ids: ['T6-N11'],
  slot: 'preVehicle',
  order: 5,
  create: (ctx) => {
    live = ctx;
    sys = new ClingtreadSystem(ctx);
    return sys;
  },
});

registerAgentCommand('cling', (args) => (sys ? sys.command(args) : 'error: clingtread not created'), CLING_DOC, { feature: 'clingtread', aliases: ['clingtread'] });
registerAgentState('clingtread', () => (sys ? sys.stats : null));

registerCodex({
  id: 'T6-N11', title: 'Clingtread', category: 'Vehicles', feature: 'clingtread',
  pitch: 'Tyres that stick to anything. Drive up the tower. Then let go. Switch Clingtread on and drive at a skyscraper: the nose rolls up onto the glass and you keep going, straight up, every window popping under your tyres, green-glowing prints running up the facade. Over the roof edge, across the roof, down the other side. Up a tunnel wall onto its ceiling, under a bridge deck upside down, around a titan tree, up a dam. Q / E on a wall hop you off it in a full roll and back on (wall flip). Whenever you want: let go. The tyres pop off with a wet THWACK, the world spins and you fall; the higher you were, the bigger the landing (shockwave, crater, your car in pieces). Hold the horn on a wall and up to 12 cars of the traffic switch on their own Clingtread and drive up after you along your tyre prints. Let go while honking (or switch Clingtread off) and the whole convoy rains off the facade.',
  controls: {
    pc: 'M = Clingtread on / off · drive at a wall faster than 20 km/h to climb it · hold Space 0.6 s on a wall = LET GO · hold H 1 s on a wall = Follow me · Q / E on a wall = wall flip · Garage ▸ Wheels ▸ Clingtread (on by default for that build)',
    pad: 'hold HORN 1 s on flat ground = on / off · hold BRAKE 0.6 s on a wall = let go · hold HORN 1 s on a wall = Follow me · bumpers on a wall = wall flip',
    phone: 'CLING chip in the top bar = on / off (green while gripping) · LET GO button on a wall (long-press = Follow me)',
  },
  actions: ['clingtread.toggle'],
  tryIt: 'teleport downtown; wait 2; cling climb nearest tower',
});

const god = (cmd: string) => () => {
  if (!live) return;
  live.events.emit('toast', { text: live.commands.run(cmd).replace(/^error: /, '⚠️ ').slice(0, 160), ms: 2600 });
};
registerGodItem({ id: 'clingtread.on', tab: 'chaos', section: 'Clingtread', label: 'Clingtread (tyres stick to walls)', icon: '🟢', feature: 'clingtread', kind: 'toggle', get: () => !!sys?.on, set: (v) => void sys?.set(!!v), command: 'cling on' });
registerGodItem({ id: 'clingtread.climb', tab: 'chaos', section: 'Clingtread', label: 'Tower climb (the tallest tower near you)', icon: '🏙️', feature: 'clingtread', kind: 'button', onPress: god('cling climb nearest tower'), command: 'cling climb nearest tower' });
registerGodItem({ id: 'clingtread.letgo', tab: 'chaos', section: 'Clingtread', label: 'Let go!', icon: '🫳', feature: 'clingtread', kind: 'button', onPress: god('cling letgo'), command: 'cling letgo' });
registerGodItem({
  id: 'clingtread.convoy', tab: 'chaos', section: 'Clingtread', label: 'Follow me: convoy size', icon: '🚗', feature: 'clingtread', kind: 'choice',
  options: [{ value: '0', label: '0' }, { value: '6', label: '6' }, { value: '12', label: '12' }],
  get: () => String(CLING.convoySize),
  set: (v) => {
    const n = Number(v) || 0;
    CLING.convoySize = n;
    CLING.convoySizePhone = Math.min(n, 6);
  },
  command: 'cling follow 12',
});
registerGodItem({ id: 'clingtread.follow', tab: 'chaos', section: 'Clingtread', label: 'Follow me now', icon: '📯', feature: 'clingtread', kind: 'button', onPress: god('cling follow'), command: 'cling follow 12' });
registerGodItem({ id: 'clingtread.grip', tab: 'chaos', section: 'Clingtread', label: 'Grip strength', icon: '🧲', feature: 'clingtread', kind: 'slider', min: 0.5, max: 3, step: 0.1, get: () => sys?.player.grip ?? 1, set: (v) => sys && (sys.player.grip = Number(v) || 1), command: 'cling grip 1.5' });
registerGodItem({ id: 'clingtread.camera', tab: 'chaos', section: 'Clingtread', label: 'Camera rolls with the wall', icon: '🎥', feature: 'clingtread', kind: 'toggle', get: () => !!CLING.cameraRoll, set: (v) => (CLING.cameraRoll = !!v) });

// Teleport ▸ "Tower climb": the foot of the tallest tower in the city, facing it (ABSOLUTE coordinates).
registerPlace((ctx): PlaceDef[] => {
  const lots = ctx.world.data?.buildings;
  if (!lots?.length) return [];
  let best = lots[0];
  for (const b of lots) if (b.h > best.h) best = b;
  const cy = Math.cos(best.yaw), sy = Math.sin(best.yaw);
  // south face (+Z side, toward the beach) when the lot is axis-aligned
  const nx = sy, nz = cy;
  const half = best.d / 2;
  const x = best.x + nx * (half + 70), z = best.z + nz * (half + 70);
  const heading = (Math.atan2(-nx, nz) * 180) / Math.PI; // facing −n, 0 = north (−Z)
  return [{
    id: 'clingtread.tower', name: 'Tower climb', icon: '🟢', category: 'tower', feature: 'clingtread',
    ax: x + ctx.origin.offset.x, az: z + ctx.origin.offset.z, yaw: Math.atan2(-nx, -nz),
    arrive: { speed: 20, heading }, blurb: `The foot of the tallest tower (${Math.round(best.h)} m). Clingtread: M.`,
  }];
});
