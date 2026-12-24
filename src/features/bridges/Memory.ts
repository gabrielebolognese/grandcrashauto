import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { DamageKind, DamageMaterial } from '../damage/types';
import { DAMAGE } from '../damage/config';
import type { SliderCtx } from '../damage/DamageSystem';
import { earthHidden } from '../../world/flat';
import { S_BROKEN, S_DOOMED, S_FALLING, S_INTACT, S_LANDED, aabbHalf, type Structure } from '../collapse/Structure';
import type { StructureHandle } from '../collapse/types';
import { COLLAPSE } from '../collapse/config';
import { BRIDGES } from './config';

/**
 * FR-0006 · bridge damage outlives streaming. Two stores, both in ABSOLUTE coordinates:
 *  - `Saved`: what was broken / fallen / hurt on a road when its chunk streamed out (per route key), put back silently
 *    when the chunk is built again,
 *  - the blast log: every serious D01 hit of the session. A stretch that was not loaded when a hit landed (not built
 *    yet, or streamed out) takes it when it is built: `since` = the log position up to which it already took hits.
 * Restore destruction / `bridges reset` clears both.
 */
export interface Saved {
  /** ABSOLUTE rest centre + Seg.kind: how a piece finds itself again */
  kind: number;
  rx: number;
  ry: number;
  rz: number;
  /** route rows of a deck piece (pier: r0 = r1) */
  r0: number;
  r1: number;
  /** S_INTACT (only hurt) | S_BROKEN (gone) | S_LANDED (lying at x, y, z / q) */
  state: number;
  hp: number;
  x: number;
  y: number;
  z: number;
  q: [number, number, number, number];
}

/** D01 kinds that can bring a bridge down from outside its loaded life (bullets, fire ticks and arcs can't). */
const KINDS: readonly DamageKind[] = ['explosion', 'impact', 'beam', 'crush', 'lava', 'flood', 'shake'];
const MODES = ['linear', 'smooth', 'none'] as const;
const LOG = 2048;
/** x, y, z, r, inner, base dp, kind, falloff, unused, ex, ey, ez (beam end) */
const F = 12;

const _c = new THREE.Vector3();
const _h = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _qy = new THREE.Quaternion();
const _qx = new THREE.Quaternion();
const UP = new THREE.Vector3(0, 1, 0);
const RIGHT = new THREE.Vector3(1, 0, 0);

export class BlastLog {
  private a = new Float64Array(LOG * F);
  /** hits logged so far (entry k lives in slot k % LOG) */
  n = 0;

  constructor(private ctx: GameContext) {
    ctx.events.on('damage.hit', (e) => {
      const i = e.input;
      if (i.target || !i.position) return; // directed damage names its victim
      if (i.source === 'collapse') return; // a falling span's own sweep: D03 settles that with what is loaded
      const kind = KINDS.indexOf(i.kind);
      if (kind < 0) return;
      const sl = i.kind === 'explosion' ? (this.ctx as SliderCtx).physicsSliders?.values?.explosion : undefined;
      const pow = typeof sl === 'number' && Number.isFinite(sl) ? Math.max(0, sl) : 1; // G09 explosion power, as D01 does
      const base = (i.damage ?? Math.max(0, i.impulse) * (DAMAGE.kindScale[i.kind] ?? 1)) * Math.max(0, DAMAGE.powerScale) * pow;
      const rad = i.radius * (pow !== 1 ? Math.cbrt(pow) : 1);
      if (!(base >= BRIDGES.logMinDp) || !(rad > 0) || earthHidden(this.ctx)) return; // (flat worlds: not the Earth's bridges)
      const o = this.ctx.origin.offset;
      const x = i.position.x + o.x, y = i.position.y, z = i.position.z + o.z;
      const mode = Math.max(0, MODES.indexOf(i.falloff ?? 'linear'));
      const inner = Math.max(0, i.innerRadius ?? 0);
      const A = this.a;
      const beam = i.length !== undefined && i.length > 0 && i.dir !== undefined;
      // damage is linear in base: repeated ticks on one spot share an entry (only while nobody may have read it)
      if (!beam && this.n > this.sealed) {
        const p = ((this.n - 1) % LOG) * F;
        if (A[p + 6] === kind && A[p + 7] === mode && A[p + 4] === inner && A[p + 3] === rad && Math.abs(A[p] - x) < 1 && Math.abs(A[p + 1] - y) < 1 && Math.abs(A[p + 2] - z) < 1 && A[p + 9] === A[p]) {
          A[p + 5] += base;
          return;
        }
      }
      const k = (this.n % LOG) * F;
      this.n++;
      A[k] = x;
      A[k + 1] = y;
      A[k + 2] = z;
      A[k + 3] = rad;
      A[k + 4] = inner;
      A[k + 5] = base;
      A[k + 6] = kind;
      A[k + 7] = mode;
      let ex = x, ey = y, ez = z;
      if (beam) {
        const d = i.dir!;
        const l = i.length! / (d.length() || 1);
        ex += d.x * l;
        ey += d.y * l;
        ez += d.z * l;
      }
      A[k + 9] = ex;
      A[k + 10] = ey;
      A[k + 11] = ez;
    });
  }

