import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { WeaponDef, WeaponFireContext } from '../weapons/types';
import type { Weapons } from '../weapons/Weapons';
import type { Tracers } from '../weapons/Tracers';
import { ACFG } from './config';
import type { StrikeSound } from './sound';
import { headingOf, naturalSurfaceAbs, surfaceAt } from './util';

/**
 * X05 · LASER DESIGNATOR (weapon wheel → Tools): hold ALT (I / right mouse / pad ALT / phone MARK) = the laser: a thin
 * red beam from your roof / hand to a red dot dancing on whatever it touches (3 km). [ ] (pad WHEEL tap, phone chip
 * tap) = the strike type (Cruise / Artillery / Carpet / Sky Lance, on the chip). FIRE (J / left mouse) = call it on
 * the dot: cruise and lance at once; artillery and carpet take your aim heading for their line: hold FIRE and drag the
 * view, the line follows on the ground, release = call. The beam, dot and line preview draw into X01's tracer batch
 * (0 extra draw calls). `laser on` (video maker) shows the beam + dot without the weapon (camera ray).
 */

export type StrikeKind = 'cruise' | 'artillery' | 'carpet' | 'lance';
export const STRIKE_KINDS: readonly StrikeKind[] = ['cruise', 'artillery', 'carpet', 'lance'];
export const STRIKE_INFO: Record<StrikeKind, { name: string; short: string; icon: string }> = {
  cruise: { name: 'Cruise missiles', short: 'CRUISE', icon: '🚀' },
  artillery: { name: 'Artillery barrage', short: 'ARTY', icon: '💥' },
  carpet: { name: 'Carpet bombing', short: 'CARPET', icon: '✈' },
  lance: { name: 'Sky Lance', short: 'LANCE', icon: '☄' },
};

/** A designated point: LOCAL position + surface normal; `roof` = on a building / structure. */
export interface Designation {
  readonly p: THREE.Vector3;
  readonly n: THREE.Vector3;
  roof: boolean;
}

/** What the designator asks of the feature. */
export interface StrikeCaller {
  /** Call `kind` on a LOCAL point (y = the surface there), lines along compass `heading` (deg). Report text. */
  call(kind: StrikeKind, at: THREE.Vector3, heading: number, roof: boolean, from: 'designator' | 'command'): string;
  /** Seconds until the Sky Lance can fire again (0 = ready). */
  lanceWait(): number;
  /** Line length (m) of a line strike (the preview). */
  lineLength(kind: StrikeKind): number;
}

const UP = new THREE.Vector3(0, 1, 0);
const _o = new THREE.Vector3();
const _d = new THREE.Vector3();
const _p = new THREE.Vector3();
const _m = new THREE.Vector3();
const _t = new THREE.Vector3();
const _s = new THREE.Vector3();

/**
 * Where a ray first touches the world within `range` m: X01's weapon ray (colliders + the analytic ground near you),
 * D01 structures without colliders, then a coarse natural-terrain march out to `range` (far hillsides, the sea).
 * Writes the point / normal; false = nothing (the sky). `roof` = the hit is a building / structure.
 */
