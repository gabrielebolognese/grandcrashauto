import * as THREE from 'three';
import type { GameContext, HudButtonHandle } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerSpawnable, registerTargetProvider } from '../../game/registry';
import { G, groups } from '../../core/Physics';
import { playerPose } from '../../game/coreCommands';
import { registerChaosEvent } from '../chaos/registry';
import { RC, RIFT_SIZES, type RiftSize } from './config';
import { RiftSystem } from './RiftSystem';

/**
 * T4-N04 · Rift: a seeded line unzips into a 10–120 m wide, 400 m deep chasm with magma at the bottom, widening for
 * up to 70 s; the ground over the gap vanishes (patched ground materials discard it), bodies fall in, edge buildings
 * come down, decks break, the sea pours in at the coast, and a JUMP IT ring shows where the gap is still narrow enough
 * to clear at your speed (slow-mo under-cam on a clear). API `ctx.features.rift`, command `rift …`, Codex T4-N04,
 * chaos 'rift', E08 act 2 (Apocalypse.ts).
 */

declare module '../../game/features' {
  interface FeatureMap {
    rift: RiftSystem;
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** T4-N04: a rift started (ABSOLUTE origin). */
    'rift.open': { id: number; size: string; x: number; z: number; sea: boolean };
    /** T4-N04: the sea started pouring in (ABSOLUTE coast point). */
    'rift.sea': { id: number; x: number; z: number };
    /** T4-N04: a body went over the edge. */
    'rift.fall': { id: number; player: boolean };
    /** T4-N04: a deck crossing the line broke. */
    'rift.deck': { id: number };
    /** T4-N04: a rift slammed shut. */
    'rift.close': { id: number };
    /** T4-N04: the player cleared a gap (takeoff → landing, m). */
    'rift.run': { id: number; distance: number };
  }
}

let sys: RiftSystem | null = null;
let chip: HudButtonHandle | null = null;
let ctxBtn: HudButtonHandle | null = null;
let chipT = 0;
let chipLabel = '';
/** God-page options. */
const opts = { city: false, sea: false };

registerFeature({
  name: 'rift',
  ids: ['T4-N04'],
  slot: 'preVehicle',
  order: 3,
  create(ctx: GameContext) {
    const s = new RiftSystem(ctx);
    sys = s;
    const label = (): string => {
      const r = s.run;
      return r.clear ? `JUMP IT · ${Math.round(r.gap)} m` : `JUMP IT · need ${Math.round(r.need * 3.6)} km/h`;
    };
    const info = (): void => {
      const r = s.run;
      if (!r.active) return;
      ctx.events.emit('toast', { text: `⤴ Gap ${Math.round(r.gap)} m, ${Math.round(r.dist)} m ahead: ${r.clear ? 'you can clear it, keep the speed!' : `you need ${Math.round(r.need * 3.6)} km/h (turbo!)`}`, ms: 3000 });
    };
    chip = ctx.ui.addButton({ id: 'rift.jump', slot: 'chip', label: 'JUMP IT', icon: '⤴', modes: ['car'], priority: 6, visible: () => s.run.active, onPress: info });
    ctxBtn = ctx.ui.addButton({ id: 'rift.jumpit', slot: 'context', label: 'JUMP IT', icon: '⤴', modes: ['car'], priority: 4, touchOnly: true, visible: () => s.run.active, onPress: info });
    const ui = (realDt: number): void => {
      chipT -= realDt;
      if (chipT > 0 || !s.run.active) return;
      chipT = 0.25;
      const l = label();
      if (l !== chipLabel) {
        chipLabel = l;
        chip?.setLabel(l);
        ctxBtn?.setLabel(l);
      }
    };
    s.uiUpdate = ui;
    return s;
  },
});

const _o = new THREE.Vector3();
const _d = new THREE.Vector3();
const _c = new THREE.Vector3();

const say = (ctx: GameContext, r: string): void => {
  ctx.events.emit('toast', { text: r.startsWith('error') ? r.replace(/^error:\s*/, '⚠ ') : `⚡ ${r.replace(/^ok:\s*/, '')}`, ms: 2800 });
};

