import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../../core/Physics';
import { warmMaterials } from '../../../core/warm';
import type { GameContext } from '../../../game/contracts';
import { GeoBuilder } from '../../../plane/models/builder';
import { SHIP_SPECS, SHIPS_CFG } from '../config';
import type { ShipRec } from '../Ships';
import type { Whirlpool } from './Whirlpool';

const MAX = 48;
const MAXDYN = 6;
const _p = new THREE.Vector3();
const _w = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _c = new THREE.Color(1, 1, 1);
const _t = { x: 0, y: 0, z: 0 };
const _r = { x: 0, y: 0, z: 0, w: 1 };
const _v = { x: 0, y: 0, z: 0 };
const _imp = { x: 0, y: 0, z: 0 };
const _wv = { x: 0, z: 0 };

/** stowed → swinging out → lowering → motoring away → adrift; tumbling = a dynamic body after a hit */
const enum Ph {
  Off = 0,
  Stowed = 1,
  Swing = 2,
  Lower = 3,
  Away = 4,
  Adrift = 5,
  Tumble = 6,
}

interface Boat {
  ph: Ph;
  rec: ShipRec | null;
  /** template boat index, its side (+1 port), length, radius */
  i: number;
  side: number;
  l: number;
  r: number;
  /** seconds in the phase, until launch (stowed) */
  t: number;
  wait: number;
  /** LOCAL world pose once on the water (Away / Adrift / Tumble) */
  x: number;
  y: number;
  z: number;
  q: THREE.Quaternion;
  yaw: number;
  /** lowering: world y of the keel now */
  ly: number;
  /** heading away from the ship (unit x / z) */
  dx: number;
  dz: number;
  flare: number;
  body: number;
  bob: number;
  keelUp: boolean;
}

/**
 * SH03 · lifeboats (liner 20, ferry 12): ABANDON SHIP or 30 % flooding → the davit boats (the ship's `boats` part,
 * hidden then) become instanced boats that swing out in sequence (one every 1.5 s), lower at 2 m/s down her side,
 * motor radially away at 3 m/s with a red flare held up, then drift (whirlpools drag them; the eye swallows them).
 * ONE draw for every boat (the ships' instanced cargo material: no new shader) + one tiny draw for the lit flares. A
 * boat a blast reaches (any D01 apply: `damage.hit`) becomes a small dynamic body (≤ 6) and flips; it floats keel up.
 */
export class Lifeboats {
  private mesh: THREE.InstancedMesh | null = null;
  private flares: THREE.InstancedMesh | null = null;
  private flareMat: THREE.MeshBasicMaterial | null = null;
  private readonly b: Boat[] = [];
  private nDyn = 0;
  private time = 0;
  /** boats launched since the start (agent state) */
  launched = 0;
  swallowed = 0;

  constructor(private ctx: GameContext, private whirl: Whirlpool) {
    for (let i = 0; i < MAX; i++) {
      this.b.push({ ph: Ph.Off, rec: null, i: 0, side: 1, l: 9, r: 1.4, t: 0, wait: 0, x: 0, y: 0, z: 0, q: new THREE.Quaternion(), yaw: 0, ly: 0, dx: 1, dz: 0, flare: 0, body: -1, bob: 0, keelUp: false });
    }
  }

