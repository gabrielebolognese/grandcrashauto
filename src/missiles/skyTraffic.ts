import type * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import type { PartDamageKind, PlaneTypeId, PlaneVisual, TrackedPlane } from '../plane/types';
import type { SkyPlane } from './AirTraffic';

/**
 * P04 · BUSY SKIES: the one API other features use for sky planes (`ctx.skyTraffic`, assigned by the missiles system).
 * Hundreds of flights live as data (SkyFlights); the nearest ones are REAL planes (AirTraffic `SkyPlane`: body,
 * colliders, breakup). Ids are stable for a session and shared by every tier: `pin(id)` promotes any of them now.
 * Positions here are LOCAL (scene) coordinates unless a name says absolute.
 */
export type SkyCtrl = (p: SkyPlane, body: RAPIER_T.RigidBody, dt: number) => void;

/** A plane handed back to the sky (H06 vacated plane, G03 leave-behind, C08 pilotless). LOCAL pose. */
export interface SkyAdopt {
  type: PlaneTypeId;
  pos: THREE.Vector3;
  quat: THREE.Quaternion;
  vel: THREE.Vector3;
  /** Reuse this visual (keeps its damage: broken parts stay off). Without one, a fresh plane is built. */
  visual?: PlaneVisual;
  /** Its breakup record (broken joints are kept). */
  tracked?: TrackedPlane;
  /** Nobody flies it: straight on, slowly descending (−2 m/s) until it hits something. */
  pilotless?: boolean;
  /** Engines (1-based) already burning on the visual (their fires come along): the damage model counts one failure
   * each (a further hit tears them off sooner) and the plane limps. No new blast, no new trail. */
  burning?: readonly number[];
}

/** One flight of the sky (any tier). ABSOLUTE x/z, alt = absolute y, heading deg (0 = north), speed m/s. */
export interface SkyFlightInfo {
  id: number;
  type: PlaneTypeId;
  name: string;
  flightNo: string;
  dest: string;
  from: string;
  pax: number;
  ax: number;
  az: number;
  alt: number;
  heading: number;
  speed: number;
  real: boolean;
  hit: boolean;
  pinned: boolean;
}

export interface ISkyTraffic {
  /** The REAL plane with this id (null while it is data / impostor: pin() it first). */
  byId(id: number): SkyPlane | null;
  /** Every real plane (intact + falling wrecks), the same array as missiles.traffic.planes. */
  all(): readonly SkyPlane[];
  /** Promote now (whatever the distance) and keep it real for `seconds` (default 120 s) after the last call. */
  pin(id: number, seconds?: number): SkyPlane | null;
  /** Fly it yourself: AirTraffic skips its own steering and calls ctrl every fixed step (null = give it back). */
  control(id: number, ctrl: SkyCtrl | null): boolean;
  /** It was hit: it stops flying and falls with its momentum (= AirTraffic.markHit). */
  markHit(p: SkyPlane): void;
  /** Per-part damage = P03 breakup.damagePart, energy = damage points 1:1 (E03 lightning charge × 100, meteors
   * 900 / 8000; part HP = 100 × part factor × type size): engines catch fire (35 %) then tear off, structure breaks at
   * 100 %; a damaged plane limps on trailing smoke until a structural break. kind default 'impact'. */
  damage(id: number, part: string, energy: number, kind?: PartDamageKind): void;
  /** Take it out of the sky (H06 boarding): its LOCAL pose, or null. */
  remove(id: number): { type: PlaneTypeId; pos: THREE.Vector3; quat: THREE.Quaternion; vel: THREE.Vector3 } | null;
  /** Put a plane into the sky (keeps its damage). Returns its id. */
  adopt(o: SkyAdopt): number;
  /** You take its controls: the sky plane goes, your flight starts in its type at its pose and speed. Report text. */
  board(id: number): string;
  /** Any tier, by id (null if gone). */
  info(id: number): SkyFlightInfo | null;
  /** The route ahead of a flight: ABSOLUTE [x, z] points from where it is to its destination ([] if none). */
  route(id: number): [number, number][];
  /** Flights in the sky now (all tiers) and how many are real. */
  readonly count: { flights: number; real: number; impostors: number };
  /** ASK-T2 (T2-N10) · resize a sky plane (any tier: promoted + pinned 3 min) to `s` × its model, 0.05..24: visual,
   * hit colliders (rams / missiles / weapons still hit a shrunk one), mass (50 kg–400 t), breakup pieces / HP / fires,
   * trail + contrail widths. Only an intact plane. Returns the scale applied, or a reason string. Event `skyTraffic.scaled`. */
  setScale?(id: number, s: number): number | string;
  /** Its size (× model; 1 = stock, also for an unknown id). */
  scaleOf?(id: number): number;
  /** Sky density multiplier (0 off · 0.5 light · 1 normal · 2 busy · 3 holiday rush), saved. */
  density: number;
}

declare module '../core/events' {
  interface GameEvents {
    /** ASK-T2 (T2-N10): a sky plane was resized (skyTraffic.setScale). */
    'skyTraffic.scaled': { id: number; scale: number };
  }
}

declare module '../game/contracts' {
  interface GameContext {
    /** P04: the sky-plane registry (byId / pin / control / damage / remove / adopt / board). */
    skyTraffic?: ISkyTraffic;
  }
}
