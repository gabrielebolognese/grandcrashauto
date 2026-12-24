import * as THREE from 'three';
import { CONFIG } from '../../config';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { GameContext, IEnvironment, WeatherKind, WeatherState } from '../../game/contracts';
import { applyDust, applyWeather, dustColor, makePalette, samplePalette, type Palette } from './atmosphere';
import { AmbientParticles, type ParticleWant } from './AmbientParticles';
import { DEFAULT_WEATHER } from '../../terrain/biomes/define';
import { biomeIndexOf, BIOMES } from '../../terrain/biomes/registry';
import type { BiomeDef, BiomeSky } from '../../terrain/biomes/types';
import { Clock } from './Clock';
import { Clouds } from './Clouds';
import { CloudDeck } from './CloudDeck';
import { CloudFlight } from './cloudFlight';
import { Spectacle } from './spectacle/Spectacle';
import { Biolum } from './biolum';
import { warmMaterials, type WarmItem } from '../../core/warm';
import { Lightning } from './Lightning';
import { Ocean } from './Ocean';
import { BloomPost, TurboDirect } from './Post';
import { Precip } from './Precip';
import { Scenery } from './Scenery';
import { ScreenFx } from './ScreenFx';
import { SKY_UNIFORMS } from './shaders';
import { Sky } from './Sky';
import { Weather, type WeatherSnapshot } from './Weather';
import { EnvHolds } from './holds';
import { patchMaterial as patchWet, puddleMask, WET_UNIFORMS, type PatchKind } from './wet';
import { WATER_COLORS } from './waterColors';
import { SEA_ICE, SEA_ICE_UNIFORMS } from './seaIce';
import { sstep as sstep01 } from '../../terrain/gen/noise';
import { activeBodyAt, lakeName, seaBody } from '../../terrain/gen/water';
import { lakeAt } from '../../terrain/gen/height';
import { seaSigned } from '../../terrain/gen/geo';
import { wetlandAny } from '../../terrain/gen/waterGlow';
import { wetlandAt } from '../../terrain/gen/wetland';
import { hasSkyPreset, SkyOverride, type SkyOverrideHandle, type SkyStateView } from './skyOverride';
import './api';
import { len2 } from '../../core/math';
import { registerCameraFollower } from '../../camera/pip/followers';

/**
 * Environment (SPEC §5 look/water, PART2 ocean & altitude, PART3 §5 day/night + §6 weather + §7 turbo post).
 * Sole writer of GLOBAL_UNIFORMS (except uOrigin). Owns: sky dome, sun/moon directional light (ONE light, shadows
 * follow the focus with texel snapping), hemisphere light, PMREM env map (refreshed every few game minutes / on
 * weather change — never per frame), fog + camera near/far (visibility), clouds, ocean, distant islands, rain/snow,
 * lightning, screen drops, wet/snow material patch, bloom + turbo post.
 *
 * Draw calls: sky 1 + ocean 1 + clouds 1 + scenery 1 (+ precip 1, lightning 1, screen overlay 1 when active).
 */

const UP = new THREE.Vector3(0, 1, 0);
const _col = new THREE.Color();

/** GLSL-style smoothstep that also works for descending edges (THREE.MathUtils.smoothstep does not). */
function sstep(x: number, e0: number, e1: number): number {
  const t = THREE.MathUtils.clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
}
const DAY_SUN_INTENSITY = 3.3; // GLOBAL_UNIFORMS.uSunColor is normalised to ≈1 for the full day sun
const WEATHER_KINDS: WeatherKind[] = ['clear', 'fewClouds', 'cloudy', 'overcast', 'lightRain', 'heavyRain', 'storm', 'fog', 'snow', 'sandstorm'];
/** ABSOLUTE point inside a bounds rectangle (edges included). */
const inRect = (x: number, z: number, b: { minX: number; maxX: number; minZ: number; maxZ: number }): boolean => x >= b.minX && x <= b.maxX && z >= b.minZ && z <= b.maxZ;

/** G10 hold owner of the flat worlds (G07). */
const FLAT_OWNER = 'flatworld';

export class Environment implements IEnvironment {
  readonly name = 'env';
  readonly sun = new THREE.DirectionalLight(0xfff1dc, DAY_SUN_INTENSITY);
  nightFactor = 0;
  envMap: THREE.Texture | null = null;
  readonly wind = GLOBAL_UNIFORMS.uWind.value;
  /**
   * T7-N04 · the camera under the water, written every frame by the abyss feature (k = 0 → nothing happens here):
   * k 0..1 blend, `far` fog distance (m), `light` sun / sky multiplier, `color` the water tint (linear), `glow`
   * biolum glow added to the tint (F18). Applied at the end of update(): fog, background, light, the sky dome / clouds
   * hidden, the ocean drawn from below (Snell's window). No light add / remove, no recompiles.
   */
  readonly underwater = { k: 0, far: 120, light: 1, color: new THREE.Color(0x0b4f5e) };
  private uwHid = false;

  private hemi = new THREE.HemisphereLight(0xbfe0ff, 0x8a86b0, 1);
  private fog = new THREE.Fog(0xcfe6f0, 60, 400);
  private clock = new Clock();
  private weatherSim: Weather;
  private skyDome: Sky | null = null;
  private ocean: Ocean | null = null;
  private clouds: Clouds | null = null;
  // F17 (T7): fly through clouds: wisps, turbulence, tunnels, storm cells, the sea of clouds
  private deck: CloudDeck | null = null;
  private flight: CloudFlight | null = null;
  // F16 (T7): sky spectacle (aurora, meteors, eclipses, rainbows, god rays, comet)
  private show: Spectacle | null = null;
  // F18 (T7): bioluminescent seas
  private bio: Biolum | null = null;
  private scenery: Scenery | null = null;
  private precip: Precip | null = null;
  private lightning: Lightning | null = null;
  private screen: ScreenFx | null = null;
  private bloomPost: BloomPost | null = null;
  private turboPost: TurboDirect | null = null;
  private pmrem: THREE.PMREMGenerator | null = null;
  private envRT: THREE.WebGLRenderTarget | null = null;
  private captureScene = new THREE.Scene();
  private applied = new Set<THREE.Scene>();
  private unsubs: (() => void)[] = [];

  private pal = makePalette();
  /** T2 hook (G10): real ms of the last setTime (dial drag / glide) and of the last refresh: ≤ 2 refreshes/s then. */
  private scrubAt = -1e9;
  private envRealAt = -1e9;
  private envKey = { hours: -99, cover: -1, fog: -1, time: -99, sun: new THREE.Vector3(), zenith: new THREE.Color(-1, -1, -1), horizon: new THREE.Color(-1, -1, -1), light: new THREE.Color(-1, -1, -1) };
  private saveTimer = 0;
  private focus = new THREE.Vector3();
  private lightDir = new THREE.Vector3(0.5, 0.8, 0.3).normalize();
  private seabedReady = false;
  private whiteout = 0;
  private flash = 0;
  private nextStrike = 8;
  private turbo = 0;
  private visibility = 3000;
  private dawnMist = 0;
  private qLevel = 1;
  private v1 = new THREE.Vector3();
  private v2 = new THREE.Vector3();
  private v3 = new THREE.Vector3();
  private v4 = new THREE.Vector3();
  private camAbs = new THREE.Vector3();
  private c1 = new THREE.Color();
  private c2 = new THREE.Color();
  private c3 = new THREE.Color();
  // W03 · the camera biome's fog / water / visibility / particles (smoothed), and its sky data for W07
  private particles: AmbientParticles | null = null;
  private bFog = new THREE.Color(0xcfe6f0);
  private bFogK = 0;
  private bFar = 1;
  /** W04: the camera biome's fog distance multiplier (the horizon haze e-folding follows it). */
  get biomeDistanceMul(): number {
    return this.bFar;
  }
  private bWaterK = 0;
  private bWaves = 1;
  /** B10: the camera biomes' water opacity depth × (murky swamp water 0.35 / 1.4). */
  private bClear = 1;
  private bDeep = new THREE.Color();
  private bMid = new THREE.Color();
  private bShallow = new THREE.Color();
  private bTmp = new THREE.Color();
  private bTmp2 = new THREE.Color();
  /** O01 · liquid light (ASK-T4 B26): Σ w × water.glow and Σ w × shallow × glow of the camera mix, smoothed. */
  private bGlowT = new THREE.Color();
  private readonly glowView = { level: 0, color: new THREE.Color(0, 0, 0) };
  get waterGlow(): { readonly level: number; readonly color: THREE.Color } {
    return this.glowView;
  }
  private bDef: BiomeDef | null = null;
  private bWeight = 0;
  /** B03: an ambient-particle override (the crown fire's embers) and its weight 0..1; null = the camera biome's. */
  private pOverride: ParticleWant | null = null;
  private pOverrideW = 0;
  /** W03: the camera biome's sky data (W07's SkyOverride resolves every biome's sky itself; kept for readers). */
  biomeSky: BiomeSky | null = null;
  // ── G10 time & weather holds + G07 flat worlds (T3 owns this since ASK-T2-mxq511zp: was T2's marked hook) ──
  private readonly holds = new EnvHolds();
  /** In a flat world (G07): not on Earth (no sea, no biome under you, its hour and weather held). */
  private flat = false;
  private flatFog = new THREE.Color();
  private flatFogOn = false;
  /** Earth's weather while you are in a flat world: put back exactly on the way home. */
  private earthWeather: WeatherSnapshot | null = null;
  /** settleWeather: the sim as it was before each owner's first settle (+ on which world), put back on release. */
  private readonly settleSnaps = new Map<string, { snap: WeatherSnapshot; flat: boolean }>();
  private readonly profileView: { profile: 'earth' | 'flat'; kind: string | null } = { profile: 'earth', kind: null };
  // O01 · the active water body (the ocean grid's level + mask), rain bursts, hot-spot steam
  private waterT = 0;
  private water = { id: 'sea', kind: 'sea' as 'sea' | 'lake', level: 0, name: 'Sea' };
  private pendingLake: import('../../terrain/gen/height').Lake | null = null;
  private burst = 0;
  private burstRate = 0;
  private steamT = 0;
  private hotTmp = [new THREE.Vector4(), new THREE.Vector4(), new THREE.Vector4(), new THREE.Vector4()];

