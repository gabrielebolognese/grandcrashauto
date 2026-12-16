import * as THREE from 'three';
import { G } from '../../core/Physics';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import { naturalHeightAbs } from '../../missiles/ground';
import type { WeaponDef } from '../weapons/types';
import type { Weapons } from '../weapons/Weapons';
import type { Tracers } from '../weapons/Tracers';
import { ACFG } from './config';
import { LanceMeshes } from './lanceMeshes';
import type { StrikeSound } from './sound';
import { groundAt, playerAt, surfaceAt, type DangerFlash, type WhiteFlash } from './util';
import { len2, len3 } from '../../core/math';

/**
 * X05 · THE SKY LANCE: an orbital bunker buster, one every 20 s. A glowing white line is drawn from the top of the
 * sky to the mark in 4 s (accelerating, a heat-shimmer cone on its head, a falling scream, the sonic crack 0.3 s
 * before it lands), it punches in (min(30 m, the bottom of the building it hits)) and the ground HEAVES: a 120 m
 * dome of dirt and asphalt rises over 0.4 s with glowing cracks, lifting every car / prop / body on it, then bursts:
 * an F01 huge blast (r 60, D01), a D04 crater (r 45), slabs and dust. On a summit it shears the top off (a bigger
 * crater) and a landslide of dust and rock rolls down its slopes. On water the dome is a bulge of sea that bursts in
 * a column of spray. Anchor ABSOLUTE; the 3 meshes (lanceMeshes.ts) are drawn only while one is up.
 */

export interface Lance {
  id: number;
  name: string;
  /** ABSOLUTE mark; LOCAL heights: the surface hit (roof / ground / water), the ground under it, the blast. */
  ax: number;
  az: number;
  sy: number;
  gy: number;
  by: number;
  water: boolean;
  summit: boolean;
  roof: boolean;
  close: boolean;
  /** Game clock: the call, the touchdown, the blast, the end. */
  t0: number;
  tHit: number;
  tBlast: number;
  tEnd: number;
  /** Visible top of the column at the call (m above the mark). */
  hv: number;
  phase: number;
  cracked: boolean;
}

/** The Sky Lance's damage def (D01 / F01 source `weapons.skyLance`; never in a loadout). */
export const LANCE_DEF: WeaponDef = {
  id: 'skyLance', name: 'Sky Lance', icon: '☄', hosts: [], category: 'doomsday',
  fire: { mode: 'semi', rate: 1, spreadRad: 0 }, alt: 'none', mag: 1, reloadS: 0,
  projectile: { kind: 'rocket', speed: 1, life: 1 },
  hit: { kind: 'explosion', radius: 60, impulse: 49000, fx: 'huge', dp: 4000 },
  sound: 'none', blurb: 'An orbital bunker buster (airstrikes).',
};

const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _me = new THREE.Vector3();
const UP = new THREE.Vector3(0, 1, 0);

interface Slide {
  x: number;
  z: number;
  dx: number;
  dz: number;
  s: number;
  t: number;
}

export class SkyLance {
  clock = 0;
  cur: Lance | null = null;
  private readyAt = -1e9;
  private seq = 0;
  private meshes: LanceMeshes | null = null;
  private offs: (() => void)[] = [];
  private slides: Slide[] = [];
  private head = new THREE.Vector3();
  /** Called since boot. */
  fired = 0;
  /** The last lance's log (acceptance: dome, blast radius, crater). */
  log: { name: string; mark: { x: number; z: number }; depth: number; domeR: number; blastR: number; lifted: number; crater: number; summit: boolean; water: boolean } | null = null;

  constructor(private ctx: GameContext, private sound: StrikeSound, private danger: DangerFlash, private white: WhiteFlash) {}

  init(): void {
    const { ctx } = this;
    (ctx.weapons as Weapons | undefined)?.registerWeapon(LANCE_DEF);
    const m = new LanceMeshes(ctx.engine.scene);
    this.meshes = m;
    // compiled behind the loading bar (the dome has its own aBase attribute: pass its geometry)
    warmMaterials(ctx, [
      { material: m.colMat, geometry: m.column.geometry },
      { material: m.coneMat, geometry: m.cone.geometry },
      { material: m.domeMat, geometry: m.dome.geometry },
    ]);
    const w = ctx.weapons as Weapons | undefined;
    const off = w?.addRenderHook?.((T) => this.render(T));
    if (off) this.offs.push(off);
    this.offs.push(ctx.events.on('originShift', ({ delta }) => {
      this.head.sub(delta);
      for (const s of this.slides) {
        s.x -= delta.x;
        s.z -= delta.z;
      }
    }));
  }

