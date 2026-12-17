import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { libMaterial } from '../../core/materials';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import { kinematicStep, type SkyPlane } from '../../missiles/AirTraffic';
import type { SkyCtrl } from '../../missiles/skyTraffic';
import type { PlaneFactory } from '../../plane/models/PlaneFactory';
import { simFall } from '../bomber/BomberRun';
import { BOMB250 } from '../bomber/defs';
import { SCFG } from './config';
import { squashPoint } from './squash';
import type { Sprites } from './Sprites';
import type { TargetList } from './targets';

/**
 * T7-N09 · THE BOMBER STREAM. Waves of 6–15 Stormcrow bombers (P06's type) in loose boxes cross the raid centre at
 * 3 000 m on straight ABSOLUTE tracks from three directions. Data tier = these arrays (absolute: no origin handler),
 * drawn far as ONE instanced impostor (PlaneFactory's bomber impostor geometry, CPU radial squash); the nearest
 * (horizontal < realR, cap 6 / phone 3) become REAL P04 sky planes (`skyTraffic.adopt` + `control`: straight and
 * level) that open their bays and drop real 250 kg bombs (X01 `bomb250`: D01, F01, craters). Impostor bombers drop
 * cheap carpets (scheduled ground blasts). Flak wears down an impostor's HP: it burns, rolls over and falls (sprite
 * fire trail) into a blast; a real one takes part damage through P04 and breaks up for real.
 */
const CAP = 64;
const F_ALIVE = 1, F_FALL = 2, F_GONE = 4;

const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _m = new THREE.Matrix4();
const _s = new THREE.Vector3();
const _bt: RAPIER_T.Vector = { x: 0, y: 0, z: 0 };
const _slot = new THREE.Vector3();

export class Stream {
  // SoA bombers (ABSOLUTE x / z, y = absolute altitude)
  readonly ax = new Float64Array(CAP);
  readonly ay = new Float32Array(CAP);
  readonly az = new Float64Array(CAP);
  readonly hdg = new Float32Array(CAP);
  readonly v = new Float32Array(CAP);
  readonly hp = new Float32Array(CAP);
  readonly flags = new Uint8Array(CAP);
  /** Sky id while real (−1 = impostor). Plain numbers (ids, not handles). */
  readonly sky = new Float64Array(CAP).fill(-1);
  /** Bombs left, next release (stream time), along-distance where the stick starts (m before the centre). */
  readonly bombsLeft = new Uint8Array(CAP);
  readonly relNext = new Float32Array(CAP);
  readonly relAt = new Float32Array(CAP);
  /** Falling: vertical speed, roll, fire age. */
  readonly vy = new Float32Array(CAP);
  readonly roll = new Float32Array(CAP);
  readonly fallT = new Float32Array(CAP);
  /** The raider's box: slot number, member flag; a stick in progress (keeps releasing every 0.45 s). */
  readonly box = new Uint8Array(CAP);
  readonly inBox = new Uint8Array(CAP);
  readonly stick = new Uint8Array(CAP);
  n = 0;
  on = false;
  waveSize = 0;
  waves = 0;
  down = 0;
  bombsDropped = 0;
  /** Wave entry headings (rad, yaw convention), a raid uses 3. */
  private dirs = [0, 2.1, 4.2];
  /** The next wave starts 3.6 km out (quick raids, commands). */
  closeNext = false;
  private waveT = 0;
  private t = 0;
  private manageT = 0;
  private pinT = 0;
  mesh: THREE.InstancedMesh | null = null;
  private skyIdx = new Map<number, number>();
  /** Raid centre (ABSOLUTE) + radius + ground y there. */
  cx = 0;
  cz = 0;
  R = 1200;
  gy = 0;
  /** Cheap carpet blasts of impostor bombers: ax az t. */
  private carpet: number[] = [];
  private carpetShownT = 0;
  /** The raider: when set, AI bombers follow this LOCAL leader pose instead of their wave track. */
  leader: { pos: THREE.Vector3; yaw: number } | null = null;
  readonly ctrl: SkyCtrl;

  constructor(private ctx: GameContext) {
    this.ctrl = (p, b, dt) => this.fly(p, b, dt);
  }

