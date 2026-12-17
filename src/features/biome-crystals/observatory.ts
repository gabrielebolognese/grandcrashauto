import type RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import { libMaterial } from '../../core/materials';
import { len2 } from '../../core/math';
import { G, groups, RAPIER as R } from '../../core/Physics';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { GameContext } from '../../game/contracts';
import { newInfo, sampleTerrain } from '../../terrain/gen/height';
import type { GiantInfo } from '../../terrain/giants/Giants';
import { createCrystalMaterial } from '../../terrain/material';
import { pushPrism, soupGeometry, type PrismSoup } from '../../terrain/models/crystalPrism';
import type { DestructibleHandle } from '../damage/types';
import { CFG } from './config';
import { mat, pushBox, pushCyl, pushDome } from './geo';
import type { Pulses } from './pulses';
import type { ShardRain } from './shards';
import { SiteLattice, type CrystalSite, type SiteKind } from './sites';
import type { CrystalSound } from './sound';

/**
 * B13-b · research observatories on the high mesas: a white drum on an octagonal plinth, a silver dome with a slit
 * that slowly turns, a telescope whose objective is a great cyan crystal lens, a lab annex, a radio dish, a mast.
 * By night a faint beam sweeps the sky from the lens. FIRE THE LENS (context button within 600 m, `observatory fire`,
 * God → World): the dome swings round to the nearest crystal giant within 2.5 km, the lens charges for 2 s (violet
 * ring, sparks, a rising whine) and a blinding beam cracks the giant: it bursts and the resonance chain rolls out
 * from it (no crystal near: it scorches the plateau 500 m out). Shoot the observatory and it turns its lens on YOU
 * (a near miss, 12 m off). Destroy it (D01, 3,500 hp) and the lens bursts into shards while the dome blows off and
 * tumbles down the mesa as a real body. One per ~11 km of crystal fields, on the highest flat spot of its cell.
 * Frame: root at the drum centre on the ground (ABSOLUTE − origin, core shifts it).
 */

const DOME_R = 15.5;
const DRUM_H = 11;
const PIVOT_Y = DRUM_H + 3.2; // telescope pivot above the root (+ ay)

export const OBS_KIND: SiteKind = {
  kind: 'observatory',
  cell: 11000,
  chance: 0.8,
  tries: 12,
  salt: 6400,
  judge(c, p) {
    const h0 = p.ground(c.ax, c.az);
    if (!Number.isFinite(h0) || h0 < 40) return NaN;
    let lo = h0;
    let hi = h0;
    for (let k = 0; k < 8; k++) {
      const a = (k / 8) * Math.PI * 2;
      const h = p.ground(c.ax + Math.cos(a) * 30, c.az + Math.sin(a) * 30);
      if (!Number.isFinite(h)) return NaN;
      lo = Math.min(lo, h);
      hi = Math.max(hi, h);
    }
    if (hi - lo > 7) return NaN;
    c.ay = lo;
    return h0 - 3 * (hi - lo);
  },
};

export interface ObsHost {
  giants(ax: number, az: number): GiantInfo[];
  crack(g: GiantInfo, dx: number, dz: number, delay: number): boolean;
}

type Phase = 'idle' | 'aim' | 'charge' | 'fire' | 'cool' | 'dead';

interface LiveObs {
  site: CrystalSite;
  root: THREE.Group;
  meshes: THREE.Mesh[];
  dome: THREE.Group;
  scope: THREE.Group;
  lens: THREE.Mesh;
  beam: THREE.Mesh;
  body: RAPIER.RigidBody | null;
  domeCol: RAPIER.Collider | null;
  dmg: DestructibleHandle | null;
  /** dome azimuth / telescope elevation (rad), their goals */
  az: number;
  el: number;
  azGoal: number;
  elGoal: number;
  phase: Phase;
  t: number;
  /** target (LOCAL world) + the giant it cracks (or null) */
  tx: number;
  ty: number;
  tz: number;
  giant: GiantInfo | null;
  sparkT: number;
  flying: RAPIER.RigidBody | null;
  flyT: number;
  angryAt: number;
}

