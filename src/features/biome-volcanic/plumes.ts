import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import { HAZE_AMOUNT_PARS, HORIZON_UNIFORMS } from '../../terrain/horizon';

/**
 * B09 · ash-and-steam plumes over the big volcanoes (adapted from O02's island plumes, src/features/islands/Plumes.ts):
 * the ≤ 2 nearest registered volcanoes within the view radius smoke (1 on low quality), 26 camera-facing puffs each,
 * ONE draw call. Puffs leave the crater, rise fast, bend with the wind (stronger aloft) and swell into a km-wide
 * streamer; dark ash low, paler steam high, lit by the sun, the lava lake glowing them from below after dusk, hazed
 * and far-squashed like the terrain (a 3 km plume reads from 40 km). State ABSOLUTE on the CPU, LOCAL attributes
 * rewritten every frame in far → near order (mesh `noOriginShift`, no shift handler needed).
 */

const SLOTS = 2;
const PER = 26;
const N = SLOTS * PER;
/** View radius (m) per quality level. */
const VIEW: Record<string, number> = { low: 18000, medium: 30000, high: 45000 };

/** What a plume needs of a volcano (ABSOLUTE). */
export interface PlumeSource {
  id: string;
  name: string;
  ax: number;
  az: number;
  craterR: number;
  lavaY: number;
  state: string;
}

const VERT = /* glsl */ `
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
  // puffs the camera is inside fade (no screen-filling layers: phone fill-rate)
  vAlpha = aQ.x * smoothstep(0.15 * aP.w, 0.6 * aP.w, d);
  vSunV = normalize((viewMatrix * vec4(uSunDir, 0.0)).xyz);
  gl_Position = projectionMatrix * mv;
  gl_Position.z = min(gl_Position.z, gl_Position.w * 0.999999);
  if (vAlpha < 0.003) gl_Position = vec4(0.0, 0.0, -2.0, 1.0);
}`;

const FRAG = /* glsl */ `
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
  // lumpy cauliflower edge
  float ang = atan(vUv.y, vUv.x);
  float edge = 0.8 + 0.11 * sin(ang * 5.0 + vSeed * 31.0) + 0.07 * sin(ang * 11.0 - vSeed * 17.0);
  float a = (1.0 - smoothstep(edge * 0.45, edge, r)) * vAlpha;
  if (a < 0.004) discard;
  vec3 n = vec3(vUv, sqrt(max(0.0, 1.0 - r2)));
  float lit = 0.5 + 0.5 * max(dot(n, vSunV), 0.0);
  float day = 1.0 - uNight;
  // dark ash low in the column, paler steam aloft (vHeat = 1 at the vent → 0 high up)
  vec3 base = mix(vec3(0.78, 0.76, 0.76), vec3(0.32, 0.29, 0.28), clamp(vHeat * 1.4 + vSeed * 0.25, 0.0, 1.0));
  vec3 col = base * (0.4 + 0.6 * lit) * mix(0.16, 1.0, day) * mix(vec3(1.0), uSunColor, 0.3 * day);
  // the crater's lava glow lights the steam from below, strongest after dusk
  col += vec3(1.0, 0.36, 0.1) * vHeat * (0.18 + 0.82 * uNight) * (0.7 - 0.4 * n.y);
  float hz = hazeAmount(vDist, cameraPosition.y, vY, uFogFar);
  col = mix(col, uFogColor, hz * 0.92);
  a *= 1.0 - hz * 0.35;
  gl_FragColor = vec4(col, a);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  gl_FragColor.rgb *= a; // premultiply LAST (FR-0021): encode(col * a) is too bright without bloom
}`;

interface Slot {
  isle: PlumeSource | null;
  want: boolean;
  strength: number;
  ventY: number;
  timer: number;
  ventT: number;
  next: number;
}

const sstep = (a: number, b: number, v: number) => {
  let t = (v - a) / (b - a);
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  return t * t * (3 - 2 * t);
};

export class AshPlumes {
  readonly mesh: THREE.Mesh;
  private readonly geo: THREE.InstancedBufferGeometry;
  private readonly mat: THREE.ShaderMaterial;
  private readonly aP: THREE.InstancedBufferAttribute;
  private readonly aQ: THREE.InstancedBufferAttribute;
  // puffs (ABSOLUTE)
  private readonly px = new Float64Array(N);
  private readonly py = new Float64Array(N);
  private readonly pz = new Float64Array(N);
  private readonly age = new Float64Array(N);
  private readonly life = new Float64Array(N);
  private readonly s0 = new Float64Array(N);
  private readonly s1 = new Float64Array(N);
  private readonly vy = new Float64Array(N);
  private readonly seed = new Float64Array(N);
  private readonly rot = new Float64Array(N);
  private readonly alive = new Uint8Array(N);
  private readonly order = new Uint8Array(N);
  private readonly dist = new Float64Array(N);
  private readonly slots: Slot[] = [];
  private pickT = 0;
  private live = 0;

