import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { warmMaterials } from '../../core/warm';
import { DF } from './config';

/**
 * T4-N09 · the frost front: ONE open cylinder band (radius = the front, 200 m tall) with a haze + diamond-dust
 * shader: white-blue fog thick at the bottom, thinning to the top, tumbling sparkles, a bright frost line where it
 * meets the ground. Drawn from both sides; noise in ABSOLUTE coordinates (uOrigin) so it never swims on a shift.
 */

const VERT = /* glsl */ `
varying vec2 vUv;
varying vec3 vW;
uniform vec3 uOrigin;
void main() {
  vUv = uv;
  vec4 w = modelMatrix * vec4(position, 1.0);
  vW = w.xyz + uOrigin;
  gl_Position = projectionMatrix * viewMatrix * w;
}
`;

const FRAG = /* glsl */ `
uniform float uTime;
uniform float uAlpha;
uniform vec3 uSunColor;
uniform float uNight;
varying vec2 vUv;
varying vec3 vW;
float h21(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float vn(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(h21(i), h21(i + vec2(1, 0)), f.x), mix(h21(i + vec2(0, 1)), h21(i + vec2(1, 1)), f.x), f.y);
}
void main() {
  float y = vUv.y;
  float along = (vW.x + vW.z) * 0.012;
  float n = vn(vec2(along * 3.0 + uTime * 0.05, y * 4.0 - uTime * 0.12)) * 0.6 + vn(vec2(along * 9.0 - uTime * 0.2, y * 11.0)) * 0.4;
  float a = (1.0 - smoothstep(0.05, 1.0, y)) * (0.45 + 0.75 * n);
  a *= smoothstep(0.0, 0.015, y + 0.004);
  // diamond dust: tumbling sparkles
  vec2 g = vec2(along * 40.0, y * 60.0 - uTime * 1.6);
  vec2 cell = floor(g);
  float r = h21(cell);
  float spark = step(0.985, r) * (0.5 + 0.5 * sin(uTime * 9.0 + r * 60.0)) * smoothstep(0.35, 0.0, length(fract(g) - 0.5));
  // the frost line at the foot
  float foot = 1.0 - smoothstep(0.0, 0.05, y);
  vec3 col = mix(vec3(0.82, 0.9, 0.98), vec3(0.95, 0.98, 1.0), n);
  col *= (0.55 + 0.45 * (1.0 - uNight)) * (0.6 + 0.4 * length(uSunColor));
  col += vec3(1.4, 1.6, 1.8) * spark + vec3(0.6, 0.85, 1.0) * foot * 0.6;
  gl_FragColor = vec4(col, clamp(a * uAlpha + spark * uAlpha + foot * 0.4 * uAlpha, 0.0, 1.0));
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

export class Front {
  readonly mesh: THREE.Mesh;
  private mat: THREE.ShaderMaterial;
  private geo: THREE.CylinderGeometry;

  constructor(private ctx: GameContext) {
    this.geo = new THREE.CylinderGeometry(1, 1, 1, 160, 1, true);
    this.geo.translate(0, 0.5, 0);
    this.mat = new THREE.ShaderMaterial({
      name: 'deepfreeze.front',
      uniforms: {
        uTime: GLOBAL_UNIFORMS.uTime,
        uNight: GLOBAL_UNIFORMS.uNight,
        uSunColor: GLOBAL_UNIFORMS.uSunColor,
        uOrigin: GLOBAL_UNIFORMS.uOrigin,
        uAlpha: { value: 0 },
      },
      vertexShader: VERT,
      fragmentShader: FRAG,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    this.mesh = new THREE.Mesh(this.geo, this.mat);
    this.mesh.name = 'deepfreeze.front';
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 4;
    this.mesh.visible = false;
    this.mesh.userData.owner = 'deepfreeze';
    this.mesh.userData.noOriginShift = true; // placed from ABSOLUTE data every frame
  }

  init(): void {
    this.ctx.engine.scene.add(this.mesh);
    warmMaterials(this.ctx, [{ material: this.mat }]);
  }

  /** Place the band: LOCAL centre x/z, base y, radius, alpha (0 = hidden). */
  set(x: number, y: number, z: number, r: number, alpha: number): void {
    const on = alpha > 0.004 && r > 1;
    this.mesh.visible = on;
    if (!on) return;
    this.mesh.position.set(x, y - 30, z);
    this.mesh.scale.set(r, DF.wallH + 30, r);
    this.mat.uniforms.uAlpha.value = alpha * DF.wallAlpha;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.geo.dispose();
    this.mat.dispose();
  }
}
