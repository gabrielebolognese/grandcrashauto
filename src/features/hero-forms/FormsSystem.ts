import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { HIP } from '../hero/Controller';
import { KI } from '../hero/HeroFx';
import { CELL, RAMP } from '../../fx/textures';
import { HeroSystem } from '../hero/HeroSystem';
import type { HeroActionId, HeroFormSource, HeroPower } from '../hero/types';
import { Answers } from './Answers';
import { AuraShell } from './AuraShell';
import { BurstFx, fxKit } from './Burst';
import { FormCinematic } from './Cinematic';
import { HF } from './config';
import { Cracks } from './Cracks';
import { PowerRadial, nextForm, type RadialPick } from './Radial';
import { Rocks } from './Rocks';
import { FORM_INDEX, FORM_LABEL, isForm, type FormId, type FormPhase, type FormSoundState, type HeroFormsApi } from './types';
import { Vortex } from './Vortex';

const _c = new THREE.Vector3();
const _p = new THREE.Vector3();
const ZERO = new THREE.Vector3();
const KI_FORM: Record<FormId, number[]> = { base: [...KI.base], gold: [1, 1, 1], blue: [1, 1, 1], violet: [1, 1, 1] };
/** The hex each KI_FORM entry was computed from (live-tunable colours: recomputed only when one changes). */
const KI_HEX: Record<FormId, number> = { base: -1, gold: -1, blue: -1, violet: -1 };
const _kc = new THREE.Color();
const ease = (x: number) => {
  const t = Math.min(1, Math.max(0, x));
  return t * t * (3 - 2 * t);
};
/** Hero actions a transformation swallows (any of them after skipAfter = skip to the burst). */
const SKIPS = new Set<HeroActionId>(['fire', 'alt', 'blast', 'grab', 'slam', 'blink', 'dash', 'puppet', 'interact', 'orb']);

/**
 * H04 · ASCEND FORMS (owner T8): Gold, Blue, Violet. A HeroPower of Kestrel (priority 20: it sees form keys, X and
 * every action during a transformation first) that owns the form and its tables (`hero.formSource`: speed / damage /
 * effect / ki colour). A transformation: he stops dead and hovers, the camera cuts to a low front orbit in slow-mo,
 * the street splits in glowing cracks, chunks of asphalt rise and hang around him, his aura shell grows and his hair
 * floats with glowing tips; then the burst (Burst.ts). Power-down = 0.6 s, no cinematic. The world answers each form
 * (Answers.ts, Vortex.ts). Feature slot postCamera order −1.6 (after the hero, before H02 / H03).
 */
export class FormsSystem implements FeatureSystem, HeroFormsApi {
  readonly name = 'heroForms';
  form: FormId = 'base';
  phase: FormPhase = 'idle';
  target: FormId = 'base';
  t = 0;
  dur = 0;
  aura = 0;
  readonly sound: FormSoundState = { phase: 0, k: 0, form: 0, violet: false, aura: 0 };
  readonly stats = { transforms: 0, bursts: 0, powerDowns: 0, skips: 0, chains: 0 };
  private queued: FormId | null = null;
  private queueT = 0;
  private fast = false;
  private skipReq = false;
  private ground = true;
  private readonly anchor = new THREE.Vector3();
  private floor = 0;
  private water = NaN;
  private crackDone = false;
  private rockDone = false;
  /** The transformation stands on the real ground (cracks + rocks), not a roof / deck / water. */
  private street = true;
  /** Post-burst: settle back onto the street (ground starts), the release pose, the shield. */
  private settleT = -1;
  private poseT = -1;
  private shieldT = -1;
  private dipT = -1;
  private holding = false;
  private extOn = false;
  private lastBurst = -9;
  /** Extra aura strength after a burst (decays). */
  private flashK = 0;
  private strength = 0;
  private hairK = 0;
  private wasActive = false;
  private removePower: (() => void) | null = null;
  private offs: (() => void)[] = [];
  private readonly shell: AuraShell;
  private readonly cam: FormCinematic;
  private readonly cracks = new Cracks();
  private readonly rocks: Rocks;
  private readonly vortex = new Vortex();
  private readonly bursts: BurstFx;
  private readonly answers: Answers;
  private readonly radial: PowerRadial;
  private readonly lastAt = new THREE.Vector3();
  private lastForm: FormId = 'base';
  private probeT = 0;
  private floorNow = 0;
  private waterNow = NaN;
  private readonly src: HeroFormSource = {
    speed: (f) => HF.speed[FORM_INDEX[f as FormId] ?? 0] ?? 1,
    damage: (f) => HF.damage[FORM_INDEX[f as FormId] ?? 0] ?? 1,
    effect: (f) => HF.effect[FORM_INDEX[f as FormId] ?? 0] ?? 1,
    ki: (f) => this.kiOf(f as FormId),
  };
  private readonly power: HeroPower = {
    id: 'heroForms',
    priority: 20,
    onAction: (a, phase) => this.onAction(a, phase),
    onReset: () => this.abort(),
    command: (args) => this.command(args),
    status: (out) => this.heroStatus(out),
    fixedUpdate: () => this.fixed(),
  };

