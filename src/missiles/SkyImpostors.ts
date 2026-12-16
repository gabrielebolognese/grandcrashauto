import * as THREE from 'three';
import { CONFIG } from '../config';
import { GLOBAL_UNIFORMS } from '../core/uniforms';
import type { GameContext } from '../game/contracts';
import { IMPOSTOR_UNIFORMS } from '../plane/models/impostor';
import type { PlaneFactory } from '../plane/models/PlaneFactory';
import type { PlaneTypeId } from '../plane/types';
import { TERRAIN_UNIFORMS } from '../terrain/material';
import type { SkyPlane } from './AirTraffic';
import { SKY_TYPES, type SkyFlights } from './SkyFlights';

/** Light sprites per impostor plane: left tip (red + strobe), right tip (green + strobe), beacon (red pulse), tail,
 * + the landing light at the nose while it takes off / lands (gear down). */
const LIGHTS = 5;
/** Extra instance slots per type for REAL planes drawn as impostors beyond the camera's clip range. */
const REAL_EXTRA = 18;

interface TypeRt {
  type: PlaneTypeId;
  mesh: THREE.InstancedMesh;
  /** Per instance: x = gear down (0..1), y = TRUE camera distance (m) for the haze. */
  gd: THREE.InstancedBufferAttribute;
  cap: number;
  dark: boolean;
  /** Root-space light points: tipL (+X), tipR (−X), beacon, tail, nose (landing light). */
  pts: THREE.Vector3[];
  n: number;
}

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();

const LIGHT_VERT = /* glsl */ `
attribute vec4 iPos; // xyz = (squashed) position, w = TRUE camera distance (m)
attribute vec4 iCol; // rgb, kind (0 left tip, 1 right tip, 2 beacon, 3 tail, 4 landing light)
attribute float iPh;
uniform float uTime;
uniform float uNight;
uniform float uPx;
uniform float uFogDensity;
varying vec3 vCol;
varying vec2 vUv;
varying float vA;
void main() {
  vec4 mv = modelViewMatrix * vec4(iPos.xyz, 1.0);
  float d = max(1.0, -mv.z);
  float kind = iCol.w;
  vec3 col = iCol.rgb;
  float a = 1.0;
  float px = 2.4;
  if (kind < 1.5) {
    // wing tips: steady nav colour, a white double strobe every ~1.1 s
    float t = fract(uTime * 0.9 + iPh);
    float st = step(t, 0.035) + step(0.12, t) * step(t, 0.155);
    col = mix(col, vec3(1.0, 0.98, 0.95), st);
    a = mix(mix(0.12, 1.0, uNight), mix(0.9, 1.7, uNight), st);
    px = mix(2.2, 3.8, st);
  } else if (kind < 2.5) {
    // the red anti-collision beacon: a slow pulse
    float t = fract(uTime * 0.75 + iPh * 1.7);
    float b = smoothstep(0.0, 0.08, t) * (1.0 - smoothstep(0.1, 0.3, t));
    a = b * mix(0.3, 1.2, uNight);
    px = mix(1.6, 3.0, b);
  } else if (kind < 3.5) {
    a = mix(0.05, 0.7, uNight);
    px = 1.8;
  } else {
    // the landing light: a bright star sliding down the approach (the line of lights on final), visible by day too
    a = mix(0.85, 2.6, uNight);
    px = mix(2.8, 3.8, uNight);
  }
  // the haze swallows it with the TRUE distance (≈ 1/e at 45 km in clear air, much sooner in fog)
  a *= exp(-iPos.w / (45000.0 * (1.0 - 0.8 * uFogDensity)));
  // constant pixel size: d is the (squashed) view depth, uPx the world size of one CSS pixel at 1 m
  float size = max(0.9, d * uPx * px);
  mv.xy += position.xy * size;
  vCol = col;
  vUv = position.xy;
  vA = a;
  gl_Position = projectionMatrix * mv;
}
`;

const LIGHT_FRAG = /* glsl */ `
varying vec3 vCol;
varying vec2 vUv;
varying float vA;
void main() {
  float r = length(vUv) * 2.0;
  float g = exp(-r * r * 3.2) + 0.35 * exp(-r * 9.0);
  if (g * vA < 0.004) discard;
  gl_FragColor = vec4(vCol * g * vA, 1.0);
}
`;

