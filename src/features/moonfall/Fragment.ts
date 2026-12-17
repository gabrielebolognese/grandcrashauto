import * as THREE from 'three';
import { mergeVertices } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { GameContext } from '../../game/contracts';
import { warmMaterials } from '../../core/warm';
import { SKY_UNIFORMS } from '../../world/env/shaders';

/**
 * E09 · what you see of the moon fragment, 3 draw calls at most (no lights, no textures):
 *  - the ROCK: a displaced icosphere (1280 tris) with glowing fissures, sunlit like the moon (the true sun, not the
 *    env key light: that one swings toward the rock itself), its leading face heating white in the atmosphere;
 *  - the SHELL: the plasma sheath (same geometry × 1.3, additive fresnel, streaming back into a cone along the motion);
 *  - the MOON: a disc over the sky's moon (or our own moon when it is down / it is day) whose cracks glow and from
 *    which the chunk breaks away (a molten-rimmed gap where the fragment was).
 * Sky-space rendering (Clouds.ts' trick): beyond dp = proxyK × camera.far the rock is drawn at dp along its true
 * direction, scaled by dp / dTrue (same angular size, no pop at the switch); inside dp it is plain world space.
 * Every mesh is placed around the camera each frame (noOriginShift).
 */

const ROCK_VERT = /* glsl */ `
varying vec3 vObj;
varying vec3 vN;
varying vec3 vW;
void main() {
  vObj = position;
  vN = normalize(mat3(modelMatrix) * normal);
  vec4 w = modelMatrix * vec4(position, 1.0);
  vW = w.xyz;
  vec4 clip = projectionMatrix * viewMatrix * w;
  clip.z = min(clip.z, clip.w * 0.999999);
  gl_Position = clip;
}
`;

const NOISE = /* glsl */ `
float mfH(vec3 p) { return fract(sin(dot(p, vec3(127.1, 311.7, 74.7))) * 43758.5453); }
float mfN(vec3 p) {
  vec3 i = floor(p);
  vec3 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(mfH(i), mfH(i + vec3(1.0, 0.0, 0.0)), f.x), mix(mfH(i + vec3(0.0, 1.0, 0.0)), mfH(i + vec3(1.0, 1.0, 0.0)), f.x), f.y),
             mix(mix(mfH(i + vec3(0.0, 0.0, 1.0)), mfH(i + vec3(1.0, 0.0, 1.0)), f.x), mix(mfH(i + vec3(0.0, 1.0, 1.0)), mfH(i + vec3(1.0, 1.0, 1.0)), f.x), f.y), f.z);
}
`;

