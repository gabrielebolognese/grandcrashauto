import type { GameContext } from '../../game/contracts';
import { registry, type PlaceDef } from '../../game/registry';
import { BIOMES } from '../../terrain/biomes/registry';

/**
 * G13 · The Try this! catalogue: ready-made disasters as data. Every part is a gca script (the same language as the
 * video maker's), so a preset is filmable line by line and Remix can fuse two of them:
 *  - place + time + weather + scene  = WHERE (the first preset of a remix brings these),
 *  - as + vehicle + climax           = WHO and HOW IT ENDS (the second preset brings these, its `remix` block).
 * Lines may hold `{ahead N}` (ABSOLUTE "X Z" N m in front of you when the line runs) and start with `@phone ` /
 * `@desk ` (only on phones / low quality, or only elsewhere: the per-quality caps of the spec).
 *
 * Other lanes' features are wired in two ways, both live (nothing to do when they land):
 *  - `cmds`: the gca commands a preset's scripts use (F07 `tornado`, Y04 `ufo`, Y05 `kaiju`, B09 `volcano`). Until
 *    every one exists the card is hidden (greyed "coming soon" in ?debug); the day the feature lands it appears, NEW.
 *  - `upgrades`: a better version of a running preset once its dependency is here (S06's stadium instead of the beach
 *    concert, P08's AI dogfighters instead of a pilotless formation). `live()` resolves them at use time.
 */

export type Script = string | ((ctx: GameContext) => string | null);

/** What the second preset of a remix brings: you, your extras, and the ending. */
export interface RemixPart {
  /** "a fuel tanker rig" (the remix title reads "<who> × <place>"). */
  who: string;
  /** Become id behind the warp. */
  as: string;
  /** Arrival: 'ground' or metres above the ground. */
  alt: 'ground' | number;
  /** Arrive exactly on the place point (no road search, no 2 km run-up): hovering heroes. */
  exact?: boolean;
  speed?: number;
  /** Portable extras that come with you (spawned around you, anywhere). */
  scene?: string;
  climax: string;
  climaxText: string;
}

export interface Preset {
  id: string;
  title: string;
  /** One line on the card. */
  blurb: string;
  icon: string;
  /** Card gradient (CSS colours, top-left → bottom-right). */
  gradient: [string, string];
  tags: string[];
  /** Feature folder names (Z00 registry: ctx.features[name]); any missing = the card is hidden. */
  needs: string[];
  /** gca commands the scripts need (`ctx.commands.has`): other lanes' features found by what they let you do. */
  cmds?: string[];
  /** Who brings the missing commands, for "coming soon" ("F07 tornadoes"). */
  dep?: string;
  /** A runtime condition on top (a place that must exist). */
  ok?(ctx: GameContext): boolean;
  /** Where it happens, for remix titles ("on a farm in a twister's path"); else Remix's table, else the title. */
  where?: string;
  /** Better versions once a dependency is here: the first whose `when` holds replaces these fields (`live()`). */
  upgrades?: Upgrade[];
  /** Set by `live()`: the label of the upgrade in use ("S06 stadium"). */
  upgraded?: string;
  /** Not buildable yet (its features are other lanes' future work): shown greyed in ?debug only. */
  soon?: boolean;
  /** Length of the complete scene in seconds (the endpoint's filming table). */
  length: number;
  /** Clock (hours, 07:40 = 7.67) and weather word (`weather` command: clear|cloudy|overcast|rain|drizzle|storm|fog|snow). */
  time?: number;
  weather?: string;
  /** The place: a gca line that teleports through G02 (teleport, canopy go, chain go, hero at…). */
  place: Script;
  /** Become this behind the warp (else whatever the place line arrives as). */
  as?: string;
  alt?: 'ground' | number;
  exact?: boolean;
  speed?: number;
  /** Place-bound setup under the cover, after you are placed (traffic, the jackknifed tanker, the meteor on its way). */
  scene?: Script;
  /** Your machine's setup under the cover (the jumbo's dive, the jets coming at you). "wait N" = the rest after GO. */
  vehicle?: Script;
  /** Lines right after GO. */
  go?: Script;
  /** The hidden escalation: fired after `escalateAfter` s without input (or `forceAfter` s with nothing big). */
  climax: Script;
  climaxText: string;
  escalateAfter?: number;
  /** The countdown's line: what to do. */
  aim: string;
  /** As the second preset of a remix (`as` '' = place-bound: never the second one, still a first). */
  remix: RemixPart;
}

/** A dependency's version of a preset: these fields replace the base ones while `when` holds. */
export interface Upgrade {
  /** "S06 stadium", "P08 dogfight" (card badge, `preset list`, the NEW key). */
  label: string;
  when(ctx: GameContext): boolean;
  patch: Partial<Omit<Preset, 'id' | 'upgrades' | 'upgraded' | 'soon'>>;
}

/** The preset as it runs here: the first upgrade that applies merged over it (a new object only when one does). */
export function live(ctx: GameContext, p: Preset): Preset {
  const ups = p.upgrades;
  if (!ups) return p;
  for (const u of ups) {
    let on = false;
    try {
      on = !!u.when(ctx);
    } catch {
      on = false;
    }
    if (on) return { ...p, ...u.patch, upgraded: u.label };
  }
  return p;
}

/** Every preset resolved for this world, catalogue order. */
export function catalogue(ctx: GameContext): Preset[] {
  return PRESETS.map((p) => live(ctx, p));
}

const hasFeature = (ctx: GameContext, name: string) => !!(ctx.features as Record<string, unknown>)[name];
const hasCmd = (ctx: GameContext, name: string) => {
  try {
    return ctx.commands.has(name);
  } catch {
    return false;
  }
};

