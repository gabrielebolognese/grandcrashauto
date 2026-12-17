/**
 * F16 · Sky spectacle (T7, moved from T3): the commands, agent state, god items and Codex entry of the env module's
 * sky shows (src/world/env/spectacle/: aurora curtains, shooting-star showers + bolides, solar / lunar eclipses,
 * rainbows + the glory, god rays, the great comet). The work happens in the env; this feature exposes it.
 */
import type { GameContext } from '../../game/contracts';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem } from '../../game/registry';
import type { AuroraMode, MeteorMode, Spectacle, TriMode } from '../../world/env/spectacle/Spectacle';

const NAME = 'spectacle';

let ctxRef: GameContext | null = null;

class SpectacleFeature implements FeatureSystem {
  readonly name = NAME;
  constructor(readonly ctx: GameContext) {
    ctxRef = ctx;
  }
  init(): void {}
}

registerFeature({ name: NAME, ids: ['F16'], slot: 'fx', create: (ctx) => new SpectacleFeature(ctx) });

function show(ctx: GameContext): Spectacle | null {
  return (ctx.env as unknown as { spectacle?: Spectacle | null }).spectacle ?? null;
}

const NO = 'error: the sky spectacle is not running';

registerAgentCommand(
  'aurora',
  (w, _r, ctx) => {
    const S = show(ctx);
    if (!S) return NO;
    const m = (w[0] ?? 'on') as AuroraMode;
    if (m !== 'on' && m !== 'storm' && m !== 'off' && m !== 'auto') return 'error: aurora on|storm|off|auto';
    S.aurora = m;
    const day = ctx.env.nightFactor < 0.4 ? ' (it is day: the curtains show at night — try `night`)' : '';
    return m === 'storm' ? `🌌 aurora STORM: green and magenta curtains over most of the sky, rippling fast${day}` : m === 'on' ? `🌌 aurora curtains ripple across the stars${day}` : m === 'off' ? '🌌 aurora off' : '🌌 aurora automatic (tundra nights)';
  },
  'aurora on|storm|off|auto — F16 aurora curtains at night (green with magenta hems; storm = 2.5× brighter, faster folds, ~70 % of the sky, a green tint on the land; auto = the tundra nights only)',
  { feature: NAME },
);

registerAgentCommand(
  'shootingstars',
  (w, _r, ctx) => {
    const S = show(ctx);
    if (!S) return NO;
    const a = w[0] ?? 'on';
    if (a === 'bolide' || a === 'fireball') {
      S.bolideNow();
      return '☄️ a bolide: a bright fireball breaks up, flashes and leaves a glowing train';
    }
    if (a === 'land' || a === 'impact') return S.landBolide() ? '☄️ a bolide that did not burn up: it lands 3–8 km away (F04 meteor)' : 'error: F04 meteors are not running';
    if (a !== 'on' && a !== 'intense' && a !== 'off') return 'error: shootingstars on|intense|off|bolide|land';
    S.meteorMode = a as MeteorMode;
    const day = ctx.env.nightFactor < 0.5 && a !== 'off' ? ' (they show at night — try `night`)' : '';
    return a === 'off' ? '✨ shooting stars off' : `✨ a meteor shower: ${a === 'intense' ? 90 : 30} shooting stars a minute from one radiant, a bolide 1 in 40${day}`;
  },
  'shootingstars on|intense|off|bolide|land (also: meteors intense, meteors sky on|off) — F16 a shooting-star shower at night: 30 / 90 streaks a minute from a fixed radiant, 1 in 40 a bolide (flash, fragments, a glowing train), 1 bolide in 100 lands (F04); bolide = one now; land = one that reaches the ground',
  { feature: NAME, aliases: ['starfall'] },
);

