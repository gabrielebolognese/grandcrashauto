import * as THREE from 'three';
import { CONFIG } from '../../config';
import { drawOwnerOf } from '../../core/drawAudit';
import type { GameContext } from '../../game/contracts';
import './perf.css';

/**
 * Z03 · `?xray` / `xray on`: the draw audit as a look. After every frame the main scene is drawn once more with every
 * object tinted by its draw-call owner (one translucent Lambert per owner, blended over the real frame), DOM labels
 * float over the 20 biggest owners ("traffic · 34 draws · 12k tris", 4 Hz), and big red boxes outline every mesh that
 * should have been instanced (the same geometry + material drawn ≥ CONFIG.perf.audit.instanceMin times as separate
 * meshes). Doubles the main-pass draws while on (debug only; shadows are not re-rendered). Owner: T1.
 */

type RBD = (camera: unknown, scene: unknown, geometry: THREE.BufferGeometry, material: THREE.Material, object: THREE.Object3D, group: unknown) => void;
type Renderer = THREE.WebGLRenderer & { renderBufferDirect: RBD };

const LABELS = 20;
const SAMPLE_S = 0.25;
const MAX_BOXES = 300;

interface OwnerAcc {
  draws: number;
  tris: number;
  x: number;
  y: number;
  z: number;
  n: number;
  color: THREE.Color;
}

let xray: XRay | null = null;

/** Turn the overlay on / off (created on first use). Returns the new state. */
export function setXray(ctx: GameContext, on: boolean): boolean {
  if (on) xray ??= new XRay(ctx);
  xray?.set(on);
  return !!xray?.on;
}

export function xrayOn(): boolean {
  return !!xray?.on;
}

/** Owner colour: a stable hue per owner name. */
function ownerColor(owner: string, out: THREE.Color): THREE.Color {
  let h = 2166136261;
  for (let i = 0; i < owner.length; i++) h = Math.imul(h ^ owner.charCodeAt(i), 16777619);
  const hue = ((h >>> 0) % 360) / 360;
  const light = owner.startsWith('untagged') ? 0.5 : 0.55;
  return out.setHSL(hue, owner.startsWith('untagged') ? 0 : 0.85, light);
}

class XRay {
  on = false;
  private tints = new Map<string, THREE.MeshLambertMaterial>();
  private owners = new WeakMap<THREE.Object3D, string>();
  private acc = new Map<string, OwnerAcc>();
  /** Sample frame: (geometry id, material id) of non-instanced draws → objects (instance-me outlines). */
  private pairs = new Map<string, THREE.Object3D[]>();
  private nextSample = 0;
  private sampling = false;
  private root: HTMLDivElement;
  private legend: HTMLDivElement;
  private labels: HTMLDivElement[] = [];
  private overlay = new THREE.Scene();
  private boxes: THREE.LineSegments;
  private boxPos: Float32Array;
  private v = new THREE.Vector3();
  private box = new THREE.Box3();
  private c = new THREE.Color();
  private mainDraws = 0;
  private flagged = 0;

