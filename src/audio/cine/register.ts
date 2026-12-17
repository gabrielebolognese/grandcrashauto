import type { FestivalSounds } from './FestivalSounds';
import type { BassquakeSounds } from './BassquakeSounds';
import { registerAgentCommand, registerAgentState, registerCodex } from '../../game/registry';
import type { CreakMat } from '../Sfx';
import type { CineMix } from './CineMix';
import type { CreakSounds } from './Creaks';
import type { FireSounds } from './FireSounds';
import type { IceSounds } from './IceSounds';
import type { FireworkSounds } from './FireworkSounds';
import type { CircusSounds } from './CircusSounds';
import type { ParadeSounds } from './ParadeSounds';
import type { ExodusSounds } from './ExodusSounds';
import type { TideSounds } from './TideSounds';
import type { ClashSounds } from './ClashSounds';
import type { GroundSounds } from './GroundSounds';
import type { VortexSounds } from './VortexSounds';
import type { BulwarkSounds } from './BulwarkSounds';
import type { SkyRecordSounds } from './SkyRecordSounds';
import type { ShipSounds } from './ShipSounds';
import type { SirenSounds } from './SirenSounds';
import type { TrafficSounds } from './TrafficSounds';
import type { WeaponSounds } from './WeaponSounds';

declare module '../../game/contracts' {
  interface IAudio {
    /** F11 slice 1 (T8): traffic horn waves, pileup crunches, stuck horns. Null until the AudioContext exists. */
    readonly cineTraffic?: TrafficSounds | null;
    /** F11 slice 2 (T8): X01 weapon sounds. Null until the AudioContext exists. */
    readonly cineWeapons?: WeaponSounds | null;
    /**
     * F11 slice 3 (T8): sirens + the chaos levels' sound. R06 / V02: `ctx.audio.cineSirens?.attach('police', pos)`
     * → a SirenHandle (write handle.pos every frame, handle.stop()); Doppler included. Null until audio starts.
     */
    readonly cineSirens?: SirenSounds | null;
    /** F11 slice 4 (T8): creaks & giant falls (W04 giants, D03 topples, D02 towers). Null until audio starts. */
    readonly cineCreaks?: CreakSounds | null;
    /** F11 slice 5 (T8): ships (SH02 hull hits / grinds, horn echoes, the engine room). Null until audio starts. */
    readonly cineShips?: ShipSounds | null;
    /**
     * F11 slice 6 (T8): wildfire (D05 'wildfire.cluster' / 'wildfire.whirl' / 'wildfire.ignite'). While
     * `cineFire?.active`, D05's fallback FireSound stays quiet. Null until audio starts.
     */
    readonly cineFire?: FireSounds | null;
    /**
     * F11 · thin ice (T8, T6-N05): the dispersive crack chirp through the ice, tip pings, the lake singing, floes,
     * the plunge (muffled when it is you). While `cineIce?.active`, thinice/sound.ts boomSound / pingSound hand over
     * to `boom(pos, k)` / `ping(pos)`. Null until audio starts.
     */
    readonly cineIce?: IceSounds | null;
    /** Y10 (T8): fireworks show sounds (LOCAL positions, distance-delayed inside). Null until audio starts. */
    readonly cineFireworks?: FireworkSounds | null;
    /** T8-N03 (T8): the circus (band + calliope, Globe engines, cannon boom, canvas, ropes, the net). Null until audio starts. */
    readonly cineCircus?: CircusSounds | null;
    /** T8-N02 (T8): the balloon parade (marching band with per-section gains, hole hisses, pops). Null until audio starts. */
    readonly cineParade?: ParadeSounds | null;
    /** T8-N05 (T8): the colour festival's groove (124 BPM, drops). Null until audio starts. */
    readonly cineFestival?: FestivalSounds | null;
    /** T8-N11 (T8): Bassquake: the festival PA (128 BPM set, 8 positioned channels), crowd roar, scratch stop, wreck one-shots. Null until audio starts. */
    readonly cineBassquake?: BassquakeSounds | null;
    /** T8-N06 (T8): Exodus: the jam's horn chorus, the alarm wave, the panic bed, the air-raid poles. Null until audio starts. */
    readonly cineExodus?: ExodusSounds | null;
    /** T8-N07 (T8): Human Tide: the roar of the sea of people, the footfall rumble, the climb chant. Null until audio starts. */
    readonly cineTide?: TideSounds | null;
    /** T8-N12 (T8): Clash: shield bangs, war horns, the roar + clang of the front, volleys, catapults, pings. Null until audio starts. */
    readonly cineClash?: ClashSounds | null;
    /** T8-N04 (T8): Groundbreaker: the earth tearing, the held slab's groan, the throw whoosh, the landing crunch. Null until audio starts. */
    readonly cineGround?: GroundSounds | null;
    /** T8-N08 (T8): Maelstrom: the cyclone's roar (muffled in the eye), clatter, spin-up, Burst / Drop / Spear. Null until audio starts. */
    readonly cineVortex?: VortexSounds | null;
    /** T8-N10 (T8): Bulwark: the ki dome's held tone, glass gongs, inhale, release / shatter, shard tinkle. Null until audio starts. */
    readonly cineBulwark?: BulwarkSounds | null;
    /** T8-N09 (T8): Thousand-Way, the sky record (drone, wind bed, whoop, bloom snaps, shutter, cheers). Null until audio starts. */
    readonly cineSkyRecord?: SkyRecordSounds | null;
    /** F11 core mix (T8): sub layer, pressure duck + ear ring + glass rain, slow-mo stretch, sonic booms, Doppler, hits. */
    readonly cineMix?: CineMix | null;
  }
}

