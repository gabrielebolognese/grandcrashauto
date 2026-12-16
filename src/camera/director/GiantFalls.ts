import * as THREE from 'three';
import { CONFIG } from '../../config';
import { len2 } from '../../core/math';
import type { GameContext } from '../../game/contracts';
import { GIANT_NAMES } from '../../terrain/giants/Giants';
import { groundAt } from './Shots';

/**
 * F03 × W04 · the giants falling right now, as the director sees them (T2). Fed by T3's `giantFall` / `giantImpact`
 * events; the tip comes from D03's topple subject when D03 announced the fall to the director (same frame, just
 * before `giantFall`), else from a rigid rod hinged at the base, θ'' = (3g / 2L)·sin θ from CONFIG.terrain.giants.fall
 * (W04's own fallback model: a 3 km giant falls in ~30 s). Landing = a `giantImpact` along the trunk, or the giant's
 * state turning fallen / shattered (polled 3×/s through `ctx.terrain.giants.get`). LOCAL coordinates, shifted with
 * the floating origin; no allocation per frame.
 */

/** Where the director is with this fall: new (wants its intro) → intro → away (camera handed back) → landing → done. */
export type GiantStage = 'new' | 'intro' | 'away' | 'landing' | 'done';

export class GiantFall {
  live = false;
  id = '';
  kind = '';
  name = '';
  icon = '🌳';
  /** Base on the ground (LOCAL) and the unit horizontal fall direction. */
  readonly base = new THREE.Vector3();
  readonly dir = new THREE.Vector3(1, 0, 0);
  height = 0;
  /** Game seconds since the fall started; the rod model (angle from vertical, rad/s) and where it lands. */
  t = 0;
  theta = 0;
  omega = 0;
  thetaEnd = 1.45;
  /** Predicted game seconds from the start to the landing (D03's own prediction when it gave one). */
  total = 20;
  /** D03's tip subject (top-level Object3D, shifted by core), null = the rod model. */
  subject: THREE.Object3D | null = null;
  landed = false;
  /** Director clock (real s) at the landing. */
  landedAt = -1;
  /** Predicted crown landing (LOCAL); the real impact once landed. */
  readonly impact = new THREE.Vector3();
  stage: GiantStage = 'new';
  /** The player took the camera back: no automatic return (the WATCH IT offer stays). */
  declined = false;
  /** magnitude × proximity × novelty at the start. */
  score = 0;
  /** Director clock at the start. */
  startedAt = 0;
  pollT = 0;
}

/** The director's last `request()` with a subject (D03 announces a giant's topple right before `giantFall`). */
export interface LastRequest {
  at: number;
  kind: string;
  subject: THREE.Object3D | null;
  readonly pos: THREE.Vector3;
  /** Game seconds to the predicted impact (≤ 0 = unknown). */
  eta: number;
}

const ICONS: Record<string, string> = { titanTree: '🌳', neonTitan: '🌠', parasol: '🍄', colossus: '💎', ribGiant: '💀', sentinel: '🗿', berg: '🧊', monolith: '⬛' };
const SLOTS = 4;
const POLL = 0.33;
const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v);

export class GiantFalls {
  readonly list: GiantFall[] = [];

  constructor(private readonly ctx: GameContext) {
    for (let i = 0; i < SLOTS; i++) this.list.push(new GiantFall());
  }

  /** A giant started to fall (`giantFall`, position LOCAL). Returns its record (null = bad payload). */
  add(id: string, kind: string, pos: THREE.Vector3, height: number, dirX: number, dirZ: number, clock: number, req: LastRequest): GiantFall | null {
    if (!(height > 20) || !Number.isFinite(pos.x + pos.y + pos.z)) return null;
    let f = this.list.find((g) => g.live && g.id === id) ?? this.list.find((g) => !g.live) ?? null;
    if (!f) {
      // all busy (a long domino line): reuse the oldest landed one, else the oldest
      for (const g of this.list) if (!f || (g.landed && !f.landed) || (g.landed === f.landed && g.startedAt < f.startedAt)) f = g;
    }
    if (!f) return null;
    const F = CONFIG.terrain.giants.fall;
    f.live = true;
    f.id = id;
    f.kind = kind;
    f.name = GIANT_NAMES[kind] ?? 'Giant';
    f.icon = ICONS[kind] ?? '🌳';
    f.base.copy(pos);
    const l = len2(dirX, dirZ);
    if (Number.isFinite(l) && l > 1e-6) f.dir.set(dirX / l, 0, dirZ / l);
    else f.dir.set(1, 0, 0);
    f.height = height;
    f.t = 0;
    f.theta = F.theta0;
    f.omega = F.omega0;
    // the crown lands where the trunk meets the ground along the fall line (rising ground: sooner)
    const H = height;
    f.impact.copy(pos).addScaledVector(f.dir, 0.9 * H);
    const gy = groundAt(this.ctx, f.impact.x, f.impact.z);
    f.impact.y = gy;
    f.thetaEnd = Math.acos(clamp((gy - pos.y) / H + 0.06, -0.6, 0.6));
    f.total = this.simulate(f);
    f.subject = null;
    // D03 announced this topple to the director a moment ago: its tip subject + its own prediction
    if (req.subject && req.at === clock && req.kind === 'collapse') {
      const ex = req.pos.x - (pos.x + f.dir.x * 0.45 * H);
      const ez = req.pos.z - (pos.z + f.dir.z * 0.45 * H);
      if (len2(ex, ez) < 0.25 * H + 60) {
        f.subject = req.subject;
        if (req.eta > 0) f.total = clamp(req.eta, 1, 120);
      }
    }
    f.landed = false;
    f.landedAt = -1;
    f.stage = 'new';
    f.declined = false;
    f.score = 0;
    f.startedAt = clock;
    f.pollT = POLL;
    return f;
  }

