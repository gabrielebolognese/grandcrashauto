/**
 * T8-N01 · ATLAS FORM (owner T8): a fourth transformation beyond gold, blue and violet. Kestrel kneels, the street
 * cracks in a 60 m ring, a column of white-amber light punches through the clouds, and he grows to 80 m: every
 * footstep a small earthquake, every punch caves a facade, buses are shoes, jets are darts, ships are clubs, and the
 * Kaiju finally has someone to wrestle (grapple, tug, SUPLEX into the bay). The surprise: from 80 m up he can BLOW, a
 * hurricane gust that tumbles people down the street like leaves. 5 = grow / shrink · see docs/part4/T8-N01.md.
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlayable, registerSpawnable, type Handoff, type Playable } from '../../game/registry';
import type { HeroSystem } from '../hero/HeroSystem';
import type { AtlasSystem } from './AtlasSystem';
import './config';

const NAME = 'heroAtlas';

declare module '../../game/features' {
  interface FeatureMap {
    /** T8-N01 Atlas form (phase / k / ki / gale / wrestle …): F11 reads `gale.on / gale.k`. */
    heroAtlas: AtlasSystem;
  }
}
let sys: AtlasSystem | null = null;

registerFeature({
  name: NAME,
  ids: ['T8-N01'],
  slot: 'postCamera',
  // after the hero (−2) and his forms (−1.6): our camera override + body clip are written before the C01 upload (0)
  order: -1.55,
  load: 'firstUse', // T1 hook (Z12): the heavy code is its own chunk, fetched on first use / in idle time
  group: 'hero',
  module: async () => {
    const { AtlasSystem } = await import('./AtlasSystem');
    return {
      default: (ctx: GameContext) => {
        sys = new AtlasSystem(ctx);
        ctx.features.heroAtlas = sys;
        return sys;
      },
    };
  },
});

function heroSys(ctx: GameContext): HeroSystem | null {
  return (ctx.features.hero as HeroSystem | undefined) ?? null; // Z12: only H01 registers 'hero' (no runtime import of its chunk)
}

// Become ▸ Characters ▸ "Kestrel (Atlas form)": the hero, already grown where the camera is
let atlasPlayable: Playable | null = null;
registerPlayable({
  id: 'hero.atlas',
  name: 'Kestrel (Atlas form, 80 m)',
  icon: '⛰',
  group: 'Characters',
  mode: 'hero',
  feature: NAME,
  get: (ctx) => {
    const h = heroSys(ctx);
    if (!h || !sys) throw new Error('the hero / Atlas feature is off');
    if (atlasPlayable) return atlasPlayable;
    const hp = h.playable;
    const a = sys;
    atlasPlayable = {
      id: 'hero.atlas',
      mode: 'hero',
      enter: (ho: Handoff) => {
        // on the ground: a giant does not hover
        ho.agl = 0;
        ho.grounded = true;
        ho.velocity.set(0, 0, 0);
        hp.enter(ho);
        a.grow('instant');
      },
      exit: () => hp.exit(),
      place: (ho) => hp.place(ho),
      handoff: (out) => hp.handoff(out),
      get focus() {
        return hp.focus;
      },
      explode: () => (a.giant ? void a.stomp() : hp.explode?.()),
      reset: () => hp.reset?.(),
      interact: () => hp.interact?.() ?? false,
    };
    return atlasPlayable;
  },
});

