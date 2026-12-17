import * as THREE from 'three';
import { G, groups } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { AST } from '../animals/Herds';
import type { AnimalGrip, AnimalPick } from '../gravitygun/AnimalGrip';
import type { FleetSystem } from '../fleet/FleetSystem';
import type { FleetVehicle } from '../fleet/FleetVehicle';
import type { RagdollRayHit } from '../ragdolls/types';
import { missileSystem } from '../weapons/compat';
import { RESCALE_MAX_KG, RESCALE_MIN_KG } from '../../missiles/AirTraffic';
import type { Tracers } from '../weapons/Tracers';
import type { WeaponFireContext, WeaponHost } from '../weapons/types';
import type { Weapons } from '../weapons/Weapons';
import { WW } from './config';
import type { WeirdSound } from './Sound';

/**
 * X08 · GROW / SHRINK RAY. FIRE = one zap: a green (grow ×2) or pink (shrink ×0.5) beam locks onto what the aim ray
 * meets and, after zapS of crackle, resizes it (stacks, clamped minScale–maxScale):
 *  - V01 fleet cars / trucks: `FleetVehicle.editorRescale` (body, colliders, wheels, mass × s³, D01 bounds rebuilt
 *    at the new size, contact point kept: no physics explosion), ≤ 10× (V01's own clamp);
 *  - C05 animals: the herd's per-animal scale (mass × s³ in C05's car contact); giants (≥ giantAt) CRUSH: a landing
 *    or a tumble = a D01 'impact' apply ∝ mass × speed under them, walking giants stomp (cars cave in);
 *  - C03 people in the air / lying: `ragdolls.rescale` (T7 hook); walking people are knocked loose first.
 *  - P04 sky planes (X08-c): `AirTraffic.rescale` (part colliders × s, mass × s³ within 50 kg–400 t, root scale; the
 *    breakup system reads the root scale, so a giant airliner breaks into giant pieces). The aim ray reaches planeRange.
 * The player's own vehicle answers with a toast for now. ALT toggles grow / shrink.
 */

const RAY_GROUPS = groups(G.ALL, G.WORLD | G.PROP | G.PARKED | G.NPC | G.DEBRIS | G.PLANE);
const PLANE_GROUPS = groups(G.ALL, G.PLANE);
const _o = new THREE.Vector3();
const _d = new THREE.Vector3();
const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _m = new THREE.Vector3();
const _he = { x: 0, y: 0, z: 0 };
const _lv = { x: 0, y: 0, z: 0 };

export type SizeKind = 'car' | 'animal' | 'person' | 'plane' | 'self' | 'none';

interface Zap {
  kind: SizeKind;
  factor: number;
  t: number;
  /** Fleet vehicle, animal slot + herd, C03 id. */
  v: FleetVehicle | null;
  ani: number;
  herd: number;
  rag: number;
  /** P04 sky plane id (X08-c), -1 = none. */
  sky: number;
  /** Agent `size #id s`: absolute target scale (0 = relative zap). */
  abs: number;
  /** LOCAL point the beam ends at (followed from the live target). */
  readonly point: THREE.Vector3;
  /** Agent zaps: applied this many times at once (`times n`). */
  times: number;
}

interface Giant {
  slot: number;
  herd: number;
  prevVy: number;
  stompT: number;
  airT: number;
}

export interface SizeLog {
  kind: SizeKind;
  from: number;
  to: number;
  half0: [number, number, number] | null;
  half1: [number, number, number] | null;
  mass0: number;
  mass1: number;
  speed1s: number | null;
}

export class SizeRay {
  grow = true;
  zap: Zap | null = null;
  private giants: Giant[] = [];
  private ragScale = new Map<number, number>();
  private readonly pick: AnimalPick = { i: -1, dist: 0, point: new THREE.Vector3() };
  private readonly rh: RagdollRayHit = { id: -1, point: new THREE.Vector3(), normal: new THREE.Vector3(), distance: 0, owner: null };
  private clock = 0;
  private giantTick = 0;
  /** Acceptance log of the last resize (half extents of collider 0 before / after, mass, speed 1 s later). */
  last: SizeLog | null = null;
  private logV: FleetVehicle | null = null;
  private logT = -1;
  /** X08 cinematic hook (the launcher's slow-mo) for giant landings. */
  onBig: ((p: THREE.Vector3, dp: number) => void) | null = null;
  readonly stats = { zaps: 0, resized: 0, crushes: 0, lastCrushDp: 0, refused: null as string | null };

