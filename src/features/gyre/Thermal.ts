import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { warmMaterials } from '../../core/warm';
import type { WeaponTarget } from '../weapons/types';
import { GCFG } from './config';
import type { ThermalMode } from './types';

/**
 * T7-N06 · the thermal eye. A CSS `filter` on the WebGL canvas element itself (grayscale + contrast, + invert for
 * black-hot: never a backdrop-filter over it) and a heat layer drawn in the scene: ONE additive instanced billboard
 * mesh (≤ 400 blobs, 160 on phones, fog off, depth-tested) at the heat sources gathered at 10 Hz within 1.5 km of the
 * orbit centre: every X01 target that is not a building (traffic, parked and fleet cars, trucks, ships, sky planes,
 * helis, burning wrecks, flares, you), crowd spots (people), and blasts (a white flower that decays in 1.5 s, then a
 * hot ember patch for 25 s). A big blast flares the whole frame white for a beat. Off outside the 'gyre' mode.
 */

const VERT = /* glsl */ `
attribute vec4 aHeat; // x = world size, y = intensity, z = min pixels, w = unused
varying float vI;
varying vec2 vUv;
uniform float uPxK;
void main() {
  vec4 mv = modelViewMatrix * instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0);
  float d = max(1.0, -mv.z);
  float s = max(aHeat.x, aHeat.z * d * uPxK);
  mv.xy += position.xy * s;
  vI = aHeat.y;
  vUv = position.xy * 2.0;
  gl_Position = projectionMatrix * mv;
}`;
const FRAG = /* glsl */ `
varying float vI;
varying vec2 vUv;
uniform float uGain;
void main() {
  float r2 = dot(vUv, vUv);
  if (r2 > 1.0) discard;
  float a = exp(-r2 * 3.2) * vI * uGain;
  gl_FragColor = vec4(vec3(a), 1.0);
}`;

/** Heat of a target kind: blob size (m), intensity. */
const KIND_HEAT: Record<string, [number, number]> = {
  car: [3.2, 0.85], truck: [4.5, 0.9], person: [1.4, 0.8], animal: [1.6, 0.6], plane: [9, 1], heli: [6, 1], ship: [12, 0.7], creature: [6, 0.9], prop: [1.5, 0.3],
};

interface Flash {
  x: number;
  y: number;
  z: number;
  t: number;
  r: number;
}

const _m = new THREE.Matrix4();
const _list: WeaponTarget[] = [];
const _c = new THREE.Vector3();

export class Thermal {
  mode: ThermalMode = 'off';
  private mesh: THREE.InstancedMesh | null = null;
  private mat: THREE.ShaderMaterial | null = null;
  private heat: THREE.InstancedBufferAttribute | null = null;
  private cap: number;
  // gathered sources (LOCAL), extrapolated by velocity between gathers
  private n = 0;
  private sx: Float32Array;
  private sy: Float32Array;
  private sz: Float32Array;
  private svx: Float32Array;
  private svz: Float32Array;
  private ss: Float32Array;
  private si: Float32Array;
  private gatherT = 0;
  private sinceGather = 0;
  private flashes: Flash[] = [];
  private frameFlash = 0;
  private filterShown = '';
  private overlay: HTMLDivElement | null = null;
  private offs: (() => void)[] = [];

  constructor(private ctx: GameContext) {
    this.cap = ctx.quality.isMobile || ctx.quality.level === 'low' ? GCFG.blobsPhone : GCFG.blobsDesktop;
    const n = this.cap;
    this.sx = new Float32Array(n);
    this.sy = new Float32Array(n);
    this.sz = new Float32Array(n);
    this.svx = new Float32Array(n);
    this.svz = new Float32Array(n);
    this.ss = new Float32Array(n);
    this.si = new Float32Array(n);
    this.offs.push(
      ctx.events.on('originShift', (e) => {
        for (let i = 0; i < this.n; i++) {
          this.sx[i] -= e.delta.x;
          this.sz[i] -= e.delta.z;
        }
        for (const f of this.flashes) {
          f.x -= e.delta.x;
          f.z -= e.delta.z;
        }
      }),
      ctx.events.on('blast', (e) => this.flash(e.position, Math.max(6, e.fireball * 1.6), e.radius)),
      ctx.events.on('planeExplosion', (e) => this.flash(e.position, Math.max(10, e.radius), e.radius)),
    );
  }

