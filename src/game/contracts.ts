import type { LazyFeatures } from './lazy';
import type * as THREE from 'three';
import type RAPIER from '@dimforge/rapier3d-compat';
import type { Engine } from '../core/Engine';
import type { Origin } from '../core/Origin';
import type { Perf } from '../core/Perf';
import type { Tasks } from '../core/Tasks';
import type { PhysicsBudget } from '../core/PhysicsBudget';
import type { ColliderStreamer } from '../core/ColliderStreamer';
import type { EventBus } from '../core/EventBus';
import type { GameEvents, GameState } from '../core/events';
import type { Input } from '../core/Input';
import type { Physics, SurfaceMaterial } from '../core/Physics';
import type { Quality } from '../core/Quality';
import type { SaveStore } from '../core/Save';
import type { SettingsStore } from '../core/Settings';
import type { CarBuild, CarModelId } from '../vehicle/CarBuild';
import type { CityData, Pose, DistrictId } from '../world/types';
import type {
  BlastInfo, CrashOutcome, ImpactInfo, PlaneState, PlaneTypeId, PlaneVisual, TrackedPlane, WreckPiece, AutopilotFn,
} from '../plane/types';
import type { PartDamageOpts } from '../plane/types';
import type { FeatureMap } from './features';
import type { ICommands } from './commands';
import type { Handoff, Playable } from './registry';

/**
 * MODULE CONTRACTS. Owner: core. Every module implements one interface below in its own directory and is wired in
 * src/game/Game.ts. Modules talk to each other ONLY through these interfaces (via ctx) and through events.
 * If you need something new from another module, add an OPTIONAL member here and note it in your report.
 */

export interface GameSystem {
  readonly name: string;
  /** Called once, in dependency order (see Game.ts). ctx is fully populated with all systems (not yet initialized ones too). */
  init(): Promise<void> | void;
  /** Fixed 60 Hz tick BEFORE physics step: apply forces, gameplay logic. */
  fixedUpdate?(dt: number): void;
  /** Fixed tick AFTER physics step: read body transforms (capture for interpolation). */
  postStep?(dt: number): void;
  /** Every rendered frame. dt = game dt (scaled by slow-mo), alpha = interpolation factor in [0,1). */
  update?(dt: number, alpha: number): void;
  dispose?(): void;
  /**
   * Optional pre-warm hook, called once after every system's init() and before the title screen: make sure every
   * material/pool you will use later EXISTS in the scene (even hidden) so the lead's shader pre-compilation covers it,
   * and do any other one-time GPU work (texture uploads, PMREM). Avoids first-seconds hitches.
   */
  warmup?(): Promise<void> | void;
}

export interface GameContext {
  engine: Engine;
  physics: Physics;
  input: Input;
  events: EventBus<GameEvents>;
  save: SaveStore;
  settings: SettingsStore;
  quality: Quality;
  game: GameActions;
  world: IWorld;
  env: IEnvironment;
  props: IProps;
  npcs: INpcSystem;
  cars: ICarFactory;
  vehicle: IPlayerVehicle;
  cameraRig: ICameraRig;
  fx: IFx;
  audio: IAudio;
  garage: IGarage;
  ui: IUI;
  /** Part 2: plane meshes, flyable planes, breakup/crash physics, GPS navigation + map screen. */
  planeModels: IPlaneFactory;
  planes: IPlaneSystem;
  breakup: IBreakup;
  nav: INav;
  /** The player on foot (cabin walking, falling, landing). */
  walker: IWalker;
  /** Crash replay with many cameras. */
  replay: IReplay;
  /** Agent mode (?agent): text view + forecasts + tap-to-hold controls + command API (window.gca) for AI agents. */
  agent?: IAgent;
  /** Medieval + fantasy towers (src/towers): teleport places, crashable. */
  towers?: GameSystem & { readonly pois: { id: string; name: string; icon: string; pose: Pose }[]; aimAt(ax: number, az: number): number | null };
  /** Missiles, nukes, air-defence sites and the perpetual sky traffic (src/missiles). */
  missiles?: IMissiles;
  /** Part 3: floating origin (absolute = local + origin.offset), endless terrain, highway network. */
  origin: Origin;
  terrain: ITerrain;
  highways: IHighways;
  /** True when ?debug is in the URL. */
  debug: boolean;
  /** Part 4 (Z00): every created feature system by folder name (typed through the augmentable FeatureMap). */
  features: Partial<FeatureMap>;
  /** Z12: load a `load: 'firstUse'` feature now (import its chunk, create, init, join the update order); resolves to
   * its system (null = unknown / filtered / failed). Boot features resolve at once. */
  loadFeature?(name: string): Promise<unknown>;
  /** Z12: code that loads on demand: `pending(feature)`, `load(feature, then)`, `busy` (somebody waits right now). */
  lazy?: LazyFeatures;
  /** Part 4 (Z00): the command language of gca.do, ALWAYS present (also without ?agent): Codex TRY IT, bookmarks, attract. */
  commands: ICommands;
  /** Part 4 (Z00): who the player controls (car, plane or any registered playable: Become). */
  control: IControl;
  /** Part 4 (Z01): frame / system / counter recorder (off by default; ?perf ?perfhud ?debug or "perf start"). */
  perf: Perf;
  /** Part 4 (Z02): frame-budgeted job queue (2 ms / frame; 6 ms behind the fade): enqueue(owner, fn, priority). */
  tasks: Tasks;
  /** Part 4 (Z05): every dynamic body tracked (owner, priority), over-cap sleeping, freezing of settled bodies, the
   * death-spiral guard, stats; track(body, { owner, priority, onFreeze, onRemove, mesh }) / untrack / cleanup. */
  physicsBudget: PhysicsBudget;
  /** Part 4 (Z05): static colliders by ABSOLUTE aabb that exist only near the focus: addStatic(owner, aabb, build). */
  colliders: ColliderStreamer;
  /** Part 4 (Z09, T1): fast teleport streaming. Optional until Z09 lands; G02 teleports / the god menu / the map call it. */
  streaming?: IStreaming;
}

/**
 * Part 4 · Z09 (T1 builds it: src/core/Streaming.ts; declared here by T2 · G02-b so both sides compile against the
 * spec signature, docs/part4/Z09.md). How G02 (src/features/teleport/Teleporter.ts) calls it today:
 *  - `prepare(ax, az, { radius: 160, air })` ONCE per teleport, at full warp cover, with ABSOLUTE coordinates, AFTER G02
 *    re-centred the floating origin itself (> 1 km: origin.shift by the target rounded to originShiftStep), so Z09's
 *    own re-centre finds the target within 1 km (no second shift). Right after, G02 parks the player at the target
 *    with `control.place` (if Z09 makes control.place prepare too, keep it a no-op while `busy` for the same spot).
 *  - The promise resolving (ready OR timed out) is G02's "ready" signal; G02 still holds the cover ≥ 0.55 s and gives
 *    up after 3 s. G02 owns the warp cover (WarpCover, src/features/teleport): Z09 adds no second cover for it.
 *  - G02 emits `teleport.arrived { position (LOCAL), id, ax, az, alt, kind, ms }` at the reveal: Z09's arrival boom
 *    should LISTEN to it (skip `alt === 'meteor'`: G02 already blew a 40 m crater there) rather than emit its own.
 *  - `prepare(ax, az, { prefetch: true })`: the god menu (a place card focused / hovered 300 ms) and the map (a place
 *    card shown 300 ms) warm a destination up: no origin shift, no boost, low priority; rejections are swallowed.
 */
export interface IStreaming {
  prepare(ax: number, az: number, o?: { radius?: number; air?: boolean; prefetch?: boolean }): Promise<{ ms: number; timedOut: boolean }>;
  /** Boosted budgets (uploads × 3, collider builds 4 / frame, tasks 6 ms) while a cover hides the screen. */
  boost(on: boolean): void;
  readonly busy: boolean;
  /** Z09 (T1): the budgets are boosted right now. */
  readonly boosted?: boolean;
  /** Z09 (T1): the last arrival (ms from prepare to ready, timed out, air) for the agent / perf scripts. */
  readonly last?: { ms: number; timedOut: boolean; air: boolean; ax: number; az: number } | null;
  /** Z09-e (T1): an arrival is streaming (or just revealed): background sweeps (place providers…) wait / answer stale. */
  readonly quiet?: boolean;
  /**
   * Z09-n (T1): rush the workers at an ABSOLUTE arrival NOW (cancel elsewhere, cover tiles, colliders), without the
   * origin shift / boost / waiter of prepare(): a warp calls it the frame its cover is up, before its main-thread
   * warm-up frames, then prepare() at the anchor as before (the workers already ran meanwhile).
   */
  early?(ax: number, az: number, o?: { radius?: number; air?: boolean }): void;
}

/** High-level game actions (implemented by Game.ts), used by UI / garage. */
export interface GameActions {
  readonly state: GameState;
  /** HEALTH-909-b: true while the first frames run behind the loading screen (state is already title / driving). */
  readonly settling?: boolean;
  /** From title screen / menu: start driving with the saved current car. */
  play(): void;
  /** Menu "click and fly": start playing straight in the air in this plane. */
  quickFly?(type: PlaneTypeId): void;
  openGarage(): void;
  /** Leave garage and drive the given build (garage "Drive" button). */
  driveFromGarage(build: CarBuild): void;
  pause(): void;
  resume(): void;
  toMainMenu(): void;
  /** Explode if driving & intact, otherwise reset. Same as the 💥/↺ button. */
  explodeOrReset(): void;
  /**
   * The car back on the road, repaired (planes respawn, playables reset). As asked by the player (R, buttons) it clears the scene too;
   * `keepScene` (FR-0019: the `reset` command, every automatic respawn) leaves disasters, projectiles, fires alone.
   */
  requestReset(o?: { keepScene?: boolean }): void;
  /** Called by the title screen after the first user gesture. */
  titleDone(): void;
  /** Part 2: who the player controls while in the 'driving' state. */
  readonly mode: PlayerMode;
  /** Switch control between the car and a plane (called by the plane system on board/exit). Emits 'modeChanged'. */
  setMode(mode: PlayerMode): void;
  /**
   * Slow-motion dip: timeScale drops to `scale` and eases back to 1 over `duration` real seconds. Ignored while
   * `autoslowmo off` (FR-0015) unless `asked`: the player / a command wants exactly this dip.
   */
  slowMo(scale: number, duration: number, asked?: boolean): void;
  /** FR-0015: may the game slow down on its own? Off = automatic dips and holds below 1× are ignored (game/timeOwners.ts). */
  readonly autoSlowMo: boolean;
  /** Called by F08 (`autoslowmo on|off`), which saves the choice. */
  setAutoSlowMo(on: boolean): void;
  /** U03: a deep, long slow-mo dip is running (a big moment: the HUD goes cinematic). */
  readonly slowMoCinematic?: boolean;
  /** Teleport the CAR to a pose with a fade (map teleport). Ignored while the car is exploded. */
  teleportCar(pose: Pose): void;
  /** Part 4 (Z00): an owner blocks gameplay input (god menu, Codex, editor); Game ANDs every block into input.enabled. */
  blockInput(owner: string, on: boolean): void;
  /**
   * Part 4 (Z00): hold a time scale (slow-mo, photo mode, menu backdrop, sliders); null releases the hold.
   * Effective engine.timeScale = min(all holds) × the explosion slow-mo dip. Nobody writes engine.timeScale directly.
   * An owner not listed in game/timeOwners.ts is automatic: its holds below 1× don't count while `autoslowmo off`.
   */
  holdTimeScale(owner: string, scale: number | null): void;
  /**
   * G15 (T2): the input mode override (photo free cam = 'free'): input.mode reads it instead of game.mode while set,
   * so the vehicle keeps simulating with zero input and the generic block (move / look) feeds the free camera.
   */
  setInputMode?(owner: string, mode: PlayerMode | null): void;
  /** G15 (T2): the streaming / shadow focus follows this LOCAL point while set (free cam); null = the player again.
   *  The point is read every frame (pass a live vector); the origin shift moves the focus, the owner its own vector. */
  setFocusOverride?(p: THREE.Vector3 | null): void;
}

