import * as THREE from 'three';
import type RAPIER from '@dimforge/rapier3d-compat';
import type { GameContext } from '../../game/contracts';
import { libMaterial } from '../../core/materials';
import type { DestructibleHandle } from '../damage/types';
import type { FleetVehicleHandle } from '../fleet/types';
import type { GlassPaneGroup, PaneDef } from '../glass/types';
import type { StructureHandle } from '../collapse/types';
import { CRASHLAB } from './config';
import { Geo } from './Geo';
import type { LabSite } from './Site';
import type { LabTarget } from './types';

/**
 * T6-N02 · the six targets standing at the face (rail metre L): a 90 t concrete block (D01, 8 parts, its own
 * break rule by energy), a 12 × 6 m glass wall (D06 panes), a parked school bus (V02: its 20 dummies fly when it
 * dies), a 10-car stack (live fleet cars, 2 × 5), a 40 m concrete tower (D03 column: falls onto the hall) and the
 * head-on sled (built by CrashLab: nothing stands at the face). Lab-frame meshes live in the site group.
 */

export interface HitOutcome {
  /** Payload speed kept through the target (0..1) or null = physics stops it. */
  keep: number | null;
  broke: boolean;
}

const _v = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _s1 = new THREE.Vector3(1, 1, 1);
const _e = new THREE.Euler();
const BLOCK = { hx: 3, hy: 2, hz: 1.5 };

export class Targets {
  kind: LabTarget = 'block';
  panes = 0;
  private group = new THREE.Group();
  private cols: RAPIER.Collider[] = [];
  private geos: THREE.BufferGeometry[] = [];
  // block
  private blockMesh: THREE.InstancedMesh | null = null;
  private blockDead = new Uint8Array(8);
  private blockCols: (RAPIER.Collider | null)[] = [];
  private blockH: DestructibleHandle | null = null;
  // glass
  private glass: GlassPaneGroup | null = null;
  // fleet
  readonly fleet: FleetVehicleHandle[] = [];
  // tower
  private tower: StructureHandle | null = null;
  private towerMesh: THREE.InstancedMesh | null = null;
  private towerM: THREE.Matrix4[] = [];
  private offShift: (() => void) | null = null;

  constructor(private ctx: GameContext, private site: LabSite) {
    this.group.name = 'crashlab.target';
    site.group.add(this.group);
    this.offShift = ctx.events.on('originShift', (e) => this.onShift(e.delta.x, e.delta.z));
  }

  get faceS(): number {
    return this.site.f.L;
  }
  get yF(): number {
    return this.site.railY(this.site.f.L);
  }
  /** Fixed targets (block / tower) stop the payload unless they break; glass lets it through; the rest are bodies. */
  get dynamic(): boolean {
    return this.kind === 'bus' || this.kind === 'stack' || this.kind === 'headon';
  }

  set(kind: LabTarget): void {
    this.clear();
    this.kind = kind;
    this.build();
  }

  build(): void {
    const k = this.kind;
    if (k === 'block') this.buildBlock();
    else if (k === 'glass') this.buildGlass();
    else if (k === 'bus') this.buildBus();
    else if (k === 'stack') this.buildStack();
    else if (k === 'tower') this.buildTower();
  }

  /** Reset to whole (same kind). */
  restore(): void {
    const k = this.kind;
    this.clear();
    this.kind = k;
    this.build();
  }

