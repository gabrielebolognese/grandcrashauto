import * as THREE from 'three';
import { CONFIG } from '../config';
import { GLOBAL_UNIFORMS } from '../core/uniforms';
import { reportError } from '../core/debugOverlay';
import type { SurfaceMaterial } from '../core/Physics';
import type { FireHandle, GameContext, IFx, TrailHandle } from '../game/contracts';
import { ParticlePool, Spawn, createParticleMaterial, type FxSharedUniforms } from './ParticlePool';
import { SkidMarks } from './SkidMarks';
import { LightPool } from './LightPool';
import './fxApi';
import { CpuEmitter, EmKind, FireEmitter } from './Emitters';
import { spawnExplosion, type ExplosionOpts, type StreamerSink } from './Explosion';
import { VehicleFx } from './VehicleFx';
import { FallbackBlast } from './FallbackBlast';
import * as W from './WorldFx';
import { CELL, RAMP, createAtlas, createRamps } from './textures';
import { type FxKit, count, pick, randDir, rnd, rndS } from './kit';
import { BlastKit, type BlastHost, type SurfaceOut } from './blast/Blast';
import { FireballMesh } from './blast/FireballMesh';
import { BLAST } from './blast/config';
import type { BlastHandle, BlastOpts } from './blast/types';
import { WaterImpacts } from './water/impact';
import { mostlyLand, onStructure, wasStructure } from './water/standing';
import { FarPlumes, type PlumeInfo, type PlumeOpts } from './FarPlumes';
import { PaintLayer } from './paint/PaintLayer';
import { AeroFx } from './AeroFx';
import { GpuDebris, type DebrisOpts } from './GpuDebris';
import { Ribbons, type RibbonApi } from './Ribbons';
import { defineFeatureConfig } from '../game/features';

/** Z06 fill-rate guard (CONFIG.features.fillguard, live in ?debug). */
const FILL_GUARD = defineFeatureConfig('fillguard', {
  /** Phones: billboards fade between these distances (m) from the lens. */
  phoneNear: [2, 8] as [number, number],
  /** Phones: a camera billboard is never taller than this share of the viewport height. */
  phoneMaxScreen: 0.35,
  /** Low quality: smoke / dust (main pool) sizes × this. */
  lowSmoke: 0.8,
});
import type { WaterClass, WaterImpactOpts, WaterRingOpts } from './water/types';

/**
 * Effects system (spec §6, §10; SPEC-PART2 §12; SPEC-PART3 §6–8). Owner: fx.
 *  - 3 GPU particle pools (decals / main / glow) + 1 ground-ribbon buffer (skids, gouges) = at most 4 draw calls,
 *    0 when idle. Simulation is closed-form in the vertex shader (zero CPU per live particle, zero allocations).
 *  - Pooled point lights created once at init (intensity 0 when unused) for flashes, fires and burning slicks.
 *  - Floating origin: the fx root is a top-level scene child shifted by core; buffers store root-space positions,
 *    so live particles/decals/skids move with the world; cached emitter positions are shifted on 'originShift'.
 *  - clearAll() is instant and free: the fx clock jumps and a shared uniform kills everything born before.
 */

interface Flash {
  active: boolean;
  x: number;
  y: number;
  z: number;
  t0: number;
  peak: number;
  decay: number;
  dist: number;
  r: number;
  g: number;
  b: number;
}

type Level = 'low' | 'medium' | 'high';
type ExKind = 'car' | 'engine' | 'plane' | 'secondary' | 'impact';

const UP = new THREE.Vector3(0, 1, 0);
const ZERO = new THREE.Vector3();
const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _n = new THREE.Vector3();
const _d = new THREE.Vector3();
const _c = new THREE.Color();
const _m4 = new THREE.Matrix4();

const DEAD_BLAST: BlastHandle = { id: 0, tier: 'small', radius: 0, fireball: 0, style: 'default', reached: 0 };

export class Fx implements IFx, FxKit, StreamerSink, BlastHost {
  readonly name = 'fx';
  time = 0;
  dt = 0;
  q = 1;
  gravity = -14;
  readonly wind = new THREE.Vector3();
  readonly s = new Spawn();
  main!: ParticlePool;
  glow!: ParticlePool;
  decals!: ParticlePool;

  private skid!: SkidMarks;
  private lights!: LightPool;
  private vfx!: VehicleFx;
  private u!: FxSharedUniforms;
  private readonly root = new THREE.Group();
  private materials: THREE.Material[] = [];
  private textures: THREE.Texture[] = [];
  private fires: FireEmitter[] = [];
  private emitters: CpuEmitter[] = [];
  private flashes: Flash[] = [];
  private scrapeAcc = 0;
  private sheetAcc = { v: 0 };
  private autoTarget: THREE.Object3D | null = null;
  private autoT = -1;
  private offs: (() => void)[] = [];
  private ambientKey = '';
  private colorCache = new Map<string, THREE.Color>();
  private level: Level = 'medium';
  /** Recent explosionEx calls (x, z, time, radius) — dedupes a generic 'explosion' event fired for the same blast. */
  private recent = new Float32Array(4 * 6);
  private recentHead = 0;
  private lastExRadius = -1;
  /** GPU particle path usable (init ok + shaders linked). Otherwise explosions use the fallback blast. */
  private ok = false;
  private fallback: FallbackBlast | null = null;
  private checkFrames = 6;
  /** F01 cinematic explosion kit (fx.blast). */
  private kit: BlastKit | null = null;
  /** F09 water impacts (classes, curtains, dome, fish, ring waves). */
  private water: WaterImpacts | null = null;
  /** F10 far plumes (smoke columns on the horizon). */
  private far: FarPlumes | null = null;
  /** F15 contrails, smoke trails, vortices, vapour cones, boom rings (driven by src/features/aerofx). */
  private aeroFx: AeroFx | null = null;
  /** T8-N05 paint layer (splats). */
  private paintLayer: PaintLayer | null = null;
  /** Z06 GPU mesh fragments (null = off / failed). */
  gpuDebris: GpuDebris | null = null;
  /** Z06 shared ribbon trails (null = off / failed). */
  ribbons: Ribbons | null = null;
  private static readonly NO_RIBBON: RibbonApi = { open: () => -1, push() {}, close() {} };

  constructor(private ctx: GameContext) {}

  // ─────────────────────────────── lifecycle ───────────────────────────────
  init(): void {
    const { ctx } = this;
    this.root.name = 'fx';
    ctx.engine.scene.add(this.root);
    this.level = (ctx.quality.level as Level) ?? 'medium';
    try {
      this.lights = new LightPool(ctx.engine.scene, CONFIG.fx.lights[this.level] ?? 1);
    } catch (err) {
      reportError('[fx] light pool init failed', err);
    }
    try {
      this.fallback = new FallbackBlast(this.root);
    } catch (err) {
      reportError('[fx] fallback blast init failed', err);
    }
    for (let i = 0; i < 10; i++) this.flashes.push({ active: false, x: 0, y: 0, z: 0, t0: 0, peak: 0, decay: 1, dist: 10, r: 1, g: 0.8, b: 0.6 });
    this.recent.fill(-1e9);
    try {
      this.initParticles();
      this.ok = true;
    } catch (err) {
      // Loud in ?debug, graceful otherwise: explosions still show the fallback fireball + flash.
      reportError('[fx] particle system init failed - using fallback blasts', err);
      this.ok = false;
    }
    let fireballs: FireballMesh | null = null;
    if (this.ok) {
      try {
        fireballs = new FireballMesh(this.u, this.root);
        this.root.add(fireballs.mesh);
        fireballs.warmup(4);
      } catch (err) {
        reportError('[fx] shader fireball init failed', err);
        fireballs = null;
      }
    }
    this.kit = new BlastKit(ctx, this, fireballs);
    this.root.add(this.kit.whiteout.mesh);
    if (this.ok) {
      try {
        this.water = new WaterImpacts(ctx, { kit: this, waterYAt: (p) => this.waterY(p) }, this.root);
        this.water.rings.warmup(4);
      } catch (err) {
        reportError('[fx] water impacts init failed', err);
        this.water = null;
      }
    }

    try {
      this.far = new FarPlumes(ctx, this);
      this.far.init();
    } catch (err) {
      reportError('[fx] far plumes init failed', err);
      this.far = null;
    }
    try {
      this.paintLayer = new PaintLayer(ctx);
      this.paintLayer.init();
    } catch (err) {
      reportError('[fx] paint layer init failed', err);
      this.paintLayer = null;
    }
    try {
      this.aeroFx = new AeroFx(ctx);
      this.aeroFx.init();
    } catch (err) {
      reportError('[fx] aero fx init failed', err);
      this.aeroFx = null;
    }

    const ev = ctx.events;
    this.offs.push(
      ev.on('explosion', (e) => this.onExplosion(e.position, e.radius)),
      ev.on('impact', (e) => this.onImpact(e.position, e.normal, e.strength, e.material)),
      ev.on('scrape', (e) => this.onScrape(e.position, e.intensity)),
      ev.on('glassBreak', (e) => this.glassShards(e.position, e.shattered ? 34 : 10)),
      ev.on('propHit', (e) => this.onPropHit(e.position, e.kind, e.speed)),
      ev.on('partDetached', (e) => this.onPartDetached(e.position)),
      ev.on('npcHit', (e) => this.dust(e.position, Math.min(0.6, e.speed / 25))),
      ev.on('parkedCarHit', (e) => {
        if (e.speed > 7) this.sparks(e.position, UP, Math.min(1, e.speed / 25));
      }),
      ev.on('qualityChanged', () => this.onQuality()),
      ev.on('originShift', (e) => this.onOriginShift(e.delta.x, e.delta.z)),
      ev.on('turbo', (e) => {
        if (e.on && this.ok) this.vfx.pop(this, 1);
      }),
      ev.on('stunt', (e) => {
        if (!this.ok) return;
        if (e.kind === 'cleanLanding') this.vfx.landing(this, false, (p, n, k, i) => this.sparks(p, n, k, i));
        else if (e.kind === 'crashLanding') this.vfx.landing(this, true, (p, n, k, i) => this.sparks(p, n, k, i));
      }),
      // plane hooks with no dedicated IFx member
      ev.on('touchdown', (e) => this.onTouchdown(e.position, e.verticalSpeed, e.hard)),
      ev.on('gearCollapse', (e) => this.sparks(e.position, UP, 1.2)),
      ev.on('planeBreak', (e) => this.sparks(e.position, UP, 0.6 + e.intensity, e.velocity)),
      ev.on('engineExplode', (e) => this.onPlaneBlast(e.position, e.velocity, e.radius, 'engine')),
      ev.on('planeExplosion', (e) => this.onPlaneBlast(e.position, e.velocity, e.radius, e.kind === 'secondary' ? 'secondary' : 'plane')),
    );
  }

