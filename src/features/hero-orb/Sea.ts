import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import type { GameContext } from '../../game/contracts';
import type { FxKit } from '../../fx/kit';
import { waterWall } from '../../fx/WorldFx';
import { ORB } from './config';

const MAXQ = 12;
const _c = new THREE.Vector3();
const _ax = new THREE.Vector3(1, 0, 0);
const _v = new THREE.Vector3();
const _t = { x: 0, y: 0, z: 0 };
const _lv = { x: 0, y: 0, z: 0 };
const _av = { x: 0, y: 0, z: 0 };

/**
 * H07 slice C · the sea answers the orb. A burst on the water raises a ring curtain (F09 `waterWall`) that rolls out
 * as a train of shrinking crests to 4 orb radii; every real ship inside the ring (any burst: a harbour hit from the quay
 * too) is shoved outward and heeled hard when the crest reaches her (small boats capsize past 70°, a liner lurches).
 * Kinematic rail ships are taken off their rails (SH01 grab → release with the shove), free hulls get the Δv directly.
 * Far / impostor ships (no body) are left alone: materialising them on the blast frame would be a hitch.
 */
export class OrbSea {
  /** Ring curtain: centre (LOCAL), water level, game seconds since the burst, crests emitted, live. */
  private readonly at = new THREE.Vector3();
  private waterY = 0;
  private t = -1;
  private crests = 0;
  private r0 = 0;
  private reach = 0;
  private height = 0;
  private wet = false;
  // ships: ids + the game time their crest arrives + the shove strength 0..1 (typed arrays for the numbers)
  private readonly ids: string[] = [];
  private readonly due = new Float64Array(MAXQ);
  private readonly k = new Float32Array(MAXQ);
  private n = 0;
  rolled = 0;

  constructor(private readonly ctx: GameContext) {}

  /** The burst. water = on the sea (the curtain + crests); ships within `reach` are queued either way. */
  start(at: THREE.Vector3, waterY: number, water: boolean, dome: number, reach: number, kit: FxKit | null): void {
    this.at.set(at.x, waterY, at.z);
    this.waterY = waterY;
    this.r0 = dome * 0.55;
    this.reach = reach;
    this.height = Math.min(160, 40 + dome * 0.55);
    this.crests = 0;
    this.wet = water;
    this.t = water ? 0 : -1;
    if (water && kit) {
      try {
        // the wall of water thrown up round the dome
        waterWall(kit, this.at, _ax, 0, this.r0, _v.set(0, 0, 0), this.height, waterY);
      } catch (err) {
        reportError('[heroOrb] water wall failed', err);
      }
    }
    this.queueShips(water);
  }

  private queueShips(water: boolean): void {
    this.n = 0;
    this.ids.length = 0;
    const ships = this.ctx.ships;
    if (!ships) return;
    const speed = Math.max(10, ORB.sea.speed);
    try {
      for (const s of ships.list()) {
        if (this.n >= MAXQ) break;
        const b = s.body;
        if (!s.visual || !b || s.state === 'held' || s.state === 'sinking') continue;
        const p = b.translation(_t);
        const dx = p.x - this.at.x, dz = p.z - this.at.z;
        const d = Math.sqrt(dx * dx + dz * dz);
        if (d > this.reach) continue;
        this.ids.push(s.id);
        // a water burst: the crest's speed; a land burst (the quay): the shock ring's air front
        const arrive = water ? Math.max(0, d - this.r0) / speed : d / 340;
        this.due[this.n] = arrive;
        this.k[this.n] = Math.max(0.25, 1 - d / this.reach) * (water ? 1 : 0.6);
        this.n++;
      }
    } catch (err) {
      reportError('[heroOrb] ship queue failed', err);
    }
    if (this.n > 0 && this.t < 0) this.t = 0;
  }