/** Crosshair on the ground (LOCAL), else 300 m ahead. */
function crosshair(ctx: GameContext, out: THREE.Vector3): THREE.Vector3 {
  const cam = ctx.engine.camera;
  _o.copy(cam.position);
  cam.getWorldDirection(_d);
  try {
    const hit = ctx.physics.raycast(_o, _d, 3000, groups(G.ALL, G.WORLD));
    if (hit) return out.copy(_o).addScaledVector(_d, hit.toi);
  } catch {
    /* no physics */
  }
  for (let t = 4; t < 3000; t *= 1.2) {
    _c.copy(_o).addScaledVector(_d, t);
    const gy = ctx.world.groundHeightAt(_c.x, _c.z);
    if (_c.y <= gy) return out.set(_c.x, gy, _c.z);
  }
  const me = playerPose(ctx);
  return out.copy(me.position).addScaledVector(me.forward, 300);
}

/** The camera's right vector on the ground (the line crosses where you look). */
function camRight(ctx: GameContext): { x: number; z: number } {
  ctx.engine.camera.getWorldDirection(_d);
  const l = Math.sqrt(_d.x * _d.x + _d.z * _d.z);
  if (l < 1e-3) return { x: 1, z: 0 };
  return { x: -_d.z / l, z: _d.x / l };
}

const SIZE_WORDS: Record<string, RiftSize> = {
  crack: 'crack', small: 'crack', rift: 'rift', medium: 'rift', continental: 'continental', huge: 'continental', big: 'continental', mega: 'continental',
};

function openCmd(ctx: GameContext, s: RiftSystem, w: string[]): string {
  let size: RiftSize = 'rift';
  let city = opts.city, sea = opts.sea;
  const p = new THREE.Vector3();
  let placed = false;
  let dir = camRight(ctx);
  for (let k = 0; k < w.length; k++) {
    const a = w[k];
    if (SIZE_WORDS[a]) size = SIZE_WORDS[a];
    else if (a === 'sea' || a === 'pour') sea = true;
    else if (a === 'dry') sea = false;
    else if (a === 'city' || a === 'downtown') city = true;
    else if (a === 'here' || a === 'me') {
      const me = playerPose(ctx);
      p.copy(me.position);
      dir = { x: -me.forward.z, z: me.forward.x };
      placed = true;
    } else if (a === 'ahead') {
      const m = parseFloat(w[k + 1] ?? '');
      if (Number.isFinite(m)) k++;
      const me = playerPose(ctx);
      p.copy(me.position).addScaledVector(me.forward, Number.isFinite(m) ? m : 200);
      dir = { x: -me.forward.z, z: me.forward.x };
      placed = true;
    } else if (a === 'crosshair' || a === 'aim') {
      crosshair(ctx, p);
      placed = true;
    } else if (a === 'at') {
      const t = ctx.commands.findTarget(w.slice(k + 1));
      if (!t) return `error: no place "${w.slice(k + 1).join(' ')}"`;
      const o = ctx.origin.offset;
      p.set(t.x - o.x, 0, t.z - o.z);
      placed = true;
      break;
    } else if (a === 'heading') {
      const deg = parseFloat(w[k + 1] ?? '');
      if (Number.isFinite(deg)) {
        k++;
        const r = (deg * Math.PI) / 180;
        dir = { x: Math.sin(r), z: -Math.cos(r) };
      }
    }
  }
  if (!placed && !city) crosshair(ctx, p);
  return s.open(p.x, p.z, size, { dirX: dir.x, dirZ: dir.z, city, sea, source: 'command' });
}

function runCmd(ctx: GameContext, s: RiftSystem): string {
  const n = s.narrowest();
  if (!n) return 'error: no open rift (rift rift here, then wait for it to open)';
  const o = ctx.origin.offset;
  const me = playerPose(ctx).position;
  const side = (me.x + o.x - n.x) * n.nx + (me.z + o.z - n.z) * n.nz >= 0 ? 1 : -1;
  const sx = n.x + n.nx * side * 300, sz = n.z + n.nz * side * 300;
  const hx = -n.nx * side, hz = -n.nz * side;
  const heading = ((Math.atan2(hx, -hz) * 180) / Math.PI + 360) % 360;
  if (ctx.game.mode !== 'car') ctx.commands.exec('become car');
  const r = ctx.commands.exec(`teleport at ${Math.round(sx)} ${Math.round(sz)} heading ${heading.toFixed(0)} speed 39`);
  if (r.startsWith('error')) return r;
  return `ok: 300 m from the rift's narrowest live crossing (${Math.round(n.w)} m now), heading ${heading.toFixed(0)}° at 140 km/h: hit turbo and jump it`;
}

