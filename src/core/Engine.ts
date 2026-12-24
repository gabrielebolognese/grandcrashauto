import * as THREE from 'three';
import { CONFIG } from '../config';
import type { Perf } from './Perf';
import { installShadowDepthVariants } from './shadowDepth';
import { installMaterialVariants } from './materialVariants';
import { tickPools } from './InstancedPool';
import { keepUpdateRanges } from './nogc';
import { gpuMemory, installGpuMemory } from './gpuMemory';

/**
 * Renderer + main loop (spec §14). Owner: core.
 *  - Fixed-step simulation at CONFIG.physics.hz with render interpolation (alpha).
 *  - timeScale slows game time (explosion slow-mo) without changing the physics step size.
 *  - Pauses automatically while the tab is hidden.
 *  - `view` is what gets rendered: the main world scene by default; the garage swaps in its own scene/camera.
 *  - `post` (set by the environment module) renders the main scene with post-processing (bloom) when present.
 */

export interface RenderView {
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
}

export interface PostProcessor {
  render(dt: number): void;
  setSize(width: number, height: number, pixelRatio: number): void;
  dispose(): void;
  /** Z10: the governor's post step: skip the costly passes (bloom) but keep the same targets (no recompile). */
  lite?: boolean;
}

export interface FrameStats {
  fps: number;
  frameMs: number; // smoothed real frame time
  jsMs: number; // Z10: smoothed JS time of a frame (fixed steps + update + render submit)
  calls: number;
  triangles: number;
  renderScale: number;
  pixelRatio: number;
}

export class Engine {
  readonly canvas: HTMLCanvasElement;
  readonly renderer: THREE.WebGLRenderer;
  /** The main world scene and camera. */
  readonly scene = new THREE.Scene();
  readonly camera: THREE.PerspectiveCamera;
  view: RenderView;
  post: PostProcessor | null = null;

  timeScale = 1;
  /** Seconds of game time elapsed (scaled). */
  time = 0;
  /** Last real frame delta (unscaled, clamped). */
  realDt = 1 / 60;
  /** Z02-b: consecutive smooth frames (interval < max(CONFIG.ui.fadeSettleMs, 1.8 × the normal pace)): covers
   * (teleport warp, reset fade) wait for a few before they reveal the new scene. */
  calmFrames = 0;
  /** Z02-b: the normal frame interval (ms, slow average over frames under 100 ms). */
  paceMs = 1000 / 60;
  frame = 0;
  readonly stats: FrameStats = { fps: 60, frameMs: 16.7, jsMs: 4, calls: 0, triangles: 0, renderScale: 1, pixelRatio: 1 };

  /** Called every fixed tick (game logic + physics). */
  onFixed: (dt: number) => void = () => {};
  /** Called every rendered frame. dt = scaled game dt, alpha = interpolation factor. */
  onUpdate: (dt: number, alpha: number, realDt: number) => void = () => {};

  private running = false;
  private rafId = 0;
  private last = 0;
  private acc = 0;
  private renderScale = 1;
  private pixelRatioCap = 1.5;
  private width = 1;
  private height = 1;
  private hidden = false;
  private dpr = 0;
  /** Agent mode: keep simulating while hidden / when rAF stalls (worker clock). */
  private keepAlive = false;
  private lastTickAt = 0;
  /** When the last tick returned (keepRunning: the clock leaves a gap after a slow frame). */
  private lastTickEnd = 0;
  private clock: Worker | null = null;
  /** Film mode (scripts/film.mjs): the loop stops ticking by itself; filmStep(dt) advances exactly dt and renders. */
  filming = false;
  /**
   * FR-0008: true during the sub-ticks of a film frame that are not drawn (filmStep below 30 fps). They belong to the
   * film frame that is drawn after them: `frame` counts drawn film frames.
   */
  filmPartial = false;
  /** T2 hook (FR-0009): the running film step is played but not drawn (fast preroll). */
  private filmUndrawn = false;
  /** T2 hook (FR-0009): steps were left undrawn: their buffer uploads still wait for the next drawn frame. */
  private uploadsWait = false;
  /** Z02: running average cost of one fixed step (systems + physics, ms): the adaptive sub-step cap reads it. */
  stepMs = 1;
  /** Z05: sub-steps per frame allowed by the physics budget's death-spiral guard (99 = no limit from it). */
  subStepCap = 99;
  /** Z01: ctx.perf (Game sets it). While perf.enabled every tick pushes its timings (fixed, update, render submit). */
  perf: Perf | null = null;
  /**
   * Z02: the render target the main scene was last rendered into with the main camera (null = the screen; the bloom
   * chain renders into its own target), undefined before the first frame. Shader programs differ between the two
   * (tone mapping + output colour space), so core/warm.ts compiles with the same kind of target bound.
   */
  sceneTarget: THREE.WebGLRenderTarget | null | undefined = undefined;
  /** Z03: drawn after every frame (the ?xray overlay; debug only), after stats were read. */
  afterRender: (() => void) | null = null;
  /**
   * Z07: battery saver frame cap. > 0 = animation frames closer than this to the last rendered one are skipped (a
   * 60 Hz screen renders every 2nd, 120 Hz every 4th): ≤ 30 Hz rendering while the fixed 60 Hz physics just runs 2
   * steps per frame. 0 = every frame. Set through `setFrameCap(fps)` (Quality applies settings.batterySaver).
   */
  minFrameMs = 0;
  /** Z07: rAF callbacks skipped by the frame cap (total). */
  capSkips = 0;
  /** Z07: the WebGL context is lost: the loop does nothing until the page reloads (UI shows "Tap to restore"). */
  contextLost = false;
  /** Z07: called once when the context is lost (UI's overlay); the event's default is already prevented. */
  onContextLost: (() => void) | null = null;

