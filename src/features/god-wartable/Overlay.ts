import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { warmMaterials } from '../../core/warm';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { Order, Orders } from './Orders';
import type { Unit, Units } from './Units';
import { WT } from './config';

/**
 * T2-N18 · what the table draws in 3D: ONE instanced draw of glowing base rings (idle white, selected gold, ordered
 * orange, grey = no controller), ONE of dashed order ribbons (unit → its next waypoint / the target), ONE of target
 * markers (a pulsing ring + a pillar of light). Rewritten every frame from live LOCAL positions (meshes flagged
 * `noOriginShift`), no allocation. Always on top (depthTest off), drawn only while the table is up or orders run.
 */
const _m = new THREE.Matrix4();
const _x = new THREE.Vector3();
const _y = new THREE.Vector3();
const _z = new THREE.Vector3();
const _c = new THREE.Color();
const UP = new THREE.Vector3(0, 1, 0);

const C_IDLE = new THREE.Color(0.75, 0.82, 0.9);
const C_SEL = new THREE.Color(1.0, 0.76, 0.22);
const C_ORD = new THREE.Color(1.0, 0.42, 0.14);
const C_GREY = new THREE.Color(0.32, 0.33, 0.36);
const C_HOVER = new THREE.Color(1, 1, 1);
const C_LINE = new THREE.Color(1.0, 0.55, 0.2);
const C_LINE_SYNC = new THREE.Color(0.55, 0.9, 1.0);

const LINE_VS = /* glsl */ `
varying vec2 vUv;
varying float vLen;
varying vec3 vCol;
void main() {
  vUv = uv;
  vLen = length(instanceMatrix[2].xyz);
  #ifdef USE_INSTANCING_COLOR
  vCol = instanceColor;
  #else
  vCol = vec3(1.0);
  #endif
  gl_Position = projectionMatrix * modelViewMatrix * instanceMatrix * vec4(position, 1.0);
}
`;
const LINE_FS = /* glsl */ `
uniform float uTime;
uniform float uDash;
varying vec2 vUv;
varying float vLen;
varying vec3 vCol;
void main() {
  float s = vUv.y * vLen / uDash - uTime * 1.6;
  float dash = smoothstep(0.0, 0.08, fract(s)) * (1.0 - smoothstep(0.5, 0.58, fract(s)));
  float edge = 1.0 - abs(vUv.x - 0.5) * 2.0;
  float ends = smoothstep(0.0, 0.04, vUv.y) * (1.0 - smoothstep(0.9, 1.0, vUv.y) * 0.6);
  float a = dash * smoothstep(0.0, 0.5, edge) * ends;
  if (a < 0.01) discard;
  gl_FragColor = vec4(vCol * (0.6 + 0.4 * edge), a * 0.85);
}
`;
const MARK_VS = /* glsl */ `
varying float vH;
varying float vR;
void main() {
  vH = position.y;
  vR = length(position.xz);
  gl_Position = projectionMatrix * modelViewMatrix * instanceMatrix * vec4(position, 1.0);
}
`;
const MARK_FS = /* glsl */ `
uniform float uTime;
uniform vec3 uCol;
varying float vH;
varying float vR;
void main() {
  float pulse = 0.65 + 0.35 * sin(uTime * 5.0);
  float a = vH > 0.001 ? (1.0 - vH) * 0.55 : 0.9 * pulse;
  gl_FragColor = vec4(uCol * (vH > 0.001 ? 1.4 : 1.0), a);
}
`;

export class Overlay {
  private rings: THREE.InstancedMesh;
  private lines: THREE.InstancedMesh;
  private marks: THREE.InstancedMesh;
  private ringGeo: THREE.BufferGeometry;
  private lineGeo: THREE.BufferGeometry;
  private markGeo: THREE.BufferGeometry;
  private ringMat: THREE.MeshBasicMaterial;
  private lineMat: THREE.ShaderMaterial;
  private markMat: THREE.ShaderMaterial;
  private t = 0;
  /** Unit under the cursor (hover highlight). */
  hover: Unit | null = null;
  /** Pending order point (phone tap / last right-click), ABSOLUTE; NaN = none. */
  pendX = NaN;
  pendZ = NaN;
  pendY = 0;

