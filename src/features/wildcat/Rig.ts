import * as THREE from 'three';
import { RAPIER } from '../../core/Physics';
import { G, groups } from '../../core/Physics';
import { libMaterial } from '../../core/materials';
import type { GameContext } from '../../game/contracts';
import type { DestructibleHandle } from '../damage/types';
import { WC } from './config';
import type { FieldRec } from './Fields';
import { COL, DECK_HZ, GeoBuilder, MODX, craneGeometry, derrickGeometry, flareBoom, legGeometry, levels, moduleGeometry, wellheadGeometry, type RigDims } from './rigGeometry';
import { flameGeometry, flameMaterial } from './shaders';

/**
 * T7-N08 · one realised production platform: legs (lower = seabed → the buckle line, upper = buckle → deck; ONE
 * InstancedMesh each), three deck modules (C drilling · B process + bridges · A quarters + helideck), derrick, crane
 * (slewing), flare boom + its flame (wind-bent shader cone), deck lights (emissive), the two wellhead platforms.
 * Built in slices on ctx.tasks (≈ 10 slices). Colliders through ctx.colliders (owner 'wildcat'), D01 parts.
 *
 * Frames: `root` (top-level scene child: field LOCAL position + yaw; the floating origin moves it) → `pivot` (the
 * topple hinge; identity until a topple) → `body` (offset −hinge) → the platform meshes. Rig frame = root frame.
 */

export interface RigBox {
  cx: number;
  cy: number;
  cz: number;
  hx: number;
  hy: number;
  hz: number;
}

/** leg order: 0 ne (+x −z), 1 nw (−x −z), 2 sw (−x +z), 3 se (+x +z): neighbours differ by 1 (mod 4) */
export const LEG_XZ: [number, number][] = [[1, -1], [-1, -1], [-1, 1], [1, 1]];
export const LEG_NAMES = ['ne', 'nw', 'sw', 'se'] as const;

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _e = new THREE.Euler();
const _w = new THREE.Vector3();

export class Rig {
  readonly root = new THREE.Group();
  readonly pivot = new THREE.Group();
  readonly body = new THREE.Group();
  readonly dims: RigDims;
  ready = false;
  lowerLegs: THREE.InstancedMesh | null = null;
  upperMain: THREE.InstancedMesh | null = null;
  upperWell: THREE.InstancedMesh | null = null;
  readonly modules: THREE.Mesh[] = [];
  derrick: THREE.Mesh | null = null;
  crane: THREE.Mesh | null = null;
  flame: THREE.Mesh | null = null;
  lights: THREE.Mesh | null = null;
  wells: THREE.Mesh | null = null;
  /** rig frame */
  readonly flareTip = new THREE.Vector3();
  readonly wellbay = new THREE.Vector3();
  readonly helipad = new THREE.Vector3();
  readonly derrickBase = new THREE.Vector3();
  readonly craneBase = new THREE.Vector3();
  readonly mainBoxes: RigBox[] = [];
  readonly wellBoxes: RigBox[] = [];
  handles: DestructibleHandle[] = [];
  mainCol = -1;
  wellCol = -1;
  flareAlive = true;
  craneYaw = 0;
  private geos: THREE.BufferGeometry[] = [];
  private flameMat: THREE.ShaderMaterial | null = null;
  private job: { cancel(): void } | null = null;
  disposed = false;

  constructor(private ctx: GameContext, readonly f: FieldRec, flameMat: THREE.ShaderMaterial | null) {
    this.dims = { depth: f.depth, deckY: WC.deckY, span: WC.legSpan, hinge: Math.min(WC.hingeDepth, f.depth * 0.6), derrickH: WC.derrickH, flareLen: WC.flareLen };
    this.root.name = `wildcat:rig:${f.id}`;
    this.root.userData.owner = 'wildcat';
    this.root.add(this.pivot);
    this.pivot.add(this.body);
    this.flameMat = flameMat;
    this.place();
  }

  /** root pose from the field's ABSOLUTE position (also after a reset). */
  place(): void {
    const o = this.ctx.origin.offset;
    this.root.position.set(this.f.ax - o.x, 0, this.f.az - o.z);
    this.root.rotation.set(0, this.f.yaw, 0);
    this.root.updateMatrixWorld(true);
  }

  /** rig frame → LOCAL world (through root only: the static platform) */
  toLocal(x: number, y: number, z: number, out: THREE.Vector3): THREE.Vector3 {
    const c = Math.cos(this.f.yaw), s = Math.sin(this.f.yaw);
    return out.set(this.root.position.x + x * c + z * s, y, this.root.position.z - x * s + z * c);
  }