  private sealed = 0;

  /** The log position "now": hits before it are taken, later ones are not. */
  mark(): number {
    this.sealed = this.n;
    return this.n;
  }

  /** Restore: forget everything, or the hits within r of an ABSOLUTE point. */
  clear(x?: number, z?: number, r = 0): void {
    for (let k = Math.max(0, this.n - LOG); k < this.n; k++) {
      const p = (k % LOG) * F;
      if (x !== undefined && z !== undefined && Math.sqrt((this.a[p] - x) ** 2 + (this.a[p + 2] - z) ** 2) > r) continue;
      this.a[p + 5] = 0;
    }
    this.sealed = this.n;
  }

  /** Did any hit since log position `since` reach this ABSOLUTE rect? */
  touches(x0: number, z0: number, x1: number, z1: number, since: number): boolean {
    const A = this.a;
    for (let k = Math.max(since, this.n - LOG, 0); k < this.n; k++) {
      const p = (k % LOG) * F, r = A[p + 3];
      if (!(A[p + 5] > 0)) continue;
      if (Math.max(A[p], A[p + 9]) + r < x0 || Math.min(A[p], A[p + 9]) - r > x1) continue;
      if (Math.max(A[p + 2], A[p + 11]) + r < z0 || Math.min(A[p + 2], A[p + 11]) - r > z1) continue;
      return true;
    }
    return false;
  }

  /** The hits since log position `since` on segment i of st, in damage points (D01's own part formula). */
  taken(st: Structure, i: number, mat: DamageMaterial, since: number): number {
    const o = this.ctx.origin.offset;
    const cx = st.rx[i] + o.x, cy = st.ry[i], cz = st.rz[i] + o.z;
    const hx = st.ax[i], hy = st.ay[i], hz = st.az[i];
    const A = this.a;
    let sum = 0;
    for (let k = Math.max(since, this.n - LOG, 0); k < this.n; k++) {
      const p = (k % LOG) * F;
      const base = A[p + 5], r = A[p + 3];
      if (!(base > 0)) continue;
      let x = A[p], y = A[p + 1], z = A[p + 2];
      const vx = A[p + 9] - x, vy = A[p + 10] - y, vz = A[p + 11] - z;
      const vv = vx * vx + vy * vy + vz * vz;
      if (vv > 1e-6) {
        const u = Math.max(0, Math.min(1, ((cx - x) * vx + (cy - y) * vy + (cz - z) * vz) / vv));
        x += vx * u;
        y += vy * u;
        z += vz * u;
      }
      const dx = Math.max(0, Math.abs(x - cx) - hx), dz = Math.max(0, Math.abs(z - cz) - hz);
      if (dx > r || dz > r) continue;
      const dy = Math.max(0, Math.abs(y - cy) - hy);
      const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (d > r) continue;
      const inner = A[p + 4];
      if (inner > 0) {
        const fx = Math.abs(x - cx) + hx, fy = Math.abs(y - cy) + hy, fz = Math.abs(z - cz) + hz;
        if (fx * fx + fy * fy + fz * fz < inner * inner) continue;
      }
      const de = Math.max(d, inner) / r;
      const mode = MODES[A[p + 7]];
      const f = mode === 'none' ? 1 : mode === 'smooth' ? (1 - de * de) * (1 - de * de) : 1 - de;
      if (f <= 0) continue;
      const kind = KINDS[A[p + 6]];
      sum += base * f * (DAMAGE.resist[mat]?.[kind] ?? 1);
    }
    return sum;
  }
}

