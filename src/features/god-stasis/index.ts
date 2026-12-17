/**
 * T2-N08 · Stasis domes (T2): stop time in a bubble. Everything inside hangs (crawling at 1.5 % of its speed), every
 * hit is remembered as a glowing arrow, blasts inside are held as one merged fireball, and POP lets it all go at once
 * in a wave from the centre. Files: Stasis.ts (system: domes, frozen slots, loading, held blasts, pop, input),
 * Look.ts (shells + fireballs, arrows, motes, shards, inside grade: ≤ 4 draws + 1 quad), Sound.ts, config.ts.
 * Hooks in other lanes: F01 `Blast.blastAt` and D01 `DamageSystem.apply / blastNow` call `features.stasis.swallow`.
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem } from '../../game/registry';
import { registerMapAction, type MapTarget } from '../../ui/map/actions';
import { missileSystem } from '../weapons/compat';
import { nearestBodies } from '../god-strings/Ends';
import { SIZES, ST, sizeRadius, type DomeSize } from './config';
import { DROP_ACTION, Stasis, type StasisApi } from './Stasis';

const NAME = 'stasis';

declare module '../../game/features' {
  interface FeatureMap {
    stasis: StasisApi;
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** T2-N08: a dome went down (LOCAL centre). */
    'stasis.dropped': { id: number; position: THREE.Vector3; radius: number };
    /** T2-N08: a dome popped (LOCAL centre): what it let go and the stored energy (J). */
    'stasis.popped': { id: number; position: THREE.Vector3; radius: number; bodies: number; fireballs: number; energy: number };
  }
}

let sys: Stasis | null = null;

registerFeature({
  name: NAME,
  ids: ['T2-N08'],
  slot: 'postVehicle',
  order: 5,
  create: (ctx: GameContext) => {
    sys = new Stasis(ctx);
    ctx.features.stasis = sys;
    return sys;
  },
});

// ─────────────────────────────── god menu: World → Stasis ───────────────────────────────
const SEC = 'Stasis';
registerGodItem({ id: 'stasis.ahead', tab: 'world', section: SEC, label: 'Freeze ahead', icon: '⏸', feature: NAME, kind: 'button', onPress: () => soon(() => sys?.dropAhead()), command: 'stasis ahead' });
registerGodItem({ id: 'stasis.me', tab: 'world', section: SEC, label: 'Freeze around me (time stop)', icon: '⏸', feature: NAME, kind: 'button', onPress: () => soon(() => sys?.dropAround()), command: 'stasis me' });
registerGodItem({
  id: 'stasis.map', tab: 'world', section: SEC, label: 'Pick on the map', icon: '🎯', feature: NAME, kind: 'button',
  onPress: () => {
    const s = sys;
    if (!s) return;
    const ctx = s.ctx;
    window.setTimeout(() => {
      const ok = ctx.features.map?.pickPoint(
        (p) => {
          if (p) s.toast(dropAbs(ctx, p.ax, p.az, NaN, s.radius));
        },
        { title: 'Where does time stop?', icon: '⏸' },
      );
      if (!ok) s.toast('error: the map cannot open now');
    }, 90);
  },
  command: 'stasis at 0 -400',
});
registerGodItem({ id: 'stasis.popAll', tab: 'world', section: SEC, label: 'Pop all', icon: '💥', feature: NAME, kind: 'button', onPress: () => soon(() => sys?.pop('all')), command: 'stasis pop all' });
registerGodItem({
  id: 'stasis.size', tab: 'world', section: SEC, label: 'Dome size', icon: '⭕', feature: NAME, kind: 'choice',
  options: SIZES.map((s) => ({ value: s, label: `${s} · ${sizeRadius(s)} m` })),
  get: () => sys?.sizeName ?? 'M',
  set: (v) => {
    sys?.setSize(String(v) as DomeSize);
    sys?.ctx.features.god?.usePower?.('stasis');
  },
  command: 'stasis size l',
});
registerGodItem({ id: 'stasis.freezeMe', tab: 'world', section: SEC, label: 'Freeze me too', icon: '🧊', feature: NAME, kind: 'toggle', get: () => !!sys?.freezeMe, set: (v) => sys && (sys.freezeMe = !!v), command: 'stasis freezeme on' });
registerGodItem({ id: 'stasis.hold', tab: 'world', section: SEC, label: 'Auto-pop after (s, 0 = never)', icon: '⏱', feature: NAME, kind: 'slider', min: 0, max: 600, step: 10, get: () => ST.maxHold, set: (v) => (ST.maxHold = Number(v)), command: 'stasis hold 0' });

