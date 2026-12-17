import type RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { CONFIG } from '../../config';
import { reportError } from '../../core/debugOverlay';
import { sharedBasic } from '../../core/materials';
import { G, groups, RAPIER as R } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { hash2 } from '../../terrain/gen/noise';
import type { DestructibleHandle } from '../damage/types';
import type { SiteStructure } from '../biome-jungle/streamer';
import { CFG } from './config';
import { Kit } from './kit';
import type { LiftBridgeSite } from './sites';

/**
 * B10-b · The bayou lift bridge (sites.ts `liftBridgeInCell`: one per 7 km where a wide bayou runs; W05 draws its far
 * silhouette as the `liftBridge` proxy landmark). Two rust-streaked steel towers on the banks, a 40–170 m truss span
 * between them that RISES 30 m on cables over sheaves while concrete counterweights sink in the towers, low plank
 * approaches down to the banks, red lights on the tower tops.
 *  - The span is a kinematic body: drive onto it, raise it with you on it (🔔 / `liftbridge raise`), drive off the end.
 *    It lifts by itself for a boat (your airboat, a ship) heading for the crossing, and lowers 10 s after it passed.
 *  - Each tower is a D01 structure (hp `CFG.lift.towerHp`): destroyed, it topples sideways into the bayou (splash,
 *    crush along where it lands), its counterweight plunges, and that end of the span DROPS: the span pivots on the
 *    other tower into a steep RAMP down into the water (from up to 30 m). Both towers down / the span destroyed: the
 *    whole span crashes flat into the bayou. Restored with the world.
 * Draws: kit cubes + cylinders + lamps = 3. Frame: x along the span (bank A at −x, bank B at +x), y up (water = 0).
 */

const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _s = new THREE.Vector3(1, 1, 1);
const _c = new THREE.Color();
const Y = new THREE.Vector3(0, 1, 0);
const X = new THREE.Vector3(1, 0, 0);
const Z = new THREE.Vector3(0, 0, 1);
const ZERO = new THREE.Matrix4().makeScale(0, 0, 0);

const STEEL = 0x6e7a72;
const STEEL2 = 0x5a6660;
const RUST = 0x7a5244;
const CONC = 0x9a948a;
const ROAD = 0x3c3c40;
const PLANK = 0x8a7a62;

let LAMP: THREE.SphereGeometry | null = null;
const lampGeo = () => (LAMP ??= new THREE.SphereGeometry(0.5, 8, 6));

interface Tower {
  seg: number;
  cw: number;
  x: number;
  cols: number[];
  handle: DestructibleHandle | null;
  /** 0 standing, 1 falling, 2 down. */
  state: 0 | 1 | 2;
  th: number;
  w: number;
  side: number;
  cwY: number;
  cwV: number;
  pending: boolean;
}

export class LiftBridge implements SiteStructure {
  readonly kind = 'lift';
  readonly key: string;
  readonly name: string;
  readonly ax: number;
  readonly az: number;
  private kit: Kit;
  private lamps: THREE.InstancedMesh | null = null;
  private fixed: RAPIER.RigidBody | null = null;
  private span: RAPIER.RigidBody | null = null;
  private spanHandle: DestructibleHandle | null = null;
  readonly towers: Tower[] = [];
  private spanSeg = -1;
  /** Span length, tower x, deck level at rest (frame), tower height, lift height. */
  readonly S: number;
  private TX: number;
  private deck0 = 2.2;
  private TH: number;
  readonly H: number;
  /** Lift now / target (m), vertical speed (m/s, when dropping). */
  h = 0;
  target = 0;
  private vh = 0;
  /** Tilt about the held end (rad, + = −x end down), speed, target; mode. */
  private phi = 0;
  private vphi = 0;
  private phiT = 0;
  mode: 'ok' | 'tilt' | 'drop' = 'ok';
  private dropped = false;
  private holdT = 0;
  /** Seconds the bridge has been asked to stay up by a passing boat. */
  private boatT = 0;
  private flashT = 0;
  private lampsOn = true;
  private pendingSpan = false;
  private ruinSent = false;
  raises = 0;
  private readonly spanM = new THREE.Matrix4();

