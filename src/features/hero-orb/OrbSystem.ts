import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { reportError } from '../../core/debugOverlay';
import { G, RAPIER, groups } from '../../core/Physics';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { FxKit } from '../../fx/kit';
import { CELL, RAMP } from '../../fx/textures';
import { skyGround, skySurface } from '../../missiles/ground';
import { registerSkyPreset, type SkyOverrideHandle } from '../../world/env/skyOverride';
import { phrase } from '../hero/agent';
import { breakAt, nearestPart, skyPlanes } from '../hero/planeHit';
import type { HeroActionId, HeroCameraFn, HeroPower, IHero } from '../hero/types';
import type { HeroActionKind } from '../hero-planes/types';
import { ORB } from './config';
import type { HeroOrbApi, OrbPhase } from './types';
import { DimVeil, DomeMesh, SkyOrbMesh, ThreadMesh } from './visuals';
import { OrbSea } from './Sea';
import { OrbWell } from './Well';

const TAU = Math.PI * 2;
const UP = new THREE.Vector3(0, 1, 0);
const rr = (a: number, b: number) => a + Math.random() * (b - a);
const clamp01 = (x: number) => (x < 0 ? 0 : x > 1 ? 1 : x);
const smooth = (x: number) => {
  const t = clamp01(x);
  return t * t * (3 - 2 * t);
};

/** Ki colours per form (H04's palette, a touch whiter: the orb is the sky's light). */
const ORB_COL: Record<string, readonly number[]> = {
  base: [1.0, 0.86, 0.56],
  gold: [1.0, 0.76, 0.3],
  blue: [0.5, 0.76, 1.0],
  violet: [0.8, 0.52, 1.0],
};

/**
 * W07 preset the gather pushes: the light drains out of the world (sky, sun, fog, ambient ~55 %), a violet dusk tint
 * with more stars. Registered on import (it also shows in God → Time & Weather → Sky).
 */
registerSkyPreset({
  id: 'heroOrb',
  label: '☀ Sky Orb (the light drains away)',
  mode: 'tint',
  tintStrength: 0.55,
  nightDim: 0.7,
  colors: {
    zenith: '#131a3c',
    skyMid: '#2a2c58',
    horizon: '#4d426c',
    fog: '#3a3656',
    ground: '#2a2838',
    glow: '#ffd27a',
    sunColor: '#c9b9ff',
    hemiSky: '#5a5c8e',
    hemiGround: '#3a3452',
    cloudLit: '#6c668c',
    cloudShade: '#2c2a42',
    waterDeep: '#0c1a2e',
    waterMid: '#162a40',
    waterShallow: '#22425c',
  },
  mul: { sunIntensity: 0.55, hemiIntensity: 0.6, envIntensity: 0.55, glowStrength: 0.6, stars: 1.6 },
  fogFarMul: 0.92,
});

const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _d = new THREE.Vector3();
const _e = new THREE.Vector3();
const _p = new THREE.Vector3();
const _hl = new THREE.Vector3();
const _hr = new THREE.Vector3();
const _ev = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _cp = { x: 0, y: 0, z: 0 };
const _rot = { x: 0, y: 0, z: 0, w: 1 };

/** Collider kinds an orb in flight passes through (they get swept into its orbit instead). */
const PASS = new Set(['parkedCar', 'player', 'prop', 'staticProp', 'npc', 'debris', 'wreck']);

function numAfter(args: readonly string[], key: string): number {
  const i = args.indexOf(key);
  if (i < 0 || i + 1 >= args.length) return NaN;
  return Number(args[i + 1]);
}

/**
 * H07 · SKY ORB (feature 'heroOrb', a HeroPower of H01, priority 12). Hold 4 (pad: hold SPECIAL3; phone: POWER → SKY
 * ORB, then hold FIRE): Kestrel raises both hands and the light drains out of the world (W07 sky preset, streetlights
 * stutter through F02's surge) while threads of light pour in from the ground, the sea and the clouds into a ball above
 * his palms that swells from a spark to a 100 m sun in 4 s (× the form's size: Violet 220 m); the camera dollies back
 * to keep it in frame. Release (≥ 1 s) = thrown along the crosshair, 60 → 90 m/s, gravity-free, ≤ 6 km; ALT / right
 * mouse while holding = dropped straight down. On its way it drags cars, props, people and planes into orbit (Well.ts).
 * First contact (ground, building, ship, plane, water) = the burst: F01 huge blast (D01 apply: towers fall), a dome of
 * white light 1.8 × r rising for 1.2 s, holding 0.8 s, tearing apart over 1.5 s, an F02 ring to 4 × r, a D04 crater
 * 0.6 × the dome, people thrown, trees flattened, sky planes torn apart, slow-mo and a wide shot from the hero's side.
 * The sky comes back over 2.4 s.
 */
export class OrbSystem implements FeatureSystem, HeroOrbApi {
  readonly name = 'heroOrb';
  // ── HeroOrbApi ──
  phase: OrbPhase = 'idle';
  gatherT = 0;
  charge = 0;
  radius = 0;
  readonly center = new THREE.Vector3();
  speed = 0;
  domeRadius = 0;
  blastT = -1;
  dim = 0;
  armed = false;
  readonly stats = { orbs: 0, blasts: 0, fizzles: 0, maxRadius: 0, lastDome: 0, lastReached: 0 };

  private hero: IHero | null = null;
  private removePower: (() => void) | null = null;
  private orb: SkyOrbMesh | null = null;
  private dome: DomeMesh | null = null;
  private threads: ThreadMesh | null = null;
  private veil: DimVeil | null = null;
  private readonly well: OrbWell;
  private readonly sea: OrbSea;
  private offs: (() => void)[] = [];
  /** Feature clock (game time): shaders, threads. */
  private clock = 0;
  private realClock = 0;

  // ── gather ──
  private via: 'key' | 'fire' | 'cmd' = 'key';
  private cmdHold = -1;
  private cmdDrop = false;
  private hasTarget = false;
  private readonly target = new THREE.Vector3();
  private threadAcc = 0;
  private lightT = 0;
  private surgeT = 0;
  private shakeEst = 0;
  private sizeK = 1;
  private readonly col = [1, 0.86, 0.56];
  private orbAlpha = 0;
  private skyHandle: SkyOverrideHandle | null = null;
  private veilK = 0;
  private veilTarget = 0;
  private readonly liftTo = new THREE.Vector3();

  // ── flight ──
  private readonly dir = new THREE.Vector3(0, -1, 0);
  private readonly prevC = new THREE.Vector3();
  private readonly currC = new THREE.Vector3();
  private travelled = 0;
  private flyT = 0;
  private dropping = false;
  private stepN = 0;
  private flyRadius = 0;
  private ball: RAPIER_T.Ball | null = null;
  /** The collider the last contact query touched (handles are bit-cast f64s: a flag says whether it is set). */
  private hitHandle = 0;
  private hitFound = false;
  private readonly hitGroups = groups(G.ALL, G.WORLD | G.PLANE);
  private readonly hitFn = (col: RAPIER_T.Collider): boolean => {
    if (col.isSensor()) return true;
    const k = this.ctx.physics.tagOf(col.handle)?.kind;
    if (k && PASS.has(k)) return true;
    this.hitHandle = col.handle;
    this.hitFound = true;
    return false;
  };

