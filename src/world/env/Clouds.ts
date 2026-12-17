import * as THREE from 'three';
import { mergeVertices } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { CONFIG } from '../../config';
import { GLSL_ENV_PARS, GLSL_OUTPUT, envUniforms } from './shaders';

/**
 * Big puffy cumulus: ONE InstancedMesh of low-poly smooth puffs (42 verts each), clustered into clouds with flat
 * bottoms. Clouds drift with the wind and wrap around the camera (whole clouds wrap, never single puffs).
 * Clouds farther than the camera's far plane are pulled in radially (same direction & angular size) so the cloud
 * field can extend for kilometres regardless of `camera.far`. Shading: sun wrap lighting, darker lavender bases,
 * silver lining toward the sun, aerial haze. Fly-through: dithered fade near the camera + whiteout fog (Environment).
 */

const VERT = /* glsl */ `
uniform vec2 uDrift;     // wind drift minus floating origin, wrapped (m)
uniform float uGrow;     // puff growth with cloud cover
uniform float uSpread;   // half size of the wrapping field
uniform float uRMax;     // pull-in radius (inside camera.far)
uniform vec4 uHole0;     // cloud holes (H07 Sky Orb): ABSOLUTE x, z, current radius (0 = off), unused
uniform vec4 uHole1;
uniform vec3 uOrigin;    // floating origin (absolute = local + uOrigin)
uniform float uPixelSky; // T4 hook (B22): > 0.5 = cube clouds (box geometry swapped in by update())
attribute vec4 aCloud;   // cloud centre x, z, base y, cloud height
attribute vec4 aCarve;   // F17: x = carve 0..1 (shrinks the puff toward its centre), yzw = push (m) away from the path
uniform vec4 uHoles[16]; // F17: blast holes: LOCAL x, y, z, radius (0 = none); puffs inside shrink away
varying vec3 vN;
varying vec3 vWorld;
varying float vH;
varying float vTrueDist;
varying float vCell;
// Cloud-free disc: x = cloud scale (0 inside, 1 outside), yz = outward push (the blast shoves the rim clouds out).
vec3 holeK(vec2 absC, vec4 h) {
  if (h.z <= 0.0) return vec3(1.0, 0.0, 0.0);
  vec2 d2 = absC - h.xy;
  float d = length(d2);
  float k = smoothstep(h.z * 0.55, h.z * 1.05, d);
  float push = h.z * 0.3 * (1.0 - smoothstep(h.z * 0.5, h.z * 1.6, d));
  vec2 dir = d > 1.0 ? d2 / d : vec2(1.0, 0.0);
  return vec3(k, dir * push);
}
void main() {
  vec2 c = aCloud.xy + uDrift;
  vec2 rel = mod(c - cameraPosition.xz + uSpread, 2.0 * uSpread) - uSpread;
  vec2 centre = cameraPosition.xz + rel;
  vec2 absC = centre + uOrigin.xz;
  vec3 h0 = holeK(absC, uHole0);
  vec3 h1 = holeK(absC, uHole1);
  float hk = h0.x * h1.x;
  centre += h0.yz + h1.yz;
  vec4 lp = instanceMatrix * vec4(position * uGrow, 1.0);
  // T4 hook (B22): cube clouds: axis-aligned blocks on a 40 m grid, flat faces
  if (uPixelSky > 0.5) lp = vec4(floor(instanceMatrix[3].xyz / 40.0 + 0.5) * 40.0 + position * uGrow * length(instanceMatrix[2].xyz), 1.0);
  // F17: tunnels (per-puff carve) and blast holes (per-puff shrink by distance to the hole centre)
  vec3 pc = instanceMatrix[3].xyz;
  if (aCarve.x > 0.0) lp.xyz = pc + (lp.xyz - pc) * (1.0 - 0.85 * aCarve.x) + aCarve.yzw * aCarve.x;
  vec3 pw = vec3(centre.x + pc.x, pc.y, centre.y + pc.z);
  float hs = 1.0;
  for (int i = 0; i < 16; i++) {
    vec4 H = uHoles[i];
    if (H.w <= 0.0) continue;
    hs *= smoothstep(H.w * 0.6, H.w * 1.15, length(pw - H.xyz));
  }
  if (hs < 0.999) lp.xyz = pc + (lp.xyz - pc) * hs;
  // whole clouds shrink toward their base centre inside a hole (no per-puff holes, no new geometry)
  lp.xz *= hk;
  lp.y = aCloud.z + (lp.y - aCloud.z) * hk;
  vec3 wp = vec3(centre.x + lp.x, lp.y, centre.y + lp.z);
  vec3 n = uPixelSky > 0.5 ? normal : normalize(position); // T4 hook (B22): flat cube faces
  float base = aCloud.z;
  if (wp.y < base) {
    wp.y = base + (wp.y - base) * 0.06; // flat cumulus bottoms
    n = normalize(mix(n, vec3(0.0, -1.0, 0.0), 0.75));
  }
  vH = clamp((wp.y - base) / aCloud.w, 0.0, 1.0);
  vCell = step(1500.0, aCloud.w); // F17: storm cells are the only clouds taller than 1.5 km
  vec3 cc = vec3(centre.x, base + aCloud.w * 0.35, centre.y);
  float dc = length(cc - cameraPosition);
  vTrueDist = length(wp - cameraPosition);
  float s = dc > uRMax ? uRMax / dc : 1.0;
  wp = cameraPosition + (wp - cameraPosition) * s;
  vN = n;
  vWorld = wp;
  gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
}
`;

