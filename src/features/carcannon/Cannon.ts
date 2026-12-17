import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { G, groups } from '../../core/Physics';
import { libMaterial, sharedBasic } from '../../core/materials';
import type { GameContext } from '../../game/contracts';

/**
 * Y01 · THE SKYSHOT CANNON model + one placed cannon. A 40 m brass-and-steel barrel on a rotating turntable, a ramp
 * leading up into its open breech, a control booth with gauges and a klaxon beacon, yellow-black warning stripes.
 * Frame: the group sits on the ground at the turntable centre, rotated so its local +Z is the REST direction (the barrel
 * looks along +Z at rest, the ramp climbs from −Z up into the breech). Hierarchy:
 *   group (static: pad + ramp)  →  turn (yaw)  →  pivot (trunnion, pitch)  →  barrel (recoil slide)  →  door (hinge)
 * 5 draw calls (base, turntable, barrel, door, beacon), ≈ 6k triangles, geometry shared by every cannon.
 * Physics: 2 static colliders (turntable pad cylinder, ramp slab), created parentless (the origin shift moves them).
 */

export const TRUNNION_Y = 6.5;
export const REAR = 4.5;
export const FRONT = 35.5;
export const BORE_R = 2.2;
const RAMP_TOP_Y = 3.9;
const RAMP_TOP_Z = -4.7;
const RAMP_LEN = 26;
const RAMP_W = 5;
const DEG = Math.PI / 180;

type Spec = [geo: THREE.BufferGeometry, color: number, x?: number, y?: number, z?: number, rx?: number, ry?: number, rz?: number];

function build(parts: Spec[]): THREE.BufferGeometry {
  const list: THREE.BufferGeometry[] = [];
  const m = new THREE.Matrix4();
  const e = new THREE.Euler();
  const c = new THREE.Color();
  for (const [g0, col, x = 0, y = 0, z = 0, rx = 0, ry = 0, rz = 0] of parts) {
    const g = g0.index ? g0.toNonIndexed() : g0;
    if (g !== g0) g0.dispose();
    g.deleteAttribute('uv');
    if (g.attributes.uv1) g.deleteAttribute('uv1');
    m.makeRotationFromEuler(e.set(rx, ry, rz)).setPosition(x, y, z);
    g.applyMatrix4(m);
    c.setHex(col).convertSRGBToLinear();
    const n = g.attributes.position.count;
    const a = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      a[i * 3] = c.r;
      a[i * 3 + 1] = c.g;
      a[i * 3 + 2] = c.b;
    }
    g.setAttribute('color', new THREE.BufferAttribute(a, 3));
    list.push(g);
  }
  const out = mergeGeometries(list, false) ?? new THREE.BoxGeometry(1, 1, 1);
  for (const g of list) g.dispose();
  out.computeBoundingSphere();
  return out;
}

const BRASS = 0xc99a3c, BRASS2 = 0xe9c467, STEEL = 0x59606c, STEEL2 = 0x7a8391, DARK = 0x24262c, CONC = 0xc9c2b4;
const YEL = 0xffcc2e, BLK = 0x23242a, CREAM = 0xfff4e0, RED = 0xd8453a, MINT = 0x9ee0c8;
const box = (x: number, y: number, z: number) => new THREE.BoxGeometry(x, y, z);
const cyl = (r0: number, r1: number, h: number, seg = 24) => new THREE.CylinderGeometry(r0, r1, h, seg);
const torus = (r: number, t: number, seg = 28) => new THREE.TorusGeometry(r, t, 6, seg);

/** A lathe along +Z (profile = [radius, z] pairs). */
function latheZ(profile: [number, number][], seg = 28): THREE.BufferGeometry {
  const g = new THREE.LatheGeometry(profile.map(([r, z]) => new THREE.Vector2(r, z)), seg);
  g.rotateX(Math.PI / 2);
  return g;
}