  constructor(private ctx: GameContext) {
    this.shell = new AuraShell(ctx);
    this.cam = new FormCinematic(ctx);
    this.rocks = new Rocks(ctx);
    this.bursts = new BurstFx(ctx);
    this.answers = new Answers(ctx);
    this.radial = new PowerRadial(ctx);
    this.bursts.onBolt = () => {
      this.vortex.flash(1);
      this.flashK = Math.max(this.flashK, 0.25);
    };
    this.rocks.landed((x, y, z, size) => this.rockDust(x, y, z, size));
  }

  // ───────────────────────────── lifecycle ─────────────────────────────
  init(): void {
    const ctx = this.ctx;
    this.shell.init();
    const scene = ctx.engine.scene;
    scene.add(this.cracks.mesh, this.rocks.mesh, this.vortex.mesh);
    try {
      warmMaterials(ctx, [
        { material: this.cracks.material, geometry: this.cracks.mesh.geometry },
        { material: this.vortex.material, geometry: this.vortex.mesh.geometry },
        { material: this.rocks.material, instanced: 'color', shadow: true, geometry: this.rocks.mesh.geometry },
      ]);
    } catch (err) {
      reportError('[heroForms] warm-up failed', err);
    }
    this.offs.push(
      ctx.events.on('originShift', ({ delta }) => this.shift(delta.x, delta.z)),
      ctx.events.on('stateChanged', ({ to }) => {
        if (to === 'menu' || to === 'title') this.abort();
      }),
      ctx.events.on('strike', (e) => {
        if (this.form === 'violet' && e.position.distanceToSquared(this.lastAt) < 400 * 400) this.vortex.flash(0.7);
      }),
    );
    const h = this.hero();
    if (h) {
      h.formSource(this.src);
      this.removePower = h.addPower(this.power);
    }
  }

  dispose(): void {
    for (const f of this.offs) f();
    this.offs = [];
    this.abort();
    this.releaseTime();
    const rp = this.removePower;
    this.removePower = null;
    rp?.();
    this.hero()?.formSource(null);
    this.shell.dispose();
    this.cracks.dispose();
    this.rocks.dispose();
    this.vortex.dispose();
    this.radial.dispose();
  }

  private hero(): HeroSystem | null {
    const h = this.ctx.hero;
    return h instanceof HeroSystem ? h : null;
  }

  /** Ki colour per form: base keeps H01's teal-white, the forms take their aura colour (linear). */
  private kiOf(f: FormId): readonly number[] {
    if (f === 'base' || !KI_FORM[f]) return KI.base;
    const out = KI_FORM[f];
    const hex = HF.color[FORM_INDEX[f]] ?? 0xffffff;
    if (KI_HEX[f] !== hex) {
      KI_HEX[f] = hex;
      _kc.setHex(hex);
      // the aura colours are saturated: the ki particles want them a touch brighter
      out[0] = Math.min(1, _kc.r * 1.15 + 0.05);
      out[1] = Math.min(1, _kc.g * 1.15 + 0.05);
      out[2] = Math.min(1, _kc.b * 1.15 + 0.05);
    }
    return out;
  }

