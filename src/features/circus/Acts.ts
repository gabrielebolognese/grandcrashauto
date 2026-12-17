import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { CharacterHandle } from '../characters/types';
import { CELL, RAMP } from '../../fx/textures';
import { fxKit } from '../heavy/fxkit';
import { L } from './layout';

const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _qz = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _one = new THREE.Vector3(1, 1, 1);
const _up = new THREE.Vector3(0, 1, 0);
const _Z = new THREE.Vector3(0, 0, 1);
const _X = new THREE.Vector3(1, 0, 0);
const G = 14;

export type ActId = 'band' | 'stilts' | 'juggler' | 'trapeze' | 'pyramid' | 'wire' | 'globe' | 'cannon' | 'bow';
/** The 120 s show (act windows in s). The wire walker crosses during the Globe act (40 s, way up). */
export const ACTS: { id: ActId; t0: number; t1: number; name: string }[] = [
  { id: 'band', t0: 0, t1: 8, name: 'the band strikes up' },
  { id: 'stilts', t0: 8, t1: 20, name: 'the stilt walkers' },
  { id: 'juggler', t0: 20, t1: 32, name: 'the fire juggler' },
  { id: 'trapeze', t0: 32, t1: 52, name: 'the flying trapeze' },
  { id: 'pyramid', t0: 52, t1: 64, name: 'the human pyramid' },
  { id: 'wire', t0: 64, t1: 104, name: 'the high wire' },
  { id: 'globe', t0: 80, t1: 100, name: 'the Globe of Speed' },
  { id: 'cannon', t0: 100, t1: 112, name: 'the human cannonball' },
  { id: 'bow', t0: 112, t1: 120, name: 'the bow' },
];
const ACT_BY = {} as Record<ActId, { t0: number; t1: number; name: string }>;
for (const a of ACTS) ACT_BY[a.id] = a;

export function actAt(t: number, id: ActId): number {
  const a = ACT_BY[id];
  return t >= a.t0 && t < a.t1 ? t - a.t0 : -1;
}

export function actInfo(id: ActId): { t0: number; t1: number; name: string } {
  return ACT_BY[id];
}

interface Performer {
  h: CharacterHandle;
  /** Site-frame matrix this frame (the act writes it), world matrix = root × it. */
  readonly m: THREE.Matrix4;
  down: boolean;
  /** Visible in the current act. */
  on: boolean;
  clip: string;
}

const PYR = [5, 4, 2, 1];
const TRAP_W = (Math.PI * 2) / L.trapeze.period;

/**
 * T8-N03 · the performers, through the C01 pool (≤ 22 handles, only while the site is near): ringmaster, 3 stilt
 * walkers, the fire juggler (3 burning torches in a cascade: flame particles), 2 trapeze flyers + a catcher (closed
 * form pendulums; release → somersault → catch → drop into the net), a 12-strong pyramid that builds and comes down,
 * the high-wire walker (40 s crossing, balance pole), 3 Globe riders (Globe.ts writes them) and the cannonball. Any
 * blast or shot within reach → that performer falls as a C03 ragdoll (pyramid: the whole stack dominoes).
 */
export class Acts {
  readonly ring: Performer[] = [];
  private master: Performer | null = null;
  private stilts: Performer[] = [];
  private juggler: Performer | null = null;
  private flyers: Performer[] = [];
  private catcher: Performer | null = null;
  private pyramid: Performer[] = [];
  private walker: Performer | null = null;
  ball: Performer | null = null;
  readonly globeRiders: CharacterHandle[] = [];
  private lastAct: ActId | null = null;
  /** Trapeze bar positions this frame (site frame) for the ropes. */
  readonly bar1 = new THREE.Vector3();
  readonly bar2 = new THREE.Vector3();
  readonly wireAt = new THREE.Vector3();
  wireOn = false;
  readonly stiltFeet: THREE.Vector3[] = [];
  stiltOn = false;
  /** The safety net is rigged (trapeze / wire). */
  netUp = false;
  private torchT = 0;
  private line: (Performer | null)[] = [];
  built = false;
  /** The site tracks fallen bodies for the net bounce. */
  onFall: ((ragId: number) => void) | null = null;

