import * as THREE from 'three';
import { G, RAPIER, groups, type SurfaceMaterial } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import { Rng } from '../../core/rng';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import { newInfo, sampleTerrain } from '../../terrain/gen/height';
import { islandsNear, QUAY_FACE, QUAY_IN, RESORT_PAD, type Island } from '../../terrain/gen/islands';
import { FAR_SQUASH_PARS, HORIZON_UNIFORMS } from '../../terrain/horizon';
import { makeBeamGeometry, makeBeamMaterial } from '../../terrain/Features';
import type { SegmentDef, LinkDef, StructureHandle } from '../collapse/types';
import '../collapse/types';

/**
 * O02 · the island structures: the CLIFF-ISLAND LIGHTHOUSE (a stacked red-and-white tower registered with D03
 * `ctx.collapse.column`: hit it, it hinges over the cliff into the sea with its beam still turning, the lamp sparks out
 * on impact, steam + a 40 m splash) and the RESORT ISLANDS (3–6 pastel hotel towers that topple / pancake through
 * D03, pools glowing at night, a marina pier with moored boats, the runway's asphalt + markings + edge lights).
 *
 * Draws: ONE InstancedMesh of unit boxes + ONE of unit cylinders for every island structure in range (shared facade
 * material: windows lit at night, pool water, asphalt markings, planks, lamp glow by style), + a beam per lighthouse
 * at night. Records are ABSOLUTE; the root is a top-level group (core shifts it; instance matrices are root-relative,
 * re-based past 4 km like D03's chimneys). Built within `BUILD_R` (one island per scan), dropped beyond `DROP_R`.
 */

const BUILD_R = 8000;
const DROP_R = 10000;
const MAX_LH = 3;
const MAX_RESORT = 3;
const CAP_BOX = 640;
const CAP_CYL = 160;

/** Shader styles (aStyle). */
const ST = { facade: 0, lobby: 1, pool: 2, runway: 3, wood: 4, plain: 5, lamp: 6, roof: 7 } as const;

const PASTELS = [0xff9a8b, 0xffc29e, 0xa8e6cf, 0x8fd3de, 0xc7b8ee, 0xffe7a3, 0xfff4e0, 0xf7b6c8];

const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _c = new THREE.Color();
const ZERO = new THREE.Matrix4().makeScale(0, 0, 0);
const UP = new THREE.Vector3(0, 1, 0);
const INFO = newInfo();
/** Lighthouse spots per island key (ABSOLUTE; up to 140 terrain samples each, so cached). */
const SPOTS = new Map<string, { x: number; z: number; sx: number; sz: number; y: number }>();
const ground = (ax: number, az: number) => sampleTerrain(ax, az, INFO);

type MeshKind = 0 | 1; // 0 = boxes, 1 = cylinders

/** One drawn instance that follows a D03 segment frame (or a static frame: seg −1). */
interface Part {
  mesh: MeshKind;
  slot: number;
  seg: number;
  /** frame → instance (offset × rotation × scale) */
  local: THREE.Matrix4;
}

interface Built {
  kind: 'lighthouse' | 'resort';
  island: Island;
  parts: Part[];
  /** next free segment index (hotels) */
  segN: number;
  bodies: RAPIER.RigidBody[];
  handles: StructureHandle[];
  /** lighthouse only */
  lh?: LighthouseRec;
  /** resort only: the hotels (handle index, ABSOLUTE base, height) for targets */
  hotels?: { h: StructureHandle | null; ax: number; az: number; y: number; H: number }[];
}

interface LighthouseRec {
  ax: number;
  az: number;
  baseY: number;
  H: number;
  /** seaward unit direction (ABSOLUTE frame = LOCAL frame) */
  sx: number;
  sz: number;
  beam: THREE.Mesh;
  /** crown frame (root-relative position + rotation), written by D03 */
  crownP: THREE.Vector3;
  crownQ: THREE.Quaternion;
  lampSlot: number;
  lampOn: boolean;
  /** s left of the spark-out flicker (> 0 = flickering) */
  dying: number;
  angle: number;
  handle: StructureHandle | null;
}

export class IslandStructures {
  readonly root = new THREE.Group();
  private boxes: THREE.InstancedMesh;
  private cyls: THREE.InstancedMesh;
  private styleBox: THREE.InstancedBufferAttribute;
  private styleCyl: THREE.InstancedBufferAttribute;
  private free: [number[], number[]] = [[], []];
  private used: [number, number] = [0, 0];
  private dirty: [boolean, boolean] = [false, false];
  private mat: THREE.MeshStandardMaterial;
  private beamMat: THREE.ShaderMaterial;
  private beamGeo: THREE.BufferGeometry;
  readonly built = new Map<string, Built>();
  private scanT = 0;
  private slowT = 0;
  private hidden = false;

  constructor(private ctx: GameContext) {
    this.root.name = 'islands.structures';
    this.root.userData.owner = 'islands';
    const box = new THREE.BoxGeometry(1, 1, 1);
    box.deleteAttribute('uv');
    const cyl = new THREE.CylinderGeometry(0.96, 1, 1, 14, 1);
    cyl.deleteAttribute('uv');
    this.styleBox = new THREE.InstancedBufferAttribute(new Float32Array(CAP_BOX), 1);
    this.styleCyl = new THREE.InstancedBufferAttribute(new Float32Array(CAP_CYL), 1);
    box.setAttribute('aStyle', this.styleBox);
    cyl.setAttribute('aStyle', this.styleCyl);
    this.mat = structMaterial();
    this.boxes = this.makeMesh(box, CAP_BOX, 'islands.boxes');
    this.cyls = this.makeMesh(cyl, CAP_CYL, 'islands.cylinders');
    for (let i = CAP_BOX - 1; i >= 0; i--) this.free[0].push(i);
    for (let i = CAP_CYL - 1; i >= 0; i--) this.free[1].push(i);
    this.beamMat = makeBeamMaterial();
    this.beamMat.name = 'islands.beam';
    this.beamGeo = makeBeamGeometry(420, 30);
    ctx.engine.scene.add(this.root);
    try {
      warmMaterials(ctx, [
        { material: this.mat, instanced: 'color', shadow: true, geometry: box },
        { material: this.beamMat, geometry: this.beamGeo },
      ]);
    } catch {
      /* best effort */
    }
  }