  // ── blast ──
  private readonly blastAt = new THREE.Vector3();
  private readonly groundAt = new THREE.Vector3();
  private blastWater = false;
  private blastAir = false;
  private blastOrbR = 0;
  private slowLeft = 0;
  private treeT = -1;
  private treeN = 0;
  private emberLeft = 0;
  private emberAcc = 0;
  private smokeAcc = 0;
  private fizzleT = -1;
  private fizzleR = 0;
  private readonly fizzleAt = new THREE.Vector3();

  // ── camera (a HeroCameraFn through the whole act: gather dolly → watching it fly → the wide blast shot) ──
  private camOn = false;
  private camT = 0;
  private camBlastT = -1;
  private readonly camPos = new THREE.Vector3();
  private readonly camFrom = new THREE.Vector3();
  private readonly camShot = new THREE.Vector3();
  private readonly camLook = new THREE.Vector3();
  private readonly camQ = new THREE.Quaternion();
  private camFov = 62;
  private readonly camFn: HeroCameraFn = (dt, out) => this.camera(dt, out);

  private readonly power: HeroPower = {
    id: 'heroOrb',
    // before H05 (10) / H06 (11): ALT and FIRE are the orb's while it gathers; after H04 (20: transformations)
    priority: 12,
    fixedUpdate: (dt) => this.heroStep(dt),
    onAction: (a, ph) => this.onAction(a, ph),
    onReset: () => this.onHeroReset(),
    onHardReset: () => this.hardReset(),
    command: (args, raw) => this.command(args, raw),
    status: (out) => this.status(out),
  };

  constructor(readonly ctx: GameContext) {
    this.well = new OrbWell(ctx);
    this.sea = new OrbSea(ctx);
  }

  // ───────────────────────────── lifecycle ─────────────────────────────
  init(): void {
    const ctx = this.ctx;
    const scene = ctx.engine.scene;
    this.orb = new SkyOrbMesh();
    this.dome = new DomeMesh();
    this.threads = new ThreadMesh(ctx.quality.isMobile ? 64 : 128);
    scene.add(this.orb.mesh, this.dome.mesh, this.threads.mesh);
    const mats: { material: THREE.Material; geometry?: THREE.BufferGeometry }[] = [
      { material: this.orb.material, geometry: this.orb.geometry },
      { material: this.dome.material, geometry: this.dome.geometry },
      { material: this.threads.material, geometry: this.threads.geometry },
    ];
    if (!ctx.env.pushSkyOverride) {
      this.veil = new DimVeil();
      scene.add(this.veil.mesh);
      mats.push({ material: this.veil.material });
    }
    try {
      warmMaterials(ctx, mats);
    } catch (err) {
      reportError('[heroOrb] warm-up failed', err);
    }
    const ev = ctx.events;
    this.offs.push(
      ev.on('originShift', ({ delta }) => this.shift(delta.x, delta.z)),
      ev.on('stateChanged', ({ to }) => {
        if (to === 'menu' || to === 'title' || to === 'garage') this.clearAll();
      }),
    );
    const h = ctx.hero;
    if (h) {
      this.hero = h;
      this.removePower = h.addPower(this.power);
    }
  }

  dispose(): void {
    for (const f of this.offs) f();
    this.offs = [];
    this.clearAll();
    const rp = this.removePower;
    this.removePower = null;
    if (rp) rp();
    this.orb?.dispose();
    this.dome?.dispose();
    this.threads?.dispose();
    this.veil?.dispose();
    this.orb = null;
    this.dome = null;
    this.threads = null;
    this.veil = null;
  }

  private shift(dx: number, dz: number): void {
    for (const v of [this.center, this.target, this.prevC, this.currC, this.blastAt, this.groundAt, this.fizzleAt, this.camPos, this.camFrom, this.camShot, this.camLook, this.liftTo]) {
      v.x -= dx;
      v.z -= dz;
    }
    this.threads?.shift(dx, dz);
    this.sea.shift(dx, dz);
  }

  // ───────────────────────────── the power: actions ─────────────────────────────
  private onAction(a: HeroActionId, phase: 'press' | 'release'): boolean {
    switch (a) {
      case 'orb':
        if (phase === 'press') this.say(this.startGather('key'));
        else if (this.phase === 'gather' && this.via === 'key') this.release(false);
        return true;
      case 'orbArm':
        if (phase !== 'press') return true;
        this.armed = !this.armed;
        this.ctx.events.emit('toast', { text: this.armed ? '☀ Sky Orb: hold FIRE to gather the light, release to throw (ALT drops it)' : '☀ Sky Orb put away', ms: 2200 });
        return true;
      case 'fire':
        if (this.phase === 'gather') {
          if (phase === 'release' && this.via === 'fire') this.release(false);
          return true;
        }
        if (this.armed && phase === 'press') {
          this.say(this.startGather('fire'));
          return true;
        }
        return false;
      case 'alt':
        if (this.phase !== 'gather') return false;
        if (phase === 'press') this.release(true);
        return true;
      case 'blast':
        // the hands are busy holding the sky
        return this.phase === 'gather';
      default:
        return false;
    }
  }

  private say(r: string): void {
    if (r.startsWith('error')) this.ctx.events.emit('toast', { text: `☀ ${r.slice(7)}`, ms: 1800 });
  }

  // ───────────────────────────── gather ─────────────────────────────
  private startGather(via: 'key' | 'fire' | 'cmd'): string {
    const hero = this.hero;
    const ctx = this.ctx;
    if (!hero?.active) return 'error: become the hero first';
    if (this.phase === 'gather') return 'gathering already';
    if (this.phase === 'fly') return 'error: one Sky Orb at a time: wait for it to land';
    if (hero.state.grabbing) return 'error: his hands are full (let go first)';
    const hb = ctx.features.heroBeams;
    if (hb && (hb.charging || hb.beamOn)) return 'error: the Nova Beam is busy';
    this.phase = 'gather';
    this.via = via;
    this.armed = false;
    this.gatherT = 0;
    this.charge = 0;
    this.radius = ORB.gather.spark;
    this.orbAlpha = 0;
    this.threadAcc = 0;
    this.lightT = 0;
    this.surgeT = 0;
    this.shakeEst = 0;
    this.fizzleT = -1;
    if (via !== 'cmd') {
      this.cmdHold = -1;
      this.cmdDrop = false;
      this.hasTarget = false;
    }
    this.sizeK = hero.effectScale?.() ?? 1;
    hero.pose?.('raiseOrb', true);
    hero.aimArms?.(null);
    hero.limit?.('heroOrb', ORB.gather.moveSpeed * hero.powerScale());
    // he hovers to hold it: off the ground a little
    if (hero.state.mode === 'ground' && hero.flyTo) {
      this.liftTo.copy(hero.state.position);
      this.liftTo.y += ORB.gather.lift;
      hero.flyTo(this.liftTo, 6, 0.8, () => this.hero?.flyTo?.(null));
    }
    // the centre starts at the palms
    this.palms(this.center);
    this.center.y += ORB.gather.spark * ORB.gather.above;
    this.dimOn();
    this.surge(0.35);
    this.startCam();
    this.stats.orbs++;
    this.emit('orb', this.center, 0);
    return 'gathering the light';
  }

