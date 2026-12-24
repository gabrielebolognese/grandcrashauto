import * as THREE from 'three';
import { installMobileCommands } from './mobileCommands';
import { installHudCommands } from './hudCommands';
import { takeContextRestore } from '../ui/contextLost';
import { CONFIG } from '../config';
import { Engine } from '../core/Engine';
import { EventBus } from '../core/EventBus';
import type { GameEvents, GameState } from '../core/events';
import { Input } from '../core/Input';
import { Physics } from '../core/Physics';
import { PhysicsBudget } from '../core/PhysicsBudget';
import { ColliderStreamer } from '../core/ColliderStreamer';
import { Streaming } from '../core/Streaming';
import { Perf } from '../core/Perf';
import { Tasks } from '../core/Tasks';
import { compileTarget, installPrewarmBridges, showWarmGroup } from '../core/warm';
import { Quality } from '../core/Quality';
import { SaveStore } from '../core/Save';
import { SettingsStore } from '../core/Settings';
import { installDebugOverlay, reportError } from '../core/debugOverlay';
import type { CarBuild } from '../vehicle/CarBuild';
import type { Pose } from '../world/types';
import type { PlaneTypeId } from '../plane/types';
import type { CarVisual, GameActions, GameContext, GameSystem, PlayerMode } from './contracts';
import './loadFeatures'; // part 4: discovers src/features/*/index.ts (registerFeature at import time)
import { LazyFeatures } from './lazy';
import { compareFeatures, featureFilter, featureList, type FeatureDef, type FeatureSlot, type FeatureSystem } from './features';
import { ControlManager } from './control/ControlManager';
import { installCoreCommands } from './coreCommands';
import { installCoreContent } from './coreContent';
import { installPerfCommands, showPerfHud } from './perfCommands';
import { installPhysicsCommands } from './physicsCommands';
import { installMemoryCommands } from './memory';
import { registry } from './registry';
import { installDrawCommands } from './drawCommands';
import { setXray } from '../ui/debug/xray';
import { registerTestFeature } from './featureTest';
import { Attract } from './attract';

import { World } from '../world/World';
import { Environment } from '../world/env/Environment';
import { Props } from '../world/props/Props';
import { NpcSystem } from '../npc/NpcSystem';
import { Walker } from '../walk/Walker';
import { Replay } from '../replay/Replay';
import { MissileSystem } from '../missiles/MissileSystem';
import { Towers } from '../towers/Towers';
import { Agent } from '../agent/Agent';
import { CarFactory } from '../vehicle/models/CarFactory';
import { PlayerVehicle } from '../vehicle/PlayerVehicle';
import { CameraRig } from '../camera/CameraRig';
import { Fx } from '../fx/Fx';
import { Audio } from '../audio/Audio';
import { LazyGarage } from '../ui/garage/LazyGarage';
import { UI } from '../ui/UI';
import { PlaneFactory } from '../plane/models/PlaneFactory';
import { PlaneSystem } from '../plane/PlaneSystem';
import { Breakup } from '../plane/breakup/Breakup';
import { Nav } from '../nav/Nav';
import { Origin } from '../core/Origin';
import { PLAYER_TIME_OWNERS } from './timeOwners';
import { prepareCityDataShift, shiftCityData } from '../core/shiftData';
import { Terrain } from '../terrain/Terrain';
import { Highways } from '../highway/Highways';

/** Z02: system phases for Game.call (no closures per frame). */
type Phase = 0 | 1 | 2 | 3;
const PH_FIXED = 0;
const PH_POST = 1;
const PH_UPDATE = 2;
const PH_UI = 3;
const PHASE_NAMES = ['fixedUpdate', 'postStep', 'update', 'uiUpdate'];

/** Z12: programs the driver is still compiling (KHR_parallel_shader_compile; 0 without it). */
function pendingPrograms(renderer: THREE.WebGLRenderer): number {
  let n = 0;
  for (const p of renderer.info.programs ?? []) if ((p as unknown as { isReady?: () => boolean }).isReady?.() === false) n++;
  return n;
}

/**
 * Orchestrator: owns the context, the state machine and the system update order. Owner: core.
 * State flow: boot → title ("tap to start") → menu ⇄ garage, menu → driving ⇄ paused.
 * In 'driving' the player controls either the car or a plane (`mode`, part 2).
 */
export class Game implements GameActions {
  state: GameState = 'boot';
  mode: PlayerMode = 'car';
  readonly ctx: GameContext;
  private simSystems: GameSystem[] = [];
  private errorCounts = new Map<string, number>();
  private autoResetT = -1;
  /** The player car was a wreck last frame (auto-reset arms on the rising edge). */
  private wasWreck = false;
  private slowMoT = -1;
  private slowMoScale = CONFIG.game.slowMoScale;
  private slowMoDuration = CONFIG.game.slowMoDuration;
  private resetting = false;
  private focus = new THREE.Vector3();
  /** Z09: ctx.streaming (fast teleport arrivals). */
  private streaming!: Streaming;
  private hornWasOn = false;
  /** U01: the C cycle with the missile / hit-plane cams (see cycleCamera). */
  private camSteps = 0;
  private camSpec: 'missile' | 'hit' | null = null;
  private camOfferHad = false;
  private camOfferT = 0;
  /** Part 4: created feature systems in update order. */
  private features: { def: FeatureDef; sys: FeatureSystem }[] = [];
  /** Part 4: blockInput owners (god menu, Codex, editor…). */
  private inputBlocks = new Set<string>();
  /** Part 4: holdTimeScale owners → scale; effective timeScale = min(holds) × slow-mo dip. */
  private timeHolds = new Map<string, number>();
  /** T4 hook (FR-0015): holds nobody asked for (blasts, waves, dams…); below 1× they don't count with autoSlowMo off. */
  private autoHolds = new Map<string, number>();
  private autoSlowMoOn = true;
  /** The running dip was asked for (`slowmo 0.3 3`): `autoslowmo off` leaves it alone. */
  private dipAsked = false;
  private dip = 1;
  /** Z01: ctx.perf, and the name each system is timed under (features: their folder name = the owning lane). */
  private readonly perf: Perf;
  private perfNames = new Map<GameSystem, string>();
  /** Z02: perf ids per system (exclusive owner timing) + the fixed ones. */
  private perfIds = new Map<GameSystem, number>();
  private pidPhysics = 0;
  private pidInput = 0;
  private pidFocus = 0;
  private pidQuality = 0;