  constructor(
    private ctx: GameContext,
    readonly site: LiftBridgeSite,
  ) {
    this.key = site.key;
    this.name = site.name;
    this.ax = site.x;
    this.az = site.z;
    this.kit = new Kit(ctx, 'swamp.lift');
    this.S = site.gap + 10;
    this.TX = this.S / 2 + 2.5;
    this.H = CFG.lift.height;
    this.TH = this.deck0 + this.H + 11;
  }

  private ground(x: number, z: number): number {
    this.kit.toWorld(x, 0, z, _p);
    try {
      return this.ctx.world.groundHeightAt(_p.x, _p.z) - this.kit.origin.y;
    } catch {
      return 0.5;
    }
  }

  *build(): Generator<void, boolean, void> {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const s = this.site;
    const cx = s.x + Math.cos(s.yaw) * s.off;
    const cz = s.z - Math.sin(s.yaw) * s.off;
    if (ctx.highways?.isOnHighway?.(cx - o.x, cz - o.z)) return false;
    _q.setFromAxisAngle(Y, s.yaw);
    this.kit.rotQ.copy(_q);
    this.kit.rot.makeRotationFromQuaternion(_q);
    this.kit.origin.set(cx - o.x, CONFIG.world.waterLevel, cz - o.z);
    this.plan();
    yield;
    this.kit.build(true);
    this.buildLamps();
    yield;
    this.colliders();
    this.pose();
    return true;
  }

