import * as THREE from 'three';
import { CONFIG } from '../../config';
import { reportError } from '../../core/debugOverlay';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import { noiseFor } from '../../terrain/gen/noise';
import { fissureAt, traceFissure } from '../../terrain/gen/volcano';
import type { LavaContact } from './lava';

/**
 * B09 · fissure curtains (the destructive touch). A blast ≥ 20 m on a glowing fissure TEARS IT OPEN: along 300–1,000 m
 * of the crack a curtain of lava fountains 40–80 m high sprays for 20 s, igniting everything within 30 m (D01 'lava' +
 * D05 fire every 50 m along the crack: scatter melts and burns, props / cars / walkers catch), the slot brim-full of
 * lava (the contact burns what drives in). Look: a glowing ribbon whose top boils with fountains (1 draw call per
 * curtain, ≤ 2 at once) + ≤ 300 lava blobs arcing out of it and cooling from white-hot to dark red (1 draw call).
 * Low quality: no blobs beyond 2 km.
 */

const MAX_CURTAINS = 2;
const BLOBS = 300;
const DUR = 20;
const _p = new THREE.Vector3();

const RIB_VERT = /* glsl */ `
attribute vec2 aUV; // along (m), 0 bottom / 1 top
uniform float uT;
uniform float uH;
uniform float uAmp;
varying vec2 vUV;
varying float vH;
float fh(float u, float t) {
  float a = sin(u * 0.21 + t * 1.7) * 0.5 + 0.5;
  float b = sin(u * 0.057 - t * 0.9 + 1.3) * 0.5 + 0.5;
  float c = sin(u * 0.43 + t * 3.1 + sin(u * 0.03) * 4.0) * 0.5 + 0.5;
  return 0.35 + 0.35 * a * b + 0.3 * c * c;
}
void main() {
  vec3 p = position;
  float h = fh(aUV.x, uT) * uH * uAmp;
  p.y += aUV.y * h;
  vUV = aUV;
  vH = h;
  vec4 mv = modelViewMatrix * vec4(p, 1.0);
  gl_Position = projectionMatrix * mv;
}`;

const RIB_FRAG = /* glsl */ `
uniform float uT;
uniform float uAmp;
uniform float uNight;
varying vec2 vUV;
varying float vH;
float hh(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
float nn(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hh(i), hh(i + vec2(1.0, 0.0)), f.x), mix(hh(i + vec2(0.0, 1.0)), hh(i + vec2(1.0, 1.0)), f.x), f.y);
}
void main() {
  float v = vUV.y;
  // vertical jets: streaks rushing up, ragged spray at the top
  float jets = nn(vec2(vUV.x * 0.35, v * 3.0 - uT * 2.6)) * 0.65 + nn(vec2(vUV.x * 1.1 + 7.0, v * 6.0 - uT * 4.3)) * 0.35;
  float top = 1.0 - smoothstep(0.55, 1.0, v + (jets - 0.5) * 0.5);
  float a = top * (0.55 + 0.6 * jets) * uAmp;
  vec3 hot = mix(vec3(1.0, 0.86, 0.48), vec3(1.0, 0.42, 0.08), smoothstep(0.0, 0.5, v));
  vec3 col = mix(hot, vec3(0.55, 0.08, 0.02), smoothstep(0.5, 1.0, v));
  col *= 1.6 + 1.4 * uNight;
  gl_FragColor = vec4(col * a, 1.0);
}`;

const BLOB_VERT = /* glsl */ `
attribute vec4 aB; // centre (LOCAL), size
attribute float aHeat; // 1 white-hot → 0 dark
varying vec2 vUv;
varying float vHeat;
void main() {
  vUv = position.xy * 2.0;
  vHeat = aHeat;
  vec4 mv = modelViewMatrix * vec4(aB.xyz, 1.0);
  mv.xy += position.xy * aB.w;
  gl_Position = projectionMatrix * mv;
  if (aB.w <= 0.0) gl_Position = vec4(0.0, 0.0, -2.0, 1.0);
}`;

