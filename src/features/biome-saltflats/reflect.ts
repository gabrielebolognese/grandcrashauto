import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { MIRROR_UNIFORMS } from '../../terrain/material';
import { CFG } from './config';

/**
 * B11 · The mirror's planar reflection. While the salt flats fill the view (camera biome weight > 0.3) and the main
 * pass runs through the post chain (so the reflection reuses the very same shader programs: no compile), the scene is
 * rendered a second time from the camera mirrored about the plane y = H0 (oblique near plane = the mirror, so nothing
 * below it), into a ½-res (high) / ¼-res (medium) HDR target, with ONLY the reflectable layer: the cumulus, vehicles,
 * planes, fx (fireballs, smoke, debris), the strip's gantries, giants / signal towers (owner allow-list in
 * CFG.reflect, tagged on a 1.5 s rescan; every light is tagged too so the light set and the programs stay identical).
 * The terrain's mirror branch samples it projectively (uReflectMat · world position + ripple), composited
 * premultiplied over the analytic sky. Low quality / no post / off the flats: uReflectOn = 0, zero cost.
 */

/** Layer of everything the mirror shows (not used by any other module: warm-up hides on 30, the garage uses 1). */
export const REFLECT_LAYER = 9;
const SKIP_NAME = /skid|shadow|decal|trail|warmup|saltflats\.road|fuelTrail|blob/i;

const _cam = new THREE.Vector3();
const _view = new THREE.Vector3();
const _look = new THREE.Vector3();
const _target = new THREE.Vector3();
const _rot = new THREE.Matrix4();
const _plane = new THREE.Plane();
const _clip = new THREE.Vector4();
const _q = new THREE.Vector4();
const _n = new THREE.Vector3(0, 1, 0);
const _mirrorPt = new THREE.Vector3();
const _clear = new THREE.Color();
const _size = new THREE.Vector2();

export class MirrorReflection {
  private rt: THREE.WebGLRenderTarget | null = null;
  private readonly cam = new THREE.PerspectiveCamera();
  private scanT = 0;
  private frame = 0;
  private readonly tagged: THREE.Object3D[] = [];
  private readonly roots: THREE.Object3D[] = [];
  private readonly taggedSet = new WeakSet<THREE.Object3D>();
  private ownersKey = '';
  private owners = new Set<string>();
  /** draw calls of the last reflection pass (not in renderer.info: Engine resets it before the main pass) */
  calls = 0;
  ms = 0;
  active = false;
  private readonly perfId: number;

  constructor(private ctx: GameContext) {
    this.cam.layers.set(REFLECT_LAYER);
    this.cam.matrixAutoUpdate = true;
    this.perfId = ctx.perf?.id ? ctx.perf.id('saltflats.reflect') : -1;
  }

  /** Per frame (after the camera rig): render the reflection when it is worth it, else switch the mirror to the sky. */
  update(dt: number, weight: number, level: number): void {
    const U = MIRROR_UNIFORMS;
    const ctx = this.ctx;
    const E = ctx.engine;
    const q = ctx.quality.level;
    const R = CFG.reflect;
    const camera = E.view.camera as THREE.PerspectiveCamera;
    const ok =
      q !== 'low' &&
      weight > R.minWeight &&
      E.view.scene === E.scene &&
      !!E.sceneTarget &&
      !!camera.isPerspectiveCamera &&
      camera.position.y > level + 0.05;
    if (!ok) {
      U.uReflectOn.value = 0;
      this.active = false;
      return;
    }
    this.scanT -= dt;
    if (this.scanT <= 0 || this.ownersKey !== (q === 'high' ? R.ownersHigh : R.ownersMedium)) {
      this.scanT = R.rescan;
      this.rescan(q === 'high' ? R.ownersHigh : R.ownersMedium);
    }
    this.frame++;
    if (q !== 'high' && R.everyMedium > 1 && this.frame % R.everyMedium !== 0 && this.active) return;
    const t0 = performance.now();
    if (this.perfId >= 0) ctx.perf.begin(this.perfId);
    try {
      this.render(camera, level, q === 'high' ? R.scaleHigh : R.scaleMedium);
      U.uReflectOn.value = Math.min(1, (weight - R.minWeight) / 0.1);
      this.active = true;
    } catch (err) {
      U.uReflectOn.value = 0;
      this.active = false;
      console.warn('[saltflats] reflection pass failed', err);
    }
    if (this.perfId >= 0) ctx.perf.end(this.perfId);
    this.ms += (performance.now() - t0 - this.ms) * 0.1;
  }

