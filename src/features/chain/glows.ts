import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { HAZE_AMOUNT_PARS, HORIZON_UNIFORMS } from '../../terrain/horizon';

/**
 * S07-b · Glow points of the chain sites, ONE instanced draw (additive camera-facing quads): the red aviation
 * obstacle lights on cooling towers, chimneys, flare stacks and tall columns (blinking in sync per site, faint by day,
 * bright at night), the refinery flare flame seen from afar (it hands over to the real fx flame within ~3 km), and
 * the fire glow under a burning site's smoke column, the flash of a blast seen from afar. Never thinner than a few pixels, so a beacon 15 km out still
 * twinkles on the horizon. W04 far squash + haze like the terrain. Positions ABSOLUTE (Float64), written LOCAL on
 * origin shifts (the mesh is noOriginShift).
 */

export const GLOW_BEACON = 0;
export const GLOW_FLARE = 1;
export const GLOW_FIRE = 2;
/** A blast seen from afar: a clean pulse (the CPU drives its level and size). */
export const GLOW_FLASH = 3;

const CAP = 256;

const VERT = /* glsl */ `
attribute vec3 aGP;
attribute vec4 aGA;
attribute vec3 aGC;
uniform float uTime;
uniform float uNight;
uniform float uPxK;
uniform vec3 uTSquash;
uniform vec4 uTHaze;
varying vec2 vQ;
varying vec3 vCol;
varying float vA;
varying float vDist;
varying float vWY;
void main() {
  float kind = aGA.y;
  float ph = aGA.z;
  float t = uTime;
  float on;
  if (kind < 0.5) {
    // obstacle light: one flash per 1.33 s, soft edges; faint by day
    float c = fract(t * 0.75 + ph);
    on = smoothstep(0.0, 0.05, c) * (1.0 - smoothstep(0.2, 0.32, c)) * mix(0.18, 1.0, uNight);
  } else if (kind < 1.5) {
    on = (0.8 + 0.2 * sin(t * 11.0 + ph * 40.0) * sin(t * 3.7 + ph * 9.0)) * mix(0.6, 1.0, uNight);
  } else if (kind < 2.5) {
    on = (0.72 + 0.28 * sin(t * 5.3 + ph * 20.0) * sin(t * 2.1 + ph * 7.0)) * mix(0.3, 1.0, uNight);
  } else {
    on = mix(0.6, 1.0, uNight);
  }
  vec4 mv = modelViewMatrix * vec4(aGP, 1.0);
  float d = length(mv.xyz);
  vDist = d;
  vWY = aGP.y;
  float k = 1.0;
  if (uTHaze.z > 0.5 && d > uTSquash.x) {
    float d2 = uTSquash.x + (uTSquash.y - uTSquash.x) * (1.0 - exp(-(d - uTSquash.x) / uTSquash.z));
    k = d2 / d;
    mv.xyz *= k;
  }
  // the same angle as unsquashed, never below a few pixels
  float size = max(aGA.x * k, max(-mv.z, 1.0) * uPxK * (kind < 0.5 ? 3.0 : 4.0));
  mv.xy += position.xy * size;
  gl_Position = projectionMatrix * mv;
  vQ = position.xy * 2.0;
  vCol = aGC;
  vA = on * aGA.w;
  // the far flare flame hands over to the real fx flame within ~3 km
  if (kind > 0.5 && kind < 1.5) vA *= smoothstep(2200.0, 3200.0, d);
}
`;

