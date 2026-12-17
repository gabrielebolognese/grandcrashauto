import * as THREE from 'three';
import type { CarVisual } from '../game/contracts';

const CAP = 512;
const W = 9;
const _p = new THREE.Vector3();
const _d = new THREE.Vector3();
const _q = new THREE.Vector3();

/**
 * T6 · ASK-T2 (T2-N05 rewind): every dent / crumple the player car's body took, in order, so a rewind can rebuild the
 * body EXACTLY as it was at the cursor: pristine geometry + the same ops in the same order = the same floats.
 * Ops are numbered from 1 (`serial` = the last one); the body shows ops (repairAt, serial] (a repair = pristine again).
 * Ring of 512 ops (≈ minutes of crashing): older ones can't be replayed, the body then stays as it is.
 */
export class DentLog {
  private buf = new Float64Array(CAP * W);
  /** Ops ever logged for this car (monotonic, truncated by a rewind branch). */
  serial = 0;
  /** `serial` at the last repair: the body = pristine + ops (repairAt, serial]. */
  repairAt = 0;
  /** What the visual shows now (a rewind scrubs it back and forth). */
  private shownRA = 0;
  private shownS = 0;

  /** A dent through the log (Damage contact hits, D01 hits). */
  dent(v: CarVisual, lp: THREE.Vector3, dir: THREE.Vector3, strength: number): void {
    this.push(0, lp, dir, strength, 0);
    apply(v, 0, lp, dir, strength, 0);
  }

  /** A crumple through the log (big hits, roof crush): the visual's crumple, else two deep dents. */
  crumple(v: CarVisual, lp: THREE.Vector3, dir: THREE.Vector3, depth: number, radius: number): void {
    this.push(1, lp, dir, depth, radius);
    apply(v, 1, lp, dir, depth, radius);
  }

  /** The visual was repaired (reset / spawn): pristine from here. */
  repaired(): void {
    this.repairAt = this.serial;
    this.shownRA = this.shownS = this.serial;
  }

  /**
   * Show the body as it was at (ra, s): pristine + replay. false = can't (ops gone from the ring, a visual without
   * resetDeform): it stays as it is. Cheap when nothing changed.
   */
  rollTo(v: CarVisual, ra: number, s: number): boolean {
    ra = ra | 0;
    s = s | 0;
    if (ra === this.shownRA && s === this.shownS) return true;
    if (!v.resetDeform || s < ra || ra < this.serial - CAP || s > this.serial) return false;
    v.resetDeform();
    const b = this.buf;
    for (let n = ra + 1; n <= s; n++) {
      const o = ((n - 1) % CAP) * W;
      _p.set(b[o + 1], b[o + 2], b[o + 3]);
      _d.set(b[o + 4], b[o + 5], b[o + 6]);
      apply(v, b[o], _p, _d, b[o + 7], b[o + 8]);
    }
    this.shownRA = ra;
    this.shownS = s;
    return true;
  }

  /** A rewind branched at (ra, s): the undone future's ops are forgotten (new ones overwrite them). */
  truncate(ra: number, s: number): void {
    ra = ra | 0;
    s = s | 0;
    if (s > this.serial || s < ra) return;
    this.serial = s;
    this.repairAt = ra;
  }

  private push(kind: number, lp: THREE.Vector3, dir: THREE.Vector3, a: number, r: number): void {
    const o = (this.serial % CAP) * W;
    const b = this.buf;
    b[o] = kind;
    b[o + 1] = lp.x;
    b[o + 2] = lp.y;
    b[o + 3] = lp.z;
    b[o + 4] = dir.x;
    b[o + 5] = dir.y;
    b[o + 6] = dir.z;
    b[o + 7] = a;
    b[o + 8] = r;
    this.serial++;
    this.shownRA = this.repairAt;
    this.shownS = this.serial;
  }
}

function apply(v: CarVisual, kind: number, lp: THREE.Vector3, dir: THREE.Vector3, a: number, r: number): void {
  if (kind === 0) {
    v.dent(lp, dir, a);
    return;
  }
  if (v.crumple) v.crumple(lp, dir, a, r);
  else {
    v.dent(lp, dir, Math.min(2, a * 8));
    v.dent(_q.copy(lp).addScaledVector(dir, a * 0.6), dir, Math.min(2, a * 6));
  }
}
