/**
 * X08 · WEIRD WEAPONS (T7): the silly drawer of the arsenal, all physical.
 *  - Launcher.ts: body launcher core — ragdoll cannon (C03 people, ALT charge 30–90 m/s), car launcher (V01 random
 *    cars at 70 m/s, 1 Hz → 5 Hz auto, impacts = D01 ½mΔv²), cow catapult (C05 loose cows at +35°, ALT = arc).
 *  - Bubbles.ts: the bubble gun (1 instanced draw call, thin-film shader): wraps bodies / people / animals, they float
 *    8 s and fall when it pops (bullets and blasts pop it early).
 *  - SizeRay.ts: grow / shrink ray (fleet cars, animals, people, sky planes (X08-c); giants crush).
 *  - Commands: `weird setup|farm|info|clear` (x08), `bubble …`, `size …`; agent state `weirdweapons`.
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem } from '../../game/registry';
import { missileSystem } from '../weapons/compat';
import { WeirdWeapons, WEIRD_IDS } from './WeirdWeapons';

const NAME = 'weirdweapons';

declare module '../../game/features' {
  interface FeatureMap {
    weirdweapons: WeirdWeapons;
  }
}

let sys: WeirdWeapons | null = null;
let runCtx: GameContext | null = null;

registerFeature({
  name: NAME,
  ids: ['X08'],
  slot: 'postCamera',
  order: 10,
  create: (ctx: GameContext) => {
    sys = new WeirdWeapons(ctx);
    runCtx = ctx;
    ctx.features.weirdweapons = sys;
    return sys;
  },
});

const notReady = 'error: weird weapons are off (?no=weirdweapons)';
const _p = new THREE.Vector3();
const _q = new THREE.Vector3();

const SETUP = 'become foot; wait 1.2; weapon carLauncher; spawn fleet.bus ahead 40';
const SETUP_FARM = 'become foot; wait 1.2; animals herd cows 3 ahead 22; weapon sizeRay';

/** "nearest car|truck|cow|person…" → what the bubble / size commands act on. */
function pickWords(args: string[]): { what: string; times: number } {
  let times = 1;
  const ti = args.indexOf('times');
  if (ti >= 0) {
    const n = Number(args[ti + 1]);
    if (Number.isFinite(n)) times = Math.max(1, Math.min(6, Math.round(n)));
  }
  const words = args.filter((x, i) => x !== 'nearest' && x !== 'the' && x !== 'a' && !(ti >= 0 && (i === ti || i === ti + 1)));
  const k = words[0] ?? 'car';
  const what = k === 'cows' || k === 'ox' || k === 'pig' || k === 'sheep' || k === 'horse' || k === 'animal' ? (k === 'cows' ? 'cow' : k) : k === 'bus' || k === 'tanker' || k === 'lorry' ? 'truck' : k === 'people' || k === 'npc' || k === 'man' || k === 'woman' ? 'person' : k === 'jet' || k === 'airliner' ? 'plane' : k;
  return { what, times };
}

function bubbleCommand(args: string[], ctx: GameContext): string {
  const s = sys;
  if (!s) return notReady;
  const a0 = args[0] ?? 'nearest';
  if (a0 === 'pop' || a0 === 'popall') return `popped ${s.bubbles.popAll()} bubble(s)`;
  if (a0 === 'info') return JSON.stringify(s.bubbles.info());
  const { what } = pickWords(args);
  const p = s.focus(_p);
  if (what === 'car' || what === 'truck') {
    const big = what === 'truck';
    const v = s.nearestFleet(p, 220, big) ?? s.spawnAhead(big);
    if (!v || !v.body) return `error: no ${what} (V01 fleet off?)`;
    if (!s.bubbles.wrapBody(v.body)) return 'error: no free bubble (8 wrapped at most) or it is wrapped already';
    return `bubbled ${v.def.name} at ${Math.round(v.position.distanceTo(p))} m: it floats up for 8 s, then pops (bubble pop = now)`;
  }
  if (what === 'person') {
    const R = ctx.ragdolls;
    const d = ctx.npcs.nearestPerson?.(p.x, p.y, p.z, 120, 0, 0, -2, _q) ?? -1;
    if (d >= 0 && s.bubbles.seekPerson(_q)) return `bubbling a person ${Math.round(d)} m away`;
    const hit = { id: -1, point: new THREE.Vector3(), normal: new THREE.Vector3(), distance: 0, owner: null };
    const id = R ? R.nearest(p.x, p.y, p.z, 120, hit) : -1;
    if (id >= 0 && s.bubbles.wrapPerson(id)) return 'bubbled a ragdoll';
    return 'error: nobody within 120 m (try: crowd here / ragdoll here 10)';
  }
  if (what === 'cow' || what === 'animal' || what === 'pig' || what === 'sheep' || what === 'horse' || what === 'ox') {
    const slot = s.bubbles.animals.nearest(p, 250, what === 'animal' ? null : what);
    if (slot < 0) return `error: no ${what} within 250 m (try: weird farm)`;
    return s.bubbles.wrapAnimal(slot) ? `bubbled a ${what}` : 'error: no free bubble';
  }
  return 'error: bubble [nearest] car|truck|person|cow|animal · bubble pop · bubble info';
}

