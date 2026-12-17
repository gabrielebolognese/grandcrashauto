import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import { disposeObject } from '../../core/Engine';
import type { GameContext } from '../../game/contracts';
import { len2 } from '../../core/math';
import type { DamageHit, DestructibleHandle } from '../damage/types';
import { PORTS } from './config';
import { APRON_STRIP, BOX, CARGO, DECK_Y, FACE_V, LIVERIES, portU, portV, portX, portZ, portYard, type PortSite, type Yard } from './gen';
import type { PortKit } from './kit';
import { farShellGeo, farYardGeo, groundGeo, staticShipGeo, type ShipDims } from './models';
import { GantryCrane, type CraneHost } from './Crane';
import type { BoxOwner, Boxes, LiveBox } from './Boxes';
import type { ChainSite } from '../chain/Chain';
import { Life, type LifeHost } from './Life';

/**
 * T5-N03 · One loaded container terminal (≤ 2.5 km from the focus): ground (1 draw), boxes in the shared pool, cranes
 * in the shared kit, static colliders within `colliderR` (one cuboid per column, the deck slab), a D01 destructible per
 * block (blasts / crashes / falling cranes promote columns), rubble of settled boxes.
 *
 * Column promotion: every box from the hit tier up leaves the pool and becomes a live body (Boxes) with a push that
 * grows with the tier (the stack leans, the top tiers topple across the aisle); a fast box entering another column
 * promotes that one in turn (the avalanche). More than the live cap → queued, served as boxes settle.
 */

interface Rubble {
  slot: number;
  col: RAPIER_T.Collider | null;
  m: THREE.Matrix4;
  color: THREE.Color;
  cargo: number;
  mass: number;
}

interface Pending {
  c: number;
  t: number;
  dx: number;
  dz: number;
  speed: number;
  up: number;
}

const _m = new THREE.Matrix4();
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _v = new THREE.Vector3();
const _d = new THREE.Vector3();
const _w = new THREE.Vector3();
const _c = new THREE.Color();
const _bv = new THREE.Vector3();
const FADE = new THREE.Color(0xb0aaa0);
const CELL_U = 2.74;
const CELL_V = 3.2;

export interface PortHost {
  ctx: GameContext;
  craneFell(port: Port, c: GantryCrane): void;
  craneContact(port: Port, c: GantryCrane, at: THREE.Vector3): void;
  craneLanded(port: Port, c: GantryCrane): void;
  boomDown(port: Port, c: GantryCrane, tip: THREE.Vector3): void;
  /** a box bursts right away (blast core): spill its cargo at LOCAL p */
  burstAt(cargo: number, color: THREE.Color, p: THREE.Vector3, v: THREE.Vector3): void;
  /** T5-N03-b: a straddle carrier (0) / yard gantry (1) tipped over at LOCAL p */
  lifeTipped(port: Port, kind: 0 | 1, p: THREE.Vector3): void;
}

export class Port implements BoxOwner, CraneHost, LifeHost {
  readonly ctx: GameContext;
  readonly kit: PortKit;
  Y: Yard | null = null;
  readonly frame = new THREE.Matrix4();
  readonly frameQ = new THREE.Quaternion();
  readonly group = new THREE.Group();
  ground: THREE.Mesh | null = null;
  farYard: THREE.Mesh | null = null;
  farShell: THREE.Mesh | null = null;
  boxSlot: Int32Array = new Int32Array(0);
  colTop: Uint8Array = new Uint8Array(0);
  colCol: (RAPIER_T.Collider | null)[] = [];
  grid: Int32Array = new Int32Array(0);
  gridU0 = 0;
  gridV0 = 0;
  gridNU = 0;
  gridNV = 0;
  readonly cranes: GantryCrane[] = [];
  readonly blockHandles: DestructibleHandle[] = [];
  readonly rubbleList: Rubble[] = [];
  private queue: Pending[] = [];
  private deck: RAPIER_T.Collider | null = null;
  /** T5-N03-b: the static ship at berth (SH01 off): dims in the port frame, its mesh, its colliders */
  ship: ShipDims | null = null;
  private shipMesh: THREE.Mesh | null = null;
  private shipCols: RAPIER_T.Collider[] = [];
  /** S07 hazmat row (ISO tanks) and its blast count */
  hazmat: ChainSite | null = null;
  life: Life | null = null;
  private hazBlasts = 0;
  private hazOff: (() => void) | null = null;
  built = false;
  collidersOn = false;
  private colBuild = -1;
  dist = 1e9;
  /** distance from the player (LOCAL focus) to the quay centre, the camera to the port centre */
  camDist = 1e9;
  readonly stats = { boxes: 0, promoted: 0, burst: 0, cranesDown: 0 };
  /** cranes already down when the port was left (memory): they load lying */
  readonly down: Set<number>;
  firstFall = true;
  /** ABSOLUTE u/v bbox of the yard */
  private yu0 = 0;
  private yu1 = 0;
  private yv0 = 0;
  private yv1 = 0;

  private readonly boxes: Boxes;

  constructor(private host: PortHost, readonly P: PortSite, down: Set<number>, kit: PortKit, boxes: Boxes) {
    this.ctx = host.ctx;
    this.kit = kit;
    this.boxes = boxes;
    this.down = down;
    this.group.userData.owner = 'ports';
    this.group.name = `port-${P.id}`;
    this.ctx.engine.scene.add(this.group);
    this.updateFrame();
  }