  /** The point between his palms (LOCAL) → out. */
  private palms(out: THREE.Vector3): THREE.Vector3 {
    const hero = this.hero!;
    hero.handPosition(_hr, false);
    hero.handPosition(_hl, true);
    return out.copy(_hr).add(_hl).multiplyScalar(0.5);
  }

  /** Orb radius after t s of gathering (base form; × sizeK). */
  private radiusAt(t: number): number {
    const g = ORB.gather;
    if (t < g.minHold) {
      const u = clamp01(t / Math.max(0.05, g.minHold));
      return g.spark + (g.r0 - g.spark) * (1 - (1 - u) * (1 - u));
    }
    const c = clamp01((t - g.minHold) / Math.max(0.05, g.fullHold - g.minHold));
    return g.r0 + (g.r1 - g.r0) * smooth(c * 0.85 + c * c * 0.15);
  }

  /** Per hero step while gathering: time, size, the command's release. */
  private heroStep(dt: number): void {
    if (this.phase !== 'gather') return;
    const g = ORB.gather;
    this.gatherT += dt;
    this.charge = clamp01((this.gatherT - g.minHold) / Math.max(0.05, g.fullHold - g.minHold));
    this.sizeK = this.hero?.effectScale?.() ?? 1;
    this.radius = this.radiusAt(this.gatherT) * this.sizeK;
    if (this.radius > this.stats.maxRadius) this.stats.maxRadius = this.radius;
    if (this.cmdHold >= 0 && this.gatherT >= this.cmdHold) this.release(this.cmdDrop);
  }

  /** Release: thrown (or dropped); before minHold the light slips away. */
  private release(drop: boolean): void {
    if (this.phase !== 'gather') return;
    const hero = this.hero;
    hero?.limit?.('heroOrb', null);
    hero?.pose?.(null);
    if (this.gatherT < ORB.gather.minHold || !hero?.active) {
      this.fizzle();
      return;
    }
    this.throwOrb(drop);
  }

  private fizzle(): void {
    this.phase = 'idle';
    this.fizzleT = 0;
    this.fizzleR = this.radius;
    this.fizzleAt.copy(this.center);
    this.radius = 0;
    this.cmdHold = -1;
    this.hasTarget = false;
    this.dimOff(0.8);
    this.endCam();
    this.stats.fizzles++;
    const k = this.kit();
    if (k) k.flash(this.fizzleAt.x, this.fizzleAt.y, this.fizzleAt.z, 300 + 200 * this.fizzleR, 6, 20 + this.fizzleR * 3, 0, this.col[0], this.col[1], this.col[2]);
    this.emit('orbFizzle', this.fizzleAt, 0);
  }

  // T2 hook (Y12): a Sky Orb nobody holds (the clone army's finale). extHold = draw it at a LOCAL centre with radius r
  // this frame (call every frame while it grows; the sky dims); extLaunch = it flies from there along dir (unit) at the
  // drop speed and bursts like a thrown one. False = an orb is gathering / flying.
  private extT = 0;
  private extR = 0;
  private readonly extC = new THREE.Vector3();
  extHold(center: THREE.Vector3, r: number): boolean {
    if (this.phase === 'gather' || this.phase === 'fly') return false;
    if (this.extT <= 0) this.dimOn();
    this.extC.copy(center);
    this.extR = r;
    this.extT = 0.25;
    return true;
  }
  extLaunch(center: THREE.Vector3, r: number, dir: THREE.Vector3): boolean {
    if (this.phase === 'gather' || this.phase === 'fly') return false;
    this.extT = 0;
    this.dimOn();
    this.center.copy(center);
    this.radius = r;
    this.sizeK = Math.max(1, r / Math.max(1, ORB.gather.r1));
    this.charge = 1;
    this.hasTarget = false;
    this.dropping = true;
    this.dir.copy(dir).normalize();
    this.phase = 'fly';
    this.speed = ORB.throw.drop;
    this.travelled = 0;
    this.flyT = 0;
    this.stepN = 0;
    this.flyRadius = r;
    this.prevC.copy(center);
    this.currC.copy(center);
    this.well.reset();
    this.surge(1);
    this.stats.orbs++;
    if (r > this.stats.maxRadius) this.stats.maxRadius = r;
    this.emit('orbThrow', this.center, 1, 1);
    return true;
  }

  // ───────────────────────────── throw / flight ─────────────────────────────
  private throwOrb(drop: boolean): void {
    const hero = this.hero!;
    const ctx = this.ctx;
    const T = ORB.throw;
    this.dropping = drop;
    if (drop) this.dir.set(0, -1, 0);
    else {
      // the crosshair's point (or the command's target), else along the look
      let ok = false;
      if (this.hasTarget) {
        _a.copy(this.target);
        ok = true;
      } else {
        const t = hero.aimNow?.() ?? hero.target;
        if (t && t.distance > 20 && t.distance < T.range) {
          _a.copy(t.point);
          ok = true;
        }
      }
      if (!ok) {
        const s = hero.state;
        const cp = Math.cos(s.pitch);
        _d.set(Math.sin(s.yaw) * cp, Math.sin(s.pitch), Math.cos(s.yaw) * cp);
        _a.copy(ctx.engine.camera.position).addScaledVector(_d, T.range);
      }
      this.dir.subVectors(_a, this.center);
      const l = this.dir.length();
      if (l < this.radius * 0.5) {
        const s = hero.state;
        const cp = Math.cos(s.pitch);
        this.dir.set(Math.sin(s.yaw) * cp, Math.sin(s.pitch), Math.cos(s.yaw) * cp);
      } else this.dir.multiplyScalar(1 / l);
    }
    this.phase = 'fly';
    this.speed = drop ? T.drop : T.speed0;
    this.travelled = 0;
    this.flyT = 0;
    this.stepN = 0;
    this.flyRadius = this.radius;
    this.prevC.copy(this.center);
    this.currC.copy(this.center);
    this.well.reset();
    // the two-handed overhead throw
    hero.strike?.('hammer', drop ? hero.state.yaw : Math.atan2(this.dir.x, this.dir.z));
    hero.fovPunch?.(9);
    hero.shake?.(0.55);
    this.surge(1);
    this.emit('orbThrow', this.center, this.charge, drop ? 1 : 0);
  }

  /** Per fixed step (feature: it flies on after a Become): move, drag the world along, touch → burst. */
  fixedUpdate(dt: number): void {
    if (this.ctx.game.state !== 'driving') return;
    if (this.phase !== 'fly') return;
    const T = ORB.throw;
    this.flyT += dt;
    this.stepN++;
    if (!this.dropping) this.speed = Math.min(T.speed1, this.speed + T.accel * dt);
    this.prevC.copy(this.currC);
    const step = this.speed * dt;
    this.currC.addScaledVector(this.dir, step);
    this.travelled += step;
    const R = this.flyRadius;
    try {
      this.well.step(dt, this.currC, R);
    } catch (err) {
      reportError('[heroOrb] well failed', err);
    }
    if (this.contact(R)) return;
    if (this.travelled >= T.range) this.detonate(this.currC, false, 'air');
  }