  /** The impostor mesh (PlaneFactory is ready by now). */
  init(): void {
    const ctx = this.ctx;
    const pf = ctx.planeModels as unknown as PlaneFactory;
    if (this.mesh || typeof pf.impostorGeometry !== 'function') return;
    try {
      const geo = pf.impostorGeometry('bomber').clone();
      for (const a of Object.keys(geo.attributes)) if (a !== 'position' && a !== 'color') geo.deleteAttribute(a);
      geo.computeVertexNormals();
      const mat = libMaterial('vc.glossy', ctx);
      const m = new THREE.InstancedMesh(geo, mat, CAP);
      m.name = 'searchlight:bombers';
      m.count = 0;
      m.frustumCulled = false;
      m.userData.noOriginShift = true;
      m.userData.owner = 'searchlight';
      m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      ctx.engine.scene.add(m);
      this.mesh = m;
      warmMaterials(ctx, [{ material: mat, instanced: true, geometry: geo }]);
    } catch {
      this.mesh = null;
    }
  }

  setCentre(ax: number, az: number, R: number, gy: number): void {
    this.waves = 0;
    this.down = 0;
    this.bombsDropped = 0;
    this.cx = ax;
    this.cz = az;
    this.R = R;
    this.gy = gy;
    const a0 = Math.random() * Math.PI * 2;
    this.dirs = [a0, a0 + 2.0 + Math.random() * 0.4, a0 - 2.0 - Math.random() * 0.4];
  }

  /** First wave in `s` seconds. */
  start(s: number, size = 0, close = false): void {
    this.closeNext = close;
    this.on = true;
    this.waveT = s;
    this.waveSize = size;
  }

  get alive(): number {
    let k = 0;
    for (let i = 0; i < this.n; i++) if (this.flags[i] & F_ALIVE && !(this.flags[i] & F_FALL)) k++;
    return k;
  }

  /** A wave of `size` bombers along heading index `w` (0..2). */
  wave(size: number, w = this.waves % 3): number {
    const hd = this.dirs[w % 3];
    const fx = Math.sin(hd), fz = Math.cos(hd);
    const rx = -Math.cos(hd), rz = Math.sin(hd);
    const back = this.closeNext ? 3600 : 9000 + Math.random() * 2000;
    this.closeNext = false;
    const lat = (Math.random() - 0.5) * this.R * 0.8;
    const alt = this.gy + SCFG.streamAlt + (Math.random() - 0.5) * SCFG.streamAltSpread;
    let made = 0;
    for (let k = 0; k < size; k++) {
      const i = this.slot();
      if (i < 0) break;
      const row = Math.floor(k / 3), col = (k % 3) - 1;
      const sx = col * 140 + (Math.random() - 0.5) * 50 + lat;
      const sb = row * 170 + (Math.abs(col) * 60) + (Math.random() - 0.5) * 40;
      this.ax[i] = this.cx - fx * (back + sb) + rx * sx;
      this.az[i] = this.cz - fz * (back + sb) + rz * sx;
      this.ay[i] = alt + (col !== 0 ? -40 : 0) + row * 25;
      this.hdg[i] = hd;
      this.v[i] = SCFG.streamV * (0.97 + Math.random() * 0.06);
      this.hp[i] = SCFG.bomberHp;
      this.flags[i] = F_ALIVE;
      this.sky[i] = -1;
      this.bombsLeft[i] = SCFG.bombs;
      this.relNext[i] = 0;
      // where the stick starts (m of along-track distance to the centre, + = before it)
      this.relAt[i] = this.R * (0.75 - Math.random() * 0.9);
      this.vy[i] = 0;
      this.roll[i] = 0;
      this.fallT[i] = 0;
      this.box[i] = k % 15;
      this.inBox[i] = 0;
      this.stick[i] = 0;
      made++;
    }
    this.waves++;
    return made;
  }

  /** The raider's box: n bombers in their slots behind the leader now. */
  spawnBox(n: number): number {
    if (!this.leader) return 0;
    let made = 0;
    for (let k = 0; k < Math.min(15, n); k++) {
      const i = this.slot();
      if (i < 0) break;
      this.box[i] = k;
      this.inBox[i] = 1;
      const S = this.slotOf(i);
      this.ax[i] = S.x;
      this.ay[i] = S.y;
      this.az[i] = S.z;
      this.hdg[i] = this.leader.yaw;
      this.v[i] = SCFG.streamV;
      this.hp[i] = SCFG.bomberHp;
      this.flags[i] = F_ALIVE;
      this.sky[i] = -1;
      this.bombsLeft[i] = SCFG.bombs;
      this.relNext[i] = 0;
      this.relAt[i] = -1e9;
      this.vy[i] = 0;
      this.roll[i] = 0;
      this.fallT[i] = 0;
      this.stick[i] = 0;
      made++;
    }
    return made;
  }

