import * as THREE from 'three';
import { mergeVertices } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { FxSharedUniforms } from '../ParticlePool';

/**
 * F01 shader fireballs: ONE mesh (IcosahedronGeometry(1, 7) = 1280 tris, merged to 642 vertices: detail 3 was only
 * 320 tris and drew a faceted polyhedron, HEALTH-30) drawn with an instance per live fireball (≤ 16). Everything is
 * closed-form in the vertex shader from the shared fx clock, exactly like ParticlePool: radius
 * r(t) = R·(0.25 + 0.85·(1 − e^(−6t/T))), inherited velocity with drag, buoyant rise after 0.3T, fbm displacement
 * (0.38R) boiling upward; the fragment cools white-yellow → orange → deep red → soot on a blackbody ramp over 1.6T
 * (creases stay hotter, the fresnel rim chars first) and a noise dissolve over [1.2T, 2.4T] tears it open on the
 * smoke puffs drawn underneath. uClear kills it (clearAll), uCut hides it (crash replay rewind).
 * Near the camera the shell thins out (exact per-pixel distance: soot from 0.6 + 0.6R m, hot fire from half that).
 * Engulf pass (`inner`, BackSide, no depth test, drawn only while the CPU sees the camera inside a fireball): the
 * fireball's far wall veils the whole view in fire while it is hot and fades to a faint smoky dimming as it cools,
 * so a fireball rolling over the camera swallows it instead of walling it off or popping away.
 * Positions live in the fx root's space (core shifts the root on floating-origin moves). Idle: 0 draw calls.
 *
 * Styles (aParm.w): 0 default · 1 neon (pure additive magenta / cyan / acid green, no soot) · 2 candy (pastel) ·
 * 3 voxel (quantized, stepped) · 4 ash (dark grey, heavy) · 5 crystal (prismatic rim) · 6 storm (white-violet).
 */

const NOISE = /* glsl */ `
float fbHash(vec3 p) {
  p = fract(p * 0.3183099 + vec3(0.71, 0.113, 0.419));
  p *= 17.0;
  return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
}
float fbNoise(vec3 x) {
  vec3 i = floor(x);
  vec3 f = fract(x);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(fbHash(i), fbHash(i + vec3(1.0, 0.0, 0.0)), f.x),
                 mix(fbHash(i + vec3(0.0, 1.0, 0.0)), fbHash(i + vec3(1.0, 1.0, 0.0)), f.x), f.y),
             mix(mix(fbHash(i + vec3(0.0, 0.0, 1.0)), fbHash(i + vec3(1.0, 0.0, 1.0)), f.x),
                 mix(fbHash(i + vec3(0.0, 1.0, 1.0)), fbHash(i + vec3(1.0, 1.0, 1.0)), f.x), f.y), f.z);
}
`;