  /** Mirror the camera about y = level, oblique-clip at the plane, render the reflectable layer into the target. */
  private render(camera: THREE.PerspectiveCamera, level: number, scale: number): void {
    const E = this.ctx.engine;
    const r = E.renderer;
    r.getDrawingBufferSize(_size);
    const w = Math.max(64, Math.round(_size.x * scale));
    const h = Math.max(64, Math.round(_size.y * scale));
    if (!this.rt) {
      this.rt = new THREE.WebGLRenderTarget(w, h, { type: THREE.HalfFloatType, depthBuffer: true, stencilBuffer: false });
      this.rt.texture.name = 'saltflats.reflection';
      this.rt.texture.generateMipmaps = false;
      MIRROR_UNIFORMS.uReflectTex.value = this.rt.texture;
    } else if (this.rt.width !== w || this.rt.height !== h) this.rt.setSize(w, h);

    camera.updateMatrixWorld();
    // the reflected camera (three's Reflector construction): position, look target and up mirrored about the plane
    _mirrorPt.set(0, level, 0);
    _cam.setFromMatrixPosition(camera.matrixWorld);
    _mirrorPt.x = _cam.x;
    _mirrorPt.z = _cam.z;
    _rot.extractRotation(camera.matrixWorld);
    _view.subVectors(_mirrorPt, _cam).reflect(_n).negate().add(_mirrorPt);
    _look.set(0, 0, -1).applyMatrix4(_rot).add(_cam);
    _target.subVectors(_mirrorPt, _look).reflect(_n).negate().add(_mirrorPt);
    const vc = this.cam;
    vc.position.copy(_view);
    vc.up.set(0, 1, 0).applyMatrix4(_rot).reflect(_n);
    vc.lookAt(_target);
    vc.far = camera.far;
    vc.near = camera.near;
    vc.updateMatrixWorld();
    vc.projectionMatrix.copy(camera.projectionMatrix);
    vc.projectionMatrixInverse.copy(camera.projectionMatrixInverse);
    // texture matrix: LOCAL world → reflection uv (before the oblique clip: it only changes the depth row)
    const T = MIRROR_UNIFORMS.uReflectMat.value;
    T.set(0.5, 0, 0, 0.5, 0, 0.5, 0, 0.5, 0, 0, 0.5, 0.5, 0, 0, 0, 1);
    T.multiply(vc.projectionMatrix).multiply(vc.matrixWorldInverse);
    // oblique near plane = the mirror (Lengyel): nothing under the salt shows up
    _plane.setFromNormalAndCoplanarPoint(_n, _mirrorPt).applyMatrix4(vc.matrixWorldInverse);
    _clip.set(_plane.normal.x, _plane.normal.y, _plane.normal.z, _plane.constant);
    const P = vc.projectionMatrix.elements;
    _q.x = (Math.sign(_clip.x) + P[8]) / P[0];
    _q.y = (Math.sign(_clip.y) + P[9]) / P[5];
    _q.z = -1;
    _q.w = (1 + P[10]) / P[14];
    _clip.multiplyScalar(2 / _clip.dot(_q));
    P[2] = _clip.x;
    P[6] = _clip.y;
    P[10] = _clip.z + 1 - 0.003;
    P[14] = _clip.w;
    vc.projectionMatrixInverse.copy(vc.projectionMatrix).invert();

    // render: transparent clear, no shadow-map pass, no background
    const scene = E.scene;
    const prevTarget = r.getRenderTarget();
    const prevAuto = r.shadowMap.autoUpdate;
    const prevAlpha = r.getClearAlpha();
    r.getClearColor(_clear);
    const bg = scene.background;
    const calls0 = r.info.render.calls;
    // only the reflected subtrees need this frame's matrices (the main pass updates the whole scene right after)
    for (let i = 0; i < this.roots.length; i++) this.roots[i].updateMatrixWorld();
    const prevMwu = scene.matrixWorldAutoUpdate;
    scene.matrixWorldAutoUpdate = false;
    r.shadowMap.autoUpdate = false;
    scene.background = null;
    r.setRenderTarget(this.rt);
    r.setClearColor(0x000000, 0);
    r.clear(true, true, false);
    r.render(scene, vc);
    this.calls = r.info.render.calls - calls0;
    r.setRenderTarget(prevTarget);
    r.setClearColor(_clear, prevAlpha);
    scene.background = bg;
    scene.matrixWorldAutoUpdate = prevMwu;
    r.shadowMap.autoUpdate = prevAuto;
  }

