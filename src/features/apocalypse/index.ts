/**
 * E08 · APOCALYPSE BUTTON (T4). One red button: God → Chaos → ☢ APOCALYPSE (hold 2 s), then 130 s of
 * scripted end of the world: red sky + black sun, quakes + walking lightning, meteor showers, tornadoes, falling
 * planes, eruptions, gas mains, three nukes on the horizon, a tsunami, tower collapses, then the finale (moonfall /
 * the sky cracks / silence) and the ash of the aftermath. Codex entry "Apocalypse". Video maker: `apocalypse …`,
 * `gca.json().features.apocalypse`. The runner is Apocalypse.ts, the sky omens Omen.ts, titles Titles.ts.
 */
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem } from '../../game/registry';
import { registerMapAction } from '../../ui/map/actions';
import { ApocalypseSystem, type StartOpts } from './Apocalypse';
import { AC, FINALES, type Finale } from './config';

const NAME = 'apocalypse';

declare module '../../game/features' {
  interface FeatureMap {
    apocalypse: ApocalypseSystem;
  }
}

let sys: ApocalypseSystem | null = null;
/** God-menu choices (session). */
let godLevel = 2;
let godFinale: Finale = 'moonfall';
let godTitles = true;

registerFeature({
  name: NAME,
  ids: ['E08'],
  slot: 'postCamera',
  create: (ctx: GameContext) => (sys = new ApocalypseSystem(ctx)),
});

const DOC =
  'apocalypse start [level 1|2|3] [finale moonfall|skycrack|quiet] [at X Z] [titles on|off] · apocalypse arm [same words] (on-screen 3 s countdown + CANCEL, then start) · apocalypse stop · apocalypse skip <act 1..5> · ' +
  'apocalypse status — a 130 s scripted end of the world (game time) centred on you or on ABSOLUTE X Z: act 0 omen (red sky, black sun, ' +
  'air-raid sirens) → 1 tremors (quake, lightning walking across the city, first meteors) → 2 the sky falls (meteor shower, 2 tornadoes, ' +
  'sky planes hit, nearest volcanoes erupt, gas mains) → 3 fire (3 nukes 6–12 km away in front of the camera, a tsunami from the nearest deep ' +
  'sea, tower collapses) → 4 finale (moonfall: the moon cracks and a piece lands 15–25 km away; skycrack: a seam opens across the sky and ' +
  'shards rain down; quiet) → aftermath (impact winter, fires) → end. Levels scale the counts ×0.6 / ×1 / ×1.6; a spectacle budget ' +
  '(phone 6 / medium 10 / high 16) delays, halves or drops events. Missing features are listed in status.skipped.';

function parseStart(w: string[]): StartOpts | string {
  const o: StartOpts = {};
  for (let i = 0; i < w.length; i++) {
    const a = w[i];
    if (a === 'level' || a === 'lvl') {
      o.level = Number(w[++i]);
      if (!(o.level >= 1 && o.level <= 3)) return 'error: level 1, 2 or 3';
    } else if (/^[123]$/.test(a)) o.level = Number(a);
    else if (a === 'finale') {
      const f = w[++i] as Finale;
      if (!FINALES.includes(f)) return `error: finale ${FINALES.join(' | ')}`;
      o.finale = f;
    } else if ((FINALES as readonly string[]).includes(a)) o.finale = a as Finale;
    else if (a === 'at') {
      const x = Number(w[++i]);
      const z = Number(w[++i]);
      if (!Number.isFinite(x) || !Number.isFinite(z)) return 'error: at <x> <z> (ABSOLUTE metres)';
      o.ax = x;
      o.az = z;
    } else if (a === 'titles') {
      const v = w[i + 1];
      if (v === 'on' || v === 'off') {
        o.titles = v === 'on';
        i++;
      } else o.titles = true;
    } else if (a === 'here' || a === 'me') continue;
    else return `error: unknown word "${a}" (${DOC.split(' — ')[0]})`;
  }
  return o;
}

registerAgentCommand(
  NAME,
  (w) => {
    const S = sys;
    if (!S) return 'error: apocalypse feature not loaded';
    const verb = w[0] ?? 'status';
    switch (verb) {
      case 'start':
      case 'go':
      case 'begin': {
        const o = parseStart(w.slice(1));
        if (typeof o === 'string') return o;
        return S.start(o);
      }
      case 'arm':
      case 'countdown': {
        const o = parseStart(w.slice(1));
        if (typeof o === 'string') return o;
        return S.arm(o);
      }
      case 'stop':
      case 'end':
      case 'cancel':
        if (S.cancelCountdown()) return 'countdown cancelled';
        return S.stop();
      case 'skip': {
        const n = Number(w[1] === 'act' ? w[2] : w[1]);
        if (!Number.isFinite(n)) return 'error: apocalypse skip <act 1..5> (5 = aftermath)';
        return S.skip(n);
      }
      case 'status':
        return JSON.stringify(S.status());
      default:
        return `error: ${DOC.split(' — ')[0]}`;
    }
  },
  DOC,
  { feature: NAME, aliases: ['armageddon', 'endoftheworld'] },
);