  private makeMesh(geo: THREE.BufferGeometry, cap: number, name: string): THREE.InstancedMesh {
    const mesh = new THREE.InstancedMesh(geo, this.mat, cap);
    mesh.name = name;
    mesh.count = 0;
    mesh.frustumCulled = false;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.visible = false;
    mesh.userData.owner = 'islands';
    mesh.setColorAt(0, _c.set(0xffffff));
    this.root.add(mesh);
    return mesh;
  }

  // ─────────────────────────────── slots ───────────────────────────────

  private alloc(kind: MeshKind, style: number, color: number): number {
    const f = this.free[kind];
    if (!f.length) return -1;
    const s = f.pop()!;
    this.used[kind] = Math.max(this.used[kind], s + 1);
    const mesh = kind === 0 ? this.boxes : this.cyls;
    (kind === 0 ? this.styleBox : this.styleCyl).setX(s, style);
    (kind === 0 ? this.styleBox : this.styleCyl).needsUpdate = true;
    mesh.setColorAt(s, _c.setHex(color));
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    mesh.setMatrixAt(s, ZERO);
    this.dirty[kind] = true;
    return s;
  }

  private release(p: Part): void {
    if (p.slot < 0) return;
    const mesh = p.mesh === 0 ? this.boxes : this.cyls;
    mesh.setMatrixAt(p.slot, ZERO);
    this.free[p.mesh].push(p.slot);
    this.dirty[p.mesh] = true;
    p.slot = -1;
  }

  /** A part: `frameLocal` maps the unit piece into its segment / static frame. */
  private part(b: Built, mesh: MeshKind, seg: number, style: number, color: number, ox: number, oy: number, oz: number, sx: number, sy: number, sz: number, yaw = 0): Part | null {
    const slot = this.alloc(mesh, style, color);
    if (slot < 0) return null;
    const local = new THREE.Matrix4().compose(_v.set(ox, oy, oz), _q.setFromAxisAngle(UP, yaw), _s.set(sx, sy, sz));
    const p: Part = { mesh, slot, seg, local };
    b.parts.push(p);
    return p;
  }

  /** Write every part of segment `seg` from its LOCAL frame (null = hidden). */
  private writeSeg(b: Built, seg: number, frame: THREE.Matrix4 | null): void {
    const rp = this.root.position;
    for (const p of b.parts) {
      if (p.seg !== seg || p.slot < 0) continue;
      const mesh = p.mesh === 0 ? this.boxes : this.cyls;
      if (!frame) mesh.setMatrixAt(p.slot, ZERO);
      else {
        _m.multiplyMatrices(frame, p.local);
        _m.elements[12] -= rp.x;
        _m.elements[13] -= rp.y;
        _m.elements[14] -= rp.z;
        mesh.setMatrixAt(p.slot, _m);
      }
      this.dirty[p.mesh] = true;
    }
  }

  /** Write the pending static parts (seg −1) in frame `f` and freeze them (seg −2: later static groups don't move them). */
  private writeStatic(b: Built, f: THREE.Matrix4): void {
    this.writeSeg(b, -1, f);
    for (const q of b.parts) if (q.seg === -1) q.seg = -2;
  }

  // ─────────────────────────────── streaming ───────────────────────────────

  update(dt: number, px: number, pz: number): void {
    const flat = this.ctx.env?.worldProfile?.profile === 'flat';
    if (flat !== this.hidden) {
      this.hidden = flat;
      this.root.visible = !flat;
      for (const b of this.built.values()) for (const body of b.bodies) body.setEnabled(!flat);
    }
    const realDt = this.ctx.engine.realDt ?? dt;
    if (this.slowT > 0) {
      this.slowT -= realDt;
      if (this.slowT <= 0) this.ctx.game.holdTimeScale('islands', null);
    }
    if (!flat) {
      this.scanT -= realDt;
      if (this.scanT <= 0) {
        this.scanT = 1;
        this.scan(px, pz);
      }
    }
    // beams + lamps
    const night = GLOBAL_UNIFORMS.uNight.value;
    for (const b of this.built.values()) {
      const L = b.lh;
      if (!L) continue;
      L.angle += dt * 0.85;
      if (L.dying > 0) {
        L.dying -= realDt;
        const on = L.dying > 0 && Math.sin(L.dying * 60) > 0.1;
        this.cyls.setColorAt(L.lampSlot, _c.setHex(on ? 0xfff1c8 : 0x2a2a2e));
        if (this.cyls.instanceColor) this.cyls.instanceColor.needsUpdate = true;
        L.beam.visible = on && night > 0.05;
        if (L.dying <= 0) L.lampOn = false;
      } else L.beam.visible = L.lampOn && night > 0.05;
      if (L.beam.visible) {
        L.beam.position.copy(L.crownP);
        L.beam.quaternion.copy(L.crownQ).multiply(_q.setFromAxisAngle(UP, L.angle));
      }
    }
    this.rebase();
    this.upload(0);
    this.upload(1);
  }

  private upload(k: MeshKind): void {
    if (!this.dirty[k]) return;
    this.dirty[k] = false;
    const mesh = k === 0 ? this.boxes : this.cyls;
    mesh.count = this.used[k];
    mesh.visible = this.used[k] > 0;
    mesh.instanceMatrix.needsUpdate = true;
  }