  constructor(
    private ctx: GameContext,
    private root: THREE.Object3D,
    private seed: number,
  ) {
    for (let i = 0; i < 6; i++) this.stiltFeet.push(new THREE.Vector3());
    this.bar1.set(-L.trapeze.x, L.trapeze.pivotY - L.trapeze.rope, 0);
    this.bar2.set(L.trapeze.x, L.trapeze.pivotY - L.trapeze.rope, 0);
  }

  private make(seed: number, clip = 'idle'): Performer | null {
    const C = this.ctx.characters;
    if (!C) return null;
    const h = C.create({ seed: this.seed * 131 + seed, shadow: true, rubberneck: false, clip });
    h.visible = false;
    const p: Performer = { h, m: new THREE.Matrix4(), down: false, on: false, clip };
    this.ring.push(p);
    return p;
  }

  /** Create the troupe (site near). */
  build(): void {
    if (this.built || !this.ctx.characters) return;
    this.built = true;
    this.master = this.make(1, 'talk');
    for (let i = 0; i < 3; i++) {
      const p = this.make(10 + i, 'march');
      if (p) this.stilts.push(p);
    }
    this.juggler = this.make(20, 'clap');
    for (let i = 0; i < 2; i++) {
      const p = this.make(30 + i, 'raiseOrb');
      if (p) this.flyers.push(p);
    }
    this.catcher = this.make(33, 'raiseOrb');
    for (let i = 0; i < 12; i++) {
      const p = this.make(40 + i, 'idle');
      if (p) this.pyramid.push(p);
    }
    this.walker = this.make(60, 'walk');
    this.ball = this.make(70, 'wave');
    this.line = [this.juggler, ...this.stilts, ...this.flyers, this.catcher, this.walker];
    const C = this.ctx.characters!;
    for (let i = 0; i < 3; i++) {
      const h = C.create({ seed: this.seed * 131 + 80 + i, shadow: true, rubberneck: false, clip: 'sitPilot' });
      this.globeRiders.push(h);
    }
  }

  /** Free the troupe (site far / unload). */
  free(): void {
    for (const p of this.ring) p.h.dispose();
    for (const h of this.globeRiders) h.dispose();
    this.ring.length = 0;
    this.globeRiders.length = 0;
    this.stilts.length = 0;
    this.flyers.length = 0;
    this.pyramid.length = 0;
    this.master = this.juggler = this.catcher = this.walker = this.ball = null;
    this.line = [];
    this.built = false;
  }

  /** Performers within r of a LOCAL point fall (the pyramid as a domino). Returns how many fell. */
  knock(p: THREE.Vector3, r: number, speed: number): number {
    let n = 0;
    let pyr = false;
    for (const f of this.ring) {
      if (!f.on || f.down) continue;
      _v.setFromMatrixPosition(f.m).applyMatrix4(this.root.matrixWorld);
      _v.y += 1;
      if (_v.distanceTo(p) > r) continue;
      if (this.pyramid.includes(f)) pyr = true;
      _w.copy(_v).sub(p).setY(0).normalize();
      this.fall(f, _w.x * speed, speed * 0.6 + 2, _w.z * speed);
      n++;
    }
    if (pyr) {
      let k = 0;
      for (const f of this.pyramid) {
        if (!f.on || f.down) continue;
        const row = this.rowOf(f);
        this.fall(f, (Math.random() - 0.5) * 3 + (k % 2 ? 1 : -1) * row * 0.8, 1 + Math.random() * 2, 2 + Math.random() * 2);
        k++;
      }
    }
    return n;
  }

  private rowOf(f: Performer): number {
    const i = this.pyramid.indexOf(f);
    let acc = 0;
    for (let r = 0; r < PYR.length; r++) {
      acc += PYR[r];
      if (i < acc) return r;
    }
    return 0;
  }