registerAgentCommand(
  'skyeclipse',
  (w, _r, ctx) => {
    const S = show(ctx);
    if (!S) return NO;
    let k = w[0] ?? 'solar';
    if (/^\d/.test(k)) {
      w = ['solar', ...w];
      k = 'solar';
    }
    if (k === 'stop' || k === 'off' || k === 'end') {
      S.stopEclipse();
      return '🌑 the eclipse ends';
    }
    if (k !== 'solar' && k !== 'lunar') return 'error: eclipse solar|lunar [seconds 30..300] | stop';
    const sec = parseFloat(w[1] ?? '');
    S.startEclipse(k, Number.isFinite(sec) ? sec : 90);
    const d = Math.max(30, Math.min(300, Number.isFinite(sec) ? sec : 90));
    return k === 'solar'
      ? `🌑 a total solar eclipse over ${d} s: the moon slides over the sun, the light goes strange, a dark wall sweeps the sky, ${Math.round(Math.max(6, Math.min(30, (12 * d) / 90)))} s of totality (corona, diamond ring), streetlights on at noon`
      : `🌕 a lunar eclipse over ${d} s: the moon turns copper-red, the moonlight with it`;
  },
  'skyeclipse solar|lunar [seconds 30..300] | stop (also: eclipse solar|lunar [s] | eclipse stop) — F16: solar = noon totality (the clock jumps to noon if the sun is low): the moon disc slides over the sun, the sky dims to a 360° sunset, the shadow sweeps the dome, corona + prominences, the diamond ring 1 s before / after; lunar = a copper blood moon (midnight)',
  { feature: NAME, aliases: ['totality'] },
);

function triCmd(key: 'rainbowMode' | 'raysMode', w: string[], ctx: GameContext, on: string, label: string): string {
  const S = show(ctx);
  if (!S) return NO;
  const a = w[0] ?? 'force';
  const m: TriMode | null = a === 'force' || a === 'on' ? 'force' : a === 'off' ? 'off' : a === 'auto' ? 'auto' : null;
  if (!m) return `error: ${label} force|auto|off`;
  S[key] = m;
  return m === 'force' ? on : m === 'off' ? `${label} off` : `${label} automatic`;
}

registerAgentCommand(
  'rainbow',
  (w, _r, ctx) => triCmd('rainbowMode', w, ctx, '🌈 a double rainbow opposite the sun (primary 42°, secondary 51°, the dark band between); from above ~400 m it closes into a full circle; above the clouds a glory rings your shadow', '🌈 rainbow'),
  'rainbow force|auto|off — F16: auto = after rain with the sun 0–42° up; force = now (day); a full circle from the air, a glory above the clouds',
  { feature: NAME },
);
registerAgentCommand(
  'godrays',
  (w, _r, ctx) => triCmd('raysMode', w, ctx, '☀️ god rays from the low sun through the gaps (High: a light-shaft pass; Medium: a ray fan in the sky; Low: none)', '☀️ god rays'),
  'godrays on|auto|off — F16 crepuscular rays from a low sun through broken clouds (High quality: post pass; Medium: sky fan)',
  { feature: NAME, aliases: ['rays'] },
);
registerAgentCommand(
  'comet',
  (w, _r, ctx) => {
    const S = show(ctx);
    if (!S) return NO;
    S.comet = (w[0] ?? 'on') !== 'off';
    return S.comet ? `☄️ the great comet hangs in the night sky: a curved dust tail and a straight blue ion tail${ctx.env.nightFactor < 0.3 ? ' (it shows at night — try `night`)' : ''}` : '☄️ the comet fades';
  },
  'comet on|off — F16 the great comet: a bright head, a curved white-yellow dust tail and a straight blue ion tail (25–40°), all night, drifting night to night',
  { feature: NAME },
);
registerAgentCommand(
  'spectacle',
  (w, _r, ctx) => {
    const S = show(ctx);
    if (!S) return NO;
    if (w[0] === 'off' || w[0] === 'clear') {
      S.aurora = 'auto';
      S.meteorMode = 'off';
      S.rainbowMode = 'auto';
      S.raysMode = 'auto';
      S.comet = false;
      S.stopEclipse();
      return '✨ every sky show back to automatic';
    }
    return JSON.stringify(S.status());
  },
  'spectacle [status | off] — F16 sky spectacle state {aurora, meteorsPerMin, eclipse {phase, coverage}, rainbow, rays, comet}; off = everything back to automatic',
  { feature: NAME },
);
registerAgentState('spectacle', (ctx) => show(ctx)?.status() ?? null);

// ─────────────────────────────── god menu, Codex ───────────────────────────────

const say = (text: string) => ctxRef?.events.emit('toast', { text: text.startsWith('error: ') ? text.slice(7) : text });
const run = (c: string) => {
  if (ctxRef) say(ctxRef.commands.exec(c));
};
const SECTION = 'Sky spectacle';

