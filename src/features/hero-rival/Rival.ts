import * as THREE from 'three';
import { CONFIG } from '../../config';
import { reportError } from '../../core/debugOverlay';
import { Rng } from '../../core/rng';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { packShape, type Appearance } from '../../npc/appearance';
import { EXT, PART, STYLE } from '../../npc/model';
import { len2 } from '../../npc/nogc';
import { HERO } from '../hero/config';
import { HIP, KESTREL_SCALE, HeroController, type HeroIntent } from '../hero/Controller';
import { addFoe, beamClash, setHeroShotHandler, type FoeHit, type HeroFoe } from '../hero/foes';
import { HeroBody } from '../hero/HeroBody';
import { HeroSystem } from '../hero/HeroSystem';
import type { HeroPower } from '../hero/types';
import { addBeamCaster, type BeamCaster } from '../hero-struggle/registry';
import { RIVAL, type RivalDifficulty } from './config';
import { RivalHealth } from './Health';
import { decide, firingLine, type AiInput, type RivalState } from './RivalAI';
import { RivalAura } from './RivalAura';
import { RivalBeam } from './RivalBeam';
import { RivalThrow } from './RivalThrow';
import { Taunts } from './Taunts';
import type { RivalApi, RivalStatus } from './types';

const DEG = Math.PI / 180;
const UP = new THREE.Vector3(0, 1, 0);
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _d = new THREE.Vector3();
const _h = new THREE.Vector3();
const _v = new THREE.Vector3();
const _e = new THREE.Vector3();
const _cq = new THREE.Quaternion();
const _cm = new THREE.Matrix4();

/** Ki colours (linear rgb) per form: crimson, deeper crimson, eclipse (black core, crimson rim reads as dark red). */
const KI: Record<string, readonly number[]> = {
  base: [1.0, 0.1, 0.14],
  crimson: [1.0, 0.04, 0.08],
  eclipse: [0.75, 0.0, 0.05],
};
type Form = 'base' | 'crimson' | 'eclipse';

/**
 * VANTOR (original design): ash-grey hair tied back in a tail, a black sleeveless vest with silver trim (the sash at
 * the hips = silver), crimson forearm wraps (inner colour), dark trousers with black shin wraps, a heavier build.
 */
export function vantorLook(): Appearance {
  return {
    skin: 0xc99474,
    top: 0x15151a,
    bottom: 0x2b2a30,
    shoes: 0x0e0e10,
    hair: 0xb5b4ae,
    acc: 0xc9ccd4,
    inner: 0xb0102a,
    flags: 2 ** PART.hairPony | 2 ** STYLE.trousers | 2 ** STYLE.wraps,
    shape: packShape(1.3, 1.02, 1.1),
    scale: KESTREL_SCALE,
    pace: 1,
    reflex: 1,
    ext: 2 ** EXT.hairSwept | 2 ** EXT.boldBrows,
    name: 'Vantor',
  };
}

/**
 * H09 · the rival fighter. Vantor = a Fighter built from H01's parts: the same kinematic `HeroController` (sweeps,
 * smash-through, superhero landings, analytic ground), the same `HeroBody` (C01 pooled character, his own look) and
 * H04's aura material, driven by an AI that writes the controller's autopilot / intents (RivalAI). The hero's powers
 * reach him through src/features/hero/foes.ts (H02 blasts + beam, H03 combos, H08 barrage); his blasts are H02 blasts
 * with owner 'rival' (they hit the hero, their misses hit the city). LOCAL coordinates, shifted on originShift.
 */
export class RivalSystem implements FeatureSystem, RivalApi {
  readonly name = 'rival';
  readonly ctl: HeroController;
  readonly body: HeroBody;
  readonly aura: RivalAura;
  readonly beam: RivalBeam;
  readonly thrower: RivalThrow;
  readonly hud = new RivalHealth();
  readonly taunts: Taunts;
  active = false;
  hp = RIVAL.hp;
  form: Form = 'base';
  st: RivalState = 'idle';
  stagger = 0;
  private stQuiet = 0;
  /** Rendered (interpolated) centre. */
  readonly center = new THREE.Vector3();
  /** Fight start (LOCAL): the arena leash. */
  readonly start = new THREE.Vector3();
  private readonly goal = new THREE.Vector3();
  private readonly intent: HeroIntent = { moveX: 0, moveY: 0, up: 0, down: 0, boost: false, jumpPress: false, jumpHeld: false };
  private rng = Rng.from(1, 9);
  private fight = 0;
  private clock = 0;
  private stT = 0;
  private decideT = 0;
  private commitT = 0;
  private beamCd = 4;
  private throwCd = 6;
  private dodgeCd = 0;
  private blastT = 0;
  private strikeT = 0;
  private chainN = 0;
  private contactT = -1;
  private contactKind: 'jabL' | 'jabR' | 'hook' | 'kick' | 'uppercut' = 'jabL';
  private stunT = 0;
  private retreated = false;
  private retreatPhase = 0;
  private bearing = 0;
  private lineT = 0;
  private readonly lineStats = { plane: 0, tower: 0 };
  private landingT = 0;
  private ascendT = 0;
  private ascendTo: Form = 'base';
  private heaveQueued = false;
  private defeatT = 0;
  private knockedT = 0;
  private throughN = 0;
  private launchSpeed = 0;
  private wasSupersonic = false;
  private explosionCd = 0;
  private leashCd = 0;
  private clashT = 0;
  private clashK = 0.5;
  private holdLift = false;
  private camShotT = 0;
  private wasActiveHero = false;
  private idleSaid = false;
  /** Seconds of "big hit" kept for the defeat-from-a-launch reading. */
  difficulty: RivalDifficulty = 'normal';
  private offs: (() => void)[] = [];
  private removeFoe: (() => void) | null = null;
  private removePower: (() => void) | null = null;
  readonly stats = { misses: { blasts: 0, beam: 0, planes: 0, buildings: 0, ships: 0 }, knockdowns: 0, hitsTaken: 0, defeats: 0, spawns: 0, dodges: 0, clashes: 0 };
  private readonly foe: HeroFoe;
  private readonly power: HeroPower;
  /** H10: his beam / body in the struggle registry while he is spawned. */
  private readonly caster: BeamCaster;
  private removeCaster: (() => void) | null = null;
  /** H10: a finisher drives his body (no AI, no controller step). */
  private cine = false;

  constructor(readonly ctx: GameContext) {
    this.ctl = new HeroController(ctx);
    this.body = new HeroBody(ctx, vantorLook);
    this.aura = new RivalAura(ctx);
    this.taunts = new Taunts(ctx);
    const self = this;
    this.beam = new RivalBeam(ctx, {
      palms: (out) => self.palms(out),
      aim: (out) => self.aimPoint(out, true),
      heroCenter: (out) => self.heroCenter(out),
      hitHero: (sec, at, dir) => self.hurtHero('beam', at, dir, sec),
      landed: (kind, at) => self.shotLanded(kind, at),
      color: () => KI[self.form],
    });
    this.thrower = new RivalThrow(ctx, {
      pos: this.ctl.state.position,
      heroCenter: (out) => self.heroCenter(out),
      heroVelocity: (out) => {
        const h = self.hero();
        return h ? out.copy(h.ctl.state.velocity) : out.set(0, 0, 0);
      },
      blinkTo: (to) => self.blinkTo(to),
      holdAt: (p, speed) => self.flyTo(p, speed, 1.5),
      lift: (on) => {
        self.holdLift = on;
      },
      hitHero: (kind, at, dir) => self.hurtHero(kind === 'car' ? 'thrown' : 'big', at, dir, 1),
      landed: (kind, at) => self.shotLanded(kind, at),
      say: (k) => self.taunts.say(k, self.clock, true),
      sound: (k, at, p) => self.sound(k, at, p),
    });
    this.foe = {
      id: 'rival',
      label: 'Vantor',
      center: this.ctl.state.position,
      velocity: this.ctl.state.velocity,
      radius: 1.05,
      hittable: () => self.hittable(),
      hit: (h) => self.takeHit(h),
      shotLanded: (kind, at) => self.shotLanded(kind === 'building' ? 'building' : kind === 'plane' ? 'plane' : kind === 'ship' ? 'ship' : 'blast', at),
    };
    this.caster = {
      id: 'rival',
      kind: 'rival',
      label: 'Vantor',
      body: this.ctl.state.position,
      origin: this.beam.origin,
      dir: this.beam.dir,
      firing: () => self.active && self.beam.firing && self.hittable(),
      color: () => KI[self.form],
      extend: (sec) => self.beam.extend(sec),
      radius: () => self.beam.radius,
      power: () => self.beam.charge,
      length: () => self.beam.reach,
      alive: () => self.active && self.st !== 'defeated',
      lock: (p, linger) => {
        if (p) {
          self.beam.clash = true;
          self.beam.clashAt.copy(p);
          self.beam.extend(0.5);
          self.ctl.ap.on = false;
          if (self.st !== 'beam') self.setState('beam');
          self.commitT = 1;
        } else self.beam.release(linger ?? 0.3);
      },
      mashRate: () => RIVAL.clashMash[self.difficulty] ?? 8,
      formBonus: () => (self.form === 'eclipse' ? 1 : self.form === 'crimson' ? 0.5 : 0),
      onLost: (at, dir) => self.clashLost(at, dir),
      onWon: () => {
        self.taunts.say('knock', self.clock, true);
        self.stagger = 0;
        self.stats.knockdowns++;
      },
      onMutual: (_at, dir) => {
        self.knock(_v.copy(dir).multiplyScalar(90).setY(Math.max(dir.y * 90, 15)), 1.2);
      },
      finishable: () => self.active && self.hittable() && self.st !== 'ascend' && self.hp / RIVAL.hp < RIVAL.finishBelow,
      cine: {
        hold: (on) => self.cineHold(on),
        place: (p, v) => self.cinePlace(p, v),
        hit: (dmg, dir) => self.cineHit(dmg, dir),
      },
    };
    // R (the hero's own reset): the rival leaves, the hero's stagger is cleared
    this.power = {
      id: 'rival',
      onHardReset: () => {
        if (self.active) self.off();
        self.stagger = 0;
      },
    };
  }

