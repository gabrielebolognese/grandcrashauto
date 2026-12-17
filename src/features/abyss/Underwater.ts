import { SHELTER } from '../../world/shelter'; // T5 hook (T5-N07)
import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import { newWaterInfo } from '../../terrain/gen/water';
import { AB } from './config';

/**
 * T7-N04 · the world under the water. Whenever the CAMERA is below the water surface (any sea or lake, any mode):
 * the env hook (`env.underwater`: short turquoise → ink fog by depth, dimmer sun, no sky dome / clouds, the ocean drawn
 * from below with Snell's window), ONE light mesh (god-ray cone hanging from the surface around the camera + a caustic
 * net on the seabed under it, additive, uniforms only) and ONE particle draw (marine snow drifting around the camera,
 * bubbles streaming off hulls and torpedoes, silt clouds where a hull scrapes the bottom). The F11 world low-pass is
 * capped through `muffleHz` (T7 hook in Audio.ts). Nothing here adds lights or changes a material's defines.
 */

const WI = newWaterInfo();
const GRID = 16; // caustic net cells per side
const NV = GRID + 1;
const NET = 150; // m across
const CELL = NET / GRID;
const SNAP = 32;
const _c = new THREE.Color();
const _c2 = new THREE.Color();
const TURQ = new THREE.Color(0x1d8e95).convertSRGBToLinear();
const INK = new THREE.Color(0x02121d).convertSRGBToLinear();

const LIGHT_VERT = /* glsl */ `
attribute float aKind;
uniform vec3 uCone;   // cone apex (LOCAL): camera x/z at the water level
uniform vec3 uNet;    // caustic net centre (LOCAL x/z)
varying float vKind;
varying vec3 vLocal;
varying vec3 vWorld;
void main() {
  vKind = aKind;
  vec3 wp;
  if (aKind < 0.5) wp = uCone + position;
  else wp = vec3(uNet.x + position.x, position.y, uNet.z + position.z);
  vLocal = position;
  vWorld = wp;
  gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
}
`;

const LIGHT_FRAG = /* glsl */ `
uniform float uTime;
uniform vec3 uOrigin;
uniform vec3 uSunCol;
uniform vec4 uLight;  // x rays intensity, y caustic intensity, z water level, w cone height
varying float vKind;
varying vec3 vLocal;
varying vec3 vWorld;
float caustic(vec2 p, float t) {
  float c = 0.0;
  vec2 q = p;
  for (int i = 0; i < 3; i++) {
    q = vec2(q.x + sin(q.y * 1.3 + t * 0.9), q.y + cos(q.x * 1.1 - t * 0.7));
    c += abs(sin(q.x) * sin(q.y));
  }
  return pow(1.0 - clamp(c / 3.0, 0.0, 1.0), 6.0);
}
void main() {
  vec3 col;
  float a;
  if (vKind < 0.5) {
    // god rays: shafts around the cone, slowly swaying, fading with depth below the apex and at the rim
    float ang = atan(vLocal.z, vLocal.x);
    float s = sin(ang * 23.0 + sin(ang * 7.0 + uTime * 0.31) * 2.0 + uTime * 0.12) * 0.5 + 0.5;
    s *= sin(ang * 9.0 - uTime * 0.21 + 1.7) * 0.5 + 0.5;
    s = pow(s, 3.0);
    float down = clamp(-vLocal.y / uLight.w, 0.0, 1.0);
    a = s * (1.0 - down) * (1.0 - down) * smoothstep(0.0, 0.08, down) * uLight.x;
    col = uSunCol * a;
  } else {
    vec2 ap = (vWorld.xz + uOrigin.xz) * 0.11;
    float c = caustic(ap, uTime * 1.3) + 0.6 * caustic(ap * 1.7 + 3.1, uTime * 1.7);
    float r = length(vLocal.xz) / ${(NET * 0.5).toFixed(1)};
    float depthF = exp(-(uLight.z - vWorld.y) / 45.0);
    a = c * (1.0 - smoothstep(0.55, 1.0, r)) * depthF * uLight.y;
    col = uSunCol * a;
  }
  // the water swallows it with distance like the fog does (this material has no fog)
  float fd = exp(-length(vWorld - cameraPosition) / uLight.w * 2.2);
  a *= fd;
  col *= fd;
  if (a < 0.003) discard;
  gl_FragColor = vec4(col, 1.0);
}
`;