  private initParticles(): void {
    const { ctx } = this;
    const atlas = createAtlas();
    const ramps = createRamps();
    this.textures.push(atlas, ramps);
    this.u = {
      uFxTime: { value: 0 },
      uClear: { value: -1 },
      uCut: { value: new THREE.Vector2(0, 0) },
      uKill: { value: [new THREE.Vector4(), new THREE.Vector4(), new THREE.Vector4(), new THREE.Vector4()] }, // T2 hook (T2-N13-b)
      uKillT: { value: new THREE.Vector4(-1e9, -1e9, -1e9, -1e9) },
      uRamp: { value: ramps },
      uAtlas: { value: atlas },
      uNearFade: { value: new THREE.Vector2(0.25, 1.4) },
      uMinSize: { value: 0.002 },
      uMaxSize: { value: 1e6 },
      uSunView: { value: new THREE.Vector3(0, 1, 0) },
      uSunColor: GLOBAL_UNIFORMS.uSunColor,
      uAmbient: { value: new THREE.Color(CONFIG.fx.ambient) },
      uDim: { value: 1 },
    };
    const mat = createParticleMaterial(this.u);
    const decalMat = createParticleMaterial(this.u, true);
    this.materials.push(mat, decalMat);
    const caps = this.caps();
    this.decals = new ParticlePool('decals', CONFIG.fx.decalCap, decalMat, 1, this.root);
    this.main = new ParticlePool('main', caps.main, mat, 10, this.root);
    this.glow = new ParticlePool('glow', caps.glow, mat, 11, this.root);
    this.skid = new SkidMarks(CONFIG.fx.skidCap[this.level] ?? 2000, this.u, this.root);
    this.root.add(this.decals.mesh, this.skid.mesh, this.main.mesh, this.glow.mesh);
    this.vfx = new VehicleFx(ctx, this.skid);
    // Z06: GPU fragments + ribbons (own try: a failure here must not take the billboard pools down)
    try {
      this.gpuDebris = new GpuDebris(this.u, this.root, this.debrisCap(), (x, z) => this.ground(x, z));
      this.gpuDebris.warmup(4);
      const q = this.ctx.quality; // T1 hook (Z10): fewer fragments per burst under load, all of them in a big near blast
      this.gpuDebris.share = () => (q.governor.step < 0 && !q.governor.spectacle ? q.share('debrisChunks') : 1);
    } catch (err) {
      reportError('[fx] gpu debris init failed', err);
      this.gpuDebris = null;
    }
    try {
      this.ribbons = new Ribbons(this.u, this.root, this.trailCap());
      this.ribbons.warmup(4);
    } catch (err) {
      reportError('[fx] ribbons init failed', err);
      this.ribbons = null;
    }
    for (let i = 0; i < CONFIG.fx.fire.maxFires; i++) this.fires.push(new FireEmitter());
    for (let i = 0; i < 64; i++) this.emitters.push(new CpuEmitter());
    // Draw every fx mesh for a few frames (no live particles) so programs/buffers exist before the first explosion.
    for (const p of [this.main, this.glow, this.decals]) p.warmup(4);
    this.skid.warmup(4);
    try {
      ctx.engine.renderer.compile(this.root, ctx.engine.camera, ctx.engine.scene);
      ctx.engine.renderer.initTexture(atlas);
      ctx.engine.renderer.initTexture(ramps);
    } catch (err) {
      console.warn('[fx] precompile failed', err);
    }
  }

  /** GameSystem warm-up (behind the loading bar): upload textures, compile programs, draw the empty pools once. */
  warmup(): void {
    this.kit?.warmup();
    if (!this.ok || !this.main) return;
    const r = this.ctx.engine.renderer;
    try {
      for (const t of this.textures) r.initTexture(t);
      r.compile(this.root, this.ctx.engine.camera, this.ctx.engine.scene);
    } catch (err) {
      console.warn('[fx] warmup failed', err);
    }
    for (const p of [this.main, this.glow, this.decals]) p.warmup(4);
    this.skid.warmup(4);
    this.gpuDebris?.warmup(4);
    this.ribbons?.warmup(4);
    this.kit?.fireballs?.warmup(4);
    this.water?.rings.warmup(4);
    this.checkFrames = 6;
  }

  /** After the warm-up frames: if a particle shader failed to compile/link on this device, switch to the fallback. */
  private checkPrograms(): void {
    const r = this.ctx.engine.renderer;
    const fbm = this.kit?.fireballs?.mat;
    if (fbm) {
      const prog = (r.properties.get(fbm) as { currentProgram?: { diagnostics?: { runnable: boolean } } }).currentProgram;
      if (prog?.diagnostics && prog.diagnostics.runnable === false) {
        reportError('[fx] shader fireball failed on this device - particle fireballs only', new Error(fbm.name));
        this.kit?.disableFireballs();
      }
    }
    const fbs = this.kit?.fireballs;
    if (fbs?.inner) {
      const prog = (r.properties.get(fbs.innerMat) as { currentProgram?: { diagnostics?: { runnable: boolean } } }).currentProgram;
      if (prog?.diagnostics && prog.diagnostics.runnable === false) {
        reportError('[fx] fireball engulf pass failed on this device - shells only', new Error(fbs.innerMat.name));
        fbs.disableInside();
      }
    }
    // Z06: a failed fragment / ribbon program only turns that system off
    const runnable = (m: THREE.Material) => {
      const prog = (r.properties.get(m) as { currentProgram?: { diagnostics?: { runnable: boolean } } }).currentProgram;
      return !(prog?.diagnostics && prog.diagnostics.runnable === false);
    };
    if (this.gpuDebris && !this.gpuDebris.materials.every(runnable)) {
      reportError('[fx] gpu debris shader failed on this device - fragments off', new Error('fx-debris'));
      this.gpuDebris.dispose();
      this.gpuDebris = null;
    }
    if (this.ribbons && !runnable(this.ribbons.material)) {
      reportError('[fx] ribbon shader failed on this device - ribbons off', new Error('fx-ribbons'));
      this.ribbons.dispose();
      this.ribbons = null;
    }
    const mats: THREE.Material[] = [...this.materials, this.skid.mesh.material as THREE.Material];
    for (const m of mats) {
      const prog = (r.properties.get(m) as { currentProgram?: { diagnostics?: { runnable: boolean } } }).currentProgram;
      if (prog?.diagnostics && prog.diagnostics.runnable === false) {
        reportError('[fx] particle shader failed on this device - using fallback blasts', new Error(m.name));
        this.ok = false;
        return;
      }
    }
  }

  private caps(): { main: number; glow: number } {
    const total = CONFIG.fx.caps[this.level] ?? 8000;
    const g = CONFIG.fx.glowShare;
    return { main: Math.round(total * (1 - g)), glow: Math.round(total * g) };
  }

  /** Z06 caps: quality.current.debrisChunks / trails (phones already scaled by Z07's mobile tier). */
  private debrisCap(): number {
    return Math.max(256, this.ctx.quality.base?.debrisChunks ?? 5000);
  }

  private trailCap(): number {
    return Math.max(8, this.ctx.quality.base?.trails ?? 96);
  }

  private onQuality(): void {
    this.kit?.onQuality();
    this.water?.onQuality();
    if (!this.ok || !this.main) return;
    // T1 hook (Z10): buffers follow the ungoverned caps (a resize drops live fragments and trails mid-flight); the
    // governor's steps limit what is emitted / opened instead
    this.gpuDebris?.resize(this.debrisCap());
    this.ribbons?.resize(this.trailCap());
    if (this.ribbons) this.ribbons.limit = Math.max(4, Math.round(this.trailCap() * this.ctx.quality.share('trails')));
    const lvl = this.ctx.quality.level as Level;
    if (lvl === this.level) return;
    this.level = lvl;
    const caps = this.caps();
    this.main.resize(caps.main);
    this.glow.resize(caps.glow);
  }

