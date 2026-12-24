/**
 * X06 · DOOMSDAY WEAPONS (T7): weapons that end neighbourhoods.
 *  - Nuke, upgraded (Nuke.ts): every silo / map / `nuke …` nuke and the jets' nuke bomb end in `doomsday.nuke`: a
 *    staged blast on game time (white-out, F01 fireball, F02 shock ring, mushroom to 6 km, EMP, a ring of fires).
 *  - Sunbreaker: the handheld nuke (smaller numbers), lobbed in a 90 m/s arc.
 *  - Orbital laser (OrbitalLaser.ts), black-hole / gravity / freeze bombs (fields), tornado launcher.
 *  - Weapon wheel (Arsenal.ts: ALT = blast radius on the ground), god menu Chaos → Doomsday, Spawn → Doomsday, map
 *    point / line actions, video maker `doomsday …` + `laser path …`, `gca.json().features.doomsday`.
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerSpawnable, type SpawnHandle } from '../../game/registry';
import { registerMapAction } from '../../ui/map/actions';
import type { Weapons } from '../weapons/Weapons';
import { designate, type Designation } from '../airstrikes/Designator';
import { playerAt, surfaceAt, WhiteFlash } from '../airstrikes/util';
import { len2 } from '../../core/math';
import { Arsenal, doomRadius } from './Arsenal';
import { Canisters, type Landing } from './Canisters';
import { DCFG } from './config';
import { Emp } from './Emp';
import { Fields } from './Fields';
import { Mushrooms } from './Mushroom';
import { Nukes } from './Nuke';
import { OrbitalLaser } from './OrbitalLaser';
import { DOOM_KINDS, type DoomKind, type IDoomsday, type NukeOpts } from './types';
import './doomsday.css';

const NAME = 'doomsday';

export const DOOM_INFO: Record<DoomKind, { name: string; icon: string; secs: string }> = {
  nuke: { name: 'Nuke', icon: '☢', secs: 'stages over 40 s, mushroom 5 min' },
  sunbreaker: { name: 'Sunbreaker', icon: '☀', secs: 'stages over 26 s, mushroom 3 min' },
  laser: { name: 'Orbital laser', icon: '🛰', secs: '6 s beam, trench glows 60 s' },
  blackhole: { name: 'Black-hole bomb', icon: '⚫', secs: '2 s spin-up, 6 s suction, burst' },
  gravity: { name: 'Gravity bomb', icon: '🟣', secs: '10 s float, 1 s slam' },
  freeze: { name: 'Freeze bomb', icon: '❄', secs: '8 s frozen' },
  tornado: { name: 'Tornado launcher', icon: '🌪', secs: '20 s tornado' },
};

const _v = new THREE.Vector3();
const _f = new THREE.Vector3();
const _o = new THREE.Vector3();
const _me = new THREE.Vector3();
const _des: Designation = { p: new THREE.Vector3(), n: new THREE.Vector3(0, 1, 0), roof: false };

class DoomsdayFeature implements FeatureSystem, IDoomsday {
  readonly name = NAME;
  readonly white = new WhiteFlash();
  readonly emp: Emp;
  readonly mushrooms: Mushrooms;
  readonly nukes: Nukes;
  readonly cans: Canisters;
  readonly arsenal: Arsenal;
  readonly laser: OrbitalLaser;
  readonly fields: Fields;
  private offs: (() => void)[] = [];
  /** Effects started since boot, by kind (agent state). */
  readonly calls: Record<DoomKind, number> = { nuke: 0, sunbreaker: 0, laser: 0, blackhole: 0, gravity: 0, freeze: 0, tornado: 0 };

  constructor(readonly ctx: GameContext) {
    this.emp = new Emp(ctx);
    this.mushrooms = new Mushrooms(ctx);
    this.nukes = new Nukes(ctx, this.emp, this.mushrooms, this.white);
    this.cans = new Canisters(ctx, (l) => this.landed(l));
    this.laser = new OrbitalLaser(ctx);
    this.fields = new Fields(ctx);
    this.arsenal = new Arsenal(ctx, this.cans, { laserFromWeapon: (at) => this.laser.fromWeapon(at) });
  }

  init(): void {
    const { ctx } = this;
    this.cans.init();
    this.laser.init();
    this.fields.init();
    this.arsenal.init((k) => k === 'nuke' || k === 'nukeBomb' || k === 'sunbreaker' || this.fields.ready(k as DoomKind) || (k === 'laser' && this.laser.ready));
    const w = ctx.weapons as Weapons | undefined;
    const off = w?.addRenderHook?.((T) => {
      this.cans.render(T);
      this.arsenal.render(T);
      this.laser.render(T);
      this.fields.render(T);
    });
    if (off) this.offs.push(off);
    this.offs.push(
      ctx.events.on('originShift', ({ delta }) => {
        this.cans.shift(delta);
        this.nukes.shift(delta);
        this.arsenal.shift(delta);
        this.laser.shift(delta);
        this.fields.shift(delta);
      }),
      // Reset (R): every field ends (bodies restored first); mushrooms and trenches stay and fade on their own
      ctx.events.on('carReset', (e) => void (e.keepScene || this.endFields())),
    );
  }

  warmup(): void {
    this.mushrooms.warm();
    this.fields.warmup();
    this.laser.warmup();
  }

  fixedUpdate(dt: number): void {
    this.fields.fixedUpdate(dt);
  }

  update(dt: number): void {
    const realDt = this.ctx.engine.realDt;
    this.cans.update(dt);
    this.nukes.update(dt, realDt);
    this.mushrooms.update(dt);
    this.emp.update(dt);
    this.arsenal.update(realDt);
    this.laser.update(dt, realDt);
    this.fields.update(dt);
  }

  dispose(): void {
    for (const o of this.offs) o();
    this.offs.length = 0;
    this.fields.dispose();
    this.laser.dispose();
    this.nukes.dispose();
    this.mushrooms.dispose();
    this.cans.dispose();
    this.emp.dispose();
    this.white.dispose();
  }

  // ── IDoomsday ──
  get empLive(): number {
    return this.emp.live;
  }

  empDim(x: number, z: number): number {
    return this.emp.dim(x, z);
  }

  nuke(pos: THREE.Vector3, o?: NukeOpts): number {
    this.calls[o?.size === 'sunbreaker' ? 'sunbreaker' : 'nuke']++;
    return this.nukes.nuke(pos, o);
  }

  fire(kind: DoomKind, at: THREE.Vector3, o: { heading?: number; name?: string; source?: string } = {}): string {
    const name = o.name ?? 'the spot';
    const src = o.source ?? 'agent';
    switch (kind) {
      case 'nuke':
      case 'sunbreaker': {
        this.nuke(at, { size: kind, source: `doomsday.${kind}` });
        const R = kind === 'nuke' ? doomRadius('nuke') : DCFG.sunbreaker.groundRadius;
        return `${DOOM_INFO[kind].icon} ${DOOM_INFO[kind].name} on ${name}: white-out, fireball, shock ring (${R} m flattened), mushroom, EMP`;
      }
      case 'laser': {
        const r = this.laser.sweep(at, o.heading ?? camHeading(this.ctx), name);
        if (!r.startsWith('error')) this.calls.laser++;
        return r;
      }
      default: {
        const r = this.fields.start(kind, at, name, src);
        if (!r.startsWith('error')) this.calls[kind]++;
        return r;
      }
    }
  }

  laserPath(points: readonly { ax: number; az: number }[], name?: string): string {
    const r = this.laser.path(points, name ?? 'the path');
    if (!r.startsWith('error')) this.calls.laser++;
    return r;
  }

  endFields(): void {
    this.fields.endAll();
    this.laser.stop();
    this.cans.clear();
    this.nukes.clear();
    this.emp.clear();
  }

  private landed(l: Landing): void {
    if (l.kind === 'sunbreaker') this.nuke(l.pos, { size: 'sunbreaker', source: 'doomsday.sunbreaker' });
    else if (l.kind === 'nukeBomb') this.nuke(l.pos, { size: 'nuke', source: 'doomsday.nukeBomb' });
    else {
      const r = this.fire(l.kind, l.pos, { name: 'where it landed', source: l.source });
      if (r.startsWith('error')) this.ctx.events.emit('toast', { text: `⚠ ${r.replace(/^error:?\s*/, '')}`, ms: 2000 });
    }
  }
}