  private slot(): number {
    for (let i = 0; i < this.n; i++) if (this.flags[i] & F_GONE || !this.flags[i]) return i;
    return this.n < CAP ? this.n++ : -1;
  }

  /** A sky id flown by the stream (it is collected as a bomber already). */
  owns(id: number): boolean {
    return this.skyIdx.has(id);
  }

  /** Flak damage to bomber i (impostor HP; a real one is damaged by the raid through P04). */
  hit(i: number, dmg: number): void {
    if (!(this.flags[i] & F_ALIVE) || this.flags[i] & F_FALL) return;
    this.hp[i] -= dmg;
    if (this.hp[i] <= 0) this.shootDown(i);
  }

  shootDown(i: number): void {
    if (this.flags[i] & F_FALL) return;
    this.flags[i] |= F_FALL;
    this.vy[i] = -5;
    this.fallT[i] = 0;
    this.down++;
    const id = this.sky[i];
    if (id >= 0) {
      const p = this.ctx.skyTraffic?.byId(id);
      if (p && !p.gone && !p.hit) {
        this.ctx.skyTraffic?.control(id, null);
        try {
          this.ctx.skyTraffic?.damage(id, Math.random() < 0.5 ? 'engine2' : 'engine3', 400, 'explosion');
        } catch {
          /* fine */
        }
        this.ctx.skyTraffic?.markHit(p);
      }
    }
  }

  clear(): void {
    const st = this.ctx.skyTraffic;
    for (let i = 0; i < this.n; i++) {
      const id = this.sky[i];
      if (id >= 0 && st) {
        const p = st.byId(id);
        if (p && !p.gone && !p.hit) st.remove(id);
      }
      this.flags[i] = 0;
      this.sky[i] = -1;
    }
    this.skyIdx.clear();
    this.n = 0;
    this.on = false;
    this.carpet.length = 0;
    if (this.mesh) this.mesh.count = 0;
  }

  /** Targets for the lights / guns (LOCAL). */
  collect(T: TargetList): void {
    const o = this.ctx.origin.offset;
    const st = this.ctx.skyTraffic;
    for (let i = 0; i < this.n; i++) {
      const f = this.flags[i];
      if (!(f & F_ALIVE) || f & F_FALL || f & F_GONE) continue;
      const id = this.sky[i];
      const sp = this.v[i];
      const real = id >= 0 && !!st?.byId(id);
      T.add(100000 + i, 'bomber', this.ax[i] - o.x, this.ay[i], this.az[i] - o.z, Math.sin(this.hdg[i]) * sp, 0, Math.cos(this.hdg[i]) * sp, real ? id : -1, i, real);
    }
  }

