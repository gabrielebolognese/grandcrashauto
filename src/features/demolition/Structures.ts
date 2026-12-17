import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { reportError } from '../../core/debugOverlay';
import { len3 } from '../../core/math';
import type { Destructible } from '../damage/Destructible';
import type { DestructibleHandle, DestructibleKind } from '../damage/types';
import { WallSystem } from '../biome-mega/walls';
import { Arcologies } from '../biome-mega/arcology';
import { MC } from '../biome-mega/config';
import { DEMO } from './config';
import type { DemoRender } from './Render';

/**
 * D07 · structure charges (ask from T4 / B19). Demolition charges on any D01 structure that is not a D02 building:
 * the great wall panels (WallSystem), the arcology tiers (Arcologies, one D01 part per tier), and every other
 * 'structure' / 'wonder' destructible (bridges, cranes, lighthouses, wonders…). A charge is pinned in its handle's
 * yawed frame (+ an ABSOLUTE fallback), joins D07's ALT preview / arm / countdown, and fires as one directed D01 hit
 * `{ target, part }`: the structure falls / pancakes by its OWN hp (D07 never invents physics). Charges on one
 * handle + part are one group; groups fire 0.35 s apart (bottom tiers first).
 */

export type StructKind = 'wall' | 'arcology' | 'structure';
export const STRUCT_KINDS: readonly DestructibleKind[] = ['structure', 'wonder'];
export const STRUCT_CAP = 48;

export class SCharge {
  h: Destructible | null = null;
  owner: unknown = undefined;
  kind: StructKind = 'structure';
  hid = 0;
  part = -1;
  /** In the handle's yawed frame, from its centre (m). */
  lx = 0;
  ly = 0;
  lz = 0;
  nx = 0;
  ny = 0;
  nz = 0;
  /** ABSOLUTE last known position / world normal (fallback while the handle is unregistered). */
  ax = 0;
  ay = 0;
  az = 0;
  wx = 0;
  wy = 0;
  wz = 1;
  born = 0;
  blink = 0;
  fired = 0;
  group = -1;
  rebindT = 0;
}

interface Group {
  h: Destructible | null;
  owner: unknown;
  kind: StructKind;
  part: number;
  n: number;
  t: number;
  fired: boolean;
  label: string;
  verdict: string;
  falls: boolean;
}

export interface StructHost {
  pop(p: THREE.Vector3, n: THREE.Vector3): void;
  crack(n: number, d: number): void;
  banner(title: string, sub: string, seconds: number): void;
  rt(): number;
}

const _p = new THREE.Vector3();
const _n = new THREE.Vector3();
const _u = new THREE.Vector3();
const _q = new THREE.Vector3();
const _dir = new THREE.Vector3();
const _vel = new THREE.Vector3();
const _found: DestructibleHandle[] = [];
const _box = { cx: 0, cy: 0, cz: 0, hx: 1, hy: 1, hz: 1, sphere: false };

function kindOf(h: DestructibleHandle): StructKind {
  const o = h.spec.owner;
  return o instanceof WallSystem ? 'wall' : o instanceof Arcologies ? 'arcology' : 'structure';
}

/** Can D07 wire this handle as a structure (not a D02 lot: the caller checks those first)? */
export function structEligible(h: DestructibleHandle | null | undefined): h is Destructible {
  return !!h && !h.dead && STRUCT_KINDS.includes(h.spec.kind) && (h as Destructible).registered !== false;
}

export function labelOf(kind: StructKind, part: number, h: DestructibleHandle | null): string {
  if (kind === 'wall') return 'WALL PANEL';
  if (kind === 'arcology') return `ARCOLOGY · TIER ${part + 1}`;
  return h?.spec.kind === 'wonder' ? 'WONDER' : 'STRUCTURE';
}