let sys: DoomsdayFeature | null = null;

registerFeature({
  name: NAME,
  ids: ['X06'],
  slot: 'postVehicle',
  order: 2,
  create: (ctx) => {
    sys = new DoomsdayFeature(ctx);
    return sys;
  },
});

// ─────────────────────────────── helpers ───────────────────────────────

/** Compass heading (deg, 0 = north / −Z) the camera looks along. */
function camHeading(ctx: GameContext): number {
  ctx.engine.camera.getWorldDirection(_f);
  return ((Math.atan2(_f.x, -_f.z) * 180) / Math.PI + 360) % 360;
}

/** The crosshair on the world (LOCAL into out, y = surface): the weapon ray, else the camera ray (6 km), else 250 m ahead. */
function crosshair(ctx: GameContext, out: THREE.Vector3): void {
  const w = ctx.weapons as Weapons | undefined;
  if (w?.armed) {
    _o.copy(w.aimOrigin);
    _f.copy(w.aimDir);
  } else {
    const cam = ctx.engine.camera;
    cam.getWorldDirection(_f);
    _o.copy(cam.position);
  }
  if (designate(ctx, _o, _f, 6000, _des)) {
    out.copy(_des.p);
    return;
  }
  const h = len2(_f.x, _f.z) || 1;
  out.set(_o.x + (_f.x / h) * 250, 0, _o.z + (_f.z / h) * 250);
  out.y = surfaceAt(ctx, out.x, out.z);
}

