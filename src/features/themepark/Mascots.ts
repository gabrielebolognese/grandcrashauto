import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { reportError } from '../../core/debugOverlay';
import { G, RAPIER, groups } from '../../core/Physics';
import type { DestructibleHandle } from '../damage/types';
import { PARK } from './config';
import { Geo, PAL } from './geo';
import { LAYOUT } from './gen';
import { mascotMaterial, type MascotUniforms } from './materials';
import type { Park } from './Park';
import type { Ride } from './types';

type MascotDef = (typeof LAYOUT.mascots)[number];
type Mode = 'tethered' | 'free' | 'deflating' | 'flopped' | 'gone';

interface Mascot {
  def: MascotDef;
  mesh: THREE.Mesh;
  u: MascotUniforms;
  mat: THREE.MeshStandardMaterial;
  mode: Mode;
  pos: THREE.Vector3;
  vel: THREE.Vector3;
  yaw: number;
  yawV: number;
  tiltX: number;
  tiltZ: number;
  scale: number;
  mass: number;
  k: number;
  /** Rest length of each tether (m). */
  rest: number;
  t: number;
  thrust: THREE.Vector3;
  thrustT: number;
  /** Deflate landing: on the carousel roof? */
  onCarousel: boolean;
  flopYaw: number;
  bodyH: DestructibleHandle | null;
  tetherH: DestructibleHandle | null;
  body: RAPIER_T.RigidBody | null;
  restoring: boolean;
}

const TETHER = [[1, 1], [-1, 1], [1, -1], [-1, -1]] as const;
const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _f = new THREE.Vector3();
const _w = new THREE.Vector3();
const _e = new THREE.Euler();
const _q = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _s = new THREE.Vector3();

/**
 * S10 · Three giant inflatable mascots bobbing on four tethers each: Bloop the blue blob, Sunny the smiling sun, Pip
 * the cloud-cat (original designs). My own float model (site frame): density 8 kg/m³, buoyancy 1.05 × weight, linear
 * damping 1.5 toward the env wind, four spring tethers to ground anchors; a kinematic ball collider shoves cars and
 * catches planes. D01: the tethers (hit them → it slips free and drifts up with the wind, gone above 1 km) and the
 * body (shoot it → a 4 s squealing, spinning deflate flight around the park that ends flopped onto the carousel, which
 * spins up wild and flings its horses).
 */
export class Mascots implements Ride {
  readonly list: Mascot[] = [];
  private lines: THREE.LineSegments | null = null;
  private linePos: Float32Array = new Float32Array(0);
  private hidden = false;

  constructor(readonly park: Park) {}

