import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { skyGround, skySurface } from '../../missiles/ground';
import { HeroSystem } from '../hero/HeroSystem';
import type { HeroActionId, HeroPower } from '../hero/types';
import { BodyPush } from '../hero-beams/push';
import { Cracks } from '../hero-forms/Cracks';
import { Rocks } from '../hero-forms/Rocks';
import { Vortex } from '../hero-forms/Vortex';
import { DomeMesh } from '../hero-orb/visuals';
import { STRUGGLE } from './config';
import { Finishers } from './Finishers';
import { MashHud } from './MashHud';
import { Overflow } from './Overflow';
import { beamCasters, casterById, segSegDist2, type BeamCaster } from './registry';
import type { ClashStatus, FinisherKind, HeroStruggleApi } from './types';
import { ClashBall } from './visuals';

const UP = new THREE.Vector3(0, 1, 0);
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _c = new THREE.Vector3();
const _d = new THREE.Vector3();
const _e = new THREE.Vector3();
const _p = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _col = new THREE.Color();
const _st = { s: 0, t: 0 };
const SND = { kind: 'lock' as 'lock' | 'pulse' | 'crackle' | 'arc' | 'win' | 'lose' | 'mutual' | 'finImpact' | 'whoosh', position: new THREE.Vector3(), power: 1 };
const EV = { position: new THREE.Vector3(), opponent: '' };
const EV_END = { winner: '', position: new THREE.Vector3() };
const FOE_DEFAULT: readonly number[] = [1, 0.1, 0.14];
const TAPS = 64;
const FORM_BONUS: Record<string, number> = { base: 0, gold: 1, blue: 2, violet: 3 };
type Winner = 'hero' | 'opp' | 'mutual' | 'broken';

function clamp(x: number, a: number, b: number): number {
  return x < a ? a : x > b ? b : x;
}

/**
 * H10 · BEAM STRUGGLE (feature 'heroStruggle', a HeroPower of priority 40: it owns FIRE / ALT during a lock and every
 * action during a finisher). Each fixed step the hero's beam is tested against every other firing beam of the registry
 * (registry.ts): close enough (segments within (r1 + r2) × pad) and head-on (> 120°) → LOCK. Both beams end at the clash
 * point C = lerp(hero palms, opponent palms, s); every 0.1 s s += 0.012 × (your mash − theirs) (presses in the last
 * second, + form bonus). s at either end = that side loses; 8 s cap = whoever is ahead (a tie = mutual blast, H07's
 * dome r 120). During the lock: the ball of light grows 6 → 25 m, lightning crawls on it, a shock pulse every 0.8 s
 * hops the cars below, cracks and floating rocks under C (H04's), time × 0.5, a wide orbit camera; after 4 s overflow
 * arcs spray off and slice towers / planes (Overflow.ts). After: the scar (glass along the path, a spinning cloud
 * ring above for 60 s). FINISH (FIRE + ALT) on a nearly beaten opponent: Finishers.ts. LOCAL coordinates, shifted.
 */
export class StruggleSystem implements FeatureSystem, HeroStruggleApi {
  readonly name = 'heroStruggle';
  locked = false;
  private opp: BeamCaster | null = null;
  private s = 0.5;
  private t = 0;
  private tickAcc = 0;
  private sMin = 0.5;
  private sMax = 0.5;
  /** Clash point (LOCAL) and the unit axis hero → opponent. */
  readonly C = new THREE.Vector3();
  private readonly axis = new THREE.Vector3(0, 0, 1);
  private readonly pathA = new THREE.Vector3();
  private readonly pathB = new THREE.Vector3();
  private dist = 100;
  // mash
  private readonly taps = new Float64Array(TAPS);
  private tapI = 0;
  private rclock = 0;
  private fireWas = false;
  private altWas = false;
  private fireDownAt = -9;
  private altDownAt = -9;
  private holdAcc = 0;
  private agentAcc = 0;
  private mashNow = 0;
  private foeMash = 0;
  private noise = 0;
  private noiseTo = 0;
  private noiseT = 0;
  private anyKey = false;
  // lock fx pacing
  private pulseT = 0;
  private arcT = 0;
  private crackleT = 0;
  private flareT = 0;
  private trauma = 0;
  private groundFx = false;
  private readonly groundAt = new THREE.Vector3();
  private yaw0 = 0;
  private pitch0 = 0;
  private camAng = 0;
  private camSide = 1;
  private camHoldT = 0;
  private ballFade = 0;
  private ballR = 6;
  private readonly foeCol = [1, 0.1, 0.14];
  // forced lock (`hero clash`)
  private forcedUntil = -1;
  private armT = 0;
  private armFired = false;
  // the result surge
  private surgeT = 0;
  private surgeHero = false;
  private surgeCaster: BeamCaster | null = null;
  // scar
  private scarT = -1;
  private readonly scarAt = new THREE.Vector3();
  private scarGround = 0;
  private scarHex = 0xffd27a;
  // dome (mutual blast, meteor drop)
  private domeT = -1;
  private domeR = 90;
  private readonly domeAt = new THREE.Vector3();
  private readonly domeCol = [1, 0.95, 0.8];
  private finCd = 0;
  private relockCd = 0;
  readonly stats = { locks: 0, lastWinner: '', lastT: 0, wins: 0, losses: 0, mutual: 0 };

