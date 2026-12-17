import * as THREE from 'three';
import { len2 } from '../../core/math';
import type { GameContext } from '../../game/contracts';
import { CW, MK, pendulumAngle, tipRadius } from '../../terrain/gen/mechanisms';
import type { DestructibleHandle } from '../damage/types';
import { CC } from './config';
import { pendDims, pistonDims } from './kit';
import { CLOCK_OWNER, type MechSystem, type Rec } from './mechanisms';
import type { Overclock } from './overclock';

/**
 * B20 · weapons vs the machine: D01 handles on the gears, presses and pendulums within `breakDist` of the focus
 * (metal; registered / dropped every 0.5 s). Destroyed (queued, never inside the D01 callback):
 *  - a turntable / cogwheel sheds 4–12 teeth (flying debris, the broken geometry; it keeps turning);
 *  - a piston press bursts: the head drops onto its anvil and jams, a steam blast;
 *  - a pendulum's rod snaps: the 30–45 m brass bob flies off along its swing (a heavy D01 debris disc that rolls),
 *    the stump keeps swinging.
 * Everything comes back with `clockwork restore` / a world restore.
 */

const _v = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const UP = new THREE.Vector3(0, 1, 0);

export class Breaks {
  private handles = new Map<string, DestructibleHandle>();
  private queue: Rec[] = [];
  private t = 0;
  readonly stats = { handles: 0, gears: 0, pistons: 0, pendulums: 0 };
  onBreak: ((r: Rec, at: THREE.Vector3) => void) | null = null;

  constructor(
    private ctx: GameContext,
    private sys: MechSystem,
    private oc: Overclock,
  ) {}

  private breakable(r: Rec): boolean {
    const m = r.m;
    if (r.ok !== 1 || r.roll) return false;
    if (m.kind === MK.turntable || m.kind === MK.cogwheel) return !r.broken;
    if (m.kind === MK.piston) return !r.jam;
    if (m.kind === MK.pendulum) return !r.snapped && !r.jam;
    return false;
  }

  update(realDt: number): void {
    while (this.queue.length) this.breakRec(this.queue.shift()!);
    this.t -= realDt;
    if (this.t > 0) return;
    this.t = 0.5;
    const dmg = this.ctx.damage;
    if (!dmg) return;
    const S = this.sys;
    const f = S.focusAbs();
    const o = this.ctx.origin.offset;
    const seen = new Set<string>();
    for (const r of S.visible) {
      const m = r.m;
      if (!this.breakable(r)) continue;
      if (len2(m.ax - f.x, m.az - f.z) > CC.breakDist + m.reach) continue;
      seen.add(m.key);
      if (this.handles.has(m.key)) continue;
      const shape = this.shapeOf(r);
      if (!shape) continue;
      const rr = r;
      const h = dmg.register({
        kind: 'structure',
        material: 'metal',
        center: shape.c.set(shape.c.x - o.x, shape.c.y, shape.c.z - o.z),
        half: shape.half,
        yaw: m.yaw,
        hp: shape.hp,
        owner: CLOCK_OWNER,
        onHit: () => {
          /* D01 flashes */
        },
        onDestroyed: () => {
          this.queue.push(rr);
        },
      });
      this.handles.set(m.key, h);
    }
    for (const [k, h] of this.handles) {
      if (seen.has(k)) continue;
      h.unregister();
      this.handles.delete(k);
    }
    this.stats.handles = this.handles.size;
  }

  /** ABSOLUTE centre, half extents (yawed frame: x across = s, z along = f), hp. */
  private shapeOf(r: Rec): { c: THREE.Vector3; half: THREE.Vector3; hp: number } | null {
    const m = r.m;
    switch (m.kind) {
      case MK.turntable: {
        const tip = tipRadius(m);
        return { c: new THREE.Vector3(m.ax, r.y - 1.5, m.az), half: new THREE.Vector3(tip, 2.5, tip), hp: CC.gearHp * (0.5 + m.r / 150) };
      }
      case MK.cogwheel: {
        const tip = tipRadius(m);
        return { c: new THREE.Vector3(m.ax, r.y + tip * 0.5, m.az), half: new THREE.Vector3(m.h / 2 + 1, tip * 0.5, tip), hp: CC.gearHp * (0.6 + m.r / 120) };
      }
      case MK.piston: {
        const D = pistonDims(m.vi);
        return { c: new THREE.Vector3(m.ax, r.y + D.top / 2, m.az), half: new THREE.Vector3(D.leg, D.top / 2, D.leg), hp: CC.pistonHp };
      }
      case MK.pendulum: {
        const D = pendDims(m.vi);
        return { c: new THREE.Vector3(m.ax, r.y + D.pivot / 2, m.az), half: new THREE.Vector3(D.L * 0.45, D.pivot / 2, D.bobR * 0.5 + 2), hp: CC.pendulumHp };
      }
    }
    return null;
  }

