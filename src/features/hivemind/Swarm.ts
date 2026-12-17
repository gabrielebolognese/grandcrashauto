import * as THREE from 'three';
import { HCFG } from './config';
import { hash01 } from './Formations';
import type { HiveTarget } from './Targets';

/**
 * T7-N03 · one Hive's flock: struct-of-arrays (Float32Array pos / vel / offsets / seeds, Uint8 state / group, Int16
 * target), stepped at 60 Hz in one loop. Boids (separation, alignment) on a uniform grid hash rebuilt every step
 * without allocation (shared head / next tables), goal steering per state. No physics bodies: dives check the world
 * with short rays through the Hive (staggered: every drone every 2nd step). Positions LOCAL; shift() on originShift.
 */

// drone states
export const DOCK = 0;
export const FLY = 1;
export const STAGE = 2;
export const DIVE = 3;
export const FORM = 4;
export const LIFT = 5;
export const INTER = 6;
export const FALL = 7;
export const SPENT = 8;
export const HOME = 9;
export const DUEL = 10;
export const LIFTGO = 11;

export type HiveMode = 'attack' | 'escort' | 'lift' | 'show';
export const MODES: readonly HiveMode[] = ['attack', 'escort', 'lift', 'show'];

/** What the flock needs from the world (the Hive implements it). Vectors are LOCAL and live. */
export interface SwarmWorld {
  readonly now: number;
  readonly frame: number;
  /** The case the drones leave from / dock into, its velocity, the host's horizontal forward (unit). */
  readonly casePos: THREE.Vector3;
  readonly hostVel: THREE.Vector3;
  readonly fwdX: number;
  readonly fwdZ: number;
  ground(x: number, z: number): number;
  /** A short ray for drone i: the hit distance (−1 = none); the collider handle goes to `rayCollider`. */
  ray(sw: Swarm, ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, len: number): number;
  readonly rayCollider: number;
  /** Drone i went off at x, y, z (collider −1 = in the air / ground). */
  detonate(sw: Swarm, i: number, x: number, y: number, z: number, collider: number, target: HiveTarget | null): void;
  /** A drone was knocked out (spark + it falls). */
  spark(x: number, y: number, z: number, team: number): void;
  /** Escort intercepts: live projectile slot s → position / velocity into out (false = gone). */
  interPos(s: number, out: THREE.Vector3, vel: THREE.Vector3): boolean;
  interDone(s: number, x: number, y: number, z: number): void;
  /** Aim point of drone i on a plane target's part (world). */
  partPoint(t: HiveTarget, part: number, out: THREE.Vector3): THREE.Vector3;
}

// shared grid tables (one swarm steps at a time)
const HASH = 4096;
const CELL = 3;
const head = new Int32Array(HASH);
let next = new Int32Array(1024);

const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _pv = new THREE.Vector3();

function cellKey(ix: number, iy: number, iz: number): number {
  return (Math.imul(ix, 73856093) ^ Math.imul(iy, 19349663) ^ Math.imul(iz, 83492791)) & (HASH - 1);
}

export class Swarm {
  readonly n: number;
  readonly px: Float32Array; readonly py: Float32Array; readonly pz: Float32Array;
  readonly vx: Float32Array; readonly vy: Float32Array; readonly vz: Float32Array;
  readonly ox: Float32Array; readonly oy: Float32Array; readonly oz: Float32Array;
  readonly st: Uint8Array;
  readonly grp: Uint8Array;
  readonly tg: Int16Array;
  readonly tm: Float32Array;
  readonly gy: Float32Array;
  /** 4 seeds per drone 0..1. */
  readonly sd: Float32Array;
  /** Formation slot per drone. */
  readonly slot: Int16Array;
  /** Formation points (3 × n), show frame. */
  readonly form: Float32Array;

  mode: HiveMode = 'attack';
  /** 0 = player, 1 = enemy. */
  readonly team: number;
  /** Out of the case (launching / flying) vs packed away. */
  out = false;
  recalling = false;
  /** Per group: anchor (LOCAL) + its velocity, held = hovers where it was left (split). */
  readonly anchor = [new THREE.Vector3(), new THREE.Vector3()];
  readonly anchorVel = [new THREE.Vector3(), new THREE.Vector3()];
  readonly held = [false, false];
  split = false;
  active = 0;
  /** Targets this swarm attacks (shared records). */
  targets: HiveTarget[] = [];
  /** Show frame: centre, right, up, toward the viewer; spin (rad) + rate; shape label. */
  readonly showC = new THREE.Vector3();
  readonly showR = new THREE.Vector3(1, 0, 0);
  readonly showU = new THREE.Vector3(0, 1, 0);
  readonly showF = new THREE.Vector3(0, 0, 1);
  showSpin = 0;
  showSpinRate = 0;
  /** 0 = spin in the picture plane (galaxy, ring), 1 = about the vertical (the globe). */
  showSpinAxis = 0;
  showLabel = '';
  formReady = false;
  /** Lift: the carried thing's position / velocity (the Hive writes them each step). */
  readonly liftPos = new THREE.Vector3();
  readonly liftVel = new THREE.Vector3();
  /** The rival flock (swarm vs swarm). */
  foe: Swarm | null = null;
  /** Hostile: home point it hunts around when nothing else (LOCAL). */
  hunting = false;
  /** Live counters (recomputed every step). */
  live = 0;
  docked = 0;
  spent = 0;
  diving = 0;
  attached = 0;
  /** Permanently lost drones (hostile hives don't come back). */
  dead = 0;
  /** Mean speed and centroid of the drones in the air. */
  meanSpeed = 0;
  readonly centroid = new THREE.Vector3();
  /** Drones launched per step while out (0 = everything at once). */
  private launchBudget = 0;
  /** Hostile hives never respawn spent drones. */
  readonly respawn: boolean;