  constructor(private ctx: GameContext, private sound: WeirdSound, private animals: AnimalGrip) {}

  private get weapons(): Weapons | null {
    return (this.ctx.weapons as Weapons | undefined) ?? null;
  }

  private toast(text: string): void {
    this.ctx.events.emit('toast', { text, ms: 1600 });
  }

  /** ALT: grow ⇄ shrink. */
  toggle(): void {
    this.grow = !this.grow;
    this.toast(this.grow ? '🟢 GROW ray' : '🩷 SHRINK ray');
  }

  // ───────────────────────────── targeting ─────────────────────────────
  /** What the ray from `o` along `d` meets first (writes this.zap's target fields into z). */
  private resolve(o: THREE.Vector3, d: THREE.Vector3, range: number, exclude: WeaponHost | null, z: Zap): boolean {
    const { ctx } = this;
    z.kind = 'none';
    z.v = null;
    z.ani = -1;
    z.rag = -1;
    z.sky = -1;
    let best = range;
    const hit = this.weapons?.hs.cast(o, d, range, exclude?.excludeBody ?? null, true, RAY_GROUPS) ?? null;
    if (hit) {
      best = hit.distance;
      z.point.copy(hit.point);
      const F = ctx.fleet as FleetSystem | undefined;
      const v = hit.collider >= 0 ? (F?.colliders.get(hit.collider) ?? null) : null;
      const pb = ctx.vehicle.chassis;
      if (v && v.alive) {
        z.kind = 'car';
        z.v = v;
      } else if (hit.collider >= 0 && this.skyAt(hit.collider, z)) {
        /* z.kind = 'plane' */
      } else if (pb && hit.body && hit.body.handle === pb.handle) z.kind = 'self';
    } else {
      // X08-c: nothing near: sky planes far beyond the ray's range (only their colliders; people / animals in front win)
      const far = this.weapons?.hs.cast(o, d, WW.planeRange, exclude?.excludeBody ?? null, false, PLANE_GROUPS) ?? null;
      if (far && far.collider >= 0 && this.skyAt(far.collider, z)) {
        z.point.copy(far.point);
        best = Math.min(range, far.distance);
      }
    }
    if (this.animals.ray(o, d, best, 0.4, this.pick) && this.pick.dist < best) {
      best = this.pick.dist;
      z.kind = 'animal';
      z.ani = this.pick.i;
      z.herd = this.animals.herdOf(this.pick.i);
      z.point.copy(this.pick.point);
      z.v = null;
    }
    const R = ctx.ragdolls;
    if (R) {
      const id = R.rayHit(o, d, best, 0.3, this.rh);
      if (id >= 0) {
        best = this.rh.distance;
        z.kind = 'person';
        z.rag = id;
        z.point.copy(this.rh.point);
        z.v = null;
      } else {
        const ph = ctx.npcs.personRay?.(o, d, best, 0.3) ?? null;
        if (ph && ph.distance < best) {
          z.kind = 'person';
          z.rag = ph.ragdoll;
          z.point.copy(ph.point);
          z.v = null;
          // a walking person: knocked off their feet now, the body is found when the zap lands
          if (ph.ragdoll < 0) ctx.npcs.ragdollHit?.(ph.point.x, ph.point.y, ph.point.z, 0.8, d.x * 2, 3, d.z * 2);
        }
      }
    }
    return z.kind !== 'none';
  }

  /** The sky plane owning a collider → z (kind 'plane', its id). */
  private skyAt(collider: number, z: Zap): boolean {
    const p = missileSystem(this.ctx)?.traffic.byCollider(collider) ?? null;
    if (!p) return false;
    z.kind = 'plane';
    z.sky = p.id;
    return true;
  }

