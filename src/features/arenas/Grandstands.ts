import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { reportError } from '../../core/debugOverlay';
import { G, RAPIER, groups } from '../../core/Physics';
import type { LinkDef, SegmentDef, StructureHandle } from '../collapse/types';
import { ARENAS } from './config';
import { Crowd, type SectionDef } from './Crowd';
import { STADIUM } from './gen';
import { makeSolid, type Flood } from './kit';
import type { ArenaHost } from './types';

/**
 * S06 · Grandstands for the racetrack and the derby bowl: rows of the standard stand section (one InstancedMesh), each
 * row a D03 structure (ground + neighbour supports, staged failure: a hit section folds, a section that loses both
 * neighbours follows), a crowd riding them, fans thrown by blasts, cuboid colliders near the player. Same behaviour as
 * the stadium's stands (Stadium.ts keeps its own copy: it also has corner fans and the floodlights in its rows).
 */

export interface ArenaFrame {
  readonly host: ArenaHost;
  readonly key: string;
  readonly name: string;
  readonly yaw: number;
  readonly root: THREE.Object3D;
  toLocal(x: number, y: number, z: number, out: THREE.Vector3): THREE.Vector3;
  toArena(x: number, y: number, z: number, out: THREE.Vector3): THREE.Vector3;
}

export interface StandSpot {
  /** Front-centre (arena-local), outward yaw, width. */
  fx: number;
  fz: number;
  yaw: number;
  w: number;
  home: number;
  /** Profile scale (derby bleachers 0.5; default 1). */
  k?: number;
}

const UP = new THREE.Vector3(0, 1, 0);
const BOX_HY = (STADIUM.roofY + STADIUM.roofT) / 2;
const BOX_HZ = (STADIUM.depth + 1) / 2;
const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _inv = new THREE.Matrix4();
const _t = new THREE.Matrix4();
const _s = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _c = new THREE.Color();
const LIST: number[] = [];
const IDX: number[] = [];

export class Grandstands {
  readonly mesh: THREE.InstancedMesh;
  readonly crowd: Crowd;
  readonly material: THREE.MeshStandardMaterial;
  private spots: StandSpot[] = [];
  /** Run index + index in run per spot. */
  private runOf: number[] = [];
  private idxOf: number[] = [];
  private handles: (StructureHandle | null)[] = [];
  private defs: SegmentDef[][] = [];
  private restInv: THREE.Matrix4[] = [];
  private spill = new Map<number, number>();
  private cols: RAPIER_T.Collider[] = [];
  launched = 0;
  panic = 0;
  /** Crowd roar (0..1, decays): a big hit on the track / in the ring. */
  cheerLevel = 0;
  private waveT = 12;
  private waveOn = 0;
  private waveHead = 0;
  private disposed = false;

  constructor(private a: ArenaFrame, runs: StandSpot[][], fans: number, seed: number, flood: Flood, seatHex: number, wave: (x: number, z: number) => number) {
    const kit = a.host.kit;
    this.material = makeSolid('stand', flood);
    const n = runs.reduce((k, r) => k + r.length, 0);
    const st = new THREE.InstancedMesh(kit.stand, this.material, Math.max(1, n));
    st.name = 'arena-grandstands';
    st.castShadow = true;
    st.receiveShadow = true;
    st.frustumCulled = false;
    st.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    const sections: SectionDef[] = [];
    runs.forEach((run, ri) => {
      run.forEach((p, ii) => {
        const row = this.spots.length;
        this.spots.push(p);
        this.runOf.push(ri);
        this.idxOf.push(ii);
        const k = p.k ?? 1;
        _m.compose(_v.set(p.fx, 0, p.fz), _q.setFromAxisAngle(UP, p.yaw), _v2.set(p.w, k, k));
        st.setMatrixAt(row, _m);
        st.setColorAt(row, _c.setHex(seatHex));
        const cx = p.fx + Math.sin(p.yaw) * BOX_HZ * k, cz = p.fz + Math.cos(p.yaw) * BOX_HZ * k;
        this.restInv[row] = new THREE.Matrix4().compose(_v.set(cx, BOX_HY * k, cz), _q.setFromAxisAngle(UP, p.yaw), _v2.set(1, 1, 1)).invert();
        sections.push({ row, x: p.fx, z: p.fz, yaw: p.yaw, w: p.w, home: p.home, k });
      });
    });
    this.mesh = st;
    this.crowd = new Crowd(sections, [], fans, Math.max(1, n), seed, flood, wave);
    this.crowd.uniforms.uWaveW.value = ARENAS.waveWidth;
    a.root.add(st);
    a.root.add(this.crowd.mesh);
    this.register(runs);
  }

