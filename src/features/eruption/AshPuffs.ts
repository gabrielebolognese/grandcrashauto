import * as THREE from 'three';
import { setUpdateRange } from '../../core/nogc';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { GameContext } from '../../game/contracts';
import { TERRAIN_UNIFORMS } from '../../terrain/material';
import { WONDER_UNIFORMS } from '../wonders/material';

/**
 * E01 · every cloud of an eruption in ONE draw call: the ash column and its umbrella, pyroclastic flows, steam from
 * the flank vents, tremor dust, collapse dust, and the additive crater / fountain glows. Camera-facing billboards
 * (2 triangles each, a fake sphere normal + noise edge = cauliflower puffs), sorted far → near every frame (one
 * native Float64Array sort), premultiplied blending so glow puffs are additive in the same pass. Lit by the sun, a
 * lavender sky ambient, the lava underglow from below (strongest at night) and the volcanic lightning (uFlash: the
 * bolt's position + intensity). Squashed into the far plane and hazed like the wonders (a 12 km column 30 km away
 * still reads). LOCAL positions; the mesh is noOriginShift and the data is shifted here.
 *
 * Kinds: 0 = free puff (drift, drag toward the wind, buoyancy, growth); 1 = column puff, kinematic along its plume
 * (height above the vent, azimuth, radial fraction → position; past its umbrella height it spreads radially and drifts
 * downwind aloft). Plumes are a small table the eruption rewrites every frame (vent, top, wind), so a column puff
 * needs no origin shift and the whole column bends with the wind.
 */

const MAXP = 4;

const VERT = /* glsl */ `
attribute vec4 aP; // centre (local), size
attribute vec4 aQ; // alpha, seed, rotation, darkness
attribute vec4 aR; // heat, additive, flash, brown (E05 dust tint)
uniform vec3 uTSquash;
uniform vec4 uTHaze;
varying vec2 vUv;
varying float vAlpha;
varying float vSeed;
varying float vDark;
varying float vDist;
varying float vHeat;
varying float vAdd;
varying float vFlash;
varying float vBrown;
void main() {
  vUv = position.xy;
  vec4 mv = modelViewMatrix * vec4(aP.xyz, 1.0);
  float c = cos(aQ.z), s = sin(aQ.z);
  mv.xy += vec2(position.x * c - position.y * s, position.x * s + position.y * c) * aP.w;
  float d = length(mv.xyz);
  vDist = d;
  vSeed = aQ.y;
  vDark = aQ.w;
  vHeat = aR.x;
  vAdd = aR.y;
  vFlash = aR.z;
  vBrown = aR.w;
  // puffs the camera is inside fade (no screen-filling layers: phone fill-rate)
  vAlpha = aQ.x * smoothstep(0.1 * aP.w, 0.5 * aP.w, d);
  if (uTHaze.z > 0.5 && d > uTSquash.x) {
    float d2 = uTSquash.x + (uTSquash.y - uTSquash.x) * (1.0 - exp(-(d - uTSquash.x) / uTSquash.z));
    mv.xyz *= d2 / d;
  }
  gl_Position = projectionMatrix * mv;
  gl_Position.z = min(gl_Position.z, gl_Position.w * 0.999999);
  if (vAlpha < 0.003) gl_Position = vec4(0.0, 0.0, -2.0, 1.0);
}`;

