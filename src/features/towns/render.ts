import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { setUpdateRange } from '../../core/nogc';
import type { GameContext } from '../../game/contracts';
import { createGroundMaterial } from '../../world/render/materials';
import type { GroundQuad, KitPart, KitShape, TownLabel } from './gen';

/**
 * S05 · Town renderers (one each for every loaded town):
 *  - `TownKit`: ONE BatchedMesh of unit shapes (box, cylinder, cone, pyramid, dome, sphere) for every non-facade part:
 *    the water tower, spires, domes, lamp posts, benches, the fountain, trees, sign poles, piles. Per-instance colour;
 *    the colour's alpha carries the glow (1 + g: g < 2 glows at night, g ≥ 2 always). Root is a top-level group (core
 *    shifts it), instance matrices are root-relative and rebased past 4 km.
 *  - `TownLabels`: ONE InstancedMesh of text quads (town names on the water tower and the welcome boards, MOTEL /
 *    VACANCY / DINER neon, shop signs) from a 512 × 2048 canvas atlas (64 rows, ref-counted, drawn once per text).
 *  - `TownGround`: ONE merged mesh (world ground shader: asphalt, sidewalk pavers, plaza pavers, concrete, lawns) for
 *    parking lanes, sidewalks, squares, forecourts, cross streets, front lawns of every town; rebuilt on add / remove.
 */

const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _v4 = new THREE.Vector4();
const _c = new THREE.Color();

function strip(g: THREE.BufferGeometry): THREE.BufferGeometry {
  const ng = g.index ? g.toNonIndexed() : g;
  for (const k of Object.keys(ng.attributes)) if (k !== 'position' && k !== 'normal') ng.deleteAttribute(k);
  if (ng !== g) g.dispose();
  return ng;
}

function shapeGeo(s: KitShape): THREE.BufferGeometry {
  switch (s) {
    case 'box':
      return strip(new THREE.BoxGeometry(1, 1, 1).translate(0, 0.5, 0));
    case 'cyl':
      return strip(new THREE.CylinderGeometry(1, 1, 1, 12, 1).translate(0, 0.5, 0));
    case 'cone':
      return strip(new THREE.ConeGeometry(1, 1, 12, 1).translate(0, 0.5, 0));
    case 'pyr':
      return strip(new THREE.ConeGeometry(Math.SQRT1_2, 1, 4, 1).rotateY(Math.PI / 4).translate(0, 0.5, 0));
    case 'dome':
      return strip(new THREE.SphereGeometry(1, 12, 6, 0, Math.PI * 2, 0, Math.PI / 2));
    default:
      return strip(new THREE.SphereGeometry(0.5, 12, 8).translate(0, 0.5, 0));
  }
}

const SHAPES: KitShape[] = ['box', 'cyl', 'cone', 'pyr', 'dome', 'sphere'];

/** Rest matrix of a kit part (root-relative LOCAL: subtract the origin offset and the root position). */
export function kitMatrix(p: KitPart, offX: number, offZ: number, out: THREE.Matrix4): THREE.Matrix4 {
  _e.set(p.tilt, p.yaw, p.roll, 'YXZ');
  _q.setFromEuler(_e);
  return out.compose(_p.set(p.x - offX, p.y, p.z - offZ), _q, _s.set(p.sx, p.sy, p.sz));
}

export class TownKit {
  readonly root = new THREE.Group();
  batch: THREE.BatchedMesh | null = null;
  material: THREE.MeshStandardMaterial | null = null;
  private geo = new Map<KitShape, number>();
  private tris = new Map<KitShape, number>();
  private live = new Set<number>();
  private maxInst = 2048;
  triangles = 0;

  constructor(private ctx: GameContext) {}

  get count(): number {
    return this.live.size;
  }

