import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import { G, RAPIER, groups } from '../../core/Physics';
import { warmMaterials } from '../../core/warm';
import type { GameContext, HudButtonHandle, ModeCardData } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { len2, len3 } from '../../core/math';
import { HIP } from '../hero/Controller';
import { KI } from '../hero/HeroFx';
import { HeroSystem } from '../hero/HeroSystem';
import type { HeroActionId, HeroCameraFn, HeroPower } from '../hero/types';
import { Cracks } from '../hero-forms/Cracks';
import { addRadialPetal } from '../hero-forms/Radial';
import { Rocks } from '../hero-forms/Rocks';
import { ATLAS } from './config';
import { AtlasGale } from './Gale';
import { AtlasGrab } from './Grab';
import { AtlasVisuals } from './visuals';
import { AtlasWrestle } from './Wrestle';

export type AtlasPhase = 'idle' | 'growing' | 'giant' | 'shrinking';
export type AtlasCam = 'chase' | 'worm';

const NAME = 'heroAtlas';
const DEG = Math.PI / 180;
const AMBER = 0xffb85a;
const AMBER_KI = [1, 0.78, 0.42] as const;
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _p = new THREE.Vector3();
const _f = new THREE.Vector3();
const _r = new THREE.Vector3();
const _c = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const UPV = new THREE.Vector3(0, 1, 0);
const _ray = new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });
const RAY_G = groups(G.PLAYER, G.WORLD);

const clamp = (x: number, a: number, b: number) => (x < a ? a : x > b ? b : x);
const smooth = (x: number) => {
  const t = clamp(x, 0, 1);
  return t * t * (3 - 2 * t);
};
/** ease-out-back with an overshoot fraction (0.015 = 1.5 % past the end). */
function easeOutBack(x: number, over: number): number {
  const t = clamp(x, 0, 1);
  // c1 picked so the peak overshoot is ~`over` (c1 1.70158 ≈ 10 %): scale linearly
  const c1 = 1.70158 * (over / 0.1);
  const c3 = c1 + 1;
  return 1 + c3 * Math.pow(t - 1, 3) + c1 * Math.pow(t - 1, 2);
}

/**
 * T8-N01 · ATLAS FORM: Kestrel grows to 80 m. A HeroPower (priority 25: above H04's 20, it sees FIRE / E / Q / V /
 * the form keys first while he is giant) plus the feature system (slot postCamera, after the hero and his forms).
 * While giant the hero is `external`: this controller walks him in giant units (walk 9 / run 25 m/s, 40 m hops,
 * flight ≤ 120 m/s) and writes `setPose` every fixed step; the body is the same C01 character at scale 45
 * (`hero.setScale`), its clip picked here (`body.gaitClip`). Every planted foot is a small earthquake (Steps below).
 */
export class AtlasSystem implements FeatureSystem {
  readonly name = NAME;
  phase: AtlasPhase = 'idle';
  /** Real seconds in the phase. */
  t = 0;
  /** Current body scale (1 → ATLAS.scale). */
  k = 1;
  /** Ki 0..100 (drains while giant; 0 = shrink). */
  ki = 100;
  cam: AtlasCam = 'chase';
  readonly grab: AtlasGrab;
  readonly wrestle: AtlasWrestle;
  readonly gale: AtlasGale;
  readonly vis = new AtlasVisuals();
  private readonly cracks = new Cracks();
  private readonly rocks: Rocks;
  stats = { grows: 0, shrinks: 0, steps: 0, punches: 0, stomps: 0, blinks: 0, throws: 0, suplexes: 0, gales: 0 };
  /** Last report line (status). */
  last = '';

  // ── giant controller ──
  readonly pos = new THREE.Vector3();
  readonly vel = new THREE.Vector3();
  private grounded = true;
  flying = false;
  private bodyYaw = 0;
  private upHeld = 0;
  private upPrev = false;
  private stepT = 0;
  private foot = 0;
  private wasRunning = false;
  /** a stomp / dive in progress: the landing is a stomp */
  private stomping = false;
  /** the anchor (feet, LOCAL) the transformation stands on */
  private readonly anchor = new THREE.Vector3();
  private floorY = 0;
  // ── punch ──
  private punchCd = 0;
  private punchN = 0;
  private punchT = -1;
  private readonly punchAt = new THREE.Vector3();
  private readonly punchDir = new THREE.Vector3();
  private punchKaiju = false;
  // ── camera ──
  private readonly camPos = new THREE.Vector3();
  private readonly camLook = new THREE.Vector3();
  private camSnap = true;
  private trauma = 0;
  private camT = 0;
  private fovKick = 0;
  // ── misc ──
  private pendingGrow: 'cine' | 'instant' | null = null;
  private pendingT = 0;
  private shrinkToBase = false;
  private drainedT = -1;
  private slowOn = false;
  private cineOn = false;
  private extOn = false;
  private removePower: (() => void) | null = null;
  private offs: (() => void)[] = [];
  private btns: HudButtonHandle[] = [];
  private galeHeld = false;
  private d5Prev = true;
  private padUpT = 0;
  private wasActive = false;

  readonly power: HeroPower = {
    id: NAME,
    priority: 25,
    fixedUpdate: (dt) => this.fixedStep(dt),
    onAction: (a, ph) => this.onAction(a, ph),
    onReset: () => this.onReset(),
    command: (args, raw) => this.command(args, raw),
    status: (out) => {
      out.atlas = this.phase === 'idle' ? null : { phase: this.phase, scale: +this.k.toFixed(2), ki: Math.round(this.ki) };
    },
  };

  constructor(readonly ctx: GameContext) {
    this.rocks = new Rocks(ctx);
    this.grab = new AtlasGrab(ctx, this);
    this.wrestle = new AtlasWrestle(ctx, this);
    this.gale = new AtlasGale(ctx, this);
    this.registerInput();
    // H04's phone radial: a 7th petal ATLAS (grow / shrink)
    addRadialPetal({ id: 'atlas', label: 'ATLAS', icon: '⛰', color: '#ffb85a', pick: () => this.toggle('cine') });
  }

  hero(): HeroSystem | null {
    const h = this.ctx.features.hero;
    return h instanceof HeroSystem ? h : null;
  }

  get giant(): boolean {
    return this.phase === 'giant';
  }
  /** Growing, giant or shrinking: the Atlas controller owns his movement. */
  get busy(): boolean {
    return this.phase !== 'idle';
  }

  // ───────────────────────────── lifecycle ─────────────────────────────
  init(): void {
    const ctx = this.ctx;
    const scene = ctx.engine.scene;
    this.cracks.mesh.userData.owner = NAME;
    this.rocks.mesh.userData.owner = NAME;
    scene.add(this.cracks.mesh, this.rocks.mesh, this.vis.column, this.vis.wisps);
    try {
      warmMaterials(ctx, [
        { material: this.vis.colMat, geometry: this.vis.column.geometry },
        { material: this.vis.wispMat, geometry: this.vis.wisps.geometry },
      ]);
    } catch (err) {
      reportError('[heroAtlas] warm-up failed', err);
    }
    this.offs.push(
      ctx.events.on('originShift', ({ delta }) => this.shift(delta.x, delta.z)),
      ctx.events.on('stateChanged', ({ to }) => {
        if (to !== 'driving' && to !== 'paused') this.endAll(true);
      }),
    );
    this.attach();
  }

  private attach(): void {
    const h = this.hero();
    if (!h || this.removePower) return;
    this.removePower = h.addPower(this.power);
    h.camCycleFirst = () => {
      if (!this.giant) return false;
      this.cam = this.cam === 'chase' ? 'worm' : 'chase';
      this.camSnap = true;
      this.toast(this.cam === 'worm' ? '🎥 worm\'s-eye' : '🎥 giant chase');
      return true;
    };
    h.hud.cardOverride = this.cardFn;
  }

