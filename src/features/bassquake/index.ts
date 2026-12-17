/**
 * T8-N11 · Bassquake: a 15 000-person open-air festival whose bass drop is a shockwave weapon at volume 11, a live LED
 * wall showing YOU, a destructible stage, the wall of death, and the decks you can take.
 * Feature 'bassquake' (slot postVehicle) = ctx.features.bassquake (the system IS the API). Spawn ▸ People ▸ Bassquake
 * festival, God ▸ World ▸ Bassquake, the 🔊 chip, the `bassquake` command, `teleport bassquake gate|stage|decks|pit`.
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import {
  registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlace, registerSpawnable, registerTargetProvider,
  type PlaceDef, type SpawnHandle,
} from '../../game/registry';
import { BQ } from './config';
import { BassquakeSystem, reachOf } from './BassquakeSystem';
import { BARRIER_Z, BOOTH_Z, DECK_H, DECK_Z } from './Site';

const NAME = 'bassquake';
let sys: BassquakeSystem | null = null;

registerFeature({
  name: NAME,
  ids: ['T8-N11'],
  slot: 'postVehicle',
  create: (ctx: GameContext) => (sys = new BassquakeSystem(ctx)),
});

const _o = new THREE.Vector3();
const _d = new THREE.Vector3();

/** The festival around the crosshair: the crowd faces away from you (the stage at the far end). */
function crosshair(ctx: GameContext): { x: number; z: number; dx: number; dz: number } {
  const cam = ctx.engine.camera;
  cam.getWorldDirection(_d);
  _o.copy(cam.position);
  const h = ctx.control.handoff();
  let dx = _d.x, dz = _d.z;
  const l = Math.sqrt(dx * dx + dz * dz);
  if (l < 1e-3) {
    dx = Math.sin(h.yaw);
    dz = Math.cos(h.yaw);
  } else {
    dx /= l;
    dz /= l;
  }
  let x = h.position.x + dx * 260, z = h.position.z + dz * 260;
  const hit = ctx.physics.raycast(_o, _d, 800);
  if (hit && hit.toi > 60) {
    x = _o.x + _d.x * hit.toi;
    z = _o.z + _d.z * hit.toi;
  }
  // the gate end ~60 m ahead of you: field centre ≥ 240 m ahead
  const ahead = (x - h.position.x) * dx + (z - h.position.z) * dz;
  if (ahead < 240) {
    x += dx * (240 - ahead);
    z += dz * (240 - ahead);
  }
  return { x, z, dx, dz };
}

function toast(ctx: GameContext, r: string): void {
  ctx.events.emit('toast', { text: r.startsWith('error') ? r.slice(7) : `🔊 ${r.replace(/^bassquake: /, '')}`, ms: 3000 });
}

function startHere(ctx: GameContext, o: { n?: number; night?: boolean; dusk?: boolean; volume?: number; cam?: boolean } = {}): string {
  const s = sys;
  if (!s) return 'error: the bassquake feature is off';
  const c = crosshair(ctx);
  return s.start({ x: c.x, z: c.z, dirX: c.dx, dirZ: c.dz, ...o });
}

