import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import { sharedStandard } from '../../core/materials';
import * as L from '../../world/gen/layout';
import type { DestructibleHandle } from '../damage/types';
import { ZEN } from './config';
import { ATRIUM_MOD, DAMPER, H_ROOF, LOBE_A, SECTION_H, modOf, sectionOf, wallR } from './gen';
import { anchorRingGeometry } from './geo';
import type { Zenith } from './Zenith';

/**
 * T5-N12 · the 900-tonne damper: a gold ball on eight cables in the glass atrium (module 18). It hangs on the sway
 * model's damper coordinate; cut anchors let it swing wider (the atrium glass goes when it touches the envelope);
 * ≥ dropAt cut → it falls through the floors (glass sprays out of the lobes every five floors), punches out of the
 * lake lobe at ~640 m, bounces down the setbacks (analytic ledges), craters the plaza and rolls down the street to
 * the lake. Tower-local doubles throughout (origin-free); a kinematic ball body shoves what it meets near the ground.
 */

export type BallState = 'hung' | 'dropping' | 'out' | 'rolling' | 'sinking' | 'gone';

const N_ANCH = 8;
const HANG_Y = DAMPER.anchorY - DAMPER.cable;
const EXIT_Y = 640;
const GRAV = 9.81;
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _p = new THREE.Vector3();
const _ax = new THREE.Vector3();
const _dq = new THREE.Quaternion();
const _tr = { x: 0, y: 0, z: 0 };

export class Damper {
  state: BallState = 'hung';
  /** Ball centre (tower-local, unswayed frame once it left the tower) + velocity. */
  bx = 0;
  by = HANG_Y;
  bz = 0;
  vx = 0;
  vy = 0;
  vz = 0;
  readonly cutMask = new Uint8Array(N_ANCH);
  cut = 0;
  /** Seconds of the LED ⚠ countdown left. */
  alarmT = 0;
  ball: THREE.Mesh | null = null;
  private cables: THREE.LineSegments | null = null;
  private ring: THREE.Mesh | null = null;
  private body: RAPIER_T.RigidBody | null = null;
  private readonly handles: (DestructibleHandle | null)[] = [];
  private floorsHit = 0;
  private fxT = 0;
  private rolled = 0;
  private sinkT = 0;
  private atriumSmashed = false;
  private bounces = 0;
  private lastBottom = 0;
  private geos: THREE.BufferGeometry[] = [];
  private lineMat: THREE.LineBasicMaterial | null = null;
  readonly q = new THREE.Quaternion();
  /** Real-time stamp of the last drop (the director follow). */
  drops = 0;

  constructor(private z: Zenith) {}

  build(): void {
    const sys = this.z;
    const g = new THREE.IcosahedronGeometry(DAMPER.ballR, 4);
    this.geos.push(g);
    const ball = new THREE.Mesh(g, sharedStandard({ color: 0xd9aa3c, metalness: 1, roughness: 0.2 }));
    ball.castShadow = true;
    ball.userData.owner = 'zenith';
    this.ball = ball;
    sys.root.add(ball);
    const rg = anchorRingGeometry(DAMPER.anchorR, DAMPER.anchorY);
    this.geos.push(rg);
    this.ring = new THREE.Mesh(rg, sharedStandard({ color: 0xd9aa3c, metalness: 0.9, roughness: 0.3 }));
    sys.atriumG.add(this.ring);
    const lg = new THREE.BufferGeometry();
    lg.setAttribute('position', new THREE.BufferAttribute(new Float32Array(N_ANCH * 2 * 3), 3));
    this.geos.push(lg);
    this.lineMat = new THREE.LineBasicMaterial({ color: 0xffd36a, toneMapped: false });
    const cables = new THREE.LineSegments(lg, this.lineMat);
    cables.frustumCulled = false;
    this.cables = cables;
    sys.atriumG.add(cables);
  }