export class StructCharges {
  readonly list: SCharge[] = [];
  private pool: SCharge[] = [];
  private groups: Group[] = [];
  private nGroups = 0;
  /** Aimed structure (crosshair probe). */
  readonly hover = { on: false, h: null as Destructible | null, part: -1, kind: 'structure' as StructKind, p: new THREE.Vector3() };
  /** Bumps on every change the HUD shows (hover, charges, preview). */
  ver = 0;
  private t0 = 0;
  private lastFire = -9;
  private verdictVer = -1;
  private verdictText = '';
  private verdictFalls = false;

  constructor(private ctx: GameContext, private host: StructHost) {
    for (let i = 0; i < STRUCT_CAP; i++) {
      this.groups.push({ h: null, owner: undefined, kind: 'structure', part: -1, n: 0, t: 0, fired: false, label: '', verdict: '', falls: false });
    }
  }

  get n(): number {
    return this.list.length;
  }

  // ─────────────────────────────── geometry ───────────────────────────────
  /** The box (in the handle's yawed frame, from its centre) that `part` (or the whole) occupies. */
  private boxOf(h: Destructible, part: number): typeof _box {
    const b = _box;
    b.sphere = false;
    const parts = h.spec.parts;
    if (part >= 0 && parts && parts[part]) {
      const pp = parts[part];
      b.cx = pp.offset.x;
      b.cy = pp.offset.y;
      b.cz = pp.offset.z;
      b.hx = pp.half.x;
      b.hy = pp.half.y;
      b.hz = pp.half.z;
    } else if (h.isBox) {
      b.cx = b.cy = b.cz = 0;
      b.hx = h.hx;
      b.hy = h.hy;
      b.hz = h.hz;
    } else {
      b.cx = b.cy = b.cz = 0;
      b.hx = b.hy = b.hz = h.r;
      b.sphere = true;
    }
    b.hx = Math.max(0.1, b.hx);
    b.hy = Math.max(0.1, b.hy);
    b.hz = Math.max(0.1, b.hz);
    return b;
  }

  /** Pin c on h / part at the LOCAL point p, snapped onto the nearest face (outward normal). */
  private pin(c: SCharge, h: Destructible, part: number, p: THREE.Vector3): void {
    const o = this.ctx.origin.offset;
    const cx = h.ax - o.x, cy = h.ay, cz = h.az - o.z;
    const dx = p.x - cx, dy = p.y - cy, dz = p.z - cz;
    let lx = h.cos * dx - h.sin * dz, ly = dy, lz = h.sin * dx + h.cos * dz;
    const b = this.boxOf(h, part);
    const off = 0.08;
    let nx = 0, ny = 0, nz = 0;
    if (b.sphere) {
      const l = len3(lx, ly, lz);
      if (l < 1e-3) {
        nx = 1;
      } else {
        nx = lx / l;
        ny = ly / l;
        nz = lz / l;
      }
      lx = nx * (b.hx + off);
      ly = ny * (b.hx + off);
      lz = nz * (b.hx + off);
    } else {
      const rx = lx - b.cx, ry = ly - b.cy, rz = lz - b.cz;
      const fx = Math.abs(rx) / b.hx, fy = Math.abs(ry) / b.hy, fz = Math.abs(rz) / b.hz;
      const clx = Math.max(-b.hx * 0.98, Math.min(b.hx * 0.98, rx));
      const cly = Math.max(-b.hy * 0.98, Math.min(b.hy * 0.98, ry));
      const clz = Math.max(-b.hz * 0.98, Math.min(b.hz * 0.98, rz));
      if (fx >= fy && fx >= fz) {
        nx = rx >= 0 ? 1 : -1;
        lx = b.cx + nx * (b.hx + off);
        ly = b.cy + cly;
        lz = b.cz + clz;
      } else if (fz >= fy) {
        nz = rz >= 0 ? 1 : -1;
        lx = b.cx + clx;
        ly = b.cy + cly;
        lz = b.cz + nz * (b.hz + off);
      } else {
        ny = ry >= 0 ? 1 : -1;
        lx = b.cx + clx;
        ly = b.cy + ny * (b.hy + off);
        lz = b.cz + clz;
      }
    }
    c.h = h;
    c.owner = h.spec.owner;
    c.kind = kindOf(h);
    c.hid = h.id;
    c.part = part;
    c.lx = lx;
    c.ly = ly;
    c.lz = lz;
    c.nx = nx;
    c.ny = ny;
    c.nz = nz;
    this.syncAbs(c);
  }