  /** The root drifts with the floating origin: back to 0 past 4 km (instance matrices + beam frames absorb it). */
  private rebase(): void {
    const rp = this.root.position;
    if (Math.abs(rp.x) < 4000 && Math.abs(rp.z) < 4000) return;
    for (const [k, mesh] of [[0, this.boxes], [1, this.cyls]] as const) {
      const arr = mesh.instanceMatrix.array as Float32Array;
      for (let s = 0; s < this.used[k]; s++) {
        if (arr[s * 16] === 0 && arr[s * 16 + 5] === 0 && arr[s * 16 + 1] === 0) continue;
        arr[s * 16 + 12] += rp.x;
        arr[s * 16 + 13] += rp.y;
        arr[s * 16 + 14] += rp.z;
      }
      this.dirty[k] = true;
    }
    for (const b of this.built.values()) if (b.lh) b.lh.crownP.add(rp);
    rp.set(0, 0, 0);
  }

  private scan(px: number, pz: number): void {
    // drop the far ones
    for (const [key, b] of this.built) {
      const d = Math.sqrt((b.island.ax - px) ** 2 + (b.island.az - pz) ** 2);
      if (d > DROP_R) {
        this.destroy(b);
        this.built.delete(key);
      }
    }
    let lh = 0;
    let rs = 0;
    let list: { island: Island; dist: number }[];
    try {
      list = islandsNear(px, pz, BUILD_R, 24);
    } catch {
      return;
    }
    for (const { island: I } of list) {
      if (I.type === 'cliff' && lh < MAX_LH) {
        lh++;
        if (!this.built.has(I.key)) return this.tryBuild(I, () => this.buildLighthouse(I));
      } else if (I.type === 'resort' && rs < MAX_RESORT) {
        rs++;
        if (!this.built.has(I.key)) return this.tryBuild(I, () => this.buildResort(I));
      }
    }
  }

  private tryBuild(I: Island, fn: () => Built | null): void {
    try {
      const b = fn();
      if (b) this.built.set(I.key, b);
      else this.built.set(I.key, { kind: I.type === 'cliff' ? 'lighthouse' : 'resort', island: I, parts: [], segN: 0, bodies: [], handles: [] });
    } catch (err) {
      reportError(`[islands] building ${I.name} failed`, err);
      this.built.set(I.key, { kind: 'resort', island: I, parts: [], segN: 0, bodies: [], handles: [] }); // don't retry every second
    }
  }

  private destroy(b: Built): void {
    for (const h of b.handles) {
      try {
        h.unregister();
      } catch {
        /* gone */
      }
    }
    b.handles.length = 0;
    for (const body of b.bodies) this.ctx.physics.removeBody(body);
    b.bodies.length = 0;
    for (const p of b.parts) this.release(p);
    b.parts.length = 0;
    if (b.lh) {
      b.lh.beam.removeFromParent();
      b.lh = undefined;
    }
    if (this.used[0] && this.free[0].length === CAP_BOX) this.used[0] = 0;
    if (this.used[1] && this.free[1].length === CAP_CYL) this.used[1] = 0;
  }

  dispose(): void {
    for (const b of this.built.values()) this.destroy(b);
    this.built.clear();
    if (this.slowT > 0) this.ctx.game.holdTimeScale('islands', null);
    this.root.removeFromParent();
    this.boxes.geometry.dispose();
    this.cyls.geometry.dispose();
    this.boxes.dispose();
    this.cyls.dispose();
    this.mat.dispose();
    this.beamMat.dispose();
    this.beamGeo.dispose();
  }

  // ─────────────────────────────── helpers ───────────────────────────────