const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _v = new THREE.Vector3();
const _n = new THREE.Vector3(0, 1, 0);
const _t = { x: 0, y: 0, z: 0 };
const _r = { x: 0, y: 0, z: 0, w: 1 };
const INFO = newInfo();
const wrap = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));

let beamGeo: THREE.BufferGeometry | null = null;
function beamGeometry(): THREE.BufferGeometry {
  if (beamGeo) return beamGeo;
  // a unit-length open tube along +Z (radius 1), scaled per shot
  const g = new THREE.CylinderGeometry(1, 1, 1, 10, 1, true);
  g.rotateX(Math.PI / 2);
  g.translate(0, 0, 0.5);
  beamGeo = g;
  return g;
}

export class Observatories {
  readonly lattice: SiteLattice;
  readonly crystalMat: THREE.MeshStandardMaterial;
  readonly beamMat: THREE.MeshBasicMaterial;
  private live = new Map<string, LiveObs>();
  private building = new Set<string>();
  private dead = new Set<string>();
  private scanT = 0;
  private list: CrystalSite[] = [];
  private toKill: { o: LiveObs; dx: number; dz: number }[] = [];
  /** the live observatory within reach of the context button (or null) */
  nearOne: LiveObs | null = null;
  stats = { live: 0, shots: 0, cracked: 0, angry: 0, domes: 0 };

  constructor(private ctx: GameContext, private host: ObsHost, private shards: ShardRain, private pulses: Pulses, private sound: CrystalSound) {
    this.lattice = new SiteLattice(ctx, OBS_KIND);
    this.crystalMat = createCrystalMaterial('crystals.observatory');
    this.beamMat = new THREE.MeshBasicMaterial({ color: 0x9af8ff, transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide, toneMapped: false, fog: false });
    this.beamMat.name = 'crystals.beam';
  }

  get vc(): THREE.Material {
    return libMaterial('vc.flat', this.ctx);
  }
  get gloss(): THREE.Material {
    return libMaterial('vc.glossy', this.ctx);
  }

  update(dt: number, active: boolean): void {
    if (!active || !CFG.observatory.on) {
      if (this.live.size) this.clearAll();
      this.nearOne = null;
      return;
    }
    while (this.toKill.length) {
      const k = this.toKill.pop()!;
      this.destroy(k.o, k.dx, k.dz);
    }
    const f = this.ctx.control?.active?.focus ?? this.ctx.engine.camera.position;
    const off = this.ctx.origin.offset;
    this.scanT -= dt;
    if (this.scanT <= 0) {
      this.scanT = 1;
      this.scan(f.x + off.x, f.z + off.z);
    }
    let near: LiveObs | null = null;
    for (const o of this.live.values()) {
      this.step(o, dt);
      if (o.phase !== 'dead' && len2(o.root.position.x - f.x, o.root.position.z - f.z) < CFG.observatory.button) near = o;
    }
    this.nearOne = near;
  }

  private scan(fx: number, fz: number): void {
    const R0 = CFG.observatory.range;
    this.lattice.near(fx, fz, R0, this.list);
    for (const s of this.list) {
      if (len2(s.ax - fx, s.az - fz) > R0 || this.live.has(s.key) || this.building.has(s.key)) continue;
      this.building.add(s.key);
      this.ctx.tasks.enqueue('crystals.observatory.build', () => {
        try {
          this.build(s);
        } catch (err) {
          reportError('[crystals] observatory build failed', err);
        }
        this.building.delete(s.key);
        return true;
      });
    }
    for (const o of [...this.live.values()]) if (len2(o.site.ax - fx, o.site.az - fz) > R0 + 1000) this.drop(o);
    this.stats.live = this.live.size;
  }

  // ─────────────────────────────── build ───────────────────────────────