function barrelGeo(): THREE.BufferGeometry {
  // steel body (outer), brass bands, the dark bore (inner surface, points reversed so it faces inward)
  const parts: Spec[] = [
    [latheZ([[BORE_R, -REAR], [3.0, -REAR], [3.0, -1.6], [2.95, 0], [2.85, 6], [2.7, 18], [2.55, 32.6], [2.55, 33.1]]), STEEL],
    [latheZ([[3.02, -1.5], [3.25, -1.3], [3.25, -0.4], [3.02, -0.2]]), BRASS],
    [latheZ([[2.86, 5.4], [3.05, 5.6], [3.05, 6.6], [2.86, 6.8]]), BRASS],
    [latheZ([[2.71, 17.4], [2.9, 17.6], [2.9, 18.6], [2.71, 18.8]]), BRASS],
    [latheZ([[2.62, 26], [2.75, 26.15], [2.75, 26.75], [2.62, 26.9]]), BRASS2],
    // muzzle brake: a flared brass crown with the bore lip
    [latheZ([[2.55, 33.1], [3.05, 33.4], [3.05, 34.6], [2.85, 35.0], [2.95, 35.5], [BORE_R, 35.5]]), BRASS2],
    [latheZ([[BORE_R, FRONT], [BORE_R, -REAR + 0.4]], 20), DARK],
    // trunnion stubs (cross axis X) and the breech ring
    [cyl(0.85, 0.85, 7.6, 16), STEEL2, 0, 0, 0, 0, 0, Math.PI / 2],
    [torus(3.0, 0.22), BRASS2, 0, 0, -REAR + 0.15],
    // warning stripes along the top of the breech
    ...Array.from({ length: 6 }, (_, i): Spec => [box(0.5, 0.06, 0.55), i % 2 ? BLK : YEL, 0, 3.0, -3.9 + i * 0.55]),
    // sight rail + gauge pods on the barrel
    [box(0.3, 0.35, 12), STEEL2, 0, 2.95, 8],
    [cyl(0.45, 0.45, 0.25, 16), CREAM, 1.9, 2.3, 1.5, 0, 0, Math.PI / 2 + 0.6],
    [cyl(0.5, 0.5, 0.2, 16), BRASS, 1.82, 2.25, 1.5, 0, 0, Math.PI / 2 + 0.6],
  ];
  return build(parts);
}

function doorGeo(): THREE.BufferGeometry {
  // hinge at the origin, the door disc centred at x = −3.0 (closed: it caps the breech)
  return build([
    [cyl(3.05, 3.05, 0.45, 28), STEEL2, -3.0, 0, -0.22, Math.PI / 2],
    [torus(1.2, 0.14, 20), BRASS2, -3.0, 0, -0.55],
    [box(2.4, 0.18, 0.18), BRASS2, -3.0, 0, -0.55],
    [box(0.18, 2.4, 0.18), BRASS2, -3.0, 0, -0.55],
    [cyl(0.32, 0.32, 0.4, 12), BRASS, -3.0, 0, -0.65, Math.PI / 2],
    [cyl(0.3, 0.3, 1.4, 10), STEEL, 0, 0, -0.2],
  ]);
}

function turntableGeo(): THREE.BufferGeometry {
  const parts: Spec[] = [
    [cyl(9, 9.3, 0.8, 40), STEEL, 0, 0.4, 0],
    [cyl(8.2, 8.2, 0.06, 40), STEEL2, 0, 0.83, 0],
    // the breech pit (dark slot the breech swings down into)
    [box(6.6, 0.04, 7.5), DARK, 0, 0.87, -3.4],
    // cradle side plates + trunnion bearings
    [box(1.0, 6.4, 5.5), STEEL2, 3.9, 4.0, 0],
    [box(1.0, 6.4, 5.5), STEEL2, -3.9, 4.0, 0],
    [box(1.2, 1.2, 6.5), STEEL, 3.9, 1.2, 0],
    [box(1.2, 1.2, 6.5), STEEL, -3.9, 1.2, 0],
    [cyl(1.25, 1.25, 1.3, 18), BRASS, 4.0, TRUNNION_Y, 0, 0, 0, Math.PI / 2],
    [cyl(1.25, 1.25, 1.3, 18), BRASS, -4.0, TRUNNION_Y, 0, 0, 0, Math.PI / 2],
    // elevation gear sector (decor) + hydraulic cylinders standing on the deck
    [torus(5.2, 0.35, 32), BRASS, 4.6, TRUNNION_Y, 0, 0, Math.PI / 2],
    [cyl(0.45, 0.45, 5.2, 12), STEEL2, 2.6, 3.3, 5.6, 0.55],
    [cyl(0.45, 0.45, 5.2, 12), STEEL2, -2.6, 3.3, 5.6, 0.55],
    [cyl(0.25, 0.25, 3.0, 10), 0xd9dde3, 2.6, 5.5, 4.2, 0.55],
    [cyl(0.25, 0.25, 3.0, 10), 0xd9dde3, -2.6, 5.5, 4.2, 0.55],
    // control booth with windows, gauges, the klaxon horn
    [box(3.2, 2.8, 3.0), MINT, -6.2, 2.2, -2.6],
    [box(3.4, 0.3, 3.2), STEEL, -6.2, 3.75, -2.6],
    [box(0.06, 1.0, 2.2), 0x2f4f6a, -4.57, 2.6, -2.6],
    [box(2.2, 1.0, 0.06), 0x2f4f6a, -6.2, 2.6, -1.08],
    [cyl(0.42, 0.42, 0.12, 16), CREAM, -4.52, 1.55, -3.3, 0, 0, Math.PI / 2],
    [cyl(0.42, 0.42, 0.12, 16), CREAM, -4.52, 1.55, -1.9, 0, 0, Math.PI / 2],
    [box(0.04, 0.4, 0.05), RED, -4.45, 1.62, -3.3, 0.6],
    [box(0.04, 0.4, 0.05), RED, -4.45, 1.6, -1.9, -0.9],
    [cyl(0.05, 0.55, 0.9, 12), BRASS2, -6.2, 4.4, -1.4, Math.PI / 2],
  ];
  // yellow-black hazard ring on the rim
  for (let i = 0; i < 32; i++) {
    const a = (i / 32) * Math.PI * 2;
    parts.push([box(1.6, 0.1, 0.5), i % 2 ? BLK : YEL, Math.sin(a) * 8.7, 0.82, Math.cos(a) * 8.7, 0, a]);
  }
  return build(parts);
}

