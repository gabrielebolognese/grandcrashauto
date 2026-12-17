import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import type { GameContext } from '../../game/contracts';
import { skyGround, skySurface } from '../../missiles/ground';
import { breakAt, nearestPart, skyPlaneOnSegment } from '../hero/planeHit';
import type { HeroSystem } from '../hero/HeroSystem';
import { HIP } from '../hero/Controller';
import type { DestructibleHandle } from '../damage/types';
import { STRUGGLE } from './config';
import type { Overflow } from './Overflow';
import * as K from '../hero-beams/kifx';
import type { BeamCaster } from './registry';
import type { FinisherKind } from './types';

const UP = new THREE.Vector3(0, 1, 0);
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _c = new THREE.Vector3();
const _v = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _zero = new THREE.Vector3();
const _found: DestructibleHandle[] = [];
const MAX_TOWERS = 6;
const WHITE: readonly number[] = [1, 1, 1];

/** What the finishers need from the struggle system. */
export interface FinisherHost {
  hero(): HeroSystem | null;
  overflow: Overflow;
  /** The ki colour of the hero now (linear rgb). */
  heroColor(): readonly number[];
  /** H07's dome reused: a dome of radius r at a LOCAL point. */
  dome(at: THREE.Vector3, r: number): void;
  letterbox(on: boolean, title: string, skip: string): void;
  sound(kind: 'finImpact' | 'whoosh' | 'pulse' | 'win', at: THREE.Vector3, power: number): void;
}

const TITLE: Record<FinisherKind, string> = { meteor: 'METEOR DROP', overdrive: 'NOVA OVERDRIVE', skyline: 'SKYLINE BREAKER' };

/**
 * H10 · FINISHERS: short scripted cinematics (3.5–5 s, three camera cuts, a slow-mo 0.15 beat on the impact, letterbox
 * bars) driving the hero (`external` + setPose) and the opponent (its caster's `cine`). The clock is GAME time (the
 * slow-mo stretches it); any key after 1 s real time skips to the end (the impact still lands). Steps run in the
 * feature's fixedUpdate (after the hero's step: setPose lands in the same step). LOCAL coordinates, shifted.
 *  · Meteor Drop: blink above, hammer-fist, both fall at 700 m/s into the ground: D04 crater r 40 + the dome r 90.
 *  · Nova Overdrive: point-blank full beam from below carries the opponent up 2 km through the clouds: a flash in the sky.
 *  · Skyline Breaker: Storm Rush (6 blinks + blows), a kick through a row of towers (each one D01-hit hard: D02 / D03
 *    topple in sequence).
 */
export class Finishers {
  kind: FinisherKind | '' = '';
  private target: BeamCaster | null = null;
  private ft = 0;
  private rt = 0;
  private shot = 0;
  private impactDone = false;
  private endAt = 0;
  private slowT = 0;
  /** Opponent / hero LOCAL positions the script moves. */
  private readonly op = new THREE.Vector3();
  private readonly hp = new THREE.Vector3();
  private readonly from = new THREE.Vector3();
  private readonly dir = new THREE.Vector3(1, 0, 0);
  private readonly camAt = new THREE.Vector3();
  private ground = 0;
  private fallV = 0;
  private rushN = 0;
  private tickT = 0;
  private readonly towerX = new Float64Array(MAX_TOWERS);
  private readonly towerZ = new Float64Array(MAX_TOWERS);
  private readonly towerD = new Float64Array(MAX_TOWERS);
  private readonly towerH = new Float64Array(MAX_TOWERS);
  private towerN = 0;
  private towerHit = 0;
  private flight = 0;
  readonly stats = { played: 0, skipped: 0, last: '' };
  private readonly camFn = (_dt: number, out: { position: THREE.Vector3; quaternion: THREE.Quaternion; fov: number }): boolean => this.cam(out);

  constructor(private ctx: GameContext, private host: FinisherHost) {}

  get playing(): boolean {
    return this.kind !== '';
  }

  /** Which finisher fits the opponent's place: Meteor Drop near the ground, Skyline Breaker among towers, else Overdrive. */
  pick(t: BeamCaster): FinisherKind {
    const b = t.body;
    const agl = b.y - skyGround(this.ctx, b.x, b.z);
    if (agl < 200) {
      if (this.findTowers(b, false) > 1 && agl > 25) return 'skyline';
      return 'meteor';
    }
    return 'overdrive';
  }

