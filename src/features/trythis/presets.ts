import type { GameContext } from '../../game/contracts';
import { BIOMES } from '../../terrain/biomes/registry';

/**
 * G13 · The Try this! catalogue: ready-made disasters as data. Every part is a gca script (the same language as the
 * video maker's), so a preset is filmable line by line and Remix can fuse two of them:
 *  - place + time + weather + scene  = WHERE (the first preset of a remix brings these),
 *  - as + vehicle + climax           = WHO and HOW IT ENDS (the second preset brings these, its `remix` block).
 * Lines may hold `{ahead N}` (ABSOLUTE "X Z" N m in front of you when the line runs) and start with `@phone ` /
 * `@desk ` (only on phones / low quality, or only elsewhere: the per-quality caps of the spec).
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
  /** A runtime condition on top (a place that must exist). */
  ok?(ctx: GameContext): boolean;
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
  /** As the second preset of a remix. */
  remix: RemixPart;
}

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
    // TODO(P08): AI dogfighters instead of a pilotless formation when P08 lands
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
  },
  {
    // TODO(S06): the stadium with a match and full stands when S06 lands (place + `meteor … at stadium`); the packed
    // beach concert until then (same shot: you on a rooftop 400 m away, the meteor on the stage)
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
  },
  {
    // TODO(P08): six AI dogfighters (P08) instead of a pilotless formation; sky traffic as collateral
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
    scene: 'wait 2.5; farms ignite',
    climax: 'meteor big ahead 150 in 5; wait 1; gas 6; turbo 3',
    climaxText: 'Something is falling on the farm',
    aim: 'The silo row is about to blow: drive through the embers',
    remix: { who: 'a muscle car at a farm gate', as: 'car.muscle', alt: 'ground', climax: 'farms ignite; wait 2; gas 6; turbo 3', climaxText: 'The silos blow' },
  },

  // ── coming soon (other lanes' features; greyed in ?debug, never run until their scripts are written) ──
  { id: 'tornado-farm', title: 'Tornado vs the farm', blurb: 'A twister through the barns, cows in the air', icon: '🌪️', gradient: ['#9e9e9e', '#4e342e'], tags: ['tornado', 'farm'], needs: ['tornado', 'farmland'], soon: true, length: 30, place: 'teleport farmland', climax: '', climaxText: '', aim: '', remix: { who: '', as: 'car', alt: 'ground', climax: '', climaxText: '' } },
  { id: 'ufo', title: 'UFO over Lake City', blurb: 'A mothership parks over the city and starts lasering', icon: '🛸', gradient: ['#00e5ff', '#1a237e'], tags: ['ufo', 'city'], needs: ['ufo'], soon: true, length: 30, place: 'teleport downtown', climax: '', climaxText: '', aim: '', remix: { who: '', as: 'car', alt: 'ground', climax: '', climaxText: '' } },
  { id: 'kaiju', title: 'Kaiju at sunset', blurb: 'Something huge wades out of the lake', icon: '🦖', gradient: ['#ff8a65', '#263238'], tags: ['kaiju', 'city'], needs: ['kaiju'], soon: true, length: 40, place: 'teleport downtown', climax: '', climaxText: '', aim: '', remix: { who: '', as: 'car', alt: 'ground', climax: '', climaxText: '' } },
  { id: 'volcano', title: 'Volcano dive', blurb: 'Straight into the crater; it answers', icon: '🌋', gradient: ['#ff6f00', '#212121'], tags: ['volcano', 'plane'], needs: ['volcano'], soon: true, length: 30, place: 'teleport volcano', climax: '', climaxText: '', aim: '', remix: { who: '', as: 'car', alt: 'ground', climax: '', climaxText: '' } },
];

/** The 6 of the launch first (the row order), then the extras. */
export const LAUNCH_IDS: readonly string[] = ['pileup', 'titan', 'hero-jets', 'stadium-meteor', 'violet-dogfight', 'refinery'];

export function presetById(id: string): Preset | undefined {
  const q = id.toLowerCase();
  return PRESETS.find((p) => p.id === q) ?? PRESETS.find((p) => p.id.startsWith(q)) ?? PRESETS.find((p) => p.tags.includes(q) && !p.soon);
}

/** Its needs are all here (features created, runtime condition true) and it is not a coming-soon card. */
export function available(ctx: GameContext, p: Preset): boolean {
  if (p.soon) return false;
  const f = ctx.features as Record<string, unknown>;
  for (const n of p.needs) if (!f[n]) return false;
  try {
    return p.ok ? !!p.ok(ctx) : true;
  } catch {
    return false;
  }
}

/** What a preset is missing (for "coming soon" cards and `preset list`). */
export function missing(ctx: GameContext, p: Preset): string[] {
  const f = ctx.features as Record<string, unknown>;
  const out = p.needs.filter((n) => !f[n]);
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
