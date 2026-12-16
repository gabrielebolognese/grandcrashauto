import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { warmMaterials } from '../../core/warm';
import { HP } from './config';
import { MAX_SLOTS, STRING_N, TRAIL, type PuppetSlot } from './slot';

/**
 * H05 · the ki strings: ONE additive mesh (1 draw call, hidden when idle) for every puppet's violet string (from the
 * anchor = your hand / what you control, to the plane: a sagging, shimmering ribbon, drawn up to 3 km), both wingtip
 * light trails, and the flashes (the plane when the strings take it, the anchor when a string snaps home). Ribbons
 * face the camera and keep ~2 px on screen at any distance. Positions are LOCAL, rewritten every frame from the slots
 * (the mesh is `noOriginShift`; PuppetSystem shifts the trail buffers). No allocation per frame.
 */

/** Vertices per slot: string, 2 trails (+ the live tip sample), 2 flash quads. */
const TRAIL_S = TRAIL + 1;
const V_STRING = 0;
const V_TRAIL_L = STRING_N * 2;
const V_TRAIL_R = V_TRAIL_L + TRAIL_S * 2;
const V_FLASH_P = V_TRAIL_R + TRAIL_S * 2;
const V_FLASH_A = V_FLASH_P + 4;
const V_SLOT = V_FLASH_A + 4;
/** After the slots: the carry tether (hand → grip) and its grip flash. */
const V_TETHER = V_SLOT * MAX_SLOTS;
const V_TFLASH = V_TETHER + STRING_N * 2;
/** Then H05 slice D's ship strings (hand → a puppeted ship) with an end flash each. */
export const SHIP_STRINGS = 3;
const V_SHIPS = V_TFLASH + 4;
const V_SHIP = STRING_N * 2 + 4;
const V_TOTAL = V_SHIPS + V_SHIP * SHIP_STRINGS;

