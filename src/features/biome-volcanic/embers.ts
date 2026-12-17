import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import { setUpdateRange } from '../../core/nogc';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import type { LavaContact } from './lava';

/**
 * B09-b · EMBERS AND HEAT over the lava. Random probes around the camera (30 / s, `LavaContact.surfaceAt`: lava
 * rivers, crater lakes, fissure slots, open curtains, E07 flows) collect up to 24 verified lava SPOTS (ABSOLUTE, they
 * expire after 6 s or beyond 450 m). Each spot breathes embers: sparks rising 2–6 m/s on a swirling updraft, white-hot
 * to red to dark, 2–5 s, brighter and thicker at night (× 3), now and then a lava bubble bursts a fountain of them.
 * ONE Points draw (additive, ≤ 700 by quality × particleScale), LOCAL positions (shifted on originShift).
 * The two spots nearest the camera also feed F01's heat-haze pass (`fx.heatHaze`, Medium+): the air over the river
 * wobbles; standing in it (a car sinking in lava) the whole view shimmers.
 */

declare module '../../game/contracts' {
  interface IFx {
    /** T3 hook (B09-b) → F01 heat haze: a hot-air source (LOCAL) born now, `life` s, radius r m, rising `rise` m/s. */
    heatHaze?(x: number, y: number, z: number, r: number, life: number, strength: number, rise: number): void;
  }
}

const CAP = 700;
const SPOTS = 24;
const SPOT_LIFE = 6;

const VERT = /* glsl */ `
attribute vec2 aData; // age 0..1, seed 0..1
uniform float uScale;
uniform float uTime;
varying vec3 vCol;
varying float vA;
void main() {
  float age = aData.x;
  float sd = aData.y;
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  float size = (0.16 + 0.22 * sd) * (1.0 - 0.45 * age);
  gl_PointSize = clamp(uScale * size / max(0.5, -mv.z), 1.0, 28.0);
  gl_Position = projectionMatrix * mv;
  vec3 hot = vec3(1.0, 0.86, 0.55);
  vec3 mid = vec3(1.0, 0.36, 0.06);
  vec3 cold = vec3(0.45, 0.04, 0.0);
  vCol = age < 0.35 ? mix(hot, mid, age / 0.35) : mix(mid, cold, (age - 0.35) / 0.65);
  float flick = 0.65 + 0.35 * sin(uTime * (18.0 + 14.0 * sd) + sd * 61.0);
  vA = smoothstep(0.0, 0.06, age) * (1.0 - smoothstep(0.55, 1.0, age)) * flick;
}
`;

const FRAG = /* glsl */ `
uniform float uI;
varying vec3 vCol;
varying float vA;
void main() {
  vec2 d = gl_PointCoord - 0.5;
  float r = dot(d, d) * 4.0;
  float a = max(0.0, 1.0 - r);
  a *= a;
  gl_FragColor = vec4(vCol * (a * vA * uI), 1.0);
}
`;

export class LavaEmbers {
  readonly points: THREE.Points;
  private readonly geo: THREE.BufferGeometry;
  private readonly mat: THREE.ShaderMaterial;
  private readonly pos = new Float32Array(CAP * 3);
  private readonly data = new Float32Array(CAP * 2);
  private readonly vel = new Float32Array(CAP * 3);
  private readonly age = new Float32Array(CAP);
  private readonly life = new Float32Array(CAP);
  private readonly posAttr: THREE.BufferAttribute;
  private readonly dataAttr: THREE.BufferAttribute;
  private n = 0;
  /** ABSOLUTE x, surface y, ABSOLUTE z, last confirmed (s on our clock) */
  private readonly spots = new Float64Array(SPOTS * 4);
  private spotN = 0;
  private clock = 0;
  private probeT = 0;
  private hazeT = 0;
  private emitAcc = 0;
  private unsub: (() => void) | null = null;
  bursts = 0;

