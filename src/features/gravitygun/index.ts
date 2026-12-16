/**
 * X07 · GRAVITY GUN (T7): grab anything with a body, spin it, throw it at 300 km/h (charged: 600 km/h + a sonic crack,
 * a fully charged car punches through a building's ground floor). Works on foot, as the hero and from a helicopter.
 *  - GravityGun.ts: the X01 WeaponDef `gravityGun` (category tool, alt 'beam'), seek / hold (PD spring) / throw /
 *    thrown-impact damage, the beam drawn into X01's tracer batch, people via C03 (`ragdolls.pin` / `fling`, T7 hook),
 *    sky planes via P04 (`traffic.markHit` + `traffic.held`).
 *  - Commands: `grab …`, `throw …`, `ungrab`, `gravitygun setup|info` (aliases gg, x07); agent state `gravitygun`.
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem } from '../../game/registry';
import { GG } from './config';
import { GRAVITY_ID, GravityGun } from './GravityGun';

const NAME = 'gravitygun';

declare module '../../game/features' {
  interface FeatureMap {
    gravitygun: GravityGun;
  }
}

let sys: GravityGun | null = null;
let gctx: GameContext | null = null;

registerFeature({
  name: NAME,
  ids: ['X07'],
  slot: 'postCamera',
  order: 9,
  create: (ctx: GameContext) => {
    sys = new GravityGun(ctx);
    gctx = ctx;
    ctx.features.gravitygun = sys;
    return sys;
  },
});

const notReady = 'error: the gravity gun is off (?no=gravitygun)';
const KINDS = ['car', 'truck', 'person', 'piece', 'plane', 'prop', 'any'];
const _at = new THREE.Vector3();

function grabCommand(args: string[]): string {
  if (!sys || !gctx) return notReady;
  const a = args.filter((x) => x !== 'nearest' && x !== 'the' && x !== 'a');
  const k = a[0] ?? '';
  if (!k) return sys.grabTarget('any');
  if (k === 'info') return JSON.stringify(sys.info());
  if (k === 'drop' || k === 'off' || k === 'release' || k === 'letgo') {
    const had = !!sys.grip;
    sys.drop('agent');
    return had ? 'dropped (damping, gravity and CCD restored)' : 'nothing held';
  }
  if (k === 'distance' || k === 'dist' || k === 'hold') {
    const d = Number(a[1]);
    if (!Number.isFinite(d)) return `error: grab distance <${GG.holdMin}–${GG.holdMax}>`;
    sys.holdDist = THREE.MathUtils.clamp(d, GG.holdMin, GG.holdMax);
    return `hold distance ${Math.round(sys.holdDist)} m`;
  }
  if (k === 'spin') {
    const v = a[1];
    sys.spinOn = v === 'on' ? true : v === 'off' ? false : !sys.spinOn;
    return `spin ${sys.spinOn ? 'on' : 'off'}`;
  }
  if (k.startsWith('#') || /^\d+$/.test(k)) {
    const id = Number(k.replace('#', ''));
    if (!Number.isFinite(id)) return 'error: grab #<sky plane id>';
    return sys.grabTarget('plane', id);
  }
  const what = k === 'bus' || k === 'tanker' || k === 'lorry' ? 'truck' : k === 'people' || k === 'npc' || k === 'man' || k === 'woman' ? 'person' : k === 'wreck' || k === 'wing' || k === 'debris' ? 'piece' : k === 'airliner' || k === 'jet' ? 'plane' : k === 'thing' || k === 'body' ? 'any' : k;
  if (what === 'cow' || what === 'animal' || what === 'sheep' || what === 'pig' || what === 'horse') return 'error: animals are not grabbable yet (C05 has no per-animal pick); try "grab person"';
  if (!KINDS.includes(what)) return `error: grab [nearest] ${KINDS.join('|')} · grab #<sky id> · grab distance <m> · grab spin on|off · grab drop`;
  return sys.grabTarget(what);
}

function throwCommand(args: string[]): string {
  if (!sys || !gctx) return notReady;
  const ctx = gctx;
  let charge = 0;
  const ci = args.indexOf('charge');
  let words = args;
  if (ci >= 0) {
    charge = Number(args[ci + 1]);
    if (!Number.isFinite(charge)) charge = GG.maxChargeS;
    words = [...args.slice(0, ci), ...args.slice(ci + 2)];
  }
  const ai = words.indexOf('at');
  if (ai < 0) return sys.throwNow(null, charge);
  const t = words.slice(ai + 1);
  const o = ctx.origin.offset;
  if (t.join(' ') === 'nearest building' || t[0] === 'building') {
    const name = sys.nearestBuilding(_at);
    if (!name) return 'error: no building within 400 m';
    return `${sys.throwNow(_at, charge)} · ${name}`;
  }
  const nums = t.map(Number);
  if (nums.length === 3 && nums.every(Number.isFinite)) return sys.throwNow(_at.set(nums[0], nums[1], nums[2]), charge);
  if (nums.length === 2 && nums.every(Number.isFinite)) {
    _at.set(nums[0], ctx.world.groundHeightAt(nums[0] - o.x, nums[1] - o.z) + 2, nums[1]);
    return sys.throwNow(_at, charge);
  }
  const ft = ctx.commands.findTarget(t);
  if (!ft) return `error: no place "${t.join(' ')}" (nearest building | x y z | x z | a place name)`;
  _at.set(ft.x, ctx.world.groundHeightAt(ft.x - o.x, ft.z - o.z) + 3, ft.z);
  return `${sys.throwNow(_at, charge)} · ${ft.name}`;
}

const SETUP = 'become foot; wait 1.2; weapon gravityGun; spawn fleet.bus ahead 16; spawn god.dumb-car.coupe x3 ahead 30';

registerAgentCommand(
  'grab',
  (args) => grabCommand(args),
  'grab [nearest] car|truck|bus|person|piece|plane|prop|any · grab #<sky plane id> · grab (nearest body) · grab distance <4–40> · grab spin on|off · grab drop · grab info — X07 gravity gun (selects it): the thing lifts off with a wobble and hangs in front of you (heavy things sway: allow 1–2 s); sky planes only below 400 m (they stop flying). Then: throw',
  { feature: NAME },
);
registerAgentCommand(
  'throw',
  (args) => throwCommand(args),
  'throw [at <nearest building | x y z | x z | place>] [charge 0–2] — X07: throw what the gravity gun holds (83 m/s = 300 km/h, charge 2 = 167 m/s = 600 km/h + sonic crack; a fully charged car punches through a ground floor). Example: grab nearest truck; wait 1.5; throw at nearest building charge 2',
  { feature: NAME, aliases: ['hurl', 'yeet'] },
);
registerAgentCommand(
  'ungrab',
  () => grabCommand(['drop']),
  'ungrab — X07: let go of what the gravity gun holds (it falls; damping, gravity and CCD restored)',
  { feature: NAME, aliases: ['letgo'] },
);
registerAgentCommand(
  'gravitygun',
  (args, _raw, ctx) => {
    if (!sys) return notReady;
    const k = (args[0] ?? 'info').toLowerCase();
    if (k === 'setup' || k === 'try') return ctx.commands.run(SETUP).split('\n').slice(-2).join(' · ');
    return JSON.stringify(sys.info());
  },
  `gravitygun setup — the Codex demo (${SETUP}) · gravitygun info — state, the held thing (mass, offset from the hold point, speed), throws, impacts (last dp), punches, settle time + overshoot of the last grab, the restore log`,
  { feature: NAME, aliases: ['gg', 'x07'] },
);

registerAgentState(NAME, () => sys?.info() ?? null);

registerCodex({
  id: 'X07',
  title: 'Gravity gun',
  pitch: 'Grab anything with a body, spin it, throw it at 300 km/h.',
  category: 'Weapons',
  feature: NAME,
  controls: {
    pc: 'Mouse wheel / Z → Tools → Gravity gun (on foot, as the hero, from a heli) · hold I / right mouse = beam: aim at a car, a bus, a person, a wreck piece or a low airliner (it sparkles), the beam reaches out and takes it · while holding: mouse wheel or [ ] = distance 4–40 m, Shift = spin, J / left mouse = throw (hold up to 2 s: charged, 600 km/h, sonic crack) · release I = drop · J with nothing held = a gravity punt',
    pad: 'ALT hold = beam / grab · FIRE = throw (hold = charge) · D-pad ↑ / ↓ = farther / closer · BOOST = spin',
    phone: 'BEAM (the ALT button) hold = grab; slide your thumb up / down on it = distance · FIRE = throw (hold = charge, the ring fills) · SPIN appears while you hold something',
  },
  actions: ['weapon.alt', 'weapon.fire', 'weapon.next', 'gravitygun.far'],
  tryIt: SETUP,
});

registerGodItem({
  id: 'gravitygun.equip', tab: 'weapons', section: 'Gravity gun', label: 'Gravity gun in hand (on foot)', icon: '🧲', feature: NAME, kind: 'button',
  onPress: () => {
    if (gctx) gctx.commands.run('become foot; wait 1; weapon gravityGun');
  },
  command: 'become foot; wait 1; weapon gravityGun',
});
registerGodItem({
  id: 'gravitygun.setup', tab: 'weapons', section: 'Gravity gun', label: 'Bus + 3 cars to throw', icon: '🚌', feature: NAME, kind: 'button',
  onPress: () => {
    if (gctx) gctx.commands.run(SETUP);
  },
  command: 'gravitygun setup',
});

export { GRAVITY_ID };