  constructor(container: HTMLElement, antialias: boolean) {
    this.canvas = document.createElement('canvas');
    this.canvas.id = 'game-canvas';
    container.appendChild(this.canvas);
    this.renderer = new THREE.WebGLRenderer({
      canvas: this.canvas,
      antialias,
      powerPreference: 'high-performance',
      stencil: false,
      alpha: false,
    });
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = CONFIG.env.exposure;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;
    this.renderer.info.autoReset = false;
    // Z02-b: no per-frame program switching of materials shared by mesh kinds / drawn twice (transparent DoubleSide),
    // nor (Z02-c) of custom / per-caster shadow depth materials …
    installMaterialVariants(this.renderer);
    // … nor of three's shared shadow depth material (Z02 / Z02-c). Installed second = the OUTER wrapper: it replaces that
    // material before materialVariants sees the draw (its substitutes are marked stable there).
    installShadowDepthVariants(this.renderer);
    // Z07: GPU memory bookkeeping (texture / buffer / renderbuffer bytes) for the phone budget + `gpu` command
    installGpuMemory(this.renderer.getContext() as WebGL2RenderingContext, antialias);
    // Z07: context loss (phones under memory pressure, GPU resets): keep the page, stop the loop, let the UI offer a
    // reload that resumes from a bookmark (three's own handler only flags its state; restoring every custom GPU
    // resource in place is not something this game can do reliably, so we never try)
    this.canvas.addEventListener(
      'webglcontextlost',
      (e) => {
        e.preventDefault();
        if (this.contextLost) return;
        this.contextLost = true;
        gpuMemory.reset();
        try {
          this.onContextLost?.();
        } catch (err) {
          console.error('[engine] onContextLost', err);
        }
      },
      false,
    );

    this.camera = new THREE.PerspectiveCamera(CONFIG.camera.fov, 1, CONFIG.camera.near, CONFIG.camera.far);
    this.scene.add(this.camera);
    // Z02: remember where the main scene really renders (screen or the post chain's target): see sceneTarget
    // (Scene.onBeforeRender gets the render target as its 4th argument; the typings reuse Object3D's signature)
    this.scene.onBeforeRender = (_r, _s, cam, target) => {
      if (cam === this.camera) this.sceneTarget = (target as unknown as THREE.WebGLRenderTarget | null) ?? null;
    };
    this.view = { scene: this.scene, camera: this.camera };

    window.addEventListener('resize', () => this.resize());
    window.visualViewport?.addEventListener('resize', () => this.resize());
    document.addEventListener('visibilitychange', () => {
      this.hidden = document.hidden;
      this.last = performance.now();
      this.acc = 0;
    });
    this.resize();
  }

  static supportsWebGL2(): boolean {
    try {
      const c = document.createElement('canvas');
      return !!c.getContext('webgl2');
    } catch {
      return false;
    }
  }

  get size(): { width: number; height: number } {
    return { width: this.width, height: this.height };
  }

  setPixelRatioCap(cap: number): void {
    this.pixelRatioCap = cap;
    this.applyPixelRatio();
  }