/** A place phrase → LOCAL point (y = surface) + its name; null = unknown. */
function where(ctx: GameContext, words: string[], out: THREE.Vector3): string | null {
  const off = ctx.origin.offset;
  const w0 = words[0];
  if (!words.length || w0 === 'here' || w0 === 'crosshair' || w0 === 'there' || w0 === 'aim') {
    crosshair(ctx, out);
    return 'the crosshair';
  }
  if (w0 === 'me' || w0 === 'player' || w0 === 'you') {
    if (!playerAt(ctx, _me)) return null;
    out.set(_me.x, surfaceAt(ctx, _me.x, _me.z), _me.z);
    return 'your position';
  }
  const nums = words.map(parseFloat);
  if (words.length >= 2 && Number.isFinite(nums[0]) && Number.isFinite(nums[1])) {
    out.set(nums[0] - off.x, 0, nums[1] - off.z);
    out.y = surfaceAt(ctx, out.x, out.z);
    return `${Math.round(nums[0])} ${Math.round(nums[1])}`;
  }
  const t = ctx.commands.findTarget(words);
  if (!t) return null;
  out.set(t.x - off.x, 0, t.z - off.z);
  out.y = surfaceAt(ctx, out.x, out.z);
  return t.name;
}

function report(ctx: GameContext, r: string): void {
  ctx.events.emit('toast', { text: r.startsWith('error') ? `⚠ ${r.replace(/^error:?\s*/, '')}` : r, ms: r.startsWith('error') ? 2200 : 1800 });
}

const KIND_WORDS: Record<string, DoomKind> = {
  nuke: 'nuke', nuclear: 'nuke', bomb: 'nuke', atomic: 'nuke',
  sunbreaker: 'sunbreaker', sun: 'sunbreaker', mininuke: 'sunbreaker', small: 'sunbreaker',
  laser: 'laser', orbital: 'laser', beam: 'laser', orbitallaser: 'laser',
  blackhole: 'blackhole', 'black-hole': 'blackhole', hole: 'blackhole', singularity: 'blackhole',
  gravity: 'gravity', float: 'gravity', antigravity: 'gravity', gravitybomb: 'gravity',
  freeze: 'freeze', ice: 'freeze', frost: 'freeze', freezebomb: 'freeze',
  tornado: 'tornado', twister: 'tornado', cyclone: 'tornado',
};