  /** LOCAL port frame (after origin shifts: the group moves with the scene, the frame is recomputed). */
  updateFrame(): void {
    const o = this.ctx.origin.offset;
    this.frameQ.setFromAxisAngle(_p.set(0, 1, 0), this.P.yaw + Math.PI);
    this.frame.compose(_p.set(this.P.ax - o.x, 0, this.P.az - o.z), this.frameQ, _s.set(1, 1, 1));
  }

  /** Sliced build (ctx.tasks): yard → ground → boxes → cranes → handles. Each yield ≈ ≤ 2 ms. */
  *build(maxBoxes: number): Generator<void, void, void> {
    const ctx = this.ctx;
    const P = this.P;
    const Y = portYard(P, maxBoxes);
    this.Y = Y;
    yield;
    // grid (column lookup by u, v)
    let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
    for (const b of Y.blocks) {
      u0 = Math.min(u0, b.u - b.hu);
      u1 = Math.max(u1, b.u + b.hu);
      v0 = Math.min(v0, b.v - b.hv);
      v1 = Math.max(v1, b.v + b.hv);
    }
    this.yu0 = u0 - 4;
    this.yu1 = u1 + 4;
    this.yv0 = v0 - 4;
    this.yv1 = v1 + 4;
    this.gridU0 = u0;
    this.gridV0 = v0;
    this.gridNU = Math.max(1, Math.ceil((u1 - u0) / CELL_U) + 1);
    this.gridNV = Math.max(1, Math.ceil((v1 - v0) / CELL_V) + 1);
    this.grid = new Int32Array(this.gridNU * this.gridNV);
    const nc = Y.colU.length;
    for (let c = 0; c < nc; c++) {
      const len = Y.colLong[c] ? BOX.l40 : BOX.l20;
      const iu = Math.floor((Y.colU[c] - u0) / CELL_U);
      const ja = Math.floor((Y.colV[c] - len / 2 + 0.3 - v0) / CELL_V), jb = Math.floor((Y.colV[c] + len / 2 - 0.3 - v0) / CELL_V);
      for (let j = ja; j <= jb; j++) if (iu >= 0 && iu < this.gridNU && j >= 0 && j < this.gridNV) this.grid[j * this.gridNU + iu] = c + 1;
    }
    this.colTop = new Uint8Array(Y.colTiers);
    this.colCol = new Array(nc).fill(null);
    this.boxSlot = new Int32Array(Y.boxes).fill(-1);
    yield;
    // ground + far meshes
    this.updateFrame();
    const gg = groundGeo(P, Y);
    this.ground = new THREE.Mesh(gg, this.kit.mat);
    this.ground.receiveShadow = true;
    this.ground.userData.owner = 'ports';
    this.ground.frustumCulled = false;
    this.group.add(this.ground);
    yield;
    this.farYard = new THREE.Mesh(farYardGeo(Y), this.kit.mat);
    this.farYard.userData.owner = 'ports';
    this.farYard.frustumCulled = false;
    this.farYard.visible = false;
    this.group.add(this.farYard);
    this.placeGroup();
    yield;
    // boxes
    let n = 0;
    for (let c = 0; c < nc; c++) {
      for (let t = 0; t < Y.colTiers[c]; t++) this.addBox(c, t);
      n += Y.colTiers[c];
      if (n > 500) {
        n = 0;
        yield;
      }
    }
    // cranes
    for (let k = 0; k < P.craneU.length; k++) {
      const cr = new GantryCrane(this, k);
      this.cranes.push(cr);
    }
    for (let k = 0; k < this.cranes.length; k++) {
      this.cranes[k].prev = this.cranes[k - 1] ?? null;
      this.cranes[k].next = this.cranes[k + 1] ?? null;
    }
    for (const cr of this.cranes) {
      if (this.down.has(cr.index)) {
        // it fell before: lie it down quietly
        cr.state = 2;
        cr.theta = Math.PI / 2 - 0.015;
        cr.foldW = cr.foldWTarget = PORTS.crane.fold;
        cr.carrying = false;
      }
      cr.add();
      if (cr.state === 0) cr.register();
    }
    this.stats.cranesDown = this.down.size;
    yield;
    // D01 handles per block
    const dmg = ctx.damage;
    if (dmg) {
      for (let i = 0; i < Y.blocks.length; i++) {
        const b = Y.blocks[i];
        const hy = (b.tiers * BOX.h) / 2 + 0.5;
        const center = new THREE.Vector3(b.u, DECK_Y + hy, b.v).applyMatrix4(this.frame);
        const idx = i;
        this.blockHandles.push(dmg.register({
          kind: 'structure', material: 'metal', center, half: new THREE.Vector3(b.hu + 0.6, hy, b.hv + 0.6), yaw: P.yaw + Math.PI, hp: Infinity,
          owner: this, noTarget: true, height: hy * 2,
          onHit: (_h, hit) => this.blockHit(idx, hit),
        }));
      }
    }
    this.buildHazmat();
    this.life = new Life(ctx, this.kit, P, Y, this);
    this.built = true;
  }

