/**
 * W06 Slice B · cave roofs. The cave itself is a notch cut into the heightfield (gen/notch.ts: the slot is real ground
 * with real colliders); this puts the rock back ABOVE the ceiling: a plug whose top follows the uncut wall and whose
 * underside is a dark vaulted ceiling 13–22 m over the floor, so the slot reads as a cave mouth and you can drive in.
 * All plugs within `DRAW` m of the camera are ONE merged mesh (rebuilt when the set changes); each gets a fixed
 * trimesh collider within `COL` m of the focus. Sites are ABSOLUTE; the merged mesh is anchored at an ABSOLUTE point
 * (core shifts it on originShift, `rebuild` recomputes it).
 */
import type RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { CONFIG } from '../../config';
import { G, groups, RAPIER as R } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { biomeIndexOf } from '../biomes/registry';
import { newInfo, rawHeight, sampleTerrain } from '../gen/height';
import { CAVE_CELL, caveAtCell, caveCached, NOTCH, type CaveSite } from '../gen/notch';
import { rgb, strataColor, type RGB } from '../gen/relief';

const DRAW = 1800;
const COL = 700;
const NU = 9;
const NV = 7;
const STRATA: RGB[] = [rgb(0xb5532f), rgb(0xe8b98a), rgb(0x9c4423), rgb(0xb5532f), rgb(0x6e3424), rgb(0xc8693c), rgb(0xe8b98a), rgb(0x9c4423)];
const TMP: RGB = [0, 0, 0];

interface Plug {
  site: CaveSite;
  /** Positions relative to the mouth (ABSOLUTE frame, y absolute), index. */
  pos: Float32Array;
  col: Float32Array;
  idx: Uint32Array;
  body: RAPIER.RigidBody | null;
}

export class Caves {
  private plugs = new Map<string, Plug>();
  private mesh: THREE.Mesh | null = null;
  private key = '';
  private anchor = { x: 0, z: 0 };
  private frame = 0;
  private info = newInfo();
  private di = -2;
  private pending: [number, number][] = [];
  /** T5 hook (FR-0010): cells still to search. */
  get loading(): number {
    return this.pending.length;
  }
  private hidden = false;
  readonly stats = { near: 0, colliders: 0 };

  constructor(
    private ctx: GameContext,
    private rockMat: THREE.Material,
  ) {}

  /** Natural height (main thread) for the site search: the same function the workers' carve uses. */
  private raw = (x: number, z: number): number => rawHeight(x, z, this.info, CONFIG.game.seed);

  update(camAx: number, camAz: number, fAx: number, fAz: number): void {
    if (this.hidden) return;
    this.frame++;
    if (this.di === -2) this.di = biomeIndexOf('desert');
    if (this.di < 0) return;
    // the camera's biome must include the desert for caves to matter at all (cheap gate)
    if (this.frame % 20 === 1) {
      const seed = CONFIG.game.seed;
      const near: CaveSite[] = [];
      this.pending.length = 0;
      for (let j = Math.floor((camAz - DRAW) / CAVE_CELL); j <= Math.floor((camAz + DRAW) / CAVE_CELL); j++) {
        for (let i = Math.floor((camAx - DRAW) / CAVE_CELL); i <= Math.floor((camAx + DRAW) / CAVE_CELL); i++) {
          const c = caveCached(i, j, seed);
          if (c === undefined) this.pending.push([i, j]);
          else if (c && (c.ax - camAx) ** 2 + (c.az - camAz) ** 2 < DRAW * DRAW) near.push(c);
        }
      }
      const key = near.map((c) => c.id).sort().join(',');
      if (key !== this.key) this.rebuild(near, key);
    }
    // missing cells: ≤ 1 per frame (~1 ms each in a desert, µs elsewhere)
    if (this.pending.length) {
      const [i, j] = this.pending.pop()!;
      caveAtCell(i, j, CONFIG.game.seed, this.di, this.raw);
    }
    this.syncColliders(fAx, fAz);
  }