  // ─────────────── block ───────────────
  private buildBlock(): void {
    const site = this.site;
    const g = new Geo();
    g.box(0, 0, 0, 1.49, 0.99, 0.74, 0xc9c2b4);
    const geo = g.build();
    const front = new Geo();
    // a chevron band on the impact face (part of the lower front instances only: a second mesh is overkill)
    for (let i = 0; i < 6; i++) front.quadZ(-1.25 + i * 0.5, 0.45, -0.751, 0.25, 0.25, -1, i % 2 ? 0x1d1e22 : 0xf2c230);
    const merged = mergeGeo(geo, front.build());
    this.geos.push(merged);
    geo.dispose();
    const im = new THREE.InstancedMesh(merged, libMaterial('vc.flat', this.ctx), 8);
    im.name = 'crashlab.block';
    im.castShadow = true;
    im.receiveShadow = true;
    im.frustumCulled = false;
    this.blockMesh = im;
    this.group.add(im);
    this.blockDead.fill(0);
    this.writeBlock();
    const parts = [];
    const L = this.faceS, yF = this.yF;
    this.blockCols.length = 0;
    for (let i = 0; i < 8; i++) {
      const [x, y, z] = blockPart(i);
      const c = site.addBox(x, yF + BLOCK.hy + y, L + BLOCK.hz + z, 1.5, 1, 0.75, 0, 'concrete', this.cols);
      this.blockCols.push(c);
      parts.push({ offset: new THREE.Vector3(x, y, z), half: new THREE.Vector3(1.5, 1, 0.75), hp: 900, material: 'concrete' as const });
    }
    const dmg = this.ctx.damage;
    if (dmg) {
      this.blockH = dmg.register({
        kind: 'structure', material: 'concrete', center: site.toLocal(0, yF + BLOCK.hy, L + BLOCK.hz, new THREE.Vector3()), half: new THREE.Vector3(BLOCK.hx, BLOCK.hy, BLOCK.hz),
        yaw: site.f.yaw, hp: Infinity, parts, resist: { impact: 0.25, bullet: 0.1 }, colliders: this.blockCols.filter((c): c is RAPIER.Collider => !!c).map((c) => c.handle), owner: this,
        onHit: () => undefined,
        onPartDestroyed: (_h, part, hit) => this.breakPart(part, hit.dir, 12),
      });
    }
  }

  private writeBlock(): void {
    const im = this.blockMesh;
    if (!im) return;
    const L = this.faceS, yF = this.yF;
    for (let i = 0; i < 8; i++) {
      const [x, y, z] = blockPart(i);
      if (this.blockDead[i]) _m.makeScale(0, 0, 0);
      else _m.makeTranslation(x, yF + BLOCK.hy + y, L + BLOCK.hz + z);
      im.setMatrixAt(i, _m);
    }
    im.instanceMatrix.needsUpdate = true;
  }

  /** One block part goes: hidden, collider off, concrete chunks thrown along dir at `speed`. */
  breakPart(i: number, dir: THREE.Vector3, speed: number): void {
    if (i < 0 || i > 7 || this.blockDead[i]) return;
    this.blockDead[i] = 1;
    const c = this.blockCols[i];
    if (c && this.ctx.physics.world.getCollider(c.handle)) c.setEnabled(false);
    this.writeBlock();
    const [x, y, z] = blockPart(i);
    const at = this.site.toLocal(x, this.yF + BLOCK.hy + y, this.faceS + BLOCK.hz + z, new THREE.Vector3());
    const deb = this.ctx.damage?.debris;
    if (deb) {
      const n = 3;
      for (let k = 0; k < n; k++) {
        deb.spawn({
          position: new THREE.Vector3(at.x + (Math.random() - 0.5) * 2, at.y + (Math.random() - 0.5) * 1.4, at.z + (Math.random() - 0.5) * 2),
          half: new THREE.Vector3(0.4 + Math.random() * 0.5, 0.35 + Math.random() * 0.4, 0.4 + Math.random() * 0.4), look: 'concrete', shape: Math.random() < 0.5 ? 'box' : 'wedge',
          velocity: new THREE.Vector3(dir.x * speed * (0.6 + Math.random() * 0.6) + (Math.random() - 0.5) * 8, 3 + Math.random() * 7, dir.z * speed * (0.6 + Math.random() * 0.6) + (Math.random() - 0.5) * 8),
          angular: new THREE.Vector3((Math.random() - 0.5) * 9, (Math.random() - 0.5) * 9, (Math.random() - 0.5) * 9), mass: 900, settle: 'rubble',
        });
      }
      deb.burst(at, { count: 10, size: 0.35, look: 'concrete', velocity: _v.copy(dir).multiplyScalar(speed * 0.5), speed: 9 });
    }
    this.ctx.fx.dust(at, 1.6, 0xd9d2c5);
  }