  init(): void {
    this.root.name = 'towns-kit';
    this.root.userData.perfOwner = 'towns';
    this.ctx.engine.scene.add(this.root);
    const mat = new THREE.MeshStandardMaterial({ roughness: 0.72, metalness: 0.06 });
    mat.name = 'towns-kit';
    mat.onBeforeCompile = (sh) => {
      sh.uniforms.uTNight = GLOBAL_UNIFORMS.uNight;
      sh.uniforms.uTTime = GLOBAL_UNIFORMS.uTime;
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', '#include <common>\nuniform float uTNight;\nuniform float uTTime;')
        .replace(
          '#include <color_fragment>',
          `#include <color_fragment>
          float tGlow = 0.0;
          #ifdef USE_COLOR_ALPHA
          tGlow = max(0.0, vColor.a - 1.0);
          diffuseColor.a = 1.0;
          #endif`,
        )
        .replace(
          '#include <emissivemap_fragment>',
          `#include <emissivemap_fragment>
          // glow codes: (0, 2) night only · [2, 10) always · ≥ 10 blinking beacon (1.1 s period)
          float tG = tGlow >= 10.0 ? (tGlow - 10.0) * (0.4 + 0.6 * uTNight) * step(0.55, fract(uTTime * 0.9)) : tGlow >= 2.0 ? (tGlow - 2.0) * (0.45 + 0.55 * uTNight) : tGlow * uTNight;
          totalEmissiveRadiance += diffuseColor.rgb * tG;`,
        );
    };
    mat.customProgramCacheKey = () => 'towns-kit-v2';
    this.material = mat;
    let verts = 0;
    const geos: THREE.BufferGeometry[] = [];
    for (const s of SHAPES) {
      const g = shapeGeo(s);
      geos.push(g);
      verts += g.getAttribute('position').count;
    }
    const b = new THREE.BatchedMesh(this.maxInst, verts + 64, 0, mat);
    b.name = 'towns-kit';
    b.frustumCulled = false;
    b.perObjectFrustumCulled = true;
    b.sortObjects = false;
    b.castShadow = true;
    b.receiveShadow = true;
    b.userData.warmup = true;
    b.userData.perfOwner = 'towns';
    SHAPES.forEach((s, k) => {
      this.geo.set(s, b.addGeometry(geos[k]));
      this.tris.set(s, geos[k].getAttribute('position').count / 3);
      geos[k].dispose();
    });
    // a hidden dummy far below: the batching (+ colour) program exists before the first town
    const d = b.addInstance(this.geo.get('box')!);
    b.setMatrixAt(d, _m.makeTranslation(0, -900, 0));
    b.setColorAt(d, _v4.set(1, 1, 1, 1));
    this.root.add(b);
    this.batch = b;
  }

  /** Add a part at its rest pose; returns the instance id (−1 when full). */
  add(p: KitPart, offX: number, offZ: number): number {
    const b = this.batch;
    if (!b) return -1;
    let id = -1;
    const g = this.geo.get(p.shape)!;
    try {
      id = b.addInstance(g);
    } catch {
      try {
        this.maxInst *= 2;
        b.setInstanceCount(this.maxInst);
        id = b.addInstance(g);
      } catch (err) {
        reportError('[towns] kit instances failed', err);
        return -1;
      }
    }
    kitMatrix(p, offX, offZ, _m);
    const rp = this.root.position;
    _m.elements[12] -= rp.x;
    _m.elements[13] -= rp.y;
    _m.elements[14] -= rp.z;
    b.setMatrixAt(id, _m);
    _c.setHex(p.color);
    b.setColorAt(id, _v4.set(_c.r, _c.g, _c.b, 1 + p.glow));
    this.live.add(id);
    this.triangles += this.tris.get(p.shape) ?? 0;
    return id;
  }

  /** Glow on / off (S05 blackout) for a part (its colour + glow code from the layout). */
  setGlow(id: number, p: KitPart, on: boolean): void {
    const b = this.batch;
    if (!b || id < 0 || !this.live.has(id)) return;
    _c.setHex(p.color);
    b.setColorAt(id, _v4.set(_c.r, _c.g, _c.b, 1 + (on ? p.glow : 0)));
  }

  remove(id: number, shape: KitShape): void {
    const b = this.batch;
    if (!b || id < 0 || !this.live.has(id)) return;
    try {
      b.deleteInstance(id);
    } catch (err) {
      reportError('[towns] kit remove failed', err);
    }
    this.live.delete(id);
    this.triangles -= this.tris.get(shape) ?? 0;
  }

