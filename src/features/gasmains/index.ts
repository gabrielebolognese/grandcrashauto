/**
 * D08 · Gas mains & pipelines (docs/part4/D08.md): `ctx.features.gasmains` (GasApi in types.ts). Under every street a
 * gas main (manholes every 40–70 m, valve boxes, building meters); beside every highway a pipeline on H-frames with
 * pumping stations and storage spheres. Hit one and the front races along the network: fire geysers, flying covers,
 * flipped cars, the pipeline zipper, sphere BLEVEs. Shoot a valve and the street fills with gas until a spark finds it.
 */
import * as THREE from 'three';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerSpawnable } from '../../game/registry';
import { registerChaosEvent } from '../chaos/registry';
import { GAS_DOC, PIPE_DOC, gasCommand, pipelineCommand } from './agent';
import { GAS } from './config';
import { GasSystem } from './GasSystem';
import './types';

let sys: GasSystem | null = null;
const _w = new THREE.Vector3();

registerFeature({
  name: 'gasmains',
  ids: ['D08'],
  slot: 'postVehicle',
  create(ctx) {
    sys = new GasSystem(ctx);
    ctx.features.gasmains = sys;
    // F06: the real network replaces the chaos catalogue's gas-main fallback (the base entry exists by now)
    registerChaosEvent({
      id: 'gasmain',
      override: true,
      title: 'Gas main explosion',
      icon: '🔥',
      feature: 'gasmains',
      weight: 2,
      minLevel: 1,
      cooldown: 25,
      place: 'street',
      range: [140, 700],
      rangeFlying: [300, 1500],
      needs: () => !!sys && sys.net.counts.city > 0,
      headline: (w) => `Gas main explodes under ${w.label.replace(/^on /, '')}`,
      run(c, where, o) {
        if (!sys) return null;
        const i = sys.nearestNode(where.position, 160, _w, 'city');
        if (i < 0) return null;
        const n = Number(o.variant);
        const max = Number.isFinite(n) && n > 0 ? n * 55 : GAS.maxCity * Math.min(1.2, Math.max(0.5, o.power));
        if (!sys.igniteNode(i, max)) return null;
        void c;
        return { duration: 14, position: _w.clone() };
      },
    });
    return sys;
  },
});

registerAgentCommand('gasmain', (args, _raw, ctx) => (sys ? gasCommand(sys, args, ctx) : 'error: gas mains not ready'), GAS_DOC, { feature: 'gasmains', aliases: ['gasmains'] });
registerAgentCommand('pipeline', (args, _raw, ctx) => (sys ? pipelineCommand(sys, args, ctx) : 'error: gas mains not ready'), PIPE_DOC, { feature: 'gasmains', aliases: ['pipelines'] });

registerAgentState('gasmains', () => {
  if (!sys) return null;
  const s = sys.stats;
  return { nodes: s.nodes, burning: s.burning, frontM: s.frontM, covers: s.covers, leaks: sys.leakStats(), pipelineKm: Math.round(s.pipelines / 100) / 10, stations: s.stations, lines: sys.linesOn };
});

registerSpawnable({
  id: 'gasmains.leak',
  name: 'Gas leak',
  icon: '💨',
  group: 'Explosives',
  feature: 'gasmains',
  cost: { bodies: 0, draws: 0 },
  footprint: 70,
  spawn(at) {
    if (!sys) return null;
    const s = sys;
    const id = s.leak(at.position, 'big');
    const pos = new THREE.Vector3();
    return {
      get alive() {
        return !!s.leakPos(id, pos);
      },
      get position() {
        return s.leakPos(id, pos);
      },
      despawn: () => s.removeLeak(id),
    };
  },
});

registerGodItem({
  id: 'gasmains.lines',
  tab: 'world',
  section: 'Gas & pipelines',
  label: 'Show gas lines',
  icon: '🩻',
  feature: 'gasmains',
  kind: 'toggle',
  get: () => !!sys?.linesOn,
  set: (v) => sys?.showLines(!!v),
  command: 'gas lines on',
});

registerGodItem({
  id: 'gasmains.pipeline',
  tab: 'world',
  section: 'Gas & pipelines',
  label: 'Rupture the nearest pipeline',
  icon: '🔥',
  feature: 'gasmains',
  kind: 'button',
  onPress: () => void sys?.command('pipeline', ['ignite']),
  command: 'pipeline ignite nearest',
});

registerGodItem({
  id: 'gasmains.leakahead',
  tab: 'world',
  section: 'Gas & pipelines',
  label: 'Gas leak 40 m ahead',
  icon: '💨',
  feature: 'gasmains',
  kind: 'button',
  onPress: () => void sys?.command('gas', ['leak', 'ahead', '40']),
  command: 'gas leak ahead 40',
});

registerCodex({
  id: 'D08',
  title: 'Gas mains & pipelines',
  pitch: 'The street is a fuse. Light one end.',
  category: 'Destruction',
  feature: 'gasmains',
  controls: {
    pc: 'Blow up / shoot / crash into a manhole, valve box, gas meter or pipeline (X, weapons) · Tab ▸ Spawn ▸ Gas leak · Tab ▸ World ▸ Show gas lines · Tab ▸ Chaos ▸ Gas main explosion',
    pad: 'FIRE / EXPLODE on a manhole or pipeline · GOD ▸ Spawn ▸ Gas leak · GOD ▸ World ▸ Show gas lines',
    phone: '💥 or FIRE on a manhole · ☰ GOD ▸ Spawn ▸ Gas leak · ☰ ▸ World ▸ Show gas lines',
  },
  tryIt: 'teleport city.downtown; car; gas lines on; weapon grenadeLauncher; gas mark ahead 40',
});
