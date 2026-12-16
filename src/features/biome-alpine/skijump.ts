import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { LinkDef } from '../collapse/types';
import { ALPINE_SITES, jumpDeck, JUMP_LEN, type SkiJump } from '../../terrain/gen/alpineSites';
import { CFG } from './config';
import { COL, gable, type Plan } from './plan';
import { seg, yawPitch, type ColPlan, type GroundFn, type SegPlan, type StructPlan } from './village';

/**
 * B04 · the car ski jump: gate platform (with the start hut and a red START arch) on a steel tower → 35° in-run → a
 * 170 m transition → the 22° lip, ~276 m of icy deck on trestles down the valley wall. Deck pieces, trestles and the
 * tower are one D03 structure (lose two trestles under a piece and it drops; the tower takes the platform with it).
 * Runtime: the in-run speed assist (≈ 210 km/h at the lip), the take-off slow-mo, the flight judge (distance, height
 * over the ground, the hill record).
 */

const W = ALPINE_SITES.jump.width;
const HW = W / 2;
const DS = 4;
/** Deck pieces (D03 segments) by horizontal distance from the gate. */
const CUTS = [0, 33.2, 74, 115.1, 155, 195, 236, JUMP_LEN];

const dk = [0, 0];
const dk2 = [0, 0];

export interface JumpRt {
  J: SkiJump;
  /** Gate (deck start) LOCAL at build time is anchor + rel; kept ABSOLUTE in J. */
  yaw: number;
}

/** Deck y (ABSOLUTE = LOCAL) at horizontal distance s from the gate. */
export function deckY(J: SkiJump, s: number): number {
  jumpDeck(s, dk);
  return J.gy + dk[0];
}

/**
 * The jump into the plan. `a` = anchor ABSOLUTE (x/y/z), `anchor` = its LOCAL position; `ground(rx, rz)` → anchor-
 * relative ground height. Pushes one StructPlan (tag 'jump').
 */