function baseGeo(): THREE.BufferGeometry {
  const slope = Math.atan2(RAMP_TOP_Y, RAMP_LEN);
  const hyp = Math.sqrt(RAMP_TOP_Y * RAMP_TOP_Y + RAMP_LEN * RAMP_LEN);
  const midZ = RAMP_TOP_Z - RAMP_LEN * 0.5;
  const midY = RAMP_TOP_Y * 0.5 - 0.25;
  const parts: Spec[] = [
    [cyl(10.6, 11.2, 0.3, 40), CONC, 0, 0.0, 0],
    // the ramp slab (+ curbs with hazard stripes) climbing toward +Z (rx < 0 lifts the +Z end)
    [box(RAMP_W, 0.5, hyp + 0.3), 0x8d8f96, 0, midY, midZ, -slope],
  ];
  for (let i = 0; i < 13; i++) {
    const s = (i + 0.5) / 13;
    const z = RAMP_TOP_Z - RAMP_LEN * (1 - s);
    const y = RAMP_TOP_Y * s + 0.1;
    for (const x of [-RAMP_W / 2 - 0.15, RAMP_W / 2 + 0.15]) parts.push([box(0.3, 0.45, hyp / 13), i % 2 ? BLK : YEL, x, y, z, -slope]);
  }
  // support legs under the ramp
  for (const s of [0.35, 0.65, 0.92]) {
    const z = RAMP_TOP_Z - RAMP_LEN * (1 - s);
    const h = RAMP_TOP_Y * s;
    for (const x of [-1.8, 1.8]) parts.push([box(0.45, h, 0.45), STEEL, x, h / 2 - 0.2, z]);
  }
  // arrows painted at the ramp foot (two chevrons)
  parts.push([box(0.4, 0.05, 2.2), YEL, -0.55, 0.06, RAMP_TOP_Z - RAMP_LEN - 1.6, 0, 0.6]);
  parts.push([box(0.4, 0.05, 2.2), YEL, 0.55, 0.06, RAMP_TOP_Z - RAMP_LEN - 1.6, 0, -0.6]);
  return build(parts);
}

function beaconGeo(): THREE.BufferGeometry {
  return build([
    [new THREE.SphereGeometry(0.45, 12, 8), 0xffffff, -6.2, 4.15, -3.6],
    [new THREE.SphereGeometry(0.4, 12, 8), 0xffffff, 3.9, 7.5, 2.3],
    [new THREE.SphereGeometry(0.4, 12, 8), 0xffffff, -3.9, 7.5, 2.3],
  ]);
}

interface Shared {
  base: THREE.BufferGeometry;
  turn: THREE.BufferGeometry;
  barrel: THREE.BufferGeometry;
  door: THREE.BufferGeometry;
  beacon: THREE.BufferGeometry;
  users: number;
}
let shared: Shared | null = null;

