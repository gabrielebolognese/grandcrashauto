import type * as THREE from 'three';

/**
 * H10 · the beam registry (a plain module: no ctx, no feature needed, so H02 / H09 / C06 / Y05 import it statically and
 * still work with the struggle feature off). Every fighter that can fire a beam registers ONE `BeamCaster` for its life
 * (firing() says when its beam is up). The struggle (src/features/hero-struggle/Clash.ts) tests the hero's beam against
 * every other firing beam each fixed step; a lock holds both beams at the clash point through `lock()`.
 * LOCAL coordinates; the vectors are live (the owner rewrites them every step): copy what you keep.
 *
 * C06 / Y05 (creatures with breath / lantern beams): register a caster with kind 'giant' / 'kaiju', a `mashRate`
 * (giants 7, kaiju 9), `lock()` that holds your beam's end at the point (and keeps it firing), `onLost()` = reel back
 * and roar, and `finishable()` once it has taken its topple damage / is under 20 %.
 */
export type BeamCasterKind = 'hero' | 'rival' | 'giant' | 'kaiju';

/** Scripted control of a caster's body during a finisher (H10 Finishers.ts). */
export interface CasterCine {
  /** Freeze the AI / physics: the finisher places the body every step until hold(false). */
  hold(on: boolean): void;
  /** Place the body centre (LOCAL) with a velocity (m/s). */
  place(p: THREE.Vector3, v: THREE.Vector3): void;
  /** The finishing blow: damage points (Infinity = defeat), direction of the blow (unit). */
  hit(dmg: number, dir: THREE.Vector3): void;
}

export interface BeamCaster {
  /** Unique: 'hero' | 'rival' | 'giant:3' | 'kaiju'. */
  readonly id: string;
  readonly kind: BeamCasterKind;
  readonly label: string;
  /** The body centre (LOCAL). */
  readonly body: THREE.Vector3;
  /** The beam's origin (palms / mouth) and unit direction (LOCAL); valid while firing(). */
  readonly origin: THREE.Vector3;
  readonly dir: THREE.Vector3;
  /** The beam is up right now (charging does not count). */
  firing(): boolean;
  /** Beam radius (m), charge 0..1, current reach (m: where it ends this step). */
  radius(): number;
  power(): number;
  length(): number;
  /** The caster is there at all (alive, spawned). Default: true. */
  alive?(): boolean;
  /**
   * H10 holds the beam's end at `p` (LOCAL) and keeps it firing (call every step while locked); null = released
   * (the beam ends on its own timer from now, ≥ `linger` s more).
   */
  lock(p: THREE.Vector3 | null, linger?: number): void;
  /** Ki colour (linear rgb) of the beam now (the clash ball's opponent side). */
  color?(): readonly number[];
  /** Keep a firing beam up at least `sec` s more (a forced clash waits for the other side). */
  extend?(sec: number): void;
  /** AI opponents: base mash rate (taps / s) in a struggle. The hero has none (the player / agent mashes). */
  mashRate?(): number;
  /** Extra taps / s from the caster's form (gold / blue / violet +1 / +2 / +3, crimson / eclipse). */
  formBonus?(): number;
  /** This caster lost a struggle: at = the clash point, dir = unit push from the point toward it. */
  onLost?(at: THREE.Vector3, dir: THREE.Vector3): void;
  /** This caster won (taunt, stats). */
  onWon?(at: THREE.Vector3): void;
  /** A mutual blast at the time cap: both knocked back. */
  onMutual?(at: THREE.Vector3, dir: THREE.Vector3): void;
  /** Nearly beaten: a FINISH prompt is offered against it. */
  finishable?(): boolean;
  /** Body control for the finishers (absent = no finisher against it). */
  readonly cine?: CasterCine;
}

const list: BeamCaster[] = [];

/** Register a caster for its life; returns the remover. */
export function addBeamCaster(c: BeamCaster): () => void {
  if (!list.includes(c)) list.push(c);
  return () => {
    const i = list.indexOf(c);
    if (i >= 0) list.splice(i, 1);
  };
}

export function beamCasters(): readonly BeamCaster[] {
  return list;
}

export function casterById(id: string): BeamCaster | null {
  for (let i = 0; i < list.length; i++) if (list[i].id === id) return list[i];
  return null;
}

/**
 * Closest approach between segments P(s) = p0 + s·(p1 − p0) and Q(t) = q0 + t·(q1 − q0), s, t ∈ [0, 1]. Writes the
 * parameters into out.s / out.t and returns the squared distance. Allocation-free (Ericson, RTCD 5.1.9).
 */
export function segSegDist2(
  p0: THREE.Vector3, p1: THREE.Vector3, q0: THREE.Vector3, q1: THREE.Vector3, out: { s: number; t: number },
): number {
  const d1x = p1.x - p0.x, d1y = p1.y - p0.y, d1z = p1.z - p0.z;
  const d2x = q1.x - q0.x, d2y = q1.y - q0.y, d2z = q1.z - q0.z;
  const rx = p0.x - q0.x, ry = p0.y - q0.y, rz = p0.z - q0.z;
  const a = d1x * d1x + d1y * d1y + d1z * d1z;
  const e = d2x * d2x + d2y * d2y + d2z * d2z;
  const f = d2x * rx + d2y * ry + d2z * rz;
  let s = 0, t = 0;
  if (a <= 1e-9 && e <= 1e-9) {
    s = t = 0;
  } else if (a <= 1e-9) {
    s = 0;
    t = clamp01(f / e);
  } else {
    const c = d1x * rx + d1y * ry + d1z * rz;
    if (e <= 1e-9) {
      t = 0;
      s = clamp01(-c / a);
    } else {
      const b = d1x * d2x + d1y * d2y + d1z * d2z;
      const den = a * e - b * b;
      s = den > 1e-9 ? clamp01((b * f - c * e) / den) : 0;
      t = (b * s + f) / e;
      if (t < 0) {
        t = 0;
        s = clamp01(-c / a);
      } else if (t > 1) {
        t = 1;
        s = clamp01((b - c) / a);
      }
    }
  }
  out.s = s;
  out.t = t;
  const x = rx + d1x * s - d2x * t, y = ry + d1y * s - d2y * t, z = rz + d1z * s - d2z * t;
  return x * x + y * y + z * z;
}

function clamp01(x: number): number {
  return x < 0 ? 0 : x > 1 ? 1 : x;
}
