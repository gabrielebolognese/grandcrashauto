import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { StructureInstance } from '../structures/Streamer';
import type { StructureSite } from '../structures/types';
import { ST, type NearSkeleton } from './skeleton';
import type { Skeletons } from './skeletons';

/**
 * B17-b · The Skull Arena hosts a real S06 demolition derby: inside every Titanbeast skull (the hollow one, open at
 * the back) the arenas feature builds one of its derby bowls (dirt ring, tyre wall, bleachers of fans, ten battered
 * fleet cars ramming each other nonstop, wrecks towed, fresh cars rolling in through the gate) on a synthetic S01 site:
 * the bowl sits on the skull's floor, its gate facing the open back of the skull. ArenaSystem then runs it like any
 * other arena (`arenas` lists it as "Skull Arena", D01 hits break the bleachers, `arenas reset` restores it).
 * Without S06 (or a skull too small for the bowl) the old fallback stays: six rusted D01 hulks.
 */

type ArenaBuilder = { build?(site: StructureSite): Generator<void, StructureInstance | null, void> };

interface SkullBowl {
  sk: NearSkeleton;
  site: StructureSite;
  job: Generator<void, StructureInstance | null, void> | null;
  inst: StructureInstance | null;
}

const _a = new THREE.Vector3();
const _x = new THREE.Vector3();

/** The bowl needs ≈ 175 m across under the cranium: skulls scaled below this keep the hulks. */
const MIN_SKULL = 330;

export class SkullDerby {
  private readonly bowls = new Map<string, SkullBowl>();
  private scanT = 0;
  readonly stats = { bowls: 0, built: 0 };

  constructor(
    private ctx: GameContext,
    private skel: Skeletons,
  ) {}

  private arenas(): ArenaBuilder | null {
    const a = this.ctx.features.arenas as unknown as ArenaBuilder | undefined;
    return a && typeof a.build === 'function' ? a : null;
  }

  /** Skeletons' hulk fallback asks: does a derby own this skull? */
  owns(sk: NearSkeleton): boolean {
    if (!this.arenas()) return false;
    const b = sk.bones[sk.L.skull];
    return !!b && (b.def.dims?.[0] ?? 450) * sk.site.scale >= MIN_SKULL;
  }

  /** The live bowl's centre (ABSOLUTE x / z, floor y) of the nearest skull derby, else null. */
  nearest(): { x: number; y: number; z: number; name: string; heading: number } | null {
    const cam = this.ctx.engine.camera.position;
    const o = this.ctx.origin.offset;
    let best: SkullBowl | null = null;
    let bd = Infinity;
    for (const b of this.bowls.values()) {
      const d = (b.site.ax - o.x - cam.x) ** 2 + (b.site.az - o.z - cam.z) ** 2;
      if (d < bd) {
        bd = d;
        best = b;
      }
    }
    if (!best) return null;
    const s = best.site;
    // the gate is on the arena's +Z (yaw convention: forward = (sin yaw, cos yaw)); look in from outside it
    const heading = ((((Math.atan2(-Math.sin(s.yaw), Math.cos(s.yaw)) * 180) / Math.PI) % 360) + 360) % 360;
    return { x: s.ax, y: s.ay, z: s.az, name: s.name, heading };
  }

  update(realDt: number): void {
    // finish a pending build (sliced through ctx.tasks)
    if ((this.scanT -= realDt) > 0) return;
    this.scanT = 0.75;
    const builder = this.arenas();
    // gone skeletons / broken-off builds
    for (const [key, b] of this.bowls) {
      const sk = this.skel.near.get(b.sk.site.key);
      if (sk !== b.sk || !sk.ready) this.drop(key, b);
    }
    if (!builder) return;
    const cam = this.ctx.engine.camera.position;
    for (const sk of this.skel.near.values()) {
      if (!sk.ready || sk.site.species !== 1 || sk.L.skull < 0 || this.bowls.has(sk.site.key)) continue;
      const b = sk.bones[sk.L.skull];
      if (!b || b.state === ST.gone || !this.owns(sk)) continue;
      sk.toLocal(b.c0, _a);
      if ((cam.x - _a.x) ** 2 + (cam.z - _a.z) ** 2 > 1800 * 1800) continue;
      this.start(sk, builder);
      break;
    }
    this.stats.bowls = this.bowls.size;
  }

  private start(sk: NearSkeleton, builder: ArenaBuilder): void {
    const b = sk.bones[sk.L.skull];
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const L = (b.def.dims?.[0] ?? 450) * sk.site.scale;
    // the skull's snout axis (rel), horizontal; the bowl's gate (+Z) faces the open back (−snout)
    _x.set(1, 0, 0).transformDirection(b.rest);
    _x.y = 0;
    if (_x.lengthSq() < 1e-6) _x.set(1, 0, 0);
    _x.normalize();
    sk.toLocal(b.c0, _a);
    const cx = _a.x - _x.x * L * 0.06;
    const cz = _a.z - _x.z * L * 0.06;
    // floor: the highest ground under the ring (the dirt sits on top; dunes never poke through)
    let fy = -Infinity;
    for (let k = 0; k < 9; k++) {
      const r = k === 0 ? 0 : 62;
      const a = (k / 8) * Math.PI * 2;
      try {
        fy = Math.max(fy, ctx.world.groundHeightAt(cx + Math.cos(a) * r, cz + Math.sin(a) * r));
      } catch {
        /* skip */
      }
    }
    if (!Number.isFinite(fy)) fy = _a.y - 40 * sk.site.scale;
    const yaw = Math.atan2(-_x.x, -_x.z);
    const site: StructureSite = {
      key: `bones-derby-${sk.site.key}`,
      type: 'arena.derby',
      ax: cx + o.x,
      ay: fy + 0.1,
      az: cz + o.z,
      yaw,
      seed: (sk.site.num * 2654435761) >>> 0 || 7,
      ring: 3,
      biome: 'bones',
      name: 'Skull Arena',
      i: -1,
      j: -1,
    };
    let job: Generator<void, StructureInstance | null, void>;
    try {
      job = builder.build!(site);
    } catch (err) {
      console.warn('[bones] skull derby build failed', err);
      return;
    }
    const bowl: SkullBowl = { sk, site, job, inst: null };
    this.bowls.set(sk.site.key, bowl);
    const owner = `bones.derby.${sk.site.key}`;
    ctx.tasks.enqueue(owner, () => {
      if (bowl.job !== job) return true;
      try {
        const r = job.next();
        if (!r.done) return false;
        bowl.inst = r.value;
        bowl.job = null;
        this.stats.built++;
      } catch (err) {
        console.warn('[bones] skull derby build failed', err);
        bowl.job = null;
      }
      return true;
    });
  }

  private drop(key: string, b: SkullBowl): void {
    this.bowls.delete(key);
    this.ctx.tasks.cancel(`bones.derby.${key}`);
    if (b.job) {
      try {
        b.job.return(null); // the arena system's finally{} disposes the half-built arena
      } catch {
        /* gone */
      }
      b.job = null;
    }
    if (b.inst) {
      try {
        b.inst.dispose();
      } catch {
        /* gone */
      }
      b.inst = null;
    }
  }

  dispose(): void {
    for (const [key, b] of [...this.bowls]) this.drop(key, b);
  }
}
