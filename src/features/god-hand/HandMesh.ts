import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { GameContext } from '../../game/contracts';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { warmMaterials } from '../../core/warm';
import { GH } from './config';
import { PALM, PALM_HALF, SEGS, type Skeleton } from './Poses';

/**
 * T2-N04 · the look: both hands = ONE instanced draw (17 capsules each: palm, 15 finger segments, the forearm rising
 * into the clouds), a translucent fresnel "light" shader with a slow shimmer; the god-ray cone + cloud hole = one
 * draw; the ground marker (soft shadow + reach ring) = one draw. Everything is written in world space every frame
 * (noOriginShift: the owner's state is shifted instead).
 */

const HAND_VS = /* glsl */ `
varying vec3 vN;
varying vec3 vW;
void main() {
  mat4 im = mat4(1.0);
#ifdef USE_INSTANCING
  im = instanceMatrix;
#endif
  vec4 w = modelMatrix * im * vec4(position, 1.0);
  vW = w.xyz;
  mat3 m3 = mat3(im);
  vec3 s = vec3(length(m3[0]), length(m3[1]), length(m3[2]));
  vN = normalize(mat3(modelMatrix) * (m3 * (normal / max(s * s, vec3(1e-6)))));
  gl_Position = projectionMatrix * viewMatrix * w;
}`;

