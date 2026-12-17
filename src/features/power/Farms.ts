import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import type { GameContext } from '../../game/contracts';
import { G, RAPIER, groups } from '../../core/Physics';
import { libMaterial } from '../../core/materials';
import { warmMaterials } from '../../core/warm';
import { reportError } from '../../core/debugOverlay';
import { Geo, rotorGeometry, turbineGeometry } from '../../terrain/scatterModels';
import type { StructureInstance } from '../structures/Streamer';
import type { StructureSite } from '../structures/types';
import { POWER } from './config';
import { farmLayoutJob, type FarmLayout } from './gen';
import { HUB_FWD, HUB_Y } from './parts';
import type { FarmHooks, PowerSystem, TurbRec } from './PowerSystem';

/**
 * S11 · wind farms at runtime: every farm the S01 streamer builds puts its turbines into ONE shared pair of
 * InstancedMeshes (towers incl. a monopile that only shows offshore, and rotors) = 2 draw calls for all farms.
 * Rotors turn (matrices rewritten each frame for the drawn farms), each a little out of phase. Turbines within the
 * proxy radius get a fixed cylinder + nacelle box (staticProp / metal) and are listed in `power.farmTurbines` so the
 * damage / rotor-clip / break pipeline of PowerSystem handles them like scatter turbines. Broken turbines / rotors are
 * remembered per farm key until `power reset`.
 */

const CAP = 320;
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _z = new THREE.Vector3(0, 0, 1);
const _up = new THREE.Vector3(0, 1, 0);
const ZERO = new THREE.Matrix4().makeScale(0, 0, 0);

/** The scatter turbine + a monopile with a yellow transition piece below its base (buried on land). */
function towerPileGeometry(): THREE.BufferGeometry {
  const g = new Geo();
  const t = turbineGeometry();
  const pos = t.getAttribute('position'), nor = t.getAttribute('normal'), col = t.getAttribute('color');
  for (let i = 0; i < pos.count; i++) {
    g.pos.push(pos.getX(i), pos.getY(i), pos.getZ(i));
    g.nor.push(nor.getX(i), nor.getY(i), nor.getZ(i));
    g.col.push(col.getX(i), col.getY(i), col.getZ(i));
  }
  t.dispose();
  g.frustum(10, -3.2, 2.5, -0.1, 2.3, new THREE.Color(0xf2c230), null);
  g.box(-3.4, -0.6, -3.4, 3.4, -0.1, 3.4, new THREE.Color(0x8a8f96));
  g.frustum(10, -45, 2.5, -3.2, 2.5, new THREE.Color(0x6f747a), null);
  return g.build();
}

interface LiveFarm {
  id: number;
  L: FarmLayout;
  slots: Int32Array;
  phase: Float32Array;
  standing: Uint8Array; // bit 1 tower, bit 2 rotor
  cols: (RAPIER_T.Collider | null)[];
  nacs: (RAPIER_T.Collider | null)[];
  recs: (TurbRec | null)[];
  hidden: boolean;
  dist: number;
}

export class WindFarms implements FarmHooks {
  readonly towers: THREE.InstancedMesh;
  readonly rotors: THREE.InstancedMesh;
  readonly farms = new Map<number, LiveFarm>();
  private free: number[] = [];
  private nextId = 1;
  /** Broken: '<key>:<k>' tower, '<key>:<k>:r' rotor. */
  private broken = new Set<string>();
  private time = 0;
  private scanT = 0;
  readonly stats = { farms: 0, turbines: 0, proxies: 0 };

  constructor(private ctx: GameContext, private power: PowerSystem) {
    const mat = libMaterial('vc.flat', ctx);
    this.towers = new THREE.InstancedMesh(towerPileGeometry(), mat, CAP);
    this.rotors = new THREE.InstancedMesh(rotorGeometry(), mat, CAP);
    for (const m of [this.towers, this.rotors]) {
      m.userData.owner = 'power';
      m.frustumCulled = false;
      m.castShadow = true;
      m.receiveShadow = false;
      m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      m.visible = false;
      for (let i = 0; i < CAP; i++) m.setMatrixAt(i, ZERO);
    }
    this.towers.name = 'power.farmTowers';
    this.rotors.name = 'power.farmRotors';
    for (let i = CAP - 1; i >= 0; i--) this.free.push(i);
    ctx.engine.scene.add(this.towers, this.rotors);
    try {
      warmMaterials(ctx, [{ material: mat, instanced: true, shadow: true, geometry: this.towers.geometry }]);
    } catch (err) {
      reportError('[power] farm warm-up failed', err);
    }
  }