export function designate(ctx: GameContext, origin: THREE.Vector3, dir: THREE.Vector3, range: number, out: Designation): boolean {
  const w = ctx.weapons as Weapons | undefined;
  const ex = w?.host?.excludeBody ?? null;
  let dist = Infinity;
  out.roof = false;
  out.n.copy(UP);
  const hit = w?.hitscan(origin, dir, range, ex) ?? null;
  if (hit) {
    dist = hit.distance;
    out.n.copy(hit.normal);
    const k = hit.tag?.kind as string | undefined;
    out.roof = k === 'building' || k === 'structure' || k === 'tower' || k === 'wonder';
  }
  const dr = ctx.damage?.raycast(origin, dir, Math.min(range, dist));
  if (dr && dr.dist < dist && dr.handle.spec.kind !== 'vehicle' && dr.handle.spec.kind !== 'tree') {
    dist = dr.dist;
    out.roof = true;
    out.n.set(-dir.x, 0, -dir.z);
    if (out.n.lengthSq() < 1e-6) out.n.copy(UP);
    out.n.normalize();
  }
  if (Number.isFinite(dist)) {
    out.p.copy(origin).addScaledVector(dir, dist);
    return true;
  }
  // beyond the streamed colliders: march the natural terrain (+ the sea) from 900 m out (not into the sky)
  if (dir.y > 0.15) return false;
  const off = ctx.origin.offset;
  const step = 30;
  let prev = Math.min(900, range);
  for (let s = prev + step; s <= range + 0.1; s += step) {
    const y = origin.y + dir.y * s;
    const g = naturalSurfaceAbs(origin.x + dir.x * s + off.x, origin.z + dir.z * s + off.z);
    if (y <= g) {
      let lo = prev, hi = s;
      for (let k = 0; k < 6; k++) {
        const m = (lo + hi) * 0.5;
        const gm = naturalSurfaceAbs(origin.x + dir.x * m + off.x, origin.z + dir.z * m + off.z);
        if (origin.y + dir.y * m <= gm) hi = m;
        else lo = m;
      }
      out.p.copy(origin).addScaledVector(dir, hi);
      out.n.copy(UP);
      return true;
    }
    prev = s;
  }
  return false;
}

export class Designator {
  readonly def: WeaponDef;
  /** The strike type (index into STRIKE_KINDS). */
  type = 0;
  /** The video maker's `laser on`: beam + dot without the weapon (camera ray). */
  forced = false;
  /** The dot: the last designation (LOCAL), its age (s) and the smoothed dot drawn. */
  readonly mark: Designation = { p: new THREE.Vector3(), n: new THREE.Vector3(0, 1, 0), roof: false };
  hasMark = false;
  private markAge = 99;
  private dot = new THREE.Vector3();
  private dotInit = false;
  private rayT = 0;
  private laserOn = false;
  /** The beam leaves a weapon host this frame (else the camera: `laser on`). */
  private hostOn = false;
  private muzzle = new THREE.Vector3();
  private t = 0;
  /** A line strike being aimed: FIRE held, the line follows your view heading until release. */
  private pending: { kind: StrikeKind; at: THREE.Vector3; roof: boolean; heading: number; t: number } | null = null;
  private preview: { hdg: number; len: number; pts: Float32Array; n: number } = { hdg: -999, len: 0, pts: new Float32Array(26 * 3), n: 0 };
  private counterStr = '';
  private counterKey = '';
  private offRender: (() => void) | null = null;
  private offShift: (() => void) | null = null;

  constructor(private ctx: GameContext, private caller: StrikeCaller, private sound: StrikeSound, private setType: (i: number) => void) {
    this.def = {
      id: 'designator', name: 'Laser designator', icon: '🔴',
      hosts: ['car', 'truck', 'foot', 'plane', 'jet', 'heli', 'ship', 'hero'], category: 'tool',
      fire: { mode: 'semi', rate: 3, spreadRad: 0 }, alt: 'mark', mag: 99, reloadS: 0.2, aim: 'camera',
      projectile: { kind: 'hitscan', speed: 1, life: 0.1, range: 10 },
      hit: { kind: 'impact', radius: 0, impulse: 0, fx: 'none' },
      color: 0xff2a1a, sound: 'none',
      blurb: 'Paint a target, call the sky: cruise missiles, artillery, a bomber line or the Sky Lance ([ ] = type).',
      custom: (fc) => this.fire(fc),
      counter: () => this.counter(),
      onCycle: (d) => {
        this.cycle(d);
        return true;
      },
    };
  }

  get kind(): StrikeKind {
    return STRIKE_KINDS[this.type] ?? 'cruise';
  }

