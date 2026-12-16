import type RAPIER_T from '@dimforge/rapier3d-compat';
import { RAPIER } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { PHYS } from './config';

/**
 * G09 · Bounce + drag on bodies that already exist. New D01 debris / breakup wreck pieces / ragdolls read the slider
 * (or the knobs) at creation; this retunes what is already flying or lying around, in slices (≤ tunePerFrame bodies
 * per frame), and while an override is on it picks up new awake bodies every tuneScanS s (their creators set the
 * restitution, Rapier's default combine rule would still average it with the ground: Max makes the bounce real).
 * Every collider / body it touches keeps its original restitution + combine rule / linear damping in a map, restored
 * exactly when the override ends. Handles are plain numbers (Rapier bit-cast f64): Maps and a Float64Array only.
 */

/** Bounce applies to these collider kinds; drag to the first two (the spec: debris and props). */
const BOUNCE_KINDS = new Set(['debris', 'prop', 'wreck']);
const DRAG_KINDS = new Set(['debris', 'prop']);

interface ColRec {
  /** NaN = the creator had already applied the bounce (D01 debris, wreck pieces): restore the kind's default. */
  orig: number;
  rule: number;
  kind: string;
}

export class Tuner {
  private readonly cols = new Map<number, ColRec>();
  private readonly damp = new Map<number, number>();
  /** Bodies seen without a tunable collider (skipped by the scans until the next full pass). */
  private readonly skip = new Set<number>();
  private bounce = 0;
  private drag = 1;
  private queue = new Float64Array(2048);
  private qn = 0;
  private qi = 0;
  private dirtyT = -1;
  private scanT = 0;
  private restoring: IterableIterator<[number, ColRec]> | null = null;
  private restoringDamp: IterableIterator<[number, number]> | null = null;
  /** Stats (agent state). */
  tuned = 0;

  constructor(
    private readonly ctx: GameContext,
    /** Restitution a collider of this kind gets back when its creator had read the bounce itself. */
    private readonly defaultRestitution: (kind: string) => number,
  ) {}

  get active(): boolean {
    return this.bounce > 0 || this.drag !== 1;
  }

  get touched(): number {
    return this.cols.size + this.damp.size;
  }

  /** New targets (bounce 0 = off, drag 1 = off): a full pass starts once the slider stops moving (0.15 s). */
  set(bounce: number, drag: number): void {
    const b = bounce > 0 ? Math.min(0.95, bounce) : 0;
    const d = Number.isFinite(drag) && drag > 0 ? drag : 1;
    if (b === this.bounce && d === this.drag) return;
    this.bounce = b;
    this.drag = d;
    this.dirtyT = 0.15;
  }

  /** Real-time step (uiUpdate: works while the god menu holds time). */
  update(realDt: number): void {
    if (this.dirtyT >= 0) {
      this.dirtyT -= realDt;
      if (this.dirtyT < 0) this.fullPass();
    }
    const per = Math.max(20, PHYS.tunePerFrame | 0);
    if (this.restoring || this.restoringDamp) this.restoreSlice(per);
    if (this.qi < this.qn) {
      const end = Math.min(this.qn, this.qi + per);
      const world = this.ctx.physics.world;
      for (let i = this.qi; i < end; i++) {
        const b = world.getRigidBody(this.queue[i]);
        if (b) this.tuneBody(b);
      }
      this.qi = end;
    }
    if (this.active && this.qi >= this.qn && !this.restoring) {
      this.scanT -= realDt;
      if (this.scanT <= 0) {
        this.scanT = Math.max(0.1, PHYS.tuneScanS);
        this.ctx.physics.world.forEachActiveRigidBody(this.scanOne);
      }
    }
  }

  /** Every dynamic body into the queue (on) and every override not wanted anymore back (off). */
  private fullPass(): void {
    this.skip.clear();
    this.qn = 0;
    this.qi = 0;
    if (this.bounce <= 0 && this.cols.size) this.restoring = this.cols.entries();
    if (this.drag === 1 && this.damp.size) this.restoringDamp = this.damp.entries();
    if (!this.active) return;
    this.ctx.physics.world.forEachRigidBody(this.queueOne);
  }

