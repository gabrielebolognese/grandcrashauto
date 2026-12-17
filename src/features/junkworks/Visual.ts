import * as THREE from 'three';
import type { CarBuild } from '../../vehicle/CarBuild';
import type { CarDimensions, CarVisual, WheelVisual } from '../../game/contracts';
import { libMaterial } from '../../core/materials';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { JGeo } from './geo';
import { setUpdateRange } from '../../core/nogc';
import { JUNK } from './config';
import { CH_BODY, CH_GLASS, CH_GLOW, channelGeometry, type Channel } from './geo';
import { partMesh, unitWheelMesh, type PartDef } from './parts';
import type { JunkLayout } from './Build';

/**
 * T6-N15 · What a Junkworks machine looks like: every non-wheel part merged per material into ONE mesh each (body
 * vc.flat, glass, glow), each part a vertex range (a torn-off part's range collapses to a point: no re-merge), wheels
 * drawn by one InstancedMesh per wheel style from the pivot / spin proxies PlayerVehicle moves. ≤ 3 + styles draws.
 */

const MATS: Record<Channel, () => THREE.Material> = {
  0: () => libMaterial('vc.flat'),
  1: () => libMaterial('glass'),
  2: () => libMaterial('emissive.neon'),
};

export function junkMaterial(ch: Channel): THREE.Material {
  return MATS[ch]();
}

const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _s = new THREE.Matrix4();
const _n = new THREE.Matrix3();
const _v = new THREE.Vector3();
const _one = new THREE.Vector3(1, 1, 1);
const ZERO_M = new THREE.Matrix4().makeScale(0, 0, 0);

interface WheelGroup {
  mesh: THREE.InstancedMesh;
  /** wheel indices drawn by this group, in instance order */
  wheels: number[];
  radius: number[];
}

// ── thruster flames: one additive instanced cone per build (base at the nozzle, tip toward local −Z) ──
let flameGeo: THREE.BufferGeometry | null = null;
let flameMat: THREE.ShaderMaterial | null = null;
export function flameAssets(): { geo: THREE.BufferGeometry; mat: THREE.ShaderMaterial } {
  if (!flameGeo) {
    flameGeo = new THREE.ConeGeometry(1, 1, 12, 1, true).rotateX(-Math.PI / 2).translate(0, 0, -0.5);
  }
  if (!flameMat) {
    flameMat = new THREE.ShaderMaterial({
      uniforms: { uTime: GLOBAL_UNIFORMS.uTime },
      vertexShader: /* glsl */ `
        varying float vT;
        varying float vSeed;
        void main() {
          vT = clamp(-position.z, 0.0, 1.0);
          vec4 p = vec4(position, 1.0);
          #ifdef USE_INSTANCING
            p = instanceMatrix * p;
            vSeed = instanceMatrix[3].x * 3.1 + instanceMatrix[3].z * 1.7;
          #else
            vSeed = 0.0;
          #endif
          gl_Position = projectionMatrix * modelViewMatrix * p;
        }`,
      fragmentShader: /* glsl */ `
        uniform float uTime;
        varying float vT;
        varying float vSeed;
        void main() {
          float fl = 0.75 + 0.25 * sin(uTime * 53.0 + vSeed + vT * 19.0) * sin(uTime * 31.0 + vT * 7.0);
          float body = pow(1.0 - vT, 1.4) * fl;
          float dia = smoothstep(0.75, 1.0, 0.5 + 0.5 * sin(vT * 34.0 - uTime * 6.0)) * (1.0 - vT);
          vec3 core = vec3(1.0, 0.97, 0.85);
          vec3 edge = vec3(1.0, 0.42, 0.1);
          vec3 col = mix(edge, core, clamp(pow(1.0 - vT, 5.0) + dia * 0.6, 0.0, 1.0));
          gl_FragColor = vec4(col * (1.2 + dia), clamp(body + dia * 0.5, 0.0, 1.0));
        }`,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      toneMapped: false,
    });
  }
  return { geo: flameGeo, mat: flameMat };
}

