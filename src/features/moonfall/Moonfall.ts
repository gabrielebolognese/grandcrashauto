import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { playerPose } from '../../game/coreCommands';
import { SKY_UNIFORMS } from '../../world/env/shaders';
import type { SkyOverrideHandle } from '../../world/env/skyOverride';
import { setSkyWeight } from '../meteors/skies';
import { MF } from './config';
import { LavaCore, Whiteout } from './Crater';
import type { MoonPhase } from './events';
import { Fragment, type FragmentPose } from './Fragment';
import { MoonPath } from './path';
import { aimMoonSky } from './presets';
import { Puffs } from './Puffs';

/**
 * E09 · MOONFALL (T4). You pick a spot; the moon cracks, a 1 / 3 / 8 km piece breaks off and falls on it over 20–180 s
 * of GAME time (slow-mo stretches it): it grows from a speck on the moon's disc to a burning mountain, the light of
 * the world swings toward it (W07 preset `moonfall`), the tides of gravity pull (G09 zone ×0.7, wind, panic, rumble),
 * it enters in a plasma sheath trailing fire, then the impact: white-out, a fireball 1.3·D in radius, F02's shock ring
 * racing out to 40 km, the ejecta curtain, a minute of rock rain (F04), a W06 crater D in radius with a molten core,
 * an impact winter (F04 `meteors.winter`). Path math in path.ts, the rock / sheath / cracked moon in Fragment.ts,
 * every puff in Puffs.ts (one draw), the molten core + white-out in Crater.ts. ABSOLUTE state, LOCAL each frame.
 */

const NAME = 'moonfall';

export type MoonSource = 'real' | 'omen' | 'own';

export interface MoonfallStart {
  /** ABSOLUTE target. */
  ax: number;
  az: number;
  sizeKm?: number;
  eta?: number;
  /** Words for the toast ("the crosshair", "18 km ahead"). */
  label?: string;
  source?: string;
}

interface Step {
  at: number;
  label: string;
  fn: () => void;
}

const _anchor = new THREE.Vector3();
const _rel = new THREE.Vector3();
const _relCam = new THREE.Vector3();
const _vel = new THREE.Vector3();
const _velN = new THREE.Vector3();
const _tmp = new THREE.Vector3();
const _d = new THREE.Vector3();
const _p = new THREE.Vector3();
const _up = new THREE.Vector3();
const _rt = new THREE.Vector3();
const _m4 = new THREE.Matrix4();
const _amb = new THREE.Color();
const _pose = { position: new THREE.Vector3(), forward: new THREE.Vector3(0, 0, 1) };
/** The fragment's pose, reused every frame (rel / vel point at the module temps). */
const _fragL = new THREE.Vector3();
const _fp: FragmentPose = { local: _fragL, D: 3000, vel: _velN, heat: 0, plasma: 0, fissure: 0.4, time: 0, spin: 0 };

const rr = (a: number, b: number) => a + Math.random() * (b - a);
const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v);
const sstep = (x: number) => (x <= 0 ? 0 : x >= 1 ? 1 : x * x * (3 - 2 * x));
const fix = (v: number, d: number) => Math.round(v * 10 ** d) / 10 ** d;

export class MoonfallSystem implements FeatureSystem {
  readonly name = NAME;
  readonly frag: Fragment;
  readonly puffs: Puffs;
  readonly lava: LavaCore;
  readonly white = new Whiteout();
  readonly path = new MoonPath();
  /** Invisible object at the fragment's true position (the F03 director's subject). */
  readonly proxy = new THREE.Object3D();

  phase: MoonPhase = 'idle';
  /** Game seconds since the call. */
  t = 0;
  /** The shaders' clock (game s, keeps running in the aftermath). */
  clock = 0;
  sizeKm = 3;
  D = 3000;
  ax = 0;
  az = 0;
  water = false;
  groundBefore = 0;
  label = '';
  moonSrc: MoonSource = 'own';
  impactClock = -1;
  killed = false;
  scar = false;
  crater: { r: number; depth: number; rim: number; cut: boolean; flat: boolean } | null = null;
  readonly fired: string[] = [];

  private moonR = 0.017;
  private gapR = 0.25;
  private sky: SkyOverrideHandle | null = null;
  private skyW = -1;
  private zone = 0;
  private steps: Step[] = [];
  private asked = false;
  private tidal = false;
  private roared = false;
  private entryGroan = false;
  private cine = false;
  private cineUntil = -1;
  private nextStartle = 0;
  private nextShake = 0;
  private lastEmitS = Infinity;
  private trailN = 0;
  private rain: number[] = [];
  private rainI = 0;
  private outcome: { kind: 'none' | 'kill' | 'flip'; at: number; d: number; done: boolean } = { kind: 'none', at: 0, d: 0, done: true };
  private realClock = 0;
  private promptAt = -1;
  private promptUntil = -1;
  private phaseUntil = -1;
  private aftermathEnd = -1;
  private moonFadeAt = -1;
  private offs: (() => void)[] = [];

