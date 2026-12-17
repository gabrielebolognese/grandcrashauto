import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { CONFIG } from '../../config';
import { G, RAPIER, groups } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import type { GameContext, HudButtonHandle } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { DestructibleHandle, DestructibleKind } from '../damage/types';
import { POWER_ACTION } from '../god/GodMenu';
import { playerBody } from '../god-strings/Ends';
import { TL } from './config';
import { PhoneTilt } from './orientation';
import { TiltSound } from './Sound';
import { Trackball } from './Trackball';
import { TiltZones, type ZoneInfo } from './Zones';

const DEG = Math.PI / 180;
const TAU = Math.PI * 2;

/** T2-N11 · public API (`ctx.features.tilt`). Angles in degrees; heading = compass (0 = north / −Z, 90 = east / +X). */
export interface TiltApi {
  /** The tilt of gravity now (0 = straight down, 180 = straight up) and its compass heading (the downhill way). */
  readonly angle: number;
  readonly heading: number;
  readonly targetAngle: number;
  readonly targetHeading: number;
  /** Ease toward this tilt (seconds = how long the move takes, default the spring's ~1.2 s). */
  set(angleDeg: number, headingDeg: number, o?: { seconds?: number; quiet?: boolean }): string;
  level(seconds?: number): string;
  snowGlobe(seconds?: number): string;
  /** A tilt zone (ABSOLUTE centre): inside the cylinder gravity points `angle` away from down, toward `heading`. */
  zone(ax: number, az: number, r?: number, angleDeg?: number, headingDeg?: number): string;
  clearZones(): string;
  readonly zones: readonly ZoneInfo[];
  /** The camera's horizon follows gravity. */
  horizon: boolean;
  /** Phones: tilt the phone to tilt the world (asks iOS for permission). */
  phone(on: boolean): Promise<string>;
  readonly phoneOn: boolean;
  /** The translucent touch trackball (bottom centre). */
  trackball(on: boolean): void;
  readonly trackballOn: boolean;
  /** Compass heading (deg) of the camera's forward / right. */
  cameraHeading(right?: boolean): number;
  json(): unknown;
}

const _v = new THREE.Vector3();
const _me = new THREE.Vector3();
const _p = new THREE.Vector3();
const _d = new THREE.Vector3();
const _t = { x: 0, y: 0, z: 0 };
const _lv = { x: 0, y: 0, z: 0 };
const _rot = { x: 0, y: 0, z: 0, w: 1 };
const _hits: DestructibleHandle[] = [];
const SOLID: readonly DestructibleKind[] = ['building', 'structure'];
const WAKE_CAP = 4096;
const TOPPLE_CAP = 256;
const FAST_CAP = 16;

/** Compass heading (rad) of a horizontal world direction. */
function compass(x: number, z: number): number {
  const h = Math.atan2(x, -z);
  return h < 0 ? h + TAU : h;
}

export class Tilt implements FeatureSystem, TiltApi {
  readonly name = 'tilt';
  // ── the tilt vector: |T| = angle (rad), direction = horizontal world direction gravity leans to ──
  private cx = 0;
  private cz = 0;
  private vx = 0;
  private vz = 0;
  private tx = 0;
  private tz = 0;
  /** Spring ω / rate cap of the move in progress (a `seconds` move or LEVEL eases slower). */
  private omega = TL.omega;
  private rate = TL.maxRate * DEG;
  private readonly gd = { x: 0, y: -1, z: 0 };
  // ── snow globe ──
  private globeT = -1;
  private globeS = 0;
  private globeX = 1;
  private globeZ = 0;
  private globeThud = false;
  // ── waking ──
  private readonly lastWake = new THREE.Vector3(0, -1, 0);
  private wakeT = 0;
  private scanT = 0;
  private readonly wakeH = new Float64Array(WAKE_CAP);
  private wakeHead = 0;
  private wakeTail = 0;
  private wakeNear = 0;
  private wakeFar = WAKE_CAP;
  private wakeR2 = 0;
  private scanWake = false;
  private steep = false;
  private ceilY = 0;
  private ceilChecks = 0;
  /** Bodies we damped (handle → their own damping): at the sky ceiling / far away. Restored in slices. */
  private readonly dampedCeil = new Map<number, number>();
  private readonly dampedFar = new Map<number, number>();
  private restoreCeil = false;
  private restoreFar = false;
  private sliding = 0;
  private slidingN = 0;
  private readonly fast = new Float32Array(FAST_CAP * 3);
  private fastN = 0;
  private readonly topH = new Float64Array(TOPPLE_CAP);
  private topN = 0;
  private readonly wakeColH = new Float64Array(64);
  private wakeColN = 0;
  private toppled = 0;
  private trafficWoken = 0;
  // ── people / towers ──
  private peopleT = 0;
  private people = 0;
  private towerHold = 0;
  private towerT = 0;
  private towers = 0;
  private readonly pushed = new Set<number>();
  // ── LEVEL after upside down: the rain ──
  private wasUp = false;
  private rainT = -1;
  // ── input ──
  private keyDown = false;
  private keyT = 0;
  private keyMoved = false;
  private mdx = 0;
  private mdy = 0;
  private padDown = false;
  private padLast = -1;
  private padGlobe = false;
  private blocked = false;
  private presetI = 0;
  private clock = 0;
  // ── parts ──
  private readonly zonesSys: TiltZones;
  private readonly sound: TiltSound;
  private readonly ball: Trackball;
  private readonly phoneTilt: PhoneTilt;
  private chip: HudButtonHandle | null = null;
  private chipDeg = -1;
  private readonly offs: (() => void)[] = [];
  private readonly isPhone: boolean;
  private readonly save: { data: { horizon: boolean }; update(fn: (d: { horizon: boolean }) => void): void } | null;
  private lastAngle = 0;