// ─────────────────────────────── spawn ───────────────────────────────
function handle(s: BassquakeSystem): SpawnHandle {
  return {
    get alive() {
      return s.alive;
    },
    get position() {
      return s.stagePos(new THREE.Vector3());
    },
    despawn: () => void s.end(),
  };
}
const SPAWNS: { id: string; name: string; n?: number; night?: boolean; volume?: number }[] = [
  { id: 'festival.bassquake', name: 'Bassquake festival' },
  { id: 'festival.bassquakeNight', name: 'Bassquake festival (night)', night: true },
  { id: 'festival.bassquake11', name: 'Bassquake festival (volume 11)', volume: 11 },
];
for (const sp of SPAWNS) {
  registerSpawnable({
    id: sp.id, name: sp.name, icon: '🔊', group: 'People', feature: NAME, cost: { draws: 16, bodies: 12 }, footprint: 400,
    spawn(at, ctx) {
      const s = sys;
      if (!s) return null;
      const h = ctx.control.handoff();
      let dx = at.position.x - h.position.x, dz = at.position.z - h.position.z;
      const l = Math.sqrt(dx * dx + dz * dz);
      if (l < 5) {
        dx = Math.sin(at.yaw);
        dz = Math.cos(at.yaw);
      } else {
        dx /= l;
        dz /= l;
      }
      const ahead = Math.max(l, 240);
      ctx.events.emit('perf.prewarm', { key: 'bassquake' });
      const r = s.start({ x: h.position.x + dx * ahead, z: h.position.z + dz * ahead, dirX: dx, dirZ: dz, n: sp.n, night: sp.night, volume: sp.volume });
      toast(ctx, r);
      if (r.startsWith('error')) return null;
      return handle(s);
    },
  });
}

// ─────────────────────────────── god menu (World ▸ Bassquake) ───────────────────────────────
const SECTION = 'Bassquake';
const god = (id: string, label: string, icon: string, command: string, fn: (s: BassquakeSystem) => string) =>
  registerGodItem({
    id: `bassquake.${id}`, tab: 'world', section: SECTION, label, icon, feature: NAME, kind: 'button', command,
    onPress: () => {
      const s = sys;
      if (s) toast(s.ctx, fn(s));
    },
  });
god('start', 'Festival here (15 000)', '🔊', 'bassquake', (s) => startHere(s.ctx));
god('startNight', 'Festival at night', '🌙', 'bassquake night', (s) => startHere(s.ctx, { night: true }));
god('drop', 'DROP NOW', '💥', 'bassquake drop', (s) => s.drop());
registerGodItem({
  id: 'bassquake.volume', tab: 'world', section: SECTION, label: 'Volume (11 = weapon)', icon: '🎚', feature: NAME, kind: 'slider',
  min: 1, max: 11, step: 1, command: 'bassquake volume 11',
  get: () => sys?.volume ?? BQ.volume,
  set: (v) => {
    const s = sys;
    if (s) toast(s.ctx, s.setVolume(Number(v)));
  },
});
god('pyro', 'Pyro', '🔥', 'bassquake pyro', (s) => s.pyro());
god('pit', 'Wall of death', '🌀', 'bassquake pit', (s) => s.pit());
god('encore', 'Encore (fireworks)', '🎆', 'bassquake encore', (s) => s.encore());
god('decks', 'Take the decks', '🎧', 'bassquake decks', (s) => s.decks(true));
god('dive', 'Stage dive (on foot)', '🙌', 'bassquake dive', (s) => s.stageDive());
god('cam', 'Crane camera', '🎥', 'bassquake cam', (s) => s.crane(true));
god('end', 'End the festival', '🧹', 'bassquake end', (s) => s.end());

// ─────────────────────────────── places ───────────────────────────────
registerPlace((ctx) => {
  const s = sys;
  if (!s || !s.alive) return [];
  const S = s.site;
  const o = ctx.origin.offset;
  const out: PlaceDef[] = [];
  const heading = (dx: number, dz: number) => (Math.atan2(dx, -dz) * 180) / Math.PI;
  S.dirToWorld(0, 1, _d);
  const hStage = heading(_d.x, _d.z);
  const add = (id: string, name: string, icon: string, lx: number, lz: number, blurb: string, arrive?: PlaceDef['arrive']) => {
    out.push({ id: `bassquake.${id}`, name, icon, category: 'site', feature: NAME, ax: S.wx(lx, lz) + o.x, az: S.wz(lx, lz) + o.z, arrive: arrive ?? { heading: hStage }, blurb });
  };
  add('gate', 'Bassquake gate', '🎟', 0, -200, 'Behind the gate: drive straight at the stage (through the crowd, the barrier, up the ramp)');
  add('pit', 'Bassquake front row', '🙌', 0, BARRIER_Z - 6, 'In the front rows, at the barrier');
  add('stage', 'Bassquake stage', '🎤', 0, DECK_Z + 6, 'On the stage, in front of the DJ booth');
  add('decks', 'Bassquake decks', '🎧', 0, BOOTH_Z + 2.5, 'Behind the DJ booth: F takes the decks');
  add('sky', 'Bassquake sky', '🦅', 0, -700, 'A low pass over the festival', { agl: 90, speed: 110, heading: hStage });
  return out;
});
registerTargetProvider((words, ctx) => {
  const s = sys;
  if (!s || !s.alive || words[0] !== 'bassquake') return null;
  const p = s.stagePos(_o);
  if (!p) return null;
  return { x: p.x + ctx.origin.offset.x, z: p.z + ctx.origin.offset.z, name: 'the Bassquake stage' };
}, NAME);