const HAND_FS = /* glsl */ `
uniform vec3 uColor;
uniform vec3 uRim;
uniform float uOpacity;
uniform float uGlow;
uniform float uTime;
uniform float uFadeY0;
uniform float uFadeLen;
uniform vec3 uOrigin;
varying vec3 vN;
varying vec3 vW;
void main() {
  vec3 V = normalize(cameraPosition - vW);
  vec3 N = normalize(vN);
  float ndv = abs(dot(N, V));
  float rim = pow(1.0 - ndv, 2.2);
  vec3 a = vW + uOrigin;
  float sh = sin(a.y * 0.07 - uTime * 2.2 + sin(a.x * 0.023 + a.z * 0.019 + uTime * 0.6) * 2.5) * 0.5 + 0.5;
  float veins = smoothstep(0.82, 1.0, sin(a.x * 0.11 + a.z * 0.09 + a.y * 0.05 + uTime * 1.3) * 0.5 + 0.5);
  vec3 col = mix(uColor * 0.7, uRim * 1.8, rim) * uGlow + uColor * (sh * 0.25 + veins * 0.35) * uGlow;
  // N04-d: a deep amber contour just inside the bright rim, so the silhouette reads over a pale city from the high cam
  float edge = smoothstep(0.28, 0.5, rim) * (1.0 - smoothstep(0.62, 0.86, rim));
  col = mix(col, uColor * vec3(0.62, 0.36, 0.1) * uGlow, edge * 0.75);
  float alpha = uOpacity * (0.5 + 0.5 * rim) + edge * 0.25 + sh * 0.06 + veins * 0.08;
  float h = vW.y - uFadeY0;
  alpha *= 1.0 - smoothstep(0.0, uFadeLen, h);
  gl_FragColor = vec4(col, clamp(alpha, 0.0, 1.0));
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

const BEAM_VS = /* glsl */ `
attribute float aKind;
varying vec2 vUv;
varying float vK;
varying vec3 vN;
varying vec3 vW;
void main() {
  vUv = uv;
  vK = aKind;
  vec4 w = modelMatrix * vec4(position, 1.0);
  vW = w.xyz;
  vN = normalize(mat3(modelMatrix) * normal);
  gl_Position = projectionMatrix * viewMatrix * w;
}`;

const BEAM_FS = /* glsl */ `
uniform vec3 uColor;
uniform float uAlpha;
uniform float uHole;
uniform float uTime;
varying vec2 vUv;
varying float vK;
varying vec3 vN;
varying vec3 vW;
void main() {
  float a;
  if (vK > 0.5) {
    // the cloud hole: a bright radial disc with slow rays
    vec2 d = vUv - 0.5;
    float r = length(d) * 2.0;
    float ang = atan(d.y, d.x);
    float rays = 0.6 + 0.4 * sin(ang * 9.0 + uTime * 0.4) * sin(ang * 5.0 - uTime * 0.3);
    a = uHole * pow(max(0.0, 1.0 - r), 1.6) * rays;
  } else {
    vec3 V = normalize(cameraPosition - vW);
    float side = pow(abs(dot(normalize(vN), V)), 1.4);
    float shafts = 0.65 + 0.35 * sin(vUv.x * 62.0 + uTime * 0.35) * sin(vUv.x * 23.0 - uTime * 0.2);
    float motes = smoothstep(0.93, 1.0, sin(vUv.y * 140.0 - uTime * 3.0 + vUv.x * 40.0));
    a = uAlpha * side * shafts * (0.35 + 0.65 * vUv.y) * smoothstep(0.0, 0.08, vUv.y) + motes * uAlpha * 0.25 * side;
  }
  gl_FragColor = vec4(uColor * (1.0 + a), a);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

const MARK_VS = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * viewMatrix * modelMatrix * vec4(position, 1.0);
}`;

const MARK_FS = /* glsl */ `
uniform float uShadow;
uniform float uRing;
uniform float uTime;
uniform vec3 uRingColor;
varying vec2 vUv;
void main() {
  float r = length(vUv - 0.5) * 2.0;
  float sh = uShadow * pow(max(0.0, 1.0 - r), 1.8);
  float ring = uRing * smoothstep(0.035, 0.0, abs(r - 0.86 - 0.03 * sin(uTime * 4.0))) * step(r, 1.0);
  float a = clamp(sh + ring, 0.0, 1.0);
  vec3 c = mix(vec3(0.24, 0.2, 0.4), uRingColor * 1.6, ring / max(a, 1e-3));
  gl_FragColor = vec4(c, a);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

const _m = new THREE.Matrix4();
const _l = new THREE.Matrix4();
const _s = new THREE.Vector3();

export class HandMesh {
  hands: THREE.InstancedMesh | null = null;
  beam: THREE.Mesh | null = null;
  mark: THREE.Mesh | null = null;
  private handMat: THREE.ShaderMaterial | null = null;
  private beamMat: THREE.ShaderMaterial | null = null;
  private markMat: THREE.ShaderMaterial | null = null;
  private geos: THREE.BufferGeometry[] = [];
  /** Hands shown (1 or 2). */
  shown = 0;

  constructor(private readonly ctx: GameContext) {}

  init(): void {
    const { ctx } = this;
    const capsule = new THREE.CapsuleGeometry(0.5, 1, 6, 14);
    this.geos.push(capsule);
    this.handMat = new THREE.ShaderMaterial({
      vertexShader: HAND_VS,
      fragmentShader: HAND_FS,
      uniforms: {
        uColor: { value: new THREE.Color(GH.color) },
        uRim: { value: new THREE.Color(GH.rim) },
        uOpacity: { value: GH.opacity },
        uGlow: { value: GH.glow },
        uTime: GLOBAL_UNIFORMS.uTime,
        uFadeY0: { value: 0 },
        uFadeLen: { value: 1000 },
        uOrigin: GLOBAL_UNIFORMS.uOrigin,
      },
      transparent: true,
      depthWrite: false,
      blending: THREE.NormalBlending,
    });
    const hands = new THREE.InstancedMesh(capsule, this.handMat, SEGS * 2);
    hands.count = 0;
    hands.frustumCulled = false;
    hands.renderOrder = 6;
    hands.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    hands.userData.owner = 'godhand';
    hands.userData.noOriginShift = true;
    hands.name = 'godhand.hands';
    hands.visible = false;
    this.hands = hands;

    // beam: an open cone (bottom r 1 at y 0 → top r 2.6 at y 1) + the cloud-hole disc at the top (aKind 1)
    const cone = new THREE.CylinderGeometry(2.6, 1, 1, 40, 6, true);
    cone.translate(0, 0.5, 0);
    cone.setAttribute('aKind', new THREE.Float32BufferAttribute(new Float32Array(cone.attributes.position.count), 1));
    const disc = new THREE.CircleGeometry(5.5, 40);
    disc.rotateX(Math.PI / 2);
    disc.translate(0, 1, 0);
    disc.setAttribute('aKind', new THREE.Float32BufferAttribute(new Float32Array(disc.attributes.position.count).fill(1), 1));
    const beamGeo = mergeGeometries([cone, disc]) ?? cone;
    if (beamGeo !== cone) cone.dispose();
    disc.dispose();
    this.geos.push(beamGeo);
    this.beamMat = new THREE.ShaderMaterial({
      vertexShader: BEAM_VS,
      fragmentShader: BEAM_FS,
      uniforms: {
        uColor: { value: new THREE.Color(0xfff0c8) },
        uAlpha: { value: 0 },
        uHole: { value: 0 },
        uTime: GLOBAL_UNIFORMS.uTime,
      },
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
    });
    const beam = new THREE.Mesh(beamGeo, this.beamMat);
    beam.frustumCulled = false;
    beam.renderOrder = 5;
    beam.userData.owner = 'godhand';
    beam.userData.noOriginShift = true;
    beam.name = 'godhand.beam';
    beam.visible = false;
    this.beam = beam;

    const markGeo = new THREE.PlaneGeometry(2, 2);
    markGeo.rotateX(-Math.PI / 2);
    this.geos.push(markGeo);
    this.markMat = new THREE.ShaderMaterial({
      vertexShader: MARK_VS,
      fragmentShader: MARK_FS,
      uniforms: {
        uShadow: { value: 0.35 },
        uRing: { value: 0 },
        uTime: GLOBAL_UNIFORMS.uTime,
        uRingColor: { value: new THREE.Color(0xffd27a) },
      },
      transparent: true,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -4,
      polygonOffsetUnits: -4,
    });
    const mark = new THREE.Mesh(markGeo, this.markMat);
    mark.frustumCulled = false;
    mark.renderOrder = 4;
    mark.userData.owner = 'godhand';
    mark.userData.noOriginShift = true;
    mark.name = 'godhand.mark';
    mark.visible = false;
    this.mark = mark;

    ctx.engine.scene.add(hands, beam, mark);
    warmMaterials(ctx, [
      { material: this.handMat, instanced: true, geometry: capsule },
      { material: this.beamMat, geometry: beamGeo },
      { material: this.markMat, geometry: markGeo },
    ]);
  }

  /** Write one hand's 17 instances: world = T(pos) · R(quat) · S(size) · local(segment). */
  writeHand(slot: 0 | 1, sk: Skeleton, pos: THREE.Vector3, quat: THREE.Quaternion, size: number): void {
    const mesh = this.hands;
    if (!mesh) return;
    _m.compose(pos, quat, _s.setScalar(size));
    const base = slot * SEGS;
    for (let i = 0; i < SEGS; i++) {
      const r = sk.rad[i];
      if (i === PALM) _s.set(PALM_HALF.x * 2, PALM_HALF.z, PALM_HALF.y * 2);
      else _s.set(r * 2, sk.half[i] + r, r * 2);
      _l.compose(sk.pos[i], sk.quat[i], _s);
      _l.premultiply(_m);
      mesh.setMatrixAt(base + i, _l);
    }
  }

  /** Show 0 / 1 / 2 hands this frame (+ the arm fade band, world y). */
  show(n: number, fadeY0: number, fadeLen: number, glow: number): void {
    const mesh = this.hands;
    const mat = this.handMat;
    if (!mesh || !mat) return;
    this.shown = n;
    mesh.visible = n > 0;
    mesh.count = n * SEGS;
    if (n > 0) mesh.instanceMatrix.needsUpdate = true;
    const u = mat.uniforms;
    u.uFadeY0.value = fadeY0;
    u.uFadeLen.value = Math.max(10, fadeLen);
    u.uGlow.value = GH.glow * glow;
    u.uOpacity.value = GH.opacity;
    (u.uColor.value as THREE.Color).setHex(GH.color);
    (u.uRim.value as THREE.Color).setHex(GH.rim);
  }

  /** The god ray from (x, bottomY, z) up to topY; bottom radius r (m). alpha 0 hides it. */
  setBeam(x: number, bottomY: number, z: number, topY: number, r: number, alpha: number, hole: number): void {
    const b = this.beam;
    const mat = this.beamMat;
    if (!b || !mat) return;
    const on = alpha > 0.002 || hole > 0.002;
    b.visible = on;
    if (!on) return;
    b.position.set(x, bottomY, z);
    b.scale.set(r, Math.max(1, topY - bottomY), r);
    b.updateMatrix();
    b.matrixAutoUpdate = true;
    mat.uniforms.uAlpha.value = alpha;
    mat.uniforms.uHole.value = hole;
  }

  /** Ground marker under the palm (LOCAL), radius m; ring 0..1 = "in grab reach" highlight. */
  setMark(on: boolean, x: number, y: number, z: number, r: number, shadow: number, ring: number): void {
    const m = this.mark;
    const mat = this.markMat;
    if (!m || !mat) return;
    m.visible = on;
    if (!on) return;
    m.position.set(x, y + 0.4, z);
    m.scale.set(r, 1, r);
    mat.uniforms.uShadow.value = shadow;
    mat.uniforms.uRing.value = ring;
  }

  /** Fingertip of finger f (0 thumb … 4 pinky) in world space. */
  tip(sk: Skeleton, f: number, pos: THREE.Vector3, quat: THREE.Quaternion, size: number, out: THREE.Vector3): THREE.Vector3 {
    return out.copy(sk.tips[f]).multiplyScalar(size).applyQuaternion(quat).add(pos);
  }

  hide(): void {
    if (this.hands) {
      this.hands.visible = false;
      this.hands.count = 0;
    }
    if (this.beam) this.beam.visible = false;
    if (this.mark) this.mark.visible = false;
    this.shown = 0;
  }

  dispose(): void {
    for (const o of [this.hands, this.beam, this.mark]) o?.removeFromParent();
    this.hands?.dispose();
    for (const g of this.geos) g.dispose();
    this.handMat?.dispose();
    this.beamMat?.dispose();
    this.markMat?.dispose();
    this.hands = this.beam = this.mark = null;
  }
}