const VERT = /* glsl */ `
uniform float uFxTime;
uniform float uClear;
uniform vec2 uCut;
attribute vec4 aPos;   // centre (fx root space), birth time (fx clock)
attribute vec4 aParm;  // R, T, seed, style
attribute vec4 aVel;   // inherited velocity (m/s), rise multiplier
attribute vec4 aShape; // vertical squash, life scale, heat, rise delay (× T)
varying vec3 vN;
varying vec3 vV;       // view vector, NOT normalized: its length is the exact per-pixel distance to the camera
varying float vNoise;
varying float vAge;
varying vec4 vP;       // style, life scale, heat, local height (-1 bottom .. 1 top)
varying vec3 vObj;     // boiling noise coordinates (per-pixel detail in the fragment)
varying vec2 vNear;    // fireball radius R (near-camera fade), camera-inside weight (engulf pass only)
#include <fog_pars_vertex>
${NOISE}
float fbm(vec3 p) {
  float s = 0.0;
  float a = 0.5;
  for (int i = 0; i < 4; i++) {
    s += a * fbNoise(p);
    p = p * 2.03 + vec3(17.1, 3.7, 9.2);
    a *= 0.5;
  }
  return s / 0.9375;
}

void main() {
  float age = uFxTime - aPos.w;
  float T = max(0.2, aParm.y);
  float life = 2.4 * T * aShape.y;
  float R = aParm.x;
  float tn = age / T;
  float r = R * (0.25 + 0.85 * (1.0 - exp(-6.0 * tn)));
  // inherited velocity with drag, then buoyancy: rises 0.35 R/T m/s after 0.3 T (stages: their own delay / speed)
  float k = 1.3;
  vec3 c = aPos.xyz + aVel.xyz * ((1.0 - exp(-k * age)) / k);
  c.y += 0.35 * R / T * aVel.w * max(0.0, age - (0.3 + aShape.w) * T);
  // the underside flattens and the top billows as it rises (a rolling cap, not a balloon)
  float lift = smoothstep(0.0, 1.2, tn);
  bool dead = age < 0.0 || age >= life || aPos.w < uClear || (aPos.w > uCut.x && aPos.w < uCut.y);
  float inside = 0.0;
  #ifdef FB_INSIDE
    // engulf pass: only a fireball the camera sits in draws here. Ellipsoid test following the squash and the
    // flattened underside; mirrors FireballMesh.engulfs() (the CPU gate of this pass).
    vec3 dc = cameraPosition - (modelMatrix * vec4(c, 1.0)).xyz;
    dc.y /= max(0.1, aShape.x) * (dc.y < 0.0 ? mix(1.0, 0.65, lift) : 1.0);
    inside = 1.0 - smoothstep(0.7 * r, 1.05 * r, length(dc));
    dead = dead || inside <= 0.0;
  #endif
  if (dead) {
    gl_Position = vec4(0.0, 0.0, -2.0, 1.0);
    vN = vec3(0.0, 0.0, 1.0);
    vV = vec3(0.0, 0.0, 1.0);
    vNoise = 0.0;
    vAge = 0.0;
    vP = vec4(0.0);
    vObj = vec3(0.0);
    vNear = vec2(1.0, 0.0);
    #ifdef USE_FOG
      vFogDepth = 0.0;
    #endif
    return;
  }
  vec3 n = normalize(position);
  float seed = aParm.z;
  float style = aParm.w;
  // boiling surface: big lobes + fine boil, scrolling upward
  vec3 q = n * 1.9 + vec3(seed * 13.1, seed * 7.7 - tn * 0.85, seed * 3.3);
  float f = fbm(q);
  vObj = q;
  if (style > 2.5 && style < 3.5) f = floor(f * 5.0 + 0.5) / 5.0; // voxel: stepped
  float disp = (f - 0.5) * 2.0;
  vec3 dir = n;
  dir.y *= aShape.x * (n.y < 0.0 ? mix(1.0, 0.65, lift) : 1.0);
  vec3 p = c + dir * r * (1.0 + 0.38 * disp);
  if (style > 2.5 && style < 3.5) {
    float cell = max(0.4, R * 0.18);
    p = floor(p / cell + 0.5) * cell;
  }
  vNoise = f;
  vAge = tn;
  vP = vec4(style, aShape.y, aShape.z, n.y);
  vec4 mvPosition = modelViewMatrix * vec4(p, 1.0);
  vN = normalize(normalMatrix * normalize(dir + n * disp * 0.35));
  vV = -mvPosition.xyz;
  vNear = vec2(R, inside);
  gl_Position = projectionMatrix * mvPosition;
  #include <fog_vertex>
}
`;