/**
 * Who the player controls in the 'driving' state. Part 4 features add theirs by module augmentation:
 *   declare module '../../game/contracts' { interface PlayerModes { hero: true } }
 * Input fills the generic block (moveX/moveY, look, up, down, boost) in every mode except car / plane.
 */
export interface PlayerModes {
  car: true;
  plane: true;
  foot: true;
}
export type PlayerMode = keyof PlayerModes;

/** Part 4 (Z00): the control manager (src/game/control): Become, hand-offs, placement. */
export interface IControl {
  /** What the player controls now (core car / plane adapters, or a registered playable). */
  readonly active: Playable;
  /** Become a registered playable at the same position, velocity and altitude. Resolves to a report ('error: …' on failure). */
  become(id: string, opts?: { keepBehind?: boolean; agl?: number; speed?: number }): Promise<string>;
  /** Pose + motion of what the player controls now (LOCAL coordinates). */
  handoff(out?: Handoff): Handoff;
  /** Move what the player controls to h (LOCAL), keeping it. */
  place(h: Handoff): void;
}

// ─────────────────────────────── world (src/world) ───────────────────────────────
export interface IWorld extends GameSystem {
  readonly data: CityData;
  /** Height of the drivable/walkable surface at x,z (roads, highway decks, terrain, seabed). */
  groundHeightAt(x: number, z: number): number;
  surfaceAt(x: number, z: number): SurfaceMaterial;
  districtAt(x: number, z: number): DistrictId;
  /** Nearest safe road pose to `pos`, oriented along the road in the direction closest to `yaw` (spec §10 reset). */
  findRespawn(pos: THREE.Vector3, yaw: number): Pose;
  /** Is (x,z) in water deeper than CONFIG.world.deepWaterDepth? */
  isDeepWater(x: number, z: number): boolean;
  /** Streaming focus (player car or menu camera). Called by Game every frame. */
  setFocus(pos: THREE.Vector3): void;
  // -- Part 3 (all coordinates LOCAL). The world delegates outside the city/airport to ctx.terrain / ctx.highways. --
  /** Metres offshore over the ocean (0 over land). Planes' out-of-map uses it (ocean side only). */
  oceanDistance?(x: number, z: number): number;
  /** Is (x,z) on a highway carriageway (turbo recharge bonus)? */
  isOnHighway?(x: number, z: number): boolean;
  /**
   * (world) Drivable surface nearest below `y + 1.5` at x,z: the viaduct deck when on it, the street when under it.
   * groundHeightAt() always returns the LOWEST surface (street under an elevated deck).
   */
  groundHeightNear?(x: number, y: number, z: number): number;
}

// ─────────────────────────── environment (src/world/env) ─────────────────────────
export interface IEnvironment extends GameSystem {
  readonly sun: THREE.DirectionalLight;
  /** 0 = day, 1 = full night (lights, emissive windows should follow). */
  readonly nightFactor: number;
  /** PMREM env map for reflective materials (cars). May be null until ready. */
  readonly envMap: THREE.Texture | null;
  /** Shadow camera follows this point (player car). */
  setShadowFocus(pos: THREE.Vector3): void;
  /** Build an env map/lighting rig suitable for a separate scene (garage). Optional. */
  applyTo?(scene: THREE.Scene): void;
  // -- Part 3: day/night clock + weather (optional until the env module implements them; read with fallbacks) --
  /** Game clock in hours 0..24 (day length from settings.dayLengthMin; settings.timeLocked pauses it). */
  readonly clockHours?: number;
  setTime?(hours: number): void;
  readonly weather?: WeatherState;
  /** World wind (m/s incl. gusts), same as GLOBAL_UNIFORMS.uWind. */
  readonly wind?: THREE.Vector3;
  /** 0..1 puddle depth at (x,z) local (noise mask × wetness) — aquaplaning + puddle shading. */
  puddleAt?(x: number, z: number): number;
  /** Patch a road/ground/foliage MeshStandardMaterial so it shows wetness, puddles and snow (onBeforeCompile). */
  patchMaterial?(material: THREE.Material, kind: 'road' | 'ground' | 'foliage' | 'building' | 'vehicle'): void;
}

export type WeatherKind = 'clear' | 'fewClouds' | 'cloudy' | 'overcast' | 'lightRain' | 'heavyRain' | 'storm' | 'fog' | 'snow' | 'sandstorm' | 'blizzard' | 'thickFog' | 'hail'; // G10 (T2): blizzard, thickFog, hail
export const WEATHER_KINDS: readonly WeatherKind[] = ['clear', 'fewClouds', 'cloudy', 'overcast', 'lightRain', 'heavyRain', 'storm', 'fog', 'snow', 'sandstorm', 'blizzard', 'thickFog', 'hail'];

export interface WeatherState {
  kind: WeatherKind; // current (target) state
  transition: number; // 0..1 progress toward `kind`
  cloudCover: number; // 0..1
  rain: number; // 0..1 precipitation intensity (rain or snow by altitude)
  snow: number; // 0..1 (falling snow at the focus)
  fog: number; // 0..1 (1 = ~80 m visibility)
  wetness: number; // 0..1 road wetness (fades in ~1 min, dries over minutes)
  storm: number; // 0..1 (lightning, gusts, turbulence)
  /** Tyre grip multiplier at the focus (1 clear, ~0.75 rain, ~0.65 storm, ~0.45 snow). */
  grip: number;
  visibility: number; // metres
  windSpeed: number; // m/s mean
  gust: number; // m/s current gust on top of the mean
  /** G10 · 0..1 blowing dust (sandstorm: orange streaks, ochre fog, dimmed sun, ~120 m visibility). */
  dust?: number;
  /** G10 · 0..1 share of the precipitation that falls as hail (bouncing ice). */
  hail?: number;
  /** G10 · 0..1 extra-thick air (thickFog, blizzard) pulling visibility down to `thickVis` m. */
  thick?: number;
  thickVis?: number;
}

// ───────────────────────── props & parked cars (src/world/props) ──────────────────
export interface IProps extends GameSystem {
  /** True once a prop (by CityData.props index) has been knocked from its original place. */
  isDisturbed(propIndex: number): boolean;
  /** Remove debris/reset knocked props near pos (optional cleanup). */
  resetAll?(): void;
  /** T7 hook (X07-b): snap a heavy (fixed) prop loose — item = the collider tag's id; LOCAL dir. false = no live body. */
  topple?(item: number, dir: THREE.Vector3, speed: number): boolean;
  /**
   * S05 (T5): extra lamp heads for the props night pass (glow sprite, ground light pool, pooled real-light candidate).
   * `fn` runs in every props cull pass with the LOCAL camera position and calls `lamp(x, y, z, size, poolRadius,
   * groundY, realLightCandidate, d2)` (LOCAL coords; d2 = squared distance for the nearest-first light pick) per lamp.
   * Returns unregister.
   */
  addLampSource?(fn: (lamp: LampSink, camX: number, camY: number, camZ: number) => void): () => void;
}

/** S05: a lamp head for the props night pass (see IProps.addLampSource). S05-b: optional `color` (hex, sRGB) tints the
 *  glow, the light pool and the pooled real light (neon towns); omitted / < 0 = the warm street-lamp colour. */
export type LampSink = (x: number, y: number, z: number, size: number, poolR: number, groundY: number, candidate: boolean, d2: number, color?: number) => void;

// ─────────────────────────────── pedestrians (src/npc) ───────────────────────────
export interface INpcSystem extends GameSystem {
  readonly activeCount: number;
  /** Part 3: register a small ambient spot (rest stop, viewpoint) where a few NPCs idle/wander; returns an id. */
  addAmbientSpot?(spot: { position: THREE.Vector3; radius: number; count: number; benches?: { p: THREE.Vector3; yaw: number }[] }): number;
  removeAmbientSpot?(id: number): void;
  /** Crowd sites for the map / minimap (LOCAL x/z; one entry per mini crowd, the concert as a single entry). */
  crowdSpots?(): readonly { x: number; z: number; count: number; concert: boolean }[];
  /** The player's on-foot character (same skinned mesh as the pedestrians). The caller adds .object to the scene. */
  createAvatar?(): AvatarHandle | null;
  /** A group of animated people in one draw call (plane passengers / flight attendants), same seed = same people. */
  createAvatarGroup?(looks: ('passenger' | 'hostess')[], seed: number): AvatarGroupHandle | null;
  /** C01: everyone within radius renders as a dark silhouette with an electric rim for `seconds` (lightning X-ray). */
  xray?(center: THREE.Vector3, radius: number, seconds: number): void;
  /** F11 (T8): a loud sound (a ship's horn): heads within radius turn toward it (LOCAL point). */
  hear?(pos: { x: number; y: number; z: number }, radius: number): void;
}

