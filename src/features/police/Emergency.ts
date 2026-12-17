import * as THREE from 'three';
import { leakWatch } from '../../core/leakWatch';
import { lookAppearance } from '../../npc/appearance';
import { Rng } from '../../core/rng';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import type { CharacterHandle } from '../characters/types';
import { PART } from '../fleet/types';
import { POLICE } from './config';
import { groundNear, streamingQuiet } from './ground';
import type { PlayerInfo, Unit, UnitKind, Units } from './Units';

/**
 * R06 · emergency services. A big crash (huge blast, a plane crash, a pileup of 6+) near a road: a fire truck, an
 * ambulance and a cruiser race in from 220–420 m along the roads with sirens, park in a 25–40 m ring around the site
 * with their lights flashing, crews (C01 characters) step out: firefighters walk up and hose the fire down (and the
 * truck's roof monitor sprays too), medics wait at the edge, the officer watches. 8 s of water on one spot puts out
 * the fx fires / fuel fires / wreck fires / wildfire there (`fx.extinguish`, fleet wrecks, D05), then the next spot.
 * After 60 s they pack up and drive off. They are fair targets: a destroyed fire truck sheds its ladder as a long
 * physical piece and the crews run. Water jets: ONE InstancedMesh of droplets for every hose (LOCAL, shifted).
 */

interface Crew {
  h: CharacterHandle;
  role: 'fire' | 'medic' | 'cop';
  unit: Unit;
  /** ABSOLUTE position + walk target. */
  x: number;
  z: number;
  y: number;
  tx: number;
  tz: number;
  yaw: number;
  state: 'walk' | 'work' | 'back' | 'flee' | 'gone';
  spray: boolean;
  t: number;
}

interface Scene {
  id: number;
  ax: number;
  ay: number;
  az: number;
  t: number;
  units: Unit[];
  crewed: Set<Unit>;
  crews: Crew[];
  aim: number;
  sprayT: number;
  aimX: number;
  aimZ: number;
  splashT: number;
  arrived: number;
  leaving: boolean;
  put: number;
}

const DROPS = 360;
const AIMS: readonly [number, number][] = [[0, 0], [6, 0], [-6, 0], [0, 6], [0, -6], [5, 5], [-5, -5]];
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _hide = new THREE.Matrix4().makeScale(0, 0, 0);

export class Emergency {
  readonly scenes: Scene[] = [];
  private nextId = 1;
  private cool = 0;
  private drops: THREE.InstancedMesh | null = null;
  /** droplet state: LOCAL position, velocity, age, life (age ≥ life = free) */
  private dp = new Float32Array(DROPS * 3);
  private dv = new Float32Array(DROPS * 3);
  private da = new Float32Array(DROPS);
  private dl = new Float32Array(DROPS);
  private dHead = 0;
  private dLive = 0;
  private offs: (() => void)[] = [];
  firesOut = 0;
  dispatched = 0;

  constructor(
    private ctx: GameContext,
    private P: PlayerInfo,
    private squad: Units,
  ) {}

  init(): void {
    const ctx = this.ctx;
    const geo = new THREE.IcosahedronGeometry(0.16, 0);
    const mat = new THREE.MeshBasicMaterial({ color: 0xd8f3ff, transparent: true, opacity: 0.7, depthWrite: false });
    const m = new THREE.InstancedMesh(geo, mat, DROPS);
    m.name = 'police-water';
    m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    for (let i = 0; i < DROPS; i++) m.setMatrixAt(i, _hide);
    m.frustumCulled = false;
    m.visible = false;
    m.userData.noOriginShift = true;
    m.userData.owner = 'police';
    ctx.engine.scene.add(m);
    this.drops = m;
    warmMaterials(ctx, [{ material: mat, instanced: true }]);
    this.offs.push(
      ctx.events.on('originShift', (e) => {
        for (let i = 0; i < DROPS; i++) {
          this.dp[i * 3] -= e.delta.x;
          this.dp[i * 3 + 2] -= e.delta.z;
        }
      }),
    );
  }

  get active(): number {
    return this.scenes.length;
  }

  /** Big crash at a LOCAL point: responders if it's near you and near a road (cooldown, ≤ maxScenes). */
  auto(p: THREE.Vector3): void {
    const E = POLICE.emergency;
    if (this.cool > 0 || this.scenes.length >= E.maxScenes || streamingQuiet(this.ctx)) return;
    if (p.distanceTo(this.P.pos) > E.radius) return;
    const net = this.squad.net;
    if (!net) return;
    const off = this.ctx.origin.offset;
    let near = false;
    net.project(p.x + off.x, p.z + off.z, E.roadR, () => (near = true));
    if (!near || this.ctx.world.isDeepWater(p.x, p.z)) return;
    for (const s of this.scenes) {
      const dx = s.ax - off.x - p.x, dz = s.az - off.z - p.z;
      if (dx * dx + dz * dz < 150 * 150) return;
    }
    this.dispatch(p, 'all');
  }