  /** Pose from a LOCAL world matrix (D03 segment frames × the part's offset). */
  matrix(id: number, m: THREE.Matrix4): void {
    const b = this.batch;
    if (!b || id < 0 || !this.live.has(id)) return;
    _m2.copy(m);
    const rp = this.root.position;
    _m2.elements[12] -= rp.x;
    _m2.elements[13] -= rp.y;
    _m2.elements[14] -= rp.z;
    b.setMatrixAt(id, _m2);
  }

  /** LOCAL world matrix of an instance → out. */
  getMatrix(id: number, out: THREE.Matrix4): THREE.Matrix4 {
    const b = this.batch;
    if (!b || id < 0) return out.identity();
    b.getMatrixAt(id, out);
    const rp = this.root.position;
    out.elements[12] += rp.x;
    out.elements[13] += rp.y;
    out.elements[14] += rp.z;
    return out;
  }

  visible(id: number, on: boolean): void {
    const b = this.batch;
    if (!b || id < 0 || !this.live.has(id)) return;
    try {
      if (b.getVisibleAt(id) !== on) b.setVisibleAt(id, on);
    } catch {
      /* deleted */
    }
  }

  /** Floating origin: the root drifts with every shift; past 4 km fold its offset into the instances. */
  update(): void {
    const b = this.batch;
    if (!b) return;
    b.visible = this.live.size > 0;
    const rp = this.root.position;
    if (Math.abs(rp.x) < 4000 && Math.abs(rp.z) < 4000) return;
    for (const id of this.live) {
      try {
        b.getMatrixAt(id, _m);
        _m.elements[12] += rp.x;
        _m.elements[13] += rp.y;
        _m.elements[14] += rp.z;
        b.setMatrixAt(id, _m);
      } catch {
        /* deleted */
      }
    }
    rp.set(0, 0, 0);
  }

  dispose(): void {
    const b = this.batch;
    if (b) {
      b.removeFromParent();
      b.dispose();
    }
    this.material?.dispose();
    this.root.removeFromParent();
    this.batch = null;
    this.live.clear();
  }
}

// ─────────────────────────────── labels ───────────────────────────────
const AW = 512;
const AH = 2048;
const ROW = 32;
const ROWS = AH / ROW;

interface RowRec {
  row: number;
  refs: number;
  /** Text width / row height (the quad aspect) and the used u fraction. */
  aspect: number;
  u: number;
}

interface LabelSet {
  key: string;
  n: number;
  pos: Float64Array; // x, z
  y: Float32Array;
  yaw: Float32Array;
  h: Float32Array;
  col: Float32Array; // rgb
  glow: Float32Array;
  lot: Int32Array;
  rows: (RowRec | null)[];
  texts: string[];
  /** Blackout: glows off. */
  off: boolean;
}

export class TownLabels {
  mesh: THREE.InstancedMesh | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private g2: CanvasRenderingContext2D | null = null;
  private tex: THREE.CanvasTexture | null = null;
  private mat: THREE.MeshStandardMaterial | null = null;
  private aLabel: THREE.InstancedBufferAttribute | null = null;
  private rows = new Map<string, RowRec>();
  private freeRows: number[] = [];
  private nextRow = 0;
  private sets = new Map<string, LabelSet>();
  private hidden = new Set<number>();
  private dirty = true;
  private texDirty = false;
  private offX = NaN;
  private offZ = NaN;
  private cap = 512;

  constructor(private ctx: GameContext) {}