  constructor(n: number, team: number, respawn: boolean, seed: number) {
    this.n = n;
    this.team = team;
    this.respawn = respawn;
    const f = (k = 1) => new Float32Array(n * k);
    this.px = f(); this.py = f(); this.pz = f();
    this.vx = f(); this.vy = f(); this.vz = f();
    this.ox = f(); this.oy = f(); this.oz = f();
    this.tm = f();
    this.gy = f();
    this.sd = f(4);
    this.form = f(3);
    this.st = new Uint8Array(n);
    this.grp = new Uint8Array(n);
    this.tg = new Int16Array(n).fill(-1);
    this.slot = new Int16Array(n);
    for (let i = 0; i < n; i++) {
      for (let k = 0; k < 4; k++) this.sd[i * 4 + k] = hash01(i + seed * 7919, k + 1);
      this.slot[i] = i;
    }
    if (next.length < n) next = new Int32Array(Math.max(n, next.length * 2));
  }

  /** Drones of the active group that take orders (all when not split). */
  inActive(i: number): boolean {
    return !this.split || this.grp[i] === this.active;
  }

  flying(i: number): boolean {
    const s = this.st[i];
    return s !== DOCK && s !== SPENT && s !== FALL;
  }

  /** Free for a new order: in the air and not busy with a dive / lift / intercept. */
  free(i: number): boolean {
    const s = this.st[i];
    return s === FLY || s === FORM || s === HOME || s === DUEL;
  }

  // ───────────────────────────── orders ─────────────────────────────
  release(w: SwarmWorld): void {
    this.out = true;
    this.recalling = false;
    this.launchBudget = 0;
    for (let g = 0; g < 2; g++) {
      if (!this.held[g]) {
        this.anchor[g].copy(w.casePos);
        this.anchor[g].y += HCFG.flockUp;
      }
    }
  }

  recall(): void {
    this.recalling = true;
    this.split = false;
    this.held[0] = this.held[1] = false;
    this.active = 0;
    for (let i = 0; i < this.n; i++) {
      this.grp[i] = 0;
      const s = this.st[i];
      if (s === FLY || s === FORM || s === STAGE || s === DIVE || s === DUEL || s === LIFTGO || s === LIFT || s === INTER) {
        this.st[i] = HOME;
        this.tg[i] = -1;
      }
    }
  }

  /** Put every drone back in the case now (Reset / teleports far away). */
  dockAll(): void {
    this.out = false;
    this.recalling = false;
    for (let i = 0; i < this.n; i++) {
      if (this.st[i] !== SPENT || this.respawn) this.st[i] = DOCK;
      this.tg[i] = -1;
    }
    if (this.respawn) this.dead = 0;
  }

  /** Split: odd drones become group 1, holding where the flock is; second call swaps the held group. */
  toggleSplit(): string {
    if (!this.split) {
      this.split = true;
      for (let i = 0; i < this.n; i++) this.grp[i] = i & 1;
      this.anchor[1].copy(this.centroid);
      this.anchorVel[1].set(0, 0, 0);
      this.held[1] = true;
      this.held[0] = false;
      this.active = 0;
      return 'split: half the flock holds here, you lead the other half (again = swap, recall = merge)';
    }
    const was = this.active;
    this.active = 1 - was;
    this.held[this.active] = false;
    this.held[was] = true;
    this.anchor[was].copy(this.groupCentroid(was, _a));
    this.anchorVel[was].set(0, 0, 0);
    return `you lead group ${this.active === 0 ? 'A' : 'B'} now; group ${was === 0 ? 'A' : 'B'} holds`;
  }

  groupCentroid(g: number, out: THREE.Vector3): THREE.Vector3 {
    let n = 0;
    out.set(0, 0, 0);
    for (let i = 0; i < this.n; i++) {
      if (this.grp[i] !== g || !this.flying(i)) continue;
      out.x += this.px[i];
      out.y += this.py[i];
      out.z += this.pz[i];
      n++;
    }
    if (n) out.multiplyScalar(1 / n);
    else out.copy(this.centroid);
    return out;
  }

