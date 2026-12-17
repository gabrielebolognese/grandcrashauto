import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import { len2 } from '../../core/math';
import { warmMaterials } from '../../core/warm';
import type { DamageInput } from '../damage/types';
import type { GameContext, HudButtonHandle } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { HeroSystem } from '../hero/HeroSystem';
import type { HeroActionId, HeroCameraFn, HeroPower } from '../hero/types';
import { Cracks } from '../hero-forms/Cracks';
import { addRadialPetal } from '../hero-forms/Radial';
import { Capture, type OrbitFrame, radiusAt } from './Capture';
import { VX } from './config';
import { EyeVisuals } from './Eye';
import { FunnelMesh } from './Funnel';
import { Wall } from './Wall';
import { Whirlpool } from './Whirlpool';

const NAME = 'heroVortex';
export type VortexPhase = 'idle' | 'spinup' | 'alive' | 'tip' | 'spear' | 'wind';
type Src = 'key' | 'pad' | 'touch' | 'latch';
type Queued = { kind: 'burst' | 'spear' | 'eye' | 'drop'; at: THREE.Vector3 | null };

const UP = new THREE.Vector3(0, 1, 0);
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _p = new THREE.Vector3();
const _a = new THREE.Vector3();
const _f = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _qi = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const clamp = (x: number, a: number, b: number) => (x < a ? a : x > b ? b : x);
const smooth = (x: number) => {
  const t = clamp(x, 0, 1);
  return t * t * (3 - 2 * t);
};

declare module '../../core/events' {
  interface GameEvents {
    /** T8-N08: a Maelstrom beat (spinup / burst / spear / spearEnd / drop / eye / eyeOut / devil). LOCAL, shared temp. */
    'heroVortex.event': { kind: string; position: THREE.Vector3; r: number; captured: number };
  }
}

/**
 * T8-N08 · MAELSTROM: Kestrel spins a ki cyclone (base 30 × 160 m, × form: Gold 1.25, Blue 1.5, Violet 1.8, Atlas
 * 3.5) that lifts cars, traffic, people, debris, sky planes; over water it digs a whirlpool that drowns ships; the hero
 * walks it through the city from its eye, then Burst / Spear / Drop. A HeroPower (priority 28: it claims FIRE / ALT /
 * X / F only while the vortex lives) + the feature system (stepping in the FEATURE fixedUpdate, after the hero's step).
 * Everything LOCAL: base / camera / targets shifted in `shift()`, the meshes placed every frame.
 */
export class VortexSystem implements FeatureSystem {
  readonly name = NAME;
  readonly phone: boolean;
  phase: VortexPhase = 'idle';
  private t = 0;
  private src: Src | null = null;
  private srcT = 0;
  devil = false;
  // ── geometry (LOCAL) ──
  readonly base = new THREE.Vector3();
  private readonly prevBase = new THREE.Vector3();
  readonly vel = new THREE.Vector3();
  readonly axis = new THREE.Vector3(0, 1, 0);
  private readonly U = new THREE.Vector3(1, 0, 0);
  private readonly V = new THREE.Vector3(0, 0, 1);
  sizeK = 1;
  r0 = VX.r0;
  H = VX.h0;
  grow = 0;
  spinAng = 0;
  private spinRate = 0;
  readonly spin = 1;
  private eyeH = VX.eyeY;
  private time = 0;
  private walkTo: THREE.Vector3 | null = null;
  private readonly walkTarget = new THREE.Vector3();
  water = false;
  // ── spear ──
  private readonly spearDir = new THREE.Vector3(0, 0, 1);
  private readonly tipFrom = new THREE.Vector3();
  private readonly tipTo = new THREE.Vector3();
  /** Where he holds still while the funnel tips over (LOCAL). */
  private readonly heroHold = new THREE.Vector3();
  /** Where we posed him last step (a teleport / blink from outside = we let go). */
  private readonly lastPose = new THREE.Vector3();
  private posed = false;
  private filmT = 0;
  private spearDist = 0;
  private spearLen = VX.spearLen;
  private spearHitAt = 0;
  private spearSprayAt = 0;
  // ── the eye ──
  eye = false;
  private eyeK = 0;
  private idleT = 0;
  private mufT = 0;
  // ── camera ──
  private camOn = false;
  private readonly camPos = new THREE.Vector3();
  private readonly camLook = new THREE.Vector3();
  private camSnap = true;
  private fovKick = 0;
  // ── input ──
  private keyPrev = false;
  private padPrev = false;
  private padUntil = -1;
  private touchHeld = false;
  private touchPrev = false;
  private firePrev = false;
  private altPrev = false;
  private hintShown = false;
  private queued: Queued | null = null;
  private extOn = false;
  private slowT = -1;
  private poseT = -1;
  private dustT = 0;
  private glassK = 0;
  private lastGlass = 0;
  private lastCount = 0;
  // ── parts ──
  readonly capture: Capture;
  readonly wall: Wall;
  readonly pool: Whirlpool;
  private readonly funnel = new FunnelMesh();
  private readonly eyeVis = new EyeVisuals();
  private readonly cracks = new Cracks();
  private readonly frame: OrbitFrame;
  private removePower: (() => void) | null = null;
  private offs: (() => void)[] = [];
  private btns: HudButtonHandle[] = [];
  private readonly dmg: DamageInput = { position: new THREE.Vector3(), radius: 10, impulse: 20, kind: 'impact', source: 'hero.vortex', falloff: 'smooth' };
  last = '';
  stats = { spins: 0, devils: 0, bursts: 0, spears: 0, drops: 0, eyes: 0, maxHeld: 0 };

  readonly power: HeroPower = {
    id: NAME,
    priority: 28,
    onAction: (a, ph) => this.onAction(a, ph),
    onReset: () => this.endNow(),
    onHardReset: () => this.endNow(),
    command: (args, raw) => (args[0] === 'vortex' || args[0] === 'maelstrom' ? this.command(args.slice(1), raw) : null),
    status: (out) => {
      out.vortex = this.phase === 'idle' ? null : { phase: this.phase, r: Math.round(this.r0), held: this.capture.count, eye: this.eye };
    },
  };

  constructor(readonly ctx: GameContext) {
    this.phone = !!ctx.quality?.isMobile;
    this.capture = new Capture(ctx, this.phone);
    this.wall = new Wall(ctx);
    this.pool = new Whirlpool(ctx);
    this.frame = { base: this.base, axis: this.axis, U: this.U, V: this.V, r0: this.r0, H: this.H, spin: this.spin, sway: 1, time: 0, rise: true, vel: this.vel };
    this.registerInput();
    addRadialPetal({ id: 'vortex', label: 'MAELSTROM', icon: '🌀', color: '#9fd8ff', pick: () => this.say(this.start('latch')) });
  }