  dispose(): void {
    this.endAll(true);
    for (const f of this.offs) f();
    this.offs = [];
    for (const b of this.btns) b.remove();
    this.btns = [];
    const h = this.hero();
    if (h) {
      h.camCycleFirst = null;
      if (h.hud.cardOverride === this.cardFn) h.hud.cardOverride = null;
    }
    const rp = this.removePower;
    this.removePower = null;
    rp?.();
    this.grab.dispose();
    this.wrestle.dispose();
    this.gale.dispose();
    this.cracks.dispose();
    this.rocks.dispose();
    this.vis.dispose();
  }

  private shift(dx: number, dz: number): void {
    this.pos.x -= dx;
    this.pos.z -= dz;
    this.anchor.x -= dx;
    this.anchor.z -= dz;
    this.camPos.x -= dx;
    this.camPos.z -= dz;
    this.camLook.x -= dx;
    this.camLook.z -= dz;
    this.punchAt.x -= dx;
    this.punchAt.z -= dz;
    this.rocks.shift(dx, dz);
    this.grab.shift(dx, dz);
    this.wrestle.shift(dx, dz);
  }

  // ───────────────────────────── input ─────────────────────────────
  private registerInput(): void {
    const { input, ui } = this.ctx;
    const H = ['hero'] as const;
    // 5 is the spec's key, but X01's hive-mind weapon owns Digit5 in every mode (its `when` = armed) → the registered key
    // is H; Digit5 / Numpad5 are read raw in uiUpdate while the hive weapon is not in hand
    input.registerAction('heroAtlas.toggle', { label: 'Atlas form: grow to 80 m / shrink back (also 5)', keys: ['KeyH'], modes: H });
    input.registerAction('heroAtlas.gale', { label: 'Atlas form: gale breath (hold)', keys: ['KeyB'], modes: H, kind: 'hold', when: () => this.giant });
    const b = ui.addButton({
      id: 'heroAtlas.gale', slot: 'r5', label: 'GALE', icon: '🌬️', modes: H, touchOnly: true, priority: 5,
      visible: () => this.giant,
      onHold: (d) => (this.galeHeld = d),
      active: () => this.gale.on,
    });
    if (b) this.btns.push(b);
  }

  private readonly cardFn = (): ModeCardData | null => {
    if (this.phase === 'idle') return null;
    const c = this.card;
    const h = Math.round(1.8 * this.k * 1.08);
    const ki = Math.round(this.ki);
    if (h !== this.cardH || ki !== this.cardKi || this.phase !== this.cardPh) {
      this.cardH = h;
      this.cardKi = ki;
      this.cardPh = this.phase;
      c.big = `${h}`;
      c.line = this.phase === 'growing' ? 'ATLAS · RISING' : this.phase === 'shrinking' ? 'ATLAS · FADING' : `ATLAS · KI ${ki} %${this.wrestle.locked ? ' · GRAPPLE' : ''}`;
    }
    c.meter = this.wrestle.locked ? this.wrestle.tug / 100 : this.ki / 100;
    return c;
  };
  private readonly card: ModeCardData = { big: '2', unit: 'M TALL', line: 'ATLAS', meter: 1 };
  private cardH = -1;
  private cardKi = -1;
  private cardPh = '';

  // ───────────────────────────── power actions ─────────────────────────────
  private onAction(a: HeroActionId, ph: 'press' | 'release'): boolean {
    if (this.phase === 'growing' || this.phase === 'shrinking') return true; // the transformation swallows everything
    if (this.phase === 'idle') {
      // pad / phone POWER cycle: past Violet comes ATLAS
      if (a === 'formNext' && ph === 'press' && this.hero()?.state.form === 'violet') {
        this.toggle('cine');
        return true;
      }
      return false;
    }
    // giant
    if (ph === 'release') return a === 'fire' || a === 'blast';
    switch (a) {
      case 'fire':
      case 'blast':
        if (this.wrestle.locked) {
          this.wrestle.tap();
          return true;
        }
        if (this.grab.holding) {
          this.grab.throwNow(null);
          return true;
        }
        this.punch();
        return true;
      case 'grab':
        this.grabOrWrestle();
        return true;
      case 'slam':
        this.stomp();
        return true;
      case 'blink':
        this.blink();
        return true;
      case 'dash':
        return true;
      case 'formNext':
        this.shrinkToBase = this.hero()?.state.form === 'violet';
        this.shrink(false);
        return true;
      case 'form1':
      case 'form2':
      case 'form3':
      case 'orb':
      case 'puppet':
      case 'interact':
        this.toast('⛰ Atlas form: press 5 to shrink back first');
        return true;
      case 'burst':
        this.stomp();
        return true;
      default:
        return false;
    }
  }

  grabOrWrestle(): void {
    if (this.wrestle.locked) {
      this.wrestle.tap();
      return;
    }
    if (this.grab.holding) {
      this.grab.throwNow(null);
      return;
    }
    const kj = this.wrestle.kaijuNear();
    if (kj) {
      if (kj.stunned) this.wrestle.suplexNow();
      else this.wrestle.start();
      return;
    }
    const r = this.grab.grabNearest('any');
    if (r.startsWith('error')) this.toast(`✋ ${r.slice(7)}`);
  }

  toggle(how: 'cine' | 'instant'): string {
    if (this.phase === 'giant') return this.shrink(false);
    if (this.phase === 'idle') return this.grow(how);
    return `atlas: ${this.phase}`;
  }

  // ───────────────────────────── grow / shrink ─────────────────────────────
  grow(how: 'cine' | 'instant'): string {
    const h = this.hero();
    if (!h) return 'error: the hero feature is off';
    if (this.phase !== 'idle') return `atlas: already ${this.phase}`;
    if (!h.active) {
      this.pendingGrow = how;
      this.pendingT = 3;
      return 'atlas: becoming the hero, then growing';
    }
    const s = h.state;
    // H04 mid-transformation / H05 holding a plane: let them finish (their externals would fight ours)
    if (s.grabbing || this.ctx.features.heroForms?.phase === 'transform') {
      this.toast('⛰ Not now: finish what you hold first');
      return 'error: busy (holding / transforming)';
    }
    this.ki = 100;
    this.pos.copy(s.position);
    this.vel.set(0, 0, 0);
    const g = this.floorAt(this.pos.x, this.pos.z);
    this.floorY = g;
    this.anchor.set(this.pos.x, g, this.pos.z);
    this.bodyYaw = h.body.bodyYaw;
    this.grounded = true;
    this.flying = false;
    this.stomping = false;
    this.k = 1;
    this.setExternal(true);
    h.shield(NAME, true);
    h.lockInput(NAME, true);
    h.body.strikeK = 0.55;
    h.hideTouch.add('r5');
    const beams = this.ctx.features.heroBeams;
    if (beams) beams.widthK = ATLAS.scale / 7.5;
    this.phase = 'growing';
    this.t = how === 'instant' ? ATLAS.growS : 0;
    this.camSnap = true;
    this.camT = 0;
    this.stats.grows++;
    if (how === 'cine') {
      h.pose('charge', false);
      this.cracks.start(this.anchor, 60, AMBER, 1.6, 6, 14);
      this.rocks.start(this.anchor.x, g, this.anchor.z, 60, 24, AMBER, 400);
      this.ctx.ui.setCinematic?.(NAME, true);
      this.cineOn = true;
      this.ctx.game.holdTimeScale(NAME, ATLAS.growTimeScale);
      this.slowOn = true;
      this.emit('growStart', this.anchor, 1);
      try {
        this.ctx.features.music?.stinger('auto', 3);
      } catch {
        /* music off */
      }
      // the crowd sees it coming
      this.ctx.npcs.scare?.(this.anchor, 1000);
    }
    this.last = 'growing to 80 m';
    return how === 'cine' ? 'atlas: Kestrel kneels… the ground cracks, a column of light, and he GROWS to 80 m (4 s)' : 'atlas: 80 m tall';
  }

