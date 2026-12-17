import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { sharedMaterial } from '../../core/materials';
import { warmMaterials } from '../../core/warm';

/**
 * V07 · The meshes the absurd toys wear while driven: rocket / turbojet flames (additive cones with shock diamonds),
 * the white vapour cone of the sonic boom, the brake chute (striped canopy + shroud lines, one merged mesh). ONE
 * top-level group posed on the driven vehicle's root every frame (the floating origin moves it, the pose overwrites
 * it anyway); 5 draw calls at most, all hidden while nothing absurd is driven. Materials warmed at init.
 */

const FLAME_VS = /* glsl */ `
varying vec2 vUv;
varying vec3 vN;
varying vec3 vV;
void main() {
  vUv = uv;
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  vN = normalize(normalMatrix * normal);
  vV = normalize(-mv.xyz);
  gl_Position = projectionMatrix * mv;
}`;

const FLAME_FS = /* glsl */ `
uniform float uTime;
uniform float uPower;
uniform float uDiamonds;
uniform vec3 uCore;
uniform vec3 uEdge;
varying vec2 vUv;
varying vec3 vN;
varying vec3 vV;
void main() {
  float a = vUv.y;
  float fres = abs(dot(normalize(vN), normalize(vV)));
  float flick = 0.78 + 0.22 * sin(uTime * 61.0 + a * 23.0) * sin(uTime * 37.0 + vUv.x * 31.4);
  float body = pow(max(0.0, 1.0 - a), 1.5) * flick;
  float dia = uDiamonds * smoothstep(0.72, 1.0, 0.5 + 0.5 * sin(a * 40.0 - uTime * 3.0)) * pow(max(0.0, 1.0 - a), 1.2);
  vec3 col = mix(uEdge, uCore, clamp(pow(max(0.0, 1.0 - a), 4.0) + dia, 0.0, 1.0));
  float alpha = clamp((body * (0.3 + 0.7 * fres) + dia) * uPower, 0.0, 1.0);
  gl_FragColor = vec4(col * (1.0 + dia * 1.5), alpha);
}`;

const VAPOUR_FS = /* glsl */ `
uniform float uTime;
uniform float uAlpha;
varying vec2 vUv;
varying vec3 vN;
varying vec3 vV;
void main() {
  float fres = 1.0 - abs(dot(normalize(vN), normalize(vV)));
  float a = vUv.y; // 0 = wide end (behind), 1 = tip
  float streak = 0.65 + 0.35 * sin(vUv.x * 113.0 + uTime * 9.0) * sin(vUv.x * 41.0 - uTime * 5.0);
  float band = smoothstep(0.0, 0.25, a) * smoothstep(1.0, 0.55, a);
  float alpha = uAlpha * band * (0.18 + 0.82 * pow(fres, 1.6)) * streak;
  gl_FragColor = vec4(vec3(0.97, 0.98, 1.0), clamp(alpha, 0.0, 0.85));
}`;

/** Cone with its WIDE base at z = 0 and its tip at z = −1 (unit radius / length). uv.y: 0 at the base, 1 at the tip. */
function coneBackward(seg: number): THREE.BufferGeometry {
  const g = new THREE.ConeGeometry(1, 1, seg, 4, true);
  g.rotateX(-Math.PI / 2); // tip (+Y) → −Z
  g.translate(0, 0, -0.5);
  return g;
}

