import type RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { CONFIG } from '../../config';
import { reportError } from '../../core/debugOverlay';
import { sharedBasic } from '../../core/materials';
import { G, groups, RAPIER as R } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { hash2 } from '../../terrain/gen/noise';
import type { DestructibleHandle } from '../damage/types';
import type { SiteStructure } from '../biome-jungle/streamer';
import { CFG } from './config';
import { Kit } from './kit';
import type { PumpSite } from './sites';

/**
 * B10-b · The swamp pumping station (sites.ts `pumpInCell`: one per 6 km, on a bank hummock facing a bayou). A
 * weathered concrete pump hall with tall dark windows and its painted name band, three huge discharge pipes arcing
 * over the bank into the water (they GUSH while the pumps run), a brick chimney from the steam days, a transformer
 * yard on a pole line, a diesel tank on its cradle. Four D01 parts:
 *  - the hall (concrete): destroyed it slumps into rubble in a cloud of dust and the pipes BURST: three water geysers
 *    shoot 30 m up for ~10 s; the pumps stop.
 *  - the chimney (stone): topples away from the hall, crushing what it lands on.
 *  - the transformer yard (metal, explodes): an arc flash, an electric blast (it lights the swamp gas), the pumps stop.
 *  - the diesel tank (explodes): fireball + burning fuel.
 * Draws: kit cubes + cylinders + lamps = 3. Frame: x along the hall, z toward the water, y up from the bank (origin.y).
 */

const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _s = new THREE.Vector3(1, 1, 1);
const _c = new THREE.Color();
const Y = new THREE.Vector3(0, 1, 0);
const Z = new THREE.Vector3(0, 0, 1);
const X = new THREE.Vector3(1, 0, 0);

const CONC = 0xb8ae9a;
const CONC2 = 0x9a9284;
const DARK = 0x2c3436;
const BRICK = 0x9a4a3a;
const PIPE = 0x5e6a64;
const RUST = 0x7a4a32;

let LAMP: THREE.SphereGeometry | null = null;
const lampGeo = () => (LAMP ??= new THREE.SphereGeometry(0.5, 8, 6));

interface Part {
  name: 'hall' | 'chimney' | 'yard' | 'tank';
  handle: DestructibleHandle | null;
  cols: number[];
  down: boolean;
  pending: boolean;
}

export class PumpStation implements SiteStructure {
  readonly kind = 'pump';
  readonly key: string;
  readonly name: string;
  readonly ax: number;
  readonly az: number;
  private kit: Kit;
  private lamps: THREE.InstancedMesh | null = null;
  private body: RAPIER.RigidBody | null = null;
  private readonly parts: Record<Part['name'], Part>;
  private hallSeg = -1;
  private chimSeg = -1;
  /** Frame points: pipe outlets (at the water) and elbows (where they burst). */
  private readonly outlets: THREE.Vector3[] = [];
  private readonly elbows: THREE.Vector3[] = [];
  private g0 = 1;
  pumping = true;
  private gushT = 0;
  private geyserT = 0;
  private slumpT = -1;
  private chimT = -1;
  private chimW = 0;
  private chimTh = 0;
  private ruinSent = false;
  blasts = 0;

  constructor(
    private ctx: GameContext,
    readonly site: PumpSite,
  ) {
    this.key = site.key;
    this.name = `${site.name} No. ${site.no}`;
    this.ax = site.x;
    this.az = site.z;
    this.kit = new Kit(ctx, 'swamp.pump');
    const P = (name: Part['name']): Part => ({ name, handle: null, cols: [], down: false, pending: false });
    this.parts = { hall: P('hall'), chimney: P('chimney'), yard: P('yard'), tank: P('tank') };
  }

  private ground(x: number, z: number): number {
    this.kit.toWorld(x, 0, z, _p);
    try {
      return this.ctx.world.groundHeightAt(_p.x, _p.z) - this.kit.origin.y;
    } catch {
      return 0;
    }
  }