const FRAG = /* glsl */ `
${GLSL_ENV_PARS}
uniform float uCloudHaze;
uniform vec4 uCloudFlash; // F17: a flash inside a storm cell: LOCAL x, y, z, intensity
varying vec3 vN;
varying vec3 vWorld;
varying float vH;
varying float vTrueDist;
varying float vCell;
void main() {
  vec3 toCam = cameraPosition - vWorld;
  float dRender = length(toCam);
  // Dithered fade when the camera flies into a puff.
  if (vTrueDist < 70.0 && envHash12(gl_FragCoord.xy) * 60.0 > vTrueDist - 10.0) discard;
  vec3 V = toCam / dRender;
  vec3 n = normalize(vN);
  vec3 L = uSunDir;
  float wrap = dot(n, L) * 0.5 + 0.5;
  float lit = wrap * mix(0.35, 1.0, smoothstep(0.0, 0.8, vH));
  vec3 col = mix(uCloudShade, uCloudLit, smoothstep(0.15, 0.85, lit));
  // Soft rim light + silver lining when the sun is behind the cloud.
  float rim = pow(1.0 - clamp(abs(dot(n, V)), 0.0, 1.0), 3.0);
  float back = pow(max(dot(-V, L), 0.0), 5.0);
  col += uCloudLit * rim * (0.12 + 1.3 * back);
  col *= 1.4;
  col += uFlashTint * uLightning * 0.85 * (0.4 + vH);
  if (vCell > 0.5) {
    // cumulonimbus: bruised grey-blue towers, near-black bases, the anvil top catching the sun
    col *= mix(0.32, 0.95, smoothstep(0.05, 0.85, vH));
    col = mix(col, col * vec3(0.82, 0.86, 1.05), 0.5);
  }
  if (uCloudFlash.w > 0.001) {
    float fd = length(vWorld - uCloudFlash.xyz);
    col += vec3(0.75, 0.82, 1.0) * uCloudFlash.w * 3.0 * pow(1.0 - min(fd / 900.0, 1.0), 2.0);
  }
  col += uOvTint2 * (1.0 - vH) * 1.4; // W07: cloud bases lit from below (lava glow)
  float haze = 1.0 - exp(-vTrueDist / uCloudHaze);
  col = envHaze(col, -V, haze * 0.92);
  gl_FragColor = vec4(col, 1.0);
  ${GLSL_OUTPUT}
}
`;

/** H07: a cloud-free disc (absolute centre). Opens in `open` s (blast front), then closes over `close` s. */
interface CloudHole {
  ax: number;
  az: number;
  r: number;
  r0: number; // radius when (re)opened
  t: number;
  open: number;
  close: number;
  u: THREE.Vector4; // the shader uniform value (x, z, current radius)
}

const PROBE: CloudProbe = { inside: 0, near: 0, h: 0, cell: false };
const WRAP = { x: 0, z: 0 };
const MAT = new THREE.Matrix4();
const QUAT = new THREE.Quaternion();
const AXIS = new THREE.Vector3(0, 1, 0);
const V1 = new THREE.Vector3();
const V2 = new THREE.Vector3();

/** Same as the shader's holeK: writes scale + push into HOLE_OUT. */
const HOLE_OUT = { k: 1, px: 0, pz: 0 };
function smooth(a: number, b: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
}

/** F17: carved puffs alive at once, seconds to heal. */
const CARVE_MAX = 64;
const CARVE_HEAL = 60;
/** F17: storm-cell slots and puffs per cell. */
const CELL_SLOTS = 2;
const CELL_PUFFS = 110;

/** F17 · what the camera is in / near (Clouds.probe). */
export interface CloudProbe {
  /** 0..1 depth inside a puff (the whiteout). */
  inside: number;
  /** 0..1 proximity: 1 at a puff surface → 0 at `nearDist` m out. */
  near: number;
  /** 0..1 height fraction inside the cloud (0 base, 1 top). */
  h: number;
  /** The nearest cloud is a storm cell. */
  cell: boolean;
}

interface CellInfo extends CloudInfo {
  active: boolean;
  slot0: number;
  age: number;
  flashT: number;
}