  constructor(container: HTMLElement) {
    const params = new URLSearchParams(location.search);
    const debug = params.has('debug');
    if (debug) installDebugOverlay();
    const seed = Number(params.get('seed'));
    if (Number.isFinite(seed) && seed > 0) CONFIG.game.seed = Math.floor(seed);

    const events = new EventBus<GameEvents>();
    const save = new SaveStore();
    const settings = new SettingsStore(save, events);
    const input = new Input();
    const initialLevel = Quality.initialLevel(save);
    const engine = new Engine(container, CONFIG.quality.presets[initialLevel].antialias && !/Mobile|Android|iPhone|iPad/i.test(navigator.userAgent));
    const physics = new Physics(events);
    const quality = new Quality(engine, settings, save, events);

    const origin = new Origin(engine, physics, events);
    input.attachPointer(engine.canvas);
    // Z01: the perf recorder (off unless ?perf / ?perfhud / ?debug / "perf start")
    const perf = new Perf(engine, physics, { quality: () => ({ level: quality.level, mobile: quality.isMobile, gpu: quality.gpuName }) }, Perf.fromUrl());
    engine.perf = perf;
    this.perf = perf;
    perf.tagAdds(engine.scene, engine.camera); // draw-call owners: what each system / feature adds to the scene
    events.timer = perf; // Z02: every event handler is timed under the owner that subscribed it
    perf.watch(events); // Z02: auto-marks (explosion, plane explosions, mode, reset, become, state)
    origin.perf = perf;
    const tasks = new Tasks(perf); // Z02: frame-budgeted job queue
    // Z05: constructed before every system: its 'explosion' handler (thaw frozen bodies) runs before theirs push them
    const physicsBudget = new PhysicsBudget(physics, engine, quality, events, perf);
    const colliders = new ColliderStreamer(physics, origin, tasks, events); // Z05: static colliders stream with distance
    const ctx = { engine, physics, input, events, save, settings, quality, origin, game: this, debug, features: {}, perf, tasks, physicsBudget, colliders } as unknown as GameContext;
    this.ctx = ctx;
    physicsBudget.ctx = ctx; // Z05: the graveyard's colliders (ctx.colliders) + off-frame shader compiles
    const streaming = new Streaming(ctx); // Z09: fast teleport arrivals (re-centre, cancel, prioritise, boost)
    ctx.streaming = streaming;
    this.streaming = streaming;
    tasks.covered = () => !!ctx.ui?.fadeCovered || streaming.boosted; // Z09: boosted arrivals get the 6 ms budget too
    perf.coveredFn = () => !!ctx.ui?.fadeFull; // Z02-b: stalls under the full fade are flagged (invisible)
    // Z02: what a constructor subscribes to is timed under that system (perf.owner = its name while it runs)
    const own = <T,>(name: string, make: () => T): T => {
      perf.owner = name;
      try {
        return make();
      } finally {
        perf.owner = '';
      }
    };
    // Floating origin: CityData is shifted in place before modules get the 'originShift' event.
    origin.beforeEmit = (dx, dz) => {
      if (ctx.world?.data) shiftCityData(ctx.world.data, dx, dz);
    };
    // Construct every system (constructors must be cheap; real work happens in init()).
    ctx.ui = own('ui', () => new UI(ctx));
    ctx.env = own('env', () => new Environment(ctx));
    ctx.world = own('world', () => new World(ctx));
    ctx.terrain = own('terrain', () => new Terrain(ctx));
    ctx.highways = own('highways', () => new Highways(ctx));
    ctx.props = own('props', () => new Props(ctx));
    ctx.npcs = own('npcs', () => new NpcSystem(ctx));
    ctx.cars = own('cars', () => new CarFactory(ctx));
    ctx.vehicle = own('vehicle', () => new PlayerVehicle(ctx));
    ctx.planeModels = own('planeModels', () => new PlaneFactory(ctx));
    ctx.planes = own('planes', () => new PlaneSystem(ctx));
    ctx.breakup = own('breakup', () => new Breakup(ctx));
    ctx.nav = own('nav', () => new Nav(ctx));
    ctx.cameraRig = own('camera', () => new CameraRig(ctx));
    ctx.walker = own('walker', () => new Walker(ctx));
    ctx.replay = own('replay', () => new Replay(ctx));
    ctx.missiles = own('missiles', () => new MissileSystem(ctx));
    ctx.towers = own('towers', () => new Towers(ctx));
    const agent = params.has('agent') ? own('agent', () => new Agent(ctx)) : null;
    if (agent) ctx.agent = agent;
    ctx.fx = own('fx', () => new Fx(ctx));
    ctx.audio = own('audio', () => new Audio(ctx));
    ctx.garage = own('garage', () => new LazyGarage(ctx));
    // Part 4 (Z00): the command language is always there (headless without ?agent), the control manager, the
    // core playables + commands, then every feature folder (?only= / ?no= kill switches).
    ctx.commands = agent ?? own('agent', () => new Agent(ctx, { headless: true }));
    const control = own('control', () => new ControlManager(ctx));
    ctx.control = control;
    control.registerCore();
    installCoreCommands();
    installCoreContent();
    installPerfCommands();
    installPhysicsCommands(ctx); // Z05: bodies / cleanup / god item / Codex
    installMemoryCommands(ctx); // Z08: mem command, ctx.memory snapshots (debug panel "Memory", scripts/perf/leak.mjs)
    installDrawCommands(); // Z03: draws / xray
    installMobileCommands(ctx); // Z07: phone / quality / battery / gpu / haptics + Codex 'Play on your phone'
    installHudCommands(ctx); // U03: hud / cinematic + god item HUD density + Codex 'Clean screen'
    if (params.has('featuretest')) registerTestFeature(params.get('featuretest') ?? '');
    this.createFeatures();

    // Simulation order matters: world/props/npcs, then the car and planes (forces), breakup (water/piece aero),
    // navigation, then the camera that follows them, then fx/audio.
    this.simSystems = [
      ctx.env, ctx.world, ctx.terrain, ctx.highways, ctx.props, ctx.npcs, ctx.vehicle, ctx.planes, ctx.breakup, ctx.nav,
      ctx.towers, ctx.cameraRig, ctx.walker, ctx.missiles, ctx.fx, ctx.audio, // walker / missiles after the rig: they drive the camera on foot / in a control room
      ctx.replay, // last: records the frame as rendered
    ];
    this.spliceFeatures();
    // commands (the agent) first: its latched holds / autopilot / queued commands act before the vehicle and planes step
    this.simSystems.unshift(ctx.commands as unknown as GameSystem);
    this.namePerfFeatures();
    events.on('modeChanged', ({ mode }) => control.modeChanged(mode));
    installPrewarmBridges(ctx); // Z02: weapon picked / Become → 'perf.prewarm' keys for the owners' onPrewarm

    // Z02: features (name, ids, slot) for scripts/perf/hitch-tour.mjs's owner → lane column
    if (debug) (window as any).__game = { game: this, ctx, CONFIG, registry, features: featureList().map((f) => ({ name: f.name, ids: f.ids ?? [], slot: f.slot })) }; // Z08: + registry (leak.mjs lists)
  }

  async boot(): Promise<void> {
    const { ctx } = this;
    // Z12: Rapier's WebAssembly compiles (off the main thread) while the UI shell builds
    const physicsReady = ctx.physics.init();
    physicsReady.catch(() => {}); // awaited (and reported) below
    await this.safeInit(ctx.ui);
    ctx.ui.setLoading(0.05, 'Starting physics');
    try {
      await physicsReady;
      ctx.physicsBudget.init(); // Z05: body tracking hooks, solver iterations, the step-time guard
    } catch (err) {
      console.error(err);
      ctx.ui.showFatal('Physics engine failed to start on this device. Try another browser (Chrome, Safari or Firefox, latest version).');
      throw err;
    }
    ctx.quality.init();
    ctx.ui.setLoading(0.08, 'Unpacking');
    await this.lazy.finishBoot(); // Z12: recordings and share links: their chunks run from the start
    const order: [GameSystem, string][] = [
      [ctx.env, 'Painting the sky'],
      [ctx.world, 'Building the city'],
      [ctx.terrain, 'Raising the mountains'],
      [ctx.highways, 'Paving the highways'],
      [ctx.props, 'Placing street furniture'],
      [ctx.cars, 'Assembling cars'],
      [ctx.planeModels, 'Rolling out the planes'],
      [ctx.npcs, 'Waking up the locals'],
      [ctx.vehicle, 'Fuelling up'],
      [ctx.planes, 'Pre-flight checks'],
      [ctx.breakup, 'Briefing the crash team'],
      [ctx.nav, 'Calibrating GPS'],
      [ctx.cameraRig, 'Framing the shot'],
      [ctx.walker, 'Stretching legs'],
      [ctx.replay, 'Loading the tape'],
      ...(ctx.missiles ? [[ctx.missiles, 'Arming the air defence'] as [GameSystem, string]] : []),
      ...(ctx.towers ? [[ctx.towers, 'Raising the towers'] as [GameSystem, string]] : []),
      [ctx.commands as unknown as GameSystem, 'Waking the agent'],
      [ctx.fx, 'Loading effects'],
      [ctx.audio, 'Tuning the engine'],
      [ctx.garage, 'Opening the garage'],
      ...this.features.map((f) => [f.sys, `Loading ${f.def.name}`] as [GameSystem, string]),
    ];
    for (let i = 0; i < order.length; i++) {
      const [sys, label] = order[i];
      ctx.ui.setLoading(0.1 + (0.85 * i) / order.length, label);
      await new Promise((r) => setTimeout(r, 0)); // let the progress bar paint
      await this.safeInit(sys);
      if (sys === ctx.fx) this.compileEarly(); // Z12: every light exists now, the features still have to init
    }
    const urlp = new URLSearchParams(location.search);
    if (!this.lazy.eager && !urlp.has('autostart')) {
      // Z12: the game is built, only the shaders are missing: take the first tap now, start by itself when it is ready
      this.readyBy = performance.now() + CONFIG.perf.bootReadyCapS * 1000;
      this.bootStats.armMs = Math.round(performance.now());
      ctx.ui.armStart?.();
    }
    this.lazy.gateRegistry(); // Z12: Spawn cards + god items of a missing chunk fetch it first
    await this.warmUp();
    prepareCityDataShift(ctx.world?.data); // Z02-b: the deduped CityData point list, so the first origin shift is cheap
    ctx.origin.warm(); // Z02-b: every originShift listener runs once (delta 0): the first real shift is not a cold one
    ctx.ui.setLoading(0.98, 'Settling the world');

    ctx.engine.onFixed = (dt) => this.fixed(dt);
    ctx.engine.onUpdate = (dt, alpha, realDt) => this.update(dt, alpha, realDt);
    ctx.cameraRig.setMode('showcase');
    // HEALTH-909-b: the loading screen stays up over the first real frames (see settle())
    this.settling = true;
    ctx.ui.holdBoot?.(true);
    this.blockInput('boot.settle', true);
    this.setState('title');
    ctx.engine.start();

    const params = new URLSearchParams(location.search);
    if (params.has('perfhud')) showPerfHud(ctx, true); // Z01: live perf graph (phones: the manual test tool)
    if (params.has('xray')) setXray(ctx, true); // Z03: the draw audit as a look (tinted by owner, red = instance me)
    // Z07: back from a WebGL context loss ("Tap to restore" reloaded the page): straight into the game + its bookmark
    const restored = takeContextRestore(ctx);
    if (params.has('autostart') || restored) {
      this.titleDone();
      this.play();
    }
    window.addEventListener('pagehide', () => ctx.save.flush());
    await this.settle();
    this.lazy.prefetch(); // Z12: the chunks nobody asked for yet, in idle time
    this.attract.start(); // Z12: scripted crashes behind the title
  }

