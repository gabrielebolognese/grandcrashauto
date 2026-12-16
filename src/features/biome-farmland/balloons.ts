import * as THREE from 'three';
import type { FireHandle, GameContext } from '../../game/contracts';
import type { DestructibleHandle } from '../damage/types';
import { CFG } from './config';

/**
 * B02 · balloon mornings: on clear mornings (05:30–08:30) over the farmland, 6–12 hot-air balloons drift 150–600 m
 * up with the wind, turning slowly, bobbing as their burners fire. Fly through one (any plane, jet, the hero) or
 * blow one up and it POPS: the envelope tears and collapses (burning if a blast did it), the basket drops away
 * tumbling and crashes into the fields in a burst of wicker. `balloons` spawns them now.
 * TODO(Y14): replace this local adapter with Y14's balloon spawn API (its balloons pop part by part) when it lands.
 * Two instanced draws (envelopes with their ropes, baskets), one shared material, positions LOCAL (shifted on
 * originShift), no allocations per frame.
 */

const MAX = 12;
const ENV_CENTRE = 12; // envelope centre above the mouth (m)
const HUES = [0xff7a6b, 0xffb38a, 0xffe39a, 0x9ee0c8, 0x5cc8d6, 0xb8a6e8, 0xff9ad5, 0xe2c94a, 0x86bf55, 0xf1e6d2, 0xc94f3d, 0x6fa8dc];

interface Balloon {
  active: boolean;
  x: number;
  y: number;
  z: number;
  base: number; // cruising height (LOCAL y)
  yaw: number;
  spin: number;
  ph: number;
  hue: number;
  popped: boolean;
  popT: number;
  vy: number;
  tumble: number;
  // the basket after the pop
  bx: number;
  by: number;
  bz: number;
  bvx: number;
  bvy: number;
  bvz: number;
  bspin: number;
  bang: number;
  landed: boolean;
  envLanded: boolean;
  groundY: number;
  fire: FireHandle | null;
  anchor: THREE.Object3D;
  t: number;
  /** D01 target (weapons lock on, bullets / rockets pop it); unregistered the frame after the pop. */
  handle: DestructibleHandle | null;
  unreg: boolean;
}

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _c = new THREE.Color();
const _v = new THREE.Vector3();
const Y = new THREE.Vector3(0, 1, 0);
const X = new THREE.Vector3(1, 0, 0);
const Z = new THREE.Vector3(0, 0, 1);
const FIRE_OFF = new THREE.Vector3(0, 0, 0);

/** Teardrop envelope (lathe, 16 gores in two shades: the instance colour gives the hue) + 4 ropes to the basket. */
function envelopeGeometry(): THREE.BufferGeometry {
  const prof = [
    [1.5, 0], [3.0, 2.4], [6.0, 6.3], [8.3, 10.3], [9.0, 13.4], [8.6, 16.4], [7.2, 19.1], [4.9, 21.1], [2.4, 22.3], [0.01, 22.6],
  ].map(([r, y]) => new THREE.Vector2(r, y));
  const lathe = new THREE.LatheGeometry(prof, 16).toNonIndexed();
  lathe.computeVertexNormals();
  const P = lathe.getAttribute('position') as THREE.BufferAttribute;
  const n = P.count;
  const col = new Float32Array(n * 3);
  for (let i = 0; i < n; i += 3) {
    // gore index from the triangle's centroid angle
    const cx = (P.getX(i) + P.getX(i + 1) + P.getX(i + 2)) / 3;
    const cz = (P.getZ(i) + P.getZ(i + 1) + P.getZ(i + 2)) / 3;
    const cy = (P.getY(i) + P.getY(i + 1) + P.getY(i + 2)) / 3;
    const gore = Math.floor(((Math.atan2(cz, cx) + Math.PI) / (Math.PI * 2)) * 16) % 16;
    let k = gore % 2 === 0 ? 1 : 0.72;
    if (cy > 19.5) k = 1.15; // crown
    if (cy < 2.6) k = 0.55; // scorched skirt
    for (let v = 0; v < 3; v++) {
      col[(i + v) * 3] = k;
      col[(i + v) * 3 + 1] = k;
      col[(i + v) * 3 + 2] = k;
    }
  }
  lathe.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  const ropes: THREE.BufferGeometry[] = [lathe];
  for (let k = 0; k < 4; k++) {
    const a = (k / 4) * Math.PI * 2 + Math.PI / 4;
    const top = new THREE.Vector3(Math.cos(a) * 1.45, 0, Math.sin(a) * 1.45);
    const bot = new THREE.Vector3(Math.cos(a) * 0.65, -4.2, Math.sin(a) * 0.65);
    const len = top.distanceTo(bot);
    const mid = top.clone().add(bot).multiplyScalar(0.5);
    const box = new THREE.BoxGeometry(0.06, len, 0.06);
    const gg = box.toNonIndexed();
    box.dispose();
    // the box's long axis (Y) along the rope
    _q.setFromUnitVectors(Y, _v.subVectors(bot, top).normalize());
    gg.applyQuaternion(_q);
    gg.translate(mid.x, mid.y, mid.z);
    const c = new Float32Array(gg.getAttribute('position').count * 3).fill(0.32);
    gg.setAttribute('color', new THREE.Float32BufferAttribute(c, 3));
    ropes.push(gg);
  }
  return merge(ropes);
}