/**
 * P04 impostor tier: the far flights (6–25 km, nearest first, ≤ 64 per type) as ONE InstancedMesh per plane type
 * (PlaneFactory.impostorGeometry: ~200–400 triangles from the design curves, livery colours, landing gear that folds
 * away, warm window strips at night) and ONE instanced sprite mesh of nav lights, strobes, beacons and landing lights
 * blinking in the shader — the moving stars of the night sky. Matrices rebuilt every frame from ABSOLUTE − origin.
 *
 * P04-b, after a real look: from the ground the camera only draws ~1.8–4.3 km (car / foot far plane = the terrain view
 * distance), so every impostor and most real sky planes were CLIPPED. Now everything beyond the terrain's squash start
 * (0.6 × far) is pulled in radially exactly like the terrain does it (TERRAIN_UNIFORMS.uTSquash: same direction, same
 * angular size, depth order with the squashed mountains kept), real planes out there are hidden and drawn here as
 * impostors at their live pose, and the haze uses the TRUE distance (fog: false: the scene fog would read the squashed
 * depth and wash everything out). Beyond 12 km they grow to 1.6× so they stay readable; new flights grow in over 1.5 s.
 */
export class SkyImpostors {
  private rts: TypeRt[] = [];
  private lights: THREE.Mesh | null = null;
  private lightGeo: THREE.InstancedBufferGeometry | null = null;
  private lightMat: THREE.ShaderMaterial | null = null;
  private iPos: THREE.InstancedBufferAttribute | null = null;
  private iCol: THREE.InstancedBufferAttribute | null = null;
  private iPh: THREE.InstancedBufferAttribute | null = null;
  private byType = new Map<PlaneTypeId, TypeRt>();
  private ready = false;
  private li = 0;
  // the radial squash this frame (terrain's, else from the camera's far plane)
  private sqStart = 1e9;
  private sqLimit = 1e9;
  private sqFall = 1000;

  constructor(
    private ctx: GameContext,
    private flights: SkyFlights,
  ) {}