  /** The hazmat row as an S07 chain site; when every tank went, the big one (r 60, every column within 80 m comes down). */
  private buildHazmat(): void {
    const chain = this.ctx.features.chain;
    const Y = this.Y;
    if (!chain?.addHazmatRow || !Y) return;
    const H = Y.hazmat;
    const key = `port-${this.P.id}-hazmat`;
    try {
      this.hazmat = chain.addHazmatRow(key, `${this.P.short} hazmat row`, portX(this.P, H.u, H.v), DECK_Y, portZ(this.P, H.u, H.v), this.P.yaw + Math.PI, this.P.seed, H.n);
    } catch {
      this.hazmat = null;
    }
    if (!this.hazmat) return;
    this.hazOff = this.ctx.events.on('chain.blast', (e) => {
      if (e.site !== key) return;
      this.hazBlasts++;
      if (this.hazBlasts === Math.max(3, H.n - 1)) this.hazmatFinale();
    });
  }

  private hazmatFinale(): void {
    const Y = this.Y;
    if (!Y) return;
    const H = Y.hazmat;
    const o = this.ctx.origin.offset;
    _d.set(portX(this.P, H.u, H.v) - o.x, DECK_Y + 3, portZ(this.P, H.u, H.v) - o.z);
    const fx = this.ctx.fx;
    if (fx.blast) fx.blast({ position: _d, radius: 60, fireball: 26, tier: 'huge', impulse: 30, source: 'ports.hazmat', sourceRef: this });
    else fx.explosion(_d, 4);
    this.ctx.damage?.apply({ position: _d, radius: 80, impulse: 16, kind: 'shake', source: 'ports.hazmat', sourceRef: this });
    this.ctx.game.slowMo(0.35, 1.2);
    this.ctx.events.emit('toast', { text: `☣️ ${this.P.short}: the hazmat row goes up in one last fireball`, ms: 2400 });
  }

  /** Light the hazmat row (command / god item). */
  igniteHazmat(): string {
    const chain = this.ctx.features.chain;
    if (!this.hazmat || !chain) return `error: ${this.P.name} has no hazmat row (the chain feature is off)`;
    this.hazBlasts = 0;
    return `☣️ ${chain.ignite(this.hazmat)}`;
  }

  // LifeHost
  lifeTipped(kind: 0 | 1, p: THREE.Vector3): void {
    this.host.lifeTipped(this, kind, p);
  }
  lifeCrush(p: THREE.Vector3, dx: number, dz: number): void {
    this.ctx.fx.dust(p, 2.6, 0xc9c0b2);
    _d.set(p.x - dx * 12, p.y, p.z - dz * 12);
    this.ctx.fx.dust(_d, 1.8, 0xc9c0b2);
    try {
      this.ctx.damage?.apply({ position: p, radius: 15, impulse: 26, kind: 'crush', source: 'ports.rtg', sourceRef: this, falloff: 'smooth' });
    } catch {
      /* damage optional */
    }
    this.ctx.events.emit('collapse.impact', { position: p.clone(), energy: 300, size: 26, kind: 'crane' });
    this.ctx.events.emit('vibrate', { pattern: [40, 30, 80] });
  }

  lifeShove(p: THREE.Vector3, r: number, dx: number, dz: number): void {
    if (!this.Y) return;
    for (let c = 0; c < this.colTop.length; c++) {
      if (this.colTop[c] <= 1) continue;
      this.columnCenter(c, _w);
      const ex = _w.x - p.x, ez = _w.z - p.z;
      if (ex * ex + ez * ez > r * r) continue;
      this.promote(c, 1, dx, dz, 2.5, 0.2);
    }
  }

  /**
   * A static container ship at the berth (u = berth centre) when SH01 is off: one merged mesh in the port group (it
   * goes with the port), colliders (hull, deck cargo, accommodation) with the port's other colliders.
   */
  addStaticShip(u: number, L: number, B: number): ShipDims {
    const D: ShipDims = { uc: u, vc: FACE_V - 12 - B / 2, L, B, deck: 10, top: 10, bay0: 0, bay1: 0 };
    const mesh = new THREE.Mesh(staticShipGeo(D, this.P.seed ^ 0x5a17), this.kit.mat);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.frustumCulled = false;
    mesh.userData.owner = 'ports';
    mesh.name = 'port-ship';
    this.group.add(mesh);
    this.shipMesh = mesh;
    this.ship = D;
    if (this.collidersOn) this.shipColliders();
    return D;
  }

  private shipColliders(): void {
    const D = this.ship;
    if (!D || this.shipCols.length) return;
    const w = this.ctx.physics.world;
    const add = (u: number, y: number, v: number, hx: number, hy: number, hz: number) => {
      _p.set(u, y, v).applyMatrix4(this.frame);
      const c = w.createCollider(RAPIER.ColliderDesc.cuboid(hx, hy, hz).setTranslation(_p.x, _p.y, _p.z).setRotation(this.frameQ).setCollisionGroups(groups(G.WORLD, G.ALL)).setFriction(0.8));
      this.ctx.physics.tag(c, { kind: 'building', material: 'metal' });
      this.shipCols.push(c);
    };
    add(D.uc - 18, (D.deck - 4) / 2, D.vc, D.L / 2 - 18, (D.deck + 4) / 2, D.B / 2);
    add(D.uc + D.L / 2 - 18, (D.deck - 4) / 2, D.vc, 18, (D.deck + 4) / 2, D.B / 4);
    if (D.top > D.deck + 0.5) add((D.bay0 + D.bay1) / 2, (D.deck + D.top) / 2, D.vc, (D.bay1 - D.bay0) / 2, (D.top - D.deck) / 2, D.B / 2 - 1.3);
    add(D.uc - D.L / 2 + 21, D.deck + 14, D.vc, 9, 14, D.B / 2 - 2);
  }