  init(cargoMat: THREE.Material): void {
    const ctx = this.ctx;
    // unit boat: length 1 along Z, radius 1 (instance scale = length, radius, radius)
    const g = new GeoBuilder();
    g.mat = { r: 0.5, m: 0.05 };
    g.color = [0.94, 0.42, 0.1];
    const prof: [number, number][] = [[0.02, -0.5], [0.7, -0.42], [1, -0.2], [1, 0.2], [0.7, 0.42], [0.02, 0.5]];
    g.push(new THREE.Matrix4().makeScale(1, 0.75, 1));
    g.lathe(prof, 8);
    g.pop();
    g.color = [0.95, 0.95, 0.92];
    g.box(0, 0.55, 0, 0.82, 0.35, 0.36);
    const geo = g.build();
    geo.deleteAttribute('uv');
    const mesh = new THREE.InstancedMesh(geo, cargoMat, MAX);
    mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(MAX * 3).fill(1), 3);
    mesh.count = 0;
    mesh.frustumCulled = false;
    mesh.castShadow = false;
    mesh.receiveShadow = true;
    mesh.name = 'ships:lifeboats';
    mesh.userData.noOriginShift = true;
    mesh.userData.owner = 'ships';
    mesh.visible = false;
    ctx.engine.scene.add(mesh);
    this.mesh = mesh;
    // red hand flares: a tiny unlit octahedron per lit flare
    const fg = new THREE.OctahedronGeometry(0.5, 0);
    const fm = new THREE.MeshBasicMaterial({ color: new THREE.Color(4, 0.5, 0.35), toneMapped: false });
    const fl = new THREE.InstancedMesh(fg, fm, MAX);
    fl.count = 0;
    fl.frustumCulled = false;
    fl.name = 'ships:flares';
    fl.userData.noOriginShift = true;
    fl.userData.owner = 'ships';
    fl.visible = false;
    ctx.engine.scene.add(fl);
    this.flares = fl;
    this.flareMat = fm;
    try {
      warmMaterials(ctx, [{ material: fm, instanced: true, geometry: fg }]);
    } catch {
      /* best effort */
    }
    ctx.events.on('damage.hit', (e) => this.onBlast(e.input.position, e.input.radius, e.input.kind));
  }

  /** How many boats are out (not stowed / off). */
  get out(): number {
    let n = 0;
    for (const b of this.b) if (b.ph >= Ph.Swing) n++;
    return n;
  }

  /** Lower a ship's boats (once): true = it has davit boats. */
  launch(r: ShipRec): boolean {
    const rail = r.rail;
    if (!rail) return false;
    const tpl = rail.tpl;
    if (tpl.boatsPart < 0 || !tpl.boats.length || !rail.partIdx.includes(tpl.boatsPart)) return false;
    rail.visual.setPartHidden(tpl.boatsPart, true);
    const C = SHIPS_CFG;
    // alternate sides, aft to fore
    const order = tpl.boats.map((bt, i) => i).sort((a, c) => tpl.boats[a].p.z - tpl.boats[c].p.z || tpl.boats[a].p.x - tpl.boats[c].p.x);
    let k = 0;
    for (const i of order) {
      const slot = this.b.find((x) => x.ph === Ph.Off);
      if (!slot) break;
      const bt = tpl.boats[i];
      slot.ph = Ph.Stowed;
      slot.rec = r;
      slot.i = i;
      slot.side = bt.p.x >= 0 ? 1 : -1;
      slot.l = bt.l;
      slot.r = bt.r;
      slot.t = 0;
      slot.wait = k * C.boatEvery * 0.5 + Math.random() * 0.4;
      slot.flare = 0;
      slot.body = -1;
      slot.keelUp = false;
      slot.bob = Math.random() * 10;
      k++;
    }
    this.launched += k;
    return true;
  }

  /** The ship of these boats is gone / R: stowed boats vanish with it; boats on the water stay. */
  forget(r: ShipRec): void {
    for (const b of this.b) if (b.rec === r && b.ph <= Ph.Lower) this.free(b);
  }

  clear(): void {
    for (const b of this.b) if (b.ph !== Ph.Off) this.free(b);
    if (this.mesh) {
      this.mesh.count = 0;
      this.mesh.visible = false;
    }
    if (this.flares) {
      this.flares.count = 0;
      this.flares.visible = false;
    }
  }

  shift(dx: number, dz: number): void {
    for (const b of this.b) {
      b.x -= dx;
      b.z -= dz;
    }
  }

  private free(b: Boat): void {
    if (b.body >= 0) this.dropBody(b);
    b.ph = Ph.Off;
    b.rec = null;
  }

  private dropBody(b: Boat): void {
    const w = this.ctx.physics.world;
    const body = w.getRigidBody(b.body);
    if (body) {
      try {
        w.removeRigidBody(body);
      } catch {
        /* removed */
      }
    }
    b.body = -1;
    this.nDyn = Math.max(0, this.nDyn - 1);
  }

  /** A blast reached boats on the water / on the falls: they flip (dynamic bodies, ≤ 6). */
  private onBlast(pos: THREE.Vector3, radius: number, kind: string): void {
    if (kind !== 'explosion' && kind !== 'impact' && kind !== 'crush' && kind !== 'shake') return;
    const R = Math.max(4, radius * 1.2);
    for (const b of this.b) {
      if (b.ph < Ph.Lower || b.ph === Ph.Tumble) continue;
      if (b.ph === Ph.Lower) this.capturePose(b);
      const dx = b.x - pos.x;
      const dy = b.y - pos.y;
      const dz = b.z - pos.z;
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 > R * R) continue;
      const d = Math.sqrt(d2) || 1;
      const k = Math.max(0.3, 1 - d / R);
      this.tumble(b, (dx / d) * 9 * k, 5 + 9 * k, (dz / d) * 9 * k);
    }
  }

  /** world pose of a boat still on its ship (stowed / swinging / lowering) → b.x/y/z/q */
  private capturePose(b: Boat): void {
    const rail = b.rec?.rail;
    if (!rail) return;
    const bt = rail.tpl.boats[b.i];
    if (!bt) return;
    rail.toWorld(_p.set(bt.p.x + b.side * 2.6, bt.p.y, bt.p.z), _w);
    b.x = _w.x;
    b.z = _w.z;
    b.y = b.ph === Ph.Lower ? b.ly : _w.y;
    b.q.copy(rail.curQ);
  }

  private tumble(b: Boat, vx: number, vy: number, vz: number): void {
    const ctx = this.ctx;
    if (this.nDyn >= MAXDYN) {
      // the oldest tumbling boat settles (stays where it floats)
      for (const o of this.b) {
        if (o.ph === Ph.Tumble) {
          this.settle(o);
          break;
        }
      }
    }
    const w = ctx.physics.world;
    const body = w.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(b.x, b.y + b.r, b.z)
        .setRotation({ x: b.q.x, y: b.q.y, z: b.q.z, w: b.q.w })
        .setLinvel(vx, vy, vz)
        .setAngvel({ x: (Math.random() - 0.5) * 2, y: (Math.random() - 0.5) * 2, z: 0 })
        .setLinearDamping(0.05)
        .setAngularDamping(0.3)
        .setCcdEnabled(true),
    );
    // spin about the long axis: she flips
    _q.copy(b.q);
    _p.set(0, 0, 1).applyQuaternion(_q).multiplyScalar((Math.random() < 0.5 ? -1 : 1) * (4 + Math.random() * 3));
    body.setAngvel({ x: _p.x, y: _p.y, z: _p.z }, true);
    const vol = b.l * b.r * b.r * 2;
    const col = RAPIER.ColliderDesc.cuboid(b.r * 0.9, b.r * 0.7, b.l * 0.48).setDensity(2500 / Math.max(1, vol)).setFriction(0.6).setRestitution(0.1).setCollisionGroups(groups(G.DEBRIS));
    const c = w.createCollider(col, body);
    ctx.physics.tag(c, { kind: 'misc', material: 'metal' });
    b.body = body.handle;
    b.ph = Ph.Tumble;
    b.t = 0;
    b.flare = 0;
    this.nDyn++;
  }

  /** A tumbling boat stops being a body: it floats on as it lies (maybe keel up). */
  private settle(b: Boat): void {
    const body = b.body >= 0 ? this.ctx.physics.world.getRigidBody(b.body) : null;
    if (body) {
      const t = body.translation(_t);
      const r = body.rotation(_r);
      b.x = t.x;
      b.z = t.z;
      b.q.set(r.x, r.y, r.z, r.w);
    }
    if (b.body >= 0) this.dropBody(b);
    // keel up or down, its heading
    _p.set(0, 1, 0).applyQuaternion(b.q);
    b.keelUp = _p.y < 0;
    _p.set(0, 0, 1).applyQuaternion(b.q);
    b.yaw = Math.atan2(_p.x, _p.z);
    b.dx = 0;
    b.dz = 0;
    b.ph = Ph.Adrift;
    b.t = 0;
  }

  update(dt: number): void {
    const mesh = this.mesh;
    const fl = this.flares;
    if (!mesh || !fl) return;
    const ctx = this.ctx;
    const C = SHIPS_CFG;
    const env = ctx.env;
    const cam = ctx.engine.camera.position;
    this.time += dt;
    let n = 0;
    let nf = 0;
    for (const b of this.b) {
      if (b.ph === Ph.Off) continue;
      b.t += dt;
      const rec = b.rec;
      const rail = rec && !rec.dead ? rec.rail : null;
      if (b.ph <= Ph.Lower && !rail) {
        // her ship is gone: what was still aboard went down with her
        if (b.ph === Ph.Lower) {
          b.ph = Ph.Away;
          b.t = 0;
        } else {
          this.free(b);
          continue;
        }
      }
      const bt = rail?.tpl.boats[b.i];
      const lvl = rec ? rec.level : 0;
      // she broke: boats still in the davits of the half that left went down with it
      const pc = rail?.piece;
      if (pc && bt && b.ph <= Ph.Lower && (bt.p.z < pc.z0 || bt.p.z > pc.z1)) {
        this.free(b);
        continue;
      }
      if (b.ph === Ph.Stowed && rail && bt) {
        if (b.t >= b.wait) {
          b.ph = Ph.Swing;
          b.t = 0;
        }
        rail.toWorld(bt.p, _w);
        _q.copy(rail.curQ);
      } else if (b.ph === Ph.Swing && rail && bt) {
        // the davits swing out over the side
        const u = Math.min(1, b.t / 1.5);
        const e = u * u * (3 - 2 * u);
        rail.toWorld(_p.set(bt.p.x + b.side * 2.6 * e, bt.p.y + Math.sin(e * Math.PI) * 0.6, bt.p.z), _w);
        _q.copy(rail.curQ);
        if (u >= 1) {
          b.ph = Ph.Lower;
          b.t = 0;
          b.ly = _w.y;
        }
      } else if (b.ph === Ph.Lower && rail && bt) {
        rail.toWorld(_p.set(bt.p.x + b.side * 2.6, bt.p.y, bt.p.z), _w);
        b.ly = Math.min(_w.y, b.ly - C.boatLower * dt);
        _q.copy(rail.curQ);
        // keep her level on the falls (yaw only)
        _e.setFromQuaternion(_q, 'YXZ');
        _q.setFromEuler(_e.set(0, _e.y, 0, 'YXZ'));
        const wv = env.waveHeightAt ? env.waveHeightAt(_w.x, _w.z, lvl) : 0;
        if (b.ly <= lvl + wv + 0.1) {
          b.ph = Ph.Away;
          b.t = 0;
          b.x = _w.x;
          b.z = _w.z;
          b.yaw = _e.y;
          // away from her, radially
          const rp = rail.visual.root.position;
          let dx = _w.x - rp.x;
          let dz = _w.z - rp.z;
          const d = Math.sqrt(dx * dx + dz * dz) || 1;
          dx /= d;
          dz /= d;
          b.dx = dx;
          b.dz = dz;
          b.flare = 30 + Math.random() * 20;
          try {
            ctx.fx.splash?.({ position: _p.set(b.x, lvl, b.z), velocity: _w.set(0, 2, 0), size: 0.8 });
          } catch {
            /* fx gone */
          }
        }
        _w.y = b.ly;
      }
      if (b.ph === Ph.Away || b.ph === Ph.Adrift) {
        // motor away, then drift; a whirlpool drags them round and swallows them at its eye
        const sp = b.ph === Ph.Away ? C.boatSpeed * Math.min(1, b.t / 3) : 0;
        if (b.ph === Ph.Away && b.t > 45) {
          b.ph = Ph.Adrift;
          b.t = 0;
        }
        let vx = b.dx * sp;
        let vz = b.dz * sp;
        const eye = this.whirl.velocityAt(b.x, b.z, _wv);
        vx += _wv.x;
        vz += _wv.z;
        b.x += vx * dt;
        b.z += vz * dt;
        if (eye > 0.85) {
          this.swallowed++;
          try {
            ctx.fx.splash?.({ position: _p.set(b.x, lvl, b.z), velocity: _w.set(0, 3, 0), size: 0.7 });
          } catch {
            /* fx gone */
          }
          this.free(b);
          continue;
        }
        if (vx * vx + vz * vz > 0.04) {
          const want = Math.atan2(vx, vz);
          let dy = want - b.yaw;
          while (dy > Math.PI) dy -= Math.PI * 2;
          while (dy < -Math.PI) dy += Math.PI * 2;
          b.yaw += dy * Math.min(1, dt * 1.5);
        }
        b.bob += dt;
        const wv = env.waveHeightAt ? env.waveHeightAt(b.x, b.z, lvl) : 0;
        _w.set(b.x, lvl + wv + 0.1, b.z);
        // a boat that flipped floats keel up
        _e.set(Math.sin(b.bob * 1.3) * 0.06, b.yaw, Math.sin(b.bob * 0.9 + 1) * 0.08 + (b.keelUp ? Math.PI : 0), 'YXZ');
        _q.setFromEuler(_e);
        if (b.flare > 0) b.flare -= dt;
        // far away / long gone
        if (b.t > 240 || (cam.x - b.x) ** 2 + (cam.z - b.z) ** 2 > 4000 * 4000) {
          this.free(b);
          continue;
        }
      }
      if (b.ph === Ph.Tumble) {
        const body = this.ctx.physics.world.getRigidBody(b.body);
        if (!body) {
          b.body = -1;
          this.nDyn = Math.max(0, this.nDyn - 1);
          b.ph = Ph.Adrift;
          continue;
        }
        const t = body.translation(_t);
        const r = body.rotation(_r);
        b.x = t.x;
        b.y = t.y;
        b.z = t.z;
        b.q.set(r.x, r.y, r.z, r.w);
        // it floats: buoyancy + water drag below the surface
        const wv = env.waveHeightAt ? env.waveHeightAt(t.x, t.z, lvl) : 0;
        const depth = lvl + wv - t.y;
        if (depth > -b.r) {
          const m = body.mass();
          const sub = Math.min(1, (depth + b.r) / (2 * b.r));
          const lv = body.linvel(_v);
          _imp.x = -lv.x * 0.8 * sub * m * dt;
          _imp.y = (9.81 * 1.9 * sub - lv.y * 1.5 * sub) * m * dt;
          _imp.z = -lv.z * 0.8 * sub * m * dt;
          body.applyImpulse(_imp, true);
        }
        _w.set(t.x, t.y, t.z);
        _q.copy(b.q);
        if (b.t > 25 || (b.t > 6 && body.isSleeping())) this.settle(b);
        _s.set(b.r, b.r, b.l);
        _m.compose(_w, _q, _s);
        mesh.setMatrixAt(n, _m);
        mesh.setColorAt(n, _c);
        n++;
        continue;
      }
      _s.set(b.r, b.r, b.l);
      // the instance origin is the boat's middle: lift it so the keel sits on the water / the chocks
      _p.set(0, b.r * 0.55, 0).applyQuaternion(_q);
      _w.add(_p);
      _m.compose(_w, _q, _s);
      mesh.setMatrixAt(n, _m);
      mesh.setColorAt(n, _c);
      n++;
      if (b.flare > 0 && nf < MAX) {
        // a red hand flare held up over the canopy, flickering
        const fk = 0.7 + 0.3 * Math.sin(this.time * 31 + b.bob * 7) * Math.sin(this.time * 13 + b.i);
        _p.set(_w.x, _w.y + b.r * 1.6, _w.z);
        _s.setScalar(0.55 * fk);
        _m.compose(_p, _q.identity(), _s);
        fl.setMatrixAt(nf++, _m);
      }
    }
    mesh.count = n;
    mesh.visible = n > 0;
    if (n) {
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    }
    fl.count = nf;
    fl.visible = nf > 0;
    if (nf) fl.instanceMatrix.needsUpdate = true;
  }

  dispose(): void {
    this.clear();
    if (this.mesh) {
      this.mesh.removeFromParent();
      this.mesh.geometry.dispose();
      this.mesh.dispose();
    }
    if (this.flares) {
      this.flares.removeFromParent();
      this.flares.geometry.dispose();
      this.flares.dispose();
    }
    this.flareMat?.dispose();
    this.mesh = null;
    this.flares = null;
  }
}