  constructor(private ctx: GameContext) {
    this.root = document.createElement('div');
    this.root.className = 'xray-root';
    this.legend = document.createElement('div');
    this.legend.className = 'xray-legend';
    this.root.append(this.legend);
    for (let i = 0; i < LABELS; i++) {
      const l = document.createElement('div');
      l.className = 'xray-label';
      l.hidden = true;
      this.root.append(l);
      this.labels.push(l);
    }
    this.boxPos = new Float32Array(MAX_BOXES * 24 * 3);
    const g = new THREE.BufferGeometry();
    const attr = new THREE.BufferAttribute(this.boxPos, 3);
    attr.setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('position', attr);
    g.setDrawRange(0, 0);
    this.boxes = new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color: 0xff2a2a, depthTest: false, depthWrite: false, transparent: true, opacity: 0.95, toneMapped: false }));
    this.boxes.frustumCulled = false;
    this.boxes.renderOrder = 999;
    this.overlay.add(this.boxes);
  }

  set(on: boolean): void {
    if (on === this.on) return;
    this.on = on;
    const e = this.ctx.engine;
    if (on) {
      document.body.append(this.root);
      e.afterRender = this.render;
      this.nextSample = 0;
    } else {
      this.root.remove();
      if (e.afterRender === this.render) e.afterRender = null;
    }
  }

  private tint(owner: string, side: THREE.Side): THREE.Material {
    const key = side === THREE.FrontSide ? owner : `${owner}|${side}`;
    let m = this.tints.get(key);
    if (!m) {
      const col = ownerColor(owner, new THREE.Color());
      m = new THREE.MeshLambertMaterial({ color: col, emissive: col.clone().multiplyScalar(0.35), transparent: true, opacity: 0.62, depthWrite: true, toneMapped: false, side });
      this.tints.set(key, m);
    }
    return m;
  }

  private ownerOf(o: THREE.Object3D): string {
    let w = this.owners.get(o);
    if (w === undefined) {
      w = drawOwnerOf(o);
      this.owners.set(o, w);
    }
    return w;
  }

  /** engine.afterRender: the tinted pass (+ outlines), then labels on sample frames. */
  private render = (): void => {
    const e = this.ctx.engine;
    if (e.view.scene !== e.scene) return; // the garage has its own scene
    const r = e.renderer as Renderer;
    const scene = e.scene;
    const now = performance.now();
    this.sampling = now >= this.nextSample;
    if (this.sampling) {
      this.nextSample = now + SAMPLE_S * 1000;
      for (const a of this.acc.values()) {
        a.draws = 0;
        a.tris = 0;
        a.x = a.y = a.z = 0;
        a.n = 0;
      }
      this.pairs.clear();
      this.mainDraws = 0;
    }
    const prevAuto = r.autoClear;
    const prevShadow = r.shadowMap.autoUpdate;
    const prevTarget = r.getRenderTarget();
    const prevBg = scene.background;
    const prevSceneTarget = e.sceneTarget;
    const orig = r.renderBufferDirect;
    const info = r.info.render;
    const self = this;
    r.renderBufferDirect = function (this: unknown, camera, sc, geometry, material, object, group) {
      if (sc === null) return orig.call(this, camera, sc, geometry, material, object, group);
      const o = object as THREE.Object3D & { isSprite?: boolean; isPoints?: boolean; isInstancedMesh?: boolean; isBatchedMesh?: boolean };
      if ((material as THREE.ShaderMaterial).isShaderMaterial || o.isSprite || o.isPoints) return; // sky, custom shaders, particles: leave them
      const owner = self.ownerOf(object);
      const t0 = info.triangles;
      const c0 = info.calls;
      orig.call(this, camera, sc, geometry, self.tint(owner, material.side), object, group);
      if (self.sampling && info.calls !== c0) self.sample(owner, o, geometry, material, info.triangles - t0);
    };
    try {
      r.setRenderTarget(null);
      r.autoClear = false;
      r.shadowMap.autoUpdate = false;
      scene.background = null; // a colour background would force a clear
      r.clearDepth();
      r.render(scene, e.camera);
      if (this.sampling) this.fillBoxes();
      r.renderBufferDirect = orig;
      if (this.boxes.geometry.drawRange.count > 0) r.render(this.overlay, e.camera);
    } finally {
      r.renderBufferDirect = orig;
      r.autoClear = prevAuto;
      r.shadowMap.autoUpdate = prevShadow;
      scene.background = prevBg;
      r.setRenderTarget(prevTarget);
      e.sceneTarget = prevSceneTarget;
    }
    if (this.sampling) this.place();
  };

  private sample(owner: string, o: THREE.Object3D & { isInstancedMesh?: boolean; isBatchedMesh?: boolean }, geometry: THREE.BufferGeometry, material: THREE.Material, tris: number): void {
    this.mainDraws++;
    let a = this.acc.get(owner);
    if (!a) this.acc.set(owner, (a = { draws: 0, tris: 0, x: 0, y: 0, z: 0, n: 0, color: ownerColor(owner, new THREE.Color()) }));
    a.draws++;
    a.tris += tris;
    const bs = o.isInstancedMesh ? (o as THREE.InstancedMesh).boundingSphere : geometry.boundingSphere;
    const v = this.v;
    if (bs) v.copy(bs.center).applyMatrix4(o.matrixWorld);
    else v.setFromMatrixPosition(o.matrixWorld);
    a.x += v.x;
    a.y += v.y;
    a.z += v.z;
    a.n++;
    if (o.isInstancedMesh || o.isBatchedMesh) return;
    const k = `${geometry.id}:${material.id}`;
    let l = this.pairs.get(k);
    if (!l) this.pairs.set(k, (l = []));
    l.push(o);
  }

  /** Red boxes around every mesh of an instance-me group (sample frames). */
  private fillBoxes(): void {
    const min = CONFIG.perf.audit?.instanceMin ?? 4;
    const p = this.boxPos;
    let n = 0;
    let groups = 0;
    for (const l of this.pairs.values()) {
      if (l.length < min) continue;
      groups++;
      for (const o of l) {
        if (n >= MAX_BOXES) break;
        const g = (o as THREE.Mesh).geometry;
        if (!g) continue;
        if (!g.boundingBox) g.computeBoundingBox();
        const b = this.box.copy(g.boundingBox!).applyMatrix4(o.matrixWorld);
        const pad = 0.3 + 0.1 * Math.max(b.max.x - b.min.x, b.max.y - b.min.y, b.max.z - b.min.z);
        b.min.addScalar(-pad);
        b.max.addScalar(pad);
        writeBox(p, n * 72, b);
        n++;
      }
    }
    this.flagged = groups;
    const g = this.boxes.geometry;
    g.setDrawRange(0, n * 24);
    if (n > 0) g.attributes.position.needsUpdate = true;
  }

  /** Labels over the 20 biggest owners + the legend (sample frames). */
  private place(): void {
    const cam = this.ctx.engine.camera;
    const w = window.innerWidth;
    const h = window.innerHeight;
    const top = [...this.acc.entries()].filter(([, a]) => a.draws > 0).sort((a, b) => b[1].draws - a[1].draws || b[1].tris - a[1].tris).slice(0, LABELS);
    for (let i = 0; i < LABELS; i++) {
      const l = this.labels[i];
      const t = top[i];
      if (!t) {
        l.hidden = true;
        continue;
      }
      const [owner, a] = t;
      this.v.set(a.x / a.n, a.y / a.n, a.z / a.n).project(cam);
      if (this.v.z > 1 || this.v.z < -1 || Math.abs(this.v.x) > 1.1 || Math.abs(this.v.y) > 1.1) {
        // behind the camera / off screen: park it on the left edge, stacked
        this.v.set(-0.98, 0.7 - i * 0.07, 0);
      }
      const x = ((this.v.x + 1) / 2) * w;
      const y = ((1 - this.v.y) / 2) * h + (i % 3) * 14; // small stagger: owners sharing a centre don't overlap fully
      l.hidden = false;
      l.textContent = `${owner} · ${a.draws} draw${a.draws > 1 ? 's' : ''} · ${a.tris >= 1000 ? `${Math.round(a.tris / 1000)}k` : a.tris} tris`;
      l.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px) translate(-50%, -50%)`;
      l.style.borderColor = `#${a.color.getHexString()}`;
    }
    this.legend.textContent = `X-RAY · ${this.mainDraws} main draws tinted by owner · ${this.flagged ? `${this.flagged} red group${this.flagged > 1 ? 's' : ''} = instance me` : 'no instance-me groups in view'} · "xray off"`;
  }
}

/** The 12 edges of a box as 24 line vertices at p[o…]. */
function writeBox(p: Float32Array, o: number, b: THREE.Box3): void {
  const x0 = b.min.x, y0 = b.min.y, z0 = b.min.z, x1 = b.max.x, y1 = b.max.y, z1 = b.max.z;
  const E = [
    x0, y0, z0, x1, y0, z0, x1, y0, z0, x1, y0, z1, x1, y0, z1, x0, y0, z1, x0, y0, z1, x0, y0, z0,
    x0, y1, z0, x1, y1, z0, x1, y1, z0, x1, y1, z1, x1, y1, z1, x0, y1, z1, x0, y1, z1, x0, y1, z0,
    x0, y0, z0, x0, y1, z0, x1, y0, z0, x1, y1, z0, x1, y0, z1, x1, y1, z1, x0, y0, z1, x0, y1, z1,
  ];
  for (let i = 0; i < 72; i++) p[o + i] = E[i];
}