  private dropShipColliders(): void {
    for (const c of this.shipCols) this.removeCollider(c);
    this.shipCols.length = 0;
  }

  /** LOCAL point over the harbour water in front of the quay middle. */
  quayPoint(out: THREE.Vector3): THREE.Vector3 {
    const o = this.ctx.origin.offset;
    return out.set(portX(this.P, 0, FACE_V - 28) - o.x, 0, portZ(this.P, 0, FACE_V - 28) - o.z);
  }

  /** The nearest block lets go: its columns nearest the focus drop their top tiers toward it. */
  avalanche(f: THREE.Vector3): number {
    const Y = this.Y;
    if (!Y) return 0;
    const o = this.ctx.origin.offset;
    let best = -1, bd = Infinity;
    for (let i = 0; i < Y.blocks.length; i++) {
      const b = Y.blocks[i];
      const d = len2(portX(this.P, b.u, b.v) - o.x - f.x, portZ(this.P, b.u, b.v) - o.z - f.z);
      if (d < bd) {
        bd = d;
        best = i;
      }
    }
    if (best < 0) return 0;
    const b = Y.blocks[best];
    const cx = portX(this.P, b.u, b.v) - o.x, cz = portZ(this.P, b.u, b.v) - o.z;
    let dx = f.x - cx, dz = f.z - cz;
    const L = len2(dx, dz) || 1;
    dx /= L;
    dz /= L;
    const cols: number[] = [];
    for (let c = b.c0; c < b.c0 + b.cn; c++) if (this.colTop[c] > 0) cols.push(c);
    cols.sort((a, c) => {
      this.columnCenter(a, _p);
      const da = (_p.x - f.x) ** 2 + (_p.z - f.z) ** 2;
      this.columnCenter(c, _p);
      return da - ((_p.x - f.x) ** 2 + (_p.z - f.z) ** 2);
    });
    const n = Math.min(cols.length, 70);
    for (let k = 0; k < n; k++) {
      const c = cols[k];
      this.promote(c, Math.max(0, this.colTop[c] - 3), dx, dz, 3.5, 0.6);
    }
    return n;
  }

  private placeGroup(): void {
    const o = this.ctx.origin.offset;
    this.group.position.set(this.P.ax - o.x, 0, this.P.az - o.z);
    this.group.quaternion.copy(this.frameQ);
  }

  /** Box matrix (LOCAL world) of column c, tier t. */
  boxMatrix(c: number, t: number, out: THREE.Matrix4): THREE.Matrix4 {
    const Y = this.Y!;
    const len = Y.colLong[c] ? BOX.l40 : BOX.l20;
    const o = this.ctx.origin.offset;
    const u = Y.colU[c], v = Y.colV[c];
    _p.set(portX(this.P, u, v) - o.x, DECK_Y + 0.02 + BOX.h * (t + 0.5), portZ(this.P, u, v) - o.z);
    return out.compose(_p, this.frameQ, _s.set(BOX.w, BOX.h - 0.02, len));
  }

  boxColor(b: number, out: THREE.Color): THREE.Color {
    out.setHex(LIVERIES[this.Y!.boxLivery[b] % LIVERIES.length]);
    if (b % 7 === 3) out.lerp(FADE, 0.35);
    return out;
  }

  private addBox(c: number, t: number): void {
    const b = this.Y!.colFirst[c] + t;
    const slot = this.kit.boxes.add(this.boxMatrix(c, t, _m), this.boxColor(b, _c));
    this.boxSlot[b] = slot;
    if (slot >= 0) this.stats.boxes++;
  }

  // ─────────────────────────────── queries ───────────────────────────────
  /** Column under a LOCAL point (-1 none). */
  columnAt(x: number, z: number): number {
    if (!this.Y) return -1;
    const o = this.ctx.origin.offset;
    const ax = x + o.x, az = z + o.z;
    const u = portU(this.P, ax, az), v = portV(this.P, ax, az);
    if (u < this.yu0 || u > this.yu1 || v < this.yv0 || v > this.yv1) return -1;
    const iu = Math.floor((u - this.gridU0) / CELL_U), j = Math.floor((v - this.gridV0) / CELL_V);
    if (iu < 0 || iu >= this.gridNU || j < 0 || j >= this.gridNV) return -1;
    return this.grid[j * this.gridNU + iu] - 1;
  }

  /** Is the LOCAL point over the yard bbox (cheap reject)? */
  inYard(x: number, z: number, pad: number): boolean {
    const o = this.ctx.origin.offset;
    const ax = x + o.x, az = z + o.z;
    const u = portU(this.P, ax, az), v = portV(this.P, ax, az);
    return u > this.yu0 - pad && u < this.yu1 + pad && v > this.yv0 - pad && v < this.yv1 + pad;
  }