  constructor(readonly ctx: GameContext) {
    this.isPhone = ctx.quality.isMobile;
    this.zonesSys = new TiltZones(ctx);
    this.sound = new TiltSound(ctx);
    this.ball = new Trackball(
      (dx, dy) => this.nudgePx(dx, dy, 1.4),
      () => this.toast(this.level()),
    );
    this.phoneTilt = new PhoneTilt();
    let save: Tilt['save'] = null;
    try {
      save = ctx.save.feature('tilt', { horizon: true });
      TL.horizon = save.data.horizon !== false;
    } catch {
      save = null;
    }
    this.save = save;
    // Digit6 is the Hive's registered split key (while it is armed): ours is read raw (see onKey), never registered
    ctx.ui.addButton({
      id: 'tilt.level',
      slot: 'context',
      label: 'LEVEL',
      icon: '⚖',
      modes: 'all',
      priority: 24,
      touchOnly: true,
      visible: () => this.tilted(),
      onPress: () => this.toast(this.level()),
    });
    try {
      this.chip = ctx.ui.addButton({
        id: 'tilt.badge',
        slot: 'chip',
        label: '0°',
        icon: '⊾',
        modes: 'all',
        priority: 4,
        visible: () => this.tilted(),
        onPress: () => this.toast(this.level()),
      });
    } catch {
      this.chip = null;
    }
  }

  init(): void {
    const ev = this.ctx.events;
    this.offs.push(
      ev.on('originShift', (e) => this.shift(e.delta.x, e.delta.z)),
      ev.on('physicsBudget.cleanup', () => {
        this.dampedCeil.clear();
        this.dampedFar.clear();
        this.wakeHead = this.wakeTail = 0;
      }),
    );
    window.addEventListener('keydown', this.onKey, true);
    window.addEventListener('keyup', this.onKey, true);
    window.addEventListener('blur', this.onBlur);
    document.addEventListener('mousemove', this.onMouse);
    window.addEventListener('wheel', this.onWheel, { capture: true, passive: false });
  }

  // ─────────────────────────────── API ───────────────────────────────
  get angle(): number {
    return len2(this.cx, this.cz) / DEG;
  }

  get heading(): number {
    return len2(this.cx, this.cz) > 1e-5 ? compass(this.cx, this.cz) / DEG : 0;
  }

  get targetAngle(): number {
    return len2(this.tx, this.tz) / DEG;
  }

  get targetHeading(): number {
    return len2(this.tx, this.tz) > 1e-5 ? compass(this.tx, this.tz) / DEG : 0;
  }

  get horizon(): boolean {
    return TL.horizon;
  }

  set horizon(v: boolean) {
    TL.horizon = !!v;
    this.save?.update((d) => (d.horizon = !!v));
  }

  get zones(): readonly ZoneInfo[] {
    return this.zonesSys.info();
  }

  get phoneOn(): boolean {
    return this.phoneTilt.on;
  }

  get trackballOn(): boolean {
    return this.ball.on;
  }

  private tilted(): boolean {
    return this.angle > 1 || this.targetAngle > 1 || this.globeT >= 0;
  }

  set(angleDeg: number, headingDeg: number, o?: { seconds?: number; quiet?: boolean }): string {
    if (this.ctx.features.planetoid?.active && angleDeg > 0.5) return 'error: no tilting on a pocket planet (gravity points to its centre)';
    const a = Math.max(0, Math.min(180, angleDeg)) * DEG;
    const h = headingDeg * DEG;
    this.globeT = -1;
    this.tx = Math.sin(h) * a;
    this.tz = -Math.cos(h) * a;
    this.moveIn(o?.seconds);
    this.used();
    if (!o?.quiet) this.sound.creak(Math.min(1, a / Math.PI + 0.3));
    const deg = Math.round(a / DEG);
    if (deg === 0) return '⚖ level';
    return `⊾ tilting the world ${deg}° toward ${Math.round(((headingDeg % 360) + 360) % 360)}°${deg >= 150 ? ': everything loose falls into the sky' : deg >= 60 ? ': the city is a cliff' : deg >= 30 ? ': the traffic slides' : ''}`;
  }

  level(seconds?: number): string {
    const wasTilted = this.targetAngle > 1 || this.angle > 1;
    this.globeT = -1;
    this.tx = this.tz = 0;
    this.phoneTilt.calibrate(); // phone tilt on: the pose you hold now is level
    this.moveIn(seconds ?? TL.levelS);
    if (wasTilted) this.sound.thud();
    if (wasTilted) this.ctx.cameraRig.shake(0.35, 0.6);
    return wasTilted ? '⚖ level: gravity comes back down' : 'the world is level';
  }

  snowGlobe(seconds?: number): string {
    if (this.ctx.features.planetoid?.active) return 'error: no tilting on a pocket planet (gravity points to its centre)';
    const s = Number.isFinite(seconds) && seconds! > 0 ? seconds! : TL.globeS;
    // across the view: the city sloshes left ⇄ right (the roll reads best)
    const h = this.cameraHeading(true) * DEG;
    this.globeX = Math.sin(h);
    this.globeZ = -Math.cos(h);
    this.globeT = 0;
    this.globeS = s;
    this.globeThud = true;
    this.omega = TL.omega * 1.7;
    this.rate = TL.maxRate * DEG * 2.2;
    this.used();
    this.sound.creak(1);
    return `🌐 snow globe: ±${TL.globeDeg}° for ${s} s, then THUD`;
  }

