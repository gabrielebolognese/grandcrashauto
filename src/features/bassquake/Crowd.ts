import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { BQ } from './config';
import { CrowdRender, MODE, type CrowdLike } from './CrowdRender';
import { h01 } from './geo';
import { BARRIER_HALF, BARRIER_Z, CROWD_BACK, CROWD_FRONT, DECK_Z, DELAY_X, DELAY_Z, FOH_Z, type Site } from './Site';

/**
 * T8-N11 · the festival crowd: an SoA of people in the SITE frame (x lateral, z toward the stage), each with a home
 * spot (packed at the front, thinner behind). Home = dance (GPU-only: the beat bounces them). The CPU touches only
 * people that move: fleeing a car (the crowd parts perpendicular to its path), walking home, flying (GPU ballistic),
 * lying, surfing on the hands toward the stage, the wall of death. A 4 m grid (rebuilt at 10 Hz) finds who is near a
 * mover. Ragdolled people vanish and come back to their spot 25 s later (the field stays full).
 */

export const ST = { home: 0, flee: 1, ret: 2, fly: 3, lie: 4, surf: 5, pit: 6, gone: 7 } as const;
const PIT = { toLine: 0, hold: 1, charge: 2 } as const;

const GC = 4;
const GX0 = -140;
const GZ0 = -190;
const GN = Math.ceil(280 / GC);
const GM = Math.ceil(300 / GC);

const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _sp = new THREE.Vector3();

export class Crowd implements CrowdLike {
  readonly cap: number;
  top = 0;
  readonly x: Float32Array;
  readonly z: Float32Array;
  readonly y: Float32Array;
  readonly vx: Float32Array;
  readonly vz: Float32Array;
  readonly vy: Float32Array;
  readonly mode: Uint8Array;
  readonly yaw: Float32Array;
  readonly seed: Float32Array;
  readonly born: Float32Array;
  readonly urgent: Uint8Array;
  readonly hx: Float32Array;
  readonly hz: Float32Array;
  readonly hy: Float32Array;
  readonly st: Uint8Array;
  readonly sub: Uint8Array;
  readonly tm: Float32Array;
  private readonly head = new Int32Array(GN * GM);
  private readonly next: Int32Array;
  readonly R: CrowdRender;
  /** Feature clock (game time). */
  t = 0;
  private stepAcc = 0;
  private gridT = 0;
  /** C03 bodies left this second. */
  ragLeft = 0;
  private ragT = 0;
  ragdolls = 0;
  thrown = 0;
  // surfers
  private readonly surfIdx: Int32Array;
  // the wall of death
  pitOn = false;
  pitZ = 0;
  pitChargeAt = Infinity;
  pitHits = 0;
  private pitPhase = 0;
  /** People struck this frame (screams), the last struck site point. */
  struck = 0;
  readonly lastHit = new THREE.Vector3();

  constructor(private readonly ctx: GameContext, private readonly site: Site, cap: number) {
    this.cap = cap;
    this.x = new Float32Array(cap);
    this.z = new Float32Array(cap);
    this.y = new Float32Array(cap);
    this.vx = new Float32Array(cap);
    this.vz = new Float32Array(cap);
    this.vy = new Float32Array(cap);
    this.mode = new Uint8Array(cap);
    this.yaw = new Float32Array(cap);
    this.seed = new Float32Array(cap);
    this.born = new Float32Array(cap);
    this.urgent = new Uint8Array(cap);
    this.hx = new Float32Array(cap);
    this.hz = new Float32Array(cap);
    this.hy = new Float32Array(cap);
    this.st = new Uint8Array(cap);
    this.sub = new Uint8Array(cap);
    this.tm = new Float32Array(cap);
    this.next = new Int32Array(cap);
    this.surfIdx = new Int32Array(Math.max(1, BQ.surfers)).fill(-1);
    this.R = new CrowdRender(ctx, cap, site.root);
  }

  // ─────────────────────────────── populate ───────────────────────────────

