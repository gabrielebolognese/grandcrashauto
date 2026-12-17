import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { packShape, type Appearance } from '../../npc/appearance';
import { PART, STYLE } from '../../npc/model';
import { len2 } from '../../npc/nogc';
import type { CharacterHandle } from '../characters/types';
import { HERO } from './config';
import { HIP, KESTREL_SCALE, smooth01, turnToward, type HeroController } from './Controller';
import type { HeroState } from './types';

const bit = (b: number) => 2 ** b;
const DEG = Math.PI / 180;
const _m = new THREE.Matrix4();
const _t = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _qq = new THREE.Quaternion();
const _e = new THREE.Euler();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3(1, 1, 1);
const _v = new THREE.Vector3();

/**
 * KESTREL (original design): dark-teal hair swept back, a sleeveless charcoal training top, a coral sash at the hips,
 * white-wrapped forearms, loose sand trousers with black wraps on the shins, a heroic build. The wraps / sash are the
 * C01 skin's `STYLE.wraps` bit (forearms = inner colour, shins = shoe colour, hips = accent).
 */
export function kestrelLook(): Appearance {
  return {
    skin: 0xd6a07a,
    top: 0x33363d,
    bottom: 0xd9c59d,
    shoes: 0x1c1d22,
    hair: 0x1d5a61,
    acc: 0xff7a6b,
    inner: 0xf2efe6,
    flags: bit(PART.hairShort) | bit(STYLE.trousers) | bit(STYLE.wraps),
    shape: packShape(1.27, 1.0, 1.06),
    scale: KESTREL_SCALE,
    pace: 1,
    reflex: 1,
  };
}

/** C02: the look the hero wears now: the customizer's choice (characters.defaultLook('hero')) or Kestrel's. */
export function heroLook(ctx: GameContext): Appearance {
  return ctx.characters?.defaultLook?.('hero') ?? kestrelLook();
}

type Strike = 'jabL' | 'jabR' | 'kick' | 'hook' | 'uppercut' | 'hammer';

/** Strike one-shots play at this clip rate: game seconds = clip seconds / STRIKE_RATE (H03 contact timings). */
export const STRIKE_RATE = 1.25;

/**
 * H01 · the hero's body: one C01 pooled character (shared LOD meshes: +0–1 draw call) posed every frame. On foot:
 * idle / walk / run / jump, a power crouch after a superhero landing; flying: hover ↔ flyFwd by speed, the whole
 * body pitched along the climb and banked into turns; punches as one-shots; flail while knocked. The live Animator
 * turns the head toward the crosshair and leans the hover into the motion.
 */
export class HeroBody {
  handle: CharacterHandle | null = null;
  private strike: Strike | null = null;
  private strikeT = 0;
  private strikeYaw: number | null = null;
  /** ASK-T2-mxrcnaro: the pocket planet's frame while he is on one (hand estimates rotate with it), else null. */
  private upQ: THREE.Quaternion | null = null;
  /** H03: the striking fist(s) reach for this LOCAL point (IK over the clip) while strikeAimT > 0: 0 L, 1 R, 2 both. */
  private readonly strikeAt = new THREE.Vector3();
  private strikeArm = -1;
  private strikeAimT = 0;
  /** A held pose that wins over the movement clips (charging, the Sky Orb, beams): null = automatic. */
  holdClip: string | null = null;
  /** H02: while a pose is held, the body turns to the look yaw (beams, charging). */
  faceAim = false;
  /** H02: both arms reach toward this LOCAL point every frame (null = clips only). */
  readonly armsAt = new THREE.Vector3();
  armsOn = false;
  /** H05: standing on a moving frame (a wing): the body's up = this frame's up; yaw / lean (rad) inside it. */
  readonly frame = new THREE.Quaternion();
  frameOn = false;
  frameYaw = 0;
  frameLean = 0;
  private yaw = 0;
  private climb = 0;
  private roll = 0;
  private lean = 0;
  private lastHeading = 0;
  private clip = '';
  visible = false;
  // ── T8-N01 Atlas seams: a giant body (scale), a gait clip the giant controller picks, slower strikes ──
  /** Uniform body scale (1 = Kestrel; Atlas 45 = 80 m). The pelvis stays at `center`, the feet at center − HIP × k. */
  scaleK = 1;
  /** While set: this clip / rate replace the automatic movement clips and the body is posed as on foot (bodyYaw). */
  gaitClip: string | null = null;
  gaitRate = 1;
  /** Strike clip rate multiplier (Atlas 0.55: weight); the strike lasts 1 / k longer. */
  strikeK = 1;

  /** H09: `lookFn` = another fighter's look (the rival); default: the hero's (customizer / Kestrel). */
  constructor(private ctx: GameContext, private readonly lookFn: (() => Appearance) | null = null) {}

  private look(): Appearance {
    return this.lookFn ? this.lookFn() : heroLook(this.ctx);
  }