  // ───────────────────────────── HeroFormsApi ─────────────────────────────
  ascend(form: FormId, fast = false): string {
    const sys = this.hero();
    if (!sys?.active) return 'error: become the hero first (hero)';
    if (this.phase === 'transform') {
      if (form === this.target) {
        this.skip(true);
        return `${FORM_LABEL[form]}: straight to the burst`;
      }
      this.queued = form;
      this.skip(fast);
      return `${FORM_LABEL[form]} next (after ${FORM_LABEL[this.target]})`;
    }
    if (form === 'base' || form === this.form) {
      if (this.form === 'base') return 'already in base form';
      this.powerDown(sys);
      return 'powering down to base';
    }
    // another power moves him right now (riding a wing, carrying a jumbo, a combo): no hover-in-place transformation
    if ((sys.ctl.external && !this.extOn) || sys.ctl.state.grabbing) return 'error: let go first (riding, carrying or fighting)';
    this.start(sys, form, fast);
    return fast ? `${FORM_LABEL[form]} (fast)` : `${FORM_LABEL[form]}: ${HF.dur[FORM_INDEX[form]]} s transformation`;
  }

  burst(): string {
    const sys = this.hero();
    if (!sys?.active) return 'error: become the hero first (hero)';
    if (this.phase === 'transform') {
      this.skip(true);
      return 'skip to the burst';
    }
    const now = this.ctx.engine.time;
    if (now - this.lastBurst < HF.burstCooldown) return 'aura burst (cooling down)';
    this.lastBurst = now;
    sys.centerOf(_c);
    const floor = this.floorUnder(sys, _c);
    const water = sys.ctl.waterAt(_c.x, _c.z);
    const i = FORM_INDEX[this.form];
    this.ctx.events.emit('heroForm', { form: this.form, phase: 'burstOnly', position: _c });
    this.fireBurst(sys, i, _c, floor, water, false);
    this.flashK = Math.max(this.flashK, 0.7);
    sys.cam.shake(0.7 + 0.1 * i);
    sys.cam.punch(9 + 2 * i);
    return `aura burst (${FORM_LABEL[this.form]})`;
  }

  // ───────────────────────────── hero power ─────────────────────────────
  private onAction(a: HeroActionId, phase: 'press' | 'release'): boolean {
    if (this.phase === 'transform') {
      if (a === 'form1' || a === 'form2' || a === 'form3' || a === 'formNext' || a === 'burst' || a === 'powerMenu') {
        if (phase !== 'press') return true;
        if (a === 'burst' || a === 'powerMenu') this.skip(false);
        else {
          const f: FormId = a === 'form1' ? 'gold' : a === 'form2' ? 'blue' : a === 'form3' ? 'violet' : nextForm(this.target);
          if (f !== this.target && f !== 'base') {
            this.queued = f;
            this.stats.chains++;
          }
          this.skip(false);
        }
        return true;
      }
      if (SKIPS.has(a)) {
        if (phase === 'press') this.skip(false);
        return true;
      }
      return false;
    }
    if (phase !== 'press') return false;
    switch (a) {
      case 'form1':
        this.say(this.ascend('gold'));
        return true;
      case 'form2':
        this.say(this.ascend('blue'));
        return true;
      case 'form3':
        this.say(this.ascend('violet'));
        return true;
      case 'formNext':
        this.say(this.ascend(nextForm(this.form)));
        return true;
      case 'burst':
        this.burst();
        return true;
      case 'powerMenu':
        this.radial.open(this.form, (p) => this.radialPick(p));
        return true;
      default:
        return false;
    }
  }

