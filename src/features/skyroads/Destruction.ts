import type RAPIER_T from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { G, groups, RAPIER } from '../../core/Physics';
import { sharedStandard } from '../../core/materials';
import type { GameContext } from '../../game/contracts';
import { SR } from './config';
import { buildChunk, deckMaterial, glowMaterial, rightAt } from './Mesh';
import { SEG_BROKEN, SEG_HINGED, SEG_OK, type Pylon, type Road } from './Road';

/**
 * T2-N15 · Breaking sky roads. A broken 40 m segment loses its collider + destructible, is cut out of its chunk mesh
 * and spawns 3 deck slabs + 2 rail bars as physics debris (Z05 `track` with `bury`: they become graveyard rubble when
 * they settle far away). Its two neighbours HINGE: each becomes a kinematic body (its own trimesh) + its own mesh,
 * rotating about its far joint down to `hingeDeg` over `hingeS` (cars slide off the break); a hinge carrying a car for
 * `hingeLoadS` breaks too. A destroyed pylon hinges the two segments either side of the joint it carried (a V sag).
 */

interface Piece {
  body: RAPIER_T.RigidBody;
  mesh: THREE.Mesh;
}

interface Hinge {
  road: Road;
  k: number;
  body: RAPIER_T.RigidBody;
  mesh: THREE.Group;
  axis: THREE.Vector3;
  sign: number;
  t: number;
  load: number;
  /** Segment middle relative to the pivot (for the load test). */
  mid: THREE.Vector3;
  /** ABSOLUTE pivot. */
  pv: THREE.Vector3;
}

interface PendingBreak {
  road: Road;
  k: number;
  at: THREE.Vector3;
  imp: number;
}

const _v = new THREE.Vector3();
const _d = new THREE.Vector3();
const _R = new THREE.Vector3();
const _U = new THREE.Vector3();
const _T = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _rv = { x: 0, y: 0, z: 0 } as RAPIER_T.Vector;
const _rq = { x: 0, y: 0, z: 0, w: 1 } as RAPIER_T.Rotation;

export class Breaker {
  readonly pieces: Piece[] = [];
  readonly hinges: Hinge[] = [];
  private pending: PendingBreak[] = [];
  private slabGeo: THREE.BoxGeometry | null = null;
  private railGeo: THREE.BoxGeometry | null = null;
  private pylonGeo: THREE.CylinderGeometry | null = null;
  totalBreaks = 0;
  /** Called on the first break of a road (cinematic beat) and on every break (sound). */
  onBreak: ((road: Road, at: THREE.Vector3, first: boolean) => void) | null = null;
  onHinge: ((road: Road, at: THREE.Vector3) => void) | null = null;

  constructor(private readonly ctx: GameContext, private readonly isLoaded: (at: THREE.Vector3, r: number) => boolean) {}

  /** Queue a break (safe from inside D01 callbacks). `at` LOCAL (copied). */
  queue(road: Road, k: number, at: THREE.Vector3, imp: number): void {
    if (k < 0 || k >= road.committed || road.segState[k] === SEG_BROKEN) return;
    if (this.pending.some((p) => p.road === road && p.k === k)) return;
    this.pending.push({ road, k, at: at.clone(), imp });
  }

  /** Per frame (game dt): pending breaks, hinge visuals, hinge loads. */
  update(dt: number): void {
    if (this.pending.length) {
      const list = this.pending;
      this.pending = [];
      for (const p of list) this.breakNow(p.road, p.k, p.at, p.imp);
    }
    for (let i = this.hinges.length - 1; i >= 0; i--) {
      const h = this.hinges[i];
      if (!h.body.isValid()) continue;
      const t = h.body.translation(_rv);
      const r = h.body.rotation(_rq);
      h.mesh.position.set(t.x, t.y, t.z);
      h.mesh.quaternion.set(r.x, r.y, r.z, r.w);
      _v.copy(h.mid).applyQuaternion(h.mesh.quaternion).add(h.mesh.position);
      if (h.t > SR.hingeS * 0.5 && this.isLoaded(_v, SR.width + 10)) {
        h.load += dt;
        if (h.load > SR.hingeLoadS) this.queue(h.road, h.k, _v, SR.breakImpulse * 0.4);
      }
    }
  }