/** A single directly-driven pedestrian-style character (the player on foot). */
/** A plane of the perpetual sky traffic (map / agent). ax/az ABSOLUTE, alt = absolute y, heading deg (0 = north). */
export interface SkyPlaneInfo {
  id: number;
  type: import('../plane/types').PlaneTypeId;
  name: string;
  ax: number;
  az: number;
  alt: number;
  heading: number;
  speed: number;
  hit: boolean;
  // ── P04 busy skies (T7): every flight of every tier is listed; the nearest are real planes ──
  /** A real plane right now (body, colliders); false = data / impostor (actions promote it on demand, ~1 frame). */
  real?: boolean;
  /** Destination (airport or far place), flight number / callsign / registration, people on board. */
  dest?: string;
  flightNo?: string;
  pax?: number;
  /** 'cruise' | 'takeoff' | 'approach' (on final) | 'landing' (rolling out) | 'parked'. */
  phase?: string;
}

/** An air-defence site (map / agent). */
export interface LauncherInfo {
  id: string;
  name: string;
  kind: string;
  ax: number;
  az: number;
  tubes: number;
  ready: number;
  warhead: string;
  blurb: string;
}

/** Missiles + nukes + sky traffic + the control room (src/missiles). */
export interface IMissiles extends GameSystem {
  readonly sky: SkyPlaneInfo[];
  readonly sites: LauncherInfo[];
  readonly pois: { id: string; name: string; icon: string; pose: Pose }[];
  readonly controlling: boolean;
  /** Streaming focus while in the control room, else null. */
  readonly focus: THREE.Vector3 | null;
  /** Into the control room of a site, aiming at a sky plane. Returns '' or an error. */
  enterControl(siteId: string, planeId: number): string;
  exitControl(): void;
  fire(n?: number, opts?: { all?: boolean; spread?: boolean }): string;
  steer(u: number, v: number): void;
  ram(planeId: number | null): string;
  /**
   * SH05 · flying: the ram autopilot dives into a ship. `aim` returns the LOCAL point to fly at (the ships feature leads
   * the moving hull) or null when the ship is gone; null = off. Replaces a plane ram (and vice versa). `name` for HUD text.
   */
  ramShip?(aim: (() => THREE.Vector3 | null) | null, name?: string): string;
  nuke(planeId: number | null, at?: { x: number; z: number }): string;
  /** Aim the control room's launcher exactly at its target. */
  autoAim?(): void;
  /** A spectator camera has the view (riding your nuke / missile, or following the plane you hit): input is off. */
  readonly viewing?: boolean;
  /** Switch the view: 'missile' = ride your newest missile / nuke in flight, 'hit' = the plane you just hit, null = back. */
  spectate?(kind: 'missile' | 'hit' | null): string;
  /** The cameras on offer right now (plane HUD dock buttons): your nuke / missile in flight, the plane you hit. */
  camOffer?(): { missile: 'nuke' | 'missile' | null; hit: boolean };
  /** Replay: the other plane worth recording with yours (the ram target, the plane you hit, else the nearest). */
  coSubject?(fallback?: unknown): unknown;
  /** WATCH IT (map, flying): your plane keeps a good distance from this sky plane (far enough for a nuke), your camera looks at it; null = stop. */
  watchPlane?(planeId: number | null): string;
  /** The sky plane you are watching (for the camera), else null. */
  readonly watchFocus?: THREE.Vector3 | null;
  /** Its name while you watch one (the HUD's STOP WATCHING button), else null. */
  readonly watchingName?: string | null;
  // ── P02 SHOOT DOWN (T7) ──
  /** Fly onto this sky plane's tail and hand it to you (a jet; civil planes become a Viper, car / foot / hero arrive
   * in a Viper 4 km behind it); null = cancel. Returns a report (errors start with "error:"). */
  shootDown?(planeId: number | null): string;
  /** The running intercept (HUD diamond, agent state), else null. */
  readonly intercept?: { phase: string; targetId: number; range: number; slotErr: number; dv: number } | null;
  // ── P04 busy skies (T7) ──
  /** Take this sky plane's controls: it leaves the sky, your flight starts in its type at its pose and speed. */
  board?(planeId: number): string;
  /** Per-part damage on a sky plane in energy units (E03 lightning, meteors, H05): = ctx.skyTraffic.damage. */
  damageSkyPlane?(id: number, part: string, energy: number): void;
  // ── S09 live SAM sites (T7 for T5's base turrets) ──
  /** A turret that launches real SAMs (X01 homing missiles: flares decoy them) at sky-traffic planes within 6 km and at
   * you while `hostileWhen()` is true. Same id again = replaced. */
  addSite?(site: SamSiteInput): void;
  removeSite?(id: string): void;
}

/** S09: a live SAM site (missiles.addSite). */
export interface SamSiteInput {
  id: string;
  /** ABSOLUTE launch point (top of the launcher). */
  pos: { x: number; y: number; z: number };
  kind: 'duo' | 'quad' | 'octo';
  /** true = the base is alerted: you are a target too (asked at 2 Hz; also the sky planes are). */
  hostileWhen?: () => boolean;
  /** false = it can't fire now (wrecked, disabled); default always. */
  armedWhen?: () => boolean;
  /** Name in the launch warning ("SAM launch · <name>"). */
  name?: string;
  /** Called on every launch (recoil / smoke on your turret): LOCAL launch point, launch direction, target. */
  onLaunch?: (pos: THREE.Vector3, dir: THREE.Vector3, target: 'player' | 'sky') => void;
}

/** Several independently animated people in one mesh (src/npc/AvatarGroup). Matrices are absolute world matrices. */
export interface AvatarGroupHandle {
  readonly object: THREE.Object3D;
  readonly count: number;
  play(i: number, clip: string, fade?: number, rate?: number, restart?: boolean): void;
  clipDone(i: number): boolean;
  setMatrix(i: number, m: THREE.Matrix4): void;
  hide(i: number): void;
  setFill(level: number): void;
  update(dt: number): void;
  dispose(): void;
}

export interface AvatarHandle {
  readonly object: THREE.Object3D;
  visible: boolean;
  /** Clip name from the pedestrian set: idle, walk, run, sit, tumble, fallBack, lieBack, getUpBack, flinch, cheer… */
  play(clip: string, fade?: number, rate?: number, restart?: boolean): void;
  /** The current non-looping clip has finished. */
  readonly clipDone: boolean;
  /** World matrix of the feet origin (yaw included; the avatar applies its own body scale). */
  setMatrix(m: THREE.Matrix4): void;
  /** Emissive fill (0..1): cabin lights at night etc. */
  setFill?(level: number): void;
  update(dt: number): void;
  dispose(): void;
}

/**
 * Agent mode (src/agent, ?agent): lets an AI agent play from text. A live text view (state, held controls, autopilot,
 * a forecast of the next seconds, queued commands), keys that latch (a tap = a timed hold), a command language with
 * timing ("pitch up 2; wait 2; split") and a turn-based freeze. window.gca is the JS entry point.
 */
export interface IAgent extends GameSystem {
  /** Simulation frozen (turn-based): fixed updates stop, the frame stays on screen. */
  readonly frozen: boolean;
  /** Run a command string; returns a report (results + the new forecast). */
  run(cmds: string): string;
  /** The current text view. */
  text(): string;
}

/** Live flight internals for agent forecasts (the agent clones them; never mutate). */
export interface FlightSnapshot {
  model: unknown; // FlightModel
  inputs: unknown; // FlightInputs
  body: RAPIER.RigidBody;
  rest: number; // wheel rest height below the body origin
  throttle: number;
  spool: number; // mean spool of the working engines
  idle: number; // idle thrust fraction
  tailExplodeIn: number | null;
  share?: number; // working engines / all (speed response)
}

/** Crash replay (src/replay): records the flown plane, plays the crash back from many cameras (sim frozen). */
export interface IReplay extends GameSystem {
  readonly active: boolean;
  readonly canReplay: boolean;
  readonly camName: string;
  /** Playback speed this frame (slow motion around explosions / impacts). */
  readonly speed: number;
  start(): void;
  stop(): void;
  restart(): void;
  nextCam(): void;
  /** Per frame while replaying (Game calls it instead of the simulation). */
  play(realDt: number): void;
  /** Record another plane (a sky plane hit by a missile) + extra objects (the missiles) instead of yours. */
  watch?(visual: import('../plane/types').PlaneVisual, extra: THREE.Object3D[]): void;
  addExtra?(obj: THREE.Object3D): void;
  /** While replaying: where the world should stream around (the replayed plane), else null. */
  readonly focus?: THREE.Vector3 | null;
  // ── F12 · Replay 2.0 (T2): auto-edited replays of any big moment (cars, heroes, chaos), saved clips, export ──
  /** Auto-edited replay of the last key moment (chase → ground slow-mo → top). seconds = a short quick replay (the
   * director's second angle), at = the moment's point (LOCAL), avoid = the angle just used. False = nothing to replay. */
  startAuto?(opts?: { seconds?: number; avoid?: string; at?: THREE.Vector3; angle?: string; saved?: number }): boolean;
  /** Copy the current (or last played) clip into a session slot. Returns the number saved, or -1. */
  save?(): number;
  /** Saved clips this session. */
  readonly saved?: number;
  /** Play the clip once while recording the canvas: a WebM Blob (null when unsupported / nothing to play). */
  exportClip?(): Promise<Blob | null>;
}

/** The player on foot (walking in plane cabins, falling out, landing): owner core/lead (src/walk). */
export interface IWalker extends GameSystem {
  readonly active: boolean;
  readonly mode: 'off' | 'cabin' | 'fall' | 'ground';
  readonly firstPerson: boolean;
  /** Where the character is (streaming / shadow focus) while active, else null. */
  readonly focus: THREE.Vector3 | null;
  readonly seated: boolean;
  /** Context actions for the UI. */
  readonly canTakeControls: boolean;
  readonly canStepOut: boolean;
  canStart(): boolean;
  start(): boolean;
  stop(): void;
  /** F: take the controls back (near the cockpit) / step out of a stopped wreck. */
  interact(): void;
  toggleView(): void;
  lookOutWindow(): void;
  /** On the ground after falling out: a new plane in the air right here / back to the car. */
  flyAgain(): void;
  /** Part 4 (Z00): straight into the world on foot at a LOCAL position (falls when above the ground). */
  enterWorld?(pos: THREE.Vector3, vel: THREE.Vector3, yaw: number): void;
  /** Part 4 (Z00): velocity / facing while outside (fall / ground modes). */
  readonly worldVelocity?: THREE.Vector3;
  readonly worldYaw?: number;
}

// ─────────────────────────── car models (src/vehicle/models) ─────────────────────
export interface CarModelInfo {
  id: CarModelId;
  name: string; // original, fictional name
  description: string;
}