  private onOriginShift(dx: number, dz: number): void {
    for (const f of this.flashes) {
      f.x -= dx;
      f.z -= dz;
    }
    this.kit?.shift(dx, dz);
    this.lights?.shift(dx, dz);
    this.aeroFx?.shift(dx, dz);
    if (!this.ok) return;
    // Pools/decals/skids live in the root's space (core already shifted the root); cached scene-space state:
    for (const f of this.fires) if (f.active) f.shift(dx, dz);
    for (const e of this.emitters) if (e.kind !== EmKind.None) e.shift(dx, dz);
    for (let i = 0; i < 6; i++) {
      this.recent[i * 4] -= dx;
      this.recent[i * 4 + 1] -= dz;
    }
    this.skid.shift(dx, dz);
    this.vfx.shift(dx, dz);
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    this.fallback?.dispose();
    this.lights?.dispose();
    this.kit?.dispose();
    this.kit = null;
    this.water?.dispose();
    this.water = null;
    this.far?.dispose();
    this.far = null;
    this.aeroFx?.dispose();
    this.aeroFx = null;
    this.paintLayer?.dispose();
    this.paintLayer = null;
    this.gpuDebris?.dispose();
    this.gpuDebris = null;
    this.ribbons?.dispose();
    this.ribbons = null;
    this.root.removeFromParent();
    if (!this.main) return;
    this.main.dispose();
    this.glow.dispose();
    this.decals.dispose();
    this.skid.dispose();
    for (const m of this.materials) m.dispose();
    for (const t of this.textures) t.dispose();
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  update(dt: number): void {
    this.fallback?.update(dt);
    try {
      this.far?.update(dt);
    } catch (err) {
      reportError('[fx] far plumes failed', err);
    }
    try {
      this.aeroFx?.update(dt);
    } catch (err) {
      reportError('[fx] aero fx failed', err);
    }
    try {
      this.paintLayer?.update(dt);
    } catch (err) {
      reportError('[fx] paint layer failed', err);
    }
    if (!this.ok) {
      this.time += dt;
      this.kit?.update();
      if (this.lights) this.updateLights();
      return;
    }
    if (this.checkFrames > 0 && --this.checkFrames === 0) this.checkPrograms();
    const cfg = CONFIG.fx;
    this.q = this.ctx.quality.current?.particleScale ?? 1;
    this.gravity = CONFIG.physics.gravity;
    const w = this.ctx.env?.wind ?? GLOBAL_UNIFORMS.uWind.value;
    this.wind.copy(w).multiplyScalar(cfg.windScale);
    this.wind.y = 0;
    this.dt = dt;
    this.time += dt;
    this.kit?.update();
    const u = this.u;
    u.uFxTime.value = this.rwClock ?? this.time;
    // Z06 fill-rate guard on phones: near-camera fade 2–8 m, billboards ≤ 35 % of the viewport height, smoke × 0.8 on Low
    const phone = this.ctx.quality.isMobile === true;
    const fg = FILL_GUARD;
    if (phone) u.uNearFade.value.set(Math.max(cfg.nearFade[0], fg.phoneNear[0]), Math.max(cfg.nearFade[1], fg.phoneNear[1]));
    else u.uNearFade.value.set(cfg.nearFade[0], cfg.nearFade[1]);
    this.main.sizeK = this.level === 'low' ? fg.lowSmoke : 1;
    u.uDim.value = 1 + (cfg.nightDim - 1) * GLOBAL_UNIFORMS.uNight.value;
    const cam = this.ctx.engine.camera;
    const vh = Math.max(240, this.ctx.engine.renderer.domElement.height || 720);
    u.uMinSize.value = (cfg.minPixels * 2 * Math.tan(((cam.fov || 60) * Math.PI) / 360)) / vh;
    u.uMaxSize.value = phone ? fg.phoneMaxScreen * 2 * Math.tan(((cam.fov || 60) * Math.PI) / 360) : 1e6;
    u.uSunView.value.copy(GLOBAL_UNIFORMS.uSunDir.value).transformDirection(cam.matrixWorldInverse);
    if (this.ambientKey !== cfg.ambient) {
      this.ambientKey = cfg.ambient;
      u.uAmbient.value.set(cfg.ambient);
    }

    // auto wreck fire (unless the vehicle module attached its own)
    if (this.autoT >= 0) {
      this.autoT -= dt;
      if (this.autoT < 0) {
        const v = this.ctx.vehicle;
        const t = this.autoTarget;
        this.autoTarget = null;
        if (t && v.active && v.state.exploded && v.object === t && !this.fires.some((f) => f.active && f.target === t)) {
          const o = cfg.fire.autoOffset;
          this.startFire(t, _v.set(o[0], o[1], o[2]), 1, 1, 1, true);
        }
      }
    }

    try {
      this.vfx.update(this, dt);
    } catch (err) {
      reportError('[fx] vehicle fx failed', err);
    }
    const cut = this.rpClock;
    for (const l of this.fireLog) if (l.died === Infinity && (!l.em.active || l.em.gen !== l.gen)) l.died = this.time;
    if (cut === null) {
      for (const f of this.fires) if (f.active) f.update(this, dt);
    } else this.replayFires(cut, dt);
    for (const e of this.emitters) if (e.kind !== EmKind.None && (cut === null || e.born <= cut)) e.update(this, dt);
    this.updateLights();

    const weather = this.ctx.env?.weather;
    this.decals.update(this.time);
    this.main.update(this.time);
    this.glow.update(this.time);
    this.water?.update();
    this.skid.update(this.time, weather ? weather.wetness : GLOBAL_UNIFORMS.uWetness.value);
    // Z06 (after every emitter pushed this frame): uploads of the written ranges only
    this.gpuDebris?.update(this.time, this.gravity, 1 - 0.85 * GLOBAL_UNIFORMS.uNight.value);
    this.ribbons?.update(this.time, this.wind, ((cam.fov || 60) * Math.PI) / 180, vh);
  }

  private updateLights(): void {
    const L = this.lights;
    L.begin();
    for (const f of this.flashes) {
      if (!f.active) continue;
      const age = this.time - f.t0;
      if (age < 0) continue;
      const e = Math.exp(-f.decay * age);
      const I = f.peak * e * (age < 0.12 ? 0.85 + 0.15 * Math.sin(age * 95) : 1);
      if (I < 0.5) {
        f.active = false;
        continue;
      }
      // warm flashes cool from white-yellow to orange as they decay
      const warm = f.b < f.g;
      L.request(f.x, f.y, f.z, I, f.r, warm ? f.g * (0.75 + 0.25 * e) : f.g, warm ? f.b * (0.55 + 0.45 * e) : f.b, f.dist);
    }
    const cut = this.rpClock;
    for (const f of this.fires) {
      if (!f.active || (cut !== null && f.born > cut)) continue;
      const I = f.glow(this.time);
      L.request(f.cur.x, f.cur.y + 0.8 * f.size, f.cur.z, I, 1, 0.5, 0.18, 16 * f.size);
    }
    if (cut !== null)
      for (const g of this.ghosts) {
        if (!g.active) continue;
        L.request(g.cur.x, g.cur.y + 0.8 * g.size, g.cur.z, g.glow(this.time), 1, 0.5, 0.18, 16 * g.size);
      }
    for (const e of this.emitters) {
      if (e.kind !== EmKind.FuelFire || (cut !== null && e.born > cut)) continue;
      const I = e.glow(this.time);
      if (I <= 0) continue;
      e.patchPos(_v2);
      L.request(_v2.x, _v2.y + 1 + e.scale * 0.15, _v2.z, I, 1, 0.5, 0.18, 10 + e.scale * 4);
    }
    L.end(CONFIG.fx.lightBorrow ?? 1);
  }

  borrowLight(x: number, y: number, z: number, intensity: number, r: number, g: number, b: number, distance: number): boolean {
    const L = this.lights;
    if (!L) return false;
    L.borrow(x, y, z, intensity, r, g, b, distance);
    return L.lent > 0;
  }

  // ─────────────────────────────── FxKit / StreamerSink ───────────────────────────────
  ground(x: number, z: number): number {
    try {
      const h = this.ctx.world.groundHeightAt(x, z);
      return Number.isFinite(h) ? h : 0;
    } catch {
      return 0;
    }
  }

  private waterY(p?: THREE.Vector3): number {
    // T3 hook (O01): water at any height (mountain lakes, rivers) — the level under the effect
    if (p) {
      try {
        const w = this.ctx.terrain?.waterAt?.(p.x, p.z);
        if (w !== null && w !== undefined) return w;
      } catch {
        /* terrain not ready */
      }
    }
    return CONFIG.world.waterLevel ?? 0;
  }

  flash(x: number, y: number, z: number, peak: number, decay: number, distance: number, delay = 0, r = 1, g = 0.82, b = 0.6): void {
    let slot = this.flashes.find((f) => !f.active);
    if (!slot) {
      slot = this.flashes[0];
      for (const f of this.flashes) if (f.peak * Math.exp(-f.decay * (this.time - f.t0)) < slot.peak * Math.exp(-slot.decay * (this.time - slot.t0))) slot = f;
    }
    slot.active = true;
    slot.x = x;
    slot.y = y;
    slot.z = z;
    slot.t0 = this.time + delay;
    slot.peak = peak;
    slot.decay = decay;
    slot.dist = distance;
    slot.r = r;
    slot.g = g;
    slot.b = b;
  }

  private freeEmitter(): CpuEmitter | null {
    for (const e of this.emitters)
      if (e.kind === EmKind.None) {
        e.born = this.time;
        return e;
      }
    return null;
  }

  addStreamer(x: number, y: number, z: number, vx: number, vy: number, vz: number, life: number, scale: number, floor: number): void {
    const e = this.freeEmitter();
    if (!e) return;
    e.kind = EmKind.Streamer;
    e.x = x;
    e.y = y;
    e.z = z;
    e.vx = vx;
    e.vy = vy;
    e.vz = vz;
    e.age = 0;
    e.life = life;
    e.scale = scale;
    e.floor = floor;
    e.acc = 0;
    // Z06: one smoke ribbon per streamer (dark, widening, drifting up on the heat)
    e.rib = this.ribbons ? this.ribbons.open({ width: 0.45 * Math.max(0.6, scale), color: '#4a4440', life: 2.2 + 1.2 * Math.sqrt(scale), kind: 'smoke', alpha: 0.7 }) : -1;
    if (e.rib >= 0) this.ribbons?.push(e.rib, x, y, z);
  }

  addColumn(x: number, y: number, z: number, scale: number, seconds: number): void {
    const e = this.freeEmitter();
    if (!e) return;
    e.kind = EmKind.Column;
    e.x = x;
    e.y = y;
    e.z = z;
    e.vx = e.vy = e.vz = 0;
    e.age = 0;
    e.life = seconds;
    e.scale = scale;
    e.acc = 0;
  }

  private color(css: string): THREE.Color {
    let c = this.colorCache.get(css);
    if (!c) {
      c = new THREE.Color(css);
      this.colorCache.set(css, c);
    }
    return c;
  }

  // ─────────────────────────────── explosions ───────────────────────────────
  /** Was a blast already spawned here within `window` s (within `dist` m)? */
  private recentHit(x: number, z: number, window: number, dist: number): boolean {
    for (let i = 0; i < 6; i++) {
      const o = i * 4;
      if (this.time - this.recent[o + 2] < window && (x - this.recent[o]) ** 2 + (z - this.recent[o + 1]) ** 2 < Math.max(dist, this.recent[o + 3]) ** 2) return true;
    }
    return false;
  }

  /** Plane systems may call explosionEx directly AND emit the event (or only one of them): spawn exactly once. */
  private onPlaneBlast(pos: THREE.Vector3, vel: THREE.Vector3, radius: number, kind: ExKind): void {
    if (this.recentHit(pos.x, pos.z, 0.12, Math.max(2, radius * 0.5))) return;
    this.explosionEx({ position: pos, velocity: vel, radius, kind });
  }

  private onExplosion(pos: THREE.Vector3, radius: number): void {
    // A system that already called explosionEx for this blast may also emit the generic event (props/npcs react).
    if (this.recentHit(pos.x, pos.z, 0.3, 10)) return;
    const cfg = CONFIG.fx.explosion;
    const scale = Math.min(3, Math.max(0.4, Math.sqrt(Math.max(0, radius) / cfg.refRadius)));
    const v = this.ctx.vehicle;
    let vel: THREE.Vector3 | undefined;
    if (v?.active && v.state.position.distanceToSquared(pos) < 16) {
      vel = v.state.velocity;
      // auto wreck fire (cancelled if the vehicle attaches its own fire to the car)
      if (CONFIG.fx.fire.autoWreckFire && v.object) {
        this.autoTarget = v.object;
        this.autoT = CONFIG.fx.fire.autoDelay;
      }
    }
    this.explode(pos, vel ?? ZERO, cfg.fireballRadius * scale, 'car', undefined, true);
    this.kit?.decorate(pos, vel ?? ZERO, cfg.fireballRadius * scale);
  }

  explosion(pos: THREE.Vector3, scale: number): void {
    this.explosionEx({ position: pos, radius: CONFIG.fx.explosion.fireballRadius * Math.max(0.1, scale), kind: 'car' });
  }

  explosionEx(o: { position: THREE.Vector3; velocity?: THREE.Vector3; radius: number; kind?: ExKind; nearSurface?: 'ground' | 'water' | null; light?: boolean }): void {
    if (this.recentHit(o.position.x, o.position.z, 0.12, Math.max(2, o.radius * 0.5)) && this.lastExRadius === o.radius) return;
    this.lastExRadius = o.radius;
    const r = this.recentHead * 4;
    this.recent[r] = o.position.x;
    this.recent[r + 1] = o.position.z;
    this.recent[r + 2] = this.time;
    this.recent[r + 3] = o.radius * 0.5;
    this.recentHead = (this.recentHead + 1) % 6;
    this.explode(o.position, o.velocity ?? ZERO, o.radius, o.kind ?? 'plane', o.nearSurface, o.light ?? true);
    const k = o.kind ?? 'plane';
    if (k === 'plane' || k === 'car') this.kit?.decorate(o.position, o.velocity ?? ZERO, o.radius);
  }

  // ─────────────────────────────── F01 · cinematic blasts ───────────────────────────────
  /** F01: a tiered, layered explosion (see src/fx/blast/types.ts for the D01 contract). */
  blast(o: BlastOpts): BlastHandle {
    return this.kit ? this.kit.blast(o) : DEAD_BLAST;
  }

  /** The F01 kit (feature folder: commands, state). */
  /** F10: a far plume (LOCAL base). */
  plume(o: PlumeOpts): number {
    return this.far?.add(o) ?? 0;
  }

  clearPlumes(): number {
    return this.far?.clear() ?? 0;
  }

  get plumes(): readonly PlumeInfo[] {
    return this.far?.plumes() ?? [];
  }

  get farPlumes(): FarPlumes | null {
    return this.far;
  }

  /** T8-N05: the paint layer. */
  get paint(): PaintLayer | null {
    return this.paintLayer;
  }

  /** F15: contrails / smoke trails / vortices / vapour cones / boom rings (null if it failed to start). */
  get aero(): AeroFx | null {
    return this.aeroFx;
  }

  get blastKit(): BlastKit | null {
    return this.kit;
  }

  get fxOk(): boolean {
    return this.ok;
  }

  /** F02 (and other fx features): the particle kit (pools, scratch spawn, clock), null when the GPU path failed. */
  get particleKit(): FxKit | null {
    return this.ok && this.main ? this : null;
  }

  /** F02: dust colour (linear rgb) of the surface at a LOCAL x/z (snow / sand / grass / other) into out[0..2]. */
  dustColorAt(x: number, z: number, out: number[] | Float32Array, o = 0): void {
    let mat: SurfaceMaterial = 'asphalt';
    try {
      mat = this.ctx.world.surfaceAt(x, z);
    } catch {
      /* world not ready */
    }
    const d = this.dustColorFor(mat);
    out[o] = d[0];
    out[o + 1] = d[1];
    out[o + 2] = d[2];
  }

  get replaying(): boolean {
    return this.rpClock !== null;
  }

  blastSurface(p: THREE.Vector3, R: number, out: SurfaceOut): void {
    let surface: 'ground' | 'water' | null = 'ground';
    let y = this.ground(p.x, p.z);
    let mat: SurfaceMaterial = 'asphalt';
    try {
      mat = this.ctx.world.surfaceAt(p.x, p.z);
    } catch {
      /* world not ready */
    }
    try {
      if (mat === 'water' || this.ctx.world.isDeepWater(p.x, p.z)) surface = 'water';
      const w = this.ctx.terrain?.waterAt?.(p.x, p.z);
      if (w !== null && w !== undefined && w > y) {
        surface = 'water';
        y = w;
      }
    } catch {
      /* ignore */
    }
    if (surface === 'water') y = Math.max(y, this.waterY());
    // T7 hook (FR-0026): a roof / wall / deck over the water was hit, not the water; a pond is too small for a giant blast
    out.over = surface === 'water' && (onStructure(this.ctx, p) || (this.replaying && wasStructure(this.ctx, p)));
    if (surface === 'water' && (R >= 80 || (out.over && R >= 15)) && mostlyLand(this.ctx, p.x, p.z, R * 0.8)) surface = 'ground';
    else if (out.over && R < 80) surface = null;
    if (p.y - y > BLAST.groundMax * R) surface = null;
    out.surface = surface;
    out.y = y;
    const d = this.dustColorFor(mat);
    out.dust[0] = d[0];
    out.dust[1] = d[1];
    out.dust[2] = d[2];
  }

  blastParticles(o: ExplosionOpts, dust: number[]): void {
    if (!this.ok) return;
    try {
      spawnExplosion(this, o, this, dust);
    } catch (err) {
      reportError('[fx] blast particles failed', err);
    }
  }

  markRecent(x: number, z: number, r: number): void {
    const i = this.recentHead * 4;
    this.recent[i] = x;
    this.recent[i + 1] = z;
    this.recent[i + 2] = this.time;
    this.recent[i + 3] = r * 0.5;
    this.recentHead = (this.recentHead + 1) % 6;
  }

  /** H04: the legacy `explosion` about to be emitted within r of x/z is a ki burst: no car fireball for it (0.3 s). */
  quietBlast(x: number, z: number, r: number): void {
    this.markRecent(x, z, Math.max(20, r * 2));
  }

  fallbackBlast(p: THREE.Vector3, R: number): void {
    if (CONFIG.fx.fallbackBlast) this.fallback?.trigger(p, R);
  }

  private explode(p: THREE.Vector3, vel: THREE.Vector3, radius: number, kind: ExKind, near: 'ground' | 'water' | null | undefined, light: boolean): void {
    if (!this.ok) {
      const X = CONFIG.fx.explosion;
      if (CONFIG.fx.fallbackBlast) this.fallback?.trigger(p, radius);
      if (light) this.flash(p.x, p.y + radius * 0.3, p.z, X.flashIntensity * (radius / 6) ** 2, X.flashDecay, X.flashDistance * radius);
      return;
    }
    let surface: 'ground' | 'water' | null = near === undefined ? 'ground' : near;
    let surfaceY = this.ground(p.x, p.z);
    let mat: SurfaceMaterial = 'asphalt';
    try {
      mat = this.ctx.world.surfaceAt(p.x, p.z);
    } catch {
      /* world not ready */
    }
    if (near === undefined) {
      if (mat === 'water') surface = 'water';
      else {
        try {
          if (this.ctx.world.isDeepWater(p.x, p.z)) surface = 'water';
        } catch {
          /* ignore */
        }
      }
    }
    if (surface === 'water') surfaceY = Math.max(surfaceY, this.waterY(p)); // T3 hook (O01): lakes at any height
    if (near === undefined && surface === 'water' && onStructure(this.ctx, p)) surface = null; // T7 hook (FR-0026)
    // no surface effects when the blast is far above it (~100 m for planes)
    if (surface && p.y - surfaceY > Math.max(CONFIG.fx.explosion.groundMaxHeight * radius, kind === 'car' ? 0 : 100)) surface = null;
    const opts: ExplosionOpts = { x: p.x, y: p.y, z: p.z, vx: vel.x, vy: vel.y, vz: vel.z, radius, kind, surface, surfaceY, light };
    try {
      spawnExplosion(this, opts, this, this.dustColorFor(mat));
    } catch (err) {
      reportError('[fx] explosion failed', err);
    }
  }

  private dustArr = [0.8, 0.76, 0.7];
  private dustColorFor(mat: SurfaceMaterial): number[] {
    const cfg = CONFIG.fx.dust;
    const weather = this.ctx.env?.weather;
    const snow = (weather ? weather.snow : GLOBAL_UNIFORMS.uSnow.value) > 0.35;
    const c = this.color(snow ? cfg.snow : mat === 'sand' ? cfg.sand : mat === 'grass' || mat === 'foliage' ? cfg.grass : cfg.other);
    this.dustArr[0] = c.r;
    this.dustArr[1] = c.g;
    this.dustArr[2] = c.b;
    return this.dustArr;
  }

  // ─────────────────────────────── fires & trails ───────────────────────────────
  private startFire(target: THREE.Object3D, offset: THREE.Vector3 | undefined, fire: number, smoke: number, size: number, auto: boolean): FireEmitter {
    let f = this.fires.find((e) => !e.active);
    if (!f) f = this.fires.find((e) => e.auto) ?? this.fires.reduce((a, b) => (a.age > b.age ? a : b));
    f.start(target, offset, fire, smoke, size, auto);
    f.cap = 0;
    f.lifeK = 1;
    f.born = this.time;
    // crash replay: a fire on a wreck group follows one of its plane parts (the replay poses parts, not groups)
    f.rTarget = target;
    f.rOffset.copy(f.offset);
    if (target.userData.wreckGroup) {
      const p = target.children.find((c) => c.userData.planePart);
      if (p) {
        p.updateMatrix();
        f.rTarget = p;
        f.rOffset.copy(f.offset).applyMatrix4(_m4.copy(p.matrix).invert());
      }
    }
    if (!auto) {
      this.fireLog.push({ target: f.rTarget, offset: f.rOffset.clone(), fire, smoke, size, born: this.time, died: Infinity, em: f, gen: f.gen, ghost: null });
      if (this.fireLog.length > 64) this.fireLog = this.fireLog.filter((l) => l.died === Infinity || l.died > this.time - 40).slice(-64);
    }
    return f;
  }

  attachFire(target: THREE.Object3D, localOffset?: THREE.Vector3, scale = 1): FireHandle {
    if (!this.main || !target) return { stop() {} };
    // An explicit fire replaces the automatic wreck fire on the same object.
    if (this.autoTarget === target) {
      this.autoTarget = null;
      this.autoT = -1;
    }
    for (const f of this.fires) if (f.active && f.auto && f.target === target) f.kill();
    const off = localOffset ?? _v.set(0, 0.5 * scale, 0);
    const f = this.startFire(target, off, 1, 1, scale, false);
    const gen = f.gen;
    return {
      stop: () => {
        if (f.active && f.gen === gen) f.stopping = true;
      },
    };
  }

  attachTrail(target: THREE.Object3D, localOffset: THREE.Vector3, o: { fire: number; smoke: number; size: number; cap?: number }): TrailHandle {
    if (!this.main || !target) return { stop() {}, setIntensity() {} };
    const f = this.startFire(target, localOffset, o.fire, o.smoke, o.size, false);
    f.cap = o.cap ?? 0;
    f.lifeK = o.cap ? 0.4 : 1;
    const gen = f.gen;
    return {
      stop: () => {
        if (f.active && f.gen === gen) f.stopping = true;
      },
      setIntensity: (fire: number, smoke: number, size?: number) => {
        if (!f.active || f.gen !== gen) return;
        f.fire = fire;
        f.smoke = smoke;
        if (size !== undefined) f.size = Math.max(0.1, size);
      },
    };
  }

  fuelFire(o: { position: THREE.Vector3; velocity?: THREE.Vector3; size: number; duration: number; onWater: boolean }): void {
    if (!this.ok) return;
    const e = this.freeEmitter();
    if (!e) return;
    const p = o.position;
    const vel = o.velocity ?? ZERO;
    const y = o.onWater ? this.waterY(p) : this.ground(p.x, p.z); // T3 hook (O01)
    // F10: a big burning patch (wreck fields, fuel farms, tar pits) raises a column you see from 10 km
    if (o.size >= 5 && o.duration >= 30) this.far?.add({ position: _v2.set(p.x, y, p.z), kind: 'smoke', height: 140 + o.size * 45, width: 90 + o.size * 24, life: o.duration + 150, glow: 0.8, source: 'fuelFire' });
    e.kind = EmKind.FuelFire;
    e.x = p.x;
    e.y = y + 0.02;
    e.z = p.z;
    e.vx = vel.x * 0.6;
    e.vy = 0;
    e.vz = vel.z * 0.6;
    e.k = o.onWater ? 0.5 : 1.4;
    // slicks drift slowly with the wind; ground patches stop where they slid
    e.wx = o.onWater ? this.wind.x * 0.06 : 0;
    e.wz = o.onWater ? this.wind.z * 0.06 : 0;
    e.onWater = o.onWater;
    e.age = 0;
    e.life = Math.max(1, o.duration);
    e.scale = Math.max(0.5, o.size);
    e.acc = e.acc2 = 0;
    e.level = 0;
    e.seed = Math.random() * 100;
    // the burnt patch / dark slick under it follows the same closed-form drift
    const { s } = this;
    s.reset();
    s.x = e.x;
    s.y = e.y + 0.02;
    s.z = e.z;
    s.vx = e.vx;
    s.vz = e.vz;
    s.drag = e.k;
    s.ax = e.k * e.wx;
    s.az = e.k * e.wz;
    s.floor = e.y + 0.02;
    s.stretch = -1;
    s.cell = o.onWater ? CELL.DUST : CELL.SCORCH;
    s.ramp = o.onWater ? RAMP.SLICK : RAMP.SCORCH;
    s.size0 = e.scale * 1.1;
    s.size1 = e.scale * (o.onWater ? 1.8 : 1.3);
    s.life = e.life + 15;
    s.rot = rnd(0, 6.28);
    if (o.onWater) s.tint(0.03, 0.028, 0.03, 0.75);
    else s.tint(0.045, 0.04, 0.038, 0.9);
    this.decals.emit(s, this.time);
  }

  // ─────────────────────────────── part-2 one-shots ───────────────────────────────
  splash(o: { position: THREE.Vector3; velocity: THREE.Vector3; size: number }): void {
    if (!this.ok) return;
    // F09: every splash is classified (curtain / dome / fish / steam / ring waves on top of the plume)
    if (this.water) this.water.impact(this.splashO(o.position, o.velocity ?? ZERO, o.size));
    else W.splash(this, o.position, o.velocity ?? ZERO, o.size, this.waterY(o.position));
  }

  private readonly splashOpts: WaterImpactOpts = { position: new THREE.Vector3(), velocity: new THREE.Vector3(), size: 1 };
  private splashO(p: THREE.Vector3, v: THREE.Vector3, size: number): WaterImpactOpts {
    const o = this.splashOpts;
    o.position = p;
    o.velocity = v;
    o.size = size;
    return o;
  }

  /** F09 · a classified water impact (forced class, hot, energy…); null when the particle path is down. */
  waterImpact(o: WaterImpactOpts): WaterClass | null {
    if (!this.ok || !this.water) return null;
    return this.water.impact(o);
  }

  /** F09 · one ring wave on the water (LOCAL centre). */
  waterRing(o: WaterRingOpts): boolean {
    return this.water ? this.water.ring(o) : false;
  }

  /** F09 · ring-wave height + rate at a LOCAL point (floating things ride it). */
  waveAt(x: number, z: number, out: { h: number; dhdt: number }): { h: number; dhdt: number } {
    if (!this.water) {
      out.h = out.dhdt = 0;
      return out;
    }
    return this.water.rings.waveAt(x, z, out);
  }

  /** F09 · the water impacts (feature waterfx: holes, stats, ring queries). */
  get waterFx(): WaterImpacts | null {
    return this.water;
  }

  spraySheet(position: THREE.Vector3, velocity: THREE.Vector3, intensity: number): void {
    if (!this.ok) return;
    W.spraySheet(this, position, velocity, intensity, this.sheetAcc);
  }

  steam(position: THREE.Vector3, size: number): void {
    if (!this.ok) return;
    W.steam(this, position, size);
  }

  // T3 hook (B09-b): lava rivers / a car sinking in lava feed F01's heat-haze pass (LOCAL source born now on the fx clock)
  heatHaze(x: number, y: number, z: number, r: number, life: number, strength: number, rise: number): void {
    this.kit?.haze.add(x, y, z, r, this.time, life, strength, rise);
  }

  bubbles(position: THREE.Vector3, size: number): void {
    if (!this.ok) return;
    W.bubbles(this, position, size, this.waterY(position));
  }

  gouge(a: THREE.Vector3, b: THREE.Vector3, width: number): void {
    if (!this.ok) return;
    this.skid.gouge(a, b, width, this.time);
  }

  /** Z06: GPU mesh fragments (glass / concrete / wood / metal / casing). Returns how many were written. */
  debris(o: DebrisOpts): number {
    if (!this.ok || !this.gpuDebris) return 0;
    return this.gpuDebris.emit(o, this.time);
  }

  /** Z06: a blast relaunches settled fragments within `radius` (LOCAL centre) up to `strength` m/s. */
  rearmDebris(center: THREE.Vector3, radius: number, strength: number): void {
    this.gpuDebris?.rearm(center, radius, strength, this.time);
  }

  /** Z06: the shared ribbon trails (open → push every frame → close). Never null: a no-op when off. */
  get ribbon(): RibbonApi {
    return this.ribbons ?? Fx.NO_RIBBON;
  }

  debrisBurst(o: { position: THREE.Vector3; velocity: THREE.Vector3; count: number; size: number; kind?: 'metal' | 'panel' | 'paper' | 'cushion' }): void {
    if (!this.ok) return;
    W.debrisBurst(this, o);
  }

  mist(position: THREE.Vector3, velocity: THREE.Vector3, size: number): void {
    if (!this.ok) return;
    W.mist(this, position, velocity ?? ZERO, size);
  }

  scorch(position: THREE.Vector3, normal: THREE.Vector3, size: number): void {
    if (!this.ok) return;
    W.scorch(this, position, normal, size);
  }

  // ─────────────────────────────── part-1 one-shots ───────────────────────────────
  sparks(pos: THREE.Vector3, normal: THREE.Vector3, intensity: number, inherit?: THREE.Vector3): void {
    if (!this.ok) return;
    const cfg = CONFIG.fx.sparks;
    const { s, wind } = this;
    const now = this.time;
    const k = Math.min(2, Math.max(0, intensity));
    _n.copy(normal);
    if (_n.lengthSq() < 0.01) _n.copy(UP);
    _n.normalize();
    const floor = this.ground(pos.x, pos.z) + 0.03;
    const iv = inherit ?? ZERO;
    const n = Math.max(3, count(cfg.impactCount * (0.3 + k), this.q, 160));
    for (let i = 0; i < n; i++) {
      randDir(_d).multiplyScalar(0.85).addScaledVector(_n, rnd(0.5, 1.1));
      _d.y += 0.25;
      _d.normalize();
      const sp = rnd(3, 13) * (0.5 + k);
      s.reset().pos(pos);
      s.vx = iv.x + _d.x * sp;
      s.vy = iv.y + _d.y * sp;
      s.vz = iv.z + _d.z * sp;
      s.air(0.8, wind, this.gravity);
      s.floor = floor;
      s.life = rnd(cfg.life[0], cfg.life[1]) * (0.8 + 0.4 * k);
      s.size0 = s.size1 = rnd(cfg.size[0], cfg.size[1]);
      s.stretch = cfg.stretch;
      s.heat = rnd(2.5, 4);
      s.cell = CELL.SPARK;
      s.ramp = RAMP.SPARK;
      this.glow.emit(s, now);
    }
    // impact flash
    s.reset().pos(pos);
    s.vx = iv.x;
    s.vy = iv.y;
    s.vz = iv.z;
    s.air(4, wind, 0);
    s.cell = CELL.STAR;
    s.ramp = RAMP.FLASH;
    s.size0 = 0.8 + 1.4 * k;
    s.size1 = 0.4 + 0.6 * k;
    s.life = 0.1;
    s.heat = 3;
    s.rot = rnd(0, 6.28);
    this.glow.emit(s, now);
    if (k > 0.5) this.puff(pos, 2, 0.6, 0.55);
  }

  /** Small grey impact puff. */
  private puff(pos: THREE.Vector3, n: number, size: number, alpha: number): void {
    const { s, wind } = this;
    for (let i = 0; i < n; i++) {
      s.reset().pos(pos);
      s.x += rndS() * 0.3;
      s.z += rndS() * 0.3;
      s.vx = rndS() * 0.8;
      s.vy = rnd(0.4, 1.2);
      s.vz = rndS() * 0.8;
      s.air(1.5, wind, 0.4);
      s.life = rnd(1.0, 1.8);
      s.size0 = size * 0.5;
      s.size1 = size * rnd(2, 3);
      s.rot = rnd(0, 6.28);
      s.spin = rndS() * 0.5;
      s.cell = pick(CELL.WISP, CELL.DUST);
      s.ramp = RAMP.SMOKE_LIGHT;
      s.tint(0.85, 0.84, 0.83, alpha);
      this.main.emit(s, this.time);
    }
  }

  /**
   * T8-N05 · a coloured powder cloud: big slow puffs thrown out to ~radius (m) that hang `life` s. fall > 0 = fallout
   * (puffs drift DOWN from above pos at that many m/s instead of bursting out). count is scaled by the quality.
   */
  powder(pos: THREE.Vector3, radius: number, color: number, num = 18, life = 6, fall = 0): void {
    if (!this.ok) return;
    const { s, wind } = this;
    _c.setHex(color);
    const floor = this.ground(pos.x, pos.z);
    const n = Math.max(1, count(num, this.q, 80));
    const R = Math.max(1, radius);
    for (let i = 0; i < n; i++) {
      randDir(_d);
      s.reset().pos(pos);
      if (fall > 0) {
        s.x += _d.x * R;
        s.z += _d.z * R;
        s.y += Math.abs(_d.y) * R * 0.3;
        s.vx = _d.x * 0.6;
        s.vy = -fall * rnd(0.6, 1.2);
        s.vz = _d.z * 0.6;
        s.air(0.5, wind, -fall * 0.5);
      } else {
        _d.y = Math.abs(_d.y) * 0.8 + 0.1;
        const sp = rnd(0.4, 1.0) * R * 1.3;
        s.vx = _d.x * sp;
        s.vy = _d.y * sp * 0.6;
        s.vz = _d.z * sp;
        s.air(1.3, wind, -0.15);
      }
      s.floor = floor;
      s.life = rnd(0.7, 1.15) * life;
      s.size0 = rnd(0.25, 0.45) * R * (fall > 0 ? 0.12 : 0.18);
      s.size1 = rnd(0.35, 0.6) * R * (fall > 0 ? 0.25 : 0.5);
      s.rot = rnd(0, 6.28);
      s.spin = rndS() * 0.4;
      s.turb = 0.35;
      s.cell = pick(CELL.DUST, CELL.SMOKE_B);
      s.ramp = RAMP.DUST;
      s.tint(_c.r * 1.15 + 0.05, _c.g * 1.15 + 0.05, _c.b * 1.15 + 0.05, 0.9);
      this.main.emit(s, this.time);
    }
  }

  /**
   * T8-N04 · soil and gravel pouring off something lifted (LOCAL point, its velocity): `n` falling chips (main pool,
   * gravity, tinted `color` sRGB hex) + a dusty trail every third one. size = chip size (m).
   */
  dirtFall(pos: THREE.Vector3, vel: THREE.Vector3, n: number, size: number, color: number): void {
    if (!this.ok) return;
    const { s, wind } = this;
    _c.setHex(color);
    const floor = this.ground(pos.x, pos.z);
    const total = Math.max(1, count(n, this.q, 60));
    for (let i = 0; i < total; i++) {
      s.reset().pos(pos);
      s.x += rndS() * size * 3;
      s.z += rndS() * size * 3;
      s.vx = vel.x + rndS() * 1.2;
      s.vy = vel.y - rnd(0, 2);
      s.vz = vel.z + rndS() * 1.2;
      s.air(0.15, wind, this.gravity);
      s.floor = floor;
      s.life = rnd(2.5, 4.5);
      s.size0 = s.size1 = rnd(0.5, 1.2) * size;
      s.rot = rnd(0, 6.28);
      s.spin = rndS() * 6;
      s.cell = CELL.CHIP;
      s.ramp = RAMP.SOLID;
      const sh = rnd(0.7, 1.05);
      s.tint(_c.r * sh, _c.g * sh, _c.b * sh, 1);
      this.main.emit(s, this.time);
      if (i % 3 === 0) {
        s.cell = pick(CELL.DUST, CELL.SMOKE_B);
        s.ramp = RAMP.DUST;
        s.size0 = size * 2;
        s.size1 = size * 7;
        s.spin = rndS() * 0.5;
        s.air(1.2, wind, this.gravity * 0.25);
        s.life = rnd(2, 3.5);
        s.tint(_c.r * 1.2 + 0.08, _c.g * 1.2 + 0.07, _c.b * 1.2 + 0.05, 0.55);
        this.main.emit(s, this.time);
      }
    }
  }

  dust(pos: THREE.Vector3, intensity: number, color?: THREE.ColorRepresentation): void {
    if (!this.ok) return;
    const { s, wind } = this;
    const k = Math.min(2, Math.max(0, intensity));
    if (color !== undefined) _c.set(color);
    else _c.copy(this.color(CONFIG.fx.dust.other));
    const floor = this.ground(pos.x, pos.z);
    const n = Math.max(1, count(4 + 12 * k, this.q, 60));
    for (let i = 0; i < n; i++) {
      randDir(_d);
      _d.y = Math.abs(_d.y) * 0.6 + 0.15;
      const sp = rnd(1, 4) * (0.5 + k);
      s.reset().pos(pos);
      s.vx = _d.x * sp;
      s.vy = _d.y * sp;
      s.vz = _d.z * sp;
      s.air(2, wind, -0.3);
      s.floor = floor;
      s.life = rnd(1.2, 2.4);
      s.size0 = rnd(0.3, 0.5) * (0.6 + 0.4 * k);
      s.size1 = rnd(1.4, 2.4) * (0.6 + 0.5 * k);
      s.rot = rnd(0, 6.28);
      s.spin = rndS() * 0.5;
      s.turb = 0.2;
      s.cell = pick(CELL.DUST, CELL.SMOKE_B);
      s.ramp = RAMP.DUST;
      s.tint(_c.r, _c.g, _c.b, 0.85);
      this.main.emit(s, this.time);
    }
  }

  smoke(pos: THREE.Vector3, intensity: number): void {
    if (!this.ok) return;
    const { s, wind } = this;
    const k = Math.min(3, Math.max(0, intensity));
    const n = Math.max(1, count(3 + 9 * k, this.q, 60));
    for (let i = 0; i < n; i++) {
      s.reset().pos(pos);
      s.x += rndS() * 0.4 * (0.5 + k);
      s.z += rndS() * 0.4 * (0.5 + k);
      s.vx = rndS() * 0.8;
      s.vy = rnd(1.2, 2.6) * (0.6 + 0.4 * k);
      s.vz = rndS() * 0.8;
      s.air(0.9, wind, 0.7);
      s.life = rnd(2.5, 4.5);
      s.delay = rnd(0, 0.3);
      s.size0 = rnd(0.5, 0.9) * (0.6 + 0.4 * k);
      s.size1 = rnd(2.5, 4) * (0.6 + 0.5 * k);
      s.rot = rnd(0, 6.28);
      s.spin = rndS() * 0.3;
      s.turb = 0.3;
      s.cell = pick(CELL.SMOKE_A, CELL.SMOKE_B);
      s.ramp = RAMP.FIRE_SMOKE;
      this.main.emit(s, this.time);
    }
  }

  glassShards(pos: THREE.Vector3, n: number): void {
    if (!this.ok) return;
    // Z06: real glinting glass fragments that bounce and stay on the ground (the billboard sparkle below stays)
    const gd = this.gpuDebris;
    if (gd) {
      const iv0 = this.ctx.vehicle?.active && this.ctx.vehicle.state.position.distanceToSquared(pos) < 9 ? this.ctx.vehicle.state.velocity : ZERO;
      _v2.copy(iv0).multiplyScalar(0.8);
      gd.emit(
        { position: pos, velocity: _v2, count: Math.round(n * 6 * Math.max(0.4, this.q)), speed: 5.5, spread: 0.75, size: 0.11, kind: 'glass', radius: 0.4 },
        this.time,
      );
      n = Math.ceil(n * 0.5);
    }
    const cfg = CONFIG.fx.glass;
    const { s, wind } = this;
    const floor = this.ground(pos.x, pos.z) + 0.02;
    const total = Math.max(2, count(n, this.q, 120));
    const iv = this.ctx.vehicle?.active && this.ctx.vehicle.state.position.distanceToSquared(pos) < 9 ? this.ctx.vehicle.state.velocity : ZERO;
    for (let i = 0; i < total; i++) {
      randDir(_d);
      _d.y = Math.abs(_d.y) * 0.8 + 0.2;
      const sp = rnd(1.5, 6);
      s.reset().pos(pos);
      s.x += rndS() * 0.3;
      s.z += rndS() * 0.3;
      s.vx = iv.x * 0.8 + _d.x * sp;
      s.vy = iv.y * 0.8 + _d.y * sp;
      s.vz = iv.z * 0.8 + _d.z * sp;
      s.air(0.4, wind, this.gravity);
      s.floor = floor;
      s.life = rnd(cfg.life[0], cfg.life[1]);
      s.size0 = s.size1 = rnd(0.05, 0.15);
      s.rot = rnd(0, 6.28);
      s.spin = rndS() * 16;
      s.cell = CELL.SHARD;
      s.ramp = RAMP.GLASS;
      s.tint(0.8, 0.92, 1.0, 0.95);
      this.main.emit(s, this.time);
      // a twinkling glint following the exact same trajectory (same params → same closed-form path)
      if (i % 3 === 0) {
        s.cell = CELL.STAR;
        s.ramp = RAMP.GLINT;
        s.size0 = s.size1 = rnd(0.25, 0.4);
        s.spin = 0;
        s.heat = 3;
        s.tint(1, 1, 1, 1);
        this.glow.emit(s, this.time);
      }
    }
  }

  // ─────────────────────────────── event handlers ───────────────────────────────
  private onImpact(pos: THREE.Vector3, normal: THREE.Vector3, strength: number, material: SurfaceMaterial): void {
    if (!this.ok) return;
    const cfg = CONFIG.fx.sparks;
    const inherit = this.vehicleVel(pos, 0.5);
    switch (material) {
      case 'metal':
      case 'concrete':
      case 'asphalt':
        if (strength >= cfg.impactThreshold) this.sparks(pos, normal, strength, inherit);
        break;
      case 'wood':
      case 'plastic':
      case 'foliage':
        if (strength >= cfg.impactThreshold * 0.5) this.bits(pos, Math.round(4 + 8 * strength), material === 'wood' ? 0x8a6a48 : material === 'foliage' ? 0x4f9a5a : 0xd9d2c5, strength);
        break;
      case 'sand':
      case 'grass':
        if (strength >= cfg.impactThreshold * 0.5) this.dust(pos, strength, material === 'sand' ? CONFIG.fx.dust.sand : CONFIG.fx.dust.grass);
        break;
      case 'water':
        if (strength >= cfg.impactThreshold * 0.5) W.splash(this, pos, inherit, 0.6 + strength, this.waterY(pos)); // T3 hook (O01)
        break;
      default:
        break;
    }
    if (strength > 0.6 && material !== 'glass' && material !== 'water') this.puff(pos, 2, 0.5 + strength * 0.5, 0.5);
  }

  private vehicleVel(pos: THREE.Vector3, k: number): THREE.Vector3 {
    const v = this.ctx.vehicle;
    if (v?.active && v.state.position.distanceToSquared(pos) < 16) return _v.copy(v.state.velocity).multiplyScalar(k);
    return ZERO;
  }

  private onScrape(pos: THREE.Vector3, intensity: number): void {
    if (!this.ok) return;
    const cfg = CONFIG.fx.sparks;
    this.scrapeAcc += Math.max(0, intensity) * cfg.scrapeRate * (1 / 60) * this.q;
    let n = Math.min(10, Math.floor(this.scrapeAcc));
    this.scrapeAcc -= n;
    if (n <= 0) return;
    const { s, wind } = this;
    const v = this.ctx.vehicle;
    const vel = v?.active ? v.state.velocity : ZERO;
    const floor = this.ground(pos.x, pos.z) + 0.03;
    while (n-- > 0) {
      s.reset().pos(pos);
      s.x += rndS() * 0.15;
      s.y += 0.05;
      s.z += rndS() * 0.15;
      s.delay = -Math.random() / 60;
      const k = rnd(0.5, 0.9);
      s.vx = vel.x * k + rndS() * 2.2;
      s.vy = rnd(0.8, 3.5) * (0.6 + intensity);
      s.vz = vel.z * k + rndS() * 2.2;
      s.air(1.0, wind, this.gravity);
      s.floor = floor;
      s.life = rnd(0.25, 0.7);
      s.size0 = s.size1 = rnd(cfg.size[0], cfg.size[1]);
      s.stretch = cfg.stretch;
      s.heat = rnd(2.5, 4);
      s.cell = CELL.SPARK;
      s.ramp = RAMP.SPARK;
      this.glow.emit(s, this.time);
    }
  }

  private bits(pos: THREE.Vector3, n: number, hex: number, strength: number): void {
    const { s, wind } = this;
    _c.setHex(hex);
    const floor = this.ground(pos.x, pos.z) + 0.03;
    const total = Math.max(1, count(n, this.q, 40));
    for (let i = 0; i < total; i++) {
      randDir(_d);
      _d.y = Math.abs(_d.y) * 0.8 + 0.3;
      const sp = rnd(2, 6) * (0.6 + strength);
      s.reset().pos(pos);
      s.vx = _d.x * sp;
      s.vy = _d.y * sp;
      s.vz = _d.z * sp;
      s.air(0.5, wind, this.gravity);
      s.floor = floor;
      s.life = rnd(1.4, 2.4);
      s.size0 = s.size1 = rnd(0.06, 0.16);
      s.rot = rnd(0, 6.28);
      s.spin = rndS() * 12;
      s.cell = Math.random() < 0.5 ? CELL.CHIP : CELL.LEAF;
      s.ramp = RAMP.SOLID;
      const v = rnd(0.8, 1.1);
      s.tint(_c.r * v, _c.g * v, _c.b * v, 1);
      this.main.emit(s, this.time);
    }
  }

  private onPropHit(pos: THREE.Vector3, kind: string, speed: number): void {
    if (!this.ok) return;
    const k = Math.min(1, speed / 20);
    const name = (kind || '').toLowerCase();
    let hex = 0xbdb6aa;
    if (name.includes('cone')) hex = 0xff7a3a;
    else if (name.includes('barrier')) hex = 0xf2f0e8;
    else if (name.includes('bin') || name.includes('trash')) hex = 0x4f9a7a;
    else if (name.includes('bench')) hex = 0x8a6a48;
    else if (name.includes('palm') || name.includes('tree') || name.includes('plant')) hex = 0x4f9a5a;
    else if (name.includes('hydrant')) hex = 0xd94a3a;
    this.bits(pos, CONFIG.fx.propBits * (0.5 + k), hex, k);
    this.dust(pos, 0.25 + 0.4 * k);
    if (name.includes('hydrant')) {
      const e = this.freeEmitter();
      if (e) {
        e.kind = EmKind.Geyser;
        e.x = pos.x;
        e.y = this.ground(pos.x, pos.z);
        e.z = pos.z;
        e.age = 0;
        e.life = 7;
        e.floor = e.y;
        e.acc = 0;
      }
    }
  }

  private onPartDetached(pos: THREE.Vector3): void {
    if (!this.ok) return;
    this.sparks(pos, UP, 0.5, this.vehicleVel(pos, 0.6));
    this.smoke(pos, 0.3);
  }

  /** Plane wheels touching down: tyre smoke puffs scaled by vertical speed. */
  private onTouchdown(pos: THREE.Vector3, vs: number, hard: boolean): void {
    if (!this.ok) return;
    const { s, wind } = this;
    const k = Math.min(2, 0.4 + Math.abs(vs) / 3);
    const n = Math.max(3, count(10 * k, this.q, 40));
    const gy = this.ground(pos.x, pos.z);
    for (let i = 0; i < n; i++) {
      s.reset().pos(pos);
      s.y = gy + 0.3;
      s.x += rndS() * 0.6;
      s.z += rndS() * 0.6;
      s.vx = rndS() * 1.5;
      s.vy = rnd(0.5, 1.6);
      s.vz = rndS() * 1.5;
      s.air(1.4, wind, 0.4);
      s.floor = gy;
      s.life = rnd(1.4, 2.6);
      s.size0 = rnd(0.6, 1.0) * k;
      s.size1 = rnd(3, 4.5) * k;
      s.rot = rnd(0, 6.28);
      s.spin = rndS() * 0.5;
      s.cell = pick(CELL.WISP, CELL.SMOKE_A);
      s.ramp = RAMP.SMOKE_LIGHT;
      s.tint(1, 1, 1, 0.75);
      this.main.emit(s, this.time);
    }
    if (hard) this.sparks(_v.set(pos.x, gy + 0.2, pos.z), UP, 0.8);
  }

  // ─────────────────────────────── crash replay (rewind) ───────────────────────────────
  /** T2-N05 rewind: the scrubbed fx time the particles show (null = live). */
  private rwClock: number | null = null;
  private rpClock: number | null = null; // the replayed moment (fx clock); fires / fuel fires born later are dormant
  private rpFrom = 0; // fx clock of the start of the replayed window
  private rpBegan = 0; // fx clock when the replay began

  private fireLog: { target: THREE.Object3D; offset: THREE.Vector3; fire: number; smoke: number; size: number; born: number; died: number; em: FireEmitter; gen: number; ghost: FireEmitter | null }[] = [];
  private ghosts: FireEmitter[] = [];

  /**
   * Fires during the crash replay: live ones that started before the replayed moment burn on the replayed part they
   * belong to; ones that have gone out since are re-lit as "ghosts" for the stretch of the replay they burned in.
   */
  private replayFires(cut: number, dt: number): void {
    for (const f of this.fires) {
      if (!f.active || f.born > cut) continue;
      if (f.rTarget && f.rTarget !== f.target) {
        const t = f.target!;
        _v2.copy(f.offset);
        f.target = f.rTarget;
        f.offset.copy(f.rOffset);
        f.update(this, dt);
        if (f.active) {
          f.target = t;
          f.offset.copy(_v2);
        }
      } else f.update(this, dt);
    }
    for (const l of this.fireLog) {
      const live = l.em.active && l.em.gen === l.gen;
      const want = !live && l.born <= cut && cut < l.died && !!l.target.parent;
      if (want && !l.ghost) {
        let g = this.ghosts.find((e) => !e.active);
        if (!g && this.ghosts.length < 12) this.ghosts.push((g = new FireEmitter()));
        if (g) {
          g.start(l.target, l.offset, l.fire, l.smoke, l.size, false);
          l.ghost = g;
        }
      } else if (!want && l.ghost) {
        l.ghost.kill();
        l.ghost = null;
      }
    }
    for (const g of this.ghosts) if (g.active) g.update(this, dt);
  }

  /** The fx clock (the crash replay records it with every frame). */
  get clock(): number {
    return this.time;
  }

  /**
   * Crash replay: fxClock = the fx time of the moment being replayed (null = the replay is over). Particles born
   * between the replayed window start and the replay start are hidden; fires and burning slicks born after the
   * replayed moment stay dormant until the replay reaches them (so a crash fire is not "already there").
   * restart = the replay looped: the previous pass's particles go too.
   */
  replayClock(fxClock: number | null, restart = false): void {
    const cut = this.u?.uCut.value;
    if (fxClock === null) {
      // back to live: the original particles return, the ones the replay re-spawned are hidden
      if (this.rpClock !== null && cut) cut.set(this.rpBegan, this.time);
      this.rpClock = null;
      for (const g of this.ghosts) g.kill();
      for (const l of this.fireLog) l.ghost = null;
      return;
    }
    if (this.rpClock === null) {
      this.rpBegan = this.time;
      this.rpFrom = fxClock;
      restart = true;
    }
    if (restart && cut) cut.set(this.rpFrom, this.time);
    this.rpClock = fxClock;
  }

  /** T2-N05 rewind: while scrubbing the particles (and skids, F01 fireballs) show this fx time; null = live. */
  rewindClock(fxClock: number | null): void {
    this.rwClock = fxClock !== null && Number.isFinite(fxClock) ? fxClock : null;
    if (this.ok && this.u) this.u.uFxTime.value = this.rwClock ?? this.time;
  }

  /**
   * T2-N05 rewind branch at fx time t: the undone future's fires, burning slicks, emitters, cook-offs and heat haze
   * die, and every GPU particle / skid / fireball born in (t, now) vanishes (uCut).
   */
  dropAfter(t: number): void {
    if (!Number.isFinite(t)) return;
    for (const f of this.fires) if (f.active && f.born > t) f.kill();
    for (const e of this.emitters) if (e.kind !== EmKind.None && e.born > t) e.kind = EmKind.None;
    for (const l of this.fireLog) if (l.born > t && l.died === Infinity) l.died = t;
    this.kit?.dropAfter(t);
    if (this.ok && this.u && t < this.time) this.u.uCut.value.set(t, this.time + 0.001);
  }

  // T5 hook (R06): firefighters' water puts out attached fires and burning fuel patches within radius (LOCAL).
  // T8: also F01 crater fires (they are FuelFire emitters) + pending crater cook-offs, with a steam burst and a hiss.
  extinguish(center: THREE.Vector3, radius: number): number {
    const r2 = radius * radius;
    let n = 0;
    let size = 0;
    for (const f of this.fires) {
      if (!f.active || f.stopping || !f.hasPrev || f.cur.distanceToSquared(center) > r2) continue;
      f.stopping = true;
      n++;
      size = Math.max(size, f.size);
      if (this.ok) W.steam(this, f.cur, 0.8 + f.size * 0.8);
    }
    for (const e of this.emitters) {
      if (e.kind !== EmKind.FuelFire || e.life - e.age < 1.6) continue;
      const pr = radius + e.scale * 0.5;
      if (e.patchPos(_v).distanceToSquared(center) > pr * pr) continue;
      // jump into the fade-out tail (level → 0 over the last 35 % of life): gone in 1.5 s
      e.age = 0.65 * (1.5 / 0.35);
      e.life = 1.5 / 0.35;
      n++;
      size = Math.max(size, e.scale);
      // the hosed patch boils off: a white steam plume rises where the flames were
      if (this.ok) W.steam(this, _v, Math.min(6, 0.8 + e.scale * 0.6));
    }
    // F01: a soaked crater does not cook off any more
    const cooled = this.kit?.douse(center, radius) ?? 0;
    if (cooled > 0 && this.ok) W.steam(this, center, Math.min(6, 1 + radius * 0.3));
    n += cooled;
    if (n > 0) this.ctx.events.emit('fx.extinguished', { position: center, count: n, size: Math.max(size, cooled > 0 ? 2 : 0) });
    return n;
  }

  // T2 hook (T2-N13-b): petrify turns the fire inside a sphere into sculpture: every live puff, fireball, attached
  // fire, fuel patch / column emitter and flash within radius of a LOCAL point vanishes now (no steam, no sound).
  private killI = 0;
  clearNear(center: THREE.Vector3, radius: number): number {
    if (!(radius > 0)) return 0;
    const r2 = radius * radius;
    let n = 0;
    for (const f of this.fires) {
      if (!f.active || !f.hasPrev || f.cur.distanceToSquared(center) > r2) continue;
      f.kill();
      n++;
    }
    for (const e of this.emitters) {
      if (e.kind === EmKind.None) continue;
      if (e.kind === EmKind.FuelFire) e.patchPos(_v);
      else _v.set(e.x, e.y, e.z);
      if (_v.distanceToSquared(center) > r2) continue;
      e.kind = EmKind.None;
      n++;
    }
    for (const f of this.flashes) if (f.active && (f.x - center.x) ** 2 + (f.y - center.y) ** 2 + (f.z - center.z) ** 2 < r2) f.active = false;
    this.kit?.douse(center, radius);
    if (!this.ok || !this.u) return n;
    const rp = this.root.position;
    n += this.kit?.fireballs?.killNear(center.x - rp.x, center.y - rp.y, center.z - rp.z, radius, this.time + 0.3) ?? 0;
    const k = this.killI;
    this.killI = (k + 1) & 3;
    this.u.uKill.value[k].set(center.x - rp.x, center.y - rp.y, center.z - rp.z, r2);
    this.u.uKillT.value.setComponent(k, this.time + 0.3);
    return n;
  }

  // ─────────────────────────────── reset ───────────────────────────────
  clearAll(): void {
    this.fallback?.clear();
    this.kit?.clear();
    this.ctx.features.shockwave?.clear(); // F02: waves end instantly on reset
    this.water?.clear();
    for (const f of this.flashes) f.active = false;
    this.lights?.off();
    if (!this.ok || !this.main) return;
    // Jump the clock past every pending spawn delay; the shader kills everything born before uClear.
    this.time += CONFIG.fx.clearJump;
    this.u.uFxTime.value = this.time;
    this.u.uClear.value = this.time;
    this.main.clear();
    this.glow.clear();
    this.decals.clear();
    this.skid.clear();
    this.gpuDebris?.clear();
    this.ribbons?.clear();
    for (const f of this.fires) if (f.active) f.kill();
    for (const e of this.emitters) {
      e.kind = EmKind.None;
      e.rib = -1;
    }
    for (const f of this.flashes) f.active = false;
    this.lights.off();
    this.vfx.reset();
    this.autoTarget = null;
    this.autoT = -1;
    this.scrapeAcc = 0;
    this.sheetAcc.v = 0;
  }

  /** T4 hook (FR-0019): the player's car jumped, the scene stays: no skid / trail streak from the old spot to the new one. */
  carMoved(): void {
    if (!this.ok || !this.main) return;
    this.skid.endAll();
    this.vfx.reset();
    this.autoTarget = null;
    this.autoT = -1;
    this.scrapeAcc = 0;
  }

  /** Debug/testing snapshot (not part of IFx). */
  debugStats(): Record<string, number> {
    if (!this.ok) return { ok: 0, time: +this.time.toFixed(2) };
    return {
      time: +this.time.toFixed(2),
      main: this.main.liveEstimate,
      glow: this.glow.liveEstimate,
      decals: this.decals.liveEstimate,
      mainCap: this.main.capacity,
      glowCap: this.glow.capacity,
      spawned: this.main.totalSpawned + this.glow.totalSpawned + this.decals.totalSpawned,
      skid: this.skid.segmentCount,
      fires: this.fires.filter((f) => f.active).length,
      emitters: this.emitters.filter((e) => e.kind !== EmKind.None).length,
      lights: this.lights.lights.filter((l) => l.intensity > 0).length,
      blasts: this.kit?.live ?? 0,
      fireballs: this.kit?.fireballs?.live(this.time) ?? 0,
      visibleMeshes: this.root.children.filter((c) => c.visible).length,
      debris: this.gpuDebris?.live ?? -1,
      debrisCap: this.gpuDebris?.capacity ?? 0,
      ribbons: this.ribbons?.live ?? -1,
      ok: 1,
    };
  }
}