  /** LOCAL centre (deck height) of a column. */
  columnCenter(c: number, out: THREE.Vector3): THREE.Vector3 {
    const Y = this.Y!;
    const o = this.ctx.origin.offset;
    return out.set(portX(this.P, Y.colU[c], Y.colV[c]) - o.x, DECK_Y, portZ(this.P, Y.colU[c], Y.colV[c]) - o.z);
  }

  // ─────────────────────────────── promotion ───────────────────────────────
  /**
   * Promote column c from tier t up: every box becomes a live body. (dx, dz) = LOCAL push direction, speed m/s at the
   * top tier (lower tiers get less), up = extra vertical speed. Over the live cap → queued.
   */
  promote(c: number, t: number, dx: number, dz: number, speed: number, up = 0): number {
    const Y = this.Y;
    if (!Y || c < 0 || c >= this.colTop.length) return 0;
    const top = this.colTop[c];
    t = Math.max(0, Math.min(t, top));
    if (t >= top) return 0;
    const need = top - t;
    if (this.boxes.free < need && this.boxes.makeRoom(need) < need) {
      if (this.queue.length < 256 && !this.queue.some((q) => q.c === c)) this.queue.push({ c, t, dx, dz, speed, up });
      return 0;
    }
    const tiers = Math.max(1, top);
    let n = 0;
    // perpendicular axis for the tipping spin
    const sx = -dz, sz = dx;
    for (let k = top - 1; k >= t; k--) {
      const b = Y.colFirst[c] + k;
      const slot = this.boxSlot[b];
      if (slot >= 0) this.kit.boxes.promote(slot, _m);
      else this.boxMatrix(c, k, _m);
      this.boxSlot[b] = -1;
      const f = (k + 1) / tiers;
      const sp = PORTS.nudge + speed * (0.25 + 0.75 * f);
      _v.set(dx * sp, up * f, dz * sp);
      _w.set(sx * speed * 0.05 * f, 0, sz * speed * 0.05 * f);
      const cargo = Y.boxCargo[b];
      const mass = (cargo ? PORTS.massFull : PORTS.massEmpty) * (Y.colLong[c] ? 2 : 1);
      const lb = this.boxes.spawn(_m, this.boxColor(b, _c), cargo, mass, _v, _w, this);
      if (lb) n++;
      this.stats.promoted++;
    }
    this.colTop[c] = t;
    this.refreshCollider(c);
    return n;
  }

  /** The top box of column c as a calm live body (the gantry spreader picks it). */
  promoteTop(c: number): LiveBox | null {
    const Y = this.Y;
    if (!Y || c < 0 || this.colTop[c] <= 0) return null;
    if (this.boxes.free < 1 && this.boxes.makeRoom(1) < 1) return null;
    const t = this.colTop[c] - 1;
    const b = Y.colFirst[c] + t;
    const slot = this.boxSlot[b];
    if (slot >= 0) this.kit.boxes.promote(slot, _m);
    else this.boxMatrix(c, t, _m);
    this.boxSlot[b] = -1;
    this.colTop[c] = t;
    this.refreshCollider(c);
    const cargo = Y.boxCargo[b];
    return this.boxes.spawn(_m, this.boxColor(b, _c), cargo, (cargo ? PORTS.massFull : PORTS.massEmpty) * (Y.colLong[c] ? 2 : 1), null, null, this);
  }

  /** Height (LOCAL y) of the top of column c. */
  columnTopY(c: number): number {
    return DECK_Y + this.colTop[c] * BOX.h;
  }

  /** Serve the queue (≤ promotePerFrame columns per frame). */
  private serveQueue(): void {
    let k = PORTS.promotePerFrame;
    while (this.queue.length && k-- > 0) {
      const q = this.queue[0];
      const need = this.colTop[q.c] - q.t;
      if (need <= 0) {
        this.queue.shift();
        continue;
      }
      if (this.boxes.free < need && this.boxes.makeRoom(need) < need) break;
      this.queue.shift();
      this.promote(q.c, q.t, q.dx, q.dz, q.speed, q.up);
    }
  }

