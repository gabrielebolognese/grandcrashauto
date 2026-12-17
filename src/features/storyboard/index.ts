/**
 * T2-N06 · Storyboard (T2): direct your own blockbuster trailer. A timeline of BEATS (every beat = a gca command, so
 * anything in the god menu), each with its own director camera, WHERE, title card, slow-mo and "wait for impact".
 * ▶ ACTION: setup (teleport / become / time / weather), 3-2-1 clapper, every beat on cue, letterbox, drum riser,
 * logo sting. Boards save locally, share as `board:` codes / `?board=` links, and "Make me a trailer" builds one from
 * your last 3 minutes of chaos. Files: Storyboard.ts (feature, API, commands), Player.ts (playback), Panel.ts (sheet),
 * Titles.ts + storyboard.css (overlay), AutoTrailer.ts (moment log, auto board, demos), model.ts (types, codes), Sound.ts.
 */
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerBookmarkPart, registerCodex, registerGodItem } from '../../game/registry';
import './config';
import { encodeSync } from './model';
import { ACTION_OPEN, BOARD_DOC, Storyboard, type StoryboardApi } from './Storyboard';

declare module '../../game/features' {
  interface FeatureMap {
    storyboard: StoryboardApi;
  }
}

const NAME = 'storyboard';
let sys: Storyboard | null = null;

// postCamera order 90: before the director (100) composes the rig override
registerFeature({
  name: NAME,
  ids: ['T2-N06'],
  slot: 'postCamera',
  order: 90,
  create: (ctx: GameContext) => (sys = new Storyboard(ctx)),
});

// `board` is T7's sky-plane command (skytraffic, registered first): ours is `storyboard` (alias `sb`)
registerAgentCommand('storyboard', (args, raw) => (sys ? sys.command(args, raw) : 'error: the storyboard is off (?no=storyboard)'), BOARD_DOC, {
  feature: NAME,
  aliases: ['sb'],
});
registerAgentState(NAME, () => sys?.json() ?? null);
// G14: the open board travels with a bookmark (a sync code: loading it never waits)
registerBookmarkPart(NAME, () => (sys && sys.board.beats.length ? `storyboard load ${encodeSync(sys.board)}` : ''));

registerCodex({
  id: 'T2-N06',
  title: 'Storyboard',
  pitch: 'You call ACTION. The world does the stunts. Lay out beats on a timeline (a meteor here, a tower falling there, a title card), pick a camera for each, press ▶ ACTION and watch the trailer you directed.',
  category: 'Camera & time',
  feature: NAME,
  controls: {
    pc: 'F7 (or Tab → World → Storyboard) · ＋ Beat picks any god-menu card · drag a beat to move it, its right edge to stretch it · Space = ▶ ACTION · Esc = stop / close · Ctrl+Z undo · Delete · 1–9 jump to a beat · ✨ Make me a trailer',
    pad: 'GOD → World → Storyboard · D-pad ← / → beats, ↑ / ↓ fields · A edit / pick · X add beat · Y ▶ ACTION · B back · LB / RB move the beat in time',
    phone: '☰ GOD → World → Storyboard: a full-screen sheet · tap ＋ Beat, tap a card · big ▶ ACTION · while it plays, tap anywhere = stop',
  },
  actions: [ACTION_OPEN],
  tryIt: 'storyboard demo sky; storyboard play',
  caption: { pc: 'F7 opens the Storyboard · Space = ACTION', pad: 'GOD → World → Storyboard · Y = ACTION', phone: '☰ → World → Storyboard → ▶ ACTION' },
  icon: '🎬',
} as Parameters<typeof registerCodex>[0]);

// ── god menu: World → Storyboard ──
const SECTION = 'Storyboard';
const later = (fn: () => string) =>
  setTimeout(() => {
    const r = fn();
    if (r) sys?.toast(r);
  }, 60);
registerGodItem({
  id: 'storyboard.open', tab: 'world', section: SECTION, label: 'Storyboard: direct a trailer (F7)', icon: '🎬', feature: NAME, kind: 'button',
  onPress: () => later(() => sys?.openPanel() ?? ''), command: 'storyboard open',
});
registerGodItem({
  id: 'storyboard.auto', tab: 'world', section: SECTION, label: '✨ Make me a trailer (from your last 3 minutes)', icon: '✨', feature: NAME, kind: 'button',
  onPress: () =>
    later(() => {
      const r = sys?.auto() ?? '';
      sys?.openPanel();
      return r;
    }),
  command: 'storyboard auto',
});
for (const [id, label, icon] of [
  ['sky', 'Demo trailer: Sky attack', '☄'],
  ['highway', 'Demo trailer: Highway apocalypse', '🛣'],
  ['neon', 'Demo trailer: Neon night', '🌃'],
] as const) {
  registerGodItem({
    id: `storyboard.demo.${id}`, tab: 'world', section: SECTION, label, icon, feature: NAME, kind: 'button',
    onPress: () =>
      later(() => {
        sys?.demo(id);
        return sys?.play() ?? '';
      }),
    command: `storyboard demo ${id}; storyboard play`,
  });
}