  hero(): HeroSystem | null {
    const h = this.ctx.features.hero;
    return h instanceof HeroSystem ? h : null;
  }
  private atlasGiant(): boolean {
    return !!this.ctx.features.heroAtlas?.giant;
  }
  get alive(): boolean {
    return this.phase === 'alive';
  }
  get busy(): boolean {
    return this.phase !== 'idle';
  }

  /** Size multiplier by form (Atlas 3.5 × beats every form). */
  formK(): number {
    if (this.devil) return 0.22;
    if (this.atlasGiant()) return VX.kAtlas;
    const f = this.hero()?.state.form ?? 'base';
    return f === 'gold' ? VX.kGold : f === 'blue' ? VX.kBlue : f === 'violet' ? VX.kViolet : 1;
  }

  // ───────────────────────────── lifecycle ─────────────────────────────
  init(): void {
    const ctx = this.ctx;
    ctx.engine.scene.add(this.funnel.mesh, this.pool.mesh, this.eyeVis.disc, this.eyeVis.rays, this.cracks.mesh);
    this.cracks.mesh.userData.owner = NAME;
    try {
      warmMaterials(ctx, [
        { material: this.funnel.material, geometry: this.funnel.mesh.geometry },
        { material: this.pool.material, geometry: this.pool.mesh.geometry },
        { material: this.eyeVis.discMat, geometry: this.eyeVis.disc.geometry },
        { material: this.eyeVis.rayMat, geometry: this.eyeVis.rays.geometry },
        { material: this.cracks.material },
      ]);
    } catch (err) {
      reportError('[heroVortex] warm-up failed', err);
    }
    this.offs.push(
      ctx.events.on('originShift', ({ delta }) => this.shift(delta.x, delta.z)),
      ctx.events.on('physicsBudget.cleanup', () => {
        if (this.phase !== 'idle') this.endNow();
      }),
    );
    const h = this.hero();
    if (h && !this.removePower) this.removePower = h.addPower(this.power);
  }

  dispose(): void {
    this.endNow();
    for (const f of this.offs) f();
    this.offs = [];
    for (const b of this.btns) b.remove();
    this.btns = [];
    const rp = this.removePower;
    this.removePower = null;
    rp?.();
    this.capture.dispose();
    this.pool.dispose();
    this.funnel.dispose();
    this.eyeVis.dispose();
    this.cracks.dispose();
  }

  private shift(dx: number, dz: number): void {
    for (const v of [this.base, this.prevBase, this.camPos, this.camLook, this.walkTarget, this.tipFrom, this.tipTo, this.heroHold, this.lastPose]) {
      v.x -= dx;
      v.z -= dz;
    }
    this.capture.shift(dx, dz);
    this.wall.shift(dx, dz);
  }

  // ───────────────────────────── input ─────────────────────────────
  private registerInput(): void {
    const { input, ui } = this.ctx;
    const H = ['hero'] as const;
    input.registerAction('heroVortex.spin', { label: 'Maelstrom: hold = spin up the ki cyclone (fire = Spear, alt = Burst, release = Drop)', keys: ['KeyM'], modes: H, kind: 'hold' });
    const add = (b: HudButtonHandle | null | undefined) => b && this.btns.push(b);
    const heroOk = () => {
      const h = this.hero();
      return !!h && h.active;
    };
    add(ui.addButton({
      id: 'heroVortex.spin', slot: 'r4', label: 'VORTEX', icon: '🌀', modes: H, touchOnly: true, priority: 4,
      // the hero stopped (or spinning one already): BLINK keeps r4 while he flies
      visible: () => {
        if (!heroOk() || this.src === 'latch') return false;
        if (this.phase === 'spinup' || this.phase === 'alive') return true;
        const h = this.hero()!;
        return this.phase === 'idle' && h.state.speed < 8 && !this.ctx.features.heroGround?.busy && !h.state.grabbing;
      },
      onHold: (d) => (this.touchHeld = d),
      active: () => this.phase === 'spinup' || this.phase === 'alive',
      progress: () => (this.phase === 'spinup' ? clamp(this.t / VX.spinUpS, 0, 1) : -1),
    }));
    add(ui.addButton({
      id: 'heroVortex.drop', slot: 'r4', label: 'DROP', icon: '⤓', modes: H, touchOnly: true, priority: 4,
      visible: () => heroOk() && this.src === 'latch' && (this.phase === 'spinup' || this.phase === 'alive'),
      onPress: () => this.say(this.drop()),
    }));
    add(ui.addButton({
      id: 'heroVortex.spear', slot: 'r1', label: 'SPEAR', icon: '🌪', modes: H, touchOnly: true, priority: 6,
      visible: () => heroOk() && this.phase === 'alive',
      onPress: () => this.say(this.spear(null)),
    }));
    add(ui.addButton({
      id: 'heroVortex.burst', slot: 'r2', label: 'BURST', icon: '💥', modes: H, touchOnly: true, priority: 6,
      visible: () => heroOk() && this.phase === 'alive',
      onPress: () => this.say(this.burst()),
    }));
  }

  private onAction(a: HeroActionId, ph: 'press' | 'release'): boolean {
    const inp = this.ctx.input;
    // the pad chord (D-pad ↑ + →): its own buttons' meanings are swallowed while it is down and 0.6 s after
    const chord = inp.padDown('SPECIAL3') && inp.padDown('SPECIAL2');
    if ((a === 'blink' || a === 'formNext' || a === 'orb') && (chord || this.ctx.engine.time < this.padUntil || (a === 'blink' && ph === 'press' && inp.padDown('SPECIAL3')))) return true;
    if (this.phase === 'idle' || this.phase === 'wind') return false;
    switch (a) {
      case 'fire':
      case 'alt':
      case 'blast':
        // read as edges in uiUpdate (one source for mouse / pad / touch)
        return true;
      case 'burst':
        if (ph === 'press' && this.phase === 'alive') this.say(this.burst());
        return true;
      case 'interact':
        if (ph === 'press') this.say(this.drop());
        return true;
      case 'form1':
      case 'form2':
      case 'form3':
      case 'formNext':
      case 'powerMenu':
        return false;
      default:
        // blink / slam / grab / dash / orb / puppet: he is busy holding a storm
        return true;
    }
  }

