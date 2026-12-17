import * as THREE from 'three';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlace, registerPlayable, registerSpawnable, type PlaceDef, type SpawnHandle } from '../../game/registry';
import './config';
import './types';
import { CRANE_DOC, craneCommand } from './agent';
import type { Crane } from './Crane';
import { CraneSystem } from './CraneSystem';

/** Y06 · Wrecking-ball cranes (src/features/cranes). */
let sys: CraneSystem | null = null;

registerFeature({ name: 'cranes', ids: ['Y06'], slot: 'postCamera', order: 5, create: (ctx) => (sys = new CraneSystem(ctx)) });

registerPlayable({
  id: 'cranes.crawler', name: 'Crawler crane', icon: '🏗️', group: 'Machines', mode: 'crane', feature: 'cranes',
  get: () => {
    if (!sys) throw new Error('cranes not created');
    return sys.cab.playable('crawler');
  },
});
registerPlayable({
  id: 'cranes.tower', name: 'Tower crane', icon: '🗼', group: 'Machines', mode: 'crane', feature: 'cranes',
  get: () => {
    if (!sys) throw new Error('cranes not created');
    return sys.cab.playable('tower');
  },
});

function handleOf(c: Crane | null): SpawnHandle | null {
  if (!c) return null;
  return {
    get alive() {
      return !!sys && sys.cranes.includes(c);
    },
    get position() {
      return sys && sys.cranes.includes(c) ? c.position : null;
    },
    despawn: () => sys?.removeCrane(c),
  };
}

registerSpawnable({
  id: 'cranes.crawler', name: 'Crawler crane', icon: '🏗️', group: 'Machines', feature: 'cranes', footprint: 12, cost: { bodies: 4, draws: 3 },
  spawn: (at) => handleOf(sys?.spawn('crawler', at.position.x, at.position.z, at.yaw) ?? null),
});
registerSpawnable({
  id: 'cranes.tower', name: 'Tower crane', icon: '🗼', group: 'Machines', feature: 'cranes', footprint: 18, cost: { bodies: 3, draws: 4 },
  spawn: (at) => handleOf(sys?.spawn('tower', at.position.x, at.position.z, at.yaw) ?? null),
});
registerSpawnable({
  id: 'cranes.site', name: 'Construction site', icon: '🚧', group: 'Machines', feature: 'cranes', footprint: 40, cost: { bodies: 8, draws: 12 },
  spawn: (at) => {
    if (!sys) return null;
    const s = sys;
    const id = s.addSite({ position: at.position.clone(), yaw: at.yaw });
    if (id < 0) return null;
    return {
      get alive() {
        return s.siteList.some((x) => x.id === id);
      },
      get position() {
        return s.siteList.find((x) => x.id === id)?.position ?? null;
      },
      despawn: () => s.removeSite(id),
    };
  },
});

registerGodItem({
  id: 'cranes.wreck', tab: 'world', section: 'Destruction', label: 'Wrecking ball', icon: '🏗️', feature: 'cranes', kind: 'button',
  onPress: () => {
    if (!sys) return;
    sys.ctx.commands.run('crane go; crane aim tallest; crane swing 8');
  },
});

registerCodex({
  id: 'Y06', title: 'Wrecking-ball cranes', pitch: 'Pump a 6 t ball into a building, or cut the cable and let it fly.', category: 'Machines', feature: 'cranes',
  controls: {
    pc: 'A/D slew · W/S boom (tower: trolley; boom fully down + hold S = drive) · Space / Ctrl cable up / down · Shift (hold) pump toward the camera · V cut / release · F out',
    pad: 'left stick slew / boom · UP / DOWN cable · BOOST pump · SPECIAL2 cut / release · INTERACT out · right stick camera',
    phone: 'stick slew / boom · UP / DOWN cable · PUMP (hold) · CUT · drag = camera',
  },
  actions: ['cranes.cut'],
  tryIt: 'crane go; crane aim tallest; crane swing 8',
});

registerAgentCommand('crane', (args, _raw, ctx) => craneCommand(sys, args, ctx), CRANE_DOC, { feature: 'cranes' }); // T1 hook (HEALTH-712): alias 'cranes' = B01's harbour command (it forwards crane words here)
registerAgentState('cranes', () => {
  if (!sys) return null;
  const c = sys.cab.active ? sys.cab.crane : null;
  return { cranes: sys.cranes.length, sites: sys.siteList.length, freeBalls: sys.free.length, cuts: sys.cuts, operating: c ? c.stats() : null };
});

const _g = new THREE.Vector3();
registerPlace((ctx) => {
  if (!sys) return [];
  const o = ctx.origin.offset;
  const out: PlaceDef[] = [];
  for (const s of sys.siteList) {
    s.gate(_g);
    out.push({
      id: `cranes.site${s.id}`, name: `Construction site · ${s.name}`, icon: '🚧', category: 'site', feature: 'cranes',
      ax: _g.x + o.x, az: _g.z + o.z, yaw: s.yaw + Math.PI, blurb: 'Tower crane, crawler crane with a wrecking ball, a steel skeleton to fold',
    });
  }
  return out;
});