  /** A performer becomes a ragdoll (hidden until their next act). */
  fall(f: Performer, vx: number, vy: number, vz: number): void {
    const R = this.ctx.ragdolls;
    f.down = true;
    if (!R) {
      f.h.visible = false;
      return;
    }
    _m.multiplyMatrices(this.root.matrixWorld, f.m);
    const id = R.launch({
      look: f.h.appearance, from: { matrix: _m, clip: f.clip },
      velocity: { x: vx, y: vy, z: vz }, spin: { x: (Math.random() - 0.5) * 4, y: 0, z: (Math.random() - 0.5) * 4 },
      owner: { kind: 'none', lieTime: 12 }, source: 'other',
    });
    f.h.visible = false;
    if (id >= 0) this.onFall?.(id);
  }

  private reviveAll(): void {
    for (const f of this.ring) f.down = false;
  }

  private place(f: Performer | null, x: number, y: number, z: number, yaw: number, clip: string, rate = 1): void {
    if (!f) return;
    f.on = true;
    if (f.down) return;
    _q.setFromAxisAngle(_up, yaw);
    f.m.compose(_v.set(x, y, z), _q, _one);
    if (f.clip !== clip) {
      f.clip = clip;
      f.h.play(clip, 0.25, rate);
    }
  }

  private placeM(f: Performer | null, m: THREE.Matrix4, clip: string): void {
    if (!f) return;
    f.on = true;
    if (f.down) return;
    f.m.copy(m);
    if (f.clip !== clip) {
      f.clip = clip;
      f.h.play(clip, 0.2);
    }
  }

  /** Per frame: t = show time (0..120), dt game. Returns the act on now (the wire runs alongside). */
  update(t: number, dt: number): ActId | null {
    if (!this.built) return null;
    for (const f of this.ring) f.on = false;
    let act: ActId | null = null;
    for (const a of ACTS) if (t >= a.t0 && t < a.t1 && a.id !== 'wire') act = a.id;
    if (act !== this.lastAct) {
      this.lastAct = act;
      this.reviveAll();
    }
    // ringmaster: front of the ring, facing in; waves when an act starts
    const ta = act ? t - ACT_BY[act].t0 : 0;
    this.place(this.master, 0, 0, L.ringR + 1.2, Math.PI, ta < 2.5 ? 'wave' : act === 'bow' ? 'cheer' : 'talk');
    this.stiltOn = false;
    let k = -1;
    if ((k = actAt(t, 'stilts')) >= 0) {
      this.stiltOn = true;
      for (let i = 0; i < this.stilts.length; i++) {
        const a = k * 0.45 + (i / 3) * Math.PI * 2;
        const r = 5.5;
        const x = Math.sin(a) * r, z = Math.cos(a) * r;
        this.place(this.stilts[i], x, 1.7, z, a + Math.PI / 2, 'march', 0.7);
        const sw = Math.sin(k * 5 + i) * 0.25;
        const fx = Math.cos(a), fz = -Math.sin(a);
        this.stiltFeet[i * 2].set(x + fx * 0.15 + Math.sin(a) * sw, 0, z + fz * 0.15 + Math.cos(a) * sw);
        this.stiltFeet[i * 2 + 1].set(x - fx * 0.15 - Math.sin(a) * sw, 0, z - fz * 0.15 - Math.cos(a) * sw);
      }
    }
    if ((k = actAt(t, 'juggler')) >= 0) {
      this.place(this.juggler, 0, 0, 2, 0, 'clap', 1.4);
      if (this.juggler && !this.juggler.down) this.torches(dt, k);
    }
    this.netUp = actAt(t, 'trapeze') >= 0 || actAt(t, 'wire') >= 0;
    if ((k = actAt(t, 'trapeze')) >= 0) this.trapeze(k);
    else {
      this.bar1.set(-L.trapeze.x, L.trapeze.pivotY - L.trapeze.rope, 0);
      this.bar2.set(L.trapeze.x, L.trapeze.pivotY - L.trapeze.rope, 0);
    }
    if ((k = actAt(t, 'pyramid')) >= 0) this.pyramidAct(k);
    this.wireOn = false;
    if ((k = actAt(t, 'wire')) >= 0) {
      const u = Math.min(1, k / 38);
      const x = -L.wire.x + 0.8 + u * (L.wire.x * 2 - 1.6);
      const sway = Math.sin(k * 1.7) * 0.06 + Math.sin(k * 4.3) * 0.025;
      _q.setFromAxisAngle(_up, Math.PI / 2).multiply(_qz.setFromAxisAngle(_Z, sway));
      _m.compose(_v.set(x, L.wire.h, L.wire.z), _q, _one);
      this.placeM(this.walker, _m, k > 38.5 ? 'cheer' : 'walk');
      if (this.walker && !this.walker.down) {
        this.wireOn = true;
        this.wireAt.set(x, L.wire.h + 1.2, L.wire.z);
      }
    }
    if ((k = actAt(t, 'cannon')) >= 0 && k < 3.5) this.place(this.ball, L.cannon.x + 3, 1.85, L.cannon.z, -Math.PI / 2, 'wave');
    if ((k = actAt(t, 'bow')) >= 0) {
      const line = this.line;
      for (let i = 0; i < line.length; i++) this.place(line[i], -5.6 + i * 1.6, 0, L.ringR - 1.5, 0, k < 4 ? 'wave' : 'cheer');
    }
    // write the pool
    const rm = this.root.matrixWorld;
    for (const f of this.ring) {
      const vis = f.on && !f.down;
      f.h.visible = vis;
      if (vis) f.h.setMatrix(_m.multiplyMatrices(rm, f.m));
    }
    return act;
  }