// ─────────────────────────────── places computed at run time ───────────────────────────────
/** The concert stage, ABSOLUTE (null when the city has no concert). */
export function concertAbs(ctx: GameContext): { x: number; z: number } | null {
  const c = ctx.world?.data?.concert;
  if (!c) return null;
  const o = ctx.origin.offset;
  return { x: c.stage.x + o.x, z: c.stage.z + o.z };
}

const headingTo = (x: number, z: number, tx: number, tz: number) => Math.round(((Math.atan2(tx - x, -(tz - z)) * 180) / Math.PI + 360) % 360);

/** A rooftop 250–550 m from the stage (tallest, nearest 400 m), facing it; else a spot on the ground 400 m out. */
function concertRooftop(ctx: GameContext): string | null {
  const c = ctx.world?.data?.concert;
  if (!c) return null;
  const o = ctx.origin.offset;
  const sx = c.stage.x;
  const sz = c.stage.z;
  let best: { x: number; z: number; y: number } | null = null;
  let bestS = -Infinity;
  for (const b of ctx.world.data.buildings ?? []) {
    if (!(b.h >= 12)) continue;
    const d = Math.sqrt((b.x - sx) * (b.x - sx) + (b.z - sz) * (b.z - sz));
    if (d < 250 || d > 550) continue;
    const s = Math.min(b.h, 60) - Math.abs(d - 400) * 0.06;
    if (s > bestS) {
      bestS = s;
      best = { x: b.x, z: b.z, y: b.y + b.h };
    }
  }
  if (best) {
    const ax = Math.round(best.x + o.x);
    const az = Math.round(best.z + o.z);
    return `teleport at ${ax} ${az} exact y ${(best.y + 0.6).toFixed(1)} foot heading ${headingTo(ax, az, sx + o.x, sz + o.z)}`;
  }
  // no tower near: 400 m inland from the stage, on foot, facing it
  const a = c.stage.yaw;
  const ax = Math.round(sx + o.x + Math.sin(a) * 400);
  const az = Math.round(sz + o.z + Math.cos(a) * 400);
  return `teleport at ${ax} ${az} foot heading ${headingTo(ax, az, sx + o.x, sz + o.z)}`;
}

function concertMeteor(ctx: GameContext): string | null {
  const s = concertAbs(ctx);
  return s ? `meteor giant at ${Math.round(s.x)} ${Math.round(s.z)} from w in 10` : null;
}

// ── S06 stadiums (T5): the full stadium instead of the beach concert, the day S06 registers its places ──
interface Spot {
  x: number;
  z: number;
  name: string;
}

const STADIUM = /stadium/i;
const stadiumMemo: { t: number; v: Spot | null } = { t: -1e9, v: null };

/**
 * The stadium nearest to you, ABSOLUTE: a registry place whose id or name says stadium (S06 registers `arena-<key>`
 * places, the stadium's pitch-side), else `findTarget('stadium')` (its homing target: the pitch). Cached 2 s: the
 * card list and the agent state ask often, the place providers are not free.
 */
export function stadiumAbs(ctx: GameContext): Spot | null {
  const now = performance.now();
  if (now - stadiumMemo.t < 2000) return stadiumMemo.v;
  stadiumMemo.t = now;
  stadiumMemo.v = findStadium(ctx);
  return stadiumMemo.v;
}

function findStadium(ctx: GameContext): Spot | null {
  const o = ctx.origin.offset;
  const cam = ctx.engine.camera.position;
  const px = cam.x + o.x;
  const pz = cam.z + o.z;
  let list: readonly PlaceDef[] = [];
  try {
    list = registry.placesOf(ctx, 'arenas'); // T1 hook (Z09-g): places() asked EVERY provider (8 s after a far jump)
  } catch {
    list = [];
  }
  let best: Spot | null = null;
  let bd = Infinity;
  for (const p of list) {
    if (!STADIUM.test(p.id) && !STADIUM.test(p.name)) continue;
    if (!Number.isFinite(p.ax) || !Number.isFinite(p.az)) continue;
    const d = (p.ax - px) * (p.ax - px) + (p.az - pz) * (p.az - pz);
    if (d < bd) {
      bd = d;
      best = { x: p.ax, z: p.az, name: p.name };
    }
  }
  if (best) return best;
  try {
    const t = ctx.commands.findTarget(['stadium']);
    if (t && STADIUM.test(t.name) && Number.isFinite(t.x) && Number.isFinite(t.z)) return { x: t.x, z: t.z, name: t.name };
  } catch {
    /* no target resolver */
  }
  return null;
}

/** 430 m south of the pitch looking north: the dusk sun lights the bowl from the left, the rock (from the west)
 * crosses the frame. With the hero you hover over the stands' height; on foot you stand there. */
function stadiumVantage(ctx: GameContext): string | null {
  const s = stadiumAbs(ctx);
  if (!s) return null;
  const ax = Math.round(s.x);
  const az = Math.round(s.z + 430);
  return `teleport at ${ax} ${az} heading ${headingTo(ax, az, s.x, s.z)}`;
}

function stadiumMeteor(ctx: GameContext): string | null {
  const s = stadiumAbs(ctx);
  return s ? `meteor giant at ${Math.round(s.x)} ${Math.round(s.z)} from w in 10` : null;
}

const STADIUM_PATCH: Upgrade['patch'] = {
  title: 'Meteor on a full stadium',
  blurb: 'Dusk, 12,000 fans mid-match, a giant meteor 10 seconds out',
  icon: '🏟️',
  tags: ['meteor', 'stadium', 'crowd', 'sunset', 'match'],
  where: 'at the packed stadium',
  ok: (ctx) => !!stadiumAbs(ctx),
  place: stadiumVantage,
  scene: stadiumMeteor,
  climax: (ctx) => {
    const s = stadiumAbs(ctx);
    return s ? `meteors shower count 14 for 12 radius 420 at ${Math.round(s.x)} ${Math.round(s.z)}` : 'meteors shower count 14 for 12 radius 420';
  },
  climaxText: 'The sky keeps falling on the stands',
  aim: 'Mid-match, the stands are full. Look up over the pitch: a giant meteor lands in 10 seconds',
};

