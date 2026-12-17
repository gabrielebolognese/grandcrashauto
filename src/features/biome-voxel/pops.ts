import type { GameContext } from '../../game/contracts';
import type { ScatterBreak } from '../../terrain/Scatter';
import type { CubeSystem } from './cubes';
import type { VoxelSound } from './sound';

/**
 * B22 · block things POP into real cubes: the live module takes over the breaks of the Voxel lands' block trees,
 * stone blocks and houses (`terrain.scatterIntercept`): the thing vanishes and its own cubes (trunk, crown, stone,
 * wall and roof colours, 1–4 m) burst off along the blow, tumble and settle like every other cube (they persist and
 * stack). Breaks are queued (they arrive inside D01's apply) and spawned in update, ≤ 6 things a frame; a storm of
 * pops beyond 24 queued falls back to the default voxel chips.
 */

const MODELS: Record<string, { kind: 'tree' | 'stone' | 'house'; colors: number[] }> = {
  'voxel.tree': { kind: 'tree', colors: [0x4fb85a, 0x8ad06a, 0x4fb85a] },
  'voxel.tallTree': { kind: 'tree', colors: [0x4fb85a, 0x8ad06a, 0x8ad06a] },
  'voxel.stone': { kind: 'stone', colors: [0x9aa0aa, 0x7a808a] },
  'voxel.house': { kind: 'house', colors: [0xfff4e0, 0xfff4e0, 0xff7a6b, 0x8fd0ec] },
  'voxel.tower': { kind: 'house', colors: [0xb8a6e8, 0xb8a6e8, 0xffe39a] },
  'voxel.well': { kind: 'stone', colors: [0x9aa0aa, 0x4ac0e8] },
};
const TRUNK = 0xa0703a;

interface Pop {
  key: string;
  x: number;
  y: number;
  z: number;
  h: number;
  scale: number;
  px: number;
  pz: number;
  energy: number;
}

export class BlockPops {
  private hooked = 0;
  private readonly pending: Pop[] = [];
  stats = { popped: 0 };

  constructor(private ctx: GameContext, private cubes: CubeSystem, private sound: VoxelSound) {}

  /** Install the interceptors (retried until the terrain takes them). */
  hook(): void {
    const T = this.ctx.terrain;
    if (this.hooked >= Object.keys(MODELS).length || !T?.scatterIntercept) return;
    let n = 0;
    for (const k of Object.keys(MODELS)) if (T.scatterIntercept(k, (b) => this.onBreak(b))) n++;
    this.hooked = n;
  }

  private onBreak(b: ScatterBreak): boolean {
    if (this.pending.length >= 24) return false;
    this.pending.push({ key: b.key, x: b.x, y: b.y, z: b.z, h: b.height * b.scale * (b.sy || 1), scale: b.scale, px: b.pushX, pz: b.pushZ, energy: b.energy });
    return true;
  }

  update(): void {
    let k = 0;
    while (this.pending.length && k++ < 6) this.pop(this.pending.shift()!);
  }

  private pop(p: Pop): void {
    const m = MODELS[p.key];
    if (!m) return;
    const o = this.ctx.origin.offset;
    const ax = p.x + o.x;
    const az = p.z + o.z;
    const push = Math.min(16, 4 + p.energy * 0.12);
    const n = m.kind === 'tree' ? Math.round(Math.min(16, 5 + p.h * 0.7)) : m.kind === 'house' ? Math.round(Math.min(18, 8 + p.h)) : Math.round(Math.min(8, 3 + p.h));
    for (let i = 0; i < n; i++) {
      const t = (i + 0.5) / n;
      let s: number;
      let col: number;
      let y: number;
      if (m.kind === 'tree') {
        // the trunk bottom third (1 m wood cubes), the crown above (2–4 m leaf cubes)
        const trunk = t < 0.3;
        s = trunk ? 1 : p.h > 12 && Math.random() < 0.35 ? 4 : 2;
        col = trunk ? TRUNK : m.colors[(Math.random() * m.colors.length) | 0];
        y = p.y + (trunk ? t * p.h * 1.6 : p.h * (0.55 + 0.45 * Math.random()));
      } else {
        s = m.kind === 'house' ? (Math.random() < 0.4 ? 2 : 1) * (p.scale > 1.1 ? 2 : 1) : Math.random() < 0.3 ? 2 : 1;
        col = m.colors[(Math.random() * m.colors.length) | 0];
        y = p.y + t * p.h;
      }
      const ang = Math.random() * Math.PI * 2;
      const spread = 2 + Math.random() * 4;
      const vx = p.px * push + Math.sin(ang) * spread;
      const vz = p.pz * push + Math.cos(ang) * spread;
      const vy = 3 + Math.random() * 6 + push * 0.3;
      if (this.cubes.spawn(ax + (Math.random() - 0.5) * 2 * p.scale, y, az + (Math.random() - 0.5) * 2 * p.scale, vx, vy, vz, s, col, false) < 0) break;
    }
    this.stats.popped++;
    const cam = this.ctx.engine.camera.position;
    const dx = p.x - cam.x;
    const dz = p.z - cam.z;
    this.sound.land(Math.sqrt(dx * dx + dz * dz), 2, 14);
  }

  clear(): void {
    this.pending.length = 0;
  }
}