const BLOB_FRAG = /* glsl */ `
uniform float uNight;
varying vec2 vUv;
varying float vHeat;
void main() {
  float r2 = dot(vUv, vUv);
  if (r2 > 1.0) discard;
  float core = 1.0 - smoothstep(0.0, 1.0, r2);
  vec3 col = mix(vec3(0.6, 0.06, 0.01), mix(vec3(1.0, 0.45, 0.08), vec3(1.0, 0.92, 0.6), smoothstep(0.6, 1.0, vHeat)), smoothstep(0.0, 0.5, vHeat));
  col *= (0.9 + 2.0 * vHeat) * (1.3 + 1.2 * uNight);
  gl_FragColor = vec4(col * core, 1.0);
}`;

interface Curtain {
  /** ABSOLUTE crack polyline [x, z, …] and its ground heights */
  pts: number[];
  gy: Float64Array;
  len: number;
  t: number;
  H: number;
  mesh: THREE.Mesh;
  geo: THREE.BufferGeometry;
  uT: { value: number };
  uAmp: { value: number };
  /** ignition walk (one stop per frame, every 50 m) */
  ignK: number;
  ignRound: number;
  ignT: number;
  surf: { pts: number[]; minX: number; maxX: number; minZ: number; maxZ: number };
  emit: number;
}

export class FissureCurtains {
  readonly curtains: Curtain[] = [];
  private ribMat: THREE.ShaderMaterial;
  private blobMat: THREE.ShaderMaterial;
  private blobGeo: THREE.InstancedBufferGeometry;
  private blobMesh: THREE.Mesh;
  private aB: THREE.InstancedBufferAttribute;
  private aHeat: THREE.InstancedBufferAttribute;
  private bx = new Float64Array(BLOBS);
  private by = new Float64Array(BLOBS);
  private bz = new Float64Array(BLOBS);
  private vx = new Float32Array(BLOBS);
  private vy = new Float32Array(BLOBS);
  private vz = new Float32Array(BLOBS);
  private age = new Float32Array(BLOBS);
  private life = new Float32Array(BLOBS);
  private size = new Float32Array(BLOBS);
  private floor = new Float32Array(BLOBS);
  private alive = new Uint8Array(BLOBS);
  private next = 0;
  opened = 0;
  /** the uniforms shared by the ribbon program (per-curtain values swapped in onBeforeRender) */
  private readonly ribU = { uT: { value: 0 }, uH: { value: 60 }, uAmp: { value: 0 }, uNight: GLOBAL_UNIFORMS.uNight };