  /** S01 builder: lay the farm out (sliced), take slots, write the towers. */
  *build(site: StructureSite): Generator<void, StructureInstance | null, void> {
    const L = yield* farmLayoutJob(site);
    if (!L.turbines.length) return null;
    const n = L.turbines.length;
    const f: LiveFarm = {
      id: this.nextId++, L, slots: new Int32Array(n).fill(-1), phase: new Float32Array(n), standing: new Uint8Array(n),
      cols: new Array(n).fill(null), nacs: new Array(n).fill(null), recs: new Array(n).fill(null), hidden: false, dist: 0,
    };
    for (let k = 0; k < n; k++) {
      const s = this.free.pop();
      if (s === undefined) break;
      f.slots[k] = s;
      f.phase[k] = ((site.seed * 0.37 + k * 1.7) % 6.283) + k * 0.11;
      f.standing[k] = (this.broken.has(`${L.key}:${k}`) ? 0 : 1) | (this.broken.has(`${L.key}:${k}:r`) ? 0 : 2);
    }
    this.farms.set(f.id, f);
    this.writeTowers(f);
    this.towers.visible = this.rotors.visible = true;
    const root = new THREE.Object3D();
    return {
      root,
      aimY: () => L.turbines[0].ay + HUB_Y * L.scale,
      setHidden: (on: boolean) => {
        f.hidden = on;
        this.writeTowers(f);
      },
      dispose: () => this.drop(f),
    };
  }

  private writeTowers(f: LiveFarm): void {
    const o = this.ctx.origin.offset;
    const mp = this.towers.position;
    const L = f.L;
    _q.setFromAxisAngle(_up, L.yaw);
    for (let k = 0; k < L.turbines.length; k++) {
      const sl = f.slots[k];
      if (sl < 0) continue;
      const t = L.turbines[k];
      if (f.hidden || !(f.standing[k] & 1)) {
        this.towers.setMatrixAt(sl, ZERO);
        if (f.hidden) this.rotors.setMatrixAt(sl, ZERO);
        continue;
      }
      _m.compose(_p.set(t.ax - o.x - mp.x, t.ay - mp.y, t.az - o.z - mp.z), _q, _s.set(L.scale, L.scale, L.scale));
      this.towers.setMatrixAt(sl, _m);
    }
    this.towers.instanceMatrix.needsUpdate = true;
    this.rotors.instanceMatrix.needsUpdate = true;
  }

  private drop(f: LiveFarm): void {
    if (!this.farms.has(f.id)) return;
    this.farms.delete(f.id);
    for (let k = 0; k < f.slots.length; k++) {
      const sl = f.slots[k];
      this.dropCol(f, k);
      if (sl < 0) continue;
      this.towers.setMatrixAt(sl, ZERO);
      this.rotors.setMatrixAt(sl, ZERO);
      this.free.push(sl);
    }
    this.towers.instanceMatrix.needsUpdate = true;
    this.rotors.instanceMatrix.needsUpdate = true;
    if (!this.farms.size) this.towers.visible = this.rotors.visible = false;
  }

  // ── FarmHooks (PowerSystem's break pipeline) ──
  hideTower(id: number, k: number): boolean {
    const f = this.farms.get(id);
    if (!f || k >= f.standing.length || !(f.standing[k] & 1)) return false;
    f.standing[k] &= ~1;
    this.broken.add(`${f.L.key}:${k}`);
    this.dropCol(f, k);
    const sl = f.slots[k];
    if (sl >= 0) {
      this.towers.setMatrixAt(sl, ZERO);
      this.towers.instanceMatrix.needsUpdate = true;
    }
    return true;
  }

  hideRotor(id: number, k: number): boolean {
    const f = this.farms.get(id);
    if (!f || k >= f.standing.length || !(f.standing[k] & 2)) return false;
    f.standing[k] &= ~2;
    this.broken.add(`${f.L.key}:${k}:r`);
    const r = f.recs[k];
    if (r) r.rotor = false;
    const sl = f.slots[k];
    if (sl >= 0) {
      this.rotors.setMatrixAt(sl, ZERO);
      this.rotors.instanceMatrix.needsUpdate = true;
    }
    return true;
  }

  /** `power reset`: every farm turbine stands again. */
  reset(): void {
    this.broken.clear();
    for (const f of this.farms.values()) {
      f.standing.fill(3);
      for (const r of f.recs) if (r) {
        r.rotor = true;
        r.dmg = 0;
      }
      this.writeTowers(f);
    }
  }

  private dropCol(f: LiveFarm, k: number): void {
    for (const arr of [f.cols, f.nacs]) {
      const c = arr[k];
      if (!c) continue;
      arr[k] = null;
      try {
        if (this.ctx.physics.world.colliders.contains(c.handle)) this.ctx.physics.removeCollider(c);
      } catch {
        /* world gone */
      }
    }
  }