  /**
   * Divide the active group across `targets` by their `want` (scaled down when the flock is short). Drones stage
   * (orbit) then dive in a front: buildings top → bottom over HCFG.frontS, everything else over spreadS.
   * all = every free drone joins (finales). Returns the drones sent.
   */
  attack(targets: HiveTarget[], w: SwarmWorld, all = false): number {
    this.targets = targets;
    let want = 0;
    for (const t of targets) if (t.used && !t.dead && t.want > 0) want += t.want;
    if (!want) return 0;
    let avail = 0;
    for (let i = 0; i < this.n; i++) if (this.inActive(i) && (this.free(i) || this.st[i] === STAGE)) avail++;
    if (!avail) return 0;
    const k = all ? avail / want : Math.min(1, avail / want);
    let i = 0;
    let sent = 0;
    for (let ti = 0; ti < targets.length; ti++) {
      const t = targets[ti];
      if (!t.used || t.dead || t.want <= 0) continue;
      const cnt = Math.max(1, Math.round(t.want * k));
      t.assigned = 0;
      t.t = 0;
      let r = 0;
      while (r < cnt && i < this.n) {
        if (!(this.inActive(i) && (this.free(i) || this.st[i] === STAGE))) {
          i++;
          continue;
        }
        this.assign(i, ti, t, r, cnt, w);
        r++;
        sent++;
        i++;
      }
      t.assigned = r;
    }
    return sent;
  }

  private assign(i: number, ti: number, t: HiveTarget, r: number, cnt: number, w: SwarmWorld): void {
    const s0 = this.sd[i * 4], s1 = this.sd[i * 4 + 1], s2 = this.sd[i * 4 + 2];
    this.st[i] = STAGE;
    this.tg[i] = ti;
    const u = cnt > 1 ? r / (cnt - 1) : 0;
    const front = t.face ? HCFG.frontS : HCFG.spreadS;
    this.tm[i] = HCFG.stageS * (0.4 + 0.8 * s0) + u * front;
    if (t.face) {
      this.ox[i] = (s1 - 0.5) * 2 * t.halfW * 0.85;
      this.oy[i] = t.top - 1.5 - u * (t.top - t.bottom) * 0.92;
      this.oz[i] = 0;
    } else if (t.skyId >= 0 && t.parts.length) {
      // engines first: the first half of the drones go for the engines, then the wings, then the rest
      const np = t.parts.length;
      const ne = Math.min(np, Math.max(1, t.engines));
      this.oz[i] = r < cnt * 0.55 ? r % ne : r % np;
      this.ox[i] = (s1 - 0.5) * 2;
      this.oy[i] = (s2 - 0.5) * 2;
    } else {
      const rr = t.kind === 'person' ? 0.2 : t.radius * 0.55;
      this.ox[i] = (s1 - 0.5) * 2 * rr;
      this.oy[i] = (s2 - 0.3) * rr * 0.8;
      this.oz[i] = (s0 - 0.5) * 2 * rr;
    }
    void w;
  }

  /** Every free drone of the active group duels the foe flock. */
  war(): number {
    if (!this.foe) return 0;
    let n = 0;
    for (let i = 0; i < this.n; i++) {
      if (!this.inActive(i) || !this.free(i)) continue;
      this.st[i] = DUEL;
      this.tg[i] = -1;
      n++;
    }
    return n;
  }

  /** Lift: `count` free drones of the active group fly to clamp points around the carried thing. */
  liftAssign(count: number, radius: number): number {
    let n = 0;
    for (let i = 0; i < this.n && n < count; i++) {
      if (!this.inActive(i) || !this.free(i)) continue;
      this.st[i] = LIFTGO;
      const a = this.sd[i * 4] * Math.PI * 2;
      const e = 0.25 + this.sd[i * 4 + 1] * 1.1;
      const r = radius + 0.3;
      this.ox[i] = Math.cos(a) * Math.cos(e) * r;
      this.oy[i] = Math.sin(e) * r;
      this.oz[i] = Math.sin(a) * Math.cos(e) * r;
      n++;
    }
    return n;
  }

  liftRelease(): void {
    for (let i = 0; i < this.n; i++) if (this.st[i] === LIFT || this.st[i] === LIFTGO) this.st[i] = FLY;
  }

  /** Escort: send up to k free drones at intercept slot s. */
  intercept(s: number, k: number): number {
    let n = 0;
    let best = -1;
    for (let i = 0; i < this.n && n < k; i++) {
      if (!this.inActive(i) || this.st[i] !== FLY) continue;
      this.st[i] = INTER;
      this.tg[i] = s;
      best = i;
      n++;
    }
    void best;
    return n;
  }