  init(): void {
    const w = this.ctx.weapons as Weapons | undefined;
    if (!w) return;
    w.registerWeapon(this.def);
    this.offRender = w.addRenderHook?.((T, now) => this.render(T, now)) ?? null;
    this.offShift = this.ctx.events.on('originShift', ({ delta }) => {
      this.mark.p.sub(delta);
      this.dot.sub(delta);
      this.muzzle.sub(delta);
      if (this.pending) this.pending.at.sub(delta);
      const P = this.preview;
      for (let i = 0; i < P.n; i++) {
        P.pts[i * 3] -= delta.x;
        P.pts[i * 3 + 2] -= delta.z;
      }
    });
  }

  dispose(): void {
    this.offRender?.();
    this.offShift?.();
    this.offRender = this.offShift = null;
  }

  /** Next / previous strike type (the chip shows it). */
  cycle(d: number): void {
    this.type = (this.type + (d > 0 ? 1 : -1) + STRIKE_KINDS.length) % STRIKE_KINDS.length;
    this.setType(this.type);
    this.pending = null;
    const k = this.kind;
    this.sound.beep(false);
    const wait = k === 'lance' ? this.caller.lanceWait() : 0;
    this.ctx.events.emit('toast', { text: `${STRIKE_INFO[k].icon} ${STRIKE_INFO[k].name}${wait > 0 ? ` · ready in ${Math.ceil(wait)} s` : ''} · FIRE to call it on the dot`, ms: 1500 });
  }

  /** The chip (desktop) / WEAPON button (phone): the strike type (+ the lance's wait). Same string while unchanged. */
  private counter(): string {
    const k = this.kind;
    const wait = k === 'lance' ? Math.ceil(this.caller.lanceWait()) : 0;
    const key = `${k}|${wait}`;
    if (key !== this.counterKey) {
      this.counterKey = key;
      this.counterStr = `${STRIKE_INFO[k].icon} ${STRIKE_INFO[k].short}${wait > 0 ? ` ${wait}s` : ''}`;
    }
    return this.counterStr;
  }

  /** FIRE: designate (the live dot, else the crosshair now) and call; line strikes wait for the release. */
  private fire(fc: WeaponFireContext): void {
    const w = fc.weapons as Weapons;
    if (!(this.hasMark && this.markAge < 0.3)) {
      _o.copy(w.aimOrigin);
      _d.copy(w.aimDir);
      if (!designate(this.ctx, _o, _d, ACFG.designator.range, this.mark)) {
        this.ctx.events.emit('toast', { text: '🔴 Nothing under the laser (sky): aim at the ground or a building', ms: 1600 });
        this.sound.beep(false);
        return;
      }
      this.hasMark = true;
      this.markAge = 0;
    }
    const k = this.kind;
    if (k === 'artillery' || k === 'carpet') {
      // the line takes your view heading: hold FIRE and drag, release = call
      this.pending = { kind: k, at: this.mark.p.clone(), roof: this.mark.roof, heading: this.viewHeading(), t: 0 };
      this.preview.hdg = -999;
      this.sound.beep(false);
      return;
    }
    this.callNow(k, this.mark.p, this.viewHeading(), this.mark.roof);
  }

  private callNow(k: StrikeKind, at: THREE.Vector3, heading: number, roof: boolean): void {
    const r = this.caller.call(k, at, heading, roof, 'designator');
    if (r.startsWith('error')) {
      this.ctx.events.emit('toast', { text: `⚠ ${r.replace(/^error:?\s*/, '')}`, ms: 2200 });
      this.sound.beep(false);
    } else this.sound.beep(true);
  }

  private viewHeading(): number {
    this.ctx.engine.camera.getWorldDirection(_d);
    return headingOf(_d.x, _d.z);
  }

