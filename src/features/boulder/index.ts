/**
 * Y03 · Giant boulder run (T5, feature `boulder`, slot preVehicle): a 100 m boulder on a mountain top. Release it and
 * it rolls down the slope (custom rolling on the analytic ground + a kinematic Rapier ball that shoves everything),
 * flattening forests, traffic and towns, bouncing with shockwave rings, until it splashes into a lake or rests.
 * Spawn → Chaos → Giant boulder (peak / crosshair), Tab → Chaos → Boulder (release, watch, size, clear), U again =
 * release the waiting one, phone ▶ RELEASE in r6 for 20 s. Commands `boulder …`, `watch boulder`, target `boulder`.
 */
import * as THREE from 'three';
import type { ICommands } from '../../game/commands';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerSpawnable, registerTargetProvider, type SpawnHandle } from '../../game/registry';
import type { Boulder } from './Boulder';
import { BoulderSystem } from './BoulderSystem';
import { BOULDER } from './config';

const NAME = 'boulder';
const _dir = new THREE.Vector3();

export interface BoulderApi {
  readonly list: readonly Boulder[];
  spawn: BoulderSystem['spawn'];
  release(b?: Boulder | null): Boulder | null;
  clear(): number;
  watch(b?: Boulder | null): string;
}

declare module '../../game/features' {
  interface FeatureMap {
    boulder: BoulderApi;
  }
}

let sys: BoulderSystem | null = null;
let gctx: GameContext | null = null;

registerFeature({
  name: NAME,
  ids: ['Y03'],
  slot: 'preVehicle',
  create(ctx) {
    gctx = ctx;
    sys = new BoulderSystem(ctx);
    ctx.features.boulder = sys;
    // phone: ▶ RELEASE for 20 s after a spawn (desktop: U / the god menu)
    ctx.ui.addButton({
      id: 'boulder.release',
      slot: 'r6',
      label: 'RELEASE',
      icon: '▶',
      modes: 'all',
      touchOnly: true,
      priority: 5,
      visible: () => !!sys && sys.waitingAge() < BOULDER.chipS,
      onPress: () => void sys?.release(),
    });
    return {
      name: NAME,
      init: () => sys!.init(),
      fixedUpdate: (dt: number) => sys!.fixedUpdate(dt),
      update: (dt: number, alpha: number) => sys!.update(dt, alpha),
      uiUpdate: (rdt: number) => {
        sys!.uiUpdate(rdt);
        wrapWatch(ctx);
      },
      dispose: () => sys?.dispose(),
    };
  },
});

// ─────────────────────────────── helpers ───────────────────────────────

function focusAbs(ctx: GameContext): { x: number; z: number } {
  const f = ctx.control?.active?.focus ?? ctx.engine.camera.position;
  return { x: f.x + ctx.origin.offset.x, z: f.z + ctx.origin.offset.z };
}

function handle(b: Boulder): SpawnHandle {
  return {
    get alive() {
      return !!sys && sys.list.includes(b);
    },
    get position() {
      return sys && sys.list.includes(b) && b.mode !== 'pending' ? sys.localOf(b, b.local) : null;
    },
    despawn() {
      sys?.remove(b, false);
    },
  };
}

/** U (spawn again at the crosshair) while a boulder waits: release it instead of stacking a second one. */
function againReleases(how: string): Boulder | null {
  if (!sys || how !== 'crosshair') return null;
  const w = sys.waiting();
  if (!w || sys.waitingAge() > 60) return null;
  return sys.release(w);
}

// ─────────────────────────────── spawn menu ───────────────────────────────

registerSpawnable({
  id: 'chaos.boulder',
  name: 'Giant boulder (nearest peak)',
  icon: '🪨',
  group: 'Chaos',
  feature: NAME,
  cost: { bodies: 1, draws: 2 },
  footprint: 100,
  spawn(at, ctx) {
    if (!sys) return null;
    const r = againReleases(at.how);
    if (r) return handle(r);
    const o = ctx.origin.offset;
    // crosshair / map / command point: right there on the slope; the menu ('front' / 'sky'): the nearest peak
    const here = at.how === 'crosshair' || at.how === 'map' || at.how === 'command';
    const b = sys.spawn({ where: here ? 'at' : 'peak', ax: at.position.x + o.x, az: at.position.z + o.z });
    return b ? handle(b) : null;
  },
});
registerSpawnable({
  id: 'chaos.boulderPeak',
  name: 'Giant boulder on a mountain top',
  icon: '⛰️',
  group: 'Chaos',
  feature: NAME,
  cost: { bodies: 1, draws: 2 },
  footprint: 100,
  spawn(at, ctx) {
    if (!sys) return null;
    const r = againReleases(at.how);
    if (r) return handle(r);
    const f = focusAbs(ctx);
    const b = sys.spawn({ where: 'peak', ax: f.x, az: f.z });
    return b ? handle(b) : null;
  },
});

