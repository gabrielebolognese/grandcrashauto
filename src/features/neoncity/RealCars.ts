import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, groups, RAPIER } from '../../core/Physics';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { GameContext } from '../../game/contracts';
import { FAR_SQUASH_PARS } from '../../terrain/horizon';
import { nearestWayPoint, wayPoint, type Metro } from './gen';
import type { Ways } from './Ways';

/**
 * B27 · Real cars in the light trails: while you are on (or just above) an expressway deck, the streaks within 250 m of
 * you on that way are hidden and up to 12 physical cars take their places (same lane, same position, same speed), so
 * the river of light you drive in is solid: ram them, shoot them, push them off the deck. A car drives its lane
 * (velocity + heading imposed each fixed step) until something knocks it off its line (> 6 m/s off the commanded
 * velocity: a ram, a blast): then it is a free rigid body that tumbles and falls. Out of the window again, an intact
 * car hands its place back to its streak. ONE InstancedMesh (the car factory's instancing geometry, a neon rim in the
 * car's light colour); ≤ 12 dynamic bodies.
 */

const MAX = 12;
const WINDOW = 250;

const VERT = /* glsl */ `
${FAR_SQUASH_PARS}
attribute float paintMask;
varying vec3 vN;
varying vec3 vW;
varying vec3 vCol;
varying vec3 vTint;
varying float vMask;
void main() {
  vec4 wp = modelMatrix * instanceMatrix * vec4(position, 1.0);
  vW = wp.xyz;
  vN = normalize(mat3(modelMatrix) * mat3(instanceMatrix) * normal);
  vec3 c = vec3(1.0);
#if defined(USE_COLOR_ALPHA)
  c = color.rgb;
#elif defined(USE_COLOR)
  c = color;
#endif
  vCol = c;
  vec3 t = vec3(1.0);
#ifdef USE_INSTANCING_COLOR
  t = instanceColor;
#endif
  vTint = t;
  vMask = paintMask;
  gl_Position = projectionMatrix * farSquash(viewMatrix * wp);
}
`;