  private ball: ClashBall | null = null;
  private dome: DomeMesh | null = null;
  private readonly cracks = new Cracks();
  private readonly rocks: Rocks;
  private readonly vortex = new Vortex();
  readonly overflow: Overflow;
  private readonly push: BodyPush;
  readonly fin: Finishers;
  private readonly hud = new MashHud();
  private offs: (() => void)[] = [];
  private removePower: (() => void) | null = null;
  private readonly onKey = (): void => {
    this.anyKey = true;
  };
  private readonly camFn = (_dt: number, out: { position: THREE.Vector3; quaternion: THREE.Quaternion; fov: number }): boolean => this.cam(out);
  private readonly power: HeroPower = {
    id: 'heroStruggle',
    priority: 40,
    onAction: (a, ph) => this.onAction(a, ph),
    onReset: () => this.abort(),
    command: (args) => this.command(args),
    status: (out) => {
      out.clash = this.status();
    },
  };

  constructor(readonly ctx: GameContext) {
    this.rocks = new Rocks(ctx);
    this.overflow = new Overflow(ctx);
    this.push = new BodyPush(ctx);
    const self = this;
    this.fin = new Finishers(ctx, {
      hero: () => self.hero(),
      overflow: this.overflow,
      heroColor: () => self.heroColor(),
      dome: (at, r) => self.startDome(at, r, self.heroColor()),
      letterbox: (on, title, skip) => self.hud.letterbox(on, title, skip),
      sound: (k, at, p) => self.sound(k, at, p),
    });
  }

  // ───────────────────────────── lifecycle ─────────────────────────────
  init(): void {
    const ctx = this.ctx;
    const scene = ctx.engine.scene;
    this.ball = new ClashBall();
    this.dome = new DomeMesh();
    this.dome.mesh.userData.owner = 'heroStruggle';
    this.cracks.mesh.userData.owner = 'heroStruggle';
    this.rocks.mesh.userData.owner = 'heroStruggle';
    this.vortex.mesh.userData.owner = 'heroStruggle';
    scene.add(this.ball.mesh, this.dome.mesh, this.cracks.mesh, this.rocks.mesh, this.vortex.mesh);
    this.overflow.init();
    this.hud.init();
    try {
      warmMaterials(ctx, [
        { material: this.ball.material, geometry: this.ball.geometry },
        { material: this.dome.material, geometry: this.dome.geometry },
        { material: this.cracks.material, geometry: this.cracks.mesh.geometry },
        { material: this.vortex.material, geometry: this.vortex.mesh.geometry },
        { material: this.rocks.material, instanced: 'color', shadow: true, geometry: this.rocks.mesh.geometry },
      ]);
    } catch (err) {
      reportError('[heroStruggle] warm-up failed', err);
    }
    this.offs.push(
      ctx.events.on('originShift', ({ delta }) => this.shift(delta.x, delta.z)),
      ctx.events.on('carReset', () => {
        this.abort();
        this.clearScar();
      }),
    );
    const h = ctx.hero;
    if (h) this.removePower = h.addPower(this.power);
    try {
      this.saved = ctx.save.feature('heroStruggle', { holdToPush: false });
      if (this.saved.data.holdToPush) STRUGGLE.holdToPush = true;
    } catch (err) {
      reportError('[heroStruggle] save failed', err);
    }
    window.addEventListener('keydown', this.onKey, true);
    window.addEventListener('pointerdown', this.onKey, true);
  }

  dispose(): void {
    this.abort();
    for (const f of this.offs) f();
    this.offs = [];
    this.removePower?.();
    this.removePower = null;
    window.removeEventListener('keydown', this.onKey, true);
    window.removeEventListener('pointerdown', this.onKey, true);
    this.ball?.dispose();
    this.dome?.dispose();
    this.ball = null;
    this.dome = null;
    this.cracks.dispose();
    this.rocks.dispose();
    this.vortex.dispose();
    this.overflow.dispose();
    this.hud.dispose();
  }

  private hero(): HeroSystem | null {
    const h = this.ctx.hero;
    return h instanceof HeroSystem ? h : null;
  }

  private heroColor(): readonly number[] {
    return this.hero()?.kiColor ?? FOE_DEFAULT;
  }

  // ───────────────────────────── HeroStruggleApi ─────────────────────────────
  status(): ClashStatus {
    return {
      on: this.locked,
      opponent: this.opp?.id ?? '',
      s: Math.round(this.s * 1000) / 1000,
      t: Math.round(this.t * 100) / 100,
      mash: Math.round(this.mashNow * 10) / 10,
      foeMash: Math.round(this.foeMash * 10) / 10,
      arcs: this.overflow.fired,
      arcHits: this.overflow.hits,
      lastWinner: this.stats.lastWinner,
      lastT: Math.round(this.stats.lastT * 100) / 100,
      locks: this.stats.locks,
      finishReady: this.finishTarget() !== null,
      finisher: this.fin.kind,
    };
  }

  finish(kind: FinisherKind | 'auto' = 'auto', force = false): string {
    const h = this.hero();
    if (!h?.active) return 'error: become the hero first';
    if (this.fin.playing) return `error: ${this.fin.kind} is playing`;
    const t = this.finishTarget(force);
    if (!t) return force ? 'error: no opponent to finish (spawn the rival: rival spawn)' : 'error: no opponent is nearly beaten (rival < 15 % HP)';
    if (this.locked) this.resolve('broken');
    const k: FinisherKind = kind === 'auto' ? this.fin.pick(t) : kind;
    if (!this.fin.start(k, t)) return 'error: the finisher could not start';
    this.anyKey = false;
    this.finCd = 1;
    return `${k === 'meteor' ? 'Meteor Drop' : k === 'overdrive' ? 'Nova Overdrive' : 'Skyline Breaker'} on ${t.label}`;
  }

