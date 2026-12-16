import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { CarVisual } from '../../game/contracts';
import { CM } from './config';

const _m = new THREE.Matrix4();
const _v = new THREE.Vector3();
const _o = new THREE.Vector3();
const _d = new THREE.Vector3();
const _q = new THREE.Quaternion();
const DOWN = new THREE.Vector3(0, -1, 0);

/** Pod length / height (m at scale 1). The pod's origin is its hinge: rear-bottom centre. */
const POD_L = 1.45;
/** Tube mouths in the pod frame (x, y), launch point a little ahead of the mouth. */
const TUBES: [number, number][] = [[0.2, 0.37], [-0.2, 0.37], [0.2, 0.13], [-0.2, 0.13]];
const MOUTH_Z = POD_L + 0.38;
/** Salvo ripple order: alternating left / right, top / bottom. */
export const RIPPLE = [0, 3, 1, 2];

function part(geo: THREE.BufferGeometry, col: number, x: number, y: number, z: number, rx = 0, rz = 0): THREE.BufferGeometry {
  const g = geo.index ? geo.toNonIndexed() : geo;
  if (g !== geo) geo.dispose();
  g.deleteAttribute('uv');
  if (rx) g.rotateX(rx);
  if (rz) g.rotateZ(rz);
  g.translate(x, y, z);
  const c = new THREE.Color(col);
  const arr = new Float32Array(g.attributes.position.count * 3);
  for (let i = 0; i < arr.length; i += 3) c.toArray(arr, i);
  g.setAttribute('color', new THREE.BufferAttribute(arr, 3));
  return g;
}

function merged(parts: THREE.BufferGeometry[]): THREE.BufferGeometry {
  const g = mergeGeometries(parts)!;
  for (const p of parts) p.dispose();
  g.computeBoundingSphere();
  return g;
}

const SLATE = 0x4b5160, INK = 0x262a33, CORAL = 0xff7a6b, BUTTER = 0xffe39a, STEEL = 0xc9ccd1, CREAM = 0xf4f1e8, HOLE = 0x101217;

/** The roof plate: rails, hinge block, hydraulic ram, a coral front edge. Origin = the roof centre. */
function baseGeo(): THREE.BufferGeometry {
  const H = Math.PI / 2;
  return merged([
    part(new THREE.BoxGeometry(1.08, 0.05, 1.5), 0x3a3e47, 0, 0.025, 0),
    part(new THREE.BoxGeometry(0.08, 0.07, 1.52), INK, 0.5, 0.06, 0),
    part(new THREE.BoxGeometry(0.08, 0.07, 1.52), INK, -0.5, 0.06, 0),
    part(new THREE.BoxGeometry(0.72, 0.11, 0.16), INK, 0, 0.085, -0.7),
    part(new THREE.CylinderGeometry(0.055, 0.055, 0.62, 10), STEEL, 0, 0.11, -0.12, H),
    part(new THREE.CylinderGeometry(0.075, 0.075, 0.2, 10), INK, 0, 0.11, 0.24, H),
    part(new THREE.BoxGeometry(1.09, 0.014, 0.09), CORAL, 0, 0.055, 0.7),
    part(new THREE.BoxGeometry(1.09, 0.014, 0.05), BUTTER, 0, 0.055, -0.74),
  ]);
}

/** The four-tube launcher box: slate frame with coral side stripes, dark mouths with loaded noses, butter chevrons. */
function podGeo(): THREE.BufferGeometry {
  const H = Math.PI / 2;
  const parts = [
    part(new THREE.BoxGeometry(0.86, 0.5, 1.4), SLATE, 0, 0.25, 0.72),
    part(new THREE.BoxGeometry(0.874, 0.07, 1.0), CORAL, 0, 0.27, 0.78),
    part(new THREE.BoxGeometry(0.874, 0.025, 1.0), CREAM, 0, 0.32, 0.78),
    part(new THREE.BoxGeometry(0.89, 0.53, 0.05), INK, 0, 0.25, POD_L - 0.02),
    part(new THREE.BoxGeometry(0.86, 0.5, 0.04), INK, 0, 0.25, 0.02),
    part(new THREE.BoxGeometry(0.28, 0.05, 0.05), BUTTER, -0.18, 0.36, -0.005, 0, 0.5),
    part(new THREE.BoxGeometry(0.28, 0.05, 0.05), BUTTER, 0.18, 0.36, -0.005, 0, -0.5),
    part(new THREE.BoxGeometry(0.62, 0.035, 0.9), INK, 0, 0.515, 0.8),
    part(new THREE.SphereGeometry(0.07, 10, 8), BUTTER, 0.3, 0.53, 1.25),
    part(new THREE.CylinderGeometry(0.008, 0.008, 0.34, 4), INK, -0.33, 0.68, 0.3),
  ];
  for (const [x, y] of TUBES) {
    parts.push(part(new THREE.CylinderGeometry(0.155, 0.155, 0.06, 14), STEEL, x, y, POD_L + 0.02, H));
    parts.push(part(new THREE.CylinderGeometry(0.118, 0.118, 0.064, 14), HOLE, x, y, POD_L + 0.024, H));
    parts.push(part(new THREE.ConeGeometry(0.085, 0.2, 12), CREAM, x, y, POD_L + 0.01, H));
    parts.push(part(new THREE.ConeGeometry(0.03, 0.06, 8), CORAL, x, y, POD_L + 0.12, H));
  }
  return merged(parts);
}

