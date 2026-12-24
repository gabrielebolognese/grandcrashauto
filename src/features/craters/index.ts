/**
 * D04 · Craters & scorch marks: creates `ctx.craters` (= `ctx.features.craters`, src/features/craters/CraterSystem.ts).
 * Every D01 blast on the ground burns a scorch star or digs a crater (drivable rim, real terrain bowls for the big
 * ones), meteors / lava bombs / falling planes / lightning call `ctx.craters.add` directly. Slot fx (after the
 * destruction features, before audio). Verbs: `crater …` (terra's command routes here) and `craters …` / `scorch …`.
 */
import { fix } from '../../core/math';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem } from '../../game/registry';
import { CRATER_DOC } from './agent';
import { CraterSystem } from './CraterSystem';
import './types';

let sys: CraterSystem | null = null;

registerFeature({
  name: 'craters',
  ids: ['D04'],
  slot: 'fx',
  order: -5,
  create(ctx) {
    sys = new CraterSystem(ctx);
    ctx.craters = sys;
    return sys;
  },
});

registerAgentCommand('craters', (args) => (sys ? sys.command(args) : 'error: craters not ready'), CRATER_DOC, { feature: 'craters' });
registerAgentCommand(
  'scorch',
  (args) => (sys ? sys.command(['scorch', ...args]) : 'error: craters not ready'),
  'scorch [ahead 20] [r 4] [burnscar|glitter|lightning] · a flat mark only (no rim): crater … with the scorch kind',
  { feature: 'craters' },
);

registerAgentState('craters', () => {
  if (!sys) return null;
  const s = sys.stats;
  const b = sys.biggest();
  return {
    marks: s.marks, craters: s.craters, colliders: s.colliders, ponds: s.ponds, cuts: s.cuts, pending: s.pending, cap: sys.capNow,
    biggest: b ? { id: b.id, r: fix(b.r, 1), x: Math.round(b.ax), z: Math.round(b.az) } : null,
  };
});

registerGodItem({
  id: 'craters.molten',
  tab: 'world',
  section: 'Destruction',
  label: 'Molten crater ahead',
  icon: '🌋',
  feature: 'craters',
  kind: 'button',
  onPress: () => void sys?.command(['ahead', '70', 'r', '25', 'molten', 'fire']),
  command: 'crater ahead 70 r 25 molten fire',
});

const COOKOFF = 'crater ahead 45 r 14 molten quiet; fleet spawn sedan x3 ahead 45';
registerGodItem({
  id: 'craters.cookoff',
  tab: 'world',
  section: 'Destruction',
  label: 'Cook-off: cars in a molten crater',
  icon: '♨️',
  feature: 'craters',
  kind: 'button',
  onPress: () => void sys?.ctx.commands.run(COOKOFF),
  command: COOKOFF,
});

registerGodItem({
  id: 'craters.flood',
  tab: 'world',
  section: 'Destruction',
  label: 'Flood the craters (rain water)',
  icon: '💧',
  feature: 'craters',
  kind: 'button',
  onPress: () => void sys?.fill(1),
  command: 'crater fill 1',
});

registerGodItem({
  id: 'craters.cap',
  tab: 'world',
  section: 'Destruction',
  label: 'Keep more craters (24)',
  icon: '🕳️',
  feature: 'craters',
  kind: 'button',
  onPress: () => void sys?.setCap(Infinity),
  command: 'crater cap max',
});

registerCodex({
  id: 'D04',
  title: 'Craters & scorch marks',
  pitch:
    'Every blast leaves a mark; big ones leave craters you can jump out of. Rims are solid ramps, street craters are ringed by heaved-up asphalt slabs, meteor floors glow molten and cook whatever sits in them (tyres smoke, engines catch fire, parked cars blow), nukes glass the ground, and in the rain the bowls slowly fill with muddy water you can splash through. When there are too many, the smallest sinks away first: the biggest crater always stays.',
  category: 'Destruction',
  feature: 'craters',
  controls: {
    pc: 'Any explosion (J / left mouse, X, airstrikes, meteors) · drive over a rim like a ramp · Tab ▸ World ▸ Restore destruction clears them',
    pad: 'FIRE / EXPLODE · drive over a rim like a ramp · GOD ▸ World ▸ Restore destruction',
    phone: 'FIRE, 💥 · drive over a rim like a ramp · ☰ ▸ World ▸ Restore destruction',
  },
  actions: ['explode'],
  tryIt: 'crater ahead 50 r 25 molten; wait 1; gas 5; turbo 2',
});