  update(dt: number, spr: Sprites, realOk: boolean): void {
    this.t += dt;
    const ctx = this.ctx;
    const st = ctx.skyTraffic;
    // waves
    if (this.on && (this.waveT -= dt) <= 0) {
      const size = this.waveSize > 0 ? this.waveSize : Math.round(SCFG.sizeMin + Math.random() * (SCFG.sizeMax - SCFG.sizeMin));
      this.wave(size);
      this.waveT = SCFG.waveMin + Math.random() * (SCFG.waveMax - SCFG.waveMin);
      ctx.events.emit('toast', { text: `✈ Bomber wave ${this.waves} · ${size} Stormcrows inbound at ${Math.round(SCFG.streamAlt / 100) / 10} km`, ms: 2200 });
    }
    const o = ctx.origin.offset;
    const fall = simFallCached(SCFG.streamAlt, SCFG.streamV);
    for (let i = 0; i < this.n; i++) {
      const f = this.flags[i];
      if (!(f & F_ALIVE) || f & F_GONE) continue;
      const id = this.sky[i];
      if (id >= 0) {
        // real: follow the sky plane
        const p = st?.byId(id) ?? null;
        if (!p || p.gone) {
          this.flags[i] = F_GONE;
          this.sky[i] = -1;
          this.skyIdx.delete(id);
          continue;
        }
        this.ax[i] = p.pos.x + o.x;
        this.ay[i] = p.pos.y;
        this.az[i] = p.pos.z + o.z;
        if (p.hit && !(f & F_FALL)) {
          this.flags[i] |= F_FALL;
          this.down++;
        }
        if (p.hit) {
          // P04's wreck now: we let go once it is down
          if (p.down) this.flags[i] = F_GONE;
          continue;
        }
      } else if (f & F_FALL) {
        // impostor falling: roll over, nose down, burning
        this.fallT[i] += dt;
        this.vy[i] = Math.max(-85, this.vy[i] - 9.81 * dt * 0.8);
        this.roll[i] += dt * (0.6 + this.fallT[i] * 0.15);
        const sp = this.v[i] * Math.max(0.35, 1 - this.fallT[i] * 0.04);
        this.ax[i] += Math.sin(this.hdg[i]) * sp * dt;
        this.az[i] += Math.cos(this.hdg[i]) * sp * dt;
        this.ay[i] += this.vy[i] * dt;
        const lx = this.ax[i] - o.x, lz = this.az[i] - o.z;
        let gy = this.gy;
        try {
          gy = ctx.world.groundHeightAt(lx, lz);
        } catch {
          /* keep */
        }
        if (this.ay[i] <= gy + 2) {
          this.flags[i] = F_GONE;
          _p.set(lx, gy + 1, lz);
          ctx.fx.blast?.({ position: _p, tier: 'huge', fireball: 26, radius: 60, impulse: 30, source: 'searchlight.bomber' });
        }
        continue;
      } else {
        const sp = this.v[i];
        if (this.leader && this.inBox[i]) this.follow(i, dt);
        else {
          this.ax[i] += Math.sin(this.hdg[i]) * sp * dt;
          this.az[i] += Math.cos(this.hdg[i]) * sp * dt;
        }
      }
      if (f & F_FALL) continue;
      // past the far side: gone
      const dx = this.ax[i] - this.cx, dz = this.az[i] - this.cz;
      const fx = Math.sin(this.hdg[i]), fz = Math.cos(this.hdg[i]);
      const along = dx * fx + dz * fz;
      if (along > 12000 && id < 0 && !(this.leader && this.inBox[i])) {
        this.flags[i] = F_GONE;
        continue;
      }
      // bombs: the stick starts where the predicted impact (xf ahead) is relAt before the centre
      if (this.bombsLeft[i] > 0 && this.t >= this.relNext[i] && (this.stick[i] || (!this.inBox[i] && along + fall.xf >= -this.relAt[i]))) {
        this.release(i, fall.tf, fall.xf);
      }
    }
    // impostor carpets
    this.carpetStep();
    // real tier at 2 Hz
    if ((this.manageT -= dt) <= 0) {
      this.manageT = 0.5;
      this.manage(realOk);
    }
    if ((this.pinT -= dt) <= 0) {
      this.pinT = 5;
      for (let i = 0; i < this.n; i++) if (this.sky[i] >= 0 && !(this.flags[i] & F_FALL)) st?.pin(this.sky[i], 30);
    }
    this.render(dt, spr);
  }

  /** The raider's box: bomber i's slot behind the leader (ABSOLUTE x / z, y) into _slot. */
  private slotOf(i: number): THREE.Vector3 {
    const L = this.leader!;
    const o = this.ctx.origin.offset;
    const k = this.box[i];
    const row = Math.floor(k / 3) + 1, col = (k % 3) - 1;
    const fx = Math.sin(L.yaw), fz = Math.cos(L.yaw), rx = -Math.cos(L.yaw), rz = Math.sin(L.yaw);
    return _slot.set(L.pos.x + o.x - fx * row * 180 + rx * col * 150, L.pos.y + 30 * row - (col !== 0 ? 30 : 0), L.pos.z + o.z - fz * row * 180 + rz * col * 150);
  }

  /** The raider: AI impostor bombers hold their box slot behind the leader. */
  private follow(i: number, dt: number): void {
    const L = this.leader!;
    const S = this.slotOf(i);
    const kk = Math.min(1, dt * 0.6);
    const fx = Math.sin(L.yaw), fz = Math.cos(L.yaw);
    this.ax[i] += (S.x - this.ax[i]) * kk + fx * this.v[i] * dt * 0.2;
    this.az[i] += (S.z - this.az[i]) * kk + fz * this.v[i] * dt * 0.2;
    this.ay[i] += (S.y - this.ay[i]) * kk;
    let d = L.yaw - this.hdg[i];
    d = Math.atan2(Math.sin(d), Math.cos(d));
    this.hdg[i] += d * kk;
  }

  /** The raider dropped: every AI bomber in the box opens up now. */
  dropAll(): number {
    let n = 0;
    const fall = simFallCached(SCFG.streamAlt, SCFG.streamV);
    for (let i = 0; i < this.n; i++) {
      const f = this.flags[i];
      if (!(f & F_ALIVE) || f & F_FALL || f & F_GONE || this.bombsLeft[i] === 0) continue;
      this.relNext[i] = this.t + Math.random() * 0.8;
      this.stick[i] = 1;
      n++;
    }
    return n;
  }