  /** FIRE: start a zap (one at a time; a new one replaces the old). */
  fire(w: WeaponFireContext): void {
    const z = this.zap ?? { kind: 'none' as SizeKind, factor: 1, t: 0, v: null, ani: -1, herd: -1, rag: -1, sky: -1, abs: 0, point: new THREE.Vector3(), times: 1 };
    z.abs = 0;
    z.factor = this.grow ? WW.grow : WW.shrink;
    z.t = 0;
    z.times = 1;
    if (!this.resolve(w.muzzle, w.dir, WW.rayRange, w.host, z)) z.point.copy(w.muzzle).addScaledVector(w.dir, WW.rayRange);
    this.zap = z;
    this.stats.zaps++;
    this.sound.zap(this.grow, z.point.x, z.point.y, z.point.z);
  }

  /** Agent: zap a resolved target `times` times at once (no aim needed). */
  zapNow(kind: SizeKind, grow: boolean, times: number, target: { v?: FleetVehicle | null; ani?: number; rag?: number; sky?: number; abs?: number; point: THREE.Vector3 }): string {
    const z: Zap = { kind, factor: grow ? WW.grow : WW.shrink, t: WW.zapS, v: target.v ?? null, ani: target.ani ?? -1, herd: -1, rag: target.rag ?? -1, sky: target.sky ?? -1, abs: target.abs ?? 0, point: new THREE.Vector3().copy(target.point), times: Math.max(1, Math.min(6, times)) };
    if (z.ani >= 0) z.herd = this.animals.herdOf(z.ani);
    this.grow = grow;
    this.zap = z;
    this.stats.zaps++;
    this.sound.zap(grow, z.point.x, z.point.y, z.point.z);
    // people: the body exists only after the knock: the beam lands in zapS (logged in `size info`)
    if (kind === 'person') {
      z.t = 0;
      return `zapping a person ×${r2(Math.pow(z.factor, z.times))} (lands in ${WW.zapS} s)`;
    }
    return this.apply(z);
  }

  // ───────────────────────────── apply ─────────────────────────────
  private clampS(s: number, max = WW.maxScale): number {
    return THREE.MathUtils.clamp(s, WW.minScale, max);
  }

  private apply(z: Zap): string {
    const { ctx } = this;
    const f = Math.pow(z.factor, z.times);
    switch (z.kind) {
      case 'car': {
        const v = z.v;
        if (!v || !v.alive || !v.body) return this.refuse('it is gone');
        const from = v.scale;
        const to = this.clampS(from * f, 10);
        const b0 = v.body;
        const h0 = v.collider ? v.collider.halfExtents(_he) : null;
        const half0: [number, number, number] | null = h0 ? [r2(h0.x), r2(h0.y), r2(h0.z)] : null;
        const m0 = b0.mass();
        if (Math.abs(to - from) < 1e-3) return this.refuse(to >= 10 ? 'already as big as it gets (10×)' : 'already as small as it gets');
        v.editorRescale(to);
        const b1 = v.body;
        const h1 = v.collider ? v.collider.halfExtents(_he) : null;
        this.last = { kind: 'car', from: r2(from), to: r2(to), half0, half1: h1 ? [r2(h1.x), r2(h1.y), r2(h1.z)] : null, mass0: Math.round(m0), mass1: Math.round(b1 ? b1.mass() : 0), speed1s: null };
        this.logV = v;
        this.logT = 1;
        this.burst(z.point, to > from, Math.max(1, to * 1.5));
        return `${v.def.name} ×${r2(from)} → ×${r2(to)} · mass ${Math.round(m0)} → ${this.last.mass1} kg`;
      }
      case 'animal': {
        const H = this.animals.herds();
        const i = z.ani;
        if (!H || i < 0 || !H.used[i] || H.hd[i] !== z.herd) return this.refuse('it wandered off');
        const from = H.scl[i];
        const to = this.clampS(from * f);
        if (Math.abs(to - from) < 1e-3) return this.refuse(to >= WW.maxScale ? 'already as big as it gets (12×)' : 'already as small as it gets');
        H.scl[i] = to;
        const info = this.animals.info(i);
        const sp = H.byId(z.herd)?.sp;
        this.last = { kind: 'animal', from: r2(from), to: r2(to), half0: null, half1: null, mass0: Math.round((sp?.mass ?? 0) * from ** 3), mass1: Math.round(Math.min(WW.massMax, info?.mass ?? 0)), speed1s: null };
        if (to >= WW.giantAt && !this.giants.some((g) => g.slot === i && g.herd === z.herd)) this.giants.push({ slot: i, herd: z.herd, prevVy: 0, stompT: 0, airT: 0 });
        this.burst(z.point, to > from, Math.max(1, to));
        if (to >= 8 && from < 8) {
          this.toast(`🐄 a ${Math.round((info?.height ?? 1.5) * 1)} m ${info?.name?.toLowerCase() ?? 'animal'}!`);
          ctx.cameraRig.shake(0.35, 0.6);
        }
        return `${info?.name ?? 'animal'} ×${r2(from)} → ×${r2(to)} (${Math.round((info?.height ?? 0) * 10) / 10} m tall, ${Math.round((info?.mass ?? 0) / 100) / 10} t)`;
      }
      case 'person': {
        const R = ctx.ragdolls;
        if (!R?.rescale) return this.refuse('people can not be resized (C03 hook missing)');
        let id = z.rag;
        if (id < 0 || !R.alive(id)) id = R.nearest(z.point.x, z.point.y, z.point.z, 2, this.rh);
        if (id < 0) return this.refuse('missed: nobody there');
        const from = this.ragScale.get(id) ?? 1;
        const to = this.clampS(from * f, 6);
        if (!R.rescale(id, to)) return this.refuse('they are lying too still (frozen): knock them first');
        this.ragScale.set(id, to);
        this.last = { kind: 'person', from: r2(from), to: r2(to), half0: null, half1: null, mass0: Math.round(70 * from ** 3), mass1: Math.round(70 * to ** 3), speed1s: null };
        this.burst(z.point, to > from, Math.max(1, to));
        return `person ×${r2(from)} → ×${r2(to)}`;
      }
      case 'plane':
        return this.applyPlane(z, f);
      case 'self':
        return this.refuse("can't resize yourself yet");
      default:
        return this.refuse('missed');
    }
  }

