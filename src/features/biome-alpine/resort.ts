import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import type { GameContext } from '../../game/contracts';
import type { SegmentDef, StructureHandle } from '../collapse/types';
import { alpineGround, type ResortSite } from '../../terrain/gen/alpineSites';
import type { Batch } from '../biome-violet/structures/kit';
import { CableRt, planCable } from './cablecar';
import { Plan } from './plan';
import { planJump } from './skijump';
import { planVillage, type StructPlan } from './village';

/**
 * B04 · one ski resort in the scene: the village, the car ski jump and the cable car in ONE BatchedMesh (1 draw call +
 * the ropes), a fixed body with every building / deck collider, D03 structures (chalets, hotels, the jump, the pylons,
 * the stations) and the cable-car runtime. Built in slices (`build()` generator, run by the module's tasks job; a
 * teleport flushes it). Everything is planned relative to the resort centre (the batch's anchor); an origin shift
 * between slices is corrected at `finish` (LOCAL plan data − delta).
 */
export class ResortRt {
  batch: Batch | null = null;
  body: RAPIER_T.RigidBody | null = null;
  handles: StructureHandle[] = [];
  cable: CableRt | null = null;
  built = false;
  failed = false;
  /** A structure fell / the cable snapped (a full restore rebuilds the resort). */
  damaged = false;
  dist = 0;
  private plan: Plan | null = null;
  private structs: StructPlan[] = [];
  private cabinIds: number[] = [];
  private startOff = new THREE.Vector2();
  readonly job: Generator<void, void, void>;
  stats = { tris: 0, instances: 0, colliders: 0, structures: 0, chalets: 0 };

  constructor(
    private ctx: GameContext,
    readonly site: ResortSite,
    private low: boolean,
    private hooks: { onMoment(kind: string, abs: { x: number; z: number }, scale: number): void },
  ) {
    this.job = this.build();
  }

  /** Anchor-relative natural ground at anchor-relative x/z (the pure sampler: no cold road-corridor fetches when the
   *  resort builds kilometres away; buildings on roads are skipped instead). */
  private readonly ground = (rx: number, rz: number): number => {
    const g = alpineGround(this.site.x + rx, this.site.z + rz);
    return (Number.isFinite(g) ? g : this.site.y) - this.site.y;
  };

  /** Skip a building here: on a highway, in water. */
  private readonly skip = (rx: number, rz: number): boolean => {
    const o = this.ctx.origin.offset;
    const lx = this.site.x + rx - o.x, lz = this.site.z + rz - o.z;
    try {
      if (this.ctx.highways?.isOnHighway(lx, lz)) return true;
      const w = this.ctx.terrain?.waterAt(lx, lz) ?? null;
      if (w !== null && w > alpineGround(this.site.x + rx, this.site.z + rz) - 0.5) return true;
    } catch {
      /* optional */
    }
    return false;
  };

  private *build(): Generator<void, void, void> {
    const ctx = this.ctx;
    const s = this.site;
    const o = ctx.origin.offset;
    this.startOff.set(o.x, o.z);
    const anchor = new THREE.Vector3(s.x - o.x, s.y, s.z - o.z);
    const a = { x: s.x, y: s.y, z: s.z };
    const P = (this.plan = new Plan());
    this.stats.chalets = planVillage(P, s, a, anchor, this.ground, this.skip, this.low, this.structs);
    yield;
    if (s.jump) planJump(P, s.jump, a, anchor, this.ground, this.low, this.structs);
    yield;
    if (s.cable) this.cabinIds = planCable(P, s.cable, a, anchor, this.ground, this.low, this.structs);
    yield;
    this.finish(anchor);
  }