  constructor(private readonly ctx: GameContext) {
    const cap = Math.max(16, WT.maxRings | 0) + 16;
    this.ringGeo = new THREE.RingGeometry(0.74, 1, 36, 1).rotateX(-Math.PI / 2);
    this.ringMat = new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.9, depthTest: false, depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: false, fog: false });
    this.rings = new THREE.InstancedMesh(this.ringGeo, this.ringMat, cap);
    this.rings.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(cap * 3), 3);
    // ribbon: x across [-0.5, 0.5], z along [0, 1], uv.y along
    const lg = new THREE.BufferGeometry();
    lg.setAttribute('position', new THREE.Float32BufferAttribute([-0.5, 0, 0, 0.5, 0, 0, -0.5, 0, 1, 0.5, 0, 1], 3));
    lg.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 1, 0, 0, 1, 1, 1], 2));
    lg.setIndex([0, 2, 1, 1, 2, 3]);
    this.lineGeo = lg;
    this.lineMat = new THREE.ShaderMaterial({
      name: 'wartable.lines', vertexShader: LINE_VS, fragmentShader: LINE_FS, uniforms: { uTime: { value: 0 }, uDash: { value: 6 } },
      transparent: true, depthTest: false, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide,
    });
    this.lines = new THREE.InstancedMesh(this.lineGeo, this.lineMat, cap);
    this.lines.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(cap * 3), 3);
    const ring = new THREE.RingGeometry(0.85, 1, 48, 1).rotateX(-Math.PI / 2);
    const pillar = new THREE.CylinderGeometry(0.07, 0.07, 1, 12, 1, true).translate(0, 0.5, 0);
    ring.deleteAttribute('uv');
    pillar.deleteAttribute('uv');
    this.markGeo = mergeGeometries([ring, pillar]) ?? ring;
    if (this.markGeo !== ring) ring.dispose();
    pillar.dispose();
    this.markMat = new THREE.ShaderMaterial({
      name: 'wartable.marks', vertexShader: MARK_VS, fragmentShader: MARK_FS, uniforms: { uTime: { value: 0 }, uCol: { value: new THREE.Color(1, 0.45, 0.15) } },
      transparent: true, depthTest: false, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide,
    });
    this.marks = new THREE.InstancedMesh(this.markGeo, this.markMat, 16);
    for (const [mesh, order] of [[this.rings, 30], [this.lines, 29], [this.marks, 31]] as const) {
      mesh.count = 0;
      mesh.frustumCulled = false;
      mesh.renderOrder = 900 + order;
      mesh.userData.noOriginShift = true;
      mesh.userData.owner = 'wartable';
      mesh.visible = false;
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      ctx.engine.scene.add(mesh);
    }
    warmMaterials(ctx, [
      { material: this.ringMat, instanced: 'color' },
      { material: this.lineMat, instanced: 'color', geometry: this.lineGeo },
      { material: this.markMat, instanced: true, geometry: this.markGeo },
    ]);
  }

  /** Every frame (real dt): draw rings for the listed units (≤ maxRings), lines + markers for live orders. */
  update(dt: number, units: Units, orders: Orders, show: boolean, camPos: THREE.Vector3): void {
    this.t += dt;
    this.lineMat.uniforms.uTime.value = this.t;
    this.markMat.uniforms.uTime.value = this.t;
    const o = this.ctx.origin.offset;
    const anyOrders = orders.movers.length > 0;
    const vis = show || anyOrders;
    this.rings.visible = vis;
    this.lines.visible = vis;
    this.marks.visible = vis;
    if (!vis) return;
    const max = Math.max(16, WT.maxRings | 0);
    // ── rings ──
    let n = 0;
    const list = units.list;
    for (let i = 0; i < list.length && n < max; i++) {
      const u = list[i];
      if (!show && !u.mover) continue;
      const d = u.pos.distanceTo(camPos);
      const r = Math.max(u.size, d * 0.011) * (u.selected ? 1 + 0.08 * Math.sin(this.t * 6 + i) : 1);
      _m.makeScale(r, r, r).setPosition(u.pos.x, u.pos.y - 0.4, u.pos.z);
      this.rings.setMatrixAt(n, _m);
      const col = u === this.hover ? C_HOVER : !u.orderable ? C_GREY : u.mover ? C_ORD : u.selected ? C_SEL : C_IDLE;
      _c.copy(col);
      if (u.hp < 1) _c.multiplyScalar(0.5 + 0.5 * u.hp);
      if (!u.selected && !u.mover && u !== this.hover) _c.multiplyScalar(0.55);
      this.rings.setColorAt(n, _c);
      n++;
    }
    this.rings.count = n;
    this.rings.instanceMatrix.needsUpdate = true;
    if (this.rings.instanceColor) this.rings.instanceColor.needsUpdate = true;
    // ── lines (one per moving unit) + markers (one per order, + the pending point) ──
    let ln = 0;
    const ms = orders.movers;
    const lmax = this.lines.instanceMatrix.count;
    for (let i = 0; i < ms.length && ln < lmax; i++) {
      const m = ms[i];
      if (m.dead || m.done) continue;
      const u = m.unit;
      const ord = m.order;
      let tx = ord.ax + m.ox - o.x, tz = ord.az + m.oz - o.z, ty = ord.ay + 1;
      const r = m.route;
      if (r && m.ri < r.length / 3 - 1) {
        tx = r[m.ri * 3] - o.x;
        ty = r[m.ri * 3 + 1] + 1;
        tz = r[m.ri * 3 + 2] - o.z;
      }
      _z.set(tx - u.pos.x, ty - u.pos.y, tz - u.pos.z);
      const len = _z.length();
      if (len < 1) continue;
      _z.multiplyScalar(1 / len);
      _x.crossVectors(UP, _z);
      if (_x.lengthSq() < 1e-6) _x.set(1, 0, 0);
      _x.normalize();
      _y.crossVectors(_z, _x);
      const w = Math.max(1.2, u.pos.distanceTo(camPos) * 0.004);
      _m.makeBasis(_x.multiplyScalar(w), _y, _z.multiplyScalar(len)).setPosition(u.pos.x, u.pos.y, u.pos.z);
      this.lines.setMatrixAt(ln, _m);
      this.lines.setColorAt(ln, ord.sync ? C_LINE_SYNC : C_LINE);
      ln++;
    }
    this.lines.count = ln;
    this.lines.instanceMatrix.needsUpdate = true;
    if (this.lines.instanceColor) this.lines.instanceColor.needsUpdate = true;
    this.lineMat.uniforms.uDash.value = Math.max(4, camPos.y * 0.012);
    let mk = 0;
    const os = orders.orders;
    for (let i = 0; i < os.length && mk < 15; i++) mk = this.mark(mk, os[i], camPos);
    if (show && Number.isFinite(this.pendX)) {
      const R = Math.max(14, camPos.distanceTo(_z.set(this.pendX - o.x, this.pendY, this.pendZ - o.z)) * 0.02);
      _m.makeScale(R, R * 3, R).setPosition(this.pendX - o.x, this.pendY + 0.5, this.pendZ - o.z);
      this.marks.setMatrixAt(mk++, _m);
    }
    this.marks.count = mk;
    this.marks.instanceMatrix.needsUpdate = true;
  }

  private mark(mk: number, ord: Order, camPos: THREE.Vector3): number {
    if (ord.alive <= 0 && ord.contact) return mk;
    const o = this.ctx.origin.offset;
    const x = ord.ax - o.x, z = ord.az - o.z;
    const d = camPos.distanceTo(_z.set(x, ord.ay, z));
    const R = Math.max(18, d * 0.03) * (1 + 0.1 * Math.sin(this.t * 4));
    _m.makeScale(R, Math.max(80, d * 0.25), R).setPosition(x, ord.ay + 0.5, z);
    this.marks.setMatrixAt(mk, _m);
    return mk + 1;
  }

  hide(): void {
    this.rings.visible = this.lines.visible = this.marks.visible = false;
  }

  dispose(): void {
    for (const m of [this.rings, this.lines, this.marks]) {
      m.removeFromParent();
      m.dispose();
    }
    this.ringGeo.dispose();
    this.lineGeo.dispose();
    this.markGeo.dispose();
    this.ringMat.dispose();
    this.lineMat.dispose();
    this.markMat.dispose();
  }
}