/** Menu presses: the menu blocks input this frame, so act on the next one. */
function soon(fn: () => string | undefined): void {
  window.setTimeout(() => {
    const r = fn();
    if (r) sys?.toast(r);
  }, 60);
}

// ─────────────────────────────── Codex ───────────────────────────────
registerCodex({
  id: 'T2-N08',
  title: 'Stasis domes',
  pitch: 'Stop time in a bubble. Hit what is inside. Then let go.',
  category: 'God mode',
  feature: NAME,
  controls: {
    pc: '8 drops a dome where you aim (mouse wheel while 8 is held = size) · 8 again aiming at a dome = POP it · hold 8 = pop all · Shift+8 = a dome around you (you keep moving) · ram, shoot, slap or blow up what is frozen: each hit grows a glowing arrow · explosions inside hang as one fireball until the pop',
    pad: 'View + RB (POWER) when stasis was the last god power: tap = drop / pop the one you aim at, hold = pop all · size and the rest in View → World → Stasis',
    phone: '☰ GOD → World → Stasis: ⏸ Freeze ahead / around me, 🎯 Pick on the map, size S · M · L · XL, 💥 Pop all · while a dome stands: the 💥 POP button · on the map: ⏸ Freeze here',
  },
  actions: [DROP_ACTION, 'god.power'],
  tryIt: 'teleport city; spawn bus x6 ahead 60 moving; wait 1.5; stasis ahead 60; wait 1; stasis hit ahead 60 power 3; wait 1; stasis pop all',
  caption: { pc: 'Press 8 on a pile-up, ram it, then 8 again', pad: 'View + RB on something, hit it, then again', phone: '☰ → World → Stasis → ⏸ Freeze ahead, then 💥 POP' },
  icon: '⏸',
});

registerAgentState(NAME, () => (sys ? sys.json() : { off: true }));

// ─────────────────────────────── map: ⏸ Freeze here ───────────────────────────────
registerMapAction({
  id: 'stasis.here',
  label: '⏸ Freeze here',
  icon: '⏸',
  targets: ['ground', 'place', 'plane', 'ship'],
  feature: NAME,
  order: 35,
  toast: 'all',
  aliases: ['stasis', 'freeze'],
  doc: 'a stasis dome (the current size) on the spot / place / sky plane / ship: everything inside stops until you pop it',
  run: (t: MapTarget, ctx: GameContext) => {
    const s = sys;
    if (!s) return 'error: the stasis feature is off';
    if (t.kind === 'plane' && t.id !== undefined) {
      const id = Number(t.id);
      const st = ctx.skyTraffic;
      const p = st && Number.isFinite(id) ? st.pin(id, 900) : null;
      if (p) {
        const b = missileSystem(ctx)?.traffic?.body(p);
        if (b) {
          const tt = b.translation();
          return s.drop(new THREE.Vector3(tt.x, tt.y, tt.z), Math.max(s.radius, 80));
        }
      }
    }
    return dropAbs(ctx, t.ax, t.az, NaN, s.radius);
  },
});

/** A dome at an ABSOLUTE x/z (alt NaN = on the ground + the lift). */
function dropAbs(ctx: GameContext, ax: number, az: number, alt: number, r: number): string {
  const s = sys;
  if (!s) return 'error: the stasis feature is off';
  const o = ctx.origin.offset;
  const x = ax - o.x, z = az - o.z;
  const g = groundAt(ctx, x, z);
  const y = Number.isFinite(alt) ? g + alt : g + r * ST.groundLift;
  return s.drop(new THREE.Vector3(x, y, z), r);
}