export function planJump(P: Plan, J: SkiJump, a: { x: number; y: number; z: number }, anchor: THREE.Vector3, ground: GroundFn, low: boolean, out: StructPlan[]): void {
  const k = P.kit;
  const yaw = Math.atan2(J.dx, J.dz);
  const gx = J.gx - a.x, gz = J.gz - a.z, gy = J.gy - a.y;
  const segs: SegPlan[] = [];
  const links: LinkDef[] = [];
  // ── deck pieces
  const pieceIdx: number[] = [];
  for (let p = 0; p + 1 < CUTS.length; p++) {
    const s0 = CUTS[p], s1 = CUTS[p + 1];
    k.at(gx, gy, gz, yaw);
    const cols: ColPlan[] = [];
    for (let s = s0; s < s1 - 1e-6; s += DS) {
      const sb = Math.min(s1, s + DS);
      jumpDeck(s, dk);
      jumpDeck(sb, dk2);
      const ya = dk[0], yb = dk2[0];
      // the icy track with two grooves
      const xs = [-HW, -2.3, -1.5, 1.5, 2.3, HW];
      for (let q = 0; q < 5; q++) {
        const c = q === 1 || q === 3 ? COL.groove : COL.track;
        k.quad(xs[q], ya, s, xs[q], yb, sb, xs[q + 1], yb, sb, xs[q + 1], ya, s, c);
      }
      // slab underside + sides
      k.quad(-HW, ya - 0.8, s, HW, ya - 0.8, s, HW, yb - 0.8, sb, -HW, yb - 0.8, sb, COL.steelDark);
      // side walls (rails), 1.1 m
      for (const sx of [-1, 1]) {
        const xi = sx * HW, xo = sx * (HW + 0.35);
        // windings: the inner face looks at the track, the outer away, the cap up
        if (sx < 0) {
          k.quad(xi, ya, s, xi, ya + 1.1, s, xi, yb + 1.1, sb, xi, yb, sb, COL.steel);
          k.quad(xo, ya - 0.8, s, xo, yb - 0.8, sb, xo, yb + 1.1, sb, xo, ya + 1.1, s, COL.steel);
          k.quad(xi, ya + 1.1, s, xo, ya + 1.1, s, xo, yb + 1.1, sb, xi, yb + 1.1, sb, COL.steelDark);
        } else {
          k.quad(xi, ya, s, xi, yb, sb, xi, yb + 1.1, sb, xi, ya + 1.1, s, COL.steel);
          k.quad(xo, ya - 0.8, s, xo, ya + 1.1, s, xo, yb + 1.1, sb, xo, yb - 0.8, sb, COL.steel);
          k.quad(xi, ya + 1.1, s, xi, yb + 1.1, sb, xo, yb + 1.1, sb, xo, ya + 1.1, s, COL.steelDark);
        }
      }
      // floodlights every 24 m (glow at night)
      if (!low && Math.floor(s / 24) !== Math.floor(sb / 24)) for (const sx of [-1, 1]) k.box(sx * (HW + 0.45), ya + 2.2, s, 0.2, 0.22, 0.3, COL.lamp, 1);
      // the collider of this step: a slab under the surface, at the step's pitch
      const pm = Math.atan2(yb - ya, sb - s);
      const mid = (s + sb) / 2;
      const ym = (ya + yb) / 2;
      const len = Math.sqrt((sb - s) * (sb - s) + (yb - ya) * (yb - ya));
      const lx = Math.sin(yaw) * mid, lz = Math.cos(yaw) * mid;
      const cy = Math.cos(pm) * 0.3;
      cols.push({ hx: HW, hy: 0.3, hz: len / 2 + 0.12, p: new THREE.Vector3(anchor.x + gx + lx + Math.sin(yaw) * Math.sin(pm) * 0.3, anchor.y + gy + ym - cy, anchor.z + gz + lz + Math.cos(yaw) * Math.sin(pm) * 0.3), q: yawPitch(new THREE.Quaternion(), yaw, pm), kind: 'road', mat: 'concrete' });
    }
    // the gate platform: the start hut at the back, the START arch at its front edge
    if (p === 0) {
      k.box(0, 1.75, 3.2, 2.4, 1.75, 2.2, COL.wood[0]);
      k.box(0, 1.9, 5.45, 1.2, 0.6, 0.05, COL.window, 0.6);
      k.push(new THREE.Matrix4().makeTranslation(0, 0, 3.2));
      gable(k, 2.4, 2.2, 3.5, 30, 0.5, 0.2, COL.red, COL.woodDark, COL.wood[0], true);
      k.pop();
      for (const sx of [-1, 1]) k.box(sx * (HW + 0.2), 2.6, 15, 0.18, 2.6, 0.18, COL.steelDark);
      k.box(0, 5.0, 15, HW + 0.4, 0.45, 0.12, COL.red, 0.25);
    }
    k.pop();
    const id = P.piece();
    // the D03 box: the piece's chord
    jumpDeck(s0, dk);
    jumpDeck(s1, dk2);
    const cpitch = Math.atan2(dk2[0] - dk[0], s1 - s0);
    const clen = Math.sqrt((s1 - s0) ** 2 + (dk2[0] - dk[0]) ** 2);
    const ms = (s0 + s1) / 2;
    const S = seg(gx + Math.sin(yaw) * ms, gy + (dk[0] + dk2[0]) / 2 - 0.2, gz + Math.cos(yaw) * ms, HW + 0.4, 1.1, clen / 2, yaw, anchor, [id], clen * W * 900, CFG.jump.hp, 'concrete', 'road', 'concrete');
    yawPitch(S.quat, yaw, cpitch);
    S.cols = cols;
    // rails: one tall box per side along the chord (outside the driving surface)
    for (const sx of [-1, 1]) {
      const rx = sx * (HW + 0.2);
      S.cols.push({ hx: 0.22, hy: 1.4, hz: clen / 2, p: new THREE.Vector3(S.center.x + Math.cos(yaw) * -rx, S.center.y + 0.5, S.center.z - Math.sin(yaw) * -rx), q: S.quat.clone(), kind: 'building', mat: 'metal' });
    }
    pieceIdx.push(segs.length);
    segs.push(S);
  }
  // ── the gate tower under the platform
  const towerSeg = segs.length;
  {
    jumpDeck(8, dk);
    const topY = dk[0] - 0.8;
    let gmin = 1e9;
    const legs: number[] = [];
    for (const sx of [-1, 1]) {
      for (const sz of [2, 14]) {
        const lx = gx + Math.sin(yaw) * sz + Math.cos(yaw) * sx * (HW - 0.4);
        const lz = gz + Math.cos(yaw) * sz - Math.sin(yaw) * sx * (HW - 0.4);
        const g = ground(lx, lz) - gy;
        legs.push(sx, sz, g);
        gmin = Math.min(gmin, g);
      }
    }
    k.at(gx, gy, gz, yaw);
    for (let q = 0; q < 4; q++) {
      const sx = legs[q * 3], sz = legs[q * 3 + 1], g = legs[q * 3 + 2];
      k.beam(sx * (HW - 0.4), g - 1, sz, sx * (HW - 0.4), topY, sz, 0.7, 0.7, COL.steel);
    }
    // bracing every 9 m
    for (let y = topY - 2; y > gmin + 2; y -= 9) {
      for (const sx of [-1, 1]) k.beam(sx * (HW - 0.4), y, 2, sx * (HW - 0.4), y - 7, 14, 0.25, 0.25, COL.steelDark);
      k.beam(-(HW - 0.4), y, 2, HW - 0.4, y - 7, 2, 0.25, 0.25, COL.steelDark);
      k.beam(-(HW - 0.4), y - 7, 14, HW - 0.4, y, 14, 0.25, 0.25, COL.steelDark);
    }
    k.pop();
    const id = P.piece();
    const h = topY - gmin;
    if (h > 1.5) {
      const S = seg(gx + Math.sin(yaw) * 8, gy + gmin + h / 2, gz + Math.cos(yaw) * 8, HW, h / 2, 7, yaw, anchor, [id], h * 2000, CFG.jump.trestleHp * 1.5, 'metal', 'building', 'metal');
      segs.push(S);
      links.push({ a: -1, b: towerSeg, strength: 1 });
      links.push({ a: towerSeg, b: pieceIdx[0], strength: 0.9 });
    } else {
      // the platform sits on the ground
      if (id >= 0) segs[pieceIdx[0]].ids.push(id);
      links.push({ a: -1, b: pieceIdx[0], strength: 1 });
    }
  }
  // ── trestles every 18 m (where the deck stands above the ground)
  const under: number[][] = pieceIdx.map(() => []);
  for (let s = 26; s < JUMP_LEN - 4; s += 18) {
    jumpDeck(s, dk);
    const top = dk[0] - 0.8;
    const lx0 = gx + Math.sin(yaw) * s, lz0 = gz + Math.cos(yaw) * s;
    const gl = ground(lx0 + Math.cos(yaw) * -3.4, lz0 - Math.sin(yaw) * -3.4) - gy;
    const gr = ground(lx0 + Math.cos(yaw) * 3.4, lz0 - Math.sin(yaw) * 3.4) - gy;
    const h = top - Math.min(gl, gr);
    if (h < 1.2) continue;
    k.at(gx, gy, gz, yaw);
    k.beam(-3.4, gl - 1, s, -3.4, top, s, 0.55, 0.55, COL.steel);
    k.beam(3.4, gr - 1, s, 3.4, top, s, 0.55, 0.55, COL.steel);
    for (let y = top - 1; y > Math.max(gl, gr) + 1.5; y -= 7) {
      k.beam(-3.4, y, s, 3.4, y - 5, s, 0.2, 0.2, COL.steelDark);
      k.beam(-3.4, y - 5, s, 3.4, y, s, 0.2, 0.2, COL.steelDark);
    }
    k.pop();
    const id = P.piece();
    const t = segs.length;
    const S = seg(lx0, gy + Math.min(gl, gr) + h / 2, lz0, 3.8, h / 2, 0.5, yaw, anchor, [id], h * 900, CFG.jump.trestleHp, 'metal', 'building', 'metal');
    segs.push(S);
    links.push({ a: -1, b: t, strength: 1 });
    let pi = 0;
    while (pi + 2 < CUTS.length && s > CUTS[pi + 1]) pi++;
    under[pi].push(t);
  }
  // the landing hill's distance lines: posts + boards on both sides every 50 m from the lip (the 300 m line red)
  if (!low) {
    const lx0 = J.lx - a.x, lz0 = J.lz - a.z;
    for (let d = 100; d <= 350; d += 50) {
      for (const sx of [-1, 1]) {
        const x = lx0 + J.dx * d + J.dz * sx * 19, z = lz0 + J.dz * d - J.dx * sx * 19;
        const y = ground(x, z);
        const c = d === 300 ? COL.red : d === 250 ? 0x2e9a5a : 0x2a4f9e;
        k.box(x, y + 1.6, z, 0.12, 1.6, 0.12, COL.steelDark);
        k.box(x, y + 3.4, z, 0.08, 0.55, 1.4, c, d === 300 ? 0.5 : 0.15, yaw);
      }
    }
    P.piece();
  }
  // deck pieces: their trestles share the load, neighbours hold 0.2 each, pieces with nothing under them rest on the ground
  for (let p = 0; p < pieceIdx.length; p++) {
    const tr = under[p];
    const b = pieceIdx[p];
    if (tr.length) for (const t of tr) links.push({ a: t, b, strength: 0.8 / tr.length });
    else if (p > 0) links.push({ a: -1, b, strength: 0.8 });
    if (p > 0) links.push({ a: pieceIdx[p - 1], b, strength: 0.2 });
    if (p + 1 < pieceIdx.length) links.push({ a: pieceIdx[p + 1], b, strength: 0.2 });
  }
  out.push({ name: 'ski jump', kind: 'bridge', tag: 'jump', idx: -1, segs, links, stageDelay: [0.2, 1.4] });
}