const FRAG = /* glsl */ `
uniform vec3 uSunView;
uniform vec3 uSunColor;
uniform vec3 uAmbient;
uniform float uDim;
varying vec3 vN;
varying vec3 vV;
varying float vNoise;
varying float vAge;
varying vec4 vP;
varying vec3 vObj;
varying vec2 vNear;
#include <fog_pars_fragment>
${NOISE}

vec3 blackbody(float t) {
  t = clamp(t, 0.0, 1.0) * 4.0;
  vec3 c0 = vec3(0.09, 0.075, 0.07);
  vec3 c1 = vec3(0.55, 0.08, 0.02);
  vec3 c2 = vec3(1.0, 0.34, 0.05);
  vec3 c3 = vec3(1.0, 0.66, 0.2);
  vec3 c4 = vec3(1.0, 0.95, 0.82);
  if (t < 1.0) return mix(c0, c1, t);
  if (t < 2.0) return mix(c1, c2, t - 1.0);
  if (t < 3.0) return mix(c2, c3, t - 2.0);
  return mix(c3, c4, t - 3.0);
}
vec3 neonRamp(float t, float h) {
  // magenta core → cyan → acid green, hue drifting over the surface
  vec3 m = vec3(1.0, 0.12, 0.85);
  vec3 c = vec3(0.1, 0.95, 1.0);
  vec3 g = vec3(0.6, 1.0, 0.15);
  vec3 a = mix(c, m, smoothstep(0.35, 0.9, t));
  return mix(a, g, smoothstep(0.55, 1.0, h) * (1.0 - t));
}

void main() {
  float style = vP.x;
  float L = vP.y;
  float age = vAge;
  // per-pixel boil on top of the vertex lobes (2 octaves): breaks the colour and the dissolve edge up
  float pn = fbNoise(vObj * 3.1) * 0.62 + fbNoise(vObj * 7.3 + 4.1) * 0.38;
  float nz = vNoise * 0.6 + pn * 0.4;
  // dissolve: the threshold rises over [1.2T, 2.4T] (× life scale)
  float diss = smoothstep(1.2 * L, 2.4 * L, age);
  float edge = nz - diss;
  if (edge < 0.0) discard;
  float a = smoothstep(0.0, 0.07, edge);
  vec3 N = normalize(vN);
  float dist = length(vV);
  vec3 V = vV / max(dist, 1e-4);
  float fres = 1.0 - abs(dot(N, V));
  // soft, smoky silhouette (no hard mesh edge)
  a *= 1.0 - smoothstep(0.5, 0.97, fres + 0.25 * (pn - 0.5));
  float temp = 1.0 - age / (1.6 * L);
  // creases (low noise) stay hot, lobes and the rim char first; the base glows longer than the top
  float crease = 1.0 - smoothstep(0.28, 0.72, nz);
  float t = temp * (0.5 + 0.85 * crease) - 0.5 * fres * fres - 0.12 * vP.w;
  t = clamp(t, 0.0, 1.0);
  float heat = vP.z;
  float hotMix = smoothstep(0.04, 0.3, t);
  // the shell thins out near the camera (HEALTH-30, T1: a car blast's cooled soot shell walled off the chase cam,
  // then popped away once the camera was inside). Exact per-pixel distance; soot fades from 0.6 + 0.6R m, hot fire
  // only from half that: the fireball may hit the lens, its smoke may not.
  float nearK = 1.0 - 0.5 * hotMix;
  a *= smoothstep(0.6 * nearK, (0.6 + 0.6 * max(vNear.x, 0.5)) * nearK, dist);
  #ifdef FB_INSIDE
    // inside the fireball its far wall veils everything (no depth test: the fire fills the volume between you and
    // the world): blinding while hot, a faint smoky dimming once it cools (never a soot wall)
    a *= vNear.y * (0.06 + 0.6 * hotMix);
  #endif
  float emis = (0.4 + 1.9 * smoothstep(0.6, 1.0, t)) * heat;
  vec3 rgb;
  float add;
  if (style > 0.5 && style < 1.5) {
    // neon: pure additive light, no soot
    vec3 c = neonRamp(t, nz + 0.3 * fres);
    rgb = c * (0.6 + 2.2 * t + 1.2 * fres) * heat * (1.0 - 0.5 * diss);
    add = 1.0;
    a *= smoothstep(0.0, 0.15, temp + 0.15);
  } else {
    vec3 hot = blackbody(t);
    if (style > 1.5 && style < 2.5) hot = mix(hot, vec3(1.0, 0.72, 0.86), 0.45);      // candy
    else if (style > 5.5) hot = mix(hot, vec3(0.86, 0.82, 1.0), 0.55);               // storm
    else if (style > 4.5) hot = mix(hot, 0.5 + 0.5 * cos(6.2831 * (fres * 1.4 + nz + vec3(0.0, 0.33, 0.67))), 0.35 * fres); // crystal
    vec3 sootC = style > 3.5 && style < 4.5 ? vec3(0.07, 0.07, 0.075) : (style > 1.5 && style < 2.5 ? vec3(0.42, 0.33, 0.4) : vec3(0.12, 0.105, 0.1));
    float ndl = dot(N, uSunView) * 0.5 + 0.5;
    vec3 soot = sootC * mix(uAmbient, uSunColor, ndl) * uDim * (0.7 + 0.6 * nz);
    rgb = mix(soot, hot * emis, hotMix);
    // the tearing edge glows like embers while it dissolves
    rgb += vec3(1.0, 0.38, 0.08) * (1.0 - smoothstep(0.0, 0.05, edge)) * diss * (1.2 - hotMix) * heat;
    add = 0.4 * hotMix;
  }
  #ifdef USE_FOG
    #ifdef FOG_EXP2
      float fogFactor = 1.0 - exp(-fogDensity * fogDensity * vFogDepth * vFogDepth);
    #else
      float fogFactor = smoothstep(fogNear, fogFar, vFogDepth);
    #endif
    rgb = mix(rgb, fogColor * (1.0 - add), fogFactor * (1.0 - 0.6 * hotMix));
  #endif
  gl_FragColor = vec4(rgb, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  gl_FragColor = vec4(gl_FragColor.rgb * a, a * (1.0 - add));
}
`;