  /** X08-c: a sky plane (relative zap, or `abs` = the agent's absolute scale). */
  private applyPlane(z: Zap, f: number): string {
    const { ctx } = this;
    const T = missileSystem(ctx)?.traffic;
    const p = T && z.sky >= 0 ? T.byId(z.sky) : null;
    if (!T || !p || p.gone) return this.refuse('the plane is gone');
    const from = p.visual.root.scale.x || 1;
    const want = this.clampS(z.abs > 0 ? z.abs : from * f);
    const m0 = Math.round(THREE.MathUtils.clamp(p.visual.mass * from ** 3, RESCALE_MIN_KG, RESCALE_MAX_KG));
    const r = T.rescale(p, want);
    if (typeof r === 'string') return this.refuse(r);
    if (Math.abs(r - from) < 1e-3) return this.refuse(want > from ? `already as big as a plane gets (×${r2(r)})` : `already as small as a plane gets (×${r2(r)})`);
    const m1 = Math.round(THREE.MathUtils.clamp(p.visual.mass * r ** 3, RESCALE_MIN_KG, RESCALE_MAX_KG));
    const len = Math.round(p.visual.dims.length * r);
    this.last = { kind: 'plane', from: r2(from), to: r2(r), half0: null, half1: null, mass0: m0, mass1: m1, speed1s: null };
    z.point.copy(p.pos);
    this.burst(z.point, r > from, Math.min(12, len / 6));
    // the beat: a sky plane ballooning overhead (or shrinking to a toy) gets its own line + a low rumble
    const name = p.name.split(' · ')[0];
    if (r > from && r >= 2 && from < 2) {
      this.toast(`✈ a ${len} m ${name.toLowerCase()}!`);
      ctx.cameraRig.shake(0.3, 0.8);
      ctx.events.emit('vibrate', { pattern: [60, 40, 120] });
    } else if (r < from && r <= 0.35 && from > 0.35) this.toast(`✈ a ${len} m toy ${name.toLowerCase()}`);
    return `${p.name} #${p.id} ×${r2(from)} → ×${r2(r)} · ${len} m long · mass ${Math.round(m0 / 100) / 10} → ${Math.round(m1 / 100) / 10} t`;
  }

  /** Agent: resize sky plane `id` (absolute scale `s`, or a relative zap when grow / shrink + times). */
  zapPlane(id: number, s: number): string {
    const p = missileSystem(this.ctx)?.traffic.byId(id) ?? null;
    if (!p || p.gone) return `error: no real sky plane #${id} (traffic real lists them; impostors far away can't be zapped: board / pin it first)`;
    return this.zapNow('plane', s >= (p.visual.root.scale.x || 1), 1, { sky: id, abs: s, point: p.pos });
  }

