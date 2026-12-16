import type { GameContext } from '../../game/contracts';
import { LIGHTNING_DOC, lightningStateExt, runLightning } from './commands';
import './config';
import { StormStrike, type StormStrikeApi } from './StormStrike';
import { registerFeature } from '../../game/features';
import {
  registerAgentCommand, registerAgentState, registerBookmarkPart, registerCodex, registerGodItem, registerSpawnable,
} from '../../game/registry';

/**
 * E03 · Lightning vs planes — the shared strike core (BoltPool, targeting, plane part damage, storm scheduler).
 * ctx.features.stormstrike = StormStrikeApi (F05 lightning around you, E01 ash lightning, E08 apocalypse, B25 realm).
 */

let instance: StormStrike | null = null;

registerFeature({
  name: 'stormstrike',
  ids: ['E03'],
  slot: 'fx',
  create(ctx: GameContext) {
    instance = new StormStrike(ctx);
    ctx.features.stormstrike = instance as StormStrikeApi; // Game sets it too; early for features created after us
    return instance;
  },
});

registerSpawnable({
  id: 'lightning.bolt',
  name: 'Lightning bolt',
  icon: '⚡',
  group: 'Disasters',
  feature: 'stormstrike',
  cost: { draws: 0 },
  spawn(at) {
    const S = instance;
    if (!S) return null;
    const ok = S.strike({ to: at.position, source: 'spawn' });
    const pos = at.position.clone();
    let alive = ok;
    window.setTimeout(() => (alive = false), 900);
    return {
      get alive() {
        return alive;
      },
      get position() {
        return alive ? pos : null;
      },
      despawn() {
        alive = false;
      },
    };
  },
});

registerGodItem({
  id: 'stormstrike.magnet',
  tab: 'chaos',
  section: 'Lightning',
  label: 'Lightning magnet',
  icon: '🧲',
  feature: 'stormstrike',
  kind: 'toggle',
  get: () => !!instance?.magnet,
  set: (v) => {
    if (!instance) return;
    instance.magnet = !!v;
    instance.magnetLeft = Infinity;
  },
  command: 'lightning magnet on',
});

registerGodItem({
  id: 'stormstrike.rate',
  tab: 'chaos',
  section: 'Lightning',
  label: 'Storm lightning rate',
  icon: '⚡',
  feature: 'stormstrike',
  kind: 'slider',
  min: 0.2,
  max: 5,
  step: 0.1,
  get: () => instance?.rate ?? 1,
  set: (v) => {
    if (instance) instance.rate = Number(v);
  },
  command: 'lightning rate 2',
});

registerCodex({
  id: 'E03',
  title: 'Storm lightning',
  pitch: 'Fly into the storm. Every bolt takes a piece of your plane.',
  category: 'Disasters',
  feature: 'stormstrike',
  controls: {
    pc: 'Fly or drive into a storm (Tab → Time & Weather → Storm). Tab → Spawn → Lightning bolt strikes the crosshair, U repeats it. Tab → Chaos → Lightning magnet makes you the target.',
    pad: 'GOD → Spawn → Lightning bolt · GOD → Chaos → Lightning magnet.',
    phone: '☰ GOD → Spawn → Lightning bolt (the repeat chip strikes again) · ☰ → Chaos → Lightning magnet.',
  },
  tryIt: 'weather storm; fly airliner agl 1500 speed 150; wait 1; alt 1500; lightning magnet on 30',
});

registerAgentCommand('lightning', (args, _raw, ctx) => (instance ? runLightning(instance, args, ctx) : 'error: lightning not ready'), LIGHTNING_DOC, { feature: 'stormstrike' });
registerAgentState('lightning', () => (instance ? { ...instance.status(), ...(lightningStateExt() ?? {}) } : null));
registerBookmarkPart('stormstrike', () => {
  if (!instance) return '';
  const lines: string[] = [];
  if (instance.magnet) lines.push('lightning magnet on');
  if (instance.rate !== 1) lines.push(`lightning rate ${instance.rate}`);
  return lines.join('; ');
});