  /** Tag every light + the allow-listed owners' renderables (+ the clouds, giants and signal towers) with the layer. */
  private rescan(ownersCsv: string): void {
    if (ownersCsv !== this.ownersKey) {
      this.ownersKey = ownersCsv;
      this.owners = new Set(ownersCsv.split(',').map((s) => s.trim()).filter(Boolean));
      this.untagAll();
    }
    const scene = this.ctx.engine.scene;
    const kids = scene.children;
    for (let i = 0; i < kids.length; i++) {
      const c = kids[i];
      const u = c.userData as { owner?: string; perfOwner?: string; noReflect?: boolean };
      if (u.noReflect) continue;
      const owner = u.owner ?? u.perfOwner ?? c.name;
      const all = this.owners.has(owner);
      c.traverse((o) => {
        if (this.taggedSet.has(o)) return;
        let want = (o as THREE.Light).isLight === true;
        if (!want) {
          const rend = (o as THREE.Mesh).isMesh || (o as THREE.Points).isPoints || (o as THREE.Sprite).isSprite;
          const n = o.name;
          if (rend && !SKIP_NAME.test(n)) {
            if (n === 'env.clouds') want = CFG.reflect.clouds;
            else if (all) want = true;
            else want = n.startsWith('terrain.giant') && !n.startsWith('terrain.giant.far');
          }
        }
        if (!want) return;
        o.layers.enable(REFLECT_LAYER);
        this.taggedSet.add(o);
        this.tagged.push(o);
      });
    }
    // top-level subtrees holding reflected renderables: their matrices are brought up to date before the pass
    this.roots.length = 0;
    for (const o of this.tagged) {
      if ((o as THREE.Light).isLight) continue;
      let top: THREE.Object3D = o;
      while (top.parent && top.parent !== scene) top = top.parent;
      if (top.parent === scene && !this.roots.includes(top)) this.roots.push(top);
    }
    // forget detached objects (keeps the list short; a re-attached object is tagged again)
    let j = 0;
    for (let i = 0; i < this.tagged.length; i++) {
      const o = this.tagged[i];
      if (o.parent) this.tagged[j++] = o;
      else {
        this.taggedSet.delete(o);
        o.layers.disable(REFLECT_LAYER);
      }
    }
    this.tagged.length = j;
  }

  private untagAll(): void {
    for (const o of this.tagged) {
      o.layers.disable(REFLECT_LAYER);
      this.taggedSet.delete(o);
    }
    this.tagged.length = 0;
    this.roots.length = 0;
  }

  dispose(): void {
    this.untagAll();
    MIRROR_UNIFORMS.uReflectOn.value = 0;
    if (MIRROR_UNIFORMS.uReflectTex.value === this.rt?.texture) MIRROR_UNIFORMS.uReflectTex.value = null;
    this.rt?.dispose();
    this.rt = null;
  }
}
