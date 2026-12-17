import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { GameContext } from '../../game/contracts';
import { CFG } from './config';
import { isCrystalKind } from './resonance';
import '../../terrain/api';

/**
 * B13 · prism light: 06:00–09:00 and 17:00–20:00 the 6 nearest crystal giants throw rainbow shafts away from the low
 * sun, bent down onto the plateau (refraction), fanning out where they hit the ground. ONE additive instanced draw:
 * a ribbon (x −0.5..0.5 across, y 0..1 along) turned round its own axis toward the camera in the vertex shader; the
 * instance matrix carries the start (column 3), the axis × length (column 1) and the width (column 0). Positions
 * LOCAL, rebuilt every 0.4 s (and on originShift) from the giants list; intensity from the clock, the cloud cover,
 * the rain and the biome. Off on low quality.
 */

const MAX = 8;
const VERT = /* glsl */ `
uniform float uK;
varying vec2 vUv;
varying float vSeed;
void main() {
  vec3 p0 = instanceMatrix[3].xyz;
  vec3 ax = instanceMatrix[1].xyz;
  float w = length(instanceMatrix[0].xyz);
  vec3 along = p0 + ax * position.y;
  vec3 toCam = normalize(cameraPosition - along);
  vec3 side = cross(normalize(ax), toCam);
  float sl = length(side);
  side = sl > 1e-4 ? side / sl : vec3(1.0, 0.0, 0.0);
  float spread = mix(0.3, 1.7, position.y);
  vec3 wp = along + side * position.x * w * spread;
  vUv = vec2(position.x + 0.5, position.y);
  vSeed = fract(p0.x * 0.0131 + p0.z * 0.0071);
  gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
}`;
const FRAG = /* glsl */ `
uniform float uK;
uniform float uTime;
varying vec2 vUv;
varying float vSeed;
vec3 spectrum(float t) {
  return clamp(vec3(abs(t * 6.0 - 3.0) - 1.0, 2.0 - abs(t * 6.0 - 2.0), 2.0 - abs(t * 6.0 - 4.0)), 0.0, 1.0);
}
void main() {
  vec3 c = spectrum(0.02 + vUv.x * 0.8);
  float edge = smoothstep(0.0, 0.2, vUv.x) * smoothstep(1.0, 0.8, vUv.x);
  float along = smoothstep(0.0, 0.1, vUv.y) * (1.0 - smoothstep(0.62, 1.0, vUv.y));
  float shimmer = 0.72 + 0.28 * sin(uTime * 1.1 + vUv.y * 11.0 + vSeed * 40.0);
  // a brighter splash where the shaft meets the ground
  float foot = smoothstep(0.55, 0.85, vUv.y) * (1.0 - smoothstep(0.85, 1.0, vUv.y)) * 0.6;
  gl_FragColor = vec4(c * edge * (along + foot) * shimmer * uK, 1.0);
}`;

const _m = new THREE.Matrix4();
const _d = new THREE.Vector3();

export class PrismShafts {
  readonly mesh: THREE.InstancedMesh;
  readonly material: THREE.ShaderMaterial;
  private uK = { value: 0 };
  private scanT = 0;
  private k = 0;
  stats = { shafts: 0, k: 0 };
  /** `prism force`: ignore the hour window (filming). */
  force = false;

  constructor(private ctx: GameContext) {
    const g = new THREE.BufferGeometry();
    // a 2 × 8 strip (x across, y along)
    const pos: number[] = [];
    const idx: number[] = [];
    const N = 8;
    for (let j = 0; j <= N; j++) {
      const y = j / N;
      pos.push(-0.5, y, 0, 0.5, y, 0);
      if (j < N) {
        const a = j * 2;
        idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
      }
    }
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setIndex(idx);
    this.material = new THREE.ShaderMaterial({
      name: 'crystals.prism',
      uniforms: { uK: this.uK, uTime: GLOBAL_UNIFORMS.uTime },
      vertexShader: VERT,
      fragmentShader: FRAG,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      fog: false,
    });
    this.mesh = new THREE.InstancedMesh(g, this.material, MAX);
    this.mesh.name = 'crystals.prism';
    this.mesh.userData.owner = 'crystals';
    this.mesh.userData.noOriginShift = true;
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 6;
    this.mesh.count = 0;
    this.mesh.visible = false;
  }

