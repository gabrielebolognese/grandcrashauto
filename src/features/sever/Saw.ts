import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { CONFIG } from '../../config';
import { G, RAPIER, groups } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import { libMaterial } from '../../core/materials';
import { len2 } from '../../core/math';
import type { GameContext } from '../../game/contracts';
import { registerPlayable, registerSpawnable, type Handoff, type Playable } from '../../game/registry';
import type { LotRec } from '../citydamage/lots';
import { makePlane } from './clip';
import { SEVER } from './config';
import type { SeverSystem } from './Sever';
import type { CutRegion } from './types';

const UP = new THREE.Vector3(0, 1, 0);
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _m = new THREE.Vector3();
const _n = new THREE.Vector3();
const _p = new THREE.Vector3();
const _t = new THREE.Vector3();
const _mat = new THREE.Matrix4();
const _plane = makePlane();
const _region: CutRegion = { ax: 0, ay: 0, az: 0, bx: 0, by: 0, bz: 0, reach: 1.5 };
const _kt = { x: 0, y: 0, z: 0 };
const _kq = { x: 0, y: 0, z: 0, w: 1 };
const _q = new THREE.Quaternion();
const ONLY_LOT = ['buildings'];
const ONLY_STRIP = ['fleet', 'trees', 'structures', 'd01'];
const VIEWS = ['chase', 'wire', 'opposite', 'overhead'] as const;
type SawView = (typeof VIEWS)[number];

/** A building the wire is inside: where it went in (ABSOLUTE wire centre + height) and where it is now. */
interface Cutting {
  lot: LotRec;
  ex: number; ey: number; ez: number;
  lx: number; ly: number; lz: number;
  seen: boolean;
  sparkT: number;
}

/**
 * T6-N07 · the Wire Saw: two orange lattice masts (40 m) on crawler tracks joined by a diamond wire. You drive the
 * left mast; the right one mirrors you on the far side of whatever the wire touches (a ray from `sawReach` m out back
 * toward you finds the far face, ≤ 160 m) and slides along. The wire saws through buildings at its height: when it
 * leaves a building on the far side, the swept plane (the wire's entry and exit lines; at least `sawMinTilt`° toward
 * where you drove) is committed as a Sever cut. Cars, trees, columns and props on the wire's line are cut as it passes.
 * Kinematic machine (ABSOLUTE pose), mode 'saw' (generic block), camera written after the rig (uiUpdate).
 */
export class WireSaw {
  exists = false;
  active = false;
  ax = 0;
  az = 0;
  yaw = 0;
  v = 0;
  wire = 12;
  far = 40;
  private farT = 40;
  private od = false;
  private touchUp = false;
  private touchDown = false;
  private touchOD = false;
  autoGas: number | null = null;
  autoSteer = 0;
  private gl = 0;
  private gr = 0;
  private rootL: THREE.Group | null = null;
  private rootR: THREE.Group | null = null;
  private carL: THREE.Mesh | null = null;
  private carR: THREE.Mesh | null = null;
  private wireMesh: THREE.Mesh | null = null;
  private wireMat: THREE.MeshBasicMaterial | null = null;
  private mastGeo: THREE.BufferGeometry | null = null;
  private carGeo: THREE.BufferGeometry | null = null;
  private bodyL: RAPIER.RigidBody | null = null;
  private bodyR: RAPIER.RigidBody | null = null;
  private cutting = new Map<LotRec, Cutting>();
  private cands: LotRec[] = [];
  private candT = 0;
  private farProbeT = 0;
  private stripT = 0;
  private sawing = 0;
  private trackPhase = 0;
  view: SawView = 'chase';
  private lastRig = '';
  private readonly camPos = new THREE.Vector3();
  private readonly camLook = new THREE.Vector3();
  private snapCam = true;
  private start = { ax: 0, az: 0, yaw: 0 };
  private playableObj: Playable | null = null;
  private readonly focusV = new THREE.Vector3();
  cuts = 0;