interface CloudInfo {
  x: number;
  z: number;
  base: number;
  height: number;
  radius: number;
  puffs: { x: number; y: number; z: number; r: number }[];
}

export class Clouds {
  readonly mesh: THREE.InstancedMesh;
  private geo: THREE.BufferGeometry;
  /** T4 hook (B22): the cube-cloud geometry (same attributes, swapped in while the pixel sky is > 0.5). */
  private cubeGeo: THREE.BufferGeometry;
  private cubeOn = false;
  private mat: THREE.ShaderMaterial;
  private clouds: CloudInfo[] = [];
  private puffEnd: number[] = []; // cumulative instance count after cloud i
  private wind = new THREE.Vector2(); // accumulated drift (absolute)
  private driftU = new THREE.Vector2(); // drift - origin, wrapped (shader + CPU tests)
  private spread: number;
  private holes: CloudHole[] = [];
  private ox = 0; // floating-origin offset of the last update (CPU tests)
  private oz = 0;
  // ── F17 · fly through clouds ──
  /** Per-instance carve (x amount, yzw push), healing over `CARVE_HEAL` s. */
  private carveAttr!: THREE.InstancedBufferAttribute;
  private carveIdx = new Int32Array(CARVE_MAX).fill(-1);
  private carveAmt = new Float32Array(CARVE_MAX);
  private carveN = 0;
  private carveT = 0;
  private carveDirty = false;
  /** Storm cells: CELL_SLOTS clouds of CELL_PUFFS instances at the START of the buffer (zero scale when off). */
  readonly cells: CellInfo[] = [];
  private infoAttr!: THREE.InstancedBufferAttribute;
  /** Blast holes (LOCAL x, y, z, radius) shared with the cloud deck; grow, then heal. */
  readonly holeU: THREE.Vector4[] = [];
  private holeT = new Float32Array(16);
  private holeMax = new Float32Array(16);
  readonly flashU = new THREE.Vector4();
  private grow = 1;

