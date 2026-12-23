/**
 * H01 · KESTREL, the ki hero (owner T8). An original anime-style martial artist you can become anytime (god menu
 * Become → Characters, `become hero`, the `hero` command): walk, jump, hold Space to launch into the sky, fly toward
 * where you look, boost, double-tap boost to dash past the sound barrier (vapour cone + boom), punch cars down the
 * street, smash through towers, dive into superhero landings (crater, cars flipped in a ring, the crowd ragdolled).
 * H02–H10 plug in through `ctx.hero.addPower()` from their own `src/features/hero-*` folders. See docs/part4/H01.md.
 */
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerBookmarkPart, registerCodex, registerPlayable } from '../../game/registry';
import { HERO_DOC } from './doc';
import type { HeroSystem } from './HeroSystem';
import './types';

const NAME = 'hero';
let sys: HeroSystem | null = null;
let status: typeof import('./agent').heroStatus | null = null; // comes with the chunk

registerFeature({
  name: NAME,
  ids: ['H01'],
  slot: 'postCamera',
  // before the C01 pool (order 0) and the ragdolls (−1): the body's matrix + the camera are written before the upload
  order: -2,
  load: 'firstUse', // T1 hook (Z12): Kestrel and his 13 power packs (hero-*) are their own chunks, loaded together
  group: 'hero',
  module: async () => {
    const [{ HeroSystem }, { heroStatus }] = await Promise.all([import('./HeroSystem'), import('./agent')]);
    status = heroStatus;
    return {
      default: (ctx: GameContext) => {
        sys = new HeroSystem(ctx);
        return sys;
      },
    };
  },
});

registerPlayable({
  id: 'hero',
  name: 'Kestrel, the ki hero',
  icon: '⚡',
  group: 'Characters',
  mode: 'hero',
  feature: NAME,
  air: true,
  get: () => {
    if (!sys) throw new Error('the hero feature is off');
    return sys.playable;
  },
});

registerCodex({
  id: 'H01',
  title: 'Kestrel, the ki hero',
  pitch: 'Fly faster than sound, punch cars down the street, land like a meteor: every landing leaves a real crater with a rim you can jump a car off, molten past Mach 1.3 or in Violet.',
  category: 'Hero',
  feature: NAME,
  controls: {
    pc: 'WASD move (flying: toward where you look) · mouse look (click to lock) · Space jump, hold = take off · Ctrl down / land · Shift boost, double-tap = dash · left mouse / J punch (lunges to what is near, a ki shot at what is far) · E or Q slam · V blink · 1/2/3 forms · G puppet a plane · X ki burst · F get in your car, or take a ship\'s helm (near her, or aim at one: he swoops to her bridge; F at the helm = leap off) · C camera',
    pad: 'Left stick move · right stick look · RT up · LT down · A boost (double-tap dash) · RB / FIRE punch · B or D-pad ← slam · D-pad → blink · D-pad ↑ next form · L3 puppet · Y ki burst · INTERACT (F) take a ship\'s helm · R3 camera',
    phone: 'Left stick move (flying: toward the camera) · drag to look · FIRE punch · ▲ UP / ▼ DOWN hold · BOOST (double-tap = dash) · SLAM · BLINK · POWER (tap next form, long-press = the forms radial + puppet) · 💥 ki burst · ⚓ TAKE THE HELM / FLY TO HER HELM near or aiming at a ship',
  },
  actions: ['hero.grab', 'hero.slam', 'hero.blink', 'hero.form1', 'hero.form2', 'hero.form3', 'hero.formNext', 'hero.puppet', 'weapon.fire'],
  tryIt: 'hero at downtown agl 600; wait 2; hero look park',
});

// ASK-T2-mxrcnaro: on foot and as Kestrel on T2-N14's pocket planets (walker / hero / ragdolls take the radial up)
registerCodex({
  id: 'H01-planets',
  title: 'Walk around a tiny planet',
  pitch: 'On a pocket planet you can step out and walk all the way round it, or take off as Kestrel and fly over its curved horizon: up is always away from the core, on Twin\'s moon you bound like an astronaut, and a ragdoll tumbles back down to the sphere wherever it was thrown.',
  category: 'Hero',
  feature: NAME,
  controls: {
    pc: 'On a planet: Tab → Become → On foot / Kestrel · WASD walk around the sphere · Space jump (Kestrel: hold = take off) · Ctrl land · the camera keeps the planet under your feet',
    pad: 'On a planet: GOD → Become → On foot / Kestrel · left stick walk · A jump (Kestrel: RT up, LT down)',
    phone: 'On a planet: ☰ GOD → Become → On foot / Kestrel · stick walk · JUMP (Kestrel: ▲ UP / ▼ DOWN)',
  },
  tryIt: 'planet twin; wait 6; become hero',
});

registerAgentCommand('hero', (args, raw, ctx) => (sys ? sys.command(args, raw) : ctx.hero ? ctx.hero.command(args, raw) : 'error: the hero feature is off'), HERO_DOC, { feature: NAME, aliases: ['kestrel'] });

registerAgentState(NAME, () => (sys && status ? status(sys) : null));

// G14 bookmarks: a hero moment comes back as the hero at the same place and height
registerBookmarkPart(NAME, (ctx) => {
  if (!sys?.active) return '';
  const s = sys.ctl.state;
  const off = ctx.origin.offset;
  const ax = Math.round(s.position.x + off.x), az = Math.round(s.position.z + off.z);
  return `hero at ${ax} ${az}${s.agl > 1 ? ` agl ${Math.round(s.agl)}` : ''}${s.form !== 'base' ? `; hero form ${s.form} quiet` : ''}`;
});
