import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import { InstancedPool } from '../../core/InstancedPool';
import { prewarm } from '../../core/warm';
import { sharedStandard } from '../../core/materials';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { hash2 } from '../../terrain/gen/noise';
import type { DestructibleHandle } from '../damage/types';
import { GL, SG, STRIP_U } from './geo';
import { GIANT, TOWERS } from './layout';
import { STRIP } from './config';
import type { Strip, StripPart } from './Strip';

/**
 * T5-N04 · The One-Armed Giant: three 24 m reels (ONE instanced draw, a symbol atlas drawn in code), a 40 m lever on
 * the sidewalk (kinematic arm, a fast car / a punch / 🎰 SPIN pulls it) and the payout: 2,000 gold coins from the
 * tower's mouth (ONE InstancedPool of analytic particles: ballistic, bouncing on the deck plane, kicked by your car,
 * fading after 90 s), roof fireworks, a gold sky beam. Lose: three skulls (1 in 12) snap the lever arm off.
 */

const SYMBOLS = ['cherry', 'bell', 'bar', 'seven', 'diamond', 'star', 'lemon', 'skull'] as const;
const CHERRY = 0;
const SKULL = 7;
const UP = new THREE.Vector3(0, 1, 0);
const ZAX = new THREE.Vector3(0, 0, 1);
const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _s = new THREE.Vector3();
const _e = new THREE.Euler();
const _one = new THREE.Vector3(1, 1, 1);

let atlas: THREE.CanvasTexture | null = null;
let atlasUsers = 0;

/** 8 symbols round the drum (u = around): each drawn rotated so it reads upright on the turning face. */
function makeAtlas(): THREE.CanvasTexture {
  const W = 2048, H = 256, C = W / 8;
  const cv = document.createElement('canvas');
  cv.width = W;
  cv.height = H;
  const g = cv.getContext('2d')!;
  for (let k = 0; k < 8; k++) {
    g.save();
    g.fillStyle = k % 2 ? '#fff8ea' : '#fffdf6';
    g.fillRect(k * C, 0, C, H);
    g.translate(k * C + C / 2, H / 2);
    g.rotate(Math.PI / 2); // canvas x runs round the drum (screen up on the front face), canvas y along its axis (screen right)
    const s = SYMBOLS[k];
    g.lineWidth = 8;
    if (s === 'cherry') {
      g.strokeStyle = '#2f8a3a';
      g.beginPath();
      g.moveTo(-40, 30);
      g.quadraticCurveTo(-10, -40, 20, -80);
      g.moveTo(40, 30);
      g.quadraticCurveTo(30, -30, 20, -80);
      g.stroke();
      g.fillStyle = '#e3122b';
      for (const x of [-40, 40]) {
        g.beginPath();
        g.arc(x, 50, 36, 0, Math.PI * 2);
        g.fill();
      }
    } else if (s === 'bell') {
      g.fillStyle = '#f5b919';
      g.beginPath();
      g.moveTo(-70, 50);
      g.quadraticCurveTo(-60, -80, 0, -85);
      g.quadraticCurveTo(60, -80, 70, 50);
      g.closePath();
      g.fill();
      g.beginPath();
      g.arc(0, 62, 16, 0, Math.PI * 2);
      g.fill();
    } else if (s === 'bar' || s === 'seven') {
      g.fillStyle = s === 'bar' ? '#111' : '#e3122b';
      g.font = `900 ${s === 'bar' ? 70 : 170}px Arial, sans-serif`;
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      if (s === 'bar') {
        g.fillRect(-95, -45, 190, 90);
        g.fillStyle = '#fff';
      }
      g.fillText(s === 'bar' ? 'BAR' : '7', 0, 6);
    } else if (s === 'diamond') {
      g.fillStyle = '#29c8e6';
      g.beginPath();
      g.moveTo(0, -90);
      g.lineTo(70, 0);
      g.lineTo(0, 90);
      g.lineTo(-70, 0);
      g.closePath();
      g.fill();
    } else if (s === 'star') {
      g.fillStyle = '#ffbf1f';
      g.beginPath();
      for (let i = 0; i < 10; i++) {
        const a = -Math.PI / 2 + (i / 10) * Math.PI * 2, r = i % 2 ? 38 : 92;
        g.lineTo(Math.cos(a) * r, Math.sin(a) * r);
      }
      g.closePath();
      g.fill();
    } else if (s === 'lemon') {
      g.fillStyle = '#ffe23a';
      g.beginPath();
      g.ellipse(0, 0, 85, 60, 0, 0, Math.PI * 2);
      g.fill();
    } else {
      g.fillStyle = '#f4f0e6';
      g.beginPath();
      g.arc(0, -15, 70, 0, Math.PI * 2);
      g.fill();
      g.fillRect(-40, 30, 80, 45);
      g.fillStyle = '#111';
      for (const x of [-28, 28]) {
        g.beginPath();
        g.arc(x, -15, 18, 0, Math.PI * 2);
        g.fill();
      }
      g.fillRect(-4, 10, 8, 18);
    }
    g.restore();
    g.fillStyle = 'rgba(0,0,0,0.25)';
    g.fillRect(k * C, 0, 4, H);
  }
  const t = new THREE.CanvasTexture(cv);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 4;
  return t;
}

