import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../core/uniforms';
import type { GameContext } from '../game/contracts';
import { defineFeatureConfig } from '../game/features';
import { HAZE_AMOUNT_PARS, HORIZON_UNIFORMS } from '../terrain/horizon';
import { len2 } from '../core/math';
import type { ParticlePool, Spawn } from './ParticlePool';
import { CELL, RAMP } from './textures';
import { WhiteOut } from './blast/WhiteOut';

/**
 * F10 · Visible from 10 km: smoke columns, mushrooms, dust and steam plumes that mark the horizon for minutes after
 * every big crash (owner T8, created by Fx). ONE instanced mesh for every column (a tapered 12 × 8 cylinder, billowed,
 * leaned downwind, closed into a dome / anvil / mushroom cap in the vertex shader) + ONE instanced mesh of additive
 * camera-facing glow quads (night fire glow under burning columns, the mushroom's red cap underside) = 2 draw calls.
 *  - Plumes are ABSOLUTE (x/z + origin.offset); local instance positions are rewritten every frame (≤ 48), so there is
 *    no originShift handler and the meshes are `noOriginShift`.
 *  - Never clipped by the far plane: W04's far squash (uTSquash) then a hard clamp to 0.95 × camera.far.
 *  - Near the source the particle smoke owns the view: per-fragment fade 200 → 400 m (config nearFade).
 *  - Thin haze (fogScale × the aerial perspective) so they read 10+ km away.
 *  - Persist through reset (R) and teleports; `clear()` (god menu / `plumes clear`) removes them.
 * Extras: ember storms (night, nearest 4 burning columns within 2 km, High), ash fall within 400 m downwind of a big
 * column (High), a soot-dark tint + turbulence shake when the camera flies through a column. The tint follows the
 * smoke the camera can really see around it (`density`), eased both ways; `plumes tint off` (setTint) = clean takes.
 */

export type PlumeKind = 'smoke' | 'mushroom' | 'dust' | 'fire' | 'steam';
export const PLUME_KINDS: readonly PlumeKind[] = ['smoke', 'mushroom', 'dust', 'fire', 'steam'];
const KIND_ID: Record<PlumeKind, number> = { smoke: 0, mushroom: 1, dust: 2, fire: 3, steam: 4 };

export interface PlumeOpts {
  /** LOCAL base position (scene coordinates); y = the ground / water under it. */
  position: THREE.Vector3;
  kind: PlumeKind | string;
  /** Column height (m). Default: the kind's default. */
  height?: number;
  /** Top width (m). Default: the kind's default. */
  width?: number;
  /** Life in s (fade-out included). Default: the kind's default. */
  life?: number;
  /** Fire glow at the base 0..1 (smoke default 0.6, fire 1). */
  glow?: number;
  source?: string;
  /** T8-N05: paint colour (sRGB hex) for coloured smoke, or 'rainbow' (the rainbow nuke's banded mushroom). */
  tint?: number | 'rainbow';
}

/** Read-only view of a live plume (ABSOLUTE x/z). */
export interface PlumeInfo {
  readonly id: number;
  readonly kind: PlumeKind;
  readonly x: number;
  readonly z: number;
  readonly y: number;
  readonly height: number;
  readonly width: number;
  /** Seconds since it appeared / until it is gone. */
  readonly age: number;
  readonly left: number;
  readonly alpha: number;
  readonly source: string;
}

export const PLUMES = defineFeatureConfig('farplumes', {
  /** Max plumes by quality (phones use `mobile`). New ones replace the oldest fading ones. */
  cap: { low: 16, medium: 32, high: 48, mobile: 16 } as Record<string, number>,
  fadeIn: 6,
  fadeOut: 60,
  /** × the aerial-perspective haze (plumes read through haze up to 12 km). */
  fogScale: 0.35,
  /** Camera distance (m) where the far plume starts / is fully drawn (the particle smoke owns the close view). */
  nearFade: [200, 400] as [number, number],
  /**
   * The source's particle smoke is gone after ~nearHold s (F01 huge column 90 s): then the plume is drawn closer too
   * (`nearLate`, over 20 s), so you can fly into a column you saw from far away.
   */
  nearHold: 120,
  nearLate: [40, 140] as [number, number],
  /** Two plumes closer than this (m) merge: the bigger one grows. */
  merge: 150,
  /** Column climb time (s): grows from 25 % to full height. */
  climb: 40,
  /** Top lean = wind × height × lean (spec: 0.6 / 10), clamped to ± maxLean × height. */
  lean: 0.06,
  maxLean: 0.7,
  /** Overall opacity. */
  alpha: 0.85,
  /** Kinds: default height / top width / life (s) / base glow, and the clamps [min, max] for height and width. */
  kinds: {
    smoke: { height: 400, width: 260, life: 420, glow: 0.6, hMin: 80, hMax: 1500, wMin: 60, wMax: 700 },
    mushroom: { height: 3000, width: 2000, life: 360, glow: 1, hMin: 1500, hMax: 4500, wMin: 800, wMax: 2600 },
    dust: { height: 250, width: 450, life: 180, glow: 0, hMin: 60, hMax: 700, wMin: 120, wMax: 1000 },
    fire: { height: 0, width: 150, life: 240, glow: 1, hMin: 0, hMax: 0, wMin: 40, wMax: 350 },
    steam: { height: 500, width: 300, life: 180, glow: 0, hMin: 100, hMax: 1000, wMin: 80, wMax: 600 },
  } as Record<PlumeKind, { height: number; width: number; life: number; glow: number; hMin: number; hMax: number; wMin: number; wMax: number }>,
  /** Mushroom cap underside glows red for this long (s). */
  capGlow: 60,
  embers: { on: true, range: 2000, plumes: 4, perSecond: 14, minGlow: 0.35 },
  ash: { on: true, range: 400, minHeight: 300, perSecond: 40 },
  /**
   * Flying through a column: soot tint (0..1, `on` = the `plumes tint on|off` film switch), its ease in / out time
   * constants (real s) and camera trauma.
   */
  soot: { on: true, tint: 0.55, easeIn: 0.45, easeOut: 0.4, trauma: 0.45 },
});