  constructor() {
    const cfg = CONFIG.env.clouds;
    this.spread = cfg.spread;
    for (let i = 0; i < 16; i++) this.holeU.push(new THREE.Vector4());
    const ico = new THREE.IcosahedronGeometry(1, 1);
    ico.deleteAttribute('normal');
    ico.deleteAttribute('uv');
    this.geo = mergeVertices(ico);
    ico.dispose();

    // Deterministic layout (not gameplay-relevant, but keeps screenshots stable).
    let seed = 1234567;
    const rnd = () => {
      seed = (seed * 16807) % 2147483647;
      return (seed - 1) / 2147483646;
    };
    const total = cfg.count;
    const mats: THREE.Matrix4[] = [];
    const info: number[] = [];
    const m = new THREE.Matrix4();
    const q = new THREE.Quaternion();
    const yAxis = new THREE.Vector3(0, 1, 0);
    // F17: storm-cell slots first (zero scale until spawned; the field's clouds follow)
    for (let c = 0; c < CELL_SLOTS; c++) {
      this.cells.push({ x: 0, z: 0, base: cfg.altitudeMin, height: 4000, radius: 0, puffs: [], active: false, slot0: mats.length, age: 0, flashT: 1 });
      for (let p = 0; p < CELL_PUFFS; p++) {
        mats.push(new THREE.Matrix4().makeScale(0, 0, 0));
        info.push(0, 0, cfg.altitudeMin, 4000);
      }
    }
    // Jittered grid so clouds are evenly scattered, never clumped.
    const side = Math.ceil(Math.sqrt(total));
    const cell = (this.spread * 2) / side;
    for (let i = 0; i < total; i++) {
      const gx = i % side;
      const gz = Math.floor(i / side);
      const cx = -this.spread + (gx + 0.15 + rnd() * 0.7) * cell;
      const cz = -this.spread + (gz + 0.15 + rnd() * 0.7) * cell;
      const big = rnd();
      const width = 220 + big * big * 380;
      const base = cfg.altitudeMin + rnd() * (cfg.altitudeMax - cfg.altitudeMin);
      const n = Math.round(cfg.puffsMin + rnd() * (cfg.puffsMax - cfg.puffsMin));
      const ang = rnd() * Math.PI;
      const ca = Math.cos(ang), sa = Math.sin(ang);
      const cloud: CloudInfo = { x: cx, z: cz, base, height: width * 0.55, radius: width * 0.65, puffs: [] };
      for (let p = 0; p < n; p++) {
        const t = n === 1 ? 0 : p / (n - 1);
        // Central puffs bigger and higher (towering middle), edges small and low.
        const along = (t - 0.5) * width * 0.85 + (rnd() - 0.5) * width * 0.12;
        const across = (rnd() - 0.5) * width * 0.38;
        const centrality = 1 - Math.abs(t - 0.5) * 2;
        const r = width * (0.13 + 0.15 * centrality + rnd() * 0.07);
        const y = base + r * (0.25 + 0.5 * centrality) + rnd() * width * 0.05;
        const lx = along * ca - across * sa;
        const lz = along * sa + across * ca;
        cloud.puffs.push({ x: lx, y, z: lz, r });
        q.setFromAxisAngle(yAxis, rnd() * Math.PI * 2);
        m.compose(new THREE.Vector3(lx, y, lz), q, new THREE.Vector3(r * (1 + rnd() * 0.25), r * 0.82, r));
        mats.push(m.clone());
        info.push(cx, cz, base, cloud.height);
      }
      this.clouds.push(cloud);
      this.puffEnd.push(mats.length);
    }
    this.mat = new THREE.ShaderMaterial({
      name: 'env.clouds',
      uniforms: {
        ...envUniforms(),
        uDrift: { value: this.driftU },
        uGrow: { value: 1 },
        uSpread: { value: this.spread },
        uRMax: { value: 1300 },
        uCloudHaze: { value: 2600 },
        uHole0: { value: new THREE.Vector4() },
        uHole1: { value: new THREE.Vector4() },
        uHoles: { value: this.holeU },
        uCloudFlash: { value: this.flashU },
      },
      vertexShader: VERT,
      fragmentShader: FRAG,
      fog: false,
    });
    this.mesh = new THREE.InstancedMesh(this.geo, this.mat, mats.length);
    for (let i = 0; i < mats.length; i++) this.mesh.setMatrixAt(i, mats[i]);
    this.mesh.instanceMatrix.needsUpdate = true;
    this.infoAttr = new THREE.InstancedBufferAttribute(new Float32Array(info), 4);
    this.geo.setAttribute('aCloud', this.infoAttr);
    this.carveAttr = new THREE.InstancedBufferAttribute(new Float32Array(mats.length * 4), 4);
    this.carveAttr.setUsage(THREE.DynamicDrawUsage);
    this.geo.setAttribute('aCarve', this.carveAttr);
    // T4 hook (B22): cube clouds share the instance attribute
    this.cubeGeo = new THREE.BoxGeometry(1.7, 1.7, 1.7);
    this.cubeGeo.deleteAttribute('uv');
    this.cubeGeo.setAttribute('aCloud', this.geo.getAttribute('aCloud'));
    this.cubeGeo.setAttribute('aCarve', this.carveAttr);
    this.mesh.name = 'env.clouds';
    this.mesh.frustumCulled = false;
    this.mesh.matrixAutoUpdate = false;
    this.mesh.userData.noOriginShift = true; // follows the camera; origin handled via uDrift
    const u = this.mat.uniforms;
    for (const v of [u.uHole0.value as THREE.Vector4, u.uHole1.value as THREE.Vector4]) {
      this.holes.push({ ax: 0, az: 0, r: 0, r0: 0, t: 0, open: 1, close: 1, u: v });
    }
  }

  /**
   * H07: punch a cloud-free disc of radius r (m) at the ABSOLUTE point (ax, az). The blast front clears it in ~1.2 s
   * (rim clouds shoved outward into a wall), then it closes over `seconds`. 2 holes at most: a hole near an open one
   * restarts that one, else the free / nearest-to-closing slot is reused.
   */
  addHole(ax: number, az: number, r: number, seconds: number): void {
    if (!Number.isFinite(ax) || !Number.isFinite(az) || !(r > 0)) return;
    const R = Math.min(20000, r);
    let slot: CloudHole | null = null;
    for (const h of this.holes) {
      if (h.u.z > 0 && (h.ax - ax) * (h.ax - ax) + (h.az - az) * (h.az - az) < (h.r + R) * (h.r + R) * 0.25) slot = h;
    }
    if (!slot) {
      for (const h of this.holes) if (h.u.z <= 0) { slot = h; break; }
    }
    if (!slot) {
      // both open: replace the one closest to closing (least remaining time)
      let best = Infinity;
      for (const h of this.holes) {
        const left = h.open + h.close - h.t;
        if (left < best) { best = left; slot = h; }
      }
    }
    if (!slot) return;
    const cur = slot.u.z;
    slot.ax = ax;
    slot.az = az;
    slot.r = Math.max(R, cur);
    slot.r0 = cur;
    slot.open = 1.2 * (1 - Math.min(1, cur / slot.r)) + 0.05; // a re-hit only widens from the current size
    slot.close = Math.max(0.5, Number.isFinite(seconds) ? seconds : 60);
    slot.t = 0;
    slot.u.set(ax, az, Math.max(cur, 1e-3), 0);
  }

  /** Close every hole at once (flat worlds, debug). */
  clearHoles(): void {
    for (const h of this.holes) h.u.z = 0;
  }

