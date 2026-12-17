import type * as THREE from 'three';
import type { CharacterHandle } from '../characters/types';

/**
 * H01 · Ki hero (owner T8): public API. `ctx.hero` (also `ctx.features.hero`) is Kestrel, the original ki martial
 * artist: a kinematic flyer with a hero camera, punches, sonic booms, superhero landings. H02–H10 plug in as
 * `HeroPower`s (`addPower`), each in its own `src/features/hero-*` folder. LOCAL coordinates everywhere.
 */

/** ground = walking / running / jumping · air = flying / hovering · knocked = H09's ragdoll-ish tumble only. */
export type HeroMode = 'ground' | 'air' | 'knocked';
export type HeroCamMode = 'chase' | 'far' | 'shoulder' | 'front' | 'orbit';
export type HeroTargetKind = 'npc' | 'ragdoll' | 'car' | 'prop' | 'building' | 'plane' | 'piece' | 'ship' | 'animal' | 'creature' | 'volcano' | 'ground';

/** What the crosshair points at (or the soft lock). The vectors are live objects: copy what you keep. */
export interface HeroTarget {
  kind: HeroTargetKind;
  /** LOCAL hit point (soft locks: the target's centre). */
  point: THREE.Vector3;
  normal: THREE.Vector3;
  /** Metres from the hero. */
  distance: number;
  /** Collider handle (number), sky plane id (kind 'plane' soft lock), or null. */
  ref: unknown;
  /** A soft lock (cone) rather than the raw crosshair ray. */
  locked: boolean;
  /** Short readable label for HUD / status ('car', 'Jumbo 2', 'building'…). */
  label: string;
  /** H05 engine sniping: a soft-locked plane's part the lock snapped to ('engine2'), '' = its centre. */
  part?: string;
}

/** Live state (read-only for others; the vectors are reused every step). */
export interface HeroState {
  mode: HeroMode;
  /** LOCAL body centre (pelvis, ~1 m above the feet when standing). */
  readonly position: THREE.Vector3;
  readonly velocity: THREE.Vector3;
  /** Look yaw / pitch (rad): where the camera and the crosshair point. yaw 0 = +Z, pitch > 0 = up. */
  yaw: number;
  pitch: number;
  /** |velocity| m/s. */
  speed: number;
  /** Metres above the ground / water under the hero (feet). */
  agl: number;
  boosting: boolean;
  /** Seconds of dash left (0 = none). */
  dash: number;
  /** H04 form id ('base' until H04 lands). */
  form: string;
  /** Charging something (H02 beam, H07 orb). */
  charging: boolean;
  /** Holding something (H05). */
  grabbing: boolean;
  /** Seconds since the last superhero landing (the crouch reads it). */
  landT: number;
  /** True while supersonic (> 343 m/s). */
  supersonic: boolean;
}

/**
 * Hero actions a power may claim (press / release edges). `fire` / `alt` come from the X01 ki weapon (`alt` only while
 * the ki weapon is in hand). `fire` is offered first (a power that owns FIRE right now: a beam charging, a grab), then
 * melee punches what is in reach, then `blast` = a FIRE with nothing to punch (H02 ki blasts). `slam` also comes from
 * E / SLAM when there is nothing to grab.
 */
export type HeroActionId = 'fire' | 'alt' | 'blast' | 'grab' | 'slam' | 'blink' | 'form1' | 'form2' | 'form3' | 'formNext' | 'orb' | 'puppet' | 'burst' | 'interact' | 'dash'
  // H04: the phone's POWER long-press (the forms radial; without H04: puppet)
  | 'powerMenu'
  // H07: the radial's SKY ORB petal (phones): FIRE gathers the next orb
  | 'orbArm';

/** H04 plugs its form tables in (`formSource`): multipliers and the ki colour per form id ('base' | 'gold' | 'blue' | 'violet'). */
export interface HeroFormSource {
  speed(form: string): number;
  damage(form: string): number;
  effect(form: string): number;
  /** Ki colour (linear-ish rgb) of a form: trails, flares, punches, streaks (a persistent array: never mutate it). */
  ki(form: string): readonly number[];
}

