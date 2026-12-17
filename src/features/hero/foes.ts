import * as THREE from 'three';

/**
 * H09 · foes of the hero: fighters that the hero's powers can hit (H02 blasts / beam, H03 combos) and whose own ki
 * blasts can hit the hero. A plain module registry (no ctx): the rival (src/features/hero-rival) adds itself while it
 * lives. LOCAL coordinates; the vectors are live (copy what you keep).
 */

/** What hit a foe. `D` = the hero's form damage scale (H04), `k` = an extra multiplier (beam: seconds × charge term). */
export type FoeHitKind =
  | 'punch' | 'hook' | 'uppercut' | 'hammer' | 'rush' | 'rushFinal' | 'barrage'
  | 'blast' | 'beam' | 'orb' | 'thrown' | 'explosion' | 'smash';

export interface FoeHit {
  kind: FoeHitKind;
  D: number;
  k: number;
  /** LOCAL contact point and unit direction of the blow (from the attacker toward the foe / along the flight). */
  readonly at: THREE.Vector3;
  readonly dir: THREE.Vector3;
}

export interface HeroFoe {
  /** Unique id ('rival'): blasts it fires carry it as their owner (a fighter's own blasts never hit itself). */
  readonly id: string;
  readonly label: string;
  /** LOCAL body centre (pelvis) and velocity (m/s). */
  readonly center: THREE.Vector3;
  readonly velocity: THREE.Vector3;
  /** Body sphere radius for blasts and beams (m). */
  readonly radius: number;
  /** Alive and hittable right now (not defeated, not blinking out). */
  hittable(): boolean;
  /** A blow lands. Returns true when it launched the foe upward (H03's uppercut → the LAUNCHED state). */
  hit(h: FoeHit): boolean;
  /** One of this foe's own shots (blast / beam) hit the world (not the hero): collateral counters. */
  shotLanded?(kind: string, at: THREE.Vector3): void;
}

/** The hero as a target of foes' shots (the rival sets it: stagger). owner = the shooting foe's id. */
export type HeroShotHandler = (kind: 'blast' | 'beam', at: THREE.Vector3, dir: THREE.Vector3, owner: string, k: number) => void;

const list: HeroFoe[] = [];
let heroShot: HeroShotHandler | null = null;

/**
 * A beam clash (H09 / H10): while `on`, the hero's Nova Beam ends at `point` (LOCAL) instead of biting the world;
 * the foe that set it draws the clash and moves the point.
 */
export const beamClash = { on: false, point: new THREE.Vector3(), owner: '' };

export function addFoe(f: HeroFoe): () => void {
  if (!list.includes(f)) list.push(f);
  return () => {
    const i = list.indexOf(f);
    if (i >= 0) list.splice(i, 1);
    if (beamClash.owner === f.id) beamClash.on = false;
  };
}

export function heroFoes(): readonly HeroFoe[] {
  return list;
}

export function foeById(id: string): HeroFoe | null {
  for (let i = 0; i < list.length; i++) if (list[i].id === id) return list[i];
  return null;
}

export function setHeroShotHandler(fn: HeroShotHandler | null): void {
  heroShot = fn;
}

export function heroShotHandler(): HeroShotHandler | null {
  return heroShot;
}

/**
 * First hittable foe (other than `except`) whose sphere (radius + pad) the segment o + d·t, t ∈ [0, len] enters
 * (d unit). Returns it and writes the entry distance in `out.t`, else null. Allocation-free.
 */
export function foeOnSegment(o: THREE.Vector3, d: THREE.Vector3, len: number, pad: number, except: string, out: { t: number }): HeroFoe | null {
  let best: HeroFoe | null = null;
  let bt = Infinity;
  for (let i = 0; i < list.length; i++) {
    const f = list[i];
    if (f.id === except || !f.hittable()) continue;
    const t = segSphere(o, d, len, f.center, f.radius + pad);
    if (t >= 0 && t < bt) {
      bt = t;
      best = f;
    }
  }
  out.t = bt;
  return best;
}

/** Entry distance of the segment o + d·t (d unit, t ∈ [0, len]) into a sphere, −1 = misses. Inside = 0. */
export function segSphere(o: THREE.Vector3, d: THREE.Vector3, len: number, c: THREE.Vector3, r: number): number {
  const mx = o.x - c.x, my = o.y - c.y, mz = o.z - c.z;
  const b = mx * d.x + my * d.y + mz * d.z;
  const cc = mx * mx + my * my + mz * mz - r * r;
  if (cc <= 0) return 0;
  if (b > 0) return -1;
  const disc = b * b - cc;
  if (disc < 0) return -1;
  const t = -b - Math.sqrt(disc);
  return t <= len ? Math.max(0, t) : -1;
}
