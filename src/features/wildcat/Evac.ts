import * as THREE from 'three';
import { libMaterial } from '../../core/materials';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { warmMaterials } from '../../core/warm';
import type { AvatarGroupHandle, GameContext } from '../../game/contracts';
import { COL, DECK_HZ, GeoBuilder, levels, lifeboatStations } from './rigGeometry';
import type { Site, WildcatSystem } from './System';

/**
 * T7-N08-b · abandon platform. 12 crew walk the top deck; at the first explosion / blowout they run: most to the six
 * orange capsules hanging on module A (2 per boat), the rest to the rail, and jump. A boat swings out on its davits,
 * drops free 38 m nose-down into the sea (splash, dive, pop up), then motors out (wake spray), steering first for the
 * nearest swimmer (hauled aboard within 7 m). Inside a burning sea its sprinkler curtain steams; a blast next to it
 * capsizes it. A topple launches everything still aboard and throws everyone left on the decks over the side.
 * Boats: ONE InstancedMesh (6) on the shared `vc.flat` material, a child of the rig root (rig frame: the floating
 * origin moves it). Swimmers are the same crew avatars (root-frame positions), no extra draws.
 */

const enum B {
  Stow,
  Swing,
  Fall,
  Sea,
  Capsized,
}

interface Boat {
  ph: B;
  /** stowed centre (rig / body frame) and its side (+1 / −1 on Z) */
  sx: number;
  sy: number;
  sz: number;
  side: number;
  /** root frame pose */
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  yaw: number;
  pitch: number;
  roll: number;
  /** speed through the water (m/s) */
  v: number;
  t: number;
  aboard: number;
  launchAt: number;
  steamT: number;
}

type HP = 'deck' | 'run' | 'jump' | 'swim' | 'gone';

interface Hand {
  ph: HP;
  /** deck position (body frame) */
  x: number;
  z: number;
  tx: number;
  tz: number;
  yaw: number;
  clip: string;
  wait: number;
  boat: number;
  jumper: boolean;
  /** root frame (jump / swim) */
  rx: number;
  ry: number;
  rz: number;
  vx: number;
  vy: number;
  vz: number;
  runT: number;
}

const N_CREW = 12;
const _m = new THREE.Matrix4();
const _l = new THREE.Matrix4();
const _mb = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler(0, 0, 0, 'YZX');
const _p = new THREE.Vector3();
const _w = new THREE.Vector3();
const _vel = new THREE.Vector3();
const _s1 = new THREE.Vector3(1, 1, 1);
const _y = new THREE.Vector3(0, 1, 0);

export class Evac {
  private mesh: THREE.InstancedMesh | null = null;
  private geo: THREE.BufferGeometry | null = null;
  private readonly boats: Boat[] = [];
  private crew: AvatarGroupHandle | null = null;
  private crewTried = false;
  private readonly hands: Hand[] = [];
  private clips: string[] = [];
  /** game seconds since the alarm (−1 = no alarm yet) */
  private panicT = -1;
  private toppleSeen = false;
  private toasts = 0;
  private time = 0;
  launched = 0;
  jumped = 0;
  rescued = 0;
  private off: (() => void) | null = null;

  constructor(private ctx: GameContext, private sys: WildcatSystem, private s: Site) {
    for (let i = 0; i < N_CREW; i++) {
      const x = -36 + Math.random() * 44;
      const z = -26 + Math.random() * 52;
      this.hands.push({ ph: 'deck', x, z, tx: x, tz: z, yaw: Math.random() * 6.28, clip: '', wait: Math.random() * 4, boat: i % 6, jumper: i % 4 === 3, rx: 0, ry: 0, rz: 0, vx: 0, vy: 0, vz: 0, runT: 0 });
    }
    this.off = ctx.events.on('explosion', (e) => this.onBlast(e.position, e.radius));
  }

  /** the general alarm (first explosion near the platform, a blowout, `wildcat abandon`) */
  alarm(): void {
    if (this.panicT >= 0) return;
    this.panicT = 0;
    for (let b = 0; b < this.boats.length; b++) this.boats[b].launchAt = 7 + b * 1.4 + Math.random();
  }

  get alarmed(): boolean {
    return this.panicT >= 0;
  }

  info(): unknown {
    let swim = 0;
    let aboard = 0;
    for (const h of this.hands) if (h.ph === 'swim') swim++;
    for (const b of this.boats) aboard += b.aboard;
    return { alarm: this.panicT >= 0, launched: this.launched, aboard, jumped: this.jumped, swimming: swim, rescued: this.rescued };
  }