  zone(ax: number, az: number, r = TL.zoneR, angleDeg = TL.zoneAngle, headingDeg = NaN): string {
    if (this.ctx.features.planetoid?.active) return 'error: no tilting on a pocket planet (gravity points to its centre)';
    const h = Number.isFinite(headingDeg) ? headingDeg : this.cameraHeading();
    this.used();
    return this.zonesSys.add(ax, az, Math.max(30, Math.min(400, r)), Math.max(0, Math.min(180, angleDeg)), h);
  }

  clearZones(): string {
    return this.zonesSys.clear();
  }

  async phone(on: boolean): Promise<string> {
    if (!on) {
      this.phoneTilt.disable();
      return '📱 phone tilt off';
    }
    const r = await this.phoneTilt.enable();
    if (r === 'ok') {
      this.used();
      return '📱 tilt your phone to tilt the world (this pose = level)';
    }
    return `error: ${r}`;
  }

  trackball(on: boolean): void {
    this.ball.show(on);
  }

  cameraHeading(right = false): number {
    const d = this.ctx.engine.camera.getWorldDirection(_v);
    d.y = 0;
    if (d.lengthSq() < 1e-6) d.set(0, 0, -1);
    d.normalize();
    const x = right ? -d.z : d.x;
    const z = right ? d.x : d.z;
    return compass(x, z) / DEG;
  }

  json(): unknown {
    return {
      angle: Math.round(this.angle * 10) / 10,
      heading: Math.round(this.heading),
      target: { angle: Math.round(this.targetAngle), heading: Math.round(this.targetHeading) },
      zones: this.zonesSys.info(),
      sliding: this.sliding,
      horizon: TL.horizon,
      phone: this.phoneTilt.on,
      snowGlobe: this.globeT >= 0,
      toppled: this.toppled,
      people: this.people,
      towers: this.towers,
      hanging: this.dampedCeil.size,
    };
  }

  toast(r: string): void {
    this.ctx.events.emit('toast', { text: r.startsWith('error: ') ? r.slice(7) : r, ms: 2000 });
  }

  /** The god power chord follows the power used last. */
  private used(): void {
    this.ctx.features.god?.usePower?.('tilt');
  }

  private moveIn(seconds: number | undefined): void {
    if (Number.isFinite(seconds) && seconds! > 0.05) {
      // critically damped: ~99 % after 4.6 / ω
      this.omega = 4.6 / seconds!;
      const dist = len2(this.tx - this.cx, this.tz - this.cz);
      this.rate = Math.max(TL.maxRate * DEG, (dist / seconds!) * 2.2);
    } else {
      this.omega = TL.omega;
      this.rate = TL.maxRate * DEG;
    }
  }

  /** Push the target by screen pixels (mouse / trackball): up = the world falls away from you, right = to the right. */
  private nudgePx(dx: number, dy: number, gain = 1): void {
    this.nudge(dx * TL.mouseDegPx * gain * DEG, -dy * TL.mouseDegPx * gain * DEG);
  }

  /** Push the target by (right, forward) radians relative to the camera. */
  private nudge(r: number, f: number): void {
    if (!r && !f) return;
    const d = this.ctx.engine.camera.getWorldDirection(_v);
    d.y = 0;
    if (d.lengthSq() < 1e-6) d.set(0, 0, -1);
    d.normalize();
    const fx = d.x, fz = d.z;
    // screen right = (−fz, 0, fx)
    this.tx += fx * f - fz * r;
    this.tz += fz * f + fx * r;
    const a = len2(this.tx, this.tz);
    if (a > Math.PI) {
      this.tx *= Math.PI / a;
      this.tz *= Math.PI / a;
    }
    this.globeT = -1;
    this.omega = TL.omega;
    this.rate = TL.maxRate * DEG;
    this.used();
  }

  // ─────────────────────────────── input ───────────────────────────────
  private readonly onKey = (e: KeyboardEvent): void => {
    if (e.code !== 'Digit6' && e.code !== 'Numpad6') return;
    if (e.type === 'keyup') {
      if (this.keyDown) this.release();
      return;
    }
    if (e.repeat || this.keyDown) return;
    const t = e.target as HTMLElement | null;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
    if (this.ctx.features.hivemind?.armed) return; // the Hive's split key while it is armed
    if (this.ctx.game.state !== 'driving' || !this.ctx.input.enabled) return;
    if (e.shiftKey) {
      this.toast(this.snowGlobe());
      return;
    }
    this.keyDown = true;
    this.keyT = 0;
    this.keyMoved = false;
    this.mdx = this.mdy = 0;
    this.block(true);
    this.used();
  };

  private readonly onBlur = (): void => {
    if (this.keyDown) this.release();
  };

  private release(): void {
    this.keyDown = false;
    this.block(false);
    if (!this.keyMoved && this.keyT < TL.tapS) this.toast(this.level());
    else if (this.keyMoved) this.toast(`⊾ ${Math.round(this.targetAngle)}° · the tilt stays (tap 6 = level)`);
  }

  private readonly onMouse = (e: MouseEvent): void => {
    if (!this.keyDown) return;
    this.mdx += e.movementX || 0;
    this.mdy += e.movementY || 0;
  };