  // ─────────────── glass wall ───────────────
  private buildGlass(): void {
    const site = this.site;
    const L = this.faceS, yF = this.yF;
    const g = new Geo();
    for (const x of [6.2, 2.05, -2.05, -6.2]) g.box(x, yF + 3.1, L + 0.3, 0.12, 3.1, 0.12, 0x3a3f4a);
    g.box(0, yF + 6.2, L + 0.3, 6.3, 0.12, 0.14, 0x3a3f4a).box(0, yF + 0.06, L + 0.3, 6.3, 0.06, 0.2, 0x3a3f4a).box(0, yF + 3.05, L + 0.3, 6.3, 0.05, 0.08, 0x3a3f4a);
    const geo = g.build();
    this.geos.push(geo);
    const m = new THREE.Mesh(geo, libMaterial('vc.flat', this.ctx));
    m.name = 'crashlab.glassFrame';
    this.group.add(m);
    const glass = this.ctx.glass;
    if (!glass) return;
    const n = site.forward.clone().negate();
    const panes: PaneDef[] = [];
    for (let c = 0; c < 3; c++) for (let r = 0; r < 2; r++) panes.push({ center: site.toLocal(-4.1 + c * 4.1, yF + 1.55 + r * 3.05, L + 0.3, new THREE.Vector3()), normal: n.clone(), up: new THREE.Vector3(0, 1, 0), w: 4, h: 3 });
    this.panes = 0;
    this.glass = glass.registerPanes({ panes, tint: 0xa8e0ee, render: true, owner: 'crashlab', onBreak: () => this.panes++ });
  }

  // ─────────────── bus / stack (fleet bodies) ───────────────
  private buildBus(): void {
    const f = this.ctx.fleet;
    if (!f) return;
    const site = this.site;
    const p = site.toLocal(0, this.yF, this.faceS + 1.5, new THREE.Vector3());
    const h = f.spawn('schoolbus', { position: p, yaw: site.f.yaw + Math.PI / 2 }, { ai: 'parked' });
    if (h) this.fleet.push(h);
  }

  private buildStack(): void {
    const f = this.ctx.fleet;
    if (!f) return;
    const site = this.site;
    const ids = ['hatch', 'sedan', 'wagon', 'coupe2', 'taxi', 'minivan', 'pickup', 'sedan', 'hatch', 'micro'];
    for (let i = 0; i < 10; i++) {
      const col = i % 2;
      const row = Math.floor(i / 2);
      const p = site.toLocal(col ? 2.3 : -2.3, this.yF + row * 1.62 + 0.05, this.faceS + 1.2 + (row % 2) * 0.3, new THREE.Vector3());
      const h = f.spawn(ids[i], { position: p, yaw: site.f.yaw + Math.PI / 2 + (row % 2 ? 0.08 : -0.05) }, { ai: 'parked', seed: 9100 + i });
      if (h) this.fleet.push(h);
    }
  }