export interface CarDimensions {
  /** Local wheel centers at stock ride height: FL, FR, RL, RR. Car faces +Z, left side is +X. */
  wheelPositions: THREE.Vector3[];
  wheelRadius: number; // includes the build's wheel size
  wheelWidth: number;
  /** Chassis collider half extents (box) and its center offset in local space. */
  halfExtents: THREE.Vector3;
  colliderOffset: THREE.Vector3;
  /** Approx mass in kg for this body style. */
  mass: number;
  /**
   * Part 4 (T6 · V03): the chassis as several boxes (local half extents + centre) instead of one halfExtents box,
   * e.g. a semi tractor's cab + low chassis rails so a trailer nose swings over the fifth wheel. First = main.
   */
  colliders?: { half: THREE.Vector3; offset: THREE.Vector3 }[];
}

export interface WheelVisual {
  /** Positioned at the wheel center (local to car root); vehicle sets .position.y for suspension and .rotation.y for steering. */
  pivot: THREE.Object3D;
  /** Child of pivot; vehicle sets .rotation.x for rolling. */
  spin: THREE.Object3D;
}

export interface CarVisual {
  readonly root: THREE.Group;
  readonly dims: CarDimensions;
  readonly wheels: WheelVisual[]; // FL, FR, RL, RR
  /** Named detachable parts (hood, doorL, doorR, bumperF, bumperR, trunk, spoiler...). Values are children of root. */
  readonly parts: Record<string, THREE.Object3D>;
  applyBuild(build: CarBuild): void;
  setLights(state: { brake: boolean; reverse: boolean; headlights: boolean; underglow: boolean }): void;
  /** Deform the body near a local-space point. */
  dent(localPoint: THREE.Vector3, localDir: THREE.Vector3, strength: number): void;
  /** 0 intact, 1 cracked, 2 shattered (all windows). */
  setGlassDamage(level: 0 | 1 | 2): void;
  /** 0..1 charred black (explosion). */
  setCharred(amount: number): void;
  /** Remove a part from the car root and return it (world transform preserved by the caller). */
  detachPart(name: string): THREE.Object3D | null;
  /** Restore all parts/damage to pristine. */
  repair(): void;
  update(dt: number): void;
  dispose(): void;
  /** Part 3 (carmodels): exhaust tip outlets in root-local space, pointing -Z (turbo flames). */
  readonly exhaustPoints?: THREE.Vector3[];
  /** Part 3 (carmodels): rear upper body corners (left, right) in root-local space (glide vapour trails). */
  readonly rearCorners?: THREE.Vector3[];
  /** Part 3 (carmodels): headlight lamp centres (left, right) in root-local space, facing +Z (spotlight mounts). */
  readonly headlightPoints?: THREE.Vector3[];
  /** Part 4 (T6): multiplier of every lamp's glow (1 normal, 0 dark, > 1 surge): engine-stall flicker. */
  setLampLevel?(k: number): void;
  /**
   * Part 4 (T6 · V05): fold the body in at a local point: everything within ~`radius` of the impact line moves
   * `depth` m along `localDir` (into the car), less with depth (a crumple zone, wrinkled), no per-dent cap. Repair
   * undoes it. Absent = callers fall back to dent().
   */
  crumple?(localPoint: THREE.Vector3, localDir: THREE.Vector3, depth: number, radius: number): void;
  /**
   * Part 4 (T6 · V05): clip the visual at a car-space plane (x, y, z = normal, w = offset): fragments with
   * dot(n, p) + w > 0 are cut away when `side` = 1, kept when −1; 0 = whole. Always compiled (no shader change).
   */
  setSplit?(plane: THREE.Vector4, side: number): void;
  /** Part 4 (T6 · V05): a second visual sharing this one's geometry (its own cloned materials) for the split rear half. */
  splitClone?(): CarVisual | null;
  /**
   * Part 4 (T6 · V05-b): root-local z where this visual tears in two (a mask-based visual can only cut at a slice
   * boundary: generated cars). Absent = the caller picks the cut (hero cars: between the axles).
   */
  readonly splitZ?: number;
  /** T6 (ASK-T2 rewind): body geometry back to pristine (dents / crumples only: parts, glass, char stay). */
  resetDeform?(): void;
  /** T6 (ASK-T2 rewind): put a detached part back at home (the caller took it from its debris). false = not detached. */
  reattachPart?(name: string): boolean;
}

export interface ICarFactory extends GameSystem {
  readonly models: CarModelInfo[];
  create(build: CarBuild, opts?: { lod?: 'high' | 'low' }): CarVisual;
  /**
   * One merged low-poly geometry (~1-3k tris) per model for INSTANCED parked cars. Must have 'position', 'normal',
   * 'color' (baked vertex colours for non-paint parts) and a float attribute 'paintMask' (1 = body paint, tinted per
   * instance; 0.5 = glass; 0 = other). Car faces +Z, origin on the ground under the car center. Return null if unsupported.
   */
  instancingGeometry?(model: CarModelId): THREE.BufferGeometry | null;
  /**
   * Part 3 (carmodels): fake headlight beams matching instancingGeometry (same local frame) for night traffic /
   * parked cars: non-indexed position/normal/color (pre-faded intensity) — draw additive, depthWrite off.
   * Note instancingGeometry's paintMask 0.25 marks lamp lenses (baked warm-white front / red rear): emissive at night.
   */
  instancingBeamGeometry?(model: CarModelId): THREE.BufferGeometry | null;
}

// ─────────────────────────── player vehicle (src/vehicle) ─────────────────────────
export interface WheelState {
  position: THREE.Vector3; // world contact point (or hard point if airborne)
  normal: THREE.Vector3;
  contact: boolean;
  slip: number; // 0..1 combined slip (skid intensity)
  surface: SurfaceMaterial;
  rpm: number;
}

export interface VehicleState {
  position: THREE.Vector3; // interpolated visual position
  quaternion: THREE.Quaternion;
  velocity: THREE.Vector3;
  forward: THREE.Vector3;
  speed: number; // m/s, signed along forward
  speedKmh: number; // absolute
  rpm: number;
  rpmNorm: number; // 0..1 idle..redline
  gear: number; // -1 R, 0 N, 1..5
  throttle: number;
  brake: number;
  steer: number;
  handbrake: boolean;
  airborne: boolean;
  upsideDown: boolean;
  exploded: boolean;
  boost: number; // 0..1 turbo spool (upgraded engine)
  wheels: WheelState[];
  // -- Part 3 (optional until the vehicle module fills them) --
  turboCharge?: number; // 0..1 meter
  turboActive?: boolean; // boosting right now
  airborne3?: { active: boolean; time: number; distance: number; predicted: number; gliding: boolean; rolling: boolean; rolls: number };
  headlights?: 'off' | 'low' | 'high';
  aquaplaning?: boolean;
  // -- Part 4 (T6, engine stall: IPlayerVehicle.stall) --
  /** Seconds left of an engine stall (lightning): > 0 = the engine is dead / cranking. 0 or absent = running. */
  stalled?: number;
  /** 0..~2 electrical level of the lamps and the dash: 1 normal, flickers / dims during a stall, > 1 = surge. */
  lampLevel?: number;
  /** Part 4 (T6 · V05 tyres): bit i = tyre i is flat (FL FR RL RR = bits 0..3). 0 or absent = all inflated. */
  flatTyres?: number;
  /** Part 4 (T6 · G02-b): game seconds of invincibility left (IPlayerVehicle.invincible). 0 or absent = takes damage. */
  invincible?: number;
  /**
   * Part 4 (T6 · V03): length / height (m) of what is driven when it is bigger than a car: a generated vehicle's body,
   * a semi + its trailer (front bumper to the trailer's tail). Absent = measure the visual (hero cars). F03's chase
   * camera pulls back / up over it.
   */
  rigLength?: number;
  rigHeight?: number;
  // -- Part 4 (T6 · V05 Damage 2.0) --
  /** 0..1 how far a popped hood stands up (hood-camera hint: > 0.5 = the hood blocks the lower half of the view). */
  hoodOpen?: number;
  /** Bit i = wheel i was torn off (the corner rides on the chassis). 0 or absent = all on. */
  wheelsOff?: number;
  /** Engine: 0 fine, 1 smoking, 2 burning (cooks off after a few seconds unless extinguished). */
  engine?: number;
  /** Seconds of fuel leak left (a glossy trail you can light). 0 or absent = no leak. */
  leaking?: number;
  /** Split in two at the mid-plane (you drive the front half). */
  split?: boolean;
}