  /** First contact: analytic ground / sea, colliders (buildings, ships, terrain near you), sky planes. */
  private contact(R: number): boolean {
    const ctx = this.ctx;
    const c = this.currC;
    // the ground / the sea under the centre (every step), a ring at 0.6 R (every 3rd)
    const g0 = skyGround(ctx, c.x, c.z);
    const s0 = skySurface(ctx, c.x, c.z);
    if (c.y - R <= s0) {
      _p.set(c.x, s0, c.z);
      this.detonate(_p, s0 > g0 + 0.3, 'ground');
      return true;
    }
    if (this.stepN % 3 === 0) {
      const a0 = this.stepN * 0.7;
      const rr6 = R * 0.6;
      for (let i = 0; i < 4; i++) {
        const a = a0 + (i * TAU) / 4;
        const x = c.x + Math.cos(a) * rr6, z = c.z + Math.sin(a) * rr6;
        const s = skySurface(ctx, x, z);
        if (s >= c.y - R * 0.8) {
          const g = skyGround(ctx, x, z);
          _p.set(x, s, z);
          this.detonate(_p, s > g + 0.3, 'ground');
          return true;
        }
      }
    }
    // colliders: every 2nd step
    if (this.stepN % 2 === 0) {
      const world = ctx.physics.world;
      if (world) {
        if (!this.ball) this.ball = new RAPIER.Ball(R);
        else this.ball.radius = R;
        _cp.x = c.x;
        _cp.y = c.y;
        _cp.z = c.z;
        this.hitFound = false;
        try {
          world.intersectionsWithShape(_cp, _rot, this.ball, this.hitFn, undefined, this.hitGroups);
        } catch (err) {
          reportError('[heroOrb] contact query failed', err);
        }
        if (this.hitFound) {
          const h = this.hitHandle;
          // the point of that collider nearest to the centre
          let hit = false;
          try {
            const pr = world.projectPoint(_cp, false, undefined, this.hitGroups, undefined, undefined, (col) => col.handle === h);
            if (pr) {
              _p.set(pr.point.x, pr.point.y, pr.point.z);
              hit = true;
            }
          } catch {
            /* fall back to the leading point */
          }
          if (!hit) _p.copy(c).addScaledVector(this.dir, R * 0.9);
          const tag = ctx.physics.tagOf(h);
          const water = tag?.kind === 'water';
          this.detonate(_p, water, tag?.kind ?? 'solid');
          return true;
        }
      }
    }
    // sky planes: every 4th step
    if (this.stepN % 4 === 0) {
      const reach = R + 25;
      for (const p of skyPlanes(ctx)) {
        if (p.gone) continue;
        if (p.pos.distanceToSquared(c) > reach * reach) continue;
        _p.copy(p.pos);
        this.detonate(_p, false, 'plane');
        return true;
      }
    }
    return false;
  }

  // ───────────────────────────── the burst ─────────────────────────────
  private detonate(at: THREE.Vector3, water: boolean, what: string): void {
    const ctx = this.ctx;
    const B = ORB.blast;
    const R = this.flyRadius > 0 ? this.flyRadius : this.radius;
    let D = B.domeK * R;
    if (ctx.quality.isMobile) D = Math.min(D, B.mobileDomeMax);
    const ring = B.ringK * R;
    this.blastAt.copy(at);
    const g = skySurface(ctx, at.x, at.z);
    const air = at.y - g > 0.35 * D;
    this.groundAt.set(at.x, air ? at.y : g, at.z);
    this.blastWater = water;
    this.blastAir = air;
    this.blastOrbR = R;
    this.domeRadius = D;
    this.phase = 'blast';
    this.blastT = 0;
    this.radius = 0;
    this.speed = 0;
    this.center.copy(at);
    this.stats.blasts++;
    this.stats.lastDome = D;
    const hero = this.hero;
    // 1. F01: D01 first (towers fall, cars die), the `blast` + legacy `explosion` events, the boom, shake, haze, white-out
    let reached = 0;
    try {
      const fx = ctx.fx;
      if (fx.blast) {
        const h = fx.blast({
          position: at, tier: 'huge', radius: D, fireball: Math.max(25, Math.min(90, D * 0.3)), impulse: B.impulse,
          shock: false, source: 'hero.orb', sourceRef: hero ?? undefined, style: 'auto',
        });
        reached = h.reached;
      } else {
        reached = ctx.damage?.apply({ position: at, radius: D, impulse: B.impulse, kind: 'explosion', source: 'hero.orb', sourceRef: hero ?? undefined, legacyEvent: true }) ?? 0;
      }
    } catch (err) {
      reportError('[heroOrb] blast failed', err);
    }
    this.stats.lastReached = reached;
    // 2. F02: the ring to 4 r
    try {
      ctx.features.shockwave?.spawn({ position: this.groundAt, tier: 'huge', reach: ring, strength: 1, inner: D * 0.8, source: 'hero.orb', airOnly: air });
    } catch (err) {
      reportError('[heroOrb] ring failed', err);
    }
    // 3. D04: the bowl where the block was
    if (!air && !water) {
      try {
        _p.set(at.x, g, at.z);
        ctx.craters?.add({ position: _p, radius: B.craterK * D, kind: 'crater', fire: true, source: 'hero.orb', heat: 0.75 });
      } catch (err) {
        reportError('[heroOrb] crater failed', err);
      }
    }
    // 4. people: the C03 bodies in the ring, the crowd inside the dome
    try {
      ctx.ragdolls?.impulseAt(at, ring, B.ragSpeed, B.ragUp);
      ctx.npcs.ragdollBlast?.(this.groundAt, D, B.ragSpeed);
    } catch (err) {
      reportError('[heroOrb] people failed', err);
    }
    // 5. trees: the dome now, the ring as it rolls out (0.45 s / 0.9 s game time)
    this.treeT = 0;
    this.treeN = 0;
    this.blastTrees(D);
    // 6. sky planes within planeR are torn apart
    try {
      const r2 = B.planeR * B.planeR;
      for (const p of skyPlanes(ctx)) {
        if (p.gone) continue;
        if (p.pos.distanceToSquared(at) > r2) continue;
        _e.copy(p.pos);
        breakAt(ctx, { tracked: p.tracked, sky: p }, _e, nearestPart(p.visual, at), 40, 4e7, { middle: true });
      }
    } catch (err) {
      reportError('[heroOrb] planes failed', err);
    }
    // 7. the sky comes back
    this.dimOff(ORB.dim.fadeOut);
    this.surge(0);
    // 8. cinema: slow-mo + the wide shot
    ctx.game.holdTimeScale('heroOrb', B.slow);
    this.slowLeft = B.slowS;
    this.blastCam();
    // 9. the aftermath: embers rising from the bowl for 20 s (+ smoke off the rim)
    this.emberLeft = air ? 0 : ORB.after.embers;
    this.emberAcc = 0;
    this.smokeAcc = 0;
    // 10. the sea: a ring curtain + crests rolling out, ships in the ring heeled over / capsized
    try {
      // skySurface = the sea level over water: the ring curtain stands on it
      this.sea.start(this.groundAt, g, water && !air, D, ring, this.kit());
    } catch (err) {
      reportError('[heroOrb] sea failed', err);
    }
    // 11. a volcano's throat: E01 blows the mountain (paroxysm), far beyond what the D01 hit alone wakes
    if (!water) this.volcano(at);
    // 12. the aftermath sky: a hole punched in the cloud deck over the bowl, closing over a minute
    try {
      const off = ctx.origin.offset;
      ctx.env.cloudHole?.(at.x + off.x, at.z + off.z, ORB.after.cloudHoleK * D, ORB.after.cloudHole);
    } catch (err) {
      reportError('[heroOrb] cloud hole failed', err);
    }
    ctx.events.emit('orbBlast', { position: at, radius: D, ring, orb: R, water, air });
    this.emit('orbBlast', at, 1, water ? 1 : 0, D);
    ctx.events.emit('toast', { text: `☀ Sky Orb: ${Math.round(D)} m dome${what === 'plane' ? ' (it hit a plane)' : air ? ' (air burst)' : water ? ' on the water' : ''}`, ms: 2200 });
  }

