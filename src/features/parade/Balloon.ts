import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { BodyInterpolator, G, RAPIER, groups } from '../../core/Physics';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { DamageHit, DestructibleHandle } from '../damage/types';
import { balloonGeometry, collisionBalls, shapeStats, type BalloonDef } from './BalloonModels';
import { DRAPE_N, cloneVinyl, type VinylUniforms } from './BalloonMaterial';
import { PARADE } from './config';

export type BalloonState = 'held' | 'free' | 'drape' | 'gone';
/** Rope states: held by a handler · dangling (cut / let go: hangs from the balloon) · lifted (a handler rides it) ·
 *  the player holds it · gone (cut at the balloon). */
export const enum Rope {
  Held = 0,
  Dangling = 1,
  Lifted = 2,
  Player = 3,
  Gone = 4,
}

const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _n = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _qi = new THREE.Quaternion();
const _rt = { x: 0, y: 0, z: 0 };
const _rv = { x: 0, y: 0, z: 0 };
const _ra = { x: 0, y: 0, z: 0 };
const _rq = { x: 0, y: 0, z: 0, w: 1 };
const _imp = { x: 0, y: 0, z: 0 };
const _pt = { x: 0, y: 0, z: 0 };
const _com = { x: 0, y: 0, z: 0 };
const _down = new THREE.Vector3(0, -1, 0);
const _up = new THREE.Vector3(0, 1, 0);
const _o = new THREE.Vector3();

/**
 * T8-N02 · one giant balloon: a merged lobe mesh (one draw call, its own vinyl uniforms), one dynamic Rapier body (ball
 * colliders on the biggest lobes; buoyancy = weight × lift × P, air damping, wind drag), N ropes as soft constraints
 * to anchors the parade writes every step (the handlers' hands), pressure P with up to 24 holes (leak + thrust at the
 * hole: wild flights), pop, drape (the empty skin falls onto a 12 × 12 height grid sampled under it once), Puff's
 * puffing. Origin-safe: the body / mesh are shifted by core; anchors are rewritten each step; the drape grid is shifted.
 */
export class Balloon {
  readonly mesh: THREE.Mesh;
  readonly u: VinylUniforms;
  private readonly mat: THREE.MeshStandardMaterial;
  body: RAPIER.RigidBody | null = null;
  private readonly interp = new BodyInterpolator();
  state: BalloonState = 'held';
  P = 1;
  readonly radius: number;
  readonly cy: number;
  readonly area: number;
  // ropes (SoA)
  readonly ropes: number;
  readonly ropeState: Uint8Array;
  /** LOCAL anchor (hands) written by the parade. */
  readonly ax: Float32Array;
  readonly ay: Float32Array;
  readonly az: Float32Array;
  /** Body-local attach point on the bottom ring. */
  readonly bx: Float32Array;
  readonly by: Float32Array;
  readonly bz: Float32Array;
  readonly len: Float32Array;
  /** LOCAL world attach point (updated in update()). */
  readonly wx: Float32Array;
  readonly wy: Float32Array;
  readonly wz: Float32Array;
  /** Rope tension last step (N). */
  readonly tension: Float32Array;
  /** Extra rope length (the team lost its grip: +8 m). */
  slack = 0;
  sway = 1;
  // holes (SoA, body-local)
  holes = 0;
  readonly hx: Float32Array;
  readonly hy: Float32Array;
  readonly hz: Float32Array;
  readonly hnx: Float32Array;
  readonly hny: Float32Array;
  readonly hnz: Float32Array;
  readonly hs: Float32Array;
  /** Puff: 0 normal → 1 puffed (scale ×2, spines out); `puffT` animates. */
  puffed = false;
  private puffK = 0;
  private puffAt = -1;
  drapeT = 0;
  private dmg: DestructibleHandle | null = null;
  private colliders: RAPIER.Collider[] = [];
  /** Seconds since free (ceiling + slow leak). */
  freeT = 0;
  baseY = 0;
  /** Called with (rope index) when a handler loses grip because the tension is too high. */
  onGripLost: ((rope: number) => void) | null = null;
  /** Called on a hit (D01) with the hole size opened (0 = a Puff puff / a pop). */
  onHit: ((size: number, pop: boolean, at: THREE.Vector3, kind: string) => void) | null = null;
  /** Called once when it turns into a drape (popped = it burst). */
  onDrape: ((popped: boolean) => void) | null = null;
  /** Fresh hole (for the confetti / hiss). */
  lastHoleAt = 0;
  scale = 1;
  readonly center = new THREE.Vector3();
  readonly velocity = new THREE.Vector3();
  private glowTarget = 0.2;
  /** Game time of this balloon (s). */
  time = 0;
  /** Yaw the held balloon turns toward (the route). */
  faceYaw = 0;
  /** The parade has handled the moment it broke free. */
  freeHandled = false;
  /** Stable id (audio maps). */
  readonly key: string;
  /** A pop requested inside a D01 callback: done on the next update. */
  private popPending = false;