  /** A D01 hit on block i: promote what it reaches. */
  private blockHit(i: number, hit: DamageHit): void {
    const Y = this.Y;
    if (!Y) return;
    const b = Y.blocks[i];
    const k = hit.input.kind;
    const c0 = b.c0, c1 = b.c0 + b.cn;
    if (k === 'explosion' || k === 'shake' || k === 'crush' || k === 'flood') {
      const C = hit.input.position;
      const R = Math.max(4, hit.input.radius);
      const imp = hit.input.impulse || 10;
      for (let c = c0; c < c1; c++) {
        if (this.colTop[c] <= 0) continue;
        this.columnCenter(c, _p);
        const dx = _p.x - C.x, dz = _p.z - C.z;
        const d = Math.sqrt(dx * dx + dz * dz);
        if (d > R) continue;
        const fall = 1 - d / R;
        const inv = d > 0.01 ? 1 / d : 0;
        const sp = Math.min(26, imp * fall * 0.7 + 1);
        const up = k === 'crush' ? -2 : Math.min(14, imp * fall * 0.35);
        // the blast core bursts boxes outright
        if (k === 'explosion' && fall > 0.55 && imp > 12) this.burstColumnTop(c, Math.ceil(fall * 2), _bv.set(dx * inv * sp, up, dz * inv * sp));
        const t = k === 'crush' ? Math.max(0, Math.floor((C.y - DECK_Y) / BOX.h) - 1) : 0;
        this.promote(c, t, dx * inv || 1, dz * inv, sp, up);
      }
      return;
    }
    // impacts / bullets / beams: the columns around the hit point, from the hit tier up
    const p = hit.point;
    const r = k === 'impact' ? 5 : 2;
    const sp = k === 'impact' ? Math.min(18, (hit.input.impulse || 8) * 0.35) : 1.2;
    const dir = hit.dir;
    const t = Math.max(0, Math.floor((p.y - DECK_Y) / BOX.h) - (k === 'impact' ? 1 : 0));
    for (let c = c0; c < c1; c++) {
      if (this.colTop[c] <= t) continue;
      this.columnCenter(c, _p);
      const dx = _p.x - p.x, dz = _p.z - p.z;
      if (dx * dx + dz * dz > r * r + 40) continue;
      this.promote(c, t, dir.x || 1, dir.z, sp, 0.5);
    }
  }

  /** Burst the top `n` boxes of a column at once (cargo flies). */
  private burstColumnTop(c: number, n: number, v: THREE.Vector3): void {
    const Y = this.Y!;
    for (let k = 0; k < n && this.colTop[c] > 0; k++) {
      const t = this.colTop[c] - 1;
      const b = Y.colFirst[c] + t;
      const slot = this.boxSlot[b];
      if (slot >= 0) this.kit.boxes.promote(slot, _m);
      else this.boxMatrix(c, t, _m);
      this.boxSlot[b] = -1;
      this.colTop[c] = t;
      _d.setFromMatrixPosition(_m);
      this.stats.burst++;
      this.host.burstAt(Y.boxCargo[b], this.boxColor(b, _c), _d, v);
    }
    this.refreshCollider(c);
  }

  // BoxOwner
  rubble(m: THREE.Matrix4, color: THREE.Color, cargo: number, mass: number): void {
    const slot = this.kit.boxes.demote(m, color);
    if (slot < 0) return;
    const r: Rubble = { slot, col: null, m: m.clone(), color: color.clone(), cargo, mass };
    if (this.collidersOn) r.col = this.rubbleCollider(r);
    this.rubbleList.push(r);
    if (this.rubbleList.length > PORTS.rubbleMax) {
      const old = this.rubbleList.shift()!;
      this.dropRubble(old);
    }
  }

  private rubbleCollider(r: Rubble): RAPIER_T.Collider {
    r.m.decompose(_p, _q, _s);
    const c = this.ctx.physics.world.createCollider(
      RAPIER.ColliderDesc.cuboid(_s.x / 2, _s.y / 2, _s.z / 2).setTranslation(_p.x, _p.y, _p.z).setRotation(_q).setCollisionGroups(groups(G.WORLD, G.ALL)).setFriction(0.6),
    );
    this.ctx.physics.tag(c, { kind: 'staticProp', material: 'metal' });
    return c;
  }

  private dropRubble(r: Rubble): void {
    if (r.slot >= 0) this.kit.boxes.remove(r.slot);
    r.slot = -1;
    this.removeCollider(r.col);
    r.col = null;
  }

  /** Physics-budget cleanup: the rubble goes. */
  clearRubble(): void {
    for (const r of this.rubbleList) this.dropRubble(r);
    this.rubbleList.length = 0;
  }

  /** Rubble near a LOCAL point flies again (blasts). */
  liftRubble(c: THREE.Vector3, rad: number, imp: number): void {
    for (let i = this.rubbleList.length - 1; i >= 0; i--) {
      const r = this.rubbleList[i];
      _p.setFromMatrixPosition(r.m);
      const d = _p.distanceTo(c);
      if (d > rad) continue;
      if (this.boxes.free <= 0 && this.boxes.makeRoom(1) <= 0) return;
      // matrices are LOCAL at the time they were stored: shifts are applied in originShift()
      this.rubbleList.splice(i, 1);
      if (r.slot >= 0) this.kit.boxes.remove(r.slot);
      this.removeCollider(r.col);
      const f = 1 - d / rad;
      _v.subVectors(_p, c).setY(0).normalize().multiplyScalar(imp * f * 0.6 + 1);
      _v.y = imp * f * 0.4;
      this.boxes.spawn(r.m, r.color, r.cargo, r.mass, _v, null, this);
    }
  }

  touch(lb: LiveBox, p: THREE.Vector3, v: THREE.Vector3): void {
    if (!this.Y || !this.inYard(p.x, p.z, 2)) return;
    const c = this.columnAt(p.x + v.x * 0.08, p.z + v.z * 0.08);
    if (c < 0) return;
    const top = DECK_Y + this.colTop[c] * BOX.h;
    const bottom = p.y - lb.hy;
    if (bottom > top - 0.3) return;
    const t = Math.max(0, Math.floor((bottom - DECK_Y) / BOX.h));
    if (t >= this.colTop[c]) return;
    const h = Math.sqrt(v.x * v.x + v.z * v.z) || 1;
    this.promote(c, t, v.x / h, v.z / h, Math.min(10, h * 0.45), 0);
  }

