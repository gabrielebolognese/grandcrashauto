import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerSpawnable, registerTargetProvider } from '../../game/registry';
import { G, groups } from '../../core/Physics';
import { playerPose } from '../../game/coreCommands';
import { registerChaosEvent } from '../chaos/registry';
import { STRENGTHS, SS, type StormStrength } from './config';
import { SolarStorm, type StormPhase } from './SolarStorm';

/**
 * T4-N05 · Solar storm: the sun flares copper-white, the radio dies into static, then aurora curtains come down in
 * broad daylight to a few hundred metres over the roofs (fly through them: crackle, HUD static, an engine cough), the
 * grid blows street by street in chains of blue transformer bangs and whole towns go dark, cars stall, sky traffic
 * loses engines, satellites fall burning, and on Carrington the orbital station comes down in four pieces: golden
 * wings fluttering down like leaves, the core skipping across the suburbs. API ctx.features.solarstorm, command
 * `solarstorm …`, Codex T4-N05, chaos 'solarstorm', E08 act-0 flare (Apocalypse.ts).
 */

declare module '../../game/features' {
  interface FeatureMap {
    solarstorm: SolarStorm;
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** T4-N05: the storm changed phase ('flare' | 'arrival' | 'main' | 'fade' | 'idle'). */
    'solarstorm.phase': { phase: StormPhase; strength: StormStrength };
  }
}

let sys: SolarStorm | null = null;

registerFeature({
  name: 'solarstorm',
  ids: ['T4-N05'],
  slot: 'fx',
  order: 6,
  create(ctx: GameContext) {
    const s = new SolarStorm(ctx);
    sys = s;
    s.chip = ctx.ui.addButton({
      id: 'solarstorm.chip',
      slot: 'chip',
      label: 'GEOMAGNETIC STORM · G5',
      icon: '☀️',
      modes: 'all',
      priority: 5,
      visible: () => !!sys && (sys.running || sys.station.active || sys.restoredT > 0),
      onPress: () => {
        const k = sys;
        if (!k) return;
        if (k.station.active) {
          const r = k.watchStation();
          if (r.startsWith('error')) say(ctx, r);
          return;
        }
        say(ctx, `${k.phase} · ${k.cascade.stats.cascades} cascades · ${k.sats.stats.fallen} satellites`);
      },
    });
    return s;
  },
});

const _o = new THREE.Vector3();
const _d = new THREE.Vector3();
const _c = new THREE.Vector3();

const say = (ctx: GameContext, r: string): void => {
  ctx.events.emit('toast', { text: r.startsWith('error') ? r.replace(/^error:\s*/, '⚠ ') : `☀️ ${r.replace(/^ok:\s*/, '')}`, ms: 2800 });
};

/** Crosshair on the ground (LOCAL), else 300 m ahead. */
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
  const me = playerPose(ctx);
  return out.copy(me.position).addScaledVector(me.forward, 300);
}

/** Parse `[here|ahead [m]|crosshair|city|at <place>]` → LOCAL point (default: the crosshair). */
function placeOf(ctx: GameContext, w: string[], k0: number, out: THREE.Vector3): string {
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
      out.copy(me.position).addScaledVector(me.forward, Number.isFinite(m) ? m : 600);
      return '';
    }
    if (a === 'at') {
      const words = w.slice(k + 1).filter((x) => !/^\d+(\.\d+)?$/.test(x));
      const t = ctx.commands.findTarget(words);
      if (!t) return `error: no place "${words.join(' ')}"`;
      const o = ctx.origin.offset;
      out.set(t.x - o.x, 0, t.z - o.z);
      return '';
    }
    if (a === 'city' || a === 'downtown') {
      const o = ctx.origin.offset;
      out.set(-o.x, 0, -o.z);
      return '';
    }
  }
  crosshair(ctx, out);
  return '';
}