  private register(runs: StandSpot[][]): void {
    const C = this.a.host.ctx.collapse;
    let row = 0;
    runs.forEach((run, ri) => {
      const base = row;
      const defs: SegmentDef[] = run.map((p, i) => {
        const r = base + i;
        const k = p.k ?? 1;
        const cx = p.fx + Math.sin(p.yaw) * BOX_HZ * k, cz = p.fz + Math.cos(p.yaw) * BOX_HZ * k;
        return {
          center: this.a.toLocal(cx, BOX_HY * k, cz, new THREE.Vector3()),
          half: new THREE.Vector3(p.w / 2, BOX_HY * k, BOX_HZ * k),
          quat: new THREE.Quaternion().setFromAxisAngle(UP, this.a.yaw + p.yaw),
          mass: ARENAS.sectionMass,
          hp: ARENAS.sectionHp,
          material: 'concrete' as const,
          write: (_j: number, m: THREE.Matrix4 | null) => this.write(r, m),
          colliders: [],
        };
      });
      row += run.length;
      this.defs[ri] = defs;
      this.handles[ri] = null;
      if (!C || !defs.length) return;
      const links: LinkDef[] = [];
      for (let i = 0; i < defs.length; i++) {
        links.push({ a: -1, b: i, strength: ARENAS.groundShare });
        if (i > 0) links.push({ a: i - 1, b: i, strength: ARENAS.sideShare });
        if (i < defs.length - 1) links.push({ a: i + 1, b: i, strength: ARENAS.sideShare });
      }
      try {
        this.handles[ri] = C.register({
          name: `${this.a.name} grandstand ${ri + 1}`, kind: 'building', segments: defs, links,
          stageDelay: [ARENAS.stage[0], ARENAS.stage[1]], debrisLook: 'concrete', color: 0xd9d2c5,
          onFall: (segs) => this.onFall(base, segs),
          onRestore: () => this.onRestore(base, defs.length),
        });
      } catch (err) {
        reportError('[arenas] grandstand register failed', err);
      }
    });
  }

  private rootInv(out: THREE.Matrix4): THREE.Matrix4 {
    const p = this.a.root.position;
    out.makeRotationY(-this.a.yaw);
    return out.multiply(_t.makeTranslation(-p.x, -p.y, -p.z));
  }

  private write(row: number, m: THREE.Matrix4 | null): void {
    if (this.disposed) return;
    const st = this.mesh;
    if (!m) {
      st.setMatrixAt(row, _m.makeScale(0, 0, 0));
      st.instanceMatrix.needsUpdate = true;
      this.crowd.setSection(row, null);
      return;
    }
    const A = _m.multiplyMatrices(this.rootInv(_inv), m);
    const k = this.spots[row].k ?? 1;
    _s.makeScale(this.spots[row].w, k, k);
    _t.makeTranslation(0, -BOX_HY * k, -BOX_HZ * k);
    _m2.multiplyMatrices(A, _t).multiply(_s);
    st.setMatrixAt(row, _m2);
    st.instanceMatrix.needsUpdate = true;
    _m2.multiplyMatrices(A, this.restInv[row]);
    this.crowd.setSection(row, _m2);
  }