  /** Shrink back (drained = ki ran out: a slumped beat first). */
  shrink(drained: boolean): string {
    const h = this.hero();
    if (this.phase !== 'giant') return this.phase === 'idle' ? 'atlas: not giant' : `atlas: ${this.phase}`;
    this.grab.drop();
    this.wrestle.end(false);
    this.gale.stop();
    this.phase = 'shrinking';
    this.t = 0;
    this.drainedT = drained ? 1 : -1;
    if (h) {
      h.lockInput(NAME, true);
      if (drained) h.pose('heroLand', false);
      h.fxs.flare(h.state.position, 1, AMBER_KI);
    }
    this.emit('shrink', this.pos, drained ? 0.6 : 1);
    this.stats.shrinks++;
    this.last = drained ? 'drained: shrinking back' : 'shrinking back';
    return drained ? 'atlas: ki drained, he shrinks back in a rush of light' : 'atlas: shrinking back (1.4 s)';
  }

  /** Back to normal at once (R, Become away, menus, dispose). quiet = no flare. */
  private endAll(quiet: boolean): void {
    const h = this.hero();
    this.grab.drop();
    this.wrestle.end(false);
    this.gale.stop();
    this.pendingGrow = null;
    if (this.phase === 'idle' && !this.extOn) return;
    this.phase = 'idle';
    this.k = 1;
    this.vis.hide();
    this.releaseHolds();
    if (h) {
      h.setScale(1);
      h.body.gaitClip = null;
      h.body.strikeK = 1;
      h.pose(null);
      h.aimArms(null);
      if (!quiet) h.fxs.flare(h.state.position, 1, AMBER_KI);
    }
    this.setExternal(false);
  }

  private releaseHolds(): void {
    const h = this.hero();
    if (this.slowOn) {
      this.ctx.game.holdTimeScale(NAME, null);
      this.slowOn = false;
    }
    if (this.cineOn) {
      this.ctx.ui.setCinematic?.(NAME, false);
      this.cineOn = false;
    }
    if (h) {
      h.shield(NAME, false);
      h.lockInput(NAME, false);
      h.hideTouch.delete('r5');
      h.cameraOverride(null);
    }
    const beams = this.ctx.features.heroBeams;
    if (beams) beams.widthK = 1;
  }

  private setExternal(on: boolean): void {
    const h = this.hero();
    if (!h || on === this.extOn) return;
    this.extOn = on;
    h.external(NAME, on);
    if (on) h.cameraOverride(this.camFn);
  }

  private onReset(): void {
    // R / Become away: back to Kestrel's size where he stands
    if (this.phase !== 'idle') {
      this.endAll(true);
      this.hero()?.settle(4);
    }
  }

  // ───────────────────────────── per step ─────────────────────────────
  /** Hero power fixedUpdate (after his controller's step, which only rolls the interpolation while external). */
  private fixedStep(dt: number): void {
    const h = this.hero();
    if (!h || this.phase === 'idle') return;
    if (this.phase === 'growing' || this.phase === 'shrinking') {
      // stand on the anchor while the size changes (pelvis = feet + HIP × k)
      this.pos.set(this.anchor.x, this.anchor.y + HIP * this.k, this.anchor.z);
      this.vel.set(0, 0, 0);
      h.setPose(this.pos, this.vel, 0);
      h.ctl.bodyYaw = this.bodyYaw;
      return;
    }
    this.locomote(dt, h);
    this.grab.fixedStep(dt);
    this.wrestle.fixedStep(dt);
    this.gale.fixedStep(dt);
    // the punch lands on its contact frame (game time)
    if (this.punchT >= 0) {
      this.punchT -= dt;
      if (this.punchT < 0) this.punchHit();
    }
    this.punchCd -= dt;
    // ki
    const beams = this.ctx.features.heroBeams;
    let drain = this.wasRunning ? ATLAS.drainRun : ATLAS.drain;
    if (beams?.beamOn) drain *= ATLAS.beamCost;
    if (this.gale.on) drain += ATLAS.galeCost;
    this.ki = Math.max(0, this.ki - drain * dt);
    if (this.ki <= 0 && (ATLAS.drain > 0 || this.gale.on)) this.shrink(true);
  }

  /** The giant controller: walk / run / hop / fly, then setPose. */
  private locomote(dt: number, h: HeroSystem): void {
    const ctx = this.ctx;
    const st = ctx.input.state;
    const s = h.state;
    const beams = ctx.features.heroBeams;
    const still = this.wrestle.locked || this.wrestle.suplexing || !!beams?.charging || !!beams?.beamOn || ctx.game.state !== 'driving';
    const keyTurn = !document.pointerLockElement && ctx.input.lastDevice === 'keyboard';
    const mx = still || keyTurn ? 0 : st.moveX;
    const my = still ? 0 : st.moveY;
    const pad = ctx.input.lastDevice === 'gamepad';
    // UP: keyboard Space = hop on press, held in the air = fly; pad RT tap = hop (on release), held standing = gale
    const up = !still && st.up > 0.5;
    const upEdge = up && !this.upPrev;
    this.upPrev = up;
    if (up) this.upHeld += dt;
    let jump = false;
    if (pad && this.grounded) {
      if (up) this.padUpT += dt;
      else if (this.padUpT > 0) {
        if (this.padUpT < 0.35) jump = true;
        this.padUpT = 0;
      }
    } else {
      this.padUpT = 0;
      if (upEdge && this.grounded) jump = true;
    }
    if (!up) this.upHeld = 0;
    const yaw = s.yaw;
    const fx = Math.sin(yaw), fz = Math.cos(yaw);
    const boost = !still && st.boost;
    const g0 = this.floorAt(this.pos.x, this.pos.z);
    const v = this.vel;
    if (this.flying) {
      // flight toward the look (≤ 120 m/s boosting), Space / Ctrl up / down
      const cp = Math.cos(s.pitch);
      _f.set(fx * cp, Math.sin(s.pitch), fz * cp);
      _r.set(-fz, 0, fx);
      const top = boost ? ATLAS.fly : ATLAS.fly * 0.4;
      _w.set(0, 0, 0).addScaledVector(_f, my).addScaledVector(_r, -mx);
      _w.y += (up ? 1 : 0) - (st.down > 0.5 ? 1 : 0);
      if (_w.lengthSq() > 1) _w.normalize();
      _w.multiplyScalar(top);
      const a = ATLAS.flyAccel * dt;
      _v.subVectors(_w, v);
      const dl = _v.length();
      if (dl > a) _v.multiplyScalar(a / dl);
      v.add(_v);
      this.pos.addScaledVector(v, dt);
      const feet = this.pos.y - HIP * this.k;
      if (feet <= g0 + 0.5 && v.y <= 0.5) {
        // touch down: a dive is a stomp
        const vs = -v.y;
        this.pos.y = g0 + HIP * this.k;
        this.flying = false;
        this.grounded = true;
        if (vs > 12 || this.stomping) this.landing(vs);
        v.y = 0;
      }
    } else {
      // on foot (or hopping): stick relative to the look yaw
      const top = boost ? ATLAS.run : ATLAS.walk;
      // right = (-cos yaw, 0, sin yaw): moveX +1 = right
      _w.set(fx * my + -fz * mx, 0, fz * my + fx * mx);
      const wl = len2(_w.x, _w.z);
      if (wl > 1) _w.multiplyScalar(1 / wl);
      _w.multiplyScalar(top);
      const a = ATLAS.accel * dt * (this.grounded ? 1 : 0.3);
      const dx = _w.x - v.x, dz = _w.z - v.z;
      const dl = len2(dx, dz);
      const kk = dl > a ? a / dl : 1;
      v.x += dx * kk;
      v.z += dz * kk;
      if (jump) {
        v.y = ATLAS.jump;
        this.grounded = false;
        this.emit('hop', _p.set(this.pos.x, g0, this.pos.z), 0.6);
        this.fxDust(_p, 6, 3);
      }
      if (!this.grounded) {
        v.y -= ATLAS.gravity * dt * (this.stomping && v.y < 0 ? 4 : 1);
        // Space held in the air: take flight
        if (this.upHeld > 0.6 && !this.stomping) {
          this.flying = true;
          v.y = Math.max(v.y, 6);
          this.emit('takeoff', this.pos, 1);
        }
      }
      this.pos.x += v.x * dt;
      this.pos.z += v.z * dt;
      this.pos.y += v.y * dt;
      const g = this.floorAt(this.pos.x, this.pos.z);
      const want = g + HIP * this.k;
      if (this.grounded) {
        // follow the ground (smoothly up a slope, never under it)
        this.pos.y += (want - this.pos.y) * Math.min(1, dt * 6);
        if (this.pos.y < want - 2) this.pos.y = want - 2;
        v.y = 0;
      } else if (this.pos.y <= want && v.y <= 0) {
        const vs = -v.y;
        this.pos.y = want;
        this.grounded = true;
        v.y = 0;
        this.landing(vs);
      }
      // the gait: footsteps on the walk / run clock
      const hs = len2(v.x, v.z);
      this.wasRunning = hs > ATLAS.walk * 1.25;
      if (this.grounded && hs > 1.2) {
        this.stepT -= dt;
        if (this.stepT <= 0) {
          this.stepT = this.wasRunning ? ATLAS.stepRun : ATLAS.stepWalk;
          this.plantFoot(h);
        }
      } else this.stepT = Math.min(this.stepT, 0.35);
      if (hs > 0.8) this.bodyYaw = turnToward(this.bodyYaw, Math.atan2(v.x, v.z), 2.2 * dt);
      else if (this.grab.holding || this.wrestle.locked) this.bodyYaw = turnToward(this.bodyYaw, yaw, 1.6 * dt);
    }
    if (this.flying) {
      const hs = len2(v.x, v.z);
      if (hs > 3) this.bodyYaw = turnToward(this.bodyYaw, Math.atan2(v.x, v.z), 1.5 * dt);
      this.wasRunning = true;
    }
    // ceiling (the clouds) and never under the floor
    const minY = this.floorAt(this.pos.x, this.pos.z) + HIP * this.k - 2;
    if (this.pos.y < minY) this.pos.y = minY;
    if (this.pos.y > 6000) this.pos.y = 6000;
    const agl = Math.max(0, this.pos.y - HIP * this.k - g0);
    h.setPose(this.pos, v, agl);
    h.ctl.bodyYaw = this.bodyYaw;
  }