const P_VERT = /* glsl */ `
attribute vec4 iPos; // xyz, size
attribute vec2 iKind; // kind (0 bubble, 1 snow, 2 silt), alpha
varying vec2 vUv;
varying vec2 vKind;
void main() {
  vUv = position.xy;
  vKind = iKind;
  vec4 mv = viewMatrix * vec4(iPos.xyz, 1.0);
  mv.xy += position.xy * iPos.w;
  gl_Position = projectionMatrix * mv;
  if (iKind.y <= 0.0) gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
}
`;

const P_FRAG = /* glsl */ `
uniform vec3 uTint;
varying vec2 vUv;
varying vec2 vKind;
void main() {
  float r = length(vUv) * 2.0;
  if (r > 1.0) discard;
  vec3 col;
  float a;
  if (vKind.x < 0.5) {
    // bubble: bright rim + a highlight
    a = smoothstep(0.55, 0.95, r) * (1.0 - smoothstep(0.95, 1.0, r)) + 0.6 * (1.0 - smoothstep(0.0, 0.28, length(vUv - vec2(-0.15, 0.15)) * 2.0));
    col = mix(uTint * 2.5, vec3(0.9, 1.0, 1.0), 0.6);
  } else if (vKind.x < 1.5) {
    a = (1.0 - r) * 0.5;
    col = uTint * 3.0 + vec3(0.12);
  } else {
    a = (1.0 - r * r) * 0.55;
    col = vec3(0.32, 0.27, 0.2) * (0.5 + uTint * 2.0);
  }
  gl_FragColor = vec4(col, a * vKind.y);
}
`;

export class Underwater {
  /** 0..1 blend: the camera is under the water */
  k = 0;
  /** camera depth below the surface (m, < 0 = above) */
  depth = -1;
  muffleHz = 20000;
  /** surface level over the camera (LOCAL y, NaN = dry) */
  level = NaN;
  private light: THREE.Mesh | null = null;
  private lightMat: THREE.ShaderMaterial | null = null;
  private netPos: Float32Array | null = null;
  private netAttr: THREE.BufferAttribute | null = null;
  private netCX = NaN;
  private netCZ = NaN;
  private netRow = 0;
  private netDirty = 0;
  private parts: THREE.Mesh | null = null;
  private pMat: THREE.ShaderMaterial | null = null;
  private iPos: THREE.InstancedBufferAttribute | null = null;
  private iKind: THREE.InstancedBufferAttribute | null = null;
  /** particle state: x y z size vx vy vz life (8 floats) */
  private P = new Float32Array(0);
  private N = 0;
  private snowN = 0;
  private next = 0;
  private offs: (() => void)[] = [];

  constructor(private ctx: GameContext) {}

