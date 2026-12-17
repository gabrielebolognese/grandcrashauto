import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { GameContext } from '../../game/contracts';
import { G, RAPIER, groups } from '../../core/Physics';
import { libMaterial } from '../../core/materials';
import type { DamageHit, DestructibleHandle } from '../damage/types';
import { FW } from './config';

/** Mortar tube tops in the barge frame (x, y, z), filled by build(): shells leave from one of them. */
const TUBES: number[] = [];

function paint(g: THREE.BufferGeometry, color: number): THREE.BufferGeometry {
  const c = new THREE.Color(color);
  const n = g.getAttribute('position').count;
  const a = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    a[i * 3] = c.r;
    a[i * 3 + 1] = c.g;
    a[i * 3 + 2] = c.b;
  }
  g.setAttribute('color', new THREE.BufferAttribute(a, 3));
  g.deleteAttribute('uv');
  return g;
}

function box(w: number, h: number, d: number, x: number, y: number, z: number, color: number, rx = 0): THREE.BufferGeometry {
  const g = new THREE.BoxGeometry(w, h, d);
  if (rx) g.rotateX(rx);
  g.translate(x, y, z);
  return paint(g, color);
}

/** The barge: 30 × 12 m steel deck barge, 6 mortar racks (72 tubes), a firing hut, the shell magazine (~1.5k tris). */
function buildGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  TUBES.length = 0;
  // hull: a box with raked bow / stern
  parts.push(box(12, 2.4, 26, 0, 0.6, 0, 0x3a3f4a));
  parts.push(box(12, 1.6, 3.4, 0, 1.0, 13.9, 0x3a3f4a, -0.5));
  parts.push(box(12, 1.6, 3.4, 0, 1.0, -13.9, 0x3a3f4a, 0.5));
  // deck plate + orange bumper rails
  parts.push(box(11.6, 0.15, 28.6, 0, 1.85, 0, 0x6b6f78));
  parts.push(box(0.3, 0.35, 28.6, 5.85, 2.05, 0, 0xff7a3d));
  parts.push(box(0.3, 0.35, 28.6, -5.85, 2.05, 0, 0xff7a3d));
  // the waterline stripe
  parts.push(box(12.1, 0.25, 26.1, 0, 0.15, 0, 0xc8664f));
  // mortar racks: 2 columns × 3 rows, each a wooden frame with 4 × 3 tubes
  const tube = new THREE.CylinderGeometry(0.17, 0.19, 1.3, 6, 1, true);
  for (let cx = 0; cx < 2; cx++)
    for (let rz = 0; rz < 3; rz++) {
      const x0 = cx ? 2.6 : -2.6;
      const z0 = -6 + rz * 6.2;
      parts.push(box(3.8, 0.9, 2.8, x0, 2.4, z0, 0x9a6a3e));
      parts.push(box(4.0, 0.12, 3.0, x0, 2.9, z0, 0x7b5230));
      for (let i = 0; i < 4; i++)
        for (let j = 0; j < 3; j++) {
          const x = x0 - 1.35 + i * 0.9, z = z0 - 0.85 + j * 0.85;
          const g = tube.clone();
          // fanned racks: the outer tubes lean out a little
          g.rotateZ((i - 1.5) * 0.06);
          g.translate(x, 3.55, z);
          parts.push(paint(g, (i + j) % 2 ? 0x2b2e33 : 0x3f6b4a));
          TUBES.push(x, 4.2, z);
        }
    }
  tube.dispose();
  // firing hut at the stern + roof + antenna mast
  parts.push(box(3.2, 2.4, 3.2, 0, 3.1, -11.6, 0xfff4e0));
  parts.push(box(3.6, 0.25, 3.6, 0, 4.4, -11.6, 0xc8664f));
  parts.push(box(1.6, 0.6, 0.08, 0, 3.4, -9.96, 0x2a3550));
  parts.push(box(0.12, 6, 0.12, 1.2, 7.4, -12.4, 0xd9d2c5));
  // shell magazine: stacked crates
  parts.push(box(2.2, 1.2, 1.6, -3.6, 2.5, -11.4, 0xc8664f));
  parts.push(box(2.2, 1.2, 1.6, -3.6, 3.7, -11.4, 0xff7a6b));
  parts.push(box(2.2, 1.2, 1.6, 3.6, 2.5, -11.4, 0xc8664f));
  // nav lights (bright paint: the bursts light them)
  parts.push(box(0.4, 0.4, 0.4, 5.6, 2.5, 13, 0x2ee06a));
  parts.push(box(0.4, 0.4, 0.4, -5.6, 2.5, 13, 0xff3030));
  parts.push(box(0.3, 0.3, 0.3, 1.2, 10.5, -12.4, 0xfff1dc));
  const g = mergeGeometries(parts, false)!;
  for (const p of parts) p.dispose();
  g.computeBoundingSphere();
  return g;
}

const _q = new THREE.Quaternion();
const _v = new THREE.Vector3();

/**
 * The show's barge: ONE merged mesh (1 draw call, the shared vc.flat material), one static cuboid collider (planes
 * and cars hit it), a D01 destructible (1200 HP: any weapon / ram / hero) whose death starts the "finale gone wrong".
 * Top-level scene child (core shifts it); `pos` is LOCAL and shifted in `shift()`.
 */
