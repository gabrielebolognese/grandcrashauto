/**
 * T2-N02 · Live feeds (T2). Big moments OFF your screen pop up as a live picture-in-picture news inset (a real second
 * camera), ' (à) / click / tap = take (the main camera cuts there for 6 s), hold = swap views, the biggest moments get
 * a full-screen BREAKING takeover, \ (ù) = the 2×2 Multicam wall.
 * Files: LiveFeeds.ts (system: triggers' scoring, inset life, take / swap override, wall), Triggers.ts (events),
 * View.ts + livefeeds.css (DOM furniture + gestures), commands.ts (`feeds`), config.ts; camera side
 * src/camera/pip/ (PipRenderer: the passes; Operator: framing; followers.ts: registerCameraFollower).
 */
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentState, registerCodex, registerGodItem } from '../../game/registry';
import { registerFeedCommands } from './commands';
import { FEEDS } from './config';
import { LiveFeeds, type LiveFeedsApi } from './LiveFeeds';

declare module '../../game/features' {
  interface FeatureMap {
    livefeeds: LiveFeedsApi;
  }
}

const NAME = 'livefeeds';
let sys: LiveFeeds | null = null;

// order 50: after photo mode (40), before the director (100: it composes the camera override in lateUpdate)
registerFeature({
  name: NAME,
  ids: ['T2-N02'],
  slot: 'postCamera',
  order: 50,
  create: (ctx: GameContext) => {
    sys = new LiveFeeds(ctx);
    ctx.features.livefeeds = sys;
    return sys;
  },
});

registerFeedCommands(() => sys);

registerAgentState(NAME, () => (sys ? sys.json() : { off: true }));

registerCodex({
  id: 'T2-N02',
  title: 'Live feeds',
  pitch: "The world doesn't wait for you to look. Big moments off-screen pop up as a live TV inset: take it, swap to it, or watch four at once on the Multicam wall.",
  category: 'Camera',
  feature: NAME,
  controls: {
    pc: "' (à) = take the feed (cut there 6 s) · hold ' = swap views · \\ (ù) = Multicam wall · click the inset = take · drag it = move it to a corner · right-click = dismiss · Tab → World → Camera → Live feeds",
    pad: 'While an inset is up: DIRECTOR = take, hold DIRECTOR = swap · GOD → World → Camera → Live feeds / Multicam wall',
    phone: 'Tap the inset = take · long-press = swap · swipe it away = dismiss · ☰ GOD → World → Camera → Multicam wall',
  },
  actions: ['livefeeds.take', 'livefeeds.wall'],
  tryIt: 'car; teleport downtown; wait 1; meteor giant at airport in 6; wait 9; feeds show last',
  caption: {
    pc: "A giant meteor hits the airport while you drive: press ' to take the feed",
    pad: 'A giant meteor hits the airport while you drive: DIRECTOR takes the feed',
    phone: 'A giant meteor hits the airport while you drive: tap the inset',
  },
  icon: '📺',
});

// ── god menu: World → Camera ──
const SECTION = 'Camera';
const later = (fn: () => string) => setTimeout(() => sys?.toast(fn()), 60);
registerGodItem({
  id: 'livefeeds.on', tab: 'world', section: SECTION, label: 'Live feeds (off-screen moments)', icon: '📺', feature: NAME, kind: 'toggle',
  get: () => sys?.on ?? true, set: (v) => sys?.setOn(!!v), command: 'feeds on',
});
registerGodItem({
  id: 'livefeeds.wall', tab: 'world', section: SECTION, label: 'Multicam wall (2×2 live)', icon: '🖥', feature: NAME, kind: 'toggle',
  get: () => sys?.wall ?? false, set: (v) => later(() => sys?.setWall(!!v) ?? ''), command: 'feeds wall on',
});
registerGodItem({
  id: 'livefeeds.size', tab: 'world', section: SECTION, label: 'Live feed size', icon: '📐', feature: NAME, kind: 'slider',
  min: FEEDS.sizeMin, max: FEEDS.sizeMax, step: 0.02,
  get: () => sys?.settings.data.size ?? FEEDS.size, set: (v) => sys?.setting('size', Number(v)), command: 'feeds size 0.35',
});
registerGodItem({
  id: 'livefeeds.interrupt', tab: 'world', section: SECTION, label: 'BREAKING takeovers', icon: '🚨', feature: NAME, kind: 'toggle',
  get: () => sys?.settings.data.interrupt ?? true, set: (v) => sys?.setting('interrupt', !!v), command: 'feeds interrupt on',
});
registerGodItem({
  id: 'livefeeds.last', tab: 'world', section: SECTION, label: 'Replay the last big moment live', icon: '📡', feature: NAME, kind: 'button',
  onPress: () => later(() => sys?.showLast() ?? ''), command: 'feeds show last',
});