  private readonly onWheel = (e: WheelEvent): void => {
    if (!this.keyDown) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    const P = TL.presets;
    if (!P.length) return;
    // from the preset nearest the current target
    const now = this.targetAngle;
    let best = 0;
    for (let i = 1; i < P.length; i++) if (Math.abs(P[i] - now) < Math.abs(P[best] - now)) best = i;
    this.presetI = Math.max(0, Math.min(P.length - 1, best + (e.deltaY < 0 ? 1 : -1)));
    const h = len2(this.tx, this.tz) > 1e-4 ? this.targetHeading : this.cameraHeading();
    this.toast(this.set(P[this.presetI], h));
    this.keyMoved = true;
  };

  private block(on: boolean): void {
    if (this.blocked === on) return;
    this.blocked = on;
    this.ctx.game.blockInput('tilt', on);
  }

  private input(realDt: number): void {
    const inp = this.ctx.input;
    if (this.keyDown) {
      this.keyT += realDt;
      if (this.mdx || this.mdy) {
        if (Math.abs(this.mdx) + Math.abs(this.mdy) > 2) this.keyMoved = true;
        this.nudgePx(this.mdx, this.mdy);
        this.mdx = this.mdy = 0;
      }
      const k = TL.keyRate * DEG * realDt;
      const f = (inp.isKeyDown('KeyW') || inp.isKeyDown('ArrowUp') ? 1 : 0) - (inp.isKeyDown('KeyS') || inp.isKeyDown('ArrowDown') ? 1 : 0);
      const r = (inp.isKeyDown('KeyD') || inp.isKeyDown('ArrowRight') ? 1 : 0) - (inp.isKeyDown('KeyA') || inp.isKeyDown('ArrowLeft') ? 1 : 0);
      if (f || r) {
        this.keyMoved = true;
        this.nudge(r * k, f * k);
      }
    }
    // pad: View + RB while tilt is the god power used last; left stick tilts, double-tap = level, + LT = snow globe
    const g = this.ctx.features.god;
    if (g && g.power === 'tilt' && (this.padDown || inp.held(POWER_ACTION))) this.pad(realDt);
    else if (this.padDown) this.padUp();
    // phone orientation (absolute: the phone's pose = the tilt, relative to the camera)
    const ph = this.phoneTilt;
    if (ph.on && ph.fresh && this.globeT < 0) {
      const dz = TL.phoneDead;
      const rx = Math.abs(ph.x) > dz ? ph.x - Math.sign(ph.x) * dz : 0;
      const fy = Math.abs(ph.y) > dz ? ph.y - Math.sign(ph.y) * dz : 0;
      const d = this.ctx.engine.camera.getWorldDirection(_v);
      d.y = 0;
      if (d.lengthSq() < 1e-6) d.set(0, 0, -1);
      d.normalize();
      const gk = TL.phoneGain * DEG;
      this.tx = (d.x * fy - d.z * rx) * gk;
      this.tz = (d.z * fy + d.x * rx) * gk;
      const a = len2(this.tx, this.tz);
      if (a > Math.PI) {
        this.tx *= Math.PI / a;
        this.tz *= Math.PI / a;
      }
    }
  }

  private pad(realDt: number): void {
    const gp = firstPad();
    const view = !!gp && !!gp.buttons[8]?.pressed;
    const rb = !!gp && !!gp.buttons[5]?.pressed;
    const lt = !!gp && (gp.buttons[6]?.value ?? 0) > 0.4;
    const held = view && rb;
    if (held && !this.padDown) {
      this.padDown = true;
      this.block(true);
      this.used();
      if (this.clock - this.padLast < 0.35) this.toast(this.level());
      this.padGlobe = false;
    }
    if (!held) {
      if (this.padDown) this.padUp();
      return;
    }
    if (lt && !this.padGlobe) {
      this.padGlobe = true;
      this.toast(this.snowGlobe());
    }
    if (!gp) return;
    let lx = gp.axes[0] ?? 0, ly = gp.axes[1] ?? 0;
    if (Math.abs(lx) < 0.18) lx = 0;
    if (Math.abs(ly) < 0.18) ly = 0;
    const k = TL.keyRate * 1.3 * DEG * realDt;
    if (lx || ly) this.nudge(lx * k, -ly * k);
  }

  private padUp(): void {
    this.padDown = false;
    this.padLast = this.clock;
    if (!this.keyDown) this.block(false);
  }

  // ─────────────────────────────── simulation ───────────────────────────────
  fixedUpdate(dt: number): void {
    // snow globe drives the target
    if (this.globeT >= 0) {
      this.globeT += dt;
      if (this.globeT >= this.globeS) {
        this.globeT = -1;
        this.tx = this.tz = 0;
        this.omega = TL.omega * 1.6;
        this.rate = TL.maxRate * DEG * 2;
      } else {
        const env = Math.min(1, this.globeT / 0.4);
        const s = Math.sin(TAU * TL.globeHz * this.globeT) * TL.globeDeg * DEG * env;
        this.tx = this.globeX * s;
        this.tz = this.globeZ * s;
      }
    }
    // critically damped spring on the tilt vector, rate-capped
    const w = this.omega;
    const ax = w * w * (this.tx - this.cx) - 2 * w * this.vx;
    const az = w * w * (this.tz - this.cz) - 2 * w * this.vz;
    this.vx += ax * dt;
    this.vz += az * dt;
    const sp = len2(this.vx, this.vz);
    if (sp > this.rate) {
      this.vx *= this.rate / sp;
      this.vz *= this.rate / sp;
    }
    this.cx += this.vx * dt;
    this.cz += this.vz * dt;
    // settled exactly (no endless micro-drift): snap
    if (len2(this.tx - this.cx, this.tz - this.cz) < 1e-5 && sp < 1e-4) {
      this.cx = this.tx;
      this.cz = this.tz;
      this.vx = this.vz = 0;
    }
    this.writeGravity();
    this.zonesSys.fixedUpdate(dt);
  }