  constructor(readonly ctx: GameContext) {
    this.frag = new Fragment(ctx);
    const cap = { trail: MF.trail.high, fireball: MF.fireball.high, surge: MF.surge.high, ejecta: MF.ejecta.high, burst: MF.burst.high };
    this.puffs = new Puffs(ctx, cap);
    this.lava = new LavaCore(ctx);
    this.proxy.name = 'moonfall.proxy';
    this.proxy.userData.noOriginShift = true;
    this.proxy.userData.owner = NAME;
    ctx.ui.addButton({
      id: 'moonfall.rim',
      slot: 'context',
      label: 'RESPAWN AT THE CRATER RIM',
      icon: '🌕',
      modes: 'all',
      priority: 8,
      visible: () => this.realClock >= this.promptAt && this.realClock < this.promptUntil,
      onPress: () => {
        const r = this.respawnRim();
        if (r.startsWith('error')) ctx.events.emit('toast', { text: r.slice(7), ms: 1800 });
      },
    });
  }

  init(): void {
    const { ctx } = this;
    this.frag.init();
    this.puffs.init();
    this.lava.init();
    this.white.init();
    ctx.engine.scene.add(this.proxy);
    this.applyQuality();
    this.offs.push(
      ctx.events.on('qualityChanged', () => this.applyQuality()),
      ctx.events.on('damage.restored', (e) => {
        if (e?.near) return; // a partial restore (one chain site) keeps the crater
        this.restore();
      }),
    );
  }

  // ─────────────────────────────── public ───────────────────────────────

  get flying(): boolean {
    return this.phase === 'crack' || this.phase === 'approach' || this.phase === 'entry';
  }

  /** Seconds (game) to impact, 0 when nothing is falling. */
  get eta(): number {
    return this.flying ? Math.max(0, this.path.eta - this.t) : 0;
  }

  start(o: MoonfallStart): string {
    const { ctx } = this;
    if (this.flying) return `error: a moonfall is already falling (impact in ${Math.ceil(this.eta)} s; moonfall cancel first)`;
    if (!Number.isFinite(o.ax) || !Number.isFinite(o.az)) return 'error: moonfall needs a target';
    const sizeKm = clamp(Number.isFinite(o.sizeKm) ? (o.sizeKm as number) : MF.sizeKm, 0.5, 10);
    const eta = clamp(Number.isFinite(o.eta) ? (o.eta as number) : MF.eta, MF.etaMin, MF.etaMax);
    const off = ctx.origin.offset;
    const lx = o.ax - off.x, lz = o.az - off.z;
    // the previous impact's cloud goes (the puff anchor moves to the new target)
    this.clearFlight();
    this.puffs.clear();
    this.sizeKm = sizeKm;
    this.D = sizeKm * 1000;
    this.ax = o.ax;
    this.az = o.az;
    this.label = o.label ?? `${Math.round(o.ax)} ${Math.round(o.az)}`;
    const g = this.ground(lx, lz);
    let w: number | null = null;
    try {
      w = ctx.terrain?.waterAt(lx, lz) ?? null;
    } catch {
      w = null;
    }
    this.water = w !== null && Number.isFinite(w) && w > g + 3;
    this.groundBefore = g;
    const ty = this.water ? (w as number) : g;
    // the moon: the apocalypse's omen moon, the sky's real moon, or our own (by day / when it is down)
    const cam = ctx.engine.camera;
    const M = this.frag.moonDir;
    this.pickMoon(cam.position, lx, lz, M);
    // the chunk sits on the lower part of the disc: offset the start direction there
    this.frag.discUp(_up);
    _rt.crossVectors(_up, M).normalize(); // = rt of the shader (up0 × dir) for the usual orientation
    const gap = this.frag.gap;
    _d.copy(M).addScaledVector(_rt, gap.x * this.moonR).addScaledVector(_up, gap.y * this.moonR).normalize();
    const startM = MF.startKm * 1000;
    _p.set(cam.position.x + off.x + _d.x * startM, cam.position.y + _d.y * startM, cam.position.z + off.z + _d.z * startM);
    this.gapR = clamp((this.D * 0.5) / startM / this.moonR * 1.15, 0.05, 0.85);
    // entry angle: the start's elevation seen from the target, within the range
    const ex = _p.x - o.ax, ey = _p.y - ty, ez = _p.z - o.az;
    const el = (Math.atan2(ey, Math.sqrt(ex * ex + ez * ez)) * 180) / Math.PI;
    const entry = clamp(el, MF.entryAngle[0], MF.entryAngle[1]);
    this.path.plan(o.ax, ty, o.az, _p, entry, eta, MF);
    this.t = 0;
    this.impactClock = -1;
    this.killed = false;
    this.crater = null;
    this.fired.length = 0;
    this.asked = this.tidal = this.roared = this.entryGroan = false;
    this.nextStartle = this.nextShake = 0;
    this.lastEmitS = MF.entryKm * 1000;
    this.outcome.kind = 'none';
    this.outcome.done = true;
    this.promptAt = this.promptUntil = -1;
    this.aftermathEnd = -1;
    this.moonFadeAt = -1;
    this.scar = false;
    // the moon cracks (E08's omen moon draws its own crack and chunk)
    const fr = this.frag;
    fr.moonTarget = this.moonSrc === 'omen' ? 0 : 1;
    fr.crackTarget = 0;
    fr.chunkTarget = 0;
    this.frag.MU.uR.value = this.moonR;
    // W07: the moonfall sky (weight follows the fall)
    this.skyW = -1;
    if (MF.sky && ctx.env.pushSkyOverride) this.sky = ctx.env.pushSkyOverride('moonfall', 0.001, 2) ?? null;
    _anchor.set(lx, ty, lz);
    this.setPhase('crack');
    ctx.events.emit('moonfall.start', { position: _anchor, eta, sizeKm });
    // a deep crack rolls across the sky (S01's groan: thunder-like, distance-delayed)
    _p.copy(cam.position).addScaledVector(M, 500);
    ctx.events.emit('wonders.sfx', { kind: 'groan', position: _p.clone(), size: 2500 });
    ctx.events.emit('toast', { text: `🌕 MOONFALL: a ${sizeKm} km piece of the moon is coming down on ${this.label} · impact in ${Math.round(eta)} s`, ms: 3600 });
    ctx.events.emit('vibrate', { pattern: [60, 40, 60, 40, 120] });
    this.fired.push('crack');
    return `ok: moonfall ${sizeKm} km on ${Math.round(o.ax)} ${Math.round(o.az)} in ${Math.round(eta)} s (the ${this.moonSrc === 'own' ? 'moon' : this.moonSrc === 'omen' ? 'omen moon' : 'moon'} cracks)`;
  }

