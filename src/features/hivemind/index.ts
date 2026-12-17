/**
 * T7-N03 · HIVEMIND (T7): a 600-drone swarm weapon and light show.
 *  - Hive.ts: the X01 weapon 'hive' (every host), paint / attack / escort / lift / show, hostile hives, swarm vs swarm.
 *  - Swarm.ts: SoA flock sim (boids on a grid hash, goal steering per state). Formations.ts: shapes + G05 text.
 *  - Render.ts: 2 draw calls (lights / flashes / paint rings, near bodies). Hits.ts: coalesced D01 applies + F01.
 *  - Sound.ts: generated buzz + impact ticks.
 * Commands `hive …`; agent state `hivemind`; Codex T7-N03; god Weapons ▸ Hive, Chaos ▸ swarm attack; spawnables.
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerSpawnable } from '../../game/registry';
import { SHAPES, type ShapeId } from './Formations';
import { HIVE_ID, Hive } from './Hive';
import { MODES, type HiveMode } from './Swarm';

const NAME = 'hivemind';

declare module '../../game/features' {
  interface FeatureMap {
    hivemind: Hive;
  }
}

let sys: Hive | null = null;
let runCtx: GameContext | null = null;

registerFeature({
  name: NAME,
  ids: ['T7-N03'],
  slot: 'postCamera',
  order: 11,
  create: (ctx: GameContext) => {
    sys = new Hive(ctx);
    runCtx = ctx;
    ctx.features.hivemind = sys;
    ctx.events.on('carReset', () => sys?.dropLift());
    return sys;
  },
});

const notReady = 'error: the Hive is off (?no=hivemind)';
const _p = new THREE.Vector3();

/** "hive show "CRASH" over downtown" → the place words after 'over' as a LOCAL point (null = in front of the camera). */
function overPoint(args: string[], ctx: GameContext): THREE.Vector3 | null | string {
  const k = args.indexOf('over');
  if (k < 0) return null;
  const words = args.slice(k + 1).filter((w) => !w.startsWith('"'));
  if (!words.length) return null;
  const f = ctx.commands.findTarget(words);
  if (!f) return `error: unknown place "${words.join(' ')}"`;
  const off = ctx.origin.offset;
  const y = ctx.commands.aimAt(f.x, f.z);
  return _p.set(f.x - off.x, y ?? -Infinity, f.z - off.z);
}

function showCommand(args: string[], raw: string, ctx: GameContext): string {
  const s = sys!;
  const q = /"([^"]+)"/.exec(raw) ?? /'([^']+)'/.exec(raw);
  const at = overPoint(args, ctx);
  if (typeof at === 'string') return at;
  if (q) return s.show('text', q[1], at ?? undefined);
  const k = args[0] ?? 'heart';
  if ((SHAPES as readonly string[]).includes(k)) return s.show(k as ShapeId, '', at ?? undefined);
  if (k === 'next' || k === 'formation') return s.nextFormation();
  if (k === 'off' || k === 'stop') return s.setMode('attack');
  // a bare word = text
  const word = args.slice(0, args.indexOf('over') >= 0 ? args.indexOf('over') : args.length).join(' ');
  return s.show('text', word, at ?? undefined);
}