  /** Refresh c's ABSOLUTE fallback from its live handle. */
  private syncAbs(c: SCharge): void {
    const h = c.h;
    if (!h || !h.registered || h.dead) return;
    c.ax = h.ax + c.lx * h.cos + c.lz * h.sin;
    c.ay = h.ay + c.ly;
    c.az = h.az - c.lx * h.sin + c.lz * h.cos;
    c.wx = c.nx * h.cos + c.nz * h.sin;
    c.wy = c.ny;
    c.wz = -c.nx * h.sin + c.nz * h.cos;
  }

  /** LOCAL position + outward normal of charge c (follows its handle while it is registered). */
  pose(c: SCharge, p: THREE.Vector3, n: THREE.Vector3): void {
    this.syncAbs(c);
    const o = this.ctx.origin.offset;
    p.set(c.ax - o.x, c.ay, c.az - o.z);
    n.set(c.wx, c.wy, c.wz);
  }

  /** A handle that went away (the player left, the owner rebuilt it): find its successor by owner at the point. */
  private rebind(c: SCharge, now: number): void {
    const h = c.h;
    if (h && h.registered && !h.dead) return;
    if (now - c.rebindT < 1) return;
    c.rebindT = now;
    const dmg = this.ctx.damage;
    if (!dmg) return;
    const o = this.ctx.origin.offset;
    _q.set(c.ax - o.x, c.ay, c.az - o.z);
    const m = dmg.query(_q, 1.5, _found, STRUCT_KINDS);
    for (let i = 0; i < m; i++) {
      const f = _found[i] as Destructible;
      if (f.dead || f.spec.owner !== c.owner) continue;
      if (c.part >= 0 && !(f.spec.parts && c.part < f.spec.parts.length)) continue;
      // re-pin from the absolute point (same face)
      _p.set(c.ax - o.x - c.wx * 0.2, c.ay - c.wy * 0.2, c.az - o.z - c.wz * 0.2);
      this.pin(c, f, c.part, _p);
      break;
    }
    _found.length = 0;
  }

  // ─────────────────────────────── aim / place ───────────────────────────────
  setHover(h: Destructible | null, part: number, p?: THREE.Vector3): void {
    const hv = this.hover;
    const on = !!h;
    hv.on = on;
    hv.h = h;
    hv.part = part;
    if (h) {
      hv.kind = kindOf(h);
      if (p) hv.p.copy(p);
    }
  }

  private seenOn = false;
  private seenH: Destructible | null = null;
  private seenPart = -2;
  /** Once per frame (HUD): bump `ver` when the aimed structure changed since the last call (aim() re-probes it at 15 Hz). */
  commitHover(): void {
    const hv = this.hover;
    if (hv.on === this.seenOn && hv.h === this.seenH && hv.part === this.seenPart) return;
    this.seenOn = hv.on;
    this.seenH = hv.h;
    this.seenPart = hv.part;
    this.ver++;
  }

  /** Charges on h (+ part), -1 part = all of h. */
  countOn(h: DestructibleHandle | null, part = -1): number {
    if (!h) return 0;
    let k = 0;
    for (const c of this.list) if (c.h === h && (part < 0 || c.part === part)) k++;
    return k;
  }

  /** Add a charge at a LOCAL point on h / part. Report ('error: …' on failure). */
  add(h: Destructible, part: number, p: THREE.Vector3, now: number, totalOthers: number): string {
    if (this.list.length >= STRUCT_CAP) return `error: ${STRUCT_CAP} structure charges is the limit`;
    if (totalOthers + this.list.length >= Math.max(1, Math.round(DEMO.maxTotal))) return `error: ${Math.round(DEMO.maxTotal)} charges is the limit`;
    const c = this.pool.pop() ?? new SCharge();
    this.pin(c, h, part, p);
    c.born = now;
    c.blink = Math.random();
    c.fired = 0;
    c.group = -1;
    c.rebindT = 0;
    this.list.push(c);
    this.ver++;
    return 'ok';
  }

