import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { thumbMaterial } from './Look';

/**
 * T2-N17 · clip thumbnails: the clip rendered ONCE at copy time from a 3/4 view into a small render target, read back
 * into a 2D canvas → a data URL (the tray and the god menu strip show it). One shared render target / scene / camera.
 */
export class Thumbs {
  private rt: THREE.WebGLRenderTarget | null = null;
  private readonly scene = new THREE.Scene();
  private readonly cam = new THREE.PerspectiveCamera(32, 1, 0.5, 20000);
  readonly mat = thumbMaterial();
  private readonly mesh = new THREE.Mesh(new THREE.BufferGeometry(), this.mat);
  private buf: Uint8Array | null = null;
  private canvas: HTMLCanvasElement | null = null;
  readonly size = 128;

  constructor(private readonly ctx: GameContext) {
    this.mesh.frustumCulled = false;
    this.scene.add(this.mesh);
  }

  render(geo: THREE.BufferGeometry): string {
    try {
      const r = this.ctx.engine.renderer;
      const S = this.size;
      if (!this.rt) this.rt = new THREE.WebGLRenderTarget(S, S, { depthBuffer: true });
      if (!this.buf) this.buf = new Uint8Array(S * S * 4);
      if (!geo.boundingSphere) geo.computeBoundingSphere();
      const bs = geo.boundingSphere!;
      this.mesh.geometry = geo;
      const d = (bs.radius / Math.sin(THREE.MathUtils.degToRad(16))) * 1.02;
      this.cam.position.set(bs.center.x + d * 0.62, bs.center.y + d * 0.42, bs.center.z + d * 0.66);
      this.cam.near = Math.max(0.1, d - bs.radius * 1.5);
      this.cam.far = d + bs.radius * 1.5;
      this.cam.lookAt(bs.center);
      this.cam.updateProjectionMatrix();
      const prevT = r.getRenderTarget();
      const prevC = r.getClearColor(new THREE.Color());
      const prevA = r.getClearAlpha();
      const prevAuto = r.autoClear;
      r.setRenderTarget(this.rt);
      r.setClearColor(0x1c2433, 1);
      r.autoClear = true;
      r.clear();
      r.render(this.scene, this.cam);
      r.readRenderTargetPixels(this.rt, 0, 0, S, S, this.buf);
      r.setRenderTarget(prevT);
      r.setClearColor(prevC, prevA);
      r.autoClear = prevAuto;
      this.mesh.geometry = EMPTY;
      if (!this.canvas) {
        this.canvas = document.createElement('canvas');
        this.canvas.width = S;
        this.canvas.height = S;
      }
      const c2 = this.canvas.getContext('2d');
      if (!c2) return '';
      const img = c2.createImageData(S, S);
      // flip Y (GL rows are bottom-up)
      for (let y = 0; y < S; y++) img.data.set(this.buf.subarray((S - 1 - y) * S * 4, (S - y) * S * 4), y * S * 4);
      c2.putImageData(img, 0, 0);
      return this.canvas.toDataURL('image/png');
    } catch {
      return '';
    }
  }

  dispose(): void {
    this.rt?.dispose();
    this.rt = null;
    this.mat.dispose();
  }
}

const EMPTY = new THREE.BufferGeometry();
