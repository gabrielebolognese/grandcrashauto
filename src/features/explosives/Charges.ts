import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { CONFIG } from '../../config';
import { G, RAPIER, groups } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import type { GameContext } from '../../game/contracts';
import type { WeaponDef } from '../weapons/types';
import type { Weapons } from '../weapons/Weapons';
import { XCFG } from './config';
import { chargeModels, type ChargeModel } from './models';
import type { ExplosivesSound } from './sound';
import { EXPLOSIVE_KINDS, type ExplosiveKind } from './types';
import { PersonGlue } from '../ragdolls/people'; // T8 hook (ASK-T7-mxq2ki4a)

/** Charge kinds (index into EXPLOSIVE_KINDS). */
export const K_STICKY = 0, K_C4 = 1, K_TIMED = 2, K_MINE = 3;
const NK = 4;
const CAP = 64;
const PER_KIND = 32;
// flags
const F_ARMED = 1, F_QUEUED = 2, F_LOOSE = 4, F_POP = 8, F_WAITME = 16;

const UP = new THREE.Vector3(0, 1, 0);
const _v = new THREE.Vector3();
const _p = new THREE.Vector3();
const _n = new THREE.Vector3();
const _d = new THREE.Vector3();
const _t = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _qr = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _s = new THREE.Vector3();
const _c = new THREE.Color();
const ROT0 = { x: 0, y: 0, z: 0, w: 1 };

/** What the registry needs from the feature (kept narrow). */
export interface ChargeHost {
  readonly ctx: GameContext;
  readonly sound: ExplosivesSound;
  weapons(): Weapons | null;
  def(kind: number): WeaponDef | null;
  /** A ripple of ≥ chainCamMin charges started (indices in firing order + their seqs). */
  onRipple(list: readonly number[], seqs: readonly number[]): void;
}

/**
 * X04 · the live charges (sticky bombs, C4, timed bombs, mines): one structure-of-arrays registry (cap 64, no
 * allocation after init). A charge sits on a body (offset + normal in the body's frame, followed every fixed step,
 * re-attached to the nearest surviving piece within 5 m when its body goes: breakup splits, despawns) or on the
 * world (LOCAL position, shifted on originShift); a charge whose support vanishes falls until it lands again.
 * Timed bombs tick with an accelerating beep, mines arm and watch at 10 Hz with one reused ball query, ALT ripples
 * them off in placement order (game time: slow-mo slows the ripple). Rendering: one InstancedMesh per kind + one for
 * every LED (5 draw calls at most), LOCAL coords.
 */