  /** Per frame (every state): M / the pad chord / the touch button, FIRE / ALT edges, the eye, timers, visuals. */
  uiUpdate(realDt: number): void {
    const ctx = this.ctx;
    const h = this.hero();
    const active = !!h && h.active && (ctx.game.mode as string) === 'hero' && ctx.game.state === 'driving';
    if (this.slowT >= 0) {
      this.slowT -= realDt;
      if (this.slowT < 0) ctx.game.holdTimeScale(NAME, null);
    }
    this.cracks.update(realDt);
    if (this.poseT >= 0) {
      this.poseT -= realDt;
      if (this.poseT < 0 && !this.extOn) h?.pose(null);
    }
    const inp = ctx.input;
    const key = active && inp.held('heroVortex.spin');
    const pad = active && inp.padDown('SPECIAL3') && inp.padDown('SPECIAL2');
    const touch = active && this.touchHeld;
    if (pad) this.padUntil = ctx.engine.time + 0.6;
    if (active && this.phase === 'idle') {
      if (key && !this.keyPrev) this.say(this.start('key'));
      else if (pad && !this.padPrev) this.say(this.start('pad'));
      else if (touch && !this.touchPrev) this.say(this.start('touch'));
    }
    this.keyPrev = key;
    this.padPrev = pad;
    this.touchPrev = touch;
    if (active && (this.phase === 'spinup' || this.phase === 'alive') && this.src) {
      this.srcT += realDt;
      const s = this.src;
      const held = s === 'key' ? key : s === 'pad' ? active && (inp.padDown('SPECIAL3') || inp.padDown('SPECIAL2')) : s === 'touch' ? touch : true;
      if (!held) {
        if (this.phase === 'spinup' && this.srcT < VX.tapS && this.capture.count === 0 && !this.devil) this.startDevil();
        else if (!this.devil) this.say(this.drop());
        this.src = this.devil ? null : this.src;
      }
      // FIRE / ALT edges (mouse, pad RB / LB, phone FIRE / ALT)
      const fh = inp.held('weapon.fire');
      const ah = inp.held('weapon.alt');
      if (this.phase === 'alive' && !this.devil) {
        if (fh && !this.firePrev) this.say(this.spear(null));
        else if (ah && !this.altPrev) this.say(this.burst());
      }
      this.firePrev = fh;
      this.altPrev = ah;
    } else {
      this.firePrev = active && inp.held('weapon.fire');
      this.altPrev = active && inp.held('weapon.alt');
    }
    // ── the eye: alive + no input for 2 s (or forced): calm, sky hole, muffled roar, slow-mo ──
    if (this.phase === 'alive' && !this.devil && active) {
      const st = inp.state;
      const busy = Math.abs(st.moveX) > 0.15 || Math.abs(st.moveY) > 0.15 || st.up > 0.2 || st.down > 0.2 || Math.abs(st.lookX) > 0.0005 || Math.abs(st.lookY) > 0.0005 || st.boost || inp.held('weapon.fire') || inp.held('weapon.alt');
      if (busy) {
        this.idleT = 0;
        if (this.eye) this.exitEye(true);
      } else {
        this.idleT += realDt;
        if (!this.eye && this.idleT >= VX.eyeIdleS) this.enterEye();
      }
    } else if (this.eye) this.exitEye(false);
    // the eye's look: fades, the muffle kept up
    this.eyeK += ((this.eye ? 1 : 0) - this.eyeK) * Math.min(1, realDt * (this.eye ? 1.2 : 3));
    if (this.eye) {
      this.mufT -= realDt;
      if (this.mufT <= 0) {
        this.mufT = 0.25;
        try {
          ctx.audio.cineMix?.muffle(0.45, VX.eyeCutoff, 9);
        } catch {
          /* audio */
        }
      }
    }
    // sound: the roar (distance-weighted), clatter of what it eats
    const snd = ctx.audio.cineVortex;
    if (snd) {
      const live = this.phase !== 'idle' ? (this.phase === 'wind' ? Math.max(0, 1 - this.t / VX.windDownS) : this.grow) : 0;
      let w = 0;
      if (live > 0) {
        _p.copy(this.base).addScaledVector(this.axis, this.H * 0.3);
        const d = ctx.engine.camera.position.distanceTo(_p);
        w = clamp((this.r0 * 2.5) / Math.max(1, d), 0, 1);
        w = Math.sqrt(w) * Math.min(1, 0.4 + this.sizeK * 0.4);
      }
      snd.roar(live * w * (this.devil ? 0.35 : 1), clamp(this.spinRate / 2.2, 0, 1), this.eyeK);
      const n = this.capture.count;
      if (n > 0 && w > 0.05) {
        _p.copy(this.base).addScaledVector(this.axis, this.H * 0.25);
        snd.clatter(_p, this.wall.stats.glass > this.lastGlass ? 'glass' : this.capture.lastKind, realDt);
      }
      if (this.wall.stats.glass > this.lastGlass) this.glassK = 1;
      this.lastGlass = this.wall.stats.glass;
    }
    this.glassK = Math.max(0, this.glassK - realDt * 0.4);
    // the camera slot: another shot ended → ours comes back
    if (h && this.phase !== 'idle') {
      this.camOn = h.cam.override === this.camFn;
      const want = !this.devil && (this.phase !== 'spinup' || this.t > VX.tapS || this.src === 'latch');
      if (want && !this.camOn && !h.cameraBusy) {
        h.cameraOverride(this.camFn);
        this.camOn = true;
      }
    }
    this.fovKick = Math.max(0, this.fovKick - realDt * 25);
  }

  private say(msg: string): void {
    if (!msg) return;
    this.last = msg;
    if (msg.startsWith('error:') || msg.startsWith('🌀')) this.ctx.events.emit('toast', { text: msg.replace(/^error: /, '🌀 '), ms: 1800 });
  }

  // ───────────────────────────── phases ─────────────────────────────
  /** Spin up (key / pad / touch = held; latch = until drop / burst / spear / off). */
  start(src: Src): string {
    const ctx = this.ctx;
    const h = this.hero();
    if (!h || !h.active) return 'error: become the hero first (become hero)';
    if (this.phase !== 'idle') {
      if (src === 'latch') this.src = 'latch';
      return `vortex: already ${this.phase}`;
    }
    if (ctx.features.heroGround?.busy) return 'error: put the slab down first';
    if (h.state.grabbing) return 'error: let go of what you hold first';
    const at = ctx.features.heroAtlas;
    if (at && at.phase !== 'idle' && !at.giant) return 'error: wait for the Atlas change';
    this.devil = false;
    this.src = src;
    this.srcT = 0;
    this.phase = 'spinup';
    this.t = 0;
    this.grow = 0;
    this.spinRate = 0;
    this.water = false;
    this.walkTo = null;
    this.queued = null;
    this.eye = false;
    this.idleT = 0;
    this.camSnap = true;
    this.axis.copy(UP);
    this.frameBasis();
    this.sizeK = this.formK();
    this.r0 = VX.r0 * this.sizeK;
    this.H = VX.h0 * this.sizeK;
    // the base = the ground (or water) under him; he stays about where he is in the eye
    const p = h.state.position;
    this.base.set(p.x, this.floor(p.x, p.z), p.z);
    this.prevBase.copy(this.base);
    this.vel.set(0, 0, 0);
    this.eyeH = clamp((p.y - this.base.y) / this.H, 0.12, 0.8);
    this.wall.reset();
    if (!this.atlasGiant()) {
      h.external(NAME, true);
      this.extOn = true;
      h.pose('powerUp', false);
      _q.identity();
      h.bodyFrame?.(_q, h.state.yaw, 0);
    }
    // the ground answers: a crack ring (not on water)
    if (!this.pool.waterUnder(this.base.x, this.base.z)) {
      const ki = h.kiColor;
      const hex = (Math.round(clamp(ki[0], 0, 1) * 255) << 16) | (Math.round(clamp(ki[1], 0, 1) * 255) << 8) | Math.round(clamp(ki[2], 0, 1) * 255);
      this.cracks.start(this.base, this.r0 * 1.3, hex || 0xffa040, 1, 2.6, 18);
    }
    ctx.audio.cineVortex?.spinUp(this.base, this.sizeK);
    this.emit('spinup');
    this.stats.spins++;
    if (!this.hintShown && ctx.input.lastDevice === 'keyboard') {
      this.hintShown = true;
      ctx.events.emit('toast', { text: '🌀 MAELSTROM · WASD walk it · Space / Ctrl raise / lower · left mouse SPEAR · right mouse BURST · let go of M = DROP', ms: 4200 });
    }
    return `vortex: spinning up (${Math.round(this.r0)} m × ${Math.round(this.H)} m)`;
  }