// ─────────────────────────────── codex ───────────────────────────────
registerCodex({
  id: 'T8-N11', title: 'Bassquake', category: 'People', feature: NAME,
  pitch: 'Fifteen thousand people, one stage, and a drop you can feel two kilometres away.',
  controls: {
    pc: 'Tab ▸ Spawn ▸ People ▸ Bassquake festival (at the crosshair, the stage at the far end) · Tab ▸ World ▸ Bassquake: DROP NOW, Volume 1–11, Pyro, Wall of death, Encore, End · on foot / hero at the DJ booth: F = TAKE THE DECKS, then 1 build · 2 drop · 3 pyro · 4 wall of death · mouse wheel or [ ] volume · F leave · on foot: run off the front of the stage = STAGE DIVE (the crowd catches you and passes you over their heads; Space in the packed front rows lifts you too)',
    pad: 'GOD ▸ Spawn ▸ People ▸ Bassquake · INTERACT at the booth takes the decks · at the decks: SPECIAL1 (D-pad ←) drop · SPECIAL2 (→) pyro · SPECIAL3 (↑) wall of death · UP / DOWN (RT / LT) volume · INTERACT leave',
    phone: '☰ GOD ▸ Spawn ▸ People ▸ Bassquake · TAKE THE DECKS (context button at the booth) · at the decks the right column: DROP · PYRO · PIT · VOL+ · VOL− · the 🔊 BASSQUAKE chip: tap = the crane over the crowd, hold = DROP NOW',
  },
  tryIt: 'dusk; bassquake 15000; wait 4; bassquake volume 11; bassquake drop; wait 10',
});

// ─────────────────────────────── commands ───────────────────────────────
const DOC =
  'bassquake [n] [here|at <place>] [night|dusk] [nocam] [vol N] · bassquake dive (on foot to the stage lip: run off it) · bassquake drop · bassquake build · bassquake volume <1..11> · bassquake pyro · bassquake pit · bassquake encore · ' +
  'bassquake decks [off] · bassquake cam [off] · bassquake wreck tower|truss|tanks|booth · bassquake end · bassquake stats · T8-N11 Bassquake: an open-air festival on the flattest 400 m near the crosshair ' +
  '(or the place): a 70 m truss arch, six hanging line arrays + two delay towers, a 40 × 18 m LED wall showing a LIVE drone feed of YOU (NOW ON STAGE · your name; the kiss cam otherwise), ' +
  'barrier, ramps at both wings, pyro tanks, food trucks, flags, and n people (default 15 000, phones 4 000) bouncing on the beat of a 128 BPM set: 16-bar groove → 16-bar build → one silent beat → THE DROP ' +
  '(8 bars; drop = skip to the build\'s last 2 bars). The drop scales with the volume: 1–5 cosmetic (dust ring, lasers, beams, flames, CO2, confetti) · 6–9 + a shock front (cars rock, windows crack, streetlights stutter) · ' +
  '10–11 a WEAPON (D01 impact from every tower, windows blown out to 400 m, car alarms in a ring to 1 km, fences flat, food trucks tip, the front rows fly). Every 4th drop = the wall of death; at night every 6th = the encore. ' +
  'Drive into the crowd: it parts; shoot a speaker tower: it swings, falls, the mix loses that side and the record scratches. teleport bassquake gate | pit | stage | decks | sky.';

