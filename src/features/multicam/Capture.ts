import * as THREE from 'three';
import { cameraFollowers } from '../../camera/pip/followers';
import { reportError } from '../../core/debugOverlay';
import { poolTick } from '../../core/InstancedPool';
import type { GameContext } from '../../game/contracts';
import type { ExtraCam } from './Cam';

/**
 * FR-0028 · the film side of the extra cameras.
 *
 * 1. `shots()`: the tick the recorder just played (one simulation step, the game camera's frame already drawn) is drawn
 *    again once per extra camera, through the SAME render path (engine.render: post chain, grade, pools), by lending
 *    the game camera object each pose in turn. Nothing is stepped: no update, no physics, no sound. The sun's shadow
 *    map of the tick is reused. Each picture is read back in the same task and returned as a JPEG data URL.
 *
 * 2. Union culling. Terrain tiles, props, people, traffic, giants… are culled BY HAND against the game camera during
 *    update (THREE.Frustum tests in their own code), so another angle would look into holes. While extra cameras film,
 *    the three leaf tests of THREE.Frustum answer "in the game camera's view OR in an extra camera's view" outside
 *    renders; inside a render (three's own per-object culling, the shadow pass) they are exact again, for the camera
 *    being drawn. Off = the original functions run alone (one flag test of overhead).
 */
const MAX = 8;
const _pv = new THREE.Matrix4();
const _v = new THREE.Vector3();

type Test = (this: THREE.Frustum, a: never) => boolean;
const LEAVES = ['intersectsSphere', 'intersectsBox', 'containsPoint'] as const;

const wide = {
  /** Extra cameras are filming. */
  on: false,
  /** > 0 inside a render of the main scene. */
  drawing: 0,
  n: 0,
  extra: Array.from({ length: MAX }, () => new THREE.Frustum()),
  patched: false,
};

function patchFrustum(): void {
  if (wide.patched) return;
  wide.patched = true;
  const proto = THREE.Frustum.prototype as unknown as Record<string, Test>;
  for (const k of LEAVES) {
    const orig = proto[k];
    if (typeof orig !== 'function') continue;
    proto[k] = function (this: THREE.Frustum, a: never): boolean {
      if (orig.call(this, a)) return true;
      if (!wide.on || wide.drawing > 0) return false;
      const ex = wide.extra;
      for (let i = 0; i < wide.n; i++) if (ex[i] !== this && orig.call(ex[i], a)) return true;
      return false;
    };
  }
}

interface PassLike {
  enabled?: boolean;
  uniforms?: Record<string, { value: unknown }>;
}

export class Capture {
  /** A camera object of our own: projections for the event log and the cull frusta (never rendered). */
  private readonly probe = new THREE.PerspectiveCamera();
  private buf: { w: number; h: number; c: HTMLCanvasElement; x: CanvasRenderingContext2D; px: Uint8Array; img: ImageData } | null = null;
  private hooked = false;
  private readonly keepPos = new THREE.Vector3();
  private readonly keepQuat = new THREE.Quaternion();
  /** Renders made for extra cameras (agent state). */
  drawn = 0;
  lastMs = 0;

  constructor(private readonly ctx: GameContext) {}

  /** Per tick: the extra views the hand-made cullers must keep (`cams` = the ones with a pose). */
  setViews(cams: readonly ExtraCam[], on: boolean): void {
    wide.drawing = 0; // between renders by definition (a render that threw must not leave the union off)
    let n = 0;
    if (on) {
      patchFrustum();
      this.hookScene();
      const main = this.ctx.engine.camera;
      const p = this.probe;
      for (const c of cams) {
        if (!c.ok || n >= MAX) continue;
        // a wider lens and no far plane: the cullers ran before this tick's pose, and each has its own distance rules
        p.position.copy(c.pose.pos);
        p.quaternion.copy(c.pose.quat);
        p.fov = Math.min(160, c.pose.fov + 12);
        p.aspect = main.aspect;
        p.near = 0.05;
        p.far = 1e7;
        p.updateProjectionMatrix();
        p.updateMatrixWorld(true);
        _pv.multiplyMatrices(p.projectionMatrix, p.matrixWorldInverse);
        wide.extra[n++].setFromProjectionMatrix(_pv);
      }
    }
    wide.n = n;
    wide.on = n > 0;
    poolTick.everyRender = wide.on; // each render sorts the instanced bands for ITS camera
  }

  /** Inside a render of the main scene the tests are exact (the camera being drawn, the shadow camera). */
  private hookScene(): void {
    if (this.hooked) return;
    this.hooked = true;
    type Hook = (...a: unknown[]) => void;
    const s = this.ctx.engine.scene as unknown as { onBeforeRender: Hook; onAfterRender: Hook };
    const before = s.onBeforeRender;
    const after = s.onAfterRender;
    s.onBeforeRender = function (this: unknown, ...a: unknown[]) {
      wide.drawing++;
      before.apply(this, a);
    };
    s.onAfterRender = function (this: unknown, ...a: unknown[]) {
      after.apply(this, a);
      if (wide.drawing > 0) wide.drawing--;
    };
  }