  private build(s: CrystalSite): void {
    const ctx = this.ctx;
    const ay = s.ay;
    const o: PrismSoup = { pos: [], col: [] };
    const WHITE = 0xf4f2f8;
    // plinth (octagonal, down into the mesa), drum, gallery ring, door
    pushCyl(o, mat(_m, 0, ay - 8, 0), 22, 21, 9, 8, 0xc8c4d4);
    pushCyl(o, mat(_m, 0, ay + 1, 0), 15, 15, DRUM_H, 24, WHITE);
    pushCyl(o, mat(_m, 0, ay + DRUM_H - 1.2, 0), 16.6, 16.6, 0.5, 24, 0x5a6a8a);
    pushBox(o, mat(_m, 0, ay + 2.6, 15.1), 1.6, 1.6, 0.2, 0x2a3a5a);
    // stripes: a cyan band round the drum
    pushCyl(o, mat(_m, 0, ay + 6.5, 0), 15.08, 15.08, 0.6, 24, 0x5ff0ff, false);
    // lab annex with a teal roof + windows
    pushBox(o, mat(_m, 24, ay + 3, 6, 0.2), 9, 3, 6, 0xe8e4ec, 0xf0eef4);
    pushBox(o, mat(_m, 24, ay + 6.3, 6, 0.2), 9.4, 0.3, 6.4, 0x2a8a9a, 0x3aa8b8);
    const annex = mat(new THREE.Matrix4(), 24, ay + 3, 6, 0.2);
    for (const k of [-5, 0, 5]) pushBox(o, _m2.copy(annex).multiply(mat(_m, k, 0.6, 6.05)), 1.3, 0.8, 0.1, 0x1a2a4a, 0x2a4a6a);
    // radio dish on a mast
    pushCyl(o, mat(_m, -22, ay, -14), 0.5, 0.4, 12, 6, 0x6a6a76);
    pushCyl(o, mat(_m, -22, ay + 12, -14, 0.7, 0, -0.9), 0.4, 7, 2.6, 16, 0xeceef4, false);
    pushCyl(o, mat(_m, -22, ay + 12, -14, 0.7, 0, -0.9), 0.15, 0.15, 5, 4, 0x4a4a54);
    // antenna mast + solar panels
    pushCyl(o, mat(_m, 10, ay, -22), 0.25, 0.12, 26, 4, 0x8a2a2a);
    for (const k of [0, 1, 2]) pushBox(o, mat(_m, -8 + k * 6, ay + 1.2, 22, 0, 0, -0.5), 2.6, 0.08, 1.6, 0x1a2a5a, 0x2a4a9a);
    const stat = new THREE.Mesh(soupGeometry(o), this.vc);
    stat.castShadow = true;
    stat.receiveShadow = true;
    // the dome (glossy, its own group: turns) with the slit facing +Z
    const d: PrismSoup = { pos: [], col: [] };
    pushDome(d, mat(_m, 0, 0, 0), DOME_R, 24, 7, 0xe8ecf4, 0.42);
    pushCyl(d, mat(_m, 0, -0.6, 0), DOME_R + 0.2, DOME_R + 0.2, 0.8, 24, 0x9aa4b8, false);
    // slit shutter rails
    for (const sx of [-1, 1]) pushBox(d, mat(_m, sx * 3.3, DOME_R * 0.55, DOME_R * 0.62, 0, 0, -0.75 * sx * 0), 0.25, 0.25, 0.25, 0x9aa4b8);
    const domeMesh = new THREE.Mesh(soupGeometry(d), this.gloss);
    domeMesh.castShadow = true;
    const dome = new THREE.Group();
    dome.position.set(0, ay + DRUM_H + 1, 0);
    dome.add(domeMesh);
    // the telescope (pivot inside the dome, elevation about local X), its crystal lens, the beam
    const t: PrismSoup = { pos: [], col: [] };
    pushCyl(t, mat(_m, 0, 0, -5, 0, 0, Math.PI / 2), 1.7, 1.9, 15, 10, 0x2a2a34);
    pushCyl(t, mat(_m, 0, 0, 9.5, 0, 0, Math.PI / 2), 2.4, 2.4, 0.8, 10, 0x8a8a96);
    pushBox(t, mat(_m, 0, -2.2, 0), 1.2, 2.2, 1.2, 0x3a3a44);
    const tubeMesh = new THREE.Mesh(soupGeometry(t), this.vc);
    tubeMesh.castShadow = true;
    const l: PrismSoup = { pos: [], col: [] };
    pushPrism(l, 0, 0, 10, 0, 0, 1, 2.2, 2.3, 6, 0x1fa8d0, 0x5ff0ff, 0xffffff, 1.4, 0.95, 0);
    const lens = new THREE.Mesh(soupGeometry(l), this.crystalMat);
    const beam = new THREE.Mesh(beamGeometry(), this.beamMat);
    beam.position.set(0, 0, 13.5);
    beam.visible = false;
    beam.frustumCulled = false;
    beam.renderOrder = 5;
    const scope = new THREE.Group();
    scope.position.set(0, PIVOT_Y - DRUM_H - 1, 0);
    scope.add(tubeMesh, lens, beam);
    dome.add(scope);
    // crystals growing round the plinth (it was built on a vein)
    const c: PrismSoup = { pos: [], col: [] };
    const CC = [0x5ff0ff, 0xff4fd8, 0x8a5aff, 0x7ad8ff];
    for (let i = 0; i < 9; i++) {
      const a = (i / 9) * Math.PI * 2 + 0.4;
      const r = 23 + (i % 3) * 2;
      pushPrism(c, Math.cos(a) * r, ay - 1.5, Math.sin(a) * r, Math.cos(a) * 0.5, 1, Math.sin(a) * 0.5, 3 + (i % 4) * 2.2, 0.9 + (i % 3) * 0.4, 6, 0x4a3a90, CC[i % CC.length], 0xffffff, 2, 0.88, i);
    }
    const crys = new THREE.Mesh(soupGeometry(c), this.crystalMat);
    crys.castShadow = true;
    const off = ctx.origin.offset;
    const root = new THREE.Group();
    root.name = `crystals.observatory.${s.key}`;
    root.position.set(s.ax - off.x, 0, s.az - off.z);
    root.rotation.y = s.yaw;
    root.add(stat, dome, crys);
    root.traverse((q) => (q.userData.owner = 'crystals'));
    ctx.engine.scene.add(root);
    root.updateMatrixWorld(true);
    const ob: LiveObs = { site: s, root, meshes: [stat, domeMesh, tubeMesh, lens, crys], dome, scope, lens, beam, body: null, domeCol: null, dmg: null, az: 0, el: 0.6, azGoal: 0, elGoal: 0.6, phase: 'idle', t: 0, tx: 0, ty: 0, tz: 0, giant: null, sparkT: 0, flying: null, flyT: 0, angryAt: -1e9 };
    this.live.set(s.key, ob);
    this.buildBody(ob);
    if (this.dead.has(s.key)) this.ruin(ob, true);
    this.stats.live = this.live.size;
  }