// ── C05 animals + S03 farms (T5): the cow field on a farm's approach ──
/** The nearest S03 farm gate, ABSOLUTE (registry place `farm-*`: 34 m out of the yard, `arrive.heading` = facing it). */
function nearestFarmGate(ctx: GameContext): { x: number; z: number; heading: number } | null {
  const o = ctx.origin.offset;
  const cam = ctx.engine.camera.position;
  const px = cam.x + o.x;
  const pz = cam.z + o.z;
  let list: readonly PlaceDef[] = [];
  try {
    list = registry.placesOf(ctx, 'farms'); // T1 hook (Z09-g): only the farms provider, not every one
  } catch {
    list = [];
  }
  let best: { x: number; z: number; heading: number } | null = null;
  let bd = Infinity;
  for (const p of list) {
    if (p.feature !== 'farms' || !p.id.startsWith('farm-')) continue;
    const h = p.arrive?.heading;
    if (h === undefined || !Number.isFinite(h) || !Number.isFinite(p.ax) || !Number.isFinite(p.az)) continue;
    const d = (p.ax - px) * (p.ax - px) + (p.az - pz) * (p.az - pz);
    if (d < bd) {
      bd = d;
      best = { x: p.ax, z: p.az, heading: h };
    }
  }
  return best;
}

/** How far the herd grazes ahead of the truck (the scene's `ahead`), and the truck's back-offs from the gate (m): the
 * first whose start and herd are both dry wins. 250 m out puts the herd ~70 m in front of the gate, the yard behind. */
const COW_AHEAD = 180;
const COW_BACK = [250, 215, 180];

/**
 * Out on the nearest farm's approach (its dirt track when it has one), facing the yard: forty cows graze between you
 * and the gate, the yard (lamps, tractors, the barn, the silo row) is right behind them. No farm: open farmland.
 */
function cowField(ctx: GameContext): string {
  const f = nearestFarmGate(ctx);
  if (!f) return 'teleport farmland';
  const r = (f.heading * Math.PI) / 180;
  // heading 0 = north (-Z), 90 = east (+X): the direction you face
  const dx = Math.sin(r);
  const dz = -Math.cos(r);
  const o = ctx.origin.offset;
  const wet = (ax: number, az: number) => {
    try {
      return ctx.world.isDeepWater(ax - o.x, az - o.z);
    } catch {
      return false;
    }
  };
  for (const b of COW_BACK) {
    const ax = f.x - dx * b;
    const az = f.z - dz * b;
    if (wet(ax, az) || wet(ax + dx * COW_AHEAD, az + dz * COW_AHEAD)) continue;
    return `teleport at ${Math.round(ax)} ${Math.round(az)} heading ${Math.round(f.heading)}`;
  }
  // water all along the approach: the gate itself (the herd lands in the yard: still a stampede)
  return `teleport at ${Math.round(f.x)} ${Math.round(f.z)} heading ${Math.round(f.heading)}`;
}

// ── P08 AI dogfights (T7): real fighters that hunt you instead of a pilotless formation, the day `dogfight` exists ──
const hasDogfight = (ctx: GameContext) => hasCmd(ctx, 'dogfight');

const hasBiome = (key: string) => BIOMES.some((b) => b.key === key);
const hasConcert = (ctx: GameContext) => !!ctx.world?.data?.concert;