  private release(i: number, tf: number, xf: number): void {
    const ctx = this.ctx;
    const id = this.sky[i];
    const o = ctx.origin.offset;
    this.bombsLeft[i]--;
    this.bombsDropped++;
    this.relNext[i] = this.t + 0.45;
    if (id >= 0) {
      const p = ctx.skyTraffic?.byId(id);
      const w = ctx.weapons;
      if (p && w) {
        if (this.bombsLeft[i] === SCFG.bombs - 1) {
          try {
            p.visual.setControls({ aileron: 0, elevator: 0, rudder: 0, flaps: 0, gear: 0, bay: 1 });
          } catch {
            /* no bay */
          }
        }
        _p.copy(p.pos);
        _p.y -= 3.2;
        _v.set(0, -1, 0);
        w.spawnProjectile({ weapon: BOMB250.id, position: _p, dir: _v, inherit: p.vel, speed: 1, exclude: p.tracked.body ?? undefined });
        return;
      }
    }
    // impostor: the impact lands xf ahead after tf
    const fx = Math.sin(this.hdg[i]), fz = Math.cos(this.hdg[i]);
    const ix = this.ax[i] + fx * xf, iz = this.az[i] + fz * xf;
    // only within ~6 km of the camera: nobody sees the rest
    const cam = ctx.engine.camera.position;
    if ((ix - o.x - cam.x) ** 2 + (iz - o.z - cam.z) ** 2 < 6000 * 6000) this.carpet.push(ix, iz, this.t + tf);
  }

  private carpetStep(): void {
    const C = this.carpet;
    if (!C.length) return;
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    for (let k = 0; k < C.length; ) {
      if (C[k + 2] > this.t) {
        k += 3;
        continue;
      }
      const x = C[k] - o.x, z = C[k + 1] - o.z;
      C.splice(k, 3);
      let y = this.gy - 0;
      try {
        y = ctx.world.groundHeightAt(x, z);
      } catch {
        /* keep */
      }
      _p.set(x, y + 0.5, z);
      if (this.t - this.carpetShownT > 0.28) {
        this.carpetShownT = this.t;
        ctx.fx.blast?.({ position: _p, tier: 'medium', radius: BOMB250.hit.radius, impulse: 30, dp: BOMB250.hit.dp, source: 'searchlight.carpet' });
      } else {
        ctx.damage?.apply({ position: _p, radius: BOMB250.hit.radius, impulse: 25, kind: 'explosion', source: 'searchlight.carpet', damage: BOMB250.hit.dp });
      }
    }
  }

  private manage(realOk: boolean): void {
    const ctx = this.ctx;
    const st = ctx.skyTraffic;
    if (!st) return;
    const o = ctx.origin.offset;
    const cam = ctx.engine.camera.position;
    const cap = realOk ? (ctx.quality.isMobile || ctx.quality.level === 'low' ? SCFG.realLow : SCFG.real) : 0;
    const R = SCFG.realR;
    let real = 0;
    // demote the far ones
    for (let i = 0; i < this.n; i++) {
      const id = this.sky[i];
      if (id < 0 || this.flags[i] & F_FALL) continue;
      const d2 = (this.ax[i] - o.x - cam.x) ** 2 + (this.az[i] - o.z - cam.z) ** 2;
      if (d2 > R * R * 1.44 || cap === 0) {
        st.remove(id);
        this.skyIdx.delete(id);
        this.sky[i] = -1;
      } else real++;
    }
    // promote the nearest
    while (real < cap) {
      let best = -1, bd = R * R;
      for (let i = 0; i < this.n; i++) {
        const f = this.flags[i];
        if (!(f & F_ALIVE) || f & F_FALL || f & F_GONE || this.sky[i] >= 0) continue;
        const d2 = (this.ax[i] - o.x - cam.x) ** 2 + (this.az[i] - o.z - cam.z) ** 2;
        if (d2 < bd) {
          bd = d2;
          best = i;
        }
      }
      if (best < 0) break;
      const i = best;
      const sp = this.v[i];
      const pos = new THREE.Vector3(this.ax[i] - o.x, this.ay[i], this.az[i] - o.z);
      _e.set(0, this.hdg[i], 0);
      const quat = new THREE.Quaternion().setFromEuler(_e);
      const vel = new THREE.Vector3(Math.sin(this.hdg[i]) * sp, 0, Math.cos(this.hdg[i]) * sp);
      let id = -1;
      try {
        id = st.adopt({ type: 'bomber', pos, quat, vel });
      } catch {
        id = -1;
      }
      if (id < 0) break;
      this.sky[i] = id;
      this.skyIdx.set(id, i);
      st.control(id, this.ctrl);
      real++;
    }
  }