export interface IPlayerVehicle extends GameSystem {
  readonly active: boolean;
  readonly state: VehicleState;
  /** Interpolated visual root (null when not spawned). */
  readonly object: THREE.Object3D | null;
  readonly visual: CarVisual | null;
  readonly chassis: RAPIER.RigidBody | null;
  readonly build: CarBuild | null;
  spawn(build: CarBuild, pose: Pose): void;
  despawn(): void;
  /** Live-apply a new build (visuals + physics tuning) without respawning. */
  applyBuild(build: CarBuild): void;
  explode(): void;
  /** T2-N10 (T6): uniform live size of the driven car, 0.1–12 (1 = stock; a new body starts at 1). */
  setScale?(s: number): void;
  /** T2-N10 (T6): the current size (setScale). */
  readonly sizeScale?: number;
  /** Respawn repaired, upright, still, at the nearest safe road pose (or at `pose` if given). */
  reset(pose?: Pose): void;
  flip(): void;
  /**
   * Part 4 (T6): engine cut for `seconds` (a lightning strike): no drive force, no turbo, the rpm dies, the lamps
   * and the dash flicker, then the starter cranks it and it catches. Again while stalled = extends it (and re-arcs);
   * 0 = crank it back to life now. Ignored when exploded / not spawned.
   */
  stall?(seconds: number): void;
  /**
   * Part 4 (T6 · V05 tyres): burst tyre `wheel` (0..3 = FL FR RL RR): bang + rubber shreds, radius × 0.8, grip × 0.4,
   * the car pulls to that side and the rim sparks on hard ground (`vehicle.tyre` event). `delay` = s before the bang.
   * false = already flat / no car / exploded. Reset (or repairTyres) re-inflates. F01 blast waves call it via blastWave.
   */
  burstTyre?(wheel: number, cause?: string, delay?: number): boolean;
  /** Part 4 (T6 · V05 tyres): re-inflate every tyre now (no reset). */
  repairTyres?(): void;
  /**
   * Part 4 (asked of T6 by T2 · G02-b; spec G02 `invincibleS: 2`): for `seconds` of game time the player's car / truck
   * takes no damage: F01 blast waves (blastWave), crash landings (no dent, no explosion), contact dents and tyre bursts
   * (except cause 'command') are ignored. explode() itself still works (X / 💥, scripted kills). Again while active =
   * extends it; 0 = end now. G02's ☄ meteor arrival calls it with 2 s when it puts you in the crater (until it exists,
   * a local shield in the teleporter re-inflates the tyres there).
   */
  invincible?(seconds: number): void;
  /**
   * Part 4 (T6, V01): drive a GENERATED vehicle (a ctx.fleet def, any scale 0.5–4) instead of a garage build; same
   * physics / HUD / camera / reset / explode. `playable` = the Become entry that owns it (ctx.control.active).
   */
  spawnDef?(defId: string, pose: Pose, o?: { scale?: number; color?: string; seed?: number; finish?: string }, playable?: Playable | null): boolean;
  /** FR-0004 (T8): the front door on a side (+1 left): its name + bounds (root frame), null = none; pose it 0 shut … 1 open. */
  boardDoor?(side: 1 | -1, out: THREE.Box3): 'hood' | 'trunk' | 'doorL' | 'doorR' | 'doorL2' | 'doorR2' | null;
  poseDoor?(name: 'hood' | 'trunk' | 'doorL' | 'doorR' | 'doorL2' | 'doorR2', k: number): boolean;
  /** Part 4 (T6, V01): the fleet def being driven, null = a garage build. */
  readonly defId?: string | null;
  /** Part 4 (T6, V01): the registered playable that owns the current car (fleet.<id>), null = the core car. */
  readonly playable?: Playable | null;
  /**
   * Part 4 (T6 · V03): a trailer's kingpin rests on the car: `kg` of static load at local z (0 = none). The axles
   * around it get stiffer springs (same ride height) and the drive axles the traction of a real hitch load.
   */
  setHitchLoad?(kg: number, z: number): void;
  /** Part 4 (T6 · ASK-T2 rewind): the car's exact state beyond its chassis body (T2-N05, src/replay/rewind/types.ts). */
  readonly rewindable?: import('../replay/rewind/types').IRewindable;
  /** T4 (F13 sinkholes): drop / restore G.WORLD from the chassis colliders AND the wheel ray filter (reset restores it). */
  groundless?(on: boolean): void;
}

// ─────────────────────────────── camera (src/camera) ─────────────────────────────
export type CameraMode = 'chase' | 'hood' | 'orbit' | 'cinematic' | 'showcase';

export interface ICameraRig extends GameSystem {
  readonly mode: CameraMode;
  /** Cycle chase → hood → orbit → chase (C / camera button). */
  cycleMode(): void;
  setMode(mode: CameraMode): void;
  shake(intensity: number, duration: number): void;
  /** T4 (F13): continuous ground vibration (quakes): `amount` on the Shake vibration channel (1 = top-speed buzz) for `seconds`. */
  vibrate?(amount: number, seconds: number): void;
  /** Short orbit around a point (explosion); ends by itself or on skipCinematic(). */
  startCinematic(target: THREE.Vector3, duration: number): void;
  skipCinematic(): void;
  /** Snap behind the car (after reset/spawn). */
  snap(): void;
  /** Feed orbit-drag input (pixels) from UI pointer events in orbit mode. */
  orbitDrag?(dx: number, dy: number): void;
  /**
   * Part 2 (camera): the concrete view, for HUD labels. In plane mode `mode` maps cockpit/wing → 'hood' and
   * crash/explosion shots → 'cinematic'; `view` names them exactly.
   */
  readonly view?: 'chase' | 'hood' | 'orbit' | 'cockpit' | 'wing' | 'cinematic' | 'showcase';
  // -- Part 4 (F03, T2): camera override (director shots, G15 free cam / drone, …) --
  /**
   * Hand the camera to a pose provider (null = give it back, blending home over `blendOut` s, default the
   * override's own blendOut). A new override replaces the current one (its onEnd gets 'replaced'). The rig
   * composes it over whatever drove the camera this frame (chase, plane, walker, hero…) in lateUpdate().
   */
  setOverride?(o: CameraOverride | null, blendOut?: number): void;
  /**
   * Part 4 (G06, T2): a full-time camera owner (the editor's free-fly camera) asks the rig to stop computing its
   * chase / hood / plane views underneath (saves the work, no smoothing state to fight). lateUpdate still composes the
   * override. Owners stack; off for the last one = the rig snaps behind the car on its next frame.
   */
  yield?(owner: string, on: boolean): void;
  /** The live override (null while none, or while only blending home). */
  readonly override?: CameraOverride | null;
  /**
   * Compose the override over the camera as written this frame. Call it from a `postCamera` feature (after the
   * walker / missiles / heroes drove the camera); several callers per frame are fine (it runs once per frame).
   */
  lateUpdate?(): void;
  /**
   * Part 4 (G03, T2): Become swap feel: the camera eases from `from` (the view before the swap, LOCAL) to the new
   * playable's camera over `seconds` real seconds, with a FOV punch of `punchDeg` settling in `punchS`. The new
   * playable's snap() does not cancel it; an override (director shot, free cam) does. Composed in lateUpdate().
   */
  swapEase?(from: { pos: THREE.Vector3; quat: THREE.Quaternion; fov: number }, seconds: number, punchDeg?: number, punchS?: number): void;
  /**
   * Part 4 (T2-N11, T2): world tilt. The horizon rolls toward the screen projection of this gravity direction (unit,
   * world), eased over `easeS`, composed last in lateUpdate; `follow` false = eases back level.
   */
  setTilt?(x: number, y: number, z: number, follow: boolean, easeS?: number): void;
  /**
   * Part 4 (T2-N14, T2): pocket planets. The local "up" (unit, world; null = world up again) for `owner`, the frame's
   * rotation centre (LOCAL) and the chase pull-back multiplier: car views are composed upright and turned onto the
   * planet, other modes roll the horizon to −up.
   */
  setUpFrame?(owner: string, up: THREE.Vector3 | null, centre?: THREE.Vector3, pull?: number): void;
}

/** F03: the pose an override writes each frame (CamPose satisfies it). LOCAL coordinates, design FOV (16:9, deg). */
export interface CameraOverridePose {
  readonly pos: THREE.Vector3;
  readonly quat: THREE.Quaternion;
  fov: number;
}

/** F03: a camera driver plugged into the rig (ICameraRig.setOverride). Times are REAL seconds. */
export interface CameraOverride {
  /** Owner id ('director', 'photo', …). */
  readonly owner: string;
  /** Blend in from the live camera (0 = cut). */
  blendIn: number;
  /** Blend back home when it ends by itself (pose() returned false) or is cancelled (0 = cut). */
  blendOut: number;
  /** Apply the rig's trauma shake on top (F01 delayed shakes, blasts). Default true; free cam: false. */
  shake?: boolean;
  /** C / pad CAM / a camera drag ends it (onEnd 'cancel'). Default true. */
  cancellable?: boolean;
  /** G15: the pose's fov is the exact vertical lens (1–150°): no aspect correction, no bullet-time lens offset. */
  rawFov?: boolean;
  /** Fill `out` with this frame's pose (dt = real seconds). Return false when finished: the rig blends home. */
  pose(dt: number, out: CameraOverridePose): boolean;
  /** Subject to swing around while blending (spherical blend), or null for a straight blend. */
  pivot?(): THREE.Vector3 | null;
  /** The rig ended it: done = pose() returned false, cancel = the player took the camera, replaced = another override. */
  onEnd?(reason: 'done' | 'cancel' | 'replaced'): void;
  /** Floating origin: subtract (dx, dz) from cached world-space points (only if the owner doesn't listen to originShift). */
  shift?(dx: number, dz: number): void;
}

// ─────────────────────────────── effects (src/fx) ────────────────────────────────
export interface FireHandle {
  stop(): void;
}

export interface IFx extends GameSystem {
  explosion(pos: THREE.Vector3, scale: number): void;
  sparks(pos: THREE.Vector3, normal: THREE.Vector3, intensity: number): void;
  dust(pos: THREE.Vector3, intensity: number, color?: THREE.ColorRepresentation): void;
  smoke(pos: THREE.Vector3, intensity: number): void;
  glassShards(pos: THREE.Vector3, count: number): void;
  /** Persistent fire+smoke attached to an object (burning wreck). */
  attachFire(target: THREE.Object3D, localOffset?: THREE.Vector3, scale?: number): FireHandle;
  /** Remove all transient effects, fires and skid marks (on reset). */
  clearAll(): void;
  /** FR-0019 (T4): the car jumped (reset / short teleport) and the scene's effects stay: only its own trails restart. */
  carMoved?(): void;

  // -- Part 2 (planes). All optional until the fx module implements them; callers use optional chaining. --
  /**
   * Momentum-correct explosion (SPEC-PART2 section 12): particles inherit `velocity` (fireball ~90%, smoke ~60%,
   * sparks 100%) then drag toward the wind. `radius` = fireball radius (car ~6, prop ~10, bizjet ~25, airliner ~45,
   * jumbo ~70). nearSurface adds a dust ring ('ground') or spray ring ('water') when within ~100 m of it.
   */
  /** T2 hook (T2-N13-b): every live puff / fireball / fire / fuel patch / flash within radius of a LOCAL point vanishes now. */
  clearNear?(center: THREE.Vector3, radius: number): number;
  explosionEx?(o: { position: THREE.Vector3; velocity?: THREE.Vector3; radius: number; kind?: 'car' | 'engine' | 'plane' | 'secondary' | 'impact'; nearSurface?: 'ground' | 'water' | null; light?: boolean }): void;
  /** World-space fire+smoke trail on a moving object (burning engine/tail/wreck): flames stretched by airflow, smoke ribbon left in the sky. */
  attachTrail?(target: THREE.Object3D, localOffset: THREE.Vector3, o: { fire: number; smoke: number; size: number; cap?: number }): TrailHandle;
  /** Water impact: spray plume (height ~ speed squared), splash ring, foam. */
  splash?(o: { position: THREE.Vector3; velocity: THREE.Vector3; size: number }): void;
  /** Continuous spray sheet behind a skimming object (call every frame while skimming). */
  spraySheet?(position: THREE.Vector3, velocity: THREE.Vector3, intensity: number): void;
  steam?(position: THREE.Vector3, size: number): void;
  bubbles?(position: THREE.Vector3, size: number): void;
  /** Burning fuel patch on the ground or floating on water (slick); burns `duration` s. */
  fuelFire?(o: { position: THREE.Vector3; velocity?: THREE.Vector3; size: number; duration: number; onWater: boolean }): void;
  /** Ground scrape / plough gouge decal segment from a to b (call repeatedly while sliding). */
  gouge?(a: THREE.Vector3, b: THREE.Vector3, width: number): void;
  /** Small non-colliding debris fragments (fan blades, cowling, panels, paper-like insulation) inheriting velocity. */
  debrisBurst?(o: { position: THREE.Vector3; velocity: THREE.Vector3; count: number; size: number; kind?: 'metal' | 'panel' | 'paper' | 'cushion' }): void;
  /** White mist puff (cabin depressurization). */
  mist?(position: THREE.Vector3, velocity: THREE.Vector3, size: number): void;
  /** Scorch decal on a building facade (vertical surface). */
  scorch?(position: THREE.Vector3, normal: THREE.Vector3, size: number): void;
  /** The fx clock (crash replay records it). */
  readonly clock?: number;
  /** Pooled light flash (explosions, launches, the nuke). */
  flash?(x: number, y: number, z: number, peak: number, decay: number, distance: number): void;
  /** Crash replay rewind: the fx clock of the replayed moment, or null when the replay ends (see Fx.replayClock). */
  replayClock?(fxClock: number | null, restart?: boolean): void;
  /** T2-N05 rewind: hold the particles' clock (uFxTime) at this fx time while scrubbing (null = live again). */
  rewindClock?(fxClock: number | null): void;
  /** T2-N05 rewind branch: fires / emitters / cook-offs / heat born after this fx time die, their particles vanish. */
  dropAfter?(fxClock: number): void;
}