  // ── W07 · biome skies & perpetual night (skyOverride.ts): weights, palette / light mix, effective weather ──
  private override: SkyOverride;
  /** The EFFECTIVE local weather (world sim + biome-sky floors / ceilings): what you see, grip, rain sound. */
  private eff: WeatherState;
  private lastCamAbs = new THREE.Vector3(NaN, 0, NaN);
  private camJumped = false;
  private agl = 0;
  private worldLight = new THREE.Vector3(0, 1, 0);
  /** E03 owns ambient storm lightning when true (env's scheduler stays quiet; W07's extra strikes go through E03). */
  suppressAmbientLightning = false;
  private extFlash = 0;
  private extRate = 1;
  private extColor = new THREE.Color(0.75, 0.8, 1.0);
  private nextExtra = 2;
  private static readonly FLASH_TINT = new THREE.Color(0.75, 0.8, 1.0);
  /** W07: max(world storm, Σ preset weight × storm floor): drives the lightning schedulers (E03, B25). */
  get stormEffective(): number {
    return Math.max(this.weatherSim.state.storm, this.override.stormFloor);
  }
  /** W07: strike-rate multiplier of the active sky presets (storm 3.5). */
  get lightningRate(): number {
    return this.override.lightningRate;
  }
  /**
   * H07 (IEnvironment.cloudHole, declared by hero-orb): punch a cloud-free disc of radius r (m) centred at the ABSOLUTE
   * point (ax, az): the blast front clears it in ~1.2 s (rim clouds shoved out into a wall), then it closes over
   * `seconds`. 2 holes at most (shader uniforms, no recompile).
   */
  cloudHole(ax: number, az: number, r: number, seconds = 60): void {
    this.clouds?.addHole(ax, az, r, seconds);
  }
  /** F17: the fly-through-clouds pieces (the `clouds` command / agent state read them). */
  get cloudFlight(): CloudFlight | null {
    return this.flight;
  }
  get cloudDeck(): CloudDeck | null {
    return this.deck;
  }
  get cloudField(): Clouds | null {
    return this.clouds;
  }
  /** F16: the sky spectacle (the `aurora` / `meteors` / `eclipse` / `rainbow` / `godrays` / `comet` commands). */
  get spectacle(): Spectacle | null {
    return this.show;
  }
  /** F18: bioluminescent seas (the `biolum` command). */
  get biolum(): Biolum | null {
    return this.bio;
  }
  /** F17 → E03: is the LOCAL point inside a storm cell (× 2 strike attraction)? */
  insideStormCell(p: THREE.Vector3): boolean {
    return this.flight?.insideCell(p) ?? false;
  }
  /** H07: open cloud holes (absolute x/z, current radius) and `clear` for the `cloudhole` command. */
  cloudHoles(clear = false): { x: number; z: number; r: number }[] {
    if (clear) this.clouds?.clearHoles();
    return this.clouds?.holeState() ?? [];
  }
  /** W07: external flashes (strikes, bolides, blasts) light sky, clouds, sun and hemi like lightning; `color` tints. */
  addFlash(peak: number, decayS = 0.45, color?: THREE.ColorRepresentation): void {
    const p = Math.min(1, Math.max(0, peak));
    if (p > this.extFlash) {
      this.extFlash = p;
      this.extRate = p / Math.max(0.05, decayS);
      if (color !== undefined && color !== null) {
        this.extColor.set(color);
        // keep it a bright tint (a dark colour would make the flash vanish)
        const m = Math.max(this.extColor.r, this.extColor.g, this.extColor.b);
        if (m > 1e-4) this.extColor.multiplyScalar(1 / m);
      } else this.extColor.copy(Environment.FLASH_TINT);
    }
  }

  /**
   * B03 · the ambient particles show `want` (embers over a forest fire at night…) at `weight` 0..1 instead of the camera
   * biome's; null (or weight ≤ 0) hands them back. The cloud fades one kind out and the next in (≈ 1 s).
   */
  setParticleOverride(want: { kind: string; density: number; color?: number; nightOnly?: boolean } | null, weight = 1): void {
    const ok = want && weight > 0.001 && (AmbientParticles.kinds() as readonly string[]).includes(want.kind);
    if (!ok) {
      this.pOverride = null;
      this.pOverrideW = 0;
      return;
    }
    const cur = this.pOverride;
    if (!cur || cur.kind !== want.kind || cur.color !== want.color || cur.density !== want.density || cur.nightOnly !== want.nightOnly) {
      this.pOverride = { kind: want.kind as ParticleWant['kind'], density: want.density, color: want.color, nightOnly: want.nightOnly };
    }
    this.pOverrideW = Math.min(1, weight);
  }

  // ── W07 · sky overrides API ──
  pushSkyOverride(id: string, weight = 1, fadeS = 3): SkyOverrideHandle | null {
    return this.override.push(String(id ?? ''), weight, fadeS);
  }
  releaseSkyOverride(handle: SkyOverrideHandle | null | undefined, fadeS = 3): void {
    this.override.release(handle, fadeS);
  }
  /** B05: change a pushed override's weight (fades with its own τ). */
  setSkyOverrideWeight(handle: SkyOverrideHandle | null | undefined, weight: number): void {
    if (handle) this.override.setHandleWeight(handle, weight);
  }
  hasSkyPreset(id: string): boolean {
    return hasSkyPreset(id);
  }
  get sky(): SkyStateView {
    return this.override.view;
  }
  /** W07 runtime (commands / debug). */
  get skyOverride(): SkyOverride {
    return this.override;
  }

  constructor(private ctx: GameContext) {
    const s = ctx.settings.values as { weather?: string };
    const initial = (s.weather && s.weather !== 'auto' ? s.weather : CONFIG.env.weather.initial) as WeatherKind;
    this.weatherSim = new Weather(WEATHER_KINDS.includes(initial) ? initial : 'fewClouds');
    this.weatherSim.onChange = (kind) => this.ctx.events.emit('weatherChanged', { kind });
    this.override = new SkyOverride(ctx);
    this.eff = { ...this.weatherSim.state };
  }

  // ─────────────────────────────── IEnvironment (part 3) ───────────────────────────────
  get clockHours(): number {
    return this.clock.hours;
  }

  /** The EFFECTIVE local weather (W07: biome-sky floors / ceilings on the world sim): grip, wipers, rain sound. */
  /** B06-b: the camera biome's afternoon storm cycle (api.ts). */
  stormCycle(): { phase: number; build: number; peak: number; clear: number; today: boolean } | null {
    const d = this.weatherSim.diurnal;
    if (!d) return null;
    const ws = this.weatherSim;
    const saved = ws.hours;
    ws.hours = (d.build + d.peak) * 0.5;
    const today = ws.diurnalPhase() > 0;
    ws.hours = saved;
    return { phase: ws.diurnalPhase(), build: d.build, peak: d.peak, clear: d.clear, today };
  }

  get weather(): WeatherState {
    return this.eff;
  }

  /** W07: the raw world weather sim. */
  get worldWeather(): WeatherState {
    return this.weatherSim.state;
  }

  setTime(hours: number): void {
    this.clock.setHours(hours);
    this.envKey.hours = -99; // force an env-map refresh
    this.scrubAt = performance.now(); // T2 hook (G10): scrubbing → refresh at ≤ 2/s on real time (envNeedsRefresh)
    if (!this.flat) this.persistClock(); // a flat world's hour is not Earth's
  }

  // ── G10 · time & weather holds (owner-keyed, below the player's own locks in settings) ──
  /** Hold (on) or release the clock for `owner`: any hold stops it (settings.timeLocked is the player's own lock). */
  holdClock(owner: string, on: boolean): void {
    this.holds.holdClock(String(owner), !!on);
  }

  /** Hold the weather at `kind` for `owner` (null releases): the newest hold wins, the player's lock beats every hold. */
  holdWeather(owner: string, kind: WeatherKind | null): void {
    this.holds.holdWeather(String(owner), kind && WEATHER_KINDS.includes(kind) ? kind : null);
  }

  /**
   * Hold the weather at `kind` for `owner` and jump there at once (like a flat world: no blend, no rain carried in),
   * unless the player's own lock wins. The first call per owner snapshots the sim; null releases the hold and restores
   * that snapshot exactly (shower, wet roads, snow cover) if it was taken on the world you are on now; taken on Earth
   * but released in a flat world, it becomes the Earth weather the flat world gives back on the way home.
   */
  settleWeather(owner: string, kind: WeatherKind | null): void {
    const id = String(owner);
    const k = kind && WEATHER_KINDS.includes(kind) ? kind : null;
    if (k) {
      if (!this.settleSnaps.has(id)) this.settleSnaps.set(id, { snap: this.weatherSim.snapshot(), flat: this.flat });
      this.holds.holdWeather(id, k);
      if (!this.playerWeather() && this.holds.weatherHold === k) this.weatherSim.settle(k);
      return;
    }
    this.holds.holdWeather(id, null);
    const saved = this.settleSnaps.get(id);
    if (!saved) return;
    this.settleSnaps.delete(id);
    if (saved.flat === this.flat) {
      if (!this.playerWeather()) {
        this.weatherSim.restore(saved.snap);
        // another owner still holds a kind (newest wins): jump to it rather than blending away from the restore
        const still = this.holds.weatherHold;
        if (still && still !== saved.snap.kind) this.weatherSim.settle(still);
      }
    } else if (!saved.flat && this.flat) {
      this.earthWeather = saved.snap; // released in a flat world: Earth comes back as the player left it
    }
  }

  /** Is the clock moving (not locked by the player, not held)? */
  get clockRunning(): boolean {
    return !(this.ctx.settings.values as { timeLocked?: boolean }).timeLocked && !this.holds.clockHeld;
  }

  /** Who holds what ("" = nothing): status lines. */
  get holdsInfo(): string {
    return this.holds.describe();
  }

  /** G07: the world the sky is dressing: Earth or a flat world (its kind). Live view, don't keep a copy. */
  get worldProfile(): { readonly profile: 'earth' | 'flat'; readonly kind: string | null } {
    return this.profileView;
  }

  /** The player's own weather lock (settings.weather), null = auto. */
  private playerWeather(): WeatherKind | null {
    const w = (this.ctx.settings.values as { weather?: string }).weather;
    return w && w !== 'auto' && WEATHER_KINDS.includes(w as WeatherKind) ? (w as WeatherKind) : null;
  }

  puddleAt(x: number, z: number): number {
    const o = this.ctx.origin?.offset;
    return puddleMask(x + (o?.x ?? 0), z + (o?.z ?? 0), this.eff.wetness);
  }

  patchMaterial(material: THREE.Material, kind: PatchKind): void {
    patchWet(material, kind);
  }

  // ─────────────────────────────── O01 · water bodies ───────────────────────────────
  get activeWater(): { id: string; kind: 'sea' | 'lake'; level: number; name: string } {
    return this.water;
  }

  waveHeightAt(x: number, z: number, level?: number): number {
    const o = this.ocean;
    if (!o) return 0;
    if (level !== undefined && level === level && Math.abs(level - o.level) > 0.5) return 0;
    return o.waveHeightAt(x, z);
  }

  bakedWaterDepthAt(x: number, z: number): number {
    return this.ocean ? this.ocean.bakedDepthAt(x, z) : NaN;
  }

  setWaterDip(x: number, z: number, radius: number, depth: number, slot?: number): number {
    return this.ocean?.setDip(x, z, radius, depth, slot) ?? 0;
  }

  waterDipAt(x: number, z: number, level?: number): number {
    const o = this.ocean;
    if (!o) return 0;
    if (level !== undefined && level === level && Math.abs(level - o.level) > 0.5) return 0;
    return o.dipAt(x, z) - o.riseAt(x, z);
  }

  setWaterRise(x: number, z: number, radius: number, height: number, slot?: number): number {
    return this.ocean?.setRise(x, z, radius, height, slot) ?? 0;
  }

  addHotSpot(x: number, z: number, r: number, seconds = 20): void {
    this.ocean?.addHot(x, z, r, seconds);
  }