  /** Floor under a giant: the ground, or the sea surface less 25 m (he wades; deeper = he swims at the surface). */
  floorAt(x: number, z: number): number {
    const ctx = this.ctx;
    let g = 0;
    try {
      g = ctx.world.groundHeightAt(x, z);
    } catch {
      g = 0;
    }
    if (!Number.isFinite(g)) g = 0;
    const w = ctx.terrain?.waterAt?.(x, z);
    if (w !== null && w !== undefined && Number.isFinite(w) && w - 25 > g) g = w - 25;
    return g;
  }

  /** Water surface under x/z (NaN = none). */
  waterAt(x: number, z: number): number {
    const w = this.ctx.terrain?.waterAt?.(x, z);
    return w === null || w === undefined || !Number.isFinite(w) ? NaN : w;
  }

  // ───────────────────────────── footsteps ─────────────────────────────
  private plantFoot(h: HeroSystem): void {
    this.foot ^= 1;
    const side = this.foot ? 1 : -1;
    const k = this.k;
    const yaw = this.bodyYaw;
    const fx = Math.sin(yaw), fz = Math.cos(yaw);
    // the left side is +X in body space: side × (cos yaw, 0, −sin yaw)
    const x = this.pos.x + fx * 0.22 * k + Math.cos(yaw) * side * 0.11 * k;
    const z = this.pos.z + fz * 0.22 * k - Math.sin(yaw) * side * 0.11 * k;
    _p.set(x, this.floorAt(x, z), z);
    this.stats.steps++;
    this.quake(_p, this.wasRunning ? 1.25 : 1, h);
  }

  /**
   * A giant footfall / stomp at the LOCAL ground point p, strength k (1 step, 3 stomp): D01 'impact', a footprint
   * crater (not on decks: the deck takes the hit and may collapse), F02 ring, cars thrown up, dust, water, sound, shake.
   */
  quake(p: THREE.Vector3, k: number, h: HeroSystem | null): void {
    const ctx = this.ctx;
    const A = ATLAS;
    const water = this.waterAt(p.x, p.z);
    const wet = water === water && water > p.y + 0.5;
    let deck = false;
    try {
      const near = ctx.world.groundHeightNear?.(p.x, p.y + 30, p.z);
      if (near !== undefined && Number.isFinite(near) && near > p.y + 3) {
        deck = true;
        p.y = near;
      }
    } catch {
      /* world */
    }
    const sq = Math.sqrt(k);
    try {
      ctx.damage?.apply({ position: p, radius: A.stepR * sq, impulse: 30 * k, damage: A.stepHp * k, kind: 'impact', source: 'hero.atlas.step', sourceRef: h, falloff: 'smooth', velocity: _w.set(0, -16, 0) });
    } catch (err) {
      reportError('[heroAtlas] step damage failed', err);
    }
    if (wet) {
      ctx.fx.waterImpact?.({ position: _v.set(p.x, water, p.z), velocity: _w.set(0, -24 * sq, 0), size: 14 * sq, cls: k > 2 ? 'huge' : 'big', source: 'hero.atlas.step', events: k > 2 });
      ctx.fx.waterRing?.({ x: p.x, z: p.z, waterY: water, amp: 1.6 * sq, width: 8, speed: 14, life: 8, r0: 10 });
    } else {
      if (!deck) {
        try {
          ctx.features.craters?.add({ position: p, radius: A.stepCrater * Math.min(2.5, sq), kind: 'crater', depth: 1.6 * sq, rim: 1.1 * sq, source: 'hero.atlas.step', cut: false });
        } catch {
          /* craters */
        }
      }
      this.fxDust(p, 5 * sq, 3);
    }
    try {
      ctx.features.shockwave?.spawn({ position: p, tier: k > 2 ? 'huge' : 'medium', reach: A.stepReach * sq, source: 'hero.atlas.step', strength: 0.5 * sq, damage: false });
    } catch {
      /* shockwave */
    }
    // cars inside the ring: up 2–6 m (traffic wakes into wrecks far away; parked / props / ragdolls take a radial kick)
    ctx.features.traffic?.blast(p, A.stepReach * 0.5 * sq, A.stepCarLift * sq);
    ctx.physics.applyRadialImpulse(p, A.stepReach * 0.45 * sq, A.stepCarDv * sq, G.PROP | G.PARKED | G.DEBRIS | G.NPC, 1.6);
    ctx.npcs.ragdollBlast?.(p, 22 * sq, 7 * sq);
    ctx.terrain.breakAt?.(p, A.stepR * 1.4 * sq, 'impact', 45);
    if (k > 1.1) ctx.features.glass?.shatterSphere(p, 45 * k);
    this.emit('step', p, k);
    // the camera feels it by distance
    const cam = ctx.engine.camera.position;
    const d = len3(cam.x - p.x, cam.y - p.y, cam.z - p.z);
    this.shake(Math.min(0.9, 0.32 * k * Math.min(1, 260 / Math.max(60, d))));
  }

