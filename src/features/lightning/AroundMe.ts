import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { CELL, RAMP } from '../../fx/textures';
import { SS } from '../stormstrike/config';
import type { StormStrikeApi } from '../stormstrike/StormStrike';
import { newTarget, type StrikeTarget } from '../stormstrike/Targeting';
import { LC } from './config';
import { fxKit, nearestCar, rr } from './util';

interface TowerLike {
  base: THREE.Vector3;
  height: number;
  broken: boolean;
}

const _pt = new THREE.Vector3();
const _c = new THREE.Vector3();
const _f = new THREE.Vector3();
const _me = new THREE.Vector3();

/**
 * F05 · "Lightning around me": strikes hunting around the player in ANY weather (8/min by default, 2–30, phones ≤ 10)
 * plus F06's chaos contribution. Each strike scans 6 candidate points 40–400 m away (300–2500 m when flying), one per
 * frame (≤ 1 ray per frame), 60 % of the strikes inside the camera's forward 120° cone; the best target wins
 * (height − 0.5·distance, crowds ×1.5, cars ×1.3) and goes through E03's strike() so every bolt looks, flashes and
 * thunders like a storm bolt. The tallest tower in range is a lightning rod (hit 3× more often, glowing between hits).
 */
export class AroundMe {
  on = false;
  /** Strikes per minute added by F06's chaos director (Lively 1 … Apocalypse 12). */
  chaosRate = 0;
  strikes = 0;
  coneStrikes = 0;
  private next = 1.5;
  private scanning = false;
  private k = 0;
  private cone = false;
  private flying = false;
  private center = new THREE.Vector3();
  private fwdX = 0;
  private fwdZ = 1;
  private best: StrikeTarget = newTarget();
  private tmp: StrikeTarget = newTarget();
  private bestScore = -Infinity;
  private burstLeft = 0;
  private burstGap = 2;
  private burstT = 0;
  private forced = 0;
  rod: TowerLike | null = null;
  private rodT = 0;
  private rodGlowT = 0;

  constructor(
    private ctx: GameContext,
    private S: StormStrikeApi,
  ) {}

  /** Effective strikes per minute right now (toggle rate + chaos, phone cap). */
  get rate(): number {
    let r = (this.on ? LC.aroundRate : 0) + Math.max(0, this.chaosRate);
    if (this.ctx.quality.isMobile) r = Math.min(r, LC.phoneMaxRate);
    return r;
  }

  /** n strikes around the player over `seconds` (F06 `lightning.burst`, `lightning burst`). */
  burst(n = 5, seconds = 10): void {
    this.burstLeft = Math.max(1, Math.min(30, Math.round(n)));
    this.burstGap = Math.max(0.3, seconds / this.burstLeft);
    this.burstT = 0;
  }

  /** One "around me" strike as soon as possible (agent / god button). */
  strikeSoon(): void {
    this.forced++;
  }

  update(dt: number): void {
    const { ctx } = this;
    this.rodT -= dt;
    if (this.rodT <= 0) {
      this.rodT = 1;
      this.findRod();
    }
    if (this.on && this.rod) this.rodGlow(dt);
    if (ctx.game.state !== 'driving') return;
    if (this.scanning) {
      this.scanStep();
      return;
    }
    if (this.forced > 0) {
      this.forced--;
      this.begin();
      return;
    }
    if (this.burstLeft > 0) {
      this.burstT -= dt;
      if (this.burstT <= 0) {
        this.burstT = this.burstGap * rr(0.6, 1.4);
        this.burstLeft--;
        this.begin();
        return;
      }
    }
    const rate = this.rate;
    if (rate <= 0) {
      this.next = Math.min(this.next, 1.2);
      return;
    }
    this.next -= dt;
    if (this.next <= 0) {
      this.next = (60 / Math.max(0.5, rate)) * rr(0.55, 1.45);
      this.begin();
    }
  }

  private ring(): number[] {
    return this.flying ? LC.airRadius : LC.radius;
  }

  /** Start a strike: maybe your plane, maybe the lightning rod, else a 6-candidate scan over the next frames. */
  private begin(): void {
    const { ctx, S } = this;
    this.flying = ctx.game.mode === 'plane' && ctx.planes.active;
    S.playerPos(this.center);
    const cam = ctx.engine.camera;
    cam.getWorldDirection(_f);
    _f.y = 0;
    if (_f.lengthSq() < 1e-6) _f.set(0, 0, 1);
    _f.normalize();
    this.fwdX = _f.x;
    this.fwdZ = _f.z;
    this.cone = Math.random() < LC.coneShare;
    const sup = Math.random() < SS.superChance;
    // flying with "around me" on: some bolts go for your plane (E03: St. Elmo's warning, then part damage)
    if (this.flying && Math.random() < LC.planeChance && S.planes.player()) {
      if (S.strikePlayer(sup)) {
        this.count(true);
        return;
      }
    }
    // the lightning rod
    const rod = this.rod;
    if (rod && !rod.broken && Math.random() < LC.rodBonus / (LC.rodBonus + LC.candidates)) {
      const t = this.best;
      t.kind = 'structure';
      t.sub = 'tower';
      t.position.set(rod.base.x, rod.base.y + rod.height, rod.base.z);
      t.height = rod.height;
      t.score = rod.height;
      t.ref = rod;
      if (!this.cone || this.inCone(t.position.x, t.position.z)) {
        this.fire(sup);
        return;
      }
    }
    this.scanning = true;
    this.k = 0;
    this.bestScore = -Infinity;
  }

  private inCone(x: number, z: number): boolean {
    const dx = x - this.center.x, dz = z - this.center.z;
    const d = Math.hypot(dx, dz);
    if (d < 1) return true;
    return (dx * this.fwdX + dz * this.fwdZ) / d >= Math.cos((LC.coneDeg * Math.PI) / 360);
  }