  private writeGravity(): void {
    const a = len2(this.cx, this.cz);
    const gd = this.gd;
    if (a < 1e-6) {
      gd.x = 0;
      gd.y = -1;
      gd.z = 0;
    } else {
      const s = Math.sin(Math.min(Math.PI, a)) / a;
      gd.x = this.cx * s;
      gd.y = -Math.cos(Math.min(Math.PI, a));
      gd.z = this.cz * s;
    }
    const c = CONFIG.physics.gravityDir;
    if (c) {
      c.x = gd.x;
      c.y = gd.y;
      c.z = gd.z;
    } else (CONFIG.physics as { gravityDir: { x: number; y: number; z: number } }).gravityDir = { x: gd.x, y: gd.y, z: gd.z };
  }

  update(dt: number): void {
    const ctx = this.ctx;
    const realDt = ctx.engine.realDt;
    this.me(_me);
    const ang = this.angle;
    const rateDeg = Math.abs(ang - this.lastAngle) / Math.max(1e-3, dt);
    this.lastAngle = ang;
    // waking: on every 3° of change of the gravity direction, and now and then while tilted
    this.wakeT += dt;
    _v.set(this.gd.x, this.gd.y, this.gd.z);
    const moved = _v.angleTo(this.lastWake) > TL.wakeStepDeg * DEG;
    const tiltedNow = ang > 2 || this.zonesSys.count > 0;
    let wake = false;
    if (moved || (tiltedNow && this.wakeT >= TL.wakeEvery)) {
      this.lastWake.copy(_v);
      this.wakeT = 0;
      wake = true;
    }
    this.scanT += dt;
    if (wake || ((tiltedNow || this.dampedCeil.size > 0 || this.dampedFar.size > 0) && this.scanT >= 0.25)) {
      this.scanT = 0;
      this.scan(wake, ang);
      if (wake && ang >= Math.min(TL.parkedDeg, TL.propsDeg, TL.trafficDeg)) this.loosen(ang);
    }
    this.drainWake();
    if (this.restoreCeil) this.restoreCeil = this.restoreSlice(this.dampedCeil);
    if (this.restoreFar) this.restoreFar = this.restoreSlice(this.dampedFar);
    // people, towers
    if (ang >= TL.peopleDeg) this.tumblePeople(dt);
    else if (ang < 5) this.people = 0;
    this.towersTick(dt, ang);
    if (ang < 8) {
      this.toppled = 0;
      this.trafficWoken = 0;
    }
    // upside down → level = the debris rain in slow motion
    if (ang > TL.ceilingDeg - 20) this.wasUp = true;
    if (this.wasUp && ang < 60 && this.targetAngle < 30) {
      this.wasUp = false;
      this.rainT = TL.rainSlowS;
      ctx.game.holdTimeScale('tilt', TL.rainSlowMo);
      ctx.cameraRig.shake(0.5, 0.8);
      this.toast('🌧 Here it all comes');
      ctx.events.emit('bigMoment', { position: new THREE.Vector3(_me.x, _me.y + 120, _me.z), score: 2.4, kind: 'tilt.rain', radius: 200 });
    }
    if (this.rainT >= 0) {
      this.rainT -= realDt;
      if (this.rainT < 0) ctx.game.holdTimeScale('tilt', null);
    }
    // snow globe THUD: as the world settles level after a shake
    if (this.globeThud && this.globeT < 0 && ang < 3) {
      this.globeThud = false;
      this.thud();
    }
    this.zonesSys.update(dt, _me);
    this.sound.update(realDt, rateDeg, this.sliding, ang);
  }