  init(): void {
    try {
      const cv = document.createElement('canvas');
      cv.width = AW;
      cv.height = AH;
      const g2 = cv.getContext('2d');
      if (!g2) return;
      this.canvas = cv;
      this.g2 = g2;
      const tex = new THREE.CanvasTexture(cv);
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.anisotropy = 4;
      tex.generateMipmaps = true;
      tex.minFilter = THREE.LinearMipmapLinearFilter;
      this.tex = tex;
      const mat = new THREE.MeshStandardMaterial({ map: tex, alphaTest: 0.45, roughness: 0.55, metalness: 0 });
      mat.name = 'towns-labels';
      mat.onBeforeCompile = (sh) => {
        sh.uniforms.uTNight = GLOBAL_UNIFORMS.uNight;
        sh.uniforms.uTTime = GLOBAL_UNIFORMS.uTime;
        sh.vertexShader = sh.vertexShader
          .replace('#include <common>', '#include <common>\nattribute vec4 aLabel;\nvarying float vLGlow;')
          .replace('#include <uv_vertex>', '#include <uv_vertex>\nvMapUv = vec2(uv.x * aLabel.z, mix(aLabel.y, aLabel.x, uv.y));\nvLGlow = aLabel.w;');
        sh.fragmentShader = sh.fragmentShader
          .replace('#include <common>', '#include <common>\nuniform float uTNight;\nuniform float uTTime;\nvarying float vLGlow;')
          .replace(
            '#include <emissivemap_fragment>',
            `#include <emissivemap_fragment>
            // ≥ 10: a tired neon tube (VACANCY): on, with short random drop-outs
            float lFl = step(0.13, fract(sin(floor(uTTime * 9.0) * 12.9898) * 43758.5453));
            float lG = vLGlow >= 10.0 ? (vLGlow - 10.0) * (0.5 + 0.5 * uTNight) * (0.15 + 0.85 * lFl) : vLGlow >= 2.0 ? (vLGlow - 2.0) * (0.5 + 0.5 * uTNight) : vLGlow * uTNight;
            totalEmissiveRadiance += diffuseColor.rgb * lG;`,
          );
      };
      mat.customProgramCacheKey = () => 'towns-labels-v2';
      this.mat = mat;
      this.mesh = this.makeMesh(this.cap);
      this.ctx.engine.scene.add(this.mesh);
    } catch (err) {
      reportError('[towns] labels init failed', err);
    }
  }

