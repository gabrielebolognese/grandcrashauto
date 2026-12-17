import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { G, RAPIER as R, groups } from '../../core/Physics';
import { libMaterial } from '../../core/materials';
import type { Sheet } from './Sheet';

/**
 * T6-N05-b · the spawned pond's basin. The pond's ice floats `pondDepth` m above the highest ground under it (no
 * terrain carving), so it needs a body of water: a dark water disc just under the ice (single-sided: invisible from
 * the under-ice camera, black through every hole from above, deepest in the middle), an inward basin wall down into
 * the ground (the under-ice view sees a dark bowl), and a snow berm all round: its inner slope swallows the tiles'
 * stair-step edge, its crest sits above the ice, its outer slope runs down to the terrain (a trimesh collider: drive
 * up onto the pond from anywhere, a kicker off the crest on the way out). Children of the sheet group (anchor frame).
 */

const SEG = 64;

export class PondBasin {
  private water: THREE.Mesh | null = null;
  private berm: THREE.Mesh | null = null;
  private col = NaN;

  constructor(private ctx: GameContext, private sheet: Sheet) {}

  build(): void {
    const s = this.sheet;
    const pond = s.pond;
    if (!pond) return;
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const c = s.seedAbs;
    // anchor frame: x / z relative to (ax0, az0), y relative to the ice top
    const ox = c.x - s.ax0;
    const oz = c.z - s.az0;
    const R0 = pond.radius;
    const yWater = s.level - s.top - 0.05;
    const yFloor = pond.ground - s.top - 1.2;
    const rIn = R0 - 4;
    const rCrest = R0 + 12;
    // ── the water + the basin wall (vertex colours, glossy)
    {
      const pos: number[] = [];
      const col: number[] = [];
      const deep = [0.012, 0.035, 0.055];
      const edge = [0.05, 0.13, 0.17];
      const wallTop = [0.04, 0.1, 0.13];
      const wallBot = [0.01, 0.02, 0.03];
      const Rw = rCrest - 1;
      for (let i = 0; i < SEG; i++) {
        const a0 = (i / SEG) * Math.PI * 2;
        const a1 = ((i + 1) / SEG) * Math.PI * 2;
        const x0 = ox + Math.cos(a0) * Rw, z0 = oz + Math.sin(a0) * Rw;
        const x1 = ox + Math.cos(a1) * Rw, z1 = oz + Math.sin(a1) * Rw;
        // top face (counter-clockwise seen from above: centre, p1, p0)
        pos.push(ox, yWater, oz, x1, yWater, z1, x0, yWater, z0);
        col.push(...deep, ...edge, ...edge);
        // the wall, facing inward
        pos.push(x0, yWater, z0, x1, yFloor, z1, x1, yWater, z1);
        col.push(...wallTop, ...wallBot, ...wallTop);
        pos.push(x0, yWater, z0, x0, yFloor, z0, x1, yFloor, z1);
        col.push(...wallTop, ...wallBot, ...wallBot);
      }
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
      g.computeVertexNormals();
      g.computeBoundingSphere();
      const m = new THREE.Mesh(g, libMaterial('vc.glossy', ctx));
      m.name = 'thinice.pond.water';
      m.userData.owner = 'thinice';
      m.receiveShadow = true;
      s.group.add(m);
      this.water = m;
    }
    // ── the snow berm: inner lip (under the ice) → crest → down to the terrain
    {
      const rings = 4;
      const verts = new Float32Array(SEG * rings * 3);
      const local = new Float32Array(SEG * rings * 3);
      const col = new Float32Array(SEG * rings * 3);
      for (let i = 0; i < SEG; i++) {
        const a = (i / SEG) * Math.PI * 2;
        const ca = Math.cos(a), sa = Math.sin(a);
        const n = Math.sin(a * 5 + 1.3) * 0.25 + Math.sin(a * 11) * 0.15;
        const crest = 0.55 + n;
        const outerR = rCrest + 3 + Math.max(10, (s.top + crest - pond.ground) * 3.2);
        let gh = pond.ground;
        try {
          if (ctx.terrain) gh = ctx.terrain.heightAt(c.x + ca * outerR - o.x, c.z + sa * outerR - o.z);
        } catch {
          /* keep the pond's low point */
        }
        const rr = [rIn, rCrest - 2, rCrest + 3, outerR];
        const yy = [-0.3, crest, crest - 0.1, Math.min(crest - 0.4, gh - s.top - 0.35)];
        for (let k = 0; k < rings; k++) {
          const v = (i * rings + k) * 3;
          verts[v] = ox + ca * rr[k];
          verts[v + 1] = yy[k];
          verts[v + 2] = oz + sa * rr[k];
          local[v] = s.ax0 + verts[v] - o.x;
          local[v + 1] = s.top + yy[k];
          local[v + 2] = s.az0 + verts[v + 2] - o.z;
          const w = k === 3 ? 0.9 : 0.97 + n * 0.06;
          col[v] = w * 0.95;
          col[v + 1] = w * 0.98;
          col[v + 2] = w;
        }
      }
      const idx: number[] = [];
      for (let i = 0; i < SEG; i++) {
        const j = (i + 1) % SEG;
        for (let k = 0; k < rings - 1; k++) {
          const a = i * rings + k, b = j * rings + k, c2 = j * rings + k + 1, d = i * rings + k + 1;
          idx.push(a, b, c2, a, c2, d);
        }
      }
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(verts, 3));
      g.setAttribute('color', new THREE.BufferAttribute(col, 3));
      g.setIndex(idx);
      g.computeVertexNormals();
      // face up: flip if the winding came out downward
      const ny = (g.attributes.normal as THREE.BufferAttribute).getY(rings + 1);
      if (ny < 0) {
        for (let t = 0; t < idx.length; t += 3) {
          const tmp = idx[t + 1];
          idx[t + 1] = idx[t + 2];
          idx[t + 2] = tmp;
        }
        g.setIndex(idx);
        g.computeVertexNormals();
      }
      g.computeBoundingSphere();
      const m = new THREE.Mesh(g, libMaterial('vc.flat', ctx));
      m.name = 'thinice.pond.berm';
      m.userData.owner = 'thinice';
      m.receiveShadow = true;
      s.group.add(m);
      this.berm = m;
      const tri = R.ColliderDesc.trimesh(local, new Uint32Array(idx), R.TriMeshFlags.FIX_INTERNAL_EDGES)
        .setFriction(0.7)
        .setCollisionGroups(groups(G.WORLD));
      const cl = ctx.physics.world.createCollider(tri);
      ctx.physics.tag(cl, { kind: 'ground', material: 'snow' });
      this.col = cl.handle;
    }
  }

  dispose(): void {
    if (!Number.isNaN(this.col)) {
      const w = this.ctx.physics.world;
      const c = w.getCollider(this.col);
      if (c) w.removeCollider(c, false);
      this.col = NaN;
    }
    for (const m of [this.water, this.berm]) {
      if (!m) continue;
      m.removeFromParent();
      m.geometry.dispose();
    }
    this.water = this.berm = null;
  }
}