  /** 0.5..1 multiplier on top of the capped device pixel ratio (dynamic resolution). */
  /** Z07: cap rendered frames per second (0 = no cap). Physics keeps its fixed 60 Hz step. */
  setFrameCap(fps: number): void {
    this.minFrameMs = fps > 0 ? 1000 / fps : 0;
  }

  setRenderScale(scale: number): void {
    const s = Math.min(1, Math.max(0.4, scale));
    if (Math.abs(s - this.renderScale) < 0.001) return;
    this.renderScale = s;
    this.applyPixelRatio();
  }

  getRenderScale(): number {
    return this.renderScale;
  }

  private applyPixelRatio(): void {
    const pr = Math.min(window.devicePixelRatio || 1, this.pixelRatioCap) * this.renderScale;
    this.renderer.setPixelRatio(pr);
    this.renderer.setSize(this.width, this.height, false);
    this.post?.setSize(this.width, this.height, pr);
    this.stats.pixelRatio = pr;
    this.stats.renderScale = this.renderScale;
  }

  resize(): void {
    const w = Math.max(1, window.innerWidth);
    const hh = Math.max(1, window.innerHeight);
    const dpr = window.devicePixelRatio || 1;
    // spurious resize events (same size): re-setting the canvas size would wipe the frame on screen
    if (w === this.width && hh === this.height && dpr === this.dpr) return;
    this.dpr = dpr;
    this.width = w;
    this.height = hh;
    this.canvas.style.width = this.width + 'px';
    this.canvas.style.height = this.height + 'px';
    for (const cam of new Set([this.camera, this.view.camera])) {
      cam.aspect = this.width / this.height;
      cam.updateProjectionMatrix();
    }
    this.applyPixelRatio();
  }

  setView(view: RenderView | null): void {
    this.view = view ?? { scene: this.scene, camera: this.camera };
    this.view.camera.aspect = this.width / this.height;
    this.view.camera.updateProjectionMatrix();
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.last = performance.now();
    const loop = (now: number) => {
      if (!this.running) return;
      this.rafId = requestAnimationFrame(loop);
      if (this.filming) return;
      // Z07 battery saver: skip this animation frame when the next one is closer to the cap (2 ms of rAF jitter
      // tolerance: a 60 Hz display then renders exactly every second frame, 33.3 ms apart)
      if (this.minFrameMs > 0 && now - this.last < this.minFrameMs - 2) {
        this.capSkips++;
        return;
      }
      this.tick(now);
    };
    this.rafId = requestAnimationFrame(loop);
  }

  /**
   * Agent mode: keep the game running when the browser stops sending animation frames (window behind other windows,
   * minimised): a worker clock ticks the loop whenever requestAnimationFrame has stalled for > 30 ms.
   * TODO-Z04-b: ONE clock message in flight (the worker waits for our answer). A free-running 16 ms interval queued ticks
   * faster than slow frames (> 30 ms) could run them: the backlog only grew and page commands never got their turn.
   */
  keepRunning(): void {
    if (this.clock) return;
    this.keepAlive = true;
    try {
      const src = 'onmessage = function () { setTimeout(function () { postMessage(0); }, 10); }; postMessage(0);';
      this.clock = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
      this.clock.onmessage = () => {
        const now = performance.now();
        try {
          if (this.running && !this.filming && now - this.lastTickAt > Math.max(30, this.minFrameMs + 6) && now - this.lastTickEnd > 12) this.tick(now);
        } finally {
          this.clock?.postMessage(0);
        }
      };
    } catch {
      /* no workers: rAF only */
    }
  }

  /** Film mode on/off: frame-exact offline rendering at full resolution (every step = exactly dt of game time). */
  /** Z10: told when film mode starts / stops (the quality governor restores every knob for recordings). */
  onFilming: ((on: boolean) => void) | null = null;
  /** Z10: quality governor's post step (bloom pass skipped). */
  postLite = false;

  setFilming(on: boolean): void {
    this.filming = on;
    this.onFilming?.(on);
    if (on) this.setRenderScale(1);
    this.last = performance.now();
    this.acc = 0;
  }

