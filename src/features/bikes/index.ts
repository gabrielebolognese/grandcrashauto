/**
 * V06 · Motorbikes & quads (feature `bikes`): the Kestrel R9 sport bike, the Lumo Zip scooter, the Rook Scrambler dirt
 * bike, the Ferro Drifter cruiser and the Tundra Mule quad. Ridden in player mode 'bike': lean, wheelies, stoppies,
 * air flips; hit anything hard and the rider is thrown as a C03 ragdoll while the riderless bike runs on until it
 * smashes into something. ctx.features.bikes (BikeSystem).
 */
import { registerFeature } from '../../game/features';
import type { GameContext } from '../../game/contracts';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlayable, registerSpawnable } from '../../game/registry';
import { BIKES_DOC } from './agent';
import { BikeSystem } from './BikeSystem';
import { BIKE_SPECS } from './defs';
import { BIKE_KINDS } from './types';
import './config';

let sys: BikeSystem | null = null;
let live: GameContext | null = null;

registerFeature({
  name: 'bikes',
  ids: ['V06'],
  slot: 'postCamera',
  order: -1,
  create: (ctx) => {
    live = ctx;
    sys = new BikeSystem(ctx);
    return sys;
  },
});

for (const kind of BIKE_KINDS) {
  const s = BIKE_SPECS[kind];
  registerPlayable({
    id: `bikes.${kind}`, name: s.name, icon: s.icon, group: 'Cars', mode: 'bike', feature: 'bikes',
    get: () => {
      if (!sys) throw new Error('bikes not created');
      return sys.playable(kind);
    },
  });
  registerSpawnable({
    id: `bikes.${kind}`, name: s.name, icon: s.icon, group: 'Bikes', feature: 'bikes', cost: { bodies: 1, draws: 0 },
    footprint: kind === 'quad' ? 1.6 : 1.3,
    spawn: (at) => sys?.spawnParked(kind, at) ?? null,
  });
}

registerCodex({
  id: 'V06', title: 'Motorbikes & quads', category: 'Vehicles', feature: 'bikes',
  pitch: 'Lean, wheelie, flip, and fly off the bike in style. Five original rides (the 265 km/h Kestrel R9, the Lumo Zip scooter, the Rook Scrambler dirt bike, the long low Ferro Drifter and the Tundra Mule quad) that lean into every corner and never fall over by themselves. Off a ramp, Q / E spin them into back- and frontflips: land clean for the pop-up, miss and you eject spectacularly. Hit anything hard and the rider sails over it and cartwheels down the road in slow motion while the empty bike runs on until it smashes into something. F at full speed = bail on purpose.',
  controls: {
    pc: 'Tab ▸ Become ▸ Cars ▸ the bikes · W gas · S brake / reverse · A / D steer (lean) · Space rear brake · Shift nitro · Q wheelie (air: backflip) · E stoppie (air: frontflip) · F bail (slow: get off) · X explode · R back on the bike',
    pad: 'GOD ▸ Become ▸ Cars · left stick steer · RT / LT gas / brake · B rear brake · A nitro · D-pad ← wheelie / backflip · D-pad → stoppie / frontflip · X bail · Y explode (hold: back on)',
    phone: '☰ ▸ Become ▸ Cars · drive stick on the left (push = gas, pull = brake) · WHEELIE (air: FLIP BACK) · STOPPIE (air: FLIP FWD) · BAIL · NITRO',
  },
  actions: ['bikes.back', 'bikes.fwd', 'bikes.bail', 'bikes.nitro'],
  tryIt: 'teleport jump roll; bike sport; gas 6; turbo 2; wait 3; bike flip back; wait 1.5; bike bail; slowmo 0.4; wait 4',
});

registerAgentCommand('bike', (args) => (sys ? sys.command(args) : 'error: bikes not created'), BIKES_DOC, { feature: 'bikes', aliases: ['bikes'] });

registerAgentState('bikes', () => {
  const s = sys;
  if (!s || !s.ride) return null;
  return { ...s.stats };
});

registerGodItem({
  id: 'bikes.sport', tab: 'chaos', section: 'Vehicles', label: 'Ride the Kestrel R9 superbike', icon: '🏍️', feature: 'bikes', kind: 'button',
  onPress: () => live?.commands.exec('bike sport'), command: 'bike sport',
});
registerGodItem({
  id: 'bikes.bail', tab: 'chaos', section: 'Vehicles', label: 'Bail off the bike', icon: '🪂', feature: 'bikes', kind: 'button',
  onPress: () => live?.commands.exec('bike bail'), command: 'bike bail',
});