  /** A tap with nothing around: a small cosmetic dust devil (2 s), then it dies. */
  private startDevil(): void {
    this.devil = true;
    this.sizeK = 0.22;
    this.t = Math.min(this.t, 0.3);
    this.stats.devils++;
    this.releaseHero();
    const h = this.hero();
    if (h && h.cam.override === this.camFn) h.cameraOverride(null);
    this.camOn = false;
    this.emit('devil');
  }

  /** Burst: everything out in a ring at 55–90 m/s, F01 ring blast + F02 wave, slow-mo, a stinger. */
  burst(): string {
    if (this.phase === 'spinup') {
      this.queued = { kind: 'burst', at: null };
      return 'vortex: burst queued (spinning up)';
    }
    if (this.phase !== 'alive') return 'error: no vortex to burst (hero vortex on)';
    const ctx = this.ctx;
    const h = this.hero();
    const fromEye = this.eye;
    if (this.eye) this.exitEye(true);
    const k = Math.sqrt(Math.max(1, h?.damageScale?.() ?? 1)) * 0.5 + 0.5;
    const n = this.capture.burst(this.syncFrame(), k);
    this.pool.releaseAll(true, this.base.x, this.base.z);
    const R = this.r0;
    const big = this.sizeK >= 2;
    _p.copy(this.base);
    _p.y += 2;
    try {
      ctx.fx.blast?.({ position: _p, tier: big ? 'huge' : 'medium', damage: true, radius: R * 1.1, fireball: R * 0.12, source: 'hero.vortex', impulse: 22, fires: false });
    } catch (err) {
      reportError('[heroVortex] burst blast failed', err);
    }
    try {
      const hp = h ? h.state.position : this.base;
      ctx.features.shockwave?.spawn({ position: hp, tier: big ? 'huge' : 'medium', source: 'hero.vortex', damage: false, strength: 0.8 });
    } catch {
      /* f02 */
    }
    this.dustRing(R * 1.2, 18, 1.6);
    try {
      (ctx.npcs as unknown as { ragdollBlast?(c: THREE.Vector3, r: number, s: number): number }).ragdollBlast?.(this.base, R * 1.6, 16);
    } catch {
      /* npcs */
    }
    this.slow(VX.burstSlow, VX.burstSlowS);
    this.stinger(big ? 'choir' : 'hit');
    ctx.audio.cineVortex?.burst(_p, this.sizeK);
    void fromEye;
    h?.fovPunch?.(10);
    h?.shake?.(0.7);
    ctx.events.emit('vibrate', { pattern: [40, 30, 200] });
    this.emit('burst');
    this.stats.bursts++;
    this.wind();
    // the release pose (held 0.9 s real, then automatic again)
    h?.pose('powerBurst', false);
    this.poseT = 0.9;
    return `🌀 BURST: ${n} things thrown out at up to ${Math.round(VX.burstOutMax * k * 3.6)} km/h`;
  }

  /** Drop: the orbits stop, everything falls round him (× 0.4 of its orbit speed). */
  drop(): string {
    if (this.phase !== 'spinup' && this.phase !== 'alive') return this.phase === 'idle' ? 'error: no vortex' : `vortex: ${this.phase}`;
    const ctx = this.ctx;
    if (this.eye) this.exitEye(true);
    const n = this.capture.drop(this.syncFrame(), 1 / 60);
    this.pool.releaseAll(false);
    this.dustRing(this.r0, 10, 0.8);
    ctx.audio.cineVortex?.drop(this.base, this.sizeK);
    this.emit('drop');
    this.stats.drops++;
    this.wind();
    return `vortex: dropped ${n}`;
  }

  /** Spear: tip the funnel over toward the crosshair (or `at`, LOCAL) and fire it as a horizontal drill. */
  spear(at: THREE.Vector3 | null): string {
    if (this.phase === 'spinup') {
      this.queued = { kind: 'spear', at: at ? at.clone() : null };
      return 'vortex: spear queued (spinning up)';
    }
    if (this.phase !== 'alive') return 'error: no vortex to throw (hero vortex on)';
    const ctx = this.ctx;
    const h = this.hero();
    if (!h) return 'error: no hero';
    if (this.eye) this.exitEye(true);
    const s = h.state;
    const from = _a.copy(s.position);
    this.heroHold.copy(from);
    let target: THREE.Vector3;
    if (at) target = _p.copy(at);
    else {
      const t = h.aimNow?.() ?? h.target;
      if (t && t.distance > 30) target = _p.copy(t.point);
      else {
        const cp = Math.cos(s.pitch);
        target = _p.set(from.x + Math.sin(s.yaw) * cp * 600, from.y + Math.sin(s.pitch) * 600, from.z + Math.cos(s.yaw) * cp * 600);
      }
    }
    _f.subVectors(target, from);
    if (_f.lengthSq() < 1) _f.set(Math.sin(s.yaw), 0, Math.cos(s.yaw));
    _f.normalize();
    // a drill, not a mortar: mostly level
    _f.y = clamp(_f.y, -0.3, 0.45);
    this.spearDir.copy(_f.normalize());
    this.spearLen = this.atlasGiant() ? VX.spearLenAtlas : VX.spearLen * Math.sqrt(this.sizeK);
    this.tipFrom.copy(this.base);
    // the head starts in front of him at his height (the base of the funnel swings up to him)
    this.tipTo.copy(from).addScaledVector(this.spearDir, this.r0 * 0.8);
    const fl = this.floor(this.tipTo.x, this.tipTo.z) + this.r0 * 0.35 + 2;
    if (this.tipTo.y < fl) this.tipTo.y = fl;
    this.phase = 'tip';
    this.t = 0;
    this.spearDist = 0;
    this.spearHitAt = 0;
    this.spearSprayAt = 0;
    this.pool.releaseAll(true, this.base.x, this.base.z);
    h.pose('fireBeam', true);
    h.fovPunch?.(8);
    ctx.audio.cineVortex?.spear(this.tipTo, this.sizeK);
    this.emit('spear');
    this.stats.spears++;
    return `🌀 SPEAR: ${this.capture.count} things fired ${Math.round(this.spearLen)} m`;
  }

