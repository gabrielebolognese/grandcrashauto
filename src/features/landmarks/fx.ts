import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import { HAZE_AMOUNT_PARS, HORIZON_UNIFORMS } from '../../terrain/horizon';

/**
 * W05 · The landmark FX: the discovery BEACON (one shared additive light column, 300 m, 4 s, pooled: one at a time)
 * and the RUIN SMOKE (≤ 6 columns × 18 camera-facing puffs, ONE instanced draw, far-squashed + hazed like the terrain
 * so a ruin's column reads from 20 km; embers glow under it at night). State ABSOLUTE on the CPU, LOCAL attributes
 * rewritten every frame (meshes `noOriginShift`: no shift handler needed). TODO(F10): hand the columns to `fx.plume`
 * when F10 ships it (index.ts asks first).
 */

const BEAM_VERT = /* glsl */ `
varying vec2 vUv;
varying vec3 vN;
varying vec3 vV;
void main() {
  vUv = uv;
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vN = normalize(mat3(modelMatrix) * normal);
  vV = normalize(cameraPosition - wp.xyz);
  gl_Position = projectionMatrix * viewMatrix * wp;
}`;

const BEAM_FRAG = /* glsl */ `
uniform float uLife;
uniform float uTime;
uniform vec3 uColor;
varying vec2 vUv;
varying vec3 vN;
varying vec3 vV;
void main() {
  float y = vUv.y;
  float core = pow(abs(dot(normalize(vN), normalize(vV))), 1.6);
  float rise = smoothstep(0.0, 0.25, uLife) ;
  float top = smoothstep(rise + 0.02, rise - 0.25, y * 0.75);
  float fade = 1.0 - smoothstep(0.7, 1.0, uLife);
  float pulse = 0.82 + 0.18 * sin(uTime * 14.0 - y * 18.0);
  float a = core * (1.0 - y) * top * fade * pulse;
  vec3 col = mix(uColor, vec3(1.0), core * core * 0.6);
  gl_FragColor = vec4(col * a * 2.2, a);
}`;

/** One shared additive light column (pooled: a new discovery restarts it at the new place). */
export class Beacon {
  readonly mesh: THREE.Mesh;
  private readonly mat: THREE.ShaderMaterial;
  private ax = 0;
  private ay = 0;
  private az = 0;
  private t = 0;
  private dur = 4;
  private on = false;

  constructor(private readonly ctx: GameContext) {
    const geo = new THREE.CylinderGeometry(1, 1, 1, 18, 1, true);
    geo.translate(0, 0.5, 0);
    this.mat = new THREE.ShaderMaterial({
      name: 'landmarks.beacon',
      vertexShader: BEAM_VERT,
      fragmentShader: BEAM_FRAG,
      uniforms: { uLife: { value: 0 }, uTime: GLOBAL_UNIFORMS.uTime, uColor: { value: new THREE.Color(0xffe39a) } },
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
    });
    this.mesh = new THREE.Mesh(geo, this.mat);
    this.mesh.frustumCulled = false;
    this.mesh.visible = false;
    this.mesh.renderOrder = 6;
    this.mesh.name = 'landmarks.beacon';
    this.mesh.userData.noOriginShift = true;
    this.mesh.userData.owner = 'landmarks';
  }

  warm(): void {
    warmMaterials(this.ctx, [{ material: this.mat, geometry: this.mesh.geometry }]);
  }

  /** Fire at an ABSOLUTE base: a column `height` m tall, `width` m across, coloured. */
  fire(ax: number, ay: number, az: number, height: number, width: number, color: number, seconds = 4): void {
    this.ax = ax;
    this.ay = ay;
    this.az = az;
    this.t = 0;
    this.dur = seconds;
    this.on = true;
    this.mesh.scale.set(width / 2, height, width / 2);
    (this.mat.uniforms.uColor.value as THREE.Color).setHex(color);
    this.mesh.visible = true;
  }

  update(realDt: number): void {
    if (!this.on) return;
    this.t += realDt;
    const life = this.t / this.dur;
    if (life >= 1) {
      this.on = false;
      this.mesh.visible = false;
      return;
    }
    const off = this.ctx.origin.offset;
    this.mesh.position.set(this.ax - off.x, this.ay, this.az - off.z);
    this.mat.uniforms.uLife.value = life;
  }

  clear(): void {
    this.on = false;
    this.mesh.visible = false;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.mesh.geometry.dispose();
    this.mat.dispose();
  }
}

// ─────────────────────────────── ruin smoke ───────────────────────────────

const SLOTS = 6;
const PER = 18;
const N = SLOTS * PER;