  /** n people: home spots by a truncated exponential density from the barrier back, avoiding the FOH / delay towers. */
  fill(n: number): void {
    n = Math.min(this.cap, Math.max(0, n | 0));
    const S = this.site;
    const L = CROWD_FRONT - CROWD_BACK, D = 58;
    const eL = 1 - Math.exp(-L / D);
    let i = 0, tries = 0;
    while (i < n && tries < n * 4) {
      tries++;
      const r1 = h01(tries, 11), r2 = h01(tries, 23);
      const d = -D * Math.log(1 - r1 * eL);
      const z = CROWD_FRONT - d;
      const half = Math.min(112, BARRIER_HALF + 2 + d * 0.8);
      const x = (r2 * 2 - 1) * half;
      if (Math.abs(x) < 6 && Math.abs(z - FOH_Z) < 5) continue;
      if (Math.abs(Math.abs(x) - DELAY_X) < 3 && Math.abs(z - DELAY_Z) < 3) continue;
      this.hx[i] = x;
      this.hz[i] = z;
      this.hy[i] = S.ground(x, z);
      this.seed[i] = h01(i, 5);
      i++;
    }
    this.top = i;
    for (let k = 0; k < i; k++) this.home(k, this.t + 0.2 + (CROWD_FRONT - this.hz[k]) * 0.006 + h01(k, 9) * 0.6);
    for (let k = i; k < this.cap; k++) {
      this.mode[k] = MODE.hidden;
      this.st[k] = ST.gone;
      this.tm[k] = Infinity;
    }
    this.surfIdx.fill(-1);
    this.pitOn = false;
    this.pitChargeAt = Infinity;
    this.R.all(this, this.t);
  }

  private home(i: number, born?: number): void {
    this.x[i] = this.hx[i];
    this.z[i] = this.hz[i];
    this.y[i] = this.hy[i];
    this.vx[i] = 0;
    this.vz[i] = 0;
    this.vy[i] = 0;
    // facing the stage (−z of the yaw convention: yaw 0 faces +z = the stage), a little turned
    this.yaw[i] = (h01(i, 17) - 0.5) * 0.7 - (this.hx[i] / 160) * 0.5;
    this.st[i] = ST.home;
    this.mode[i] = MODE.dance;
    if (born !== undefined) this.born[i] = born;
    this.urgent[i] = 1;
  }

  // ─────────────────────────────── per frame ───────────────────────────────

  /** dt = game seconds. */
  update(dt: number): void {
    this.t += dt;
    this.struck = 0;
    this.ragT -= dt;
    if (this.ragT <= 0) {
      this.ragT = 1;
      this.ragLeft = this.ctx.quality.isMobile ? 4 : 10;
    }
    this.gridT -= dt;
    if (this.gridT <= 0) {
      this.gridT = 0.1;
      this.grid();
    }
    this.stepAcc += dt;
    while (this.stepAcc >= 0.1) {
      this.stepAcc -= 0.1;
      this.step(0.1);
    }
  }

  private grid(): void {
    const head = this.head, next = this.next;
    head.fill(-1);
    for (let i = 0; i < this.top; i++) {
      const s = this.st[i];
      if (s === ST.gone || s === ST.fly || s === ST.surf) continue;
      const gi = Math.floor((this.x[i] - GX0) / GC), gj = Math.floor((this.z[i] - GZ0) / GC);
      if (gi < 0 || gj < 0 || gi >= GN || gj >= GM) continue;
      const c = gj * GN + gi;
      next[i] = head[c];
      head[c] = i;
    }
  }

  /** People standing in the 4 m cell of a site point (capped at 8; the 10 Hz grid). */
  countAt(x: number, z: number): number {
    const gi = Math.floor((x - GX0) / GC), gj = Math.floor((z - GZ0) / GC);
    if (gi < 0 || gj < 0 || gi >= GN || gj >= GM) return 0;
    let n = 0;
    let i = this.head[gj * GN + gi];
    while (i >= 0 && n < 8) {
      n++;
      i = this.next[i];
    }
    return n;
  }