  private fxDust(p: THREE.Vector3, size: number, n: number): void {
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2 + this.stats.steps;
      this.ctx.fx.dust(_c.set(p.x + Math.cos(a) * size * 2, p.y + 2, p.z + Math.sin(a) * size * 2), size, 0xc4b493);
    }
  }

  /** Landing from a hop / flight / dive: vs = into-ground speed. */
  private landing(vs: number): void {
    const h = this.hero();
    _p.set(this.pos.x, this.floorAt(this.pos.x, this.pos.z), this.pos.z);
    if (this.stomping) {
      this.stomping = false;
      this.stompFx(_p, 1 + Math.min(1, vs / 40));
      return;
    }
    // a hop (≥ 21 m/s): both feet, a huge ring
    const k = clamp(vs / 10, 1, 4);
    this.quake(_p, k, h);
    if (vs > 15) {
      try {
        this.ctx.features.shockwave?.spawn({ position: _p, tier: 'huge', reach: 200 + vs * 6, source: 'hero.atlas.land', strength: 0.7 });
      } catch {
        /* shockwave */
      }
    }
  }

  /** Thrown (the Kaiju wins the shove): a long ballistic arc, landing = a hop landing. */
  launch(vx: number, vy: number, vz: number): void {
    this.vel.set(vx, vy, vz);
    this.grounded = false;
    this.flying = false;
    this.stomping = false;
  }

  // ───────────────────────────── stomp (Q) ─────────────────────────────
  stomp(): string {
    if (!this.giant) return 'error: not in Atlas form';
    if (this.grounded && !this.flying) {
      // a two-foot stomp: a short heavy hop, slammed down
      this.vel.y = 9;
      this.grounded = false;
      this.stomping = true;
      this.hero()?.pose(null);
      this.emit('hop', this.pos, 0.4);
      return 'atlas: STOMP';
    }
    // in the air: dive
    this.flying = false;
    this.stomping = true;
    this.vel.y = Math.min(this.vel.y, -60);
    return 'atlas: diving into a stomp';
  }

  private stompFx(p: THREE.Vector3, k: number): void {
    const ctx = this.ctx;
    const A = ATLAS;
    this.stats.stomps++;
    this.quake(p, 3 * k, this.hero());
    try {
      ctx.damage?.apply({ position: p, radius: A.stompR * k, impulse: 70, damage: A.stompHp * k, kind: 'impact', source: 'hero.atlas.stomp', sourceRef: this.hero(), falloff: 'smooth', velocity: _w.set(0, -24, 0) });
    } catch (err) {
      reportError('[heroAtlas] stomp damage failed', err);
    }
    try {
      ctx.features.shockwave?.spawn({ position: p, tier: 'huge', reach: A.stompReach * k, source: 'hero.atlas.stomp', strength: 0.95 });
    } catch {
      /* shockwave */
    }
    ctx.features.traffic?.blast(p, 220 * k, 0.9);
    ctx.physics.applyRadialImpulse(p, 160 * k, 11, G.PROP | G.PARKED | G.DEBRIS | G.NPC, 1.6);
    ctx.npcs.ragdollBlast?.(p, 90 * k, 16);
    ctx.features.glass?.shatterSphere(p, 260 * k);
    if (!(this.waterAt(p.x, p.z) > p.y + 0.5)) {
      try {
        ctx.features.craters?.add({ position: p, radius: 26 * k, kind: 'crater', depth: 5, rim: 3.5, source: 'hero.atlas.stomp', cut: false });
      } catch {
        /* craters */
      }
      this.fxDust(p, 10 * k, 8);
      ctx.fx.plume?.({ position: p, kind: 'dust', height: 140, width: 260, life: 60, source: 'heroAtlas' });
    }
    ctx.npcs.scare?.(p, 900);
    ctx.npcs.film?.(p, true, 250, 1200, 0.5);
    this.shake(1);
    this.fovKick = 6;
    ctx.events.emit('bigMoment', { position: p.clone(), score: 1.8, kind: 'atlas.stomp', radius: 120 });
    this.emit('stomp', p, k);
  }

  // ───────────────────────────── punch ─────────────────────────────
  punch(words?: string[]): string {
    const h = this.hero();
    if (!h || !this.giant) return 'error: not in Atlas form';
    if (this.punchCd > 0 || this.punchT >= 0) return 'atlas: mid-punch';
    const s = h.state;
    const A = ATLAS;
    // chest / shoulder of the giant: the reach is measured from there
    _c.set(this.pos.x, this.pos.y + 0.3 * this.k, this.pos.z);
    let got = false;
    this.punchKaiju = false;
    if (words?.length) {
      const name = h.lookWords?.(words, _p);
      if (name) {
        got = true;
        // a far named target: blink next to it first, then punch
        const d = len3(_p.x - _c.x, _p.y - _c.y, _p.z - _c.z);
        if (d > A.punchReach + 10) {
          _v.subVectors(_c, _p).setY(0).normalize().multiplyScalar(A.punchReach * 0.6);
          this.blinkTo(_w.set(_p.x + _v.x, 0, _p.z + _v.z));
          _c.set(this.pos.x, this.pos.y + 0.3 * this.k, this.pos.z);
        }
      }
    }
    if (!got) {
      // the Kaiju within reach of his fists wins
      const kj = this.wrestle.kaiju();
      if (kj && kj.alive && len2(kj.center.x - _c.x, kj.center.z - _c.z) < A.punchReach + 45) {
        _p.copy(kj.center);
        this.punchKaiju = true;
        got = true;
      }
    }
    if (!got) {
      const t = h.aimNow?.() ?? h.target;
      if (t && t.kind !== 'ground' && len3(t.point.x - _c.x, t.point.y - _c.y, t.point.z - _c.z) < A.punchReach + 20) {
        _p.copy(t.point);
        got = true;
      }
    }
    const yaw = s.yaw;
    if (!got) {
      // nothing in reach: a ki shockwave cone down the look
      _f.set(Math.sin(yaw) * Math.cos(s.pitch), Math.sin(s.pitch), Math.cos(yaw) * Math.cos(s.pitch));
      _p.copy(_c).addScaledVector(_f, A.punchReach);
    }
    this.punchAt.copy(_p);
    this.punchDir.subVectors(_p, _c);
    if (this.punchDir.lengthSq() < 1) this.punchDir.set(Math.sin(yaw), 0, Math.cos(yaw));
    this.punchDir.normalize();
    const faceYaw = Math.atan2(this.punchDir.x, this.punchDir.z);
    this.bodyYaw = faceYaw;
    this.punchN++;
    const kind = this.punchN % 3 === 0 ? 'hook' : this.punchN % 2 ? 'jabR' : 'jabL';
    h.strike(kind, faceYaw, got ? this.punchAt : undefined);
    // contact ≈ the fist's extension frame, slowed for weight
    this.punchT = (kind === 'hook' ? 0.2 : 0.14) / (1.25 * h.body.strikeK);
    this.punchCd = this.punchT + 0.45;
    this.stats.punches++;
    if (!got) this.punchCone = true;
    else this.punchCone = false;
    this.emit('swing', this.pos, 1);
    return got ? `atlas: punch → ${this.punchKaiju ? 'the Kaiju' : 'target'}` : 'atlas: a ki shockwave cone (nothing in reach)';
  }
  private punchCone = false;

  private punchHit(): void {
    const ctx = this.ctx;
    const h = this.hero();
    const A = ATLAS;
    const p = this.punchAt;
    const d = this.punchDir;
    const D = h?.damageScale?.() ?? 1;
    if (this.punchCone) {
      // H02-style blast cone: a line of shocks
      for (let i = 1; i <= 4; i++) {
        _v.copy(p).addScaledVector(d, (A.punchCone - A.punchReach) * (i / 4));
        try {
          ctx.damage?.apply({ position: _v, radius: 16 + i * 6, impulse: 30, damage: 1200 * D, kind: 'explosion', source: 'hero.atlas.cone', sourceRef: h, falloff: 'smooth', velocity: _w.copy(d).multiplyScalar(40) });
        } catch {
          /* damage */
        }
      }
      try {
        ctx.features.shockwave?.spawn({ position: _v.copy(p).addScaledVector(d, 40), tier: 'medium', reach: A.punchCone, source: 'hero.atlas.cone', strength: 0.6, airOnly: true });
      } catch {
        /* shockwave */
      }
      ctx.npcs.ragdollBeam?.(p.x, p.y, p.z, p.x + d.x * A.punchCone, p.y + d.y * A.punchCone, p.z + d.z * A.punchCone, 20, 22, 30);
      h?.fxs.flare(p, 1, AMBER_KI);
      this.shake(0.35);
      this.emit('cone', p, 1);
      return;
    }
    if (this.punchKaiju) {
      const kj = this.wrestle.kaiju();
      if (kj && kj.alive) {
        kj.hurt(A.punchKaiju * D, false, 'hero.atlas.punch');
        kj.reel(d.x, d.z);
        this.wrestle.shove(d.x * A.punchKaijuShove, d.z * A.punchKaijuShove, 0.5);
      }
    }
    try {
      ctx.damage?.apply({ position: p, radius: A.punchR, impulse: 60, damage: A.punchHp * D, kind: 'impact', source: 'hero.atlas.punch', sourceRef: h, falloff: 'smooth', dir: d, velocity: _w.copy(d).multiplyScalar(60) });
    } catch (err) {
      reportError('[heroAtlas] punch damage failed', err);
    }
    // debris thrown along the punch (40–80 m/s), dust, a ring
    ctx.fx.debrisBurst?.({ position: p, velocity: _w.copy(d).multiplyScalar(55).addScaledVector(UPV, 12), count: 26, size: 2.4, kind: 'panel' });
    ctx.fx.dust(p, 14, 0xb8ab98);
    ctx.fx.dust(_v.copy(p).addScaledVector(d, 25), 18, 0xb8ab98);
    try {
      ctx.features.shockwave?.spawn({ position: p, tier: 'medium', reach: 140, source: 'hero.atlas.punch', strength: 0.55, damage: false, airOnly: p.y - this.floorAt(p.x, p.z) > 30 });
    } catch {
      /* shockwave */
    }
    ctx.features.glass?.shatterSphere(p, 70);
    ctx.npcs.film?.(p, false, 150, 900, 0.4);
    h?.fxs.flare(p, 0.8, AMBER_KI);
    this.shake(0.55);
    this.fovKick = 4;
    // a short hit-stop sells the weight
    this.ctx.game.holdTimeScale(`${NAME}.hit`, 0.15);
    this.hitStopT = 0.07;
    this.emit('punch', p, 1);
  }
  private hitStopT = 0;

  // ───────────────────────────── blink (V) ─────────────────────────────
  blink(): string {
    const h = this.hero();
    if (!h || !this.giant) return 'error: not in Atlas form';
    const s = h.state;
    _p.set(this.pos.x + Math.sin(s.yaw) * ATLAS.blink, 0, this.pos.z + Math.cos(s.yaw) * ATLAS.blink);
    this.blinkTo(_p);
    return 'atlas: blink 300 m (a thunderclap at both ends)';
  }

  /** Blink to a LOCAL x/z (y ignored: he lands on the floor there). */
  blinkTo(to: THREE.Vector3): void {
    const h = this.hero();
    if (!h) return;
    const ctx = this.ctx;
    const from = _v.set(this.pos.x, this.floorAt(this.pos.x, this.pos.z), this.pos.z);
    this.clap(from);
    const g = this.floorAt(to.x, to.z);
    this.pos.set(to.x, g + HIP * this.k, to.z);
    this.vel.set(0, 0, 0);
    this.grounded = true;
    this.flying = false;
    this.grab.carryAlong();
    h.setPose(this.pos, this.vel, 0);
    h.ctl.prev.copy(this.pos);
    this.clap(_w.set(to.x, g, to.z));
    this.camSnap = true;
    this.stats.blinks++;
    ctx.events.emit('heroAction', { kind: 'blink', position: this.pos, power: 1 });
  }

  private clap(p: THREE.Vector3): void {
    try {
      this.ctx.features.shockwave?.spawn({ position: p, tier: 'medium', reach: 160, source: 'hero.atlas.blink', strength: 0.5, damage: false, pure: true });
    } catch {
      /* shockwave */
    }
    this.hero()?.fxs.flare(_c.set(p.x, p.y + 0.5 * HIP * this.k, p.z), 1, AMBER_KI);
    this.emit('clap', p, 1);
  }

  // ───────────────────────────── per frame ─────────────────────────────
  private gameDt = 0;
  update(dt: number): void {
    // the hero's step runs our fixedStep; per frame only the game dt (uiUpdate does the real-time work)
    this.gameDt = dt;
  }

  uiUpdate(realDt: number): void {
    const ctx = this.ctx;
    const h = this.hero();
    if (!this.removePower) this.attach();
    const active = !!h?.active && (ctx.game.mode as string) === 'hero';
    if (this.wasActive && !active && this.phase !== 'idle') this.endAll(true);
    this.wasActive = active;
    if (this.hitStopT > 0) {
      this.hitStopT -= realDt;
      if (this.hitStopT <= 0) ctx.game.holdTimeScale(`${NAME}.hit`, null);
    }
    if (this.pendingGrow) {
      this.pendingT -= realDt;
      if (active) {
        const how = this.pendingGrow;
        this.pendingGrow = null;
        this.grow(how);
      } else if (this.pendingT <= 0) this.pendingGrow = null;
    }
    this.cracks.update(realDt);
    this.rocks.update(realDt, this.gameDt, this.anchor.x, this.anchor.z);
    this.trauma = Math.max(0, this.trauma - realDt * 1.1);
    this.fovKick = Math.max(0, this.fovKick - realDt * 14);
    if (!h || !active) {
      this.vis.hide();
      return;
    }
    // keys (5 toggles, B holds the gale)
    const d5 = ctx.input.enabled && (ctx.input.isKeyDown('Digit5') || ctx.input.isKeyDown('Numpad5')) && ctx.weapons?.current?.id !== 'hive';
    const d5Edge = d5 && !this.d5Prev;
    this.d5Prev = d5;
    if (ctx.input.pressed('heroAtlas.toggle') || d5Edge) this.toggle('cine');
    const galeKey = ctx.input.held('heroAtlas.gale') || this.galeHeld || (ctx.input.lastDevice === 'gamepad' && this.padUpT >= 0.35);
    if (this.giant) {
      if (galeKey && !this.gale.on && !this.gale.spent) this.gale.start(0);
      else if (!galeKey && this.gale.on && this.gale.manual) this.gale.stop();
      if (!galeKey) this.gale.spent = false;
    }
    switch (this.phase) {
      case 'growing':
        this.stepGrow(realDt, h);
        break;
      case 'shrinking':
        this.stepShrink(realDt, h);
        break;
      case 'giant':
        this.stepGiantFrame(realDt, h);
        break;
      default:
        this.vis.hide();
    }
  }

  private stepGrow(realDt: number, h: HeroSystem): void {
    const A = ATLAS;
    const ctx = this.ctx;
    const t0 = this.t;
    this.t += realDt;
    const t = this.t;
    const cross = (x: number) => t0 < x && t >= x;
    // 0.3 s: the ring cracks, the cars on it roll off
    if (cross(0.3)) {
      ctx.features.traffic?.blast(this.anchor, 70, 0.35);
      ctx.physics.applyRadialImpulse(this.anchor, 70, 4, G.PROP | G.PARKED | G.DEBRIS | G.NPC, 1.4);
      this.shake(0.4);
    }
    // 0.8 s: the light column punches through the clouds
    if (cross(A.colT)) {
      this.emit('column', this.anchor, 1);
      ctx.fx.flash?.(this.anchor.x, this.anchor.y + 60, this.anchor.z, 18, 1.4, 900);
      this.shake(0.5);
    }
    const colK = t < A.colT ? 0 : t < A.colT + 0.4 ? (t - A.colT) / 0.4 : t < A.growS ? 1 : Math.max(0, 1 - (t - A.growS) / 1.5);
    this.vis.columnAt(this.anchor.x, this.anchor.y, this.anchor.z, colK, realDt);
    // growth: 1.2 → 4.2 s, ease-out-back with a 1.5 % overshoot
    const u = (t - A.grow0) / Math.max(0.1, A.growS - A.grow0);
    if (u > 0) {
      if (cross(A.grow0) || (t0 <= A.grow0 && t > A.grow0)) {
        h.pose(null);
        this.emit('growing', this.anchor, 1);
      }
      this.k = 1 + (A.scale - 1) * easeOutBack(u, A.overshoot);
      // the rocks orbit him on the way up
      if (((t * 3) | 0) !== ((t0 * 3) | 0)) this.shake(0.25);
    }
    h.setScale(this.k);
    this.pos.set(this.anchor.x, this.anchor.y + HIP * this.k, this.anchor.z);
    h.setPose(this.pos, this.vel.set(0, 0, 0), 0);
    h.body.gaitClip = u > 0 ? 'idle' : null;
    h.body.gaitRate = 0.5;
    this.vis.wispsAt(this.pos, h.body.bodyYaw, this.k, smooth(u) * 0.8);
    if (t >= A.growS) this.finishGrow(h);
  }

  private finishGrow(h: HeroSystem): void {
    const ctx = this.ctx;
    const p = this.anchor;
    this.k = ATLAS.scale;
    h.setScale(this.k);
    this.phase = 'giant';
    this.t = 0;
    this.stepT = 0.5;
    if (this.slowOn) {
      ctx.game.holdTimeScale(NAME, null);
      this.slowOn = false;
    }
    if (this.cineOn) {
      ctx.ui.setCinematic?.(NAME, false);
      this.cineOn = false;
    }
    h.lockInput(NAME, false);
    h.shield(NAME, false);
    h.pose(null);
    this.cracks.flash();
    this.rocks.drop(p.x, p.z, 30);
    // full size: a huge ring, a window-burst wave to 250 m, the city screams and films
    try {
      ctx.features.shockwave?.spawn({ position: p, tier: 'huge', reach: 600, source: 'hero.atlas.grow', strength: 0.8, damage: false });
    } catch {
      /* shockwave */
    }
    ctx.features.glass?.shatterSphere(p, 250);
    ctx.features.traffic?.blast(p, 120, 0.6);
    ctx.npcs.ragdollBlast?.(p, 70, 12);
    ctx.npcs.scare?.(p, 1000);
    ctx.npcs.film?.(p, true, 300, 1200, 0.6);
    ctx.events.emit('bigMoment', { position: p.clone(), score: 2.4, kind: 'atlas.grow', radius: 120 });
    this.shake(0.9);
    this.emit('grown', p, 1);
    this.camSnap = false;
    this.last = 'giant';
  }

  private stepShrink(realDt: number, h: HeroSystem): void {
    const A = ATLAS;
    if (this.drainedT > 0) {
      // the drained beat: slumped for a second before the light takes him back
      this.drainedT -= realDt;
      this.vis.wispsAt(this.pos, h.body.bodyYaw, this.k, 0.3);
      return;
    }
    this.t += realDt;
    const u = clamp(this.t / A.shrinkS, 0, 1);
    this.k = A.scale + (1 - A.scale) * (u * u * (3 - 2 * u));
    this.anchor.set(this.pos.x, this.floorAt(this.pos.x, this.pos.z), this.pos.z);
    h.setScale(this.k);
    this.vis.wispsAt(this.pos, h.body.bodyYaw, this.k, 0.8 * (1 - u));
    // sparkles streaming off him
    if (((this.t * 8) | 0) !== (((this.t - realDt) * 8) | 0)) h.fxs.flare(_c.set(this.pos.x, this.anchor.y + HIP * this.k * 1.4, this.pos.z), 0.6 + 0.4 * (1 - u), AMBER_KI);
    if (u >= 1) {
      // back to Kestrel's size: release the controller, stand on the street
      this.phase = 'idle';
      this.k = 1;
      h.setScale(1);
      h.body.gaitClip = null;
      h.body.strikeK = 1;
      this.vis.hide();
      this.releaseHolds();
      this.pos.set(this.anchor.x, this.anchor.y + HIP, this.anchor.z);
      h.setPose(this.pos, this.vel.set(0, 0, 0), 0);
      this.setExternal(false);
      h.settle(3);
      h.pose(null);
      h.fxs.flare(h.state.position, 1, AMBER_KI);
      if (this.shrinkToBase) {
        this.shrinkToBase = false;
        try {
          h.command(['form', 'base', 'quiet'], 'form base quiet');
        } catch {
          /* forms */
        }
      }
      this.emit('small', this.pos, 1);
    }
  }

  private stepGiantFrame(realDt: number, h: HeroSystem): void {
    // body clip from the controller (idle / walk / run, jump in the air, hover / fly when flying)
    const v = this.vel;
    const hs = len2(v.x, v.z);
    const b = h.body;
    if (this.wrestle.locked || this.wrestle.suplexing) {
      b.gaitClip = 'powerUp';
      b.gaitRate = 1.4;
    } else if (this.gale.on) {
      b.gaitClip = 'fireBeam';
      b.gaitRate = 0.6;
    } else if (this.flying) {
      b.gaitClip = hs > 20 ? 'flyFwd' : 'hover';
      b.gaitRate = 0.5;
    } else if (!this.grounded) {
      b.gaitClip = v.y < -10 ? 'skydive' : 'jump';
      b.gaitRate = 0.4;
    } else if (hs < 0.8) {
      b.gaitClip = this.grab.holding ? 'idle' : 'idle';
      b.gaitRate = 0.45;
    } else if (this.wasRunning) {
      b.gaitClip = 'run';
      b.gaitRate = 0.62 / (2 * ATLAS.stepRun) * 1.4;
    } else {
      b.gaitClip = 'walk';
      b.gaitRate = 1.0 / (2 * ATLAS.stepWalk) * 1.1;
    }
    this.vis.wispsAt(h.centerOf(_c), h.body.bodyYaw, this.k, 0.85);
    this.vis.columnAt(this.anchor.x, this.anchor.y, this.anchor.z, 0, realDt);
    this.grab.frame(realDt);
    this.wrestle.frame(realDt);
    this.gale.frame(realDt);
    // the camera slot: another shot ended (H05 / H10 / H04 cleared it) → the giant rig comes back
    if (!h.cameraBusy) h.cameraOverride(this.camFn);
  }

  // ───────────────────────────── camera ─────────────────────────────
  shake(k: number): void {
    this.trauma = Math.min(1, this.trauma + k);
  }

  private readonly camFn: HeroCameraFn = (dt, out) => {
    const h = this.hero();
    if (!h || this.phase === 'idle') return false;
    const s = h.state;
    const c = h.centerOf(_c);
    this.camT += dt;
    let fov = ATLAS.camFov;
    if (this.phase === 'growing') {
      // the crane: from 6 m to 380 m away in one long move, orbiting 30°, always looking at his chest
      const u = smooth(this.t / ATLAS.growS);
      const dist = 6 + 374 * u;
      const a = s.yaw + Math.PI + (-0.25 + 0.5 * u);
      const kk = this.k;
      _v.set(this.anchor.x + Math.sin(a) * dist, this.anchor.y + 1.2 + dist * 0.28 + kk * 0.6, this.anchor.z + Math.cos(a) * dist);
      _w.set(c.x, c.y + 0.25 * kk, c.z);
      this.camPos.copy(_v);
      this.camLook.copy(_w);
      fov = 48 + 10 * u;
    } else if (this.phase === 'shrinking') {
      // follow him down (the chase rig scaled by his size)
      this.chase(c, s.yaw, s.pitch, dt, Math.max(0.08, this.k / ATLAS.scale));
    } else if (this.wrestle.shot(_v, _w)) {
      // the suplex: a wide side shot
      const kL = 1 - Math.exp(-dt * 3);
      this.camPos.lerp(_v, kL);
      this.camLook.lerp(_w, kL);
      fov = 60;
    } else if (this.cam === 'worm') {
      // worm's eye: 30 m from his feet, looking up 70° at him
      const a = s.yaw + Math.PI * 0.75;
      const g = this.floorAt(c.x, c.z);
      _v.set(c.x + Math.sin(a) * ATLAS.wormDist, g + 2.5, c.z + Math.cos(a) * ATLAS.wormDist);
      const gv = this.floorAt(_v.x, _v.z);
      if (_v.y < gv + 2) _v.y = gv + 2;
      _w.set(c.x, c.y + 0.45 * this.k, c.z);
      const kL = this.camSnap ? 1 : 1 - Math.exp(-dt * 5);
      this.camPos.lerp(_v, kL);
      this.camLook.lerp(_w, kL);
      this.camSnap = false;
      fov = 70;
    } else {
      this.chase(c, s.yaw, s.pitch, dt, 1);
    }
    // shake (trauma²)
    const tr = this.trauma * this.trauma;
    out.position.copy(this.camPos);
    if (tr > 0.001) {
      const T = this.camT;
      out.position.x += (Math.sin(T * 37.1) + Math.sin(T * 23.3)) * tr * 2.2;
      out.position.y += (Math.sin(T * 41.7) + Math.sin(T * 19.9)) * tr * 1.6;
      out.position.z += (Math.sin(T * 29.3) + Math.sin(T * 31.1)) * tr * 2.2;
    }
    _m.lookAt(out.position, this.camLook, UPV);
    out.quaternion.setFromRotationMatrix(_m);
    if (tr > 0.001) out.quaternion.multiply(_q.setFromAxisAngle(_f.set(0, 0, 1), Math.sin(this.camT * 17) * tr * 0.04));
    out.fov = fov + this.fovKick;
    return true;
  };

  /** The giant chase rig: 220 m back, 90 m up (× sizeK), looking along the aim; ground-relative; pulled in by walls. */
  private chase(c: THREE.Vector3, yaw: number, pitch: number, dt: number, sizeK: number): void {
    const A = ATLAS;
    const dist = A.camDist * sizeK;
    const up = A.camUp * sizeK;
    const cp = Math.cos(pitch);
    _f.set(Math.sin(yaw) * cp, Math.sin(pitch), Math.cos(yaw) * cp);
    // the pivot: his chest
    _w.set(c.x, c.y + 0.3 * this.k, c.z);
    _v.copy(_w).addScaledVector(_f, -dist);
    _v.y += up * (0.4 + 0.6 * (1 - Math.max(0, Math.sin(pitch))));
    // never under the terrain
    const g = this.floorAt(_v.x, _v.z);
    if (_v.y < g + 8) _v.y = g + 8;
    // pull in against buildings / cliffs (one ray from the pivot)
    const world = this.ctx.physics.world;
    if (world) {
      const dx = _v.x - _w.x, dy = _v.y - _w.y, dz = _v.z - _w.z;
      const L = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (L > 1) {
        _ray.origin.x = _w.x;
        _ray.origin.y = _w.y;
        _ray.origin.z = _w.z;
        _ray.dir.x = dx / L;
        _ray.dir.y = dy / L;
        _ray.dir.z = dz / L;
        try {
          const hit = world.castRay(_ray, L, true, undefined, RAY_G);
          if (hit && hit.timeOfImpact > 20) _v.copy(_w).addScaledVector(_p.set(dx / L, dy / L, dz / L), hit.timeOfImpact - 6);
        } catch {
          /* world rebuilt */
        }
      }
    }
    // the look point: ahead of him along the aim (the crosshair sits over his shoulder)
    _p.copy(_w).addScaledVector(_f, 60);
    const kL = this.camSnap ? 1 : 1 - Math.exp(-dt * 4);
    this.camPos.lerp(_v, kL);
    this.camLook.lerp(_p, this.camSnap ? 1 : 1 - Math.exp(-dt * 8));
    this.camSnap = false;
  }

  // ───────────────────────────── helpers ─────────────────────────────
  emit(kind: string, at: THREE.Vector3, k: number): void {
    this.ctx.events.emit('heroAtlas', { kind, position: at, k });
  }

  toast(text: string): void {
    this.ctx.events.emit('toast', { text, ms: 1600 });
  }

  // ───────────────────────────── commands ─────────────────────────────
  command(args: string[], _raw: string): string | null {
    if (args[0] !== 'atlas') return null;
    const sub = (args[1] ?? '').toLowerCase();
    const rest = args.slice(2);
    switch (sub) {
      case '':
      case 'toggle':
        return this.toggle('cine');
      case 'on':
      case 'grow':
        if (this.phase === 'giant') return 'atlas: already 80 m tall';
        return this.grow(rest[0] === 'instant' || rest[0] === 'quiet' ? 'instant' : 'cine');
      case 'off':
      case 'shrink':
        return this.shrink(false);
      case 'stomp':
        return this.stomp();
      case 'punch':
        return this.punch(rest);
      case 'blink':
        return this.blink();
      case 'grab':
        if (!this.giant) return 'error: not in Atlas form (hero atlas on)';
        if (rest.join(' ').includes('kaiju')) {
          const kj = this.wrestle.kaijuNear();
          if (!kj) return 'error: no Kaiju within 200 m';
          return kj.stunned ? this.wrestle.suplexNow() : this.wrestle.start();
        }
        return this.grab.grabNearest(pickKind(rest));
      case 'throw':
        if (!this.giant) return 'error: not in Atlas form';
        return this.grab.throwAt(rest);
      case 'gale':
      case 'breath':
      case 'blow': {
        if (!this.giant) return 'error: not in Atlas form';
        const sec = parseFloat(rest[0] ?? '');
        return this.gale.start(Number.isFinite(sec) ? sec : 4);
      }
      case 'wrestle':
      case 'grapple':
        if (!this.giant) return 'error: not in Atlas form';
        return this.wrestle.start();
      case 'suplex':
        if (!this.giant) return 'error: not in Atlas form';
        return this.wrestle.suplexNow();
      case 'cam': {
        this.cam = rest[0] === 'worm' ? 'worm' : 'chase';
        this.camSnap = true;
        return `atlas cam ${this.cam}`;
      }
      case 'ki': {
        const v = parseFloat(rest[0] ?? '');
        if (Number.isFinite(v)) this.ki = clamp(v, 0, 100);
        return `atlas ki ${Math.round(this.ki)} %`;
      }
      case 'status':
        return JSON.stringify(this.agentState());
      default:
        return 'error: hero atlas [on|off|stomp|punch <target>|grab <nearest ship|bus|car|plane|person|kaiju>|throw <target>|gale [s]|wrestle|suplex|blink|cam chase|worm|ki N|status]';
    }
  }

  agentState(): Record<string, unknown> {
    return {
      phase: this.phase,
      scale: +this.k.toFixed(2),
      heightM: Math.round(1.8 * 1.08 * this.k),
      ki: Math.round(this.ki),
      cam: this.cam,
      flying: this.flying,
      holding: this.grab.what,
      wrestle: this.wrestle.state(),
      gale: this.gale.on,
      stats: this.stats,
      last: this.last,
    };
  }
}

function pickKind(words: string[]): string {
  const w = words.join(' ');
  for (const k of ['ship', 'plane', 'bus', 'truck', 'car', 'person', 'people', 'top', 'tower']) if (w.includes(k)) return k;
  return 'any';
}

function turnToward(a: number, b: number, step: number): number {
  let d = b - a;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d < -Math.PI) d += Math.PI * 2;
  if (Math.abs(d) <= step) return b;
  return a + Math.sign(d) * step;
}

void DEG;
void KI;

declare module '../../core/events' {
  interface GameEvents {
    /** T8-N01 Atlas form beats (F11 voices them): growStart / column / growing / grown / step / hop / takeoff / stomp /
     *  swing / punch / cone / clap / grab / throw / grapple / suplex / slam / thrown / gale / galeEnd / shrink / small.
     *  position LOCAL (live temp: copy it), k = strength. */
    heroAtlas: { kind: string; position: THREE.Vector3; k: number };
  }
}
