import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';
import { G, groups } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import type { FleetVehicleHandle } from '../fleet/types';
import type { DestructibleHandle, DamageHit } from '../damage/types';
import { SHOWROOM } from './config';
import { BoxMerger, makeSignTexture, shellMaterials } from './geometry';
import type { ShowroomSiteInfo } from './types';

/**
 * S04 · One showroom site: a bright two-storey glass hall (merged shell, 1 draw), a front wall of glass panes
 * (instanced, 1 draw, a cuboid collider each), 7 turning display platforms (instanced, 1 draw) with sleeping V01 fleet
 * cars on them, a neon name sign (1 draw, canvas texture, no light), a drive-through paint booth with two roller doors
 * (instanced, 1 draw) and a side service door. Hall frame: origin = front-centre on the ground, glass at z = 0 facing
 * local +Z, the hall at z ∈ [−D, 0], x ∈ [−W/2, W/2]; the root is a top-level scene child (core shifts it), the fixed
 * body too; `pos` is the LOCAL record shifted by the system on originShift.
 */

export interface SiteShared {
  shellMat: THREE.Material;
  paneMat: THREE.Material;
  paneGeo: THREE.BufferGeometry;
  platGeo: THREE.BufferGeometry;
  platMat: THREE.Material;
  doorGeo: THREE.BufferGeometry;
  doorMat: THREE.Material;
}

/** Shell parts (aPart, bit p of the hide mask; D01 part index = p − 1). 0 = never falls (floor, frame, piers). */
const P_ROOF = 1, P_BACK = 2, P_SIDE = 3, P_DOORSIDE = 4, P_MEZZ = 5, P_BOOTH = 6;
const PART_NAMES = ['', 'roof', 'back wall', 'side wall', 'door wall', 'mezzanine', 'paint booth'];

interface Platform {
  lx: number; lz: number; y: number; angle: number;
  defId: string; color: string; star: boolean;
  car: FleetVehicleHandle | null;
}

const DISPLAY = ['micro', 'hatch', 'sedan', 'coupe2', 'sports', 'muscle2', 'wagon', 'suv2', 'pickup', 'minivan', 'rally', 'cabrio', 'camper', 'hyper', 'taxi', 'police'];
const STARS = ['super', 'limo', 'monster'];
const COLORS = ['#ff7a6b', '#ffb38a', '#9ee0c8', '#5cc8d6', '#b8a6e8', '#ffe39a', '#fff4e0', '#8fd0ec', '#2aa3c4', '#ff4fa3', '#1d2233', '#e8e8ec'];

const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _e = new THREE.Euler();
const _m = new THREE.Matrix4();
const _s = new THREE.Vector3();
const _up = new THREE.Vector3(0, 1, 0);
const _tp = { x: 0, y: 0, z: 0 };
const _tq = { x: 0, y: 0, z: 0, w: 1 };
const _rv = { x: 0, y: 0, z: 0 };
const _rq = { x: 0, y: 0, z: 0, w: 1 };

