import * as THREE from 'three';
import type RAPIER from '@dimforge/rapier3d-compat';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { CONFIG } from '../../../config';
import { len2 } from '../../../core/math';
import { G, groups, RAPIER as R } from '../../../core/Physics';
import type { GameContext } from '../../../game/contracts';
import type { FleetVehicleHandle } from '../../fleet/types';
import { KIT } from '../config';
import type { Kit, Prefab, PrefabPart } from '../Kit';
import { P_BARRELX, P_COW, type Piece, type PieceGroup } from '../Pieces';
import { yawOf } from '../Statics';

const CARS = ['hatch', 'sedan', 'coupe2', 'wagon', 'taxi', 'police', 'micro', 'muscle2', 'sports', 'cabrio', 'van'];
const BARREL_LEN = 7;
const PIVOT_Y = 2.6;

interface Shot {
  kind: 'car' | 'piece';
  car: FleetVehicleHandle | null;
  piece: Piece | null;
  t: number;
}

interface Gun {
  pf: Prefab;
  root: THREE.Group;
  barrel: THREE.Mesh;
  body: RAPIER.RigidBody | null;
  ammoGroup: PieceGroup;
  shots: Shot[];
  timer: number;
  recoil: number;
  fired: number;
  frozen: boolean;
  alive: boolean;
  /** LOCAL target point (ground). */
  target: THREE.Vector3;
}

const _v = new THREE.Vector3();
const _d = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _up = new THREE.Vector3(0, 1, 0);
const _cam = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _corner = new THREE.Vector3();
const _bb = new THREE.Box3();

export function painted(g: THREE.BufferGeometry, hex: number): THREE.BufferGeometry {
  const ng = g.index ? g.toNonIndexed() : g;
  if (ng !== g) g.dispose();
  const c = new THREE.Color(hex);
  const n = ng.getAttribute('position').count;
  const a = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    a[i * 3] = c.r;
    a[i * 3 + 1] = c.g;
    a[i * 3 + 2] = c.b;
  }
  ng.setAttribute('color', new THREE.BufferAttribute(a, 3));
  ng.deleteAttribute('uv');
  return ng;
}

/** Carriage (turntable, cheeks, two wheels) and the barrel (along +Z from the trunnion, muzzle ring), metres. */
function cannonGeometries(): { base: THREE.BufferGeometry; barrel: THREE.BufferGeometry } {
  const parts: THREE.BufferGeometry[] = [];
  const turn = new THREE.CylinderGeometry(2.2, 2.5, 0.7, 20);
  turn.translate(0, 0.35, 0);
  parts.push(painted(turn, 0x3a3f4e));
  for (const sx of [-1, 1]) {
    const cheek = new THREE.BoxGeometry(0.45, 2.2, 3.2);
    cheek.translate(sx * 1.15, 1.6, 0);
    parts.push(painted(cheek, 0xff7a6b));
    const wheel = new THREE.CylinderGeometry(1.25, 1.25, 0.4, 18);
    wheel.rotateZ(Math.PI / 2);
    wheel.translate(sx * 1.7, 1.25, -0.4);
    parts.push(painted(wheel, 0x2a2622));
    const hub = new THREE.CylinderGeometry(0.4, 0.4, 0.46, 10);
    hub.rotateZ(Math.PI / 2);
    hub.translate(sx * 1.72, 1.25, -0.4);
    parts.push(painted(hub, 0xffd23a));
  }
  const base = mergeGeometries(parts, false)!;
  for (const p of parts) p.dispose();
  base.computeVertexNormals();
  base.computeBoundingBox();
  const bp: THREE.BufferGeometry[] = [];
  const tube = new THREE.CylinderGeometry(0.62, 0.85, BARREL_LEN, 20, 1, true);
  tube.rotateX(Math.PI / 2);
  tube.translate(0, 0, BARREL_LEN / 2 - 1.2);
  bp.push(painted(tube, 0x4a4d57));
  const breech = new THREE.SphereGeometry(0.95, 16, 10);
  breech.translate(0, 0, -1.2);
  bp.push(painted(breech, 0x4a4d57));
  for (const z of [0.4, 2.6, BARREL_LEN - 1.4]) {
    const ring = new THREE.TorusGeometry(0.8, 0.12, 8, 20);
    ring.translate(0, 0, z);
    bp.push(painted(ring, 0xffd23a));
  }
  const muzzle = new THREE.TorusGeometry(0.7, 0.22, 10, 22);
  muzzle.translate(0, 0, BARREL_LEN - 1.2);
  bp.push(painted(muzzle, 0xffb38a));
  const barrel = mergeGeometries(bp, false)!;
  for (const p of bp) p.dispose();
  barrel.computeVertexNormals();
  barrel.computeBoundingBox();
  return { base, barrel };
}

