import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { FleetSystem } from '../fleet/FleetSystem';
import type { FleetVehicle } from '../fleet/FleetVehicle';
import type { Tracers } from '../weapons/Tracers';
import type { HostKind, WeaponDef, WeaponHost } from '../weapons/types';
import type { Weapons } from '../weapons/Weapons';
import { Bubbles } from './Bubbles';
import { WW } from './config';
import { Launcher } from './Launcher';
import { SizeRay, type SizeKind } from './SizeRay';
import { WeirdSound } from './Sound';
import { WeirdModels } from './models';

/**
 * X08 · WEIRD WEAPONS (T7): five X01 defs (category 'weird', `custom` fire handlers) — ragdoll cannon, car launcher,
 * cow catapult, bubble gun, grow / shrink ray. The system owns the launcher core, the bubbles and the size ray, and
 * draws the size beam + the catapult's arc preview into X01's tracer batch (0 extra draw calls; bubbles = 1).
 */

declare module '../../core/events' {
  interface GameEvents {
    /** X08: something left a launcher (F11 sounds, Y counters). */
    'weirdweapons.launch': { kind: 'person' | 'car' | 'cow'; speed: number };
    /** X08: a launched car / cow hit something (D01 dp). position REUSED. */
    'weirdweapons.impact': { kind: 'car' | 'cow'; position: THREE.Vector3; dp: number };
    /** X08: a bubble popped. position REUSED. */
    'weirdweapons.pop': { position: THREE.Vector3; radius: number };
    /** X08: the size ray resized something. */
    'weirdweapons.resize': { kind: SizeKind; grow: boolean; text: string };
  }
}

export const WEIRD_IDS = ['ragdollCannon', 'carLauncher', 'cowCatapult', 'bubbleGun', 'sizeRay'] as const;
const ALL_HOSTS: HostKind[] = ['car', 'truck', 'plane', 'jet', 'heli', 'ship', 'foot', 'hero'];

const _muz = new THREE.Vector3();
const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _d = new THREE.Vector3();

export class WeirdWeapons implements FeatureSystem {
  readonly name = 'weirdweapons';
  readonly sound: WeirdSound;
  readonly launcher: Launcher;
  readonly bubbles: Bubbles;
  readonly size: SizeRay;
  readonly models: WeirdModels;
  private readonly muzzleFn = (out: THREE.Vector3): THREE.Vector3 | null => this.muzzle(out);
  readonly defs: WeaponDef[] = [];
  private offs: (() => void)[] = [];
  private altPrev = false;
  private sizeAltText = 'GROW';

  constructor(private ctx: GameContext) {
    this.sound = new WeirdSound(ctx);
    this.launcher = new Launcher(ctx, this.sound);
    this.bubbles = new Bubbles(ctx, this.sound, this.launcher);
    this.size = new SizeRay(ctx, this.sound, this.bubbles.animals);
    this.models = new WeirdModels(ctx);
    this.size.onBig = (p, dp) => this.launcher.cine(p, dp);
  }

  get weapons(): Weapons | null {
    return (this.ctx.weapons as Weapons | undefined) ?? null;
  }