export interface TrailHandle extends FireHandle {
  setIntensity(fire: number, smoke: number, size?: number): void;
}

// ─────────────────────────────── audio (src/audio) ───────────────────────────────
export interface IAudio extends GameSystem {
  /** Resume the AudioContext — call from a user gesture. */
  unlock(): void;
  readonly unlocked: boolean;
  /** One-shot UI click/confirm sounds. */
  ui(kind: 'click' | 'confirm' | 'back' | 'toggle'): void;
  /**
   * Z13 · film sound (public/endpoint/film.mjs): the whole mix rebuilt on an OfflineAudioContext that renders exactly
   * one frame (fps) per film step. `frames` = every film step to come (preroll + shot), `skipFrames` = the preroll cut
   * from the front. Music / ui bus / NPC vocals / car alarms are left out unless asked. Only without a live AudioContext (headless).
   */
  filmAudioBegin?(o: { fps: number; frames: number; skipFrames: number; holdFrames?: number; music?: boolean; voices?: boolean; alarms?: boolean; ui?: boolean; sync?: boolean }): string;
  /**
   * Z13: may a car-alarm SOUND play now? Always true in the game; false only while a film take records without
   * `--alarms`. Feature synths that voice a car alarm themselves skip just the sound when it says false.
   */
  carAlarmSound?(): boolean;
  /**
   * FR-0034 (T2): the sound of a film event ON its frame, only while a take records sound: `ignite` = the whoomph of
   * a fire start, `tear` = metal ripping off. `size` = the event's size (m), `level` 0..1 (default 1) = quieter when
   * many of that kind come at once. False = not voiced (no take, the voice cap, out of earshot).
   */
  filmCue?(kind: 'ignite' | 'tear', pos: { x: number; y: number; z: number }, size: number, level?: number): boolean;
  /** Z13: the bakes the mix needs are in (start the scene). */
  filmAudioReady?(): boolean;
  /** Z13: recording film sound now. */
  filmAudioActive?(): boolean;
  /** FR-0010: the preroll step just played does not count (`wait loaded`): cut it from the front too (holdFrames = the most). */
  filmAudioHold?(): void;
  /** Z13: after a film step: render up to the end of that frame (null when not recording). */
  filmAudioStep?(): Promise<void> | null;
  /** Z13: render the rest, tear the offline graph down → base64 16-bit WAVs: full mix + one-shots (sfx bus + feature synths). */
  filmAudioEnd?(): Promise<{ wav: string; sfx: string; seconds: number; peak: number; sfxPeak: number; alarms?: { played: number; leftOut: number } } | null>;
}

// ─────────────────────────────── garage (src/ui/garage) ──────────────────────────
export interface IGarage extends GameSystem {
  /** Z12: its chunk is here (Game.openGarage loads it first). */
  readonly ready: boolean;
  readonly isOpen: boolean;
  open(): void;
  close(): void;
}

// ─────────────────────────────── UI (src/ui) ─────────────────────────────────────
export interface IUI extends GameSystem {
  /** Loading screen progress 0..1 with label (before 'title' state). */
  setLoading(progress: number, label: string): void;
  /** HEALTH-909-b: keep the loading screen up after the state leaves 'boot' (released → it lifts). */
  holdBoot?(on: boolean): void;
  /** Z12: the loading screen takes the first tap from now on; the title is skipped when the game is ready. */
  armStart?(): void;
  /** Fade to black, run cb at full black, fade back (reset swap). */
  fade(cb: () => void): void;
  /** Z02: true while the fade covers the screen (heavier background work is hidden: ctx.tasks budget). */
  readonly fadeCovered?: boolean;
  /** Z02-b: the fade covers the screen completely right now (a stall is invisible: perf flags those frames). */
  readonly fadeFull?: boolean;
  /**
   * Z02-b: a feature's OWN full-screen cover is opaque right now (on) / gone (off), e.g. G02's teleport warp: while
   * any is on, ctx.tasks runs its 6 ms budget and perf flags stalls as invisible. Call it every frame or on edges.
   */
  holdCover?(owner: string, on: boolean): void;
  showFatal(message: string): void;
  /** Recording mode: every button tiny and gathered in one corner, the rest of the screen clear. */
  setRecMode?(on: boolean): void;
  readonly recMode?: boolean;
  /**
   * Part 4 (Z00): a HUD button in a fixed slot (phone buttons never overlap; U01 lays the slots out). Works before
   * init (features call it in create()). Exclusive slots show one button at a time: buttons with visible() may share
   * a slot (priority decides while both are up); a second UNCONDITIONAL button in an exclusive slot for an
   * intersecting mode set is a boot error (debug overlay) and is not shown.
   */
  addButton(spec: HudButtonSpec): HudButtonHandle;
  /**
   * U01: every mode except car / plane / foot gets core's left-thumb move stick (touch) + drag-to-look surface
   * (writes input.touch.moveX/moveY/run and look). A mode with its own touch controls (editor, a custom vehicle UI)
   * turns it off: `ctx.ui.setMoveStick?.('editor', false)`.
   */
  setMoveStick?(mode: PlayerMode, on: boolean): void;
  /**
   * U03: cinematic moment on / off, reference-counted by owner ('F03', 'F08', 'F12', 'G15', 'nuke'…): letterbox
   * bars slide in and every HUD layer except toasts / `.keep` fades out (minimum on-time 1.2 s). Off when leaving
   * driving. Touch / a key reveals the controls for 3 s under the bars.
   */
  setCinematic(owner: string, on: boolean): void;
  /** U03: any cinematic owner is on. */
  readonly cinematic?: boolean;
  /** U03: the weapon reticle (X01 / P03 drive it). Cheap to call every frame: DOM writes only on change. */
  setReticle(r: ReticleState): void;
  /** U03: the top-right mode card of a mode (polled at 8 Hz while that mode is active); null removes it. The car
   * keeps its speedo unless a provider replaces it. */
  setModeCard(mode: PlayerMode, p: ModeCardProvider | null): void;
}

/** U03 · reticle: screen px (x, y) or the centre; lockbox red until lock >= 1, then green. */
export interface ReticleState {
  kind: 'none' | 'dot' | 'cross' | 'lockbox';
  x?: number;
  y?: number;
  /** 0..1 lock progress (lockbox). */
  lock?: number;
}

/** U03 · mode card content: big value + unit, an optional second line and a 0..1 meter. */
export interface ModeCardData {
  big: string;
  unit: string;
  line?: string;
  meter?: number;
}
export type ModeCardProvider = () => ModeCardData | null;

/** U03 · HUD density (settings.hudDensity): full = always on, minimal = auto-fade, clean = essentials only. */
export type HudDensity = 'full' | 'minimal' | 'clean';

/**
 * HUD slots: r1..r6 = the mode's own buttons (right thumb columns), fire / alt / weapon = the weapon cluster, god /
 * map = top corners. Exclusive per mode. chip (max 4 shown, top bar) and context (1 shown, bottom centre) are
 * priority queues any number of features can post to.
 */
export type HudSlot = 'r1' | 'r2' | 'r3' | 'r4' | 'r5' | 'r6' | 'fire' | 'alt' | 'weapon' | 'context' | 'chip' | 'god' | 'map';

export interface HudButtonSpec {
  /** '<feature>.<thing>', unique. */
  id: string;
  slot: HudSlot;
  label: string;
  /** Emoji or short glyph. */
  icon: string;
  modes: readonly PlayerMode[] | 'all';
  /** Registered input action: tapped on press ('hold' actions are held while the finger is down); its key shows as a badge. */
  action?: string;
  onPress?(): void;
  onHold?(down: boolean): void;
  onLongPress?(): void;
  /** Default 450 ms. With onLongPress, a short tap fires onPress on release. */
  longPressMs?: number;
  /** Polled at 5 Hz (DOM writes only on change). */
  visible?(): boolean;
  active?(): boolean;
  /** 0..1 ring (charge, cooldown, reload), polled at 5 Hz; negative hides it. */
  progress?(): number;
  /** chip / context: higher wins the visible places. Exclusive slots (U01): when two buttons of one slot want to show
   * at once, the higher wins (core's own mode buttons use -1; ties: the first registered). */
  priority?: number;
  /** Only on touch screens (desktop players use the key). */
  touchOnly?: boolean;
}

export interface HudButtonHandle {
  readonly el: HTMLElement;
  setLabel(t: string): void;
  setIcon(i: string): void;
  /** Short highlight pulse (something happened). */
  flash(): void;
  remove(): void;
}

// =============================== PART 2: planes, breakup, navigation ===============================

// --------------------------- plane meshes (src/plane/models) ---------------------------
export interface PlaneModelInfo {
  type: PlaneTypeId;
  name: string; // fictional model name
  livery: string; // fictional operator
  description: string;
}

export interface IPlaneFactory extends GameSystem {
  readonly models: PlaneModelInfo[];
  /** Build a complete plane (named parts, joints, caps, cockpit interior, 3 LODs). */
  create(type: PlaneTypeId): PlaneVisual;
}

