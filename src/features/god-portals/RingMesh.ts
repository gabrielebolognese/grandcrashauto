import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { warmMaterials } from '../../core/warm';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';

/** Instances: rings 0..5, the ghost (aim preview) = 6. */
export const RING_SLOTS = 6;
export const GHOST_SLOT = 6;
const INSTANCES = 7;

// ── torus: emissive core + 24 crackling arcs (vertex jitter + flicker), all in the shader ──
const TORUS_VS = /* glsl */ `
#include <common>
#include <fog_pars_vertex>
attribute vec4 iK; // open, flash, seed, kind (0 ring, 1 ghost, 2 shut)
uniform float uTime;
uniform float uArcs;
varying vec3 vCol;
varying vec4 vK;
varying float vArc;
varying float vTube;
float h1(float n) { return fract(sin(n * 12.9898) * 43758.5453); }
void main() {
  vK = iK;
  #ifdef USE_INSTANCING_COLOR
  vCol = instanceColor;
  #else
  vCol = vec3(1.0);
  #endif
  vec3 p = position;
  float ang = atan(p.y, p.x);
  float t = ang / 6.28318 + 0.5;
  float cell = floor(t * uArcs);
  float tick = floor(uTime * 14.0 + iK.z * 31.0);
  float on = step(0.62 - iK.y * 0.5, h1(cell * 7.13 + tick * 1.37 + iK.z * 91.0));
  float u = fract(t * uArcs);
  float bolt = on * sin(u * 3.14159) * (0.6 + 0.8 * h1(cell + tick * 3.1));
  vArc = bolt;
  // the tube's own radial direction (from the ring's centre line)
  vec2 c = normalize(p.xy);
  vec3 off = p - vec3(c, 0.0);
  vTube = length(off);
  float jag = sin(u * 31.0 + tick) * 0.5 + 0.5;
  p += normalize(off + vec3(0.0001)) * bolt * (0.03 + 0.05 * jag) * (iK.x * 0.7 + 0.3);
  p *= 1.0 + 0.04 * iK.y;
  vec4 mvPosition = modelViewMatrix * instanceMatrix * vec4(p, 1.0);
  gl_Position = projectionMatrix * mvPosition;
  #include <fog_vertex>
}
`;
const TORUS_FS = /* glsl */ `
#include <common>
#include <fog_pars_fragment>
uniform float uTime;
varying vec3 vCol;
varying vec4 vK;
varying float vArc;
varying float vTube;
void main() {
  float kind = vK.w;
  float open = vK.x;
  vec3 base = vCol * (kind > 0.5 && kind < 1.5 ? 0.9 : 1.6 + 0.9 * open);
  vec3 hot = mix(vCol, vec3(1.0, 0.97, 0.9), 0.65) * 4.0;
  vec3 col = mix(base, hot, clamp(vArc, 0.0, 1.0) * (0.35 + 0.65 * open));
  col += vec3(1.0) * vK.y * 3.0;
  if (kind > 1.5) col *= 0.45; // shut: a cold dim rim
  if (kind > 0.5 && kind < 1.5) col *= 0.55 + 0.45 * sin(uTime * 9.0);
  gl_FragColor = vec4(col, 1.0);
  #include <fog_fragment>
  // keep the glow readable in haze: only half the fog
  gl_FragColor.rgb = mix(col, gl_FragColor.rgb, 0.5);
}
`;

