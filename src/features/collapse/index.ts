/**
 * D03 · Structural collapse: creates `ctx.collapse` (= `ctx.features.collapse`, src/features/collapse/Collapse.ts).
 * Things fall the way big things fall: knock out one side of a base and the whole top hinges over, picks up speed,
 * sweeps 'crush' damage through whatever it hits (dominoes), and lands in pieces under a dust wall. Structures
 * register as segments + support links (`register`), or with the `column()` (chimneys, trees, pylons) and `chain()`
 * (bridges, walls) builders. Slot postVehicle, order −5 (after D01 at −10, before D02 at 0).
 */
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerSpawnable } from '../../game/registry';
import { Chimneys } from './Chimneys';
import { Collapse } from './Collapse';
import { COLLAPSE_DOC, runCollapseCommand } from './agent';
import './types';

let sys: Collapse | null = null;
let chim: Chimneys | null = null;

class CollapseFeature extends Collapse {
  override init(): void {
    super.init();
    chim = new Chimneys(this.ctx, this);
    try {
      chim.init();
    } catch (err) {
      console.error('[collapse] chimneys init failed', err);
      chim = null;
    }
  }

  override update(dt: number, alpha: number): void {
    super.update(dt, alpha);
    chim?.update(dt);
  }

  override dispose(): void {
    chim?.dispose();
    chim = null;
    super.dispose();
  }
}

registerFeature({
  name: 'collapse',
  ids: ['D03'],
  slot: 'postVehicle',
  order: -5,
  create(ctx) {
    sys = new CollapseFeature(ctx);
    ctx.collapse = sys;
    return sys;
  },
});

registerAgentCommand(
  'collapse',
  (args, _raw, ctx) => (sys ? runCollapseCommand(ctx, sys, chim, args.map((a) => a.toLowerCase())) : 'error: collapse not ready'),
  COLLAPSE_DOC,
  { feature: 'collapse', aliases: ['topple'] },
);

registerAgentState('collapse', () => (sys ? { ...sys.stats, demo: chim?.count ?? 0 } : null));

registerSpawnable({
  id: 'collapse.chimney',
  name: 'Factory chimney (120 m)',
  icon: '🏭',
  group: 'Structures',
  feature: 'collapse',
  cost: { bodies: 1, draws: 0 },
  footprint: 9,
  spawn(at) {
    const c = chim?.spawn(at.position, 'chimney');
    return c ? c.handle : null;
  },
});

registerSpawnable({
  id: 'collapse.column',
  name: 'Sky pillar (1 km)',
  icon: '🗼',
  group: 'Structures',
  feature: 'collapse',
  cost: { bodies: 1, draws: 0 },
  footprint: 14,
  spawn(at) {
    const c = chim?.spawn(at.position, 'column', 1000);
    return c ? c.handle : null;
  },
});

registerCodex({
  id: 'D03',
  title: 'Structural collapse',
  pitch: 'Kill one side of the base and the tower topples onto the next one.',
  category: 'Destruction',
  feature: 'collapse',
  controls: {
    pc: 'Destroy the base on ONE side (weapons J / left mouse, crash into it, X next to it): it hinges over away from the hit and lands in pieces you can drive into. Tab ▸ World ▸ Restore destruction rebuilds it.',
    pad: 'FIRE, EXPLODE or crash into the base. GOD ▸ World ▸ Restore destruction.',
    phone: 'FIRE, 💥 or crash into the base. ☰ ▸ World ▸ Restore destruction.',
  },
  actions: ['explode'],
  tryIt: 'collapse spawn chimney ahead 80; wait 1; damage blast ahead 74 r 6 power 20; wait 9',
});