  /** One pass over every body (4 Hz while tilted): sliding count, fast positions, the sky ceiling + far damping, and
   *  (wake = true) the sleeping ones within the wake radius into the wake ring, nearest third first. */
  private scan(wake: boolean, ang: number): void {
    const ctx = this.ctx;
    const world = ctx.physics.world;
    if (!world) return;
    const R = this.isPhone ? TL.wakeRPhone : TL.wakeR;
    this.wakeR2 = R * R;
    this.scanWake = wake;
    if (wake) {
      try {
        ctx.physicsBudget?.thawNear(_me.x, _me.y, _me.z, R, 400);
      } catch {
        /* optional */
      }
      this.wakeNear = 0;
      this.wakeFar = WAKE_CAP;
    }
    this.steep = ang > TL.ceilingDeg;
    let ground = _me.y;
    try {
      const gh = ctx.world.groundHeightAt(_me.x, _me.z);
      if (Number.isFinite(gh)) ground = gh;
    } catch {
      /* no ground */
    }
    this.ceilY = ground + (this.isPhone ? TL.skyCeilingPhone : TL.skyCeiling);
    this.ceilChecks = 0;
    this.slidingN = 0;
    this.fastN = 0;
    this.farOn = ang >= 60;
    world.bodies.forEach(this.visit);
    this.sliding = this.slidingN;
    // the avalanche gets filmed once per tilt (the director cuts to the thickest of it)
    if (this.slidingN >= 25 && this.fastN > 0 && !this.avalanche) {
      this.avalanche = true;
      let ax = 0, ay = 0, az = 0;
      for (let i = 0; i < this.fastN; i++) (ax += this.fast[i * 3]), (ay += this.fast[i * 3 + 1]), (az += this.fast[i * 3 + 2]);
      const k = 1 / this.fastN;
      this.ctx.events.emit('bigMoment', { position: new THREE.Vector3(ax * k, ay * k, az * k), score: 1.8, kind: 'tilt.avalanche', radius: 60 });
    } else if (ang < 8) this.avalanche = false;
    if (wake) {
      // compact: near ones [0, wakeNear), far ones [wakeFar, CAP) → one ring [head, tail)
      let n = this.wakeNear;
      for (let i = this.wakeFar; i < WAKE_CAP; i++) this.wakeH[n++] = this.wakeH[i];
      this.wakeHead = 0;
      this.wakeTail = n;
    }
    // the ceiling released (tilt back under it) / not steep any more: give the damping back in slices
    if (!this.steep && this.dampedCeil.size) this.restoreCeil = true;
    if (!this.farOn && this.dampedFar.size) this.restoreFar = true;
  }

  private farOn = false;
  private avalanche = false;

  private readonly visit = (b: RAPIER_T.RigidBody): void => {
    if (!b.isDynamic()) return;
    const t = b.translation(_t);
    const dx = t.x - _me.x, dz = t.z - _me.z;
    const d2 = dx * dx + dz * dz;
    const sleeping = b.isSleeping();
    if (sleeping) {
      if (this.scanWake && d2 < this.wakeR2 && this.wakeNear < this.wakeFar) {
        if (d2 < this.wakeR2 * 0.11) this.wakeH[this.wakeNear++] = b.handle;
        else this.wakeH[--this.wakeFar] = b.handle;
      }
      return;
    }
    const v = b.linvel(_lv);
    const sp2 = v.x * v.x + v.y * v.y + v.z * v.z;
    if (sp2 > 9 && d2 < this.wakeR2) {
      this.slidingN++;
      if (this.fastN < FAST_CAP && sp2 < 400) {
        const k = this.fastN++ * 3;
        this.fast[k] = t.x;
        this.fast[k + 1] = t.y;
        this.fast[k + 2] = t.z;
      }
    }
    if (this.steep || this.farOn) {
      const h = b.handle;
      if (this.dampedCeil.has(h)) return;
      if (this.steep && t.y > this.ceilY - 40 && this.ceilChecks < TL.ceilingPerPass && !this.restoreCeil) {
        this.ceilChecks++;
        this.dampedCeil.set(h, this.dampedFar.get(h) ?? b.linearDamping());
        this.dampedFar.delete(h);
        b.setLinearDamping(TL.ceilingDamp);
        // the hanging field glitters: every piece turns slowly as it stops
        _lv.x = (Math.random() - 0.5) * 1.2;
        _lv.y = (Math.random() - 0.5) * 1.2;
        _lv.z = (Math.random() - 0.5) * 1.2;
        b.setAngvel(_lv, true);
      } else if (this.farOn && !this.restoreFar && d2 > TL.farFallM * TL.farFallM && !this.dampedFar.has(h)) {
        this.dampedFar.set(h, b.linearDamping());
        b.setLinearDamping(TL.farDamp);
      }
    }
  };

  private drainWake(): void {
    if (this.wakeHead >= this.wakeTail) return;
    const world = this.ctx.physics.world;
    let n = 0;
    while (this.wakeHead < this.wakeTail && n < TL.wakePerFrame) {
      const b = world.getRigidBody(this.wakeH[this.wakeHead++]);
      if (!b || !b.isDynamic() || !b.isSleeping()) continue;
      b.wakeUp();
      n++;
    }
  }

  /** Gives up to 200 bodies their own damping back; true = more to do. */
  private restoreSlice(m: Map<number, number>): boolean {
    const world = this.ctx.physics.world;
    let n = 0;
    for (const [h, d] of m) {
      const b = world.getRigidBody(h);
      if (b) b.setLinearDamping(d);
      m.delete(h);
      if (++n >= 200) return m.size > 0;
    }
    return false;
  }

  /** Static props snap loose (parked cars from parkedDeg, lamps / signs from propsDeg), traffic turns physical. */
  private loosen(ang: number): void {
    const ctx = this.ctx;
    const world = ctx.physics.world;
    if (!world) return;
    this.topN = 0;
    this.wakeColN = 0;
    this.qAng = ang;
    _p.copy(_me);
    try {
      world.intersectionsWithShape(_p, _rot, this.ball2(TL.toppleR), this.onLoose, undefined, groups(G.ALL, G.PROP | G.PARKED));
    } catch {
      return;
    }
    // act after the query (never mutate a body inside it)
    const hx = this.gd.x, hz = this.gd.z;
    const hl = len2(hx, hz);
    _d.set(hl > 1e-4 ? hx / hl : 0, 0, hl > 1e-4 ? hz / hl : 1);
    const props = ctx.props;
    for (let k = 0; k < this.topN; k++) {
      const tag = ctx.physics.tagOf(this.topH[k]);
      if (!tag || typeof tag.id !== 'number') continue;
      try {
        if (props.topple?.(tag.id, _d, 0.6 + Math.random() * 0.6)) this.toppled++;
      } catch {
        /* props off */
      }
    }
    const traffic = ctx.features.traffic;
    if (traffic && ang >= TL.trafficDeg) {
      for (let k = 0; k < this.wakeColN && this.trafficWoken < TL.trafficMax * 8; k++) if (traffic.wake(this.wakeColH[k])) this.trafficWoken++;
    }
  }