  rainBurst(strength: number, seconds: number): void {
    const s = Math.min(1, Math.max(0, strength));
    if (s <= this.burst) return;
    this.burst = s;
    this.burstRate = s / Math.max(0.5, seconds);
  }

  /** Every 0.5 s: the body under / nearest the camera within 3 km (seas first, then the largest lake). */
  private pickWater(realDt: number): void {
    this.waterT -= realDt;
    if (this.waterT > 0 || !this.ocean || !this.ctx.origin) return;
    this.waterT = 0.5;
    const o = this.ctx.origin.offset;
    const cam = this.ctx.engine.camera.position;
    const R = CONFIG.env.ocean.activeRadius ?? 3000;
    let b: ReturnType<typeof activeBodyAt>;
    try {
      b = activeBodyAt(cam.x + o.x, cam.z + o.z, R);
    } catch {
      return;
    }
    // O01 quality: low keeps the ocean grid on the seas (lakes stay flat polygons, rivers flat strips)
    if (this.qLevel === 0 && b.kind === 'lake') b = seaBody();
    const origin = this.ctx.origin;
    if (b.kind === 'lake' && b.lake) {
      const key = b.lake.key;
      this.pendingLake = b.lake;
      this.ocean.setBody({
        id: b.id,
        level: b.level,
        far: false,
        waves: CONFIG.env.ocean.lakeWaves ?? 0.45,
        filter: (x, z) => lakeAt(x + origin.offset.x, z + origin.offset.z)?.key === key,
      });
    } else {
      this.ocean.setBody({
        id: 'sea',
        level: CONFIG.world.waterLevel,
        far: true,
        waves: 1,
        // river beds and low lake bowls below sea level are not the sea; B10: a wetland's low ground is
        filter: (x, z) => {
          const ax = x + origin.offset.x;
          const az = z + origin.offset.z;
          return seaSigned(ax, az).c < 150 || (wetlandAny() && wetlandAt(ax, az));
        },
      });
    }
  }

  private onWaterApplied(id: string): void {
    const o = this.ocean;
    if (!o) return;
    const lake = this.pendingLake && this.pendingLake.id === id ? this.pendingLake : null;
    this.water = {
      id,
      kind: id === 'sea' ? 'sea' : 'lake',
      level: o.level,
      name: id === 'sea' ? 'Sea' : lake ? lakeName(lake) : 'Lake',
    };
    this.ctx.terrain?.setActiveWater?.(id === 'sea' ? null : id);
    this.ctx.events.emit('waterBody', { id, kind: this.water.kind, level: o.level, name: this.water.name });
  }

  /** E07 hot spots steam (fx.steam) and keep the rain burst decaying. */
  private updateWaterFx(realDt: number): void {
    this.burst = Math.max(0, this.burst - this.burstRate * realDt);
    const o = this.ocean;
    if (!o) return;
    this.steamT -= realDt;
    if (this.steamT > 0) return;
    this.steamT = 0.22;
    const n = o.hotSpots(this.hotTmp);
    const fx = this.ctx.fx as { steam?: (p: THREE.Vector3, size: number) => void } | undefined;
    if (!n || !fx?.steam) return;
    for (let i = 0; i < n; i++) {
      const q = this.hotTmp[i];
      const a = Math.random() * Math.PI * 2;
      const r = Math.sqrt(Math.random()) * q.z * 0.8;
      this.v3.set(q.x + Math.cos(a) * r, o.level + 0.3, q.y + Math.sin(a) * r);
      fx.steam(this.v3, 2 + q.z * 0.12 * q.w);
    }
  }

  setShadowFocus(pos: THREE.Vector3): void {
    this.focus.copy(pos);
    this.placeShadow();
  }

  applyTo(scene: THREE.Scene): void {
    this.applied.add(scene);
    scene.environment = this.envMap;
  }

  // ─────────────────────────────── lifecycle ───────────────────────────────
  init(): void {
    const { engine, quality, settings, events, save } = this.ctx;
    const scene = engine.scene;
    scene.fog = this.fog;
    scene.background = new THREE.Color(0xcfe6f0);

    this.hemi.name = 'env.hemi';
    this.sun.name = 'env.sun';
    this.sun.target.name = 'env.sunTarget';
    scene.add(this.hemi, this.sun, this.sun.target);
    const sh = this.sun.shadow;
    sh.mapSize.set(quality.current.shadowMapSize, quality.current.shadowMapSize);
    sh.camera.near = 1;
    sh.camera.far = CONFIG.env.shadow.distance * 2;
    this.sun.castShadow = quality.current.shadows;

    const aniso = Math.min(4, engine.renderer.capabilities.getMaxAnisotropy());
    const ocean = (this.ocean = new Ocean(aniso));
    scene.add(ocean.mesh, ocean.farMesh);
    ocean.onBodyApplied = (id) => this.onWaterApplied(id);
    SKY_UNIFORMS.uCloudTex.value = ocean.noiseTexture;

    const sky = (this.skyDome = new Sky());
    scene.add(sky.mesh);
    this.captureScene.add(sky.envMesh);

    this.clouds = new Clouds();
    scene.add(this.clouds.mesh);
    this.deck = new CloudDeck(quality.level === 'low');
    scene.add(this.deck.mesh, this.deck.wilsonMesh);
    this.flight = new CloudFlight(this.ctx, this.clouds, this.deck);
    scene.add(this.flight.mesh);
    const env = this;
    this.show = new Spectacle(this.ctx, {
      get sunElevation() {
        return env.clock.sunElevation;
      },
      get night() {
        return env.nightFactor;
      },
      get rain() {
        return env.eff.rain;
      },
      get cover() {
        return env.eff.cloudCover;
      },
      get agl() {
        return env.agl;
      },
      get qLevel() {
        return env.qLevel;
      },
      get aboveClouds() {
        const y = env.ctx.engine.camera.position.y;
        const d = env.deck;
        if (d && d.mesh.visible && y > d.topLevel + 20) return true;
        return env.eff.cloudCover > 0.3 && y > CONFIG.env.clouds.altitudeMax + 450;
      },
      get hours() {
        return env.clock.hours;
      },
      setTime: (h) => this.setTime(h),
      push: (id, w, fade) => this.override.push(id, w, fade),
      setWeight: (h, w) => {
        if (h) this.override.setHandleWeight(h, w);
      },
      release: (h, fade) => this.override.release(h, fade),
      addFlash: (p, d, c) => this.addFlash(p, d, c),
      setRays: (st, x, y) => this.bloomPost?.setRays(st, x, y),
    });
    for (const o of this.show.objects) scene.add(o);
    this.bio = new Biolum(this.ctx, {
      get waterLevel() {
        return env.water.level;
      },
      get waterId() {
        return env.water.id;
      },
      get waterKind() {
        return env.water.kind;
      },
      get night() {
        return env.nightFactor;
      },
      get qLevel() {
        return env.qLevel;
      },
      ground: (x, z) => {
        try {
          return env.groundCoarse(x, z) ?? 0;
        } catch {
          return 0;
        }
      },
    });
    scene.add(this.bio.dropMesh, this.bio.fishMesh);

    this.scenery = new Scenery(CONFIG.world.coast.southZ);
    scene.add(this.scenery.mesh);

    this.precip = new Precip(CONFIG.env.weather.drops[1]);
    scene.add(this.precip.mesh);
    this.lightning = new Lightning();
    scene.add(this.lightning.mesh);
    this.screen = new ScreenFx();
    scene.add(this.screen.mesh);
    this.particles = new AmbientParticles();
    scene.add(this.particles.mesh);
    this.registerPipFollowers();

    // Clock from the save (legacy timeOfDay presets map onto setTime shortcuts).
    const savedHours = (save.data as { clockHours?: number }).clockHours;
    this.clock.setHours(Number.isFinite(savedHours) ? (savedHours as number) : CONFIG.env.presetHours.day);

    this.updateSky(0);
    this.pmrem = new THREE.PMREMGenerator(engine.renderer);
    this.refreshEnvMap();
    this.applyQuality();
    this.placeShadow();
    this.writeGlobals();

    this.unsubs.push(
      events.on('settingsChanged', ({ keys }) => {
        if (keys.includes('timeOfDay')) {
          const tod = this.ctx.settings.values.timeOfDay;
          this.setTime(CONFIG.env.presetHours[tod] ?? CONFIG.env.presetHours.day);
        }
        if (keys.includes('postFx')) this.syncPost();
      }),
      events.on('qualityChanged', () => this.applyQuality()),
      events.on('worldProfile', (e) => this.onWorldProfile(e)),
      events.on('originShift', ({ delta }) => {
        this.ocean?.shift(delta.x, delta.z);
        this.lightning?.shift(delta.x, delta.z);
        this.focus.x -= delta.x;
        this.focus.z -= delta.z;
        this.scenery?.mesh.updateMatrix(); // core moved it (static mesh, matrixAutoUpdate off)
      }),
    );
    void settings;
  }

  /**
   * ASK-T1-mxr54yp3 (Z09-h: env 980 ms in one teleport hop): every env ground query (seabed bake, precip ground, the
   * bio sampler, strike points) is COARSE: uncollided points carve with cached highway routes only, so a hop never
   * routes a cold highway edge on the main thread for a rain splash height (as trackCamera already did).
   */
  private groundCoarse(x: number, z: number): number | undefined {
    const world = this.ctx.world;
    if (!world) return undefined;
    const t = this.ctx.terrain;
    t?.setCoarse?.(true);
    try {
      return world.groundHeightAt(x, z);
    } finally {
      t?.setCoarse?.(false);
    }
  }

  /**
   * T6 hook (FR-0012): the ground UNDER the roads for the ocean's depth bake. `world.groundHeightAt` answers the road
   * deck on a bridge, so the sea had a hole in the shape of every bridge (the bare pale seabed showed under the deck
   * and in the gap of a destroyed one). Outside the city / airport the terrain itself is the bed, roads left out.
   */
  private seabedAt(x: number, z: number): number {
    const world = this.ctx.world;
    const t = this.ctx.terrain;
    const o = this.ctx.origin?.offset;
    if (!t || !o || this.flat || inRect(x + o.x, z + o.z, CONFIG.world.cityBounds) || inRect(x + o.x, z + o.z, CONFIG.world.airportBounds)) {
      return this.groundCoarse(x, z) ?? world.groundHeightAt(x, z);
    }
    t.setCoarse?.(true);
    try {
      return t.heightAt(x, z);
    } finally {
      t.setCoarse?.(false);
    }
  }

  /** Seabed depth + far land-mask samplers (once the world exists; world inits after env). */
  private bindSeabed(): boolean {
    if (this.seabedReady || !this.ctx.world?.data) return this.seabedReady;
    this.seabedReady = true;
    const world = this.ctx.world;
    this.ocean?.setSampler((x, z) => this.seabedAt(x, z));
    const terrain = this.ctx.terrain;
    if (terrain?.oceanDistance) this.ocean?.setMaskSampler((x, z) => terrain.oceanDistance(x, z));
    else if (world.oceanDistance) this.ocean?.setMaskSampler((x, z) => world.oceanDistance!(x, z));
    return true;
  }