  private onFall(base: number, segs: number[]): void {
    for (const i of segs) {
      const row = base + i;
      if (this.spill.has(row)) continue;
      this.spill.set(row, 2.4);
      const p = this.spots[row];
      const k = p.k ?? 1;
      const cx = p.fx + Math.sin(p.yaw) * 20 * k, cz = p.fz + Math.cos(p.yaw) * 20 * k;
      this.throwFans(cx - Math.sin(p.yaw) * 30 * k, 4 * k, cz - Math.cos(p.yaw) * 30 * k, 60 * k, 9, 12);
    }
    const p = this.spots[base + (segs[0] ?? 0)];
    if (!p) return;
    const at = this.a.toLocal(p.fx, 12, p.fz, new THREE.Vector3());
    this.a.host.ctx.events.emit('arenaBroken', { id: `arena-${this.a.key}`, part: 'grandstand', position: at });
    this.scream(at);
    this.a.host.moment('🏟️ THE GRANDSTAND IS GOING', 0.45, at);
  }

  private onRestore(base: number, n: number): void {
    for (let i = 0; i < n; i++) {
      const row = base + i;
      this.spill.delete(row);
      const p = this.spots[row];
      const k = p.k ?? 1;
      _m.compose(_v.set(p.fx, 0, p.fz), _q.setFromAxisAngle(UP, p.yaw), _v2.set(p.w, k, k));
      this.mesh.setMatrixAt(row, _m);
      this.crowd.setSection(row, _m.identity());
    }
    this.mesh.instanceMatrix.needsUpdate = true;
  }

  private scream(at: THREE.Vector3): void {
    this.panic = Math.min(1, this.panic + 0.6);
    this.a.host.ctx.events.emit('npcStartled', { position: at.clone(), count: 200, scream: true, level: 1.4 });
    this.a.host.sound?.scream(at, 0.9);
  }

  /** Throw up to `max` fans near an arena-local point (away from it). */
  throwFans(x: number, y: number, z: number, r: number, speed: number, max: number): number {
    const cr = this.crowd;
    const R = this.a.host.ctx.ragdolls;
    if (!R) return 0;
    LIST.length = 0;
    cr.near(x, y, z, r, (i, d) => {
      if (LIST.length < 600) LIST.push(i, d);
    });
    IDX.length = 0;
    for (let k = 0; k < LIST.length; k += 2) IDX.push(k);
    IDX.sort((p, q) => LIST[p + 1] - LIST[q + 1]);
    let n = 0;
    const c = Math.cos(this.a.yaw), s = Math.sin(this.a.yaw);
    for (const k of IDX) {
      if (n >= max || !this.a.host.takeRagdoll()) break;
      const i = LIST[k], d = LIST[k + 1];
      cr.fanPos(i, _v);
      const dx = _v.x - x, dy = _v.y - y, dz = _v.z - z;
      const L = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
      const k2 = (0.35 + 0.65 * Math.max(0, 1 - d / r)) * speed;
      const vx = (dx / L) * k2, vz = (dz / L) * k2;
      this.a.toLocal(_v.x, _v.y, _v.z, _v2);
      let id = -1;
      try {
        id = R.launch({
          look: 'random', seed: (i * 7919 + this.a.key.length * 131) | 0,
          from: { x: _v2.x, y: _v2.y - 0.45, z: _v2.z, yaw: this.a.yaw, clip: 'sit', t: 0 },
          velocity: { x: vx * c + vz * s, y: Math.max(2, (dy / L) * k2 + 3 + Math.random() * 3), z: -vx * s + vz * c },
          spin: { x: (Math.random() - 0.5) * 6, y: (Math.random() - 0.5) * 3, z: (Math.random() - 0.5) * 6 },
          source: 'blast', owner: { kind: 'none', lieTime: 30 + Math.random() * 30 },
        });
      } catch {
        id = -1;
      }
      cr.hide(i);
      if (id >= 0) {
        this.a.host.noteRagdoll(id);
        this.launched++;
      }
      n++;
    }
    return n;
  }

  /** A D01 hit (arena-local point). */
  hit(ax: number, ay: number, az: number, radius: number, impulse: number, big: boolean, local: THREE.Vector3): void {
    if (!big) return;
    const n = this.throwFans(ax, ay, az, Math.max(6, radius * 1.1), Math.min(32, 8 + impulse * 0.5), ARENAS.ragPerHit);
    if (n > 0) this.scream(local);
  }