  /** The nearest opponent a FINISH works on (force: any with a body to script, ≤ 1.5 km). */
  private finishTarget(force = false): BeamCaster | null {
    const h = this.hero();
    if (!h?.active || this.fin.playing) return null;
    const hp = h.ctl.state.position;
    let best: BeamCaster | null = null;
    let bd = (force ? 1500 : 600) ** 2;
    const list = beamCasters();
    for (let i = 0; i < list.length; i++) {
      const c = list[i];
      if (c.kind === 'hero' || !c.cine) continue;
      if (c.alive && !c.alive()) continue;
      if (!force && !(c.finishable?.() ?? false)) continue;
      const d = c.body.distanceToSquared(hp);
      if (d < bd) {
        bd = d;
        best = c;
      }
    }
    return best;
  }

  // ───────────────────────────── the power ─────────────────────────────
  private onAction(a: HeroActionId, _phase: 'press' | 'release'): boolean {
    if (this.fin.playing) return true;
    if (this.locked) return a === 'fire' || a === 'blast' || a === 'alt';
    return false;
  }

  /** R / Become away / reset: unlock, restore time, remove arcs and the ball; a finisher ends. */
  private abort(): void {
    if (this.fin.playing) this.fin.end(false);
    if (this.locked) this.resolve('broken', true);
    this.surgeT = 0;
    this.surgeCaster = null;
    this.armT = 0;
    this.forcedUntil = -1;
    this.overflow.clear();
    this.ball?.hide();
    this.ballFade = 0;
    this.camHoldT = 0;
    this.ctx.game.holdTimeScale('heroStruggle', null);
    this.ctx.game.holdTimeScale('heroStruggle.fin', null);
  }

  // ───────────────────────────── per step ─────────────────────────────
  fixedUpdate(dt: number): void {
    if (this.ctx.game.state !== 'driving') return;
    if (this.fin.playing) {
      this.fin.step(dt);
      return;
    }
    const hc = casterById('hero');
    if (!hc) return;
    this.stepArm(hc, dt);
    this.stepSurge(hc, dt);
    if (!this.locked) {
      // no re-lock on the lingering ends of the beams that just resolved
      this.relockCd -= dt;
      if (hc.firing() && this.relockCd <= 0) this.tryLock(hc);
      return;
    }
    const opp = this.opp;
    const h = this.hero();
    if (!opp || !h?.active) {
      this.resolve('broken');
      return;
    }
    // a beam went out: the opponent's → your beam surges through; yours → it simply ends
    if (!opp.firing() || (opp.alive && !opp.alive())) {
      this.resolve(hc.firing() ? 'hero' : 'broken');
      return;
    }
    if (!hc.firing()) {
      this.resolve('broken');
      return;
    }
    this.placeC(hc, opp, h);
    hc.lock(this.C);
    opp.lock(this.C);
  }

  /** C = lerp(your palms, theirs, s), nudged sideways by the mouse (± 0.4 rad of look from the lock start). */
  private placeC(hc: BeamCaster, opp: BeamCaster, h: HeroSystem): void {
    _d.subVectors(opp.origin, hc.origin);
    this.dist = Math.max(4, _d.length());
    this.axis.copy(_d).multiplyScalar(1 / this.dist);
    this.C.lerpVectors(hc.origin, opp.origin, this.s);
    const s = h.ctl.state;
    let dy = s.yaw - this.yaw0;
    while (dy > Math.PI) dy -= Math.PI * 2;
    while (dy < -Math.PI) dy += Math.PI * 2;
    const sx = clamp(dy / 0.4, -1, 1);
    const sy = clamp((s.pitch - this.pitch0) / 0.3, -1, 1);
    const k = Math.min(30, this.dist * 0.08) * Math.min(1, this.s * 4, (1 - this.s) * 4);
    _e.crossVectors(this.axis, UP);
    if (_e.lengthSq() < 1e-4) _e.set(1, 0, 0);
    _e.normalize();
    this.C.addScaledVector(_e, -sx * k).addScaledVector(UP, sy * k * 0.6);
  }

  private tryLock(hc: BeamCaster): void {
    const list = beamCasters();
    const forced = this.rclock < this.forcedUntil;
    const cosLock = Math.cos((STRUGGLE.lockDeg * Math.PI) / 180);
    for (let i = 0; i < list.length; i++) {
      const c = list[i];
      if (c === hc || !c.firing() || (c.alive && !c.alive())) continue;
      let s0 = 0.5;
      if (!forced) {
        if (hc.dir.dot(c.dir) > cosLock) continue;
        _a.copy(hc.origin).addScaledVector(hc.dir, hc.length());
        _b.copy(c.origin).addScaledVector(c.dir, c.length());
        const d2 = segSegDist2(hc.origin, _a, c.origin, _b, _st);
        const tol = (hc.radius() + c.radius()) * STRUGGLE.lockPad + STRUGGLE.lockExtra;
        if (d2 > tol * tol) continue;
        // the contact ratio along the line between the casters
        _a.copy(hc.origin).addScaledVector(hc.dir, hc.length() * _st.s);
        _d.subVectors(c.origin, hc.origin);
        const L2 = _d.lengthSq();
        if (L2 < 16) continue;
        s0 = _e.subVectors(_a, hc.origin).dot(_d) / L2;
      }
      s0 += STRUGGLE.chargeShift * (hc.power() - c.power());
      this.startLock(hc, c, clamp(s0, 0.2, 0.8));
      return;
    }
  }