function acquire(): Shared {
  shared ??= { base: baseGeo(), turn: turntableGeo(), barrel: barrelGeo(), door: doorGeo(), beacon: beaconGeo(), users: 0 };
  shared.users++;
  return shared;
}

function release(): void {
  if (!shared || --shared.users > 0) return;
  shared.base.dispose();
  shared.turn.dispose();
  shared.barrel.dispose();
  shared.door.dispose();
  shared.beacon.dispose();
  shared = null;
}

const _v = new THREE.Vector3();
const _q = new THREE.Quaternion();

/** One placed Skyshot Cannon. Positions LOCAL through its group (the floating origin moves the group). */
export class Cannon {
  readonly group = new THREE.Group();
  readonly turn: THREE.Mesh;
  readonly pivot = new THREE.Object3D();
  readonly barrel: THREE.Mesh;
  readonly door: THREE.Mesh;
  readonly beacon: THREE.Mesh;
  /** Barrel yaw (world, rad; 0 = +Z) and pitch (rad above the horizon) now; recoil slide (m). */
  yaw: number;
  pitch: number;
  recoil = 0;
  /** Door: 0 = shut, 1 = wide open (animated toward doorWant). */
  door01 = 1;
  doorWant = 1;
  beaconOn = false;
  private colliders: number[] = [];
  private geo: Shared;

  constructor(
    private ctx: GameContext,
    readonly id: string,
    readonly name: string,
    pos: THREE.Vector3,
    readonly restYaw: number,
    readonly fixed: boolean,
  ) {
    this.geo = acquire();
    const mat = libMaterial('vc.glossy', ctx);
    const g = this.group;
    g.name = `carcannon.${id}`;
    g.userData.owner = 'carcannon';
    g.position.copy(pos);
    g.rotation.y = restYaw;
    const base = new THREE.Mesh(this.geo.base, mat);
    base.receiveShadow = true;
    g.add(base);
    this.turn = new THREE.Mesh(this.geo.turn, mat);
    this.turn.castShadow = true;
    this.turn.receiveShadow = true;
    g.add(this.turn);
    this.pivot.position.set(0, TRUNNION_Y, 0);
    this.turn.add(this.pivot);
    this.barrel = new THREE.Mesh(this.geo.barrel, mat);
    this.barrel.castShadow = true;
    this.pivot.add(this.barrel);
    this.door = new THREE.Mesh(this.geo.door, mat);
    this.door.position.set(3.0, 0, -REAR);
    this.door.castShadow = true;
    this.barrel.add(this.door);
    this.beacon = new THREE.Mesh(this.geo.beacon, sharedBasic({ color: 0xff4a2a }));
    this.beacon.visible = false;
    this.turn.add(this.beacon);
    this.yaw = restYaw;
    this.pitch = 0;
    ctx.engine.scene.add(g);
    this.buildColliders();
    this.pose(0);
  }

  /** Rest pitch (rad) — the angle the ramp meets the breech at. */
  static restPitch(deg: number): number {
    return deg * DEG;
  }

