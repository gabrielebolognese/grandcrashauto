import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { setUpdateRange } from '../../core/nogc';
import { warmMaterials } from '../../core/warm';

/** Points per polyline slot (a cable = up to 17 points, a loose strand ≤ 12). */
export const SLOT_PTS = 17;
const HOOKS = 64;

const _c = new THREE.Color();
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _p = new THREE.Vector3();

/**
 * T2-N09 · every cable and loose strand in ONE camera-facing ribbon mesh (1 draw call): fixed polyline slots of
 * SLOT_PTS points, 2 vertices each, rewritten LOCAL every frame (`noOriginShift`: the data are LOCAL already). Width =
 * max(cable radius, minPx on screen) so a 3 km cable stays a visible thread. Colours per vertex (braid / stripes /
 * heat). Hooks = one InstancedMesh of glowing rings facing the camera (1 draw).
 */
export class Ribbon {
  readonly mesh: THREE.Mesh;
  readonly hooks: THREE.InstancedMesh;
  private readonly geo: THREE.BufferGeometry;
  private readonly mat: THREE.MeshBasicMaterial;
  private readonly hookGeo: THREE.TorusGeometry;
  private readonly hookMat: THREE.MeshBasicMaterial;
  private readonly pos: Float32Array;
  private readonly col: Float32Array;
  private readonly posAttr: THREE.BufferAttribute;
  private readonly colAttr: THREE.BufferAttribute;
  private used = 0;
  private nHooks = 0;
  private readonly cam = new THREE.Vector3();
  private readonly camQ = new THREE.Quaternion();
  /** World metres per screen pixel at 1 m. */
  private pxK = 0.001;
  private now = 0;