  start(kind: FinisherKind, t: BeamCaster): boolean {
    const h = this.host.hero();
    if (!h?.active || !t.cine) return false;
    if (this.playing) this.end(false);
    const ctx = this.ctx;
    this.kind = kind;
    this.target = t;
    this.ft = 0;
    this.rt = 0;
    this.shot = 0;
    this.impactDone = false;
    this.endAt = 99;
    this.slowT = 0;
    this.fallV = 0;
    this.rushN = 0;
    this.tickT = 0;
    this.flight = 0;
    this.towerHit = 0;
    this.op.copy(t.body);
    this.from.copy(t.body);
    this.hp.copy(h.ctl.state.position);
    this.ground = skySurface(ctx, this.op.x, this.op.z);
    this.stats.played++;
    this.stats.last = kind;
    ctx.features.heroBeams?.cancel?.();
    t.cine.hold(true);
    h.external('heroStruggle', true);
    h.lockInput('heroStruggle', true);
    h.shield('heroStruggle', true);
    h.cameraOverride(this.camFn);
    this.host.letterbox(true, TITLE[kind], '');
    const col = this.host.heroColor();
    // the horizontal line from the hero to the opponent (the kick / camera side)
    _a.subVectors(this.op, this.hp);
    _a.y = 0;
    if (_a.lengthSq() < 1) _a.set(Math.sin(h.ctl.state.yaw), 0, Math.cos(h.ctl.state.yaw));
    this.dir.copy(_a.normalize());
    switch (kind) {
      case 'meteor': {
        // blink above him (thrown up first when he is low: the fall needs room)
        this.from.y = Math.max(this.op.y, this.ground + HIP + 110);
        _b.copy(this.op).addScaledVector(UP, 14);
        this.blink(h, _b, col);
        break;
      }
      case 'overdrive': {
        // under and in front of him, palms up
        _b.copy(this.op).addScaledVector(this.dir, -10);
        _b.y -= 16;
        const g = h.floorAt(_b.x, _b.z) + HIP + 1;
        if (_b.y < g) _b.y = g;
        this.blink(h, _b, col);
        h.pose('charge', true);
        break;
      }
      case 'skyline': {
        this.findTowers(this.op, true);
        if (this.towerN > 0) {
          this.dir.set(this.towerX[0] - this.op.x, 0, this.towerZ[0] - this.op.z);
          if (this.dir.lengthSq() < 1) this.dir.set(1, 0, 0);
          this.dir.normalize();
        }
        break;
      }
    }
    try {
      ctx.events.emit('finisher', { kind, position: this.op });
    } catch (err) {
      reportError('[heroStruggle] finisher event failed', err);
    }
    this.host.sound('whoosh', this.op, 1);
    return true;
  }

  private blink(h: HeroSystem, to: THREE.Vector3, col: readonly number[]): void {
    h.fxs.streak(h.ctl.state.position, to, col);
    h.fxs.flare(to, 0.6, col);
    this.hp.copy(to);
    h.setPose(to, _zero, Math.max(0, to.y - HIP - h.floorAt(to.x, to.z)));
    h.ctl.prev.copy(to);
    this.ctx.events.emit('heroAction', { kind: 'blink', position: to });
  }