  /** A shot / blast knocked drone i out: it falls. */
  knock(i: number, w: SwarmWorld): void {
    if (!this.flying(i)) return;
    this.st[i] = FALL;
    this.vx[i] *= 0.3;
    this.vz[i] *= 0.3;
    this.vy[i] = 2;
    w.spark(this.px[i], this.py[i], this.pz[i], this.team);
  }

  /** Assign formation slots by angle (morph without crossings): drones sorted by their angle around the show
   * centre, slots by theirs. Points must be in `form` already. */
  assignSlots(casePos: THREE.Vector3): void {
    const n = this.n;
    const di = SORT_A.subarray(0, n);
    const pi = SORT_B.subarray(0, n);
    for (let i = 0; i < n; i++) {
      let x: number, y: number, z: number;
      if (this.flying(i)) {
        x = this.px[i]; y = this.py[i]; z = this.pz[i];
      } else {
        x = casePos.x; y = casePos.y; z = casePos.z;
      }
      const dx = x - this.showC.x, dy = y - this.showC.y, dz = z - this.showC.z;
      const rx = dx * this.showR.x + dy * this.showR.y + dz * this.showR.z;
      const ry = dx * this.showU.x + dy * this.showU.y + dz * this.showU.z;
      KEY_A[i] = Math.atan2(ry, rx) + (this.flying(i) ? 0 : i * 1e-4);
      KEY_B[i] = Math.atan2(this.form[i * 3 + 1], this.form[i * 3]);
      di[i] = i;
      pi[i] = i;
    }
    di.sort(byKeyA);
    pi.sort(byKeyB);
    for (let k = 0; k < n; k++) this.slot[di[k]] = pi[k];
    this.formReady = true;
  }

  shift(dx: number, dz: number): void {
    for (let i = 0; i < this.n; i++) {
      this.px[i] -= dx;
      this.pz[i] -= dz;
    }
    for (let g = 0; g < 2; g++) {
      this.anchor[g].x -= dx;
      this.anchor[g].z -= dz;
    }
    this.showC.x -= dx;
    this.showC.z -= dz;
    this.liftPos.x -= dx;
    this.liftPos.z -= dz;
    this.centroid.x -= dx;
    this.centroid.z -= dz;
  }

