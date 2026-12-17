import * as THREE from 'three';
import type { GameContext, HudButtonHandle } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerSpawnable, registerTargetProvider } from '../../game/registry';
import { G, groups } from '../../core/Physics';
import { playerPose } from '../../game/coreCommands';
import { registerChaosEvent } from '../chaos/registry';
import { BREAK_SIZES, SB, type BreakSize, type PanePlan } from './config';
import { SkybreakSystem } from './Skybreak';

/**
 * T4-N06 · Skybreak: the sky cracks like glass over the crosshair, a web spreads over a quarter of the dome, and
 * stadium-sized panes (sky on one face, stars on the other) fall: edge-first they slice towers, flat they burst into
 * a skating river of blue shards (grip −20 %), in between they plant upright as sky windows (drivable, breakable).
 * The hole shows the void; fly up through it to come out "behind the sky". API ctx.features.skybreak, command
 * `skybreak …`, Codex T4-N06, chaos 'skybreak', E08 finale (Apocalypse.ts, skycrack / moonfall).
 */

declare module '../../game/features' {
  interface FeatureMap {
    skybreak: SkybreakSystem;
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** T4-N06: the sky broke (ABSOLUTE centre). */
    'skybreak.crack': { size: string; x: number; z: number };
    /** T4-N06: a pane came loose (ABSOLUTE home x/z, landing plan). */
    'skybreak.pane': { x: number; z: number; plan: string };
    /** T4-N06: the camera passed through the shell. */
    'skybreak.outside': { on: boolean };
  }
}

let sys: SkybreakSystem | null = null;
let chip: HudButtonHandle | null = null;
let chipT = 0;
let chipLabel = '';

registerFeature({
  name: 'skybreak',
  ids: ['T4-N06'],
  slot: 'fx',
  order: 5,
  create(ctx: GameContext) {
    const s = new SkybreakSystem(ctx);
    sys = s;
    chip = ctx.ui.addButton({
      id: 'skybreak.hole',
      slot: 'chip',
      label: 'HOLE IN THE SKY',
      icon: '🌌',
      modes: 'all',
      priority: 5,
      visible: () => !!sys && sys.holeOpen && !sys.outside,
      onPress: () => {
        const k = sys;
        if (!k) return;
        const h = k.holePoint(new THREE.Vector3());
        if (!h) return;
        if (ctx.game.mode === 'plane' && ctx.planes.active) {
          k.climbAssist = true;
          ctx.planes.setAfterburner?.(true);
          ctx.events.emit('toast', { text: `🌌 Autopilot: climbing to the hole, ${(h.y / 1000).toFixed(1)} km up. Steer toward it.`, ms: 3000 });
        } else ctx.events.emit('toast', { text: `🌌 The hole in the sky is ${(h.y / 1000).toFixed(1)} km up. Get a jet (skybreak climb) and fly through it.`, ms: 3600 });
      },
    });
    const ui = s.uiUpdate.bind(s);
    s.uiUpdate = (realDt: number) => {
      ui(realDt);
      chipT -= realDt;
      if (chipT > 0 || !chip || !sys?.holeOpen) return;
      chipT = 0.5;
      const h = sys.holePoint(_h);
      if (!h) return;
      const me = playerPose(ctx).position;
      const up = Math.max(0, h.y - me.y);
      const lbl = `HOLE IN THE SKY ↑ ${(up / 1000).toFixed(1)} km`;
      if (lbl !== chipLabel) {
        chipLabel = lbl;
        chip.setLabel(lbl);
      }
    };
    return s;
  },
});

const _h = new THREE.Vector3();
const _o = new THREE.Vector3();
const _d = new THREE.Vector3();
const _c = new THREE.Vector3();

const say = (ctx: GameContext, r: string): void => {
  ctx.events.emit('toast', { text: r.startsWith('error') ? r.replace(/^error:\s*/, '⚠ ') : `🌌 ${r.replace(/^ok:\s*/, '')}`, ms: 2800 });
};

/**
 * The break's ground centre from the crosshair: a ground hit within 3 km, else (looking up into the sky) the point
 * under where the view ray reaches the shell height, ≤ 2.5 km out. LOCAL.
 */