  /** Before impact: the fragment breaks up into a harmless meteor shower. */
  cancel(): string {
    const { ctx } = this;
    if (!this.flying) return this.phase === 'idle' || this.phase === 'cancel' ? 'error: no moonfall in the sky' : 'error: too late, it already hit';
    const P = this.path;
    const s = P.dist(this.t);
    P.rel(this.t, _rel);
    P.vel(this.t, _vel, _tmp);
    const shown = this.t >= P.crackT * 0.55;
    if (shown) this.puffs.seedBurst(_rel, _vel, this.D, this.clock, this.q(MF.burst));
    this.frag.place(false, null);
    if (s < 160000) ctx.env.addFlash?.(0.35, 1.6, '#ffe2b8');
    const off = ctx.origin.offset;
    if (s < 120000) {
      _p.set(P.tx - off.x + _rel.x, P.ty + _rel.y, P.tz - off.z + _rel.z);
      ctx.events.emit('meteors.sfx', { kind: 'airburst', position: _p.clone(), seconds: 0, gain: 1, big: 1, radius: Math.min(900, this.D * 0.3) });
    }
    // the pieces arrive as a meteor shower around the target (F04)
    const mt = ctx.features.meteors;
    if (mt) {
      _anchor.set(P.tx - off.x, P.ty, P.tz - off.z);
      mt.shower({ center: _anchor.clone(), radius: clamp(this.D * 3, 2500, 12000), count: this.q(MF.rain), seconds: 22, bigShare: 0.12 });
    }
    this.releaseFlight(6);
    this.frag.crackTarget = 0.45;
    this.moonFadeAt = this.realClock + 20;
    this.setPhase('cancel');
    this.phaseUntil = this.clock + 8;
    ctx.events.emit('toast', { text: '🌘 Moonfall cancelled: the fragment breaks up into a meteor shower', ms: 2600 });
    return 'ok: the fragment breaks up (a meteor shower falls instead)';
  }

  /** Teleport to the crater rim (on the side you were on), facing the centre. */
  respawnRim(): string {
    const { ctx } = this;
    if (this.impactClock < 0 && !this.crater) return 'error: no crater yet';
    const off = ctx.origin.offset;
    const pp = playerPose(ctx).position;
    let dx = pp.x + off.x - this.ax, dz = pp.z + off.z - this.az;
    const l = Math.sqrt(dx * dx + dz * dz);
    if (l < 1) {
      dx = 1;
      dz = 0;
    } else {
      dx /= l;
      dz /= l;
    }
    const r = this.D * 1.08;
    const x = this.ax + dx * r, z = this.az + dz * r;
    const heading = ((Math.atan2(this.ax - x, -(this.az - z)) * 180) / Math.PI + 360) % 360;
    this.promptUntil = -1;
    return ctx.commands.exec(`teleport at ${Math.round(x)} ${Math.round(z)} heading ${Math.round(heading)}`);
  }

  status(full = false): Record<string, unknown> {
    const { ctx } = this;
    const P = this.path;
    const off = ctx.origin.offset;
    const cam = ctx.engine.camera.position;
    let distKm: number | null = null;
    let altKm: number | null = null;
    if (this.flying) {
      const s = P.dist(this.t);
      P.rel(this.t, _rel);
      distKm = fix(Math.sqrt((P.tx - off.x + _rel.x - cam.x) ** 2 + (P.ty + _rel.y - cam.y) ** 2 + (P.tz - off.z + _rel.z - cam.z) ** 2) / 1000, 2);
      altKm = fix(s / 1000, 2);
    }
    let crater: Record<string, unknown> | null = null;
    if (this.crater) {
      crater = { r: Math.round(this.crater.r), depth: Math.round(this.crater.depth), pending: !this.crater.cut, flatZone: this.crater.flat, groundBefore: Math.round(this.groundBefore) };
      if (full) crater.groundNow = Math.round(this.ground(this.ax - off.x, this.az - off.z));
    } else if (this.flying) crater = { pending: true, r: Math.round(this.D), depth: Math.round(this.D * MF.craterDepthK) };
    return {
      phase: this.phase,
      t: fix(this.t, 2),
      eta: fix(this.eta, 2),
      distKm,
      altKm,
      sizeKm: this.sizeKm,
      impact: { x: Math.round(this.ax), z: Math.round(this.az) },
      water: this.water,
      moon: this.moonSrc,
      crater,
      killed: this.killed,
      rain: Math.max(0, this.rain.length - this.rainI),
      scar: this.scar,
      fired: this.fired.slice(-12),
    };
  }