  private buildColliders(): void {
    const { physics } = this.ctx;
    const w = physics.world;
    const g = this.group;
    g.updateMatrixWorld(true);
    const grp = groups(G.WORLD, G.ALL);
    // turntable pad
    _v.set(0, 0.45, 0).applyMatrix4(g.matrixWorld);
    const pad = w.createCollider(RAPIER.ColliderDesc.cylinder(0.5, 9.2).setTranslation(_v.x, _v.y, _v.z).setCollisionGroups(grp).setFriction(0.9));
    physics.tag(pad, { kind: 'staticProp', material: 'metal', data: { carcannon: this.id } });
    this.colliders.push(pad.handle);
    // ramp slab
    const slope = Math.atan2(RAMP_TOP_Y, RAMP_LEN);
    const len = Math.sqrt(RAMP_TOP_Y * RAMP_TOP_Y + RAMP_LEN * RAMP_LEN);
    const midZ = RAMP_TOP_Z - RAMP_LEN * 0.5;
    _v.set(0, RAMP_TOP_Y * 0.5 - 0.25, midZ).applyMatrix4(g.matrixWorld);
    _q.setFromEuler(new THREE.Euler(-slope, this.restYaw, 0, 'YXZ'));
    const ramp = w.createCollider(
      RAPIER.ColliderDesc.cuboid(RAMP_W / 2, 0.25, len / 2)
        .setTranslation(_v.x, _v.y, _v.z)
        .setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w })
        .setCollisionGroups(grp)
        .setFriction(1.1),
    );
    physics.tag(ramp, { kind: 'road', material: 'concrete', data: { carcannon: this.id } });
    this.colliders.push(ramp.handle);
  }

  /** Apply yaw / pitch / recoil / door to the meshes. dt = real s (door + beacon animation). */
  pose(dt: number): void {
    this.turn.rotation.y = this.yaw - this.restYaw;
    this.pivot.rotation.x = -this.pitch;
    this.barrel.position.z = -this.recoil;
    if (dt > 0) this.door01 += Math.sign(this.doorWant - this.door01) * Math.min(Math.abs(this.doorWant - this.door01), dt * (this.doorWant < this.door01 ? 6 : 1.6));
    this.door.rotation.y = -1.85 * this.door01;
    this.beacon.visible = this.beaconOn;
  }

  /** The bore axis direction (world, unit) at the current yaw / pitch. */
  axis(out: THREE.Vector3, yaw = this.yaw, pitch = this.pitch): THREE.Vector3 {
    const c = Math.cos(pitch);
    return out.set(Math.sin(yaw) * c, Math.sin(pitch), Math.cos(yaw) * c);
  }

  /** LOCAL trunnion point. */
  trunnion(out: THREE.Vector3): THREE.Vector3 {
    return out.set(0, TRUNNION_Y, 0).add(this.group.position);
  }

  /** LOCAL point on the bore axis `s` m from the trunnion (−REAR = breech mouth, FRONT = muzzle), at a yaw / pitch. */
  boreAt(s: number, out: THREE.Vector3, yaw = this.yaw, pitch = this.pitch): THREE.Vector3 {
    this.trunnion(out);
    const c = Math.cos(pitch);
    out.x += Math.sin(yaw) * c * s;
    out.y += Math.sin(pitch) * s;
    out.z += Math.cos(yaw) * c * s;
    return out;
  }

  /** LOCAL point where a car's centre rides in the breech (`half` = half its length). */
  breechSeat(half: number, out: THREE.Vector3): THREE.Vector3 {
    this.boreAt(-REAR + half + 0.6, out);
    // down the bore's "floor" side: the up vector of the barrel frame
    const c = Math.cos(this.pitch), s = Math.sin(this.pitch);
    const dn = BORE_R - 1.0;
    out.x -= Math.sin(this.yaw) * -s * dn;
    out.y -= c * dn;
    out.z -= Math.cos(this.yaw) * -s * dn;
    return out;
  }

  /** LOCAL breech mouth at REST (where the ramp ends), for the drive-in trigger. */
  mouthAtRest(out: THREE.Vector3, restPitch: number): THREE.Vector3 {
    return this.boreAt(-REAR, out, this.restYaw, restPitch);
  }

  /** LOCAL ramp foot (+ a few m back) and the yaw that faces up the ramp. */
  rampFoot(out: THREE.Vector3, back = 6): THREE.Vector3 {
    const d = RAMP_LEN - RAMP_TOP_Z + back;
    out.set(-Math.sin(this.restYaw) * d, 0, -Math.cos(this.restYaw) * d).add(this.group.position);
    return out;
  }

  /** LOCAL operator pad (beside the booth, off the turntable), where your car waits when other ammo flies. */
  operatorPad(out: THREE.Vector3): THREE.Vector3 {
    const r = this.restYaw;
    // 14 m to the side (left of the rest direction), 6 m back
    out.set(Math.cos(r) * 14 - Math.sin(r) * 6, 0, -Math.sin(r) * 14 - Math.cos(r) * 6).add(this.group.position);
    return out;
  }

  /** Distance (m, horizontal) from a LOCAL point to the turntable centre. */
  dist(p: THREE.Vector3): number {
    const dx = p.x - this.group.position.x, dz = p.z - this.group.position.z;
    return Math.sqrt(dx * dx + dz * dz);
  }

  /** Absolute centre (x, z). */
  abs(out: { x: number; z: number }): { x: number; z: number } {
    const o = this.ctx.origin.offset;
    out.x = this.group.position.x + o.x;
    out.z = this.group.position.z + o.z;
    return out;
  }

  dispose(): void {
    const w = this.ctx.physics.world;
    for (const h of this.colliders) {
      const c = w.getCollider(h);
      if (c) w.removeCollider(c, false);
    }
    this.colliders.length = 0;
    this.group.removeFromParent();
    release();
  }
}
