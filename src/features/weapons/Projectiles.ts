import type RAPIER_T from '@dimforge/rapier3d-compat';
import type { ProjectileKind, WeaponHost, WeaponTarget } from './types';

/** Projectile kind codes (SoA). */
export const PK: Record<ProjectileKind, number> = { hitscan: 0, ballistic: 1, rocket: 2, homing: 3, thrown: 4, dropped: 5, beam: 6 };
export const PK_HITSCAN = 0, PK_BALLISTIC = 1, PK_ROCKET = 2, PK_HOMING = 3, PK_THROWN = 4, PK_DROPPED = 5, PK_BEAM = 6;

/** flags */
export const F_TRACER = 1, F_BOUNCED = 2, F_STUCK = 4, F_HIT = 8, F_DETONATE = 16, F_SPLASHED = 32;

/**
 * The projectile pool: structure-of-arrays (Float32Array / Int typed arrays), a free list, no allocation after init.
 * Capacity by quality (160 / 256 / 512); when full, the oldest non-homing projectile is recycled.
 * Positions are LOCAL (shifted by the weapon system on originShift).
 */
export class Projectiles {
  readonly cap: number;
  /** Live cap (quality): beyond it the oldest non-homing projectile is recycled. */
  limit: number;
  /** Live count. */
  n = 0;
  /** One past the highest slot ever used (iteration bound). */
  hi = 0;
  readonly alive: Uint8Array;
  readonly kind: Uint8Array;
  readonly def: Int16Array;
  readonly flags: Uint8Array;
  readonly ribbon: Int8Array;
  // position (current, previous fixed step, last ray-cast origin), velocity, nose direction
  readonly px: Float32Array; readonly py: Float32Array; readonly pz: Float32Array;
  readonly ox: Float32Array; readonly oy: Float32Array; readonly oz: Float32Array;
  readonly cx: Float32Array; readonly cy: Float32Array; readonly cz: Float32Array;
  readonly vx: Float32Array; readonly vy: Float32Array; readonly vz: Float32Array;
  readonly dx: Float32Array; readonly dy: Float32Array; readonly dz: Float32Array;
  /** Inherited (host) velocity of rockets / missiles (their own speed is along d). */
  readonly ix: Float32Array; readonly iy: Float32Array; readonly iz: Float32Array;
  readonly t: Float32Array;
  readonly life: Float32Array;
  readonly speed: Float32Array;
  readonly power: Float32Array;
  readonly seq: Float64Array;
  // hitscan: start (muzzle), hit point / normal, hit time, collider (-1 ground / -2 none), distance
  readonly sx: Float32Array; readonly sy: Float32Array; readonly sz: Float32Array;
  readonly hx: Float32Array; readonly hy: Float32Array; readonly hz: Float32Array;
  readonly nx: Float32Array; readonly ny: Float32Array; readonly nz: Float32Array;
  readonly hitT: Float32Array;
  readonly dist: Float32Array;
  /** Rapier handles are bit-cast doubles (index + generation): Float64Array, never an int array (it truncates them to 0). */
  readonly col: Float64Array;
  // sticky: body handle (-1 = stuck in place) + offset in the body's frame
  readonly stuckBody: Float64Array;
  readonly lx: Float32Array; readonly ly: Float32Array; readonly lz: Float32Array;
  /** Distance flown since the last smoke puff (rockets without a ribbon). */
  readonly puff: Float32Array;
  readonly targets: (WeaponTarget | null)[];
  readonly exclude: (RAPIER_T.RigidBody | null)[];
  readonly hosts: (WeaponHost | null)[];
  private free: Int32Array;
  private top = 0;
  private seqN = 0;

  constructor(cap: number) {
    this.cap = cap;
    this.limit = cap;
    const f = () => new Float32Array(cap);
    this.alive = new Uint8Array(cap);
    this.kind = new Uint8Array(cap);
    this.def = new Int16Array(cap);
    this.flags = new Uint8Array(cap);
    this.ribbon = new Int8Array(cap).fill(-1);
    this.px = f(); this.py = f(); this.pz = f();
    this.ox = f(); this.oy = f(); this.oz = f();
    this.cx = f(); this.cy = f(); this.cz = f();
    this.vx = f(); this.vy = f(); this.vz = f();
    this.dx = f(); this.dy = f(); this.dz = f();
    this.ix = f(); this.iy = f(); this.iz = f();
    this.t = f(); this.life = f(); this.speed = f(); this.power = f();
    this.seq = new Float64Array(cap);
    this.sx = f(); this.sy = f(); this.sz = f();
    this.hx = f(); this.hy = f(); this.hz = f();
    this.nx = f(); this.ny = f(); this.nz = f();
    this.hitT = f(); this.dist = f();
    this.col = new Float64Array(cap);
    this.stuckBody = new Float64Array(cap).fill(-1);
    this.lx = f(); this.ly = f(); this.lz = f();
    this.puff = f();
    this.targets = new Array(cap).fill(null);
    this.exclude = new Array(cap).fill(null);
    this.hosts = new Array(cap).fill(null);
    this.free = new Int32Array(cap);
    for (let i = 0; i < cap; i++) this.free[i] = cap - 1 - i;
    this.top = cap;
  }

  /** A fresh slot (recycles the oldest non-homing, non-stuck projectile when full; -1 if impossible). */
  alloc(onRecycle: (i: number) => void): number {
    let i: number;
    if (this.top > 0 && this.n < this.limit) i = this.free[--this.top];
    else {
      i = -1;
      let best = Infinity;
      for (let k = 0; k < this.hi; k++) {
        if (!this.alive[k] || this.kind[k] === PK_HOMING || this.flags[k] & F_STUCK) continue;
        if (this.seq[k] < best) {
          best = this.seq[k];
          i = k;
        }
      }
      if (i < 0) return -1;
      onRecycle(i);
      this.release(i);
      i = this.free[--this.top];
    }
    this.alive[i] = 1;
    this.n++;
    if (i >= this.hi) this.hi = i + 1;
    this.seq[i] = ++this.seqN;
    this.flags[i] = 0;
    this.ribbon[i] = -1;
    this.t[i] = 0;
    this.puff[i] = 0;
    this.power[i] = 1;
    this.stuckBody[i] = -1;
    this.col[i] = -2;
    this.hitT[i] = -1;
    this.ix[i] = this.iy[i] = this.iz[i] = 0;
    return i;
  }

  release(i: number): void {
    if (!this.alive[i]) return;
    this.alive[i] = 0;
    this.n--;
    this.targets[i] = null;
    this.exclude[i] = null;
    this.hosts[i] = null;
    this.free[this.top++] = i;
    while (this.hi > 0 && !this.alive[this.hi - 1]) this.hi--;
  }

  shift(dx: number, dz: number): void {
    for (let i = 0; i < this.hi; i++) {
      if (!this.alive[i]) continue;
      this.px[i] -= dx; this.pz[i] -= dz;
      this.ox[i] -= dx; this.oz[i] -= dz;
      this.cx[i] -= dx; this.cz[i] -= dz;
      this.sx[i] -= dx; this.sz[i] -= dz;
      this.hx[i] -= dx; this.hz[i] -= dz;
    }
  }
}
