import * as THREE from 'three';
import type { CarBuild } from './CarBuild';
import { cloneBuild } from './CarBuild';
import type { CarDimensions, CarVisual, WheelVisual } from '../game/contracts';
import { SPECS } from './models/specs';
import { cubeGeo } from '../features/scrapyard/geo';
import { sharedStandard } from '../core/materials';

/**
 * T6-N01 · The CUBE CAR: what the scrapyard crusher makes of your car. A 1.3 m creased steel cube in the car's paint
 * with four wheels sticking out of its corners, still drivable, still with turbo (the build's perf is kept; mass × 0.8).
 * `cubeBuild(build)` marks a build (`body: 'cube'`, the original in `uncube`); CarFactory.create returns a CubeVisual
 * for it and PlayerVehicle.reset brings the original back. normalizeBuild drops both fields: never saved / in the garage.
 */

export const CUBE_EDGE = 1.3;
const CLEAR = 0.22;

export function cubeBuild(build: CarBuild): CarBuild {
  const src = build.body === 'cube' && build.uncube ? build.uncube : build;
  const b = cloneBuild(src);
  b.body = 'cube';
  b.uncube = cloneBuild(src);
  return b;
}

export function isCube(build: CarBuild | null | undefined): boolean {
  return !!build && build.body === 'cube';
}

const _c = new THREE.Color();
let tyreGeo: THREE.BufferGeometry | null = null;
let hubGeo: THREE.BufferGeometry | null = null;
let lampGeo: THREE.BufferGeometry | null = null;
const bodyGeos = new Map<number, THREE.BufferGeometry>();

function shared(): { tyre: THREE.BufferGeometry; hub: THREE.BufferGeometry; lamp: THREE.BufferGeometry } {
  if (!tyreGeo) {
    tyreGeo = new THREE.CylinderGeometry(1, 1, 1, 14, 1);
    tyreGeo.rotateZ(Math.PI / 2);
    hubGeo = new THREE.CylinderGeometry(0.62, 0.62, 1.04, 8, 1);
    hubGeo.rotateZ(Math.PI / 2);
    lampGeo = new THREE.BoxGeometry(0.26, 0.12, 0.06);
  }
  return { tyre: tyreGeo, hub: hubGeo!, lamp: lampGeo! };
}

export class CubeVisual implements CarVisual {
  readonly root = new THREE.Group();
  readonly dims: CarDimensions;
  readonly wheels: WheelVisual[] = [];
  readonly parts: Record<string, THREE.Object3D> = {};
  readonly exhaustPoints: THREE.Vector3[];
  readonly rearCorners: THREE.Vector3[];
  readonly headlightPoints: THREE.Vector3[];
  private readonly body: THREE.Mesh;
  private readonly geo: THREE.BufferGeometry;
  private readonly home: Float32Array;
  private readonly paint: THREE.MeshStandardMaterial;
  private readonly head: THREE.MeshStandardMaterial;
  private readonly tail: THREE.MeshStandardMaterial;
  private readonly base = new THREE.Color();
  private charred = 0;
  private lamp = 1;