const SMOKE_VERT = /* glsl */ `
attribute vec4 aP; // centre (LOCAL), size
attribute vec4 aQ; // alpha, seed, rotation, heat
uniform vec3 uTSquash;
uniform vec4 uTHaze;
uniform vec3 uSunDir;
varying vec2 vUv;
varying float vAlpha;
varying float vSeed;
varying float vHeat;
varying float vDist;
varying float vY;
varying vec3 vSunV;
void main() {
  vUv = position.xy * 2.0;
  vec4 mv = modelViewMatrix * vec4(aP.xyz, 1.0);
  float d = length(mv.xyz);
  float k = 1.0;
  if (uTHaze.z > 0.5 && d > uTSquash.x) {
    float d2 = uTSquash.x + (uTSquash.y - uTSquash.x) * (1.0 - exp(-(d - uTSquash.x) / uTSquash.z));
    k = d2 / d;
    mv.xyz *= k;
  }
  float c = cos(aQ.z), s = sin(aQ.z);
  mv.xy += vec2(position.x * c - position.y * s, position.x * s + position.y * c) * aP.w * k;
  vDist = d;
  vY = aP.y;
  vSeed = aQ.y;
  vHeat = aQ.w;
  vAlpha = aQ.x * smoothstep(0.15 * aP.w, 0.6 * aP.w, d);
  vSunV = normalize((viewMatrix * vec4(uSunDir, 0.0)).xyz);
  gl_Position = projectionMatrix * mv;
  gl_Position.z = min(gl_Position.z, gl_Position.w * 0.999999);
  if (vAlpha < 0.003) gl_Position = vec4(0.0, 0.0, -2.0, 1.0);
}`;

const SMOKE_FRAG = /* glsl */ `
uniform vec3 uFogColor;
uniform float uFogFar;
uniform vec3 uSunColor;
uniform float uNight;
${HAZE_AMOUNT_PARS}
varying vec2 vUv;
varying float vAlpha;
varying float vSeed;
varying float vHeat;
varying float vDist;
varying float vY;
varying vec3 vSunV;
void main() {
  float r2 = dot(vUv, vUv);
  if (r2 > 1.0) discard;
  float r = sqrt(r2);
  float ang = atan(vUv.y, vUv.x);
  float edge = 0.8 + 0.11 * sin(ang * 5.0 + vSeed * 31.0) + 0.07 * sin(ang * 11.0 - vSeed * 17.0);
  float a = (1.0 - smoothstep(edge * 0.4, edge, r)) * vAlpha;
  if (a < 0.004) discard;
  vec3 n = vec3(vUv, sqrt(max(0.0, 1.0 - r2)));
  float lit = 0.45 + 0.55 * max(dot(n, vSunV), 0.0);
  float day = 1.0 - uNight;
  vec3 col = vec3(0.24, 0.23, 0.24) * (0.45 + 0.75 * lit) * mix(0.25, 1.0, day) * mix(vec3(1.0), uSunColor, 0.25 * day);
  col += vec3(1.0, 0.42, 0.12) * vHeat * (0.25 + 0.75 * uNight) * (0.8 - 0.4 * n.y);
  float hz = hazeAmount(vDist, cameraPosition.y, vY, uFogFar);
  col = mix(col, uFogColor, hz * 0.9);
  a *= 1.0 - hz * 0.4;
  gl_FragColor = vec4(col, a);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  gl_FragColor.rgb *= a; // premultiply LAST (FR-0021): encode(col * a) is too bright without bloom
}`;

interface Column {
  on: boolean;
  ax: number;
  ay: number;
  az: number;
  /** Column height / puff size (m). */
  h: number;
  w: number;
  /** Real seconds since it started / its life. */
  t: number;
  life: number;
  seed: number;
}

/** Smoke columns over fresh ruins (≤ 6, the oldest gives way), ONE draw call. */
export class RuinSmoke {
  readonly mesh: THREE.Mesh;
  private readonly geo: THREE.InstancedBufferGeometry;
  private readonly mat: THREE.ShaderMaterial;
  private readonly aP: THREE.InstancedBufferAttribute;
  private readonly aQ: THREE.InstancedBufferAttribute;
  private readonly cols: Column[] = [];
  private wind = 0;