  buildBody(): void {
    const w = this.z.ctx.physics.world;
    if (!w || this.body) return;
    try {
      const body = w.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(0, -500, 0));
      const c = w.createCollider(RAPIER.ColliderDesc.ball(DAMPER.ballR * 0.97).setFriction(1).setCollisionGroups(groups(G.WORLD, G.ALL)), body);
      this.z.ctx.physics.tag(c, { kind: 'staticProp', material: 'metal', id: 900 });
      body.setEnabled(false);
      this.body = body;
    } catch (err) {
      reportError('[zenith] damper body failed', err);
    }
  }

  buildHandles(): void {
    const dmg = this.z.ctx.damage;
    if (!dmg) return;
    for (let i = 0; i < N_ANCH; i++) {
      const a = (i / N_ANCH) * Math.PI * 2;
      this.z.modLocal(ATRIUM_MOD, Math.cos(a) * DAMPER.anchorR, DAMPER.anchorY, Math.sin(a) * DAMPER.anchorR, _p);
      const idx = i;
      this.handles[i] = dmg.register({
        kind: 'structure', material: 'metal', center: _p, radius: 2.6, hp: ZEN.damper.anchorHp, owner: this, noTarget: false,
        onHit: () => {},
        onDestroyed: () => this.cutAnchor(idx),
      });
    }
  }

  // ─────────────────────────────── cutting ───────────────────────────────
  /** Anchor i snapped (D01 death, or a command). */
  cutAnchor(i: number): void {
    if (this.cutMask[i] || this.state !== 'hung') return;
    this.cutMask[i] = 1;
    this.cut++;
    const z = this.z;
    const S = z.sway;
    S.dZetaK *= 0.55;
    // the ball lurches away from the snapped cable
    const a = (i / N_ANCH) * Math.PI * 2;
    S.dvx -= Math.cos(a) * 2.2;
    S.dvz -= Math.sin(a) * 2.2;
    z.modLocal(ATRIUM_MOD, Math.cos(a) * DAMPER.anchorR, DAMPER.anchorY, Math.sin(a) * DAMPER.anchorR, _p);
    try {
      _v.set(-Math.cos(a), -0.4, -Math.sin(a));
      z.ctx.fx.sparks(_p, _v, 1.6);
      z.ctx.damage?.debris.burst(_p, { count: 6, size: 0.5, look: 'metal', color: 0xd9aa3c, speed: 9 });
    } catch {
      /* fx gone */
    }
    if (z.dist < 900) z.ctx.cameraRig.shake(0.25, 0.4);
    z.sound.snap(_p);
    z.ctx.events.emit('zenith.cable', { cut: this.cut });
    if (this.cut >= ZEN.damper.dropAt) this.drop();
    else z.ctx.events.emit('toast', { text: `⛓ Zenith damper: cable ${this.cut}/8 snapped · the ball swings wider`, ms: 1800 });
  }

  /** Cut n more anchors, `stagger` s apart (commands, the context button). */
  cutSome(n: number, stagger: number): number {
    let done = 0;
    for (let i = 0; i < N_ANCH && done < n; i++) {
      const k = (i * 3) % N_ANCH; // spread round the ring
      if (this.cutMask[k]) continue;
      const h = this.handles[k];
      const fire = () => {
        if (h && !h.dead) h.kill();
        else this.cutAnchor(k);
      };
      if (stagger > 0 && done > 0) setTimeout(fire, done * stagger * 1000);
      else fire();
      done++;
    }
    return done;
  }

  /** The ball falls (≥ dropAt cables cut). */
  drop(): void {
    if (this.state !== 'hung') return;
    const z = this.z;
    this.ballPoint(_p);
    this.bx = _p.x;
    this.by = _p.y;
    this.bz = _p.z;
    this.vx = z.sway.dvx * 0.3;
    this.vz = z.sway.dvz * 0.3;
    this.vy = 0;
    this.state = 'dropping';
    this.floorsHit = 0;
    this.bounces = 0;
    this.rolled = 0;
    this.drops++;
    z.sway.damper = 0;
    this.alarmT = 14;
    for (let i = 0; i < N_ANCH; i++) this.cutMask[i] = 1;
    z.ctx.game.slowMo(ZEN.damper.slowmo, ZEN.damper.slowFor);
    z.ctx.events.emit('zenith.damper', { state: 'dropping' });
    z.ctx.events.emit('toast', { text: '⚠ ZENITH: the 900-tonne damper is falling through the tower', ms: 3200 });
    z.onBroken();
    this.follow();
  }

  private follow(): void {
    const z = this.z;
    const ball = this.ball;
    const dir = z.ctx.director;
    if (!ball || !dir?.follow || z.dist > 3500) return;
    try {
      dir.follow({
        subject: ball,
        size: 18,
        kind: 'zenith damper',
        maxSeconds: 30,
        predict: (out) => {
          const a = LOBE_A[1];
          z.localOf(Math.cos(a) * 70, 0, Math.sin(a) * 70, out);
          const h = Math.max(0, this.by);
          return this.state === 'rolling' || this.state === 'sinking' ? -1 : Math.sqrt((2 * h) / GRAV) + 2;
        },
        alive: () => this.state === 'dropping' || this.state === 'out',
        velocity: (out) => out.set(this.vx, this.vy, this.vz),
      });
    } catch (err) {
      reportError('[zenith] director follow failed', err);
    }
  }

  /** Hanging ball centre in tower-local scene coordinates (through module 18's matrix). */
  private ballPoint(out: THREE.Vector3): THREE.Vector3 {
    const S = this.z.sway;
    return out.set(S.dx, HANG_Y, S.dz).applyMatrix4(this.z.U.uMod.value[ATRIUM_MOD]);
  }

  // ─────────────────────────────── simulation ───────────────────────────────
  fixedUpdate(dt: number): void {
    const z = this.z;
    if (this.alarmT > 0) this.alarmT -= dt;
    if (this.state === 'hung') {
      // a wide swing smashes the atrium glass
      const S = z.sway;
      const d = Math.sqrt(S.dx * S.dx + S.dz * S.dz);
      if (d > 10.5) {
        const k = 10.5 / d;
        S.dx *= k;
        S.dz *= k;
        const vr = (S.dvx * S.dx + S.dvz * S.dz) / 10.5;
        if (vr > 0) {
          S.dvx -= (1.5 * vr * S.dx) / 10.5;
          S.dvz -= (1.5 * vr * S.dz) / 10.5;
        }
        this.smashAtrium(Math.atan2(S.dz, S.dx));
      }
      return;
    }
    if (this.state === 'dropping') {
      this.vy -= GRAV * dt;
      this.by += this.vy * dt;
      this.bx += this.vx * dt;
      this.bz += this.vz * dt;
      // floors: every 5.1 m, fx every five
      const floors = Math.floor((HANG_Y - this.by) / 5.1);
      if (floors > this.floorsHit) {
        this.floorsHit = floors;
        if (floors % 5 === 0) this.floorBreak();
        if (floors === 2) this.smashAtrium(Math.random() * Math.PI * 2);
      }
      if (this.by < EXIT_Y) this.breakOut();
      return;
    }
    if (this.state === 'out') {
      this.vy -= GRAV * dt;
      const oldBottom = this.by - DAMPER.ballR;
      this.bx += this.vx * dt;
      this.by += this.vy * dt;
      this.bz += this.vz * dt;
      this.tower(oldBottom);
      const g = this.groundY(this.bx, this.bz);
      if (this.by - DAMPER.ballR <= g) this.land(g);
      this.spin(dt);
      this.syncBody();
      return;
    }
    if (this.state === 'rolling') {
      this.roll(dt);
      this.spin(dt);
      this.syncBody();
      return;
    }
    if (this.state === 'sinking') {
      this.sinkT += dt;
      this.by -= 1.6 * dt;
      this.bx += this.vx * dt;
      this.bz += this.vz * dt;
      this.vx *= 0.98;
      this.vz *= 0.98;
      this.syncBody();
      if (this.sinkT > 9) {
        this.state = 'gone';
        this.body?.setEnabled(false);
        if (this.ball) this.ball.visible = false;
      }
    }
  }

  private groundY(x: number, zz: number): number {
    const r = this.z.root.position;
    const g = this.z.ctx.world.groundHeightAt(r.x + x, r.z + zz);
    return (Number.isFinite(g) ? g : 0) - r.y;
  }

  /** Inside the tower: glass sprays out of the lobes at the floor it just crushed. */
  private floorBreak(): void {
    const z = this.z;
    const h = this.by - DAMPER.ballR;
    for (let i = 0; i < 3; i++) z.breakAt(LOBE_A[i] + (Math.random() - 0.5) * 0.6, h + Math.random() * 4, 1, i < 2);
    z.breakAt(Math.random() * Math.PI * 2, h, 0, false);
    z.modLocal(modOf(h), 0, h, 0, _p);
    z.sound.crunch(_p, 0.55);
    if (z.dist < 1500) z.ctx.cameraRig.shake(0.18, 0.35);
    z.ctx.events.emit('zenith.floor', { floor: Math.round(h / 5.1) });
  }

  private smashAtrium(ang: number): void {
    if (this.atriumSmashed) return;
    this.atriumSmashed = true;
    const z = this.z;
    if (z.atriumGlass) z.atriumGlass.visible = false;
    z.sound.crunch(z.modLocal(ATRIUM_MOD, 0, DAMPER.anchorY - 20, 0, _p), 0.4, true);
    for (let i = 0; i < 6; i++) {
      const a = ang + (i - 2.5) * 0.9;
      const h = DAMPER.anchorY - 30 + Math.random() * 20;
      const r = wallR(a, h);
      z.modLocal(ATRIUM_MOD, Math.cos(a) * r, h, Math.sin(a) * r, _p);
      _w.set(Math.cos(a) * 7, 1, Math.sin(a) * 7);
      try {
        z.ctx.glass?.shardBurst(_p, 5, 0xcfefff, _w);
      } catch {
        /* fx gone */
      }
    }
    z.ctx.events.emit('toast', { text: '💥 the damper ball smashes the atrium glass at 940 m', ms: 2000 });
  }

  /** Out through the lake lobe's facade at ~640 m. */
  private breakOut(): void {
    const z = this.z;
    const a = LOBE_A[1];
    const ca = Math.cos(a), sa = Math.sin(a);
    // punch from inside the lobe to its tip
    const r = wallR(a, this.by);
    this.bx = ca * (r - DAMPER.ballR * 0.6);
    this.bz = sa * (r - DAMPER.ballR * 0.6);
    this.vx = ca * 15;
    this.vz = sa * 15;
    this.vy *= 0.55;
    this.state = 'out';
    z.breakAt(a, this.by, 5, true);
    z.breakAt(a + 0.08, this.by - 8, 3, true);
    z.breakAt(a - 0.08, this.by + 6, 3, true);
    z.localOf(ca * r, this.by, sa * r, _p);
    try {
      z.ctx.damage?.debris.burst(_p, { count: 18, size: 1.4, look: 'glass', speed: 14, velocity: _v.set(ca * 12, -2, sa * 12) });
      z.ctx.fx.dust(_p, 2.5);
    } catch {
      /* fx gone */
    }
    z.ctx.game.slowMo(0.45, 1.4);
    z.sound.crunch(_p, 1);
    z.sound.crunch(_p, 0.5, true);
    if (z.dist < 2500) z.ctx.cameraRig.shake(0.5, 0.8);
    z.ctx.events.emit('zenith.damper', { state: 'out' });
    if (this.body) this.body.setEnabled(true);
  }

  /** Bounce on the setback ledges, slide off the lobe walls (analytic, tower standing). */
  private tower(oldBottom: number): void {
    const z = this.z;
    const R = DAMPER.ballR;
    const bot = this.by - R;
    if (bot < 0 || bot > H_ROOF) return;
    const k = modOf(bot);
    if (z.modState[k] !== 0) return;
    const ang = Math.atan2(this.bz, this.bx);
    const r = Math.sqrt(this.bx * this.bx + this.bz * this.bz);
    const rw = wallR(ang, bot);
    if (r - R * 0.35 >= rw) return;
    const s = sectionOf(bot);
    const top = (s + 1) * SECTION_H;
    const ux = r > 1e-3 ? this.bx / r : 1, uz = r > 1e-3 ? this.bz / r : 0;
    if (oldBottom >= top - 0.5 && wallR(ang, top + 0.5) < r - R * 0.35) {
      // a ledge: bounce
      this.by = top + R;
      const vin = -this.vy;
      this.vy = vin * ZEN.damper.bounce;
      this.vx += ux * 5;
      this.vz += uz * 5;
      this.impact(ux * (r - R * 0.3), top, uz * (r - R * 0.3), vin);
    } else {
      // the wall below: pushed out
      const nr = rw + R * 0.35;
      this.bx = ux * nr;
      this.bz = uz * nr;
      const vr = this.vx * ux + this.vz * uz;
      if (vr < 4) {
        this.vx += ux * (4 - vr);
        this.vz += uz * (4 - vr);
      }
      if (Math.random() < 0.3) z.breakAt(ang, bot + R, 2, true);
    }
  }

  /** A setback bounce: D01 impact, glass, dust, shake. */
  private impact(x: number, y: number, zz: number, speed: number): void {
    const z = this.z;
    this.bounces++;
    z.localOf(x, y, zz, _p);
    try {
      z.ctx.damage?.apply({ position: _p, radius: ZEN.damper.hitR, impulse: Math.min(40, speed), kind: 'crush', source: 'zenith.damper', sourceRef: z });
      z.ctx.damage?.debris.burst(_p, { count: 14, size: 1.6, look: 'concrete', speed: 12 });
      z.ctx.fx.dust(_p, 3);
    } catch (err) {
      reportError('[zenith] ledge impact failed', err);
    }
    z.sound.crunch(_p, 0.85);
    const ang = Math.atan2(zz, x);
    z.breakAt(ang, y + 2, 3, true);
    z.breakAt(ang + 0.15, y - 6, 2, true);
    if (z.dist < 3000) z.ctx.cameraRig.shake(Math.min(0.8, 0.2 + speed / 80), 0.6);
    z.ctx.events.emit('zenith.damper', { state: 'bounce' });
  }

  private land(g: number): void {
    const z = this.z;
    const R = DAMPER.ballR;
    this.by = g + R;
    const vin = -this.vy;
    this.vy = 0;
    z.localOf(this.bx, g, this.bz, _p);
    try {
      z.ctx.craters?.add({ position: _p, radius: 22, source: 'zenith.damper', fire: false });
      z.ctx.features.shockwave?.spawn({ position: _p, tier: 'medium', reach: 260, dv: 12, source: 'zenith.damper', strength: 1.2 });
      z.ctx.damage?.apply({ position: _p, radius: 34, impulse: 30, kind: 'crush', source: 'zenith.damper', sourceRef: z, legacyEvent: true });
      z.ctx.damage?.debris.burst(_p, { count: 24, size: 1.8, look: 'concrete', speed: 16 });
      z.ctx.fx.dust(_p, 5);
      z.ctx.glass?.shatterSphere(_p, 160, { source: 'zenith.damper' });
      z.ctx.features.traffic?.blast(_p, 60, 2.5);
    } catch (err) {
      reportError('[zenith] damper landing failed', err);
    }
    z.ctx.game.slowMo(0.4, 1.2);
    z.sound.crunch(_p, 1);
    z.dustRing(_p, 16, 0.6);
    if (z.dist < 4000) z.ctx.cameraRig.shake(Math.min(1, 0.4 + vin / 120), 1.2);
    // roll on: keep the horizontal speed, at least rollSpeed toward the lake
    const vh = Math.sqrt(this.vx * this.vx + this.vz * this.vz);
    const want = Math.max(ZEN.damper.rollSpeed, vh);
    const dz = Math.max(0.5, this.vz / (vh || 1));
    const dx = this.vx / (vh || 1);
    const l = Math.sqrt(dx * dx + dz * dz);
    this.vx = (dx / l) * want;
    this.vz = (dz / l) * want;
    this.state = 'rolling';
    this.fxT = 0;
    z.ctx.events.emit('zenith.damper', { state: 'landed' });
    z.ctx.events.emit('toast', { text: `💥 900 t of gold hits the plaza at ${Math.round(vin * 3.6)} km/h · it rolls for the lake`, ms: 2600 });
  }

  private roll(dt: number): void {
    const z = this.z;
    const R = DAMPER.ballR;
    // steer down the nearest north-south street toward the lake (south, +z)
    const ax = z.site.ax + this.bx;
    let sx = L.X_LINES[0];
    for (const x of L.X_LINES) if (Math.abs(x - ax) < Math.abs(sx - ax)) sx = x;
    const ex = sx - ax;
    this.vx += (ex * 0.9 - this.vx * 0.6) * dt;
    const want = ZEN.damper.rollSpeed;
    this.vz += (want - this.vz) * 0.5 * dt;
    this.bx += this.vx * dt;
    this.bz += this.vz * dt;
    const g = this.groundY(this.bx, this.bz);
    this.by = g + R;
    const sp = Math.sqrt(this.vx * this.vx + this.vz * this.vz);
    this.rolled += sp * dt;
    this.fxT -= dt;
    if (this.fxT <= 0) {
      this.fxT = 0.12;
      z.localOf(this.bx + (this.vx / (sp || 1)) * R * 0.8, g + 2, this.bz + (this.vz / (sp || 1)) * R * 0.8, _p);
      try {
        z.ctx.damage?.apply({ position: _p, radius: 14, impulse: 24, kind: 'crush', source: 'zenith.damper', sourceRef: z });
        z.ctx.features.traffic?.blast(_p, 18, 2);
        if (Math.random() < 0.5) z.ctx.fx.dust(_p, 1.6);
      } catch {
        /* fx gone */
      }
      if (z.dist < 900) z.ctx.cameraRig.shake(0.12, 0.25);
    }
    // water: the lake takes it
    const r = z.root.position;
    let wet = false;
    try {
      wet = z.ctx.world.isDeepWater(r.x + this.bx, r.z + this.bz) || g < -1.2;
    } catch {
      wet = g < -1.2;
    }
    if (wet) {
      this.state = 'sinking';
      this.sinkT = 0;
      z.localOf(this.bx, Math.max(g, -0.5) + 0.5, this.bz, _p);
      try {
        _v.set(this.vx, -8, this.vz);
        z.ctx.fx.splash?.({ position: _p, velocity: _v, size: 30 });
        z.ctx.fx.spraySheet?.(_p, _v, 3);
      } catch {
        /* fx gone */
      }
      z.ctx.events.emit('zenith.damper', { state: 'lake' });
      z.ctx.events.emit('toast', { text: '🌊 the damper ball rolls into the lake', ms: 2200 });
      return;
    }
    if (this.rolled > 2200) {
      this.state = 'sinking';
      this.sinkT = 6;
    }
  }

  private spin(dt: number): void {
    const R = DAMPER.ballR;
    const wx = this.vz / R, wz = -this.vx / R;
    const w = Math.sqrt(wx * wx + wz * wz);
    if (w > 1e-5) {
      _dq.setFromAxisAngle(_ax.set(wx / w, 0, wz / w), w * dt);
      this.q.premultiply(_dq).normalize();
    }
  }

  private syncBody(): void {
    const b = this.body;
    if (!b) return;
    const r = this.z.root.position;
    _tr.x = r.x + this.bx;
    _tr.y = r.y + this.by;
    _tr.z = r.z + this.bz;
    b.setNextKinematicTranslation(_tr);
  }

  // ─────────────────────────────── render ───────────────────────────────
  update(_dt: number): void {
    const ball = this.ball;
    if (!ball) return;
    if (this.state === 'hung') {
      this.ballPoint(ball.position);
      ball.quaternion.identity();
    } else if (this.state !== 'gone') {
      ball.position.set(this.bx, this.by, this.bz);
      ball.quaternion.copy(this.q);
    }
    this.writeCables();
  }

  /** Cables (module 18 frame): anchors → the ball's crown while it hangs; cut / dropped ones dangle. */
  private writeCables(): void {
    const c = this.cables;
    if (!c) return;
    const arr = (c.geometry.getAttribute('position') as THREE.BufferAttribute).array as Float32Array;
    const S = this.z.sway;
    const hung = this.state === 'hung';
    for (let i = 0; i < N_ANCH; i++) {
      const a = (i / N_ANCH) * Math.PI * 2;
      const ax = Math.cos(a) * DAMPER.anchorR, az = Math.sin(a) * DAMPER.anchorR;
      const o = i * 6;
      arr[o] = ax;
      arr[o + 1] = DAMPER.anchorY;
      arr[o + 2] = az;
      if (hung && !this.cutMask[i]) {
        arr[o + 3] = S.dx + Math.cos(a) * 3.2;
        arr[o + 4] = HANG_Y + DAMPER.ballR * 0.8;
        arr[o + 5] = S.dz + Math.sin(a) * 3.2;
      } else {
        arr[o + 3] = ax * 0.8;
        arr[o + 4] = DAMPER.anchorY - 12;
        arr[o + 5] = az * 0.8;
      }
    }
    (c.geometry.getAttribute('position') as THREE.BufferAttribute).needsUpdate = true;
  }

  /** Free damper ball somewhere (spawnable `zenith.ball`): drops from `height` m above a LOCAL point. */
  spawnFree(at: THREE.Vector3, height: number): void {
    // the tower's own ball becomes the free one (one 900 t ball at a time)
    const z = this.z;
    const r = z.root.position;
    this.bx = at.x - r.x;
    this.bz = at.z - r.z;
    this.by = at.y - r.y + height;
    this.vx = this.vz = 0;
    this.vy = -5;
    this.state = 'out';
    this.cutMask.fill(1);
    z.sway.damper = 0;
    if (this.ball) this.ball.visible = true;
    this.body?.setEnabled(true);
  }

  reset(): void {
    this.state = 'hung';
    this.cutMask.fill(0);
    this.cut = 0;
    this.alarmT = 0;
    this.atriumSmashed = false;
    this.q.identity();
    for (const h of this.handles) h?.restore();
    if (this.ball) this.ball.visible = true;
    try {
      this.body?.setEnabled(false);
    } catch {
      /* gone */
    }
  }

  dispose(): void {
    for (const h of this.handles) h?.unregister();
    if (this.body) this.z.ctx.physics.removeBody(this.body);
    this.body = null;
    this.ball?.removeFromParent();
    this.cables?.removeFromParent();
    this.ring?.removeFromParent();
    for (const g of this.geos) g.dispose();
    this.lineMat?.dispose();
  }
}