  /** Z12: attract mode (title screen show). */
  private attract!: Attract;

  /** HEALTH-909-b: true while the first frames run behind the loading screen (smoke / agent readiness wait for it). */
  settling = false;

  /**
   * HEALTH-909-b: the first frames after boot are the heaviest of the session (every system's first-update builds,
   * the real camera's shader compiles, first uploads: 0.8–2.8 s frames on a desktop GPU, tens of seconds under
   * SwiftShader on a busy machine = the health smoke's starved first screenshots). They run here, in the real state
   * (title / driving with the car spawned) behind the opaque loading screen, until the frames are calm or a cap.
   */
  private async settle(): Promise<void> {
    const { ctx } = this;
    const S = CONFIG.perf.bootSettle;
    const software = /swiftshader|llvmpipe|software/i.test(ctx.quality.gpuName);
    let cap = performance.now() + (software ? S.maxSoftwareS : S.maxS) * 1000;
    if (this.readyBy && !software) cap = Math.min(cap, Math.max(performance.now() + 1000, this.readyBy)); // Z12
    const f0 = ctx.engine.frame;
    try {
      while (performance.now() < cap) {
        await new Promise((r) => setTimeout(r, 50));
        if (ctx.engine.frame - f0 >= S.minFrames && ctx.engine.calmFrames >= S.calmFrames) break;
      }
      console.info(`[boot] settled after ${ctx.engine.frame - f0} frames`);
    } finally {
      this.settling = false;
      this.bootStats.readyMs = Math.round(performance.now());
      document.documentElement.dataset.gcaBoot = JSON.stringify(this.bootStats);
      console.info(`[boot] ${document.documentElement.dataset.gcaBoot}`);
      document.documentElement.dataset.gcaReady = '1'; // Z12: scripts/perf/load.mjs (title ready, no ?debug needed)
      this.blockInput('boot.settle', false);
      ctx.ui.setLoading(1, 'Ready');
      ctx.ui.holdBoot?.(false);
    }
  }

  /**
   * Pre-warm everything that would otherwise hitch during the first seconds of play (behind the loading bar):
   * systems' warmup hooks, a temporary car (its paint/glass programs), parallel shader compilation of EVERY material
   * in the scene (hidden objects included), then a few hidden frames so geometry/textures get uploaded to the GPU.
   */
  private async warmUp(): Promise<void> {
    const { ctx } = this;
    const { renderer, scene, camera } = ctx.engine;
    const t0 = performance.now();
    this.bootStats.initMs = Math.round(t0);
    ctx.ui.setLoading(0.95, 'Warming up');
    for (const sys of [ctx.env, ctx.world, ctx.terrain, ctx.highways, ctx.props, ctx.cars, ctx.planeModels, ctx.npcs, ctx.vehicle, ctx.planes, ctx.breakup, ctx.nav, ctx.fx, ctx.audio, ...this.features.map((f) => f.sys)]) {
      if (!sys?.warmup) continue;
      this.perf.owner = this.perfNames.get(sys) ?? sys.name;
      try {
        await sys.warmup();
      } catch (err) {
        reportError(`[${sys.name}] warmup failed`, err);
      }
      this.perf.owner = '';
    }
    // Temporary player car far below the world: compiles the car materials before the first spawn.
    const tmpCar = this.warmCar();
    // Compile only what is VISIBLE now (forcing hidden pools/LODs visible made phones and SwiftShader boot take minutes).
    // Hidden effects compile in their own warmup() hooks or on first use. Hard cap: never hold the loading screen long.
    const software = /swiftshader|llvmpipe|software/i.test(ctx.quality.gpuName);
    // Opt-in hidden warm-up meshes (userData.warmup, or tiny hidden meshes systems add for exactly this purpose).
    const optIn: THREE.Object3D[] = [];
    scene.traverse((o) => {
      const m = o as THREE.Mesh;
      if (o.visible || (o as THREE.Light).isLight) return;
      const n = m.geometry?.attributes?.position?.count ?? Infinity;
      if (o.userData.warmup || n <= 64 || o.name.includes('warmup')) {
        optIn.push(o);
        o.visible = true;
      }
    });
    if (!software) {
      ctx.ui.setLoading(0.97, 'Compiling shaders');
      // Z02: bind the render target the real frames use (the bloom chain renders the scene into its own target:
      // tone mapping + output colour space differ from the screen variant, so compiling for the screen compiled the
      // WRONG programs on High and every hidden effect still compiled on first use).
      // Z12: most of them started right after the core systems (compileEarly): this pass adds what came later
      const tc = performance.now();
      const early = this.bootStats.earlyPrograms ?? 0;
      const p = this.compileScene();
      let cap = ctx.quality.isMobile ? 4000 : 6000;
      if (this.readyBy) cap = Math.max(500, Math.min(cap, this.readyBy - tc - 1000)); // leave a second for the settle
      if (p) {
        const total = renderer.info.programs?.length ?? 0;
        let open = true;
        const tick = window.setInterval(() => {
          const left = pendingPrograms(renderer);
          if (open && left) ctx.ui.setLoading(0.97, `Compiling shaders ${Math.max(0, total - left)} / ${total}`);
        }, 200);
        await Promise.race([p, new Promise((r) => setTimeout(r, cap))]);
        open = false;
        window.clearInterval(tick);
      }
      Object.assign(this.bootStats, { programs: renderer.info.programs?.length ?? 0, latePrograms: (renderer.info.programs?.length ?? 0) - early, compileWaitMs: Math.round(performance.now() - tc), notReady: pendingPrograms(renderer) });
    }
    // Z02: on real GPUs the opt-in objects stay visible for the warm frames (behind the loading screen) and shadow
    // casters among them skip frustum culling, so the real render path also compiles their shadow-depth programs
    // (hitch tour: the first jumbo compiled a MeshDepthMaterial variant mid-game, 216 ms). Same for core/warm.ts meshes.
    const unculled: THREE.Object3D[] = [];
    if (!software) {
      for (const o of optIn)
        o.traverse((x) => {
          if (x.castShadow && x.frustumCulled) {
            x.frustumCulled = false;
            unculled.push(x);
          }
        });
      showWarmGroup(ctx, true);
    } else for (const o of optIn) o.visible = false;
    // A few hidden frames (the boot overlay covers the canvas) upload the visible buffers/textures + shadow maps.
    try {
      const prev = camera.position.clone();
      const prevQ = camera.quaternion.clone();
      const frames = software || ctx.quality.isMobile ? 1 : 2;
      for (let i = 0; i < frames; i++) {
        const a = (i / 3) * Math.PI * 2;
        camera.position.set(Math.cos(a) * 120, 60, Math.sin(a) * 120);
        camera.lookAt(0, 0, 0);
        camera.updateMatrixWorld();
        ctx.engine.render(0);
        await new Promise((r) => setTimeout(r, 0));
      }
      camera.position.copy(prev);
      camera.quaternion.copy(prevQ);
    } catch (err) {
      reportError('[warmup] warm frames failed', err);
    }
    for (const x of unculled) x.frustumCulled = true;
    for (const o of optIn) o.visible = false;
    showWarmGroup(ctx, false);
    if (tmpCar) {
      // Z02: keep it (hidden) until the real car has been drawn with the same programs: disposing it now made three
      // delete the car programs (nobody else used them yet) and the first spawn compiled them all again
      const car = tmpCar;
      car.root.visible = false;
      const off = ctx.events.on('carSpawned', () => {
        off();
        window.setTimeout(() => {
          scene.remove(car.root);
          try {
            car.dispose();
          } catch {
            /* ignore */
          }
        }, 4000);
      });
    }
    console.info(`[warmup] done in ${Math.round(performance.now() - t0)} ms`);
  }

