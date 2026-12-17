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
varying vec3 vN;
varying vec3 vWorld;
varying float vH;
varying float vTrueDist;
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
varying vec3 vN;
varying vec3 vWorld;
varying float vH;
varying float vTrueDist;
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

/** Same as the shader's holeK: writes scale + push into HOLE_OUT. */
const HOLE_OUT = { k: 1, px: 0, pz: 0 };
function smooth(a: number, b: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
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

  constructor() {
    const cfg = CONFIG.env.clouds;
    this.spread = cfg.spread;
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
      },
      vertexShader: VERT,
      fragmentShader: FRAG,
      fog: false,
    });
    this.mesh = new THREE.InstancedMesh(this.geo, this.mat, mats.length);
    for (let i = 0; i < mats.length; i++) this.mesh.setMatrixAt(i, mats[i]);
    this.mesh.instanceMatrix.needsUpdate = true;
    this.geo.setAttribute('aCloud', new THREE.InstancedBufferAttribute(new Float32Array(info), 4));
    // T4 hook (B22): cube clouds share the instance attribute
    this.cubeGeo = new THREE.BoxGeometry(1.7, 1.7, 1.7);
    this.cubeGeo.deleteAttribute('uv');
    this.cubeGeo.setAttribute('aCloud', this.geo.getAttribute('aCloud'));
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
    if (!this.mesh.visible) return 0;
    const period = this.spread * 2;
    let best = 0;
    const n = this.puffEnd.findIndex((e) => e >= this.mesh.count) + 1 || this.clouds.length;
    const anyHole = this.holes[0].u.z > 0 || this.holes[1].u.z > 0;
    for (let i = 0; i < n; i++) {
      const c = this.clouds[i];
      if (cam.y < c.base - 20 || cam.y > c.base + c.height * 1.3) continue;
      let rx = c.x + this.driftU.x - cam.x;
      let rz = c.z + this.driftU.y - cam.z;
      rx = ((((rx + this.spread) % period) + period) % period) - this.spread;
      rz = ((((rz + this.spread) % period) + period) % period) - this.spread;
      let k = 1;
      if (anyHole) {
        const h = this.holeAt(cam.x + rx + this.ox, cam.z + rz + this.oz);
        if (h.k < 0.02) continue; // gone: this cloud is inside a hole
        k = h.k;
        rx += h.px;
        rz += h.pz;
      }
      if (rx * rx + rz * rz > c.radius * c.radius * k * k) continue;
      // Camera position relative to the wrapped cloud centre.
      const px = -rx, pz = -rz;
      for (const p of c.puffs) {
        const dx = px - p.x * k, dy = Math.max(cam.y, c.base) - (c.base + (p.y - c.base) * k), dz = pz - p.z * k;
        const d = Math.sqrt(dx * dx + dy * dy * 1.4 + dz * dz) / (p.r * k * this.mat.uniforms.uGrow.value);
        if (d < 1) best = Math.max(best, 1 - d);
      }
    }
    return Math.min(1, best * 2.5);
  }

  dispose(): void {
    this.geo.dispose();
    this.cubeGeo.dispose(); // T4 hook (B22)
    this.mat.dispose();
    this.mesh.dispose();
  }
}