  private build(): void {
    const g = new GeoBuilder();
    // a totally enclosed lifeboat: orange hull along X (bow +X), white canopy, a little coxswain dome
    g.beam(-3, 0, 0, 3, 0, 0, 1.3, 6, COL.orange, true);
    g.box(-0.4, 0.9, 0, 2.2, 0.45, 0.85, COL.white);
    g.box(-1.2, 1.5, 0, 0.55, 0.3, 0.45, COL.orange);
    g.box(0.2, 0.1, 0, 3.1, 0.12, 1.32, COL.white);
    const geo = g.build();
    const mat = libMaterial('vc.flat');
    const mesh = new THREE.InstancedMesh(geo, mat, 6);
    mesh.name = 'wildcat:lifeboats';
    mesh.userData.owner = 'wildcat';
    mesh.frustumCulled = false;
    mesh.castShadow = false;
    mesh.receiveShadow = true;
    this.s.rig.root.add(mesh);
    this.mesh = mesh;
    this.geo = geo;
    try {
      warmMaterials(this.ctx, [{ material: mat, instanced: true, geometry: geo }]);
    } catch {
      /* best effort */
    }
    const st = lifeboatStations(this.s.rig.dims);
    for (let i = 0; i < Math.min(6, st.length); i++) {
      const p = st[i];
      this.boats.push({ ph: B.Stow, sx: p.x, sy: p.y, sz: p.z, side: Math.sign(p.z) || 1, x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, yaw: 0, pitch: 0, roll: 0, v: 0, t: 0, aboard: 0, launchAt: 1e9, steamT: 0 });
    }
    if (this.panicT >= 0) for (let b = 0; b < this.boats.length; b++) this.boats[b].launchAt = this.panicT + 2 + b * 1.4;
  }

  /** body frame → root frame matrix (pivot · body: identity until a topple) */
  private bodyInRoot(): THREE.Matrix4 {
    const r = this.s.rig;
    r.body.updateWorldMatrix(true, false);
    return _mb.multiplyMatrices(r.pivot.matrix, r.body.matrix);
  }

  /** root frame → LOCAL world */
  private toLocal(x: number, y: number, z: number, out: THREE.Vector3): THREE.Vector3 {
    return this.s.rig.toLocal(x, y, z, out);
  }

  update(dt: number, camD: number): void {
    this.time += dt;
    if (!this.s.rigReady) return;
    if (!this.mesh) this.build();
    const st = this.sys.state(this.s.f);
    if (this.panicT < 0 && st !== 'calm') this.alarm();
    if (this.panicT >= 0) this.panicT += dt;
    if (!this.toppleSeen && (st === 'toppling' || st === 'down')) {
      this.toppleSeen = true;
      this.alarm();
      for (const b of this.boats) b.launchAt = Math.min(b.launchAt, this.panicT);
      for (const h of this.hands) if (h.ph === 'deck' || h.ph === 'run') this.jump(h, this.bodyInRoot());
    }
    const M = this.bodyInRoot();
    this.updateBoats(dt, M, camD);
    this.updateCrew(dt, camD, M);
  }

  // ─────────────────────────────── boats ───────────────────────────────

