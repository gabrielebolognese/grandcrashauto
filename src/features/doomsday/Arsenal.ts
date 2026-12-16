import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { HostKind, WeaponDef, WeaponFireContext } from '../weapons/types';
import type { Weapons } from '../weapons/Weapons';
import type { Tracers } from '../weapons/Tracers';
import { designate, type Designation } from '../airstrikes/Designator';
import { surfaceAt } from '../airstrikes/util';
import { CONFIG } from '../../config';
import { Canisters, type CanKind } from './Canisters';
import { DCFG } from './config';
import type { DoomKind } from './types';

/**
 * X06 · the Doomsday page of the weapon wheel: seven WeaponDefs (category 'doomsday', `custom` fire, infinite).
 *  - FIRE: the Sunbreaker lobs its warhead in a 90 m/s arc to the crosshair; the canisters (black hole, gravity, freeze,
 *    tornado) are thrown in a 60 m/s arc; from a plane / jet everything (and the nuke bomb) DROPS from the belly with
 *    the plane's velocity. The orbital laser starts at the crosshair's ground point (hold FIRE to steer it).
 *  - ALT held (I / right mouse / pad ALT / phone PREVIEW): the blast radius drawn on the ground at the crosshair
 *    (a ring of glows in X01's tracer batch, 0 draws).
 */

export interface DoomWeapon {
  id: string;
  kind: DoomKind | 'nukeBomb';
  name: string;
  icon: string;
  blurb: string;
  hosts: HostKind[];
  color: number;
}

const GROUND: HostKind[] = ['car', 'truck', 'foot', 'hero', 'ship', 'heli'];
const AIR: HostKind[] = ['plane', 'jet'];

export const DOOM_WEAPONS: DoomWeapon[] = [
  { id: 'sunbreaker', kind: 'sunbreaker', name: 'Sunbreaker', icon: '☀', color: 0xfff1b0, hosts: [...GROUND, ...AIR], blurb: 'A handheld nuke: a 90 m/s arc, a 90 m fireball, a shock ring to 1.2 km, a mushroom. ALT = blast radius.' },
  { id: 'nukeBomb', kind: 'nukeBomb', name: 'Nuke bomb', icon: '☢', color: 0xffc060, hosts: [...AIR], blurb: 'Dropped from the belly: the full nuke where it lands (700 m flattened, mushroom to 6 km, EMP).' },
  { id: 'orbitalLaser', kind: 'laser', name: 'Orbital laser', icon: '🛰', color: 0xd8b8ff, hosts: [...GROUND, ...AIR], blurb: 'A 20 m column of light from orbit: hold FIRE for 6 s and sweep it, it carves a molten trench.' },
  { id: 'blackHole', kind: 'blackhole', name: 'Black-hole bomb', icon: '⚫', color: 0xb070ff, hosts: [...GROUND, ...AIR], blurb: 'Lands, spins up, drags everything within 250 m into a knot for 6 s, then bursts it all back out.' },
  { id: 'gravityBomb', kind: 'gravity', name: 'Gravity bomb', icon: '🟣', color: 0x9a7cff, hosts: [...GROUND, ...AIR], blurb: 'A violet dome: 300 m of soft reverse gravity for 10 s, then everything falls at once.' },
  { id: 'freezeBomb', kind: 'freeze', name: 'Freeze bomb', icon: '❄', color: 0xbfefff, hosts: [...GROUND, ...AIR], blurb: 'Everything within 120 m freezes mid-motion for 8 s; hit a frozen thing and it shatters.' },
  { id: 'tornadoLauncher', kind: 'tornado', name: 'Tornado launcher', icon: '🌪', color: 0xd0d6c0, hosts: [...GROUND, ...AIR], blurb: 'A canister that spins up a tornado where it lands.' },
];

/** Blast / field radius (m) of a doomsday kind (preview ring, map). */
export function doomRadius(kind: DoomKind | 'nukeBomb'): number {
  switch (kind) {
    case 'nuke':
    case 'nukeBomb':
      return CONFIG.missiles.nuke.groundRadius;
    case 'sunbreaker':
      return DCFG.sunbreaker.groundRadius;
    case 'laser':
      return DCFG.laser.width / 2;
    case 'blackhole':
      return DCFG.blackHole.radius;
    case 'gravity':
      return DCFG.gravity.radius;
    case 'freeze':
      return DCFG.freeze.radius;
    case 'tornado':
      return DCFG.tornado.radius;
  }
}

