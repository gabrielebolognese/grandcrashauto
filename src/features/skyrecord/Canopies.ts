import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { buildCanopyGeometry, makeCanopyMaterial } from '../skydive/Canopy';
import { setUpdateRange } from '../../core/nogc';
import { warmMaterials } from '../../core/warm';

const LINES = 8; // 4 risers per side (simplified suspension for the nearest few)
const ARC = 0.55; // = C07's half-arc
const _m = new THREE.Matrix4();
const _a = new THREE.Vector3();
const _h = new THREE.Vector3();
const _c = new THREE.Color();

/** Far LOD: 9 cells, a two-facet top + flat-ish bottom (72 tris), same vertex-colour layout as C07's (r stripe, g shade). */
function buildLow(span: number, chord: number): THREE.BufferGeometry {
  const R = span / 2 / ARC;
  const pos: number[] = [];
  const col: number[] = [];
  const P = (u: number, xc: number, h: number): number[] => {
    const th = u * ARC;
    return [(R + h) * Math.sin(th), (R + h) * Math.cos(th) - R, chord * (0.5 - xc)];
  };
  const quad = (a: number[], b: number[], c: number[], d: number[], stripe: number, shade: number) => {
    for (const v of [a, b, c, a, c, d]) {
      pos.push(v[0], v[1], v[2]);
      col.push(stripe, shade, 1);
    }
  };
  for (let c = 0; c < 9; c++) {
    const u0 = -1 + (2 * c) / 9, u1 = -1 + (2 * (c + 1)) / 9;
    const st = c % 2 === 0 ? 1 : 0;
    const LE0 = P(u0, 0, 0), LE1 = P(u1, 0, 0);
    const Q0 = P(u0, 0.28, chord * 0.14), Q1 = P(u1, 0.28, chord * 0.14);
    const TE0 = P(u0, 1, 0), TE1 = P(u1, 1, 0);
    const B0 = P(u0, 0.3, -chord * 0.04), B1 = P(u1, 0.3, -chord * 0.04);
    quad(LE0, LE1, Q1, Q0, st, 1);
    quad(Q0, Q1, TE1, TE0, st, 1);
    quad(LE0, B0, B1, LE1, st, 0.8);
    quad(B0, TE0, TE1, B1, st, 0.8);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  g.computeVertexNormals();
  g.computeBoundingSphere();
  return g;
}

/**
 * T8-N09 · the canopy field: TWO compacted InstancedMeshes (near = C07's ram-air geometry, far = a 72-triangle canopy;
 * both C07's 'sky-canopy-v1' material program) + ONE LineSegments for the nearest `lineCap` canopies = ≤ 3 draws, and
 * only the canopies in the sky are drawn (no zero-scale slots). The owner calls begin(), set() per canopy (colour per
 * call), sync(). LOCAL positions (noOriginShift: the owner's SoA is shifted).
 */
export class CanopyField {
  private readonly near: THREE.InstancedMesh;
  private readonly far: THREE.InstancedMesh;
  readonly lines: THREE.LineSegments;
  private readonly geoNear: THREE.BufferGeometry;
  private readonly geoFar: THREE.BufferGeometry;
  private readonly mat: THREE.MeshStandardMaterial;
  private readonly lineMat: THREE.LineBasicMaterial;
  private readonly linePos: Float32Array;
  private readonly attach = new Float32Array(LINES * 3);
  private readonly harness = new Float32Array(LINES * 3);
  private nNear = 0;
  private nFar = 0;
  private nLines = 0;
  private readonly lineCap: number;
  /** Near / far switch (m). */
  lodDist = 260;

  constructor(ctx: GameContext, readonly cap: number, span: number, chord: number, lineLen: number, lineCap: number) {
    this.lineCap = lineCap;
    this.geoNear = buildCanopyGeometry(span, chord);
    this.geoFar = buildLow(span, chord);
    this.mat = makeCanopyMaterial();
    this.mat.name = 'skyrecord.canopy';
    const mk = (g: THREE.BufferGeometry, name: string): THREE.InstancedMesh => {
      const m = new THREE.InstancedMesh(g, this.mat, cap);
      m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      m.setColorAt(0, _c.set(0xff7a6b));
      m.instanceColor!.setUsage(THREE.DynamicDrawUsage);
      m.count = 0;
      m.frustumCulled = false;
      m.castShadow = false; // hundreds of canopies: no shadow cost
      m.receiveShadow = false;
      m.userData.noOriginShift = true;
      m.userData.owner = 'skyrecord';
      m.name = name;
      m.visible = false;
      return m;
    };
    this.near = mk(this.geoNear, 'skyrecord-canopies');
    this.far = mk(this.geoFar, 'skyrecord-canopies-far');
    const hs = span * 0.42;
    let k = 0;
    for (const sx of [-1, 1])
      for (const [u, z] of [[1, 0.9], [1, -0.9], [0.45, 0.9], [0.45, -0.9]] as const) {
        this.attach.set([sx * hs * u, -0.35 - (1 - u) * 0.4, z * chord * 0.3], k * 3);
        this.harness.set([sx * 0.22, -lineLen, 0.05], k * 3);
        k++;
      }
    this.linePos = new Float32Array(lineCap * LINES * 2 * 3);
    const lg = new THREE.BufferGeometry();
    const attr = new THREE.BufferAttribute(this.linePos, 3);
    attr.setUsage(THREE.DynamicDrawUsage);
    lg.setAttribute('position', attr);
    lg.setDrawRange(0, 0);
    lg.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e7);
    this.lineMat = new THREE.LineBasicMaterial({ color: 0x3a3842, transparent: true, opacity: 0.6, depthWrite: false });
    this.lines = new THREE.LineSegments(lg, this.lineMat);
    this.lines.frustumCulled = false;
    this.lines.userData.noOriginShift = true;
    this.lines.userData.owner = 'skyrecord';
    this.lines.name = 'skyrecord-lines';
    this.lines.visible = false;
    ctx.engine.scene.add(this.near, this.far, this.lines);
    warmMaterials(ctx, [
      { material: this.mat, instanced: 'color', geometry: this.geoNear },
      { material: this.lineMat, line: true },
    ]);
  }

  begin(): void {
    this.nNear = this.nFar = this.nLines = 0;
  }

  /** One canopy this frame: top-centre LOCAL, rotation, scale, colour (sRGB hex), camera distance, draw its risers. */
  set(center: THREE.Vector3, q: THREE.Quaternion, scale: THREE.Vector3, color: number, dist: number, lines: boolean): void {
    const nearLod = dist < this.lodDist;
    const mesh = nearLod ? this.near : this.far;
    const i = nearLod ? this.nNear : this.nFar;
    if (i >= this.cap) return;
    if (nearLod) this.nNear++;
    else this.nFar++;
    _m.compose(center, q, scale);
    mesh.setMatrixAt(i, _m);
    mesh.setColorAt(i, _c.setHex(color));
    if (!lines || this.nLines >= this.lineCap) return;
    const lp = this.linePos;
    const o = this.nLines * LINES * 6;
    for (let l = 0; l < LINES; l++) {
      _a.fromArray(this.attach, l * 3).applyMatrix4(_m);
      _h.fromArray(this.harness, l * 3).applyQuaternion(q).add(center);
      lp[o + l * 6] = _a.x;
      lp[o + l * 6 + 1] = _a.y;
      lp[o + l * 6 + 2] = _a.z;
      lp[o + l * 6 + 3] = _h.x;
      lp[o + l * 6 + 4] = _h.y;
      lp[o + l * 6 + 5] = _h.z;
    }
    this.nLines++;
  }

  /** After the owner's sets: counts + uploads. */
  sync(): void {
    this.syncMesh(this.near, this.nNear);
    this.syncMesh(this.far, this.nFar);
    const g = this.lines.geometry;
    g.setDrawRange(0, this.nLines * LINES * 2);
    this.lines.visible = this.nLines > 0;
    if (this.nLines > 0) setUpdateRange(g.getAttribute('position') as THREE.BufferAttribute, this.nLines * LINES * 6);
  }

  private syncMesh(m: THREE.InstancedMesh, n: number): void {
    m.count = n;
    m.visible = n > 0;
    if (n > 0) {
      setUpdateRange(m.instanceMatrix, n * 16);
      setUpdateRange(m.instanceColor!, n * 3);
    }
  }

  /** Hide everything at once (record ended). */
  clear(): void {
    this.begin();
    this.sync();
  }

  dispose(): void {
    this.near.removeFromParent();
    this.far.removeFromParent();
    this.lines.removeFromParent();
    this.geoNear.dispose();
    this.geoFar.dispose();
    this.mat.dispose();
    this.lines.geometry.dispose();
    this.lineMat.dispose();
    this.near.dispose();
    this.far.dispose();
  }
}