  private radialPick(p: RadialPick): void {
    const sys = this.hero();
    if (!sys?.active) return;
    if (p === 'puppet') {
      sys.action('puppet');
      return;
    }
    if (p === 'orb') {
      sys.action('orbArm');
      return;
    }
    this.say(this.ascend(p));
  }

  /** Errors of a key press reach the player as a toast. */
  private say(r: string): void {
    if (r.startsWith('error')) this.ctx.events.emit('toast', { text: `✴ ${r.slice(7)}`, ms: 1600 });
  }

  /** `hero form <base|gold|blue|violet|next> [fast|quiet]` (asked before H01's own). */
  private command(args: string[]): string | null {
    if (args[0] !== 'form') return null;
    const w = (args[1] ?? 'base').toLowerCase();
    const fast = args.includes('fast');
    const f = w === 'next' ? nextForm(this.phase === 'transform' ? this.target : this.form) : w;
    if (!isForm(f)) return 'error: hero form base|gold|blue|violet|next [fast|quiet]';
    if (args.includes('quiet')) return this.setQuiet(f);
    return this.ascend(f, fast);
  }

  /** Bookmarks / restores: the form at once, aura lit, no transformation and no burst. */
  private setQuiet(f: FormId): string {
    const sys = this.hero();
    if (!sys?.active) return 'error: become the hero first (hero)';
    if (this.phase !== 'idle') this.abort();
    this.form = f;
    sys.setForm(f, false);
    this.strength = f === 'base' ? 0 : 1;
    this.hairK = f === 'base' ? 0 : 1;
    return `${FORM_LABEL[f]} (quiet)`;
  }

  private heroStatus(out: Record<string, unknown>): void {
    out.formPhase = this.phase;
    if (this.phase !== 'idle') {
      out.formTarget = this.target;
      out.formT = Math.round(this.t * 100) / 100;
      out.formDur = this.dur;
    }
    out.aura = Math.round(this.aura * 100) / 100;
    out.formBursts = this.stats.bursts;
  }

  /** gca.json().features.heroForms */
  agentState(): Record<string, unknown> {
    const L = this.bursts.last;
    const off = this.ctx.origin.offset;
    return {
      form: this.form,
      phase: this.phase,
      target: this.target,
      t: Math.round(this.t * 100) / 100,
      dur: this.dur,
      queued: this.queued,
      aura: Math.round(this.aura * 100) / 100,
      shellDrawn: this.shell.drawn,
      speed: this.src.speed(this.form),
      damage: this.src.damage(this.form),
      effect: this.src.effect(this.form),
      transforms: this.stats.transforms,
      bursts: this.stats.bursts,
      skips: this.stats.skips,
      chains: this.stats.chains,
      powerDowns: this.stats.powerDowns,
      bolts: this.bursts.bolts,
      lastBurst: this.stats.bursts > 0 ? { form: L.form, at: [Math.round(L.at.x + off.x), Math.round(L.at.y), Math.round(L.at.z + off.z)], reach: L.reach, ground: L.ground, water: L.water, bolts: L.bolts } : null,
      rocks: this.rocks.active,
      cracks: this.cracks.visible,
    };
  }

