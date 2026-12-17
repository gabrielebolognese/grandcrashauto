import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { HERO } from './config';
import { HIP } from './Controller';
import { heroFoes } from './foes';
import type { HeroSystem } from './HeroSystem';
import type { HeroCamMode } from './types';

const _p = new THREE.Vector3();
const _d = new THREE.Vector3();
const CAMS: readonly HeroCamMode[] = ['chase', 'far', 'shoulder', 'front', 'orbit'];
const FORMS = ['base', 'gold', 'blue', 'violet'] as const;
const QUEUED = new Set(['fly', 'stop', 'dash', 'land', 'look', 'punch', 'burst', 'blink', 'slam', 'cam', 'form', 'blast', 'beam', 'pound', 'grab', 'throw', 'drag', 'ride', 'snap', 'release', 'lift', 'puppet', 'combo', 'uppercut', 'rush', 'hammer', 'helm', 'board', 'orb', 'dodge', 'barrage', 'atlas', 'slab', 'vortex', 'maelstrom', 'dome', 'bulwark']);

/** `hero …` sub-commands wait for a running teleport (G02 warp) to land first (in order). */
const pending: { args: string[]; raw: string }[] = [];

export const HERO_DOC =
  'hero [here] · hero at <place|x z> [agl N] · hero fly <n|e|s|w|deg|to place> [speed N] [agl N] · hero stop · hero dash [s] · hero land · ' +
  'hero look <nearest plane|nearest car|place|x y z> · hero punch [nearest car|nearest person] · hero cam chase|far|shoulder|front|orbit · ' +
  'hero form base|gold|blue|violet|next [fast|quiet] · hero burst · hero blink · hero slam [from <agl>] · ' +
  'hero blast [n] [at <target>] · hero beam [charge 0.4–2.5] [at <target>] [sweep left|right <deg>] · hero pound · ' +
  'hero grab [nearest plane|<id>|nearest ship|ship <id>] · hero throw [at <target>] · hero drag down · hero slam (holding a ship) · hero snap · hero ride [wing left|wing right|tail] · ' +
  'hero punch engine <n>|wing left|wing right|through|tail · hero lift · hero release · hero puppet [send|nearest to <target>] · ' +
  'hero combo [nearest car|nearest person|nearest plane|nearest ship|target] · hero uppercut <target> · hero rush <target> · hero hammer · ' +
  'hero helm [nearest|<ship id>] (alias hero board ship …: take her helm, a swoop from far) · ' +
  'hero board [nearest|<plane id>] (into a flying plane\'s cabin) · hero smash out · hero burst up · hero rip wing left|right · ' +
  'hero pilot · hero walk · hero nosedive · hero blink out · hero bowl · hero rescue · ' +
  'hero orb [charge 1–8] [at <target>] (Sky Orb: gather, then throw) · hero orb drop [charge N] · hero orb cancel · ' +
  'hero blink [forward N|up N|<target>] · hero dodge left|right · hero dash <n|e|s|w|deg|to place> [s] [speed N] (super-speed, hugs the ground) · hero barrage <target> · hero status';

/** The number after `key` in args (NaN = absent). */
function numAfter(args: readonly string[], key: string): number {
  const i = args.indexOf(key);
  if (i < 0 || i + 1 >= args.length) return NaN;
  return Number(args[i + 1]);
}

/** Words of a phrase up to the first keyword (speed / agl / at / sweep …). */
export function phrase(args: readonly string[], from: number): string[] {
  const out: string[] = [];
  for (let i = from; i < args.length; i++) {
    const w = args[i];
    if (w === 'speed' || w === 'agl' || w === 'alt' || w === 'charge' || w === 'sweep' || w === 'at' || w === 'from') break;
    out.push(w);
  }
  return out;
}

function becomeHero(ctx: GameContext): string | null {
  if (ctx.hero?.active) return null;
  const cm = ctx.control as { becomeNow?: (id: string, o?: object) => string };
  const r = cm.becomeNow ? cm.becomeNow('hero') : (void ctx.control.become('hero'), 'becoming the hero');
  return r.startsWith('error') ? r : null;
}