  /** Fixed step: hinge rotations. */
  fixedUpdate(dt: number): void {
    for (const h of this.hinges) {
      if (!h.body.isValid()) continue;
      h.t += dt;
      const u = Math.min(1, h.t / SR.hingeS);
      // ease-in drop with a little bounce at the stop
      const e = u < 1 ? u * u * (3 - 2 * u) : 1;
      const th = h.sign * ((SR.hingeDeg * Math.PI) / 180) * e;
      _q.setFromAxisAngle(h.axis, th);
      h.body.setNextKinematicRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w });
    }
  }

  private breakNow(road: Road, k: number, at: THREE.Vector3, imp: number): void {
    if (!road.path || k >= road.committed || road.segState[k] === SEG_BROKEN) return;
    const ctx = this.ctx;
    const wasHinged = road.segState[k] === SEG_HINGED;
    let hingeQ: THREE.Quaternion | null = null;
    let hingeP: THREE.Vector3 | null = null;
    let hingePv: THREE.Vector3 | null = null;
    if (wasHinged) {
      const hi = this.hinges.findIndex((h) => h.road === road && h.k === k);
      if (hi >= 0) {
        const h = this.hinges[hi];
        hingeQ = h.mesh.quaternion.clone();
        hingeP = h.mesh.position.clone();
        hingePv = h.pv.clone();
        this.dropHinge(hi);
      }
    }
    road.segState[k] = SEG_BROKEN;
    road.dropSeg(k);
    road.dirtySeg(k);
    this.totalBreaks++;
    const first = road.breaks === 0;
    road.breaks++;
    // pieces along the segment
    const [a, b] = road.segRange(k);
    const path = road.path;
    const o = ctx.origin.offset;
    const n = 3;
    for (let j = 0; j < n; j++) {
      const i = Math.round(a + ((j + 0.5) * (b - a)) / n);
      this.frame(road, i);
      const k3 = i * 3;
      _v.set(path.p[k3] - o.x - _U.x * SR.deck * 0.5, path.p[k3 + 1] - _U.y * SR.deck * 0.5, path.p[k3 + 2] - o.z - _U.z * SR.deck * 0.5);
      if (hingeQ && hingeP && hingePv) {
        // the segment was hanging: pieces start from where it hung
        _v.set(_v.x + o.x - hingePv.x, _v.y - hingePv.y, _v.z + o.z - hingePv.z).applyQuaternion(hingeQ).add(hingeP);
        _R.applyQuaternion(hingeQ);
        _U.applyQuaternion(hingeQ);
        _T.applyQuaternion(hingeQ);
      }
      const len = ((b - a) * SR.step) / n;
      this.spawnPiece('slab', _v, len, at, imp);
      if (j !== 1) {
        for (const side of [-1, 1]) {
          const r = side * (SR.width / 2 + 0.2);
          _d.set(_v.x + _R.x * r + _U.x * (SR.rail * 0.5 + SR.deck * 0.5), _v.y + _R.y * r + _U.y * (SR.rail * 0.5 + SR.deck * 0.5), _v.z + _R.z * r + _U.z * (SR.rail * 0.5 + SR.deck * 0.5));
          if (j === 0 && side === 1) continue; // 2 rail bars per break
          if (j === 2 && side === -1) continue;
          this.spawnPiece('rail', _d, len * 1.4, at, imp);
        }
      }
    }
    // dust + sparks at the cut
    const mid = Math.floor((a + b) / 2) * 3;
    _v.set(path.p[mid] - o.x, path.p[mid + 1], path.p[mid + 2] - o.z);
    ctx.fx.dust(_v, 2.2, 0xd9d2c5);
    _d.set(0, 1, 0);
    ctx.fx.sparks(_v, _d, 1.2);
    ctx.fx.debrisBurst?.({ position: _v, velocity: _d.set(0, 4, 0), count: 18, size: 0.6, kind: 'metal' });
    // neighbours hinge about their far joints
    if (k > 0 && road.segState[k - 1] === SEG_OK) this.hinge(road, k - 1, true);
    if (k + 1 < road.committed && road.segState[k + 1] === SEG_OK) this.hinge(road, k + 1, false);
    this.onBreak?.(road, _v, first);
  }

  /** Segment k swings about its start (pivotAtStart) or end joint; the other end drops. */
  hinge(road: Road, k: number, pivotAtStart: boolean): void {
    const ctx = this.ctx;
    const world = ctx.physics.world;
    if (!world || road.segState[k] !== SEG_OK) return;
    const [a, b] = road.segRange(k);
    const path = road.path;
    const pi = pivotAtStart ? a : b;
    const fi = pivotAtStart ? b : a;
    const px = path.p[pi * 3], py = path.p[pi * 3 + 1], pz = path.p[pi * 3 + 2];
    const tm = road.segTrimesh(k, px, py, pz);
    road.segState[k] = SEG_HINGED;
    road.dropSeg(k);
    road.dirtySeg(k);
    if (!tm) return;
    const o = ctx.origin.offset;
    const body = world.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(px - o.x, py, pz - o.z));
    const desc = RAPIER.ColliderDesc.trimesh(tm.verts, tm.idx);
    if (desc) {
      desc.setFriction(0.6).setCollisionGroups(groups(G.WORLD, G.ALL));
      const c = world.createCollider(desc, body);
      ctx.physics.tag(c, { kind: 'road', material: 'asphalt', id: road.id * 1000 + k, data: 'skyroads' });
    }
    // its own mesh (deck + glow), relative to the pivot
    const st = road.segState;
    const segT = new Float32Array(road.segN + 1);
    const built = buildChunk(path, a, b, px, py, pz, { width: SR.width, deck: SR.deck, rail: SR.rail, segSamples: SR.segSamples, glow: !ctx.quality.isMobile }, segT, (s) => s !== k || st[k] === SEG_BROKEN);
    const g = new THREE.Group();
    g.name = `skyroad#${road.id}.hinge${k}`;
    g.userData.owner = 'skyroads';
    g.userData.noOriginShift = true; // follows the kinematic body (already shifted by core)
    if (built.deck) {
      const m = new THREE.Mesh(built.deck, deckMaterial(ctx));
      m.castShadow = true;
      m.receiveShadow = true;
      g.add(m);
    }
    if (built.glow) g.add(new THREE.Mesh(built.glow, glowMaterial()));
    g.position.set(px - o.x, py, pz - o.z);
    ctx.engine.scene.add(g);
    // axis = the deck's right at the pivot; sign so the free end goes DOWN
    const axis = rightAt(path, pi, new THREE.Vector3()).normalize();
    _d.set(path.p[fi * 3] - px, path.p[fi * 3 + 1] - py, path.p[fi * 3 + 2] - pz);
    _v.crossVectors(axis, _d); // direction the free end moves for a + rotation
    const sign = _v.y <= 0 ? 1 : -1;
    const mi = Math.floor((a + b) / 2) * 3;
    const mid = new THREE.Vector3(path.p[mi] - px, path.p[mi + 1] - py, path.p[mi + 2] - pz);
    this.hinges.push({ road, k, body, mesh: g, axis, sign, t: 0, load: 0, mid, pv: new THREE.Vector3(px, py, pz) });
    _v.set(px - o.x, py, pz - o.z);
    this.onHinge?.(road, _v);
  }

  /** A pylon died: hinge the two segments meeting at the joint nearest to it. */
  pylonDown(road: Road, pl: Pylon, at: THREE.Vector3): void {
    road.killPylon(pl, true);
    const S = SR.segSamples;
    const jb = Math.round(pl.i / S);
    if (jb - 1 >= 0 && jb - 1 < road.committed && road.segState[jb - 1] === SEG_OK) this.hinge(road, jb - 1, true);
    if (jb < road.committed && road.segState[jb] === SEG_OK) this.hinge(road, jb, false);
    // the column falls as two pieces
    const o = this.ctx.origin.offset;
    for (let j = 0; j < 2; j++) {
      _v.set(pl.x - o.x, pl.y + pl.h * (0.25 + 0.5 * j), pl.z - o.z);
      this.spawnPiece('pylon', _v, Math.min(60, pl.h / 2), at, SR.breakImpulse, pl.h / 2);
    }
    this.ctx.fx.dust(_v.set(pl.x - o.x, pl.y + 2, pl.z - o.z), 3, 0xd9d2c5);
  }

  private frame(road: Road, i: number): void {
    const path = road.path;
    const k = i * 3;
    _U.set(path.u[k], path.u[k + 1], path.u[k + 2]);
    rightAt(path, i, _R);
    _T.set(path.t[k], path.t[k + 1], path.t[k + 2]);
  }

  private spawnPiece(kind: 'slab' | 'rail' | 'pylon', at: THREE.Vector3, len: number, blast: THREE.Vector3, imp: number, pylonLen = 0): void {
    const ctx = this.ctx;
    const world = ctx.physics.world;
    if (!world) return;
    while (this.pieces.length >= SR.maxPieces) this.removePiece(0, true);
    let hx: number, hy: number, hz: number;
    let geo: THREE.BufferGeometry;
    let mat: THREE.Material;
    if (kind === 'slab') {
      hx = SR.width / 2;
      hy = SR.deck / 2;
      hz = len / 2;
      geo = this.slabGeo ??= new THREE.BoxGeometry(1, 1, 1);
      mat = sharedStandard({ color: 0x4a4d57, roughness: 0.55, metalness: 0.1 });
    } else if (kind === 'rail') {
      hx = 0.2;
      hy = SR.rail / 2;
      hz = len / 2;
      geo = this.railGeo ??= new THREE.BoxGeometry(1, 1, 1);
      mat = sharedStandard({ color: 0xff9a86, roughness: 0.5, metalness: 0.1 });
    } else {
      hx = SR.pylonRadius;
      hy = pylonLen / 2;
      hz = SR.pylonRadius;
      geo = this.pylonGeo ??= new THREE.CylinderGeometry(0.5, 0.5, 1, 10);
      mat = sharedStandard({ color: 0xe8dcc8, roughness: 0.8, metalness: 0 });
    }
    // orientation: (R, U, T) for deck parts, upright for a pylon
    if (kind === 'pylon') _q.identity();
    else {
      _m.makeBasis(_R, _U, _T);
      _q.setFromRotationMatrix(_m);
    }
    const mass = Math.max(200, hx * hy * hz * 8 * (kind === 'slab' ? 900 : 1200));
    _d.copy(at).sub(blast);
    const dist = Math.max(1, _d.length());
    _d.multiplyScalar(1 / dist);
    const kick = Math.min(28, (imp / mass) * 400 + 3) / Math.max(1, dist / 25);
    const body = world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(at.x, at.y, at.z)
        .setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w })
        .setLinvel(_d.x * kick, _d.y * kick - 2, _d.z * kick)
        .setAngvel({ x: (Math.random() - 0.5) * 1.6, y: (Math.random() - 0.5) * 0.8, z: (Math.random() - 0.5) * 1.6 })
        .setCcdEnabled(true),
    );
    const cd = kind === 'pylon' ? RAPIER.ColliderDesc.cylinder(hy, hx) : RAPIER.ColliderDesc.cuboid(hx, hy, hz);
    cd.setMass(mass).setFriction(0.8).setCollisionGroups(groups(G.DEBRIS, G.ALL));
    const col = world.createCollider(cd, body);
    ctx.physics.tag(col, { kind: 'debris', material: kind === 'rail' ? 'metal' : 'concrete' });
    const mesh = new THREE.Mesh(geo, mat);
    if (kind === 'pylon') mesh.scale.set(hx * 2, hy * 2, hz * 2);
    else mesh.scale.set(hx * 2, hy * 2, hz * 2);
    mesh.position.copy(at);
    mesh.quaternion.copy(_q);
    mesh.castShadow = true;
    mesh.name = `skyroads.piece.${kind}`;
    mesh.userData.owner = 'skyroads';
    mesh.userData.noOriginShift = true; // follows its body
    ctx.engine.scene.add(mesh);
    const piece: Piece = { body, mesh };
    this.pieces.push(piece);
    ctx.physicsBudget?.track(body, {
      owner: 'skyroads',
      priority: 1,
      mesh,
      bury: true,
      onRemove: () => {
        const i = this.pieces.indexOf(piece);
        if (i >= 0) this.pieces.splice(i, 1);
        mesh.removeFromParent();
      },
    });
  }

  /** Per frame: pieces follow their bodies. */
  syncPieces(): void {
    for (const p of this.pieces) {
      if (!p.body.isValid()) continue;
      const t = p.body.translation(_rv);
      const r = p.body.rotation(_rq);
      p.mesh.position.set(t.x, t.y, t.z);
      p.mesh.quaternion.set(r.x, r.y, r.z, r.w);
    }
  }

  private removePiece(i: number, removeBody: boolean): void {
    const p = this.pieces[i];
    this.pieces.splice(i, 1);
    p.mesh.removeFromParent();
    if (removeBody && p.body.isValid()) {
      this.ctx.physicsBudget?.untrack(p.body);
      this.ctx.physics.removeBody(p.body);
    }
  }

  private dropHinge(i: number): void {
    const h = this.hinges[i];
    this.hinges.splice(i, 1);
    if (h.body.isValid()) this.ctx.physics.removeBody(h.body);
    h.mesh.traverse((o) => {
      if ((o as THREE.Mesh).isMesh) (o as THREE.Mesh).geometry.dispose();
    });
    h.mesh.removeFromParent();
  }

  /** Cleanup: broken pieces go (roads stay). */
  clearPieces(): void {
    while (this.pieces.length) this.removePiece(this.pieces.length - 1, true);
  }

  /** A road is removed: its hinges + pending breaks go (pieces stay as debris). */
  forgetRoad(road: Road): void {
    for (let i = this.hinges.length - 1; i >= 0; i--) if (this.hinges[i].road === road) this.dropHinge(i);
    this.pending = this.pending.filter((p) => p.road !== road);
  }

  dispose(): void {
    this.clearPieces();
    while (this.hinges.length) this.dropHinge(this.hinges.length - 1);
    this.pending.length = 0;
    this.slabGeo?.dispose();
    this.railGeo?.dispose();
    this.pylonGeo?.dispose();
  }
}