registerGodItem({
  id: 'spectacle.aurora',
  tab: 'time',
  section: SECTION,
  label: 'Aurora',
  icon: '🌌',
  feature: NAME,
  kind: 'choice',
  options: [
    { value: 'auto', label: 'Auto' },
    { value: 'on', label: 'On' },
    { value: 'storm', label: 'Storm' },
    { value: 'off', label: 'Off' },
  ],
  get: () => (ctxRef ? (show(ctxRef)?.aurora ?? 'auto') : 'auto'),
  set: (v) => run(`aurora ${String(v)}`),
  command: 'aurora storm',
});
registerGodItem({
  id: 'spectacle.meteors',
  tab: 'time',
  section: SECTION,
  label: 'Meteor shower',
  icon: '✨',
  feature: NAME,
  kind: 'choice',
  options: [
    { value: 'off', label: 'Off' },
    { value: 'on', label: 'On' },
    { value: 'intense', label: 'Intense' },
  ],
  get: () => (ctxRef ? (show(ctxRef)?.meteorMode ?? 'off') : 'off'),
  set: (v) => run(`shootingstars ${String(v)}`),
  command: 'shootingstars intense',
});
registerGodItem({ id: 'spectacle.eclipseSolar', tab: 'time', section: SECTION, label: 'Solar eclipse now', icon: '🌑', feature: NAME, kind: 'button', command: 'eclipse solar 90', onPress: () => run('skyeclipse solar 90') });
registerGodItem({ id: 'spectacle.eclipseLunar', tab: 'time', section: SECTION, label: 'Lunar eclipse now', icon: '🌕', feature: NAME, kind: 'button', command: 'eclipse lunar 90', onPress: () => run('skyeclipse lunar 90') });
registerGodItem({
  id: 'spectacle.rainbow',
  tab: 'time',
  section: SECTION,
  label: 'Rainbow',
  icon: '🌈',
  feature: NAME,
  kind: 'choice',
  options: [
    { value: 'auto', label: 'Auto' },
    { value: 'force', label: 'Force' },
    { value: 'off', label: 'Off' },
  ],
  get: () => (ctxRef ? (show(ctxRef)?.rainbowMode ?? 'auto') : 'auto'),
  set: (v) => run(`rainbow ${String(v)}`),
  command: 'rainbow force',
});
registerGodItem({
  id: 'spectacle.rays',
  tab: 'time',
  section: SECTION,
  label: 'God rays',
  icon: '☀️',
  feature: NAME,
  kind: 'choice',
  options: [
    { value: 'auto', label: 'Auto' },
    { value: 'force', label: 'On' },
    { value: 'off', label: 'Off' },
  ],
  get: () => (ctxRef ? (show(ctxRef)?.raysMode ?? 'auto') : 'auto'),
  set: (v) => run(`godrays ${String(v)}`),
  command: 'godrays on',
});
registerGodItem({
  id: 'spectacle.comet',
  tab: 'time',
  section: SECTION,
  label: 'Great comet',
  icon: '☄️',
  feature: NAME,
  kind: 'toggle',
  get: () => (ctxRef ? !!show(ctxRef)?.comet : false),
  set: (v) => run(`comet ${v ? 'on' : 'off'}`),
  command: 'comet on',
});

registerCodex({
  id: 'F16',
  title: 'Sky spectacle',
  pitch:
    'Aurora storms, falling stars, a noon eclipse, a full-circle rainbow. On tundra nights (and any night you ask) green aurora curtains with magenta hems ripple across the stars and tint the land. Meteor-shower nights streak the sky with dozens of shooting stars a minute from one radiant; now and then a bright fireball breaks up, lights the land and leaves a glowing train, and one in a hundred does not burn up: it lands. A solar eclipse slides the moon over the sun at noon: the light goes strange, a dark wall sweeps the sky, stars come out, the horizon glows like a 360° sunset, the corona flares and the diamond ring flashes; a lunar eclipse turns the moon copper-red. After rain a double rainbow stands opposite the sun, and from a plane it closes into a full circle; above the clouds a glory rings your shadow. Low sun through broken clouds throws god rays, and on some nights a great comet hangs over everything.',
  category: 'World',
  feature: NAME,
  controls: {
    pc: 'Automatic (aurora on tundra nights, rainbows after rain, god rays at low sun). Tab → Time & Weather → Sky spectacle: Aurora, Meteor shower, Solar / Lunar eclipse now, Rainbow, God rays, Great comet.',
    pad: 'GOD → Time & Weather → Sky spectacle.',
    phone: '☰ GOD → Time & Weather → Sky spectacle.',
  },
  tryIt: 'night; aurora storm; shootingstars intense; comet on',
});