  /** Open holes (agent state): absolute x/z + current radius. */
  holeState(): { x: number; z: number; r: number }[] {
    const out: { x: number; z: number; r: number }[] = [];
    for (const h of this.holes) if (h.u.z > 0) out.push({ x: Math.round(h.ax), z: Math.round(h.az), r: Math.round(h.u.z) });
    return out;
  }

  private updateHoles(dt: number): void {
    for (const h of this.holes) {
      if (h.u.z <= 0) continue;
      h.t += dt;
      let R: number;
      if (h.t < h.open) {
        const x = h.t / h.open;
        R = h.r0 + (h.r - h.r0) * (1 - (1 - x) * (1 - x) * (1 - x)); // fast blast front, easing out
      } else {
        const x = Math.min(1, (h.t - h.open) / h.close);
        R = h.r * (1 - x * x * (3 - 2 * x)); // slow at first, then the sky knits shut
      }
      h.u.z = R > 1 ? R : 0;
    }
  }

  /** Scale + push of a cloud whose (unpushed) centre is at ABSOLUTE (ax, az): the shader's holeK × 2. */
  private holeAt(ax: number, az: number): typeof HOLE_OUT {
    HOLE_OUT.k = 1;
    HOLE_OUT.px = 0;
    HOLE_OUT.pz = 0;
    for (const h of this.holes) {
      const R = h.u.z;
      if (R <= 0) continue;
      const dx = ax - h.ax, dz = az - h.az;
      const d = Math.sqrt(dx * dx + dz * dz);
      HOLE_OUT.k *= smooth(R * 0.55, R * 1.05, d);
      const push = R * 0.3 * (1 - smooth(R * 0.5, R * 1.6, d));
      if (d > 1) {
        HOLE_OUT.px += (dx / d) * push;
        HOLE_OUT.pz += (dz / d) * push;
      } else HOLE_OUT.px += push;
    }
    return HOLE_OUT;
  }

  /** Fraction of the clouds to draw (quality). */
  setAmount(fraction: number): void {
    const k = Math.max(1, Math.round(this.clouds.length * Math.min(1, Math.max(0, fraction))));
    this.mesh.count = this.puffEnd[k - 1];
  }

  get triangleCount(): number {
    return ((this.geo.index?.count ?? 0) / 3) * this.mesh.count;
  }

  /**
   * @param wind world wind (m/s), origin floating-origin offset, cover 0..1 (puffs swell as the sky fills in)
   */
  update(camera: THREE.PerspectiveCamera, dt: number, wind: THREE.Vector3, origin: THREE.Vector3, cover: number): void {
    const cfg = CONFIG.env.clouds;
    const period = this.spread * 2;
    this.wind.x = (this.wind.x + wind.x * cfg.windDrift * dt) % period;
    this.wind.y = (this.wind.y + wind.z * cfg.windDrift * dt) % period;
    const m = (v: number) => ((v % period) + period) % period;
    this.driftU.set(m(this.wind.x - origin.x), m(this.wind.y - origin.z));
    this.ox = origin.x;
    this.oz = origin.z;
    this.updateHoles(dt);
    const u = this.mat.uniforms;
    u.uRMax.value = camera.far * 0.9;
    u.uGrow.value = 1 + 0.3 * cover;
    this.grow = u.uGrow.value as number;
    // F17: tunnels heal, blast holes open / close, cells age
    this.updateCarves(dt);
    if (this.carveDirty) {
      this.carveDirty = false;
      this.carveAttr.needsUpdate = true;
    }
    this.updateBlastHoles(dt);
    for (const C of this.cells) if (C.active) C.age += dt;
    const camH = Math.max(0, camera.position.y);
    u.uCloudHaze.value = 2600 * (1 + camH / 1200);
    // T4 hook (B22): the Voxel lands' cube clouds
    const cube = (u.uPixelSky?.value ?? 0) > 0.5;
    if (cube !== this.cubeOn) {
      this.cubeOn = cube;
      this.mesh.geometry = cube ? this.cubeGeo : this.geo;
    }
  }

  /** 0..1 how deep the camera is inside a cloud (for the whiteout fog). */
  insideAmount(cam: THREE.Vector3): number {
    return this.probe(cam, PROBE).inside;
  }