  dispose(): void {
    for (const o of this.offs) o();
    this.offs.length = 0;
    this.meshes?.dispose();
    this.meshes = null;
    this.cur = null;
  }

  /** Seconds until the next lance may fire (0 = ready). */
  wait(): number {
    return Math.max(0, this.readyAt - this.clock);
  }

  /**
   * Call it on a LOCAL point (y = the surface: a roof, the ground, the sea), `roof` = on a building / structure.
   * Report text ("error: …").
   */
  call(at: THREE.Vector3, roof: boolean, name: string): string {
    const C = ACFG.lance;
    const { ctx } = this;
    if (!this.meshes) return 'error: the Sky Lance is not ready (no scene)';
    const wait = this.wait();
    if (wait > 0) return `error: the Sky Lance recharges: ${Math.ceil(wait)} s`;
    if (this.cur) return 'error: a Sky Lance is already falling';
    const off = ctx.origin.offset;
    const gy = groundAt(ctx, at.x, at.z);
    const surf = surfaceAt(ctx, at.x, at.z);
    const water = surf > gy + 0.5 && Math.abs(at.y - surf) < 3 && !roof;
    const sy = Number.isFinite(at.y) ? Math.max(at.y, gy) : surf;
    // the penetration: down to the bottom of the building it hits, never more than `depth`
    const depth = roof ? Math.min(C.depth, Math.max(0, sy - gy)) : C.depth;
    const by = water ? surf : roof ? Math.max(gy, sy - depth) : gy;
    // a summit: higher than its surroundings 150 m out by summitRise
    let summit = false;
    if (!water && !roof) {
      let lo = Infinity;
      for (let k = 0; k < 8; k++) {
        const a = (k * Math.PI) / 4;
        lo = Math.min(lo, naturalHeightAbs(at.x + off.x + Math.cos(a) * 150, at.z + off.z + Math.sin(a) * 150));
      }
      summit = gy - lo > C.summitRise;
    }
    // the visible top of the column (inside the camera's far plane from where you watch)
    const cam = ctx.engine.camera;
    const far = (cam as THREE.PerspectiveCamera).far || 3000;
    const dh = len2(cam.position.x - at.x, cam.position.z - at.z);
    const reach = Math.sqrt(Math.max(0, (far * 0.92) ** 2 - dh * dh));
    const hv = THREE.MathUtils.clamp(cam.position.y + reach - sy, 900, C.altitude);
    const L: Lance = {
      id: ++this.seq, name, ax: at.x + off.x, az: at.z + off.z, sy, gy, by, water, summit, roof, close: false,
      t0: this.clock, tHit: this.clock + C.descentS, tBlast: this.clock + C.descentS + C.heaveS, tEnd: this.clock + C.descentS + C.heaveS + 2.2,
      hv, phase: 0, cracked: false,
    };
    this.cur = L;
    this.readyAt = this.clock + C.cooldown;
    this.fired++;
    // the dome's ground, sampled once (relative to the mark's ground)
    this.meshes.fitDome(at.x, water ? surf : gy, at.z, C.domeR, (x, z) => (water ? surf : groundAt(ctx, x, z)));
    const dm = this.meshes.domeMat.uniforms;
    dm.uC.value.set(at.x, water ? surf : gy, at.z);
    dm.uR.value = C.domeR;
    dm.uH.value = C.domeH * (water ? 0.8 : 1);
    dm.uLift.value = 0;
    dm.uSolid.value = 0;
    dm.uRing.value = 1;
    dm.uCrack.value = 0;
    dm.uWater.value = water ? 1 : 0;
    this.meshes.dome.visible = true;
    this.head.set(at.x, sy + hv, at.z);
    _p.set(at.x, sy, at.z);
    this.sound.lance(_p, C.descentS, C.crackS);
    if (playerAt(ctx, _me) && len2(at.x - _me.x, at.z - _me.z) < ACFG.dangerClose + C.domeR * 0.5) {
      L.close = true;
      this.danger.flash();
    }
    this.log = { name, mark: { x: Math.round(L.ax), z: Math.round(L.az) }, depth: Math.round(sy - by), domeR: C.domeR, blastR: C.radius, lifted: 0, crater: 0, summit, water };
    ctx.events.emit('toast', { text: `☄ SKY LANCE · ${name} · impact in ${C.descentS.toFixed(0)} s${L.close ? ' · ⚠ DANGER CLOSE' : ''}`, ms: 2400 });
    return `☄ Sky Lance on ${name}: falls ${(hv / 1000).toFixed(1)} km in ${C.descentS} s, punches ${Math.round(sy - by)} m in${roof ? ' (to the bottom of the building)' : ''}, ${C.heaveS} s of ground heave (${C.domeR * 2} m dome), then the blast: r ${C.radius} m, crater ${summit ? C.summitCrater : C.crater} m${summit ? ' · SUMMIT: the top shears off' : ''}${water ? ' · on water: a bulge of sea' : ''}${L.close ? ' · DANGER CLOSE' : ''} · next lance in ${C.cooldown} s`;
  }