  constructor(build: CarBuild) {
    const S = shared();
    const spec = SPECS[build.model] ?? SPECS.coupe;
    const e = CUBE_EDGE;
    const R = Math.max(0.28, spec.wheelR * [0.93, 1, 1.07][build.wheels.size ?? 1]);
    const wW = 0.26;
    const seed = (parseInt(build.paint.color.slice(1), 16) % 97) + 1;
    let base = bodyGeos.get(seed);
    if (!base) bodyGeos.set(seed, (base = cubeGeo(e, seed)));
    this.geo = base.clone();
    this.home = new Float32Array((this.geo.getAttribute('position') as THREE.BufferAttribute).array);
    this.paint = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.42, metalness: 0.45 });
    this.body = new THREE.Mesh(this.geo, this.paint);
    this.body.position.y = CLEAR + e / 2;
    this.body.castShadow = true;
    this.body.receiveShadow = true;
    this.root.add(this.body);
    const tyreMat = sharedStandard({ color: 0x18191b, roughness: 0.9, metalness: 0 });
    const hubMat = sharedStandard({ color: build.wheels.rimColor, roughness: 0.35, metalness: 0.7 });
    const hx = e / 2 + wW / 2 - 0.02;
    const hz = e / 2 - 0.04; // wheels at the corners, poking out front and back too: a longer wheelbase, fewer flips
    const pos: [number, number][] = [[hx, hz], [-hx, hz], [hx, -hz], [-hx, -hz]];
    const wheelPositions: THREE.Vector3[] = [];
    for (let i = 0; i < 4; i++) {
      const pivot = new THREE.Group();
      pivot.position.set(pos[i][0], R, pos[i][1]);
      const spin = new THREE.Group();
      const tyre = new THREE.Mesh(S.tyre, tyreMat);
      tyre.scale.set(wW, R, R);
      tyre.castShadow = true;
      const hub = new THREE.Mesh(S.hub, hubMat);
      hub.scale.set(wW, R, R);
      spin.add(tyre, hub);
      pivot.add(spin);
      this.root.add(pivot);
      this.wheels.push({ pivot, spin });
      wheelPositions.push(pivot.position.clone());
    }
    // lamps hanging on the crushed faces
    this.head = new THREE.MeshStandardMaterial({ color: 0xfff6e0, emissive: new THREE.Color(build.extras.headlightColor), emissiveIntensity: 0.4, roughness: 0.3 });
    this.tail = new THREE.MeshStandardMaterial({ color: 0x8a1a14, emissive: 0xff2a1a, emissiveIntensity: 0.3, roughness: 0.4 });
    const y = CLEAR + e * 0.62;
    for (const sx of [-1, 1]) {
      const h = new THREE.Mesh(S.lamp, this.head);
      h.position.set(sx * e * 0.3, y + (sx > 0 ? 0.04 : -0.05), e / 2 + 0.02);
      h.rotation.z = sx * 0.12;
      const t = new THREE.Mesh(S.lamp, this.tail);
      t.position.set(sx * e * 0.32, y - 0.1, -e / 2 - 0.02);
      this.root.add(h, t);
    }
    this.headlightPoints = [new THREE.Vector3(e * 0.3, y, e / 2 + 0.05), new THREE.Vector3(-e * 0.3, y, e / 2 + 0.05)];
    this.exhaustPoints = [new THREE.Vector3(e * 0.25, CLEAR + 0.12, -e / 2 - 0.05)];
    this.rearCorners = [new THREE.Vector3(e / 2, CLEAR + e, -e / 2), new THREE.Vector3(-e / 2, CLEAR + e, -e / 2)];
    this.dims = {
      wheelPositions,
      wheelRadius: R,
      wheelWidth: wW,
      halfExtents: new THREE.Vector3(e / 2, e / 2, e / 2),
      colliderOffset: new THREE.Vector3(0, CLEAR + e / 2, 0),
      mass: spec.mass * 0.8,
    };
    this.root.name = 'cubeCar';
    this.applyBuild(build);
  }

  applyBuild(build: CarBuild): void {
    this.base.set(build.paint.color);
    this.refreshColor();
    this.head.emissive.set(build.extras.headlightColor);
  }

  private refreshColor(): void {
    _c.copy(this.base).lerp(_c.setRGB(0.03, 0.03, 0.03), this.charred);
    this.paint.color.copy(_c);
  }

  setLights(s: { brake: boolean; reverse: boolean; headlights: boolean; underglow: boolean }): void {
    this.head.emissiveIntensity = (s.headlights ? 2.4 : 0.4) * this.lamp;
    this.tail.emissiveIntensity = (s.brake ? 2.2 : s.headlights ? 0.9 : 0.3) * this.lamp;
  }

  setLampLevel(k: number): void {
    this.lamp = k;
  }

  /** Dents push the creased faces further in (vertex positions near the point, along the direction). */
  dent(lp: THREE.Vector3, dir: THREE.Vector3, strength: number): void {
    this.push(lp, dir, Math.min(0.18, strength * 0.05), 0.55);
  }

  crumple(lp: THREE.Vector3, dir: THREE.Vector3, depth: number, radius: number): void {
    this.push(lp, dir, Math.min(0.25, depth * 0.4), Math.min(0.8, radius));
  }

  private push(lp: THREE.Vector3, dir: THREE.Vector3, d: number, r: number): void {
    const a = this.geo.getAttribute('position') as THREE.BufferAttribute;
    const arr = a.array as Float32Array;
    const oy = this.body.position.y;
    const r2 = r * r;
    for (let i = 0; i < arr.length; i += 3) {
      const dx = arr[i] - lp.x, dy = arr[i + 1] + oy - lp.y, dz = arr[i + 2] - lp.z;
      const q = dx * dx + dy * dy + dz * dz;
      if (q > r2) continue;
      const k = d * (1 - q / r2);
      arr[i] += dir.x * k;
      arr[i + 1] += dir.y * k;
      arr[i + 2] += dir.z * k;
    }
    a.needsUpdate = true;
    this.geo.computeVertexNormals();
  }

  setGlassDamage(_level: 0 | 1 | 2): void {
    /* no glass left in a cube */
  }

  setCharred(amount: number): void {
    this.charred = Math.max(0, Math.min(1, amount));
    this.refreshColor();
  }

  detachPart(_name: string): THREE.Object3D | null {
    return null;
  }

  resetDeform(): void {
    const a = this.geo.getAttribute('position') as THREE.BufferAttribute;
    (a.array as Float32Array).set(this.home);
    a.needsUpdate = true;
    this.geo.computeVertexNormals();
  }

  repair(): void {
    this.resetDeform();
    this.setCharred(0);
  }

  update(_dt: number): void {
    /* nothing animated */
  }

  dispose(): void {
    this.root.removeFromParent();
    this.geo.dispose();
    this.paint.dispose();
    this.head.dispose();
    this.tail.dispose();
  }
}
