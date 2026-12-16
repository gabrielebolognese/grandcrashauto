/**
 * Y02 · It's raining cars (feature 'skyrain', slot preVehicle): cars, cows, pianos or explosive barrels fall from the
 * sky for 15–60 s around you (or over a fixed spot), with landing shadows, whistles, and one oversized finale.
 * God menu: Time & Weather ▸ "It's raining…"; G04 spawnables `skyrain.<kind>` (so U repeats the last rain at the
 * crosshair); F06 chaos entry 'skyrain' (level 3); command `rain …`; gca.json().features.skyrain.
 */
import * as THREE from 'three';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerSpawnable, type SpawnHandle } from '../../game/registry';
import type { GameContext } from '../../game/contracts';
import { registerChaosEvent } from '../chaos/registry';
import { RAIN_KINDS, SKYRAIN, type RainKind } from './config';
import { ICON, SkyRain, type SkyRainApi } from './SkyRain';

const NAME = 'skyrain';

declare module '../../core/events' {
  interface GameEvents {
    /** Y02: a sky rain starts / ends. */
    skyRain: { kind: RainKind; on: boolean };
    /** Y02: something landed on the player's car roof (Y13 bonus, F03 witness cam). */
    'skyrain.bullseye': { kind: string; position: THREE.Vector3 };
    /** Y02: the oversized finale object hit (LOCAL). */
    'skyrain.finale': { kind: string; position: THREE.Vector3 };
  }
}
declare module '../../game/features' {
  interface FeatureMap {
    skyrain: SkyRainApi;
  }
}

let sys: SkyRain | null = null;
let gctx: GameContext | null = null;

registerFeature({
  name: NAME,
  ids: ['Y02'],
  slot: 'preVehicle',
  create: (ctx) => {
    gctx = ctx;
    sys = new SkyRain(ctx);
    return sys;
  },
});

const KIND_WORDS: Record<string, RainKind> = {
  car: 'cars', cars: 'cars', vehicle: 'cars', vehicles: 'cars',
  cow: 'cows', cows: 'cows', cattle: 'cows',
  piano: 'pianos', pianos: 'pianos', grand: 'pianos',
  barrel: 'barrels', barrels: 'barrels', bomb: 'barrels', bombs: 'barrels',
  mix: 'mix', everything: 'mix', all: 'mix', random: 'mix',
};

const DUR_OPTS = [15, 30, 60];

/** Start a rain from the god menu: through G04 (so U / ↻ AGAIN repeat it at the crosshair), else directly. */
function startFromMenu(kind: RainKind): void {
  const ctx = gctx;
  if (!ctx || !sys) return;
  SKYRAIN.kind = kind;
  const sp = ctx.features.spawn as unknown as { spawnItem?(id: string, o?: Record<string, unknown>): string } | undefined;
  const id = `${NAME}.${kind}`;
  if (sp?.spawnItem) {
    const rep = sp.spawnItem(id, SKYRAIN.area === 'crosshair' ? { how: 'crosshair', quiet: true } : { quiet: true });
    if (!rep.startsWith('error')) return;
  }
  sys.start({ kind, seconds: SKYRAIN.duration });
}

// ── G04 spawnables: the "front" placement = around you (it follows you); crosshair / map / at = a fixed spot ──
for (const kind of RAIN_KINDS) {
  registerSpawnable({
    id: `${NAME}.${kind}`,
    name: `It's raining ${kind}`,
    icon: ICON[kind],
    group: 'Weather',
    feature: NAME,
    cost: { bodies: 0, draws: 0 },
    footprint: 1,
    spawn: (at): SpawnHandle | null => {
      const s = sys;
      if (!s) return null;
      const follow = at.how === 'front' || at.how === 'command';
      s.start({ kind, seconds: SKYRAIN.duration, at: follow ? null : { x: at.position.x, z: at.position.z } });
      const started = s.stats().rains;
      return {
        get alive() {
          return !!sys?.raining && sys.stats().rains === started;
        },
        get position() {
          return null;
        },
        despawn() {
          if (sys?.raining && sys.stats().rains === started) sys.stop();
        },
      };
    },
  });
}

// ── God menu: Time & Weather ▸ It's raining… ──
const SECTION = "It's raining…";
for (const kind of RAIN_KINDS) {
  registerGodItem({
    id: `${NAME}.${kind}`, tab: 'time', section: SECTION, label: `Rain ${kind}`, icon: ICON[kind], feature: NAME, kind: 'button',
    onPress: () => startFromMenu(kind),
    command: `rain ${kind} for ${SKYRAIN.duration}`,
  });
}
registerGodItem({
  id: `${NAME}.duration`, tab: 'time', section: SECTION, label: 'Rain duration', icon: '⏳', feature: NAME, kind: 'choice',
  options: DUR_OPTS.map((d) => ({ value: String(d), label: `${d} s` })),
  get: () => String(SKYRAIN.duration),
  set: (v) => (SKYRAIN.duration = Math.max(5, Number(v) || 30)),
  command: 'rain cars for 60',
});
registerGodItem({
  id: `${NAME}.area`, tab: 'time', section: SECTION, label: 'Rain area', icon: '🎯', feature: NAME, kind: 'choice',
  options: [{ value: 'me', label: 'Around me' }, { value: 'crosshair', label: 'At the crosshair' }],
  get: () => SKYRAIN.area,
  set: (v) => (SKYRAIN.area = v === 'crosshair' ? 'crosshair' : 'me'),
  command: 'rain cows ahead 80',
});
registerGodItem({
  id: `${NAME}.finale`, tab: 'time', section: SECTION, label: 'Finale now', icon: '🎆', feature: NAME, kind: 'button',
  onPress: () => {
    if (sys && gctx) gctx.events.emit('toast', { text: sys.finaleNow(), ms: 2000 });
  },
  command: 'rain finale now',
});
registerGodItem({
  id: `${NAME}.stop`, tab: 'time', section: SECTION, label: 'Stop the rain', icon: '☀️', feature: NAME, kind: 'button',
  onPress: () => sys?.stop(),
  command: 'rain stop',
});

