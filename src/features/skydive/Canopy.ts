import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { warmMaterials } from '../../core/warm';

/**
 * C07 · code-built ram-air canopies: ONE InstancedMesh for every canopy in the sky (yours, the formation's, cut-away
 * ones fluttering off) + ONE LineSegments for all their suspension lines = 2 draw calls. 9 cells, each built on its
 * own (rib · puffed middle · rib) so the stripes stay crisp and the ribs read as pinches. Vertex colour r = stripe mask
 * (1 = the instance colour, 0 = cream), g = shade (bottom skin darker); the shader mixes them per instance.
 * Canopy local frame: span along X, chord along Z (leading edge +Z), the arc's top at the origin, lines below.
 * Owners write every visible slot each frame (`set`); `sync()` hides the rest. Positions are LOCAL (the meshes are
 * noOriginShift: owners shift their own state on 'originShift').
 */
export const CANOPY_CAP = 12;
const CELLS = 9;
const ARC = 0.55; // rad half-arc of the span
const LOOP: { x: number; top: boolean }[] = [
  { x: 0, top: true }, { x: 0.04, top: true }, { x: 0.12, top: true }, { x: 0.25, top: true }, { x: 0.45, top: true }, { x: 0.7, top: true }, { x: 1, top: true },
  { x: 0.7, top: false }, { x: 0.45, top: false }, { x: 0.25, top: false }, { x: 0.12, top: false }, { x: 0.04, top: false },
];
const STRIPES = [1, 0, 1, 0, 1, 0, 1, 0, 1];
/** Line attachments: 10 ribs × 3 chord rows + 2 brake lines. */
const ROWS = [0.12, 0.4, 0.7];
const LINES = (CELLS + 1) * ROWS.length + 2;
const LV = LINES * 2;

function thick(xc: number): number {
  const x = Math.min(1, Math.max(0, xc));
  return 5 * 0.17 * (0.2969 * Math.sqrt(x) - 0.126 * x - 0.3516 * x * x + 0.2843 * x * x * x - 0.1015 * x * x * x * x);
}

/** A section point (xc along the chord, top / bottom skin) at span u ∈ [-1, 1], puffed by `bulge`. */
function point(u: number, xc: number, top: boolean, bulge: number, span: number, chord: number, out: THREE.Vector3): THREE.Vector3 {
  const R = span / 2 / ARC;
  const t = thick(xc) * chord;
  const y = top ? t * bulge : -t * 0.28 * (0.6 + 0.4 * bulge);
  const th = u * ARC;
  return out.set((R + y) * Math.sin(th), (R + y) * Math.cos(th) - R, chord * (0.5 - xc));
}

/** T8-N09: exported so the record's big instanced canopy field shares the look (and the 'sky-canopy-v1' program). */
export function buildCanopyGeometry(span: number, chord: number): THREE.BufferGeometry {
  return buildGeometry(span, chord);
}