let chuteGeo: THREE.BufferGeometry | null = null;
function chuteGeometry(): THREE.BufferGeometry {
  if (!chuteGeo) {
    const g = new JGeo(3);
    g.jitter = 0;
    // canopy (gores in two colours) opening toward +Z, shroud lines to the pack at the origin
    for (let k = 0; k < 12; k++) {
      const a = (k / 12) * Math.PI * 2;
      g.box(Math.cos(a) * 1.9, Math.sin(a) * 1.9, -7, 0.55, 0.06, 0.9, k & 1 ? 0xff7a6b : 0xfff4e0, 0, 0, 0, a + Math.PI / 2);
    }
    g.ball(0, 0, -7.6, 1.4, 0xff7a6b, 0, 1);
    for (let k = 0; k < 6; k++) {
      const a = (k / 6) * Math.PI * 2;
      g.beam(0, 0, 0, Math.cos(a) * 2.3, Math.sin(a) * 2.3, -6.3, 0.03, 0xeeeeee);
    }
    chuteGeo = channelGeometry(g.finish(), CH_BODY)!;
  }
  return chuteGeo;
}

const geoCache = new Map<string, THREE.BufferGeometry | null>();
/** Shared geometry of one channel of a part's look (detached parts, ghosts). Never disposed (tiny, reused). */
export function partGeometry(def: PartDef, ch: Channel): THREE.BufferGeometry | null {
  const key = `${def.id}|${ch}`;
  if (!geoCache.has(key)) geoCache.set(key, channelGeometry(partMesh(def, JUNK.cell), ch));
  return geoCache.get(key) ?? null;
}

/** A standalone object of one part (its own small meshes on the library materials). */
export function partObject(def: PartDef): THREE.Group {
  const g = new THREE.Group();
  for (const ch of [CH_BODY, CH_GLASS, CH_GLOW] as Channel[]) {
    const geo = partGeometry(def, ch);
    if (!geo) continue;
    const m = new THREE.Mesh(geo, junkMaterial(ch));
    m.castShadow = ch === CH_BODY;
    g.add(m);
  }
  g.name = `junk.${def.id}`;
  return g;
}

export class JunkVisual implements CarVisual {
  readonly root = new THREE.Group();
  readonly dims: CarDimensions;
  readonly wheels: WheelVisual[] = [];
  readonly parts: Record<string, THREE.Object3D> = {};
  readonly exhaustPoints: THREE.Vector3[] = [];
  private meshes: (THREE.Mesh | null)[] = [null, null, null];
  private orig: (Float32Array | null)[] = [null, null, null];
  /** per part: [start, count] per channel (vertex units) */
  private ranges: Int32Array;
  private hidden: Uint8Array;
  private groups: WheelGroup[] = [];
  private wheelHidden: Uint8Array;
  /** Saws and propellers: their own objects (they spin). */
  readonly spinners: { part: number; obj: THREE.Object3D; axis: 0 | 2; speed: number; angle: number }[] = [];
  /** Jets and rockets: nozzle pose (root space), radius, flame length, power 0..1 (set by the machine). */
  readonly thrusters: { part: number; pos: THREE.Vector3; quat: THREE.Quaternion; r: number; len: number; power: number }[] = [];
  private flames: THREE.InstancedMesh | null = null;
  /** The drag chute canopy (null = no chute part). open 0..1 written by the machine. */
  chute: THREE.Mesh | null = null;
  chuteOpen = 0;
  private chutePart = -1;