// ─────────────────────────────── god menu ───────────────────────────────

const god = (id: string, label: string, icon: string, command: string, onPress: () => void) =>
  registerGodItem({ id: `boulder.${id}`, tab: 'chaos', section: 'Giant boulder', label, icon, feature: NAME, kind: 'button', command, onPress });
god('peak', 'Boulder on the nearest peak', '⛰️', 'boulder peak', () => gctx && gctx.commands.exec('boulder peak'));
god('release', 'Release boulder', '▶', 'boulder release', () => gctx && gctx.commands.exec('boulder release'));
god('watch', 'Watch the boulder', '🎥', 'watch boulder', () => gctx && gctx.commands.exec('boulder watch'));
god('run', 'Valley run (peak + release + watch)', '🎳', 'boulder peak release; watch boulder', () => gctx && gctx.commands.run('boulder peak release; boulder watch'));
god('clear', 'Clear boulders', '🧹', 'boulder clear', () => gctx && gctx.commands.exec('boulder clear'));
registerGodItem({
  id: 'boulder.size',
  tab: 'chaos',
  section: 'Giant boulder',
  label: 'Boulder radius (m)',
  icon: '📏',
  feature: NAME,
  kind: 'slider',
  min: 20,
  max: 80,
  step: 5,
  get: () => BOULDER.radius,
  set: (v) => {
    BOULDER.radius = Math.min(BOULDER.maxR, Math.max(BOULDER.minR, Number(v) || 50));
  },
  command: 'boulder peak radius 50',
});

// ─────────────────────────────── commands ───────────────────────────────

const DOC =
  'boulder [peak|here|ahead D|at <place>] [radius R] [release] · boulder release [all] · boulder watch (= watch boulder) · boulder status · boulder clear — ' +
  'Y03 giant boulder run: a 100 m boulder (radius 20–80) on the nearest good peak within 5 km (or right there), a dashed red downhill line for 10 s; release it and it rolls, bounces (drops > 20 m land with a shockwave ring that flips cars + a crater), ' +
  'flattens trees, traffic and towns ("STRIKE ×N" for every building bowled over) and splashes into lakes. Max 3 (phones 1); R leaves them. `target boulder` / `fly … target boulder` home on it.';

function fmt(b: Boulder): string {
  const i = sys!.info(b);
  return `#${i.id} ${b.name} ${i.mode} · r ${i.radius} m · speed ${i.speed} m/s (top ${i.topSpeed}) · ${i.travelled} m travelled · strikes ${i.strikes} · trees ${i.trees} · cars ${i.cars} · bounces ${i.bounces} · at ${i.ax} ${i.az} y ${i.y}`;
}

