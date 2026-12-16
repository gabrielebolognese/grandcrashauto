import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { G, RAPIER, groups } from '../core/Physics';
import { GLOBAL_UNIFORMS } from '../core/uniforms';
import type { GameContext, GameSystem } from '../game/contracts';
import { len2, len3 } from '../core/math';
import { reportError } from '../core/debugOverlay';

type Kind = 'keep' | 'watch' | 'redroof' | 'wizard' | 'crystal' | 'moon' | 'sky';

interface TowerDef {
  id: string;
  name: string;
  kind: Kind;
  at: { x: number; z: number }; // ABSOLUTE
  fantasy: boolean;
}

/** User request (an Instagram comment asked for "towers"…): medieval towers and fantasy towers, all crashable. */
const DEFS: TowerDef[] = [
  { id: 'tower-keep', name: 'Old Keep', kind: 'keep', at: { x: 1050, z: -800 }, fantasy: false },
  { id: 'tower-watch', name: 'Watchtower', kind: 'watch', at: { x: 1500, z: 120 }, fantasy: false },
  { id: 'tower-redroof', name: 'Red Roof Tower', kind: 'redroof', at: { x: 2300, z: -1700 }, fantasy: false },
  { id: 'tower-wizard', name: "Wizard's Spire", kind: 'wizard', at: { x: -350, z: -1500 }, fantasy: true },
  { id: 'tower-crystal', name: 'Crystal Spire', kind: 'crystal', at: { x: 1800, z: -3000 }, fantasy: true },
  { id: 'tower-moon', name: 'Moon Tower', kind: 'moon', at: { x: 3400, z: -900 }, fantasy: true },
  { id: 'tower-sky', name: 'Sky Citadel Spire', kind: 'sky', at: { x: 700, z: -2400 }, fantasy: true },
];

type BatchKind = 'stone' | 'shiny' | 'crystal';

/** ASK-T1 (Z03): one instance of a tower BatchedMesh (all towers: 1 opaque + 1 crystal multi-draw). */
interface Segment {
  inst: number;
  crystal: boolean;
  /** Current LOCAL transform of the section centre (rest pose, then its body while it falls). */
  m: THREE.Matrix4;
  body: RAPIER_T.RigidBody;
  y0: number; // bottom, above the tower base
  y1: number;
}

/** Floating rings / crystals: an instance riding on a section (segment frame offset `oy`), turning about Y. */
interface Spinner {
  inst: number;
  crystal: boolean;
  seg: Segment;
  oy: number;
  angle: number;
}

/** A glow billboard (one slot of the shared instanced glow draw) riding on a section. */
interface Glow {
  slot: number;
  seg: Segment;
  oy: number;
  size: number;
}

interface Tower {
  def: TowerDef;
  base: THREE.Vector3; // LOCAL position of the foot
  height: number;
  radius: number;
  segs: Segment[];
  spin: Spinner[]; // floating rings / crystals (riding on the top segment)
  glows: Glow[];
  vis: boolean;
  broken: boolean;
  settleT: number;
  ax: number;
  az: number;
}

const _v = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _one = new THREE.Vector3(1, 1, 1);
const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _zero = new THREE.Matrix4().makeScale(0, 0, 0);
const _c = new THREE.Color();
/** Z02: targets for the per-frame Rapier getters of falling sections */
const _bt = { x: 0, y: 0, z: 0 };
const _br = { x: 0, y: 0, z: 0, w: 1 };

// ── geometry helpers: non-indexed, vertex-coloured, merged per segment (1 draw call each) ──
function paint(g: THREE.BufferGeometry, hex: number, vary: number, seed: number): THREE.BufferGeometry {
  const p = g.index ? g.toNonIndexed() : g;
  p.deleteAttribute('uv');
  const n = p.attributes.position.count;
  const arr = new Float32Array(n * 3);
  const base = new THREE.Color(hex);
  for (let f = 0; f < n; f += 3) {
    // per-face variation: stone blocks / crystal facets
    const r = Math.sin((f + seed * 131) * 12.9898) * 43758.5453;
    const k = 1 + (r - Math.floor(r) - 0.5) * vary;
    _c.copy(base).multiplyScalar(k);
    for (let j = 0; j < 3; j++) _c.toArray(arr, (f + j) * 3);
  }
  p.setAttribute('color', new THREE.BufferAttribute(arr, 3));
  return p;
}
const at = (g: THREE.BufferGeometry, x: number, y: number, z: number, ry = 0) => g.applyMatrix4(new THREE.Matrix4().makeRotationY(ry).setPosition(x, y, z));