  constructor(readonly L: JunkLayout) {
    const n = L.parts.length;
    this.ranges = new Int32Array(n * 6);
    this.hidden = new Uint8Array(n);
    this.wheelHidden = new Uint8Array(L.wheels.length);
    this.root.name = 'junkworks.machine';
    this.buildMerged();
    this.buildWheels();
    this.buildExtras();
    const half = new THREE.Vector3().subVectors(L.max, L.min).multiplyScalar(0.5);
    const centre = new THREE.Vector3().addVectors(L.max, L.min).multiplyScalar(0.5);
    const colliders: { half: THREE.Vector3; offset: THREE.Vector3 }[] = [];
    for (const lp of L.parts) if (lp.collider >= 0) colliders[lp.collider] = { half: lp.half.clone().max(new THREE.Vector3(0.06, 0.06, 0.06)), offset: lp.pos.clone() };
    const r0 = L.wheels[0]?.radius ?? 0.35;
    this.dims = {
      wheelPositions: L.wheels.map((w) => w.pos.clone()),
      wheelRadius: r0,
      wheelWidth: (L.wheels[0]?.halfWidth ?? 0.12) * 2,
      halfExtents: half.max(new THREE.Vector3(0.3, 0.2, 0.4)),
      colliderOffset: centre,
      mass: Math.max(150, L.mass),
      colliders,
    };
    // exhausts: jets / rockets nozzles (turbo flames)
    for (const lp of L.parts) {
      const k = lp.placed.def.kind;
      if (k !== 'jet' && k !== 'rocket') continue;
      _v.set(0, 0, -lp.placed.def.size[2] * JUNK.cell * 0.5).applyQuaternion(lp.quat).add(lp.pos);
      this.exhaustPoints.push(_v.clone());
    }
  }

  /** Drawn in the merged meshes (not: wheels with a raycast wheel = instanced, saws / props = spinning objects). */
  private static merged(lp: JunkLayout['parts'][number]): boolean {
    const k = lp.placed.def.kind;
    return !(k === 'wheel' && lp.wheels.length) && k !== 'saw' && k !== 'prop';
  }

  private buildExtras(): void {
    const L = this.L;
    const cell = JUNK.cell;
    for (let i = 0; i < L.parts.length; i++) {
      const lp = L.parts[i];
      const d = lp.placed.def;
      if (d.kind === 'saw' || d.kind === 'prop') {
        const pivot = new THREE.Group();
        pivot.position.copy(lp.pos);
        pivot.quaternion.copy(lp.quat);
        const obj = partObject(d);
        pivot.add(obj);
        this.root.add(pivot);
        this.spinners.push({ part: i, obj, axis: d.kind === 'saw' ? 0 : 2, speed: d.kind === 'saw' ? 38 : 0, angle: 0 });
      } else if (d.kind === 'jet' || d.kind === 'rocket') {
        const pos = new THREE.Vector3(0, 0, -d.size[2] * cell * 0.5).applyQuaternion(lp.quat).add(lp.pos);
        const r = Math.min(d.size[0], d.size[1]) * cell * (d.kind === 'jet' ? 0.36 : 0.4);
        this.thrusters.push({ part: i, pos, quat: lp.quat.clone(), r, len: d.kind === 'jet' ? 5 : 7, power: 0 });
      } else if (d.kind === 'chute' && this.chutePart < 0) {
        this.chutePart = i;
        const m = new THREE.Mesh(chuteGeometry(), junkMaterial(CH_BODY));
        m.position.set(lp.pos.x, lp.pos.y, lp.pos.z - lp.half.z);
        m.visible = false;
        m.name = 'junk.chute';
        this.chute = m;
        this.root.add(m);
      }
    }
    if (this.thrusters.length) {
      const fa = flameAssets();
      const f = new THREE.InstancedMesh(fa.geo, fa.mat, this.thrusters.length);
      f.frustumCulled = false;
      f.name = 'junk.flames';
      f.renderOrder = 2;
      this.flames = f;
      this.root.add(f);
    }
  }