  constructor(private ctx: GameContext, private sys: SeverSystem) {
    const M = ['saw'] as const;
    const ui = ctx.ui;
    ui.addButton({ id: 'sever.wireUp', slot: 'r1', label: 'WIRE', icon: '▲', modes: M, touchOnly: true, onHold: (on) => (this.touchUp = on) });
    ui.addButton({ id: 'sever.wireDown', slot: 'r2', label: 'WIRE', icon: '▼', modes: M, touchOnly: true, onHold: (on) => (this.touchDown = on) });
    ui.addButton({ id: 'sever.od', slot: 'r3', label: 'OVERDRIVE', icon: '⚡', modes: M, touchOnly: true, onPress: () => (this.touchOD = !this.touchOD), active: () => this.od });
    ui.setModeCard('saw', () => {
      if (!this.exists) return null;
      return {
        big: String(Math.round(this.wire)), unit: 'm WIRE',
        line: `${Math.round(Math.abs(this.v) * 3.6)} km/h${this.od ? ' ⚡' : ''} · far mast ${Math.round(this.far)} m${this.sawing > 0 ? ` · SAWING ${this.sawing}` : ''} · ${this.cuts} cut`,
        meter: (this.wire - SEVER.sawWireMin) / Math.max(1, SEVER.sawWireMax - SEVER.sawWireMin),
      };
    });
    ctx.events.on('originShift', ({ delta }) => {
      this.camPos.x -= delta.x;
      this.camPos.z -= delta.z;
      this.camLook.x -= delta.x;
      this.camLook.z -= delta.z;
    });
  }

  init(): void {
    /* built lazily on the first use */
  }