// ── commands (the video maker) ──
const DOC =
  'solarstorm [flare|storm|carrington] · solarstorm low on|off · solarstorm cascade [here] · solarstorm sat [here|ahead [m]|crosshair|city|at <place>] · ' +
  'solarstorm station [here|ahead [m]|crosshair|city|at <place>] [seconds] · solarstorm watch · solarstorm end [now] · solarstorm clear · solarstorm status · ' +
  'T4-N05: the sun flares (white flash, copper sun), 8 s later the radio dies into static, then aurora curtains come down in daylight (green hem, ' +
  'magenta top, 250–900 m up; `low on` = 120 m over the roofs: fly through one = crackle, HUD static, maybe an engine cough). The grid blows in ' +
  'transformer cascades (blue bangs running down a street / pylon line every 6–14 s; 2 in a district black it out block by block), cars stall, ' +
  'sky planes lose engines, satellites streak in from the west and land burning (within 3 km: real wrecks + fluttering wings). Carrington (or ' +
  '`station`) brings the orbital station down: 4 burning pieces, 6 golden wings fluttering ~40 s into drivable slabs, the core skipping 3× ' +
  '(blasts, craters, collapses) and ploughing a 200 m furrow. Flare = half length, no station; Carrington = 1.5× and the station. ' +
  'e.g. `solarstorm storm`, `solarstorm low on`, `solarstorm cascade here`, `solarstorm station city 20`';

registerAgentCommand(
  'solarstorm',
  (w, _raw, ctx) => {
    const s = sys;
    if (!s) return 'error: solarstorm not ready';
    const v = w[0] ?? 'storm';
    if (v === 'status') return JSON.stringify(s.status());
    if ((STRENGTHS as readonly string[]).includes(v) || v === 'start' || v === 'on') {
      const st: StormStrength = (STRENGTHS as readonly string[]).includes(v) ? (v as StormStrength) : 'storm';
      if (w.includes('low')) s.setLow(true);
      return s.start(st);
    }
    if (v === 'end' || v === 'stop' || v === 'off') return s.end(w[1] === 'now');
    if (v === 'low') {
      const on = w[1] === 'off' ? false : w[1] === 'on' ? true : !s.low;
      s.setLow(on);
      return `ok: low aurora ${on ? 'on: the curtains hang 120 m over the roofs' : 'off: the curtains hang 250–900 m up'}${s.running ? '' : ' (start a storm to see them)'}`;
    }
    if (v === 'cascade' || v === 'grid') {
      const here = w.includes('here');
      const p = here ? playerPose(ctx).position.clone() : undefined;
      return s.cascade.start(p, here);
    }
    if (v === 'sat' || v === 'satellite') {
      const p = new THREE.Vector3();
      const e = placeOf(ctx, w, 1, p);
      if (e) return e;
      const o = ctx.origin.offset;
      return s.sats.drop(p.x + o.x, p.z + o.z, 1);
    }
    if (v === 'station' || v === 'iss' || v === 'deorbit') {
      const p = new THREE.Vector3();
      const e = placeOf(ctx, w, 1, p);
      if (e) return e;
      const n = w.map((x) => parseFloat(x)).find((x) => Number.isFinite(x) && x > 0 && !w.includes('ahead'));
      const secs = n !== undefined ? Math.max(8, Math.min(300, n)) : SS.stationCountdown;
      const o = ctx.origin.offset;
      return s.station.launch(p.x + o.x, p.z + o.z, secs);
    }
    if (v === 'watch' || v === 'film') return s.watchStation();
    if (v === 'clear' || v === 'cleanup') {
      s.clearWrecks();
      return 'ok: satellite wrecks, wing slabs and the hulk cleared';
    }
    return `error: ${DOC}`;
  },
  DOC,
  { feature: 'solarstorm', aliases: ['sunstorm', 'geostorm'] },
);

registerAgentState('solarstorm', () => (sys ? sys.status() : null));

// "the station" for fly … target / teleport
registerTargetProvider((words) => {
  const s = sys;
  if (!s || !s.station.active) return null;
  const w0 = words[0];
  if (w0 !== 'station' && w0 !== 'solarstorm' && !(w0 === 'space' && words[1] === 'station')) return null;
  return { x: s.station.tx, z: s.station.tz, name: 'the station impact point' };
}, 'solarstorm');

// ── Spawn → Falling satellite / Station deorbit (crosshair; U repeats) ──
registerSpawnable({
  id: 'solarstorm.sat',
  name: 'Falling satellite',
  icon: '🛰️',
  group: 'Disasters',
  feature: 'solarstorm',
  cost: { bodies: 3, draws: 2 },
  footprint: 40,
  spawn(at) {
    const s = sys;
    if (!s) return null;
    const o = s.ctx.origin.offset;
    say(s.ctx, s.sats.drop(at.position.x + o.x, at.position.z + o.z, 1));
    return {
      get alive() {
        return s.sats.falling > 0;
      },
      get position() {
        return at.position;
      },
      despawn() {
        s.sats.stopFalling();
      },
    };
  },
});
registerSpawnable({
  id: 'solarstorm.station',
  name: 'Station deorbit (the core lands here in 60 s)',
  icon: '☄️',
  group: 'Disasters',
  feature: 'solarstorm',
  cost: { bodies: 0, draws: 2 },
  footprint: 600,
  spawn(at) {
    const s = sys;
    if (!s) return null;
    const o = s.ctx.origin.offset;
    const r = s.station.launch(at.position.x + o.x, at.position.z + o.z, SS.stationCountdown);
    say(s.ctx, r);
    if (r.startsWith('error')) return null;
    return {
      get alive() {
        return s.station.active;
      },
      get position() {
        return at.position;
      },
      despawn() {
        s.station.abort();
      },
    };
  },
});