// ── disc: the event horizon (swirl + tunnel glow tinted with the twin's colour and the sky) or the live view ──
const DISC_VS = /* glsl */ `
#include <common>
#include <fog_pars_vertex>
attribute vec4 iK; // open, flash, seed, live (1 = sample uView)
attribute vec3 iT; // twin colour
varying vec2 vP;
varying vec4 vK;
varying vec3 vCol;
varying vec3 vTwin;
varying vec3 vW;
varying vec3 vN;
varying vec4 vClip;
void main() {
  vP = position.xy;
  vK = iK;
  #ifdef USE_INSTANCING_COLOR
  vCol = instanceColor;
  #else
  vCol = vec3(1.0);
  #endif
  vTwin = iT;
  vec4 wp = modelMatrix * instanceMatrix * vec4(position * iK.x, 1.0);
  vW = wp.xyz;
  vN = normalize(mat3(modelMatrix * instanceMatrix) * vec3(0.0, 0.0, 1.0));
  vec4 mvPosition = viewMatrix * wp;
  gl_Position = projectionMatrix * mvPosition;
  vClip = gl_Position;
  #include <fog_vertex>
}
`;
const DISC_FS = /* glsl */ `
#include <common>
#include <fog_pars_fragment>
uniform float uTime;
uniform vec3 uSky;
uniform sampler2D uView;
uniform float uViewOn;
varying vec2 vP;
varying vec4 vK;
varying vec3 vCol;
varying vec3 vTwin;
varying vec3 vW;
varying vec3 vN;
varying vec4 vClip;
void main() {
  float r = length(vP);
  if (r > 1.0) discard;
  float a = atan(vP.y, vP.x);
  float t = uTime * (1.2 + vK.z * 0.4);
  // three spiral arms falling inward + a fine shimmer
  float arms = sin(a * 3.0 + log(max(r, 0.02)) * 7.0 + t * 3.0);
  float fine = sin(a * 11.0 - r * 40.0 + t * 7.0) * 0.5 + 0.5;
  float swirl = smoothstep(0.1, 1.0, arms) * (0.55 + 0.45 * fine);
  vec3 V = normalize(cameraPosition - vW);
  float facing = abs(dot(V, vN));
  // the tunnel: the twin's sky glowing in the middle, the own colour at the rim
  vec3 deep = mix(uSky, vTwin, 0.35) * (1.25 - 0.5 * r);
  vec3 col = mix(deep, vCol * 1.3, smoothstep(0.35, 1.0, r) * 0.8);
  col += mix(vTwin, vCol, r) * swirl * 0.55 * (1.0 - 0.3 * r);
  float alpha = 0.78 + 0.22 * smoothstep(0.55, 1.0, r);
  if (vK.w > 0.5 && uViewOn > 0.5) {
    vec2 sUv = vClip.xy / vClip.w * 0.5 + 0.5;
    vec3 view = texture2D(uView, sUv).rgb;
    float edge = smoothstep(0.72, 1.0, r);
    col = mix(view, col, edge * 0.85 + swirl * 0.08);
    alpha = 1.0;
  }
  // rim: a bright lip + fresnel haze
  col += vCol * pow(smoothstep(0.86, 1.0, r), 3.0) * 2.4;
  col += vCol * pow(1.0 - facing, 3.0) * 0.6;
  // crossing flash: a white core + an expanding chromatic ring
  float f = vK.y;
  float ringR = 1.0 - f;
  col += vec3(1.0, 0.25, 0.2) * (1.0 - smoothstep(0.0, 0.07, abs(r - ringR - 0.03))) * f * 3.0;
  col += vec3(0.2, 1.0, 0.4) * (1.0 - smoothstep(0.0, 0.07, abs(r - ringR))) * f * 3.0;
  col += vec3(0.25, 0.4, 1.0) * (1.0 - smoothstep(0.0, 0.07, abs(r - ringR + 0.03))) * f * 3.0;
  col += vec3(1.0) * f * f * 1.5;
  gl_FragColor = vec4(col, alpha * clamp(vK.x * 3.0, 0.0, 1.0));
  #include <fog_fragment>
}
`;

// ── speed lines (the infinite drop): a full-screen quad of radial streaks ──
const SPEED_VS = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = position.xy;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;
const SPEED_FS = /* glsl */ `
uniform float uK;
uniform float uTime;
uniform float uAspect;
varying vec2 vUv;
float h1(float n) { return fract(sin(n * 12.9898) * 43758.5453); }
void main() {
  vec2 p = vec2(vUv.x * uAspect, vUv.y);
  float r = length(p);
  float a = atan(p.y, p.x);
  float cells = 90.0;
  float c = floor((a / 6.28318 + 0.5) * cells);
  float u = fract((a / 6.28318 + 0.5) * cells);
  float h = h1(c);
  float run = fract(h * 7.0 - uTime * (1.2 + h * 2.0));
  float line = (1.0 - smoothstep(0.0, 0.5, abs(u - 0.5) * (3.0 + h * 6.0))) * step(0.45, h);
  float along = smoothstep(run, run + 0.35, r * 0.7) * (1.0 - smoothstep(run + 0.4, run + 0.9, r * 0.7));
  float k = line * along * smoothstep(0.25, 0.9, r) * uK;
  gl_FragColor = vec4(vec3(0.92, 0.97, 1.0) * k, k * 0.55);
}
`;

const _m = new THREE.Matrix4();
const _s = new THREE.Vector3();
const _c = new THREE.Color();