  private fixedBody(lx: number, ly: number, lz: number): RAPIER.RigidBody {
    const body = this.ctx.physics.world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(lx, ly, lz));
    if (this.hidden) body.setEnabled(false);
    return body;
  }

  private cuboid(body: RAPIER.RigidBody, hx: number, hy: number, hz: number, ox: number, oy: number, oz: number, yaw: number, material: SurfaceMaterial): number {
    const q = _q.setFromAxisAngle(UP, yaw);
    const c = this.ctx.physics.world.createCollider(
      RAPIER.ColliderDesc.cuboid(hx, hy, hz).setTranslation(ox, oy, oz).setRotation({ x: q.x, y: q.y, z: q.z, w: q.w }).setFriction(0.8).setCollisionGroups(groups(G.WORLD, G.ALL)),
      body,
    );
    this.ctx.physics.tag(c, { kind: 'building', material });
    return c.handle;
  }

  private static frame(out: THREE.Matrix4, lx: number, ly: number, lz: number, yaw: number): THREE.Matrix4 {
    return out.compose(_v2.set(lx, ly, lz), _q.setFromAxisAngle(UP, yaw), _s.set(1, 1, 1));
  }

  /** Slow-mo while a structure near the camera starts to fall (ABSOLUTE x / z). */
  private bigMoment(ax: number, az: number, scale: number): void {
    const cam = this.ctx.engine.camera.position;
    const o = this.ctx.origin.offset;
    if (Math.sqrt((cam.x + o.x - ax) ** 2 + (cam.z + o.z - az) ** 2) > 1800) return;
    this.ctx.game.holdTimeScale('islands', scale);
    this.slowT = 2.2;
  }

  // ─────────────────────────────── lighthouse ───────────────────────────────

  /** Where the lighthouse of a cliff island stands (ABSOLUTE) + its seaward direction. Pure-ish (terrain samples). */
  static lighthouseSpot(I: Island): { x: number; z: number; sx: number; sz: number; y: number } {
    const hit = SPOTS.get(I.key);
    if (hit) return hit;
    let sx = I.ax;
    let sz = I.az;
    const l = Math.sqrt(sx * sx + sz * sz) || 1;
    sx /= l; // away from the city = the open sea
    sz /= l;
    const lim = I.top * 0.85;
    let px = I.ax;
    let pz = I.az;
    for (let k = 0; k < 140; k++) {
      const nx = px + sx * 10;
      const nz = pz + sz * 10;
      if (ground(nx, nz) < lim) break;
      px = nx;
      pz = nz;
    }
    const x = px - sx * 16;
    const z = pz - sz * 16;
    const spot = { x, z, sx, sz, y: ground(x, z) };
    if (SPOTS.size > 256) SPOTS.clear();
    SPOTS.set(I.key, spot);
    return spot;
  }

  private buildLighthouse(I: Island): Built | null {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const spot = IslandStructures.lighthouseSpot(I);
    const ax = spot.x;
    const az = spot.z;
    let gmin = Infinity;
    for (let k = 0; k < 5; k++) {
      const a = (k / 4) * Math.PI * 2;
      gmin = Math.min(gmin, k === 4 ? ground(ax, az) : ground(ax + Math.cos(a) * 4, az + Math.sin(a) * 4));
    }
    if (!(gmin > 8)) return null;
    const baseY = gmin - 0.6;
    const rng = Rng.from(I.seed, 6201);
    const H = 30 + rng.range(0, 8);
    const n = 6;
    const r0 = 3.5;
    const r1 = 2.4;
    const hs = H / n;
    const cr = 2.6;
    const lx = ax - o.x;
    const lz = az - o.z;
    const b: Built = { kind: 'lighthouse', island: I, parts: [], segN: 0, bodies: [], handles: [] };
    // tower sections (red / white bands), crown parts (gallery, lamp, cap, finial) on segment n
    const yaw = Math.atan2(spot.sx, spot.sz);
    for (let i = 0; i < n; i++) {
      const r = r0 + (r1 - r0) * ((i + 0.5) / n);
      this.part(b, 1, i, ST.plain, i % 2 === 0 ? 0xf7f4ee : 0xd9544a, 0, 0, 0, r, hs, r);
    }
    const cy0 = -cr * 0.55; // crown frame centre is H + 0.55 cr
    this.part(b, 1, n, ST.plain, 0x3d4450, 0, cy0 + 0.25, 0, 3.4, 0.5, 3.4); // gallery deck
    this.part(b, 1, n, ST.plain, 0x3d4450, 0, cy0 + 0.75, 0, 3.25, 0.5, 3.25); // railing band
    const lamp = this.part(b, 1, n, ST.lamp, 0xfff1c8, 0, cy0 + 1.8, 0, 1.7, 2.3, 1.7);
    this.part(b, 1, n, ST.plain, 0xd9544a, 0, cy0 + 3.3, 0, 2.1, 0.8, 2.1); // roof
    this.part(b, 1, n, ST.plain, 0x2d3440, 0, cy0 + 4.1, 0, 0.35, 1.0, 0.35); // finial
    // static: plinth + keeper's cottage (inland side) + its roof
    const S = -1;
    this.part(b, 0, S, ST.plain, 0xc9c3b8, 0, 0.3, 0, 9, 1.4, 9);
    this.part(b, 0, S, ST.facade, 0xfaf6ee, 0, 1.8, -9.5, 10, 3.6, 6, 0);
    this.part(b, 0, S, ST.roof, 0xc86450, 0, 4.0, -9.5, 10.6, 0.8, 6.6, 0);
    this.writeStatic(b, IslandStructures.frame(_m2, lx, baseY, lz, yaw));
    this.quay(b, I, false); // O02-b: the ferry landing at the cliff foot
    // colliders: one fixed body, a cylinder per section + the crown, a cuboid for the cottage
    const body = this.fixedBody(lx, baseY, lz);
    b.bodies.push(body);
    const cols: number[][] = [];
    for (let i = 0; i < n; i++) {
      const r = r0 + (r1 - r0) * ((i + 0.5) / n);
      const c = ctx.physics.world.createCollider(
        RAPIER.ColliderDesc.cylinder(hs / 2, r).setTranslation(0, (i + 0.5) * hs, 0).setFriction(0.8).setCollisionGroups(groups(G.WORLD, G.ALL)),
        body,
      );
      ctx.physics.tag(c, { kind: 'building', material: 'concrete' });
      cols.push([c.handle]);
    }
    const cc = ctx.physics.world.createCollider(
      RAPIER.ColliderDesc.cylinder(cr * 0.7, cr).setTranslation(0, H + cr * 0.55, 0).setCollisionGroups(groups(G.WORLD, G.ALL)),
      body,
    );
    ctx.physics.tag(cc, { kind: 'building', material: 'metal' });
    cols.push([cc.handle]);
    this.cuboid(body, 5, 1.8, 3, -9.5 * Math.sin(yaw), 1.8, -9.5 * Math.cos(yaw), yaw, 'concrete'); // the cottage (local −Z = inland)
    const beam = new THREE.Mesh(this.beamGeo, this.beamMat);
    const beam2 = new THREE.Mesh(this.beamGeo, this.beamMat);
    beam2.rotation.y = Math.PI;
    beam.add(beam2);
    beam.frustumCulled = false;
    beam2.frustumCulled = false;
    beam.renderOrder = 5;
    beam.visible = false;
    beam.userData.owner = 'islands';
    this.root.add(beam);
    const L: LighthouseRec = {
      ax, az, baseY, H, sx: spot.sx, sz: spot.sz, beam,
      crownP: new THREE.Vector3(), crownQ: new THREE.Quaternion(), lampSlot: lamp?.slot ?? -1,
      lampOn: true, dying: 0, angle: rng.range(0, 6.28), handle: null,
    };
    b.lh = L;
    // lamp centre relative to the crown frame (the beam pivots there)
    const lampOff = new THREE.Vector3(0, cy0 + 1.8, 0);
    const write = (i: number, m: THREE.Matrix4 | null): void => {
      this.writeSeg(b, i, m);
      if (i === n && !m) L.lampOn = false;
      if (i === n && m) {
        const rp = this.root.position;
        m.decompose(L.crownP, L.crownQ, _s);
        L.crownP.add(_v.copy(lampOff).applyQuaternion(L.crownQ)).sub(rp);
      }
    };
    const col = ctx.collapse?.column({
      base: new THREE.Vector3(lx, baseY, lz),
      height: H,
      radius: r0,
      topRadius: r1,
      segments: n,
      crown: { radius: cr, mass: 9000 },
      material: 'stone',
      massPerM: 26000,
      name: `${I.name} lighthouse`,
      kind: 'tower',
      colliders: cols,
      color: 0xf7f4ee,
      mode: 'auto',
      write,
      onFall: () => {
        this.bigMoment(ax, az, 0.45);
        ctx.events.emit('toast', { text: `🗼 ${I.name} lighthouse is going over!`, ms: 2500 });
      },
      onLand: (p, energy) => this.lighthouseLanded(L, p, energy),
      onRestore: () => {
        L.lampOn = true;
        L.dying = 0;
        if (L.lampSlot >= 0) {
          this.cyls.setColorAt(L.lampSlot, _c.setHex(0xfff1c8));
          if (this.cyls.instanceColor) this.cyls.instanceColor.needsUpdate = true;
        }
      },
    });
    if (col) {
      L.handle = col;
      b.handles.push(col);
    }
    // rest pose (D03 writes only on changes)
    for (let i = 0; i < n; i++) write(i, _m2.makeTranslation(lx, baseY + (i + 0.5) * hs, lz));
    write(n, _m2.makeTranslation(lx, baseY + H + cr * 0.55, lz));
    return b;
  }

  /** A falling block of the lighthouse hit something: the lamp sparks out, steam + a 40 m splash if it is the sea. */
  private lighthouseLanded(L: LighthouseRec, p: THREE.Vector3, energy: number): void {
    const fx = this.ctx.fx;
    const o = this.ctx.origin.offset;
    const lamp = _v.copy(L.crownP).add(this.root.position);
    try {
      if (L.lampOn && L.dying <= 0) {
        L.dying = 0.9;
        fx.sparks(lamp, UP, 3);
        fx.debrisBurst?.({ position: lamp, velocity: _v2.set(0, 6, 0), count: 14, size: 0.5, kind: 'panel' });
      }
      const g = ground(p.x + o.x, p.z + o.z);
      const wet = g < -0.5 || ground(lamp.x + o.x, lamp.z + o.z) < -0.5;
      if (wet) {
        const at = _v2.set(lamp.x, 0.2, lamp.z);
        fx.splash?.({ position: at, velocity: _v.set(0, -Math.min(60, 12 + Math.sqrt(Math.max(0, energy)) * 3), 0), size: 40 });
        fx.steam?.(at, 20);
        this.ctx.events.emit('vibrate', { pattern: [60, 40, 120] });
      } else fx.dust(p, 3, 0xd8d0c0);
    } catch {
      /* fx optional */
    }
  }

  // ─────────────────────────────── resort ───────────────────────────────

  private buildResort(I: Island): Built | null {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const low = ctx.quality.level === 'low';
    const rng = Rng.from(I.seed, 6202);
    const b: Built = { kind: 'resort', island: I, parts: [], segN: 0, bodies: [], handles: [], hotels: [] };
    const A = I.R * I.elong;
    const B = I.R;
    const cr = I.cr;
    const sr = I.sr;
    // island frame: u along (cr, sr), v along (−sr, cr)
    const toAbs = (u: number, v: number) => ({ x: I.ax + u * cr - v * sr, z: I.az + u * sr + v * cr });
    const axisYaw = Math.atan2(-sr, cr); // unit X → (cr, sr)
    const side = I.hillV >= 0 ? 1 : -1;
    // ── runway: S02 builds the island airport on the pad (O02-b); this asphalt + lights only stand in without it ──
    const half = I.runHalf;
    if (!ctx.airports) {
      const c = toAbs(0, 0);
      const f = IslandStructures.frame(_m2, c.x - o.x, I.top + 0.02, c.z - o.z, axisYaw);
      const S = -1;
      this.part(b, 0, S, ST.runway, 0x3c3f47, 0, 0, 0, half * 2, 0.3, 30);
      if (!low) for (let k = -half; k <= half + 1; k += 60) for (const sgn of [-1, 1]) this.part(b, 0, S, ST.lamp, 0xfff0c0, k, 0.35, sgn * 17, 0.5, 0.4, 0.5);
      // threshold lights (green / red)
      for (const e of [-1, 1]) for (let w = -15; w <= 15; w += 5) this.part(b, 0, S, ST.lamp, e < 0 ? 0x7dffb0 : 0xff7a6b, e * (half + 4), 0.35, w, 0.6, 0.4, 0.6);
      this.writeStatic(b, f);
    }
    // ── the ferry quay (terrain deck: this is its concrete, bollards, lamps and kiosk) ──
    this.quay(b, I, true);
    // ── hotels along the hill side ──
    const count = 3 + rng.int(0, 3);
    const body = this.fixedBody(I.ax - o.x, 0, I.az - o.z);
    b.bodies.push(body);
    const span = Math.min(0.62 * A, 620);
    let made = 0;
    for (let k = 0; k < count + 3 && made < count; k++) {
      const t = count === 1 ? 0 : (made / (count - 1)) * 2 - 1;
      const u = t * span + rng.range(-40, 40);
      const w = rng.range(20, 32);
      const d = rng.range(13, 18);
      const H = rng.range(20, 60);
      // behind the airport's fence: the pad reaches v = side·110 (+ its level margin), the hotels stand past it
      const v = side * Math.max((0.33 + rng.range(-0.05, 0.08)) * B, -RESORT_PAD.runZ + RESORT_PAD.margin + 15 + d / 2);
      const p = toAbs(u, v);
      // footprint: lowest corner (sink 0.8 m) so no side floats; skip if it is not dry land
      let gmin = Infinity;
      let gmax = -Infinity;
      for (const [du, dv] of [[0, 0], [-w / 2, -d / 2], [w / 2, -d / 2], [-w / 2, d / 2], [w / 2, d / 2]]) {
        const q = toAbs(u + du, v + dv);
        const g = ground(q.x, q.z);
        gmin = Math.min(gmin, g);
        gmax = Math.max(gmax, g);
      }
      if (!(gmin > 1.8) || gmax - gmin > 12) continue;
      made++;
      const col = PASTELS[rng.int(0, PASTELS.length - 1)];
      const by = gmin - 0.8;
      this.hotel(b, I, body, p.x, p.z, by, w, d, H, axisYaw, col, made);
      // pool + deck on the sea side of the hotel
      if (!low) {
        const pv = v + side * (d / 2 + 14);
        const pp = toAbs(u, pv);
        const g = ground(pp.x, pp.z);
        if (g > 1.6) {
          const f = IslandStructures.frame(_m2, pp.x - o.x, g, pp.z - o.z, axisYaw);
          this.part(b, 0, -1, ST.plain, 0xf3ead8, 0, -0.1, 0, w * 0.95, 0.6, 15, 0);
          this.part(b, 0, -1, ST.pool, 0x52c6d8, rng.range(-3, 3), 0.05, 0, w * 0.7, 0.5, 8, 0);
          // sun loungers
          for (let s = 0; s < 6; s++) this.part(b, 0, -1, ST.plain, s % 2 ? 0xffffff : 0xffb38a, -w * 0.4 + (s * w * 0.8) / 5, 0.45, side * 6, 0.8, 0.35, 2, 0);
          this.writeStatic(b, f);
        }
      }
    }
    // ── marina: a pier from the hill-side beach into the lagoon, a T-head, moored boats ──
    {
      const u0 = -side * 0.25 * A;
      let v = side * 0.3 * B;
      for (let k = 0; k < 120; k++) {
        const nv = v + side * 8;
        const q = toAbs(u0, nv);
        if (ground(q.x, q.z) < 0.4) break;
        v = nv;
      }
      const len = 150;
      const mid = toAbs(u0, v + side * (len / 2 - 6));
      // pier frame = the island frame turned +90°: its +X is −v, so the sea end is at X·sx
      const f = IslandStructures.frame(_m2, mid.x - o.x, 1.6, mid.z - o.z, axisYaw + Math.PI / 2);
      const sx = -side;
      this.part(b, 0, -1, ST.wood, 0xb58a5e, 0, 0, 0, len, 0.5, 5);
      this.part(b, 0, -1, ST.wood, 0xb58a5e, sx * (len / 2 - 3), 0, 0, 6, 0.5, 36);
      for (let k = -len / 2 + 6; k < len / 2; k += 12) for (const z of [-2.2, 2.2]) this.part(b, 1, -1, ST.wood, 0x6b5440, k, -3, z, 0.3, 6, 0.3);
      if (!low) {
        const boats = [0xffffff, 0x2f5d8a, 0xe2544a, 0xfff1c2];
        for (let k = 0; k < 4; k++) {
          const bx = sx * (len / 2 - 12);
          const bz = (k - 1.5) * 8.5;
          this.part(b, 0, -1, ST.plain, boats[k], bx, -1.1, bz, 9, 1.4, 3, 0);
          this.part(b, 0, -1, ST.plain, 0xf4efe6, bx - sx * 0.5, -0.1, bz, 3.5, 1.1, 2.2, 0);
        }
      }
      this.writeStatic(b, f);
      // deck collider (fixed cuboid)
      const lx = mid.x - o.x;
      const lz = mid.z - o.z;
      const bp = body.translation();
      this.cuboid(body, len / 2, 0.25, 2.5, lx - bp.x, 1.6 - bp.y, lz - bp.z, axisYaw + Math.PI / 2, 'wood');
    }
    return b;
  }

  /**
   * O02-b · The ferry quay's dressing (static parts; the deck itself is terrain, islands.ts `quayRaise`): concrete
   * slab + face wall into the water, a yellow edge line, bollards, lamp posts, a ticket kiosk (resorts).
   */
  private quay(b: Built, I: Island, kiosk: boolean): void {
    const Q = I.harbour;
    if (!Q) return;
    const o = this.ctx.origin.offset;
    const low = this.ctx.quality.level === 'low';
    const f = IslandStructures.frame(_m2, Q.ax - o.x, Q.deck, Q.az - o.z, Math.atan2(Q.nx, Q.nz)); // +Z = seaward
    const S = -1;
    const L = Q.len;
    const mid = (QUAY_IN + QUAY_FACE) / 2;
    this.part(b, 0, S, ST.plain, 0xc9c3b8, 0, -0.78, mid, L, 1.6, QUAY_FACE - QUAY_IN);
    this.part(b, 0, S, ST.plain, 0x8f8a82, 0, -3.9, QUAY_FACE - 0.6, L, 7.8, 1.2); // the face wall down into the basin
    this.part(b, 0, S, ST.plain, 0xf2c84b, 0, 0.03, QUAY_FACE - 2.5, L, 0.04, 0.3);
    if (!low) {
      for (let x = -L / 2 + 8; x <= L / 2 - 8; x += 16) this.part(b, 1, S, ST.plain, 0x2d3440, x, 0.35, QUAY_FACE - 1.2, 0.35, 0.7, 0.35);
      for (const x of [-L / 2 + 20, 0, L / 2 - 20]) {
        this.part(b, 1, S, ST.plain, 0x4a4f58, x, 2.6, QUAY_IN + 3, 0.15, 5.2, 0.15);
        this.part(b, 0, S, ST.lamp, 0xffe6b0, x, 5.3, QUAY_IN + 3, 0.7, 0.35, 0.7);
      }
    }
    if (kiosk) {
      const kx = L / 2 - 14;
      this.part(b, 0, S, ST.facade, 0x9ee0c8, kx, 1.6, QUAY_IN + 5, 9, 3.2, 6);
      this.part(b, 0, S, ST.roof, 0xff7a6b, kx, 3.5, QUAY_IN + 5, 10.4, 0.6, 7.4);
    }
    this.writeStatic(b, f);
  }

  /** One hotel tower: D03 segments of ~3 floors (lobby = segment 0), a roof plant box on top. */
  private hotel(b: Built, I: Island, body: RAPIER.RigidBody, ax: number, az: number, by: number, w: number, d: number, H: number, yaw: number, color: number, idx: number): void {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const n = Math.max(2, Math.min(6, Math.round(H / 10)));
    const hs = H / n;
    const lx = ax - o.x;
    const lz = az - o.z;
    const segBase = b.segN;
    b.segN += n;
    const quat = new THREE.Quaternion().setFromAxisAngle(UP, yaw);
    const segments: SegmentDef[] = [];
    const links: LinkDef[] = [];
    const bp = body.translation();
    for (let i = 0; i < n; i++) {
      const seg = segBase + i;
      this.part(b, 0, seg, i === 0 ? ST.lobby : ST.facade, color, 0, 0, 0, w, hs, d);
      if (i === n - 1) this.part(b, 0, seg, ST.roof, 0xe8e2d6, w * 0.15, hs / 2 + 1.6, 0, w * 0.35, 3.2, d * 0.45);
      const cy = by + (i + 0.5) * hs;
      const ch = this.cuboid(body, w / 2, hs / 2, d / 2, lx - bp.x, cy - bp.y, lz - bp.z, yaw, 'concrete');
      segments.push({
        center: new THREE.Vector3(lx, cy, lz),
        half: new THREE.Vector3(w / 2, hs / 2, d / 2),
        quat: quat.clone(),
        mass: w * d * hs * 260,
        hp: 220 * Math.max(1, Math.sqrt(w * hs) / 6),
        material: 'concrete',
        colliders: [ch],
        write: (j: number, m: THREE.Matrix4 | null) => this.writeSeg(b, segBase + j, m),
      });
      links.push({ a: i - 1, b: i, strength: 1 });
    }
    let h: StructureHandle | null = null;
    try {
      h =
        ctx.collapse?.register({
          name: `${I.name} hotel ${idx}`,
          kind: 'tower',
          segments,
          links,
          mode: 'auto',
          damageKind: 'structure',
          debrisLook: 'concrete',
          color,
          onFall: () => this.bigMoment(ax, az, 0.6),
        }) ?? null;
    } catch (err) {
      reportError('[islands] hotel register failed', err);
    }
    if (h) b.handles.push(h);
    for (let i = 0; i < n; i++) {
      _m2.compose(_v.set(lx, by + (i + 0.5) * hs, lz), quat, _s.set(1, 1, 1));
      this.writeSeg(b, segBase + i, _m2);
    }
    b.hotels!.push({ h, ax, az, y: by, H });
  }

  // ─────────────────────────────── queries (commands, targets) ───────────────────────────────

  /** The built lighthouse nearest to ABSOLUTE (x, z). */
  nearestLighthouse(x: number, z: number): { b: Built; L: LighthouseRec; d: number } | null {
    let best: { b: Built; L: LighthouseRec; d: number } | null = null;
    for (const b of this.built.values()) {
      if (!b.lh) continue;
      const d = Math.sqrt((b.lh.ax - x) ** 2 + (b.lh.az - z) ** 2);
      if (!best || d < best.d) best = { b, L: b.lh, d };
    }
    return best;
  }

  /** Aim height near ABSOLUTE (ax, az): a lighthouse (40 % up the tower) or a hotel (lobby height + a third). */
  aimAt(ax: number, az: number): number | null {
    for (const b of this.built.values()) {
      if (b.lh && Math.abs(b.lh.ax - ax) < 12 && Math.abs(b.lh.az - az) < 12) return b.lh.baseY + b.lh.H * 0.4;
      if (b.hotels) for (const h of b.hotels) if (Math.abs(h.ax - ax) < 20 && Math.abs(h.az - az) < 20) return h.y + Math.min(14, h.H * 0.3);
    }
    // not built yet (far): the cached spot of a lighthouse target
    for (const s of SPOTS.values()) if (Math.abs(s.x - ax) < 12 && Math.abs(s.z - az) < 12) return s.y + 13;
    return null;
  }

  /** Topple the lighthouse / the tallest hotel of island `key` toward the sea. */
  topple(key: string): string {
    const b = this.built.get(key);
    if (!b || (!b.lh && !b.hotels?.length)) return 'error: that island has no standing structure built (get within 8 km of it first)';
    if (b.lh) {
      const h = b.lh.handle;
      if (!h?.topple) return 'error: collapse (D03) is not running';
      if (h.broken) return `the ${b.island.name} lighthouse is already down (restore: Tab ▸ World ▸ Restore destruction)`;
      h.topple(_v.set(b.lh.sx, 0, b.lh.sz), { tilt0: 0.05, omega0: 0.05 });
      return `🗼 ${b.island.name} lighthouse toppling into the sea`;
    }
    let best = b.hotels![0];
    for (const h of b.hotels!) if (h.h && !h.h.broken && (!best.h || best.h.broken || h.H > best.H)) best = h;
    if (!best.h?.topple || best.h.broken) return 'error: no standing hotel there';
    let dx = best.ax - b.island.ax;
    let dz = best.az - b.island.az;
    const l = Math.sqrt(dx * dx + dz * dz) || 1;
    dx /= l;
    dz /= l;
    best.h.topple(_v.set(dx, 0, dz));
    return `🏨 a ${Math.round(best.H)} m hotel on ${b.island.name} is going over`;
  }

  info(): { lighthouses: number; resorts: number; boxes: number; cylinders: number } {
    let lh = 0;
    let rs = 0;
    for (const b of this.built.values()) {
      if (b.lh) lh++;
      else if (b.hotels) rs++;
    }
    return { lighthouses: lh, resorts: rs, boxes: CAP_BOX - this.free[0].length, cylinders: CAP_CYL - this.free[1].length };
  }
}

