import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerBookmarkPart, registerCodex, registerGodItem, registerSpawnable } from '../../game/registry';
import { ballAhead, installLightningCommands } from './commands';
import { LC } from './config';
import { Lightning } from './Lightning';

/**
 * F05 · Lightning strikes (T4): lightning that hunts around YOU in any weather, x-rayed crowds flung limp, fried
 * cars, burning trees, ball lightning, chains, the lightning rod, the hero charging up. Built on E03's strike core
 * (src/features/stormstrike): every bolt goes through ctx.features.stormstrike.strike().
 */

let instance: Lightning | null = null;

registerFeature({
  name: 'lightning',
  ids: ['F05'],
  slot: 'fx',
  order: 1, // after stormstrike (E03) in the fx slot
  create(ctx: GameContext) {
    instance = new Lightning(ctx);
    ctx.features.lightning = instance;
    return instance;
  },
});

installLightningCommands(() => instance);

registerGodItem({
  id: 'lightning.around',
  tab: 'chaos',
  section: 'Lightning',
  label: 'Lightning around me',
  icon: '⚡',
  feature: 'lightning',
  kind: 'toggle',
  get: () => !!instance?.around,
  set: (v) => {
    if (instance) instance.around = !!v;
  },
  command: 'lightning around on rate 12',
});

registerGodItem({
  id: 'lightning.rate',
  tab: 'chaos',
  section: 'Lightning',
  label: 'Strikes per minute',
  icon: '🌩️',
  feature: 'lightning',
  kind: 'slider',
  min: LC.rateMin,
  max: LC.rateMax,
  step: 1,
  get: () => LC.aroundRate,
  set: (v) => {
    if (instance) instance.aroundRate = Number(v);
  },
  command: 'lightning around rate 20',
});

registerGodItem({
  id: 'lightning.ball',
  tab: 'chaos',
  section: 'Lightning',
  label: 'Ball lightning',
  icon: '🔵',
  feature: 'lightning',
  kind: 'button',
  onPress: () => {
    const ctx = instance?.ctx;
    if (instance && ctx && !ballAhead(instance, ctx, 30)) ctx.events.emit('toast', { text: 'Ball lightning is off on low quality', ms: 1400 });
  },
  command: 'lightning ball ahead 30',
});

registerGodItem({
  id: 'lightning.burst',
  tab: 'chaos',
  section: 'Lightning',
  label: 'Lightning burst (5 bolts)',
  icon: '🌪️',
  feature: 'lightning',
  kind: 'button',
  onPress: () => instance?.burst(5, 10),
  command: 'lightning burst 5',
});

registerSpawnable({
  id: 'lightning.ball',
  name: 'Ball lightning',
  icon: '🔵',
  group: 'Disasters',
  feature: 'lightning',
  cost: { draws: 0 },
  footprint: 4,
  spawn(at) {
    const L = instance;
    const orb = L?.balls?.spawn(at.position, null) ?? null;
    if (!L || !orb) return null;
    return {
      get alive() {
        return orb.active;
      },
      get position() {
        return orb.active ? orb.pos : null;
      },
      despawn() {
        L.balls.fizzle(orb);
      },
    };
  },
});

registerCodex({
  id: 'F05',
  title: 'Lightning strikes',
  pitch: 'Bolts that hunt around you: crowds, cars, trees, your plane.',
  category: 'Disasters',
  feature: 'lightning',
  controls: {
    pc: 'Storms strike on their own. Tab → Chaos → Lightning: "Lightning around me" (any weather, strikes/min slider), Ball lightning, Lightning burst. Tab → Spawn → Lightning bolt strikes the crosshair (U repeats); Spawn → Ball lightning.',
    pad: 'GOD → Chaos → Lightning (around me, ball, burst) · GOD → Spawn → Lightning bolt / Ball lightning, FIRE places it at the crosshair.',
    phone: '☰ GOD → Chaos → Lightning (toggle, ball, burst) · ☰ → Spawn → Lightning bolt or Ball lightning, then tap the screen.',
  },
  tryIt: 'night; weather storm; teleport concert; wait 3; lightning around on rate 12; lightning strike crowd',
});

registerBookmarkPart('lightning', () => {
  if (!instance?.around) return '';
  return `lightning around on rate ${LC.aroundRate}`;
});