/** Brake chute: striped hemisphere canopy (opening toward +Z, at z = −L) + 10 shroud lines to the origin. */
function chuteGeometry(): THREE.BufferGeometry {
  const L = 7;
  const R = 1.7;
  const cap = new THREE.SphereGeometry(R, 20, 8, 0, Math.PI * 2, 0, Math.PI / 2).toNonIndexed();
  cap.rotateX(-Math.PI / 2); // dome (+Y) → −Z
  cap.scale(1, 1, 0.75);
  cap.translate(0, 0, -L);
  const pos = cap.getAttribute('position') as THREE.BufferAttribute;
  const col: number[] = [];
  const cA = new THREE.Color(0xff7a3d);
  const cB = new THREE.Color(0xfff4e0);
  for (let t = 0; t < pos.count; t += 3) {
    const cx = (pos.getX(t) + pos.getX(t + 1) + pos.getX(t + 2)) / 3;
    const cy = (pos.getY(t) + pos.getY(t + 1) + pos.getY(t + 2)) / 3;
    const gore = Math.floor(((Math.atan2(cy, cx) + Math.PI) / (Math.PI * 2)) * 10) % 2;
    const c = gore ? cA : cB;
    for (let k = 0; k < 3; k++) col.push(c.r, c.g, c.b);
  }
  cap.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  // shroud lines: thin quads (2 tris, both faces) from the rim to the canister
  const lp: number[] = [];
  const ln: number[] = [];
  const lc: number[] = [];
  const w = 0.025;
  for (let i = 0; i < 10; i++) {
    const a = (i / 10) * Math.PI * 2;
    const rx = Math.cos(a) * R, ry = Math.sin(a) * R, rz = -L;
    const px = -Math.sin(a) * w, py = Math.cos(a) * w;
    const quad = [rx - px, ry - py, rz, rx + px, ry + py, rz, px, py, 0, rx - px, ry - py, rz, px, py, 0, -px, -py, 0];
    for (let k = 0; k < 18; k += 3) {
      lp.push(quad[k], quad[k + 1], quad[k + 2]);
      ln.push(Math.cos(a), Math.sin(a), 0);
      lc.push(0.9, 0.88, 0.82);
    }
  }
  const lines = new THREE.BufferGeometry();
  lines.setAttribute('position', new THREE.Float32BufferAttribute(lp, 3));
  lines.setAttribute('normal', new THREE.Float32BufferAttribute(ln, 3));
  lines.setAttribute('color', new THREE.Float32BufferAttribute(lc, 3));
  // merge
  const a = cap.getAttribute('position') as THREE.BufferAttribute;
  const an = cap.getAttribute('normal') as THREE.BufferAttribute;
  const out = new THREE.BufferGeometry();
  const P = new Float32Array(a.count * 3 + lp.length);
  const N = new Float32Array(a.count * 3 + ln.length);
  const C = new Float32Array(a.count * 3 + lc.length);
  P.set(a.array as Float32Array, 0);
  N.set(an.array as Float32Array, 0);
  C.set(col, 0);
  P.set(lp, a.count * 3);
  N.set(ln, a.count * 3);
  C.set(lc, a.count * 3);
  out.setAttribute('position', new THREE.BufferAttribute(P, 3));
  out.setAttribute('normal', new THREE.BufferAttribute(N, 3));
  out.setAttribute('color', new THREE.BufferAttribute(C, 3));
  out.computeBoundingSphere();
  cap.dispose();
  lines.dispose();
  return out;
}

export class AbsurdFx {
  readonly group = new THREE.Group();
  readonly flames: THREE.Mesh[] = [];
  readonly vapour: THREE.Mesh;
  readonly chute: THREE.Mesh;
  private readonly flameMat: THREE.ShaderMaterial;
  private readonly vapourMat: THREE.ShaderMaterial;
  private readonly chuteMat: THREE.MeshStandardMaterial;
  private readonly coneGeo: THREE.BufferGeometry;
  private readonly vapourGeo: THREE.BufferGeometry;
  private readonly chuteGeo: THREE.BufferGeometry;
  private time = 0;
  /** Who posed the group this frame (hidden when nobody did). */
  private posed = false;

