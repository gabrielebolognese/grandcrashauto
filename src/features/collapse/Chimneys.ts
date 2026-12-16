import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { G, RAPIER, groups } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import type { SpawnHandle } from '../../game/registry';
import { COLLAPSE } from './config';
import type { Collapse } from './Collapse';
import { S_BROKEN, S_LANDED, type Structure } from './Structure';
import type { LinkDef, SegmentDef, StructureSpec } from './types';
import { len2 } from '../../core/math';

const CAP = 640;
const _m = new THREE.Matrix4();
const _s = new THREE.Matrix4();
const _v = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _sc = new THREE.Vector3();
const _c = new THREE.Color();
const ZERO = new THREE.Matrix4().makeScale(0, 0, 0);

export type ChimneyKind = 'chimney' | 'column';

export interface Chimney {
  kind: ChimneyKind;
  /** LOCAL base (ground point of the axis), kept for the spawn handle. */
  pos: THREE.Vector3;
  st: Structure;
  slots: Int32Array;
  r: Float32Array;
  hs: number;
  body: RAPIER.RigidBody | null;
  smokeT: number;
  alive: boolean;
  handle: SpawnHandle;
}

/**
 * D03 demo structures drawn by D03 itself: `collapse.chimney` (a 120 m brick factory chimney, hollow segments,
 * red-and-white aviation bands, smoking) and the test `column` (1 km concrete). ONE InstancedMesh (hollow tube unit
 * piece: outer + inner wall + rims, brick shader) for all of them, a fixed body of cylinder colliders per structure
 * (D03 disables the colliders of falling / broken segments and re-enables them on restore).
 */
export class Chimneys {
  private root = new THREE.Group();
  private mesh: THREE.InstancedMesh | null = null;
  private style: THREE.InstancedBufferAttribute | null = null;
  private free: number[] = [];
  private used = 0;
  private list: Chimney[] = [];
  private dirty = false;

  constructor(private ctx: GameContext, private sys: Collapse) {}

  get count(): number {
    return this.list.length;
  }

  init(): void {
    this.root.name = 'collapse-chimneys';
    this.ctx.engine.scene.add(this.root);
    const geo = tubeGeometry(16);
    const styleArr = new Float32Array(CAP);
    this.style = new THREE.InstancedBufferAttribute(styleArr, 1);
    geo.setAttribute('aStyle', this.style);
    const mat = brickMaterial();
    const mesh = new THREE.InstancedMesh(geo, mat, CAP);
    mesh.name = 'collapse-chimneys';
    mesh.count = 0;
    mesh.frustumCulled = false;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.visible = false;
    mesh.userData.warmup = true;
    mesh.userData.perfOwner = 'collapse';
    mesh.setColorAt(0, _c.set(0xffffff));
    this.root.add(mesh);
    this.mesh = mesh;
    for (let i = CAP - 1; i >= 0; i--) this.free.push(i);
    try {
      warmMaterials(this.ctx, [{ material: mat, instanced: 'color', shadow: true, geometry: geo }]);
    } catch {
      /* warm-up is best effort */
    }
  }

  dispose(): void {
    for (const c of [...this.list]) this.remove(c);
    if (this.mesh) {
      this.mesh.geometry.dispose();
      (this.mesh.material as THREE.Material).dispose();
      this.mesh.dispose();
      this.mesh = null;
    }
    this.root.removeFromParent();
  }