  /** Game seconds from θ0 to the landing angle (dry run of the rod, ≤ 120 s). */
  private simulate(f: GiantFall): number {
    const F = CONFIG.terrain.giants.fall;
    const k = (1.5 * 9.81 * F.gravityMul) / Math.max(1, f.height);
    let th = F.theta0;
    let w = F.omega0;
    let t = 0;
    const dt = 1 / 30;
    while (th < f.thetaEnd && t < 120) {
      w += k * Math.sin(th) * dt;
      th += w * dt;
      t += dt;
    }
    return clamp(t, 1, 120);
  }

  /** Per frame (the director's update): rod models on game time, state polls on real time. */
  step(gdt: number, rdt: number, clock: number): void {
    const F = CONFIG.terrain.giants.fall;
    for (const f of this.list) {
      if (!f.live) continue;
      if (f.landed) {
        if (clock - f.landedAt > 20) f.live = false;
        continue;
      }
      if (gdt > 0) {
        f.t += gdt;
        const k = (1.5 * 9.81 * F.gravityMul) / Math.max(1, f.height);
        const n = Math.min(8, Math.max(1, Math.ceil(gdt * 60)));
        const h = gdt / n;
        for (let i = 0; i < n && f.theta < f.thetaEnd; i++) {
          f.omega += k * Math.sin(f.theta) * h;
          f.theta = Math.min(f.thetaEnd, f.theta + f.omega * h);
        }
      }
      // a fall that never reported its landing (unloaded, a lost event)
      if (f.t > f.total + 15) {
        f.live = false;
        continue;
      }
      f.pollT -= rdt;
      if (f.pollT > 0) continue;
      f.pollT = POLL;
      let st = '';
      try {
        st = this.ctx.terrain?.giants?.get(f.id)?.state ?? '';
      } catch {
        st = '';
      }
      // D03 giants read 'fallen' whenever D03 skipped a write (a freeze, slow motion between fixed steps): the state is
      // only a late fallback for a landing whose giantImpact never came; 'standing' while time runs = restored
      if (st === 'shattered' || (st === 'fallen' && f.t > f.total + 1.5)) this.land(f, null, clock);
      else if (st === 'standing' && f.t > 1 && gdt > 0) f.live = false;
    }
  }

  /** It hit the ground (at `p`, LOCAL, or where we predicted it). */
  land(f: GiantFall, p: THREE.Vector3 | null, clock: number): void {
    if (f.landed) return;
    f.landed = true;
    f.landedAt = clock;
    f.theta = f.thetaEnd;
    if (p && Number.isFinite(p.x + p.y + p.z)) f.impact.copy(p);
  }

  /** The falling giant whose trunk line passes near a LOCAL point (a `giantImpact`), nearest first (landedToo: also
   * the ones already down: D03 lands a giant's pieces one by one). */
  match(p: THREE.Vector3, landedToo = false): GiantFall | null {
    let best: GiantFall | null = null;
    let bd = Infinity;
    for (const f of this.list) {
      if (!f.live || (f.landed && !landedToo)) continue;
      const H = f.height;
      const rx = p.x - f.base.x;
      const rz = p.z - f.base.z;
      const along = clamp(rx * f.dir.x + rz * f.dir.z, 0, 1.2 * H);
      const d = len2(rx - f.dir.x * along, rz - f.dir.z * along);
      if (d < 0.25 * H + 150 && d < bd) {
        bd = d;
        best = f;
      }
    }
    return best;
  }

  /** The tip / crown now (LOCAL). */
  tip(f: GiantFall, out: THREE.Vector3): THREE.Vector3 {
    const s = f.subject;
    if (s?.parent && !f.landed) {
      s.getWorldPosition(out);
      if (Number.isFinite(out.x + out.y + out.z)) return out;
    }
    const H = f.height;
    const sn = Math.sin(f.theta);
    out.copy(f.base).addScaledVector(f.dir, H * sn);
    out.y = f.base.y + H * Math.cos(f.theta);
    if (f.landed) out.y = Math.max(out.y, f.impact.y);
    return out;
  }

  /** Game seconds to the landing (0 once landed). */
  eta(f: GiantFall): number {
    return f.landed ? 0 : Math.max(0, f.total - f.t);
  }

  /** By display id ('giant.' prefix ok), or the best live one to film (the closest to `from`, unlanded first). */
  find(id: string | null, from: THREE.Vector3): GiantFall | null {
    const q = (id ?? '').toLowerCase().replace(/^giant\./, '');
    if (q && q !== 'nearest' && q !== 'any') return this.list.find((f) => f.live && f.id === q) ?? null;
    let best: GiantFall | null = null;
    let bd = Infinity;
    for (const f of this.list) {
      if (!f.live) continue;
      const d = len2(f.base.x - from.x, f.base.z - from.z) + (f.landed ? 1e6 : 0);
      if (d < bd) {
        bd = d;
        best = f;
      }
    }
    return best;
  }

  shift(dx: number, dz: number): void {
    for (const f of this.list) {
      f.base.x -= dx;
      f.base.z -= dz;
      f.impact.x -= dx;
      f.impact.z -= dz;
    }
  }

  clear(): void {
    for (const f of this.list) {
      f.live = false;
      f.subject = null;
    }
  }
}
