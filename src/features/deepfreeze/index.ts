import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerTargetProvider } from '../../game/registry';
import { G, groups } from '../../core/Physics';
import { playerPose } from '../../game/coreCommands';
import { registerSkyPreset } from '../../world/env/skyOverride';
import { registerChaosEvent } from '../chaos/registry';
import { DF, STRENGTHS, STRENGTH_LABEL, type Strength } from './config';
import { DeepFreeze, type FreezePhase } from './Freeze';

/**
 * T4-N09 · Deep Freeze: a polar blast falls out of the sky as a wall of white haze and diamond dust; where it passes
 * the sea goes still, grey, then white (a drivable ice plain with pressure ridges), traffic and props glaze over under
 * ice shells, people freeze mid-step, towers turn brittle, lava crusts, and a live tsunami stops mid-curl into a
 * drivable ice wave. Everything frozen shatters when you hit it (chains through jams and crowds); Thaw melts it back
 * edge-first and lets the wave finish its break; Flash thaw shatters everything at once.
 * API ctx.features.deepfreeze, command `deepfreeze …`, Codex T4-N09, chaos 'deepfreeze', E08 "the cold" act.
 */

declare module '../../game/features' {
  interface FeatureMap {
    deepfreeze: DeepFreeze;
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** T4-N09: the freeze changed phase. */
    'deepfreeze.phase': { phase: FreezePhase; strength: Strength };
    /** T4-N09: the ice wave froze (height m) / was released. */
    'deepfreeze.wave': { state: 'frozen' | 'released'; height: number };
  }
}

// the sky inside the freeze: pale steel, low glare, white-blue fog, diamond-dust snow
registerSkyPreset({
  id: 'deepfreeze',
  label: '❄️ Deep freeze',
  mode: 'tint',
  tintStrength: 0.8,
  edge: 0.6,
  colors: {
    zenith: '#8fa8bd', skyMid: '#b9cbd9', horizon: '#e6f0f6', fog: '#dce8f1', ground: '#c3d0dc', glow: '#fff4e8',
    sunColor: '#fff3e6', hemiSky: '#d0e2f2', hemiGround: '#a8b8cc', cloudLit: '#f2f6fa', cloudShade: '#94a3b6',
    waterDeep: '#2a4a60', waterMid: '#45697f', waterShallow: '#88aabd',
  },
  mul: { sunIntensity: 0.9, sunSize: 1.7 },
  numbers: { glowStrength: 0.75 },
  weatherFloor: { cover: 0.45, fog: 0.3 },
  weatherCeil: { storm: 0.15 },
  fogFarMul: 1 / 1.8,
  precip: { kind: 'snow', amount: 0.5, color: '#ffffff' },
});

let sys: DeepFreeze | null = null;

registerFeature({
  name: 'deepfreeze',
  ids: ['T4-N09'],
  slot: 'fx',
  order: 7,
  create(ctx: GameContext) {
    const s = new DeepFreeze(ctx);
    sys = s;
    ctx.ui.addButton({
      id: 'deepfreeze.chip',
      slot: 'chip',
      label: 'FROZEN · THAW',
      icon: '❄️',
      modes: 'all',
      priority: 5,
      longPressMs: 600,
      visible: () => !!sys && sys.running,
      onPress: () => sys && say(sys.ctx, sys.phase === 'thaw' ? sys.thaw(true) : sys.thaw(false)),
      onLongPress: () => sys && say(sys.ctx, sys.thaw(true)),
    });
    return s;
  },
});

const _o = new THREE.Vector3();
const _d = new THREE.Vector3();
const _c = new THREE.Vector3();

const say = (ctx: GameContext, r: string): void => {
  ctx.events.emit('toast', { text: r.startsWith('error') ? r.replace(/^error:\s*/, '⚠ ') : `❄️ ${r.replace(/^ok:\s*/, '')}`, ms: 3000 });
};

/** Crosshair on the ground (LOCAL) within 4 km, else the player. */
function crosshair(ctx: GameContext, out: THREE.Vector3): THREE.Vector3 {
  const cam = ctx.engine.camera;
  _o.copy(cam.position);
  cam.getWorldDirection(_d);
  try {
    const hit = ctx.physics.raycast(_o, _d, 4000, groups(G.ALL, G.WORLD));
    if (hit) return out.copy(_o).addScaledVector(_d, hit.toi);
  } catch {
    /* no physics */
  }
  for (let t = 4; t < 4000; t *= 1.2) {
    _c.copy(_o).addScaledVector(_d, t);
    const gy = ctx.world.groundHeightAt(_c.x, _c.z);
    if (_c.y <= gy) return out.set(_c.x, gy, _c.z);
  }
  return out.copy(playerPose(ctx).position);
}

