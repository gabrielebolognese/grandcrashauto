import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerBookmarkPart, registerCodex, registerGodItem, registerSpawnable } from '../../game/registry';
import { METEOR_DOC, METEORS_DOC, meteorCommand, meteorsCommand } from './commands';
import { MC, METEOR_SIZES, type MeteorSize } from './config';
import './events';
import { Meteors } from './Meteors';
import { groundAt } from './util';

/**
 * F04 · Meteorites (T4): call a rock from space onto anything, or let them rain. Tab → Spawn → Meteors (U repeats at
 * the crosshair), Tab → Chaos → Meteor shower. API: ctx.features.meteors (drop / shower / cancelAll) for F06 chaos,
 * E09 moonfall, F16 bolides, E08 apocalypse.
 */

let sys: Meteors | null = null;

registerFeature({
  name: 'meteors',
  ids: ['F04'],
  slot: 'fx',
  order: 2,
  create(ctx: GameContext) {
    sys = new Meteors(ctx);
    ctx.features.meteors = sys;
    return sys;
  },
});

// ── Spawn → Meteors (placed at the crosshair / map point; U repeats the last one) ──
const NAMES: Record<MeteorSize, string> = {
  small: 'Meteor: small (2 m)',
  big: 'Meteor: big (8 m)',
  giant: 'Meteor: giant (25 m)',
  extinction: 'Meteor: EXTINCTION (90 m)',
};
const ICONS: Record<MeteorSize, string> = { small: '☄️', big: '🌠', giant: '🪨', extinction: '🌋' };
for (const size of METEOR_SIZES) {
  registerSpawnable({
    id: `meteor.${size}`,
    name: NAMES[size],
    icon: ICONS[size],
    group: 'Meteors',
    feature: 'meteors',
    cost: { bodies: 0, draws: 3 },
    footprint: MC.sizes[size].crater,
    spawn(at, ctx) {
      const S = sys;
      if (!S) return null;
      const p = at.position.clone();
      if (at.how === 'sky') p.y = groundAt(ctx, p.x, p.z);
      const id = S.drop({ target: p, size, source: 'spawn' });
      if (!id) return null;
      return {
        get alive() {
          return !!S.positionOf(id);
        },
        get position() {
          return S.positionOf(id);
        },
        despawn() {
          S.cancel(id);
        },
      };
    },
  });
}

// ── Tab → Chaos → Meteors ──
registerGodItem({
  id: 'meteors.shower',
  tab: 'chaos',
  section: 'Meteors',
  label: 'Meteor shower',
  icon: '☄️',
  feature: 'meteors',
  kind: 'toggle',
  get: () => !!sys?.showerLooping,
  set: (v) => sys?.showerLoop(!!v),
  command: 'meteors shower loop',
});
registerGodItem({
  id: 'meteors.count',
  tab: 'chaos',
  section: 'Meteors',
  label: `Meteors per ${MC.shower.seconds} s`,
  icon: '🌠',
  feature: 'meteors',
  kind: 'slider',
  min: 4,
  max: 120,
  step: 1,
  get: () => MC.shower.count,
  set: (v) => sys?.setShowerParams({ count: Number(v) }),
  command: 'meteors shower loop count 40',
});
registerGodItem({
  id: 'meteors.radius',
  tab: 'chaos',
  section: 'Meteors',
  label: 'Shower radius (m)',
  icon: '⭕',
  feature: 'meteors',
  kind: 'slider',
  min: 200,
  max: 8000,
  step: 100,
  get: () => MC.shower.radius,
  set: (v) => sys?.setShowerParams({ radius: Number(v) }),
  command: 'meteors shower loop radius 2000',
});
registerGodItem({
  id: 'meteors.extinction',
  tab: 'chaos',
  section: 'Meteors',
  label: 'Extinction event (3 km ahead)',
  icon: '🌋',
  feature: 'meteors',
  kind: 'button',
  onPress: () => {
    const ctx = sys?.ctx;
    if (ctx && sys) ctx.events.emit('toast', { text: meteorCommand(sys, ['extinction', 'ahead', '3000'], ctx).startsWith('error') ? 'No meteor slot free' : '🌋 Extinction-class meteor incoming: 10 s', ms: 2200 });
  },
  command: 'meteor extinction ahead 3000',
});
registerGodItem({
  id: 'meteors.hunt',
  tab: 'chaos',
  section: 'Meteors',
  label: 'Meteor hunting me (outrun it!)',
  icon: '🎯',
  feature: 'meteors',
  kind: 'button',
  onPress: () => {
    const ctx = sys?.ctx;
    if (!ctx || !sys) return;
    const r = meteorCommand(sys, ['big', 'on', 'me'], ctx);
    ctx.events.emit('toast', { text: r.startsWith('error') ? 'No meteor slot free' : '🎯 A meteor is hunting you: swerve late! (red ring = impact)', ms: 2400 });
  },
  command: 'meteor big on me',
});
registerGodItem({
  id: 'meteors.winter',
  tab: 'chaos',
  section: 'Meteors',
  label: 'Impact winter (ash sky, 60 s)',
  icon: '🌫️',
  feature: 'meteors',
  kind: 'button',
  onPress: () => {
    const ctx = sys?.ctx;
    if (!ctx || !sys) return;
    sys.winter(60);
    ctx.events.emit('toast', { text: '🌫️ Impact winter: the sky closes, ash falls for a minute', ms: 2200 });
  },
  command: 'meteors winter 60',
});
registerGodItem({
  id: 'meteors.cancel',
  tab: 'chaos',
  section: 'Meteors',
  label: 'Clear the sky (cancel meteors)',
  icon: '🧹',
  feature: 'meteors',
  kind: 'button',
  onPress: () => sys?.cancelAll(),
  command: 'meteors cancel',
});

// ── video maker ──
registerAgentCommand('meteor', (w, _raw, ctx) => meteorCommand(sys, w, ctx), METEOR_DOC, { feature: 'meteors' });
registerAgentCommand('meteors', (w, _raw, ctx) => meteorsCommand(sys, w, ctx), METEORS_DOC, { feature: 'meteors' });
registerAgentState('meteors', () => sys?.status() ?? null);
registerBookmarkPart('meteors', () => (sys?.showerLooping ? `meteors shower loop count ${MC.shower.count} radius ${MC.shower.radius}` : ''));

registerCodex({
  id: 'F04',
  title: 'Meteorites',
  pitch: 'Call a rock from space on anything, or let them rain.',
  category: 'Disasters',
  feature: 'meteors',
  controls: {
    pc: 'Tab → Spawn → Meteors → small / big / giant / EXTINCTION, placed at the crosshair (or a map point); U repeats it. Tab → Chaos → Meteors: Meteor shower toggle (count, radius sliders), Extinction event (the rock becomes the sun, then an impact winter ashes the sky), Impact winter, Clear the sky. R cancels the rocks in the sky.',
    pad: 'GOD → Spawn → Meteors → pick a size, FIRE confirms the crosshair point; MAP → pick a point → Meteor. GOD → Chaos → Meteor shower.',
    phone: '☰ GOD → Spawn → Meteors → pick a size, then tap the screen or a map point. Shower: ☰ → Chaos → Meteor shower.',
  },
  tryIt: 'sunset; weather clear; teleport concert; wait 2; director on; meteor giant ahead 500 from s in 9',
});

