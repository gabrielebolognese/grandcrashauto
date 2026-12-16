import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { GameContext } from '../../game/contracts';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { warmMaterials } from '../../core/warm';
import { setUpdateRange } from '../../core/nogc';
import { DEMO } from './config';

/** Max charge instances, wire segments, overlay boxes. */
export const CHARGE_CAP = 128;
const WIRE_SEGS = CHARGE_CAP + 96;
export const OVERLAY_CAP = 420;

/** Overlay box modes (aInfo.w). */
export const OV_BAY = 0, OV_CORE = 1, OV_CHARGED = 2, OV_HOVER = 3, OV_GHOST = 4, OV_TRIM = 5;

/** Charge: a red slab of charges + a detonator box with an LED (aLed = 1) and a short antenna, facing +Z, sitting on z = 0. */
function chargeGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const add = (g: THREE.BufferGeometry, col: number, led: number, x: number, y: number, z: number) => {
    const ng = g.index ? g.toNonIndexed() : g;
    if (ng !== g) g.dispose();
    ng.translate(x, y, z);
    if (ng.getAttribute('uv')) ng.deleteAttribute('uv');
    const n = ng.getAttribute('position').count;
    const c = new THREE.Color(col);
    const ca = new Float32Array(n * 3), la = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      c.toArray(ca, i * 3);
      la[i] = led;
    }
    ng.setAttribute('color', new THREE.BufferAttribute(ca, 3));
    ng.setAttribute('aLed', new THREE.BufferAttribute(la, 1));
    parts.push(ng);
  };
  // the block of charges (two sticks wide), black tape, detonator, LED, antenna
  add(new THREE.BoxGeometry(1, 0.62, 0.3), 0xc8231c, 0, 0, 0, 0.15);
  add(new THREE.BoxGeometry(1.04, 0.09, 0.32), 0x1d1f24, 0, 0, 0.16, 0.15);
  add(new THREE.BoxGeometry(1.04, 0.09, 0.32), 0x1d1f24, 0, 0, -0.16, 0.15);
  add(new THREE.BoxGeometry(0.34, 0.26, 0.12), 0x2b2e35, 0, 0.18, 0.02, 0.36);
  add(new THREE.BoxGeometry(0.11, 0.11, 0.06), 0xff2a1a, 1, 0.24, 0.06, 0.44);
  add(new THREE.BoxGeometry(0.025, 0.36, 0.025), 0x9aa0a8, 0, 0.32, 0.32, 0.34);
  const g = mergeGeometries(parts, false)!;
  for (const p of parts) p.dispose();
  g.computeBoundingSphere();
  return g;
}

const OVERLAY_VS = /* glsl */ `
attribute vec4 aInfo;
uniform vec3 uCentre;
varying vec2 vUv;
varying vec4 vInfo;
varying float vNear;
void main() {
  vUv = uv;
  vInfo = aInfo;
  vec4 wp = modelMatrix * instanceMatrix * vec4(position, 1.0);
  vec3 c = (modelMatrix * instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
  vec2 a = (c - uCentre).xz;
  vec2 b = (cameraPosition - uCentre).xz;
  float la = length(a), lb = length(b);
  // near side of the building (facing the camera) bright, the far side (seen through it) dim
  vNear = (la < 0.5 || lb < 0.5) ? 1.0 : smoothstep(-0.35, 0.45, dot(a / la, b / lb));
  gl_Position = projectionMatrix * viewMatrix * wp;
}`;

const OVERLAY_FS = /* glsl */ `
uniform float uAlpha;
uniform float uTime;
varying vec2 vUv;
varying vec4 vInfo;
varying float vNear;
void main() {
  float m = vInfo.w;
  vec2 fw = max(fwidth(vUv), vec2(1e-5));
  vec2 e = min(vUv, 1.0 - vUv) / fw;
  float edge = 1.0 - smoothstep(0.7, 1.9, min(e.x, e.y));
  float pulse = 0.5 + 0.5 * sin(uTime * 7.0);
  float fill = 0.05;
  float near = vNear;
  if (m > 0.5 && m < 1.5) { fill = 0.16; near = max(near, 0.85); }            // core (x-ray)
  else if (m > 1.5 && m < 2.5) { fill = 0.30 + 0.20 * pulse; near = max(near, 0.7); } // charged
  else if (m > 2.5 && m < 3.5) { fill = 0.34; near = 1.0; }                  // hover
  else if (m > 3.5 && m < 4.5) { fill = 0.22 + 0.08 * pulse; near = 1.0; }  // ghost (predicted fall / rubble zone)
  else if (m > 4.5) { fill = 0.02; near *= 0.5; }                            // trims
  float a = uAlpha * (fill + 0.85 * edge) * mix(0.22, 1.0, near);
  if (a < 0.004) discard;
  gl_FragColor = vec4(vInfo.rgb * (1.0 + 0.6 * edge), a);
}`;

