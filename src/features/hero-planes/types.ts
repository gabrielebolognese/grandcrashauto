import type * as THREE from 'three';

/**
 * H05 · Hero vs planes (owner T8): public API + events. Slice C (PUPPET) is built first, hero-independent: from the map
 * (any mode) or the `puppet` command, violet ki strings take any sky plane and fly it into any target. The hero (H01)
 * adds G / crosshair picking and the strings from his open hand (`setAnchor`), slices A/B/D add grab / ride / ships.
 */

/** What a puppet crashes into. `me` = whatever you control (live), `plane` = another sky plane (a mid-air), `hold` =
 * nothing yet: on the strings, holding its course (the hero's G picked it; the next G sends it). */
export type PuppetTargetKind = 'place' | 'ground' | 'plane' | 'ship' | 'me' | 'hold';

/** A puppet target. ABSOLUTE x/z (LOCAL = absolute − ctx.origin.offset); ay = absolute aim height (NaN = automatic:
 * a tower at 60 % of its height, else the tallest building near it, else the ground). */
export interface PuppetTargetSpec {
  kind: PuppetTargetKind;
  ax: number;
  az: number;
  ay?: number;
  name: string;
  /** Sky plane id (kind 'plane') or ship marker id (kind 'ship'). */
  id?: string;
  /** A building hit by the crosshair: aim at this absolute height when no tower / start-city building is found there. */
  hitY?: number;
}

export type PuppetPhase = 'lift' | 'cruise' | 'dive' | 'impact';

/** One puppet, for the agent state / HUD (a snapshot). */
export interface PuppetInfo {
  /** Sky plane id (`traffic` lists them). */
  id: number;
  name: string;
  type: string;
  target: string;
  targetKind: PuppetTargetKind;
  phase: PuppetPhase;
  /** Metres to the aim point (decreases to impact). */
  dist: number;
  /** Game seconds to impact once it flies at the target, −1 while it still turns. */
  eta: number;
  speed: number;
  /** Absolute height (m). */
  alt: number;
  /** Seconds since the strings took it. */
  age: number;
  /** Joints broken on the plane so far (> 0 after the impact). */
  brokenJoints: number;
}

export interface HeroPlanesApi {
  /** Live puppets (snapshot, allocates: for commands / state, not per frame). */
  puppets(): PuppetInfo[];
  /** How many puppets fly right now (cheap). */
  readonly flying: number;
  /** Take sky plane `id` and fly it into `target`. Report text ('error: …' on failure). cam: ride it (default true). */
  puppet(id: number, target: PuppetTargetSpec, opts?: { cam?: boolean }): string;
  /** A fresh plane of `type` placed `seconds` of flight away from the target, then puppeted into it. */
  spawnPuppet(type: string, target: PuppetTargetSpec, opts?: { seconds?: number; fromDeg?: number; cam?: boolean }): string;
  /** Let go (the plane flies on by itself); no id = all. */
  release(id?: number): string;
  /** The map flow: pick a plane, then what it crashes into (false = the map cannot open now). */
  pickPlane(): boolean;
  /** The map flow for a known plane: pick what it crashes into. */
  pickTargetFor(id: number): boolean;
  /** PUPPET CAM: ride behind the newest puppet (true) or your own camera (false). Report text. */
  setCam(on: boolean): string;
  readonly camOn: boolean;
  /** LOCAL point the puppet cam looks at while it is on (H01: the hero's Playable focus streams terrain there), else null. */
  readonly camFocus: THREE.Vector3 | null;
  /** H01: where the strings start (the hero's open hand, LOCAL); null = back to the default (what you control). */
  setAnchor(fn: ((out: THREE.Vector3) => boolean) | null): void;
  /** H05 slices A/B: the sky plane id the hero holds / rides now, −1 = none. */
  readonly holding: number;
  readonly riding: number;
  /**
   * H06: the hero (active, just out of the cabin) grabs the root of sky plane `id`'s `side` wing ('L' = +X) and tears the
   * whole wing off: he rides the falling wing (E / Space lets go), the plane rolls. Report text ('error: …').
   */
  ripWing?(id: number, side: 'L' | 'R'): string;
}