export interface FireballSpawn {
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  /** Fireball radius (m), time stretch T. */
  R: number;
  T: number;
  style: number;
  /** Rise speed multiplier (× 0.35 R/T), vertical squash (1 sphere, 0.55 = cap), life ×, brightness ×. */
  rise: number;
  squash: number;
  lifeK: number;
  heat: number;
  /** Born `delay` s after now; extra rise delay (× T). */
  delay: number;
  riseDelay: number;
}

const CAP = 16;
const _cam = new THREE.Vector3();

export class FireballMesh {
  readonly mesh: THREE.Mesh;
  /** Engulf pass: the same instances, BackSide + FB_INSIDE, visible only while the camera is inside a fireball. */
  inner: THREE.Mesh | null;
  private geo: THREE.InstancedBufferGeometry;
  readonly mat: THREE.ShaderMaterial;
  readonly innerMat: THREE.ShaderMaterial;
  private aPos: THREE.InstancedBufferAttribute;
  private aParm: THREE.InstancedBufferAttribute;
  private aVel: THREE.InstancedBufferAttribute;
  private aShape: THREE.InstancedBufferAttribute;
  /** Death time (fx clock) per slot. */
  private death = new Float64Array(CAP).fill(-1);
  private high = 0;
  private warm = 0;
  /** Soft cap per quality (≤ CAP). */
  cap = 8;

