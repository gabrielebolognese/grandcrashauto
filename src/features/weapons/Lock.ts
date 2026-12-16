import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { LockSpec, WeaponTarget } from './types';
import type { Weapons } from './Weapons';

const _v = new THREE.Vector3();
const _o = new THREE.Vector3();

/**
 * Lock-on (X01 Slice B): while ALT is held with a `lock` weapon, the registered target closest to the aim ray
 * (inside the weapon's lockRange / lockCone and kinds) locks after lockTime s on it. Tone states seek / lock are
 * emitted as `lockTone` events (audio / F11) and drawn by the HUD (amber box filling up → green). A forced lock
 * (lockTarget: P02 hand-over, puppet, the agent) holds until the target dies or the weapon changes.
 * X02 adds per-kind ranges (`rangeByKind`), a line-of-sight drop for locks in progress (`losDropS`: one ray per
 * 0.1 s) and the phone's tap-to-lock hint (`tapToLock`: the best candidate while ALT is up, `w.lockHint`).
 */
export class Lock {
  private list: WeaponTarget[] = [];
  private scanT = 0;
  private lostT = 0;
  private forced = false;
  private candidate: WeaponTarget | null = null;
  private losT = 0;
  private blockedT = 0;
  private hintT = 0;
  private maxRangeOf = new WeakMap<LockSpec, number>();

  constructor(private ctx: GameContext, private w: Weapons) {}

  reset(): void {
    const L = this.w.lock;
    L.target = null;
    L.progress = 0;
    L.locked = false;
    this.forced = false;
    this.candidate = null;
    this.blockedT = 0;
    this.w.lockHint = null;
    this.setTone('none');
  }

  force(t: WeaponTarget | null): void {
    const L = this.w.lock;
    if (!t) return this.reset();
    L.target = t;
    L.progress = 1;
    L.locked = true;
    this.forced = true;
    this.w.lockHint = null;
    this.setTone('lock');
  }

  update(dt: number, armed: boolean): void {
    const w = this.w;
    const L = w.lock;
    const def = w.current;
    // live targets (traffic cars, sky planes) move between collects: the box and the missiles follow them
    L.target?.refresh?.();
    if (this.forced) {
      if (!L.target || !L.target.alive()) this.reset();
      return;
    }
    // avionics blackout (E03 radome strike): the plane's seeker and lock computer are dead
    const hk = w.host?.kind;
    if ((hk === 'plane' || hk === 'jet') && (this.ctx.planes.state.blackout ?? 0) > 0) {
      if (L.target || L.progress) this.reset();
      return;
    }
    const spec = def?.lock;
    const seeking = armed && !!spec && def!.alt === 'lock' && (w.input.held('weapon.alt') || w.uiAlt || w.agentAltT > 0);
    if (!seeking || !spec) {
      // a lock survives releasing ALT (fire after locking) until the target is lost or the weapon changes
      if (L.locked && L.target && armed && spec && L.target.alive() && this.inReach(L.target, this.rangeFor(spec, L.target) * 1.3, spec.cone * 3)) {
        this.setTone('lock');
        w.lockHint = null;
        return;
      }
      if (L.target || L.progress) this.reset();
      this.updateHint(dt, armed, spec ?? null);
      return;
    }
    w.lockHint = null;
    this.scanT -= dt;
    if (this.scanT <= 0) {
      this.scanT = 0.066;
      this.candidate = this.pick(spec);
    }
    const c = this.candidate;
    if (L.locked && L.target && L.target.alive() && this.inReach(L.target, this.rangeFor(spec, L.target) * 1.3, spec.cone * 3)) {
      this.setTone('lock');
      return;
    }
    if (c && c === L.target) {
      // X02: no line of sight for losDropS (a building, the terrain in between) → the lock in progress drops
      if (spec.losDropS && this.blocked(c, dt) > spec.losDropS) {
        L.target = null;
        L.progress = 0;
        this.blockedT = 0;
        this.candidate = null;
        this.scanT = 0.25; // look again in a moment
        this.setTone('none');
        return;
      }
      // stealthy targets (P01 Wraith: stealth 2/3) take 1 / (1 − stealth) times longer to lock
      L.progress = Math.min(1, L.progress + (dt * (1 - Math.min(0.95, c.stealth))) / Math.max(0.05, spec.time));
      if (L.progress >= 1 && !L.locked) {
        L.locked = true;
        this.ctx.events.emit('vibrate', { pattern: 25 });
      }
      this.lostT = 0;
    } else if (c) {
      L.target = c;
      L.progress = 0;
      L.locked = false;
      this.lostT = 0;
      this.blockedT = 0;
      this.losT = 0;
    } else {
      this.lostT += dt;
      if (this.lostT > 0.4) {
        L.target = null;
        L.progress = 0;
        L.locked = false;
      }
    }
    this.setTone(L.locked ? 'lock' : L.target ? 'seek' : 'none');
  }

