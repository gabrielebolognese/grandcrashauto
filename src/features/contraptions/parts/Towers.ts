import * as THREE from 'three';
import type RAPIER from '@dimforge/rapier3d-compat';
import { len2 } from '../../../core/math';
import { G, groups, RAPIER as R } from '../../../core/Physics';
import { warmMaterials } from '../../../core/warm';
import type { GameContext } from '../../../game/contracts';
import type { StructureHandle } from '../../collapse/types';
import { KIT } from '../config';
import type { Kit, Prefab, PrefabPart } from '../Kit';

const SEG = 6;
const CAP = 960;
const ZERO = new THREE.Matrix4().makeScale(0, 0, 0);
const _m = new THREE.Matrix4();
const _s = new THREE.Matrix4();
const _v = new THREE.Vector3();
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _one = new THREE.Vector3(1, 1, 1);
const _up = new THREE.Vector3(0, 1, 0);
const _c = new THREE.Color();
const _rt = { x: 0, y: 0, z: 0 } as RAPIER.Vector;
const _corner = new THREE.Vector3();
const _dir = new THREE.Vector3();

const GLASS: Record<string, number> = { sky: 0xdfefff, gold: 0xffe2a8, mint: 0xd8fff0, night: 0x8890b0, rose: 0xffd8e4 };

interface Tower {
  idx: number;
  slots: Int32Array;
  /** LOCAL ground point of the axis. */
  base: THREE.Vector3;
  yaw: number;
  w: number;
  hs: number;
  H: number;
  body: RAPIER.RigidBody | null;
  cols: number[];
  h: StructureHandle | null;
  /** Latest top-section centre (LOCAL), written by D03 while it falls. */
  top: THREE.Vector3;
  falling: boolean;
  pushedPrev: boolean;
  pushedNext: boolean;
  tint: number;
}

interface Row {
  pf: Prefab;
  towers: Tower[];
  frozen: boolean;
  alive: boolean;
  /** Row axis (unit, horizontal). */
  ax: number;
  az: number;
  firstHitT: number;
  down: number;
}

/**
 * G08 · `kit.towerrow`: 3–20 skyscrapers of 6 stacked sections each, spaced 0.7 × their height along your heading.
 * Live, each tower is a D03 `collapse.column` (sections = segments, a fixed body of 6 box colliders D03 disables as they
 * fall) drawn through ONE shared InstancedMesh (window grid at a constant size, lit at night). Dominoes by contact:
 * D03's falling sweep crushes the next tower, and on top of that the row watches every falling top: when it reaches a
 * neighbour that still stands, that neighbour is toppled away from it (so a 12-tower row always runs to the end). The
 * first one goes over from a hard knock (contact force on its lower sections, a truck at 30 km/h) toward where the
 * hitter was going (snapped to the row axis), or from any D01 damage (D03's own path).
 */
export class Towers {
  private mesh: THREE.InstancedMesh | null = null;
  private free: number[] = [];
  private used = 0;
  private dirty = false;
  private rows: Row[] = [];
  private byCol = new Map<number, Tower>();
  private rowOf = new Map<Tower, Row>();
  private hitQ: Tower[] = [];
  private hitCol: number[] = [];
  private offs: (() => void)[] = [];

  constructor(private readonly kit: Kit) {}

  private get ctx(): GameContext {
    return this.kit.ctx;
  }

  init(): void {
    const { ctx } = this;
    const looks = this.kit.looks;
    const mesh = new THREE.InstancedMesh(looks.towerGeo, looks.towerMat, CAP);
    mesh.name = 'kit.towers';
    mesh.count = 0;
    mesh.visible = false;
    mesh.frustumCulled = false;
    mesh.castShadow = !!ctx.quality.current.shadows;
    mesh.receiveShadow = true;
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.setColorAt(0, _c.set(0xffffff));
    mesh.userData.noOriginShift = true; // LOCAL instance matrices: shifted in onShift()
    mesh.userData.owner = 'contraptions';
    ctx.engine.scene.add(mesh);
    this.mesh = mesh;
    for (let i = CAP - 1; i >= 0; i--) this.free.push(i);
    warmMaterials(ctx, [{ material: looks.towerMat, instanced: 'color', shadow: true, geometry: looks.towerGeo }]);
    this.offs.push(
      ctx.events.on('originShift', ({ delta }) => this.onShift(delta)),
      ctx.events.on('contact', (e) => {
        if (e.force < 1) return;
        const a = this.byCol.get(e.h1);
        if (a) this.queueHit(a, e.h2, e.force);
        const b = this.byCol.get(e.h2);
        if (b) this.queueHit(b, e.h1, e.force);
      }),
      ctx.events.on('qualityChanged', () => {
        if (this.mesh) this.mesh.castShadow = !!ctx.quality.current.shadows;
      }),
    );
  }

