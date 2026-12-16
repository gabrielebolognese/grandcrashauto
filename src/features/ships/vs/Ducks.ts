import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { setUpdateRange } from '../../../core/nogc';
import { GLOBAL_UNIFORMS } from '../../../core/uniforms';
import { warmMaterials } from '../../../core/warm';
import type { GameContext } from '../../../game/contracts';
import { SHIPS_CFG } from '../config';

/** instances: two bursts of 1,500 can float at once (a third reuses the oldest) */
const DUCKS = 3000;
const OFF = -1e9;
const _up = new THREE.Vector3();

const VERT = /* glsl */ `
attribute vec3 aCol;
attribute vec4 aO;
attribute vec4 aV;
uniform float uT;
uniform float uLife;
uniform float uSize;
uniform vec2 uDrift;
uniform vec4 uPush;
varying vec3 vCol;
varying vec3 vN;
varying float vD;
void main() {
  vCol = aCol;
  vN = vec3(0.0, 1.0, 0.0);
  vD = 0.0;
  float a = uT - aO.w;
  float sink = max(0.0, a - uLife);
  if (aO.w < -1e8 || a < 0.0 || sink > 25.0) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
  float ph = aV.w;
  // out of the burst: a ballistic arc until it lands back on the water
  float tl = max(0.0, 2.0 * aV.y / 9.81);
  float fa = min(a, tl);
  vec3 p = aO.xyz + vec3(aV.x * fa, aV.y * fa - 4.905 * fa * fa, aV.z * fa);
  // afloat: the spread slows in the water, the wind drifts them, they bob
  float wa = max(0.0, a - tl);
  p.xz += aV.xz * (1.0 - exp(-0.5 * wa)) + uDrift * wa;
  if (a >= tl) p.y = aO.y + 0.04 * uSize * sin(wa * 2.3 + ph * 6.2831853);
  // they part around your boat
  vec2 d = p.xz - uPush.xy;
  float dl = length(d);
  if (uPush.w > 0.5 && dl < uPush.z) p.xz += d / max(dl, 0.01) * (uPush.z - dl);
  // after their ten minutes they fill and go under
  p.y -= sink * 0.12;
  float yaw = ph * 6.2831853 + (a < tl ? a * 9.0 : tl * 9.0 + wa * 0.06 * (fract(ph * 3.7) - 0.5));
  float tilt = a < tl ? a * 6.0 * (fract(ph * 7.31) - 0.5) : 0.14 * sin(wa * 1.7 + ph * 11.0);
  float s = uSize * (0.85 + 0.35 * fract(ph * 13.7));
  vec3 lp = position * s;
  float ct = cos(tilt);
  float st = sin(tilt);
  lp = vec3(lp.x, lp.y * ct - lp.z * st, lp.y * st + lp.z * ct);
  vec3 n = vec3(normal.x, normal.y * ct - normal.z * st, normal.y * st + normal.z * ct);
  float cy = cos(yaw);
  float sy = sin(yaw);
  lp = vec3(lp.x * cy + lp.z * sy, lp.y, -lp.x * sy + lp.z * cy);
  vN = vec3(n.x * cy + n.z * sy, n.y, -n.x * sy + n.z * cy);
  vec4 mv = viewMatrix * vec4(p + lp, 1.0);
  vD = -mv.z;
  gl_Position = projectionMatrix * mv;
}
`;