function buildGeometry(span: number, chord: number): THREE.BufferGeometry {
  const pos: number[] = [];
  const col: number[] = [];
  const idx: number[] = [];
  const p = new THREE.Vector3();
  const np = LOOP.length;
  for (let c = 0; c < CELLS; c++) {
    const base = pos.length / 3;
    for (let s = 0; s < 3; s++) {
      const u = -1 + (2 * (c + s * 0.5)) / CELLS;
      const bulge = s === 1 ? 1.2 : 0.92;
      for (const q of LOOP) {
        point(u, q.x, q.top, bulge, span, chord, p);
        pos.push(p.x, p.y, p.z);
        col.push(STRIPES[c], q.top ? 1 : 0.8, 1);
      }
    }
    for (let s = 0; s < 2; s++) {
      for (let i = 0; i < np; i++) {
        const a = base + s * np + i, b = base + s * np + ((i + 1) % np);
        const a2 = a + np, b2 = b + np;
        idx.push(a, b, a2, b, b2, a2);
      }
    }
  }
  // tip caps (fans from the section centre)
  for (const u of [-1, 1]) {
    const base = pos.length / 3;
    let cx = 0, cy = 0, cz = 0;
    for (const q of LOOP) {
      point(u, q.x, q.top, 0.92, span, chord, p);
      pos.push(p.x, p.y, p.z);
      col.push(1, 0.85, 1);
      cx += p.x;
      cy += p.y;
      cz += p.z;
    }
    pos.push(cx / np, cy / np, cz / np);
    col.push(1, 0.85, 1);
    const ctr = base + np;
    for (let i = 0; i < np; i++) idx.push(base + i, base + ((i + 1) % np), ctr);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  g.setIndex(idx);
  g.computeVertexNormals();
  g.computeBoundingSphere();
  return g;
}

/** T8-N09: a fresh canopy material (same program key as the kit's). */
export function makeCanopyMaterial(): THREE.MeshStandardMaterial {
  return makeMaterial();
}

function makeMaterial(): THREE.MeshStandardMaterial {
  const m = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.72, metalness: 0, side: THREE.DoubleSide });
  m.onBeforeCompile = (sh) => {
    sh.vertexShader = sh.vertexShader.replace(
      '#include <color_vertex>',
      `#if defined( USE_COLOR ) || defined( USE_INSTANCING_COLOR )
  vColor = vec4( 1.0 ); // T1 hook (HEALTH-923-b): r187's vColor is a vec4
#endif
#if defined( USE_INSTANCING_COLOR ) && defined( USE_COLOR )
  vColor.rgb = mix( vec3( 0.97, 0.95, 0.9 ), instanceColor.rgb, color.r ) * color.g;
#elif defined( USE_COLOR )
  vColor.rgb = vec3( color.g );
#endif`,
    );
  };
  m.customProgramCacheKey = () => 'sky-canopy-v1';
  m.name = 'skydive.canopy';
  return m;
}

const _m = new THREE.Matrix4();
const _a = new THREE.Vector3();
const _h = new THREE.Vector3();
const _c = new THREE.Color();
const ZERO = new THREE.Matrix4().makeScale(0, 0, 0);

export class CanopyKit {
  readonly mesh: THREE.InstancedMesh;
  readonly lines: THREE.LineSegments;
  private readonly used = new Uint8Array(CANOPY_CAP);
  private readonly drawn = new Uint8Array(CANOPY_CAP);
  /** Local line attachments (canopy space), harness ends per line (canopy space, unscaled). */
  private readonly attach = new Float32Array(LINES * 3);
  private readonly harness = new Float32Array(LINES * 3);
  private readonly linePos: Float32Array;
  private readonly geo: THREE.BufferGeometry;
  private readonly mat: THREE.MeshStandardMaterial;
  private readonly lineMat: THREE.LineBasicMaterial;
  private dirty = false;
  readonly lineLen: number;

  constructor(private ctx: GameContext, span: number, chord: number, lineLen: number) {
    this.lineLen = lineLen;
    this.geo = buildGeometry(span, chord);
    this.mat = makeMaterial();
    const mesh = new THREE.InstancedMesh(this.geo, this.mat, CANOPY_CAP);
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    for (let i = 0; i < CANOPY_CAP; i++) {
      mesh.setMatrixAt(i, ZERO);
      mesh.setColorAt(i, _c.set(0xff7a6b));
    }
    mesh.frustumCulled = false;
    mesh.castShadow = true;
    mesh.receiveShadow = false;
    mesh.userData.noOriginShift = true;
    mesh.userData.owner = 'skydive';
    mesh.name = 'skydive-canopies';
    mesh.visible = false;
    this.mesh = mesh;
    // lines: rib bottoms at 3 chord rows → the two risers; brake lines from the trailing-edge tips
    const p = new THREE.Vector3();
    let k = 0;
    for (let r = 0; r <= CELLS; r++) {
      const u = -1 + (2 * r) / CELLS;
      for (const xc of ROWS) {
        point(u, xc, false, 0.92, span, chord, p);
        this.attach.set([p.x, p.y, p.z], k * 3);
        this.harness.set([u >= 0 ? 0.22 : -0.22, -lineLen, 0.05], k * 3);
        k++;
      }
    }
    for (const u of [-0.96, 0.96]) {
      point(u, 1, false, 0.92, span, chord, p);
      this.attach.set([p.x, p.y, p.z], k * 3);
      this.harness.set([u >= 0 ? 0.3 : -0.3, -lineLen + 0.55, 0.12], k * 3);
      k++;
    }
    this.linePos = new Float32Array(CANOPY_CAP * LV * 3);
    const lg = new THREE.BufferGeometry();
    const attr = new THREE.BufferAttribute(this.linePos, 3);
    attr.setUsage(THREE.DynamicDrawUsage);
    lg.setAttribute('position', attr);
    lg.setDrawRange(0, 0);
    this.lineMat = new THREE.LineBasicMaterial({ color: 0x3a3842, transparent: true, opacity: 0.6, depthWrite: false });
    this.lines = new THREE.LineSegments(lg, this.lineMat);
    this.lines.frustumCulled = false;
    this.lines.userData.noOriginShift = true;
    this.lines.userData.owner = 'skydive';
    this.lines.name = 'skydive-lines';
    this.lines.visible = false;
    ctx.engine.scene.add(mesh, this.lines);
    warmMaterials(ctx, [
      { material: this.mat, instanced: 'color', shadow: true, geometry: this.geo },
      { material: this.lineMat, line: true },
    ]);
  }