  // ─────────────────────────────── plan ───────────────────────────────
  private plan(): void {
    const K = this.kit;
    const S = this.S;
    const TX = this.TX;
    const TH = this.TH;
    const d0 = this.deck0;
    const seed = CONFIG.game.seed;
    // ── the two towers (segments), their counterweights (segments)
    for (const side of [-1, 1]) {
      const x = side * TX;
      const seg = K.segBox(x, TH / 2, 0, 2.2, TH / 2 + 3, 7.5);
      for (const z of [-5.6, 5.6]) {
        for (const dx of [-1.3, 1.3]) K.add(0, seg, x + dx, TH / 2 - 0.5, z, 0.7, TH + 1, 0.7, STEEL);
        // lattice bracing up each face (alternating diagonals) + horizontal ties
        for (let y = 3; y < TH - 4; y += 6) {
          const k = Math.round(y / 6);
          K.add(0, seg, x, y + 3, z, 0.22, 6.6, 0.22, k % 2 ? STEEL2 : RUST, 0, 0, (k % 2 ? 1 : -1) * 0.4);
          K.add(0, seg, x, y, z, 2.8, 0.25, 0.3, STEEL2);
        }
      }
      // cross ties over the road (clear of a lifted span: only above the raised deck)
      K.add(0, seg, x, TH - 1.2, 0, 1.0, 0.8, 12, STEEL);
      // machinery house, sheaves, the operator's cabin on tower A
      K.add(0, seg, x, TH + 2.2, 0, 5.4, 4.4, 13.4, 0x8a8478);
      K.add(0, seg, x, TH + 4.6, 0, 5.8, 0.4, 13.8, RUST);
      for (const z of [-4.2, 4.2]) K.add(1, seg, x, TH + 1.4, z, 4.6, 0.7, 4.6, 0x3a3a3a, Math.PI / 2, 0, 0);
      if (side < 0) {
        K.add(0, seg, x - side * 3.2, d0 + 8, 6.6, 3.2, 2.8, 3.2, 0xb8b2a6);
        K.add(0, seg, x - side * 3.2, d0 + 8.3, 6.6, 3.3, 0.9, 3.3, 0x2c3436);
        K.add(0, seg, x - side * 3.2, d0 + 9.6, 6.6, 3.8, 0.25, 3.8, RUST);
      }
      // rust streaks down the legs
      for (let k = 0; k < 4; k++) K.add(0, seg, x + (k % 2 ? 1.66 : -1.66), TH * (0.3 + 0.15 * k), k < 2 ? 5.6 : -5.6, 0.05, 4 + hash2(seed, k, side + 2, 5520) * 5, 0.5, 0x5a2e1c);
      const cw = K.segBox(x, d0 + this.H + 4, 0, 1.8, 3.2, 4);
      K.add(0, cw, x, d0 + this.H + 4, 0, 3.2, 6, 7.6, CONC);
      K.add(0, cw, x, d0 + this.H + 7.4, 0, 0.12, 1.2, 0.12, 0x2a2a2a);
      this.towers.push({ seg, cw, x, cols: [], handle: null, state: 0, th: 0, w: 0, side: hash2(seed, side + 5, 1, 5521) < 0.5 ? 1 : -1, cwY: 0, cwV: 0, pending: false });
      // bank pier under the span end + the approach down to the bank
      const g0 = Math.max(-0.6, this.ground(side * (S / 2 - 2), 0));
      K.add(0, -1, side * (S / 2 - 2), (g0 + d0 - 0.6) / 2 - 0.4, 0, 4, d0 - 0.6 - g0 + 0.8, 9.6, CONC);
      const L = 30;
      const xa = side * (TX + 2.2);
      const xb = side * (TX + 2.2 + L);
      const gb = Math.max(-0.4, this.ground(xb, 0));
      const ya = d0 - 0.25;
      const yb = gb + 0.1;
      const slope = Math.atan2(yb - ya, (xb - xa) * side);
      K.add(0, -1, (xa + xb) / 2, (ya + yb) / 2, 0, L + 0.4, 0.4, 8, PLANK, 0, 0, slope * side);
      for (let t = 0; t <= L; t += 6) {
        const px = xa + side * t;
        const py = ya + (yb - ya) * (t / L) - 0.4;
        const g = Math.min(py - 0.2, this.ground(px, 0));
        for (const z of [-3.4, 3.4]) K.add(1, -1, px, (py + g) / 2, z, 0.4, py - g + 0.2, 0.4, 0x5a4a3a);
      }
      for (const z of [-4.1, 4.1]) K.add(0, -1, (xa + xb) / 2, (ya + yb) / 2 + 0.9, z, L, 0.12, 0.12, 0xc8c0b0, 0, 0, slope * side);
      // the short bit between the approach and the span end (fixed, under the tower)
      K.add(0, -1, side * (S / 2 + 2.2), d0 - 0.25, 0, 4.8, 0.5, 8.4, ROAD);
    }
    // ── the lift span: deck, road, centre line, two trusses
    this.spanSeg = K.segBox(0, d0 + 2, 0, S / 2, 3, 4.6);
    const sp = this.spanSeg;
    K.add(0, sp, 0, d0 - 0.35, 0, S, 0.6, 8.4, CONC);
    K.add(0, sp, 0, d0 - 0.03, 0, S - 0.4, 0.06, 7.2, ROAD);
    for (let x = -S / 2 + 3; x < S / 2 - 2; x += 6) K.add(0, sp, x, d0 + 0.01, 0, 2.6, 0.02, 0.18, 0xf0d040);
    const bays = Math.max(4, Math.round(S / 9));
    const bw = S / bays;
    for (const z of [-4.4, 4.4]) {
      K.add(0, sp, 0, d0 + 0.3, z, S, 0.5, 0.4, STEEL);
      K.add(0, sp, 0, d0 + 5.2, z, S - bw, 0.5, 0.45, STEEL);
      for (let b = 0; b <= bays; b++) {
        const x = -S / 2 + b * bw;
        K.add(0, sp, x, d0 + 2.75, z, 0.35, b === 0 || b === bays ? 4.4 : 5, 0.35, STEEL2, 0, 0, b === 0 ? -0.55 : b === bays ? 0.55 : 0);
        if (b < bays) K.add(0, sp, x + bw / 2, d0 + 2.75, z, 0.22, Math.sqrt(bw * bw + 23), 0.22, RUST, 0, 0, (b % 2 ? 1 : -1) * Math.atan2(bw, 4.9));
      }
    }
    // portal bracing over the deck at the span ends (low: clears a car, not a truck stack)
    for (const x of [-S / 2 + bw, S / 2 - bw]) K.add(0, sp, x, d0 + 5.2, 0, 0.4, 0.4, 8.8, STEEL);
    // the cables from the sheaves to the span corners (on the span: they read as the hoist)
    for (const side of [-1, 1]) for (const z of [-4.2, 4.2]) K.add(0, sp, side * (S / 2 - 0.4), d0 + 6.2, z, 0.08, 2, 0.08, 0x2a2a2a);
  }

