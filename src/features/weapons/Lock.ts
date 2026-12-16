import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { WeaponTarget } from './types';
import type { Weapons } from './Weapons';

const _v = new THREE.Vector3();

/**
 * Lock-on (X01 Slice B): while ALT is held with a `lock` weapon, the registered target closest to the aim ray
 * (inside the weapon's lockRange / lockCone and kinds) locks after lockTime s on it. Tone states seek / lock are
 * emitted as `lockTone` events (audio / F11) and drawn by the HUD (amber box filling up → green). A forced lock
 * (lockTarget: P02 hand-over, puppet, the agent) holds until the target dies or the weapon changes.
 */
export class Lock {
  private list: WeaponTarget[] = [];
  private scanT = 0;
  private lostT = 0;
  private forced = false;
  private candidate: WeaponTarget | null = null;

  constructor(private ctx: GameContext, private w: Weapons) {}

  reset(): void {
    const L = this.w.lock;
    L.target = null;
    L.progress = 0;
    L.locked = false;
    this.forced = false;
    this.candidate = null;
    this.setTone('none');
  }

  force(t: WeaponTarget | null): void {
    const L = this.w.lock;
    if (!t) return this.reset();
    L.target = t;
    L.progress = 1;
    L.locked = true;
    this.forced = true;
    this.setTone('lock');
  }

  update(dt: number, armed: boolean): void {
    const w = this.w;
    const L = w.lock;
    const def = w.current;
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
      if (L.locked && L.target && armed && spec && L.target.alive() && this.inReach(L.target, spec.range * 1.3, spec.cone * 3)) {
        this.setTone('lock');
        return;
      }
      if (L.target || L.progress) this.reset();
      return;
    }
    this.scanT -= dt;
    if (this.scanT <= 0) {
      this.scanT = 0.066;
      this.candidate = this.pick(spec.range, spec.cone, spec.kinds);
    }
    const c = this.candidate;
    if (L.locked && L.target && L.target.alive() && this.inReach(L.target, spec.range * 1.3, spec.cone * 3)) {
      this.setTone('lock');
      return;
    }
    if (c && c === L.target) {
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

  /** The live target closest to the aim ray within range / cone (angular size counts for big things). */
  private pick(range: number, cone: number, kinds: readonly string[]): WeaponTarget | null {
    const w = this.w;
    const o = w.aimOrigin, d = w.aimDir;
    const list = w.targets(o, range, this.list);
    let best: WeaponTarget | null = null;
    let bestA = Infinity;
    for (const t of list) {
      if (!kinds.includes(t.kind) || !t.alive() || t.stealth >= 1 || t.key === 'player') continue;
      _v.copy(t.pos).sub(o);
      const dist = _v.length();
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