  constructor(
    private readonly ctx: GameContext,
    private readonly lava: LavaContact,
  ) {
    this.geo = new THREE.BufferGeometry();
    this.posAttr = new THREE.BufferAttribute(this.pos, 3);
    this.posAttr.setUsage(THREE.DynamicDrawUsage);
    this.dataAttr = new THREE.BufferAttribute(this.data, 2);
    this.dataAttr.setUsage(THREE.DynamicDrawUsage);
    this.geo.setAttribute('position', this.posAttr);
    this.geo.setAttribute('aData', this.dataAttr);
    this.geo.setDrawRange(0, 0);
    this.mat = new THREE.ShaderMaterial({
      name: 'volcanoes.embers',
      vertexShader: VERT,
      fragmentShader: FRAG,
      uniforms: { uScale: { value: 400 }, uTime: { value: 0 }, uI: { value: 1 } },
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      fog: false,
    });
    this.points = new THREE.Points(this.geo, this.mat);
    this.points.name = 'volcanoes.embers';
    this.points.frustumCulled = false;
    this.points.visible = false;
    this.points.userData.noOriginShift = true;
    this.points.userData.owner = 'volcanoes';
    ctx.engine.scene.add(this.points);
    warmMaterials(ctx, [{ material: this.mat, points: true, geometry: this.geo }]);
    this.unsub = ctx.events.on('originShift', (e) => {
      const dx = e.delta.x;
      const dz = e.delta.z;
      for (let i = 0; i < this.n; i++) {
        this.pos[i * 3] -= dx;
        this.pos[i * 3 + 2] -= dz;
      }
    });
  }

  private cap(): number {
    const q = this.ctx.quality;
    const base = q.level === 'low' ? 180 : q.level === 'medium' ? 420 : CAP;
    return Math.max(40, Math.min(CAP, Math.round(base * Math.min(1.5, q.current.particleScale ?? 1))));
  }

  /** Spawn n embers around a LOCAL point (spread m horizontally), launched up at `up` m/s (+ `out` m/s outward). */
  emit(x: number, y: number, z: number, n: number, spread: number, up: number, out = 0): void {
    const cap = this.cap();
    for (let k = 0; k < n; k++) {
      let i = this.n;
      if (i >= cap) {
        // full: recycle a random old one
        i = (Math.random() * this.n) | 0;
      } else this.n++;
      const a = Math.random() * Math.PI * 2;
      const r = Math.sqrt(Math.random()) * spread;
      const ca = Math.cos(a);
      const sa = Math.sin(a);
      this.pos[i * 3] = x + ca * r;
      this.pos[i * 3 + 1] = y + Math.random() * 0.3;
      this.pos[i * 3 + 2] = z + sa * r;
      const o = out * (0.5 + Math.random());
      this.vel[i * 3] = ca * o + (Math.random() - 0.5) * 1.2;
      this.vel[i * 3 + 1] = up * (0.6 + Math.random() * 0.8);
      this.vel[i * 3 + 2] = sa * o + (Math.random() - 0.5) * 1.2;
      this.age[i] = 0;
      this.life[i] = 1.8 + Math.random() * 2.8;
      this.data[i * 2 + 1] = Math.random();
    }
  }

  private addSpot(ax: number, y: number, az: number): void {
    const S = this.spots;
    // already known nearby: refresh it
    for (let i = 0; i < this.spotN; i++) {
      const o = i * 4;
      const dx = S[o] - ax;
      const dz = S[o + 2] - az;
      if (dx * dx + dz * dz < 64) {
        S[o + 3] = this.clock;
        return;
      }
    }
    let i = this.spotN;
    if (i >= SPOTS) {
      // replace the stalest
      let best = Infinity;
      i = 0;
      for (let k = 0; k < SPOTS; k++) {
        if (S[k * 4 + 3] < best) {
          best = S[k * 4 + 3];
          i = k;
        }
      }
    } else this.spotN++;
    const o = i * 4;
    S[o] = ax;
    S[o + 1] = y;
    S[o + 2] = az;
    S[o + 3] = this.clock;
  }