function cmd(args: string[], _raw: string, ctx: GameContext): string {
  if (!sys) return 'error: the boulder feature is off';
  const a0 = args[0] ?? 'peak';
  if (a0 === 'status' || a0 === 'info' || a0 === 'list') {
    if (!sys.list.length) return 'no boulders · boulder peak to place one';
    return sys.list.map(fmt).join('\n');
  }
  if (a0 === 'clear' || a0 === 'remove') return `${sys.clear()} boulder(s) removed`;
  if (a0 === 'watch' || a0 === 'follow' || a0 === 'cam') return sys.watch();
  if (a0 === 'release' || a0 === 'go' || a0 === 'roll') {
    if (args[1] === 'all') {
      let n = 0;
      for (const b of sys.list) if ((b.mode === 'waiting' || b.mode === 'pending') && sys.release(b)) n++;
      return n ? `${n} boulder(s) released` : 'error: no boulder waiting';
    }
    const b = sys.release();
    if (!b) return 'error: no boulder waiting (boulder peak first)';
    return b.mode === 'pending' ? `${b.name} rolls as soon as it is on its peak` : `${b.name} released`;
  }
  // spawn
  let radius: number | undefined;
  let release = false;
  const words: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const w = args[i];
    if ((w === 'radius' || w === 'r' || w === 'size') && Number.isFinite(parseFloat(args[i + 1]))) {
      radius = parseFloat(args[++i]);
      if (w === 'size') radius /= 2;
    } else if (w === 'release' || w === 'roll') release = true;
    else words.push(w);
  }
  const f = focusAbs(ctx);
  const w0 = words[0] ?? 'peak';
  let b: Boulder | null = null;
  if (w0 === 'peak' || w0 === 'mountain' || w0 === 'spawn') b = sys.spawn({ where: 'peak', ax: f.x, az: f.z, radius, release });
  else if (w0 === 'here') b = sys.spawn({ where: 'at', ax: f.x, az: f.z, radius, release });
  else if (w0 === 'ahead') {
    const d = Number.isFinite(parseFloat(words[1])) ? parseFloat(words[1]) : 300;
    const dir = ctx.engine.camera.getWorldDirection(_dir);
    const l = Math.sqrt(dir.x * dir.x + dir.z * dir.z);
    const ux = l > 0.1 ? dir.x / l : 0, uz = l > 0.1 ? dir.z / l : -1;
    b = sys.spawn({ where: 'at', ax: f.x + ux * d, az: f.z + uz * d, radius, release });
  } else {
    const t = ctx.commands.findTarget(w0 === 'at' ? words.slice(1) : words);
    if (!t) return `error: unknown place "${words.join(' ')}" · ${DOC}`;
    b = sys.spawn({ where: 'at', ax: t.x, az: t.z, radius, release });
  }
  if (!b) return 'error: no boulder (feature not ready)';
  return b.mode === 'pending'
    ? `${b.name} (r ${b.R} m): searching the nearest peak${release ? ', rolls as soon as it is placed' : ''} · boulder release / watch boulder`
    : `${b.name} (r ${b.R} m) placed at ${Math.round(b.px)} ${Math.round(b.pz)} y ${Math.round(b.py)}${release ? ', rolling' : ''} · boulder release / watch boulder`;
}

registerAgentCommand(NAME, cmd, DOC, { feature: NAME });

/** `watch boulder` (the built-in `watch` is the missiles' spectator): ONE flag-guarded exec wrap, like chain / dams. */
function wrapWatch(ctx: GameContext): void {
  const cmds = ctx.commands as (ICommands & { __y03?: boolean }) | undefined;
  if (!cmds || cmds.__y03 || typeof cmds.exec !== 'function') return;
  cmds.__y03 = true;
  const orig = cmds.exec.bind(cmds);
  cmds.exec = (raw: string) => {
    if (/^\s*watch\s+boulders?\b/i.test(String(raw ?? ''))) return sys ? sys.watch() : 'error: the boulder feature is off';
    return orig(raw);
  };
}

registerTargetProvider((words) => {
  if (!sys || !words.length || !/^boulders?$/.test(words[0])) return null;
  const b = sys.list.length ? sys.list[sys.list.length - 1] : null;
  if (!b || b.mode === 'pending') return null;
  return {
    x: b.px,
    z: b.pz,
    name: `the boulder ${b.name}`,
    track: () => (sys && sys.list.includes(b) ? { x: b.px, y: b.py, z: b.pz } : null),
  };
}, NAME);

registerAgentState(NAME, () => (sys ? { count: sys.list.length, strikes: sys.totalStrikes, boulders: sys.list.map((b) => sys!.info(b)) } : null));

registerCodex({
  id: 'Y03',
  title: 'Giant boulder run',
  pitch: 'A 100 m boulder, a mountain, and everything below it.',
  category: 'Chaos',
  feature: NAME,
  controls: {
    pc: 'Tab → Spawn → Chaos → Giant boulder (mountain top, or at the crosshair on a slope) · U while it waits = RELEASE · Tab → Chaos → Giant boulder → Release / Watch',
    pad: 'GOD → Spawn → Chaos → Giant boulder · GOD → Chaos → Giant boulder → Release boulder / Watch',
    phone: '☰ GOD → Spawn → Chaos → Giant boulder · then tap ▶ RELEASE (right column, 20 s) · ☰ GOD → Chaos → Watch the boulder',
  },
  tryIt: 'boulder peak; wait 4; boulder release; wait 1; watch boulder',
});