  private spearFire(): void {
    const h = this.hero();
    // the hero recoils (20 m back) and is his own again
    this.releaseHero();
    if (h && !this.atlasGiant()) {
      _v.copy(this.spearDir).multiplyScalar(-VX.spearRecoil * 1.6);
      _v.y = Math.max(_v.y, 2);
      h.teleport(h.state.position, _v);
    }
    this.phase = 'spear';
    this.t = 0;
    this.slow(0.6, 0.35);
  }

  private spearEnd(): void {
    const ctx = this.ctx;
    const head = this.base;
    const n = this.capture.throwAlong(this.syncFrame(), this.spearDir, 70);
    const big = this.sizeK >= 2;
    try {
      ctx.fx.blast?.({ position: _p.copy(head), velocity: _v.copy(this.spearDir).multiplyScalar(40), tier: big ? 'huge' : 'medium', damage: true, radius: this.r0 * 1.2, fireball: this.r0 * 0.15, source: 'hero.vortex', fires: false });
    } catch (err) {
      reportError('[heroVortex] spear end blast failed', err);
    }
    try {
      ctx.features.shockwave?.spawn({ position: head, tier: big ? 'huge' : 'medium', source: 'hero.vortex', damage: false, strength: 0.7 });
    } catch {
      /* f02 */
    }
    ctx.audio.cineVortex?.burst(head, this.sizeK * 0.8);
    this.stinger(big ? 'choir' : 'hit');
    this.emit('spearEnd');
    this.last = `spear ended ${Math.round(this.spearDist)} m out: ${n} things thrown on`;
    this.wind();
  }

  /** Release → wind-down (the funnel shrinks / fades 1.5 s; he is his own again). */
  private wind(): void {
    this.releaseHero();
    this.phase = 'wind';
    this.t = 0;
    this.src = null;
    this.queued = null;
    this.walkTo = null;
  }

  private releaseHero(): void {
    const h = this.hero();
    if (!h) return;
    if (this.extOn) {
      h.external(NAME, false);
      h.bodyFrame?.(null);
      this.extOn = false;
    }
    this.posed = false;
    h.pose(null);
  }

  /** Everything off now (R, Become away, cleanup, dispose): held things fall where they are. */
  endNow(): void {
    if (this.phase === 'idle' && !this.extOn && !this.camOn) return;
    if (this.eye) this.exitEye(false);
    this.capture.clear();
    this.pool.releaseAll(false);
    this.releaseHero();
    const h = this.hero();
    if (h && h.cam.override === this.camFn) h.cameraOverride(null);
    this.camOn = false;
    this.ctx.game.holdTimeScale(NAME, null);
    this.slowT = -1;
    this.phase = 'idle';
    this.src = null;
    this.devil = false;
    this.queued = null;
    this.walkTo = null;
    this.grow = 0;
    this.funnel.mesh.visible = false;
    this.pool.on = false;
    this.cracks.hide();
  }

  // ───────────────────────────── the eye ─────────────────────────────
  enterEye(): string {
    if (this.phase === 'spinup') {
      this.queued = { kind: 'eye', at: null };
      return 'vortex: eye queued (spinning up)';
    }
    if (this.phase !== 'alive' || this.devil) return 'error: no vortex (hero vortex on)';
    if (this.eye) return 'vortex: already in the eye';
    const ctx = this.ctx;
    this.eye = true;
    this.mufT = 0;
    ctx.game.holdTimeScale(`${NAME}.eye`, VX.eyeSlow);
    ctx.ui.setCinematic(NAME, true);
    this.emit('eye');
    this.stats.eyes++;
    return 'vortex: the eye (calm; any input = the roar slams back)';
  }

  private exitEye(slam: boolean): void {
    if (!this.eye) return;
    const ctx = this.ctx;
    this.eye = false;
    this.idleT = 0;
    ctx.game.holdTimeScale(`${NAME}.eye`, null);
    ctx.ui.setCinematic(NAME, false);
    try {
      // the muffle ends now: the roar slams back in
      ctx.audio.cineMix?.muffle(0.05, 8000, 0);
    } catch {
      /* audio */
    }
    if (slam) {
      const h = this.hero();
      h?.fovPunch?.(9);
      h?.shake?.(0.35);
      try {
        ctx.audio.cineVortex?.spinUp(this.base, this.sizeK * 0.6);
      } catch {
        /* audio */
      }
    }
    this.emit('eyeOut');
  }

  // ───────────────────────────── stepping ─────────────────────────────
  /** Fixed step (after the hero's controller step): phases, movement, capture, wall, water. */
  fixedUpdate(dt: number): void {
    if (this.phase === 'idle') return;
    const ctx = this.ctx;
    const h = this.hero();
    if (!h) {
      this.endNow();
      return;
    }
    // something moved him far away (a teleport, a command flight): the storm lets go
    if (this.extOn && this.posed && h.state.position.distanceToSquared(this.lastPose) > Math.max(80, this.H * 0.6) ** 2) {
      this.say(this.drop());
      this.posed = false;
      return;
    }
    this.time += dt;
    this.t += dt;
    this.prevBase.copy(this.base);
    // the size follows the form (a transformation mid-storm grows it)
    const kWant = this.formK();
    this.sizeK += (kWant - this.sizeK) * Math.min(1, dt * 1.5);
    this.r0 = VX.r0 * this.sizeK;
    this.H = VX.h0 * this.sizeK;
    try {
      switch (this.phase) {
        case 'spinup':
          this.stepSpinUp(dt, h);
          break;
        case 'alive':
          this.stepAlive(dt, h);
          break;
        case 'tip':
          this.stepTip(dt, h);
          break;
        case 'spear':
          this.stepSpear(dt);
          break;
        case 'wind':
          this.stepWind(dt);
          break;
      }
    } catch (err) {
      reportError('[heroVortex] step failed', err);
      this.endNow();
    }
    this.stats.maxHeld = Math.max(this.stats.maxHeld, this.capture.count);
    this.lastCount = this.capture.count;
  }