  private startLock(hc: BeamCaster, c: BeamCaster, s0: number): void {
    const h = this.hero();
    if (!h) return;
    const ctx = this.ctx;
    this.locked = true;
    this.opp = c;
    this.s = s0;
    this.sMin = this.sMax = s0;
    this.t = 0;
    this.tickAcc = 0;
    this.taps.fill(-9);
    this.holdAcc = 0;
    this.agentAcc = 0;
    this.noise = this.noiseTo = 0;
    this.noiseT = 0;
    this.pulseT = 0.25;
    this.arcT = STRUGGLE.overflowAfter;
    this.crackleT = 0;
    this.flareT = 0;
    this.groundFx = false;
    this.overflow.fired = 0;
    this.overflow.hits = 0;
    this.forcedUntil = -1;
    this.armT = 0;
    this.surgeT = 0;
    this.yaw0 = h.ctl.state.yaw;
    this.pitch0 = h.ctl.state.pitch;
    this.pathA.copy(hc.origin);
    this.pathB.copy(c.origin);
    this.placeC(hc, c, h);
    const col = c.color?.() ?? FOE_DEFAULT;
    this.foeCol[0] = col[0];
    this.foeCol[1] = col[1];
    this.foeCol[2] = col[2];
    // the camera starts on the side it already is
    _e.crossVectors(this.axis, UP).normalize();
    this.camSide = _a.subVectors(ctx.engine.camera.position, this.C).dot(_e) >= 0 ? 1 : -1;
    this.camAng = 0;
    this.ballR = STRUGGLE.ballFrom;
    this.ballFade = 1;
    hc.lock(this.C);
    c.lock(this.C);
    ctx.game.holdTimeScale('heroStruggle', STRUGGLE.slow);
    h.cameraOverride(this.camFn);
    h.hold('heroStruggle', true);
    h.fxs.flare(this.C, 1.3, h.kiColor);
    h.shake(0.6);
    this.stats.locks++;
    EV.position.copy(this.C);
    EV.opponent = c.id;
    ctx.events.emit('beamClash', EV);
    ctx.events.emit('toast', { text: '⚡ BEAM STRUGGLE · MASH!', ms: 1500 });
    this.sound('lock', this.C, 1);
    try {
      ctx.features.shockwave?.spawn({ position: this.C, tier: 'medium', strength: 0.7, damage: false, airOnly: true, pure: true, source: 'hero.clash' });
    } catch (err) {
      reportError('[heroStruggle] lock ring failed', err);
    }
  }

  /** `hero clash`: the rival beams at you; once his beam is up yours answers (a 1 s charge) and the lock is forced. */
  private stepArm(hc: BeamCaster, dt: number): void {
    if (this.armT <= 0) return;
    this.armT -= dt;
    const h = this.hero();
    const opp = casterById('rival');
    if (!h?.active || !opp) {
      this.armT = 0;
      return;
    }
    if (opp.firing()) {
      opp.extend?.(1.6);
      // until yours answers, his beam pushes toward the middle (it does not stagger you while you charge)
      if (!hc.firing()) opp.lock(_p.lerpVectors(opp.origin, h.ctl.state.position, 0.5));
      if (!this.armFired && !hc.firing()) {
        this.armFired = true;
        const hb = this.ctx.features.heroBeams;
        if (hb && !hb.charging && !hb.beamOn) h.command(['beam', 'at', 'rival', 'charge', '1.2'], 'hero beam at rival charge 1.2');
      }
    }
    if (this.armT <= 0) this.forcedUntil = -1;
  }

  private stepSurge(hc: BeamCaster, dt: number): void {
    if (this.surgeT <= 0) return;
    this.surgeT -= dt;
    const c = this.surgeCaster;
    const h = this.hero();
    if (this.surgeHero) {
      // your beam rides the loser as he flies
      if (c && hc.firing()) hc.lock(_p.copy(c.body));
      if (this.surgeT <= 0) hc.lock(null, 0.15);
    } else if (c && h) {
      if (c.firing()) c.lock(_p.copy(h.ctl.state.position));
      if (this.surgeT <= 0) c.lock(null, 0.1);
    }
    if (this.surgeT <= 0) this.surgeCaster = null;
  }

  // ───────────────────────────── per frame ─────────────────────────────
  update(dt: number): void {
    const ctx = this.ctx;
    const realDt = ctx.engine.realDt;
    this.rclock += realDt;
    this.readInput(realDt);
    this.overflow.update(realDt);
    this.updateDome(dt);
    this.updateScar(realDt);
    this.fin.update(realDt, this.anyKey);
    this.anyKey = false;
    if (this.camHoldT > 0) {
      this.camHoldT -= realDt;
      if (this.camHoldT <= 0 && !this.locked && !this.fin.playing) this.hero()?.cameraOverride(null);
    }
    this.cracks.update(realDt);
    this.rocks.update(realDt, dt, this.groundAt.x, this.groundAt.z);
    if (!this.locked) {
      // the ball bursts and fades after a lock
      if (this.ballFade > 0 && this.ball) {
        this.ballFade = Math.max(0, this.ballFade - realDt * 2.5);
        const k = 1 - this.ballFade;
        if (this.ballFade <= 0) this.ball.hide();
        else this.ball.set(this.C, this.ballR * (1 + 1.6 * k), this.heroColor(), this.foeCol, this.axis, 0, this.ballFade * 1.4, realDt);
      }
      return;
    }
    this.stepLock(dt, realDt);
  }

