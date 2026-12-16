import type RAPIER_T from '@dimforge/rapier3d-compat';
import { RAPIER, G, groups } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import type { GameContext } from '../../game/contracts';
import { len2 } from '../../core/math';
import { C2 } from './config';

const MAX = 48;
const _p = { x: 0, y: 0, z: 0 };
const _rot = { x: 0, y: 0, z: 0, w: 1 };
const _bw = { x: 0, y: 0, z: 0 };

/**
 * C04 · stampede damage: a panic of > 60 people shoves the light props (bins, cones, barriers, scooters, debris) in the
 * runners' path. NpcSystem emits one `crowds2.stampede` per running crowd (its run line, delay, width); here a ball
 * sweeps along each line at the runners' speed (one physics query every 2.5 m, ≤ 6 per frame, only near the camera:
 * props are physical inside their bubble only). Allocation-free: typed arrays, one ball shape, a bound callback.
 */
export class Stampede {
  private x = new Float64Array(MAX);
  private z = new Float64Array(MAX);
  private dx = new Float32Array(MAX);
  private dz = new Float32Array(MAX);
  private len = new Float32Array(MAX);
  private t0 = new Float64Array(MAX);
  private w = new Float32Array(MAX);
  private done = new Float32Array(MAX);
  private on = new Uint8Array(MAX);
  private n = 0;
  private rr = 0;
  private clock = 0;
  private ball: RAPIER_T.Ball | null = null;
  private seen = new Float64Array(32);
  private ns = 0;
  private qdx = 0;
  private qdz = 0;
  private readonly filter = groups(G.ALL, G.PROP | G.DEBRIS);
  /** Props shoved so far (agent state). */
  pushed = 0;

  private readonly fn = (col: RAPIER_T.Collider): boolean => {
    if (this.ns >= this.seen.length) return false;
    const tag = this.ctx.physics.tagOf(col.handle);
    if (!tag || (tag.kind !== 'prop' && tag.kind !== 'debris')) return true;
    const body = col.parent();
    if (!body || !body.isDynamic()) return true;
    const h = body.handle;
    for (let i = 0; i < this.ns; i++) if (this.seen[i] === h) return true;
    this.seen[this.ns++] = h;
    const m = body.mass();
    if (!(m > 0) || m > 400) return true;
    const dv = 1.6 + Math.random() * 1.4;
    body.wakeUp();
    body.applyImpulse({ x: this.qdx * dv * m, y: (0.6 + Math.random() * 0.8) * m, z: this.qdz * dv * m }, true);
    const w = body.angvel(_bw);
    const s = 2 + Math.random() * 3;
    body.setAngvel({ x: w.x + this.qdz * s, y: w.y + (Math.random() - 0.5) * 2, z: w.z - this.qdx * s }, true);
    this.pushed++;
    return true;
  };

  constructor(private ctx: GameContext) {}

  add(x: number, z: number, dx: number, dz: number, len: number, delay: number, width: number): void {
    let k = -1;
    for (let i = 0; i < MAX; i++)
      if (!this.on[i]) {
        k = i;
        break;
      }
    if (k < 0) return;
    this.on[k] = 1;
    this.x[k] = x;
    this.z[k] = z;
    this.dx[k] = dx;
    this.dz[k] = dz;
    this.len[k] = len;
    this.t0[k] = this.clock + delay + 0.15;
    this.w[k] = width;
    this.done[k] = 0;
    this.n++;
  }

  shift(dx: number, dz: number): void {
    for (let i = 0; i < MAX; i++) {
      this.x[i] -= dx;
      this.z[i] -= dz;
    }
  }

  update(dt: number): void {
    this.clock += dt;
    if (this.n === 0) return;
    const world = this.ctx.physics.world;
    if (!world) return;
    const v = Math.max(0.5, C2.panic.runSpeed);
    const cam = this.ctx.engine.camera.position;
    let q = 0;
    for (let c = 0; c < MAX && q < 6; c++) {
      const i = (this.rr + c) % MAX;
      if (!this.on[i]) continue;
      const front = (this.clock - this.t0[i]) * v;
      if (front < this.done[i] + 2.5) continue;
      const s = Math.min(this.len[i], this.done[i] + 2.5);
      this.done[i] = s;
      if (s >= this.len[i] - 0.01) {
        this.on[i] = 0;
        this.n--;
      }
      const px = this.x[i] + this.dx[i] * s, pz = this.z[i] + this.dz[i] * s;
      if (len2(px - cam.x, pz - cam.z) > 140) continue;
      const gy = this.ctx.world.groundHeightAt(px, pz);
      _p.x = px;
      _p.y = (Number.isFinite(gy) ? gy : cam.y - 2) + 0.7;
      _p.z = pz;
      const r = Math.max(1.2, this.w[i] * 0.5 + 0.8);
      if (!this.ball) this.ball = new RAPIER.Ball(r);
      else this.ball.radius = r;
      this.qdx = this.dx[i];
      this.qdz = this.dz[i];
      this.ns = 0;
      q++;
      try {
        world.intersectionsWithShape(_p, _rot, this.ball, this.fn, undefined, this.filter);
      } catch (err) {
        reportError('[crowds2] stampede push failed', err);
        this.n = 0;
        this.on.fill(0);
        return;
      }
    }
    this.rr = (this.rr + 1) % MAX;
  }

  clear(): void {
    this.on.fill(0);
    this.n = 0;
  }
}