  // ───────────────────────────── lifecycle ─────────────────────────────
  init(): void {
    const ctx = this.ctx;
    this.hud.init();
    this.aura.init();
    this.beam.init();
    this.offs.push(
      ctx.events.on('originShift', ({ delta }) => this.shift(delta.x, delta.z)),
      ctx.events.on('heroAction', (e) => this.onHeroAction(e.kind, e.position)),
      ctx.events.on('explosion', (e) => this.onExplosion(e.position, e.radius)),
      ctx.events.on('orbBlast', (e) => this.onOrb(e.position, e.radius)),
      // R in any mode (the car's reset too): the rival leaves, the stagger clears
      ctx.events.on('carReset', () => {
        if (this.active) this.off();
        this.stagger = 0;
      }),
    );
    const h = ctx.hero;
    if (h) this.removePower = h.addPower(this.power);
  }

  dispose(): void {
    this.off();
    for (const f of this.offs) f();
    this.offs = [];
    this.removePower?.();
    this.removePower = null;
    this.beam.dispose();
    this.aura.dispose();
    this.body.dispose();
    this.hud.dispose();
  }

  private hero(): HeroSystem | null {
    const h = this.ctx.hero;
    return h instanceof HeroSystem ? h : null;
  }

  private heroCenter(out: THREE.Vector3): boolean {
    const h = this.hero();
    if (!h?.active) return false;
    out.copy(h.ctl.state.position);
    return true;
  }

  private hittable(): boolean {
    return this.active && this.st !== 'defeated' && this.st !== 'landing' && !this.cine;
  }

  private formSpeed(): number {
    const F = RIVAL.forms;
    return this.form === 'eclipse' ? F.eclipseSpeed : this.form === 'crimson' ? F.crimsonSpeed : 1;
  }

  // ───────────────────────────── RivalApi ─────────────────────────────
  spawn(at: THREE.Vector3): boolean {
    const ctx = this.ctx;
    if (this.active) this.off();
    if (!ctx.characters) return false;
    this.active = true;
    this.fight++;
    this.stats.spawns++;
    this.rng = Rng.from(CONFIG.game.seed, 909, this.fight);
    const df = RIVAL.difficulty;
    if (df === 'easy' || df === 'normal' || df === 'brutal') this.difficulty = df;
    this.hp = RIVAL.hp;
    this.form = 'base';
    this.stagger = 0;
    this.retreated = false;
    this.heaveQueued = false;
    this.beamCd = 4;
    this.throwCd = 7;
    this.dodgeCd = 0;
    this.chainN = 0;
    this.contactT = -1;
    this.stunT = 0;
    this.throughN = 0;
    this.wasSupersonic = false;
    const g = this.ctl.floorAt(at.x, at.z);
    this.start.set(at.x, Math.max(g, at.y), at.z);
    // he drops out of the sky onto it: 240 m up, a dive into a superhero landing
    _a.set(at.x, this.start.y + 240 + HIP, at.z);
    this.ctl.place(_a, _v.set(0, -220, 0), true);
    const ap = this.ctl.ap;
    ap.on = true;
    ap.land = true;
    ap.hasTarget = false;
    ap.speed = 320;
    this.center.copy(_a);
    this.heroCenter(_h);
    const yaw = this.hero()?.active ? Math.atan2(_h.x - at.x, _h.z - at.z) : 0;
    this.ctl.state.yaw = yaw;
    this.ctl.state.pitch = 0;
    this.body.show(true, yaw);
    this.bearing = Math.atan2(at.x - _h.x, at.z - _h.z);
    this.setState('landing');
    this.landingT = 0;
    this.removeFoe?.();
    this.removeFoe = addFoe(this.foe);
    this.removeCaster?.();
    this.removeCaster = addBeamCaster(this.caster);
    this.cine = false;
    setHeroShotHandler((kind, p, dir, owner, k) => {
      if (owner === 'rival') this.hurtHero(kind, p, dir, k);
    });
    this.aura.color(KI.base[0], KI.base[1], KI.base[2], 1.4);
    this.sound('crack', _a, 1);
    return true;
  }

  off(): void {
    if (!this.active) return;
    this.active = false;
    this.beam.stop();
    this.beam.clear();
    this.thrower.end(false);
    this.clashEnd(false);
    this.body.show(false, 0);
    this.body.dispose();
    this.aura.update(0, null, 0, _v.set(0, 0, 0));
    this.removeFoe?.();
    this.removeFoe = null;
    this.removeCaster?.();
    this.removeCaster = null;
    this.cine = false;
    setHeroShotHandler(null);
    this.setState('idle');
    this.ctl.ap.on = false;
    if (this.camShotT > 0) this.hero()?.cameraOverride(null);
    this.camShotT = 0;
    this.holdLift = false;
  }

  setHp(pct: number): void {
    if (!this.active) return;
    this.hp = Math.max(1, Math.min(RIVAL.hp, (RIVAL.hp * pct) / 100));
    this.checkForms();
  }

  status(): RivalStatus {
    const h = this.hero();
    const d = this.active && h?.active ? this.ctl.state.position.distanceTo(h.ctl.state.position) : -1;
    return {
      on: this.active,
      hp: Math.round(this.hp),
      hpPct: Math.round((this.hp / RIVAL.hp) * 1000) / 10,
      form: this.form,
      state: this.st,
      distance: Math.round(d),
      difficulty: this.difficulty,
      stagger: Math.round(this.stagger),
      misses: { ...this.stats.misses },
      knockdowns: this.stats.knockdowns,
      hitsTaken: this.stats.hitsTaken,
      defeats: this.stats.defeats,
    };
  }

  // ───────────────────────────── per step ─────────────────────────────
  fixedUpdate(dt: number): void {
    if (!this.active || this.ctx.game.state !== 'driving') return;
    this.clock += dt;
    this.stT += dt;
    this.beamCd -= dt;
    this.throwCd -= dt;
    this.dodgeCd -= dt;
    this.stunT -= dt;
    this.explosionCd -= dt;
    this.stQuiet += dt;
    if (this.stQuiet > 2 && this.stagger > 0) this.stagger = Math.max(0, this.stagger - RIVAL.stagger.decay * dt);
    const h = this.hero();
    const heroOn = !!h?.active;
    if (heroOn) _h.copy(h.ctl.state.position);
    // look at the hero (the body's head / strikes / beams follow the look)
    const s = this.ctl.state;
    // H10: a finisher places his body itself
    if (this.cine) {
      if (heroOn) {
        _d.subVectors(_h, s.position);
        s.yaw = Math.atan2(_d.x, _d.z);
      }
      return;
    }
    if (heroOn) {
      _d.subVectors(_h, s.position);
      const hd = len2(_d.x, _d.z);
      s.yaw = Math.atan2(_d.x, _d.z);
      s.pitch = Math.atan2(_d.y, Math.max(0.1, hd));
    }
    try {
      this.think(dt, heroOn);
    } catch (err) {
      reportError('[rival] AI failed', err);
    }
    const v0 = s.speed;
    // a dodge / blink placed him: no step this tick beyond the usual
    if (s.mode === 'ground' && this.st !== 'landing' && this.st !== 'defeated' && this.ctl.tumble <= 0) this.ctl.takeOff(8);
    this.ctl.step(dt, this.intent, this.formSpeed());
    this.afterStep(v0, dt);
    const bp = this.beam.phase;
    this.beam.step(dt);
    if (bp === 1 && this.beam.phase === 2) {
      this.sound('beam', this.beam.origin, this.beam.charge);
      this.hero()?.shake(0.3);
    }
    this.thrower.step(dt);
    this.stepClash(dt);
    // the arena: too far from the start → back he blinks, with a word
    if (this.st !== 'defeated' && this.st !== 'landing') {
      const dx = s.position.x - this.start.x, dz = s.position.z - this.start.z;
      this.leashCd -= dt;
      if (this.leashCd <= 0 && dx * dx + dz * dz > RIVAL.arena * RIVAL.arena) {
        this.leashCd = 8;
        _a.copy(this.start);
        _a.y += 40 + HIP;
        this.blinkTo(_a);
        this.taunts.say('arena', this.clock);
        this.setState('zone');
        this.commitT = 3;
      }
    }
  }