const ROCK_FRAG = /* glsl */ `
uniform vec3 uSun;
uniform vec3 uSunCol;
uniform vec3 uAmb;
uniform vec3 uVel;
uniform float uHeat;
uniform float uFis;
uniform float uTime;
uniform vec3 uHazeCol;
uniform float uHaze;
varying vec3 vObj;
varying vec3 vN;
varying vec3 vW;
${NOISE}
void main() {
  vec3 n = normalize(vN);
  vec3 V = normalize(cameraPosition - vW);
  // regolith: grey with darker maria and bright ejecta streaks
  float m = mfN(vObj * 3.1) * 0.55 + mfN(vObj * 9.3) * 0.3 + mfN(vObj * 27.0) * 0.15;
  vec3 alb = mix(vec3(0.16, 0.15, 0.145), vec3(0.46, 0.44, 0.41), smoothstep(0.25, 0.75, m));
  // fissures: the zero lines of two noise fields, molten
  float r1 = abs(mfN(vObj * 3.6 + 7.0) - 0.5) * 2.0;
  float r2 = abs(mfN(vObj * 10.0 + 3.0) - 0.5) * 2.0;
  float fis = (1.0 - smoothstep(0.0, 0.07, r1)) + 0.55 * (1.0 - smoothstep(0.0, 0.05, r2));
  float pulse = 0.75 + 0.25 * sin(uTime * 2.3 + vObj.x * 6.0 + vObj.y * 4.0);
  vec3 col = alb * (uSunCol * max(dot(n, uSun), 0.0) + uAmb);
  // entry heating: the leading face glows orange → white
  float lead = max(dot(n, uVel), 0.0);
  float heat = clamp(uHeat * pow(lead, 1.4), 0.0, 1.0);
  col = col * (1.0 - heat * 0.75) + mix(vec3(2.6, 0.75, 0.16), vec3(4.5, 3.6, 2.4), heat * heat) * heat * 1.8;
  col += vec3(3.4, 0.95, 0.2) * fis * uFis * pulse * (1.0 + heat);
  // a burning rim once it is in the air
  float fr = pow(1.0 - max(dot(n, V), 0.0), 3.0);
  col += vec3(2.2, 0.8, 0.2) * fr * uHeat * 0.7;
  col = mix(col, uHazeCol, uHaze);
  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

const SHELL_VERT = /* glsl */ `
uniform vec3 uVel;
uniform float uTail;
uniform float uPuff;
uniform float uTime;
varying float vF;
varying float vLead;
varying float vBack;
void main() {
  vec3 nW = normalize(mat3(modelMatrix) * normal);
  vec4 w = modelMatrix * vec4(position * uPuff, 1.0);
  float k = dot(nW, uVel);
  float back = max(-k, 0.0);
  float sc = length(modelMatrix[0].xyz);
  // the sheath streams back into a cone, wobbling
  float wob = 1.0 + 0.12 * sin(uTime * 9.0 + position.x * 7.0 + position.z * 5.0);
  w.xyz -= uVel * pow(back, 1.5) * uTail * sc * wob;
  vec3 V = normalize(cameraPosition - w.xyz);
  vF = 1.0 - abs(dot(nW, V));
  vLead = max(k, 0.0);
  vBack = back;
  vec4 clip = projectionMatrix * viewMatrix * w;
  clip.z = min(clip.z, clip.w * 0.999999);
  gl_Position = clip;
}
`;

const SHELL_FRAG = /* glsl */ `
uniform float uPlasma;
uniform float uTime;
varying float vF;
varying float vLead;
varying float vBack;
void main() {
  float f = pow(vF, 1.6);
  float core = pow(vLead, 3.0);
  vec3 hot = mix(vec3(1.0, 0.32, 0.07), vec3(1.0, 0.86, 0.6), core);
  hot = mix(hot, vec3(0.9, 0.12, 0.04), vBack * 0.6);
  float flick = 0.82 + 0.18 * sin(uTime * 23.0 + vBack * 11.0);
  float a = (f * 1.1 + core * 0.9) * (1.0 - vBack * 0.55) * uPlasma * flick;
  gl_FragColor = vec4(hot * a * 2.4, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

const MOON_VERT = /* glsl */ `
uniform vec3 uDir;
uniform float uR;
uniform float uDist;
varying vec2 vP;
varying vec3 vWD;
void main() {
  vec2 uv = position.xy;
  float ext = 1.5;
  vec3 up0 = abs(uDir.y) > 0.98 ? vec3(1.0, 0.0, 0.0) : vec3(0.0, 1.0, 0.0);
  vec3 rt = normalize(cross(up0, uDir));
  vec3 up = cross(uDir, rt);
  vec3 d = normalize(uDir + (rt * uv.x + up * uv.y) * uR * ext);
  vWD = d;
  vP = uv * ext;
  vec4 clip = projectionMatrix * viewMatrix * vec4(cameraPosition + d * uDist, 1.0);
  clip.z = min(clip.z, clip.w * 0.999999);
  gl_Position = clip;
}
`;

const MOON_FRAG = /* glsl */ `
uniform vec3 uDir;
uniform vec3 uSun;
uniform float uK;
uniform float uCrack;
uniform float uChunk;
uniform float uGapR;
uniform vec2 uGap;
uniform float uNightK;
uniform float uTime;
varying vec2 vP;
varying vec3 vWD;
float mfH2(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
vec2 mfH22(vec2 p) { return fract(sin(vec2(dot(p, vec2(127.1, 311.7)), dot(p, vec2(269.5, 183.3)))) * 43758.5453); }
float mfN2(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mfH2(i), mfH2(i + vec2(1.0, 0.0)), f.x), mix(mfH2(i + vec2(0.0, 1.0)), mfH2(i + vec2(1.0, 1.0)), f.x), f.y);
}
vec3 mfCells(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  float f1 = 8.0;
  float f2 = 8.0;
  float id = 0.0;
  for (int y = -1; y <= 1; y++) {
    for (int x = -1; x <= 1; x++) {
      vec2 g = vec2(float(x), float(y));
      vec2 o = mfH22(i + g);
      float d = length(g + o - f);
      if (d < f1) { f2 = f1; f1 = d; id = mfH2(i + g + 7.7); }
      else if (d < f2) { f2 = d; }
    }
  }
  return vec3(f1, f2 - f1, id);
}
void main() {
  if (uK < 0.002) discard;
  vec2 p = vP;
  float r = length(p);
  if (r > 1.5) discard;
  float disc = 1.0 - smoothstep(0.97, 1.0, r);
  // phase like the sky's moon: the lit side faces the true sun
  vec3 v = vWD - uDir * dot(vWD, uDir);
  vec3 n = v / max(1e-5, length(v)) * r - uDir * sqrt(max(0.0, 1.0 - r * r));
  float lit = smoothstep(-0.08, 0.12, dot(normalize(n), uSun));
  float limb = sqrt(max(0.0, 1.0 - r * r));
  float maria = mfN2(p * 2.4 + 3.1) * 0.6 + mfN2(p * 6.5) * 0.4;
  vec3 surf = vec3(0.95, 0.96, 1.0) * (0.62 + 0.38 * maria) * (0.55 + 0.45 * limb) * 3.0 * (0.04 + 0.96 * lit);
  // cracks spreading from the chunk
  vec3 c = mfCells(p * 3.6 + 1.7);
  float reach = uCrack * 2.2 - length(p - uGap) + (c.z - 0.5) * 0.3;
  float crack = (1.0 - smoothstep(0.0, 0.045 + 0.04 * uCrack, c.y)) * smoothstep(0.0, 0.15, reach);
  float pulse = 0.7 + 0.3 * sin(uTime * 3.0 + c.z * 12.0);
  vec3 lava = vec3(4.2, 1.15, 0.25) * crack * pulse;
  // the chunk: gone (sky shows through at night: black), a molten rim
  float gd = length(p - uGap) / max(0.02, uGapR) + (c.x - 0.35) * 0.35;
  float inGap = (1.0 - smoothstep(0.92, 1.0, gd)) * smoothstep(0.0, 0.6, uChunk);
  float rim = (1.0 - smoothstep(0.0, 0.16, abs(gd - 1.0))) * step(0.001, uChunk) * disc;
  float body = disc * (1.0 - inGap);
  // by day a pale disc (alpha < 1); at night it covers the sky's own moon (the gap shows the black sky)
  float a = disc * mix(0.72, 1.0, uNightK);
  vec3 col = (surf + lava) * body + vec3(5.0, 1.5, 0.35) * rim;
  col *= uK;
  a *= uK;
  // a faint warm halo
  float halo = (1.0 - disc) * exp(-(r - 1.0) * 8.0) * 0.35 * (0.3 + uCrack);
  col += vec3(1.0, 0.45, 0.25) * halo * uK;
  gl_FragColor = vec4(col, a);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

const _v = new THREE.Vector3();
const _axis = new THREE.Vector3(0.3, 1, 0.2).normalize();

/** Seeded value noise on the unit sphere (rock displacement; deterministic, no Math.random). */
function hash3(x: number, y: number, z: number): number {
  const s = Math.sin(x * 127.1 + y * 311.7 + z * 74.7) * 43758.5453;
  return s - Math.floor(s);
}
function vnoise(x: number, y: number, z: number): number {
  const ix = Math.floor(x), iy = Math.floor(y), iz = Math.floor(z);
  let fx = x - ix, fy = y - iy, fz = z - iz;
  fx = fx * fx * (3 - 2 * fx);
  fy = fy * fy * (3 - 2 * fy);
  fz = fz * fz * (3 - 2 * fz);
  const l = (a: number, b: number, t: number) => a + (b - a) * t;
  return l(
    l(l(hash3(ix, iy, iz), hash3(ix + 1, iy, iz), fx), l(hash3(ix, iy + 1, iz), hash3(ix + 1, iy + 1, iz), fx), fy),
    l(l(hash3(ix, iy, iz + 1), hash3(ix + 1, iy, iz + 1), fx), l(hash3(ix, iy + 1, iz + 1), hash3(ix + 1, iy + 1, iz + 1), fx), fy),
    fz,
  );
}

function rockGeometry(): THREE.BufferGeometry {
  const ico = new THREE.IcosahedronGeometry(1, 7); // 1280 triangles
  ico.deleteAttribute('uv');
  ico.deleteAttribute('normal');
  const g = mergeVertices(ico, 1e-5);
  ico.dispose();
  const pos = g.getAttribute('position') as THREE.BufferAttribute;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
    // lumps + a few broad facets + craters (negative bumps), a potato squash
    let d = (vnoise(x * 1.6 + 4, y * 1.6, z * 1.6) - 0.5) * 0.34 + (vnoise(x * 4 + 9, y * 4, z * 4) - 0.5) * 0.12 + (vnoise(x * 9, y * 9 + 2, z * 9) - 0.5) * 0.04;
    const cr = vnoise(x * 3 + 1.3, y * 3 + 7.1, z * 3 + 2.2);
    if (cr > 0.72) d -= (cr - 0.72) * 0.6;
    const k = 1 + d;
    pos.setXYZ(i, x * k * 1.08, y * k * 0.84, z * k * 0.96);
  }
  g.computeVertexNormals();
  g.computeBoundingSphere();
  return g;
}

export interface FragmentPose {
  /** Fragment centre, LOCAL (scene) coordinates (any distance: placed per render camera in onBeforeRender). */
  local: THREE.Vector3;
  /** Diameter (m). */
  D: number;
  /** Unit direction of motion (world). */
  vel: THREE.Vector3;
  heat: number;
  plasma: number;
  fissure: number;
  /** Seconds (the shaders' clock). */
  time: number;
  /** Rotation angle (rad) of its slow tumble. */
  spin: number;
}

export class Fragment {
  readonly rock: THREE.Mesh;
  readonly shell: THREE.Mesh;
  readonly moon: THREE.Mesh;
  private readonly geo: THREE.BufferGeometry;
  private readonly moonGeo: THREE.BufferGeometry;
  private readonly rockMat: THREE.ShaderMaterial;
  private readonly shellMat: THREE.ShaderMaterial;
  private readonly moonMat: THREE.ShaderMaterial;
  readonly RU: Record<string, THREE.IUniform>;
  readonly SU: Record<string, THREE.IUniform>;
  readonly MU: Record<string, THREE.IUniform>;
  /** Moon overlay targets (smoothed in update). */
  moonTarget = 0;
  crackTarget = 0;
  chunkTarget = 0;
  /** The moon's direction (unit) and where the chunk sits on its disc (disc units). */
  readonly moonDir = new THREE.Vector3(0, 0.6, -0.8).normalize();
  readonly gap = new THREE.Vector2(0, -0.45);
  /** The fragment's LOCAL centre and radius (m). */
  private readonly local = new THREE.Vector3();
  private R = 1500;
  private readonly pair: THREE.Mesh[];

  constructor(private readonly ctx: GameContext) {
    this.geo = rockGeometry();
    this.RU = {
      uSun: { value: new THREE.Vector3(0, 1, 0) },
      uSunCol: { value: new THREE.Color(1.75, 1.66, 1.52) },
      uAmb: { value: new THREE.Color(0.05, 0.05, 0.06) },
      uVel: { value: new THREE.Vector3(0, -1, 0) },
      uHeat: { value: 0 },
      uFis: { value: 0.4 },
      uTime: { value: 0 },
      uHazeCol: { value: new THREE.Color(0.7, 0.75, 0.85) },
      uHaze: { value: 0 },
    };
    this.rockMat = new THREE.ShaderMaterial({ uniforms: this.RU, vertexShader: ROCK_VERT, fragmentShader: ROCK_FRAG, toneMapped: true, fog: false });
    this.rockMat.name = 'moonfall.rock';
    this.rock = new THREE.Mesh(this.geo, this.rockMat);
    this.rock.name = 'moonfall.rock';
    this.SU = {
      uVel: this.RU.uVel,
      uTail: { value: 2.4 },
      uPuff: { value: 1.3 },
      uTime: this.RU.uTime,
      uPlasma: { value: 0 },
    };
    this.shellMat = new THREE.ShaderMaterial({
      uniforms: this.SU,
      vertexShader: SHELL_VERT,
      fragmentShader: SHELL_FRAG,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      toneMapped: true,
      fog: false,
    });
    this.shellMat.name = 'moonfall.shell';
    this.shell = new THREE.Mesh(this.geo, this.shellMat);
    this.shell.name = 'moonfall.shell';
    this.shell.renderOrder = 2;

    this.moonGeo = new THREE.BufferGeometry();
    this.moonGeo.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], 3));
    this.moonGeo.setIndex([0, 1, 2, 0, 2, 3]);
    this.MU = {
      uDir: { value: this.moonDir },
      uSun: { value: new THREE.Vector3(0, 1, 0) },
      uR: { value: 0.017 },
      uDist: { value: 1000 },
      uK: { value: 0 },
      uCrack: { value: 0 },
      uChunk: { value: 0 },
      uGapR: { value: 0.25 },
      uGap: { value: this.gap },
      uNightK: { value: 0 },
      uTime: this.RU.uTime,
    };
    this.moonMat = new THREE.ShaderMaterial({
      uniforms: this.MU,
      vertexShader: MOON_VERT,
      fragmentShader: MOON_FRAG,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
      blendSrcAlpha: THREE.ZeroFactor,
      blendDstAlpha: THREE.OneFactor,
      side: THREE.DoubleSide,
      toneMapped: true,
      fog: false,
    });
    this.moonMat.name = 'moonfall.moon';
    this.moon = new THREE.Mesh(this.moonGeo, this.moonMat);
    this.moon.name = 'moonfall.moon';
    this.moon.renderOrder = -7; // right after the sky dome, before every other transparent thing

    this.pair = [this.rock, this.shell];
    const before = (_r: THREE.WebGLRenderer, _s: THREE.Scene, camera: THREE.Camera) => this.proxyTo(camera);
    this.rock.onBeforeRender = before;
    this.shell.onBeforeRender = before;
    for (const m of [this.rock, this.shell, this.moon]) {
      m.frustumCulled = false;
      m.visible = false;
      m.userData.owner = 'moonfall';
      m.userData.noOriginShift = true; // placed around the camera every frame
      m.matrixAutoUpdate = true;
    }
  }

  init(): void {
    const scene = this.ctx.engine.scene;
    scene.add(this.rock, this.shell, this.moon);
    warmMaterials(this.ctx, [
      { material: this.rockMat, geometry: this.geo },
      { material: this.shellMat, geometry: this.geo },
      { material: this.moonMat, geometry: this.moonGeo },
    ]);
  }

  /** Show the rock + sheath at a LOCAL centre (the sky-space proxy is resolved per render camera). show = false hides both. */
  place(show: boolean, p: FragmentPose | null): void {
    if (!show || !p) {
      this.rock.visible = false;
      this.shell.visible = false;
      return;
    }
    this.local.copy(p.local);
    this.R = p.D * 0.5;
    this.rock.quaternion.setFromAxisAngle(_axis, p.spin);
    this.shell.quaternion.copy(this.rock.quaternion);
    this.rock.visible = true;
    this.shell.visible = p.plasma > 0.003;
    const U = this.RU;
    (U.uVel.value as THREE.Vector3).copy(p.vel);
    U.uHeat.value = p.heat;
    U.uFis.value = p.fissure;
    U.uTime.value = p.time;
    this.SU.uPlasma.value = p.plasma;
    (U.uSun.value as THREE.Vector3).copy(SKY_UNIFORMS.uSkySun.value);
    // ambient: earthshine at night, the sky's blue by day; a little haze low over the horizon
    const day = Math.max(0, Math.min(1, SKY_UNIFORMS.uSkySun.value.y * 4 + 0.3));
    (U.uAmb.value as THREE.Color).setRGB(0.03 + 0.12 * day, 0.035 + 0.14 * day, 0.05 + 0.17 * day);
    const cam = this.ctx.engine.camera.position;
    _v.copy(p.local).sub(cam);
    const l = _v.length();
    const el = l > 1e-3 ? Math.max(0, _v.y / l) : 1;
    (U.uHazeCol.value as THREE.Color).copy(SKY_UNIFORMS.uHorizon.value);
    U.uHaze.value = (0.08 + 0.2 * day) * (1 - Math.min(1, el / 0.2)) * (1 - p.heat * 0.7);
    // until the first render places them: around the update camera
    this.proxyTo(this.ctx.engine.camera);
  }

  /**
   * Sky-space proxy for THIS camera (onBeforeRender: the director / photo cams move the camera after the features
   * update; env captures and the PiP render with their own cameras): beyond dp = proxyK × far, drawn at dp along the
   * true direction, scaled by dp / dTrue (same angular size); inside dp, plain world space. No allocation.
   */
  private proxyTo(camera: THREE.Camera): void {
    const e = camera.matrixWorld.elements;
    const cx = e[12], cy = e[13], cz = e[14];
    const rx = this.local.x - cx, ry = this.local.y - cy, rz = this.local.z - cz;
    const dTrue = Math.sqrt(rx * rx + ry * ry + rz * rz);
    const far = (camera as THREE.PerspectiveCamera).far || 20000;
    const dp = Math.max(200, far * 0.7);
    const k = dTrue > dp ? dp / dTrue : 1;
    const R = Math.max(1e-3, this.R * k);
    for (const m of this.pair) {
      m.position.set(cx + rx * k, cy + ry * k, cz + rz * k);
      m.scale.setScalar(R);
      m.updateMatrix();
      m.matrixWorld.copy(m.matrix); // top-level scene children: world = local
    }
  }

  /** The moon overlay: smoothed toward its targets (real time). `nightK` = how much the sky's own moon shows. */
  updateMoon(realDt: number, gapR: number): void {
    const U = this.MU;
    const k = 1 - Math.exp(-realDt / 1.4);
    const kc = 1 - Math.exp(-realDt / 0.9);
    U.uK.value = step(U.uK.value as number, this.moonTarget, k);
    U.uCrack.value = step(U.uCrack.value as number, this.crackTarget, kc);
    U.uChunk.value = step(U.uChunk.value as number, this.chunkTarget, kc);
    const on = (U.uK.value as number) > 0.002;
    this.moon.visible = on;
    if (!on) return;
    const cam = this.ctx.engine.camera as THREE.PerspectiveCamera;
    U.uDist.value = Math.max(500, (cam.far || 20000) * 0.9);
    U.uGapR.value = gapR;
    (U.uSun.value as THREE.Vector3).copy(SKY_UNIFORMS.uSkySun.value);
    U.uNightK.value = Math.max(0, Math.min(1, 1 - SKY_UNIFORMS.uSkySun.value.y * 6));
    this.moon.position.copy(cam.position);
  }

  /** Disc "up" on the sky (unit, world) at the moon: the chunk offset uses it. */
  discUp(out: THREE.Vector3): THREE.Vector3 {
    const d = this.moonDir;
    if (Math.abs(d.y) > 0.98) _v.set(1, 0, 0);
    else _v.set(0, 1, 0);
    _v.cross(d).normalize(); // rt = up0 × dir (as in the shader)
    return out.copy(d).cross(_v).normalize(); // up = dir × rt
  }

  dispose(): void {
    this.rock.removeFromParent();
    this.shell.removeFromParent();
    this.moon.removeFromParent();
    this.geo.dispose();
    this.moonGeo.dispose();
    this.rockMat.dispose();
    this.shellMat.dispose();
    this.moonMat.dispose();
  }
}

function step(v: number, target: number, k: number): number {
  const n = v + (target - v) * k;
  return Math.abs(target - n) < 0.002 ? target : n;
}