  private drop(r: Rec): void {
    const h = this.handles.get(r.m.key);
    if (!h) return;
    h.unregister();
    this.handles.delete(r.m.key);
  }

  private breakRec(r: Rec): void {
    if (!this.breakable(r)) return;
    this.drop(r);
    const m = r.m;
    const o = this.ctx.origin.offset;
    const near = r.d < 2500;
    switch (m.kind) {
      case MK.turntable:
      case MK.cogwheel: {
        this.oc.shed(r, near, 12);
        this.stats.gears++;
        _v.set(m.ax - o.x, r.y + (m.kind === MK.cogwheel ? tipRadius(m) * 0.6 : 2), m.az - o.z);
        this.onBreak?.(r, _v);
        break;
      }
      case MK.piston: {
        r.jam = true;
        this.stats.pistons++;
        _v.set(m.ax - o.x, r.y + 4, m.az - o.z);
        this.ctx.fx.blast?.({ position: _v.clone(), tier: 'small', radius: 15, fireball: 4, source: 'clockwork.piston', chunks: false, fires: false });
        this.ctx.fx.steam?.(_v, 24);
        this.onBreak?.(r, _v);
        break;
      }
      case MK.pendulum: {
        this.snap(r);
        break;
      }
    }
  }

  /** The rod snaps a third of the way down: the bob flies off with the swing's velocity. */
  private snap(r: Rec): void {
    const S = this.sys;
    const m = r.m;
    const D = pendDims(m.vi);
    const t = S.timeOf(m);
    const a = pendulumAngle(m, t);
    const a2 = pendulumAngle(m, t + 0.05);
    const w = ((a2 - a) / 0.05) * Math.max(0.2, S.speedMul(m));
    const sx = Math.cos(m.yaw);
    const sz = -Math.sin(m.yaw);
    const o = this.ctx.origin.offset;
    // bob centre + velocity (tangential: L·ω along the swing direction)
    const bx = m.ax + sx * Math.sin(a) * D.L;
    const bz = m.az + sz * Math.sin(a) * D.L;
    const by = r.y + D.pivot - Math.cos(a) * D.L;
    const vt = w * D.L;
    _p.set(sx * Math.cos(a) * vt, Math.sin(a) * vt + 6, sz * Math.cos(a) * vt);
    r.snapped = true;
    S.dropPhys(r);
    for (const p of r.parts) if (p.geo.startsWith('penda')) S.swapGeo(p, `pendr${m.vi}`);
    this.stats.pendulums++;
    _v.set(bx - o.x, by, bz - o.z);
    const dmg = this.ctx.damage;
    if (dmg) {
      // the disc's axis runs along the road (f): it lands on its rim and rolls across the plain
      _q.setFromUnitVectors(UP, new THREE.Vector3(Math.sin(m.yaw), 0, Math.cos(m.yaw)));
      dmg.debris.spawn({
        position: _v.clone(),
        quaternion: _q.clone(),
        half: new THREE.Vector3(D.bobR, D.bobR * 0.33, D.bobR),
        shape: 'cylinder',
        look: 'metal',
        color: 0xc8a04a,
        velocity: _p.clone(),
        angular: new THREE.Vector3(Math.sin(m.yaw), 0, Math.cos(m.yaw)).multiplyScalar(-w * 1.5),
        collide: 'full',
        settle: 'rubble',
        life: 60,
      });
    }
    // sparks where the rod tore
    _v.set(m.ax + sx * Math.sin(a) * D.L * 0.62 - o.x, r.y + D.pivot - Math.cos(a) * D.L * 0.62, m.az + sz * Math.sin(a) * D.L * 0.62 - o.z);
    this.ctx.fx.sparks(_v, UP, 3);
    this.onBreak?.(r, _v);
    this.ctx.events.emit('toast', { text: `🕰️ A pendulum rod snapped: a ${Math.round(D.bobR * 2)} m brass bob is flying loose` });
    void CW;
  }

  /** Everything restorable again (handles re-register on the next pass). */
  restore(): void {
    for (const h of this.handles.values()) h.unregister();
    this.handles.clear();
    this.queue.length = 0;
  }

  dispose(): void {
    this.restore();
  }
}