  prepare(): void {
    const park = this.park;
    const n = park.host.ctx.quality.level === 'low' ? 2 : LAYOUT.mascots.length;
    for (let i = 0; i < n; i++) {
      const def = LAYOUT.mascots[i];
      const g = new Geo();
      buildMascot(g, def);
      const u: MascotUniforms = { uPress: { value: 1 }, uCrumple: { value: 0 }, uSeed: { value: i * 3.7 } };
      const mat = mascotMaterial(u);
      const mesh = new THREE.Mesh(g.toGeometry(), mat);
      mesh.name = `themepark-mascot-${def.name}`;
      mesh.castShadow = true;
      mesh.position.set(def.x, def.float, def.z);
      park.root.add(mesh);
      const R = def.size / 2;
      const mass = PARK.mascotDensity * (4 / 3) * Math.PI * R * R * R * 0.6;
      const att = R * 0.62;
      const restY = def.float - R * 0.8;
      const rest = Math.sqrt(restY * restY + (R * 0.85 - att) ** 2 * 2);
      this.list.push({
        def, mesh, u, mat, mode: 'tethered', pos: new THREE.Vector3(def.x, def.float, def.z), vel: new THREE.Vector3(), yaw: 0, yawV: 0, tiltX: 0, tiltZ: 0,
        scale: 1, mass, k: ((PARK.buoyancy - 1) * mass * 9.81) / 4 / 0.5, rest, t: 0, thrust: new THREE.Vector3(), thrustT: 0, onCarousel: false, flopYaw: 0,
        bodyH: null, tetherH: null, body: null, restoring: false,
      });
    }
    // tethers: 4 lines per mascot
    this.linePos = new Float32Array(this.list.length * 4 * 6);
    const lg = new THREE.BufferGeometry();
    const attr = new THREE.BufferAttribute(this.linePos, 3);
    attr.setUsage(THREE.DynamicDrawUsage);
    lg.setAttribute('position', attr);
    lg.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 4000);
    const lm = new THREE.LineBasicMaterial({ color: 0x3b3f4a });
    lm.name = 'themepark-tether';
    this.lines = new THREE.LineSegments(lg, lm);
    this.lines.name = 'themepark-tethers';
    this.lines.frustumCulled = false;
    park.root.add(this.lines);
  }

  place(): void {
    const park = this.park;
    const D = park.host.ctx.damage;
    if (!D) return;
    for (const m of this.list) {
      const R = m.def.size / 2;
      try {
        m.bodyH = D.register({
          kind: 'misc', material: 'soft', center: park.toLocal(m.pos.x, m.pos.y, m.pos.z, new THREE.Vector3()), radius: R * 0.9, hp: PARK.mascotHp, owner: m,
          onHit: () => {},
          onDestroyed: () => this.deflate(m),
          onRestore: () => {},
        });
        m.tetherH = D.register({
          kind: 'misc', material: 'soft', center: park.toLocal(m.def.x, 6, m.def.z, new THREE.Vector3()), half: new THREE.Vector3(R, 6, R), yaw: park.site.yaw,
          hp: PARK.tetherHp, owner: m, noTarget: true,
          onHit: () => {},
          onDestroyed: () => this.free(m),
          onRestore: () => {},
        });
      } catch (err) {
        reportError('[themepark] mascot register failed', err);
      }
    }
  }

  // ─────────────────────────────── actions ───────────────────────────────
  /** Snap the tethers: it drifts up with the wind. */
  free(m: Mascot): boolean {
    if (m.mode !== 'tethered' || m.restoring) return false;
    m.mode = 'free';
    m.t = 0;
    if (m.tetherH && !m.tetherH.dead) m.tetherH.kill(undefined, { silent: true });
    const p = this.park.toLocal(m.pos.x, m.pos.y, m.pos.z, _v);
    this.park.host.sound?.snap(p);
    this.park.host.moment(`🎈 ${m.def.name} slipped its tethers!`, 0, p);
    this.park.host.ctx.events.emit('themepark.mascot', { key: this.park.key, name: m.def.name, state: 'free' });
    return true;
  }

  /** Puncture: the 4 s squealing deflate flight that ends on the carousel. */
  deflate(m: Mascot): boolean {
    if ((m.mode !== 'tethered' && m.mode !== 'free') || m.restoring) return false;
    m.mode = 'deflating';
    m.t = 0;
    m.thrustT = 0;
    m.yawV = (Math.random() < 0.5 ? -1 : 1) * (6 + Math.random() * 4);
    if (m.bodyH && !m.bodyH.dead) m.bodyH.kill(undefined, { silent: true });
    if (m.tetherH && !m.tetherH.dead) m.tetherH.kill(undefined, { silent: true });
    const p = this.park.toLocal(m.pos.x, m.pos.y, m.pos.z, _v);
    this.park.host.sound?.squeal(p, PARK.deflateS);
    this.park.host.moment(`🎈 ${m.def.name} is deflating!`, 0.6, p);
    this.park.host.ctx.events.emit('themepark.mascot', { key: this.park.key, name: m.def.name, state: 'deflating' });
    return true;
  }

  /** By number (1-based) or name; 'all'. */
  find(q: string): Mascot[] {
    const s = q.trim().toLowerCase();
    if (!s || s === 'all') return this.list.slice();
    const n = parseInt(s, 10);
    if (Number.isFinite(n)) return this.list[n - 1] ? [this.list[n - 1]] : [];
    return this.list.filter((m) => m.def.name.toLowerCase().startsWith(s) || m.def.kind === s);
  }

  // ─────────────────────────────── simulation ───────────────────────────────
  update(dt: number): void {
    if (this.hidden) return;
    const park = this.park;
    const ctx = park.host.ctx;
    const h = Math.min(dt, 0.05);
    const wl = ctx.env.wind;
    park.dirToSite(wl?.x ?? 2, 0, wl?.z ?? 1, _w);
    for (let i = 0; i < this.list.length; i++) {
      const m = this.list[i];
      if (m.mode === 'gone') continue;
      m.t += h;
      const R = m.def.size / 2;
      if (m.mode === 'tethered' || m.mode === 'free') {
        const B = m.mode === 'free' ? 1.6 : PARK.buoyancy;
        _f.set(0, (B - 1) * m.mass * 9.81, 0);
        // drag toward the wind (+ a slow gusty sway)
        const gust = 1 + 0.5 * Math.sin(m.t * 0.37 + i * 2) + 0.3 * Math.sin(m.t * 1.13 + i);
        _f.x += PARK.damping * m.mass * (_w.x * gust - m.vel.x);
        _f.y += PARK.damping * m.mass * (0 - m.vel.y);
        _f.z += PARK.damping * m.mass * (_w.z * gust - m.vel.z);
        if (m.mode === 'tethered') {
          for (const [sx, sz] of TETHER) {
            const ax = m.def.x + sx * R * 0.85, az = m.def.z + sz * R * 0.85;
            const px = m.pos.x + sx * R * 0.62, py = m.pos.y - R * 0.8, pz = m.pos.z + sz * R * 0.62;
            const dx = ax - px, dy = 0 - py, dz = az - pz;
            const L = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
            const st = L - m.rest;
            if (st > 0) {
              const k = m.k * st;
              _f.x += (dx / L) * k;
              _f.y += (dy / L) * k;
              _f.z += (dz / L) * k;
            }
          }
        }
        m.vel.addScaledVector(_f, h / m.mass);
        m.pos.addScaledVector(m.vel, h);
        m.yaw += Math.sin(m.t * 0.4 + i) * 0.12 * h + (m.mode === 'free' ? 0.15 * h : 0);
        m.tiltX = (m.pos.z - m.def.z) * 0.012 + Math.sin(m.t * 0.9 + i) * 0.03;
        m.tiltZ = -(m.pos.x - m.def.x) * 0.012 + Math.sin(m.t * 0.7 + i * 3) * 0.03;
        m.u.uPress.value = 1;
        if (m.mode === 'free' && m.pos.y > PARK.despawnAlt) this.gone(m);
      } else if (m.mode === 'deflating') {
        const T = PARK.deflateS;
        const f = Math.min(1, m.t / T);
        m.scale = 1 - 0.8 * f * f * (3 - 2 * f);
        m.u.uCrumple.value = f;
        m.u.uPress.value = 1 + f * 3;
        // wild thrust, re-aimed every 0.25 s, then homing onto the carousel roof for the last 1.5 s
        m.thrustT -= h;
        if (m.thrustT <= 0) {
          m.thrustT = 0.2 + Math.random() * 0.15;
          m.thrust.set(Math.random() - 0.5, Math.random() * 0.9 - 0.2, Math.random() - 0.5).normalize().multiplyScalar(PARK.thrust);
        }
        const left = T - m.t;
        const roof = park.carousel.roofSite(_v2);
        if (left < 1.5) {
          const tl = Math.max(0.15, left);
          _f.set((roof.x - m.pos.x) / tl, (roof.y + 2 - m.pos.y) / tl, (roof.z - m.pos.z) / tl);
          m.vel.lerp(_f, Math.min(1, h * 6));
        } else {
          m.vel.addScaledVector(m.thrust, h);
          m.vel.y -= 9.81 * f * 0.6 * h;
          m.vel.multiplyScalar(Math.exp(-h * 0.4));
        }
        m.pos.addScaledVector(m.vel, h);
        const floor = park.groundAt(m.pos.x, m.pos.z) + R * m.scale * 0.6;
        if (m.pos.y < floor) {
          m.pos.y = floor;
          m.vel.y = Math.abs(m.vel.y) * 0.4;
        }
        m.yaw += m.yawV * h;
        m.tiltX = Math.sin(m.t * 9) * 0.7;
        m.tiltZ = Math.cos(m.t * 7.3) * 0.7;
        if (m.t >= T) this.flop(m, roof);
      } else if (m.mode === 'flopped') {
        m.u.uCrumple.value = 1;
      }
      this.pose(m);
    }
    this.updateLines();
  }

  private flop(m: Mascot, roof: THREE.Vector3): void {
    const park = this.park;
    const d = Math.sqrt((m.pos.x - roof.x) ** 2 + (m.pos.z - roof.z) ** 2);
    m.mode = 'flopped';
    m.onCarousel = d < 16;
    m.flopYaw = m.yaw;
    m.scale = 0.2;
    if (m.onCarousel) park.carousel.goMad(1);
    else m.pos.y = park.groundAt(m.pos.x, m.pos.z) + 0.5;
    const p = park.toLocal(m.pos.x, m.pos.y, m.pos.z, _v);
    park.host.ctx.fx.dust(p, 0.8, 0xffffff);
    park.host.sound?.flop(p);
    this.dropBody(m);
    park.host.ctx.events.emit('themepark.mascot', { key: park.key, name: m.def.name, state: m.onCarousel ? 'flopped on the carousel' : 'flopped' });
  }

  private gone(m: Mascot): void {
    m.mode = 'gone';
    m.mesh.visible = false;
    this.dropBody(m);
  }

  /** Mesh pose (site frame) + the kinematic body + D01 handle (LOCAL). */
  private pose(m: Mascot): void {
    const park = this.park;
    const mesh = m.mesh;
    if (m.mode === 'flopped' && m.onCarousel) {
      // ride the carousel roof, squashed flat
      _e.set(0.1, m.flopYaw, -0.08, 'YXZ');
      _q.setFromEuler(_e);
      _m2.compose(_v.set(0, LAYOUT.carousel.h + 1.6, 0), _q, _s.set(0.34, 0.12, 0.34));
      _m.multiplyMatrices(park.carousel.rotor, _m2);
      _m.decompose(mesh.position, mesh.quaternion, mesh.scale);
      return;
    }
    if (m.mode === 'flopped') {
      mesh.position.copy(m.pos);
      _e.set(0.05, m.flopYaw, 0.05, 'YXZ');
      mesh.quaternion.setFromEuler(_e);
      mesh.scale.set(0.34, 0.1, 0.34);
      return;
    }
    mesh.position.copy(m.pos);
    _e.set(m.tiltX, m.yaw, m.tiltZ, 'YXZ');
    mesh.quaternion.setFromEuler(_e);
    mesh.scale.setScalar(m.scale);
    park.toLocal(m.pos.x, m.pos.y, m.pos.z, _v);
    if (m.bodyH && !m.bodyH.dead) m.bodyH.setPose(_v);
    if (m.body) {
      try {
        m.body.setNextKinematicTranslation({ x: _v.x, y: _v.y, z: _v.z });
      } catch {
        m.body = null;
      }
    }
  }

  private updateLines(): void {
    const a = this.linePos;
    let o = 0;
    for (const m of this.list) {
      const R = m.def.size / 2;
      for (const [sx, sz] of TETHER) {
        const px = m.pos.x + sx * R * 0.62 * m.scale, py = m.pos.y - R * 0.8 * m.scale, pz = m.pos.z + sz * R * 0.62 * m.scale;
        if (m.mode === 'tethered') {
          a[o] = px;
          a[o + 1] = py;
          a[o + 2] = pz;
          a[o + 3] = m.def.x + sx * R * 0.85;
          a[o + 4] = 0.05;
          a[o + 5] = m.def.z + sz * R * 0.85;
        } else if (m.mode === 'free') {
          // dangling ends
          const sw = Math.sin(m.t * 2 + sx + sz * 2) * 2;
          a[o] = px;
          a[o + 1] = py;
          a[o + 2] = pz;
          a[o + 3] = px + sw - this.windX() * 0.6;
          a[o + 4] = py - 10;
          a[o + 5] = pz + sw * 0.5 - this.windZ() * 0.6;
        } else {
          for (let k = 0; k < 6; k++) a[o + k] = 0;
        }
        o += 6;
      }
    }
    const attr = this.lines?.geometry.getAttribute('position');
    if (attr) attr.needsUpdate = true;
  }

  private windX(): number {
    return this.park.host.ctx.env.wind?.x ?? 0;
  }

  private windZ(): number {
    return this.park.host.ctx.env.wind?.z ?? 0;
  }

  // ─────────────────────────────── physics ───────────────────────────────
  physics(on: boolean): void {
    const ctx = this.park.host.ctx;
    const w = ctx.physics?.world;
    for (const m of this.list) {
      if (!on) {
        this.dropBody(m);
        continue;
      }
      if (m.body || !w || m.mode === 'gone' || m.mode === 'flopped') continue;
      try {
        this.park.toLocal(m.pos.x, m.pos.y, m.pos.z, _v);
        const b = w.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(_v.x, _v.y, _v.z));
        const c = w.createCollider(RAPIER.ColliderDesc.ball((m.def.size / 2) * 0.82).setRestitution(0.8).setCollisionGroups(groups(G.WORLD, G.ALL)), b);
        ctx.physics.tag(c, { kind: 'staticProp', material: 'plastic' });
        m.body = b;
        m.bodyH?.bindCollider(c.handle);
      } catch (err) {
        reportError('[themepark] mascot body failed', err);
      }
    }
  }

  private dropBody(m: Mascot): void {
    if (!m.body) return;
    try {
      this.park.host.ctx.physics.removeBody(m.body);
    } catch {
      /* gone */
    }
    m.body = null;
  }

  /** LOCAL centre of mascot i (aiming). */
  posOf(m: Mascot, out: THREE.Vector3): THREE.Vector3 {
    return this.park.toLocal(m.pos.x, m.pos.y, m.pos.z, out);
  }

  state(): string {
    return this.list.map((m) => `${m.def.name} ${m.mode}`).join(', ');
  }

  info(): Record<string, string> {
    const o: Record<string, string> = {};
    for (const m of this.list) o[m.def.name] = m.mode === 'free' ? `free at ${Math.round(m.pos.y)} m` : m.mode;
    return o;
  }

  setHidden(on: boolean): void {
    this.hidden = on;
  }

  restore(): void {
    for (const m of this.list) {
      m.restoring = true;
      try {
        m.mode = 'tethered';
        m.pos.set(m.def.x, m.def.float, m.def.z);
        m.vel.set(0, 0, 0);
        m.scale = 1;
        m.t = 0;
        m.u.uCrumple.value = 0;
        m.mesh.visible = true;
        if (m.bodyH?.dead) m.bodyH.restore();
        if (m.tetherH?.dead) m.tetherH.restore();
      } finally {
        m.restoring = false;
      }
    }
    if (this.park.physOn) this.physics(true);
  }

  dispose(): void {
    for (const m of this.list) {
      this.dropBody(m);
      m.bodyH?.unregister();
      m.tetherH?.unregister();
      m.mesh.geometry.dispose();
      m.mat.dispose();
      m.mesh.removeFromParent();
    }
    this.list.length = 0;
    if (this.lines) {
      this.lines.geometry.dispose();
      (this.lines.material as THREE.Material).dispose();
      this.lines.removeFromParent();
      this.lines = null;
    }
  }
}