  private makeDefs(): WeaponDef[] {
    const { ctx } = this;
    const base = {
      category: 'weird' as const, mag: 999, reloadS: 0.1, sound: 'none' as const,
      projectile: { kind: 'thrown' as const, speed: 60, life: 1 },
      hit: { kind: 'impact' as const, radius: 0, impulse: 0, fx: 'none' as const },
    };
    const out: WeaponDef[] = [];
    // people need C03, cows C05's spawnLoose, cars V01 (no fleet: the launcher is hidden, see lane notes)
    if (ctx.ragdolls) {
      out.push({
        ...base, id: 'ragdollCannon', name: 'Ragdoll cannon', icon: '🤸', hosts: ['foot', 'hero', 'car', 'truck'],
        fire: { mode: 'semi', rate: 2, spreadRad: 0 }, alt: 'charge', color: 0xffc86a,
        blurb: 'A fat brass barrel that fires screaming, flailing people at 60 m/s. Hold ALT to charge (30–90 m/s), release to fire.',
        custom: (w) => {
          this.launcher.fireRagdoll(w);
        },
        progress: () => (this.isCurrent('ragdollCannon') && this.launcher.altHoldT > 0 ? Math.min(1, this.launcher.altHoldT / 1.5) : -1),
      });
    }
    if (ctx.fleet) {
      out.push({
        ...base, id: 'carLauncher', name: 'Car launcher', icon: '🚗', hosts: ['foot', 'hero', 'truck', 'ship'],
        fire: { mode: 'auto', rate: WW.carAutoRate, spreadRad: 0 }, alt: 'none', color: 0xff8a5a,
        blurb: 'Fires whole cars, a new random model every shot, tumbling end over end at 250 km/h. Hold FIRE: full auto (5 a second) after 1 s.',
        custom: (w) => {
          this.launcher.fireCar(w);
        },
      });
    }
    if (ctx.features.animals?.spawnLoose) {
      out.push({
        ...base, id: 'cowCatapult', name: 'Cow catapult', icon: '🐄', hosts: ['foot', 'truck'],
        fire: { mode: 'semi', rate: 0.7, spreadRad: 0 }, alt: 'none', color: 0xd9b27a,
        blurb: 'A wooden arm lobs cows in a high, mooing arc (35° above your aim). Hold ALT to see where they land.',
        custom: (w) => {
          this.launcher.fireCow(w);
        },
        altText: () => 'ARC',
      });
    }
    out.push({
      ...base, id: 'bubbleGun', name: 'Bubble gun', icon: '🫧', hosts: ALL_HOSTS,
      fire: { mode: 'auto', rate: 4, spreadRad: 0 }, alt: 'none', color: 0xbfe8ff,
      blurb: 'Slow wobbling soap bubbles: whatever one touches (cars, trucks, people, cows) is wrapped and floats up for 8 s, then the bubble pops and it falls. Shoot a bubble to pop it early.',
      custom: (w) => {
        this.bubbles.fire(w);
        this.models.kick(0.25);
      },
    });
    out.push({
      ...base, id: 'sizeRay', name: 'Grow / shrink ray', icon: '📏', hosts: ALL_HOSTS,
      fire: { mode: 'semi', rate: 1 / WW.zapS, spreadRad: 0 }, alt: 'none', color: 0x7dff9a,
      blurb: 'A green (grow ×2) or pink (shrink ×½) beam: stack it — three zaps make a cow 12× bigger, and giants crush what they land on. ALT toggles grow / shrink.',
      custom: (w) => {
        this.size.fire(w);
        this.models.kick(0.5);
      },
      altText: () => {
        const t = this.size.grow ? 'GROW' : 'SHRINK';
        if (t !== this.sizeAltText) this.sizeAltText = t;
        return this.sizeAltText;
      },
    });
    return out;
  }

  private isCurrent(id: string): boolean {
    return this.weapons?.current?.id === id;
  }

  init(): void {
    const { ctx } = this;
    const w = this.weapons;
    this.bubbles.init();
    this.models.init();
    if (w) {
      for (const d of this.makeDefs()) {
        this.defs.push(d);
        w.registerWeapon(d);
      }
      const off = w.addRenderHook?.((T, now) => this.render(T, now));
      if (off) this.offs.push(off);
    }
    const ev = ctx.events;
    this.offs.push(ev.on('originShift', ({ delta }) => {
      this.launcher.onShift(delta);
      this.bubbles.onShift(delta);
      this.size.onShift(delta);
    }));
    this.offs.push(ev.on('carReset', (e) => void (e.keepScene || this.clear())));
    this.offs.push(ev.on('weirdweapons.launch', (e) => this.models.kick(e.kind === 'car' ? 1 : 0.8)));
    this.offs.push(ev.on('physicsBudget.cleanup', () => this.clear()));
    // bullets, rockets and blasts pop bubbles
    this.offs.push(ev.on('weaponHit', (e) => {
      if (e.weapon !== 'bubbleGun' && this.bubbles.live) this.bubbles.popNear(e.position, 0.6);
    }));
    this.offs.push(ev.on('damage.hit', (e) => {
      const i = e.input;
      if (!this.bubbles.live || !i.position || String(i.source ?? '').startsWith('weirdweapons')) return;
      if ((i.kind === 'explosion' || i.kind === 'bullet' || i.kind === 'impact') && (i.radius ?? 0) > 0) this.bubbles.popNear(i.position, i.radius ?? 0);
    }));
  }

  /** Reset: every fired body goes, every bubble pops (bodies restored), giants stay giant until their herd goes. */
  clear(): void {
    this.launcher.clear();
    this.bubbles.clear();
    this.size.clear();
  }

  fixedUpdate(dt: number): void {
    const { ctx } = this;
    if (ctx.game.state !== 'driving' || ctx.replay?.active) return;
    const w = this.weapons;
    const cur = w?.current?.id ?? null;
    const armed = !!w && w.armed;
    const fire = armed && w.fireHeld();
    const alt = armed && w.altHeld();
    this.launcher.fixedUpdate(dt, fire && cur === 'carLauncher', alt, cur);
    // size ray: ALT toggles grow / shrink
    if (cur === 'sizeRay' && alt && !this.altPrev) this.size.toggle();
    this.altPrev = alt;
    this.bubbles.fixedUpdate(dt);
    this.size.fixedUpdate(dt);
  }

  update(dt: number): void {
    this.launcher.realTick(this.ctx.engine.realDt || dt);
    this.bubbles.update(this.weapons?.frameAlpha ?? 1);
    this.models.update(this.ctx.engine.realDt || dt, this.weapons, this.muzzleFn);
  }