  private torches(dt: number, k: number): void {
    const kit = fxKit(this.ctx);
    if (!kit) return;
    this.torchT += dt;
    if (this.torchT < 1 / 30) return;
    this.torchT = 0;
    const rm = this.root.matrixWorld;
    for (let i = 0; i < 3; i++) {
      // a cascade: figure-eight over the hands
      const ph = k * 4.2 + (i * Math.PI * 2) / 3;
      _v.set(Math.sin(ph) * 0.55, 1.5 + Math.abs(Math.sin(ph)) * 1.6, 2.35).applyMatrix4(rm);
      const s = kit.s.reset();
      s.x = _v.x;
      s.y = _v.y;
      s.z = _v.z;
      s.vx = 0;
      s.vy = 0.8;
      s.vz = 0;
      s.air(2, kit.wind, 1.5);
      s.life = 0.28;
      s.size0 = 0.45;
      s.size1 = 0.12;
      s.heat = 2.6;
      s.cell = CELL.FLAME_A;
      s.ramp = RAMP.FLAME;
      kit.glow.emit(s, kit.time);
    }
  }

  private trapeze(k: number): void {
    const T = L.trapeze;
    const th = T.amp * Math.sin(TRAP_W * k);
    this.bar1.set(-T.x + Math.sin(th) * T.rope, T.pivotY - Math.cos(th) * T.rope, 0);
    this.bar2.set(T.x + Math.sin(th) * T.rope, T.pivotY - Math.cos(th) * T.rope, 0);
    // catcher hangs by the knees from bar 2, upside down, arms reaching down
    _q.setFromAxisAngle(_Z, th + Math.PI);
    _v.set(0, 0.35, 0).applyQuaternion(_q);
    _m.compose(_w.copy(this.bar2).sub(_v), _q, _one);
    this.placeM(this.catcher, _m, 'raiseOrb');
    const P = T.period;
    const handsY = (q: number) => T.pivotY - Math.cos(q) * T.rope - 2.05;
    for (let i = 0; i < this.flyers.length; i++) {
      const f = this.flyers[i];
      const s0 = 1 + i * 6.5; // each flyer's own start
      if (k < s0) {
        this.place(f, -7.4, 21.15, -6 + i * 0.8, Math.PI / 2, 'idle');
        continue;
      }
      // swing >= 1 period on bar 1, release at its inner apex (th = +A, k = P/4 + nP), fly P/2 onto the catcher at
      // bar 2's inner apex (th = -A), hang a period, then dropped into the net
      const releaseT = P / 4 + Math.ceil((s0 + P - P / 4) / P) * P;
      const sRel = k - releaseT;
      if (sRel < 0) {
        _q.setFromAxisAngle(_Z, th);
        _v.set(0, 2.1, 0).applyQuaternion(_q);
        _m.compose(_w.copy(this.bar1).sub(_v), _q, _one);
        this.placeM(f, _m, 'raiseOrb');
        continue;
      }
      const fly = P / 2;
      if (sRel < fly) {
        const ax = -T.x + Math.sin(T.amp) * T.rope, ay = T.pivotY - Math.cos(T.amp) * T.rope - 2.1;
        const bx = T.x - Math.sin(T.amp) * T.rope, by = handsY(-T.amp) - 2.0;
        const u = sRel / fly;
        const vy0 = (by - ay + 0.5 * G * fly * fly) / fly;
        const x = ax + (bx - ax) * u, y = ay + vy0 * sRel - 0.5 * G * sRel * sRel;
        _q.setFromAxisAngle(_Z, -u * Math.PI * 3);
        _m.compose(_v.set(x, y, 0), _q, _one);
        this.placeM(f, _m, 'jump');
        continue;
      }
      const hang = sRel - fly;
      if (hang < P) {
        _q.setFromAxisAngle(_Z, th);
        _v.set(0, 2.05 + 2.0, 0).applyQuaternion(_q);
        _m.compose(_w.copy(this.bar2).sub(_v), _q, _one);
        this.placeM(f, _m, 'raiseOrb');
        continue;
      }
      // the drop into the net: fall, two bounces, stand up and bow
      const d = hang - P;
      const x0 = T.x - Math.sin(T.amp) * T.rope, y0 = handsY(-T.amp) - 2.0;
      const fallT = Math.sqrt((2 * Math.max(0.1, y0 - L.safety.y)) / G);
      let y: number;
      if (d < fallT) y = y0 - 0.5 * G * d * d;
      else {
        const vb = G * fallT * 0.55;
        const e = d - fallT;
        const t1 = (2 * vb) / G;
        y = e < t1 ? L.safety.y + vb * e - 0.5 * G * e * e : L.safety.y + Math.max(0, vb * 0.45 * (e - t1) - 0.5 * G * (e - t1) ** 2);
      }
      const spin = d < fallT ? (d / fallT) * Math.PI * 2 : 0;
      _q.setFromAxisAngle(_X, spin);
      _m.compose(_v.set(x0 - Math.min(d, 2) * 0.8, Math.max(L.safety.y, y), 0), _q, _one);
      this.placeM(f, _m, d > fallT + 2 ? 'cheer' : 'jump');
    }
  }