  // ─────────────── tower (D03 column) ───────────────
  private buildTower(): void {
    const ctx = this.ctx;
    const site = this.site;
    const H = CRASHLAB.tower.height;
    const n = 8;
    const segH = H / n;
    const r = 2.4;
    const cyl = new THREE.CylinderGeometry(r * 0.92, r, segH, 10);
    // vertex colours: concrete with a coral band every other segment (filled per instance via colours)
    const col = new Float32Array(cyl.attributes.position.count * 3);
    for (let i = 0; i < cyl.attributes.position.count; i++) {
      const y = cyl.attributes.position.getY(i);
      const band = y > segH * 0.38;
      col[i * 3] = band ? 1 : 0.79;
      col[i * 3 + 1] = band ? 0.48 : 0.76;
      col[i * 3 + 2] = band ? 0.42 : 0.7;
    }
    cyl.setAttribute('color', new THREE.BufferAttribute(col, 3));
    this.geos.push(cyl);
    const im = new THREE.InstancedMesh(cyl, libMaterial('vc.flat', ctx), n);
    im.name = 'crashlab.tower';
    im.castShadow = true;
    im.frustumCulled = false;
    im.userData.noOriginShift = true; // matrices are LOCAL (D03 writes them): shifted by onShift
    im.userData.owner = 'crashlab';
    this.towerMesh = im;
    ctx.engine.scene.add(im);
    this.towerM = [];
    const base = site.toLocal(0, this.yF, this.faceS + r, new THREE.Vector3());
    const cols: number[][] = [];
    for (let i = 0; i < n; i++) {
      _v.set(base.x, base.y + segH * (i + 0.5), base.z);
      _e.set(0, site.f.yaw, 0);
      _q.setFromEuler(_e);
      this.towerM.push(new THREE.Matrix4().compose(_v, _q, _s1));
      im.setMatrixAt(i, this.towerM[i]);
      const c = site.addBox(0, this.yF + segH * (i + 0.5), this.faceS + r, r * 0.95, segH / 2, r * 0.95, 0, 'concrete', this.cols);
      cols.push([c.handle]);
    }
    im.instanceMatrix.needsUpdate = true;
    const coll = ctx.features.collapse;
    if (coll) {
      this.tower = coll.column({
        base, height: H, radius: r, segments: n, material: 'concrete', massPerM: 18000, name: 'crashlab.tower', kind: 'tower', colliders: cols, mode: 'auto', color: 0xc9c2b4,
        write: (i, m) => {
          if (i < 0 || i >= n || !this.towerMesh) return;
          if (m) this.towerM[i].copy(m);
          else this.towerM[i].makeScale(0, 0, 0);
          this.towerMesh.setMatrixAt(i, this.towerM[i]);
          this.towerMesh.instanceMatrix.needsUpdate = true;
        },
        onLand: (p, energy) => {
          ctx.fx.dust(p, Math.min(3, 1 + energy / 20), 0xd9d2c5);
          ctx.cameraRig.shake(Math.min(1, 0.3 + energy / 60), 0.6);
          // it fell on the hall: the panels under it go
          this.site.tearAround(p, 9, _v.set(0, -1, 0));
        },
      });
    }
  }

  private onShift(dx: number, dz: number): void {
    const im = this.towerMesh;
    if (!im) return;
    for (let i = 0; i < this.towerM.length; i++) {
      const e = this.towerM[i].elements;
      if (e[0] === 0 && e[5] === 0 && e[10] === 0) continue;
      e[12] -= dx;
      e[14] -= dz;
      im.setMatrixAt(i, this.towerM[i]);
    }
    im.instanceMatrix.needsUpdate = true;
  }