const FRAG = /* glsl */ `
uniform vec3 uFogColor;
uniform float uFogFar;
uniform float uFogDensity;
uniform vec3 uSunColor;
uniform vec3 uSunView;
uniform vec3 uUpView;
uniform float uNight;
uniform vec4 uWHaze;
uniform vec3 uFlashCol;
varying vec2 vUv;
varying float vAlpha;
varying float vSeed;
varying float vDark;
varying float vDist;
varying float vHeat;
varying float vAdd;
varying float vFlash;
varying float vBrown;
float h2(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float n2(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(h2(i), h2(i + vec2(1, 0)), f.x), mix(h2(i + vec2(0, 1)), h2(i + vec2(1, 1)), f.x), f.y);
}
void main() {
  float r = length(vUv);
  if (r > 1.0) discard;
  float n = n2(vUv * 2.1 + vSeed * 13.7) * 0.6 + n2(vUv * 4.7 - vSeed * 7.1) * 0.3 + n2(vUv * 9.3 + vSeed * 3.1) * 0.1;
  float fogK = clamp(uFogDensity, 0.0, 1.0);
  float hd = mix(uWHaze.x, max(uFogFar * 0.6, 40.0), fogK);
  float hz = 1.0 - exp(-pow(vDist / hd, 1.25));
  hz = clamp(min(hz, mix(uWHaze.y, 1.0, fogK)), 0.0, 1.0);
  if (vAdd > 0.5) {
    // additive glow (crater, fountain haze): hot core, soft falloff, no alpha (pure light)
    float g = (1.0 - smoothstep(0.0, 1.0, r)) * (0.75 + 0.25 * n);
    float a = g * g * vAlpha;
    if (a < 0.003) discard;
    vec3 gc = mix(vec3(1.0, 0.28, 0.05), vec3(1.0, 0.72, 0.32), smoothstep(0.45, 0.95, g)) * vHeat * (1.1 + 1.6 * uNight);
    gc *= 1.0 - 0.6 * hz;
    gl_FragColor = vec4(gc * a, 0.0);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
    return;
  }
  float edge = 0.3 + 0.38 * n;
  float a = (1.0 - smoothstep(edge, 1.0, r)) * vAlpha;
  if (a < 0.004) discard;
  vec3 nrm = normalize(vec3(vUv * 1.1 + (n - 0.5) * 0.7, sqrt(max(0.05, 1.0 - r * r))));
  float day = 1.0 - 0.85 * uNight;
  float up = dot(nrm, uUpView);
  float sunD = dot(nrm, uSunView);
  vec3 base = mix(vec3(0.95, 0.95, 0.97), vec3(0.22, 0.2, 0.19), vDark);
  base = mix(base, vec3(0.46, 0.34, 0.23) * (1.0 - 0.45 * vDark), vBrown); // E05 landslide dust
  vec3 amb = mix(vec3(0.3, 0.26, 0.3), vec3(0.6, 0.64, 0.78), 0.5 + 0.5 * up) * (0.2 + 0.8 * day);
  vec3 col = base * (amb + uSunColor * max(0.0, sunD * 0.62 + 0.38) * day * 0.95);
  col *= 0.8 + 0.32 * n;
  // lava light from below (the vent, the flow's hot base), much stronger at night
  float under = clamp(0.3 - up * 0.7, 0.0, 1.0);
  col += vec3(1.0, 0.32, 0.07) * vHeat * (0.2 + under) * (0.7 + 2.4 * uNight);
  // volcanic lightning inside the cloud
  col += uFlashCol * vFlash * (0.55 + 0.45 * n);
  col = mix(col, uFogColor * uWHaze.z, hz * (1.0 - 0.5 * min(1.0, vHeat + vFlash)));
  gl_FragColor = vec4(col, a);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  // T6 hook (FR-0021): premultiply LAST. Encoding col * a brightens thin layers, and without bloom (low / medium draw
  // straight to the screen) stacked landslide dust saturated into a glowing "fireball".
  gl_FragColor.rgb *= a;
}`;

const _sun = new THREE.Vector3();
const _up = new THREE.Vector3();
const _fwd = new THREE.Vector3();

/** A plume (an eruption's column), rewritten every frame by its owner. LOCAL. */
export interface Plume {
  /** Allocated to an eruption (allocPlume → release / clearPlume). */
  used: boolean;
  /** Emitting / simulating (lit at the blast). */
  on: boolean;
  /** Vent (LOCAL), column top above the vent now (m), target height Hc (m). */
  x: number;
  y: number;
  z: number;
  top: number;
  hc: number;
  /** Initial jet speed (m/s), radius at the vent (m), widening per metre, umbrella radius (m), spread speed (m/s). */
  jet: number;
  r0: number;
  widen: number;
  umbR: number;
  spread: number;
  /** 0..1: vent glow on the lower column. */
  heat: number;
  /** Wind aloft at the top (m/s, LOCAL x/z). */
  wx: number;
  wz: number;
  /** Mean rise speed (m/s, the shear bend). */
  rise: number;
  /** 0..1 lightning flash light on this column (set by the owner, decays here). */
  flash: number;
  /** Flash position (LOCAL). */
  fx: number;
  fy: number;
  fz: number;
}