  /** Per frame (game dt / real dt): the laser ray (rayHz), the line being aimed. */
  update(_dt: number, realDt: number): void {
    const { ctx } = this;
    this.t += realDt;
    this.markAge += realDt;
    const w = ctx.weapons as Weapons | undefined;
    const armed = !!w && w.armed && w.current?.id === 'designator';
    const host = armed ? w!.host : null;
    this.hostOn = !!host;
    const want = (armed && w!.altHeld()) || this.forced;
    this.laserOn = want;
    if (want) {
      this.rayT -= realDt;
      if (this.rayT <= 0) {
        this.rayT = 1 / Math.max(2, ACFG.designator.rayHz);
        if (armed) {
          _o.copy(w!.aimOrigin);
          _d.copy(w!.aimDir);
        } else {
          const cam = ctx.engine.camera;
          _o.copy(cam.position);
          cam.getWorldDirection(_d);
        }
        const ok = designate(ctx, _o, _d, ACFG.designator.range, this.mark);
        if (ok) {
          this.hasMark = true;
          this.markAge = 0;
          if (!this.dotInit) {
            this.dot.copy(this.mark.p);
            this.dotInit = true;
          }
        }
      }
      // the beam leaves the roof / the hand (the camera when forced without a host)
      if (host) {
        const ms = host.mounts;
        let m = ms[0];
        for (let i = 0; i < ms.length; i++) if (ms[i].name.startsWith('pod')) {
          m = ms[i];
          break;
        }
        host.object.updateWorldMatrix(true, false);
        if (m) this.muzzle.copy(m.local).applyMatrix4(host.object.matrixWorld);
        else this.muzzle.setFromMatrixPosition(host.object.matrixWorld);
      } else {
        const cam = ctx.engine.camera;
        cam.getWorldDirection(_d);
        this.muzzle.copy(cam.position).addScaledVector(_d, 2).y -= 1.2;
      }
      if (this.hasMark && this.markAge < 0.5) this.dot.lerp(this.mark.p, 1 - Math.exp(-realDt / 0.05));
    } else this.dotInit = false;
    // a line strike being aimed: follow the view until FIRE is released (agent taps release at once)
    const P = this.pending;
    if (P) {
      P.t += realDt;
      P.heading = this.viewHeading();
      if (!armed || this.kind !== P.kind) this.pending = null;
      else if (!w!.fireHeld() && P.t > 0.05) {
        this.pending = null;
        this.callNow(P.kind, P.at, P.heading, P.roof);
      } else this.updatePreview(P.at, P.heading, this.caller.lineLength(P.kind));
    }
  }

  /** The ground line of the strike being aimed: ≤ 25 samples, re-sampled when the heading moves 1°. */
  private updatePreview(at: THREE.Vector3, hdg: number, len: number): void {
    const P = this.preview;
    if (Math.abs(hdg - P.hdg) < 1 && Math.abs(len - P.len) < 1) return;
    P.hdg = hdg;
    P.len = len;
    const n = Math.min(25, Math.max(6, Math.round(len / 40)));
    const dx = Math.sin((hdg * Math.PI) / 180), dz = -Math.cos((hdg * Math.PI) / 180);
    for (let i = 0; i < n; i++) {
      const s = (len * i) / (n - 1);
      const x = at.x + dx * s, z = at.z + dz * s;
      P.pts[i * 3] = x;
      P.pts[i * 3 + 1] = i === 0 ? at.y : surfaceAt(this.ctx, x, z);
      P.pts[i * 3 + 2] = z;
    }
    P.n = n;
  }