// --------------------------- flyable planes (src/plane) ---------------------------
export interface PlaneCameraTarget {
  object: THREE.Object3D; // follow this (already interpolated)
  kind: 'plane' | 'cockpitPiece' | 'wreck';
  size: number; // characteristic length (m) for camera distance
  velocity: THREE.Vector3;
  /** Local-space cockpit eye of `object` (for the cockpit camera), if any. */
  cockpitEye?: THREE.Vector3;
  /** Local-space wing camera of `object`, if any. */
  wingCam?: { position: THREE.Vector3; target: THREE.Vector3 };
}

export interface IPlaneSystem extends GameSystem {
  /** The player is controlling (or riding in the wreck of) a plane. */
  readonly active: boolean;
  readonly state: PlaneState;
  readonly visual: PlaneVisual | null;
  readonly cameraTarget: PlaneCameraTarget | null;
  /** Non-null when the car is close/slow enough to board (UI shows BOARD). */
  readonly boardCandidate: { type: PlaneTypeId; name: string } | null;
  /** True after a crash/destruction; UI shows Back to car / Respawn plane / Retry in air when crashTime > 3 s. */
  readonly crashed: boolean;
  /** Ram autopilot (missiles / map "RAM"): where to fly into, or null. */
  ramTarget?: (() => THREE.Vector3 | null) | null;
  /** Part 4 (T7 · ASK-T2 rewind): the flown plane's exact state + rebuild-whole (T2-N05, src/replay/rewind/types.ts). */
  readonly rewindable?: import('../replay/rewind/types').IRewindable;
  /** The speed (m/s) the ram / watch autopilot wants, null = its default (≈ 1.3 × cruise). */
  ramSpeed?: (() => number | null) | null;
  /**
   * SH05 · approach assist (consulted like `ramTarget`): a deck to land on: LOCAL touchdown `point`, the deck heading
   * `dir` (unit, horizontal), glide `slope` (rad) and the deck's velocity. Flaps / gear down, holds the slope, matches
   * the deck heading. null = off.
   */
  approachTarget?: (() => { point: THREE.Vector3; dir: THREE.Vector3; slope: number; deckVel: THREE.Vector3 } | null) | null;
  /** Crashed OR otherwise wrecked (gear collapsed in a hard landing, split, hit the ground): no more engine blasts. */
  readonly wrecked?: boolean;
  readonly crashTime: number;
  /** In the explode-middle cockpit sequence (camera free-look, Skip button). */
  readonly inCockpitSequence: boolean;
  board(): boolean;
  exit(): boolean;
  explodeEngine(index: number): void;
  explode(): void;
  explodeMiddle(): void;
  explodeTail(): void;
  respawnPlane(): void;
  retryInAir(): void;
  /** leaveBehind (G03, Become): an intact plane in the air is handed to the sky (flies on, empty) instead of re-parked. */
  backToCar(opts?: { leaveBehind?: boolean }): void;
  skipSequence(): void;
  /** Quick placement (user request, crash-first design): move the intact plane `forward` m along its heading and `up` m
   * vertically, keeping velocity/attitude (clamped above the ground). Spammable. */
  nudge?(forward: number, up: number): void;
  /** "AIRBORNE" button: from standstill on the ground, put the plane in flight right here (~300 m up, cruise speed,
   * gear up, engines spooled), facing its current heading. */
  takeOff?(): void;
  /** After a split: cycle the camera between the big wreck pieces (front half, rear half, wings…). V / Switch button. */
  cycleTarget?(): void;
  /** True when there are at least two big pieces to switch between. */
  readonly canCycleTarget?: boolean;
  /** Fire build-up from re-pressing a burning engine's button (null when nothing to show). */
  readonly fireMeter?: { points: number; needed: number } | null;
  /** Menu "click and fly": straight into the air in this plane, no boarding. */
  quickFly?(type: PlaneTypeId, at?: { x: number; z: number; dirX: number; dirZ: number }): void;
  /** Swap to another plane type mid-air (same place, heading; cruise speed). */
  switchType?(type: PlaneTypeId): void;
  /** Current plane type (null when not flying). */
  readonly currentType?: PlaneTypeId | null;
  /** The tracked plane (broken joints) while flying / riding the wreck. */
  readonly currentTracked?: TrackedPlane | null;
  /**
   * Wing break buttons (user request): 'far' tears the wingtip off (hard to control, still flies); 'half' tears the
   * wing in half — control fades over ~30 s into a full stall and an unrecoverable spin.
   */
  breakWing?(side: 'L' | 'R', mode: 'far' | 'half'): void;
  /** Current wing failure (HUD), or null. */
  readonly wingFailure?: { side: 'L' | 'R'; mode: 'far' | 'half'; t: number } | null;
  /** The pilot is walking in the cabin: neutral stick + assisted flight (autopilot). Set by the walker. */
  walking?: boolean;
  /** Agent autopilot: flight-path angle (rad) the assists hold while the stick is neutral, or null (set every step). */
  autopilotGamma?: number | null;
  /** Agent: gear held up (0) / down (1) in the air instead of the automatic schedule, or null (reset per flight). */
  gearLock?: 0 | 1 | null;
  /** Agent forecasts: the live flight model / inputs / body. */
  flightSnapshot?(): FlightSnapshot | null;
  /** Agent: start in the air at local (x, z), agl m above the ground (wheels), heading (dirX, dirZ), speed m/s.
   * opts.leaveBehind (G03: a swap): the plane flown until now, intact in the air, flies on empty instead of re-parking. */
  spawnAir?(type: PlaneTypeId, x: number, z: number, agl: number, dirX: number, dirZ: number, speed?: number, opts?: { leaveBehind?: boolean }): void;
  /**
   * Avionics blackout (E03 radome strike, T7): the cockpit glass goes dark, the flight HUD dies, no stall warning and
   * no weapon lock for `seconds` (a longer one extends it), then the screens reboot. `state.blackout` = seconds left.
   */
  blackout?(seconds: number): void;
  // ── P01 fighter jets (T7) ──
  /** Afterburner on (throttle to full) / off (full dry at most); false when not flying a jet. */
  setAfterburner?(on: boolean): boolean;
  /** Speed brake out for `seconds` (P02 autopilot, `speedbrake` command); 0 retracts. */
  speedBrakeFor?(seconds: number): boolean;
  /** Pad BOOST held = full afterburner; pad BRAKE / phone SPEED BRAKE held = speed brake (set by the jets feature). */
  abBoost?: boolean;
  speedBrakeHeld?: boolean;
  /** SH05: lower / raise the tail hook (state.hook). */
  setHook?(down: boolean): void;
  /** P01 jet blast behind the flown plane near the ground: cone length (m, 0 = none), bodies thrown last tick. */
  readonly jetBlast?: { reach: number; thrown: number };
  /**
   * S02 / SH04: start `type`'s flight parked at a LOCAL ground pose (jet stands at every airport, carrier deck).
   * `opts.fade`: board through a fade; `opts.before`: runs right before the plane appears (hide your static copy).
   * R / Respawn returns to this pose; leaving the plane within 30 m of it sends the flyable one home (your copy shows
   * again). False while a transition runs (nothing happened).
   */
  startAt?(type: PlaneTypeId, pose: { pos: THREE.Vector3; yaw: number }, where: 'ground', opts?: { fade?: boolean; before?: () => void }): boolean;
  /** Spawn: park `type` at a LOCAL ground pose (null = back to its stand); false while it is being flown. */
  parkAt?(type: PlaneTypeId, pose: { pos: THREE.Vector3; yaw: number } | null): boolean;
  /** Lined up on the start airport's runway, engines spooled (Codex TRY IT). */
  startOnRunway?(type: PlaneTypeId): void;
  /** World position of a parked (unoccupied) plane, or null. */
  parkedPosition?(type: PlaneTypeId): THREE.Vector3 | null;
  /** FR-0004 (T8): the visual of the flyable parked plane of a type (null = flown / not parked) and taking it where it stands, no fade. */
  parkedPlane?(type: PlaneTypeId): PlaneVisual | null;
  boardParked?(type: PlaneTypeId): boolean;
  // ── P02 SHOOT DOWN (T7) ──
  /** The intercept autopilot (src/missiles/Intercept): called every fixed step while flying; true = it flies. */
  autopilot?: AutopilotFn | null;
  /** The autopilot flew the last fixed step. */
  readonly autopilotOn?: boolean;
  /** How hard the pilot moves the stick (0..1): autopilots hand the controls over on it. */
  readonly pilotInput?: number;
  /** V on an intact plane (cycle the SHOOT DOWN candidates); true = handled (after a split V cycles the pieces). */
  onCycleIntact?: (() => boolean) | null;
}

// --------------------------- breakup & crash physics (src/plane/breakup) ---------------------------
export interface IBreakup extends GameSystem {
  /** Register the intact player plane: crash detection, water forces and breakup apply to it from now on. */
  track(plane: TrackedPlane): void;
  untrack(plane: TrackedPlane): void;
  /**
   * Break joints of a tracked plane (momentum-conserving split + clamped blast kick). Returns the newly created
   * free pieces. If the main body is replaced, plane.onSplit() is called; if only parts fell off, plane.onPartsLost().
   */
  breakJoints(plane: TrackedPlane, jointIds: string[], blast?: BlastInfo): WreckPiece[];
  /** Total fuel explosion: break every joint, fireball, burning pieces (8a). Y11: `maxBodies` = this plane's wreck
   * body cap from now on (the rest of the pieces become non-colliding debris; sets `plane.maxBodies`). */
  explodeTotal(plane: TrackedPlane, o?: { maxBodies?: number }): void;
  /** Gear collapse + belly slide (hard landing) - the plane system calls it on a 3-6 m/s touchdown. */
  hardLanding(plane: TrackedPlane, info: ImpactInfo): void;
  /** Ground/water/building crash at an impact (e.g. > 6 m/s touchdown); fuselage/water contacts are detected internally. */
  crash(plane: TrackedPlane, outcome: CrashOutcome, info: ImpactInfo): void;
  readonly pieces: readonly WreckPiece[];
  /** Largest burning piece (camera follow after a total explosion). */
  readonly focusPiece: WreckPiece | null;
  /** Remove every piece, fire and slick (respawn). */
  clear(): void;
  /**
   * The crashed plane's wreck stays in the world (user request): its pieces keep settling, its fires fade on their own
   * schedule; it no longer counts for the camera focus / pieces list. clear() keeps it; dropRetired() removes it.
   */
  retire?(plane: TrackedPlane): void;
  dropRetired?(plane: TrackedPlane): void;
  /**
   * G03 leave-behind: the airframe flies on under another record (the sky adopts its visual). Untracks it; the pieces
   * it already shed (and their fires) stay as retired wreckage (dropRetired() removes them); its hidden parts stay hidden.
   */
  handOver?(plane: TrackedPlane): void;
  /**
   * P03 · damage `amount` points to one part of a tracked plane (yours or a sky plane). Part HP = 100 × part factor
   * (engine 1, wing tip 1.2 / mid 2 / root 3.5, fin / tailplane 1.5, tail cone 2, fuselage 4, cockpit 2.5) × type size
   * (prop 0.4, bizjet 0.7, jets 0.8, airliner 1, jumbo 1.4). Engine ≥ 35 % = fire, 100 % = torn off; a wing / tail /
   * fuselage section at 100 % breaks; all parts summed > 250 % = total explosion. Your plane goes through the plane
   * system's own flows (explodeEngine, breakWing, explodeTail, explodeMiddle, explode). Every hit chars the part.
   * The path for E03 lightning, H05 punches and every weapon (D01 hits on planes resolve here).
   */
  damagePart?(plane: TrackedPlane, part: string, amount: number, o: PartDamageOpts): void;
  /** P03 · damage fraction of a part (0 intact, ≥ 0.35 engine fire, ≥ 1 broken / torn); 0 when unknown. */
  partDamage?(plane: TrackedPlane, part: string): number;
  /**
   * SH05 · a plane or wreck piece hit a ship collider (tag `data.ship`): the ships feature holes / burns / heels the
   * ship and returns the share (0..1) of the piece's speed it keeps: > 0 = it punched through a superstructure block
   * (no smash, the wreck flies on out of the far side). Set by the ships feature.
   */
  shipImpact?: ((q: ShipImpactQuery) => number) | null;
}