  private blastTrees(r: number): void {
    try {
      this.ctx.terrain?.blastTrees?.(this.groundAt, r);
    } catch (err) {
      reportError('[heroOrb] trees failed', err);
    }
  }

  // ───────────────────────────── per frame ─────────────────────────────
  update(dt: number, alpha: number): void {
    const orb = this.orb;
    const dome = this.dome;
    const threads = this.threads;
    if (!orb || !dome || !threads) return;
    const ctx = this.ctx;
    const realDt = ctx.engine.realDt;
    this.clock += dt;
    this.realClock += realDt;
    const hero = this.hero;
    const form = hero?.state.form ?? 'base';
    const fc = ORB_COL[form] ?? ORB_COL.base;
    // the colour eases (a form change mid-gather)
    const ck = 1 - Math.exp(-realDt * 4);
    for (let i = 0; i < 3; i++) this.col[i] += (fc[i] - this.col[i]) * ck;
    const oct = ctx.quality.level === 'low' ? 1 : ctx.quality.level === 'medium' ? 2 : 3;
    // slow-mo is real time
    if (this.slowLeft > 0) {
      this.slowLeft -= realDt;
      if (this.slowLeft <= 0) ctx.game.holdTimeScale('heroOrb', null);
    }
    this.dimFrame(realDt);
    if (this.phase === 'gather') {
      if (!hero?.active) {
        // Become away / menu while gathering: the light slips away
        this.release(false);
      } else this.gatherFrame(dt, realDt, oct);
    }
    if (this.phase === 'fly') this.flyFrame(dt, alpha, oct);
    else if (this.phase !== 'gather' && this.fizzleT < 0) orb.hide();
    // T2 hook (Y12): the clone army's orb, held by nobody
    if (this.extT > 0 && this.phase !== 'fly' && this.phase !== 'gather') {
      this.extT -= realDt;
      orb.set(this.extC, this.extR, this.col, 1, 0.7, this.clock, oct, 0, ORB.glow);
      if (this.extT <= 0) {
        orb.hide();
        this.dimOff(0.8);
      }
    }
    if (this.fizzleT >= 0) this.fizzleFrame(dt, oct);
    // threads: live while gathering, the last ones finish their way in
    const tVis = this.phase === 'gather' || (this.phase === 'fly' && this.flyT < ORB.threads.life1 + 0.2);
    threads.frame(this.center, this.clock, this.col, ORB.threads.tail, ORB.threads.glow, tVis);
    if (this.phase === 'blast' || this.blastT >= 0) this.blastFrame(dt, realDt, oct);
    else dome.hide();
    if (this.emberLeft > 0) this.embers(dt);
    this.sea.update(dt, this.kit());
  }

  private gatherFrame(dt: number, realDt: number, oct: number): void {
    const hero = this.hero!;
    const g = ORB.gather;
    const R = this.radius;
    // re-assert the pose (H04's transformation may have taken it)
    const hf = this.ctx.features.heroForms;
    if (!hf || hf.phase === 'idle') hero.pose?.('raiseOrb', true);
    // a command's target keeps the look (and the crosshair) on it
    if (this.hasTarget) hero.look?.(this.target);
    // the centre rides above the palms (smoothed: the hands bob)
    this.palms(_a);
    _a.y += R * g.above;
    const k = 1 - Math.exp(-realDt * 12);
    this.center.lerp(_a, k);
    this.orbAlpha = Math.min(1, this.orbAlpha + realDt / 0.2);
    const inside = this.camInside(R);
    this.orb!.set(this.center, R, this.col, this.orbAlpha, this.charge, this.clock, oct, inside, ORB.glow);
    // the threads pour in
    const T = ORB.threads;
    const rate = this.ctx.quality.isMobile || this.ctx.quality.level === 'low' ? T.mobileRate : T.rate;
    this.threadAcc += dt * rate * (0.55 + 0.45 * Math.min(1, this.gatherT / g.minHold));
    let n = 0;
    while (this.threadAcc >= 1 && n < 6) {
      this.threadAcc -= 1;
      n++;
      this.spawnThread(R);
    }
    if (this.threadAcc > 3) this.threadAcc = 0;
    // its light on the world (a pooled flash, re-lit 5× a second)
    this.lightT -= dt;
    if (this.lightT <= 0) {
      this.lightT = 0.2;
      const kk = this.kit();
      kk?.flash(this.center.x, this.center.y, this.center.z, 800 + 30000 * this.charge * this.sizeK, 3, 40 + R * 3, 0, this.col[0], this.col[1], this.col[2]);
    }
    // the streetlights stutter harder as it grows
    this.surgeT -= realDt;
    if (this.surgeT <= 0) {
      this.surgeT = 1;
      this.surge(0.35 + 0.65 * this.charge);
    }
    // the hum shakes the lens
    this.holdShake(realDt, g.shake0 + (g.shake1 - g.shake0) * this.charge);
  }

  /** One thread of light from the ground, the sea or the clouds, curving into the orb. */
  private spawnThread(R: number): void {
    const th = this.threads!;
    const T = ORB.threads;
    const c = this.center;
    const ctx = this.ctx;
    const size = Math.min(2.4, Math.max(0.45, R / Math.max(1, ORB.gather.r1)));
    const d = (T.dist0 + Math.random() * (T.dist1 - T.dist0)) * size + R;
    const a = Math.random() * TAU;
    const roll = Math.random();
    let sx: number, sy: number, sz: number;
    if (roll < 0.5) {
      // from the ground (or the sea)
      sx = c.x + Math.cos(a) * d;
      sz = c.z + Math.sin(a) * d;
      sy = skySurface(ctx, sx, sz) + 0.5;
    } else if (roll < 0.78) {
      // from the clouds
      sx = c.x + Math.cos(a) * d * 0.7;
      sz = c.z + Math.sin(a) * d * 0.7;
      sy = c.y + (150 + Math.random() * 300) * size;
    } else {
      // from the horizon
      sx = c.x + Math.cos(a) * d;
      sz = c.z + Math.sin(a) * d;
      sy = c.y + (Math.random() - 0.5) * 160 * size;
    }
    // curve: sideways off the chord, ground threads arc up first
    const lx = c.x - sx, ly = c.y - sy, lz = c.z - sz;
    const L = Math.sqrt(lx * lx + ly * ly + lz * lz) || 1;
    _e.set(-lz, 0, lx);
    if (_e.lengthSq() < 1e-6) _e.set(1, 0, 0);
    _e.normalize().multiplyScalar((Math.random() - 0.5) * 0.8 * L);
    const up = roll < 0.5 ? (0.15 + Math.random() * 0.25) * L : (Math.random() - 0.5) * 0.2 * L;
    const life = T.life0 + Math.random() * (T.life1 - T.life0);
    const w = Math.max(T.minWidth, T.width * R) * (0.7 + 0.6 * Math.random());
    th.add(sx, sy, sz, _e.x, _e.y + up, _e.z, this.clock, life, w, 0.7 + 0.6 * Math.random());
  }