  /** Taps: fresh FIRE edges (X01's auto-fire repeats are not taps), hold-to-push, the agent's rate; the chord. */
  private readInput(realDt: number): void {
    const input = this.ctx.input;
    const fh = input.held('weapon.fire');
    const ah = input.held('weapon.alt');
    const h = this.hero();
    const on = !!h?.active;
    if (fh && !this.fireWas) {
      this.fireDownAt = this.rclock;
      if (this.locked) this.tap();
      this.anyKey = true;
    }
    if (ah && !this.altWas) {
      this.altDownAt = this.rclock;
      this.anyKey = true;
    }
    this.fireWas = fh;
    this.altWas = ah;
    if (this.locked) {
      if ((fh || this.touchHeld) && STRUGGLE.holdToPush) {
        this.holdAcc += realDt * STRUGGLE.holdRate;
        while (this.holdAcc >= 1) {
          this.holdAcc -= 1;
          this.tap();
        }
      }
      if (STRUGGLE.agentMash > 0) {
        this.agentAcc += realDt * STRUGGLE.agentMash;
        while (this.agentAcc >= 1) {
          this.agentAcc -= 1;
          this.tap();
        }
      }
    }
    // FINISH = FIRE + ALT together (within 0.35 s, both held)
    this.finCd -= realDt;
    if (on && fh && ah && !this.locked && !this.fin.playing && this.finCd <= 0 && Math.abs(this.fireDownAt - this.altDownAt) < 0.35 && this.rclock - Math.max(this.fireDownAt, this.altDownAt) < 0.1) {
      if (this.finishTarget()) {
        this.finCd = 1;
        this.finish('auto');
      }
    }
  }

  private touchHeld = false;
  private saved: { data: { holdToPush: boolean }; update(fn: (d: { holdToPush: boolean }) => void): void } | null = null;

  /** Phone MASH button: a press = a tap; held counts with "hold to push". */
  touchHold(down: boolean): void {
    if (down) this.tap();
    this.touchHeld = down;
  }

  /** A FINISH is offered right now (HUD buttons poll it at 5 Hz). */
  finishReady(): boolean {
    return !this.locked && !this.fin.playing && this.finishTarget() !== null;
  }

  /** The accessibility setting (saved). */
  setHoldToPush(on: boolean): void {
    STRUGGLE.holdToPush = on;
    this.saved?.update((d) => {
      d.holdToPush = on;
    });
  }

  /** One mash press (the phone's MASH button calls it too). */
  tap(): void {
    if (!this.locked) return;
    this.taps[this.tapI] = this.rclock;
    this.tapI = (this.tapI + 1) % TAPS;
  }

  private mashRate(): number {
    let n = 0;
    const from = this.rclock - 1;
    for (let i = 0; i < TAPS; i++) if (this.taps[i] > from) n++;
    return n;
  }

  private stepLock(dt: number, realDt: number): void {
    const ctx = this.ctx;
    const h = this.hero();
    const opp = this.opp;
    if (!h || !opp) return;
    this.t += realDt;
    // the push: every 0.1 s, your mash vs theirs (± a slow random walk of noise)
    this.noiseT -= realDt;
    if (this.noiseT <= 0) {
      this.noiseT = 0.35;
      this.noiseTo = (Math.random() * 2 - 1) * STRUGGLE.noise;
    }
    this.noise += (this.noiseTo - this.noise) * Math.min(1, realDt * 4);
    this.mashNow = this.mashRate();
    const mine = this.mashNow > 0 ? this.mashNow + (FORM_BONUS[h.ctl.state.form] ?? 0) : 0;
    this.foeMash = Math.max(0, (opp.mashRate?.() ?? 8) + this.noise + (opp.formBonus?.() ?? 0));
    this.tickAcc += realDt;
    while (this.tickAcc >= STRUGGLE.tick) {
      this.tickAcc -= STRUGGLE.tick;
      this.s += STRUGGLE.push * (mine - this.foeMash);
    }
    this.s = clamp(this.s, 0, 1);
    this.sMin = Math.min(this.sMin, this.s);
    this.sMax = Math.max(this.sMax, this.s);
    if (this.s <= STRUGGLE.loseAt) return this.resolve('opp');
    if (this.s >= 1 - STRUGGLE.loseAt) return this.resolve('hero');
    if (this.t >= STRUGGLE.cap) {
      const lead = this.s - 0.5;
      return this.resolve(Math.abs(lead) < STRUGGLE.mutualBand ? 'mutual' : lead > 0 ? 'hero' : 'opp');
    }
    const u = Math.min(1, this.t / STRUGGLE.cap);
    this.ballR = STRUGGLE.ballFrom + (STRUGGLE.ballTo - STRUGGLE.ballFrom) * u;
    const C = this.C;
    const hcol = h.kiColor;
    const pulse = 0.5 + 0.5 * Math.sin(this.t * 17);
    this.ball?.set(C, this.ballR * (0.93 + 0.1 * pulse), hcol, this.foeCol, this.axis, (this.s - 0.5) * 2, 1 + 0.25 * pulse, realDt);
    // sparks / flares at the knot, lightning crawling off the ball
    this.flareT -= realDt;
    if (this.flareT <= 0) {
      this.flareT = 0.09;
      h.fxs.flare(C, 0.5 + 0.5 * u + 0.3 * Math.random(), Math.random() < 0.5 ? hcol : this.foeCol);
    }
    this.crackleT -= realDt;
    if (this.crackleT <= 0) {
      this.crackleT = 0.08 + Math.random() * 0.1;
      const ss = ctx.features.stormstrike;
      if (ss && ctx.quality.level !== 'low') {
        _a.set(Math.random() * 2 - 1, Math.random() * 2 - 1, Math.random() * 2 - 1).normalize();
        _b.set(Math.random() * 2 - 1, Math.random() * 2 - 1, Math.random() * 2 - 1).normalize();
        const R = this.ballR;
        _a.multiplyScalar(R * 0.9).add(C);
        _b.multiplyScalar(R * (1.4 + Math.random() * 1.6)).add(C);
        ss.arc(_a, _b, 0.25 + u * 0.4, 0.15 + Math.random() * 0.15);
      }
      if (Math.random() < 0.4) this.sound('crackle', C, 0.4 + 0.6 * u);
    }
    // ground below: cracks + floating rocks (H04), set up once when the clash is low enough
    const g = skySurface(ctx, C.x, C.z);
    const gd = skyGround(ctx, C.x, C.z);
    const agl = C.y - g;
    if (!this.groundFx && agl < STRUGGLE.groundFx && g - gd < 0.3) {
      this.groundFx = true;
      this.groundAt.set(C.x, g, C.z);
      _col.setRGB(hcol[0], hcol[1], hcol[2]);
      const hex = _col.getHex();
      this.cracks.start(this.groundAt, 38, hex, 1.8, 10, 12);
      this.rocks.start(C.x, g, C.z, 34, ctx.quality.level === 'low' ? 8 : 18, hex, 1.6);
    }
    // a shock pulse every 0.8 s: cars below hop, people ragdoll, the camera thumps
    this.pulseT -= realDt;
    if (this.pulseT <= 0) {
      this.pulseT += STRUGGLE.pulseS;
      const low = agl < STRUGGLE.groundFx;
      _p.set(C.x, g, C.z);
      try {
        ctx.features.shockwave?.spawn({ position: low ? _p : C, tier: 'small', strength: 0.35 + 0.5 * u, damage: false, airOnly: !low, pure: true, source: 'hero.clash' });
        if (low) {
          this.push.radial(_p, STRUGGLE.pulseR, STRUGGLE.pulseDv * (0.6 + 0.6 * u), 6, 1.2, 18);
          ctx.npcs.ragdollBlast?.(_p, STRUGGLE.pulseR, 9 + 6 * u);
          if (this.rocks.active) this.rocks.drop(C.x, C.z, 1.5);
          this.cracks.flash();
        }
      } catch (err) {
        reportError('[heroStruggle] pulse failed', err);
      }
      this.trauma = Math.min(1, this.trauma + 0.45);
      h.shake(0.35 + 0.3 * u);
      this.sound('pulse', C, 0.5 + 0.5 * u);
    }
    // overflow: raw beam sprays off the clash after 4 s
    if (this.t >= STRUGGLE.overflowAfter) {
      this.arcT -= realDt;
      if (this.arcT <= 0 || this.overflow.fired === 0) {
        this.arcT = STRUGGLE.overflowEvery;
        this.overflow.pickDir(C, this.axis, _d);
        const col = Math.random() < 0.5 ? hcol : this.foeCol;
        this.overflow.fire(C, _d, STRUGGLE.arcLen, STRUGGLE.arcR, STRUGGLE.arcLife, col, STRUGGLE.arcDp);
        this.sound('arc', C, 0.8);
      }
    }
    this.trauma = Math.max(0, this.trauma - realDt * 2.2);
    this.camAng += realDt * 0.1;
    void dt;
  }

