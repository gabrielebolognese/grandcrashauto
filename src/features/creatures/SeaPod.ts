import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { CREATURES } from './config';
import { Giant } from './Giant';

type WMode = 'under' | 'surface' | 'dive' | 'breach' | 'slap';

interface Whale {
  ox: number; // formation offset (pod space: x right, z forward)
  oz: number;
  mode: WMode;
  t: number;
  next: number; // s until the next surfacing
  pos: THREE.Vector3; // LOCAL
  vy: number;
  pitch: number;
  roll: number;
  yawOff: number;
  scale: number;
  slapped: boolean;
  m: THREE.Matrix4;
}

const _v = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _s = new THREE.Vector3();
const _hide = new THREE.Matrix4().makeScale(0, 0, 0);

/**
 * C06 · a pod of 2–5 sea whales (30 m) far offshore: they cruise under the surface, surface every 40–90 s with a blow,
 * roll and dive flukes-up; 20 % breach in a white explosion of spray (F09 huge class: ring waves that rock boats),
 * some slap their tails. One InstancedMesh per pod (1 draw call); kinematic capsules only within 700 m.
 * Hits make them dive; a breaching whale that is hit is slammed back into the sea.
 */
export class SeaPod extends Giant {
  readonly kind = 'whale' as const;
  readonly label = 'Whale pod';
  readonly mesh: THREE.InstancedMesh;
  readonly whales: Whale[] = [];
  px: number;
  pz: number;
  heading: number;
  private level = 0;
  private turnT = 0;
  private rnd: () => number;

  constructor(ctx: GameContext, id: number, geo: THREE.BufferGeometry, mat: THREE.Material, x: number, z: number, seed: number, count?: number) {
    super(ctx, id);
    let s = (seed * 2654435761) >>> 0;
    this.rnd = () => {
      s = (s * 1664525 + 1013904223) >>> 0;
      return s / 4294967296;
    };
    const n = count ?? 2 + Math.floor(this.rnd() * 4);
    this.px = x;
    this.pz = z;
    this.heading = this.rnd() * Math.PI * 2;
    const wi = ctx.terrain.waterInfo?.(x, z);
    this.level = wi && Number.isFinite(wi.level) ? wi.level : 0;
    this.mesh = new THREE.InstancedMesh(geo, mat, 6);
    this.mesh.count = n;
    this.mesh.frustumCulled = false;
    this.mesh.userData.noOriginShift = true;
    this.mesh.userData.owner = 'creatures';
    ctx.engine.scene.add(this.mesh);
    for (let i = 0; i < n; i++) {
      const w: Whale = {
        ox: (i % 2 ? -1 : 1) * Math.ceil(i / 2) * 22 + (this.rnd() - 0.5) * 8,
        oz: -Math.ceil(i / 2) * 30 + (this.rnd() - 0.5) * 10,
        mode: 'under', t: 0, next: 4 + i * 3 + this.rnd() * 10,
        pos: new THREE.Vector3(x, this.level - CREATURES.whale.depth, z), vy: 0, pitch: 0, roll: 0, yawOff: 0,
        scale: i === 0 ? 1.1 : 0.75 + this.rnd() * 0.3, slapped: false, m: new THREE.Matrix4(),
      };
      w.m.compose(w.pos, _q.identity(), _s.setScalar(w.scale));
      this.whales.push(w);
      this.caps.push({ bone: i, half: 9 * w.scale, r: 3.4 * w.scale, ox: 0, oy: 0, oz: 0, axis: 'z' });
    }
    this.center.set(x, this.level, z);
    this.registerDamage(90);
  }

  get state(): string {
    let s = 'cruising';
    for (const w of this.whales) if (w.mode !== 'under') s = w.mode;
    return s;
  }
  get upright(): boolean {
    return false; // whales never topple: they dive
  }

  protected boneWorld(i: number, out: THREE.Matrix4): THREE.Matrix4 {
    return out.copy(this.whales[i].m);
  }