const FRAG = /* glsl */ `
uniform vec3 uSunDir;
uniform float uNight;
uniform vec3 uFogColor;
uniform float uFogNear;
uniform float uFogFar;
varying vec3 vCol;
varying vec3 vN;
varying float vD;
void main() {
  vec3 n = normalize(vN);
  float l = max(dot(n, normalize(uSunDir)), 0.0);
  float day = 1.0 - 0.8 * uNight;
  // rubber: a soft key light, a bright sky fill from above, a glossy rim
  vec3 c = vCol * (0.3 + 0.7 * l + 0.25 * max(n.y, 0.0)) * day + vCol * 0.05;
  c += pow(1.0 - abs(n.y), 3.0) * 0.07 * day;
  float f = smoothstep(uFogNear, uFogFar * 2.5, vD);
  gl_FragColor = vec4(mix(c, uFogColor, f * 0.8), 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

/** A rubber duck (≈ 60 triangles, faces +Z, sits on y = 0): body, head, beak, tail, vertex coloured. */
function duckGeometry(): THREE.BufferGeometry {
  const yellow = new THREE.Color(0xffd21f);
  const orange = new THREE.Color(0xff7a12);
  const part = (g: THREE.BufferGeometry, c: THREE.Color): THREE.BufferGeometry => {
    g.deleteAttribute('uv');
    const n = g.attributes.position.count;
    const col = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      col[i * 3] = c.r;
      col[i * 3 + 1] = c.g;
      col[i * 3 + 2] = c.b;
    }
    g.setAttribute('aCol', new THREE.BufferAttribute(col, 3));
    return g;
  };
  const body = part(new THREE.SphereGeometry(0.2, 7, 4).scale(0.85, 0.62, 1.15).translate(0, 0.08, 0), yellow);
  const head = part(new THREE.SphereGeometry(0.11, 6, 3).translate(0, 0.26, 0.13), yellow);
  const beak = part(new THREE.ConeGeometry(0.045, 0.11, 4).rotateX(Math.PI / 2).translate(0, 0.245, 0.27), orange);
  const tail = part(new THREE.ConeGeometry(0.06, 0.11, 4).rotateX(-0.95).translate(0, 0.16, -0.22), yellow);
  const g = mergeGeometries([body, head, beak, tail], false)!;
  for (const x of [body, head, beak, tail]) x.dispose();
  return g;
}

/**
 * SH05 · Ducks.ts: one spilled container in forty is full of rubber ducks. When it hits the sea it bursts: 1,500 ducks
 * (phones 300) fountain out, rain down around it and bob away for ten minutes — ONE instanced draw, every duck's
 * motion in the vertex shader (arc → splashdown → spreading out under water drag → wind drift → bobbing), parting
 * around the boat you drive. A squeaky chorus on ctx.audio.ac. Bursts reuse the oldest ducks (a ring).
 */
export class Ducks {
  private mesh: THREE.Mesh | null = null;
  private geo: THREE.InstancedBufferGeometry | null = null;
  private mat: THREE.ShaderMaterial | null = null;
  private aO: THREE.InstancedBufferAttribute | null = null;
  private aV: THREE.InstancedBufferAttribute | null = null;
  private cursor = 0;
  private used = 0;
  private clock = 0;
  private lastBurst = -1e9;
  /** ducks per burst (1,500 / phones 300); the ring holds two bursts */
  private cap = 1500;
  readonly stats = { bursts: 0, ducks: 0 };
  /** the boat they part around (LOCAL x, z, radius; w = 1 when active) — written by the owner every frame */
  readonly push = new THREE.Vector4();

  constructor(private ctx: GameContext) {}

  init(): void {
    const base = duckGeometry();
    const geo = new THREE.InstancedBufferGeometry();
    geo.index = base.index;
    for (const k of Object.keys(base.attributes)) geo.setAttribute(k, base.attributes[k]);
    const o = new Float32Array(DUCKS * 4);
    for (let i = 0; i < DUCKS; i++) o[i * 4 + 3] = OFF;
    this.aO = new THREE.InstancedBufferAttribute(o, 4);
    this.aV = new THREE.InstancedBufferAttribute(new Float32Array(DUCKS * 4), 4);
    this.aO.setUsage(THREE.DynamicDrawUsage);
    this.aV.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('aO', this.aO);
    geo.setAttribute('aV', this.aV);
    geo.instanceCount = 0;
    geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e9);
    this.geo = geo;
    const U = GLOBAL_UNIFORMS;
    this.mat = new THREE.ShaderMaterial({
      name: 'ships.ducks',
      vertexShader: VERT,
      fragmentShader: FRAG,
      uniforms: {
        uT: { value: 0 },
        uLife: { value: SHIPS_CFG.duckLife },
        uSize: { value: SHIPS_CFG.duckSize },
        uDrift: { value: new THREE.Vector2() },
        uPush: { value: this.push },
        uSunDir: U.uSunDir,
        uNight: U.uNight,
        uFogColor: U.uFogColor,
        uFogNear: U.uFogNear,
        uFogFar: U.uFogFar,
      },
    });
    const mesh = new THREE.Mesh(geo, this.mat);
    mesh.name = 'ships.ducks';
    mesh.frustumCulled = false;
    mesh.matrixAutoUpdate = false;
    mesh.visible = false;
    mesh.userData.noOriginShift = true; // the burst points are LOCAL attributes (shifted in shift())
    mesh.userData.owner = 'ships';
    this.ctx.engine.scene.add(mesh);
    this.mesh = mesh;
    this.cap = Math.max(1, Math.min(DUCKS / 2, this.ctx.quality.isMobile ? SHIPS_CFG.duckCountPhone : SHIPS_CFG.duckCount));
    // the program compiles behind the loading bar (first burst: no hitch)
    try {
      warmMaterials(this.ctx, [{ material: this.mat, geometry: geo }]);
    } catch {
      /* warm-up is best effort */
    }
  }

  dispose(): void {
    this.mesh?.removeFromParent();
    this.geo?.dispose();
    this.mat?.dispose();
    this.mesh = null;
    this.geo = null;
    this.mat = null;
  }

  /** Afloat now (not sunk yet). */
  get alive(): number {
    return this.clock - this.lastBurst < SHIPS_CFG.duckLife + 25 ? this.used : 0;
  }

  /**
   * A duck container bursts at a LOCAL point on the water (still level `lvl`): `vel` = the box's velocity (the
   * fountain leans with it).
   */
  burst(at: THREE.Vector3, lvl: number, vel: THREE.Vector3 | null): void {
    const geo = this.geo;
    const aO = this.aO;
    const aV = this.aV;
    if (!geo || !aO || !aV || !this.mesh) return;
    const n = this.cap;
    const ring = n * 2;
    const o = aO.array as Float32Array;
    const v = aV.array as Float32Array;
    const t = this.clock;
    const vx = vel ? Math.max(-6, Math.min(6, vel.x * 0.3)) : 0;
    const vz = vel ? Math.max(-6, Math.min(6, vel.z * 0.3)) : 0;
    for (let k = 0; k < n; k++) {
      const i = (this.cursor + k) % ring;
      const a = Math.random() * Math.PI * 2;
      // most pop out low and close, some fly high and far: a fountain
      const up = Math.random();
      const hs = 1.5 + Math.random() * Math.random() * 9;
      o[i * 4] = at.x + Math.cos(a) * Math.random() * 1.5;
      o[i * 4 + 1] = lvl;
      o[i * 4 + 2] = at.z + Math.sin(a) * Math.random() * 1.5;
      o[i * 4 + 3] = t + Math.random() * 0.35;
      v[i * 4] = Math.cos(a) * hs + vx;
      v[i * 4 + 1] = 2 + up * up * 15;
      v[i * 4 + 2] = Math.sin(a) * hs + vz;
      v[i * 4 + 3] = Math.random();
    }
    this.cursor = (this.cursor + n) % ring;
    this.used = Math.min(ring, this.used + n);
    setUpdateRange(aO, ring * 4);
    setUpdateRange(aV, ring * 4);
    geo.instanceCount = this.used;
    this.mesh.visible = true;
    this.lastBurst = t;
    this.stats.bursts++;
    this.stats.ducks += n;
    this.squeak(at, 14);
    try {
      this.ctx.fx.splash?.({ position: at, velocity: _up.set(0, 9, 0), size: 4 });
    } catch {
      /* fx gone */
    }
  }

  /** Per frame (game dt): the shader clock, the wind drift, hide them once they are all gone. */
  update(dt: number): void {
    this.clock += dt;
    const mat = this.mat;
    if (!mat || !this.mesh?.visible) return;
    const U = mat.uniforms;
    U.uT.value = this.clock;
    U.uLife.value = SHIPS_CFG.duckLife;
    U.uSize.value = SHIPS_CFG.duckSize;
    const w = this.ctx.env.wind;
    if (w) (U.uDrift.value as THREE.Vector2).set(w.x * SHIPS_CFG.duckLeeway, w.z * SHIPS_CFG.duckLeeway);
    if (this.clock - this.lastBurst > SHIPS_CFG.duckLife + 26) this.clear();
  }

  /** R / reset: every duck gone. */
  clear(): void {
    const aO = this.aO;
    if (!aO || !this.geo || !this.mesh) return;
    const o = aO.array as Float32Array;
    for (let i = 0; i < DUCKS; i++) o[i * 4 + 3] = OFF;
    setUpdateRange(aO, DUCKS * 4);
    this.geo.instanceCount = 0;
    this.mesh.visible = false;
    this.used = 0;
    this.cursor = 0;
  }

  /** Floating origin: the burst points are LOCAL. */
  shift(dx: number, dz: number): void {
    const aO = this.aO;
    if (!aO || !this.mesh?.visible) return;
    const o = aO.array as Float32Array;
    for (let i = 0; i < DUCKS; i++) {
      if (o[i * 4 + 3] < -1e8) continue;
      o[i * 4] -= dx;
      o[i * 4 + 2] -= dz;
    }
    this.push.x -= dx;
    this.push.y -= dz;
    setUpdateRange(aO, DUCKS * 4);
  }

  /** A chorus of rubber squeaks (pitch-rising square chirps through a band-pass), delayed by the distance. */
  private squeak(pos: THREE.Vector3, n: number): void {
    const ac = (this.ctx.audio as unknown as { ac?: AudioContext | null }).ac ?? null;
    if (!ac || ac.state !== 'running') return;
    const s = this.ctx.settings.values;
    const vol = s.muted ? 0 : s.masterVolume * s.sfxVolume;
    const d = this.ctx.engine.camera.position.distanceTo(pos);
    const g = vol * Math.min(1, 80 / (80 + d)) * 0.3;
    if (g < 0.004) return;
    const t0 = ac.currentTime + 0.03 + Math.min(4, d / 343);
    const out = ac.createGain();
    out.gain.value = g;
    out.connect(ac.destination);
    for (let k = 0; k < n; k++) {
      const t = t0 + (k < 3 ? k * 0.07 : Math.random() * 2.2);
      const f0 = 1200 + Math.random() * 1100;
      const o = ac.createOscillator();
      o.type = 'square';
      o.frequency.setValueAtTime(f0, t);
      o.frequency.linearRampToValueAtTime(f0 * 1.5, t + 0.05);
      o.frequency.linearRampToValueAtTime(f0 * 0.92, t + 0.14);
      const bp = ac.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.value = f0 * 1.25;
      bp.Q.value = 2.5;
      const e = ac.createGain();
      e.gain.setValueAtTime(0, t);
      e.gain.linearRampToValueAtTime(0.5, t + 0.012);
      e.gain.exponentialRampToValueAtTime(0.001, t + 0.17);
      o.connect(bp);
      bp.connect(e);
      e.connect(out);
      o.start(t);
      o.stop(t + 0.2);
    }
    setTimeout(() => out.disconnect(), (t0 - ac.currentTime + 3) * 1000);
  }
}
