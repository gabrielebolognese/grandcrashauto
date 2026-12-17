import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { setUpdateRange } from '../../core/nogc';
import { libMaterial } from '../../core/materials';
import type { GameContext } from '../../game/contracts';
import { HCFG } from './config';
import { DIVE, DOCK, FALL, FORM, HOME, INTER, LIFT, LIFTGO, SPENT, STAGE, DUEL, type Swarm } from './Swarm';
import type { HiveTarget } from './Targets';

/**
 * T7-N03 · the Hive's look in 2 draw calls:
 *  - lights: ONE instanced quad batch (every drone of every hive, impact flashes, paint markers). Premultiplied
 *    blending (ONE, ONE_MINUS_SRC_ALPHA): the LED core is additive (bloom makes the glow), and by day each drone
 *    also darkens a little disc, so a flock in the sun reads as a black ribbon and at night as a river of light.
 *    A minimum angular size keeps a 200 m-wide formation visible from far away.
 *  - bodies: one InstancedMesh (merged quad-drone, vc.flat) for the drones within HCFG.nearDist of the camera.
 * Data is LOCAL and rebuilt every frame (noOriginShift on both meshes).
 */

const VS = /* glsl */ `
attribute vec2 aCorner;
attribute vec3 iPos;
attribute vec4 iCol;
attribute float iMisc;
uniform float uMinAng;
varying vec2 vUv;
varying vec3 vCol;
varying float vMisc;
void main() {
  vUv = aCorner;
  vCol = iCol.rgb;
  vMisc = iMisc;
  vec4 mv = viewMatrix * vec4(iPos, 1.0);
  float size = max(iCol.a, -mv.z * uMinAng * (iMisc > 1.5 ? 4.0 : 1.0));
  mv.xy += aCorner * size * 0.5;
  gl_Position = projectionMatrix * mv;
}`;

const FS = /* glsl */ `
uniform float uNight;
varying vec2 vUv;
varying vec3 vCol;
varying float vMisc;
void main() {
  float d = length(vUv);
  if (d > 1.0) discard;
  vec3 col;
  float a = 0.0;
  if (vMisc < 0.5) {
    float core = pow(max(0.0, 1.0 - d * 1.6), 2.0) + 0.25 * pow(max(0.0, 1.0 - d), 3.0) * uNight;
    col = vCol * core * (0.55 + 2.2 * uNight);
    a = smoothstep(0.75, 0.45, d) * (1.0 - uNight) * 0.8;
  } else if (vMisc < 1.5) {
    float core = pow(max(0.0, 1.0 - d), 2.2);
    col = vCol * core;
  } else {
    float ring = smoothstep(0.14, 0.0, abs(d - 0.78));
    float tick = step(0.9, abs(vUv.x)) + step(0.9, abs(vUv.y));
    col = vCol * (ring + tick * 0.3);
  }
  gl_FragColor = vec4(col, a);
}`;

const MAX_FLASH = 160;
const _sz = new THREE.Vector2();

export class HiveRender {
  readonly lights: THREE.Mesh;
  readonly bodies: THREE.InstancedMesh;
  private geo: THREE.InstancedBufferGeometry;
  private pos: Float32Array;
  private col: Float32Array;
  private misc: Float32Array;
  private aPos: THREE.InstancedBufferAttribute;
  private aCol: THREE.InstancedBufferAttribute;
  private aMisc: THREE.InstancedBufferAttribute;
  private n = 0;
  readonly cap: number;
  private mat: THREE.ShaderMaterial;
  private bodyGeo: THREE.BufferGeometry;
  // impact flashes: x y z t0 size r g b
  private fl = new Float32Array(MAX_FLASH * 8);
  private flHead = 0;
  /** Real-time clock (s) the Hive advances every frame (flash ages). */
  clock = 0;
  private m = new THREE.Matrix4();
  private e = new THREE.Euler(0, 0, 0, 'YXZ');
  private q = new THREE.Quaternion();
  private s = new THREE.Vector3(1, 1, 1);
  private v = new THREE.Vector3();