// ─────────────────────────────── the catalogue ───────────────────────────────
export const PRESETS: readonly Preset[] = [
  // ── the six of the launch ──
  {
    id: 'titan',
    title: 'Jumbo into a titan tree',
    blurb: 'Golden hour, a jumbo on autopilot, a city in the canopy 2 km up',
    icon: '🌳',
    gradient: ['#ffb347', '#7a4fd6'],
    tags: ['plane', 'giant', 'titans', 'sunset'],
    needs: ['titans'],
    length: 40,
    time: 18.6,
    weather: 'clear',
    place: 'canopy go air',
    vehicle: 'fly jumbo agl 2600 target canopy in 18',
    climax: 'titans fell nearest',
    climaxText: 'TIMBER! The titan is coming down',
    escalateAfter: 22,
    aim: 'The autopilot is diving into the canopy city. Ride it in, or grab the stick',
    remix: { who: 'a jumbo jet', as: 'plane.jumbo', alt: 900, climax: 'engine 2; wait 1.2; engine 3; wait 2.5; wing left half', climaxText: 'Two engines on fire: she is coming apart' },
  },
  {
    id: 'pileup',
    title: '200-car highway pileup',
    blurb: 'Rush hour in thick fog, you in a fuel tanker, a jackknifed tanker ahead',
    icon: '🚛',
    gradient: ['#8ea3b8', '#ff6a3d'],
    tags: ['traffic', 'truck', 'fog', 'highway', 'tanker'],
    needs: ['traffic', 'trucks'],
    length: 35,
    time: 7.67,
    weather: 'fog',
    place: 'teleport highway',
    as: 'trucks.tanker',
    alt: 'ground',
    scene: 'cars rush; @retry 8 pileup setup; @phone cars normal',
    climax: 'gas 14; turbo 5; wait 11; truck ignite',
    climaxText: 'Your brakes are gone!',
    aim: 'Floor it into the fog: a jackknifed tanker blocks every lane 400 m ahead',
    remix: { who: 'a fuel tanker rig', as: 'trucks.tanker', alt: 'ground', scene: 'cars rush', climax: 'gas 14; turbo 5; wait 11; truck ignite', climaxText: 'The brakes fail!' },
  },
  {
    id: 'hero-jets',
    title: 'Hero vs a fleet of jets',
    blurb: 'Kestrel 1.5 km over the city, twelve fighters coming at him head-on',
    icon: '⚡',
    gradient: ['#33b5ff', '#ffd84d'],
    tags: ['hero', 'jets', 'air', 'city'],
    needs: ['hero', 'skytraffic', 'spawn'],
    length: 30,
    time: 13,
    weather: 'clear',
    place: 'teleport downtown',
    as: 'hero',
    alt: 1500,
    exact: true,
    speed: 0,
    vehicle: '@desk spawn plane.viper x12 grid ahead 2200 toward speed 140 quiet; @phone spawn plane.viper x6 grid ahead 2200 toward speed 140 quiet',
    climax: 'hero form gold; hero beam charge 1.4 sweep right 40; wait 3; hero dash 2',
    climaxText: 'Kestrel unleashes a Nova Beam',
    escalateAfter: 9,
    aim: 'Twelve jets, head-on. Punch through the formation, or charge a Nova Beam',
    remix: {
      who: 'Kestrel the ki hero', as: 'hero', alt: 1500, exact: true, speed: 0,
      scene: '@desk spawn plane.viper x8 grid ahead 2000 toward speed 140 quiet; @phone spawn plane.viper x4 grid ahead 2000 toward speed 140 quiet',
      climax: 'hero form gold; hero beam charge 1.4 sweep right 40', climaxText: 'Nova Beam!',
    },
    upgrades: [
      {
        // P08: a 6-on-6 (phones 3-on-3) centred 2.6 km ahead at your height: Red flies with you, Blue hunts you
        label: 'P08 dogfight',
        when: hasDogfight,
        patch: {
          blurb: 'Kestrel 1.5 km over the city, a 6-on-6 dogfight closing in: Blue\'s fighters hunt him',
          tags: ['hero', 'jets', 'air', 'city', 'dogfight'],
          vehicle: '@desk dogfight {ahead 2600} size 6 alt 1500; @phone dogfight {ahead 2600} size 3 alt 1500; dogfight join red',
          aim: 'Blue\'s fighters are hunting you, Red flies with you. Punch through them, or charge a Nova Beam',
          remix: {
            who: 'Kestrel the ki hero in a dogfight', as: 'hero', alt: 1500, exact: true, speed: 0,
            scene: '@desk dogfight {ahead 2400} size 4 alt 1500; @phone dogfight {ahead 2400} size 2 alt 1500; dogfight join red',
            climax: 'hero form gold; hero beam charge 1.4 sweep right 40', climaxText: 'Nova Beam!',
          },
        },
      },
    ],
  },
  {
    // the packed beach concert until S06's stadiums exist (same shot: you on a rooftop 400 m away, the meteor on the
    // stage); then the full stadium mid-match, Kestrel hovering over the stands' height (on foot without the hero)
    id: 'stadium-meteor',
    title: 'Meteor on a packed concert',
    blurb: 'Dusk, the crowd is singing, a giant meteor is 10 seconds out',
    icon: '☄️',
    gradient: ['#ff5f6d', '#2b1055'],
    tags: ['meteor', 'concert', 'crowd', 'sunset', 'stadium'],
    needs: ['meteors'],
    ok: hasConcert,
    length: 22,
    time: 19.4,
    weather: 'clear',
    place: concertRooftop,
    scene: concertMeteor,
    climax: (ctx) => {
      const s = concertAbs(ctx);
      return s ? `meteors shower count 14 for 12 radius 450 at ${Math.round(s.x)} ${Math.round(s.z)}` : 'meteors shower count 14 for 12 radius 450';
    },
    climaxText: 'The sky keeps falling',
    escalateAfter: 14,
    aim: 'Look up over the stage: a giant meteor lands in 10 seconds',
    remix: { who: 'you on foot', as: 'foot', alt: 'ground', climax: 'meteor giant ahead 380 in 7', climaxText: 'Incoming!' },
    upgrades: [
      { label: 'S06 stadium', when: (ctx) => !!stadiumAbs(ctx) && hasFeature(ctx, 'hero'), patch: { ...STADIUM_PATCH, as: 'hero', alt: 110, exact: true, speed: 0 } },
      { label: 'S06 stadium', when: (ctx) => !!stadiumAbs(ctx), patch: { ...STADIUM_PATCH, as: 'foot', alt: 'ground' } },
    ],
  },
  {
    // a pilotless Hammerhead formation until P08's AI dogfights exist; then a 3-on-3 (phones 2-on-2): you fly with
    // Blue, Red hunts you; the airliners stay as collateral for stray missiles
    id: 'violet-dogfight',
    title: 'Dogfight over the violet forest',
    blurb: 'Night, the forest glows, six Hammerheads come at your Wraith',
    icon: '🌌',
    gradient: ['#b14aed', '#160a35'],
    tags: ['jets', 'night', 'violet', 'air', 'dogfight'],
    needs: ['jets', 'skytraffic', 'spawn'],
    ok: () => hasBiome('violet'),
    length: 35,
    time: 23,
    weather: 'clear',
    place: 'teleport violet',
    as: 'plane.wraith',
    alt: 700,
    vehicle: '@desk spawn plane.hammerhead x6 grid ahead 2400 toward speed 180 quiet; @phone spawn plane.hammerhead x3 grid ahead 2400 toward speed 180 quiet; spawn plane.airliner x2 scatter ahead 3400 quiet',
    climax: 'shootdown nearest; wait 9; meteor big on nearest plane',
    climaxText: 'Autopilot: SHOOT DOWN',
    aim: 'Six Hammerheads head-on over the glowing forest. Guns: fire · missiles: alt',
    remix: {
      who: 'a Wraith jet', as: 'plane.wraith', alt: 700,
      scene: '@desk spawn plane.hammerhead x4 grid ahead 2400 toward speed 180 quiet; @phone spawn plane.hammerhead x2 grid ahead 2400 toward speed 180 quiet',
      climax: 'shootdown nearest; wait 9; meteor big on nearest plane', climaxText: 'SHOOT DOWN',
    },
    upgrades: [
      {
        label: 'P08 dogfight',
        when: hasDogfight,
        patch: {
          blurb: 'Night, the forest glows, a 3-on-3 dogfight: Red\'s fighters hunt your Wraith',
          vehicle: '@desk dogfight {ahead 3200} size 3 alt 800; @phone dogfight {ahead 3200} size 2 alt 800; dogfight join blue; spawn plane.airliner x2 scatter ahead 3400 quiet',
          aim: 'You fly with Blue. Red is coming head-on over the glowing forest. Guns: fire · missiles: alt',
          remix: {
            who: 'a Wraith jet in a dogfight', as: 'plane.wraith', alt: 800,
            scene: '@desk dogfight {ahead 3000} size 3 alt 800; @phone dogfight {ahead 3000} size 2 alt 800; dogfight join blue',
            climax: 'shootdown nearest; wait 9; meteor big on nearest plane', climaxText: 'SHOOT DOWN',
          },
        },
      },
    ],
  },
  {
    id: 'refinery',
    title: 'Tanker into a refinery',
    blurb: 'Noon, a fuel tanker at full turbo, a refinery dead ahead',
    icon: '🏭',
    gradient: ['#ffd23f', '#ee4266'],
    tags: ['truck', 'tanker', 'chain', 'refinery', 'fire'],
    needs: ['chain', 'trucks'],
    length: 45,
    time: 12,
    weather: 'clear',
    place: 'chain go refinery air',
    as: 'trucks.tanker',
    alt: 'ground',
    exact: true,
    speed: 22,
    // a convoy joins when a highway is near (R04); off-road the tanker charges alone
    scene: '@desk convoy tankers 6 here; @phone convoy tankers 4 here',
    go: 'turbo 3',
    climax: 'gas 16; turbo 6; wait 9; chain ignite refinery',
    climaxText: 'The tanker\'s brakes fail!',
    aim: 'Full turbo: ram the tank farm and the whole refinery unzips',
    remix: { who: 'a fuel tanker rig', as: 'trucks.tanker', alt: 'ground', climax: 'gas 16; turbo 6; wait 10; truck ignite', climaxText: 'The brakes fail!' },
  },

  // ── extra cards: shown when their features exist ──
  {
    id: 'storm-concert',
    title: 'Lightning storm over the concert',
    blurb: 'Midnight thunderstorm, the crowd in the rain, bolts hunting the stage',
    icon: '🌩️',
    gradient: ['#5b6cff', '#0d0f2b'],
    tags: ['lightning', 'storm', 'concert', 'night', 'crowd'],
    needs: ['stormstrike'],
    ok: hasConcert,
    length: 30,
    time: 23.5,
    weather: 'storm',
    place: concertRooftop,
    scene: 'lightning around on rate 14; wait 2; lightning strike crowd',
    climax: 'lightning strike crowd super; wait 1; lightning burst 8; wait 2; lightning strike parked super',
    climaxText: 'The storm finds the stage',
    aim: 'Watch the crowd: bolts are coming down all around the stage',
    remix: { who: 'you under a thundercloud', as: 'foot', alt: 'ground', scene: 'lightning around on rate 14', climax: 'lightning strike me super; wait 1; lightning burst 8', climaxText: 'Struck by lightning!' },
  },
  {
    id: 'meteor-hunt',
    title: 'A meteor is hunting you',
    blurb: 'Sunset highway, a big rock locked on your car: outrun it',
    icon: '🎯',
    gradient: ['#ff9a3d', '#c2185b'],
    tags: ['meteor', 'car', 'highway', 'sunset', 'chase'],
    needs: ['meteors'],
    length: 20,
    time: 18.9,
    weather: 'clear',
    place: 'teleport highway',
    as: 'car.muscle',
    alt: 'ground',
    speed: 30,
    scene: 'cars normal',
    vehicle: 'meteor big on me in 14',
    climax: 'meteor giant on me in 6',
    climaxText: 'A second one, bigger',
    escalateAfter: 15,
    aim: 'A meteor leads your car: keep it straight and it gets you, swerve late and it misses',
    remix: { who: 'a muscle car with a meteor on its tail', as: 'car.muscle', alt: 'ground', scene: 'meteor big on me in 14', climax: 'meteor giant on me in 6', climaxText: 'A second one, bigger' },
  },
  {
    id: 'neon-rush',
    title: 'Neon realm rush hour',
    blurb: 'Midnight forever, glowing traffic, a bass drop that shakes the grid',
    icon: '🌃',
    gradient: ['#ff2bd6', '#16e0ff'],
    tags: ['neon', 'city', 'night', 'traffic', 'car'],
    needs: ['neon', 'traffic'],
    ok: () => hasBiome('neon') || hasBiome('neoncity'),
    length: 30,
    time: 0,
    place: 'district pink',
    as: 'car.muscle',
    alt: 'ground',
    speed: 26,
    scene: 'cars rush',
    go: 'turbo 2',
    climax: 'drop boom; wait 3; pyramid break grand',
    climaxText: 'BASS DROP',
    aim: 'Weave through the glowing traffic, then ram it at full turbo',
    remix: { who: 'a muscle car in neon traffic', as: 'car.muscle', alt: 'ground', scene: 'cars rush', climax: 'drop boom; wait 2; gas 8; turbo 4', climaxText: 'BASS DROP' },
  },
  {
    id: 'fireworks',
    title: 'Fireworks factory fly-through',
    blurb: 'Night, a Viper, a whole fireworks factory going up around you',
    icon: '🎆',
    gradient: ['#ff4ecd', '#ffcc33'],
    tags: ['fireworks', 'night', 'jets', 'chain'],
    needs: ['chain', 'jets'],
    length: 35,
    time: 22,
    weather: 'clear',
    place: 'chain go fireworks air',
    as: 'plane.viper',
    alt: 250,
    scene: 'wait 3; chain ignite fireworks',
    climax: 'chain ignite fireworks magazine',
    climaxText: 'The magazine goes: FINALE',
    aim: 'The factory is lighting up: fly low through the shells',
    remix: { who: 'a Viper jet', as: 'plane.viper', alt: 300, climax: 'blast huge ahead 500; wait 1.5; blast huge ahead 800', climaxText: 'Fireworks!' },
  },
  {
    id: 'skyfall',
    title: 'Skyfall over downtown',
    blurb: 'Three airliners lose their engines over the city at dusk. You are down there',
    icon: '✈️',
    gradient: ['#f7971e', '#4a148c'],
    tags: ['planes', 'city', 'chaos', 'sunset', 'crash'],
    needs: ['chaos'],
    length: 30,
    time: 19,
    weather: 'clear',
    place: 'teleport downtown',
    as: 'foot',
    alt: 'ground',
    scene: 'wait 1.5; chaos event skyfall staged',
    climax: 'chaos event plane jumbo ahead 600',
    climaxText: 'A jumbo is coming down too',
    aim: 'Look up: the planes are coming down on the streets around you',
    remix: { who: 'you on the street', as: 'foot', alt: 'ground', climax: 'chaos event skyfall staged', climaxText: 'Skyfall' },
  },
  {
    id: 'apocalypse',
    title: 'Apocalypse now',
    blurb: 'Every disaster at once, a blood-red sky, you in a Hammerhead',
    icon: '🌋',
    gradient: ['#ff3d00', '#3b0000'],
    tags: ['chaos', 'apocalypse', 'meteor', 'lightning', 'jets'],
    needs: ['chaos', 'jets'],
    length: 40,
    time: 18.5,
    place: 'teleport downtown',
    as: 'plane.hammerhead',
    alt: 600,
    scene: 'chaos apocalypse; wait 1; chaos all',
    climax: 'meteor extinction ahead 3000',
    climaxText: 'EXTINCTION EVENT',
    escalateAfter: 16,
    aim: 'The world is ending. Fly through it',
    remix: { who: 'a Hammerhead jet', as: 'plane.hammerhead', alt: 600, scene: 'chaos all', climax: 'meteor extinction ahead 3000', climaxText: 'EXTINCTION EVENT' },
  },
  {
    id: 'roadtrain',
    title: 'Road-train scythe',
    blurb: 'A 53 m road train at rush hour: fold it across every lane',
    icon: '🚂',
    gradient: ['#ffb199', '#ff0844'],
    tags: ['truck', 'traffic', 'highway', 'jackknife'],
    needs: ['trucks', 'traffic'],
    length: 30,
    time: 17.6,
    weather: 'clear',
    place: 'teleport highway',
    as: 'trucks.roadtrain',
    alt: 'ground',
    scene: 'cars rush; @phone cars normal',
    climax: 'gas 7; wait 6; steer left 1 0.9; brake 3',
    climaxText: 'JACKKNIFE',
    aim: 'Get it up to speed, then brake hard in a bend: the trailers sweep the lanes',
    remix: { who: 'a 53 m road train', as: 'trucks.roadtrain', alt: 'ground', climax: 'gas 7; wait 6; steer left 1 0.9; brake 3', climaxText: 'JACKKNIFE' },
  },
  {
    id: 'nuke-jam',
    title: 'Nuke the jam',
    blurb: 'A 3 km traffic jam, you at its tail, a warhead on its head',
    icon: '☢️',
    gradient: ['#c6ff00', '#1b5e20'],
    tags: ['nuke', 'traffic', 'highway', 'shockwave'],
    needs: ['traffic', 'blast'],
    length: 25,
    time: 16,
    weather: 'clear',
    place: 'teleport highway',
    as: 'car.coupe',
    alt: 'ground',
    speed: 8,
    scene: '@retry 6 jam here length 3000',
    climax: 'blast nuke ahead 1600',
    climaxText: 'NUCLEAR FLASH',
    escalateAfter: 8,
    aim: 'Sit tight at the tail of the jam. Something is coming',
    remix: { who: 'you stuck in traffic', as: 'car.coupe', alt: 'ground', scene: '@retry 6 jam here length 2000', climax: 'blast nuke ahead 1600', climaxText: 'NUCLEAR FLASH' },
  },

  {
    id: 'crown-fire',
    title: 'Crown fire at night',
    blurb: 'A 220 m fire front racing through the pines toward you, embers in the dark',
    icon: '🔥',
    gradient: ['#ff9800', '#3e1000'],
    tags: ['forest', 'fire', 'night', 'trees'],
    needs: ['forest'],
    ok: () => hasBiome('forest'),
    length: 40,
    time: 21.5,
    weather: 'clear',
    place: 'teleport forest',
    as: 'foot',
    alt: 'ground',
    scene: 'forest fire 220',
    climax: 'chaos event plane jumbo ahead 320; wait 2; forest fire 400',
    climaxText: 'A burning jumbo falls into the fire',
    escalateAfter: 14,
    aim: 'The fire runs downwind through the crowns: watch it come, or run',
    remix: { who: 'you on foot in a burning forest', as: 'foot', alt: 'ground', scene: 'forest fire 220', climax: 'forest fire 400', climaxText: 'The fire jumps' },
  },
  {
    id: 'silo-chain',
    title: 'Harvest moon silo chain',
    blurb: 'Night at a lamp-lit farm: the silos go up one after another',
    icon: '🌾',
    gradient: ['#ffcf5c', '#5d2a00'],
    tags: ['farm', 'silo', 'night', 'fire', 'car'],
    needs: ['farms'],
    length: 30,
    time: 21,
    weather: 'clear',
    place: 'farms go',
    as: 'car.muscle',
    alt: 'ground',
    exact: true,
    speed: 12,
    // farms reset: Again comes back to standing silos (the last run blew them)
    scene: 'farms reset; wait 2.5; farms ignite',
    climax: 'meteor big ahead 150 in 5; wait 1; gas 6; turbo 3',
    climaxText: 'Something is falling on the farm',
    aim: 'The silo row is about to blow: drive through the embers',
    remix: { who: 'a muscle car at a farm gate', as: 'car.muscle', alt: 'ground', climax: 'farms ignite; wait 2; gas 6; turbo 3', climaxText: 'The silos blow' },
  },
  {
    // C05 animals (ASK from T5): forty cows grazing on a farm's approach, a 9 t Ferro Hauler semi tractor coming at
    // them at full throttle, the yard (lamps, tractors, the barn) right behind the herd. Big hits = the animals'
    // slow-mo + a bigMoment for the director. The climax stampedes every herd within 450 m (the pens too: their fences
    // go flat), throws the nearest herd into the air, then lights the silo row. As the second half of a remix: Kestrel
    // over a flock of sheep, ending in a dive slam (the heroLand ring throws the sheep)
    id: 'cow-stampede',
    title: 'Cow stampede',
    blurb: 'Morning on the farm, a 9-tonne semi at full throttle, forty cows in its way',
    icon: '🐄',
    gradient: ['#a8e063', '#7b3f00'],
    tags: ['animals', 'cows', 'farm', 'truck', 'stampede'],
    needs: ['animals', 'trucks'],
    cmds: ['animals'],
    where: 'in a cow field by a farm',
    length: 30,
    time: 8.3,
    weather: 'clear',
    place: cowField,
    as: 'fleet.semi',
    alt: 'ground',
    exact: true,
    speed: 20,
    scene: `farms reset; @desk animals herd cows 40 ahead ${COW_AHEAD}; @phone animals herd cows 26 ahead ${COW_AHEAD}`,
    go: 'gas 10',
    climax: 'animals stampede; wait 2; animals launch 20; wait 4; farms ignite',
    climaxText: 'STAMPEDE!',
    aim: 'Floor it through the herd: cows somersault over the cab (big hits trigger slow-mo)',
    remix: {
      who: 'Kestrel over a flock of sheep', as: 'hero', alt: 60, exact: true, speed: 0,
      scene: 'animals herd sheep 40 here',
      climax: 'animals herd sheep 24 here; wait 0.5; hero slam from 160',
      climaxText: 'GROUND POUND: a ring of flying sheep',
    },
  },

  // ── dormant until their lanes land: written against the specs' commands, hidden while a command is missing
  // (greyed in ?debug), live and NEW the day it exists ──
  {
    // F07 tornadoes (T4): a big one coming at you across an S03 farm; the climax lights the silos and turns the
    // monster that follows into a firenado
    id: 'tornado-farm',
    title: 'Tornado vs the farm',
    blurb: 'A twister tearing through the barns and silos, coming for your car',
    icon: '🌪️',
    gradient: ['#9e9e9e', '#4e342e'],
    tags: ['tornado', 'farm', 'storm', 'car', 'fire'],
    needs: ['farms'],
    cmds: ['tornado'],
    dep: 'F07 tornadoes',
    where: 'on a farm in a twister\'s path',
    length: 35,
    time: 17.2,
    weather: 'overcast',
    place: 'farms go',
    as: 'car.muscle',
    alt: 'ground',
    exact: true,
    speed: 10,
    scene: 'farms reset; tornado big ahead 650 chase',
    climax: 'farms ignite; wait 3; tornado monster ahead 320 chase fire',
    climaxText: 'The silos blow: FIRENADO',
    escalateAfter: 14,
    aim: 'A twister is crossing the farm toward you. Outrun it, or drive straight into the funnel',
    remix: { who: 'a muscle car with a tornado on its tail', as: 'car.muscle', alt: 'ground', scene: 'tornado big ahead 650 chase', climax: 'tornado monster ahead 320 chase fire', climaxText: 'FIRENADO' },
  },
  {
    // Y04 UFO mothership (T8): it parks over downtown, beams up a car, then lasers a tower and comes for you
    id: 'ufo',
    title: 'UFO over Lake City',
    blurb: 'A mothership parks over downtown, beams up the traffic and lasers the towers',
    icon: '🛸',
    gradient: ['#00e5ff', '#1a237e'],
    tags: ['ufo', 'city', 'beam', 'car'],
    needs: [],
    cmds: ['ufo'],
    dep: 'Y04 UFO mothership',
    where: 'under a mothership over downtown',
    length: 40,
    time: 17.8,
    weather: 'clear',
    place: 'teleport downtown',
    as: 'car.muscle',
    alt: 'ground',
    speed: 12,
    scene: 'ufo over city',
    go: 'wait 9; ufo beam nearest car',
    climax: 'ufo laser nearest tower; wait 4; ufo beam me',
    climaxText: 'The beam locks onto YOU',
    escalateAfter: 16,
    aim: 'A mothership is parking over downtown. Drive under the beam, or shoot its pods out of the sky',
    remix: { who: 'you under a mothership', as: 'car.muscle', alt: 'ground', scene: 'ufo over me', climax: 'ufo laser nearest tower; wait 4; ufo beam me', climaxText: 'ABDUCTION' },
  },
  {
    // Y05 kaiju (T8): out of the sea at sunset, straight for you on the beach road; the climax breathes on a tower and
    // reaches for your car
    id: 'kaiju',
    title: 'Kaiju at sunset',
    blurb: 'Something huge wades out of the sea, heading for the beach road',
    icon: '🦖',
    gradient: ['#ff8a65', '#263238'],
    tags: ['kaiju', 'city', 'beach', 'sunset', 'car'],
    needs: [],
    cmds: ['kaiju'],
    dep: 'Y05 kaiju',
    where: 'on the beach with a kaiju wading in',
    length: 45,
    time: 19,
    weather: 'clear',
    place: 'teleport beach',
    as: 'car.muscle',
    alt: 'ground',
    speed: 8,
    scene: 'kaiju from sea to me',
    climax: 'kaiju breath nearest tower; wait 6; kaiju grab me',
    climaxText: 'It is reaching for your car',
    escalateAfter: 20,
    aim: 'A kaiju is wading out of the sea toward you. Drive between its legs, or run for it',
    remix: { who: 'you with a kaiju on your heels', as: 'car.muscle', alt: 'ground', scene: 'kaiju from n to me', climax: 'kaiju grab me', climaxText: 'GRABBED' },
  },
  {
    // B09 volcanoes (T3) + E02 crater dive / E01 eruptions (T4) when present: night, a jumbo on autopilot into the lava
    // lake (E02's craterdive, else B09's homing recipe); the climax makes the volcano answer. Place-bound: never the
    // second preset of a remix, a fine first one (B's machine over a volcano at night)
    id: 'volcano',
    title: 'Volcano dive',
    blurb: 'Night, a jumbo on autopilot straight into a lava lake. The volcano answers',
    icon: '🌋',
    gradient: ['#ff6f00', '#212121'],
    tags: ['volcano', 'plane', 'lava', 'night', 'eruption'],
    needs: [],
    // T4 hook (G13): E02's craterdive brings the scene today (E01 raises a volcano when no B09 volcano is near); the
    // dive makes the mountain answer by itself (~37 s), the climax then escalates it into a paroxysm
    cmds: ['craterdive'],
    dep: 'E02 crater dive',
    where: 'over a volcano',
    length: 50,
    time: 21,
    weather: 'clear',
    place: (ctx) => (hasCmd(ctx, 'volcano') ? 'volcano go air' : 'eruption go air'), // T4 hook (G13)
    vehicle: (ctx) => (hasCmd(ctx, 'craterdive') ? 'craterdive jumbo nearest 450' : 'fly jumbo agl 900 speed 200 target crater in 14'),
    climax: (ctx) => (hasCmd(ctx, 'erupt') ? 'erupt nearest paroxysm 1' : 'volcano blow'),
    climaxText: 'The volcano answers',
    escalateAfter: 38, // T4 hook (G13): after the dive's own answer
    aim: 'The autopilot is diving into the lava lake. Ride it in, or pull up through the ash',
    remix: { who: '', as: '', alt: 'ground', climax: '', climaxText: '' },
  },
];