/** H01–H10 action events (declared here first; H01 extends the kinds). */
export type HeroActionKind = 'grab' | 'throw' | 'ride' | 'punchThrough' | 'puppet' | 'puppetHit' | 'puppetLost'
  // H01: melee, flight and power moves (power = 0..1 how hard)
  | 'jab' | 'kick' | 'takeoff' | 'dash' | 'smash' | 'burst' | 'blink' | 'slam' | 'aura' | 'blast'
  // H02: a ki blast burst on something · the Nova Beam started charging / fired (power = charge) / ended · its end point
  // carved into something (≤ 2 per second) · the ground pound (power = radius / 70)
  | 'blastHit' | 'charge' | 'beam' | 'beamEnd' | 'beamHit' | 'pound'
  // H05 slices A/B: drag it down (let go above the ground) · snap it in half · a thrown / dragged plane's analytic
  // impact · an engine punched off its pylon · a wing / the tail torn off
  | 'drag' | 'snap' | 'planeSmash' | 'enginePunch' | 'wingBreak'
  // H05 slice D (ships): he takes a ship (size = length m, power = mass share) · throws it · tears it in two · a thrown /
  // snapped ship lands (size 1 = on the sea)
  | 'shipGrab' | 'shipThrow' | 'shipSnap' | 'shipSmash'
  // H03 combos: a chain hit (n = the hit count, power 0..1) · the launching uppercut · the hammer-fist swing / its
  // impact on the ground (power = speed / 80) · a Storm Rush started (rush) / one of its 30 hits (rushHit, n) / the
  // final punch (rushEnd) · the lunge whoosh (comboLunge) · blinking behind a launched target (comboBlink)
  | 'combo' | 'uppercut' | 'hammer' | 'hammerHit' | 'rush' | 'rushHit' | 'rushEnd' | 'comboLunge' | 'comboBlink'
  // H04 forms: a transformation began (power = form 1/3 · 2/3 · 1) · its burst (or an X aura burst: n = 0) · power-down
  | 'formStart' | 'formBurst' | 'powerDown'
  // H06 inside planes: through a window into the cabin · a punch inside (power 0..1; n 1 = it hit a wall / person) ·
  // the hull burst open and he is sucked out · up through the roof · the window over the wing popped (n 0) / the wing
  // tore away (n 1) · the yoke shoved forward · gone in a blink · seat rows torn loose (n = rows) / the nose snapped
  // off (n = 0) · a passenger carried out (n 0) / set down safe (n 1)
  | 'board' | 'cabinPunch' | 'smashOut' | 'burstUp' | 'ripWing' | 'nosedive' | 'blinkOut' | 'bowl' | 'rescue'
  // H07 Sky Orb: the gather began (power 0) · thrown (power = charge, n 1 = dropped) · it burst (size = dome radius m,
  // n 1 = on water) · released too early: it fizzles
  | 'orb' | 'orbThrow' | 'orbBlast' | 'orbFizzle'
  // H08 blink & speed: a sidestep (afterimage dodge) · the super-speed dash began (power = form) · a stored barrage
  // punch (n = stop 1..5) · the barrage resolved (n = hits, power 0..1)
  | 'dodge' | 'speedDash' | 'barrage' | 'barrageHit';

declare module '../../game/features' {
  interface FeatureMap {
    heroPlanes: HeroPlanesApi;
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** A hero move happened (audio, director, stats). `position` LOCAL, shared temp: copy it. size = plane span (m). */
    heroAction: { kind: HeroActionKind; position: THREE.Vector3; id?: number; size?: number; distance?: number; power?: number; n?: number; /** H08: 'blink' / 'dodge' start point (LOCAL, shared temp). */ from?: THREE.Vector3 };
  }
}