  // ───────────────────────────── the transformation ─────────────────────────────
  private start(sys: HeroSystem, form: FormId, fast: boolean): void {
    const ctx = this.ctx;
    const s = sys.ctl.state;
    const i = FORM_INDEX[form];
    this.phase = 'transform';
    this.target = form;
    this.t = 0;
    this.dur = HF.dur[i] ?? 2;
    this.fast = fast;
    this.skipReq = fast;
    this.crackDone = this.rockDone = false;
    // a chained transformation: the last burst's timers must not end this one's hover / pose / shield
    this.settleT = -1;
    this.poseT = -1;
    this.shieldT = -1;
    // the form is his from the first frame (status, scales); the burst seals it
    this.form = form;
    sys.setForm(form, false);
    sys.centerOf(this.anchor);
    const feet = this.anchor.y - HIP;
    this.floor = this.floorUnder(sys, this.anchor);
    this.water = sys.ctl.waterAt(this.anchor.x, this.anchor.z);
    if (this.water === this.water && this.water > this.floor) this.floor = this.water;
    this.ground = s.mode === 'ground' || feet - this.floor < 1.2;
    // from the street (or half-settled after a chained burst): the rise starts at the floor
    if (this.ground) this.anchor.y = this.floor + HIP;
    // the street splits only where the floor IS the ground (not a car roof, a deck or a rooftop of unknown size)
    const g = sys.ctl.floorAt(this.anchor.x, this.anchor.z, this.floor);
    this.street = this.ground && Math.abs(g - this.floor) < 0.6 && !(this.water === this.water && this.water >= this.floor - 0.3);
    // he stops dead where he is (the world holds its breath)
    s.velocity.set(0, 0, 0);
    s.dash = 0;
    sys.ctl.ap.on = false;
    this.ext(sys, true);
    sys.lockInput('heroForms', true);
    sys.shield('heroForms', true);
    sys.pose('powerUp', false);
    this.shell.color(HF.color[i], HF.glow[i]);
    if (!fast) {
      this.cam.start(sys, this.anchor, sys.body.bodyYaw, this.dur, this.ground, this.floor);
      ctx.game.holdTimeScale('heroForms', HF.timeScale);
      this.holding = true;
    }
    this.stats.transforms++;
    ctx.events.emit('heroAction', { kind: 'formStart', position: this.anchor, power: i / 3 });
    ctx.events.emit('heroForm', { form, phase: 'start', position: this.anchor });
    sys.fxs.flare(this.anchor, 0.35, sys.kiColor);
  }

  /** The floor under his feet: what he stands on (a roof, a deck, a car) on the ground, else the analytic ground. */
  private floorUnder(sys: HeroSystem, c: THREE.Vector3): number {
    const s = sys.ctl.state;
    const feet = c.y - HIP;
    return s.mode === 'ground' ? sys.ctl.supportAt(c.x, feet, c.z) : sys.ctl.floorAt(c.x, c.z, feet);
  }

  /** Any input after skipAfter (or now: force) jumps to the burst. */
  private skip(force: boolean): void {
    if (this.phase !== 'transform') return;
    if (force || this.t >= HF.skipAfter) this.skipReq = true;
  }

  /** The 0.6 s power-down to base (no cinematic). */
  private powerDown(sys: HeroSystem): void {
    this.phase = 'down';
    this.target = 'base';
    this.t = 0;
    this.dur = HF.powerDown;
    const from = this.form;
    this.form = 'base';
    sys.setForm('base', false);
    sys.centerOf(_c);
    this.stats.powerDowns++;
    this.ctx.events.emit('heroAction', { kind: 'powerDown', position: _c, power: FORM_INDEX[from] / 3 });
    this.ctx.events.emit('heroForm', { form: 'base', phase: 'down', position: _c });
    // a soft exhale: the aura sheds as motes, a ring of dust at his feet when he stands
    sys.fxs.flare(_c, 0.3, KI.base);
    if (sys.ctl.state.mode === 'ground') sys.fxs.takeoff(_p.set(_c.x, sys.ctl.support, _c.z), 0.3);
    this.ctx.events.emit('toast', { text: '○ Base form', ms: 1000 });
  }

  /** The burst: everything Burst.ts does + the release pose, the camera pull-back (not after a skip), the chain. */
  private doBurst(sys: HeroSystem, skipped: boolean): void {
    const ctx = this.ctx;
    const i = FORM_INDEX[this.target];
    const cinematic = !this.fast && !skipped;
    this.phase = 'idle';
    this.releaseTime();
    if (cinematic) {
      ctx.game.holdTimeScale('heroForms.dip', HF.burstSlow);
      this.dipT = HF.burstSlowS;
    }
    this.cam.burst(cinematic);
    sys.lockInput('heroForms', false);
    this.shieldT = 0.35;
    sys.pose('powerBurst', false);
    this.poseT = 0.75;
    if (this.ground) this.settleT = 0;
    else this.ext(sys, false);
    this.flashK = 0.55;
    sys.centerOf(_c);
    this.fireBurst(sys, i, _c, this.floor, this.water, true);
    sys.cam.shake(1);
    sys.cam.punch(14);
    ctx.events.emit('heroForm', { form: this.target, phase: 'burst', position: _c });
    if (!this.fast) {
      const sp = HF.speed[i];
      ctx.events.emit('toast', { text: `✴ ${FORM_LABEL[this.target]} · ×${sp} speed · ×${HF.damage[i]} damage`, ms: 1600 });
    }
    if (this.queued) this.queueT = HF.chainGap;
  }