  /** FIRE on the aimed structure: a charge within 1.5 × size of the aim point is removed, else one is added. */
  placeHover(now: number, totalOthers: number): string {
    const hv = this.hover;
    if (!hv.on || !hv.h) return 'error: aim at a structure';
    const o = this.ctx.origin.offset;
    const r = Math.max(1, DEMO.structure.size * 1.5);
    for (let i = 0; i < this.list.length; i++) {
      const c = this.list[i];
      if (c.h !== hv.h || c.part !== hv.part) continue;
      if (len3(c.ax - o.x - hv.p.x, c.ay - hv.p.y, c.az - o.z - hv.p.z) < r) {
        this.removeAt(i);
        return 'removed';
      }
    }
    return this.add(hv.h, hv.part, hv.p, now, totalOthers);
  }

  removeAt(i: number): void {
    const c = this.list[i];
    if (!c) return;
    this.list.splice(i, 1); // order kept: runs of one handle stay together (det cord daisy chain)
    c.h = null;
    c.owner = undefined;
    this.pool.push(c);
    this.ver++;
  }

  clear(): number {
    const n = this.list.length;
    while (this.list.length) this.removeAt(this.list.length - 1);
    this.nGroups = 0;
    this.ver++;
    return n;
  }

  /** Remove the charges within r m of a LOCAL point (restoreAll near). */
  clearNear(p: THREE.Vector3, r: number): void {
    const o = this.ctx.origin.offset;
    for (let i = this.list.length - 1; i >= 0; i--) {
      const c = this.list[i];
      if (len3(c.ax - o.x - p.x, 0, c.az - o.z - p.z) <= r) this.removeAt(i);
    }
  }

  /**
   * Auto-wire h (+ part): n charges spread over the face toward the focus (walls: at the base, where they count
   * baseMul; tiers: mid height). Returns how many were placed.
   */
  wire(h: Destructible, part: number, n: number, focus: THREE.Vector3, totalOthers: number): number {
    const now = this.host.rt();
    const o = this.ctx.origin.offset;
    const b = this.boxOf(h, part);
    const cx = h.ax - o.x, cy = h.ay, cz = h.az - o.z;
    // focus in the handle frame
    const dx = focus.x - cx, dz = focus.z - cz;
    const fx = h.cos * dx - h.sin * dz - b.cx, fz = h.sin * dx + h.cos * dz - b.cz;
    const alongX = Math.abs(fz) / b.hz >= Math.abs(fx) / b.hx; // facing a ±Z face → spread along X
    const kind = kindOf(h);
    let placed = 0;
    for (let k = 0; k < n; k++) {
      const u = n === 1 ? 0 : -0.8 + (1.6 * k) / (n - 1);
      let lx: number, lz: number;
      if (b.sphere) {
        const a = Math.atan2(fx, fz) + u * 1.2;
        lx = Math.sin(a) * b.hx * 2;
        lz = Math.cos(a) * b.hx * 2;
      } else if (alongX) {
        lx = b.cx + u * b.hx;
        lz = b.cz + (fz >= 0 ? 1 : -1) * (b.hz + 1);
      } else {
        lx = b.cx + (fx >= 0 ? 1 : -1) * (b.hx + 1);
        lz = b.cz + u * b.hz;
      }
      // the point (LOCAL world) a little outside the face
      const wx = cx + lx * h.cos + lz * h.sin, wz = cz - lx * h.sin + lz * h.cos;
      let wy: number;
      if (kind === 'arcology') wy = cy + b.cy;
      else {
        let gy = cy + b.cy - b.hy;
        try {
          const g = this.ctx.world.groundHeightAt(wx, wz);
          if (Number.isFinite(g)) gy = Math.max(gy, g);
        } catch {
          /* world */
        }
        wy = Math.min(cy + b.cy + b.hy * 0.9, gy + Math.max(1.5, DEMO.structure.size));
      }
      _p.set(wx, wy, wz);
      if (this.add(h, part, _p, now + k * 0.06, totalOthers).startsWith('error')) break;
      placed++;
    }
    return placed;
  }

