import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import { newWaterInfo } from '../../terrain/gen/water';
import { FAR_SQUASH_PARS, HAZE_AMOUNT_PARS, HORIZON_UNIFORMS } from '../../terrain/horizon';
import { WATER_COLORS } from '../../world/env/waterColors';
import type { AshPuffs } from './AshPuffs';
import { EC } from './config';

/**
 * E01-b · the flank slide's tsunami, LOCAL ADAPTER until E04 lands.
 * TODO(E04): replace with `ctx.features.tsunami.spawn({ x, z, A0 })` (EruptionSystem.tsunami already calls it when
 * present; this ring is only the stand-in so the island surprise works today).
 *
 * A ring of 128 azimuth samples leaves the source: each runs at c = clamp(√(g·depth)·speedK, 25, 140) m/s over the
 * water it is on (round-robin `terrain.waterInfo` probes), its amplitude A = A0·√(R0/r) × Green's shoaling
 * (d0/depth)^¼, capped at 0.8·depth + 4. A sample that reaches land breaks there (spray wall, D01 'flood', a boom)
 * and runs inland as a surge (run-up 2.8·A, ≤ 1.5 km) that shoves your car; samples blocked by islands leave a
 * shadow. Before a big front reaches the shore in front of you the sea pulls back (O01 `env.setWaterDip`). Drawn as
 * ONE dynamic ring strip (128 × 9 vertices, rebuilt per frame from the samples: a long gentle back, a steep front,
 * foam on the crest and on shoaling faces, palette water colours, far squash + haze like the terrain). ABSOLUTE
 * centre and landfall points (no origin bookkeeping; the mesh is noOriginShift).
 */

const N = 128;
const M = 9;
/** Cross-section: offsets from the crest (× width) and heights (× A). The back is long, the front steep. */
const PR = [-6, -4, -2.6, -1.5, -0.7, 0, 0.32, 0.75, 1.3];
const PH = [0, 0.06, 0.26, 0.62, 0.92, 1, 0.78, 0.32, 0];

const VS = /* glsl */ `
attribute vec3 aW; // profile height (0..1), foam, alpha
varying vec3 vW;
varying vec3 vWorld;
varying float vDist;
${FAR_SQUASH_PARS}
void main() {
  vW = aW;
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vWorld = wp.xyz;
  vec4 mv = viewMatrix * wp;
  vDist = length(mv.xyz);
  gl_Position = projectionMatrix * farSquash(mv);
}`;