  /** The AI: decisions every 0.4 s (unless committed), then the state writes the autopilot / attacks. */
  private think(dt: number, heroOn: boolean): void {
    const s = this.ctl.state;
    const dist = heroOn ? s.position.distanceTo(_h) : -1;
    this.checkForms();
    switch (this.st) {
      case 'landing':
        return this.stepLanding(dt);
      case 'ascend':
        return this.stepAscend(dt);
      case 'defeated':
        return this.stepDefeated(dt);
      case 'knocked':
        if (this.ctl.tumble > 0 || this.knockedT > 0) {
          this.knockedT -= dt;
          return;
        }
        this.throughN = 0;
        this.setState(heroOn ? 'approach' : 'idle');
        break;
      default:
        break;
    }
    if (this.heaveQueued && !this.thrower.busy && !this.beam.busy && heroOn) {
      this.heaveQueued = false;
      if (this.thrower.startHeave()) {
        this.setState('throw');
        this.commitT = 1e9;
      }
    }
    this.decideT -= dt;
    this.commitT -= dt;
    const busy = this.beam.busy || this.thrower.busy || (this.st === 'retreat' && this.retreatPhase > 0);
    if (!busy && this.commitT <= 0 && this.decideT <= 0) {
      this.decideT = RIVAL.ai.decide;
      const inp = AI_IN;
      inp.dist = dist < 0 ? 1e9 : dist;
      inp.hpFrac = this.hp / RIVAL.hp;
      inp.eclipse = this.form === 'eclipse';
      inp.beamCd = this.beamCd;
      inp.throwCd = this.throwCd;
      inp.retreated = this.retreated;
      inp.current = this.st;
      inp.heroActive = heroOn;
      inp.canThrow = this.throwCd <= 0 && this.thrower.canThrow((c, r) => this.nearestCar(c, r));
      const next = decide(inp, this.rng);
      if (next !== this.st) this.enter(next, dist);
    }
    if (!heroOn) {
      this.intent.moveX = this.intent.moveY = 0;
      this.ctl.ap.on = false;
      if (!this.idleSaid && this.wasActiveHero) {
        this.idleSaid = true;
        this.taunts.say('idle', this.clock);
      }
      return;
    }
    this.wasActiveHero = true;
    this.idleSaid = false;
    switch (this.st) {
      case 'approach':
        return this.stepApproach(dist);
      case 'rush':
        return this.stepRush(dt, dist);
      case 'zone':
        return this.stepZone(dt, dist);
      case 'beam':
        return this.stepBeam(dt, dist);
      case 'throw':
        if (!this.thrower.busy) {
          this.throwCd = 9 + this.rng.range(0, 5);
          this.setState('zone');
          this.commitT = 1.5;
        }
        return;
      case 'retreat':
        return this.stepRetreat(dt, dist);
      case 'dodge':
        if (this.stT > 0.35) this.setState('rush');
        return;
      default:
        return;
    }
  }

  private enter(next: RivalState, dist: number): void {
    switch (next) {
      case 'approach':
        // 40 %: he blinks in instead of flying
        if (dist > 40 && this.rng.next() < 0.4) {
          this.heroCenter(_h);
          _d.subVectors(this.ctl.state.position, _h).normalize();
          _a.copy(_h).addScaledVector(_d, 3);
          this.blinkTo(_a);
          this.setState('rush');
          this.commitT = 2.5;
          return;
        }
        this.commitT = 0.8;
        break;
      case 'rush':
        this.chainN = 0;
        this.commitT = 2.5;
        break;
      case 'zone':
        this.commitT = 2.2;
        this.lineT = 0;
        break;
      case 'beam':
        this.commitT = 1;
        this.lineT = 0;
        break;
      case 'throw': {
        const car = this.nearestCar(this.ctl.state.position, RIVAL.ai.throwCar);
        const ok = (car >= 0 && this.thrower.startCar(this.lastCar)) || this.thrower.startPlane();
        if (!ok) {
          this.throwCd = 5;
          return;
        }
        this.commitT = 1e9;
        break;
      }
      case 'retreat':
        this.retreated = true;
        this.retreatPhase = 1;
        this.commitT = 1e9;
        break;
      default:
        break;
    }
    this.setState(next);
  }

  private setState(s: RivalState): void {
    if (s !== this.st) {
      this.st = s;
      this.stT = 0;
    }
    if (s !== 'beam' && this.beam.phase === 1) this.beam.stop();
  }

  private lastCar = -1;
  private nearestCar(c: THREE.Vector3, r: number): number {
    const h = this.hero();
    if (!h) return -1;
    const d = h.melee.nearestCar(c, r, 0, 1, -2, _e);
    this.lastCar = d >= 0 ? h.melee.lastCarCollider : -1;
    return d;
  }

  // ───────────────────────────── states ─────────────────────────────
  private flyTo(p: THREE.Vector3, speed: number, arriveR = 2, brake = true): void {
    const ap = this.ctl.ap;
    ap.on = true;
    ap.land = false;
    ap.hasTarget = true;
    ap.target.copy(p);
    ap.speed = speed;
    ap.arriveR = arriveR;
    ap.agl = -1;
    ap.brake = brake;
    ap.onArrive = null;
  }

  private stepLanding(dt: number): void {
    this.landingT += dt;
    // safety: no landing in 6 s (water, a roof that never came) = the fight starts anyway
    if (this.landingT > 6 && this.ctl.state.mode === 'air') this.setState('approach');
    if (this.ctl.state.mode === 'ground' && this.ctl.state.landT > 1.1) {
      this.setState(this.hero()?.active ? 'zone' : 'idle');
      this.commitT = 1;
    }
  }

  private stepApproach(dist: number): void {
    this.heroCenter(_h);
    _d.subVectors(this.ctl.state.position, _h);
    if (_d.lengthSq() < 1e-3) _d.set(1, 0, 0);
    _d.normalize();
    _a.copy(_h).addScaledVector(_d, 2.4);
    this.flyTo(_a, RIVAL.ai.approach * this.formSpeed() * (dist > 300 ? 2 : 1), 1, true);
    if (dist < RIVAL.ai.rushRange + 2) {
      this.setState('rush');
      this.chainN = 0;
      this.commitT = 2.5;
    }
  }

  /** Close fight: glued at a standoff, a strike every `gap` s, the chain's last one a finisher that sends you flying. */
  private stepRush(dt: number, dist: number): void {
    const M = RIVAL.melee;
    this.heroCenter(_h);
    _d.subVectors(this.ctl.state.position, _h);
    if (_d.lengthSq() < 1e-3) _d.set(1, 0, 0);
    _d.normalize();
    _a.copy(_h).addScaledVector(_d, 1.5);
    this.flyTo(_a, Math.max(40, Math.min(120, dist * 6)) * this.formSpeed(), 0.4, true);
    // the strike lands (contact frame)
    if (this.contactT >= 0) {
      this.contactT -= dt;
      if (this.contactT < 0) this.contact();
    }
    this.strikeT -= dt;
    if (dist < M.reach && this.strikeT <= 0 && this.stunT <= 0 && this.contactT < 0) {
      this.chainN++;
      const fin = this.chainN >= M.chain;
      this.contactKind = fin ? (this.rng.next() < 0.5 ? 'kick' : 'uppercut') : this.chainN % 3 === 0 ? 'hook' : this.chainN % 2 ? 'jabL' : 'jabR';
      this.body.hit(this.contactKind, this.ctl.state.yaw, _h);
      this.contactT = fin ? 0.3 : 0.17;
      this.strikeT = (M.gap / this.formSpeed()) * (fin ? 2.2 : 1);
      if (fin) this.chainN = 0;
    }
    // far again (he got knocked or you flew off): chase or re-think
    if (dist > 60 && this.stT > 1) this.commitT = 0;
  }

