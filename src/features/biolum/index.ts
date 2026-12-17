/**
 * F18 · Bioluminescent seas (T7, moved from T3): the commands, agent state, god items and Codex entry of the env
 * module's glowing water (src/world/env/biolum.ts + the ocean shader's emission). The work happens in the env.
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem } from '../../game/registry';
import type { Biolum } from '../../world/env/biolum';

const NAME = 'biolum';

let ctxRef: GameContext | null = null;

class BiolumFeature implements FeatureSystem {
  readonly name = NAME;
  constructor(readonly ctx: GameContext) {
    ctxRef = ctx;
  }
  init(): void {}
}

registerFeature({ name: NAME, ids: ['F18'], slot: 'fx', create: (ctx) => new BiolumFeature(ctx) });

function bio(ctx: GameContext): Biolum | null {
  return (ctx.env as unknown as { biolum?: Biolum | null }).biolum ?? null;
}

function status(ctx: GameContext): Record<string, unknown> | null {
  const B = bio(ctx);
  if (!B) return null;
  return {
    mode: B.mode === 2 ? 'always' : B.mode === 1 ? 'auto' : 'off',
    active: B.stats.intensity > 0.05,
    intensity: Math.round(B.stats.intensity * 100) / 100,
    stamps: B.stats.stamps,
    rings: B.stats.rings,
    schools: B.schoolsOn,
    leviathan: B.leviathanOn,
    color: B.color ? `#${B.color.getHexString()}` : 'default',
  };
}

const DOC =
  'biolum [status | on | off | auto | color <#hex|cyan|neon|pink|green> | leviathan | splash] — F18 bioluminescent seas: on = every sea and lake glows where disturbed at night (wakes, splashes, crash rings, rain sparkle, fish schools); auto = 35 % of the seas of rings 1–3 and every Neon Realm lake; color = the glow colour; leviathan = a 60 m glowing whale shape glides under the surface near you now (deep water); splash = a test splash + ring 40 m ahead';

function cmd(args: string[], _raw: string, ctx: GameContext): string {
  const B = bio(ctx);
  if (!B) return 'error: the bioluminescence is not running';
  const sub = args[0] ?? 'status';
  if (sub === 'status' || sub === 'info') return JSON.stringify(status(ctx));
  const day = ctx.env.nightFactor < 0.4 ? ' (it glows at night — try `night`)' : '';
  if (sub === 'on' || sub === 'always') {
    B.mode = 2;
    return `🌊✨ every sea and lake glows where it is disturbed: skim it, splash it, crash into it${day}`;
  }
  if (sub === 'off') {
    B.mode = 0;
    return '🌊 bioluminescence off';
  }
  if (sub === 'auto') {
    B.mode = 1;
    return '🌊 bioluminescence automatic (some seas at night, every Neon Realm lake)';
  }
  if (sub === 'color' || sub === 'colour') {
    const c = args[1] ?? 'cyan';
    if (c === 'neon' || c === 'default' || c === 'auto') {
      B.color = null;
      return '🌊 glow colour: default (cyan-blue; Neon Realm lakes in their district colours)';
    }
    const named: Record<string, number> = { cyan: 0x3fe0ff, blue: 0x3f8cff, pink: 0xff3fb0, green: 0x7dff3f, toxic: 0x7dff3f, violet: 0xa060ff, gold: 0xffd040 };
    try {
      B.color = new THREE.Color(named[c] ?? c);
    } catch {
      return `error: biolum color <#hex|${Object.keys(named).join('|')}|neon>`;
    }
    return `🌊 glow colour #${B.color.getHexString()}`;
  }
  if (sub === 'leviathan' || sub === 'whale') {
    if (B.mode === 0) B.mode = 2;
    return B.spawnLeviathan(true) ? `🐋 a 60 m glowing shape glides under the surface near you${day}` : 'error: no deep water near you (go over the sea or a big lake)';
  }
  if (sub === 'splash' || sub === 'ring') {
    const cam = ctx.engine.camera;
    const fwd = cam.getWorldDirection(new THREE.Vector3());
    const p = cam.position.clone().addScaledVector(fwd.setY(0).normalize(), 40);
    p.y = 0;
    B.splash(p, 12, 1, true);
    B.ring(p.x, p.z, 3, 25, 1);
    return `🌊✨ splash 40 m ahead${day}`;
  }
  return `error: biolum ${sub}? (${DOC})`;
}

registerAgentCommand('biolum', cmd, DOC, { feature: NAME, aliases: ['bioluminescence'] });
registerAgentState('biolum', (ctx) => status(ctx));

const say = (text: string) => ctxRef?.events.emit('toast', { text: text.startsWith('error: ') ? text.slice(7) : text });
const run = (c: string) => {
  if (ctxRef) say(ctxRef.commands.exec(c));
};

registerGodItem({
  id: 'biolum.mode',
  tab: 'world',
  section: 'Bioluminescence',
  label: 'Glowing seas',
  icon: '🌊',
  feature: NAME,
  kind: 'choice',
  options: [
    { value: 'auto', label: 'Auto' },
    { value: 'on', label: 'Always' },
    { value: 'off', label: 'Off' },
  ],
  get: () => {
    const m = ctxRef ? bio(ctxRef)?.mode : 1;
    return m === 2 ? 'on' : m === 0 ? 'off' : 'auto';
  },
  set: (v) => run(`biolum ${String(v)}`),
  command: 'biolum on',
});
registerGodItem({
  id: 'biolum.color',
  tab: 'world',
  section: 'Bioluminescence',
  label: 'Glow colour',
  icon: '🎨',
  feature: NAME,
  kind: 'choice',
  options: [
    { value: 'neon', label: 'Default' },
    { value: 'cyan', label: 'Cyan' },
    { value: 'pink', label: 'Pink' },
    { value: 'green', label: 'Toxic green' },
    { value: 'violet', label: 'Violet' },
  ],
  get: () => 'neon',
  set: (v) => run(`biolum color ${String(v)}`),
  command: 'biolum color pink',
});
registerGodItem({ id: 'biolum.leviathan', tab: 'world', section: 'Bioluminescence', label: 'Summon the leviathan', icon: '🐋', feature: NAME, kind: 'button', command: 'biolum leviathan', onPress: () => run('biolum leviathan') });

registerCodex({
  id: 'F18',
  title: 'Bioluminescent seas',
  pitch:
    'At night, everything that touches the water draws with light. Some seas come alive after dark: every breaking wave lights up electric blue along its crest, the shoreline glows where the surf runs up the sand, and anything that touches the water draws with light: a plane skimming the surface leaves a glowing wake, a car driven off the pier explodes into a blue burst, an explosion in the water throws a ring of light across the bay, rain makes the whole sea sparkle. Schools of glowing fish dart away from you. Sometimes a shape 60 m long, outlined in soft light, glides slowly under your plane. In the Neon Realm the lakes do the same in their district colours.',
  category: 'World',
  feature: NAME,
  controls: {
    pc: 'Automatic at night on bioluminescent seas (and every Neon Realm lake). Tab → World → Bioluminescence: Glowing seas auto / always / off, Glow colour, Summon the leviathan.',
    pad: 'Automatic; GOD → World → Bioluminescence.',
    phone: 'Automatic; ☰ GOD → World → Bioluminescence.',
  },
  tryIt: 'night; biolum on; fly prop agl 25; wait 3; biolum leviathan',
});
