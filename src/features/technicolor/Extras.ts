import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { reportError } from '../../core/debugOverlay';
import type { HostKind, IWeapons, WeaponDef } from '../weapons/types';
import { PALETTES, RAINBOW } from '../../fx/paint/palettes';
import { PowderSheet } from './PowderSheet';
import { Festival, findFestivalSite } from './Festival';
import { PowderBalloons } from './PowderBalloon';
import { playerPose } from '../../game/coreCommands';
import { TECH } from './config';
import type { TechnicolorSystem } from './index';

/**
 * T8-N05 · everything around the paint layer: paint weapons (X01 defs, hit → paint through `weaponHit`), powder
 * clouds, the rainbow mushroom + 60 s of coloured fallout, and the hooks the festival / balloons use.
 */

const HOSTS: HostKind[] = ['car', 'truck', 'plane', 'jet', 'heli', 'ship', 'foot', 'hero'];
const _p = new THREE.Vector3();
const _q = new THREE.Vector3();

export const PAINT_BOMB = 'paintBomb';
export const PAINT_CANNON = 'paintCannon';
export const POWDER_GRENADE = 'powderGrenade';

function defs(): WeaponDef[] {
  return [
    {
      id: PAINT_BOMB, name: 'Paint bomb', icon: '🎨', hosts: HOSTS, category: 'explosive',
      fire: { mode: 'semi', rate: 1.6, spreadRad: 0, throwHold: 0.8 },
      alt: 'none', mag: 8, reloadS: 1.6,
      projectile: { kind: 'thrown', speed: 24, gravity: 1, drag: 0.03, life: 8, model: 'grenade', fuseS: 1.6, bounce: 0.35 },
      hit: { kind: 'explosion', radius: 6, impulse: 5000, fx: 'small', dp: 40 },
      color: 0xff2fa8, sound: 'thump', blurb: 'Thrown: 1.6 s fuse, a small blast and an 18 m bloom of paint (walls drip, people and cars get painted).',
    },
    {
      id: PAINT_CANNON, name: 'Paint cannon', icon: '🖌️', hosts: HOSTS, category: 'weird',
      fire: { mode: 'auto', rate: 12, spreadRad: 0.035 },
      alt: 'none', mag: 160, reloadS: 1.8,
      projectile: { kind: 'ballistic', speed: 70, gravity: 0.6, drag: 0.02, life: 3, model: 'bullet', streak: 1.4 },
      hit: { kind: 'impact', radius: 1.2, impulse: 250, fx: 'none', dp: 0 },
      color: 0x9dff1f, sound: 'thump', blurb: 'A stream of paint balls: no damage, pure colour (each one a 1.2 m splat; people get pushed and painted).',
    },
    {
      id: POWDER_GRENADE, name: 'Powder grenade', icon: '🌈', hosts: HOSTS, category: 'weird',
      fire: { mode: 'semi', rate: 1.5, spreadRad: 0, throwHold: 0.8 },
      alt: 'none', mag: 6, reloadS: 1.5,
      projectile: { kind: 'thrown', speed: 22, gravity: 1, drag: 0.03, life: 8, model: 'grenade', fuseS: 1.4, bounce: 0.4 },
      hit: { kind: 'impact', radius: 1.5, impulse: 0, fx: 'none', dp: 0 },
      color: 0xffe39a, sound: 'thump', blurb: 'No damage: a 30 m cloud of coloured powder for 6 s that knocks people over laughing.',
    },
  ];
}

export class Extras {
  private registered = false;
  private offs: (() => void)[] = [];
  /** Fallout: seconds left, ground zero (LOCAL). */
  private fallT = 0;
  private fallAcc = 0;
  private fallCarAcc = 0;
  private readonly gz = new THREE.Vector3();
  /** Paint cannon: people list throttle (s). */
  private cannonPeopleT = 0;
  private cannonKnockT = 0;
  private time = 0;
  readonly stats = { bombs: 0, balls: 0, powder: 0, nukes: 0 };
  sheet: PowderSheet | null = null;
  readonly festivals: Festival[] = [];
  readonly balloons: PowderBalloons;
  private festSeq = 0;
  private palBuf: number[] = [];

  constructor(private ctx: GameContext, private sys: TechnicolorSystem) {
    this.balloons = new PowderBalloons(ctx, this);
  }

  /** Active palette colours (ink → the pastel set: powder is never black). Shared array. */
  palette(): readonly number[] {
    const p = this.sys.palette;
    if (p === 'random') {
      this.palBuf.length = 5;
      for (let i = 0; i < 5; i++) this.palBuf[i] = this.sys.pick();
      return this.palBuf;
    }
    return p === 'ink' ? PALETTES.pastel : PALETTES[p];
  }

  style(): number {
    return this.sys.mode.style;
  }