/**
 * T2-N07 · the rings' look: ONE torus InstancedMesh (rings + aim ghost, crackling arcs in the vertex shader, instance
 * colours) and ONE disc InstancedMesh (swirling event horizon / live view through the twin, chromatic crossing
 * flash) = 2 draw calls; the speed-line quad only while something loops (the infinite drop).
 */
export class RingMesh {
  torus: THREE.InstancedMesh | null = null;
  disc: THREE.InstancedMesh | null = null;
  private torusMat: THREE.ShaderMaterial | null = null;
  private discMat: THREE.ShaderMaterial | null = null;
  private tK: THREE.InstancedBufferAttribute | null = null;
  private dK: THREE.InstancedBufferAttribute | null = null;
  private dT: THREE.InstancedBufferAttribute | null = null;
  private speed: THREE.Mesh | null = null;
  private speedMat: THREE.ShaderMaterial | null = null;
  private time = 0;

  constructor(
    private readonly ctx: GameContext,
    private readonly arcs: number,
  ) {}

  init(): void {
    const scene = this.ctx.engine.scene;
    const fogU = THREE.UniformsUtils.clone(THREE.UniformsLib.fog);
    // ── torus ──
    const tg = new THREE.TorusGeometry(1, 0.06, 10, 128);
    this.tK = new THREE.InstancedBufferAttribute(new Float32Array(INSTANCES * 4), 4);
    this.tK.setUsage(THREE.DynamicDrawUsage);
    tg.setAttribute('iK', this.tK);
    this.torusMat = new THREE.ShaderMaterial({
      vertexShader: TORUS_VS,
      fragmentShader: TORUS_FS,
      uniforms: { ...fogU, uTime: { value: 0 }, uArcs: { value: this.arcs } },
      fog: true,
      toneMapped: false,
    });
    const t = new THREE.InstancedMesh(tg, this.torusMat, INSTANCES);
    t.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    for (let i = 0; i < INSTANCES; i++) {
      t.setMatrixAt(i, _m.makeScale(0, 0, 0));
      t.setColorAt(i, _c.setRGB(1, 1, 1));
    }
    t.instanceColor!.setUsage(THREE.DynamicDrawUsage);
    t.frustumCulled = false;
    t.name = 'portals-rings';
    t.userData.noOriginShift = true;
    t.userData.owner = 'portals';
    t.visible = false;
    this.torus = t;
    scene.add(t);
    // ── disc ──
    const dg = new THREE.CircleGeometry(1, 72);
    this.dK = new THREE.InstancedBufferAttribute(new Float32Array(RING_SLOTS * 4), 4);
    this.dT = new THREE.InstancedBufferAttribute(new Float32Array(RING_SLOTS * 3), 3);
    this.dK.setUsage(THREE.DynamicDrawUsage);
    this.dT.setUsage(THREE.DynamicDrawUsage);
    dg.setAttribute('iK', this.dK);
    dg.setAttribute('iT', this.dT);
    this.discMat = new THREE.ShaderMaterial({
      vertexShader: DISC_VS,
      fragmentShader: DISC_FS,
      uniforms: {
        ...THREE.UniformsUtils.clone(THREE.UniformsLib.fog),
        uTime: { value: 0 },
        uSky: { value: GLOBAL_UNIFORMS.uFogColor.value },
        uView: { value: null },
        uViewOn: { value: 0 },
      },
      fog: true,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      toneMapped: false,
    });
    const d = new THREE.InstancedMesh(dg, this.discMat, RING_SLOTS);
    d.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    for (let i = 0; i < RING_SLOTS; i++) {
      d.setMatrixAt(i, _m.makeScale(0, 0, 0));
      d.setColorAt(i, _c.setRGB(1, 1, 1));
    }
    d.instanceColor!.setUsage(THREE.DynamicDrawUsage);
    d.frustumCulled = false;
    d.renderOrder = 4;
    d.name = 'portals-discs';
    d.userData.noOriginShift = true;
    d.userData.owner = 'portals';
    d.visible = false;
    this.disc = d;
    scene.add(d);
    // ── speed lines ──
    const sg = new THREE.PlaneGeometry(2, 2);
    this.speedMat = new THREE.ShaderMaterial({
      vertexShader: SPEED_VS,
      fragmentShader: SPEED_FS,
      uniforms: { uK: { value: 0 }, uTime: { value: 0 }, uAspect: { value: 1 } },
      transparent: true,
      depthWrite: false,
      depthTest: false,
      blending: THREE.AdditiveBlending,
      toneMapped: false,
    });
    const s = new THREE.Mesh(sg, this.speedMat);
    s.frustumCulled = false;
    s.renderOrder = 998;
    s.visible = false;
    s.name = 'portals-speedlines';
    s.userData.noOriginShift = true;
    s.userData.owner = 'portals';
    this.speed = s;
    scene.add(s);
    try {
      warmMaterials(this.ctx, [
        { material: this.torusMat, instanced: 'color', geometry: tg },
        { material: this.discMat, instanced: 'color', geometry: dg },
        { material: this.speedMat, geometry: sg },
      ]);
    } catch {
      /* best effort */
    }
  }