  private plugOf(c: CaveSite): Plug | null {
    let p = this.plugs.get(c.id);
    if (p) return p;
    // the uncut wall over the slot: sample with the notch off
    const px = -c.dz;
    const pz = c.dx;
    const hw = c.w * 0.5 + 0.5;
    const top = (u: number, v: number) => {
      NOTCH.off = true;
      const h = sampleTerrain(c.ax + c.dx * u + px * v, c.az + c.dz * u + pz * v, this.info);
      NOTCH.off = false;
      return h;
    };
    // the roof starts where the wall rises 3 m above the ceiling (in front of that the slot is open to the sky)
    let u0 = -1;
    for (let u = 0; u <= c.len; u += 3) {
      if (top(u, 0) >= c.ceilY + 3) {
        u0 = u;
        break;
      }
    }
    if (u0 < 0) return null;
    const u1 = c.len + 1;
    const ceil = (v: number) => c.ceilY + 3 * (1 - (v / hw) * (v / hw));
    // vertices: top grid, bottom grid (relative to the mouth; y absolute)
    const nG = NU * NV;
    const pos = new Float32Array(nG * 2 * 3);
    const col = new Float32Array(nG * 2 * 3);
    for (let a = 0; a < NU; a++) {
      const u = u0 + ((u1 - u0) * a) / (NU - 1);
      for (let b = 0; b < NV; b++) {
        const v = -hw + (2 * hw * b) / (NV - 1);
        const x = c.dx * u + px * v;
        const z = c.dz * u + pz * v;
        const yb = ceil(v);
        const yt = Math.max(yb + 1.5, top(u, v) + 0.15);
        const kt = (a * NV + b) * 3;
        const kb = (nG + a * NV + b) * 3;
        pos[kt] = x;
        pos[kt + 1] = yt;
        pos[kt + 2] = z;
        pos[kb] = x;
        pos[kb + 1] = yb;
        pos[kb + 2] = z;
        strataColor(yt, STRATA, TMP, 0, 38);
        col[kt] = (TMP[0] / 255) * 0.92;
        col[kt + 1] = (TMP[1] / 255) * 0.92;
        col[kt + 2] = (TMP[2] / 255) * 0.92;
        // the ceiling: dark stone, a little lighter at the mouth (daylight reaching in)
        const lit = 0.07 + 0.2 * (1 - a / (NU - 1)) * (1 - a / (NU - 1));
        col[kb] = (TMP[0] / 255) * lit + 0.02;
        col[kb + 1] = (TMP[1] / 255) * lit + 0.015;
        col[kb + 2] = (TMP[2] / 255) * lit + 0.015;
      }
    }
    const idx: number[] = [];
    const T = (a: number, b: number) => a * NV + b;
    const B = (a: number, b: number) => nG + a * NV + b;
    for (let a = 0; a < NU - 1; a++) {
      for (let b = 0; b < NV - 1; b++) {
        // top (facing up) and ceiling (facing down)
        idx.push(T(a, b), T(a, b + 1), T(a + 1, b), T(a + 1, b), T(a, b + 1), T(a + 1, b + 1));
        idx.push(B(a, b), B(a + 1, b), B(a, b + 1), B(a + 1, b), B(a + 1, b + 1), B(a, b + 1));
      }
    }
    // the mouth's lintel (front face, u = u0), the sides and the back (buried, close the volume for the collider)
    for (let b = 0; b < NV - 1; b++) {
      idx.push(B(0, b), B(0, b + 1), T(0, b), T(0, b), B(0, b + 1), T(0, b + 1));
      idx.push(T(NU - 1, b), T(NU - 1, b + 1), B(NU - 1, b), B(NU - 1, b), T(NU - 1, b + 1), B(NU - 1, b + 1));
    }
    for (let a = 0; a < NU - 1; a++) {
      idx.push(T(a, 0), T(a + 1, 0), B(a, 0), B(a, 0), T(a + 1, 0), B(a + 1, 0));
      idx.push(B(a, NV - 1), B(a + 1, NV - 1), T(a, NV - 1), T(a, NV - 1), B(a + 1, NV - 1), T(a + 1, NV - 1));
    }
    p = { site: c, pos, col, idx: new Uint32Array(idx), body: null };
    this.plugs.set(c.id, p);
    return p;
  }