  // ─────────────────────────────── build ───────────────────────────────
  private ensureBuilt(): void {
    if (this.rootL) return;
    const ctx = this.ctx;
    const mat = libMaterial('vc.flat', ctx);
    this.mastGeo = mastGeometry();
    this.carGeo = colored(new THREE.BoxGeometry(2.8, 1.4, 2.8), 0xffd23a);
    this.wireMat = new THREE.MeshBasicMaterial({ color: 0xfff1d6, toneMapped: false });
    const mk = (name: string) => {
      const g = new THREE.Group();
      g.name = name;
      g.userData.owner = 'sever';
      const mast = new THREE.Mesh(this.mastGeo!, mat);
      mast.castShadow = true;
      mast.receiveShadow = true;
      g.add(mast);
      const car = new THREE.Mesh(this.carGeo!, mat);
      car.castShadow = true;
      g.add(car);
      ctx.engine.scene.add(g);
      return { g, car };
    };
    const l = mk('sever-saw-left');
    const r = mk('sever-saw-right');
    this.rootL = l.g;
    this.carL = l.car;
    this.rootR = r.g;
    this.carR = r.car;
    // the right mast faces the other way (its crawler mirrors)
    const w = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), this.wireMat);
    w.name = 'sever-saw-wire';
    w.frustumCulled = false;
    w.userData.owner = 'sever';
    ctx.engine.scene.add(w);
    this.wireMesh = w;
    this.setVisible(false);
  }

  private setVisible(on: boolean): void {
    if (this.rootL) this.rootL.visible = on;
    if (this.rootR) this.rootR.visible = on;
    if (this.wireMesh) this.wireMesh.visible = on;
  }

  private makeBodies(): void {
    const ctx = this.ctx;
    if (this.bodyL) return;
    try {
      const w = ctx.physics.world;
      const mk = () => {
        const b = w.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased());
        const c1 = w.createCollider(RAPIER.ColliderDesc.cuboid(2.9, 0.9, 4).setTranslation(0, 0.9, 0).setCollisionGroups(groups(G.WORLD, G.ALL)), b);
        const c2 = w.createCollider(RAPIER.ColliderDesc.cuboid(1.3, SEVER.sawMast / 2, 1.3).setTranslation(0, SEVER.sawMast / 2 + 1.8, 0).setCollisionGroups(groups(G.WORLD, G.ALL)), b);
        ctx.physics.tag(c1, { kind: 'misc', material: 'metal' });
        ctx.physics.tag(c2, { kind: 'misc', material: 'metal' });
        return b;
      };
      this.bodyL = mk();
      this.bodyR = mk();
    } catch (err) {
      reportError('[sever] saw bodies failed', err);
    }
  }

  // ─────────────────────────────── API ───────────────────────────────
  place(ax: number, az: number, yaw: number): void {
    this.ensureBuilt();
    this.makeBodies();
    this.ax = ax;
    this.az = az;
    this.yaw = yaw;
    this.v = 0;
    this.far = this.farT = 40;
    this.exists = true;
    this.cutting.clear();
    this.start = { ax, az, yaw };
    this.setVisible(true);
    this.farProbeT = 0;
    this.pose(0);
    this.snapCam = true;
  }

  setWire(m: number): string {
    this.wire = Math.max(SEVER.sawWireMin, Math.min(SEVER.sawWireMax, m));
    return `wire at ${Math.round(this.wire)} m`;
  }

  get stats(): { wire: number; speed: number } | null {
    return this.exists ? { wire: Math.round(this.wire * 10) / 10, speed: Math.round(Math.abs(this.v) * 3.6) } : null;
  }

  playable(): Playable {
    if (this.playableObj) return this.playableObj;
    const s = this;
    const ctx = this.ctx;
    this.playableObj = {
      id: 'sever.saw',
      mode: 'saw',
      enter(h: Handoff) {
        const o = ctx.origin.offset;
        const ax = h.position.x + o.x, az = h.position.z + o.z;
        if (!s.exists || (s.ax - ax) ** 2 + (s.az - az) ** 2 > 250 * 250) s.place(ax, az, h.yaw);
        s.active = true;
        s.touchOD = s.touchUp = s.touchDown = false;
        s.snapCam = true;
        s.lastRig = ctx.cameraRig.mode;
        ctx.events.emit('toast', { text: '〰️ WIRE SAW · W/S drive · A/D steer · Space/Ctrl wire up/down · Shift OVERDRIVE · C camera · drive past a tower to saw it', ms: 4600 });
      },
      exit(): Handoff {
        s.active = false;
        s.autoGas = null;
        s.sys.sound.stopSaw();
        const o = ctx.origin.offset;
        // step down on the left of the left mast (the wire runs to the right)
        const x = s.ax - o.x + Math.cos(s.yaw) * 6, z = s.az - o.z - Math.sin(s.yaw) * 6;
        return { position: new THREE.Vector3(x, s.groundAt(x, z) + 0.2, z), velocity: new THREE.Vector3(), yaw: s.yaw, pitch: 0, agl: 0, grounded: true };
      },
      place(h: Handoff) {
        const o = ctx.origin.offset;
        s.place(h.position.x + o.x, h.position.z + o.z, h.yaw);
      },
      handoff(out: Handoff) {
        const o = ctx.origin.offset;
        out.position.set(s.ax - o.x, s.gl + 1, s.az - o.z);
        out.velocity.set(Math.sin(s.yaw) * s.v, 0, Math.cos(s.yaw) * s.v);
        out.yaw = s.yaw;
        out.pitch = 0;
        out.agl = 0;
        out.grounded = true;
        return out;
      },
      get focus() {
        return s.exists ? s.focusV.set(s.ax - ctx.origin.offset.x, s.gl + 4, s.az - ctx.origin.offset.z) : null;
      },
      explode() {
        s.explode();
      },
      reset() {
        s.place(s.start.ax, s.start.az, s.start.yaw);
      },
      interact() {
        void ctx.control.become('foot');
        return true;
      },
    };
    return this.playableObj;
  }

  explode(): void {
    if (!this.exists) return;
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const fx = ctx.fx as unknown as { blast?: (b: Record<string, unknown>) => unknown };
    for (const [x, z, y] of [[this.ax - o.x, this.az - o.z, this.gl + this.wire], [this.rx() - o.x, this.rz() - o.z, this.gr + this.wire]]) {
      try {
        if (typeof fx.blast === 'function') fx.blast.call(ctx.fx, { position: _v.set(x, y, z), radius: 16, tier: 'medium', source: 'sever.saw' });
      } catch {
        /* fx */
      }
    }
    this.place(this.start.ax, this.start.az, this.start.yaw);
  }

  private rx(): number {
    return this.ax - Math.cos(this.yaw) * this.far;
  }
  private rz(): number {
    return this.az + Math.sin(this.yaw) * this.far;
  }

  groundAt(x: number, z: number): number {
    return this.sys.groundAt(x, z);
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  frame(dt: number, realDt: number): void {
    if (!this.exists) {
      this.sys.stats.saw = null;
      return;
    }
    this.sys.stats.saw = this.stats;
    if (this.ctx.game.state !== 'driving' && this.ctx.game.state !== 'title' && this.ctx.game.state !== 'menu') return;
    this.drive(Math.min(0.05, dt));
    this.probeFar(dt);
    this.pose(dt);
    this.saw(dt);
    if (this.active) this.sys.sound.sawVoice(0.4 + (this.sawing > 0 ? 0.6 : 0) + Math.min(0.3, Math.abs(this.v) * 0.05), this.sawing > 0 ? (this.od ? 1 : 0.7) : this.od ? 0.5 : 0.2);
    void realDt;
  }

  private drive(dt: number): void {
    const st = this.ctx.input.state;
    let gas = this.autoGas ?? 0, steer = this.autoSteer, up = false, down = false, od = false;
    if (this.active) {
      if (this.autoGas === null) gas = THREE.MathUtils.clamp(st.moveY || 0, -1, 1);
      if (Math.abs(st.moveX || 0) > 0.05) steer = THREE.MathUtils.clamp(st.moveX || 0, -1, 1);
      else if (this.autoGas === null) steer = 0;
      up = (st.up || 0) > 0.3 || this.touchUp;
      down = (st.down || 0) > 0.3 || this.touchDown;
      od = !!st.boost || this.touchOD;
    }
    this.od = od;
    const kmh = Math.max(1, SEVER.sawKmh) * (od ? 2 : 1);
    let vmax = kmh / 3.6;
    if (this.sawing > 0) vmax = Math.min(vmax, (Math.max(0.5, SEVER.sawRate) * (od ? 2 : 1)) / 2);
    const target = gas * vmax;
    const acc = 3;
    this.v += THREE.MathUtils.clamp(target - this.v, -acc * dt, acc * dt);
    // tracks pivot: turn even at a standstill
    this.yaw -= steer * 0.32 * dt * (this.v < -0.1 ? -1 : 1);
    this.ax += Math.sin(this.yaw) * this.v * dt;
    this.az += Math.cos(this.yaw) * this.v * dt;
    if (up) this.wire += SEVER.sawWireSpeed * dt;
    if (down) this.wire -= SEVER.sawWireSpeed * dt;
    this.wire = Math.max(SEVER.sawWireMin, Math.min(SEVER.sawWireMax, this.wire));
    this.trackPhase += this.v * dt;
  }

  /** The far mast: the far face of whatever the wire's line meets within sawReach (a ray back toward us). */
  private probeFar(dt: number): void {
    this.farProbeT -= dt;
    if (this.farProbeT <= 0) {
      this.farProbeT = 0.25;
      const ctx = this.ctx;
      const o = ctx.origin.offset;
      const reach = Math.max(30, SEVER.sawReach);
      const rxv = -Math.cos(this.yaw), rzv = Math.sin(this.yaw);
      const lx = this.ax - o.x, lz = this.az - o.z;
      let best = -1;
      for (const hk of [1, 0.5, 0.15]) {
        const y = this.gl + Math.max(2, this.wire * hk);
        _p.set(lx + rxv * reach, y, lz + rzv * reach);
        _n.set(-rxv, 0, -rzv);
        try {
          const hit = ctx.physics.raycast(_p, _n, reach - 6, groups(G.ALL, G.WORLD), this.bodyR ?? undefined);
          if (hit && hit.collider.parent()?.handle !== this.bodyL?.handle) best = Math.max(best, reach - hit.toi);
        } catch {
          /* physics */
        }
      }
      if (best > 0) this.farT = Math.min(reach + 10, Math.max(18, best + 10));
      else this.farT = Math.max(30, Math.min(this.farT, 60));
    }
    const k = 1 - Math.exp(-dt * 1.5);
    // the far mast only moves outward fast (never pulls the wire back through a building it is sawing)
    if (this.farT > this.far || this.sawing === 0) this.far += (this.farT - this.far) * k;
  }

  /** Visual + kinematic bodies at the ABSOLUTE pose. */
  private pose(dt: number): void {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const lx = this.ax - o.x, lz = this.az - o.z;
    const rx = this.rx() - o.x, rz = this.rz() - o.z;
    this.gl = this.groundAt(lx, lz);
    this.gr = this.groundAt(rx, rz);
    const Y = this.gl + this.wire;
    const L = this.rootL, R = this.rootR;
    if (L && R) {
      L.position.set(lx, this.gl, lz);
      L.rotation.set(0, this.yaw, 0);
      R.position.set(rx, this.gr, rz);
      R.rotation.set(0, this.yaw, 0);
      if (this.carL) this.carL.position.set(0, Math.max(2, Y - this.gl), 0);
      if (this.carR) this.carR.position.set(0, Math.max(2, Math.min(SEVER.sawMast, Y - this.gr)), 0);
    }
    const w = this.wireMesh;
    if (w) {
      _v.set(lx, Y, lz);
      _w.set(rx, Math.max(this.gr + 2, Math.min(this.gr + SEVER.sawMast, Y)), rz);
      w.position.copy(_v).add(_w).multiplyScalar(0.5);
      const len = _v.distanceTo(_w);
      _t.copy(_w).sub(_v).normalize();
      w.quaternion.setFromUnitVectors(_n.set(0, 0, 1), _t);
      const th = this.sawing > 0 ? 0.16 : 0.09;
      w.scale.set(th, th, Math.max(0.1, len));
      if (this.wireMat) {
        const hot = this.sawing > 0 ? 1 : 0.55;
        this.wireMat.color.setRGB(1, 0.75 + 0.2 * hot, 0.55 + 0.3 * hot).multiplyScalar(1 + hot * 1.5);
      }
    }
    const step = (b: RAPIER.RigidBody | null, x: number, y: number, z: number) => {
      if (!b) return;
      _kt.x = x;
      _kt.y = y;
      _kt.z = z;
      _q.setFromAxisAngle(UP, this.yaw);
      _kq.x = _q.x;
      _kq.y = _q.y;
      _kq.z = _q.z;
      _kq.w = _q.w;
      try {
        if (dt <= 0) {
          b.setTranslation(_kt, true);
          b.setRotation(_kq, true);
        } else {
          b.setNextKinematicTranslation(_kt);
          b.setNextKinematicRotation(_kq);
        }
      } catch {
        /* body */
      }
    };
    step(this.bodyL, lx, this.gl, lz);
    step(this.bodyR, rx, this.gr, rz);
  }

  /** The wire against buildings (enter / leave → cut) + the strip (cars, trees, columns, props). */
  private saw(dt: number): void {
    const cd = this.sys.cityDamage;
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const lx = this.ax - o.x, lz = this.az - o.z;
    const rx = this.rx() - o.x, rz = this.rz() - o.z;
    const Y = this.gl + this.wire;
    this.candT -= dt;
    if (cd && this.candT <= 0) {
      this.candT = 0.25;
      this.cands.length = 0;
      _v.set((lx + rx) / 2, Y, (lz + rz) / 2);
      const list = this.cands;
      cd.forEachSection(_v, this.far / 2 + 60, (set, id) => {
        const lot = cd.lotOf(set, id);
        if (lot && !lot.ruined && list[list.length - 1] !== lot && !list.includes(lot)) list.push(lot);
      });
    }
    for (const c of this.cutting.values()) c.seen = false;
    let sawing = 0;
    for (const lot of this.cands) {
      if (lot.ruined) continue;
      if (Y < lot.y + 0.5 || Y > lot.y + lot.top - Math.max(0.5, SEVER.minAbove)) continue;
      const hit = segBox(lx, lz, rx, rz, lot.ax - o.x, lot.az - o.z, lot.w / 2, lot.d / 2, lot.yaw);
      if (!hit) continue;
      sawing++;
      const mx = lx + (rx - lx) * (_t0 + _t1) * 0.5, mz = lz + (rz - lz) * (_t0 + _t1) * 0.5;
      let c = this.cutting.get(lot);
      if (!c) {
        c = { lot, ex: mx + o.x, ey: Y, ez: mz + o.z, lx: mx + o.x, ly: Y, lz: mz + o.z, seen: true, sparkT: 0 };
        this.cutting.set(lot, c);
      }
      c.seen = true;
      c.lx = mx + o.x;
      c.ly = Y;
      c.lz = mz + o.z;
      c.sparkT -= dt;
      if (c.sparkT <= 0) {
        c.sparkT = this.od ? 0.04 : 0.07;
        for (const t of [_t0, _t1]) {
          _p.set(lx + (rx - lx) * t, Y, lz + (rz - lz) * t);
          try {
            ctx.fx.sparks(_p, _n.set(-Math.sin(this.yaw), 0.3, -Math.cos(this.yaw)), this.od ? 1.2 : 0.8);
            if (Math.random() < 0.35) ctx.glass?.shatterAt(_p, 2.5);
          } catch {
            /* fx */
          }
        }
      }
    }
    this.sawing = sawing;
    // the wire left a building: commit its cut
    for (const [lot, c] of this.cutting) {
      if (c.seen) continue;
      this.cutting.delete(lot);
      if (lot.ruined) continue;
      this.commit(c);
    }
    // the strip: cars, trees, columns, props on the wire's line
    this.stripT -= dt;
    if (this.stripT <= 0 && Math.abs(this.v) > 0.2) {
      this.stripT = 0.25;
      _plane.px = (lx + rx) / 2;
      _plane.py = Y;
      _plane.pz = (lz + rz) / 2;
      _plane.nx = 0;
      _plane.ny = 1;
      _plane.nz = 0;
      _region.ax = lx;
      _region.az = lz;
      _region.bx = rx;
      _region.bz = rz;
      _region.ay = _region.by = Y;
      _region.reach = 1.5;
      try {
        this.sys.cut(_plane, { region: _region, source: 'saw', only: ONLY_STRIP });
      } catch (err) {
        reportError('[sever] saw strip failed', err);
      }
    }
  }

  private commit(c: Cutting): void {
    const o = this.ctx.origin.offset;
    const lot = c.lot;
    _m.set(c.lx - c.ex, c.ly - c.ey, c.lz - c.ez);
    const moved = len2(_m.x, _m.z);
    if (moved < 0.45 * Math.min(lot.w, lot.d)) return; // the wire backed out: no cut
    _w.set(-Math.cos(this.yaw), 0, Math.sin(this.yaw));
    _n.crossVectors(_w, _m);
    if (_n.lengthSq() < 1e-8) return;
    _n.normalize();
    if (_n.y < 0) _n.negate();
    // at least sawMinTilt toward where we drove: the top slides off the way the saw pushed it
    const mh = _t.set(_m.x, 0, _m.z).normalize();
    const minT = (Math.max(0, SEVER.sawMinTilt) * Math.PI) / 180;
    const tilt = Math.acos(Math.min(1, _n.y));
    if (tilt < minT) _n.copy(UP).multiplyScalar(Math.cos(minT)).addScaledVector(mh, Math.sin(minT));
    _plane.px = (c.ex + c.lx) / 2 - o.x;
    _plane.py = (c.ey + c.ly) / 2;
    _plane.pz = (c.ez + c.lz) / 2 - o.z;
    _plane.nx = _n.x;
    _plane.ny = _n.y;
    _plane.nz = _n.z;
    const cx = lot.ax - o.x, cz = lot.az - o.z;
    _region.ax = _region.bx = cx;
    _region.az = _region.bz = cz;
    _region.ay = _region.by = _plane.py;
    _region.reach = 1;
    try {
      if (this.sys.cut(_plane, { region: _region, source: 'saw', only: ONLY_LOT }) > 0) this.cuts++;
    } catch (err) {
      reportError('[sever] saw cut failed', err);
    }
  }

  // ─────────────────────────────── camera (after the rig) ───────────────────────────────
  camera(realDt: number): void {
    if (!this.active || !this.exists || this.ctx.game.state !== 'driving') return;
    const ctx = this.ctx;
    const cam = ctx.engine.camera;
    const dt = Math.min(0.1, Math.max(0, realDt));
    const rig = ctx.cameraRig.mode;
    if (rig !== this.lastRig) {
      if (this.lastRig) {
        this.view = VIEWS[(VIEWS.indexOf(this.view) + 1) % VIEWS.length];
        this.snapCam = true;
        ctx.events.emit('toast', { text: `〰️ camera: ${this.view}`, ms: 900 });
      }
      this.lastRig = rig;
    }
    const o = ctx.origin.offset;
    const lx = this.ax - o.x, lz = this.az - o.z;
    const rx = this.rx() - o.x, rz = this.rz() - o.z;
    const fx = Math.sin(this.yaw), fz = Math.cos(this.yaw);
    const Y = this.gl + this.wire;
    const mx = (lx + rx) / 2, mz = (lz + rz) / 2;
    let fov = 62;
    switch (this.view) {
      case 'chase':
        _p.set(lx - fx * 34 + Math.cos(this.yaw) * 14, this.gl + 22, lz - fz * 34 - Math.sin(this.yaw) * 14);
        _t.set(mx * 0.35 + lx * 0.65 + fx * 20, this.gl + Math.max(8, this.wire * 0.7), mz * 0.35 + lz * 0.65 + fz * 20);
        break;
      case 'wire':
        _p.set(lx - fx * 9 - Math.cos(this.yaw) * 2, Y + 2.5, lz - fz * 9 + Math.sin(this.yaw) * 2);
        _t.set(mx, Y, mz);
        fov = 56;
        break;
      case 'opposite':
        _p.set(rx + fx * 30 - Math.cos(this.yaw) * 18, this.gr + 18, rz + fz * 30 + Math.sin(this.yaw) * 18);
        _t.set(mx, Math.max(this.gl, this.gr) + this.wire * 0.6, mz);
        break;
      default:
        _p.set(mx - fx * 40, Y + 110, mz - fz * 40);
        _t.set(mx + fx * 10, Y, mz + fz * 10);
        fov = 58;
    }
    if (this.snapCam) {
      this.camPos.copy(_p);
      this.camLook.copy(_t);
      this.snapCam = false;
    } else {
      const a = 1 - Math.exp(-dt * 3);
      this.camPos.lerp(_p, a);
      this.camLook.lerp(_t, Math.min(1, a * 1.4));
    }
    cam.position.copy(this.camPos);
    if (this.sawing > 0) {
      const s = this.od ? 0.12 : 0.06;
      cam.position.x += (Math.random() - 0.5) * s;
      cam.position.y += (Math.random() - 0.5) * s;
    }
    _mat.lookAt(cam.position, this.camLook, UP);
    cam.quaternion.setFromRotationMatrix(_mat);
    if (Math.abs(cam.fov - fov) > 0.05) {
      cam.fov += (fov - cam.fov) * Math.min(1, dt * 4);
      cam.far = Math.max(cam.far, CONFIG.camera.far);
      cam.updateProjectionMatrix();
    }
    ctx.cameraRig.lateUpdate?.();
  }

  command(args: string[]): string {
    const ctx = this.ctx;
    const a = (args[0] ?? 'here').toLowerCase();
    const n = Number(args[1]);
    switch (a) {
      case 'here':
      case 'go':
        void ctx.control.become('sever.saw');
        return 'Wire Saw: W/S drive, A/D steer, Space/Ctrl wire, drive past a tower to saw it';
      case 'gas':
        if (!this.exists) return 'error: no Wire Saw (sever saw)';
        this.autoGas = Number.isFinite(n) ? THREE.MathUtils.clamp(n, -1, 1) : 1;
        return `gas ${this.autoGas}`;
      case 'stop':
        this.autoGas = null;
        this.autoSteer = 0;
        this.v = 0;
        return 'stopped';
      case 'steer':
        this.autoSteer = Number.isFinite(n) ? THREE.MathUtils.clamp(n, -1, 1) : 0;
        return `steer ${this.autoSteer}`;
      case 'wire':
        if (!Number.isFinite(n)) return 'error: sever saw wire <m>';
        return this.setWire(n);
      case 'cam':
      case 'camera': {
        const v = args[1] as SawView;
        if (!VIEWS.includes(v)) return `error: sever saw cam ${VIEWS.join('|')}`;
        this.view = v;
        this.snapCam = true;
        return `camera ${v}`;
      }
      case 'exit':
        void ctx.control.become('foot');
        return 'out of the cab';
      case 'status':
        return JSON.stringify({ exists: this.exists, active: this.active, ...this.stats, far: Math.round(this.far), sawing: this.sawing, cuts: this.cuts });
    }
    return 'error: sever saw [here] | gas <-1..1> | steer <-1..1> | wire <m> | cam chase|wire|opposite|overhead | stop | exit | status';
  }

  dispose(): void {
    const ctx = this.ctx;
    this.sys.sound.stopSaw();
    for (const r of [this.rootL, this.rootR, this.wireMesh]) r?.removeFromParent();
    this.mastGeo?.dispose();
    this.carGeo?.dispose();
    this.wireMesh?.geometry.dispose();
    this.wireMat?.dispose();
    if (this.bodyL) ctx.physics.removeBody(this.bodyL);
    if (this.bodyR) ctx.physics.removeBody(this.bodyR);
    this.bodyL = this.bodyR = null;
    this.rootL = this.rootR = null;
    this.wireMesh = null;
  }
}