  private readonly queueOne = (b: RAPIER_T.RigidBody): void => {
    if (!b.isDynamic()) return;
    if (this.qn >= this.queue.length) {
      const q = new Float64Array(this.queue.length * 2);
      q.set(this.queue);
      this.queue = q;
    }
    this.queue[this.qn++] = b.handle;
  };

  private readonly scanOne = (b: RAPIER_T.RigidBody): void => {
    const h = b.handle;
    if (this.skip.has(h) || !b.isDynamic()) return;
    // already tuned: its first collider is in the map (bounce) / the body is (drag only)
    if (this.bounce > 0) {
      if (b.numColliders() > 0 && this.cols.has(b.collider(0).handle)) return;
    } else if (this.damp.has(h)) return;
    this.tuneBody(b);
  };

  private tuneBody(b: RAPIER_T.RigidBody): void {
    const physics = this.ctx.physics;
    const n = b.numColliders();
    let any = false;
    let drag = false;
    for (let i = 0; i < n; i++) {
      const c = b.collider(i);
      const tag = physics.tagOf(c.handle);
      if (!tag || !BOUNCE_KINDS.has(tag.kind)) continue;
      any = true;
      if (DRAG_KINDS.has(tag.kind)) drag = true;
      this.tuneCollider(c, tag.kind);
    }
    if (!any) {
      this.skip.add(b.handle);
      return;
    }
    if (drag) this.tuneDamping(b);
  }

  private tuneCollider(c: RAPIER_T.Collider, kind: string): void {
    const h = c.handle;
    let r = this.cols.get(h);
    if (this.bounce > 0) {
      if (!r) {
        const cur = c.restitution();
        r = { orig: Math.abs(cur - this.bounce) < 1e-4 ? NaN : cur, rule: c.restitutionCombineRule() as number, kind };
        this.cols.set(h, r);
        this.tuned++;
      }
      c.setRestitution(this.bounce);
      c.setRestitutionCombineRule(RAPIER.CoefficientCombineRule.Max);
    } else if (r) {
      this.restoreCollider(c, r);
      this.cols.delete(h);
    }
  }

  private tuneDamping(b: RAPIER_T.RigidBody): void {
    const h = b.handle;
    let o = this.damp.get(h);
    if (this.drag !== 1) {
      if (o === undefined) {
        o = b.linearDamping();
        this.damp.set(h, o);
      }
      // × drag, plus a floor so bodies created with no damping drift too
      b.setLinearDamping(Math.max(0, o * this.drag + (this.drag - 1) * 0.12));
    } else if (o !== undefined) {
      b.setLinearDamping(o);
      this.damp.delete(h);
    }
  }

  private restoreCollider(c: RAPIER_T.Collider, r: ColRec): void {
    const v = Number.isNaN(r.orig) ? this.defaultRestitution(r.kind) : r.orig;
    c.setRestitution(Number.isFinite(v) ? v : 0);
    c.setRestitutionCombineRule(r.rule as RAPIER_T.CoefficientCombineRule);
  }

  private restoreSlice(per: number): void {
    const world = this.ctx.physics.world;
    let n = 0;
    if (this.restoring) {
      while (n < per) {
        const it = this.restoring.next();
        if (it.done) {
          this.restoring = null;
          break;
        }
        const [h, r] = it.value;
        const c = world.getCollider(h);
        if (c && this.bounce <= 0) this.restoreCollider(c, r);
        if (this.bounce <= 0) this.cols.delete(h);
        n++;
      }
    }
    if (this.restoringDamp) {
      while (n < per) {
        const it = this.restoringDamp.next();
        if (it.done) {
          this.restoringDamp = null;
          break;
        }
        const [h, o] = it.value;
        const b = world.getRigidBody(h);
        if (b && this.drag === 1) b.setLinearDamping(o);
        if (this.drag === 1) this.damp.delete(h);
        n++;
      }
    }
  }

  /** Everything back at once (feature unload). */
  dispose(): void {
    const world = this.ctx.physics.world;
    for (const [h, r] of this.cols) {
      const c = world.getCollider(h);
      if (c) this.restoreCollider(c, r);
    }
    for (const [h, o] of this.damp) world.getRigidBody(h)?.setLinearDamping(o);
    this.cols.clear();
    this.damp.clear();
    this.restoring = this.restoringDamp = null;
    this.qn = this.qi = 0;
  }
}