  /** Towers in a row from p (D01 buildings within skylineR, the rest along the line within ±28 m up to 700 m). */
  private findTowers(p: THREE.Vector3, store: boolean): number {
    const dmg = this.ctx.damage;
    if (!dmg) return 0;
    let n = 0;
    try {
      const k = dmg.query(p, STRUGGLE.skylineR, _found, ['building']);
      let best = -1;
      let bd = Infinity;
      for (let i = 0; i < k; i++) {
        const h = _found[i];
        if (h.dead) continue;
        const d = (h.spec.center.x - p.x) ** 2 + (h.spec.center.z - p.z) ** 2;
        if (d > 25 && d < bd) {
          bd = d;
          best = i;
        }
      }
      if (best < 0) return 0;
      const fx = _found[best].spec.center.x - p.x, fz = _found[best].spec.center.z - p.z;
      const fl = Math.sqrt(fx * fx + fz * fz) || 1;
      const dx = fx / fl, dz = fz / fl;
      const k2 = dmg.query(p, 700, _found, ['building']);
      for (let i = 0; i < k2 && n < MAX_TOWERS; i++) {
        const h = _found[i];
        if (h.dead) continue;
        const rx = h.spec.center.x - p.x, rz = h.spec.center.z - p.z;
        const along = rx * dx + rz * dz;
        const lat = Math.abs(rx * dz - rz * dx);
        if (along < 5 || lat > 28) continue;
        if (store) {
          // insertion by distance
          let j = n;
          while (j > 0 && this.towerD[j - 1] > along) {
            this.towerD[j] = this.towerD[j - 1];
            this.towerX[j] = this.towerX[j - 1];
            this.towerZ[j] = this.towerZ[j - 1];
            this.towerH[j] = this.towerH[j - 1];
            j--;
          }
          this.towerD[j] = along;
          this.towerX[j] = h.spec.center.x;
          this.towerZ[j] = h.spec.center.z;
          this.towerH[j] = h.spec.height ?? 30;
        }
        n++;
      }
    } catch (err) {
      reportError('[heroStruggle] tower search failed', err);
    }
    _found.length = 0;
    if (store) this.towerN = n;
    return n;
  }

  /** Fixed step (game dt): the script. */
  step(dt: number): void {
    if (!this.playing) return;
    const h = this.host.hero();
    const t = this.target;
    if (!h?.active || (!this.impactDone && (!t || (t.alive && !t.alive())))) {
      this.end(false);
      return;
    }
    this.ft += dt;
    switch (this.kind) {
      case 'meteor':
        this.meteor(h, t, dt);
        break;
      case 'overdrive':
        this.overdrive(h, t, dt);
        break;
      case 'skyline':
        this.skyline(h, t, dt);
        break;
    }
    if (this.ft >= this.endAt) this.end(true);
  }

  /** Per frame (real dt): skip window, the slow-mo beat. */
  update(realDt: number, anyKey: boolean): void {
    if (!this.playing) return;
    this.rt += realDt;
    if (this.slowT > 0) {
      this.slowT -= realDt;
      if (this.slowT <= 0) this.ctx.game.holdTimeScale('heroStruggle.fin', null);
    }
    const canSkip = this.rt >= STRUGGLE.finSkipAfter;
    this.host.letterbox(true, TITLE[this.kind as FinisherKind] ?? '', canSkip ? 'ANY KEY · SKIP' : '');
    if (canSkip && anyKey) this.skip();
  }

  private slowBeat(sec: number): void {
    this.ctx.game.holdTimeScale('heroStruggle.fin', STRUGGLE.finSlow);
    this.slowT = sec;
  }

  // ───────────────────────────── Meteor Drop ─────────────────────────────
  private meteor(h: HeroSystem, t: BeamCaster | null, dt: number): void {
    const col = this.host.heroColor();
    const ft = this.ft;
    if (ft < 0.55) {
      // he is thrown up (a fall needs room), Kestrel above him winds up
      this.op.y += (this.from.y - this.op.y) * Math.min(1, dt * 9);
      this.hp.copy(this.op).addScaledVector(UP, 14);
      t?.cine?.place(this.op, _zero);
      h.setPose(this.hp, _zero, this.hp.y - HIP - this.ground);
      if (this.rushN === 0 && ft > 0.3) {
        this.rushN = 1;
        h.strike('hammer', h.ctl.state.yaw, this.op);
      }
      return;
    }
    if (this.rushN < 2) {
      // the hammer-fist lands
      this.rushN = 2;
      this.shot = 1;
      h.fxs.punch(this.op, _v.set(0, -1, 0), 1.4, col);
      h.fxs.flare(this.op, 1.2, col);
      try {
        this.ctx.features.shockwave?.spawn({ position: this.op, tier: 'medium', strength: 0.6, damage: false, airOnly: true, pure: true, source: 'hero.finisher' });
      } catch (err) {
        reportError('[heroStruggle] meteor ring failed', err);
      }
      this.host.sound('finImpact', this.op, 0.7);
      this.slowBeat(0.7);
      h.shake(0.8);
    }
    if (!this.impactDone) {
      // both fall at Mach 2
      this.fallV = Math.min(STRUGGLE.meteorFall, this.fallV + 4000 * dt);
      this.op.y -= this.fallV * dt;
      const floor = this.ground + HIP;
      if (this.op.y <= floor) {
        this.op.y = floor;
        this.meteorImpact(h, t);
      }
      this.hp.copy(this.op);
      this.hp.y += 2.6;
      _v.set(0, -this.fallV, 0);
      t?.cine?.place(this.op, _v);
      h.setPose(this.hp, _v, this.hp.y - HIP - this.ground);
      return;
    }
    // after the impact: he stands in the crater
    h.setPose(this.hp, _zero, 0.5);
  }