  private step(h: number): void {
    const t = this.t;
    const S = this.site;
    for (let i = 0; i < this.top; i++) {
      const s = this.st[i];
      if (s === ST.home) continue;
      switch (s) {
        case ST.flee: {
          this.x[i] += this.vx[i] * h;
          this.z[i] += this.vz[i] * h;
          this.vx[i] *= 0.9;
          this.vz[i] *= 0.9;
          if (t >= this.tm[i]) this.walkHome(i);
          break;
        }
        case ST.ret: {
          const dx = this.hx[i] - this.x[i], dz = this.hz[i] - this.z[i];
          const d = Math.sqrt(dx * dx + dz * dz);
          if (d < 0.6) {
            this.home(i);
            break;
          }
          const sp = 1.5 + this.seed[i];
          this.x[i] += (dx / d) * Math.min(d, sp * h);
          this.z[i] += (dz / d) * Math.min(d, sp * h);
          this.y[i] = S.ground(this.x[i], this.z[i]);
          if (t >= this.tm[i]) {
            this.vx[i] = (dx / d) * sp;
            this.vz[i] = (dz / d) * sp;
            this.tm[i] = t + 1;
            this.urgent[i] = 1;
          }
          break;
        }
        case ST.fly: {
          if (t >= this.tm[i]) {
            // landed where the GPU arc put them
            const T = Math.max(0.3, Math.min(4, (2 * this.vy[i]) / 9.8));
            this.x[i] += this.vx[i] * T;
            this.z[i] += this.vz[i] * T;
            this.lie(i, 2.5 + h01(i, (t * 10) | 0) * 3);
          }
          break;
        }
        case ST.lie: {
          if (t >= this.tm[i]) this.walkHome(i);
          break;
        }
        case ST.gone: {
          if (t >= this.tm[i]) this.home(i, t);
          break;
        }
        case ST.surf:
          this.surfStep(i, h);
          break;
        case ST.pit:
          this.pitStep(i, h);
          break;
      }
    }
    this.surfers();
  }

  private walkHome(i: number): void {
    this.st[i] = ST.ret;
    this.mode[i] = MODE.run;
    const dx = this.hx[i] - this.x[i], dz = this.hz[i] - this.z[i];
    const d = Math.sqrt(dx * dx + dz * dz) || 1;
    const sp = 1.5 + this.seed[i];
    this.vx[i] = (dx / d) * sp;
    this.vz[i] = (dz / d) * sp;
    this.y[i] = this.site.ground(this.x[i], this.z[i]);
    this.tm[i] = this.t + 1;
    this.urgent[i] = 1;
  }

  private lie(i: number, s: number): void {
    this.st[i] = ST.lie;
    this.mode[i] = MODE.lie;
    this.vx[i] = 0;
    this.vz[i] = 0;
    this.vy[i] = 0;
    this.y[i] = this.site.ground(this.x[i], this.z[i]);
    this.tm[i] = this.t + s;
    this.urgent[i] = 1;
  }

  /** A GPU fly arc from where they stand (site-frame velocity). */
  fly(i: number, vx: number, vy: number, vz: number): void {
    this.st[i] = ST.fly;
    this.mode[i] = MODE.fly;
    this.vx[i] = vx;
    this.vz[i] = vz;
    this.vy[i] = vy;
    // airtime to the ground (flat): y0 + vy t − 4.9 t² = y0
    const T = Math.max(0.3, Math.min(4, (2 * vy) / 9.8));
    this.tm[i] = this.t + T;
    // the GPU extrapolates from this anchor (x, y, z stay the take-off point); the CPU lands them at tm
    this.urgent[i] = 1;
    this.thrown++;
  }

  /** C03 ragdoll for person i (site velocity); false = no body free. */
  ragdoll(i: number, vx: number, vy: number, vz: number, source: 'car' | 'blast' | 'other'): boolean {
    const R = this.ctx.ragdolls;
    if (!R || this.ragLeft <= 0) return false;
    const S = this.site;
    S.toWorld(this.x[i], this.y[i], this.z[i], _sp);
    S.dirToWorld(vx, vz, _v, vy);
    let id = -1;
    try {
      id = R.launch({
        seed: (this.seed[i] * 1e6) | 0,
        from: { x: _sp.x, y: _sp.y, z: _sp.z, yaw: this.yaw[i] + S.yaw, clip: 'dance', t: this.seed[i] },
        velocity: _v,
        spin: _w.set((Math.random() - 0.5) * 9, (Math.random() - 0.5) * 4, (Math.random() - 0.5) * 9),
        source,
      });
    } catch {
      id = -1;
    }
    if (id < 0) return false;
    this.ragLeft--;
    this.ragdolls++;
    this.st[i] = ST.gone;
    this.mode[i] = MODE.hidden;
    this.tm[i] = this.t + 25 + h01(i, 3) * 10;
    this.urgent[i] = 1;
    return true;
  }

  // ─────────────────────────────── the crowd parts ───────────────────────────────