  reel(): void {
    this.diveAll();
  }

  protected react(kind: 'flinch' | 'stumble' | 'topple' | 'provoked'): void {
    void kind;
    this.diveAll();
  }

  private diveAll(): void {
    for (const w of this.whales) {
      if (w.mode === 'breach') {
        w.vy = Math.min(w.vy, -25); // slammed back into the sea
        continue;
      }
      if (w.mode === 'surface' || w.mode === 'slap') {
        w.mode = 'dive';
        w.t = 0;
      }
      w.next = Math.max(w.next, 30);
    }
    this.ctx.events.emit('creatures.whale', { position: this.center, what: 'dive' });
  }

  /** Command: the lead whale breaches now. */
  breachNow(): void {
    const w = this.whales[0];
    if (!w) return;
    w.mode = 'breach';
    w.t = 0;
    w.pos.y = this.level - 14;
    w.vy = 24;
  }

  step(dt: number): void {
    if (this.disposed) return;
    this.decayStagger(dt);
    const C = CREATURES.whale;
    if ((this.turnT -= dt) <= 0) {
      this.turnT = 20;
      this.heading += (this.rnd() - 0.5) * 0.8;
      // keep offshore: turn back when the water ahead gets shallow
      const ax = this.px + Math.sin(this.heading) * 400;
      const az = this.pz + Math.cos(this.heading) * 400;
      const wi = this.ctx.terrain.waterInfo?.(ax, az);
      if (!wi || wi.kind !== 'sea' || wi.depth < 25) this.heading += Math.PI * 0.8;
    }
    const sp = C.speed * dt;
    this.px += Math.sin(this.heading) * sp;
    this.pz += Math.cos(this.heading) * sp;
    const ch = Math.cos(this.heading), sh = Math.sin(this.heading);
    let cx = 0, cz = 0;
    for (let i = 0; i < this.whales.length; i++) {
      const w = this.whales[i];
      // formation target (x right = -X in pod space when heading 0, like cars: left = +X)
      const tx = this.px + w.ox * ch + w.oz * sh;
      const tz = this.pz - w.ox * sh + w.oz * ch;
      w.pos.x += (tx - w.pos.x) * Math.min(1, dt * 0.3);
      w.pos.z += (tz - w.pos.z) * Math.min(1, dt * 0.3);
      cx += w.pos.x;
      cz += w.pos.z;
      w.t += dt;
      this.stepWhale(w, dt, i);
      _q.setFromEuler(_e.set(-w.pitch, this.heading + w.yawOff, w.roll));
      w.m.compose(w.pos, _q, _s.setScalar(w.scale));
    }
    this.center.set(cx / this.whales.length, this.level, cz / this.whales.length);
    this.driveColliders();
  }