  /** One ring instance: pose (LOCAL), radius, colour, open, flash, seed, kind (0 ring, 1 ghost, 2 shut). */
  ring(i: number, pos: THREE.Vector3, quat: THREE.Quaternion, r: number, color: number, open: number, flash: number, seed: number, kind: number): void {
    const t = this.torus;
    if (!t || !this.tK) return;
    _m.compose(pos, quat, _s.setScalar(r));
    t.setMatrixAt(i, _m);
    t.setColorAt(i, _c.setHex(color));
    const k = this.tK.array as Float32Array;
    k[i * 4] = open;
    k[i * 4 + 1] = flash;
    k[i * 4 + 2] = seed;
    k[i * 4 + 3] = kind;
  }

  hideRing(i: number): void {
    const t = this.torus;
    if (!t) return;
    t.setMatrixAt(i, _m.makeScale(0, 0, 0));
  }

  /** One disc instance (i < RING_SLOTS): open 0 = hidden. live = sample the live view. */
  discAt(i: number, pos: THREE.Vector3, quat: THREE.Quaternion, r: number, color: number, twin: number, open: number, flash: number, seed: number, live: boolean): void {
    const d = this.disc;
    if (!d || !this.dK || !this.dT) return;
    if (open <= 0.001) {
      d.setMatrixAt(i, _m.makeScale(0, 0, 0));
      return;
    }
    _m.compose(pos, quat, _s.setScalar(r * 0.96));
    d.setMatrixAt(i, _m);
    d.setColorAt(i, _c.setHex(color));
    const k = this.dK.array as Float32Array;
    k[i * 4] = open;
    k[i * 4 + 1] = flash;
    k[i * 4 + 2] = seed;
    k[i * 4 + 3] = live ? 1 : 0;
    _c.setHex(twin);
    const tt = this.dT.array as Float32Array;
    tt[i * 3] = _c.r;
    tt[i * 3 + 1] = _c.g;
    tt[i * 3 + 2] = _c.b;
  }

  setView(tex: THREE.Texture | null): void {
    const m = this.discMat;
    if (!m) return;
    m.uniforms.uView.value = tex;
    m.uniforms.uViewOn.value = tex ? 1 : 0;
  }

  /** Upload this frame (any = something is visible), speed-line strength 0..1. */
  commit(any: boolean, realDt: number, speedK: number): void {
    this.time += realDt;
    const t = this.torus, d = this.disc;
    if (t && d) {
      t.visible = any;
      d.visible = any;
      if (any) {
        t.instanceMatrix.needsUpdate = true;
        if (t.instanceColor) t.instanceColor.needsUpdate = true;
        if (this.tK) this.tK.needsUpdate = true;
        d.instanceMatrix.needsUpdate = true;
        if (d.instanceColor) d.instanceColor.needsUpdate = true;
        if (this.dK) this.dK.needsUpdate = true;
        if (this.dT) this.dT.needsUpdate = true;
        this.torusMat!.uniforms.uTime.value = this.time;
        this.discMat!.uniforms.uTime.value = this.time;
      }
    }
    const s = this.speed, sm = this.speedMat;
    if (s && sm) {
      s.visible = speedK > 0.01;
      if (s.visible) {
        sm.uniforms.uK.value = speedK;
        sm.uniforms.uTime.value = this.time;
        const cam = this.ctx.engine.camera;
        sm.uniforms.uAspect.value = cam.aspect || 1;
      }
    }
  }

  dispose(): void {
    for (const o of [this.torus, this.disc, this.speed]) {
      if (!o) continue;
      o.removeFromParent();
      o.geometry.dispose();
      if (o instanceof THREE.InstancedMesh) o.dispose();
    }
    this.torusMat?.dispose();
    this.discMat?.dispose();
    this.speedMat?.dispose();
    this.torus = this.disc = this.speed = null;
  }
}