  init(): void {
    const { ctx } = this;
    const pf = ctx.planeModels as unknown as PlaneFactory;
    if (typeof pf.impostorGeometry !== 'function' || typeof pf.impostorMaterial !== 'function') return;
    const mat = pf.impostorMaterial();
    const T = CONFIG.missiles.traffic;
    const cap = Math.max(T.impostorCap.low, T.impostorCap.medium, T.impostorCap.high) + REAL_EXTRA;
    for (const type of SKY_TYPES) {
      try {
        const geo = pf.impostorGeometry(type);
        const gd = new THREE.InstancedBufferAttribute(new Float32Array(cap * 2), 2);
        gd.setUsage(THREE.DynamicDrawUsage);
        geo.setAttribute('iGd', gd); // the geometry is the factory's, used only by this mesh
        const mesh = new THREE.InstancedMesh(geo, mat, cap);
        mesh.name = `sky-impostors-${type}`;
        mesh.count = 0;
        mesh.frustumCulled = false; // instances spread over 50 km: the per-mesh bounds would be stale
        mesh.castShadow = false;
        mesh.receiveShadow = false;
        mesh.userData.noOriginShift = true; // rewritten from ABSOLUTE − origin every frame
        mesh.userData.warmup = true; // the boot's shader pre-compile covers the instanced plane program
        mesh.visible = false;
        mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
        ctx.engine.scene.add(mesh);
        const rt: TypeRt = { type, mesh, gd, cap, dark: type === 'wraith', pts: lightPoints(geo), n: 0 };
        this.rts.push(rt);
        this.byType.set(type, rt);
      } catch (err) {
        console.error(`[sky] impostor ${type} failed`, err);
      }
    }
    // the light sprites: one instanced quad mesh
    const maxLights = cap * SKY_TYPES.length * LIGHTS;
    const g = new THREE.InstancedBufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, 0]), 3));
    g.setIndex([0, 1, 2, 0, 2, 3]);
    this.iPos = new THREE.InstancedBufferAttribute(new Float32Array(maxLights * 4), 4);
    this.iCol = new THREE.InstancedBufferAttribute(new Float32Array(maxLights * 4), 4);
    this.iPh = new THREE.InstancedBufferAttribute(new Float32Array(maxLights), 1);
    for (const a of [this.iPos, this.iCol, this.iPh]) a.setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('iPos', this.iPos);
    g.setAttribute('iCol', this.iCol);
    g.setAttribute('iPh', this.iPh);
    g.instanceCount = 0;
    this.lightGeo = g;
    this.lightMat = new THREE.ShaderMaterial({
      vertexShader: LIGHT_VERT,
      fragmentShader: LIGHT_FRAG,
      uniforms: { uTime: GLOBAL_UNIFORMS.uTime, uNight: GLOBAL_UNIFORMS.uNight, uFogDensity: GLOBAL_UNIFORMS.uFogDensity, uPx: { value: 0.001 } },
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      toneMapped: false,
      fog: false,
    });
    const lm = new THREE.Mesh(g, this.lightMat);
    lm.name = 'sky-impostor-lights';
    lm.frustumCulled = false;
    lm.renderOrder = 6;
    lm.userData.noOriginShift = true;
    lm.userData.warmup = true;
    lm.visible = false;
    ctx.engine.scene.add(lm);
    this.lights = lm;
    this.ready = true;
    // the matrices are LOCAL: a shift between our update and the render would make every impostor jump for a frame
    ctx.events.on('originShift', () => this.update(0));
  }

  /** The terrain's radial squash (start, limit, falloff), else the same shape from the camera's far plane. */
  private squashParams(cam: THREE.PerspectiveCamera): void {
    const S = TERRAIN_UNIFORMS.uTSquash.value, H = TERRAIN_UNIFORMS.uTHaze.value;
    if (H.z > 0.5 && S.x < 1e5 && S.y > S.x) {
      this.sqStart = S.x;
      this.sqLimit = S.y;
      this.sqFall = Math.max(1, S.z);
    } else {
      const far = cam.far || 1500;
      this.sqStart = far * 0.6;
      this.sqLimit = far * 0.86;
      this.sqFall = Math.max(200, (30000 - this.sqStart) / 3.2);
    }
  }

  /** Every frame (after SkyFlights.update + AirTraffic.update): real planes out of range, then the impostor flights. */
  update(_dt: number): void {
    if (!this.ready || !this.iPos || !this.iCol || !this.iPh || !this.lightGeo || !this.lightMat) return;
    const { ctx } = this;
    const T = CONFIG.missiles.traffic;
    const cam = ctx.engine.camera;
    const off = ctx.origin.offset;
    const now = this.flights.t;
    IMPOSTOR_UNIFORMS.uHazeL.value = T.hazeL;
    this.squashParams(cam);
    for (const rt of this.rts) rt.n = 0;
    this.li = 0;
    // 1) REAL planes beyond the squash start: hidden, drawn as impostors at their live pose (3 % hysteresis)
    const planes = this.flights.all();
    for (let i = 0; i < planes.length; i++) {
      const p: SkyPlane = planes[i];
      const root = p.visual.root;
      const intact = !p.hit && !p.gone && !!p.tracked.body && p.tracked.brokenJoints.size === 0 && !!root.parent;
      const d = intact ? root.position.distanceTo(cam.position) : 0;
      const swap = intact && d > this.sqStart * (p.farImp ? 0.97 : 1.03);
      const rt = swap ? this.byType.get(p.type) : undefined;
      const on = !!rt && rt.n < rt.cap;
      if (on !== p.farImp) {
        p.farImp = on;
        if (!p.gone) root.visible = !on;
      }
      if (!on || !rt) continue;
      this.put(rt, root.position, root.quaternion, 1, p.gearShown > 0 ? 1 : 0, p.id);
    }
    // 2) the flights holding an impostor slot
    const L = this.flights.live;
    for (let i = 0; i < L.length; i++) {
      const f = L[i];
      if (!f.imp || f.real) continue;
      const rt = this.byType.get(f.type);
      if (!rt || rt.n >= rt.cap) continue;
      _p.set(f.x - off.x, f.y, f.z - off.z);
      _e.set(-f.pitch, f.hdg, f.bank);
      _q.setFromEuler(_e);
      const grow = Math.min(1, Math.max(0, (now - f.born) / 1.5));
      this.put(rt, _p, _q, 0.05 + 0.95 * grow, f.gear, f.id);
    }
    for (const rt of this.rts) {
      const m = rt.mesh;
      m.count = rt.n;
      m.visible = rt.n > 0;
      if (rt.n > 0) {
        const im = m.instanceMatrix;
        im.clearUpdateRanges();
        im.addUpdateRange(0, rt.n * 16);
        im.needsUpdate = true;
        rt.gd.clearUpdateRanges();
        rt.gd.addUpdateRange(0, rt.n * 2);
        rt.gd.needsUpdate = true;
      }
    }
    const li = this.li;
    const g = this.lightGeo;
    g.instanceCount = li;
    if (this.lights) this.lights.visible = li > 0;
    if (li > 0) {
      for (const [a, w] of [[this.iPos, 4], [this.iCol, 4], [this.iPh, 1]] as [THREE.InstancedBufferAttribute, number][]) {
        a.clearUpdateRanges();
        a.addUpdateRange(0, li * w);
        a.needsUpdate = true;
      }
      // world size of one CSS pixel at 1 m: the sprites stay ≥ 2–3 px at any distance
      const h = Math.max(200, window.innerHeight || 720);
      this.lightMat.uniforms.uPx.value = (2 * Math.tan(((cam.fov || 60) * Math.PI) / 360)) / h;
    }
  }

  /**
   * One instance at a LOCAL pose (pos is not modified): far-scale by the TRUE distance, radial squash beyond the clip
   * range, gear + true distance per instance, then its light sprites.
   */
  private put(rt: TypeRt, pos: THREE.Vector3, q: THREE.Quaternion, scale: number, gear: number, id: number): void {
    const T = CONFIG.missiles.traffic;
    const cam = this.ctx.engine.camera.position;
    const d = Math.max(1, pos.distanceTo(cam));
    const f0 = T.farFrom, f1 = Math.max(f0 + 1, T.farTo);
    const kf = THREE.MathUtils.clamp((d - f0) / (f1 - f0), 0, 1);
    let sc = (1 + (T.farScale - 1) * kf * kf * (3 - 2 * kf)) * scale;
    // the radial squash (as the terrain does): same direction and angular size, inside the far plane
    let ks = 1;
    if (d > this.sqStart) ks = (this.sqStart + (this.sqLimit - this.sqStart) * (1 - Math.exp(-(d - this.sqStart) / this.sqFall))) / d;
    _v.subVectors(pos, cam).multiplyScalar(ks).add(cam);
    sc *= ks;
    _s.setScalar(sc);
    _m.compose(_v, q, _s);
    const n = rt.n++;
    rt.mesh.setMatrixAt(n, _m);
    const G = rt.gd.array as Float32Array;
    G[n * 2] = gear;
    G[n * 2 + 1] = d;
    if (rt.dark) return;
    const P = this.iPos!.array as Float32Array, C = this.iCol!.array as Float32Array, H = this.iPh!.array as Float32Array;
    const maxL = this.iPh!.count;
    const nl = gear > 0 ? LIGHTS : LIGHTS - 1;
    if (this.li + nl > maxL) return;
    const ph = ((id * 0.6180339) % 1 + 1) % 1;
    // (_v = the squashed centre)
    const cx = _v.x, cy = _v.y, cz = _v.z;
    for (let j = 0; j < nl; j++) {
      _w.copy(rt.pts[j]).multiplyScalar(sc).applyQuaternion(q);
      const li = this.li++;
      P[li * 4] = _w.x + cx;
      P[li * 4 + 1] = _w.y + cy;
      P[li * 4 + 2] = _w.z + cz;
      P[li * 4 + 3] = d;
      const c = li * 4;
      if (j === 0) C.set(LCOL_L, c);
      else if (j === 1) C.set(LCOL_R, c);
      else if (j === 2) C.set(LCOL_B, c);
      else if (j === 3) C.set(LCOL_T, c);
      else C.set(LCOL_N, c);
      H[li] = ph;
    }
  }

  dispose(): void {
    for (const rt of this.rts) {
      rt.mesh.removeFromParent();
      rt.mesh.geometry.deleteAttribute('iGd');
      rt.mesh.dispose(); // geometry + material are the plane factory's (shared)
    }
    // real planes we hid: visible again (they may outlive us)
    for (const p of this.flights.all()) {
      if (!p.farImp) continue;
      p.farImp = false;
      if (!p.gone) p.visual.root.visible = true;
    }
    this.rts.length = 0;
    this.byType.clear();
    this.lights?.removeFromParent();
    this.lightGeo?.dispose();
    this.lightMat?.dispose();
    this.lights = null;
    this.ready = false;
  }
}