/** The 6 of the launch first (the row order), then the extras. */
export const LAUNCH_IDS: readonly string[] = ['pileup', 'titan', 'hero-jets', 'stadium-meteor', 'violet-dogfight', 'refinery'];

export function presetById(id: string): Preset | undefined {
  const q = id.toLowerCase();
  return PRESETS.find((p) => p.id === q) ?? PRESETS.find((p) => p.id.startsWith(q)) ?? PRESETS.find((p) => p.tags.includes(q) && !p.soon);
}

/** Its needs are all here (features created, commands registered, runtime condition true), not a coming-soon card.
 * Pass the `live()` preset (an upgrade may bring its own condition). */
export function available(ctx: GameContext, p: Preset): boolean {
  if (p.soon) return false;
  for (const n of p.needs) if (!hasFeature(ctx, n)) return false;
  if (p.cmds) for (const c of p.cmds) if (!hasCmd(ctx, c)) return false;
  try {
    return p.ok ? !!p.ok(ctx) : true;
  } catch {
    return false;
  }
}

/** What a preset is missing (for "coming soon" cards and `preset list`). */
export function missing(ctx: GameContext, p: Preset): string[] {
  const out = p.needs.filter((n) => !hasFeature(ctx, n));
  const cmds = (p.cmds ?? []).filter((c) => !hasCmd(ctx, c));
  if (cmds.length) out.push(p.dep ?? cmds.map((c) => `the ${c} command`).join(', '));
  if (!out.length && p.ok) {
    let ok = false;
    try {
      ok = !!p.ok(ctx);
    } catch {
      ok = false;
    }
    if (!ok) out.push('its place');
  }
  if (p.soon && !out.length) out.push('its script');
  return out;
}

export function scriptOf(s: Script | undefined, ctx: GameContext): string {
  if (!s) return '';
  try {
    return (typeof s === 'function' ? s(ctx) : s) ?? '';
  } catch {
    return '';
  }
}

/** "07:40" from hours. */
export function clockText(h: number): string {
  const x = ((h % 24) + 24) % 24;
  const hh = Math.floor(x);
  const mm = Math.round((x - hh) * 60);
  return `${String(mm === 60 ? hh + 1 : hh).padStart(2, '0')}:${String(mm === 60 ? 0 : mm).padStart(2, '0')}`;
}