// ─────────────────────────────── runtime ───────────────────────────────

const _p = new THREE.Vector3();
const _rt = { x: 0, y: 0, z: 0 };
const _rv = { x: 0, y: 0, z: 0 };

/** The in-run assist + the flight judge of the active resort's jump. */
export class JumpJudge {
  /** Car on the deck this step / launched (ABSOLUTE lip-relative tracking). */
  private onDeck = false;
  private lastT = 0;
  flying = false;
  private launchX = 0;
  private launchZ = 0;
  private launchV = 0;
  private maxAgl = 0;
  private airT = 0;
  private slowT = 0;
  last: { dist: number; maxAgl: number; kmh: number; air: number } | null = null;
  jumps = 0;
  private offs: (() => void)[] = [];

  constructor(private ctx: GameContext, private onRecord: (dist: number) => boolean) {}

  init(): void {
    this.offs.push(
      this.ctx.events.on('stunt', (e) => {
        if (!this.flying || (e.kind !== 'cleanLanding' && e.kind !== 'crashLanding')) return;
        this.land(e.kind === 'crashLanding');
      }),
    );
  }

  /** Fixed step: assist on the deck, launch detection. `J` = the nearest built jump (null = none near). */
  fixed(dt: number, J: SkiJump | null): void {
    const ctx = this.ctx;
    const body = ctx.game.mode === 'car' ? ctx.vehicle.chassis : null;
    if (!body || !J) {
      this.onDeck = false;
      return;
    }
    const t = body.translation(_rt);
    const o = ctx.origin.offset;
    const rx = t.x + o.x - J.gx, rz = t.z + o.z - J.gz;
    const s = rx * J.dx + rz * J.dz;
    const l = -rx * J.dz + rz * J.dx;
    const on = s > -2 && s < J.len + 0.5 && Math.abs(l) < ALPINE_SITES.jump.width / 2 + 0.6 && Math.abs(t.y - deckY(J, s) - 0.8) < 2.6;
    if (on) {
      jumpDeck(s, dk);
      const cp = Math.cos(dk[1]), sp = Math.sin(dk[1]);
      const v = body.linvel(_rv);
      const along = v.x * J.dx * cp + v.y * sp + v.z * J.dz * cp;
      if (s > ALPINE_SITES.jump.platform && along > 1.5 && along < CFG.jump.assistSpeed) {
        const a = Math.min(CFG.jump.assistAccel, (CFG.jump.assistSpeed - along) / Math.max(dt, 1e-3));
        const m = body.mass() * a * dt;
        body.applyImpulse({ x: J.dx * cp * m, y: sp * m, z: J.dz * cp * m }, true);
      }
      this.lastT = s;
      this.launchV = along;
    } else if (this.onDeck && this.lastT > J.len - 10 && !this.flying) {
      // off the lip
      this.flying = true;
      this.launchX = J.lx;
      this.launchZ = J.lz;
      this.maxAgl = 0;
      this.airT = 0;
      const cam = ctx.engine.camera.position;
      if (Math.sqrt((cam.x + o.x - J.lx) ** 2 + (cam.z + o.z - J.lz) ** 2) < CFG.jump.slowMoRange) {
        ctx.game.holdTimeScale('alpine.jump', CFG.jump.slowMo);
        this.slowT = CFG.jump.slowMoS;
      }
      ctx.events.emit('toast', { text: `⛷️ TAKE-OFF · ${Math.round(this.launchV * 3.6)} km/h`, ms: 1400 });
    }
    this.onDeck = on;
  }