  /** Create the character on first use (the pool is lazy). */
  ensure(): CharacterHandle | null {
    if (this.handle?.alive) return this.handle;
    const chars = this.ctx.characters;
    if (!chars) return null;
    try {
      this.handle = chars.create({ look: this.look(), shadow: true, rubberneck: false, clip: 'idle' });
    } catch {
      this.handle = null;
    }
    return this.handle;
  }

  /** C02: wear the current hero look (the customizer changed it). */
  refreshLook(): void {
    if (this.handle?.alive) this.handle.setLook?.(this.look());
  }

  show(on: boolean, yaw: number): void {
    this.visible = on;
    if (on) {
      this.ensure();
      this.yaw = yaw;
      this.lastHeading = yaw;
      this.climb = this.roll = this.lean = 0;
      this.strike = null;
    }
    if (this.handle) this.handle.visible = on;
  }

  /** Play a strike one-shot (melee), facing faceYaw (default: the aim); `at` = where the fist(s) should land (LOCAL). */
  hit(kind: Strike, faceYaw?: number, at?: THREE.Vector3): void {
    this.strike = kind;
    this.strikeYaw = faceYaw ?? null;
    this.strikeT = (kind === 'kick' ? 0.42 : kind === 'uppercut' || kind === 'hammer' ? 0.4 : kind === 'hook' ? 0.34 : 0.26) / this.strikeK;
    this.handle?.play(kind, 0.05, STRIKE_RATE * this.strikeK, true);
    this.clip = kind;
    if (at && kind !== 'kick') {
      this.strikeAt.copy(at);
      this.strikeArm = kind === 'jabL' ? 0 : kind === 'hammer' ? 2 : 1;
      this.strikeAimT = this.strikeT * 0.75;
    } else this.strikeAimT = 0;
  }

  /** H03: the swinging strike's fist(s) reach for a new LOCAL point (a moving target); no-op when no strike aims. */
  aimStrike(at: THREE.Vector3): void {
    if (this.strikeAimT > 0) this.strikeAt.copy(at);
  }