interface Reel {
  ang: number;
  /** spin state: 0 idle · 1 spinning · 2 easing to the stop */
  st: number;
  w: number;
  a0: number;
  a1: number;
  t0: number;
  dur: number;
  stopAt: number;
  result: number;
  lastTick: number;
}

export class SlotMachine implements StripPart {
  private s!: Strip;
  private reels: Reel[] = [];
  private reelMesh: THREE.InstancedMesh | null = null;
  private reelMat: THREE.MeshStandardMaterial | null = null;
  private leverGeo: number;
  private leverId = -1;
  private lever: RAPIER_T.RigidBody | null = null;
  private leverDmg: DestructibleHandle | null = null;
  private leverAng = 0;
  /** lever pull clock (−1 = idle) */
  private pullT = -1;
  private armGone = false;
  private t = 0;
  private pulls = 0;
  private forced: 'win' | null = null;
  phase: 'idle' | 'spinning' | 'win' | 'lose' | 'skulls' = 'idle';
  private phaseT = 0;
  private spill = 0;
  private spillT = 0;
  // coins (LOCAL, analytic)
  private pool: InstancedPool | null = null;
  private cap = 0;
  private n = 0;
  private cx = new Float32Array(0);
  private cy = new Float32Array(0);
  private cz = new Float32Array(0);
  private vx = new Float32Array(0);
  private vy = new Float32Array(0);
  private vz = new Float32Array(0);
  private rx = new Float32Array(0);
  private rz = new Float32Array(0);
  private age = new Float32Array(0);
  private rest = new Uint8Array(0);
  private slot = new Int32Array(0);
  private shimmerT = 0;
  private coinGeo: THREE.BufferGeometry | null = null;

  constructor(s: Strip) {
    this.leverGeo = s.extraGeos.push(() => leverGeometry()) - 1;
  }

  get live(): number {
    return this.n;
  }

  private get tower() {
    return TOWERS[GIANT.tower];
  }

  /** Tower frame → strip frame (x, z) of the giant (east tower: turned by π). */
  private tw(x: number, y: number, z: number, out: THREE.Vector3): THREE.Vector3 {
    const t = this.tower;
    const yaw = t.x < 0 ? 0 : Math.PI;
    const c = Math.cos(yaw), sn = Math.sin(yaw);
    return out.set(t.x + x * c + z * sn, this.s.dy(t.z) - 1 + y, t.z - x * sn + z * c);
  }

