import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { libMaterial } from '../../core/materials';
import type { GameContext } from '../../game/contracts';
import { CFG } from './config';
import { GeoKit } from './geo';

/**
 * B05 · tumbleweeds: ≤ 20 (low quality 6) pooled ball bodies near the camera, spawned upwind on the open desert and
 * rolled by the world wind (`uWind`, + the haboob's gale) with gusty hops; they bounce off rocks and cars, a fast car
 * bursts one into twigs and dust. One InstancedMesh (instance matrices from the bodies every frame, LOCAL: the mesh
 * is flagged noOriginShift, core shifts the bodies).
 */

const R = 0.65;
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _s = new THREE.Vector3();
const _v = new THREE.Vector3();
const _w = { x: 0, y: 0, z: 0 };
const _t = { x: 0, y: 0, z: 0 };
const _rt = { x: 0, y: 0, z: 0 };
const _rv = { x: 0, y: 0, z: 0 };
const _rq = { x: 0, y: 0, z: 0, w: 1 };
const HIDE = new THREE.Matrix4().makeScale(0, 0, 0);

interface Weed {
  body: RAPIER_T.RigidBody;
  active: boolean;
  stuck: number;
  scale: number;
  hopT: number;
}

/** A ball of twigs: three crossed thin rings + a sparse jittered core (≈ 260 tris). */
function weedGeometry(): THREE.BufferGeometry {
  const k = new GeoKit();
  // twigs along the edges of two jittered icosahedra
  const add = (geo: THREE.BufferGeometry, color: number, rx: number, ry: number, rz: number) => {
    geo.rotateX(rx);
    geo.rotateY(ry);
    geo.rotateZ(rz);
    // Icosahedra are already non-indexed in three (no toNonIndexed warning)
    const P = geo.index ? geo.toNonIndexed() : geo;
    if (P !== geo) geo.dispose();
    const pos = P.getAttribute('position') as THREE.BufferAttribute;
    for (let i = 0; i < pos.count; i += 3) {
      k.beam(pos.getX(i), pos.getY(i), pos.getZ(i), pos.getX(i + 1), pos.getY(i + 1), pos.getZ(i + 1), 0.035, color);
    }
    P.dispose();
  };
  add(new THREE.IcosahedronGeometry(R, 1), 0xa8875a, 0, 0, 0);
  add(new THREE.IcosahedronGeometry(R * 0.72, 0), 0x8a6e48, 0.5, 0.8, 0.3);
  k.sphere(0, 0, 0, R * 0.32, 0x7a5e3c, 0);
  return k.build();
}

export class Tumbleweeds {
  private mesh: THREE.InstancedMesh | null = null;
  private weeds: Weed[] = [];
  private spawnT = 0;
  live = 0;
  /** Extra wind (m/s, the haboob's gale) added to the world wind. */
  readonly gust = new THREE.Vector3();
  bursts = 0;
  enabled = true;

  constructor(private ctx: GameContext) {}

  private get max(): number {
    const C = CFG.tumbleweeds;
    return Math.max(0, Math.min(32, (this.ctx.quality.level === 'low' ? C.low : C.max) | 0));
  }

  build(): void {
    const ctx = this.ctx;
    const n = Math.max(1, Math.min(32, CFG.tumbleweeds.max | 0));
    const mesh = new THREE.InstancedMesh(weedGeometry(), libMaterial('vc.flat', ctx), n);
    mesh.name = 'desert.tumbleweeds';
    mesh.userData.owner = 'desert';
    mesh.userData.noOriginShift = true;
    mesh.frustumCulled = false;
    mesh.castShadow = true;
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    for (let i = 0; i < n; i++) mesh.setMatrixAt(i, HIDE);
    mesh.count = n;
    ctx.engine.scene.add(mesh);
    this.mesh = mesh;
    const w = ctx.physics.world;
    for (let i = 0; i < n; i++) {
      const body = w.createRigidBody(RAPIER.RigidBodyDesc.dynamic().setTranslation(0, -6000 - i * 10, 0).setLinearDamping(0.15).setAngularDamping(0.4).setCanSleep(false).setEnabled(false));
      const col = w.createCollider(
        RAPIER.ColliderDesc.ball(R)
          .setMass(CFG.tumbleweeds.mass)
          .setFriction(0.6)
          .setRestitution(0.45)
          .setCollisionGroups(groups(G.DEBRIS, G.WORLD | G.PROP | G.PARKED | G.PLAYER | G.NPC | G.DEBRIS)),
        body,
      );
      ctx.physics.tag(col, { kind: 'debris', material: 'foliage' });
      this.weeds.push({ body, active: false, stuck: 0, scale: 1, hopT: 0 });
    }
  }