  private fireBurst(sys: HeroSystem, i: number, c: THREE.Vector3, floor: number, water: number, cinematic: boolean): void {
    const form = (['base', 'gold', 'blue', 'violet'] as const)[i] ?? 'base';
    this.ctx.events.emit('heroAction', { kind: 'formBurst', position: c, power: i / 3, n: cinematic ? 1 : 0 });
    const L = this.bursts.fire(sys, form, i, c, floor, water, cinematic);
    this.stats.bursts++;
    if (L.ground) this.cracks.flash();
    if (this.rocks.active) this.rocks.drop(c.x, c.z, 4 + 2 * i);
    if (form === 'violet') this.vortex.flash(1);
  }

  /** Abort (R, Become away, menus): the target form stays, everything else lets go now. */
  private abort(): void {
    const sys = this.hero();
    const was = this.phase === 'transform';
    if (was) this.phase = 'idle';
    if (this.phase === 'down') this.phase = 'idle';
    this.queued = null;
    this.cam.end();
    this.releaseTime();
    this.dipT = -1;
    this.ctx.game.holdTimeScale('heroForms.dip', null);
    this.settleT = -1;
    this.poseT = -1;
    this.shieldT = -1;
    this.bursts.clear();
    this.radial.close();
    if (sys) {
      sys.lockInput('heroForms', false);
      sys.shield('heroForms', false);
      if (was) sys.pose(null);
      this.ext(sys, false);
    }
    if (this.rocks.active) this.rocks.drop(this.anchor.x, this.anchor.z, 2);
  }

  private ext(sys: HeroSystem, on: boolean): void {
    if (on === this.extOn) return;
    this.extOn = on;
    sys.external('heroForms', on);
  }

  private releaseTime(): void {
    if (!this.holding) return;
    this.holding = false;
    this.ctx.game.holdTimeScale('heroForms', null);
  }

  // ───────────────────────────── per step / frame ─────────────────────────────
  /** Hero fixed step (after his controller): hold him hovering in place while external. */
  private fixed(): void {
    if (!this.extOn) return;
    const sys = this.hero();
    if (!sys) return;
    let rise = 0;
    if (this.ground) {
      if (this.phase === 'transform') rise = HF.hoverUp * ease(this.t / HF.riseS);
      else if (this.settleT >= 0) rise = HF.hoverUp * (1 - ease(this.settleT / HF.settleS));
    }
    _p.copy(this.anchor);
    _p.y += rise;
    sys.setPose(_p, ZERO, Math.max(0, _p.y - HIP - this.floor));
  }