/**
 * D07 rendering, 3 draw calls: the charges (one InstancedMesh, LEDs blink in the shader from uTime + a per-charge
 * phase; armed = fast), the wires + preview arrow (one LineSegments, preallocated), the x-ray overlay (one
 * InstancedMesh of unit boxes: bays, cores, charged chunks, the hovered chunk and the predicted fall's ghost; edges by
 * fwidth, depth test off, the far side dimmed). Everything is top-level with noOriginShift and written in LOCAL
 * coordinates every frame it shows (charges store building + chunk, never a world position).
 */
export class DemoRender {
  readonly charges: THREE.InstancedMesh;
  readonly wires: THREE.LineSegments;
  readonly overlay: THREE.InstancedMesh;
  private chargeMat: THREE.MeshStandardMaterial;
  private wireMat: THREE.LineBasicMaterial;
  private overlayMat: THREE.ShaderMaterial;
  private blink: THREE.InstancedBufferAttribute;
  private info: THREE.InstancedBufferAttribute;
  private wirePos: THREE.BufferAttribute;
  private wireCol: THREE.BufferAttribute;
  readonly uHz = { value: 1.4 };
  readonly centre = { value: new THREE.Vector3() };
  readonly alpha = { value: 0.75 };
  /** Instances / segments written this frame. */
  nCharges = 0;
  nSegs = 0;
  nOverlay = 0;

