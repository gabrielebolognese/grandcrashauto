import * as THREE from 'three';
import { setUpdateRange } from '../../core/nogc';
import type { GameContext } from '../../game/contracts';
import { GeoBuilder, box, M } from '../../world/props/GeoBuilder';
import { railMesh } from './material';
import type { Car } from './Train';
import type { WagonKind } from './types';
import { bogieGeo, WAGON_KINDS, WAGONS, wagonGeo } from './wagonGeo';

/**
 * R03 · Rolling stock drawing: ONE InstancedMesh per wagon kind (+ containers) and one for every bogie, all with the
 * shared rails material (one program). Rewritten every frame from the cars' render poses (LOCAL matrices; the group is
 * noOriginShift at the origin). Bogies only for cars within `bogieDist` of the camera; beyond `lodDist` a car is a
 * livery-coloured box in ONE shared far mesh (any kind). ≤ 11 draw calls.
 */

const CAP: Record<WagonKind, number> = { loco: 12, boxcar: 64, tank: 64, flat: 48, hopper: 48, coach: 40, expressHead: 12, express: 40, container: 96 };
const BOGIES = 300;
const FAR_CAP = 200;

/** Far LOD: unit box, y 0..1, livery-tinted sides, a dark roof stripe. */
function farBoxGeo(): THREE.BufferGeometry {
  const b = new GeoBuilder('prop', 0, 0);
  b.add(box(1, 0.86, 1), 0xffffff, { tint: 1, surf: 1 }, M(0, 0.43, 0));
  b.add(box(0.94, 0.14, 0.98), 0x9ea2a8, { surf: 2 }, M(0, 0.93, 0));
  return b.build();
}
const _sb = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3(1, 1, 1);
const _q = new THREE.Quaternion();

export class WagonRenderer {
  readonly group = new THREE.Group();
  private meshes = {} as Record<WagonKind, THREE.InstancedMesh>;
  private counts = {} as Record<WagonKind, number>;
  private bogies: THREE.InstancedMesh;
  private nb = 0;
  bogieDist = 320;
  /** Cars beyond this distance from the camera draw as far boxes (m). */
  lodDist = 700;
  private far: THREE.InstancedMesh;
  private nf = 0;
  private camX = 0;
  private camZ = 0;

  constructor(private ctx: GameContext) {
    this.group.name = 'rails.trains';
    this.group.userData.noOriginShift = true;
    this.group.userData.owner = 'rails';
    const shadows = !!ctx.quality.current.shadows;
    for (const k of WAGON_KINDS) {
      const m = railMesh(wagonGeo(k), CAP[k], `rails.${k}`);
      m.castShadow = shadows;
      m.receiveShadow = shadows;
      this.meshes[k] = m;
      this.counts[k] = 0;
      this.group.add(m);
    }
    this.bogies = railMesh(bogieGeo(), BOGIES, 'rails.bogies');
    this.bogies.castShadow = false;
    this.group.add(this.bogies);
    this.far = railMesh(farBoxGeo(), FAR_CAP, 'rails.far');
    this.far.castShadow = false;
    this.group.add(this.far);
  }

  /** All meshes (warm-up). */
  get all(): THREE.InstancedMesh[] {
    return [...WAGON_KINDS.map((k) => this.meshes[k]), this.bogies, this.far];
  }

  begin(): void {
    for (const k of WAGON_KINDS) this.counts[k] = 0;
    this.nb = 0;
    this.nf = 0;
    const c = this.ctx.engine.camera.position;
    this.camX = c.x;
    this.camZ = c.z;
  }

