/**
 * C04 · Crowds 2.0 (feature 'crowds2', ctx.features.crowds2). Thousands of people: LOD3 stick crowds, a density slider,
 * panic that rolls outward as a visible wave (ring + contagion, GPU sprints for the far crowd), filming, cheering,
 * gathering round wrecks, the stadium wave. Files: config.ts (CONFIG.features.crowds2), types.ts (API + INpcSystem
 * augmentation), system.ts (PeopleSystem). The crowd itself: src/npc/crowds.ts + NpcSystem (T8).
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem } from '../../game/registry';
import { C2 } from './config';
import { PeopleSystem } from './system';
import './types';

const NAME = 'crowds2';
let sys: PeopleSystem | null = null;

registerFeature({
  name: NAME,
  ids: ['C04'],
  slot: 'fx',
  create(ctx) {
    sys = new PeopleSystem(ctx);
    ctx.features.crowds2 = sys;
    return sys;
  },
});

registerGodItem({
  id: 'crowds2.density', tab: 'world', section: 'People', label: 'People density', icon: '🧍', feature: NAME, kind: 'slider',
  min: C2.densityMin, max: C2.densityMax, step: 0.1,
  get: () => sys?.density ?? 1,
  set: (v) => {
    sys?.setDensity(Number(v));
  },
  command: 'people density 2',
});

registerCodex({
  id: 'people.crowds', title: 'Crowds', category: 'People', feature: NAME,
  pitch: 'Thousands of people who panic in waves, film everything, cheer, and come back to stare.',
  controls: {
    pc: 'Nothing to press: crowds react to what you do. God menu (Tab) → World → People: density 0.5×–3×',
    pad: 'Nothing to press. GOD → World → People: density',
    phone: 'Nothing to press. ☰ GOD → World → People: density (phones cap the crowd lower by themselves)',
  },
  tryIt: 'night; people density 2.5; hero at concert agl 60; wait 2; hero look concert; wait 2; people wave',
});

const tmp = new THREE.Vector3();
const num = (s: string | undefined): number | null => {
  if (s === undefined) return null;
  const v = Number(s.replace(/x$/, ''));
  return Number.isFinite(v) ? v : null;
};

function people(args: string[], ctx: GameContext): string {
  const s = sys;
  if (!s || !ctx.npcs) return 'error: people not ready';
  const sub = args[0] ?? 'count';
  switch (sub) {
    case 'density': {
      const v = num(args[1]);
      if (v === null) return `🧍 people density ${s.density.toFixed(1)}× (0.5–3)`;
      const d = s.setDensity(v);
      return `🧍 people density ${d.toFixed(1)}× (crowds refill nearest first)`;
    }
    case 'panic':
    case 'scare': {
      const rest = args.slice(1);
      let r = 12;
      const ri = rest.indexOf('r');
      if (ri >= 0) {
        r = num(rest[ri + 1]) ?? r;
        rest.splice(ri, 2);
      }
      if (rest.length) {
        const t = ctx.commands.findTarget(rest);
        if (!t) return `error: people panic: no place "${rest.join(' ')}" (x z absolute, or a place)`;
        const x = t.x - ctx.origin.offset.x, z = t.z - ctx.origin.offset.z;
        const gy = ctx.world.groundHeightAt(x, z);
        tmp.set(x, Number.isFinite(gy) ? gy : 0, z);
      } else s.crosshair(tmp);
      s.panic(tmp, r);
      const st = s.stats();
      return `😱 panic at ${t2(tmp, ctx)}: the wave rolls out at ${C2.panic.speed} m/s (${st.static} static, ${st.dynamic} walkers around)`;
    }
    case 'film':
    case 'phones': {
      // everyone in view films the crosshair point (or a place)
      const rest = args.slice(1);
      if (rest.length) {
        const t = ctx.commands.findTarget(rest);
        if (!t) return `error: people film: no place "${rest.join(' ')}"`;
        const x = t.x - ctx.origin.offset.x, z = t.z - ctx.origin.offset.z;
        const gy = ctx.world.groundHeightAt(x, z);
        tmp.set(x, (Number.isFinite(gy) ? gy : 0) + 2, z);
      } else s.crosshair(tmp);
      const n = ctx.npcs.film?.(tmp, true, 6, 600, 0.85) ?? 0;
      return `📱 ${n} people raise their phones toward ${t2(tmp, ctx)} (screens glow at night)`;
    }
    case 'cheer': {
      s.crosshair(tmp);
      const n = ctx.npcs.cheerAway?.(tmp, 0, 4, 2500) ?? 0;
      return n ? `🙌 ${n} fans cheer` : 'error: people cheer: no concert / stand crowd near (teleport concert)';
    }
    case 'wave': {
      let rep = s.wave();
      // T2 hook (G05): painted crowds (crowd brush) do the wave too
      const pw = ctx.features.crowdbrush?.wave() ?? '';
      if (pw) rep = rep ? `${rep} · ${pw}` : pw;
      return rep ? `🌊 ${rep}` : 'error: people wave: no concert, stand crowd or stadium within 3 km (teleport concert)';
    }
    case 'gather': {
      const rest = args.slice(1).filter((w) => w !== 'here' && w !== 'at');
      if (rest.length) {
        const t = ctx.commands.findTarget(rest);
        if (!t) return `error: people gather: no place "${rest.join(' ')}"`;
        const x = t.x - ctx.origin.offset.x, z = t.z - ctx.origin.offset.z;
        const gy = ctx.world.groundHeightAt(x, z);
        tmp.set(x, Number.isFinite(gy) ? gy : 0, z);
      } else s.crosshair(tmp);
      ctx.npcs.gatherAt?.(tmp.x, tmp.y, tmp.z, 12);
      return `👀 onlookers walk over to ${t2(tmp, ctx)} and form a ring (15–30 m), filming and staring for ${C2.gather.stay} s`;
    }
    case 'count':
    case 'stats': {
      const st = s.stats();
      const pc = ctx.features.crowdbrush?.count(); // T2 hook (G05): + painted people
      return `🧍 people: ${st.static}/${st.budget ?? '?'} static (${st.sites} crowds) · ${st.dynamic} dynamic · ${st.fleeing} fleeing · ${st.filming} filming · ${st.cheering} cheering · ${st.gathering} gathering · density ${s.density.toFixed(1)}×${pc && pc.painted ? ` · ${pc.standing} painted standing (${pc.down} down)` : ''}`;
    }
    default:
      return 'error: people density <0.5..3> | panic [x z | place] [r R] | film [place] | cheer | wave | gather [here | place] | count';
  }
}
const t2 = (p: THREE.Vector3, ctx: GameContext) => `${Math.round(p.x + ctx.origin.offset.x)} ${Math.round(p.z + ctx.origin.offset.z)}`;

registerAgentCommand('people', (args, _raw, ctx) => people(args, ctx), 'people density <0.5..3> | panic [x z | place] [r R] | film [place] | cheer | wave | gather [here | place] | count · C04 crowds', { feature: NAME });
registerAgentState('people', () => (sys ? { ...sys.stats(), density: Math.round(sys.density * 10) / 10, shoved: sys.shoved, wave: sys.lastWave } : null));