  private buildBody(o: LiveObs): void {
    const ctx = this.ctx;
    const w = ctx.physics.world;
    const ay = o.site.ay;
    _q.setFromAxisAngle(_n, o.site.yaw);
    const body = w.createRigidBody(R.RigidBodyDesc.fixed().setTranslation(o.root.position.x, 0, o.root.position.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }));
    o.body = body;
    const tag = { kind: 'building' as const, material: 'concrete' as const, data: { crystalObservatory: o.site.key } };
    const add = (d: RAPIER.ColliderDesc) => {
      const c = w.createCollider(d.setCollisionGroups(groups(G.WORLD, G.ALL)), body);
      ctx.physics.tag(c, tag);
      return c;
    };
    add(R.ColliderDesc.cylinder(4.5, 21.5).setTranslation(0, ay - 3.5, 0));
    const drum = add(R.ColliderDesc.cylinder(DRUM_H / 2, 15).setTranslation(0, ay + 1 + DRUM_H / 2, 0));
    o.domeCol = add(R.ColliderDesc.cylinder(DOME_R * 0.4, DOME_R).setTranslation(0, ay + DRUM_H + 1 + DOME_R * 0.4, 0));
    add(R.ColliderDesc.cuboid(9, 3.2, 6).setTranslation(24, ay + 3, 6).setRotation({ x: 0, y: Math.sin(0.1), z: 0, w: Math.cos(0.1) }));
    const dmg = ctx.damage;
    if (dmg) {
      o.dmg = dmg.register({
        kind: 'structure',
        material: 'concrete',
        center: _p.set(o.root.position.x, ay + 12, o.root.position.z),
        half: new THREE.Vector3(16, 13, 16),
        yaw: o.site.yaw,
        hp: CFG.observatory.hp,
        height: DRUM_H + DOME_R,
        colliders: [drum.handle, o.domeCol.handle],
        onHit: (_h, hit) => {
          if (hit.amount > 40) {
            this.ctx.damage?.debris.burst(hit.point, { count: 5, size: 0.7, look: 'concrete', speed: 9 });
            // shot at: it turns its lens on you (once every 12 s, only when idle)
            const now = performance.now() / 1000;
            if (o.phase === 'idle' && now - o.angryAt > 12 && CFG.observatory.angry) {
              o.angryAt = now;
              this.fireAtPlayer(o);
            }
          }
        },
        onDestroyed: (_h, hit) => {
          let dx = 0;
          let dz = 0;
          if (hit) {
            const d = len2(o.root.position.x - hit.point.x, o.root.position.z - hit.point.z) || 1;
            dx = (o.root.position.x - hit.point.x) / d;
            dz = (o.root.position.z - hit.point.z) / d;
          }
          this.toKill.push({ o, dx, dz });
        },
      });
    }
  }

  // ─────────────────────────────── aiming + firing ───────────────────────────────

  /** Point the dome + telescope at a LOCAL world point (goals; the motion is smoothed). */
  private aimAt(o: LiveObs, x: number, y: number, z: number): void {
    const c = Math.cos(o.site.yaw);
    const sn = Math.sin(o.site.yaw);
    const wx = x - o.root.position.x;
    const wz = z - o.root.position.z;
    // world → root-local (inverse yaw)
    const lx = wx * c - wz * sn;
    const lz = wx * sn + wz * c;
    o.azGoal = Math.atan2(lx, lz);
    o.elGoal = Math.atan2(y - (o.site.ay + PIVOT_Y), Math.max(1, len2(lx, lz)));
  }

  /** Fire at the nearest crystal giant (or `at` a LOCAL point). Returns a description or an error. */
  fire(o: LiveObs, at?: THREE.Vector3): string {
    if (o.phase === 'dead') return 'error: the observatory is wrecked';
    if (o.phase !== 'idle' && o.phase !== 'cool') return 'error: the lens is already charging';
    const off = this.ctx.origin.offset;
    o.giant = null;
    if (at) {
      o.tx = at.x;
      o.ty = at.y;
      o.tz = at.z;
    } else {
      const list = this.host.giants(o.site.ax, o.site.az).filter((g) => len2(g.ax - o.site.ax, g.az - o.site.az) < CFG.observatory.reach);
      const g = list.find((q) => q.kind === 'colossus') ?? list[0] ?? null;
      if (g) {
        o.giant = g;
        o.tx = g.ax - off.x;
        o.ty = g.ay + Math.min(g.height * 0.35, 60);
        o.tz = g.az - off.z;
      } else {
        // no crystal in reach: scorch the plateau 500 m out along the dome's facing
        const a = o.az + o.site.yaw;
        o.tx = o.root.position.x + Math.sin(a) * 500;
        o.tz = o.root.position.z + Math.cos(a) * 500;
        o.ty = sampleTerrain(o.tx + off.x, o.tz + off.z, INFO);
      }
    }
    this.aimAt(o, o.tx, o.ty, o.tz);
    o.phase = 'aim';
    o.t = 0;
    return o.giant ? `the observatory swings its crystal lens onto a ${Math.round(o.giant.height)} m ${o.giant.kind === 'colossus' ? 'colossus' : 'crystal'} ${Math.round(len2(o.giant.ax - o.site.ax, o.giant.az - o.site.az))} m away: charging…` : 'no crystal giant within 2.5 km: the lens scorches the plateau 500 m out';
  }

  private fireAtPlayer(o: LiveObs): void {
    const f = this.ctx.control?.active?.focus ?? this.ctx.engine.camera.position;
    // a near miss: 12 m to the side of you
    const dx = f.x - o.root.position.x;
    const dz = f.z - o.root.position.z;
    const d = len2(dx, dz) || 1;
    _v.set(f.x - (dz / d) * 12, f.y, f.z + (dx / d) * 12);
    const off = this.ctx.origin.offset;
    _v.y = Math.min(f.y, sampleTerrain(_v.x + off.x, _v.z + off.z, INFO) + 1);
    if (this.fire(o, _v).startsWith('error')) return;
    this.stats.angry++;
    this.ctx.events.emit('toast', { text: '🔭 The observatory turns its lens on you…', ms: 2200 });
  }

  private step(o: LiveObs, dt: number): void {
    if (o.flying) this.stepFlying(o, dt);
    if (o.phase === 'dead') return;
    const OB = CFG.observatory;
    o.t += dt;
    // idle: the dome turns slowly, the telescope scans; at night a faint beam sweeps the sky
    if (o.phase === 'idle') {
      o.azGoal = wrap(o.azGoal + dt * 0.06);
      o.elGoal = 0.75 + 0.2 * Math.sin(o.t * 0.11);
    }
    const da = wrap(o.azGoal - o.az);
    const ra = (o.phase === 'idle' ? 0.2 : OB.turnRate) * dt;
    o.az = wrap(o.az + Math.max(-ra, Math.min(ra, da)));
    const de = o.elGoal - o.el;
    const re = (o.phase === 'idle' ? 0.1 : OB.turnRate * 0.7) * dt;
    o.el += Math.max(-re, Math.min(re, de));
    o.dome.rotation.y = o.az;
    o.scope.rotation.x = -o.el;
    const night = GLOBAL_UNIFORMS.uNight.value;
    const beam = o.beam;
    switch (o.phase) {
      case 'idle':
        if (night > 0.45) {
          beam.visible = true;
          beam.scale.set(1.6, 1.6, 900);
          this.beamMat.opacity = 0.08 * Math.min(1, (night - 0.45) * 4);
        } else beam.visible = false;
        break;
      case 'aim':
        beam.visible = false;
        if ((Math.abs(da) < 0.02 && Math.abs(de) < 0.02) || o.t > 3.2) {
          o.phase = 'charge';
          o.t = 0;
          const cam = this.ctx.engine.camera.position;
          this.sound.charge(len2(o.root.position.x - cam.x, o.root.position.z - cam.z), OB.charge);
          this.pulses.charge(o.root.position.x, o.root.position.z, 60, OB.charge, 0x8a5aff, 3);
        }
        break;
      case 'charge': {
        // sparks at the lens, the beam a thin flicker
        o.sparkT -= dt;
        if (o.sparkT <= 0) {
          o.sparkT = 0.1;
          o.lens.getWorldPosition(_p);
          this.ctx.fx.sparks(_p, _n, 0.5 + o.t / OB.charge);
        }
        beam.visible = Math.random() < o.t / OB.charge;
        beam.scale.set(0.25, 0.25, 40);
        this.beamMat.opacity = 0.5;
        if (o.t >= OB.charge) this.shoot(o);
        break;
      }
      case 'fire': {
        const k = 1 - o.t / 0.9;
        beam.visible = k > 0;
        beam.scale.x = beam.scale.y = 1.8 * (0.6 + 0.4 * Math.sin(o.t * 60)) * Math.max(0.1, k);
        this.beamMat.opacity = Math.max(0, k);
        if (o.t >= 0.9) {
          o.phase = 'cool';
          o.t = 0;
          beam.visible = false;
        }
        break;
      }
      case 'cool':
        if (o.t > OB.cooldown) {
          o.phase = 'idle';
          o.t = 0;
        }
        break;
    }
  }

  /** The beam: from the lens to the target (length set once), the hit. */
  private shoot(o: LiveObs): void {
    o.phase = 'fire';
    o.t = 0;
    o.beam.getWorldPosition(_p);
    const L = Math.sqrt((o.tx - _p.x) ** 2 + (o.ty - _p.y) ** 2 + (o.tz - _p.z) ** 2);
    o.beam.scale.set(1.8, 1.8, Math.max(10, L));
    this.stats.shots++;
    const cam = this.ctx.engine.camera.position;
    this.sound.zap(len2(o.root.position.x - cam.x, o.root.position.z - cam.z));
    this.ctx.fx.flash?.(_p.x, _p.y, _p.z, 3, 0.35, 200);
    _v.set(o.tx, o.ty, o.tz);
    this.ctx.fx.flash?.(o.tx, o.ty, o.tz, 4, 0.5, 260);
    this.pulses.ring(o.tx, o.tz, 140, 1.4, 0x9af4ff, 2.6, 18);
    if (o.giant && o.giant.state === 'standing') {
      const d = len2(o.giant.ax - o.site.ax, o.giant.az - o.site.az) || 1;
      if (this.host.crack(o.giant, (o.giant.ax - o.site.ax) / d, (o.giant.az - o.site.az) / d, 0.25)) this.stats.cracked++;
      try {
        this.ctx.damage?.apply({ position: _v, radius: 8, impulse: 6000, kind: 'beam', damage: 300, source: 'crystals.beam' });
      } catch (err) {
        reportError('[crystals] beam hit failed', err);
      }
    } else {
      try {
        this.ctx.damage?.apply({ position: _v, radius: 11, impulse: 14000, kind: 'explosion', damage: 420, source: 'crystals.beam' });
      } catch (err) {
        reportError('[crystals] beam blast failed', err);
      }
      this.ctx.fx.dust(_v, 2.4, 0xe8e4f4);
      this.ctx.fx.glassShards(_v, 12);
    }
    const dc = len2(o.tx - cam.x, o.tz - cam.z);
    if (dc < 600) this.ctx.cameraRig.shake(0.35 * (1 - dc / 600), 0.5);
  }

  // ─────────────────────────────── destruction ───────────────────────────────

  /** Wrecked: the lens bursts into shards, the dome blows off and tumbles as a real body. */
  private destroy(o: LiveObs, dx: number, dz: number): void {
    if (o.phase === 'dead') return;
    this.dead.add(o.site.key);
    o.lens.getWorldPosition(_p);
    const seg = [_p.x, _p.y - 2, _p.z, _p.x, _p.y + 2, _p.z, 2.4];
    this.shards.burst(seg, 160, dx, dz, true, 2);
    this.ctx.fx.flash?.(_p.x, _p.y, _p.z, 4, 0.5, 300);
    const cam = this.ctx.engine.camera.position;
    this.sound.shatter(len2(_p.x - cam.x, _p.z - cam.z), 0.7);
    this.ctx.events.emit('toast', { text: '🔭💥 The observatory is wrecked', ms: 2000 });
    this.ruin(o, false);
    // the dome flies
    const w = this.ctx.physics.world;
    o.dome.getWorldPosition(_v);
    o.dome.getWorldQuaternion(_q);
    try {
      const body = w.createRigidBody(
        R.RigidBodyDesc.dynamic()
          .setTranslation(_v.x, _v.y + 0.5, _v.z)
          .setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w })
          .setLinvel(dx * 9, 16, dz * 9)
          .setAngvel({ x: dz * 1.4, y: 0.6, z: -dx * 1.4 })
          .setCcdEnabled(true),
      );
      const pts: number[] = [];
      for (let j = 0; j <= 3; j++) {
        const ph = (j / 3) * (Math.PI / 2);
        const n = j === 3 ? 1 : 10;
        for (let i = 0; i < n; i++) {
          const a = (i / n) * Math.PI * 2;
          pts.push(Math.sin(a) * Math.cos(ph) * DOME_R, Math.sin(ph) * DOME_R, Math.cos(a) * Math.cos(ph) * DOME_R);
        }
      }
      const desc = R.ColliderDesc.convexHull(new Float32Array(pts)) ?? R.ColliderDesc.ball(DOME_R * 0.7);
      const col = w.createCollider(desc.setMass(22000).setFriction(0.6).setRestitution(0.2).setCollisionGroups(groups(G.DEBRIS, G.ALL)), body);
      this.ctx.physics.tag(col, { kind: 'debris', material: 'metal' });
      this.ctx.physicsBudget?.track(body, { owner: 'crystals', priority: 3, onRemove: () => {
        o.flying = null;
        o.dome.visible = false;
      } });
      o.flying = body;
      o.flyT = 0;
      this.stats.domes++;
    } catch (err) {
      reportError('[crystals] dome body failed', err);
      o.dome.visible = false;
    }
  }

  /** The wrecked state (no dome collider, no lens, no D01, no firing). */
  private ruin(o: LiveObs, hideDome: boolean): void {
    o.phase = 'dead';
    o.beam.visible = false;
    o.lens.visible = false;
    if (o.dmg) {
      try {
        o.dmg.unregister();
      } catch {
        /* gone */
      }
      o.dmg = null;
    }
    const w = this.ctx.physics.world;
    if (o.domeCol) {
      try {
        if (w.colliders.contains(o.domeCol.handle)) w.removeCollider(o.domeCol, true);
      } catch {
        /* gone */
      }
      o.domeCol = null;
    }
    if (hideDome) o.dome.visible = false;
  }

  private stepFlying(o: LiveObs, dt: number): void {
    const b = o.flying!;
    const w = this.ctx.physics.world;
    if (!w.bodies.contains(b.handle)) {
      o.flying = null;
      o.dome.visible = false;
      return;
    }
    o.flyT += dt;
    const t = b.translation(_t as RAPIER.Vector);
    const r = b.rotation(_r as RAPIER.Rotation);
    _m.compose(_p.set(t.x, t.y, t.z), _q.set(r.x, r.y, r.z, r.w), _s.set(1, 1, 1));
    _m2.copy(o.root.matrixWorld).invert().multiply(_m);
    _m2.decompose(o.dome.position, o.dome.quaternion, _s);
    // it comes to rest: a fixed wreck (no dynamic body after 12 s)
    if (o.flyT > 12 || (o.flyT > 3 && b.isSleeping())) {
      try {
        this.ctx.physicsBudget?.untrack(b);
        b.setBodyType(R.RigidBodyType.Fixed, false);
      } catch {
        /* gone */
      }
      o.flying = null;
    }
  }

  // ─────────────────────────────── api ───────────────────────────────

  nearestLive(fx: number, fz: number): LiveObs | null {
    let best: LiveObs | null = null;
    let bd = Infinity;
    for (const o of this.live.values()) {
      const d = len2(o.site.ax - fx, o.site.az - fz);
      if (d < bd) {
        bd = d;
        best = o;
      }
    }
    return best;
  }

  /** A viewpoint 130 m out on the mesa, looking at the dome (ABSOLUTE + heading vector). */
  viewOf(s: CrystalSite): { x: number; z: number; dx: number; dz: number } {
    const a = s.yaw + 0.6;
    const x = s.ax + Math.sin(a) * 130;
    const z = s.az + Math.cos(a) * 130;
    return { x, z, dx: s.ax - x, dz: s.az - z };
  }

  /** Command: wreck it now. */
  wreck(o: LiveObs): void {
    const f = this.ctx.control?.active?.focus ?? this.ctx.engine.camera.position;
    const d = len2(o.root.position.x - f.x, o.root.position.z - f.z) || 1;
    this.destroy(o, (o.root.position.x - f.x) / d, (o.root.position.z - f.z) / d);
  }

  private drop(o: LiveObs): void {
    if (o.flying) {
      try {
        this.ctx.physicsBudget?.untrack(o.flying);
        this.ctx.physics.world.removeRigidBody(o.flying);
      } catch {
        /* gone */
      }
      o.flying = null;
    }
    if (o.dmg) {
      try {
        o.dmg.unregister();
      } catch {
        /* gone */
      }
      o.dmg = null;
    }
    if (o.body) {
      try {
        this.ctx.physics.world.removeRigidBody(o.body);
      } catch {
        /* gone */
      }
      o.body = null;
    }
    o.root.removeFromParent();
    for (const q of o.meshes) q.geometry.dispose();
    this.live.delete(o.site.key);
    if (this.nearOne === o) this.nearOne = null;
    this.stats.live = this.live.size;
  }

  restore(): void {
    this.dead.clear();
    for (const o of [...this.live.values()]) this.drop(o);
    this.scanT = 0;
  }

  private clearAll(): void {
    for (const o of [...this.live.values()]) this.drop(o);
  }

  dispose(): void {
    this.clearAll();
    this.ctx.tasks.cancel('crystals.observatory.build');
    this.lattice.dispose();
    this.crystalMat.dispose();
    this.beamMat.dispose();
    beamGeo?.dispose();
    beamGeo = null;
  }
}