  private contact(): void {
    const h = this.hero();
    if (!h?.active) return;
    const c = h.ctl.state.position;
    const d = this.ctl.state.position.distanceTo(c);
    if (d > RIVAL.melee.reach + 0.8) return;
    _d.subVectors(c, this.ctl.state.position);
    if (_d.lengthSq() < 1e-4) _d.set(0, 0, 1);
    _d.normalize();
    const fin = this.contactKind === 'kick' || this.contactKind === 'uppercut';
    _a.copy(this.ctl.state.position).addScaledVector(_d, Math.min(d, 1.1));
    _a.y += 0.3;
    if (fin) {
      if (this.contactKind === 'uppercut') _d.y = Math.max(_d.y, 0.55);
      _d.normalize();
    }
    this.hurtHero(fin ? 'finisher' : 'punch', _a, _d, 1);
  }

  /** Keep 80–200 m on the best firing line, ki blasts at 5/s with ±4° error (the misses hit the city). */
  private stepZone(dt: number, dist: number): void {
    const A = RIVAL.ai;
    this.heroCenter(_h);
    this.lineT -= dt;
    if (this.lineT <= 0) {
      this.lineT = 1.5;
      this.bearing = firingLine(this.ctx, _h, this.bearing, this.lineStats);
    }
    const want = A.zoneMin + (A.zoneMax - A.zoneMin) * (0.4 + 0.3 * Math.sin(this.clock * 0.3));
    _a.set(_h.x + Math.sin(this.bearing) * want, _h.y + 25 + 20 * Math.sin(this.clock * 0.5), _h.z + Math.cos(this.bearing) * want);
    const g = this.ctl.floorAt(_a.x, _a.z) + HIP + 12;
    if (_a.y < g) _a.y = g;
    this.flyTo(_a, A.cruise * this.formSpeed() * (dist > A.zoneMax * 1.6 ? 2.5 : 1), 6, true);
    this.blastT -= dt;
    if (this.blastT <= 0 && dist < 900) {
      this.blastT = 1 / (A.blastRate * (this.form === 'base' ? 1 : 1.3));
      this.fireBlast();
    }
    if (dist < 25 && this.stT > 1) this.commitT = 0;
  }

  private stepBeam(dt: number, dist: number): void {
    const A = RIVAL.ai;
    this.heroCenter(_h);
    if (this.beam.phase === 0) {
      // get to range on a good line, then plant and charge
      this.lineT -= dt;
      if (this.lineT <= 0) {
        this.lineT = 2;
        this.bearing = firingLine(this.ctx, _h, this.bearing, this.lineStats);
      }
      const want = (A.beamMin + A.beamMax) * 0.5;
      _a.set(_h.x + Math.sin(this.bearing) * want, _h.y + 40, _h.z + Math.cos(this.bearing) * want);
      const g = this.ctl.floorAt(_a.x, _a.z) + HIP + 15;
      if (_a.y < g) _a.y = g;
      this.flyTo(_a, A.cruise * 1.8 * this.formSpeed(), 10, true);
      if ((dist > A.beamMin && dist < A.beamMax) || this.stT > 4) {
        const B = RIVAL.beam;
        this.beam.start(B.chargeMin + this.rng.next() * (B.chargeMax - B.chargeMin));
        this.ctl.ap.on = false;
        this.sound('formStart', this.ctl.state.position, 0.5);
      }
      return;
    }
    // charging / firing: he holds his spot (hover)
    this.ctl.ap.on = false;
    if (this.beam.phase === 3 || (this.beam.phase === 0 && this.stT > 1)) {
      this.beamCd = (this.form === 'eclipse' ? 5 : 9) + this.rng.range(0, 4);
      this.setState('zone');
      this.commitT = 1.2;
    }
  }

  private stepRetreat(_dt: number, dist: number): void {
    const s = this.ctl.state;
    if (this.retreatPhase === 1) {
      // up 300 m above where he is, fast
      if (this.stT < 0.05) {
        this.goal.copy(s.position);
        this.goal.y += RIVAL.ai.retreatUp;
      }
      this.flyTo(this.goal, 260 * this.formSpeed(), 12, true);
      if (s.position.y > this.goal.y - 20 || this.stT > 4) {
        this.retreatPhase = 2;
        this.stT = 0;
        this.sound('crack', s.position, 1);
      }
      return;
    }
    // dive back at the hero, full speed, no brakes: a meteor
    this.heroCenter(_h);
    this.flyTo(_h, 420 * this.formSpeed(), 4, false);
    if (dist < 8 || this.stT > 5) {
      if (dist < 12) {
        _d.subVectors(_h, s.position).normalize();
        this.hurtHero('finisher', _h, _d, 1.5);
      }
      this.retreatPhase = 0;
      this.setState('rush');
      this.commitT = 2;
    }
  }

  private stepAscend(dt: number): void {
    this.ascendT += dt;
    this.ctl.ap.on = false;
    this.ctl.state.velocity.multiplyScalar(Math.exp(-dt * 6));
    const dur = this.ascendTo === 'eclipse' ? 1.6 : 1.2;
    if (this.ascendT >= dur) this.burst();
  }

  private stepDefeated(dt: number): void {
    this.defeatT += dt;
    const s = this.ctl.state;
    this.ctl.ap.on = false;
    if (s.mode === 'ground' || this.defeatT > 5) {
      this.body.holdClip = 'heroLand';
      if (this.knockedT <= 0) this.knockedT = this.defeatT;
      // kneels 2.5 s, then gone in a crimson flash
      if (this.defeatT - this.knockedT > 2.5) {
        const fx = this.hero()?.fxs;
        fx?.flare(this.center, 1, KI.crimson);
        _a.copy(this.center);
        _a.y += 400;
        fx?.streak(this.center, _a, KI.crimson);
        this.sound('blink', this.center, 1);
        this.off();
      }
    }
  }

  // ───────────────────────────── attacks ─────────────────────────────
  /** One ki blast from the next palm at the hero's lead point, ±aimErr (a decoy after a dodge draws it). */
  private handLeft = false;
  private fireBlast(): void {
    const ctx = this.ctx;
    const pool = ctx.features.heroBeams;
    if (!pool?.fireFrom) return;
    const h = this.hero();
    if (!h?.active) return;
    this.handLeft = !this.handLeft;
    this.body.hand(this.center, _a, this.handLeft);
    // aim: H08's dodge decoy if one is up, else the hero's lead point
    const blink = ctx.features.heroBlink;
    if (!(blink?.decoy?.(_b) ?? false)) {
      _b.copy(h.ctl.state.position);
      const t = _b.distanceTo(_a) / RIVAL.blastSpeed;
      _b.addScaledVector(h.ctl.state.velocity, t);
    }
    _d.subVectors(_b, _a);
    const l = _d.length();
    if (l < 1) return;
    _d.multiplyScalar(1 / l);
    // the aim error (the misses are the point: they keep going into the city)
    const err = RIVAL.ai.aimErr * DEG * (this.difficulty === 'brutal' ? 0.6 : this.difficulty === 'easy' ? 1.5 : 1);
    const yawE = (this.rng.next() * 2 - 1) * err;
    const pitE = (this.rng.next() * 2 - 1) * err;
    _cq.setFromAxisAngle(UP, yawE);
    _d.applyQuaternion(_cq);
    _e.set(-_d.z, 0, _d.x).normalize();
    if (_e.lengthSq() > 0.5) _d.applyQuaternion(_cq.setFromAxisAngle(_e, pitE));
    _b.copy(_a).addScaledVector(_d, 1500);
    const extra = ctx.quality.isMobile ? RIVAL.blastExtraPhone : RIVAL.blastExtra;
    if (pool.fireFrom(_a, _b, KI[this.form], 'rival', extra, RIVAL.blastSpeed)) {
      this.body.hit(this.handLeft ? 'jabL' : 'jabR', this.ctl.state.yaw);
      this.sound('blast', _a, 0.6);
    }
  }