  // ───────────────────────────── the step ─────────────────────────────
  step(dt: number, w: SwarmWorld): void {
    const n = this.n;
    const { px, py, pz, vx, vy, vz, st, sd } = this;
    const t = w.now;
    // grid of the drones that separate
    head.fill(-1);
    for (let i = 0; i < n; i++) {
      const s = st[i];
      if (s !== FLY && s !== FORM && s !== STAGE && s !== HOME && s !== DUEL && s !== LIFTGO) continue;
      const k = cellKey(Math.floor(px[i] / CELL), Math.floor(py[i] / CELL), Math.floor(pz[i] / CELL));
      next[i] = head[k];
      head[k] = i;
    }
    // anchors
    const cp = w.casePos;
    for (let g = 0; g < 2; g++) {
      if (this.held[g]) continue;
      const A = this.anchor[g];
      const back = this.mode === 'escort' ? 0 : HCFG.flockBack;
      const up = this.mode === 'escort' ? 4 : HCFG.flockUp;
      _a.set(cp.x - w.fwdX * back, cp.y + up, cp.z - w.fwdZ * back);
      const k = 1 - Math.exp(-dt * 2.5);
      A.lerp(_a, k);
      this.anchorVel[g].copy(w.hostVel);
    }
    const R = HCFG.blobPerSqrt * Math.sqrt(Math.max(30, this.live));
    const maxS = HCFG.maxSpeed;
    const sepD = HCFG.sepDist;
    const sep2 = sepD * sepD;
    const launchMax = HCFG.launchPerStep;
    let launched = 0;
    let live = 0, docked = 0, spent = 0, diving = 0, attached = 0;
    let sx = 0, sy = 0, sz = 0, spd = 0;
    const frame = w.frame;
    for (let i = 0; i < n; i++) {
      let s = st[i];
      if (s === DOCK) {
        docked++;
        if (this.out && !this.recalling && launched < launchMax) {
          // leave the case: a fan of drones thrown up and out
          launched++;
          const a = sd[i * 4] * Math.PI * 2;
          const k = HCFG.launchKick;
          px[i] = cp.x + Math.cos(a) * 0.6;
          py[i] = cp.y + 0.8;
          pz[i] = cp.z + Math.sin(a) * 0.6;
          vx[i] = w.hostVel.x + Math.cos(a) * k * (0.3 + sd[i * 4 + 1] * 0.5);
          vy[i] = w.hostVel.y + k * (0.7 + sd[i * 4 + 2] * 0.6);
          vz[i] = w.hostVel.z + Math.sin(a) * k * (0.3 + sd[i * 4 + 1] * 0.5);
          this.gy[i] = w.ground(px[i], pz[i]);
          st[i] = this.mode === 'show' ? FORM : FLY;
          if (this.split) this.grp[i] = this.active;
          docked--;
          s = st[i];
        } else continue;
      }
      if (s === SPENT) {
        spent++;
        if (!this.respawn) continue;
        this.tm[i] -= dt;
        if (this.tm[i] <= 0) st[i] = DOCK;
        continue;
      }
      // cached ground under the drone (staggered)
      if (((i + frame) & 15) === 0) this.gy[i] = w.ground(px[i], pz[i]);
      const gy = this.gy[i];
      if (s === FALL) {
        vy[i] -= 9.81 * dt;
        const d = 1 - 0.4 * dt;
        vx[i] *= d;
        vz[i] *= d;
        px[i] += vx[i] * dt;
        py[i] += vy[i] * dt;
        pz[i] += vz[i] * dt;
        if (py[i] < gy + 0.1) {
          w.spark(px[i], gy + 0.1, pz[i], this.team);
          st[i] = SPENT;
          this.tm[i] = HCFG.respawnS;
          if (!this.respawn) this.dead++;
        }
        continue;
      }
      if (s === LIFT) {
        attached++;
        live++;
        px[i] = this.liftPos.x + this.ox[i];
        py[i] = this.liftPos.y + this.oy[i];
        pz[i] = this.liftPos.z + this.oz[i];
        vx[i] = this.liftVel.x;
        vy[i] = this.liftVel.y;
        vz[i] = this.liftVel.z;
        sx += px[i]; sy += py[i]; sz += pz[i];
        continue;
      }
      live++;
      // ── goal by state ──
      let gx = 0, gyy = 0, gz = 0, gvx = 0, gvy = 0, gvz = 0;
      let kp = 1.2, smax = maxS, acc = HCFG.turnAccel, sepK = HCFG.sepK, alignK = 0;
      const s0 = sd[i * 4], s1 = sd[i * 4 + 1], s2 = sd[i * 4 + 2], s3 = sd[i * 4 + 3];
      if (s === FLY) {
        const g = this.split ? this.grp[i] : 0;
        const A = this.anchor[g];
        const V = this.anchorVel[g];
        if (this.mode === 'escort' && !this.held[g]) {
          const dir = s2 > 0.5 ? 1 : -1;
          const rr = HCFG.escortMin + (HCFG.escortMax - HCFG.escortMin) * s3;
          const om = dir * (14 / rr) * (0.7 + 0.6 * s1);
          const a = s0 * Math.PI * 2 + t * om;
          const ca = Math.cos(a), sa = Math.sin(a);
          gx = cp.x + ca * rr;
          gyy = cp.y + 2 + 9 * s1 + Math.sin(t * 1.3 + s0 * 9) * 1.5;
          gz = cp.z + sa * rr;
          gvx = w.hostVel.x - sa * rr * om;
          gvy = w.hostVel.y;
          gvz = w.hostVel.z + ca * rr * om;
          kp = 2.2;
          smax = maxS + w.hostVel.length();
        } else {
          // murmuration: a breathing, swaying blob whose drones circulate on slow orbits
          const th = s0 * Math.PI * 2 + t * (0.12 + 0.1 * s1);
          const ph = Math.acos(2 * s2 - 1);
          const r = R * Math.cbrt(0.15 + 0.85 * s3);
          const sp = Math.sin(ph);
          let ox = Math.cos(th) * sp * r * 1.7;
          let oy = Math.cos(ph) * r * 0.55;
          let oz = Math.sin(th) * sp * r * 1.7;
          oy += R * HCFG.blobWave * Math.sin(t * 0.9 + ox * 0.07 + oz * 0.05);
          ox += R * 0.35 * Math.sin(t * 0.37 + oy * 0.05);
          oz += R * 0.3 * Math.cos(t * 0.29 + ox * 0.04);
          gx = A.x + ox;
          gyy = A.y + oy;
          gz = A.z + oz;
          gvx = V.x;
          gvy = V.y;
          gvz = V.z;
          kp = 0.9;
          alignK = HCFG.alignK;
          smax = maxS + V.length();
        }
      } else if (s === FORM) {
        const k = this.slot[i] * 3;
        const fx = this.form[k], fy = this.form[k + 1], fz = this.form[k + 2];
        const c = Math.cos(this.showSpin), sn = Math.sin(this.showSpin);
        let rx: number, ry: number, rz: number;
        if (this.showSpinAxis === 1) {
          rx = fx * c - fz * sn; ry = fy; rz = fx * sn + fz * c;
          // the globe turns: a spinning target point moves, give its velocity too (no lag behind the slot)
          gvx = -(fx * sn + fz * c) * this.showSpinRate;
          gvz = (fx * c - fz * sn) * this.showSpinRate;
        } else {
          rx = fx * c - fy * sn; ry = fx * sn + fy * c; rz = fz;
          gvx = -ry * this.showSpinRate;
          gvy = rx * this.showSpinRate;
        }
        // (gvx, gvy, gvz) are in show space: rotate into the world (R, U, F)
        const lx = gvx, ly = gvy, lz = gvz;
        gvx = this.showR.x * lx + this.showU.x * ly + this.showF.x * lz;
        gvy = this.showR.y * lx + this.showU.y * ly + this.showF.y * lz;
        gvz = this.showR.z * lx + this.showU.z * ly + this.showF.z * lz;
        gx = this.showC.x + this.showR.x * rx + this.showU.x * ry + this.showF.x * rz;
        gyy = this.showC.y + this.showR.y * rx + this.showU.y * ry + this.showF.y * rz;
        gz = this.showC.z + this.showR.z * rx + this.showU.z * ry + this.showF.z * rz;
        // a tiny hover wobble so the lights live
        gyy += Math.sin(t * 2.1 + s0 * 30) * 0.25;
        kp = 1.6;
        sepK *= 0.3;
        acc = HCFG.turnAccel * 1.2;
        // the trip out (shows frame themselves 200–900 m away): a fast stream, then the slow settle into the slot
        const fdx = gx - px[i], fdy = gyy - py[i], fdz = gz - pz[i];
        const fd2 = fdx * fdx + fdy * fdy + fdz * fdz;
        if (fd2 > 40 * 40) {
          smax = maxS * Math.min(HCFG.formTransit, 1 + Math.sqrt(fd2) / 200);
          acc = HCFG.turnAccel * 1.6;
        }
      } else if (s === STAGE || s === DIVE) {
        const ti = this.tg[i];
        const T = ti >= 0 ? this.targets[ti] : undefined;
        if (!T || !T.used || T.dead) {
          st[i] = FLY;
          this.tg[i] = -1;
          continue;
        }
        if (s === STAGE) {
          const rs = T.radius + HCFG.stageMargin * (0.6 + 0.8 * s2);
          const dir = s3 > 0.5 ? 1 : -1;
          const om = dir * (26 / rs);
          const a = s0 * Math.PI * 2 + t * om;
          const ca = Math.cos(a), sa = Math.sin(a);
          const cx = T.face ? T.fc.x + T.nx * (rs * 0.6) : T.pos.x;
          const cz = T.face ? T.fc.z + T.nz * (rs * 0.6) : T.pos.z;
          gx = cx + ca * rs;
          gz = cz + sa * rs;
          gyy = T.face ? T.top + 6 + 22 * s1 : T.pos.y + 6 + 10 * s1;
          gvx = T.vel.x - sa * rs * om;
          gvy = T.vel.y;
          gvz = T.vel.z + ca * rs * om;
          kp = 1.6;
          smax = HCFG.diveSpeed * 0.8 + T.vel.length();
          acc = HCFG.turnAccel * 1.6;
          this.tm[i] -= dt;
          if (this.tm[i] <= 0) {
            st[i] = DIVE;
            this.tm[i] = 8;
          }
        } else {
          diving++;
          this.aimOf(i, T, w, _pv);
          const dx = _pv.x - px[i], dy = _pv.y - py[i], dz = _pv.z - pz[i];
          const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
          this.tm[i] -= dt;
          if (d < HCFG.burstDist || this.tm[i] <= 0) {
            this.boom(i, _pv.x, _pv.y, _pv.z, -1, T, w);
            continue;
          }
          // lead the target a little
          const lead = Math.min(1.2, d / HCFG.diveSpeed);
          const inv = HCFG.diveSpeed / d;
          gvx = dx * inv + T.vel.x * (0.3 + lead * 0.4);
          gvy = dy * inv + T.vel.y * (0.3 + lead * 0.4);
          gvz = dz * inv + T.vel.z * (0.3 + lead * 0.4);
          gx = px[i];
          gyy = py[i];
          gz = pz[i];
          kp = 0;
          smax = HCFG.diveSpeed + T.vel.length();
          acc = HCFG.diveAccel;
          sepK = 0;
          // rays: within 100 m of the aim, every 2nd step
          if (d < 100 && ((i + frame) & 1) === 0) {
            const sv = Math.sqrt(vx[i] * vx[i] + vy[i] * vy[i] + vz[i] * vz[i]);
            if (sv > 1) {
              const len = sv * dt * 2.2 + 0.4;
              const hit = w.ray(this, px[i], py[i], pz[i], vx[i] / sv, vy[i] / sv, vz[i] / sv, len);
              if (hit >= 0) {
                const k2 = hit / sv;
                this.boom(i, px[i] + vx[i] * k2, py[i] + vy[i] * k2, pz[i] + vz[i] * k2, w.rayCollider, T, w);
                continue;
              }
            }
          }
          if (py[i] < gy + 0.4) {
            this.boom(i, px[i], gy + 0.4, pz[i], -1, T, w);
            continue;
          }
        }
      } else if (s === HOME) {
        gx = cp.x;
        gyy = cp.y + 0.8;
        gz = cp.z;
        gvx = w.hostVel.x;
        gvy = w.hostVel.y;
        gvz = w.hostVel.z;
        kp = 2;
        smax = maxS * 1.3 + w.hostVel.length();
        acc = HCFG.turnAccel * 2;
        sepK *= 0.2;
        const dx = cp.x - px[i], dy = cp.y + 0.8 - py[i], dz = cp.z - pz[i];
        if (dx * dx + dy * dy + dz * dz < HCFG.dockDist * HCFG.dockDist + w.hostVel.lengthSq() * dt * dt * 4) {
          st[i] = DOCK;
          continue;
        }
      } else if (s === LIFTGO) {
        gx = this.liftPos.x + this.ox[i];
        gyy = this.liftPos.y + this.oy[i];
        gz = this.liftPos.z + this.oz[i];
        gvx = this.liftVel.x;
        gvy = this.liftVel.y;
        gvz = this.liftVel.z;
        kp = 2.5;
        smax = maxS + this.liftVel.length();
        acc = HCFG.turnAccel * 2;
        sepK *= 0.3;
        const dx = gx - px[i], dy = gyy - py[i], dz = gz - pz[i];
        if (dx * dx + dy * dy + dz * dz < 1.2) {
          st[i] = LIFT;
          continue;
        }
      } else if (s === INTER) {
        if (!w.interPos(this.tg[i], _a, _b)) {
          st[i] = FLY;
          continue;
        }
        const dx = _a.x - px[i], dy = _a.y - py[i], dz = _a.z - pz[i];
        const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
        const vm = Math.sqrt(_b.x * _b.x + _b.y * _b.y + _b.z * _b.z);
        // proximity fuse swept over the round's travel this step (a 640 m/s SAM jumps 11 m per step)
        if (d < HCFG.interceptFuse + vm * dt * 1.2) {
          w.interDone(this.tg[i], _a.x, _a.y, _a.z);
          this.boom(i, _a.x, _a.y, _a.z, -2, null, w);
          continue;
        }
        // aim at the meeting point: the drone and the round close at ~(drone + round) speed
        const lead = Math.min(2, d / (HCFG.diveSpeed * 1.4 + vm + 1));
        gx = _a.x + _b.x * lead;
        gyy = _a.y + _b.y * lead;
        gz = _a.z + _b.z * lead;
        gvx = _b.x;
        gvy = _b.y;
        gvz = _b.z;
        kp = 3;
        smax = HCFG.diveSpeed * 1.4;
        acc = HCFG.diveAccel * 1.5;
        sepK = 0;
      } else if (s === DUEL) {
        const F = this.foe;
        let j = this.tg[i];
        if (!F || F.live === 0) {
          st[i] = FLY;
          this.tg[i] = -1;
          continue;
        }
        if (j < 0 || j >= F.n || !F.flying(j)) {
          j = -1;
          for (let tries = 0; tries < 6; tries++) {
            const c = Math.floor(((s0 * 977 + t * 13.7 + tries * 0.618) % 1) * F.n);
            if (F.flying(c)) {
              j = c;
              break;
            }
          }
          this.tg[i] = j;
          if (j < 0) {
            // nothing to fight right now: circle with the flock
            gx = this.anchor[0].x + (s0 - 0.5) * 30;
            gyy = this.anchor[0].y + (s1 - 0.5) * 12;
            gz = this.anchor[0].z + (s2 - 0.5) * 30;
            kp = 0.8;
          }
        }
        if (j >= 0) {
          const dx = F.px[j] - px[i], dy = F.py[j] - py[i], dz = F.pz[j] - pz[i];
          const d2 = dx * dx + dy * dy + dz * dz;
          if (d2 < 1.6 * 1.6) {
            // a ram: both go down in sparks
            F.knock(j, w);
            this.knock(i, w);
            continue;
          }
          gx = F.px[j] + F.vx[j] * 0.3;
          gyy = F.py[j] + F.vy[j] * 0.3;
          gz = F.pz[j] + F.vz[j] * 0.3;
          gvx = F.vx[j];
          gvy = F.vy[j];
          gvz = F.vz[j];
          kp = 2.2;
          smax = HCFG.diveSpeed * (0.7 + 0.25 * s1);
          acc = HCFG.turnAccel * 2.2;
          sepK *= 0.5;
        }
      }
      // ── steering ──
      let dvx = (gx - px[i]) * kp + gvx;
      let dvy = (gyy - py[i]) * kp + gvy;
      let dvz = (gz - pz[i]) * kp + gvz;
      const dl = Math.sqrt(dvx * dvx + dvy * dvy + dvz * dvz);
      if (dl > smax) {
        const k = smax / dl;
        dvx *= k;
        dvy *= k;
        dvz *= k;
      }
      let ax = (dvx - vx[i]) * 4;
      let ay = (dvy - vy[i]) * 4;
      let az = (dvz - vz[i]) * 4;
      // boids: separation (+ alignment in the murmuration)
      if (sepK > 0 || alignK > 0) {
        const cx = Math.floor(px[i] / CELL), cy = Math.floor(py[i] / CELL), cz = Math.floor(pz[i] / CELL);
        let seen = 0;
        let avx = 0, avy = 0, avz = 0, an = 0;
        for (let ix = -1; ix <= 1 && seen < 14; ix++) {
          for (let iy = -1; iy <= 1 && seen < 14; iy++) {
            for (let iz = -1; iz <= 1 && seen < 14; iz++) {
              let j = head[cellKey(cx + ix, cy + iy, cz + iz)];
              while (j >= 0 && seen < 14) {
                if (j !== i) {
                  const ddx = px[i] - px[j], ddy = py[i] - py[j], ddz = pz[i] - pz[j];
                  const d2 = ddx * ddx + ddy * ddy + ddz * ddz;
                  if (d2 < CELL * CELL) {
                    seen++;
                    if (d2 < sep2 && d2 > 1e-6) {
                      const d = Math.sqrt(d2);
                      const k = (sepK * (sepD - d)) / (sepD * d);
                      ax += ddx * k;
                      ay += ddy * k;
                      az += ddz * k;
                    }
                    avx += vx[j];
                    avy += vy[j];
                    avz += vz[j];
                    an++;
                  }
                }
                j = next[j];
              }
            }
          }
        }
        if (alignK > 0 && an > 0) {
          ax += (avx / an - vx[i]) * alignK;
          ay += (avy / an - vy[i]) * alignK;
          az += (avz / an - vz[i]) * alignK;
        }
      }
      // keep off the ground
      if (s !== DIVE && py[i] < gy + 3) ay += (gy + 3 - py[i]) * 30;
      const al = Math.sqrt(ax * ax + ay * ay + az * az);
      if (al > acc) {
        const k = acc / al;
        ax *= k;
        ay *= k;
        az *= k;
      }
      vx[i] += ax * dt;
      vy[i] += ay * dt;
      vz[i] += az * dt;
      const vl = Math.sqrt(vx[i] * vx[i] + vy[i] * vy[i] + vz[i] * vz[i]);
      const vmax = smax * 1.15;
      if (vl > vmax) {
        const k = vmax / vl;
        vx[i] *= k;
        vy[i] *= k;
        vz[i] *= k;
      }
      px[i] += vx[i] * dt;
      py[i] += vy[i] * dt;
      pz[i] += vz[i] * dt;
      sx += px[i];
      sy += py[i];
      sz += pz[i];
      spd += vl;
    }
    this.live = live;
    this.docked = docked;
    this.spent = spent;
    this.diving = diving;
    this.attached = attached;
    if (live > 0) {
      this.centroid.set(sx / live, sy / live, sz / live);
      this.meanSpeed = spd / live;
    } else {
      this.centroid.copy(cp);
      this.meanSpeed = 0;
    }
    if (this.recalling && live === 0) {
      this.recalling = false;
      this.out = false;
    }
    this.showSpin += this.showSpinRate * dt;
  }

