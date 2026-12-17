import * as THREE from 'three';
import type { CameraMode } from '../../game/contracts';
import { InstancedPool } from '../../core/InstancedPool';
import { cubeBuild } from '../../vehicle/CubeBuild';
import type { PlayerVehicle } from '../../vehicle/PlayerVehicle';
import type { FleetVehicle } from '../fleet/FleetVehicle';
import type { FleetVehicleHandle } from '../fleet/types';
import { YARD } from './config';
import { cubeGeo } from './geo';
import { slabMaterial, type Site } from './Site';
import { doorSound, hissSound, slamSound } from './sound';
import type { YardSystem } from './YardSystem';

type Phase = 'idle' | 'stroke' | 'eject' | 'cool';

interface BeltCube {
  slot: number;
  s: number;
  yaw: number;
}

interface CState {
  phase: Phase;
  t: number;
  stroke: number;
  down: boolean;
  /** 'player' | a fleet car | null (dry run). */
  target: 'player' | FleetVehicle | null;
  wait: number;
  fleetWait: number;
  fleetCand: FleetVehicle | null;
  scanT: number;
  platen: number;
  lockP: THREE.Vector3;
  lockQ: THREE.Quaternion;
  cam: CameraMode | null;
  belt: BeltCube[];
  bin: number[];
  paint: THREE.Color;
}

const REST = 2.7;
const BOTTOM = [1.32, 1.02, 1.34];
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _s = new THREE.Vector3(1, 1, 1);
const _uv = { x: 0, y: 0 };
const _rv = { x: 0, y: 0, z: 0 };
const _lp = new THREE.Vector3();
const _dir = new THREE.Vector3();
const _n = new THREE.Vector3(0, 1, 0);
const UP = new THREE.Vector3(0, 1, 0);
const ZERO = { x: 0, y: 0, z: 0 };

/**
 * T6-N01 · The crusher: a 3 × 6 m bed under a hydraulic platen. A car that sits on the bed for 0.8 s below 2 m/s (or
 * F / the CRUSH button at the control box) is locked and pressed in three strokes (down 0.7 s, up 0.4 s): the roof
 * folds, the glass bursts, the nose and tail crumple, then it comes out as a CUBE: the player drives on as the cube
 * car (R brings the real car back), AI cars ride the conveyor into the catch bin as instanced cubes.
 */
export class Crusher {
  cubes: InstancedPool | null = null;
  private readonly st = new Map<Site, CState>();
  private readonly near: FleetVehicleHandle[] = [];

  constructor(private sys: YardSystem) {}

  init(): void {
    const ctx = this.sys.ctx;
    this.cubes = new InstancedPool({ owner: 'scrapyard', name: 'scrapyard.cubes', geometry: cubeGeo(1.2), material: slabMaterial(), capacity: 96, colors: true, castShadow: true, maxDistance: 900, ctx });
    ctx.engine.scene.add(this.cubes.object);
  }

  siteBuilt(s: Site): void {
    this.st.set(s, {
      phase: 'idle', t: 0, stroke: 0, down: true, target: null, wait: 0, fleetWait: 0, fleetCand: null, scanT: 0, platen: REST,
      lockP: new THREE.Vector3(), lockQ: new THREE.Quaternion(), cam: null, belt: [], bin: [], paint: new THREE.Color(),
    });
    this.drawParts(s, REST);
  }

  siteGone(s: Site): void {
    const c = this.st.get(s);
    if (!c) return;
    this.release(s, c);
    for (const b of c.belt) this.cubes?.remove(b.slot);
    for (const b of c.bin) this.cubes?.remove(b);
    this.st.delete(s);
  }

  /** The platen, its two rods and a slab under it (moving slots 0–3), site frame. */
  private drawParts(s: Site, h: number): void {
    const L = s.layout;
    if (!L) return;
    const { u, v } = L.crusher;
    s.part(0, u, h + 0.3, v, 3.0, 0.6, 6.0, 0, 0, 0, 0xe0a020);
    s.part(1, u, h + 0.62, v, 3.1, 0.06, 6.1, 0, 0, 0, 0x202124);
    const top = 6.35;
    const len = Math.max(0.1, top - (h + 0.6));
    for (let k = 0; k < 2; k++) s.part(2 + k, u, h + 0.6 + len / 2, v + (k ? 1.6 : -1.6), 0.26, len, 0.26, 0, 0, 0, 0xd8dde2);
  }

