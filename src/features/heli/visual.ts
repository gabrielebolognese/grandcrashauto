import * as THREE from 'three';
import { getAtlas } from '../../plane/models/atlas';
import { buildGlowGeometry, createGlowMaterial, createPlaneMaterials, type GlowSpec, type GlowUniforms, type PlaneMaterials } from '../../plane/models/material';
import { rgb } from '../../plane/models/builder';
import { SURF, heliModel, type HeliModel } from './models';
import type { HeliTypeId } from './types';

/**
 * P05 · one helicopter's look: the airframe mesh on the shared plane program (per-instance uniforms rotate the rotors,
 * turret, searchlight, camera ball and ramp in the vertex shader), a blur disc per rotor (one shared shader program,
 * per-heli uniforms), nav / strobe / beacon / landing glows (the planes' glow program). ≤ 5 draw calls, no lights.
 */

const DISC_VS = /* glsl */ `
varying vec2 vP;
void main() {
  vP = position.xz;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;
const DISC_FS = /* glsl */ `
uniform float uOpacity;
uniform float uAngle;
uniform float uR;
uniform float uBlades;
uniform vec3 uTip;
varying vec2 vP;
void main() {
  float r = length(vP) / uR;
  if (r > 1.0) discard;
  float a = atan(vP.y, vP.x);
  // blade sweeps: a soft streak per blade trailing behind it, the tips a faint painted ring
  float ph = fract((a - uAngle) * uBlades / 6.2831853);
  float streak = 0.45 + 0.55 * pow(1.0 - ph, 3.0);
  float edge = smoothstep(0.08, 0.2, r) * (1.0 - smoothstep(0.93, 1.0, r));
  float tip = smoothstep(0.86, 0.92, r) * (1.0 - smoothstep(0.97, 1.0, r));
  vec3 col = mix(vec3(0.11, 0.115, 0.13), uTip, tip * 0.8);
  gl_FragColor = vec4(col, uOpacity * edge * streak * (0.75 + 0.5 * tip));
}`;

let discTemplate: THREE.ShaderMaterial | null = null;
/** The shared disc program (warm it once; clones share the program). */
export function discMaterial(): THREE.ShaderMaterial {
  if (!discTemplate) {
    discTemplate = new THREE.ShaderMaterial({
      uniforms: { uOpacity: { value: 0 }, uAngle: { value: 0 }, uR: { value: 1 }, uBlades: { value: 4 }, uTip: { value: new THREE.Color(1, 1, 1) } },
      vertexShader: DISC_VS,
      fragmentShader: DISC_FS,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    discTemplate.name = 'heli-disc';
  }
  return discTemplate;
}

const discGeos = new Map<string, THREE.BufferGeometry>();
function discGeo(r: number, tail: boolean): THREE.BufferGeometry {
  const key = `${r.toFixed(2)}:${tail ? 1 : 0}`;
  let g = discGeos.get(key);
  if (!g) {
    g = new THREE.RingGeometry(r * 0.06, r, tail ? 24 : 48, 1);
    g.rotateX(-Math.PI / 2); // into the X-Z plane (normal +Y): the shader reads position.xz
    discGeos.set(key, g);
  }
  return g;
}

let decalMat: THREE.MeshStandardMaterial | null = null;
let decalGeo: THREE.BufferGeometry | null = null;
/** "SKYLINE NEWS 4" painted on both cabin sides under the windows (one shared canvas texture + 2 quads). */
export function newsDecal(): { geo: THREE.BufferGeometry; mat: THREE.MeshStandardMaterial } {
  if (!decalMat || !decalGeo) {
    const cv = document.createElement('canvas');
    cv.width = 512;
    cv.height = 64;
    const g = cv.getContext('2d')!;
    g.clearRect(0, 0, 512, 64);
    g.font = '900 44px system-ui, -apple-system, Segoe UI, Roboto, sans-serif';
    g.textBaseline = 'middle';
    g.fillStyle = '#16323f';
    g.fillText('SKYLINE', 10, 34);
    const w = g.measureText('SKYLINE ').width;
    g.fillStyle = '#2f9fb0';
    g.fillText('NEWS', 10 + w, 34);
    const w2 = g.measureText('NEWS ').width;
    g.fillStyle = '#ff3a32';
    g.beginPath();
    g.arc(10 + w + w2 + 22, 34, 18, 0, Math.PI * 2);
    g.fill();
    g.fillStyle = '#ffffff';
    g.font = '900 30px system-ui, sans-serif';
    g.fillText('4', 10 + w + w2 + 13, 35);
    const tex = new THREE.CanvasTexture(cv);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 4;
    decalMat = new THREE.MeshStandardMaterial({ map: tex, transparent: true, alphaTest: 0.35, roughness: 0.45, metalness: 0.05, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 });
    decalMat.name = 'heli-decal';
    // left side (+X) reads nose → tail, right side (−X) too (mirrored UVs)
    const z0 = 0.55;
    const z1 = -1.3;
    const y0 = -0.24;
    const y1 = -0.02;
    const xl = 0.792;
    const pos = [xl, y0, z0, xl, y0, z1, xl, y1, z1, xl, y1, z0, -xl, y0, z1, -xl, y0, z0, -xl, y1, z0, -xl, y1, z1];
    const nor = [1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, -1, 0, 0, -1, 0, 0, -1, 0, 0, -1, 0, 0];
    const uv = [0, 0, 1, 0, 1, 1, 0, 1, 0, 0, 1, 0, 1, 1, 0, 1];
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    geo.setIndex([0, 1, 2, 0, 2, 3, 4, 5, 6, 4, 6, 7]);
    geo.computeBoundingSphere();
    decalGeo = geo;
  }
  return { geo: decalGeo, mat: decalMat };
}

const glowGeos = new Map<HeliTypeId, THREE.BufferGeometry>();
function glowGeo(type: HeliTypeId): THREE.BufferGeometry {
  let g = glowGeos.get(type);
  if (g) return g;
  const L = (pos: THREE.Vector3, hex: number, kind: 0 | 1 | 2 | 3, size: number, phase: number, dir = new THREE.Vector3(0, 0, 1)): GlowSpec => ({
    pos, color: rgb(hex), kind, size, phase, dir, part: 'body',
  });
  const v = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z);
  const green = 0x3dff7a;
  const red = 0xff3a32;
  let list: GlowSpec[];
  if (type === 'mantis') {
    list = [
      L(v(2.56, -0.25, -0.35), green, 0, 0.16, 0, v(1, 0, 0.3)),
      L(v(-2.56, -0.25, -0.35), red, 0, 0.16, 0, v(-1, 0, 0.3)),
      L(v(0, 1.36, -0.7), red, 2, 0.22, 0.1),
      L(v(0, 2.25, -9.8), 0xffffff, 1, 0.2, 0.4, v(0, 0, -1)),
      L(v(0, -1.12, 3.1), 0xfff2d6, 3, 0.26, 0, v(0, -0.6, 1)),
    ];
  } else if (type === 'atlas') {
    list = [
      L(v(1.53, 0.95, 6.6), green, 0, 0.2, 0, v(1, 0, 0.3)),
      L(v(-1.53, 0.95, 6.6), red, 0, 0.2, 0, v(-1, 0, 0.3)),
      L(v(0, 2.5, 5.0), red, 2, 0.26, 0.1),
      L(v(0, -1.6, 0.2), red, 2, 0.26, 0.6, v(0, -1, 0)),
      L(v(0, 3.5, -7.7), 0xffffff, 1, 0.24, 0.3, v(0, 0, -1)),
      L(v(0.7, -1.5, 7.6), 0xfff2d6, 3, 0.3, 0, v(0, -0.5, 1)),
      L(v(-0.7, -1.5, 7.6), 0xfff2d6, 3, 0.3, 0, v(0, -0.5, 1)),
    ];
  } else {
    list = [
      L(v(0.96, 0.45, -5.35), green, 0, 0.13, 0, v(1, 0, 0.3)),
      L(v(-0.96, 0.45, -5.35), red, 0, 0.13, 0, v(-1, 0, 0.3)),
      L(v(0, 1.42, -1.2), red, 2, 0.18, 0.2),
      L(v(0, 1.52, -7.0), 0xffffff, 1, 0.16, 0.5, v(0, 0, -1)),
      L(v(0, -0.78, 2.3), 0xfff2d6, 3, 0.22, 0, v(0, -0.6, 1)),
    ];
  }
  g = buildGlowGeometry(list, new THREE.Vector3());
  glowGeos.set(type, g);
  return g;
}

const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _ax = new THREE.Vector3();
const X = new THREE.Vector3(1, 0, 0);
const Y = new THREE.Vector3(0, 1, 0);

export class HeliVisual {
  readonly root = new THREE.Group();
  readonly model: HeliModel;
  readonly mesh: THREE.Mesh;
  private readonly mats: PlaneMaterials;
  private readonly discs: THREE.Mesh[] = [];
  private readonly discMats: THREE.ShaderMaterial[] = [];
  private readonly tailDisc: THREE.Mesh | null = null;
  private readonly tailMat: THREE.ShaderMaterial | null = null;
  private readonly glow: THREE.Mesh;
  private readonly glowMat: THREE.ShaderMaterial;
  private readonly glowU: GlowUniforms;
  private time = 0;
  private shed = false;
  private disposed = false;

  constructor(readonly type: HeliTypeId) {
    const M = (this.model = heliModel(type));
    this.root.name = `heli:${type}`;
    this.root.userData.owner = 'heli';
    this.mats = createPlaneMaterials(getAtlas(), null);
    const U = this.mats.uniforms;
    const setSurf = (id: number, pivot: THREE.Vector3, axis: THREE.Vector3) => {
      U.uSurfA.value[id].set(axis.x, axis.y, axis.z, 0);
      U.uSurfP.value[id].set(pivot.x, pivot.y, pivot.z, 0);
    };
    for (const r of M.rotors) setSurf(r.surf, r.hub, r.axis);
    if (M.tail) setSurf(M.tail.surf, M.tail.hub, M.tail.axis);
    if (M.turret) {
      setSurf(SURF.turret, M.turret.pivot, Y);
      setSurf(SURF.gun, M.turret.pivot, Y);
    }
    if (M.light) setSurf(SURF.light, M.light, Y);
    if (M.camball) setSurf(SURF.camball, M.camball, Y);
    if (M.ramp) setSurf(SURF.ramp, M.ramp.hinge, X);
    const mesh = new THREE.Mesh(M.geo, this.mats.main);
    mesh.name = `heli-${type}`;
    mesh.customDepthMaterial = this.mats.depth;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    this.root.add(mesh);
    this.mesh = mesh;
    const tpl = discMaterial();
    for (const r of M.rotors) {
      const mat = tpl.clone();
      mat.uniforms.uR.value = r.r;
      mat.uniforms.uBlades.value = r.blades;
      (mat.uniforms.uTip.value as THREE.Color).setHex(type === 'mantis' ? 0xff7a6b : type === 'skyline' ? 0x5cc8d6 : 0xfff4e0);
      const d = new THREE.Mesh(discGeo(r.r, false), mat);
      d.name = 'heli-disc';
      d.position.copy(r.hub).y += 0.03;
      d.renderOrder = 4;
      d.visible = false;
      this.root.add(d);
      this.discs.push(d);
      this.discMats.push(mat);
    }
    if (M.tail) {
      const mat = tpl.clone();
      mat.uniforms.uR.value = M.tail.r;
      mat.uniforms.uBlades.value = M.tail.blades;
      const d = new THREE.Mesh(discGeo(M.tail.r, true), mat);
      d.name = 'heli-tail-disc';
      d.position.copy(M.tail.hub).x += 0.05;
      d.rotation.z = Math.PI / 2; // disc normal +X
      d.renderOrder = 4;
      d.visible = false;
      this.root.add(d);
      this.tailDisc = d;
      this.tailMat = mat;
    }
    if (type === 'skyline') {
      const d = newsDecal();
      const dm = new THREE.Mesh(d.geo, d.mat);
      dm.name = 'heli-decal';
      this.root.add(dm);
    }
    const g = createGlowMaterial();
    this.glowMat = g.mat;
    this.glowU = g.uniforms;
    this.glow = new THREE.Mesh(glowGeo(type), this.glowMat);
    this.glow.name = 'heli-lights';
    this.glow.renderOrder = 5;
    this.glow.frustumCulled = false;
    this.root.add(this.glow);
  }

  /** Materials to warm (first heli of the session). */
  warmItems(): THREE.Material[] {
    return [this.mats.main, this.discMats[0] ?? discMaterial(), this.glowMat];
  }

  /**
   * Rotor angles (rad) + blur 0..1 per rotor set; lights on/off. Called every frame.
   */
  update(dt: number, mainAngle: number, tailAngle: number, blur: number, tailBlur: number, lights: boolean): void {
    if (this.disposed) return;
    this.time += dt;
    const U = this.mats.uniforms;
    const A = U.uSurfA.value;
    const M = this.model;
    for (let i = 0; i < M.rotors.length; i++) {
      const r = M.rotors[i];
      const ang = mainAngle * r.dir;
      A[r.surf].w = ang;
      const dm = this.discMats[i];
      dm.uniforms.uAngle.value = ang;
      dm.uniforms.uOpacity.value = this.shed ? 0 : blur * 0.55;
      this.discs[i].visible = !this.shed && blur > 0.03;
    }
    if (M.tail) {
      A[M.tail.surf].w = tailAngle;
      if (this.tailMat && this.tailDisc) {
        this.tailMat.uniforms.uAngle.value = tailAngle;
        this.tailMat.uniforms.uOpacity.value = tailBlur * 0.5;
        this.tailDisc.visible = tailBlur > 0.03;
      }
    }
    U.uFlags.value.z = this.time;
    U.uFlags.value.w = this.shed || blur > 0.55 ? 1 : 0;
    this.glowU.uTime.value = this.time;
    const on = lights ? 1 : 0;
    this.glowU.uOn.value.set(on, on, on, on);
  }

  /** Chin turret (Mantis): yaw (rad, + = left) and pitch (rad, + = up). */
  setTurret(yaw: number, pitch: number): void {
    const A = this.mats.uniforms.uSurfA.value;
    A[SURF.turret].set(0, 1, 0, yaw);
    this.compose(SURF.gun, yaw, pitch);
  }

  /** Searchlight (Skyline): yaw + pitch (+ = up). */
  setLight(yaw: number, pitch: number): void {
    this.compose(SURF.light, yaw, pitch);
  }

  setCamBall(yaw: number, pitch: number): void {
    this.compose(SURF.camball, yaw, pitch);
  }

  /** Atlas ramp: 0 closed … 1 open on the ground. */
  setRamp(k: number): void {
    const r = this.model.ramp;
    if (r) this.mats.uniforms.uSurfA.value[SURF.ramp].set(1, 0, 0, r.open * k);
  }

  private compose(surf: number, yaw: number, pitch: number): void {
    _q.setFromAxisAngle(Y, yaw);
    _q2.setFromAxisAngle(X, -pitch);
    _q.multiply(_q2);
    if (_q.w < 0) _q.set(-_q.x, -_q.y, -_q.z, -_q.w);
    const ang = 2 * Math.acos(Math.min(1, _q.w));
    const s = Math.sqrt(Math.max(0, 1 - _q.w * _q.w));
    if (s < 1e-5) _ax.set(0, 1, 0);
    else _ax.set(_q.x / s, _q.y / s, _q.z / s);
    this.mats.uniforms.uSurfA.value[surf].set(_ax.x, _ax.y, _ax.z, ang);
  }

  /** Damage looks: blades shed (stubs), tail rotor gone, boom gone. */
  setLost(blades: boolean, tailRotor: boolean, boom: boolean): void {
    this.shed = blades;
    const d = this.mats.uniforms.uDmg.value;
    d.set(blades ? 1 : 0, tailRotor || boom ? 1 : 0, boom ? 1 : 0, 0);
    if (this.tailDisc && (tailRotor || boom)) this.tailDisc.visible = false;
  }

  /** Soot on a part 0..1. */
  setChar(part: number, k: number): void {
    const C = this.mats.uniforms.uCharV.value;
    const v = C[part >> 2];
    if (v) v.setComponent(part & 3, Math.max(0, Math.min(1, k)));
  }

  charOf(part: number): number {
    const v = this.mats.uniforms.uCharV.value[part >> 2];
    return v ? v.getComponent(part & 3) : 0;
  }

  /** Back to factory fresh (pooled / re-used). */
  restore(): void {
    this.setLost(false, false, false);
    for (const v of this.mats.uniforms.uCharV.value) v.set(0, 0, 0, 0);
    this.setRamp(0);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.root.removeFromParent();
    this.mats.dispose();
    for (const m of this.discMats) m.dispose();
    this.tailMat?.dispose();
    this.glowMat.dispose();
    // geometries are shared per type (models / disc / glow caches): never disposed here
  }
}
