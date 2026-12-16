/**
 * G01 · God menu (T2): one button and the whole game is yours. Tab / pad View tap / ☰ (top-left) drops the world into
 * slow motion (15 %), dims it and slides in eight tabs: Teleport, Become, Spawn, Weapons, World, Time & Weather,
 * Chaos, Codex. Everything is there from the first second; one tap does it and the menu closes so you see it happen.
 * SURPRISE ME (first card everywhere) rolls a seeded place + machine + spawn burst, printed as a gca script.
 * See docs/part4/G01.md, GodMenu.ts (controller), GodView.ts (DOM), tabs/* (card sources), surprise.ts.
 */
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem } from '../../game/registry';
import './config';
import { GodMenu, type GodApi } from './GodMenu';
import { isTab, TABS } from './model';
import { chaosRate, setChaosRate } from './tabs/chaos';

const NAME = 'god';

declare module '../../game/features' {
  interface FeatureMap {
    god: GodApi;
  }
}

declare module '../../core/events' {
  interface GameEvents {
    'god.opened': { tab: string };
    'god.closed': Record<string, never>;
  }
}

let sys: GodMenu | null = null;
let gctx: GameContext | null = null;
registerFeature({
  name: NAME,
  ids: ['G01'],
  slot: 'postCamera',
  create: (ctx) => {
    gctx = ctx;
    return (sys = new GodMenu(ctx));
  },
});

registerCodex({
  id: 'G01',
  title: 'God menu',
  pitch: 'Everything, unlocked, one button away.',
  category: 'God mode',
  feature: NAME,
  controls: {
    pc: 'Tab · type to search · Enter · arrows / WASD move · Q/E or 1–8 tabs · F star · Esc or Tab closes · 🎲 SURPRISE ME first in every tab',
    pad: 'View · LB/RB tabs · A select · B back · Y star · right stick scrolls',
    phone: '☰ top-left · tap a card · long-press a card for its options · ✕ or tap outside to close',
  },
  actions: ['god.menu'],
  tryIt: 'god open become',
  caption: { pc: 'Tab opens the god menu', pad: 'Tap View for the god menu', phone: 'Tap ☰ top-left' },
  icon: '✷',
});

// ── World tab: the menu's own settings ──
registerGodItem({
  id: 'god.freeze', tab: 'world', section: 'God menu', label: 'Freeze the world while this menu is open', icon: '🧊', feature: NAME, kind: 'toggle',
  get: () => !!sys?.settings.freeze, set: (v) => sys?.setSetting('freeze', !!v), command: 'god freeze on',
});
registerGodItem({
  id: 'god.stayOpen', tab: 'world', section: 'God menu', label: 'Stay open after an action (builders)', icon: '📌', feature: NAME, kind: 'toggle',
  get: () => !!sys?.settings.stayOpen, set: (v) => sys?.setSetting('stayOpen', !!v), command: 'god stay on',
});

// ── Chaos tab: how often the F06 director fires (its `rateScale`, 0–3; also scales F05's ambient strikes). The same
// value as World → Physics → Chaos rate (G09 owns it and saves it; its presets set it: Blockbuster 1.5).
registerGodItem({
  id: 'god.chaosRate', tab: 'chaos', section: 'Chaos director', label: 'How often (× event rate)', icon: '⏩', feature: NAME, kind: 'slider',
  min: 0, max: 3, step: 0.1,
  get: () => gctx?.features.physicsSliders?.goal.chaos ?? chaosRate(gctx),
  set: (v) => {
    const ps = gctx?.features.physicsSliders;
    if (ps) ps.set({ chaos: Number(v) });
    else setChaosRate(gctx, Number(v));
  },
  command: 'chaos rate 2',
});

// ─────────────────────────────── video maker ───────────────────────────────
const TAB_WORDS: Record<string, string> = { tp: 'teleport', places: 'teleport', be: 'become', weather: 'time', 'time&weather': 'time', weapon: 'weapons', help: 'codex' };

function godCmd(args: string[]): string {
  const s = sys;
  if (!s) return 'error: the god menu is off (?no=god)';
  const sub = args[0] ?? 'state';
  if (sub === 'state' || sub === 'status') return s.report();
  if (sub === 'open' || sub === 'tab') {
    const w = TAB_WORDS[args[1] ?? ''] ?? args[1] ?? '';
    if (w && !isTab(w)) return `error: god open [${TABS.map((t) => t.id).join('|')}]`;
    return s.open(w && isTab(w) ? w : undefined);
  }
  if (sub === 'close') {
    s.close();
    return 'god menu closed';
  }
  if (sub === 'search' || sub === 'find') {
    const q = args.slice(1).join(' ').trim();
    if (!q) return 'error: god search <text>';
    return s.searchCmd(q);
  }
  if (sub === 'freeze' || sub === 'stay') {
    const on = args[1] !== 'off';
    s.setSetting(sub === 'freeze' ? 'freeze' : 'stayOpen', on);
    return sub === 'freeze' ? `the world ${on ? 'freezes' : 'crawls at 15 %'} while the god menu is open` : `the god menu ${on ? 'stays open' : 'closes'} after an action`;
  }
  if (isTab(TAB_WORDS[sub] ?? sub)) return s.open((TAB_WORDS[sub] ?? sub) as never);
  return `error: god [state | open [${TABS.map((t) => t.id).join('|')}] | close | search <text> | freeze on|off | stay on|off]`;
}

registerAgentCommand(
  'god',
  (args) => godCmd(args),
  `god [open [${TABS.map((t) => t.id).join('|')}] | close | search <text> | freeze on|off | stay on|off] · the god menu (Tab / View / ☰): everything unlocked; the world runs at 15 % while it is open`,
  { feature: NAME },
);

registerAgentCommand(
  'surprise',
  (args) => {
    if (!sys) return 'error: the god menu is off (?no=god)';
    const n = parseInt(args[0] ?? '', 10);
    return sys.surprise(Number.isFinite(n) ? n : undefined);
  },
  'surprise [seed] · SURPRISE ME: a random place + machine + spawn burst that fit together; prints the gca script it runs (same seed = same script: surprise 42)',
  { feature: NAME },
);

registerAgentState(NAME, () => sys?.json() ?? { open: false });