  // ─────────────────────────────── per frame ───────────────────────────────

  /** ?moonfalltest: a fast moonfall 5 km ahead right after autostart (a smoke run draws every moonfall shader once). */
  private test = typeof location !== 'undefined' && new URLSearchParams(location.search).has('moonfalltest');

  update(dt: number): void {
    const { ctx } = this;
    this.clock += dt;
    if (this.test && this.clock > 1 && ctx.game.state === 'driving') {
      this.test = false;
      const r = ctx.commands.exec('moonfall ahead 5 3 20');
      if (r.startsWith('error')) reportError('[moonfall] test', r);
    }
    const P = this.path;
    const off = ctx.origin.offset;
    _anchor.set(P.tx - off.x, P.ty, P.tz - off.z);
    if (this.flying) {
      try {
        this.fly(dt);
      } catch (err) {
        reportError('[moonfall] flight failed', err);
      }
    }
    // staged impact work: at most one heavy step per frame (impact frame ≤ 4 ms)
    if (this.steps.length && this.clock >= this.steps[0].at) {
      const s = this.steps.shift()!;
      try {
        s.fn();
        this.fired.push(s.label);
      } catch (err) {
        reportError(`[moonfall] ${s.label} failed`, err);
      }
    }
    if (this.impactClock >= 0) this.after();
    if (this.phase === 'cancel' && this.clock >= this.phaseUntil) this.setPhase('idle');
    this.lava.update(dt);
    // the puffs: lit from below by the fireball for its first minute
    const age = this.impactClock >= 0 ? this.clock - this.impactClock : 1e9;
    const glowK = age < 1e8 ? 1.6 * Math.exp(-age / 25) : 0;
    const day = clamp(SKY_UNIFORMS.uSkySun.value.y * 4 + 0.3, 0, 1);
    _amb.setRGB(0.05 + 0.2 * day, 0.05 + 0.21 * day, 0.07 + 0.25 * day);
    this.puffs.update(_anchor, this.clock, glowK, _amb);
  }

  uiUpdate(realDt: number): void {
    this.realClock += realDt;
    this.white.update(realDt);
    const fr = this.frag;
    if (this.moonFadeAt >= 0 && this.realClock >= this.moonFadeAt) {
      this.moonFadeAt = -1;
      if (this.scar && this.moonSrc === 'real') fr.crackTarget = 0.35;
      else fr.moonTarget = 0;
    }
    // the wounded moon follows the sky's own moon (it moves with the clock) and shows only when it does
    if (this.moonSrc === 'real' && (this.flying || this.scar || fr.moonTarget > 0)) {
      const mv = SKY_UNIFORMS.uMoon.value;
      fr.moonDir.copy(SKY_UNIFORMS.uMoonDir.value).normalize();
      if (this.scar && !this.flying && this.moonFadeAt < 0) fr.moonTarget = mv > 0.05 ? 1 : 0;
    }
    fr.updateMoon(realDt, this.gapR);
    if (this.cine && this.cineUntil >= 0 && this.clock >= this.cineUntil) this.setCine(false);
  }

  // ─────────────────────────────── the fall ───────────────────────────────