function merlons(r: number, y: number, n: number, w: number, h: number, hex: number, seed: number, square = false): THREE.BufferGeometry[] {
  const out: THREE.BufferGeometry[] = [];
  if (square) {
    const per = Math.max(2, Math.round(n / 4));
    for (let s = 0; s < 4; s++)
      for (let k = 0; k < per; k++) {
        const t = (k + 0.5) / per - 0.5;
        const a = (s * Math.PI) / 2;
        const x = Math.cos(a) * r - Math.sin(a) * t * 2 * r, z = Math.sin(a) * r + Math.cos(a) * t * 2 * r;
        out.push(paint(at(new THREE.BoxGeometry(w, h, w), x, y + h / 2, z, a), hex, 0.12, seed + s * 10 + k));
      }
    return out;
  }
  for (let k = 0; k < n; k++) {
    const a = (k / n) * Math.PI * 2;
    out.push(paint(at(new THREE.BoxGeometry(w, h, w * 0.7), Math.cos(a) * r, y + h / 2, Math.sin(a) * r, -a), hex, 0.12, seed + k));
  }
  return out;
}

/**
 * TOWERS (user request, from an Instagram comment: "add towers" — taken literally): three medieval stone towers and
 * four fantasy spires in the countryside around the city, each a teleport place.
 *  - Built from stacked sections, each one solid (a plane hitting it crashes) and one draw call.
 *  - A crash, a missile, a nuke or a car blast close by brings it down: everything above the hit topples the way the
 *    hit was going, a hit low down drops the whole tower; the stump stays.
 *  - Fantasy spires have floating rings and crystals that turn slowly and glow (much brighter at night).
 */