  update(dt: number, center: THREE.Vector3, s: Readonly<HeroState>, ctl: HeroController): void {
    const h = this.handle;
    if (!h || !this.visible) return;
    const v = s.velocity;
    const speed = s.speed;
    const giant = this.gaitClip !== null;
    const air = s.mode !== 'ground' && !giant;
    const hs = len2(v.x, v.z);
    // ── clip ──
    if (this.strikeT > 0) this.strikeT -= dt;
    if (this.strikeAimT > 0) this.strikeAimT -= dt;
    let want: string;
    let rate = 1;
    if (ctl.tumble > 0) want = 'flail';
    else if (this.holdClip && this.strikeT <= 0) want = this.holdClip;
    else if (this.strikeT > 0 && this.strike) {
      want = this.strike;
      rate = STRIKE_RATE * this.strikeK;
    }
    else if (giant) {
      want = this.gaitClip!;
      rate = this.gaitRate;
    } else if (!air) {
      if (s.landT < 1.25) want = 'heroLand';
      else if (!ctl.grounded && s.agl > 0.4) want = v.y < -14 ? 'skydive' : 'jump';
      else if (ctl.carried && hs < 2.5) want = 'guard'; // T8-N07-b: riding the tide, low and balanced
      else if (hs < 0.6) want = 'idle';
      else if (hs < 9.5) {
        want = 'walk';
        rate = THREE.MathUtils.clamp(hs / 1.4, 0.7, 2.6);
      } else {
        want = 'run';
        rate = THREE.MathUtils.clamp(hs / 6, 0.9, 2.2);
      }
    } else if (speed < 16) want = 'hover';
    else {
      want = 'flyFwd';
      rate = THREE.MathUtils.clamp(0.8 + speed / 200, 0.8, 2.4);
    }
    if (want !== this.clip) {
      h.play(want, want === 'heroLand' ? 0.04 : want === 'flyFwd' || this.clip === 'flyFwd' ? 0.32 : 0.18, rate, want === 'heroLand');
      this.clip = want;
    } else h.play(want, 0.2, rate);
    // ── orientation ──
    const flyK = air ? smooth01((speed - 12) / 14) : 0;
    // C02 cape (a custom look may wear one): streams from a run on; flying, it billows ~30° off his back (along the
    // body = already trailing), the shader's flutter does the rest
    h.setCape?.(air ? 0.25 + 0.5 * Math.min(1, Math.sqrt(speed / 20)) * (1 - flyK) + 0.13 * flyK : Math.min(1, Math.sqrt(len2(hs, v.y) / 20)));
    let targetYaw = this.yaw;
    if (air) {
      if (speed > 6) targetYaw = Math.atan2(v.x, v.z);
      else targetYaw = s.yaw;
    } else targetYaw = ctl.bodyYaw;
    if (this.strikeT > 0) targetYaw = this.strikeYaw !== null ? ctl.frameYawOf(this.strikeYaw) : s.yaw; // strikes face the target (or the aim); world yaw → the planet frame
    else if (this.faceAim && this.holdClip) targetYaw = s.yaw; // H02 charging / firing: square up to the aim
    this.yaw = turnToward(this.yaw, targetYaw, (air ? 7 : 11) * dt);
    const climbWant = air && speed > 1 ? Math.asin(THREE.MathUtils.clamp(v.y / Math.max(1e-3, speed), -1, 1)) * flyK : 0;
    this.climb += (climbWant - this.climb) * (1 - Math.exp(-dt * 6));
    // bank from the heading rate
    let dh = targetYaw - this.lastHeading;
    while (dh > Math.PI) dh -= Math.PI * 2;
    while (dh < -Math.PI) dh += Math.PI * 2;
    this.lastHeading = targetYaw;
    const rollWant = air ? THREE.MathUtils.clamp((-dh / Math.max(1e-3, dt)) * 0.35 * (0.3 + flyK), -0.9, 0.9) : 0;
    this.roll += (rollWant - this.roll) * (1 - Math.exp(-dt * 5));
    // hover lean into the motion (pitch forward with horizontal speed)
    const leanWant = air ? THREE.MathUtils.clamp(hs / 30, 0, 1) * 0.42 * (1 - flyK) : 0;
    this.lean += (leanWant - this.lean) * (1 - Math.exp(-dt * 5));
    // matrix: pivot at the pelvis → T(center) · Ry(yaw) · Rx(−climb + lean) · Rz(roll) · T(0, −HIP, 0)
    if (this.frameOn) {
      // H05 riding: the frame (the wing under his feet) · Ry(yaw inside it) · Rx(lean into the wind)
      _e.set(this.frameLean, this.frameYaw, 0, 'YXZ');
      _q.copy(this.frame).multiply(_qq.setFromEuler(_e));
      this.climb = this.roll = this.lean = 0;
      // the world heading of the body (hands, head look, the next frame's turn)
      _v.set(0, 0, 1).applyQuaternion(_q);
      this.yaw = this.lastHeading = Math.atan2(_v.x, _v.z);
    } else {
      _e.set(-this.climb + this.lean, this.yaw, this.roll, 'YXZ');
      _q.setFromEuler(_e);
      if (ctl.upOn) _q.premultiply(ctl.frameQ); // ASK-T2-mxrcnaro: posed in the pocket planet's frame
    }
    this.upQ = ctl.upOn && !this.frameOn ? ctl.frameQ : null;
    _p.copy(center);
    if (air && speed < 16) _p.y += 0.04 * Math.sin(performance.now() * 0.0021); // a breath of hover bob
    _m.compose(_p, _q, _s.setScalar(this.scaleK));
    _t.makeTranslation(0, -HIP, 0);
    _m.multiply(_t);
    h.setMatrix(_m);
    // ── live layers: head toward the aim, breathing ──
    const a = h.live();
    if (a) {
      let dy = s.yaw - this.yaw;
      while (dy > Math.PI) dy -= Math.PI * 2;
      while (dy < -Math.PI) dy += Math.PI * 2;
      const pitch = air && flyK > 0.5 ? 0 : -s.pitch;
      a.headLook(THREE.MathUtils.clamp(dy / DEG, -70, 70) * (1 - flyK * 0.7), THREE.MathUtils.clamp(pitch / DEG, -35, 40));
      a.breathe(air ? 0.6 : 1);
      // H02: both palms toward the beam's aim (2-bone IK over the fireBeam clip)
      if (this.armsOn) {
        a.aimArmAt(0, this.armsAt);
        a.aimArmAt(1, this.armsAt);
      } else {
        // H03: the striking fist reaches for the contact point over the clip (the IK weight eases in / out)
        const sa = this.strikeAimT > 0 ? this.strikeArm : -1;
        a.aimArmAt(0, sa === 0 || sa === 2 ? this.strikeAt : null);
        a.aimArmAt(1, sa === 1 || sa === 2 ? this.strikeAt : null);
      }
    }
    void _v;
    void HERO;
  }

  /** LOCAL hand estimate (strings / beams / blasts): forward-right (left = forward-left) of the chest. */
  hand(center: THREE.Vector3, out: THREE.Vector3, left = false): THREE.Vector3 {
    const y = this.yaw;
    const k = this.scaleK;
    const sd = (left ? -0.3 : 0.3) * k;
    if (this.upQ) {
      // ASK-T2-mxrcnaro: the frame-local offset rotated onto the planet
      out.set(Math.sin(y) * 0.45 * k - Math.cos(y) * sd, 0.35 * k, Math.cos(y) * 0.45 * k + Math.sin(y) * sd).applyQuaternion(this.upQ);
      return out.add(center);
    }
    return out.set(center.x + Math.sin(y) * 0.45 * k - Math.cos(y) * sd, center.y + 0.35 * k, center.z + Math.cos(y) * 0.45 * k + Math.sin(y) * sd);
  }

  get bodyYaw(): number {
    return this.yaw;
  }

  dispose(): void {
    this.handle?.dispose();
    this.handle = null;
  }
}