/** D03's structure behind a handle (register() hands out the Structure itself). */
export const structureOf = (h: StructureHandle): Structure => h as unknown as Structure;

/** Segment i as it is now → a memory record, null when it is untouched. A piece still in the air is laid down
 * (ga / gb = the ground under its two ends). */
export function saveSegment(st: Structure, i: number, kind: number, r0: number, r1: number, hp: number, ox: number, oz: number, ga: number, gb: number): Saved | null {
  const s = st.state[i];
  const full = st.spec.segments[i].hp;
  const up = (s === S_INTACT || s === S_DOOMED) && hp > 0; // (hp 0 = its break was queued for the next step)
  if (up && !(hp < full)) return null;
  if (s === S_FALLING) layDown(st, i, ga, gb);
  const o = i * 4;
  return {
    kind, r0, r1, hp,
    rx: st.rx[i] + ox, ry: st.ry[i], rz: st.rz[i] + oz,
    state: up ? S_INTACT : s === S_FALLING || s === S_LANDED ? S_LANDED : S_BROKEN,
    x: st.px[i] + ox, y: st.py[i], z: st.pz[i] + oz,
    q: [st.pq[o], st.pq[o + 1], st.pq[o + 2], st.pq[o + 3]],
  };
}

/** The current pose of segment i becomes "fallen": flat on the ground below its rest place, following its slope. */
export function layDown(st: Structure, i: number, ga: number, gb: number): void {
  const o = i * 4;
  _q.set(st.rq[o], st.rq[o + 1], st.rq[o + 2], st.rq[o + 3]);
  _c.set(0, 0, 1).applyQuaternion(_q);
  const yaw = Math.atan2(_c.x, _c.z), L = st.hz[i];
  const slope = Math.max(-0.6, Math.min(0.6, Math.atan2(gb - ga, 2 * L)));
  // (a few degrees of disorder, the same ones every time)
  const j = Math.sin(st.rx[i] * 0.013 + i * 2.4) * 0.07;
  _qy.setFromAxisAngle(UP, yaw + j);
  _qx.setFromAxisAngle(RIGHT, -slope);
  _q.copy(_qy).multiply(_qx);
  st.px[i] = st.rx[i];
  st.pz[i] = st.rz[i];
  st.py[i] = Math.min(st.ry[i], (ga + gb) / 2 + st.hy[i] - 0.15);
  st.pq[o] = _q.x;
  st.pq[o + 1] = _q.y;
  st.pq[o + 2] = _q.z;
  st.pq[o + 3] = _q.w;
}

/** Which standing segments lose their support with the current states (D03's solve, no motion): marks them S_FALLING. */
export function unsupported(st: Structure, out: number[]): void {
  let again = true;
  while (again) {
    again = false;
    for (let b = 0; b < st.n; b++) {
      if (st.state[b] !== S_INTACT || st.inOff[b] === st.inOff[b + 1]) continue;
      let sup = 0;
      for (let k = st.inOff[b]; k < st.inOff[b + 1]; k++) {
        const l = st.inL[k], a = st.la[l];
        if (a < 0 || st.state[a] === S_INTACT) sup += st.ls[l];
      }
      if (sup >= COLLAPSE.supportFail) continue;
      st.state[b] = S_FALLING;
      out.push(b);
      again = true;
    }
  }
}

/** After states / poses were set by hand: D03's counters, landed bounds and the owner's colliders agree again. */
export function recount(st: Structure): void {
  st.nOff = 0;
  st.landed = 0;
  st.lmin.set(Infinity, 0, Infinity);
  st.lmax.set(-Infinity, 0, -Infinity);
  for (let i = 0; i < st.n; i++) {
    if (st.state[i] === S_INTACT) continue;
    st.nOff++;
    st.setColliders(i, false);
    if (st.state[i] !== S_LANDED) continue;
    st.landed++;
    aabbHalf(st.pq, i * 4, st.hx[i], st.hy[i], st.hz[i], _h);
    st.lmin.x = Math.min(st.lmin.x, st.px[i] - _h.x);
    st.lmin.z = Math.min(st.lmin.z, st.pz[i] - _h.z);
    st.lmax.x = Math.max(st.lmax.x, st.px[i] + _h.x);
    st.lmax.z = Math.max(st.lmax.z, st.pz[i] + _h.z);
  }
}
