import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { PT } from './config';
import { mapPoint, relRot, side, twin, type Ring } from './Rings';
import type { RingMesh } from './RingMesh';

const _rel = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _n = new THREE.Vector3();
const _plane = new THREE.Plane();
const _clip = new THREE.Vector4();
const _q4 = new THREE.Vector4();
const _f = new THREE.Frustum();
const _m = new THREE.Matrix4();
const _sph = new THREE.Sphere();

/**
 * T2-N07 · the LIVE VIEW through a ring (postFx high, never on phones): the nearest on-screen open ring shows what
 * its twin sees. One shared render target (PT.viewSize²), a virtual camera = the main camera carried through the pair
 * (same lens), an oblique near plane on the exit disc, no shadow update, the discs hidden while it renders; ≤ viewHz.
 * The disc shader samples it in screen space (the virtual camera shares the main projection).
 */
export class PortalView {
  private rt: THREE.WebGLRenderTarget | null = null;
  private readonly cam = new THREE.PerspectiveCamera();
  private enabled = false;
  private t = 0;
  private live: Ring | null = null;
  private wasOn = false;
  private perfId = -1;
  active = false;

  constructor(
    private readonly ctx: GameContext,
    private readonly phone: boolean,
  ) {}

  init(): void {
    this.perfId = this.ctx.perf.id('portals.view');
    this.quality();
  }

  /** qualityChanged: on with postFx (high), off (and the target freed) otherwise. */
  quality(): void {
    const q = this.ctx.quality.current as unknown as { postFx?: boolean };
    this.enabled = !this.phone && PT.liveView && !!q.postFx;
    if (!this.enabled && this.rt) {
      this.rt.dispose();
      this.rt = null;
    }
  }

  /** The ring that shows the live view this frame (nearest on-screen open ring with an open twin), or null. */
  pick(rings: readonly Ring[]): Ring | null {
    this.live = null;
    if (!this.enabled || !PT.liveView) return null;
    const cam = this.ctx.engine.camera;
    cam.updateMatrixWorld();
    _m.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
    _f.setFromProjectionMatrix(_m);
    const cp = cam.getWorldPosition(_p);
    let best: Ring | null = null;
    let bd = Infinity;
    for (const r of rings) {
      const tw = twin(r);
      if (!tw || r.open < 0.6 || tw.open < 0.6 || r.openTo < 0.5) continue;
      _sph.center.copy(r.pos);
      _sph.radius = r.r;
      if (!_f.intersectsSphere(_sph)) continue;
      const d = cp.distanceTo(r.pos);
      if (d > PT.viewFar) continue;
      // edge-on discs show nothing worth a render
      if (Math.abs(side(r, cp.x, cp.y, cp.z)) < 0.5) continue;
      if (d < bd) {
        bd = d;
        best = r;
      }
    }
    this.live = best;
    return best;
  }

  render(realDt: number, _rings: readonly Ring[], mesh: RingMesh): void {
    const r = this.live;
    if (!r || !this.enabled) {
      this.idle(mesh);
      return;
    }
    const tw = twin(r);
    if (!tw) {
      this.idle(mesh);
      return;
    }
    this.t -= realDt;
    if (this.t > 0 && this.rt) return;
    this.t = 1 / Math.max(1, PT.viewHz);
    const ctx = this.ctx;
    const renderer = ctx.engine.renderer;
    const size = Math.max(64, Math.min(1024, PT.viewSize | 0));
    if (!this.rt || this.rt.width !== size) {
      this.rt?.dispose();
      this.rt = new THREE.WebGLRenderTarget(size, size, { type: THREE.HalfFloatType, depthBuffer: true });
      this.rt.texture.name = 'portals-view';
    }
    const main = ctx.engine.camera;
    const vc = this.cam;
    vc.fov = main.fov;
    vc.aspect = main.aspect;
    vc.near = main.near;
    vc.far = Math.min(main.far, PT.viewFar);
    vc.updateProjectionMatrix();
    // carry the camera through the pair
    relRot(r, tw, _rel);
    main.getWorldPosition(_p);
    const sCam = side(r, _p.x, _p.y, _p.z) >= 0 ? 1 : -1;
    mapPoint(r, tw, _p, _rel);
    vc.position.copy(_p);
    main.getWorldQuaternion(vc.quaternion);
    vc.quaternion.premultiply(_rel);
    vc.updateMatrixWorld(true);
    // oblique near plane on the exit disc: only what lies on the visible side of the twin
    _n.copy(tw.n).multiplyScalar(sCam);
    _plane.setFromNormalAndCoplanarPoint(_n, tw.pos);
    _plane.applyMatrix4(vc.matrixWorldInverse);
    _clip.set(_plane.normal.x, _plane.normal.y, _plane.normal.z, _plane.constant);
    const pm = vc.projectionMatrix;
    const e = pm.elements;
    _q4.set((Math.sign(_clip.x) + e[8]) / e[0], (Math.sign(_clip.y) + e[9]) / e[5], -1, (1 + e[10]) / e[14]);
    const k = 2 / _clip.dot(_q4);
    if (Number.isFinite(k)) {
      e[2] = _clip.x * k;
      e[6] = _clip.y * k;
      e[10] = _clip.z * k + 1;
      e[14] = _clip.w * k;
      vc.projectionMatrixInverse.copy(pm).invert();
    }
    const id = this.perfId;
    if (id >= 0) this.ctx.perf.begin(id);
    const disc = mesh.disc;
    const discVis = disc ? disc.visible : false;
    const prevRT = renderer.getRenderTarget();
    const sm = renderer.shadowMap.autoUpdate;
    const xr = renderer.xr.enabled;
    try {
      if (disc) disc.visible = false;
      renderer.shadowMap.autoUpdate = false;
      renderer.xr.enabled = false;
      renderer.setRenderTarget(this.rt);
      renderer.clear();
      renderer.render(ctx.engine.scene, vc);
    } finally {
      renderer.setRenderTarget(prevRT);
      renderer.shadowMap.autoUpdate = sm;
      renderer.xr.enabled = xr;
      if (disc) disc.visible = discVis;
      if (id >= 0) this.ctx.perf.end(id);
    }
    mesh.setView(this.rt.texture);
    this.active = true;
    this.wasOn = true;
  }

  idle(mesh: RingMesh): void {
    if (!this.wasOn) return;
    this.wasOn = false;
    this.active = false;
    mesh.setView(null);
  }

  shift(_dx: number, _dz: number): void {
    /* everything is derived from the rings each render */
  }

  dispose(): void {
    this.rt?.dispose();
    this.rt = null;
  }
}
