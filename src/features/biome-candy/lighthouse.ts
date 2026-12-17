import * as THREE from 'three';
import { CONFIG } from '../../config';
import { len2 } from '../../core/math';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { GameContext } from '../../game/contracts';
import { lakeWobble } from '../../terrain/gen/height';
import { hash2, noiseFor } from '../../terrain/gen/noise';
import { Acc, ball, lathe, lin } from '../../terrain/models/candyGeo';
import type { DestructibleHandle } from '../damage/types';
import type { SodaLake, SodaLakes } from './soda';

/**
 * B18 · waffle-cone lighthouses: about 1 soda lake in 3 has one on its shore (angle by hash): a 30 m waffle-cone tower
 * (checkered wafer), a chocolate gallery, a lit lamp room under a strawberry scoop with a cherry, and at night a beam
 * sweeping over the soda. Drawn for the soda lakes soda.ts tracks (≤ 32): tower 1 draw, lamp 1, beam 1 (night only,
 * additive). Every one within 1.2 km is a D01 target (hp 900): destroyed = gone (candy chips, a candy blast at the
 * lamp) until a world restore. Positions ABSOLUTE, matrices LOCAL (the meshes are `noOriginShift` at the origin,
 * rewritten on every set change / origin shift / destruction).
 */

const MAXL = 32;
const SALT = 6931;
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _y = new THREE.Vector3(0, 1, 0);

interface House {
  key: number;
  ax: number;
  az: number;
  y: number;
  yaw: number;
  dmg: DestructibleHandle | null;
}

export class Lighthouses {
  readonly tower: THREE.InstancedMesh;
  readonly lamp: THREE.InstancedMesh;
  readonly beam: THREE.InstancedMesh;
  private readonly mats: THREE.Material[] = [];
  private houses: House[] = [];
  private setV = -1;
  readonly destroyed = new Set<number>();
  stats = { lighthouses: 0, destroyed: 0 };