  /** Player car (in car mode) / fleet car on the bed of this site? */
  private onBed(s: Site, x: number, y: number, z: number): boolean {
    const L = s.layout;
    if (!L) return false;
    s.toSite(x, z, _uv);
    return Math.abs(_uv.x - L.crusher.u) < 1.7 && Math.abs(_uv.y - L.crusher.v) < 3.2 && y - s.y < 2.6;
  }

  private nearBox(s: Site, p: THREE.Vector3): boolean {
    const L = s.layout;
    if (!L) return false;
    s.toSite(p.x, p.z, _uv);
    const du = _uv.x - L.crusherBox.u, dv = _uv.y - L.crusherBox.v;
    return du * du + dv * dv < 49 || this.onBed(s, p.x, p.y, p.z);
  }

  /** Car-mode F at the box / on the bed: run it once. */
  interact(p: THREE.Vector3): boolean {
    for (const [s, c] of this.st) {
      if (!this.nearBox(s, p)) continue;
      if (c.phase !== 'idle' && c.phase !== 'cool') return true;
      const vp = this.sys.ctx.vehicle.state.position;
      if (this.sys.ctx.game.mode === 'car' && this.onBed(s, vp.x, vp.y, vp.z)) this.start(s, c, 'player');
      else this.start(s, c, this.fleetOnBed(s) ?? null);
      return true;
    }
    return false;
  }

  /** Any site whose control box is in reach (phone CRUSH button). */
  nearAny(p: THREE.Vector3): Site | null {
    for (const s of this.sys.list) if (this.st.has(s) && this.nearBox(s, p)) return s;
    return null;
  }

  runAt(s: Site): void {
    const c = this.st.get(s);
    if (!c || (c.phase !== 'idle' && c.phase !== 'cool')) return;
    const ctx = this.sys.ctx;
    const vp = ctx.vehicle.state.position;
    if (ctx.game.mode === 'car' && ctx.vehicle.active && this.onBed(s, vp.x, vp.y, vp.z)) this.start(s, c, 'player');
    else this.start(s, c, this.fleetOnBed(s) ?? null);
  }

  private fleetOnBed(s: Site): FleetVehicle | null {
    const ctx = this.sys.ctx;
    const L = s.layout;
    if (!ctx.fleet || !L) return null;
    s.toWorld(L.crusher.u, 0, L.crusher.v, _p);
    ctx.fleet.near(_p, 4.5, this.near);
    let out: FleetVehicle | null = null;
    for (const h of this.near) {
      const f = h as FleetVehicle;
      if (!h.alive || f.held || !h.body) continue;
      if (this.onBed(s, h.position.x, h.position.y, h.position.z)) {
        out = f;
        break;
      }
    }
    this.near.length = 0;
    return out;
  }

  /** `yard crush`: put the player's car on the nearest built bed and press it. */
  crushPlayerNow(): string {
    const ctx = this.sys.ctx;
    if (ctx.game.mode !== 'car' || !ctx.vehicle.active) return 'error: drive a car first (car)';
    const f = ctx.vehicle.state.position;
    let best: Site | null = null, bd = Infinity;
    for (const s of this.st.keys()) {
      const d = s.position.distanceToSquared(f);
      if (d < bd) {
        bd = d;
        best = s;
      }
    }
    if (!best || !best.layout) return 'error: no scrapyard loaded nearby (yard go first, then wait 2)';
    const c = this.st.get(best)!;
    if (c.phase !== 'idle' && c.phase !== 'cool') return 'error: the crusher is busy';
    const L = best.layout;
    best.toWorld(L.crusher.u, 0.05, L.crusher.v, _p);
    ctx.vehicle.reset({ position: { x: _p.x, y: _p.y, z: _p.z }, yaw: best.yaw });
    this.start(best, c, 'player');
    return `crushing your car at ${best.name}`;
  }