let _t0 = 0, _t1 = 0;

/** 2D segment (a → b) vs a yawed box (centre, half extents): the inside interval in _t0.._t1, or false. */
function segBox(ax: number, az: number, bx: number, bz: number, cx: number, cz: number, hx: number, hz: number, yaw: number): boolean {
  const c = Math.cos(yaw), s = Math.sin(yaw);
  // into the box frame (inverse yaw: x = dx c − dz s, z = dx s + dz c)
  const pax = (ax - cx) * c - (az - cz) * s, paz = (ax - cx) * s + (az - cz) * c;
  const pbx = (bx - cx) * c - (bz - cz) * s, pbz = (bx - cx) * s + (bz - cz) * c;
  let t0 = 0, t1 = 1;
  const dx = pbx - pax, dz = pbz - paz;
  for (let k = 0; k < 2; k++) {
    const p = k === 0 ? pax : paz, d = k === 0 ? dx : dz, h = k === 0 ? hx : hz;
    if (Math.abs(d) < 1e-9) {
      if (p < -h || p > h) return false;
      continue;
    }
    let ta = (-h - p) / d, tb = (h - p) / d;
    if (ta > tb) {
      const t = ta;
      ta = tb;
      tb = t;
    }
    t0 = Math.max(t0, ta);
    t1 = Math.min(t1, tb);
    if (t0 > t1) return false;
  }
  _t0 = t0;
  _t1 = t1;
  return true;
}