  private flyFrame(dt: number, alpha: number, oct: number): void {
    const R = this.flyRadius;
    const a = Math.min(1, Math.max(0, alpha));
    this.center.lerpVectors(this.prevC, this.currC, a);
    const inside = this.camInside(R);
    this.orb!.set(this.center, R, this.col, 1, 1, this.clock, oct, inside, ORB.glow * (1 + 0.15 * Math.sin(this.clock * 9)));
    this.lightT -= dt;
    if (this.lightT <= 0) {
      this.lightT = 0.2;
      this.kit()?.flash(this.center.x, this.center.y, this.center.z, 1500 + 30000 * this.sizeK, 3, 60 + R * 3, 0, this.col[0], this.col[1], this.col[2]);
    }
  }

  private fizzleFrame(dt: number, oct: number): void {
    this.fizzleT += dt;
    const u = this.fizzleT / 0.35;
    if (u >= 1) {
      this.fizzleT = -1;
      this.orb?.hide();
      return;
    }
    const r = this.fizzleR * (1 - u * u);
    this.orb?.set(this.fizzleAt, r, this.col, 1 - u, 0, this.clock, oct, 0, ORB.glow * (1 + 2 * u));
  }

  private blastFrame(dt: number, realDt: number, oct: number): void {
    const B = ORB.blast;
    const dome = this.dome!;
    this.blastT += dt;
    const t = this.blastT;
    const D = this.domeRadius;
    const rise = Math.max(0.05, B.rise);
    const hold = rise + B.hold;
    const end = hold + B.fade;
    let r: number;
    let I: number;
    let er = 0;
    if (t < rise) {
      const u = t / rise;
      r = D * (0.12 + 0.88 * (1 - Math.pow(1 - u, 3)));
      // a blinding first beat, settling to a white glare
      I = 3.2 + 5 * Math.exp(-t * 9);
    } else if (t < hold) {
      r = D * (1 + 0.03 * ((t - rise) / Math.max(0.05, B.hold)));
      I = 3.2 - 0.6 * ((t - rise) / Math.max(0.05, B.hold));
    } else {
      const u = clamp01((t - hold) / Math.max(0.05, B.fade));
      r = D * (1.03 + 0.06 * u);
      I = 2.6 * (1 - u * u);
      er = u * 1.1;
    }
    if (t >= end) {
      dome.hide();
      if (this.phase === 'blast') this.phase = 'idle';
      this.blastT = -1;
      return;
    }
    dome.set(this.blastAt, r, this.col, I, er, this.clock, oct, B.glow);
    // the ring flattens trees as it rolls out
    if (this.treeT >= 0) {
      this.treeT += dt;
      if (this.treeN === 0 && this.treeT > 0.45) {
        this.treeN = 1;
        this.blastTrees(this.blastOrbR * 2.5);
      } else if (this.treeN === 1 && this.treeT > 0.9) {
        this.treeN = 2;
        this.treeT = -1;
        this.blastTrees(this.blastOrbR * ORB.blast.ringK);
      }
    }
    void realDt;
  }

  /** The aftermath: glowing embers drifting up from the bowl like snow falling upward. */
  private embers(dt: number): void {
    this.emberLeft -= dt;
    const k = this.kit();
    if (!k) return;
    const life = ORB.after.embers;
    const fade = clamp01(this.emberLeft / (life * 0.35));
    this.emberAcc += dt * ORB.after.emberRate * k.q * (0.35 + 0.65 * fade);
    const D = this.domeRadius;
    const rc = ORB.blast.craterK * D;
    const s = k.s;
    let n = 0;
    while (this.emberAcc >= 1 && n < 8) {
      this.emberAcc -= 1;
      n++;
      const a = Math.random() * TAU;
      const r = Math.sqrt(Math.random()) * rc;
      s.reset();
      s.x = this.groundAt.x + Math.cos(a) * r;
      s.y = this.groundAt.y + rr(0.5, 4);
      s.z = this.groundAt.z + Math.sin(a) * r;
      s.vx = rr(-1, 1);
      s.vy = rr(2.5, 7);
      s.vz = rr(-1, 1);
      s.ay = rr(0.6, 1.6);
      s.drag = 0.15;
      s.turb = 0.8;
      s.life = rr(4, 7.5);
      const sz = rr(0.35, 0.9) * (0.6 + D / 220);
      s.size0 = sz;
      s.size1 = sz * 0.4;
      s.cell = CELL.SPARK;
      s.ramp = RAMP.EMBER;
      s.heat = 1.3;
      s.tint(1, 0.62 + 0.25 * this.col[1], 0.32 + 0.3 * this.col[2], 1);
      k.glow.emit(s, k.time);
    }
    // smoke curling off the bowl's rim (a few big slow puffs)
    this.smokeAcc += dt * ORB.after.smokeRate * k.q * fade;
    let m = 0;
    while (this.smokeAcc >= 1 && m < 2) {
      this.smokeAcc -= 1;
      m++;
      const a = Math.random() * TAU;
      const r = rc * rr(0.55, 1.05);
      s.reset();
      s.x = this.groundAt.x + Math.cos(a) * r;
      s.z = this.groundAt.z + Math.sin(a) * r;
      s.y = this.groundAt.y + rr(1, 6);
      s.vx = k.wind.x * 0.4 + rr(-1, 1);
      s.vy = rr(3, 6);
      s.vz = k.wind.z * 0.4 + rr(-1, 1);
      s.ay = 0.4;
      s.drag = 0.25;
      s.turb = 0.6;
      s.life = rr(7, 11);
      const sz = rr(6, 11) * (0.5 + D / 300);
      s.size0 = sz * 0.5;
      s.size1 = sz * 2.4;
      s.rot = rr(0, TAU);
      s.spin = rr(-0.15, 0.15);
      s.cell = Math.random() < 0.5 ? CELL.SMOKE_A : CELL.SMOKE_B;
      s.ramp = RAMP.SMOKE_DARK;
      k.main.emit(s, k.time);
    }
  }

  /** A burst in (or just over) a volcano's crater: E01 blows the summit off (paroxysm; it escalates a running one). */
  private volcano(at: THREE.Vector3): void {
    const er = this.ctx.features.eruption;
    if (!er) return;
    try {
      const off = this.ctx.origin.offset;
      const ax = at.x + off.x, az = at.z + off.z;
      const V = ORB.volcano;
      for (const rec of er.volcanoes(ax, az, 3000)) {
        const dx = rec.ax - ax, dz = rec.az - az;
        if (dx * dx + dz * dz > (rec.craterR * V.craterK) ** 2 || at.y > rec.rimY + V.rimUp) continue;
        const r = er.erupt(rec.id, 'paroxysm', 0.8);
        if (!r.startsWith('error')) this.ctx.events.emit('toast', { text: `☀ The orb went down ${rec.name}'s throat: PAROXYSM`, ms: 2800 });
        return;
      }
    } catch (err) {
      reportError('[heroOrb] volcano failed', err);
    }
  }

