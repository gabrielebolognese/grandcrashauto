/**
 * X03 · Guns (T7): GunCore (the one fire routine of every gun: seeded spread, delayed hits, impact fx by material,
 * ricochets, breaches, people), brass, bullet holes, muzzle stars, the hood twin MG pair and the held minigun / LMG,
 * the minigun's spin-up. Slot postCamera order 4: after X01 (0) so its host / aim are this frame's, before P03 (5).
 * See docs/part4/X03.md.
 */
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem } from '../../game/registry';
import { gunsCommand } from './agent';
import { GCFG } from './config';
import { Guns } from './Guns';

const NAME = 'guns';
let sys: Guns | null = null;
let gctx: GameContext | null = null;

declare module '../../game/features' {
  interface FeatureMap {
    guns: Guns;
  }
}

registerFeature({
  name: NAME,
  ids: ['X03'],
  slot: 'postCamera',
  order: 4,
  create: (ctx: GameContext) => {
    sys = new Guns(ctx);
    gctx = ctx;
    ctx.features.guns = sys;
    return sys;
  },
});

registerAgentCommand(
  'guns',
  (args, _raw, ctx) => (sys ? gunsCommand(ctx, sys, args) : 'error: guns not ready'),
  'guns [info | setup [foot | car | ricochet] [night] | clear | seed] — X03 guns. info = the logs (rounds, hits by material, ricochets, breaches, glass: D06 vs fallback, the last damage.apply kind + collider, brass, holes, heat, spin); setup = the Codex demo (foot: a rooftop over a road, a fuel tanker below, the minigun in your hands · car: twin hood guns aimed at the nearest building · ricochet: the hood guns at the road 35 m ahead, grazing); clear = brass + holes; seed = restart the spread sequences (films reproduce). Then: trigger 6 · trigger alt 0.6 (spin the minigun up) · aim nearest car|building',
  { feature: NAME, aliases: ['gun'] },
);

registerAgentState(NAME, () => sys?.info() ?? null);

registerCodex({
  id: 'X03',
  title: 'Guns',
  pitch: 'Machine guns on cars, a minigun on foot, cannons on jets: hold the trigger forever.',
  category: 'Weapons',
  feature: NAME,
  controls: {
    pc: 'J / left mouse = fire (hold) · I / right mouse = car guns: look further ahead (zoom) · minigun: spin up without firing, so the next burst starts at full rate · mouse wheel / [ ] / hold Z = pick (Twin hood guns in a car, Minigun on foot) · an overheated barrel glows and stays locked until it cools · Tab ▸ Weapons ▸ Guns',
    pad: 'FIRE (hold) · ALT (hold) = zoom / spin up · WHEEL picks · GOD ▸ Weapons ▸ Guns',
    phone: 'FIRE (hold = auto) · ALT above it = zoom / SPIN · the WEAPON chip picks (long-press = wheel) · ☰ ▸ Weapons ▸ Guns',
  },
  actions: ['weapon.fire', 'weapon.alt', 'weapon.wheel', 'weapon.next'],
  tryIt: 'guns setup foot night',
});

registerGodItem({
  id: 'guns.rooftop', tab: 'weapons', section: 'Guns', label: 'Minigun on a rooftop (night)', icon: '🌀', feature: NAME, kind: 'button',
  onPress: () => {
    if (sys && gctx) gctx.events.emit('toast', { text: gunsCommand(gctx, sys, ['setup', 'foot', 'night']).split('\n')[0].slice(0, 90), ms: 2400 });
  },
  command: 'guns setup foot night',
});
registerGodItem({
  id: 'guns.car', tab: 'weapons', section: 'Guns', label: 'Twin hood guns at the nearest building', icon: '🔫', feature: NAME, kind: 'button',
  onPress: () => {
    if (sys && gctx) gctx.events.emit('toast', { text: gunsCommand(gctx, sys, ['setup', 'car']).split('\n')[0].slice(0, 90), ms: 2400 });
  },
  command: 'guns setup car',
});
registerGodItem({
  id: 'guns.ricochets', tab: 'weapons', section: 'Guns', label: 'Ricochets', icon: '✨', feature: NAME, kind: 'toggle',
  get: () => GCFG.ricochet.continueP > 0 || GCFG.ricochet.grazeDeg > 0,
  set: (v) => {
    GCFG.ricochet.grazeDeg = v ? 20 : 0;
  },
  command: 'guns info',
});
registerGodItem({
  id: 'guns.clear', tab: 'weapons', section: 'Guns', label: 'Clear bullet holes & brass', icon: '🧹', feature: NAME, kind: 'button',
  onPress: () => sys?.clearAll(),
  command: 'guns clear',
});