  /** Game dt (slow-mo slows the crests too). */
  update(dt: number, kit: FxKit | null): void {
    if (this.t < 0) return;
    this.t += dt;
    const S = ORB.sea;
    // the crests: a train of shrinking ring curtains rolling out
    if (this.wet && this.crests < S.crests) {
      const next = (this.crests + 1) * S.every;
      if (this.t >= next) {
        this.crests++;
        const r = this.r0 + Math.max(10, S.speed) * this.t;
        if (r < this.reach && kit) {
          const fall = 1 - this.crests / (S.crests + 1);
          try {
            _c.copy(this.at);
            waterWall(kit, _c, _ax, 0, r, _v.set(0, 0, 0), Math.max(8, this.height * 0.45 * fall), this.waterY);
          } catch (err) {
            reportError('[heroOrb] crest failed', err);
          }
        }
      }
    }
    // the ships the crest reaches
    let left = 0;
    for (let i = 0; i < this.n; i++) {
      if (this.due[i] < 0) continue;
      if (this.t >= this.due[i]) {
        this.due[i] = -1;
        this.roll(this.ids[i], this.k[i]);
      } else left++;
    }
    if (left === 0 && (!this.wet || this.crests >= S.crests)) this.stop();
  }

  /** Shove one ship outward and heel her over (top away from the burst). */
  private roll(id: string, k: number): void {
    const S = ORB.sea;
    if (rollShip(this.ctx, id, this.at.x, this.at.z, k, S.push, S.roll, S.heavyK, 2.5)) this.rolled++;
  }

  stop(): void {
    this.t = -1;
    this.n = 0;
    this.ids.length = 0;
    this.crests = 0;
  }

  shift(dx: number, dz: number): void {
    this.at.x -= dx;
    this.at.z -= dz;
  }
}

/**
 * Shove ship `id` away from LOCAL (cx, cz) and heel her over, top away (k 0..1 = strength at her distance; push m/s,
 * roll rad/s, heavyK = √tonnes softening: small boats go over, a liner only lurches; up = m/s heave). Rail ships are
 * taken off their rails (SH01 grab → release with the shove). Shared by H07's sea and F09's water hammer.
 */
export function rollShip(ctx: GameContext, id: string, cx: number, cz: number, k: number, pushK: number, rollK: number, heavyK: number, up: number): boolean {
  const ships = ctx.ships;
  if (!ships) return false;
  try {
    const info = ships.get(id);
    const b0 = info?.body;
    if (!info || !b0 || !info.visual) return false;
    const p = b0.translation(_t);
    let ox = p.x - cx, oz = p.z - cz;
    const l = Math.sqrt(ox * ox + oz * oz) || 1;
    ox /= l;
    oz /= l;
    const spec = ships.specs[info.type];
    const mT = spec ? spec.displacement : 2000;
    const heavy = 1 / (1 + Math.sqrt(mT) / heavyK);
    const push = pushK * k * (0.35 + 0.65 * heavy);
    const w = rollK * k * heavy;
    // up × outward: the deck tips away from the burst
    const axx = oz, axz = -ox;
    if (!b0.isDynamic()) {
      const h = ships.grab?.(id);
      if (!h) return false;
      const v = h.body.linvel(_lv);
      _lv.x = v.x + ox * push;
      _lv.y = up * k;
      _lv.z = v.z + oz * push;
      _av.x = axx * w;
      _av.y = 0;
      _av.z = axz * w;
      h.release(_lv, _av);
    } else {
      const v = b0.linvel(_lv);
      _lv.x = v.x + ox * push;
      _lv.y = v.y + up * k;
      _lv.z = v.z + oz * push;
      b0.setLinvel(_lv, true);
      const a = b0.angvel(_av);
      _av.x = a.x + axx * w;
      _av.z = a.z + axz * w;
      b0.setAngvel(_av, true);
    }
    return true;
  } catch (err) {
    reportError('[sea] ship roll failed', err);
    return false;
  }
}