  /**
   * F17: how deep inside / how near a puff the point is (one pass over the drawn clouds + active storm cells):
   * inside 0..1 (whiteout), near 0..1 within `nearDist` m of a puff surface (wisps), the height fraction in that cloud.
   * Carved puffs and blast holes count with their shrunk size.
   */
  probe(cam: THREE.Vector3, out: CloudProbe, nearDist = 120): CloudProbe {
    out.inside = 0;
    out.near = 0;
    out.h = 0.5;
    out.cell = false;
    if (!this.mesh.visible) return out;
    const n = this.puffEnd.findIndex((e) => e >= this.mesh.count) + 1 || this.clouds.length;
    const anyHole = this.holes[0].u.z > 0 || this.holes[1].u.z > 0;
    let bestScore = 0;
    for (let i = -CELL_SLOTS; i < n; i++) {
      const c: CloudInfo = i < 0 ? this.cells[i + CELL_SLOTS] : this.clouds[i];
      if (i < 0 && !(c as CellInfo).active) continue;
      if (cam.y < c.base - 20 - nearDist || cam.y > c.base + c.height * 1.3 + nearDist) continue;
      const w = this.wrapRel(c, cam);
      let rx = w.x;
      let rz = w.z;
      let k = 1;
      if (anyHole) {
        const h = this.holeAt(cam.x + rx + this.ox, cam.z + rz + this.oz);
        if (h.k < 0.02) continue;
        k = h.k;
        rx += h.px;
        rz += h.pz;
      }
      const reach = c.radius * k + nearDist;
      if (rx * rx + rz * rz > reach * reach) continue;
      const px = -rx;
      const pz = -rz;
      const slot0 = i < 0 ? (c as CellInfo).slot0 : i === 0 ? CELL_SLOTS * CELL_PUFFS : this.puffEnd[i - 1];
      const ca = this.carveAttr.array as Float32Array;
      for (let q = 0; q < c.puffs.length; q++) {
        const p = c.puffs[q];
        const carve = ca[(slot0 + q) * 4];
        const pr = p.r * k * this.grow * (1 - 0.85 * carve);
        if (pr < 1) continue;
        const dx = px - p.x * k;
        const dy = Math.max(cam.y, c.base) - (c.base + (p.y - c.base) * k);
        const dz = pz - p.z * k;
        const dd = Math.sqrt(dx * dx + dy * dy * 1.4 + dz * dz);
        const d = dd / pr;
        let score = 0;
        if (d < 1) {
          const ins = 1 - d;
          if (ins > out.inside) out.inside = ins;
          score = 1 + ins;
          out.near = 1;
        } else {
          const nr = 1 - (dd - pr) / nearDist;
          if (nr > out.near) out.near = nr;
          score = nr;
        }
        if (score > bestScore) {
          bestScore = score;
          out.h = Math.min(1, Math.max(0, (cam.y - c.base) / Math.max(1, c.height)));
          out.cell = i < 0;
        }
      }
    }
    out.inside = Math.min(1, out.inside * 2.5);
    out.near = Math.max(0, Math.min(1, out.near));
    return out;
  }

  /** Camera-relative wrapped centre of a cloud (shared with the shader's wrap). */
  private wrapRel(c: CloudInfo, cam: THREE.Vector3): { x: number; z: number } {
    const period = this.spread * 2;
    let rx = c.x + this.driftU.x - cam.x;
    let rz = c.z + this.driftU.y - cam.z;
    rx = ((((rx + this.spread) % period) + period) % period) - this.spread;
    rz = ((((rz + this.spread) % period) + period) % period) - this.spread;
    WRAP.x = rx;
    WRAP.z = rz;
    return WRAP;
  }

  /**
   * F17 tunnels: every puff within `radius` m of the LOCAL path a → b (the camera's wrap) is carved: shrunk toward its
   * centre and pushed away from the path; heals over a minute. Returns how many puffs were carved.
   */
  carvePath(a: THREE.Vector3, b: THREE.Vector3, radius: number, cam: THREE.Vector3): number {
    let carved = 0;
    const n = this.puffEnd.findIndex((e) => e >= this.mesh.count) + 1 || this.clouds.length;
    const abx = b.x - a.x;
    const aby = b.y - a.y;
    const abz = b.z - a.z;
    const L2 = abx * abx + aby * aby + abz * abz;
    for (let i = -CELL_SLOTS; i < n; i++) {
      const c: CloudInfo = i < 0 ? this.cells[i + CELL_SLOTS] : this.clouds[i];
      if (i < 0 && !(c as CellInfo).active) continue;
      const w = this.wrapRel(c, cam);
      const cx = cam.x + w.x;
      const cz = cam.z + w.z;
      // cloud bounding test vs the segment's midpoint
      const mx = (a.x + b.x) / 2 - cx;
      const mz = (a.z + b.z) / 2 - cz;
      const reach = c.radius + radius + Math.sqrt(L2) / 2;
      if (mx * mx + mz * mz > reach * reach) continue;
      const slot0 = i < 0 ? (c as CellInfo).slot0 : i === 0 ? CELL_SLOTS * CELL_PUFFS : this.puffEnd[i - 1];
      for (let q = 0; q < c.puffs.length; q++) {
        const p = c.puffs[q];
        const px = cx + p.x;
        const pz = cz + p.z;
        let t = L2 > 1e-6 ? ((px - a.x) * abx + (p.y - a.y) * aby + (pz - a.z) * abz) / L2 : 0;
        t = t < 0 ? 0 : t > 1 ? 1 : t;
        const qx = px - (a.x + abx * t);
        const qy = p.y - (a.y + aby * t);
        const qz = pz - (a.z + abz * t);
        const d = Math.sqrt(qx * qx + qy * qy + qz * qz);
        const pr = p.r * this.grow;
        if (d > pr + radius) continue;
        const amt = Math.min(1, (pr + radius - d) / (pr * 0.9 + 1));
        const inst = slot0 + q;
        const push = Math.min(radius, pr) * 0.6;
        const k = d > 1 ? push / d : 0;
        if (this.setCarve(inst, amt, qx * k, qy * k * 0.5, qz * k)) carved++;
      }
    }
    return carved;
  }

