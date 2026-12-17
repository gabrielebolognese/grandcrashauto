import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { AvatarGroupHandle, GameContext } from '../../game/contracts';
import { registry, type SpawnHandle } from '../../game/registry';
import { KN } from '../ships/config';
import type { ShipsSystem } from '../ships/Ships';
import { WC } from './config';
import type { Site, WildcatSystem } from './System';

/**
 * T7-N08 · life on the field: the Wildcat Spirit FPSO moored 700 m off the platform (a real SH01 ship: SH03 sinks it,
 * its tanks blow like a tanker's), a shuttle tanker astern of her on a loading hose (one Line; it snaps when the two
 * drift > 80 m apart and sprays a burning slick), standby supply boats, a P05 helicopter parked on the helideck (real,
 * F to take it), and 12 crew on the decks who run for the lifeboats at the first explosion.
 */

const _v = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _l = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3(1, 1, 1);
const _y = new THREE.Vector3(0, 1, 0);
const HOSE_N = 16;

/** N08-b · a supply boat on the SH02 helm ('fleet' driver): circles the platform, fights its fire. */
interface Circ {
  id: string;
  R: number;
  dir: 1 | -1;
  taken: boolean;
  /** the player / someone else took her: leave her alone */
  done: boolean;
  /** fire monitor puff timer */
  sprayT: number;
}

interface Hand {
  x: number;
  z: number;
  tx: number;
  tz: number;
  yaw: number;
  clip: string;
  run: boolean;
  gone: boolean;
  wait: number;
}

export class Life {
  private spawnT = 1.5;
  private spawned = false;
  fpso: string | null = null;
  tanker: string | null = null;
  private boats: string[] = [];
  private circ: Circ[] = [];
  private helmT = 0;
  private fightToast = false;
  private hose: THREE.Line | null = null;
  private hoseGeo: THREE.BufferGeometry | null = null;
  private hoseMat: THREE.LineBasicMaterial | null = null;
  private hoseRest = 0;
  private snapped = false;
  private heli: SpawnHandle | null = null;
  private heliTried = false;
  private crew: AvatarGroupHandle | null = null;
  private crewTried = false;
  private hands: Hand[] = [];
  private clips: string[] = [];
  private panic = false;
  private off: (() => void) | null = null;

  constructor(private ctx: GameContext, private sys: WildcatSystem, private s: Site) {
    this.off = ctx.events.on('explosion', (e) => {
      if (!this.panic && e.position.distanceTo(this.s.rig.root.position) < 400) this.panic = true;
    });
    for (let i = 0; i < 12; i++) {
      const x = -36 + Math.random() * 44;
      const z = -26 + Math.random() * 52;
      this.hands.push({ x, z, tx: x, tz: z, yaw: Math.random() * 6.28, clip: 'idle', run: false, gone: false, wait: Math.random() * 4 });
    }
  }

  private spawnShips(): void {
    const S = this.ctx.ships;
    if (!S) return;
    const rig = this.s.rig;
    const f = this.s.f;
    const yaw = f.yaw + Math.PI / 2;
    const fx = Math.sin(yaw), fz = Math.cos(yaw);
    rig.toLocal(-120, 0, 680, _v);
    const fp = S.spawn('fpso', { position: _v.clone(), yaw, speedKn: 0, exact: false });
    if (fp) {
      this.fpso = fp.id;
      const cx = _v.x - fx * 365, cz = _v.z - fz * 365;
      const tk = S.spawn('tanker', { position: new THREE.Vector3(cx, 0, cz), yaw, speedKn: 0, exact: false });
      if (tk) this.tanker = tk.id;
    }
    // supply boats on a circle round the platform (anchored until the helm takes them: see steerBoats)
    const rp = rig.root.position;
    for (let i = 0; i < WC.supplyBoats; i++) {
      const R = WC.boatCircleR + i * 110;
      const dir: 1 | -1 = i % 2 ? -1 : 1;
      const a = f.yaw + 0.6 + (i * Math.PI * 2) / Math.max(1, WC.supplyBoats);
      const ty = Math.atan2(Math.cos(a) * dir, -Math.sin(a) * dir);
      _p.set(rp.x + Math.sin(a) * R, 0, rp.z + Math.cos(a) * R);
      const b = S.spawn('trawler', { position: _p.clone(), yaw: ty, speedKn: 0, exact: false });
      if (b) {
        this.boats.push(b.id);
        this.circ.push({ id: b.id, R, dir, taken: false, done: false, sprayT: 0 });
      }
    }
    if (this.fpso && this.tanker) this.makeHose();
  }