// Spawn ▸ Wild ▸ "Kaiju vs Atlas": Brinehorn rises 600 m away and the hero grows facing it
const _v = new THREE.Vector3();
registerSpawnable({
  id: 'kaiju.atlas', name: 'Kaiju vs Atlas (Brinehorn 600 m away, you grow facing it)', icon: '🤼', group: 'Wild', feature: NAME, footprint: 300,
  cost: { bodies: 16, draws: 5 },
  spawn: (_at, ctx) => {
    const kj = ctx.features.kaiju;
    if (!kj?.spawnAt || !sys) return null;
    const h = heroSys(ctx);
    if (!h) return null;
    if (!h.active) ctx.commands.run('become hero');
    const s = h.state;
    const cam = ctx.engine.camera;
    cam.getWorldDirection(_v);
    _v.y = 0;
    if (_v.lengthSq() < 1e-4) _v.set(Math.sin(s.yaw), 0, Math.cos(s.yaw));
    _v.normalize();
    const base = h.active ? s.position : cam.position;
    const off = ctx.origin.offset;
    const k = kj.spawnAt(base.x + _v.x * 600 + off.x, base.z + _v.z * 600 + off.z);
    if (!k) return null;
    h.ctl.state.yaw = Math.atan2(_v.x, _v.z);
    h.ctl.state.pitch = 0.05;
    if (sys.phase === 'idle') sys.grow('cine');
    const a = sys;
    return {
      get alive() {
        return !k.disposed;
      },
      get position() {
        return k.disposed ? null : k.center;
      },
      despawn: () => {
        if (!k.disposed) kj.dismiss();
        void a;
      },
    };
  },
});

registerGodItem({ id: 'heroAtlas.toggle', tab: 'chaos', section: 'Hero', label: 'Atlas form (grow to 80 m / shrink)', icon: '⛰', feature: NAME, kind: 'button', onPress: () => sys?.toggle('cine'), command: 'hero atlas' });

registerCodex({
  id: 'T8-N01',
  title: 'Atlas form',
  pitch: 'Grow to 80 metres. Buses are shoes now. Stomp traffic into the air, punch facades in, throw ships, suplex the Kaiju into the bay, and blow the street clean with a hurricane breath.',
  category: 'Hero',
  feature: NAME,
  controls: {
    pc: '5 (or H) grow / shrink · WASD walk (Shift = giant stride 25 m/s) · Space hop 40 m (hold in the air = fly) · left mouse punch what you look at (nothing in reach: a ki shockwave cone) · right mouse hold = a 30 m wide Nova Beam · E grab / throw (ships, planes, buses, cars, people; facing the Kaiju = GRAPPLE, mash left mouse / E) · Q stomp · B hold = GALE breath · V blink 300 m · C chase ⇄ worm\'s-eye cam. Ki drains while giant (0 = you shrink); `drain: 0` in ?debug heroAtlas = forever',
    pad: 'D-pad ↑ past Violet = ATLAS (again = shrink) · RB punch · LB beam · B grab / throw / grapple · D-pad ← stomp · D-pad → blink · RT tap hop, hold standing = GALE breath (hold in the air = fly) · R3 camera',
    phone: 'POWER long-press → ATLAS petal (again = shrink) · FIRE punch · ⚡ beam · GRAB / THROW · BLINK · 🌬️ GALE (hold, only while giant: it takes the DOWN slot)',
  },
  actions: ['heroAtlas.toggle', 'heroAtlas.gale', 'hero.grab', 'hero.slam', 'hero.blink', 'weapon.fire'],
  tryIt: 'dusk; become hero; hero at downtown; wait 1; hero atlas on; wait 6; spawn kaiju.atlas; wait 10; hero atlas wrestle',
});

const DOC =
  'hero atlas [on|off] (grow to 80 m with the cinematic / shrink back; `hero atlas on instant` = no cinematic) · hero atlas stomp · hero atlas punch [<target words>] · ' +
  'hero atlas grab [nearest ship|plane|bus|car|person|kaiju] · hero atlas throw [<target words>] · hero atlas gale [seconds ≤ 6] · hero atlas wrestle (a Kaiju within 200 m: grapple, mash to suplex) · ' +
  'hero atlas suplex · hero atlas blink · hero atlas cam chase|worm · hero atlas ki N · hero atlas status';
registerAgentCommand('atlas', (args, raw, ctx) => (ctx.hero ? ctx.hero.command(['atlas', ...args], raw) : 'error: the hero feature is off'), DOC, { feature: NAME });

registerAgentState(NAME, () => (sys ? sys.agentState() : null));