  /** A free slot (-1 when all are flying), coloured (sRGB hex). */
  alloc(color: number): number {
    for (let i = 0; i < CANOPY_CAP; i++) {
      if (this.used[i]) continue;
      this.used[i] = 1;
      this.mesh.setColorAt(i, _c.setHex(color));
      if (this.mesh.instanceColor) this.mesh.instanceColor.needsUpdate = true;
      return i;
    }
    return -1;
  }

  free(i: number): void {
    if (i >= 0 && i < CANOPY_CAP) this.used[i] = 0;
  }

  get inUse(): number {
    let n = 0;
    for (let i = 0; i < CANOPY_CAP; i++) n += this.used[i];
    return n;
  }

  /** This frame's pose of slot i: canopy top-centre (LOCAL), rotation, scale (deploy / collapse), line slack 0..1. */
  set(i: number, center: THREE.Vector3, q: THREE.Quaternion, scale: THREE.Vector3, lineK = 1): void {
    if (i < 0 || i >= CANOPY_CAP || !this.used[i]) return;
    _m.compose(center, q, scale);
    this.mesh.setMatrixAt(i, _m);
    this.drawn[i] = 1;
    this.dirty = true;
    // the lines: attachments through the scaled matrix, harness ends unscaled (lineK shortens them while packed)
    const lp = this.linePos;
    const o = i * LV * 3;
    for (let l = 0; l < LINES; l++) {
      _a.fromArray(this.attach, l * 3).applyMatrix4(_m);
      _h.fromArray(this.harness, l * 3);
      _h.y *= lineK;
      _h.applyQuaternion(q).add(center);
      lp[o + l * 6] = _a.x;
      lp[o + l * 6 + 1] = _a.y;
      lp[o + l * 6 + 2] = _a.z;
      lp[o + l * 6 + 3] = _h.x;
      lp[o + l * 6 + 4] = _h.y;
      lp[o + l * 6 + 5] = _h.z;
    }
  }

  /** Once per frame after the owners: hide what was not set, upload. */
  sync(): void {
    let any = false;
    let last = -1;
    for (let i = 0; i < CANOPY_CAP; i++) {
      if (this.drawn[i]) {
        any = true;
        last = i;
      } else if (this.dirty || this.mesh.visible) {
        this.mesh.setMatrixAt(i, ZERO);
        const o = i * LV * 3;
        this.linePos.fill(0, o, o + LV * 3);
      }
    }
    this.mesh.visible = any;
    this.lines.visible = any;
    if (any || this.dirty) {
      this.mesh.instanceMatrix.needsUpdate = true;
      const g = this.lines.geometry;
      g.setDrawRange(0, (last + 1) * LV);
      (g.getAttribute('position') as THREE.BufferAttribute).needsUpdate = true;
    }
    this.dirty = any;
    this.drawn.fill(0);
  }

  setShadows(on: boolean): void {
    this.mesh.castShadow = on;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.lines.removeFromParent();
    this.geo.dispose();
    this.mat.dispose();
    this.lines.geometry.dispose();
    this.lineMat.dispose();
    this.mesh.dispose();
  }
}