  /** Spawn / push / recycle. `on` = the camera is over the open desert. */
  update(dt: number, on: boolean): void {
    const mesh = this.mesh;
    if (!mesh) return;
    const ctx = this.ctx;
    const C = CFG.tumbleweeds;
    const cam = ctx.engine.camera.position;
    const wind = GLOBAL_UNIFORMS.uWind.value;
    const wx = wind.x + this.gust.x;
    const wz = wind.z + this.gust.z;
    const ws = Math.sqrt(wx * wx + wz * wz);
    const max = this.enabled ? this.max : 0;
    // spawn upwind of the camera (they roll toward / past you)
    this.spawnT -= dt;
    if (on && this.spawnT <= 0 && this.live < max && ws > C.windMin * 0.5) {
      this.spawnT = C.every;
      this.spawn(cam.x, cam.z, wx / (ws || 1), wz / (ws || 1));
    }
    let live = 0;
    for (let i = 0; i < this.weeds.length; i++) {
      const W = this.weeds[i];
      if (!W.active) continue;
      const b = W.body;
      const t = b.translation(_rt as RAPIER_T.Vector);
      const dx = t.x - cam.x;
      const dz = t.z - cam.z;
      const far = dx * dx + dz * dz > C.despawn * C.despawn;
      const v = b.linvel(_rv as RAPIER_T.Vector);
      const sp = Math.sqrt(v.x * v.x + v.z * v.z);
      W.stuck = sp < 0.4 ? W.stuck + dt : 0;
      // gone: far, stuck, fallen out, over the pool size, or (off the desert) one by one
      if (far || W.stuck > 6 || t.y < -200 || i >= max || (!on && Math.random() < dt * 0.2)) {
        this.recycle(i);
        continue;
      }
      // wind drag on the slip (horizontal), a gusty hop now and then when it touches the ground
      const k = C.push * CFG.tumbleweeds.mass;
      _w.x = (wx - v.x) * k;
      _w.y = 0;
      _w.z = (wz - v.z) * k;
      b.resetForces(false);
      b.addForce(_w, true);
      W.hopT -= dt;
      if (W.hopT <= 0 && ws > C.windMin) {
        W.hopT = 0.8 + Math.random() * 2.2;
        const h = ctx.terrain?.heightAt?.(t.x, t.z) ?? -1e9;
        if (t.y - h < R * W.scale + 0.4) {
          _t.x = (Math.random() - 0.3) * wx * 0.05 * C.mass;
          _t.y = C.hop * C.mass * (0.6 + Math.random() * 0.8);
          _t.z = (Math.random() - 0.3) * wz * 0.05 * C.mass;
          b.applyImpulse(_t, true);
        }
      }
      // a fast car bursts it
      const f = ctx.control?.active?.focus;
      if (f) {
        const fx = t.x - f.x;
        const fy = t.y - f.y;
        const fz = t.z - f.z;
        if (fx * fx + fy * fy + fz * fz < 9) {
          const pv = ctx.game.mode === 'car' ? (ctx.vehicle?.state?.speed ?? 0) : 0;
          if (Math.abs(pv) > C.burstSpeed) {
            this.burst(i);
            continue;
          }
        }
      }
      const r = b.rotation(_rq as RAPIER_T.Rotation);
      _q.set(r.x, r.y, r.z, r.w);
      _m.compose(_p.set(t.x, t.y, t.z), _q, _s.setScalar(W.scale));
      mesh.setMatrixAt(i, _m);
      live++;
    }
    this.live = live;
    mesh.instanceMatrix.needsUpdate = true;
  }

