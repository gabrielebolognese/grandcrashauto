import type * as THREE from 'three';
import type { SurfaceMaterial } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { newWaterInfo, type WaterInfo } from '../../terrain/gen/water';
import type { Pose } from '../../world/types';

/** What the flat world answers (LOCAL coordinates). */
export interface FlatAnswers {
  /** Surface height at (x, z): 0, or the water floor under broken ice. */
  height(x: number, z: number): number;
  surface(x: number, z: number): SurfaceMaterial;
  /** Open water at (x, z) (ice holes): its level, else null. */
  water(x: number, z: number): number | null;
  /** Tyre grip multiplier (W03 surfaceInfoAt): ice 0.5. */
  grip(x: number, z: number): number;
  /** Reset / respawn pose (LOCAL): the flat world's centre, facing `yaw`. */
  respawn(yaw: number): Pose;
  /** Night asphalt counts as a highway (turbo recharge bonus). */
  highway(): boolean;
}

interface Patch {
  obj: Record<string, unknown>;
  key: string;
  had: boolean;
  prev: unknown;
}

/**
 * G07 · the query override. While a flat world is up, the world / terrain / highway QUERY methods answer flat
 * (instance-level own properties shadowing the class methods: the owners' files stay untouched, `restore()` puts the
 * exact previous state back, own properties included). Everything that asks "what is under me" through ctx.world /
 * ctx.terrain / ctx.highways (vehicles, planes' crash checks, spawn planners, water, teleports, cameras, D04 craters,
 * tree breaks) sees the floor. Also kills the biome sky (biomeHere null) and every tree / crater write on the hidden
 * Earth.
 */
export class QueryOverride {
  private patches: Patch[] = [];
  private info: WaterInfo = newWaterInfo();
  private sInfo = { surf: 'concrete', grip: 1, sink: 0, cover: '', biome: 'flat' };
  private pose: Pose = { position: { x: 0, y: 0, z: 0 }, yaw: 0 };

  get active(): boolean {
    return this.patches.length > 0;
  }

  install(ctx: GameContext, a: FlatAnswers): void {
    this.restore();
    const W = ctx.world as unknown as Record<string, unknown>;
    const T = ctx.terrain as unknown as Record<string, unknown> | undefined;
    const H = ctx.highways as unknown as Record<string, unknown> | undefined;
    const info = this.info;
    const sInfo = this.sInfo;
    const respawn = (yaw: number): Pose => {
      const p = a.respawn(yaw);
      this.pose.position.x = p.position.x;
      this.pose.position.y = p.position.y;
      this.pose.position.z = p.position.z;
      this.pose.yaw = p.yaw;
      // a fresh object: callers keep / shift it
      return { position: { ...this.pose.position }, yaw: this.pose.yaw };
    };
    const waterInfo = (x: number, z: number, out?: WaterInfo): WaterInfo => {
      const o = out ?? info;
      const w = a.water(x, z);
      const g = a.height(x, z);
      o.ground = g;
      o.flowX = 0;
      o.flowZ = 0;
      if (w === null) {
        o.level = NaN;
        o.depth = 0;
        o.kind = 'none';
        o.bodyId = '';
      } else {
        o.level = w;
        o.depth = Math.max(0, w - g);
        o.kind = 'sea';
        o.bodyId = 'sea';
      }
      return o;
    };
    // ── ctx.world ──
    this.patch(W, 'groundHeightAt', (x: number, z: number) => a.height(x, z));
    this.patch(W, 'groundHeightNear', (x: number, _y: number, z: number) => a.height(x, z));
    this.patch(W, 'surfaceAt', (x: number, z: number) => a.surface(x, z));
    this.patch(W, 'findRespawn', (_p: THREE.Vector3, yaw: number) => respawn(yaw));
    this.patch(W, 'isDeepWater', (x: number, z: number) => a.water(x, z) !== null);
    this.patch(W, 'oceanDistance', () => 0);
    this.patch(W, 'isOnHighway', () => a.highway());
    this.patch(W, 'districtAt', () => (a.highway() ? 'highway' : 'residential'));
    // ── ctx.terrain ──
    if (T) {
      this.patch(T, 'heightAt', (x: number, z: number) => a.height(x, z));
      this.patch(T, 'surfaceAt', (x: number, z: number) => a.surface(x, z));
      this.patch(T, 'waterAt', (x: number, z: number) => a.water(x, z));
      this.patch(T, 'oceanDistance', () => 0);
      this.patch(T, 'isReady', () => true);
      this.patch(T, 'seaDistance', () => ({ c: 1e5, cliff: 0, noise: false }));
      this.patch(T, 'biomeHere', () => null);
      this.patch(T, 'surfaceInfoAt', (x: number, z: number) => {
        sInfo.surf = a.surface(x, z);
        sInfo.grip = a.grip(x, z);
        return sInfo;
      });
      this.patch(T, 'waterInfo', waterInfo);
      this.patch(T, 'treesNear', () => 0);
      this.patch(T, 'hitTrees', () => 0);
      this.patch(T, 'blastTrees', () => 0);
      this.patch(T, 'breakAt', () => 0);
      this.patch(T, 'charTrees', () => 0);
      this.patch(T, 'addModifier', () => 0);
      this.patch(T, 'riverSurge', () => false);
    }
    // ── ctx.highways ──
    if (H) {
      this.patch(H, 'roadHeightAt', () => null);
      this.patch(H, 'isOnHighway', () => a.highway());
      this.patch(H, 'inTunnel', () => false);
      this.patch(H, 'restStopAt', () => false);
      this.patch(H, 'findRespawn', (_p: THREE.Vector3, yaw: number) => respawn(yaw));
      this.patch(H, 'isReady', () => true);
    }
  }

  /** Only methods the object really has (optional members stay absent). */
  private patch(obj: Record<string, unknown>, key: string, fn: (...args: never[]) => unknown): void {
    if (typeof obj[key] !== 'function') return;
    const had = Object.prototype.hasOwnProperty.call(obj, key);
    this.patches.push({ obj, key, had, prev: had ? obj[key] : undefined });
    obj[key] = fn;
  }

  restore(): void {
    for (let i = this.patches.length - 1; i >= 0; i--) {
      const p = this.patches[i];
      if (p.had) p.obj[p.key] = p.prev;
      else delete p.obj[p.key];
    }
    this.patches.length = 0;
  }
}
