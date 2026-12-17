/**
 * T2-N16 · The Void (T2): rub out the ground. Inside a void the roads, terrain and city ground stop existing (the
 * env patch discards them, uniforms.ts), a strata shaft drops 600 m to a bottomless starfield, and everything on it
 * falls in (Fall.ts), then rains back out of a sky mouth 1 km up (Sky return). Hungry voids eat outward; heal grows
 * the ground back from the rim. Files: Void.ts (system, input, hungry, statics, director, HUD), Shapes.ts (capsule
 * union SDF + shader packing), Shaft.ts (walls / floor / sky mouth meshes), Looks.ts (strata / stars / glow
 * materials), Fall.ts (bodies), Sound.ts, hook.ts + uniforms.ts (pure: read by hooks in other lanes' files).
 * Hooks: T3 `world/env/wet.ts` (discard chunk), T6 `fleet/FleetVehicle.ts` (wheel rays), T6 `PlayerVehicle.killFloor`,
 * T8 `ragdolls/system.ts hAt` (no ground inside a void).
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerBookmarkPart, registerCodex, registerGodItem } from '../../game/registry';
import { registerLayoutPart } from '../editor/Library';
import { registerMapAction, type MapTarget } from '../../ui/map/actions';
import { VC } from './config';
import { RUB_ACTION, VoidSystem, type VoidApi } from './Void';

const NAME = 'void';

declare module '../../game/features' {
  interface FeatureMap {
    void: VoidApi;
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** T2-N16: a body fell into a void (LOCAL position). */
    'void.swallowed': { id: number; position: THREE.Vector3; player: boolean };
    /** T2-N16: a body came out of a sky mouth (LOCAL position). */
    'void.returned': { id: number; position: THREE.Vector3; player: boolean };
  }
}

let sys: VoidSystem | null = null;

registerFeature({
  name: NAME,
  ids: ['T2-N16'],
  slot: 'postVehicle',
  order: 9,
  create: (ctx: GameContext) => {
    sys = new VoidSystem(ctx);
    ctx.features.void = sys;
    return sys;
  },
});

/** Menu presses: the menu blocks input this frame, so act on the next one. */
function soon(fn: () => string | undefined): void {
  window.setTimeout(() => {
    const r = fn();
    if (r) sys?.toast(r);
  }, 60);
}

// ─────────────────────────────── god menu: World → Void ───────────────────────────────
const SEC = 'Void';
registerGodItem({ id: 'void.arm', tab: 'world', section: SEC, label: 'Rub out (hold 🕳)', icon: '🕳', feature: NAME, kind: 'toggle', get: () => !!sys?.armed, set: (v) => sys && sys.toast(sys.arm(!!v)), command: 'void arm on' });
registerGodItem({ id: 'void.hole', tab: 'world', section: SEC, label: 'Hole here', icon: '⭕', feature: NAME, kind: 'button', onPress: () => soon(() => (sys ? holeAt(sys, [], NaN) : undefined)), command: 'void hole' });
registerGodItem({ id: 'void.hungry', tab: 'world', section: SEC, label: 'Hungry (rims eat)', icon: '🍽', feature: NAME, kind: 'toggle', get: () => !!sys?.hungry, set: (v) => sys && sys.toast(sys.setHungry(!!v)), command: 'void hungry on' });
registerGodItem({ id: 'void.healNearest', tab: 'world', section: SEC, label: 'Heal nearest', icon: '🩹', feature: NAME, kind: 'button', onPress: () => soon(() => sys?.heal('nearest')), command: 'void heal nearest' });
registerGodItem({ id: 'void.healAll', tab: 'world', section: SEC, label: 'Heal all', icon: '🌱', feature: NAME, kind: 'button', onPress: () => soon(() => sys?.heal('all')), command: 'void heal all' });
registerGodItem({ id: 'void.sky', tab: 'world', section: SEC, label: 'Sky return', icon: '🌌', feature: NAME, kind: 'toggle', get: () => VC.skyReturn, set: (v) => sys && sys.toast(sys.setSkyReturn(!!v)), command: 'void sky on' });
registerGodItem({
  id: 'void.width', tab: 'world', section: SEC, label: 'Brush width', icon: '↔', feature: NAME, kind: 'choice',
  options: VC.widths.map((w) => ({ value: String(w), label: `${w} m` })),
  get: () => String(sys?.width ?? VC.width),
  set: (v) => sys && sys.toast(sys.setWidth(Number(v))),
  command: 'void width 80',
});