  private refuse(why: string): string {
    this.stats.refused = why;
    this.toast(`📏 ${why}`);
    return `error: ${why}`;
  }

  private burst(p: THREE.Vector3, grow: boolean, size: number): void {
    const { ctx } = this;
    this.stats.resized++;
    ctx.fx.sparks(p, _v.set(0, 1, 0), Math.min(2, 0.6 + size * 0.15));
    ctx.fx.dust(p, Math.min(2.5, 0.5 + size * 0.2), grow ? 0xa8ffb0 : 0xffb0e0);
    ctx.fx.flash?.(p.x, p.y + 1, p.z, 3 + size, 9, 10 + size * 3);
    ctx.cameraRig.shake(Math.min(0.4, 0.1 + size * 0.03), 0.3);
  }

  // ───────────────────────────── per step ─────────────────────────────
  fixedUpdate(dt: number): void {
    this.clock += dt;
    const z = this.zap;
    if (z && z.t < WW.zapS) {
      z.t += dt;
      this.follow(z);
      if (z.t >= WW.zapS) {
        const msg = this.apply(z);
        if (!msg.startsWith('error') && z.kind !== 'none') this.ctx.events.emit('weirdweapons.resize', { kind: z.kind, grow: z.factor > 1, text: msg });
      }
    } else if (z && z.t < WW.zapS + 0.35) {
      z.t += dt;
      this.follow(z);
    }
    // acceptance log: the resized car's speed 1 s later (no physics explosion < 5 m/s)
    if (this.logT > 0) {
      this.logT -= dt;
      if (this.logT <= 0 && this.last && this.logV?.alive && this.logV.body) {
        const lv = this.logV.body.linvel(_lv);
        this.last.speed1s = r2(Math.sqrt(lv.x * lv.x + lv.y * lv.y + lv.z * lv.z));
      }
    }
    if (this.giants.length) {
      this.giantTick += dt;
      if (this.giantTick >= 0.1) {
        this.stepGiants(this.giantTick);
        this.giantTick = 0;
      }
    }
  }

  /** The beam's end follows its live target. */
  private follow(z: Zap): void {
    if (z.kind === 'car' && z.v?.alive) z.point.copy(z.v.position);
    else if (z.kind === 'animal') {
      const p = this.animals.pointOf(z.ani, z.herd, _p);
      if (p) z.point.copy(p);
    } else if (z.kind === 'person' && z.rag >= 0) this.ctx.ragdolls?.pelvisOf(z.rag, z.point);
    else if (z.kind === 'plane' && z.sky >= 0) {
      const p = missileSystem(this.ctx)?.traffic.byId(z.sky);
      if (p && !p.gone) z.point.copy(p.pos);
    }
  }

  /** Giant animals: landing / tumbling crushes (∝ mass × speed), walking stomps. 10 Hz. */
  private stepGiants(dt: number): void {
    const { ctx } = this;
    const H = this.animals.herds();
    const D = ctx.damage;
    if (!H || !D) return;
    for (let k = this.giants.length - 1; k >= 0; k--) {
      const g = this.giants[k];
      const i = g.slot;
      if (!H.used[i] || H.hd[i] !== g.herd || H.scl[i] < WW.giantAt) {
        this.giants.splice(k, 1);
        continue;
      }
      const h = H.byId(g.herd);
      if (!h) continue;
      const s = H.scl[i];
      const massT = Math.min(WW.massMax, h.sp.mass * s * s * s) / 1000;
      const foot = Math.max(1.5, h.sp.W * s * 0.6);
      const st = H.st[i];
      const flying = st === AST.rag || st === AST.tumble;
      if (flying) {
        const v = this.animals.velocityOf(i, g.herd, _v);
        const p = this.animals.pointOf(i, g.herd, _p);
        if (!v || !p) continue;
        g.airT += dt;
        const sp = v.length();
        // landed: the fall speed vanished
        if (g.prevVy < -6 && v.y > -2) this.crush(_m.set(p.x, p.y - h.sp.H * s * 0.3, p.z), foot * 1.3, massT * -g.prevVy * WW.crushK * 10, massT);
        else if (sp > 8 && g.airT > 0.3) this.crush(p, foot, massT * sp * WW.crushK * 2.5, massT);
        g.prevVy = v.y;
      } else {
        g.airT = 0;
        g.prevVy = 0;
        g.stompT -= dt;
        if (H.spd[i] > 0.4 && g.stompT <= 0) {
          g.stompT = 0.5;
          this.crush(_m.set(H.x[i], H.y[i] + 0.5, H.z[i]), foot, Math.min(3000, massT * 2), massT);
        }
      }
    }
  }