/** SH05 · one plane / wreck hit on a ship (REUSED object: copy what you keep). LOCAL world coordinates. */
export interface ShipImpactQuery {
  shipId: string;
  /** template part name of the collider hit ('' = unknown) */
  part: string;
  point: THREE.Vector3;
  /** the piece's velocity relative to the ship before the hit (m/s) */
  velocity: THREE.Vector3;
  /** contact normal (from the ship toward the piece) */
  normal: THREE.Vector3;
  /** ½ m v² relative (J) */
  energy: number;
  /** the hitting piece's mass (kg) and the fuel left in the plane (kg) */
  mass: number;
  fuelKg: number;
  /** the intact player plane (or a sky plane being tracked) rather than a loose piece */
  tracked: boolean;
  /** the hit was on a deck (normal up): a landing / belly slide, not a wall */
  deck: boolean;
}

// --------------------------- navigation + map screen (src/nav, src/ui/map) ---------------------------
export interface PointOfInterest {
  id: string; // 'airport' | 'garage' | 'beach' | 'downtown' | 'park' | 'highway' | ...
  name: string;
  icon: string; // emoji or short glyph
  /** On-road destination pose (airport: the car park facing the planes). */
  pose: Pose;
}

export interface INav extends GameSystem {
  readonly pois: PointOfInterest[];
  /** Active route polyline (world points, y = road height), or null. */
  readonly route: THREE.Vector3[] | null;
  readonly destination: PointOfInterest | null;
  /** Next manoeuvre for the turn card. */
  readonly nextTurn: { direction: 'left' | 'right' | 'straight' | 'uturn' | 'arrive'; distance: number } | null;
  setDestination(poiId: string | null): void;
  teleport(poiId: string): void;
  openMap(): void;
  closeMap(): void;
  readonly mapOpen: boolean;
  /**
   * ASK-T6-mxrdkz22 (T2): draw something of yours on the U02 map (scorch strokes of burnt cords, drawn routes…).
   * Returns the remove fn. The map reads the overlay object live at every render: mutate it (points / count) and bump
   * `version` and an open map redraws. Helper for growing segment logs: `StrokeLog` (src/ui/map/overlays.ts).
   */
  addOverlay?(owner: string, overlay: MapOverlay): () => void;
}

/** ASK-T6-mxrdkz22: a polyline on the U02 map (ABSOLUTE metres). */
export interface MapStrokeOverlay {
  kind: 'stroke';
  /** ABSOLUTE x/z pairs [x0, z0, x1, z1, …]; a NaN pair lifts the pen (separate strands in one overlay). */
  points: ArrayLike<number>;
  /** Pairs in use (default points.length / 2): for preallocated typed arrays. */
  count?: number;
  /** CSS colour of the stroke core. */
  color: string;
  /** Screen width in CSS px (min); `widthM` (metres on the ground) wins when zoomed in. */
  width: number;
  widthM?: number;
  /** A soft halo under the core ('#rrggbb' also tints the ember), e.g. a warm edge around a scorch line. */
  glow?: string;
  alpha?: number;
  /** Map layer that hides it (default 'chaos'). */
  layer?: 'places' | 'wonders' | 'roads' | 'air' | 'sea' | 'chaos';
  /** Bump when points change (the open map redraws). */
  version?: number;
  /** performance.now() / 1000 of the last growth: an ember pulses at the last point for ~1.5 s (a live burn front). */
  hot?: number;
}
export type MapOverlay = MapStrokeOverlay;

// =============================== PART 3: endless terrain + highway network ===============================

/** Procedural terrain beyond the city/airport (src/terrain). All query coordinates are LOCAL (scene) coordinates. */
export interface ITerrain extends GameSystem {
  /** Nuke: every tree within radius of a LOCAL ground point is flattened (smashed near, knocked outward further). */
  blastTrees?(center: THREE.Vector3, radius: number): number;
  /**
   * Planes vs trees (user request): trees whose trunk crosses the oriented box (LOCAL centre, rotation, half extents)
   * fall over, or are smashed on fast low hits. Returns the tree "mass" hit (1 smashed, 0.35 knocked) for momentum.
   */
  hitTrees?(center: THREE.Vector3, quat: THREE.Quaternion, half: THREE.Vector3, vel: THREE.Vector3): number;
  /** Final ground height (after highway corridor carving) at local x,z. Inside the city/airport bounds: their flat level. */
  heightAt(x: number, z: number): number;
  /** ASK-T1-mxr3fqsy: ref-counted coarse mode: uncollided heights skip cold highway routes (camera AGL, far probes). */
  setCoarse?(on: boolean): void;
  /** ASK-T1-mxr3fqsy: ref-counted exact mode (wins): uncollided heights route what they need (arrival placement). */
  setExact?(on: boolean): void;
  /** Surface material for tyres/fx (grass, sand, rock→concrete, snow→sand-like, asphalt on carved roads…). */
  surfaceAt(x: number, z: number): SurfaceMaterial;
  biomeAt(x: number, z: number): string;
  /** Water surface height if (x,z) is in the ocean or a lake, else null. */
  waterAt(x: number, z: number): number | null;
  /** Metres offshore (0 over land). */
  oceanDistance(x: number, z: number): number;
  /** True once colliders around (x,z) within radius are loaded (teleports wait for it). */
  isReady(x: number, z: number, radius: number): boolean;
  /** Points of interest discovered/generated so far (Lighthouse, Summit Viewpoint, Fishing Pier…), local poses. */
  readonly pois: { id: string; name: string; icon: string; pose: Pose }[];
  /** Streaming focus (Game calls it every frame with the player/camera position, LOCAL). */
  setFocus?(pos: THREE.Vector3): void;
  /** Z09 (T1): a teleport lands at ABSOLUTE (ax, az): cancel far work, colliders + coarse tiles first for `rushS` s. */
  prioritize?(ax: number, az: number, radius: number, rushS?: number, air?: boolean): void;
  /** Z09 (T1): boosted budgets while a cover hides the screen (uploads × k, collider builds 4 / frame); 1 = normal. */
  setBoost?(k: number): void;
  /** Z09 (T1): warm a possible destination up (ABSOLUTE): coarse tiles + collider data at low priority. */
  prefetchAt?(ax: number, az: number, radius: number, seconds?: number): void;
  /** Z09 (T1): LOCAL arrival check: no tile holes in view + (ground) colliders within radius. */
  arrivalReady?(x: number, z: number, radius: number, air: boolean): boolean;
  /** Z09 (T1): count of tile selections so far (an arrival check waits for one made from the new camera). */
  readonly selectFrame?: number;
}

/** Endless highway network + ramps + rest stops (src/highway). LOCAL coordinates. */
export interface IHighways extends GameSystem {
  /** Road surface height if (x,z) is on a highway deck/carriageway near height `nearY`, else null. */
  roadHeightAt(x: number, z: number, nearY?: number): number | null;
  isOnHighway(x: number, z: number): boolean;
  /** R02: tyre surface of a styled road under (x, z) (ice → 'snow', crystal → 'glass'…), null = asphalt / off-road. */
  roadSurfaceAt?(x: number, z: number): SurfaceMaterial | null;
  inTunnel(pos: THREE.Vector3): boolean;
  /** Inside a rest stop / gas station area (turbo refills instantly). */
  restStopAt(x: number, z: number): boolean;
  /** Nearest safe highway pose (right lane, along travel direction closest to yaw) within maxDist, or null. */
  findRespawn(pos: THREE.Vector3, yaw: number, maxDist: number): Pose | null;
  /** Generated highway network so far as a road graph (LOCAL coords) — joined to the city graph at interchanges, for A*. */
  readonly graph: import('../world/types').RoadGraph;
  /** Bumps whenever `graph` grows (nav re-indexes). */
  readonly graphVersion: number;
  /** Points of interest so far (Mountain Pass, Coastal Bridge, Big Jump, Rest Stop n…), local poses on the road. */
  readonly pois: { id: string; name: string; icon: string; pose: Pose }[];
  setFocus?(pos: THREE.Vector3): void;
  /**
   * Z02 (T5): the routed road around LOCAL (x, z) is streamed in: built chunks with colliders within radius m, no
   * network scan / route job pending there (the streamer works in 2–6 ms slices). Asking pins the point: its deck
   * colliders are built even beyond physRadius. Teleport arrivals wait for it behind the warp.
   */
  isReady?(x: number, z: number, radius: number): boolean;
  /** Z09 (T1 calls it, R lane implements it): a teleport lands at ABSOLUTE (ax, az): stream the road there first. */
  prioritize?(ax: number, az: number, radius: number): void;
  /** ASK-T1-mxrc7rbt (Z09-o, T5): fill the route cache for the corridor cells within r of the ABSOLUTE arrival (worker +
   * sliced jobs) WITHOUT re-focusing the streamer: the exact-height warm then finds the routes cached. */
  early?(ax: number, az: number, r: number): void;
}