registerAgentState(NAME, () => {
  const S = sys;
  if (!S) return null;
  const s = S.status();
  return { phase: s.phase, act: s.act, t: s.t, level: s.level, finale: s.finale, budget: s.budget, budgetUsed: s.budgetUsed, peak: s.peak, skipped: s.skipped.length };
});

// ── God menu: Chaos → Apocalypse ──
registerGodItem({
  id: 'apocalypse.start',
  tab: 'chaos',
  section: 'Apocalypse',
  label: '☢ APOCALYPSE',
  icon: '☢',
  feature: NAME,
  kind: 'button',
  // G01 hold-to-confirm (spec E08: a 2 s hold, added by T2) replaces the menu countdown; `apocalypse arm` keeps it for films
  hold: 2,
  onPress: () => {
    const S = sys;
    if (!S) return;
    const r = S.start({ level: godLevel, finale: godFinale, titles: AC.titles === 'off' ? false : godTitles });
    if (r.startsWith('error')) S.ctx.events.emit('toast', { text: r, ms: 1600 });
  },
  command: 'apocalypse start 2 moonfall titles on',
});
registerGodItem({
  id: 'apocalypse.level',
  tab: 'chaos',
  section: 'Apocalypse',
  label: 'Level',
  icon: '🔥',
  feature: NAME,
  kind: 'choice',
  options: [
    { value: '1', label: '1 · Grim' },
    { value: '2', label: '2 · Biblical' },
    { value: '3', label: '3 · EVERYTHING' },
  ],
  get: () => String(godLevel),
  set: (v) => {
    const n = Number(v);
    if (n >= 1 && n <= 3) godLevel = n;
  },
});
registerGodItem({
  id: 'apocalypse.finale',
  tab: 'chaos',
  section: 'Apocalypse',
  label: 'Finale',
  icon: '🌕',
  feature: NAME,
  kind: 'choice',
  options: [
    { value: 'moonfall', label: '🌕 Moonfall' },
    { value: 'skycrack', label: '⚡ Sky crack' },
    { value: 'quiet', label: '🤫 Quiet' },
  ],
  get: () => godFinale,
  set: (v) => {
    if ((FINALES as readonly string[]).includes(String(v))) godFinale = v as Finale;
  },
});
registerGodItem({
  id: 'apocalypse.titles',
  tab: 'chaos',
  section: 'Apocalypse',
  label: 'Letterbox + title cards',
  icon: '🎬',
  feature: NAME,
  kind: 'toggle',
  get: () => godTitles,
  set: (v) => {
    godTitles = !!v;
  },
});
registerGodItem({
  id: 'apocalypse.stop',
  tab: 'chaos',
  section: 'Apocalypse',
  label: 'End apocalypse',
  icon: '🕊️',
  feature: NAME,
  kind: 'button',
  onPress: () => {
    const S = sys;
    if (!S) return;
    if (!S.cancelCountdown()) {
      const r = S.stop();
      if (r.startsWith('no ')) S.ctx.events.emit('toast', { text: 'No apocalypse running', ms: 1400 });
    }
  },
  command: 'apocalypse stop',
});

registerMapAction({
  id: 'apocalypse.here',
  label: () => '☢ Apocalypse here',
  icon: '☢',
  targets: ['ground', 'place'],
  feature: NAME,
  order: 60,
  tone: 'danger',
  aliases: ['apocalypse'],
  run: (t) => {
    const S = sys;
    if (!S) return 'error: apocalypse feature not loaded';
    return S.start({ level: godLevel, finale: godFinale, ax: t.ax, az: t.az, titles: AC.titles === 'off' ? false : godTitles });
  },
});

registerCodex({
  id: 'chaos.apocalypse',
  title: 'Apocalypse',
  pitch: 'Everything. At once. One red button, 90 seconds of the end of the world: red sky, black sun, quakes, meteors, tornadoes, falling planes, eruptions, nukes on the horizon, a tsunami, then the moon cracks and a piece of it falls.',
  category: 'Chaos',
  feature: NAME,
  controls: {
    pc: 'Tab → Chaos → ☢ APOCALYPSE (pick Level 1–3 and the Finale first; hold it 2 s, click or Enter, until the ring fills). O = director cam, K = slow-mo. Tab → Chaos → End apocalypse stops it.',
    pad: 'GOD → Chaos → ☢ APOCALYPSE (hold A on it 2 s until the ring fills). DIRECTOR toggles the director cam. GOD → Chaos → End apocalypse.',
    phone: '☰ GOD → Chaos → press and hold ☢ APOCALYPSE 2 s until the ring fills. 🎬 chip = director cam. ☰ → Chaos → End apocalypse.',
  },
  tryIt: 'teleport downtown; become car; wait 2; director on; apocalypse start 2 moonfall titles on',
});