  /** Z12: the first tap was accepted (armStart) and the game must be up by then (performance.now ms; 0 = no cap). */
  private readyBy = 0;
  /** Z12: where the boot time goes (ms since navigation / counts): <html data-gca-boot>, scripts/perf/load.mjs reads it. */
  private bootStats: Record<string, number> = {};
  private tmpCar: CarVisual | null = null;

  /** A temporary player car far below the world: its paint / glass programs compile before the first spawn. */
  private warmCar(): CarVisual | null {
    if (this.tmpCar) return this.tmpCar;
    const { ctx } = this;
    try {
      const car = ctx.cars.create(ctx.save.data.garage.current);
      car.root.position.set(0, -500, 0);
      ctx.engine.scene.add(car.root);
      this.tmpCar = car;
    } catch (err) {
      reportError('[warmup] temp car failed', err);
    }
    return this.tmpCar;
  }

  /** Compile everything in the scene for the real frames' render target; resolves when the driver is done. */
  private compileScene(): Promise<unknown> | null {
    const { ctx } = this;
    const { renderer, scene, camera } = ctx.engine;
    const comp = (renderer as unknown as { compileAsync?: (s: THREE.Object3D, c: THREE.Camera) => Promise<unknown> }).compileAsync;
    if (!comp) return null;
    const prev = renderer.getRenderTarget();
    try {
      renderer.setRenderTarget(compileTarget(ctx));
      return comp.call(renderer, scene, camera);
    } catch (err) {
      reportError('[warmup] shader compile failed', err);
      return null;
    } finally {
      renderer.setRenderTarget(prev);
    }
  }

  /**
   * Z12: the driver compiles on its own threads, so hand it the core systems' programs (city, terrain, cars, sky, effects)
   * while the features still init on the main thread; warmUp() then only waits for the rest. All of the scene's lights,
   * the fog and the environment map exist from here on, so the programs are the final ones (same cache keys).
   */
  private compileEarly(): void {
    if (/swiftshader|llvmpipe|software/i.test(this.ctx.quality.gpuName)) return;
    const t0 = performance.now();
    this.warmCar();
    this.compileScene()?.catch(() => {});
    this.bootStats.earlyMs = Math.round(performance.now() - t0);
    this.bootStats.earlyPrograms = this.ctx.engine.renderer.info.programs?.length ?? 0;
  }

  private async safeInit(sys: GameSystem): Promise<void> {
    this.perf.owner = this.perfNames.get(sys) ?? sys.name; // Z01: what init adds to the scene is this system's
    try {
      await sys.init();
    } catch (err) {
      reportError(`[${sys.name}] init failed`, err);
    }
    this.perf.owner = '';
  }

  // ─────────────────────────────── part 4: features ───────────────────────────────
  /** Create every registered feature (sorted by slot, order, name) that the ?only / ?no filters allow. */
  private createFeatures(): void {
    const allow = featureFilter();
    const c = this.ctx;
    const core = new Set<string>(['ui', 'garage', 'input', 'focus', 'quality', 'physics', 'tasks', 'control']);
    for (const s of [c.ui, c.env, c.world, c.terrain, c.highways, c.props, c.npcs, c.cars, c.vehicle, c.planeModels, c.planes, c.breakup, c.nav, c.cameraRig, c.walker, c.replay, c.missiles, c.towers, c.fx, c.audio, c.garage, c.commands as unknown as GameSystem]) if (s) core.add(s.name);
    this.coreNames = core;
    this.lazy = new LazyFeatures(this.ctx, {
      create: (def, make) => this.makeFeature(def, make),
      init: (sys) => this.initLate(sys),
      insert: (def, sys) => this.insertFeature(def, sys),
    });
    this.ctx.lazy = this.lazy;
    this.ctx.loadFeature = (name) => this.lazy.load(name);
    this.attract = new Attract(this.ctx);
    for (const def of featureList()) {
      if (!allow(def.name)) continue;
      // Z12: a firstUse feature's chunk is imported on its first use, in idle time, or during boot (lazy.ts)
      if (def.load === 'firstUse' && def.module) {
        this.lazy.add(def);
        continue;
      }
      if (!def.create) continue;
      const sys = this.makeFeature(def, def.create.bind(def));
      if (sys) this.features.push({ def, sys });
    }
    this.lazy.beginBoot();
  }

  /** Splice the features into the sim order: preVehicle after the npcs, postVehicle after the towers, postCamera
   * after the missiles, fx after the effects (before audio; replay stays last). */
  private spliceFeatures(): void {
    const sys = this.simSystems;
    for (const slot of ['preVehicle', 'postVehicle', 'postCamera', 'fx'] as FeatureSlot[]) {
      const list = this.features.filter((f) => f.def.slot === slot).map((f) => f.sys);
      if (!list.length) continue;
      const anchor = this.slotAnchors(slot).find((a) => a && sys.includes(a));
      const i = anchor ? sys.indexOf(anchor) + 1 : sys.length - 1;
      sys.splice(i, 0, ...list);
    }
  }

  private slotAnchors(slot: FeatureSlot): (GameSystem | undefined)[] {
    const { ctx } = this;
    return slot === 'preVehicle' ? [ctx.npcs] : slot === 'postVehicle' ? [ctx.towers, ctx.nav] : slot === 'postCamera' ? [ctx.missiles, ctx.walker] : [ctx.fx];
  }

  // ── Z12: lazy ('firstUse') features, src/game/lazy.ts ──
  private coreNames = new Set<string>();
  private lazy!: LazyFeatures;

  /** One feature from its factory (boot, or a chunk that just arrived); null = it failed (reported). */
  private makeFeature(def: FeatureDef, make: (ctx: GameContext) => FeatureSystem): FeatureSystem | null {
    const perfName = this.coreNames.has(def.name) ? `feature:${def.name}` : def.name;
    this.perf.owner = perfName; // Z02: what create() subscribes to is timed under the feature
    const apis = this.ctx.features as Record<string, unknown>;
    const before = apis[def.name];
    try {
      const sys = make(this.ctx);
      if (!sys || typeof sys.init !== 'function') {
        reportError(`[feature ${def.name}] create() must return a FeatureSystem ({ name, init(), … })`);
        return null;
      }
      this.perfNames.set(sys, perfName);
      // an API object create() published itself (ctx.features.towns = { known: … }) stays: it is what FeatureMap promises
      if (!apis[def.name] || apis[def.name] === before) apis[def.name] = sys;
      return sys;
    } catch (err) {
      reportError(`[feature ${def.name}] create failed`, err);
      return null;
    } finally {
      this.perf.owner = '';
    }
  }