  private rebuild(near: CaveSite[], key: string): void {
    this.key = key;
    // forget plugs no longer near (their colliders too)
    const keep = new Set(near.map((c) => c.id));
    for (const [id, p] of this.plugs) {
      if (keep.has(id)) continue;
      if (p.body) this.ctx.physics.removeBody(p.body);
      this.plugs.delete(id);
    }
    if (this.mesh) {
      this.mesh.removeFromParent();
      this.mesh.geometry.dispose();
      this.mesh = null;
    }
    const plugs: Plug[] = [];
    for (const c of near) {
      const p = this.plugOf(c);
      if (p) plugs.push(p);
    }
    this.stats.near = plugs.length;
    if (!plugs.length) return;
    const ax = plugs[0].site.ax;
    const az = plugs[0].site.az;
    this.anchor.x = ax;
    this.anchor.z = az;
    let nv = 0;
    let ni = 0;
    for (const p of plugs) {
      nv += p.pos.length / 3;
      ni += p.idx.length;
    }
    const pos = new Float32Array(nv * 3);
    const col = new Float32Array(nv * 3);
    const idx = new Uint32Array(ni);
    let ov = 0;
    let oi = 0;
    for (const p of plugs) {
      const dx = p.site.ax - ax;
      const dz = p.site.az - az;
      const n = p.pos.length / 3;
      for (let k = 0; k < n; k++) {
        pos[(ov + k) * 3] = p.pos[k * 3] + dx;
        pos[(ov + k) * 3 + 1] = p.pos[k * 3 + 1];
        pos[(ov + k) * 3 + 2] = p.pos[k * 3 + 2] + dz;
      }
      col.set(p.col, ov * 3);
      for (let k = 0; k < p.idx.length; k++) idx[oi + k] = p.idx[k] + ov;
      ov += n;
      oi += p.idx.length;
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('color', new THREE.BufferAttribute(col, 3));
    g.setIndex(new THREE.BufferAttribute(idx, 1));
    g.computeVertexNormals();
    const m = new THREE.Mesh(g, this.rockMat);
    m.name = 'terrain.caveRoofs';
    m.userData.owner = 'terrain.overlays';
    m.receiveShadow = true;
    m.castShadow = this.ctx.quality.level === 'high';
    const off = this.ctx.origin.offset;
    m.position.set(ax - off.x, 0, az - off.z);
    this.ctx.engine.scene.add(m);
    this.mesh = m;
  }

  private syncColliders(fx: number, fz: number): void {
    let n = 0;
    const off = this.ctx.origin.offset;
    for (const p of this.plugs.values()) {
      const c = p.site;
      const want = (c.ax - fx) ** 2 + (c.az - fz) ** 2 < COL * COL;
      if (want && !p.body) {
        const body = this.ctx.physics.world.createRigidBody(R.RigidBodyDesc.fixed().setTranslation(c.ax - off.x, 0, c.az - off.z));
        const col = this.ctx.physics.world.createCollider(R.ColliderDesc.trimesh(p.pos, p.idx).setCollisionGroups(groups(G.WORLD)).setFriction(0.85), body);
        this.ctx.physics.tag(col, { kind: 'ground', material: 'rock' });
        p.body = body;
      } else if (!want && p.body) {
        this.ctx.physics.removeBody(p.body);
        p.body = null;
      }
      if (p.body) n++;
    }
    this.stats.colliders = n;
  }

  /** Caves near an ABSOLUTE point (commands; computes missing cells now). */
  near(ax: number, az: number, r: number): CaveSite[] {
    const out: CaveSite[] = [];
    if (this.di === -2) this.di = biomeIndexOf('desert');
    if (this.di < 0) return out;
    for (let j = Math.floor((az - r) / CAVE_CELL); j <= Math.floor((az + r) / CAVE_CELL); j++) {
      for (let i = Math.floor((ax - r) / CAVE_CELL); i <= Math.floor((ax + r) / CAVE_CELL); i++) {
        const c = caveAtCell(i, j, CONFIG.game.seed, this.di, this.raw);
        if (c && (c.ax - ax) ** 2 + (c.az - az) ** 2 <= r * r) out.push(c);
      }
    }
    out.sort((p, q) => (p.ax - ax) ** 2 + (p.az - az) ** 2 - ((q.ax - ax) ** 2 + (q.az - az) ** 2));
    return out;
  }

  /** Biome force / seed change: drop everything (sites were reset by height.ts). */
  reset(): void {
    for (const p of this.plugs.values()) if (p.body) this.ctx.physics.removeBody(p.body);
    this.plugs.clear();
    if (this.mesh) {
      this.mesh.removeFromParent();
      this.mesh.geometry.dispose();
      this.mesh = null;
    }
    this.key = '';
    this.di = -2;
  }

  setHidden(on: boolean): void {
    this.hidden = on;
    if (on) this.reset();
  }

  dispose(): void {
    this.reset();
  }
}