  private qAng = 0;
  private readonly balls = new Map<number, RAPIER_T.Ball>();
  private ball2(r: number): RAPIER_T.Ball {
    const k = Math.round(r / 10) * 10;
    let b = this.balls.get(k);
    if (!b) this.balls.set(k, (b = new RAPIER.Ball(k)));
    return b;
  }

  private readonly onLoose = (col: RAPIER_T.Collider): boolean => {
    const b = col.parent();
    if (!b) return true;
    if (b.isFixed()) {
      if (this.topN >= TL.toppleMax || this.topN >= TOPPLE_CAP) return true;
      const tag = this.ctx.physics.tagOf(col.handle);
      if (!tag) return true;
      const need = tag.kind === 'parkedCar' ? TL.parkedDeg : tag.kind === 'staticProp' ? TL.propsDeg : 999;
      if (this.qAng >= need) this.topH[this.topN++] = col.handle;
    } else if (b.isKinematic() && this.wakeColN < Math.min(this.wakeColH.length, TL.trafficMax)) this.wakeColH[this.wakeColN++] = col.handle;
    return true;
  };

  /** Pedestrians within peopleR become ragdolls: knocked from a point uphill of you, so they start downhill. */
  private tumblePeople(dt: number): void {
    const npcs = this.ctx.npcs as { knockNearest?: (c: THREE.Vector3, n: number, s: number) => number };
    if (typeof npcs.knockNearest !== 'function') return;
    const q = this.ctx.quality;
    const cap = this.isPhone ? TL.peopleCapPhone : q.level === 'high' ? TL.peopleCapHigh : TL.peopleCap;
    if (this.people >= cap) return;
    this.peopleT += dt;
    if (this.peopleT < 0.25) return;
    const n = Math.min(cap - this.people, Math.max(1, Math.round(TL.peopleRate * this.peopleT)));
    this.peopleT = 0;
    const hl = len2(this.gd.x, this.gd.z) || 1;
    _p.set(_me.x - (this.gd.x / hl) * 40, _me.y, _me.z - (this.gd.z / hl) * 40);
    try {
      this.people += npcs.knockNearest(_p, n, 2) || 0;
    } catch {
      /* npcs off */
    }
  }

  /** Held steep for towerHoldS: the towers on your downhill side go over, nearest first, one every towerEvery s. */
  private towersTick(dt: number, ang: number): void {
    if (ang < TL.towerDeg || ang > 135) {
      this.towerHold = 0;
      if (ang < 15) {
        this.towers = 0;
        this.pushed.clear();
      }
      return;
    }
    this.towerHold += dt;
    if (this.towerHold < TL.towerHoldS || this.towers >= TL.towerMax) return;
    this.towerT -= dt;
    if (this.towerT > 0) return;
    this.towerT = TL.towerEvery;
    const D = this.ctx.damage;
    if (!D) return;
    let cnt = 0;
    try {
      cnt = D.query(_me, TL.towerR, _hits, SOLID);
    } catch {
      return;
    }
    const hl = len2(this.gd.x, this.gd.z) || 1;
    const ux = this.gd.x / hl, uz = this.gd.z / hl;
    let best: DestructibleHandle | null = null;
    let bestD = Infinity;
    for (let k = 0; k < cnt; k++) {
      const h = _hits[k];
      if (h.dead || this.pushed.has(h.id)) continue;
      const c = h.spec.center;
      const dx = c.x - _me.x, dz = c.z - _me.z;
      if (dx * ux + dz * uz < -10) continue; // uphill of you
      const d = dx * dx + dz * dz;
      if (d < bestD) {
        bestD = d;
        best = h;
      }
    }
    _hits.length = 0;
    if (!best) return;
    this.pushed.add(best.id);
    this.towers++;
    this.pushTower(best, ux, uz);
    const c = best.spec.center;
    this.ctx.events.emit('bigMoment', { position: new THREE.Vector3(c.x, c.y, c.z), score: 2, kind: 'tilt.tower', radius: best.spec.radius ?? 30 });
    if (this.towers === 1) this.toast('🏢 The towers on the low side are going over');
  }