  private makeMesh(n: number): THREE.InstancedMesh {
    const g = new THREE.PlaneGeometry(1, 1);
    this.aLabel = new THREE.InstancedBufferAttribute(new Float32Array(n * 4), 4);
    this.aLabel.setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('aLabel', this.aLabel);
    const m = new THREE.InstancedMesh(g, this.mat!, n);
    m.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(n * 3), 3);
    m.name = 'towns-labels';
    m.count = 0;
    m.frustumCulled = false;
    m.castShadow = false;
    m.receiveShadow = true;
    m.matrixAutoUpdate = false;
    m.userData.noOriginShift = true;
    m.userData.perfOwner = 'towns';
    m.userData.warmup = true;
    return m;
  }

  get material(): THREE.Material | null {
    return this.mat;
  }

  private rowFor(text: string): RowRec | null {
    const got = this.rows.get(text);
    if (got) {
      got.refs++;
      return got;
    }
    let row = -1;
    if (this.nextRow < ROWS) row = this.nextRow++;
    else {
      // reuse an unreferenced row (its old text is forgotten)
      for (const [t, r] of this.rows) {
        if (r.refs > 0) continue;
        row = r.row;
        this.rows.delete(t);
        break;
      }
    }
    if (row < 0) return null;
    const g = this.g2!;
    const y0 = row * ROW;
    g.clearRect(0, y0, AW, ROW);
    g.font = '800 25px "Trebuchet MS", "Segoe UI", Arial, sans-serif';
    g.textBaseline = 'middle';
    g.textAlign = 'left';
    const w = Math.min(AW - 8, Math.ceil(g.measureText(text).width));
    const full = g.measureText(text).width;
    g.save();
    g.beginPath();
    g.rect(0, y0, AW, ROW);
    g.clip();
    g.translate(4, y0 + ROW / 2 + 1);
    if (full > AW - 8) g.scale((AW - 8) / full, 1);
    g.fillStyle = '#ffffff';
    g.fillText(text, 0, 0);
    g.restore();
    this.texDirty = true;
    const rec: RowRec = { row, refs: 1, aspect: (w + 8) / ROW, u: (w + 8) / AW };
    this.rows.set(text, rec);
    return rec;
  }

  add(key: string, labels: TownLabel[], lotBase: number): void {
    this.remove(key);
    if (!this.g2) return;
    const n = labels.length;
    const S: LabelSet = {
      key, n, pos: new Float64Array(n * 2), y: new Float32Array(n), yaw: new Float32Array(n), h: new Float32Array(n),
      col: new Float32Array(n * 3), glow: new Float32Array(n), lot: new Int32Array(n), rows: [], texts: [], off: false,
    };
    for (let i = 0; i < n; i++) {
      const l = labels[i];
      S.pos[i * 2] = l.x;
      S.pos[i * 2 + 1] = l.z;
      S.y[i] = l.y;
      S.yaw[i] = l.yaw;
      S.h[i] = l.h;
      _c.setHex(l.color);
      S.col[i * 3] = _c.r;
      S.col[i * 3 + 1] = _c.g;
      S.col[i * 3 + 2] = _c.b;
      S.glow[i] = l.glow;
      S.lot[i] = l.lot >= 0 ? lotBase + l.lot : l.lot <= -2 ? -2 : -1;
      S.rows.push(this.rowFor(l.text));
      S.texts.push(l.text);
    }
    this.sets.set(key, S);
    this.dirty = true;
  }

  remove(key: string): void {
    const S = this.sets.get(key);
    if (!S) return;
    for (const r of S.rows) if (r) r.refs = Math.max(0, r.refs - 1);
    this.sets.delete(key);
    this.dirty = true;
  }

  setLotHidden(lot: number, hidden: boolean): void {
    if (hidden === this.hidden.has(lot)) return;
    if (hidden) this.hidden.add(lot);
    else this.hidden.delete(lot);
    this.dirty = true;
  }

  /** S05 blackout: a set's lit / neon labels go dark (painted ones stay). */
  setPower(key: string, on: boolean): void {
    const S = this.sets.get(key);
    if (!S || S.off === !on) return;
    S.off = !on;
    this.dirty = true;
  }

  /** The water tower's labels follow it (hidden while it falls: the tank breaks up anyway). */
  setTowerHidden(key: string, hidden: boolean): void {
    const S = this.sets.get(key);
    if (!S) return;
    const k = `${key}#tower`;
    if (hidden === this.hidden.has(-hashKey(k))) return;
    if (hidden) this.hidden.add(-hashKey(k));
    else this.hidden.delete(-hashKey(k));
    this.dirty = true;
  }

  update(offX: number, offZ: number): void {
    const m = this.mesh;
    if (!m) return;
    if (this.texDirty && this.tex) {
      this.tex.needsUpdate = true;
      this.texDirty = false;
    }
    if (!this.dirty && offX === this.offX && offZ === this.offZ) return;
    this.dirty = false;
    this.offX = offX;
    this.offZ = offZ;
    let total = 0;
    for (const S of this.sets.values()) total += S.n;
    if (total > this.cap) {
      while (this.cap < total) this.cap *= 2;
      const old = m;
      this.mesh = this.makeMesh(this.cap);
      this.ctx.engine.scene.add(this.mesh);
      old.removeFromParent();
      old.geometry.dispose();
      old.dispose();
    }
    const mesh = this.mesh!;
    const M = mesh.instanceMatrix.array as Float32Array;
    const C = mesh.instanceColor!.array as Float32Array;
    const A = this.aLabel!.array as Float32Array;
    let n = 0;
    for (const S of this.sets.values()) {
      const towerHidden = this.hidden.has(-hashKey(`${S.key}#tower`));
      for (let i = 0; i < S.n; i++) {
        const r = S.rows[i];
        if (!r) continue;
        const lot = S.lot[i];
        if (lot >= 0 && this.hidden.has(lot)) continue;
        if (lot === -2 && towerHidden) continue;
        const h = S.h[i], w = h * r.aspect;
        const c = Math.cos(S.yaw[i]), s = Math.sin(S.yaw[i]);
        const o = n * 16;
        // plane faces +Z: X axis (c, 0, −s)·w, Y axis h, Z axis (s, 0, c)
        M[o] = c * w;
        M[o + 1] = 0;
        M[o + 2] = -s * w;
        M[o + 3] = 0;
        M[o + 4] = 0;
        M[o + 5] = h;
        M[o + 6] = 0;
        M[o + 7] = 0;
        M[o + 8] = s;
        M[o + 9] = 0;
        M[o + 10] = c;
        M[o + 11] = 0;
        M[o + 12] = S.pos[i * 2] - offX;
        M[o + 13] = S.y[i];
        M[o + 14] = S.pos[i * 2 + 1] - offZ;
        M[o + 15] = 1;
        C[n * 3] = S.col[i * 3];
        C[n * 3 + 1] = S.col[i * 3 + 1];
        C[n * 3 + 2] = S.col[i * 3 + 2];
        const vTop = 1 - (r.row * ROW + 2) / AH, vBot = 1 - ((r.row + 1) * ROW - 2) / AH;
        A[n * 4] = vTop;
        A[n * 4 + 1] = vBot;
        A[n * 4 + 2] = r.u;
        A[n * 4 + 3] = S.off ? 0 : S.glow[i];
        n++;
      }
    }
    mesh.count = n;
    mesh.visible = n > 0;
    for (const a of [mesh.instanceMatrix, mesh.instanceColor!, this.aLabel!]) {
      setUpdateRange(a, Math.max(1, n) * a.itemSize);
      a.needsUpdate = true;
    }
  }

  dispose(): void {
    const m = this.mesh;
    if (m) {
      m.removeFromParent();
      m.geometry.dispose();
      m.dispose();
    }
    this.mat?.dispose();
    this.tex?.dispose();
    this.mesh = null;
    this.sets.clear();
    this.rows.clear();
  }
}