  /** Into X01's tracer batch: the beam, the dancing dot, the line being aimed. LOCAL. */
  private render(T: Tracers, _now: number): void {
    const cam = this.ctx.engine.camera;
    const t = this.t;
    if (this.laserOn && this.hasMark && this.dotInit) {
      const d = cam.position.distanceTo(this.dot);
      // hand tremor: the dot dances a little on the surface
      const tr = Math.max(0.05, d * ACFG.designator.tremor);
      _t.set(1, 0, 0);
      if (Math.abs(this.mark.n.x) > 0.9) _t.set(0, 0, 1);
      _s.crossVectors(this.mark.n, _t).normalize();
      _t.crossVectors(_s, this.mark.n).normalize();
      const a = Math.sin(t * 7.3) + 0.6 * Math.sin(t * 17.9 + 1.3);
      const b = Math.sin(t * 5.1 + 0.7) + 0.6 * Math.sin(t * 13.7 + 2.1);
      _p.copy(this.dot).addScaledVector(_s, a * tr * 0.5).addScaledVector(_t, b * tr * 0.5).addScaledVector(this.mark.n, 0.12);
      _m.copy(_p).sub(this.muzzle);
      const len = _m.length();
      // `laser on` without the weapon: no beam from a camera that another shot has taken (STRIKE CAM, director)
      const beam = this.hostOn || !this.ctx.cameraRig.override;
      if (len > 1 && beam) {
        _m.multiplyScalar(1 / len);
        const fl = 0.85 + 0.15 * Math.sin(t * 60);
        T.beam(_p.x, _p.y, _p.z, _m.x, _m.y, _m.z, len, 0.045, 2.6 * fl, 0.35, 0.25);
        T.beam(_p.x, _p.y, _p.z, _m.x, _m.y, _m.z, len, 0.3, 0.9 * fl, 0.05, 0.03);
        T.sprite(this.muzzle.x, this.muzzle.y, this.muzzle.z, 0.35, 2.4, 0.3, 0.2, t * 5);
      }
      const size = 0.5 + d * 0.0065;
      const pulse = 1 + 0.18 * Math.sin(t * 22);
      T.sprite(_p.x, _p.y, _p.z, size * 2.2 * pulse, 2.2, 0.08, 0.05, t * 3);
      T.sprite(_p.x, _p.y, _p.z, size * 0.7, 3, 1.4, 1.2, -t * 4);
    }
    const P = this.pending;
    const L = this.preview;
    if (P && L.n > 1) {
      // the line on the ground: red dashes walking from the mark, a bigger glow at its end (the walk's direction)
      const k = (t * 1.6) % 1;
      for (let i = 0; i < L.n; i++) {
        const x = L.pts[i * 3], y = L.pts[i * 3 + 1] + 1.2, z = L.pts[i * 3 + 2];
        const d = cam.position.distanceTo(_p.set(x, y, z));
        const s = (1.4 + d * 0.006) * (i === L.n - 1 ? 2.2 : i === 0 ? 1.8 : 1);
        const glow = 0.55 + 0.45 * Math.max(0, Math.cos((i / L.n - k) * Math.PI * 4));
        T.sprite(x, y, z, s, 2.4 * glow, 0.25 * glow, 0.12 * glow);
        if (i > 0) {
          const px = L.pts[i * 3 - 3], py = L.pts[i * 3 - 2] + 1.2, pz = L.pts[i * 3 - 1];
          _m.set(x - px, y - py, z - pz);
          const sl = _m.length();
          if (sl > 0.5) {
            _m.multiplyScalar(1 / sl);
            T.beam(x, y, z, _m.x, _m.y, _m.z, sl * 0.6, 0.5 + d * 0.002, 1.6, 0.12, 0.08);
          }
        }
      }
    }
  }

  /** Agent state. */
  info(): { type: StrikeKind; laser: boolean; dot: { x: number; y: number; z: number } | null; aiming: boolean } {
    const o = this.ctx.origin.offset;
    const m = this.hasMark ? this.mark.p : null;
    return {
      type: this.kind, laser: this.laserOn, aiming: !!this.pending,
      dot: m ? { x: Math.round(m.x + o.x), y: Math.round(m.y), z: Math.round(m.z + o.z) } : null,
    };
  }

  /** The live dot (LOCAL) if the laser has one now. */
  liveDot(out: THREE.Vector3): boolean {
    if (!this.laserOn || !this.hasMark || this.markAge > 0.6) return false;
    out.copy(this.mark.p);
    return true;
  }

  /** Reset / Become: the line being aimed goes. */
  clear(): void {
    this.pending = null;
  }
}