const LCOL_L = [1.0, 0.16, 0.12, 0];
const LCOL_R = [0.2, 1.0, 0.35, 1];
const LCOL_B = [1.0, 0.1, 0.08, 2];
const LCOL_T = [1.0, 0.97, 0.9, 3];
const LCOL_N = [1.0, 0.96, 0.86, 4];

/** Root-space light points from the impostor mesh: the two wing tips (extreme ±X), the beacon (fuselage top), the
 * tail, the nose (landing light). */
function lightPoints(geo: THREE.BufferGeometry): THREE.Vector3[] {
  const pos = geo.getAttribute('position') as THREE.BufferAttribute | undefined;
  const tipL = new THREE.Vector3(-Infinity, 0, 0), tipR = new THREE.Vector3(Infinity, 0, 0), top = new THREE.Vector3(0, 1.5, 0), tail = new THREE.Vector3(0, 1, Infinity);
  const nose = new THREE.Vector3(0, 0, -Infinity);
  if (!pos || pos.count === 0) return [tipL.set(8, 0, 0), tipR.set(-8, 0, 0), top, tail.set(0, 1, -10), nose.set(0, 0, 10)];
  let len = 0;
  for (let i = 0; i < pos.count; i++) len = Math.max(len, Math.abs(pos.getZ(i)));
  let topY = -Infinity;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
    if (x > tipL.x) tipL.set(x, y, z);
    if (x < tipR.x) tipR.set(x, y, z);
    if (z < tail.z) tail.set(x, y, z);
    if (z > nose.z) nose.set(0, y - 0.4, z + 0.3);
    if (Math.abs(x) < 0.8 && Math.abs(z) < len * 0.12 && y > topY) topY = y;
  }
  if (Number.isFinite(topY)) top.set(0, topY + 0.25, 0);
  tail.x = 0;
  return [tipL, tipR, top, tail, nose];
}