  /**
   * A chimney / column standing at LOCAL ground point `base` (height m, segment count). Recycles the oldest past the
   * budget. Returns the spawn handle (null: no room / not ready).
   */
  spawn(base: THREE.Vector3, kind: ChimneyKind, height?: number): Chimney | null {
    const mesh = this.mesh;
    if (!mesh) return null;
    const C = COLLAPSE;
    const isCol = kind === 'column';
    const H = Math.max(20, Math.min(5000, height ?? (isCol ? 1000 : C.chimney.height)));
    const n = isCol ? Math.max(8, Math.min(64, Math.round(H / 25))) : Math.max(6, Math.min(32, Math.round(C.chimney.segments * Math.sqrt(H / 120))));
    const r0 = isCol ? Math.max(4, C.column.radius * Math.sqrt(H / 1000)) : C.chimney.baseR * Math.sqrt(H / 120);
    const r1 = r0 * (isCol ? 0.65 : C.chimney.topR / C.chimney.baseR);
    while ((this.list.length >= Math.max(1, C.maxDemo) || this.free.length < n) && this.list.length) this.remove(this.list[0]);
    if (this.free.length < n) return null;
    const slots = new Int32Array(n);
    const r = new Float32Array(n);
    const hs = H / n;
    for (let i = 0; i < n; i++) {
      slots[i] = this.free.pop()!;
      r[i] = r0 + (r1 - r0) * ((i + 0.5) / n);
      this.used = Math.max(this.used, slots[i] + 1);
    }
    // colliders: one fixed body at the base, a cylinder per segment
    let body: RAPIER.RigidBody | null = null;
    const cols: number[][] = [];
    try {
      body = this.ctx.physics.world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(base.x, base.y, base.z));
      for (let i = 0; i < n; i++) {
        const col = this.ctx.physics.world.createCollider(
          RAPIER.ColliderDesc.cylinder(hs / 2, r[i]).setTranslation(0, (i + 0.5) * hs, 0).setFriction(0.8).setCollisionGroups(groups(G.WORLD, G.ALL)),
          body,
        );
        this.ctx.physics.tag(col, { kind: 'building', material: isCol ? 'concrete' : 'concrete' });
        cols.push([col.handle]);
      }
    } catch (err) {
      reportError('[collapse] chimney colliders failed', err);
    }
    const ch = { kind, pos: new THREE.Vector3(), slots, r, hs, body, smokeT: 0, alive: true } as Chimney;
    const style = this.style!;
    for (let i = 0; i < n; i++) {
      const s = slots[i];
      // brick body with two red / white aviation bands near the top (chimney); plain concrete (column)
      if (isCol) _c.setHex(i % 7 === 6 ? 0xb9b4aa : 0xcfcac0);
      else if (i >= n - 3 && i < n - 1) _c.setHex((n - 1 - i) % 2 === 0 ? 0xf2efe8 : 0xc4372c);
      else if (i === n - 1) _c.setHex(0x3a3532);
      else _c.setHex(0xa65a3c).lerp(_c2.setHex(0x5a3a30), Math.max(0, (i - n * 0.6) / (n * 0.4)) * 0.6);
      mesh.setColorAt(s, _c);
      style.setX(s, isCol ? 1 : 0);
    }
    style.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    const sys = this.sys;
    const st = sys.registerInternal(
      buildSpec(kind, base, H, n, r0, r1, cols, (i, m) => this.write(ch, i, m)),
    );
    ch.st = st;
    for (let i = 0; i < n; i++) this.write(ch, i, restMatrix(st, i));
    ch.handle = {
      get alive() {
        return ch.alive;
      },
      get position() {
        return ch.alive ? ch.pos.set(st.rx[0], st.ry[0] - hs / 2, st.rz[0]) : null;
      },
      despawn: () => this.remove(ch),
    };
    this.list.push(ch);
    mesh.count = this.used;
    mesh.visible = true;
    return ch;
  }

  /** Segment frame from D03 → instance matrix (× unit tube scale, root-relative). */
  private write(ch: Chimney, i: number, m: THREE.Matrix4 | null): void {
    const mesh = this.mesh;
    if (!mesh || !ch.alive || i < 0 || i >= ch.slots.length) return;
    const slot = ch.slots[i];
    if (!m) {
      mesh.setMatrixAt(slot, ZERO);
    } else {
      _s.makeScale(ch.r[i], ch.hs, ch.r[i]);
      _m.multiplyMatrices(m, _s);
      const rp = this.root.position;
      _m.elements[12] -= rp.x;
      _m.elements[13] -= rp.y;
      _m.elements[14] -= rp.z;
      mesh.setMatrixAt(slot, _m);
    }
    this.dirty = true;
  }

  remove(ch: Chimney): void {
    if (!ch.alive) return;
    ch.alive = false;
    try {
      ch.st.unregister();
    } catch {
      /* gone */
    }
    if (ch.body) this.ctx.physics.removeBody(ch.body);
    ch.body = null;
    const mesh = this.mesh;
    for (let i = 0; i < ch.slots.length; i++) {
      mesh?.setMatrixAt(ch.slots[i], ZERO);
      this.free.push(ch.slots[i]);
    }
    this.dirty = true;
    const k = this.list.indexOf(ch);
    if (k >= 0) this.list.splice(k, 1);
    if (!this.list.length && mesh) {
      mesh.count = 0;
      mesh.visible = false;
      this.used = 0;
      this.free.length = 0;
      for (let i = CAP - 1; i >= 0; i--) this.free.push(i);
    }
  }

  /** Every frame: smoke from standing / falling chimney tops, instance upload, re-base far roots. */
  update(dt: number): void {
    const mesh = this.mesh;
    if (!mesh) return;
    const every = Math.max(0.1, COLLAPSE.chimney.smokeEvery);
    for (const ch of this.list) {
      if (ch.kind !== 'chimney') continue;
      const st = ch.st;
      const top = st.n - 1;
      const s = st.state[top];
      if (s === S_BROKEN || s === S_LANDED) continue;
      ch.smokeT -= dt;
      if (ch.smokeT > 0) continue;
      ch.smokeT = every * (0.8 + Math.random() * 0.4);
      // the top's mouth: segment centre + half height along its axis
      const o = top * 4;
      _q.set(st.pq[o], st.pq[o + 1], st.pq[o + 2], st.pq[o + 3]);
      _v.set(0, ch.hs * 0.5 + 1, 0).applyQuaternion(_q);
      _v.x += st.px[top];
      _v.y += st.py[top];
      _v.z += st.pz[top];
      try {
        this.ctx.fx.smoke(_v, 0.7 + Math.random() * 0.4);
      } catch {
        /* fx */
      }
    }
    // the root drifts with the floating origin: back to 0 past 4 km (instance matrices absorb it)
    const rp = this.root.position;
    if (Math.abs(rp.x) > 4000 || Math.abs(rp.z) > 4000) {
      const arr = mesh.instanceMatrix.array as Float32Array;
      for (let s = 0; s < this.used; s++) {
        if (arr[s * 16] === 0 && arr[s * 16 + 5] === 0) continue;
        arr[s * 16 + 12] += rp.x;
        arr[s * 16 + 13] += rp.y;
        arr[s * 16 + 14] += rp.z;
      }
      rp.set(0, 0, 0);
      this.dirty = true;
    }
    if (this.dirty) {
      this.dirty = false;
      mesh.count = this.used;
      mesh.instanceMatrix.needsUpdate = true;
    }
  }

  /** Nearest alive one to LOCAL p (agent commands). */
  nearest(p: THREE.Vector3): Chimney | null {
    let best: Chimney | null = null, bd = Infinity;
    for (const c of this.list) {
      const d = len2(c.st.rx[0] - p.x, c.st.rz[0] - p.z);
      if (d < bd) {
        bd = d;
        best = c;
      }
    }
    return best;
  }

  all(): readonly Chimney[] {
    return this.list;
  }
}