  addStatic(g: SG, s: Strip): void {
    // the lever housing on the sidewalk (chrome drum + red cap)
    const L = GIANT.lever;
    const y = s.dy(L.z);
    g.boxMM(L.x - 3, y, L.z - 3.5, L.x + 3, y + 5, L.z + 3.5, 0xd9dee4, GL.chrome);
    g.boxMM(L.x - 3.2, y + 5, L.z - 3.7, L.x + 3.2, y + 5.6, L.z + 3.7, 0xe2251f, GL.plain);
    g.boxMM(L.x - 3.25, y + 1.5, L.z - 3.75, L.x + 3.25, y + 2.2, L.z + 3.75, 0xffe39a, GL.bulbs);
  }

  *build(s: Strip): Generator<void, void, void> {
    this.s = s;
    const ctx = s.ctx;
    // reels
    if (!atlas) atlas = makeAtlas();
    atlasUsers++;
    const t = this.tower;
    const g = new THREE.CylinderGeometry(GIANT.reelR, GIANT.reelR, GIANT.reelW, 40, 1, true).rotateX(Math.PI / 2);
    const mat = new THREE.MeshStandardMaterial({ map: atlas, emissiveMap: atlas, emissive: 0xffffff, emissiveIntensity: 0.3, roughness: 0.35, metalness: 0.05 });
    mat.name = 'strip.reels';
    this.reelMat = mat;
    const rm = new THREE.InstancedMesh(g, mat, 3);
    rm.name = 'strip-reels';
    rm.userData.owner = 'strip';
    rm.frustumCulled = false;
    rm.visible = false;
    s.root.add(rm);
    s.nearObjects.push(rm);
    this.reelMesh = rm;
    for (let k = 0; k < 3; k++) {
      const res = (k * 3 + 1) % 8;
      this.reels.push({ ang: this.angleFor(res), st: 0, w: 0, a0: 0, a1: 0, t0: 0, dur: 0, stopAt: 0, result: res, lastTick: 0 });
    }
    this.poseReels();
    void t;
    yield;
    // lever arm (batch instance) + its kinematic body + D01 handle on the housing
    this.leverId = s.extraIds[this.leverGeo];
    this.poseLever();
    const L = GIANT.lever;
    try {
      const w = ctx.physics.world;
      const p = s.local(L.x, s.dy(L.z) + 5, L.z, _p);
      this.leverQuat(0, _q);
      const body = w.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(p.x, p.y, p.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }));
      const c = w.createCollider(RAPIER.ColliderDesc.capsule(L.len / 2 - 2, 1.2).setTranslation(0, L.len / 2, 0).setCollisionGroups(groups(G.WORLD, G.ALL)), body);
      ctx.physics.tag(c, { kind: 'staticProp', material: 'metal' });
      const k = w.createCollider(RAPIER.ColliderDesc.ball(GIANT.lever.knob).setTranslation(0, L.len, 0).setCollisionGroups(groups(G.WORLD, G.ALL)), body);
      ctx.physics.tag(k, { kind: 'staticProp', material: 'metal' });
      this.lever = body;
      const hc = s.boxCollider(L.x, s.dy(L.z) + 2.8, L.z, 3, 2.8, 3.5, 0, 0, 'staticProp', 'metal');
      if (ctx.damage) {
        this.leverDmg = ctx.damage.register({
          kind: 'prop', material: 'metal', center: s.local(L.x, s.dy(L.z) + 3, L.z, new THREE.Vector3()), half: new THREE.Vector3(3.5, 3, 4), hp: Infinity, owner: this,
          onHit: (_h, hit) => {
            if (hit.amount > 120 && hit.input.sourceRef !== this) this.pull(null);
          },
        });
        if (hc >= 0) this.leverDmg.bindCollider(hc);
        this.leverDmg.bindCollider(c.handle);
      }
    } catch (err) {
      reportError('[strip] lever failed', err);
    }
    yield;
    // coins
    const phone = ctx.quality.level === 'low';
    this.cap = phone ? 900 : 2500;
    const cg = new THREE.CylinderGeometry(0.42, 0.42, 0.09, phone ? 6 : 8);
    this.coinGeo = cg;
    const cm = sharedStandard({ color: 0xffc94a, metalness: 1, roughness: 0.28 });
    this.pool = new InstancedPool({ owner: 'strip', geometry: cg, material: cm, capacity: this.cap, maxDistance: 600, castShadow: false, name: 'strip-coins', ctx });
    ctx.engine.scene.add(this.pool.object);
    try {
      void prewarm(ctx, this.pool.object);
    } catch {
      /* best effort */
    }
    const C = this.cap;
    this.cx = new Float32Array(C);
    this.cy = new Float32Array(C);
    this.cz = new Float32Array(C);
    this.vx = new Float32Array(C);
    this.vy = new Float32Array(C);
    this.vz = new Float32Array(C);
    this.rx = new Float32Array(C);
    this.rz = new Float32Array(C);
    this.age = new Float32Array(C);
    this.rest = new Uint8Array(C);
    this.slot = new Int32Array(C);
  }

  // ─────────────────────────────── reels ───────────────────────────────
  /** Drum angle that shows symbol k at the front (see makeAtlas: u around, the front is u = 0.25 − φ / 2π). */
  private angleFor(k: number): number {
    return Math.PI * 2 * (0.25 - (k + 0.5) / 8);
  }

  private poseReels(): void {
    const rm = this.reelMesh;
    const s = this.s;
    if (!rm || !s) return;
    const t = this.tower;
    const yaw = t.x < 0 ? 0 : Math.PI;
    for (let k = 0; k < 3; k++) {
      this.tw(t.hx - 13, GIANT.reelY, GIANT.reelZ[k], _v);
      s.rel(_v.x, _v.y, _v.z, _p);
      _q.setFromAxisAngle(UP, s.f.yaw + yaw).multiply(_q2.setFromAxisAngle(ZAX, this.reels[k].ang));
      rm.setMatrixAt(k, _m.compose(_p, _q, _one));
    }
    rm.instanceMatrix.needsUpdate = true;
  }

  /** Pull the lever: spin (forced: 'win' = cherry × 3). */
  pull(forced: 'win' | null): string {
    const s = this.s;
    if (!s || !this.reelMesh) return 'error: the One-Armed Giant is not built yet';
    if (!this.reelsAlive()) return 'error: the One-Armed Giant is down (strip reset)';
    if (this.phase === 'spinning') {
      if (forced) this.forced = forced;
      return '🎰 the reels are already spinning';
    }
    this.pulls++;
    this.forced = forced;
    this.phase = 'spinning';
    this.phaseT = 0;
    if (!this.armGone) this.pullT = 0;
    // outcome (seeded per pull)
    const u = hash2(s.f.seed, this.pulls, 7, 9917);
    let res: number[];
    if (forced === 'win' || u < STRIP.winChance) res = [CHERRY, CHERRY, CHERRY];
    else if (u < STRIP.winChance + STRIP.skullChance) res = [SKULL, SKULL, SKULL];
    else {
      const a = Math.floor(hash2(s.f.seed, this.pulls, 8, 9918) * 7) + 0;
      res = [a, (a + 1 + Math.floor(hash2(s.f.seed, this.pulls, 9, 9919) * 6)) % 8, (a + 3) % 8];
      if (res[1] === SKULL && res[2] === SKULL) res[2] = 2;
    }
    const stops = [4.0, 4.8, 5.6];
    for (let k = 0; k < 3; k++) {
      const r = this.reels[k];
      r.st = 1;
      r.w = 9 + k * 0.7;
      r.result = res[k];
      r.stopAt = stops[k];
    }
    s.ctx.events.emit('toast', { text: '🎰 The One-Armed Giant is spinning…' });
    return `🎰 ${s.name}: the lever is pulled, three 24 m reels spin for ~6 s${forced ? ' (a win is coming: cherry, cherry, cherry)' : ' (1 in 6 wins)'}`;
  }

  private reelsAlive(): boolean {
    const T = this.s.towers[GIANT.tower];
    if (!T?.h) return true;
    // the band carrying the reels (the one whose box holds reelY)
    for (let k = 0; k < T.bands.length; k++) {
      const b = T.bands[k];
      if (Math.abs(b.cy - GIANT.reelY) <= b.hy + 0.01) return T.h.alive(k);
    }
    return !T.h.broken;
  }

  private stepReels(dt: number): void {
    if (this.phase !== 'spinning') return;
    this.phaseT += dt;
    const s = this.s;
    const pos = this.tw(this.tower.hx, GIANT.reelY, 0, _v);
    const lp = s.local(pos.x, pos.y, pos.z, _p);
    let done = 0;
    for (let k = 0; k < 3; k++) {
      const r = this.reels[k];
      if (r.st === 1) {
        // forced win can still arrive while spinning
        if (this.forced === 'win') r.result = CHERRY;
        if (this.phaseT >= r.stopAt - 1.2) {
          r.st = 2;
          r.t0 = this.phaseT;
          r.dur = 1.2;
          r.a0 = r.ang;
          const target = this.angleFor(r.result);
          const min = r.ang + r.w * r.dur * 0.45;
          let a1 = target + Math.PI * 2 * Math.ceil((min - target) / (Math.PI * 2));
          if (a1 < min) a1 += Math.PI * 2;
          r.a1 = a1;
        } else r.ang += r.w * dt;
      }
      if (r.st === 2) {
        const u = Math.min(1, (this.phaseT - r.t0) / r.dur);
        // cubic Hermite: start speed w, end speed 0
        const h00 = 2 * u * u * u - 3 * u * u + 1, h10 = u * u * u - 2 * u * u + u, h01 = -2 * u * u * u + 3 * u * u;
        r.ang = h00 * r.a0 + h10 * r.dur * r.w + h01 * r.a1;
        if (u >= 1) {
          r.ang = r.a1;
          r.st = 0;
          s.sound?.thunk(lp);
          s.ctx.cameraRig.shake(0.15, 0.25);
        }
      }
      // a clack every symbol that passes the front
      const tick = Math.floor(r.ang / ((Math.PI * 2) / 8));
      if (tick !== r.lastTick) {
        r.lastTick = tick;
        if (r.st !== 0 && k === 0) s.sound?.clack(lp);
      }
      if (r.st === 0) done++;
    }
    this.poseReels();
    if (done === 3) this.payout();
  }

  private payout(): void {
    const s = this.s;
    const ctx = s.ctx;
    const res = this.reels.map((r) => r.result);
    const pos = this.tw(this.tower.hx, GIANT.reelY, 0, _v);
    const lp = s.local(pos.x, pos.y, pos.z, new THREE.Vector3());
    if (res[0] === CHERRY && res[1] === CHERRY && res[2] === CHERRY) {
      this.phase = 'win';
      this.spill = s.ctx.quality.level === 'low' ? STRIP.coinsPhone : STRIP.coins;
      this.spillT = 0;
      s.far?.gold(30);
      STRIP_U.uGold.value = 1;
      s.sound?.fanfare(lp);
      s.show?.fireworks(24, 6);
      s.crowds?.cheer(lp, 8);
      ctx.events.emit('bigMoment', { position: lp.clone(), score: 1.6, kind: 'strip.jackpot', radius: 70 });
      ctx.events.emit('toast', { text: '🍒🍒🍒 JACKPOT! The One-Armed Giant pays out' });
      ctx.events.emit('strip.jackpot', { strip: s.key, win: true });
      ctx.cameraRig.shake(0.3, 1.2);
    } else if (res[0] === SKULL && res[1] === SKULL && res[2] === SKULL) {
      this.phase = 'skulls';
      s.sound?.sadHorn(lp);
      this.snapArm();
      ctx.events.emit('toast', { text: '💀💀💀 Three skulls: the lever snaps off' });
      ctx.events.emit('strip.jackpot', { strip: s.key, win: false });
    } else {
      this.phase = 'lose';
      s.sound?.sadHorn(lp);
      ctx.events.emit('toast', { text: `🎰 ${res.map((r) => SYMBOLS[r]).join(' · ')}: no luck` });
      ctx.events.emit('strip.jackpot', { strip: s.key, win: false });
    }
    this.forced = null;
    this.phaseT = 0;
  }

  // ─────────────────────────────── lever ───────────────────────────────
  private leverQuat(ang: number, out: THREE.Quaternion): THREE.Quaternion {
    // the arm leans 8° toward the tower at rest; a pull swings it over the boulevard (about the strip Z axis)
    out.setFromAxisAngle(UP, this.s.f.yaw);
    return out.multiply(_q2.setFromAxisAngle(ZAX, ang - 0.14));
  }

  private poseLever(): void {
    const s = this.s;
    const b = s.batch;
    if (!b || this.leverId < 0) return;
    if (this.armGone) {
      b.setVisibleAt(this.leverId, false);
      return;
    }
    const L = GIANT.lever;
    s.rel(L.x, s.dy(L.z) + 5, L.z, _p);
    this.leverQuat(this.leverAng, _q);
    b.setMatrixAt(this.leverId, _m.compose(_p, _q, _one));
    b.setVisibleAt(this.leverId, true);
  }

  private snapArm(): void {
    if (this.armGone) return;
    const s = this.s;
    const ctx = s.ctx;
    this.armGone = true;
    const L = GIANT.lever;
    const p = s.local(L.x - 6, s.dy(L.z) + 26, L.z, new THREE.Vector3());
    try {
      ctx.damage?.debris.burst(p, { count: 10, size: 1.6, look: 'metal', color: 0xd9dee4, speed: 10 });
      ctx.fx.sparks(p, _v.set(0, 1, 0), 1.5);
    } catch {
      /* fx */
    }
    if (this.lever) {
      try {
        this.lever.setEnabled(false);
      } catch {
        /* gone */
      }
    }
    this.poseLever();
  }

  // ─────────────────────────────── coins ───────────────────────────────
  private spawnCoin(): void {
    if (this.n >= this.cap || !this.pool) return;
    const s = this.s;
    const t = this.tower;
    const i = this.n;
    const z = (Math.random() * 2 - 1) * 14;
    this.tw(t.hx + 10, GIANT.mouthY + 1.5, z, _v);
    s.local(_v.x, _v.y, _v.z, _p);
    // out of the mouth toward the boulevard in a 30° cone
    const sp = 7 + Math.random() * 9;
    const a = (Math.random() * 2 - 1) * 0.5, up = 0.15 + Math.random() * 0.45;
    const yaw = s.f.yaw + (t.x < 0 ? 0 : Math.PI);
    const dx = Math.cos(a), dz = Math.sin(a);
    const lx = dx * Math.cos(yaw) + dz * Math.sin(yaw), lz = -dx * Math.sin(yaw) + dz * Math.cos(yaw);
    this.cx[i] = _p.x;
    this.cy[i] = _p.y;
    this.cz[i] = _p.z;
    this.vx[i] = lx * sp;
    this.vy[i] = up * sp;
    this.vz[i] = lz * sp;
    this.rx[i] = Math.random() * 6;
    this.rz[i] = Math.random() * 6;
    this.age[i] = 0;
    this.rest[i] = 0;
    this.coinMatrix(i, 1);
    const slot = this.pool.add(_m);
    if (slot < 0) return;
    this.slot[i] = slot;
    this.n++;
  }

  private coinMatrix(i: number, scale: number): THREE.Matrix4 {
    _e.set(this.rx[i], 0, this.rz[i]);
    _q.setFromEuler(_e);
    return _m.compose(_p.set(this.cx[i], this.cy[i], this.cz[i]), _q, _s.set(scale, scale, scale));
  }

  private removeCoin(i: number): void {
    const last = this.n - 1;
    this.pool?.remove(this.slot[i]);
    if (i !== last) {
      this.cx[i] = this.cx[last];
      this.cy[i] = this.cy[last];
      this.cz[i] = this.cz[last];
      this.vx[i] = this.vx[last];
      this.vy[i] = this.vy[last];
      this.vz[i] = this.vz[last];
      this.rx[i] = this.rx[last];
      this.rz[i] = this.rz[last];
      this.age[i] = this.age[last];
      this.rest[i] = this.rest[last];
      this.slot[i] = this.slot[last];
    }
    this.n--;
  }

  /** Deck height (LOCAL y) under a LOCAL x / z. */
  private ground(x: number, z: number): number {
    const s = this.s;
    const dx = x - s.root.position.x, dz = z - s.root.position.z;
    const sz = dx * s.f.sn + dz * s.f.cs;
    return s.root.position.y + s.dy(sz) + 0.16;
  }

  private stepCoins(dt: number): void {
    const s = this.s;
    const ctx = s.ctx;
    if (!this.pool) return;
    // the car kicks coins within 4 m
    let kx = 0, kz = 0, kvx = 0, kvz = 0, kick = false;
    if (ctx.game.mode === 'car' && ctx.vehicle.active && Math.abs(ctx.vehicle.state.speed) > 3) {
      const st = ctx.vehicle.state;
      kx = st.position.x;
      kz = st.position.z;
      kvx = st.velocity.x;
      kvz = st.velocity.z;
      kick = true;
    }
    const life = STRIP.coinLife;
    let kicked = 0;
    for (let i = this.n - 1; i >= 0; i--) {
      this.age[i] += dt;
      if (this.age[i] > life) {
        this.removeCoin(i);
        continue;
      }
      if (kick) {
        const dx = this.cx[i] - kx, dz = this.cz[i] - kz;
        if (dx * dx + dz * dz < 16) {
          this.vx[i] = kvx * 0.7 + dx * 2;
          this.vz[i] = kvz * 0.7 + dz * 2;
          this.vy[i] = 3 + Math.random() * 5;
          this.rest[i] = 0;
          kicked++;
        }
      }
      const fade = this.age[i] > life - 2 ? (life - this.age[i]) / 2 : 1;
      if (this.rest[i]) {
        if (fade < 1) this.pool.set(this.slot[i], this.coinMatrix(i, fade));
        continue;
      }
      this.vy[i] -= 9.81 * dt;
      this.cx[i] += this.vx[i] * dt;
      this.cy[i] += this.vy[i] * dt;
      this.cz[i] += this.vz[i] * dt;
      this.rx[i] += dt * 9;
      this.rz[i] += dt * 5;
      const gy = this.ground(this.cx[i], this.cz[i]);
      if (this.cy[i] < gy) {
        this.cy[i] = gy;
        if (this.vy[i] < -1.5) {
          this.vy[i] *= -0.32;
          this.vx[i] *= 0.6;
          this.vz[i] *= 0.6;
        } else {
          // settle flat (heads or tails)
          this.vx[i] = this.vy[i] = this.vz[i] = 0;
          this.rx[i] = Math.random() < 0.5 ? 0 : Math.PI;
          this.rz[i] = 0;
          this.rest[i] = 1;
        }
      }
      this.pool.set(this.slot[i], this.coinMatrix(i, fade));
    }
    if (kicked) {
      this.shimmerT -= dt;
      if (this.shimmerT <= 0) {
        this.shimmerT = 0.12;
        s.sound?.coins(_p.set(kx, ctx.vehicle.state.position.y, kz), kicked);
      }
    }
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  fixed(dt: number): void {
    const s = this.s;
    if (!s) return;
    // lever swing: down 0.5 s, back 1.5 s
    if (this.pullT >= 0) {
      this.pullT += dt;
      const T = this.pullT;
      this.leverAng = T < 0.5 ? 1.15 * Math.sin((T / 0.5) * (Math.PI / 2)) : T < 2 ? 1.15 * (1 - (T - 0.5) / 1.5) ** 2 : 0;
      if (T >= 2) this.pullT = -1;
      if (this.lever) {
        try {
          this.lever.setNextKinematicRotation(this.leverQuat(this.leverAng, _q));
        } catch {
          /* gone */
        }
      }
    }
  }

  update(dt: number): void {
    const s = this.s;
    if (!s || !this.reelMesh) return;
    this.t += dt;
    const night = Math.min(1, Math.max(0, GLOBAL_UNIFORMS.uNight.value));
    if (this.reelMat) this.reelMat.emissiveIntensity = 0.25 + 1.1 * night;
    STRIP_U.uGold.value = Math.max(0, STRIP_U.uGold.value - dt / 30);
    this.stepReels(dt);
    if (this.pullT >= 0) this.poseLever();
    // payout: coins pour for ~4 s
    if (this.spill > 0) {
      this.spillT += dt;
      const per = Math.min(this.spill, Math.ceil((this.phase === 'win' ? 520 : 0) * dt));
      for (let k = 0; k < per; k++) this.spawnCoin();
      this.spill -= per;
      if (this.spillT > 8) this.spill = 0;
    }
    if (this.n) this.stepCoins(dt);
    // the reels go with their band
    const alive = this.reelsAlive();
    if (this.reelMesh.visible !== (alive && s.isNear)) this.reelMesh.visible = alive && s.isNear;
    // a fast car into the lever housing pulls it
    const ctx = s.ctx;
    if (ctx.game.mode === 'car' && ctx.vehicle.active && this.phase !== 'spinning') {
      const st = ctx.vehicle.state;
      if (Math.abs(st.speed) > STRIP.leverSpeed) {
        s.toStrip(st.position, _v);
        const L = GIANT.lever;
        if (Math.abs(_v.x - L.x) < 6 && Math.abs(_v.z - L.z) < 6.5) this.pull(null);
      }
    }
  }

  /** Within the context-button reach of the lever? */
  get inReach(): boolean {
    const s = this.s;
    if (!s || !this.reelMesh || this.phase === 'spinning' || !this.reelsAlive()) return false;
    const L = GIANT.lever;
    const dx = s.fx - L.x, dz = s.fz - L.z;
    return dx * dx + dz * dz < STRIP.leverReach * STRIP.leverReach;
  }

  shift(dx: number, dz: number): void {
    for (let i = 0; i < this.n; i++) {
      this.cx[i] -= dx;
      this.cz[i] -= dz;
    }
  }

  reset(): void {
    while (this.n) this.removeCoin(this.n - 1);
    this.spill = 0;
    this.phase = 'idle';
    this.forced = null;
    for (const r of this.reels) r.st = 0;
    if (this.armGone) {
      this.armGone = false;
      try {
        this.lever?.setEnabled(true);
      } catch {
        /* gone */
      }
      this.poseLever();
    }
  }

  dispose(): void {
    const s = this.s;
    if (!s) return;
    if (this.lever) {
      try {
        s.ctx.physics.world.removeRigidBody(this.lever);
      } catch {
        /* gone */
      }
    }
    this.lever = null;
    try {
      this.leverDmg?.unregister();
    } catch {
      /* D01 gone */
    }
    this.reelMesh?.geometry.dispose();
    this.reelMesh?.dispose();
    this.reelMat?.dispose();
    if (this.reelMesh && --atlasUsers <= 0 && atlas) {
      atlas.dispose();
      atlas = null;
      atlasUsers = 0;
    }
    if (this.pool) {
      this.pool.object.removeFromParent();
      this.pool.dispose();
      this.coinGeo?.dispose();
    }
  }
}

/** Lever arm (pivot at the origin, up +Y): chrome rod, a red knob. */
function leverGeometry(): THREE.BufferGeometry {
  const g = new SG();
  const L = GIANT.lever;
  g.cyl(0, 0, 0, 1.1, 0.9, L.len - L.knob, 10, 0xd9dee4, GL.chrome, false);
  g.sphere(0, L.len, 0, L.knob, 16, 0xe2251f, GL.neon);
  g.cyl(0, -0.5, 0, 2.4, 2.4, 1.5, 12, 0x9aa1ab, GL.chrome, true);
  return g.build();
}