  private meteorImpact(h: HeroSystem, t: BeamCaster | null): void {
    if (this.impactDone) return;
    this.impactDone = true;
    this.shot = 2;
    this.endAt = this.ft + 1.6;
    const ctx = this.ctx;
    const g = _a.set(this.op.x, this.ground, this.op.z);
    const D = STRUGGLE.meteorDome;
    try {
      ctx.fx.blast?.({ position: g, tier: 'huge', radius: D, fireball: 28, impulse: 45, source: 'hero.finisher', sourceRef: h, style: 'auto' });
      if (!ctx.fx.blast) ctx.damage?.apply({ position: g, radius: D, impulse: 45, kind: 'explosion', source: 'hero.finisher', legacyEvent: true });
      ctx.features.shockwave?.spawn({ position: g, tier: 'huge', strength: 1, inner: D * 0.6, source: 'hero.finisher' });
      h.fxs.crater(g, STRUGGLE.meteorCrater, { kind: 'molten', fire: true, heat: 0.8, source: 'hero.finisher' });
      h.fxs.landing(g, UP, 700, h, { damage: false, crater: false, effect: 2 });
      ctx.npcs.ragdollBlast?.(g, D * 1.3, 30);
      ctx.ragdolls?.impulseAt?.(g, D * 1.5, 30, 14);
    } catch (err) {
      reportError('[heroStruggle] meteor impact failed', err);
    }
    this.host.dome(g, D);
    this.host.sound('finImpact', g, 1);
    this.slowBeat(0.9);
    h.shake(1);
    if (t?.cine) {
      t.cine.hold(false);
      t.cine.hit(Infinity, _v.set(0, -1, 0));
    }
    this.target = null;
  }

  // ───────────────────────────── Nova Overdrive ─────────────────────────────
  private overdrive(h: HeroSystem, t: BeamCaster | null, dt: number): void {
    const col = this.host.heroColor();
    const ft = this.ft;
    const rise = STRUGGLE.overdriveRise;
    if (ft < 0.5) {
      t?.cine?.place(this.op, _zero);
      h.setPose(this.hp, _zero, this.hp.y - HIP - this.ground);
      h.aimArms?.(this.op);
      if (Math.floor(ft * 20) !== Math.floor((ft - dt) * 20)) h.fxs.flare(_a.copy(this.hp).addScaledVector(UP, 1.2), 0.3 + ft, col);
      return;
    }
    if (this.rushN === 0) {
      this.rushN = 1;
      h.pose('fireBeam', true);
      this.host.sound('whoosh', this.hp, 1);
      this.ctx.game.slowMo(0.35, 0.4);
      h.shake(0.7);
    }
    if (ft > 1.0) this.shot = 1;
    const u = Math.min(1, (ft - 0.5) / 2.0);
    if (!this.impactDone) {
      // the beam carries him up through the clouds (ease in: he is pinned, then rockets)
      const y = this.from.y + rise * u * u;
      this.op.set(this.from.x, y, this.from.z);
      _v.set(0, 2 * rise * u / 2.0, 0);
      t?.cine?.place(this.op, _v);
      h.setPose(this.hp, _zero, this.hp.y - HIP - this.ground);
      h.aimArms?.(this.op);
      _a.copy(this.hp).addScaledVector(UP, 1.2);
      _b.subVectors(this.op, _a);
      const len = _b.length() + 30;
      _b.normalize();
      this.host.overflow.hold(_a, _b, len, 6.5, 1, col);
      // the beam carves what it crosses: planes, the cloud deck
      this.tickT -= dt;
      if (this.tickT <= 0) {
        this.tickT = 0.1;
        try {
          const p = skyPlaneOnSegment(this.ctx, _a, _b, len, 8, _c);
          if (p) breakAt(this.ctx, { tracked: p.tracked, sky: p }, _c, nearestPart(p.visual, _c), 14, 6000, { middle: true });
          this.ctx.damage?.apply({ position: _a, dir: _b, length: Math.min(len, 300), radius: 9, impulse: 20, kind: 'beam', damage: 3000, source: 'hero.finisher' });
        } catch (err) {
          reportError('[heroStruggle] overdrive beam failed', err);
        }
      }
      if (u >= 1) this.overdriveFlash(h, t);
      return;
    }
    // the beam fades
    const a = Math.max(0, 1 - (ft - this.flight) / 0.6);
    _a.copy(this.hp).addScaledVector(UP, 1.2);
    _b.subVectors(this.op, _a);
    const len = _b.length();
    _b.normalize();
    this.host.overflow.hold(_a, _b, len, 6.5 * (0.4 + 0.6 * a), a, col);
    h.setPose(this.hp, _zero, this.hp.y - HIP - this.ground);
  }