  /** a body point (moves with a topple) → LOCAL world */
  bodyToLocal(x: number, y: number, z: number, out: THREE.Vector3): THREE.Vector3 {
    this.body.updateWorldMatrix(true, false);
    return out.set(x, y, z).applyMatrix4(this.body.matrixWorld);
  }

  /** Start the sliced build. */
  build(onReady: () => void): void {
    const D = this.dims;
    const steps: (() => void)[] = [
      () => {
        const lowerH = D.depth - D.hinge;
        const geo = legGeometry(Math.max(4, lowerH), 6, 4.6);
        this.geos.push(geo);
        const m = new THREE.InstancedMesh(geo, libMaterial('vc.flat'), 12);
        m.name = 'wildcat:legsLower';
        let k = 0;
        for (const [sx, sz] of LEG_XZ) {
          m.setMatrixAt(k++, _m.makeTranslation((sx * D.span) / 2, -D.depth, (sz * D.span) / 2));
        }
        for (const s of [1, -1]) for (const [sx, sz] of LEG_XZ) m.setMatrixAt(k++, _m.makeTranslation(sx * 10, -D.depth, s * 110 + sz * 10));
        m.instanceMatrix.needsUpdate = true;
        m.computeBoundingSphere();
        m.frustumCulled = false;
        this.lowerLegs = m;
      },
      () => {
        const upH = D.hinge + D.deckY - 2.5;
        const geo = legGeometry(upH, 4.6, 4);
        this.geos.push(geo);
        const um = new THREE.InstancedMesh(geo, libMaterial('vc.flat'), 4);
        um.name = 'wildcat:legsUpper';
        for (let i = 0; i < 4; i++) um.setMatrixAt(i, _m.makeTranslation((LEG_XZ[i][0] * D.span) / 2, -D.hinge, (LEG_XZ[i][1] * D.span) / 2));
        um.instanceMatrix.needsUpdate = true;
        um.computeBoundingSphere();
        um.frustumCulled = false;
        this.upperMain = um;
        const wm = new THREE.InstancedMesh(geo, libMaterial('vc.flat'), 8);
        wm.name = 'wildcat:legsWell';
        let k = 0;
        for (const s of [1, -1]) for (const [sx, sz] of LEG_XZ) wm.setMatrixAt(k++, _m.makeTranslation(sx * 10, -D.hinge, s * 110 + sz * 10));
        wm.instanceMatrix.needsUpdate = true;
        wm.computeBoundingSphere();
        wm.frustumCulled = false;
        this.upperWell = wm;
      },
      () => this.addModule(0),
      () => this.addModule(1),
      () => this.addModule(2),
      () => {
        const g = derrickGeometry(D);
        this.geos.push(g);
        const L = levels(D);
        const cx = (MODX[0][0] + MODX[0][1]) / 2;
        this.derrickBase.set(cx, L[2] + 4, 0);
        const m = new THREE.Mesh(g, libMaterial('vc.flat'));
        m.name = 'wildcat:derrick';
        m.position.copy(this.derrickBase);
        m.castShadow = true;
        this.derrick = m;
        const cg = craneGeometry();
        this.geos.push(cg);
        const c = new THREE.Mesh(cg, libMaterial('vc.flat'));
        c.name = 'wildcat:crane';
        this.craneBase.set(6, L[2] + 8, 26);
        c.position.copy(this.craneBase);
        this.crane = c;
      },
      () => {
        // wellhead platforms + the static decks' boxes
        const g = new GeoBuilder();
        wellheadGeometry(D, g, 110);
        wellheadGeometry(D, g, -110);
        const geo = g.build();
        this.geos.push(geo);
        const m = new THREE.Mesh(geo, libMaterial('vc.flat'));
        m.name = 'wildcat:wellheads';
        this.wells = m;
        for (const s of [1, -1]) this.wellBoxes.push({ cx: 0, cy: D.deckY - 0.6, cz: s * 110, hx: 14, hy: 0.6, hz: 14 });
      },
      () => {
        // lights: deck-edge work lights, helideck perimeter, red obstruction lights (emissive, no real lights)
        const g = new GeoBuilder();
        const L = levels(D);
        for (let k = 0; k < 3; k++) {
          for (let x = MODX[0][0] + 3; x < MODX[2][1]; x += 9) {
            g.box(x, L[k] - 1.5, DECK_HZ - k * 2 + 0.3, 0.5, 0.25, 0.25, 0xfff1c8);
            g.box(x, L[k] - 1.5, -DECK_HZ + k * 2 - 0.3, 0.5, 0.25, 0.25, 0xfff1c8);
          }
        }
        const hy = L[2] + 16;
        const hcx = MODX[2][1] + 2;
        this.helipad.set(hcx, hy, 0);
        for (let k = 0; k < 12; k++) {
          const a = (k / 12) * Math.PI * 2;
          g.box(hcx + Math.cos(a) * 13, hy + 0.2, Math.sin(a) * 13, 0.3, 0.2, 0.3, k % 2 ? 0x9cff6a : 0xffe39a);
        }
        g.box(this.derrickBase.x, this.derrickBase.y + D.derrickH + 3.4, 0, 0.6, 0.6, 0.6, 0xff2a1a);
        g.box(this.craneBase.x, this.craneBase.y + 30, this.craneBase.z, 0.5, 0.5, 0.5, 0xff2a1a);
        // flare boom (lit tip) + the boom structure itself goes into module C (see addModule)
        g.box(MODX[2][0] + 6, L[2] + 32, -16, 0.5, 0.5, 0.5, 0xff2a1a);
        // wellhead platform lamps
        for (const s of [1, -1]) for (const [sx, sz] of LEG_XZ) g.box(sx * 13, D.deckY + 1, s * 110 + sz * 13, 0.35, 0.35, 0.35, 0xfff1c8);
        const geo = g.build();
        this.geos.push(geo);
        const m = new THREE.Mesh(geo, libMaterial('emissive.neon'));
        m.name = 'wildcat:lights';
        this.lights = m;
      },
      () => {
        // flare flame
        if (this.flameMat) {
          const geo = flameGeometry(12, 8);
          this.geos.push(geo);
          const m = new THREE.Mesh(geo, this.flameMat);
          m.name = 'wildcat:flare';
          m.position.copy(this.flareTip);
          m.scale.set(3.2, 26, 3.2);
          m.frustumCulled = false;
          m.renderOrder = 3;
          this.flame = m;
        }
        this.assemble();
      },
    ];
    let i = 0;
    const job = this.ctx.tasks.enqueue(
      'wildcat',
      () => {
        if (this.disposed) return true;
        steps[i++]();
        if (i < steps.length) return false;
        this.ready = true;
        onReady();
        return true;
      },
      1,
    );
    this.job = job;
  }

