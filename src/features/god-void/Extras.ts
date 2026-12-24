import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { Handoff } from '../../game/registry';
import { VC } from './config';
import { CONFIG } from '../../config';
import type { Prim, VoidShape } from './Shapes';
import type { ScatterData } from '../../terrain/gen/scatterTypes';

/**
 * T2-N16-b · The Void, the second pass:
 *  - `ActorFall`: the walker and heroes (no rigid body: their own ground rays, hooked through VOID_HOOK) fall in, get
 *    the swallow moment (toast, rim cam, sound), and at the shaft's depth come out of the sky mouth (Sky return; else
 *    a reset). Bikes / machines / big trucks are rigid bodies: Fall.ts swallows them, their cams follow (hooks).
 *  - `ScatterHider`: terrain scatter (bushes, rocks, fences, houses, biome models the blast did not fell) inside a
 *    void is hidden (persistent terrain keys, sliced: 2 chunks per frame) and comes back when the void has healed.
 *  - `RimSlabs`: W06 `slab` modifiers cut into the lip as the rim opens: the ground slumps a few metres at the edge
 *    (a crumbled lip, dust, the crumble sound). Capped per session (terrain modifiers are a shared pool of 96).
 */

const CH = 128;
const ST_MAT = 16;

export interface ActorEvents {
  swallowed(v: VoidShape, at: THREE.Vector3): void;
  returned(v: VoidShape, at: THREE.Vector3): void;
}

const _h: Handoff = { position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: false };
const _at = new THREE.Vector3();

export class ActorFall {
  private inId = -1;
  private rim = 0;

  constructor(private readonly ctx: GameContext, private readonly on: ActorEvents) {}

  /** The walker / hero while it is inside a void: its rim height (absolute y), NaN = not falling. */
  get falling(): boolean {
    return this.inId >= 0;
  }

  tick(voids: readonly VoidShape[], ground: (x: number, z: number) => number): void {
    const ctx = this.ctx;
    const act = ctx.control?.active;
    const mode = act?.mode as string | undefined;
    if (!act || (mode !== 'foot' && mode !== 'hero') || ctx.game.mode === 'plane' || !voids.length) {
      this.inId = -1;
      return;
    }
    const f = act.focus;
    if (!f) return;
    const o = ctx.origin.offset;
    const ax = f.x + o.x, az = f.z + o.z;
    if (this.inId < 0) {
      for (const v of voids) {
        if (v.state !== 'open' || !v.near(ax, az, 0) || v.sdf(ax, az) > -0.3) continue;
        const g = ground(f.x, f.z);
        if (f.y > g + VC.lift || f.y < g - 6) continue;
        this.inId = v.id;
        this.rim = g;
        v.swallowed++;
        this.on.swallowed(v, _at.copy(f));
        break;
      }
      return;
    }
    let v: VoidShape | null = null;
    for (const s of voids) if (s.id === this.inId) v = s;
    const depth = this.rim - f.y;
    // walked / flew out (or the void healed shut over the head: the hooks give the ground back, nothing to do)
    if (!v || (depth < 2 && (v.sdf(ax, az) > 0.5 || f.y > this.rim + VC.lift))) {
      this.inId = -1;
      return;
    }
    if (depth < VC.depth + 5) return;
    this.inId = -1;
    if (!VC.skyReturn || !Number.isFinite(v.mouthY)) {
      ctx.game.requestReset({ keepScene: true }); // T4 hook (FR-0019)
      return;
    }
    act.handoff(_h);
    const a = Math.random() * Math.PI * 2;
    const rr = Math.sqrt(Math.random()) * Math.min(VC.mouthSpread, v.mouthR * 0.85);
    _h.position.set(v.mouthX - o.x + Math.cos(a) * rr, v.mouthY - 6, v.mouthZ - o.z + Math.sin(a) * rr);
    _h.velocity.set(_h.velocity.x * 0.4, Math.max(_h.velocity.y, -60), _h.velocity.z * 0.4);
    _h.grounded = false;
    _h.agl = Math.max(0, v.mouthY - 6 - ground(_h.position.x, _h.position.z));
    try {
      ctx.control.place(_h);
      ctx.cameraRig.snap();
    } catch {
      return;
    }
    v.mouthT = v.age;
    this.on.returned(v, _at.copy(_h.position));
  }

  reset(): void {
    this.inId = -1;
  }
}

/** Hides the terrain scatter inside open voids; gives it back when a void is gone. */
export class ScatterHider {
  private readonly keys = new Map<number, string[]>();
  private vi = 0;
  private ci = 0;
  /** Seconds to rest after a full pass over every void (a settled void costs nothing). */
  private rest = 0;

  constructor(private readonly ctx: GameContext) {}