  /** The prefab part of a tower row. */
  make(pf: Prefab): PrefabPart | null {
    const mesh = this.mesh;
    if (!mesh) return null;
    const v = pf.params;
    const n = Math.max(3, Math.min(20, Math.round((v.count as number) ?? 8)));
    const H = Math.max(20, ((v.height as number) ?? 120) * pf.scale);
    const T = KIT.tower;
    const w = Math.max(T.minWidth * Math.min(1, pf.scale), Math.min(T.maxWidth, H * T.widthK));
    const hs = H / SEG;
    const sp = 0.7 * H;
    const yaw = Math.atan2(2 * (pf.q.w * pf.q.y + pf.q.x * pf.q.z), 1 - 2 * (pf.q.y * pf.q.y + pf.q.x * pf.q.x));
    const ax = Math.sin(yaw);
    const az = Math.cos(yaw);
    let count = n;
    pf.asked = n;
    if (this.free.length < count * SEG) count = Math.floor(this.free.length / SEG);
    if (count < 1) return null;
    pf.reduced = n - count;
    const row: Row = { pf, towers: [], frozen: pf.frozen, alive: true, ax, az, firstHitT: -1, down: 0 };
    const tint = GLASS[(v.color as string) ?? 'sky'] ?? GLASS.sky;
    for (let i = 0; i < count; i++) {
      const d = w / 2 + i * sp;
      const bx = pf.p.x + ax * d;
      const bz = pf.p.z + az * d;
      const by = this.kit.surfaceY(bx, bz, pf.p.y) - 0.3;
      const slots = new Int32Array(SEG);
      for (let k = 0; k < SEG; k++) {
        slots[k] = this.free.pop()!;
        this.used = Math.max(this.used, slots[k] + 1);
      }
      const t: Tower = {
        idx: i, slots, base: new THREE.Vector3(bx, by, bz), yaw, w, hs, H, body: null, cols: [], h: null, top: new THREE.Vector3(bx, by + H - hs / 2, bz),
        falling: false, pushedPrev: false, pushedNext: false, tint: i % 2 ? tint : lighten(tint),
      };
      row.towers.push(t);
      this.rowOf.set(t, row);
      for (let k = 0; k < SEG; k++) {
        mesh.setColorAt(t.slots[k], _c.setHex(k === SEG - 1 ? darken(t.tint) : t.tint));
      }
      this.restAll(t);
    }
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    mesh.count = this.used;
    mesh.visible = true;
    this.dirty = true;
    this.rows.push(row);
    if (!row.frozen) for (const t of row.towers) this.goLive(t, row);
    return this.part(row);
  }

  private part(row: Row): PrefabPart {
    const self = this;
    return {
      alive: () => row.alive,
      setFrozen: (on: boolean) => self.setFrozen(row, on),
      bounds: (toFrame: THREE.Matrix4, out: THREE.Box3) => self.bounds(row, toFrame, out),
      position: (out: THREE.Vector3) => (row.towers[0] ? out.copy(row.towers[0].base) : null),
      remove: () => self.removeRow(row),
      stats: () => ({ towers: row.towers.length, down: row.down, falling: row.towers.filter((t) => t.falling).length }),
    };
  }

  private restAll(t: Tower): void {
    for (let k = 0; k < SEG; k++) this.writeRest(t, k);
  }

  private writeRest(t: Tower, k: number): void {
    _q.setFromAxisAngle(_up, t.yaw);
    _p.set(t.base.x, t.base.y + (k + 0.5) * t.hs, t.base.z);
    _m.compose(_p, _q, _one);
    this.writeSeg(t, k, _m);
  }

  /** D03 segment frame (no scale) → instance matrix × the section size. */
  private writeSeg(t: Tower, k: number, m: THREE.Matrix4 | null): void {
    const mesh = this.mesh;
    if (!mesh || k < 0 || k >= SEG) return;
    const slot = t.slots[k];
    if (slot < 0) return;
    if (!m) mesh.setMatrixAt(slot, ZERO);
    else {
      _s.makeScale(t.w, t.hs * 1.002, t.w);
      _m.multiplyMatrices(m, _s);
      mesh.setMatrixAt(slot, _m);
      if (k === SEG - 1) t.top.set(m.elements[12], m.elements[13], m.elements[14]);
    }
    this.dirty = true;
  }