  /** Pre-warm (behind the loading bar): post chains compiled, turbo pass ready, env map baked. Never compile mid-game. */
  warmup(): void {
    const { engine } = this.ctx;
    // W01: the far land mask (where seas are) is baked before the first frame — no open-water holes, no sea inland
    if (this.bindSeabed()) this.ocean?.bakeMaskNow(engine.camera);
    if (!this.envMap) this.refreshEnvMap();
    // F16 / F17: the sky-show and cloud-flight materials appear later (deck, wisps, meteors, rainbow, Wilson cloud)
    const warm: WarmItem[] = [];
    if (this.deck) warm.push({ material: this.deck.material, geometry: this.deck.mesh.geometry }, { material: this.deck.wilsonMesh.material as THREE.Material });
    if (this.flight) warm.push({ material: this.flight.material, instanced: true, geometry: this.flight.mesh.geometry });
    if (this.show) warm.push({ material: this.show.meteors.material, geometry: this.show.meteors.mesh.geometry }, { material: this.show.rainbow.material });
    if (this.bio) warm.push({ material: this.bio.dropMesh.material as THREE.Material, geometry: this.bio.dropMesh.geometry }, { material: this.bio.fishMesh.material as THREE.Material, geometry: this.bio.fishMesh.geometry });
    warmMaterials(this.ctx, warm);
    try {
      this.bloomPost?.warm();
      const q = this.ctx.quality.current as { postFx?: boolean };
      if (q.postFx) {
        if (!this.turboPost) this.turboPost = new TurboDirect(engine.renderer, engine.scene, engine.camera);
        this.turboPost.warm();
      }
    } catch (err) {
      console.warn('[env] post warmup failed', err);
    }
  }

  update(dt: number): void {
    const { engine, settings } = this.ctx;
    const realDt = engine.realDt;
    const cam = engine.camera;
    const sv = settings.values as { dayLengthMin?: number; timeLocked?: boolean; weather?: string };

    // ── clock ──
    if (!sv.timeLocked && !this.holds.clockHeld) this.clock.advance(realDt, sv.dayLengthMin ?? 24); // G10 holds (flat worlds)
    this.saveTimer += realDt;
    if (this.saveTimer > CONFIG.env.clockSaveInterval) {
      this.saveTimer = 0;
      if (!this.flat) this.persistClock();
    }

    // ── weather ──
    // the player's own lock (settings) > the newest G10 hold (a flat world's kind…) > auto
    const locked = this.playerWeather() ?? this.holds.weatherHold;
    // B06-b: the clock for the biome's afternoon storm cycle (a held clock in a flat world: no cycle)
    const wsim = this.weatherSim;
    wsim.hours = this.clock.hours;
    wsim.day = this.clock.day;
    wsim.hourSec = (Math.max(0.2, sv.dayLengthMin ?? 24) * 60) / 24;
    const ph0 = wsim.phase;
    wsim.update(realDt, locked, this.focus.y);
    if (wsim.phase === 1 && ph0 !== 1 && !locked) this.ctx.events.emit('toast', { text: '⛈️ Afternoon thunderheads are building over the jungle…', ms: 3200 });
    else if (wsim.phase === 2 && ph0 === 1 && !locked) this.ctx.events.emit('toast', { text: '🌩️ The afternoon storm breaks', ms: 2400 });

    // ── W07: biome / forced / event sky weights → the effective local weather ──
    this.trackCamera();
    try {
      this.override.update(realDt, this.agl, this.camJumped);
    } catch (err) {
      console.warn('[env] sky override failed', err);
    }
    this.override.effectiveWeather(this.weatherSim.state, this.eff);

    // ── sky & light ──
    this.updateSky(realDt);
    try {
      this.show?.update(dt, realDt); // F16
    } catch (err) {
      console.warn('[env] spectacle failed', err);
    }
    if (this.envNeedsRefresh()) this.refreshEnvMap();

    // ── seabed sampler (world inits after env) ──
    this.bindSeabed();
    // ── O01: which water body the ocean grid shows (sea / a lake at any height); a flat world has none ──
    if (this.seabedReady && !this.flat) this.pickWater(realDt);
    this.updateWaterFx(realDt);
    if (!this.flat) {
      try {
        this.bio?.update(dt, realDt); // F18
      } catch (err) {
        console.warn('[env] biolum failed', err);
      }
    }

    // ── camera-dependent pieces ──
    const origin = this.ctx.origin?.offset ?? this.v1.set(0, 0, 0);
    this.camAbs.set(cam.position.x + origin.x, cam.position.y, cam.position.z + origin.z);
    const ws = this.eff;
    const camH = Math.max(0, cam.position.y - CONFIG.world.waterLevel);
    if (!this.flat) {
      // (flat worlds: hidden AND idle: no mask / seabed bakes for a sea nobody sees)
      this.ocean?.update(cam, engine.time, origin, ws.windSpeed + ws.gust * 0.5, (1 - 0.8 * ws.fog) * (1 - 0.45 * this.dawnMist));
      this.scenery?.update(cam, (1 - 0.85 * ws.fog) * (1 - 0.4 * this.dawnMist));
    }
    if (this.clouds && this.clouds.mesh.visible) {
      // T2 hook (G10): a timelapse (timespeed > 1, clock running) makes the clouds race across the sky (×√speed, ≤ 12)
      const tl = sv.timeLocked || this.holds.clockHeld ? 1 : Math.min(12, Math.max(1, Math.sqrt(24 / Math.max(0.2, sv.dayLengthMin ?? 24))));
      this.clouds.update(cam, dt * tl, this.wind, origin, ws.cloudCover);
      const frac = this.qLevel >= 2 ? 1 : 0.7;
      const cumulus = Math.max(this.weatherSim.clouds, this.override.cloudFloor); // W07: storm / ash skies fill up
      this.clouds.setAmount(Math.max(0.05, cumulus * frac * this.override.cloudsMul));
      // F17: the sea of clouds (+ the surfing wake), then wisps / turbulence / tunnels / cells around the camera
      const deck = this.deck;
      if (deck && this.flight) {
        const plane = this.ctx.game.mode === 'plane' ? (this.ctx.control?.active?.focus ?? null) : null;
        if (deck.update(dt, cam, ws.cloudCover, plane, this.flight.speedNow) && plane) this.flight.spray(plane);
        SKY_UNIFORMS.uDeckHide.value = deck.mesh.visible ? deck.fade * THREE.MathUtils.smoothstep(cam.position.y, deck.topLevel - 20, deck.topLevel + 80) : 0;
      }
      this.flight?.update(dt, realDt, 0);
      const inside = this.flight ? this.flight.state.inside : this.clouds.insideAmount(cam.position);
      this.whiteout += (inside - this.whiteout) * (1 - Math.exp(-realDt * 6));
    } else {
      this.whiteout = 0;
      if (this.deck) this.deck.mesh.visible = false;
      SKY_UNIFORMS.uDeckHide.value = 0;
    }
    this.updatePrecip(realDt);
    this.updateLightning(realDt);
    // W03: the camera biome's ambient particles (pollen, ash, sprinkles, fireflies…)
    if (this.pOverride) this.particles?.update(cam, realDt, this.pOverride, this.pOverrideW, this.nightFactor);
    else this.particles?.update(cam, realDt, this.bDef?.particles ?? null, this.bWeight, this.nightFactor);
    // Height above the ground/sea (not sea level): mountain roads must not act like flying (trackCamera measured it).
    this.updateVisibility(this.agl, camH);
    if (this.flat) this.flatFrame();
    this.applyUnderwater(); // T7-N04
    this.updateScreen(realDt);
    this.updateTurbo(realDt);

    this.placeShadow();
    this.writeGlobals();
  }

  // ─────────────────────────────── sky / light ───────────────────────────────
  /**
   * W07: the camera's absolute position vs last frame (a jump > 1.5 km = teleport: biome skies snap, "lightning on
   * frame one") and its height above the ground (the sky reads the biomes around you above 1 km).
   */
  private trackCamera(): void {
    const cam = this.ctx.engine.camera.position;
    const o = this.ctx.origin?.offset;
    const ax = cam.x + (o?.x ?? 0);
    const az = cam.z + (o?.z ?? 0);
    const L = this.lastCamAbs;
    this.camJumped = L.x === L.x && (ax - L.x) * (ax - L.x) + (az - L.z) * (az - L.z) > 1500 * 1500;
    L.set(ax, cam.y, az);
    let ground = CONFIG.world.waterLevel;
    // ASK-T1-mxr3fqsy: AGL only: never route a cold highway edge under the camera (694 ms on each teleport arrival)
    const t = this.ctx.terrain;
    t?.setCoarse?.(true);
    try {
      ground = Math.max(ground, this.ctx.world?.groundHeightAt(cam.x, cam.z) ?? ground);
    } catch {
      /* world not ready */
    } finally {
      t?.setCoarse?.(false);
    }
    this.agl = Math.max(0, cam.y - ground);
  }