  private crush(p: THREE.Vector3, radius: number, dp: number, massT: number): void {
    const { ctx } = this;
    if (dp < 20) return;
    const dmg = Math.min(WW.impactDpMax * 1.5, dp);
    ctx.damage?.apply({ position: p, radius, impulse: Math.min(30, 4 + massT * 0.05), kind: 'impact', source: 'weirdweapons.giant', damage: dmg, dir: _d.set(0, -1, 0) });
    ctx.npcs.ragdollHit?.(p.x, p.y, p.z, radius * 1.4, 0, 6, 0);
    ctx.fx.dust(p, Math.min(3, 0.8 + dmg / 1200), 0x9a8a70);
    const camD = ctx.engine.camera.position.distanceTo(p);
    ctx.cameraRig.shake(Math.min(0.7, (dmg / 2500) * (60 / (60 + camD))), 0.4);
    this.stats.crushes++;
    this.stats.lastCrushDp = Math.round(dmg);
    this.onBig?.(p, dmg);
  }

  // ───────────────────────────── render (X01 tracer batch) ─────────────────────────────
  render(T: Tracers, now: number, muzzle: THREE.Vector3 | null): void {
    const z = this.zap;
    if (!z || !muzzle || z.t >= WW.zapS + 0.35) return;
    const fade = z.t < WW.zapS ? 1 : 1 - (z.t - WW.zapS) / 0.35;
    const grow = z.factor > 1;
    const r = grow ? 0.35 : 2.2, g = grow ? 2.4 : 0.45, b = grow ? 0.6 : 1.6;
    _d.copy(z.point).sub(muzzle);
    const len = _d.length();
    if (len < 0.3) return;
    _d.multiplyScalar(1 / len);
    // core + a wobbling sheath + rings rolling down the beam
    const flick = 0.75 + 0.25 * Math.sin(now * 53);
    T.beam(z.point.x, z.point.y, z.point.z, _d.x, _d.y, _d.z, len, 0.09 * fade, r * 1.6 * flick, g * 1.6 * flick, b * 1.6 * flick);
    T.beam(z.point.x, z.point.y, z.point.z, _d.x, _d.y, _d.z, len, (0.32 + 0.08 * Math.sin(now * 17)) * fade, r * 0.35, g * 0.35, b * 0.35);
    const n = Math.min(14, Math.floor(len / 4));
    for (let k = 0; k < n; k++) {
      const u = ((k / n + now * (grow ? 0.9 : -0.9)) % 1 + 1) % 1;
      _o.copy(muzzle).addScaledVector(_d, u * len);
      T.sprite(_o.x, _o.y, _o.z, 0.5 * fade, r, g, b, now * 3 + k);
    }
    const pulse = z.t < WW.zapS ? 1 + 0.5 * Math.sin(now * 30) : 2.5 * fade;
    T.sprite(z.point.x, z.point.y, z.point.z, 1.6 * pulse, r, g, b, now * 2);
    T.sprite(muzzle.x, muzzle.y, muzzle.z, 0.6 * fade, r, g, b, -now * 4);
  }

  onShift(delta: THREE.Vector3): void {
    this.zap?.point.sub(delta);
  }

  clear(): void {
    this.zap = null;
    this.giants.length = 0;
    this.ragScale.clear();
    this.logV = null;
    this.logT = -1;
  }

  info(): object {
    return { mode: this.grow ? 'grow' : 'shrink', zapping: this.zap && this.zap.t < WW.zapS ? this.zap.kind : null, giants: this.giants.length, last: this.last, stats: this.stats };
  }
}

function r2(v: number): number {
  return Math.round(v * 100) / 100;
}