export class AshPuffs {
  private mesh: THREE.Mesh | null = null;
  private geo: THREE.InstancedBufferGeometry | null = null;
  private mat: THREE.ShaderMaterial | null = null;
  private aP: THREE.InstancedBufferAttribute | null = null;
  private aQ: THREE.InstancedBufferAttribute | null = null;
  private aR: THREE.InstancedBufferAttribute | null = null;
  private cap: number;
  private readonly hard: number;
  // simulation (SoA)
  private px: Float32Array;
  private py: Float32Array;
  private pz: Float32Array;
  private vx: Float32Array;
  private vy: Float32Array;
  private vz: Float32Array;
  private size: Float32Array;
  private grow: Float32Array;
  private age: Float32Array;
  private life: Float32Array;
  private peak: Float32Array;
  private seed: Float32Array;
  private rot: Float32Array;
  private spin: Float32Array;
  private dark: Float32Array;
  private heat: Float32Array;
  private add: Float32Array;
  private drag: Float32Array;
  private buoy: Float32Array;
  private fadeIn: Float32Array;
  /** E05: 0..1 brown dust tint. */
  private brown: Float32Array;
  private kind: Uint8Array;
  private plume: Uint8Array;
  // column puffs: azimuth, radial fraction, height above the vent, umbrella distance (< 0 = in the column), umbrella age, umbrella height share
  private ca: Float32Array;
  private cr: Float32Array;
  private ch: Float32Array;
  private cu: Float32Array;
  private ct: Float32Array;
  private ck: Float32Array;
  private n = 0;
  // fixed glows (rewritten every frame, not simulated)
  private fixedN = 0;
  private fixedData = new Float32Array(16 * 6);
  // sort
  private keys: Float64Array;
  readonly plumes: Plume[] = [];
  private uSunView = { value: new THREE.Vector3(0, 1, 0) };
  private uUpView = { value: new THREE.Vector3(0, 1, 0) };
  private uFlashCol = { value: new THREE.Color(0.75, 0.62, 1.0) };
  private offs: (() => void)[] = [];
  /** Wind (LOCAL m/s) free puffs drift toward; the owner writes it. */
  readonly wind = new THREE.Vector3(5, 0, 2);

  constructor(private ctx: GameContext, hardCap = 512) {
    this.hard = hardCap;
    this.cap = hardCap;
    const C = hardCap;
    this.px = new Float32Array(C);
    this.py = new Float32Array(C);
    this.pz = new Float32Array(C);
    this.vx = new Float32Array(C);
    this.vy = new Float32Array(C);
    this.vz = new Float32Array(C);
    this.size = new Float32Array(C);
    this.grow = new Float32Array(C);
    this.age = new Float32Array(C);
    this.life = new Float32Array(C);
    this.peak = new Float32Array(C);
    this.seed = new Float32Array(C);
    this.rot = new Float32Array(C);
    this.spin = new Float32Array(C);
    this.dark = new Float32Array(C);
    this.heat = new Float32Array(C);
    this.add = new Float32Array(C);
    this.drag = new Float32Array(C);
    this.buoy = new Float32Array(C);
    this.fadeIn = new Float32Array(C);
    this.brown = new Float32Array(C);
    this.kind = new Uint8Array(C);
    this.plume = new Uint8Array(C);
    this.ca = new Float32Array(C);
    this.cr = new Float32Array(C);
    this.ch = new Float32Array(C);
    this.cu = new Float32Array(C);
    this.ct = new Float32Array(C);
    this.ck = new Float32Array(C);
    this.keys = new Float64Array(C);
    for (let i = 0; i < MAXP; i++) {
      this.plumes.push({ used: false, on: false, x: 0, y: 0, z: 0, top: 0, hc: 6000, jet: 200, r0: 250, widen: 0.12, umbR: 6000, spread: 25, heat: 1, wx: 8, wz: 0, rise: 110, flash: 0, fx: 0, fy: 0, fz: 0 });
    }
  }