function skyAim(ctx: GameContext, out: THREE.Vector3): THREE.Vector3 {
  const cam = ctx.engine.camera;
  _o.copy(cam.position);
  cam.getWorldDirection(_d);
  try {
    const hit = ctx.physics.raycast(_o, _d, 3000, groups(G.ALL, G.WORLD));
    if (hit && _d.y < 0.35) return out.copy(_o).addScaledVector(_d, hit.toi);
  } catch {
    /* no physics */
  }
  const me = playerPose(ctx).position;
  const hl = Math.sqrt(_d.x * _d.x + _d.z * _d.z);
  if (hl < 1e-3) return out.copy(me);
  const el = Math.atan2(_d.y, hl);
  const dist = el > 0.05 ? Math.min(2500, (SB.shellR * 0.75) / Math.tan(el)) : 2500;
  return out.set(me.x + (_d.x / hl) * dist, 0, me.z + (_d.z / hl) * dist);
}

/** Crosshair on the ground (LOCAL), else 150 m ahead. */
function crosshair(ctx: GameContext, out: THREE.Vector3): THREE.Vector3 {
  const cam = ctx.engine.camera;
  _o.copy(cam.position);
  cam.getWorldDirection(_d);
  try {
    const hit = ctx.physics.raycast(_o, _d, 2500, groups(G.ALL, G.WORLD));
    if (hit) return out.copy(_o).addScaledVector(_d, hit.toi);
  } catch {
    /* no physics */
  }
  for (let t = 4; t < 2500; t *= 1.2) {
    _c.copy(_o).addScaledVector(_d, t);
    const gy = ctx.world.groundHeightAt(_c.x, _c.z);
    if (_c.y <= gy) return out.set(_c.x, gy, _c.z);
  }
  const me = playerPose(ctx);
  return out.copy(me.position).addScaledVector(me.forward, 150);
}

const SIZE_WORDS: Record<string, BreakSize> = { chip: 'chip', small: 'chip', crack: 'crack', medium: 'crack', shatter: 'shatter', big: 'shatter', huge: 'shatter', all: 'shatter' };
const PLANS: readonly PanePlan[] = ['flat', 'edge', 'plant'];

/** Parse `[here|ahead [m]|crosshair|at <place>]` → LOCAL point (default: the sky above the crosshair). */
function placeOf(ctx: GameContext, w: string[], k0: number, out: THREE.Vector3, dflt: 'sky' | 'ground'): string {
  let set = false;
  for (let k = k0; k < w.length; k++) {
    const a = w[k];
    if (a === 'here' || a === 'me') {
      out.copy(playerPose(ctx).position);
      set = true;
    } else if (a === 'crosshair' || a === 'aim') {
      crosshair(ctx, out);
      set = true;
    } else if (a === 'ahead') {
      const m = parseFloat(w[k + 1] ?? '');
      if (Number.isFinite(m)) k++;
      const me = playerPose(ctx);
      out.copy(me.position).addScaledVector(me.forward, Number.isFinite(m) ? m : 300);
      set = true;
    } else if (a === 'at') {
      const t = ctx.commands.findTarget(w.slice(k + 1));
      if (!t) return `error: no place "${w.slice(k + 1).join(' ')}"`;
      const o = ctx.origin.offset;
      out.set(t.x - o.x, 0, t.z - o.z);
      return '';
    } else if (a === 'city' || a === 'downtown') {
      const o = ctx.origin.offset;
      out.set(-o.x, 0, -o.z);
      set = true;
    }
  }
  if (!set) {
    if (dflt === 'sky') skyAim(ctx, out);
    else crosshair(ctx, out);
  }
  return '';
}

// ── commands (the video maker) ──
const DOC =
  'skybreak [chip|crack|shatter] [here|ahead [m]|crosshair|city|at <place>] · skybreak pane [here|ahead [m]|crosshair|at <place>] [flat|edge|plant] · ' +
  'skybreak heal · skybreak keep on|off · skybreak nightside on|off · skybreak climb · skybreak clear · skybreak status · T4-N06: the sky cracks ' +
  'like glass (a web over 9° / 25° / 45° of a 4 km dome around the point), then 1 / 12 / 40 stadium-sized panes (≈ 80–400 m, sky on one ' +
  'face, stars on the other) fall ~14 s: edge-first they slice towers (the top slides off), flat they burst into a skating river of blue ' +
  'shards (grip −20 %), in between they plant upright as drivable, breakable sky windows. The hole shows the void; fly up through it ' +
  '(`skybreak climb` = a jet 800 m under it on autopilot) to come out behind the sky. Default place: the sky above the crosshair. ' +
  'e.g. `skybreak crack here`, `skybreak shatter city`, `skybreak pane ahead 200 flat`, `skybreak climb`';