  constructor(private ctx: GameContext, cap: number) {
    this.cap = cap;
    const g = new THREE.InstancedBufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], 3));
    g.setAttribute('aCorner', new THREE.Float32BufferAttribute([-1, -1, 1, -1, -1, 1, 1, 1], 2));
    g.setIndex([0, 1, 2, 2, 1, 3]);
    this.pos = new Float32Array(cap * 3);
    this.col = new Float32Array(cap * 4);
    this.misc = new Float32Array(cap);
    this.aPos = new THREE.InstancedBufferAttribute(this.pos, 3).setUsage(THREE.DynamicDrawUsage);
    this.aCol = new THREE.InstancedBufferAttribute(this.col, 4).setUsage(THREE.DynamicDrawUsage);
    this.aMisc = new THREE.InstancedBufferAttribute(this.misc, 1).setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('iPos', this.aPos);
    g.setAttribute('iCol', this.aCol);
    g.setAttribute('iMisc', this.aMisc);
    g.instanceCount = 0;
    this.geo = g;
    this.mat = new THREE.ShaderMaterial({
      vertexShader: VS,
      fragmentShader: FS,
      uniforms: { uNight: GLOBAL_UNIFORMS.uNight, uMinAng: { value: 0.0035 } },
      transparent: true,
      depthWrite: false,
      blending: THREE.CustomBlending,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
      blendEquation: THREE.AddEquation,
    });
    const mesh = new THREE.Mesh(g, this.mat);
    mesh.name = 'hivemind-lights';
    mesh.frustumCulled = false;
    mesh.renderOrder = 7;
    mesh.userData.noOriginShift = true;
    mesh.userData.owner = 'hivemind';
    mesh.userData.warmup = true;
    mesh.visible = false;
    this.lights = mesh;
    // the quad-drone: a dark body, 4 arms, 4 pale rotor discs (≈ 0.45 m)
    this.bodyGeo = droneGeometry();
    const bodies = new THREE.InstancedMesh(this.bodyGeo, libMaterial('vc.flat', ctx), HCFG.nearCap);
    bodies.name = 'hivemind-bodies';
    bodies.frustumCulled = false;
    bodies.count = 0;
    bodies.userData.noOriginShift = true;
    bodies.userData.owner = 'hivemind';
    bodies.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    bodies.visible = false;
    this.bodies = bodies;
  }

  get material(): THREE.Material {
    return this.mat;
  }

  attach(scene: THREE.Scene): void {
    scene.add(this.lights);
    scene.add(this.bodies);
  }

  /** A pooled impact flash (white-hot → orange), `size` metres. */
  flash(x: number, y: number, z: number, size: number, r = 2.4, g = 1.6, b = 0.7): void {
    const k = this.flHead * 8;
    this.flHead = (this.flHead + 1) % MAX_FLASH;
    const f = this.fl;
    f[k] = x;
    f[k + 1] = y;
    f[k + 2] = z;
    f[k + 3] = this.clock;
    f[k + 4] = size;
    f[k + 5] = r;
    f[k + 6] = g;
    f[k + 7] = b;
  }

  shift(dx: number, dz: number): void {
    const f = this.fl;
    for (let i = 0; i < MAX_FLASH; i++) {
      f[i * 8] -= dx;
      f[i * 8 + 2] -= dz;
    }
  }

  clearFlashes(): void {
    for (let i = 0; i < MAX_FLASH; i++) this.fl[i * 8 + 4] = 0;
  }

  private put(x: number, y: number, z: number, r: number, g: number, b: number, size: number, kind: number): void {
    const i = this.n;
    if (i >= this.cap) return;
    this.n = i + 1;
    this.pos[i * 3] = x;
    this.pos[i * 3 + 1] = y;
    this.pos[i * 3 + 2] = z;
    this.col[i * 4] = r;
    this.col[i * 4 + 1] = g;
    this.col[i * 4 + 2] = b;
    this.col[i * 4 + 3] = size;
    this.misc[i] = kind;
  }

  /**
   * Rebuild both batches. back = seconds to extrapolate back from the last fixed step (interpolation stand-in:
   * pos − vel × back), now = real clock for flashes, t = game time for colour waves.
   */
  update(swarms: readonly Swarm[], markers: readonly HiveTarget[], back: number, t: number, paintOn: boolean): void {
    this.n = 0;
    const night = GLOBAL_UNIFORMS.uNight.value;
    const size = HCFG.lightDay + (HCFG.lightNight - HCFG.lightDay) * night;
    const cam = this.ctx.engine.camera.position;
    const nearD2 = HCFG.nearDist * HCFG.nearDist;
    const nearCap = Math.min(HCFG.nearCap, this.bodies.instanceMatrix.count);
    let nb = 0;
    // minimum light size = lightMinPx CSS pixels at the live FOV (a 390 px phone and a 1440 px monitor read alike)
    const pc = this.ctx.engine.camera as THREE.PerspectiveCamera;
    this.ctx.engine.renderer.getSize(_sz);
    this.mat.uniforms.uMinAng.value = (HCFG.lightMinPx * 2 * Math.tan(((pc.fov || 62) * Math.PI) / 360)) / Math.max(200, _sz.y);
    for (const sw of swarms) {
      const { px, py, pz, vx, vy, vz, st, sd } = sw;
      const enemy = sw.team === 1;
      const nn = sw.n;
      for (let i = 0; i < nn; i++) {
        const s = st[i];
        if (s === DOCK || s === SPENT) continue;
        const x = px[i] - vx[i] * back, y = py[i] - vy[i] * back, z = pz[i] - vz[i] * back;
        let r: number, g: number, b: number;
        let sz = size;
        if (enemy) {
          r = 2.0; g = 0.12; b = 0.08;
          if (s === DIVE) (g = 0.45), (b = 0.15);
        } else if (s === FORM) {
          // a colour wave running down the formation
          const h = (sw.slot[i] / nn + t * 0.06) % 1;
          r = hueR(h); g = hueG(h); b = hueB(h);
          sz *= 1.25;
        } else if (s === STAGE) {
          r = 2.0; g = 0.85; b = 0.25;
        } else if (s === DIVE) {
          r = 2.4; g = 1.5; b = 0.7;
        } else if (s === INTER) {
          r = 0.5; g = 1.8; b = 2.4;
        } else if (s === LIFT || s === LIFTGO) {
          r = 0.5; g = 2.0; b = 0.8;
        } else if (s === DUEL) {
          r = 0.6; g = 1.2; b = 2.4;
        } else if (s === HOME) {
          r = 1.4; g = 1.4; b = 1.5;
        } else {
          const p = sd[i * 4 + 3];
          if (p < 0.3) (r = 0.35), (g = 1.3), (b = 1.8);
          else if (p < 0.55) (r = 1.7), (g = 0.45), (b = 1.3);
          else if (p < 0.8) (r = 1.8), (g = 1.15), (b = 0.35);
          else (r = 1.5), (g = 1.5), (b = 1.6);
        }
        if (s === FALL) {
          const fl = (i * 7 + Math.floor(t * 20)) & 3;
          r = 1.6 * (fl ? 0.4 : 1); g = 0.5 * (fl ? 0.4 : 1); b = 0.1;
          sz *= 0.7;
        }
        this.put(x, y, z, r, g, b, sz, 0);
        // near bodies
        if (nb < nearCap) {
          const dx = x - cam.x, dy = y - cam.y, dz = z - cam.z;
          if (dx * dx + dy * dy + dz * dz < nearD2) {
            const hv = Math.sqrt(vx[i] * vx[i] + vz[i] * vz[i]);
            this.e.set(Math.min(0.5, hv * 0.012) + (s === FALL ? t * 9 + i : 0), Math.atan2(vx[i], vz[i]), 0);
            this.q.setFromEuler(this.e);
            this.m.compose(this.v.set(x, y, z), this.q, this.s);
            this.bodies.setMatrixAt(nb++, this.m);
          }
        }
      }
    }
    // impact flashes
    const now = this.clock;
    const f = this.fl;
    for (let k = 0; k < MAX_FLASH; k++) {
      const o = k * 8;
      const s0 = f[o + 4];
      if (s0 <= 0) continue;
      const age = now - f[o + 3];
      if (age > 0.35 || age < 0) {
        f[o + 4] = 0;
        continue;
      }
      const u = age / 0.35;
      const fade = (1 - u) * (1 - u);
      this.put(f[o], f[o + 1], f[o + 2], f[o + 5] * fade * 2, f[o + 6] * fade * 1.6, f[o + 7] * fade, s0 * (0.6 + 1.4 * Math.sqrt(u)), 1);
    }
    // paint markers (pulsing rings on every painted target)
    if (markers.length) {
      const pulse = 0.85 + 0.15 * Math.sin(t * 9);
      for (const m of markers) {
        if (!m.used || m.dead) continue;
        const rr = Math.max(4, m.radius * 2.2) * pulse;
        const y = m.face ? (m.top + m.bottom) * 0.5 : m.pos.y;
        const x = m.face ? m.fc.x : m.pos.x;
        const z = m.face ? m.fc.z : m.pos.z;
        this.put(x, y, z, paintOn ? 2.4 : 1.8, paintOn ? 0.3 : 0.6, 0.25, rr, 2);
      }
    }
    const n = this.n;
    this.geo.instanceCount = n;
    this.lights.visible = n > 0;
    if (n) {
      setUpdateRange(this.aPos, n * 3);
      setUpdateRange(this.aCol, n * 4);
      setUpdateRange(this.aMisc, n);
      this.aPos.needsUpdate = true;
      this.aCol.needsUpdate = true;
      this.aMisc.needsUpdate = true;
    }
    this.bodies.count = nb;
    this.bodies.visible = nb > 0;
    if (nb) {
      setUpdateRange(this.bodies.instanceMatrix, nb * 16);
      this.bodies.instanceMatrix.needsUpdate = true;
    }
  }

  dispose(): void {
    this.lights.removeFromParent();
    this.bodies.removeFromParent();
    this.geo.dispose();
    this.mat.dispose();
    this.bodyGeo.dispose();
    this.bodies.dispose();
  }
}