  // ─────────────────────────────── prediction ───────────────────────────────
  /** Damage of one charge c on its own target (D01 rules: concrete explosion resist 1; wall base × baseMul). */
  private amountOf(c: SCharge): number {
    let a = Math.max(0, DEMO.structure.damage);
    if (c.kind === 'wall' && c.h) {
      const b = this.boxOf(c.h, -1);
      if (c.ly < -b.hy + 0.2 * 2 * b.hy) a *= Math.max(1, MC.hp > 0 ? MC.baseMul : 1);
    }
    return a;
  }

  /** What the charges on h / part do (their owner's hp: the wall's MC.hp, an arcology tier's, the D01 part / handle). */
  private verdictOf(h: Destructible | null, kind: StructKind, part: number, out: Group): void {
    let sum = 0, per = 0, k = 0;
    for (const c of this.list) {
      if (c.h !== h || c.part !== part) continue;
      const a = this.amountOf(c);
      sum += a;
      per = Math.max(per, a);
      k++;
    }
    let hp = Infinity;
    if (kind === 'wall') hp = Math.max(1, MC.hp);
    else if (kind === 'arcology') hp = Math.max(1, DEMO.structure.arcoTierHp);
    else if (h) {
      const ph = part >= 0 && h.partHp ? h.partHp[part] : NaN;
      hp = Number.isFinite(ph) ? ph : h.hp;
    }
    out.n = k;
    if (!Number.isFinite(hp)) {
      out.falls = true;
      out.verdict = 'BLAST · its owner decides';
      return;
    }
    out.falls = sum >= hp;
    const need = per > 0 ? Math.ceil(hp / per) : 0;
    if (kind === 'wall') out.verdict = out.falls ? 'PANEL FALLS ✔ · 2 km of wall coming down' : `cracks ${Math.round((100 * sum) / hp)} % · ${need - k} more at the base`;
    else if (kind === 'arcology') out.verdict = out.falls ? `TIER ${part + 1} PANCAKES ✔ · the stack rides down` : `cracks ${Math.round((100 * sum) / hp)} % · ${need - k} more on this tier`;
    else out.verdict = out.falls ? 'BLOWN ✔' : `damaged ${Math.round((100 * sum) / hp)} % · ${need - k} more`;
  }

  private tmpG: Group = { h: null, owner: undefined, kind: 'structure', part: -1, n: 0, t: 0, fired: false, label: '', verdict: '', falls: false };

  /** The prediction line for the hovered (or last wired) structure; '' = none. Cached by ver. */
  verdictLine(): string {
    if (this.verdictVer === this.ver) return this.verdictText;
    this.verdictVer = this.ver;
    let h: Destructible | null = null, part = -1, kind: StructKind = 'structure';
    if (this.hover.on && this.countOn(this.hover.h, this.hover.part) > 0) {
      h = this.hover.h;
      part = this.hover.part;
      kind = this.hover.kind;
    } else if (this.list.length) {
      const c = this.list[this.list.length - 1];
      h = c.h;
      part = c.part;
      kind = c.kind;
    } else {
      this.verdictText = '';
      return '';
    }
    this.verdictOf(h, kind, part, this.tmpG);
    this.verdictFalls = this.tmpG.falls;
    this.verdictText = `${labelOf(kind, part, h)} · ${this.tmpG.n} charges → ${this.tmpG.verdict}`;
    return this.verdictText;
  }

  get verdictOk(): boolean {
    this.verdictLine();
    return this.verdictFalls;
  }