  /** skyTraffic.control: straight and level along the bomber's data heading (or the raider's box). */
  private fly(p: SkyPlane, b: RAPIER_T.RigidBody, dt: number): void {
    const i = this.skyIdx.get(p.id);
    if (i === undefined) {
      kinematicStep(p, b, 0, b.translation(_bt).y, p.speed || SCFG.streamV, dt, 4, 0);
      return;
    }
    let turn = this.hdg[i] - p.yaw;
    turn = Math.atan2(Math.sin(turn), Math.cos(turn)) * 0.8;
    let alt = this.ay[i];
    if (this.leader && this.inBox[i]) {
      // close on the box slot behind the raider
      const o = this.ctx.origin.offset;
      const t = b.translation(_bt);
      const S = this.slotOf(i);
      const ex = S.x - o.x - t.x, ez = S.z - o.z - t.z;
      const want = Math.atan2(ex, ez);
      let d = want - p.yaw;
      d = Math.atan2(Math.sin(d), Math.cos(d));
      turn = THREE.MathUtils.clamp(d * 0.5, -0.12, 0.12);
      alt = S.y;
      // catch up / hold back along the leader's heading
      const fwd = ex * Math.sin(this.leader.yaw) + ez * Math.cos(this.leader.yaw);
      this.v[i] = THREE.MathUtils.clamp(SCFG.streamV + fwd * 0.15, SCFG.streamV * 0.7, SCFG.streamV * 1.6);
    }
    kinematicStep(p, b, THREE.MathUtils.clamp(turn, -0.12, 0.12), alt, this.v[i], dt, 6, 0);
  }

  private render(dt: number, spr: Sprites): void {
    const m = this.mesh;
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const cam = ctx.engine.camera.position;
    let k = 0;
    for (let i = 0; i < this.n; i++) {
      const f = this.flags[i];
      if (!(f & F_ALIVE) || f & F_GONE) continue;
      const x = this.ax[i] - o.x, y = this.ay[i], z = this.az[i] - o.z;
      if (f & F_FALL) {
        // fire + smoke at the wreck (real or impostor)
        const ft = this.sky[i] >= 0 ? 1 : this.fallT[i];
        const sq = squashPoint(cam, x, y, z, _p);
        spr.glow(_p.x, _p.y, _p.z, (22 + 6 * Math.sin(this.t * 13 + i)) * sq, 3.2, 1.5, 0.4, 0.9);
        if (Math.random() < dt * 12) spr.smoke(_p.x, _p.y + 6 * sq, _p.z, 30 * sq, 0.06, 0.05, 0.05, 0.7, Math.random());
        void ft;
      }
      if (this.sky[i] >= 0 || !m) continue;
      const sq = squashPoint(cam, x, y, z, _p);
      const d = Math.sqrt((x - cam.x) ** 2 + (y - cam.y) ** 2 + (z - cam.z) ** 2);
      const grow = 1 + THREE.MathUtils.clamp((d - 3000) / 7000, 0, 1) * 1.6;
      const pitch = f & F_FALL ? Math.atan2(this.vy[i], this.v[i]) : 0;
      _e.set(-pitch, this.hdg[i], this.roll[i]);
      _q.setFromEuler(_e);
      _s.setScalar(sq * grow);
      _m.compose(_p, _q, _s);
      m.setMatrixAt(k++, _m);
    }
    if (m) {
      m.count = k;
      if (k) m.instanceMatrix.needsUpdate = true;
    }
  }

  dispose(): void {
    this.clear();
    if (this.mesh) {
      this.mesh.removeFromParent();
      this.mesh.geometry.dispose();
    }
  }
}

let fallCache: { h: number; v: number; tf: number; xf: number } | null = null;
function simFallCached(h: number, v: number): { tf: number; xf: number } {
  if (!fallCache || fallCache.h !== h || fallCache.v !== v) {
    const r = simFall(h, v, BOMB250.projectile.drag ?? 0.012);
    fallCache = { h, v, tf: r.tf, xf: r.xf };
  }
  return fallCache;
}