  private updateSky(realDt: number): void {
    const p = this.pal;
    const clk = this.clock;
    const raw = this.weatherSim.state;
    const ws = this.eff;
    samplePalette(clk.sunElevation, p);
    applyWeather(p, { cover: raw.cloudCover, rain: raw.rain + raw.snow, storm: raw.storm, fog: raw.fog });
    applyDust(p, raw.dust ?? 0); // G10: sandstorm
    // W07: biome / forced / event sky presets (replace = fixed clock, tint = world clock), mixed by weight
    const ov = this.override;
    try {
      ov.apply(p, clk.sunElevation, clk.sunDir, raw);
    } catch (err) {
      console.warn('[env] sky palette failed', err);
    }
    this.applyBiome(p, realDt);

    // One directional light: the sun by day, the moon by night (swap while its intensity is ~0 at twilight).
    const moonCfg = CONFIG.env.moon;
    const sunUp = THREE.MathUtils.smoothstep(clk.sunElevation, -4, 2);
    let intensity: number;
    if (clk.sunElevation > -4) {
      this.lightDir.copy(clk.sunDir);
      if (this.lightDir.y < 0.035) {
        this.lightDir.y = 0.035; // keep shadows sane right at the horizon
        this.lightDir.normalize();
      }
      intensity = p.sunIntensity;
      this.sun.color.copy(p.sunColor);
    } else {
      // Moon: always somewhere usable at night (never below minElevation), dimmed by its phase.
      this.lightDir.copy(clk.moonDir);
      const minY = Math.sin((moonCfg.minElevation * Math.PI) / 180);
      if (this.lightDir.y < minY) {
        const h = len2(this.lightDir.x, this.lightDir.z) || 1;
        const k = Math.sqrt(1 - minY * minY) / h;
        this.lightDir.set(this.lightDir.x * k, minY, this.lightDir.z * k);
      }
      const phaseLight = moonCfg.minLight + (1 - moonCfg.minLight) * clk.moonIllum;
      const fadeIn = sstep(clk.sunElevation, -4, -9);
      intensity = moonCfg.intensity * phaseLight * fadeIn * (1 - 0.8 * THREE.MathUtils.smoothstep(ws.cloudCover, 0.4, 1));
      this.sun.color.set(moonCfg.color);
    }
    // Shadows fade out at twilight (and under thick cloud); the moon casts soft faint ones.
    let shadow = clk.sunElevation > -4
      ? THREE.MathUtils.smoothstep(clk.sunElevation, -1, 6) * (1 - 0.75 * THREE.MathUtils.smoothstep(ws.cloudCover, 0.5, 1))
      : 0.55;
    this.worldLight.copy(this.lightDir);
    // W07: replace presets bring their own light (neon's dim violet key light), clamped suns sit low (B08):
    // L = normalize((1 − R)·Lw + Σ S·Lp + 4R(1 − R)·UP), never collapsing; colour / intensity / shadow blend by R
    if (ov.dirW > 0.0005) {
      ov.mixDir(this.worldLight, ov.dirSum, ov.dirW, this.lightDir);
      if (this.lightDir.y < 0.035) {
        this.lightDir.y = 0.035;
        this.lightDir.normalize();
      }
    }
    const R = ov.litW;
    if (R > 0.0005) {
      intensity = intensity * (1 - R) + ov.litIntensity;
      this.sun.color.multiplyScalar(1 - R).add(ov.litColor);
      shadow = shadow * (1 - R) + ov.litShadow;
    }
    this.sun.intensity = intensity * (1 + this.flash * (this.qLevel >= 1 ? 2.5 : 0));
    this.sun.shadow.intensity = shadow;

    this.hemi.color.copy(p.hemiSky);
    this.hemi.groundColor.copy(p.hemiGround);
    this.hemi.intensity = p.hemiIntensity * (1 + this.flash * (this.qLevel >= 1 ? 1.8 : 0));
    if (this.flash > 0.01) this.hemi.color.lerp(SKY_UNIFORMS.uFlashTint.value, Math.min(0.5, this.flash * 0.6)); // W07: coloured flashes
    this.fog.color.copy(p.fog);
    (this.ctx.engine.scene.background as THREE.Color | null)?.copy?.(p.horizon);
    this.ctx.engine.scene.environmentIntensity = p.envIntensity * (1 + this.flash * 0.8);
    this.ctx.engine.renderer.toneMappingExposure = CONFIG.env.exposure * p.exposure;
    this.nightFactor = THREE.MathUtils.clamp(p.night, 0, 1);

    const U = SKY_UNIFORMS;
    U.uZenith.value.copy(p.zenith);
    U.uSkyMid.value.copy(p.skyMid);
    U.uHorizon.value.copy(p.horizon);
    U.uSkyGround.value.copy(p.ground);
    U.uGlow.value.copy(p.glow);
    U.uGlowStrength.value = p.glowStrength;
    // W07: the glow (and the sun disk) move toward the preset's glow (neon: the retro sun); the real sun / moon
    // disks fade with the replace presets' weight
    ov.mixDir(clk.sunDir, ov.glowSum, ov.glowW, U.uSkySun.value);
    U.uSunDisk.value = p.sunDisk * (1 - R);
    U.uSunSize.value = p.sunSize;
    const moonVis = (1 - sunUp) * sstep(clk.sunElevation, -2, -8);
    U.uMoon.value = moonVis * (1 - R);
    U.uMoonDir.value.copy(clk.sunElevation > -4 ? clk.moonDir : this.worldLight);
    U.uStars.value = p.stars;
    U.uMilky.value = p.stars * (1 - THREE.MathUtils.smoothstep(ws.cloudCover, 0.15, 0.5)) * (1 - ws.fog);
    U.uCover.value = ws.cloudCover;
    const drift = U.uCloudOff.value;
    drift.x = (drift.x + this.wind.x * realDt * 0.00012) % 1;
    drift.y = (drift.y + this.wind.z * realDt * 0.00012) % 1;
    U.uCloudLit.value.copy(p.cloudLit);
    U.uCloudShade.value.copy(p.cloudShade);
    U.uSunLight.value.copy(this.sun.color).multiplyScalar(intensity);
    U.uAmbient.value.copy(p.hemiSky).multiplyScalar(p.hemiIntensity);
    U.uAmbientGround.value.copy(p.hemiGround).multiplyScalar(p.hemiIntensity);
    this.ocean?.setColors(p.waterDeep, p.waterMid, p.waterShallow);
    WATER_COLORS.deep.copy(p.waterDeep);
    WATER_COLORS.mid.copy(p.waterMid);
    WATER_COLORS.shallow.copy(p.waterShallow);
    this.bloomPost?.setParams(p.bloomStrength + this.flash * 0.25, CONFIG.env.bloom.radius, p.bloomThreshold);
  }

  /**
   * W03: blend the camera biome into the palette after the weather: fog colour (+ a little of it into the horizon),
   * view distance multiplier, water colours; pick the next auto weather from the biome's odds; hand its sky data to
   * W07. Smoothed (τ ≈ 1.5 s) on top of terrain's own smoothed camera biome: borders never pop.
   */
  private applyBiome(p: Palette, realDt: number): void {
    // G07: a flat world has no biome under you (neutral air and water, no particles, global weather odds)
    const here = this.flat ? null : this.ctx.terrain?.biomeHere?.();
    if (!here && !this.flat) return;
    const A = here ? BIOMES[biomeIndexOf(here.key)] : undefined;
    const B = here && here.weightB > 0.01 ? BIOMES[biomeIndexOf(here.keyB)] : undefined;
    const wa = here ? here.weight : 0;
    const wb = here && B ? here.weightB : 0;
    this.bDef = A ?? null;
    this.bWeight = wa;
    this.biomeSky = A?.sky ?? null;
    // a biome's own odds (B01's lake-mist mornings…); a def without them keeps the global, live-tunable weights
    this.weatherSim.odds = A && !DEFAULT_WEATHER.has(A.weather) ? A.weather : null;
    // B06-b: the dominant biome's afternoon storm cycle (jungle: build-up after 14:00)
    this.weatherSim.diurnal = A?.stormHours && wa > 0.45 && !this.flat ? A.stormHours : null;
    // targets
    let fw = 0;
    let far = 1 - wa - wb;
    const tc = this.bTmp.setRGB(0, 0, 0);
    let ww = 0;
    const deep = this.c1.setRGB(0, 0, 0);
    const mid = this.c2.setRGB(0, 0, 0);
    const shallow = this.bTmp2.setRGB(0, 0, 0);
    const glowC = this.bGlowT.setRGB(0, 0, 0);
    let glowS = 0;
    let waves = 1 - wa - wb;
    let clear = 1 - wa - wb;
    const clear0 = CONFIG.env.ocean.clearDepth || 1.4;
    let ice = 0;
    const add = (d: BiomeDef | undefined, w: number) => {
      if (!d || w <= 0) return;
      waves += w * (d.water?.waves ?? 1);
      clear += w * ((d.water?.clear ?? clear0) / clear0);
      if (d.water?.ice) ice += w; // B08: frozen seas
      far += w * (d.fog?.distanceMul ?? 1);
      if (d.fog?.color !== undefined) {
        _col.set(d.fog.color);
        tc.r += _col.r * w;
        tc.g += _col.g * w;
        tc.b += _col.b * w;
        fw += w;
      }
      if (d.water) {
        _col.set(d.water.deep);
        deep.r += _col.r * w;
        deep.g += _col.g * w;
        deep.b += _col.b * w;
        _col.set(d.water.mid);
        mid.r += _col.r * w;
        mid.g += _col.g * w;
        mid.b += _col.b * w;
        _col.set(d.water.shallow);
        shallow.r += _col.r * w;
        shallow.g += _col.g * w;
        shallow.b += _col.b * w;
        ww += w;
        const gl = d.water.glow ?? 0;
        if (gl > 0) {
          glowC.r += _col.r * w * gl;
          glowC.g += _col.g * w * gl;
          glowC.b += _col.b * w * gl;
          glowS += w * gl;
        }
      }
    };
    add(A, wa);
    add(B, wb);
    // flat worlds and teleports (camera jump > 1.5 km, behind a cover) snap: no old biome haze lingering after the fade
    const k = this.flat || this.camJumped ? 1 : 1 - Math.exp(-Math.max(0, realDt) / 1.5);
    if (fw > 0) {
      tc.multiplyScalar(1 / fw);
      this.bFog.lerp(tc, this.bFogK < 0.01 ? 1 : k);
    }
    this.bFogK += (Math.min(1, fw) - this.bFogK) * k;
    this.bFar += (Math.max(0.2, far) - this.bFar) * k;
    if (ww > 0) {
      deep.multiplyScalar(1 / ww);
      mid.multiplyScalar(1 / ww);
      shallow.multiplyScalar(1 / ww);
      const kk = this.bWaterK < 0.01 ? 1 : k;
      this.bDeep.lerp(deep, kk);
      this.bMid.lerp(mid, kk);
      this.bShallow.lerp(shallow, kk);
    }
    this.bWaterK += (Math.min(1, ww) - this.bWaterK) * k;
    // B08: frozen seas: the smoothed camera ice weight → the ocean's ice style (only while the arctic module runs:
    // it owns the physics under the picture)
    SEA_ICE.weight += (Math.min(1, ice) - SEA_ICE.weight) * k;
    const iceV = SEA_ICE.live ? sstep01(0.3, 0.7, SEA_ICE.weight) : 0;
    SEA_ICE_UNIFORMS.uIce.value.x = iceV;
    SEA_ICE_UNIFORMS.uIce.value.y = iceV * SEA_ICE.top * 0.85;
    // liquid light: the ocean grid's glow (seas' shallow shores, the active lake), same smoothing / snaps
    const gv = this.glowView;
    gv.color.lerp(glowC, k);
    gv.level += (glowS - gv.level) * k;
    if (gv.level < 1e-4 && glowS === 0) {
      gv.level = 0;
      gv.color.setRGB(0, 0, 0);
    }
    this.ocean?.setGlow(gv.color);
    // B01: lakes have softer waves (choppier again in storms)
    const wTarget = waves + (1 - waves) * (this.eff.storm ?? 0);
    this.bWaves += (wTarget - this.bWaves) * k;
    if (this.ocean) this.ocean.biomeWaves = this.bWaves;
    this.bClear += (Math.max(0.1, clear) - this.bClear) * k;
    if (this.ocean) this.ocean.biomeClear = this.bClear;
    if (this.bFogK > 0.002) {
      // keep the weather's brightness (night, storms): tint toward the biome hue at the palette's luminance
      const lum = p.fog.r * 0.3 + p.fog.g * 0.55 + p.fog.b * 0.15;
      const bl = this.bFog.r * 0.3 + this.bFog.g * 0.55 + this.bFog.b * 0.15;
      const s = bl > 1e-4 ? lum / bl : 1;
      this.bTmp.copy(this.bFog).multiplyScalar(Math.min(2.5, s));
      p.fog.lerp(this.bTmp, this.bFogK * 0.8);
      p.horizon.lerp(this.bTmp, this.bFogK * 0.3);
    }
    if (this.bWaterK > 0.002) {
      p.waterDeep.lerp(this.bDeep, this.bWaterK);
      p.waterMid.lerp(this.bMid, this.bWaterK);
      p.waterShallow.lerp(this.bShallow, this.bWaterK);
    }
  }