  constructor(
    private ctx: GameContext,
    private soda: SodaLakes,
  ) {
    const acc = new Acc();
    const w1 = lin(0xe0b070);
    const w2 = lin(0xc89050);
    const choc = lin(0x6a3a22);
    const scoop = lin(0xffa0b8);
    // the waffle cone (wide foot, narrow top), checkered by height band × angle band
    lathe(acc, [5.2, 0, 4.6, 8, 3.8, 18, 3.0, 28, 2.9, 30], 18, (y01, a01) => ((Math.floor(y01 * 10) + Math.floor(a01 * 12)) % 2 ? w1 : w2));
    // chocolate gallery + rail
    lathe(acc, [2.9, 30, 4.2, 30.2, 4.3, 31.2, 2.6, 31.4], 18, () => choc);
    // the scoop over the lamp room, dripping, and a cherry
    lathe(acc, [3.4, 35, 3.7, 35.6, 3.5, 37.5, 2.6, 39.2, 1.2, 40.2, 0, 40.5], 18, () => scoop);
    ball(acc, 0.4, 41.1, 0, 0.8, lin(0xff3a4a), 1);
    const towerMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.6 });
    towerMat.name = 'candy.lighthouse';
    this.tower = new THREE.InstancedMesh(acc.geometry(), towerMat, MAXL);
    const lampGeo = new THREE.CylinderGeometry(2.3, 2.3, 3.6, 12);
    lampGeo.translate(0, 31.4 + 1.8, 0);
    const lampMat = new THREE.MeshBasicMaterial({ color: 0xfff0b0 });
    lampMat.name = 'candy.lighthouseLamp';
    this.lamp = new THREE.InstancedMesh(lampGeo, lampMat, MAXL);
    // the beam: a long thin cone along +X from the lamp, additive, rotated per frame
    const beamGeo = new THREE.ConeGeometry(14, 260, 10, 1, true);
    beamGeo.rotateZ(Math.PI / 2);
    beamGeo.translate(130, 0, 0);
    const beamMat = new THREE.MeshBasicMaterial({ color: 0xffe8c0, transparent: true, opacity: 0.12, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide });
    beamMat.name = 'candy.lighthouseBeam';
    this.beam = new THREE.InstancedMesh(beamGeo, beamMat, MAXL);
    for (const m of [this.tower, this.lamp, this.beam]) {
      m.userData.owner = 'candy';
      m.userData.noOriginShift = true;
      m.frustumCulled = false;
      m.count = 0;
      this.mats.push(m.material as THREE.Material);
    }
    this.tower.castShadow = true;
    this.beam.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  }

  materials(): { material: THREE.Material; instanced: true; geometry: THREE.BufferGeometry }[] {
    return [
      { material: this.tower.material as THREE.Material, instanced: true, geometry: this.tower.geometry },
      { material: this.lamp.material as THREE.Material, instanced: true, geometry: this.lamp.geometry },
      { material: this.beam.material as THREE.Material, instanced: true, geometry: this.beam.geometry },
    ];
  }

  /** Does this soda lake have a lighthouse? */
  static has(lake: SodaLake): boolean {
    return hash2(CONFIG.game.seed, lake.key, 3, SALT) < 0.35;
  }

  /** Rebuild the list from the soda lakes (when their set changed). */
  private rebuild(): void {
    for (const h of this.houses) h.dmg?.unregister();
    this.houses.length = 0;
    const seed = CONFIG.game.seed;
    const n = noiseFor(seed);
    const T = this.ctx.terrain;
    const o = this.ctx.origin.offset;
    for (const L of this.soda.lakes.values()) {
      if (this.houses.length >= MAXL) break;
      if (!Lighthouses.has(L) || this.destroyed.has(L.key)) continue;
      const a = hash2(seed, L.key, 5, SALT + 1) * Math.PI * 2;
      const dx = Math.cos(a);
      const dz = Math.sin(a);
      const wob = lakeWobble(n, L.L, L.ax + dx * L.r0, L.az + dz * L.r0);
      const r = L.r0 * wob + 12;
      const ax = L.ax + dx * r;
      const az = L.az + dz * r;
      let y = L.level;
      try {
        const h = T?.heightAt(ax - o.x, az - o.z);
        if (h !== undefined && Number.isFinite(h)) y = Math.max(L.level, h) - 0.5;
      } catch {
        /* keep */
      }
      this.houses.push({ key: L.key, ax, az, y, yaw: a, dmg: null });
    }
    this.stats.lighthouses = this.houses.length;
    this.writeStatic();
  }

  /** Tower + lamp matrices (LOCAL). */
  private writeStatic(): void {
    const o = this.ctx.origin.offset;
    let k = 0;
    for (const h of this.houses) {
      _q.setFromAxisAngle(_y, h.yaw);
      _m.compose(_p.set(h.ax - o.x, h.y, h.az - o.z), _q, _s.set(1, 1, 1));
      this.tower.setMatrixAt(k, _m);
      this.lamp.setMatrixAt(k, _m);
      k++;
    }
    this.tower.count = this.lamp.count = k;
    this.tower.instanceMatrix.needsUpdate = true;
    this.lamp.instanceMatrix.needsUpdate = true;
  }

  update(): void {
    const v = this.soda.stats.rebuilds;
    if (v !== this.setV) {
      this.setV = v;
      this.rebuild();
    }
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const cam = ctx.engine.camera.position;
    // D01 targets within 1.2 km
    if (ctx.damage) {
      for (const h of this.houses) {
        const d = len2(h.ax - o.x - cam.x, h.az - o.z - cam.z);
        if (!h.dmg && d < 1200) {
          const key = h.key;
          h.dmg = ctx.damage.register({
            kind: 'structure',
            material: 'candy',
            center: new THREE.Vector3(h.ax - o.x, h.y + 18, h.az - o.z),
            half: new THREE.Vector3(4.5, 20, 4.5),
            hp: 900,
            height: 41,
            onHit: () => undefined,
            onDestroyed: () => queueMicrotask(() => this.destroy(key)),
          });
        } else if (h.dmg && d > 1500) {
          h.dmg.unregister();
          h.dmg = null;
        }
      }
    }
    // the beams sweep at night
    const night = GLOBAL_UNIFORMS.uNight.value;
    this.beam.visible = night > 0.12 && this.houses.length > 0;
    if (this.beam.visible) {
      const t = GLOBAL_UNIFORMS.uTime.value;
      let k = 0;
      for (const h of this.houses) {
        _q.setFromAxisAngle(_y, h.yaw + t * 0.7);
        _m.compose(_p.set(h.ax - o.x, h.y + 33.2, h.az - o.z), _q, _s.set(1, 1, 1));
        this.beam.setMatrixAt(k++, _m);
      }
      this.beam.count = k;
      this.beam.instanceMatrix.needsUpdate = true;
      (this.beam.material as THREE.MeshBasicMaterial).opacity = 0.05 + 0.1 * night;
    }
  }

  /** A lighthouse goes (D01 hp out): candy chips, a candy blast at the lamp. */
  private destroy(key: number): void {
    const i = this.houses.findIndex((h) => h.key === key);
    if (i < 0) return;
    const h = this.houses[i];
    this.houses.splice(i, 1);
    this.destroyed.add(key);
    this.stats.destroyed++;
    try {
      h.dmg?.unregister();
    } catch {
      /* gone */
    }
    const o = this.ctx.origin.offset;
    _p.set(h.ax - o.x, h.y + 30, h.az - o.z);
    this.ctx.damage?.debris.burst(_p, { count: 18, size: 1.2, look: 'candy', color: 0xe0b070, velocity: new THREE.Vector3(0, 6, 0), speed: 14 });
    this.ctx.fx.blast?.({ position: _p.clone(), tier: 'medium', style: 'candy', damage: false, source: 'candy.lighthouse' });
    this.ctx.fx.dust(_p.set(h.ax - o.x, h.y + 4, h.az - o.z), 3, 0xe0b070);
    this.writeStatic();
  }

  onOriginShift(): void {
    this.writeStatic();
  }

  restore(): void {
    this.destroyed.clear();
    this.setV = -1;
  }

  dispose(): void {
    for (const h of this.houses) h.dmg?.unregister();
    this.houses.length = 0;
    for (const m of [this.tower, this.lamp, this.beam]) {
      m.removeFromParent();
      m.geometry.dispose();
      m.dispose();
    }
    for (const m of this.mats) m.dispose();
  }
}