  constructor(u: FxSharedUniforms, private readonly root: THREE.Object3D) {
    const ico = new THREE.IcosahedronGeometry(1, 7);
    ico.deleteAttribute('normal');
    ico.deleteAttribute('uv');
    const merged = mergeVertices(ico, 1e-4);
    ico.dispose();
    const g = new THREE.InstancedBufferGeometry();
    g.setAttribute('position', merged.getAttribute('position'));
    g.setIndex(merged.getIndex());
    const mk = () => {
      const a = new THREE.InstancedBufferAttribute(new Float32Array(CAP * 4), 4);
      a.setUsage(THREE.DynamicDrawUsage);
      return a;
    };
    this.aPos = mk();
    this.aParm = mk();
    this.aVel = mk();
    this.aShape = mk();
    for (let i = 0; i < CAP; i++) this.aPos.array[i * 4 + 3] = -1e9; // dead
    g.setAttribute('aPos', this.aPos);
    g.setAttribute('aParm', this.aParm);
    g.setAttribute('aVel', this.aVel);
    g.setAttribute('aShape', this.aShape);
    g.instanceCount = 0;
    this.geo = g;
    this.mat = new THREE.ShaderMaterial({
      name: 'fx-fireball',
      uniforms: {
        uFxTime: u.uFxTime,
        uClear: u.uClear,
        uCut: u.uCut,
        uSunView: u.uSunView,
        uSunColor: u.uSunColor,
        uAmbient: u.uAmbient,
        uDim: u.uDim,
        ...THREE.UniformsUtils.clone(THREE.UniformsLib.fog),
      },
      vertexShader: VERT,
      fragmentShader: FRAG,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      fog: true,
      side: THREE.FrontSide,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
      blendSrcAlpha: THREE.OneFactor,
      blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
    });
    this.mesh = new THREE.Mesh(g, this.mat);
    this.mesh.name = 'fx-fireballs';
    this.mesh.frustumCulled = false;
    this.mesh.matrixAutoUpdate = false;
    this.mesh.renderOrder = 10.5; // over the smoke (main pool), under the flames / sparks (glow pool)
    this.mesh.visible = false;
    this.mesh.userData.warmup = true;
    // engulf pass: same geometry + instances, its own program (compiled at warm-up, never switched at runtime)
    this.innerMat = new THREE.ShaderMaterial({
      name: 'fx-fireball-inside',
      defines: { FB_INSIDE: '' },
      uniforms: { ...this.mat.uniforms },
      vertexShader: VERT,
      fragmentShader: FRAG,
      transparent: true,
      depthWrite: false,
      depthTest: false,
      fog: true,
      side: THREE.BackSide,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
      blendSrcAlpha: THREE.OneFactor,
      blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
    });
    const inner = new THREE.Mesh(g, this.innerMat);
    inner.name = 'fx-fireballs-inside';
    inner.frustumCulled = false;
    inner.matrixAutoUpdate = false;
    inner.renderOrder = 10.6; // over the shells it sits among, under the flames / sparks
    inner.visible = false;
    inner.userData.warmup = true;
    this.mesh.add(inner);
    this.inner = inner;
    merged.dispose();
  }

  /** The engulf program failed on this device: the shells keep working without it. */
  disableInside(): void {
    if (!this.inner) return;
    this.inner.removeFromParent();
    this.inner = null;
    this.innerMat.dispose();
  }

  /**
   * Is the camera (fx root space) inside a live fireball? CPU gate of the engulf pass, same closed form as the
   * vertex shader (centre drift + rise, r(t), squashed / flattened underside), a little looser than the shader's
   * own fade-out (1.05 r) so the shader decides the edge.
   */
  private engulfs(now: number, cx: number, cy: number, cz: number): boolean {
    const P = this.aPos.array as Float32Array;
    const A = this.aParm.array as Float32Array;
    const V = this.aVel.array as Float32Array;
    const S = this.aShape.array as Float32Array;
    for (let i = 0; i < this.high; i++) {
      if (this.death[i] <= now) continue;
      const o = i * 4;
      const age = now - P[o + 3];
      if (age < 0) continue;
      const R = A[o];
      const T = Math.max(0.2, A[o + 1]);
      const tn = age / T;
      const r = R * (0.25 + 0.85 * (1 - Math.exp(-6 * tn)));
      const drag = (1 - Math.exp(-1.3 * age)) / 1.3;
      const rise = ((0.35 * R) / T) * V[o + 3] * Math.max(0, age - (0.3 + S[o + 3]) * T);
      const dx = cx - (P[o] + V[o] * drag);
      let dy = cy - (P[o + 1] + V[o + 1] * drag + rise);
      const dz = cz - (P[o + 2] + V[o + 2] * drag);
      const s = Math.min(1, Math.max(0, tn / 1.2));
      const lift = s * s * (3 - 2 * s);
      dy /= Math.max(0.1, S[o]) * (dy < 0 ? 1 - 0.35 * lift : 1);
      const rr = 1.1 * r;
      if (dx * dx + dy * dy + dz * dz < rr * rr) return true;
    }
    return false;
  }