  /** The rival's hits on the hero: stagger (difficulty-scaled) + a shove; finishers fly him; 100 = knocked down. */
  private hurtHero(kind: 'punch' | 'finisher' | 'blast' | 'beam' | 'thrown' | 'big', at: THREE.Vector3, dir: THREE.Vector3, k: number): void {
    const h = this.hero();
    if (!h?.active) return;
    // H04's transformation is invulnerable
    const forms = this.ctx.features.heroForms;
    if (forms && forms.phase === 'transform') return;
    const S = RIVAL.stagger;
    const hurt = RIVAL.ai.hurt[this.difficulty] ?? 1;
    const add = (kind === 'punch' ? S.punch : kind === 'finisher' ? S.finisher : kind === 'blast' ? S.blast : kind === 'beam' ? S.beam * k : kind === 'thrown' ? S.thrown : S.thrown * 1.4) * hurt;
    this.stagger = Math.min(S.max, this.stagger + add);
    this.stQuiet = 0;
    const fx = h.fxs;
    const hs = h.ctl.state;
    let knocked = false;
    if (this.stagger >= S.max) {
      knocked = true;
      this.stagger = 0;
      this.stats.knockdowns++;
      _v.copy(dir).multiplyScalar(70);
      _v.y = Math.max(_v.y, 18);
      h.knock(_v);
      h.ctl.tumble = S.knockedS;
      this.ctx.game.slowMo(0.3, 0.8);
      this.taunts.say('knock', this.clock, true);
      this.ctx.events.emit('toast', { text: '💫 KNOCKED DOWN', ms: 1400 });
      fx.punch(at, dir, 1.2, KI[this.form]);
      fx.flare(at, 0.9, KI[this.form]);
      this.sound('combo', at, 1);
    } else if (kind === 'finisher' || kind === 'thrown' || kind === 'big') {
      _v.copy(dir).multiplyScalar(kind === 'finisher' ? RIVAL.melee.finisher * Math.sqrt(this.formSpeed()) : 55);
      h.knock(_v);
      h.ctl.tumble = Math.max(h.ctl.tumble, kind === 'finisher' ? 0.8 : 1);
      fx.punch(at, dir, 1, KI[this.form]);
      this.sound(kind === 'finisher' ? 'combo' : 'smash', at, 1);
      if (kind === 'finisher') this.ctx.game.slowMo(0.4, 0.45);
    } else if (kind === 'punch') {
      // a shove, no tumble (the fight keeps flowing)
      if (!h.ctl.external) hs.velocity.addScaledVector(dir, 6);
      h.shake(0.35);
      fx.punch(at, dir, 0.55, KI[this.form]);
      this.sound('punch', at, 0.7);
    } else {
      if (!h.ctl.external) hs.velocity.addScaledVector(dir, kind === 'beam' ? 30 * k : 4);
      h.shake(kind === 'beam' ? 0.25 : 0.3);
    }
    this.ctx.events.emit('rival.stagger', { value: this.stagger, knocked });
  }

  // ───────────────────────────── taking hits ─────────────────────────────
  private takeHit(hit: FoeHit): boolean {
    if (!this.hittable()) return false;
    const D = RIVAL.dmg;
    let base = 0;
    switch (hit.kind) {
      case 'punch': base = D.punch; break;
      case 'hook': base = D.hook; break;
      case 'uppercut': base = D.uppercut; break;
      case 'hammer': base = D.hammer; break;
      case 'rush': base = D.rush; break;
      case 'rushFinal': base = D.rushFinal; break;
      case 'barrage': base = D.barrage * hit.k; break;
      case 'blast': base = D.blast; break;
      case 'beam': base = (D.beam * hit.k); break;
      case 'orb': base = D.orb; break;
      case 'thrown': base = D.thrownMin + (D.thrownMax - D.thrownMin) * Math.min(1, hit.k); break;
      case 'explosion': base = D.explosion * hit.k; break;
      case 'smash': base = D.smash; break;
      default: base = 10;
    }
    const ascending = this.st === 'ascend';
    const dmg = base * Math.max(0.2, hit.D) * (ascending ? 0.5 : 1);
    this.hp = Math.max(0, this.hp - dmg);
    this.stats.hitsTaken++;
    this.stunT = Math.max(this.stunT, hit.kind === 'beam' ? 0.15 : 0.55);
    this.ctx.events.emit('rival.hit', { damage: dmg, hp: this.hp, kind: hit.kind, position: hit.at });
    if (this.hp <= 0) {
      this.defeat(hit.dir);
      return hit.kind === 'uppercut';
    }
    if (ascending) return false;
    const s = this.ctl.state;
    const k = Math.sqrt(Math.max(1, hit.D));
    let launched = false;
    // the body flinches toward the blow (live layer), small things don't break his flow
    const a = this.body.handle?.live();
    if (a) {
      _a.copy(hit.dir).applyQuaternion(_cq.copy(this.bodyQ()).invert());
      a.hitSpring(_a, hit.kind === 'blast' || hit.kind === 'beam' ? 0.4 : 1);
    }
    switch (hit.kind) {
      case 'uppercut':
        this.knock(_v.set(hit.dir.x * 3, 42 * k, hit.dir.z * 3), 1.3);
        launched = true;
        break;
      case 'hammer':
        this.knock(_v.set(s.velocity.x * 0.1, -95 * k, s.velocity.z * 0.1), 2.2);
        break;
      case 'rushFinal':
        this.knock(_v.copy(hit.dir).multiplyScalar(115 * k), 1.8);
        break;
      case 'barrage':
        this.knock(_v.copy(hit.dir).multiplyScalar(40 * k + 8 * hit.k), 1.2);
        break;
      case 'orb':
      case 'thrown':
      case 'explosion':
        this.knock(_v.copy(hit.dir).multiplyScalar(30 + 50 * Math.min(1, hit.k)), 1);
        break;
      case 'beam':
        if (!this.ctl.external) s.velocity.addScaledVector(hit.dir, 22 * hit.k);
        break;
      case 'hook':
        s.velocity.addScaledVector(hit.dir, 9 * k);
        break;
      default:
        s.velocity.addScaledVector(hit.dir, 4 * k);
        break;
    }
    if (this.rng.next() < 0.06) this.taunts.say('hurt', this.clock);
    this.checkForms();
    return launched;
  }

  private bodyQ(): THREE.Quaternion {
    return _cq.setFromAxisAngle(UP, this.body.bodyYaw);
  }

  /** A launch: velocity, tumble, the beam / throw dropped, the knock-through counter reset. */
  private knock(v: THREE.Vector3, tumble: number): void {
    const s = this.ctl.state;
    s.velocity.copy(v);
    if (s.mode === 'ground') this.ctl.toAir();
    this.ctl.tumble = tumble;
    this.ctl.ap.on = false;
    this.beam.stop();
    this.thrower.end(false);
    this.throughN = 0;
    this.launchSpeed = v.length();
    if (this.st !== 'defeated' && this.st !== 'ascend') {
      this.setState('knocked');
      this.knockedT = tumble;
      this.commitT = 0;
    }
  }

  private defeat(dir: THREE.Vector3): void {
    this.stats.defeats++;
    this.beam.stop();
    this.thrower.end(false);
    this.clashEnd(false);
    this.ctx.game.slowMo(0.2, 1.6);
    const s = this.ctl.state;
    _v.copy(dir).multiplyScalar(40);
    _v.y = Math.min(_v.y, -70); // fast enough to crater (slower falls skim the ground)
    s.velocity.copy(_v);
    if (s.mode === 'ground') this.ctl.toAir();
    this.ctl.tumble = 4;
    this.ctl.ap.on = false;
    this.setState('defeated');
    this.defeatT = 0;
    this.knockedT = 0;
    this.taunts.say('defeat', this.clock, true);
    this.ctx.events.emit('toast', { text: '🏆 VANTOR DEFEATED', ms: 2600 });
    this.ctx.events.emit('rival.defeated', { position: s.position });
  }

  /** H01 slam waves / H05 thrown planes / anything that blows up next to him: damage by size, a knock away. */
  private onExplosion(at: THREE.Vector3, radius: number): void {
    if (!this.hittable() || this.explosionCd > 0) return;
    const c = this.ctl.state.position;
    const d = c.distanceTo(at);
    const reach = Math.max(4, radius * 1.2);
    if (d > reach) return;
    // big ones (a thrown plane, a building) count as "thrown at him"
    const big = radius >= 10;
    this.explosionCd = 0.3;
    const hit = EXP_HIT;
    hit.kind = big ? 'thrown' : 'explosion';
    hit.D = 1;
    hit.k = big ? Math.min(1, (radius - 10) / 40) : 1 - d / reach;
    hit.at.copy(at);
    hit.dir.subVectors(c, at);
    if (hit.dir.lengthSq() < 1e-3) hit.dir.set(0, 1, 0);
    hit.dir.normalize();
    this.takeHit(hit);
  }

