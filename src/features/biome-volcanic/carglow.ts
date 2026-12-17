import * as THREE from 'three';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';

/**
 * B09-b · THE CAR GLOWS AS IT SINKS. While your car is in lava, every mesh of its body gets a twin (same geometry,
 * child of the mesh, so deformation and detached panels follow) drawn with ONE shared additive heat material: the
 * metal glows from the lava line up, a front of red → orange → white-hot climbing the body as it cooks
 * (`heat` 0..1), with flickering crack lines. Twins are removed when the car leaves the lava, explodes or respawns
 * (geometry is the car's: never disposed here). ≤ 40 twins, only while sinking.
 */

const VERT = /* glsl */ `
varying vec3 vW;
varying vec3 vL;
varying vec3 vN;
void main() {
  vec4 w = modelMatrix * vec4(position + normal * 0.012, 1.0);
  vW = w.xyz;
  vL = position;
  vN = normalize(mat3(modelMatrix) * normal);
  gl_Position = projectionMatrix * viewMatrix * w;
}
`;

const FRAG = /* glsl */ `
uniform float uHeat;
uniform float uLevel;
uniform float uTime;
varying vec3 vW;
varying vec3 vL;
varying vec3 vN;
void main() {
  float above = vW.y - uLevel;
  float front = mix(-0.3, 1.9, uHeat);
  float g = 1.0 - smoothstep(front - 1.1, front, above);
  float c1 = abs(sin(vL.x * 6.1 + vL.y * 3.7 + sin(vL.z * 5.3) * 2.0));
  float c2 = abs(sin(vL.z * 7.3 - vL.y * 4.1 + sin(vL.x * 4.7) * 2.0));
  float crack = smoothstep(0.86, 0.98, max(c1, c2));
  float t = clamp(g * (0.5 + 0.6 * crack) * (0.25 + uHeat), 0.0, 1.0);
  vec3 col = mix(vec3(0.4, 0.02, 0.0), vec3(1.0, 0.3, 0.03), smoothstep(0.15, 0.55, t));
  col = mix(col, vec3(1.0, 0.88, 0.6), smoothstep(0.72, 1.0, t));
  float flick = 0.82 + 0.18 * sin(uTime * 13.0 + vL.x * 4.0 + vL.z * 3.0);
  // rim light: edges facing away from the camera glow a little more (heat haloes)
  vec3 V = normalize(cameraPosition - vW);
  float rim = 1.0 - abs(dot(normalize(vN), V));
  gl_FragColor = vec4(col * t * (1.9 + 0.8 * rim) * flick, 1.0);
}
`;

const MAX_TWINS = 40;

export class CarGlow {
  private readonly mat: THREE.ShaderMaterial;
  private readonly twins: THREE.Mesh[] = [];
  private root: THREE.Object3D | null = null;
  heat = 0;

  constructor(private readonly ctx: GameContext) {
    this.mat = new THREE.ShaderMaterial({
      name: 'volcanoes.carGlow',
      vertexShader: VERT,
      fragmentShader: FRAG,
      uniforms: { uHeat: { value: 0 }, uLevel: { value: 0 }, uTime: { value: 0 } },
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      fog: false,
    });
    warmMaterials(ctx, [{ material: this.mat }]);
  }

  get attached(): number {
    return this.twins.length;
  }

  /** inLava: the car is in it now; heat 0..1 (cook progress); level = the lava surface (LOCAL y). */
  update(dt: number, inLava: boolean, heat: number, level: number): void {
    const v = this.ctx.vehicle;
    const root = v?.visual?.root ?? null;
    const alive = !!(v?.active && root && !v.state.exploded);
    // follow the cook (fast up, slow cool-down out of the lava)
    const target = inLava && alive ? heat : 0;
    this.heat += (target - this.heat) * Math.min(1, dt * (target > this.heat ? 4 : 0.6));
    if (!alive || (this.heat < 0.02 && !inLava) || (this.root && this.root !== root)) {
      this.detach();
      if (!alive) this.heat = 0;
      return;
    }
    if (inLava && !this.root && root) this.attach(root);
    if (!this.root) return;
    const u = this.mat.uniforms;
    u.uHeat.value = this.heat;
    if (inLava) u.uLevel.value = level;
    u.uTime.value += dt;
  }

  private attach(root: THREE.Object3D): void {
    this.root = root;
    const list: THREE.Mesh[] = [];
    root.traverse((o) => {
      const m = o as THREE.Mesh;
      if (list.length >= MAX_TWINS || !m.isMesh || (m as unknown as THREE.InstancedMesh).isInstancedMesh || (m as unknown as THREE.SkinnedMesh).isSkinnedMesh) return;
      if (!m.visible || m.userData.volcanoTwin) return;
      const g = m.geometry;
      if (!g?.getAttribute('position') || !g.getAttribute('normal')) return;
      if (g.morphAttributes && Object.keys(g.morphAttributes).length) return;
      list.push(m);
    });
    for (const m of list) {
      const t = new THREE.Mesh(m.geometry, this.mat);
      t.name = 'volcanoes.carGlow';
      t.userData.volcanoTwin = true;
      t.userData.owner = 'volcanoes';
      t.frustumCulled = false;
      t.castShadow = false;
      t.receiveShadow = false;
      t.renderOrder = 2;
      m.add(t);
      this.twins.push(t);
    }
  }

  detach(): void {
    for (const t of this.twins) t.removeFromParent();
    this.twins.length = 0;
    this.root = null;
  }

  dispose(): void {
    this.detach();
    this.mat.dispose();
  }
}
