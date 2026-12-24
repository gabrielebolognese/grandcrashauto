/**
 * G09 · Physics sliders (T2). A God-menu page (World → Physics) of big friendly sliders that change how the whole
 * world behaves, live: gravity from the Moon to 3 g, time, explosion power, ragdoll floppiness, debris lifetime, chaos
 * rate, bounce. One-tap presets (Moon, Blockbuster, Glass City, Feather World, Heavy Metal, Rubber World) ease in over
 * 0.6 s; a top-bar chip says the world is not normal; gravity zones drop a 150 m bubble of Moon / zero / reversed /
 * crushing gravity where the crosshair points. Values persist (ctx.save) until "Reset to Earth".
 * See docs/part4/G09.md, PhysicsSliders.ts (owner), knobs.ts (config writes), Tuner.ts (live bounce / drag),
 * Zones.ts (gravity zones), items.ts (God menu), agent.ts (commands).
 */
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentState, registerBookmarkPart, registerCodex } from '../../game/registry';
import { registerPhysicsCommands } from './agent';
import './config';
import { registerPhysicsItems } from './items';
import { PhysicsSliders } from './PhysicsSliders';
import { EARTH, sameValues, SLIDER_KEYS } from './presets';
import './types';

const NAME = 'physicsSliders';

declare module '../../game/features' {
  interface FeatureMap {
    physicsSliders: PhysicsSliders;
  }
}

let sys: PhysicsSliders | null = null;
let gctx: GameContext | null = null;

registerFeature({
  name: NAME,
  ids: ['G09'],
  slot: 'preVehicle',
  create: (ctx) => {
    gctx = ctx;
    sys = new PhysicsSliders(ctx);
    ctx.physicsSliders = sys;
    return sys;
  },
});

registerPhysicsItems(() => sys, () => gctx);
registerPhysicsCommands(() => sys, () => gctx);

registerCodex({
  id: 'G09',
  title: 'Physics sliders',
  pitch: 'Change gravity, time, explosion power and bounce for the whole world, or drop a gravity zone.',
  category: 'God mode',
  feature: NAME,
  controls: {
    pc: 'Tab → World → Physics · drag a slider (arrows nudge the focused one) · click a preset chip · Gravity zone at the crosshair (×0.17 · ×0 · ×−0.1 · ×3) · Reset to Earth · the top-bar chip opens the page (hold it = back to Earth)',
    pad: 'GOD → World → Physics · D-pad ↑/↓ pick a slider, ←/→ adjust (hold = fast) · A on a preset chip or a zone chip',
    phone: '☰ GOD → World → Physics · full-width sliders, preset chips in a row · the top-bar chip (🌙 0.17 g) opens the page, long-press it = back to Earth',
  },
  tryIt: 'physics preset moon; car; teleport jump roll; wait 1; turbo 3; gas 5; wait 6; barrel left',
  caption: { pc: 'Moon gravity: floor it off the ramp', pad: 'Moon gravity: floor it off the ramp', phone: 'Moon gravity: floor it off the ramp' },
  icon: '🌙',
});

registerAgentState(NAME, () => (sys ? sys.json() : { off: true }));

// G14: a bookmarked moment keeps its physics (one line; Earth bookmarks reset a Moon session back to Earth)
registerBookmarkPart(NAME, () => {
  const s = sys;
  if (!s) return '';
  const v = s.goal;
  if (s.presetId !== 'earth' && !s.tweaked) return `physics preset ${s.presetId} now quiet`;
  if (s.presetId === 'earth' && sameValues(v, EARTH)) return 'physics preset earth now quiet';
  const pairs = SLIDER_KEYS.map((k) => `${k} ${Math.round(v[k] * 1000) / 1000}`).join(' ');
  return `${s.presetId !== 'earth' ? `physics preset ${s.presetId} now quiet; ` : ''}physics set ${pairs} now quiet`;
});