  /** Throttled PMREM refresh: every few game minutes, on weather changes, or after setTime. Never per frame. */
  private envNeedsRefresh(): boolean {
    const k = this.envKey;
    const ws = this.eff;
    const dh = Math.abs(this.clock.hours - k.hours);
    const minutes = Math.min(dh, 24 - dh) * 60;
    const now = this.ctx.engine.time;
    // hard rate limit (T2 hook (G10): while the clock is scrubbed, 0.5 s of REAL time: slow-mo / a frozen menu too)
    const rn = performance.now();
    if (rn - this.scrubAt < 600) {
      if (rn - this.envRealAt < 500) return false;
    } else if (now - k.time < 1.5) return false;
    if (k.hours < -50) return true;
    // T7 hook (F16): moving aurora curtains → the lakes' env-map reflection follows every 4 s (aurora > 0.3, not Low)
    if (this.qLevel >= 1 && now - k.time >= 4 && (this.show?.auroraNow ?? 0) > 0.3) return true;
    // W07: a sky preset weight moved by > 0.12, a crossfade settled, the neon district changed (clock-independent)
    if (this.override.refreshWanted()) return true;
    // Only when the sky actually changed (dawn/dusk, weather), at most every few game minutes.
    if (minutes < CONFIG.env.envRefreshGameMinutes * 0.5) return false;
    const p = this.pal;
    const tol = this.qLevel === 0 ? 0.09 : 0.05;
    const dc = (a: THREE.Color, b: THREE.Color) => Math.max(Math.abs(a.r - b.r), Math.abs(a.g - b.g), Math.abs(a.b - b.b)) / Math.max(0.05, (b.r + b.g + b.b) / 3);
    this.c2.copy(this.sun.color).multiplyScalar(this.sun.intensity / DAY_SUN_INTENSITY);
    return (
      Math.abs(ws.cloudCover - k.cover) > 0.08 ||
      Math.abs(ws.fog - k.fog) > 0.15 ||
      this.clock.sunDir.dot(k.sun) < 0.99 ||
      dc(p.zenith, k.zenith) > tol ||
      dc(p.horizon, k.horizon) > tol ||
      dc(this.c2, k.light) > tol * 2
    );
  }

  private refreshEnvMap(): void {
    if (!this.pmrem) return;
    const k = this.envKey;
    k.hours = this.clock.hours;
    k.cover = this.eff.cloudCover;
    k.fog = this.eff.fog;
    this.override.markRefreshed();
    k.time = this.ctx.engine.time;
    this.envRealAt = performance.now(); // T2 hook (G10)
    k.sun.copy(this.clock.sunDir);
    k.zenith.copy(this.pal.zenith);
    k.horizon.copy(this.pal.horizon);
    k.light.copy(this.sun.color).multiplyScalar(this.sun.intensity / DAY_SUN_INTENSITY);
    try {
      const rt = this.pmrem.fromScene(this.captureScene, 0, 0.1, 100, { size: CONFIG.env.envMapSize });
      const old = this.envRT;
      this.envRT = rt;
      this.envMap = rt.texture;
      this.ctx.engine.scene.environment = rt.texture;
      for (const s of this.applied) s.environment = rt.texture;
      old?.dispose();
    } catch (err) {
      console.warn('[env] PMREM failed', err);
    }
  }

  private persistClock(): void {
    const h = this.clock.hours;
    try {
      this.ctx.save.update((d) => {
        (d as { clockHours?: number }).clockHours = h;
      });
    } catch {
      /* save unavailable */
    }
  }

  // ─────────────────────────────── weather visuals ───────────────────────────────
  private updatePrecip(realDt: number): void {
    const ws = this.eff;
    const ov = this.override;
    // W07: preset precip — ash / embers ride the snow path (slow flakes) in their own colour, rain adds rain
    const extra = ov.precipSnowLike;
    const rain = Math.min(1, ws.rain + ov.precipRain);
    const snowAmt = ws.snow + extra;
    const amount = Math.min(1, rain + snowAmt);
    const snowFrac = rain + snowAmt > 0 ? snowAmt / (rain + snowAmt) : 0;
    const lowSnowOverlay = this.qLevel === 0 && snowFrac > 0.5 && extra < ws.snow;
    const p = this.pal;
    // Rain colour: catches the ambient light (bright grey by day, dim blue at night), snow nearly white.
    this.c1.copy(p.fog).lerp(this.c2.setRGB(1, 1, 1), 0.35).multiplyScalar(0.55 + 0.45 * (1 - this.nightFactor));
    this.c2.copy(p.hemiSky).multiplyScalar(0.25 * p.hemiIntensity).addScalar(0.55 * (1 - this.nightFactor * 0.7));
    ov.tintRain(this.c1); // B23's glowing district-coloured rain in the neon realm
    if (extra > 1e-4) {
      // ash grey (lit by the ambient), embers HDR orange (glow on their own)
      this.c3.copy(ov.precipColor).multiplyScalar(0.45 + 0.55 * (1 - this.nightFactor * 0.6));
      this.c2.lerp(this.c3, Math.min(1, extra / Math.max(1e-4, snowAmt)));
    }
    if (this.precip && rain > 0.05) {
      const cam = this.ctx.engine.camera;
      let gy = -1e4;
      try {
        gy = this.groundCoarse(cam.position.x, cam.position.z) ?? -1e4;
      } catch {
        gy = -1e4;
      }
      this.precip.setGround(gy, this.qLevel >= 1);
    }
    const burst = this.burst; // O01: dam-burst column falling back as rain
    // G10: sandstorm dust streaks share the buffer (×0.5 on low), thinning out above ~1 km over the ground
    const dust = (ws.dust ?? 0) * (this.qLevel === 0 ? 0.5 : 1) * (1 - THREE.MathUtils.smoothstep(this.agl, 400, 1400));
    let total = Math.max(burst, lowSnowOverlay ? rain : amount);
    if (this.precip) {
      const share = dust > 0.001 && burst <= amount ? dust / Math.max(1e-4, total + dust) : 0;
      if (share > 0) {
        const D = CONFIG.env.weather.dust;
        dustColor(this.c3).multiplyScalar(0.25 + 0.75 * (1 - this.nightFactor * 0.85));
        total = Math.min(1, total + dust);
        this.precip.setDust(share, this.c3, D.streaks);
      } else this.precip.setDust(0, this.c3, 1);
    }
    this.precip?.setHail?.(ws.hail ?? 0, this.qLevel >= 1); // G10 (T2): hail stones (bounce on medium / high)
    this.precip?.update(realDt, this.ctx.engine.time, this.ctx.engine.camera, this.camAbs, total, burst > amount ? 0 : snowFrac, this.wind, this.c1, this.c2);
    GLOBAL_UNIFORMS.uRain.value = Math.max(rain, burst);
  }

  private updateLightning(realDt: number): void {
    const lightning = this.lightning;
    if (!lightning) return;
    const storm = this.stormEffective;
    const rate = Math.max(1, this.override.lightningRate);
    const e03 = this.e03();
    if (storm > 0.3 && !this.suppressAmbientLightning) {
      // env's own scheduler (no E03): × the sky presets' strike rate (the storm sky: constant lightning)
      this.nextStrike -= realDt * storm * rate;
      if (this.nextStrike <= 0) {
        const cfg = CONFIG.env.weather;
        this.nextStrike = cfg.lightningMin + Math.random() * (cfg.lightningMax - cfg.lightningMin);
        this.strike();
      }
    } else if (storm > 0.3 && rate > 1.01 && e03 && this.ctx.game.state === 'driving' && !this.realmOwnsLightning()) {
      // W07 + E03: E03 schedules the world storm; the storm sky adds (rate − 1)× more bolts through E03's strike()
      this.nextExtra -= realDt * storm * (rate - 1);
      if (this.nextExtra <= 0) {
        this.nextExtra = 3 + Math.random() * 6;
        this.skyStrike(e03);
      }
    }
    // W07: a storm sky arriving (teleport / force) strikes on frame one
    if (this.override.stormArrived && this.ctx.game.state === 'driving') {
      if (e03 && this.suppressAmbientLightning) this.skyStrike(e03);
      else this.strike();
      this.nextExtra = 1 + Math.random() * 2;
    }
    const f = lightning.update(realDt);
    this.extFlash = Math.max(0, this.extFlash - this.extRate * realDt);
    this.flash = Math.max(f, this.extFlash);
    GLOBAL_UNIFORMS.uLightning.value = this.flash;
    // the flash colour: lightning blue-white, or the external flash's own (blasts, bolides) while it dominates
    SKY_UNIFORMS.uFlashTint.value.copy(this.extFlash > f ? this.extColor : Environment.FLASH_TINT);
  }

  /** E03's strike API (duck-typed: env never imports features). */
  private e03(): { strike(o: { to: THREE.Vector3; source?: string }): boolean } | null {
    const f = (this.ctx as unknown as { features?: { stormstrike?: { strike?: unknown } } }).features?.stormstrike;
    return f && typeof f.strike === 'function' ? (f as { strike(o: { to: THREE.Vector3; source?: string }): boolean }) : null;
  }

  /** B25's realm scheduler owns lightning inside the storm realm (E03 defers there too). */
  private realmOwnsLightning(): boolean {
    const r = (this.ctx as unknown as { features?: { biomeStorm?: { realmWeight?: number } } }).features?.biomeStorm?.realmWeight ?? 0;
    return r > 0.5;
  }

  /** One extra storm-sky bolt through E03, 350 m – 2.5 km ahead of the camera (it picks what stands there). */
  private skyStrike(e03: { strike(o: { to: THREE.Vector3; source?: string }): boolean }): void {
    const cam = this.ctx.engine.camera;
    const fwd = cam.getWorldDirection(this.v2);
    fwd.y = 0;
    if (fwd.lengthSq() < 1e-6) fwd.set(0, 0, 1);
    fwd.normalize();
    const ang = (Math.random() - 0.5) * 2.2;
    const dist = 350 + Math.random() * 2200;
    const ca = Math.cos(ang), sa = Math.sin(ang);
    const x = cam.position.x + (fwd.x * ca - fwd.z * sa) * dist;
    const z = cam.position.z + (fwd.x * sa + fwd.z * ca) * dist;
    let gy = 0;
    try {
      gy = Math.max(CONFIG.world.waterLevel, this.groundCoarse(x, z) ?? 0);
    } catch {
      gy = 0;
    }
    try {
      e03.strike({ to: this.v3.set(x, gy, z), source: 'sky' });
    } catch {
      /* E03 */
    }
  }

