import { registerAgentCommand, registerAgentState, registerCodex } from '../../game/registry';
import type { TrafficSounds } from './TrafficSounds';
import type { WeaponSounds } from './WeaponSounds';

declare module '../../game/contracts' {
  interface IAudio {
    /** F11 slice 1 (T8): traffic horn waves, pileup crunches, stuck horns. Null until the AudioContext exists. */
    readonly cineTraffic?: TrafficSounds | null;
    /** F11 slice 2 (T8): X01 weapon sounds. Null until the AudioContext exists. */
    readonly cineWeapons?: WeaponSounds | null;
  }
}

const DOC =
  'sound [honk N | crash SIZE | stuck SECONDS | reply | gunfire N | whistle SECONDS | ricochet | stats | weapons] [DIST] · F11 sounds ahead of the camera, through the same path as the real ones: ' +
  'honk = a horn wave of N cars (6) running away from you, crash = a pileup crunch (size 1–200, default 8) + its aftermath, stuck = a wreck horn stuck on, ' +
  'reply = honk at the traffic around you (it honks back), gunfire = N rounds (12) of machine-gun fire aimed past you (the rounds crack past before the shots arrive), ' +
  'whistle = a bomb whistling down for SECONDS (5) onto a point ahead, ricochet = a round whining off a wall. stats = traffic counters, weapons = weapon counters. ' +
  'DIST in m (120; crash 350, gunfire 300, whistle 150, ricochet 30): the sound arrives DIST / 343 s late. Audio only: recordings are silent.';
const WEAPON_KINDS = ['gunfire', 'whistle', 'ricochet'];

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
  registerCodex({
    id: 'F11',
    title: 'Cinematic sound: guns & traffic',
    pitch:
      'Every gun has a real report, and far gunfire arrives a beat after its tracers. Your minigun spins up, BRRRTs and winds down; brass tinkles on the road behind you; rounds crack past your head, ricochets whine, bombs whistle down. A jam honks in waves, far pileups crunch late, and the drivers honk back.',
    category: 'World',
    feature: 'audio',
    controls: {
      pc: 'Automatic (sound on). Fire with left mouse / J; H = your horn: the traffic around you honks back, angrier every time.',
      pad: 'Automatic. Fire with your FIRE button; L3 = your horn: the traffic honks back.',
      phone: 'Automatic. FIRE on the HUD; your horn button: the traffic honks back.',
    },
    tryIt: 'car; weapon minigun; trigger 1.5; wait 2.5; sound gunfire 16 300; wait 3; sound whistle 5 150; wait 6; cars rush; sound honk 8 150',
  });
}