  init(): void {
    const ctx = this.ctx;
    // ── light mesh: cone (kind 0) + caustic net (kind 1) ──
    const coneH = 140;
    const cone = new THREE.CylinderGeometry(3, 95, coneH, 48, 1, true);
    cone.translate(0, -coneH / 2, 0);
    const net = new THREE.PlaneGeometry(NET, NET, GRID, GRID);
    net.rotateX(-Math.PI / 2);
    const a = cone.toNonIndexed();
    const b = net.toNonIndexed();
    cone.dispose();
    net.dispose();
    const na = a.getAttribute('position').count;
    const nb = b.getAttribute('position').count;
    // the net stays INDEXED-like through a per-vertex lookup: each non-indexed vertex keeps its grid index
    const geo = new THREE.BufferGeometry();
    const pos = new Float32Array((na + nb) * 3);
    pos.set(a.getAttribute('position').array as Float32Array, 0);
    pos.set(b.getAttribute('position').array as Float32Array, na * 3);
    const kind = new Float32Array(na + nb);
    for (let i = na; i < na + nb; i++) kind[i] = 1;
    const posAttr = new THREE.BufferAttribute(pos, 3);
    posAttr.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('position', posAttr);
    geo.setAttribute('aKind', new THREE.BufferAttribute(kind, 1));
    // grid index of every net vertex (snap its x / z to the grid)
    this.netMap = new Int32Array(nb);
    for (let i = 0; i < nb; i++) {
      const x = pos[(na + i) * 3];
      const z = pos[(na + i) * 3 + 2];
      const gx = Math.round((x + NET / 2) / CELL);
      const gz = Math.round((z + NET / 2) / CELL);
      this.netMap[i] = gz * NV + gx;
    }
    this.netBase = na;
    this.netH = new Float32Array(NV * NV).fill(-1e4);
    a.dispose();
    b.dispose();
    this.netPos = pos;
    this.netAttr = posAttr;
    const mat = new THREE.ShaderMaterial({
      name: 'abyss.light',
      uniforms: {
        uCone: { value: new THREE.Vector3() },
        uNet: { value: new THREE.Vector3() },
        uTime: GLOBAL_UNIFORMS.uTime,
        uOrigin: GLOBAL_UNIFORMS.uOrigin,
        uSunCol: { value: new THREE.Color() },
        uLight: { value: new THREE.Vector4(0.2, 0.5, 0, coneH) },
      },
      vertexShader: LIGHT_VERT,
      fragmentShader: LIGHT_FRAG,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      fog: false,
    });
    this.lightMat = mat;
    const m = new THREE.Mesh(geo, mat);
    m.name = 'abyss.light';
    m.frustumCulled = false;
    m.renderOrder = 5;
    m.visible = false;
    m.userData.noOriginShift = true;
    m.userData.owner = 'abyss';
    ctx.engine.scene.add(m);
    this.light = m;

    // ── particles: one instanced quad ──
    const phone = ctx.quality.level === 'low' || (ctx.quality.current as { npcCount?: number }).npcCount === 0;
    const N = (this.N = phone ? AB.particlesPhone : AB.particlesDesktop);
    this.snowN = Math.floor(N * 0.35);
    this.P = new Float32Array(N * 8);
    const q = new THREE.InstancedBufferGeometry();
    q.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, 0]), 3));
    q.setIndex([0, 1, 2, 0, 2, 3]);
    this.iPos = new THREE.InstancedBufferAttribute(new Float32Array(N * 4), 4);
    this.iPos.setUsage(THREE.DynamicDrawUsage);
    this.iKind = new THREE.InstancedBufferAttribute(new Float32Array(N * 2), 2);
    this.iKind.setUsage(THREE.DynamicDrawUsage);
    q.setAttribute('iPos', this.iPos);
    q.setAttribute('iKind', this.iKind);
    q.instanceCount = N;
    const pm = new THREE.ShaderMaterial({
      name: 'abyss.particles',
      uniforms: { uTint: { value: new THREE.Color() } },
      vertexShader: P_VERT,
      fragmentShader: P_FRAG,
      transparent: true,
      depthWrite: false,
      fog: false,
    });
    this.pMat = pm;
    const pmesh = new THREE.Mesh(q, pm);
    pmesh.name = 'abyss.particles';
    pmesh.frustumCulled = false;
    pmesh.renderOrder = 6;
    pmesh.visible = false;
    pmesh.userData.noOriginShift = true;
    pmesh.userData.owner = 'abyss';
    ctx.engine.scene.add(pmesh);
    this.parts = pmesh;
    for (let i = 0; i < this.snowN; i++) this.P[i * 8 + 7] = -1; // snow: placed on first dive
    warmMaterials(ctx, [{ material: mat, geometry: geo }, { material: pm, geometry: q }]);
    this.offs.push(
      ctx.events.on('originShift', ({ delta }) => {
        this.netCX -= delta.x;
        this.netCZ -= delta.z;
        const P = this.P;
        for (let i = 0; i < this.N; i++) {
          P[i * 8] -= delta.x;
          P[i * 8 + 2] -= delta.z;
        }
      }),
    );
  }

  private netMap = new Int32Array(0);
  private netBase = 0;
  private netH = new Float32Array(0);

  /** A puff of bubbles at a LOCAL point (n, spread m, up speed m/s). */
  bubbles(x: number, y: number, z: number, n: number, spread: number, vy = 1.5): void {
    this.emit(0, x, y, z, n, spread, vy, 0.25 + spread * 0.04, 6);
  }

  /** A silt cloud on the seabed (LOCAL). */
  silt(x: number, y: number, z: number, n: number, spread: number): void {
    this.emit(2, x, y, z, n, spread, 0.4, 1.6 + spread * 0.15, 9);
  }

  private emit(kind: number, x: number, y: number, z: number, n: number, spread: number, vy: number, size: number, life: number): void {
    if (!this.N || this.k < 0.01) return;
    const P = this.P;
    const K = this.iKind!.array as Float32Array;
    const span = this.N - this.snowN;
    for (let j = 0; j < n; j++) {
      const i = this.snowN + (this.next++ % span);
      const o = i * 8;
      P[o] = x + (Math.random() - 0.5) * spread;
      P[o + 1] = y + (Math.random() - 0.5) * spread * 0.5;
      P[o + 2] = z + (Math.random() - 0.5) * spread;
      P[o + 3] = size * (0.5 + Math.random());
      P[o + 4] = (Math.random() - 0.5) * spread * 0.3;
      P[o + 5] = vy * (0.6 + Math.random() * 0.8);
      P[o + 6] = (Math.random() - 0.5) * spread * 0.3;
      P[o + 7] = life * (0.6 + Math.random() * 0.6);
      K[i * 2] = kind;
    }
  }

  update(realDt: number, dt: number): void {
    const ctx = this.ctx;
    const cam = ctx.engine.camera;
    const t = ctx.terrain as { waterInfo?: (x: number, z: number, out?: typeof WI) => typeof WI } | undefined;
    const I = t?.waterInfo ? t.waterInfo(cam.position.x, cam.position.z, WI) : null;
    const env = ctx.env as unknown as { underwater?: { k: number; far: number; light: number; color: THREE.Color }; waveHeightAt?: (x: number, z: number, l?: number) => number };
    let under = false;
    if (I && (I.kind === 'sea' || I.kind === 'lake')) {
      const surf = I.level + (env.waveHeightAt ? env.waveHeightAt(cam.position.x, cam.position.z, I.level) : 0);
      this.level = I.level;
      this.depth = surf - cam.position.y;
      under = this.depth > 0.15;
      // T5 hook (T5-N07): inside a dry Sea Tube bore there is no sea (the glass gallery keeps a soft sea look)
      if (under && SHELTER.fn) {
        const sh = SHELTER.fn(cam.position.x, cam.position.y, cam.position.z);
        if (sh === 1) under = false;
        else if (sh === 2) this.depth = Math.min(this.depth, 6);
      }
    } else {
      this.level = NaN;
      this.depth = -1;
    }
    // snaps (a short blend: the camera dips through the surface in one frame)
    this.k += ((under ? 1 : 0) - this.k) * Math.min(1, realDt * 14);
    if (!under && this.k < 0.02) this.k = 0;
    const k = this.k;
    const uw = env.underwater;
    const d = Math.max(0, this.depth);
    const night = GLOBAL_UNIFORMS.uNight.value;
    const day = 0.12 + 0.88 * (1 - night);
    if (uw) {
      uw.k = k;
      const dk = Math.min(1, d / 150);
      uw.far = THREE.MathUtils.lerp(AB.fogFarTop, AB.fogFarDeep, Math.min(1, d / 200)) * (0.75 + 0.25 * day);
      uw.light = Math.max(0.05, Math.exp((Math.log(Math.max(0.02, AB.deepLight)) * d) / 100));
      uw.color.copy(TURQ).lerp(INK, Math.sqrt(dk)).multiplyScalar(day);
      // F18 bioluminescent seas: a cold glow in the water at night
      const bio = (GLOBAL_UNIFORMS as unknown as { uBiolum?: { value: number } }).uBiolum?.value ?? 0;
      if (bio > 0.01) uw.color.lerp(_c.setRGB(0.02, 0.18, 0.22), bio * night * 0.6);
    }
    this.muffleHz = k > 0.5 ? AB.muffleHz + (1 - k) * 4000 : 20000;
    const show = k > 0.5;
    if (this.light) this.light.visible = show;
    if (this.parts) this.parts.visible = show;
    if (!show) return;

    // ── light mesh ──
    const mat = this.lightMat!;
    const u = mat.uniforms;
    const lvl = this.level;
    (u.uCone.value as THREE.Vector3).set(cam.position.x, lvl, cam.position.z);
    const sunUp = Math.max(0, GLOBAL_UNIFORMS.uSunDir.value.y);
    _c2.copy(GLOBAL_UNIFORMS.uSunColor.value).multiplyScalar(sunUp);
    (u.uSunCol.value as THREE.Color).copy(_c2).lerp(uw?.color ?? _c2, 0.3);
    const L = u.uLight.value as THREE.Vector4;
    const raysOn = ctx.quality.level !== 'low';
    L.x = raysOn ? 0.18 * Math.exp(-d / 60) : 0;
    L.y = 0.55;
    L.z = lvl;
    this.updateNet(cam.position.x, cam.position.z, lvl);
    (u.uNet.value as THREE.Vector3).set(this.netCX, 0, this.netCZ);

    // ── particles ──
    (this.pMat!.uniforms.uTint.value as THREE.Color).copy(uw?.color ?? TURQ);
    this.stepParticles(dt, realDt, cam.position, lvl);
  }

  /** Sample the seabed under the caustic net one row per frame (the net snaps to 32 m around the camera). */
  private updateNet(cx: number, cz: number, lvl: number): void {
    const sx = Math.round(cx / SNAP) * SNAP;
    const sz = Math.round(cz / SNAP) * SNAP;
    if (sx !== this.netCX || sz !== this.netCZ) {
      this.netCX = sx;
      this.netCZ = sz;
      this.netDirty = NV;
      this.netRow = 0;
    }
    const t = this.ctx.terrain as { waterInfo?: (x: number, z: number, out?: typeof WI) => typeof WI } | undefined;
    const H = this.netH;
    const rows = this.netDirty > 0 ? 3 : 1;
    for (let r = 0; r < rows; r++) {
      const gz = this.netRow;
      this.netRow = (this.netRow + 1) % NV;
      if (this.netDirty > 0) this.netDirty--;
      for (let gx = 0; gx < NV; gx++) {
        const x = sx - NET / 2 + gx * CELL;
        const z = sz - NET / 2 + gz * CELL;
        const I = t?.waterInfo ? t.waterInfo(x, z, WI) : null;
        const g = I && Number.isFinite(I.ground) ? I.ground : -1e4;
        // only under the water: dry ground has no caustics (pushed far down = invisible)
        H[gz * NV + gx] = I && I.kind !== 'none' && g < lvl - 0.5 ? g + 0.35 : -1e4;
      }
    }
    const pos = this.netPos!;
    const base = this.netBase;
    const map = this.netMap;
    for (let i = 0; i < map.length; i++) pos[(base + i) * 3 + 1] = H[map[i]];
    this.netAttr!.needsUpdate = true;
  }

  private stepParticles(dt: number, realDt: number, cam: THREE.Vector3, lvl: number): void {
    const P = this.P;
    const ip = this.iPos!.array as Float32Array;
    const ik = this.iKind!.array as Float32Array;
    const W = 28;
    const time = GLOBAL_UNIFORMS.uTime.value;
    // marine snow: a box around the camera, slowly sinking, wrapped
    for (let i = 0; i < this.snowN; i++) {
      const o = i * 8;
      if (P[o + 7] < 0) {
        P[o] = cam.x + (Math.random() - 0.5) * W * 2;
        P[o + 1] = cam.y + (Math.random() - 0.5) * W * 2;
        P[o + 2] = cam.z + (Math.random() - 0.5) * W * 2;
        P[o + 3] = 0.05 + Math.random() * 0.09;
        P[o + 7] = 1;
      }
      P[o + 1] -= 0.08 * dt;
      P[o] += Math.sin(time * 0.3 + i) * 0.05 * dt;
      for (let a = 0; a < 3; a += 2) {
        const dd = P[o + a] - (a === 0 ? cam.x : cam.z);
        if (dd > W) P[o + a] -= W * 2;
        else if (dd < -W) P[o + a] += W * 2;
      }
      const dy = P[o + 1] - cam.y;
      if (dy > W) P[o + 1] -= W * 2;
      else if (dy < -W) P[o + 1] += W * 2;
      ip[i * 4] = P[o];
      ip[i * 4 + 1] = Math.min(P[o + 1], lvl - 0.2);
      ip[i * 4 + 2] = P[o + 2];
      ip[i * 4 + 3] = P[o + 3];
      ik[i * 2] = 1;
      ik[i * 2 + 1] = 1;
    }
    // bubbles / silt
    for (let i = this.snowN; i < this.N; i++) {
      const o = i * 8;
      let life = P[o + 7];
      if (life <= 0) {
        ik[i * 2 + 1] = 0;
        continue;
      }
      life -= dt;
      P[o + 7] = life;
      const kind = ik[i * 2];
      if (kind < 0.5) {
        // bubbles accelerate up, wobble, pop at the surface
        P[o + 5] = Math.min(3.2, P[o + 5] + 0.8 * dt);
        P[o + 4] *= 1 - Math.min(1, dt * 1.5);
        P[o + 6] *= 1 - Math.min(1, dt * 1.5);
        P[o] += (P[o + 4] + Math.sin(time * 6 + i) * 0.3) * dt;
        P[o + 1] += P[o + 5] * dt;
        P[o + 2] += (P[o + 6] + Math.cos(time * 5 + i) * 0.3) * dt;
        if (P[o + 1] > lvl - 0.1) P[o + 7] = life = 0;
      } else {
        // silt: billows out, slows, settles
        P[o + 4] *= 1 - Math.min(1, dt * 0.8);
        P[o + 5] *= 1 - Math.min(1, dt * 0.8);
        P[o + 6] *= 1 - Math.min(1, dt * 0.8);
        P[o] += P[o + 4] * dt;
        P[o + 1] += P[o + 5] * dt;
        P[o + 2] += P[o + 6] * dt;
        P[o + 3] += 0.35 * dt;
      }
      ip[i * 4] = P[o];
      ip[i * 4 + 1] = P[o + 1];
      ip[i * 4 + 2] = P[o + 2];
      ip[i * 4 + 3] = P[o + 3];
      ik[i * 2 + 1] = life > 0 ? Math.min(1, life * 0.8) : 0;
    }
    void realDt;
    this.iPos!.needsUpdate = true;
    this.iKind!.needsUpdate = true;
  }

  /** Back above: drop the live bubbles (no frozen puffs on the next dive). */
  clear(): void {
    for (let i = this.snowN; i < this.N; i++) this.P[i * 8 + 7] = 0;
  }

  dispose(): void {
    for (const f of this.offs) f();
    this.offs.length = 0;
    const env = this.ctx.env as unknown as { underwater?: { k: number } };
    if (env.underwater) env.underwater.k = 0;
    for (const m of [this.light, this.parts]) {
      if (!m) continue;
      m.removeFromParent();
      m.geometry.dispose();
      (m.material as THREE.Material).dispose();
    }
    this.light = this.parts = null;
  }
}