  private onOrb(at: THREE.Vector3, radius: number): void {
    if (!this.hittable()) return;
    const c = this.ctl.state.position;
    if (c.distanceTo(at) > Math.max(30, radius * 1.1)) return;
    const hit = EXP_HIT;
    hit.kind = 'orb';
    hit.D = this.hero()?.damageScale() ?? 1;
    hit.k = 1;
    hit.at.copy(at);
    hit.dir.subVectors(c, at).normalize();
    this.takeHit(hit);
  }

  /** H08-style sidestep when the hero attacks (35 % normal, 60 % brutal). */
  private onHeroAction(kind: string, at: THREE.Vector3): void {
    if (!this.active || !this.hittable() || this.dodgeCd > 0) return;
    if (this.st === 'knocked' || this.st === 'ascend' || this.ctl.tumble > 0 || this.thrower.busy || this.beam.firing) return;
    if (kind !== 'blast' && kind !== 'comboLunge' && kind !== 'beam' && kind !== 'speedDash') return;
    const c = this.ctl.state.position;
    if (c.distanceTo(at) > 400) return;
    this.dodgeCd = 1.4;
    const p = RIVAL.ai.dodge[this.difficulty] ?? 0.35;
    if (this.rng.next() >= p) return;
    // sideways to the line from the hero, 8 m (up a little in the air)
    this.heroCenter(_h);
    _d.subVectors(c, _h);
    _a.set(-_d.z, 0, _d.x);
    if (_a.lengthSq() < 1e-3) _a.set(1, 0, 0);
    _a.normalize().multiplyScalar(this.rng.next() < 0.5 ? -8 : 8);
    _a.add(c);
    if (this.ctl.state.mode !== 'ground') _a.y += 2;
    this.blinkTo(_a, true);
    this.stats.dodges++;
    if (this.st === 'rush') this.setState('dodge');
  }

  // ───────────────────────────── forms ─────────────────────────────
  private checkForms(): void {
    if (!this.active || this.st === 'defeated' || this.st === 'ascend' || this.st === 'landing') return;
    const f = this.hp / RIVAL.hp;
    const F = RIVAL.forms;
    let to: Form | null = null;
    if (f <= F.eclipseAt && this.form !== 'eclipse') to = 'eclipse';
    else if (f <= F.ascendAt && this.form === 'base') to = 'crimson';
    if (!to) return;
    this.beam.stop();
    this.thrower.end(false);
    this.ascendTo = to;
    this.ascendT = 0;
    this.ctl.tumble = 0;
    this.setState('ascend');
    this.commitT = 0;
    this.body.holdClip = 'powerUp';
    this.sound('formStart', this.ctl.state.position, 1);
    this.taunts.say(to === 'eclipse' ? 'eclipse' : 'ascend', this.clock, true);
  }

  /** The form bursts out: flash, a shock ring, a blast in the street under him, the new aura. */
  private burst(): void {
    const ctx = this.ctx;
    const to = this.ascendTo;
    this.form = to;
    this.body.holdClip = null;
    const c = this.ctl.state.position;
    const col = KI[to];
    if (to === 'eclipse') this.aura.color(0.32, 0.0, 0.03, 1.8);
    else this.aura.color(col[0], col[1], col[2], 1.9);
    try {
      const fx = this.hero()?.fxs;
      fx?.flare(c, 1.2, col);
      _a.set(c.x, this.ctl.floorAt(c.x, c.z), c.z);
      const agl = c.y - _a.y;
      ctx.features.shockwave?.spawn({ position: agl < 40 ? _a : c, tier: to === 'eclipse' ? 'huge' : 'medium', strength: 0.5, damage: false, airOnly: agl > 60, source: 'rival.form' });
      if (agl < 30) ctx.damage?.apply({ position: _a, radius: to === 'eclipse' ? 22 : 14, impulse: 20, kind: 'explosion', source: 'rival.form', legacyEvent: false });
      fx?.takeoff(_a, to === 'eclipse' ? 2.2 : 1.5);
      ctx.npcs.ragdollBlast?.(_a, 30, 14);
    } catch (err) {
      reportError('[rival] form burst failed', err);
    }
    this.sound('formBurst', c, to === 'eclipse' ? 1 : 0.7);
    this.ctx.game.slowMo(0.35, 0.6);
    this.setState('zone');
    this.commitT = 0.5;
    if (to === 'eclipse') {
      this.heaveQueued = true;
      this.beamCd = 1.5;
    }
  }

  // ───────────────────────────── moves ─────────────────────────────
  /** Vanish → reappear (streak + flares + zip). dodge = the short sidestep version. */
  private blinkTo(to: THREE.Vector3, dodge = false): void {
    const fx = this.hero()?.fxs;
    const s = this.ctl.state;
    _e.copy(s.position);
    const g = this.ctl.floorAt(to.x, to.z);
    if (to.y < g + HIP + 0.3) to.y = g + HIP + 0.3;
    fx?.streak(_e, to, KI[this.form]);
    if (!dodge) fx?.flare(_e, 0.4, KI[this.form]);
    const air = s.mode !== 'ground' || to.y - HIP - g > 0.8;
    this.ctl.place(to, s.velocity, air);
    this.center.copy(to);
    fx?.flare(to, dodge ? 0.3 : 0.5, KI[this.form]);
    this.sound('blink', to, dodge ? 0.6 : 1);
  }

  private palms(out: THREE.Vector3): THREE.Vector3 {
    const s = this.ctl.state;
    const y = s.yaw;
    const cp = Math.cos(s.pitch);
    return out.set(s.position.x + Math.sin(y) * cp * 0.8, s.position.y + 0.3 + Math.sin(s.pitch) * 0.8, s.position.z + Math.cos(y) * cp * 0.8);
  }

  /** Where his beam / blasts want to go: the hero (or H08's dodge decoy), with a slow wander for the beam. */
  private aimPoint(out: THREE.Vector3, beam: boolean): boolean {
    if (!this.heroCenter(out)) return false;
    const blink = this.ctx.features.heroBlink;
    if (blink?.decoy?.(_b)) out.copy(_b);
    if (beam) {
      // a lazy figure-eight around him: a miss carves the street / the tower behind
      const w = this.difficulty === 'brutal' ? 3 : 7;
      out.x += Math.sin(this.clock * 1.3) * w;
      out.y += Math.sin(this.clock * 2.1) * w * 0.5;
      out.z += Math.cos(this.clock * 0.9) * w;
    }
    return true;
  }

  // ───────────────────────────── after the step: smashes, landings, booms ─────────────────────────────
  private afterStep(v0: number, _dt: number): void {
    const ctx = this.ctx;
    const s = this.ctl.state;
    const ev = this.ctl.ev;
    const fx = this.hero()?.fxs;
    for (let i = 0; i < ev.smashes; i++) {
      const at = ev.smashAt[i];
      const sp = Math.max(v0, s.speed / HERO.keepSpeed);
      this.throughN++;
      try {
        _d.copy(s.velocity).normalize();
        // knock-through: D01 r 5 at each building crossed (≤ 3, then he stops in the 4th), dust on both sides
        ctx.damage?.apply({ position: at, radius: 5, impulse: Math.min(80, 6 + sp / 12), kind: 'impact', source: 'rival.smash', collider: ev.smashCol[i], dir: _d, normal: ev.smashN[i] });
        _a.copy(at).addScaledVector(_d, 8);
        ctx.damage?.debris.burst(_a, { count: 10, size: 0.8, look: 'concrete', speed: 12, velocity: _v.copy(_d).multiplyScalar(Math.min(40, sp * 0.2)) });
        // above 150 m/s the floors above the hole give: a strong hit high on the facade (D02 → D03 topple)
        if (sp >= RIVAL.topple) {
          ctx.damage?.apply({ position: _a.copy(at).addScaledVector(UP, 4), radius: 11, impulse: 60, kind: 'impact', source: 'rival.topple', collider: ev.smashCol[i], dir: _d, damage: 9000, normal: ev.smashN[i] });
        }
      } catch (err) {
        reportError('[rival] smash failed', err);
      }
      fx?.smash(at, ev.smashN[i], sp);
      this.sound('smash', at, Math.min(1, sp / 400));
      this.stats.misses.buildings++;
      if (this.throughN >= 3) {
        s.velocity.multiplyScalar(0.15);
        this.throughN = 0;
      }
    }
    if (ev.landed) {
      const sp = ev.landSpeed;
      if (ev.water === ev.water) ctx.fx.splash?.({ position: ev.landAt, velocity: _v.set(0, -sp, 0), size: Math.min(14, 2 + sp / 30) });
      else if (sp > HERO.landSpeed && fx) {
        fx.landing(ev.landAt, ev.landNormal, sp, this, { effect: this.form === 'eclipse' ? 1.7 : 1.2, heat: this.form === 'eclipse' ? 0.5 : 0, source: 'rival.land' });
        this.sound('land', ev.landAt, Math.min(1, sp / 200));
      }
      if (this.st === 'landing') this.onLanded();
    }
    if (s.supersonic && !this.wasSupersonic) {
      fx?.boom(this.ctl.curr, s.velocity, s.agl);
      this.sound('boom', this.ctl.curr, 1);
    }
    this.wasSupersonic = s.speed > 330 ? s.supersonic || this.wasSupersonic : false;
  }