  constructor(
    private readonly ctx: GameContext,
    private readonly source: (ax: number, az: number, r: number) => PlumeSource[],
  ) {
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
    geo.instanceCount = N;
    this.geo = geo;
    const G = GLOBAL_UNIFORMS;
    this.mat = new THREE.ShaderMaterial({
      name: 'volcanoes.plume',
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
      vertexShader: VERT,
      fragmentShader: FRAG,
      transparent: true,
      depthWrite: false,
      blending: THREE.CustomBlending,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
    });
    this.mesh = new THREE.Mesh(geo, this.mat);
    this.mesh.name = 'volcanoes.plumes';
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 3;
    this.mesh.visible = false;
    this.mesh.userData.noOriginShift = true;
    this.mesh.userData.owner = 'volcanoes';
    for (let s = 0; s < SLOTS; s++) this.slots.push({ isle: null, want: false, strength: 0, ventY: 0, timer: 0, ventT: 0, next: 0 });
    for (let i = 0; i < N; i++) this.order[i] = i;
    ctx.engine.scene.add(this.mesh);
    warmMaterials(ctx, [{ material: this.mat, geometry: geo }]);
  }

  /** Which volcanoes smoke (every 2 s): the nearest ≤ 2 (1 on low) registered volcanoes within the view radius. */
  private pick(camAx: number, camAz: number): void {
    const R = VIEW[this.ctx.quality.level] ?? 30000;
    const near = this.source(camAx, camAz, R).slice(0, this.ctx.quality.level === 'low' ? 1 : SLOTS);
    for (const s of this.slots) s.want = false;
    for (const I of near) {
      let s = this.slots.find((q) => q.isle !== null && q.isle.id === I.id);
      if (!s) {
        // a free slot: never used, or faded out with no puff left
        s = this.slots.find((q) => !q.isle || (!q.want && q.strength <= 0 && !this.slotAlive(q)));
        if (!s) continue;
        s.isle = I;
        s.strength = 0;
        s.timer = 0;
        s.ventT = 0;
        s.next = 0;
      }
      s.isle = I;
      s.want = true;
    }
  }

  private slotAlive(s: Slot): boolean {
    const k = this.slots.indexOf(s);
    for (let i = k * PER; i < (k + 1) * PER; i++) if (this.alive[i]) return true;
    return false;
  }

  private spawn(k: number, s: Slot, low: boolean): void {
    const I = s.isle!;
    // the oldest puff of the slot's ring
    let idx = -1;
    let oldest = -1;
    for (let i = k * PER; i < (k + 1) * PER; i++) {
      if (!this.alive[i]) {
        idx = i;
        break;
      }
      if (this.age[i] / this.life[i] > oldest) {
        oldest = this.age[i] / this.life[i];
        idx = i;
      }
    }
    if (idx < 0) return;
    const a = Math.random() * Math.PI * 2;
    const rr = Math.random() * I.craterR * 0.35;
    this.px[idx] = I.ax + Math.cos(a) * rr;
    this.pz[idx] = I.az + Math.sin(a) * rr;
    this.py[idx] = s.ventY + 20;
    this.age[idx] = 0;
    this.life[idx] = 100 + Math.random() * 45;
    const busy = I.state === 'rumbling' ? 1.6 : 1;
    const base = Math.max(110, I.craterR * 0.8);
    this.s0[idx] = base * (0.8 + Math.random() * 0.4);
    this.s1[idx] = this.s0[idx] * (3.2 + Math.random() * 1.4);
    this.vy[idx] = (9 + Math.random() * 5) * busy;
    this.seed[idx] = Math.random();
    this.rot[idx] = Math.random() * Math.PI * 2;
    this.alive[idx] = 1;
    s.next = ((low ? 8 : 3.6) * (0.8 + Math.random() * 0.4)) / busy;
  }