export class Towers implements GameSystem {
  readonly name = 'towers';
  readonly list: Tower[] = [];
  private built = false;
  /** Stone + gold in ONE material: per-vertex `aMetal` (0 stone r0.92 m0 → 1 gold r0.35 m0.7). */
  private stone = opaqueMaterial();
  private crystal = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.15, metalness: 0.1, emissive: 0xffffff, emissiveIntensity: 0.25, transparent: true, opacity: 0.88 });
  private opaqueBatch: THREE.BatchedMesh | null = null;
  private crystalBatch: THREE.BatchedMesh | null = null;
  private cap = { o: 65536, c: 16384, oi: 128, ci: 64 };
  private dummies: [number, number] = [-1, -1];
  private glowMesh: THREE.InstancedMesh | null = null;
  private glowCount = 0;
  private visT = 0;
  private t = 0;

  constructor(private ctx: GameContext) {}

  init(): void {
    const ev = this.ctx.events;
    ev.on('planeImpact', (e) => {
      if (!e.replay && e.outcome !== 'landing') this.hit(e.position, e.velocity, 25);
    });
    ev.on('planeExplosion', (e) => {
      if (!e.replay) this.hit(e.position, e.velocity, e.radius + 8);
    });
    ev.on('explosion', (e) => this.hit(e.position, null, e.radius + 4));
    ev.on('originShift', ({ delta }) => {
      for (const t of this.list) {
        t.base.sub(delta);
        for (const s of t.segs) {
          const e = s.m.elements;
          e[12] -= delta.x;
          e[13] -= delta.y;
          e[14] -= delta.z;
          if (s.inst >= 0) this.batchOf(s.crystal)?.setMatrixAt(s.inst, s.m);
        }
      }
      // spinners / glows are recomputed from their sections every frame they are visible
    });
    this.makeBatches();
  }

  /** The two batches + the glow draw exist from boot (hidden warm-up dummies: programs compile behind the loading bar). */
  private makeBatches(): void {
    const scene = this.ctx.engine.scene;
    const mk = (mat: THREE.Material, verts: number, inst: number, metal: boolean, name: string): [THREE.BatchedMesh, number] => {
      const b = new THREE.BatchedMesh(inst, verts, 0, mat);
      b.name = name;
      b.frustumCulled = false; // spread over km: per-instance culling instead
      b.perObjectFrustumCulled = true;
      b.sortObjects = mat.transparent;
      b.castShadow = true;
      b.receiveShadow = true;
      b.userData.noOriginShift = true; // instance matrices are LOCAL: shifted in our handler
      b.userData.owner = 'towers';
      b.userData.warmup = true;
      b.visible = false;
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(new Float32Array([0, 0, 0, 0.01, 0, 0, 0, 0, 0.01]), 3));
      g.setAttribute('normal', new THREE.BufferAttribute(new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0]), 3));
      g.setAttribute('color', new THREE.BufferAttribute(new Float32Array(9).fill(1), 3));
      if (metal) g.setAttribute('aMetal', new THREE.BufferAttribute(new Float32Array(3), 1));
      const id = b.addInstance(b.addGeometry(g));
      g.dispose();
      b.setMatrixAt(id, _m.makeTranslation(0, -900, 0));
      scene.add(b);
      return [b, id];
    };
    const [o, od] = mk(this.stone, this.cap.o, this.cap.oi, true, 'towers-opaque');
    const [c, cd] = mk(this.crystal, this.cap.c, this.cap.ci, false, 'towers-crystal');
    this.opaqueBatch = o;
    this.crystalBatch = c;
    this.dummies = [od, cd];
    const gm = new THREE.InstancedMesh(new THREE.PlaneGeometry(1, 1), glowMaterial(), 24);
    gm.name = 'towers-glows';
    gm.frustumCulled = false;
    gm.renderOrder = 5;
    gm.count = 1;
    gm.setMatrixAt(0, _zero);
    gm.setColorAt(0, _c.set(0xffffff));
    gm.userData.noOriginShift = true;
    gm.userData.owner = 'towers';
    gm.userData.warmup = true;
    gm.visible = false;
    scene.add(gm);
    this.glowMesh = gm;
  }

  private batchOf(crystal: boolean): THREE.BatchedMesh | null {
    return crystal ? this.crystalBatch : this.opaqueBatch;
  }

  /** Geometry → a new instance of a batch (full: repack, then grow). -1 = failed. */
  private addInstance(crystal: boolean, geo: THREE.BufferGeometry): number {
    const b = this.batchOf(crystal);
    if (!b) return -1;
    const nv = geo.getAttribute('position').count;
    let gid = -1;
    for (let attempt = 0; attempt < 3 && gid < 0; attempt++) {
      try {
        gid = b.addGeometry(geo);
      } catch {
        if (attempt === 0) b.optimize();
        else {
          try {
            const k = crystal ? 'c' : 'o';
            this.cap[k] = Math.max(this.cap[k] * 2, this.cap[k] + nv * 2);
            b.setGeometrySize(this.cap[k], 0);
          } catch (err) {
            reportError('[towers] batch grow failed', err);
            return -1;
          }
        }
      }
    }
    if (gid < 0) return -1;
    try {
      return b.addInstance(gid);
    } catch {
      try {
        const k = crystal ? 'ci' : 'oi';
        this.cap[k] *= 2;
        b.setInstanceCount(this.cap[k]);
        return b.addInstance(gid);
      } catch (err) {
        reportError('[towers] batch instances failed', err);
        b.deleteGeometry(gid);
        return -1;
      }
    }
  }

  /** Batch-ready geometry: the opaque batch carries `aMetal` (gold = 1). */
  private prep(geo: THREE.BufferGeometry, kind: BatchKind): THREE.BufferGeometry {
    if (kind !== 'crystal') geo.setAttribute('aMetal', new THREE.BufferAttribute(new Float32Array(geo.attributes.position.count).fill(kind === 'shiny' ? 1 : 0), 1));
    return geo;
  }

  /** Teleport places (the car parks a little away from the foot). */
  get pois(): { id: string; name: string; icon: string; pose: { position: { x: number; y: number; z: number }; yaw: number } }[] {
    return this.list.map((t) => ({
      id: t.def.id, name: t.def.name, icon: t.def.fantasy ? '🔮' : '🏰',
      pose: { position: { x: t.base.x + t.radius + 18, y: t.base.y + 0.5, z: t.base.z + t.radius + 18 }, yaw: Math.PI * 1.25 },
    }));
  }

  /** Where to aim a crash at a tower near (ax, az) ABSOLUTE: 60 % of its height (absolute y), else null. */
  aimAt(ax: number, az: number): number | null {
    for (const t of this.list) if (len2(t.ax - ax, t.az - az) < 40 && !t.broken) return t.base.y + t.height * 0.6;
    return null;
  }

  private ground(x: number, z: number): number {
    try {
      const g = this.ctx.world.groundHeightAt(x, z);
      return Number.isFinite(g) ? g : 0;
    } catch {
      return 0;
    }
  }

  private build(): void {
    const o = this.ctx.origin.offset;
    for (const d of DEFS) {
      const lx = d.at.x - o.x, lz = d.at.z - o.z;
      let y = Infinity;
      for (const [dx, dz] of [[0, 0], [5, 5], [-5, 5], [5, -5], [-5, -5]]) y = Math.min(y, this.ground(lx + dx, lz + dz));
      const t: Tower = { def: d, base: new THREE.Vector3(lx, y - 0.3, lz), height: 0, radius: 0, segs: [], spin: [], glows: [], vis: true, broken: false, settleT: 0, ax: d.at.x, az: d.at.z };
      this.shape(t);
      this.list.push(t);
    }
  }

  /** One solid section: merged geometry (one batch instance) + a fixed body with its collider (cylinder or box). */
  private seg(t: Tower, parts: THREE.BufferGeometry[], y0: number, y1: number, collider: { r?: number; hx?: number; hz?: number }, kind: BatchKind = 'stone'): Segment {
    const geo = mergeGeometries(parts)!;
    for (const p of parts) p.dispose();
    const cy = (y0 + y1) / 2;
    geo.translate(0, -cy, 0); // origin at the section centre (it rotates about it when it falls)
    const crystal = kind === 'crystal';
    const inst = this.addInstance(crystal, this.prep(geo, kind));
    geo.dispose();
    const m = new THREE.Matrix4().makeTranslation(t.base.x, t.base.y + cy, t.base.z);
    if (inst >= 0) this.batchOf(crystal)!.setMatrixAt(inst, m);
    const P = this.ctx.physics;
    const body = P.world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(t.base.x, t.base.y + cy, t.base.z));
    const hh = (y1 - y0) / 2;
    const desc = collider.r !== undefined ? RAPIER.ColliderDesc.cylinder(hh, collider.r) : RAPIER.ColliderDesc.cuboid(collider.hx!, hh, collider.hz!);
    const col = P.world.createCollider(desc.setDensity(450).setFriction(0.8).setCollisionGroups(groups(G.WORLD, G.ALL)), body);
    P.tag(col, { kind: 'building', material: 'concrete' });
    const s: Segment = { inst, crystal, m, body, y0, y1 };
    t.segs.push(s);
    return s;
  }

  /** A turning ring / crystal riding on `seg` at `oy` (segment frame). */
  private spinner(t: Tower, seg: Segment, geo: THREE.BufferGeometry, kind: BatchKind, oy: number): void {
    const crystal = kind === 'crystal';
    const inst = this.addInstance(crystal, this.prep(geo, kind));
    geo.dispose();
    if (inst >= 0) t.spin.push({ inst, crystal, seg, oy, angle: 0 });
  }

  private glow(seg: Segment, y: number, size: number, hex: number, t: Tower): void {
    const gm = this.glowMesh;
    if (!gm || this.glowCount >= gm.instanceMatrix.count) return;
    const slot = this.glowCount++;
    gm.count = this.glowCount;
    gm.setColorAt(slot, _c.set(hex));
    gm.setMatrixAt(slot, _zero);
    if (gm.instanceColor) gm.instanceColor.needsUpdate = true;
    t.glows.push({ slot, seg, oy: y, size });
  }

  private shape(t: Tower): void {
    const k = t.def.kind;
    const STONE = 0x9c968a, DARK = 0x6e6a62, SLIT = 0x24211e;
    if (k === 'keep' || k === 'redroof') {
      // round stone tower: tapering drums with arrow slits; battlements (keep) or a red cone roof
      const R0 = k === 'keep' ? 6.2 : 5, n = k === 'keep' ? 5 : 6, h = 6.2;
      t.radius = R0;
      for (let i = 0; i < n; i++) {
        const r0 = R0 * (1 - 0.018 * i), r1 = R0 * (1 - 0.018 * (i + 1));
        const parts = [paint(at(new THREE.CylinderGeometry(r1, r0, h, 16), 0, i * h + h / 2, 0), i === 0 ? DARK : STONE, 0.22, i)];
        if (i % 2 === 1) for (let w = 0; w < 4; w++) {
          const a = (w / 4) * Math.PI * 2 + i;
          parts.push(paint(at(new THREE.BoxGeometry(0.5, 1.8, 0.4), Math.cos(a) * (r0 - 0.05), i * h + h / 2, Math.sin(a) * (r0 - 0.05), -a), SLIT, 0, 0));
        }
        this.seg(t, parts, i * h, (i + 1) * h, { r: (r0 + r1) / 2 });
      }
      const y = n * h;
      if (k === 'keep') {
        const r = R0 * (1 - 0.018 * n);
        const parts = [paint(at(new THREE.CylinderGeometry(r + 0.6, r, 1.2, 16), 0, y + 0.6, 0), STONE, 0.18, 99), ...merlons(r + 0.3, y + 1.2, 14, 1.3, 1.4, STONE, 7)];
        // flag
        parts.push(paint(at(new THREE.CylinderGeometry(0.08, 0.08, 7, 6), 0, y + 4.7, 0), 0x3a2e22, 0, 0));
        parts.push(paint(at(new THREE.BoxGeometry(3, 1.8, 0.05), 1.55, y + 7.2, 0), 0xc8302a, 0, 0));
        this.seg(t, parts, y, y + 2.6, { r: r + 0.6 });
        t.height = y + 8;
      } else {
        const r = R0 * (1 - 0.018 * n);
        const parts = [paint(at(new THREE.CylinderGeometry(r + 0.4, r, 0.8, 16), 0, y + 0.4, 0), STONE, 0.15, 3), paint(at(new THREE.ConeGeometry(r + 1.4, 11, 16), 0, y + 0.8 + 5.5, 0), 0xb4412f, 0.18, 8)];
        parts.push(paint(at(new THREE.CylinderGeometry(0.05, 0.05, 3, 6), 0, y + 13, 0), 0x3a2e22, 0, 0));
        parts.push(paint(at(new THREE.BoxGeometry(1.6, 0.9, 0.04), 0.82, y + 14, 0), 0xffd23f, 0, 0));
        this.seg(t, parts, y, y + 11.8, { r: r + 0.4 });
        t.height = y + 14.5;
      }
    } else if (k === 'watch') {
      // square watchtower: stone storeys, a timber lookout with a pyramid roof
      const W = 3, h = 5.5, n = 4;
      t.radius = W * 1.4;
      for (let i = 0; i < n; i++) {
        const parts = [paint(at(new THREE.BoxGeometry(W * 2, h, W * 2), 0, i * h + h / 2, 0), i === 0 ? DARK : STONE, 0.22, 20 + i)];
        parts.push(paint(at(new THREE.BoxGeometry(0.6, 1.6, 0.1), 0, i * h + h / 2, W + 0.02), SLIT, 0, 0));
        this.seg(t, parts, i * h, (i + 1) * h, { hx: W, hz: W });
      }
      const y = n * h;
      const parts = [
        paint(at(new THREE.BoxGeometry(W * 2 + 1, 0.6, W * 2 + 1), 0, y + 0.3, 0), 0x6b4f32, 0.15, 5),
        ...merlons(W + 0.2, y + 0.6, 12, 1, 1.2, STONE, 30, true),
        paint(at(new THREE.ConeGeometry(W * 1.75, 5, 4), 0, y + 4.6, 0, Math.PI / 4), 0x5c4a3a, 0.15, 9),
      ];
      for (const [x, z] of [[1, 1], [-1, 1], [1, -1], [-1, -1]]) parts.push(paint(at(new THREE.BoxGeometry(0.3, 2.4, 0.3), x * W, y + 1.8, z * W), 0x4a3828, 0, 0));
      this.seg(t, parts, y, y + 7, { hx: W + 0.5, hz: W + 0.5 });
      t.height = y + 7;
    } else if (k === 'wizard') {
      // wizard's spire: a slim twisting tower, a balcony, a purple hat roof with a curled tip, a floating crystal
      const n = 9, h = 7;
      t.radius = 4.4;
      for (let i = 0; i < n; i++) {
        const r0 = 4.4 - i * 0.16, r1 = 4.4 - (i + 1) * 0.16;
        const parts = [paint(at(new THREE.CylinderGeometry(r1, r0, h, 10), 0, i * h + h / 2, 0, i * 0.18), i % 3 === 2 ? 0x7d7a8c : 0x8e8a9a, 0.2, 40 + i)];
        if (i % 2 === 0) for (let w = 0; w < 3; w++) {
          const a = (w / 3) * Math.PI * 2 + i * 0.7;
          parts.push(paint(at(new THREE.BoxGeometry(0.7, 1.4, 0.3), Math.cos(a) * r0, i * h + h * 0.5, Math.sin(a) * r0, -a), 0x2a2140, 0, 0));
        }
        if (i === 6) parts.push(paint(at(new THREE.TorusGeometry(r0 + 0.5, 0.35, 6, 18).rotateX(Math.PI / 2), 0, i * h + 0.4, 0), 0x6a5a8c, 0.1, 3));
        this.seg(t, parts, i * h, (i + 1) * h, { r: (r0 + r1) / 2 });
      }
      const y = n * h, r = 4.4 - n * 0.16;
      const roof = [paint(at(new THREE.ConeGeometry(r + 2.2, 14, 12), 0, y + 7, 0), 0x5b3d9e, 0.16, 50)];
      roof.push(paint(at(new THREE.ConeGeometry(0.9, 4, 8).rotateZ(-0.9), 1.6, y + 14.5, 0), 0x5b3d9e, 0.1, 51));
      roof.push(paint(at(new THREE.SphereGeometry(0.45, 8, 6), 3.1, y + 15.6, 0), 0xffd23f, 0, 0));
      const top = this.seg(t, roof, y, y + 14, { r: r + 1.2 });
      const cy = 14 + 6 - 14 / 2;
      this.spinner(t, top, paint(new THREE.OctahedronGeometry(1.6, 0).scale(1, 1.7, 1), 0x5ff2ff, 0.2, 9), 'crystal', cy);
      this.glow(top, cy, 14, 0x6ff6ff, t);
      t.height = y + 22;
    } else if (k === 'crystal') {
      // crystal spire: a rock base and stacked leaning crystal prisms, glowing
      t.radius = 6;
      this.seg(t, [paint(at(new THREE.CylinderGeometry(4.5, 6.5, 6, 7), 0, 3, 0), 0x6e675e, 0.3, 60)], 0, 6, { r: 5.4 });
      this.seg(t, [paint(at(new THREE.CylinderGeometry(3.4, 4.6, 5, 7), 0, 8.5, 0), 0x7a7268, 0.3, 61)], 6, 11, { r: 4 });
      const cols = [0xd16bff, 0x5ff2ff, 0xff6bd5, 0x7f8bff, 0x5ff2ff, 0xd16bff];
      let y = 11;
      for (let i = 0; i < 6; i++) {
        const h = 9 - i * 0.8, r = 3.4 - i * 0.42;
        const parts = [paint(at(new THREE.CylinderGeometry(r * 0.82, r, h, 6), 0, y + h / 2, 0, i * 0.5), cols[i], 0.3, 70 + i)];
        for (let s = 0; s < 3; s++) {
          const a = (s / 3) * Math.PI * 2 + i;
          parts.push(paint(at(new THREE.OctahedronGeometry(r * 0.5, 0).scale(0.6, 1.8, 0.6), Math.cos(a) * r * 0.95, y + h * 0.4, Math.sin(a) * r * 0.95), cols[(i + s + 1) % 6], 0.3, 80 + i * 3 + s));
        }
        const s = this.seg(t, parts, y, y + h, { r: r * 0.9 }, 'crystal');
        if (i % 2 === 1) this.glow(s, 0, 10 + r * 3, cols[i], t);
        y += h;
      }
      const last = t.segs[t.segs.length - 1];
      const ty = (last.y1 - last.y0) / 2 + 3.5;
      this.spinner(t, last, paint(new THREE.OctahedronGeometry(1.2, 0).scale(1, 2.2, 1), 0xffffff, 0.1, 9), 'crystal', ty);
      this.glow(last, ty, 16, 0xff9bff, t);
      t.height = y + 6;
    } else if (k === 'moon' || k === 'sky') {
      // moon tower / sky citadel spire: slender white towers with gold bands, floating gold rings, a beacon crystal
      const sky = k === 'sky';
      const n = sky ? 14 : 10, h = sky ? 12 : 9, R0 = sky ? 6.5 : 3.8, R1 = sky ? 2.6 : 2;
      t.radius = R0;
      for (let i = 0; i < n; i++) {
        const r0 = R0 + (R1 - R0) * (i / n), r1 = R0 + (R1 - R0) * ((i + 1) / n);
        const parts = [paint(at(new THREE.CylinderGeometry(r1, r0, h, 14), 0, i * h + h / 2, 0), sky ? 0xe8eef8 : 0xf2efe6, 0.06, 90 + i)];
        if (i % 3 === 2) parts.push(paint(at(new THREE.CylinderGeometry(r1 + 0.25, r1 + 0.25, 0.7, 14), 0, (i + 1) * h - 0.35, 0), 0xd4a937, 0.05, 0));
        if (i % 2 === 0) for (let w = 0; w < 4; w++) {
          const a = (w / 4) * Math.PI * 2 + i * 0.4;
          parts.push(paint(at(new THREE.BoxGeometry(0.6, 2.2, 0.2), Math.cos(a) * r0, i * h + h / 2, Math.sin(a) * r0, -a), 0x3a5a8c, 0, 0));
        }
        this.seg(t, parts, i * h, (i + 1) * h, { r: (r0 + r1) / 2 });
      }
      const y = n * h;
      const spireH = sky ? 30 : 18;
      const top = this.seg(t, [paint(at(new THREE.ConeGeometry(R1 + 0.6, spireH, 14), 0, y + spireH / 2, 0), 0xd4a937, 0.08, 99)], y, y + spireH, { r: R1 * 0.7 }, 'shiny');
      // floating rings around the upper tower, turning
      const rings = sky ? 3 : 2;
      for (let i = 0; i < rings; i++) {
        const ring = paint(new THREE.TorusGeometry(R1 + 3 + i * 1.6, 0.35, 6, 32).rotateX(Math.PI / 2 + 0.25 * (i % 2 ? 1 : -1)), 0xd4a937, 0.05, i);
        this.spinner(t, top, ring, 'shiny', -spireH / 2 - 6 - i * (sky ? 14 : 8));
      }
      const by = spireH / 2 + (sky ? 7 : 4);
      this.spinner(t, top, paint(new THREE.OctahedronGeometry(sky ? 2.4 : 1.4, 0).scale(1, 1.6, 1), sky ? 0x8fd0ff : 0xfff2b0, 0.15, 5), 'crystal', by);
      this.glow(top, by, sky ? 40 : 16, sky ? 0x9fdcff : 0xfff0b0, t);
      t.height = y + spireH + (sky ? 12 : 7);
    }
  }

  // ───────────────────────────── collapse ─────────────────────────────
  /** A crash / blast at `pos` (LOCAL): a tower within `reach` comes down from the height it was hit at. */
  private hit(pos: THREE.Vector3, vel: THREE.Vector3 | null, reach: number): void {
    for (const t of this.list) {
      const dh = len2(pos.x - t.base.x, pos.z - t.base.z);
      const hy = pos.y - t.base.y;
      if (dh > t.radius + reach || hy < -reach || hy > t.height + reach) continue;
      this.collapse(t, pos, vel, clamp01(hy / t.height));
    }
  }

  private collapse(t: Tower, pos: THREE.Vector3, vel: THREE.Vector3 | null, at01: number): void {
    const { ctx } = this;
    const hitY = at01 * t.height;
    const low = at01 < 0.2;
    // the push: the way the hit was going (or out from the blast), mostly horizontal
    const push = new THREE.Vector3();
    if (vel && vel.lengthSq() > 4) push.copy(vel).setY(0);
    if (push.lengthSq() < 1e-3) push.set(t.base.x - pos.x, 0, t.base.z - pos.z);
    if (push.lengthSq() < 1e-3) push.set(1, 0, 0);
    push.normalize();
    const speed = vel ? Math.min(60, vel.length()) : 25;
    let n = 0;
    for (const s of t.segs) {
      if (s.body.isDynamic()) continue;
      const above = s.y1 > hitY - 3;
      if (!above && !low) continue;
      s.body.setBodyType(RAPIER.RigidBodyType.Dynamic, true);
      const near = Math.max(0, 1 - Math.abs((s.y0 + s.y1) / 2 - hitY) / 25);
      const up = (s.y0 + s.y1) / 2 - hitY;
      // above the hit: tips over with the push (higher = faster); at the hit: blasted out
      const v = push.clone().multiplyScalar(speed * (0.12 + 0.35 * near) + Math.max(0, up) * 0.08);
      v.y = near * 4;
      s.body.setLinvel(v, true);
      const axis = _v.set(push.z, 0, -push.x); // tip over toward the push
      const w = 0.25 + Math.max(0, up) * 0.012 + near * 0.8;
      s.body.setAngvel({ x: axis.x * w + (Math.random() - 0.5) * 0.3, y: (Math.random() - 0.5) * 0.4, z: axis.z * w + (Math.random() - 0.5) * 0.3 }, true);
      n++;
    }
    if (!n) return;
    t.broken = true;
    t.settleT = 0;
    const p = new THREE.Vector3(t.base.x, t.base.y + hitY, t.base.z);
    ctx.fx.dust(p, 3, t.def.fantasy ? 0xcfc8ff : 0xb8b0a0);
    ctx.fx.debrisBurst?.({ position: p, velocity: push.clone().multiplyScalar(speed * 0.3), count: 26, size: 1.1, kind: 'panel' });
    ctx.fx.sparks(p, _v.set(0, 1, 0), t.def.fantasy ? 1.6 : 0.8);
    ctx.events.emit('toast', { text: `🏰 ${t.def.name} is coming down!`, ms: 1800 });
  }

  // ───────────────────────────── per frame ─────────────────────────────
  update(dt: number): void {
    const { ctx } = this;
    if (!this.built) {
      if (!ctx.world.data || ctx.game.state === 'boot') return;
      this.built = true;
      this.build();
      // the warm-up dummies are done once real instances exist
      this.opaqueBatch?.setVisibleAt(this.dummies[0], false);
      this.crystalBatch?.setVisibleAt(this.dummies[1], false);
    }
    const ob = this.opaqueBatch, cb = this.crystalBatch, gm = this.glowMesh;
    if (!ob || !cb || !gm) return;
    this.t += dt;
    const night = GLOBAL_UNIFORMS.uNight.value;
    this.crystal.emissiveIntensity = 0.25 + 1.4 * night;
    const cam = ctx.engine.camera.position;
    this.visT -= dt;
    if (this.visT <= 0) {
      this.visT = 0.5;
      let anyO = false, anyC = false, anyG = false;
      for (const t of this.list) {
        const d = len2(cam.x - t.base.x, cam.z - t.base.z);
        const vis = d < (t.def.kind === 'sky' ? 12000 : 5000);
        if (vis !== t.vis) {
          t.vis = vis;
          for (const s of t.segs) if (s.inst >= 0) this.batchOf(s.crystal)!.setVisibleAt(s.inst, vis);
          for (const sp of t.spin) this.batchOf(sp.crystal)!.setVisibleAt(sp.inst, vis);
        }
        if (vis) for (const s of t.segs) s.crystal ? (anyC = true) : (anyO = true);
        if (vis) for (const sp of t.spin) sp.crystal ? (anyC = true) : (anyO = true);
        if (vis && t.glows.length) anyG = true;
      }
      ob.visible = anyO;
      cb.visible = anyC;
      gm.visible = anyG;
    }
    for (const t of this.list) {
      if (t.broken) {
        // fallen sections: instances follow their bodies whenever they move (a later crash can knock them again)
        t.settleT += dt;
        for (const s of t.segs) {
          if (!s.body.isDynamic() || s.body.isSleeping()) continue;
          const p = s.body.translation(_bt), q = s.body.rotation(_br);
          s.m.compose(_v.set(p.x, p.y, p.z), _q.set(q.x, q.y, q.z, q.w), _one);
          if (s.inst >= 0) this.batchOf(s.crystal)!.setMatrixAt(s.inst, s.m);
          // far from you there are no ground colliders: rest on the analytic ground, then freeze
          const gy = this.ground(p.x, p.z);
          if (p.y < gy - 1 || (t.settleT > 25 && !s.body.isSleeping())) {
            if (p.y < gy - 1) s.body.setTranslation({ x: p.x, y: gy + 1, z: p.z }, true);
            s.body.setBodyType(RAPIER.RigidBodyType.Fixed, true);
          }
        }
      }
      if (!t.vis) {
        for (const g of t.glows) gm.setMatrixAt(g.slot, _zero);
        continue;
      }
      for (let i = 0; i < t.spin.length; i++) {
        const sp = t.spin[i];
        sp.angle += dt * (i % 2 ? -0.25 : 0.35);
        _m2.makeRotationY(sp.angle);
        _m2.elements[13] = sp.oy;
        this.batchOf(sp.crystal)!.setMatrixAt(sp.inst, _m.multiplyMatrices(sp.seg.m, _m2));
      }
      for (const g of t.glows) {
        const e = g.seg.m.elements;
        // world position of (0, oy, 0) in the section frame
        const x = e[12] + e[4] * g.oy, y = e[13] + e[5] * g.oy, z = e[14] + e[6] * g.oy;
        const d = len3(cam.x - x, cam.y - y, cam.z - z);
        const k = g.size * (0.45 + 0.9 * night) * (1 + Math.max(0, d - 400) / 1500) * (0.92 + 0.08 * Math.sin(this.t * 2.3));
        _m.makeScale(k, k, k).setPosition(x, y, z);
        gm.setMatrixAt(g.slot, _m);
      }
    }
    gm.instanceMatrix.needsUpdate = true;
  }

  dispose(): void {
    for (const t of this.list) for (const s of t.segs) this.ctx.physics.removeBody(s.body);
    this.list.length = 0;
    for (const b of [this.opaqueBatch, this.crystalBatch]) {
      b?.removeFromParent();
      b?.dispose();
    }
    this.opaqueBatch = this.crystalBatch = null;
    if (this.glowMesh) {
      this.glowMesh.removeFromParent();
      this.glowMesh.geometry.dispose();
      (this.glowMesh.material as THREE.Material).dispose();
      this.glowMesh.dispose();
      this.glowMesh = null;
    }
    this.stone.dispose();
    this.crystal.dispose();
  }
}