  private dropSpot(i: number): void {
    const S = this.spots;
    const last = (this.spotN - 1) * 4;
    const o = i * 4;
    if (o !== last) for (let k = 0; k < 4; k++) S[o + k] = S[last + k];
    this.spotN--;
  }

  get spotCount(): number {
    return this.spotN;
  }

  get live(): number {
    return this.n;
  }

  update(dt: number, anyLava: boolean): void {
    const ctx = this.ctx;
    if (dt <= 0 && this.n === 0) return;
    this.clock += dt;
    const cam = ctx.engine.camera;
    const off = ctx.origin.offset;
    const cx = cam.position.x + off.x;
    const cz = cam.position.z + off.z;
    const night = GLOBAL_UNIFORMS.uNight.value;
    // probes: 6 every 0.2 s, half close to the camera, half out to 320 m
    this.probeT -= dt;
    if (anyLava && this.probeT <= 0) {
      this.probeT = 0.2;
      try {
        for (let k = 0; k < 6; k++) {
          const a = Math.random() * Math.PI * 2;
          const r = k < 3 ? 6 + Math.random() * 90 : 40 + Math.random() * 280;
          const ax = cx + Math.cos(a) * r;
          const az = cz + Math.sin(a) * r;
          const s = this.lava.surfaceAt(ax, az, true);
          if (s !== null && Math.abs(s - cam.position.y) < 600) this.addSpot(ax, s, az);
        }
      } catch (err) {
        reportError('[volcanoes] ember probes failed', err);
        this.probeT = 5;
      }
    }
    // expire spots (old / far)
    const S = this.spots;
    for (let i = 0; i < this.spotN; ) {
      const o = i * 4;
      const dx = S[o] - cx;
      const dz = S[o + 2] - cz;
      if (!anyLava || this.clock - S[o + 3] > SPOT_LIFE || dx * dx + dz * dz > 450 * 450) this.dropSpot(i);
      else i++;
    }
    // emission: ~10 / s per spot by day, ~30 at night (× particleScale through the cap), bubble bursts
    if (this.spotN > 0 && dt > 0) {
      const ps = Math.min(1.5, ctx.quality.current.particleScale ?? 1);
      this.emitAcc += dt * this.spotN * (8 + 24 * night) * ps;
      let guard = 64;
      while (this.emitAcc >= 1 && guard-- > 0) {
        this.emitAcc -= 1;
        const o = ((Math.random() * this.spotN) | 0) * 4;
        this.emit(S[o] - off.x, S[o + 1] + 0.2, S[o + 2] - off.z, 1, 3, 2.6);
      }
      if (this.emitAcc > 8) this.emitAcc = 0;
      // a lava bubble bursts somewhere (≈ 1 per 2.5 s per 8 spots)
      if (Math.random() < dt * this.spotN * 0.05) {
        const o = ((Math.random() * this.spotN) | 0) * 4;
        this.emit(S[o] - off.x, S[o + 1] + 0.2, S[o + 2] - off.z, 10 + ((night * 14) | 0), 1.2, 6.5, 2.2);
        this.bursts++;
      }
    }
    // heat haze over the two nearest spots (F01 pass, Medium+)
    this.hazeT -= dt;
    if (this.hazeT <= 0 && this.spotN > 0 && ctx.fx.heatHaze) {
      this.hazeT = 0.9;
      let i0 = -1;
      let i1 = -1;
      let d0 = Infinity;
      let d1 = Infinity;
      for (let i = 0; i < this.spotN; i++) {
        const o = i * 4;
        const d = (S[o] - cx) ** 2 + (S[o + 2] - cz) ** 2;
        if (d < d0) {
          d1 = d0;
          i1 = i0;
          d0 = d;
          i0 = i;
        } else if (d < d1) {
          d1 = d;
          i1 = i;
        }
      }
      for (let k = 0; k < 2; k++) {
        const i = k === 0 ? i0 : i1;
        if (i < 0) continue;
        const o = i * 4;
        if ((S[o] - cx) ** 2 + (S[o + 2] - cz) ** 2 > 220 * 220) continue;
        ctx.fx.heatHaze(S[o] - off.x, S[o + 1] + 2.5, S[o + 2] - off.z, 11, 1.9, 0.55, 1.2);
      }
    }
    this.step(dt, night);
  }