  // ─────────────────────────────── colliders ───────────────────────────────
  private removeCollider(c: RAPIER_T.Collider | null): void {
    if (!c) return;
    try {
      const w = this.ctx.physics.world;
      if (w.getCollider(c.handle)) w.removeCollider(c, false);
    } catch {
      /* gone */
    }
  }

  private columnCollider(c: number): RAPIER_T.Collider | null {
    const Y = this.Y!;
    const top = this.colTop[c];
    if (top <= 0) return null;
    const len = Y.colLong[c] ? BOX.l40 : BOX.l20;
    const o = this.ctx.origin.offset;
    const hy = (top * BOX.h) / 2;
    const col = this.ctx.physics.world.createCollider(
      RAPIER.ColliderDesc.cuboid(BOX.w / 2, hy, len / 2)
        .setTranslation(portX(this.P, Y.colU[c], Y.colV[c]) - o.x, DECK_Y + hy, portZ(this.P, Y.colU[c], Y.colV[c]) - o.z)
        .setRotation(this.frameQ)
        .setCollisionGroups(groups(G.WORLD, G.ALL))
        .setFriction(0.6),
    );
    this.ctx.physics.tag(col, { kind: 'building', material: 'metal' });
    return col;
  }

  private refreshCollider(c: number): void {
    if (!this.collidersOn && this.colBuild < 0) return;
    if (this.colBuild >= 0 && c >= this.colBuild) return; // the build job will make it
    this.removeCollider(this.colCol[c]);
    this.colCol[c] = this.columnCollider(c);
  }

  /** Build (sliced) / drop the static colliders around the player. */
  private colliderStep(want: boolean): void {
    if (!this.built || !this.Y) return;
    if (want && !this.collidersOn) {
      if (this.colBuild < 0) {
        this.colBuild = 0;
        // the quay apron strip over the pad's fill slope (the rest of the deck is the terrain pad, 8 cm under the mesh)
        if (!this.deck) {
          const hv = (APRON_STRIP + 2) / 2;
          _p.set(0, DECK_Y - 0.05 - 1, FACE_V + hv).applyMatrix4(this.frame);
          this.deck = this.ctx.physics.world.createCollider(
            RAPIER.ColliderDesc.cuboid(this.P.L / 2, 1, hv).setTranslation(_p.x, _p.y, _p.z).setRotation(this.frameQ).setCollisionGroups(groups(G.WORLD, G.ALL)).setFriction(0.9),
          );
          this.ctx.physics.tag(this.deck, { kind: 'road', material: 'concrete' });
        }
        // crane colliders
        for (const cr of this.cranes) cr.addColliders();
        for (const r of this.rubbleList) if (!r.col) r.col = this.rubbleCollider(r);
        this.shipColliders();
      }
      const n = this.colTop.length;
      const end = Math.min(n, this.colBuild + 260);
      for (let c = this.colBuild; c < end; c++) {
        this.removeCollider(this.colCol[c]);
        this.colCol[c] = this.columnCollider(c);
      }
      this.colBuild = end;
      if (end >= n) {
        this.colBuild = -1;
        this.collidersOn = true;
      }
      return;
    }
    if (!want && (this.collidersOn || this.colBuild >= 0)) this.dropColliders();
  }

