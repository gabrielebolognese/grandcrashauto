import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';
import type { GameContext } from '../../game/contracts';
import { G, groups } from '../../core/Physics';
import type { EdgeRoute } from '../../highway/net/route';
import { halfPavedMax, laneStart, laneWOf } from '../../highway/net/route';
import { tubePointAt, type SeaTube, type TubePt } from '../../highway/net/seatube';
import type { DestructibleHandle } from '../damage/types';
import { GeoB } from '../works/geo';
import { KW, KH, SHELL, islandGeometry, tubeKit, type TubeKit } from './kit';
import { TUBE } from './config';

/**
 * T5-N07 · one built Sea Tube: the immersed twin bores from portal to portal as instanced straight segments (concrete
 * lining + shell / the glass gallery frame), the gallery's acrylic panes (one instance per 6 m, cracking shader), the
 * light strips (instance colour = section power), jet fans, lane signals (green arrows ↔ red X), vent islands with
 * their towers, the portal name boards, static colliders per segment (roof, upper walls, centre wall) and D01 handles
 * (panes, joints, towers). Everything sits under ONE top-level root at a rounded ABSOLUTE anchor (the floating origin
 * moves it; positions inside are anchor-relative). Damage callbacks only mark: `update` does the work.
 */

const PANES = 20; // panes per gallery segment
const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _x = new THREE.Vector3();
const _y = new THREE.Vector3();
const _z = new THREE.Vector3();
const _s = new THREE.Vector3();
const _c = new THREE.Color();
const _pt: TubePt = { x: 0, y: 0, z: 0, tx: 0, tz: 1 };
const ZERO = new THREE.Matrix4().makeScale(0, 0, 0);

export interface TubeEvents {
  /** a pane / joint / vent breached at station s (m), bore side (+1 = +s traffic bore, −1 the other, 0 both), area (m²) */
  breach(s: number, side: number, area: number, what: 'glass' | 'joint' | 'vent'): void;
}

export class Tube {
  readonly root = new THREE.Group();
  readonly t: SeaTube;
  readonly r: EdgeRoute;
  ready = false;
  /** anchor (ABSOLUTE) */
  readonly ax: number;
  readonly az: number;
  readonly W: number;
  readonly sx: number;
  readonly nSeg: number;
  /** joint k: road centre (anchor-relative) */
  readonly jx: Float64Array;
  readonly jy: Float64Array;
  readonly jz: Float64Array;
  /** segment k: unit direction + length */
  readonly dx: Float64Array;
  readonly dy: Float64Array;
  readonly dz: Float64Array;
  readonly len: Float64Array;
  /** 1 = in place, 0 = gone (floated) */
  readonly segIn: Uint8Array;
  /** section power 0..1 (lights) */
  readonly power: Float32Array;
  readonly powerTarget: Float32Array;
  readonly fanRun: Float32Array;
  /** panes: crack 0..1, dead */
  readonly crack: Float32Array;
  readonly crackT: Float32Array;
  readonly paneDead: Uint8Array;
  /** joints: dead (breached) */
  readonly jointDead: Uint8Array;
  /** vents: towers down */
  readonly towerDown: Uint8Array;
  readonly towerFall: Float32Array;
  readonly towerDir: Float32Array;
  signalsRed = false;
  private kit: TubeKit;
  private bore: THREE.InstancedMesh | null = null;
  private gal: THREE.InstancedMesh | null = null;
  private glass: THREE.InstancedMesh | null = null;
  private lights: THREE.InstancedMesh | null = null;
  private fans: THREE.InstancedMesh | null = null;
  private arrows: THREE.InstancedMesh | null = null;
  private crosses: THREE.InstancedMesh | null = null;
  private towers: THREE.InstancedMesh | null = null;
  private island: THREE.Mesh | null = null;
  private boards: THREE.Mesh[] = [];
  private boardTex: THREE.CanvasTexture | null = null;
  private boardMat: THREE.MeshBasicMaterial | null = null;
  /** bore instance of segment k (−1 = gallery), gallery instance of segment k */
  private boreInst: Int32Array;
  private galInst: Int32Array;
  private colIds: number[] = [];
  private handles: DestructibleHandle[] = [];
  private paneH: (DestructibleHandle | null)[] = [];
  private jointH: (DestructibleHandle | null)[] = [];
  private towerH: (DestructibleHandle | null)[] = [];
  /** deferred D01 deaths (pane index / joint index / tower index, + 1000 · kind) */
  private pend: number[] = [];
  private glassDirty = false;
  private lightsDirty = true;
  fanDirty = true;
  private towerDirty = false;
  private clock = 0;

