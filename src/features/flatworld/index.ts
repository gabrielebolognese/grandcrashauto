/**
 * G07 · Flat worlds (T2): empty endless floors for pure sandbox: a white studio void, a mirror salt flat, a green
 * neon grid, an ice sheet that cracks and breaks under blasts, and wet night asphalt with lamps to the horizon.
 * Nothing is there until you put it there (spawn, crowds, planes), then crash into it against a clean background.
 * Files: FlatWorld.ts (enter / leave through the G02 warp, the suspend protocol, the floor collider), ground.ts (the
 * floor + its 5 looks, cyclorama, lamp posts), queries.ts (flat answers for world / terrain / highway queries),
 * IceSheet.ts (cracks → plates → open water), config.ts (CONFIG.features.flatworld + the kinds).
 * Docs: docs/part4/G07.md, endpoint fragment public/endpoint/features/G07.md.
 */
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerBookmarkPart, registerCodex, registerGodItem, registerPlace } from '../../game/registry';
import type { WeatherKind } from '../../game/contracts';
import { FLAT, FLAT_KINDS, KINDS, kindOf } from './config';
import type { FlatWorld, FlatApi } from './FlatWorld';

const NAME = 'flatworld';

declare module '../../game/features' {
  interface FeatureMap {
    flatworld: FlatApi;
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /**
     * G07 suspend protocol: the world became a flat floor (kind, the hour it holds, its weather, a fog tint) or Earth
     * again ('earth' carries the hour to restore). Anything that streams world content should hide while 'flat'
     * (or check `ctx.terrain.suspended`, which is true exactly then).
     */
    worldProfile: { profile: 'earth' | 'flat'; kind?: string; hours?: number; weather?: WeatherKind; fog?: number; change?: 'enter' | 'leave' | 'kind' };
  }
}

let sys: FlatWorld | null = null;

registerFeature({
  name: NAME,
  ids: ['G07'],
  slot: 'preVehicle',
  load: 'firstUse', // T1 hook (Z12): the heavy code is its own chunk, fetched on first use / in idle time
  module: async () => {
    const { FlatWorld } = await import('./FlatWorld');
    return {
      default: (ctx: GameContext) => {
        sys = new FlatWorld(ctx);
        return sys;
      },
    };
  },
});

// ── places: Teleport → Flat worlds (G02 hands flat-* ids to us; the map does not pin them) ──
for (const k of FLAT_KINDS) {
  const K = KINDS[k];
  registerPlace({
    id: `flat-${k}`,
    name: K.name,
    icon: K.icon,
    category: 'custom',
    feature: NAME,
    ax: FLAT.centre.ax,
    az: FLAT.centre.az,
    blurb: `Flat world · ${K.blurb}`,
  });
}

// ── god menu: World → Flat worlds ──
FLAT_KINDS.forEach((k, i) => {
  const K = KINDS[k];
  registerGodItem({
    id: `flatworld.${k}`,
    tab: 'world',
    section: 'Flat worlds',
    label: `${K.name}${i === 0 ? ' (empty floor)' : ''}`,
    icon: K.icon,
    feature: NAME,
    kind: 'button',
    onPress: () => void sys?.enter(k),
    command: `flat ${k}`,
  });
});
registerGodItem({
  id: 'flatworld.earth',
  tab: 'world',
  section: 'Flat worlds',
  label: 'Back to Earth',
  icon: '🌍',
  feature: NAME,
  kind: 'button',
  onPress: () => void sys?.leave(),
  command: 'earth',
});

// ── commands ──
const KIND_WORDS = FLAT_KINDS.join('|');
registerAgentCommand(
  'flat',
  (args) => {
    if (!sys) return 'error: flat worlds are off (?no=flatworld)';
    const w = (args[0] ?? '').toLowerCase();
    if (!w || w === 'status') {
      const list = FLAT_KINDS.map((k) => `${KINDS[k].icon} ${k}`).join(' · ');
      return sys.active ? `in the ${KINDS[sys.kind ?? 'studio'].name.toLowerCase()} · switch: flat ${KIND_WORDS} · back: earth` : `on Earth · flat ${KIND_WORDS} (${list})`;
    }
    if (w === 'list') return FLAT_KINDS.map((k) => `${KINDS[k].icon} flat ${k}: ${KINDS[k].name}, ${KINDS[k].blurb}`).join('\n');
    if (w === 'off' || w === 'earth' || w === 'back' || w === 'leave') return sys.leave();
    if (w === 'crack' || w === 'break') {
      const ai = args.indexOf('ahead');
      const n = ai >= 0 ? Number(args[ai + 1]) : NaN;
      return sys.iceStrike(w === 'break', Number.isFinite(n) ? Math.max(0, Math.min(400, n)) : 30);
    }
    const k = kindOf(w);
    if (!k) return `error: flat ${KIND_WORDS} (or "earth")`;
    return sys.enter(k);
  },
  `flat ${KIND_WORDS} · swaps the world for an empty endless floor (G07): white studio void, mirror salt flat (sunset), green neon grid (blasts send rings across it), ice sheet (blasts crack it, a second hit breaks it into floating plates over black water), wet night asphalt with lamps to the horizon (the near posts are solid). You arrive at its centre in what you are, keeping speed, heading and height (a jet keeps its altitude). Already flat: switches the look at once. R = back at the centre. "earth" (or flat off) = back where you left · flat list · flat crack|break [ahead N] (ice: crack it / open a hole with floating plates N m ahead, default 30)`,
  { feature: NAME },
);
registerAgentCommand('earth', () => sys?.leave() ?? 'error: flat worlds are off', 'earth · leave a flat world: back on Earth exactly where you left (position, height, heading, speed)', {
  feature: NAME,
});

registerAgentState(NAME, () => sys?.json() ?? { active: false });

// bookmarks saved in a flat world: the floor first, then the G02 line stays there (`teleport … flat`)
registerBookmarkPart('flat', () => (sys?.active && sys.kind ? `flat ${sys.kind}` : ''));

// ── Codex ──
registerCodex({
  id: 'G07',
  title: 'Flat worlds',
  pitch: 'Empty endless floors for perfect crash shots: white studio, mirror salt flat, neon grid, breakable ice, night asphalt.',
  category: 'God mode',
  feature: NAME,
  controls: {
    pc: 'Tab → World → Flat worlds → pick one (or Tab → Teleport → Flat worlds) · you arrive at its centre in what you are · Back to Earth = right where you left · R = back at the centre',
    pad: 'GOD → World → Flat worlds → A on one · Back to Earth in the same list',
    phone: '☰ GOD → World → Flat worlds → tap one · Back to Earth in the same list',
  },
  actions: ['god.menu'],
  tryIt: 'flat studio; wait 1; spawn god.crowd.big x3 ahead 120; wait 2; fly jumbo target crowd in 12',
  caption: {
    pc: 'Tab → World → Flat worlds: pick a floor',
    pad: 'GOD → World → Flat worlds: pick a floor',
    phone: '☰ → World → Flat worlds: tap a floor',
  },
  icon: '⬜',
});