function sizeCommand(args: string[], ctx: GameContext): string {
  const s = sys;
  if (!s) return notReady;
  const a0 = args[0] ?? 'info';
  if (a0 === 'info' || a0 === 'log') return JSON.stringify(s.size.info());
  if (a0 === 'mode') {
    s.size.grow = args[1] !== 'shrink';
    return `size ray: ${s.size.grow ? 'grow' : 'shrink'}`;
  }
  if (a0.startsWith('#') || /^\d+$/.test(a0)) {
    // X08-c: size #id s — a real sky plane to s × its model size (mass 50 kg–400 t)
    const id = parseInt(a0.replace('#', ''), 10);
    const f = Number(args[1]);
    if (!Number.isFinite(id) || !(f > 0)) return 'error: size #id s (e.g. size #12 3 = three times its size; ids: traffic real)';
    return s.size.zapPlane(id, f);
  }
  if (a0 !== 'grow' && a0 !== 'shrink') return 'error: size grow|shrink [nearest] car|truck|cow|animal|person [times n] · size mode grow|shrink · size info';
  const grow = a0 === 'grow';
  const { what, times } = pickWords(args.slice(1));
  const p = s.focus(_p);
  if (what === 'car' || what === 'truck') {
    const big = what === 'truck';
    const v = s.nearestFleet(p, 220, big) ?? s.spawnAhead(big);
    if (!v) return `error: no ${what} (V01 fleet off?)`;
    return s.size.zapNow('car', grow, times, { v, point: v.position });
  }
  if (what === 'cow' || what === 'animal' || what === 'pig' || what === 'sheep' || what === 'horse' || what === 'ox') {
    const slot = s.bubbles.animals.nearest(p, 250, what === 'animal' ? null : what);
    if (slot < 0) return `error: no ${what} within 250 m (try: weird farm)`;
    const pt = s.bubbles.animals.pointOf(slot, s.bubbles.animals.herdOf(slot), _q) ?? _q.copy(p);
    return s.size.zapNow('animal', grow, times, { ani: slot, point: pt });
  }
  if (what === 'person') {
    const d = ctx.npcs.nearestPerson?.(p.x, p.y, p.z, 120, 0, 0, -2, _q) ?? -1;
    if (d < 0) return 'error: nobody within 120 m';
    ctx.npcs.ragdollHit?.(_q.x, _q.y + 1, _q.z, 0.9, 0, 3, 0);
    _q.y += 1;
    return s.size.zapNow('person', grow, times, { rag: -1, point: _q });
  }
  if (what === 'plane') {
    // the nearest intact real sky plane to the focus
    const T = missileSystem(ctx)?.traffic;
    let best = null as null | { id: number; pos: THREE.Vector3 };
    let bd = Infinity;
    if (T) for (const pl of T.planes) {
      if (pl.gone || pl.hit) continue;
      const d = pl.pos.distanceToSquared(p);
      if (d < bd) (bd = d), (best = pl);
    }
    if (!best) return 'error: no real sky plane near (traffic real · spawn plane.airliner)';
    return s.size.zapNow('plane', grow, times, { sky: best.id, point: best.pos });
  }
  return `error: size: unknown target "${what}"`;
}

registerAgentCommand('bubble', (args, _raw, ctx) => bubbleCommand(args, ctx),
  'bubble [nearest] car|truck|person|cow|animal — X08 bubble gun without aiming: wraps the nearest one (a car / truck is spawned 18 m ahead when none is near); it floats up ≈ 3 m/s for 8 s, bobbing, then the bubble pops and it falls (the landing damages) · bubble pop (pop every bubble now) · bubble info (wrapped things, heights)',
  { feature: NAME, aliases: ['bubbles'] });