  update(dt: number): void {
    const ctx = this.ctx;
    const cam = ctx.engine.camera.position;
    const off = ctx.origin.offset;
    const cax = cam.x + off.x;
    const caz = cam.z + off.z;
    this.pickT -= dt;
    if (this.pickT <= 0) {
      this.pickT = 2;
      this.pick(cax, caz);
    }
    const low = ctx.quality.level === 'low';
    // slots: fade, vent height (the live crater floor: E01 calderas lower it), spawning
    for (let k = 0; k < SLOTS; k++) {
      const s = this.slots[k];
      if (!s.isle) continue;
      s.strength += (s.want ? 1 : -1) * dt / 3;
      s.strength = s.strength < 0 ? 0 : s.strength > 1 ? 1 : s.strength;
      if (!s.want) continue;
      s.ventT -= dt;
      if (s.ventT <= 0) {
        s.ventT = 2;
        s.ventY = s.isle.lavaY;
      }
      s.next -= dt;
      if (s.next <= 0) this.spawn(k, s, low);
    }
    // puffs: rise (slowing), drift with the wind (stronger aloft), swell
    const W = GLOBAL_UNIFORMS.uWind.value;
    let live = 0;
    for (let i = 0; i < N; i++) {
      if (!this.alive[i]) continue;
      const age = (this.age[i] += dt);
      if (age >= this.life[i]) {
        this.alive[i] = 0;
        continue;
      }
      live++;
      const s = this.slots[(i / PER) | 0];
      const up = this.py[i] - s.ventY;
      const v = this.vy[i] * Math.exp(-age / 55);
      this.py[i] += v * dt;
      const k = 0.25 + 0.75 * sstep(0, 900, up);
      this.px[i] += W.x * k * dt;
      this.pz[i] += W.z * k * dt;
    }
    this.live = live;
    const any = live > 0;
    this.mesh.visible = any;
    if (!any) return;
    // far → near (one insertion sort over ≤ 40 indices)
    const camY = cam.y;
    for (let i = 0; i < N; i++) {
      const dx = this.px[i] - cax;
      const dy = this.py[i] - camY;
      const dz = this.pz[i] - caz;
      this.dist[i] = this.alive[i] ? dx * dx + dy * dy + dz * dz : 1e30;
    }
    const o = this.order;
    for (let i = 1; i < N; i++) {
      const v = o[i];
      const dv = this.dist[v];
      let j = i - 1;
      while (j >= 0 && this.dist[o[j]] < dv) {
        o[j + 1] = o[j];
        j--;
      }
      o[j + 1] = v;
    }
    const P = this.aP.array as Float32Array;
    const Q = this.aQ.array as Float32Array;
    for (let n = 0; n < N; n++) {
      const i = o[n];
      const b = n * 4;
      if (!this.alive[i]) {
        Q[b] = 0;
        continue;
      }
      const t = this.age[i] / this.life[i];
      const s = this.slots[(i / PER) | 0];
      P[b] = this.px[i] - off.x;
      P[b + 1] = this.py[i];
      P[b + 2] = this.pz[i] - off.z;
      P[b + 3] = this.s0[i] + (this.s1[i] - this.s0[i]) * Math.sqrt(t);
      Q[b] = 0.55 * sstep(0, 0.05, t) * (1 - sstep(0.45, 1, t)) * s.strength;
      Q[b + 1] = this.seed[i];
      Q[b + 2] = this.rot[i] + t * (this.seed[i] - 0.5) * 0.8;
      Q[b + 3] = 1 - sstep(0, 700, this.py[i] - s.ventY);
    }
    this.aP.needsUpdate = true;
    this.aQ.needsUpdate = true;
  }

  /**
   * A random live puff high enough in a smoking column (≥ minUp m above its vent), LOCAL into out; false when none.
   * The dirty thunderstorm picks its bolt ends here.
   */
  randomPuff(out: THREE.Vector3, minUp = 250): boolean {
    const off = this.ctx.origin.offset;
    for (let tries = 0; tries < 8; tries++) {
      const i = Math.floor(Math.random() * N);
      if (!this.alive[i]) continue;
      const s = this.slots[(i / PER) | 0];
      if (!s.isle || !s.want || this.py[i] - s.ventY < minUp) continue;
      out.set(this.px[i] - off.x, this.py[i], this.pz[i] - off.z);
      return true;
    }
    return false;
  }

  /** Which volcanoes smoke now (gca state). */
  info2(): { plumes: string[]; puffs: number } {
    return { plumes: this.slots.filter((s) => s.isle && s.want).map((s) => s.isle!.name), puffs: this.live };
  }

  /** Every puff gone (world restore / flat world): the plumes start over. */
  clear(): void {
    this.alive.fill(0);
    for (const s of this.slots) {
      s.isle = null;
      s.want = false;
      s.strength = 0;
    }
    this.pickT = 0;
    this.mesh.visible = false;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.geo.dispose();
    this.mat.dispose();
  }
}