/**
 * G08 · `kit.cannon`: a carriage cannon that fires cars (V01, CCD, no air drag), explosive barrels (they go off on
 * landing), cows (moo) or people (C03 ragdolls) at its target point (`range` m along its heading), 1–60 a minute. The
 * launch speed for a fixed 35° elevation is solved with the height difference (v² = g R² / (2 cos²θ (R tanθ − Δy))),
 * capped at 120 m/s; muzzle blast (F01 visual) + thump + recoil + camera shake within 100 m. ≤ 24 shots alive per
 * cannon: the oldest is recycled; fired things fade after 30 s.
 */
export class Cannons {
  private guns: Gun[] = [];
  private geos: { base: THREE.BufferGeometry; barrel: THREE.BufferGeometry } | null = null;

  constructor(private readonly kit: Kit) {}

  private get ctx(): GameContext {
    return this.kit.ctx;
  }

  make(pf: Prefab): PrefabPart | null {
    const { ctx } = this;
    this.geos ??= cannonGeometries();
    const mat = this.kit.looks.staticMat;
    const root = new THREE.Group();
    root.name = 'kit.cannon';
    root.userData.owner = 'contraptions';
    const base = new THREE.Mesh(this.geos.base, mat);
    const barrel = new THREE.Mesh(this.geos.barrel, mat);
    base.castShadow = barrel.castShadow = !!ctx.quality.current.shadows;
    base.receiveShadow = barrel.receiveShadow = true;
    barrel.position.set(0, PIVOT_Y, 0);
    root.add(base, barrel);
    ctx.engine.scene.add(root);
    const gun: Gun = {
      pf, root, barrel, body: null, ammoGroup: this.kit.piecesSys.newGroup(pf.p, new THREE.Quaternion()), shots: [], timer: 1.2, recoil: 0, fired: 0,
      frozen: pf.frozen, alive: true, target: new THREE.Vector3(),
    };
    gun.ammoGroup.frozen = false;
    this.place(gun);
    this.guns.push(gun);
    return {
      alive: () => gun.alive,
      setFrozen: (on: boolean) => {
        gun.frozen = on;
        gun.timer = 1.2;
      },
      setPose: (p: THREE.Vector3, q: THREE.Quaternion) => {
        gun.pf.p.copy(p);
        gun.pf.q.copy(q);
        this.place(gun);
      },
      bounds: (toFrame: THREE.Matrix4, out: THREE.Box3) => this.bounds(gun, toFrame, out),
      position: (out: THREE.Vector3) => out.copy(gun.root.position),
      update: (dt: number, real: number) => this.step(gun, dt, real),
      shift: (d: THREE.Vector3) => {
        gun.target.x -= d.x;
        gun.target.z -= d.z;
      },
      remove: () => this.remove(gun),
      stats: () => ({ fired: gun.fired, flying: gun.shots.length, ammo: String(gun.pf.params.ammo ?? 'car'), range: Math.round(this.range(gun)) }),
    };
  }

  private range(g: Gun): number {
    return Math.max(10, ((g.pf.params.range as number) ?? 120) * Math.max(0.3, g.pf.scale));
  }

  /** Root + fixed carriage body at the prefab's point, aimed along its heading; the target on the ground there. */
  private place(g: Gun): void {
    const { ctx } = this;
    const p = g.pf.p;
    const yaw = yawOf(g.pf.q);
    const s = Math.max(0.3, Math.min(4, g.pf.scale));
    g.root.position.set(p.x, p.y, p.z);
    g.root.quaternion.setFromAxisAngle(_up, yaw);
    g.root.scale.setScalar(s);
    g.root.updateMatrixWorld(true);
    g.barrel.rotation.set((-KIT.cannon.elevationDeg * Math.PI) / 180, 0, 0);
    const R0 = this.range(g);
    const tx = p.x + Math.sin(yaw) * R0;
    const tz = p.z + Math.cos(yaw) * R0;
    g.target.set(tx, this.kit.surfaceY(tx, tz, p.y), tz);
    if (g.body) ctx.physics.removeBody(g.body);
    g.body = null;
    try {
      const body = ctx.physics.world.createRigidBody(R.RigidBodyDesc.fixed().setTranslation(p.x, p.y, p.z).setRotation({ x: g.root.quaternion.x, y: g.root.quaternion.y, z: g.root.quaternion.z, w: g.root.quaternion.w }));
      const c = ctx.physics.world.createCollider(R.ColliderDesc.cuboid(1.9 * s, 1.4 * s, 1.9 * s).setTranslation(0, 1.4 * s, 0).setCollisionGroups(groups(G.WORLD, G.ALL)), body);
      ctx.physics.tag(c, { kind: 'staticProp', material: 'metal', data: 'kit.cannon' });
      g.body = body;
    } catch {
      /* physics not ready */
    }
  }