  /** How many charges h / part needs to come down (prediction; 4 when unknown). */
  needed(h: Destructible, part: number): number {
    const kind = kindOf(h);
    const c = this.pool.pop() ?? new SCharge();
    this.pin(c, h, part, _q.set(h.ax - this.ctx.origin.offset.x, h.ay - (h.isBox ? h.hy : h.r), h.az - this.ctx.origin.offset.z));
    const per = Math.max(1, this.amountOf(c));
    c.h = null;
    this.pool.push(c);
    let hp = 4 * per;
    if (kind === 'wall') hp = MC.hp;
    else if (kind === 'arcology') hp = DEMO.structure.arcoTierHp;
    else {
      const ph = part >= 0 && h.partHp ? h.partHp[part] : NaN;
      const v = Number.isFinite(ph) ? ph : h.hp;
      if (Number.isFinite(v)) hp = v;
    }
    return Math.max(1, Math.ceil(hp / per));
  }

  // ─────────────────────────────── sequence ───────────────────────────────
  /** Group the charges (handle + part), order them (owner, tier ascending), start t0 game s into the live phase. */
  arm(t0: number): number {
    this.t0 = t0;
    this.nGroups = 0;
    for (const c of this.list) {
      c.fired = 0;
      c.group = -1;
    }
    for (const c of this.list) {
      if (c.group >= 0) continue;
      if (this.nGroups >= this.groups.length) break;
      const gi = this.nGroups++;
      const g = this.groups[gi];
      g.h = c.h;
      g.owner = c.owner;
      g.kind = c.kind;
      g.part = c.part;
      g.fired = false;
      g.label = labelOf(c.kind, c.part, c.h);
      for (const d of this.list) if (d.group < 0 && d.h === c.h && d.owner === c.owner && d.part === c.part) d.group = gi;
      this.verdictOf(g.h, g.kind, g.part, g);
    }
    // order: by owner object, then tier / part ascending (bottom first). Insertion sort on the small group list.
    const G = this.groups;
    const ids: number[] = [];
    for (let i = 0; i < this.nGroups; i++) ids.push(i);
    const own = (g: Group) => (g.h ? g.h.id : 1e9);
    ids.sort((a, b) => own(G[a]) - own(G[b]) || G[a].part - G[b].part);
    const step = Math.max(0.05, DEMO.structure.groupStep);
    for (let k = 0; k < ids.length; k++) G[ids[k]].t = k * step;
    this.lastFire = -9;
    return this.nGroups;
  }

  /** Abort: nothing fired yet stays wired. */
  abort(): void {
    this.nGroups = 0;
    for (const c of this.list) c.group = -1;
  }

  /** The first group's ABSOLUTE centre (director shot) → out LOCAL; false = none. */
  focusOf(out: THREE.Vector3): boolean {
    const c = this.list[0];
    if (!c) return false;
    const o = this.ctx.origin.offset;
    const h = c.h;
    if (h && h.registered) out.set(h.ax - o.x, Math.min(h.ay, c.ay + 40), h.az - o.z);
    else out.set(c.ax - o.x, c.ay, c.az - o.z);
    return true;
  }

  /** Live phase: fire the groups whose time came; returns 1 while anything is still to fire / settle. */
  step(liveT: number): number {
    if (!this.nGroups) return 0;
    let pending = 0;
    for (let gi = 0; gi < this.nGroups; gi++) {
      const g = this.groups[gi];
      if (g.fired) continue;
      if (liveT >= this.t0 + g.t) {
        g.fired = true;
        this.fireGroup(gi, g);
        this.lastFire = liveT;
      } else pending++;
    }
    if (pending > 0 || liveT - this.lastFire < 2.5) return 1;
    // done: fired charges leave
    for (let i = this.list.length - 1; i >= 0; i--) if (this.list[i].fired) this.removeAt(i);
    this.nGroups = 0;
    return 0;
  }