const _c2 = new THREE.Color();

function restMatrix(st: Structure, i: number): THREE.Matrix4 {
  const o = i * 4;
  _q.set(st.rq[o], st.rq[o + 1], st.rq[o + 2], st.rq[o + 3]);
  return _m.compose(_v.set(st.rx[i], st.ry[i], st.rz[i]), _q, _sc.set(1, 1, 1));
}

function buildSpec(kind: ChimneyKind, base: THREE.Vector3, H: number, n: number, r0: number, r1: number, cols: number[][], write: (i: number, m: THREE.Matrix4 | null) => void): StructureSpec {
  const C = COLLAPSE;
  const isCol = kind === 'column';
  const hs = H / n;
  const segments: SegmentDef[] = [];
  const links: LinkDef[] = [];
  for (let i = 0; i < n; i++) {
    const r = r0 + (r1 - r0) * ((i + 0.5) / n);
    // hollow: wall mass ≈ massPerM (chimney) × r² share
    const mpm = isCol ? C.column.massPerM * (r / C.column.radius) ** 2 : C.chimney.massPerM * (r / C.chimney.baseR) ** 2;
    segments.push({
      center: new THREE.Vector3(base.x, base.y + (i + 0.5) * hs, base.z),
      half: new THREE.Vector3(r, hs / 2, r),
      mass: Math.max(1, mpm * hs),
      hp: isCol ? C.column.hp : C.chimney.hp * (i === 0 ? 1 : 1.6),
      material: isCol ? 'concrete' : 'brick',
      write,
      colliders: cols[i],
    });
    links.push({ a: i - 1, b: i, strength: 1 });
  }
  return {
    name: isCol ? `column ${Math.round(H)} m` : 'chimney', kind: 'tower', segments, links,
    mode: isCol ? 'kinematic' : 'auto', debrisLook: isCol ? 'concrete' : 'brick',
    color: isCol ? 0xcfcac0 : 0xa65a3c,
  };
}

