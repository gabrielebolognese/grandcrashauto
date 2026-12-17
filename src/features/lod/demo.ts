import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { G, RAPIER, groups } from '../../core/Physics';
import { naturalHeightAbs } from '../../missiles/ground';
import { CONFIG } from '../../config';
import { LOD } from './config';
import { makeLodMaterial } from '../../core/Lod';
import { len2 } from '../../core/math';

/**
 * Z04 · `lod demo [km]`: the Lantern Spire, an original test landmark (a 720 m fluted stone needle with coral bands,
 * glowing aqua lantern rings and a crown) placed km ahead of the camera, registered with ctx.lod at all four levels:
 * full mesh (near), mid / far lathes (InstancedPool) and a baked 16-view impostor. Fly at it: card → far → mid → full.
 * A streamed static collider (ctx.colliders) so you can crash into it.
 */

const KIND = 'lod.lanternSpire';
const CREAM = new THREE.Color(0xf3dcb2), CORAL = new THREE.Color(0xff7a6b), AQUA = new THREE.Color(0x5cc8d6), BUTTER = new THREE.Color(0xffe39a);

interface Spire {
  id: number;
  near: THREE.Mesh;
  col: number;
  ax: number;
  az: number;
  ay: number;
}

/** Profile (radius, height share) of the needle; `detail` 0..2 picks how many bands survive. */
function profile(H: number, detail: number): THREE.Vector2[] {
  const R = H * 0.085;
  const pts: THREE.Vector2[] = [new THREE.Vector2(0.001, 0)];
  const bands = detail === 0 ? 9 : detail === 1 ? 5 : 2;
  pts.push(new THREE.Vector2(R * 1.25, 0));
  pts.push(new THREE.Vector2(R * 1.15, H * 0.04));
  for (let b = 0; b < bands; b++) {
    const t0 = 0.06 + (b / bands) * 0.78, t1 = 0.06 + ((b + 1) / bands) * 0.78;
    const r0 = R * (1 - t0 * 0.78), r1 = R * (1 - t1 * 0.78);
    pts.push(new THREE.Vector2(r0, H * t0));
    if (detail < 2) {
      // a lantern ring: flare out, flat, back in
      const tm = t1 - (t1 - t0) * 0.18;
      pts.push(new THREE.Vector2(r1 * 0.98, H * (tm - 0.01)));
      pts.push(new THREE.Vector2(r1 * 1.32, H * tm));
      pts.push(new THREE.Vector2(r1 * 1.32, H * (tm + 0.012)));
      pts.push(new THREE.Vector2(r1, H * (tm + 0.02)));
    }
    pts.push(new THREE.Vector2(r1, H * t1));
  }
  // crown: a bulb and a needle
  pts.push(new THREE.Vector2(R * 0.34, H * 0.86));
  pts.push(new THREE.Vector2(R * 0.55, H * 0.9));
  pts.push(new THREE.Vector2(R * 0.3, H * 0.94));
  pts.push(new THREE.Vector2(R * 0.04, H));
  pts.push(new THREE.Vector2(0.001, H));
  return pts;
}

function lathe(H: number, detail: number): THREE.BufferGeometry {
  const segs = detail === 0 ? 16 : detail === 1 ? 8 : 6;
  const base = new THREE.LatheGeometry(profile(H, detail), segs);
  const g = base.index ? base.toNonIndexed() : base;
  g.deleteAttribute('uv');
  const pos = g.getAttribute('position');
  const n = pos.count;
  const col = new Float32Array(n * 3);
  const c = new THREE.Color();
  const R = H * 0.085;
  for (let i = 0; i < n; i += 3) {
    // per triangle: flared rings glow aqua, every other band coral, the crown butter
    let ymax = -Infinity, rmax = 0;
    for (let k = 0; k < 3; k++) {
      const y = pos.getY(i + k);
      ymax = Math.max(ymax, y);
      rmax = Math.max(rmax, len2(pos.getX(i + k), pos.getZ(i + k)));
    }
    const t = ymax / H;
    const expected = R * (1 - Math.max(0, t - 0.0) * 0.78);
    if (t > 0.85) c.copy(BUTTER);
    else if (rmax > expected * 1.12 && t > 0.06) c.copy(AQUA);
    else if (Math.floor(t * 18) % 2 === 1) c.copy(CORAL);
    else c.copy(CREAM);
    for (let k = 0; k < 3; k++) c.toArray(col, (i + k) * 3);
  }
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  g.name = `lod.spire.${detail}`;
  return g;
}

export class SpireDemo {
  private geos: THREE.BufferGeometry[] = [];
  private template: THREE.Mesh | null = null;
  private nearMat: THREE.MeshStandardMaterial | null = null;
  private spires: Spire[] = [];
  private H = 720;