  private overdriveFlash(h: HeroSystem, t: BeamCaster | null): void {
    if (this.impactDone) return;
    this.impactDone = true;
    this.flight = this.ft;
    this.shot = 2;
    this.endAt = this.ft + 1.4;
    const ctx = this.ctx;
    try {
      ctx.fx.blast?.({ position: this.op, tier: 'huge', radius: 160, fireball: 60, damage: false, shock: false, source: 'hero.finisher' });
      ctx.features.shockwave?.spawn({ position: this.op, tier: 'huge', strength: 1, damage: false, airOnly: true, pure: true, source: 'hero.finisher' });
      K.kitOf(ctx)?.flash(this.op.x, this.op.y, this.op.z, 6e6, 1.2, 6000);
    } catch (err) {
      reportError('[heroStruggle] overdrive flash failed', err);
    }
    this.host.sound('finImpact', this.op, 1);
    this.slowBeat(0.9);
    h.shake(0.6);
    if (t?.cine) {
      t.cine.hold(false);
      t.cine.hit(Infinity, _v.set(0, 1, 0));
    }
    this.target = null;
  }

  // ───────────────────────────── Skyline Breaker ─────────────────────────────
  private skyline(h: HeroSystem, t: BeamCaster | null, dt: number): void {
    const col = this.host.heroColor();
    const ft = this.ft;
    if (ft < 1.2) {
      // Storm Rush: six blinks around him, a blow each
      t?.cine?.place(this.op, _zero);
      const n = Math.floor(ft / 0.2);
      if (n >= this.rushN && n < 6) {
        this.rushN = n + 1;
        const ang = n * 2.4 + 0.7;
        _b.set(this.op.x + Math.sin(ang) * 5, this.op.y + (n % 2 ? 1.5 : -1), this.op.z + Math.cos(ang) * 5);
        this.blink(h, _b, col);
        _v.subVectors(this.op, _b).normalize();
        h.strike(n % 3 === 2 ? 'kick' : n % 2 ? 'jabR' : 'jabL', Math.atan2(_v.x, _v.z), this.op);
        h.fxs.punch(this.op, _v, 0.9, col);
        h.shake(0.4);
        this.host.sound('pulse', this.op, 0.6);
        try {
          this.ctx.features.shockwave?.spawn({ position: this.op, tier: 'small', strength: 0.35, damage: false, airOnly: true, pure: true, source: 'hero.finisher' });
        } catch (err) {
          reportError('[heroStruggle] rush ring failed', err);
        }
      }
      h.setPose(this.hp, _zero, this.hp.y - HIP - this.ground);
      return;
    }
    if (this.rushN < 7) {
      // the kick: behind him, opposite the towers
      this.rushN = 7;
      this.shot = 1;
      _b.copy(this.op).addScaledVector(this.dir, -3.5);
      this.blink(h, _b, col);
      h.strike('kick', Math.atan2(this.dir.x, this.dir.z), this.op);
      h.fxs.punch(this.op, this.dir, 1.5, col);
      h.fxs.flare(this.op, 1.1, col);
      this.host.sound('finImpact', this.op, 0.8);
      this.slowBeat(0.6);
      h.shake(0.9);
      // fly at the first tower's mid height (≥ 10 m up)
      const g = skyGround(this.ctx, this.op.x, this.op.z);
      const want = this.towerN > 0 ? g + Math.min(this.towerH[0] * 0.45, 60) : this.op.y;
      this.from.copy(this.op);
      this.from.y = Math.max(g + 10, Math.min(this.op.y, want + 20));
      this.flight = 0;
    }
    if (!this.impactDone) {
      this.flight += STRUGGLE.skylineSpeed * dt;
      this.op.copy(this.from).addScaledVector(this.dir, this.flight);
      this.op.y = this.from.y;
      _v.copy(this.dir).multiplyScalar(STRUGGLE.skylineSpeed);
      t?.cine?.place(this.op, _v);
      // every tower he passes: a hard hit on its facade (D02 cracks → D03 topples), a burst of debris
      while (this.towerHit < this.towerN && this.flight >= this.towerD[this.towerHit] - 6) {
        const i = this.towerHit++;
        _c.set(this.towerX[i], this.op.y, this.towerZ[i]);
        _c.addScaledVector(this.dir, -6);
        try {
          this.ctx.damage?.apply({ position: _c, radius: 16, impulse: 45, kind: 'impact', damage: 32000, dir: this.dir, source: 'hero.skyline', legacyEvent: true });
          this.ctx.fx.explosionEx?.({ position: _c, radius: 14, kind: 'impact', light: true });
        } catch (err) {
          reportError('[heroStruggle] skyline tower failed', err);
        }
        this.host.sound('finImpact', _c, 0.7);
        h.shake(0.5);
      }
      if (this.flight > 2 && this.flight > 120) this.shot = 2;
      const last = this.towerN > 0 ? this.towerD[this.towerN - 1] + 60 : 260;
      if (this.flight >= Math.min(last, 720)) this.skylineEnd(h, t);
    }
    h.setPose(this.hp, _zero, this.hp.y - HIP - this.ground);
  }