  private setCarve(inst: number, amt: number, px: number, py: number, pz: number): boolean {
    let slot = -1;
    for (let i = 0; i < CARVE_MAX; i++) if (this.carveIdx[i] === inst) slot = i;
    if (slot < 0) {
      // a free slot, else the most healed one
      let low = Infinity;
      for (let i = 0; i < CARVE_MAX; i++) {
        if (this.carveIdx[i] < 0) {
          slot = i;
          break;
        }
        if (this.carveAmt[i] < low) {
          low = this.carveAmt[i];
          slot = i;
        }
      }
      if (this.carveIdx[slot] >= 0) this.carveAttr.setXYZW(this.carveIdx[slot], 0, 0, 0, 0);
      else this.carveN++;
    }
    if (this.carveIdx[slot] === inst && this.carveAmt[slot] >= amt) return false;
    this.carveIdx[slot] = inst;
    this.carveAmt[slot] = amt;
    this.carveAttr.setXYZW(inst, amt, px, py, pz);
    this.carveDirty = true;
    return true;
  }

  /** Carved puffs alive (healing). */
  get carved(): number {
    return this.carveN;
  }

  private updateCarves(dt: number): void {
    if (this.carveN <= 0) return;
    this.carveT += dt;
    if (this.carveT < 0.25) return;
    const step = this.carveT / CARVE_HEAL;
    this.carveT = 0;
    const arr = this.carveAttr.array as Float32Array;
    for (let i = 0; i < CARVE_MAX; i++) {
      const inst = this.carveIdx[i];
      if (inst < 0) continue;
      const a = Math.max(0, this.carveAmt[i] - step);
      this.carveAmt[i] = a;
      arr[inst * 4] = a;
      if (a <= 0) {
        this.carveIdx[i] = -1;
        this.carveN--;
        arr[inst * 4 + 1] = arr[inst * 4 + 2] = arr[inst * 4 + 3] = 0;
      }
    }
    this.carveDirty = true;
  }

  // ── F17 · storm cells (cumulonimbus) ──

  /** Spawn a storm cell centred at LOCAL (x, z) (a slot is reused: the oldest). Returns the slot. */
  spawnCell(x: number, z: number, seed = Math.random() * 1e9): number {
    const cfg = CONFIG.env.clouds;
    let slot = this.cells.findIndex((c) => !c.active);
    if (slot < 0) slot = this.cells[0].age > this.cells[1].age ? 0 : 1;
    const C = this.cells[slot];
    let s = Math.floor(seed) % 2147483646 || 1;
    const rnd = () => {
      s = (s * 16807) % 2147483647;
      return (s - 1) / 2147483646;
    };
    const period = this.spread * 2;
    C.x = (((x - this.driftU.x) % period) + period) % period;
    C.z = (((z - this.driftU.y) % period) + period) % period;
    C.base = cfg.altitudeMin;
    C.height = 3000 + rnd() * 2000;
    C.radius = 1300;
    C.active = true;
    C.age = 0;
    C.puffs.length = 0;
    const m = MAT;
    const yAxis = AXIS;
    const info = this.infoAttr.array as Float32Array;
    for (let p = 0; p < CELL_PUFFS; p++) {
      const t = p / (CELL_PUFFS - 1);
      let r: number;
      let ring: number;
      let y: number;
      if (t < 0.78) {
        // the tower: wide boiling base, narrowing a little with height
        const u = t / 0.78;
        y = C.base + u * C.height * 0.82;
        r = 230 + 140 * rnd() - 50 * u;
        ring = (380 - 140 * u) * Math.sqrt(rnd());
      } else {
        // the anvil: flat, wide, sheared downwind
        const u = (t - 0.78) / 0.22;
        y = C.base + C.height * (0.84 + 0.12 * rnd());
        r = 260 + 120 * rnd();
        ring = 300 + 900 * Math.sqrt(rnd()) * (0.6 + 0.4 * u);
      }
      const a = rnd() * Math.PI * 2;
      const lx = Math.cos(a) * ring + (t >= 0.78 ? 250 : 0);
      const lz = Math.sin(a) * ring;
      C.puffs.push({ x: lx, y, z: lz, r });
      QUAT.setFromAxisAngle(yAxis, rnd() * Math.PI * 2);
      m.compose(V1.set(lx, y, lz), QUAT, V2.set(r * (1 + rnd() * 0.2), r * (t >= 0.78 ? 0.5 : 0.85), r));
      this.mesh.setMatrixAt(C.slot0 + p, m);
      const k = (C.slot0 + p) * 4;
      info[k] = C.x;
      info[k + 1] = C.z;
      info[k + 2] = C.base;
      info[k + 3] = C.height;
    }
    this.mesh.instanceMatrix.needsUpdate = true;
    this.infoAttr.needsUpdate = true;
    return slot;
  }