const DOOM_DOC =
  'doomsday nuke|sunbreaker|laser|blackhole|gravity|freeze|tornado [here | crosshair | me | x z | <place>] [heading deg] · doomsday end (every field ends, bodies restored) · ' +
  'doomsday log · doomsday clear (also fades the mushrooms) — X06 doomsday weapons at a point (instant, no flight). nuke: white-out, fireball 240 m, ' +
  'ground 700 m, shock ring to 3.5 km at 420 → 340 m/s, mushroom climbs to 6 km over 40 s (stays 5 min), EMP 3 km / 20 s, 12 fires on a 1 km ring · ' +
  'sunbreaker: fireball 90 m, ground 280 m, ring 1.2 km · laser: a 6 s orbital beam sweeping 60 m/s along the heading (default: your camera) · ' +
  'blackhole: 2 s spin-up, 6 s suction (250 m), burst · gravity: 300 m float 10 s then a slam · freeze: 120 m, 8 s, frozen things shatter when hit · ' +
  'tornado: a 20 s tornado. ABSOLUTE x z.';

function doomCmd(args: string[], ctx: GameContext): string {
  if (!sys) return 'error: doomsday weapons are off';
  const w = args.map((a) => a.toLowerCase());
  const sub = w[0] ?? 'status';
  if (sub === 'status' || sub === 'info') return status();
  if (sub === 'log') return doomLog();
  if (sub === 'end' || sub === 'stop' || sub === 'off') {
    sys.endFields();
    return '🏳 every doomsday field ended (bodies restored); mushrooms and trenches fade on their own';
  }
  if (sub === 'clear') {
    sys.endFields();
    sys.mushrooms.fadeAll();
    sys.laser.clearTrench();
    return '🧹 fields ended, mushrooms fading, trenches cooling';
  }
  const kind = KIND_WORDS[sub];
  if (!kind) return `error: ${DOOM_DOC}`;
  const rest = w.slice(1);
  let heading: number | undefined;
  const words: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === 'heading' || rest[i] === 'hdg') {
      const v = parseFloat(rest[i + 1] ?? '');
      i++;
      if (!Number.isFinite(v)) return 'error: heading needs a number';
      heading = ((v % 360) + 360) % 360;
    } else words.push(rest[i]);
  }
  const name = where(ctx, words, _v);
  if (!name) return `error: no place "${words.join(' ')}" (here | me | x z | a place name)`;
  return sys.fire(kind, _v, { heading, name, source: 'agent' });
}

function status(): string {
  if (!sys) return 'error: doomsday weapons are off';
  const parts: string[] = [];
  if (sys.nukes.active) parts.push(`☢ ${sys.nukes.active} nuke(s) still staging`);
  if (sys.mushrooms.count) parts.push(`🍄 ${sys.mushrooms.count} mushroom(s) in the sky`);
  if (sys.emp.live) parts.push(`⚡ ${sys.emp.live} EMP field(s)`);
  if (sys.cans.active) parts.push(`🛢 ${sys.cans.active} munition(s) in the air`);
  const L = sys.laser.info();
  if (L.firing) parts.push(`🛰 laser firing · ${L.left} s left`);
  const F = sys.fields.info();
  if (F.length) parts.push(F.map((f) => `${DOOM_INFO[f.kind].icon} ${f.kind} ${f.phase} · ${f.left} s · ${f.bodies} bodies`).join(' · '));
  return parts.length ? parts.join(' · ') : 'all quiet (doomsday nuke here)';
}

function doomLog(): string {
  if (!sys) return 'error: doomsday weapons are off';
  const out: string[] = [];
  const n = sys.nukes.last;
  if (n) {
    out.push(`${n.size} at ${n.ax} ${n.az}, ${n.age} s ago: stages ${n.stages.map((s) => `${s.name}@${s.t}`).join(' ')} · ring ${n.ringSpeed} m/s${n.annuli ? ` (${n.annuli} own annuli)` : ' (F02)'} · EMP ${n.emp} m · ${n.fires} fires · ${n.skyHit} sky planes hit`);
  }
  const L = sys.laser.log();
  if (L) out.push(L);
  for (const f of sys.fields.log()) out.push(f);
  return out.length ? out.join('\n') : 'no doomsday yet';
}