  constructor(
    private readonly ctx: GameContext,
    readonly def: BalloonDef,
    baseMat: THREE.MeshStandardMaterial,
    low: boolean,
    readonly index: number,
    nRopes: number,
  ) {
    const st = shapeStats(def);
    this.radius = st.radius;
    this.cy = st.cy;
    this.area = st.area;
    const m = cloneVinyl(baseMat);
    this.mat = m.mat;
    this.u = m.u;
    this.mesh = new THREE.Mesh(balloonGeometry(def, low), this.mat);
    this.mesh.name = `parade.${def.id}`;
    this.key = `${def.id}:${this.mesh.id}`;
    this.mesh.userData.owner = 'parade';
    this.mesh.castShadow = !low;
    this.mesh.receiveShadow = false;
    this.ropes = nRopes;
    const f = () => new Float32Array(nRopes);
    this.ropeState = new Uint8Array(nRopes);
    this.ax = f();
    this.ay = f();
    this.az = f();
    this.bx = f();
    this.by = f();
    this.bz = f();
    this.len = f();
    this.wx = f();
    this.wy = f();
    this.wz = f();
    this.tension = f();
    const H = PARADE.balloon.maxHoles;
    this.hx = new Float32Array(H);
    this.hy = new Float32Array(H);
    this.hz = new Float32Array(H);
    this.hnx = new Float32Array(H);
    this.hny = new Float32Array(H);
    this.hnz = new Float32Array(H);
    this.hs = new Float32Array(H);
  }