  /** A feature that joins after the constructor: the same place in the update order as if it had been there. */
  private insertFeature(def: FeatureDef, sys: FeatureSystem): void {
    const list = this.features;
    let i = list.findIndex((f) => compareFeatures(def, f.def) < 0);
    if (i < 0) i = list.length;
    list.splice(i, 0, { def, sys });
    const sim = this.simSystems;
    const next = list[i + 1];
    const prev = list[i - 1];
    let at = next && next.def.slot === def.slot ? sim.indexOf(next.sys) : -1;
    if (at < 0 && prev && prev.def.slot === def.slot) at = sim.indexOf(prev.sys) + 1 || -1;
    if (at < 0) {
      const anchor = this.slotAnchors(def.slot).find((a) => a && sim.includes(a));
      at = anchor ? sim.indexOf(anchor) + 1 : sim.length - 1;
    }
    sim.splice(at, 0, sys);
  }

  /** init + warmup of a feature whose chunk arrived during play (boot runs both for everybody else). */
  private async initLate(sys: FeatureSystem): Promise<void> {
    await this.safeInit(sys);
    if (!sys.warmup) return;
    this.perf.owner = this.perfNames.get(sys) ?? sys.name;
    try {
      await sys.warmup();
    } catch (err) {
      reportError(`[${sys.name}] warmup failed`, err);
    }
    this.perf.owner = '';
  }

  /** Rare paths (replay, agent freeze): a closure per call. The per-frame phases use call() (no allocation). */
  private guard(sys: GameSystem, phase: string, fn: () => void): void {
    const perf = this.perf;
    const timed = perf.enabled && perf.enter(this.perfId(sys)); // Z01/Z02: perf off = this one check
    try {
      fn();
    } catch (err) {
      this.threw(sys, phase, err);
    }
    if (timed) perf.leave();
  }

  /** Z02: one system phase, timed exclusively under its owner, without a closure (every frame × every system). */
  private call(sys: GameSystem, phase: Phase, a: number, b: number): void {
    const perf = this.perf;
    const timed = perf.enabled && perf.enter(this.perfId(sys));
    // Z05: the owner of what runs (bodies it creates are tracked under it) also while recording is off
    const prevOwner = timed ? '' : perf.owner;
    if (!timed) perf.owner = this.perfNames.get(sys) ?? sys.name;
    try {
      switch (phase) {
        case PH_FIXED:
          sys.fixedUpdate!(a);
          break;
        case PH_POST:
          sys.postStep!(a);
          break;
        case PH_UPDATE:
          sys.update!(a, b);
          break;
        default:
          (sys as FeatureSystem).uiUpdate!(a);
      }
    } catch (err) {
      this.threw(sys, PHASE_NAMES[phase], err);
    }
    if (timed) perf.leave();
    else perf.owner = prevOwner;
  }

  private threw(sys: GameSystem, phase: string, err: unknown): void {
    const key = sys.name + phase;
    const n = (this.errorCounts.get(key) ?? 0) + 1;
    this.errorCounts.set(key, n);
    if (n <= 3 || n % 600 === 0) reportError(`[${sys.name}] ${phase} threw (x${n})`, err);
  }

  private perfId(sys: GameSystem): number {
    let id = this.perfIds.get(sys);
    if (id === undefined) {
      id = this.perf.id(this.perfNames.get(sys) ?? sys.name);
      this.perfIds.set(sys, id);
    }
    return id;
  }

  /** Z01: features are timed under their folder name; one that shares a core system's name gets "feature:" in front. */
  private namePerfFeatures(): void {
    const core = new Set<string>(['ui', 'garage', 'input', 'focus', 'quality', 'physics']);
    for (const s of this.simSystems) if (!this.perfNames.has(s)) core.add(s.name);
    for (const [sys, name] of this.perfNames) if (core.has(name)) this.perfNames.set(sys, `feature:${name}`);
    // every sim system and feature is listed in perf().systems from the start (0 ms until it runs)
    for (const s of this.simSystems) this.perf.id(this.perfNames.get(s) ?? s.name);
    for (const f of this.features) this.perf.id(this.perfNames.get(f.sys) ?? f.def.name);
    for (const n of ['physics', 'input', 'focus', 'ui', 'quality']) this.perf.id(n);
    this.pidPhysics = this.perf.id('physics');
    this.pidInput = this.perf.id('input');
    this.pidFocus = this.perf.id('focus');
    this.pidQuality = this.perf.id('quality');
    this.perfIds.clear();
  }

  private get simulating(): boolean {
    return this.state === 'title' || this.state === 'menu' || this.state === 'driving';
  }

  // ─────────────────────────────── loop ───────────────────────────────
  private fixed(dt: number): void {
    if (!this.simulating || this.ctx.replay.active || this.ctx.agent?.frozen) return; // replay / agent freeze: the world holds still
    const sys = this.simSystems;
    for (let i = 0; i < sys.length; i++) if (sys[i].fixedUpdate) this.call(sys[i], PH_FIXED, dt, 0);
    const perf = this.perf;
    const timed = perf.enabled && perf.enter(this.pidPhysics);
    const t0 = timed ? performance.now() : 0;
    try {
      this.ctx.physics.step();
    } catch (err) {
      reportError('[physics] step threw', err);
    }
    if (timed) {
      perf.physicsStep(t0);
      perf.leave();
    }
    for (let i = 0; i < sys.length; i++) if (sys[i].postStep) this.call(sys[i], PH_POST, dt, 0);
  }