const easeOut = (t: number) => 1 - (1 - t) * (1 - t) * (1 - t);
const easeBack = (t: number) => {
  const c = 1.9;
  return 1 + (c + 1) * Math.pow(t - 1, 3) + c * Math.pow(t - 1, 2);
};

/**
 * X02 roof rack: a plate on the roof + a four-tube launcher box hinged at its rear. Folded = hidden (0 draw calls);
 * picking a launcher unfolds it out of the roof (the box swings up from inside the car, overshoots, settles at
 * `elevationDeg`, clack); it folds away `foldDelayS` after switching to something else. Two meshes (one shared
 * vertex-coloured material), children of the driven vehicle's visual root, re-attached when the vehicle changes.
 * The roof point is measured once per visual (generated vehicles: their collider top; garage cars: rays on the body).
 */
export class Rack {
  readonly base: THREE.Mesh;
  readonly pod: THREE.Mesh;
  readonly mat: THREE.MeshStandardMaterial;
  private built = false;
  /** 0 folded … 1 up (animated). */
  deploy = 0;
  /** The visual the rack sits on (null = detached). */
  on: CarVisual | null = null;
  /** Rack scale (vehicle width / a car's). */
  scale = 1;
  readonly roof = new THREE.Vector3(0, 1.45, 0);
  private clackDone = false;
  /** Called once when it locks up (sound / shake). */
  onClack: (() => void) | null = null;
  private ray = new THREE.Raycaster();
  private meshes: THREE.Object3D[] = [];
  /** Fired tubes stay dark for a moment (muzzle smoke): the cursor walks the ripple order. */
  private cursor = 0;