  /** Per frame (real time for the slow-mo). */
  update(realDt: number): void {
    const ctx = this.ctx;
    if (this.slowT > 0) {
      this.slowT -= realDt;
      if (this.slowT <= 0) ctx.game.holdTimeScale('alpine.jump', null);
    }
    if (!this.flying) return;
    this.airT += realDt;
    const body = ctx.game.mode === 'car' ? ctx.vehicle.chassis : null;
    if (!body) {
      this.flying = false;
      return;
    }
    const t = body.translation(_rt);
    _p.set(t.x, t.y, t.z);
    const g = ctx.world.groundHeightAt(_p.x, _p.z);
    if (Number.isFinite(g)) this.maxAgl = Math.max(this.maxAgl, _p.y - g);
    // no landing event within 20 s (water, a crash into a chalet): judge where it is
    if (this.airT > 20) this.land(true);
  }

  private land(crash: boolean): void {
    const ctx = this.ctx;
    this.flying = false;
    const body = ctx.game.mode === 'car' ? ctx.vehicle.chassis : null;
    if (!body) return;
    const t = body.translation(_rt);
    const o = ctx.origin.offset;
    const dist = Math.sqrt((t.x + o.x - this.launchX) ** 2 + (t.z + o.z - this.launchZ) ** 2);
    this.jumps++;
    const rec = this.onRecord(dist);
    this.last = { dist: Math.round(dist), maxAgl: Math.round(this.maxAgl), kmh: Math.round(this.launchV * 3.6), air: Math.round(this.airT * 10) / 10 };
    ctx.events.emit('toast', { text: `⛷️ ${Math.round(dist)} m${rec ? ' · HILL RECORD!' : ''} · ${Math.round(this.maxAgl)} m up${crash ? ' · what a landing' : ''}`, ms: 3200 });
  }

  dispose(): void {
    for (const f of this.offs) f();
    this.offs.length = 0;
    if (this.slowT > 0) this.ctx.game.holdTimeScale('alpine.jump', null);
  }
}

/** LOCAL pose of the start gate: position (on the platform, 0.9 m above the deck) + yaw facing down the in-run. */
export function gatePose(J: SkiJump, o: { x: number; z: number }, out: THREE.Vector3): number {
  const s = 10; // between the start hut (back of the platform) and the START arch
  out.set(J.gx + J.dx * s - o.x, J.gy + 0.9, J.gz + J.dz * s - o.z);
  return Math.atan2(J.dx, J.dz);
}
