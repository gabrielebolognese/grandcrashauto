import * as THREE from 'three';

/**
 * H10 · the ball of light where two beams meet: ONE additive sphere that boils (vertex noise), split into the two ki
 * colours along the clash line (the side that pushes glows over the other), crawled by lightning veins (procedural).
 * Placed every frame (noOriginShift: the struggle shifts its point). +1 draw call while a lock is on.
 */
export class ClashBall {
  readonly mesh: THREE.Mesh;
  readonly material: THREE.ShaderMaterial;
  readonly geometry: THREE.BufferGeometry;
  private readonly u = {
    uTime: { value: 0 },
    uColA: { value: new THREE.Color(1, 0.86, 0.5) },
    uColB: { value: new THREE.Color(1, 0.1, 0.14) },
    /** Unit axis (world) from the hero's side toward the opponent's. */
    uAxis: { value: new THREE.Vector3(0, 0, 1) },
    /** −1..1: who is winning (+ = the hero's colour takes the ball). */
    uBias: { value: 0 },
    uI: { value: 1 },
    uBoil: { value: 0.12 },
  };

  constructor() {
    this.geometry = new THREE.IcosahedronGeometry(1, 4);
    this.geometry.deleteAttribute('uv');
    this.material = new THREE.ShaderMaterial({
      uniforms: this.u,
      vertexShader: /* glsl */ `
        uniform float uTime;
        uniform float uBoil;
        varying vec3 vN;
        varying vec3 vW;
        varying vec3 vL;
        float h3(vec3 p) { return fract(sin(dot(p, vec3(12.9898, 78.233, 37.719))) * 43758.5453); }
        float n3(vec3 p) {
          vec3 i = floor(p); vec3 f = fract(p); f = f * f * (3.0 - 2.0 * f);
          return mix(mix(mix(h3(i), h3(i + vec3(1,0,0)), f.x), mix(h3(i + vec3(0,1,0)), h3(i + vec3(1,1,0)), f.x), f.y),
                     mix(mix(h3(i + vec3(0,0,1)), h3(i + vec3(1,0,1)), f.x), mix(h3(i + vec3(0,1,1)), h3(i + vec3(1,1,1)), f.x), f.y), f.z);
        }
        void main() {
          vec3 p = position;
          float b = n3(p * 2.3 + vec3(0.0, uTime * 2.1, uTime * 1.3)) * 0.65 + n3(p * 5.1 - uTime * 3.7) * 0.35;
          p *= 1.0 + uBoil * (b - 0.4) * 2.0;
          vL = position;
          vec4 w = modelMatrix * vec4(p, 1.0);
          vW = w.xyz;
          vN = normalize(mat3(modelMatrix) * normal);
          gl_Position = projectionMatrix * viewMatrix * w;
        }`,
      fragmentShader: /* glsl */ `
        uniform float uTime;
        uniform vec3 uColA;
        uniform vec3 uColB;
        uniform vec3 uAxis;
        uniform float uBias;
        uniform float uI;
        varying vec3 vN;
        varying vec3 vW;
        varying vec3 vL;
        float h3(vec3 p) { return fract(sin(dot(p, vec3(12.9898, 78.233, 37.719))) * 43758.5453); }
        float n3(vec3 p) {
          vec3 i = floor(p); vec3 f = fract(p); f = f * f * (3.0 - 2.0 * f);
          return mix(mix(mix(h3(i), h3(i + vec3(1,0,0)), f.x), mix(h3(i + vec3(0,1,0)), h3(i + vec3(1,1,0)), f.x), f.y),
                     mix(mix(h3(i + vec3(0,0,1)), h3(i + vec3(1,0,1)), f.x), mix(h3(i + vec3(0,1,1)), h3(i + vec3(1,1,1)), f.x), f.y), f.z);
        }
        void main() {
          vec3 V = normalize(cameraPosition - vW);
          float f = clamp(dot(normalize(vN), V), 0.0, 1.0);
          // hot white core, coloured rim
          float core = pow(f, 2.2);
          float rim = pow(1.0 - f, 1.6);
          // which side of the clash line: the hero's colour on his side, pushed over by the bias
          float side = dot(normalize(vL), uAxis) + uBias * 0.8;
          vec3 ki = mix(uColB, uColA, smoothstep(-0.35, 0.35, -side));
          // lightning veins crawling over the surface: thin ridges of a moving noise
          float v1 = abs(n3(vL * 3.0 + vec3(uTime * 4.0, -uTime * 3.1, uTime * 2.3)) - 0.5);
          float v2 = abs(n3(vL * 6.3 - vec3(uTime * 6.0)) - 0.5);
          float vein = (1.0 - smoothstep(0.0, 0.045, v1)) + 0.6 * (1.0 - smoothstep(0.0, 0.03, v2));
          float flick = 0.75 + 0.25 * sin(uTime * 53.0 + vL.x * 9.0);
          vec3 col = vec3(1.0, 0.97, 0.92) * core * 3.2 + ki * (rim * 2.4 + 0.5) + (vec3(0.8, 0.9, 1.0) + ki) * vein * flick * 2.2;
          float a = clamp(core * 0.95 + rim * 0.7 + vein * 0.8, 0.0, 1.0) * uI;
          gl_FragColor = vec4(col, a);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
          gl_FragColor.rgb *= a; // premultiply LAST (FR-0021): encode(col * a) is too bright without bloom
        }`,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      fog: false,
    });
    this.mesh = new THREE.Mesh(this.geometry, this.material);
    this.mesh.name = 'heroStruggle-ball';
    this.mesh.visible = false;
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 6;
    this.mesh.userData.noOriginShift = true;
    this.mesh.userData.owner = 'heroStruggle';
  }

  /** Per frame while a lock shows: centre (LOCAL), radius (m), colours (linear rgb), axis hero → opponent, bias −1..1. */
  set(c: THREE.Vector3, r: number, colA: readonly number[], colB: readonly number[], axis: THREE.Vector3, bias: number, intensity: number, realDt: number): void {
    const m = this.mesh;
    m.position.copy(c);
    m.scale.setScalar(Math.max(0.1, r));
    m.visible = true;
    const u = this.u;
    u.uTime.value += realDt;
    u.uColA.value.setRGB(colA[0], colA[1], colA[2]);
    u.uColB.value.setRGB(colB[0], colB[1], colB[2]);
    u.uAxis.value.copy(axis);
    u.uBias.value = bias;
    u.uI.value = intensity;
  }

  hide(): void {
    this.mesh.visible = false;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.geometry.dispose();
    this.material.dispose();
  }
}