  // ───────────────────────────── the result ─────────────────────────────
  private resolve(w: Winner, quiet = false): void {
    if (!this.locked) return;
    const ctx = this.ctx;
    const hc = casterById('hero');
    const opp = this.opp;
    const h = this.hero();
    const at = EV_END.position.copy(this.C);
    this.locked = false;
    this.opp = null;
    this.relockCd = 1.5;
    ctx.game.holdTimeScale('heroStruggle', null);
    h?.hold('heroStruggle', false);
    this.stats.lastT = this.t;
    this.stats.lastWinner = w === 'hero' ? 'hero' : w === 'opp' ? opp?.id ?? 'opponent' : w;
    if (this.rocks.active) this.rocks.drop(this.groundAt.x, this.groundAt.z, 6);
    if (this.groundFx) this.cracks.flash();
    if (quiet || !h || !hc || !opp) {
      hc?.lock(null, 0.05);
      opp?.lock(null, 0.05);
      this.ball?.hide();
      this.ballFade = 0;
      h?.cameraOverride(null);
      EV_END.winner = 'broken';
      ctx.events.emit('beamClashEnd', EV_END);
      return;
    }
    this.camHoldT = w === 'broken' ? 0.01 : 1.6;
    try {
      switch (w) {
        case 'hero': {
          // your beam surges along the whole line and swallows him
          opp.lock(null, 0);
          this.surgeT = 0.7;
          this.surgeHero = true;
          this.surgeCaster = opp;
          _d.subVectors(opp.body, hc.origin).normalize();
          ctx.fx.explosionEx?.({ position: opp.body, radius: STRUGGLE.winR, kind: 'impact', light: true });
          ctx.damage?.apply({ position: opp.body, radius: STRUGGLE.winR, impulse: 30, kind: 'beam', damage: 5000, source: 'hero.clash', sourceRef: h });
          ctx.features.shockwave?.spawn({ position: opp.body, tier: 'medium', strength: 0.8, damage: false, airOnly: true, pure: true, source: 'hero.clash' });
          opp.onLost?.(at, _d);
          this.stats.wins++;
          ctx.game.slowMo(0.3, 0.8);
          ctx.events.emit('toast', { text: `💥 YOUR BEAM WINS · ${opp.label.toUpperCase()} SWALLOWED`, ms: 1800 });
          this.sound('win', opp.body, 1);
          break;
        }
        case 'opp': {
          // his beam surges and blows you backwards through what is behind you
          hc.lock(null, 0.05);
          this.surgeT = 0.5;
          this.surgeHero = false;
          this.surgeCaster = opp;
          const hs = h.ctl.state;
          _d.subVectors(hs.position, opp.origin).normalize();
          ctx.fx.explosionEx?.({ position: hs.position, radius: 18, kind: 'impact', light: true });
          _e.copy(_d).multiplyScalar(STRUGGLE.heroKnock);
          _e.y = Math.max(_e.y, 14);
          h.knock(_e);
          h.ctl.tumble = 2;
          opp.onWon?.(at);
          this.stats.losses++;
          ctx.game.slowMo(0.3, 0.8);
          ctx.events.emit('toast', { text: '💫 OVERPOWERED · BLOWN BACK', ms: 1800 });
          this.sound('lose', hs.position, 1);
          break;
        }
        case 'mutual': {
          hc.lock(null, 0.05);
          opp.lock(null, 0.05);
          const R = STRUGGLE.mutualDome;
          const gC = skySurface(ctx, at.x, at.z);
          ctx.fx.blast?.({ position: at, tier: 'huge', radius: R, fireball: 40, impulse: 35, shock: false, source: 'hero.clash', sourceRef: h, style: 'auto' });
          ctx.features.shockwave?.spawn({ position: at.y - gC < R ? _p.set(at.x, gC, at.z) : at, tier: 'huge', strength: 1, inner: R * 0.7, airOnly: at.y - gC > R, source: 'hero.clash' });
          this.startDome(at, R, h.kiColor);
          _d.subVectors(h.ctl.state.position, at).normalize();
          _e.copy(_d).multiplyScalar(100);
          _e.y = Math.max(_e.y, 18);
          h.knock(_e);
          h.ctl.tumble = 1.4;
          _d.subVectors(opp.body, at).normalize();
          opp.onMutual?.(at, _d);
          this.stats.mutual++;
          ctx.game.slowMo(0.25, 1);
          ctx.events.emit('toast', { text: '☀ MUTUAL BLAST', ms: 1800 });
          this.sound('mutual', at, 1);
          break;
        }
        default:
          hc.lock(null, 0.3);
          opp.lock(null, 0.3);
          break;
      }
    } catch (err) {
      reportError('[heroStruggle] resolve failed', err);
    }
    this.makeScar(hc, opp);
    EV_END.winner = this.stats.lastWinner;
    ctx.events.emit('beamClashEnd', EV_END);
  }