  constructor(private readonly ctx: GameContext) {
    const quad = new THREE.PlaneGeometry(1, 1);
    const geo = new THREE.InstancedBufferGeometry();
    geo.index = quad.index;
    geo.setAttribute('position', quad.getAttribute('position'));
    this.aP = new THREE.InstancedBufferAttribute(new Float32Array(N * 4), 4);
    this.aQ = new THREE.InstancedBufferAttribute(new Float32Array(N * 4), 4);
    this.aP.setUsage(THREE.DynamicDrawUsage);
    this.aQ.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('aP', this.aP);
    geo.setAttribute('aQ', this.aQ);
    geo.instanceCount = 0;
    this.geo = geo;
    const G = GLOBAL_UNIFORMS;
    this.mat = new THREE.ShaderMaterial({
      name: 'landmarks.smoke',
      vertexShader: SMOKE_VERT,
      fragmentShader: SMOKE_FRAG,
      uniforms: {
        uTSquash: HORIZON_UNIFORMS.uTSquash,
        uTHaze: HORIZON_UNIFORMS.uTHaze,
        uHHaze: HORIZON_UNIFORMS.uHHaze,
        uSunDir: G.uSunDir,
        uSunColor: G.uSunColor,
        uFogColor: G.uFogColor,
        uFogFar: G.uFogFar,
        uNight: G.uNight,
      },
      transparent: true,
      depthWrite: false,
      blending: THREE.CustomBlending,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
    });
    this.mesh = new THREE.Mesh(geo, this.mat);
    this.mesh.frustumCulled = false;
    this.mesh.visible = false;
    this.mesh.renderOrder = 4;
    this.mesh.name = 'landmarks.smoke';
    this.mesh.userData.noOriginShift = true;
    this.mesh.userData.owner = 'landmarks';
    for (let k = 0; k < SLOTS; k++) this.cols.push({ on: false, ax: 0, ay: 0, az: 0, h: 0, w: 0, t: 0, life: 0, seed: 0 });
  }

  warm(): void {
    warmMaterials(this.ctx, [{ material: this.mat, geometry: this.geo }]);
  }

  /** A column over an ABSOLUTE point for `life` real seconds (replaces the oldest when all 6 are busy). */
  start(ax: number, ay: number, az: number, height: number, life: number, seed: number): void {
    let c = this.cols.find((x) => !x.on);
    if (!c) {
      c = this.cols[0];
      for (const x of this.cols) if (x.t > c.t) c = x;
    }
    c.on = true;
    c.ax = ax;
    c.ay = ay;
    c.az = az;
    c.h = Math.max(260, Math.min(900, height * 2.4));
    c.w = Math.max(50, Math.min(150, height * 0.45));
    c.t = 0;
    c.life = life;
    c.seed = seed;
  }

  active(): number {
    let n = 0;
    for (const c of this.cols) if (c.on) n++;
    return n;
  }

  update(realDt: number): void {
    let n = 0;
    const off = this.ctx.origin.offset;
    const P = this.aP.array as Float32Array;
    const Q = this.aQ.array as Float32Array;
    const w = (this.ctx.env as unknown as { weather?: { wind?: number } } | undefined)?.weather?.wind ?? 0.3;
    this.wind += (Math.max(0.15, w) - this.wind) * Math.min(1, realDt * 0.3);
    for (const c of this.cols) {
      if (!c.on) continue;
      c.t += realDt;
      if (c.t >= c.life) {
        c.on = false;
        continue;
      }
      // strong at first, thinning over the last third of its life
      const strength = Math.min(1, c.t / 4) * (1 - Math.max(0, (c.t - c.life * 0.66) / (c.life * 0.34)));
      const period = 26;
      for (let k = 0; k < PER; k++) {
        const ph = (c.t / period + k / PER + c.seed * 0.137) % 1;
        const s = c.seed * 7.13 + k * 1.618;
        const rise = ph * c.h;
        // leans downwind (east-north-east), more aloft
        const lean = rise * rise * 0.0006 * (0.6 + this.wind * 1.6);
        const o = n * 4;
        P[o] = c.ax - off.x + lean * 0.8 + Math.sin(s * 3.1) * c.w * 0.25 * ph;
        P[o + 1] = c.ay + rise + c.w * 0.3;
        P[o + 2] = c.az - off.z - lean * 0.45 + Math.cos(s * 2.3) * c.w * 0.25 * ph;
        P[o + 3] = c.w * (0.7 + 1.9 * ph);
        Q[o] = Math.sin(Math.PI * Math.min(1, ph * 1.15)) * 0.85 * strength;
        Q[o + 1] = (s * 0.1) % 1;
        Q[o + 2] = s + c.t * 0.05;
        Q[o + 3] = Math.max(0, 1 - ph * 4) * strength;
        n++;
      }
    }
    this.geo.instanceCount = n;
    this.mesh.visible = n > 0;
    if (n > 0) {
      this.aP.needsUpdate = true;
      this.aQ.needsUpdate = true;
    }
  }

  clear(): void {
    for (const c of this.cols) c.on = false;
    this.geo.instanceCount = 0;
    this.mesh.visible = false;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.geo.dispose();
    this.mat.dispose();
  }
}