  constructor(private ctx: GameContext) {}

  get count(): number {
    return this.spires.length;
  }

  private ensure(): boolean {
    const lod = this.ctx.lod;
    if (!lod) return false;
    if (this.geos.length) return true;
    this.H = Math.max(100, LOD.demo.height);
    this.geos = [lathe(this.H, 0), lathe(this.H, 1), lathe(this.H, 2)];
    this.nearMat = makeLodMaterial('z04.lod.near', { value: new THREE.Vector3(1, 1, 1) });
    this.template = new THREE.Mesh(this.geos[0], this.nearMat);
    void lod.bakeImpostor(KIND, this.template);
    return true;
  }

  /** A spire `km` ahead of the camera (or at an ABSOLUTE x/z). Returns a description. */
  place(km?: number, at?: { x: number; z: number }): string {
    if (!this.ensure()) return 'error: lod feature off';
    const lod = this.ctx.lod!;
    const cam = this.ctx.engine.camera;
    const o = this.ctx.origin.offset;
    let ax: number, az: number;
    if (at) {
      ax = at.x;
      az = at.z;
    } else {
      const d = Math.max(0.3, km ?? LOD.demo.km) * 1000;
      const f = cam.getWorldDirection(new THREE.Vector3());
      const fl = len2(f.x, f.z) || 1;
      ax = cam.position.x + o.x + (f.x / fl) * d;
      az = cam.position.z + o.z + (f.z / fl) * d;
    }
    let ay = 0;
    try {
      ay = naturalHeightAbs(ax, az);
    } catch {
      ay = 0;
    }
    if (!Number.isFinite(ay)) ay = 0;
    ay = Math.max(ay, CONFIG.world.waterLevel) - 4;
    if (this.spires.length >= 4) this.removeOne(this.spires[0]);
    const near = new THREE.Mesh(this.geos[0], this.nearMat!);
    near.position.set(ax - o.x, ay, az - o.z);
    near.frustumCulled = false; // far squash: the full mesh may stand past the far plane
    near.userData.owner = 'lod';
    near.castShadow = true;
    this.ctx.engine.scene.add(near);
    const H = this.H;
    const id = lod.add({ owner: 'lod.demo', ax, ay, az, radius: H * 0.52, centerY: H * 0.5, near, mid: this.geos[1], far: this.geos[2], impostor: KIND });
    const r = H * 0.085 * 1.2;
    const col = this.ctx.colliders.addStatic('lod', { minX: ax - r, maxX: ax + r, minY: ay, maxY: ay + H, minZ: az - r, maxZ: az + r }, () => {
      const oo = this.ctx.origin.offset;
      const c = this.ctx.physics.world.createCollider(
        RAPIER.ColliderDesc.cylinder(H * 0.42, H * 0.085)
          .setTranslation(ax - oo.x, ay + H * 0.42, az - oo.z)
          .setCollisionGroups(groups(G.WORLD)),
      );
      this.ctx.physics.tag(c, { kind: 'building', material: 'concrete' });
      return [c];
    });
    this.spires.push({ id, near, col, ax, az, ay });
    const dist = len2(ax - cam.position.x - o.x, az - cam.position.z - o.z);
    return `Lantern Spire #${this.spires.length} at x ${Math.round(ax)} z ${Math.round(az)} (absolute), ${(dist / 1000).toFixed(1)} km away, ${H} m tall`;
  }

  /** Nearest spire (ABSOLUTE) for `target spire` / teleports. */
  nearest(ax: number, az: number): { x: number; z: number; y: number } | null {
    let best: Spire | null = null, bd = Infinity;
    for (const s of this.spires) {
      const d = (s.ax - ax) ** 2 + (s.az - az) ** 2;
      if (d < bd) {
        bd = d;
        best = s;
      }
    }
    return best ? { x: best.ax, z: best.az, y: best.ay + this.H * 0.6 } : null;
  }

  levels(): string[] {
    const lod = this.ctx.lod;
    return this.spires.map((s) => String(lod?.levelOf(s.id) ?? -1));
  }

  private removeOne(s: Spire): void {
    this.ctx.lod?.remove(s.id);
    this.ctx.colliders.remove(s.col);
    s.near.removeFromParent();
    const i = this.spires.indexOf(s);
    if (i >= 0) this.spires.splice(i, 1);
  }

  clear(): number {
    const n = this.spires.length;
    while (this.spires.length) this.removeOne(this.spires[0]);
    return n;
  }

  dispose(): void {
    this.clear();
    for (const g of this.geos) g.dispose();
    this.geos.length = 0;
    this.template = null;
    this.nearMat?.dispose();
    this.nearMat = null;
  }
}