// ─────────────────────────────── material ───────────────────────────────

/** Shared standard material: instance colour × a per-style pattern in OBJECT metres (unit piece × instance scale). */
function structMaterial(): THREE.MeshStandardMaterial {
  const mat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.78, metalness: 0.02 });
  mat.name = 'islands.struct';
  mat.polygonOffset = true;
  mat.polygonOffsetFactor = -1;
  mat.polygonOffsetUnits = -1;
  mat.customProgramCacheKey = () => 'islands.struct.v1';
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uNight = GLOBAL_UNIFORMS.uNight;
    shader.uniforms.uTime = GLOBAL_UNIFORMS.uTime;
    shader.uniforms.uTSquash = HORIZON_UNIFORMS.uTSquash;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\nattribute float aStyle;\nvarying vec3 vOP;\nvarying vec3 vON;\nvarying vec3 vSc;\nvarying float vSty;\n${FAR_SQUASH_PARS}`)
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
#ifdef USE_INSTANCING
vSc = vec3(length(instanceMatrix[0].xyz), length(instanceMatrix[1].xyz), length(instanceMatrix[2].xyz));
#else
vSc = vec3(1.0);
#endif
vOP = position * vSc;
vON = normal;
vSty = aStyle;`,
      )
      .replace('#include <project_vertex>', '#include <project_vertex>\nmvPosition = farSquash(mvPosition);\ngl_Position = projectionMatrix * mvPosition;');
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
uniform float uNight;
uniform float uTime;
varying vec3 vOP;
varying vec3 vON;
varying vec3 vSc;
varying float vSty;
float o2h(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }`,
      )
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
vec3 o2Glow = vec3(0.0);
{
  vec3 P = vOP;
  vec3 S = vSc;
  vec3 Nn = vON;
  float sty = vSty;
  if (sty < 1.5) {
    // hotel facade (0) / with a glass lobby (1): floors 3.2 m, bays 3.6 m, balcony slabs, windows lit at night
    if (Nn.y > 0.5) diffuseColor.rgb *= 0.8;
    else if (Nn.y > -0.5) {
      float along = abs(Nn.x) > 0.5 ? P.z : P.x;
      float y = P.y + 0.5 * S.y;
      float fl = y / 3.2;
      float fi = floor(fl);
      float ff = fract(fl);
      float bay = along / 3.6 + 0.5;
      float bi = floor(bay);
      float bf = fract(bay);
      float win = step(0.16, bf) * step(bf, 0.84) * step(0.3, ff) * step(ff, 0.92);
      float slab = step(ff, 0.13) * step(0.5, y);
      if (sty > 0.5 && y < 5.2) {
        win = step(0.06, bf) * step(bf, 0.94) * step(0.15, y) * step(y, 4.6);
        slab = step(4.6, y);
      }
      float hsh = o2h(vec2(bi + S.x * 3.1, fi + S.y * 1.7));
      vec3 glass = vec3(0.2, 0.32, 0.42) * (0.75 + 0.5 * hsh);
      diffuseColor.rgb = mix(diffuseColor.rgb, glass, win);
      diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.97, 0.96, 0.93), slab * 0.85);
      float lit = step(0.38, o2h(vec2(bi * 1.3 + 7.0, fi + S.z)));
      o2Glow = vec3(1.0, 0.76, 0.46) * win * mix(lit, 1.0, step(0.5, sty) * step(y, 5.2)) * uNight * 1.5;
    }
  } else if (sty < 2.5) {
    // pool: tiled water, a white rim, caustic shimmer; it glows aqua at night
    vec2 e = S.xz * 0.5 - abs(P.xz);
    float rim = 1.0 - step(0.7, min(e.x, e.y));
    float cst = sin(P.x * 1.7 + uTime * 1.6) * sin(P.z * 1.9 - uTime * 1.3);
    vec3 water = diffuseColor.rgb * (0.9 + 0.12 * cst);
    float tile = step(0.94, fract(P.x * 0.5)) + step(0.94, fract(P.z * 0.5));
    water *= 1.0 - 0.08 * clamp(tile, 0.0, 1.0);
    diffuseColor.rgb = Nn.y > 0.5 ? mix(water, vec3(0.97, 0.97, 0.95), rim) : vec3(0.95, 0.93, 0.88);
    o2Glow = Nn.y > 0.5 ? vec3(0.2, 0.75, 0.9) * (1.0 - rim) * uNight * (0.8 + 0.2 * cst) : vec3(0.0);
  } else if (sty < 3.5) {
    // runway: centre dashes, edge lines, threshold bars, aiming-point blocks (X = along)
    if (Nn.y > 0.5) {
      float hx = S.x * 0.5;
      float hz = S.z * 0.5;
      float ax = abs(P.x);
      float az = abs(P.z);
      float m = step(az, 0.45) * step(fract(P.x / 48.0), 0.5) * step(ax, hx - 60.0);
      m += step(abs(az - (hz - 1.6)), 0.45);
      m += step(hx - 36.0, ax) * step(ax, hx - 6.0) * step(fract(P.z / 3.4), 0.55) * step(az, hz - 4.0);
      m += step(abs(ax - (hx - 300.0)), 22.0) * step(abs(az - 6.0), 2.2);
      float grit = 0.92 + 0.08 * o2h(floor(P.xz * 0.7));
      diffuseColor.rgb = mix(diffuseColor.rgb * grit, vec3(0.94, 0.94, 0.9), clamp(m, 0.0, 1.0));
    }
  } else if (sty < 4.5) {
    // planks across the long axis
    float pl = fract(P.x / 0.55);
    diffuseColor.rgb *= (0.86 + 0.16 * o2h(vec2(floor(P.x / 0.55), 1.0))) * (1.0 - 0.3 * step(0.9, pl));
  } else if (sty < 5.5) {
    // painted masonry / steel: a soft vertical grade
    diffuseColor.rgb *= 0.92 + 0.08 * clamp(P.y / max(S.y, 0.01) + 0.5, 0.0, 1.0);
  } else if (sty < 6.5) {
    // lamps (lighthouse lantern, runway lights): glow, much brighter at night
    o2Glow = diffuseColor.rgb * (0.5 + 3.2 * uNight);
  } else {
    diffuseColor.rgb *= 0.9;
  }
}`,
      )
      .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\ntotalEmissiveRadiance += o2Glow;');
  };
  return mat;
}