/** `[here|crosshair|ahead [m]|city|at <place>]` → LOCAL point (default `def`). */
function placeOf(ctx: GameContext, w: string[], k0: number, out: THREE.Vector3, def: 'here' | 'crosshair'): string {
  for (let k = k0; k < w.length; k++) {
    const a = w[k];
    if (a === 'here' || a === 'me') {
      out.copy(playerPose(ctx).position);
      return '';
    }
    if (a === 'crosshair' || a === 'aim') {
      crosshair(ctx, out);
      return '';
    }
    if (a === 'ahead') {
      const m = parseFloat(w[k + 1] ?? '');
      const me = playerPose(ctx);
      out.copy(me.position).addScaledVector(me.forward, Number.isFinite(m) ? m : 400);
      return '';
    }
    if (a === 'at') {
      const words = w.slice(k + 1).filter((x) => !/^\d+(\.\d+)?$/.test(x));
      const t = ctx.commands.findTarget(words);
      if (!t) return `error: no place "${words.join(' ')}"`;
      const o = ctx.origin.offset;
      out.set(t.x - o.x, 0, t.z - o.z);
      try {
        out.y = ctx.world.groundHeightAt(out.x, out.z);
      } catch {
        /* keep 0 */
      }
      return '';
    }
    if (a === 'city' || a === 'downtown') {
      const o = ctx.origin.offset;
      out.set(-o.x, 0, -o.z);
      return '';
    }
  }
  if (def === 'crosshair') crosshair(ctx, out);
  else out.copy(playerPose(ctx).position);
  return '';
}

// ── commands (the video maker) ──
const DOC =
  'deepfreeze [snap|freeze|iceage] [here|crosshair|ahead [m]|city|at <place>] · deepfreeze wave [here|at <place>] · deepfreeze thaw · ' +
  'deepfreeze shatter · deepfreeze sea on|off · deepfreeze people on|off · deepfreeze status · deepfreeze clear · ' +
  'T4-N09: a polar blast lands (default: on you) and a frost front (a wall of white haze + diamond dust) rolls out at 80 m/s (ice age 250 m/s) to ' +
  '600 m (snap) / 3 km (freeze) / 12 km (iceage). Inside: pale steel sky, snow on everything, the sea and lakes turn to drivable ice with ' +
  'pressure ridges, cars / traffic / props glaze over under ice shells and stop, people freeze mid-step, towers turn brittle (D01 × 3, windows ' +
  'burst), lava crusts. Hit anything frozen at > 6 m/s and it bursts into ice and parts (chains through jams); your horn cracks the ice 30 m ' +
  'round you. A live tsunami the front reaches freezes into a drivable curling ice wave (face = quarter pipe, barrel, lip); `wave` spawns ' +
  'a 45 m tsunami 2 km out and freezes it as it reaches the beach. `thaw` = 30 s melt (edge first, the wave finishes its break at 70 %), ' +
  '`shatter` = flash thaw: everything frozen bursts within 2 s. e.g. `teleport beach; deepfreeze wave here`, `deepfreeze freeze here; wait 10; deepfreeze shatter`';

registerAgentCommand(
  'deepfreeze',
  (w, _raw, ctx) => {
    const s = sys;
    if (!s) return 'error: deepfreeze not ready';
    const v = w[0] ?? 'freeze';
    if (v === 'status') return JSON.stringify(s.status());
    const st = (STRENGTHS as readonly string[]).includes(v) ? (v as Strength) : v === 'start' || v === 'on' || v === 'cold' ? 'freeze' : v === 'ice' || v === 'age' ? 'iceage' : null;
    if (st) {
      const p = new THREE.Vector3();
      const e = placeOf(ctx, w, 1, p, 'here');
      if (e) return e;
      return s.start(st, p);
    }
    if (v === 'wave' || v === 'tsunami') {
      const p = new THREE.Vector3();
      const e = placeOf(ctx, w, 1, p, 'here');
      if (e) return e;
      return s.freezeTheWave(p);
    }
    if (v === 'thaw' || v === 'melt' || v === 'off' || v === 'stop') return s.thaw(false);
    if (v === 'shatter' || v === 'flash' || v === 'flashthaw') return s.thaw(true);
    if (v === 'sea' || v === 'people') {
      const on = w[1] === 'off' ? false : w[1] === 'on' ? true : !(v === 'sea' ? DF.sea : DF.people);
      if (v === 'sea') DF.sea = on;
      else DF.people = on;
      return `ok: freeze the ${v} ${on ? 'on' : 'off'}`;
    }
    if (v === 'clear' || v === 'cleanup' || v === 'reset') {
      s.cleanup();
      return 'ok: everything frozen released, the ice gone, chunks cleared';
    }
    return `error: ${DOC}`;
  },
  DOC,
  { feature: 'deepfreeze', aliases: ['polarblast', 'iceage'] },
);

registerAgentState('deepfreeze', () => (sys && sys.running ? sys.status() : sys ? { phase: 'idle' } : null));

// "ice wave" / "frozen wave" for teleport / fly … target / the director
registerTargetProvider((words) => {
  const s = sys;
  if (!s) return null;
  const a = words[0], b = words[1];
  if (!((a === 'ice' || a === 'frozen') && (b === 'wave' || b === 'tsunami')) && a !== 'icewave') return null;
  const t = s.waveTarget();
  return t ? { x: t.x, z: t.z, name: 'the frozen wave' } : null;
}, 'deepfreeze');