  private update(dt: number, alpha: number, realDt: number): void {
    const { ctx } = this;
    // the air-defence control room owns the keys (your car / plane gets none while you aim); god menu / Codex block them
    ctx.input.enabled = this.state === 'driving' && !ctx.missiles?.controlling && !ctx.missiles?.viewing && this.inputBlocks.size === 0;
    ctx.input.mode = this.inputModeOver ?? this.mode; // T2 hook (G15): photo free cam = mode 'free'
    ctx.input.walking = !this.inputModeOver && this.mode === 'plane' && ctx.walker.active;
    ctx.input.sensitivity = ctx.settings.values.steerSensitivity;
    ctx.input.invertPitch = ctx.settings.values.invertPitch;
    const perf = this.perf;
    let timed = perf.enabled && perf.enter(this.pidInput); // Z02: exclusive (an explode's listeners time themselves)
    ctx.input.update(realDt);
    this.handleTriggers();
    this.updateTimers(realDt);
    if (timed) perf.leave();
    timed = perf.enabled && perf.enter(this.pidFocus);

    // Streaming / shadow focus follows what the player controls (car or plane/wreck), else the camera.
    const target = this.mode === 'plane' ? ctx.planes.cameraTarget?.object : null;
    const onFoot = ctx.walker.focus;
    const replayAt = ctx.replay.active ? ctx.replay.focus : null;
    const controlAt = ctx.missiles?.focus ?? null;
    const playableAt = this.mode !== 'car' && this.mode !== 'plane' ? ctx.control.active.focus : null; // part 4 modes
    if (replayAt) this.focus.copy(replayAt);
    else if (controlAt) this.focus.copy(controlAt);
    else if (playableAt) this.focus.copy(playableAt);
    else if (onFoot) this.focus.copy(onFoot);
    else if (target) target.getWorldPosition(this.focus);
    else if (ctx.vehicle.active && ctx.vehicle.object) this.focus.copy(ctx.vehicle.state.position);
    else this.focus.copy(ctx.engine.camera.position);
    if (this.focusOver) this.focus.copy(this.focusOver); // T2 hook (G15): the free camera streams the world
    // Floating origin: re-centre the world when the focus wanders > ~2 km from the local origin.
    if (this.state === 'driving' && ctx.origin.maybeShift(this.focus)) this.focus.sub(ctx.origin.delta);
    ctx.world.setFocus(this.focus);
    ctx.terrain.setFocus?.(this.focus);
    ctx.highways.setFocus?.(this.focus);
    ctx.env.setShadowFocus(this.focus);
    ctx.physicsBudget.setFocus(this.focus, realDt); // Z05: sleep / freeze / thaw distances
    ctx.colliders.update(this.focus, realDt); // Z05: static colliders within 450 m exist, beyond 650 m go
    this.streaming.update(realDt); // Z09: arrival readiness + the boost ends the frame the cover lifts
    if (timed) perf.leave(); // streaming focus + floating-origin shift (its listeners: their own owners)

    const agent = ctx.agent;
    if (this.simulating && agent?.frozen && !ctx.replay.active) {
      // agent freeze (turn-based): the world holds still; streaming, the agent view and sound stay alive
      for (const s of [ctx.world, ctx.terrain, ctx.highways] as GameSystem[]) if (s.update) this.guard(s, 'update', () => s.update!(realDt, alpha));
      this.guard(agent, 'update', () => agent.update?.(realDt, alpha));
      this.guard(ctx.audio, 'update', () => ctx.audio.update?.(0, alpha));
    } else if (this.simulating && ctx.replay.active) {
      // crash replay: frozen simulation; world streaming, effects and sound keep running, the replay poses + films
      const sp = ctx.replay.speed;
      for (const s of [ctx.env, ctx.world, ctx.terrain, ctx.highways] as GameSystem[]) if (s.update) this.guard(s, 'update', () => s.update!(realDt, alpha));
      this.guard(ctx.replay, 'play', () => ctx.replay.play(realDt));
      if (agent) this.guard(agent, 'update', () => agent.update?.(realDt, alpha));
      this.guard(ctx.fx, 'update', () => ctx.fx.update?.(realDt * sp, alpha));
      this.guard(ctx.audio, 'update', () => ctx.audio.update?.(realDt * sp, alpha));
    } else if (this.simulating) {
      const sys = this.simSystems;
      for (let i = 0; i < sys.length; i++) if (sys[i].update) this.call(sys[i], PH_UPDATE, dt, alpha);
    } else if (ctx.audio.update) {
      // Paused / garage: keep audio (ducking, UI sounds) alive.
      this.call(ctx.audio, PH_UPDATE, 0, alpha);
    }
    if (this.state === 'garage' && ctx.garage.update) this.call(ctx.garage, PH_UPDATE, realDt, alpha);
    if (ctx.ui.update) this.call(ctx.ui, PH_UPDATE, realDt, alpha);
    // part 4: feature overlays / menus run in every state
    const fs = this.features;
    for (let i = 0; i < fs.length; i++) if (fs[i].sys.uiUpdate) this.call(fs[i].sys, PH_UI, realDt, 0);
    if (this.state === 'title') this.attract.update(realDt); // Z12
    // Z02: queued background jobs (2 ms budget, 6 ms behind the fade), each timed under its owner
    ctx.tasks.run();
    if (!ctx.engine.filming) {
      timed = perf.enabled && perf.enter(this.pidQuality);
      ctx.quality.update(realDt, this.state === 'driving' || this.state === 'menu' || this.state === 'title'); // film: fixed full res
      if (timed) perf.leave();
    }
  }

  private handleTriggers(): void {
    const { input, vehicle, planes, cameraRig, events, nav, walker, replay } = this.ctx;
    if (this.state === 'driving' && replay.active) {
      if (input.consume('camera') || input.consume('switchTarget')) replay.nextCam();
      if (input.consume('reset')) replay.restart();
      if (input.consume('skip') || input.consume('pause') || input.consume('explode')) replay.stop();
      input.clearTriggers();
      return;
    }
    if (this.state === 'driving') {
      // T2 hook (G01): a menu that blocks input (god menu, Codex, pad sheets) owns the keys and the pad; core triggers
      // (explode, reset, pause, barrel rolls, engines on pad Y / D-pad / RB…) are dropped instead of firing behind it
      if (this.inputBlocks.size) {
        input.clearTriggers();
        return;
      }
      if (input.consume('pause')) this.pause();
      if (input.consume('map')) nav.openMap();
      if (input.consume('camera')) this.cycleCamera();
      // U01: Tab / View tap / F1 / / with no god menu (G01) or Codex (G11) registered yet
      if (input.consume('godMenu')) this.unbound('☰ God menu (Tab · View · ☰): arriving soon', 'god.menu');
      if (input.consume('codex')) this.unbound('📖 Codex (F1 · / · View+D↓): arriving soon', 'god.codex');
      if (this.mode !== 'plane' && this.mode !== 'car') {
        // part 4 modes (hero, foot, truck…): the active playable gets explode / reset / interact
        if (input.consume('explode')) this.explodeOrReset();
        if (input.consume('reset')) this.requestReset();
        if (input.consume('interact')) this.ctx.control.active.interact?.();
        for (const a of ['flip', 'gear', 'engine1', 'engine2', 'engine3', 'engine4', 'engineNext', 'airborne', 'explodeMiddle', 'explodeTail', 'skip', 'switchTarget', 'window', 'barrelLeft', 'barrelRight', 'lights'] as const) input.consume(a);
      } else if (this.mode === 'plane') {
        if (input.consume('explode')) this.explodeOrReset();
        if (input.consume('reset')) this.requestReset();
        if (input.consume('interact')) {
          // on foot: take the controls back / step out; flying: get up and walk the cabin (exit on the ground)
          if (walker.active) walker.interact();
          else if (!planes.exit()) walker.start();
        }
        if (input.consume('window')) walker.lookOutWindow();
        if (input.consume('explodeMiddle')) planes.explodeMiddle();
        if (input.consume('explodeTail')) planes.explodeTail();
        for (let i = 1; i <= 4; i++) if (input.consume(`engine${i}` as 'engine1')) planes.explodeEngine(i);
        if (input.consume('engineNext')) this.explodeNextEngine();
        if (input.consume('airborne')) {
          const ps = planes.state;
          if (!walker.active && !planes.crashed && ps?.onGround && ps.airspeedKmh < 10) planes.takeOff?.();
        }
        if (input.consume('skip')) planes.skipSequence();
        if (input.consume('switchTarget')) planes.cycleTarget?.();
        // 'gear' is consumed by the plane system itself.
        input.consume('flip');
      } else {
        if (input.consume('explode')) this.explodeOrReset();
        if (input.consume('reset')) this.requestReset();
        if (input.consume('flip')) vehicle.flip();
        if (input.consume('interact')) {
          if (this.ctx.carInteract?.()) {
            // T6 hook (S04): a feature claimed F in car mode (the showroom door)
          } else if (planes.boardCandidate) planes.board();
          else if (vehicle.state.upsideDown) vehicle.flip();
        }
        for (const a of ['gear', 'engine1', 'engine2', 'engine3', 'engine4', 'engineNext', 'airborne', 'explodeMiddle', 'explodeTail', 'skip', 'switchTarget', 'window'] as const) input.consume(a);
        const horn = input.state.horn && vehicle.active;
        if (horn !== this.hornWasOn) {
          this.hornWasOn = horn;
          events.emit('horn', { position: vehicle.state.position, on: horn });
        }
      }
    } else if (this.state === 'paused') {
      if (input.consume('pause')) this.resume();
      input.clearTriggers();
    } else {
      input.clearTriggers();
    }
    if (input.consume('fullscreen')) toggleFullscreen();
  }