  *build(): Generator<void, boolean, void> {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const s = this.site;
    if (ctx.highways?.isOnHighway?.(s.x - o.x, s.z - o.z)) return false;
    _q.setFromAxisAngle(Y, s.yaw);
    this.kit.rotQ.copy(_q);
    this.kit.rot.makeRotationFromQuaternion(_q);
    let g0 = 1;
    try {
      g0 = ctx.world.groundHeightAt(s.x - o.x, s.z - o.z);
    } catch {
      /* default */
    }
    this.g0 = Number.isFinite(g0) ? Math.max(CONFIG.world.waterLevel + 0.2, g0) : 1;
    this.kit.origin.set(s.x - o.x, this.g0, s.z - o.z);
    this.plan();
    yield;
    this.kit.build(true);
    this.buildLamps();
    yield;
    this.colliders();
    return true;
  }

  private plan(): void {
    const K = this.kit;
    const seed = CONFIG.game.seed;
    const wy = CONFIG.world.waterLevel - this.g0; // the water in frame y
    // ── foundation, the hall (a segment), its windows, roof, name band, door
    K.add(0, -1, 0, -0.4, -3, 28, 1.6, 18, CONC2);
    this.hallSeg = K.segBox(0, 5, -3, 12.5, 5.5, 7.6);
    const hs = this.hallSeg;
    K.add(0, hs, 0, 4.6, -3, 24, 9.2, 14, CONC);
    for (let k = 0; k < 6; k++) {
      const x = -9 + k * 3.6;
      K.add(0, hs, x, 5.2, 4.04, 2.0, 5.2, 0.12, DARK);
      K.add(0, hs, x, 5.2, -10.04, 2.0, 5.2, 0.12, DARK);
      // streaks of grime under the windows
      K.add(0, hs, x + 0.4, 1.6, 4.05, 0.5 + hash2(seed, k, 1, 5610), 2.2, 0.06, 0x7a7060);
    }
    for (const sx of [-1, 1]) for (const z of [-7, -1]) K.add(0, hs, sx * 12.04, 5.2, z, 0.12, 5.2, 2.6, DARK);
    K.add(0, hs, 0, 9.5, -3, 25.2, 0.7, 15.2, 0x7a746a);
    K.add(0, hs, 0, 8.3, 4.08, 15, 1.4, 0.14, 0xe8dcc0);
    K.add(0, hs, 0, 8.3, 4.1, 15.2, 0.25, 0.14, 0xb8322a);
    K.add(0, hs, 9.5, 2.6, 4.06, 4.2, 5.2, 0.14, 0x6a6e64);
    // the motor houses on the roof (one over each pump)
    for (const x of [-7, 0, 7]) K.add(0, hs, x, 10.9, -4, 3.4, 2.1, 4, 0x8a8478);
    // ── the three discharge pipes: out of the front wall, over the bank, down into the water (static)
    let zo = 14;
    for (let z = 12; z <= 46; z += 2) {
      zo = z;
      if (this.ground(0, z) < wy - 0.3) break;
    }
    const yE = 6.2;
    const zE = 9;
    const yO = wy + 0.9;
    for (const x of [-7, 0, 7]) {
      K.add(1, -1, x, yE, (4 + zE) / 2, 2.2, zE - 4 + 1.2, 2.2, PIPE, Math.PI / 2, 0, 0);
      K.add(1, -1, x, yE, zE, 2.7, 0.4, 2.7, RUST, Math.PI / 2, 0, 0);
      const dy = yO - yE;
      const dz = zo - zE;
      const L = Math.sqrt(dy * dy + dz * dz);
      K.add(1, -1, x, (yE + yO) / 2, (zE + zo) / 2, 2.2, L + 1.2, 2.2, PIPE, Math.PI / 2 + Math.atan2(-dy, dz), 0, 0);
      K.add(1, -1, x, yO, zo, 2.8, 0.5, 2.8, RUST, Math.PI / 2 + Math.atan2(-dy, dz), 0, 0);
      // trestle supports under the run
      for (let t = 0.3; t < 1; t += 0.35) {
        const py = yE + dy * t - 1.2;
        const pz = zE + dz * t;
        const g = Math.min(py - 0.3, this.ground(x, pz));
        K.add(0, -1, x, (py + g) / 2, pz, 0.5, py - g, 0.5, CONC2);
      }
      this.outlets.push(new THREE.Vector3(x, yO, zo + 0.6));
      this.elbows.push(new THREE.Vector3(x, yE + 0.8, zE));
    }
    // the outfall headwall + its apron
    K.add(0, -1, 0, yO - 0.4, zo - 0.6, 22, 2.6, 1.6, CONC2);
    // ── the brick chimney (a segment) behind the hall
    this.chimSeg = K.segBox(-15, 14, -9, 1.6, 14, 1.6);
    const cs = this.chimSeg;
    K.add(1, cs, -15, 14, -9, 2.8, 28, 2.8, BRICK);
    for (const y of [9, 18, 26]) K.add(1, cs, -15, y, -9, 3.0, 0.7, 3.0, 0xe8dcc8);
    K.add(1, cs, -15, 28.2, -9, 3.3, 0.6, 3.3, 0x3a3230);
    K.add(0, -1, -15, 1, -9, 4.4, 2, 4.4, CONC2);
    // ── the transformer yard (x +17) + its pole line
    for (let k = 0; k < 3; k++) {
      const z = -9 + k * 3.4;
      K.add(0, -1, 17, 1.2, z, 1.8, 2.4, 1.6, 0x5a6a5c);
      K.add(0, -1, 17.95, 1.2, z, 0.2, 2.0, 1.4, 0x4a5a4c);
      K.add(1, -1, 17, 2.8, z - 0.4, 0.3, 1.0, 0.3, 0xd8d0c0);
      K.add(1, -1, 17, 2.8, z + 0.4, 0.3, 1.0, 0.3, 0xd8d0c0);
    }
    K.add(1, -1, 20, 5, -5.6, 0.45, 10, 0.45, 0x5a4a3a);
    K.add(0, -1, 20, 9.4, -5.6, 0.25, 0.25, 4.2, 0x5a4a3a);
    for (let k = -1; k <= 1; k++) K.add(0, -1, 17.5, 1.1, -10.8 + k * 0, 6, 2.2, 0.08, 0x8a8e88, 0, 0, 0);
    // ── the diesel tank on its cradle (x −15, front)
    K.add(1, -1, -15, 2.2, 4.5, 3.0, 7, 3.0, 0x8a3a2a, Math.PI / 2, 0, 0);
    K.add(0, -1, -15, 0.6, 2.4, 3.0, 1.2, 0.5, CONC2);
    K.add(0, -1, -15, 0.6, 6.6, 3.0, 1.2, 0.5, CONC2);
  }