  constructor(private ctx: GameContext) {
    this.group.name = 'absurd.fx';
    this.group.userData.owner = 'absurd';
    this.group.visible = false;
    this.coneGeo = coneBackward(14);
    this.vapourGeo = coneBackward(28);
    this.chuteGeo = chuteGeometry();
    this.flameMat = new THREE.ShaderMaterial({
      uniforms: {
        uTime: { value: 0 }, uPower: { value: 0 }, uDiamonds: { value: 1 },
        uCore: { value: new THREE.Color(0xfff6e8) }, uEdge: { value: new THREE.Color(0xff6a1a) },
      },
      vertexShader: FLAME_VS, fragmentShader: FLAME_FS,
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide,
    });
    this.vapourMat = new THREE.ShaderMaterial({
      uniforms: { uTime: { value: 0 }, uAlpha: { value: 0 } },
      vertexShader: FLAME_VS, fragmentShader: VAPOUR_FS,
      transparent: true, depthWrite: false, side: THREE.DoubleSide,
    });
    this.chuteMat = sharedMaterial('absurd.chute', () => new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.85, side: THREE.DoubleSide })) as THREE.MeshStandardMaterial;
    for (let i = 0; i < 3; i++) {
      const m = new THREE.Mesh(this.coneGeo, this.flameMat);
      m.visible = false;
      m.frustumCulled = false;
      m.renderOrder = 3;
      this.flames.push(m);
      this.group.add(m);
    }
    this.vapour = new THREE.Mesh(this.vapourGeo, this.vapourMat);
    this.vapour.visible = false;
    this.vapour.frustumCulled = false;
    this.vapour.renderOrder = 4;
    this.group.add(this.vapour);
    this.chute = new THREE.Mesh(this.chuteGeo, this.chuteMat);
    this.chute.visible = false;
    this.chute.castShadow = false;
    this.group.add(this.chute);
  }

  init(): void {
    this.ctx.engine.scene.add(this.group);
    warmMaterials(this.ctx, [{ material: this.flameMat }, { material: this.vapourMat }, { material: this.chuteMat }]);
  }

  /** A hook already posed the group this frame. */
  get posedNow(): boolean {
    return this.posed;
  }

  /** Pose the group on a vehicle root (call from a hook's update, after the vehicle moved). */
  pose(root: THREE.Object3D, scale: number): void {
    this.group.position.copy(root.position);
    this.group.quaternion.copy(root.quaternion);
    this.group.scale.setScalar(scale);
    this.posed = true;
  }

  /** A flame at a model-space nozzle (exit plane, pointing −Z): radius, length, power 0..1. */
  flame(i: number, at: THREE.Vector3, radius: number, length: number, power: number): void {
    const m = this.flames[i];
    if (!m) return;
    m.visible = power > 0.01;
    if (!m.visible) return;
    m.position.copy(at);
    const r = radius * (0.85 + 0.15 * power);
    m.scale.set(r, r, length * (0.35 + 0.65 * power) * (0.92 + 0.08 * Math.sin(this.time * 47 + i)));
  }

  setFlamePower(power: number, diamonds: number, core = 0xfff6e8, edge = 0xff6a1a): void {
    const u = this.flameMat.uniforms;
    u.uPower.value = power;
    u.uDiamonds.value = diamonds;
    (u.uCore.value as THREE.Color).setHex(core);
    (u.uEdge.value as THREE.Color).setHex(edge);
  }

  /** The vapour cone: tip at model z, radius / length, alpha 0..1. */
  vapourCone(tipZ: number, y: number, radius: number, length: number, alpha: number): void {
    this.vapour.visible = alpha > 0.01;
    this.vapourMat.uniforms.uAlpha.value = alpha;
    if (!this.vapour.visible) return;
    // the cone's wide base is at its origin: flip it so the tip leads (tip at tipZ, base `length` behind)
    this.vapour.position.set(0, y, tipZ - length);
    this.vapour.rotation.set(0, Math.PI, 0);
    this.vapour.scale.set(radius, radius, length);
  }

  /** The chute at a model-space anchor: open 0..1 (inflation), wobble angles. */
  chuteAt(at: THREE.Vector3 | null, open: number, wobX: number, wobY: number): void {
    this.chute.visible = !!at && open > 0.01;
    if (!at || !this.chute.visible) return;
    this.chute.position.copy(at);
    this.chute.rotation.set(wobX, wobY, 0);
    const r = 0.15 + 0.85 * open;
    this.chute.scale.set(r, r, 0.4 + 0.6 * Math.min(1, open * 1.3));
  }

  hideAll(): void {
    for (const f of this.flames) f.visible = false;
    this.vapour.visible = false;
    this.chute.visible = false;
  }

  /** Per frame (feature update): advance time, hide the group when no hook posed it. */
  frame(realDt: number): void {
    this.time += realDt;
    this.flameMat.uniforms.uTime.value = this.time;
    this.vapourMat.uniforms.uTime.value = this.time;
    this.group.visible = this.posed;
    if (!this.posed) this.hideAll();
    this.posed = false;
  }

  dispose(): void {
    this.group.removeFromParent();
    this.coneGeo.dispose();
    this.vapourGeo.dispose();
    this.chuteGeo.dispose();
    this.flameMat.dispose();
    this.vapourMat.dispose();
  }
}