  constructor(private ctx: GameContext, t: SeaTube, private ev: TubeEvents) {
    this.t = t;
    this.r = t.route;
    this.kit = tubeKit(ctx);
    this.ax = Math.round(t.cx / 64) * 64;
    this.az = Math.round(t.cz / 64) * 64;
    this.W = halfPavedMax(this.r.lanes, this.r.cls) + 0.4;
    this.sx = this.W / KW;
    const n = (this.nSeg = t.nSeg);
    this.jx = new Float64Array(n + 1);
    this.jy = new Float64Array(n + 1);
    this.jz = new Float64Array(n + 1);
    this.dx = new Float64Array(n);
    this.dy = new Float64Array(n);
    this.dz = new Float64Array(n);
    this.len = new Float64Array(n);
    for (let k = 0; k <= n; k++) {
      tubePointAt(this.r, t.joints[k], 0, _pt);
      this.jx[k] = _pt.x - this.ax;
      this.jy[k] = _pt.y;
      this.jz[k] = _pt.z - this.az;
    }
    for (let k = 0; k < n; k++) {
      const ex = this.jx[k + 1] - this.jx[k], ey = this.jy[k + 1] - this.jy[k], ez = this.jz[k + 1] - this.jz[k];
      const L = Math.sqrt(ex * ex + ey * ey + ez * ez) || 1;
      this.dx[k] = ex / L;
      this.dy[k] = ey / L;
      this.dz[k] = ez / L;
      this.len[k] = L;
    }
    this.segIn = new Uint8Array(n).fill(1);
    this.power = new Float32Array(n).fill(1);
    this.powerTarget = new Float32Array(n).fill(1);
    this.fanRun = new Float32Array(n).fill(1);
    const np = 2 * PANES;
    this.crack = new Float32Array(np);
    this.crackT = new Float32Array(np);
    this.paneDead = new Uint8Array(np);
    this.jointDead = new Uint8Array(n + 1);
    const nv = t.vents.length;
    this.towerDown = new Uint8Array(nv * 2);
    this.towerFall = new Float32Array(nv * 2);
    this.towerDir = new Float32Array(nv * 2);
    this.boreInst = new Int32Array(n).fill(-1);
    this.galInst = new Int32Array(n).fill(-1);
    this.root.name = `seatube:${t.id}`;
    this.root.userData.owner = 'seatube';
    this.syncRoot();
  }

  /** gallery segment index g (0/1) of segment k, else −1 */
  galOf(k: number): number {
    const g = k - this.t.galSeg;
    return g === 0 || g === 1 ? g : -1;
  }

  syncRoot(): void {
    const o = this.ctx.origin.offset;
    this.root.position.set(this.ax - o.x, 0, this.az - o.z);
    this.root.updateMatrixWorld(true);
  }

  /** Segment k's frame (anchor-relative): basis + origin at joint k; scale (sx, 1, len · zs). */
  segMatrix(k: number, out: THREE.Matrix4, z0 = 0, zs = 1): THREE.Matrix4 {
    _z.set(this.dx[k], this.dy[k], this.dz[k]);
    _x.set(this.dz[k], 0, -this.dx[k]).normalize();
    _y.crossVectors(_z, _x).normalize();
    out.makeBasis(_x, _y, _z);
    const L = this.len[k];
    out.elements[0] *= this.sx;
    out.elements[1] *= this.sx;
    out.elements[2] *= this.sx;
    out.elements[8] *= L * zs;
    out.elements[9] *= L * zs;
    out.elements[10] *= L * zs;
    out.setPosition(this.jx[k] + this.dx[k] * L * z0, this.jy[k] + this.dy[k] * L * z0, this.jz[k] + this.dz[k] * L * z0);
    return out;
  }

  /** Anchor-relative point of segment k at local (x, y, z ∈ [0, 1]) (x in metres, unscaled). */
  segPoint(k: number, x: number, y: number, zf: number, out: THREE.Vector3): THREE.Vector3 {
    _z.set(this.dx[k], this.dy[k], this.dz[k]);
    _x.set(this.dz[k], 0, -this.dx[k]).normalize();
    _y.crossVectors(_z, _x).normalize();
    const L = this.len[k] * zf;
    return out.set(this.jx[k], this.jy[k], this.jz[k]).addScaledVector(_x, x).addScaledVector(_y, y).addScaledVector(_z, L);
  }

  /** LOCAL scene point of an anchor-relative one */
  toScene(v: THREE.Vector3): THREE.Vector3 {
    return v.add(this.root.position);
  }