  /** Height of the head above the mark at game time t (accelerating: slow from the top, fast at the end). */
  private headY(L: Lance, t: number): number {
    const s = THREE.MathUtils.clamp((t - L.t0) / Math.max(0.1, L.tHit - L.t0), 0, 1);
    return L.sy + L.hv * (1 - Math.pow(s, 1.8));
  }

  /** LOCAL head position now (STRIKE CAM). */
  headAt(out: THREE.Vector3): boolean {
    const L = this.cur;
    if (!L) return false;
    out.copy(this.head);
    return true;
  }

  update(dt: number): void {
    this.clock += dt;
    this.stepSlides(dt);
    const L = this.cur;
    const M = this.meshes;
    if (!L || !M) return;
    const C = ACFG.lance;
    const { ctx } = this;
    const off = ctx.origin.offset;
    const x = L.ax - off.x, z = L.az - off.z;
    const t = this.clock;
    const dm = M.domeMat.uniforms;
    dm.uC.value.x = x;
    dm.uC.value.z = z;
    if (L.phase === 0) {
      // the descent: the column from the visible top of the sky down to the head
      const hy = this.headY(L, t);
      this.head.set(x, hy, z);
      M.column.visible = M.cone.visible = true;
      const cu = M.colMat.uniforms;
      cu.uHead.value.copy(this.head);
      cu.uTop.value = this.topY(x, z, L);
      cu.uR.value = C.glow;
      cu.uI.value = Math.min(1, (t - L.t0) / 0.25);
      const s = (t - L.t0) / Math.max(0.1, L.tHit - L.t0);
      const ku = M.coneMat.uniforms;
      ku.uHead.value.copy(this.head);
      ku.uLen.value = 60 + 120 * s * s;
      ku.uR.value = 14 + 22 * s;
      ku.uI.value = 0.4 + 0.6 * s;
      dm.uRing.value = 1;
      if (t >= L.tHit) {
        L.phase = 1;
        this.touchdown(L, x, z);
      }
    }
    if (L.phase === 1) {
      // the heave: the dome rises (eased), the cracks glow; the column fades into the ground
      const k = THREE.MathUtils.clamp((t - L.tHit) / Math.max(0.05, L.tBlast - L.tHit), 0, 1);
      const e = 1 - (1 - k) * (1 - k);
      dm.uLift.value = e;
      dm.uSolid.value = Math.min(1, k * 4);
      dm.uCrack.value = 0.3 + 0.7 * k;
      dm.uRing.value = Math.max(0, 1 - k * 3);
      this.head.set(x, L.sy, z);
      const cu = M.colMat.uniforms;
      cu.uHead.value.copy(this.head);
      cu.uTop.value = this.topY(x, z, L);
      cu.uI.value = 1 - 0.6 * k;
      M.cone.visible = false;
      if (t >= L.tBlast) {
        L.phase = 2;
        this.burst(L, x, z);
      }
    }
    if (L.phase === 2) {
      // after the blast: the column fades out (the dome is gone in the fireball)
      const k = THREE.MathUtils.clamp((t - L.tBlast) / 0.7, 0, 1);
      M.colMat.uniforms.uI.value = 0.4 * (1 - k);
      M.column.visible = k < 1;
      M.dome.visible = t - L.tBlast < 0.06;
      if (t >= L.tEnd) {
        this.cur = null;
        M.hide();
      }
    }
  }