  // ─────────────── contact ───────────────
  /**
   * The payload's nose reached the face (or the bodies are about to meet): this target's verdict. v m/s, mass kg,
   * dir = travel (unit, LOCAL), point = contact (LOCAL).
   */
  hit(v: number, massKg: number, mach: boolean, dir: THREE.Vector3, point: THREE.Vector3): HitOutcome {
    const mj = (0.5 * massKg * v * v) / 1e6;
    const k = this.kind;
    if (k === 'block') {
      const B = CRASHLAB.block;
      if (mach || mj > B.breakMJ) {
        for (let i = 0; i < 8; i++) this.breakPart(i, dir, v * (mach ? 0.6 : 0.4));
        if (this.blockH && !this.blockH.dead) this.blockH.kill();
        // what's left of the energy carries the payload through
        const keep = mach ? CRASHLAB.hit.machKeep : Math.min(0.6, Math.max(0.12, 1 - Math.sqrt(B.breakMJ / mj)));
        return { keep, broke: true };
      }
      // big but not enough: the front row cracks
      if (mj > B.breakMJ * 0.45) {
        this.breakPart(0, dir, 6);
        this.breakPart(1, dir, 6);
      }
      return { keep: null, broke: false };
    }
    if (k === 'glass') {
      const g = this.ctx.glass;
      g?.shatterAt(point, 9);
      g?.shardBurst(point, 2.4, 0xa8e0ee, _v.copy(dir).multiplyScalar(v * 0.7));
      this.ctx.fx.glassShards(point, 60);
      return { keep: 0.93, broke: true };
    }
    if (k === 'tower') {
      const e0 = 0.5 * 1500 * (CRASHLAB.tower.fallKmh / 3.6) ** 2 / 1e6;
      if (mach || mj > e0) {
        const t = this.tower;
        if (t) {
          t.breakSegment(0);
          t.topple?.(dir, { segment: 1, tilt0: 0.06, omega0: 0.25 + Math.min(1, mj / 40) });
        }
        return { keep: mach ? CRASHLAB.hit.machKeep : 0.2, broke: true };
      }
      return { keep: null, broke: false };
    }
    return { keep: null, broke: false };
  }

  /** Wake the target bodies before a hit (frozen fleet bodies are Fixed in Rapier). */
  thaw(): void {
    const p = this.site.toLocal(0, this.yF, this.faceS, _v);
    this.ctx.physicsBudget.thawNear(p.x, p.y, p.z, 20, Infinity);
  }

  /** Remove everything of the current target. */
  clear(): void {
    for (const c of this.cols) this.ctx.physics.removeCollider(c);
    this.cols.length = 0;
    this.blockCols.length = 0;
    this.blockH?.unregister();
    this.blockH = null;
    this.blockMesh?.removeFromParent();
    this.blockMesh?.dispose();
    this.blockMesh = null;
    this.glass?.unregister();
    this.glass = null;
    this.panes = 0;
    for (const h of this.fleet) if (h.alive) h.despawn();
    this.fleet.length = 0;
    this.tower?.unregister();
    this.tower = null;
    this.towerMesh?.removeFromParent();
    this.towerMesh?.dispose();
    this.towerMesh = null;
    this.towerM.length = 0;
    for (const c of this.group.children.slice()) c.removeFromParent();
    for (const g of this.geos) g.dispose();
    this.geos.length = 0;
  }

  dispose(): void {
    this.clear();
    this.offShift?.();
    this.offShift = null;
    this.group.removeFromParent();
  }
}

/** Part i of the block (2 × 2 × 2): lab offset from the block centre. Parts 0, 1 = the lower front row. */
function blockPart(i: number): [number, number, number] {
  const x = i & 1 ? -1.5 : 1.5;
  const y = i & 2 ? 1 : -1;
  const z = i & 4 ? 0.75 : -0.75;
  // order so that 0, 1 are front (z −) bottom (y −)
  return [x, y, z];
}

function mergeGeo(a: THREE.BufferGeometry, b: THREE.BufferGeometry): THREE.BufferGeometry {
  const out = new THREE.BufferGeometry();
  for (const name of ['position', 'normal', 'color']) {
    const A = a.getAttribute(name) as THREE.BufferAttribute;
    const B = b.getAttribute(name) as THREE.BufferAttribute;
    const arr = new Float32Array(A.array.length + B.array.length);
    arr.set(A.array as Float32Array, 0);
    arr.set(B.array as Float32Array, A.array.length);
    out.setAttribute(name, new THREE.BufferAttribute(arr, 3));
  }
  b.dispose();
  out.computeBoundingSphere();
  return out;
}