export interface ArsenalHooks {
  /** The orbital laser from the weapon (LOCAL ground point): starts a crosshair-steered beam. Report text. */
  laserFromWeapon(at: THREE.Vector3): string;
}

const _o = new THREE.Vector3();
const _d = new THREE.Vector3();
const _to = new THREE.Vector3();
const _v = new THREE.Vector3();
const _hv = new THREE.Vector3();
const _des: Designation = { p: new THREE.Vector3(), n: new THREE.Vector3(0, 1, 0), roof: false };

export class Arsenal {
  readonly defs: WeaponDef[] = [];
  private byId = new Map<string, DoomWeapon>();
  /** The preview ring: shown this frame, LOCAL centre, radius. */
  private ring = { on: false, p: new THREE.Vector3(), r: 0, rayT: 0, ok: false, ys: new Float32Array(64), n: 48 };
  private t = 0;

  constructor(private ctx: GameContext, private cans: Canisters, private hooks: ArsenalHooks) {
    for (const w of DOOM_WEAPONS) {
      this.byId.set(w.id, w);
      const air = w.hosts.some((h) => h === 'plane' || h === 'jet');
      this.defs.push({
        id: w.id, name: w.name, icon: w.icon, hosts: w.hosts, category: 'doomsday',
        fire: { mode: 'semi', rate: w.kind === 'laser' ? 0.5 : 1.2, spreadRad: 0 },
        alt: 'mark', mag: 99, reloadS: 0.5, aim: 'camera',
        projectile: { kind: air && w.kind === 'nukeBomb' ? 'dropped' : 'thrown', speed: 60, life: 30 },
        hit: { kind: w.kind === 'laser' ? 'beam' : 'explosion', radius: doomRadius(w.kind), impulse: 0, fx: 'none' },
        color: w.color, sound: w.kind === 'laser' ? 'beam' : 'launcher', blurb: w.blurb,
        custom: (fc) => this.fire(w, fc),
      });
    }
  }

  init(ready: (k: DoomKind | 'nukeBomb') => boolean): void {
    const w = this.ctx.weapons as Weapons | undefined;
    if (!w) return;
    for (const d of this.defs) if (ready(this.byId.get(d.id)!.kind)) w.registerWeapon(d);
  }

  /** The doomsday weapon out right now, or null. */
  current(): DoomWeapon | null {
    const w = this.ctx.weapons as Weapons | undefined;
    if (!w || !w.armed) return null;
    const id = w.current?.id;
    return id ? (this.byId.get(id) ?? null) : null;
  }

