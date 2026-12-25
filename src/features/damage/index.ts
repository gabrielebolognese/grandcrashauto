/**
 * D01 · Destruction core feature: creates `ctx.damage` (= `ctx.features.damage`, src/features/damage/DamageSystem.ts)
 * with its pooled debris, drivable rubble and the reference chain-reaction spawnable `damage.gastank`.
 * Slot postVehicle, order −10 (before the other destruction features, which register their things with it).
 */
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerSpawnable } from '../../game/registry';
import { DAMAGE_DOC, groundAt } from './agent';
import { DAMAGE } from './config';
import { DamageSystem } from './DamageSystem';
import type { GameContext } from '../../game/contracts';

let sys: DamageSystem | null = null;
let game: GameContext | null = null;

registerFeature({
  name: 'damage',
  ids: ['D01'],
  slot: 'postVehicle',
  order: -10,
  create(ctx) {
    sys = new DamageSystem(ctx);
    game = ctx;
    ctx.damage = sys;
    return sys;
  },
});

registerAgentCommand('damage', (args) => (sys ? sys.command(args.join(' ')) : 'error: damage core not ready'), DAMAGE_DOC, { feature: 'damage' });

registerAgentState('damage', () => {
  if (!sys) return null;
  return { ...sys.stats, pending: sys.pendingCount, dead: sys.deadCount, tanks: sys.tanks.count };
});
// FR-0033: gca.json().features["pileup.finale"] (fstate pileup)
registerAgentState('pileup.finale', () => (sys ? sys.finale.state() : null));

registerSpawnable({
  id: 'damage.gastank',
  name: 'Propane sphere',
  icon: '🛢️',
  group: 'Explosives',
  feature: 'damage',
  cost: { bodies: 0, draws: 0 },
  footprint: 3.5,
  spawn(at, ctx) {
    if (!sys) return null;
    // 'sky' spawns fall and blow up on landing (spawn damage.gastank x20 sky = a rain of explosions)
    const sky = at.how === 'sky';
    const y = groundAt(ctx, at.position.x, sky ? at.position.y : at.position.y + 2, at.position.z);
    const t = sys.tanks.spawn(at.position.x, y, at.position.z, at.yaw, sky ? at.position.y : undefined);
    return t ? sys.tanks.handleOf(t) : null;
  },
});

registerGodItem({
  id: 'damage.restore',
  tab: 'world',
  section: 'Destruction',
  label: 'Restore destruction',
  icon: '🧱',
  feature: 'damage',
  kind: 'button',
  onPress: () => sys?.restoreAll(),
  command: 'damage restore',
});

// FR-0033: the pile-up finale
registerGodItem({
  id: 'damage.finale.auto',
  tab: 'chaos',
  section: 'Vehicles',
  label: 'Pile-ups end in a fuel blast',
  icon: '💥',
  feature: 'damage',
  kind: 'toggle',
  get: () => DAMAGE.finale.on,
  set: (on) => {
    DAMAGE.finale.on = !!on;
  },
  command: 'pileup finale auto',
});
registerGodItem({
  id: 'damage.finale.now',
  tab: 'chaos',
  section: 'Vehicles',
  label: 'Blow the pile-up now',
  icon: '⛽',
  feature: 'damage',
  kind: 'button',
  onPress: () => {
    const r = sys?.finale.now() ?? '';
    if (r.startsWith('error')) game?.events.emit('toast', { text: 'No pile-up here: wreck a few cars together first', ms: 2200 });
  },
  command: 'pileup finale now',
});
registerGodItem({
  id: 'damage.finale.crash',
  tab: 'chaos',
  section: 'Vehicles',
  label: '50 cars into a stalled truck',
  icon: '🚚',
  feature: 'damage',
  kind: 'button',
  onPress: () => {
    game?.commands.exec('pileup crash 50');
  },
  command: 'pileup crash 50',
});

registerCodex({
  id: 'FR-0033',
  title: 'Pile-up finale',
  pitch: 'A big pile-up does not fizzle out. When twenty or more wrecked cars lie burning together, their fuel goes: a chain of growing blasts runs through the pile and ends in one fireball bigger than anything before it. Then the pile burns out.',
  category: 'Destruction',
  feature: 'damage',
  controls: {
    pc: 'Tab ▸ Chaos ▸ Vehicles ▸ 50 cars into a stalled truck, then watch. Blow the pile-up now ends any pile at once. The switch Pile-ups end in a fuel blast turns it off.',
    pad: 'GOD ▸ Chaos ▸ Vehicles ▸ 50 cars into a stalled truck · Blow the pile-up now.',
    phone: '☰ ▸ Chaos ▸ Vehicles ▸ 50 cars into a stalled truck · Blow the pile-up now.',
  },
  tryIt: 'teleport highway; wait 3; pileup crash 50; wait 25',
});

registerCodex({
  id: 'D01',
  title: 'Everything breaks',
  pitch: 'Buildings, trees, trucks, ships and wonders take damage, and big things blow up in chains.',
  category: 'Destruction',
  feature: 'damage',
  controls: {
    pc: 'Any weapon (J / left mouse), X explode, or crash into it. Tab ▸ World ▸ Restore destruction rebuilds everything.',
    pad: 'FIRE, EXPLODE, or crash into it. GOD ▸ World ▸ Restore destruction.',
    phone: 'FIRE, 💥, or crash into it. ☰ ▸ World ▸ Restore destruction.',
  },
  actions: ['explode'],
  tryIt: 'teleport downtown; spawn damage.gastank x6 ahead 40; wait 1; damage blast ahead 40 r 8 power 10',
});
