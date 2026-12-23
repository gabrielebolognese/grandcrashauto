import { CONFIG, type QualityLevel, type QualityPreset } from '../config';
import type { Engine } from './Engine';
import type { EventBus } from './EventBus';
import type { GameEvents } from './events';
import type { SaveStore } from './Save';
import type { SettingsStore } from './Settings';
import { gpuMemory } from './gpuMemory';
import { Governor } from './Governor';

/**
 * Quality presets, first-launch auto-detection (GPU tier + 3 s frame probe) and dynamic resolution (spec §4).
 * Owner: core. Systems read `quality.current` (effective preset incl. user overrides) and listen to 'qualityChanged'.
 */

const LEVELS: QualityLevel[] = ['low', 'medium', 'high'];

export const isMobileDevice = (): boolean =>
  /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent) ||
  (navigator.maxTouchPoints > 1 && /Macintosh/.test(navigator.userAgent)) ||
  (matchMedia('(pointer: coarse)').matches && Math.min(screen.width, screen.height) < 820);

export class Quality {
  level: QualityLevel = 'medium';
  /** Effective preset values (preset + user overrides + Z10 governor steps). Treat as read-only. */
  current: QualityPreset = { ...CONFIG.quality.presets.medium };
  /** Z10: the ungoverned values (preset + user overrides + phone tier): the governor's ceiling. */
  base: QualityPreset = { ...CONFIG.quality.presets.medium };
  /** Z10: auto quality governor (Settings → Graphics → Auto quality). */
  readonly governor = new Governor();
  readonly isMobile = isMobileDevice();
  gpuName = 'unknown';

  private probing = false;
  private probeT = 0;
  private probeFrames = 0;
  private probeMs = 0;
  private slowT = 0;
  private fastT = 0;
  private dynScale = 1;
  /** Z10: the display's frame interval (ms): the best smoothed frame seen, slowly relearned (another monitor). */
  private refreshMs = 1000;
  /** Z10: when the resolution was last raised (warmT) and × dynRes.upAfter after raises that did not hold. */
  private dynUpAt = -1e9;
  private dynWait = 1;
  /** Z10: live recording mode (?rec / F8): the governor rests at step 0. */
  recording = false;
  /** Seconds of simulated play seen so far: the probe and dynamic resolution ignore the warm-up period. */
  private warmT = 0;
  /**
   * Z07: GPU-memory guard steps taken this session (phones: estimate > CONFIG.quality.mobile.gpuBudgetMB): 1 = sun
   * shadow map 512, 2 = + impostor atlas halved (Z10's governor will own the full ladder). Never undone (freed GPU
   * memory doesn't come back reliably on phones).
   */
  memoryDrops = 0;
  private memT = 0;

  constructor(
    private engine: Engine,
    private settings: SettingsStore,
    private save: SaveStore,
    private events: EventBus<GameEvents>,
  ) {
    events.on('settingsChanged', ({ keys }) => {
      if (keys.some((k) => ['quality', 'shadows', 'bloom', 'npcDensity', 'renderScale', 'dynamicResolution', 'postFx'].includes(k))) {
        this.governor.reset('settings');
        this.applyFromSettings();
      }
      if (keys.includes('batterySaver')) this.applyBatterySaver();
      if (keys.includes('autoQuality') && !this.settings.values.autoQuality) this.resetGovernor('auto quality off');
    });
    // Z10: streaming spikes after a teleport / Become / origin shift / state change are not the device's pace
    const gcfg = () => CONFIG.quality.governor;
    const quiet = () => this.governor.quiet(gcfg().quietS);
    events.on('originShift', quiet);
    events.on('carReset', quiet);
    events.on('controlChanged', quiet);
    events.on('stateChanged', quiet);
    // Z10 spectacle priority: a big blast near the camera keeps its full effects for spectacleS
    const blast = (p: { x: number; y: number; z: number }, r: number) => {
      const c = gcfg();
      if (!(r >= c.spectacleR)) return;
      const cam = this.engine.camera.position;
      const dx = p.x - cam.x, dy = p.y - cam.y, dz = p.z - cam.z;
      if (dx * dx + dy * dy + dz * dz <= c.spectacleDist * c.spectacleDist) this.governor.onSpectacle();
    };
    events.on('explosion', (e) => blast(e.position, e.radius));
    events.on('planeExplosion', (e) => !e.replay && blast(e.position, e.radius));
    events.on('damage.hit', (e) => blast(e.input.position, e.input.radius));
    engine.onFilming = (on) => {
      if (on) this.resetGovernor('film');
      else {
        this.governor.quiet(gcfg().quietS); // film frames are not the live pace
        this.applyRenderScale(); // film ran at scale 1: back to the live one
      }
    };
  }