  /** ≤ `chunks` scatter chunks per call, round-robin over the open voids. */
  tick(voids: readonly VoidShape[], dt: number, chunks = 2): void {
    const t = this.ctx.terrain;
    if (!t?.scatterChunk || !t.scatterHide || !voids.length) return;
    if (this.rest > 0) {
      this.rest -= dt;
      return;
    }
    for (let k = 0; k < chunks; k++) {
      if (this.vi >= voids.length) {
        this.vi = 0;
        this.ci = 0;
        this.rest = 0.4;
        return;
      }
      const v = voids[this.vi];
      if (v.state !== 'open' || v.maxCur() < 1 || !Number.isFinite(v.minX)) {
        this.vi++;
        this.ci = 0;
        continue;
      }
      const c0 = Math.floor(v.minX / CH), c1 = Math.floor(v.maxX / CH);
      const r0 = Math.floor(v.minZ / CH), r1 = Math.floor(v.maxZ / CH);
      const nx = c1 - c0 + 1, n = nx * (r1 - r0 + 1);
      if (this.ci >= n || n > 400) {
        this.vi++;
        this.ci = 0;
        continue;
      }
      const cx = c0 + (this.ci % nx), cz = r0 + Math.floor(this.ci / nx);
      this.ci++;
      this.chunk(v, cx, cz);
    }
  }

  private chunk(v: VoidShape, cx: number, cz: number): void {
    const t = this.ctx.terrain;
    let D: ScatterData | null = null;
    try {
      D = t.scatterChunk?.(cx, cz) ?? null;
    } catch {
      return;
    }
    if (!D) return;
    const M = D.mats;
    let list: string[] | undefined;
    for (let type = 0; type < D.counts.length; type++) {
      const cnt: number = D.counts[type];
      if (!cnt) continue;
      const off: number = D.offsets[type];
      for (let i = 0; i < cnt; i++) {
        const o = (off + i) * ST_MAT;
        if (M[o] === 0 && M[o + 5] === 0 && M[o + 10] === 0) continue; // gone already
        const x = cx * CH + M[o + 12], z = cz * CH + M[o + 14];
        if (x < v.minX || x > v.maxX || z < v.minZ || z > v.maxZ) continue;
        if (v.sdf(x, z) > -0.3) continue;
        let ok = false;
        try {
          ok = !!t.scatterHide?.(cx, cz, type, i);
        } catch {
          ok = false;
        }
        if (!ok) continue;
        if (!list) {
          list = this.keys.get(v.id);
          if (!list) this.keys.set(v.id, (list = []));
        }
        if (list.length < 20000) list.push(cx + ',' + cz + ',' + type + ',' + i);
      }
    }
  }

  /** The void is gone (healed / cleared): its scatter stands again (those chunks regenerate). */
  release(id: number): void {
    const list = this.keys.get(id);
    if (!list) return;
    this.keys.delete(id);
    if (!list.length) return;
    try {
      this.ctx.terrain?.scatterUnhide?.(list);
    } catch {
      /* terrain */
    }
  }

  hidden(): number {
    let n = 0;
    for (const l of this.keys.values()) n += l.length;
    return n;
  }
}

/** W06 slabs on the lip as prims finish opening. */
export class RimSlabs {
  count = 0;
  private lastT = -99;

  constructor(private readonly ctx: GameContext) {}

  /**
   * A prim reached its full radius: maybe one slab on its rim (a random side, facing the shaft). `time` = game s.
   * Returns the LOCAL lip point (into out) when a slab was cut.
   */
  opened(voids: readonly VoidShape[], v: VoidShape, p: Prim, time: number, out: THREE.Vector3): boolean {
    const t = this.ctx.terrain;
    if (!VC.slabs || !t?.addModifier || this.count >= VC.slabMax) return false;
    if (time - this.lastT < VC.slabEvery || Math.random() > VC.slabChance || p.r < 4) return false;
    // a point on this prim's rim: a disc anywhere, a capsule on one side of its axis
    let nx: number, nz: number;
    const dx = p.bx - p.ax, dz = p.bz - p.az;
    const l = Math.sqrt(dx * dx + dz * dz);
    const k = Math.random();
    if (l < 0.5) {
      const a = Math.random() * Math.PI * 2;
      nx = Math.cos(a);
      nz = Math.sin(a);
    } else {
      const s = Math.random() < 0.5 ? 1 : -1;
      nx = (-dz / l) * s;
      nz = (dx / l) * s;
    }
    const cx = p.ax + dx * k, cz = p.az + dz * k;
    const lx = cx + nx * p.r, lz = cz + nz * p.r;
    // only on the union's outer rim (not inside a neighbour), outside the flat city / airport (no terrain there)
    for (const w of voids) if (w.state === 'open' && w.near(lx + nx * 3, lz + nz * 3, 0) && w.sdf(lx + nx * 3, lz + nz * 3) < 0) return false;
    if (flatZone(lx, lz)) return false;
    const r = Math.min(VC.slabR * (0.7 + Math.random() * 0.6), p.r * 0.9);
    try {
      t.addModifier({ kind: 'slab', ax: lx, az: lz, r, depth: VC.slabDepth * (0.6 + Math.random() * 0.7), dirX: -nx, dirZ: -nz, len: r * 0.5, source: 'void' });
    } catch {
      return false;
    }
    this.count++;
    this.lastT = time;
    v.dirtyMesh = true; // the walls' top follows the slumped lip
    const o = this.ctx.origin.offset;
    out.set(lx - o.x, 0, lz - o.z);
    return true;
  }
}

function flatZone(ax: number, az: number): boolean {
  const w = CONFIG.world as { cityBounds?: Box; airportBounds?: Box };
  return (!!w.cityBounds && inBox(ax, az, w.cityBounds)) || (!!w.airportBounds && inBox(ax, az, w.airportBounds));
}

interface Box {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}
function inBox(x: number, z: number, b: Box): boolean {
  return x >= b.minX && x <= b.maxX && z >= b.minZ && z <= b.maxZ;
}
