import { registerAgentCommand, registerAgentState, registerCodex } from '../../game/registry';
import type { TrafficSounds } from './TrafficSounds';

declare module '../../game/contracts' {
  interface IAudio {
    /** F11 slice 1 (T8): traffic horn waves, pileup crunches, stuck horns. Null until the AudioContext exists. */
    readonly cineTraffic?: TrafficSounds | null;
  }
}

const DOC =
  'sound [honk N | crash SIZE | stuck SECONDS | reply | stats] [DIST] · traffic sounds ahead of the camera, through the same path as real jams and pileups: ' +
  'honk = a horn wave of N cars (6) running away from you, crash = a pileup crunch (size 1–200, default 8) + its aftermath, stuck = a wreck horn stuck on, ' +
  'reply = honk at the traffic around you (it honks back). DIST in m (120; crash 350): the sound arrives DIST / 343 s late. Audio only: recordings are silent.';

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
      if (kind === 'stats' || kind === 'state') return ts ? JSON.stringify(ts.state()) : 'audio not started yet (the first click / key / tap starts it)';
      if (!['honk', 'horn', 'wave', 'crash', 'stuck', 'reply'].includes(kind)) return `error: ${DOC}`;
      if (!ts || !ctx.audio.unlocked) return 'error: audio is locked: click, press a key or tap the page once';
      const num = (s: string | undefined) => {
        const v = Number(s);
        return Number.isFinite(v) ? v : 0;
      };
      const n = num(args[1]);
      const def = kind === 'crash' ? 350 : kind === 'stuck' ? 80 : 120;
      const dist = Math.max(5, Math.min(1200, num(args[2]) || def));
      return ts.test(kind === 'horn' || kind === 'wave' ? 'honk' : kind, n, dist);
    },
    DOC,
    { feature: 'audio' },
  );
  registerAgentState('audio.traffic', (ctx) => ctx.audio.cineTraffic?.state() ?? null);
  registerCodex({
    id: 'F11',
    title: 'Angry traffic (sound)',
    pitch:
      'A jam stuck behind a wreck honks in a wave that runs back down the queue, every car with its own horn (and the trucks with air horns). Far pileups crunch a beat after you see them, a wreck\'s horn can drone on, alarms wake up. Honk at drivers: they honk back.',
    category: 'World',
    feature: 'audio',
    controls: {
      pc: 'Automatic (sound on). H = your horn: the traffic around you honks back, angrier every time.',
      pad: 'Automatic. L3 = your horn: the traffic around you honks back.',
      phone: 'Automatic. Your horn button: the traffic around you honks back.',
    },
    tryIt: 'cars rush; teleport highway; pileup setup; wait 2; sound crash 12 400; wait 2; sound honk 8 150; wait 3; sound reply',
  });
}