  /** Where a LOCAL point is in each extra camera's frame (px, top-left origin; null = not in it). */
  project(cams: readonly ExtraCam[], local: THREE.Vector3, W: number, H: number): Record<string, [number, number] | null> | null {
    let out: Record<string, [number, number] | null> | null = null;
    const p = this.probe;
    const main = this.ctx.engine.camera;
    for (const c of cams) {
      if (!c.ok) continue;
      p.position.copy(c.pose.pos);
      p.quaternion.copy(c.pose.quat);
      p.fov = c.pose.fov;
      p.aspect = main.aspect;
      p.near = c.near;
      p.far = main.far;
      p.updateProjectionMatrix();
      p.updateMatrixWorld(true);
      _v.copy(local).project(p);
      const inside = _v.z > -1 && _v.z < 1 && Math.abs(_v.x) <= 1 && Math.abs(_v.y) <= 1;
      (out ??= {})[c.name] = inside ? [Math.round((_v.x * 0.5 + 0.5) * W), Math.round((0.5 - _v.y * 0.5) * H)] : null;
    }
    return out;
  }

  /**
   * Draw the current tick once per camera → JPEG data URLs by name. The game camera is put back exactly.
   * FR-0029: with `sink` the picture is not read here: sink(name) is called while it is on the canvas (the fast film
   * loop reads it into a pixel buffer), and nothing is returned for it.
   */
  shots(cams: readonly ExtraCam[], quality: number, sink?: (name: string) => void): Record<string, string> {
    const out: Record<string, string> = {};
    const e = this.ctx.engine;
    const cam = e.camera;
    const r = e.renderer;
    let any = false;
    for (const c of cams) if (c.ok) any = true;
    if (!any) return out;
    const t0 = performance.now();
    this.keepPos.copy(cam.position);
    this.keepQuat.copy(cam.quaternion);
    const fov = cam.fov, near = cam.near, far = cam.far;
    const calls = e.stats.calls, tris = e.stats.triangles;
    const shadow = r.shadowMap.autoUpdate;
    const followers = cameraFollowers();
    // screen-space passes are made for the game camera's frame (heat shimmer spots, god rays toward the sun, turbo
    // blur): an extra camera is drawn without them. No bloom chain (medium / low) = straight to the screen.
    const post = e.post as unknown as ({ composer?: unknown; heat?: PassLike; rays?: PassLike; turbo?: PassLike } & object) | null;
    const chain = !!post && 'composer' in post;
    const heatOn = post?.heat?.enabled, turboOn = post?.turbo?.enabled;
    const rays = post?.rays?.uniforms?.uStrength;
    const raysWas = rays?.value;
    // photo mode's real depth of field (High) is focused for the game camera: the extra pictures get its tilt-shift look
    const grade = (this.ctx.features.photomode as unknown as { grade?: { params?: { dof: boolean; tilt: boolean } } } | undefined)?.grade?.params;
    const dofWas = grade?.dof === true, tiltWas = grade?.tilt === true;
    try {
      r.shadowMap.autoUpdate = false;
      if (grade && dofWas) {
        grade.dof = false;
        grade.tilt = true;
      }
      if (chain && post) {
        if (post.heat && heatOn !== undefined) post.heat.enabled = false;
        if (post.turbo && turboOn !== undefined) post.turbo.enabled = false;
        if (rays) rays.value = 0;
      } else e.post = null;
      for (const c of cams) {
        if (!c.ok) continue;
        cam.position.copy(c.pose.pos);
        cam.quaternion.copy(c.pose.quat);
        cam.fov = c.pose.fov;
        cam.near = c.near;
        cam.updateProjectionMatrix();
        cam.updateMatrixWorld(true);
        // the ocean grid, rain / snow volume, lens drops… ride on the camera
        for (let i = 0; i < followers.length; i++) followers[i].apply(cam);
        e.render(0);
        if (sink) sink(c.name);
        else out[c.name] = this.grab(quality);
        this.drawn++;
      }
    } catch (err) {
      reportError('[multicam] an extra camera failed to draw', err);
    } finally {
      if (chain && post) {
        if (post.heat && heatOn !== undefined) post.heat.enabled = heatOn;
        if (post.turbo && turboOn !== undefined) post.turbo.enabled = turboOn;
        if (rays) rays.value = raysWas;
      } else e.post = post as typeof e.post;
      r.shadowMap.autoUpdate = shadow;
      if (grade && dofWas) {
        grade.dof = true;
        grade.tilt = tiltWas;
      }
      cam.position.copy(this.keepPos);
      cam.quaternion.copy(this.keepQuat);
      cam.fov = fov;
      cam.near = near;
      cam.far = far;
      cam.updateProjectionMatrix();
      cam.updateMatrixWorld(true);
      for (let i = 0; i < followers.length; i++) followers[i].apply(cam);
      e.stats.calls = calls;
      e.stats.triangles = tris;
      this.lastMs = performance.now() - t0;
    }
    return out;
  }

  /** The canvas as it is now → JPEG (read in the same task as the render, like gca.film.frame). */
  private grab(quality: number): string {
    const r = this.ctx.engine.renderer;
    r.setRenderTarget(null);
    const gl = r.getContext();
    const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight, row = w * 4;
    let f = this.buf;
    if (!f || f.w !== w || f.h !== h) {
      const c = document.createElement('canvas');
      c.width = w;
      c.height = h;
      const x = c.getContext('2d')!;
      f = this.buf = { w, h, c, x, px: new Uint8Array(w * h * 4), img: x.createImageData(w, h) };
    }
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, f.px);
    for (let y = 0; y < h; y++) f.img.data.set(f.px.subarray((h - 1 - y) * row, (h - y) * row), y * row);
    f.x.putImageData(f.img, 0, 0);
    return f.c.toDataURL('image/jpeg', quality);
  }

  dispose(): void {
    wide.on = false;
    wide.n = 0;
    wide.drawing = 0;
    poolTick.everyRender = false;
    this.buf = null;
  }
}