  private onLanded(): void {
    this.taunts.say('spawn', this.clock, true);
    this.ctx.events.emit('rival.spawned', { position: this.ctl.ev.landAt });
    this.ctx.events.emit('toast', { text: '⚔ VANTOR has arrived', ms: 1800 });
    // a face-off shot: low behind the hero's shoulder, looking at Vantor rising out of his crater
    const h = this.hero();
    if (h?.active && !h.cam.override) {
      this.camShotT = 1.9;
      h.cameraOverride((dt, out) => this.faceOff(dt, out));
    }
  }

  private faceOff(dt: number, out: { position: THREE.Vector3; quaternion: THREE.Quaternion; fov: number }): boolean {
    this.camShotT -= dt;
    const h = this.hero();
    if (!this.active || !h?.active || this.camShotT <= 0) return false;
    const inp = this.ctx.input.state;
    if (Math.abs(inp.lookX ?? 0) + Math.abs(inp.lookY ?? 0) > 0.05 && this.camShotT < 1.6) return false;
    h.centerOf(_h);
    _d.subVectors(this.center, _h);
    _d.y = 0;
    if (_d.lengthSq() < 1e-3) _d.set(0, 0, 1);
    _d.normalize();
    // behind and right of the hero, at his hip height, looking past him at the rival's chest
    _a.copy(_h).addScaledVector(_d, -4.2);
    _a.x += -_d.z * 1.6;
    _a.z += _d.x * 1.6;
    _a.y = _h.y - 0.2;
    out.position.copy(_a);
    _b.copy(this.center);
    _b.y += 0.6;
    _cm.lookAt(_a, _b, UP);
    out.quaternion.setFromRotationMatrix(_cm);
    out.fov = 44 + (1.9 - this.camShotT) * 6;
    return true;
  }

  // ───────────────────────────── beam clash (H10-lite) ─────────────────────────────
  private stepClash(dt: number): void {
    // H10 (feature heroStruggle) owns beam clashes when it is on: this is the fallback without it
    if (this.ctx.features.heroStruggle) return;
    const hb = this.ctx.features.heroBeams;
    const h = this.hero();
    const on = !!hb?.beamOn && this.beam.firing && !!h?.active;
    if (!on) {
      if (this.beam.clash || beamClash.on) this.clashEnd(true);
      return;
    }
    // the two beams roughly face each other
    _d.subVectors(hb.beamEnd, hb.beamOrigin).normalize();
    const dot = -_d.dot(this.beam.dir);
    if (!this.beam.clash) {
      if (dot < Math.cos(RIVAL.beam.clashDeg * DEG)) return;
      // only when his beam points at the hero side and yours at him
      _a.subVectors(this.beam.origin, hb.beamOrigin);
      if (_a.dot(_d) < 0) return;
      this.beam.clash = true;
      this.clashK = 0.5;
      this.clashT = 0;
      this.stats.clashes++;
      this.taunts.say('clash', this.clock, true);
      this.ctx.events.emit('toast', { text: '⚡ BEAM CLASH', ms: 1400 });
    }
    this.clashT += dt;
    // the balance: your charge × form vs his charge × form, a pulse of noise
    const mine = (0.45 + hb.beamCharge) * Math.sqrt(h.damageScale());
    const his = (0.45 + this.beam.charge) * (this.form === 'eclipse' ? 1.5 : this.form === 'crimson' ? 1.2 : 1) * (this.difficulty === 'brutal' ? 1.2 : this.difficulty === 'easy' ? 0.8 : 1);
    this.clashK += (his - mine) * 0.18 * dt + Math.sin(this.clashT * 5.3) * 0.02 * dt;
    this.clashK = Math.max(0.02, Math.min(0.98, this.clashK));
    // clashK = how far the meeting point has been pushed from him toward you (0 = on him, 1 = on you)
    _a.lerpVectors(this.beam.origin, hb.beamOrigin, this.clashK);
    this.beam.clashAt.copy(_a);
    beamClash.on = true;
    beamClash.owner = 'rival';
    beamClash.point.copy(_a);
    this.beam.extend(0.4);
    h.shake(0.25);
    const k = this.hero()?.fxs;
    if (k && (this.clashT * 10) % 1 < dt * 10) k.flare(_a, 0.6 + 0.3 * Math.sin(this.clashT * 9), KI[this.form]);
  }

  /** The clash ends: the loser eats the blast where the point was (resolved = both beams were still on). */
  private clashEnd(resolved: boolean): void {
    if (!this.beam.clash && !beamClash.on) return;
    const at = _b.copy(this.beam.clashAt);
    this.beam.clash = false;
    if (beamClash.owner === 'rival') beamClash.on = false;
    if (!resolved || !this.active) return;
    const ctx = this.ctx;
    try {
      ctx.fx.blast?.({ position: at, tier: 'huge', radius: 30, source: 'rival.clash', damage: false });
      ctx.features.shockwave?.spawn({ position: at, tier: 'huge', strength: 0.6, damage: false, airOnly: true, source: 'rival.clash' });
    } catch (err) {
      reportError('[rival] clash blast failed', err);
    }
    if (this.clashK < 0.25) {
      // you pushed it into him
      const hit = EXP_HIT;
      hit.kind = 'thrown';
      hit.D = this.hero()?.damageScale() ?? 1;
      hit.k = 1;
      hit.at.copy(at);
      hit.dir.subVectors(this.ctl.state.position, at).normalize();
      this.takeHit(hit);
    } else if (this.clashK > 0.75) {
      _d.subVectors(this.hero()?.ctl.state.position ?? at, at).normalize();
      this.hurtHero('big', at, _d, 1);
    }
    this.sound('formBurst', at, 0.8);
  }

  // ───────────────────────────── H10: struggle results, finisher body ─────────────────────────────
  /** He lost a beam struggle: the winning beam swallows him (HP − clashDamage), knocked ~300 m through what is behind. */
  private clashLost(at: THREE.Vector3, dir: THREE.Vector3): void {
    if (!this.active) return;
    const dmg = RIVAL.clashDamage;
    this.hp = Math.max(0, this.hp - dmg);
    this.stats.hitsTaken++;
    this.ctx.events.emit('rival.hit', { damage: dmg, hp: this.hp, kind: 'beam', position: at });
    if (this.hp <= 0) {
      this.defeat(dir);
      return;
    }
    _v.copy(dir).multiplyScalar(RIVAL.clashKnock);
    _v.y = Math.max(_v.y, 12);
    this.knock(_v, 2.2);
    this.taunts.say('hurt', this.clock, true);
    this.checkForms();
  }

  private cineHold(on: boolean): void {
    if (on === this.cine) return;
    this.cine = on;
    const s = this.ctl.state;
    if (on) {
      this.beam.stop();
      this.thrower.end(false);
      this.ctl.ap.on = false;
      this.ctl.tumble = 0;
      if (s.mode === 'ground') this.ctl.toAir();
      if (this.st !== 'defeated') {
        this.setState('knocked');
        this.knockedT = 0.5;
      }
    } else {
      this.ctl.place(s.position, s.velocity, true);
    }
  }

  private cinePlace(p: THREE.Vector3, v: THREE.Vector3): void {
    const s = this.ctl.state;
    this.ctl.prev.copy(this.ctl.curr);
    s.position.copy(p);
    s.velocity.copy(v);
    s.speed = v.length();
    s.mode = 'air';
    this.ctl.curr.copy(p);
  }

  private cineHit(dmg: number, dir: THREE.Vector3): void {
    if (!this.active) return;
    const d = Math.min(this.hp, dmg);
    this.hp = Math.max(0, this.hp - d);
    this.stats.hitsTaken++;
    this.ctx.events.emit('rival.hit', { damage: d, hp: this.hp, kind: 'smash', position: this.ctl.state.position });
    if (this.hp <= 0) this.defeat(dir);
    else this.knock(_v.copy(dir).multiplyScalar(60), 1.5);
  }

