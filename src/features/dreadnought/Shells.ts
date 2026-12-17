import * as THREE from 'three';
import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import { warmMaterials } from '../../core/warm';
import { skyGround, skySurface } from '../../missiles/ground';
import { DN } from './config';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';

/**
 * T7-N01 · the shell pool: every gun round of every warship (main, cruiser, secondary, flak, star shells) and the
 * Corsair's torpedoes live in ONE Float32Array (256 desktop / 96 phone), integrated with gravity + quadratic drag
 * (the fire control's model) in ≤ 1/60 s steps, at any distance (far shells keep flying: a 34 km shot works). Impacts:
 * the analytic surface (exact near the camera, natural terrain + the sea far away; resampled only when a shell gets
 * low or has travelled 300 m), a weapon ray near the camera for buildings / props, and the owner's probe (ships, sky
 * planes, flak fuses). Rendering: one InstancedMesh of hot streaks (instance colours; torpedo wakes, flares) = 1 draw.
 * Positions are LOCAL; `shift()` moves them on originShift (one loop).
 */

export const SK = { main: 0, cruiser: 1, sec: 2, flak: 3, star: 4, torp: 5 } as const;
export type ShellKind = (typeof SK)[keyof typeof SK];

/** Stride of one shell in the pool. */
const ST = 16;
// 0-2 pos · 3-5 vel · 6 t · 7 kind · 8 owner (ship id number, −1 none) · 9 flags · 10 seq · 11 surfY · 12 since sample
// 13 fuse (s; flak / star burst, torpedo run) · 14 spawn tof estimate · 15 spare
export const F_MAG = 1; // forced magazine detonation on a penetrating hit
export const F_LEAD = 2; // the lead shell of a salvo (shell cam)
export const F_PLAYER = 4; // fired by the player's ship
export const F_FX = 8; // allowed a fireball (the salvo's fireball budget)

export interface ShellImpact {
  kind: ShellKind;
  owner: number;
  flags: number;
  seq: number;
  /** what it hit */
  what: 'land' | 'water' | 'object' | 'air';
  readonly pos: THREE.Vector3;
  readonly vel: THREE.Vector3;
  /** collider handle for 'object' (−1 = none) */
  collider: number;
  normal: THREE.Vector3;
}

const _p = new THREE.Vector3();
const _d = new THREE.Vector3();
const _s = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _z = new THREE.Vector3(0, 0, 1);
const _c = new THREE.Color();

const COLORS: Record<number, number> = { 0: 0xffa860, 1: 0xffb878, 2: 0xffc890, 3: 0xffd0a0, 4: 0xfff6d0, 5: 0xe8f4ff };

export class Shells {
  readonly cap: number;
  readonly S: Float32Array;
  n = 0;
  private seqN = 0;
  private mesh: THREE.InstancedMesh | null = null;
  private geo: THREE.BufferGeometry | null = null;
  private readonly hit: ShellImpact = { kind: 0, owner: -1, flags: 0, seq: 0, what: 'land', pos: new THREE.Vector3(), vel: new THREE.Vector3(), collider: -1, normal: new THREE.Vector3(0, 1, 0) };
  /** fired since boot */
  fired = 0;
  /** per-step probe: ships, sky planes, fuses (true = consumed: the owner handled it, remove the shell) */
  probe: ((S: Float32Array, o: number, dt: number) => boolean) | null = null;
  /** an impact: the owner blasts / splashes */
  onImpact: ((h: ShellImpact) => void) | null = null;

  constructor(private ctx: GameContext) {
    this.cap = ctx.quality.isMobile ? DN.poolPhone : DN.poolDesktop;
    this.S = new Float32Array(this.cap * ST);
  }