  /**
   * A mover sweeping s → p (site frame) with velocity v (site), body radius r: inside r = struck (ragdoll / arc), out
   * to r + partR + speed × 0.25 = they run aside, perpendicular to the path.
   */
  sweep(sx: number, sz: number, px: number, py: number, pz: number, vx: number, vz: number, r: number, hard = true): number {
    const speed = Math.sqrt(vx * vx + vz * vz);
    if (speed < BQ.partSpeed) return 0;
    const R = r + BQ.partR + Math.min(10, speed * 0.25);
    const i0 = Math.max(0, Math.floor((Math.min(sx, px) - R - GX0) / GC)), i1 = Math.min(GN - 1, Math.floor((Math.max(sx, px) + R - GX0) / GC));
    const j0 = Math.max(0, Math.floor((Math.min(sz, pz) - R - GZ0) / GC)), j1 = Math.min(GM - 1, Math.floor((Math.max(sz, pz) + R - GZ0) / GC));
    if (i1 < i0 || j1 < j0 || (i1 - i0 + 1) * (j1 - j0 + 1) > 900) return 0;
    const ex = px - sx, ez = pz - sz;
    const el2 = ex * ex + ez * ez;
    const ux = vx / speed, uz = vz / speed;
    let hits = 0;
    for (let j = j0; j <= j1; j++) {
      for (let ii = i0; ii <= i1; ii++) {
        let i = this.head[j * GN + ii];
        while (i >= 0) {
          const nx0 = this.next[i];
          const s = this.st[i];
          if (s === ST.home || s === ST.ret || s === ST.flee || s === ST.pit || s === ST.lie) {
            const ax = this.x[i] - sx, az = this.z[i] - sz;
            let k = el2 > 1e-6 ? (ax * ex + az * ez) / el2 : 0;
            if (k < 0) k = 0;
            else if (k > 1) k = 1;
            const qx = this.x[i] - (sx + ex * k), qz = this.z[i] - (sz + ez * k);
            const d = Math.sqrt(qx * qx + qz * qz);
            const dy = this.y[i] - py;
            if (d < R && dy > -4 && dy < 4) {
              // side of the path: perpendicular away
              const side = qx * uz - qz * ux >= 0 ? 1 : -1;
              const nx = uz * side, nz = -ux * side;
              if (d < r && hard) {
                hits++;
                const up = 3 + Math.random() * 5 + speed * 0.12;
                const fx = vx * (0.6 + 0.4 * Math.random()) + nx * 3, fz = vz * (0.6 + 0.4 * Math.random()) + nz * 3;
                if (!(Math.random() < 0.6 && this.ragdoll(i, fx, up, fz, 'car'))) this.fly(i, nx * speed * 0.4 + vx * 0.5, up * 0.8, nz * speed * 0.4 + vz * 0.5);
                this.lastHit.set(this.x[i], this.y[i], this.z[i]);
              } else if (s !== ST.lie) {
                const run = 4 + Math.random() * 2.5 + (R - d) * 0.3;
                this.st[i] = ST.flee;
                this.mode[i] = MODE.run;
                this.vx[i] = nx * run + ux * 0.8;
                this.vz[i] = nz * run + uz * 0.8;
                this.tm[i] = this.t + 0.9 + Math.random() * 0.8;
                this.urgent[i] = 1;
              }
            }
          }
          i = nx0;
        }
      }
    }
    this.struck += hits;
    return hits;
  }

  /**
   * A radial push at a site point (the drop pulse, a blast, a falling tower): within R people go up as arcs (the
   * nearest few as C03 bodies), dv = up speed at the centre; knock-only = they run from it.
   */
  radial(cx: number, cz: number, R: number, dv: number, ragdolls: number, scatterOnly = false): number {
    if (!(R > 0)) return 0;
    const R2 = R * R;
    let n = 0, rag = ragdolls;
    for (let i = 0; i < this.top; i++) {
      const s = this.st[i];
      if (s === ST.gone || s === ST.fly || s === ST.surf) continue;
      const dx = this.x[i] - cx, dz = this.z[i] - cz;
      if (dx > R || dx < -R || dz > R || dz < -R) continue;
      const d2 = dx * dx + dz * dz;
      if (d2 > R2) continue;
      const d = Math.sqrt(d2) || 1;
      const k = 1 - d / R;
      const ux = dx / d, uz = dz / d;
      if (scatterOnly || dv * k < 2.5) {
        if (s === ST.lie) continue;
        const run = 3.5 + 3 * k + Math.random();
        this.st[i] = ST.flee;
        this.mode[i] = MODE.run;
        this.vx[i] = ux * run;
        this.vz[i] = uz * run;
        this.tm[i] = this.t + 1.2 + Math.random() * 1.5 + k * 2;
        this.urgent[i] = 1;
        continue;
      }
      const up = dv * k * (0.7 + 0.5 * Math.random());
      const out = dv * k * 0.6;
      n++;
      if (rag > 0 && k > 0.4 && this.ragdoll(i, ux * out, up, uz * out, 'blast')) rag--;
      else this.fly(i, ux * out, up, uz * out);
    }
    return n;
  }