  // ───────────────────────────── sky dim ─────────────────────────────
  private dimOn(): void {
    const env = this.ctx.env;
    if (!this.skyHandle && env.pushSkyOverride) {
      try {
        this.skyHandle = env.pushSkyOverride('heroOrb', ORB.dim.weight, ORB.dim.fadeIn);
      } catch (err) {
        reportError('[heroOrb] sky dim failed', err);
      }
    }
    this.veilTarget = this.skyHandle ? 0 : 1;
  }

  private dimOff(fadeS: number): void {
    const h = this.skyHandle;
    this.skyHandle = null;
    if (h) {
      try {
        this.ctx.env.releaseSkyOverride?.(h, fadeS);
      } catch (err) {
        reportError('[heroOrb] sky restore failed', err);
      }
    }
    this.veilTarget = 0;
  }

  private dimFrame(realDt: number): void {
    const on = this.skyHandle !== null || this.veilTarget > 0;
    const tau = on ? ORB.dim.fadeIn / 3 : ORB.dim.fadeOut / 3;
    this.dim += ((on ? 1 : 0) - this.dim) * (1 - Math.exp(-realDt / Math.max(0.05, tau)));
    if (!on && this.dim < 0.002) this.dim = 0;
    if (this.veil) {
      this.veilK += (this.veilTarget - this.veilK) * (1 - Math.exp(-realDt / Math.max(0.05, tau)));
      this.veil.set(this.veilK * ORB.dim.quad);
    }
  }

  /** F02's surge (streetlights sag + stutter) + the `powerSurge` event for other owners (headlights, signs). */
  private surge(k: number): void {
    const ctx = this.ctx;
    const r = ORB.dim.surgeR * Math.max(1, this.sizeK);
    const secs = k > 0 ? 1.6 : 0;
    try {
      ctx.features.shockwave?.surge?.(this.center.x, this.center.z, k > 0 ? r : 0, secs, k);
    } catch (err) {
      reportError('[heroOrb] surge failed', err);
    }
    if (k > 0) ctx.events.emit('powerSurge', { position: this.center, radius: r, strength: k, seconds: secs, source: 'hero.orb' });
  }

  // ───────────────────────────── camera ─────────────────────────────
  private startCam(): void {
    const hero = this.hero;
    if (!hero?.active) return;
    this.camOn = true;
    this.camT = 0;
    this.camBlastT = -1;
    const cam = this.ctx.engine.camera;
    this.camPos.copy(cam.position);
    this.camQ.copy(cam.quaternion);
    this.camFov = 62;
    hero.cameraOverride(this.camFn);
  }

  private endCam(): void {
    this.camOn = false;
  }

  /** The blast shot: 2.5 × the dome radius out on the hero's side, looking at the dome. */
  private blastCam(): void {
    const hero = this.hero;
    if (!hero?.active) return;
    const B = ORB.blast;
    const D = this.domeRadius;
    hero.centerOf?.(_a) ?? _a.copy(hero.state.position);
    _d.set(_a.x - this.blastAt.x, 0, _a.z - this.blastAt.z);
    if (_d.lengthSq() < 4) {
      // he is right above it: from behind the current view
      const cam = this.ctx.engine.camera;
      cam.getWorldDirection(_d);
      _d.y = 0;
      _d.multiplyScalar(-1);
      if (_d.lengthSq() < 1e-4) _d.set(0, 0, 1);
    }
    _d.normalize();
    const shot = this.camShot.copy(this.groundAt).addScaledVector(_d, B.camDist * D);
    shot.y = this.groundAt.y + B.camUp * D;
    const g = skyGround(this.ctx, shot.x, shot.z);
    if (shot.y < g + 25) shot.y = g + 25;
    // (re)install: another power's cinematic may have taken the camera since the gather
    const cam = this.ctx.engine.camera;
    this.camOn = true;
    this.camPos.copy(cam.position);
    this.camQ.copy(cam.quaternion);
    this.camFov = cam instanceof THREE.PerspectiveCamera ? cam.fov : 62;
    hero.cameraOverride(this.camFn);
    this.camFrom.copy(this.camPos);
    this.camBlastT = 0;
  }

  /** Is the camera inside the orb (0..1 over the last 10 % of the radius)? */
  private camInside(R: number): number {
    const d = this.ctx.engine.camera.position.distanceTo(this.center);
    return clamp01((R * 1.05 - d) / Math.max(1, R * 0.1));
  }

  /** The act's camera: the gather dolly, watching it fly, the wide blast shot. false = back to the hero's own. */
  private camera(dt: number, out: { position: THREE.Vector3; quaternion: THREE.Quaternion; fov: number }): boolean {
    const hero = this.hero;
    if (!this.camOn || !hero?.active) {
      this.camOn = false;
      return false;
    }
    this.camT += dt;
    const inp = this.ctx.input.state;
    const look = Math.abs(inp.lookX) + Math.abs(inp.lookY);
    if (this.camBlastT >= 0) {
      // the wide shot (real time)
      this.camBlastT += dt;
      const B = ORB.blast;
      if (this.camBlastT > B.camHold || (this.camBlastT > 1.2 && look > 6)) {
        this.camOn = false;
        return false;
      }
      const u = smooth(this.camBlastT / 0.8);
      this.camPos.lerpVectors(this.camFrom, this.camShot, u);
      this.camLook.set(this.blastAt.x, this.groundAt.y + this.domeRadius * 0.32, this.blastAt.z);
      _m.lookAt(this.camPos, this.camLook, UP);
      _q.setFromRotationMatrix(_m);
      this.camQ.slerp(_q, 1 - Math.exp(-dt * 6));
      this.camFov += (55 - this.camFov) * (1 - Math.exp(-dt * 3));
    } else if (this.phase === 'gather') {
      const s = hero.state;
      const R = this.radius;
      const G = ORB.gather;
      hero.centerOf?.(_a) ?? _a.copy(s.position);
      if (this.hasTarget) {
        // a command's target: the cinematic side shot (Kestrel small under his sun, the city it will hit below)
        _d.set(_a.x - this.target.x, 0, _a.z - this.target.z);
        if (_d.lengthSq() < 1) _d.set(0, 0, 1);
        _d.normalize().applyAxisAngle(UP, 0.6);
        const dist = 30 + 1.9 * R;
        _b.copy(_a).addScaledVector(_d, dist);
        _b.y = _a.y + 0.35 * R + 10;
        const g = skyGround(this.ctx, _b.x, _b.z);
        if (_b.y < g + 3) _b.y = g + 3;
        this.camPos.lerp(_b, 1 - Math.exp(-dt * 3));
        this.camLook.set(_a.x, _a.y + 0.75 * R, _a.z);
        _m.lookAt(this.camPos, this.camLook, UP);
        _q.setFromRotationMatrix(_m);
        this.camQ.slerp(_q, 1 - Math.exp(-dt * 5));
      } else {
        // dolly back along the look as it swells: the crosshair stays the aim
        const cp = Math.cos(s.pitch);
        _d.set(Math.sin(s.yaw) * cp, Math.sin(s.pitch), Math.cos(s.yaw) * cp);
        const back = Math.min(G.camBackMax, 8 + G.camBack * R);
        _b.copy(_a).addScaledVector(_d, -back);
        _b.y += 1.4 + 0.04 * back;
        const g = skyGround(this.ctx, _b.x, _b.z);
        if (_b.y < g + 3) _b.y = g + 3;
        this.camPos.lerp(_b, 1 - Math.exp(-dt * 5));
        _m.lookAt(this.camPos, _e.copy(this.camPos).add(_d), UP);
        this.camQ.setFromRotationMatrix(_m);
      }
      this.camFov += (62 + 6 * this.charge - this.camFov) * (1 - Math.exp(-dt * 3));
    } else if (this.phase === 'fly') {
      // stay, watch it go (follow when it gets far); the player's look takes the camera back
      if (look > 6 && this.flyT > 0.6) {
        this.camOn = false;
        return false;
      }
      const R = this.flyRadius;
      const far = 2.8 * R + 220;
      const d = this.camPos.distanceTo(this.center);
      if (d > far) this.camPos.lerp(this.center, (d - far) / d);
      this.camLook.copy(this.center);
      _m.lookAt(this.camPos, this.camLook, UP);
      _q.setFromRotationMatrix(_m);
      this.camQ.slerp(_q, 1 - Math.exp(-dt * 3.5));
      this.camFov += (58 - this.camFov) * (1 - Math.exp(-dt * 2));
    } else {
      this.camOn = false;
      return false;
    }
    out.position.copy(this.camPos);
    out.quaternion.copy(this.camQ);
    out.fov = this.camFov;
    return true;
  }