function hashKey(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return (h >>> 0) % 1e9 + 10;
}

// ─────────────────────────────── ground ───────────────────────────────
/** The town ground's attribute set (position, normal, RGB colour, aMat) for warmMaterials: one tiny stand-in. */
let groundWarmGeo: THREE.BufferGeometry | null = null;
export function townGroundWarmGeo(): THREE.BufferGeometry {
  if (groundWarmGeo) return groundWarmGeo;
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(9), 3));
  g.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(9), 3));
  g.setAttribute('color', new THREE.BufferAttribute(new Float32Array(9), 3));
  g.setAttribute('aMat', new THREE.BufferAttribute(new Float32Array(3), 1));
  groundWarmGeo = g;
  return g;
}

export class TownGround {
  readonly root = new THREE.Group();
  mesh: THREE.Mesh | null = null;
  readonly material: THREE.MeshStandardMaterial;
  private sets = new Map<string, GroundQuad[]>();
  private dirty = false;
  quads = 0;

  constructor(private ctx: GameContext) {
    this.material = createGroundMaterial();
    this.root.name = 'towns-ground';
    this.root.userData.perfOwner = 'towns';
  }

  init(): void {
    this.ctx.engine.scene.add(this.root);
  }

  add(key: string, q: GroundQuad[]): void {
    this.sets.set(key, q);
    this.dirty = true;
  }

  remove(key: string): void {
    if (this.sets.delete(key)) this.dirty = true;
  }

  /** Rebuild the merged mesh (LOCAL = absolute − offset; the root resets to 0 and core shifts it afterwards). */
  update(offX: number, offZ: number): void {
    if (!this.dirty) return;
    this.dirty = false;
    let n = 0;
    for (const l of this.sets.values()) n += l.length;
    this.quads = n;
    if (this.mesh) {
      this.mesh.removeFromParent();
      this.mesh.geometry.dispose();
      this.mesh = null;
    }
    this.root.position.set(0, 0, 0);
    if (!n) return;
    const pos = new Float32Array(n * 18);
    const nor = new Float32Array(n * 18);
    const col = new Float32Array(n * 18);
    const mat = new Float32Array(n * 6);
    let v = 0;
    for (const list of this.sets.values()) {
      for (const q of list) {
        _c.setHex(q.color);
        // two triangles: 0 1 2, 0 2 3 (CCW seen from +Y needs the reverse order in three's right-handed x/z)
        for (const k of [0, 2, 1, 0, 3, 2]) {
          pos[v * 3] = q.p[k * 2] - offX;
          pos[v * 3 + 1] = q.y[k];
          pos[v * 3 + 2] = q.p[k * 2 + 1] - offZ;
          nor[v * 3 + 1] = 1;
          col[v * 3] = _c.r;
          col[v * 3 + 1] = _c.g;
          col[v * 3 + 2] = _c.b;
          mat[v] = q.mat;
          v++;
        }
      }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
    g.setAttribute('color', new THREE.BufferAttribute(col, 3));
    g.setAttribute('aMat', new THREE.BufferAttribute(mat, 1));
    g.computeBoundingSphere();
    const m = new THREE.Mesh(g, this.material);
    m.name = 'towns-ground';
    m.receiveShadow = true;
    m.castShadow = false;
    m.userData.perfOwner = 'towns';
    this.root.add(m);
    this.mesh = m;
  }

  dispose(): void {
    if (this.mesh) {
      this.mesh.geometry.dispose();
      this.mesh.removeFromParent();
    }
    this.material.dispose();
    this.root.removeFromParent();
    this.sets.clear();
  }
}

// ─────────────────────────────── flood fronts ───────────────────────────────
export interface FrontSpec {
  /** LOCAL centre on the street, unit travel direction, height, width (across), length (along). */
  x: number;
  y: number;
  z: number;
  tx: number;
  tz: number;
  h: number;
  w: number;
  len: number;
}

const FLOOD_CAP = 8;

/** S05 · the water tower flood: translucent water fronts racing down the main street (one instanced draw). */
export class TownFlood {
  mesh: THREE.InstancedMesh | null = null;
  material: THREE.MeshStandardMaterial | null = null;
  private slots = new Map<string, number>();
  private free: number[] = [];
  private live = 0;