  private skylineEnd(_h: HeroSystem, t: BeamCaster | null): void {
    if (this.impactDone) return;
    this.impactDone = true;
    this.endAt = this.ft + 1.2;
    if (t?.cine) {
      t.cine.hold(false);
      t.cine.hit(Infinity, this.dir);
    }
    this.target = null;
  }

  // ───────────────────────────── camera ─────────────────────────────
  private cam(out: { position: THREE.Vector3; quaternion: THREE.Quaternion; fov: number }): boolean {
    if (!this.playing) return false;
    const op = this.op;
    const side = _c.set(-this.dir.z, 0, this.dir.x);
    let fov = 50;
    switch (this.kind) {
      case 'meteor':
        if (this.shot === 0) {
          // low and wide, looking up at the two of them
          out.position.copy(op).addScaledVector(side, 38).addScaledVector(this.dir, -14);
          out.position.y = Math.max(this.ground + 3, op.y - 22);
          this.camAt.copy(op).addScaledVector(UP, 6);
          fov = 58;
        } else if (this.shot === 1) {
          // close, from the side: the fall
          out.position.copy(op).addScaledVector(side, 16);
          out.position.y = op.y + 3;
          this.camAt.copy(op);
          fov = 62;
        } else {
          // wide: the dome over the blocks
          out.position.copy(op).addScaledVector(side, 240).addScaledVector(this.dir, -120);
          out.position.y = this.ground + 70;
          this.camAt.set(op.x, this.ground + 30, op.z);
          fov = 55;
        }
        break;
      case 'overdrive':
        if (this.shot === 0) {
          // over his shoulder, looking up at the opponent
          out.position.copy(this.hp).addScaledVector(this.dir, -7).addScaledVector(side, 3);
          out.position.y = this.hp.y - 1;
          this.camAt.copy(op);
          fov = 60;
        } else if (this.shot === 1) {
          // wide from the side and below: the column of light
          out.position.copy(this.hp).addScaledVector(side, 260);
          out.position.y = this.hp.y + 40;
          this.camAt.set(this.hp.x, (this.hp.y + op.y) * 0.5, this.hp.z);
          fov = 66;
        } else {
          // far: the flash in the sky
          out.position.copy(this.hp).addScaledVector(side, 1200).addScaledVector(this.dir, -600);
          out.position.y = this.hp.y + 200;
          this.camAt.copy(op);
          fov = 50;
        }
        break;
      case 'skyline':
        if (this.shot === 0) {
          // orbiting the rush
          const a = this.rt * 1.4;
          out.position.set(op.x + Math.sin(a) * 18, op.y + 4, op.z + Math.cos(a) * 18);
          this.camAt.copy(op);
          fov = 58;
        } else if (this.shot === 1) {
          // side, chasing him into the first tower
          out.position.copy(op).addScaledVector(side, 30).addScaledVector(this.dir, -24);
          out.position.y = op.y + 6;
          this.camAt.copy(op).addScaledVector(this.dir, 20);
          fov = 60;
        } else {
          // wide, the row toppling
          out.position.copy(this.from).addScaledVector(side, 220).addScaledVector(this.dir, 120);
          out.position.y = this.from.y + 60;
          this.camAt.copy(this.from).addScaledVector(this.dir, Math.max(150, this.flight * 0.7));
          fov = 58;
        }
        break;
      default:
        return false;
    }
    const g = skyGround(this.ctx, out.position.x, out.position.z) + 2;
    if (out.position.y < g) out.position.y = g;
    _m.lookAt(out.position, this.camAt, UP);
    out.quaternion.setFromRotationMatrix(_m);
    out.fov = fov;
    return true;
  }