  update(dt: number): void {
    const ctx = this.ctx;
    const realDt = ctx.engine.realDt;
    const sys = this.hero();
    const active = !!sys?.active && (ctx.game.mode as string) === 'hero';
    if (!active || !sys) {
      if (this.wasActive) this.abort();
      this.wasActive = false;
      this.shell.update(realDt, null, 0, 0, ZERO);
      this.vortex.update(realDt, false, this.lastAt, 0, HF.color[3]);
      this.cracks.update(realDt);
      this.rocks.update(realDt, dt, this.anchor.x, this.anchor.z);
      this.bursts.update(realDt);
      this.sound.phase = 0;
      this.sound.violet = false;
      this.sound.aura = 0;
      return;
    }
    this.wasActive = true;
    // a form set elsewhere (H01's fallback command path, bookmarks): adopt it
    if (this.phase === 'idle' && sys.formName !== this.form && isForm(sys.formName)) this.form = sys.formName;
    sys.centerOf(_c);
    this.lastAt.copy(_c);
    const s = sys.ctl.state;
    // ── phases ──
    if (this.phase === 'transform') {
      this.t += realDt;
      this.cam.follow(_c);
      if (!this.crackDone && this.t >= HF.crackAt) {
        this.crackDone = true;
        const i = FORM_INDEX[this.target];
        if (this.street) {
          this.cracks.start(_p.set(this.anchor.x, this.floor, this.anchor.z), HF.crackR[i] ?? 9, HF.color[i], HF.glow[i], HF.crackGlowS, HF.crackFadeS);
        }
      }
      if (!this.rockDone && this.t >= HF.rockAt) {
        this.rockDone = true;
        const i = FORM_INDEX[this.target];
        if (this.street) {
          const n = ctx.quality.level === 'low' ? HF.rocksLow : HF.rocks;
          this.rocks.start(this.anchor.x, this.floor, this.anchor.z, HF.crackR[i] ?? 9, n, HF.color[i], HF.effect[i]);
        }
      }
      // movement / attack after skipAfter skips (FIRE & co. arrive through onAction)
      if (this.t >= HF.skipAfter && !this.skipReq) {
        const st = ctx.input.state;
        if (Math.abs(st.moveX) > 0.3 || Math.abs(st.moveY) > 0.3 || st.up > 0.5 || st.down > 0.5 || st.boost) this.skipReq = true;
      }
      if (this.t >= this.dur || this.skipReq) {
        const skipped = this.skipReq && this.t < this.dur;
        if (skipped && !this.fast) this.stats.skips++;
        if (skipped) this.t = this.dur;
        this.doBurst(sys, skipped);
      }
    } else if (this.phase === 'down') {
      this.t += realDt;
      if (this.t >= this.dur) this.phase = 'idle';
    }
    // post-burst timers (real time)
    if (this.settleT >= 0) {
      this.settleT += realDt;
      if (this.settleT >= HF.settleS) {
        this.settleT = -1;
        this.ext(sys, false);
        sys.settle(HF.hoverUp + 0.8);
      }
    }
    if (this.poseT >= 0) {
      this.poseT -= realDt;
      if (this.poseT < 0) sys.pose(null);
    }
    if (this.shieldT >= 0) {
      this.shieldT -= realDt;
      if (this.shieldT < 0) sys.shield('heroForms', false);
    }
    if (this.dipT >= 0) {
      this.dipT -= realDt;
      if (this.dipT < 0) ctx.game.holdTimeScale('heroForms.dip', null);
    }
    // the chain: the next form a beat after the burst
    if (this.queued && this.phase === 'idle') {
      this.queueT -= realDt;
      if (this.queueT <= 0) {
        const q = this.queued;
        this.queued = null;
        if (q !== this.form) this.start(sys, q, false);
      }
    }
    // ── the aura ──
    const shown: FormId = this.phase === 'transform' ? this.target : this.form;
    const si = FORM_INDEX[shown];
    let want = 0;
    if (this.phase === 'transform') want = 0.15 + 1.0 * ease(this.t / Math.max(0.1, this.dur));
    else if (this.phase === 'down') want = 0;
    else if (shown !== 'base') want = 0.92 + 0.08 * Math.sin(ctx.engine.time * 3.1);
    this.flashK = Math.max(0, this.flashK - realDt * 1.4);
    const rate = this.phase === 'down' ? 1 / HF.powerDown : 2.5;
    this.strength += Math.max(-rate * realDt, Math.min(rate * realDt, want - this.strength));
    this.aura = this.strength + (shown !== 'base' || this.flashK > 0 ? this.flashK : 0);
    // base X burst: a brief white-gold flare of the shell
    const hairWant = shown === 'base' ? 0 : this.phase === 'transform' ? 0.3 + 0.9 * ease(this.t / Math.max(0.1, this.dur)) : 1;
    this.hairK += (hairWant - this.hairK) * Math.min(1, realDt * (this.phase === 'down' ? 5 : 3));
    if (this.lastForm !== shown) {
      this.lastForm = shown;
      this.shell.color(HF.color[si], HF.glow[si]);
    }
    if (shown === 'base' && this.flashK > 0) this.shell.color(HF.color[0], HF.glow[0]);
    this.shell.update(realDt, sys.character, this.aura, this.hairK * (1 + this.flashK * 0.6), s.velocity);
    // ── the world ──
    // ground / water under him: 5 Hz (the answers and the vortex only need it roughly)
    this.probeT -= realDt;
    if (this.probeT <= 0 && this.phase !== 'transform') {
      this.probeT = 0.2;
      this.floorNow = sys.ctl.floorAt(_c.x, _c.z, s.position.y - HIP);
      this.waterNow = sys.ctl.waterAt(_c.x, _c.z);
    }
    const floorNow = this.phase === 'transform' ? this.floor : this.floorNow;
    const waterNow = this.phase === 'transform' ? this.water : this.waterNow;
    const hover = s.mode !== 'ground' && s.speed < 20;
    this.answers.update(realDt, shown, this.phase === 'transform', hover, _c, floorNow, waterNow);
    const vortexOn = shown === 'violet' && ctx.quality.level !== 'low';
    this.vortex.update(realDt, vortexOn, _c, floorNow, HF.color[3]);
    this.cracks.update(realDt);
    this.rocks.update(realDt, dt, _c.x, _c.z);
    this.bursts.update(realDt);
    // ── the sound ──
    const snd = this.sound;
    snd.phase = this.phase === 'transform' ? 1 : this.phase === 'down' ? 2 : 0;
    snd.k = this.phase === 'idle' ? 0 : Math.min(1, this.t / Math.max(0.1, this.dur));
    snd.form = si;
    snd.violet = shown === 'violet';
    snd.aura = this.phase === 'idle' && shown !== 'base' ? 1 : 0;
  }