  private stepSpinUp(dt: number, h: HeroSystem): void {
    const S = this.devil ? VX.devilS * 0.5 : VX.spinUpS;
    const u = clamp(this.t / S, 0, 1);
    this.grow = smooth(u);
    this.spinRate = 2.2 * u;
    this.spinAng += this.spinRate * dt * this.spin;
    if (!this.devil) {
      this.move(dt, h, 0.4);
      this.eyeH += (VX.eyeY - this.eyeH) * Math.min(1, dt * 0.8);
      this.poseHero(dt, h, true);
      const f = this.syncFrame();
      f.rise = true;
      this.capture.step(dt, f, this.grow > 0.45);
      this.water = this.pool.step(dt, this.base.x, this.base.z, this.r0, this.grow > 0.5, this.spin);
      if (this.grow > 0.5) this.wall.step(dt, this.base, this.r0, this.H, this.spin, this.sizeK);
    }
    if (u >= 1) {
      if (this.devil) {
        if (this.t >= VX.devilS) this.wind();
        return;
      }
      this.phase = 'alive';
      this.t = 0;
      h.pose(null);
      const q = this.queued;
      this.queued = null;
      if (q) {
        if (q.kind === 'burst') this.say(this.burst());
        else if (q.kind === 'spear') this.say(this.spear(q.at));
        else if (q.kind === 'eye') this.say(this.enterEye());
        else this.say(this.drop());
      }
    }
  }

  private stepAlive(dt: number, h: HeroSystem): void {
    this.filmT -= dt;
    if (this.filmT <= 0) {
      this.filmT = 3;
      try {
        (this.ctx.npcs as unknown as { film?(p: THREE.Vector3, force?: boolean, near?: number, far?: number): number }).film?.(this.base, true, this.r0 * 2.2, 420);
      } catch {
        /* npcs */
      }
    }
    this.grow = 1;
    this.spinRate = 2.2;
    this.spinAng += this.spinRate * dt * this.spin;
    this.move(dt, h, 1);
    this.poseHero(dt, h, false);
    const f = this.syncFrame();
    f.rise = true;
    this.capture.step(dt, f, true);
    this.water = this.pool.step(dt, this.base.x, this.base.z, this.r0, true, this.spin);
    this.wall.step(dt, this.base, this.r0, this.H, this.spin, this.sizeK);
  }

  private stepTip(dt: number, h: HeroSystem): void {
    const u = smooth(this.t / VX.spearTipS);
    // the axis swings from up to −dir (the narrow end leads), the base swings up to in front of him
    _v.copy(this.spearDir).negate();
    _q.setFromUnitVectors(UP, _v);
    _qi.identity().slerp(_q, u);
    this.axis.copy(UP).applyQuaternion(_qi).normalize();
    this.frameBasis();
    this.base.lerpVectors(this.tipFrom, this.tipTo, u);
    this.vel.subVectors(this.base, this.prevBase).multiplyScalar(1 / Math.max(1e-4, dt));
    this.spinRate = 3;
    this.spinAng += this.spinRate * dt * this.spin;
    if (this.extOn) {
      // he holds still, arms out, while the storm swings over in front of him
      _v.set(0, 0, 0);
      h.setPose(this.heroHold, _v, Math.max(0, this.heroHold.y - this.floor(this.heroHold.x, this.heroHold.z)));
      this.lastPose.copy(this.heroHold);
      _q.identity();
      h.bodyFrame?.(_q, Math.atan2(this.spearDir.x, this.spearDir.z), 0);
    }
    const f = this.syncFrame();
    f.rise = false;
    this.capture.step(dt, f, false);
    if (this.t >= VX.spearTipS) this.spearFire();
  }

  private stepSpear(dt: number): void {
    const ctx = this.ctx;
    const step = VX.spearSpeed * dt;
    this.axis.copy(this.spearDir).negate();
    this.frameBasis();
    this.base.addScaledVector(this.spearDir, step);
    // never under the ground (it skims it)
    const fl = this.floor(this.base.x, this.base.z) + this.r0 * 0.35 + 2;
    if (this.base.y < fl) this.base.y = fl;
    this.vel.copy(this.spearDir).multiplyScalar(VX.spearSpeed);
    this.spearDist += step;
    this.spinRate = 3.4;
    this.spinAng += this.spinRate * dt * this.spin;
    const f = this.syncFrame();
    f.rise = false;
    this.capture.step(dt, f, true);
    // along its path: D01 'impact' radius 0.8 r every 8 m, glass, trees, people
    if (this.spearDist >= this.spearHitAt) {
      this.spearHitAt = this.spearDist + VX.spearHitEvery;
      const D = ctx.damage;
      if (D) {
        const di = this.dmg;
        di.position.copy(this.base);
        di.radius = this.r0 * 0.8;
        di.impulse = 18 + 6 * this.sizeK;
        di.damage = 90 * this.sizeK;
        di.velocity = _v.copy(this.spearDir).multiplyScalar(40);
        try {
          D.apply(di);
        } catch (err) {
          reportError('[heroVortex] spear damage failed', err);
        }
      }
      try {
        ctx.glass?.shatterAt(this.base, this.r0 * 0.9);
        if ((this.spearHitAt | 0) % 24 < VX.spearHitEvery) ctx.terrain?.blastTrees?.(this.base, this.r0 * 0.6);
        (ctx.npcs as unknown as { ragdollBlast?(c: THREE.Vector3, r: number, s: number): number }).ragdollBlast?.(this.base, this.r0, 14);
        ctx.ragdolls?.alongSegment?.(this.base, this.spearDir, VX.spearHitEvery * 2, this.r0 * 0.8, 40);
      } catch {
        /* d06 / terrain / c03 */
      }
      // sky planes the drill meets are taken along
      const sky = ctx.skyTraffic;
      if (sky) {
        for (const p of sky.all()) {
          if (p.hit || p.gone || p.ctrl) continue;
          if (p.pos.distanceToSquared(this.base) > this.r0 * this.r0 * 2.2) continue;
          this.capture.takePlane(p, f);
        }
      }
    }
    // over water: a spray trench
    const wy = this.pool.waterUnder(this.base.x, this.base.z);
    if (wy !== null && this.base.y - wy < this.r0 * 1.2) {
      try {
        _p.set(this.base.x, wy, this.base.z);
        ctx.fx.spraySheet?.(_p, this.vel, 1);
        if (this.spearDist >= this.spearSprayAt) {
          this.spearSprayAt = this.spearDist + 30;
          ctx.fx.splash?.({ position: _p, velocity: _v.set(0, 22, 0), size: this.r0 * 0.4 });
        }
      } catch {
        /* fx */
      }
    }
    if (this.spearDist >= this.spearLen) this.spearEnd();
  }

  private stepWind(dt: number): void {
    const u = clamp(this.t / VX.windDownS, 0, 1);
    this.grow = Math.min(this.grow, 1 - smooth(u));
    this.spinRate *= Math.exp(-dt * 1.2);
    this.spinAng += this.spinRate * dt * this.spin;
    this.pool.on = false;
    // anything left (a dust devil) goes
    if (this.capture.count) this.capture.drop(this.syncFrame(), dt);
    if (u >= 1) {
      const h = this.hero();
      if (h && h.cam.override === this.camFn) h.cameraOverride(null);
      this.camOn = false;
      this.phase = 'idle';
      this.devil = false;
      this.funnel.mesh.visible = false;
      this.axis.copy(UP);
      this.frameBasis();
    }
  }