  private inRing(x: number, z: number): boolean {
    const [r0, r1] = this.ring();
    const d = Math.hypot(x - this.center.x, z - this.center.z);
    return d >= r0 && d <= r1;
  }

  /** One candidate per frame (≤ 1 physics ray + one car query). */
  private scanStep(): void {
    const { ctx, S } = this;
    const [r0, r1] = this.ring();
    const half = (LC.coneDeg * Math.PI) / 360;
    const base = Math.atan2(this.fwdX, this.fwdZ);
    const ang = this.cone ? base + rr(-half, half) * 0.95 : Math.random() * Math.PI * 2;
    const r = r0 + (r1 - r0) * Math.pow(Math.random(), 1.3);
    const px = this.center.x + Math.sin(ang) * r;
    const pz = this.center.z + Math.cos(ang) * r;
    const t = S.targeting.pick(px, pz, this.tmp, { planes: false, radius: LC.searchRadius });
    let score = this.weigh(t.score, t.kind === 'npc' ? LC.weights.crowd : t.kind === 'car' ? LC.weights.car : 1);
    // traffic / parked cars near the point (E03's scan only sees the one under its ray)
    if (!this.flying) {
      const gy = S.targeting.ground(px, pz);
      const dc = nearestCar(ctx, _pt.set(px, gy + 1, pz), LC.searchRadius, _c);
      if (dc >= 0) {
        const cs = this.weigh(1.6 - 0.5 * dc, LC.weights.car);
        if (cs > score && this.inRing(_c.x, _c.z)) {
          t.kind = 'car';
          t.sub = 'car';
          t.position.set(_c.x, _c.y + 0.75, _c.z);
          t.height = 1.6;
          t.score = 1.6 - 0.5 * dc;
          t.ref = null;
          score = cs;
        }
      }
    }
    // keep every strike in the ring (and in the cone for cone strikes): else the open ground / water at the point
    if (!this.inRing(t.position.x, t.position.z) || (this.cone && !this.inCone(t.position.x, t.position.z))) {
      const gy = S.targeting.ground(px, pz);
      const wy = S.targeting.water(px, pz, gy);
      t.kind = wy !== null ? 'water' : 'ground';
      t.sub = wy !== null ? 'water' : 'ground';
      t.position.set(px, wy ?? gy, pz);
      t.height = 0;
      t.score = 0;
      t.ref = null;
      score = 0;
    }
    if (score > this.bestScore || this.k === 0) {
      this.bestScore = score;
      const b = this.best;
      b.kind = t.kind;
      b.sub = t.sub;
      b.position.copy(t.position);
      b.height = t.height;
      b.score = t.score;
      b.ref = t.ref;
    }
    this.k++;
    if (this.k >= Math.max(1, Math.round(LC.candidates))) {
      this.scanning = false;
      this.fire(Math.random() < SS.superChance);
    }
  }

  private weigh(score: number, w: number): number {
    return score > 0 ? score * w : score / w;
  }

  private fire(sup: boolean): void {
    const b = this.best;
    const ok = this.S.strike({ to: b.position, exact: b, superbolt: sup, source: 'around' });
    if (!ok) {
      this.next = Math.min(this.next, 0.4);
      return;
    }
    this.count(this.inCone(b.position.x, b.position.z));
  }

  private count(inCone: boolean): void {
    this.strikes++;
    if (inCone) this.coneStrikes++;
  }

  /** The tallest standing tower within the strike ring: the lightning rod. */
  private findRod(): void {
    const list = (this.ctx.towers as unknown as { list?: TowerLike[] } | undefined)?.list;
    this.rod = null;
    if (!list?.length) return;
    const me = this.S.playerPos(_me);
    const flying = this.ctx.game.mode === 'plane' && this.ctx.planes.active;
    const [r0, r1] = flying ? LC.airRadius : LC.radius;
    let best = 0;
    for (const t of list) {
      if (t.broken || !(t.height > 0)) continue;
      const d = Math.hypot(t.base.x - me.x, t.base.z - me.z);
      if (d < r0 || d > r1) continue;
      if (t.height > best) {
        best = t.height;
        this.rod = t;
      }
    }
  }

  /** St. Elmo's glow on the rod's tip between strikes (fx glow pool, no draw call). */
  private rodGlow(dt: number): void {
    this.rodGlowT -= dt;
    if (this.rodGlowT > 0) return;
    this.rodGlowT = rr(0.12, 0.25);
    const rod = this.rod!;
    const k = fxKit(this.ctx);
    if (!k) return;
    const s = k.s;
    s.reset();
    s.x = rod.base.x + rr(-0.3, 0.3);
    s.y = rod.base.y + rod.height + rr(0, 0.6);
    s.z = rod.base.z + rr(-0.3, 0.3);
    s.vy = rr(0.2, 1);
    s.life = rr(0.25, 0.45);
    s.size0 = rr(1.6, 2.6);
    s.size1 = s.size0 * 1.5;
    s.heat = 1.6;
    s.cell = Math.random() < 0.3 ? CELL.STAR : CELL.GLOW;
    s.ramp = RAMP.SHOCK;
    s.tint(0.45, 0.65, 1, 0.75);
    k.glow.emit(s, k.time);
  }

  shift(dx: number, dz: number): void {
    this.center.x -= dx;
    this.center.z -= dz;
    this.best.position.x -= dx;
    this.best.position.z -= dz;
  }

  clear(): void {
    this.scanning = false;
    this.burstLeft = 0;
    this.forced = 0;
    this.next = Math.max(this.next, 1.5);
  }
}