  /** A hot-air source right here (LOCAL): the car sinking in lava. */
  hazeAt(p: THREE.Vector3, r: number, strength: number): void {
    this.ctx.fx.heatHaze?.(p.x, p.y, p.z, r, 1.2, strength, 1.5);
  }

  private step(dt: number, night: number): void {
    const P = this.pos;
    const V = this.vel;
    const t = this.clock;
    const wind = this.ctx.env.wind;
    const wx = wind ? wind.x * 0.35 : 0;
    const wz = wind ? wind.z * 0.35 : 0;
    for (let i = 0; i < this.n; ) {
      this.age[i] += dt;
      if (this.age[i] >= this.life[i]) {
        // swap-remove
        const j = --this.n;
        if (i !== j) {
          P[i * 3] = P[j * 3];
          P[i * 3 + 1] = P[j * 3 + 1];
          P[i * 3 + 2] = P[j * 3 + 2];
          V[i * 3] = V[j * 3];
          V[i * 3 + 1] = V[j * 3 + 1];
          V[i * 3 + 2] = V[j * 3 + 2];
          this.age[i] = this.age[j];
          this.life[i] = this.life[j];
          this.data[i * 2 + 1] = this.data[j * 2 + 1];
        }
        continue;
      }
      const sd = this.data[i * 2 + 1];
      // updraft that tires, a swirl, the wind, drag
      const k = Math.min(1, dt * 1.2);
      V[i * 3] += (Math.sin(t * 1.7 + sd * 40) * 2.2 + wx - V[i * 3]) * k;
      V[i * 3 + 2] += (Math.cos(t * 1.3 + sd * 27) * 2.2 + wz - V[i * 3 + 2]) * k;
      V[i * 3 + 1] += (1.2 - V[i * 3 + 1] * 0.35) * dt;
      P[i * 3] += V[i * 3] * dt;
      P[i * 3 + 1] += V[i * 3 + 1] * dt;
      P[i * 3 + 2] += V[i * 3 + 2] * dt;
      this.data[i * 2] = this.age[i] / this.life[i];
      i++;
    }
    const n = this.n;
    this.points.visible = n > 0;
    this.geo.setDrawRange(0, n);
    if (n > 0) {
      setUpdateRange(this.posAttr, n * 3);
      setUpdateRange(this.dataAttr, n * 2);
      const cam = this.ctx.engine.camera;
      const h = Math.max(240, this.ctx.engine.renderer.domElement.height || 720);
      this.mat.uniforms.uScale.value = h / (2 * Math.tan(THREE.MathUtils.degToRad(cam.fov) * 0.5));
      this.mat.uniforms.uTime.value = t;
      this.mat.uniforms.uI.value = 1.1 + 2.2 * night;
    }
  }

  /** A sinking car / a blast in lava throws a fountain (LOCAL). */
  fountain(p: THREE.Vector3, n: number, up: number, out: number, spread = 1.5): void {
    this.emit(p.x, p.y, p.z, n, spread, up, out);
  }

  clear(): void {
    this.n = 0;
    this.spotN = 0;
    this.geo.setDrawRange(0, 0);
    this.points.visible = false;
  }

  dispose(): void {
    this.unsub?.();
    this.unsub = null;
    this.points.removeFromParent();
    this.geo.dispose();
    this.mat.dispose();
  }
}
