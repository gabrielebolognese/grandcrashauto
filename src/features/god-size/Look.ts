import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { warmMaterials } from '../../core/warm';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';

/**
 * T2-N10 · the size ray's look: ONE beam (an open additive cylinder with a scrolling ripple, 0.35 s) and ONE instanced
 * fresnel shell mesh (≤ 4 glowing shells on things whose spring still moves). 2 draw calls. Both are noOriginShift:
 * rewritten from LOCAL state every frame (beam ends are shifted by `shift`).
 */

const SHELLS = 4;
const GROW = new THREE.Color('#7dffd8');
const SHRINK = new THREE.Color('#d39bff');
const RESET = new THREE.Color('#fff1c8');
const FIZZLE = new THREE.Color('#ffb07a');

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _d = new THREE.Vector3();
const _c = new THREE.Color();
const UP = new THREE.Vector3(0, 1, 0);

export type BeamKind = 'grow' | 'shrink' | 'reset' | 'fizzle';

export class SizeLook {
  private readonly beam: THREE.Mesh;
  private readonly beamMat: THREE.ShaderMaterial;
  private readonly shells: THREE.InstancedMesh;
  private readonly shellMat: THREE.ShaderMaterial;
  private readonly a = new THREE.Vector3();
  private readonly b = new THREE.Vector3();
  private beamT = -1;
  private beamLife = 0.35;
  private shellN = 0;