  /** Where drone i dives on target T (LOCAL). */
  aimOf(i: number, T: HiveTarget, w: SwarmWorld, out: THREE.Vector3): THREE.Vector3 {
    if (T.face) {
      return out.set(T.fc.x + T.ux * this.ox[i] + T.nx * 0.3, this.oy[i], T.fc.z + T.uz * this.ox[i] + T.nz * 0.3);
    }
    if (T.skyId >= 0 && T.parts.length) {
      w.partPoint(T, this.oz[i] | 0, out);
      out.x += this.ox[i];
      out.y += this.oy[i] * 0.5;
      return out;
    }
    return out.set(T.pos.x + this.ox[i], T.pos.y + this.oy[i], T.pos.z + this.oz[i]);
  }

  private boom(i: number, x: number, y: number, z: number, collider: number, T: HiveTarget | null, w: SwarmWorld): void {
    this.st[i] = SPENT;
    this.tm[i] = HCFG.respawnS;
    this.tg[i] = -1;
    px_set(this, i, x, y, z);
    if (!this.respawn) this.dead++;
    if (T) T.hits++;
    w.detonate(this, i, x, y, z, collider, T);
  }
}

function px_set(s: Swarm, i: number, x: number, y: number, z: number): void {
  s.px[i] = x;
  s.py[i] = y;
  s.pz[i] = z;
}

// slot sorting buffers (one sort at a time)
const SORT_A = new Int32Array(2048);
const SORT_B = new Int32Array(2048);
const KEY_A = new Float32Array(2048);
const KEY_B = new Float32Array(2048);
const byKeyA = (a: number, b: number): number => KEY_A[a] - KEY_A[b];
const byKeyB = (a: number, b: number): number => KEY_B[a] - KEY_B[b];
