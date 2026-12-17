/**
 * D02 · Destructible cities: creates `ctx.cityDamage` (= `ctx.features.citydamage`, src/features/citydamage/CityDamage.ts).
 * Every building of the start city (and of any generator that calls `registerSet`) stays one cheap instance until
 * something really hits it, then becomes a live fracture set: chunks break where you hit and fly as D01 debris,
 * facades peel, a slab losing its support pancakes the floors above into a rubble pile under a rolling dust wall.
 * Slot postVehicle, order 0 (after D01 at −10: it registers its lots with ctx.damage).
 */
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex } from '../../game/registry';
import { CityDamage } from './CityDamage';
import { CITY_DOC, runCityCommand } from './agent';
import './types';

let sys: CityDamage | null = null;

registerFeature({
  name: 'citydamage',
  ids: ['D02'],
  slot: 'postVehicle',
  order: 0,
  create(ctx) {
    sys = new CityDamage(ctx);
    ctx.cityDamage = sys;
    return sys;
  },
});

registerAgentCommand(
  'city',
  (args, _raw, ctx) => {
    // T4 hook (B24): `city go [air]` / `city drop` are the Upside-down lands' inverted cities (B24 video-maker verbs)
    const a0 = (args[0] ?? '').toLowerCase();
    if ((a0 === 'go' || a0 === 'drop') && ctx.commands.has('invcity')) return ctx.commands.exec(`invcity ${args.join(' ')}`);
    return sys ? runCityCommand(ctx, sys, args.map((a) => a.toLowerCase())) : 'error: destructible cities not ready';
  },
  CITY_DOC,
  { feature: 'citydamage' },
);

registerAgentState('citydamage', (ctx) => {
  if (!sys) return null;
  return { ...sys.stats, piles: ctx.damage?.stats.piles ?? 0, dust: sys.dust.active };
});

registerCodex({
  id: 'D02',
  title: 'Destructible cities',
  pitch: 'Punch holes in buildings, peel their facades, knock out a floor and watch the tower pancake.',
  category: 'Destruction',
  feature: 'citydamage',
  controls: {
    pc: 'Crash into a building, shoot it (J / left mouse), X to explode next to it, or call a jet or a meteor. Knock out one floor and everything above comes down. Tab ▸ World ▸ Restore destruction rebuilds the skyline.',
    pad: 'Crash, FIRE, EXPLODE. GOD ▸ World ▸ Restore destruction.',
    phone: 'Crash, FIRE, 💥. ☰ ▸ World ▸ Restore destruction.',
  },
  actions: ['explode'],
  tryIt: 'night; teleport downtown; wait 2; city blast tallest floor 3 power 40; wait 1; slowmo 0.5 6; wait 6',
});