  uiUpdate(realDt: number): void {
    const ctx = this.ctx;
    const allowed = ctx.game.state === 'driving' && (ctx.game.mode as string) === 'hero' && !!this.hero()?.active;
    this.radial.update(realDt, allowed);
    // time holds never outlive the game state they were made in
    if (ctx.game.state !== 'driving' && ctx.game.state !== 'paused' && (this.holding || this.dipT >= 0)) {
      this.releaseTime();
      this.dipT = -1;
      ctx.game.holdTimeScale('heroForms.dip', null);
    }
  }

  /** A falling chunk lands: a puff of dust. */
  private rockDust(x: number, y: number, z: number, size: number): void {
    const k = fxKit(this.ctx);
    if (!k) return;
    const s = k.s;
    for (let j = 0; j < 3; j++) {
      s.reset();
      s.x = x + (Math.random() - 0.5) * size;
      s.y = y + 0.2;
      s.z = z + (Math.random() - 0.5) * size;
      s.vx = (Math.random() - 0.5) * 3;
      s.vy = 0.6 + Math.random() * 1.2;
      s.vz = (Math.random() - 0.5) * 3;
      s.air(2, k.wind, -0.2);
      s.floor = y;
      s.life = 1 + Math.random() * 0.8;
      s.size0 = 0.4 + size;
      s.size1 = 1.4 + size * 3;
      s.rot = Math.random() * 6.28;
      s.cell = j & 1 ? CELL.DUST : CELL.SMOKE_B;
      s.ramp = RAMP.DUST;
      s.tint(0.62, 0.58, 0.52, 0.75);
      k.main.emit(s, k.time);
    }
  }

  private shift(dx: number, dz: number): void {
    this.anchor.x -= dx;
    this.anchor.z -= dz;
    this.lastAt.x -= dx;
    this.lastAt.z -= dz;
    this.cam.shift(dx, dz);
    this.rocks.shift(dx, dz);
    this.bursts.shift(dx, dz);
  }
}