  /** LOCAL muzzle of the current host (mount 'pod', else the first). */
  muzzle(out: THREE.Vector3): THREE.Vector3 | null {
    const h: WeaponHost | null = this.weapons?.host ?? null;
    if (!h || !h.mounts.length) return null;
    let m = h.mounts[0];
    for (const x of h.mounts) if (x.name.startsWith('pod')) {
      m = x;
      break;
    }
    h.object.updateWorldMatrix(true, false);
    return out.copy(m.local).applyMatrix4(h.object.matrixWorld);
  }

  private render(T: Tracers, now: number): void {
    const z = this.size.zap;
    const m = z ? this.muzzle(_muz) : null;
    if (z) this.size.render(T, now, m);
    // cow catapult: ALT held = the arc preview (dots every 0.12 s of flight, a ring where it lands)
    const w = this.weapons;
    if (w && w.armed && this.isCurrent('cowCatapult') && w.altHeld()) this.arc(T, now, w);
  }

  private arc(T: Tracers, now: number, w: Weapons): void {
    const h = w.host;
    const m = this.muzzle(_muz);
    if (!h || !m) return;
    _d.copy(w.aimPoint).sub(m);
    if (_d.lengthSq() < 0.01) return;
    _d.normalize();
    this.launcher.cowDir(_d, _v);
    h.velocity(_p);
    const vx = _v.x * WW.cowSpeed + _p.x, vy = _v.y * WW.cowSpeed + _p.y, vz = _v.z * WW.cowSpeed + _p.z;
    const hs = w.hs;
    const g = 9.81;
    for (let k = 1; k <= 60; k++) {
      const t = k * 0.12;
      const x = m.x + vx * t, y = m.y + vy * t - 0.5 * g * t * t, z = m.z + vz * t;
      const gy = hs.groundFor(x, z, y);
      if (y <= gy) {
        // landing ring
        const r = 1.2 + 0.25 * Math.sin(now * 8);
        T.sprite(x, gy + 0.3, z, 2.2 * r, 1.8, 1.3, 0.4, now);
        T.sprite(x, gy + 0.3, z, 1.0, 2.4, 2.0, 1.0, -now * 2);
        break;
      }
      const blink = 0.6 + 0.4 * Math.sin(now * 10 - k * 0.6);
      T.sprite(x, y, z, 0.38 * blink, 1.6, 1.25, 0.6, 0);
    }
  }

  // ───────────────────────────── agent helpers ─────────────────────────────
  /** LOCAL position the agent measures "nearest" from (the host, else the camera). */
  focus(out: THREE.Vector3): THREE.Vector3 {
    const h = this.weapons?.host;
    if (h) return h.object.getWorldPosition(out);
    return out.copy(this.ctx.engine.camera.position);
  }

  /** Nearest live fleet vehicle (trucks / buses with `big`) within r, else null. */
  nearestFleet(p: THREE.Vector3, r: number, big: boolean | null): FleetVehicle | null {
    const F = this.ctx.fleet as FleetSystem | undefined;
    if (!F) return null;
    let best: FleetVehicle | null = null;
    let bd = r * r;
    for (const v of F.vehicles) {
      if (!v.alive || !v.body) continue;
      const isBig = v.def.cls === 'truck' || v.def.cls === 'bus';
      if (big !== null && isBig !== big) continue;
      const d = v.position.distanceToSquared(p);
      if (d < bd) {
        bd = d;
        best = v;
      }
    }
    return best;
  }

  /** A fresh fleet car / truck 18 m ahead of the focus (the agent's "nearest car" when none is around). */
  spawnAhead(big: boolean): FleetVehicle | null {
    const { ctx } = this;
    const F = ctx.fleet as FleetSystem | undefined;
    if (!F) return null;
    const p = this.focus(_p);
    ctx.engine.camera.getWorldDirection(_d);
    _d.y = 0;
    if (_d.lengthSq() < 1e-4) _d.set(0, 0, 1);
    _d.normalize();
    const x = p.x + _d.x * 18, z = p.z + _d.z * 18;
    const y = ctx.world.groundHeightAt(x, z) + 1.2;
    const id = big ? (F.def('tanker') ? 'tanker' : F.def('bus') ? 'bus' : 'random') : 'random';
    return F.spawn(id, { position: { x, y, z }, yaw: Math.atan2(_d.x, _d.z) + Math.PI / 2 }) as FleetVehicle | null;
  }

  info(): object {
    const w = this.weapons;
    return {
      current: w?.current && (WEIRD_IDS as readonly string[]).includes(w.current.id) ? w.current.id : null,
      weapons: this.defs.map((d) => d.id),
      live: this.launcher.live, carsInFlight: this.launcher.carsInFlight(), launcher: this.launcher.stats,
      bubbles: { ...this.bubbles.info(), stats: this.bubbles.stats },
      size: this.size.info(),
    };
  }

  dispose(): void {
    this.clear();
    for (const f of this.offs) f();
    this.offs = [];
    this.bubbles.dispose();
    this.models.dispose();
    this.launcher.dispose();
    this.sound.dispose();
  }
}