function groundAt(ctx: GameContext, x: number, z: number): number {
  try {
    const g = ctx.world.groundHeightAt(x, z);
    return Number.isFinite(g) ? g : 0;
  } catch {
    return 0;
  }
}

// ─────────────────────────────── commands ───────────────────────────────
const DOC =
  'stasis here|me (around you) · stasis ahead [N] (N m ahead of you; none = the crosshair) · stasis at <ax> <az> [alt A] · ' +
  'stasis on <place | plane nearest | bus nearest | car nearest | truck nearest> · any of them + [r R | s|m|l|xl] · ' +
  'stasis hit <ax> <az> | ahead N [power P] (loads force into what is frozen there) · stasis pop [id|all|near] · ' +
  'stasis list · stasis size s|m|l|xl|<m> · stasis freezeme on|off · stasis hold <s> (auto-pop, 0 = never)';

registerAgentCommand('stasis', (w, _raw, ctx) => command(w, ctx), DOC, { feature: NAME, aliases: ['timestop', 'freezedome'] });

interface Mods {
  r: number;
  alt: number;
  power: number;
  words: string[];
}

function mods(w: string[]): Mods {
  const m: Mods = { r: NaN, alt: NaN, power: 1, words: [] };
  for (let i = 0; i < w.length; i++) {
    const x = w[i];
    if ((x === 'r' || x === 'radius' || x === 'size') && Number.isFinite(Number(w[i + 1]))) m.r = Number(w[++i]);
    else if (x === 'alt' && Number.isFinite(Number(w[i + 1]))) m.alt = Number(w[++i]);
    else if (x === 'power' && Number.isFinite(Number(w[i + 1]))) m.power = Number(w[++i]);
    else if (x === 's' || x === 'm' || x === 'l' || x === 'xl') m.r = sizeRadius(x.toUpperCase() as DomeSize);
    else m.words.push(x);
  }
  return m;
}

/** A point N m ahead of you along your heading (LOCAL), at max(ground + lift, your height). */
function aheadOf(s: Stasis, n: number, r: number, out: THREE.Vector3): THREE.Vector3 {
  const ctx = s.ctx;
  const me = s.me(new THREE.Vector3());
  const dir = new THREE.Vector3();
  ctx.engine.camera.getWorldDirection(dir);
  try {
    const f = ctx.vehicle.state?.forward;
    if (ctx.game.mode === 'car' && f && f.lengthSq() > 1e-6) dir.copy(f);
  } catch {
    /* no car */
  }
  dir.y = 0;
  if (dir.lengthSq() < 1e-6) dir.set(0, 0, 1);
  dir.normalize();
  out.copy(me).addScaledVector(dir, n);
  const g = groundAt(ctx, out.x, out.z);
  out.y = Math.max(g + r * ST.groundLift, me.y);
  return out;
}