const DOC =
  'rift [crack|rift|continental] [here|ahead [m]|crosshair|city|at <place>] [heading deg] [sea] · rift freeze · rift close [all] · rift clear · ' +
  'rift run · rift status · T4-N04: a line of light runs out both ways at 180 m/s (2 / 8 / 20 km), then the ground unzips behind it into ' +
  'a chasm 20 / 60 / 120 m wide over 35 / 50 / 70 s, 400 m deep with glowing magma; roads end in mid-air, edge buildings come down, ' +
  'decks break, cars slide in. `sea` turns the line toward the nearest coast (≤ 6 km more): the ocean pours in as falls along both walls, ' +
  'steam rises, the fill climbs. The line crosses the crosshair (default) perpendicular to the view (`here`: across your heading). ' +
  '`rift run` = your car 300 m from the newest rift\'s narrowest live crossing at 140 km/h, heading at it (a JUMP IT ring shows when ' +
  'the gap is clearable; clear it = slow-mo under-cam). `close` slams the walls shut (rubble ridge + quake). ' +
  'e.g. `rift rift city sea`, `rift continental here`, `rift crack ahead 300`, `rift run`';

registerAgentCommand(
  'rift',
  (w, _raw, ctx) => {
    const s = sys;
    if (!s) return 'error: rift not ready';
    const v = w[0] ?? 'rift';
    if (v === 'status') return JSON.stringify(s.status());
    if (v === 'clear' || v === 'off' || v === 'restore') return `ok: ${s.clearAll()} rift(s) gone (the ground is whole again; trenches stay)`;
    if (v === 'freeze' || v === 'stop') return s.freeze(w[1] === 'off' ? false : w[1] === 'on' ? true : undefined);
    if (v === 'close' || v === 'shut') return s.close(w[1] === 'all');
    if (v === 'run' || v === 'jump') return runCmd(ctx, s);
    return openCmd(ctx, s, w);
  },
  DOC,
  { feature: 'rift', aliases: ['chasm'] },
);

registerAgentState('rift', () => (sys ? sys.status() : null));

// "the rift" / "chasm" for fly … target / teleport: its narrowest crossing
registerTargetProvider((words) => {
  const s = sys;
  if (!s) return null;
  const w0 = words[0];
  if (w0 !== 'rift' && w0 !== 'chasm') return null;
  const n = s.narrowest();
  if (!n) return null;
  return { x: n.x, z: n.z, name: 'the rift' };
}, 'rift');