registerAgentCommand(
  NAME,
  (args, _raw, ctx) => {
    const s = sys;
    if (!s) return 'error: the bassquake feature is off';
    const a = args.map((x) => x.toLowerCase());
    const w = a[0] ?? '';
    if (w === 'stats' || w === 'state' || w === 'status') return `bassquake: ${JSON.stringify(s.stats())}`;
    if (w === 'end' || w === 'off' || w === 'clear') return s.end();
    if (w === 'drop' || w === 'dropnow') return s.drop();
    if (w === 'build') return s.build();
    if (w === 'dive' || w === 'stagedive') return s.stageDive();
    if (w === 'volume' || w === 'vol') {
      const n = Number(a[1]);
      if (!Number.isFinite(n)) return `bassquake: volume ${s.volume} (reach ${Math.round(reachOf(s.volume))} m)`;
      return s.setVolume(n);
    }
    if (w === 'pyro') return s.pyro();
    if (w === 'pit' || w === 'wallofdeath' || w === 'mosh') return s.pit();
    if (w === 'encore' || w === 'fireworks') return s.encore();
    if (w === 'decks' || w === 'dj') return s.decks(a[1] !== 'off');
    if (w === 'cam' || w === 'camera') return s.crane(a[1] !== 'off');
    if (w === 'wreck' || w === 'break') {
      const k = a[1] === 'truss' ? 'truss' : a[1] === 'tanks' || a[1] === 'tank' || a[1] === 'pyro' ? 'tanks' : a[1] === 'booth' ? 'booth' : 'tower';
      return s.wreckIt(k);
    }
    // bassquake [n] [here|at <place>] [night|dusk] [nocam] [vol N]
    let n: number | undefined, vol: number | undefined;
    let night = false, dusk = false, cam: boolean | undefined;
    let rest: string[] = [];
    for (let k = 0; k < a.length; k++) {
      const x = a[k];
      const num = Number(x.replace(/k$/, '')) * (x.endsWith('k') ? 1000 : 1);
      if ((x === 'vol' || x === 'volume') && Number.isFinite(Number(a[k + 1]))) {
        vol = Number(a[++k]);
      } else if (Number.isFinite(num) && x !== '') n = num;
      else if (x === 'night') night = true;
      else if (x === 'dusk') dusk = true;
      else if (x === 'nocam') cam = false;
      else if (x === 'cam') cam = true;
      else if (x === 'here') rest = [];
      else if (x === 'at') {
        rest = a.slice(k + 1).filter((y) => y !== 'night' && y !== 'dusk' && y !== 'nocam');
        break;
      }
    }
    let x: number, z: number, dx: number, dz: number;
    if (rest.length) {
      const t = ctx.commands.findTarget(rest);
      if (!t) return `error: no place "${rest.join(' ')}"`;
      const h = ctx.control.handoff();
      x = t.x - ctx.origin.offset.x;
      z = t.z - ctx.origin.offset.z;
      dx = x - h.position.x;
      dz = z - h.position.z;
      const l = Math.sqrt(dx * dx + dz * dz) || 1;
      dx /= l;
      dz /= l;
    } else {
      const c = crosshair(ctx);
      x = c.x;
      z = c.z;
      dx = c.dx;
      dz = c.dz;
    }
    ctx.events.emit('perf.prewarm', { key: 'bassquake' });
    return s.start({ x, z, dirX: dx, dirZ: dz, n, night, dusk, cam, volume: vol });
  },
  DOC,
  { feature: NAME, aliases: ['rave', 'megafestival'] },
);

registerAgentState(NAME, () => {
  const s = sys;
  if (!s || !s.alive) return { on: false };
  return s.stats();
});

export { DECK_H };