function command(w: string[], ctx: GameContext): string {
  const s = sys;
  if (!s) return 'error: the stasis feature is off';
  const verb = w[0] ?? '';
  const m = mods(w.slice(1));
  const r = Number.isFinite(m.r) ? m.r : s.radius;
  const p = new THREE.Vector3();
  switch (verb) {
    case '':
    case 'list':
    case 'status':
      return JSON.stringify(s.json());
    case 'here':
    case 'me':
    case 'around':
    case 'stop':
      return s.drop(s.me(p), r, { around: true });
    case 'ahead':
    case 'there':
    case 'crosshair': {
      const n = Number(m.words[0]);
      if (Number.isFinite(n) && n > 0) return s.drop(aheadOf(s, n, r, p), r);
      s.aim(p, r);
      return s.drop(p, r);
    }
    case 'at': {
      const ax = Number(m.words[0]), az = Number(m.words[1]);
      if (!Number.isFinite(ax) || !Number.isFinite(az)) return 'error: stasis at <ax> <az> [alt A] [r R]';
      return dropAbs(ctx, ax, az, m.alt, r);
    }
    case 'on': {
      const words = m.words;
      const w0 = words[0] ?? '';
      if (!w0) return 'error: stasis on <place | plane nearest | bus nearest>';
      const kindWord = w0 === 'nearest' || w0 === 'closest' ? words[1] : words[1] === 'nearest' || words[1] === 'closest' ? w0 : null;
      if (kindWord) {
        const near = s.me(new THREE.Vector3());
        const h = nearestBodies(ctx, kindWord, near, kindWord === 'plane' || kindWord === 'jet' ? 20000 : 800, 1, new Set());
        const b = h.length ? ctx.physics.world.getRigidBody(h[0]) : null;
        if (!b) return `error: no ${kindWord} near`;
        const t = b.translation();
        return s.drop(p.set(t.x, t.y, t.z), Number.isFinite(m.r) ? r : Math.max(r, kindWord === 'plane' || kindWord === 'jet' ? 90 : r));
      }
      const t = ctx.commands.findTarget(words);
      if (!t) return `error: no place "${words.join(' ')}"`;
      return dropAbs(ctx, t.x, t.z, m.alt, r);
    }
    case 'hit':
    case 'load':
    case 'push': {
      let at: THREE.Vector3;
      if (m.words[0] === 'ahead') at = aheadOf(s, Number(m.words[1]) || 60, s.radius, p);
      else if (m.words[0] === 'here' || m.words[0] === 'me') at = s.me(p);
      else {
        const ax = Number(m.words[0]), az = Number(m.words[1]);
        if (!Number.isFinite(ax) || !Number.isFinite(az)) return 'error: stasis hit <ax> <az> | ahead N [power P]';
        const o = ctx.origin.offset;
        at = p.set(ax - o.x, 0, az - o.z);
        at.y = groundAt(ctx, at.x, at.z) + 2;
      }
      // push away from you, a bit up; power 1 = +10 m/s on everything frozen within 25 m (× the load gain)
      const me = s.me(new THREE.Vector3());
      const d = new THREE.Vector3(at.x - me.x, 0, at.z - me.z);
      if (d.lengthSq() < 1) d.set(0, 0, 1);
      d.normalize();
      d.y = 0.35;
      const n = s.hit(at, Number.isFinite(m.r) ? m.r : Math.max(25, s.radius * 0.6), 10 * Math.max(0, m.power), d.x, d.y, d.z);
      return n ? `⚡ loaded ${n} frozen thing${n === 1 ? '' : 's'} (+${Math.round(10 * m.power * ST.loadGain)} m/s each): pop to let go` : 'error: nothing frozen there';
    }
    case 'pop':
    case 'release':
    case 'go': {
      const a = m.words[0] ?? 'near';
      if (a === 'all') return s.pop('all');
      if (a === 'near' || a === 'nearest') return s.pop('near');
      if (a === 'now') return s.pop('all', { instant: true });
      const id = Number(a.replace('#', ''));
      return Number.isFinite(id) ? s.pop(id) : 'error: stasis pop [id|all|near]';
    }
    case 'size':
    case 'radius': {
      const x = m.words[0] ?? '';
      if (Number.isFinite(m.r)) return s.setRadius(m.r);
      const v = Number(x);
      if (Number.isFinite(v) && v > 0) return s.setRadius(v);
      return `error: stasis size ${SIZES.join('|').toLowerCase()}|<m>`;
    }
    case 's':
    case 'l':
    case 'xl':
      return s.setSize(verb.toUpperCase() as DomeSize);
    case 'freezeme':
    case 'freeze':
      s.freezeMe = m.words[0] !== 'off';
      return s.freezeMe ? '🧊 your own body freezes too (inside a dome)' : 'you stay outside time';
    case 'hold':
    case 'maxhold': {
      const v = Number(m.words[0]);
      if (!Number.isFinite(v) || v < 0) return `auto-pop after ${ST.maxHold} s (0 = never)`;
      ST.maxHold = v;
      return v ? `domes pop by themselves after ${v} s` : 'domes hold until you pop them';
    }
    default:
      return `error: ${DOC}`;
  }
}