registerAgentCommand('doomsday', (args, _raw, ctx) => doomCmd(args, ctx), DOOM_DOC, { feature: NAME, aliases: ['doom'] });

registerAgentState(NAME, () => {
  if (!sys) return null;
  const n = sys.nukes.last;
  return {
    nukesStaging: sys.nukes.active, mushrooms: sys.mushrooms.count, empFields: sys.emp.live, empPulses: sys.emp.fired,
    inAir: sys.cans.list(), laser: sys.laser.info(), fields: sys.fields.info(), calls: sys.calls,
    lastNuke: n ? { at: [n.ax, n.az], size: n.size, age: n.age, ringSpeed: n.ringSpeed, fires: n.fires, skyHit: n.skyHit, stages: n.stages.length } : null,
  };
});

// ─────────────────────────────── god menu (Chaos → Doomsday) + Spawn + map ───────────────────────────────

const gctx = () => sys?.ctx ?? null;

for (const kind of DOOM_KINDS) {
  const I = DOOM_INFO[kind];
  registerGodItem({
    id: `doomsday.${kind}.here`, tab: 'chaos', section: 'Doomsday', label: `${I.name} · at the crosshair`, icon: I.icon, feature: NAME, kind: 'button',
    onPress: () => {
      const ctx = gctx();
      if (ctx) report(ctx, ctx.commands.exec(`doomsday ${kind} here`));
    },
    command: `doomsday ${kind} here`,
  });
  registerGodItem({
    id: `doomsday.${kind}.map`, tab: 'chaos', section: 'Doomsday', label: kind === 'laser' ? `${I.name} · draw its path on the map` : `${I.name} · on the map`, icon: '🗺', feature: NAME, kind: 'button',
    onPress: () => {
      const ctx = gctx();
      if (!ctx) return;
      window.setTimeout(() => {
        const M = ctx.features.map;
        let ok: boolean | undefined;
        if (kind === 'laser') {
          ok = M?.pickLine(
            (pts) => {
              if (pts && pts.length >= 2 && sys) report(ctx, sys.laserPath(pts, 'your line'));
            },
            { title: 'Draw the orbital laser\'s path', icon: I.icon, maxPoints: 64, hint: ctx.input.lastDevice === 'touch' ? 'Drag with one finger: the beam follows your line' : undefined },
          );
        } else {
          ok = M?.pickPoint(
            (p) => {
              if (!p || !sys) return;
              const off = ctx.origin.offset;
              _v.set(p.ax - off.x, 0, p.az - off.z);
              _v.y = surfaceAt(ctx, _v.x, _v.z);
              report(ctx, sys.fire(kind, _v, { name: 'the spot', source: 'map' }));
            },
            { title: `Where does the ${I.name.toLowerCase()} go?`, icon: I.icon },
          );
        }
        if (!ok) report(ctx, 'error: the map cannot open now');
      }, 90);
    },
    command: kind === 'laser' ? 'laser path airport to beach' : `doomsday ${kind} 0 -400`,
  });
}
registerGodItem({
  id: 'doomsday.end', tab: 'chaos', section: 'Doomsday', label: 'End every field (black hole, gravity, freeze, tornado, laser)', icon: '🏳', feature: NAME, kind: 'button',
  onPress: () => {
    const ctx = gctx();
    if (ctx) report(ctx, ctx.commands.exec('doomsday end'));
  },
  command: 'doomsday end',
});
registerGodItem({
  id: 'doomsday.equip', tab: 'chaos', section: 'Doomsday', label: 'Sunbreaker (equip it)', icon: '☀', feature: NAME, kind: 'button',
  onPress: () => {
    const ctx = gctx();
    if (ctx) report(ctx, ctx.commands.exec('weapon sunbreaker'));
  },
  command: 'weapon sunbreaker',
});

