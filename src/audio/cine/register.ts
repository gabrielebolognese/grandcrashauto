import { registerAgentCommand, registerAgentState, registerCodex } from '../../game/registry';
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
  }
}

const DOC =
  'sound [honk N | crash SIZE | stuck SECONDS | reply | gunfire N | whistle SECONDS | ricochet | stats | weapons] [DIST] · ' +
  'sound siren [police|fire|ambulance] [DIST] · sound raid [on|off|auto] · sound alert | stinger | apocalypse | emp [DIST] | sirens · F11 sounds ahead of the camera, through the same path as the real ones: ' +
  'honk = a horn wave of N cars (6) running away from you, crash = a pileup crunch (size 1–200, default 8) + its aftermath, stuck = a wreck horn stuck on, ' +
  'reply = honk at the traffic around you (it honks back), gunfire = N rounds (12) of machine-gun fire aimed past you (the rounds crack past before the shots arrive), ' +
  'whistle = a bomb whistling down for SECONDS (5) onto a point ahead, ricochet = a round whining off a wall. stats = traffic counters, weapons = weapon counters. ' +
  'siren = an emergency siren racing in from ~1 km toward a point DIST (400) ahead (Doppler; it stops 170 m from you), raid = force the air-raid sirens on / off (off = the all-clear; auto = follow the chaos level: on at Apocalypse), ' +
  'alert = the emergency-alert tone, stinger = the apocalypse hit, apocalypse = both, emp = a nuke EMP DIST (2500) away (electronic sirens die, air-raid motors restart after the rumble), sirens = siren counters. ' +
  'DIST in m (120; crash 350, gunfire 300, whistle 150, ricochet 30): the sound arrives DIST / 343 s late. Audio only: recordings are silent.';
const WEAPON_KINDS = ['gunfire', 'whistle', 'ricochet'];
const SIREN_WORDS = ['siren', 'raid', 'alert', 'stinger', 'apocalypse', 'emp'];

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
  registerCodex({
    id: 'F11',
    title: 'Cinematic sound: guns, traffic & sirens',
    pitch:
      'Every gun has a real report, and far gunfire arrives a beat after its tracers. Your minigun spins up, BRRRTs and winds down; brass tinkles on the road behind you; rounds crack past your head, ricochets whine, bombs whistle down. A jam honks in waves, far pileups crunch late, and the drivers honk back. Disasters bring sirens racing in from far away (they bend in pitch as they pass); at Apocalypse an alert blares, a choir hit lands and air-raid sirens wind up across the land. A far nuke flash empties the world of sound until the rumble arrives, and its EMP kills the sirens.',
    category: 'World',
    feature: 'audio',
    controls: {
      pc: 'Automatic (sound on). Fire with left mouse / J; H = your horn: the traffic around you honks back, angrier every time. Tab → Chaos → Apocalypse for the air-raid sirens.',
      pad: 'Automatic. Fire with your FIRE button; L3 = your horn: the traffic honks back. GOD → Chaos → Apocalypse for the sirens.',
      phone: 'Automatic. FIRE on the HUD; your horn button: the traffic honks back. ☰ GOD → Chaos → Apocalypse for the sirens.',
    },
    tryIt: 'car; weapon minigun; trigger 1.5; wait 2.5; sound gunfire 16 300; wait 3; sound apocalypse; sound raid on; wait 3; sound siren police 500; wait 20; sound raid auto',
  });
}
