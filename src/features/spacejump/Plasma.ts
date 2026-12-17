import * as THREE from 'three';

/**
 * Y07 · re-entry plasma: ONE additive sheath (a stretched sphere around the faller / jet, fresnel rim + a white-hot
 * leading edge, flickering) + ONE streak mesh (40 view-facing ribbons running back along the wake, GPU-animated).
 * The group follows the player (LOCAL, set every frame) with local +Z = the direction of travel. Heat 0..1.
 */
const STREAKS = 40;

const SHELL_VERT = /* glsl */ `
varying vec3 vN;
varying vec3 vV;
varying float vZ;
void main() {
  vZ = position.z;
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  vN = normalize(normalMatrix * normal);
  vV = normalize(-mv.xyz);
  gl_Position = projectionMatrix * mv;
}
`;

const SHELL_FRAG = /* glsl */ `
uniform float uHeat;
uniform float uTime;
varying vec3 vN;
varying vec3 vV;
varying float vZ;
void main() {
  float fres = pow(1.0 - abs(dot(normalize(vN), normalize(vV))), 2.2);
  float lead = smoothstep(0.1, 1.0, vZ);
  float tail = smoothstep(-1.0, -0.1, vZ);
  float flick = 0.82 + 0.18 * sin(uTime * 37.0 + vZ * 9.0) * sin(uTime * 23.0 - vZ * 5.0);
  vec3 hot = mix(vec3(1.0, 0.36, 0.12), vec3(1.0, 0.78, 0.95), uHeat);
  vec3 col = hot * (fres * 1.1 * tail + lead * lead * 2.2) * flick;
  gl_FragColor = vec4(col * uHeat, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

const STREAK_VERT = /* glsl */ `
attribute vec3 aSeed;
attribute vec2 aCorner;
uniform float uTime;
uniform float uR;
varying float vA;
varying float vAlong;
void main() {
  float t = fract(uTime * (1.4 + aSeed.y * 1.6) + aSeed.z);
  float ang = aSeed.x * 6.2832;
  float rr = uR * (0.55 + 0.45 * aSeed.y);
  vec3 head = vec3(cos(ang) * rr, sin(ang) * rr, uR * 0.7 - t * uR * 5.0);
  vec3 tl = head - vec3(cos(ang) * t * uR * 0.6, sin(ang) * t * uR * 0.6, uR * (2.5 + 3.5 * aSeed.z));
  vec4 p0 = modelViewMatrix * vec4(head, 1.0);
  vec4 p1 = modelViewMatrix * vec4(tl, 1.0);
  vec2 d = p1.xy - p0.xy;
  float dl = length(d);
  vec2 side = dl > 1e-4 ? vec2(-d.y, d.x) / dl : vec2(1.0, 0.0);
  vec4 p = aCorner.y < 0.5 ? p0 : p1;
  p.xy += side * (aCorner.x - 0.5) * uR * 0.09 * (1.0 - 0.7 * aCorner.y);
  vA = (1.0 - t) * smoothstep(0.0, 0.12, t);
  vAlong = aCorner.y;
  gl_Position = projectionMatrix * p;
}
`;

const STREAK_FRAG = /* glsl */ `
uniform float uHeat;
varying float vA;
varying float vAlong;
void main() {
  vec3 hot = mix(vec3(1.0, 0.45, 0.15), vec3(1.0, 0.85, 1.0), uHeat * (1.0 - vAlong));
  gl_FragColor = vec4(hot * vA * (1.0 - vAlong) * uHeat * 1.6, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

const _q = new THREE.Quaternion();
const _f = new THREE.Vector3();
const FWD = new THREE.Vector3(0, 0, 1);

export class Plasma {
  readonly group = new THREE.Group();
  private shellGeo: THREE.SphereGeometry;
  private shellMat: THREE.ShaderMaterial;
  private streakGeo: THREE.BufferGeometry;
  private streakMat: THREE.ShaderMaterial;
  private shell: THREE.Mesh;
  private streaks: THREE.Mesh;
  heat = 0;

  constructor(private uTime: { value: number }) {
    this.shellGeo = new THREE.SphereGeometry(1, 24, 16);
    this.shellMat = new THREE.ShaderMaterial({
      name: 'spacejump.plasma',
      uniforms: { uHeat: { value: 0 }, uTime },
      vertexShader: SHELL_VERT,
      fragmentShader: SHELL_FRAG,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
      fog: false,
    });
    this.shell = new THREE.Mesh(this.shellGeo, this.shellMat);
    this.shell.frustumCulled = false;
    this.shell.renderOrder = 20;
    const seed = new Float32Array(STREAKS * 4 * 3);
    const corner = new Float32Array(STREAKS * 4 * 2);
    const idx: number[] = [];
    for (let i = 0; i < STREAKS; i++) {
      const s = [Math.random(), Math.random(), Math.random()];
      for (let c = 0; c < 4; c++) {
        seed.set(s, (i * 4 + c) * 3);
        corner.set([c & 1, c >> 1], (i * 4 + c) * 2);
      }
      const b = i * 4;
      idx.push(b, b + 1, b + 2, b + 1, b + 3, b + 2);
    }
    this.streakGeo = new THREE.BufferGeometry();
    this.streakGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(STREAKS * 4 * 3), 3));
    this.streakGeo.setAttribute('aSeed', new THREE.BufferAttribute(seed, 3));
    this.streakGeo.setAttribute('aCorner', new THREE.BufferAttribute(corner, 2));
    this.streakGeo.setIndex(idx);
    this.streakMat = new THREE.ShaderMaterial({
      name: 'spacejump.streaks',
      uniforms: { uHeat: this.shellMat.uniforms.uHeat, uTime, uR: { value: 1 } },
      vertexShader: STREAK_VERT,
      fragmentShader: STREAK_FRAG,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
      fog: false,
    });
    this.streaks = new THREE.Mesh(this.streakGeo, this.streakMat);
    this.streaks.frustumCulled = false;
    this.streaks.renderOrder = 21;
    this.group.add(this.shell, this.streaks);
    this.group.name = 'spacejump.plasma';
    this.group.visible = false;
    this.group.userData.noOriginShift = true;
    this.group.userData.owner = 'spacejump';
  }

  get materials(): THREE.Material[] {
    return [this.shellMat, this.streakMat];
  }

  get geometries(): THREE.BufferGeometry[] {
    return [this.shellGeo, this.streakGeo];
  }

  /** heat 0..1 at LOCAL pos moving with vel; r = body radius (m); streaks off on low quality. */
  frame(heat: number, pos: THREE.Vector3, vel: THREE.Vector3, r: number, streaks: boolean): void {
    this.heat = heat;
    const on = heat > 0.01;
    this.group.visible = on;
    if (!on) return;
    this.shellMat.uniforms.uHeat.value = Math.min(1, heat);
    this.streakMat.uniforms.uR.value = r;
    this.streaks.visible = streaks;
    _f.copy(vel);
    const l = _f.length();
    if (l > 1e-3) this.group.quaternion.copy(_q.setFromUnitVectors(FWD, _f.multiplyScalar(1 / l)));
    this.group.position.copy(pos);
    // the sheath: a bow ahead of the body, stretched into the wake
    this.shell.scale.set(r, r, r * (1.8 + 1.2 * heat));
    this.shell.position.set(0, 0, -r * (0.55 + 0.6 * heat));
  }

  dispose(): void {
    this.group.removeFromParent();
    this.shellGeo.dispose();
    this.shellMat.dispose();
    this.streakGeo.dispose();
    this.streakMat.dispose();
  }
}