function hiveCommand(args: string[], raw: string, ctx: GameContext): string {
  const s = sys;
  if (!s) return notReady;
  const a0 = (args[0] ?? 'info').toLowerCase();
  const rest = args.slice(1);
  switch (a0) {
    case 'release':
    case 'launch':
    case 'out':
      return s.release();
    case 'recall':
    case 'dock':
    case 'home':
      return s.recall();
    case 'attack':
    case 'paint': {
      // several targets: "hive paint nearest car, tallest + sky"
      const groups = (rest.join(' ') || 'crosshair').split(/\s*(?:,|\+|\band\b)\s*/).filter(Boolean);
      const got: string[] = [];
      for (const g of groups) {
        const r = s.resolve(g.split(/\s+/));
        if (typeof r === 'string') return r;
        got.push(r.label);
        r.assigned = 0;
        // the finale: attacking the tallest during a show folds the show into the arrow first
        if (a0 === 'attack' && groups.length === 1 && s.mode === 'show' && s.player.out && r.face) return s.finale(r);
      }
      if (s.mode === 'lift' || s.mode === 'show') s.setMode('attack');
      return s.attackPainted(false, true);
    }
    case 'escort':
    case 'guard':
      s.setMode('escort');
      return s.player.out ? 'escort: the flock orbits you 12–25 m out, meets SAMs / dogfight missiles homing at you 1.5 km out, swats rounds / shells within 300 m and fights hostile drones' : s.release();
    case 'lift':
    case 'carry': {
      s.setMode('lift');
      if (!rest.length) return s.player.out ? 'lift mode: FIRE on a car / prop / wreck lifts it, on people grabs up to 6 of them; FIRE again throws' : s.release();
      const r = s.resolve(rest);
      if (typeof r === 'string') return r;
      return s.liftTarget(r);
    }
    case 'throw':
      return s.throwLift();
    case 'drop':
      s.dropLift();
      return 'dropped';
    case 'show':
      return showCommand(rest, raw, ctx);
    case 'formation':
    case 'next':
      return s.nextFormation();
    case 'finale':
      return s.finale(null);
    case 'mode': {
      const m = (rest[0] ?? '') as HiveMode;
      if (!MODES.includes(m)) return `error: hive mode ${MODES.join('|')}`;
      const r = s.setMode(m);
      if (!s.player.out) s.release();
      return r;
    }
    case 'split':
      if (!s.player.out) s.release();
      return s.player.toggleSplit();
    case 'hostile':
    case 'enemy': {
      const n = Number(rest[0]);
      return s.hostile(undefined, Number.isFinite(n) && n > 0 ? n : undefined);
    }
    case 'war':
    case 'vs':
      return s.war();
    case 'city':
    case 'invade':
      return s.cityAttack();
    case 'clear':
      s.clearHostiles();
      return 'hostile hives gone';
    case 'setup':
    case 'try':
      return ctx.commands.run(`weapon ${HIVE_ID}; hive release`).split('\n').slice(-2).join(' · ');
    case 'info':
    case 'state':
      return JSON.stringify(s.info());
  }
  return `error: unknown "hive ${a0}" (release · attack <what> · paint <a>, <b> · escort · lift <what> · show <shape|"TEXT"> [over <place>] · recall · hostile [n] · war · city · split · mode · info)`;
}

registerAgentCommand('hive', (args, raw, ctx) => hiveCommand(args, raw, ctx),
  'hive release · hive attack <tallest|sky|car|truck|person|building|crosshair|a place> · hive paint <a>, <b>, <c> (several targets, the flock divides by size: car 20, truck 40, plane 60, building 150) · hive escort (orbit + intercept SAMs / dogfight missiles at you from 1.5 km, shells within 300 m, hostile drones) · hive lift <car|person|crosshair> (people: up to 6 dangling under the cloud; then hive throw / hive drop) · hive show heart|galaxy|ring|wall|sphere|"TEXT" [over <place>] (formation 200 m wide; hive attack tallest during a show = the finale: an arrow, then the dive) · hive formation · hive recall · hive split · hive mode attack|escort|lift|show · hive hostile [n] (a red hive hunts you) · hive war (swarm vs swarm) · hive city (3 hostile hives dive the tallest towers) · hive clear · hive info',
  { feature: NAME, aliases: ['swarm'] }); // T1 hook (HEALTH-834): 'drones' is B27 neoncity's droneshow alias (duplicate = boot error)

registerAgentState(NAME, () => sys?.info() ?? null);

registerCodex({
  id: 'T7-N03',
  title: 'Hive',
  pitch: '600 drones. Paint anything and they pour onto it, or write your name in the night sky.',
  category: 'Weapons',
  feature: NAME,
  controls: {
    pc: 'Pick Hive in the wheel (Z / mouse wheel): LMB / J = release, then attack the crosshair · hold RMB / I and sweep = PAINT up to 12 targets, release = the flock divides across them · wheel / [ ] = Attack · Escort · Lift · Show · 0 recall · 5 next formation · 6 split (again = swap groups)',
    pad: 'FIRE = release / attack · hold ALT + sweep the right stick = paint · D-pad ↓ tap = next Hive mode · D-pad ↑ (in a car) = recall',
    phone: 'FIRE = release / attack · hold ALT and drag = paint · WEAPON chip tap = next mode · RECALL 🐝 context button while the flock is out',
  },
  actions: ['weapon.fire', 'weapon.alt', 'hivemind.recall', 'hivemind.formation', 'hivemind.split'],
  tryIt: 'time 22:00; weapon hive; hive show heart; wait 6; hive show "CRASH"; wait 6; hive attack tallest',
});