// ─────────────────────────────── Codex ───────────────────────────────
registerCodex({
  id: 'T2-N16',
  title: 'The Void',
  pitch: 'Rub out the world. Everything on it falls into the dark, and comes back out of the sky.',
  category: 'God mode',
  feature: NAME,
  controls: {
    pc: 'hold Delete = rub out the ground at the crosshair (sweep the view across a road) · tap Delete = a round hole · mouse wheel while Delete is held = width 10 / 20 / 40 / 80 / 160 m · Shift+Delete = heal the nearest void · Ctrl+Delete = Hungry on / off (rims eat outward: outrun it)',
    pad: 'View + RB (POWER) when the Void was the last god power: hold = rub at the screen centre (right stick aims) · while held: D-pad ↑/↓ width, ← heal nearest, → Hungry',
    phone: '☰ GOD → World → Void: 🕳 Rub out (then hold the 🕳 button and drag the view), ↔ Brush width, ⭕ Hole here, 🍽 Hungry, 🩹 Heal nearest, 🌱 Heal all, 🌌 Sky return · while armed, tap the width chip under the crosshair = the width sheet (10–160 m, Hungry, Sky, Heal) · on the map: draw a line → 🕳 Erase this line, tap ground → 🕳 Hole here',
  },
  actions: [RUB_ACTION, 'god.power'],
  tryIt: 'teleport city; void hole ahead 60 r 40; wait 8',
  caption: { pc: 'Hold Delete and sweep across a busy road', pad: 'View + RB and sweep the view across a road', phone: '☰ → World → Void → 🕳, then hold 🕳' },
  icon: '🕳',
});

registerAgentState(NAME, () => (sys ? sys.json() : { off: true }));

// N16-b · voids ride along in G14 bookmarks and G06 layouts (exact capsules, ABSOLUTE)
registerBookmarkPart(NAME, () => sys?.bookmarkLines() ?? '');
registerLayoutPart(
  NAME,
  () => sys?.bookmarkLines() ?? '',
  (ctx, data) => {
    if (data && ctx.commands.has('void')) ctx.commands.run(data.split('\n').join('; '));
  },
);

// ─────────────────────────────── map ───────────────────────────────
registerMapAction({
  id: 'void.line',
  label: (t: MapTarget) => (t.points && t.points.length >= 2 ? '🕳 Erase this line' : null),
  icon: '🕳',
  targets: ['line'],
  feature: NAME,
  order: 30,
  tone: 'danger',
  toast: 'all',
  aliases: ['erase', 'voidline'],
  doc: 'the Void along the stroke (the brush width): the ground there stops existing, what stands on it falls in',
  run: (t: MapTarget) => {
    const s = sys;
    if (!s) return 'error: the Void is off';
    const pts = t.points ?? [];
    if (pts.length < 2) return 'error: draw a line first';
    const flat: number[] = [];
    for (const p of pts) flat.push(p.ax, p.az);
    return s.line(flat, s.width);
  },
});
registerMapAction({
  id: 'void.hole',
  label: '🕳 Hole here',
  icon: '🕳',
  targets: ['ground', 'place'],
  feature: NAME,
  order: 36,
  tone: 'danger',
  toast: 'all',
  aliases: ['hole'], // T1 hook (HEALTH-1139): 'void' is void.line's alias (duplicate = boot overlay)
  doc: 'a round void (the brush width) on the spot',
  run: (t: MapTarget) => (sys ? sys.hole(t.ax, t.az, sys.width * 0.5) : 'error: the Void is off'),
});

// ─────────────────────────────── commands ───────────────────────────────
const DOC =
  'void hole [here | ahead N | at <ax> <az>] [r R] (none = the crosshair) · void line <ax> <az> <bx> <bz> [w W] · ' +
  'void line ahead N [w W] [len L] (a stripe across your heading) · void rub ahead N [w W] [len L] (a straight rub along it) · ' +
  'void hungry on|off · void sky on|off · void heal [nearest|all|<id>] · void width <m> · void arm [on|off] · void list · ' +
  'void load [hungry] ax:az:bx:bz:r … (exact capsules: what bookmarks / layouts save) · void save (prints those lines) · ' +
  'void sheet [on|off] (the phone width sheet)';

registerAgentCommand('void', (w) => command(w), DOC, { feature: NAME, aliases: ['erase'] });

interface Mods {
  r: number;
  w: number;
  len: number;
  words: string[];
}