/** Unit hollow tube (outer r 1 → 0.97 at the top, inner 0.84, height 1 centred on 0) with rims. */
function tubeGeometry(seg: number): THREE.BufferGeometry {
  const outer = new THREE.CylinderGeometry(0.97, 1, 1, seg, 1, true);
  const inner = new THREE.CylinderGeometry(0.82, 0.85, 1, seg, 1, true);
  // flip the inner wall to face inwards
  const idx = inner.getIndex()!;
  for (let i = 0; i < idx.count; i += 3) {
    const a = idx.getX(i + 1);
    idx.setX(i + 1, idx.getX(i + 2));
    idx.setX(i + 2, a);
  }
  const nrm = inner.getAttribute('normal') as THREE.BufferAttribute;
  for (let i = 0; i < nrm.count; i++) nrm.setXYZ(i, -nrm.getX(i), -nrm.getY(i), -nrm.getZ(i));
  const top = new THREE.RingGeometry(0.82, 0.97, seg, 1);
  top.rotateX(-Math.PI / 2);
  top.translate(0, 0.5, 0);
  const bot = new THREE.RingGeometry(0.85, 1, seg, 1);
  bot.rotateX(Math.PI / 2);
  bot.translate(0, -0.5, 0);
  const parts = [outer, inner, top, bot].map((g) => {
    const ng = g.index ? g.toNonIndexed() : g;
    ng.deleteAttribute('uv');
    return ng;
  });
  const merged = mergeGeometries(parts, false)!;
  for (const g of [outer, inner, top, bot]) g.dispose();
  merged.computeBoundingSphere();
  return merged;
}

/** Brick (style 0: running bond + mortar + soot streaks) or board-formed concrete (style 1). Object space pattern. */
function brickMaterial(): THREE.MeshStandardMaterial {
  const mat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.9, metalness: 0 });
  mat.name = 'collapse-brick';
  mat.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute float aStyle;\nvarying vec3 vBp;\nvarying float vStyle;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvBp = position;\nvStyle = aStyle;');
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
varying vec3 vBp;
varying float vStyle;
float cHash(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }`,
      )
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
{
  float ang = atan(vBp.z, vBp.x) / 6.2831853 + 0.5;
  if (vStyle < 0.5) {
    float row = vBp.y * 30.0;
    float ri = floor(row);
    float col = ang * 72.0 + mod(ri, 2.0) * 0.5;
    float ci = floor(col);
    float mortar = step(fract(row), 0.1) + step(fract(col), 0.07);
    float h = cHash(vec2(ri, ci));
    diffuseColor.rgb *= (0.84 + 0.3 * h) * (1.0 - 0.42 * clamp(mortar, 0.0, 1.0));
    diffuseColor.rgb *= 1.0 - 0.18 * smoothstep(0.55, 1.0, cHash(vec2(floor(ang * 18.0), 3.0))) * (0.5 - vBp.y);
  } else {
    float board = floor(vBp.y * 10.0);
    diffuseColor.rgb *= 0.9 + 0.12 * cHash(vec2(board, floor(ang * 24.0))) - 0.08 * step(fract(vBp.y * 10.0), 0.05);
  }
}`,
      );
  };
  return mat;
}