const FRAG = /* glsl */ `
uniform vec3 uFogColor;
uniform float uFogFar;
${HAZE_AMOUNT_PARS}
varying vec2 vQ;
varying vec3 vCol;
varying float vA;
varying float vDist;
varying float vWY;
void main() {
  float r2 = dot(vQ, vQ);
  if (r2 > 1.0 || vA < 0.002) discard;
  float core = exp(-r2 * 7.0);
  float halo = exp(-r2 * 2.4) * 0.45;
  float hz = hazeAmount(vDist, cameraPosition.y, vWY, uFogFar);
  float a = vA * (core + halo) * (1.0 - 0.7 * hz);
  gl_FragColor = vec4(vCol * a + vec3(core * a * 0.3), 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

export class ChainGlows {
  mesh: THREE.Mesh | null = null;
  private geo: THREE.InstancedBufferGeometry | null = null;
  private mat: THREE.ShaderMaterial | null = null;
  private readonly abs = new Float64Array(CAP * 3);
  private readonly base = new Float32Array(CAP);
  private readonly kinds = new Uint8Array(CAP);
  /** Live fire / flash glows (the low-quality day cull keeps the draw while any burns). */
  private hot = 0;
  private aP: THREE.InstancedBufferAttribute | null = null;
  private aA: THREE.InstancedBufferAttribute | null = null;
  private aC: THREE.InstancedBufferAttribute | null = null;
  private readonly free: number[] = [];
  private high = 0;
  private live = 0;
  private dirty = false;
  private hidden = false;
  private readonly uPxK = { value: 0.001 };

  constructor(private ctx: GameContext) {}

  init(): void {
    const quad = new THREE.PlaneGeometry(1, 1);
    const g = new THREE.InstancedBufferGeometry();
    g.setIndex(quad.getIndex());
    g.setAttribute('position', quad.getAttribute('position'));
    this.aP = new THREE.InstancedBufferAttribute(new Float32Array(CAP * 3), 3).setUsage(THREE.DynamicDrawUsage);
    this.aA = new THREE.InstancedBufferAttribute(new Float32Array(CAP * 4), 4).setUsage(THREE.DynamicDrawUsage);
    this.aC = new THREE.InstancedBufferAttribute(new Float32Array(CAP * 3), 3).setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('aGP', this.aP);
    g.setAttribute('aGA', this.aA);
    g.setAttribute('aGC', this.aC);
    g.instanceCount = 0;
    this.geo = g;
    const G = GLOBAL_UNIFORMS;
    const mat = new THREE.ShaderMaterial({
      name: 'chain-glows',
      uniforms: {
        uTime: G.uTime, uNight: G.uNight, uFogColor: G.uFogColor, uFogFar: G.uFogFar, uPxK: this.uPxK,
        uTSquash: HORIZON_UNIFORMS.uTSquash, uTHaze: HORIZON_UNIFORMS.uTHaze, uHHaze: HORIZON_UNIFORMS.uHHaze,
      },
      vertexShader: VERT,
      fragmentShader: FRAG,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      blending: THREE.AdditiveBlending,
    });
    this.mat = mat;
    const m = new THREE.Mesh(g, mat);
    m.name = 'chain-glows';
    m.frustumCulled = false;
    m.renderOrder = 3;
    m.visible = false;
    m.userData.noOriginShift = true;
    m.userData.owner = 'chain';
    m.userData.warmup = true; // compiled behind the loading screen
    this.ctx.engine.scene.add(m);
    this.mesh = m;
  }

  /** A glow at ABSOLUTE (ax, ay, az): size (m), kind, blink phase 0..1, intensity, colour. −1 when full. */
  alloc(ax: number, ay: number, az: number, size: number, kind: number, phase: number, inten: number, r: number, g: number, b: number): number {
    if (!this.aP) return -1;
    let i = this.free.pop();
    if (i === undefined) {
      if (this.high >= CAP) return -1;
      i = this.high++;
      this.geo!.instanceCount = this.high;
    }
    this.live++;
    this.base[i] = inten;
    this.kinds[i] = kind;
    if (kind >= GLOW_FIRE) this.hot++;
    const A = this.aA!.array as Float32Array;
    A[i * 4] = size;
    A[i * 4 + 1] = kind;
    A[i * 4 + 2] = phase;
    A[i * 4 + 3] = inten;
    const C = this.aC!.array as Float32Array;
    C[i * 3] = r;
    C[i * 3 + 1] = g;
    C[i * 3 + 2] = b;
    this.move(i, ax, ay, az);
    return i;
  }

  move(i: number, ax: number, ay: number, az: number): void {
    if (i < 0 || !this.aP) return;
    this.abs[i * 3] = ax;
    this.abs[i * 3 + 1] = ay;
    this.abs[i * 3 + 2] = az;
    const o = this.ctx.origin.offset;
    const P = this.aP.array as Float32Array;
    P[i * 3] = ax - o.x;
    P[i * 3 + 1] = ay;
    P[i * 3 + 2] = az - o.z;
    this.dirty = true;
  }

  /** On / off (keeps the slot). */
  setOn(i: number, on: boolean): void {
    if (i < 0 || !this.aA) return;
    const A = this.aA.array as Float32Array;
    const v = on ? this.base[i] : 0;
    if (A[i * 4 + 3] !== v) {
      A[i * 4 + 3] = v;
      this.dirty = true;
    }
  }

  /** Live intensity × the base (fires fading out). */
  setLevel(i: number, k: number): void {
    if (i < 0 || !this.aA) return;
    const A = this.aA.array as Float32Array;
    const v = this.base[i] * k;
    if (Math.abs(A[i * 4 + 3] - v) > 0.004) {
      A[i * 4 + 3] = v;
      this.dirty = true;
    }
  }

  setSize(i: number, size: number): void {
    if (i < 0 || !this.aA) return;
    const A = this.aA.array as Float32Array;
    if (Math.abs(A[i * 4] - size) > 0.05) {
      A[i * 4] = size;
      this.dirty = true;
    }
  }

  release(i: number): void {
    if (i < 0 || !this.aA) return;
    const A = this.aA.array as Float32Array;
    A[i * 4] = 0;
    A[i * 4 + 3] = 0;
    this.free.push(i);
    this.live = Math.max(0, this.live - 1);
    if (this.kinds[i] >= GLOW_FIRE) this.hot = Math.max(0, this.hot - 1);
    this.kinds[i] = 0;
    // trim the drawn range while its top slots are free
    let h = this.high;
    while (h > 0 && A[(h - 1) * 4] === 0) {
      const k = this.free.indexOf(h - 1);
      if (k < 0) break;
      this.free[k] = this.free[this.free.length - 1];
      this.free.pop();
      h--;
    }
    this.high = h;
    this.geo!.instanceCount = h;
    this.dirty = true;
  }

  /** Floating origin: LOCAL positions from the ABSOLUTE ones. */
  onShift(): void {
    if (!this.aP) return;
    const o = this.ctx.origin.offset;
    const P = this.aP.array as Float32Array;
    for (let i = 0; i < this.high; i++) {
      P[i * 3] = this.abs[i * 3] - o.x;
      P[i * 3 + 1] = this.abs[i * 3 + 1];
      P[i * 3 + 2] = this.abs[i * 3 + 2] - o.z;
    }
    this.dirty = true;
  }

  setHidden(on: boolean): void {
    this.hidden = on;
  }

  get count(): number {
    return this.live;
  }

  /** Per frame: pixel floor from the lens, uploads. */
  update(): void {
    const m = this.mesh;
    if (!m) return;
    // phones on low by day: beacons are faint, flare flames tiny: save the draw unless something burns
    const dayCull = this.ctx.quality.level === 'low' && GLOBAL_UNIFORMS.uNight.value < 0.15 && this.hot === 0;
    m.visible = !this.hidden && this.live > 0 && !dayCull;
    if (!m.visible) return;
    const cam = this.ctx.engine.camera;
    const h = Math.max(1, this.ctx.engine.renderer.domElement.height);
    this.uPxK.value = (2 * Math.tan((cam.fov * Math.PI) / 360)) / h;
    if (this.dirty) {
      this.dirty = false;
      this.aP!.needsUpdate = true;
      this.aA!.needsUpdate = true;
      this.aC!.needsUpdate = true;
    }
  }

  dispose(): void {
    this.mesh?.removeFromParent();
    this.geo?.dispose();
    this.mat?.dispose();
    this.mesh = null;
    this.geo = null;
    this.mat = null;
    this.aP = this.aA = this.aC = null;
  }
}