  constructor(private ctx: GameContext) {
    const g = chargeGeometry();
    this.blink = new THREE.InstancedBufferAttribute(new Float32Array(CHARGE_CAP * 2), 2);
    this.blink.setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('aBlink', this.blink);
    const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.55, metalness: 0.15 });
    const uHz = this.uHz;
    mat.onBeforeCompile = (sh) => {
      sh.uniforms.uTime = GLOBAL_UNIFORMS.uTime;
      sh.uniforms.uHz = uHz;
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\nattribute float aLed;\nattribute vec2 aBlink;\nuniform float uTime;\nuniform float uHz;\nvarying float vLed;')
        .replace('#include <begin_vertex>', '#include <begin_vertex>\nfloat dmOn = step(0.5, fract(uTime * uHz * aBlink.y + aBlink.x));\nvLed = aLed * (0.25 + 3.2 * dmOn);');
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', '#include <common>\nvarying float vLed;')
        .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\ntotalEmissiveRadiance += vLed * vec3(1.0, 0.12, 0.05);');
    };
    mat.customProgramCacheKey = () => 'demolition-charge';
    this.chargeMat = mat;
    this.charges = new THREE.InstancedMesh(g, mat, CHARGE_CAP);
    this.charges.count = 0;
    this.charges.frustumCulled = false;
    this.charges.castShadow = false;
    this.charges.receiveShadow = false;
    this.charges.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.charges.name = 'demolition-charges';
    this.charges.userData.noOriginShift = true;
    this.charges.userData.owner = 'demolition';

    const wg = new THREE.BufferGeometry();
    this.wirePos = new THREE.BufferAttribute(new Float32Array(WIRE_SEGS * 6), 3);
    this.wireCol = new THREE.BufferAttribute(new Float32Array(WIRE_SEGS * 6), 3);
    this.wirePos.setUsage(THREE.DynamicDrawUsage);
    this.wireCol.setUsage(THREE.DynamicDrawUsage);
    wg.setAttribute('position', this.wirePos);
    wg.setAttribute('color', this.wireCol);
    wg.setDrawRange(0, 0);
    this.wireMat = new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.95, depthWrite: false });
    this.wires = new THREE.LineSegments(wg, this.wireMat);
    this.wires.frustumCulled = false;
    this.wires.renderOrder = 4;
    this.wires.name = 'demolition-wires';
    this.wires.userData.noOriginShift = true;
    this.wires.userData.owner = 'demolition';

    const og = new THREE.BoxGeometry(1, 1, 1);
    this.info = new THREE.InstancedBufferAttribute(new Float32Array(OVERLAY_CAP * 4), 4);
    this.info.setUsage(THREE.DynamicDrawUsage);
    og.setAttribute('aInfo', this.info);
    this.overlayMat = new THREE.ShaderMaterial({
      vertexShader: OVERLAY_VS,
      fragmentShader: OVERLAY_FS,
      uniforms: { uCentre: this.centre, uAlpha: this.alpha, uTime: GLOBAL_UNIFORMS.uTime },
      transparent: true,
      depthWrite: false,
      depthTest: false,
      side: THREE.FrontSide,
    });
    this.overlay = new THREE.InstancedMesh(og, this.overlayMat, OVERLAY_CAP);
    this.overlay.count = 0;
    this.overlay.frustumCulled = false;
    this.overlay.renderOrder = 990;
    this.overlay.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.overlay.name = 'demolition-overlay';
    this.overlay.userData.noOriginShift = true;
    this.overlay.userData.owner = 'demolition';
    this.overlay.visible = false;
  }

  init(): void {
    const scene = this.ctx.engine.scene;
    scene.add(this.charges, this.wires, this.overlay);
    try {
      warmMaterials(this.ctx, [
        { material: this.chargeMat, instanced: true, geometry: this.charges.geometry },
        { material: this.wireMat, line: true, geometry: this.wires.geometry },
        { material: this.overlayMat, instanced: true, geometry: this.overlay.geometry },
      ]);
    } catch {
      /* warm-up is best effort */
    }
  }

  // ── charges ──
  private _m = new THREE.Matrix4();
  private _x = new THREE.Vector3();
  private _y = new THREE.Vector3();
  private _z = new THREE.Vector3();

  beginCharges(): void {
    this.nCharges = 0;
  }

  /** One charge: LOCAL position, outward normal (unit), up (unit), scale, blink phase + rate multiplier. */
  addCharge(p: THREE.Vector3, n: THREE.Vector3, up: THREE.Vector3, scale: number, phase: number, rate: number): void {
    if (this.nCharges >= CHARGE_CAP) return;
    const i = this.nCharges++;
    const z = this._z.copy(n);
    const x = this._x.crossVectors(up, z);
    if (x.lengthSq() < 1e-6) x.set(1, 0, 0);
    x.normalize();
    const y = this._y.crossVectors(z, x).normalize();
    const s = Math.max(0.01, scale);
    this._m.makeBasis(x.multiplyScalar(s), y.multiplyScalar(s), z.multiplyScalar(s)).setPosition(p);
    this.charges.setMatrixAt(i, this._m);
    const b = this.blink.array as Float32Array;
    b[i * 2] = phase;
    b[i * 2 + 1] = rate;
  }

  endCharges(): void {
    const m = this.charges;
    m.count = this.nCharges;
    if (this.nCharges > 0) {
      setUpdateRange(m.instanceMatrix, this.nCharges * 16);
      setUpdateRange(this.blink, this.nCharges * 2);
    }
    m.visible = this.nCharges > 0;
  }

  // ── wires / arrow ──
  beginWires(): void {
    this.nSegs = 0;
  }

  seg(ax: number, ay: number, az: number, bx: number, by: number, bz: number, r: number, g: number, b: number): void {
    if (this.nSegs >= WIRE_SEGS) return;
    const o = this.nSegs++ * 6;
    const P = this.wirePos.array as Float32Array, C = this.wireCol.array as Float32Array;
    P[o] = ax;
    P[o + 1] = ay;
    P[o + 2] = az;
    P[o + 3] = bx;
    P[o + 4] = by;
    P[o + 5] = bz;
    C[o] = C[o + 3] = r;
    C[o + 1] = C[o + 4] = g;
    C[o + 2] = C[o + 5] = b;
  }

  endWires(): void {
    const g = this.wires.geometry;
    g.setDrawRange(0, this.nSegs * 2);
    if (this.nSegs > 0) {
      setUpdateRange(this.wirePos, this.nSegs * 6);
      setUpdateRange(this.wireCol, this.nSegs * 6);
    }
    this.wires.visible = this.nSegs > 0;
  }

  // ── overlay ──
  beginOverlay(cx: number, cy: number, cz: number): void {
    this.nOverlay = 0;
    this.centre.value.set(cx, cy, cz);
    this.alpha.value = Math.max(0, Math.min(1, DEMO.overlayAlpha));
  }

  /** A box: LOCAL centre, yaw, size, colour, mode (OV_*). Optional pitch about the box's local X (lying ghosts). */
  box(cx: number, cy: number, cz: number, yaw: number, sx: number, sy: number, sz: number, color: number, mode: number): void {
    if (this.nOverlay >= OVERLAY_CAP) return;
    const i = this.nOverlay++;
    const c = Math.cos(yaw), s = Math.sin(yaw);
    // T × Ry(yaw) × S (three's Ry: local x → (c, 0, −s), local z → (s, 0, c))
    const e = this._m.elements;
    e[0] = c * sx;
    e[1] = 0;
    e[2] = -s * sx;
    e[3] = 0;
    e[4] = 0;
    e[5] = sy;
    e[6] = 0;
    e[7] = 0;
    e[8] = s * sz;
    e[9] = 0;
    e[10] = c * sz;
    e[11] = 0;
    e[12] = cx;
    e[13] = cy;
    e[14] = cz;
    e[15] = 1;
    this.overlay.setMatrixAt(i, this._m);
    const a = this.info.array as Float32Array;
    a[i * 4] = ((color >> 16) & 255) / 255;
    a[i * 4 + 1] = ((color >> 8) & 255) / 255;
    a[i * 4 + 2] = (color & 255) / 255;
    a[i * 4 + 3] = mode;
  }

  endOverlay(show: boolean): void {
    const m = this.overlay;
    m.count = this.nOverlay;
    if (this.nOverlay > 0) {
      setUpdateRange(m.instanceMatrix, this.nOverlay * 16);
      setUpdateRange(this.info, this.nOverlay * 4);
    }
    m.visible = show && this.nOverlay > 0;
  }

  hideOverlay(): void {
    this.overlay.visible = false;
  }

  dispose(): void {
    for (const o of [this.charges, this.wires, this.overlay]) {
      o.removeFromParent();
      o.geometry.dispose();
    }
    this.chargeMat.dispose();
    this.wireMat.dispose();
    this.overlayMat.dispose();
  }
}
