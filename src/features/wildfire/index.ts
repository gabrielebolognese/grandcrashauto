/**
 * D05 · Wildfire: creates `ctx.fire` (= `ctx.features.wildfire`, src/features/wildfire/WildfireSystem.ts). Fire that
 * spreads through forests, fields and towns, runs with the wind and uphill, stops at roads, rivers and rain, burns
 * what stands in it (D01 'fire'), leaves the land black and spins up fire whirls. Slot fx, before D04 (order −6):
 * its D01 listener queues ignitions the same frame the craters scorch. Verb: `burn …`.
 */
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem } from '../../game/registry';
import { BURN_DOC, runBurnCommand } from './agent';
import { WILDFIRE } from './config';
import './types';
import { WildfireSystem } from './WildfireSystem';

let sys: WildfireSystem | null = null;

registerFeature({
  name: 'wildfire',
  ids: ['D05'],
  slot: 'fx',
  order: -6,
  create(ctx) {
    sys = new WildfireSystem(ctx);
    ctx.fire = sys; // B03's forest stand-in only installs itself while this is missing
    return sys;
  },
});

registerAgentCommand('burn', (args, _raw, ctx) => (sys ? runBurnCommand(ctx, sys, args) : 'error: wildfire not ready'), BURN_DOC, {
  feature: 'wildfire',
  aliases: ['wildfire'],
});

registerAgentState('wildfire', () => (sys ? sys.info() : null));

const run = (cmd: string): void => {
  if (sys) void sys.ctx.commands.run(cmd);
};

registerGodItem({
  id: 'wildfire.ahead', tab: 'world', section: 'Wildfire', label: 'Start a wildfire ahead', icon: '🔥', feature: 'wildfire',
  kind: 'button', onPress: () => run('burn ahead 100 r 30'), command: 'burn ahead 100 r 30',
});
registerGodItem({
  id: 'wildfire.line', tab: 'world', section: 'Wildfire', label: 'Wall of fire across the view', icon: '🧱', feature: 'wildfire',
  kind: 'button', onPress: () => run('burn line 300 ahead 120'), command: 'burn line 300 ahead 120',
});
registerGodItem({
  id: 'wildfire.ring', tab: 'world', section: 'Wildfire', label: 'Ring of fire around me', icon: '⭕', feature: 'wildfire',
  kind: 'button', onPress: () => run('burn ring 70'), command: 'burn ring 70',
});
registerGodItem({
  id: 'wildfire.whirl', tab: 'world', section: 'Wildfire', label: 'Fire whirl (in the biggest fire)', icon: '🌪️', feature: 'wildfire',
  kind: 'button', onPress: () => run('burn whirl'), command: 'burn whirl',
});
registerGodItem({
  id: 'wildfire.out', tab: 'world', section: 'Wildfire', label: 'Put out every fire', icon: '🧯', feature: 'wildfire',
  kind: 'button', onPress: () => run('burn out'), command: 'burn out',
});
registerGodItem({
  id: 'wildfire.weather', tab: 'time', section: 'Fire weather', label: 'Fire weather (dry 12 m/s wind for fires)', icon: '🌬️',
  feature: 'wildfire', kind: 'toggle',
  get: () => WILDFIRE.windOverride > 0,
  set: (v) => run(v ? 'burn wind 12' : 'burn wind off'),
  command: 'burn wind 12',
});

registerCodex({
  id: 'D05',
  title: 'Wildfire',
  pitch: 'Fires spread through forests, fields and towns, run with the wind and leave the land black. Big fires in strong wind spin up fire whirls.',
  category: 'Destruction',
  feature: 'wildfire',
  controls: {
    pc: 'Any explosion, fire weapon, beam, plane crash or lightning lights the ground · rain, floods and the fire truck\'s cannon put it out · Tab ▸ World ▸ Wildfire · Tab ▸ Time & Weather ▸ Fire weather',
    pad: 'FIRE / EXPLODE · GOD ▸ World ▸ Wildfire · GOD ▸ Time & Weather',
    phone: 'FIRE, 💥 · ☰ ▸ World ▸ Wildfire · ☰ ▸ Time & Weather',
  },
  tryIt: 'sunset; biome go forest car; wait 3; burn wind 9; burn ahead 100 r 30; wait 20; burn whirl',
});