  /** Colliders + the D03 column (live). */
  private goLive(t: Tower, row: Row): void {
    const { ctx } = this;
    const col = ctx.collapse;
    _q.setFromAxisAngle(_up, t.yaw);
    try {
      const body = ctx.physics.world.createRigidBody(R.RigidBodyDesc.fixed().setTranslation(t.base.x, t.base.y, t.base.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }));
      t.body = body;
      const cols: number[][] = [];
      for (let k = 0; k < SEG; k++) {
        const d = R.ColliderDesc.cuboid(t.w / 2, t.hs / 2, t.w / 2)
          .setTranslation(0, (k + 0.5) * t.hs, 0)
          .setFriction(0.8)
          .setCollisionGroups(groups(G.WORLD, G.ALL));
        if (k < 2) d.setActiveEvents(R.ActiveEvents.CONTACT_FORCE_EVENTS).setContactForceEventThreshold(KIT.tower.nudgeForce);
        const c = ctx.physics.world.createCollider(d, body);
        ctx.physics.tag(c, { kind: 'building', material: 'concrete', data: 'kit.tower' });
        t.cols.push(c.handle);
        cols.push([c.handle]);
        if (k < 2) this.byCol.set(c.handle, t);
      }
      if (col) {
        t.h = col.column({
          base: t.base.clone(), height: t.H, radius: t.w / 2, segments: SEG, material: 'concrete', massPerM: KIT.tower.massPerM,
          hp: KIT.tower.sectionHp, name: `kit tower ${t.idx + 1}`, kind: 'tower', colliders: cols, mode: 'kinematic', color: t.tint,
          write: (i, m) => this.writeSeg(t, i, m),
          onFall: () => this.onFall(t, row),
          onRestore: () => {
            t.falling = false;
            t.pushedPrev = t.pushedNext = false;
            row.down = row.towers.filter((x) => x.h?.broken).length;
          },
        });
      }
    } catch (err) {
      console.warn('[kit] tower went live with errors', err);
    }
  }

  private goFrozen(t: Tower): void {
    try {
      t.h?.unregister();
    } catch {
      /* gone */
    }
    t.h = null;
    for (const c of t.cols) this.byCol.delete(c);
    t.cols.length = 0;
    if (t.body) this.ctx.physics.removeBody(t.body);
    t.body = null;
    t.falling = false;
    t.pushedPrev = t.pushedNext = false;
    t.top.set(t.base.x, t.base.y + t.H - t.hs / 2, t.base.z);
    this.restAll(t);
  }

  private setFrozen(row: Row, on: boolean): void {
    if (row.frozen === on || !row.alive) return;
    row.frozen = on;
    row.down = 0;
    for (const t of row.towers) {
      if (on) this.goFrozen(t);
      else this.goLive(t, row);
    }
  }

  private onFall(t: Tower, row: Row): void {
    if (!t.falling) {
      t.falling = true;
      if (row.firstHitT < 0) row.firstHitT = performance.now() / 1000;
    }
    row.down = row.towers.filter((x) => x.falling || x.h?.broken).length;
  }

  private queueHit(t: Tower, other: number, force: number): void {
    if (t.falling || !t.h || t.h.broken || force < KIT.tower.nudgeForce || this.hitQ.length > 16) return;
    this.hitQ.push(t);
    this.hitCol.push(other);
  }

  /** Knocks from the contact events (after the step): topple toward where the hitter goes, snapped to the row. */
  private flushHits(): void {
    const world = this.ctx.physics.world;
    for (let i = 0; i < this.hitQ.length; i++) {
      const t = this.hitQ[i];
      const row = this.rowOf.get(t);
      if (!row || !t.h || t.falling || t.h.broken) continue;
      const ob = world.getCollider(this.hitCol[i])?.parent();
      let dx = row.ax;
      let dz = row.az;
      if (ob) {
        const lv = ob.linvel(_rt);
        const sp = len2(lv.x, lv.z);
        if (sp > 1) {
          const along = (lv.x * row.ax + lv.z * row.az) / sp;
          if (Math.abs(along) > 0.3) {
            const sgn = along >= 0 ? 1 : -1;
            dx = row.ax * sgn;
            dz = row.az * sgn;
          } else {
            dx = lv.x / sp;
            dz = lv.z / sp;
          }
        }
      }
      try {
        t.h.topple?.(_dir.set(dx, 0, dz), { omega0: 0.18 });
      } catch (err) {
        console.warn('[kit] topple failed', err);
      }
      this.onFall(t, row);
    }
    this.hitQ.length = 0;
    this.hitCol.length = 0;
  }

  /** A falling top that reaches a standing neighbour topples it away (the domino guarantee). */
  private chain(row: Row): void {
    const list = row.towers;
    for (let i = 0; i < list.length; i++) {
      const t = list[i];
      if (!t.falling) continue;
      for (const j of [i - 1, i + 1]) {
        if (j < 0 || j >= list.length) continue;
        if (j < i ? t.pushedPrev : t.pushedNext) continue;
        const n = list[j];
        if (!n.h || n.falling || n.h.broken) continue;
        const d = len2(t.top.x - n.base.x, t.top.z - n.base.z);
        if (d > (n.w + t.w) * 0.5 + KIT.tower.chainMargin) continue;
        if (t.top.y > n.base.y + n.H + t.hs) continue;
        const dx = n.base.x - t.base.x;
        const dz = n.base.z - t.base.z;
        const l = len2(dx, dz) || 1;
        if (j < i) t.pushedPrev = true;
        else t.pushedNext = true;
        try {
          n.h.topple?.(_dir.set(dx / l, 0, dz / l), { omega0: 0.3 });
        } catch (err) {
          console.warn('[kit] chain topple failed', err);
        }
        this.onFall(n, row);
      }
    }
  }

  postStep(): void {
    if (this.hitQ.length) this.flushHits();
  }

  update(): void {
    for (const row of this.rows) if (!row.frozen) this.chain(row);
    const mesh = this.mesh;
    if (mesh && this.dirty) {
      this.dirty = false;
      mesh.count = this.used;
      mesh.instanceMatrix.needsUpdate = true;
    }
  }

  private bounds(row: Row, toFrame: THREE.Matrix4, out: THREE.Box3): void {
    for (const t of row.towers) {
      _q.setFromAxisAngle(_up, t.yaw);
      _m.compose(_v.set(t.base.x, t.base.y + t.H / 2, t.base.z), _q, _one).premultiply(toFrame);
      const hx = t.w / 2;
      const hy = t.H / 2;
      for (let i = 0; i < 8; i++) out.expandByPoint(_corner.set(i & 1 ? hx : -hx, i & 2 ? hy : -hy, i & 4 ? hx : -hx).applyMatrix4(_m));
    }
  }

  private removeRow(row: Row): void {
    if (!row.alive) return;
    row.alive = false;
    const mesh = this.mesh;
    for (const t of row.towers) {
      this.goFrozen(t);
      for (let k = 0; k < SEG; k++) {
        mesh?.setMatrixAt(t.slots[k], ZERO);
        this.free.push(t.slots[k]);
        t.slots[k] = -1;
      }
      this.rowOf.delete(t);
    }
    this.dirty = true;
    const i = this.rows.indexOf(row);
    if (i >= 0) this.rows.splice(i, 1);
    if (!this.rows.length && mesh) {
      mesh.count = 0;
      mesh.visible = false;
      this.used = 0;
      this.free.length = 0;
      for (let s = CAP - 1; s >= 0; s--) this.free.push(s);
    }
  }

  private onShift(d: THREE.Vector3): void {
    const mesh = this.mesh;
    if (!mesh || !this.rows.length) return;
    const arr = mesh.instanceMatrix.array as Float32Array;
    for (const row of this.rows)
      for (const t of row.towers) {
        t.base.x -= d.x;
        t.base.z -= d.z;
        t.top.x -= d.x;
        t.top.z -= d.z;
        for (let k = 0; k < SEG; k++) {
          const s = t.slots[k];
          if (s < 0) continue;
          arr[s * 16 + 12] -= d.x;
          arr[s * 16 + 14] -= d.z;
        }
      }
    this.dirty = true;
  }

  dispose(): void {
    for (const r of [...this.rows]) this.removeRow(r);
    for (const off of this.offs) off();
    this.offs.length = 0;
    if (this.mesh) {
      this.mesh.removeFromParent();
      this.mesh.dispose();
      this.mesh = null;
    }
  }
}

const WHITE = new THREE.Color(0xffffff);

function lighten(hex: number): number {
  return _c.setHex(hex).lerp(WHITE, 0.25).getHex();
}

function darken(hex: number): number {
  return _c.setHex(hex).multiplyScalar(0.7).getHex();
}