  private fire(w: DoomWeapon, fc: WeaponFireContext): void {
    const { ctx } = this;
    const host = fc.host;
    const flying = host.kind === 'plane' || host.kind === 'jet';
    host.velocity(_hv);
    // where the crosshair is on the ground (the aim point; the sky = 1.5 km down the ray, dropped to the surface)
    _to.copy(fc.aim);
    if (!Number.isFinite(_to.x) || _to.distanceTo(fc.muzzle) > 6000) _to.copy(fc.muzzle).addScaledVector(fc.dir, 1500);
    if (w.kind === 'laser') {
      _to.y = surfaceAt(ctx, _to.x, _to.z);
      this.say(this.hooks.laserFromWeapon(_to));
      return;
    }
    const kind = (w.kind === 'nukeBomb' ? 'nukeBomb' : w.kind) as CanKind;
    if (flying || w.kind === 'nukeBomb') {
      // dropped from the belly with the plane's velocity
      _o.copy(fc.muzzle);
      _o.y -= 2.5;
      _v.copy(_hv);
      _v.y = Math.min(_v.y, 0) - 4;
      this.cans.launch(kind, _o, _v, { drag: w.kind === 'nukeBomb' ? DCFG.nukeBomb.drag : 0.03, gravity: 1, source: 'weapon', exclude: host.excludeBody ?? null });
      ctx.events.emit('toast', { text: `${w.icon} ${w.name} away`, ms: 1200 });
      return;
    }
    const S = DCFG.sunbreaker;
    const range = w.kind === 'sunbreaker' ? S.range : 900;
    // clamp the target to the range (horizontal)
    _d.set(_to.x - fc.muzzle.x, 0, _to.z - fc.muzzle.z);
    const D = _d.length();
    if (D > range) {
      _to.set(fc.muzzle.x + (_d.x / D) * range, 0, fc.muzzle.z + (_d.z / D) * range);
      _to.y = surfaceAt(ctx, _to.x, _to.z);
    }
    _o.copy(fc.muzzle).addScaledVector(fc.dir, 1.5);
    _o.y += 0.6;
    if (w.kind === 'sunbreaker') Canisters.arc(_o, _to, S.speed, S.maxFlightS, _v);
    else Canisters.arc(_o, _to, 60, 4, _v);
    if (host.kind !== 'foot' && host.kind !== 'hero') _v.add(_hv);
    this.cans.launch(kind, _o, _v, { source: 'weapon', exclude: host.excludeBody ?? null });
    ctx.fx.smoke(_o, 1.2);
    ctx.events.emit('vibrate', { pattern: [40, 20, 80] });
  }

  private say(r: string): void {
    if (r.startsWith('error')) this.ctx.events.emit('toast', { text: `⚠ ${r.replace(/^error:?\s*/, '')}`, ms: 2000 });
  }

  /** Real dt: the preview ring follows the crosshair while ALT is held (a 10 Hz ray). */
  update(realDt: number): void {
    this.t += realDt;
    const R = this.ring;
    const cur = this.current();
    const w = this.ctx.weapons as Weapons | undefined;
    R.on = !!cur && !!w && w.altHeld() && cur.kind !== 'laser';
    if (!R.on || !w || !cur) {
      R.ok = false;
      return;
    }
    R.r = doomRadius(cur.kind);
    R.rayT -= realDt;
    if (R.rayT <= 0) {
      R.rayT = 0.1;
      _o.copy(w.aimOrigin);
      _d.copy(w.aimDir);
      if (designate(this.ctx, _o, _d, 6000, _des)) {
        R.p.copy(_des.p);
        R.ok = true;
        // the ring's ground heights, sampled with the ray (not per frame)
        R.n = R.r > 400 ? 64 : 48;
        for (let i = 0; i < R.n; i++) {
          const a = (i / R.n) * Math.PI * 2;
          R.ys[i] = surfaceAt(this.ctx, R.p.x + Math.cos(a) * R.r, R.p.z + Math.sin(a) * R.r) + 1.5;
        }
      }
    }
  }

  /** Into X01's tracer batch: the radius ring on the ground (48 glows, pulsing inward) + the centre. */
  render(T: Tracers): void {
    const R = this.ring;
    if (!R.on || !R.ok) return;
    const cam = this.ctx.engine.camera;
    const n = R.n;
    const pulse = (this.t * 0.8) % 1;
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2;
      const x = R.p.x + Math.cos(a) * R.r, z = R.p.z + Math.sin(a) * R.r;
      const y = R.ys[i];
      const d = cam.position.distanceTo(_v.set(x, y, z));
      const s = 1.5 + d * 0.012;
      T.sprite(x, y, z, s, 2.6, 0.5, 0.3);
      // the inner pulse ring
      const ri = R.r * (1 - pulse);
      if (i % 2 === 0) T.sprite(R.p.x + Math.cos(a) * ri, R.p.y + 1.5, R.p.z + Math.sin(a) * ri, s * 0.6, 1.6 * (1 - pulse), 0.35, 0.2);
    }
    const d = cam.position.distanceTo(R.p);
    T.sprite(R.p.x, R.p.y + 1.5, R.p.z, 2 + d * 0.02, 3, 0.8, 0.4, this.t * 2);
  }

  shift(delta: THREE.Vector3): void {
    this.ring.p.sub(delta);
    this.ring.rayT = 0;
  }
}