  private finish(anchor0: THREE.Vector3): void {
    const ctx = this.ctx;
    const P = this.plan!;
    // an origin shift during the build moved the world under the plan: bring its LOCAL data along
    const o = ctx.origin.offset;
    const dx = o.x - this.startOff.x, dz = o.z - this.startOff.y;
    const anchor = anchor0.clone();
    anchor.x -= dx;
    anchor.z -= dz;
    if (dx || dz) {
      for (const st of this.structs) {
        for (const sg of st.segs) {
          sg.center.x -= dx;
          sg.center.z -= dz;
          for (const c of sg.cols) {
            c.p.x -= dx;
            c.p.z -= dz;
          }
        }
      }
      for (const m of P.mats.values()) {
        m.elements[12] -= dx;
        m.elements[14] -= dz;
      }
    }
    this.stats.tris = P.tris;
    this.stats.instances = P.inst.length;
    const b = (this.batch = P.finish(ctx, `alpine.resort.${this.site.key}`, anchor));
    // the fixed body (at the anchor) with every collider
    const w = ctx.physics.world;
    const body = (this.body = w.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(anchor.x, anchor.y, anchor.z)));
    const collapse = ctx.collapse;
    let segBase = 0;
    const frame = new THREE.Matrix4();
    const one = new THREE.Vector3(1, 1, 1);
    for (const st of this.structs) {
      const defs: SegmentDef[] = [];
      const segBase0 = segBase;
      for (let i = 0; i < st.segs.length; i++) {
        const sg = st.segs[i];
        const handles: number[] = [];
        for (const c of sg.cols) {
          const cd = w.createCollider(
            RAPIER.ColliderDesc.cuboid(c.hx, c.hy, c.hz)
              .setTranslation(c.p.x - anchor.x, c.p.y - anchor.y, c.p.z - anchor.z)
              .setRotation({ x: c.q.x, y: c.q.y, z: c.q.z, w: c.q.w })
              .setFriction(c.kind === 'road' ? 1.0 : 0.8)
              .setCollisionGroups(groups(G.WORLD, G.ALL)),
            body,
          );
          ctx.physics.tag(cd, { kind: c.kind, material: c.mat });
          handles.push(cd.handle);
          this.stats.colliders++;
        }
        const ids = sg.ids.filter((id) => id >= 0);
        frame.compose(sg.center, sg.quat, one);
        const gseg = segBase + i;
        b.bindSegment(gseg, frame, ids);
        defs.push({ center: sg.center, half: sg.half, quat: sg.quat, mass: sg.mass, hp: sg.hp, material: sg.material, colliders: handles, write: (j: number, m: THREE.Matrix4 | null) => b.write(segBase0 + j, m) });
      }
      segBase += st.segs.length;
      if (!collapse) continue;
      try {
        const h = collapse.register({
          name: `${this.site.name} ${st.name}`,
          kind: st.kind,
          segments: defs,
          links: st.links,
          mode: 'auto',
          stageDelay: st.stageDelay,
          damageKind: 'structure',
          debrisLook: st.tag === 'jump' || st.tag === 'pylon' ? 'metal' : st.tag === 'chalet' ? 'wood' : 'concrete',
          onFall: () => this.fell(st),
        });
        this.handles.push(h);
        this.stats.structures++;
      } catch (err) {
        reportError(`[alpine] register ${st.name}`, err);
      }
    }
    if (this.site.cable) {
      this.cable = new CableRt(ctx, this.site.cable, { x: this.site.x, y: this.site.y, z: this.site.z }, b, this.cabinIds, (kind, abs) => {
        this.damaged = true;
        this.hooks.onMoment(kind === 'cut' ? 'cable' : 'cabin', abs, kind === 'cut' ? 0.4 : 0.6);
      });
      this.cable.init();
    }
    this.plan = null;
    this.structs.length = 0;
    this.built = true;
  }

  /** A D03 structure started to fall. */
  private fell(st: StructPlan): void {
    this.damaged = true;
    const c = st.segs[0]?.center;
    const o = this.ctx.origin.offset;
    const abs = { x: (c?.x ?? 0) + o.x, z: (c?.z ?? 0) + o.z };
    if (st.tag === 'pylon') this.cable?.pylonDown(st.idx);
    if (st.tag === 'station') this.cable?.pylonDown(st.idx === 0 ? 0 : 4);
    if (st.tag === 'jump' || st.tag === 'hotel' || st.tag === 'pylon') this.hooks.onMoment(st.tag, abs, st.tag === 'jump' ? 0.45 : 0.6);
  }

  /** Run the rest of the build now (teleports, commands). */
  flush(): void {
    if (this.built || this.failed) return;
    try {
      for (;;) if (this.job.next().done) break;
    } catch (err) {
      this.failed = true;
      reportError(`[alpine] build ${this.site.key}`, err);
    }
  }

  /** One build slice; true when done. */
  step(): boolean {
    if (this.built || this.failed) return true;
    try {
      return !!this.job.next().done;
    } catch (err) {
      this.failed = true;
      reportError(`[alpine] build ${this.site.key}`, err);
      return true;
    }
  }

  fixedUpdate(dt: number): void {
    if (this.built) this.cable?.fixedUpdate(dt);
  }

  update(dt: number): void {
    if (this.built) this.cable?.update(dt);
  }

  setHidden(on: boolean): void {
    if (this.batch) this.batch.mesh.visible = !on;
  }

  dispose(): void {
    for (const h of this.handles) {
      try {
        h.unregister();
      } catch {
        /* gone */
      }
    }
    this.handles.length = 0;
    this.cable?.dispose();
    this.cable = null;
    if (this.body) this.ctx.physics.world.removeRigidBody(this.body);
    this.body = null;
    this.batch?.dispose();
    this.batch = null;
    if (this.plan) for (const g of this.plan.geos) g.dispose();
    this.plan = null;
    this.built = false;
  }
}