const FS = /* glsl */ `
uniform vec3 uDeep;
uniform vec3 uMid;
uniform vec3 uShallow;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform float uNight;
uniform float uTime;
uniform vec3 uFogColor;
uniform float uFogFar;
uniform vec3 uOrigin;
varying vec3 vW;
varying vec3 vWorld;
varying float vDist;
${HAZE_AMOUNT_PARS}
float h2(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float n2(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(h2(i), h2(i + vec2(1, 0)), f.x), mix(h2(i + vec2(0, 1)), h2(i + vec2(1, 1)), f.x), f.y);
}
void main() {
  vec3 dx = dFdx(vWorld), dy = dFdy(vWorld);
  vec3 n = normalize(cross(dx, dy));
  if (n.y < 0.0) n = -n;
  vec3 V = normalize(cameraPosition - vWorld);
  float h = vW.x;
  float day = 1.0 - 0.8 * uNight;
  // body: deep at the foot, turquoise as the wall rises, the sun shining through the thin crest
  vec3 body = mix(uDeep, uMid, smoothstep(0.08, 0.85, h));
  body = mix(body, uShallow * 1.2, smoothstep(0.6, 0.97, h) * 0.55);
  float lam = max(0.0, dot(n, uSunDir));
  vec3 col = body * (0.45 + 0.75 * lam) * day;
  float fres = pow(1.0 - max(dot(n, V), 0.0), 4.0);
  col = mix(col, uFogColor * 1.05 * (0.35 + 0.65 * day), fres * 0.55);
  vec3 Hh = normalize(uSunDir + V);
  col += uSunColor * pow(max(dot(n, Hh), 0.0), 140.0) * 1.8 * day;
  // foam: the crest, streaky, + whatever the shoaling face throws up
  vec2 ap = (vWorld.xz + uOrigin.xz) * 0.03;
  float nz = n2(ap + vec2(uTime * 0.21, -uTime * 0.17)) * 0.6 + n2(ap * 3.3 - uTime * 0.4) * 0.4;
  float foam = smoothstep(0.8, 1.0, h + (nz - 0.5) * 0.3) * (0.55 + 0.45 * vW.y);
  foam = max(foam, smoothstep(0.35, 0.9, h) * vW.y * smoothstep(0.35, 0.75, nz));
  foam = clamp(foam, 0.0, 1.0);
  vec3 white = vec3(0.93, 0.96, 1.0) * (0.55 + 0.45 * lam) * (0.25 + 0.75 * day);
  col = mix(col, white, foam);
  float hz = hazeAmount(vDist, cameraPosition.y, vWorld.y, uFogFar);
  col = mix(col, uFogColor, hz);
  float a = smoothstep(0.0, 0.16, h) * vW.z;
  a = max(a, foam * vW.z);
  if (a < 0.01) discard;
  gl_FragColor = vec4(col, a);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

const rr = (a: number, b: number): number => a + Math.random() * (b - a);
const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _lv = { x: 0, y: 0, z: 0 };

export interface WaveStatus {
  on: boolean;
  t: number;
  A0: number;
  maxAmplitude: number;
  frontKm: number;
  open: number;
  surging: number;
  landfalls: number;
  pushed: number;
}

export class RingWave {
  readonly mesh: THREE.Mesh;
  private geo: THREE.BufferGeometry;
  private mat: THREE.ShaderMaterial;
  private pos: THREE.BufferAttribute;
  private aW: THREE.BufferAttribute;
  on = false;
  private t = 0;
  /** ABSOLUTE centre, still water level, source amplitude / depth. */
  private cx = 0;
  private cz = 0;
  private level = 0;
  private A0 = 0;
  private d0 = 60;
  private fadeAll = 1;
  // per sample
  private rg = new Float64Array(N);
  private A = new Float32Array(N);
  private c = new Float32Array(N);
  private depth = new Float32Array(N);
  private fade = new Float32Array(N);
  private state = new Uint8Array(N);
  private surge = new Float32Array(N);
  private sv0 = new Float32Array(N);
  private runMax = new Float32Array(N);
  private fxAcc = new Float32Array(N);
  private lx = new Float64Array(N);
  private lz = new Float64Array(N);
  private rr = 0;
  private gT = 0;
  private wi = newWaterInfo();
  private fxBudget = 0;
  private floodAcc = 0;
  private floodRR = 0;
  private boomT = 0;
  private dipSlot = -1;
  private dipOn = false;
  private directed = false;
  private maxA = 0;
  readonly stats = { landfalls: 0, pushed: 0, floods: 0 };

  constructor(private ctx: GameContext, private puffs: AshPuffs) {
    const g = (this.geo = new THREE.BufferGeometry());
    this.pos = new THREE.BufferAttribute(new Float32Array(N * M * 3), 3).setUsage(THREE.DynamicDrawUsage);
    this.aW = new THREE.BufferAttribute(new Float32Array(N * M * 3), 3).setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('position', this.pos);
    g.setAttribute('aW', this.aW);
    const idx: number[] = [];
    for (let i = 0; i < N; i++) {
      const i2 = (i + 1) % N;
      for (let j = 0; j < M - 1; j++) {
        const a = i * M + j, b = i2 * M + j, c = i * M + j + 1, d = i2 * M + j + 1;
        idx.push(a, b, c, b, d, c);
      }
    }
    g.setIndex(idx);
    g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e9);
    const G = GLOBAL_UNIFORMS;
    this.mat = new THREE.ShaderMaterial({
      name: 'eruption.wave',
      vertexShader: VS,
      fragmentShader: FS,
      transparent: true,
      depthWrite: true,
      side: THREE.DoubleSide,
      uniforms: {
        uDeep: { value: WATER_COLORS.deep },
        uMid: { value: WATER_COLORS.mid },
        uShallow: { value: WATER_COLORS.shallow },
        uSunDir: G.uSunDir,
        uSunColor: G.uSunColor,
        uNight: G.uNight,
        uTime: G.uTime,
        uFogColor: G.uFogColor,
        uFogFar: G.uFogFar,
        uOrigin: G.uOrigin,
        uTSquash: HORIZON_UNIFORMS.uTSquash,
        uTHaze: HORIZON_UNIFORMS.uTHaze,
        uHHaze: HORIZON_UNIFORMS.uHHaze,
      },
    });
    const m = (this.mesh = new THREE.Mesh(g, this.mat));
    m.name = 'eruption.wave';
    m.frustumCulled = false;
    m.renderOrder = -9; // right after the ocean (-10), before the particles over the sea
    m.visible = false;
    m.userData.noOriginShift = true;
  }

  init(): void {
    this.ctx.engine.scene.add(this.mesh);
    warmMaterials(this.ctx, [{ material: this.mat, geometry: this.geo }]);
  }

  /** Water depth (m) at an ABSOLUTE point on THIS wave's water (another body at another level = land). */
  private depthAt(ax: number, az: number): number {
    const off = this.ctx.origin.offset;
    try {
      const I = this.ctx.terrain?.waterInfo?.(ax - off.x, az - off.z, this.wi);
      if (!I || I.kind === 'none' || !(Math.abs(I.level - this.level) < 3)) return 0;
      return Math.max(0, I.depth);
    } catch {
      return 0;
    }
  }

  /** A wave from an ABSOLUTE point on the water (level = its still level), source amplitude A0 (m). */
  launch(ax: number, az: number, A0: number, level: number): boolean {
    this.clear();
    this.cx = ax;
    this.cz = az;
    this.level = level;
    const d0 = this.depthAt(ax, az);
    this.d0 = Math.max(8, d0 || 30);
    this.A0 = A0;
    this.t = 0;
    this.on = true;
    this.fadeAll = 1;
    this.directed = false;
    this.maxA = 0;
    this.stats.landfalls = this.stats.pushed = this.stats.floods = 0;
    const r0 = EC.wave.R0 * 0.35;
    for (let i = 0; i < N; i++) {
      const a = (i / N) * Math.PI * 2;
      this.rg[i] = r0;
      this.A[i] = A0 * 0.6;
      this.c[i] = EC.wave.cMin;
      this.depth[i] = this.d0;
      this.fade[i] = 0;
      this.surge[i] = 0;
      this.fxAcc[i] = 0;
      // samples that start on land (the island behind the source) never leave
      const d = this.depthAt(ax + Math.cos(a) * r0, az + Math.sin(a) * r0);
      this.state[i] = d > 0.6 ? 0 : 2;
      if (d > 0.6) this.depth[i] = d;
    }
    this.mesh.visible = true;
    return true;
  }

  private width(i: number): number {
    return Math.max(35, Math.min(220, 0.5 * this.depth[i] + 2.2 * this.A[i] + 20));
  }

  /** Wave height above the still water at an ABSOLUTE point (pumice rafts ride it). O(1). */
  heightAt(ax: number, az: number): number {
    if (!this.on) return 0;
    const x = ax - this.cx, z = az - this.cz;
    const rho = Math.sqrt(x * x + z * z);
    let a = Math.atan2(z, x);
    if (a < 0) a += Math.PI * 2;
    const i = Math.round((a / (Math.PI * 2)) * N) % N;
    if (this.state[i] === 2) return 0;
    const w = this.width(i);
    const f = (rho - this.rg[i]) / w;
    if (f < PR[0] || f > PR[M - 1]) return 0;
    let j = 0;
    while (j < M - 2 && PR[j + 1] < f) j++;
    const t = (f - PR[j]) / (PR[j + 1] - PR[j]);
    return this.A[i] * this.fade[i] * this.fadeAll * (PH[j] + (PH[j + 1] - PH[j]) * t);
  }

  status(): WaveStatus {
    let open = 0, surging = 0, front = 0;
    for (let i = 0; i < N; i++) {
      if (this.state[i] === 0) {
        open++;
        if (this.rg[i] > front) front = this.rg[i];
      } else if (this.state[i] === 1) surging++;
    }
    return {
      on: this.on,
      t: Math.round(this.t * 10) / 10,
      A0: Math.round(this.A0),
      maxAmplitude: Math.round(this.maxA * 10) / 10,
      frontKm: Math.round(front / 100) / 10,
      open,
      surging,
      landfalls: this.stats.landfalls,
      pushed: this.stats.pushed,
    };
  }

  update(dt: number): void {
    if (!this.on) return;
    if (dt > 0) {
      try {
        this.step(dt);
      } catch (err) {
        reportError('[eruption] wave failed', err);
        this.clear();
        return;
      }
    }
    if (this.on) this.draw();
  }

  private step(dt: number): void {
    const W = EC.wave;
    this.t += dt;
    // depth probes, round-robin (24 per frame: every sample ~ every 5 frames)
    for (let k = 0; k < 24; k++) {
      const i = this.rr;
      this.rr = (this.rr + 1) % N;
      if (this.state[i] !== 0) continue;
      const a = (i / N) * Math.PI * 2;
      const x = this.cx + Math.cos(a) * this.rg[i], z = this.cz + Math.sin(a) * this.rg[i];
      const d = this.depthAt(x, z);
      if (d <= 0.6) this.landfall(i, x, z);
      else this.depth[i] = d;
    }
    const off = this.ctx.origin.offset;
    const cam = this.ctx.engine.camera.position;
    const camX = cam.x + off.x, camZ = cam.z + off.z;
    this.fxBudget = Math.min(this.fxBudget + dt * 14 * this.q(), 6);
    this.gT += dt;
    const ground = this.gT >= 0.25;
    if (ground) this.gT = 0;
    let open = 0, surging = 0;
    for (let i = 0; i < N; i++) {
      const st = this.state[i];
      if (st === 2) {
        // keeps moving (no gap stretching across the ring), flat and invisible
        this.rg[i] += this.c[i] * dt;
        this.fade[i] = Math.max(0, this.fade[i] - dt / 1.2);
        continue;
      }
      if (st === 0) {
        const dep = this.depth[i];
        const c = Math.max(W.cMin, Math.min(W.cMax, Math.sqrt(9.81 * dep) * W.speedK));
        this.c[i] = c;
        this.rg[i] += c * dt;
        const r = this.rg[i];
        const shoal = Math.max(0.7, Math.min(2.4, Math.pow(this.d0 / Math.max(1, dep), 0.25)));
        const target = Math.min(this.A0 * Math.sqrt(W.R0 / Math.max(W.R0, r)) * shoal, 0.8 * dep + 4);
        this.A[i] += (target - this.A[i]) * Math.min(1, dt * 1.5);
        this.fade[i] = Math.min(1, this.fade[i] + dt / 0.8);
        if (this.A[i] > this.maxA) this.maxA = this.A[i];
        if (r > W.maxR) this.state[i] = 2;
        open++;
        continue;
      }
      // st === 1: broke on a shore, the surge runs inland
      surging++;
      this.rg[i] += this.c[i] * dt;
      this.fade[i] = Math.max(0, this.fade[i] - dt / 2.2);
      const left = 1 - this.surge[i] / Math.max(1, this.runMax[i]);
      const v = this.sv0[i] * left;
      const step = v * dt;
      this.surge[i] += step;
      const a = (i / N) * Math.PI * 2;
      const ux = Math.cos(a), uz = Math.sin(a);
      const fx = this.lx[i] + ux * this.surge[i], fz = this.lz[i] + uz * this.surge[i];
      const near = (fx - camX) ** 2 + (fz - camZ) ** 2 < 4000 * 4000;
      if (v < 2 || left <= 0) {
        this.state[i] = 2;
        continue;
      }
      if (near) {
        // the run-up stops where the ground climbs above it
        if (ground) {
          const g = this.groundAbs(fx, fz);
          if (g > this.level + EC.wave.runupK * this.A[i] * left + 1) {
            this.state[i] = 2;
            continue;
          }
        }
        // a white, dirty bore rolling inland
        this.fxAcc[i] += step;
        if (this.fxAcc[i] > 45 && this.fxBudget >= 1) {
          this.fxAcc[i] = 0;
          this.fxBudget -= 1;
          const g = this.groundAbs(fx, fz);
          const s = Math.max(18, this.A[i] * 2.2 * (0.4 + 0.6 * left));
          this.puffs.puff(fx - off.x, Math.max(g, this.level) + s * 0.3, fz - off.z, ux * v * 0.7, rr(2, 6), uz * v * 0.7, s, 3, rr(5, 8), 0.8, rr(0.08, 0.3), 0, 0.9, -2.5, 0.2);
        }
      }
    }
    // D01 'flood' along the surge fronts near the camera (≤ 6 / s, round-robin)
    this.floodAcc += dt * 6;
    let guard = N;
    while (this.floodAcc >= 1 && guard-- > 0) {
      const i = this.floodRR;
      this.floodRR = (this.floodRR + 1) % N;
      if (this.state[i] !== 1) continue;
      const a = (i / N) * Math.PI * 2;
      const fx = this.lx[i] + Math.cos(a) * this.surge[i], fz = this.lz[i] + Math.sin(a) * this.surge[i];
      if ((fx - camX) ** 2 + (fz - camZ) ** 2 > 3000 * 3000) continue;
      this.floodAcc -= 1;
      const left = 1 - this.surge[i] / Math.max(1, this.runMax[i]);
      _p.set(fx - off.x, this.groundAbs(fx, fz) + 2, fz - off.z);
      _v.set(Math.cos(a) * this.sv0[i] * left, 0, Math.sin(a) * this.sv0[i] * left);
      try {
        this.ctx.damage?.apply({ position: _p, radius: 25 + this.A[i] * 2, impulse: 6 + this.A[i] * 1.5, kind: 'flood', source: 'eruption.wave', velocity: _v, legacyEvent: false });
        this.stats.floods++;
      } catch (err) {
        reportError('[eruption] flood damage failed', err);
      }
    }
    if (this.floodAcc > 1) this.floodAcc = 1;
    this.boomT -= dt;
    this.pushPlayer(dt);
    if (EC.wave.drawdown) this.drawdown(camX, camZ);
    if (this.t > EC.wave.life - 6) this.fadeAll = Math.max(0, (EC.wave.life - this.t) / 6);
    if ((open === 0 && surging === 0) || this.t > EC.wave.life) this.clear();
  }

  /** A sample reached land: the wall breaks (spray, boom, D01) and becomes a surge running inland. */
  private landfall(i: number, x: number, z: number): void {
    const W = EC.wave;
    this.state[i] = 1;
    this.lx[i] = x;
    this.lz[i] = z;
    const A = this.A[i];
    this.surge[i] = 0;
    this.fxAcc[i] = 0;
    this.runMax[i] = Math.min(W.runupMax, 30 + A * W.runupK * 9);
    this.sv0[i] = Math.max(10, this.c[i] * 0.6);
    this.stats.landfalls++;
    if (A < 1.5) return;
    const off = this.ctx.origin.offset;
    const cam = this.ctx.engine.camera.position;
    const d = Math.sqrt((x - off.x - cam.x) ** 2 + (z - off.z - cam.z) ** 2);
    if (d > 6000 || this.fxBudget < 1) return;
    this.fxBudget -= 1;
    const a = (i / N) * Math.PI * 2;
    const ux = Math.cos(a), uz = Math.sin(a);
    const lx = x - off.x, lz = z - off.z;
    _p.set(lx, this.level, lz);
    _v.set(ux * this.c[i], this.c[i] * 0.4, uz * this.c[i]);
    try {
      this.ctx.fx.splash?.({ position: _p, velocity: _v, size: Math.max(10, Math.min(45, A * 1.4)) });
    } catch (err) {
      reportError('[eruption] wave splash failed', err);
    }
    // the breaking wall: spray thrown up the beach
    const s = Math.max(30, Math.min(220, A * 4));
    this.puffs.puff(lx, this.level + s * 0.35, lz, ux * this.c[i] * 0.5, 6 + A * 0.8, uz * this.c[i] * 0.5, s, 6, rr(8, 12), 0.85, 0.04, 0, 0.6, -4, 0.2);
    if (this.boomT <= 0 && d < 3500) {
      this.boomT = 0.5;
      this.ctx.events.emit('wonders.sfx', { kind: 'land', position: _p.clone(), size: Math.min(2400, 400 + A * 60) });
      this.ctx.events.emit('eruption.landfall', { position: _p.clone(), amplitude: A });
      if (d < 1500) this.ctx.cameraRig.shake(Math.min(0.6, 0.1 + A * 0.012), 1.2);
    }
  }

  /** Your car on the face of the wave / in the surge: thrown along with it like a toy. */
  private pushPlayer(dt: number): void {
    const ctx = this.ctx;
    if (ctx.game.mode !== 'car' || !ctx.vehicle.active) return;
    const b = ctx.vehicle.chassis;
    if (!b) return;
    const off = ctx.origin.offset;
    const p = ctx.vehicle.state.position;
    const ax = p.x + off.x - this.cx, az = p.z + off.z - this.cz;
    const rho = Math.sqrt(ax * ax + az * az);
    if (rho < 1) return;
    let a = Math.atan2(az, ax);
    if (a < 0) a += Math.PI * 2;
    const i = Math.round((a / (Math.PI * 2)) * N) % N;
    const ux = ax / rho, uz = az / rho;
    let v = 0, A = 0;
    if (this.state[i] === 0) {
      const w = this.width(i);
      const dr = rho - this.rg[i];
      if (dr < -w * 2.6 || dr > w * 0.4 || p.y > this.level + this.A[i] * 1.1 + 2) return;
      v = this.c[i];
      A = this.A[i];
    } else if (this.state[i] === 1) {
      const along = (p.x + off.x - this.lx[i]) * ux + (p.z + off.z - this.lz[i]) * uz;
      const left = 1 - this.surge[i] / Math.max(1, this.runMax[i]);
      if (along < -60 || along > this.surge[i] + 25) return;
      if (p.y > this.level + EC.wave.runupK * this.A[i] * Math.max(0.2, left) + 2) return;
      v = this.sv0[i] * left;
      A = this.A[i];
    } else return;
    if (v < 2) return;
    const m = b.mass();
    const lv = b.linvel(_lv);
    const vu = lv.x * ux + lv.z * uz;
    const dv = Math.max(0, Math.min(0.7 * v - vu, 16 * dt));
    const up = Math.min(7, 0.25 * A) * dt * 9.81 * (lv.y < 6 ? 1 : 0);
    if (dv <= 0 && up <= 0) return;
    b.applyImpulse({ x: ux * dv * m, y: up * m, z: uz * dv * m }, true);
    const tq = m * 1.6 * dt * Math.min(1, v / 40);
    b.applyTorqueImpulse({ x: -uz * tq * 3, y: (Math.random() - 0.5) * tq, z: ux * tq * 3 }, true);
    this.stats.pushed++;
  }

  /** E04's drawdown, cheap: the sea pulls back off the shore in front of you while a big front is on its way. */
  private drawdown(camX: number, camZ: number): void {
    const env = this.ctx.env;
    if (!env.setWaterDip) return;
    const x = camX - this.cx, z = camZ - this.cz;
    const rho = Math.sqrt(x * x + z * z);
    let want = 0;
    let eta = Infinity;
    if (rho > 1) {
      let a = Math.atan2(z, x);
      if (a < 0) a += Math.PI * 2;
      const i = Math.round((a / (Math.PI * 2)) * N) % N;
      if (this.state[i] === 0 && this.A[i] >= 5) {
        eta = (rho - this.rg[i]) / Math.max(1, this.c[i]);
        // only on a shore: shallow water or land under you
        if (eta > 0 && eta < 20 && this.depthAt(camX, camZ) < 15) want = 0.6 * this.A[i] * Math.max(0, Math.min(1, (20 - eta) / 10));
      }
    }
    if (want > 0.3) {
      const off = this.ctx.origin.offset;
      const ux = x / rho, uz = z / rho;
      // centred offshore of you (toward the wave): the waterline recedes, boats sit down on the sand
      this.dipSlot = env.setWaterDip(camX - ux * 320 - off.x, camZ - uz * 320 - off.z, 650, want, 0);
      this.dipOn = true;
      if (!this.directed && eta < 14) {
        this.directed = true;
        try {
          this.ctx.director?.request({ position: new THREE.Vector3(camX - ux * 400 - off.x, this.level + 10, camZ - uz * 400 - off.z), kind: 'tsunami', prefer: 'witness', duration: 6, predictedAt: eta, radius: 300, score: 8 });
        } catch {
          /* director */
        }
        this.ctx.events.emit('toast', { text: '🌊 The sea is pulling back… RUN', ms: 2600 });
      }
    } else if (this.dipOn) this.releaseDip();
  }

  private releaseDip(): void {
    if (this.dipOn && this.dipSlot >= 0) {
      try {
        this.ctx.env.setWaterDip?.(0, 0, 0, 0, this.dipSlot);
      } catch {
        /* env */
      }
    }
    this.dipOn = false;
    this.dipSlot = -1;
  }

  private draw(): void {
    const off = this.ctx.origin.offset;
    const P = this.pos.array as Float32Array;
    const Wv = this.aW.array as Float32Array;
    const lx = this.cx - off.x, lz = this.cz - off.z;
    const y0 = this.level + 0.35;
    const gf = this.fadeAll;
    for (let i = 0; i < N; i++) {
      const a = (i / N) * Math.PI * 2;
      const ca = Math.cos(a), sa = Math.sin(a);
      const r = this.rg[i];
      const amp = this.A[i] * this.fade[i] * gf;
      const w = this.width(i);
      const dep = Math.max(1, this.depth[i]);
      // foam: shoaling faces (A / depth), the chaotic source region, every broken sample
      const foam = Math.min(1, Math.max(0, (this.A[i] / dep - 0.12) * 3) + (r < 900 ? 0.7 * (1 - r / 900) : 0) + (this.state[i] === 1 ? 0.8 : 0));
      const alpha = (amp > 0.4 ? 1 : amp / 0.4) * gf;
      for (let j = 0; j < M; j++) {
        const rho = Math.max(r * 0.08, r + PR[j] * w);
        const o = (i * M + j) * 3;
        P[o] = lx + ca * rho;
        P[o + 1] = y0 + amp * PH[j];
        P[o + 2] = lz + sa * rho;
        Wv[o] = PH[j];
        Wv[o + 1] = foam;
        Wv[o + 2] = alpha;
      }
    }
    this.pos.needsUpdate = true;
    this.aW.needsUpdate = true;
  }

  private groundAbs(ax: number, az: number): number {
    const off = this.ctx.origin.offset;
    try {
      const g = this.ctx.world.groundHeightAt(ax - off.x, az - off.z);
      return Number.isFinite(g) ? g : 0;
    } catch {
      return 0;
    }
  }

  private q(): number {
    const Q = this.ctx.quality;
    return Math.max(0.3, Math.min(1, Q.current?.particleScale ?? 1)) * (Q.isMobile ? 0.6 : 1);
  }

  clear(): void {
    this.on = false;
    this.mesh.visible = false;
    this.releaseDip();
  }

  dispose(): void {
    this.clear();
    this.mesh.removeFromParent();
    this.geo.dispose();
    this.mat.dispose();
  }
}