  /** Spawn the body at a LOCAL position (rope ring), facing yaw. */
  spawn(x: number, y: number, z: number, yaw: number): void {
    const ctx = this.ctx;
    this.removeBody();
    this.state = 'held';
    this.P = 1;
    this.holes = 0;
    this.puffed = false;
    this.puffK = 0;
    this.puffAt = -1;
    this.popPending = false;
    this.drapeT = 0;
    this.slack = 0;
    this.sway = 1;
    this.freeT = 0;
    this.freeHandled = false;
    this.scale = 1;
    this.baseY = y - this.def.rope;
    this.u.uP.value = 1;
    this.u.uSpine.value = 0;
    this.u.uDrape.value = 0;
    this.u.uDrapeT.value = 0;
    this.u.uFade.value = 1;
    this.mesh.scale.setScalar(1);
    this.mesh.castShadow = !(ctx.quality.isMobile || ctx.quality.level === 'low');
    this.ropeState.fill(Rope.Held);
    _q.setFromAxisAngle(_up, yaw);
    try {
      const body = ctx.physics.world.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic()
          .setTranslation(x, y, z)
          .setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w })
          .setLinearDamping(PARADE.balloon.linDamp)
          .setAngularDamping(PARADE.balloon.angDamp + 0.6),
      );
      const balls = collisionBalls(this.def, 4);
      let vol = 0;
      for (const b of balls) vol += b.r ** 3;
      for (const b of balls) {
        const c = ctx.physics.world.createCollider(
          RAPIER.ColliderDesc.ball(b.r)
            .setTranslation(b.x, b.y, b.z)
            .setMass((this.def.mass * b.r ** 3) / vol)
            .setFriction(0.4)
            .setRestitution(0.55)
            .setCollisionGroups(groups(G.DEBRIS, G.ALL & ~G.NPC)),
          body,
        );
        ctx.physics.tag(c, { kind: 'misc', material: 'plastic', data: { parade: this.def.id } });
        this.colliders.push(c);
      }
      ctx.physicsBudget.track(body, { owner: 'parade', priority: Infinity, onRemove: () => this.lostBody() });
      this.body = body;
      this.interp.reset(body);
    } catch {
      this.body = null;
    }
    this.mesh.position.set(x, y, z);
    this.mesh.quaternion.copy(_q);
    this.mesh.updateMatrix();
    this.register();
  }

  private lostBody(): void {
    this.body = null;
    this.colliders.length = 0;
    if (this.state === 'held' || this.state === 'free') this.startDrape(false);
  }

  private register(): void {
    const D = this.ctx.damage;
    if (!D) return;
    this.dmg?.unregister();
    this.center.copy(this.mesh.position);
    this.center.y += this.cy;
    this.dmg = D.register({
      kind: 'misc', material: 'soft', center: this.center, radius: this.radius * 0.8, hp: Infinity, owner: this,
      colliders: this.colliders.map((c) => c.handle), height: this.def.height,
      onHit: (_h, hit) => this.hit(hit),
    });
  }

  // ─────────────────────────────── hits ───────────────────────────────
  private hit(hit: DamageHit): void {
    if (this.state === 'drape' || this.state === 'gone') return;
    const inp = hit.input;
    if (inp.source === 'parade') return;
    const k = inp.kind;
    const B = PARADE.balloon;
    let size = 0;
    let pop = false;
    if (k === 'explosion') {
      const d = _v.copy(inp.position).distanceTo(this.center);
      if (inp.radius >= B.popRadius && d < this.radius * 1.2) pop = true;
      else size = Math.min(1.2, 0.6 * Math.max(0.4, hit.falloff));
    } else if (k === 'beam' || k === 'lava') pop = true;
    else if (k === 'bullet') size = 0.05;
    else if (k === 'impact' || k === 'crush') {
      const v = inp.velocity ? inp.velocity.length() : 0;
      size = inp.source?.startsWith('hero') ? 0.4 : Math.min(0.9, 0.15 + v * 0.01 + inp.impulse * 0.004);
    } else if (k === 'fire') size = 0.25;
    else if (k === 'electric') size = 0.1;
    else size = 0.1;
    const at = hit.point.lengthSq() > 0 ? hit.point : inp.position;
    // Puff: the first hit puffs it, the next one pops it
    if (this.def.id === 'puff') {
      if (!this.puffed) {
        this.puffed = true;
        this.puffAt = this.time;
        this.onHit?.(0, false, at, 'puff');
        return;
      }
      if (this.time - this.puffAt > 0.5) {
        this.onHit?.(0, true, at, 'puffpop');
        this.popPending = true;
        return;
      }
      return;
    }
    if (pop) {
      this.onHit?.(0, true, at, k);
      this.popPending = true;
      return;
    }
    this.addHole(at, size);
    this.onHit?.(size, false, at, k);
  }

  /** Open a hole at a LOCAL point (snapped to the skin from the centre of buoyancy), size 0.05 … 1.2. */
  addHole(at: THREE.Vector3, size: number): void {
    if (this.state === 'drape' || this.state === 'gone') return;
    const H = PARADE.balloon.maxHoles;
    let i = this.holes;
    if (i >= H) {
      // merge into the smallest
      let mi = 0;
      for (let j = 1; j < H; j++) if (this.hs[j] < this.hs[mi]) mi = j;
      this.hs[mi] += size;
      return;
    }
    this.holes++;
    // body-local
    this.mesh.matrixWorld.decompose(_o, _q, _w);
    _qi.copy(_q).invert();
    _v.copy(at).sub(this.mesh.position).applyQuaternion(_qi);
    _n.set(_v.x, _v.y - this.cy, _v.z);
    const l = _n.length() || 1;
    _n.multiplyScalar(1 / l);
    // snap to the skin (roughly the bounding radius × 0.6)
    const r = Math.min(l, this.radius * 0.7);
    this.hx[i] = _n.x * r;
    this.hy[i] = this.cy + _n.y * r;
    this.hz[i] = _n.z * r;
    this.hnx[i] = _n.x;
    this.hny[i] = _n.y;
    this.hnz[i] = _n.z;
    this.hs[i] = size;
    this.lastHoleAt = this.time;
  }

  /** The world point + outward normal of hole i → out / n (LOCAL). */
  holeWorld(i: number, out: THREE.Vector3, n: THREE.Vector3): void {
    out.set(this.hx[i] * this.scale, this.hy[i] * this.scale, this.hz[i] * this.scale).applyQuaternion(this.mesh.quaternion).add(this.mesh.position);
    n.set(this.hnx[i], this.hny[i], this.hnz[i]).applyQuaternion(this.mesh.quaternion);
  }

  holeSize(): number {
    let s = 0;
    for (let i = 0; i < this.holes; i++) s += this.hs[i];
    return s;
  }

  /** Burst at once (the skin falls). */
  pop(): void {
    if (this.state === 'drape' || this.state === 'gone') return;
    this.P = 0;
    this.startDrape(true);
  }

  /** Cut every rope (they hang from the balloon); the balloon rises if it no longer has enough held. */
  cutAll(): number {
    let n = 0;
    for (let i = 0; i < this.ropes; i++) if (this.ropeState[i] === Rope.Held || this.ropeState[i] === Rope.Player) {
      this.ropeState[i] = Rope.Dangling;
      n++;
    }
    return n;
  }

  heldCount(): number {
    let n = 0;
    for (let i = 0; i < this.ropes; i++) if (this.ropeState[i] === Rope.Held || this.ropeState[i] === Rope.Player) n++;
    return n;
  }

  // ─────────────────────────────── drape ───────────────────────────────
  private startDrape(popped: boolean): void {
    const ctx = this.ctx;
    if (this.state === 'drape') return;
    this.state = 'drape';
    this.drapeT = 0;
    // freeze the mesh where it is, sample the ground under it
    const p = this.mesh.position;
    _v.set(0, this.cy * this.scale, 0).applyQuaternion(this.mesh.quaternion).add(p);
    this.u.uDrapeC.value.copy(_v);
    const half = this.radius * this.scale * 1.5 + 2;
    const step = (half * 2) / (DRAPE_N - 1);
    this.u.uGridMin.value.set(_v.x - half, _v.z - half);
    this.u.uGridStep.value = step;
    const grid = this.u.uGrid.value;
    const top = _v.y + this.radius * 2 + 10;
    for (let j = 0; j < DRAPE_N; j++) {
      for (let i = 0; i < DRAPE_N; i++) {
        const x = _v.x - half + i * step, z = _v.z - half + j * step;
        let h = -1e4;
        _w.set(x, top, z);
        try {
          const hit = this.body
            ? ctx.physics.raycast(_w, _down, top + 400, groups(G.ALL, G.WORLD | G.PARKED | G.PROP | G.PLAYER), this.body)
            : ctx.physics.raycast(_w, _down, top + 400, groups(G.ALL, G.WORLD | G.PARKED | G.PROP | G.PLAYER));
          if (hit) h = top - hit.toi;
        } catch {
          /* physics */
        }
        let gy = 0;
        try {
          gy = ctx.world.groundHeightAt(x, z);
        } catch {
          /* world */
        }
        grid[j * DRAPE_N + i] = Math.max(h, gy);
      }
    }
    this.u.uDrape.value = 1;
    this.u.uP.value = Math.min(this.u.uP.value, 0.45);
    this.mesh.castShadow = false;
    this.removeBody();
    for (let i = 0; i < this.ropes; i++) if (this.ropeState[i] !== Rope.Gone) this.ropeState[i] = Rope.Dangling;
    this.onDrape?.(popped);
  }

  // ─────────────────────────────── per step ───────────────────────────────
  fixedUpdate(dt: number): void {
    const b = this.body;
    if (!b || (this.state !== 'held' && this.state !== 'free')) return;
    const B = PARADE.balloon;
    const m = b.mass();
    b.translation(_rt as RAPIER.Vector);
    b.linvel(_rv as RAPIER.Vector);
    b.angvel(_ra as RAPIER.Vector);
    b.rotation(_rq as RAPIER.Rotation);
    _q.set(_rq.x, _rq.y, _rq.z, _rq.w);
    b.worldCom(_com as RAPIER.Vector);
    const cx = _com.x, cyw = _com.y, cz = _com.z;
    // ── buoyancy, wind ──
    let lift = B.lift * (0.45 + 0.55 * Math.max(0, this.P)) * (this.puffed ? 1.15 : 1);
    if (this.state === 'free') {
      this.freeT += dt;
      this.P = Math.max(0, this.P - B.freeLeak * dt);
      if (_rt.y - this.baseY > B.ceiling) lift = Math.min(lift, 1);
    }
    const W = GLOBAL_UNIFORMS.uWind.value;
    const wk = B.windK * this.area * this.P * dt * (this.state === 'held' ? this.sway : 1.6);
    _imp.x = (W.x - _rv.x) * wk;
    _imp.y = m * 9.81 * (lift - 1) * dt;
    _imp.z = (W.z - _rv.z) * wk;
    b.applyImpulse(_imp, true);
    // ── holes: leak + thrust out of each hole (the jet pushes the balloon the other way) ──
    if (this.holes) {
      let s = 0;
      for (let i = 0; i < this.holes; i++) s += this.hs[i];
      this.P = Math.max(0, this.P - s * B.leak * dt);
      const kP = Math.min(1, this.P * 1.6);
      for (let i = 0; i < this.holes; i++) {
        _n.set(this.hnx[i], this.hny[i], this.hnz[i]).applyQuaternion(_q);
        _v.set(this.hx[i], this.hy[i], this.hz[i]).applyQuaternion(_q);
        const f = this.hs[i] * B.thrust * B.wild * kP * (m / 1200) * dt;
        _imp.x = -_n.x * f;
        _imp.y = -_n.y * f;
        _imp.z = -_n.z * f;
        _pt.x = _rt.x + _v.x;
        _pt.y = _rt.y + _v.y;
        _pt.z = _rt.z + _v.z;
        b.applyImpulseAtPoint(_imp, _pt, true);
      }
      // a holed balloon flies loose: less air damping, spins
      b.setLinearDamping(B.linDamp * 0.35);
      b.setAngularDamping(B.angDamp);
    }
    // ── ropes ──
    let held = 0;
    for (let i = 0; i < this.ropes; i++) {
      const s = this.ropeState[i];
      this.tension[i] = 0;
      if (s !== Rope.Held && s !== Rope.Player) continue;
      held++;
      _v.set(this.bx[i], this.by[i], this.bz[i]).applyQuaternion(_q);
      const px = _rt.x + _v.x, py = _rt.y + _v.y, pz = _rt.z + _v.z;
      const dx = this.ax[i] - px, dy = this.ay[i] - py, dz = this.az[i] - pz;
      const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
      const L = this.len[i] + this.slack;
      if (d <= L || d < 1e-3) continue;
      const ux = dx / d, uy = dy / d, uz = dz / d;
      // point velocity v + ω × r (r from the COM)
      const rx = px - cx, ry = py - cyw, rz = pz - cz;
      const vx = _rv.x + _ra.y * rz - _ra.z * ry;
      const vy = _rv.y + _ra.z * rx - _ra.x * rz;
      const vz = _rv.z + _ra.x * ry - _ra.y * rx;
      const vAway = -(vx * ux + vy * uy + vz * uz);
      let T = B.ropeK * m * (d - L) + B.ropeC * m * Math.max(0, vAway) * 0.25;
      T = Math.min(T, B.gripN * 3);
      this.tension[i] = T;
      if (T > B.gripN * (m / 1400) * (s === Rope.Player ? 3 : 1) && this.holes) {
        // the jet tears the rope out of their hands
        this.ropeState[i] = Rope.Dangling;
        this.onGripLost?.(i);
        continue;
      }
      _imp.x = ux * T * dt;
      _imp.y = uy * T * dt;
      _imp.z = uz * T * dt;
      _pt.x = px;
      _pt.y = py;
      _pt.z = pz;
      b.applyImpulseAtPoint(_imp, _pt, true);
    }
    // ── stay upright (lift above the ring) and face along the route while held ──
    _w.set(0, 1, 0).applyQuaternion(_q);
    const kr = m * (this.holes ? 0.6 : 3) * dt * (this.state === 'held' ? 1 : 0.5);
    _imp.x = -_w.z * kr;
    _imp.y = 0;
    _imp.z = _w.x * kr;
    if (this.state === 'held' && !this.holes) {
      _n.set(0, 0, 1).applyQuaternion(_q);
      let dy = this.faceYaw - Math.atan2(_n.x, _n.z);
      while (dy > Math.PI) dy -= Math.PI * 2;
      while (dy < -Math.PI) dy += Math.PI * 2;
      _imp.y = (dy * 0.6 - _ra.y * 1.5) * m * 4 * dt;
    }
    b.applyTorqueImpulse(_imp, true);
    // free once too few ropes are held
    if (this.state === 'held' && held < this.ropes * PARADE.team.freeShare) {
      this.state = 'free';
      this.freeT = 0;
      b.setLinearDamping(B.linDamp * 0.5);
    }
    if (this.P < B.drapeP) this.startDrape(false);
  }

  postStep(): void {
    if (this.body) this.interp.capture(this.body);
  }

  /** Per frame: interpolate, write uniforms, attach points, D01 pose. dt = game dt. */
  update(dt: number, alpha: number): void {
    const u = this.u;
    this.time += dt;
    if (this.popPending) {
      this.popPending = false;
      this.pop();
    }
    if (this.state === 'drape') {
      this.drapeT += dt;
      u.uDrapeT.value = Math.min(this.drapeT, PARADE.balloon.drapeFall);
      u.uP.value = Math.max(0, u.uP.value - dt * 1.5);
      return;
    }
    if (!this.body || this.state === 'gone') return;
    this.interp.apply(this.mesh, alpha);
    // Puff's puff (scale ×2 in 0.6 s, spines out)
    if (this.puffed && this.puffK < 1) {
      this.puffK = Math.min(1, this.puffK + dt / PARADE.puff.inflateS);
      const e = 1 - Math.pow(1 - this.puffK, 3);
      this.scale = 1 + (PARADE.puff.inflate - 1) * e * (1 + 0.12 * Math.sin(this.puffK * 18) * (1 - this.puffK));
      u.uSpine.value = e;
    }
    this.mesh.scale.setScalar(this.scale);
    u.uP.value += (Math.max(0.02, this.P) - u.uP.value) * Math.min(1, dt * 6);
    u.uWob.value = this.sway - 1 + (this.state === 'free' ? 0.5 : 0);
    // glow: brighter at night
    u.uGlow.value += (this.glowTarget - u.uGlow.value) * Math.min(1, dt * 2);
    // attach points (LOCAL world)
    const q = this.mesh.quaternion, p = this.mesh.position;
    for (let i = 0; i < this.ropes; i++) {
      _v.set(this.bx[i] * this.scale, this.by[i] * this.scale, this.bz[i] * this.scale).applyQuaternion(q).add(p);
      this.wx[i] = _v.x;
      this.wy[i] = _v.y;
      this.wz[i] = _v.z;
    }
    this.center.set(0, this.cy * this.scale, 0).applyQuaternion(q).add(p);
    const b = this.body;
    b.linvel(_rv as RAPIER.Vector);
    this.velocity.set(_rv.x, _rv.y, _rv.z);
    this.dmg?.setPose(this.center);
  }

  setGlow(k: number): void {
    this.glowTarget = k;
  }

  /** Floating origin: the drape grid / centre are world-space uniforms. Bodies + the mesh are moved by core. */
  shift(dx: number, dz: number): void {
    const u = this.u;
    u.uDrapeC.value.x -= dx;
    u.uDrapeC.value.z -= dz;
    u.uGridMin.value.x -= dx;
    u.uGridMin.value.y -= dz;
    for (let i = 0; i < this.ropes; i++) {
      this.ax[i] -= dx;
      this.az[i] -= dz;
      this.wx[i] -= dx;
      this.wz[i] -= dz;
    }
  }

  private removeBody(): void {
    const b = this.body;
    this.body = null;
    this.colliders.length = 0;
    this.dmg?.unregister();
    this.dmg = null;
    if (!b) return;
    try {
      this.ctx.physicsBudget.untrack(b);
    } catch {
      /* budget */
    }
    if (this.ctx.physics.world.getRigidBody(b.handle)) this.ctx.physics.removeBody(b);
  }

  /** Teleport a held balloon (the loop: back to the start). */
  teleport(x: number, y: number, z: number, yaw: number): void {
    const b = this.body;
    if (!b) return;
    _q.setFromAxisAngle(_up, yaw);
    b.setTranslation({ x, y, z }, true);
    b.setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }, true);
    b.setLinvel({ x: 0, y: 0, z: 0 }, true);
    b.setAngvel({ x: 0, y: 0, z: 0 }, true);
    this.interp.reset(b);
    this.mesh.position.set(x, y, z);
    this.mesh.quaternion.copy(_q);
  }

  remove(): void {
    this.removeBody();
    this.state = 'gone';
    this.mesh.removeFromParent();
  }

  dispose(): void {
    this.remove();
    this.mat.dispose();
  }
}