function rng(seed: number): () => number {
  let a = seed >>> 0 || 1;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export class Showroom implements ShowroomSiteInfo {
  readonly position = new THREE.Vector3();
  readonly root = new THREE.Group();
  readonly W: number;
  readonly D: number;
  readonly H: number;
  /** Service door side (+1 = local +X wall, −1 = −X) and its z centre. */
  readonly doorSide: number;
  readonly doorZ: number;
  readonly cols: number;
  readonly rows: number;
  readonly paneW: number;
  readonly paneH: number;
  readonly sill = 0.3;
  /** Paint booth box (hall frame). */
  readonly booth = { x0: 0, x1: 0, z0: 0, z1: 0, h: 3.6 };
  broken = 0;
  private paneBroken: Uint8Array;
  private paneCols: (RAPIER.Collider | null)[] = [];
  private body: RAPIER.RigidBody | null = null;
  private paneMesh: THREE.InstancedMesh;
  private plats: THREE.InstancedMesh;
  private doors: THREE.InstancedMesh;
  private sign: THREE.Mesh;
  private signTex: THREE.CanvasTexture;
  private signMat: THREE.MeshBasicMaterial;
  private shell: THREE.Mesh;
  private shellMat: THREE.Material;
  private shellDepth: THREE.Material;
  private readonly hideU = { value: 0 };
  private partCols: RAPIER.Collider[][] = [];
  private shellCols: number[] = [];
  private shellH: DestructibleHandle | null = null;
  /** Seconds until a doomed part comes down (support lost), −1 = not doomed. Index = part. */
  private doom = new Float32Array(8).fill(-1);
  private mezzY = 4.6;
  private signW: number;
  private signHome = new THREE.Vector3();
  private signBody: RAPIER.RigidBody | null = null;
  private signFlick = 0;
  private signDown = false;
  private signSpark = 0;
  private glassH: DestructibleHandle | null = null;
  private signH: DestructibleHandle | null = null;
  readonly platforms: Platform[] = [];
  private doorOpen = 0;
  private spawnNext = 0;
  carsOn = false;
  interiorOn = true;
  private time = 0;

  constructor(
    private ctx: GameContext,
    readonly id: number,
    readonly name: string,
    readonly seed: number,
    pos: THREE.Vector3,
    readonly yaw: number,
    w: number,
    d: number,
    shared: SiteShared,
    doorSide = 1,
    plinth = 0,
    step = 0,
  ) {
    const C = SHOWROOM;
    this.position.copy(pos);
    this.W = THREE.MathUtils.clamp(w, C.minW, C.maxW);
    this.D = THREE.MathUtils.clamp(d, C.minD, C.maxD);
    this.H = C.height;
    this.doorSide = doorSide >= 0 ? 1 : -1;
    this.cols = Math.max(3, Math.round(this.W / C.pane));
    this.rows = Math.max(1, C.rows);
    this.paneW = this.W / this.cols;
    this.paneH = Math.min(C.pane, (this.H - 1.2 - this.sill) / this.rows);
    this.paneBroken = new Uint8Array(this.cols * this.rows);
    const W = this.W, D = this.D, H = this.H;
    // booth: along the back wall, centred, drive-through along X
    const bl = C.boothL, bw = C.boothW;
    this.booth.x0 = -bl / 2;
    this.booth.x1 = bl / 2;
    this.booth.z0 = -D + 0.45;
    this.booth.z1 = -D + 0.45 + bw;
    const backRowZ = this.booth.z1 + 1.6 + C.platformD / 2;
    this.doorZ = THREE.MathUtils.clamp(backRowZ, -D + C.doorW / 2 + 0.6, -C.doorW / 2 - 4);

    this.root.name = `showroom.${id}`;
    this.root.userData.perfOwner = 'showrooms';
    this.root.position.copy(pos);
    this.root.rotation.y = yaw;

    // ── shell (merged, vertex colours > 1 = light panels) + colliders ──
    const mb = new BoxMerger();
    const cols: { cx: number; cy: number; cz: number; hx: number; hy: number; hz: number; mat: 'concrete' | 'metal'; part: number }[] = [];
    let part = 0; // shell part of the boxes that follow (P_*): hidden + collider off when D01 knocks it down
    const box = (cx: number, cy: number, cz: number, sx: number, sy: number, sz: number, color: number, solid = true, glow = 1) => {
      mb.add(cx, cy, cz, sx, sy, sz, color, glow, part);
      if (solid) cols.push({ cx, cy, cz, hx: sx / 2, hy: sy / 2, hz: sz / 2, mat: 'concrete', part });
    };
    const CREAM = 0xfff4e0, CORAL = 0xff7a6b, AQUA = 0x5cc8d6, FLOOR = 0xeeeae2, TILE = 0xd9d2c5, FRAME = 0x3a3f4a, BUTTER = 0xffe39a, MINT = 0x9ee0c8, SAND = 0xf3dcb2;
    // floor + tile bands (no collider: the street / lot ground carries the cars)
    box(0, 0.03, -D / 2, W, 0.06, D, FLOOR, false);
    for (let z = -4; z > -D + 1; z -= 6) box(0, 0.065, z, W - 1, 0.01, 0.35, TILE, false);
    // S04-b town sites: a solid slab on a plinth (sloping ground) + ramps down to the street at the glass and the door
    const ramps: { cx: number; cy: number; cz: number; hx: number; hy: number; hz: number; ry: number; rx: number }[] = [];
    if (plinth > 0) {
      box(0, -plinth / 2, -D / 2, W + 0.3, plinth, D + 0.3, TILE, false);
      const h = Math.max(0, step);
      if (h > 0.08) {
        const run = Math.max(3, h * 7), len = Math.sqrt(run * run + h * h), a = Math.atan2(h, run), t = 0.5;
        const ramp = (ry: number, ox: number, oz: number, width: number) => {
          // local ramp frame: runs along +Z away from the hall, top surface from y 0 (hall edge) to −h
          const g = new THREE.BoxGeometry(width, t, len);
          g.translate(0, -t / 2, len / 2);
          g.rotateX(a);
          g.rotateY(ry);
          g.translate(ox, 0.06, oz);
          mb.addGeo(g, SAND, 1, 0);
          // collider centre = the box centre after the same transforms
          const cy = -(t / 2) * Math.cos(a) - (len / 2) * Math.sin(a);
          const cz = -(t / 2) * Math.sin(a) + (len / 2) * Math.cos(a);
          ramps.push({ cx: ox + Math.sin(ry) * cz, cy: 0.06 + cy, cz: oz + Math.cos(ry) * cz, hx: width / 2, hy: t / 2, hz: len / 2, ry, rx: a });
        };
        ramp(0, 0, 0, W);
        ramp(this.doorSide * (Math.PI / 2), this.doorSide * W / 2, this.doorZ, C.doorW + 2);
      }
    }
    // back wall + coral skirting
    part = P_BACK;
    box(0, H / 2, -D + 0.2, W, H, 0.4, CREAM);
    box(0, 0.5, -D + 0.45, W - 0.8, 1, 0.1, CORAL, false);
    // side walls (the door side split round the service door)
    const sx = this.doorSide;
    part = P_SIDE;
    box(-sx * (W / 2 - 0.2), H / 2, -D / 2, 0.4, H, D, CREAM);
    part = P_DOORSIDE;
    const dz0 = this.doorZ - C.doorW / 2, dz1 = this.doorZ + C.doorW / 2;
    box(sx * (W / 2 - 0.2), H / 2, (-D + dz0) / 2, 0.4, H, dz0 + D, CREAM);
    box(sx * (W / 2 - 0.2), H / 2, dz1 / 2, 0.4, H, -dz1, CREAM);
    box(sx * (W / 2 - 0.2), (C.doorH + H) / 2, this.doorZ, 0.4, H - C.doorH, C.doorW, CREAM);
    // door frame (coral) + striped kerb
    box(sx * (W / 2 + 0.05), C.doorH + 0.2, this.doorZ, 0.2, 0.4, C.doorW + 0.6, CORAL, false);
    box(sx * (W / 2 + 0.05), C.doorH / 2, dz0 - 0.2, 0.2, C.doorH, 0.4, CORAL, false);
    box(sx * (W / 2 + 0.05), C.doorH / 2, dz1 + 0.2, 0.2, C.doorH, 0.4, CORAL, false);
    box(sx * (W / 2 - 3), 0.07, this.doorZ, 6, 0.01, C.doorW - 0.4, BUTTER, false, 1.1);
    // roof slab + aqua fascia band over the glass (the sign hangs on it) + cornice
    part = P_ROOF;
    box(0, H + 0.25, -D / 2, W + 0.6, 0.5, D + 0.6, SAND);
    const glassTop = this.sill + this.rows * this.paneH;
    box(0, (glassTop + H + 0.5) / 2, 0.25, W + 0.8, H + 0.5 - glassTop, 0.9, AQUA);
    box(0, H + 0.6, 0.3, W + 1.2, 0.2, 1.4, CREAM, false);
    // corner piers + mullions + transoms (no colliders on the thin frame: the panes carry them)
    part = 0;
    box(-W / 2 - 0.15, H / 2, 0, 0.7, H, 0.7, CORAL);
    box(W / 2 + 0.15, H / 2, 0, 0.7, H, 0.7, CORAL);
    for (let i = 1; i < this.cols; i++) box(-W / 2 + i * this.paneW, glassTop / 2, 0, 0.16, glassTop, 0.24, FRAME, false);
    for (let r = 0; r <= this.rows; r++) box(0, this.sill + r * this.paneH, 0, W, r === 0 ? 0.08 : 0.14, 0.26, FRAME, false);
    // ceiling light panels (vertex colour > 1 → they glow) + a light strip over the glass
    part = P_ROOF;
    for (let z = -3; z > -D + 2; z -= 5) for (let x = -W / 2 + 4; x < W / 2 - 3; x += 7) box(x, H - 0.05, z, 4.2, 0.08, 1.2, 0xffffff, false, 2.6);
    box(0, glassTop + 0.1, -0.5, W - 1, 0.08, 0.3, 0xfff1dc, false, 2.2);
    // mezzanine (second display floor) along the back, butter rail, columns
    const mz0 = -D + 0.4, mz1 = -D + 6.2, my = 4.6;
    part = P_MEZZ;
    box(0, my, (mz0 + mz1) / 2, W - 0.8, 0.3, mz1 - mz0, SAND);
    box(0, my + 0.6, mz1 - 0.05, W - 0.8, 0.9, 0.1, BUTTER, false, 1.15);
    for (const x of [-W / 2 + 4, -W / 4 - 1.5, W / 4 + 1.5, W / 2 - 4]) box(x, my / 2, mz1 - 0.3, 0.45, my, 0.45, CREAM);
    // paint booth: mint box along the back wall, open at both ends (roller doors), lamps inside
    const B = this.booth, bh = B.h, bz = (B.z0 + B.z1) / 2;
    part = P_BOOTH;
    box(0, bh / 2, B.z1 - 0.1, bl, bh, 0.2, MINT);
    box(0, bh / 2, B.z0 + 0.1, bl, bh, 0.2, MINT);
    box(0, bh + 0.15, bz, bl + 0.3, 0.3, bw + 0.2, MINT);
    box(0, bh - 0.12, bz, bl - 0.6, 0.06, bw - 1, 0xffffff, false, 2.4);
    box(0, 0.07, bz, bl + 4, 0.01, bw - 0.6, 0x3a3f4a, false);
    for (const e of [-1, 1]) box(e * (bl / 2 + 0.1), bh + 0.5, bz, 0.25, 0.4, bw + 0.4, CORAL, false, 1.2);
    // forecourt kerb line
    part = 0;
    box(0, 0.02, 2.2, W + 2, 0.02, 0.3, BUTTER, false, 1.05);
    const sm = shellMaterials(this.hideU);
    this.shellMat = sm.mat;
    this.shellDepth = sm.depth;
    this.shell = new THREE.Mesh(mb.build(), sm.mat);
    this.shell.customDepthMaterial = sm.depth;
    this.shell.castShadow = true;
    this.shell.receiveShadow = true;
    this.root.add(this.shell);

    // ── panes ──
    const n = this.cols * this.rows;
    this.paneMesh = new THREE.InstancedMesh(shared.paneGeo, shared.paneMat, n);
    this.paneMesh.renderOrder = 2;
    for (let i = 0; i < n; i++) this.paneMatrix(i, false);
    this.paneMesh.computeBoundingSphere(); // panes only ever shrink (broken): the intact sphere stays valid
    this.root.add(this.paneMesh);

    // ── platforms + display picks (seeded) ──
    const R = rng(seed * 7919 + 17);
    const frontZ = -Math.max(5.2, D * 0.24);
    const slots: [number, number][] = [];
    for (let i = 0; i < 4; i++) slots.push([(i - 1.5) * Math.min(8.4, (W - 7) / 3.4), frontZ]);
    for (let i = 0; i < 3; i++) slots.push([(i - 1) * Math.min(9.6, (W - 8) / 2.4), Math.min(backRowZ, frontZ - C.platformD - 1.6)]);
    const starSlot = 5;
    const picks = DISPLAY.slice();
    for (let i = 0; i < slots.length; i++) {
      const star = i === starSlot;
      let defId: string;
      if (star) defId = STARS[Math.floor(R() * STARS.length) % STARS.length];
      else defId = picks.splice(Math.floor(R() * picks.length) % picks.length, 1)[0] ?? 'sedan';
      this.platforms.push({ lx: slots[i][0], lz: slots[i][1], y: 0.25, angle: R() * Math.PI * 2, defId, color: COLORS[Math.floor(R() * COLORS.length) % COLORS.length], star, car: null });
    }
    this.plats = new THREE.InstancedMesh(shared.platGeo, shared.platMat, this.platforms.length);
    this.plats.receiveShadow = true;
    this.root.add(this.plats);
    this.writePlatforms();
    this.plats.computeBoundingSphere(); // they turn in place
    for (const p of this.platforms) {
      const hy = p.star ? 0.2 : 0.125;
      cols.push({ cx: p.lx, cy: hy, cz: p.lz, hx: -1, hy, hz: SHOWROOM.platformD / 2, mat: 'metal', part: 0 });
    }

    // ── booth roller doors ──
    this.doors = new THREE.InstancedMesh(shared.doorGeo, shared.doorMat, 2);
    this.root.add(this.doors);
    this.writeDoors();
    this.doors.computeBoundingSphere(); // closed = the biggest

    // ── neon sign (canvas texture, own material: same program as every other site) ──
    this.signW = Math.min(12, W * 0.62);
    this.signTex = makeSignTexture(name);
    this.signMat = new THREE.MeshBasicMaterial({ map: this.signTex, transparent: true, depthWrite: false, toneMapped: false, side: THREE.DoubleSide });
    this.sign = new THREE.Mesh(new THREE.PlaneGeometry(this.signW, this.signW * 0.16), this.signMat);
    this.signHome.set(0, (glassTop + H + 0.5) / 2, 0.75);
    this.sign.position.copy(this.signHome);
    this.sign.renderOrder = 3;
    this.root.add(this.sign);

    ctx.engine.scene.add(this.root);
    this.root.updateMatrixWorld(true);

    // ── physics: one fixed body, a cuboid per wall / slab, a cylinder per platform, a cuboid per pane ──
    const phys = ctx.physics;
    _q.setFromAxisAngle(_up, yaw);
    this.body = phys.world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(pos.x, pos.y, pos.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }));
    const grp = groups(G.WORLD, G.ALL);
    for (const c of cols) {
      const desc = c.hx < 0 ? RAPIER.ColliderDesc.cylinder(c.hy, c.hz) : RAPIER.ColliderDesc.cuboid(c.hx, c.hy, c.hz);
      desc.setTranslation(c.cx, c.cy, c.cz).setCollisionGroups(grp).setFriction(0.8);
      const col = phys.world.createCollider(desc, this.body);
      phys.tag(col, { kind: c.hx < 0 ? 'ground' : 'building', material: c.mat, id: -1, data: { showroom: id } });
      if (c.hx >= 0) {
        (this.partCols[c.part] ??= []).push(col);
        this.shellCols.push(col.handle);
      }
    }
    if (plinth > 0) {
      // the floor slab carries the cars (town ground slopes under it), ramps lead in
      const desc = RAPIER.ColliderDesc.cuboid(W / 2, 0.25, D / 2).setTranslation(0, 0.06 - 0.25, -D / 2).setCollisionGroups(grp).setFriction(0.9);
      phys.tag(phys.world.createCollider(desc, this.body), { kind: 'road', material: 'concrete', id: -1, data: { showroom: id } });
      for (const r of ramps) {
        _q2.setFromEuler(_e.set(r.rx, r.ry, 0, 'YXZ'));
        const rd = RAPIER.ColliderDesc.cuboid(r.hx, r.hy, r.hz).setTranslation(r.cx, r.cy, r.cz).setRotation({ x: _q2.x, y: _q2.y, z: _q2.z, w: _q2.w }).setCollisionGroups(grp).setFriction(0.9);
        phys.tag(phys.world.createCollider(rd, this.body), { kind: 'road', material: 'concrete', id: -1, data: { showroom: id } });
      }
    }
    for (let i = 0; i < n; i++) {
      this.paneCenter(i, _v);
      const desc = RAPIER.ColliderDesc.cuboid(this.paneW / 2 - 0.05, this.paneH / 2 - 0.05, 0.06).setTranslation(_v.x, _v.y, _v.z).setCollisionGroups(grp).setFriction(0.2);
      const col = phys.world.createCollider(desc, this.body);
      phys.tag(col, { kind: 'building', material: 'glass', id: -1, data: { showroom: id, pane: i } });
      this.paneCols.push(col);
    }
    this.registerDamage();
  }

  // ───────────────────────────── info ─────────────────────────────
  /** ShowroomSiteInfo.panes */
  get panes(): number {
    return this.cols * this.rows;
  }

  /** hall frame → LOCAL world */
  toWorld(lx: number, ly: number, lz: number, out: THREE.Vector3): THREE.Vector3 {
    const c = Math.cos(this.yaw), s = Math.sin(this.yaw);
    return out.set(this.position.x + lx * c + lz * s, this.position.y + ly, this.position.z - lx * s + lz * c);
  }

  /** LOCAL world → hall frame */
  toHall(x: number, y: number, z: number, out: THREE.Vector3): THREE.Vector3 {
    const c = Math.cos(this.yaw), s = Math.sin(this.yaw);
    const dx = x - this.position.x, dz = z - this.position.z;
    return out.set(dx * c - dz * s, y - this.position.y, dx * s + dz * c);
  }

  /** Direction hall → world (no translation). */
  dirToWorld(lx: number, lz: number, out: THREE.Vector3): THREE.Vector3 {
    const c = Math.cos(this.yaw), s = Math.sin(this.yaw);
    return out.set(lx * c + lz * s, 0, -lx * s + lz * c);
  }

  /** Exit pose (LOCAL): just inside the service door, facing out. */
  exitPose(): { position: { x: number; y: number; z: number }; yaw: number } {
    this.toWorld(this.doorSide * (this.W / 2 - 4), 0, this.doorZ, _v);
    return { position: { x: _v.x, y: _v.y + 0.1, z: _v.z }, yaw: this.yaw + this.doorSide * (Math.PI / 2) };
  }

  /** Arrival pose (LOCAL) for teleports: the forecourt, `dist` m out, facing the glass. */
  forecourt(dist: number): { position: { x: number; y: number; z: number }; yaw: number } {
    this.toWorld(0, 0, dist, _v);
    return { position: { x: _v.x, y: _v.y, z: _v.z }, yaw: this.yaw + Math.PI };
  }

  inDoor(h: THREE.Vector3): boolean {
    const ax = this.doorSide * h.x;
    return ax > this.W / 2 - 8 && ax < this.W / 2 + 2 && Math.abs(h.z - this.doorZ) < 3 && h.y > -1 && h.y < 4;
  }

  inHall(h: THREE.Vector3): boolean {
    return Math.abs(h.x) < this.W / 2 - 0.3 && h.z < -0.3 && h.z > -this.D + 0.4 && h.y > -1 && h.y < this.H - 1;
  }

  inBooth(h: THREE.Vector3): boolean {
    if (this.partDown(P_BOOTH)) return false;
    const B = this.booth;
    return h.x > B.x0 && h.x < B.x1 && h.z > B.z0 && h.z < B.z1 && h.y > -1 && h.y < B.h;
  }

  // ───────────────────────────── glass ─────────────────────────────
  private paneCenter(i: number, out: THREE.Vector3): THREE.Vector3 {
    const c = i % this.cols, r = Math.floor(i / this.cols);
    return out.set(-this.W / 2 + (c + 0.5) * this.paneW, this.sill + (r + 0.5) * this.paneH, 0);
  }

  private paneMatrix(i: number, broken: boolean): void {
    this.paneCenter(i, _v);
    _s.set(broken ? 0 : this.paneW - 0.14, broken ? 0 : this.paneH - 0.12, broken ? 0 : 1);
    _m.compose(_v, _q2.identity(), _s);
    this.paneMesh.setMatrixAt(i, _m);
    this.paneMesh.instanceMatrix.needsUpdate = true;
  }

  /** Break the panes overlapping hall-x range [x0, x1] up to height yTop. Returns how many broke. */
  breakRange(x0: number, x1: number, yTop: number, push: THREE.Vector3 | null, speed: number): number {
    let n = 0;
    for (let i = 0; i < this.paneBroken.length; i++) {
      if (this.paneBroken[i]) continue;
      const c = i % this.cols, r = Math.floor(i / this.cols);
      const px0 = -this.W / 2 + c * this.paneW, px1 = px0 + this.paneW;
      if (px1 < x0 || px0 > x1 || this.sill + r * this.paneH > yTop) continue;
      this.breakPane(i, push, speed, n);
      n++;
    }
    if (n > 0) {
      this.toWorld((x0 + x1) / 2, 2, 0, _v2);
      this.ctx.events.emit('showrooms.smash', { site: this.id, position: _v2, panes: n, speed });
    }
    return n;
  }

  breakPane(i: number, push: THREE.Vector3 | null, speed: number, k = 0): void {
    if (this.paneBroken[i]) return;
    this.paneBroken[i] = 1;
    this.broken++;
    this.paneMatrix(i, true);
    this.paneCols[i]?.setEnabled(false);
    const ctx = this.ctx;
    this.paneCenter(i, _v);
    this.toWorld(_v.x, _v.y, _v.z, _v2);
    try {
      ctx.fx.glassShards(_v2, k < 4 ? 26 : 12);
      if (k === 0) ctx.events.emit('glassBreak', { position: _v2, shattered: true });
    } catch {
      /* fx */
    }
    // a few real shards that bounce and settle on the floor (D01 debris, glass look)
    const dbg = ctx.damage?.debris;
    if (dbg && k < 6) {
      const sp = Math.min(18, 2 + speed * 0.3);
      if (push) _s.copy(push).setY(0).normalize().multiplyScalar(sp);
      else this.dirToWorld(0, -1, _s).multiplyScalar(sp * 0.6);
      try {
        dbg.burst(_v2, { count: 3, size: 0.35, look: 'glass', velocity: _s, speed: 3 });
      } catch {
        /* debris pool full */
      }
    }
    // D04 glitter on the floor behind the glass
    if (k < 4) {
      const craters = (ctx as { craters?: { mark(p: THREE.Vector3, r: number, kind: string, life?: number): void } }).craters;
      const side = push && this.dirToWorld(0, 1, _s).dot(push) > 0 ? 2.5 : -2.5;
      this.paneCenter(i, _v);
      this.toWorld(_v.x, 0, side, _v2);
      try {
        craters?.mark(_v2, 2.2, 'glitter', 120);
      } catch {
        /* craters optional */
      }
    }
  }

  // ───────────────────────────── neon sign ─────────────────────────────
  signHit(amount: number, dir: THREE.Vector3 | null): void {
    if (this.signDown) return;
    if (amount >= SHOWROOM.signDp) {
      if (this.signFlick <= 0) this.signFlick = 0.9;
      this.dropDir.copy(dir ?? this.dirToWorld(0, 1, _v));
    } else this.signSpark = Math.max(this.signSpark, 0.3);
  }

  private dropDir = new THREE.Vector3();

  private dropSign(): void {
    if (this.signDown) return;
    this.signDown = true;
    const ctx = this.ctx;
    this.sign.getWorldPosition(_v);
    this.sign.getWorldQuaternion(_q);
    const h = this.signW * 0.08;
    const desc = RAPIER.RigidBodyDesc.dynamic().setTranslation(_v.x, _v.y, _v.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }).setCcdEnabled(true);
    const out = this.dirToWorld(0, 1, _v2);
    if (this.dropDir.lengthSq() > 0.01) out.addScaledVector(this.dropDir.setY(0).normalize(), 0.6);
    desc.setLinvel(out.x * 2.5, -1, out.z * 2.5).setAngvel({ x: (Math.random() - 0.5) * 2, y: (Math.random() - 0.5) * 1.5, z: (Math.random() - 0.5) * 3 });
    const b = ctx.physics.world.createRigidBody(desc);
    const col = ctx.physics.world.createCollider(
      RAPIER.ColliderDesc.cuboid(this.signW / 2, h, 0.15).setMass(420).setCollisionGroups(groups(G.DEBRIS, G.ALL & ~G.NPC)).setFriction(0.7).setRestitution(0.15),
      b,
    );
    ctx.physics.tag(col, { kind: 'debris', material: 'metal' });
    this.signBody = b;
    try {
      ctx.fx.sparks(_v, out, 2.2);
    } catch {
      /* fx */
    }
    ctx.events.emit('showrooms.sign', { site: this.id, position: _v.clone() });
  }

  // ───────────────────────────── D01 ─────────────────────────────
  private registerDamage(): void {
    const dmg = this.ctx.damage;
    if (!dmg) return;
    const glassTop = this.sill + this.rows * this.paneH;
    const parts = [];
    for (let i = 0; i < this.paneBroken.length; i++) {
      this.paneCenter(i, _v);
      parts.push({ offset: new THREE.Vector3(_v.x, _v.y - glassTop / 2, 0), half: new THREE.Vector3(this.paneW / 2, this.paneH / 2, 0.3), hp: Infinity, material: 'glass' as const });
    }
    this.glassH = dmg.register({
      kind: 'glass', material: 'glass', center: this.toWorld(0, glassTop / 2, 0, new THREE.Vector3()),
      half: new THREE.Vector3(this.W / 2, glassTop / 2, 0.5), yaw: this.yaw, hp: Infinity, parts, noTarget: true, owner: this,
      colliders: this.paneCols.map((c) => c!.handle),
      onHit: (_h, hit) => this.onGlassHit(hit),
      onRestore: () => undefined,
    });
    // the shell: one handle, a part per wall / slab (holed one by one, the roof comes down without support)
    const W = this.W, D = this.D, H = this.H, sx = this.doorSide, B = this.booth;
    const at = (lx: number, ly: number, lz: number) => new THREE.Vector3(lx, ly - H / 2, lz + D / 2);
    const hp = SHOWROOM.partHp;
    this.shellH = dmg.register({
      kind: 'building', material: 'concrete', center: this.toWorld(0, H / 2, -D / 2, new THREE.Vector3()),
      half: new THREE.Vector3(W / 2 + 0.4, H / 2 + 0.6, D / 2 + 0.4), yaw: this.yaw, hp: Infinity, owner: this, noTarget: true,
      colliders: this.shellCols,
      parts: [
        { offset: at(0, H + 0.25, -D / 2), half: new THREE.Vector3(W / 2, 0.6, D / 2), hp: hp * 1.4 },
        { offset: at(0, H / 2, -D + 0.2), half: new THREE.Vector3(W / 2, H / 2, 0.5), hp },
        { offset: at(-sx * (W / 2 - 0.2), H / 2, -D / 2), half: new THREE.Vector3(0.5, H / 2, D / 2), hp },
        { offset: at(sx * (W / 2 - 0.2), H / 2, -D / 2), half: new THREE.Vector3(0.5, H / 2, D / 2), hp },
        { offset: at(0, this.mezzY, -D + 3.3), half: new THREE.Vector3(W / 2, 0.6, 2.9), hp: hp * 0.7 },
        { offset: at(0, B.h / 2, (B.z0 + B.z1) / 2), half: new THREE.Vector3((B.x1 - B.x0) / 2, B.h / 2, (B.z1 - B.z0) / 2), hp: hp * 0.5 },
      ],
      onHit: () => undefined,
      onPartDestroyed: (_h, part, hit) => this.breakPart(part + 1, hit.dir, hit.amount),
    });
    this.signH = dmg.register({
      kind: 'misc', material: 'neon', center: this.toWorld(this.signHome.x, this.signHome.y, this.signHome.z, new THREE.Vector3()),
      half: new THREE.Vector3(this.signW / 2, 1, 0.6), yaw: this.yaw, hp: Infinity, noTarget: true, owner: this,
      onHit: (_h, hit) => this.signHit(hit.amount, hit.dir),
    });
  }

  // ───────────────────────────── shell destruction ─────────────────────────────
  private get hidden(): number {
    return this.hideU.value;
  }

  partDown(p: number): boolean {
    return ((this.hideU.value >> p) & 1) === 1;
  }

  /** Knock shell part p down: hidden, colliders off, concrete debris + dust; the roof lands on the display cars. */
  breakPart(p: number, dir: THREE.Vector3 | null, amount: number): void {
    if (p <= 0 || this.partDown(p)) return;
    this.hideU.value |= 1 << p;
    this.doom[p] = -1;
    for (const c of this.partCols[p] ?? []) c.setEnabled(false);
    const ctx = this.ctx;
    const dbg = ctx.damage?.debris;
    const W = this.W, D = this.D, H = this.H;
    const push = Math.min(14, 3 + amount * 0.02);
    // pieces: a grid over the part, thrown along the hit, a share of them hot-free concrete in the shell's colours
    const piece = (lx: number, ly: number, lz: number, hx: number, hy: number, hz: number, color: number, shape: 'box' | 'slab', vy: number) => {
      if (!dbg) return;
      this.toWorld(lx, ly, lz, _v);
      _s.set((Math.random() - 0.5) * 3, vy + Math.random() * 2, (Math.random() - 0.5) * 3);
      if (dir) _s.addScaledVector(_v2.copy(dir).setY(0).normalize(), push * (0.5 + Math.random() * 0.6));
      _q.setFromAxisAngle(_up, this.yaw);
      try {
        dbg.spawn({ position: _v.clone(), quaternion: _q.clone(), half: new THREE.Vector3(hx, hy, hz), shape, look: 'concrete', color, velocity: _s.clone(), angular: new THREE.Vector3((Math.random() - 0.5) * 4, (Math.random() - 0.5) * 2, (Math.random() - 0.5) * 4), life: 40, settle: 'rubble' });
      } catch {
        /* pool full */
      }
    };
    const dust = (lx: number, ly: number, lz: number, k: number) => {
      this.toWorld(lx, ly, lz, _v);
      try {
        ctx.fx.dust(_v, k, 0xe9dcc6);
      } catch {
        /* fx */
      }
    };
    const sx = this.doorSide;
    if (p === P_ROOF) {
      // slabs drop into the hall, the cars under them are crushed, every pane left bursts, the sign goes
      const nx = 4, nz = 3;
      for (let i = 0; i < nx; i++)
        for (let k = 0; k < nz; k++) piece(-W / 2 + (i + 0.5) * (W / nx), H - 0.2, -D + (k + 0.5) * (D / nz), W / nx / 2 - 0.2, 0.25, D / nz / 2 - 0.2, 0xf3dcb2, 'slab', -2);
      for (let i = 0; i < 5; i++) dust(-W / 2 + (i + 0.5) * (W / 5), 1, -D / 2, 3.2);
      this.breakRange(-W, W, H, null, 8);
      this.signHit(SHOWROOM.signDp + 1, null);
      ctx.damage?.schedule({ position: this.toWorld(0, 0.8, -D / 2, new THREE.Vector3()), radius: Math.max(W, D) * 0.55, impulse: 4, kind: 'crush', source: 'showrooms.roof', sourceRef: this }, 0.55);
      this.toWorld(0, H / 2, -D / 2, _v);
      ctx.events.emit('bigMoment', { position: _v.clone(), score: 0.75, kind: 'collapse', radius: Math.max(W, D) });
      try {
        ctx.game.slowMo(0.4, 1.2);
      } catch {
        /* slow-mo */
      }
      // the mezzanine and the booth roof go with it
      if (!this.partDown(P_MEZZ)) this.doom[P_MEZZ] = 0.35;
    } else if (p === P_BACK) {
      for (let i = 0; i < 6; i++) for (let r = 0; r < 2; r++) piece(-W / 2 + (i + 0.5) * (W / 6), 1.5 + r * 4, -D + 0.2, W / 12 - 0.2, 1.8, 0.2, 0xfff4e0, 'box', 1);
      for (let i = 0; i < 3; i++) dust(-W / 3 + i * (W / 3), 1, -D + 1, 2.6);
      if (!this.partDown(P_MEZZ)) this.doom[P_MEZZ] = 0.4;
    } else if (p === P_SIDE || p === P_DOORSIDE) {
      const x = (p === P_SIDE ? -sx : sx) * (W / 2 - 0.2);
      for (let i = 0; i < 4; i++) for (let r = 0; r < 2; r++) piece(x, 1.5 + r * 4, -D + (i + 0.5) * (D / 4), 0.2, 1.8, D / 8 - 0.2, 0xfff4e0, 'box', 1);
      for (let i = 0; i < 3; i++) dust(x, 1, -D / 6 - i * (D / 3), 2.6);
    } else if (p === P_MEZZ) {
      for (let i = 0; i < 4; i++) piece(-W / 2 + (i + 0.5) * (W / 4), this.mezzY, -D + 3.3, W / 8 - 0.3, 0.16, 2.6, 0xf3dcb2, 'slab', -1);
      dust(0, 1, -D + 3.3, 3);
    } else if (p === P_BOOTH) {
      const B = this.booth;
      for (let i = 0; i < 4; i++) piece(B.x0 + (i + 0.5) * ((B.x1 - B.x0) / 4), 1.6, (B.z0 + B.z1) / 2, 0.7, 1.4, 0.12, 0x9ee0c8, 'box', 2);
      dust(0, 1, (this.booth.z0 + this.booth.z1) / 2, 2.4);
    }
    // support: the roof needs the back wall and one side, or both sides
    if (!this.partDown(P_ROOF) && this.doom[P_ROOF] < 0) {
      const back = this.partDown(P_BACK), a = this.partDown(P_SIDE), b = this.partDown(P_DOORSIDE);
      if ((back && (a || b)) || (a && b)) this.doom[P_ROOF] = 0.6;
    }
    try {
      ctx.audio.ui('back');
    } catch {
      /* audio */
    }
    this.toWorld(0, 2, -D / 2, _v2);
    ctx.events.emit('showrooms.wall', { site: this.id, part: PART_NAMES[p] ?? String(p), position: _v2 });
  }

  /** The whole hall down (agent / god menu): walls first, the roof on top. */
  collapse(): void {
    this.breakPart(P_SIDE, null, 100);
    this.breakPart(P_BACK, null, 100);
  }

  private onGlassHit(hit: DamageHit): void {
    if (hit.amount < SHOWROOM.paneDp) return;
    this.toHall(hit.point.x, hit.point.y, hit.point.z, _v);
    const r = Math.max(1, Math.min(14, (hit.input.radius ?? 2) * 0.7 * Math.min(1, hit.amount / 60)));
    const n = this.breakRange(_v.x - r, _v.x + r, _v.y + r, hit.dir, hit.amount * 0.2);
    if (n === 0 && hit.part >= 0 && hit.part < this.paneBroken.length) this.breakPane(hit.part, hit.dir, 6);
  }

  // ───────────────────────────── per frame ─────────────────────────────
  private writePlatforms(): void {
    for (let i = 0; i < this.platforms.length; i++) {
      const p = this.platforms[i];
      _v.set(p.lx, 0, p.lz);
      _q.setFromAxisAngle(_up, p.angle);
      _s.set(1, p.star ? 1.6 : 1, 1);
      _m.compose(_v, _q, _s);
      this.plats.setMatrixAt(i, _m);
    }
    this.plats.instanceMatrix.needsUpdate = true;
  }

  private writeDoors(): void {
    const B = this.booth;
    const h = B.h * (1 - this.doorOpen * 0.9);
    for (let e = 0; e < 2; e++) {
      _v.set(e ? B.x1 : B.x0, B.h - h / 2, (B.z0 + B.z1) / 2);
      _s.set(1, h, B.z1 - B.z0 - 0.3);
      _m.compose(_v, _q2.identity(), _s);
      this.doors.setMatrixAt(e, _m);
    }
    this.doors.instanceMatrix.needsUpdate = true;
  }

  /** Every frame while within the interior distance. `boothNear` = the player is close to the booth. */
  update(dt: number, boothNear: boolean): void {
    this.time += dt;
    const w = (SHOWROOM.platformDegS * Math.PI) / 180;
    const da = w * dt;
    for (const p of this.platforms) p.angle = (p.angle + da) % (Math.PI * 2);
    this.writePlatforms();
    // display cars (and whatever wreck is left on a platform) turn with it while they sleep
    for (const p of this.platforms) {
      const car = p.car;
      const b = car?.body;
      if (!car || !b || !car.alive) continue;
      const fixed = b.bodyType() === RAPIER.RigidBodyType.Fixed;
      if (!fixed && !b.isSleeping()) continue;
      this.toWorld(p.lx, 0, p.lz, _v);
      const t = b.translation(_rv);
      const dx = t.x - _v.x, dz = t.z - _v.z;
      if (dx * dx + dz * dz > 2.6 * 2.6 || Math.abs(t.y - _v.y) > 2) continue;
      const c = Math.cos(da), s = Math.sin(da);
      _tp.x = _v.x + dx * c + dz * s;
      _tp.y = t.y;
      _tp.z = _v.z - dx * s + dz * c;
      const r = b.rotation(_rq);
      _q.setFromAxisAngle(_up, da);
      _q2.set(r.x, r.y, r.z, r.w).premultiply(_q);
      _tq.x = _q2.x;
      _tq.y = _q2.y;
      _tq.z = _q2.z;
      _tq.w = _q2.w;
      b.setTranslation(_tp, false);
      b.setRotation(_tq, false);
    }
    // parts that lost their support come down
    for (let p = 1; p < this.doom.length; p++) {
      if (this.doom[p] < 0) continue;
      this.doom[p] -= dt;
      if (this.doom[p] <= 0) this.breakPart(p, null, 40);
    }
    // roller doors
    const want = boothNear && !this.partDown(P_BOOTH) ? 1 : 0;
    if (want !== this.doorOpen) {
      this.doorOpen = want > this.doorOpen ? Math.min(1, this.doorOpen + dt * 4) : Math.max(0, this.doorOpen - dt * 0.8);
      this.writeDoors();
    }
    // sign: flicker → drop; fallen: follow its body
    if (this.signFlick > 0) {
      this.signFlick -= dt;
      const on = Math.sin(this.time * 47) * Math.sin(this.time * 13) > 0.1;
      this.signMat.color.setScalar(on ? 1 : 0.15);
      if (Math.random() < dt * 12) {
        this.sign.getWorldPosition(_v);
        _v.x += (Math.random() - 0.5) * this.signW;
        try {
          this.ctx.fx.sparks(_v, this.dirToWorld(0, 1, _v2), 0.8);
        } catch {
          /* fx */
        }
      }
      if (this.signFlick <= 0) {
        this.signMat.color.setScalar(0.35);
        this.dropSign();
      }
    } else if (this.signSpark > 0) {
      this.signSpark -= dt;
      this.signMat.color.setScalar(Math.sin(this.time * 60) > 0 ? 1 : 0.4);
      if (this.signSpark <= 0) this.signMat.color.setScalar(1);
    } else if (this.signDown) {
      // a dying tube: rare flickers on the ground
      this.signMat.color.setScalar(Math.sin(this.time * 31) > 0.97 ? 0.9 : 0.3);
    }
    const sb = this.signBody;
    if (sb) {
      const t = sb.translation(_rv);
      const r = sb.rotation(_rq);
      _v.set(t.x, t.y, t.z);
      this.root.worldToLocal(_v);
      this.sign.position.copy(_v);
      _q.set(r.x, r.y, r.z, r.w);
      _q2.setFromAxisAngle(_up, -this.yaw);
      this.sign.quaternion.copy(_q2.multiply(_q));
    }
  }

  setInterior(on: boolean): void {
    if (on === this.interiorOn) return;
    this.interiorOn = on;
    this.plats.visible = on;
    this.doors.visible = on;
  }

  // ───────────────────────────── display cars ─────────────────────────────
  /** Spawn one missing display car per call (spread over frames). true = all present. */
  spawnCars(): boolean {
    const fleet = this.ctx.fleet;
    if (!fleet) return true;
    for (let k = 0; k < this.platforms.length; k++) {
      const i = (this.spawnNext + k) % this.platforms.length;
      const p = this.platforms[i];
      if (p.car) continue;
      this.spawnNext = i + 1;
      this.toWorld(p.lx, p.star ? 0.4 : 0.25, p.lz, _v);
      const h = fleet.spawn(p.defId, { position: { x: _v.x, y: _v.y, z: _v.z }, yaw: this.yaw + p.angle }, { ai: 'parked', color: p.color, seed: this.seed * 31 + i });
      if (h) (h as { pinned?: boolean }).pinned = true;
      p.car = h ?? null;
      return false;
    }
    this.carsOn = true;
    return true;
  }

  get hasCars(): boolean {
    for (const p of this.platforms) if (p.car) return true;
    return false;
  }

  despawnCars(): void {
    for (const p of this.platforms) {
      if (p.car?.alive) p.car.despawn();
      p.car = null;
    }
    this.carsOn = false;
  }

  /** Display cars thrown off their platforms (smashed into). */
  get displaced(): number {
    let n = 0;
    for (const p of this.platforms) {
      const car = p.car;
      if (!car) continue;
      if (!car.alive) {
        n++;
        continue;
      }
      this.toWorld(p.lx, 0, p.lz, _v);
      const q = car.position;
      if ((q.x - _v.x) ** 2 + (q.z - _v.z) ** 2 > 2.6 * 2.6) n++;
    }
    return n;
  }

  /** The cars on their platforms (for the turntable after a restore). */
  awakeCars(): number {
    let n = 0;
    for (const p of this.platforms) if (p.car?.body && p.car.alive && !p.car.body.isSleeping()) n++;
    return n;
  }

  // ───────────────────────────── restore / dispose ─────────────────────────────
  restore(): void {
    for (let i = 0; i < this.paneBroken.length; i++) {
      if (!this.paneBroken[i]) continue;
      this.paneBroken[i] = 0;
      this.paneMatrix(i, false);
      this.paneCols[i]?.setEnabled(true);
    }
    this.broken = 0;
    if (this.signBody) {
      this.ctx.physics.removeBody(this.signBody);
      this.signBody = null;
    }
    this.signDown = false;
    this.signFlick = 0;
    this.signSpark = 0;
    this.signMat.color.setScalar(1);
    this.sign.position.copy(this.signHome);
    this.sign.quaternion.identity();
    const wasOn = this.carsOn;
    this.despawnCars();
    this.carsOn = false;
    if (wasOn) this.spawnNext = 0;
    this.glassH?.restore();
    this.signH?.restore();
    if (this.hideU.value) {
      for (let p = 1; p < this.partCols.length; p++) for (const c of this.partCols[p] ?? []) c.setEnabled(true);
      this.hideU.value = 0;
    }
    this.doom.fill(-1);
    this.shellH?.restore();
  }

  dispose(): void {
    this.despawnCars();
    this.glassH?.unregister();
    this.signH?.unregister();
    this.shellH?.unregister();
    this.glassH = this.signH = this.shellH = null;
    if (this.signBody) this.ctx.physics.removeBody(this.signBody);
    this.signBody = null;
    if (this.body) this.ctx.physics.removeBody(this.body);
    this.body = null;
    this.paneCols.length = 0;
    this.root.removeFromParent();
    this.shell.geometry.dispose();
    this.shellMat.dispose();
    this.shellDepth.dispose();
    this.sign.geometry.dispose();
    this.signMat.dispose();
    this.signTex.dispose();
    this.paneMesh.dispose();
    this.plats.dispose();
    this.doors.dispose();
  }
}