  // ───────────────────────────── collateral ─────────────────────────────
  private shotLanded(kind: string, _at: THREE.Vector3): void {
    const m = this.stats.misses;
    if (kind === 'plane') m.planes++;
    else if (kind === 'building' || kind === 'wall') m.buildings++;
    else if (kind === 'ship') m.ships++;
    if (kind === 'beam' || this.beam.firing) m.beam++;
    else m.blasts++;
  }

  private sound(kind: 'punch' | 'kick' | 'blast' | 'beam' | 'blink' | 'crack' | 'smash' | 'formStart' | 'formBurst' | 'combo' | 'land' | 'boom', at: THREE.Vector3, power: number): void {
    const e = SND;
    e.kind = kind;
    e.position.copy(at);
    e.power = power;
    this.ctx.events.emit('rival.sound', e);
  }

  // ───────────────────────────── per frame ─────────────────────────────
  update(dt: number, alpha: number): void {
    if (!this.active) return;
    const s = this.ctl.state;
    this.center.lerpVectors(this.ctl.prev, this.ctl.curr, Math.min(1, Math.max(0, alpha)));
    // poses: charge / fire the beam, lift what he throws, the ascend
    const b = this.body;
    if (this.st !== 'defeated' && this.st !== 'ascend') {
      if (this.beam.phase === 1) b.holdClip = 'charge';
      else if (this.beam.phase === 2) b.holdClip = 'fireBeam';
      else if (this.holdLift) b.holdClip = 'raiseOrb';
      else b.holdClip = null;
      b.faceAim = b.holdClip !== null;
      if (this.beam.phase === 2) {
        b.armsOn = true;
        b.armsAt.copy(this.beam.origin).addScaledVector(this.beam.dir, 6);
      } else b.armsOn = false;
    }
    b.update(dt, this.center, s, this.ctl);
    const realDt = this.ctx.engine.realDt;
    const strength = this.st === 'ascend' ? 0.8 + this.ascendT * 0.9 : this.form === 'eclipse' ? 1.35 : this.form === 'crimson' ? 1.1 : this.beam.phase === 1 ? 1 : 0.65;
    this.aura.update(realDt, b.handle, strength, s.velocity);
    this.beam.frame(realDt, this.ctx.quality.level);
  }

  uiUpdate(realDt: number): void {
    const on = this.active && this.ctx.game.state === 'driving';
    this.hud.update(realDt, on, this.hp / RIVAL.hp, this.stagger / RIVAL.stagger.max, this.stateLabel(), this.form);
  }

  private stateLabel(): string {
    const f = this.form === 'eclipse' ? 'ECLIPSE · ' : this.form === 'crimson' ? 'CRIMSON · ' : '';
    switch (this.st) {
      case 'beam':
        return `${f}${this.beam.phase === 1 ? 'CHARGING' : 'NOVA BEAM'}`;
      case 'throw':
        return `${f}${this.thrower.kind === 'ship' ? 'HEAVING A SHIP' : this.thrower.kind === 'slab' ? 'RIPPING THE ROAD' : 'THROWING'}`;
      case 'ascend':
        return 'ASCENDING';
      case 'knocked':
        return `${f}STAGGERED`;
      case 'defeated':
        return 'DEFEATED';
      default:
        return f.replace(' · ', '');
    }
  }

  private shift(dx: number, dz: number): void {
    this.ctl.shift(dx, dz);
    for (const v of [this.center, this.start, this.goal]) {
      v.x -= dx;
      v.z -= dz;
    }
    this.beam.shift(dx, dz);
    this.thrower.shift(dx, dz);
  }

  // ───────────────────────────── commands ─────────────────────────────
  /** `rival spawn [at <target>]` · `rival off` · `rival hp N` · `rival difficulty easy|normal|brutal` · `rival status`
   *  · `rival beam` · `rival throw [car|plane]` · `rival heave` · `rival form crimson|eclipse`. */
  command(args: string[]): string {
    const ctx = this.ctx;
    const sub = args[0] ?? 'status';
    switch (sub) {
      case 'spawn':
      case 'on': {
        let at: THREE.Vector3 | null = null;
        const i = args.indexOf('at');
        if (i >= 0 && args.length > i + 1) {
          const t = ctx.commands.findTarget(args.slice(i + 1));
          if (!t) return `error: no place "${args.slice(i + 1).join(' ')}"`;
          const off = ctx.origin.offset;
          at = new THREE.Vector3(t.x - off.x, 0, t.z - off.z);
          at.y = this.ctl.floorAt(at.x, at.z);
        } else {
          const h = this.hero();
          if (h?.active) {
            const hs = h.ctl.state;
            at = new THREE.Vector3(hs.position.x + Math.sin(hs.yaw) * 60, 0, hs.position.z + Math.cos(hs.yaw) * 60);
          } else {
            const c = ctx.engine.camera;
            c.getWorldDirection(_d);
            at = new THREE.Vector3(c.position.x + _d.x * 80, 0, c.position.z + _d.z * 80);
          }
          at.y = this.ctl.floorAt(at.x, at.z);
        }
        if (!this.spawn(at)) return 'error: the characters feature is off (no body to fight with)';
        return `Vantor drops in at ${Math.round(at.x + ctx.origin.offset.x)} ${Math.round(at.z + ctx.origin.offset.z)} (become hero to fight him)`;
      }
      case 'off':
      case 'remove':
        if (!this.active) return 'no rival';
        this.off();
        return 'Vantor is gone';
      case 'hp': {
        const n = parseFloat(args[1] ?? '');
        if (!Number.isFinite(n)) return 'error: rival hp <percent>';
        if (!this.active) return 'error: no rival (rival spawn first)';
        this.setHp(n);
        return `Vantor at ${Math.round((this.hp / RIVAL.hp) * 100)} % (${this.form})`;
      }
      case 'difficulty': {
        const d = args[1];
        if (d !== 'easy' && d !== 'normal' && d !== 'brutal') return 'error: rival difficulty easy|normal|brutal';
        this.difficulty = d;
        RIVAL.difficulty = d;
        return `difficulty ${d}`;
      }
      case 'beam':
        if (!this.active) return 'error: no rival';
        this.beamCd = 0;
        this.enter('beam', 200);
        this.commitT = 3;
        return 'Vantor lines up a Nova Beam';
      case 'throw': {
        if (!this.active) return 'error: no rival';
        if (this.thrower.busy) return 'already throwing';
        const what = args[1] ?? '';
        const ok = what === 'plane' ? this.thrower.startPlane() : (this.nearestCar(this.ctl.state.position, 200) >= 0 && this.thrower.startCar(this.lastCar)) || (what !== 'car' && this.thrower.startPlane());
        if (!ok) return 'error: nothing to throw near him (a car ≤ 200 m or a sky plane ≤ 600 m)';
        this.setState('throw');
        this.commitT = 1e9;
        return `Vantor grabs a ${this.thrower.kind}`;
      }
      case 'heave':
      case 'ship':
        if (!this.active) return 'error: no rival';
        if (!this.thrower.startHeave()) return 'error: no heave';
        this.setState('throw');
        this.commitT = 1e9;
        return this.thrower.kind === 'ship' ? 'Vantor lifts a ship out of the water' : 'Vantor rips a slab of road out';
      case 'form': {
        if (!this.active) return 'error: no rival';
        const f = args[1];
        if (f === 'crimson') this.setHp(Math.min(59, (this.hp / RIVAL.hp) * 100));
        else if (f === 'eclipse') this.setHp(Math.min(24, (this.hp / RIVAL.hp) * 100));
        else return 'error: rival form crimson|eclipse';
        return `Vantor ascends (${f})`;
      }
      case 'status':
      default:
        return JSON.stringify(this.status());
    }
  }

  agentState(): Record<string, unknown> {
    const s = this.status();
    return { ...s, line: { ...this.lineStats }, dodges: this.stats.dodges, clashes: this.stats.clashes, spawns: this.stats.spawns, throws: this.thrower.thrown, lastThrow: this.thrower.last };
  }
}

const AI_IN: AiInput = { dist: 0, hpFrac: 1, eclipse: false, beamCd: 0, throwCd: 0, retreated: false, current: 'idle', heroActive: false, canThrow: false };
const EXP_HIT: FoeHit = { kind: 'explosion', D: 1, k: 1, at: new THREE.Vector3(), dir: new THREE.Vector3() };
const SND: { kind: 'punch' | 'kick' | 'blast' | 'beam' | 'blink' | 'crack' | 'smash' | 'formStart' | 'formBurst' | 'combo' | 'land' | 'boom'; position: THREE.Vector3; power: number } = { kind: 'punch', position: new THREE.Vector3(), power: 1 };
