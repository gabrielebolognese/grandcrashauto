import * as THREE from 'three';
import type { SkyCtrl } from '../../missiles/skyTraffic';
import type { SkyPlane } from '../../missiles/AirTraffic';
import type { PuppetPhase, PuppetTargetSpec } from './types';

/** Buffer capacity (CONFIG max is clamped to it): strings, trails and the cam index slots 0..MAX_SLOTS−1. */
export const MAX_SLOTS = 3;
/** Wingtip trail samples per tip (ring buffer). */
export const TRAIL = 32;
/** String samples (anchor → plane). */
export const STRING_N = 24;

/** What the aim point is (decides the crash outcome and the D01 / fx flavour). */
export type AimKind = 'tower' | 'building' | 'ground' | 'water' | 'plane' | 'ship' | 'me' | 'hold';

/**
 * One puppet slot: allocated once, reused (no per-frame allocation). LOCAL positions are shifted on originShift by
 * PuppetSystem; the target itself is ABSOLUTE (converted at use time, so it never needs a shift).
 */
export interface PuppetSlot {
  readonly index: number;
  /** On the strings, or its impact / fade still on screen. */
  live: boolean;
  /** Flying on the strings (false once it hit, was lost or let go). */
  flying: boolean;
  id: number;
  plane: SkyPlane | null;
  name: string;
  type: string;
  target: PuppetTargetSpec;
  /** Absolute aim height (NaN = not resolved yet) and what is there. */
  aimY: number;
  aimKind: AimKind;
  /** Aim x/z override (ABSOLUTE): the tallest building's centre near a place (NaN = the target's own x/z). */
  aimAx: number;
  aimAz: number;
  /** LOCAL aim point this step (lead included for moving targets). */
  readonly aim: THREE.Vector3;
  /** Plane targets: the other plane's LOCAL position (no lead), dead-reckoned between data refreshes. */
  readonly traw: THREE.Vector3;
  /** Re-resolve the aim height when closer than 2.5 km (terrain detail streams in), once. */
  refined: boolean;
  /** 'hold' targets: the altitude it holds (absolute y) while it waits to be sent. */
  holdY: number;
  /** Unit flight direction, speed (m/s), the type's cruise (m/s). */
  readonly dir: THREE.Vector3;
  speed: number;
  cruise: number;
  yaw: number;
  bank: number;
  yawRate: number;
  phase: PuppetPhase;
  /** Game seconds since the strings took it; seconds spent inside nearM (turn escalation); shudder left. */
  age: number;
  nearT: number;
  jolt: number;
  /** Lift-off grace (s): a plane ripped off the ground is not "below ground" yet. */
  lift: number;
  dist: number;
  eta: number;
  /** cos of the angle between the flight path and the line to the aim point. */
  facing: number;
  /** Cached floor (ground / water, absolute y) under the plane and the cruise floor ahead, with their timers. */
  groundY: number;
  groundT: number;
  floorY: number;
  floorT: number;
  /** Moving targets: marker refresh timer, the other plane's pin timer, the last known velocity (LOCAL m/s). */
  refT: number;
  readonly tvel: THREE.Vector3;
  /** Impact point (LOCAL), real seconds since the impact (−1 = none), the plane's span / length (m). */
  readonly hitAt: THREE.Vector3;
  hitReal: number;
  span: number;
  length: number;
  /** Wingtips in root space (rest pose) and in the world now (LOCAL). */
  readonly tipLocalL: THREE.Vector3;
  readonly tipLocalR: THREE.Vector3;
  readonly tipL: THREE.Vector3;
  readonly tipR: THREE.Vector3;
  /** Wingtip trails: ring buffers of LOCAL xyz + the game clock at each sample. */
  readonly trailL: Float32Array;
  readonly trailR: Float32Array;
  readonly trailTime: Float32Array;
  trailHead: number;
  trailN: number;
  trailClock: number;
  lastSample: number;
  /** Where the string ends now (the plane, then retracting to the anchor), the snap progress (−1 none, 0..1). */
  readonly stringEnd: THREE.Vector3;
  snap: number;
  /** Flash alphas (1 → 0): at the plane when taken, at the anchor when the string snaps home. */
  grabFlash: number;
  anchorFlash: number;
  /** The skyTraffic controller bound to this slot (created once). */
  ctrl: SkyCtrl;
  /** Monotonic start stamp (oldest-first replacement, the cam's "newest"). */
  stamp: number;
}

export function makeSlot(index: number): PuppetSlot {
  return {
    index, live: false, flying: false, id: -1, plane: null, name: '', type: '',
    target: { kind: 'ground', ax: 0, az: 0, ay: NaN, name: '' },
    aimY: NaN, aimKind: 'ground', aimAx: NaN, aimAz: NaN, aim: new THREE.Vector3(), traw: new THREE.Vector3(), refined: false, holdY: 0,
    dir: new THREE.Vector3(0, 0, 1), speed: 0, cruise: 150, yaw: 0, bank: 0, yawRate: 0,
    phase: 'cruise', age: 0, nearT: 0, jolt: 0, lift: 0, dist: 0, eta: -1, facing: 0,
    groundY: 0, groundT: 0, floorY: 0, floorT: 0, refT: 0, tvel: new THREE.Vector3(),
    hitAt: new THREE.Vector3(), hitReal: -1, span: 30, length: 30,
    tipLocalL: new THREE.Vector3(), tipLocalR: new THREE.Vector3(), tipL: new THREE.Vector3(), tipR: new THREE.Vector3(),
    trailL: new Float32Array(TRAIL * 3), trailR: new Float32Array(TRAIL * 3), trailTime: new Float32Array(TRAIL),
    trailHead: 0, trailN: 0, trailClock: 0, lastSample: -1,
    stringEnd: new THREE.Vector3(), snap: -1, grabFlash: 0, anchorFlash: 0,
    ctrl: () => {},
    stamp: 0,
  };
}
