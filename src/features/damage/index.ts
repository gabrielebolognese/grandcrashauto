/**
 * D01 · Destruction core feature: creates `ctx.damage` (= `ctx.features.damage`, src/features/damage/DamageSystem.ts)
 * with its pooled debris, drivable rubble and the reference chain-reaction spawnable `damage.gastank`.
 * Slot postVehicle, order −10 (before the other destruction features, which register their things with it).
 */
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerSpawnable } from '../../game/registry';
import { DAMAGE_DOC, groundAt } from './agent';
import { DamageSystem } from './DamageSystem';

let sys: DamageSystem | null = null;

registerFeature({
  name: 'damage',
  ids: ['D01'],
  slot: 'postVehicle',
  order: -10,
  create(ctx) {
    sys = new DamageSystem(ctx);
    ctx.damage = sys;
    return sys;
  },
});

registerAgentCommand('damage', (args) => (sys ? sys.command(args.join(' ')) : 'error: damage core not ready'), DAMAGE_DOC, { feature: 'damage' });

registerAgentState('damage', () => {
  if (!sys) return null;
  return { ...sys.stats, pending: sys.pendingCount, dead: sys.deadCount, tanks: sys.tanks.count };
});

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