  /**
   * Film mode: advance exactly dt seconds (fixed steps + update) and render one frame.
   * FR-0008: a frame longer than 1/30 s runs as several whole ticks of ≤ 1/30 s and only the last one is drawn, so a
   * 10 fps rehearsal plays like the 30 fps take: every physics step runs, dt clamps in features don't bite, and what
   * waits for "calm" frames (the teleport warp: < fadeSettleMs) doesn't sit out its full maximum wait.
   * T2 hook (FR-0009): draw = false plays the same step without rendering it (fast preroll).
   */
  filmStep(dt: number, draw = true): void {
    if (!this.filming || !(dt > 0)) return;
    const n = Math.max(1, Math.ceil(dt * 30 - 0.01));
    const ms = (dt * 1000) / n;
    // T6 hook (FR-0027): the tick length as an exact number (1/30 s from 10 fps = 1/30 s from 30 fps, to the last bit)
    const per = Math.round(n / dt);
    const tickS = Math.abs((per * dt) / n - 1) < 1e-6 ? 1 / per : dt / n;
    this.filmUndrawn = !draw;
    try {
      for (let i = 0; i < n; i++) {
        this.filmPartial = i < n - 1;
        keepUpdateRanges(i > 0 || this.uploadsWait); // nothing was uploaded since the previous sub-tick: its partial uploads must survive
        this.onFilmTick?.();
        this.tick(this.last + ms, i > 0, tickS);
      }
    } finally {
      this.filmPartial = false;
      this.filmUndrawn = false;
      this.uploadsWait = !draw;
      keepUpdateRanges(false);
    }
  }

  stop(): void {
    this.running = false;
    cancelAnimationFrame(this.rafId);
  }

  /** T2 hook (FR-0029): after the update of a film step's last tick, before its picture (src/features/filming/Take.ts). */
  onFilmSim: (() => void) | null = null;
  /**
   * T2 hook (FR-0031): after EVERY tick, film or live, once its picture (if any) is drawn: the replay tape records the
   * scene here (src/features/scenetape). drawn = this tick was rendered.
   */
  onTicked: ((drawn: boolean) => void) | null = null;
  /** T6 hook (FR-0027): before every film tick (seeded takes: src/core/take.ts). */
  onFilmTick: (() => void) | null = null;
  /** T6 hook (FR-0027): a seeded take starts: no left-over step fraction, the game clock on a round 10 minutes. */
  filmAlign(): void {
    this.acc = 0;
    this.time = Math.max(600, Math.ceil(this.time / 600) * 600);
  }