  private buildMerged(): void {
    const L = this.L;
    const counts = [0, 0, 0];
    for (const lp of L.parts) {
      if (!JunkVisual.merged(lp)) continue;
      const pm = partMesh(lp.placed.def, JUNK.cell);
      for (let ch = 0; ch < 3; ch++) counts[ch] += pm.pos[ch].length / 3;
    }
    for (let ch = 0 as Channel; ch < 3; ch++) {
      if (!counts[ch]) continue;
      const P = new Float32Array(counts[ch] * 3), N = new Float32Array(counts[ch] * 3), C = new Float32Array(counts[ch] * 3);
      let o = 0;
      for (let i = 0; i < L.parts.length; i++) {
        const lp = L.parts[i];
        if (!JunkVisual.merged(lp)) continue;
        const pm = partMesh(lp.placed.def, JUNK.cell);
        const src = pm.pos[ch], sn = pm.nrm[ch], sc = pm.col[ch];
        this.ranges[i * 6 + ch * 2] = o / 3;
        this.ranges[i * 6 + ch * 2 + 1] = src.length / 3;
        _m.compose(lp.pos, lp.quat, _one);
        _n.setFromMatrix4(_m);
        for (let k = 0; k < src.length; k += 3) {
          _v.set(src[k], src[k + 1], src[k + 2]).applyMatrix4(_m);
          P[o + k] = _v.x;
          P[o + k + 1] = _v.y;
          P[o + k + 2] = _v.z;
          _v.set(sn[k], sn[k + 1], sn[k + 2]).applyMatrix3(_n);
          N[o + k] = _v.x;
          N[o + k + 1] = _v.y;
          N[o + k + 2] = _v.z;
          C[o + k] = sc[k];
          C[o + k + 1] = sc[k + 1];
          C[o + k + 2] = sc[k + 2];
        }
        o += src.length;
      }
      const g = new THREE.BufferGeometry();
      const pa = new THREE.BufferAttribute(P, 3);
      pa.setUsage(THREE.DynamicDrawUsage);
      g.setAttribute('position', pa);
      g.setAttribute('normal', new THREE.BufferAttribute(N, 3));
      g.setAttribute('color', new THREE.BufferAttribute(C, 3));
      g.computeBoundingSphere();
      if (g.boundingSphere) g.boundingSphere.radius += 2;
      const mesh = new THREE.Mesh(g, junkMaterial(ch));
      mesh.castShadow = ch === CH_BODY;
      mesh.receiveShadow = ch === CH_BODY;
      mesh.name = `junk.${['body', 'glass', 'glow'][ch]}`;
      this.root.add(mesh);
      this.meshes[ch] = mesh;
      this.orig[ch] = P.slice();
    }
  }

  private buildWheels(): void {
    const L = this.L;
    const byKey = new Map<string, WheelGroup>();
    const order: { key: string; style: NonNullable<PartDef['style']>; ratio: number }[] = [];
    for (let i = 0; i < L.wheels.length; i++) {
      const w = L.wheels[i];
      const pivot = new THREE.Object3D();
      pivot.position.copy(w.pos);
      const spin = new THREE.Object3D();
      pivot.add(spin);
      this.root.add(pivot);
      this.wheels.push({ pivot, spin });
      if (!w.style) continue;
      const ratio = Math.round((w.halfWidth / w.radius) * 20) / 20;
      const key = `${w.style}|${ratio}`;
      let g = byKey.get(key);
      if (!g) {
        g = { mesh: null as unknown as THREE.InstancedMesh, wheels: [], radius: [] };
        byKey.set(key, g);
        order.push({ key, style: w.style, ratio });
      }
      g.wheels.push(i);
      g.radius.push(w.radius);
    }
    for (const o of order) {
      const g = byKey.get(o.key)!;
      const pm = unitWheelMesh(o.style, o.ratio);
      const geo = channelGeometry(pm, CH_BODY)!;
      const mesh = new THREE.InstancedMesh(geo, junkMaterial(CH_BODY), g.wheels.length);
      mesh.frustumCulled = false;
      mesh.castShadow = true;
      mesh.name = 'junk.wheels';
      mesh.userData.ownGeometry = true;
      g.mesh = mesh;
      this.root.add(mesh);
      this.groups.push(g);
    }
    this.writeWheels();
  }

  private writeWheels(): void {
    for (const g of this.groups) {
      for (let k = 0; k < g.wheels.length; k++) {
        const i = g.wheels[k];
        const wv = this.wheels[i];
        if (!wv.pivot.visible || this.wheelHidden[i]) {
          g.mesh.setMatrixAt(k, ZERO_M);
          continue;
        }
        wv.pivot.updateMatrix();
        wv.spin.updateMatrix();
        const r = g.radius[k];
        _m.multiplyMatrices(wv.pivot.matrix, wv.spin.matrix);
        _m2.multiplyMatrices(_m, _s.makeScale(r, r, r));
        g.mesh.setMatrixAt(k, _m2);
      }
      g.mesh.instanceMatrix.needsUpdate = true;
    }
  }