  init(): void {
    const geo = new THREE.PlaneGeometry(1, 1);
    this.mat = new THREE.ShaderMaterial({
      vertexShader: VERT,
      fragmentShader: FRAG,
      uniforms: { uPxK: { value: 0.001 }, uGain: { value: 1 } },
      transparent: true,
      depthWrite: false,
      depthTest: true,
      blending: THREE.AdditiveBlending,
      fog: false,
    });
    const mesh = new THREE.InstancedMesh(geo, this.mat, this.cap);
    this.heat = new THREE.InstancedBufferAttribute(new Float32Array(this.cap * 4), 4);
    this.heat.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('aHeat', this.heat);
    mesh.count = 0;
    mesh.frustumCulled = false;
    mesh.visible = false;
    mesh.renderOrder = 5;
    mesh.userData.noOriginShift = true;
    mesh.userData.owner = 'gyre';
    mesh.name = 'gyre-heat';
    this.ctx.engine.scene.add(mesh);
    this.mesh = mesh;
    warmMaterials(this.ctx, [{ material: this.mat, instanced: true, geometry: geo }]);
  }

  private flash(p: THREE.Vector3, size: number, radius: number): void {
    if (this.mode === 'off') return;
    if (this.flashes.length >= 24) this.flashes.shift();
    this.flashes.push({ x: p.x, y: p.y, z: p.z, t: 0, r: size });
    // a big blast in view: the whole frame flares white for a beat
    if (radius >= 15) this.frameFlash = Math.min(1, this.frameFlash + Math.min(1, radius / 40));
  }

  set(mode: ThermalMode): void {
    this.mode = mode;
    if (mode === 'off') {
      this.flashes.length = 0;
      this.frameFlash = 0;
    }
    this.applyFilter(true);
  }

  private applyFilter(force = false): void {
    const el = this.ctx.engine.renderer.domElement as HTMLCanvasElement;
    let f = '';
    if (this.mode !== 'off') {
      const b = 0.9 + this.frameFlash * 1.4;
      f = `grayscale(1) contrast(1.6) brightness(${b.toFixed(2)})${this.mode === 'black' ? ' invert(1)' : ''}`;
    }
    if (f === this.filterShown && !force) return;
    this.filterShown = f;
    el.style.filter = f;
    // desktop high: scanlines + grain (pure CSS gradients, no filter on top of the canvas)
    const wantOverlay = this.mode !== 'off' && !this.ctx.quality.isMobile && this.ctx.quality.level === 'high';
    if (wantOverlay && !this.overlay) {
      const d = document.createElement('div');
      d.className = 'gy-scan fade-cine';
      document.body.appendChild(d);
      this.overlay = d;
    }
    if (this.overlay) this.overlay.style.display = wantOverlay ? '' : 'none';
  }

