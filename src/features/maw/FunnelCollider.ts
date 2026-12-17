import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, groups, RAPIER } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { MC } from './config';
import { newShape, surfaceY, type MawShape } from './shape';

/**
 * T4-N02 · the funnel's real collider: ONE static trimesh (48 × 20 by default: ~2k triangles) of the funnel surface
 * from the throat to just past the rim, streamed through `ctx.colliders.addStatic('maw', aabb, build)` (it exists only
 * near the player). Groups: member WORLD (wheel rays, cameras, debris, people and cars land on it), filter everything
 * BUT WORLD, so ship hulls (WORLD members) never touch it: they float in the funnel's water instead (MAW_WATER hook).
 * Tag { kind 'water', material 'water' } (a plane that hits it is a water crash). Friction low: it is water.
 * Rebuilt (remove + add) when the shape moved enough (spin-up / spin-down steps, a drain dip).
 */
export class FunnelCollider {
  private entry = 0;
  /** ABSOLUTE snapshot the build callback converts to LOCAL when the streamer calls it */
  private readonly snap: MawShape = newShape();
  private snapOX = 0;
  private snapOZ = 0;
  builtD = -1;
  builtB = 0;
  builds = 0;

  constructor(private ctx: GameContext) {}

  get live(): boolean {
    return this.entry > 0;
  }

  /** Register (or re-register) the collider for this shape (LOCAL now). */
  set(s: MawShape): void {
    this.clear();
    const o = this.ctx.origin.offset;
    Object.assign(this.snap, s);
    this.snapOX = o.x;
    this.snapOZ = o.z;
    this.builtD = s.D;
    this.builtB = s.bD;
    const R = s.R * 1.06;
    const ax = s.cx + o.x;
    const az = s.cz + o.z;
    const top = s.still + s.lip + 5;
    const bot = s.still - s.bD - s.D - 5;
    try {
      this.entry = this.ctx.colliders.addStatic('maw', { minX: ax - R, minY: bot, minZ: az - R, maxX: ax + R, maxY: top, maxZ: az + R }, () => this.build());
    } catch (err) {
      console.warn('[maw] collider register failed', err);
      this.entry = 0;
    }
  }

  clear(): void {
    if (this.entry > 0) {
      try {
        this.ctx.colliders.remove(this.entry);
      } catch {
        /* gone */
      }
    }
    this.entry = 0;
    this.builtD = -1;
  }

  private build(): RAPIER_T.Collider[] {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    // the snapshot was LOCAL at snapOX/Z: move it to today's LOCAL frame
    const s = newShape();
    Object.assign(s, this.snap);
    const dx = this.snapOX - o.x;
    const dz = this.snapOZ - o.z;
    s.cx += dx;
    s.cz += dz;
    s.bx += dx;
    s.bz += dz;
    const [segs, rings] = MC.colliderSegs;
    const R1 = s.R * 1.05;
    const verts = new Float32Array(segs * rings * 3);
    let k = 0;
    for (let j = 0; j < rings; j++) {
      const u = j / (rings - 1);
      const r = s.r0 * 0.7 + (R1 - s.r0 * 0.7) * Math.pow(u, 1.7);
      for (let i = 0; i < segs; i++) {
        const a = (i / segs) * Math.PI * 2;
        const x = s.cx + Math.cos(a) * r;
        const z = s.cz + Math.sin(a) * r;
        verts[k++] = x;
        verts[k++] = r < s.r0 ? surfaceY(s, s.cx + Math.cos(a) * s.r0, s.cz + Math.sin(a) * s.r0) - (s.r0 - r) * 3 : surfaceY(s, x, z);
        verts[k++] = z;
      }
    }
    const idx = new Uint32Array(segs * (rings - 1) * 6);
    k = 0;
    for (let j = 0; j < rings - 1; j++) {
      for (let i = 0; i < segs; i++) {
        const i2 = (i + 1) % segs;
        const a = j * segs + i, b = j * segs + i2, c = (j + 1) * segs + i, d = (j + 1) * segs + i2;
        idx[k++] = a;
        idx[k++] = c;
        idx[k++] = b;
        idx[k++] = b;
        idx[k++] = c;
        idx[k++] = d;
      }
    }
    try {
      const desc = RAPIER.ColliderDesc.trimesh(verts, idx)
        .setFriction(0.12)
        .setRestitution(0.02)
        .setCollisionGroups(groups(G.WORLD, G.ALL & ~G.WORLD));
      const col = ctx.physics.world.createCollider(desc);
      ctx.physics.tag(col, { kind: 'water', material: 'water', data: { maw: true } });
      this.builds++;
      return [col];
    } catch (err) {
      console.warn('[maw] trimesh build failed', err);
      return [];
    }
  }
}
