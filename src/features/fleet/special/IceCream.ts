import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { CONFIG } from '../../../config';
import type { GameContext } from '../../../game/contracts';
import { lathe } from '../../../world/props/GeoBuilder';
import { GenVisual } from '../GenVisual';
import { PART, type SpecialHook } from '../types';
import { audioOut, glide } from './audio';

/**
 * V02 · Ice-cream van (Vesta Scoop). It plays an (original) music-box jingle while you drive it, and the nearest
 * spawned one plays it too as you pass by. Blow it up: the **sprinkle bomb**. A pastel cloud, 160+ sprinkles and
 * spinning waffle cones rain down (instanced, 3 draw calls while they live), the giant roof cone breaks into D01 candy
 * chunks and the jingle winds down like a dying music box.
 */

// ── the jingle: [midi note, eighths] (0 = rest). An original tune. ──
const MELODY: [number, number][] = [
  [76, 1], [79, 1], [84, 1], [79, 1], [81, 2], [79, 1], [76, 1],
  [74, 1], [76, 1], [79, 1], [76, 1], [72, 3], [0, 1],
  [76, 1], [79, 1], [84, 1], [86, 1], [88, 2], [86, 1], [84, 1],
  [81, 1], [79, 1], [77, 1], [74, 1], [72, 3], [0, 3],
];
const EIGHTH = 0.17;
const midi = (n: number) => 440 * Math.pow(2, (n - 69) / 12);

export class Jingle {
  private ac: AudioContext | null = null;
  private out: GainNode | null = null;
  private i = 0;
  private next = 0;
  private quietT = 0;

  constructor(private readonly ctx: GameContext) {}

  /** Every frame: gain 0 = fade out. */
  set(gain: number, dt: number): void {
    const o = audioOut(this.ctx);
    if (!o) {
      this.teardown();
      return;
    }
    if (gain <= 0.002) {
      if (this.out) {
        glide(this.out.gain, 0, o.ac, 0.1);
        this.quietT += dt;
        if (this.quietT > 1.2) this.teardown();
      }
      return;
    }
    this.quietT = 0;
    if (!this.out || this.ac !== o.ac) {
      this.teardown();
      this.ac = o.ac;
      this.out = o.ac.createGain();
      this.out.gain.value = 0;
      this.out.connect(o.dest);
      this.next = o.ac.currentTime + 0.05;
    }
    glide(this.out.gain, gain, o.ac, 0.08);
    const ac = o.ac;
    if (this.next < ac.currentTime) this.next = ac.currentTime + 0.02;
    while (this.next < ac.currentTime + 0.25) {
      const [n, len] = MELODY[this.i];
      this.i = (this.i + 1) % MELODY.length;
      if (n > 0) this.note(midi(n), this.next, 0.32, 0.9);
      this.next += len * EIGHTH;
    }
  }

  /** One music-box note: a sine + a bell partial, fast attack, ringing decay (optional pitch drop). */
  private note(f: number, t: number, vol: number, decay: number, drop = 1): void {
    const ac = this.ac!;
    const out = this.out!;
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(vol, t + 0.006);
    g.gain.exponentialRampToValueAtTime(0.0006, t + decay);
    g.connect(out);
    const a = ac.createOscillator();
    a.type = 'sine';
    a.frequency.setValueAtTime(f, t);
    const b = ac.createOscillator();
    b.type = 'triangle';
    b.frequency.setValueAtTime(f * 3.01, t);
    const gb = ac.createGain();
    gb.gain.value = 0.18;
    if (drop !== 1) {
      a.frequency.exponentialRampToValueAtTime(f * drop, t + decay);
      b.frequency.exponentialRampToValueAtTime(f * 3.01 * drop, t + decay);
    }
    a.connect(g);
    b.connect(gb).connect(g);
    a.start(t);
    b.start(t);
    a.stop(t + decay + 0.05);
    b.stop(t + decay + 0.05);
  }

  /** The van blew up: the music box winds down (slower, flatter, lower) and stops. */
  windDown(gain: number): void {
    const o = audioOut(this.ctx);
    if (!o) return;
    if (!this.out || this.ac !== o.ac) {
      this.teardown();
      this.ac = o.ac;
      this.out = o.ac.createGain();
      this.out.connect(o.dest);
    }
    this.out.gain.cancelScheduledValues(o.ac.currentTime);
    this.out.gain.setValueAtTime(Math.max(0.02, gain), o.ac.currentTime);
    let t = o.ac.currentTime + 0.05;
    for (let k = 0; k < 6; k++) {
      const [n] = MELODY[(this.i + k) % MELODY.length];
      const slow = 1 + k * 0.45;
      this.note(midi(n > 0 ? n : 72) * (1 - k * 0.04), t, 0.3 - k * 0.03, 0.9 * slow, 0.82);
      t += EIGHTH * slow * 1.4;
    }
    this.quietT = -4; // let it ring out before the teardown
  }