/** A box with a constant vertex colour (vc materials). */
function colored(g: THREE.BufferGeometry, hex: number): THREE.BufferGeometry {
  const geo = g.index ? g.toNonIndexed() : g;
  if (geo !== g) g.dispose();
  geo.deleteAttribute('uv');
  const n = geo.getAttribute('position').count;
  const c = new THREE.Color(hex);
  const a = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    a[i * 3] = c.r;
    a[i * 3 + 1] = c.g;
    a[i * 3 + 2] = c.b;
  }
  geo.setAttribute('color', new THREE.BufferAttribute(a, 3));
  return geo;
}

/** The mast: crawler tracks + deck + an orange 40 m lattice (4 posts, rings and diagonals) + the head pulley. */
function mastGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const box = (w: number, h: number, d: number, x: number, y: number, z: number, hex: number, rx = 0, rz = 0) => {
    const g = new THREE.BoxGeometry(w, h, d);
    if (rx || rz) g.rotateX(rx).rotateZ(rz);
    g.translate(x, y, z);
    parts.push(colored(g, hex));
  };
  const H = SEVER.sawMast;
  // crawler
  box(1.5, 1.7, 8.4, 2.2, 0.85, 0, 0x2b2b31);
  box(1.5, 1.7, 8.4, -2.2, 0.85, 0, 0x2b2b31);
  for (let k = -3; k <= 3; k++) {
    box(1.6, 0.25, 0.5, 2.2, 1.75, k * 1.2, 0x44444c);
    box(1.6, 0.25, 0.5, -2.2, 1.75, k * 1.2, 0x44444c);
  }
  box(5.6, 1.1, 6.2, 0, 2.2, 0, 0xff8a2a);
  box(2.2, 1.8, 2.2, 0, 3.6, -2.2, 0x30343c); // engine housing
  box(1.6, 1.4, 1.4, 1.6, 3.4, 2.0, 0xfff4e0); // cab
  // lattice
  const s = 1.15, top = H + 1.8, base = 2.7;
  for (const [x, z] of [[s, s], [-s, s], [s, -s], [-s, -s]]) box(0.32, top - base, 0.32, x, (top + base) / 2, z, 0xff7a1f);
  const seg = 4;
  for (let y = base + seg; y < top; y += seg) {
    box(2 * s + 0.3, 0.18, 0.18, 0, y, s, 0xff9a3c);
    box(2 * s + 0.3, 0.18, 0.18, 0, y, -s, 0xff9a3c);
    box(0.18, 0.18, 2 * s + 0.3, s, y, 0, 0xff9a3c);
    box(0.18, 0.18, 2 * s + 0.3, -s, y, 0, 0xff9a3c);
    const dl = Math.sqrt(seg * seg + 4 * s * s);
    const ang = Math.atan2(2 * s, seg);
    box(0.14, dl, 0.14, 0, y - seg / 2, s, 0xffa850, 0, ang);
    box(0.14, dl, 0.14, 0, y - seg / 2, -s, 0xffa850, 0, -ang);
    box(0.14, dl, 0.14, s, y - seg / 2, 0, 0xffa850, -ang, 0);
    box(0.14, dl, 0.14, -s, y - seg / 2, 0, 0xffa850, ang, 0);
  }
  box(3.2, 1.2, 3.2, 0, top + 0.6, 0, 0x30343c); // head
  box(0.6, 0.6, 0.6, 0, top + 1.6, 0, 0xff3b2a); // beacon
  const g = mergeGeometries(parts, false) ?? new THREE.BoxGeometry(1, 1, 1);
  for (const p of parts) p.dispose();
  return g;
}

/** Registrations of the machine (playable, spawnable); the system is created by index.ts. */
let sawRef: WireSaw | null = null;
export function registerSaw(ctx: GameContext, sys: SeverSystem): WireSaw {
  sawRef = new WireSaw(ctx, sys);
  return sawRef;
}

registerPlayable({
  id: 'sever.saw', name: 'Wire Saw (twin-mast diamond wire)', icon: '〰️', group: 'Machines', mode: 'saw', feature: 'sever',
  get: () => {
    if (!sawRef) throw new Error('sever not created');
    return sawRef.playable();
  },
});

registerSpawnable({
  id: 'sever.saw', name: 'Wire Saw', icon: '〰️', group: 'Machines', feature: 'sever', footprint: 40, cost: { bodies: 2, draws: 5 },
  spawn: (at, ctx) => {
    const s = sawRef;
    if (!s) return null;
    const o = ctx.origin.offset;
    s.place(at.position.x + o.x, at.position.z + o.z, at.yaw);
    return {
      get alive() {
        return s.exists;
      },
      get position() {
        return s.exists ? s.playable().focus : null;
      },
      despawn: () => undefined, // one machine: Become ▸ Machines ▸ Wire Saw drives it
    };
  },
});