// ── Tab → Chaos → Solar storm ──
const LABEL: Record<StormStrength, string> = {
  flare: 'Flare (half length, no station)',
  storm: 'Storm (curtains, cascades, satellites)',
  carrington: 'Carrington (1.5×, the station falls)',
};
for (const st of STRENGTHS) {
  registerGodItem({
    id: `solarstorm.${st}`,
    tab: 'chaos',
    section: 'Solar storm',
    label: LABEL[st],
    icon: st === 'carrington' ? '☄️' : st === 'storm' ? '🟩' : '☀️',
    feature: 'solarstorm',
    kind: 'button',
    onPress: () => sys && say(sys.ctx, sys.start(st)),
    command: `solarstorm ${st}`,
  });
}
registerGodItem({
  id: 'solarstorm.low',
  tab: 'chaos',
  section: 'Solar storm',
  label: 'Low aurora (curtains down to the rooftops)',
  icon: '🌌',
  feature: 'solarstorm',
  kind: 'toggle',
  get: () => !!sys?.low,
  set: (v) => sys?.setLow(!!v),
  command: 'solarstorm low on',
});
registerGodItem({
  id: 'solarstorm.cascade',
  tab: 'chaos',
  section: 'Solar storm',
  label: 'Grid cascade here (the nearest street blows)',
  icon: '⚡',
  feature: 'solarstorm',
  kind: 'button',
  onPress: () => {
    const s = sys;
    if (!s) return;
    say(s.ctx, s.cascade.start(playerPose(s.ctx).position.clone(), true));
  },
  command: 'solarstorm cascade here',
});
registerGodItem({
  id: 'solarstorm.end',
  tab: 'chaos',
  section: 'Solar storm',
  label: 'End storm (lights back town by town)',
  icon: '💡',
  feature: 'solarstorm',
  kind: 'button',
  onPress: () => sys && say(sys.ctx, sys.end()),
  command: 'solarstorm end',
});

// ── chaos: a storm (Wild+), Carrington on Apocalypse ──
registerChaosEvent({
  id: 'solarstorm',
  title: 'Solar storm',
  icon: '☀️',
  feature: 'solarstorm',
  weight: 0.35,
  minLevel: 2,
  cooldown: 480,
  place: 'ground',
  favour: false,
  headline: () => 'A solar storm hits: the grid is failing',
  run(_ctx, _where, o) {
    const s = sys;
    if (!s || s.running) return null;
    const st: StormStrength = o.variant && (STRENGTHS as readonly string[]).includes(o.variant) ? (o.variant as StormStrength) : o.level >= 4 ? 'carrington' : 'storm';
    const r = s.start(st);
    if (r.startsWith('error')) return null;
    return { duration: 120, alive: () => s.running, cancel: () => s.end() };
  },
});

registerCodex({
  id: 'T4-N05',
  title: 'Solar storm',
  pitch: 'Daylight aurora, a power grid blowing up street by street, and a space station falling on the suburbs.',
  category: 'Disasters',
  feature: 'solarstorm',
  controls: {
    pc: 'Tab → Chaos → Solar storm → Flare / Storm / Carrington: it starts now around you. Options: Low aurora (curtains down to the roofs), Grid cascade here, End storm. Tab → Spawn → Disasters → Falling satellite / Station deorbit at the crosshair (U repeats).',
    pad: 'GOD → Chaos → Solar storm; Spawn → Falling satellite / Station deorbit, FIRE places it at the crosshair.',
    phone: '☰ GOD → Chaos → Solar storm → tap a strength. While the station is incoming the ☄ STATION 0:42 chip counts down: tap it for the director camera on the core.',
  },
  tryIt: 'night; teleport downtown; solarstorm storm; solarstorm low on; wait 22; solarstorm cascade here',
});