  teardown(): void {
    if (this.out) this.out.disconnect();
    this.out = null;
    this.ac = null;
    this.quietT = 0;
  }
}

// ── the sprinkle bomb ──
const NS = 360;
const NC = 14;
const NP = 18;
const SPRINKLE = [0xff7a6b, 0x5cc8d6, 0xffe39a, 0x9ee0c8, 0xb8a6e8, 0xffadc6, 0xf4f4f0, 0xff9a2a];
const PUFF = [0xffd6e7, 0xfff4e0, 0xc8f2e4, 0xd8ccf6, 0xfff0b8];
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _c = new THREE.Color();
const ZERO = new THREE.Matrix4().makeScale(0, 0, 0);

interface Pool {
  mesh: THREE.InstancedMesh;
  n: number;
  pos: Float32Array;
  vel: Float32Array;
  rot: Float32Array;
  spin: Float32Array;
  age: Float32Array;
  life: Float32Array;
  gy: Float32Array;
  size: Float32Array;
  live: Uint8Array;
  next: number;
  count: number;
}

export class SprinkleBomb {
  private root = new THREE.Group();
  private pools: Pool[] = [];
  private sprinkles: Pool;
  private cones: Pool;
  private puffs: Pool;
  private mats: THREE.Material[] = [];
  bursts = 0;