  /** Z10: live recording mode (?rec, F8, `rec on`): every knob back to the preset, and none moves until it ends. */
  setRecording(on: boolean): void {
    if (on === this.recording) return;
    this.recording = on;
    if (on) this.resetGovernor('recording');
    else this.governor.quiet(CONFIG.quality.governor.quietS);
  }

  /** Z10: governed ÷ ungoverned value of a knob (1 = untouched): for owners whose caps come from their own tables. */
  share(field: 'crowdCap' | 'trafficCap' | 'debrisChunks' | 'trails'): number {
    const b = this.base[field];
    return b > 0 ? Math.min(1, this.current[field] / b) : 1;
  }

  /** Render scale now: film = 1, else the user's scale (ceiling) or the dynamic one. */
  private applyRenderScale(): void {
    const s = this.settings.values;
    this.engine.setRenderScale(this.engine.filming ? 1 : s.dynamicResolution ? this.dynScale : s.renderScale);
  }

  /** Initial level before the renderer exists (decides antialias). */
  static initialLevel(save: SaveStore): QualityLevel {
    const forced = new URLSearchParams(location.search).get('quality');
    if (forced && LEVELS.includes(forced as QualityLevel)) return forced as QualityLevel;
    const s = save.data.settings;
    if (s.qualityUserSet) return s.quality;
    return save.data.detectedQuality ?? Quality.guessTier(null);
  }