  private fly(dt: number): void {
    const { ctx } = this;
    const P = this.path;
    this.t += dt;
    if (this.t >= P.eta) {
      this.impact();
      return;
    }
    const t = this.t;
    const s = P.dist(t);
    const entryM = MF.entryKm * 1000;
    if (this.phase === 'crack' && t >= P.crackT) this.setPhase('approach');
    if (this.phase === 'approach' && s < entryM) this.setPhase('entry');
    // the moon: cracks spread, then the chunk breaks away
    const fr = this.frag;
    fr.crackTarget = Math.min(1, t / Math.max(0.3, P.crackT * 0.8));
    const shown = t >= P.crackT * 0.55;
    if (shown && fr.chunkTarget < 1) {
      fr.chunkTarget = 1;
      this.fired.push('chunk');
    }
    const off = ctx.origin.offset;
    const cam = ctx.engine.camera.position;
    P.rel(t, _rel);
    P.vel(t, _vel, _tmp);
    const sp = _vel.length();
    if (sp > 1e-3) _velN.copy(_vel).multiplyScalar(1 / sp);
    _relCam.set(P.tx - off.x + _rel.x - cam.x, P.ty + _rel.y - cam.y, P.tz - off.z + _rel.z - cam.z);
    _fragL.set(P.tx - off.x + _rel.x, P.ty + _rel.y, P.tz - off.z + _rel.z);
    this.proxy.position.copy(_fragL);
    // heating / plasma from the entry on; fissures brighten as it comes
    const ent = sstep((entryM - s) / (entryM * 0.75));
    const plasma = ent * (ctx.quality.isMobile ? 0.75 : 1);
    const lnK = sstep((Math.log(P.s0) - Math.log(Math.max(1, s))) / Math.max(1e-3, Math.log(P.s0) - Math.log(entryM)));
    const fp = _fp;
    fp.D = this.D;
    fp.heat = ent;
    fp.plasma = plasma;
    fp.fissure = 0.35 + 0.65 * Math.max(lnK, ent);
    fp.time = this.clock;
    fp.spin = t * 0.025;
    fr.place(shown, fp);
    // the trail of fire and smoke (entry only)
    if (s < entryM) this.emitTrail(s);
    // the sky: a faint orange from the approach, the full moonfall light in the entry
    const left = P.eta - t;
    const tid = left < MF.tidalS ? sstep(1 - left / MF.tidalS) : 0;
    _d.copy(_relCam).normalize();
    aimMoonSky(_d, MF.windMs * tid);
    this.setSkyW(0.2 * lnK + 0.8 * sstep((entryM - s) / (entryM * 0.88)));
    // tidal pre-effects: gravity lightens, people panic, the ground rumbles, the roar
    if (left <= MF.tidalS) this.tides(left, tid);
    if (!this.entryGroan && s < entryM) {
      this.entryGroan = true;
      _p.copy(cam).addScaledVector(_d, 700);
      ctx.events.emit('wonders.sfx', { kind: 'groan', position: _p.clone(), size: 3000 });
    }
    if (!this.roared && left <= 14) {
      this.roared = true;
      ctx.events.emit('meteors.sfx', { kind: 'roar', position: this.proxy.position.clone(), seconds: Math.min(14, left), gain: 1.1, big: 1, radius: this.D });
    }
    if (!this.asked && left <= MF.directorAt) {
      this.asked = true;
      try {
        ctx.director?.request({ position: _anchor.clone(), kind: 'moonfall', prefer: 'side', subject: this.proxy, predictedAt: left, duration: 6, radius: this.D * MF.fireballK * 2 });
      } catch (err) {
        reportError('[moonfall] director.request failed', err);
      }
    }
    if (!this.cine && left <= 8) {
      this.setCine(true);
      this.cineUntil = -1;
    }
  }

  private emitTrail(s: number): void {
    const P = this.path;
    const step = Math.max(this.D * 0.1, 40000 / Math.max(1, this.trailN));
    const wind = GLOBAL_UNIFORMS.uWind.value;
    const wx = wind.x * 0.5, wz = wind.z * 0.5;
    let n = 0;
    while (this.lastEmitS - step > s && n < 24) {
      this.lastEmitS -= step;
      const sp = this.lastEmitS;
      P.dir(sp, _d).multiplyScalar(sp);
      const j = this.D * 0.22;
      this.puffs.emitTrail(_d.x + rr(-j, j), _d.y + rr(-j, j), _d.z + rr(-j, j), this.D * rr(0.42, 0.8), rr(16, 26), this.clock, wx, wz);
      n++;
    }
    if (n >= 24) this.lastEmitS = s; // a long frame: skip ahead instead of flooding
  }

  private tides(left: number, k: number): void {
    const { ctx } = this;
    if (!this.tidal) {
      this.tidal = true;
      this.fired.push('tides');
      try {
        this.zone = ctx.physicsSliders?.gravityZone(_anchor.clone(), MF.gravityKm * 1000, MF.gravityScale, left + 6, { dome: false, source: 'e09.moonfall', lift: false }) ?? 0;
      } catch (err) {
        reportError('[moonfall] gravity zone failed', err);
      }
      ctx.events.emit('toast', { text: '🌊 The tides go wrong: the ground shakes, loose things lift, the wind turns toward it', ms: 2600 });
    }
    if (this.clock >= this.nextStartle) {
      this.nextStartle = this.clock + 3;
      const pp = playerPose(ctx).position;
      ctx.events.emit('npcStartled', { position: pp.clone(), count: 40, scream: true, level: 0.6 + 0.6 * k });
    }
    if (this.clock >= this.nextShake) {
      this.nextShake = this.clock + 1.1;
      ctx.cameraRig.shake(0.03 + 0.2 * k, 1.3);
      if (k > 0.5) ctx.events.emit('vibrate', { pattern: [30 + Math.round(60 * k)] });
    }
  }

  // ─────────────────────────────── impact ───────────────────────────────