  private start(s: Site, c: CState, target: 'player' | FleetVehicle | null): void {
    const ctx = this.sys.ctx;
    c.phase = 'stroke';
    c.t = 0;
    c.stroke = 0;
    c.down = true;
    c.target = target;
    c.wait = 0;
    c.fleetWait = 0;
    const L = s.layout!;
    s.toWorld(L.crusher.u, 1, L.crusher.v, _p);
    if (target === 'player') {
      const b = ctx.vehicle.chassis;
      if (b) {
        const t = b.translation(_rv);
        c.lockP.set(t.x, t.y, t.z);
        const r = b.rotation();
        c.lockQ.set(r.x, r.y, r.z, r.w);
      }
      c.cam = ctx.cameraRig.mode;
      try {
        ctx.cameraRig.setMode('hood');
      } catch {
        /* camera */
      }
      ctx.game.blockInput('scrapyard', true);
      doorSound(ctx);
      ctx.events.emit('toast', { text: '🗜️ CRUSHER — the doors are locked' });
      try {
        ctx.ui.setCinematic?.('scrapyard', true);
      } catch {
        /* ui */
      }
    } else if (target) {
      target.setAi('parked');
      target.editorHold(true);
      c.lockP.copy(target.position);
      c.lockQ.copy(target.quaternion);
      // sit it squarely on the bed (wheels on the plate)
      c.lockP.y = s.y + 0.02;
      c.paint.setHex(target.paintHex());
    }
    hissSound(ctx, _p, true);
  }

  /** Unlock whatever was in the press (abort or done). */
  private release(_s: Site, c: CState): void {
    const ctx = this.sys.ctx;
    if (c.target === 'player') {
      ctx.game.blockInput('scrapyard', false);
      try {
        ctx.ui.setCinematic?.('scrapyard', false);
        ctx.cameraRig.setMode(c.cam && c.cam !== 'hood' ? c.cam : 'chase');
      } catch {
        /* ui / camera */
      }
    } else if (c.target && c.target.alive) {
      c.target.editorHold(false);
    }
    c.target = null;
  }

  update(dt: number): void {
    const ctx = this.sys.ctx;
    const sites = this.sys.list;
    for (let si = 0; si < sites.length; si++) {
      const s = sites[si];
      const c = this.st.get(s);
      if (!c) continue;
      if (!s.layout) continue;
      if (c.phase === 'idle' || c.phase === 'cool') {
        if (c.phase === 'cool' && (c.t += dt) > YARD.crushCooldown) c.phase = 'idle';
        if (s.dist < 120 && ctx.game.state === 'driving') this.watch(s, c, dt);
      } else this.run(s, c, dt);
      if (c.belt.length) this.moveBelt(s, c, dt);
    }
  }

  /** Idle: something parked on the bed long enough starts a press. */
  private watch(s: Site, c: CState, dt: number): void {
    const ctx = this.sys.ctx;
    if (c.phase !== 'idle') return;
    const Y = YARD;
    if (ctx.game.mode === 'car' && ctx.vehicle.active && !ctx.vehicle.state.exploded) {
      const vs = ctx.vehicle.state;
      if (this.onBed(s, vs.position.x, vs.position.y, vs.position.z) && Math.abs(vs.speed) < Y.crushMaxSpeed) {
        c.wait += dt;
        if (c.wait > Y.crushWait) {
          this.start(s, c, 'player');
          return;
        }
      } else c.wait = 0;
    }
    c.scanT -= dt;
    if (c.scanT <= 0) {
      c.scanT = 0.25;
      const f = this.fleetOnBed(s);
      if (f && f === c.fleetCand) {
        const v = f.body?.linvel(_rv);
        if (!v || v.x * v.x + v.z * v.z < Y.crushMaxSpeed * Y.crushMaxSpeed) c.fleetWait += 0.25;
        if (c.fleetWait > Y.crushWait) this.start(s, c, f);
      } else {
        c.fleetCand = f;
        c.fleetWait = 0;
      }
    }
  }