registerAgentCommand(
  'skybreak',
  (w, _raw, ctx) => {
    const s = sys;
    if (!s) return 'error: skybreak not ready';
    const v = w[0] ?? 'crack';
    if (v === 'status') return JSON.stringify(s.status());
    if (v === 'clear' || v === 'restore' || v === 'off') {
      s.clearAll();
      return 'ok: the sky is whole again (panes and shards cleared; damage stays)';
    }
    if (v === 'heal') return s.heal();
    if (v === 'keep') {
      s.keepHole = w[1] === 'off' ? false : w[1] === 'on' ? true : !s.keepHole;
      return `ok: the hole ${s.keepHole ? 'stays open' : `closes ${SB.holeKeepS} s after the last pane`}`;
    }
    if (v === 'nightside' || v === 'night') {
      s.nightUp = w[1] === 'off' ? false : w[1] === 'on' ? true : !s.nightUp;
      return `ok: flat panes land ${s.nightUp ? 'starry side up' : 'sky side up'}`;
    }
    if (v === 'climb') {
      void s.climb().then((r) => say(ctx, r));
      return s.holePoint(_h) ? 'ok: climbing: a jet under the hole, autopilot nose-up through it (report follows as a toast)' : 'error: no hole in the sky yet (skybreak crack, wait for a pane to fall)';
    }
    if (v === 'pane') {
      const p = new THREE.Vector3();
      const e = placeOf(ctx, w, 1, p, 'ground');
      if (e) return e;
      const plan = (w.find((a) => PLANS.includes(a as PanePlan)) as PanePlan | undefined) ?? null;
      return s.pane(p.x, p.z, plan);
    }
    const size = SIZE_WORDS[v] ?? 'crack';
    const p = new THREE.Vector3();
    const e = placeOf(ctx, w, SIZE_WORDS[v] ? 1 : 0, p, 'sky');
    if (e) return e;
    return s.crack(p.x, p.z, size);
  },
  DOC,
  { feature: 'skybreak', aliases: ['skycrack'] },
);

registerAgentState('skybreak', () => (sys ? sys.status() : null));

// "the hole" / "sky hole" for fly … target / teleport
registerTargetProvider((words) => {
  const s = sys;
  if (!s) return null;
  const w0 = words[0];
  if (w0 !== 'hole' && !(w0 === 'sky' && words[1] === 'hole') && w0 !== 'skybreak') return null;
  const h = s.holePoint(_h);
  if (!h) return null;
  return { x: h.x, z: h.z, name: 'the hole in the sky' };
}, 'skybreak');

// ── Spawn → Sky pane (crosshair; U repeats) ──
registerSpawnable({
  id: 'skybreak.pane',
  name: 'Sky pane (a stadium of sky falls here)',
  icon: '🌌',
  group: 'Disasters',
  feature: 'skybreak',
  cost: { bodies: 0, draws: 3 },
  footprint: 300,
  spawn(at) {
    const s = sys;
    if (!s) return null;
    const r = s.pane(at.position.x, at.position.z);
    if (r.startsWith('error')) return null;
    say(s.ctx, r);
    return {
      get alive() {
        return !!s.brk || s.slots.some((p) => p.st !== 0);
      },
      get position() {
        return at.position;
      },
      despawn() {
        s.clearAll();
      },
    };
  },
});