  constructor(private readonly ctx: GameContext, readonly slots: number) {
    const nv = slots * SLOT_PTS * 2;
    this.pos = new Float32Array(nv * 3);
    this.col = new Float32Array(nv * 3);
    const idx = new Uint32Array(slots * (SLOT_PTS - 1) * 6);
    let k = 0;
    for (let s = 0; s < slots; s++) {
      for (let i = 0; i < SLOT_PTS - 1; i++) {
        const v0 = (s * SLOT_PTS + i) * 2;
        idx[k++] = v0;
        idx[k++] = v0 + 2;
        idx[k++] = v0 + 1;
        idx[k++] = v0 + 1;
        idx[k++] = v0 + 2;
        idx[k++] = v0 + 3;
      }
    }
    const g = new THREE.BufferGeometry();
    this.posAttr = new THREE.BufferAttribute(this.pos, 3).setUsage(THREE.DynamicDrawUsage);
    this.colAttr = new THREE.BufferAttribute(this.col, 3).setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('position', this.posAttr);
    g.setAttribute('color', this.colAttr);
    g.setIndex(new THREE.BufferAttribute(idx, 1));
    g.setDrawRange(0, 0);
    this.geo = g;
    this.mat = new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.DoubleSide });
    const m = new THREE.Mesh(g, this.mat);
    m.frustumCulled = false;
    m.renderOrder = 2;
    m.userData.noOriginShift = true;
    m.userData.owner = 'strings';
    m.visible = false;
    this.mesh = m;

    this.hookGeo = new THREE.TorusGeometry(1, 0.2, 6, 18);
    this.hookMat = new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.9, depthWrite: false });
    const h = new THREE.InstancedMesh(this.hookGeo, this.hookMat, HOOKS);
    h.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    h.setColorAt(0, _c.set(0xffffff));
    h.count = 0;
    h.frustumCulled = false;
    h.renderOrder = 3;
    h.userData.noOriginShift = true;
    h.userData.owner = 'strings';
    h.visible = false;
    this.hooks = h;
    ctx.engine.scene.add(m, h);
    warmMaterials(ctx, [
      { material: this.mat, geometry: g },
      { material: this.hookMat, instanced: 'color' },
    ]);
  }

  begin(): void {
    const cam = this.ctx.engine.camera;
    cam.getWorldPosition(this.cam);
    cam.getWorldQuaternion(this.camQ);
    const el = this.ctx.engine.renderer.domElement;
    const h = Math.max(200, el.clientHeight || el.height || 720);
    const fov = (cam as THREE.PerspectiveCamera).fov ?? 60;
    this.pxK = (2 * Math.tan((fov * Math.PI) / 360)) / h;
    this.now = performance.now() * 0.03;
    this.used = 0;
    this.nHooks = 0;
  }

  /**
   * One polyline: `pts` = n LOCAL points (xyz). r = radius (m), cA / cB = alternating colours every `stripe` points
   * (braid / stripes), heat 0..1 = white-hot tint, widthK scales the width (fading strands).
   */
  line(pts: Float32Array, n: number, r: number, cA: THREE.Color, cB: THREE.Color, stripe: number, heat: number, widthK: number): void {
    if (this.used >= this.slots || n < 2) return;
    const s = this.used++;
    const P = this.pos;
    const C = this.col;
    const minW = this.ctx.quality.level === 'low' ? 1.5 : 1;
    const cx = this.cam.x, cy = this.cam.y, cz = this.cam.z;
    let lx = 0, ly = 0, lz = 0;
    for (let i = 0; i < SLOT_PTS; i++) {
      const j = i < n ? i : n - 1;
      const o = j * 3;
      const x = pts[o], y = pts[o + 1], z = pts[o + 2];
      // tangent from the neighbours
      const a = (j > 0 ? j - 1 : 0) * 3;
      const b = (j < n - 1 ? j + 1 : n - 1) * 3;
      const tx = pts[b] - pts[a], ty = pts[b + 1] - pts[a + 1], tz = pts[b + 2] - pts[a + 2];
      const vx = cx - x, vy = cy - y, vz = cz - z;
      const dist = Math.sqrt(vx * vx + vy * vy + vz * vz) + 0.001;
      // side = tangent × view
      let sx = ty * vz - tz * vy, sy = tz * vx - tx * vz, sz = tx * vy - ty * vx;
      const sl = Math.sqrt(sx * sx + sy * sy + sz * sz);
      if (sl > 1e-9) {
        const w = Math.max(r, 0.5 * 2 * minW * this.pxK * dist) * widthK;
        sx = (sx / sl) * w;
        sy = (sy / sl) * w;
        sz = (sz / sl) * w;
        lx = sx;
        ly = sy;
        lz = sz;
      } else {
        sx = lx;
        sy = ly;
        sz = lz;
      }
      const v = ((s * SLOT_PTS + i) * 2) * 3;
      P[v] = x - sx;
      P[v + 1] = y - sy;
      P[v + 2] = z - sz;
      P[v + 3] = x + sx;
      P[v + 4] = y + sy;
      P[v + 5] = z + sz;
      const c = (((j / Math.max(1, stripe)) | 0) & 1) === 0 ? cA : cB;
      let rr = c.r, gg = c.g, bb = c.b;
      if (heat > 0) {
        // near the limit: orange → white-hot, flickering
        const h = Math.min(1, heat) * (0.75 + 0.25 * Math.sin(j * 1.7 + this.now));
        rr += (1.6 - rr) * h;
        gg += (0.9 - gg) * h * h;
        bb += (0.5 - bb) * h * h * h;
      }
      C[v] = C[v + 3] = rr;
      C[v + 1] = C[v + 4] = gg;
      C[v + 2] = C[v + 5] = bb;
    }
  }

  /** A ring at (x, y, z) facing the camera, `size` m (≥ a few px), colour hex. */
  hook(x: number, y: number, z: number, size: number, color: number): void {
    if (this.nHooks >= HOOKS) return;
    const d = len(this.cam.x - x, this.cam.y - y, this.cam.z - z);
    const S = Math.max(size, d * this.pxK * 9);
    _p.set(x, y, z);
    _s.set(S, S, S);
    _q.copy(this.camQ);
    _m.compose(_p, _q, _s);
    this.hooks.setMatrixAt(this.nHooks, _m);
    this.hooks.setColorAt(this.nHooks, _c.setHex(color));
    this.nHooks++;
  }

  end(): void {
    const n = this.used;
    this.geo.setDrawRange(0, n * (SLOT_PTS - 1) * 6);
    this.mesh.visible = n > 0;
    if (n > 0) {
      setUpdateRange(this.posAttr, n * SLOT_PTS * 6);
      setUpdateRange(this.colAttr, n * SLOT_PTS * 6);
    }
    const h = this.hooks;
    h.count = this.nHooks;
    h.visible = this.nHooks > 0;
    if (this.nHooks > 0) {
      setUpdateRange(h.instanceMatrix, this.nHooks * 16);
      if (h.instanceColor) setUpdateRange(h.instanceColor, this.nHooks * 3);
    }
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.hooks.removeFromParent();
    this.geo.dispose();
    this.mat.dispose();
    this.hookGeo.dispose();
    this.hookMat.dispose();
    this.hooks.dispose();
  }
}

function len(x: number, y: number, z: number): number {
  return Math.sqrt(x * x + y * y + z * z);
}