  private pushTower(h: DestructibleHandle, ux: number, uz: number): void {
    const ctx = this.ctx;
    const dir = _d.set(ux, 0, uz);
    const own = h.spec.owner as { topple?: (d: THREE.Vector3, o?: { segment?: number }) => void } | undefined;
    if (own && typeof own.topple === 'function') {
      try {
        own.topple(dir.clone(), { segment: 0 });
        return;
      } catch (err) {
        reportError('[tilt] topple', err);
      }
    }
    const c = h.spec.center;
    if (h.spec.kind === 'building') {
      const cd = ctx.cityDamage as unknown as { lots?: () => { id: number; set: { name: string }; ax: number; az: number; w: number; d: number; ruined: boolean; handle: unknown }[] } | undefined;
      const lots = typeof cd?.lots === 'function' ? cd.lots() : null;
      if (lots && ctx.commands.has('collapse')) {
        const o = ctx.origin.offset;
        for (const l of lots) {
          if (l.ruined) continue;
          if (l.handle !== h && len2(l.ax - (c.x + o.x), l.az - (c.z + o.z)) > Math.max(l.w, l.d) * 0.75 + 6) continue;
          const deg = Math.round(compass(ux, uz) / DEG);
          const res = ctx.commands.exec(`collapse topple ${l.id} set ${l.set.name} dir ${deg}`);
          if (!res.startsWith('error')) return;
          break;
        }
      }
    }
    // D01: a heavy shove 2/3 up the uphill face
    const height = h.spec.height ?? (h.spec.half ? h.spec.half.y * 2 : (h.spec.radius ?? 20) * 1.5);
    const half = h.spec.half ? Math.max(h.spec.half.x, h.spec.half.z) : (h.spec.radius ?? 10);
    _p.set(c.x - ux * half, c.y - (h.spec.half ? h.spec.half.y : 0) + height * 0.66, c.z - uz * half);
    try {
      ctx.damage?.apply({ position: _p.clone(), radius: Math.max(8, half), impulse: 900, kind: 'impact', dir: dir.clone(), source: 'tilt.tower', legacyEvent: true });
    } catch (err) {
      reportError('[tilt] tower push', err);
    }
  }

  /** Snow globe THUD: shake, a slam, dust round the piles that were sliding. */
  private thud(): void {
    const ctx = this.ctx;
    ctx.cameraRig.shake(0.8, 0.9);
    this.sound.thud();
    const fx = ctx.fx;
    for (let i = 0; i < this.fastN; i++) {
      _p.set(this.fast[i * 3], this.fast[i * 3 + 1], this.fast[i * 3 + 2]);
      try {
        fx.dust(_p, 1.4, 0xd8c8a8);
      } catch {
        return;
      }
    }
    _p.copy(_me);
    try {
      fx.dust(_p, 1.2, 0xd8c8a8);
    } catch {
      /* fx off */
    }
  }

  uiUpdate(realDt: number): void {
    this.clock += realDt;
    if (this.ctx.game.state === 'driving') this.input(realDt);
    else if (this.keyDown) this.release();
    // the horizon (the rig composes the roll last in lateUpdate; the director calls it too, once per frame)
    const rig = this.ctx.cameraRig;
    const on = TL.horizon && this.angle > 0.3;
    rig.setTilt?.(this.gd.x, this.gd.y, this.gd.z, on, TL.rollEase);
    rig.lateUpdate?.();
    // chip label (only on a whole-degree change)
    const c = this.chip;
    if (c) {
      const d = Math.round(this.angle);
      if (d !== this.chipDeg) {
        this.chipDeg = d;
        c.setLabel(`${d}°`);
      }
    }
    if (this.ball.on) {
      // the highlight: the current tilt relative to the camera (right, away), 1 = 90°
      const d = this.ctx.engine.camera.getWorldDirection(_v);
      d.y = 0;
      if (d.lengthSq() < 1e-6) d.set(0, 0, -1);
      d.normalize();
      const k = 1 / (Math.PI / 2);
      const f = (this.cx * d.x + this.cz * d.z) * k, r = (-this.cx * d.z + this.cz * d.x) * k;
      this.ball.update(true, Math.max(-1, Math.min(1, r)), Math.max(-1, Math.min(1, f)));
    }
  }

  private shift(dx: number, dz: number): void {
    this.zonesSys.shift(dx, dz);
    for (let i = 0; i < this.fastN; i++) {
      this.fast[i * 3] -= dx;
      this.fast[i * 3 + 2] -= dz;
    }
  }

  me(out: THREE.Vector3): THREE.Vector3 {
    const b = playerBody(this.ctx);
    if (b) {
      const t = b.translation(_t);
      return out.set(t.x, t.y, t.z);
    }
    return this.ctx.engine.camera.getWorldPosition(out);
  }

  dispose(): void {
    for (const f of this.offs) f();
    this.offs.length = 0;
    window.removeEventListener('keydown', this.onKey, true);
    window.removeEventListener('keyup', this.onKey, true);
    window.removeEventListener('blur', this.onBlur);
    document.removeEventListener('mousemove', this.onMouse);
    window.removeEventListener('wheel', this.onWheel, { capture: true });
    this.block(false);
    // the world stands up again
    this.cx = this.cz = this.tx = this.tz = this.vx = this.vz = 0;
    this.writeGravity();
    const world = this.ctx.physics.world;
    if (world) {
      for (const [h, d] of this.dampedCeil) world.getRigidBody(h)?.setLinearDamping(d);
      for (const [h, d] of this.dampedFar) world.getRigidBody(h)?.setLinearDamping(d);
    }
    this.dampedCeil.clear();
    this.dampedFar.clear();
    if (this.rainT >= 0) this.ctx.game.holdTimeScale('tilt', null);
    this.ctx.cameraRig.setTilt?.(0, -1, 0, false);
    this.zonesSys.dispose();
    this.sound.dispose();
    this.ball.dispose();
    this.phoneTilt.disable();
    this.chip?.remove();
    this.chip = null;
  }
}

function len2(x: number, z: number): number {
  return Math.sqrt(x * x + z * z);
}

function firstPad(): Gamepad | null {
  const nav = navigator as Navigator & { getGamepads?: () => (Gamepad | null)[] };
  if (typeof nav.getGamepads !== 'function') return null;
  const list = nav.getGamepads();
  for (let i = 0; i < list.length; i++) {
    const g = list[i];
    if (g && g.connected) return g;
  }
  return null;
}