  private addModule(i: number): void {
    const D = this.dims;
    let geo = moduleGeometry(D, i);
    if (i === 0) {
      // the flare boom belongs to module C
      const g = new GeoBuilder();
      flareBoom(g, D, this.flareTip);
      const boom = g.build();
      const merged = mergeTwo(geo, boom);
      geo.dispose();
      boom.dispose();
      geo = merged;
      const L = levels(D);
      this.wellbay.set((MODX[0][0] + MODX[0][1]) / 2, L[0] + 3, 0);
    }
    this.geos.push(geo);
    const m = new THREE.Mesh(geo, libMaterial('vc.flat'));
    m.name = `wildcat:module${i}`;
    m.castShadow = true;
    m.receiveShadow = true;
    this.modules[i] = m;
    const L = levels(this.dims);
    const [x0, x1] = MODX[i];
    const cx = (x0 + x1) / 2;
    const hx = (x1 - x0) / 2;
    for (let k = 0; k < 3; k++) this.mainBoxes.push({ cx, cy: L[k] - 0.6, cz: 0, hx, hy: 0.6, hz: DECK_HZ - k * 2 });
    if (i === 2) {
      this.mainBoxes.push({ cx: cx + 2, cy: L[2] + 6.5, cz: 0, hx: hx - 3, hy: 6.5, hz: 22 });
      this.mainBoxes.push({ cx: MODX[2][1] + 2, cy: L[2] + 16 - 0.4, cz: 0, hx: 12, hy: 0.4, hz: 12 });
    }
  }

  private assemble(): void {
    const b = this.body;
    if (this.lowerLegs) this.root.add(this.lowerLegs);
    if (this.upperWell) this.root.add(this.upperWell);
    if (this.wells) this.root.add(this.wells);
    if (this.upperMain) b.add(this.upperMain);
    for (const m of this.modules) b.add(m);
    if (this.derrick) b.add(this.derrick);
    if (this.crane) b.add(this.crane);
    if (this.lights) b.add(this.lights);
    if (this.flame) b.add(this.flame);
    for (let k = 0; k < 4; k++) this.mainBoxes.push({ cx: (LEG_XZ[k][0] * this.dims.span) / 2, cy: (this.dims.deckY - 3) / 2 - 6, cz: (LEG_XZ[k][1] * this.dims.span) / 2, hx: 4.6, hy: (this.dims.deckY + 9) / 2, hz: 4.6 });
    this.ctx.engine.scene.add(this.root);
    this.addColliders();
  }