  private buildLamps(): void {
    const L = new THREE.InstancedMesh(lampGeo(), sharedBasic({ color: 0xffffff }), 4);
    L.userData.owner = 'swamp.lift';
    L.castShadow = false;
    L.position.copy(this.kit.origin);
    for (let i = 0; i < 4; i++) {
      const t = this.towers[i >> 1];
      _v.set(t.x, this.TH + 5.1, i % 2 ? 6.4 : -6.4).applyMatrix4(this.kit.rot);
      _m.compose(_v, _q.identity(), _s.setScalar(0.45));
      L.setMatrixAt(i, _m);
      L.setColorAt(i, _c.setHex(0xff2a1a));
    }
    _s.set(1, 1, 1);
    L.instanceMatrix.needsUpdate = true;
    if (L.instanceColor) L.instanceColor.needsUpdate = true;
    L.computeBoundingSphere();
    this.ctx.engine.scene.add(L);
    this.lamps = L;
  }

  // ─────────────────────────────── physics ───────────────────────────────
  private colliders(): void {
    const ctx = this.ctx;
    const K = this.kit;
    const w = ctx.physics.world;
    const q = K.rotQ;
    const fixed = w.createRigidBody(R.RigidBodyDesc.fixed().setTranslation(K.origin.x, K.origin.y, K.origin.z).setRotation({ x: q.x, y: q.y, z: q.z, w: q.w }));
    this.fixed = fixed;
    const cuboid = (body: RAPIER.RigidBody, hx: number, hy: number, hz: number, x: number, y: number, z: number, rz = 0): number => {
      _q.setFromAxisAngle(Z, rz);
      const d = R.ColliderDesc.cuboid(hx, hy, hz).setTranslation(x, y, z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }).setFriction(0.9).setCollisionGroups(groups(G.WORLD, G.ALL));
      const c = w.createCollider(d, body);
      ctx.physics.tag(c, { kind: 'building', material: 'metal' });
      return c.handle;
    };
    const S = this.S;
    const d0 = this.deck0;
    for (const t of this.towers) {
      const side = Math.sign(t.x);
      for (const z of [-5.6, 5.6]) t.cols.push(cuboid(fixed, 1.7, this.TH / 2, 0.5, t.x, this.TH / 2, z));
      t.cols.push(cuboid(fixed, 2.7, 2.2, 6.7, t.x, this.TH + 2.2, 0));
      // the deck under the tower + the approach ramp (static)
      cuboid(fixed, 2.4, 0.25, 4.2, side * (S / 2 + 2.2), d0 - 0.25, 0);
      const L = 30;
      const xa = side * (this.TX + 2.2);
      const xb = side * (this.TX + 2.2 + L);
      const ya = d0 - 0.25;
      const yb = Math.max(-0.4, this.ground(xb, 0)) + 0.1;
      const slope = Math.atan2(yb - ya, (xb - xa) * side);
      cuboid(fixed, (L + 0.4) / 2, 0.2, 4, (xa + xb) / 2, (ya + yb) / 2, 0, slope * side);
    }
    const span = w.createRigidBody(R.RigidBodyDesc.kinematicPositionBased().setTranslation(K.origin.x, K.origin.y, K.origin.z).setRotation({ x: q.x, y: q.y, z: q.z, w: q.w }));
    this.span = span;
    const spanCols = [cuboid(span, S / 2, 0.3, 4.2, 0, d0 - 0.35, 0), cuboid(span, S / 2, 2.6, 0.22, 0, d0 + 2.6, -4.45), cuboid(span, S / 2, 2.6, 0.22, 0, d0 + 2.6, 4.45)];
    const dmg = ctx.damage;
    if (!dmg) return;
    for (const t of this.towers) {
      K.toWorld(t.x, this.TH / 2, 0, _p);
      t.handle = dmg.register({
        kind: 'structure', material: 'metal', center: _p, half: new THREE.Vector3(2.2, this.TH / 2 + 2, 7), yaw: this.site.yaw,
        hp: CFG.lift.towerHp, colliders: t.cols, owner: this, height: this.TH + 5,
        onHit: () => {},
        onDestroyed: () => {
          t.pending = true;
        },
        onRestore: () => this.restore(),
      });
    }
    K.toWorld(0, d0 + 2, 0, _p);
    this.spanHandle = dmg.register({
      kind: 'structure', material: 'metal', center: _p, half: new THREE.Vector3(S / 2, 3, 4.6), yaw: this.site.yaw,
      hp: CFG.lift.spanHp, colliders: spanCols, owner: this, height: 8,
      onHit: () => {},
      onDestroyed: () => {
        this.pendingSpan = true;
      },
      onRestore: () => this.restore(),
    });
  }

  /** The span's frame transform (lift + tilt) → spanM; writes the segment, moves the kinematic body. */
  private pose(): void {
    const K = this.kit;
    const S = this.S;
    const M = this.spanM;
    M.makeTranslation(0, this.h, 0);
    if (this.phi !== 0) {
      // pivot on the held end (phi > 0: the −x end drops, the +x end is held)
      const hx = this.phi > 0 ? S / 2 : -S / 2;
      _m.makeTranslation(hx, this.deck0 + this.h, 0);
      _m2.makeRotationAxis(Z, this.phi);
      _m.multiply(_m2);
      _m2.makeTranslation(-hx, -(this.deck0 + this.h), 0);
      _m.multiply(_m2);
      M.premultiply(_m);
    }
    // segment frame: origin · rot · spanM · T(segC)
    const c = K.segC[this.spanSeg];
    _m.makeTranslation(K.origin.x, K.origin.y, K.origin.z).multiply(K.rot).multiply(M);
    _m2.makeTranslation(c.x, c.y, c.z);
    K.writeSeg(this.spanSeg, _m2.premultiply(_m));
    const b = this.span;
    if (b && this.ctx.physics.world.getRigidBody(b.handle)) {
      _m.decompose(_p, _q, _v);
      b.setNextKinematicTranslation({ x: _p.x, y: _p.y, z: _p.z });
      b.setNextKinematicRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w });
    }
    // counterweights ride opposite to the span (until their tower falls)
    for (const t of this.towers) {
      if (t.state !== 0) continue;
      const cc = K.segC[t.cw];
      _m.makeTranslation(K.origin.x, K.origin.y, K.origin.z).multiply(K.rot);
      _m2.makeTranslation(cc.x, cc.y - this.h, cc.z);
      K.writeSeg(t.cw, _m2.premultiply(_m));
    }
  }

  // ─────────────────────────────── control ───────────────────────────────
  get moving(): boolean {
    return this.mode === 'ok' && Math.abs(this.target - this.h) > 0.01;
  }

  get up(): boolean {
    return this.mode === 'ok' && this.h > this.H - 0.5;
  }

  raise(hold = 12): string {
    if (this.mode !== 'ok') return `error: ${this.name} is wrecked (a tower is down): cleanup restores it`;
    if (this.target !== this.H) this.raises++;
    this.target = this.H;
    this.holdT = hold;
    this.bell();
    return `🔔 ${this.name} rises: the span climbs ${this.H} m in ${Math.round(this.H / CFG.lift.speed)} s on its cables, the counterweights sinking in the towers`;
  }

  lower(): string {
    if (this.mode !== 'ok') return `error: ${this.name} is wrecked (a tower is down): cleanup restores it`;
    this.target = 0;
    this.holdT = 0;
    this.bell();
    return `🔔 ${this.name} comes down`;
  }

  toggle(): string {
    return this.target > 0 ? this.lower() : this.raise(30);
  }

  private bell(): void {
    this.flashT = 0;
    this.ctx.events.emit('swamp.lift', { key: this.key, x: this.kit.origin.x, z: this.kit.origin.z, up: this.target > 0 });
  }

  /** Blow a tower (0 = bank A, 1 = bank B; −1 = both) now. */
  blow(which = -1): boolean {
    let any = false;
    this.towers.forEach((t, i) => {
      if ((which < 0 || which === i) && t.state === 0) {
        if (t.handle) t.handle.kill();
        else t.pending = true;
        any = true;
      }
    });
    return any;
  }

  /** LOCAL centre of the crossing at deck level. */
  center(out: THREE.Vector3): THREE.Vector3 {
    return this.kit.toWorld(0, this.deck0 + this.h, 0, out);
  }

  /** Did a tower fall / the span drop. */
  get wrecked(): boolean {
    return this.mode !== 'ok';
  }

  // ─────────────────────────────── update ───────────────────────────────
  update(dt: number): void {
    if (!this.kit.cubes) return;
    const ctx = this.ctx;
    const g = 9.81;
    // a boat heading for the crossing (your airboat, a ship): up it goes, down 10 s after it passed
    const mode = String(ctx.control?.active?.mode ?? ctx.game.mode);
    if (this.mode === 'ok' && (mode === 'airboat' || mode === 'ship' || mode === 'sub')) {
      const f = ctx.control.active.focus;
      if (f) {
        this.kit.toFrame(f, _p);
        if (Math.abs(_p.x) < this.S / 2 + 10 && Math.abs(_p.z) < CFG.lift.boatReach && _p.y < this.deck0 + 1) {
          if (this.target === 0) {
            this.raise(10);
            ctx.events.emit('toast', { text: `🔔 ${this.name} lifts for you`, ms: 2000 });
          }
          this.boatT = 10;
        }
      }
    }
    if (this.boatT > 0) this.boatT -= dt;
    else if (this.holdT > 0) {
      this.holdT -= dt;
      if (this.holdT <= 0 && this.target > 0 && this.mode === 'ok') this.lower();
    }
    // tower falls
    for (const t of this.towers) {
      if (t.pending) {
        t.pending = false;
        this.fall(t);
      }
      if (t.state === 1) this.stepFall(t, dt);
      else if (t.state === 2 && t.cwV !== 0) this.stepWeight(t, dt);
    }
    if (this.pendingSpan) {
      this.pendingSpan = false;
      this.startDrop();
    }
    // the span
    let moved = false;
    if (this.mode === 'ok') {
      const d = this.target - this.h;
      if (Math.abs(d) > 0.005) {
        // ease in / out over the first / last 3 m
        const v = CFG.lift.speed * Math.min(1, 0.25 + Math.min(this.h, this.H - this.h) / 3);
        this.h += Math.sign(d) * Math.min(Math.abs(d), v * dt);
        moved = true;
      }
    } else if (this.mode === 'tilt') {
      if (this.phi !== this.phiT) {
        this.vphi += ((3 * g) / (2 * this.S)) * Math.cos(this.phi) * dt * Math.sign(this.phiT);
        this.phi += this.vphi * dt;
        if ((this.phiT > 0 && this.phi >= this.phiT) || (this.phiT < 0 && this.phi <= this.phiT)) {
          this.phi = this.phiT;
          this.vphi = 0;
          this.slam(this.phiT > 0 ? -this.S / 2 : this.S / 2);
        }
        moved = true;
      }
    } else if (this.mode === 'drop' && !this.dropped) {
      this.phi *= Math.max(0, 1 - dt * 2.5);
      if (Math.abs(this.phi) < 1e-3) this.phi = 0;
      this.vh -= g * dt;
      this.h += this.vh * dt;
      const floor = CFG.lift.bed - this.deck0 + 0.6;
      if (this.h <= floor) {
        this.h = floor;
        this.dropped = true;
        this.slam(0);
      }
      moved = true;
    }
    if (moved) this.pose();
    // warning lights flash while it moves
    if (this.lamps) {
      this.flashT += dt;
      const on = !this.moving || Math.floor(this.flashT * 2.5) % 2 === 0;
      if (on !== this.lampsOn) {
        this.lampsOn = on;
        this.lamps.visible = on;
      }
    }
  }

  /** A tower goes: it topples sideways into the bayou; its counterweight plunges; that end of the span drops. */
  private fall(t: Tower): void {
    if (t.state !== 0) return;
    t.state = 1;
    t.th = 0.04;
    t.w = 0.05;
    t.cwY = -this.h;
    t.cwV = -0.01;
    const ctx = this.ctx;
    for (const h of t.cols) ctx.physics.world.getCollider(h)?.setEnabled(false);
    const i = this.towers.indexOf(t);
    if (this.lamps) {
      for (const k of [i * 2, i * 2 + 1]) this.lamps.setMatrixAt(k, ZERO);
      this.lamps.instanceMatrix.needsUpdate = true;
    }
    try {
      this.kit.toWorld(t.x, this.TH * 0.3, 0, _p);
      ctx.fx.explosionEx?.({ position: _p, radius: 8, kind: 'secondary', nearSurface: 'ground' });
      ctx.cameraRig.shake(0.5, 1.0);
      if (this.ctx.control?.active?.focus && this.ctx.control.active.focus.distanceTo(_p) < 260) ctx.game.slowMo?.(0.4, 1.6);
    } catch (err) {
      reportError('[swamp] lift tower fall', err);
    }
    if (!this.ruinSent) {
      this.ruinSent = true;
      ctx.terrain?.giants?.markRuin(this.site.x, this.site.z, 300);
    }
    // the span: one tower left → it pivots on that one into a ramp; none left → it drops flat
    const standing = this.towers.filter((x) => x.state === 0);
    if (standing.length === 0 || this.mode === 'drop') this.startDrop();
    else if (this.mode === 'ok') {
      const held = standing[0];
      // drop of the free end from the deck (at the current lift) to the bayou bed
      const drop = this.deck0 + this.h - CFG.lift.bed - 0.4;
      const ang = Math.asin(Math.min(0.95, Math.max(0.02, drop / this.S)));
      this.mode = 'tilt';
      this.phiT = held.x > 0 ? ang : -ang;
      this.vphi = 0;
      this.target = this.h;
    }
    ctx.events.emit('toast', { text: `💥 ${this.name}: a tower goes over into the bayou${this.mode === 'tilt' ? ' and the span drops into a ramp' : ''}`, ms: 2600 });
  }

  private startDrop(): void {
    if (this.mode === 'drop') return;
    // from a tilt: it levels out as it falls (update eases phi to 0)
    this.vphi = 0;
    this.mode = 'drop';
    this.dropped = false;
    this.vh = 0;
  }

  private stepFall(t: Tower, dt: number): void {
    const g = 9.81;
    const L = this.TH * 0.55;
    t.w += ((3 * g) / (2 * L)) * Math.sin(t.th) * dt;
    t.th += t.w * dt;
    let done = false;
    if (t.th >= Math.PI / 2 - 0.08) {
      t.th = Math.PI / 2 - 0.08;
      done = true;
    }
    // rotate the tower segment about its base, tipping across the span (±z) into the water
    const K = this.kit;
    const c = K.segC[t.seg];
    _q.setFromAxisAngle(X, t.side * t.th);
    _m.makeTranslation(K.origin.x, K.origin.y, K.origin.z).multiply(K.rot);
    _m2.makeTranslation(t.x, -0.5, 0);
    _m.multiply(_m2);
    _m2.makeRotationFromQuaternion(_q);
    _m.multiply(_m2);
    _m2.makeTranslation(c.x - t.x, c.y + 0.5, c.z);
    K.writeSeg(t.seg, _m.multiply(_m2));
    this.stepWeight(t, dt);
    if (done) {
      t.state = 2;
      this.landTower(t);
    }
  }

  /** The counterweight of a fallen tower plunges into the bayou (cwY = offset from its rest place). */
  private stepWeight(t: Tower, dt: number): void {
    if (t.cwV === 0) return;
    const K = this.kit;
    const c = K.segC[t.cw];
    const floor = CFG.lift.bed + 3 - c.y;
    t.cwV -= 9.81 * dt;
    t.cwY += t.cwV * dt;
    if (t.cwY <= floor) {
      t.cwY = floor;
      t.cwV = 0;
      K.toWorld(t.x, 0, 0, _p);
      this.ctx.fx.splash?.({ position: _p.setY(CONFIG.world.waterLevel), velocity: _v.set(0, -14, 0), size: 6 });
    }
    _m.makeTranslation(K.origin.x, K.origin.y, K.origin.z).multiply(K.rot);
    _m2.makeTranslation(c.x, c.y + t.cwY, c.z);
    K.writeSeg(t.cw, _m2.premultiply(_m));
  }

  /** The tower hits the water: splash line, crush along it, shake. */
  private landTower(t: Tower): void {
    const ctx = this.ctx;
    const K = this.kit;
    try {
      for (let k = 1; k <= 5; k++) {
        K.toWorld(t.x, 0, t.side * this.TH * (k / 5) * 0.95, _p);
        _p.y = CONFIG.world.waterLevel;
        ctx.fx.splash?.({ position: _p, velocity: _v.set(0, -18, 0), size: 5 + k });
        ctx.damage?.apply({ position: _p.clone(), radius: 8, impulse: 30, kind: 'impact', source: 'swamp.lift', falloff: 'smooth' });
      }
      ctx.cameraRig.shake(0.7, 1.2);
    } catch (err) {
      reportError('[swamp] lift tower land', err);
    }
  }

  /** The span (or its free end, at frame x) hits the water. */
  private slam(x: number): void {
    const ctx = this.ctx;
    try {
      for (let k = -1; k <= 1; k++) {
        this.kit.toWorld(x === 0 ? (k * this.S) / 3 : x, 0, k * 3, _p);
        _p.y = CONFIG.world.waterLevel;
        ctx.fx.splash?.({ position: _p, velocity: _v.set(0, -16, 0), size: 9 });
      }
      this.kit.toWorld(x, 0, 0, _p);
      ctx.damage?.apply({ position: _p.clone(), radius: 10, impulse: 40, kind: 'impact', source: 'swamp.lift', falloff: 'smooth' });
      ctx.cameraRig.shake(0.6, 1.0);
    } catch (err) {
      reportError('[swamp] lift span slam', err);
    }
  }

  shift(dx: number, dz: number): void {
    this.kit.shift(dx, dz);
  }

  restore(): void {
    for (const t of this.towers) {
      t.state = 0;
      t.th = 0;
      t.w = 0;
      t.cwY = 0;
      t.cwV = 0;
      t.pending = false;
      for (const h of t.cols) this.ctx.physics.world.getCollider(h)?.setEnabled(true);
    }
    this.mode = 'ok';
    this.h = 0;
    this.target = 0;
    this.phi = 0;
    this.vphi = 0;
    this.vh = 0;
    this.dropped = false;
    this.pendingSpan = false;
    this.ruinSent = false;
    this.kit.restoreAll();
    if (this.lamps) {
      this.lamps.removeFromParent();
      this.lamps.dispose();
      this.lamps = null;
      this.buildLamps();
    }
    this.pose();
  }

  setHidden(on: boolean): void {
    this.kit.setHidden(on);
    if (this.lamps) this.lamps.visible = !on;
  }

  info(): string {
    const st = this.mode === 'ok' ? (this.h < 0.3 ? 'down (cars cross)' : this.up ? 'UP (boats pass)' : `${this.h > this.target ? 'lowering' : 'rising'} ${this.h.toFixed(1)} m`) : this.mode === 'tilt' ? 'WRECKED: the span hangs as a ramp into the bayou' : 'WRECKED: the span lies in the bayou';
    return `🌉 ${this.name} (${this.site.key}) · lift bridge over a ${Math.round(this.site.chanW * 2)} m bayou · span ${Math.round(this.S)} m, lifts ${this.H} m · ${st} · towers standing ${this.towers.filter((t) => t.state === 0).length}/2 · raised ${this.raises}×`;
  }

  view(): { x: number; z: number; heading: number; agl: number } {
    // on the bank-A approach, looking along the span
    const s = this.site;
    const ux = Math.cos(s.yaw);
    const uz = -Math.sin(s.yaw);
    const d = this.TX + 40;
    const cx = s.x + ux * s.off;
    const cz = s.z + uz * s.off;
    const x = cx - ux * d;
    const z = cz - uz * d;
    const heading = ((Math.atan2(ux, -uz) * 180) / Math.PI + 360) % 360;
    return { x, z, heading, agl: 1 };
  }

  dispose(): void {
    const dmg = [...this.towers.map((t) => t.handle), this.spanHandle];
    for (const h of dmg) {
      if (!h) continue;
      try {
        h.unregister();
      } catch {
        /* gone */
      }
    }
    for (const t of this.towers) t.handle = null;
    this.spanHandle = null;
    const w = this.ctx.physics.world;
    for (const b of [this.fixed, this.span]) if (b && w.getRigidBody(b.handle)) w.removeRigidBody(b);
    this.fixed = null;
    this.span = null;
    this.lamps?.removeFromParent();
    this.lamps?.dispose();
    this.lamps = null;
    this.kit.dispose();
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** B10-b: a bayou lift bridge starts rising (up) / lowering (LOCAL x / z). */
    'swamp.lift': { key: string; x: number; z: number; up: boolean };
  }
}