export class Charges {
  readonly alive = new Uint8Array(CAP);
  readonly kind = new Uint8Array(CAP);
  readonly flags = new Uint8Array(CAP);
  readonly seq = new Float64Array(CAP);
  /** 1 = an editor layout's charge (G06): R (carReset) keeps it. */
  readonly keep = new Uint8Array(CAP);
  readonly px = new Float32Array(CAP); readonly py = new Float32Array(CAP); readonly pz = new Float32Array(CAP);
  readonly ox = new Float32Array(CAP); readonly oy = new Float32Array(CAP); readonly oz = new Float32Array(CAP);
  readonly nx = new Float32Array(CAP); readonly ny = new Float32Array(CAP); readonly nz = new Float32Array(CAP);
  /** Rapier handles are bit-cast doubles: Float64Array (an int array truncates them to 0). -1 = none. */
  readonly body = new Float64Array(CAP).fill(-1);
  readonly col = new Float64Array(CAP).fill(-1);
  readonly lx = new Float32Array(CAP); readonly ly = new Float32Array(CAP); readonly lz = new Float32Array(CAP);
  readonly lnx = new Float32Array(CAP); readonly lny = new Float32Array(CAP); readonly lnz = new Float32Array(CAP);
  readonly vx = new Float32Array(CAP); readonly vy = new Float32Array(CAP); readonly vz = new Float32Array(CAP);
  readonly t = new Float32Array(CAP);
  /** Timed bombs: s left (-1 = no fuse). */
  readonly fuse = new Float32Array(CAP).fill(-1);
  readonly fuse0 = new Float32Array(CAP);
  /** Mines: s until armed. */
  readonly armT = new Float32Array(CAP);
  readonly beepT = new Float32Array(CAP);
  /** Detonation time (game clock), -1 = none. */
  readonly due = new Float64Array(CAP).fill(-1);
  readonly roll = new Float32Array(CAP);
  /** T8 hook (ASK-T7-mxq2ki4a): charges stuck on people (walkers / C03 bodies have no colliders) ride the body. */
  readonly glue = new PersonGlue(CAP);
  n = 0;
  hi = 0;
  clock = 0;
  readonly countBy = new Int32Array(NK);
  /** Acceptance log: game times (s since the ripple started) of the last ripple's blasts. */
  readonly ripple: number[] = [];
  private rippleT0 = 0;
  /** Acceptance log: the highest vertical speed of your car within 0.5 s after a mine went off under / near it. */
  mineLaunch = { vy: 0, at: -1 };
  private mineWatch = 0;
  private seqN = 0;
  private mineAcc = 0;
  private staticAcc = 0;
  private models: ChargeModel[] = [];
  private meshes: THREE.InstancedMesh[] = [];
  private leds: THREE.InstancedMesh | null = null;
  readonly mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.55, metalness: 0.2 });
  readonly ledMat = new THREE.MeshBasicMaterial({ color: 0xffffff, toneMapped: false });
  private ball: RAPIER_T.Ball | null = null;
  private list: number[] = [];
  private seqs: number[] = [];
  private labels: string[][] = [];
  private labelN = new Int32Array(NK).fill(-1);

  constructor(private host: ChargeHost) {}

  get geos(): readonly ChargeModel[] {
    return this.models;
  }

  init(scene: THREE.Scene): void {
    this.mat.name = 'explosives-charge';
    this.ledMat.name = 'explosives-led';
    this.models = chargeModels();
    for (let k = 0; k < NK; k++) {
      const mesh = new THREE.InstancedMesh(this.models[k].geo, this.mat, PER_KIND);
      mesh.name = `explosives-${EXPLOSIVE_KINDS[k]}`;
      prep(mesh);
      scene.add(mesh);
      this.meshes.push(mesh);
    }
    const leds = new THREE.InstancedMesh(new THREE.SphereGeometry(1, 8, 6), this.ledMat, CAP);
    leds.name = 'explosives-leds';
    prep(leds);
    leds.setColorAt(0, _c.setRGB(1, 1, 1));
    leds.instanceColor?.setUsage(THREE.DynamicDrawUsage);
    scene.add(leds);
    this.leds = leds;
    this.ball = new RAPIER.Ball(1);
  }

  dispose(): void {
    this.clear();
    for (const m of this.meshes) {
      m.removeFromParent();
      m.dispose();
    }
    for (const md of this.models) md.geo.dispose();
    this.meshes.length = 0;
    if (this.leds) {
      this.leds.removeFromParent();
      this.leds.geometry.dispose();
      this.leds.dispose();
      this.leds = null;
    }
    this.mat.dispose();
    this.ledMat.dispose();
  }

  // ─────────────────────────────── add / remove ───────────────────────────────
  count(k = -1): number {
    return k < 0 ? this.n : this.countBy[k];
  }

  /** "3/10" for the chip (the same string object while the count is unchanged). */
  label(k: number): string {
    const c = this.countBy[k];
    if (this.labelN[k] !== c || !this.labels[k]) {
      this.labelN[k] = c;
      const max = XCFG.maxLive[EXPLOSIVE_KINDS[k]] ?? 10;
      (this.labels[k] ??= [])[0] = `${c}/${max}`;
    }
    return this.labels[k][0];
  }

  /** A new charge at p (LOCAL) on a surface with normal n, glued to `body` (null = the world) / collider `col`. */
  add(k: number, p: THREE.Vector3, n: THREE.Vector3, body: RAPIER_T.RigidBody | null, col: number, fuse = -1): number {
    const max = XCFG.maxLive[EXPLOSIVE_KINDS[k]] ?? 10;
    let guard = CAP;
    while (this.countBy[k] >= Math.min(max, PER_KIND) && guard-- > 0) {
      const o = this.oldest(k);
      if (o < 0) break;
      this.fizzle(o);
    }
    let i = -1;
    for (let j = 0; j < CAP; j++) if (!this.alive[j]) {
      i = j;
      break;
    }
    if (i < 0) {
      const o = this.oldest(-1);
      if (o < 0) return -1;
      this.fizzle(o);
      i = o;
    }
    const nl = n.length() > 1e-4 ? 1 / n.length() : 0;
    const nnx = nl ? n.x * nl : 0, nny = nl ? n.y * nl : 1, nnz = nl ? n.z * nl : 0;
    this.alive[i] = 1;
    this.kind[i] = k;
    this.flags[i] = 0;
    this.keep[i] = 0;
    this.seq[i] = ++this.seqN;
    this.px[i] = this.ox[i] = p.x + nnx * 0.01;
    this.py[i] = this.oy[i] = p.y + nny * 0.01;
    this.pz[i] = this.oz[i] = p.z + nnz * 0.01;
    this.nx[i] = nnx;
    this.ny[i] = nny;
    this.nz[i] = nnz;
    this.vx[i] = this.vy[i] = this.vz[i] = 0;
    this.t[i] = 0;
    this.fuse[i] = fuse;
    this.fuse0[i] = fuse > 0 ? Math.max(fuse, 0.1) : 0;
    this.armT[i] = k === K_MINE ? XCFG.mineArmS : 0;
    this.beepT[i] = 0;
    this.due[i] = -1;
    this.roll[i] = Math.random() * Math.PI * 2;
    this.attach(i, body, col);
    // T8 hook (ASK-T7-mxq2ki4a): touching a person (no collider) or a knockdown capsule → it rides that person instead
    if (k !== K_MINE && (col < 0 ? !body : this.host.ctx.physics.tagOf(col)?.kind === 'npc') && this.glue.near(this.host.ctx, i, this.px[i], this.py[i], this.pz[i], nnx, nny, nnz, col < 0 ? 0.12 : 0.35)) this.body[i] = this.col[i] = -1;
    if (k === K_MINE && this.playerWithin(this.px[i], this.py[i], this.pz[i], XCFG.mineRadius + 1)) this.flags[i] |= F_WAITME;
    this.n++;
    this.countBy[k]++;
    if (i >= this.hi) this.hi = i + 1;
    _p.set(this.px[i], this.py[i], this.pz[i]);
    this.host.ctx.events.emit('explosives.chargePlaced', { kind: EXPLOSIVE_KINDS[k], position: _p, count: this.countBy[k] });
    return i;
  }

  /** Let charge i fall from where it is with velocity v (sky spawns): it sticks where it lands. */
  drop(i: number, v: THREE.Vector3): void {
    if (!this.alive[i]) return;
    this.flags[i] |= F_LOOSE;
    this.body[i] = this.col[i] = -1;
    this.vx[i] = v.x;
    this.vy[i] = v.y;
    this.vz[i] = v.z;
  }

  /** Glue charge i (its current world position / normal) to a body, or to the world. */
  private attach(i: number, body: RAPIER_T.RigidBody | null, col: number): void {
    if (body && body.isValid() && !body.isFixed()) {
      body.translation(_t);
      body.rotation(_q);
      _q.invert();
      _v.set(this.px[i] - _t.x, this.py[i] - _t.y, this.pz[i] - _t.z).applyQuaternion(_q);
      this.lx[i] = _v.x;
      this.ly[i] = _v.y;
      this.lz[i] = _v.z;
      _v.set(this.nx[i], this.ny[i], this.nz[i]).applyQuaternion(_q);
      this.lnx[i] = _v.x;
      this.lny[i] = _v.y;
      this.lnz[i] = _v.z;
      this.body[i] = body.handle;
    } else this.body[i] = -1;
    this.col[i] = col >= 0 ? col : -1;
  }

  remove(i: number): void {
    if (!this.alive[i]) return;
    this.alive[i] = 0;
    this.glue.detach(i); // T8 hook (ASK-T7-mxq2ki4a)
    this.n--;
    this.countBy[this.kind[i]]--;
    this.body[i] = this.col[i] = -1;
    this.due[i] = -1;
    while (this.hi > 0 && !this.alive[this.hi - 1]) this.hi--;
  }

  /** Gone without a blast (over the cap): a puff of smoke. */
  private fizzle(i: number): void {
    _p.set(this.px[i], this.py[i], this.pz[i]);
    try {
      this.host.ctx.fx.smoke(_p, 0.15);
    } catch {
      /* fx not ready */
    }
    this.remove(i);
  }

  private oldest(k: number): number {
    let best = -1;
    let bs = Infinity;
    for (let i = 0; i < this.hi; i++) {
      if (!this.alive[i] || (k >= 0 && this.kind[i] !== k) || this.flags[i] & F_QUEUED) continue;
      if (this.seq[i] < bs) {
        bs = this.seq[i];
        best = i;
      }
    }
    return best;
  }

  /** carReset: every charge but an editor layout's (R in an editor take restarts the run, the scene stays). */
  clearLoose(): void {
    for (let i = 0; i < this.hi; i++) if (this.alive[i] && !this.keep[i]) this.remove(i);
  }

  clear(): void {
    for (let i = 0; i < this.hi; i++) if (this.alive[i]) this.remove(i);
    this.hi = 0;
    this.n = 0;
    this.countBy.fill(0);
  }

  // ─────────────────────────────── detonation ───────────────────────────────
  /** Every live charge of kind k (-1 = all) goes off in placement order, rippled. Returns how many. */
  detonate(k: number): number {
    const L = this.list;
    L.length = 0;
    for (let i = 0; i < this.hi; i++) if (this.alive[i] && !(this.flags[i] & F_QUEUED) && (k < 0 || this.kind[i] === k)) L.push(i);
    if (!L.length) return 0;
    L.sort((a, b) => this.seq[a] - this.seq[b]);
    let at = this.clock;
    const S = this.seqs;
    S.length = 0;
    for (let j = 0; j < L.length; j++) {
      const i = L[j];
      this.flags[i] |= F_QUEUED;
      this.due[i] = at;
      at += XCFG.ripple[EXPLOSIVE_KINDS[this.kind[i]]] ?? 0.08;
      S.push(this.seq[i]);
    }
    this.ripple.length = 0;
    this.rippleT0 = this.clock;
    if (L.length >= XCFG.chainCamMin) this.host.onRipple(L, S);
    return L.length;
  }

  /** One charge goes off now: the X01 damage path (F01 blast + D01), then it is gone. */
  private blast(i: number): void {
    const k = this.kind[i];
    const def = this.host.def(k);
    const w = this.host.weapons();
    _p.set(this.px[i], this.py[i], this.pz[i]);
    _n.set(this.nx[i], this.ny[i], this.nz[i]);
    let col = this.col[i];
    const world = this.host.ctx.physics.world;
    if (col >= 0 && !world.getCollider(col)) col = -1;
    this.remove(i);
    if (!def || !w) return;
    if (this.ripple.length < 32) this.ripple.push(Math.round((this.clock - this.rippleT0) * 1000) / 1000);
    try {
      // mines are anybody's (they launch you too); the rest are yours (D01's self-hit guard, stats)
      w.damage({
        position: _p, radius: def.hit.radius, impulse: def.hit.impulse, kind: 'explosion', source: `weapons.${def.id}`,
        collider: col >= 0 ? col : undefined, dir: _d.copy(_n).negate(), normal: _n,
      }, def, k === K_MINE ? null : w.host, null);
    } catch (err) {
      reportError('[explosives] blast failed', err);
    }
    this.host.sound.beep(_p, 2400, 0.25, 0.04);
    if (k === K_MINE && this.playerWithin(_p.x, _p.y, _p.z, def.hit.radius)) {
      this.mineWatch = 0.5;
      this.mineLaunch.vy = 0;
      this.mineLaunch.at = this.clock;
    }
  }

  // ─────────────────────────────── per fixed step ───────────────────────────────
  fixedUpdate(dt: number): void {
    this.clock += dt;
    if (this.mineWatch > 0) {
      this.mineWatch -= dt;
      const v = this.host.ctx.vehicle;
      if (v.active) this.mineLaunch.vy = Math.max(this.mineLaunch.vy, v.state.velocity.y);
    }
    if (this.n === 0) return;
    const g = CONFIG.physics.gravity;
    let mines = false;
    for (let i = 0; i < this.hi; i++) {
      if (!this.alive[i]) continue;
      this.t[i] += dt;
      const k = this.kind[i];
      const f = this.flags[i];
      if (this.due[i] >= 0 && this.due[i] <= this.clock) {
        this.blast(i);
        continue;
      }
      // popping mine / falling charge: ballistic
      if (f & (F_POP | F_LOOSE)) {
        this.ox[i] = this.px[i];
        this.oy[i] = this.py[i];
        this.oz[i] = this.pz[i];
        this.vy[i] += g * dt;
        if (f & F_LOOSE) this.fall(i, dt);
        else {
          this.px[i] += this.vx[i] * dt;
          this.py[i] += this.vy[i] * dt;
          this.pz[i] += this.vz[i] * dt;
        }
        continue;
      }
      if (k === K_TIMED && this.fuse[i] > 0) {
        this.fuse[i] -= dt;
        if (this.fuse[i] <= 0) {
          this.flags[i] |= F_QUEUED;
          this.due[i] = this.clock;
          continue;
        }
        this.beepT[i] -= dt;
        if (this.beepT[i] <= 0) {
          const u = 1 - this.fuse[i] / Math.max(0.1, this.fuse0[i]);
          const rate = XCFG.beepFrom + (XCFG.beepTo - XCFG.beepFrom) * u * u;
          this.beepT[i] = 1 / rate;
          _p.set(this.px[i], this.py[i], this.pz[i]);
          this.host.sound.beep(_p, 1700 + 700 * u, 0.5, 0.06);
          this.host.ctx.events.emit('explosives.chargeBeep', { position: _p, rate });
        }
      } else if (k === K_MINE && !(f & F_ARMED)) {
        this.armT[i] -= dt;
        if (this.armT[i] <= 0) {
          this.flags[i] |= F_ARMED;
          _p.set(this.px[i], this.py[i], this.pz[i]);
          this.host.sound.click(_p, 0.6, 0.7);
          this.host.ctx.events.emit('explosives.chargeArmed', { kind: 'mine', position: _p });
        }
      }
      if (k === K_MINE && f & F_ARMED && !(f & F_QUEUED)) mines = true;
    }
    if (mines) {
      this.mineAcc += dt;
      const step = 1 / Math.max(1, XCFG.mineHz);
      if (this.mineAcc >= step) {
        this.mineAcc %= step;
        this.checkMines();
      }
    }
  }

  /** A loose charge falls (gravity), lands on whatever its path crosses, sticks there. */
  private fall(i: number, dt: number): void {
    const w = this.host.weapons();
    const x0 = this.px[i], y0 = this.py[i], z0 = this.pz[i];
    const x1 = x0 + this.vx[i] * dt, y1 = y0 + this.vy[i] * dt, z1 = z0 + this.vz[i] * dt;
    _d.set(x1 - x0, y1 - y0, z1 - z0);
    const len = _d.length();
    if (w && len > 1e-4) {
      _d.multiplyScalar(1 / len);
      _p.set(x0, y0, z0);
      const hit = w.hs.cast(_p, _d, len + 0.05, null, false);
      if (hit) {
        this.px[i] = hit.point.x;
        this.py[i] = hit.point.y;
        this.pz[i] = hit.point.z;
        this.setNormal(i, hit.normal);
        this.land(i, hit.body, hit.collider);
        return;
      }
    }
    this.px[i] = x1;
    this.py[i] = y1;
    this.pz[i] = z1;
    const gy = w ? w.hs.groundFor(x1, z1, y1) : this.host.ctx.world.groundHeightAt(x1, z1);
    if (y1 <= gy) {
      this.py[i] = gy;
      this.setNormal(i, UP);
      this.land(i, null, -1);
    } else if (this.t[i] > 60) this.remove(i);
  }

  private setNormal(i: number, n: THREE.Vector3): void {
    this.nx[i] = n.x;
    this.ny[i] = n.y;
    this.nz[i] = n.z;
  }

  private land(i: number, body: RAPIER_T.RigidBody | null, col: number): void {
    this.flags[i] &= ~F_LOOSE;
    this.vx[i] = this.vy[i] = this.vz[i] = 0;
    this.attach(i, body, col);
    _p.set(this.px[i], this.py[i], this.pz[i]);
    this.host.sound.click(_p, 0.35, 0.9);
  }

  /** Mines: one ball query each (trigger radius + a look-ahead), the closest approach of every moving body. */
  private checkMines(): void {
    const world = this.host.ctx.physics.world;
    const ball = this.ball;
    if (!world || !ball) return;
    const R = XCFG.mineRadius;
    const look = 0.25;
    ball.radius = R + 6;
    const me = this.playerBody();
    const filter = groups(G.ALL, G.PLAYER | G.PARKED | G.PROP | G.NPC | G.DEBRIS | G.PLANE);
    for (let i = 0; i < this.hi; i++) {
      if (!this.alive[i] || this.kind[i] !== K_MINE) continue;
      const f = this.flags[i];
      if (!(f & F_ARMED) || f & (F_QUEUED | F_POP | F_LOOSE)) continue;
      const mx = this.px[i], my = this.py[i], mz = this.pz[i];
      // dropped under / beside you: it waits until you have left it
      if (f & F_WAITME && !this.playerWithin(mx, my, mz, R + 1.5)) this.flags[i] &= ~F_WAITME;
      const waitMe = (this.flags[i] & F_WAITME) !== 0;
      const own = this.body[i];
      let best = Infinity;
      _p.set(mx, my, mz);
      try {
        world.intersectionsWithShape(_p, ROT0, ball, (c) => {
          const b = c.parent();
          if (!b || b.isFixed() || (own >= 0 && b.handle === own)) return true;
          if (waitMe && me && b.handle === me.handle) return true;
          b.linvel(_v);
          const sp2 = _v.x * _v.x + _v.y * _v.y + _v.z * _v.z;
          const ms = XCFG.mineMinSpeed;
          if (sp2 < ms * ms) return true;
          b.translation(_t);
          // closest approach of the body's centre to the mine over the next `look` s (horizontal; height within 3 m)
          const rx = _t.x - mx, rz = _t.z - mz, ry = _t.y - my;
          const vv = _v.x * _v.x + _v.z * _v.z;
          let ts = vv > 1e-4 ? -(rx * _v.x + rz * _v.z) / vv : 0;
          ts = Math.max(0, Math.min(look, ts));
          const cx = rx + _v.x * ts, cz = rz + _v.z * ts, cy = ry + _v.y * ts;
          if (cx * cx + cz * cz < R * R && cy > -1.5 && cy < 3.5 && ts < best) best = ts;
          return true;
        }, undefined, filter);
      } catch (err) {
        reportError('[explosives] mine query failed', err);
        return;
      }
      if (best === Infinity && !waitMe && this.host.ctx.npcs.personWithin?.(mx, my, mz, R, XCFG.mineMinSpeed)) best = 0.05; // T8 hook (ASK-T7-mxq2ki4a): people set mines off
      if (best < Infinity) this.pop(i, best);
    }
  }

  /** Bouncing-mine pop: it jumps out of the ground and goes off at the top (or when the body arrives over it). */
  private pop(i: number, tArrive: number): void {
    const T = Math.max(0.06, Math.min(XCFG.minePopS * 1.6, Math.max(XCFG.minePopS * 0.5, tArrive)));
    this.flags[i] |= F_POP | F_QUEUED;
    this.body[i] = -1;
    this.col[i] = -1;
    const v = Math.min(7, -CONFIG.physics.gravity * T);
    this.vx[i] = this.nx[i] * v * 0.3;
    this.vy[i] = Math.max(2.5, v);
    this.vz[i] = this.nz[i] * v * 0.3;
    this.due[i] = this.clock + T;
    _p.set(this.px[i], this.py[i], this.pz[i]);
    this.host.sound.click(_p, 0.8, 0.5);
    try {
      this.host.ctx.fx.dust(_p, 0.35);
    } catch {
      /* fx */
    }
  }

  // ─────────────────────────────── after the physics step ───────────────────────────────
  postStep(dt: number): void {
    if (this.n === 0) return;
    const world = this.host.ctx.physics.world;
    this.staticAcc += dt;
    const checkStatic = this.staticAcc >= 0.5;
    if (checkStatic) this.staticAcc = 0;
    for (let i = 0; i < this.hi; i++) {
      if (!this.alive[i] || this.flags[i] & (F_POP | F_LOOSE)) continue;
      if (this.glue.ref[i] !== 0) { if (!this.glue.follow(this.host.ctx, i, this)) this.loosen(i); continue; } // T8 hook (ASK-T7-mxq2ki4a): rides a person
      const bh = this.body[i];
      if (bh < 0) {
        // on the world: its collider streamed out / a building came down → it falls
        this.ox[i] = this.px[i];
        this.oy[i] = this.py[i];
        this.oz[i] = this.pz[i];
        const ch = this.col[i];
        if (checkStatic && ch >= 0) {
          const c = world.getCollider(ch);
          if (!c || !c.isEnabled()) this.loosen(i);
        }
        continue;
      }
      let b: RAPIER_T.RigidBody | null = world.getRigidBody(bh) ?? null;
      // the collider it sits on moved to another body (a breakup split): follow the piece
      const ch = this.col[i];
      if (ch >= 0) {
        const c = world.getCollider(ch);
        const pb = c ? c.parent() : null;
        if (pb && pb !== b && pb.isValid()) {
          if (pb.isFixed()) {
            this.attach(i, null, ch);
            continue;
          }
          this.attach(i, pb, ch);
          b = pb;
        }
      }
      if (!b || !b.isValid()) {
        this.reattach(i);
        continue;
      }
      b.translation(_t);
      b.rotation(_q);
      this.ox[i] = this.px[i];
      this.oy[i] = this.py[i];
      this.oz[i] = this.pz[i];
      _v.set(this.lx[i], this.ly[i], this.lz[i]).applyQuaternion(_q);
      this.px[i] = _t.x + _v.x;
      this.py[i] = _t.y + _v.y;
      this.pz[i] = _t.z + _v.z;
      _v.set(this.lnx[i], this.lny[i], this.lnz[i]).applyQuaternion(_q);
      this.nx[i] = _v.x;
      this.ny[i] = _v.y;
      this.nz[i] = _v.z;
      if (this.py[i] < -1000) this.remove(i);
    }
  }

  /** Its body went: the nearest surviving moving body within `reattach` m takes it, else it falls. */
  private reattach(i: number): void {
    const world = this.host.ctx.physics.world;
    const ball = this.ball;
    let best: RAPIER_T.RigidBody | null = null;
    let bestCol = -1;
    let bd = Infinity;
    if (ball) {
      ball.radius = XCFG.reattach;
      _p.set(this.px[i], this.py[i], this.pz[i]);
      try {
        world.intersectionsWithShape(_p, ROT0, ball, (c) => {
          const b = c.parent();
          if (!b || b.isFixed()) return true;
          b.translation(_t);
          const d = _t.distanceToSquared(_p);
          if (d < bd) {
            bd = d;
            best = b;
            bestCol = c.handle;
          }
          return true;
        }, undefined, groups(G.ALL, G.ALL & ~G.WORLD));
      } catch {
        best = null;
      }
    }
    const found = best as RAPIER_T.RigidBody | null;
    if (found) this.attach(i, found, bestCol);
    else this.loosen(i);
  }

  private loosen(i: number): void {
    this.flags[i] |= F_LOOSE;
    this.body[i] = this.col[i] = -1;
    this.vx[i] = (this.px[i] - this.ox[i]) * 60;
    this.vy[i] = (this.py[i] - this.oy[i]) * 60;
    this.vz[i] = (this.pz[i] - this.oz[i]) * 60;
  }

  // ─────────────────────────────── helpers ───────────────────────────────
  /** The body you drive / fly (null on foot). */
  private playerBody(): RAPIER_T.RigidBody | null {
    const ctx = this.host.ctx;
    if (ctx.game.mode === 'car') return ctx.vehicle.chassis ?? null;
    return this.host.weapons()?.host?.excludeBody ?? null;
  }

  private playerWithin(x: number, y: number, z: number, r: number): boolean {
    let px: number, py: number, pz: number;
    const b = this.playerBody();
    if (b && b.isValid()) {
      b.translation(_t);
      px = _t.x;
      py = _t.y;
      pz = _t.z;
    } else {
      const h = this.host.weapons()?.host;
      if (!h) return false;
      h.object.getWorldPosition(_t);
      px = _t.x;
      py = _t.y - 1;
      pz = _t.z;
    }
    const dx = px - x, dy = py - y, dz = pz - z;
    return dx * dx + dy * dy + dz * dz < r * r;
  }

  /** Floating origin: every cached LOCAL position (bodies are moved by core; their followers recompute next step). */
  shift(dx: number, dz: number): void {
    for (let i = 0; i < this.hi; i++) {
      if (!this.alive[i]) continue;
      this.px[i] -= dx;
      this.pz[i] -= dz;
      this.ox[i] -= dx;
      this.oz[i] -= dz;
    }
  }

  // ─────────────────────────────── render ───────────────────────────────
  render(alpha: number, now: number): void {
    const leds = this.leds;
    if (!leds || this.meshes.length < NK) return;
    const counts = this.counts;
    counts.fill(0);
    let nl = 0;
    const cam = this.host.ctx.engine.camera.position;
    const scale = XCFG.modelScale;
    for (let i = 0; i < this.hi; i++) {
      if (!this.alive[i]) continue;
      const k = this.kind[i];
      const mesh = this.meshes[k];
      if (counts[k] >= PER_KIND) continue;
      const a = this.body[i] >= 0 || this.flags[i] & (F_POP | F_LOOSE) ? alpha : 1;
      _p.set(this.ox[i] + (this.px[i] - this.ox[i]) * a, this.oy[i] + (this.py[i] - this.oy[i]) * a, this.oz[i] + (this.pz[i] - this.oz[i]) * a);
      _n.set(this.nx[i], this.ny[i], this.nz[i]);
      if (this.glue.ref[i] !== 0) this.glue.pose(this.host.ctx, i, _p, _n, alpha); // T8 hook (ASK-T7-mxq2ki4a): exactly on the drawn body
      if (_n.lengthSq() < 1e-6) _n.copy(UP);
      else _n.normalize();
      _q.setFromUnitVectors(UP, _n);
      // a popping mine tumbles
      const spin = this.flags[i] & F_POP ? this.t[i] * 20 : 0;
      _q.multiply(_qr.setFromAxisAngle(UP, this.roll[i] + spin));
      _m.compose(_p, _q, _s.setScalar(scale));
      mesh.setMatrixAt(counts[k]++, _m);
      // LED: blink by kind / state; a minimum on-screen size so far charges stay a readable blinking dot
      const f = this.flags[i];
      let on = false;
      let r = 2.6, g = 0.25, b = 0.15;
      if (f & F_QUEUED) on = Math.sin(now * 50) > -0.2;
      else if (k === K_TIMED && this.fuse[i] > 0) on = this.beepPhase(i);
      else if (k === K_MINE) {
        if (f & F_ARMED) {
          r = 0.3;
          g = 2.6;
          b = 0.5;
          on = (now + this.roll[i]) % 1.2 < 0.18;
        } else {
          r = 2.6;
          g = 1.5;
          b = 0.2;
          on = Math.sin(now * 18) > 0;
        }
      } else on = (now * 1.4 + this.roll[i]) % 1 < 0.22;
      if (!on || nl >= CAP) continue;
      const md = this.models[k];
      _v.copy(md.led).multiplyScalar(scale).applyQuaternion(_q).add(_p);
      const d = _v.distanceTo(cam);
      const sz = Math.max(XCFG.ledMin * scale, d * XCFG.ledPerM);
      _m.compose(_v, _q, _s.setScalar(sz));
      leds.setMatrixAt(nl, _m);
      leds.setColorAt(nl, _c.setRGB(r, g, b));
      nl++;
    }
    for (let k = 0; k < NK; k++) finish(this.meshes[k], counts[k]);
    finish(leds, nl);
    if (nl && leds.instanceColor) {
      leds.instanceColor.clearUpdateRanges();
      leds.instanceColor.needsUpdate = true;
    }
  }
  private counts = new Int32Array(NK);

  /** Timed bomb LED: lit for the first 40 % of each beep period. */
  private beepPhase(i: number): boolean {
    const u = 1 - this.fuse[i] / Math.max(0.1, this.fuse0[i]);
    const rate = XCFG.beepFrom + (XCFG.beepTo - XCFG.beepFrom) * u * u;
    return this.beepT[i] > (1 / rate) * 0.6;
  }

  /** Agent / acceptance view. */
  info(): Record<string, unknown> {
    const by: Record<string, number> = {};
    for (let k = 0; k < NK; k++) by[EXPLOSIVE_KINDS[k]] = this.countBy[k];
    const attached: { kind: ExplosiveKind; on: string; offset: number[]; armed?: boolean; fuse?: number }[] = [];
    const world = this.host.ctx.physics.world;
    for (let i = 0; i < this.hi && attached.length < 24; i++) {
      if (!this.alive[i]) continue;
      const bh = this.body[i];
      const ch = this.col[i];
      const tag = ch >= 0 ? this.host.ctx.physics.tagOf(ch) : null;
      const on = this.glue.ref[i] !== 0 ? 'person' : this.flags[i] & F_LOOSE ? 'falling' : bh >= 0 ? `body:${tag?.kind ?? (world.getRigidBody(bh) ? 'dynamic' : '?')}` : tag ? `world:${tag.kind}` : 'ground';
      const r3 = (x: number) => Math.round(x * 100) / 100;
      const e: { kind: ExplosiveKind; on: string; offset: number[]; armed?: boolean; fuse?: number } = {
        kind: EXPLOSIVE_KINDS[this.kind[i]], on, offset: bh >= 0 ? [r3(this.lx[i]), r3(this.ly[i]), r3(this.lz[i])] : [r3(this.px[i]), r3(this.py[i]), r3(this.pz[i])],
      };
      if (this.kind[i] === K_MINE) e.armed = (this.flags[i] & F_ARMED) !== 0;
      if (this.kind[i] === K_TIMED) e.fuse = r3(this.fuse[i]);
      attached.push(e);
    }
    return { live: this.n, by, charges: attached, lastRipple: [...this.ripple], mineLaunchVy: Math.round(this.mineLaunch.vy * 10) / 10 };
  }
}

function prep(mesh: THREE.InstancedMesh): void {
  mesh.count = 0;
  mesh.visible = false;
  mesh.frustumCulled = false;
  mesh.castShadow = false;
  mesh.receiveShadow = false;
  mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  mesh.userData.noOriginShift = true;
  mesh.userData.owner = 'explosives';
  mesh.userData.warmup = true;
}

function finish(mesh: THREE.InstancedMesh, n: number): void {
  mesh.count = n;
  mesh.visible = n > 0;
  if (n) {
    const a = mesh.instanceMatrix;
    a.clearUpdateRanges();
    a.needsUpdate = true;
  }
}