// ── Tab → Chaos → Deep Freeze ──
const SEC = 'Deep Freeze';
for (const st of STRENGTHS) {
  registerGodItem({
    id: `deepfreeze.${st}`,
    tab: 'chaos',
    section: SEC,
    label: STRENGTH_LABEL[st],
    icon: st === 'iceage' ? '🧊' : st === 'snap' ? '🌬️' : '❄️',
    feature: 'deepfreeze',
    kind: 'button',
    onPress: () => {
      const s = sys;
      if (!s) return;
      const p = crosshair(s.ctx, new THREE.Vector3());
      say(s.ctx, s.start(st, p));
    },
    command: `deepfreeze ${st} crosshair`,
  });
}
registerGodItem({
  id: 'deepfreeze.wave',
  tab: 'chaos',
  section: SEC,
  label: 'Freeze the wave (a tsunami freezes at the beach)',
  icon: '🌊',
  feature: 'deepfreeze',
  kind: 'button',
  onPress: () => {
    const s = sys;
    if (!s) return;
    say(s.ctx, s.freezeTheWave(playerPose(s.ctx).position.clone()));
  },
  command: 'deepfreeze wave here',
});
registerGodItem({
  id: 'deepfreeze.sea',
  tab: 'chaos',
  section: SEC,
  label: 'Freeze the sea',
  icon: '🧊',
  feature: 'deepfreeze',
  kind: 'toggle',
  get: () => DF.sea,
  set: (v) => {
    DF.sea = !!v;
  },
  command: 'deepfreeze sea on',
});
registerGodItem({
  id: 'deepfreeze.people',
  tab: 'chaos',
  section: SEC,
  label: 'Freeze people',
  icon: '🧍',
  feature: 'deepfreeze',
  kind: 'toggle',
  get: () => DF.people,
  set: (v) => {
    DF.people = !!v;
  },
  command: 'deepfreeze people on',
});
registerGodItem({
  id: 'deepfreeze.thaw',
  tab: 'chaos',
  section: SEC,
  label: 'Thaw (30 s melt, the wave finishes its break)',
  icon: '💧',
  feature: 'deepfreeze',
  kind: 'button',
  onPress: () => sys && say(sys.ctx, sys.thaw(false)),
  command: 'deepfreeze thaw',
});
registerGodItem({
  id: 'deepfreeze.flash',
  tab: 'chaos',
  section: SEC,
  label: 'Flash thaw (everything frozen shatters)',
  icon: '💥',
  feature: 'deepfreeze',
  kind: 'button',
  onPress: () => sys && say(sys.ctx, sys.thaw(true)),
  command: 'deepfreeze shatter',
});

// ── chaos: a cold snap / deep freeze (Wild+), thaws after 70 s; Mayhem+ freezes a live tsunami once per session ──
let waveUsed = false;
registerChaosEvent({
  id: 'deepfreeze',
  title: 'Deep freeze',
  icon: '❄️',
  feature: 'deepfreeze',
  weight: 0.2,
  minLevel: 2,
  cooldown: 420,
  place: 'ground',
  favour: false,
  headline: () => 'A polar blast: the city is freezing',
  run(ctx, where, o) {
    const s = sys;
    if (!s || s.running) return null;
    const tsunami = (ctx.features.tsunami?.active ?? 0) > 0;
    let st: Strength = o.variant === 'snap' || o.variant === 'iceage' || o.variant === 'freeze' ? (o.variant as Strength) : Math.random() < 0.5 ? 'snap' : 'freeze';
    let p = where.position;
    if (o.level >= 3 && tsunami && !waveUsed) {
      // the wave freezes: centre on you, 3 km catches the crest near you
      waveUsed = true;
      st = 'freeze';
      p = playerPose(ctx).position.clone();
    }
    const r = s.start(st, p);
    if (r.startsWith('error')) return null;
    s.autoThaw = DF.chaosThaw;
    return { duration: DF.chaosThaw + 35, alive: () => s.running, cancel: () => s.thaw(false) };
  },
});

registerCodex({
  id: 'T4-N09',
  title: 'Deep Freeze',
  pitch: 'Freeze the city in a minute. The sea turns to ice, a tsunami stops mid-curl, and everything frozen shatters when you hit it.',
  category: 'Disasters',
  feature: 'deepfreeze',
  controls: {
    pc: 'Tab → Chaos → Deep Freeze → Cold snap / Deep freeze / Ice age: the polar blast lands at the crosshair. Options: Freeze the wave (a tsunami spawns 2 km out and freezes at the beach), Freeze the sea, Freeze people, Thaw, Flash thaw. Ram anything frozen above 6 m/s to shatter it; H (horn) cracks the ice 30 m round you.',
    pad: 'GOD → Chaos → Deep Freeze → a strength (it lands at the crosshair). The horn cracks the ice round you. Thaw / Flash thaw on the same page.',
    phone: '☰ GOD → Chaos → Deep Freeze → tap a strength. While it is frozen the ❄ FROZEN · THAW chip: tap = thaw, long press = flash thaw (everything shatters).',
  },
  tryIt: 'teleport beach; deepfreeze wave here; wait 14; cam director',
});