const MIX_DOC =
  'mix [cinematic on|off] · mix test sub|duck|ring|rain|hit|swell|snap|heart [tier|k] · F11 cinematic mix: on = Settings → Audio → Cinematic mix (sub layer under every blast, ' +
  'the air punched out of the mix by a close blast or a passing shock front, slow-motion stretch: one-shots pitched down and slowed, world lowpass, heartbeat; ' +
  'distance-delayed sonic booms with a rumble tail and a shake, Doppler whooshes of sky planes passing close, a brass + timpani hit on big moments). ' +
  'No argument = the state (pending booms in flight, duck depth, stretch). test = one piece of it now (sub TIER: small|medium|huge|nuke 1 km ahead; duck K 0..1 = the duck + ring + glass rain). Audio only: recordings are silent.';
const EAR_DOC = 'earring [on|off] · F11 ear ringing (tinnitus) after close blasts (Settings → Audio → Ear ringing). Audio only.';

function onOff(w: string | undefined): boolean | null {
  const v = (w ?? '').toLowerCase();
  if (v === 'on' || v === 'true' || v === '1' || v === 'yes') return true;
  if (v === 'off' || v === 'false' || v === '0' || v === 'no') return false;
  return null;
}

const DOC =
  'sound [honk N | crash SIZE | stuck SECONDS | reply | gunfire N | whistle SECONDS | ricochet | stats | weapons] [DIST] · ' +
  'sound siren [police|fire|ambulance] [DIST] · sound raid [on|off|auto] · sound alert | stinger | apocalypse | emp [DIST] | sirens · ' +
  'sound giant [wood|stone|concrete|soft|metal] [HEIGHT] [DIST] · sound topple [MAT] [HEIGHT] [DIST] · sound creak [MAT] [DIST] · sound creaks · ' +
  'sound fire [DIST] [CELLS] · sound whirl [DIST|off] · sound whoomp [DIST] [CELLS] · sound fires · ' +
  'sound ice [boom|ping|clink|plunge|under|sing|stats] [DIST] · ' +
  'sound ship hit [LENGTH] [DIST] · sound ship scrape [SECONDS] [DIST] · sound ship telegraph full|half|slow|flank|stop|astern|crash [DIST] · sound ship echo · sound ships · F11 sounds ahead of the camera, through the same path as the real ones: ' +
  'honk = a horn wave of N cars (6) running away from you, crash = a pileup crunch (size 1–200, default 8) + its aftermath, stuck = a wreck horn stuck on, ' +
  'reply = honk at the traffic around you (it honks back), gunfire = N rounds (12) of machine-gun fire aimed past you (the rounds crack past before the shots arrive), ' +
  'whistle = a bomb whistling down for SECONDS (5) onto a point ahead, ricochet = a round whining off a wall. stats = traffic counters, weapons = weapon counters. ' +
  'siren = an emergency siren racing in from ~1 km toward a point DIST (400) ahead (Doppler; it stops 170 m from you), raid = force the air-raid sirens on / off (off = the all-clear; auto = follow the chaos level: on at Apocalypse), ' +
  'alert = the emergency-alert tone, stinger = the apocalypse hit, apocalypse = both, emp = a nuke EMP DIST (2500) away (electronic sirens die, air-raid motors restart after the rumble), sirens = siren counters. ' +
  'giant = a HEIGHT (3000 m) giant DIST (2500 m) ahead falling sideways: the crack, the groan, the crown roar, the impact rolling along the trunk, the sub rumble (sound only: fell a real one with `giant fell nearest`), ' +
  'topple = a HEIGHT (80 m) chimney / tower toppling DIST (150 m) ahead, creak = a structure groaning for 7 s DIST (120 m) ahead, creaks = creak counters. ' +
  'ship hit = a LENGTH (60 m) hull ramming something DIST (200 m) ahead (boom, hull ring, crumpling plates, rivets, a sub rumble for big hulls), ship scrape = a hull grinding along a pier for SECONDS (4), ' +
  'ship telegraph = the engine room answering that order DIST (120 m) ahead (repeater bell, compressed-air start / turbo spool / run-down; crash = FULL AHEAD → FULL ASTERN: cavitation), ship echo = the echoes of a liner\'s long blast off the cliffs / the city around you (only the echoes), ships = ship sound counters. ' +
  'fire = a test wildfire DIST (150) m ahead, CELLS (60) burning 16 m cells, for 8 s (roar, crackle, sap pops, trunks splitting near you, a firestorm sub from 90 cells), whirl = a fire whirl howling DIST (200) ahead until `sound whirl off`, whoomp = a fire catching big (arrives DIST / 343 s late), fires = fire sound counters (sound only: light real ones with `forest fire 300`). ' +
  'ice boom = lake ice cracking DIST (300) ahead as if you stood on it: the chirp through the ice first (DIST / 1500 s, longer the farther), its echoes off the shores, then the air report at DIST / 343; ice ping = a crack tip racing away; clink = floes knocking; plunge = a truck going through DIST ahead; under = YOU going through (the world muffles, bubbles, slabs knock overhead); sing = the lake singing for a while around a point ahead; ice stats = counters (real ice: `ice freeze nearest`, drive on it). ' +
  'DIST in m (120; crash 350, gunfire 300, whistle 150, ricochet 30): the sound arrives DIST / 343 s late. Audio only: recordings are silent.';
