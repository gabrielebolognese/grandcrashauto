import * as THREE from 'three';
import type RAPIER from '@dimforge/rapier3d-compat';
import type { GameContext } from '../../game/contracts';
import { warmMaterials } from '../../core/warm';
import { JUNK } from './config';

/**
 * T6-N15 · The exploded view's drawing: thin white leader lines from each flying part to where it was bolted on
 * (anchors are chassis-relative: read from the frame body every frame, nothing cached in world space) and up to 24
 * (phone 10) part labels in a scoped DOM layer, like a technical drawing in the air. One LineSegments (1 draw), a
 * pooled label set; fades out over the view (REAL time: game time is slowed).
 */

interface Item {
  obj: THREE.Object3D;
  anchor: THREE.Vector3;
  name: string;
  mass: number;
}

const MAX = 160;
const _p = new THREE.Vector3();
const _a = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _rt = { x: 0, y: 0, z: 0 };
const _rq = { x: 0, y: 0, z: 0, w: 1 };

export class ExplodedOverlay {
  private lines: THREE.LineSegments;
  private pos: Float32Array;
  private mat: THREE.LineBasicMaterial;
  private items: Item[] = [];
  private body: RAPIER.RigidBody | null = null;
  private t = 0;
  private T = 1;
  private layer: HTMLDivElement | null = null;
  private labels: HTMLDivElement[] = [];
  private shown: number[] = [];
  private title: HTMLDivElement | null = null;

  constructor(private ctx: GameContext) {
    this.pos = new Float32Array(MAX * 6);
    const g = new THREE.BufferGeometry();
    const a = new THREE.BufferAttribute(this.pos, 3);
    a.setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('position', a);
    g.setDrawRange(0, 0);
    this.mat = new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.9, depthTest: false, depthWrite: false, toneMapped: false });
    this.lines = new THREE.LineSegments(g, this.mat);
    this.lines.frustumCulled = false;
    this.lines.renderOrder = 10;
    this.lines.visible = false;
    this.lines.name = 'junkworks.leaders';
    this.lines.userData.owner = 'junkworks';
    this.lines.userData.noOriginShift = true; // vertices are written in LOCAL coords every frame
  }

  init(): void {
    this.ctx.engine.scene.add(this.lines);
    warmMaterials(this.ctx, [{ material: this.mat, line: true }]);
    const layer = document.createElement('div');
    layer.className = 'jw-labels';
    const n = Math.max(JUNK.explodeLabels, JUNK.explodeLabelsPhone);
    for (let i = 0; i < n; i++) {
      const d = document.createElement('div');
      d.className = 'jw-label';
      d.style.display = 'none';
      layer.appendChild(d);
      this.labels.push(d);
    }
    const title = document.createElement('div');
    title.className = 'jw-title';
    layer.appendChild(title);
    this.title = title;
    document.body.appendChild(layer);
    this.layer = layer;
  }

  get running(): boolean {
    return this.t > 0;
  }

  start(body: RAPIER.RigidBody, items: Item[], info?: { name: string; parts: number; mass: number; bolts: number }): void {
    // the drawing's title block (bottom right): name, parts, mass, bolts
    if (this.title && info) {
      const t = this.title;
      t.textContent = '';
      const line = (cls: string, text: string) => {
        const d = document.createElement('div');
        d.className = cls;
        d.textContent = text;
        t.appendChild(d);
      };
      line('jw-t0', 'JUNKWORKS · EXPLODED VIEW');
      line('jw-t1', info.name.toUpperCase());
      line('jw-t2', `${info.parts} PARTS · ${info.mass >= 1000 ? (info.mass / 1000).toFixed(1) + ' T' : Math.round(info.mass) + ' KG'} · ${Math.round(info.bolts)} kN·s OF BOLTS`);
      line('jw-t3', `DRAWN BY YOU · SCALE 1:1 · SHEET 1 OF 1 · ${new Date().toISOString().slice(0, 10)}`);
    }
    this.body = body;
    this.items = items.slice(0, MAX);
    this.T = Math.max(0.3, JUNK.explodeHold + 0.6);
    this.t = this.T;
    this.lines.visible = true;
    // labels: the heaviest parts (phones: fewer)
    const phone = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
    const nL = Math.min(this.labels.length, phone ? JUNK.explodeLabelsPhone : JUNK.explodeLabels);
    const order = this.items.map((_, i) => i).sort((a, b) => this.items[b].mass - this.items[a].mass);
    this.shown = order.slice(0, nL);
    for (let k = 0; k < this.labels.length; k++) {
      const el = this.labels[k];
      if (k < this.shown.length) {
        el.textContent = this.items[this.shown[k]].name.toUpperCase();
        el.style.display = '';
        el.style.opacity = '0';
      } else el.style.display = 'none';
    }
    this.layer?.classList.add('is-on');
    if (this.layer) this.layer.style.opacity = '0';
  }

  clear(): void {
    this.t = 0;
    this.items.length = 0;
    this.body = null;
    this.lines.visible = false;
    for (const el of this.labels) el.style.display = 'none';
    this.layer?.classList.remove('is-on');
  }

  /** Every frame (real dt). */
  update(realDt: number): void {
    if (this.t <= 0) return;
    this.t -= realDt;
    const b = this.body;
    if (this.t <= 0 || !b || !this.ctx.physics.world.getRigidBody(b.handle)) {
      this.clear();
      return;
    }
    const k = this.t / this.T;
    const fadeIn = Math.min(1, (this.T - this.t) / 0.18);
    this.mat.opacity = 0.9 * Math.min(fadeIn, Math.min(1, k * 2.2));
    const t = b.translation(_rt);
    const r = b.rotation(_rq);
    _q.set(r.x, r.y, r.z, r.w);
    let n = 0;
    for (const it of this.items) {
      if (!it.obj.parent) continue;
      _a.copy(it.anchor).applyQuaternion(_q);
      const o = n * 6;
      this.pos[o] = _a.x + t.x;
      this.pos[o + 1] = _a.y + t.y;
      this.pos[o + 2] = _a.z + t.z;
      this.pos[o + 3] = it.obj.position.x;
      this.pos[o + 4] = it.obj.position.y;
      this.pos[o + 5] = it.obj.position.z;
      n++;
    }
    const g = this.lines.geometry;
    g.setDrawRange(0, n * 2);
    const attr = g.getAttribute('position') as THREE.BufferAttribute;
    attr.needsUpdate = true;
    // labels: projected next to their part
    const cam = this.ctx.engine.camera;
    const w = window.innerWidth, h = window.innerHeight;
    const op = String(Math.min(fadeIn, Math.min(1, k * 2.2)));
    if (this.layer) this.layer.style.opacity = op;
    for (let s = 0; s < this.shown.length; s++) {
      const it = this.items[this.shown[s]];
      const el = this.labels[s];
      if (!it || !it.obj.parent) {
        el.style.opacity = '0';
        continue;
      }
      _p.copy(it.obj.position).project(cam);
      if (_p.z > 1 || _p.z < -1) {
        el.style.opacity = '0';
        continue;
      }
      const x = (_p.x * 0.5 + 0.5) * w, y = (-_p.y * 0.5 + 0.5) * h;
      el.style.transform = `translate(${x.toFixed(0)}px, ${y.toFixed(0)}px)`;
      el.style.opacity = op;
    }
  }

  dispose(): void {
    this.lines.removeFromParent();
    this.lines.geometry.dispose();
    this.mat.dispose();
    this.layer?.remove();
  }
}