  init(): void {
    const g = new THREE.BoxGeometry(1, 1, 1);
    g.translate(0, 0, -0.5); // the streak trails behind the shell
    this.geo = g;
    const mat = new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.9, blending: THREE.AdditiveBlending, depthWrite: false, fog: false, toneMapped: false });
    const m = new THREE.InstancedMesh(g, mat, this.cap);
    m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    m.setColorAt(0, _c.set(0xffffff));
    m.count = 0;
    m.frustumCulled = false;
    m.name = 'dreadnought:shells';
    m.userData.owner = 'dreadnought';
    m.userData.noOriginShift = true; // instance matrices are rewritten every frame from LOCAL positions
    m.renderOrder = 5;
    this.ctx.engine.scene.add(m);
    this.mesh = m;
    try {
      warmMaterials(this.ctx, [{ material: mat, instanced: 'color', geometry: g }]);
    } catch {
      /* best effort */
    }
  }

  dispose(): void {
    if (this.mesh) {
      this.mesh.removeFromParent();
      (this.mesh.material as THREE.Material).dispose();
      this.mesh.dispose();
    }
    this.geo?.dispose();
    this.mesh = null;
    this.n = 0;
  }

  clear(): void {
    this.n = 0;
  }

  /** Launch a shell (LOCAL). Returns its sequence number (−1 = the pool is full). */
  spawn(kind: ShellKind, px: number, py: number, pz: number, vx: number, vy: number, vz: number, owner: number, flags: number, fuse = 0, tof = 0): number {
    if (this.n >= this.cap) return -1;
    const o = this.n++ * ST;
    const S = this.S;
    S[o] = px;
    S[o + 1] = py;
    S[o + 2] = pz;
    S[o + 3] = vx;
    S[o + 4] = vy;
    S[o + 5] = vz;
    S[o + 6] = 0;
    S[o + 7] = kind;
    S[o + 8] = owner;
    S[o + 9] = flags;
    const seq = ++this.seqN;
    S[o + 10] = seq;
    S[o + 11] = -1e9;
    S[o + 12] = 1e9;
    S[o + 13] = fuse;
    S[o + 14] = tof;
    this.fired++;
    return seq;
  }

  /** Pool index of a live shell by its sequence number (−1 = gone). */
  find(seq: number): number {
    const S = this.S;
    for (let i = 0; i < this.n; i++) if (S[i * ST + 10] === seq) return i;
    return -1;
  }

  posOf(i: number, out: THREE.Vector3): THREE.Vector3 {
    const o = i * ST;
    return out.set(this.S[o], this.S[o + 1], this.S[o + 2]);
  }

  velOf(i: number, out: THREE.Vector3): THREE.Vector3 {
    const o = i * ST;
    return out.set(this.S[o + 3], this.S[o + 4], this.S[o + 5]);
  }

  /** Seconds in flight, and the fire control's estimate of the whole flight. */
  timeOf(i: number): number {
    return this.S[i * ST + 6];
  }

  tofOf(i: number): number {
    return this.S[i * ST + 14];
  }

  shift(dx: number, dz: number): void {
    const S = this.S;
    for (let i = 0; i < this.n; i++) {
      const o = i * ST;
      S[o] -= dx;
      S[o + 2] -= dz;
    }
  }

  private kill(i: number): void {
    const last = --this.n;
    if (i !== last) this.S.copyWithin(i * ST, last * ST, last * ST + ST);
  }

  update(dt: number): void {
    if (!this.n || !(dt > 0)) return;
    const steps = Math.min(4, Math.ceil(dt * 60 - 1e-6));
    const h = dt / steps;
    for (let s = 0; s < steps; s++) this.step(h);
  }

  private step(h: number): void {
    const S = this.S;
    const g = Math.abs(CONFIG.physics.gravity || 9.81);
    const k = DN.drag;
    const ctx = this.ctx;
    const cam = ctx.engine.camera.position;
    const W = ctx.weapons;
    for (let i = this.n - 1; i >= 0; i--) {
      const o = i * ST;
      const kind = S[o + 7] as ShellKind;
      S[o + 6] += h;
      const t = S[o + 6];
      const x0 = S[o];
      const y0 = S[o + 1];
      const z0 = S[o + 2];
      let vx = S[o + 3];
      let vy = S[o + 4];
      let vz = S[o + 5];
      if (kind === SK.torp) {
        // a surface runner: straight at its speed, 1.5 m under the surface, its fuse = the run time left
        S[o] = x0 + vx * h;
        S[o + 2] = z0 + vz * h;
        S[o + 13] -= h;
        if (S[o + 13] <= 0) {
          this.kill(i);
          continue;
        }
      } else if (kind === SK.star && t > S[o + 13]) {
        // under its parachute: drifts down at 4 m/s for 40 s
        vx *= 1 - 0.8 * h;
        vz *= 1 - 0.8 * h;
        vy = -4;
        S[o] = x0 + vx * h;
        S[o + 1] = y0 + vy * h;
        S[o + 2] = z0 + vz * h;
        S[o + 3] = vx;
        S[o + 4] = vy;
        S[o + 5] = vz;
        if (t > S[o + 13] + 40) {
          this.kill(i);
          continue;
        }
      } else {
        const sp = Math.sqrt(vx * vx + vy * vy + vz * vz);
        const kd = kind === SK.flak ? k * 3 : k;
        vx -= kd * sp * vx * h;
        vy -= (g + kd * sp * vy) * h;
        vz -= kd * sp * vz * h;
        S[o + 3] = vx;
        S[o + 4] = vy;
        S[o + 5] = vz;
        S[o] = x0 + vx * h;
        S[o + 1] = y0 + vy * h;
        S[o + 2] = z0 + vz * h;
      }
      if (t > 240) {
        this.kill(i);
        continue;
      }
      // the owner's probe: ships, sky planes, fuses
      if (this.probe && this.probe(S, o, h)) {
        this.kill(i);
        continue;
      }
      const x = S[o];
      const y = S[o + 1];
      const z = S[o + 2];
      if (kind === SK.torp) {
        // ran ashore: the warhead goes off on the beach
        S[o + 12] += Math.abs(vx * h) + Math.abs(vz * h);
        if (S[o + 12] > 60) {
          S[o + 12] = 0;
          const gy = skyGround(ctx, x, z);
          const sy = skySurface(ctx, x, z);
          if (!(sy > gy + 1.5)) {
            this.impact(i, 'land', -1);
            this.kill(i);
            continue;
          }
          S[o + 1] = sy - 1.5;
        }
        continue;
      }
      // surface: resample when low or after 300 m
      const dd = Math.abs(vx * h) + Math.abs(vz * h);
      S[o + 12] += dd;
      const margin = Math.max(40, -vy * 1.2);
      if (y - S[o + 11] < margin || S[o + 12] > 300) {
        S[o + 11] = skySurface(ctx, x, z);
        S[o + 12] = 0;
      }
      // near the camera: a ray along this step for buildings / props / parked things (after the barrel clears)
      if (W && t > 1.2 && y - S[o + 11] < 160) {
        const cx = x - cam.x;
        const cz = z - cam.z;
        if (cx * cx + cz * cz < 1500 * 1500) {
          _d.set(x - x0, y - y0, z - z0);
          const len = _d.length();
          if (len > 0.01) {
            _d.multiplyScalar(1 / len);
            _p.set(x0, y0, z0);
            const r = W.hitscan(_p, _d, len, null);
            if (r && r.collider >= 0) {
              S[o] = r.point.x;
              S[o + 1] = r.point.y;
              S[o + 2] = r.point.z;
              this.hit.normal.copy(r.normal);
              this.impact(i, 'object', r.collider);
              this.kill(i);
              continue;
            }
          }
        }
      }
      if (y <= S[o + 11]) {
        const sy = S[o + 11];
        // back to the surface along the step
        const f = y0 > y ? Math.max(0, Math.min(1, (y0 - sy) / (y0 - y))) : 1;
        S[o] = x0 + (x - x0) * f;
        S[o + 1] = sy;
        S[o + 2] = z0 + (z - z0) * f;
        const gy = skyGround(ctx, S[o], S[o + 2]);
        this.hit.normal.set(0, 1, 0);
        this.impact(i, sy > gy + 0.3 ? 'water' : 'land', -1);
        this.kill(i);
      }
    }
  }

  /** Report an impact of shell i (call BEFORE kill). */
  impact(i: number, what: ShellImpact['what'], collider: number): void {
    const S = this.S;
    const o = i * ST;
    const h = this.hit;
    h.kind = S[o + 7] as ShellKind;
    h.owner = S[o + 8];
    h.flags = S[o + 9];
    h.seq = S[o + 10];
    h.what = what;
    h.pos.set(S[o], S[o + 1], S[o + 2]);
    h.vel.set(S[o + 3], S[o + 4], S[o + 5]);
    h.collider = collider;
    if (what !== 'object') h.normal.set(0, 1, 0);
    this.onImpact?.(h);
  }

  /** Instance matrices from the live shells (once per frame). */
  render(): void {
    const m = this.mesh;
    if (!m) return;
    const S = this.S;
    const cam = this.ctx.engine.camera.position;
    const night = GLOBAL_UNIFORMS.uNight.value as number;
    let c = 0;
    for (let i = 0; i < this.n; i++) {
      const o = i * ST;
      const kind = S[o + 7];
      _p.set(S[o], S[o + 1], S[o + 2]);
      const dist = _p.distanceTo(cam);
      _d.set(S[o + 3], S[o + 4], S[o + 5]);
      const sp = _d.length();
      if (sp < 0.01) _d.set(0, 0, 1);
      else _d.multiplyScalar(1 / sp);
      let w = DN.streakW + dist * DN.streakWperM;
      let len = DN.streakLen;
      if (kind === SK.torp) {
        // its wake on the surface: a long white line
        _d.y = 0;
        _d.normalize();
        _p.y += 1.4;
        w = 1.6 + dist * 0.001;
        len = 70;
      } else if (kind === SK.star) {
        const burning = S[o + 6] > S[o + 13];
        w = burning ? 6 + dist * 0.004 : w;
        len = burning ? w : len;
      } else if (kind === SK.flak) {
        len = 14;
        w *= 0.6;
      } else if (kind === SK.sec) {
        len = 22;
        w *= 0.7;
      } else {
        // the main shells: a hotter, longer tracer after dark
        len *= 1 + night * 0.8;
      }
      _q.setFromUnitVectors(_z, _d);
      _s.set(w, w, len);
      _m.compose(_p, _q, _s);
      m.setMatrixAt(c, _m);
      _c.setHex(COLORS[kind] ?? 0xffffff);
      if (kind !== SK.torp && kind !== SK.star) _c.multiplyScalar(0.55 + 0.45 * night);
      m.setColorAt(c, _c);
      c++;
    }
    if (c === 0 && m.count === 0) return;
    m.count = c;
    m.instanceMatrix.needsUpdate = true;
    if (m.instanceColor) m.instanceColor.needsUpdate = true;
  }
}