function mods(w: string[]): Mods {
  const m: Mods = { r: NaN, w: NaN, len: NaN, words: [] };
  for (let i = 0; i < w.length; i++) {
    const x = w[i];
    const n = Number(w[i + 1]);
    if ((x === 'r' || x === 'radius') && Number.isFinite(n)) (m.r = n), i++;
    else if ((x === 'w' || x === 'width') && Number.isFinite(n)) (m.w = n), i++;
    else if ((x === 'len' || x === 'length') && Number.isFinite(n)) (m.len = n), i++;
    else m.words.push(x);
  }
  return m;
}

const _p = new THREE.Vector3();
const _h = new THREE.Vector3();

/** A hole from the words: here / ahead N / at ax az / (none) the crosshair, else 60 m ahead. */
function holeAt(s: VoidSystem, words: string[], r0: number): string {
  const r = Number.isFinite(r0) ? r0 : s.width * 0.5;
  const w0 = words[0] ?? '';
  if (w0 === 'at') {
    const ax = Number(words[1]), az = Number(words[2]);
    if (!Number.isFinite(ax) || !Number.isFinite(az)) return 'error: void hole at <ax> <az>';
    return s.hole(ax, az, r);
  }
  if (w0 === 'here' || w0 === 'me') {
    const me = s.meAbs(_p);
    return s.hole(me.x, me.z, r);
  }
  if (w0 === 'ahead' || !w0) {
    const n = Number(words[1]);
    if (w0 === 'ahead' || !s.aimAbs(_p)) {
      const d = Number.isFinite(n) && n > 0 ? n : 60;
      const me = s.meAbs(_p);
      const h = s.heading(_h);
      return s.hole(me.x + h.x * d, me.z + h.z * d, r);
    }
    return s.hole(_p.x, _p.z, r);
  }
  return 'error: void hole [here | ahead N | at <ax> <az>] [r R]';
}

function command(w: string[]): string {
  const s = sys;
  if (!s) return 'error: the Void is off';
  const verb = w[0] ?? 'list';
  const m = mods(w.slice(1));
  switch (verb) {
    case 'list':
    case 'status':
    case '':
      return JSON.stringify(s.json());
    case 'hole':
    case 'here':
      return holeAt(s, verb === 'here' ? ['here'] : m.words, m.r);
    case 'line': {
      const width = Number.isFinite(m.w) ? m.w : s.width;
      if (m.words[0] === 'ahead') {
        const n = Number(m.words[1]);
        const d = Number.isFinite(n) ? n : 120;
        const len = Number.isFinite(m.len) ? m.len : 120;
        const me = s.meAbs(_p);
        const h = s.heading(_h);
        const cx = me.x + h.x * d, cz = me.z + h.z * d;
        const rx = -h.z, rz = h.x;
        return s.line([cx - rx * len * 0.5, cz - rz * len * 0.5, cx + rx * len * 0.5, cz + rz * len * 0.5], width);
      }
      const nums = m.words.map(Number);
      if (nums.length < 4 || nums.some((x) => !Number.isFinite(x))) return 'error: void line <ax> <az> <bx> <bz> [w W] | void line ahead N [w W] [len L]';
      return s.line(nums, width);
    }
    case 'rub': {
      const width = Number.isFinite(m.w) ? m.w : s.width;
      const n = Number(m.words[1]);
      const d = m.words[0] === 'ahead' && Number.isFinite(n) ? n : 40;
      const len = Number.isFinite(m.len) ? m.len : 160;
      const me = s.meAbs(_p);
      const h = s.heading(_h);
      return s.rubJob(me.x + h.x * d, me.z + h.z * d, h.x, h.z, len, width);
    }
    case 'hungry':
    case 'eat':
      return s.setHungry(m.words[0] !== 'off' && m.words[0] !== '0');
    case 'sky':
      return s.setSkyReturn(m.words[0] !== 'off' && m.words[0] !== '0');
    case 'heal': {
      const a = m.words[0] ?? 'nearest';
      if (a === 'all' || a === 'nearest') return s.heal(a);
      const id = Number(a.replace('#', ''));
      return Number.isFinite(id) ? s.heal(id) : 'error: void heal [nearest|all|<id>]';
    }
    case 'width':
    case 'w':
      return s.setWidth(Number(m.words[0]));
    case 'arm':
      return s.arm(m.words[0] === undefined ? undefined : m.words[0] !== 'off');
    case 'load':
      return s.load(w.slice(1));
    case 'save':
    case 'bookmark':
      return s.bookmarkLines() || 'no open void';
    case 'sheet':
      if (m.words[0] === 'off') s.closeSheet();
      else {
        if (!s.armed) s.arm(true);
        s.openSheet();
      }
      return m.words[0] === 'off' ? 'sheet closed' : '🕳 width sheet open';
    default:
      return `error: ${DOC}`;
  }
}
