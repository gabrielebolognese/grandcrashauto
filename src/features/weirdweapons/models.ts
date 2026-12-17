import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { libMaterial } from '../../core/materials';
import type { GameContext } from '../../game/contracts';
import type { Weapons } from '../weapons/Weapons';

/**
 * X08 · the weird weapons' visible models: one merged vertex-coloured mesh per weapon (shared 'vc.glossy'
 * material), the muzzle end at the origin and the body along −Z. Only the current weird weapon's mesh is shown, at the
 * host's launcher mount, turned toward the aim point (on foot in the hand, ×2.2 on a car / truck roof, ×3 on a ship).
 * FIRE kicks it back (recoil eased out). 1 draw call while a weird weapon is out, 0 otherwise.
 */

type Spec = [geo: THREE.BufferGeometry, color: number, x: number, y: number, z: number, rx?: number, ry?: number, rz?: number];

function build(parts: Spec[]): THREE.BufferGeometry {
  const list: THREE.BufferGeometry[] = [];
  const m = new THREE.Matrix4();
  const e = new THREE.Euler();
  const c = new THREE.Color();
  for (const [g0, col, x, y, z, rx = 0, ry = 0, rz = 0] of parts) {
    const g = g0.index ? g0.toNonIndexed() : g0;
    if (g !== g0) g0.dispose();
    g.deleteAttribute('uv');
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
  const out = mergeGeometries(list, false) ?? new THREE.BoxGeometry(0.2, 0.2, 0.6);
  for (const g of list) g.dispose();
  out.computeBoundingSphere();
  return out;
}

const H = Math.PI / 2;
const cyl = (r0: number, r1: number, len: number, seg = 14) => new THREE.CylinderGeometry(r0, r1, len, seg);
const box = (x: number, y: number, z: number) => new THREE.BoxGeometry(x, y, z);
const torus = (r: number, t: number) => new THREE.TorusGeometry(r, t, 8, 20);
const ball = (r: number) => new THREE.SphereGeometry(r, 12, 8);

const BRASS = 0xc99a3c, BRASS2 = 0xe7c062, DARK = 0x3a3d46, STEEL = 0x5b616e, WOOD = 0x9a6436, WOOD2 = 0x744824;

function cannon(): THREE.BufferGeometry {
  return build([
    [cyl(0.15, 0.19, 1.0), BRASS, 0, 0, -0.55, H],
    [torus(0.17, 0.045), BRASS2, 0, 0, -0.03],
    [torus(0.2, 0.03), BRASS2, 0, 0, -0.5],
    [torus(0.21, 0.03), BRASS2, 0, 0, -0.85],
    [ball(0.2), BRASS, 0, 0, -1.05],
    [ball(0.07), BRASS2, 0, 0, -1.27],
    [cyl(0.035, 0.035, 0.34), DARK, 0, -0.2, -0.7],
    [box(0.07, 0.18, 0.1), WOOD2, 0, -0.32, -0.72, 0.3],
  ]);
}

function launcher(): THREE.BufferGeometry {
  return build([
    [box(0.5, 0.5, 1.3), STEEL, 0, 0, -0.65],
    [box(0.54, 0.08, 0.12), 0xffd23a, 0, 0.21, -0.1],
    [box(0.54, 0.08, 0.12), 0x22242a, 0, 0.21, -0.22],
    [box(0.54, 0.08, 0.12), 0xffd23a, 0, 0.21, -0.34],
    [box(0.56, 0.56, 0.06), DARK, 0, 0, -0.02],
    [cyl(0.12, 0.12, 0.8), 0xd8453a, 0, -0.36, -0.75, H],
    [ball(0.12), 0xd8453a, 0, -0.36, -0.35],
    [ball(0.12), 0xd8453a, 0, -0.36, -1.15],
    [cyl(0.04, 0.04, 0.2), DARK, 0.12, 0.3, -1.0],
    [cyl(0.07, 0.07, 0.03), 0xf2f2f2, 0.12, 0.41, -1.0],
  ]);
}

function catapult(): THREE.BufferGeometry {
  return build([
    [box(0.05, 0.28, 1.0), WOOD, 0.2, -0.12, -0.6],
    [box(0.05, 0.28, 1.0), WOOD, -0.2, -0.12, -0.6],
    [box(0.45, 0.05, 0.06), WOOD2, 0, -0.24, -0.2],
    [box(0.45, 0.05, 0.06), WOOD2, 0, -0.24, -1.0],
    [cyl(0.035, 0.035, 0.46), DARK, 0, 0, -0.85, 0, 0, H],
    [box(0.07, 0.07, 0.85), WOOD2, 0, 0.18, -0.48, -0.45],
    [cyl(0.16, 0.11, 0.12, 12), WOOD, 0, 0.38, -0.08],
    [box(0.4, 0.06, 0.06), 0xd9c08c, 0, 0.02, -0.4],
  ]);
}

function wand(): THREE.BufferGeometry {
  return build([
    [torus(0.2, 0.025), 0x9fe8ff, 0, 0.12, -0.02, 0],
    [torus(0.13, 0.018), 0xffa8d8, 0, 0.12, -0.08, 0],
    [cyl(0.022, 0.022, 0.55), 0xff8fc8, 0, -0.06, -0.3, H - 0.35],
    [cyl(0.09, 0.09, 0.26), 0x9ee0c8, 0, -0.16, -0.6, H],
    [cyl(0.05, 0.05, 0.06), 0xfff4e0, 0, -0.16, -0.45, H],
    [ball(0.045), 0xffe39a, 0, 0.12, -0.02],
  ]);
}

function ray(): THREE.BufferGeometry {
  return build([
    [cyl(0.03, 0.2, 0.22), 0xe8edf5, 0, 0, -0.11, -H],
    [cyl(0.11, 0.11, 0.55), 0xc9d0dc, 0, 0, -0.5, H],
    [torus(0.15, 0.03), 0x7dff9a, 0, 0, -0.32],
    [torus(0.15, 0.03), 0xff8fd0, 0, 0, -0.46],
    [torus(0.15, 0.03), 0x7dff9a, 0, 0, -0.6],
    [ball(0.15), 0xb8a6e8, 0, 0.02, -0.82],
    [ball(0.06), 0x7dff9a, 0, 0, 0.0],
    [box(0.07, 0.24, 0.1), DARK, 0, -0.2, -0.66, 0.25],
    [box(0.03, 0.12, 0.3), 0xe8edf5, 0, 0.17, -0.55],
  ]);
}

const MAKERS: Record<string, () => THREE.BufferGeometry> = {
  ragdollCannon: cannon,
  carLauncher: launcher,
  cowCatapult: catapult,
  bubbleGun: wand,
  sizeRay: ray,
};

const _mz = new THREE.Vector3();
const _aim = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _up = new THREE.Vector3(0, 1, 0);
const _s = new THREE.Vector3();

export class WeirdModels {
  private meshes = new Map<string, THREE.Mesh>();
  private geos: THREE.BufferGeometry[] = [];
  private shown: THREE.Mesh | null = null;
  private recoil = 0;

  constructor(private ctx: GameContext) {}

  init(): void {
    const mat = libMaterial('vc.glossy', this.ctx);
    for (const id in MAKERS) {
      const g = MAKERS[id]();
      this.geos.push(g);
      const m = new THREE.Mesh(g, mat);
      m.visible = false;
      m.castShadow = false;
      m.matrixAutoUpdate = false;
      m.userData.owner = 'weirdweapons';
      m.userData.noOriginShift = true; // rewritten from the host every frame
      this.ctx.engine.scene.add(m);
      this.meshes.set(id, m);
    }
  }

  kick(k = 1): void {
    this.recoil = Math.min(1, this.recoil + k);
  }

  update(dt: number, w: Weapons | null, muzzle: (out: THREE.Vector3) => THREE.Vector3 | null): void {
    const id = w?.current?.id ?? '';
    const want = w && w.armed && this.ctx.game.state === 'driving' ? (this.meshes.get(id) ?? null) : null;
    if (want !== this.shown) {
      if (this.shown) this.shown.visible = false;
      this.shown = want;
      if (want) want.visible = true;
    }
    if (!want || !w) return;
    const h = w.host;
    const mz = h ? muzzle(_mz) : null;
    if (!h || !mz) {
      want.visible = false;
      this.shown = null;
      return;
    }
    // turned toward the aim point (muzzle at the mount), recoil along −aim
    _aim.copy(w.aimPoint).sub(mz);
    if (_aim.lengthSq() < 0.01) _aim.set(0, 0, 1).applyQuaternion(h.object.quaternion);
    _aim.normalize();
    _m.lookAt(_aim, _s.set(0, 0, 0), _up); // lookAt(eye, target): +Z = eye − target = the aim
    _q.setFromRotationMatrix(_m);
    const k = h.kind;
    const sc = k === 'foot' || k === 'hero' ? 1 : k === 'ship' ? 3 : 2.2;
    this.recoil = Math.max(0, this.recoil - dt * 6);
    mz.addScaledVector(_aim, -this.recoil * 0.18 * sc);
    want.matrix.compose(mz, _q, _s.set(sc, sc, sc));
    want.matrixWorldNeedsUpdate = true;
  }

  dispose(): void {
    for (const m of this.meshes.values()) m.removeFromParent();
    this.meshes.clear();
    for (const g of this.geos) g.dispose();
    this.geos = [];
    this.shown = null;
  }
}