/** LOCAL point of a place phrase or "x z" (absolute) / "x y z" (absolute) numbers; null = unknown. */
function resolvePoint(ctx: GameContext, words: string[], out: THREE.Vector3, sys: HeroSystem): string | null {
  const nums = words.map(Number);
  const off = ctx.origin.offset;
  if (words.length === 2 && nums.every(Number.isFinite)) {
    out.set(nums[0] - off.x, 0, nums[1] - off.z);
    out.y = sys.ctl.floorAt(out.x, out.z);
    return `${Math.round(nums[0])} ${Math.round(nums[1])}`;
  }
  if (words.length === 3 && nums.every(Number.isFinite)) {
    out.set(nums[0] - off.x, nums[1], nums[2] - off.z);
    return `${Math.round(nums[0])} ${Math.round(nums[1])} ${Math.round(nums[2])}`;
  }
  const t = ctx.commands.findTarget(words);
  if (!t) return null;
  out.set(t.x - off.x, 0, t.z - off.z);
  out.y = sys.ctl.floorAt(out.x, out.z);
  return t.name;
}

/** Nearest sky plane (LOCAL centre → out) within 8 km; its name or null. */
function nearestPlane(ctx: GameContext, from: THREE.Vector3, out: THREE.Vector3): string | null {
  const sky = ctx.missiles?.sky;
  if (!sky?.length) return null;
  const off = ctx.origin.offset;
  let best = 8000;
  let name: string | null = null;
  for (const p of sky) {
    if (p.hit) continue;
    _d.set(p.ax - off.x, p.alt, p.az - off.z);
    const d = _d.distanceTo(from);
    if (d < best) {
      best = d;
      out.copy(_d);
      name = p.name;
    }
  }
  return name;
}

/** Point the hero's look (camera + crosshair) at a LOCAL point. */
function lookAt(sys: HeroSystem, p: THREE.Vector3): void {
  const s = sys.ctl.state;
  _d.subVectors(p, s.position);
  const h = Math.sqrt(_d.x * _d.x + _d.z * _d.z);
  s.yaw = Math.atan2(_d.x, _d.z);
  s.pitch = Math.max(-1.5, Math.min(1.5, Math.atan2(_d.y, Math.max(0.01, h))));
}

/** IHero.look (H02+): point the look at a LOCAL point. */
export function lookAtPoint(sys: HeroSystem, p: THREE.Vector3): void {
  lookAt(sys, p);
}

/**
 * IHero.lookWords (H02+): 'nearest plane' / 'plane' · 'nearest car' / 'car' · 'nearest person' / 'person' · a place ·
 * 'x z' / 'x y z' (absolute) → look at it, LOCAL point → out. Returns its name or null.
 */
export function lookAtWords(sys: HeroSystem, words: string[], out: THREE.Vector3): string | null {
  const ctx = sys.ctx;
  const s = sys.ctl.state;
  const what = words.join(' ');
  let name: string | null = null;
  if (what === 'nearest plane' || what === 'plane') name = nearestPlane(ctx, s.position, out);
  else if (what === 'nearest car' || what === 'car') {
    name = sys.melee.nearestCar(s.position, 400, 0, 1, -2, out) >= 0 ? 'the nearest car' : null;
    if (name) out.y += 0.8;
  } else if (what === 'nearest person' || what === 'person') {
    name = (ctx.npcs.nearestPerson?.(s.position.x, s.position.y, s.position.z, 300, 0, 1, -2, out) ?? -1) >= 0 ? 'the nearest person' : null;
    if (name) out.y += 1;
  } else if (what === 'rival' || what === 'vantor' || what === 'the rival') {
    // H09: the rival fighter (a foe of the hero)
    const f = heroFoes()[0];
    if (f?.hittable()) {
      out.copy(f.center);
      name = f.label;
    }
  } else name = resolvePoint(ctx, words, out, sys);
  if (name) lookAt(sys, out);
  return name;
}