  private strike(): void {
    const cam = this.ctx.engine.camera;
    const fwd = cam.getWorldDirection(this.v2);
    fwd.y = 0;
    if (fwd.lengthSq() < 1e-6) fwd.set(0, 0, 1);
    fwd.normalize();
    const ang = (Math.random() - 0.5) * 2.2;
    const dist = 350 + Math.random() * 2200;
    const ca = Math.cos(ang), sa = Math.sin(ang);
    const dx = fwd.x * ca - fwd.z * sa, dz = fwd.x * sa + fwd.z * ca;
    const x = cam.position.x + dx * dist, z = cam.position.z + dz * dist;
    let gy = 0;
    try {
      gy = Math.max(CONFIG.world.waterLevel, this.groundCoarse(x, z) ?? 0);
    } catch {
      gy = 0;
    }
    const bottom = this.v3.set(x, gy, z);
    const top = this.v4.set(x + (Math.random() - 0.5) * 300, Math.max(gy + 450, CONFIG.env.clouds.altitudeMin + 80), z + (Math.random() - 0.5) * 300);
    if (this.qLevel >= 1) this.lightning?.strike(top, bottom, cam.position);
    this.ctx.events.emit('lightning', { position: bottom.clone(), intensity: 1 - dist / 2600 });
  }

  /** T7-N04 · under the water (see `underwater`): fog closes in, the light dims, the sky goes, the sea seen from below. */
  private applyUnderwater(): void {
    const u = this.underwater;
    const k = u.k;
    const hide = k > 0.5;
    if (hide !== this.uwHid) {
      this.uwHid = hide;
      if (this.skyDome) this.skyDome.mesh.visible = !hide;
      if (this.clouds) this.clouds.mesh.visible = hide ? false : this.ctx.quality.current.clouds;
      if (this.precip) this.precip.mesh.visible = !hide;
    }
    this.ocean?.setUnder(hide, u.color);
    if (k < 0.001) return;
    this.fog.color.lerp(u.color, k);
    this.fog.near = THREE.MathUtils.lerp(this.fog.near, 0.5, k);
    this.fog.far = THREE.MathUtils.lerp(this.fog.far, u.far, k);
    this.visibility = this.fog.far;
    (this.ctx.engine.scene.background as THREE.Color | null)?.copy?.(this.fog.color);
    const l = THREE.MathUtils.lerp(1, u.light, k);
    this.sun.intensity *= l;
    this.hemi.intensity *= 0.6 + 0.4 * l;
    this.hemi.color.lerp(u.color, 0.5 * k);
    this.hemi.groundColor.lerp(u.color, 0.7 * k);
  }

  /** @param agl camera height above ground/sea, seaH height above sea level */
  private updateVisibility(agl: number, seaH: number): void {
    const camH = agl;
    void seaH;
    const q = this.ctx.quality.current as typeof this.ctx.quality.current & { terrainViewDistance?: number };
    const cam = this.ctx.engine.camera;
    const ws = this.eff;
    const cfg = CONFIG.env;
    const base = Math.max(q.viewDistance, (q.terrainViewDistance ?? q.viewDistance * 4) * 0.9) * cfg.fogFarMul;
    const altBoost = 1 + camH * cfg.altitudeFog;
    let far = base * altBoost;
    // Dawn mist (calm mornings): thicker, paler haze for a couple of hours after sunrise.
    const hrs = this.clock.hours;
    let dawn = THREE.MathUtils.smoothstep(hrs, 4.6, 5.8) * (1 - THREE.MathUtils.smoothstep(hrs, 7.2, 8.8)) * (1 - Math.min(1, ws.rain + ws.storm)) * (1 - THREE.MathUtils.smoothstep(camH, 150, 600));
    // B10: a biome's night mist (the swamp: the same thick mist lies on the water from 21:00 to 05:00)
    const nmist = (this.bDef?.fog?.nightMist ?? 0) * this.bWeight;
    if (nmist > 0.001) {
      const nightW = Math.min(1, THREE.MathUtils.smoothstep(hrs, 20.5, 21.5) + (1 - THREE.MathUtils.smoothstep(hrs, 4.8, 5.8)));
      dawn = Math.max(dawn, Math.min(1, nmist) * nightW * (1 - Math.min(1, ws.rain + ws.storm)) * (1 - THREE.MathUtils.smoothstep(camH, 150, 600)));
    }
    // B03: a biome's `fog.ground` (forest 0.6, farmland 0.3) thickens the morning mist in its valleys
    const gfog = Math.max(0, Math.min(1, (this.bDef?.fog?.ground ?? 0) * this.bWeight));
    far *= 1 - (0.5 + 0.35 * gfog) * dawn;
    far *= this.bFar; // W03: the camera biome's view distance (thick jungle air, crystal-clear salt flats)
    far *= this.override.fogFarMul; // W07: the sky presets' air (storm ×0.5 … aurora ×1.3)
    if (dawn > 0.001) this.fog.color.lerp(this.c2.setRGB(0.86, 0.8, 0.84).multiplyScalar(0.25 + 0.75 * (1 - this.nightFactor)), (0.35 + 0.25 * gfog) * dawn);
    this.dawnMist = dawn;
    // Weather: overcast/rain thicken the haze, fog → ~80 m.
    far *= 1 - 0.45 * THREE.MathUtils.smoothstep(ws.cloudCover, 0.5, 1) - 0.2 * (ws.rain + ws.snow);
    far = THREE.MathUtils.lerp(far, 85 + camH * 0.6, Math.pow(ws.fog, 0.6));
    // G10: sandstorm dust → ~120 m at the ground (the dust layer thins with height: planes climb out of it)
    const dust = (ws.dust ?? 0) * (1 - THREE.MathUtils.smoothstep(camH, 300, 1400));
    if (dust > 0.001) far = THREE.MathUtils.lerp(far, CONFIG.env.weather.dust.visibility + camH * 0.15, Math.pow(dust, 0.7));
    // G10 (T2): thick fog (35 m) / blizzard (60 m): the air closes in, thinning above ~600 m
    const thick = (ws.thick ?? 0) * (1 - THREE.MathUtils.smoothstep(camH, 250, 900));
    if (thick > 0.001) far = THREE.MathUtils.lerp(far, (ws.thickVis ?? 80) + camH * 0.3, Math.pow(thick, 0.6));
    let near = Math.min(far * cfg.fogNearFrac, 120) * (1 - 0.9 * Math.max(ws.fog, dust, thick));
    const w = this.whiteout;
    if (w > 0.001) {
      far = THREE.MathUtils.lerp(far, 30, w);
      near = THREE.MathUtils.lerp(near, 0, w);
      // F17: shaded inside: grey at the base → lit at the top, +25 % looking toward the sun, dark in a storm cell
      const fs = this.flight?.state;
      const h = fs?.depth ?? 0.7;
      this.c1.copy(this.pal.cloudShade).lerp(this.pal.cloudLit, THREE.MathUtils.smoothstep(h, 0.05, 0.9));
      const fwd = cam.getWorldDirection(this.v3);
      this.c1.multiplyScalar(1.05 * (1 + 0.25 * Math.max(0, fwd.dot(GLOBAL_UNIFORMS.uSunDir.value))));
      if (fs?.kind === 'cell') this.c1.multiplyScalar(0.3 + 0.35 * h);
      this.fog.color.lerp(this.c1, w);
    }
    far = Math.min(far, cam.far * 0.96); // fully fogged before the far plane clips anything
    this.fog.near = Math.min(near, far * 0.5);
    this.fog.far = Math.max(this.fog.near + 10, far);
    this.visibility = this.fog.far;
    ws.visibility = Math.round(far);
    this.weatherSim.state.visibility = ws.visibility;
    SKY_UNIFORMS.uWhiteout.value = w;
    GLOBAL_UNIFORMS.uFogDensity.value = Math.max(ws.fog, w);

    // (camera near/far are owned by the camera rig; the fog is clamped to its far plane above)
  }

  private updateScreen(realDt: number): void {
    const screen = this.screen;
    if (!screen) return;
    const ws = this.eff;
    const rig = this.ctx.cameraRig as { mode?: string; view?: string } | undefined;
    const planes = this.ctx.planes as { inCockpitSequence?: boolean } | undefined;
    const view = rig?.view ?? rig?.mode;
    const close = view === 'hood' || view === 'cockpit' || !!planes?.inCockpitSequence;
    // F17: droplets bead on the windscreen inside a cloud (0.7)
    const inCloud = this.flight && this.flight.state.kind ? this.flight.state.inside * 0.7 : 0;
    const target = close && this.qLevel >= 0 ? Math.min(1, Math.max(ws.rain * 1.4, inCloud)) : 0;
    if (!close) screen.drops = 0; // the drops live on the lens/windshield of the close camera
    else screen.drops += (target - screen.drops) * (1 - Math.exp(-realDt * (target > screen.drops ? 0.8 : 0.3)));
    const amount = ws.snow;
    screen.snow = this.qLevel === 0 ? amount : 0;
    screen.flash = this.flash * 0.55;
    const aspect = this.ctx.engine.size.width / Math.max(1, this.ctx.engine.size.height);
    this.c1.copy(this.pal.hemiSky).multiplyScalar(0.5 + 0.5 * (1 - this.nightFactor)).lerp(this.c2.setRGB(1, 1, 1), 0.5);
    screen.update(this.ctx.engine.time, aspect, this.c1);
  }

  // ─────────────────────────────── shadows ───────────────────────────────
  /** Shadow frustum around the focus (shifted toward where the camera looks), snapped to shadow-map texels. */
  private placeShadow(): void {
    const cfg = CONFIG.env.shadow;
    const cam = this.ctx.engine.camera;
    const sh = this.sun.shadow;
    const camDist = cam.position.distanceTo(this.focus);
    let extent = Math.min(cfg.extent * 3, Math.max(cfg.extent, camDist * 1.6));
    // T1 hook (Z07): quality.current.shadowDistance caps the frustum (70 m medium / 160 high, phones × 0.75): sharper
    // texels on phones' 1024 map and fewer casters per shadow pass. 0 / absent = no cap.
    const sd = (this.ctx.quality.current as { shadowDistance?: number }).shadowDistance ?? 0;
    if (sd > 0) extent = Math.min(extent, Math.max(30, sd));
    const fwd = cam.getWorldDirection(this.v1);
    fwd.y = 0;
    if (fwd.lengthSq() > 1e-6) fwd.normalize();
    const center = this.v2.copy(this.focus).addScaledVector(fwd, extent * cfg.lookAhead);

    const Z = this.lightDir;
    const X = this.v3.crossVectors(UP, Z);
    if (X.lengthSq() < 1e-6) X.set(1, 0, 0);
    X.normalize();
    const Y = this.v4.crossVectors(Z, X);
    const size = sh.mapSize.x || 1024;
    const texel = (2 * extent) / size;
    const px = Math.round(center.dot(X) / texel) * texel;
    const py = Math.round(center.dot(Y) / texel) * texel;
    const pz = center.dot(Z);
    const tgt = this.sun.target.position;
    tgt.set(0, 0, 0).addScaledVector(X, px).addScaledVector(Y, py).addScaledVector(Z, pz);
    this.sun.position.copy(tgt).addScaledVector(Z, cfg.distance);
    this.sun.target.updateMatrixWorld();

    const c = sh.camera;
    if (c.right !== extent || c.far !== cfg.distance * 2) {
      c.left = -extent;
      c.right = extent;
      c.top = extent;
      c.bottom = -extent;
      c.near = 1;
      c.far = cfg.distance * 2;
      c.updateProjectionMatrix();
    }
    sh.bias = cfg.bias;
    sh.normalBias = texel * cfg.normalBiasTexels;
    sh.radius = cfg.radius;
  }