  pick(): number {
    const p = this.palette();
    return p[Math.floor(Math.random() * p.length)];
  }

  init(): void {
    try {
      this.sheet = new PowderSheet(this.ctx, this.ctx.quality.isMobile || this.ctx.quality.level === 'low');
    } catch (err) {
      reportError('[technicolor] powder sheet failed', err);
    }
    this.tryRegister();
    const ev = this.ctx.events;
    this.offs.push(
      ev.on('weaponHit', (e) => {
        if (e.weapon === PAINT_BOMB || e.weapon === PAINT_CANNON || e.weapon === POWDER_GRENADE) this.onHit(e.weapon, e.position);
      }),
      ev.on('originShift', (e) => {
        this.gz.x -= e.delta.x;
        this.gz.z -= e.delta.z;
        for (const f of this.festivals) f.shift(e.delta.x, e.delta.z);
        this.balloons.shift(e.delta.x, e.delta.z);
      }),
      ev.on('blast', (e) => {
        for (const f of this.festivals) f.onBlast(e.position, e.radius);
      }),
      ev.on('damage.restored', (e) => {
        if (!e.near) for (const f of this.festivals) f.restore();
      }),
    );
  }

  private tryRegister(): void {
    const w = this.ctx.weapons as IWeapons | undefined;
    if (this.registered || !w || typeof w.registerWeapon !== 'function') return;
    for (const d of defs()) w.registerWeapon(d);
    this.registered = true;
  }

  private onHit(id: string, p: THREE.Vector3): void {
    const { sys, ctx } = this;
    const L = ctx.fx.paint;
    try {
      if (id === PAINT_BOMB) {
        this.stats.bombs++;
        const c = sys.pick();
        sys.mode.splatAt(p.x, p.y + 0.5, p.z, 18, c, { delay: 0.05 });
        ctx.fx.powder?.(_p.copy(p).setY(p.y + 1), 9, c, 14, 3);
      } else if (id === PAINT_CANNON) {
        this.stats.balls++;
        if (!L) return;
        const c = sys.pick();
        L.surfaceSplat(p.x, p.y, p.z, 1.0 + Math.random() * 0.5, c, sys.mode.style);
        if (this.time - this.cannonPeopleT > 0.5) {
          this.cannonPeopleT = this.time;
          L.people(p.x, p.y, p.z, 3, c);
        }
        if (this.time - this.cannonKnockT > 0.25) {
          this.cannonKnockT = this.time;
          ctx.npcs.ragdollBlast?.(p, 1.4, 3.5);
        }
        if (L.carNear(p.x, p.y, p.z, 3.5)) L.car(p.x, p.y, p.z, c, 1, sys.mode.style);
        sys.mode.traffic.paint(p.x, p.y, p.z, 3.2, c, sys.mode.style, 'ground', 1);
      } else if (id === POWDER_GRENADE) {
        this.stats.powder++;
        this.powderCloud(p, TECH.powder.life);
      }
    } catch (err) {
      reportError('[technicolor] paint weapon hit failed', err);
    }
  }

  /** A 30 m powder cloud: three colours, ground blots, people knocked over (cheering), people + cars painted. */
  powderCloud(p: THREE.Vector3, life: number, radius = 30): void {
    const { sys, ctx } = this;
    const L = ctx.fx.paint;
    const n = Math.max(6, Math.round(TECH.powder.puffs / 3));
    for (let k = 0; k < 3; k++) {
      const c = sys.pick();
      _q.set(p.x + (Math.random() - 0.5) * radius * 0.3, p.y + 1.5, p.z + (Math.random() - 0.5) * radius * 0.3);
      ctx.fx.powder?.(_q, radius * 0.5, c, n, life);
      if (L) {
        const a = Math.random() * Math.PI * 2, d = Math.random() * radius * 0.4;
        L.ground(p.x + Math.cos(a) * d, p.y + 3, p.z + Math.sin(a) * d, radius * (0.18 + 0.12 * Math.random()), c, sys.mode.style, 'powder', true);
        if (k === 0) L.people(p.x, p.y, p.z, radius, c);
      }
    }
    ctx.npcs.ragdollBlast?.(p, radius * 0.7, 2.2);
    ctx.npcs.cheerAway?.(p, 0, 6, radius * 3);
    // T8-N05-b: the giggle layer (people knocked over laughing) + festival dancers stumble
    ctx.audio.cineFestival?.giggles(p.x, p.y, p.z, 7, radius * 0.45, 2.6);
    for (const f of this.festivals) f.powderHit(p, radius * 0.6);
    if (L?.carNear(p.x, p.y, p.z, radius)) L.car(p.x, p.y, p.z, sys.pick(), 2, sys.mode.style, 'powder');
    sys.mode.traffic.paint(p.x, p.y, p.z, radius * 0.8, sys.pick(), sys.mode.style, 'powder', 2);
  }

