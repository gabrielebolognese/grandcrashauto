import * as THREE from 'three';
import { G, RAPIER, groups } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { CELL, RAMP } from '../../fx/textures';
import { fxKit } from '../heavy/fxkit';
import { CIRCUS } from './config';
import { L, floorBelow } from './layout';
import { makeCanvasMaterial, type CanvasUniforms } from './TentMaterial';

const NSUP = 4 + 24;
const KC = 20; // kite body centre above the ring (m)
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _rt = { x: 0, y: 0, z: 0 };
const _rq = { x: 0, y: 0, z: 0, w: 1 };
const _rv = { x: 0, y: 0, z: 0 };
const _f = { x: 0, y: 0, z: 0 };
const _up = new THREE.Vector3(0, 1, 0);
const _rel = new THREE.Vector3();

export type TentState = 'up' | 'down' | 'kite' | 'caught';

const smax = (a: number, b: number, k: number) => {
  const m = Math.max(a, b);
  return m + k * Math.log(Math.exp((a - m) / k) + Math.exp((b - m) / k));
};

/**
 * T8-N03 · THE BIG TOP's canvas: one grid mesh (NS segments × rings: a staked side wall, the eave, the roof up to a
 * crown sagging between 4 king-pole peaks) driven by a POLE-AND-ROPE model, not cloth: every vertex blends its rest
 * pose and its fallen pose (draped over the bleachers / band stand / ring) by its support = weighted heights of up to
 * 2 king poles + 2 side poles, each a damped spring (overshoot + wobble when a pole goes). Burn field (NS × rings):
 * cells ignite, climb the stripes (red dye burns faster), char, glow, hole through and drop their support. Lift (jet
 * wake, blasts) bellies the roof up; past the threshold the 24 guy ropes snap in order and the canvas flies off as a
 * KITE (one Rapier ball, wind + decaying lift + drag) until it drapes over the first tall thing (the ferris wheel).
 */
export class Tent {
  readonly root = new THREE.Group();
  readonly mesh: THREE.Mesh;
  private geo: THREE.BufferGeometry;
  private mat: THREE.MeshStandardMaterial;
  readonly u: CanvasUniforms;
  readonly NS: number;
  readonly NR: number;
  readonly NV: number;
  private rest: Float32Array;
  private fall: Float32Array;
  private sParam: Float32Array; // 0 eave .. 1 crown, < 0 wall
  private phi: Float32Array;
  private kA: Uint8Array;
  private kB: Uint8Array;
  private wA: Float32Array;
  private sC: Uint8Array;
  private sD: Uint8Array;
  private wC: Float32Array;
  private share: Float32Array;
  private burnV: Float32Array;
  /** Support springs: height (1 up, 0 down), velocity, target. */
  readonly h = new Float32Array(NSUP);
  private hv = new Float32Array(NSUP);
  readonly ht = new Float32Array(NSUP);
  /** Cells: burnt 0..1 (1 = hole), burning 0/1, char 0..1. */
  readonly cells: number;
  readonly burnt: Float32Array;
  readonly burning: Uint8Array;
  private char: Float32Array;
  private red: Uint8Array;
  private tex: THREE.DataTexture;
  private texData: Uint8Array;
  private texDirty = true;
  private burnT = 0;
  burningCount = 0;
  burntShare = 0;
  /** Roof lift (0..~1.2) and its source direction (site frame xz). */
  lift = 0;
  private liftDx = 0;
  private liftDz = 1;
  state: TentState = 'up';
  /** Rope snap sequence: next index into `snapOrder` and its timer. */
  readonly ropes = new Uint8Array(24); // 0 intact, 1 cut (pole sags), 2 snapped (kite / blown)
  private snapOrder: number[] = [];
  private snapping = -1;
  private snapT = 0;
  private collapseT = -1;
  private dirty = true;
  private clock = 0;
  /** Kite body + its drape factor. */
  body: RAPIER.RigidBody | null = null;
  private kiteLift = 0;
  private drape = 0;
  private kiteDirX = 0;
  private kiteDirZ = 1;
  private kiteAge = 0;
  private slowT = 0;
  plumeDone = false;
  /** Hooks the site listens to. */
  onSnap: ((i: number) => void) | null = null;
  onCollapse: ((why: string) => void) | null = null;
  onKite: (() => void) | null = null;
  onCaught: ((what: string) => void) | null = null;
  onRip: ((x: number, y: number, z: number) => void) | null = null;
  /** The ferris wheel hub (LOCAL) the kite looks for, set by the site every frame. */
  catchAt: THREE.Vector3 | null = null;
  /** Is the Globe still on its stand (the fallen canvas drapes over it). */
  globeHere = true;
  readonly pos: Float32Array;
  private nor: Float32Array;