  init(): void {
    const total = this.hard + 16;
    const g = new THREE.InstancedBufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], 3));
    g.setIndex([0, 1, 2, 0, 2, 3]);
    this.aP = new THREE.InstancedBufferAttribute(new Float32Array(total * 4), 4);
    this.aQ = new THREE.InstancedBufferAttribute(new Float32Array(total * 4), 4);
    this.aR = new THREE.InstancedBufferAttribute(new Float32Array(total * 4), 4);
    for (const a of [this.aP, this.aQ, this.aR]) a.setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('aP', this.aP);
    g.setAttribute('aQ', this.aQ);
    g.setAttribute('aR', this.aR);
    g.instanceCount = 0;
    const G = GLOBAL_UNIFORMS;
    this.mat = new THREE.ShaderMaterial({
      name: 'eruption.ash',
      vertexShader: VERT,
      fragmentShader: FRAG,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      blending: THREE.CustomBlending,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
      uniforms: {
        uTSquash: TERRAIN_UNIFORMS.uTSquash,
        uTHaze: TERRAIN_UNIFORMS.uTHaze,
        uFogColor: G.uFogColor,
        uFogFar: G.uFogFar,
        uFogDensity: G.uFogDensity,
        uSunColor: G.uSunColor,
        uNight: G.uNight,
        uSunView: this.uSunView,
        uUpView: this.uUpView,
        uWHaze: WONDER_UNIFORMS.uWHaze,
        uFlashCol: this.uFlashCol,
      },
    });
    this.geo = g;
    const m = new THREE.Mesh(g, this.mat);
    m.name = 'eruption.ash';
    m.frustumCulled = false;
    m.renderOrder = 4;
    m.userData.noOriginShift = true;
    m.userData.warmup = true;
    m.visible = false;
    this.mesh = m;
    this.ctx.engine.scene.add(m);
    this.offs.push(
      this.ctx.events.on('originShift', (e) => {
        const dx = e.delta.x, dz = e.delta.z;
        for (let i = 0; i < this.n; i++) {
          if (this.kind[i] === 1) continue; // column puffs follow their plume (the owner rewrites it)
          this.px[i] -= dx;
          this.pz[i] -= dz;
        }
        for (const p of this.plumes) {
          p.x -= dx;
          p.z -= dz;
          p.fx -= dx;
          p.fz -= dz;
        }
      }),
    );
  }

  get count(): number {
    return this.n;
  }

  /** Live cap (quality): extra puffs beyond it recycle the most faded ones. */
  setCap(c: number): void {
    this.cap = Math.max(16, Math.min(this.hard, c | 0));
    while (this.n > this.cap) this.kill(this.n - 1);
  }

  /** A free slot (recycles the most faded puff when full; -1 if every puff is still young). */
  private slot(): number {
    if (this.n < this.cap) return this.n++;
    let best = -1, bk = 0.35;
    for (let k = 0; k < this.n; k++) {
      const f = this.age[k] / this.life[k];
      if (f > bk) {
        bk = f;
        best = k;
      }
    }
    return best;
  }

  /** A free puff (LOCAL). grow = m/s, buoy = vertical accel (m/s²), dark 0 steam … 1 black ash, heat = underglow. */
  puff(x: number, y: number, z: number, vx: number, vy: number, vz: number, size: number, grow: number, life: number, alpha: number, dark: number, heat = 0, drag = 0.25, buoy = 0.6, fadeIn = 1.2, brown = 0): boolean {
    const i = this.slot();
    if (i < 0) return false;
    this.base(i, size, life, alpha, dark, heat);
    this.kind[i] = 0;
    this.px[i] = x;
    this.py[i] = y;
    this.pz[i] = z;
    this.vx[i] = vx;
    this.vy[i] = vy;
    this.vz[i] = vz;
    this.grow[i] = grow;
    this.drag[i] = drag;
    this.buoy[i] = buoy;
    this.fadeIn[i] = fadeIn;
    this.brown[i] = brown;
    return true;
  }

  /** A column puff of plume p: starts at the vent at radial fraction rho (0..1), lives `life` s in all. */
  columnPuff(p: number, rho: number, life: number, alpha: number, dark: number, h0 = 0): boolean {
    const P = this.plumes[p];
    if (!P?.on) return false;
    const i = this.slot();
    if (i < 0) return false;
    this.base(i, P.r0, life, alpha, dark, P.heat);
    this.kind[i] = 1;
    this.plume[i] = p;
    this.ca[i] = Math.random() * Math.PI * 2;
    this.cr[i] = rho;
    this.ch[i] = h0;
    this.cu[i] = -1;
    this.ct[i] = 0;
    this.ck[i] = 0.74 + Math.random() * 0.2;
    this.fadeIn[i] = 0.6;
    this.grow[i] = 0;
    this.drag[i] = 0;
    this.buoy[i] = 0;
    this.vx[i] = this.vy[i] = this.vz[i] = 0;
    this.columnPos(i, P);
    return true;
  }

  private base(i: number, size: number, life: number, alpha: number, dark: number, heat: number): void {
    this.size[i] = size;
    this.age[i] = 0;
    this.life[i] = Math.max(0.5, life);
    this.peak[i] = alpha;
    this.seed[i] = Math.random();
    this.rot[i] = Math.random() * Math.PI * 2;
    this.spin[i] = (Math.random() - 0.5) * 0.05;
    this.dark[i] = dark;
    this.heat[i] = heat;
    this.add[i] = 0;
    this.brown[i] = 0;
  }

  /** The plume ends: its puffs become free puffs drifting with the wind aloft (they keep their place and look). */
  release(p: number): void {
    const P = this.plumes[p];
    if (!P) return;
    for (let i = 0; i < this.n; i++) {
      if (this.kind[i] !== 1 || this.plume[i] !== p) continue;
      this.kind[i] = 0;
      const inUmb = this.cu[i] >= 0;
      this.vx[i] = P.wx * (inUmb ? 1 : 0.6);
      this.vz[i] = P.wz * (inUmb ? 1 : 0.6);
      this.vy[i] = inUmb ? 0 : -4; // the collapsing column sags
      this.drag[i] = 0.02;
      this.buoy[i] = 0;
      this.grow[i] = inUmb ? 3 : 6;
      // what remains fades over the next 40–90 s
      const left = 40 + Math.random() * 50;
      this.life[i] = this.age[i] + left;
    }
    P.on = false;
    P.used = false;
  }

  /** Kill every puff of a plume at once (restore). */
  clearPlume(p: number): void {
    for (let i = this.n - 1; i >= 0; i--) if (this.kind[i] === 1 && this.plume[i] === p) this.kill(i);
    if (this.plumes[p]) this.plumes[p].on = this.plumes[p].used = false;
  }

  /** A free plume slot (allocated, not lit yet), or -1. */
  allocPlume(): number {
    for (let p = 0; p < MAXP; p++) {
      const P = this.plumes[p];
      if (P.used || P.on) continue;
      P.used = true;
      P.on = false;
      P.flash = 0;
      return p;
    }
    return -1;
  }

  /** Fixed additive glow this frame (crater / fountain glow). heat = brightness (≈ 0.5–3). */
  glow(x: number, y: number, z: number, size: number, heat: number, alpha = 1): void {
    if (this.fixedN >= 16) return;
    const o = this.fixedN * 6;
    const D = this.fixedData;
    D[o] = x;
    D[o + 1] = y;
    D[o + 2] = z;
    D[o + 3] = size;
    D[o + 4] = heat;
    D[o + 5] = alpha;
    this.fixedN++;
  }

  private columnPos(i: number, P: Plume): void {
    const h = this.ch[i];
    const hc = Math.max(500, P.hc);
    const hf = Math.min(1.1, h / hc);
    // shear: the column bends downwind with height (the wind grows aloft, the puff took h / rise seconds to get there)
    const sh = hf * (h / Math.max(30, P.rise)) * 0.5;
    let x = P.x + P.wx * sh, z = P.z + P.wz * sh;
    const a = this.ca[i];
    if (this.cu[i] < 0) {
      const rr = (P.r0 + P.widen * h) * this.cr[i];
      x += Math.cos(a) * rr;
      z += Math.sin(a) * rr;
      this.size[i] = (P.r0 + P.widen * h) * (0.62 + 0.3 * this.cr[i]);
    } else {
      const u = this.cu[i];
      const t = this.ct[i];
      x += Math.cos(a) * u + P.wx * t;
      z += Math.sin(a) * u + P.wz * t;
      this.size[i] = Math.min(2400, (P.r0 + P.widen * hc) * 0.8 + 260 + t * 9);
    }
    this.px[i] = x;
    this.py[i] = P.y + h;
    this.pz[i] = z;
  }

  update(dt: number): void {
    const mesh = this.mesh;
    if (!mesh || !this.aP || !this.aQ || !this.aR || !this.geo) return;
    const cam = this.ctx.engine.camera;
    _sun.copy(GLOBAL_UNIFORMS.uSunDir.value).transformDirection(cam.matrixWorldInverse);
    this.uSunView.value.copy(_sun);
    _up.set(0, 1, 0).transformDirection(cam.matrixWorldInverse);
    this.uUpView.value.copy(_up);
    const total = this.n + this.fixedN;
    if (!total) {
      this.geo.instanceCount = 0;
      mesh.visible = false;
      return;
    }
    mesh.visible = true;
    const W = this.wind;
    // ── simulate ──
    for (let i = 0; i < this.n; i++) {
      this.age[i] += dt;
      if (this.age[i] >= this.life[i]) {
        this.kill(i);
        i--;
        continue;
      }
      this.rot[i] += this.spin[i] * dt;
      if (this.kind[i] === 1) {
        const P = this.plumes[this.plume[i]];
        if (!P.on) {
          this.kind[i] = 0;
          continue;
        }
        if (this.cu[i] < 0) {
          const hc = Math.max(500, P.hc);
          const h = this.ch[i];
          // rise: the jet slows with height; the front (P.top) caps it
          const w = P.jet * Math.pow(Math.max(0, 1 - h / hc), 0.65) + 4;
          this.ch[i] = Math.min(h + w * dt, Math.max(P.top, 60));
          if (this.ch[i] >= this.ck[i] * hc && P.top >= this.ck[i] * hc) this.cu[i] = (P.r0 + P.widen * this.ch[i]) * this.cr[i];
        } else {
          // umbrella: spread out radially (slowing as it nears the edge), settle into a layer near the top
          const u = this.cu[i];
          const k = Math.max(0.08, 1 - u / Math.max(500, P.umbR));
          this.cu[i] = u + P.spread * k * dt;
          this.ct[i] += dt;
          const layer = P.hc * (0.84 + 0.12 * this.cr[i]);
          this.ch[i] += (layer - this.ch[i]) * Math.min(1, 0.15 * dt);
        }
        this.columnPos(i, P);
        continue;
      }
      const dr = Math.exp(-this.drag[i] * dt);
      this.vx[i] = W.x + (this.vx[i] - W.x) * dr;
      this.vz[i] = W.z + (this.vz[i] - W.z) * dr;
      this.vy[i] = this.vy[i] * dr + this.buoy[i] * dt;
      this.px[i] += this.vx[i] * dt;
      this.py[i] += this.vy[i] * dt;
      this.pz[i] += this.vz[i] * dt;
      this.size[i] += this.grow[i] * dt;
      this.grow[i] *= Math.exp(-0.05 * dt);
    }
    // ── flash decay ──
    for (const P of this.plumes) P.flash *= Math.exp(-dt * 9);
    // ── sort far → near (key = quantised depth, index in the low bits) ──
    cam.getWorldDirection(_fwd);
    const cx = cam.position.x, cy = cam.position.y, cz = cam.position.z;
    const n = this.n;
    const K = this.keys;
    for (let i = 0; i < n; i++) {
      const d = (this.px[i] - cx) * _fwd.x + (this.py[i] - cy) * _fwd.y + (this.pz[i] - cz) * _fwd.z;
      const q = Math.max(0, Math.min(4e6, 2e6 - d * 4)); // larger depth → smaller key → drawn first
      K[i] = Math.floor(q) * 1024 + i;
    }
    // unused keys sort to the end (no subarray view: no allocation)
    K.fill(Infinity, n);
    K.sort();
    const P = this.aP.array as Float32Array;
    const Q = this.aQ.array as Float32Array;
    const R = this.aR.array as Float32Array;
    for (let s = 0; s < n; s++) {
      const i = K[s] % 1024;
      const f = this.age[i] / this.life[i];
      const alpha = this.peak[i] * Math.min(1, this.age[i] / this.fadeIn[i]) * (1 - Math.max(0, (f - 0.55) / 0.45));
      let fl = 0;
      if (this.kind[i] === 1) {
        const pl = this.plumes[this.plume[i]];
        if (pl.flash > 0.01) {
          const dx = this.px[i] - pl.fx, dy = this.py[i] - pl.fy, dz = this.pz[i] - pl.fz;
          fl = pl.flash * Math.exp(-(dx * dx + dy * dy + dz * dz) / (2 * 1100 * 1100));
        }
      }
      const o = s * 4;
      P[o] = this.px[i];
      P[o + 1] = this.py[i];
      P[o + 2] = this.pz[i];
      P[o + 3] = this.size[i];
      Q[o] = alpha;
      Q[o + 1] = this.seed[i];
      Q[o + 2] = this.rot[i];
      Q[o + 3] = this.dark[i];
      R[o] = this.kind[i] === 1 && this.cu[i] < 0 ? this.heat[i] * Math.max(0, 1 - this.ch[i] / 1800) : this.heat[i];
      R[o + 1] = this.add[i];
      R[o + 2] = fl * 2.4;
      R[o + 3] = this.brown[i];
    }
    // fixed glows last (additive: order doesn't matter)
    const D = this.fixedData;
    for (let k = 0; k < this.fixedN; k++) {
      const s = n + k;
      const o = s * 4, d = k * 6;
      P[o] = D[d];
      P[o + 1] = D[d + 1];
      P[o + 2] = D[d + 2];
      P[o + 3] = D[d + 3];
      Q[o] = D[d + 5];
      Q[o + 1] = k * 0.37;
      Q[o + 2] = 0;
      Q[o + 3] = 0;
      R[o] = D[d + 4];
      R[o + 1] = 1;
      R[o + 2] = 0;
      R[o + 3] = 0;
    }
    this.fixedN = 0;
    this.geo.instanceCount = total;
    setUpdateRange(this.aP, total * 4);
    this.aP.needsUpdate = true;
    setUpdateRange(this.aQ, total * 4);
    this.aQ.needsUpdate = true;
    setUpdateRange(this.aR, total * 4);
    this.aR.needsUpdate = true;
  }

  private kill(i: number): void {
    const j = --this.n;
    if (i === j) return;
    this.px[i] = this.px[j];
    this.py[i] = this.py[j];
    this.pz[i] = this.pz[j];
    this.vx[i] = this.vx[j];
    this.vy[i] = this.vy[j];
    this.vz[i] = this.vz[j];
    this.size[i] = this.size[j];
    this.grow[i] = this.grow[j];
    this.age[i] = this.age[j];
    this.life[i] = this.life[j];
    this.peak[i] = this.peak[j];
    this.seed[i] = this.seed[j];
    this.rot[i] = this.rot[j];
    this.spin[i] = this.spin[j];
    this.dark[i] = this.dark[j];
    this.heat[i] = this.heat[j];
    this.add[i] = this.add[j];
    this.drag[i] = this.drag[j];
    this.buoy[i] = this.buoy[j];
    this.fadeIn[i] = this.fadeIn[j];
    this.brown[i] = this.brown[j];
    this.kind[i] = this.kind[j];
    this.plume[i] = this.plume[j];
    this.ca[i] = this.ca[j];
    this.cr[i] = this.cr[j];
    this.ch[i] = this.ch[j];
    this.cu[i] = this.cu[j];
    this.ct[i] = this.ct[j];
    this.ck[i] = this.ck[j];
  }

  /** Column puffs of plume p (status / emission control). */
  columnCount(p: number): number {
    let c = 0;
    for (let i = 0; i < this.n; i++) if (this.kind[i] === 1 && this.plume[i] === p) c++;
    return c;
  }

  clear(): void {
    this.n = 0;
    this.fixedN = 0;
    for (const p of this.plumes) p.on = p.used = false;
    if (this.geo) this.geo.instanceCount = 0;
    if (this.mesh) this.mesh.visible = false;
  }

  dispose(): void {
    for (const f of this.offs) f();
    this.offs.length = 0;
    this.mesh?.removeFromParent();
    this.geo?.dispose();
    this.mat?.dispose();
    this.mesh = null;
    this.geo = null;
    this.mat = null;
  }
}