const WEAPON_KINDS = ['gunfire', 'whistle', 'ricochet'];
const SIREN_WORDS = ['siren', 'raid', 'alert', 'stinger', 'apocalypse', 'emp'];
const CREAK_WORDS = ['giant', 'topple', 'creak'];
const CREAK_MATS: readonly CreakMat[] = ['wood', 'stone', 'concrete', 'metal', 'soft', 'crystal', 'bone', 'ice'];

let done = false;

/** F11 slice 1: the `sound` command, gca.json().features['audio.traffic'] and the Codex entry (once per session). */
export function registerCineSound(): void {
  if (done) return;
  done = true;
  registerAgentCommand(
    'sound',
    (args, _raw, ctx) => {
      const ts = ctx.audio.cineTraffic;
      const kind = (args[0] ?? 'stats').toLowerCase();
      const ws = ctx.audio.cineWeapons;
      if (kind === 'stats' || kind === 'state') return ts ? JSON.stringify(ts.state()) : 'audio not started yet (the first click / key / tap starts it)';
      if (kind === 'weapons' || kind === 'guns') return ws ? JSON.stringify(ws.state()) : 'audio not started yet (the first click / key / tap starts it)';
      const ss = ctx.audio.cineSirens;
      if (kind === 'sirens') return ss ? JSON.stringify(ss.state()) : 'audio not started yet (the first click / key / tap starts it)';
      const cs = ctx.audio.cineCreaks;
      if (kind === 'creaks' || kind === 'giants') return cs ? JSON.stringify(cs.state()) : 'audio not started yet (the first click / key / tap starts it)';
      const hs = ctx.audio.cineShips;
      const fs = ctx.audio.cineFire;
      if (kind === 'ice' || kind === 'ices') {
        const is = ctx.audio.cineIce;
        const sub = (args[1] ?? '').toLowerCase();
        if (kind === 'ices' || sub === 'stats' || sub === 'state') return is ? JSON.stringify(is.state()) : 'audio not started yet (the first click / key / tap starts it)';
        if (!is || !ctx.audio.unlocked) return 'error: audio is locked: click, press a key or tap the page once';
        const kinds = ['boom', 'crack', 'ping', 'clink', 'plunge', 'under', 'sing'];
        const k = kinds.includes(sub) ? (sub === 'crack' ? 'boom' : sub) : 'boom';
        const d = Number(kinds.includes(sub) ? args[2] : args[1]);
        return is.test(k, Math.max(5, Math.min(2500, Number.isFinite(d) && d > 0 ? d : k === 'clink' || k === 'ping' ? 60 : 300)));
      }
      if (kind === 'fires') return fs ? JSON.stringify(fs.state()) : 'audio not started yet (the first click / key / tap starts it)';
      if (kind === 'fire' || kind === 'whirl' || kind === 'whoomp') {
        if (!fs || !ctx.audio.unlocked) return 'error: audio is locked: click, press a key or tap the page once';
        if (kind === 'whirl' && (args[1] ?? '').toLowerCase() === 'off') {
          fs.whirlOff();
          return '🌪️ test whirl dies down';
        }
        const nums = args.slice(1).map(Number).filter((v) => Number.isFinite(v) && v > 0);
        const dist = Math.max(5, Math.min(3000, nums[0] ?? (kind === 'whirl' ? 200 : 150)));
        return fs.test(kind, dist, Math.min(2000, Math.round(nums[1] ?? 60)));
      }
      if (kind === 'ships') return hs ? JSON.stringify(hs.state()) : 'audio not started yet (the first click / key / tap starts it)';
      if (kind === 'ship' || kind === 'hull') {
        if (!hs || !ctx.audio.unlocked) return 'error: audio is locked: click, press a key or tap the page once';
        const sub = (args[1] ?? 'hit').toLowerCase();
        const nums = args.slice(2).map(Number).filter((v) => Number.isFinite(v) && v > 0);
        if (sub === 'telegraph' || sub === 'engine' || sub === 'order') {
          const w = (args[2] ?? 'full').toLowerCase();
          const T: Record<string, [number, number]> = { full: [1, 0], ahead: [1, 0], half: [0.6, 0], slow: [0.35, 0], flank: [1.25, 1], stop: [0, 1], astern: [-1, 0], crash: [-1, 1] };
          const o = T[w];
          if (!o) return `error: sound ship telegraph ${Object.keys(T).join('|')} [DIST]`;
          const d = Number(args[3]);
          return hs.testEngine(o[0], o[1], Math.max(10, Math.min(2000, Number.isFinite(d) && d > 0 ? d : 120)));
        }
        if (sub === 'echo') return hs.test('echo', 0, 0);
        if (sub === 'scrape' || sub === 'grind') return hs.test('scrape', nums[0] ?? 4, Math.max(10, Math.min(2500, nums[1] ?? 120)));
        if (sub !== 'hit' && sub !== 'ram' && sub !== 'impact') return `error: ${DOC}`;
        return hs.test('hit', nums[0] ?? 60, Math.max(10, Math.min(7000, nums[1] ?? 200)));
      }
      if (CREAK_WORDS.includes(kind)) {
        if (!cs || !ctx.audio.unlocked) return 'error: audio is locked: click, press a key or tap the page once';
        const rest = args.slice(1);
        const mw = (rest[0] ?? '').toLowerCase();
        const mat = (CREAK_MATS as readonly string[]).includes(mw) ? (mw as CreakMat) : null;
        if (mat) rest.shift();
        const nums = rest.map(Number).filter((v) => Number.isFinite(v) && v > 0);
        if (kind === 'creak') return cs.test('creak', mat, 60, Math.max(10, Math.min(3000, nums[0] ?? 120)));
        const giant = kind === 'giant';
        const height = Math.max(20, Math.min(5000, nums[0] ?? (giant ? 3000 : 80)));
        const dist = Math.max(20, Math.min(20000, nums[1] ?? (giant ? 2500 : 150)));
        return cs.test(kind, mat, height, dist);
      }
      if (SIREN_WORDS.includes(kind)) {
        if (!ss || !ctx.audio.unlocked) return 'error: audio is locked: click, press a key or tap the page once';
        const word = (args[1] ?? '').toLowerCase();
        const d = Number(kind === 'siren' && !Number.isFinite(Number(word)) ? args[2] : args[1]);
        const dist = Math.max(10, Math.min(kind === 'emp' ? 12000 : 2500, Number.isFinite(d) && d > 0 ? d : kind === 'emp' ? 2500 : 400));
        return ss.test(kind, word, dist);
      }
      const weapon = WEAPON_KINDS.includes(kind);
      if (!weapon && !['honk', 'horn', 'wave', 'crash', 'stuck', 'reply'].includes(kind)) return `error: ${DOC}`;
      if (!ts || !ws || !ctx.audio.unlocked) return 'error: audio is locked: click, press a key or tap the page once';
      const num = (s: string | undefined) => {
        const v = Number(s);
        return Number.isFinite(v) ? v : 0;
      };
      const n = num(args[1]);
      if (weapon) {
        const dist = Math.max(5, Math.min(2000, num(args[2]) || (kind === 'gunfire' ? 300 : kind === 'whistle' ? 150 : 30)));
        return ws.test(kind, n, dist);
      }
      const def = kind === 'crash' ? 350 : kind === 'stuck' ? 80 : 120;
      const dist = Math.max(5, Math.min(1200, num(args[2]) || def));
      return ts.test(kind === 'horn' || kind === 'wave' ? 'honk' : kind, n, dist);
    },
    DOC,
    { feature: 'audio' },
  );
  registerAgentState('audio.traffic', (ctx) => ctx.audio.cineTraffic?.state() ?? null);
  registerAgentState('audio.weapons', (ctx) => ctx.audio.cineWeapons?.state() ?? null);
  registerAgentState('audio.sirens', (ctx) => ctx.audio.cineSirens?.state() ?? null);
  registerAgentState('audio.creaks', (ctx) => ctx.audio.cineCreaks?.state() ?? null);
  registerAgentState('audio.ships', (ctx) => ctx.audio.cineShips?.state() ?? null);
  registerAgentState('audio.fire', (ctx) => ctx.audio.cineFire?.state() ?? null);
  registerAgentState('audio.ice', (ctx) => ctx.audio.cineIce?.state() ?? null);
  registerAgentState('audio.fireworks', (ctx) => ctx.audio.cineFireworks?.state() ?? null);
  registerAgentState('audio.skyrecord', (ctx) => ctx.audio.cineSkyRecord?.state() ?? null);
  registerAgentState('cinesound', (ctx) => ctx.audio.cineMix?.state() ?? { on: ctx.settings.values.cineMix !== false, pending: 0, duck: 0, stretch: 1, started: false });
  registerAgentCommand(
    'mix',
    (args, _raw, ctx) => {
      const a0 = (args[0] ?? '').toLowerCase();
      const cm = ctx.audio.cineMix;
      if (a0 === '' || a0 === 'state' || a0 === 'status') return cm ? JSON.stringify(cm.state()) : 'audio not started yet (the first click / key / tap starts it)';
      if (a0 === 'cinematic' || a0 === 'cine' || a0 === 'on' || a0 === 'off') {
        const v = a0 === 'on' || a0 === 'off' ? onOff(a0) : onOff(args[1]);
        if (v === null) return `error: ${MIX_DOC}`;
        ctx.settings.set({ cineMix: v });
        return `🎬 cinematic mix ${v ? 'on' : 'off'}`;
      }
      if (a0 === 'test') {
        if (!cm || !ctx.audio.unlocked) return 'error: audio is locked: click, press a key or tap the page once';
        return cm.test((args[1] ?? 'sub').toLowerCase(), args[2]);
      }
      return `error: ${MIX_DOC}`;
    },
    MIX_DOC,
    { feature: 'audio' },
  );
  registerAgentCommand(
    'earring',
    (args, _raw, ctx) => {
      const v = onOff(args[0]);
      if (args[0] === undefined) return `ear ringing ${ctx.settings.values.earRinging !== false ? 'on' : 'off'}`;
      if (v === null) return `error: ${EAR_DOC}`;
      ctx.settings.set({ earRinging: v });
      return `👂 ear ringing ${v ? 'on' : 'off'}`;
    },
    EAR_DOC,
    { feature: 'audio', aliases: ['earrings', 'tinnitus'] },
  );
  registerCodex({
    id: 'F11',
    title: 'Cinematic sound: booms arrive late, big ones shake the room',
    pitch:
      'A distant blast is seen first, then heard: silence, then a deep thump you feel more than hear, rolling across the land for seconds (a nuke 6 km away: 17 s of silence, then 12 s of rumble). A close one punches the air out of the mix: everything muffles, a thin ring whines in your ears, the world fades back in with glass tinkling down all around. Bullet time stretches every sound into a low smeared roar with a heartbeat underneath. Jets, meteors and the hero crack the sky with double sonic booms that arrive late and shake the camera; airliners whoosh past with a Doppler bend; big moments land with a brass and timpani hit. ' +
      'Every gun has a real report, and far gunfire arrives a beat after its tracers. Your minigun spins up, BRRRTs and winds down; brass tinkles on the road behind you; rounds crack past your head, ricochets whine, bombs whistle down. A jam honks in waves, far pileups crunch late, and the drivers honk back. Disasters bring sirens racing in from far away (they bend in pitch as they pass); at Apocalypse an alert blares, a choir hit lands and air-raid sirens wind up across the land. A far nuke flash empties the world of sound until the rumble arrives, and its EMP kills the sirens. Giants and towers groan as they lean, the crown of a falling titan roars through the sky, and its landing rolls toward you along the trunk, kilometre by kilometre. Ships: a ram BOOMS and the hull rings like a steel drum (two notes when two hulls meet), rivets pop, a hull leaning on a pier shrieks and grinds; a long blast of the horn comes back off the cliffs and the city walls a few seconds later (and everyone on the quay turns to look); ring the telegraph and the engine room answers: a bell from below, a blast of starting air, the diesel catching chuff by chuff, the turbos spooling up, and on a crash stop the screws thrash astern. Wildfire: every blaze roars from its edge nearest you (walk inside and it is all around you), breathing in gusts and roaring brighter in wind; it crackles, sap pops, trunks split with a crack beside you, a firestorm rumbles under the huge ones, a fire whirl howls as it spins, and a big fire catching sucks the air in before its WHOOMP. Thin ice sings: a crack races under the sheet as a long whale-song chirp that reaches your tyres before its air report does (the farther it ran, the longer it sings), tips ping away, the lake keeps singing for seconds after a big one, floes knock over the black water, and if you go through, the world goes dark and muffled while bubbles glug up and slabs knock overhead.',
    category: 'World',
    feature: 'audio',
    controls: {
      pc: 'Automatic (sound on). Settings → Audio → Cinematic mix / Ear ringing. Fire with left mouse / J; H = your horn: the traffic around you honks back, angrier every time. Tab → Chaos → Apocalypse for the air-raid sirens. Bomb the base of a giant (or a chimney) and listen to it go. At a ship\'s helm: hold H by a coast for the echo, W / S ring the telegraph, Space = crash stop.',
      pad: 'Automatic; same settings. Fire with your FIRE button; L3 = your horn: the traffic honks back. GOD → Chaos → Apocalypse for the sirens. Bomb the base of a giant and listen to it go. At a ship\'s helm: D-pad → horn (hold), UP / DOWN telegraph.',
      phone: 'Automatic; same settings (the sub layer is lighter on phone speakers: use headphones). FIRE on the HUD; your horn button: the traffic honks back. ☰ GOD → Chaos → Apocalypse for the sirens. Bomb the base of a giant and listen to it go. At a ship\'s helm: 📯 HORN (hold) by a coast for the echo.',
    },
    tryIt: 'day; teleport downtown; wait 2; blast huge ahead 1200; wait 6; blast huge ahead 40',
  });
}