  private impact(): void {
    const { ctx } = this;
    const P = this.path;
    this.t = P.eta;
    this.impactClock = this.clock;
    this.frag.place(false, null);
    this.frag.crackTarget = 0.6;
    this.proxy.position.copy(_anchor);
    const D = this.D;
    const R = D * MF.fireballK;
    const g = MF.ejectaG;
    this.puffs.seedImpact(D, R, this.clock, { trail: 0, fireball: this.q(MF.fireball), surge: this.q(MF.surge), ejecta: this.q(MF.ejecta), burst: 0 }, g);
    // where are you?
    const pose = playerPose(ctx);
    _pose.position.copy(pose.position);
    _pose.forward.copy(pose.forward);
    const dx = _pose.position.x - _anchor.x, dz = _pose.position.z - _anchor.z;
    const d = Math.sqrt(dx * dx + dz * dz);
    // the brightest light in the world
    ctx.env.addFlash?.(1, 2.5, '#fff2dc');
    const W = MF.whiteout;
    const peak = d < 40000 ? 1 : clamp(1 - (d - 40000) / 140000, 0.3, 1);
    this.white.flash(peak, W[0], W[1], W[2]);
    if (d < 80000) ctx.game.slowMo(0.3, 2.4);
    ctx.events.emit('vibrate', { pattern: [200, 60, 300] });
    this.setPhase('impact');
    this.phaseUntil = this.clock + 10;
    this.aftermathEnd = this.clock + MF.winterS;
    this.cineUntil = this.clock + 10;
    // the player: inside the fireball = gone when the shock reaches you; within flipKm = thrown
    const o = this.outcome;
    o.d = d;
    o.done = false;
    if (d < R) {
      o.kind = 'kill';
      o.at = this.clock + Math.max(0.3, d / MF.shockSpeed);
    } else if (d < MF.flipKm * 1000) {
      o.kind = 'flip';
      o.at = this.clock + d / MF.shockSpeed;
    } else {
      o.kind = 'none';
      o.done = true;
    }
    // the heavy work, one step per frame
    const t0 = this.clock;
    const A = _anchor.clone();
    const add = (dtS: number, label: string, fn: () => void) => this.steps.push({ at: t0 + dtS, label, fn });
    this.steps.length = 0;
    add(0.0, 'blast', () => {
      ctx.fx.blast?.({ position: A.clone(), tier: 'nuke', radius: R, fireball: Math.min(1800, R * 0.35), impulse: 80, shock: false, source: 'moonfall' });
    });
    add(0.02, 'shock ring', () => {
      ctx.features.shockwave?.spawn({ position: A.clone(), tier: 'nuke', reach: MF.shockReach, speed: MF.shockSpeed, inner: R, strength: 1.5, source: 'moonfall' });
    });
    add(0.06, 'crater', () => this.cutCrater(A));
    add(0.1, this.water ? 'tsunami' : 'molten core', () => {
      if (this.water) {
        const ts = ctx.features.tsunami;
        const r = ts ? ts.spawn({ x: this.ax, z: this.az, A0: 160, abs: true, source: 'moonfall' }) : 'error: E04 tsunami not loaded';
        if (r.startsWith('error')) reportError('[moonfall] tsunami', r);
        ctx.fx.plume?.({ position: A.clone(), kind: 'steam', source: 'moonfall' });
      } else this.placeLava(A);
    });
    add(0.15, 'bigMoment', () => {
      ctx.events.emit('bigMoment', { position: A.clone(), score: 3, kind: 'moonfall', radius: R * 2 });
    });
    // six ground layers around the bowl (the close-up detail: fire, dust rings, lights)
    for (let k = 0; k < 6; k++) {
      add(0.2 + k * 0.09, `layer ${k + 1}`, () => {
        const a = (k / 6) * Math.PI * 2 + rr(-0.4, 0.4);
        const r = D * rr(0.35, 0.95);
        const x = A.x + Math.cos(a) * r, z = A.z + Math.sin(a) * r;
        const pos = new THREE.Vector3(x, this.ground(x, z) + 20, z);
        ctx.fx.explosionEx?.({ position: pos, radius: 70, kind: 'impact', nearSurface: this.water ? 'water' : 'ground', light: k === 0 });
      });
    }
    add(1.0, 'smoke column', () => {
      ctx.fx.plume?.({ position: A.clone(), kind: 'mushroom', height: 4500, width: 2600, life: 420, glow: 1, source: 'moonfall' });
    });
    add(4.0, 'impact winter', () => this.winter());
    // a minute of rock rain from the ejecta (F04 drops: they come FROM the crater)
    const n = this.q(MF.rain);
    this.rain.length = 0;
    for (let i = 0; i < n; i++) this.rain.push(t0 + 5 + Math.random() * MF.rainS);
    this.rain.sort((a, b) => a - b);
    this.rainI = 0;
  }

  private cutCrater(A: THREE.Vector3): void {
    const { ctx } = this;
    const D = this.D;
    const depth = D * MF.craterDepthK;
    const rim = D * MF.craterRimK;
    const T = ctx.terrain;
    let cut = false;
    if (T?.addModifier) {
      T.addModifier({ kind: 'crater', ax: this.ax, az: this.az, r: D, depth, rim, source: 'E09' });
      cut = true;
    }
    // W06 ignores modifiers inside the city / airport flat zones: is the bowl really there?
    const now = this.ground(A.x, A.z);
    const flat = cut && now > this.groundBefore - depth * 0.4;
    this.crater = { r: D, depth, rim, cut, flat };
    ctx.damage?.apply({ position: A.clone(), radius: D, impulse: 60, kind: 'crush', source: 'moonfall', falloff: 'none' });
  }

  private placeLava(A: THREE.Vector3): void {
    const c = this.crater;
    const flat = !c || !c.cut || c.flat;
    const y = this.ground(A.x, A.z);
    this.lava.place(A.x, y, A.z, this.D * MF.lavaK, this.D, flat ? 0 : this.D * MF.craterDepthK, MF.lavaCoolS);
  }

  private winter(): void {
    const { ctx } = this;
    const mt = ctx.features.meteors;
    if (mt) mt.winter(MF.winterS, 1);
    else ctx.env.pushSkyOverride?.('impactWinter', 1, 6);
  }

