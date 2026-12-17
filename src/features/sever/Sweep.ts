import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import { len2 } from '../../core/math';
import type { GameContext } from '../../game/contracts';
import type { LotRec } from '../citydamage/lots';
import { makePlane } from './clip';
import { SEVER } from './config';
import type { SeverSystem } from './Sever';
import type { CutRegion } from './types';

const _v = new THREE.Vector3();
const _plane = makePlane();
const _region: CutRegion = { ax: 0, ay: 0, az: 0, bx: 0, by: 0, bz: 0, reach: 1 };
const ONLY_LOT = ['buildings'];
const ONLY_REST = ['structures', 'trees', 'd01'];

interface Job {
  lot: LotRec;
  along: number;
}

/**
 * Horizon cut (god tool): a glowing wire `horizonLength` m long, held at `height` m above the ground, crosses the
 * scene from a to b (LOCAL x/z = the wire's centre at the start / end) in `seconds` REAL seconds. Every D02 tower
 * taller than the wire loses its top as the wire passes (≤ sweepCutsPerFrame per frame, each with its own seeded
 * slope so twelve tops slide twelve ways); every 0.3 s the strip the wire crossed is offered to the other adapters
 * (columns, trees, anything D01). Cinematic + slow-mo while it runs; every top waits for the wire to finish, then
 * they all go at once.
 */
export class SkylineSweep {
  private wire: THREE.Mesh | null = null;
  private mat: THREE.MeshBasicMaterial | null = null;
  private active = false;
  private t = 0;
  private dur = 3;
  private h = 80;
  private ground = 0;
  private readonly a = new THREE.Vector3();
  private readonly b = new THREE.Vector3();
  private readonly dir = new THREE.Vector3();
  private readonly side = new THREE.Vector3();
  private dist = 0;
  private jobs: Job[] = [];
  private next = 0;
  private restT = 0;
  private lastAlong = 0;
  private slowOn = false;

  constructor(private ctx: GameContext, private sys: SeverSystem) {}