  /** Remove every storm cell. */
  clearCells(): void {
    for (const C of this.cells) {
      if (!C.active) continue;
      C.active = false;
      MAT.makeScale(0, 0, 0);
      for (let p = 0; p < CELL_PUFFS; p++) this.mesh.setMatrixAt(C.slot0 + p, MAT);
    }
    this.mesh.instanceMatrix.needsUpdate = true;
  }

  get cellCount(): number {
    let n = 0;
    for (const C of this.cells) if (C.active) n++;
    return n;
  }

  /** LOCAL centre (x, z) of active cell i (camera wrap), or null. */
  cellCentre(i: number, cam: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 | null {
    const C = this.cells[i];
    if (!C?.active) return null;
    const w = this.wrapRel(C, cam);
    return out.set(cam.x + w.x, C.base + C.height * 0.5, cam.z + w.z);
  }

  /** Is the LOCAL point inside a storm cell column (E03 strike attraction)? */
  insideCell(p: THREE.Vector3, cam: THREE.Vector3): boolean {
    for (const C of this.cells) {
      if (!C.active || p.y < C.base - 50 || p.y > C.base + C.height) continue;
      const w = this.wrapRel(C, cam);
      const dx = p.x - (cam.x + w.x);
      const dz = p.z - (cam.z + w.z);
      if (dx * dx + dz * dz < 600 * 600) return true;
    }
    return false;
  }

  /** Flash inside cell `i` at a random puff (LOCAL), intensity 0..1; returns the flash point. */
  cellFlash(i: number, cam: THREE.Vector3, intensity: number, out: THREE.Vector3): THREE.Vector3 | null {
    const C = this.cells[i];
    if (!C?.active || !C.puffs.length) return null;
    const p = C.puffs[Math.floor(Math.random() * C.puffs.length)];
    const w = this.wrapRel(C, cam);
    out.set(cam.x + w.x + p.x, p.y, cam.z + w.z + p.z);
    this.flashU.set(out.x, out.y, out.z, Math.max(this.flashU.w, intensity));
    return out;
  }

  // ── F17 · blast holes (puffs shrink away from a 3D centre; the cloud deck reads the same uniforms) ──

  /** A hole at a LOCAL point: opens at 30 m/s to `radius`, heals over `heal` s. */
  addBlastHole(p: THREE.Vector3, radius: number, heal = 90): void {
    let slot = 0;
    let best = Infinity;
    for (let i = 0; i < 16; i++) {
      const left = this.holeU[i].w <= 0 ? -1 : this.holeMax[i] - this.holeT[i];
      if (left < best) {
        best = left;
        slot = i;
      }
    }
    this.holeU[slot].set(p.x, p.y, p.z, 1);
    this.holeT[slot] = 0;
    this.holeMax[slot] = radius;
    this.holeHeal[slot] = heal;
  }
  private holeHeal = new Float32Array(16);

  get blastHoles(): number {
    let n = 0;
    for (const h of this.holeU) if (h.w > 0) n++;
    return n;
  }

  private updateBlastHoles(dt: number): void {
    for (let i = 0; i < 16; i++) {
      const h = this.holeU[i];
      if (h.w <= 0) continue;
      this.holeT[i] += dt;
      const R = this.holeMax[i];
      const open = R / 30;
      const t = this.holeT[i];
      const r = t < open ? 30 * t : R * (1 - Math.min(1, (t - open) / this.holeHeal[i]));
      h.w = r > 0.5 ? r : 0;
    }
    if (this.flashU.w > 0) this.flashU.w = Math.max(0, this.flashU.w - dt * 4);
  }

  /** Origin shift: the LOCAL hole / flash centres move with the world. */
  shift(dx: number, dz: number): void {
    for (const h of this.holeU) {
      h.x -= dx;
      h.z -= dz;
    }
    this.flashU.x -= dx;
    this.flashU.z -= dz;
  }

  dispose(): void {
    this.geo.dispose();
    this.cubeGeo.dispose(); // T4 hook (B22)
    this.mat.dispose();
    this.mesh.dispose();
  }
}