/** A fast autopilot start: a dash crack along the look (the autopilot steers from there, quick acceleration). */
function launch(sys: HeroSystem): void {
  sys.dash(1.2, false);
}

/** Run the queued commands once the teleport is done (HeroSystem.update calls it). */
export function flushHeroPending(sys: HeroSystem): void {
  if (!pending.length) return;
  if (sys.ctx.features.teleport?.busy) return;
  const list = pending.splice(0, pending.length);
  for (const p of list) {
    const r = runHeroCommand(sys, p.args, p.raw);
    if (r.startsWith('error')) sys.ctx.events.emit('toast', { text: `⚠ ${r.slice(7)}`, ms: 2000 });
  }
}

export function runHeroCommand(sys: HeroSystem, args: string[], raw: string): string {
  const ctx = sys.ctx;
  const sub = args[0] ?? 'here';
  if (sub === 'status') return JSON.stringify(heroStatus(sys));
  if (QUEUED.has(sub) && ctx.features.teleport?.busy) {
    if (pending.length < 8) pending.push({ args: args.slice(), raw });
    return `hero ${sub}: queued until the teleport lands`;
  }
  // H06: cabin sub-commands (board a plane, smash out, blink out, pilot, walk…) work before he becomes the controllable
  const pre = sys.powerPreCommand(args, raw);
  if (pre !== null) return pre;
  // H02–H10 powers own their sub-commands (blast, beam, pound, slam from …): asked first, the hero becomes first
  if (sub !== 'here' && sub !== 'become' && sub !== 'on' && sub !== 'at') {
    const e0 = becomeHero(ctx);
    if (e0) return e0;
    const r = sys.powerCommand(args, raw);
    if (r !== null) return r;
  }
  if (sub === 'here' || sub === 'become' || sub === 'on') {
    const e = becomeHero(ctx);
    return e ?? (sys.active ? 'you are Kestrel, the ki hero' : 'becoming the hero');
  }
  if (sub === 'at') {
    const agl = numAfter(args, 'agl');
    const words = phrase(args, 1);
    if (!words.length) return 'error: hero at <place|x z> [agl N]';
    const tp = ctx.features.teleport;
    const alt = Number.isFinite(agl) && agl > 0.5 ? agl : 'ground';
    if (tp) {
      const nums = words.map(Number);
      let dest = words.length === 2 && nums.every(Number.isFinite) ? { name: `${words[0]} ${words[1]}`, icon: '⚡', ax: nums[0], az: nums[1] } : tp.resolve(words.join(' '));
      if (!dest) {
        const t = ctx.commands.findTarget(words);
        if (t) dest = { name: t.name, icon: '⚡', ax: t.x, az: t.z };
      }
      if (!dest) return `error: no place called "${words.join(' ')}"`;
      return tp.go(dest, { as: 'hero', alt, exact: true, speed: 0 });
    }
    const name = resolvePoint(ctx, words, _p, sys);
    if (!name) return `error: no place called "${words.join(' ')}"`;
    const e = becomeHero(ctx);
    if (e) return e;
    _p.y += (alt === 'ground' ? 0 : alt) + HIP;
    sys.teleport(_p);
    return `hero at ${name}${alt === 'ground' ? '' : `, ${Math.round(alt as number)} m up`}`;
  }
  const e = becomeHero(ctx);
  if (e) return e;
  const s = sys.ctl.state;
  const ap = sys.ctl.ap;
  switch (sub) {
    case 'fly': {
      const speed = Number.isFinite(numAfter(args, 'speed')) ? Math.max(5, numAfter(args, 'speed')) : HERO.boost;
      const agl = numAfter(args, 'agl');
      const words = phrase(args, 1);
      if (s.mode === 'ground') sys.ctl.takeOff(HERO.takeoffSpeed);
      ap.on = true;
      ap.land = false;
      ap.onArrive = null;
      ap.speed = speed;
      ap.agl = Number.isFinite(agl) ? Math.max(1, agl) : -1;
      ap.arriveR = Math.max(6, speed * 0.05);
      if (words[0] === 'to') {
        const name = resolvePoint(ctx, words.slice(1), _p, sys);
        if (!name) return `error: no place called "${words.slice(1).join(' ')}"`;
        // arrive above it: at the asked agl, else at the height you fly now
        _p.y = Number.isFinite(agl) ? _p.y + agl + HIP : Math.max(s.position.y, _p.y + 30 + HIP);
        ap.hasTarget = true;
        ap.brake = true;
        ap.target.copy(_p);
        lookAt(sys, _p);
        if (speed > 200) launch(sys);
        const d = Math.round(_p.distanceTo(s.position));
        return `flying to ${name} at ${Math.round(speed)} m/s (${d >= 1000 ? `${(d / 1000).toFixed(1)} km` : `${d} m`})`;
      }
      const w = words[0] ?? 'n';
      const h = w === 'n' || w === 'north' ? 0 : w === 'e' || w === 'east' ? 90 : w === 's' || w === 'south' ? 180 : w === 'w' || w === 'west' ? 270 : Number(w);
      if (!Number.isFinite(h)) return 'error: hero fly <n|e|s|w|deg|to place> [speed N] [agl N]';
      const r = (h * Math.PI) / 180;
      ap.hasTarget = false;
      ap.dir.set(Math.sin(r), 0, -Math.cos(r));
      s.yaw = Math.atan2(ap.dir.x, ap.dir.z);
      s.pitch = -0.05;
      if (speed > 200) launch(sys);
      return `flying heading ${Math.round(((h % 360) + 360) % 360)}° at ${Math.round(speed)} m/s`;
    }
    case 'stop':
      ap.on = false;
      s.dash = 0;
      return 'hovering';
    case 'dash': {
      const sec = Number(args[1]);
      sys.dash(Number.isFinite(sec) && sec > 0 ? sec : HERO.dashS);
      ap.on = false;
      return `dash for ${(Number.isFinite(sec) && sec > 0 ? sec : HERO.dashS).toFixed(1)} s`;
    }
    case 'land': {
      if (s.mode === 'ground') return 'already on the ground';
      ap.on = true;
      ap.land = true;
      ap.hasTarget = false;
      ap.onArrive = null;
      ap.speed = THREE.MathUtils.clamp(s.agl * 0.35, 60, 450 * sys.powerScale());
      if (sys.ctl.upOn) {
        sys.ctl.fpitch = -1.1; // ASK-T2-mxrcnaro: look down at the planet
        sys.ctl.writeAim();
      } else s.pitch = -1.1;
      return `diving ${Math.round(s.agl)} m at ${Math.round(ap.speed)} m/s`;
    }
    case 'look': {
      const words = phrase(args, 1);
      const what = words.join(' ');
      let name: string | null = null;
      if (what === 'nearest plane' || what === 'plane') name = nearestPlane(ctx, s.position, _p);
      else if (what === 'nearest car' || what === 'car') name = sys.melee.nearestCar(s.position, 400, 0, 1, -2, _p) >= 0 ? 'the nearest car' : null;
      else if (what === 'nearest person' || what === 'person') name = (ctx.npcs.nearestPerson?.(s.position.x, s.position.y, s.position.z, 300, 0, 1, -2, _p) ?? -1) >= 0 ? 'the nearest person' : null;
      else name = resolvePoint(ctx, words, _p, sys);
      if (!name) return `error: nothing to look at called "${what}"`;
      lookAt(sys, _p);
      return `looking at ${name}`;
    }
    case 'punch': {
      const what = phrase(args, 1).join(' ') || 'nearest car';
      let found = -1;
      if (what.includes('person') || what.includes('people') || what.includes('npc')) {
        found = ctx.npcs.nearestPerson?.(s.position.x, s.position.y - HIP + 1, s.position.z, 220, 0, 1, -2, _p) ?? -1;
        if (found >= 0) _p.y += 1.1;
      } else found = sys.melee.nearestCar(s.position, 220, 0, 1, -2, _p);
      if (found < 0) return `error: no ${what.replace('nearest ', '')} within 220 m`;
      _d.subVectors(_p, s.position);
      _d.y = 0;
      const l = _d.length();
      if (l > 0.1) _d.multiplyScalar(1 / l);
      const stop = what.includes('car') || !what.includes('person') ? 2.4 : 1.1;
      const goal = new THREE.Vector3().copy(_p).addScaledVector(_d, -stop);
      goal.y = Math.max(goal.y, _p.y);
      lookAt(sys, _p);
      if (l < HERO.punchReach + stop) {
        sys.melee.fire(sys.meleeHost, false);
        return `punch ${what}`;
      }
      sys.lungeTo(goal, () => {
        const t = sys.melee.find(sys.meleeHost, HERO.punchReach + 1.5, 90);
        if (t) sys.melee.strike(sys.meleeHost, t);
      });
      return `lunging at ${what} (${Math.round(l)} m)`;
    }
    case 'cam': {
      const m = args[1] as HeroCamMode;
      if (!CAMS.includes(m)) return `error: hero cam ${CAMS.join('|')}`;
      sys.cam.set(m);
      return `hero cam ${m}`;
    }
    case 'form': {
      const f = (args[1] ?? 'base') as (typeof FORMS)[number];
      if (!FORMS.includes(f)) return `error: hero form ${FORMS.join('|')}`;
      sys.setForm(f);
      return `form ${f}`;
    }
    case 'burst':
      sys.burst();
      return 'ki burst';
    case 'blink':
      sys.blink();
      return 'blink';
    case 'slam':
      sys.slam();
      return s.mode === 'ground' ? 'stomp' : 'meteor dive';
    case 'helm':
    case 'board': {
      // T7 SH02: take a ship's helm (in reach: at once; else the swoop to her bridge)
      const w = (args[1] ?? 'nearest').toLowerCase();
      return sys.helm.command(w === 'ship' ? (args[2] ?? 'nearest').toLowerCase() : w);
    }
    default:
      return `error: ${HERO_DOC}`;
  }
}