  /** The rainbow mushroom (only when no real blast made one) + 60 s of confetti-coloured fallout. */
  rainbowMushroom(x: number, y: number, z: number, plume = false): void {
    this.stats.nukes++;
    this.gz.set(x, y, z);
    this.fallT = TECH.nuke.falloutS;
    if (plume) {
      _p.set(x, y, z);
      this.ctx.fx.plume?.({ position: _p, kind: 'mushroom', height: 3000, width: 2000, life: 360, glow: 0.6, source: 'technicolor', tint: 'rainbow' });
    }
  }

  wash(): void {
    this.fallT = 0;
    this.sheet?.clear();
  }

  // ─────────────────────────────── festival ───────────────────────────────
  /** A colour festival at LOCAL (x, z) (the flattest ground within 200 m), the stage beyond it seen from you. */
  festival(at: THREE.Vector3): Festival | null {
    if (!this.sheet) return null;
    const me = playerPose(this.ctx);
    let yaw = Math.atan2(at.x - me.position.x, at.z - me.position.z);
    if ((at.x - me.position.x) ** 2 + (at.z - me.position.z) ** 2 < 100) yaw = me.yaw;
    findFestivalSite(this.ctx, at.x, at.z, yaw, _p);
    if (this.festivals.length >= 2) this.festivals.shift()!.dispose();
    try {
      const f = new Festival(this.ctx, this.sheet, this, ++this.festSeq, _p, yaw);
      this.festivals.push(f);
      return f;
    } catch (err) {
      reportError('[technicolor] festival failed', err);
      return null;
    }
  }

  nearestFestival(p: THREE.Vector3, r = Infinity): Festival | null {
    let best: Festival | null = null, bd = r * r;
    for (const f of this.festivals) {
      const d = (f.center.x - p.x) ** 2 + (f.center.z - p.z) ** 2;
      if (d < bd) {
        bd = d;
        best = f;
      }
    }
    return best;
  }

  clearFestivals(): number {
    const n = this.festivals.length;
    for (const f of this.festivals) f.dispose();
    this.festivals.length = 0;
    return n;
  }

  /** On foot near a festival: throw a powder handful ahead. */
  throwPowder(): boolean {
    const me = playerPose(this.ctx);
    const f = this.nearestFestival(me.position, 150);
    if (!f) return false;
    f.throwAt(me.position, me.forward);
    return true;
  }

  update(dt: number): void {
    this.time += dt;
    if (!this.registered) this.tryRegister();
    if (this.fallT > 0) this.fallout(dt);
    const rdt = this.ctx.engine.realDt;
    for (const f of this.festivals) {
      try {
        f.update(dt, rdt);
      } catch (err) {
        reportError('[technicolor] festival update failed', err);
      }
    }
    this.balloons.update(dt);
    this.sheet?.update(dt);
  }

  private fallout(dt: number): void {
    this.fallT -= dt;
    const cam = this.ctx.engine.camera.position;
    const dx = cam.x - this.gz.x, dz = cam.z - this.gz.z;
    if (dx * dx + dz * dz > 6000 * 6000) return;
    this.fallAcc += dt;
    if (this.fallAcc > 0.3) {
      this.fallAcc = 0;
      const a = Math.random() * Math.PI * 2, d = 10 + Math.random() * 60;
      _p.set(cam.x + Math.cos(a) * d, cam.y + 25 + Math.random() * 20, cam.z + Math.sin(a) * d);
      this.ctx.fx.powder?.(_p, 30, RAINBOW[Math.floor(Math.random() * RAINBOW.length)], 8, 9, 2.2);
    }
    // it settles on your car: a dusting every few seconds
    this.fallCarAcc += dt;
    const L = this.ctx.fx.paint;
    if (L && this.fallCarAcc > 3.5) {
      this.fallCarAcc = 0;
      const o = this.ctx.vehicle.object;
      if (o) L.car(o.position.x, o.position.y + 6, o.position.z, RAINBOW[Math.floor(Math.random() * RAINBOW.length)], 1, 0, 'powder');
    }
  }

  uiUpdate(_realDt: number): void {}

  state(): Record<string, unknown> {
    return {
      weapons: this.registered, fallout: Math.max(0, Math.round(this.fallT)), ...this.stats,
      festivals: this.festivals.length, drops: this.festivals.reduce((a, f) => a + f.drops, 0), balloons: this.balloons.count,
      balloonsPopped: this.balloons.popped, powderThrown: this.sheet?.thrown ?? 0,
    };
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    this.clearFestivals();
    this.balloons.dispose();
    this.sheet?.dispose();
    this.sheet = null;
  }
}