  constructor() {
    this.mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.48, metalness: 0.35 });
    this.base = new THREE.Mesh(new THREE.BufferGeometry(), this.mat);
    this.pod = new THREE.Mesh(new THREE.BufferGeometry(), this.mat);
    this.base.name = 'carmissiles-rack';
    this.pod.name = 'carmissiles-pod';
    for (const m of [this.base, this.pod]) {
      m.castShadow = true;
      m.receiveShadow = false;
      m.visible = false;
      m.userData.perfOwner = 'carmissiles';
    }
    this.base.add(this.pod);
    this.pod.position.set(0, 0.07, -0.7);
    this.pod.rotation.x = Math.PI / 2;
  }

  /** The merged geometries (init, not in the feature's constructor). */
  build(): void {
    if (this.built) return;
    this.built = true;
    this.base.geometry.dispose();
    this.pod.geometry.dispose();
    this.base.geometry = baseGeo();
    this.pod.geometry = podGeo();
  }

  /** Keep it on `root` / `visual` (a new vehicle: re-measure the roof). null = take it off. */
  attach(root: THREE.Object3D | null, visual: CarVisual | null, genHeight: number | undefined): void {
    if (!root || !visual) {
      if (this.base.parent) this.base.removeFromParent();
      this.on = null;
      return;
    }
    if (this.on === visual && this.base.parent === root) return;
    if (this.base.parent) this.base.removeFromParent();
    this.on = visual;
    const d = visual.dims;
    this.scale = THREE.MathUtils.clamp((d.halfExtents.x * 2) / 1.8, 0.75, 3.4);
    this.measureRoof(root, visual, genHeight);
    root.add(this.base);
    this.base.position.copy(this.roof);
    this.apply();
  }

  /**
   * The roof point (root-local): generated vehicles report their body height (collider top); garage cars get three
   * rays straight down on the centreline through the visible body meshes (the highest hit), falling back to the
   * collider top + 0.3 m.
   */
  private measureRoof(root: THREE.Object3D, visual: CarVisual, genHeight: number | undefined): void {
    const d = visual.dims;
    const top = d.colliderOffset.y + d.halfExtents.y;
    const zc = d.colliderOffset.z - d.halfExtents.z * 0.1;
    if (genHeight !== undefined) {
      this.roof.set(0, genHeight, zc);
      return;
    }
    let best = -Infinity;
    try {
      root.updateWorldMatrix(true, true);
      this.meshes.length = 0;
      root.traverseVisible((o) => {
        if ((o as THREE.Mesh).isMesh && o !== this.base && o !== this.pod) this.meshes.push(o);
      });
      _q.copy(root.getWorldQuaternion(_q));
      _d.copy(DOWN).applyQuaternion(_q);
      for (const dz of [-0.35, 0, 0.3]) {
        _o.set(0, top + 3, zc + dz * d.halfExtents.z);
        root.localToWorld(_o);
        this.ray.set(_o, _d);
        this.ray.far = 6;
        const hits = this.ray.intersectObjects(this.meshes, false);
        if (hits.length) {
          _v.copy(hits[0].point);
          root.worldToLocal(_v);
          if (_v.y > best && _v.y < top + 2) best = _v.y;
        }
      }
    } catch {
      best = -Infinity;
    }
    this.meshes.length = 0;
    this.roof.set(0, Number.isFinite(best) && best > top - 0.2 ? best : top + 0.3, zc);
  }

  /** Animate toward up (true) / folded (false); returns true while visible. */
  update(dt: number, up: boolean): boolean {
    const target = up ? 1 : 0;
    if (this.deploy !== target) {
      const step = dt / Math.max(0.05, CM.rack.deployS);
      this.deploy = up ? Math.min(1, this.deploy + step) : Math.max(0, this.deploy - step * 1.4);
      this.apply();
      if (this.deploy >= 1 && !this.clackDone) {
        this.clackDone = true;
        this.onClack?.();
      }
      if (this.deploy < 0.6) this.clackDone = false;
    }
    return this.deploy > 0;
  }

  /** Folded at once (reset, explosion). */
  hide(): void {
    this.deploy = 0;
    this.clackDone = false;
    this.apply();
  }

  /** Pose from `deploy`: the plate pops out of the roof, then the box swings up past its elevation and settles. */
  private apply(): void {
    const k = this.deploy;
    const vis = k > 0.001 && !!this.on;
    this.base.visible = vis;
    this.pod.visible = vis;
    const s = this.scale;
    const e1 = easeOut(Math.min(1, k / 0.35));
    this.base.scale.set(s * (0.55 + 0.45 * e1), s * e1, s * (0.55 + 0.45 * e1));
    this.base.position.set(this.roof.x, this.roof.y - 0.05 * s * (1 - e1), this.roof.z);
    const u = THREE.MathUtils.clamp((k - 0.22) / 0.78, 0, 1);
    const elev = THREE.MathUtils.degToRad(CM.rack.elevationDeg);
    // +90° = nose down into the roof (hidden in the body) … −elev = raised
    this.pod.rotation.x = Math.PI / 2 + (-elev - Math.PI / 2) * easeBack(u);
    this.base.updateMatrix();
    this.pod.updateMatrix();
  }

  /** Up and ready to launch (missiles leave the tubes). */
  get ready(): boolean {
    return this.deploy >= 0.98 && !!this.on;
  }

  /** The next tube in ripple order (0..3). */
  nextTube(): number {
    const k = RIPPLE[this.cursor % 4];
    this.cursor++;
    return k;
  }

  /** World launch point + direction of tube k (call after the vehicle moved this step). */
  tube(k: number, outPos: THREE.Vector3, outDir: THREE.Vector3): boolean {
    if (!this.on || !this.base.parent) return false;
    this.pod.updateWorldMatrix(true, false);
    const [x, y] = TUBES[k & 3];
    outPos.set(x, y, MOUTH_Z).applyMatrix4(this.pod.matrixWorld);
    outDir.set(0, 0, 1).transformDirection(this.pod.matrixWorld);
    return true;
  }

  /** The centre of the tube block (world) and the box's axis: the bunker buster leaves from between the tubes. */
  centre(outPos: THREE.Vector3, outDir: THREE.Vector3): boolean {
    if (!this.on || !this.base.parent) return false;
    this.pod.updateWorldMatrix(true, false);
    outPos.set(0, 0.25, POD_L * 0.75).applyMatrix4(this.pod.matrixWorld);
    outDir.set(0, 0, 1).transformDirection(this.pod.matrixWorld);
    return true;
  }

  /** Tube mouths in the vehicle root frame (X01's car host pod mounts follow the rack while it is up). */
  mountLocal(k: number, out: THREE.Vector3): THREE.Vector3 {
    _m.multiplyMatrices(this.base.matrix, this.pod.matrix);
    const [x, y] = TUBES[k & 3];
    return out.set(x, y, MOUTH_Z).applyMatrix4(_m);
  }

  /** World point on top of the rack (smoke, sparks when it is blown off). */
  topWorld(out: THREE.Vector3): THREE.Vector3 {
    this.base.updateWorldMatrix(true, false);
    return out.set(0, 0.4, 0).applyMatrix4(this.base.matrixWorld);
  }

  dispose(): void {
    this.base.removeFromParent();
    this.base.geometry.dispose();
    this.pod.geometry.dispose();
    this.mat.dispose();
  }
}