export class Barge {
  readonly mesh: THREE.Mesh;
  /** LOCAL waterline centre. */
  readonly pos = new THREE.Vector3();
  yaw = 0;
  waterY = 0;
  placed = false;
  dead = false;
  /** 0..1 while sinking (game s / sinkSeconds), −1 = afloat. */
  sink = -1;
  private collider: RAPIER.Collider | null = null;
  handle: DestructibleHandle | null = null;
  /** Called when D01 says the barge died (hp ≤ 0). */
  onDestroyed: (() => void) | null = null;
  onHit: ((hit: DamageHit) => void) | null = null;

  constructor(private readonly ctx: GameContext) {
    this.mesh = new THREE.Mesh(buildGeometry(), libMaterial('vc.flat', ctx));
    this.mesh.name = 'fireworks-barge';
    this.mesh.userData.owner = 'fireworks';
    this.mesh.castShadow = false;
    this.mesh.receiveShadow = true;
    this.mesh.visible = false;
  }

  /** Anchor at a LOCAL waterline point. Rebuilds the collider + D01 target (a sunk barge comes back). */
  place(x: number, waterY: number, z: number, yaw: number): void {
    this.unplace();
    this.pos.set(x, waterY, z);
    this.waterY = waterY;
    this.yaw = yaw;
    this.dead = false;
    this.sink = -1;
    const m = this.mesh;
    m.position.set(x, waterY, z);
    m.rotation.set(0, yaw, 0);
    m.visible = true;
    m.updateMatrixWorld(true);
    if (!m.parent) this.ctx.engine.scene.add(m);
    // static cuboid (parentless: core moves it on origin shifts)
    try {
      const world = this.ctx.physics.world;
      _q.setFromAxisAngle(_v.set(0, 1, 0), yaw);
      const desc = RAPIER.ColliderDesc.cuboid(6, 1.8, 15)
        .setTranslation(x, waterY + 0.6, z)
        .setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w })
        .setFriction(0.8)
        .setCollisionGroups(groups(G.WORLD));
      this.collider = this.ctx.physics.tag(world.createCollider(desc), { kind: 'staticProp', material: 'metal' });
    } catch {
      this.collider = null;
    }
    const D = this.ctx.damage;
    if (D) {
      this.handle = D.register({
        kind: 'structure',
        material: 'metal',
        center: _v.set(x, waterY + 2.5, z),
        half: new THREE.Vector3(6, 3, 15),
        yaw,
        hp: FW.barge.hp,
        height: 8,
        owner: this,
        colliders: this.collider ? [this.collider.handle] : undefined,
        onHit: (_h, hit) => this.onHit?.(hit),
        onDestroyed: () => {
          if (this.dead) return;
          this.dead = true;
          this.onDestroyed?.();
        },
      });
    }
    this.placed = true;
  }

  /** Remove collider + D01 target (the mesh stays as it is: sinking keeps drawing it). */
  private unplace(): void {
    if (this.collider) {
      this.ctx.physics.removeCollider(this.collider);
      this.collider = null;
    }
    if (this.handle) {
      try {
        this.handle.unregister();
      } catch {
        /* D01 gone */
      }
      this.handle = null;
    }
  }

  get hp(): number {
    return this.handle ? Math.max(0, this.handle.hp) : this.placed && !this.dead ? FW.barge.hp : 0;
  }

  /** A mortar tube top (LOCAL) for shell `i`. */
  tube(i: number, out: THREE.Vector3): THREE.Vector3 {
    const n = TUBES.length / 3;
    const k = ((i % n) + n) % n;
    const c = Math.cos(this.yaw), s = Math.sin(this.yaw);
    const lx = TUBES[k * 3], ly = TUBES[k * 3 + 1], lz = TUBES[k * 3 + 2];
    const m = this.mesh.position;
    return out.set(m.x + lx * c + lz * s, m.y + ly, m.z - lx * s + lz * c);
  }

  /** Start sinking (after the barge blew). */
  startSink(): void {
    this.unplace();
    this.sink = 0;
  }

  /** Per frame (game dt): the sinking animation. Returns true while it is still visible. */
  update(dt: number): boolean {
    if (this.sink < 0) return this.mesh.visible;
    this.sink = Math.min(1, this.sink + dt / Math.max(1, FW.barge.sinkSeconds));
    const s = this.sink;
    const m = this.mesh;
    // lists to one side, bow up, then slides under
    m.position.y = this.waterY - s * s * 9;
    m.rotation.set(-0.35 * Math.min(1, s * 2), this.yaw, 0.28 * Math.min(1, s * 1.6));
    if (s >= 1) {
      m.visible = false;
      this.sink = -1;
      this.placed = false;
    }
    return m.visible;
  }

  /** Floating origin: the mesh is moved by core; the cached LOCAL pose follows. */
  shift(dx: number, dz: number): void {
    this.pos.x -= dx;
    this.pos.z -= dz;
  }

  hide(): void {
    this.unplace();
    this.mesh.visible = false;
    this.placed = false;
    this.sink = -1;
  }

  dispose(): void {
    this.unplace();
    this.mesh.removeFromParent();
    this.mesh.geometry.dispose();
  }
}