  /** Walk the base (WASD / stick relative to the look, Shift boost; `walk` commands steer it). Atlas walks himself. */
  private move(dt: number, h: HeroSystem, k: number): void {
    const ctx = this.ctx;
    if (this.atlasGiant()) {
      const p = h.state.position;
      this.base.set(p.x, this.floor(p.x, p.z), p.z);
      this.vel.copy(h.state.velocity);
      this.vel.y = 0;
      return;
    }
    const st = ctx.input.state;
    const s = h.state;
    let wx = 0, wz = 0, top = VX.walk;
    if (this.walkTo) {
      const dx = this.walkTarget.x - this.base.x, dz = this.walkTarget.z - this.base.z;
      const d = len2(dx, dz);
      if (d < 6) this.walkTo = null;
      else {
        wx = dx / d;
        wz = dz / d;
        top = d > 300 ? VX.boost : VX.walk;
      }
    }
    if (!this.walkTo && ctx.game.state === 'driving' && !this.eye) {
      const keyTurn = !document.pointerLockElement && ctx.input.lastDevice === 'keyboard';
      const mx = keyTurn ? 0 : st.moveX, my = st.moveY;
      const fx = Math.sin(s.yaw), fz = Math.cos(s.yaw);
      wx = fx * my - fz * mx;
      wz = fz * my + fx * mx;
      const wl = len2(wx, wz);
      if (wl > 1) {
        wx /= wl;
        wz /= wl;
      }
      if (st.boost) top = VX.boost;
      // Space / Ctrl: the hero climbs / sinks in the eye
      const dy = (st.up > 0.5 ? 1 : 0) - (st.down > 0.5 ? 1 : 0);
      if (dy) this.eyeH = clamp(this.eyeH + (dy * VX.climb * dt) / this.H, 0.15, 0.8);
    }
    const a = VX.accel * dt * k;
    const dvx = wx * top - this.vel.x, dvz = wz * top - this.vel.z;
    const dl = len2(dvx, dvz);
    const kk = dl > a ? a / dl : 1;
    this.vel.x += dvx * kk;
    this.vel.z += dvz * kk;
    this.vel.y = 0;
    this.base.x += this.vel.x * dt;
    this.base.z += this.vel.z * dt;
    const g = this.floor(this.base.x, this.base.z);
    this.base.y += (g - this.base.y) * Math.min(1, dt * 4);
  }

  /** The hero in the eye (external): at eyeH × H up the axis, turning slowly (spinning while it forms). */
  private poseHero(dt: number, h: HeroSystem, spinning: boolean): void {
    if (!this.extOn) return;
    const y = this.eyeH * this.H * Math.max(0.35, this.grow);
    _p.copy(this.base).addScaledVector(this.axis, y);
    _p.y = Math.max(_p.y, this.base.y + 2);
    // a breath of bob
    _p.y += Math.sin(this.time * 1.7) * 0.4;
    h.setPose(_p, this.vel, _p.y - this.base.y);
    this.lastPose.copy(_p);
    this.posed = true;
    _q.identity();
    const yaw = spinning ? this.spinAng * 1.6 : h.state.yaw + Math.sin(this.time * 0.4) * 0.25;
    h.bodyFrame?.(_q, yaw, 0);
    void dt;
  }

  /** Ground / water level under a point (LOCAL). */
  private floor(x: number, z: number): number {
    let g = 0;
    try {
      g = this.ctx.world.groundHeightAt(x, z);
      const wy = this.ctx.terrain?.waterAt?.(x, z);
      if (wy !== null && wy !== undefined && wy > g) g = wy;
    } catch {
      /* world */
    }
    return Number.isFinite(g) ? g : 0;
  }

  private frameBasis(): void {
    // U, V ⟂ axis: for the upright funnel U = +X, V = +Z (sin / cos of the slot angle = the world yaw convention)
    const a = this.axis;
    _w.set(0, 0, 1);
    if (Math.abs(a.z) > 0.9) _w.set(1, 0, 0);
    this.U.crossVectors(_w, a).normalize();
    this.V.crossVectors(a, this.U).normalize();
    if (a.y > 0.999) {
      this.U.set(1, 0, 0);
      this.V.set(0, 0, 1);
    }
  }

  private syncFrame(): OrbitFrame {
    const f = this.frame;
    f.r0 = this.r0;
    f.H = this.H;
    f.time = this.time;
    f.sway = this.axis.y > 0.97 ? 1 : 0;
    return f;
  }

  // ───────────────────────────── per frame ─────────────────────────────
  update(dt: number, alpha: number): void {
    if (this.phase === 'idle') {
      this.funnel.mesh.visible = false;
      this.eyeVis.place(0, 0, 0, 1, 1, 0, 0, 0, true);
      this.pool.render(this.base.x, this.base.z, this.r0, dt, this.time, this.spinAng);
      return;
    }
    const ctx = this.ctx;
    const h = this.hero();
    const m = this.funnel.mesh;
    _a.lerpVectors(this.prevBase, this.base, clamp(alpha, 0, 1));
    m.position.copy(_a);
    m.quaternion.setFromUnitVectors(UP, this.axis);
    m.visible = this.grow > 0.01;
    const u = this.funnel.u;
    u.uR0.value = this.r0;
    u.uH.value = this.H;
    u.uGrow.value = this.grow;
    u.uTime.value = this.time;
    u.uSpin.value = this.spinAng;
    u.uSway.value = this.axis.y > 0.97 ? 1 : 0;
    u.uAlpha.value = this.devil ? 0.75 : 1;
    if (h) {
      const ki = h.kiColor;
      u.uKi.value.setRGB(ki[0], ki[1], ki[2]);
    }
    u.uWater.value += ((this.water ? 1 : 0) - u.uWater.value) * Math.min(1, dt * 2);
    u.uRain.value = ctx.env.weather?.rain ?? 0;
    u.uLoad.value = this.capture.load();
    u.uGlass.value = this.glassK;
    this.pool.render(_a.x, _a.z, this.r0, dt, this.time, this.spinAng);
    // the eye: a hole in the clouds over the funnel, rays onto him
    if (this.eyeK > 0.003 && h) {
      const c = h.centerOf(_p);
      this.eyeVis.place(_a.x, _a.z, _a.y + this.H * 1.25, this.r0 * 8, this.r0 * 1.05, c.y, this.eyeK, this.time, ctx.quality.level === 'low');
    } else this.eyeVis.place(0, 0, 0, 1, 1, 0, 0, 0, true);
    // the dust skirt (spray over water) at the base
    if ((this.phase === 'spinup' || this.phase === 'alive') && this.grow > 0.2) {
      this.dustT -= dt;
      if (this.dustT <= 0) {
        this.dustT = this.phone ? 0.12 : 0.07;
        const rb = radiusAt(this.r0, this.H, 0) * 1.25;
        for (let i = 0; i < 2; i++) {
          const a = Math.random() * Math.PI * 2;
          _p.set(_a.x + Math.sin(a) * rb, _a.y + 0.5, _a.z + Math.cos(a) * rb);
          try {
            if (this.water) {
              _v.set(Math.cos(a) * 12 * this.spin, 8, -Math.sin(a) * 12 * this.spin);
              ctx.fx.spraySheet?.(_p, _v, 0.8);
            } else ctx.fx.dust(_p, (this.devil ? 0.6 : 1.4) * Math.min(2.5, this.sizeK), this.devil ? 0xd8c4a0 : 0xbfae96);
          } catch {
            /* fx */
          }
        }
      }
    }
  }

