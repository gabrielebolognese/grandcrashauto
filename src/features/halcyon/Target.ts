import * as THREE from 'three';
import type { InterceptExternal, InterceptSource } from '../../missiles/Intercept';
import type { MissileSystem } from '../../missiles/MissileSystem';
import { DECK_Z0, PODS } from './model';
import type { Halcyon } from './Halcyon';
import type { HalcyonSystem } from './System';

/**
 * T7-N02-b · P02 SHOOT DOWN on the Halcyon: every intact Halcyon is a SHOOT DOWN candidate (id −1000 − ship id). The
 * firing slot sits behind the stern, 70 m outboard of the chosen pod's side and 32 m up, so the line of sight to the
 * pod passes clear of the pod behind it (pods 1 / 5 and 2 / 6 share a line). The pod is the first healthy one in
 * order (pod 1 first); it is kept while the intercept runs; it burning / tearing off / the ship falling = the kill.
 */

const ID0 = -1000;
const _l = new THREE.Vector3();

class HalcyonTarget implements InterceptExternal {
  readonly pos = new THREE.Vector3();
  readonly vel = new THREE.Vector3();
  readonly look = new THREE.Vector3();
  readonly span = 160;
  yaw = 0;
  hit = false;
  name = '';
  lockKey = '';
  pod = 0;

  constructor(
    readonly ship: Halcyon,
    private readonly isActive: () => boolean,
  ) {}

  get id(): number {
    return ID0 - this.ship.id;
  }

  refresh(): boolean {
    const S = this.ship;
    if (S.dead || S.split) return false;
    // a fresh pick (not while this one is being intercepted): the first pod still turning
    if (!this.isActive()) {
      const P = S.pods[this.pod];
      if (!P || P.lost || P.burning) {
        const i = S.pods.findIndex((p) => !p.lost && !p.burning);
        this.pod = i < 0 ? 0 : i;
      }
    }
    const i = this.pod;
    const P = S.pods[i];
    this.hit = S.falling || !P || P.lost || P.burning;
    this.name = `Halcyon pod ${i + 1}`;
    this.lockKey = `halcyon:${S.id}:${i}`;
    const side = Math.sign(PODS[i].x) || 1;
    S.toWorld(_l.set(PODS[i].x + side * 70, PODS[i].y + 32, DECK_Z0 - 40), this.pos);
    S.podWorld(i, this.look);
    this.vel.copy(S.vel);
    this.yaw = S.heading;
    return true;
  }
}

export class HalcyonTargets implements InterceptSource {
  private readonly cache = new Map<Halcyon, HalcyonTarget>();
  private ms: MissileSystem | null = null;

  constructor(private sys: HalcyonSystem) {}

  /** Joins the SHOOT DOWN interceptor (once MissileSystem exists). */
  attach(): void {
    if (this.ms) return;
    const ms = this.sys.ctx.missiles as MissileSystem | undefined;
    if (!ms?.interceptor?.sources) return;
    this.ms = ms;
    ms.interceptor.sources.push(this);
  }

  private of(S: Halcyon): HalcyonTarget {
    let t = this.cache.get(S);
    if (!t) {
      const id = ID0 - S.id;
      t = new HalcyonTarget(S, () => this.ms?.interceptor.id === id);
      this.cache.set(S, t);
    }
    return t;
  }

  get(id: number): InterceptExternal | null {
    if (id > ID0) return null;
    for (const S of this.sys.ships) if (ID0 - S.id === id) return S === this.sys.player ? null : this.of(S);
    return null;
  }

  list(out: InterceptExternal[]): void {
    for (const S of this.sys.ships) {
      if (S.split || S.dead || S === this.sys.player) continue;
      out.push(this.of(S));
    }
    // forget removed ships
    if (this.cache.size > this.sys.ships.length) for (const S of this.cache.keys()) if (!this.sys.ships.includes(S)) this.cache.delete(S);
  }

  dispose(): void {
    if (this.ms) {
      const L = this.ms.interceptor.sources;
      const i = L.indexOf(this);
      if (i >= 0) L.splice(i, 1);
    }
    this.ms = null;
    this.cache.clear();
  }
}