// ── Tab → Chaos → Skybreak ──
const SIZE_LABEL: Record<BreakSize, string> = { chip: 'Chip: 1 pane', crack: 'Crack: 12 panes', shatter: 'Shatter the sky: 40 panes' };
for (const size of BREAK_SIZES) {
  registerGodItem({
    id: `skybreak.${size}`,
    tab: 'chaos',
    section: 'Skybreak',
    label: `${SIZE_LABEL[size]} (the sky above the crosshair)`,
    icon: size === 'shatter' ? '🌌' : size === 'crack' ? '🪟' : '✨',
    feature: 'skybreak',
    kind: 'button',
    onPress: () => {
      const s = sys;
      if (!s) return;
      const p = skyAim(s.ctx, new THREE.Vector3());
      say(s.ctx, s.crack(p.x, p.z, size));
    },
    command: `skybreak ${size}`,
  });
}
registerGodItem({
  id: 'skybreak.heal',
  tab: 'chaos',
  section: 'Skybreak',
  label: 'Heal the sky (panes fly home, cracks close)',
  icon: '🩹',
  feature: 'skybreak',
  kind: 'button',
  onPress: () => sys && say(sys.ctx, sys.heal()),
  command: 'skybreak heal',
});
registerGodItem({
  id: 'skybreak.keep',
  tab: 'chaos',
  section: 'Skybreak',
  label: 'Keep the hole open',
  icon: '🕳️',
  feature: 'skybreak',
  kind: 'toggle',
  get: () => !!sys?.keepHole,
  set: (v) => {
    if (sys) sys.keepHole = !!v;
  },
  command: 'skybreak keep on',
});
registerGodItem({
  id: 'skybreak.night',
  tab: 'chaos',
  section: 'Skybreak',
  label: 'Night side up (flat panes land starry side up)',
  icon: '🌃',
  feature: 'skybreak',
  kind: 'toggle',
  get: () => !!sys?.nightUp,
  set: (v) => {
    if (sys) sys.nightUp = !!v;
  },
  command: 'skybreak nightside on',
});
registerGodItem({
  id: 'skybreak.climb',
  tab: 'chaos',
  section: 'Skybreak',
  label: 'Fly through the hole (jet + autopilot)',
  icon: '🚀',
  feature: 'skybreak',
  kind: 'button',
  onPress: () => {
    const s = sys;
    if (!s) return;
    void s.climb().then((r) => say(s.ctx, r));
  },
  command: 'skybreak climb',
});
registerGodItem({
  id: 'skybreak.clear',
  tab: 'chaos',
  section: 'Skybreak',
  label: 'Clear the sky',
  icon: '🧹',
  feature: 'skybreak',
  kind: 'button',
  onPress: () => {
    sys?.clearAll();
    if (sys) say(sys.ctx, 'ok: the sky is whole again');
  },
  command: 'skybreak clear',
});

// ── chaos: the sky cracks somewhere near you (Wild+, rare) ──
registerChaosEvent({
  id: 'skybreak',
  title: 'The sky cracks',
  icon: '🌌',
  feature: 'skybreak',
  weight: 0.3,
  minLevel: 2,
  cooldown: 300,
  place: 'ground',
  range: SB.chaosRange,
  rangeFlying: SB.chaosRange,
  favour: false,
  headline: (w) => `The sky cracked ${w.label}`,
  run(_ctx, where, o) {
    const s = sys;
    if (!s) return null;
    const size: BreakSize = o.variant && SIZE_WORDS[o.variant] ? SIZE_WORDS[o.variant] : o.level >= 4 && o.power > 1.4 ? 'shatter' : 'crack';
    const r = s.crack(where.position.x, where.position.z, size);
    if (r.startsWith('error')) return null;
    const id = s.brk?.id ?? 0;
    return { duration: 60, alive: () => !!s.brk && s.brk.id === id, cancel: () => s.heal() };
  },
});

registerCodex({
  id: 'T4-N06',
  title: 'Skybreak',
  pitch: 'The sky cracks like glass. Stadium-sized panes of blue fall and slice the city. Fly through the hole.',
  category: 'Disasters',
  feature: 'skybreak',
  controls: {
    pc: 'Tab → Chaos → Skybreak → Chip / Crack / Shatter the sky: the impact is the sky above the crosshair. Tab → Spawn → Disasters → Sky pane: one pane falls on the crosshair (U repeats). Page options: Heal the sky, Keep the hole, Night side up, Fly through the hole.',
    pad: 'GOD → Chaos → Skybreak; Spawn → Sky pane, FIRE drops a pane at the crosshair.',
    phone: '☰ GOD → Chaos → Skybreak → tap a size. While a hole is open a 🌌 HOLE IN THE SKY chip shows how high it is: tap it in a plane to climb through on autopilot.',
  },
  tryIt: 'skybreak crack here; wait 20; skybreak climb',
});