  /** sameFrame: a later sub-tick of one film frame (FR-0008). filmS: exact length of a film tick (FR-0027). */
  private tick(now: number, sameFrame = false, filmS = 0): void {
    if (this.contextLost) {
      this.last = now;
      return;
    }
    if (this.hidden && !this.keepAlive) {
      this.last = now;
      return;
    }
    this.lastTickAt = performance.now();
    const perf = this.perf;
    const timing = perf !== null && perf.enabled;
    const t0 = timing ? this.lastTickAt : 0;
    const rawMs = now - this.last; // Z01: the real frame interval (unclamped: hitches count)
    if (timing) perf.tickStart(Math.max(0, Math.min(5000, rawMs))); // Z02: the interval that ended = the last tick's work
    const realDt = filmS > 0 ? filmS : Math.min(0.1, Math.max(0, (now - this.last) / 1000));
    this.calmFrames = rawMs < Math.max(CONFIG.ui.fadeSettleMs, this.paceMs * 1.8) ? this.calmFrames + 1 : 0;
    // Z09-d: a slow but steady machine (6–10 fps under load, phones) learns its pace too, slowly, so "calm" exists
    // there (else every warp waits its full maxWait: 3 s counted at ≤ 0.1 s a frame = 4.5 s real at 7 fps)
    if (rawMs < 100) this.paceMs += (rawMs - this.paceMs) * 0.02;
    else this.paceMs += (Math.min(rawMs, 250) - this.paceMs) * 0.005;
    this.last = now;
    this.realDt = realDt;
    if (!sameFrame) this.frame++;

    // Smoothed frame stats.
    const ms = realDt * 1000;
    this.stats.frameMs += (ms - this.stats.frameMs) * 0.05;
    this.stats.fps = 1000 / Math.max(1, this.stats.frameMs);

    const fixed = 1 / CONFIG.physics.hz;
    const scaled = realDt * this.timeScale;
    this.acc += scaled;
    let steps = 0;
    // Z02: adaptive sub-step cap: as many steps as the running cost of one step fits in CONFIG.physics.stepBudgetMs
    // (at least 1, at most maxSubSteps; film mode runs them all whatever maxSubSteps says, it must advance exactly dt)
    const maxSteps = this.filming ? 60 : Math.min(CONFIG.physics.maxSubSteps, this.subStepCap);
    // Z07-b: the budget is per 60 Hz frame; under a frame cap (battery saver 30 fps) a frame carries 2+ steps by
    // design, so the budget scales with it (else a 40 ms frame lost its 3rd step: tour 52.6 steps / s, not 60)
    const budget = CONFIG.physics.stepBudgetMs * Math.max(1, this.minFrameMs * 0.06);
    const cap = this.filming || !(budget > 0) ? maxSteps : Math.max(1, Math.min(maxSteps, Math.floor(budget / Math.max(0.25, this.stepMs))));
    const tf0 = performance.now();
    const guard = !this.filming && budget > 0;
    let over = false;
    const due = this.filming ? fixed - 1e-7 : fixed; // FR-0027: rounding never moves a film step to the next tick
    while (this.acc >= due && steps < cap) {
      this.onFixed(fixed);
      this.acc -= fixed;
      steps++;
      // Z02-b: the running average reacts a frame late; a step that suddenly got expensive (explosion debris, a
      // reset, an arrival) must not be followed by 3 more in the same frame (BEFORE tour: 4 × 24 ms = 116 ms frames)
      if (guard && this.acc >= fixed && performance.now() - tf0 > budget) {
        over = true;
        break;
      }
    }
    if (steps > 0) this.stepMs += ((performance.now() - tf0) / steps - this.stepMs) * 0.25;
    if (steps >= cap || over) this.acc = Math.min(this.acc, fixed);
    const alpha = Math.max(0, this.acc / fixed);
    this.time += scaled;
    const t1 = timing ? performance.now() : 0;

    this.onUpdate(scaled, alpha, realDt);
    // T2 hook (FR-0029): the film step is simulated, its picture comes next: its sound starts rendering meanwhile
    if (this.onFilmSim !== null && this.filming && !this.filmPartial) this.onFilmSim();
    const t2 = timing ? performance.now() : 0;
    if (this.filmUndrawn) {
      // T2 hook (FR-0009): no picture, but the world matrices a render refreshes (muzzles, raycasts, event projection)
      if (!this.filmPartial) {
        if (this.view.scene.matrixWorldAutoUpdate) this.view.scene.updateMatrixWorld();
        if (this.view.camera.parent === null) this.view.camera.updateMatrixWorld();
      }
    } else if (!this.hidden && !this.filmPartial) this.render(scaled);
    if (this.onTicked !== null) this.onTicked(!this.filmUndrawn && !this.hidden && !this.filmPartial); // T2 hook (FR-0031)
    const tEnd = performance.now();
    this.lastTickEnd = tEnd;
    this.stats.jsMs += (tEnd - this.lastTickAt - this.stats.jsMs) * 0.05; // Z10: CPU- vs GPU-bound
    if (timing && perf.enabled) {
      const t3 = tEnd;
      perf.frame(Math.max(0, Math.min(5000, rawMs)), t1 - t0, steps, t2 - t1, t3 - t2, this.stats.calls, this.stats.triangles);
    }
  }

  /** T2 hook (FR-0029): real ms spent in render() since boot (the recorder's timing splits a film step into sim / draw). */
  renderMs = 0;

  render(dt = 0): void {
    const t0 = performance.now();
    tickPools(this.camera); // Z03: InstancedPool uploads / distance bands, right before the frame is drawn
    this.renderer.info.reset();
    if (this.post && this.view.scene === this.scene) {
      if (this.post.lite !== this.postLite) this.post.lite = this.postLite;
      this.post.render(dt);
    }
    else this.renderer.render(this.view.scene, this.view.camera);
    this.stats.calls = this.renderer.info.render.calls;
    this.stats.triangles = this.renderer.info.render.triangles;
    if (this.afterRender !== null) this.afterRender();
    this.renderMs += performance.now() - t0;
  }
}

/** Recursively dispose geometries, materials and textures of an object tree. */
export function disposeObject(root: THREE.Object3D): void {
  root.traverse((o) => {
    const m = o as THREE.Mesh;
    if (m.geometry) m.geometry.dispose();
    const mat = (m as any).material as THREE.Material | THREE.Material[] | undefined;
    if (mat) for (const mm of Array.isArray(mat) ? mat : [mat]) disposeMaterial(mm);
  });
}

export function disposeMaterial(mat: THREE.Material): void {
  for (const v of Object.values(mat)) if (v instanceof THREE.Texture) v.dispose();
  mat.dispose();
}