  /** Any key after 1 s: the rest happens at once (the impact still lands). */
  skip(): void {
    if (!this.playing) return;
    const h = this.host.hero();
    this.stats.skipped++;
    if (h && !this.impactDone) {
      const t = this.target;
      switch (this.kind) {
        case 'meteor':
          this.op.y = this.ground + HIP;
          this.hp.copy(this.op);
          this.hp.y += 2.6;
          t?.cine?.place(this.op, _zero);
          this.meteorImpact(h, t);
          break;
        case 'overdrive':
          this.op.y = this.from.y + STRUGGLE.overdriveRise;
          t?.cine?.place(this.op, _zero);
          this.overdriveFlash(h, t);
          break;
        case 'skyline':
          for (let i = this.towerHit; i < this.towerN; i++) {
            _c.set(this.towerX[i], this.from.y, this.towerZ[i]);
            try {
              this.ctx.damage?.apply({ position: _c, radius: 16, impulse: 45, kind: 'impact', damage: 32000, dir: this.dir, source: 'hero.skyline', legacyEvent: true });
            } catch (err) {
              reportError('[heroStruggle] skyline skip failed', err);
            }
          }
          this.towerHit = this.towerN;
          this.skylineEnd(h, t);
          break;
      }
    }
    this.end(true);
  }

  /** The script is over (or aborted): everything back to normal. */
  end(_done: boolean): void {
    if (!this.playing) return;
    const h = this.host.hero();
    const t = this.target;
    if (t?.cine) t.cine.hold(false);
    this.target = null;
    this.kind = '';
    this.host.overflow.hold(_a, UP, 1, 1, 0, WHITE);
    this.ctx.game.holdTimeScale('heroStruggle.fin', null);
    this.slowT = 0;
    this.host.letterbox(false, '', '');
    if (h) {
      h.external('heroStruggle', false);
      h.lockInput('heroStruggle', false);
      h.shield('heroStruggle', false);
      h.cameraOverride(null);
      h.pose(null);
      h.aimArms?.(null);
      h.settle(3);
    }
  }

  shift(dx: number, dz: number): void {
    for (const v of [this.op, this.hp, this.from, this.camAt]) {
      v.x -= dx;
      v.z -= dz;
    }
    for (let i = 0; i < this.towerN; i++) {
      this.towerX[i] -= dx;
      this.towerZ[i] -= dz;
    }
  }
}