  /** Live fireballs (approximate: slots whose death time is ahead of `now`). */
  live(now: number): number {
    let n = 0;
    for (let i = 0; i < this.high; i++) if (this.death[i] > now) n++;
    return n;
  }

  warmup(frames: number): void {
    this.warm = frames;
  }

  /** Returns false when every slot under the cap is busy and `force` is off. */
  spawn(s: FireballSpawn, now: number, force = true): boolean {
    const cap = Math.max(1, Math.min(CAP, this.cap));
    let slot = -1;
    let oldest = 0;
    for (let i = 0; i < cap; i++) {
      if (this.death[i] <= now) {
        slot = i;
        break;
      }
      if (this.death[i] < this.death[oldest]) oldest = i;
    }
    if (slot < 0) {
      if (!force) return false;
      slot = oldest;
    }
    const t0 = now + s.delay;
    const rp = this.root.position;
    const o = slot * 4;
    const P = this.aPos.array as Float32Array;
    P[o] = s.x - rp.x;
    P[o + 1] = s.y - rp.y;
    P[o + 2] = s.z - rp.z;
    P[o + 3] = t0;
    const A = this.aParm.array as Float32Array;
    A[o] = s.R;
    A[o + 1] = s.T;
    A[o + 2] = Math.random() * 10;
    A[o + 3] = s.style;
    const V = this.aVel.array as Float32Array;
    V[o] = s.vx;
    V[o + 1] = s.vy;
    V[o + 2] = s.vz;
    V[o + 3] = s.rise;
    const S = this.aShape.array as Float32Array;
    S[o] = s.squash;
    S[o + 1] = s.lifeK;
    S[o + 2] = s.heat;
    S[o + 3] = s.riseDelay;
    this.death[slot] = t0 + 2.4 * Math.max(0.2, s.T) * s.lifeK;
    if (slot + 1 > this.high) this.high = slot + 1;
    this.aPos.needsUpdate = true;
    this.aParm.needsUpdate = true;
    this.aVel.needsUpdate = true;
    this.aShape.needsUpdate = true;
    return true;
  }

  /** `camera`: the render camera (engulf pass gate); without it the engulf pass stays off. */
  update(now: number, camera?: THREE.Object3D): void {
    let alive = false;
    for (let i = 0; i < this.high; i++)
      if (this.death[i] > now) {
        alive = true;
        break;
      }
    if (!alive) this.high = 0;
    const inner = this.inner;
    if (this.warm > 0) {
      this.warm--;
      this.mesh.visible = true;
      if (inner) inner.visible = true;
      this.geo.instanceCount = Math.max(1, this.high);
      return;
    }
    this.mesh.visible = alive;
    this.geo.instanceCount = this.high;
    if (inner) {
      let engulfed = false;
      if (alive && camera) {
        camera.getWorldPosition(_cam);
        const rp = this.root.position;
        engulfed = this.engulfs(now, _cam.x - rp.x, _cam.y - rp.y, _cam.z - rp.z);
      }
      inner.visible = engulfed;
    }
  }

  // T2 hook (T2-N13-b): fx.clearNear. Fireballs born before `now` whose centre (fx root space) is within r die now.
  killNear(x: number, y: number, z: number, r: number, now: number): number {
    const P = this.aPos.array as Float32Array;
    let n = 0;
    for (let i = 0; i < this.high; i++) {
      const o = i * 4;
      if (this.death[i] <= now || P[o + 3] > now || (P[o] - x) ** 2 + (P[o + 1] - y) ** 2 + (P[o + 2] - z) ** 2 > r * r) continue;
      this.death[i] = -1;
      P[o + 3] = -1e9;
      n++;
    }
    if (n) this.aPos.needsUpdate = true;
    return n;
  }

  /** Every fireball dies now (the shader also kills them through uClear). */
  clear(): void {
    this.death.fill(-1);
    this.high = 0;
    this.mesh.visible = this.warm > 0;
    if (this.inner) this.inner.visible = this.warm > 0;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.geo.dispose();
    this.mat.dispose();
    this.innerMat.dispose();
  }
}