  private step(g: Gun, dt: number, real: number): void {
    if (!g.alive) return;
    // recoil spring (real time so it reads in slow motion too: it is a camera moment)
    if (g.recoil > 0) {
      g.recoil = Math.max(0, g.recoil - real * 2.2);
      const k = g.recoil;
      g.barrel.position.set(0, PIVOT_Y, -0.9 * k * k);
    }
    // fired things fade
    for (let i = g.shots.length - 1; i >= 0; i--) {
      const s = g.shots[i];
      s.t -= real;
      const alive = s.kind === 'car' ? !!s.car?.alive : !!s.piece && !s.piece.dead;
      if (s.t <= 0 || !alive) {
        this.drop(s);
        g.shots.splice(i, 1);
      }
    }
    if (g.frozen) return;
    g.timer -= dt;
    if (g.timer > 0) return;
    const rate = Math.max(1, Math.min(60, (g.pf.params.rate as number) ?? 20));
    g.timer += 60 / rate;
    if (g.timer < 0) g.timer = 60 / rate;
    this.fire(g);
  }

  private fire(g: Gun): void {
    const { ctx } = this;
    const s = Math.max(0.3, Math.min(4, g.pf.scale));
    const th = (KIT.cannon.elevationDeg * Math.PI) / 180;
    const yaw = yawOf(g.pf.q);
    const fx = Math.sin(yaw);
    const fz = Math.cos(yaw);
    // muzzle (LOCAL): trunnion + barrel axis × (length − breech)
    const reach = (BARREL_LEN - 1.2 + 0.6) * s;
    const mx = g.root.position.x + fx * Math.cos(th) * reach;
    const my = g.root.position.y + PIVOT_Y * s + Math.sin(th) * reach;
    const mz = g.root.position.z + fz * Math.cos(th) * reach;
    const T = g.target;
    const Rh = Math.max(1, len2(T.x - mx, T.z - mz));
    const dy = T.y - my;
    const gAcc = Math.max(0.5, -CONFIG.physics.gravity);
    const denom = 2 * Math.cos(th) * Math.cos(th) * (Rh * Math.tan(th) - dy);
    let v = denom > 0 ? Math.sqrt((gAcc * Rh * Rh) / denom) : KIT.cannon.maxSpeed;
    v = Math.min(KIT.cannon.maxSpeed, v);
    const hx = (T.x - mx) / Rh;
    const hz = (T.z - mz) / Rh;
    _d.set(hx * Math.cos(th) * v, Math.sin(th) * v, hz * Math.cos(th) * v);
    _v.set(mx, my, mz);
    const ammo = String(g.pf.params.ammo ?? 'car');
    // the pool: ≤ 24 alive, the oldest recycled
    while (g.shots.length >= KIT.cannon.pool) this.drop(g.shots.shift()!);
    const life = KIT.cannon.wreckS;
    const aimYaw = Math.atan2(hx, hz);
    if (ammo === 'person') {
      const id = ctx.ragdolls?.launch({
        from: { x: mx, y: my - 0.9, z: mz, yaw: aimYaw }, velocity: { x: _d.x, y: _d.y, z: _d.z },
        spin: { x: (Math.random() - 0.5) * 3, y: (Math.random() - 0.5) * 2, z: (Math.random() - 0.5) * 3 }, source: 'other', conscious: true,
      }) ?? -1;
      if (id < 0) return; // no C03 rows: nothing to fire
    } else if (ammo === 'cow' || ammo === 'barrel') {
      _e.set(-th, aimYaw, 0, 'YXZ');
      _q.setFromEuler(_e);
      const p = this.kit.piecesSys.fire(
        g.ammoGroup,
        ammo === 'cow'
          ? { kind: P_COW, ox: 0, oy: 0, oz: 0, yaw: 0, sx: 1, sy: 1, sz: 1, mass: 650, color: 0xffffff }
          : { kind: P_BARRELX, ox: 0, oy: 0, oz: 0, yaw: 0, sx: KIT.barrel.radius, sy: KIT.barrel.height, sz: KIT.barrel.radius, mass: KIT.barrel.mass, color: 0xffffff },
        _v, _q, _d, life,
      );
      if (!p) return;
      g.shots.push({ kind: 'piece', car: null, piece: p, t: life });
      if (ammo === 'cow') this.kit.sound.moo(_v);
    } else {
      const fleet = ctx.fleet;
      if (!fleet) return;
      let id = CARS[Math.floor(Math.random() * CARS.length)];
      if (!fleet.def(id)) id = 'random';
      const h = fleet.spawn(id, { position: _v.clone(), yaw: aimYaw }, { velocity: _d.clone(), ai: 'none' });
      if (!h) return;
      const b = h.body;
      if (b) {
        b.setLinearDamping(0);
        b.enableCcd(true);
        _e.set(-th, aimYaw, 0, 'YXZ');
        _q.setFromEuler(_e);
        b.setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }, true);
        b.setLinvel({ x: _d.x, y: _d.y, z: _d.z }, true);
        b.setAngvel({ x: (Math.random() - 0.5) * 1.2, y: (Math.random() - 0.5) * 0.8, z: (Math.random() - 0.5) * 1.6 }, true);
      }
      g.shots.push({ kind: 'car', car: h, piece: null, t: life });
    }
    g.fired++;
    g.recoil = 1;
    // muzzle blast: a visual F01 blast (no damage), thump, shake within 100 m
    try {
      if (ctx.fx.blast) ctx.fx.blast({ position: _v, tier: 'small', fireball: 2.2 * s, damage: false, legacy: false, chunks: false, fires: false, shock: false, camera: false, sound: false, source: 'kit.cannon' });
      else ctx.fx.explosionEx?.({ position: _v, radius: 2.2 * s, kind: 'secondary', nearSurface: null });
      ctx.fx.smoke(_v, 1.4);
    } catch {
      /* fx */
    }
    this.kit.sound.thump(_v);
    ctx.engine.camera.getWorldPosition(_cam);
    const dist = _cam.distanceTo(_v);
    const range = KIT.cannon.shakeRange;
    if (dist < range) ctx.cameraRig.shake(0.35 * (1 - dist / range), 0.35);
    ctx.events.emit('contraptions.fired', { position: _v, ammo });
  }

  private drop(s: Shot): void {
    if (s.kind === 'car') {
      const h = s.car;
      if (h?.alive) {
        try {
          this.ctx.fx.dust(h.position, 0.9, '#d8cbb6');
          h.despawn();
        } catch {
          /* fleet gone */
        }
      }
    } else if (s.piece && !s.piece.dead) this.kit.piecesSys.remove(s.piece);
    s.car = null;
    s.piece = null;
  }

  private bounds(g: Gun, toFrame: THREE.Matrix4, out: THREE.Box3): void {
    g.root.updateMatrixWorld(true);
    for (const mesh of [g.root.children[0] as THREE.Mesh, g.barrel]) {
      const bb = mesh.geometry.boundingBox;
      if (!bb) continue;
      _bb.copy(bb);
      _m.multiplyMatrices(toFrame, mesh.matrixWorld);
      for (let i = 0; i < 8; i++) out.expandByPoint(_corner.set(i & 1 ? _bb.max.x : _bb.min.x, i & 2 ? _bb.max.y : _bb.min.y, i & 4 ? _bb.max.z : _bb.min.z).applyMatrix4(_m));
    }
  }

  private remove(g: Gun): void {
    if (!g.alive) return;
    g.alive = false;
    for (const s of g.shots) this.drop(s);
    g.shots.length = 0;
    this.kit.piecesSys.removeGroup(g.ammoGroup);
    if (g.body) this.ctx.physics.removeBody(g.body);
    g.body = null;
    g.root.removeFromParent();
    const i = this.guns.indexOf(g);
    if (i >= 0) this.guns.splice(i, 1);
  }

  dispose(): void {
    for (const g of [...this.guns]) this.remove(g);
    this.geos?.base.dispose();
    this.geos?.barrel.dispose();
    this.geos = null;
  }
}