  // ───────────────────────────── camera ─────────────────────────────
  private readonly camFn: HeroCameraFn = (dt, out) => {
    const h = this.hero();
    if (!h || this.phase === 'idle') {
      this.camOn = false;
      return false;
    }
    const s = h.state;
    const c = h.centerOf(_a);
    let fov = VX.camFov;
    const kL = this.camSnap ? 1 : 1 - Math.exp(-dt * (this.eye ? 1.6 : 4));
    this.camSnap = false;
    if (this.eye) {
      // over his shoulder, looking up through the hole at the sky
      const fx = Math.sin(s.yaw), fz = Math.cos(s.yaw);
      _v.set(c.x - fx * 2.2 - fz * 0.7, c.y + 0.5, c.z - fz * 2.2 + fx * 0.7);
      const pr = (VX.eyePitchDeg * Math.PI) / 180;
      _w.set(c.x + fx * Math.cos(pr) * 100, c.y + Math.sin(pr) * 100, c.z + fz * Math.cos(pr) * 100);
      fov = 74;
    } else if (this.phase === 'spear' || (this.phase === 'wind' && this.spearDist > 0 && this.t < 0.9)) {
      // chase the drill
      const d = this.spearDir;
      _v.copy(this.base).addScaledVector(d, -this.r0 * 3.2);
      _v.y += this.r0 * 1.1;
      _w.copy(this.base).addScaledVector(d, 60);
      fov = 70;
    } else {
      // wide orbit round the funnel on the look (the crosshair = the screen centre)
      const D = this.r0 * VX.camDistK + VX.camDistAdd;
      const cp = Math.cos(s.pitch);
      _f.set(Math.sin(s.yaw) * cp, Math.sin(s.pitch), Math.cos(s.yaw) * cp);
      _v.copy(c).addScaledVector(_f, -D);
      _v.y += this.H * VX.camUpK * (1 - Math.max(0, Math.sin(s.pitch)));
      _w.copy(c).addScaledVector(_f, D * 0.6);
    }
    const g = this.floor(_v.x, _v.z) + 3;
    if (_v.y < g) _v.y = g;
    this.camPos.lerp(_v, kL);
    this.camLook.lerp(_w, kL);
    out.position.copy(this.camPos);
    if (!this.eye && this.phase !== 'spear') {
      // a little trauma from the storm (fades in the eye)
      const k = 0.12 * this.grow;
      out.position.x += Math.sin(this.time * 31.3) * k;
      out.position.y += Math.sin(this.time * 27.1) * k;
    }
    _m.lookAt(out.position, this.camLook, UP);
    out.quaternion.setFromRotationMatrix(_m);
    out.fov = fov + this.fovKick;
    return true;
  };

  // ───────────────────────────── helpers ─────────────────────────────
  private dustRing(R: number, n: number, k: number): void {
    const ctx = this.ctx;
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2;
      _p.set(this.base.x + Math.sin(a) * R, this.base.y + 0.5, this.base.z + Math.cos(a) * R);
      try {
        ctx.fx.dust(_p, k * Math.min(2.5, this.sizeK), 0xbfae96);
      } catch {
        /* fx */
      }
    }
  }

  private slow(scale: number, realS: number): void {
    this.ctx.game.holdTimeScale(NAME, scale);
    this.slowT = Math.max(this.slowT, realS);
  }

  private stinger(kind: string): void {
    try {
      this.ctx.features.music?.stinger(kind, 3);
    } catch {
      /* f14 */
    }
  }

  private emit(kind: string): void {
    this.ctx.events.emit('heroVortex.event', { kind, position: this.base, r: this.r0, captured: this.capture.count });
  }

  // ───────────────────────────── commands ─────────────────────────────
  command(args: string[], raw: string): string {
    void raw;
    const sub = (args[0] ?? 'on').toLowerCase();
    const rest = args.slice(1);
    const h = this.hero();
    switch (sub) {
      case 'on':
      case 'spin':
      case 'start':
        return this.start('latch');
      case 'off':
      case 'drop':
      case 'stop':
        return this.drop();
      case 'burst':
        return this.burst();
      case 'spear': {
        const words = rest[0] === 'at' ? rest.slice(1) : rest;
        let at: THREE.Vector3 | null = null;
        if (words.length && h?.lookWords) {
          const name = h.lookWords(words, _w);
          if (!name) return `error: no target "${words.join(' ')}"`;
          at = _w.clone();
        }
        return this.spear(at);
      }
      case 'eye':
        return this.enterEye();
      case 'walk': {
        if (this.phase !== 'alive' && this.phase !== 'spinup') return 'error: no vortex (hero vortex on)';
        const words = rest[0] === 'to' ? rest.slice(1) : rest;
        if (!words.length || !h?.lookWords) return 'error: hero vortex walk <place>';
        const name = h.lookWords(words, _w);
        if (!name) return `error: no place "${words.join(' ')}"`;
        this.walkTarget.copy(_w);
        this.walkTo = this.walkTarget;
        return `vortex: walking to ${name} (${Math.round(len2(_w.x - this.base.x, _w.z - this.base.z))} m)`;
      }
      case 'status':
        return JSON.stringify(this.agentState());
      default:
        return 'hero vortex [on|off|burst|spear [at <place>]|drop|eye|walk <place>|status]';
    }
  }

  agentState(): Record<string, unknown> {
    const c = this.capture;
    return {
      phase: this.phase,
      devil: this.devil,
      r: Math.round(this.r0),
      h: Math.round(this.H),
      held: c.count,
      cap: c.cap(),
      eye: this.eye,
      water: this.water,
      ships: this.pool.ships.length,
      sunk: this.pool.sunk,
      walking: !!this.walkTo,
      spear: this.phase === 'spear' ? Math.round(this.spearDist) : 0,
      caught: { ...c.stats },
      wall: { ...this.wall.stats },
      stats: { ...this.stats },
      last: this.last,
    };
  }

}