// ── F06 chaos: a rain over the chosen spot ──
registerChaosEvent({
  id: 'skyrain',
  title: "It's raining…",
  icon: '🌧️',
  feature: NAME,
  weight: 1.2,
  minLevel: 3,
  cooldown: 90,
  place: 'ground',
  range: [60, 260],
  needs: (ctx) => !!ctx.features.skyrain,
  headline: (w) => `It's raining cars ${w.label}`,
  run(_ctx, w, o) {
    const s = sys;
    if (!s || s.raining) return null;
    const kinds: RainKind[] = ['cars', 'cows', 'pianos', 'barrels', 'mix'];
    const v = o.variant && KIND_WORDS[o.variant];
    const kind = v || kinds[Math.floor(Math.random() * kinds.length)];
    const seconds = Math.round(15 + 10 * o.power);
    s.start({ kind, seconds, at: { x: w.position.x, z: w.position.z }, radius: 90 });
    return { duration: seconds + 6, headline: `It's raining ${kind} ${w.label}`, cancel: () => s.stop(true), alive: () => s.raining };
  },
});

// ── video maker ──
const DOC =
  'rain <cars|cows|pianos|barrels|mix> [for S] [here | ahead N | at <place> | at X Z] [radius R] · it rains that for S s ' +
  '(default 30) around you (it follows you, landing ahead of you), or over a fixed spot; landing shadows, whistles, a finale ' +
  'object at S−3 · rain stop · rain finale now · rain (status)';

function rainCommand(args: string[], _raw: string, ctx: GameContext): string {
  const s = sys;
  if (!s) return 'error: skyrain is not running';
  const a0 = args[0];
  if (!a0 || a0 === 'status') {
    const st = s.stats();
    return s.raining ? `raining ${st.kind} t ${st.t}/${st.dur} s, live ${st.live}/${st.cap}` : `not raining (last ${s.lastKind}) · ${DOC}`;
  }
  if (a0 === 'stop' || a0 === 'off' || a0 === 'clear') {
    const was = s.raining;
    s.stop(true);
    return was ? 'rain stopped (landed things stay until they fade)' : 'not raining';
  }
  if (a0 === 'finale') return s.finaleNow();
  const kind = KIND_WORDS[a0];
  if (!kind) return `error: unknown rain "${a0}" · ${DOC}`;
  let seconds = SKYRAIN.duration;
  let radius: number | undefined;
  let at: { x: number; z: number } | null = null;
  const off = ctx.origin.offset;
  for (let i = 1; i < args.length; i++) {
    const w = args[i];
    if (w === 'for' && Number.isFinite(parseFloat(args[i + 1]))) seconds = parseFloat(args[++i]);
    else if (/^\d+(\.\d+)?s$/.test(w)) seconds = parseFloat(w);
    else if (w === 'radius' && Number.isFinite(parseFloat(args[i + 1]))) radius = parseFloat(args[++i]);
    else if (w === 'here') {
      const p = ctx.control.handoff({ position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true });
      at = { x: p.position.x, z: p.position.z };
    } else if (w === 'ahead') {
      const n = Number.isFinite(parseFloat(args[i + 1])) ? parseFloat(args[++i]) : 80;
      const p = ctx.control.handoff({ position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true });
      at = { x: p.position.x + Math.sin(p.yaw) * n, z: p.position.z + Math.cos(p.yaw) * n };
    } else if (w === 'at') {
      const words: string[] = [];
      while (i + 1 < args.length && args[i + 1] !== 'for' && args[i + 1] !== 'radius' && !/^\d+(\.\d+)?s$/.test(args[i + 1])) words.push(args[++i]);
      if (words.length === 2 && words.every((x) => Number.isFinite(parseFloat(x)))) at = { x: parseFloat(words[0]) - off.x, z: parseFloat(words[1]) - off.z };
      else {
        const t = ctx.commands.findTarget(words);
        if (!t) return `error: unknown place "${words.join(' ')}"`;
        at = { x: t.x - off.x, z: t.z - off.z };
      }
    }
  }
  return s.start({ kind, seconds, at, radius });
}

registerAgentCommand('rain', rainCommand, DOC, { feature: NAME, aliases: ['skyrain'] });
registerAgentState(NAME, () => {
  if (!sys) return null;
  const st = sys.stats();
  return { kind: st.kind, t: st.t, live: st.live, landed: st.landed, falling: st.falling, cap: st.cap, chords: st.chords, blasts: st.blasts, bullseyes: st.bullseyes, finales: st.finales };
});

registerCodex({
  id: 'Y02',
  title: "It's raining cars",
  category: 'Weather',
  feature: NAME,
  pitch: 'Cars, cows, pianos or explosive barrels fall from the sky for 30 seconds, wherever you are. Shadows grow where each one is about to land, and the last seconds drop something HUGE.',
  controls: {
    pc: "Tab ▸ Time & Weather ▸ It's raining… (cars / cows / pianos / barrels / mix, duration, area) · U repeats the last rain at the crosshair",
    pad: "GOD ▸ Time & Weather ▸ It's raining…, A / FIRE confirms · AGAIN repeats it",
    phone: "☰ GOD ▸ Time & Weather ▸ It's raining… ▸ tap a kind",
  },
  tryIt: 'sunset; teleport concert; wait 2; rain pianos for 30 here',
});