function hueR(h: number): number {
  return 0.25 + 1.6 * Math.max(0, Math.min(1, Math.abs(h * 6 - 3) - 1));
}
function hueG(h: number): number {
  return 0.25 + 1.6 * Math.max(0, Math.min(1, 2 - Math.abs(h * 6 - 2)));
}
function hueB(h: number): number {
  return 0.25 + 1.6 * Math.max(0, Math.min(1, 2 - Math.abs(h * 6 - 4)));
}

function paint(g: THREE.BufferGeometry, c: number): THREE.BufferGeometry {
  const col = new THREE.Color(c);
  const n = g.getAttribute('position').count;
  const a = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    a[i * 3] = col.r;
    a[i * 3 + 1] = col.g;
    a[i * 3 + 2] = col.b;
  }
  g.setAttribute('color', new THREE.BufferAttribute(a, 3));
  g.deleteAttribute('uv');
  return g;
}

function droneGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  parts.push(paint(new THREE.BoxGeometry(0.16, 0.07, 0.22), 0x1d1f26));
  parts.push(paint(new THREE.BoxGeometry(0.06, 0.03, 0.05).translate(0, 0.02, 0.12), 0xffd27a));
  for (let k = 0; k < 4; k++) {
    const a = Math.PI / 4 + (k * Math.PI) / 2;
    const ax = Math.sin(a) * 0.16, az = Math.cos(a) * 0.16;
    parts.push(paint(new THREE.BoxGeometry(0.03, 0.025, 0.3).rotateY(a).translate(ax * 0.5, 0, az * 0.5), 0x2a2d36));
    parts.push(paint(new THREE.CylinderGeometry(0.09, 0.09, 0.012, 10).translate(ax, 0.03, az), 0xb8c4d6));
  }
  const g = mergeGeometries(parts, false)!;
  for (const p of parts) p.dispose();
  return g;
}