  init(): void {
    this.mat = new THREE.MeshBasicMaterial({ color: 0xfff1d6, toneMapped: false });
    const m = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), this.mat);
    m.name = 'sever-skyline-wire';
    m.visible = false;
    m.frustumCulled = false;
    m.userData.owner = 'sever';
    this.wire = m;
    this.ctx.engine.scene.add(m);
  }

  get running(): boolean {
    return this.active;
  }

  start(a: THREE.Vector3, b: THREE.Vector3, height: number, seconds: number): void {
    const ctx = this.ctx;
    const cd = this.sys.cityDamage;
    this.a.set(a.x, 0, a.z);
    this.b.set(b.x, 0, b.z);
    this.dir.copy(this.b).sub(this.a);
    this.dist = Math.max(1, len2(this.dir.x, this.dir.z));
    this.dir.y = 0;
    this.dir.normalize();
    this.side.set(-this.dir.z, 0, this.dir.x);
    this.h = Math.max(4, height);
    this.dur = Math.max(0.5, seconds);
    this.t = 0;
    this.next = 0;
    this.restT = 0;
    this.lastAlong = 0;
    this.ground = this.sys.groundAt((a.x + b.x) / 2, (a.z + b.z) / 2);
    // every lot in the swept rectangle, in the order the wire meets them
    this.jobs.length = 0;
    const half = Math.max(200, SEVER.horizonLength / 2);
    if (cd) {
      _v.set((a.x + b.x) / 2, this.ground + this.h, (a.z + b.z) / 2);
      const o = ctx.origin.offset;
      const seen = new Set<LotRec>();
      cd.forEachSection(_v, len2(this.dist / 2, half), (set, id) => {
        const lot = cd.lotOf(set, id);
        if (!lot || seen.has(lot)) return;
        seen.add(lot);
        if (lot.ruined || lot.y + lot.top < this.ground + this.h + SEVER.minAbove) return;
        const lx = lot.ax - o.x - this.a.x, lz = lot.az - o.z - this.a.z;
        const along = lx * this.dir.x + lz * this.dir.z;
        const across = lx * this.side.x + lz * this.side.z;
        if (along < -20 || along > this.dist + 20 || Math.abs(across) > half) return;
        this.jobs.push({ lot, along });
      });
      this.jobs.sort((p, q) => p.along - q.along);
    }
    this.active = true;
    if (this.wire) this.wire.visible = true;
    ctx.ui.setCinematic?.('sever', true);
    ctx.game.holdTimeScale('sever.sweep', Math.max(0.05, Math.min(1, SEVER.sweepSlowmo)));
    this.slowOn = true;
    ctx.events.emit('toast', { text: `〰️ HORIZON CUT at ${Math.round(this.h)} m · ${this.jobs.length} towers in its path`, ms: 2600 });
    this.sys.sound.hiss(null, 1.2);
  }

  /** Real-time step. */
  update(realDt: number): void {
    if (!this.active) {
      if (this.slowOn && this.restT > 0) {
        this.restT -= realDt;
        if (this.restT <= 0) this.endSlow();
      }
      return;
    }
    const ctx = this.ctx;
    this.t += realDt;
    const u = Math.min(1, this.t / this.dur);
    const along = u * this.dist;
    const o = ctx.origin.offset;
    // the wire
    const w = this.wire;
    const cx = this.a.x + this.dir.x * along, cz = this.a.z + this.dir.z * along;
    const y = this.ground + this.h;
    if (w) {
      w.position.set(cx, y, cz);
      w.rotation.set(0, Math.atan2(this.side.x, this.side.z), 0);
      const d = Math.max(30, ctx.engine.camera.position.distanceTo(w.position));
      const th = Math.max(0.12, d * 0.0018);
      w.scale.set(th, th, Math.max(200, SEVER.horizonLength));
    }
    // towers the wire reached (each with its own slope, all released together after the sweep)
    const maxN = Math.max(1, Math.round(SEVER.sweepCutsPerFrame));
    let n = 0;
    const slow = Math.max(0.05, Math.min(1, SEVER.sweepSlowmo));
    while (this.next < this.jobs.length && this.jobs[this.next].along <= along + 8 && n < maxN) {
      const job = this.jobs[this.next++];
      const lot = job.lot;
      if (lot.ruined) continue;
      const lx = lot.ax - o.x, lz = lot.az - o.z;
      _plane.px = lx;
      _plane.py = y;
      _plane.pz = lz;
      _plane.nx = 0;
      _plane.ny = 1;
      _plane.nz = 0;
      _region.ax = _region.bx = lx;
      _region.az = _region.bz = lz;
      _region.ay = _region.by = y;
      _region.reach = 1;
      try {
        this.sys.cut(_plane, { region: _region, source: 'skyline', jitterTilt: [SEVER.skylineTiltMin, SEVER.skylineTiltMax], only: ONLY_LOT, holdS: (this.dur - this.t) * slow + 0.9 });
      } catch (err) {
        reportError('[sever] skyline cut failed', err);
      }
      n++;
    }
    // the strip crossed since the last slice: columns, trees, other D01 things
    if (along - this.lastAlong >= 25 || u >= 1) {
      const mid = (along + this.lastAlong) / 2;
      const half = Math.max(200, SEVER.horizonLength / 2);
      const mx = this.a.x + this.dir.x * mid, mz = this.a.z + this.dir.z * mid;
      _plane.px = mx;
      _plane.py = y;
      _plane.pz = mz;
      _plane.nx = 0;
      _plane.ny = 1;
      _plane.nz = 0;
      _region.ax = mx - this.side.x * Math.min(half, 600);
      _region.az = mz - this.side.z * Math.min(half, 600);
      _region.bx = mx + this.side.x * Math.min(half, 600);
      _region.bz = mz + this.side.z * Math.min(half, 600);
      _region.ay = _region.by = y;
      _region.reach = (along - this.lastAlong) / 2 + 4;
      this.lastAlong = along;
      try {
        this.sys.cut(_plane, { region: _region, source: 'skyline', only: ONLY_REST });
      } catch (err) {
        reportError('[sever] skyline strip failed', err);
      }
    }
    if (u >= 1 && this.next >= this.jobs.length) this.finish();
  }

  private finish(): void {
    this.active = false;
    if (this.wire) this.wire.visible = false;
    this.restT = 2.5;
    this.ctx.ui.setCinematic?.('sever', false);
  }

  private endSlow(): void {
    this.slowOn = false;
    this.ctx.game.holdTimeScale('sever.sweep', null);
  }

  shift(dx: number, dz: number): void {
    this.a.x -= dx;
    this.a.z -= dz;
    this.b.x -= dx;
    this.b.z -= dz;
  }

  stop(): void {
    if (this.active) this.finish();
    if (this.slowOn) this.endSlow();
  }

  dispose(): void {
    this.stop();
    this.wire?.removeFromParent();
    this.wire?.geometry.dispose();
    this.mat?.dispose();
    this.wire = null;
  }
}