  private pyramidAct(k: number): void {
    let i = 0;
    for (let r = 0; r < PYR.length; r++) {
      for (let c = 0; c < PYR[r]; c++, i++) {
        const f = this.pyramid[i];
        if (!f) continue;
        const x = (c - (PYR[r] - 1) / 2) * 1.05, y = r * 1.55, z = 3.5;
        // climbing: each one joins 0.45 s after the last, rising from the side
        const t0 = 0.6 + i * 0.45;
        const u = THREE.MathUtils.clamp((k - t0) / 0.8, 0, 1);
        // the dismount at the end: a jump forward
        const down = THREE.MathUtils.clamp((k - 10.5 - (11 - i) * 0.08) / 0.7, 0, 1);
        const sx = x + (1 - u) * (x < 0 ? -2.5 : 2.5);
        const sy = y * u + Math.sin(u * Math.PI) * 0.6;
        const yy = sy * (1 - down) + Math.sin(down * Math.PI) * 1.2;
        const zz = z + down * 2.5;
        const clip = down > 0 ? 'jump' : r === PYR.length - 1 && u >= 1 ? 'cheer' : u < 1 ? 'jump' : r === 0 ? 'idle' : 'clap';
        this.place(f, sx, yy, zz, 0, clip);
      }
    }
  }
}