const VERT = /* glsl */ `
attribute vec4 aCol;
attribute vec2 aUv;
varying vec4 vCol;
varying vec2 vUv;
void main() {
  vCol = aCol;
  vUv = aUv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;

const FRAG = /* glsl */ `
varying vec4 vCol;
varying vec2 vUv;
void main() {
  float e = clamp(1.0 - dot(vUv, vUv), 0.0, 1.0);
  float core = e * e * e;
  // violet glow with a white-hot core (bloom picks the HDR part up)
  vec3 c = vCol.rgb * (0.4 + 0.6 * e) + vec3(core * core * 1.6);
  gl_FragColor = vec4(c, vCol.a * e);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

const _cr = new THREE.Vector3();
const _cu = new THREE.Vector3();
const _v = new THREE.Vector3();

export class PuppetStrings {
  readonly mesh: THREE.Mesh;
  private readonly geo: THREE.BufferGeometry;
  private readonly mat: THREE.ShaderMaterial;
  private readonly pos: Float32Array;
  private readonly col: Float32Array;
  private readonly uv: Float32Array;
  private readonly posAttr: THREE.BufferAttribute;
  private readonly colAttr: THREE.BufferAttribute;
  /** Strand scratch: samples xyz, half widths, alphas. */
  private readonly sp = new Float32Array((TRAIL_S + 1) * 3);
  private readonly sw = new Float32Array(TRAIL_S + 1);
  private readonly sa = new Float32Array(TRAIL_S + 1);
  /** Per slot: its vertices are collapsed (nothing to draw), so they are not rewritten every frame. */
  private readonly clean = new Uint8Array(MAX_SLOTS);
  private camX = 0;
  private camY = 0;
  private camZ = 0;
  /** H05 carry: the short ki tether from the hand to the grip (LOCAL, set every frame while holding). */
  private readonly tFrom = new THREE.Vector3();
  private readonly tTo = new THREE.Vector3();
  private tAlpha = 0;
  private tClean = true;
  /** Ship strings (slice D): from / to (LOCAL), alpha (0 = none), end flash, written this frame. */
  private readonly shFrom: THREE.Vector3[] = [];
  private readonly shTo: THREE.Vector3[] = [];
  private readonly shAlpha = new Float32Array(SHIP_STRINGS);
  private readonly shFlash = new Float32Array(SHIP_STRINGS);
  private readonly shClean = new Uint8Array(SHIP_STRINGS).fill(1);

  constructor(private readonly ctx: GameContext) {
    const geo = new THREE.BufferGeometry();
    this.pos = new Float32Array(V_TOTAL * 3);
    this.col = new Float32Array(V_TOTAL * 4);
    this.uv = new Float32Array(V_TOTAL * 2);
    this.posAttr = new THREE.BufferAttribute(this.pos, 3).setUsage(THREE.DynamicDrawUsage);
    this.colAttr = new THREE.BufferAttribute(this.col, 4).setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('position', this.posAttr);
    geo.setAttribute('aCol', this.colAttr);
    geo.setAttribute('aUv', new THREE.BufferAttribute(this.uv, 2));
    // static index: strips for the strands, two triangles per flash quad
    const idx: number[] = [];
    const strip = (v0: number, n: number) => {
      for (let i = 0; i < n - 1; i++) {
        const a = v0 + i * 2;
        idx.push(a, a + 2, a + 1, a + 1, a + 2, a + 3);
      }
    };
    const quad = (v0: number) => idx.push(v0, v0 + 1, v0 + 2, v0, v0 + 2, v0 + 3);
    strip(V_TETHER, STRING_N);
    quad(V_TFLASH);
    for (let i = 0; i < STRING_N; i++) {
      this.uv[(V_TETHER + i * 2) * 2 + 1] = -1;
      this.uv[(V_TETHER + i * 2 + 1) * 2 + 1] = 1;
    }
    {
      const c = [-1, -1, 1, -1, 1, 1, -1, 1];
      for (let j = 0; j < 8; j++) this.uv[V_TFLASH * 2 + j] = c[j];
    }
    for (let k = 0; k < SHIP_STRINGS; k++) {
      const v0 = V_SHIPS + k * V_SHIP;
      strip(v0, STRING_N);
      quad(v0 + STRING_N * 2);
      for (let i = 0; i < STRING_N; i++) {
        this.uv[(v0 + i * 2) * 2 + 1] = -1;
        this.uv[(v0 + i * 2 + 1) * 2 + 1] = 1;
      }
      const c = [-1, -1, 1, -1, 1, 1, -1, 1];
      for (let j = 0; j < 8; j++) this.uv[(v0 + STRING_N * 2) * 2 + j] = c[j];
      this.shFrom.push(new THREE.Vector3());
      this.shTo.push(new THREE.Vector3());
    }
    for (let k = 0; k < MAX_SLOTS; k++) {
      const b = k * V_SLOT;
      strip(b + V_STRING, STRING_N);
      strip(b + V_TRAIL_L, TRAIL_S);
      strip(b + V_TRAIL_R, TRAIL_S);
      quad(b + V_FLASH_P);
      quad(b + V_FLASH_A);
      // across-ribbon uv (v = ±1) for the strands, corners for the quads
      for (let i = 0; i < STRING_N + TRAIL_S * 2; i++) {
        this.uv[(b + i * 2) * 2 + 1] = -1;
        this.uv[(b + i * 2 + 1) * 2 + 1] = 1;
      }
      for (const q of [b + V_FLASH_P, b + V_FLASH_A]) {
        const c = [-1, -1, 1, -1, 1, 1, -1, 1];
        for (let j = 0; j < 8; j++) this.uv[q * 2 + j] = c[j];
      }
    }
    geo.setIndex(idx);
    this.geo = geo;
    this.mat = new THREE.ShaderMaterial({
      vertexShader: VERT,
      fragmentShader: FRAG,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
    });
    this.mesh = new THREE.Mesh(geo, this.mat);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 6;
    this.mesh.visible = false;
    this.mesh.name = 'puppet-strings';
    this.mesh.userData.noOriginShift = true;
    this.mesh.userData.owner = 'heroPlanes';
    this.clean.fill(1);
  }

  init(): void {
    this.ctx.engine.scene.add(this.mesh);
    warmMaterials(this.ctx, [{ material: this.mat, geometry: this.geo }]);
  }

  /** The carry tether this frame (hand → grip, LOCAL); alpha 0 = none. Call before update(). */
  tether(from: THREE.Vector3 | null, to: THREE.Vector3 | null, alpha: number): void {
    if (!from || !to || alpha <= 0) {
      this.tAlpha = 0;
      return;
    }
    this.tFrom.copy(from);
    this.tTo.copy(to);
    this.tAlpha = Math.min(1.5, alpha);
  }

  /** A ship string this frame (hand → ship, LOCAL); alpha 0 = none; flash 0..1 at the ship end. Call before update(). */
  shipString(i: number, from: THREE.Vector3 | null, to: THREE.Vector3 | null, alpha: number, flash = 0): void {
    if (i < 0 || i >= SHIP_STRINGS) return;
    if (!from || !to || alpha <= 0) {
      this.shAlpha[i] = 0;
      return;
    }
    this.shFrom[i].copy(from);
    this.shTo[i].copy(to);
    this.shAlpha[i] = Math.min(1.5, alpha);
    this.shFlash[i] = Math.max(0, Math.min(1, flash));
  }

  /**
   * Rewrite the live slots (after the camera is final this frame). anchor = where strings start (null = no string,
   * only trails / flashes). time = a running clock (s) for the shimmer.
   */
  update(slots: readonly PuppetSlot[], anchor: THREE.Vector3 | null, time: number): void {
    const cam = this.ctx.engine.camera;
    this.camX = cam.position.x;
    this.camY = cam.position.y;
    this.camZ = cam.position.z;
    _cr.set(1, 0, 0).applyQuaternion(cam.quaternion);
    _cu.set(0, 1, 0).applyQuaternion(cam.quaternion);
    let any = false;
    for (let k = 0; k < slots.length && k < MAX_SLOTS; k++) {
      const s = slots[k];
      const base = k * V_SLOT;
      if (!s.live) {
        if (!this.clean[k]) {
          this.collapse(base, V_SLOT);
          this.clean[k] = 1;
        }
        continue;
      }
      this.clean[k] = 0;
      any = true;
      this.writeString(base + V_STRING, s, anchor, time);
      this.writeTrail(base + V_TRAIL_L, s, s.trailL, s.tipL);
      this.writeTrail(base + V_TRAIL_R, s, s.trailR, s.tipR);
      const G = HP.strings.glow;
      const pr = s.plane?.visual.root.position;
      if (s.grabFlash > 0.01 && pr) this.writeQuad(base + V_FLASH_P, pr.x, pr.y, pr.z, s.span * (0.45 + 0.5 * (1 - s.grabFlash)), 0.8 * G, 0.55 * G, 1.0 * G, s.grabFlash);
      else this.collapse(base + V_FLASH_P, 4);
      if (s.anchorFlash > 0.01 && anchor) {
        const d = Math.sqrt((anchor.x - this.camX) ** 2 + (anchor.y - this.camY) ** 2 + (anchor.z - this.camZ) ** 2);
        const r = Math.max(1.2, d * 0.02) * (0.6 + 0.8 * (1 - s.anchorFlash));
        this.writeQuad(base + V_FLASH_A, anchor.x, anchor.y, anchor.z, r, 0.9 * G, 0.7 * G, 1.0 * G, s.anchorFlash);
      } else this.collapse(base + V_FLASH_A, 4);
    }
    // the carry tether: a thick, bright, writhing ribbon of ki from the hand to the grip
    if (this.tAlpha > 0) {
      this.writeTether(time);
      this.tClean = false;
      any = true;
    } else if (!this.tClean) {
      this.collapse(V_TETHER, STRING_N * 2 + 4);
      this.tClean = true;
      if (!any) {
        this.posAttr.needsUpdate = true;
        this.colAttr.needsUpdate = true;
      }
    }
    // ship strings (slice D)
    let dirty = false;
    for (let k = 0; k < SHIP_STRINGS; k++) {
      const v0 = V_SHIPS + k * V_SHIP;
      if (this.shAlpha[k] > 0) {
        this.writeShipString(k, v0, time);
        this.shClean[k] = 0;
        any = true;
      } else if (!this.shClean[k]) {
        this.collapse(v0, V_SHIP);
        this.shClean[k] = 1;
        dirty = true;
      }
    }
    this.mesh.visible = any;
    if (any || dirty) {
      this.posAttr.needsUpdate = true;
      this.colAttr.needsUpdate = true;
    }
  }

  /** A long violet string to a puppeted ship: sagging, shimmering, a flash where it holds the hull. */
  private writeShipString(k: number, v0: number, time: number): void {
    const C = HP.strings;
    const a = this.shFrom[k], e = this.shTo[k];
    const dx = e.x - a.x, dy = e.y - a.y, dz = e.z - a.z;
    const len = Math.sqrt(dx * dx + dy * dy + dz * dz);
    const fade = Math.min(1, Math.max(0, (C.visible * 1.5 - len) / (C.visible * 0.2))) * this.shAlpha[k];
    if (fade <= 0 || len < 0.5) {
      this.collapse(v0, V_SHIP);
      return;
    }
    const sag = Math.min(len * 0.035, 80);
    const amp = Math.min(len * 0.004, 5) + this.shFlash[k] * Math.min(len * 0.03, 18);
    const sp = this.sp, sw = this.sw, sa = this.sa;
    for (let i = 0; i < STRING_N; i++) {
      const u = i / (STRING_N - 1);
      const bell = Math.sin(Math.PI * u);
      const x = a.x + dx * u;
      const z = a.z + dz * u;
      const y = a.y + dy * u - sag * 4 * u * (1 - u) + amp * Math.sin(u * 9 - time * 7 + k) * bell;
      sp[i * 3] = x;
      sp[i * 3 + 1] = y;
      sp[i * 3 + 2] = z;
      sw[i] = this.halfWidth(x, y, z) * (1.4 - 0.4 * u);
      sa[i] = fade * (0.8 + 0.2 * Math.sin(time * 11 + u * 17 + k * 2));
    }
    const G = C.glow;
    this.writeStrand(v0, STRING_N, STRING_N, 0.62 * G, 0.36 * G, 1.0 * G);
    const r = Math.max(2, this.halfWidth(e.x, e.y, e.z) * 14) * (1 + this.shFlash[k] * 2);
    this.writeQuad(v0 + STRING_N * 2, e.x, e.y, e.z, r * (0.9 + 0.12 * Math.sin(time * 9 + k)), 0.8 * G, 0.55 * G, 1.0 * G, fade * (0.55 + 0.45 * this.shFlash[k]));
  }

  private writeTether(time: number): void {
    const a = this.tFrom, e = this.tTo;
    const dx = e.x - a.x, dy = e.y - a.y, dz = e.z - a.z;
    const len = Math.sqrt(dx * dx + dy * dy + dz * dz);
    const sp = this.sp, sw = this.sw, sa = this.sa;
    const amp = Math.min(0.35, len * 0.08);
    for (let i = 0; i < STRING_N; i++) {
      const u = i / (STRING_N - 1);
      const bell = Math.sin(Math.PI * u);
      // two crossing waves: the tether writhes like a live thing
      const w1 = Math.sin(u * 9 - time * 23) * amp * bell;
      const w2 = Math.cos(u * 7 + time * 17) * amp * bell;
      sp[i * 3] = a.x + dx * u + w1;
      sp[i * 3 + 1] = a.y + dy * u + w2;
      sp[i * 3 + 2] = a.z + dz * u - w1 * 0.5;
      sw[i] = Math.max(0.08, this.halfWidth(sp[i * 3], sp[i * 3 + 1], sp[i * 3 + 2]) * 2.2) * (1.2 - 0.4 * bell);
      sa[i] = this.tAlpha * (0.85 + 0.15 * Math.sin(time * 31 + u * 12));
    }
    const G = HP.strings.glow * 1.3;
    this.writeStrand(V_TETHER, STRING_N, STRING_N, 0.7 * G, 0.42 * G, 1.0 * G);
    const r = Math.max(0.6, this.halfWidth(e.x, e.y, e.z) * 9);
    this.writeQuad(V_TFLASH, e.x, e.y, e.z, r * (0.9 + 0.15 * Math.sin(time * 19)), 0.85 * G, 0.6 * G, 1.0 * G, 0.7 * this.tAlpha);
  }

  /** Half width (m) that stays ~2 px on screen at the camera distance of (x, y, z). */
  private halfWidth(x: number, y: number, z: number): number {
    const dx = x - this.camX, dy = y - this.camY, dz = z - this.camZ;
    return Math.max(HP.strings.minWidth, Math.sqrt(dx * dx + dy * dy + dz * dz) * HP.strings.widthK);
  }

  private writeString(v0: number, s: PuppetSlot, anchor: THREE.Vector3 | null, time: number): void {
    const C = HP.strings;
    const e = s.stringEnd;
    if (!anchor || s.snap >= 1) {
      this.collapse(v0, STRING_N * 2);
      return;
    }
    const dx = e.x - anchor.x, dy = e.y - anchor.y, dz = e.z - anchor.z;
    const len = Math.sqrt(dx * dx + dy * dy + dz * dz);
    const fade = Math.min(1, Math.max(0, (C.visible - len) / (C.visible * 0.15)));
    if (fade <= 0 || len < 0.5) {
      this.collapse(v0, STRING_N * 2);
      return;
    }
    const snapping = s.snap >= 0;
    const p = snapping ? s.snap : 0;
    const sag = Math.min(len * 0.03, 60) * (1 - p);
    // shimmer: a slow travelling wave; the snap whips it, the grab makes it ring
    const amp = Math.min(len * 0.004, 5) + (snapping ? (1 - p) * Math.min(len * 0.06, 30) : 0) + s.grabFlash * Math.min(len * 0.03, 18);
    const sp = this.sp, sw = this.sw, sa = this.sa;
    for (let i = 0; i < STRING_N; i++) {
      const u = i / (STRING_N - 1);
      const bell = Math.sin(Math.PI * u);
      const x = anchor.x + dx * u;
      const z = anchor.z + dz * u;
      const y = anchor.y + dy * u - sag * 4 * u * (1 - u) + amp * Math.sin(u * 11 - time * 9) * bell;
      sp[i * 3] = x;
      sp[i * 3 + 1] = y;
      sp[i * 3 + 2] = z;
      sw[i] = this.halfWidth(x, y, z) * (1.25 - 0.45 * u);
      sa[i] = fade * (0.8 + 0.2 * Math.sin(time * 13 + u * 20)) * (snapping ? 1 + (1 - p) : 1);
    }
    const G = C.glow;
    this.writeStrand(v0, STRING_N, STRING_N, 0.62 * G, 0.36 * G, 1.0 * G);
  }

  private writeTrail(v0: number, s: PuppetSlot, ring: Float32Array, tip: THREE.Vector3): void {
    const C = HP.strings;
    const life = Math.max(0.1, C.trailS);
    const sp = this.sp, sw = this.sw, sa = this.sa;
    const minW = Math.max(0.12, s.span * 0.008);
    let n = 0;
    if (s.flying) {
      sp[0] = tip.x;
      sp[1] = tip.y;
      sp[2] = tip.z;
      sw[0] = Math.max(minW, this.halfWidth(tip.x, tip.y, tip.z) * 1.3);
      sa[0] = 0.95;
      n = 1;
    }
    for (let j = 0; j < s.trailN && n < TRAIL_S; j++) {
      const idx = (s.trailHead - 1 - j + TRAIL) % TRAIL;
      const age = s.trailClock - s.trailTime[idx];
      if (age > life) break;
      const x = ring[idx * 3], y = ring[idx * 3 + 1], z = ring[idx * 3 + 2];
      const k = 1 - age / life;
      sp[n * 3] = x;
      sp[n * 3 + 1] = y;
      sp[n * 3 + 2] = z;
      sw[n] = Math.max(minW * (0.3 + 0.7 * k), this.halfWidth(x, y, z) * 1.3 * (0.4 + 0.6 * k));
      sa[n] = 0.95 * k * Math.sqrt(k);
      n++;
    }
    if (n < 2) {
      this.collapse(v0, TRAIL_S * 2);
      return;
    }
    const G = HP.strings.glow * 0.8;
    this.writeStrand(v0, n, TRAIL_S, 0.9 * G, 0.42 * G, 1.0 * G);
  }

  /** Camera-facing ribbon through samples 0..n−1 of the scratch arrays; samples n..nMax−1 collapse onto the last. */
  private writeStrand(v0: number, n: number, nMax: number, r: number, g: number, b: number): void {
    const sp = this.sp, sw = this.sw, sa = this.sa;
    const P = this.pos, Cc = this.col;
    for (let i = 0; i < n; i++) {
      const i0 = i > 0 ? i - 1 : 0;
      const i1 = i < n - 1 ? i + 1 : n - 1;
      const tx = sp[i1 * 3] - sp[i0 * 3], ty = sp[i1 * 3 + 1] - sp[i0 * 3 + 1], tz = sp[i1 * 3 + 2] - sp[i0 * 3 + 2];
      const px = sp[i * 3], py = sp[i * 3 + 1], pz = sp[i * 3 + 2];
      const vx = px - this.camX, vy = py - this.camY, vz = pz - this.camZ;
      // side = tangent × view (perpendicular to both: the ribbon faces the camera)
      let sx = ty * vz - tz * vy, sy = tz * vx - tx * vz, sz = tx * vy - ty * vx;
      let l = Math.sqrt(sx * sx + sy * sy + sz * sz);
      if (l < 1e-6) {
        sx = _cr.x;
        sy = _cr.y;
        sz = _cr.z;
        l = 1;
      }
      const w = sw[i] / l;
      sx *= w;
      sy *= w;
      sz *= w;
      const a = (v0 + i * 2) * 3;
      P[a] = px - sx;
      P[a + 1] = py - sy;
      P[a + 2] = pz - sz;
      P[a + 3] = px + sx;
      P[a + 4] = py + sy;
      P[a + 5] = pz + sz;
      const c = (v0 + i * 2) * 4;
      const al = Math.min(2, Math.max(0, sa[i]));
      Cc[c] = r;
      Cc[c + 1] = g;
      Cc[c + 2] = b;
      Cc[c + 3] = al;
      Cc[c + 4] = r;
      Cc[c + 5] = g;
      Cc[c + 6] = b;
      Cc[c + 7] = al;
    }
    // unused tail: degenerate quads on the last point, invisible
    const lx = sp[(n - 1) * 3], ly = sp[(n - 1) * 3 + 1], lz = sp[(n - 1) * 3 + 2];
    for (let i = n; i < nMax; i++) {
      for (let s = 0; s < 2; s++) {
        const a = (v0 + i * 2 + s) * 3;
        P[a] = lx;
        P[a + 1] = ly;
        P[a + 2] = lz;
        Cc[(v0 + i * 2 + s) * 4 + 3] = 0;
      }
    }
  }

  /** A round camera-facing flash (corner uv ±1 → radial falloff in the shader). */
  private writeQuad(v0: number, x: number, y: number, z: number, r: number, cr: number, cg: number, cb: number, a: number): void {
    const P = this.pos, Cc = this.col;
    for (let j = 0; j < 4; j++) {
      const ux = j === 0 || j === 3 ? -1 : 1;
      const uy = j < 2 ? -1 : 1;
      _v.set(x, y, z).addScaledVector(_cr, ux * r).addScaledVector(_cu, uy * r);
      const o = (v0 + j) * 3;
      P[o] = _v.x;
      P[o + 1] = _v.y;
      P[o + 2] = _v.z;
      const c = (v0 + j) * 4;
      Cc[c] = cr;
      Cc[c + 1] = cg;
      Cc[c + 2] = cb;
      Cc[c + 3] = Math.min(1.5, Math.max(0, a));
    }
  }

  private collapse(v0: number, count: number): void {
    const P = this.pos, Cc = this.col;
    for (let i = 0; i < count; i++) {
      const o = (v0 + i) * 3;
      P[o] = P[o + 1] = P[o + 2] = 0;
      Cc[(v0 + i) * 4 + 3] = 0;
    }
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.geo.dispose();
    // the material's program may be shared with nothing else: keeping it compiled is the warm-up's job, but this
    // feature is going away for good (dispose = unload), so free it
    this.mat.dispose();
  }
}