  /** Static colliders (streamed): the main platform (removed when it topples) + the wellheads. */
  addColliders(): void {
    const ctx = this.ctx;
    const f = this.f;
    const R = 160;
    const aabb = { minX: f.ax - R, maxX: f.ax + R, minY: -this.dims.depth, maxY: 120, minZ: f.az - R, maxZ: f.az + R };
    const mk = (boxes: RigBox[]) => () => {
      const out: InstanceType<typeof RAPIER.Collider>[] = [];
      const o = ctx.origin.offset;
      const c = Math.cos(f.yaw), s = Math.sin(f.yaw);
      _q.setFromAxisAngle(_w.set(0, 1, 0), f.yaw);
      const grp = groups(G.WORLD);
      for (const B of boxes) {
        const x = f.ax - o.x + B.cx * c + B.cz * s;
        const z = f.az - o.z - B.cx * s + B.cz * c;
        const d = RAPIER.ColliderDesc.cuboid(B.hx, B.hy, B.hz).setTranslation(x, B.cy, z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }).setCollisionGroups(grp).setFriction(0.9);
        const col = ctx.physics.world.createCollider(d);
        ctx.physics.tag(col, { kind: 'building', material: 'metal', data: { wildcat: f.id } });
        out.push(col);
      }
      return out;
    };
    if (this.mainCol < 0 && (f.state !== 'toppling' && f.state !== 'down')) this.mainCol = ctx.colliders.addStatic('wildcat', aabb, mk(this.mainBoxes));
    if (this.wellCol < 0) this.wellCol = ctx.colliders.addStatic('wildcat', aabb, mk(this.wellBoxes));
  }

  removeMainColliders(): void {
    if (this.mainCol >= 0) this.ctx.colliders.remove(this.mainCol);
    this.mainCol = -1;
  }

  /** a destroyed leg: its upper lattice is torn short (the instance shrinks below the deck) */
  setLeg(i: number, alive: boolean): void {
    const um = this.upperMain;
    if (!um) return;
    const D = this.dims;
    _p.set((LEG_XZ[i][0] * D.span) / 2, -D.hinge, (LEG_XZ[i][1] * D.span) / 2);
    _s.set(1, alive ? 1 : 0.55, 1);
    _e.set(alive ? 0 : 0.05 * LEG_XZ[i][0], 0, alive ? 0 : -0.05 * LEG_XZ[i][1]);
    _q.setFromEuler(_e);
    um.setMatrixAt(i, _m.compose(_p, _q, _s));
    um.instanceMatrix.needsUpdate = true;
  }

  /** per frame: crane slew, flare bend with the wind (wind is LOCAL world m/s) */
  update(dt: number, windX: number, windZ: number, lightsOn: boolean): void {
    if (!this.ready) return;
    if (this.crane) {
      this.craneYaw += dt * 0.05;
      this.crane.rotation.y = Math.sin(this.craneYaw) * 1.4;
    }
    if (this.flameMat) {
      const k = 1.6;
      (this.flameMat.uniforms.uBend.value as THREE.Vector3).set(windX * k, 0, windZ * k);
      this.flameMat.uniforms.uPower.value = this.flareAlive ? 1 : 0;
    }
    if (this.flame) this.flame.visible = this.flareAlive;
    if (this.lights) this.lights.visible = lightsOn;
  }

  /** N08-b draw audit: small detail only near (the crane's jib is a pixel beyond 2.5 km) */
  detail(camD: number): void {
    if (this.crane) this.crane.visible = camD < 2500;
  }

  /** the tip of the flare in LOCAL world (follows a topple) */
  flareLocal(out: THREE.Vector3): THREE.Vector3 {
    return this.bodyToLocal(this.flareTip.x, this.flareTip.y, this.flareTip.z, out);
  }

  dispose(): void {
    this.disposed = true;
    this.job?.cancel();
    for (const h of this.handles) h.unregister();
    this.handles.length = 0;
    this.removeMainColliders();
    if (this.wellCol >= 0) this.ctx.colliders.remove(this.wellCol);
    this.wellCol = -1;
    this.root.removeFromParent();
    for (const g of this.geos) g.dispose();
    this.geos.length = 0;
    this.lowerLegs?.dispose();
    this.upperMain?.dispose();
    this.upperWell?.dispose();
  }
}

function mergeTwo(a: THREE.BufferGeometry, b: THREE.BufferGeometry): THREE.BufferGeometry {
  const out = new THREE.BufferGeometry();
  for (const name of ['position', 'normal', 'color']) {
    const A = a.getAttribute(name) as THREE.BufferAttribute;
    const B = b.getAttribute(name) as THREE.BufferAttribute;
    const arr = new Float32Array(A.array.length + B.array.length);
    arr.set(A.array as Float32Array, 0);
    arr.set(B.array as Float32Array, A.array.length);
    out.setAttribute(name, new THREE.BufferAttribute(arr, 3));
  }
  out.computeBoundingSphere();
  return out;
}

export { COL };