// ── Spawn → Rift line (crosshair; U repeats) ──
registerSpawnable({
  id: 'rift.line',
  name: 'Rift line (8 km, crosses your view here)',
  icon: '⚡',
  group: 'Disasters',
  feature: 'rift',
  cost: { bodies: 0, draws: 2 },
  footprint: 400,
  spawn(at) {
    const s = sys;
    if (!s) return null;
    const d = camRight(s.ctx);
    const r = s.open(at.position.x, at.position.z, 'rift', { dirX: d.x, dirZ: d.z, city: opts.city, sea: opts.sea, source: 'spawn' });
    if (r.startsWith('error')) return null;
    say(s.ctx, r);
    const id = s.rifts[s.rifts.length - 1]?.id ?? -1;
    return {
      get alive() {
        return s.rifts.some((x) => x.id === id);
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

// ── Tab → Chaos → Rift ──
const SIZE_LABEL: Record<RiftSize, string> = { crack: 'Crack: 2 km, 20 m wide', rift: 'Rift: 8 km, 60 m wide', continental: 'Continental: 20 km, 120 m wide' };
for (const size of RIFT_SIZES) {
  registerGodItem({
    id: `rift.${size}`,
    tab: 'chaos',
    section: 'Rift',
    label: `${SIZE_LABEL[size]} (through the crosshair)`,
    icon: size === 'continental' ? '🌋' : size === 'rift' ? '⚡' : '〰️',
    feature: 'rift',
    kind: 'button',
    onPress: () => {
      const s = sys;
      if (!s) return;
      const p = crosshair(s.ctx, new THREE.Vector3());
      const d = camRight(s.ctx);
      say(s.ctx, s.open(p.x, p.z, size, { dirX: d.x, dirZ: d.z, city: opts.city, sea: opts.sea, source: 'god' }));
    },
    command: `rift ${size} crosshair`,
  });
}
registerGodItem({
  id: 'rift.city',
  tab: 'chaos',
  section: 'Rift',
  label: 'Through the city (snap the line through the centre)',
  icon: '🏙️',
  feature: 'rift',
  kind: 'toggle',
  get: () => opts.city,
  set: (v) => {
    opts.city = !!v;
  },
  command: 'rift rift city',
});
registerGodItem({
  id: 'rift.sea',
  tab: 'chaos',
  section: 'Rift',
  label: 'Pour the sea (run it to the nearest coast)',
  icon: '🌊',
  feature: 'rift',
  kind: 'toggle',
  get: () => opts.sea,
  set: (v) => {
    opts.sea = !!v;
  },
  command: 'rift rift sea',
});
registerGodItem({
  id: 'rift.freeze',
  tab: 'chaos',
  section: 'Rift',
  label: 'Freeze (stop widening now)',
  icon: '⏸️',
  feature: 'rift',
  kind: 'button',
  onPress: () => sys && say(sys.ctx, sys.freeze()),
  command: 'rift freeze',
});
registerGodItem({
  id: 'rift.close',
  tab: 'chaos',
  section: 'Rift',
  label: 'Close (the sides slam back: a rubble ridge + a quake)',
  icon: '🧱',
  feature: 'rift',
  kind: 'button',
  onPress: () => sys && say(sys.ctx, sys.close()),
  command: 'rift close',
});
registerGodItem({
  id: 'rift.run',
  tab: 'chaos',
  section: 'Rift',
  label: 'Rift Run (your car at the narrowest crossing, 140 km/h)',
  icon: '⤴',
  feature: 'rift',
  kind: 'button',
  onPress: () => sys && say(sys.ctx, runCmd(sys.ctx, sys)),
  command: 'rift run',
});
registerGodItem({
  id: 'rift.clear',
  tab: 'chaos',
  section: 'Rift',
  label: 'Heal the ground (remove every rift)',
  icon: '🧹',
  feature: 'rift',
  kind: 'button',
  onPress: () => {
    if (sys) say(sys.ctx, `ok: ${sys.clearAll()} rift(s) gone`);
  },
  command: 'rift clear',
});

// ── chaos: the ground tears open across your path (Wild+) ──
registerChaosEvent({
  id: 'rift',
  title: 'Rift',
  icon: '⚡',
  feature: 'rift',
  weight: 1,
  minLevel: 2,
  cooldown: 240,
  place: 'ground',
  range: RC.chaosRange,
  rangeFlying: RC.chaosRange,
  favour: false,
  headline: (w) => `The ground tears open ${w.label}`,
  run(ctx, where, o) {
    const s = sys;
    if (!s) return null;
    const me = playerPose(ctx);
    const size: RiftSize = o.variant && SIZE_WORDS[o.variant] ? SIZE_WORDS[o.variant] : o.level >= 4 || o.power > 1.3 ? 'rift' : Math.random() < 0.5 ? 'crack' : 'rift';
    // perpendicular to your heading: it crosses your path
    const r = s.open(where.position.x, where.position.z, size, { dirX: -me.forward.z, dirZ: me.forward.x, source: 'chaos' });
    if (r.startsWith('error')) return null;
    const rift = s.rifts[s.rifts.length - 1];
    const id = rift?.id ?? -1;
    return { duration: (rift?.T ?? 50) + 30, alive: () => s.rifts.some((x) => x.id === id), cancel: () => s.freeze(true) };
  },
});

registerCodex({
  id: 'T4-N04',
  title: 'Rift',
  pitch: 'The ground unzips into a 400 m canyon. Cities split, the sea pours in. Jump it.',
  category: 'Disasters',
  feature: 'rift',
  controls: {
    pc: 'Tab → Chaos → Rift → Crack 2 km / Rift 8 km / Continental 20 km: the line runs through the crosshair, across your view. Spawn → Disasters → Rift line (U repeats). Page options: Through the city, Pour the sea, Freeze, Close, Rift Run. Driving at an opening rift: a JUMP IT ring + chip show where the gap is still clearable at your speed.',
    pad: 'GOD → Chaos → Rift; Spawn → Rift line, FIRE places it at the crosshair. During a Rift Run: just drive (turbo helps).',
    phone: '☰ GOD → Chaos → Rift → tap a size. While a rift opens near you a ⤴ JUMP IT button shows the gap ahead and the speed you need.',
  },
  tryIt: 'teleport downtown; rift rift city sea; wait 12; rift run',
});