  private run(s: Site, c: CState, dt: number): void {
    const ctx = this.sys.ctx;
    const Y = YARD;
    const L = s.layout!;
    // the target went away (exploded, Become, despawned): finish as a dry run
    if (c.target === 'player' && (ctx.game.mode !== 'car' || !ctx.vehicle.active || ctx.vehicle.state.exploded)) this.release(s, c);
    else if (c.target && c.target !== 'player' && !c.target.alive) c.target = null;
    c.t += dt;
    const bottom = c.target ? BOTTOM[Math.min(2, c.stroke)] : 0.25;
    if (c.phase === 'stroke') {
      if (c.down) {
        const k = Math.min(1, c.t / Y.strokeDown);
        c.platen = REST + (bottom - REST) * (k * k);
        if (k >= 1) {
          c.down = false;
          c.t = 0;
          this.impact(s, c);
        }
      } else {
        const k = Math.min(1, c.t / Y.strokeUp);
        const top = c.stroke >= Y.strokes ? REST : bottom + (REST - bottom) * 0.55;
        c.platen = bottom + (top - bottom) * (1 - (1 - k) * (1 - k));
        if (k >= 1) {
          if (c.stroke >= Y.strokes) {
            c.phase = 'eject';
            c.t = 0;
            this.eject(s, c);
          } else {
            c.down = true;
            c.t = 0;
            s.toWorld(L.crusher.u, 1, L.crusher.v, _p);
            hissSound(ctx, _p, true);
          }
        }
      }
    } else if (c.phase === 'eject') {
      c.platen = Math.min(REST, c.platen + dt * 2);
      if (c.t > 0.6) {
        c.phase = 'cool';
        c.t = 0;
      }
    }
    this.drawParts(s, c.platen);
    // hold the car on the bed
    if (c.target === 'player') {
      const b = ctx.vehicle.chassis;
      if (b) {
        b.setTranslation(c.lockP, true);
        b.setRotation(c.lockQ, true);
        b.setLinvel(ZERO, true);
        b.setAngvel(ZERO, true);
      }
    } else if (c.target) {
      _p.copy(c.lockP);
      _p.y = s.y + Math.max(0, (c.platen - 1.6) * 0.04);
      c.target.editorPose(_p, c.lockQ);
    }
  }

  /** The platen bottoms out: fold the car. */
  private impact(s: Site, c: CState): void {
    const ctx = this.sys.ctx;
    const L = s.layout!;
    const k = c.stroke++;
    s.toWorld(L.crusher.u, 0.9, L.crusher.v, _p);
    slamSound(ctx, _p, c.target ? 1 : 0.5);
    ctx.cameraRig.shake(c.target === 'player' ? 0.55 : 0.4, 0.45);
    ctx.events.emit('vibrate', { pattern: [60, 30, 120] });
    try {
      ctx.fx.dust(_p, 0.9, 0x9c9384);
      _n.set(0, 1, 0);
      ctx.fx.sparks(_p, _n, 0.8);
    } catch {
      /* fx */
    }
    ctx.events.emit('scrapyard.crush', { site: s.id, position: _p, stroke: k + 1, player: c.target === 'player' });
    const t = c.target;
    if (t === 'player') {
      const pv = ctx.vehicle as unknown as PlayerVehicle;
      const d = pv.visual?.dims;
      if (k === 0) pv.crushRoof();
      else if (d) {
        // nose and tail fold in, then the flanks
        const hz = d.halfExtents.z, hx = d.halfExtents.x, cy = d.colliderOffset.y;
        if (k === 1) {
          pv.crumpleAt(_lp.set(0, cy + 0.2, d.colliderOffset.z + hz), _dir.set(0, -0.4, -1).normalize(), 0.5, 1.1);
          pv.crumpleAt(_lp.set(0, cy + 0.2, d.colliderOffset.z - hz), _dir.set(0, -0.4, 1).normalize(), 0.5, 1.1);
          pv.crushRoof();
        } else {
          for (const sx of [-1, 1]) pv.crumpleAt(_lp.set(sx * hx, cy + 0.3, d.colliderOffset.z), _dir.set(-sx, -0.3, 0).normalize(), 0.45, 1.4);
        }
      }
      if (k === 2) ctx.game.slowMo(0.45, 0.9);
      if (k >= YARD.strokes - 1) this.cubePlayer(s, c);
    } else if (t) {
      if (k === 0) t.crush();
      else {
        for (let i = 0; i < 3; i++) t.dent(_lp.set((Math.random() - 0.5) * 1.6, 1.2, (Math.random() - 0.5) * 3), 0.6);
      }
      if (k >= YARD.strokes - 1) this.cubeFleet(s, c, t);
    }
  }