  constructor(private readonly ctx: GameContext) {
    this.root.name = 'fleet.sprinkles';
    this.root.userData.noOriginShift = true;
    this.root.userData.perfOwner = 'fleet';
    ctx.engine.scene.add(this.root);
    const sm = new THREE.MeshStandardMaterial({ roughness: 0.38, metalness: 0 });
    const sg = new THREE.CylinderGeometry(0.028, 0.028, 0.15, 5, 1);
    this.sprinkles = this.pool(sg, sm, NS);
    this.sprinkles.mesh.castShadow = false;
    // waffle cone with a scoop (vertex colours)
    const cone = lathe([[0.02, -0.42], [0.15, 0.02], [0.17, 0.06], [0, 0.06]], 8, 30);
    const scoop = lathe([[0, -0.02], [0.14, 0.02], [0.17, 0.13], [0.12, 0.25], [0, 0.29]], 8, 50);
    paint(cone, 0xd9a066);
    paint(scoop, 0xffadc6);
    const cg = mergeGeometries([cone, scoop])!;
    cone.dispose();
    scoop.dispose();
    const cm = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.55, metalness: 0 });
    this.cones = this.pool(cg, cm, NC);
    const pm = new THREE.MeshStandardMaterial({ roughness: 1, metalness: 0, transparent: true, opacity: 0.55, depthWrite: false });
    this.puffs = this.pool(new THREE.IcosahedronGeometry(1, 1), pm, NP);
    this.puffs.mesh.castShadow = false;
    this.mats.push(sm, cm, pm);
  }

  private pool(g: THREE.BufferGeometry, m: THREE.Material, n: number): Pool {
    const mesh = new THREE.InstancedMesh(g, m, n);
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.frustumCulled = false;
    mesh.castShadow = true;
    mesh.visible = false;
    for (let i = 0; i < n; i++) {
      mesh.setMatrixAt(i, ZERO);
      mesh.setColorAt(i, _c.setRGB(1, 1, 1));
    }
    this.root.add(mesh);
    const p: Pool = {
      mesh, n, pos: new Float32Array(n * 3), vel: new Float32Array(n * 3), rot: new Float32Array(n * 3), spin: new Float32Array(n * 3),
      age: new Float32Array(n), life: new Float32Array(n), gy: new Float32Array(n), size: new Float32Array(n), live: new Uint8Array(n), next: 0, count: 0,
    };
    this.pools.push(p);
    return p;
  }

  private emit(p: Pool, x: number, y: number, z: number, vx: number, vy: number, vz: number, life: number, gy: number, size: number, color: number): void {
    const i = p.next;
    p.next = (p.next + 1) % p.n;
    if (!p.live[i]) p.count++;
    p.live[i] = 1;
    p.pos[i * 3] = x;
    p.pos[i * 3 + 1] = y;
    p.pos[i * 3 + 2] = z;
    p.vel[i * 3] = vx;
    p.vel[i * 3 + 1] = vy;
    p.vel[i * 3 + 2] = vz;
    p.rot[i * 3] = Math.random() * 6.28;
    p.rot[i * 3 + 1] = Math.random() * 6.28;
    p.rot[i * 3 + 2] = Math.random() * 6.28;
    p.spin[i * 3] = (Math.random() - 0.5) * 22;
    p.spin[i * 3 + 1] = (Math.random() - 0.5) * 22;
    p.spin[i * 3 + 2] = (Math.random() - 0.5) * 22;
    p.age[i] = 0;
    p.life[i] = life;
    p.gy[i] = gy;
    p.size[i] = size;
    if (color >= 0) {
      p.mesh.setColorAt(i, _c.setHex(color));
      if (p.mesh.instanceColor) p.mesh.instanceColor.needsUpdate = true;
    }
    p.mesh.visible = true;
  }

  /** Boom. center LOCAL; vel = the van's velocity (everything inherits a share). */
  burst(center: THREE.Vector3, vel: THREE.Vector3, scale = 1): void {
    const ctx = this.ctx;
    this.bursts++;
    let gy = center.y - 1.5;
    try {
      const g = ctx.world.groundHeightAt(center.x, center.z);
      if (Number.isFinite(g)) gy = g;
    } catch {
      /* no ground query */
    }
    const k = Math.max(0.6, Math.sqrt(scale));
    // sprinkles: a spherical spray, biased up
    for (let i = 0; i < 180; i++) {
      const u = Math.random() * 2 - 1;
      const a = Math.random() * Math.PI * 2;
      const r = Math.sqrt(1 - u * u);
      const sp = (7 + Math.random() * 15) * k;
      this.emit(this.sprinkles, center.x, center.y, center.z, r * Math.cos(a) * sp + vel.x * 0.6, Math.abs(u) * sp * 0.9 + 5 * k + vel.y * 0.4, r * Math.sin(a) * sp + vel.z * 0.6, 10 + Math.random() * 6, gy, 1, SPRINKLE[i % SPRINKLE.length]);
    }
    // waffle cones, spinning
    for (let i = 0; i < 10; i++) {
      const a = (i / 10) * Math.PI * 2 + Math.random() * 0.4;
      const sp = (5 + Math.random() * 7) * k;
      this.emit(this.cones, center.x, center.y + 0.6, center.z, Math.cos(a) * sp + vel.x * 0.5, (8 + Math.random() * 7) * k + vel.y * 0.3, Math.sin(a) * sp + vel.z * 0.5, 14, gy, (1.2 + Math.random() * 0.8) * k, -1);
    }
    // the pastel cloud
    for (let i = 0; i < 16; i++) {
      const a = Math.random() * Math.PI * 2;
      const sp = 1.5 + Math.random() * 3;
      this.emit(this.puffs, center.x + Math.cos(a) * 1.5, center.y + Math.random() * 1.5, center.z + Math.sin(a) * 1.5, Math.cos(a) * sp + vel.x * 0.3, 1 + Math.random() * 2.5, Math.sin(a) * sp + vel.z * 0.3, 2.2 + Math.random() * 1.2, gy, (2 + Math.random() * 2) * k, PUFF[i % PUFF.length]);
    }
    // the roof cone breaks into candy chunks (D01 debris) + F01 paper confetti
    const dmg = ctx.damage;
    if (dmg) {
      for (let i = 0; i < 6; i++) {
        _p.set(center.x + (Math.random() - 0.5), center.y + 1.5 + Math.random(), center.z + (Math.random() - 0.5));
        const v = new THREE.Vector3((Math.random() - 0.5) * 10, 9 + Math.random() * 6, (Math.random() - 0.5) * 10).addScaledVector(vel, 0.5);
        dmg.debris.spawn({
          position: _p, half: new THREE.Vector3(0.3, 0.26, 0.3).multiplyScalar(k), shape: i % 2 ? 'wedge' : 'cylinder', look: 'candy',
          color: [0xd9a066, 0xffadc6, 0xa8e6cf, 0xfff1c9, 0xd9a066, 0xffadc6][i], velocity: v,
          angular: new THREE.Vector3((Math.random() - 0.5) * 9, (Math.random() - 0.5) * 9, (Math.random() - 0.5) * 9), life: 25,
        });
      }
    }
    ctx.fx.debrisBurst?.({ position: center, velocity: vel, count: 70, size: 0.5, kind: 'paper' });
    ctx.events.emit('fleet.sprinkles', { position: center });
  }

  get alive(): number {
    return this.sprinkles.count + this.cones.count;
  }

  update(dt: number): void {
    const g = Math.abs(CONFIG.physics.gravity);
    for (const p of this.pools) {
      if (!p.count) continue;
      const puff = p === this.puffs;
      let any = false;
      for (let i = 0; i < p.n; i++) {
        if (!p.live[i]) continue;
        const o = i * 3;
        p.age[i] += dt;
        if (p.age[i] >= p.life[i]) {
          p.live[i] = 0;
          p.count--;
          p.mesh.setMatrixAt(i, ZERO);
          any = true;
          continue;
        }
        const t = p.age[i] / p.life[i];
        if (puff) {
          const drag = Math.exp(-1.6 * dt);
          p.vel[o] *= drag;
          p.vel[o + 2] *= drag;
          p.vel[o + 1] = p.vel[o + 1] * drag + 0.6 * dt;
        } else {
          const drag = Math.exp(-(p === this.sprinkles ? 0.55 : 0.12) * dt);
          p.vel[o] *= drag;
          p.vel[o + 2] *= drag;
          p.vel[o + 1] -= g * dt;
          p.rot[o] += p.spin[o] * dt;
          p.rot[o + 1] += p.spin[o + 1] * dt;
          p.rot[o + 2] += p.spin[o + 2] * dt;
        }
        p.pos[o] += p.vel[o] * dt;
        p.pos[o + 1] += p.vel[o + 1] * dt;
        p.pos[o + 2] += p.vel[o + 2] * dt;
        if (!puff && p.pos[o + 1] < p.gy[i] + 0.03) {
          // bounce, then settle on the ground
          p.pos[o + 1] = p.gy[i] + 0.03;
          p.vel[o + 1] = Math.abs(p.vel[o + 1]) > 1.2 ? -p.vel[o + 1] * 0.32 : 0;
          p.vel[o] *= 0.55;
          p.vel[o + 2] *= 0.55;
          for (let k = 0; k < 3; k++) p.spin[o + k] *= 0.45;
          if (p.vel[o + 1] === 0) {
            p.rot[o] = p === this.cones ? Math.PI / 2 : 0;
            p.rot[o + 2] = p === this.cones ? 0 : Math.PI / 2;
          }
        }
        let sc = p.size[i];
        if (puff) sc *= (0.55 + 1.4 * Math.sqrt(t)) * (t > 0.7 ? 1 - (t - 0.7) / 0.3 : 1);
        else if (t > 0.88) sc *= 1 - (t - 0.88) / 0.12;
        _e.set(p.rot[o], p.rot[o + 1], p.rot[o + 2]);
        _q.setFromEuler(_e);
        _m.compose(_p.set(p.pos[o], p.pos[o + 1], p.pos[o + 2]), _q, _s.set(sc, sc, sc));
        p.mesh.setMatrixAt(i, _m);
        any = true;
      }
      if (any) p.mesh.instanceMatrix.needsUpdate = true;
      if (!p.count) p.mesh.visible = false;
    }
  }

  shift(dx: number, dz: number): void {
    for (const p of this.pools) {
      for (let i = 0; i < p.n; i++) {
        p.pos[i * 3] -= dx;
        p.pos[i * 3 + 2] -= dz;
      }
    }
  }

  clear(): void {
    for (const p of this.pools) {
      p.live.fill(0);
      p.count = 0;
      for (let i = 0; i < p.n; i++) p.mesh.setMatrixAt(i, ZERO);
      p.mesh.instanceMatrix.needsUpdate = true;
      p.mesh.visible = false;
    }
  }

  dispose(): void {
    for (const p of this.pools) {
      p.mesh.geometry.dispose();
      p.mesh.dispose();
    }
    for (const m of this.mats) m.dispose();
    this.root.removeFromParent();
  }
}