  // ─────────────────────────────── surfers ───────────────────────────────

  private surfers(): void {
    const want = Math.min(this.surfIdx.length, BQ.surfers);
    for (let k = 0; k < want; k++) {
      const i = this.surfIdx[k];
      if (i >= 0 && this.st[i] === ST.surf) continue;
      this.surfIdx[k] = -1;
      // a new one starts somewhere in the middle of the crowd (not every step: 3 %)
      if (Math.random() > 0.03 || this.top < 50) continue;
      for (let tries = 0; tries < 12; tries++) {
        const j = (Math.random() * this.top) | 0;
        if (this.st[j] !== ST.home || this.hz[j] > 40 || this.hz[j] < -60) continue;
        this.surfIdx[k] = j;
        this.st[j] = ST.surf;
        this.mode[j] = MODE.surf;
        this.y[j] = this.hy[j] + 1.95;
        this.vx[j] = (Math.random() - 0.5) * 0.6;
        this.vz[j] = 1.1 + Math.random() * 0.6;
        this.yaw[j] = Math.PI * 0.5 * (Math.random() < 0.5 ? 1 : -1);
        this.tm[j] = this.t + 1;
        this.urgent[j] = 1;
        break;
      }
    }
  }

  private surfStep(i: number, h: number): void {
    this.x[i] += this.vx[i] * h;
    this.z[i] += this.vz[i] * h;
    this.y[i] = this.site.ground(this.x[i], this.z[i]) + 1.95;
    if (this.t >= this.tm[i]) {
      this.tm[i] = this.t + 0.8;
      this.vx[i] = this.vx[i] * 0.5 + (Math.random() - 0.5) * 0.9;
      this.urgent[i] = 1;
    }
    if (this.z[i] >= CROWD_FRONT - 1) {
      // over the barrier, into the pit (security catches them… mostly)
      this.st[i] = ST.fly;
      this.mode[i] = MODE.fly;
      this.vx[i] = 0;
      this.vz[i] = (BARRIER_Z + 3 - this.z[i]) / 0.9;
      this.vy[i] = 4.4;
      this.tm[i] = this.t + 0.9;
      this.urgent[i] = 1;
    }
  }

  /** Drop one surfer as a C03 body (the drop at volume 10+, a car under them). */
  throwSurfer(): boolean {
    for (let k = 0; k < this.surfIdx.length; k++) {
      const i = this.surfIdx[k];
      if (i < 0 || this.st[i] !== ST.surf) continue;
      this.surfIdx[k] = -1;
      if (this.ragdoll(i, (Math.random() - 0.5) * 4, 7, 3, 'other')) return true;
      this.fly(i, 0, 5, 2);
      return true;
    }
    return false;
  }

  // ─────────────────────────────── the wall of death ───────────────────────────────

  /** Open the pit centred at site z (two lines at ±pitLen/2), charge at chargeAt (feature time). */
  openPit(zc: number, chargeAt: number): number {
    const half = BQ.pitLen / 2, hw = BQ.pitWide / 2;
    let n = 0;
    this.pitZ = zc;
    this.pitChargeAt = chargeAt;
    this.pitPhase = 0;
    this.pitHits = 0;
    for (let i = 0; i < this.top; i++) {
      if (this.st[i] !== ST.home) continue;
      if (Math.abs(this.hx[i]) > half || Math.abs(this.hz[i] - zc) > hw) continue;
      this.st[i] = ST.pit;
      this.sub[i] = PIT.toLine;
      const side = this.hx[i] >= 0 ? 1 : -1;
      const tx = side * (half + Math.random() * 3), tz = this.hz[i];
      const dx = tx - this.x[i], dz = tz - this.z[i];
      const d = Math.sqrt(dx * dx + dz * dz) || 1;
      const sp = 3.2 + Math.random();
      this.vx[i] = (dx / d) * sp;
      this.vz[i] = (dz / d) * sp;
      this.tm[i] = this.t + d / sp;
      this.mode[i] = MODE.run;
      this.urgent[i] = 1;
      n++;
    }
    this.pitOn = n > 0;
    return n;
  }