  private dropColliders(): void {
    for (let c = 0; c < this.colCol.length; c++) {
      this.removeCollider(this.colCol[c]);
      this.colCol[c] = null;
    }
    for (const r of this.rubbleList) {
      this.removeCollider(r.col);
      r.col = null;
    }
    this.removeCollider(this.deck);
    this.deck = null;
    this.dropShipColliders();
    for (const cr of this.cranes) if (cr.up) cr.dropColliders();
    this.collidersOn = false;
    this.colBuild = -1;
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  /** Player ramming: predictive promotion (before the solver meets the static column). */
  ram(p: THREE.Vector3, v: THREE.Vector3, halfW: number): void {
    if (!this.built || !this.inYard(p.x, p.z, 16)) return;
    const sp = Math.sqrt(v.x * v.x + v.z * v.z);
    if (sp < PORTS.rammingSpeed) return;
    const ux = v.x / sp, uz = v.z / sp;
    const ahead = Math.max(2.5, sp * 0.16);
    const steps = Math.ceil(ahead / 2);
    for (let s = 0; s <= steps; s++) {
      const f = (s / steps) * ahead;
      for (let si = -1; si <= 1; si++) {
        const side = si * halfW;
        const x = p.x + ux * f - uz * side, z = p.z + uz * f + ux * side;
        const c = this.columnAt(x, z);
        if (c < 0 || this.colTop[c] <= 0) continue;
        if (p.y > DECK_Y + this.colTop[c] * BOX.h + 0.5) continue;
        const t = Math.max(0, Math.floor((p.y - DECK_Y - 1.2) / BOX.h));
        this.promote(c, t, ux, uz, Math.min(PORTS.ramMax, sp * PORTS.ramShare), sp > 30 ? 2 : 0.6);
      }
    }
  }

  update(dt: number, rdt: number, focus: THREE.Vector3 | null, vel: THREE.Vector3): void {
    if (!this.built) return;
    // colliders only near the player
    let want = false;
    if (focus) {
      const o = this.ctx.origin.offset;
      const du = portU(this.P, focus.x + o.x, focus.z + o.z), dv = portV(this.P, focus.x + o.x, focus.z + o.z);
      const ex = Math.max(0, Math.abs(du) - this.P.L / 2), ez = Math.max(0, dv - this.P.D, FACE_V - 80 - dv);
      want = ex * ex + ez * ez < PORTS.colliderR * PORTS.colliderR && focus.y < 900;
    }
    this.colliderStep(want);
    this.serveQueue();
    this.life?.update(dt, focus, vel, this.collidersOn);
    let falling = false;
    for (const cr of this.cranes) {
      if (cr.up) {
        // a D01 restore stood it up again
        if (this.down.has(cr.index)) {
          this.down.delete(cr.index);
          this.stats.cranesDown = this.down.size;
        }
        if (this.collidersOn && !cr.hasColliders) cr.addColliders();
      }
      if (cr.step(dt)) falling = true;
      if (cr.dirty) cr.write();
      cr.blink(rdt);
    }
    void falling;
    // far yard (merged) beyond farSwap, the pool draws inside it
    if (this.farYard) {
      const cam = this.ctx.engine.camera.position;
      this.group.updateMatrixWorld();
      _p.set(0, 0, this.P.D / 2).applyMatrix4(this.group.matrixWorld);
      this.camDist = Math.sqrt((cam.x - _p.x) ** 2 + (cam.z - _p.z) ** 2);
      this.farYard.visible = this.camDist > PORTS.farSwap;
    }
  }

  // CraneHost
  onFall(c: GantryCrane): void {
    this.host.craneFell(this, c);
  }
  onContact(c: GantryCrane, at: THREE.Vector3): void {
    this.host.craneContact(this, c, at);
  }
  onLand(c: GantryCrane): void {
    this.down.add(c.index);
    this.stats.cranesDown = this.down.size;
    this.host.craneLanded(this, c);
  }
  onBoomDown(c: GantryCrane, tip: THREE.Vector3): void {
    this.host.boomDown(this, c, tip);
  }
  dropLoad(_cr: GantryCrane, m: THREE.Matrix4, v: THREE.Vector3, livery: number): void {
    _c.setHex(LIVERIES[livery % LIVERIES.length]);
    this.boxes.spawn(m, _c, 1 + (livery % (CARGO.length - 2)), PORTS.massFull * 2, v, null, this);
  }

  /** Floating origin: matrices we keep in LOCAL space move by −delta (the group moves with the scene). */
  originShift(dx: number, dz: number): void {
    this.updateFrame();
    for (const r of this.rubbleList) {
      r.m.elements[12] -= dx;
      r.m.elements[14] -= dz;
    }
    for (const cr of this.cranes) cr.dirty = true;
  }

  /** Every crane up, every column refilled (port reset). */
  reset(): void {
    if (!this.Y) return;
    this.boxes.clear(this);
    for (const r of this.rubbleList) this.dropRubble(r);
    this.rubbleList.length = 0;
    this.queue.length = 0;
    const Y = this.Y;
    for (let c = 0; c < Y.colU.length; c++) {
      for (let t = this.colTop[c]; t < Y.colTiers[c]; t++) {
        const b = Y.colFirst[c] + t;
        if (this.boxSlot[b] < 0) this.addBox(c, t);
      }
      this.colTop[c] = Y.colTiers[c];
      this.refreshCollider(c);
    }
    if (this.hazmat) this.ctx.features.chain?.restore(this.hazmat);
    this.hazBlasts = 0;
    this.life?.reset();
    this.down.clear();
    this.stats.cranesDown = 0;
    this.firstFall = true;
    for (const cr of this.cranes) {
      if (!cr.up || cr.theta !== 0) {
        cr.restore();
        cr.setCarrying(true);
      }
      if (!cr.handle) cr.register();
      if (this.collidersOn) cr.addColliders();
    }
  }

  /** The far shell (deck + cranes) for the far view (built by the system for unloaded ports too). */
  static farShell(P: PortSite, down: ReadonlySet<number>): THREE.BufferGeometry {
    return farShellGeo(P, down);
  }

  dispose(): void {
    this.dropColliders();
    this.boxes.clear(this);
    for (const r of this.rubbleList) this.dropRubble(r);
    this.rubbleList.length = 0;
    for (const cr of this.cranes) cr.remove();
    this.cranes.length = 0;
    for (const h of this.blockHandles) h.unregister();
    this.blockHandles.length = 0;
    this.hazOff?.();
    this.hazOff = null;
    this.life?.dispose();
    this.life = null;
    if (this.hazmat) this.ctx.features.chain?.removeSite?.(this.hazmat);
    this.hazmat = null;
    const Y = this.Y;
    if (Y) {
      for (let b = 0; b < this.boxSlot.length; b++) {
        if (this.boxSlot[b] >= 0) this.kit.boxes.remove(this.boxSlot[b]);
        this.boxSlot[b] = -1;
      }
    }
    this.group.removeFromParent();
    disposeObject(this.group);
    this.ground = this.farYard = null;
    this.shipMesh = null;
    this.ship = null;
  }
}