  private writeGlobals(): void {
    const G = GLOBAL_UNIFORMS;
    const ws = this.eff;
    G.uTime.value = this.ctx.engine.time;
    G.uNight.value = this.nightFactor;
    G.uSunDir.value.copy(this.lightDir);
    G.uSunColor.value.copy(this.sun.color).multiplyScalar(this.sun.intensity / DAY_SUN_INTENSITY);
    G.uFogColor.value.copy(this.fog.color);
    G.uFogNear.value = this.fog.near;
    G.uFogFar.value = this.fog.far;
    G.uWetness.value = ws.wetness;
    G.uSnow.value = this.weatherSim.snowCover;
    G.uSnowLine.value = this.weatherSim.snowLine;
    // uWind is the same Vector3 as this.wind / weather.wind (W07: scaled to the effective wind: storm sky 25 m/s).
    G.uWind.value.copy(this.weatherSim.wind).multiplyScalar(this.override.windScale(this.weatherSim.state, ws));
  }

  // ───────────────── G07 flat worlds (T3 owns this since ASK-T2-mxq511zp: was T2's marked hook) ─────────────────
  /**
   * `worldProfile` from src/features/flatworld, emitted at full cover (the G02 warp / the kind-swap flash). A flat world
   * is not on Earth: no sea, far seas or island scenery (hidden AND idle: no water picking, mask bakes or `waterBody`
   * events), no biome under you (fog tint, view distance, particles and biome skies muted; forced / pushed skies such
   * as G10 moods still show), the clock held at the kind's hour (time commands still set it; never saved as Earth's),
   * the kind's weather held below the player's own lock and settled at once (no rain carried in, dry floor), fog tinted
   * to the kind. Back on Earth: Earth's hour (the payload) and Earth's weather exactly as you left it (the shower, the
   * wet roads, the snow cover).
   */
  private onWorldProfile(e: { profile: 'earth' | 'flat'; kind?: string; hours?: number; weather?: WeatherKind; fog?: number }): void {
    const flat = e.profile === 'flat';
    const hours = e.hours !== undefined && Number.isFinite(e.hours) ? e.hours : null;
    if (flat) {
      if (!this.flat) this.earthWeather = this.weatherSim.snapshot();
      this.flat = true;
      this.flatFogOn = e.fog !== undefined && e.fog !== null && Number.isFinite(e.fog);
      if (this.flatFogOn) this.flatFog.set(e.fog as number);
      if (hours !== null) {
        this.clock.setHours(hours);
        this.envKey.hours = -99; // env map refresh
      }
      this.holds.holdClock(FLAT_OWNER, true);
      const kind = e.weather && WEATHER_KINDS.includes(e.weather) ? e.weather : null;
      this.holds.holdWeather(FLAT_OWNER, kind);
      if (kind && !this.playerWeather()) this.weatherSim.settle(kind);
    } else {
      const was = this.flat;
      this.flat = false;
      this.flatFogOn = false;
      this.holds.holdClock(FLAT_OWNER, false);
      this.holds.holdWeather(FLAT_OWNER, null);
      if (hours !== null) this.setTime(hours); // Earth's hour back (saved again)
      if (was && this.earthWeather) this.weatherSim.restore(this.earthWeather);
      this.earthWeather = null;
      this.waterT = 0; // pick the water body on the next frame
    }
    this.profileView.profile = flat ? 'flat' : 'earth';
    this.profileView.kind = flat ? e.kind ?? 'flat' : null;
    this.override.biomesMuted = flat;
    if (this.ocean) this.ocean.mesh.visible = !flat; // (the far seas: Ocean.update decides again on Earth)
    if (this.scenery) this.scenery.mesh.visible = !flat;
    if (flat) this.flatFrame();
  }

  /** Every frame while flat (after the visibility pass): sea + islands stay hidden, the fog takes the kind's tint. */
  private flatFrame(): void {
    const o = this.ocean;
    if (o) o.mesh.visible = o.farMesh.visible = false;
    if (this.scenery) this.scenery.mesh.visible = false;
    if (this.flatFogOn) this.fog.color.lerp(this.flatFog, 0.9);
  }

  // ─────────────────────────────── quality / post ───────────────────────────────
  private applyQuality(): void {
    const { quality } = this.ctx;
    const q = quality.current as typeof quality.current & { weatherLevel?: number };
    this.qLevel = quality.level === 'low' ? 0 : quality.level === 'medium' ? 1 : 2;
    // Toggling castShadow changes the lights hash → lit materials recompile with/without shadow sampling
    // (renderer.shadowMap.enabled alone would not trigger it). Quality sets shadowMap.enabled.
    this.sun.castShadow = q.shadows;
    const sz = q.shadowMapSize;
    if (this.sun.shadow.mapSize.x !== sz) {
      this.sun.shadow.map?.dispose();
      this.sun.shadow.map = null;
      this.sun.shadow.mapSize.set(sz, sz);
    }
    this.ocean?.setDetail(q.waterDetail, CONFIG.env.maxFar);
    if (this.clouds) this.clouds.mesh.visible = q.clouds;
    this.flight?.setQuality(this.qLevel);
    this.show?.setQuality(this.qLevel);
    this.bio?.setQuality(this.qLevel);
    const wl = THREE.MathUtils.clamp(Math.round(q.weatherLevel ?? this.qLevel), 0, 2);
    this.precip?.setMax(CONFIG.env.weather.drops[wl]);
    this.particles?.setLevel(wl);
    WET_UNIFORMS.uPuddles.value = wl >= 1 ? 1 : 0;
    this.syncPost();
  }

  private postFxAllowed(): boolean {
    const q = this.ctx.quality.current as { postFx?: boolean };
    const s = this.ctx.settings.values as { postFx?: boolean };
    return (q.postFx ?? false) && (s.postFx ?? true);
  }

  private syncPost(): void {
    const { engine, quality } = this.ctx;
    const want = quality.current.bloom;
    if (want && !this.bloomPost) {
      const { width, height } = engine.size;
      const samples = quality.current.antialias && !quality.isMobile ? 4 : 0;
      try {
        this.bloomPost = new BloomPost(engine.renderer, engine.scene, engine.camera, width, height, engine.renderer.getPixelRatio(), samples);
        const p = this.pal;
        this.bloomPost.setParams(p.bloomStrength, CONFIG.env.bloom.radius, p.bloomThreshold);
        if (this.ctx.game.state !== 'boot') this.bloomPost.warm();
      } catch (err) {
        console.warn('[env] bloom unavailable', err);
        this.bloomPost = null;
      }
    } else if (!want && this.bloomPost) {
      if (engine.post === this.bloomPost) engine.post = null;
      this.bloomPost.dispose();
      this.bloomPost = null;
    }
    this.choosePost();
  }

  private choosePost(): void {
    const { engine } = this.ctx;
    let want: typeof engine.post = null;
    if (this.bloomPost) want = this.bloomPost;
    else if (this.turbo > 0.002 && this.postFxAllowed()) {
      if (!this.turboPost) this.turboPost = new TurboDirect(engine.renderer, engine.scene, engine.camera);
      want = this.turboPost;
    }
    if (engine.post !== want && (engine.post === null || engine.post === this.bloomPost || engine.post === this.turboPost)) engine.post = want;
  }

  /** Turbo radial blur + chromatic aberration (Medium/High, settings.postFx), eased in/out. */
  private updateTurbo(realDt: number): void {
    const v = this.ctx.vehicle as { active?: boolean; state?: { turboActive?: boolean; speedKmh?: number } } | undefined;
    const cfg = CONFIG.env.turbo;
    const active = !!(v?.active && v.state?.turboActive) && this.postFxAllowed();
    const speed = (v?.state?.speedKmh ?? 0) / 3.6;
    const target = active ? THREE.MathUtils.clamp(0.35 + 0.65 * (speed / cfg.speedRef), 0, 1) : 0;
    const rate = target > this.turbo ? 1 / cfg.rampIn : 1 / cfg.rampOut;
    this.turbo += THREE.MathUtils.clamp(target - this.turbo, -rate * realDt, rate * realDt);
    const blur = this.turbo * cfg.blur;
    const ab = cfg.aberration;
    this.bloomPost?.setTurbo(blur, ab);
    this.turboPost?.setTurbo(blur, ab);
    this.choosePost();
  }

  /**
   * T2-N02 live feeds: everything env centres on the MAIN camera by hand follows each picture-in-picture camera for its
   * pass (the pass calls apply(inset) then apply(main) to put it back). Sky (onBeforeRender), clouds / scenery
   * (cameraPosition in the shader) and the horizon ring (terrain data centre) need nothing.
   */
  private registerPipFollowers(): void {
    const engine = this.ctx.engine;
    const off = this.ctx.origin.offset;
    const ocean = this.ocean, precip = this.precip, particles = this.particles, screen = this.screen;
    if (ocean) this.unsubs.push(registerCameraFollower(ocean.mesh, (cam) => ocean.follow(cam)));
    if (precip) this.unsubs.push(registerCameraFollower(precip.mesh, (cam) => precip.follow(cam, off.x, off.z, cam === engine.camera)));
    if (particles) this.unsubs.push(registerCameraFollower(particles.mesh, (cam) => particles.follow(cam)));
    if (screen) this.unsubs.push(registerCameraFollower(screen.mesh, (cam) => screen.follow(cam === engine.camera)));
  }

  dispose(): void {
    for (const u of this.unsubs) u();
    this.unsubs.length = 0;
    const { engine } = this.ctx;
    if (engine.post === this.bloomPost || engine.post === this.turboPost) engine.post = null;
    this.bloomPost?.dispose();
    this.turboPost?.dispose();
    this.bloomPost = null;
    this.turboPost = null;
    for (const o of [this.skyDome?.mesh, this.ocean?.mesh, this.ocean?.farMesh, this.clouds?.mesh, this.scenery?.mesh, this.precip?.mesh, this.lightning?.mesh, this.screen?.mesh, this.particles?.mesh, this.hemi, this.sun, this.sun.target]) o?.removeFromParent();
    this.particles?.dispose();
    this.skyDome?.dispose();
    this.ocean?.dispose();
    this.clouds?.dispose();
    this.flight?.mesh.removeFromParent();
    this.flight?.dispose();
    this.deck?.mesh.removeFromParent();
    this.deck?.wilsonMesh.removeFromParent();
    this.deck?.dispose();
    for (const o of this.show?.objects ?? []) o.removeFromParent();
    this.show?.dispose();
    this.bio?.dropMesh.removeFromParent();
    this.bio?.fishMesh.removeFromParent();
    this.bio?.dispose();
    this.scenery?.dispose();
    this.precip?.dispose();
    this.lightning?.dispose();
    this.screen?.dispose();
    this.envRT?.dispose();
    this.pmrem?.dispose();
    this.sun.shadow.map?.dispose();
    if (engine.scene.environment === this.envMap) engine.scene.environment = null;
    this.envMap = null;
  }

  /** Debug helper: current palette (read-only). */
  get palette(): Readonly<Palette> {
    return this.pal;
  }
}