  private updateBoats(dt: number, M: THREE.Matrix4, camD: number): void {
    const mesh = this.mesh;
    if (!mesh) return;
    const f = this.s.f;
    const o = this.ctx.origin.offset;
    for (let i = 0; i < this.boats.length; i++) {
      const b = this.boats[i];
      if (b.ph === B.Stow || b.ph === B.Swing) {
        if (b.ph === B.Stow && this.panicT >= b.launchAt) {
          b.ph = B.Swing;
          b.t = 0;
        }
        let out = 0;
        if (b.ph === B.Swing) {
          b.t += dt;
          out = Math.min(1, b.t / 1.6);
          out = out * out * (3 - 2 * out);
          if (b.t >= 1.8) this.release(b, M);
        }
        if (b.ph === B.Stow || b.ph === B.Swing) {
          _l.makeTranslation(b.sx, b.sy - out * 0.6, b.sz + b.side * out * 2.6);
          _m.multiplyMatrices(M, _l);
          mesh.setMatrixAt(i, _m);
          continue;
        }
      }
      if (b.ph === B.Fall) {
        b.vy -= 9.81 * dt;
        b.x += b.vx * dt;
        b.y += b.vy * dt;
        b.z += b.vz * dt;
        b.pitch += (-0.75 - b.pitch) * Math.min(1, dt * 1.4);
        if (b.y <= 0.3) {
          b.ph = B.Sea;
          b.t = 0;
          b.v = 1.5;
          this.toLocal(b.x, 0, b.z, _p);
          _vel.set(b.vx, b.vy, b.vz);
          this.ctx.fx.splash?.({ position: _p, velocity: _vel, size: 7 });
          b.vy *= 0.35;
          if (this.toasts < 1 && camD < 2500) {
            this.toasts = 1;
            this.sys.toast(`🛟 ${f.name}: lifeboats away · the capsules drop 38 m into the sea`);
          }
        }
      } else if (b.ph === B.Sea || b.ph === B.Capsized) {
        b.t += dt;
        // buoyancy: dive, pop up, bob
        const bob = Math.sin(this.time * 1.6 + i) * 0.22;
        b.vy += ((bob - 0.2 - b.y) * 7 - b.vy * 2.6) * dt;
        b.y += b.vy * dt;
        b.pitch += (Math.sin(this.time * 1.1 + i * 2) * 0.05 - b.pitch) * Math.min(1, dt * 1.8);
        if (b.ph === B.Capsized) {
          b.roll += (Math.PI - b.roll) * Math.min(1, dt * 2.2);
          b.v *= Math.max(0, 1 - dt * 1.5);
        } else {
          b.roll = Math.sin(this.time * 1.3 + i) * 0.08;
          this.steer(b, dt);
        }
        const fx = Math.cos(b.yaw), fz = -Math.sin(b.yaw);
        b.x += fx * b.v * dt;
        b.z += fz * b.v * dt;
        // wake + sprinkler curtain
        if (b.ph === B.Sea && b.v > 1.5 && camD < 900) {
          this.toLocal(b.x - fx * 3, 0.2, b.z - fz * 3, _p);
          const c = Math.cos(f.yaw), s = Math.sin(f.yaw);
          _vel.set((fx * c + fz * s) * b.v, 0, (-fx * s + fz * c) * b.v);
          this.ctx.fx.spraySheet?.(_p, _vel, 0.3);
        }
        if (b.ph === B.Sea && f.seaBurn > 0.3 && f.seaR > 5 && this.sys.puffs) {
          this.toLocal(b.x, 0, b.z, _p);
          const ax = _p.x + o.x, az = _p.z + o.z;
          if ((ax - f.seaAx) ** 2 + (az - f.seaAz) ** 2 < f.seaR * f.seaR) {
            b.steamT -= dt;
            if (b.steamT <= 0) {
              b.steamT = 0.3;
              this.sys.puffs.spawn(ax + (Math.random() - 0.5) * 5, 2.5, az + (Math.random() - 0.5) * 5, 0, 2.5, 0, 2, 7, 0xf4f7fa, 0.45, 2.4);
            }
          }
        }
      } else continue;
      _e.set(b.roll, b.yaw, b.pitch, 'YZX');
      _q.setFromEuler(_e);
      _m.compose(_p.set(b.x, b.y + 0.4, b.z), _q, _s1);
      mesh.setMatrixAt(i, _m);
    }
    mesh.count = this.boats.length;
    // draw audit: the capsules are a few pixels beyond 2 km (launched ones stay while you can still follow them)
    mesh.visible = camD < (this.launched ? 3500 : 2000);
    if (mesh.visible) mesh.instanceMatrix.needsUpdate = true;
  }

  /** off the davits: root-frame pose from the swung-out stowage, outward drift, free fall */
  private release(b: Boat, M: THREE.Matrix4): void {
    _p.set(b.sx, b.sy - 0.6, b.sz + b.side * 2.6).applyMatrix4(M);
    _w.set(1, 0, 0).transformDirection(M);
    b.x = _p.x;
    b.y = _p.y;
    b.z = _p.z;
    b.yaw = Math.atan2(-_w.z, _w.x);
    _w.set(0, 0, b.side).transformDirection(M);
    b.vx = _w.x * 2.2;
    b.vz = _w.z * 2.2;
    b.vy = 0;
    b.pitch = 0;
    b.roll = 0;
    b.ph = B.Fall;
    this.launched++;
    // the crew on board go with it (two hands each)
    for (const h of this.hands) if (h.boat === this.boats.indexOf(b) && h.ph === 'run' && !h.jumper) {
      h.ph = 'gone';
      b.aboard++;
    }
  }

