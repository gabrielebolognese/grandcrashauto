import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { CONFIG } from '../../config';
import { G, RAPIER, groups } from '../../core/Physics';
import { approach, clamp, dampAngle, len2, len3, smoothstep } from '../../core/math';
import type { ControlState } from '../../core/Input';
import type { AvatarHandle, GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { PlaneTypeId } from '../../plane/types';
import type { Walker, WalkerFallHook } from '../../walk/Walker';
import { BECOME } from '../become/config';
import { airRatio } from '../spacejump/air';
import { CanopyKit } from './Canopy';
import { SKY } from './config';
import { Formation } from './Formation';
import { HIP, bodyMatrix, canopyPose } from './pose';
import { Streaks } from './Streaks';
import type { SkyPhase, SkydiveApi } from './types';
import { VOID_HOOK } from '../god-void/hook'; // T2 hook (T2-N16-b)

const AIR_3KM = airRatio(3000);

const DEG = Math.PI / 180;
const UP = new THREE.Vector3(0, 1, 0);
const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _v = new THREE.Vector3();
const _c = new THREE.Vector3();
const _s = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _eye = new THREE.Vector3();
const _tgt = new THREE.Vector3();
const _dir = new THREE.Vector3();
/** Human missile: what a fast flyer can hit (not the ground: that is a landing). */
const HIT_GROUPS = groups(G.DEBRIS, G.WORLD | G.PARKED | G.PROP | G.PLANE | G.PLAYER);
const ROOF_GROUPS = groups(G.DEBRIS, G.WORLD | G.PARKED | G.PROP);

interface Loose {
  slot: number;
  pos: THREE.Vector3;
  vel: THREE.Vector3;
  heading: number;
  t: number;
  /** 0 = cut away (fluttering off), 1 = collapsed after a landing. */
  kind: 0 | 1;
  ground: number;
}

/**
 * C07 · Skydive, parachute, wingsuit (owner T8). Drives the walker's fall mode through `walker.fallHook`:
 *  - freefall: belly terminal 52 m/s, tracking (W) up to 22 m/s, head-down dive (Shift) ≈ 78 m/s, flail after a
 *    violent exit; thin air above 3 km (space jumps: no drag above 15 km);
 *  - wingsuit (Space): point-mass glider (L/D 2.5 at 50 m/s, 45–70 m/s, stall < 28 m/s), W/S pitch, A/D bank;
 *    proximity (clearance from the analytic terrain under and beside you): wind roar, speed lines, close passes;
 *    human missile above 50 m/s into a car / building / prop (D01 impact, you ragdoll off it);
 *  - canopy (Space in the wingsuit / G): 1.2 s deployment with a 3 g snatch, 10 m/s forward / 5.5 down, A/D turn,
 *    S brakes, S below 8 m = flare (stand it up), X cuts it away (it flutters off), lands on roofs (walker);
 *  - no chute: > 25 m/s into the ground = C03 ragdoll splat; F any time = a plane again right here;
 *  - door jump (F at the door of a flying cabin) with the formation (up to 8 passengers in a ring).
 * Canopies (all) = 2 draw calls (CanopyKit), speed lines 1, wingsuit membranes 1, formation bodies = the C01 pool.
 */
export class SkydiveSystem implements FeatureSystem, WalkerFallHook, SkydiveApi {
  readonly name = 'skydive';
  phase: SkyPhase = 'off';
  speed = 0;
  agl = 0;
  glide = 0;
  prox = 0;
  clearance = Infinity;
  passes = 0;
  bestPass = Infinity;
  deploy = 0;
  private t = 0;
  private exitT = 0;
  private flailT = 0;
  private diveK = 0;
  private wingK = 0;
  private bank = 0;
  private cl = 0;
  private stallT = 0;
  private heading = 0;
  private deployT = 0;
  private slot = -1;
  private swing = 0;
  private flare = 0;
  private lookIdle = 0;
  private jumpPrev = true;
  private bodyYaw = 0;
  private bodyPitch = 0;
  private bodyRoll = 0;
  private inPass = false;
  private passMin = Infinity;
  private passSpeed = 0;
  private proxT = 0;
  private aglRoof = Infinity;
  private snatched = false;
  private lastType: PlaneTypeId = 'jumbo';
  private hintT = -99;
  private clock = 0;
  private labelT = 0;
  private label = '';
  private fallTop = 0;
  touchDive = false;
  /** T8-N09 dock seam: while set (and in freefall), the body follows this LOCAL pose (a formation slot): pose locked,
   *  camera wide. The owner rewrites pos / vel every frame and clears it (null) to let go. */
  docked: { pos: THREE.Vector3; vel: THREE.Vector3; yaw: number } | null = null;
  /** T8-N09: asked first by interact() (F while falling): true = handled (e.g. DOCK into a free formation slot). */
  dockHook: (() => boolean) | null = null;
  private loose: Loose[] = [];
  private kit: CanopyKit | null = null;
  private formation: Formation | null = null;
  private streaks: Streaks | null = null;
  private membrane: THREE.Mesh | null = null;
  private memMat: THREE.MeshStandardMaterial | null = null;
  private ray: RAPIER_T.Ray | null = null;
  private altChip: { setLabel(t: string): void } | null = null;
  /** Agent holds (commands): seconds left. */
  readonly hold = { dive: 0, steer: 0, steerT: 0, flare: 0, track: 0 };
  private offs: (() => void)[] = [];

  constructor(private ctx: GameContext) {}

  private get w(): Walker | null {
    return (this.ctx.walker as unknown as Walker) ?? null;
  }

  // ───────────────────────────── lifecycle ─────────────────────────────
  init(): void {
    const { ctx } = this;
    const C = SKY.canopy;
    this.kit = new CanopyKit(ctx, C.span, C.chord, C.lineLen);
    this.kit.setShadows(!!ctx.quality.current.shadows);
    this.formation = new Formation(ctx, this.kit);
    this.streaks = new Streaks(ctx, Math.max(8, Math.min(96, SKY.streaks | 0)));
    this.membrane = this.buildMembrane();
    const w = this.w;
    if (w) w.fallHook = this;
    const ev = ctx.events;
    this.offs.push(
      ev.on('originShift', ({ delta }) => {
        for (const l of this.loose) l.pos.sub(delta);
        this.streaks?.shift(delta);
        this.formation?.shift(delta);
      }),
      ev.on('modeChanged', ({ mode }) => {
        if (mode === 'plane' && ctx.planes.currentType) this.lastType = ctx.planes.currentType;
      }),
      ev.on('planeSpawned', () => {
        if (ctx.planes.currentType) this.lastType = ctx.planes.currentType;
      }),
      ev.on('qualityChanged', () => this.kit?.setShadows(!!ctx.quality.current.shadows)),
      ev.on('physicsBudget.cleanup', () => this.formation?.clear()),
    );
  }

  setAltChip(h: { setLabel(t: string): void }): void {
    this.altChip = h;
  }

  /** The wingsuit's membranes (arm wings + tail wing), body-local about the hip. */
  private buildMembrane(): THREE.Mesh {
    const L = [
      [0.64, 0.04, 0.8], [0.2, 0.06, 0.55], [0.16, 0.02, -0.05], // arm wing: wrist, shoulder, hip
      [0.64, 0.04, 0.8], [0.16, 0.02, -0.05], [0.24, 0.05, -0.32], // wrist, hip, thigh
    ];
    const v: number[] = [];
    for (const s of [1, -1]) for (const p of L) v.push(p[0] * s, p[1], p[2]);
    v.push(0.14, 0.02, -0.06, -0.14, 0.02, -0.06, 0.3, 0.26, -0.52); // tail wing between the legs
    v.push(-0.14, 0.02, -0.06, -0.3, 0.26, -0.52, 0.3, 0.26, -0.52);
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(v, 3));
    g.computeVertexNormals();
    this.memMat = new THREE.MeshStandardMaterial({ color: 0xff7a6b, roughness: 0.6, metalness: 0.05, side: THREE.DoubleSide });
    this.memMat.name = 'skydive.wingsuit';
    const mesh = new THREE.Mesh(g, this.memMat);
    mesh.matrixAutoUpdate = false;
    mesh.frustumCulled = false;
    mesh.castShadow = true;
    mesh.visible = false;
    mesh.userData.noOriginShift = true;
    mesh.userData.owner = 'skydive';
    mesh.name = 'skydive-wingsuit';
    this.ctx.engine.scene.add(mesh);
    return mesh;
  }

  dispose(): void {
    for (const f of this.offs) f();
    this.offs = [];
    const w = this.w;
    if (w && w.fallHook === this) w.fallHook = null;
    this.formation?.clear();
    this.kit?.dispose();
    this.streaks?.dispose();
    if (this.membrane) {
      this.membrane.removeFromParent();
      this.membrane.geometry.dispose();
    }
    this.memMat?.dispose();
    this.kit = null;
    this.streaks = null;
    this.membrane = null;
  }

  // ───────────────────────────── public API ─────────────────────────────
  get windSpeed(): number {
    if (this.phase === 'off') return 0;
    return (this.phase === 'canopy' ? Math.max(this.speed, 9) : this.speed) * (1 + this.prox * 0.9);
  }

  get falling(): boolean {
    return this.phase !== 'off';
  }

  get formationCount(): number {
    return this.formation?.count ?? 0;
  }

  /** Space: freefall → wingsuit, wingsuit → chute. */
  primary(): boolean {
    if (this.phase === 'freefall') return this.openWingsuit();
    if (this.phase === 'wingsuit') return this.pull();
    return false;
  }

  openWingsuit(): boolean {
    const w = this.w;
    if (this.phase !== 'freefall' || !w) return false;
    this.enter('wingsuit');
    this.wingK = 0;
    this.cl = SKY.wingsuit.cl0;
    this.bank = 0;
    this.stallT = 0;
    const v = w.worldVelocity!;
    if (len2(v.x, v.z) < 3) this.heading = w.lookYaw ?? this.heading;
    const app = (w.avatar as { appearance?: { top?: number } } | null)?.appearance;
    if (this.memMat && typeof app?.top === 'number') this.memMat.color.setHex(app.top);
    this.emit('wingsuit');
    this.ctx.events.emit('vibrate', { pattern: 25 });
    return true;
  }

  pull(): boolean {
    const w = this.w;
    if ((this.phase !== 'freefall' && this.phase !== 'wingsuit') || !w || !this.kit) return false;
    const app = (w.avatar as { appearance?: { top?: number; acc?: number } } | null)?.appearance;
    const col = typeof app?.acc === 'number' && app.acc !== app.top ? app.acc : 0xff7a6b;
    const slot = this.kit.alloc(col);
    if (slot < 0) return false;
    const v = w.worldVelocity!;
    this.heading = len2(v.x, v.z) > 3 ? Math.atan2(v.x, v.z) : (w.lookYaw ?? 0);
    this.enter('canopy');
    this.slot = slot;
    this.deployT = 0;
    this.deploy = 0;
    this.swing = 0;
    this.flare = 0;
    this.snatched = false;
    this.emit('chute');
    return true;
  }

  cutAway(): boolean {
    const w = this.w;
    if (this.phase !== 'canopy' || !w) return false;
    this.releaseCanopy(0);
    this.enter('freefall');
    this.flailT = 1.1;
    this.emit('cut');
    this.ctx.events.emit('toast', { text: '✂ Cut away! Freefall again (Space: wingsuit · G: reserve)', ms: 1800 });
    return true;
  }

  /** F while falling: a plane again right here, along your flight path, above its stall speed. */
  interact(): boolean {
    if (this.dockHook?.()) return true; // T8-N09: dock into the record's free slot first
    return this.becomePlane();
  }

  becomePlane(): boolean {
    const { ctx } = this;
    const w = this.w;
    if (!w || w.mode !== 'fall') return false;
    const wp = w.worldPosition!, wv = w.worldVelocity!;
    const type = this.lastType;
    const stallKmh = (CONFIG.planes as unknown as Record<string, { stallKmh?: number } | undefined>)[type]?.stallKmh ?? 200;
    const hs = len2(wv.x, wv.z);
    const heading = hs > 3 ? Math.atan2(wv.x, wv.z) : (w.lookYaw ?? 0);
    const speed = Math.max(len3(wv.x, wv.y, wv.z), (1.3 * stallKmh) / 3.6);
    const agl = Math.max(60, wp.y - (w.surfaceY?.(wp.x, wp.z) ?? 0));
    _v.copy(wp);
    this.emit('plane');
    this.endJump(false);
    let r = '';
    try {
      if (ctx.game.mode === 'plane') ctx.planes.spawnAir?.(type, wp.x, wp.z, agl, Math.sin(heading), Math.cos(heading), speed);
      else {
        w.lookYaw = heading;
        const cm = ctx.control as { becomeNow?: (id: string, o?: { agl?: number; speed?: number }) => string };
        r = cm.becomeNow ? cm.becomeNow(`plane.${type}`, { agl, speed }) : (void ctx.control.become(`plane.${type}`, { agl, speed }), '');
      }
    } catch (err) {
      r = `error: ${(err as Error)?.message ?? err}`;
    }
    if (r.startsWith('error')) {
      ctx.events.emit('toast', { text: `✈ ${r}`, ms: 1800 });
      return false;
    }
    ctx.events.emit('toast', { text: `✈ Back in the air · ${Math.round(speed * 3.6)} km/h`, ms: 1600 });
    return true;
  }

  /** F at the open door of a flying cabin: leave the plane flying on, out into the sky, passengers following. */
  doorJump(pos: THREE.Vector3, vel: THREE.Vector3, yaw: number, aboard: number): boolean {
    const { ctx } = this;
    const P = ctx.planes;
    const type = P.currentType ?? this.lastType;
    this.lastType = type;
    const big = type === 'airliner' || type === 'jumbo';
    const n = big ? Math.min(SKY.formation.max, Math.max(aboard, type === 'jumbo' ? 6 : 4)) : 0;
    if (!this.toFoot()) return false;
    const w = this.w;
    if (!w?.enterWorld) return false;
    w.enterWorld(pos, vel, yaw);
    const hs = len2(vel.x, vel.z) || 1;
    if (n > 0) this.formation?.start(n, -vel.x / hs, -vel.z / hs);
    ctx.events.emit('toast', { text: n > 0 ? `🪂 Out the door! ${n} passengers jump with you` : '🪂 Out the door!', ms: 2200 });
    ctx.game.slowMo(0.45, 0.9);
    return true;
  }

  /** C08: the shared canopy kit (ejected pilots' chutes take free slots). */
  get canopies(): CanopyKit | null {
    return this.kit;
  }

  /** C08 ejection: out of the plane (it flies on, empty: leave-behind), falling from pos at vel (LOCAL). */
  ejectTo(pos: THREE.Vector3, vel: THREE.Vector3, yaw: number): boolean {
    if (!this.toFoot()) return false;
    const w = this.w;
    if (!w?.enterWorld) return false;
    w.enterWorld(pos, vel, yaw);
    return true;
  }

  /** Become on foot keeping the plane flying (its airframe flies on, empty). */
  toFoot(): boolean {
    const { ctx } = this;
    if (ctx.game.mode === 'foot') return true;
    const saved = { lb: BECOME.leaveBehind, ms: BECOME.minSpeed, ma: BECOME.minAgl };
    BECOME.leaveBehind = true;
    BECOME.minSpeed = 0;
    BECOME.minAgl = 0;
    let r = '';
    try {
      const cm = ctx.control as { becomeNow?: (id: string, o?: object) => string };
      r = cm.becomeNow ? cm.becomeNow('foot') : (void ctx.control.become('foot'), '');
    } catch (err) {
      r = `error: ${(err as Error)?.message ?? err}`;
    } finally {
      BECOME.leaveBehind = saved.lb;
      BECOME.minSpeed = saved.ms;
      BECOME.minAgl = saved.ma;
    }
    return !r.startsWith('error') && (ctx.game.mode as string) === 'foot';
  }

  /** Companions for a jump started elsewhere (command). */
  startFormation(n: number): number {
    const w = this.w;
    if (!w || w.mode !== 'fall') return 0;
    const v = w.worldVelocity!;
    const hs = len2(v.x, v.z);
    const yaw = w.lookYaw ?? 0;
    return this.formation?.start(n, hs > 2 ? -v.x / hs : -Math.sin(yaw), hs > 2 ? -v.z / hs : -Math.cos(yaw)) ?? 0;
  }

  // ───────────────────────────── walker hook ─────────────────────────────
  started(kind: 'thrown' | 'world'): void {
    const w = this.w;
    if (!w) return;
    const v = w.worldVelocity!;
    if (this.slot >= 0) this.releaseCanopy(0);
    this.enter('freefall');
    this.exitT = 0;
    this.flailT = kind === 'thrown' || len3(v.x, v.y, v.z) > SKY.freefall.flailSpeed ? SKY.freefall.flailS : 0;
    this.diveK = 0;
    this.passes = 0;
    this.bestPass = Infinity;
    this.inPass = false;
    this.prox = 0;
    this.jumpPrev = true; // the Space that got you here (a jump off a roof) is not a wingsuit press
    this.bodyYaw = w.lookYaw ?? 0;
    this.fallTop = w.worldPosition!.y;
    this.emit('exit');
    if (this.clock - this.hintT > 30) {
      this.hintT = this.clock;
      const touch = this.ctx.quality.isMobile;
      this.ctx.events.emit('toast', {
        text: touch ? '🪂 Freefall · WINGSUIT · CHUTE · DIVE · ✈ PLANE' : '🪂 Freefall · Space wingsuit · G chute · Shift dive · F plane',
        ms: 2600,
      });
    }
  }

  fall(dt: number, inp: ControlState): boolean {
    const w = this.w;
    if (!w) return false;
    if (this.phase === 'off') this.started('world');
    const wp = w.worldPosition!, wv = w.worldVelocity!;
    this.t += dt;
    this.exitT += dt;
    this.flailT = Math.max(0, this.flailT - dt);
    // inputs (+ agent holds)
    const H = this.hold;
    let moveX = inp.moveX, moveY = inp.moveY;
    if (H.steerT > 0) {
      moveX = H.steer;
      H.steerT -= dt;
    }
    if (H.track > 0) {
      moveY = 1;
      H.track -= dt;
    }
    const dive = inp.run || inp.boost || this.touchDive || H.dive > 0;
    if (H.dive > 0) H.dive -= dt;
    const flareIn = moveY < -0.3 || inp.down > 0.5 || H.flare > 0;
    if (H.flare > 0) {
      moveY = Math.min(moveY, -1);
      H.flare -= dt;
    }
    const jump = inp.jump || inp.up > 0.5;
    if (jump && !this.jumpPrev) this.primary();
    this.jumpPrev = jump;
    if (this.ctx.input.pressed('skydive.chute')) this.pull();
    if (this.ctx.input.pressed('skydive.cut')) this.cutAway();
    if (Math.abs(inp.lookX) + Math.abs(inp.lookY) > 0.5) this.lookIdle = 0;
    else this.lookIdle += dt;
    const g = CONFIG.planes.gravity || 9.81;
    const rho = this.rho(wp.y); // Y never shifts (floating origin is X/Z)
    const D = this.docked;
    if (D && this.phase === 'freefall') {
      // T8-N09: docked into a formation slot: hands gripped, the picture carries you
      wp.lerp(D.pos, Math.min(1, dt * 8));
      wv.copy(D.vel);
      this.speed = wv.length();
      this.glide = 0;
      this.agl = wp.y - (w.surfaceY?.(wp.x, wp.z) ?? 0);
      this.diveK = approach(this.diveK, 0, dt * 2);
      this.bodyYaw = dampAngle(this.bodyYaw, D.yaw, 5, dt);
      this.bodyPitch = approach(this.bodyPitch, 0, dt * 2);
      this.bodyRoll = approach(this.bodyRoll, 0, dt * 2);
      this.prox = approach(this.prox, 0, dt * 2);
      return true;
    }
    if (this.phase === 'freefall') this.freefall(dt, wv, moveX, moveY, dive, g, rho, w.lookYaw ?? 0);
    else if (this.phase === 'wingsuit') this.wingsuit(dt, wv, moveX, moveY, g, rho);
    else this.canopy(dt, wp, wv, moveX, moveY, flareIn, g);
    this.speed = wv.length();
    const hs = len2(wv.x, wv.z);
    this.glide = -wv.y > 0.5 ? hs / -wv.y : 99;
    this.agl = wp.y - (w.surfaceY?.(wp.x, wp.z) ?? 0);
    // the camera follows the flight path while you don't look around (wingsuit, canopy)
    if ((this.phase === 'wingsuit' || this.phase === 'canopy') && this.lookIdle > 0.8) {
      w.lookYaw = dampAngle(w.lookYaw ?? 0, this.heading, 1.8, dt);
      if (this.phase === 'canopy') w.lookPitch = approach(w.lookPitch ?? 0, 0.2, dt * 0.6);
      else w.lookPitch = approach(w.lookPitch ?? 0, -0.12, dt * 0.6);
    }
    if (this.phase !== 'canopy') {
      this.proximity(dt, wp, wv);
      if (this.speed > SKY.wingsuit.missileSpeed && this.missile(dt, wp, wv)) return true;
    } else this.prox = approach(this.prox, 0, dt * 2);
    wp.addScaledVector(wv, dt);
    return true;
  }

  /**
   * Air density factor at absolute height y (1 = the sea-level tuning). Below 3 km: 1 (every normal jump). Above: the
   * shared Y07 air model ρ(h)/ρ(3 km) (e^(−h / 8,500)). Above thinAir: 0 (a space jump falls without drag to ~540 m/s),
   * faded in over thinAirFade m so the thickening air bites smoothly (the Mach-1 crossing below 15 km).
   */
  private rho(y: number): number {
    const F = SKY.freefall;
    if (y <= 3000) return 1;
    if (y >= F.thinAir) return 0;
    return (airRatio(y) / AIR_3KM) * (1 - smoothstep(F.thinAir - F.thinAirFade, F.thinAir, y));
  }

  private freefall(dt: number, wv: THREE.Vector3, moveX: number, moveY: number, dive: boolean, g: number, rho: number, yaw: number): void {
    const F = SKY.freefall;
    this.diveK = approach(this.diveK, dive ? 1 : 0, dt * 1.6);
    let k = F.drag * rho * (1 + (F.diveDrag - 1) * this.diveK) * (this.flailT > 0 ? 0.92 : 1);
    wv.y -= g * dt;
    const sp = wv.length();
    // re-entering thick air from a space jump: brake at ≤ maxDragG (no 20 g wall at 540 m/s)
    if (rho < 1 && sp > 1) k = Math.min(k, (F.maxDragG * g) / (sp * sp));
    wv.multiplyScalar(1 / (1 + k * sp * dt));
    // body flight: accelerate along the input (camera frame) up to the tracking speed
    const fx = Math.sin(yaw), fz = Math.cos(yaw);
    let mx = -fz * moveX + fx * moveY, mz = fx * moveX + fz * moveY;
    const ml = len2(mx, mz);
    if (ml > 0.1 && this.flailT <= 0) {
      mx /= ml;
      mz /= ml;
      const lim = (moveY > 0.5 && Math.abs(moveX) < 0.5 ? F.trackFwd * (1 + 0.4 * this.diveK) : F.trackSide) * Math.min(1, ml);
      const along = wv.x * mx + wv.z * mz;
      if (along < lim) {
        const a = Math.min(F.trackAccel * (1 + this.diveK) * dt, lim - along);
        wv.x += mx * a;
        wv.z += mz * a;
      }
    }
    const hs = len2(wv.x, wv.z);
    this.heading = hs > 3 ? Math.atan2(wv.x, wv.z) : yaw;
    this.bodyYaw = dampAngle(this.bodyYaw, yaw, 4, dt);
    const pt = this.diveK * 1.15 + (moveY > 0.3 ? 0.22 : moveY < -0.3 ? -0.15 : 0);
    this.bodyPitch = approach(this.bodyPitch, pt, dt * 2.5);
    this.bodyRoll = approach(this.bodyRoll, moveX * 0.35, dt * 2.5);
  }

  private wingsuit(dt: number, wv: THREE.Vector3, moveX: number, moveY: number, g: number, rho: number): void {
    const W = SKY.wingsuit, F = SKY.freefall;
    this.wingK = Math.min(1, this.wingK + dt / Math.max(0.05, W.openS));
    const V = Math.max(0.01, wv.length());
    const ux = wv.x / V, uy = wv.y / V, uz = wv.z / V;
    // lift-up: world up minus its share along the flight path; falling straight down → the way you face
    let lx = -ux * uy, ly = 1 - uy * uy, lz = -uz * uy;
    let ll = len3(lx, ly, lz);
    if (ll < 0.25) {
      const fx = Math.sin(this.bodyYaw), fz = Math.cos(this.bodyYaw);
      const d = fx * ux + fz * uz;
      lx = fx - ux * d;
      ly = -uy * d;
      lz = fz - uz * d;
      ll = len3(lx, ly, lz) || 1;
    }
    lx /= ll;
    ly /= ll;
    lz /= ll;
    // right = u × lift
    const sx = uy * lz - uz * ly, sy = uz * lx - ux * lz, sz = ux * ly - uy * lx;
    this.bank = approach(this.bank, clamp(moveX, -1, 1) * W.bankMax * DEG, W.bankRate * dt);
    const cb = Math.cos(this.bank), sb = Math.sin(this.bank);
    const dx = lx * cb + sx * sb, dy = ly * cb + sy * sb, dz = lz * cb + sz * sb;
    // W pitches down (less lift: faster, steeper), S up (slower, flatter, a flare)
    const clT = W.cl0 * (1 - W.pitchRange * clamp(moveY, -1, 1));
    this.cl += (clT - this.cl) * Math.min(1, dt * 3);
    const q = rho * V * V;
    const L = Math.min(this.cl * q, W.maxG * g) * this.wingK;
    const D = (W.cd0 + W.k * this.cl * this.cl) * q * this.wingK + F.drag * rho * V * V * (1 - this.wingK);
    wv.x += (dx * L - ux * D) * dt;
    wv.y += (-g + dy * L - uy * D) * dt;
    wv.z += (dz * L - uz * D) * dt;
    const hs = len2(wv.x, wv.z);
    if (hs > 2) this.heading = Math.atan2(wv.x, wv.z);
    // stall: too slow → back to freefall
    if (V < W.stall && this.t > 1.5) {
      this.stallT += dt;
      if (this.stallT > W.stallS) {
        this.enter('freefall');
        this.flailT = 1.2;
        this.emit('stall');
        this.ctx.events.emit('toast', { text: '⚠ Stalled: freefall (W to dive for speed)', ms: 1600 });
      }
    } else this.stallT = 0;
    this.bodyYaw = dampAngle(this.bodyYaw, this.heading, 6, dt);
    const gamma = Math.atan2(wv.y, Math.max(0.1, hs));
    this.bodyPitch = approach(this.bodyPitch, -gamma * 0.8 - 0.06, dt * 3);
    this.bodyRoll = approach(this.bodyRoll, this.bank, dt * 4);
  }

  private canopy(dt: number, wp: THREE.Vector3, wv: THREE.Vector3, moveX: number, moveY: number, flareIn: boolean, g: number): void {
    const C = SKY.canopy;
    this.deployT += dt;
    const d = Math.min(1, this.deployT / Math.max(0.1, C.deployS));
    this.deploy = d;
    const turn = clamp(moveX, -1, 1) * d;
    this.heading -= turn * C.turnRate * DEG * dt;
    let fwd = C.fwd, sink = C.sink;
    if (moveY > 0.3) {
      fwd += (C.frontFwd - fwd) * moveY;
      sink += (C.frontSink - sink) * moveY;
    } else if (moveY < -0.3 || flareIn) {
      const k = Math.max(-moveY, flareIn ? 1 : 0);
      fwd += (C.brakeFwd - fwd) * k;
      sink += (C.brakeSink - sink) * k;
    }
    sink += Math.abs(turn) * C.turnSink;
    // flare near the ground (roofs included)
    this.aglRoof = this.clearanceBelow(wp, 30);
    if (flareIn && this.aglRoof < C.flareAgl && d >= 1) this.flare = Math.min(1, this.flare + dt * 2.5);
    else this.flare = Math.max(0, this.flare - dt * 1.2);
    if (this.flare > 0) {
      sink += (C.flareSink - sink) * this.flare;
      fwd += (2.5 - fwd) * this.flare;
    }
    const tx = Math.sin(this.heading) * fwd, tz = Math.cos(this.heading) * fwd;
    const packed = this.deployT < 0.25 * C.deployS;
    const rate = d < 1 ? (packed ? 0.25 : 3.4) : 2.2;
    let ax = (tx - wv.x) * rate, ay = (-sink - wv.y) * rate, az = (tz - wv.z) * rate;
    const am = len3(ax, ay, az);
    const cap = (packed ? 0.4 : C.snatchG) * g;
    if (am > cap) {
      ax *= cap / am;
      ay *= cap / am;
      az *= cap / am;
    }
    if (packed) ay -= g * 0.3; // the bag is still out: you keep falling
    wv.x += ax * dt;
    wv.y += ay * dt;
    wv.z += az * dt;
    if (!packed && !this.snatched) {
      // line stretch: the snatch (camera kick, rumble)
      this.snatched = true;
      this.w?.shake?.(0.9, 0.55);
      this.ctx.events.emit('vibrate', { pattern: [70, 30, 40] });
    }
    this.swing = approach(this.swing, clamp(moveX, -1, 1) * 0.5 * d, dt * 1.5);
    this.bodyYaw = this.heading;
  }

  /** Clearance below (ground, deck, roof, prop) within `max` m. */
  private clearanceBelow(wp: THREE.Vector3, max: number): number {
    const w = this.w;
    const ground = wp.y - (w?.surfaceY?.(wp.x, wp.z) ?? 0);
    if (VOID_HOOK.n > 0 && VOID_HOOK.insideLocal(wp.x, wp.z)) return ground; // T2 hook (T2-N16-b): the erased ground's colliders are no floor
    const r = (this.ray ??= new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: -1, z: 0 }));
    r.origin.x = wp.x;
    r.origin.y = wp.y + 0.2;
    r.origin.z = wp.z;
    r.dir.x = 0;
    r.dir.y = -1;
    r.dir.z = 0;
    try {
      const hit = this.ctx.physics.world.castRay(r, max, true, RAPIER.QueryFilterFlags.EXCLUDE_SENSORS, ROOF_GROUPS);
      if (hit) return Math.min(ground, hit.timeOfImpact - 0.2);
    } catch {
      /* physics busy */
    }
    return ground;
  }

  /** Wingsuit proximity: clearance from the terrain under you and beside you (walls), close passes. */
  private proximity(dt: number, wp: THREE.Vector3, wv: THREE.Vector3): void {
    const W = SKY.wingsuit;
    this.proxT -= dt;
    if (this.proxT > 0) return;
    this.proxT = 1 / 30;
    const w = this.w;
    if (!w?.surfaceY || this.speed < W.proxSpeed * 0.8) {
      this.prox = Math.max(0, this.prox - 0.1);
      this.endPass();
      return;
    }
    let c = wp.y - w.surfaceY(wp.x, wp.z);
    const hs = len2(wv.x, wv.z) || 1;
    const fx = wv.x / hs, fz = wv.z / hs;
    const rx = -fz, rz = fx;
    for (let i = 0; i < 4; i++) {
      const s = i < 2 ? 6 : 14;
      const side = i & 1 ? -1 : 1;
      const gy = w.surfaceY(wp.x + rx * s * side, wp.z + rz * s * side);
      if (gy > wp.y - 1) c = Math.min(c, s - 1.5);
    }
    this.clearance = c;
    const fast = this.speed > W.proxSpeed;
    this.prox = fast ? clamp(1 - c / W.proxRange, 0, 1) : Math.max(0, this.prox - 0.1);
    if (fast && c < W.passDist) {
      if (!this.inPass) {
        this.inPass = true;
        this.passMin = c;
        this.passSpeed = this.speed;
      } else {
        this.passMin = Math.min(this.passMin, c);
        this.passSpeed = Math.max(this.passSpeed, this.speed);
      }
    } else if (this.inPass && (c > W.passDist * 1.4 || !fast)) this.endPass();
  }

  private endPass(): void {
    if (!this.inPass) return;
    this.inPass = false;
    this.passes++;
    const d = Math.max(0, this.passMin);
    const w = this.w;
    this.ctx.events.emit('skydive.pass', { distance: d, speed: this.passSpeed, position: w?.worldPosition ?? _v.set(0, 0, 0) });
    if (d < this.bestPass) {
      this.bestPass = d;
      this.ctx.events.emit('toast', { text: `🔥 CLOSE PASS ${d.toFixed(1)} m · ${Math.round(this.passSpeed * 3.6)} km/h`, ms: 1500 });
    }
  }

  /** Human missile: a fast flyer into a car / building / prop / plane cracks it (D01) and ragdolls off it. */
  private missile(dt: number, wp: THREE.Vector3, wv: THREE.Vector3): boolean {
    const { ctx } = this;
    const V = this.speed;
    if (V < 1) return false;
    const r = (this.ray ??= new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: -1, z: 0 }));
    r.origin.x = wp.x;
    r.origin.y = wp.y + HIP;
    r.origin.z = wp.z;
    r.dir.x = wv.x / V;
    r.dir.y = wv.y / V;
    r.dir.z = wv.z / V;
    let hit: RAPIER_T.RayColliderHit | null = null;
    try {
      hit = ctx.physics.world.castRay(r, V * dt + 1.2, true, RAPIER.QueryFilterFlags.EXCLUDE_SENSORS, HIT_GROUPS);
    } catch {
      return false;
    }
    if (!hit) return false;
    const tag = ctx.physics.tagOf(hit.collider.handle);
    const kind = tag?.kind;
    if (kind === 'ground' || kind === 'road' || kind === 'water' || kind === 'npc') return false;
    const p = _c.set(r.origin.x + r.dir.x * hit.timeOfImpact, r.origin.y + r.dir.y * hit.timeOfImpact, r.origin.z + r.dir.z * hit.timeOfImpact);
    try {
      ctx.damage?.apply({ position: p.clone(), radius: 2.5, impulse: V * 90, kind: 'impact', source: 'skydive.missile', velocity: wv.clone(), legacyEvent: false });
    } catch {
      /* damage busy */
    }
    try {
      const rb = hit.collider.parent();
      if (rb && rb.isDynamic()) rb.applyImpulseAtPoint({ x: wv.x * 90, y: wv.y * 90, z: wv.z * 90 }, { x: p.x, y: p.y, z: p.z }, true);
    } catch {
      /* body gone */
    }
    ctx.fx.dust(p, 1.6, kind === 'building' ? 0xd9d2c5 : 0x9a948a);
    ctx.events.emit('npcHit', { position: p, speed: V });
    ctx.events.emit('vibrate', { pattern: [140, 40, 90] });
    ctx.game.slowMo(0.25, 1.1);
    this.w?.shake?.(1.15, 0.8);
    this.emit('missile');
    ctx.events.emit('toast', { text: `🎯 HUMAN MISSILE · ${Math.round(V * 3.6)} km/h`, ms: 2200 });
    const w = this.w;
    this.endJump(true);
    // you bounce up and over it
    if (w?.throwRagdoll) {
      wp.addScaledVector(r.dir, Math.max(0, hit.timeOfImpact - 0.6));
      w.throwRagdoll(wv.x * 0.4, Math.max(wv.y * 0.2, 0) + 5 + V * 0.12, wv.z * 0.4, 'fall');
    }
    return true;
  }

  land(impact: number, water: boolean, y: number): boolean {
    const { ctx } = this;
    const w = this.w;
    if (this.phase === 'off' || !w) return false;
    const wp = w.worldPosition!, wv = w.worldVelocity!;
    const total = wv.length();
    if (this.phase === 'canopy') {
      const soft = impact <= SKY.canopy.soft;
      this.emit('land');
      this.endJump(true);
      if (water) return false;
      wv.x *= 0.35;
      wv.z *= 0.35;
      if (!soft) {
        ctx.fx.dust(_v.set(wp.x, y, wp.z), 0.7, 0xcbb89a);
        w.shake?.(0.35, 0.3);
      }
      ctx.events.emit('toast', { text: soft ? `🪂 Stood it up! ${impact.toFixed(1)} m/s` : `🪂 Landed · ${impact.toFixed(1)} m/s (flare: S below 8 m)`, ms: 1800 });
      return true;
    }
    if (water || total <= 25) {
      this.endJump(true);
      return false;
    }
    // no chute: the splat (dust, shake, the ragdoll bounces and cartwheels, then gets up: invincible)
    wp.y = y + 0.05;
    const fell = Math.max(0, this.fallTop - y);
    ctx.fx.dust(_v.set(wp.x, y, wp.z), Math.min(3, 1 + total / 25), 0xcbb89a);
    w.shake?.(Math.min(1.3, total / 40), 0.7);
    ctx.events.emit('vibrate', { pattern: [160, 40, 90] });
    if (total > 40) ctx.game.slowMo(0.35, 0.8);
    this.emit('splat');
    this.endJump(true);
    if (!w.throwRagdoll?.(wv.x, wv.y, wv.z, 'fall')) return false;
    ctx.events.emit('toast', { text: `💥 SPLAT · ${Math.round(total * 3.6)} km/h${fell > 30 ? ` after ${Math.round(fell)} m` : ''} — still invincible`, ms: 2200 });
    return true;
  }

  pose(a: AvatarHandle, _dt: number): boolean {
    const w = this.w;
    if (this.phase === 'off' || !w) return false;
    const wp = w.worldPosition!;
    if (this.phase === 'canopy') {
      a.play('hover', 0.4);
      canopyPose(wp, this.heading, this.swing, this.deploy, this.deployT, SKY.canopy.lineLen, _c, _q, _s, _m);
    } else {
      let pitch = this.bodyPitch, roll = this.bodyRoll;
      if (this.flailT > 0) {
        a.play('flail', 0.2);
        const k = Math.min(1, this.flailT);
        pitch += Math.sin(this.exitT * 4.7) * 0.9 * k;
        roll += Math.cos(this.exitT * 3.9) * 0.7 * k;
      } else a.play('skydive', 0.35);
      bodyMatrix(wp, this.bodyYaw, pitch, roll, _m);
    }
    a.setMatrix(_m);
    return true;
  }

  camera(cam: THREE.PerspectiveCamera, _dt: number, fp: boolean): number {
    const w = this.w;
    if (this.phase === 'off' || !w) return 0;
    const wp = w.worldPosition!;
    const yaw = w.lookYaw ?? 0, pitch = w.lookPitch ?? 0;
    const cp = Math.cos(pitch);
    _dir.set(Math.sin(yaw) * cp, Math.sin(pitch), Math.cos(yaw) * cp);
    const C = SKY.camera;
    const sk = clamp((this.speed - 30) / 50, 0, 1);
    let fov: number;
    if (fp) {
      if (this.phase === 'canopy') _eye.set(wp.x, wp.y + 1.62, wp.z);
      else {
        bodyMatrix(wp, this.bodyYaw, this.bodyPitch, this.bodyRoll, _m2);
        _eye.set(0, HIP + 0.1, 0.8).applyMatrix4(_m2);
      }
      _tgt.copy(_eye).add(_dir);
      fov = (this.phase === 'canopy' ? 72 : 74 + sk * 10) + this.prox * 8;
    } else {
      let dist: number;
      if (this.phase === 'canopy') {
        _tgt.set(wp.x, wp.y + 3.3, wp.z);
        dist = C.canopy;
      } else {
        _tgt.set(wp.x, wp.y + HIP + 0.2, wp.z);
        dist = this.phase === 'wingsuit' ? C.wingsuit : C.freefall + 0.6 * this.diveK;
        if (this.docked && this.phase === 'freefall') dist *= 4.5; // T8-N09: docked = pull back to show the picture
      }
      _eye.copy(_tgt).addScaledVector(_dir, -dist);
      if (this.phase !== 'canopy') _eye.y += 0.9;
      fov =
        this.phase === 'wingsuit'
          ? C.fov + (C.fovWing - C.fov) * clamp((this.speed - 40) / 40, 0, 1) + this.prox * 4
          : this.phase === 'canopy'
            ? C.fov - 4
            : C.fov + 10 * sk;
    }
    const gy = (w.surfaceY?.(_eye.x, _eye.z) ?? -Infinity) + 0.5;
    if (_eye.y < gy) _eye.y = gy;
    // buffet: the air shakes you at speed and near the rock
    const b = sk * 0.035 + this.prox * 0.05 + (this.flailT > 0 ? 0.04 : 0);
    if (b > 0.001) {
      _eye.x += (Math.random() - 0.5) * b;
      _eye.y += (Math.random() - 0.5) * b;
      _eye.z += (Math.random() - 0.5) * b;
    }
    _m.lookAt(_eye, _tgt, UP);
    cam.quaternion.setFromRotationMatrix(_m);
    cam.position.copy(_eye);
    return fov;
  }

  // ───────────────────────────── phases ─────────────────────────────
  private enter(p: SkyPhase): void {
    this.phase = p;
    this.t = 0;
  }

  private emit(phase: 'exit' | 'wingsuit' | 'chute' | 'land' | 'splat' | 'cut' | 'stall' | 'missile' | 'plane'): void {
    const w = this.w;
    const pos = w?.worldPosition;
    if (!pos) return;
    this.ctx.events.emit('skydive.phase', { phase, position: pos, speed: this.speed, who: 'player' });
  }

  /** The canopy leaves the jumper: 0 = cut away (flutters off), 1 = collapses where you landed. */
  private releaseCanopy(kind: 0 | 1): void {
    if (this.slot < 0) return;
    const w = this.w;
    const wp = w?.worldPosition;
    if (!wp || this.loose.length >= 4) {
      this.kit?.free(this.slot);
      this.slot = -1;
      return;
    }
    const wv = w!.worldVelocity!;
    canopyPose(wp, this.heading, this.swing, this.deploy, this.deployT, SKY.canopy.lineLen, _c, _q, _s, _m);
    this.loose.push({
      slot: this.slot,
      pos: (kind === 0 ? _c : wp).clone(),
      vel: new THREE.Vector3(wv.x, kind === 0 ? wv.y + 4 : 0, wv.z),
      heading: this.heading,
      t: 0,
      kind,
      ground: wp.y,
    });
    this.slot = -1;
  }

  private endJump(landed: boolean): void {
    if (this.phase === 'off') return;
    this.releaseCanopy(landed ? 1 : 0);
    this.phase = 'off';
    this.touchDive = false;
    this.endPass();
    if (this.passes > 1 && this.bestPass < Infinity) {
      this.ctx.events.emit('toast', { text: `🏆 ${this.passes} close passes · best ${this.bestPass.toFixed(1)} m`, ms: 2400 });
    }
  }

  // ───────────────────────────── per frame ─────────────────────────────
  update(dt: number): void {
    this.clock += dt;
    const w = this.w;
    if (!w || !this.kit) return;
    if (w.fallHook !== this) w.fallHook = this;
    if (this.phase !== 'off' && (w.mode !== 'fall' || w.ragdolled)) this.endJump(w.mode === 'ground');
    const wp = w.worldPosition!, wv = w.worldVelocity!;
    // your canopy
    if (this.phase === 'canopy' && this.slot >= 0) {
      canopyPose(wp, this.heading, this.swing, this.deploy, this.deployT, SKY.canopy.lineLen, _c, _q, _s, _m);
      this.kit.set(this.slot, _c, _q, _s, this.deploy < 0.2 ? Math.max(0.1, this.deploy / 0.2) : 1);
    }
    // canopies cut away (flutter off) / collapsed after a landing
    for (let i = this.loose.length - 1; i >= 0; i--) {
      const l = this.loose[i];
      l.t += dt;
      if (l.kind === 0) {
        l.vel.y = approach(l.vel.y, -3.2, dt * 6);
        l.vel.x *= 1 - Math.min(1, dt * 0.6);
        l.vel.z *= 1 - Math.min(1, dt * 0.6);
        l.pos.addScaledVector(l.vel, dt);
        l.heading += dt * 0.9;
        const gy = w.surfaceY?.(l.pos.x, l.pos.z) ?? -Infinity;
        if (l.pos.y < gy + 0.4) l.pos.y = gy + 0.4;
        const k = Math.min(1, l.t / 1.5);
        _q.setFromAxisAngle(UP, l.heading);
        _q2.setFromAxisAngle(_v.set(Math.cos(l.heading), 0, -Math.sin(l.heading)), Math.sin(l.t * 2.3) * 0.9 + 0.6 * k);
        _q.premultiply(_q2);
        _s.set(1 - 0.45 * k + Math.sin(l.t * 9) * 0.06, 1 - 0.5 * k, 1 - 0.2 * k + Math.cos(l.t * 7) * 0.05);
        this.kit.set(l.slot, l.pos, _q, _s, 0.6);
        if (l.t > SKY.canopy.cutDespawnS) {
          this.kit.free(l.slot);
          this.loose.splice(i, 1);
        }
      } else {
        const k = Math.min(1, l.t / 2.2);
        const L = SKY.canopy.lineLen;
        _c.set(l.pos.x + Math.sin(l.heading) * (1 + 4 * k), l.ground + (L + 1.4) * (1 - k) * (1 - k) + 0.35, l.pos.z + Math.cos(l.heading) * (1 + 4 * k));
        _q.setFromAxisAngle(UP, l.heading);
        _q2.setFromAxisAngle(_v.set(Math.cos(l.heading), 0, -Math.sin(l.heading)), 1.25 * k);
        _q.premultiply(_q2);
        _s.set(1 - 0.25 * k, 1 - 0.8 * k, 1);
        this.kit.set(l.slot, _c, _q, _s, 1 - 0.85 * k);
        if (l.t > 9) {
          this.kit.free(l.slot);
          this.loose.splice(i, 1);
        }
      }
    }
    // the formation
    this.formation?.update(dt, wp, wv, this.phase === 'off' ? 0 : this.agl, this.phase === 'freefall');
    // the wingsuit's membranes
    const mem = this.membrane;
    if (mem) {
      const on = this.phase === 'wingsuit' && !(w.firstPerson && this.wingK >= 1);
      mem.visible = on;
      if (on) {
        bodyMatrix(wp, this.bodyYaw, this.bodyPitch, this.bodyRoll, _m);
        _m2.makeTranslation(0, HIP, 0);
        _m.multiply(_m2);
        _m2.makeScale(Math.max(0.05, this.wingK), 1, 1);
        mem.matrix.copy(_m).multiply(_m2);
        mem.matrixWorldNeedsUpdate = true;
      }
    }
    // speed lines (dive / wingsuit speeds, close to the rock)
    const sl = this.phase === 'off' || this.phase === 'canopy' ? 0 : Math.max(clamp((this.speed - 48) / 30, 0, 1) * 0.7, this.prox);
    this.streaks?.update(sl * (this.ctx.quality.current.particleScale ?? 1), wv, this.ctx.engine.camera.position);
    this.kit.sync();
    // altimeter chip (4 Hz)
    this.labelT -= dt;
    if (this.altChip && this.labelT <= 0 && this.phase !== 'off') {
      this.labelT = 0.25;
      const s = `${Math.max(0, Math.round(this.agl))} m · ${Math.round(this.speed * 3.6)} km/h${this.phase === 'wingsuit' ? ` · ${this.glide > 20 ? '∞' : this.glide.toFixed(1)}:1` : ''}`;
      if (s !== this.label) {
        this.label = s;
        this.altChip.setLabel(s);
      }
    }
  }

  /** Agent state (gca.json().features.skydive). */
  state(): Record<string, unknown> {
    const r = (v: number, d = 1) => Math.round(v * d) / d;
    return {
      phase: this.phase,
      agl: r(this.agl),
      speed: r(this.speed, 10),
      glide: this.phase === 'off' ? 0 : r(Math.min(99, this.glide), 10),
      passes: this.passes,
      bestPass: Number.isFinite(this.bestPass) ? r(this.bestPass, 10) : null,
      canopy: this.phase === 'canopy' ? r(this.deploy, 100) : null,
      formation: this.formationCount,
      canopies: this.kit?.inUse ?? 0,
    };
  }
}