  /** The column's top: inside the camera's far plane (the sky above is clipped anyway). */
  private topY(x: number, z: number, L: Lance): number {
    const cam = this.ctx.engine.camera;
    const far = (cam as THREE.PerspectiveCamera).far || 3000;
    const dh = len2(cam.position.x - x, cam.position.z - z);
    const reach = Math.sqrt(Math.max(0, (far * 0.92) ** 2 - dh * dh));
    return Math.min(L.sy + L.hv + 2000, cam.position.y + Math.max(600, reach));
  }

  /** It touches down: punch, the crack's dust, everything on the dome is lifted. */
  private touchdown(L: Lance, x: number, z: number): void {
    const { ctx } = this;
    const C = ACFG.lance;
    _p.set(x, L.sy, z);
    ctx.fx.flash?.(x, L.sy + 6, z, 30, 6, 260);
    ctx.fx.dust(_p, 1.6, L.water ? 0xeaf6ff : 0xb9a58a);
    if (L.roof) {
      // through the roof: a burst of glass and sparks at the entry hole
      ctx.fx.glassShards(_p, 30);
      ctx.fx.sparks(_p, UP, 1.5);
    }
    this.sound.rumble(_p, C.heaveS + 0.25);
    // the heave lifts every loose body on the dome (cars, props, debris, people, you)
    _v.set(x, (L.water ? L.sy : L.gy) - 14, z);
    let lifted = 0;
    try {
      lifted = ctx.physics.applyRadialImpulse(_v, C.domeR + 10, C.heaveDv, G.PROP | G.PARKED | G.DEBRIS | G.PLAYER | G.NPC, 1.0);
    } catch {
      lifted = 0;
    }
    if (this.log) this.log.lifted = lifted;
    // the buildings on the dome shake (glass bursts, cracks) before the blast takes them
    if (!L.water) {
      _v.set(x, L.gy, z);
      try {
        ctx.damage?.apply({ position: _v, radius: C.domeR, impulse: 0, kind: 'shake', source: 'airstrikes.lance.heave', damage: 180, push: false, falloff: 'smooth' });
      } catch {
        /* D01 busy */
      }
    }
    ctx.cameraRig.shake(0.45, 0.6);
    ctx.events.emit('vibrate', { pattern: [30, 20, 60, 20, 120] });
  }

  /** The blast: F01 huge (D01 r 60), the crater, slabs, dust, the summit slide or the sea column. */
  private burst(L: Lance, x: number, z: number): void {
    const { ctx } = this;
    const C = ACFG.lance;
    const cy = L.water ? L.sy : L.by;
    _p.set(x, cy + (L.water ? 2 : 3), z);
    if (ctx.fx.blast) {
      ctx.fx.blast({ position: _p, tier: 'huge', radius: C.radius, fireball: C.fireball, impulse: C.dv, dp: C.dp, source: `weapons.${LANCE_DEF.id}`, damage: true });
    } else {
      const w = ctx.weapons as Weapons | undefined;
      w?.damage({ position: _p, radius: C.radius, impulse: C.dv * 700, kind: 'explosion', source: `weapons.${LANCE_DEF.id}`, normal: UP }, LANCE_DEF);
    }
    ctx.events.emit('weaponHit', { weapon: LANCE_DEF.id, position: _p, kind: 'explosion', targetKind: L.water ? 'water' : 'ground' });
    ctx.fx.flash?.(x, cy + 30, z, 90, 2.4, 900);
    // the light reaches the camera at once: a white flash by distance
    const d = ctx.engine.camera.position.distanceTo(_p);
    if (d < 2500) this.white.flash(THREE.MathUtils.clamp(1.15 - d / 2000, 0.25, 1));
    if (L.water) {
      _v.set(0, 70, 0);
      ctx.fx.splash?.({ position: _p, velocity: _v, size: 45 });
      ctx.fx.steam?.(_p, 30);
    } else {
      // slabs of asphalt and rock thrown out of the dome, a ring of dust where its rim was
      _v.set(0, 55, 0);
      ctx.fx.debrisBurst?.({ position: _p, velocity: _v, count: 40, size: 2.2, kind: 'panel' });
      ctx.fx.debrisBurst?.({ position: _p, velocity: _v, count: 26, size: 1.2, kind: 'metal' });
      for (let k = 0; k < 10; k++) {
        const a = (k / 10) * Math.PI * 2;
        _v.set(x + Math.cos(a) * C.domeR * 0.8, L.gy + 1, z + Math.sin(a) * C.domeR * 0.8);
        ctx.fx.dust(_v, 2.2, 0xa8957a);
      }
      _v.set(x, cy + 20, z);
      ctx.fx.smoke(_v, 3);
      // the crater (D04): big, burning; a summit loses its top
      const r = L.summit ? C.summitCrater : C.crater;
      _v.set(x, L.gy, z);
      const id = ctx.craters?.add({ position: _v, radius: r, kind: 'crater', fire: true, source: 'airstrikes.lance', cut: true, depth: L.summit ? r * 0.5 : r * 0.35 }) ?? -1;
      if (this.log) this.log.crater = id >= 0 ? r : 0;
      if (L.summit) this.startSlide(L, x, z);
    }
    ctx.game.slowMo(ACFG.cam.slowScale, ACFG.cam.slowS);
    ctx.cameraRig.shake(0.9, 1.4);
    ctx.events.emit('vibrate', { pattern: [120, 40, 200] });
    if (L.close && playerAt(ctx, _me) && _me.distanceTo(_p) < C.radius * 1.5) this.danger.flash(0.5);
  }