for (const kind of DOOM_KINDS) {
  const I = DOOM_INFO[kind];
  registerSpawnable({
    id: `doomsday.${kind}`, name: I.name, icon: I.icon, group: 'Doomsday', feature: NAME, footprint: Math.min(800, doomRadius(kind) * 2),
    cost: { draws: kind === 'nuke' || kind === 'sunbreaker' ? 1 : 2 },
    spawn(at, ctx): SpawnHandle | null {
      if (!sys) return null;
      const r = sys.fire(kind, at.position, { heading: ((at.yaw * 180) / Math.PI + 360) % 360, name: 'the spot', source: 'spawn' });
      if (r.startsWith('error')) {
        report(ctx, r);
        return null;
      }
      const s = sys;
      const t0 = performance.now();
      return {
        get alive() {
          return kind === 'nuke' || kind === 'sunbreaker' ? performance.now() - t0 < 30000 : s.fields.info().some((f) => f.kind === kind) || s.laser.info().firing;
        },
        get position() {
          return at.position;
        },
        despawn: () => {
          if (kind !== 'nuke' && kind !== 'sunbreaker') s.endFields();
        },
      };
    },
  });
}

for (const kind of DOOM_KINDS) {
  if (kind === 'laser') continue;
  const I = DOOM_INFO[kind];
  registerMapAction({
    id: `doomsday.${kind}`,
    label: () => `${I.name} here`,
    icon: I.icon,
    targets: ['ground', 'place', 'ship'],
    feature: NAME,
    order: 40 + DOOM_KINDS.indexOf(kind),
    tone: 'danger',
    aliases: [`doom${kind}`],
    doc: `${I.name} on the spot (X06): ${I.secs}`,
    when: () => !!sys,
    run: (t, ctx) => {
      if (!sys) return 'error: doomsday weapons are off';
      const off = ctx.origin.offset;
      _v.set(t.ax - off.x, 0, t.az - off.z);
      _v.y = surfaceAt(ctx, _v.x, _v.z);
      return sys.fire(kind, _v, { name: t.name || 'the spot', source: 'map' });
    },
  });
}
registerMapAction({
  id: 'line.orbitallaser',
  label: (t) => (t.points && t.points.length >= 2 ? 'Orbital laser along this line' : null),
  icon: '🛰',
  targets: ['line'],
  feature: NAME,
  order: 17,
  tone: 'danger',
  aliases: ['laserline', 'orbitalline'],
  doc: 'the orbital laser: a 20 m beam from space follows the line (6–14 s), carving a molten trench (X06)',
  when: () => !!sys,
  run: (t) => (sys ? sys.laserPath(t.points ?? [], 'your line') : 'error: doomsday weapons are off'),
});

registerCodex({
  id: 'X06',
  title: 'Doomsday weapons',
  pitch: 'Nukes, an orbital laser, a black hole, floating and freezing bombs, a tornado in a can.',
  category: 'Weapons',
  feature: NAME,
  actions: ['weapon.fire', 'weapon.alt', 'weapon.wheel'],
  controls: {
    pc: 'Weapon wheel (hold Z) → Sunbreaker ☀ · Nuke bomb ☢ (jets) · Orbital laser 🛰 · Black hole ⚫ · Gravity 🟣 · Freeze ❄ · Tornado 🌪 · J / left mouse = fire (from a plane: drop) · hold I / right mouse = the blast radius on the ground · laser: hold J up to 6 s and sweep the crosshair · Tab → Chaos → Doomsday (at the crosshair / on the map; laser: draw its path)',
    pad: 'WHEEL hold → the doomsday weapons · ALT hold = blast radius · FIRE = fire / hold to steer the laser with the right stick · GOD → Chaos → Doomsday',
    phone: 'WEAPON chip long-press → the doomsday weapons · hold ALT = blast radius · FIRE (hold for the laser, drag on screen to steer) · ☰ GOD → Chaos → Doomsday for the map',
  },
  tryIt: 'day; car; teleport downtown; weapon sunbreaker; wait 1; doomsday sunbreaker 0 -900',
});