/** gca.json().features.hero and `hero status`. ABSOLUTE position (x, y, z). */
export function heroStatus(sys: HeroSystem): Record<string, unknown> {
  const s = sys.ctl.state;
  const off = sys.ctx.origin.offset;
  const t = sys.target;
  const out: Record<string, unknown> = {
    active: sys.active,
    mode: s.mode,
    form: s.form,
    pos: [Math.round(s.position.x + off.x), Math.round(s.position.y), Math.round(s.position.z + off.z)],
    speed: Math.round(s.speed),
    agl: Math.round(s.agl),
    dash: Math.round(s.dash * 10) / 10,
    supersonic: s.supersonic,
    grabbing: s.grabbing,
    charging: s.charging,
    target: t ? { kind: t.kind, label: t.label, distance: Math.round(t.distance), locked: t.locked } : null,
    autopilot: sys.ctl.ap.on ? (sys.ctl.ap.land ? 'land' : sys.ctl.ap.hasTarget ? 'to' : 'heading') : null,
    cam: sys.cam.mode,
    booms: sys.stats.booms,
    landings: sys.stats.landings,
    lastLanding: Math.round(sys.lastLand.speed),
    lastCrater: sys.fxs.lastCrater.rc > 0 ? { kind: sys.fxs.lastCrater.kind, r: Math.round(sys.fxs.lastCrater.rc * 10) / 10, rim: Math.round(sys.fxs.lastCrater.rim * 10) / 10 } : null,
    smashes: sys.stats.smashes,
    punches: sys.melee.punches,
    maxSpeed: Math.round(sys.stats.maxSpeed),
    helm: sys.helm.status(),
  };
  sys.powerStatus(out);
  return out;
}