// ─────────────────────────────── the mascot designs (original) ───────────────────────────────
function face(g: Geo, R: number, z: number, y: number, eye: number, spread: number): void {
  g.color(0xffffff).ellipsoid(spread, y, z, eye, eye * 1.25, eye * 0.5, 10, 6);
  g.ellipsoid(-spread, y, z, eye, eye * 1.25, eye * 0.5, 10, 6);
  g.color(0x1d2030).ellipsoid(spread * 0.92, y - eye * 0.15, z + eye * 0.35, eye * 0.5, eye * 0.62, eye * 0.3, 8, 5);
  g.ellipsoid(-spread * 0.92, y - eye * 0.15, z + eye * 0.35, eye * 0.5, eye * 0.62, eye * 0.3, 8, 5);
  g.color(0xffffff).ellipsoid(spread * 0.8, y + eye * 0.2, z + eye * 0.55, eye * 0.16, eye * 0.16, eye * 0.1, 5, 3);
  g.ellipsoid(-spread * 0.98, y + eye * 0.2, z + eye * 0.55, eye * 0.16, eye * 0.16, eye * 0.1, 5, 3);
  // smile: a curve of dark beads
  g.color(0x1d2030);
  for (let k = 0; k <= 8; k++) {
    const a = Math.PI * (0.2 + (0.6 * k) / 8);
    g.ellipsoid(Math.cos(a) * spread * 1.1, y - eye * 1.6 - Math.sin(a) * eye * 0.9, z - eye * 0.1, R * 0.035, R * 0.035, R * 0.03, 5, 3);
  }
  g.color(0xff8fa8).ellipsoid(spread * 1.7, y - eye * 1.2, z - eye * 0.4, eye * 0.45, eye * 0.3, eye * 0.2, 6, 4);
  g.ellipsoid(-spread * 1.7, y - eye * 1.2, z - eye * 0.4, eye * 0.45, eye * 0.3, eye * 0.2, 6, 4);
}