  // ───────────────────────────── the scar ─────────────────────────────
  /** Glass along the ground under the path the clash point travelled, a slow cloud ring above it for 60 s. */
  private makeScar(hc: BeamCaster, opp: BeamCaster): void {
    const ctx = this.ctx;
    if (this.t < 1.5) return;
    const cr = ctx.craters;
    const C = this.C;
    const g = skySurface(ctx, C.x, C.z);
    if (cr && C.y - g < 600) {
      // the projection of the clash line between the path ends (padded 25 m each side), a mark every 14 m
      _a.lerpVectors(hc.origin, opp.origin, Math.max(0, this.sMin - 0.05));
      _b.lerpVectors(hc.origin, opp.origin, Math.min(1, this.sMax + 0.05));
      _a.y = _b.y = 0;
      _d.subVectors(_b, _a);
      const L = Math.min(400, _d.length());
      if (L > 1) _d.multiplyScalar(1 / _d.length());
      const n = Math.max(1, Math.round((L + 50) / 14));
      try {
        for (let i = 0; i <= n; i++) {
          _p.copy(_a).addScaledVector(_d, -25 + (i * (L + 50)) / n);
          const gy = skySurface(ctx, _p.x, _p.z);
          if (gy > skyGround(ctx, _p.x, _p.z) + 0.3) continue; // water
          _p.y = gy;
          cr.mark(_p, 6 + Math.random() * 3, 'glass', 600);
        }
        _p.set(C.x, g, C.z);
        cr.mark(_p, 14, 'molten', 600);
      } catch (err) {
        reportError('[heroStruggle] scar failed', err);
      }
    }
    if (ctx.quality.level !== 'low') {
      this.scarT = 0;
      this.scarAt.copy(C);
      this.scarGround = g;
      _col.setRGB(this.foeCol[0] * 0.5 + 0.5, this.foeCol[1] * 0.5 + 0.4, this.foeCol[2] * 0.5 + 0.4);
      this.scarHex = _col.getHex();
      this.vortex.hide();
      this.vortex.flash(1);
    }
  }

  private updateScar(realDt: number): void {
    if (this.scarT < 0) return;
    this.scarT += realDt;
    const on = this.scarT < STRUGGLE.scarS;
    this.vortex.update(realDt, on, this.scarAt, this.scarGround, this.scarHex);
    if (!on && !this.vortex.mesh.visible) this.scarT = -1;
  }

  private clearScar(): void {
    this.scarT = -1;
    this.vortex.hide();
    this.cracks.hide();
    this.rocks.clear();
    this.domeT = -1;
    this.dome?.hide();
  }

  // ───────────────────────────── dome (H07's mesh) ─────────────────────────────
  private startDome(at: THREE.Vector3, r: number, col: readonly number[]): void {
    this.domeT = 0;
    this.domeR = r;
    this.domeAt.copy(at);
    this.domeCol[0] = col[0] * 0.4 + 0.6;
    this.domeCol[1] = col[1] * 0.4 + 0.6;
    this.domeCol[2] = col[2] * 0.4 + 0.6;
  }