  private stepWhale(w: Whale, dt: number, i: number): void {
    const C = CREATURES.whale;
    const L = this.level;
    switch (w.mode) {
      case 'under':
        w.pos.y += (L - C.depth - w.pos.y) * Math.min(1, dt * 0.5);
        w.pitch *= 1 - dt;
        w.roll *= 1 - dt;
        if ((w.next -= dt) <= 0) {
          const r = this.rnd();
          if (r < C.breach) this.breachWhale(w);
          else {
            w.mode = 'surface';
            w.t = 0;
          }
          w.next = C.surfaceMin + this.rnd() * (C.surfaceMax - C.surfaceMin);
        }
        break;
      case 'surface': {
        w.pos.y += (L - 1.1 * w.scale - w.pos.y) * Math.min(1, dt * 0.8);
        w.pitch = Math.sin(w.t * 0.6) * 0.04;
        w.roll = Math.sin(w.t * 0.3 + i) * 0.12;
        if (w.t > 1.5 && w.t - dt <= 1.5) this.blow(w);
        if (w.t > 9) {
          w.mode = this.rnd() < C.slap ? 'slap' : 'dive';
          w.slapped = false;
          w.t = 0;
        }
        break;
      }
      case 'dive':
        // nose down, the flukes rise out of the water, then gone
        w.pitch = -Math.min(1.1, w.t * 0.35);
        w.pos.y -= dt * (1 + w.t * 1.2);
        if (w.t > 6) {
          w.mode = 'under';
          w.t = 0;
        }
        break;
      case 'slap': {
        // lift the tail (nose down), then slam it
        const u = w.t / 2.2;
        w.pitch = u < 1 ? -0.7 * u : Math.min(0.4, -0.7 + (u - 1) * 4);
        if (u >= 1.15 && !w.slapped) {
          w.slapped = true;
          _v.set(-Math.sin(this.heading) * 13 * w.scale, 0, -Math.cos(this.heading) * 13 * w.scale).add(w.pos);
          this.ctx.fx.waterImpact?.({ position: _v, velocity: _s.set(0, -14, 0), size: 8, cls: 'big', source: 'creatures.whale', events: false });
          this.ctx.events.emit('creatures.whale', { position: w.pos, what: 'slap' });
        }
        if (w.t > 3.2) {
          w.mode = 'dive';
          w.t = 0;
        }
        break;
      }
      case 'breach':
        w.vy -= 9.81 * dt;
        w.pos.y += w.vy * dt;
        w.pitch = Math.atan2(w.vy, 8) * 0.9;
        w.roll = Math.min(1.5, w.t * 0.9);
        if (w.vy < 0 && w.pos.y < L + 2) {
          this.ctx.fx.waterImpact?.({ position: w.pos, velocity: _s.set(Math.sin(this.heading) * 6, w.vy, Math.cos(this.heading) * 6), size: 30 * w.scale, cls: 'huge', source: 'creatures.whale' });
          this.ctx.events.emit('creatures.whale', { position: w.pos, what: 'land' });
          w.mode = 'dive';
          w.t = 2;
          w.vy = 0;
        }
        break;
    }
  }

  private breachWhale(w: Whale): void {
    w.mode = 'breach';
    w.t = 0;
    w.pos.y = this.level - 14;
    w.vy = 22 + this.rnd() * 4;
    this.ctx.fx.waterImpact?.({ position: w.pos, velocity: _s.set(0, 20, 0), size: 14, cls: 'big', source: 'creatures.whale', events: false });
    this.ctx.events.emit('creatures.whale', { position: w.pos, what: 'breach' });
  }

  private blow(w: Whale): void {
    _v.set(Math.sin(this.heading) * 6 * w.scale, 2.5, Math.cos(this.heading) * 6 * w.scale).add(w.pos);
    this.ctx.fx.mist?.(_v, _s.set(0, 9, 0), 3.5);
    this.ctx.events.emit('creatures.whale', { position: w.pos, what: 'blow' });
  }

  frame(_dt: number, cam: THREE.Vector3): void {
    this.dist = cam.distanceTo(this.center);
    const vis = this.dist < 6000;
    this.mesh.visible = vis;
    if (vis) {
      for (let i = 0; i < this.whales.length; i++) {
        const w = this.whales[i];
        // deep under the surface: not drawn
        this.mesh.setMatrixAt(i, w.pos.y < this.level - 7.5 && w.mode === 'under' ? _hide : w.m);
      }
      this.mesh.instanceMatrix.needsUpdate = true;
    }
    const cIn = CREATURES.whale.colliderIn;
    if (this.dist < cIn && !this.hasColliders) this.buildColliders();
    else if (this.dist > cIn * 1.2 && this.hasColliders) this.removeColliders();
    this.syncDamage();
  }

  shift(dx: number, dz: number): void {
    this.px -= dx;
    this.pz -= dz;
    for (const w of this.whales) {
      w.pos.x -= dx;
      w.pos.z -= dz;
      w.m.elements[12] -= dx;
      w.m.elements[14] -= dz;
    }
    this.center.x -= dx;
    this.center.z -= dz;
    this.attacker.x -= dx;
    this.attacker.z -= dz;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.mesh.dispose();
    this.baseDispose();
  }
}