  /** GPU-tier heuristic from the renderer string. */
  static guessTier(gl: WebGL2RenderingContext | null): QualityLevel {
    const mobile = isMobileDevice();
    let name = '';
    if (gl) {
      const ext = gl.getExtension('WEBGL_debug_renderer_info');
      name = String(ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER)).toLowerCase();
    }
    if (mobile) {
      if (/mali-[gt][0-7]\d\b|mali-4|adreno \(tm\) [2-5]\d\d|adreno [2-5]\d\d|powervr|sgx|videocore/.test(name)) return 'low';
      if (/adreno \(tm\) 6[0-3]\d|adreno 6[0-3]\d|mali-g5\d|mali-g6[0-8]/.test(name)) return 'low';
      return 'medium';
    }
    if (/swiftshader|llvmpipe|software|basic render/.test(name)) return 'low';
    if (/nvidia|geforce|rtx|gtx|radeon rx|radeon pro|apple m\d|apple gpu|arc\b/.test(name)) return 'high';
    return 'medium'; // integrated desktop GPUs (Intel UHD/Iris, Radeon Graphics)
  }

  init(): void {
    const gl = this.engine.renderer.getContext() as WebGL2RenderingContext;
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    this.gpuName = String(ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));
    const forced = new URLSearchParams(location.search).get('quality') as QualityLevel | null;
    const s = this.settings.values;
    if (forced && LEVELS.includes(forced)) {
      this.settings.applyPreset(forced, true);
    } else if (!s.qualityUserSet) {
      const detected = this.save.data.detectedQuality ?? Quality.guessTier(gl);
      if (detected !== s.quality) this.settings.applyPreset(detected, false);
      this.probing = this.save.data.detectedQuality === null; // run the 3 s probe once on first launch
    }
    this.applyFromSettings(true);
    this.applyBatterySaver();
  }

  /** Z07: Settings → Graphics → Battery saver = the engine renders at most CONFIG.quality.batterySaverFps (physics 60 Hz). */
  private applyBatterySaver(): void {
    const on = !!this.settings.values.batterySaver;
    this.engine.setFrameCap(on ? CONFIG.quality.batterySaverFps : 0);
  }

  private applyFromSettings(force = false): void {
    const s = this.settings.values;
    const prevLevel = this.level;
    this.level = s.quality;
    const base = CONFIG.quality.presets[this.level];
    const cap = this.isMobile ? Math.min(base.pixelRatioCap, 1.5) : base.pixelRatioCap;
    // Phones: keep visible triangles under the ~300k mobile budget (SPEC §4) by trimming distance/density knobs that
    // every module reads (measured 420k → target < 300k on Medium in the city). Z07: + every part-4 cap.
    const m = this.isMobile ? CONFIG.quality.mobileScale : null;
    const mob = CONFIG.quality.mobile;
    const n = (v: number, k: number, min = 1) => Math.max(min, Math.round(v * k));
    this.current = {
      ...base,
      pixelRatioCap: cap,
      shadows: s.shadows,
      bloom: s.bloom,
      npcCount: Math.round(base.npcCount * s.npcDensity * (m ? m.npc : 1)),
      ...(m
        ? {
            viewDistance: Math.round(base.viewDistance * m.view),
            chunkRadius: Math.max(1, Math.round(base.chunkRadius * m.view)),
            propDensity: base.propDensity * m.density,
            parkedCarDensity: base.parkedCarDensity * m.density,
            treeDensity: base.treeDensity * m.trees,
            terrainViewDistance: Math.round(base.terrainViewDistance * m.view),
            particleScale: base.particleScale * m.particles,
            // Z07 · mobile tier: phone values of every part-4 cap (lanes read them at use time + on qualityChanged)
            renderScaleMin: Math.min(base.renderScaleMin, mob.renderScaleMin),
            shadowMapSize: Math.min(base.shadowMapSize, mob.shadowMapMax),
            postFx: base.postFx && this.level === 'high',
            antialias: false,
            ragdolls: n(base.ragdolls, m.bodies, 4),
            spawnedCap: n(base.spawnedCap, m.bodies, 4),
            debrisChunks: n(base.debrisChunks, m.effects, 64),
            trails: n(base.trails, m.effects, 4),
            crowdCap: n(base.crowdCap, m.crowd, 8),
            trafficCap: n(base.trafficCap, m.crowd, 4),
            farViewKm: Math.round(base.farViewKm * m.far * 10) / 10,
            impostorAtlasSize: Math.min(base.impostorAtlasSize, mob.impostorAtlasMax),
            shadowDistance: Math.round(base.shadowDistance * m.shadow),
          }
        : {}),
    };
    // Z07 memory guard steps (phones over the GPU budget): smaller sun shadow map, then a smaller impostor atlas
    if (this.memoryDrops >= 1) this.current.shadowMapSize = Math.min(this.current.shadowMapSize, 512);
    if (this.memoryDrops >= 2) this.current.impostorAtlasSize = Math.max(256, Math.min(this.current.impostorAtlasSize, 1024) >> 1);
    // Z10: the ungoverned copy is the governor's ceiling; current = base with the governor's steps on top
    this.base = { ...this.current };
    this.governor.write(this.base, this.current);
    this.engine.postLite = this.governor.postLite;
    this.engine.setPixelRatioCap(cap);
    this.dynScale = Math.min(this.dynScale, s.renderScale);
    this.applyRenderScale();
    this.engine.renderer.shadowMap.enabled = this.current.shadows;
    void force; void prevLevel;
    this.events.emit('qualityChanged', { level: this.level });
  }

  /** Z07: GPU memory budget for this device (MB, 0 = no guard). */
  get gpuBudgetMB(): number {
    const mob = CONFIG.quality.mobile;
    return this.isMobile ? mob.gpuBudgetMB : mob.desktopGpuBudgetMB;
  }

  /** Z07: every guardEveryS real seconds: estimated GPU memory over the budget → one more drop step (max 2). */
  private memoryGuard(realDt: number): void {
    const budget = this.gpuBudgetMB;
    if (!(budget > 0) || this.memoryDrops >= 2 || !gpuMemory.installed) return;
    this.memT += realDt;
    if (this.memT < CONFIG.quality.mobile.guardEveryS) return;
    this.memT = 0;
    const used = gpuMemory.totalMB();
    if (used <= budget) return;
    const c = this.current;
    // step 1 only helps when shadows are on and the map is bigger than 512; else go straight to the atlas
    this.memoryDrops = this.memoryDrops === 0 && c.shadows && c.shadowMapSize > 512 ? 1 : 2;
    console.info(`[quality] GPU memory ≈ ${used.toFixed(0)} MB > ${budget} MB budget → drop step ${this.memoryDrops}`);
    this.applyFromSettings();
  }

  /** Z10: back to step 0 (film mode, Auto quality off): every knob at its preset value again. */
  resetGovernor(why: string): void {
    if (!this.governor.reset(why)) return;
    this.applyGoverned();
  }

  /** Z10: rewrite the governed knobs from base + steps and tell listeners (governed: heavy rebuilds may skip it). */
  private applyGoverned(): void {
    this.governor.write(this.base, this.current);
    this.engine.postLite = this.governor.postLite;
    this.events.emit('qualityChanged', { level: this.level, governed: true, knob: this.governor.lastGroup });
  }

  /** Z10: one governor tick (after dynamic resolution, which is its ladder step 1). */
  private govern(realDt: number, budget: number, pinned: boolean): void {
    const st = this.engine.stats;
    const dynLeft = this.settings.values.dynamicResolution && this.dynScale > this.current.renderScaleMin + 1e-3;
    if (this.governor.update(realDt, st.frameMs, st.jsMs, budget, dynLeft, this.base, pinned)) this.applyGoverned();
  }

  /**
   * Z10: headroom under vsync. A frame never gets shorter than the display's refresh, so on a 60 Hz screen the High
   * preset (budget 18.2 ms, fast below 13.6) could only go down. On budget, at the refresh interval (or the battery
   * saver's cap) and with JS time to spare = worth trying one knob up; a raise that fails backs off.
   */
  private pinnedAtRefresh(realDt: number, budget: number): boolean {
    const c = CONFIG.quality.governor;
    const st = this.engine.stats;
    if (st.frameMs < this.refreshMs) this.refreshMs = st.frameMs;
    else this.refreshMs += (st.frameMs - this.refreshMs) * Math.min(1, realDt / 120);
    const best = Math.max(this.refreshMs, this.engine.minFrameMs);
    return st.frameMs <= budget && st.frameMs <= best * c.pinned && st.jsMs < c.pinnedJs * st.frameMs;
  }

  /** Per-frame: runs the first-launch probe, the dynamic resolution controller and the Z10 governor. */
  update(realDt: number, simulating: boolean): void {
    const ms = realDt * 1000;
    this.memoryGuard(realDt);
    if (simulating) this.warmT += realDt;
    // Ignore the first seconds (streaming, late shader compiles) — measuring them picked too-low presets.
    if (this.warmT < 4) return;
    if (this.probing && simulating) {
      if (ms > 250) return; // single hitch: don't let it skew the probe
      this.probeT += realDt;
      if (this.probeT > 0.5) {
        // skip the first half-second (shader compiles)
        this.probeFrames++;
        this.probeMs += ms;
      }
      if (this.probeT >= CONFIG.quality.probeSeconds + 0.5) this.finishProbe();
      return;
    }
    const s = this.settings.values;
    if (!simulating) return;
    // Z07: under the battery saver's frame cap every frame takes ≥ minFrameMs by design: judge against the cap
    const floor = this.engine.minFrameMs;
    const budget = Math.max(1000 / this.current.targetFps, floor * 1.2);
    const pinned = this.pinnedAtRefresh(realDt, budget);
    const auto = s.autoQuality && !this.recording;
    if (auto) this.govern(realDt, budget, pinned);
    if (!s.dynamicResolution) return;
    // Z10: ladder step 1 ignores streaming spikes like the rest of the ladder
    if (auto && this.governor.isQuiet) {
      this.slowT = this.fastT = 0;
      return;
    }
    const fastBelow = floor > 0 ? floor * 1.06 : budget * CONFIG.quality.dynRes.hysteresis;
    const frameMs = this.engine.stats.frameMs;
    const dr = CONFIG.quality.dynRes;
    if (frameMs > budget) {
      this.slowT += realDt;
      this.fastT = 0;
    } else if (pinned || frameMs < fastBelow) {
      this.fastT += realDt;
      this.slowT = 0;
    } else {
      this.slowT = Math.max(0, this.slowT - realDt);
      this.fastT = Math.max(0, this.fastT - realDt);
    }
    if (this.slowT > dr.downAfter && this.dynScale > this.current.renderScaleMin) {
      if (auto && this.governor.cpuFirst(this.base)) return; // CPU-bound: fewer pixels would not help
      const gc = CONFIG.quality.governor;
      this.dynWait = this.warmT - this.dynUpAt < gc.retryS ? Math.min(gc.upWaitMax, this.dynWait * 2) : 1;
      this.dynScale = Math.max(this.current.renderScaleMin, this.dynScale - dr.step);
      this.engine.setRenderScale(this.dynScale);
      this.slowT = 0;
      if (auto) this.governor.noteResolution('down', frameMs, this.dynScale);
    } else if (this.fastT > dr.upAfter * this.dynWait && this.dynScale < s.renderScale && this.governor.step === 0) {
      // Z10: reverse order: the governor's knobs come back before the resolution
      this.dynScale = Math.min(s.renderScale, this.dynScale + dr.step * 0.5);
      this.engine.setRenderScale(this.dynScale);
      this.fastT = 0;
      this.dynUpAt = this.warmT;
      if (auto) this.governor.noteResolution('up', frameMs, this.dynScale);
    }
  }

  private finishProbe(): void {
    this.probing = false;
    const avg = this.probeMs / Math.max(1, this.probeFrames);
    const fps = 1000 / avg;
    let idx = LEVELS.indexOf(this.level);
    // Z07: the battery saver caps the frame rate on purpose: don't read its 30 fps as a slow device
    const capFps = this.engine.minFrameMs > 0 ? 1000 / this.engine.minFrameMs : Infinity;
    const target = Math.min(this.current.targetFps, capFps);
    if (fps < target * 0.8 && idx > 0) idx--;
    else if (!this.isMobile && fps > 57 && idx < 2 && this.level !== 'low') idx++;
    const level = LEVELS[idx];
    console.info(`[quality] probe ${fps.toFixed(1)} fps on ${this.gpuName} → ${level}`);
    this.save.update((d) => (d.detectedQuality = level));
    if (level !== this.level && !this.settings.values.qualityUserSet) this.settings.applyPreset(level, false);
  }
}
