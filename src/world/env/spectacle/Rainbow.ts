import * as THREE from 'three';
import { SKY_UNIFORMS } from '../shaders';

/**
 * F16 · the rainbow + glory: ONE camera-centred sphere (0.5 × camera.far, drawn only while either is on), angles from
 * the antisolar point A = −sun: primary 40.5–42.5° (red outside), Alexander's dark band (sky × 0.85), secondary 50–53°
 * (reversed, 0.4×), two faint supernumerary bands inside the primary. Below the horizon it is masked from the ground;
 * from above ~400 m AGL it closes into a full circle. The glory: 2–4° coloured rings around A when you fly above the
 * clouds (where your plane's shadow falls). Premultiplied blending (adds the bands, darkens the dark band).
 */

const VERT = /* glsl */ `
varying vec3 vDir;
void main() {
  vDir = position;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

const FRAG = /* glsl */ `
uniform vec3 uSkySun;
uniform float uRainbow;
uniform float uGlory;
uniform float uFull;
varying vec3 vDir;
vec3 spectrum(float x) {
  // x 0 = violet … 1 = red
  vec3 c = vec3(
    smoothstep(0.45, 0.85, x) + smoothstep(0.15, 0.0, x) * 0.5,
    smoothstep(0.2, 0.5, x) * (1.0 - smoothstep(0.6, 0.9, x)),
    1.0 - smoothstep(0.25, 0.55, x)
  );
  return c;
}
void main() {
  vec3 dir = normalize(vDir);
  vec3 A = -uSkySun;
  float th = degrees(acos(clamp(dot(dir, A), -1.0, 1.0)));
  float below = smoothstep(0.02, -0.03, dir.y);
  float mask = 1.0 - below * (1.0 - uFull);
  vec3 add = vec3(0.0);
  float dark = 0.0;
  if (uRainbow > 0.001) {
    // primary: violet 40.5° → red 42.5°
    float p = (th - 40.5) / 2.0;
    float band = smoothstep(-0.15, 0.1, p) * (1.0 - smoothstep(0.9, 1.15, p));
    add += spectrum(clamp(p, 0.0, 1.0)) * band * 0.55;
    // supernumeraries just inside
    float s1 = exp(-pow((th - 39.7) / 0.25, 2.0));
    float s2 = exp(-pow((th - 39.1) / 0.2, 2.0));
    add += (vec3(0.4, 0.9, 0.5) * s1 + vec3(0.7, 0.4, 0.9) * s2) * 0.12;
    // secondary: red 50° → violet 53° (reversed), 0.4×
    float q = (th - 50.0) / 3.0;
    float band2 = smoothstep(-0.1, 0.08, q) * (1.0 - smoothstep(0.92, 1.1, q));
    add += spectrum(1.0 - clamp(q, 0.0, 1.0)) * band2 * 0.22;
    // Alexander's dark band
    dark = smoothstep(42.4, 43.2, th) * (1.0 - smoothstep(49.2, 50.0, th)) * 0.15;
    add *= uRainbow;
    dark *= uRainbow;
  }
  if (uGlory > 0.001 && th < 6.0) {
    float g = 0.0;
    vec3 gc = vec3(0.0);
    for (int i = 0; i < 3; i++) {
      float r0 = 2.0 + float(i);
      float x = (th - r0 + 0.5);
      float b = smoothstep(-0.1, 0.1, x) * (1.0 - smoothstep(0.9, 1.1, x));
      gc += spectrum(clamp(x, 0.0, 1.0)) * b * (0.5 - 0.12 * float(i));
    }
    gc += vec3(1.0, 0.95, 0.85) * exp(-th * th / 1.2) * 0.35;
    add += gc * uGlory;
  }
  add *= mask;
  dark *= mask;
  if (add.r + add.g + add.b + dark < 0.002) discard;
  gl_FragColor = vec4(add, dark);
}
`;

export class Rainbow {
  readonly mesh: THREE.Mesh;
  readonly material: THREE.ShaderMaterial;

  constructor(geo: THREE.BufferGeometry) {
    this.material = new THREE.ShaderMaterial({
      name: 'env.rainbow',
      uniforms: { uSkySun: SKY_UNIFORMS.uSkySun, uRainbow: { value: 0 }, uGlory: { value: 0 }, uFull: { value: 0 } },
      vertexShader: VERT,
      fragmentShader: FRAG,
      transparent: true,
      depthWrite: false,
      side: THREE.BackSide,
      blending: THREE.CustomBlending,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
      blendSrcAlpha: THREE.ZeroFactor,
      blendDstAlpha: THREE.OneFactor,
      fog: false,
    });
    this.mesh = new THREE.Mesh(geo, this.material);
    this.mesh.name = 'env.rainbow';
    this.mesh.userData.owner = 'env';
    this.mesh.userData.noOriginShift = true;
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 1002;
    this.mesh.visible = false;
    this.mesh.matrixAutoUpdate = false;
    const pos = new THREE.Vector3();
    this.mesh.onBeforeRender = (_r, _s, camera) => {
      const far = (camera as THREE.PerspectiveCamera).far || 1000;
      pos.setFromMatrixPosition(camera.matrixWorld);
      // from the ground: 0.5 × far (near hills stand in front of it); in the air the sphere shrinks to 150 m so the
      // circle closes over the land below (the ground is ~1 km away at 42° down) while your own plane, 10–40 m from
      // the chase camera, still stands in front of the bands and the glory
      const R = far * 0.5 + (150 - far * 0.5) * this.full;
      this.mesh.matrixWorld.makeScale(R, R, R).setPosition(pos);
    };
  }

  private full = 0;

  set(rainbow: number, glory: number, full: number): void {
    const u = this.material.uniforms;
    u.uRainbow.value = rainbow;
    u.uGlory.value = glory;
    u.uFull.value = full;
    this.full = full;
    this.mesh.visible = rainbow > 0.005 || glory > 0.005;
  }

  dispose(): void {
    this.material.dispose();
  }
}