interface Plume {
  active: boolean;
  id: number;
  kind: number;
  ax: number;
  ay: number;
  az: number;
  H: number;
  W: number;
  /** Size after the last merge: H / W ease toward it (a jump in one frame reads as a veil popping over the picture). */
  toH: number;
  toW: number;
  /** 0 = far near-fade (the particle smoke owns the close view) .. 1 = `nearLate`; eased, see update(). */
  late: number;
  born: number;
  /** While the real particle smoke may still stand at the source (clock s): full near fade until then. */
  nearUntil: number;
  /** Fade-in start (= born, or later when a fading plume is revived by a merge). */
  fin: number;
  end: number;
  glow: number;
  seed: number;
  lx: number;
  lz: number;
  alpha: number;
  source: string;
  /** T8-N05: -1 none, ≥ 0 sRGB hex, -2 rainbow bands. */
  tint: number;
}

const SEG_R = 12;
const SEG_H = 8;

const VERT = /* glsl */ `
attribute vec4 aPP; // local x, base y, local z, seed
attribute vec4 aPA; // height, base radius, top radius, alpha
attribute vec4 aPB; // lean x, lean z, kind, hot
attribute vec4 aPC; // near fade start, end (m), tint (T8-N05: -1 none, sRGB int, -2 rainbow), -
uniform float uTime;
uniform float uCamFar;
uniform vec3 uTSquash;
uniform vec4 uTHaze;
varying vec3 vW;
varying vec3 vN;
varying vec3 vRing;
varying float vA;
varying float vD;
varying float vHot;
varying float vSeed;
varying float vKind;
varying vec2 vNear;
varying float vTint;
void main() {
  float y = position.y;
  vec2 rc = normalize(position.xz + vec2(1e-5));
  float ang = atan(rc.y, rc.x);
  float seed = aPP.w;
  float kind = aPB.z;
  float t = uTime;
  float H = aPA.x;
  float r;
  float yy = y;
  vec3 nrm;
  if (kind > 0.5 && kind < 1.5) {
    // mushroom: a thin stem, a skirt ring, then a fat cap rolling over (dome closed at the top)
    float stem = mix(aPA.y, aPA.z * 0.16, smoothstep(0.0, 0.5, y));
    float capY = smoothstep(0.58, 0.8, y);
    float cap = aPA.z * sqrt(max(0.0, 1.0 - pow(max(0.0, y - 0.8) / 0.2, 2.0)));
    r = mix(stem, cap, capY);
    // a skirt (condensation ring) around the stem
    r += aPA.z * 0.06 * exp(-pow((y - 0.42) / 0.04, 2.0));
    yy = y < 0.8 ? y : 0.8 + (y - 0.8) * 0.9;
    float roll = 0.12 * sin(ang * 4.0 + seed * 3.0 + t * 0.05) + 0.08 * sin(y * 14.0 - t * 0.12 + seed);
    r *= 1.0 + roll * capY + 0.12 * sin(y * 9.0 - t * 0.2 + ang * 2.0) * (1.0 - capY);
    nrm = vec3(rc.x, mix(0.15, 1.2, smoothstep(0.82, 1.0, y)) - 0.6 * capY * (1.0 - smoothstep(0.75, 0.85, y)), rc.y);
  } else {
    // column: fat at the base, tapering, spreading into an anvil at the top
    float spread = smoothstep(0.68, 1.0, y);
    r = mix(aPA.y, aPA.z, pow(y, 0.62)) * (1.0 + 0.55 * spread * spread);
    float b = 0.14 * sin(y * 7.0 - t * 0.18 + seed * 5.0 + 1.7 * sin(ang * 3.0 + seed * 2.0))
            + 0.07 * sin(y * 19.0 - t * 0.4 + ang * 2.0 + seed)
            + 0.05 * sin(ang * 5.0 + y * 4.0 + seed * 3.0);
    r *= 1.0 + b;
    nrm = vec3(rc.x, 0.2 + 0.7 * spread, rc.y);
  }
  vec3 p = aPP.xyz + vec3(rc.x * r, yy * H, rc.y * r);
  p.xz += aPB.xy * pow(y, 1.5);
  vec4 wp = modelMatrix * vec4(p, 1.0);
  vW = wp.xyz;
  vN = normalize(nrm);
  vRing = vec3(rc * 2.0, y);
  vec4 mv = viewMatrix * wp;
  float d = length(mv.xyz);
  vD = d;
  if (uTHaze.z > 0.5 && d > uTSquash.x) {
    float d2 = uTSquash.x + (uTSquash.y - uTSquash.x) * (1.0 - exp(-(d - uTSquash.x) / uTSquash.z));
    mv.xyz *= d2 / d;
    d = d2;
  }
  float lim = uCamFar * 0.95;
  if (d > lim) mv.xyz *= lim / d;
  gl_Position = projectionMatrix * mv;
  vA = aPA.w;
  vHot = aPB.w;
  vSeed = seed;
  vKind = kind;
  vNear = aPC.xy;
  vTint = aPC.z;
}
`;

