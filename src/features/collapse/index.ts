/**
 * D03 · Structural collapse: creates `ctx.collapse` (= `ctx.features.collapse`, src/features/collapse/Collapse.ts).
 * Things fall the way big things fall: knock out one side of a base and the whole top hinges over, picks up speed,
 * sweeps 'crush' damage through whatever it hits (dominoes), and lands in pieces under a dust wall. Structures
 * register as segments + support links (`register`), or with the `column()` (chimneys, trees, pylons) and `chain()`
 * (bridges, walls) builders. Slot postVehicle, order −5 (after D01 at −10, before D02 at 0).
 */
import * as THREE from 'three';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerSpawnable } from '../../game/registry';
import { Bridges } from './Bridges';
import { Chimneys } from './Chimneys';
import { Collapse } from './Collapse';
import { COLLAPSE_DOC, runCollapseCommand } from './agent';
import './types';

let sys: Collapse | null = null;
let chim: Chimneys | null = null;
let bridges: Bridges | null = null;
let gctx: import('../../game/contracts').GameContext | null = null;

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
    bridges = new Bridges(this.ctx, this);
    try {
      bridges.init();
    } catch (err) {
      console.error('[collapse] bridges init failed', err);
      bridges = null;
    }
  }

  override update(dt: number, alpha: number): void {
    super.update(dt, alpha);
    chim?.update(dt);
    bridges?.update();
  }

  override dispose(): void {
    chim?.dispose();
    chim = null;
    bridges?.dispose();
    bridges = null;
    super.dispose();
  }
}

registerFeature({
  name: 'collapse',
  ids: ['D03'],
  slot: 'postVehicle',
  order: -5,
  create(ctx) {
    gctx = ctx;
    sys = new CollapseFeature(ctx);
    ctx.collapse = sys;
    return sys;
  },
});

registerAgentCommand(
  'collapse',
  (args, raw, ctx) => {
    if (!sys) return 'error: collapse not ready';
    const a = args.map((x) => x.toLowerCase());
    // the `topple …` alias: its own name is the sub-command
    if (/^\s*topple\b/i.test(raw) && a[0] !== 'topple') {
      // T1 hook (HEALTH-712): B21's giant-table things go to its 'tabletopple' (it shared this word)
      if (/^(chairs?|books?|lamp|clock|toy|ball|teapot)$/.test(a[0] ?? '') && ctx.commands.has('tabletopple')) return ctx.commands.exec(`tabletopple ${raw.trim().replace(/^\S+\s*/, '')}`);
      a.unshift('topple');
    }
    return runCollapseCommand(ctx, sys, chim, a, bridges);
  },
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
  id: 'collapse.bridge',
  name: 'Viaduct with traffic (180 m)',
  icon: '🌉',
  group: 'Structures',
  feature: 'collapse',
  cost: { bodies: 5, draws: 0 },
  footprint: 40,
  spawn(at, ctx) {
    // across your view, so its spans fall side-on
    const fwd = ctx.engine.camera.getWorldDirection(new THREE.Vector3());
    const b = bridges?.spawn(at.position, new THREE.Vector3(-fwd.z, 0, fwd.x));
    return b ? b.handle : null;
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
    pc: 'Destroy one side of a tower\'s lower floors (weapons J / left mouse, X next to it, crash into it): it leans, hinges over toward the missing side and slams into its neighbour, which may topple on (DOMINO ×N). Chimneys (Spawn ▸ Structures) tip away from the hit. Tab ▸ World ▸ Topple the tallest tower / Restore destruction.',
    pad: 'FIRE, EXPLODE or crash into one side of the base. GOD ▸ World ▸ Topple the tallest tower / Restore destruction.',
    phone: 'FIRE, 💥 or crash into one side of the base. ☰ ▸ World ▸ Topple the tallest tower / Restore destruction.',
  },
  actions: ['explode'],
  tryIt: 'teleport city.downtown; wait 2; collapse topple tallest toward nearest; wait 12',
});

registerGodItem({
  id: 'collapse.topple',
  tab: 'world',
  section: 'Destruction',
  label: 'Topple the tallest tower',
  icon: '🏚️',
  feature: 'collapse',
  kind: 'button',
  onPress: () => {
    if (sys && gctx) gctx.events.emit('toast', { text: runCollapseCommand(gctx, sys, chim, ['topple', 'tallest', 'toward', 'nearest'], bridges).slice(0, 90), ms: 2600 });
  },
  command: 'collapse topple tallest toward nearest',
});