  /**
   * U01 · C / R3: the next camera. While your missile / nuke flies or a plane you hit is still around, those views join
   * the cycle (K no longer opens them): the cycle is [your views…, NUKE / MISSILE CAM, HIT PLANE CAM], and a new
   * launch makes the very next press ride it.
   */
  private cycleCamera(): void {
    const { cameraRig, walker, missiles } = this.ctx;
    if (walker.active) {
      walker.toggleView();
      return;
    }
    const len = this.mode === 'plane' ? 4 : 3; // chase / cockpit / wing / orbit · chase / hood / orbit
    if (missiles?.viewing && missiles.spectate) {
      if (this.camSpec === 'missile') {
        const t = missiles.spectate('hit'); // riding the missile → the plane you hit, if there is one
        if (t.startsWith('🎯')) {
          this.camSpec = 'hit';
          this.ctx.events.emit('toast', { text: t, ms: 1400 });
          return;
        }
      }
      missiles.spectate(null);
      this.camSpec = null;
      cameraRig.cycleMode(); // back into the regular cycle, one view on
      this.camSteps = 1;
      return;
    }
    this.camSpec = null;
    const offer = this.mode === 'car' || this.mode === 'plane' ? missiles?.camOffer?.() : null;
    if (offer && (offer.missile || offer.hit) && missiles?.spectate && this.camSteps >= len) {
      const kind = offer.missile ? 'missile' : 'hit';
      const t = missiles.spectate(kind);
      if (missiles.viewing) {
        this.camSpec = kind;
        this.camSteps = 0;
        if (t) this.ctx.events.emit('toast', { text: t, ms: 1400 });
        return;
      }
    }
    cameraRig.cycleMode();
    this.camSteps++;
  }

  /** 4 Hz: a missile cam newly on offer → the next C rides it. */
  private pollCamOffer(realDt: number): void {
    this.camOfferT -= realDt;
    if (this.camOfferT > 0) return;
    this.camOfferT = 0.25;
    const m = this.ctx.missiles;
    const o = this.state === 'driving' && !m?.viewing ? m?.camOffer?.() : null;
    const has = !!(o && (o.missile || o.hit));
    if (has && !this.camOfferHad) this.camSteps = 99;
    this.camOfferHad = has;
  }

  /** A menu key whose feature has not registered yet: say so once in a while (and log the action id). */
  private unbound(text: string, id: string): void {
    console.info(`[input] ${id} (no feature registered it yet)`);
    this.ctx.events.emit('toast', { text, ms: 1400 });
  }

  /** Pad FIRE in an unarmed plane: the next intact engine goes, 1 → n. */
  private explodeNextEngine(): void {
    const { planes } = this.ctx;
    const ps = planes.state;
    if (!ps || planes.crashed || planes.wrecked) return;
    const i = ps.engines.findIndex((e) => e.status === 'ok' || e.status === 'fire');
    if (i >= 0) planes.explodeEngine(i + 1);
  }

  private updateTimers(realDt: number): void {
    this.pollCamOffer(realDt);
    if (this.slowMoT >= 0) {
      this.slowMoT += realDt;
      const t = Math.min(1, this.slowMoT / this.slowMoDuration);
      this.dip = this.slowMoScale + (1 - this.slowMoScale) * t * t;
      if (t >= 1) {
        this.dip = 1;
        this.slowMoT = -1;
      }
    }
    this.applyTimeScale();
    this.updateAutoReset(realDt);
  }

  /**
   * Setting "auto-reset": the reset comes `autoResetDelay` real seconds after the player car blew up, whatever blew
   * it up (X, a crash, a cook-off, a missile, a strike): armed on the wreck's rising edge while you drive it.
   * Cancelled the moment the car is no longer a wreck (Become a fresh car, a rebuild, a manual reset), so it never
   * fades and respawns a FRESH car 6 s after the old one's blast (T2 ask: G03 leaves the wreck as a fleet twin).
   */
  private updateAutoReset(realDt: number): void {
    const v = this.ctx.vehicle;
    if (!v.active || !v.state.exploded) {
      this.wasWreck = false;
      this.autoResetT = -1;
      return;
    }
    const driving = this.state === 'driving' && this.mode === 'car';
    if (!this.wasWreck) {
      this.wasWreck = true;
      if (driving && this.ctx.settings.values.autoReset) this.autoResetT = CONFIG.game.autoResetDelay;
    }
    // T2 hook (T2-N05): the countdown pauses while time stands still (rewind scrubbing back to before the blast, freeze)
    if (this.autoResetT >= 0 && driving && this.ctx.engine.timeScale > 0) {
      this.autoResetT -= realDt;
      if (this.autoResetT < 0) this.requestReset({ keepScene: true }); // FR-0019: what wrecked you goes on
    }
  }

  /** engine.timeScale = min(holdTimeScale holds) × the explosion slow-mo dip (the only writer). */
  private applyTimeScale(): void {
    let hold = Infinity;
    for (const v of this.timeHolds.values()) if (v < hold) hold = v;
    for (const v of this.autoHolds.values()) if (v < hold && (this.autoSlowMoOn || v >= 1)) hold = v;
    this.ctx.engine.timeScale = (hold === Infinity ? 1 : hold) * this.dip;
  }

  /** End the explosion slow-mo dip at once (reset, teleport, menus). Feature holds stay. */
  private endSlowMo(): void {
    this.dip = 1;
    this.slowMoT = -1;
    this.applyTimeScale();
  }

  holdTimeScale(owner: string, scale: number | null): void {
    const holds = PLAYER_TIME_OWNERS.has(owner) ? this.timeHolds : this.autoHolds;
    if (scale === null || !Number.isFinite(scale)) holds.delete(owner);
    else holds.set(owner, Math.max(0, Math.min(4, scale)));
    this.applyTimeScale();
  }

  // T4 hook (FR-0015): `autoslowmo off` = the game never slows down on its own
  get autoSlowMo(): boolean {
    return this.autoSlowMoOn;
  }
  setAutoSlowMo(on: boolean): void {
    if (on === this.autoSlowMoOn) return;
    this.autoSlowMoOn = on;
    if (!on && this.slowMoT >= 0 && !this.dipAsked) this.endSlowMo();
    this.applyTimeScale();
  }

  // T2 hook (G15): input-mode + streaming-focus overrides for the photo free cam
  private inputModeOver: PlayerMode | null = null;
  private focusOver: THREE.Vector3 | null = null;
  setInputMode(_owner: string, mode: PlayerMode | null): void {
    this.inputModeOver = mode;
  }
  setFocusOverride(p: THREE.Vector3 | null): void {
    this.focusOver = p;
  }

  blockInput(owner: string, on: boolean): void {
    if (on) this.inputBlocks.add(owner);
    else this.inputBlocks.delete(owner);
  }

  private setState(to: GameState): void {
    const from = this.state;
    if (from === to) return;
    this.state = to;
    this.ctx.input.clearTriggers();
    this.ctx.input.clearActions();
    this.ctx.events.emit('stateChanged', { from, to });
  }

  // ─────────────────────────────── actions ───────────────────────────────
  setMode(mode: PlayerMode): void {
    if (this.mode === mode) return;
    this.mode = mode;
    this.ctx.input.mode = mode;
    this.ctx.input.clearTriggers();
    this.ctx.input.clearActions();
    this.hornWasOn = false;
    this.autoResetT = -1;
    this.ctx.events.emit('modeChanged', { mode });
  }

  /** U03: a deep, long slow-mo dip is running (≤ CONFIG.ui.hud.cineSlowScale for ≥ cineSlowS real seconds). */
  get slowMoCinematic(): boolean {
    const H = CONFIG.ui.hud;
    return this.slowMoT >= 0 && this.slowMoScale <= H.cineSlowScale && this.slowMoDuration >= H.cineSlowS;
  }

  slowMo(scale: number, duration: number, asked = false): void {
    if (!asked && !this.autoSlowMoOn) return;
    this.dipAsked = asked;
    this.slowMoScale = scale;
    this.slowMoDuration = Math.max(0.05, duration);
    this.slowMoT = 0;
    this.dip = scale;
    this.applyTimeScale();
  }