  constructor(private readonly ctx: GameContext) {
    const bg = new THREE.CylinderGeometry(1, 1, 1, 12, 1, true);
    bg.translate(0, 0.5, 0);
    this.beamMat = new THREE.ShaderMaterial({
      uniforms: { uTime: GLOBAL_UNIFORMS.uTime, uLife: { value: 0 }, uLen: { value: 10 }, uColor: { value: new THREE.Color() } },
      vertexShader: /* glsl */ `
        varying vec2 vUv;
        varying vec3 vN;
        varying vec3 vV;
        void main() {
          vUv = uv;
          vec4 wp = modelMatrix * vec4(position, 1.0);
          vN = normalize(mat3(modelMatrix) * normal);
          vV = normalize(cameraPosition - wp.xyz);
          gl_Position = projectionMatrix * viewMatrix * wp;
        }`,
      fragmentShader: /* glsl */ `
        uniform float uTime;
        uniform float uLife;
        uniform float uLen;
        uniform vec3 uColor;
        varying vec2 vUv;
        varying vec3 vN;
        varying vec3 vV;
        void main() {
          float core = pow(abs(dot(normalize(vN), normalize(vV))), 1.6);
          float rip = 0.45 + 0.55 * sin(vUv.y * uLen * 0.9 - uTime * 46.0);
          float rings = smoothstep(0.82, 1.0, sin(vUv.y * uLen * 0.25 - uTime * 18.0));
          float tip = smoothstep(0.0, 0.04, vUv.y) * (0.6 + 0.4 * smoothstep(0.7, 1.0, vUv.y));
          vec3 col = mix(uColor, vec3(1.0), core * 0.55) * (core * (0.7 + 0.6 * rip) + rings * 0.8);
          gl_FragColor = vec4(col * uLife * tip * 1.6, 1.0);
        }`,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    this.beam = new THREE.Mesh(bg, this.beamMat);
    this.beam.frustumCulled = false;
    this.beam.visible = false;
    this.beam.renderOrder = 6;
    this.beam.userData.noOriginShift = true;
    this.beam.userData.owner = 'size';
    this.beam.name = 'size.beam';

    const sg = new THREE.IcosahedronGeometry(1, 3);
    this.shellMat = new THREE.ShaderMaterial({
      uniforms: { uTime: GLOBAL_UNIFORMS.uTime },
      vertexShader: /* glsl */ `
        varying vec3 vN;
        varying vec3 vV;
        varying vec3 vC;
        varying float vY;
        void main() {
          mat4 mm = modelMatrix;
          #ifdef USE_INSTANCING
          mm = mm * instanceMatrix;
          #endif
          vec4 wp = mm * vec4(position, 1.0);
          vN = normalize(mat3(mm) * normal);
          vV = normalize(cameraPosition - wp.xyz);
          vC = vec3(1.0);
          #ifdef USE_INSTANCING_COLOR
          vC = instanceColor;
          #endif
          vY = position.y;
          gl_Position = projectionMatrix * viewMatrix * wp;
        }`,
      fragmentShader: /* glsl */ `
        uniform float uTime;
        varying vec3 vN;
        varying vec3 vV;
        varying vec3 vC;
        varying float vY;
        void main() {
          float f = 1.0 - abs(dot(normalize(vN), normalize(vV)));
          float fres = pow(f, 2.2);
          float bands = 0.55 + 0.45 * sin(vY * 16.0 - uTime * 9.0);
          gl_FragColor = vec4(vC * (fres * (0.6 + 0.8 * bands) + 0.04), 1.0);
        }`,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    this.shells = new THREE.InstancedMesh(sg, this.shellMat, SHELLS);
    this.shells.count = 0;
    this.shells.frustumCulled = false;
    this.shells.renderOrder = 6;
    this.shells.userData.noOriginShift = true;
    this.shells.userData.owner = 'size';
    this.shells.name = 'size.shells';
    for (let i = 0; i < SHELLS; i++) this.shells.setColorAt(i, _c.setRGB(0, 0, 0));
  }

  init(): void {
    const scene = this.ctx.engine.scene;
    scene.add(this.beam);
    scene.add(this.shells);
    try {
      warmMaterials(this.ctx, [
        { material: this.beamMat, geometry: this.beam.geometry },
        { material: this.shellMat, instanced: 'color', geometry: this.shells.geometry },
      ]);
    } catch {
      /* warm-up is best effort */
    }
  }

  /** Fire the beam from a to b (LOCAL). */
  fire(a: THREE.Vector3, b: THREE.Vector3, kind: BeamKind, life: number): void {
    this.a.copy(a);
    this.b.copy(b);
    this.beamT = 0;
    this.beamLife = Math.max(0.05, life);
    this.beamMat.uniforms.uColor.value.copy(colorOf(kind));
    this.place();
    this.beam.visible = true;
  }

  private place(): void {
    _d.subVectors(this.b, this.a);
    const len = Math.max(0.1, _d.length());
    _d.multiplyScalar(1 / len);
    _q.setFromUnitVectors(UP, _d);
    const w = 0.22 + len * 0.0016;
    this.beam.position.copy(this.a);
    this.beam.quaternion.copy(_q);
    this.beam.scale.set(w, len, w);
    this.beamMat.uniforms.uLen.value = len;
  }

  /** Shells: call begin, then shell() per glowing thing (≤ 4), then end. */
  beginShells(): void {
    this.shellN = 0;
  }

  shell(x: number, y: number, z: number, r: number, kind: BeamKind, k: number): void {
    if (this.shellN >= SHELLS || !(r > 0) || k <= 0.01) return;
    const i = this.shellN++;
    _m.compose(_s.set(x, y, z), _q.identity(), _d.setScalar(r));
    this.shells.setMatrixAt(i, _m);
    _c.copy(colorOf(kind)).multiplyScalar(Math.min(1.5, k));
    this.shells.setColorAt(i, _c);
  }

  endShells(): void {
    const n = this.shellN;
    if (n !== this.shells.count || n > 0) {
      this.shells.count = n;
      this.shells.instanceMatrix.needsUpdate = true;
      if (this.shells.instanceColor) this.shells.instanceColor.needsUpdate = true;
    }
    this.shells.visible = n > 0;
  }

  update(realDt: number): void {
    if (this.beamT < 0) return;
    this.beamT += realDt;
    const t = this.beamT / this.beamLife;
    if (t >= 1) {
      this.beamT = -1;
      this.beam.visible = false;
      return;
    }
    // a hard flash that thins out
    this.beamMat.uniforms.uLife.value = t < 0.12 ? 1.4 : (1 - t) * 1.1;
    const w = (0.22 + this.beamMat.uniforms.uLen.value * 0.0016) * (t < 0.12 ? 1.6 : 1 - t * 0.6);
    this.beam.scale.x = w;
    this.beam.scale.z = w;
  }

  shift(dx: number, dz: number): void {
    if (this.beamT < 0) return;
    this.a.x -= dx;
    this.a.z -= dz;
    this.b.x -= dx;
    this.b.z -= dz;
    this.place();
  }

  dispose(): void {
    this.beam.removeFromParent();
    this.shells.removeFromParent();
    this.beam.geometry.dispose();
    this.beamMat.dispose();
    this.shells.geometry.dispose();
    this.shells.dispose();
    this.shellMat.dispose();
  }
}

function colorOf(kind: BeamKind): THREE.Color {
  return kind === 'grow' ? GROW : kind === 'shrink' ? SHRINK : kind === 'reset' ? RESET : FIZZLE;
}