registerAgentCommand('size', (args, _raw, ctx) => sizeCommand(args, ctx),
  'size grow|shrink [nearest] car|truck|cow|animal|person|plane [times n] — X08 grow / shrink ray without aiming (×2 / ×½ per zap, stacks, 0.1–12×; cars ≤ 10×; sky planes: mass 50 kg–400 t): e.g. size grow nearest cow times 3 (a 20 m cow that crushes what it lands on) · size #id s (a real sky plane to s × its size, e.g. size #12 4; ids: traffic real) · size mode grow|shrink · size info (the last resize: collider half extents before / after, mass, speed 1 s later)',
  { feature: NAME, aliases: ['resize'] });
registerAgentCommand('weird', (args, _raw, ctx) => {
  if (!sys) return notReady;
  const k = (args[0] ?? 'info').toLowerCase();
  if (k === 'setup' || k === 'try') return ctx.commands.run(SETUP).split('\n').slice(-2).join(' · ');
  if (k === 'farm' || k === 'cows') return ctx.commands.run(SETUP_FARM).split('\n').slice(-2).join(' · ');
  if (k === 'clear' || k === 'reset') {
    sys.clear();
    return 'every launched person / car / cow removed, every bubble popped';
  }
  return JSON.stringify(sys.info());
}, `weird setup — on foot with the car launcher, a bus 40 m ahead (${SETUP}) · weird farm — three cows 22 m ahead + the size ray (${SETUP_FARM}) · weird clear · weird info (live launched bodies, cars in flight, impacts + last dp, bubbles, the size log). Weapons: ${WEIRD_IDS.join(', ')} (weapon <id>; trigger <s>; trigger alt <s>)`,
{ feature: NAME, aliases: ['x08'] });

registerAgentState(NAME, () => sys?.info() ?? null);

registerCodex({
  id: 'X08',
  title: 'Weird weapons',
  pitch: 'Fire people, cars and cows; float things away in soap bubbles; zap a cow until it is 20 m tall, or a prop plane until it blots out the sun.',
  category: 'Weapons',
  feature: NAME,
  controls: {
    pc: 'Mouse wheel / Z → Weird: J / left mouse = fire (hold: full auto on the car launcher and the bubble gun) · I / right mouse: ragdoll cannon = charge (hold, release fires 30–90 m/s), cow catapult = arc preview, grow / shrink ray = toggle GROW ⇄ SHRINK',
    pad: 'FIRE = fire · ALT = charge / arc preview / grow ⇄ shrink · WHEEL = pick',
    phone: 'FIRE = fire · ALT = charge / ARC / GROW ⇄ SHRINK (the label shows the ray mode) · WEAPON chip = pick',
  },
  actions: ['weapon.fire', 'weapon.alt', 'weapon.next'],
  tryIt: SETUP_FARM,
});

const equip = (id: string, label: string, icon: string): void => {
  const cmd = `become foot; wait 1; weapon ${id}`;
  registerGodItem({
    id: `weirdweapons.${id}`, tab: 'weapons', section: 'Weird weapons', label, icon, feature: NAME, kind: 'button',
    onPress: () => runCmd(cmd),
    command: cmd,
  });
};
function runCmd(cmd: string): void {
  runCtx?.commands.run(cmd);
}
equip('ragdollCannon', 'Ragdoll cannon (on foot)', '🤸');
equip('carLauncher', 'Car launcher (on foot)', '🚗');
equip('cowCatapult', 'Cow catapult (on foot)', '🐄');
equip('bubbleGun', 'Bubble gun (on foot)', '🫧');
equip('sizeRay', 'Grow / shrink ray (on foot)', '📏');
registerGodItem({
  id: 'weirdweapons.farm', tab: 'weapons', section: 'Weird weapons', label: 'Three cows + the size ray', icon: '🐮', feature: NAME, kind: 'button',
  onPress: () => runCmd(SETUP_FARM),
  command: 'weird farm',
});
registerGodItem({
  id: 'weirdweapons.giant', tab: 'weapons', section: 'Weird weapons', label: 'Giant cow (grow the nearest ×3)', icon: '🦣', feature: NAME, kind: 'button',
  onPress: () => runCmd('size grow nearest cow times 3'),
  command: 'size grow nearest cow times 3',
});