function paint(g: THREE.BufferGeometry, hex: number): void {
  const n = g.getAttribute('position').count;
  const c = new Float32Array(n * 3);
  _c.setHex(hex);
  for (let i = 0; i < n; i++) {
    c[i * 3] = _c.r;
    c[i * 3 + 1] = _c.g;
    c[i * 3 + 2] = _c.b;
  }
  g.setAttribute('color', new THREE.BufferAttribute(c, 3));
}

/** The driven van: jingle on, sprinkle bomb + wind-down when it blows up, the roof cone gone until reset. */
export function iceCreamHook(ctx: GameContext, bomb: SprinkleBomb, onDriven: (state: 'on' | 'off' | 'boom') => void): SpecialHook {
  let exploded = ctx.vehicle.state.exploded;
  onDriven(exploded ? 'off' : 'on');
  return {
    update: () => {
      const v = ctx.vehicle;
      const ex = v.state.exploded;
      if (ex && !exploded) {
        _p.copy(v.state.position).y += 1.6;
        bomb.burst(_p, v.state.velocity, v.visual instanceof GenVisual ? v.visual.scale : 1);
        if (v.visual instanceof GenVisual) v.visual.setExtraHide(1 << PART.extras);
        onDriven('boom');
      } else if (!ex && exploded) {
        onDriven('on');
      }
      exploded = ex;
    },
    dispose: () => onDriven('off'),
  };
}