  private pitStep(i: number, h: number): void {
    const sub = this.sub[i];
    if (sub === PIT.toLine) {
      this.x[i] += this.vx[i] * h;
      this.z[i] += this.vz[i] * h;
      if (this.t >= this.tm[i]) {
        this.sub[i] = PIT.hold;
        this.mode[i] = MODE.hold;
        this.vx[i] = 0;
        this.vz[i] = 0;
        // face the other wall
        this.yaw[i] = this.x[i] > 0 ? -Math.PI / 2 : Math.PI / 2;
        this.y[i] = this.site.ground(this.x[i], this.z[i]);
        this.urgent[i] = 1;
      }
      if (this.t >= this.pitChargeAt) this.charge(i);
    } else if (sub === PIT.hold) {
      if (this.t >= this.pitChargeAt) this.charge(i);
    } else {
      this.x[i] += this.vx[i] * h;
      this.z[i] += this.vz[i] * h;
      // the collision line at x = 0
      if (Math.abs(this.x[i]) < 1.6 + Math.random() * 1.5) {
        this.pitHits++;
        if (this.pitHits % 9 === 0 && this.ragdoll(i, -this.vx[i] * 0.4, 3 + Math.random() * 2, (Math.random() - 0.5) * 3, 'other')) return;
        this.st[i] = ST.lie;
        this.mode[i] = MODE.tumble;
        this.vx[i] = 0;
        this.vz[i] = 0;
        this.tm[i] = this.t + 2 + Math.random() * 3;
        this.urgent[i] = 1;
      }
    }
  }

  private charge(i: number): void {
    this.sub[i] = PIT.charge;
    this.mode[i] = MODE.charge;
    const sp = BQ.pitSpeed * (0.85 + Math.random() * 0.3);
    this.vx[i] = this.x[i] > 0 ? -sp : sp;
    this.vz[i] = (Math.random() - 0.5) * 0.8;
    this.urgent[i] = 1;
  }

  /** Pit people still lined up (they charge at pitChargeAt). */
  pitAlive(): boolean {
    if (!this.pitOn) return false;
    for (let i = 0; i < this.top; i++) if (this.st[i] === ST.pit) return true;
    this.pitOn = false;
    return false;
  }

  /** Everyone at the front within `reach` of the stage line (site z ≥ DECK_Z − reach) bounces hard (GPU) — the CPU does throws. */
  frontRows(reach: number, dv: number, ragdolls: number): number {
    let n = 0, rag = ragdolls;
    const zMin = DECK_Z - reach;
    for (let i = 0; i < this.top; i++) {
      if (this.st[i] !== ST.home || this.z[i] < zMin) continue;
      const k = (this.z[i] - zMin) / reach;
      if (Math.random() > 0.25 + 0.6 * k) continue;
      const up = dv * (0.4 + 0.7 * k) * (0.7 + Math.random() * 0.5);
      const back = -dv * 0.5 * k;
      n++;
      if (rag > 0 && k > 0.7 && this.ragdoll(i, (Math.random() - 0.5) * 2, up, back, 'blast')) rag--;
      else this.fly(i, (Math.random() - 0.5) * 2, up, back);
    }
    return n;
  }

  stats(): { people: number; dancing: number; fleeing: number; flying: number; lying: number; surfing: number; pit: number; gone: number } {
    let d = 0, f = 0, fl = 0, l = 0, s = 0, p = 0, g = 0;
    for (let i = 0; i < this.top; i++) {
      const st = this.st[i];
      if (st === ST.home) d++;
      else if (st === ST.flee || st === ST.ret) f++;
      else if (st === ST.fly) fl++;
      else if (st === ST.lie) l++;
      else if (st === ST.surf) s++;
      else if (st === ST.pit) p++;
      else g++;
    }
    return { people: this.top - g, dancing: d, fleeing: f, flying: fl, lying: l, surfing: s, pit: p, gone: g };
  }

  clear(): void {
    this.top = 0;
    this.pitOn = false;
    this.surfIdx.fill(-1);
  }

  dispose(): void {
    this.R.dispose();
  }
}