  update(dt: number): void {
    if (this.spill.size) {
      for (const [row, t] of this.spill) {
        const n = t - dt;
        if (n <= 0 && t > 0) this.crowd.hideRow(row);
        this.spill.set(row, n);
      }
    }
    this.panic = Math.max(0, this.panic - dt * 0.05);
    this.cheerLevel = Math.max(0, this.cheerLevel - dt * 0.18);
    const U = this.crowd.uniforms;
    // the wave: a lap of the stands every waveEvery s (calm crowd only)
    this.waveT -= dt;
    if (this.waveT <= 0 && this.waveOn <= 0 && this.panic < 0.2) {
      this.waveOn = (Math.PI * 2) / Math.max(0.2, ARENAS.waveSpeed) + 1.5;
      this.waveHead = Math.random() * Math.PI * 2;
      this.waveT = ARENAS.waveEvery;
    }
    if (this.waveOn > 0) {
      this.waveOn -= dt;
      this.waveHead += ARENAS.waveSpeed * dt;
      U.uWave.value.set(this.waveHead % (Math.PI * 2), Math.min(1, this.waveOn * 0.8) * (1 - this.panic));
    } else U.uWave.value.y = 0;
    U.uPanic.value = this.panic;
    U.uCheer.value = this.cheerLevel;
    this.crowd.flush();
  }

  /** The crowd jumps up (0..1). */
  cheer(level: number): void {
    this.cheerLevel = Math.min(1, Math.max(this.cheerLevel, level));
  }

  /** Sections down (stats). */
  broken(): number {
    let n = 0;
    this.handles.forEach((h, ri) => {
      if (!h?.broken) return;
      for (let i = 0; i < this.defs[ri].length; i++) if (!h.alive(i)) n++;
    });
    return n;
  }

  restore(): void {
    this.crowd.showAll();
    this.crowd.flush();
    this.spill.clear();
    this.panic = 0;
    this.cheerLevel = 0;
  }

  buildColliders(): void {
    const ctx = this.a.host.ctx;
    const w = ctx.physics?.world;
    if (!w || this.cols.length) return;
    this.spots.forEach((p, row) => {
      const k = p.k ?? 1;
      const cx = p.fx + Math.sin(p.yaw) * BOX_HZ * k, cz = p.fz + Math.cos(p.yaw) * BOX_HZ * k;
      this.a.toLocal(cx, BOX_HY * k, cz, _v);
      _q.setFromAxisAngle(UP, this.a.yaw + p.yaw);
      try {
        const c = w.createCollider(RAPIER.ColliderDesc.cuboid(p.w / 2, BOX_HY * k, BOX_HZ * k).setTranslation(_v.x, _v.y, _v.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }).setFriction(0.8).setCollisionGroups(groups(G.WORLD, G.ALL)));
        ctx.physics.tag(c, { kind: 'building', material: 'concrete' });
        this.cols.push(c);
        const ri = this.runOf[row], ii = this.idxOf[row];
        const def = this.defs[ri]?.[ii];
        if (def?.colliders) def.colliders.length = 0;
        this.handles[ri]?.bindColliders?.(ii, [c.handle]);
      } catch {
        /* world gone */
      }
    });
  }

  dropColliders(): void {
    const ph = this.a.host.ctx.physics;
    for (const c of this.cols) {
      try {
        ph.removeCollider(c);
      } catch {
        /* gone */
      }
    }
    this.cols.length = 0;
    for (const defs of this.defs) for (const d of defs) if (d.colliders) d.colliders.length = 0;
  }

  get colliders(): number {
    return this.cols.length;
  }

  setVisible(on: boolean): void {
    this.mesh.visible = on;
    this.crowd.mesh.visible = on;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.dropColliders();
    for (const h of this.handles) {
      try {
        h?.unregister();
      } catch {
        /* gone */
      }
    }
    this.crowd.dispose();
    this.material.dispose();
    this.mesh.dispose();
  }
}