  constructor(
    private ctx: GameContext,
    low: boolean,
  ) {
    const T = CIRCUS.tent;
    const NS = (this.NS = low ? T.segLow : T.segHigh);
    const NR = (this.NR = low ? T.ringsLow : T.ringsHigh);
    const W = NS + 1;
    const NV = (this.NV = W * NR + 1);
    this.rest = new Float32Array(NV * 3);
    this.fall = new Float32Array(NV * 3);
    this.sParam = new Float32Array(NV);
    this.phi = new Float32Array(NV);
    this.kA = new Uint8Array(NV);
    this.kB = new Uint8Array(NV);
    this.wA = new Float32Array(NV);
    this.sC = new Uint8Array(NV);
    this.sD = new Uint8Array(NV);
    this.wC = new Float32Array(NV);
    this.share = new Float32Array(NV);
    this.burnV = new Float32Array(NV);
    this.pos = new Float32Array(NV * 3);
    this.nor = new Float32Array(NV * 3);
    const uv = new Float32Array(NV * 2);
    const roofRings = NR - 3;
    const eaveV = 2 / (NR - 1);
    for (let j = 0; j < NR; j++) {
      for (let i = 0; i <= NS; i++) {
        const v = j * W + i;
        const phi = (i / NS) * Math.PI * 2;
        let r: number, y: number, s: number;
        if (j <= 2) {
          r = L.tentR;
          y = (L.eaveH * j) / 2;
          s = j === 2 ? 0 : -1 + j * 0.5;
        } else {
          s = (j - 2) / roofRings;
          r = L.tentR + (3 - L.tentR) * s;
          y = this.roofY(Math.sin(phi) * r, Math.cos(phi) * r, s);
        }
        const x = Math.sin(phi) * r, z = Math.cos(phi) * r;
        this.setRest(v, x, y, z, s, phi);
        uv[v * 2] = i / NS;
        uv[v * 2 + 1] = j / (NR - 1);
      }
    }
    // crown centre
    const c = NV - 1;
    this.setRest(c, 0, L.topH - 3.2, 0, 1, 0);
    uv[c * 2] = 0.5;
    uv[c * 2 + 1] = 1;
    // indices
    const idx: number[] = [];
    for (let j = 0; j < NR - 1; j++)
      for (let i = 0; i < NS; i++) {
        const a = j * W + i, b = a + 1, cc = a + W, d = cc + 1;
        idx.push(a, b, cc, b, d, cc);
      }
    for (let i = 0; i < NS; i++) {
      const a = (NR - 1) * W + i;
      idx.push(a, a + 1, c);
    }
    this.geo = new THREE.BufferGeometry();
    this.pos.set(this.rest);
    const pa = new THREE.BufferAttribute(this.pos, 3);
    pa.setUsage(THREE.DynamicDrawUsage);
    const na = new THREE.BufferAttribute(this.nor, 3);
    na.setUsage(THREE.DynamicDrawUsage);
    this.geo.setAttribute('position', pa);
    this.geo.setAttribute('normal', na);
    this.geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    this.geo.setIndex(idx);
    this.geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 10, 0), 60);
    // burn field
    this.cells = NS * (NR - 1);
    this.burnt = new Float32Array(this.cells);
    this.burning = new Uint8Array(this.cells);
    this.char = new Float32Array(this.cells);
    this.red = new Uint8Array(this.cells);
    for (let j = 0; j < NR - 1; j++) for (let i = 0; i < NS; i++) this.red[j * NS + i] = Math.floor(((i + 0.5) / NS) * 48) % 2;
    this.texData = new Uint8Array(this.cells * 4);
    this.tex = new THREE.DataTexture(this.texData, NS, NR - 1, THREE.RGBAFormat, THREE.UnsignedByteType);
    this.tex.wrapS = THREE.RepeatWrapping;
    this.tex.wrapT = THREE.ClampToEdgeWrapping;
    this.tex.magFilter = THREE.LinearFilter;
    this.tex.minFilter = THREE.LinearFilter;
    this.tex.needsUpdate = true;
    const m = makeCanvasMaterial(eaveV);
    this.mat = m.mat;
    this.u = m.u;
    this.u.uBurn.value = this.tex;
    this.mesh = new THREE.Mesh(this.geo, this.mat);
    this.mesh.castShadow = true;
    this.mesh.receiveShadow = true;
    this.mesh.frustumCulled = true;
    this.mesh.name = 'circus.canvas';
    this.root.add(this.mesh);
    this.root.name = 'circus.tent';
    this.root.userData.owner = 'circus';
    for (let k = 0; k < NSUP; k++) this.h[k] = this.ht[k] = 1;
    this.computeNormals();
  }

  private roofY(x: number, z: number, s: number): number {
    const base = L.eaveH + (L.topH - 3 - L.eaveH) * Math.pow(s, 1.5);
    let cone = -1e9;
    for (const [kx, kz] of L.kings) {
      const d = Math.sqrt((x - kx) * (x - kx) + (z - kz) * (z - kz));
      cone = Math.max(cone, L.topH - 1.25 * d);
    }
    return smax(base, cone, 0.8);
  }

  private setRest(v: number, x: number, y: number, z: number, s: number, phi: number): void {
    this.rest[v * 3] = x;
    this.rest[v * 3 + 1] = y;
    this.rest[v * 3 + 2] = z;
    this.sParam[v] = s;
    this.phi[v] = phi;
    // fallen pose: the roof spreads a little and folds over what is below; the wall flops outward
    let fx: number, fy: number, fz: number;
    if (s < 0) {
      fx = x;
      fz = z;
      fy = y;
      if (s > -0.6) {
        const k = 1.025;
        fx = x * k;
        fz = z * k;
        fy = 0.22;
      }
    } else if (s === 0) {
      fx = x * 1.05;
      fz = z * 1.05;
      fy = 0.3;
    } else {
      const k = 1 + 0.1 * s;
      fx = x * k;
      fz = z * k;
      fy = floorBelow(fx, fz, true) + 0.25 + 0.55 * s * (0.5 + 0.5 * Math.sin(phi * 10 + s * 8));
    }
    this.fall[v * 3] = fx;
    this.fall[v * 3 + 1] = fy;
    this.fall[v * 3 + 2] = fz;
    // supports: two nearest king poles (inverse square) + the two side poles either side of phi
    let b1 = -1, b2 = -1, d1 = 1e9, d2 = 1e9;
    for (let k = 0; k < 4; k++) {
      const [kx, kz] = L.kings[k];
      const d = (x - kx) * (x - kx) + (z - kz) * (z - kz) + 0.5;
      if (d < d1) {
        d2 = d1;
        b2 = b1;
        d1 = d;
        b1 = k;
      } else if (d < d2) {
        d2 = d;
        b2 = k;
      }
    }
    const i1 = 1 / (d1 * d1), i2 = 1 / (d2 * d2);
    this.kA[v] = b1;
    this.kB[v] = b2;
    this.wA[v] = i1 / (i1 + i2);
    const sp = (phi / (Math.PI * 2)) * L.sideN;
    const s0 = Math.floor(sp) % L.sideN;
    this.sC[v] = s0;
    this.sD[v] = (s0 + 1) % L.sideN;
    this.wC[v] = 1 - (sp - Math.floor(sp));
    const t = THREE.MathUtils.smoothstep(s, 0.05, 0.75);
    this.share[v] = s < 0 ? 0 : t;
  }

  // ─────────────────────────────── supports ───────────────────────────────
  /** Pole / rope state → spring targets. alive: per support (0..3 kings, 4..27 side poles). */
  setSupport(k: number, target: number): void {
    if (this.ht[k] === target) return;
    this.ht[k] = target;
    this.dirty = true;
  }

  kingsDown(): number {
    let n = 0;
    for (let k = 0; k < 4; k++) if (this.ht[k] < 0.5) n++;
    return n;
  }

  /** Bring everything down (fold outward over collapseS). */
  collapse(why: string): void {
    if (this.state !== 'up') return;
    this.state = 'down';
    this.collapseT = 0;
    for (let k = 0; k < NSUP; k++) this.ht[k] = 0;
    this.dirty = true;
    this.onCollapse?.(why);
  }

  /** Cut stake rope i (side pole leans, its canvas sags). */
  cutRope(i: number): void {
    if (this.ropes[i]) return;
    this.ropes[i] = 1;
    this.setSupport(4 + i, Math.min(this.ht[4 + i], 0.55));
    this.onSnap?.(i);
  }

  // ─────────────────────────────── lift / kite ───────────────────────────────
  /** Add lift (wake / blast) from a direction in the SITE frame (where the push comes from). */
  addLift(k: number, fromX: number, fromZ: number): void {
    if (this.state !== 'up' || k <= 0) return;
    this.lift = Math.min(1.4, this.lift + k);
    const l = Math.sqrt(fromX * fromX + fromZ * fromZ);
    if (l > 1e-3) {
      this.liftDx = -fromX / l;
      this.liftDz = -fromZ / l;
    }
    this.dirty = true;
    if (this.lift > CIRCUS.tent.liftSnap && this.snapping < 0) this.startSnaps();
  }

  private startSnaps(): void {
    // ropes on the windward side first, then round both ways
    const a0 = Math.atan2(-this.liftDx, -this.liftDz);
    const order: { i: number; d: number }[] = [];
    for (let i = 0; i < 24; i++) {
      const a = (i / 24) * Math.PI * 2;
      let d = Math.abs(a - a0) % (Math.PI * 2);
      if (d > Math.PI) d = Math.PI * 2 - d;
      order.push({ i, d });
    }
    order.sort((p, q) => p.d - q.d);
    this.snapOrder = order.map((o) => o.i);
    this.snapping = 0;
    this.snapT = 0;
  }

  /** Lift the whole canvas off now (`circus kite`). */
  forceKite(fromX = 0, fromZ = -1): void {
    if (this.state !== 'up') return;
    this.lift = 1.2;
    const l = Math.sqrt(fromX * fromX + fromZ * fromZ) || 1;
    this.liftDx = -fromX / l;
    this.liftDz = -fromZ / l;
    if (this.snapping < 0) this.startSnaps();
  }

  private toKite(): void {
    const ctx = this.ctx;
    this.state = 'kite';
    this.root.updateMatrixWorld(true);
    _v.set(0, KC, 0).applyMatrix4(this.root.matrixWorld);
    const q = this.root.quaternion;
    try {
      const body = ctx.physics.world.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic().setTranslation(_v.x, _v.y, _v.z).setRotation({ x: q.x, y: q.y, z: q.z, w: q.w }).setLinearDamping(0.05).setAngularDamping(1.5).setCcdEnabled(true),
      );
      const col = ctx.physics.world.createCollider(
        RAPIER.ColliderDesc.ball(5).setMass(CIRCUS.tent.kiteMass).setFriction(0.9).setRestitution(0.05).setCollisionGroups(groups(G.DEBRIS, G.WORLD | G.PARKED | G.PROP)),
        body,
      );
      ctx.physics.tag(col, { kind: 'debris', material: 'plastic', data: { circus: 'kite' } });
      // world dir of the lift, leaning toward the ferris wheel (the canvas loves to wrap round it)
      _w.set(this.liftDx, 0, this.liftDz).applyQuaternion(q);
      const c = this.catchAt;
      if (c) {
        const fx = c.x - _v.x, fz = c.z - _v.z;
        const fl = Math.sqrt(fx * fx + fz * fz);
        if (fl > 1 && fl < 160) _w.lerp(_rel.set(fx / fl, 0, fz / fl), 0.65).normalize();
      }
      this.kiteDirX = _w.x;
      this.kiteDirZ = _w.z;
      body.setLinvel({ x: _w.x * 9, y: 13, z: _w.z * 9 }, true);
      body.setAngvel({ x: _w.z * 0.4, y: 0.6, z: -_w.x * 0.4 }, true);
      ctx.physicsBudget.track(body, {
        owner: 'circus', priority: Infinity,
        onRemove: () => {
          this.body = null;
        },
      });
      this.body = body;
    } catch {
      this.body = null;
    }
    // vertex positions are now relative to the body centre
    for (let v = 0; v < this.NV; v++) this.rest[v * 3 + 1] -= KC;
    this.root.position.copy(_v);
    this.kiteLift = CIRCUS.tent.kiteLift;
    this.kiteAge = 0;
    this.drape = 0;
    this.dirty = true;
    this.onKite?.();
  }

  fixedUpdate(dt: number): void {
    const b = this.body;
    if (!b || this.state !== 'kite') return;
    const T = CIRCUS.tent;
    this.kiteAge += dt;
    const m = T.kiteMass;
    const g = 14;
    const lv = b.linvel(_rv);
    const wind = this.ctx.env.wind;
    const wx = (wind?.x ?? 0) + this.kiteDirX * 6, wz = (wind?.z ?? 0) + this.kiteDirZ * 6;
    this.kiteLift = Math.max(0, this.kiteLift - T.kiteLiftDecay * dt);
    // drag toward the wind + a lift that fades (the canvas parachutes down)
    _f.x = (wx - lv.x) * T.kiteDrag * m * dt;
    _f.y = (m * g * (this.kiteLift + 0.55) - lv.y * T.kiteDrag * m * 0.6) * dt;
    _f.z = (wz - lv.z) * T.kiteDrag * m * dt;
    b.applyImpulse(_f, true);
    // caught on the ferris wheel?
    const t = b.translation(_rt);
    const c = this.catchAt;
    if (c) {
      const dx = t.x - c.x, dy = t.y - c.y, dz = t.z - c.z;
      if (dx * dx + dz * dz < T.kiteCatch * T.kiteCatch && dy < 32 && dy > -14) {
        this.catchOn('the ferris wheel', c.x, c.y + 3, c.z);
        return;
      }
    }
    const sp = Math.sqrt(lv.x * lv.x + lv.y * lv.y + lv.z * lv.z);
    if (this.kiteAge > 2.5 && sp < 2) {
      if ((this.slowT += dt) > 1) {
        let gy = 0;
        try {
          gy = this.ctx.world.groundHeightAt(t.x, t.z);
        } catch {
          /* world */
        }
        this.catchOn(t.y - gy > 9 ? 'something tall' : 'the ground', t.x, t.y, t.z);
      }
    } else this.slowT = 0;
  }

  private catchOn(what: string, x: number, y: number, z: number): void {
    const b = this.body;
    this.state = 'caught';
    if (b) {
      try {
        b.setLinvel({ x: 0, y: 0, z: 0 }, true);
        b.setAngvel({ x: 0, y: 0, z: 0 }, true);
        b.setTranslation({ x, y, z }, true);
        b.setBodyType(RAPIER.RigidBodyType.Fixed, true);
      } catch {
        /* body */
      }
    }
    this.root.position.set(x, y, z);
    this.dirty = true;
    this.onCaught?.(what);
  }

  // ─────────────────────────────── fire ───────────────────────────────
  /** Nearest canvas cell to a LOCAL point (world), within maxD; -1 when none. */
  nearestCell(p: THREE.Vector3, maxD: number): number {
    this.root.updateMatrixWorld();
    _w.copy(p);
    this.root.worldToLocal(_w);
    const NS = this.NS, W = NS + 1;
    let best = -1, bd = maxD * maxD;
    for (let j = 0; j < this.NR - 1; j++)
      for (let i = 0; i < NS; i++) {
        const a = (j * W + i) * 3, d = a + (W + 1) * 3;
        const cx = (this.pos[a] + this.pos[d]) * 0.5, cy = (this.pos[a + 1] + this.pos[d + 1]) * 0.5, cz = (this.pos[a + 2] + this.pos[d + 2]) * 0.5;
        const q = (cx - _w.x) ** 2 + (cy - _w.y) ** 2 + (cz - _w.z) ** 2;
        if (q < bd) {
          bd = q;
          best = j * NS + i;
        }
      }
    return best;
  }

  ignite(cell: number): boolean {
    if (cell < 0 || cell >= this.cells || this.burning[cell] || this.burnt[cell] >= 1) return false;
    this.burning[cell] = 1;
    this.burningCount = Math.max(1, this.burningCount);
    this.texDirty = true;
    return true;
  }

  /** Ignite the cells within r m of a LOCAL point (blasts, torches). Returns how many. */
  igniteNear(p: THREE.Vector3, r: number): number {
    const c = this.nearestCell(p, r);
    if (c < 0) return 0;
    let n = this.ignite(c) ? 1 : 0;
    const NS = this.NS, j = Math.floor(c / NS), i = c % NS;
    if (r > 6) {
      n += this.ignite(j * NS + ((i + 1) % NS)) ? 1 : 0;
      n += this.ignite(j * NS + ((i + NS - 1) % NS)) ? 1 : 0;
    }
    return n;
  }

  /** Something punched through the canvas: a clean hole (no fire). */
  rip(p: THREE.Vector3, r: number): boolean {
    const c = this.nearestCell(p, r);
    if (c < 0 || this.burnt[c] >= 1) return false;
    const NS = this.NS, j = Math.floor(c / NS), i = c % NS;
    for (let dj = -1; dj <= 1; dj++)
      for (let di = -1; di <= 1; di++) {
        const jj = j + dj;
        if (jj < 0 || jj >= this.NR - 1) continue;
        const k = jj * NS + ((i + di + NS) % NS);
        if (di === 0 || dj === 0 || Math.random() < 0.5) this.burnt[k] = 1;
      }
    this.texDirty = true;
    this.dirty = true;
    this.onRip?.(p.x, p.y, p.z);
    return true;
  }

  get burningAny(): boolean {
    return this.burningCount > 0;
  }

  private tickBurn(dt: number): void {
    const T = CIRCUS.tent;
    const NS = this.NS, NJ = this.NR - 1;
    let n = 0;
    for (let c = 0; c < this.cells; c++) {
      if (!this.burning[c]) continue;
      n++;
      const j = Math.floor(c / NS), i = c - j * NS;
      const dye = this.red[c] ? T.redK : 1;
      this.burnt[c] += dt / T.burnS * dye;
      this.char[c] = Math.min(1, this.char[c] + dt * 0.5);
      if (this.burnt[c] >= 1) {
        this.burnt[c] = 1;
        this.burning[c] = 0;
      }
      // spread: up the canvas fast (the stripes), sideways slower, down barely
      if (j + 1 < NJ && Math.random() < T.spreadUp * dt * dye) this.ignite(c + NS);
      if (Math.random() < T.spreadSide * dt * dye) this.ignite(j * NS + ((i + 1) % NS));
      if (Math.random() < T.spreadSide * dt * dye) this.ignite(j * NS + ((i + NS - 1) % NS));
      if (j > 0 && Math.random() < T.spreadDown * dt) this.ignite(c - NS);
      // soot creeps above the flames
      if (j + 1 < NJ) this.char[c + NS] = Math.min(0.6, this.char[c + NS] + dt * 0.12);
    }
    this.burningCount = n;
    let sum = 0;
    for (let c = 0; c < this.cells; c++) sum += this.burnt[c];
    this.burntShare = sum / this.cells;
    // per-vertex burn (a burnt vertex has no support left)
    const W = NS + 1;
    for (let j = 0; j < this.NR; j++)
      for (let i = 0; i <= NS; i++) {
        let m = 0;
        const ii = i % NS, il = (i + NS - 1) % NS;
        if (j < NJ) m = Math.max(m, this.burnt[j * NS + ii], this.burnt[j * NS + il]);
        if (j > 0) m = Math.max(m, this.burnt[(j - 1) * NS + ii], this.burnt[(j - 1) * NS + il]);
        this.burnV[j * W + i] = m;
      }
    this.burnV[this.NV - 1] = this.burnt[(NJ - 1) * NS];
    this.texDirty = true;
    this.dirty = true;
    if (this.state === 'up' && this.burntShare > T.burnCollapse) this.collapse('fire');
  }

  private writeTex(): void {
    const d = this.texData;
    for (let c = 0; c < this.cells; c++) {
      const o = c * 4;
      d[o] = Math.round(Math.min(1, this.burnt[c]) * 255);
      d[o + 1] = this.burning[c] ? 200 + Math.floor(Math.random() * 55) : 0;
      d[o + 2] = Math.round(Math.min(1, Math.max(this.char[c], this.burnt[c] * (this.char[c] > 0 ? 1 : 0))) * 255);
      d[o + 3] = 255;
    }
    this.tex.needsUpdate = true;
    this.texDirty = false;
  }

  /** Flame puffs at up to `max` random burning cells (LOCAL world), embers, smoke. */
  private flames(max: number): void {
    const k = fxKit(this.ctx);
    if (!k || this.burningCount === 0) return;
    const NS = this.NS, W = NS + 1;
    this.root.updateMatrixWorld();
    const mw = this.root.matrixWorld;
    let emitted = 0;
    for (let tries = 0; tries < max * 6 && emitted < max; tries++) {
      const c = Math.floor(Math.random() * this.cells);
      if (!this.burning[c]) continue;
      const j = Math.floor(c / NS), i = c - j * NS;
      const a = (j * W + i) * 3, d = a + (W + 1) * 3;
      _v.set((this.pos[a] + this.pos[d]) * 0.5, (this.pos[a + 1] + this.pos[d + 1]) * 0.5, (this.pos[a + 2] + this.pos[d + 2]) * 0.5).applyMatrix4(mw);
      emitted++;
      const s = k.s.reset();
      s.x = _v.x;
      s.y = _v.y;
      s.z = _v.z;
      s.vx = (Math.random() - 0.5) * 0.8;
      s.vy = 2 + Math.random() * 2.5;
      s.vz = (Math.random() - 0.5) * 0.8;
      s.air(2.5, k.wind, 2.6);
      s.life = 0.6 + Math.random() * 0.6;
      s.size0 = 2.2 + Math.random() * 1.6;
      s.size1 = 0.6;
      s.rot = (Math.random() - 0.5) * 0.7;
      s.spin = (Math.random() - 0.5) * 1.2;
      s.turb = 0.3;
      s.heat = 2.2 + Math.random();
      s.cell = Math.random() < 0.5 ? CELL.FLAME_A : CELL.FLAME_B;
      s.ramp = RAMP.FLAME;
      k.glow.emit(s, k.time);
      if (Math.random() < 0.45) {
        const m = k.s.reset();
        m.x = _v.x;
        m.y = _v.y + 1.5;
        m.z = _v.z;
        m.vx = (Math.random() - 0.5) * 0.6;
        m.vy = 3 + Math.random() * 2;
        m.vz = (Math.random() - 0.5) * 0.6;
        m.air(0.5, k.wind, 0.5);
        m.life = 4 + Math.random() * 3;
        m.size0 = 2.5;
        m.size1 = 9 + Math.random() * 5;
        m.rot = Math.random() * 6.28;
        m.spin = (Math.random() - 0.5) * 0.4;
        m.turb = 0.4;
        m.cell = CELL.SMOKE_A;
        m.ramp = RAMP.FIRE_SMOKE;
        k.main.emit(m, k.time);
      }
      if (Math.random() < 0.35) {
        const e = k.s.reset();
        e.x = _v.x;
        e.y = _v.y;
        e.z = _v.z;
        e.vx = (Math.random() - 0.5) * 3;
        e.vy = 3 + Math.random() * 4;
        e.vz = (Math.random() - 0.5) * 3;
        e.air(0.4, k.wind, 1.2);
        e.life = 1.5 + Math.random() * 2;
        e.size0 = 0.12;
        e.size1 = 0.05;
        e.heat = 2.5;
        e.cell = CELL.GLOW;
        e.ramp = RAMP.EMBER;
        k.glow.emit(e, k.time);
      }
    }
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  /** dt = game time. near = within the detail range (fire fx, wobble). */
  update(dt: number, near: boolean): void {
    const T = CIRCUS.tent;
    this.clock += dt;
    // rope snaps (kite build-up)
    if (this.snapping >= 0) {
      this.snapT -= dt;
      while (this.snapT <= 0 && this.snapping < this.snapOrder.length) {
        const i = this.snapOrder[this.snapping++];
        if (this.ropes[i] !== 2) {
          this.ropes[i] = 2;
          this.onSnap?.(i);
        }
        this.snapT += 0.05 + Math.random() * 0.07;
      }
      if (this.snapping >= this.snapOrder.length) {
        this.snapping = -1;
        if (this.state === 'up') this.toKite();
      }
    }
    if (this.state === 'up' && this.lift > 0) {
      this.lift = Math.max(0, this.lift - T.liftDecay * dt * (this.snapping >= 0 ? 0.1 : 1));
      this.dirty = true;
    }
    if (this.state === 'up' && this.kingsDown() >= T.kingsForCollapse) this.collapse('poles');
    if (this.collapseT >= 0) {
      this.collapseT += dt;
      if (this.collapseT > T.collapseS) this.collapseT = -1;
    }
    // springs
    const w = (Math.PI * 2) / T.period;
    const K = w * w, Dd = 2 * T.damping * w;
    const sdt = Math.min(dt, 1 / 30);
    let moving = false;
    for (let k = 0; k < NSUP; k++) {
      // the full collapse folds slower (over collapseS)
      const kk = this.collapseT >= 0 ? K * 0.35 : K;
      const a = kk * (this.ht[k] - this.h[k]) - Dd * this.hv[k];
      this.hv[k] += a * sdt;
      this.h[k] = Math.max(-0.2, Math.min(1.15, this.h[k] + this.hv[k] * sdt));
      if (Math.abs(this.hv[k]) > 1e-3 || Math.abs(this.ht[k] - this.h[k]) > 1e-3) moving = true;
    }
    if (moving) this.dirty = true;
    // fire
    if (this.burningCount > 0 || this.burnT > 0) {
      this.burnT += dt;
      if (this.burnT >= 0.1) {
        this.tickBurn(this.burnT);
        this.burnT = 0;
        if (near) this.flames(this.ctx.quality.isMobile ? 6 : 12);
      }
      if (this.burningCount === 0) this.burnT = 0;
    }
    this.u.uGlow.value = Math.min(1, this.burningCount / 40);
    if (this.texDirty) this.writeTex();
    // kite pose
    const b = this.body;
    if (b && (this.state === 'kite' || this.state === 'caught')) {
      const t = b.translation(_rt);
      const r = b.rotation(_rq);
      if (this.state === 'kite') {
        this.root.position.set(t.x, t.y, t.z);
        // keep it roughly upright: only the yaw of the body (the ball tumbles)
        _q.set(r.x, r.y, r.z, r.w);
        _w.set(0, 0, 1).applyQuaternion(_q);
        this.root.quaternion.setFromAxisAngle(_up, Math.atan2(_w.x, _w.z));
      }
      this.dirty = true;
    }
    if (this.state === 'caught' && this.drape < 1) {
      this.drape = Math.min(1, this.drape + dt * 0.6);
      this.dirty = true;
    }
    if (this.state === 'kite') this.dirty = true;
    if (this.dirty) {
      this.dirty = false;
      this.writePositions();
    }
  }

  private writePositions(): void {
    const P = this.pos, R = this.rest, F = this.fall;
    const h = this.h;
    const kite = this.state === 'kite' || this.state === 'caught';
    const t = this.clock;
    const lift = this.lift;
    const dr = this.drape;
    for (let v = 0; v < this.NV; v++) {
      const o = v * 3;
      const s = this.sParam[v];
      const rx = R[o], ry = R[o + 1], rz = R[o + 2];
      if (kite) {
        const s01 = s < 0 ? 0 : s;
        const ph = this.phi[v];
        const flap = Math.sin(t * 3.1 + ph * 4 + s01 * 5);
        // flying: the skirt billows and flaps under the crown
        const kx = rx, kz = rz;
        const ky = ry - (1 - s01) * 2.5 + flap * (1 - s01) * 1.6;
        // draped: hangs round what caught it
        const dx = rx * 0.42, dz = rz * 0.42;
        const dy = Math.max(-13.5, (ry + KC) * 0.25 - KC * 0.25 - (1 - s01) * 11 - 1.5 + flap * 0.3 * (1 - s01));
        P[o] = kx + (dx - kx) * dr;
        P[o + 1] = ky + (dy - ky) * dr;
        P[o + 2] = kz + (dz - kz) * dr;
        continue;
      }
      let sup: number;
      const sh = this.share[v];
      const wa = this.wA[v], wc = this.wC[v];
      const king = wa * h[this.kA[v]] + (1 - wa) * h[this.kB[v]];
      const side = wc * h[4 + this.sC[v]] + (1 - wc) * h[4 + this.sD[v]];
      sup = sh * king + (1 - sh) * side;
      if (s <= -1) sup = 1; // staked hem
      sup *= 1 - 0.85 * this.burnV[v];
      const fx = F[o], fy = F[o + 1], fz = F[o + 2];
      let x = fx + (rx - fx) * sup;
      let y = fy + (ry - fy) * sup;
      let z = fz + (rz - fz) * sup;
      // wrinkles while it hangs half way
      const mid = sup * (1 - sup);
      if (mid > 0.01 && s >= 0) y += mid * 2.2 * Math.sin(this.phi[v] * 13 + s * 11 + t * 2);
      if (lift > 0.001 && s >= -0.6) {
        const s01 = s < 0 ? 0.15 : s;
        const bulge = 4 * s01 * (1 - s01) * 7 + s01 * 2;
        y += lift * bulge * (0.85 + 0.15 * Math.sin(t * 6 + this.phi[v] * 5 + s01 * 7));
        x += this.liftDx * lift * s01 * 1.5;
        z += this.liftDz * lift * s01 * 1.5;
      }
      P[o] = x;
      P[o + 1] = y;
      P[o + 2] = z;
    }
    this.computeNormals();
    const pa = this.geo.getAttribute('position') as THREE.BufferAttribute;
    const na = this.geo.getAttribute('normal') as THREE.BufferAttribute;
    pa.needsUpdate = true;
    na.needsUpdate = true;
  }

  private computeNormals(): void {
    const P = this.pos, N = this.nor;
    const NS = this.NS, W = NS + 1, NR = this.NR;
    for (let j = 0; j < NR; j++) {
      const jd = j > 0 ? j - 1 : j, ju = j < NR - 1 ? j + 1 : j;
      for (let i = 0; i <= NS; i++) {
        const il = i === 0 ? NS - 1 : i - 1, ir = i === NS ? 1 : i + 1;
        const a = (j * W + il) * 3, b = (j * W + ir) * 3;
        const c = (jd * W + i) * 3;
        let d = (ju * W + i) * 3;
        if (j === NR - 1) d = (this.NV - 1) * 3;
        const ux = P[b] - P[a], uy = P[b + 1] - P[a + 1], uz = P[b + 2] - P[a + 2];
        const vx = P[d] - P[c], vy = P[d + 1] - P[c + 1], vz = P[d + 2] - P[c + 2];
        let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
        const l = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
        nx /= l;
        ny /= l;
        nz /= l;
        const o = (j * W + i) * 3;
        N[o] = nx;
        N[o + 1] = ny;
        N[o + 2] = nz;
      }
    }
    const c = (this.NV - 1) * 3;
    N[c] = 0;
    N[c + 1] = 1;
    N[c + 2] = 0;
  }

  /** Eave point (pole top) of side pole i in the root frame → out. */
  eavePoint(i: number, out: THREE.Vector3): THREE.Vector3 {
    const W = this.NS + 1;
    const col = Math.round((i / L.sideN) * this.NS);
    const o = (2 * W + col) * 3;
    return out.set(this.pos[o], this.pos[o + 1], this.pos[o + 2]);
  }

  get flying(): boolean {
    return this.state === 'kite' || this.state === 'caught';
  }

  warmItem(): THREE.Material {
    return this.mat;
  }

  dispose(): void {
    const b = this.body;
    this.body = null;
    if (b) {
      try {
        this.ctx.physicsBudget.untrack(b);
      } catch {
        /* budget */
      }
      if (this.ctx.physics.world.getRigidBody(b.handle)) this.ctx.physics.removeBody(b);
    }
    this.root.removeFromParent();
    this.geo.dispose();
    this.mat.dispose();
    this.tex.dispose();
  }
}