  /** 0..1 strength of the prism light now (hour window, sky, weather). */
  private strength(): number {
    const ctx = this.ctx;
    if (this.ctx.quality.level === 'low' || !CFG.prism.on) return 0;
    const h = ctx.env.clockHours ?? 12;
    const [a0, a1, b0, b1] = CFG.prism.hours;
    const win = (lo: number, hi: number) => Math.min(Math.max(0, Math.min(1, (h - lo) / 0.6)), Math.max(0, Math.min(1, (hi - h) / 0.6)));
    let k = this.force ? 1 : Math.max(win(a0, a1), win(b0, b1));
    const sunY = GLOBAL_UNIFORMS.uSunDir.value.y;
    if (sunY < -0.02) k = 0;
    const w = ctx.env.weather;
    if (w) k *= Math.max(0, 1 - 0.9 * Math.max(w.cloudCover * 0.85, w.rain, w.fog * 0.8));
    return k;
  }

  update(dt: number, active: boolean): void {
    const target = active ? this.strength() : 0;
    this.k += (target - this.k) * Math.min(1, dt * 1.5);
    this.uK.value = this.k * CFG.prism.intensity;
    this.stats.k = this.k;
    if (this.k < 0.01) {
      if (this.mesh.visible) {
        this.mesh.visible = false;
        this.mesh.count = 0;
        this.stats.shafts = 0;
      }
      return;
    }
    this.scanT -= dt;
    if (this.scanT <= 0) {
      this.scanT = 0.4;
      this.scan();
    }
    this.mesh.visible = this.mesh.count > 0;
  }

  /** The nearest standing crystal giants → shafts away from the sun. */
  scan(): void {
    const ctx = this.ctx;
    const G = ctx.terrain?.giants;
    const cam = ctx.engine.camera.position;
    let n = 0;
    if (G) {
      let list: ReturnType<typeof G.near> = [];
      try {
        list = G.near(cam.x, cam.z, CFG.prism.range);
      } catch {
        list = [];
      }
      const sun = GLOBAL_UNIFORMS.uSunDir.value;
      // away from the sun, bent down onto the ground (low sun → a long shaft across the plateau)
      _d.set(-sun.x, -Math.max(0.08, sun.y) - 0.32, -sun.z).normalize();
      const off = ctx.origin.offset;
      const want = Math.min(MAX, CFG.prism.count);
      for (const g of list) {
        if (n >= want) break;
        if (g.state !== 'standing' || !isCrystalKind(g.kind) || g.height < 25) continue;
        const x = g.ax - off.x;
        const z = g.az - off.z;
        const y = g.ay + g.height * 0.55;
        const drop = y - g.ay + 4;
        const L = Math.min(CFG.prism.length * Math.min(1.6, g.height / 200 + 0.5), drop / Math.max(0.05, -_d.y));
        const W = CFG.prism.width * Math.min(2.2, Math.max(0.5, g.height / 160));
        // start just outside the crystal on its shadow side
        const r = Math.min(40, g.radius * 0.6);
        _m.set(W, _d.x * L, 0, x + _d.x * r, 0, _d.y * L, 0, y, 0, _d.z * L, 1, z + _d.z * r, 0, 0, 0, 1);
        this.mesh.setMatrixAt(n++, _m);
      }
    }
    this.mesh.count = n;
    this.mesh.instanceMatrix.needsUpdate = true;
    this.stats.shafts = n;
  }

  onOriginShift(): void {
    this.scanT = 0;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.mesh.geometry.dispose();
    this.material.dispose();
    this.mesh.dispose();
  }
}