/** Stone + gold in one program: `aMetal` blends roughness 0.92 → 0.35 and metalness 0 → 0.7. */
function opaqueMaterial(): THREE.MeshStandardMaterial {
  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.92, metalness: 0 });
  mat.name = 'towers-opaque';
  mat.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute float aMetal;\nvarying float vMetal;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvMetal = aMetal;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying float vMetal;')
      .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\nroughnessFactor = mix(roughnessFactor, 0.35, vMetal);')
      .replace('#include <metalnessmap_fragment>', '#include <metalnessmap_fragment>\nmetalnessFactor = mix(metalnessFactor, 0.7, vMetal);');
  };
  mat.customProgramCacheKey = () => 'towers-opaque-v1';
  return mat;
}

/** Additive camera-facing glow quads (instanced, instanceColor), soft radial falloff, faded by the scene fog. */
function glowMaterial(): THREE.ShaderMaterial {
  const mat = new THREE.ShaderMaterial({
    name: 'towers-glow',
    uniforms: THREE.UniformsUtils.clone(THREE.UniformsLib.fog),
    vertexShader: /* glsl */ `
      #include <fog_pars_vertex>
      varying vec2 vUv;
      varying vec3 vCol;
      void main() {
        vec4 mvPosition = modelViewMatrix * instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0);
        float s = length(instanceMatrix[0].xyz);
        mvPosition.xy += position.xy * s;
        vUv = uv;
        #ifdef USE_INSTANCING_COLOR
          vCol = instanceColor;
        #else
          vCol = vec3(1.0);
        #endif
        gl_Position = projectionMatrix * mvPosition;
        #include <fog_vertex>
      }`,
    fragmentShader: /* glsl */ `
      #include <fog_pars_fragment>
      varying vec2 vUv;
      varying vec3 vCol;
      void main() {
        float d = length(vUv - 0.5) * 2.0;
        float a = d < 0.3 ? mix(1.0, 0.55, d / 0.3) : mix(0.55, 0.0, clamp((d - 0.3) / 0.7, 0.0, 1.0));
        #ifdef USE_FOG
          #ifdef FOG_EXP2
            float fogF = 1.0 - exp(-fogDensity * fogDensity * vFogDepth * vFogDepth);
          #else
            float fogF = smoothstep(fogNear, fogFar, vFogDepth);
          #endif
          a *= 1.0 - fogF * 0.85;
        #endif
        gl_FragColor = vec4(vCol, a);
      }`,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    fog: true,
    toneMapped: false,
  });
  return mat;
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}