  // ───────────────────────────── the summit landslide ─────────────────────────────
  /** Dust and rock rolling down every slope that falls away from the summit. */
  private startSlide(L: Lance, x: number, z: number): void {
    const off = this.ctx.origin.offset;
    for (let k = 0; k < 8; k++) {
      const a = (k * Math.PI) / 4 + 0.2;
      const dx = Math.cos(a), dz = Math.sin(a);
      const g = naturalHeightAbs(x + dx * 140 + off.x, z + dz * 140 + off.z);
      if (L.gy - g < 18) continue;
      this.slides.push({ x: x + dx * 50, z: z + dz * 50, dx, dz, s: 0, t: 0 });
    }
    this.ctx.events.emit('toast', { text: '⛰ The summit shears off · LANDSLIDE', ms: 2200 });
    _p.set(x, L.gy, z);
    this.sound.rumble(_p, 3);
  }

  private stepSlides(dt: number): void {
    if (!this.slides.length) return;
    const { ctx } = this;
    for (let k = this.slides.length - 1; k >= 0; k--) {
      const s = this.slides[k];
      s.t -= dt;
      if (s.t > 0) continue;
      s.t = 0.16;
      s.s += 34;
      const px = s.x + s.dx * s.s, pz = s.z + s.dz * s.s;
      const gy = groundAt(ctx, px, pz);
      _p.set(px, gy + 2, pz);
      ctx.fx.dust(_p, 1.8, 0x9c8a70);
      if (s.s % 102 < 34) {
        _v.set(s.dx * 18, 6, s.dz * 18);
        ctx.fx.debrisBurst?.({ position: _p, velocity: _v, count: 8, size: 1.6, kind: 'panel' });
      }
      if (s.s > 420) this.slides.splice(k, 1);
    }
  }

  // ───────────────────────────── the head (tracer batch) ─────────────────────────────
  private render(T: Tracers): void {
    const L = this.cur;
    if (!L || L.phase !== 0) return;
    const h = this.head;
    const t = this.clock;
    const fl = 0.85 + 0.15 * Math.sin(t * 70);
    const d = this.ctx.engine.camera.position.distanceTo(h);
    const k = Math.max(1, d / 400);
    T.sprite(h.x, h.y, h.z, 16 * fl * k, 3, 3, 3.4, t * 3);
    T.sprite(h.x, h.y, h.z, 34 * k, 0.9, 0.75, 1.3, -t * 2);
    // plasma shed behind the head (up the column)
    for (let i = 1; i <= 3; i++) T.sprite(h.x, h.y + i * 18 * k, h.z, (10 - i * 2) * k * fl, 1.4, 1.2, 1.6, t * (4 + i));
  }

  /** Agent state. */
  info(): { falling: boolean; phase: string; readyIn: number } {
    const L = this.cur;
    return { falling: !!L, phase: L ? ['descent', 'heave', 'blast'][L.phase] ?? 'done' : 'none', readyIn: Math.ceil(this.wait()) };
  }

  /** Is (LOCAL) p within the lance's dome right now (the DANGER CLOSE cam)? */
  near(p: THREE.Vector3, r: number): boolean {
    const L = this.cur;
    if (!L) return false;
    const off = this.ctx.origin.offset;
    return len3(L.ax - off.x - p.x, L.sy - p.y, L.az - off.z - p.z) < r;
  }
}