  private updateDome(dt: number): void {
    const dome = this.dome;
    if (!dome || this.domeT < 0) return;
    this.domeT += dt;
    const t = this.domeT;
    const rise = 0.35, hold = 1.1, end = 2.4;
    if (t >= end) {
      this.domeT = -1;
      dome.hide();
      return;
    }
    let r: number, I: number, er = 0;
    if (t < rise) {
      const u = t / rise;
      r = this.domeR * (0.12 + 0.88 * (1 - Math.pow(1 - u, 3)));
      I = 3.2 + 5 * Math.exp(-t * 9);
    } else if (t < hold) {
      r = this.domeR * (1 + 0.03 * ((t - rise) / (hold - rise)));
      I = 3.2 - 0.6 * ((t - rise) / (hold - rise));
    } else {
      const u = (t - hold) / (end - hold);
      r = this.domeR * (1.03 + 0.06 * u);
      I = 2.6 * (1 - u * u);
      er = u * 1.1;
    }
    const q = this.ctx.quality.level;
    dome.set(this.domeAt, r, this.domeCol, I, er, this.rclock, q === 'low' ? 1 : q === 'medium' ? 2 : 3, 1);
  }

  // ───────────────────────────── camera ─────────────────────────────
  /** Wide orbit around the clash point at 0.6 × the casters' distance, on the side it started, a slow drift. */
  private cam(out: { position: THREE.Vector3; quaternion: THREE.Quaternion; fov: number }): boolean {
    if (!this.locked && this.camHoldT <= 0) return false;
    const C = this.C;
    const D = clamp(this.dist * STRUGGLE.camK, STRUGGLE.camMin, STRUGGLE.camMax);
    _c.crossVectors(this.axis, UP);
    if (_c.lengthSq() < 1e-4) _c.set(1, 0, 0);
    _c.normalize().multiplyScalar(this.camSide);
    _e.set(this.axis.x, 0, this.axis.z);
    if (_e.lengthSq() > 1e-4) _e.normalize();
    const a = Math.sin(this.camAng) * 0.5 - 0.25;
    out.position.copy(C).addScaledVector(_c, D * Math.cos(a)).addScaledVector(_e, D * Math.sin(a)).addScaledVector(UP, D * 0.22);
    const g = skySurface(this.ctx, out.position.x, out.position.z) + 4;
    if (out.position.y < g) out.position.y = g;
    // the pulses thump the lens
    const k = this.trauma * this.trauma * 0.9;
    if (k > 0.001) {
      out.position.x += (Math.random() * 2 - 1) * k;
      out.position.y += (Math.random() * 2 - 1) * k;
    }
    _m.lookAt(out.position, C, UP);
    out.quaternion.setFromRotationMatrix(_m);
    out.fov = 52 + 6 * Math.min(1, this.t / STRUGGLE.cap) + 5 * this.trauma;
    return true;
  }

  // ───────────────────────────── misc ─────────────────────────────
  private sound(kind: typeof SND.kind, at: THREE.Vector3, power: number): void {
    SND.kind = kind;
    SND.position.copy(at);
    SND.power = power;
    this.ctx.events.emit('heroStruggle.sound', SND);
  }

  private shift(dx: number, dz: number): void {
    for (const v of [this.C, this.pathA, this.pathB, this.groundAt, this.scarAt, this.domeAt]) {
      v.x -= dx;
      v.z -= dz;
    }
    this.overflow.shift(dx, dz);
    this.rocks.shift(dx, dz);
    this.fin.shift(dx, dz);
  }

  uiUpdate(_realDt: number): void {
    const on = this.locked && this.ctx.game.state === 'driving';
    const touch = this.ctx.quality.isMobile;
    const keys = touch ? 'TAP MASH FAST' : STRUGGLE.holdToPush ? 'HOLD OR MASH FIRE' : 'MASH LEFT MOUSE / J · PAD: MASH FIRE';
    this.hud.update(on, this.s, this.mashNow, this.foeMash, this.opp?.label ?? '', keys);
  }

  // ───────────────────────────── commands ─────────────────────────────
  /** `hero clash` · `hero mash [rate|off]` · `hero finish [meteor|overdrive|skyline]` · `hero clash status`. */
  private command(args: string[]): string | null {
    const sub = args[0];
    switch (sub) {
      case 'clash': {
        if (args[1] === 'status') return JSON.stringify(this.status());
        const h = this.hero();
        if (!h?.active) return 'error: become the hero first';
        if (this.locked) return 'already locked';
        const rv = this.ctx.features.rival;
        if (!rv?.active) return 'error: no rival (rival spawn first)';
        const r = this.ctx.commands.exec('rival beam');
        if (r.startsWith('error')) return r;
        this.forcedUntil = this.rclock + STRUGGLE.forceWindow + 4;
        this.armT = STRUGGLE.forceWindow + 4;
        this.armFired = false;
        return 'clash armed: Vantor lines up his beam, yours answers when it fires (forced lock)';
      }
      case 'mash': {
        const w = args[1];
        if (w === 'off' || w === '0') {
          STRUGGLE.agentMash = 0;
          return 'mash off (the player mashes)';
        }
        const n = w === undefined ? 9 : Number(w);
        if (!Number.isFinite(n) || n < 0 || n > 30) return 'error: hero mash <taps per second 0–30>';
        STRUGGLE.agentMash = n;
        return `mash ${n} taps/s during a lock`;
      }
      case 'finish': {
        const k = args[1];
        if (k !== undefined && k !== 'meteor' && k !== 'overdrive' && k !== 'skyline' && k !== 'auto') return 'error: hero finish [meteor|overdrive|skyline]';
        return this.finish((k ?? 'auto') as FinisherKind | 'auto', true);
      }
      default:
        return null;
    }
  }

  agentState(): Record<string, unknown> {
    return { ...this.status(), stats: { ...this.stats }, finishers: { ...this.fin.stats }, agentMash: STRUGGLE.agentMash };
  }
}