  /** Phone tap-to-lock: while ALT is up, the best candidate gets a dim box (6 Hz) the player can tap. */
  private updateHint(dt: number, armed: boolean, spec: LockSpec | null): void {
    const w = this.w;
    if (!armed || !spec?.tapToLock || w.current?.alt !== 'lock' || !w.hud?.touch) {
      w.lockHint = null;
      return;
    }
    this.hintT -= dt;
    if (this.hintT > 0) {
      if (w.lockHint && !w.lockHint.alive()) w.lockHint = null;
      return;
    }
    this.hintT = 0.16;
    w.lockHint = this.pick(spec);
  }

  /** Seconds the candidate has been out of sight (one ray per 0.1 s from just above the aim origin). */
  private blocked(t: WeaponTarget, dt: number): number {
    this.losT -= dt;
    if (this.losT > 0) return this.blockedT;
    this.losT = 0.1;
    const w = this.w;
    _o.copy(w.aimOrigin);
    _o.y += 0.6;
    _v.copy(t.pos).sub(_o);
    const dist = _v.length();
    if (dist < 2) {
      this.blockedT = 0;
      return 0;
    }
    _v.multiplyScalar(1 / dist);
    const hit = w.hs.cast(_o, _v, dist, w.host?.excludeBody ?? null, true);
    // something in between that is not the target itself (a hit inside its radius is the target)
    const clear = !hit || hit.distance >= dist - Math.max(2.5, t.radius * 1.1);
    this.blockedT = clear ? 0 : this.blockedT + 0.1;
    return this.blockedT;
  }

  /** Lock range of this target for this weapon (per-kind override, else the weapon's). */
  private rangeFor(spec: LockSpec, t: WeaponTarget): number {
    return spec.rangeByKind?.[t.kind] ?? spec.range;
  }

  /** The live target closest to the aim ray within range / cone (angular size counts for big things). */
  private pick(spec: LockSpec): WeaponTarget | null {
    const w = this.w;
    const o = w.aimOrigin, d = w.aimDir;
    let maxR = this.maxRangeOf.get(spec);
    if (maxR === undefined) {
      maxR = spec.range;
      for (const r of Object.values(spec.rangeByKind ?? {})) if (typeof r === 'number' && r > maxR) maxR = r;
      this.maxRangeOf.set(spec, maxR);
    }
    const list = w.targets(o, maxR, this.list);
    const cone = spec.cone, kinds = spec.kinds;
    let best: WeaponTarget | null = null;
    let bestA = Infinity;
    for (const t of list) {
      if (!kinds.includes(t.kind) || !t.alive() || t.stealth >= 1 || t.key === 'player') continue;
      _v.copy(t.pos).sub(o);
      const dist = _v.length();
      const range = this.rangeFor(spec, t);
      if (dist < 4 || dist > range) continue;
      const ang = Math.acos(THREE.MathUtils.clamp(_v.dot(d) / dist, -1, 1)) - Math.atan(t.radius / dist);
      if (ang > cone) continue;
      // prefer the ray, then the closer one
      const score = Math.max(0, ang) + dist / range * 0.05;
      if (score < bestA) {
        bestA = score;
        best = t;
      }
    }
    return best;
  }

  private inReach(t: WeaponTarget, range: number, cone: number): boolean {
    const w = this.w;
    _v.copy(t.pos).sub(w.aimOrigin);
    const dist = _v.length();
    if (dist > range) return false;
    if (dist < 1) return true;
    return Math.acos(THREE.MathUtils.clamp(_v.dot(w.aimDir) / dist, -1, 1)) - Math.atan(t.radius / dist) < cone;
  }

  private setTone(s: 'none' | 'seek' | 'lock'): void {
    const L = this.w.lock;
    if (L.tone === s) return;
    L.tone = s;
    this.ctx.events.emit('lockTone', { state: s });
  }
}