  /** Stroke 3 bottom: the player's car becomes the cube car (spawned under the platen, released on the way up). */
  private cubePlayer(s: Site, c: CState): void {
    const ctx = this.sys.ctx;
    const b = ctx.vehicle.build;
    if (!b) return;
    const L = s.layout!;
    s.toWorld(L.crusher.u, 0.05, L.crusher.v, _p);
    this.release(s, c);
    ctx.vehicle.spawn(cubeBuild(b), { position: { x: _p.x, y: _p.y, z: _p.z }, yaw: s.yaw + Math.PI });
    this.sys.stats.cubed++;
    this.sys.stats.crushed++;
    ctx.events.emit('toast', { text: '🧊 CUBED — still drives, still turbos. R = your car back' });
    try {
      ctx.cameraRig.setMode('chase');
      ctx.cameraRig.snap();
      ctx.fx.dust(_p, 1.4, 0xb0a898);
    } catch {
      /* camera / fx */
    }
  }

  /** Stroke 3 bottom: an AI car → an instanced cube on the bed (the ram pushes it onto the belt). */
  private cubeFleet(s: Site, c: CState, t: FleetVehicle): void {
    const L = s.layout!;
    c.target = null;
    try {
      t.despawn();
    } catch {
      /* gone */
    }
    this.sys.stats.crushed++;
    const yaw = (Math.random() - 0.5) * 0.3;
    this.cubeTo(s, L.crusher.u, 0.6, L.crusher.v, yaw, _m);
    const slot = this.cubes?.add(_m, c.paint) ?? -1;
    if (slot >= 0) c.belt.push({ slot, s: 0, yaw });
  }

  /** Eject: the player's cube car rolls out toward the aisle. */
  private eject(s: Site, _c: CState): void {
    const ctx = this.sys.ctx;
    const L = s.layout!;
    s.toWorld(L.crusher.u, 1, L.crusher.v, _p);
    hissSound(ctx, _p, false);
    const vp = ctx.vehicle;
    if (vp.build?.body === 'cube' && vp.chassis && this.onBed(s, vp.state.position.x, vp.state.position.y, vp.state.position.z)) {
      // out of the bay (toward the aisle = −v), with a hop
      vp.chassis.setLinvel({ x: -s.s * 5, y: 2.5, z: -s.c * 5 }, true);
    }
  }

  private cubeTo(s: Site, u: number, y: number, v: number, yaw: number, out: THREE.Matrix4): THREE.Matrix4 {
    s.toWorld(u, y, v, _p);
    _q.setFromAxisAngle(UP, s.yaw + yaw);
    return out.compose(_p, _q, _s);
  }

  /** Cubes ride the ram → the belt → drop into the catch bin (12 places; the oldest is recycled). */
  private moveBelt(s: Site, c: CState, dt: number): void {
    const L = s.layout!;
    const B = L.belt;
    const cubes = this.cubes;
    if (!cubes) return;
    const lead = B.v0 - L.crusher.v;
    const total = lead + (B.v1 - B.v0);
    for (let i = c.belt.length - 1; i >= 0; i--) {
      const b = c.belt[i];
      // wait for the press to open before the ram pushes
      if (c.phase === 'stroke') continue;
      b.s += dt * YARD.beltSpeed * (b.s < lead ? 1.6 : 1);
      const ahead = i > 0 ? c.belt[i - 1].s - 1.5 : Infinity;
      if (b.s > ahead) b.s = ahead;
      if (b.s >= total) {
        // drop into the bin
        c.belt.splice(i, 1);
        if (c.bin.length >= 12) {
          const old = c.bin.shift()!;
          cubes.remove(old);
        }
        const k = c.bin.length;
        const gx = (k % 2) - 0.5, gz = ((k >> 1) % 2) - 0.5, gy = Math.floor(k / 4);
        this.cubeTo(s, B.u + gx * 1.3, 0.62 + gy * 1.22, B.v1 + 2 + gz * 1.4, b.yaw + (Math.random() - 0.5) * 0.4, _m);
        cubes.set(b.slot, _m);
        c.bin.push(b.slot);
        s.toWorld(B.u, 1, B.v1 + 2, _p);
        slamSound(this.sys.ctx, _p, 0.35);
        continue;
      }
      const y = b.s < lead ? 0.6 + (b.s / lead) * (B.y + 0.62 - 0.6) : B.y + 0.62;
      cubes.set(b.slot, this.cubeTo(s, B.u, y, L.crusher.v + b.s, b.yaw, _m));
    }
  }

  dispose(): void {
    for (const s of [...this.st.keys()]) this.siteGone(s);
    this.cubes?.object.removeFromParent();
    this.cubes?.dispose();
    this.cubes = null;
  }
}