  private makeHose(): void {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(new Float32Array(HOSE_N * 3), 3));
    const m = new THREE.LineBasicMaterial({ color: 0x1a1a1a });
    const line = new THREE.Line(g, m);
    line.name = 'wildcat:hose';
    line.userData.noOriginShift = true;
    line.userData.owner = 'wildcat';
    line.frustumCulled = false;
    this.ctx.engine.scene.add(line);
    this.hose = line;
    this.hoseGeo = g;
    this.hoseMat = m;
  }

  /** stern of the FPSO and bow of the tanker (LOCAL), false = one is gone */
  private ends(a: THREE.Vector3, b: THREE.Vector3): boolean {
    const S = this.ctx.ships;
    if (!S || !this.fpso || !this.tanker) return false;
    const F = S.get(this.fpso);
    const T = S.get(this.tanker);
    if (!F || !T || F.state === 'sinking' || T.state === 'sinking') return false;
    const o = this.ctx.origin.offset;
    const hf = (F.heading * Math.PI) / 180;
    const ht = (T.heading * Math.PI) / 180;
    a.set(F.ax - o.x - Math.sin(hf) * 128, 9, F.az - o.z + Math.cos(hf) * 128);
    b.set(T.ax - o.x + Math.sin(ht) * 162, 12, T.az - o.z - Math.cos(ht) * 162);
    return true;
  }

  update(dt: number): void {
    const ctx = this.ctx;
    if (!this.spawned) {
      this.spawnT -= dt;
      if (this.spawnT <= 0) {
        this.spawned = true;
        try {
          this.spawnShips();
        } catch (err) {
          console.warn('[wildcat] field ships failed', err);
        }
      }
    }
    this.updateHose();
    const cam = ctx.engine.camera.position;
    const d = cam.distanceTo(this.s.rig.root.position);
    this.helmT -= dt;
    if (this.helmT <= 0) {
      this.helmT = 0.25;
      this.steerBoats(d);
    }
    this.sprays(dt);
    if (!this.heliTried && d < 420 && this.s.rigReady && this.sys.state(this.s.f) !== 'down') {
      const cols = ctx.colliders.collidersOf(this.s.rig.mainCol);
      if (cols && cols.length) this.spawnHeli();
    }
    this.updateCrew(dt, d);
  }

  /** 4 Hz · SH02 helm holds: the supply boats circle the platform (pure pursuit on the circle); while the well burns
   * they close to a fire station 230 m off and point their monitors at it. Out of camera reach the helm lets go. */
  private steerBoats(camD: number): void {
    const sys = this.ctx.ships as unknown as ShipsSystem | undefined;
    if (!sys?.rec || !sys.takeHelm) return;
    const f = this.s.f;
    const st = this.sys.state(f);
    const gas = st === 'gas';
    const fight = gas || st === 'fire' || (f.seaBurn > 0.3 && f.seaR > 30);
    const near = camD < WC.boatHelmDist;
    for (const c of this.circ) {
      if (c.done) continue;
      const r = sys.rec(c.id);
      if (!r || r.dead || r.kind === 'wreck') {
        c.done = true;
        continue;
      }
      if (!c.taken) {
        if (!near || r.hold || r.driver) continue;
        if (!sys.takeHelm(r, 'fleet')) continue;
        c.taken = true;
      }
      if (r.driver !== 'fleet' || !r.wheel) {
        c.done = true; // someone took her helm (you, a hero, a squadron)
        continue;
      }
      if (!near) {
        sys.releaseHelm(r);
        c.taken = false;
        continue;
      }
      const w = r.wheel;
      const dx = r.ax - f.ax, dz = r.az - f.az;
      const dist = Math.sqrt(dx * dx + dz * dz);
      if (fight) {
        // gas on the water: run out of the cloud (700 m) · fire: a fire station on her own bearing, bow on to it
        const sr = gas ? WC.boatFleeR : Math.max(WC.boatFightR, f.seaR > 1 ? Math.min(600, f.seaR + 60) : 0);
        const sx = f.ax + (dx / Math.max(1, dist)) * sr;
        const sz = f.az + (dz / Math.max(1, dist)) * sr;
        const ex = sx - r.ax, ez = sz - r.az;
        const e = Math.sqrt(ex * ex + ez * ez);
        w.courseYaw = e > 60 ? Math.atan2(ex, ez) : Math.atan2(-dx, -dz);
        w.speedHold = e > 60 ? Math.min(gas ? 14 : 11, e * 0.05) * KN * 1.6 : 0;
        if (!this.fightToast && camD < 3000 && st === 'fire') {
          this.fightToast = true;
          this.sys.toast(`🚒 the standby boats turn their fire monitors on ${f.name}`);
        }
      } else {
        const th = Math.atan2(dx, dz) + c.dir * 0.32;
        const px = f.ax + Math.sin(th) * c.R, pz = f.az + Math.cos(th) * c.R;
        w.courseYaw = Math.atan2(px - r.ax, pz - r.az);
        w.speedHold = WC.boatKn * KN;
      }
    }
  }

  /** the fire monitors: heavy white arcs from each fighting boat's bow toward the platform */
  private sprays(dt: number): void {
    const f = this.s.f;
    const st = this.sys.state(f);
    if (st !== 'fire' && !(f.seaBurn > 0.3 && f.seaR > 30)) return;
    const P = this.sys.puffs;
    const sys = this.ctx.ships as unknown as ShipsSystem | undefined;
    if (!P || !sys?.rec) return;
    for (const c of this.circ) {
      if (c.done || !c.taken) continue;
      const r = sys.rec(c.id);
      if (!r || r.driver !== 'fleet') continue;
      const dx = f.ax - r.ax, dz = f.az - r.az;
      const d = Math.sqrt(dx * dx + dz * dz);
      if (d > Math.max(WC.boatFightR, Math.min(600, f.seaR + 60)) + 140) continue;
      c.sprayT -= dt;
      while (c.sprayT <= 0) {
        c.sprayT += 0.11;
        const fx = Math.sin(r.yaw), fz = Math.cos(r.yaw);
        const bx = r.ax + fx * 12, bz = r.az + fz * 12;
        // flat range R = 2 vh vy / g: aim the arc to land at the platform's edge
        const vy = 27 + Math.random() * 3;
        const vh = Math.min(48, (Math.max(60, d - 30) * 9.81) / (2 * vy));
        const ux = dx / Math.max(1, d), uz = dz / Math.max(1, d);
        const j = (Math.random() - 0.5) * 2.4;
        P.spawn(bx, 14, bz, ux * vh - uz * j, vy, uz * vh + ux * j, 1.2, 7 + Math.random() * 3, 0xf4fbff, 0.5, 5.2, 9.81);
      }
    }
  }

  private spawnHeli(): void {
    this.heliTried = true;
    const def = registry.spawnable('heli.atlas') ?? registry.spawnable('heli.skyline');
    if (!def) return;
    const rig = this.s.rig;
    const p = rig.bodyToLocal(rig.helipad.x, rig.helipad.y + 1.2, rig.helipad.z, new THREE.Vector3());
    try {
      this.heli = def.spawn({ position: p, yaw: this.s.f.yaw + Math.PI / 2, how: 'command' }, this.ctx);
    } catch (err) {
      console.warn('[wildcat] helideck heli failed', err);
    }
  }

  private updateHose(): void {
    const line = this.hose;
    if (!line || this.snapped) return;
    const a = _v;
    const b = _p;
    if (!this.ends(a, b)) {
      this.snap(null);
      return;
    }
    const L = a.distanceTo(b);
    if (!this.hoseRest) this.hoseRest = L;
    if (L > this.hoseRest + WC.hoseSnap) {
      this.snap(a.clone().lerp(b, 0.5));
      return;
    }
    const P = this.hoseGeo!.getAttribute('position') as THREE.BufferAttribute;
    const slack = Math.max(2, (this.hoseRest + 20 - L) * 0.4);
    for (let i = 0; i < HOSE_N; i++) {
      const t = i / (HOSE_N - 1);
      const sag = Math.sin(t * Math.PI) * slack;
      P.setXYZ(i, a.x + (b.x - a.x) * t, Math.max(0.2, a.y + (b.y - a.y) * t - sag), a.z + (b.z - a.z) * t);
    }
    P.needsUpdate = true;
  }

  private snap(at: THREE.Vector3 | null): void {
    this.snapped = true;
    if (this.hose) this.hose.visible = false;
    if (!at) return;
    const f = this.s.f;
    at.y = 0;
    this.ctx.fx.splash?.({ position: at, velocity: new THREE.Vector3(0, -12, 0), size: 14 });
    this.sys.toast('⚠ the loading hose snapped · crude sprays across the water');
    // the spray joins the field's sea: a burning slick if the well burns, else a dark sheen that waits for a spark
    const o = this.ctx.origin.offset;
    this.sys.feedSea(at.x + o.x, at.z + o.z, 30, f.state === 'fire' || f.seaBurn > 0.3, 'hose');
    this.ctx.fx.fuelFire?.({ position: at, size: 18, duration: 50, onWater: true });
  }

  private updateCrew(dt: number, camD: number): void {
    if (camD > 700 || !this.s.rigReady || this.sys.state(this.s.f) !== 'calm' && this.sys.state(this.s.f) !== 'gas' && this.sys.state(this.s.f) !== 'fire') {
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
    rig.body.updateWorldMatrix(true, false);
    const y = rig.dims.deckY + 18;
    const n = Math.min(g.count, this.hands.length);
    const panic = this.panic || this.s.f.state !== 'calm';
    for (let i = 0; i < n; i++) {
      const h = this.hands[i];
      if (h.gone) {
        g.hide(i);
        continue;
      }
      if (panic && !h.run) {
        // to the lifeboat stations (module A sides)
        h.run = true;
        h.tx = 22 + (i % 3) * 7;
        h.tz = (i & 1 ? 1 : -1) * 31;
      }
      const dx = h.tx - h.x, dz = h.tz - h.z;
      const d = Math.sqrt(dx * dx + dz * dz);
      const sp = h.run ? 4.2 : 1.3;
      if (d > 0.6) {
        h.x += (dx / d) * sp * dt;
        h.z += (dz / d) * sp * dt;
        h.yaw = Math.atan2(dx, dz);
        h.clip = h.run ? 'run' : 'walk';
      } else if (h.run) {
        h.gone = true; // into the lifeboat
        continue;
      } else {
        h.clip = 'idle';
        h.wait -= dt;
        if (h.wait <= 0) {
          h.wait = 3 + Math.random() * 6;
          h.tx = -36 + Math.random() * 44;
          h.tz = -26 + Math.random() * 52;
        }
      }
      if (this.clips[i] !== h.clip) {
        this.clips[i] = h.clip;
        g.play(i, h.clip, 0.25, h.run ? 1.2 : 1, h.clip !== 'idle');
      }
      _q.setFromAxisAngle(_y, h.yaw);
      _l.compose(_p.set(h.x, y, h.z), _q, _s);
      _m.multiplyMatrices(rig.body.matrixWorld, _l);
      g.setMatrix(i, _m);
    }
    g.setFill(Math.min(1, GLOBAL_UNIFORMS.uNight.value));
    g.update(dt);
  }

  /** the agent command `wildcat ships <n>`: more supply boats around the field */
  addBoats(n: number): number {
    const S = this.ctx.ships;
    if (!S) return 0;
    let k = 0;
    for (let i = 0; i < n; i++) {
      const a = Math.random() * Math.PI * 2;
      const r = 250 + Math.random() * 400;
      this.s.rig.toLocal(Math.cos(a) * r, 0, Math.sin(a) * r, _v);
      const b = S.spawn(i % 3 === 2 ? 'yacht' : 'trawler', { position: _v.clone(), yaw: a + Math.PI / 2, speedKn: 0 });
      if (b) {
        this.boats.push(b.id);
        k++;
      }
    }
    return k;
  }

  dispose(): void {
    this.off?.();
    this.off = null;
    const S = this.ctx.ships;
    // never pull the ship you're driving out from under you
    if (S) for (const id of [this.fpso, this.tanker, ...this.boats]) if (id && S.get(id) && S.driving?.id !== id) S.despawn(id);
    this.circ.length = 0;
    this.boats.length = 0;
    this.fpso = this.tanker = null;
    if (this.ctx.game.mode !== 'heli') this.heli?.despawn(); // never pull the heli out from under the player
    this.heli = null;
    this.hose?.removeFromParent();
    this.hoseGeo?.dispose();
    this.hoseMat?.dispose();
    this.hose = null;
    if (this.crew) {
      this.crew.object.removeFromParent();
      this.crew.dispose();
      this.crew = null;
    }
  }
}