  teleportCar(pose: Pose): void {
    const { ctx } = this;
    if (this.state !== 'driving' && this.state !== 'paused') return;
    if (!ctx.vehicle.active || ctx.vehicle.state.exploded || this.resetting) return;
    if (this.mode === 'plane') ctx.planes.backToCar();
    this.resetting = true;
    let done = false;
    // Z09: the pose is LOCAL now; streaming may re-centre the origin at full black, so keep it ABSOLUTE meanwhile
    const off0 = ctx.origin.offset;
    const ax = pose.position.x + off0.x;
    const az = pose.position.z + off0.z;
    const doIt = () => {
      if (done) return;
      done = true;
      try {
        this.endSlowMo();
        // Z09: re-centre + colliders / coarse tiles first under the fade (the fader holds until the frames calm down)
        ctx.streaming?.prepare(ax, az).catch(() => undefined);
        const off = ctx.origin.offset;
        pose = { position: { x: ax - off.x, y: pose.position.y, z: az - off.z }, yaw: pose.yaw };
        ctx.vehicle.reset(pose);
        ctx.fx.clearAll();
        ctx.cameraRig.setMode('chase');
        ctx.cameraRig.snap();
        ctx.events.emit('carReset', { position: ctx.vehicle.state.position, yaw: pose.yaw });
      } finally {
        this.resetting = false;
      }
    };
    ctx.ui.fade(doIt);
    window.setTimeout(doIt, 4000); // Z09: safety net only (the fade callback runs at full black)
  }

  titleDone(): void {
    if (this.state !== 'title') return;
    this.ctx.events.emit('userGesture', {});
    this.ctx.audio.unlock();
    this.setState('menu');
  }

  play(): void {
    const { ctx } = this;
    if (this.state === 'title') this.titleDone();
    if (this.state === 'garage') ctx.garage.close();
    if (!ctx.vehicle.active) this.spawnCar(ctx.save.data.garage.current);
    this.endSlowMo();
    if (this.mode === 'car') {
      ctx.cameraRig.setMode('chase');
      ctx.cameraRig.snap();
    }
    this.setState('driving');
  }

  /** The player car at the world spawn (perf: its meshes are the vehicle's). */
  private spawnCar(build: CarBuild): void {
    const perf = this.perf;
    perf.owner = 'vehicle';
    try {
      this.ctx.vehicle.spawn(build, this.ctx.world.data.spawn);
    } finally {
      perf.owner = '';
    }
  }

  /** Menu "click and fly": start playing straight in the air in this plane (no driving, boarding or teleport). */
  quickFly(type: PlaneTypeId): void {
    const { ctx } = this;
    this.play();
    if (this.state !== 'driving') return;
    ctx.planes.quickFly?.(type);
  }

  /** Leave plane control (and any part-4 playable) cleanly (menus / garage). */
  private leavePlane(): void {
    if (this.mode === 'plane') this.ctx.planes.backToCar();
    if (this.mode === 'plane') this.setMode('car');
    if (this.mode !== 'car') {
      try {
        this.ctx.control.active.exit();
      } catch (err) {
        reportError('[control] exit failed', err);
      }
      this.setMode('car');
    }
  }

  openGarage(): void {
    const { ctx } = this;
    if (this.state === 'garage') return;
    if (!ctx.garage.ready) {
      // Z12: the garage is its own chunk (usually prefetched): fetch it, then open if you are still where you asked
      if (!this.lazy.pending('garage')) return void ctx.events.emit('toast', { text: 'The garage could not load: check the connection or reload the page', ms: 3000 });
      const from = this.state;
      ctx.events.emit('toast', { text: '🔧 Opening the garage…', ms: 1200 });
      void this.lazy.load('garage', () => {
        if (this.state === from && ctx.garage.ready) this.openGarage();
      });
      return;
    }
    this.leavePlane();
    this.endSlowMo();
    this.autoResetT = -1;
    ctx.nav.closeMap();
    ctx.vehicle.despawn();
    ctx.fx.clearAll();
    this.setState('garage');
    ctx.garage.open();
  }

  driveFromGarage(build: CarBuild): void {
    const { ctx } = this;
    ctx.save.update((d) => (d.garage.current = build));
    ctx.garage.close();
    ctx.vehicle.despawn();
    this.spawnCar(build);
    ctx.cameraRig.setMode('chase');
    ctx.cameraRig.snap();
    this.setState('driving');
  }

  pause(): void {
    if (this.state !== 'driving') return;
    this.setState('paused');
  }

  resume(): void {
    if (this.state !== 'paused') return;
    this.ctx.nav.closeMap();
    this.setState('driving');
  }

  toMainMenu(): void {
    const { ctx } = this;
    if (this.state === 'garage') ctx.garage.close();
    this.leavePlane();
    ctx.nav.closeMap();
    ctx.nav.setDestination(null);
    ctx.vehicle.despawn();
    ctx.fx.clearAll();
    this.endSlowMo();
    this.autoResetT = -1;
    ctx.cameraRig.setMode('showcase');
    this.setState('menu');
  }

  explodeOrReset(): void {
    const { ctx } = this;
    if (this.state !== 'driving') return;
    if (this.mode !== 'car' && this.mode !== 'plane') {
      // part 4 modes: the active playable decides (crashed → reset, else explode)
      const p = ctx.control.active;
      if (p.crashed && p.reset) p.reset();
      else p.explode?.();
      return;
    }
    if (this.mode === 'plane') {
      if (ctx.planes.crashed) ctx.planes.respawnPlane();
      else ctx.planes.explode();
      return;
    }
    if (!ctx.vehicle.active) return;
    if (ctx.vehicle.state.exploded) {
      this.requestReset();
      return;
    }
    ctx.vehicle.explode(); // vehicle emits 'explosion'
    this.slowMo(CONFIG.game.slowMoScale, CONFIG.game.slowMoDuration);
    ctx.save.update((d) => d.stats.explosions++);
    // auto-reset arms itself on the wreck's rising edge (updateAutoReset), for every way the car can blow up
  }

  requestReset(o?: { keepScene?: boolean }): void {
    const { ctx } = this;
    const keepScene = o?.keepScene === true;
    if (this.state !== 'driving') return;
    ctx.events.emit('resetRequested', { mode: this.mode, keepScene }); // T2 hook (G13): Try this! presets give the world back on any reset
    if (ctx.features.flatworld?.reset()) return; // T2 hook (G07): planes in a flat world respawn over its centre
    if (this.mode !== 'car' && this.mode !== 'plane') {
      const p = ctx.control.active;
      if (p.reset) p.reset();
      else void ctx.control.become('car'); // T2 hook (G03): a playable without reset() → the car comes back
      return;
    }
    if (this.mode === 'plane') {
      ctx.planes.respawnPlane();
      return;
    }
    if (!ctx.vehicle.active || this.resetting) return;
    this.resetting = true;
    this.autoResetT = -1;
    ctx.cameraRig.skipCinematic();
    let done = false;
    const doReset = () => {
      if (done) return;
      done = true;
      try {
        if (!keepScene || !this.dipAsked) this.endSlowMo(); // FR-0019: a slow-mo the scene asked for runs on
        ctx.vehicle.reset();
        if (keepScene) ctx.fx.carMoved?.();
        else ctx.fx.clearAll();
        ctx.cameraRig.setMode(ctx.cameraRig.mode === 'cinematic' ? 'chase' : ctx.cameraRig.mode);
        ctx.cameraRig.snap();
        ctx.events.emit('carReset', { position: ctx.vehicle.state.position, yaw: 0, keepScene });
      } finally {
        this.resetting = false;
      }
    };
    ctx.ui.fade(doReset);
    window.setTimeout(doReset, 1500); // watchdog: never get stuck if the fade callback is lost
  }
}

export function toggleFullscreen(): void {
  const d = document as any;
  const el = document.documentElement as any;
  try {
    if (!document.fullscreenElement && !d.webkitFullscreenElement) {
      const req = el.requestFullscreen ?? el.webkitRequestFullscreen;
      const p = req?.call(el, { navigationUI: 'hide' });
      p?.then?.(() => (screen.orientation as any)?.lock?.('landscape').catch(() => {})).catch(() => {});
    } else {
      (document.exitFullscreen ?? d.webkitExitFullscreen)?.call(document);
    }
  } catch {
    /* unsupported (iPhone Safari) */
  }
}