/** Wicker basket with a burner frame (origin = the basket's top centre, 4.2 m under the mouth). */
function basketGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const add = (g: THREE.BufferGeometry, hex: number, x: number, y: number, z: number) => {
    const ng = g.index ? g.toNonIndexed() : g;
    if (ng !== g) g.dispose();
    ng.translate(x, y, z);
    _c.setHex(hex);
    const n = ng.getAttribute('position').count;
    const c = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      c[i * 3] = _c.r;
      c[i * 3 + 1] = _c.g;
      c[i * 3 + 2] = _c.b;
    }
    ng.setAttribute('color', new THREE.Float32BufferAttribute(c, 3));
    parts.push(ng);
  };
  add(new THREE.BoxGeometry(1.5, 1.1, 1.5), 0xa0784a, 0, -0.55, 0);
  add(new THREE.BoxGeometry(1.6, 0.14, 1.6), 0x6b4f35, 0, 0.02, 0);
  add(new THREE.CylinderGeometry(0.3, 0.36, 0.5, 8), 0x4a4d57, 0, 1.3, 0);
  for (const [x, z] of [[0.6, 0.6], [-0.6, 0.6], [0.6, -0.6], [-0.6, -0.6]]) add(new THREE.BoxGeometry(0.05, 1.1, 0.05), 0x5a4330, x, 0.6, z);
  return merge(parts);
}