/**
 * H02–H10 plug-in. Powers run in registration order; the first `onAction` that returns true claims the action (H01's
 * default is skipped). fixedUpdate runs after the controller's step, update after the body / camera.
 */
export interface HeroPower {
  id: string;
  /** Higher runs first (default 0; H05 holds / rides claim FIRE / ALT before H02's beam). */
  priority?: number;
  fixedUpdate?(dt: number): void;
  update?(dt: number): void;
  onAction?(action: HeroActionId, phase: 'press' | 'release'): boolean;
  /** R / Become away: drop what you hold, stop charging. */
  onReset?(): void;
  /** H07: R itself (the hero's own reset, after onReset; not a Become away): clear what you threw too. */
  onHardReset?(): void;
  dispose?(): void;
  /** `hero <sub> …` agent words (args[0] = the sub-command): a report, or null = not mine. Asked before H01's own. */
  command?(args: string[], raw: string): string | null;
  /**
   * H06: asked BEFORE the command makes the hero the controllable (`command` is asked after): sub-commands that work
   * while he walks a plane cabin in mode 'plane' (board, smash out, blink out, pilot…). A report, or null = not mine.
   */
  preCommand?(args: string[], raw: string): string | null;
  /** Adds its keys to `hero status` / gca.json().features.hero (keep it cheap). */
  status?(out: Record<string, unknown>): void;
}

/** A camera override for powers (beam aim, grab spin, cinematics): write the pose, return false to end it. */
export type HeroCameraFn = (dt: number, out: { position: THREE.Vector3; quaternion: THREE.Quaternion; fov: number }) => boolean;