  /** One car at its render pose (+ its containers, + bogies when close). */
  car(c: Car): void {
    const dx = c.pos.x - this.camX, dz = c.pos.z - this.camZ;
    const d2 = dx * dx + dz * dz;
    if (d2 > this.lodDist * this.lodDist) {
      // far: one box per car (containers on a flat make it taller)
      if (this.nf >= FAR_CAP) return;
      const sp = c.spec;
      const h = c.kind === 'flat' && c.containers > 0 ? 1.52 + 2.59 : sp.h;
      _m.compose(c.pos, c.quat, _sb.set(sp.w, h, c.len));
      this.far.setMatrixAt(this.nf, _m);
      writeLive(this.far, this.nf++, c.kind === 'flat' && c.containers > 0 ? c.cColors[0] : c.color, c.char);
      return;
    }
    const mesh = this.meshes[c.kind];
    const i = this.counts[c.kind];
    if (i < CAP[c.kind]) {
      _m.compose(c.pos, c.quat, _s);
      mesh.setMatrixAt(i, _m);
      writeLive(mesh, i, c.color, c.char);
      this.counts[c.kind] = i + 1;
    }
    if (c.kind === 'flat' && c.containers > 0) {
      const cm = this.meshes.container;
      for (let k = 0; k < c.containers; k++) {
        const j = this.counts.container;
        if (j >= CAP.container) break;
        _p.set(0, 1.52, k === 0 ? 3.12 : -3.12);
        _m2.compose(_p, _q.identity(), _s);
        _m.compose(c.pos, c.quat, _s).multiply(_m2);
        cm.setMatrixAt(j, _m);
        writeLive(cm, j, c.cColors[k], c.char * 0.8);
        this.counts.container = j + 1;
      }
    }
    if (d2 < this.bogieDist * this.bogieDist && this.nb + 2 <= BOGIES) {
      _m.compose(c.bogA, c.qA, _s);
      this.bogies.setMatrixAt(this.nb, _m);
      writeLive(this.bogies, this.nb++, WHITE, c.char);
      _m.compose(c.bogB, c.qB, _s);
      this.bogies.setMatrixAt(this.nb, _m);
      writeLive(this.bogies, this.nb++, WHITE, c.char);
    }
  }

  /** A loose container (fell off, still drawn by us). */
  container(pos: THREE.Vector3, quat: THREE.Quaternion, color: THREE.Color, char: number): void {
    const j = this.counts.container;
    if (j >= CAP.container) return;
    _m.compose(pos, quat, _s);
    this.meshes.container.setMatrixAt(j, _m);
    writeLive(this.meshes.container, j, color, char);
    this.counts.container = j + 1;
  }

  end(): void {
    for (const k of WAGON_KINDS) {
      const m = this.meshes[k];
      const n = this.counts[k];
      m.count = n;
      m.visible = n > 0;
      if (n) {
        setUpdateRange(m.instanceMatrix, n * 16);
        setUpdateRange(m.geometry.getAttribute('aLive') as THREE.InstancedBufferAttribute, n * 4);
      }
    }
    this.far.count = this.nf;
    this.far.visible = this.nf > 0;
    if (this.nf) {
      setUpdateRange(this.far.instanceMatrix, this.nf * 16);
      setUpdateRange(this.far.geometry.getAttribute('aLive') as THREE.InstancedBufferAttribute, this.nf * 4);
    }
    this.bogies.count = this.nb;
    this.bogies.visible = this.nb > 0;
    if (this.nb) {
      setUpdateRange(this.bogies.instanceMatrix, this.nb * 16);
      setUpdateRange(this.bogies.geometry.getAttribute('aLive') as THREE.InstancedBufferAttribute, this.nb * 4);
    }
  }

  setShadows(on: boolean): void {
    for (const k of WAGON_KINDS) this.meshes[k].castShadow = this.meshes[k].receiveShadow = on;
  }

  dispose(): void {
    this.group.removeFromParent();
    for (const m of this.all) {
      m.geometry.dispose();
      m.dispose();
    }
  }
}

const WHITE = new THREE.Color(1, 1, 1);

function writeLive(mesh: THREE.InstancedMesh, i: number, c: THREE.Color, char: number): void {
  const a = mesh.geometry.getAttribute('aLive') as THREE.InstancedBufferAttribute;
  const arr = a.array as Float32Array;
  const o = i * 4;
  arr[o] = c.r;
  arr[o + 1] = c.g;
  arr[o + 2] = c.b;
  arr[o + 3] = char;
}

export { WAGONS };