function merge(list: THREE.BufferGeometry[]): THREE.BufferGeometry {
  let n = 0;
  for (const g of list) n += g.getAttribute('position').count;
  const pos = new Float32Array(n * 3);
  const col = new Float32Array(n * 3);
  let o = 0;
  for (const g of list) {
    const P = g.getAttribute('position').array as Float32Array;
    const C = g.getAttribute('color').array as Float32Array;
    pos.set(P, o * 3);
    col.set(C, o * 3);
    o += g.getAttribute('position').count;
    g.dispose();
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  out.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  out.computeVertexNormals(); // non-indexed: flat faces
  out.computeBoundingSphere();
  return out;
}

export class Balloons {
  private env: THREE.InstancedMesh | null = null;
  private basket: THREE.InstancedMesh | null = null;
  private list: Balloon[] = [];
  private forcedT = 0;
  private morningDone = false;
  private checkT = 0;
  readonly stats = { live: 0, popped: 0, spawned: 0 };

  constructor(private ctx: GameContext, private mat: THREE.Material) {}

  build(): void {
    const ctx = this.ctx;
    const mk = (geo: THREE.BufferGeometry, name: string) => {
      const m = new THREE.InstancedMesh(geo, this.mat, MAX);
      m.name = name;
      m.count = 0;
      m.frustumCulled = false;
      m.castShadow = true;
      m.receiveShadow = false;
      m.userData.noOriginShift = true; // instance matrices are LOCAL, written every frame
      m.userData.perfOwner = 'farmland';
      m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      m.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(MAX * 3).fill(1), 3);
      m.instanceColor.setUsage(THREE.DynamicDrawUsage);
      ctx.engine.scene.add(m);
      return m;
    };
    this.env = mk(envelopeGeometry(), 'farmland.balloons');
    this.basket = mk(basketGeometry(), 'farmland.baskets');
    for (let i = 0; i < MAX; i++) {
      const anchor = new THREE.Object3D();
      anchor.name = 'farmland.balloon.anchor';
      anchor.userData.noOriginShift = true;
      ctx.engine.scene.add(anchor);
      this.list.push({
        active: false, x: 0, y: 0, z: 0, base: 0, yaw: 0, spin: 0, ph: 0, hue: 0, popped: false, popT: 0, vy: 0, tumble: 0,
        bx: 0, by: 0, bz: 0, bvx: 0, bvy: 0, bvz: 0, bspin: 0, bang: 0, landed: false, envLanded: false, groundY: 0, fire: null, anchor, t: 0,
        handle: null, unreg: false,
      });
    }
  }

  get live(): number {
    let n = 0;
    for (const b of this.list) if (b.active && !b.popped) n++;
    return n;
  }

  private groundAt(x: number, z: number): number {
    try {
      const g = this.ctx.world.groundHeightAt(x, z);
      return Number.isFinite(g) ? g : 0;
    } catch {
      return 0;
    }
  }

  /** Spawn n balloons in front of the camera (0.6–2.4 km, ±75°), 150–600 m above the ground. Returns how many. */
  spawn(n: number, forced: boolean): number {
    if (!this.env) return 0;
    const cam = this.ctx.engine.camera;
    cam.getWorldDirection(_v).setY(0);
    if (_v.lengthSq() < 1e-6) _v.set(0, 0, -1);
    _v.normalize();
    const fwd = Math.atan2(_v.x, _v.z);
    const g0 = this.groundAt(cam.position.x, cam.position.z);
    const B = CFG.balloons;
    let made = 0;
    for (const b of this.list) {
      if (made >= n) break;
      if (b.active) continue;
      const a = fwd + (Math.random() - 0.5) * 2.6;
      const d = B.ring[0] + (B.ring[1] - B.ring[0]) * Math.sqrt(Math.random());
      b.x = cam.position.x + Math.sin(a) * d;
      b.z = cam.position.z + Math.cos(a) * d;
      b.base = g0 + B.alt[0] + (B.alt[1] - B.alt[0]) * Math.random();
      b.y = b.base;
      b.yaw = Math.random() * Math.PI * 2;
      b.spin = (Math.random() - 0.5) * 0.08;
      b.ph = Math.random() * 100;
      b.hue = HUES[(this.stats.spawned + made) % HUES.length];
      b.popped = false;
      b.popT = 0;
      b.vy = 0;
      b.tumble = 0;
      b.landed = false;
      b.envLanded = false;
      b.fire?.stop();
      b.fire = null;
      b.t = 0;
      b.active = true;
      this.register(b);
      made++;
    }
    this.stats.spawned += made;
    if (forced) this.forcedT = Math.max(this.forcedT, CFG.balloons.forcedS);
    return made;
  }

  /** The envelope as a D01 target: a 9.5 m sphere, 1 HP (any hit pops it; explosions set it alight). */
  private register(b: Balloon): void {
    const dmg = this.ctx.damage;
    if (!dmg || b.handle) return;
    b.unreg = false;
    b.handle = dmg.register({
      kind: 'misc',
      material: 'soft',
      center: _p.set(b.x, b.y + ENV_CENTRE, b.z),
      radius: 9.5,
      hp: 1,
      height: 23,
      onHit: (_h, hit) => {
        const k = hit.input.kind;
        this.pop(b, k === 'explosion' || k === 'beam' || k === 'fire' || k === 'electric');
      },
    });
  }

  /** Pop one (cause: a blast lights the envelope). */
  pop(b: Balloon, burning: boolean): void {
    if (!b.active || b.popped) return;
    b.unreg = true; // never unregister inside a D01 callback: next update
    b.popped = true;
    b.popT = 0;
    b.vy = -1;
    b.bx = b.x;
    b.by = b.y - 4.2;
    b.bz = b.z;
    const wind = this.ctx.env.wind;
    b.bvx = (wind ? wind.x : 0) * 0.3 * CFG.balloons.drift;
    b.bvz = (wind ? wind.z : 0) * 0.3 * CFG.balloons.drift;
    b.bvy = 0;
    b.bspin = (Math.random() - 0.5) * 3;
    b.bang = 0;
    b.groundY = this.groundAt(b.x, b.z);
    this.stats.popped++;
    const fx = this.ctx.fx;
    _p.set(b.x, b.y + ENV_CENTRE, b.z);
    fx.dust(_p, 1.6, b.hue);
    if (burning) {
      b.anchor.position.copy(_p);
      b.fire = fx.attachFire(b.anchor, FIRE_OFF, 3.5);
      fx.flash?.(_p.x, _p.y, _p.z, 4, 0.5, 120);
    }
    if (this.stats.popped === 1) this.ctx.events.emit('toast', { text: '🎈 POP! The balloons are coming down', ms: 1800 });
  }

  popAll(): number {
    let n = 0;
    for (const b of this.list) {
      if (b.active && !b.popped) {
        this.pop(b, true);
        n++;
      }
    }
    return n;
  }

  /** D01 hits (explosions, bullets, beams…) near an envelope pop it; explosions set it alight. */
  onHit(pos: THREE.Vector3, radius: number, kind: string): void {
    for (const b of this.list) {
      if (!b.active || b.popped) continue;
      const dx = pos.x - b.x;
      const dy = pos.y - (b.y + ENV_CENTRE);
      const dz = pos.z - b.z;
      const r = radius + 9.5;
      if (dx * dx + dy * dy + dz * dz < r * r) this.pop(b, kind === 'explosion' || kind === 'beam' || kind === 'fire' || kind === 'electric');
    }
  }

  originShift(dx: number, dz: number): void {
    for (const b of this.list) {
      if (!b.active) continue;
      b.x -= dx;
      b.z -= dz;
      b.bx -= dx;
      b.bz -= dz;
    }
  }

  clear(): void {
    for (const b of this.list) {
      b.active = false;
      b.fire?.stop();
      b.fire = null;
      b.handle?.unregister();
      b.handle = null;
    }
    this.forcedT = 0;
    if (this.env) this.env.count = 0;
    if (this.basket) this.basket.count = 0;
  }

  /** The morning schedule (every 2 s): clear farmland mornings get their balloons once per morning. */
  private schedule(dt: number): void {
    this.checkT -= dt;
    if (this.checkT > 0) return;
    this.checkT = 2;
    const env = this.ctx.env;
    const h = env.clockHours;
    if (h === undefined) return;
    const B = CFG.balloons;
    const morning = h >= B.from && h < B.to;
    if (!morning) {
      this.morningDone = false;
      return;
    }
    if (this.morningDone || this.live > 0) return;
    const kind = env.weather?.kind ?? 'clear';
    if (kind !== 'clear' && kind !== 'fewClouds') return;
    const w = this.ctx.terrain?.biomeWeightNear?.('farmland', 2500) ?? 0;
    if (w < 0.4) return;
    this.morningDone = true;
    this.spawn(this.countForQuality(), false);
  }

  countForQuality(): number {
    const name = this.ctx.quality.level;
    const C = CFG.balloons.count;
    return name === 'low' ? C.low : name === 'high' ? C.high : C.medium;
  }

  update(dt: number, realDt: number, focus: THREE.Vector3 | null): void {
    const env = this.env;
    const bas = this.basket;
    if (!env || !bas) return;
    this.schedule(realDt);
    if (this.forcedT > 0) this.forcedT -= dt;
    const B = CFG.balloons;
    const wind = this.ctx.env.wind;
    let wx = wind ? wind.x : 1;
    let wz = wind ? wind.z : 0.3;
    const wl = Math.sqrt(wx * wx + wz * wz) || 1;
    wx /= wl;
    wz /= wl;
    const h = this.ctx.env.clockHours ?? 7;
    const leaving = this.forcedT <= 0 && !(h >= B.from && h < B.to);
    const cam = this.ctx.engine.camera.position;
    const ecol = env.instanceColor!.array as Float32Array;
    const bcol = bas.instanceColor!.array as Float32Array;
    let ne = 0;
    let nb = 0;
    for (const b of this.list) {
      if (b.handle && (b.unreg || !b.active)) {
        b.handle.unregister();
        b.handle = null;
      }
      if (!b.active) continue;
      b.t += dt;
      if (!b.popped) {
        // drift with the wind, bob as the burner fires, turn slowly; after the morning they climb away
        b.x += wx * B.drift * dt;
        b.z += wz * B.drift * dt;
        if (leaving) b.base += 2.2 * dt;
        const burn = Math.sin(b.t * 0.21 + b.ph) * 6 + Math.sin(b.t * 0.057 + b.ph * 0.3) * 10;
        b.y += (b.base + burn - b.y) * Math.min(1, dt * 0.5);
        b.yaw += b.spin * dt;
        // anything flying through the envelope pops it (planes, jets, the hero)
        if (focus) {
          const dx = focus.x - b.x;
          const dy = focus.y - (b.y + ENV_CENTRE);
          const dz = focus.z - b.z;
          const r = B.popRange;
          if (dx * dx + dy * dy + dz * dz < r * r) this.pop(b, false);
        }
        const fx = b.x - cam.x;
        const fz = b.z - cam.z;
        if (leaving && (b.y - cam.y > 1400 || fx * fx + fz * fz > 5000 * 5000)) {
          b.active = false;
          b.handle?.unregister();
          b.handle = null;
          continue;
        }
        b.handle?.setPose(_p.set(b.x, b.y + ENV_CENTRE, b.z));
      }
      if (b.popped) {
        b.popT += dt;
        // the envelope: falls (fabric drag: terminal ~16 m/s), crumples, tumbles
        if (!b.envLanded) {
          b.vy = Math.max(-16, b.vy - 9.81 * 0.55 * dt);
          b.y += b.vy * dt;
          b.x += wx * B.drift * 0.6 * dt;
          b.z += wz * B.drift * 0.6 * dt;
          b.tumble = Math.min(1.25, b.tumble + dt * 0.6);
          if (b.y < b.groundY - 2) {
            b.y = b.groundY - 2;
            b.envLanded = true;
            this.ctx.fx.dust(_p.set(b.x, b.groundY + 1, b.z), 1.6, b.hue);
          }
        }
        // the basket: ballistic, tumbling, crashes into the field
        if (!b.landed) {
          b.bvy -= 9.81 * dt;
          b.bx += b.bvx * dt;
          b.by += b.bvy * dt;
          b.bz += b.bvz * dt;
          b.bang += b.bspin * dt;
          if (b.by < b.groundY + 0.6) {
            b.by = b.groundY + 0.6;
            b.landed = true;
            const fx = this.ctx.fx;
            _p.set(b.bx, b.groundY + 0.5, b.bz);
            fx.dust(_p, 1.4, 0xb8936a);
            const dmg = this.ctx.damage;
            if (dmg) {
              _v.set(0, 6, 0);
              dmg.debris.burst(_p, { count: 10, size: 0.35, look: 'wood', color: 0xa0784a, velocity: _v, speed: 7 });
              dmg.apply({ position: _p, radius: 3, impulse: 8, kind: 'impact', source: 'farmland.balloon' });
            }
          }
        }
        if (b.fire) b.anchor.position.set(b.x, b.y + ENV_CENTRE * (1 - 0.6 * b.tumble), b.z);
        if (b.popT > 40) {
          b.active = false;
          b.fire?.stop();
          b.fire = null;
          continue;
        }
      }
      // envelope instance
      const k = b.popped ? Math.min(1, b.popT / 1.6) : 0;
      _q.setFromAxisAngle(Y, b.yaw);
      if (b.popped) _q.multiply(_q2.setFromAxisAngle(X, b.tumble));
      _s.set(1 - 0.65 * k, b.envLanded ? 0.12 : 1 - 0.45 * k, 1 - 0.65 * k);
      _m.compose(_p.set(b.x, b.y, b.z), _q, _s);
      env.setMatrixAt(ne, _m);
      _c.setHex(b.hue);
      const burnt = b.fire ? Math.min(0.85, b.popT * 0.25) : 0;
      ecol[ne * 3] = _c.r * (1 - burnt) + 0.06 * burnt;
      ecol[ne * 3 + 1] = _c.g * (1 - burnt) + 0.05 * burnt;
      ecol[ne * 3 + 2] = _c.b * (1 - burnt) + 0.05 * burnt;
      ne++;
      // basket instance (hangs under the mouth until the pop)
      if (b.popped) {
        _q.setFromAxisAngle(Y, b.yaw).multiply(_q2.setFromAxisAngle(Z, b.bang));
        _p.set(b.bx, b.by, b.bz);
      } else {
        _q.setFromAxisAngle(Y, b.yaw);
        _p.set(b.x, b.y - 4.2, b.z);
      }
      _m.compose(_p, _q, _s.set(1, 1, 1));
      bas.setMatrixAt(nb, _m);
      bcol[nb * 3] = 1;
      bcol[nb * 3 + 1] = 1;
      bcol[nb * 3 + 2] = 1;
      nb++;
    }
    if (ne === 0 && env.count === 0) return;
    env.count = ne;
    bas.count = nb;
    env.instanceMatrix.needsUpdate = true;
    env.instanceColor!.needsUpdate = true;
    bas.instanceMatrix.needsUpdate = true;
    bas.instanceColor!.needsUpdate = true;
    this.stats.live = this.live;
  }

  dispose(): void {
    this.clear();
    for (const b of this.list) b.anchor.removeFromParent();
    this.list.length = 0;
    for (const m of [this.env, this.basket]) {
      if (!m) continue;
      m.removeFromParent();
      m.geometry.dispose();
      m.dispose();
    }
    this.env = null;
    this.basket = null;
  }
}