  /** Collapse part i's triangles (it tore off). Wheels: their instance. */
  hidePart(i: number): void {
    if (this.hidden[i]) return;
    this.hidden[i] = 1;
    for (const w of this.L.parts[i].wheels) this.wheelHidden[w] = 1;
    for (const sp of this.spinners) if (sp.part === i) sp.obj.visible = false;
    for (const t of this.thrusters) if (t.part === i) t.power = 0;
    if (i === this.chutePart && this.chute) this.chute.visible = false;
    for (let ch = 0; ch < 3; ch++) {
      const mesh = this.meshes[ch];
      const cnt = this.ranges[i * 6 + ch * 2 + 1];
      if (!mesh || !cnt) continue;
      const st = this.ranges[i * 6 + ch * 2];
      const a = mesh.geometry.getAttribute('position') as THREE.BufferAttribute;
      (a.array as Float32Array).fill(0, st * 3, (st + cnt) * 3);
      a.needsUpdate = true;
      setUpdateRange(a, cnt * 3, st * 3);
    }
  }

  isHidden(i: number): boolean {
    return this.hidden[i] === 1;
  }

  /** Everything back on. */
  showAll(): void {
    for (let ch = 0; ch < 3; ch++) {
      const mesh = this.meshes[ch];
      const o = this.orig[ch];
      if (!mesh || !o) continue;
      const a = mesh.geometry.getAttribute('position') as THREE.BufferAttribute;
      (a.array as Float32Array).set(o);
      a.needsUpdate = true;
      setUpdateRange(a, o.length, 0);
    }
    this.hidden.fill(0);
    this.wheelHidden.fill(0);
    for (const sp of this.spinners) sp.obj.visible = true;
    for (const t of this.thrusters) t.power = 0;
    this.chuteOpen = 0;
    if (this.meshes[CH_GLASS]) this.meshes[CH_GLASS]!.visible = true;
  }

  // ── CarVisual ──
  applyBuild(_build: CarBuild): void {}
  setLights(_s: { brake: boolean; reverse: boolean; headlights: boolean; underglow: boolean }): void {}
  dent(_p: THREE.Vector3, _d: THREE.Vector3, _k: number): void {}
  setGlassDamage(level: 0 | 1 | 2): void {
    const g = this.meshes[CH_GLASS];
    if (g) g.visible = level < 2;
  }
  setCharred(_amount: number): void {}
  detachPart(_name: string): THREE.Object3D | null {
    return null;
  }
  repair(): void {
    this.showAll();
  }
  update(dt: number): void {
    this.writeWheels();
    for (const sp of this.spinners) {
      if (!sp.obj.visible || sp.speed === 0) continue;
      sp.angle = (sp.angle + sp.speed * dt) % (Math.PI * 2);
      if (sp.axis === 0) sp.obj.rotation.x = sp.angle;
      else sp.obj.rotation.z = sp.angle;
    }
    const f = this.flames;
    if (f) {
      const t = GLOBAL_UNIFORMS.uTime.value;
      for (let k = 0; k < this.thrusters.length; k++) {
        const th = this.thrusters[k];
        if (th.power <= 0.01) {
          f.setMatrixAt(k, ZERO_M);
          continue;
        }
        const fl = 0.85 + 0.15 * Math.sin(t * 41 + k * 1.7);
        _v.set(th.r, th.r, th.len * th.power * fl);
        _m.compose(th.pos, th.quat, _v);
        f.setMatrixAt(k, _m);
      }
      f.instanceMatrix.needsUpdate = true;
    }
    const c = this.chute;
    if (c) {
      c.visible = this.chuteOpen > 0.02 && this.chutePart >= 0 && !this.hidden[this.chutePart];
      if (c.visible) c.scale.set(this.chuteOpen, this.chuteOpen, 0.3 + 0.7 * this.chuteOpen);
    }
  }
  dispose(): void {
    for (const m of this.meshes) m?.geometry.dispose();
    for (const g of this.groups) {
      g.mesh.geometry.dispose();
      g.mesh.dispose();
    }
    this.flames?.dispose();
    this.root.removeFromParent();
  }
}