  constructor(
    private readonly ctx: GameContext,
    private readonly lava: LavaContact,
  ) {
    this.ribMat = new THREE.ShaderMaterial({
      name: 'volcanoes.curtain',
      uniforms: this.ribU,
      vertexShader: RIB_VERT,
      fragmentShader: RIB_FRAG,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
    });
    const quad = new THREE.PlaneGeometry(1, 1);
    const geo = new THREE.InstancedBufferGeometry();
    geo.index = quad.index;
    geo.setAttribute('position', quad.getAttribute('position'));
    this.aB = new THREE.InstancedBufferAttribute(new Float32Array(BLOBS * 4), 4);
    this.aHeat = new THREE.InstancedBufferAttribute(new Float32Array(BLOBS), 1);
    this.aB.setUsage(THREE.DynamicDrawUsage);
    this.aHeat.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('aB', this.aB);
    geo.setAttribute('aHeat', this.aHeat);
    geo.instanceCount = BLOBS;
    this.blobGeo = geo;
    this.blobMat = new THREE.ShaderMaterial({
      name: 'volcanoes.blobs',
      uniforms: { uNight: GLOBAL_UNIFORMS.uNight },
      vertexShader: BLOB_VERT,
      fragmentShader: BLOB_FRAG,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    this.blobMesh = new THREE.Mesh(geo, this.blobMat);
    this.blobMesh.name = 'volcanoes.blobs';
    this.blobMesh.frustumCulled = false;
    this.blobMesh.visible = false;
    this.blobMesh.userData.noOriginShift = true;
    this.blobMesh.userData.owner = 'volcanoes';
    ctx.engine.scene.add(this.blobMesh);
    const rg = new THREE.BufferGeometry();
    rg.setAttribute('position', new THREE.BufferAttribute(new Float32Array(9), 3));
    rg.setAttribute('aUV', new THREE.BufferAttribute(new Float32Array(6), 2));
    warmMaterials(ctx, [
      { material: this.ribMat, geometry: rg },
      { material: this.blobMat, geometry: geo },
    ]);
  }

  /** The nearest point of a glowing fissure within R m of an ABSOLUTE point (rings of probes), or null. */
  nearest(ax: number, az: number, R = 1500): { x: number; z: number } | null {
    const n = noiseFor(CONFIG.game.seed);
    for (let r = 0; r <= R; r += 60) {
      const steps = r === 0 ? 1 : Math.ceil((Math.PI * 2 * r) / 45);
      let best: { x: number; z: number } | null = null;
      let bd = Infinity;
      for (let s = 0; s < steps; s++) {
        const a = (s / steps) * Math.PI * 2;
        const x = ax + Math.cos(a) * r;
        const z = az + Math.sin(a) * r;
        const F = fissureAt(n, x, z);
        if (F.w < 0.5 || F.d > 40 || F.d >= bd) continue;
        bd = F.d;
        best = { x: x - F.gx * F.s, z: z - F.gz * F.s };
      }
      if (best) return best;
    }
    return null;
  }

  /**
   * Tear the fissure near an ABSOLUTE point open (len m of crack, centred on its nearest point). Returns a report or
   * 'error: …'. Refused while 2 curtains run or one already runs within 150 m.
   */
  open(ax: number, az: number, len: number, reach = 60): string {
    const ctx = this.ctx;
    if (this.curtains.length >= MAX_CURTAINS) return 'error: two curtains are already erupting';
    const pts = traceFissure(CONFIG.game.seed, ax, az, Math.max(300, Math.min(1000, len)), reach, 12);
    if (!pts) return 'error: no fissure here';
    for (const c of this.curtains) {
      const dx = c.pts[Math.floor(c.pts.length / 4) * 2] - pts[Math.floor(pts.length / 4) * 2];
      const dz = c.pts[Math.floor(c.pts.length / 4) * 2 + 1] - pts[Math.floor(pts.length / 4) * 2 + 1];
      if (dx * dx + dz * dz < 150 * 150) return 'error: this fissure is already open';
    }
    const off = ctx.origin.offset;
    const n = pts.length / 2;
    const gy = new Float64Array(n);
    const pos = new Float32Array(n * 2 * 3);
    const uv = new Float32Array(n * 2 * 2);
    const idx: number[] = [];
    let along = 0;
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (let i = 0; i < n; i++) {
      const x = pts[i * 2];
      const z = pts[i * 2 + 1];
      if (i > 0) along += Math.sqrt((x - pts[i * 2 - 2]) ** 2 + (z - pts[i * 2 - 1]) ** 2);
      const g = ctx.world.groundHeightAt(x - off.x, z - off.z);
      gy[i] = Number.isFinite(g) ? g : 0;
      const o = i * 6;
      pos[o] = x - off.x;
      pos[o + 1] = gy[i] - 2;
      pos[o + 2] = z - off.z;
      pos[o + 3] = x - off.x;
      pos[o + 4] = gy[i] - 1;
      pos[o + 5] = z - off.z;
      uv[i * 4] = along;
      uv[i * 4 + 1] = 0;
      uv[i * 4 + 2] = along;
      uv[i * 4 + 3] = 1;
      if (i > 0) {
        const a = (i - 1) * 2;
        idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
      }
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
      minZ = Math.min(minZ, z);
      maxZ = Math.max(maxZ, z);
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('aUV', new THREE.BufferAttribute(uv, 2));
    geo.setIndex(idx);
    geo.computeBoundingSphere();
    if (geo.boundingSphere) geo.boundingSphere.radius += 90;
    const uT = { value: 0 };
    const uAmp = { value: 0 };
    const H = 40 + Math.random() * 40;
    const mesh = new THREE.Mesh(geo, this.ribMat);
    mesh.name = 'volcanoes.curtain';
    mesh.userData.owner = 'volcanoes';
    mesh.renderOrder = 4;
    mesh.onBeforeRender = () => {
      this.ribU.uT.value = uT.value;
      this.ribU.uAmp.value = uAmp.value;
      this.ribU.uH.value = H;
      // two curtains share the program: force the upload for each
      this.ribMat.uniformsNeedUpdate = true;
    };
    ctx.engine.scene.add(mesh);
    const surf = { pts, minX, maxX, minZ, maxZ };
    this.lava.curtains.push(surf);
    const c: Curtain = { pts, gy, len: along, t: 0, H, mesh, geo, uT, uAmp, ignK: 0, ignRound: 0, ignT: 0, surf, emit: 0 };
    this.curtains.push(c);
    this.opened++;
    // the tear: a boom at its middle, the ground shakes, a slow beat when you are close
    const mid = Math.floor(n / 2);
    _p.set(pts[mid * 2] - off.x, gy[mid] + 2, pts[mid * 2 + 1] - off.z);
    try {
      ctx.damage?.apply({ position: _p, radius: 35, impulse: 260, kind: 'explosion', source: 'volcanoes.fissure', legacyEvent: true });
    } catch (err) {
      reportError('[volcanoes] fissure boom failed', err);
    }
    const cam = ctx.engine.camera.position;
    const dc = Math.sqrt((cam.x - _p.x) ** 2 + (cam.z - _p.z) ** 2);
    if (dc < 3000) ctx.cameraRig.shake(0.8 * (1 - dc / 3000), 2);
    if (dc < 1500) ctx.game.slowMo(0.45, 1.4);
    try {
      ctx.director?.request({ position: _p.clone(), kind: 'fissure', prefer: 'wide', duration: 5, radius: along * 0.5 });
    } catch {
      /* no director */
    }
    ctx.events.emit('toast', { text: `🌋 The fissure tears open: ${Math.round(along)} m of lava fountains`, ms: 2200 });
    return `fissure torn open: ${Math.round(along)} m of lava fountains ${Math.round(H)} m high for ${DUR} s (ignites everything within 30 m)`;
  }

  update(dt: number): void {
    const ctx = this.ctx;
    if (!this.curtains.length && !this.blobMesh.visible) return;
    const off = ctx.origin.offset;
    const cam = ctx.engine.camera.position;
    const low = ctx.quality.level === 'low';
    for (let i = this.curtains.length - 1; i >= 0; i--) {
      const c = this.curtains[i];
      c.t += dt;
      c.uT.value = c.t;
      c.uAmp.value = Math.min(1, c.t / 0.6) * (1 - Math.max(0, (c.t - (DUR - 3)) / 3));
      if (c.t >= DUR) {
        c.mesh.removeFromParent();
        c.geo.dispose();
        const k = this.lava.curtains.indexOf(c.surf);
        if (k >= 0) this.lava.curtains.splice(k, 1);
        this.curtains.splice(i, 1);
        continue;
      }
      if (dt <= 0) continue;
      // ignition: one stop per frame, every 50 m along the crack, 3 rounds (start, +6 s, +12 s)
      c.ignT -= dt;
      if (c.ignT <= 0 && c.ignRound < 3) {
        const step = Math.max(1, Math.round(50 / 12));
        const n = c.pts.length / 2;
        const k = c.ignK * step;
        if (k < n) {
          _p.set(c.pts[k * 2] - off.x, c.gy[k] + 1, c.pts[k * 2 + 1] - off.z);
          try {
            ctx.damage?.apply({ position: _p, radius: 30, impulse: 90, kind: 'lava', source: 'volcanoes.curtain', noDedupe: true });
          } catch (err) {
            reportError('[volcanoes] curtain damage failed', err);
          }
          if (c.ignRound === 0) ctx.fire?.ignite(_p, 30, 1);
          c.ignK++;
        } else {
          c.ignK = 0;
          c.ignRound++;
          c.ignT = 6;
        }
      }
      // lava blobs: ~45/s per curtain (half on low; none beyond 2 km on low)
      const n = c.pts.length / 2;
      const mid = Math.floor(n / 2);
      const dc = Math.sqrt((cam.x - (c.pts[mid * 2] - off.x)) ** 2 + (cam.z - (c.pts[mid * 2 + 1] - off.z)) ** 2);
      if (low && dc > 2000) continue;
      c.emit += dt * (low ? 22 : 45) * c.uAmp.value;
      while (c.emit >= 1) {
        c.emit -= 1;
        const k = Math.floor(Math.random() * n);
        this.spawnBlob(c.pts[k * 2], c.gy[k], c.pts[k * 2 + 1], c.H);
      }
    }
    // blobs: ballistic, cooling; they die on the ground
    let any = false;
    const P = this.aB.array as Float32Array;
    const Hh = this.aHeat.array as Float32Array;
    for (let i = 0; i < BLOBS; i++) {
      if (!this.alive[i]) {
        P[i * 4 + 3] = 0;
        continue;
      }
      const a = (this.age[i] += dt);
      this.vy[i] -= 9.8 * dt;
      this.bx[i] += this.vx[i] * dt;
      this.by[i] += this.vy[i] * dt;
      this.bz[i] += this.vz[i] * dt;
      if (a >= this.life[i] || (this.vy[i] < 0 && this.by[i] < this.floor[i])) {
        this.alive[i] = 0;
        P[i * 4 + 3] = 0;
        continue;
      }
      any = true;
      const t = a / this.life[i];
      P[i * 4] = this.bx[i] - off.x;
      P[i * 4 + 1] = this.by[i];
      P[i * 4 + 2] = this.bz[i] - off.z;
      P[i * 4 + 3] = this.size[i] * (1 - 0.35 * t);
      Hh[i] = 1 - t;
    }
    this.blobMesh.visible = any;
    if (any) {
      this.aB.needsUpdate = true;
      this.aHeat.needsUpdate = true;
    }
  }

  private spawnBlob(x: number, gy: number, z: number, H: number): void {
    const i = this.next;
    this.next = (this.next + 1) % BLOBS;
    const h = H * (0.5 + Math.random() * 0.7);
    const v = Math.sqrt(2 * 9.8 * h);
    this.bx[i] = x + (Math.random() - 0.5) * 6;
    this.by[i] = gy;
    this.bz[i] = z + (Math.random() - 0.5) * 6;
    this.vx[i] = (Math.random() - 0.5) * 9;
    this.vy[i] = v;
    this.vz[i] = (Math.random() - 0.5) * 9;
    this.age[i] = 0;
    this.life[i] = (2 * v) / 9.8 + 0.5;
    this.size[i] = 1.4 + Math.random() * 2.8;
    this.floor[i] = gy - 1;
    this.alive[i] = 1;
  }

  /** Every curtain closes (world restore / cleanup). */
  clear(): void {
    for (const c of this.curtains) {
      c.mesh.removeFromParent();
      c.geo.dispose();
      const k = this.lava.curtains.indexOf(c.surf);
      if (k >= 0) this.lava.curtains.splice(k, 1);
    }
    this.curtains.length = 0;
    this.alive.fill(0);
    this.blobMesh.visible = false;
  }

  dispose(): void {
    this.clear();
    this.blobMesh.removeFromParent();
    this.blobGeo.dispose();
    this.blobMat.dispose();
    this.ribMat.dispose();
  }
}
