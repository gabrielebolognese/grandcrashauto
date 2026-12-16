import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerBookmarkPart, registerCodex, registerGodItem } from '../../game/registry';
import './catalog';
import { ChaosDirector } from './ChaosDirector';
import { CHAOS_DOC, chaosCommand, TICKER_DOC, tickerCommand } from './commands';
import { CC } from './config';
import { LEVEL_IDS, LEVEL_LABELS, type ChaosLevel } from './types';

export { registerChaosCombo, registerChaosEvent } from './registry';
export type { ChaosApi, ChaosCombo, ChaosEventDef, ChaosRun, ChaosRunOpts, ChaosRunning, ChaosWhere, PlaceRequest } from './types';

/**
 * F06 · Chaos director (T4): a slider from Calm to Apocalypse that makes the world attack itself around you, in
 * view, with a news ticker naming each event. Tab → Chaos (level, "Trigger now" grid, everything at once). Other
 * features add their disasters with `registerChaosEvent` (src/features/chaos/registry.ts). API: ctx.features.chaos.
 */

let sys: ChaosDirector | null = null;

registerFeature({
  name: 'chaos',
  ids: ['F06'],
  slot: 'postVehicle',
  create(ctx: GameContext) {
    sys = new ChaosDirector(ctx);
    ctx.features.chaos = sys;
    return sys;
  },
});

// ── Tab → Chaos ──
registerGodItem({
  id: 'chaos.level',
  tab: 'chaos',
  section: 'Chaos director',
  label: 'Chaos level',
  icon: '🌋',
  feature: 'chaos',
  kind: 'choice',
  options: LEVEL_IDS.map((v, i) => ({ value: v, label: LEVEL_LABELS[i] })),
  get: () => LEVEL_IDS[sys?.level ?? 0],
  set: (v) => {
    const i = (LEVEL_IDS as readonly string[]).indexOf(String(v));
    const n = i >= 0 ? i : Math.round(Number(v));
    if (sys && n >= 0 && n <= 4) sys.setLevel(n as ChaosLevel);
  },
  command: 'chaos wild',
});
registerGodItem({
  id: 'chaos.ticker',
  tab: 'chaos',
  section: 'Chaos director',
  label: 'News ticker',
  icon: '📰',
  feature: 'chaos',
  kind: 'toggle',
  get: () => CC.ticker,
  set: (v) => {
    if (sys) sys.ticker = !!v;
  },
  command: 'chaos ticker off',
});
registerGodItem({
  id: 'chaos.all',
  tab: 'chaos',
  section: 'Chaos director',
  label: 'Everything at once',
  icon: '🎆',
  feature: 'chaos',
  kind: 'button',
  onPress: () => {
    const n = sys?.fireAll() ?? 0;
    if (!n) sys?.ctx.events.emit('toast', { text: 'No chaos event can run here', ms: 1600 });
  },
  command: 'chaos all',
});
registerGodItem({
  id: 'chaos.stop',
  tab: 'chaos',
  section: 'Chaos director',
  label: 'Stop the chaos (calm + clear)',
  icon: '🕊️',
  feature: 'chaos',
  kind: 'button',
  onPress: () => {
    sys?.setLevel(0);
    sys?.stopAll();
  },
  command: 'chaos off',
});

// ── video maker ──
registerAgentCommand('chaos', (w, _raw, ctx) => chaosCommand(sys, w, ctx), CHAOS_DOC, { feature: 'chaos' });
registerAgentCommand('ticker', (w) => tickerCommand(sys, w), TICKER_DOC, { feature: 'chaos' });
registerAgentState('chaos', () => sys?.state() ?? null);
registerBookmarkPart('chaos', () => (sys && sys.level > 0 ? `chaos ${LEVEL_IDS[sys.level]}` : ''));

registerCodex({
  id: 'F06',
  title: 'Chaos director',
  pitch: 'From Calm to Apocalypse: the world attacks itself around you.',
  category: 'Disasters',
  feature: 'chaos',
  controls: {
    pc: 'Tab → Chaos → Chaos level: Calm / Lively / Wild / Mayhem / Apocalypse (saved). Trigger now: one button per event (falling plane, gas main, tanker crash, meteor, quake…), placed near you and in view. Everything at once, Stop the chaos, News ticker.',
    // T2 hook (G01): in the god menu A selects (FIRE = RB switches tabs there)
    pad: 'GOD → Chaos → Chaos level: left stick to a level, A sets it; A on an event in "Trigger now" starts it.',
    phone: '☰ GOD → Chaos → level + the event grid (tap = trigger now). No HUD button: the ticker at the bottom names every event.',
  },
  tryIt: 'sunset; teleport downtown; wait 2; director on; chaos mayhem; chaos event gasmain ahead 200',
});