  /** Parentless fixed colliders: the tower (+ its pile down to the seabed offshore) and the nacelle. */
  private makeCol(f: LiveFarm, k: number): void {
    const t = f.L.turbines[k];
    const s = f.L.scale;
    const o = this.ctx.origin.offset;
    const ph = this.ctx.physics;
    try {
      const fx = Math.sin(f.L.yaw), fz = Math.cos(f.L.yaw);
      const bottom = t.bed === t.bed ? t.bed : t.ay;
      const top = t.ay + 60 * s;
      const hh = (top - bottom) / 2;
      const tag = { kind: 'staticProp' as const, material: 'metal' as const, data: { power: 'farm', farm: f.id, k } };
      const c = ph.world.createCollider(
        RAPIER.ColliderDesc.cylinder(hh, 2.2 * s).setTranslation(t.ax - o.x, bottom + hh, t.az - o.z).setCollisionGroups(groups(G.WORLD, G.ALL)),
      );
      ph.tag(c, tag);
      _q2.setFromAxisAngle(_up, f.L.yaw);
      const n = ph.world.createCollider(
        RAPIER.ColliderDesc.cuboid(1.3 * s, 1.55 * s, 3.5 * s)
          .setTranslation(t.ax - o.x + fx * 0.9 * s, t.ay + 61 * s, t.az - o.z + fz * 0.9 * s)
          .setRotation({ x: _q2.x, y: _q2.y, z: _q2.z, w: _q2.w })
          .setCollisionGroups(groups(G.WORLD, G.ALL)),
      );
      ph.tag(n, tag);
      f.cols[k] = c;
      f.nacs[k] = n;
    } catch (err) {
      reportError('[power] farm proxy failed', err);
    }
  }

  /** Per frame: rotors turn; every scanEvery s: proxies + the turbine list PowerSystem reads. */
  update(dt: number): void {
    if (!this.farms.size) {
      if (this.power.farmTurbines.length) this.power.farmTurbines.length = 0;
      return;
    }
    this.time += dt;
    const o = this.ctx.origin.offset;
    const mp = this.rotors.position;
    const cam = this.ctx.engine.camera.position;
    const w = POWER.omega;
    let dirty = false;
    for (const f of this.farms.values()) {
      if (f.hidden) continue;
      const L = f.L;
      const s = L.scale;
      const fx = Math.sin(L.yaw), fz = Math.cos(L.yaw);
      _q.setFromAxisAngle(_up, L.yaw);
      const dx = L.cx - o.x - cam.x, dz = L.cz - o.z - cam.z;
      f.dist = Math.sqrt(dx * dx + dz * dz);
      for (let k = 0; k < L.turbines.length; k++) {
        const sl = f.slots[k];
        if (sl < 0 || f.standing[k] !== 3) {
          if (sl >= 0 && !(f.standing[k] & 2)) this.rotors.setMatrixAt(sl, ZERO);
          continue;
        }
        const t = L.turbines[k];
        _q2.setFromAxisAngle(_z, this.time * w + f.phase[k]);
        _q2.premultiply(_q);
        _m.compose(_p.set(t.ax - o.x + fx * HUB_FWD * s - mp.x, t.ay + HUB_Y * s - mp.y, t.az - o.z + fz * HUB_FWD * s - mp.z), _q2, _s.set(s, s, s));
        this.rotors.setMatrixAt(sl, _m);
        dirty = true;
      }
    }
    if (dirty) this.rotors.instanceMatrix.needsUpdate = true;
    this.scanT -= dt;
    if (this.scanT <= 0) {
      this.scanT = POWER.scanEvery;
      this.scan();
    }
  }

  private scan(): void {
    const f0 = this.ctx.control?.active?.focus ?? this.ctx.engine.camera.position;
    const o = this.ctx.origin.offset;
    const R = this.ctx.quality.level === 'low' ? POWER.proxyRLow : POWER.proxyR;
    const list = this.power.farmTurbines;
    list.length = 0;
    let prox = 0, tur = 0;
    for (const f of this.farms.values()) {
      const L = f.L;
      tur += L.turbines.length;
      for (let k = 0; k < L.turbines.length; k++) {
        const t = L.turbines[k];
        const dx = t.ax - o.x - f0.x, dz = t.az - o.z - f0.z;
        const near = !f.hidden && f.slots[k] >= 0 && dx * dx + dz * dz < R * R && (f.standing[k] & 1) !== 0 && prox < POWER.maxTurbines;
        if (!near) {
          if (f.cols[k]) this.dropCol(f, k);
          continue;
        }
        if (!f.cols[k]) this.makeCol(f, k);
        prox++;
        let r = f.recs[k];
        if (!r) {
          r = { key: -(f.id * 1000 + k), src: 1, cx: f.id, cz: 0, i: k, ax: t.ax, ay: t.ay, az: t.az, yaw: L.yaw, s: L.scale, seen: 0, rotor: true, dmg: 0 };
          if (t.bed === t.bed) r.pile = t.ay - t.bed;
          f.recs[k] = r;
        }
        r.rotor = (f.standing[k] & 2) !== 0;
        list.push(r);
      }
    }
    this.stats.farms = this.farms.size;
    this.stats.turbines = tur;
    this.stats.proxies = prox;
  }

  /** Live farms nearest first (commands / places). */
  live(): LiveFarm[] {
    return [...this.farms.values()].sort((a, b) => a.dist - b.dist);
  }

  dispose(): void {
    for (const f of [...this.farms.values()]) this.drop(f);
    this.towers.removeFromParent();
    this.rotors.removeFromParent();
    this.towers.geometry.dispose();
    this.rotors.geometry.dispose();
    this.towers.dispose();
    this.rotors.dispose();
  }
}