  /** Keep the hero camera's trauma near `level` (it decays ~1.2/s; only top it up). */
  private holdShake(realDt: number, level: number): void {
    this.shakeEst = Math.max(0, this.shakeEst - 1.2 * realDt);
    const add = level - this.shakeEst;
    if (add > 0.002) {
      this.hero?.shake?.(add);
      this.shakeEst += add;
    }
  }

  // ───────────────────────────── reset ─────────────────────────────
  /** R / Become away: a gathering orb slips away (a thrown one flies on). */
  private onHeroReset(): void {
    if (this.phase === 'gather') {
      this.hero?.limit?.('heroOrb', null);
      this.hero?.pose?.(null);
      this.fizzle();
    }
    this.armed = false;
    this.camOn = false;
  }

  /** R itself: the thrown orb goes too, the sky comes back at once. */
  private hardReset(): void {
    this.clearAll();
  }

  /** Everything gone, the sky restored instantly. */
  private clearAll(): void {
    const ctx = this.ctx;
    if (this.phase === 'gather') {
      this.hero?.limit?.('heroOrb', null);
      this.hero?.pose?.(null);
    }
    this.phase = 'idle';
    this.radius = 0;
    this.speed = 0;
    this.gatherT = 0;
    this.charge = 0;
    this.blastT = -1;
    this.fizzleT = -1;
    this.emberLeft = 0;
    this.treeT = -1;
    this.cmdHold = -1;
    this.hasTarget = false;
    this.armed = false;
    this.camOn = false;
    this.dimOff(0.05);
    this.dim = 0;
    this.veilK = 0;
    this.veil?.set(0);
    if (this.slowLeft > 0) {
      this.slowLeft = 0;
      ctx.game.holdTimeScale('heroOrb', null);
    }
    try {
      ctx.features.shockwave?.surge?.(0, 0, 0, 0, 0);
    } catch {
      /* feature off */
    }
    this.orb?.hide();
    this.dome?.hide();
    this.threads?.clear();
    this.sea.stop();
  }

  private kit(): FxKit | null {
    const k = (this.ctx.fx as unknown as { particleKit?: FxKit | null }).particleKit;
    return k && k.s && k.main && k.glow ? k : null;
  }

  private emit(kind: HeroActionKind, at: THREE.Vector3, power: number, n?: number, size?: number): void {
    _ev.copy(at);
    this.ctx.events.emit('heroAction', { kind, position: _ev, power, n, size });
  }

  // ───────────────────────────── video maker ─────────────────────────────
  private command(args: string[], _raw: string): string | null {
    if (args[0] !== 'orb') return null;
    const hero = this.hero;
    if (!hero) return null;
    if (!hero.active) return 'error: become the hero first';
    const sub = args[1];
    if (sub === 'cancel') {
      if (this.phase !== 'gather') return 'no orb gathering';
      hero.limit?.('heroOrb', null);
      hero.pose?.(null);
      this.fizzle();
      return 'the light slips away';
    }
    const drop = sub === 'drop';
    if (drop && this.phase === 'gather') {
      this.release(true);
      return (this.phase as OrbPhase) === 'fly' ? `dropped a ${Math.round(this.flyRadius)} m orb straight down` : 'the orb was too small: it fizzled';
    }
    const ch = numAfter(args, 'charge');
    const hold = Number.isFinite(ch) ? Math.min(8, Math.max(ORB.gather.minHold + 0.05, ch)) : ORB.gather.fullHold;
    let name = '';
    this.hasTarget = false;
    const ai = args.indexOf('at');
    if (ai >= 0 && !drop) {
      const words = phrase(args, ai + 1);
      const nm = hero.lookWords?.(words, this.target) ?? null;
      if (!nm) return `error: nothing to aim at called "${words.join(' ')}"`;
      this.hasTarget = true;
      name = ` at ${nm}`;
    }
    this.cmdHold = hold;
    this.cmdDrop = drop;
    const r = this.startGather('cmd');
    if (r.startsWith('error')) {
      this.cmdHold = -1;
      this.hasTarget = false;
      return r;
    }
    const R = Math.round(this.radiusAt(hold) * (hero.effectScale?.() ?? 1));
    return `Sky Orb: gathering ${hold.toFixed(1)} s → ${R} m orb, then ${drop ? 'dropped straight down' : `thrown${name || ' at the crosshair'}`}`;
  }

  private status(out: Record<string, unknown>): void {
    out.orb = this.phase === 'gather' || this.phase === 'fly' ? Math.round(this.phase === 'fly' ? this.flyRadius : this.radius) : null;
    out.orbPhase = this.phase;
    if (this.phase === 'gather') out.orbCharge = Math.round(this.charge * 100) / 100;
    if (this.stats.blasts) out.orbLastDome = Math.round(this.stats.lastDome);
  }

  /** gca.json().features.heroOrb. */
  agentState(): Record<string, unknown> {
    const off = this.ctx.origin.offset;
    return {
      phase: this.phase,
      radius: Math.round((this.phase === 'fly' ? this.flyRadius : this.radius) * 10) / 10,
      gatherT: Math.round(this.gatherT * 10) / 10,
      charge: Math.round(this.charge * 100) / 100,
      speed: Math.round(this.speed),
      travelled: Math.round(this.travelled),
      center: this.phase === 'idle' ? null : [Math.round(this.center.x + off.x), Math.round(this.center.y), Math.round(this.center.z + off.z)],
      dome: Math.round(this.domeRadius),
      blastT: Math.round(this.blastT * 10) / 10,
      dim: Math.round(this.dim * 100) / 100,
      armed: this.armed,
      well: { bodies: this.well.bodies, people: this.well.people, planes: this.well.planes },
      shipsRolled: this.sea.rolled,
      ...this.stats,
      maxRadius: Math.round(this.stats.maxRadius),
      lastDome: Math.round(this.stats.lastDome),
    };
  }
}