function buildMascot(g: Geo, def: MascotDef): void {
  const R = def.size / 2;
  if (def.kind === 'blob') {
    // Bloop: a wobbly blue gumdrop with a curl on top
    g.color(def.color).ellipsoid(0, 0, 0, R, R * 0.86, R, 18, 12);
    g.color(def.color, 0, 0.85).ellipsoid(0, -R * 0.62, 0, R * 1.04, R * 0.32, R * 1.04, 18, 6);
    g.color(0x8fd0ff).ellipsoid(0, R * 0.95, 0, R * 0.16, R * 0.2, R * 0.16, 8, 5);
    g.ellipsoid(R * 0.12, R * 1.12, 0, R * 0.1, R * 0.08, R * 0.1, 6, 4);
    face(g, R, R * 0.82, R * 0.12, R * 0.16, R * 0.28);
  } else if (def.kind === 'sun') {
    // Sunny: a round sun with 12 stubby rays and rosy cheeks
    g.color(def.color).ellipsoid(0, 0, 0, R * 0.72, R * 0.72, R * 0.6, 18, 12);
    g.color(0xff9a3c);
    for (let k = 0; k < 12; k++) {
      const a = (k / 12) * Math.PI * 2;
      const m = new THREE.Matrix4().makeRotationZ(a - Math.PI / 2);
      g.setMatrix(m);
      g.cyl(0, R * 0.62, 0, R * 0.16, 0.0, R * 0.36, 8, true);
      g.setMatrix(null);
    }
    face(g, R, R * 0.58, R * 0.08, R * 0.12, R * 0.22);
  } else {
    // Pip: a cloud-cat: five puffs, two pointy ears, whiskers
    g.color(def.color);
    for (const [x, y, z, r] of [[0, 0, 0, 0.62], [R * 0.5, -R * 0.12, 0, 0.46], [-R * 0.5, -R * 0.12, 0, 0.46], [R * 0.25, R * 0.3, -R * 0.15, 0.42], [-R * 0.25, R * 0.3, -R * 0.15, 0.42]] as [number, number, number, number][]) {
      g.ellipsoid(x, y, z, R * r, R * r * 0.88, R * r * 0.95, 14, 9);
    }
    g.color(0xd8d0ff);
    for (const sx of [-1, 1]) {
      const m = new THREE.Matrix4().makeRotationZ(-sx * 0.35).setPosition(sx * R * 0.36, R * 0.5, R * 0.05);
      g.setMatrix(m);
      g.cyl(0, 0, 0, R * 0.17, 0, R * 0.38, 6, false);
      g.setMatrix(null);
    }
    face(g, R, R * 0.6, R * 0.06, R * 0.13, R * 0.22);
    g.color(0xff8fc1).ellipsoid(0, -R * 0.08, R * 0.66, R * 0.06, R * 0.045, R * 0.04, 6, 4);
    g.color(0x3b3f4a);
    for (const sx of [-1, 1]) for (const dy of [-0.06, 0.02]) g.beam(sx * R * 0.12, -R * 0.08 + dy * R, R * 0.64, sx * R * 0.62, -R * 0.02 + dy * R * 1.8, R * 0.5, R * 0.012, R * 0.012);
  }
  void PAL;
}