function runCmd(cmd: string): void {
  if (!runCtx) return;
  const r = runCtx.commands.run(cmd);
  const last = r.split('\n').pop() ?? '';
  if (last) runCtx.events.emit('toast', { text: last.slice(0, 140), ms: 2600 });
}

const god = (id: string, label: string, icon: string, cmd: string, tab: 'weapons' | 'chaos' = 'weapons', hold?: number): void => {
  registerGodItem({ id: `hivemind.${id}`, tab, section: tab === 'weapons' ? 'Hive' : 'Swarms', label, icon, feature: NAME, kind: 'button', onPress: () => runCmd(cmd), command: cmd, hold });
};
god('equip', 'Equip the Hive (600 drones)', '🐝', `weapon ${HIVE_ID}; hive release`);
god('recall', 'Recall the flock', '🏠', 'hive recall');
god('escort', 'Escort me', '🛡️', 'hive escort');
god('tallest', 'Dive the tallest tower', '🏙️', 'hive attack tallest');
god('sky', 'Attack the nearest plane', '✈️', 'hive attack sky');
registerGodItem({
  id: 'hivemind.show', tab: 'weapons', section: 'Hive', label: 'Light show', icon: '✨', feature: NAME, kind: 'choice',
  options: [
    { value: 'heart', label: '❤️ Heart' }, { value: 'galaxy', label: '🌌 Galaxy' }, { value: 'ring', label: '⭕ Ring' },
    { value: 'wall', label: '🧱 Wall' }, { value: 'sphere', label: '🔮 Sphere' }, { value: 'CRASH', label: '🔤 "CRASH"' },
    { value: 'GCA', label: '🔤 "GCA"' }, { value: 'off', label: '⏹ Off' },
  ],
  get: () => (sys?.mode === 'show' ? sys.player.showLabel : ''),
  set: (v) => runCmd(String(v) === String(v).toUpperCase() && v !== 'off' ? `hive show "${v}"` : `hive show ${v}`),
  command: 'hive show "CRASH"',
});
god('hostile', 'Hostile swarm', '🟥', 'hive hostile', 'chaos');
god('war', 'Swarm vs swarm', '⚔️', 'hive war', 'chaos');
god('city', 'Swarm attack on this city', '🏙️', 'hive city', 'chaos', 0.6);
god('clear', 'Clear hostile swarms', '🧹', 'hive clear', 'chaos');

const sky = (at: { position: THREE.Vector3 }, up: number): THREE.Vector3 => _p.set(at.position.x, at.position.y + up, at.position.z);

registerSpawnable({
  id: 'hivemind.show', name: 'Drone light show here', icon: '✨', group: 'Spectacle', feature: NAME, footprint: 120, cost: { bodies: 0, draws: 2 },
  spawn: (at, ctx) => {
    if (!sys) return null;
    const shapes: ShapeId[] = ['galaxy', 'heart', 'ring', 'sphere'];
    void ctx;
    sys.show(shapes[Math.floor(Math.random() * shapes.length)], '', sky(at, 0));
    const s = sys;
    return {
      get alive() {
        return s.mode === 'show' && s.player.out;
      },
      get position() {
        return s.player.showC;
      },
      despawn: () => {
        s.setMode('attack');
        s.recall();
      },
    };
  },
});
const hostileSpawn = (war: boolean) => (at: { position: THREE.Vector3 }) => {
  if (!sys) return null;
  const s = sys;
  if (war) s.war(sky(at, 70));
  else s.hostile(sky(at, 70));
  const rec = s.hostiles[s.hostiles.length - 1];
  if (!rec) return null;
  return {
    get alive() {
      return s.hostiles.includes(rec);
    },
    get position() {
      return rec.sw.centroid;
    },
    despawn: () => s.clearHostiles(),
  };
};
registerSpawnable({ id: 'hivemind.hostile', name: 'Hostile swarm', icon: '🟥', group: 'Spectacle', feature: NAME, footprint: 60, cost: { bodies: 0, draws: 0 }, spawn: hostileSpawn(false) });
registerSpawnable({ id: 'hivemind.war', name: 'Swarm vs swarm', icon: '⚔️', group: 'Spectacle', feature: NAME, footprint: 60, cost: { bodies: 0, draws: 0 }, spawn: hostileSpawn(true) });