  /** motor out: the nearest swimmer within 220 m first (hauled aboard at 7 m), then 450 m out on her side */
  private steer(b: Boat, dt: number): void {
    let tx = 0, tz = 0;
    let best = 220 * 220;
    let who: Hand | null = null;
    for (const h of this.hands) {
      if (h.ph !== 'swim') continue;
      const d = (h.rx - b.x) ** 2 + (h.rz - b.z) ** 2;
      if (d < best) {
        best = d;
        who = h;
      }
    }
    let vWant = 5.5;
    if (who) {
      tx = who.rx;
      tz = who.rz;
      if (best < 7 * 7) {
        who.ph = 'gone';
        b.aboard++;
        this.rescued++;
        if (this.toasts < 3) {
          this.toasts = 3;
          this.sys.toast('🛟 a lifeboat hauls a swimmer out of the water');
        }
      }
      vWant = Math.min(5.5, 1 + Math.sqrt(best) * 0.15);
    } else {
      const r = Math.sqrt(b.x * b.x + b.z * b.z) || 1;
      tx = (b.x / r) * 450;
      tz = (b.z / r) * 450;
      if (r > 430) vWant = 0;
    }
    if (b.t < 2.5) vWant = Math.min(vWant, 1.5); // still surfacing
    const want = Math.atan2(-(tz - b.z), tx - b.x);
    let d = want - b.yaw;
    while (d > Math.PI) d -= Math.PI * 2;
    while (d < -Math.PI) d += Math.PI * 2;
    b.yaw += Math.max(-0.45 * dt, Math.min(0.45 * dt, d));
    b.v += (vWant - b.v) * Math.min(1, dt * 0.5);
  }

  private onBlast(pos: THREE.Vector3, radius: number): void {
    if (!this.mesh) return;
    const rp = this.s.rig.root.position;
    if ((pos.x - rp.x) ** 2 + (pos.z - rp.z) ** 2 > 1200 * 1200) return;
    if (this.panicT < 0 && (pos.x - rp.x) ** 2 + (pos.z - rp.z) ** 2 < 400 * 400) this.alarm();
    for (const b of this.boats) {
      if (b.ph !== B.Sea) continue;
      this.toLocal(b.x, 0, b.z, _p);
      const r = radius + 10;
      if (_p.distanceToSquared(pos) < r * r) {
        b.ph = B.Capsized;
        b.vy += 4;
      }
    }
  }

  // ─────────────────────────────── crew ───────────────────────────────

  /** over the rail: root-frame ballistic from the nearest deck edge */
  private jump(h: Hand, M: THREE.Matrix4): void {
    const side = h.z >= 0 ? 1 : -1;
    const L = levels(this.s.rig.dims);
    _p.set(h.x, L[2], side * (DECK_HZ - 0.4)).applyMatrix4(M);
    _w.set(0, 0, side).transformDirection(M);
    h.rx = _p.x;
    h.ry = _p.y;
    h.rz = _p.z;
    h.vx = _w.x * (3.5 + Math.random() * 1.5);
    h.vz = _w.z * (3.5 + Math.random() * 1.5);
    h.vy = 2 + Math.random();
    h.yaw = Math.atan2(_w.x, _w.z);
    h.ph = 'jump';
    this.jumped++;
    if (this.toasts < 2) {
      this.toasts = Math.max(this.toasts, 2);
      this.sys.toast(`🌊 crew jumping off ${this.s.f.name} into the sea`);
    }
  }