const FRAG = /* glsl */ `
varying vec3 vN;
varying vec3 vW;
varying vec3 vCol;
varying vec3 vTint;
varying float vMask;
void main() {
  vec3 N = normalize(vN);
  vec3 V = normalize(cameraPosition - vW);
  float fres = pow(1.0 - abs(dot(N, V)), 2.5);
  // black glass bodies, a neon rim in the car's colour, lamps lit
  vec3 c = vec3(0.012, 0.012, 0.02) + vCol * 0.04;
  c += vTint * fres * 2.2;
  float lamp = 1.0 - smoothstep(0.05, 0.12, abs(vMask - 0.25));
  c += vCol * lamp * 5.0;
  float glass = 1.0 - smoothstep(0.05, 0.12, abs(vMask - 0.5));
  c = mix(c, vec3(0.02, 0.03, 0.06) + vTint * 0.15, glass * 0.7);
  gl_FragColor = vec4(c, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

interface Car {
  streak: number;
  way: number;
  body: RAPIER_T.RigidBody | null;
  wrecked: boolean;
  t: number;
  speed: number;
  off: number;
}

const _p = { x: 0, y: 0, z: 0, dx: 0, dz: 1 };
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _m = new THREE.Matrix4();
const _v = new THREE.Vector3();
const _s = new THREE.Vector3(1, 1, 1);
const _vel = { x: 0, y: 0, z: 0 };
const _lv = { x: 0, y: 0, z: 0 };
const _tr = { x: 0, y: 0, z: 0 };
const _rq = { x: 0, y: 0, z: 0, w: 1 };
const NW = { way: 0, s: 0, d: 0 };

export class RealCars {
  mesh: THREE.InstancedMesh | null = null;
  private mat: THREE.ShaderMaterial | null = null;
  readonly cars: Car[] = [];
  private scanT = 0;
  metro: Metro | null = null;
  spawned = 0;
  wrecks = 0;

  constructor(private readonly ctx: GameContext, private readonly ways: Ways) {}

  init(): void {
    let geo: THREE.BufferGeometry | null = null;
    try {
      const models = this.ctx.cars?.models ?? [];
      const id = models[0]?.id;
      if (id !== undefined) geo = this.ctx.cars.instancingGeometry?.(id) ?? null;
    } catch {
      geo = null;
    }
    if (!geo) {
      const b = new THREE.BoxGeometry(2, 1.4, 4.4).translate(0, 0.7, 0);
      b.deleteAttribute('uv');
      b.setAttribute('paintMask', new THREE.Float32BufferAttribute(new Float32Array(b.getAttribute('position').count).fill(1), 1));
      geo = b;
    }
    if (!geo.getAttribute('paintMask')) geo.setAttribute('paintMask', new THREE.Float32BufferAttribute(new Float32Array(geo.getAttribute('position').count).fill(1), 1));
    this.mat = new THREE.ShaderMaterial({
      name: 'neoncity.cars',
      uniforms: { uTSquash: { value: new THREE.Vector3(1e6, 1e6 + 1, 1000) } },
      vertexShader: VERT,
      fragmentShader: FRAG,
      vertexColors: !!geo.getAttribute('color'),
      fog: false,
    });
    const mesh = new THREE.InstancedMesh(geo, this.mat, MAX);
    mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(MAX * 3), 3);
    mesh.count = 0;
    mesh.visible = false;
    mesh.frustumCulled = false;
    mesh.name = 'neoncity.cars';
    mesh.userData.perfOwner = 'neoncity';
    mesh.userData.noOriginShift = true;
    this.mesh = mesh;
    this.ctx.engine.scene.add(mesh);
  }

  material(): THREE.ShaderMaterial | null {
    return this.mat;
  }

  setMetro(m: Metro | null): void {
    this.clear();
    this.metro = m;
  }

  /** Per frame: pick the window (every 0.3 s), spawn / despawn, draw. fx/fy/fz = focus ABSOLUTE (y = height). */
  update(dt: number, fx: number, fy: number, fz: number): void {
    const m = this.metro;
    if (!m || !this.mesh) return;
    this.scanT -= dt;
    if (this.scanT <= 0) {
      this.scanT = 0.3;
      this.scan(m, fx, fy, fz);
    }
    this.draw();
  }

  private scan(m: Metro, fx: number, fy: number, fz: number): void {
    nearestWayPoint(m, fx, fz, NW);
    const w = m.ways[NW.way];
    let on = false;
    if (w && NW.d < 40) {
      wayPoint(w, NW.s, _p);
      on = Math.abs(fy - _p.y) < 30;
    }
    const H = this.ways.hide.value;
    if (!on) {
      H.w = 0;
      // keep wrecks a while, give intact cars back to their streaks
      for (let i = this.cars.length - 1; i >= 0; i--) if (!this.cars[i].wrecked || GLOBAL_UNIFORMS.uTime.value - this.cars[i].t > 40) this.remove(i);
      return;
    }
    const s0 = NW.s - WINDOW;
    const s1 = NW.s + WINDOW;
    H.set(w.idx, s0, s1, 1);
    const sd = this.ways.sData;
    const n = this.ways.streakCount;
    const t = GLOBAL_UNIFORMS.uTime.value;
    // drop cars that left the window (intact) or are old wrecks
    for (let i = this.cars.length - 1; i >= 0; i--) {
      const c = this.cars[i];
      if (c.wrecked) {
        if (t - c.t > 40) this.remove(i);
        continue;
      }
      const head = this.head(sd, c.streak, w.len, w.closed, t);
      if (c.way !== w.idx || !inWin(head, s0, s1, w.len, w.closed)) this.remove(i);
    }
    // spawn the streaks inside the window, nearest first
    for (let k = 0; k < n && this.cars.length < MAX; k++) {
      if (sd[k * 4] !== w.idx) continue;
      if (this.cars.some((c) => c.streak === k)) continue;
      const head = this.head(sd, k, w.len, w.closed, t);
      if (!inWin(head, s0, s1, w.len, w.closed)) continue;
      this.spawn(m, w.idx, k, head, sd[k * 4 + 2], sd[k * 4 + 3]);
    }
  }

  private head(sd: Float32Array, k: number, len: number, closed: boolean, t: number): number {
    const s = sd[k * 4 + 1] + sd[k * 4 + 2] * t;
    const h = ((s % len) + len) % len;
    return closed ? h : h;
  }

  private spawn(m: Metro, way: number, k: number, s: number, speed: number, off: number): void {
    const w = m.ways[way];
    const phys = this.ctx.physics;
    if (!phys?.world) return;
    const o = this.ctx.origin.offset;
    wayPoint(w, s, _p);
    const fwd = speed >= 0 ? 1 : -1;
    const x = _p.x - _p.dz * off - o.x;
    const z = _p.z + _p.dx * off - o.z;
    const yaw = Math.atan2(_p.dx * fwd, _p.dz * fwd);
    _q.setFromEuler(_e.set(0, yaw, 0));
    const bd = RAPIER.RigidBodyDesc.dynamic().setTranslation(x, _p.y + 0.9, z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }).setLinvel(_p.dx * speed, 0, _p.dz * speed).setCcdEnabled(true);
    const body = phys.world.createRigidBody(bd);
    const cd = RAPIER.ColliderDesc.cuboid(0.95, 0.6, 2.2).setTranslation(0, 0, 0).setDensity(260).setFriction(0.6).setCollisionGroups(groups(G.PROP));
    const col = phys.world.createCollider(cd, body);
    phys.tag(col, { kind: 'prop', material: 'metal', data: { neoncity: 'car' } });
    this.cars.push({ streak: k, way, body, wrecked: false, t: GLOBAL_UNIFORMS.uTime.value, speed: Math.abs(speed), off });
    this.spawned++;
  }

  private remove(i: number): void {
    const c = this.cars[i];
    if (c.body) {
      const b = this.ctx.physics.world.getRigidBody(c.body.handle);
      if (b) this.ctx.physics.world.removeRigidBody(b);
    }
    c.body = null;
    this.cars.splice(i, 1);
  }

  /** Fixed step: intact cars follow their lanes; a car knocked off its line becomes a wreck. */
  fixedUpdate(): void {
    const m = this.metro;
    if (!m || !this.cars.length) return;
    const sd = this.ways.sData;
    const t = GLOBAL_UNIFORMS.uTime.value;
    const o = this.ctx.origin.offset;
    for (const c of this.cars) {
      const b = c.body ? this.ctx.physics.world.getRigidBody(c.body.handle) : null;
      if (!b || c.wrecked) continue;
      const w = m.ways[c.way];
      const v = b.linvel(_lv as never) as unknown as { x: number; y: number; z: number };
      const s = this.head(sd, c.streak, w.len, w.closed, t);
      wayPoint(w, s, _p);
      const sp = sd[c.streak * 4 + 2];
      const vx = _p.dx * sp;
      const vz = _p.dz * sp;
      // knocked off the line? (a ram, a blast, falling off a broken span)
      const dev = Math.sqrt((v.x - vx) ** 2 + (v.z - vz) ** 2 + Math.min(0, v.y + 3) ** 2);
      if (dev > 6) {
        c.wrecked = true;
        c.t = t;
        this.wrecks++;
        continue;
      }
      // pull toward the lane point (it may have drifted) + its velocity, heading along the lane
      const p = b.translation(_tr as never) as unknown as { x: number; y: number; z: number };
      const tx = _p.x - _p.dz * c.off - o.x;
      const tz = _p.z + _p.dx * c.off - o.z;
      _vel.x = vx + (tx - p.x) * 2;
      _vel.y = v.y;
      _vel.z = vz + (tz - p.z) * 2;
      b.setLinvel(_vel, true);
      const fwd = sp >= 0 ? 1 : -1;
      _q.setFromEuler(_e.set(0, Math.atan2(_p.dx * fwd, _p.dz * fwd), 0));
      b.setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }, true);
      b.setAngvel({ x: 0, y: 0, z: 0 }, true);
    }
  }

  /** A blast wrecks every car it reaches (LOCAL). */
  blast(x: number, y: number, z: number, radius: number): void {
    const t = GLOBAL_UNIFORMS.uTime.value;
    for (const c of this.cars) {
      const b = c.body ? this.ctx.physics.world.getRigidBody(c.body.handle) : null;
      if (!b) continue;
      const p = b.translation(_tr as never) as unknown as { x: number; y: number; z: number };
      const d = Math.sqrt((p.x - x) ** 2 + (p.y - y) ** 2 + (p.z - z) ** 2);
      if (d > radius * 1.5 + 5) continue;
      const k = Math.max(0, 1 - d / (radius * 1.5 + 5)) * 22;
      _v.set(p.x - x, Math.abs(p.y - y) + 6, p.z - z).normalize().multiplyScalar(k * b.mass());
      b.applyImpulse(_v, true);
      b.applyTorqueImpulse({ x: (Math.random() - 0.5) * k * b.mass() * 2, y: 0, z: (Math.random() - 0.5) * k * b.mass() * 2 }, true);
      if (!c.wrecked) {
        c.wrecked = true;
        c.t = t;
        this.wrecks++;
      }
    }
  }

  private draw(): void {
    const mesh = this.mesh!;
    const M = mesh.instanceMatrix.array as Float32Array;
    const C = mesh.instanceColor!.array as Float32Array;
    const sd = this.ways.sData;
    let n = 0;
    for (const c of this.cars) {
      const b = c.body ? this.ctx.physics.world.getRigidBody(c.body.handle) : null;
      if (!b) continue;
      const p = b.translation(_tr as never) as unknown as { x: number; y: number; z: number };
      const r = b.rotation(_rq as never) as unknown as { x: number; y: number; z: number; w: number };
      _m.compose(_v.set(p.x, p.y - 0.6, p.z), _q.set(r.x, r.y, r.z, r.w), _s);
      _m.toArray(M, n * 16);
      // the rim: white-blue heads one way, red tails the other, neon cars in their colour (from the streak)
      const fwd = sd[c.streak * 4 + 2] >= 0;
      const neon = (c.streak * 2654435761) % 100 < 12;
      C[n * 3] = neon ? 1.6 : fwd ? 0.6 : 2.2;
      C[n * 3 + 1] = neon ? 0.2 : fwd ? 1.2 : 0.15;
      C[n * 3 + 2] = neon ? 1.8 : fwd ? 2.2 : 0.2;
      n++;
    }
    mesh.count = n;
    mesh.visible = n > 0;
    if (n > 0) {
      mesh.instanceMatrix.needsUpdate = true;
      mesh.instanceColor!.needsUpdate = true;
    }
  }

  clear(): void {
    for (let i = this.cars.length - 1; i >= 0; i--) this.remove(i);
    this.ways.hide.value.w = 0;
  }

  dispose(): void {
    this.clear();
    this.mesh?.removeFromParent();
    this.mesh?.dispose();
    this.mat?.dispose();
  }
}

function inWin(s: number, s0: number, s1: number, len: number, closed: boolean): boolean {
  if (!closed) return s >= s0 && s <= s1;
  const mid = (s0 + s1) * 0.5;
  let d = s - mid;
  d = ((d % len) + len * 1.5) % len - len * 0.5;
  return Math.abs(d) <= (s1 - s0) * 0.5;
}