  /** After the impact: the player's fate, the rock rain, the sky letting go, the end of the aftermath. */
  private after(): void {
    const { ctx } = this;
    const age = this.clock - this.impactClock;
    const o = this.outcome;
    if (!o.done && this.clock >= o.at) {
      o.done = true;
      try {
        if (o.kind === 'kill') this.kill();
        else if (o.kind === 'flip') this.flip(o.d);
      } catch (err) {
        reportError('[moonfall] player outcome failed', err);
      }
    }
    if (this.rainI < this.rain.length && this.clock >= this.rain[this.rainI]) {
      this.rainI++;
      try {
        this.dropRock();
      } catch (err) {
        reportError('[moonfall] rock rain failed', err);
      }
    }
    // the sky: the fireball is the light for a few seconds, then it lets go (the impact winter takes over)
    if (this.sky) {
      const cam = ctx.engine.camera.position;
      const R = this.D * MF.fireballK;
      _d.set(_anchor.x - cam.x, _anchor.y + R * (0.4 + Math.min(1, age / 60) * 1.5) - cam.y, _anchor.z - cam.z).normalize();
      aimMoonSky(_d, MF.windMs * Math.max(0, 1 - age / 10));
      const w = age < 8 ? 1 : Math.max(0, 1 - (age - 8) / 30);
      this.setSkyW(w);
      if (w <= 0) {
        ctx.env.releaseSkyOverride?.(this.sky, 4);
        this.sky = null;
      }
    }
    if (this.phase === 'impact' && this.clock >= this.phaseUntil) {
      this.setPhase('aftermath');
      if (this.moonSrc === 'real' && MF.scar) this.scar = true;
      this.moonFadeAt = this.realClock + 25;
    }
    if (this.phase === 'aftermath' && this.clock >= this.aftermathEnd) {
      this.setPhase('idle');
      this.impactClock = -1;
    }
  }

  private kill(): void {
    const { ctx } = this;
    const mode = ctx.game.mode;
    if (mode === 'car') {
      if (ctx.vehicle.active && !ctx.vehicle.state.exploded) ctx.vehicle.explode();
    } else if (mode === 'plane') ctx.planes.explode();
    else {
      const a = ctx.control.active;
      if (a.explode) a.explode();
      else ctx.game.explodeOrReset();
    }
    this.killed = true;
    this.fired.push('you');
    const R = this.D * MF.fireballK;
    try {
      ctx.director?.cut?.(_anchor.clone(), { radius: R * 2.5, seconds: MF.cinematicS });
    } catch (err) {
      reportError('[moonfall] director.cut failed', err);
    }
    this.setCine(true);
    this.cineUntil = this.clock + MF.cinematicS;
    this.promptAt = this.realClock + MF.cinematicS;
    this.promptUntil = this.promptAt + MF.promptS;
    ctx.events.emit('toast', { text: '🌕 You were under it.', ms: 3000 });
  }

  private flip(d: number): void {
    const { ctx } = this;
    const mode = ctx.game.mode;
    const km = Math.max(0.5, d / 1000);
    const dv = clamp(MF.flipDv / km, 4, MF.flipMax);
    const pp = _pose.position;
    let ux = pp.x - _anchor.x, uz = pp.z - _anchor.z;
    const l = Math.sqrt(ux * ux + uz * uz) || 1;
    ux /= l;
    uz /= l;
    if (mode === 'car') {
      const b = ctx.vehicle.chassis;
      if (b && ctx.vehicle.active) {
        const m = b.mass();
        b.applyImpulse({ x: ux * dv * m, y: dv * 0.65 * m, z: uz * dv * m }, true);
        // a roll about the axis across the blast: the car tumbles away from it
        b.applyTorqueImpulse({ x: -uz * m * dv * 0.6, y: rr(-0.2, 0.2) * m * dv, z: ux * m * dv * 0.6 }, true);
      }
    } else if (mode === 'plane') {
      const tr = ctx.planes.currentTracked;
      const vis = ctx.planes.visual;
      if (tr && vis && d < MF.flipKm * 600) {
        // tear the joints on the side facing the impact
        vis.root.updateWorldMatrix(true, false);
        _m4.copy(vis.root.matrixWorld).invert();
        _p.copy(_anchor).applyMatrix4(_m4).normalize();
        const js = vis.joints.filter((j) => !tr.brokenJoints.has(j.id)).sort((a, b) => b.position.dot(_p) - a.position.dot(_p));
        const ids = js.slice(0, d < MF.flipKm * 300 ? 2 : 1).map((j) => j.id);
        if (ids.length) ctx.breakup.breakJoints(tr, ids, { center: _anchor.clone(), energy: 2.5, kind: 'impact' });
      }
    }
    ctx.game.slowMo(0.35, 1.4);
    ctx.events.emit('vibrate', { pattern: [120, 40, 200] });
  }

