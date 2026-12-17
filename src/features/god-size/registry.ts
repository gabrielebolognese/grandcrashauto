import type * as THREE from 'three';
import type RAPIER from '@dimforge/rapier3d-compat';
import type { GameContext } from '../../game/contracts';

/**
 * T2-N10 · Scalable registry (add-only). Owners plug their richer objects in (fleet cars with wheels, sky planes,
 * characters, ships…); anything without an owner goes through the generic path (collider shapes + the visual's scale).
 * `match` runs once per ray hit (not per frame): it may allocate. Scales are ABSOLUTE for the owner (its own notion of
 * size); the size ray keeps its own ×factor relative to the scale it found when it first touched the thing.
 */
export interface ScalableDef<H = unknown> {
  id: string;
  feature: string;
  /** Lower = asked first (built-ins: 10 … 90). */
  order?: number;
  /** The thing behind this body (collider = the collider the ray hit, −1 when unknown), or null = not mine. */
  match(body: RAPIER.RigidBody, ctx: GameContext, collider: number): H | null;
  /** Its absolute scale now (a linear measure). */
  scaleOf(h: H): number;
  /** Re-size to this absolute scale (`from` = the previous one). false = it refused / it is gone. */
  setScale(h: H, s: number, from: number): boolean;
  /** Is it still there? */
  alive?(h: H): boolean;
  /** Pop: remove it through its owner (else the ray hides it and disables its body). */
  despawn?(h: H): void;
  /** Owners that rebuild their body on a re-size: the body now. */
  bodyOf?(h: H): RAPIER.RigidBody | null;
  /** The visual (bounds for the glow shell), when there is one object. */
  objectOf?(h: H): THREE.Object3D | null;
  /** 'bus', 'crate', 'plane'… (agent state, toasts). */
  label?(h: H): string;
  /** Body-less things (verlet animals / ragdolls): their centre now (LOCAL) → out; false = gone. */
  positionOf?(h: H, out: THREE.Vector3): boolean;
  /** Bounding radius at the owner's scale 1 (m): the glow shell, body-less things. */
  radiusOf?(h: H): number;
  /** The owner's own limits (absolute scale). */
  maxScale?: number;
  minScale?: number;
  /** The owner keeps the ground contact itself (the ray does not lift the body after a step). */
  anchored?: boolean;
  /** The owner rebuilds bodies (slower collider cadence: SZ.rebuildHzOwner). */
  heavy?: boolean;
  /** T8 (ASK-T2): body-less things (people): the crosshair ray (LOCAL origin, unit dir) meets one before `maxDist`?
   *  Return a body standing for it (the owner's proxy; `match` must accept it) + the hit point, else null. */
  pick?(o: THREE.Vector3, d: THREE.Vector3, maxDist: number, ctx: GameContext): { body: RAPIER.RigidBody; point: THREE.Vector3 } | null;
}

const defs: ScalableDef[] = [];

/** Plug a kind of thing into the size ray. Duplicate ids = error (both owners). */
export function registerScalable<H>(def: ScalableDef<H>): void {
  if (defs.some((d) => d.id === def.id)) throw new Error(`[size] duplicate scalable "${def.id}" (${def.feature})`);
  defs.push(def as unknown as ScalableDef);
  defs.sort((a, b) => (a.order ?? 50) - (b.order ?? 50));
}

export function scalables(): readonly ScalableDef[] {
  return defs;
}