  private updateCrew(dt: number, camD: number, M: THREE.Matrix4): void {
    if (camD > 700) {
      if (this.crew) this.crew.object.visible = false;
      return;
    }
    if (!this.crew && !this.crewTried) {
      this.crewTried = true;
      try {
        this.crew = this.ctx.npcs.createAvatarGroup?.(this.hands.map(() => 'passenger' as const), 0x0c1f) ?? null;
      } catch {
        this.crew = null;
      }
      if (this.crew) {
        const o = this.crew.object;
        o.userData.noOriginShift = true;
        o.userData.owner = 'wildcat';
        this.ctx.engine.scene.add(o);
        this.clips = this.hands.map(() => '');
      }
    }
    const g = this.crew;
    if (!g) return;
    g.object.visible = true;
    const rig = this.s.rig;
    const st = this.sys.state(this.s.f);
    const y = levels(rig.dims)[2];
    const n = Math.min(g.count, this.hands.length);
    const alarm = this.panicT >= 0;
    const sts = lifeboatStations(rig.dims);
    rig.root.updateWorldMatrix(true, false);
    for (let i = 0; i < n; i++) {
      const h = this.hands[i];
      if (h.ph === 'gone' || (st === 'down' && (h.ph === 'deck' || h.ph === 'run'))) {
        g.hide(i);
        continue;
      }
      let onDeck = h.ph === 'deck' || h.ph === 'run';
      if (onDeck) {
        if (alarm && h.ph === 'deck') {
          h.ph = 'run';
          h.runT = 0;
          const b = this.boats[h.boat];
          const bs = sts[h.boat] ?? sts[0];
          if (h.jumper || !b || b.ph !== B.Stow) {
            h.jumper = true;
            h.tx = h.x;
            h.tz = (h.z >= 0 ? 1 : -1) * (DECK_HZ - 0.6);
          } else {
            h.tx = bs.x + (i & 1 ? 1.5 : -1.5);
            h.tz = bs.z - Math.sign(bs.z) * 2.5;
          }
        }
        if (h.ph === 'run') {
          h.runT += dt;
          const b = this.boats[h.boat];
          // the boat left without them, or the fire got close: over the side
          if (!h.jumper && (!b || b.ph !== B.Stow || h.runT > 16)) {
            h.jumper = true;
            h.tx = h.x;
            h.tz = (h.z >= 0 ? 1 : -1) * (DECK_HZ - 0.6);
          }
        }
        const dx = h.tx - h.x, dz = h.tz - h.z;
        const d = Math.sqrt(dx * dx + dz * dz);
        const sp = h.ph === 'run' ? 4.2 : 1.3;
        if (d > 0.6) {
          h.x += (dx / d) * sp * dt;
          h.z += (dz / d) * sp * dt;
          h.yaw = Math.atan2(dx, dz);
          h.clip = h.ph === 'run' ? 'run' : 'walk';
        } else if (h.ph === 'run') {
          if (h.jumper) {
            this.jump(h, M);
            onDeck = false;
          } else {
            // at the boat: in through the hatch (it launches once its two are aboard, or on the clock)
            h.ph = 'gone';
            const b = this.boats[h.boat];
            if (b) {
              b.aboard++;
              if (b.aboard >= 2) b.launchAt = Math.min(b.launchAt, this.panicT + 1);
            }
            g.hide(i);
            continue;
          }
        } else {
          h.clip = 'idle';
          h.wait -= dt;
          if (h.wait <= 0) {
            h.wait = 3 + Math.random() * 6;
            h.tx = -36 + Math.random() * 44;
            h.tz = -26 + Math.random() * 52;
          }
        }
      }
      if (onDeck) {
        _q.setFromAxisAngle(_y, h.yaw);
        _l.compose(_p.set(h.x, y, h.z), _q, _s1);
        _m.multiplyMatrices(rig.body.matrixWorld, _l);
      } else {
        if (h.ph === 'jump') {
          h.vy -= 9.81 * dt;
          h.rx += h.vx * dt;
          h.ry += h.vy * dt;
          h.rz += h.vz * dt;
          h.clip = 'flail';
          if (h.ry <= 0) {
            h.ph = 'swim';
            this.toLocal(h.rx, 0, h.rz, _p);
            _vel.set(0, h.vy, 0);
            this.ctx.fx.splash?.({ position: _p, velocity: _vel, size: 1.6 });
            h.vx *= 0.08;
            h.vz *= 0.08;
          }
        } else {
          // swimming: tread water, drift off, wave at whoever comes
          h.rx += h.vx * dt;
          h.rz += h.vz * dt;
          h.ry = -1.25 + Math.sin(this.time * 2 + i) * 0.1;
          h.clip = 'wave';
        }
        _q.setFromAxisAngle(_y, h.yaw);
        _l.compose(_p.set(h.rx, h.ry, h.rz), _q, _s1);
        _m.multiplyMatrices(rig.root.matrixWorld, _l);
      }
      if (this.clips[i] !== h.clip) {
        this.clips[i] = h.clip;
        g.play(i, h.clip, 0.25, h.ph === 'run' ? 1.2 : 1, h.clip !== 'idle');
      }
      g.setMatrix(i, _m);
    }
    g.setFill(Math.min(1, GLOBAL_UNIFORMS.uNight.value));
    g.update(dt);
  }

  dispose(): void {
    this.off?.();
    this.off = null;
    this.mesh?.removeFromParent();
    this.mesh?.dispose();
    this.mesh = null;
    this.geo?.dispose();
    this.geo = null;
    if (this.crew) {
      this.crew.object.removeFromParent();
      this.crew.dispose();
      this.crew = null;
    }
  }
}