  private buildLamps(): void {
    const pts: [number, number, number, number][] = [
      [9.5, 6, 4.4, 0xffd890],
      [-4, 7.4, 4.4, 0xffd890],
      [-15, 28.8, -9, 0xff2a1a],
    ];
    const L = new THREE.InstancedMesh(lampGeo(), sharedBasic({ color: 0xffffff }), pts.length);
    L.userData.owner = 'swamp.pump';
    L.castShadow = false;
    L.position.copy(this.kit.origin);
    pts.forEach(([x, y, z, col], i) => {
      _v.set(x, y, z).applyMatrix4(this.kit.rot);
      _m.compose(_v, _q.identity(), _s.setScalar(0.4));
      L.setMatrixAt(i, _m);
      L.setColorAt(i, _c.setHex(col));
    });
    _s.set(1, 1, 1);
    L.instanceMatrix.needsUpdate = true;
    if (L.instanceColor) L.instanceColor.needsUpdate = true;
    L.computeBoundingSphere();
    this.ctx.engine.scene.add(L);
    this.lamps = L;
  }

  private colliders(): void {
    const ctx = this.ctx;
    const K = this.kit;
    const w = ctx.physics.world;
    const q = K.rotQ;
    const body = w.createRigidBody(R.RigidBodyDesc.fixed().setTranslation(K.origin.x, K.origin.y, K.origin.z).setRotation({ x: q.x, y: q.y, z: q.z, w: q.w }));
    this.body = body;
    const cuboid = (hx: number, hy: number, hz: number, x: number, y: number, z: number, rx = 0, material: 'metal' | 'concrete' = 'concrete'): number => {
      _q.setFromAxisAngle(X, rx);
      const d = R.ColliderDesc.cuboid(hx, hy, hz).setTranslation(x, y, z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }).setFriction(0.8).setCollisionGroups(groups(G.WORLD, G.ALL));
      const c = w.createCollider(d, body);
      ctx.physics.tag(c, { kind: 'building', material });
      return c.handle;
    };
    const P = this.parts;
    P.hall.cols.push(cuboid(12, 5, 7, 0, 5, -3));
    P.chimney.cols.push(cuboid(1.4, 14, 1.4, -15, 14, -9));
    P.yard.cols.push(cuboid(1.1, 1.2, 5.2, 17, 1.2, -5.6, 0, 'metal'));
    P.tank.cols.push(cuboid(1.5, 1.5, 3.5, -15, 2.2, 4.5, 0, 'metal'));
    // the pipes (fixed, drivable on top: a ramp over the bank)
    for (let k = 0; k < 3; k++) {
      const e = this.elbows[k];
      const o = this.outlets[k];
      const dy = o.y - (e.y - 0.8);
      const dz = o.z - e.z;
      const L = Math.sqrt(dy * dy + dz * dz);
      cuboid(1.1, 1.1, L / 2, e.x, (e.y - 0.8 + o.y) / 2, (e.z + o.z) / 2, Math.atan2(-dy, dz), 'metal');
      cuboid(1.1, 1.1, 2.6, e.x, e.y - 0.8, 6.5, 0, 'metal');
    }
    const dmg = ctx.damage;
    if (!dmg) return;
    const reg = (p: Part, cx: number, cy: number, cz: number, half: THREE.Vector3, hp: number, material: 'concrete' | 'stone' | 'metal', explodes?: { radius: number; impulse: number; ignite?: number }) => {
      K.toWorld(cx, cy, cz, _p);
      p.handle = dmg.register({
        kind: 'structure', material, center: _p, half, yaw: this.site.yaw, hp, colliders: p.cols, owner: this, height: half.y * 2,
        explodes,
        onHit: () => {},
        onDestroyed: () => {
          p.pending = true;
        },
        onRestore: () => this.restore(),
      });
    };
    reg(P.hall, 0, 5, -3, new THREE.Vector3(12, 5.5, 7), CFG.pump.hallHp, 'concrete');
    reg(P.chimney, -15, 14, -9, new THREE.Vector3(1.6, 14, 1.6), CFG.pump.chimneyHp, 'stone');
    reg(P.yard, 17, 2, -5.6, new THREE.Vector3(1.6, 2, 5.4), CFG.pump.yardHp, 'metal', { radius: 10, impulse: 22 });
    reg(P.tank, -15, 2.2, 4.5, new THREE.Vector3(1.6, 1.6, 3.6), CFG.pump.tankHp, 'metal', { radius: 14, impulse: 40, ignite: 10 });
  }

  // ─────────────────────────────── control ───────────────────────────────
  get running(): boolean {
    return this.pumping && !this.parts.hall.down && !this.parts.yard.down;
  }

  setPumps(on: boolean): string {
    if (on && (this.parts.hall.down || this.parts.yard.down)) return `error: ${this.name} is wrecked (no hall / no power): cleanup restores it`;
    this.pumping = on;
    return on ? `💧 ${this.name}: the pumps start: three pipes gush into the bayou` : `${this.name}: the pumps run down`;
  }

  /** Blow a part now (command). */
  blow(name: Part['name'] | 'all'): boolean {
    let any = false;
    for (const p of Object.values(this.parts)) {
      if ((name === 'all' || p.name === name) && !p.down) {
        if (p.handle) p.handle.kill();
        else p.pending = true;
        any = true;
      }
    }
    return any;
  }

  // ─────────────────────────────── update ───────────────────────────────
  update(dt: number): void {
    if (!this.kit.cubes) return;
    const ctx = this.ctx;
    for (const p of Object.values(this.parts)) {
      if (!p.pending) continue;
      p.pending = false;
      if (!p.down) this.destroyed(p);
    }
    const cam = ctx.engine.camera.position;
    const near = this.kit.origin.distanceTo(cam) < 700;
    // the outlets gush while the pumps run
    if (near && this.running && (this.gushT -= dt) <= 0) {
      this.gushT = 0.1;
      for (const o of this.outlets) {
        this.kit.toWorld(o.x + (Math.random() - 0.5) * 0.8, o.y, o.z, _p);
        this.kit.toWorld(0, -2.5, 9, _v).sub(this.kit.origin);
        ctx.fx.mist?.(_p, _v, 2.2);
      }
      if (Math.random() < 0.25) {
        const o = this.outlets[Math.floor(Math.random() * 3)];
        this.kit.toWorld(o.x, 0, o.z + 4, _p);
        _p.y = CONFIG.world.waterLevel;
        ctx.fx.splash?.({ position: _p, velocity: _v.set(0, -6, 0), size: 1.6 });
      }
    }
    // burst pipes: three geysers
    if (this.geyserT > 0) {
      this.geyserT -= dt;
      if (near && (this.gushT -= dt) <= 0) {
        this.gushT = 0.07;
        const k = this.geyserT / CFG.pump.geyserS;
        for (const e of this.elbows) {
          this.kit.toWorld(e.x, e.y, e.z, _p);
          _v.set((Math.random() - 0.5) * 3, 16 + 14 * k, (Math.random() - 0.5) * 3);
          ctx.fx.mist?.(_p, _v, 2.4 + 2 * k);
        }
      }
    }
    // the hall slumps
    if (this.slumpT >= 0 && this.slumpT < 1) {
      this.slumpT = Math.min(1, this.slumpT + dt / 2.2);
      const k = this.slumpT * this.slumpT;
      const K = this.kit;
      const c = K.segC[this.hallSeg];
      _q.setFromAxisAngle(Z, 0.09 * k).multiply(_q2.setFromAxisAngle(X, -0.05 * k));
      _m.makeTranslation(K.origin.x, K.origin.y, K.origin.z).multiply(K.rot);
      _m2.compose(_v.set(c.x, c.y - 6.2 * k, c.z), _q, _s);
      K.writeSeg(this.hallSeg, _m.multiply(_m2));
      if (Math.random() < dt * 14) {
        K.toWorld((Math.random() - 0.5) * 24, 1.5, -3 + (Math.random() - 0.5) * 14, _p);
        ctx.fx.dust(_p, 2.2, 0xb8ae9a);
      }
    }
    // the chimney topples (away from the hall: −x)
    if (this.chimT >= 0 && this.chimT < 1) {
      const g = 9.81;
      this.chimW += ((3 * g) / (2 * 14)) * Math.sin(Math.max(0.02, this.chimTh)) * dt;
      this.chimTh += this.chimW * dt;
      let done = false;
      if (this.chimTh >= Math.PI / 2 - 0.05) {
        this.chimTh = Math.PI / 2 - 0.05;
        done = true;
      }
      const K = this.kit;
      const c = K.segC[this.chimSeg];
      _q.setFromAxisAngle(Z, this.chimTh);
      _m.makeTranslation(K.origin.x, K.origin.y, K.origin.z).multiply(K.rot);
      _m2.makeTranslation(-15, 0, -9);
      _m.multiply(_m2);
      _m2.makeRotationFromQuaternion(_q);
      _m.multiply(_m2);
      _m2.makeTranslation(c.x + 15, c.y, c.z + 9);
      K.writeSeg(this.chimSeg, _m.multiply(_m2));
      if (done) {
        this.chimT = 1;
        try {
          for (let t = 6; t <= 28; t += 5.5) {
            K.toWorld(-15 - t, 1, -9, _p);
            ctx.fx.dust(_p, 2.6, 0x9a4a3a);
            ctx.damage?.apply({ position: _p.clone(), radius: 5, impulse: 26, kind: 'impact', source: 'swamp.pump', falloff: 'smooth' });
          }
          ctx.cameraRig.shake(0.5, 0.8);
        } catch (err) {
          reportError('[swamp] chimney land', err);
        }
      }
    }
  }

  private destroyed(p: Part): void {
    p.down = true;
    this.blasts++;
    const ctx = this.ctx;
    const K = this.kit;
    try {
      if (p.name === 'hall') {
        for (const h of p.cols) ctx.physics.world.getCollider(h)?.setEnabled(false);
        this.slumpT = 0;
        this.geyserT = CFG.pump.geyserS;
        K.toWorld(0, 5, -3, _p);
        ctx.fx.explosionEx?.({ position: _p, radius: 14, kind: 'secondary', nearSurface: 'ground' });
        for (let k = 0; k < 6; k++) {
          K.toWorld((k - 2.5) * 4.4, 6, -3 + (k % 2 ? 4 : -4), _p);
          ctx.damage?.debris.burst(_p, { count: 6, size: 0.9, look: 'concrete', color: CONC, speed: 14 });
        }
        // the pipes burst at their elbows
        for (const e of this.elbows) {
          K.toWorld(e.x, e.y, e.z, _p);
          ctx.fx.splash?.({ position: _p, velocity: _v.set(0, 20, 0), size: 6 });
        }
        ctx.cameraRig.shake(0.7, 1.4);
        const f = ctx.control?.active?.focus;
        if (f && f.distanceTo(K.origin) < 240) ctx.game.slowMo(0.45, 1.4);
        ctx.events.emit('toast', { text: `💥 ${this.name}: the hall comes down and the pipes burst — three water geysers`, ms: 2600 });
        if (!this.ruinSent) {
          this.ruinSent = true;
          ctx.terrain?.giants?.markRuin(this.site.x, this.site.z, 200);
        }
      } else if (p.name === 'chimney') {
        for (const h of p.cols) ctx.physics.world.getCollider(h)?.setEnabled(false);
        this.chimT = 0;
        this.chimTh = 0.03;
        this.chimW = 0.02;
        K.toWorld(-15, 2, -9, _p);
        ctx.fx.dust(_p, 3, 0x9a4a3a);
        if (this.lamps) {
          this.lamps.setMatrixAt(2, _m.makeScale(0, 0, 0));
          this.lamps.instanceMatrix.needsUpdate = true;
        }
      } else if (p.name === 'yard') {
        // an arc flash: blue-white light, sparks, an electric blast over the bank (it lights the swamp gas)
        K.toWorld(17, 2.5, -5.6, _p);
        ctx.fx.flash?.(_p.x, _p.y + 2, _p.z, 9, 0.35, 120);
        ctx.fx.debrisBurst?.({ position: _p, velocity: _v.set(0, 8, 0), count: 20, size: 0.3, kind: 'metal' });
        ctx.damage?.apply({ position: _p.clone(), radius: 22, impulse: 10, kind: 'electric', source: 'swamp.pump', legacyEvent: false });
        ctx.events.emit('toast', { text: `⚡ ${this.name}: the transformers arc out — the pumps die`, ms: 2200 });
        if (this.lamps) {
          for (const i of [0, 1]) this.lamps.setMatrixAt(i, _m.makeScale(0, 0, 0));
          this.lamps.instanceMatrix.needsUpdate = true;
        }
      } else if (p.name === 'tank') {
        K.toWorld(-15, 0.4, 4.5, _p);
        ctx.fx.fuelFire?.({ position: _p, size: 7, duration: 16, onWater: false });
        ctx.fire?.ignite(_p, 9, 1);
      }
      // hide what was on a gone part (yard / tank: their instances near the part)
      if (p.name === 'yard' || p.name === 'tank') {
        const cx = p.name === 'yard' ? 17 : -15;
        const cz = p.name === 'yard' ? -7 : 4.5;
        for (let k = 0; k < K.insts.length; k++) {
          const it = K.insts[k];
          if (it.seg >= 0 || K.gone[k]) continue;
          if (Math.abs(it.x - cx) < 3.6 && Math.abs(it.z - cz) < 6 && it.y < 6) {
            K.restMatrix(k, _m);
            _m.decompose(_p, _q, _v);
            if (it.sx * it.sy * it.sz > 1.5) ctx.damage?.debris.spawn({ position: _p.clone(), quaternion: _q.clone(), half: new THREE.Vector3(it.sx / 2, it.sy / 2, it.sz / 2), look: 'metal', color: it.color, velocity: new THREE.Vector3((Math.random() - 0.5) * 8, 7 + Math.random() * 6, (Math.random() - 0.5) * 8), life: 14, hot: 0.5 });
            K.hide(k);
          }
        }
        for (const h of p.cols) ctx.physics.world.getCollider(h)?.setEnabled(false);
      }
    } catch (err) {
      reportError('[swamp] pump station part', err);
    }
  }

  shift(dx: number, dz: number): void {
    this.kit.shift(dx, dz);
  }

  restore(): void {
    for (const p of Object.values(this.parts)) {
      p.down = false;
      p.pending = false;
      for (const h of p.cols) this.ctx.physics.world.getCollider(h)?.setEnabled(true);
    }
    this.slumpT = -1;
    this.chimT = -1;
    this.chimTh = 0;
    this.chimW = 0;
    this.geyserT = 0;
    this.pumping = true;
    this.ruinSent = false;
    this.kit.restoreAll();
    if (this.lamps) {
      this.lamps.removeFromParent();
      this.lamps.dispose();
      this.lamps = null;
      this.buildLamps();
    }
  }

  setHidden(on: boolean): void {
    this.kit.setHidden(on);
    if (this.lamps) this.lamps.visible = !on;
  }

  info(): string {
    const P = this.parts;
    const down = Object.values(P).filter((p) => p.down).map((p) => p.name);
    return `💧 ${this.name} (${this.site.key}) · pumping station: hall, 3 discharge pipes, chimney, transformer yard, diesel tank · pumps ${this.running ? 'RUNNING (the pipes gush)' : 'stopped'}${this.geyserT > 0 ? ' · pipes BURST (geysers)' : ''}${down.length ? ` · down: ${down.join(', ')}` : ''}`;
  }

  view(): { x: number; z: number; heading: number; agl: number } {
    // out over the water, looking back at the outfall and the hall
    const s = this.site;
    const x = s.x + Math.sin(s.yaw) * 60;
    const z = s.z + Math.cos(s.yaw) * 60;
    const heading = ((Math.atan2(s.x - x, -(s.z - z)) * 180) / Math.PI + 360) % 360;
    return { x, z, heading, agl: 8 };
  }

  dispose(): void {
    for (const p of Object.values(this.parts)) {
      const h = p.handle;
      p.handle = null;
      if (!h) continue;
      try {
        h.unregister();
      } catch {
        /* gone */
      }
    }
    const w = this.ctx.physics.world;
    if (this.body && w.getRigidBody(this.body.handle)) w.removeRigidBody(this.body);
    this.body = null;
    this.lamps?.removeFromParent();
    this.lamps?.dispose();
    this.lamps = null;
    this.kit.dispose();
  }
}