  private dropRock(): void {
    const { ctx } = this;
    const mt = ctx.features.meteors;
    if (!mt) return;
    const R = this.D * MF.fireballK;
    const pp = playerPose(ctx).position;
    const dP = Math.sqrt((pp.x - _anchor.x) ** 2 + (pp.z - _anchor.z) ** 2);
    let x: number, z: number;
    const a = Math.random() * Math.PI * 2;
    if (Math.random() < MF.rainNearShare && dP < MF.rainKm * 1000 && dP > R) {
      const r = rr(300, 3000);
      x = pp.x + Math.cos(a) * r;
      z = pp.z + Math.sin(a) * r;
    } else {
      const r = R + Math.sqrt(Math.random()) * Math.max(1000, MF.rainKm * 1000 - R);
      x = _anchor.x + Math.cos(a) * r;
      z = _anchor.z + Math.sin(a) * r;
    }
    // they come FROM the crater
    const from = ((Math.atan2(_anchor.x - x, -(_anchor.z - z)) * 180) / Math.PI + 360) % 360;
    const target = new THREE.Vector3(x, this.ground(x, z), z);
    mt.drop({ target, size: Math.random() < 0.18 ? 'big' : 'small', from, angle: rr(22, 50), eta: rr(5, 9), breakup: false, source: 'moonfall' });
  }

  // ─────────────────────────────── helpers ───────────────────────────────

  private pickMoon(cam: THREE.Vector3, lx: number, lz: number, out: THREE.Vector3): void {
    const { ctx } = this;
    const omen = ctx.features.apocalypse?.omen;
    if (omen && omen.active && omen.moonTarget > 0) {
      out.copy(omen.moonDir).normalize();
      this.moonSrc = 'omen';
      this.moonR = omen.moonR;
      this.frag.gap.set(0.42, -0.52); // E08's chunk: the lower-right cap
      return;
    }
    const U = SKY_UNIFORMS;
    this.moonR = MF.moonR;
    if (U.uMoon.value > 0.05 && U.uMoonDir.value.y > 0.1) {
      out.copy(U.uMoonDir.value).normalize();
      this.moonSrc = 'real';
      this.frag.gap.set(0.12, -0.45);
      return;
    }
    // our own moon over the target, high in the sky
    const b = Math.atan2(lx - cam.x, lz - cam.z) + rr(-0.3, 0.3);
    const el = ((MF.ownMoonEl + rr(-6, 6)) * Math.PI) / 180;
    out.set(Math.sin(b) * Math.cos(el), Math.sin(el), Math.cos(b) * Math.cos(el));
    this.moonSrc = 'own';
    this.frag.gap.set(0.12, -0.45);
  }

  private setPhase(p: MoonPhase): void {
    if (this.phase === p) return;
    this.phase = p;
    if (p !== 'idle') this.fired.push(p);
    this.ctx.events.emit('moonfall', { phase: p, eta: this.eta, position: _anchor });
  }

  private setSkyW(w: number): void {
    if (!this.sky) return;
    const v = clamp(w, 0, 1);
    if (v === this.skyW || (Math.abs(v - this.skyW) < 0.01 && v !== 0 && v !== 1)) return;
    this.skyW = v;
    const env = this.ctx.env;
    if (env.setSkyOverrideWeight) env.setSkyOverrideWeight(this.sky, v);
    else setSkyWeight(this.ctx, this.sky, v);
  }

  private setCine(on: boolean): void {
    if (this.cine === on) return;
    this.cine = on;
    try {
      this.ctx.ui.setCinematic(NAME, on);
    } catch {
      /* UI without the cinematic frame */
    }
  }

  /** The flight's live effects end (cancel / a new call / dispose). */
  private releaseFlight(fadeS: number): void {
    const { ctx } = this;
    if (this.sky) ctx.env.releaseSkyOverride?.(this.sky, fadeS);
    this.sky = null;
    this.skyW = -1;
    if (this.zone) {
      try {
        ctx.physicsSliders?.removeZone(this.zone);
      } catch {
        /* zone already gone */
      }
      this.zone = 0;
    }
    this.setCine(false);
    this.frag.place(false, null);
  }

  private clearFlight(): void {
    this.releaseFlight(2);
    this.steps.length = 0;
    this.rain.length = 0;
    this.rainI = 0;
  }

  /** God → World → Restore: the crater heals (W06 does it), the molten core and the moon's wound go. */
  restore(): void {
    this.lava.clear();
    this.crater = null;
    this.scar = false;
    if (!this.flying) {
      this.frag.moonTarget = 0;
      this.frag.crackTarget = 0;
      this.frag.chunkTarget = 0;
    }
  }

  private applyQuality(): void {
    this.trailN = this.q(MF.trail);
    this.puffs.setTrailCount(this.trailN);
  }

  /** A per-quality count (phones never above medium). */
  q(t: Record<string, number>): number {
    const qq = this.ctx.quality;
    let l: string = qq.level;
    if (qq.isMobile && l === 'high') l = 'medium';
    return Math.max(0, Math.round(t[l] ?? t.medium ?? 0));
  }

  private ground(x: number, z: number): number {
    try {
      const g = this.ctx.world.groundHeightAt(x, z);
      return Number.isFinite(g) ? g : 0;
    } catch {
      return 0;
    }
  }

  dispose(): void {
    for (const f of this.offs) f();
    this.offs.length = 0;
    this.releaseFlight(1);
    this.frag.dispose();
    this.puffs.dispose();
    this.lava.dispose();
    this.white.dispose();
    this.proxy.removeFromParent();
  }
}