  private fireGroup(gi: number, g: Group): void {
    const dmg = this.ctx.damage;
    const S = DEMO.structure;
    const now = this.host.rt();
    const lvl = this.ctx.quality?.level ?? 'medium';
    const maxPops = Math.max(1, DEMO.pops[lvl] ?? 6);
    const chunks = lvl === 'low' ? 2 : lvl === 'high' ? 6 : 4;
    let n = 0, sx = 0, sy = 0, sz = 0, pops = 0;
    for (const c of this.list) {
      if (c.group !== gi || c.fired) continue;
      c.fired = 1;
      this.rebind(c, now + 99);
      this.pose(c, _p, _n);
      const h = c.h && c.h.registered && !c.h.dead ? c.h : null;
      if (dmg) {
        try {
          dmg.apply({
            position: _p, radius: S.radius, impulse: S.impulse, damage: S.damage, kind: 'explosion',
            target: h ?? undefined, part: h && c.part >= 0 ? c.part : undefined,
            normal: _n, dir: _dir.copy(_n).negate(), source: 'demolition.charge', falloff: 'linear',
          });
        } catch (err) {
          reportError('[demolition] structure charge apply failed', err);
        }
        try {
          // chunks of the structure blown out of the face
          _vel.copy(_n).multiplyScalar(9);
          dmg.debris.burst(_p, { count: chunks, size: Math.max(0.6, S.size * 0.45), look: 'concrete', speed: 12, velocity: _vel, hot: 0.4 });
        } catch {
          /* debris */
        }
      }
      if (pops < maxPops) {
        pops++;
        this.host.pop(_p, _n);
      }
      n++;
      sx += _p.x;
      sy += _p.y;
      sz += _p.z;
    }
    if (!n) return;
    sx /= n;
    sy /= n;
    sz /= n;
    _q.set(sx, sy, sz);
    const fx = this.ctx.fx;
    try {
      fx.explosionEx?.({ position: _q, radius: Math.max(2, S.fireball) * Math.min(2, 0.7 + n * 0.15), kind: 'secondary', nearSurface: 'ground', light: true });
    } catch {
      /* fx */
    }
    const cam = this.ctx.engine.camera.position;
    const d = len3(cam.x - sx, cam.y - sy, cam.z - sz);
    this.host.crack(n, d);
    if (d < 400) {
      try {
        this.ctx.cameraRig.shake(Math.min(0.4, 0.1 + n * 0.03) * (1 - d / 400), 0.3);
      } catch {
        /* rig */
      }
    }
    this.host.banner(g.label, g.verdict, 3);
    this.ctx.events.emit('demolition', { phase: 'detonate', lotId: -1, count: n, outcome: g.falls ? 'STRUCTURE' : 'DAMAGE', position: _q.clone() });
    if (g.falls) {
      this.ctx.events.emit('bigMoment', { position: _q.clone(), score: g.kind === 'structure' ? 1.4 : 2.2, kind: 'demolition.structure', radius: 60 });
    }
  }