const FRAG = /* glsl */ `
uniform float uTime;
uniform float uNight;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform vec3 uFogColor;
uniform float uFogFar;
uniform float uFogScale;
${HAZE_AMOUNT_PARS}
varying vec3 vW;
varying vec3 vN;
varying vec3 vRing;
varying float vA;
varying float vD;
varying float vHot;
varying float vSeed;
varying float vKind;
varying vec2 vNear;
varying float vTint;
float pHash(vec3 p) {
  p = fract(p * 0.1031);
  p += dot(p, p.yzx + 33.33);
  return fract((p.x + p.y) * p.z);
}
float pNoise(vec3 p) {
  vec3 i = floor(p);
  vec3 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(pHash(i), pHash(i + vec3(1, 0, 0)), f.x), mix(pHash(i + vec3(0, 1, 0)), pHash(i + vec3(1, 1, 0)), f.x), f.y),
             mix(mix(pHash(i + vec3(0, 0, 1)), pHash(i + vec3(1, 0, 1)), f.x), mix(pHash(i + vec3(0, 1, 1)), pHash(i + vec3(1, 1, 1)), f.x), f.y), f.z);
}
void main() {
  float y = vRing.z;
  vec3 V = normalize(vW - cameraPosition);
  vec3 N = normalize(vN);
  bool mush = vKind > 0.5 && vKind < 1.5;
  // an edge-on surface thins out: reads as a round volume
  float a = vA * smoothstep(0.03, 0.6, abs(dot(N, V)));
  float n = 0.62 * pNoise(vec3(vRing.xy * 1.3 + vSeed * 7.0, y * 9.0 - uTime * 0.035))
          + 0.38 * pNoise(vec3(vRing.xy * 3.1 - vSeed, y * 23.0 - uTime * 0.06));
  a *= 0.5 + 0.65 * n;
  if (!mush) a *= 1.0 - smoothstep(0.76 + 0.14 * n, 1.0, y);
  a *= smoothstep(0.0, 0.035, y);
  a *= smoothstep(vNear.x, vNear.y, vD);
  if (a < 0.004) discard;
  // colour per kind: smoke grey-lavender, dust sand, steam white, mushroom brown-grey
  vec3 shade = vec3(0.34, 0.32, 0.41);
  vec3 litC = vec3(0.72, 0.65, 0.58);
  float soot = 0.6;
  if (vKind > 1.5 && vKind < 2.5) { shade = vec3(0.5, 0.44, 0.44); litC = vec3(0.9, 0.78, 0.6); soot = 0.85; }
  else if (vKind > 3.5) { shade = vec3(0.66, 0.7, 0.8); litC = vec3(1.0, 0.98, 0.95); soot = 0.95; }
  else if (mush) { shade = vec3(0.42, 0.36, 0.4); litC = vec3(0.86, 0.72, 0.6); soot = 0.7; }
  float lit = clamp(0.5 + 0.5 * dot(N, uSunDir), 0.0, 1.0);
  vec3 col = mix(shade, litC * uSunColor, lit);
  col *= mix(soot, 1.0, smoothstep(0.0, 0.45, y)) * (0.86 + 0.22 * n);
  if (vTint > -1.5) {
    // T8-N05: paint-coloured smoke (sRGB int → linear-ish)
    if (vTint > -0.5) {
      float ti = floor(vTint + 0.5);
      vec3 tc = vec3(floor(ti / 65536.0), mod(floor(ti / 256.0), 256.0), mod(ti, 256.0)) / 255.0;
      tc = pow(tc, vec3(2.2));
      col = mix(col, tc * mix(0.45, 1.15, lit) * uSunColor, 0.72);
    }
  } else {
    // T8-N05 rainbow nuke: hue bands up the column / cap (red low, violet high)
    float hb = clamp(y * 1.15 + 0.04 * n, 0.0, 0.999) * 6.0;
    vec3 rb = clamp(abs(mod(hb * 0.833 + vec3(0.0, 4.0, 2.0), 6.0) - 3.0) - 1.0, 0.0, 1.0);
    rb = pow(rb, vec3(2.2)) * 1.1;
    col = mix(col, rb * mix(0.5, 1.2, lit) * uSunColor, 0.8);
  }
  col = mix(col, vec3(0.07, 0.08, 0.12) * (vKind > 3.5 ? 2.0 : 1.0), uNight * 0.88);
  // fire under it lights its base; a fresh mushroom glows red under its cap
  float flick = 0.85 + 0.15 * sin(uTime * 6.0 + vSeed * 11.0 + vRing.x * 3.0);
  float hot = mush ? vHot * smoothstep(0.55, 0.72, y) * (1.0 - smoothstep(0.82, 0.92, y)) + vHot * 0.6 * (1.0 - smoothstep(0.0, 0.25, y))
                   : vHot * (1.0 - smoothstep(0.0, 0.22, y));
  col += vec3(1.0, 0.4, 0.12) * hot * flick * mix(0.35, 1.8, uNight);
  // aerial perspective, thinner than the ground's
  float hz = hazeAmount(vD * uFogScale, cameraPosition.y, vW.y, uFogFar);
  col = mix(col, uFogColor, hz * 0.85);
  a *= 1.0 - 0.45 * hz;
  gl_FragColor = vec4(col, min(a, 0.95));
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

const GLOW_VERT = /* glsl */ `
attribute vec4 aGP; // local x, y, z, size
attribute vec4 aGC; // intensity, seed, -, -
uniform float uTime;
uniform float uCamFar;
uniform vec3 uTSquash;
uniform vec4 uTHaze;
varying vec2 vUv;
varying float vI;
varying float vD;
void main() {
  vec4 mv = viewMatrix * vec4(aGP.xyz, 1.0);
  float d = length(mv.xyz);
  vD = d;
  float flick = 0.85 + 0.1 * sin(uTime * 3.7 + aGC.y * 13.0) + 0.05 * sin(uTime * 11.0 + aGC.y * 7.0);
  mv.xy += position.xy * aGP.w * flick;
  // keep the glow's screen size when squashed: scale the whole quad toward the camera
  float s = 1.0;
  if (uTHaze.z > 0.5 && d > uTSquash.x) {
    float d2 = uTSquash.x + (uTSquash.y - uTSquash.x) * (1.0 - exp(-(d - uTSquash.x) / uTSquash.z));
    s = d2 / d;
  }
  float lim = uCamFar * 0.95;
  if (d * s > lim) s = lim / d;
  mv.xyz *= s;
  gl_Position = projectionMatrix * mv;
  vUv = position.xy;
  vI = aGC.x;
}
`;

const GLOW_FRAG = /* glsl */ `
uniform vec2 uNearFade;
varying vec2 vUv;
varying float vI;
varying float vD;
void main() {
  float r = length(vUv);
  float g = exp(-r * r * 5.0) * (1.0 - smoothstep(0.8, 1.0, r));
  g *= vI * smoothstep(uNearFade.x * 0.75, uNearFade.y, vD);
  if (g < 0.003) discard;
  vec3 c = mix(vec3(1.0, 0.32, 0.06), vec3(1.0, 0.75, 0.35), g);
  gl_FragColor = vec4(c * g * 1.6, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

/** What FarPlumes needs from Fx (the particle pools for embers / ash, the fx clock). */
export interface PlumeHost {
  readonly s: Spawn;
  readonly glow: ParticlePool;
  readonly main: ParticlePool;
  readonly time: number;
  readonly wind: THREE.Vector3;
  readonly fxOk: boolean;
}

const _cam = new THREE.Vector3();

export class FarPlumes {
  private readonly list: Plume[] = [];
  private seq = 0;
  private clock = 0;
  private mesh: THREE.Mesh | null = null;
  private geo: THREE.InstancedBufferGeometry | null = null;
  private mat: THREE.ShaderMaterial | null = null;
  private aP: THREE.InstancedBufferAttribute | null = null;
  private aA: THREE.InstancedBufferAttribute | null = null;
  private aB: THREE.InstancedBufferAttribute | null = null;
  private aC: THREE.InstancedBufferAttribute | null = null;
  private gMesh: THREE.Mesh | null = null;
  private gGeo: THREE.InstancedBufferGeometry | null = null;
  private gMat: THREE.ShaderMaterial | null = null;
  private gP: THREE.InstancedBufferAttribute | null = null;
  private gC: THREE.InstancedBufferAttribute | null = null;
  private readonly soot = new WhiteOut();
  private readonly camFar = { value: 10000 };
  private readonly nearFade = { value: new THREE.Vector2(200, 400) };
  private readonly fogScale = { value: 0.35 };
  private emberAcc = 0;
  private ashAcc = 0;
  private sootCool = 0;
  /** Eased soot tint over the frame (0..1). */
  private tint = 0;
  /** Stats for the agent state. */
  readonly stats = { added: 0, merged: 0, replaced: 0, drawn: 0, glows: 0, embers: 0, ash: 0, flownThrough: 0 };
  /** The plume the camera is inside (−1 = none). */
  inside = -1;

  constructor(private ctx: GameContext, private host: PlumeHost) {
    for (let i = 0; i < 48; i++) this.list.push({ active: false, id: 0, kind: 0, ax: 0, ay: 0, az: 0, H: 0, W: 0, toH: 0, toW: 0, late: 0, born: 0, nearUntil: 0, fin: 0, end: 0, glow: 0, seed: 0, lx: 0, lz: 0, alpha: 0, source: '', tint: -1 });
  }

  init(): void {
    const scene = this.ctx.engine.scene;
    const G = GLOBAL_UNIFORMS;
    // ── columns ──
    const cyl = new THREE.CylinderGeometry(1, 1, 1, SEG_R, SEG_H, true).translate(0, 0.5, 0);
    const g = new THREE.InstancedBufferGeometry();
    g.setIndex(cyl.getIndex());
    g.setAttribute('position', cyl.getAttribute('position'));
    cyl.dispose();
    this.aP = new THREE.InstancedBufferAttribute(new Float32Array(48 * 4), 4).setUsage(THREE.DynamicDrawUsage);
    this.aA = new THREE.InstancedBufferAttribute(new Float32Array(48 * 4), 4).setUsage(THREE.DynamicDrawUsage);
    this.aB = new THREE.InstancedBufferAttribute(new Float32Array(48 * 4), 4).setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('aPP', this.aP);
    g.setAttribute('aPA', this.aA);
    this.aC = new THREE.InstancedBufferAttribute(new Float32Array(48 * 4), 4).setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('aPB', this.aB);
    g.setAttribute('aPC', this.aC);
    g.instanceCount = 0;
    this.geo = g;
    const shared = {
      uTime: G.uTime, uCamFar: this.camFar, uNearFade: this.nearFade,
      uTSquash: HORIZON_UNIFORMS.uTSquash, uTHaze: HORIZON_UNIFORMS.uTHaze,
    };
    this.mat = new THREE.ShaderMaterial({
      name: 'fx-farplumes',
      uniforms: {
        ...shared, uNight: G.uNight, uSunDir: G.uSunDir, uSunColor: G.uSunColor, uFogColor: G.uFogColor, uFogFar: G.uFogFar,
        uFogScale: this.fogScale, uHHaze: HORIZON_UNIFORMS.uHHaze,
      },
      vertexShader: VERT,
      fragmentShader: FRAG,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      side: THREE.DoubleSide,
    });
    const m = new THREE.Mesh(g, this.mat);
    m.name = 'fx-farplumes';
    m.frustumCulled = false;
    m.renderOrder = 3;
    m.visible = false;
    m.userData.noOriginShift = true;
    m.userData.owner = 'farplumes';
    m.userData.warmup = true;
    scene.add(m);
    this.mesh = m;
    // ── night glows (additive quads) ──
    const quad = new THREE.PlaneGeometry(2, 2);
    const gg = new THREE.InstancedBufferGeometry();
    gg.setIndex(quad.getIndex());
    gg.setAttribute('position', quad.getAttribute('position'));
    quad.dispose();
    this.gP = new THREE.InstancedBufferAttribute(new Float32Array(48 * 4), 4).setUsage(THREE.DynamicDrawUsage);
    this.gC = new THREE.InstancedBufferAttribute(new Float32Array(48 * 4), 4).setUsage(THREE.DynamicDrawUsage);
    gg.setAttribute('aGP', this.gP);
    gg.setAttribute('aGC', this.gC);
    gg.instanceCount = 0;
    this.gGeo = gg;
    this.gMat = new THREE.ShaderMaterial({
      name: 'fx-farplumes-glow',
      uniforms: shared,
      vertexShader: GLOW_VERT,
      fragmentShader: GLOW_FRAG,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      blending: THREE.AdditiveBlending,
    });
    const gm = new THREE.Mesh(gg, this.gMat);
    gm.name = 'fx-farplumes-glow';
    gm.frustumCulled = false;
    gm.renderOrder = 4;
    gm.visible = false;
    gm.userData.noOriginShift = true;
    gm.userData.owner = 'farplumes';
    gm.userData.warmup = true;
    scene.add(gm);
    this.gMesh = gm;
    // ── soot tint (flying through a column) ──
    this.soot.mesh.userData.owner = 'farplumes';
    scene.add(this.soot.mesh);
  }

  // ─────────────────────────────── API ───────────────────────────────
  private cap(): number {
    const C = PLUMES.cap;
    const q = this.ctx.quality;
    const n = q.isMobile ? C.mobile : C[q.level ?? 'medium'] ?? C.medium;
    return Math.max(1, Math.min(48, n | 0));
  }

  /** A new plume (LOCAL base). Merges into a same-kind plume within `merge` m. Returns its id (0 = refused). */
  add(o: PlumeOpts): number {
    const p = o?.position;
    if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.z)) return 0;
    const kind = (PLUME_KINDS.includes(o.kind as PlumeKind) ? o.kind : 'smoke') as PlumeKind;
    const K = PLUMES.kinds[kind];
    const kid = KIND_ID[kind];
    const off = this.ctx.origin.offset;
    const ax = p.x + off.x, az = p.z + off.z;
    const ay = Number.isFinite(p.y) ? p.y : 0;
    const H = clamp(o.height ?? K.height, K.hMin, K.hMax);
    const W = clamp(o.width ?? K.width, K.wMin, K.wMax);
    const life = Math.max(10, o.life ?? K.life);
    const glow = clamp(o.glow ?? K.glow, 0, 1.5);
    const now = this.clock;
    // merge: the bigger one grows (smoke and fire merge together: a burning area under one column)
    const mergeR = PLUMES.merge;
    for (const q of this.list) {
      if (!q.active) continue;
      if (group(q.kind) !== group(kid) || len2(q.ax - ax, q.az - az) > mergeR) continue;
      const big = Math.max(q.toH, H), small = Math.min(q.toH, H);
      if (kid !== 3) {
        q.toH = Math.min(K.hMax, big + 0.08 * small);
        if (q.kind === 3) q.kind = kid; // a glow patch gets its column
      }
      q.toW = Math.min(PLUMES.kinds[kindName(q.kind)].wMax, Math.max(q.toW, W) + 0.05 * Math.min(q.toW, W));
      q.glow = Math.max(q.glow, glow);
      if (o.tint !== undefined) q.tint = o.tint === 'rainbow' ? -2 : o.tint & 0xffffff;
      q.nearUntil = now + PLUMES.nearHold;
      // a fading plume comes back (its fade-in restarts from where it is); the hold extends
      if (now + life > q.end) {
        if (q.end - now < PLUMES.fadeOut) q.fin = now - PLUMES.fadeIn * q.alpha;
        q.end = now + life;
      }
      this.stats.merged++;
      return q.id;
    }
    // a free slot within the cap, else replace the one closest to its end (fading ones first)
    const cap = this.cap();
    let slot: Plume | null = null;
    for (let i = 0; i < cap && !slot; i++) if (!this.list[i].active) slot = this.list[i];
    if (!slot) {
      let best = -1, score = Infinity;
      for (let i = 0; i < cap; i++) {
        const q = this.list[i];
        const s = q.end - now; // fading ones (end − fadeOut < now) have the smallest
        if (s < score) {
          score = s;
          best = i;
        }
      }
      slot = this.list[Math.max(0, best)];
      this.stats.replaced++;
    }
    slot.active = true;
    slot.id = ++this.seq;
    slot.kind = kid;
    slot.ax = ax;
    slot.ay = ay;
    slot.az = az;
    slot.H = slot.toH = H;
    slot.W = slot.toW = W;
    slot.late = 0;
    slot.born = now;
    slot.fin = now;
    slot.nearUntil = now + PLUMES.nearHold;
    slot.end = now + life;
    slot.glow = glow;
    slot.seed = (slot.id * 0.6180339) % 1 * 10;
    slot.alpha = 0;
    slot.source = o.source ?? 'api';
    slot.tint = o.tint === 'rainbow' ? -2 : typeof o.tint === 'number' ? o.tint & 0xffffff : -1;
    // start leaned with today's wind (no visible swing in)
    const w = GLOBAL_UNIFORMS.uWind.value;
    const lk = kid === 1 ? 0.35 : 1;
    slot.lx = clamp(w.x * PLUMES.lean, -PLUMES.maxLean, PLUMES.maxLean) * H * lk * 0.25;
    slot.lz = clamp(w.z * PLUMES.lean, -PLUMES.maxLean, PLUMES.maxLean) * H * lk * 0.25;
    this.stats.added++;
    this.ctx.events.emit('plumeAdded', { id: slot.id, x: ax, z: az, kind });
    return slot.id;
  }

  /** Remove every plume (god menu "Clear smoke plumes", `plumes clear`). Returns how many went. */
  clear(): number {
    let n = 0;
    for (const q of this.list) if (q.active) {
      q.active = false;
      n++;
    }
    this.inside = -1;
    this.tint = 0;
    this.soot.set(0);
    this.write();
    return n;
  }

  /** Film switch (`plumes tint on|off`): the soot tint inside a column. Off = gone from the next frame. */
  setTint(on: boolean): void {
    PLUMES.soot.on = on;
    if (on) return;
    this.tint = 0;
    this.soot.set(0);
  }

  /** The soot tint over the frame now (0..1). */
  get tintAmount(): number {
    return this.tint;
  }

  /** Remove one plume by id. */
  remove(id: number): boolean {
    for (const q of this.list) if (q.active && q.id === id) {
      q.active = false;
      this.write();
      return true;
    }
    return false;
  }

  get count(): number {
    let n = 0;
    for (const q of this.list) if (q.active) n++;
    return n;
  }

  /** Live plumes (a fresh array: commands / map / state only, not per frame). */
  plumes(): PlumeInfo[] {
    const out: PlumeInfo[] = [];
    const now = this.clock;
    for (const q of this.list) if (q.active) out.push({
      id: q.id, kind: kindName(q.kind), x: q.ax, z: q.az, y: q.ay, height: Math.round(q.toH), width: Math.round(q.toW),
      age: Math.round(now - q.born), left: Math.round(q.end - now), alpha: Math.round(q.alpha * 100) / 100, source: q.source,
    });
    return out;
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  /** Game dt (fx update). */
  /**
   * T8-N01 Atlas gale: plumes whose base is inside the cone from the LOCAL point (x, z) along (dx, dz) unit, within
   * `reach` m and cosHalf, lean hard away (k 0..1 per call; the wind eases them back over seconds); within `clearR`
   * smoke columns thin out (they end within a few seconds). Returns how many were pushed.
   */
  push(x: number, z: number, dx: number, dz: number, reach: number, cosHalf: number, k: number, clearR = 0): number {
    const off = this.ctx.origin.offset;
    const ax = x + off.x, az = z + off.z;
    let n = 0;
    for (const q of this.list) {
      if (!q.active) continue;
      const ex = q.ax - ax, ez = q.az - az;
      const d = Math.sqrt(ex * ex + ez * ez);
      if (d > reach || (d > 1 && (ex * dx + ez * dz) / d < cosHalf)) continue;
      const H = this.heightOf(q, this.clock);
      const m = PLUMES.maxLean * 1.4 * H;
      q.lx = clamp(q.lx + dx * H * 0.25 * k, -m, m);
      q.lz = clamp(q.lz + dz * H * 0.25 * k, -m, m);
      if (clearR > 0 && d < clearR && q.kind !== 1) q.end = Math.min(q.end, this.clock + PLUMES.fadeOut * 0.4);
      n++;
    }
    return n;
  }

  update(dt: number): void {
    this.clock += dt;
    const now = this.clock;
    const P = PLUMES;
    const kLean = 1 - Math.exp(-dt * 0.25);
    const kSize = 1 - Math.exp(-dt * 0.4);
    const w = GLOBAL_UNIFORMS.uWind.value;
    for (const q of this.list) {
      if (!q.active) continue;
      if (now >= q.end) {
        q.active = false;
        continue;
      }
      const fi = Math.min(1, Math.max(0, (now - q.fin) / P.fadeIn));
      const fo = Math.min(1, Math.max(0, (q.end - now) / P.fadeOut));
      q.alpha = fi * fo;
      q.H += (q.toH - q.H) * kSize;
      q.W += (q.toW - q.W) * kSize;
      q.late = clamp(q.late + (now >= q.nearUntil ? dt / 20 : -dt / 6), 0, 1);
      const H = this.heightOf(q, now);
      const lk = q.kind === 1 ? 0.35 : 1; // a 3 km mushroom leans less (its stem is a pillar of fire)
      const tx = clamp(w.x * P.lean, -P.maxLean, P.maxLean) * H * lk, tz = clamp(w.z * P.lean, -P.maxLean, P.maxLean) * H * lk;
      q.lx += (tx - q.lx) * kLean;
      q.lz += (tz - q.lz) * kLean;
    }
    this.write();
    this.camFar.value = this.ctx.engine.camera.far;
    this.nearFade.value.set(P.nearFade[0], P.nearFade[1]);
    this.fogScale.value = P.fogScale;
    this.extras(dt);
  }

  private heightOf(q: Plume, now: number): number {
    if (q.kind === 3) return 0;
    const climb = q.kind === 1 ? 25 : PLUMES.climb;
    const g = Math.sqrt(Math.min(1, Math.max(0, (now - q.born) / climb)));
    return q.H * (0.25 + 0.75 * g);
  }

  /**
   * How much VISIBLE smoke of this column surrounds a point (ABSOLUTE x / z), 0..1, smooth in every input: its opacity ×
   * how deep inside the shader's profile × whether its walls are drawn at all from in here (the near fade hides walls
   * closer than nearFade / nearLate, so a column narrower than that is invisible from inside: no tint).
   */
  private density(q: Plume, ax: number, y: number, az: number, now: number): number {
    const H = this.heightOf(q, now);
    const h = (y - q.ay) / Math.max(1, H);
    if (h <= 0.03 || h >= 1 || q.alpha <= 0) return 0;
    const lean = Math.pow(h, 1.5);
    const d = len2(ax - (q.ax + q.lx * lean), az - (q.az + q.lz * lean));
    const top = q.W * 0.5 * (0.4 + 0.6 * (H / Math.max(1, q.H)));
    const mush = q.kind === 1;
    const rb = mush ? q.W * 0.12 : q.kind === 2 ? q.W * 0.4 : q.W * 0.24;
    let r: number;
    if (mush) {
      const stem = rb + (top * 0.16 - rb) * smooth(0, 0.5, h);
      r = stem + (top - stem) * smooth(0.58, 0.8, h);
    } else r = rb + (top - rb) * Math.pow(h, 0.62);
    if (d >= r) return 0;
    const NF = PLUMES.nearFade, NL = PLUMES.nearLate;
    const seen = smooth(NF[0] + (NL[0] - NF[0]) * q.late, NF[1] + (NL[1] - NF[1]) * q.late, r);
    const ends = smooth(0.03, 0.14, h) * (1 - smooth(mush ? 0.85 : 0.74, mush ? 1 : 0.95, h));
    return q.alpha * seen * ends * (1 - smooth(0.55, 1, d / Math.max(1, r)));
  }

  /** Writes the instance buffers (≤ 48 columns + glows). */
  private write(): void {
    if (!this.mesh || !this.gMesh) return;
    const off = this.ctx.origin.offset;
    const now = this.clock;
    const A = this.aP!.array as Float32Array, B = this.aA!.array as Float32Array, C = this.aB!.array as Float32Array;
    const D = this.aC!.array as Float32Array;
    const NF = PLUMES.nearFade, NL = PLUMES.nearLate;
    const GP = this.gP!.array as Float32Array, GC = this.gC!.array as Float32Array;
    const night = GLOBAL_UNIFORMS.uNight.value;
    const glows = this.ctx.quality.level !== 'low' && !this.ctx.quality.isMobile;
    const alpha = PLUMES.alpha;
    let n = 0, m = 0;
    for (const q of this.list) {
      if (!q.active) continue;
      const lx = q.ax - off.x, lz = q.az - off.z;
      const isFire = q.kind === 3;
      // fire under it: dies down before the smoke (last third of the life burns out)
      const total = Math.max(1, q.end - q.born);
      const burn = q.glow * Math.min(1, Math.max(0, (q.end - now) / (total * 0.45))) * Math.min(1, (now - q.born) / 2);
      let hot = burn;
      if (q.kind === 1) hot = q.glow * Math.max(0, 1 - (now - q.born) / PLUMES.capGlow);
      if (!isFire) {
        const H = this.heightOf(q, now);
        const grow = H / Math.max(1, q.H);
        const k = n * 4;
        A[k] = lx;
        A[k + 1] = q.ay;
        A[k + 2] = lz;
        A[k + 3] = q.seed;
        B[k] = H;
        B[k + 1] = q.kind === 1 ? q.W * 0.12 : q.kind === 2 ? q.W * 0.4 : q.W * 0.24;
        B[k + 2] = (q.W * 0.5) * (0.4 + 0.6 * grow);
        B[k + 3] = q.alpha * alpha * (q.kind === 2 ? 0.8 : q.kind === 4 ? 0.7 : 1);
        C[k] = q.lx;
        C[k + 1] = q.lz;
        C[k + 2] = q.kind;
        C[k + 3] = hot;
        const late = q.late;
        D[n * 4] = NF[0] + (NL[0] - NF[0]) * late;
        D[n * 4 + 1] = NF[1] + (NL[1] - NF[1]) * late;
        D[n * 4 + 2] = q.tint;
        n++;
      }
      // the night glow at its base (fires, burning columns; the mushroom's red stem base)
      const gi = (isFire ? 1 : hot) * q.alpha * (0.25 + 0.75 * night);
      if (glows && gi > 0.02) {
        const k = m * 4;
        const size = isFire ? q.W * 0.6 : q.kind === 1 ? q.W * 0.25 : q.W * 0.35;
        GP[k] = lx;
        GP[k + 1] = q.ay + size * 0.12;
        GP[k + 2] = lz;
        GP[k + 3] = size;
        GC[k] = gi;
        GC[k + 1] = q.seed;
        m++;
      }
    }
    this.geo!.instanceCount = n;
    this.gGeo!.instanceCount = m;
    this.mesh.visible = n > 0;
    this.gMesh.visible = m > 0;
    this.stats.drawn = n;
    this.stats.glows = m;
    if (n) {
      this.aP!.needsUpdate = true;
      this.aA!.needsUpdate = true;
      this.aB!.needsUpdate = true;
      this.aC!.needsUpdate = true;
    }
    if (m) {
      this.gP!.needsUpdate = true;
      this.gC!.needsUpdate = true;
    }
  }

  /** Embers (night), ash fall, flying through a column. */
  private extras(dt: number): void {
    const cam = this.ctx.engine.camera;
    _cam.copy(cam.position);
    const off = this.ctx.origin.offset;
    const cax = _cam.x + off.x, caz = _cam.z + off.z;
    const now = this.clock;
    const high = this.ctx.quality.level === 'high' && !this.ctx.quality.isMobile && this.host.fxOk;
    const night = GLOBAL_UNIFORMS.uNight.value;
    const E = PLUMES.embers, A = PLUMES.ash;
    // ── flying through a column: soot tint + turbulence ──
    const S = PLUMES.soot;
    let dens = 0, who = -1;
    for (const q of this.list) {
      if (!q.active || q.kind === 3) continue;
      const k = this.density(q, cax, _cam.y, caz, now);
      if (k > dens) {
        dens = k;
        who = q.id;
      }
    }
    // the tint chases the density in real time: camera cuts, merges and plumes ending never switch it in one frame
    const goal = S.on ? S.tint * dens : 0;
    const rdt = Math.min(0.05, Math.max(0, this.ctx.engine.realDt ?? dt));
    this.tint += (goal - this.tint) * (1 - Math.exp(-rdt / Math.max(0.05, goal > this.tint ? S.easeIn : S.easeOut)));
    if (goal === 0 && this.tint < 0.004) this.tint = 0;
    this.soot.set(this.tint, 0.035, 0.03, 0.028);
    // inside (hysteresis: in at 0.3, out at 0.1) → turbulence
    const inside = dens > (this.inside >= 0 ? 0.1 : 0.3) ? who : -1;
    if (inside >= 0) {
      this.sootCool -= dt;
      if (this.inside < 0 || this.sootCool <= 0) {
        this.sootCool = 0.9;
        if (this.inside < 0) this.stats.flownThrough++;
        try {
          this.ctx.cameraRig.blastShake?.(S.trauma * dens, 1, 0);
        } catch {
          /* camera without the F01 hook */
        }
      }
    }
    this.inside = inside;
    if (!high) return;
    const host = this.host;
    const s = host.s;
    // ── ember storms: sparks rising up the nearest burning columns at night ──
    if (E.on && night > 0.3) {
      this.emberAcc += dt * E.perSecond;
      let picked = 0;
      while (this.emberAcc >= 1 && picked < 32) {
        this.emberAcc -= 1;
        // pick one of the nearest E.plumes burning columns (cheap: walk the list, skip far ones)
        let tries = 0;
        for (const q of this.list) {
          if (!q.active || q.kind === 1 || q.kind === 2 || q.kind === 4 || q.glow < E.minGlow) continue;
          const d = len2(q.ax - cax, q.az - caz);
          if (d > E.range) continue;
          if (Math.random() > 1 / Math.max(1, E.plumes - tries++)) continue;
          const rb = q.W * 0.2;
          const a = Math.random() * 6.283;
          const rr = Math.sqrt(Math.random()) * rb;
          s.reset();
          s.x = q.ax - off.x + Math.cos(a) * rr;
          s.y = q.ay + 2;
          s.z = q.az - off.z + Math.sin(a) * rr;
          s.vx = host.wind.x * 0.5 + (Math.random() - 0.5) * 6;
          s.vy = 18 + Math.random() * 26;
          s.vz = host.wind.z * 0.5 + (Math.random() - 0.5) * 6;
          s.air(0.25, host.wind, 3);
          s.size0 = s.size1 = 0.9 + Math.random() * 1.6;
          s.life = 4 + Math.random() * 5;
          s.turb = 2.5;
          s.heat = 3 + Math.random();
          s.cell = CELL.STAR;
          s.ramp = RAMP.EMBER;
          s.rot = Math.random() * 6.28;
          s.tint(1, 0.6, 0.25, 1);
          host.glow.emit(s, host.time);
          this.stats.embers++;
          picked++;
          break;
        }
        if (tries === 0) break;
      }
    } else this.emberAcc = 0;
    // ── ash fall within 400 m downwind of a big column ──
    if (A.on && _cam.y < 900) {
      let best: Plume | null = null;
      const wl = len2(host.wind.x, host.wind.z);
      const wx = wl > 0.1 ? host.wind.x / wl : 0, wz = wl > 0.1 ? host.wind.z / wl : 0;
      for (const q of this.list) {
        if (!q.active || q.alpha < 0.4 || (q.kind !== 0 && q.kind !== 1) || q.H < A.minHeight) continue;
        const dx = cax - q.ax, dz = caz - q.az;
        const d = len2(dx, dz);
        if (d > A.range + q.W * 0.5) continue;
        if (wl > 0.1 && dx * wx + dz * wz < -0.2 * d) continue; // upwind of it: clean air
        best = q;
        break;
      }
      if (best) {
        this.ashAcc += dt * A.perSecond * best.alpha;
        let k = 0;
        while (this.ashAcc >= 1 && k++ < 12) {
          this.ashAcc -= 1;
          const a = Math.random() * 6.283;
          const rr = 6 + Math.random() * 60;
          s.reset();
          s.x = _cam.x + Math.cos(a) * rr + host.wind.x * 2;
          s.y = _cam.y + 8 + Math.random() * 30;
          s.z = _cam.z + Math.sin(a) * rr + host.wind.z * 2;
          s.vx = host.wind.x * 0.8;
          s.vy = -1.2 - Math.random() * 1.2;
          s.vz = host.wind.z * 0.8;
          s.air(0.6, host.wind, -0.3);
          s.size0 = s.size1 = 0.12 + Math.random() * 0.14;
          s.life = 9 + Math.random() * 6;
          s.turb = 0.8;
          s.spin = (Math.random() - 0.5) * 3;
          s.rot = Math.random() * 6.28;
          s.cell = CELL.CHIP;
          s.ramp = RAMP.SOLID;
          const gcol = 0.32 + Math.random() * 0.15;
          s.tint(gcol, gcol * 0.97, gcol * 0.95, 0.9);
          host.main.emit(s, host.time);
          this.stats.ash++;
        }
      } else this.ashAcc = 0;
    }
  }

  dispose(): void {
    for (const q of this.list) q.active = false;
    this.mesh?.removeFromParent();
    this.gMesh?.removeFromParent();
    this.soot.mesh.removeFromParent();
    this.soot.dispose();
    this.geo?.dispose();
    this.gGeo?.dispose();
    this.mat?.dispose();
    this.gMat?.dispose();
    this.mesh = this.gMesh = null;
    this.geo = this.gGeo = null;
    this.mat = this.gMat = null;
  }
}

function clamp(v: number, a: number, b: number): number {
  return v < a ? a : v > b ? b : v;
}

function smooth(a: number, b: number, v: number): number {
  const t = clamp((v - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
}

/** Merge groups: smoke and fire glows share one (a burning area under its column); the rest merge with their own kind. */
function group(kind: number): number {
  return kind === 3 ? 0 : kind;
}

function kindName(id: number): PlumeKind {
  return PLUME_KINDS[id] ?? 'smoke';
}