  private spawn(cx: number, czv: number, ux: number, uz: number): void {
    const ctx = this.ctx;
    const C = CFG.tumbleweeds;
    let slot = -1;
    const max = this.max;
    for (let i = 0; i < Math.min(max, this.weeds.length); i++) {
      if (!this.weeds[i].active) {
        slot = i;
        break;
      }
    }
    if (slot < 0) return;
    // upwind arc ± 70°, 40 % … 100 % of the radius
    const a = Math.atan2(-uz, -ux) + (Math.random() - 0.5) * 2.4;
    const d = C.radius * (0.4 + 0.6 * Math.random());
    const x = cx + Math.cos(a) * d;
    const z = czv + Math.sin(a) * d;
    const T = ctx.terrain;
    if (!T) return;
    // only on the open sand (not in the city, the sea, on roads or rock faces)
    const s = T.surfaceAt?.(x, z);
    if (s !== undefined && s !== 'sand' && s !== 'dirt' && s !== 'gravel') return;
    if (T.waterAt?.(x, z)) return;
    const h = T.heightAt(x, z);
    const W = this.weeds[slot];
    W.scale = 0.85 + Math.random() * 0.4;
    W.active = true;
    W.stuck = 0;
    W.hopT = Math.random();
    const b = W.body;
    b.setEnabled(true);
    b.setTranslation({ x, y: h + R * W.scale + 0.6, z }, true);
    b.setLinvel({ x: -ux * 4, y: 0, z: -uz * 4 }, true);
    b.setAngvel({ x: 0, y: 0, z: 0 }, true);
  }

  private recycle(i: number): void {
    const W = this.weeds[i];
    W.active = false;
    W.body.setEnabled(false);
    W.body.setTranslation({ x: 0, y: -6000 - i * 10, z: 0 }, false);
    this.mesh?.setMatrixAt(i, HIDE);
  }

  private burst(i: number): void {
    const ctx = this.ctx;
    const t = this.weeds[i].body.translation(_rt as RAPIER_T.Vector);
    _p.set(t.x, t.y, t.z);
    ctx.fx.dust(_p, 1.4, 0xc8a878);
    _v.set(0, 3, 0);
    ctx.damage?.debris.burst(_p, { count: 6, size: 0.25, look: 'wood', color: 0xa8875a, velocity: _v, speed: 6 });
    this.bursts++;
    this.recycle(i);
  }

  /** Release `n` tumbleweeds now around the camera (command). */
  storm(n: number): number {
    const cam = this.ctx.engine.camera.position;
    const wind = GLOBAL_UNIFORMS.uWind.value;
    const wx = wind.x + this.gust.x;
    const wz = wind.z + this.gust.z;
    const ws = Math.sqrt(wx * wx + wz * wz) || 1;
    let k = 0;
    for (let i = 0; i < n * 3 && this.live + k < this.max; i++) {
      const before = this.countActive();
      this.spawn(cam.x, cam.z, wx / ws, wz / ws);
      if (this.countActive() > before) k++;
    }
    return k;
  }

  private countActive(): number {
    let n = 0;
    for (const w of this.weeds) if (w.active) n++;
    return n;
  }

  clear(): void {
    for (let i = 0; i < this.weeds.length; i++) if (this.weeds[i].active) this.recycle(i);
    this.live = 0;
  }

  /** origin shifts: the bodies move with core; nothing cached here. */
  dispose(): void {
    const w = this.ctx.physics.world;
    for (const W of this.weeds) if (w.getRigidBody(W.body.handle)) w.removeRigidBody(W.body);
    this.weeds.length = 0;
    if (this.mesh) {
      this.mesh.removeFromParent();
      this.mesh.geometry.dispose();
      this.mesh.dispose();
      this.mesh = null;
    }
  }
}