  constructor(private ctx: GameContext) {}

  init(): void {
    // a wave: a box whose front face leans back (the crest leads), base at y = 0, front at +Z
    const g = new THREE.BoxGeometry(1, 1, 1, 1, 1, 1).translate(0, 0.5, 0);
    const pos = g.getAttribute('position') as THREE.BufferAttribute;
    for (let i = 0; i < pos.count; i++) {
      const y = pos.getY(i), z = pos.getZ(i);
      if (y > 0.9) pos.setZ(i, z - 0.35); // the top trails behind the toe
    }
    g.computeVertexNormals();
    const mat = new THREE.MeshStandardMaterial({ color: 0x8fd4ea, transparent: true, opacity: 0.74, roughness: 0.06, metalness: 0.12, depthWrite: false });
    mat.name = 'towns-flood';
    const m = new THREE.InstancedMesh(g, mat, FLOOD_CAP);
    m.name = 'towns-flood';
    m.count = FLOOD_CAP;
    m.frustumCulled = false;
    m.castShadow = false;
    m.receiveShadow = false;
    m.matrixAutoUpdate = false;
    m.userData.noOriginShift = true;
    m.userData.perfOwner = 'towns';
    m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    _m.makeScale(0, 0, 0);
    for (let i = 0; i < FLOOD_CAP; i++) m.setMatrixAt(i, _m);
    m.visible = false;
    m.renderOrder = 4;
    this.ctx.engine.scene.add(m);
    this.mesh = m;
    this.material = mat;
    for (let i = FLOOD_CAP - 1; i >= 0; i--) this.free.push(i);
  }

  setFront(key: string, f: number, s: FrontSpec | null): void {
    const m = this.mesh;
    if (!m) return;
    const id = `${key}#${f}`;
    let slot = this.slots.get(id);
    if (!s) {
      if (slot === undefined) return;
      m.setMatrixAt(slot, _m.makeScale(0, 0, 0));
      this.slots.delete(id);
      this.free.push(slot);
      this.live--;
    } else {
      if (slot === undefined) {
        const got = this.free.pop();
        if (got === undefined) return;
        slot = got;
        this.slots.set(id, slot);
        this.live++;
      }
      _e.set(0, Math.atan2(s.tx, s.tz), 0, 'YXZ');
      _q.setFromEuler(_e);
      m.setMatrixAt(slot, _m.compose(_p.set(s.x, s.y - 0.1, s.z), _q, _s.set(s.w, s.h, s.len)));
    }
    m.instanceMatrix.needsUpdate = true;
    m.visible = this.live > 0;
  }

  clear(key: string): void {
    for (const f of [0, 1, 2, 3]) this.setFront(key, f, null);
  }

  dispose(): void {
    const m = this.mesh;
    if (m) {
      m.removeFromParent();
      m.geometry.dispose();
      m.dispose();
    }
    this.material?.dispose();
    this.mesh = null;
  }
}