  /** Send responders to a LOCAL point. */
  dispatch(p: THREE.Vector3, what: 'all' | 'fire' | 'ambulance'): string {
    const ctx = this.ctx;
    const E = POLICE.emergency;
    if (!ctx.fleet) return 'error: no fleet';
    const off = ctx.origin.offset;
    const sx = p.x + off.x, sz = p.z + off.z;
    const sc: Scene = {
      id: this.nextId++, ax: sx, ay: p.y, az: sz, t: 0, units: [], crewed: new Set(), crews: [], aim: 0, sprayT: 0, aimX: sx, aimZ: sz,
      splashT: 0, arrived: -1, leaving: false, put: 0,
    };
    const kinds: UnitKind[] = what === 'fire' ? ['fire'] : what === 'ambulance' ? ['ambulance'] : ['fire', 'ambulance', 'cruiser'];
    const dp = p.distanceTo(this.P.pos);
    let k = 0;
    for (const kind of kinds) {
      const spot = this.squad.findSpot(sx, sz, E.spawnMin, E.spawnMax, sx, sz, false, Math.max(440, dp + 460));
      if (!spot) continue;
      const u = this.squad.spawn(kind, 'respond', spot, 16);
      if (!u) continue;
      u.gx = sx;
      u.gz = sz;
      u.scene = sc.id;
      // park slot on the side they come from, spread around the ring
      const a = Math.atan2(spot.x - sx, spot.z - sz) + (k - (kinds.length - 1) / 2) * 0.55;
      const R = E.parkMin + Math.random() * (E.parkMax - E.parkMin);
      u.px = sx + Math.sin(a) * R;
      u.pz = sz + Math.cos(a) * R;
      u.pyaw = a + Math.PI / 2;
      sc.units.push(u);
      k++;
    }
    if (!sc.units.length) return 'error: no road to come from';
    this.scenes.push(leakWatch.track(sc, 'police.scene'));
    this.cool = E.cooldown;
    this.dispatched++;
    ctx.events.emit('police.emergencyDispatched', { position: p.clone() });
    ctx.events.emit('toast', { text: what === 'ambulance' ? '🚑 Ambulance on the way' : '🚒 Fire & rescue on the way' });
    return `emergency: ${sc.units.map((u) => u.kind).join(' + ')} dispatched to ${Math.round(dp)} m from you`;
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  update(dt: number): void {
    if (this.cool > 0) this.cool -= dt;
    const E = POLICE.emergency;
    for (let i = this.scenes.length - 1; i >= 0; i--) {
      const sc = this.scenes[i];
      sc.t += dt;
      let alive = 0;
      for (const u of sc.units) {
        if (u.removed || u.v.dead) {
          if (u.v.dead && !sc.crewed.has(u)) sc.crewed.add(u); // never crews out
          continue;
        }
        alive++;
        if (u.role === 'parked') {
          u.parkedT += dt;
          if (!sc.crewed.has(u)) {
            sc.crewed.add(u);
            this.crewOut(sc, u);
            if (sc.arrived < 0) sc.arrived = sc.t;
          }
        }
      }
      // 90 s without arriving (stuck somewhere), 60 s on site, or nobody left: pack up
      if (!sc.leaving && ((sc.arrived >= 0 && sc.t - sc.arrived > E.stay) || (sc.arrived < 0 && sc.t > 90) || alive === 0)) this.packUp(sc);
      this.crews(sc, dt);
      if (sc.leaving && sc.crews.length === 0) {
        for (const u of sc.units) {
          if (u.removed || u.v.dead || u.role === 'leave') continue;
          this.leave(u, sc);
        }
        this.scenes.splice(i, 1);
        leakWatch.released(sc);
      }
    }
    this.water(dt);
  }

  /** A dead fire truck: the ladder comes off as a long physical piece; the crews run. */
  onDeath(u: Unit): void {
    const ctx = this.ctx;
    const sc = this.scenes.find((s) => s.id === u.scene);
    if (u.kind === 'fire' && ctx.damage) {
      const v = u.v;
      v.hidePart(PART.extras);
      _q.copy(v.quaternion);
      _v.set(0, 3.3, -0.6).applyQuaternion(_q).add(v.position);
      _w.set((Math.random() - 0.5) * 8, 7 + Math.random() * 4, (Math.random() - 0.5) * 8);
      ctx.damage.debris.spawn({
        position: _v.clone(), quaternion: _q.clone(), half: new THREE.Vector3(0.42, 0.16, 3.4), shape: 'box', look: 'metal', color: 0xd7d0c4,
        velocity: _w.clone(), angular: new THREE.Vector3((Math.random() - 0.5) * 3, (Math.random() - 0.5) * 2, (Math.random() - 0.5) * 3),
        mass: 260, life: 45, collide: 'full', settle: 'rubble',
      });
      ctx.events.emit('toast', { text: '🚒 The fire truck is down!' });
    }
    if (sc) for (const c of sc.crews) if (c.state !== 'gone') this.flee(c, u.v.position);
  }

  // ─────────────────────────────── crews ───────────────────────────────
  private crewOut(sc: Scene, u: Unit): void {
    const ctx = this.ctx;
    const chars = ctx.characters;
    if (!chars) return;
    const n = u.kind === 'fire' ? 3 : u.kind === 'ambulance' ? 2 : 1;
    const role: Crew['role'] = u.kind === 'fire' ? 'fire' : u.kind === 'ambulance' ? 'medic' : 'cop';
    const off = ctx.origin.offset;
    const v = u.v;
    const vx = v.position.x + off.x, vz = v.position.z + off.z;
    let dx = sc.ax - vx, dz = sc.az - vz;
    const d = Math.sqrt(dx * dx + dz * dz) || 1;
    dx /= d;
    dz /= d;
    for (let i = 0; i < n; i++) {
      const rng = Rng.from(sc.id * 31 + i, u.v.id, 606);
      const app = lookAppearance('crew', rng);
      if (role === 'fire') {
        app.top = 0x3b342c;
        app.bottom = 0x3b342c;
        app.inner = 0xffd34d;
        app.acc = 0xffd34d;
      } else if (role === 'medic') {
        app.top = 0xf4f2ee;
        app.bottom = 0x2a6f5a;
        app.acc = 0xd23b3b;
      }
      let h: CharacterHandle;
      try {
        h = chars.create({ look: app, seed: sc.id * 1000 + i, clip: 'walk' });
      } catch {
        return;
      }
      const side = (i - (n - 1) / 2) * 1.6;
      const sx = vx - dz * (1.6 + i * 0.3) + dx * side * 0.3;
      const sz = vz + dx * (1.6 + i * 0.3) + dz * side * 0.3;
      // where they go: firefighters 11–14 m from the fire, medics 16 m, the officer stays by the car
      const want = role === 'fire' ? 11 + i * 1.5 : role === 'medic' ? 16 : d;
      const lat = role === 'fire' ? side * 2.2 : side * 3;
      const tx = role === 'cop' ? sx + dx * 2 : sc.ax - dx * want - dz * lat;
      const tz = role === 'cop' ? sz + dz * 2 : sc.az - dz * want + dx * lat;
      const c: Crew = { h, role, unit: u, x: sx, z: sz, y: this.ground(sx, sz, v.position.y), tx, tz, yaw: Math.atan2(dx, dz), state: 'walk', spray: false, t: 0 };
      h.setPose(sx - off.x, c.y, sz - off.z, c.yaw);
      sc.crews.push(c);
    }
  }

  /** Ground at an ABSOLUTE point; `fallback` when that is a cold cell (far from you / an arrival streaming). */
  private ground(ax: number, az: number, fallback: number): number {
    const off = this.ctx.origin.offset;
    return groundNear(this.ctx, this.P, ax - off.x, az - off.z, fallback);
  }

  /** ASK-T1-mxr31enq · you teleported far: scenes beyond `r` m are gone (crews away, units despawned). */
  dropFar(r: number): number {
    const off = this.ctx.origin.offset;
    const px = this.P.pos.x + off.x, pz = this.P.pos.z + off.z;
    let n = 0;
    for (let i = this.scenes.length - 1; i >= 0; i--) {
      const sc = this.scenes[i];
      const dx = sc.ax - px, dz = sc.az - pz;
      if (dx * dx + dz * dz < r * r) continue;
      for (const c of sc.crews) if (c.h.alive) c.h.dispose();
      sc.crews.length = 0;
      for (const u of sc.units) this.squad.release(u, true);
      this.scenes.splice(i, 1);
      leakWatch.released(sc);
      n++;
    }
    return n;
  }

  private crews(sc: Scene, dt: number): void {
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    const E = POLICE.emergency;
    let spraying = 0;
    for (let i = sc.crews.length - 1; i >= 0; i--) {
      const c = sc.crews[i];
      c.t += dt;
      if (!c.h.alive) {
        sc.crews.splice(i, 1);
        continue;
      }
      if (c.state === 'walk' || c.state === 'back' || c.state === 'flee') {
        const dx = c.tx - c.x, dz = c.tz - c.z;
        const d = Math.sqrt(dx * dx + dz * dz);
        const sp = c.state === 'flee' ? 5.5 : c.state === 'back' ? 2.2 : 1.8;
        if (d < 0.6 || (c.state === 'flee' && c.t > 6)) {
          if (c.state === 'walk') {
            c.state = 'work';
            c.h.play(c.role === 'cop' ? 'armsCrossed' : c.role === 'medic' ? (Math.random() < 0.5 ? 'phone' : 'lookAround') : 'idle', 0.3);
          } else {
            c.h.dispose();
            c.state = 'gone';
            sc.crews.splice(i, 1);
            continue;
          }
        } else {
          const st = Math.min(d, sp * dt);
          c.x += (dx / d) * st;
          c.z += (dz / d) * st;
          c.yaw = Math.atan2(dx, dz);
          if ((c.t * 10) % 3 < 1) c.y = this.ground(c.x, c.z, c.y);
        }
      }
      if (c.state === 'work') {
        // face the site; firefighters hose it
        c.yaw = Math.atan2(sc.aimX - c.x, sc.aimZ - c.z);
        c.spray = c.role === 'fire' && !sc.leaving && sc.aim < AIMS.length;
        if (c.spray) {
          spraying++;
          this.emitJet(c.x - off.x + Math.sin(c.yaw) * 0.55, c.y + 1.15, c.z - off.z + Math.cos(c.yaw) * 0.55, sc, dt, 1);
        }
      }
      c.h.setPose(c.x - off.x, c.y, c.z - off.z, c.yaw);
    }
    // the fire truck's roof monitor joins in (it reaches 46 m)
    for (const u of sc.units) {
      if (u.kind !== 'fire' || u.role !== 'parked' || u.removed || u.v.dead || sc.leaving || sc.aim >= AIMS.length) continue;
      const v = u.v;
      const dx = sc.aimX - off.x - v.position.x, dz = sc.aimZ - off.z - v.position.z;
      if (dx * dx + dz * dz > E.sprayRange * E.sprayRange || u.parkedT < 3) continue;
      spraying++;
      _v.set(0, 3.4, 1.2).applyQuaternion(v.quaternion).add(v.position);
      this.emitJet(_v.x, _v.y, _v.z, sc, dt, 1.6);
    }
    if (spraying > 0) {
      sc.sprayT += dt;
      sc.splashT -= dt;
      if (sc.splashT <= 0) {
        sc.splashT = 0.35;
        _v.set(sc.aimX - off.x + (Math.random() - 0.5) * 3, sc.ay, sc.aimZ - off.z + (Math.random() - 0.5) * 3);
        _v.y = this.ground(sc.aimX, sc.aimZ, sc.ay) + 0.2;
        _w.set(0, 3, 0);
        ctx.fx.splash?.({ position: _v, velocity: _w, size: 1.4 });
      }
      if (sc.sprayT >= E.spray) {
        sc.sprayT = 0;
        _v.set(sc.aimX - off.x, sc.ay, sc.aimZ - off.z);
        _v.y = this.ground(sc.aimX, sc.aimZ, sc.ay);
        const r = E.sprayRadius;
        let n = ctx.fx.extinguish?.(_v, r) ?? 0;
        n += ctx.fleet && 'extinguishNear' in ctx.fleet ? (ctx.fleet as unknown as { extinguishNear(p: THREE.Vector3, r: number): number }).extinguishNear(_v, r) : 0;
        ctx.fire?.extinguish(_v, r + 4);
        this.firesOut += n;
        sc.put += n;
        if (n > 0) ctx.events.emit('toast', { text: `🧯 ${n} fire${n > 1 ? 's' : ''} out` });
        sc.aim++;
        if (sc.aim < AIMS.length) {
          sc.aimX = sc.ax + AIMS[sc.aim][0];
          sc.aimZ = sc.az + AIMS[sc.aim][1];
        }
      }
    }
  }

  private flee(c: Crew, from: THREE.Vector3): void {
    const off = this.ctx.origin.offset;
    let dx = c.x - (from.x + off.x), dz = c.z - (from.z + off.z);
    const d = Math.sqrt(dx * dx + dz * dz) || 1;
    dx /= d;
    dz /= d;
    c.state = 'flee';
    c.t = 0;
    c.spray = false;
    c.tx = c.x + dx * 30;
    c.tz = c.z + dz * 30;
    c.h.play('flee', 0.15);
  }

  private packUp(sc: Scene): void {
    sc.leaving = true;
    const off = this.ctx.origin.offset;
    for (const c of sc.crews) {
      if (c.state === 'flee') continue;
      const v = c.unit.v;
      if (c.unit.removed || v.dead) {
        this.flee(c, v.position);
        continue;
      }
      c.state = 'back';
      c.t = 0;
      c.tx = v.position.x + off.x;
      c.tz = v.position.z + off.z;
      c.h.play('walk', 0.3);
    }
  }

  private leave(u: Unit, sc: Scene): void {
    const off = this.ctx.origin.offset;
    const v = u.v;
    const ux = v.position.x + off.x, uz = v.position.z + off.z;
    let dx = ux - sc.ax, dz = uz - sc.az;
    const l = Math.sqrt(dx * dx + dz * dz) || 1;
    dx /= l;
    dz /= l;
    u.role = 'leave';
    u.leaveT = 0;
    u.sirenOn = false;
    u.gx = ux + dx * 900;
    u.gz = uz + dz * 900;
    u.nav.reset();
    v.setAi('cruise', 10);
  }

  // ─────────────────────────────── water ───────────────────────────────
  /** Droplets from a nozzle (LOCAL) on a ballistic arc to the scene's aim point. */
  private emitJet(x: number, y: number, z: number, sc: Scene, dt: number, k: number): void {
    const off = this.ctx.origin.offset;
    const n = Math.min(6, Math.floor(70 * k * dt + Math.random()));
    if (n <= 0) return;
    const ax = sc.aimX - off.x, az = sc.aimZ - off.z;
    const ay = this.ground(sc.aimX, sc.aimZ, sc.ay) + 0.6;
    const dx = ax - x, dz = az - z;
    const d = Math.sqrt(dx * dx + dz * dz) || 1;
    const h = 15 + d * 0.25; // horizontal speed
    const t = d / h;
    const g = 9.81;
    const vy = (ay - y + 0.5 * g * t * t) / t;
    for (let i = 0; i < n; i++) {
      const j = this.dHead;
      this.dHead = (this.dHead + 1) % DROPS;
      const o = j * 3;
      const sp = 1 + (Math.random() - 0.5) * 0.08;
      this.dp[o] = x;
      this.dp[o + 1] = y;
      this.dp[o + 2] = z;
      this.dv[o] = (dx / d) * h * sp + (Math.random() - 0.5) * 0.9;
      this.dv[o + 1] = vy * sp + (Math.random() - 0.5) * 0.9;
      this.dv[o + 2] = (dz / d) * h * sp + (Math.random() - 0.5) * 0.9;
      this.da[j] = -Math.random() * dt;
      this.dl[j] = t * 1.05 + 0.15;
    }
    this.dLive = 1.5;
  }

  private water(dt: number): void {
    const m = this.drops;
    if (!m) return;
    if (this.dLive <= 0) {
      if (m.visible) m.visible = false;
      return;
    }
    this.dLive -= dt;
    m.visible = true;
    for (let i = 0; i < DROPS; i++) {
      const life = this.dl[i];
      if (life <= 0) continue;
      const a = (this.da[i] += dt);
      const o = i * 3;
      if (a >= life) {
        this.dl[i] = 0;
        m.setMatrixAt(i, _hide);
        continue;
      }
      if (a < 0) continue;
      this.dv[o + 1] -= 9.81 * dt;
      this.dp[o] += this.dv[o] * dt;
      this.dp[o + 1] += this.dv[o + 1] * dt;
      this.dp[o + 2] += this.dv[o + 2] * dt;
      const sc = 0.6 + (a / life) * 2.2;
      _s.set(sc, sc, sc);
      _v.set(this.dp[o], this.dp[o + 1], this.dp[o + 2]);
      _m.compose(_v, _q.identity(), _s);
      m.setMatrixAt(i, _m);
    }
    m.instanceMatrix.needsUpdate = true;
  }

  clear(): void {
    for (const sc of this.scenes) {
      for (const c of sc.crews) if (c.h.alive) c.h.dispose();
      sc.crews.length = 0;
      leakWatch.released(sc);
    }
    this.scenes.length = 0;
  }

  dispose(): void {
    for (const o of this.offs) o();
    this.offs.length = 0;
    this.clear();
    const m = this.drops;
    if (m) {
      m.removeFromParent();
      m.geometry.dispose();
      (m.material as THREE.Material).dispose();
      m.dispose();
    }
    this.drops = null;
  }
}