  // ─────────────────────────────── draw ───────────────────────────────
  /** Charges (instanced, shared with D07's), det cord daisy-chain per group, outline of the aimed / wired boxes. */
  draw(R: DemoRender, rate: number, showOutlines: boolean, cap: number): void {
    const cam = this.ctx.engine.camera.position;
    const now = this.host.rt();
    const sc = Math.max(0.1, DEMO.structure.size);
    let prevH: Destructible | null = null, prevPart = -2;
    let px = 0, py = 0, pz = 0;
    let outlined = 0;
    // charges whose structure died before their turn went with it
    if (!this.nGroups) for (let i = this.list.length - 1; i >= 0; i--) if (this.list[i].h?.dead) this.removeAt(i);
    for (const c of this.list) {
      if (c.fired) continue;
      this.rebind(c, now);
      if (c.h && c.h.dead) continue;
      this.pose(c, _p, _n);
      if (len3(_p.x - cam.x, _p.y - cam.y, _p.z - cam.z) > 1500) continue;
      if (R.nCharges >= cap) break;
      if (Math.abs(_n.y) > 0.9) _u.set(c.h?.sin ?? 0, 0, c.h?.cos ?? 1);
      else _u.set(0, 1, 0);
      const age = now - c.born;
      const pop = age >= 0.25 ? 1 : age <= 0 ? 0.05 : (Math.sin((age / 0.25) * 2.2) / Math.sin(2.2)) * (1 + 0.25 * (1 - age / 0.25));
      R.addCharge(_p, _n, _u, sc * Math.max(0.05, pop), c.blink, rate);
      if (c.h === prevH && c.part === prevPart) {
        // det cord to the previous charge of the same run
        R.seg(px, py, pz, _p.x, _p.y, _p.z, 0.95, 0.85, 0.2);
      } else {
        // a run starts: the cord down the face toward the ground
        R.seg(_p.x, _p.y, _p.z, _p.x + _n.x * 0.3, _p.y - 3, _p.z + _n.z * 0.3, 0.95, 0.85, 0.2);
        if (showOutlines && c.h && c.h.registered && outlined < 6) {
          outlined++;
          this.outline(R, c.h, c.part, 1, 0.3, 0.2);
        }
      }
      prevH = c.h;
      prevPart = c.part;
      px = _p.x;
      py = _p.y;
      pz = _p.z;
    }
    const hv = this.hover;
    if (showOutlines && hv.on && hv.h && hv.h.registered && !hv.h.dead) {
      const k = 0.6 + 0.4 * Math.sin(now * 6);
      this.outline(R, hv.h, hv.part, 1, 0.75 * k + 0.25, 0.3 * k);
      // the snap point: a small cross on the face
      const p = hv.p;
      R.seg(p.x - 1.2, p.y, p.z, p.x + 1.2, p.y, p.z, 1, 1, 1);
      R.seg(p.x, p.y - 1.2, p.z, p.x, p.y + 1.2, p.z, 1, 1, 1);
      R.seg(p.x, p.y, p.z - 1.2, p.x, p.y, p.z + 1.2, 1, 1, 1);
    }
  }

  /** The 12 edges of h's (part's) box. */
  private outline(R: DemoRender, h: Destructible, part: number, r: number, g: number, b: number): void {
    const B = this.boxOf(h, part);
    const o = this.ctx.origin.offset;
    const cx = h.ax - o.x, cy = h.ay, cz = h.az - o.z;
    const co = h.cos, si = h.sin;
    const bx = B.cx, by = B.cy, bz = B.cz, hx = B.hx, hy = B.hy, hz = B.hz;
    // corner k: bits x, y, z
    const X = (k: number) => {
      const lx = bx + (k & 1 ? hx : -hx), lz = bz + (k & 4 ? hz : -hz);
      return cx + lx * co + lz * si;
    };
    const Y = (k: number) => cy + by + (k & 2 ? hy : -hy);
    const Z = (k: number) => {
      const lx = bx + (k & 1 ? hx : -hx), lz = bz + (k & 4 ? hz : -hz);
      return cz - lx * si + lz * co;
    };
    for (let k = 0; k < 8; k++) {
      for (const bit of EDGE_BITS) {
        if (k & bit) continue;
        const j = k | bit;
        R.seg(X(k), Y(k), Z(k), X(j), Y(j), Z(j), r, g, b);
      }
    }
  }

  json(): Record<string, unknown> {
    const out: Record<string, unknown>[] = [];
    const seen = new Set<string>();
    for (const c of this.list) {
      const key = `${c.h?.id ?? 'x'}:${c.part}`;
      if (seen.has(key)) continue;
      seen.add(key);
      this.verdictOf(c.h, c.kind, c.part, this.tmpG);
      out.push({ what: labelOf(c.kind, c.part, c.h), handle: c.h?.id ?? null, part: c.part, charges: this.tmpG.n, predicted: this.tmpG.verdict, falls: this.tmpG.falls });
    }
    return { charges: this.list.length, structures: out, hover: this.hover.on ? labelOf(this.hover.kind, this.hover.part, this.hover.h) : null };
  }
}

const EDGE_BITS = [1, 2, 4];