  /** Every frame while the gunship is yours. centre = LOCAL orbit centre. */
  update(dt: number, realDt: number, centre: THREE.Vector3, fovDeg: number): void {
    const mesh = this.mesh;
    if (!mesh || !this.heat || !this.mat) return;
    if (this.mode === 'off') {
      if (mesh.visible) mesh.visible = false;
      return;
    }
    if (this.frameFlash > 0) {
      this.frameFlash = Math.max(0, this.frameFlash - realDt * 2.2);
      this.applyFilter();
    }
    if ((this.gatherT -= realDt) <= 0) {
      this.gatherT = 0.1;
      this.gather(centre);
      this.sinceGather = 0;
    } else this.sinceGather += dt;
    this.c = 0;
    // blasts first (never dropped): the flower, then the ember patch
    for (let k = this.flashes.length - 1; k >= 0; k--) {
      const f = this.flashes[k];
      f.t += dt;
      if (f.t > 25) {
        this.flashes.splice(k, 1);
        continue;
      }
      if (f.t < 1.5) this.put(f.x, f.y, f.z, f.r * (1 + f.t * 1.2), 2.2 * (1 - f.t / 1.5) + 0.4, 10);
      this.put(f.x, f.y, f.z, f.r * 0.7, 0.55 * (1 - f.t / 25), 4);
    }
    const st = this.sinceGather;
    for (let i = 0; i < this.n; i++) this.put(this.sx[i] + this.svx[i] * st, this.sy[i], this.sz[i] + this.svz[i] * st, this.ss[i], this.si[i], 3);
    const c = this.c;
    mesh.count = c;
    mesh.visible = c > 0;
    if (c) {
      mesh.instanceMatrix.needsUpdate = true;
      this.heat.needsUpdate = true;
    }
    const H = (this.ctx.engine.renderer.domElement as HTMLCanvasElement).clientHeight || 720;
    this.mat.uniforms.uPxK.value = (2 * Math.tan((fovDeg * Math.PI) / 360)) / H;
  }

  private c = 0;
  private put(x: number, y: number, z: number, s: number, i: number, minPx: number): void {
    const c = this.c;
    if (c >= this.cap || !this.mesh || !this.heat) return;
    const e = _m.elements;
    e[12] = x;
    e[13] = y;
    e[14] = z;
    this.mesh.setMatrixAt(c, _m);
    const h = this.heat.array as Float32Array;
    h[c * 4] = s;
    h[c * 4 + 1] = i;
    h[c * 4 + 2] = minPx;
    this.c = c + 1;
  }

  private gather(centre: THREE.Vector3): void {
    const w = this.ctx.weapons;
    let n = 0;
    const cap = this.cap - 40; // room for the blasts
    const R = GCFG.heatR;
    if (w) {
      w.targets(centre, R, _list);
      for (const t of _list) {
        if (n >= cap) break;
        const kh = KIND_HEAT[t.kind];
        if (!kh || !t.alive()) continue;
        this.sx[n] = t.pos.x;
        this.sy[n] = t.pos.y + 0.6;
        this.sz[n] = t.pos.z;
        this.svx[n] = t.vel.x;
        this.svz[n] = t.vel.z;
        this.ss[n] = Math.max(kh[0], t.radius * 0.9);
        const moving = t.vel.lengthSq() > 4;
        this.si[n] = Math.min(1.4, kh[1] * (moving ? 1.15 : 0.75) + t.heat * 0.5);
        n++;
      }
      _list.length = 0;
    }
    // people: the crowds as clusters of small hot dots (seeded per spot)
    const spots = this.ctx.npcs.crowdSpots?.();
    if (spots) {
      for (const s of spots) {
        const dx = s.x - centre.x, dz = s.z - centre.z;
        if (dx * dx + dz * dz > R * R) continue;
        const k = Math.min(s.concert ? 24 : 8, s.count);
        let g = 0;
        try {
          g = this.ctx.world.groundHeightAt(s.x, s.z);
        } catch {
          g = 0;
        }
        for (let j = 0; j < k && n < cap; j++) {
          const a = j * 2.399 + s.x * 0.01, rr = 2 + Math.sqrt(j) * (s.concert ? 7 : 3);
          this.sx[n] = s.x + Math.cos(a) * rr;
          this.sy[n] = (Number.isFinite(g) ? g : 0) + 1;
          this.sz[n] = s.z + Math.sin(a) * rr;
          this.svx[n] = this.svz[n] = 0;
          this.ss[n] = 1.3;
          this.si[n] = 0.8;
          n++;
        }
      }
    }
    this.n = n;
    void _c;
  }

  dispose(): void {
    this.set('off');
    for (const o of this.offs) o();
    this.offs.length = 0;
    this.overlay?.remove();
    this.overlay = null;
    if (this.mesh) {
      this.mesh.removeFromParent();
      this.mesh.geometry.dispose();
      this.mesh.dispose();
    }
    this.mat?.dispose();
  }
}