export interface IHero {
  /** The player controls the hero right now. */
  readonly active: boolean;
  readonly state: Readonly<HeroState>;
  /** The C01 body (null when the characters feature is off). */
  readonly character: CharacterHandle | null;
  /** What the crosshair points at (null = sky). */
  readonly target: HeroTarget | null;
  /** Register a power; returns its remover. */
  addPower(p: HeroPower): () => void;
  /** Speed multiplier of the current form (H04 sets it; 1 = base). */
  powerScale(): number;
  setPowerScale(owner: string, k: number | null): void;
  /** A push from outside (blasts, H09 hits): velocity kick + a short tumble in the air. Never hurts. */
  knock(v: THREE.Vector3): void;
  /** Move the hero (LOCAL), optionally with a velocity (keeps the mode; agl < 0.5 → ground). */
  teleport(pos: THREE.Vector3, vel?: THREE.Vector3): void;
  cameraOverride(fn: HeroCameraFn | null): void;
  /** An owner freezes the hero's movement input (cinematics, struggles); null-safe, ANDed. */
  lockInput(owner: string, on: boolean): void;
  /** F05 lightning: a bolt soaked up (k 0..1): aura flare + ki charge. */
  charge(k: number): void;
  /** Camera trauma from outside (0..1, decays ~1.2/s): F11's ground roll when a giant's landing rumble arrives. */
  shake?(k: number): void;
  /**
   * ASK-T2-mxrcnaro (T2-N14 pocket planets): the radial up where he is (null = world up). While set he walks the sphere,
   * jumps / takes off / lands along it, flies in its frame; state.yaw / pitch stay WORLD angles of the look.
   */
  setUp?(up: THREE.Vector3 | null, g?: number): void;
  /** LOCAL right-hand position (strings, beams, grabs); left = true for the left hand. */
  handPosition(out: THREE.Vector3, left?: boolean): THREE.Vector3;
  /** Agent / video maker: run a `hero …` sub-command (same words as the command). */
  command(args: string[], raw: string): string;
  // ── H02+ power helpers (optional: older builds of the hero lack them) ──
  /** Hold a body clip ('charge', 'fireBeam', 'heroLand'…) over the movement clips; faceAim turns the body to the look. null = automatic. */
  pose?(clip: string | null, faceAim?: boolean): void;
  /** Both arms reach toward this LOCAL point every frame (beams) until null. */
  aimArms?(p: THREE.Vector3 | null): void;
  /** A short FOV kick of the hero camera (deg, decays ~30°/s). */
  fovPunch?(deg: number): void;
  /** A gentle extra velocity (m/s, LOCAL) the controller adds while set (beam recoil); null = none. No tumble. */
  drift?(v: THREE.Vector3 | null): void;
  /** Air: start the meteor dive straight down into a superhero landing (false on the ground). */
  dive?(): boolean;
  /** Point the look (camera + crosshair) at a LOCAL point. */
  look?(p: THREE.Vector3): void;
  /** Resolve agent target words ('nearest plane|car|person', a place, 'x y z' / 'x z' absolute), look at it, LOCAL point
   *  → out; its name or null. Sky planes / cars also refresh the crosshair target (soft lock, collider). */
  lookWords?(words: string[], out?: THREE.Vector3): string | null;
  /** Refresh the crosshair target now (12 Hz otherwise) and return it. */
  aimNow?(): HeroTarget | null;
  /** A strike one-shot clip ('jabL' | 'jabR' | 'kick' | 'hook' | 'uppercut' | 'hammer') facing the look, or faceYaw (rad)
   *  when given (H03 combos face their target; ki blasts thrust a palm); `at` (LOCAL) = the fist IK reaches for it. */
  strike?(kind: 'jabL' | 'jabR' | 'kick' | 'hook' | 'uppercut' | 'hammer', faceYaw?: number, at?: THREE.Vector3): void;
  /** A stance: movement input off while any owner holds it; the look (mouse, stick, drag, keyboard A/D turn) stays free. */
  hold?(owner: string, on: boolean): void;
  // ── H05 helpers (optional) ──
  /** Cap the flight speed (m/s) and turn rate (deg/s) while an owner holds it (carrying a jumbo); speed null = release. */
  limit?(owner: string, speed: number | null, turnDeg?: number): void;
  /** A power moves the hero itself (riding a plane): the controller only rolls the interpolation; write `setPose`. */
  external?(owner: string, on: boolean): void;
  /** While external: this step's pose (LOCAL pelvis, velocity m/s, metres above the ground). */
  setPose?(pos: THREE.Vector3, vel: THREE.Vector3, agl: number): void;
  /** The body stands on a moving frame (a wing): up = the frame's up, yaw / lean (rad) inside it; null = normal. */
  bodyFrame?(q: THREE.Quaternion | null, yaw?: number, lean?: number): void;
  /** Ignore this sky plane's colliders in the hero's sweeps (carried / ridden / just left); -1 = none. */
  ignoreSky?(id: number): void;
  /** H05 slice D: ignore this ship's colliders in the hero's sweeps (held / just thrown); '' = none. */
  ignoreShip?(id: string): void;
  /** The phone's r3 button text (GRAB / THROW / SLAM…); null = the default. */
  grabLabel?(label: string | null, icon?: string): void;
  /** The hero's own camera cycle (C) is suspended while this returns true (H05: C toggles the puppet cam instead). */
  camCycleHook?(fn: (() => boolean) | null): void;
  /** Autopilot to a LOCAL point at `speed` without braking on arrival (H05 dash to a plane: call every step with the
   *  moving point); null = stop flying it. onArrive once within arriveR. */
  flyTo?(p: THREE.Vector3 | null, speed?: number, arriveR?: number, onArrive?: (() => void) | null): void;
  /** The rendered (interpolated) body centre → out (cameras of powers). */
  centerOf?(out: THREE.Vector3): THREE.Vector3;
  // ── H03 helpers (optional) ──
  /** After a power moved him (external): stand on the floor when it is within `within` m under the feet (no camera
   *  snap), else hover where he is. */
  settle?(within?: number): void;
  /** Floor height (feet, LOCAL y) under x/z: analytic ground, raised by a roof / deck near `nearY`, or water. */
  floorAt?(x: number, z: number, nearY?: number): number;
  /**
   * T8-N07-b: a moving surface under the hero on foot (the Human Tide's pile): same contract as the Walker's carrier
   * (LOCAL x / z, feet y → surface y + flow velocity, true = it holds you). Raises the support and drags him along.
   */
  carrier?: ((x: number, z: number, y: number, out: { y: number; vx: number; vz: number }) => boolean) | null;
  /** T8-N07-b: carried by `carrier` at the last ground step. */
  readonly carried?: boolean;
  // ── H03-b seams for H04 (forms) and H08 (blink) (optional) ──
  /**
   * H04: damage multiplier of the current form (base 1 · gold 1.6 · blue 2.5 · violet 4): D01 amounts, hit energies.
   * Velocities a power gives (launches, knock-backs) use its square root. Read at use time.
   */
  damageScale?(): number;
  /** H04: effect-size multiplier of the current form (1 · 1.3 · 1.7 · 2.2): rings, craters, flashes. */
  effectScale?(): number;
  /**
   * H08: vanish and reappear at a LOCAL point (kept above the floor): streak + flares + camera cut + the blink sound
   * (`heroAction` 'blink'). THE one blink path (V to the crosshair, H03 blink-behind, commands): H08's afterimages go here.
   */
  blinkTo?(to: THREE.Vector3, o?: HeroBlinkOpts): void;
  /** H08 super-speed dash: level flight hugging the floor at `agl` m, toward `speed` m/s (accel m/s², turn ≤ turnDeg
   *  deg/s along the look yaw); ground contact skims. null = normal flight again (it brakes as usual). */
  overdrive?(o: { speed: number; accel: number; turnDeg: number; agl: number } | null): void;
  /** H03: move the swinging strike's fist IK target (LOCAL) without restarting the clip (a moving target). */
  strikeAim?(at: THREE.Vector3): void;
  // ── H04 seams (optional) ──
  /** H04: the form tables (speed / damage / effect / ki colour); null = H01's basic ones. */
  formSource?(src: HeroFormSource | null): void;
  /** Set the form at once ('base' | 'gold' | 'blue' | 'violet'); fx = H01's flare + toast (H04 passes false: it stages its own). */
  setForm?(form: string, fx?: boolean): void;
  /** While any owner holds it, knocks and blast kicks are ignored (H04: the transformation is invulnerable). */
  shield?(owner: string, on: boolean): void;
  // ── H06 seams (optional) ──
  /** H06: the R that is about to reach the hero's reset() was handled already (the hero left a plane cabin beside it):
   *  his reset skips it (within 0.5 s real time). */
  claimReset?(): void;
  // ── T8-N01 Atlas seams (optional) ──
  /** Uniform body scale (1 = Kestrel; Atlas form 45 = 80 m tall): body matrix + hand positions. */
  setScale?(k: number): void;
  scale?(): number;
}

/** `blinkTo` options. */
export interface HeroBlinkOpts {
  /** Velocity after the blink (m/s, LOCAL); default: his own. */
  vel?: THREE.Vector3 | null;
  /** Camera FOV punch (deg, default 7). */
  punch?: number;
}

declare module '../../game/contracts' {
  interface PlayerModes {
    hero: true;
  }
  interface GameContext {
    /** H01 · the ki hero (feature 'hero'). Optional: the feature may be off. */
    hero?: IHero;
  }
}

declare module '../../game/features' {
  interface FeatureMap {
    hero: IHero;
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** H01: the hero crossed 343 m/s (F15 draws the vapour cone + boom carpet from ctx.hero.state.velocity). LOCAL, shared temp. */
    heroBoom: { position: THREE.Vector3; speed: number };
    /** H01: the hero touched down (speed m/s at contact; > 40 = superhero landing). LOCAL, shared temp. */
    heroLand: { position: THREE.Vector3; speed: number };
  }
}