  // ───────────────────────────── build (sliced) ─────────────────────────────
  *buildGen(): Generator<void, void> {
    const ctx = this.ctx, kit = this.kit, n = this.nSeg, t = this.t;
    let nb = 0;
    for (let k = 0; k < n; k++) if (this.galOf(k) < 0) this.boreInst[k] = nb++;
    const bore = (this.bore = new THREE.InstancedMesh(kit.bore, kit.mat, Math.max(1, nb)));
    bore.count = nb;
    bore.castShadow = true;
    bore.receiveShadow = true;
    for (let k = 0; k < n; k++) if (this.boreInst[k] >= 0) bore.setMatrixAt(this.boreInst[k], this.segMatrix(k, _m));
    bore.computeBoundingSphere();
    bore.name = 'seatube.bore';
    this.root.add(bore);
    yield;
    const gal = (this.gal = new THREE.InstancedMesh(kit.gallery, kit.mat, 2));
    gal.receiveShadow = true;
    for (let g = 0; g < 2; g++) {
      this.galInst[t.galSeg + g] = g;
      gal.setMatrixAt(g, this.segMatrix(t.galSeg + g, _m));
    }
    gal.computeBoundingSphere();
    gal.name = 'seatube.gallery';
    this.root.add(gal);
    // panes (own geometry clone: the per-instance crack attribute)
    const pg = kit.pane.clone();
    const crackAttr = new THREE.InstancedBufferAttribute(new Float32Array(2 * PANES), 1);
    crackAttr.setUsage(THREE.DynamicDrawUsage);
    pg.setAttribute('aCrack', crackAttr);
    const glass = (this.glass = new THREE.InstancedMesh(pg, kit.glass, 2 * PANES));
    glass.renderOrder = 2;
    for (let p = 0; p < 2 * PANES; p++) glass.setMatrixAt(p, this.paneMatrix(p, _m));
    glass.computeBoundingSphere();
    glass.name = 'seatube.glass';
    this.root.add(glass);
    yield;
    // lights (every segment, gallery included: the centre-wall strips)
    const lg = (this.lights = new THREE.InstancedMesh(kit.lights, kit.light, n));
    for (let k = 0; k < n; k++) lg.setMatrixAt(k, this.segMatrix(k, _m));
    lg.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(n * 3), 3);
    lg.computeBoundingSphere();
    lg.name = 'seatube.lights';
    this.root.add(lg);
    // jet fans: a pair per concrete segment
    const fg = kit.fanGeo.clone();
    const run = new THREE.InstancedBufferAttribute(new Float32Array(n * 2).fill(1), 1);
    run.setUsage(THREE.DynamicDrawUsage);
    fg.setAttribute('aRun', run);
    const fans = (this.fans = new THREE.InstancedMesh(fg, kit.fan, n * 2));
    for (let k = 0; k < n; k++) for (let b = 0; b < 2; b++) {
      const i = k * 2 + b;
      if (this.galOf(k) >= 0) {
        fans.setMatrixAt(i, ZERO);
        continue;
      }
      this.segPoint(k, (b ? 1 : -1) * 0.46 * this.W, 7.0, 0.5, _v);
      this.segMatrix(k, _m2);
      _m2.extractRotation(_m2);
      // (extractRotation keeps the basis but drops the scale)
      _m.copy(_m2).setPosition(_v);
      fans.setMatrixAt(i, _m);
    }
    fans.computeBoundingSphere();
    fans.name = 'seatube.fans';
    this.root.add(fans);
    yield;
    // lane signals every 4th joint inside the span, over each lane of both bores
    const lanes = this.r.lanes, lw = laneWOf(this.r.cls), l0 = laneStart(this.r.cls);
    const sigJ: number[] = [];
    for (let k = 1; k < n; k += 4) if (this.galOf(k) < 0 && this.galOf(k - 1) < 0) sigJ.push(k);
    const ns = Math.max(1, sigJ.length * lanes * 2);
    const ar = (this.arrows = new THREE.InstancedMesh(kit.arrow, kit.sig, ns));
    const cr = (this.crosses = new THREE.InstancedMesh(kit.cross, kit.sig, ns));
    let si = 0;
    for (const k of sigJ) for (const side of [1, -1]) for (let q = 0; q < lanes; q++) {
      const l = side * (l0 + (q + 0.5) * lw);
      // lateral l (+ right of +s travel) = local −x
      this.segPoint(k, -l, 6.9, 0.02, _v);
      this.segMatrix(k, _m2).extractRotation(_m2);
      if (side < 0) _m2.multiply(_m.makeRotationY(Math.PI));
      _m2.setPosition(_v);
      ar.setMatrixAt(si, _m2);
      cr.setMatrixAt(si, _m2);
      si++;
    }
    ar.count = cr.count = si;
    ar.computeBoundingSphere();
    cr.computeBoundingSphere();
    cr.visible = false;
    ar.name = 'seatube.signals';
    cr.name = 'seatube.signalsX';
    this.root.add(ar, cr);
    yield;
    // vent islands (merged) + towers
    const nv = t.vents.length;
    if (nv) {
      const b = new GeoB();
      const tw = (this.towers = new THREE.InstancedMesh(kit.tower, kit.mat, nv * 2));
      tw.castShadow = true;
      for (let v = 0; v < nv; v++) {
        const k = t.vents[v];
        const px = this.jx[k], pz = this.jz[k];
        const yaw = Math.atan2(this.dx[Math.min(n - 1, k)], this.dz[Math.min(n - 1, k)]);
        islandGeometry(b, px, t.surf, pz, Math.max(4, t.surf - this.jy[k] - 6), yaw);
        for (let s = 0; s < 2; s++) this.towerMatrix(v * 2 + s, _m), tw.setMatrixAt(v * 2 + s, _m);
      }
      const ig = b.geometry();
      const isl = (this.island = new THREE.Mesh(ig, kit.mat));
      isl.receiveShadow = true;
      isl.castShadow = true;
      isl.name = 'seatube.islands';
      tw.computeBoundingSphere();
      tw.name = 'seatube.towers';
      this.root.add(isl, tw);
    }
    yield;
    this.buildBoards();
    yield;
    // colliders (streamed per segment) + D01
    for (let k = 0; k < n; k++) this.segColliders(k);
    for (let v = 0; v < nv; v++) this.ventColliders(v);
    yield;
    this.registerDamage();
    this.lightsDirty = true;
    this.updateLights();
    this.ready = true;
    void ctx;
  }

  paneMatrix(p: number, out: THREE.Matrix4): THREE.Matrix4 {
    const g = p < PANES ? 0 : 1, m = p % PANES;
    return this.segMatrix(this.t.galSeg + g, out, m / PANES, 1 / PANES);
  }

  /** Vent tower i (vent v = i >> 1, side ±): standing or falling (towerFall 0..1 about its foot toward towerDir). */
  towerMatrix(i: number, out: THREE.Matrix4): THREE.Matrix4 {
    const v = i >> 1, side = i & 1 ? 1 : -1;
    const k = this.t.vents[v];
    const kk = Math.min(this.nSeg - 1, k);
    const yaw = Math.atan2(this.dx[kk], this.dz[kk]);
    const fx = Math.cos(yaw), fz = -Math.sin(yaw);
    const px = this.jx[k] + fx * side * 9, pz = this.jz[k] + fz * side * 9;
    const f = this.towerFall[i];
    out.makeRotationY(yaw);
    if (f > 0) {
      const a = this.towerDir[i];
      _v2.set(Math.cos(a), 0, Math.sin(a));
      _v.set(0, 1, 0).cross(_v2).normalize();
      _q.setFromAxisAngle(_v, f * f * 1.75);
      _m2.makeRotationFromQuaternion(_q);
      out.premultiply(_m2);
    }
    out.setPosition(px, this.t.surf + 3 - Math.max(0, f - 0.85) * 60, pz);
    return out;
  }

  private buildBoards(): void {
    const t = this.t;
    const cv = document.createElement('canvas');
    cv.width = 1024;
    cv.height = 160;
    const g = cv.getContext('2d');
    if (!g) return;
    g.fillStyle = '#123a52';
    g.fillRect(0, 0, 1024, 160);
    g.fillStyle = '#ff7a6b';
    g.fillRect(0, 140, 1024, 20);
    g.fillStyle = '#fff4e0';
    g.font = 'bold 64px sans-serif';
    g.textAlign = 'center';
    g.fillText(t.name.toUpperCase(), 512, 78);
    g.font = '40px sans-serif';
    g.fillStyle = '#9ee0c8';
    g.fillText(`🌊 ${((t.c1 - t.c0) / 1000).toFixed(1)} km · ${Math.round(t.depth)} m below the sea`, 512, 126);
    const tex = (this.boardTex = new THREE.CanvasTexture(cv));
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 4;
    const mat = (this.boardMat = new THREE.MeshBasicMaterial({ map: tex, side: THREE.DoubleSide }));
    const geo = new THREE.PlaneGeometry(2 * this.W, (2 * this.W * 160) / 1024);
    // above each land portal of the covered span (outside the art-deco facade, facing the approaching traffic)
    const r = this.r, o = this.root.position;
    for (const sp of r.spans) {
      if (sp.kind !== 2) continue;
      for (const [s, face] of [[sp.s0, -1], [sp.s1, 1]] as [number, number][]) {
        if (Math.abs(s - t.c0) > 40 && Math.abs(s - t.c1) > 40) continue;
        tubePointAt(r, s + face * 0.25, 0, _pt);
        const m = new THREE.Mesh(geo, mat);
        m.position.set(_pt.x - this.ax, _pt.y + 12.2, _pt.z - this.az);
        m.rotation.y = Math.atan2(_pt.tx, _pt.tz) + (face > 0 ? 0 : Math.PI);
        m.name = 'seatube.board';
        this.boards.push(m);
        this.root.add(m);
      }
    }
    if (!this.boards.length) geo.dispose();
    void o;
  }

  // ───────────────────────────── colliders ─────────────────────────────
  private segColliders(k: number): void {
    const ctx = this.ctx;
    const pad = SHELL.x + 4;
    const x0 = Math.min(this.jx[k], this.jx[k + 1]) + this.ax, x1 = Math.max(this.jx[k], this.jx[k + 1]) + this.ax;
    const z0 = Math.min(this.jz[k], this.jz[k + 1]) + this.az, z1 = Math.max(this.jz[k], this.jz[k + 1]) + this.az;
    const y0 = Math.min(this.jy[k], this.jy[k + 1]) - 4, y1 = Math.max(this.jy[k], this.jy[k + 1]) + SHELL.y1 + 2;
    const kk = k;
    const id = ctx.colliders.addStatic('seatube', { minX: x0 - pad, minY: y0, minZ: z0 - pad, maxX: x1 + pad, maxY: y1, maxZ: z1 + pad }, () => {
      const out: RAPIER.Collider[] = [];
      if (!this.segIn[kk]) return out;
      const w = ctx.physics.world, o = ctx.origin.offset;
      this.segMatrix(kk, _m);
      _m.decompose(_v, _q, _s);
      const L = this.len[kk], W = this.W;
      const grp = groups(G.WORLD);
      const add = (lx: number, ly: number, hx: number, hy: number, mat: 'concrete' | 'glass') => {
        // local (lx m, ly m, L/2) → anchor-relative → LOCAL scene
        this.segPoint(kk, lx, ly, 0.5, _v2);
        const c = w.createCollider(
          RAPIER.ColliderDesc.cuboid(hx, hy, L / 2 + 0.05)
            .setTranslation(_v2.x + this.ax - o.x, _v2.y, _v2.z + this.az - o.z)
            .setRotation(_q)
            .setCollisionGroups(grp),
        );
        ctx.physics.tag(c, { kind: 'building', material: mat, data: { seatube: this.t.id, seg: kk } });
        out.push(c);
      };
      const gl = this.galOf(kk) >= 0;
      add(0, (KH + SHELL.y1) / 2, W + 1.3, (SHELL.y1 - KH) / 2, gl ? 'glass' : 'concrete'); // roof
      add(W + 0.65, (6.2 + SHELL.y1) / 2, 0.65, (SHELL.y1 - 6.2) / 2, gl ? 'glass' : 'concrete');
      add(-W - 0.65, (6.2 + SHELL.y1) / 2, 0.65, (SHELL.y1 - 6.2) / 2, gl ? 'glass' : 'concrete');
      add(0, (1.0 + KH) / 2, 0.45, (KH - 1.0) / 2, 'concrete'); // centre wall above the median barrier
      void W;
      return out;
    });
    this.colIds.push(id);
  }

  private ventColliders(v: number): void {
    const ctx = this.ctx, t = this.t;
    const k = t.vents[v];
    const ax = this.jx[k] + this.ax, az = this.jz[k] + this.az;
    const id = ctx.colliders.addStatic('seatube', { minX: ax - 40, minY: this.jy[k], minZ: az - 40, maxX: ax + 40, maxY: t.surf + 50, maxZ: az + 40 }, () => {
      const out: RAPIER.Collider[] = [];
      const w = ctx.physics.world, o = ctx.origin.offset;
      const top = t.surf + 3, bot = this.jy[k] + SHELL.y1;
      const hh = Math.max(1, (top - bot) / 2);
      const c = w.createCollider(RAPIER.ColliderDesc.cylinder(hh, 26).setTranslation(ax - o.x, bot + hh, az - o.z).setCollisionGroups(groups(G.WORLD)));
      ctx.physics.tag(c, { kind: 'building', material: 'concrete', data: { seatube: t.id, vent: v } });
      out.push(c);
      for (let s = 0; s < 2; s++) {
        const i = v * 2 + s;
        if (this.towerDown[i]) continue;
        this.towerMatrix(i, _m);
        _m.decompose(_v, _q, _s);
        const tc = w.createCollider(RAPIER.ColliderDesc.cuboid(4, 21, 4).setTranslation(_v.x + this.ax - o.x, _v.y + 21, _v.z + this.az - o.z).setCollisionGroups(groups(G.WORLD)));
        ctx.physics.tag(tc, { kind: 'building', material: 'concrete', data: { seatube: t.id, tower: i } });
        out.push(tc);
      }
      return out;
    });
    this.colIds.push(id);
  }

  // ───────────────────────────── damage ─────────────────────────────
  private registerDamage(): void {
    const D = this.ctx.damage;
    if (!D) return;
    const rp = this.root.position;
    for (let p = 0; p < 2 * PANES; p++) {
      const g = p < PANES ? 0 : 1, m = p % PANES;
      const k = this.t.galSeg + g;
      this.segPoint(k, 0, 5.2, (m + 0.5) / PANES, _v).add(rp);
      const pp = p;
      const h = D.register({
        kind: 'glass', material: 'glass', center: _v, half: new THREE.Vector3(this.W + 0.5, 4.6, this.len[k] / PANES / 2 + 0.2), yaw: Math.atan2(this.dx[k], this.dz[k]),
        hp: TUBE.paneHp, noTarget: m % 4 !== 2,
        onHit: (hh) => {
          const c = 1 - Math.max(0, hh.hp) / TUBE.paneHp;
          if (c > this.crack[pp]) {
            this.crack[pp] = Math.min(0.95, c);
            this.glassDirty = true;
          }
        },
        onDestroyed: () => this.pend.push(pp),
        onRestore: () => this.restorePane(pp),
      });
      this.paneH[p] = h;
      this.handles.push(h);
    }
    for (let k = 1; k < this.nSeg; k++) {
      this.segPoint(k, 0, 4.4, 0, _v).add(rp);
      const kk = k;
      const h = D.register({
        kind: 'structure', material: 'concrete', center: _v, half: new THREE.Vector3(this.W + 1.3, 5.6, 3), yaw: Math.atan2(this.dx[k], this.dz[k]),
        hp: TUBE.jointHp, noTarget: true, resist: { bullet: 0.02, fire: 0, electric: 0, beam: 0.4, impact: 0.25, flood: 0, shake: 0.2 },
        onHit: () => {
          /* the joint groans: nothing drawn */
        },
        onDestroyed: () => this.pend.push(1000 + kk),
        onRestore: () => {
          this.jointDead[kk] = 0;
        },
      });
      this.jointH[k] = h;
      this.handles.push(h);
    }
    for (let i = 0; i < this.t.vents.length * 2; i++) {
      this.towerMatrix(i, _m);
      _v.setFromMatrixPosition(_m).add(rp);
      _v.y += 21;
      const ii = i;
      const h = D.register({
        kind: 'structure', material: 'concrete', center: _v, half: new THREE.Vector3(4.2, 21, 4.2), hp: TUBE.towerHp,
        onHit: () => {
          /* nothing drawn */
        },
        onDestroyed: (_hh, hit) => {
          this.towerDir[ii] = hit ? Math.atan2(hit.dir.z, hit.dir.x) : Math.random() * Math.PI * 2;
          this.pend.push(2000 + ii);
        },
        onRestore: () => this.restoreTower(ii),
      });
      this.towerH[i] = h;
      this.handles.push(h);
    }
  }

  /** Kill a pane now (commands / spread): through D01 so its handle is dead too. */
  killPane(p: number): void {
    const h = this.paneH[p];
    if (h && !h.dead) h.kill();
    else if (!this.paneDead[p]) this.pend.push(p);
  }
  killJoint(k: number): void {
    const h = this.jointH[k];
    if (h && !h.dead) h.kill();
    else if (!this.jointDead[k]) this.pend.push(1000 + k);
  }
  killTower(i: number): void {
    const h = this.towerH[i];
    this.towerDir[i] = Math.random() * Math.PI * 2;
    if (h && !h.dead) h.kill();
    else if (!this.towerDown[i]) this.pend.push(2000 + i);
  }

  /** Station (m) of pane p's middle. */
  paneS(p: number): number {
    const g = p < PANES ? 0 : 1, m = p % PANES;
    const k = this.t.galSeg + g;
    return this.t.joints[k] + ((this.t.joints[k + 1] - this.t.joints[k]) * (m + 0.5)) / PANES;
  }

  private onPaneDead(p: number): void {
    if (this.paneDead[p]) return;
    this.paneDead[p] = 1;
    this.crack[p] = 1;
    this.glass?.setMatrixAt(p, ZERO);
    if (this.glass) this.glass.instanceMatrix.needsUpdate = true;
    this.glassDirty = true;
    const ctx = this.ctx;
    // the shards + the sea's white column (the flood takes it from here)
    const g = p < PANES ? 0 : 1, m = p % PANES;
    const k = this.t.galSeg + g;
    for (const side of [1, -1]) {
      this.segPoint(k, side * this.W * 0.7, 6.2, (m + 0.5) / PANES, _v);
      this.toScene(_v);
      ctx.glass?.shardBurst(_v, 4, 0x9fe6dc);
      _v2.set(0, -6, 0);
      ctx.fx.splash?.({ position: _v, velocity: _v2, size: 3 });
    }
    ctx.events.emit('glassBreak', { position: _v, shattered: true });
    // cracks race on along the gallery: the neighbours crack, then may go too
    for (const dn of [-1, 1, -2, 2]) {
      const q = p + dn;
      if (q < 0 || q >= 2 * PANES || this.paneDead[q] || ((q < PANES) !== (p < PANES) && Math.abs(dn) > 1)) continue;
      this.crackT[q] = Math.max(this.crackT[q], Math.min(1, this.crack[q] + (Math.abs(dn) === 1 ? 0.75 : 0.45)));
    }
    this.ev.breach(this.paneS(p), 0, TUBE.paneArea, 'glass');
  }

  private restorePane(p: number): void {
    this.paneDead[p] = 0;
    this.crack[p] = 0;
    this.crackT[p] = 0;
    this.glass?.setMatrixAt(p, this.paneMatrix(p, _m));
    if (this.glass) this.glass.instanceMatrix.needsUpdate = true;
    this.glassDirty = true;
  }

  private onJointDead(k: number): void {
    if (this.jointDead[k]) return;
    this.jointDead[k] = 1;
    const ctx = this.ctx;
    this.segPoint(Math.min(this.nSeg - 1, k), 0, 4, 0, _v);
    if (k === this.nSeg) this.segPoint(k - 1, 0, 4, 1, _v);
    this.toScene(_v);
    ctx.damage?.debris.burst(_v, { count: 14, size: 1.6, look: 'concrete', speed: 10 });
    ctx.fx.bubbles?.(_v, 8);
    _v2.set(0, 4, 0);
    ctx.fx.splash?.({ position: _v, velocity: _v2, size: 5 });
    ctx.cameraRig.shake(0.5, 0.8);
    this.ev.breach(this.t.joints[k], 0, TUBE.jointArea, 'joint');
  }

  private onTowerDead(i: number): void {
    if (this.towerDown[i]) return;
    this.towerDown[i] = 1;
    this.towerFall[i] = 0.001;
    this.towerDirty = true;
    const ctx = this.ctx;
    this.towerMatrix(i, _m);
    _v.setFromMatrixPosition(_m);
    this.toScene(_v);
    _v.y += 6;
    ctx.damage?.debris.burst(_v, { count: 12, size: 2, look: 'concrete', speed: 12 });
    ctx.events.emit('toast', { text: `🗼 a vent tower of the ${this.t.name} folds into the sea`, ms: 2200 });
    const v = i >> 1;
    // both towers down = the shaft is open: the sea pours down into the tube
    if (this.towerDown[v * 2] && this.towerDown[v * 2 + 1]) this.ev.breach(this.t.joints[this.t.vents[v]], 0, TUBE.ventArea, 'vent');
  }

  private restoreTower(i: number): void {
    this.towerDown[i] = 0;
    this.towerFall[i] = 0;
    this.towerDirty = true;
  }

  /** After a full / near restore: every pane, joint and tower back (lights / power reset by the flood). */
  restoreAll(): void {
    for (let p = 0; p < 2 * PANES; p++) if (this.paneDead[p] || this.crack[p] > 0) this.restorePane(p);
    this.jointDead.fill(0);
    for (let i = 0; i < this.towerDown.length; i++) if (this.towerDown[i]) this.restoreTower(i);
    for (const h of this.handles) if (h.dead) h.restore();
    this.pend.length = 0;
    this.powerTarget.fill(1);
    this.fanRun.fill(1);
    this.fanDirty = true;
    this.setSignals(false);
  }

  setSignals(red: boolean): void {
    if (red === this.signalsRed) return;
    this.signalsRed = red;
    if (this.arrows) this.arrows.visible = !red;
    if (this.crosses) this.crosses.visible = red;
  }

  /** Hide / show segment k (floated away): its bore / gallery instance, lights, fans; colliders gone. */
  setSegmentIn(k: number, on: boolean): void {
    if (!!this.segIn[k] === on) return;
    this.segIn[k] = on ? 1 : 0;
    const bi = this.boreInst[k], gi = this.galInst[k];
    if (bi >= 0 && this.bore) {
      this.bore.setMatrixAt(bi, on ? this.segMatrix(k, _m) : ZERO);
      this.bore.instanceMatrix.needsUpdate = true;
    }
    if (gi >= 0 && this.gal) {
      this.gal.setMatrixAt(gi, on ? this.segMatrix(k, _m) : ZERO);
      this.gal.instanceMatrix.needsUpdate = true;
      for (let m = 0; m < PANES; m++) {
        const p = gi * PANES + m;
        this.glass?.setMatrixAt(p, on && !this.paneDead[p] ? this.paneMatrix(p, _m) : ZERO);
      }
      if (this.glass) this.glass.instanceMatrix.needsUpdate = true;
    }
    this.lights?.setMatrixAt(k, on ? this.segMatrix(k, _m) : ZERO);
    if (this.lights) this.lights.instanceMatrix.needsUpdate = true;
    if (this.fans) {
      for (let b = 0; b < 2; b++) if (!on) this.fans.setMatrixAt(k * 2 + b, ZERO);
      this.fans.instanceMatrix.needsUpdate = true;
    }
    // colliders: the streamer rebuilds the entry (its build() checks segIn)
    const id = this.colIds[k];
    if (id !== undefined) {
      this.ctx.colliders.remove(id);
      this.colIds[k] = -1;
      if (on) {
        const before = this.colIds.length;
        this.segColliders(k);
        this.colIds[k] = this.colIds.pop() ?? -1;
        void before;
      }
    }
  }

  // ───────────────────────────── per frame ─────────────────────────────
  update(dt: number, rdt: number): void {
    if (!this.ready) return;
    this.clock += rdt;
    // deferred D01 deaths
    if (this.pend.length) {
      const list = this.pend.splice(0);
      for (const c of list) {
        if (c >= 2000) this.onTowerDead(c - 2000);
        else if (c >= 1000) this.onJointDead(c - 1000);
        else this.onPaneDead(c);
      }
    }
    // crack spread (the panes beside a breach star, then go)
    for (let p = 0; p < 2 * PANES; p++) {
      if (this.paneDead[p] || this.crackT[p] <= this.crack[p]) continue;
      this.crack[p] = Math.min(this.crackT[p], this.crack[p] + dt * 1.6);
      this.glassDirty = true;
      if (this.crack[p] >= 0.999) this.killPane(p);
    }
    if (this.glassDirty && this.glass) {
      this.glassDirty = false;
      const a = this.glass.geometry.getAttribute('aCrack') as THREE.InstancedBufferAttribute;
      (a.array as Float32Array).set(this.crack);
      a.needsUpdate = true;
    }
    // towers falling
    if (this.towerDirty && this.towers) {
      let any = false;
      for (let i = 0; i < this.towerFall.length; i++) {
        if (this.towerDown[i] && this.towerFall[i] < 1.6) {
          const was = this.towerFall[i];
          this.towerFall[i] = Math.min(1.6, was + dt * 0.45);
          if (was < 1 && this.towerFall[i] >= 1) this.towerSplash(i);
          any = true;
        }
        this.towerMatrix(i, _m);
        this.towers.setMatrixAt(i, this.towerFall[i] >= 1.6 ? ZERO : _m);
      }
      this.towers.instanceMatrix.needsUpdate = true;
      this.towerDirty = any;
    }
    // section power → light colours (flicker while dying)
    for (let k = 0; k < this.nSeg; k++) {
      const tg = this.powerTarget[k];
      const p = this.power[k];
      if (p === tg) continue;
      this.power[k] = tg < p ? Math.max(tg, p - dt * 0.8) : Math.min(tg, p + dt * 1.5);
      this.lightsDirty = true;
    }
    if (this.lightsDirty) this.updateLights();
    if (this.fanDirty && this.fans) {
      this.fanDirty = false;
      const a = this.fans.geometry.getAttribute('aRun') as THREE.InstancedBufferAttribute;
      const arr = a.array as Float32Array;
      for (let k = 0; k < this.nSeg; k++) arr[k * 2] = arr[k * 2 + 1] = this.fanRun[k];
      a.needsUpdate = true;
    }
  }

  private towerSplash(i: number): void {
    this.towerMatrix(i, _m);
    const a = this.towerDir[i];
    _v.setFromMatrixPosition(_m);
    _v.x += Math.cos(a) * 28;
    _v.z += Math.sin(a) * 28;
    _v.y = this.t.surf;
    this.toScene(_v);
    _v2.set(0, 22, 0);
    this.ctx.fx.splash?.({ position: _v, velocity: _v2, size: 9 });
    this.ctx.cameraRig.shake(0.35, 0.6);
  }

  private updateLights(): void {
    const lg = this.lights;
    if (!lg?.instanceColor) return;
    this.lightsDirty = false;
    const arr = lg.instanceColor.array as Float32Array;
    for (let k = 0; k < this.nSeg; k++) {
      let p = this.power[k];
      // a dying section flickers
      if (p > 0.02 && p < 0.98) p *= 0.4 + 0.6 * ((Math.sin(this.clock * 37 + k * 5.1) > 0.2 ? 1 : 0.2));
      if (p > 0.02 && p < 0.98) this.lightsDirty = true;
      _c.setRGB(2.4 * p + 0.04, 1.7 * p + 0.04, 1.0 * p + 0.05);
      arr[k * 3] = _c.r;
      arr[k * 3 + 1] = _c.g;
      arr[k * 3 + 2] = _c.b;
    }
    lg.instanceColor.needsUpdate = true;
  }

  // ───────────────────────────── queries ─────────────────────────────
  /**
   * Project an ABSOLUTE (x, z) + y on the tube: station s, lateral l (+ right of +s), height over the road h;
   * false when outside the covered span or farther than `maxL` sideways. Out: [s, l, h, k].
   */
  project(ax: number, y: number, az: number, maxL: number, out: Float64Array): boolean {
    const px = ax - this.ax, pz = az - this.az;
    let best = Infinity;
    for (let k = 0; k < this.nSeg; k++) {
      const x0 = this.jx[k], z0 = this.jz[k];
      const ex = this.jx[k + 1] - x0, ez = this.jz[k + 1] - z0;
      const L2 = ex * ex + ez * ez;
      let u = L2 > 1e-9 ? ((px - x0) * ex + (pz - z0) * ez) / L2 : 0;
      if (u < -0.02 || u > 1.02) continue;
      u = u < 0 ? 0 : u > 1 ? 1 : u;
      const qx = x0 + ex * u - px, qz = z0 + ez * u - pz;
      const d2 = qx * qx + qz * qz;
      if (d2 >= best) continue;
      best = d2;
      const L = Math.sqrt(L2) || 1;
      // right of travel = (−ez, ex) / L
      out[0] = this.t.joints[k] + (this.t.joints[k + 1] - this.t.joints[k]) * u;
      out[1] = ((px - x0) * -ez + (pz - z0) * ex) / L;
      out[2] = y - (this.jy[k] + (this.jy[k + 1] - this.jy[k]) * u);
      out[3] = k;
    }
    return best <= maxL * maxL;
  }

  // ───────────────────────────── teardown ─────────────────────────────
  dispose(): void {
    const ctx = this.ctx;
    for (const id of this.colIds) if (id >= 0) ctx.colliders.remove(id);
    this.colIds.length = 0;
    for (const h of this.handles) h.unregister();
    this.handles.length = 0;
    this.root.removeFromParent();
    for (const m of [this.glass, this.fans]) m?.geometry.dispose();
    this.island?.geometry.dispose();
    for (const m of [this.bore, this.gal, this.glass, this.lights, this.fans, this.arrows, this.crosses, this.towers]) m?.dispose();
    if (this.boards[0]) this.boards[0].geometry.dispose();
    this.boardTex?.dispose();
    this.boardMat?.dispose();
    this.ready = false;
  }
}
