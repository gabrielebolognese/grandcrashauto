import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import RAPIER from '@dimforge/rapier3d-compat';
import type { GameContext } from '../../game/contracts';
import { libMaterial } from '../../core/materials';
import { G, groups } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import { playerPose } from '../../game/coreCommands';
import { PALETTES, RAINBOW } from '../../fx/paint/palettes';
import type { DestructibleHandle, DamageHit } from '../damage/types';
import { TECH } from './config';
import type { PowderSheet } from './PowderSheet';
import type { Extras } from './Extras';
import { FestivalDancers, type DanceFloor } from './Dancers';
import { C2 } from '../crowds2/config';

/**
 * T8-N05 · the colour festival: a 120 × 80 m site on the flattest ground near the target (9 × 9 height samples, ≤ 3 m
 * spread, else the best of 24 candidates within 200 m), a stage with a striped back wall and a 14 m balloon arch (one
 * D01 target: hits pop the balloons near them), 2 speaker stacks (D01, topple when destroyed), 4 colour cannons, a C04
 * plaza crowd facing the stage (1500 desktop / 400 phone), the F14-style groove at the stage (IAudio.cineFestival,
 * 124 BPM) and THE DROP every 8 bars: the whole crowd throws (PowderSheet), the cannons fire, the site gets painted.
 * Driving through the crowd throws people in clouds of their colour and covers the car in handprints.
 */

const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _e = new THREE.Euler();
const _col = new THREE.Color();

const ARCH_N = 36;
const CANNONS: readonly [number, number][] = [[-54, -36], [54, -36], [-54, 22], [54, 22]];
const STAGE_V = 34;

let shared: { site: THREE.BufferGeometry; speaker: THREE.BufferGeometry; balloon: THREE.SphereGeometry } | null = null;

function box(w: number, h: number, d: number, x: number, y: number, z: number, color: number, rx = 0): THREE.BufferGeometry {
  const g = new THREE.BoxGeometry(w, h, d).toNonIndexed();
  if (rx) g.rotateX(rx);
  g.translate(x, y, z);
  return paint(g, color);
}

function cyl(r: number, h: number, x: number, y: number, z: number, color: number, rx = 0, ry = 0): THREE.BufferGeometry {
  const g = new THREE.CylinderGeometry(r, r, h, 10, 1).toNonIndexed();
  if (rx) g.rotateX(rx);
  if (ry) g.rotateY(ry);
  g.translate(x, y, z);
  return paint(g, color);
}

function paint(g: THREE.BufferGeometry, color: number): THREE.BufferGeometry {
  g.deleteAttribute('uv');
  const n = g.getAttribute('position').count;
  const c = new Float32Array(n * 3);
  _col.setHex(color);
  for (let i = 0; i < n; i++) {
    c[i * 3] = _col.r;
    c[i * 3 + 1] = _col.g;
    c[i * 3 + 2] = _col.b;
  }
  g.setAttribute('color', new THREE.BufferAttribute(c, 3));
  return g;
}

/** The static site (stage, back wall, truss, barrier, cannons) and one speaker stack: built once per session. */
function sharedGeo(): NonNullable<typeof shared> {
  if (shared) return shared;
  const parts: THREE.BufferGeometry[] = [];
  parts.push(box(28, 1.6, 12, 0, 0.8, STAGE_V, 0xfff4e0));
  parts.push(box(28.4, 0.4, 12.4, 0, 0.2, STAGE_V, 0x5cc8d6));
  // back wall in pastel stripes
  const stripes = PALETTES.pastel;
  for (let i = 0; i < 7; i++) parts.push(box(4, 11, 0.8, -12 + i * 4, 7, STAGE_V + 6.5, stripes[i % stripes.length]));
  parts.push(box(30, 0.7, 0.7, 0, 12.9, STAGE_V - 5.5, 0x4a4d57));
  parts.push(box(30, 0.7, 0.7, 0, 12.9, STAGE_V + 5.5, 0x4a4d57));
  for (const sx of [-14.6, 14.6]) for (const sz of [-5.5, 5.5]) parts.push(box(0.6, 12.6, 0.6, sx, 6.3, STAGE_V + sz, 0x4a4d57));
  parts.push(box(32, 1.1, 0.3, 0, 0.55, STAGE_V - 7.5, 0xd9d2c5));
  // the cannons: a base, a post, a fat barrel tipped 40° up toward the crowd
  CANNONS.forEach(([x, z], i) => {
    const c = i % 2 === 0 ? 0xff7a6b : 0x9ee0c8;
    parts.push(box(2.2, 1, 2.2, x, 0.5, z, 0x4a4d57));
    parts.push(cyl(0.35, 3, x, 2.5, z, 0xd9d2c5));
    const ry = Math.atan2(-x, -z);
    parts.push(cyl(0.75, 2.8, x, 4.4, z, c, -0.87, ry));
  });
  const site = mergeGeometries(parts, false)!;
  for (const p of parts) p.dispose();
  // speaker stack: cabinet + two woofer rings (pivot at the base, facing -Z = the crowd)
  const sp: THREE.BufferGeometry[] = [box(3.2, 8, 3, 0, 4, 0, 0x2a2a33)];
  for (const y of [2, 5.2]) sp.push(cyl(1.1, 0.3, 0, y, -1.55, 0x55555f, Math.PI / 2));
  sp.push(box(2.6, 1, 0.2, 0, 7.2, -1.55, 0x77777f));
  const speaker = mergeGeometries(sp, false)!;
  for (const p of sp) p.dispose();
  const balloon = new THREE.SphereGeometry(1.15, 12, 9);
  shared = { site, speaker, balloon };
  return shared;
}

interface Speaker {
  handle: DestructibleHandle | null;
  u: number;
  v: number;
  /** Topple: 0 standing → 1 down; dir of the fall (radians about Y). */
  fall: number;
  falling: boolean;
  dirYaw: number;
}

export class Festival implements DanceFloor {
  readonly root = new THREE.Group();
  readonly center = new THREE.Vector3();
  yaw = 0;
  private site: THREE.Mesh;
  private speakers: THREE.InstancedMesh;
  private balloons: THREE.InstancedMesh;
  private alive = new Uint8Array(ARCH_N);
  private bpos: THREE.Vector3[] = [];
  private bcol: number[] = [];
  private arch: DestructibleHandle | null = null;
  private spk: Speaker[] = [];
  private crowdId = -1;
  private clock = 0;
  private beat = -1;
  private dropBars = 0;
  private forceDrop = false;
  private carT = 0;
  private dead = false;
  private collider: RAPIER.Collider | null = null;
  /** T8-N05-b: the front rows of real C01 characters. */
  private dancers: FestivalDancers | null = null;
  private giggleT = 0;
  readonly id: string;
  drops = 0;
  popped = 0;

  constructor(private ctx: GameContext, private sheet: PowderSheet, private extras: Extras, readonly seq: number, at: THREE.Vector3, yaw: number) {
    this.id = `festival.${seq}`;
    this.yaw = yaw;
    this.center.copy(at);
    const geo = sharedGeo();
    this.root.name = 'technicolor-festival';
    this.root.userData.owner = 'technicolor';
    this.root.position.copy(at);
    this.root.rotation.y = yaw;
    this.site = new THREE.Mesh(geo.site, libMaterial('vc.flat', ctx));
    this.site.castShadow = true;
    this.site.receiveShadow = true;
    this.root.add(this.site);
    this.speakers = new THREE.InstancedMesh(geo.speaker, libMaterial('vc.flat', ctx), 2);
    this.speakers.castShadow = true;
    this.root.add(this.speakers);
    this.balloons = new THREE.InstancedMesh(geo.balloon, libMaterial('ic.glossy', ctx), ARCH_N);
    this.balloons.castShadow = false;
    this.root.add(this.balloons);
    // the arch: 2 rows on a half circle over the stage front
    for (let i = 0; i < ARCH_N; i++) {
      const row = i < 19 ? 0 : 1;
      const n = row === 0 ? 19 : 17;
      const k = row === 0 ? i : i - 19;
      const th = (Math.PI * k) / (n - 1);
      const R = row === 0 ? 14 : 12.4;
      this.bpos.push(new THREE.Vector3(Math.cos(th) * R, 0.9 + Math.sin(th) * R, STAGE_V - 6.6 - row * 0.6));
      const c = RAINBOW[(k + row * 3) % RAINBOW.length];
      this.bcol.push(c);
      this.balloons.setColorAt(i, _col.setHex(c));
      this.alive[i] = 1;
    }
    this.writeBalloons();
    for (const u of [-18, 18]) this.spk.push({ handle: null, u, v: STAGE_V - 1, fall: 0, falling: false, dirYaw: 0 });
    this.writeSpeakers();
    ctx.engine.scene.add(this.root);
    this.root.updateMatrixWorld(true);
    this.register();
    this.addCrowd();
    this.addCollider();
    try {
      const F = TECH.festival;
      const mobile = ctx.quality.isMobile || ctx.quality.level === 'low';
      this.dancers = new FestivalDancers(ctx, this, mobile ? Math.min(20, F.handles) : F.handles, STAGE_V - 9.5);
    } catch (err) {
      reportError('[festival] dancers failed', err);
    }
    ctx.audio.cineFestival?.stage(this.id, this.stagePos(_v), TECH.festival.dropBars);
  }

  /** Site frame (u across, v toward the stage) → LOCAL world. */
  toWorld(u: number, y: number, v: number, out: THREE.Vector3): THREE.Vector3 {
    const c = Math.cos(this.yaw), s = Math.sin(this.yaw);
    return out.set(this.center.x + u * c + v * s, this.center.y + y, this.center.z - u * s + v * c);
  }

  /** LOCAL world → site frame (x = u, z = v). */
  toSite(x: number, z: number, out: THREE.Vector3): THREE.Vector3 {
    const c = Math.cos(this.yaw), s = Math.sin(this.yaw);
    const dx = x - this.center.x, dz = z - this.center.z;
    return out.set(dx * c - dz * s, 0, dx * s + dz * c);
  }

  palette(): readonly number[] {
    return this.extras.palette();
  }

  stagePos(out: THREE.Vector3): THREE.Vector3 {
    return this.toWorld(0, 3, STAGE_V, out);
  }

  private writeBalloons(): void {
    const t = this.clock;
    for (let i = 0; i < ARCH_N; i++) {
      const p = this.bpos[i];
      const sway = Math.sin(t * 1.3 + i * 0.7) * 0.08;
      _e.set(sway, 0, sway * 0.5);
      _q.setFromEuler(_e);
      const k = this.alive[i] ? 1 : 0;
      _s.set(k, k * 1.18, k);
      _m.compose(p, _q, _s);
      this.balloons.setMatrixAt(i, _m);
    }
    this.balloons.instanceMatrix.needsUpdate = true;
    if (this.balloons.instanceColor) this.balloons.instanceColor.needsUpdate = true;
  }

  private writeSpeakers(): void {
    this.spk.forEach((s, i) => {
      _v.set(s.u, 0, s.v);
      const a = s.fall * s.fall * (Math.PI / 2 - 0.05);
      _e.set(Math.cos(s.dirYaw) * a, 0, -Math.sin(s.dirYaw) * a, 'YXZ');
      _q.setFromEuler(_e);
      _m.compose(_v, _q, _s.set(1, 1, 1));
      this.speakers.setMatrixAt(i, _m);
    });
    this.speakers.instanceMatrix.needsUpdate = true;
  }

  private register(): void {
    const D = this.ctx.damage;
    if (!D) return;
    this.toWorld(0, 8, STAGE_V - 6.8, _v);
    this.arch = D.register({
      kind: 'misc', material: 'soft', center: _v, radius: 15.5, hp: Infinity, owner: this, noTarget: true,
      onHit: (_h, hit) => this.archHit(hit),
    });
    for (const s of this.spk) {
      this.toWorld(s.u, 4, s.v, _v);
      s.handle = D.register({
        kind: 'prop', material: 'metal', center: _v, half: new THREE.Vector3(1.6, 4, 1.5), yaw: this.yaw, hp: 350, owner: this,
        onHit: () => {},
        onDestroyed: (_h, hit) => this.topple(s, hit),
      });
    }
  }

  private addCollider(): void {
    // the stage deck: you can drive onto it (one cuboid, parentless: core shifts it)
    try {
      this.toWorld(0, 0.8, STAGE_V, _v);
      const desc = RAPIER.ColliderDesc.cuboid(14, 0.8, 6).setTranslation(_v.x, _v.y, _v.z)
        .setRotation({ x: 0, y: Math.sin(this.yaw / 2), z: 0, w: Math.cos(this.yaw / 2) })
        .setCollisionGroups(groups(G.WORLD, G.ALL));
      this.collider = this.ctx.physics.world.createCollider(desc);
      this.ctx.physics.tag(this.collider, { kind: 'staticProp', material: 'wood' });
    } catch (err) {
      reportError('[festival] stage collider failed', err);
    }
  }

  private addCrowd(): void {
    const N = this.ctx.npcs;
    if (!N.addCrowdArea) return;
    const F = TECH.festival;
    const mobile = this.ctx.quality.isMobile || this.ctx.quality.level === 'low';
    const people = mobile ? F.dancersPhone : F.dancers;
    // T8-N05-b: the C04 crowd stands behind the C01 front rows (v 10..24.5)
    this.toWorld(0, 0, -13, _v);
    this.stagePos(_w);
    const hw = 52, hd = 23;
    this.crowdId = N.addCrowdArea({
      shape: { kind: 'rect', x: _v.x, z: _v.z, hw, hd, yaw: this.yaw }, density: people / (4 * hw * hd), kind: 'plaza',
      facing: { x: _w.x, z: _w.z }, festive: true,
    });
  }

  private archHit(hit: DamageHit): void {
    if (this.dead) return;
    const inp = hit.input;
    const r = inp.kind === 'explosion' ? Math.max(4, inp.radius) : inp.kind === 'bullet' ? 1.8 : 3;
    const p = hit.point.lengthSq() > 0 ? hit.point : inp.position;
    let n = 0;
    for (let i = 0; i < ARCH_N; i++) {
      if (!this.alive[i]) continue;
      _w.copy(this.bpos[i]).applyMatrix4(this.root.matrixWorld);
      if (_w.distanceToSquared(p) > r * r) continue;
      this.pop(i, _w);
      if (++n >= 12) break;
    }
    if (n) this.writeBalloons();
  }

  private pop(i: number, at: THREE.Vector3): void {
    this.alive[i] = 0;
    this.popped++;
    const c = this.bcol[i];
    this.ctx.fx.powder?.(at, 4, c, 8, 3);
    this.ctx.audio.cineParade?.fx('pop', at, 0.5);
    this.ctx.fx.paint?.ground(at.x, at.y, at.z, 2.5, c, 0, 'powder', true);
  }

  private topple(s: Speaker, hit: DamageHit | null): void {
    if (s.falling) return;
    s.falling = true;
    // fall away from the hit (site frame)
    const p = hit ? hit.input.position : this.center;
    this.toSite(p.x, p.z, _v);
    s.dirYaw = Math.atan2(s.u - _v.x, s.v - _v.z);
  }

  /** D01 restore: balloons back up, speakers stand. */
  restore(): void {
    this.alive.fill(1);
    this.writeBalloons();
    for (const s of this.spk) {
      s.falling = false;
      s.fall = 0;
    }
    this.writeSpeakers();
  }

  /** A hit near the site: the dancers it reaches go up in clouds of their colour. */
  onBlast(p: THREE.Vector3, r: number): void {
    this.toSite(p.x, p.z, _v);
    if (Math.abs(_v.x) > 70 + r || Math.abs(_v.z + 6) > 45 + r) return;
    this.sheet.burst(p.x, p.y, p.z, Math.min(30, r), Math.min(30, r), 0, Math.min(160, 20 + r * 4), PALETTES.uv, 5, 3, 4, this.groundY);
    // T8-N05-b: the front rows fly (real ragdolls); a small blast is part of the show: the rest cheer (C04 festive area)
    const d = this.dancers;
    if (d) {
      d.hit(p, Math.max(4, r * 1.3), Math.min(26, 6 + r * 0.9));
      if (r <= C2.panic.festiveCalmR) d.cheer(p, 90);
    }
    if (r <= C2.panic.festiveCalmR) {
      this.toWorld(0, 0, -6, _w);
      this.ctx.events.emit('crowds2.cheer', { position: _w, count: 1200, seconds: 3.5 });
      this.ctx.audio.cineParade?.fx('cheer', _w, 1);
      this.ctx.audio.cineFestival?.giggles(p.x, p.y, p.z, 6, Math.min(25, r + 6), 2);
    }
  }

  /** A powder grenade on the dancers: they stumble over (slow ragdolls), laughing. */
  powderHit(p: THREE.Vector3, r: number): void {
    this.toSite(p.x, p.z, _v);
    if (Math.abs(_v.x) > 70 + r || Math.abs(_v.z + 6) > 45 + r) return;
    this.dancers?.hit(p, r, 2.5, null, 10);
    this.dancers?.cheer(p, r * 2);
  }

  private readonly groundY = (x: number, z: number): number => {
    try {
      return this.ctx.world.groundHeightAt(x, z);
    } catch {
      return this.center.y;
    }
  };

  /** THE DROP: everyone throws, the cannons fire, the site gets painted. */
  drop(): void {
    const { ctx } = this;
    this.drops++;
    const mobile = ctx.quality.isMobile || ctx.quality.level === 'low';
    const pal = this.extras.palette();
    this.toWorld(0, 0, -6, _v);
    this.sheet.burst(_v.x, _v.y, _v.z, 50, 28, this.yaw, mobile ? 160 : 620, pal, 7, 3.6, 5, this.groundY);
    // cannons: a fat stream arcing over the crowd
    CANNONS.forEach(([x, z], i) => {
      const c = pal[i % pal.length];
      const dx = -x, dz = -z;
      const l = Math.sqrt(dx * dx + dz * dz) || 1;
      for (let k = 0; k < 4; k++) {
        const t = 3 + k * 6;
        this.toWorld(x + (dx / l) * t, 5 + k * 3 - k * k * 0.6, z + (dz / l) * t, _w);
        ctx.fx.powder?.(_w, 3 + k * 2, c, 8, 4.5);
      }
      if (i === 0) ctx.audio.cineParade?.fx('cannon', _w, 1);
    });
    // the ground gets painted
    const L = ctx.fx.paint;
    if (L) {
      for (let k = 0; k < 7; k++) {
        this.toWorld((Math.random() * 2 - 1) * 48, 3, -6 + (Math.random() * 2 - 1) * 26, _w);
        L.ground(_w.x, _w.y, _w.z, 6 + Math.random() * 7, pal[k % pal.length], this.extras.style(), 'powder', true);
      }
      L.people(_v.x, _v.y, _v.z, 62, pal[Math.floor(Math.random() * pal.length)]);
    }
    ctx.npcs.cheerAway?.(_v, 0, 5, 140);
    ctx.events.emit('crowds2.cheer', { position: _v, count: 1500, seconds: 4 });
    this.dancers?.drop();
    if (this.nearCamera(160)) ctx.audio.cineFestival?.giggles(_v.x, _v.y, _v.z, 5, 30, 3, 0.8);
  }

  /** Forced drop (command): at the next bar line (the groove jumps there too). */
  queueDrop(): void {
    this.forceDrop = true;
    this.ctx.audio.cineFestival?.drop(this.id);
  }

  /** A powder handful from the player (phone THROW chip). */
  throwAt(p: THREE.Vector3, dir: THREE.Vector3): void {
    const pal = this.extras.palette();
    _w.copy(p).addScaledVector(dir, 2.5);
    _w.y += 1.2;
    this.ctx.fx.powder?.(_w, 3, pal[Math.floor(Math.random() * pal.length)], 10, 3.5);
    this.sheet.burst(_w.x, _w.y - 1.6, _w.z, 1.5, 1.5, 0, 12, pal, 3, 1.6, 3);
    this.ctx.fx.paint?.people(_w.x, _w.y, _w.z, 4, pal[Math.floor(Math.random() * pal.length)]);
  }

  update(dt: number, realDt: number): void {
    if (this.dead) return;
    this.clock += realDt;
    const beatS = 60 / TECH.festival.bpm;
    const b = Math.floor(this.clock / beatS);
    if (b !== this.beat) {
      this.beat = b;
      const bar = Math.floor(b / 4);
      if (b % 4 === 0 && bar > 0 && (bar % TECH.festival.dropBars === 0 || this.forceDrop)) {
        if (this.forceDrop) {
          this.forceDrop = false;
          // keep the bar count in step with the groove's jump
          const want = (Math.floor(bar / TECH.festival.dropBars) + 1) * TECH.festival.dropBars;
          this.clock += (want - bar) * 4 * beatS;
          this.beat = Math.floor(this.clock / beatS);
        }
        this.drop();
      } else if (this.nearCamera(700)) {
        // every beat a few dancers throw
        const pal = this.extras.palette();
        this.toWorld(0, 0, -6, _v);
        this.sheet.burst(_v.x, _v.y, _v.z, 48, 26, this.yaw, this.ctx.quality.isMobile ? 4 : 10, pal, 4, 2.2, 3, this.groundY);
      }
      this.dropBars = bar;
    }
    // balloons sway (cheap: 36 matrices at 15 Hz)
    if ((b & 1) === 0 && this.nearCamera(400)) this.writeBalloons();
    // speakers fall
    let moved = false;
    for (const s of this.spk) {
      if (!s.falling || s.fall >= 1) continue;
      s.fall = Math.min(1, s.fall + dt * 1.1);
      moved = true;
      if (s.fall >= 1) {
        this.toWorld(s.u + Math.sin(s.dirYaw) * 5, 0.5, s.v + Math.cos(s.dirYaw) * 5, _w);
        this.ctx.fx.dust(_w, 1.2);
        this.ctx.audio.cineParade?.fx('thud', _w, 1);
        this.ctx.cameraRig.shake(0.25, 0.4);
        this.ctx.damage?.apply({ position: _w, radius: 4, impulse: 6, kind: 'impact', source: 'technicolor.speaker' });
      }
    }
    if (moved) this.writeSpeakers();
    this.dancers?.update(dt);
    this.giggleT -= dt;
    this.carThrough(dt);
  }

  private nearCamera(r: number): boolean {
    const c = this.ctx.engine.camera.position;
    const dx = c.x - this.center.x, dz = c.z - this.center.z;
    return dx * dx + dz * dz < r * r;
  }

  /** The player crossing the crowd fast: people fly in clouds of their colour, the car gets handprints. */
  private carThrough(dt: number): void {
    this.carT -= dt;
    if (this.carT > 0) return;
    const me = playerPose(this.ctx);
    const sp = me.velocity.length();
    if (sp < 6) return;
    this.toSite(me.position.x, me.position.z, _v);
    if (Math.abs(_v.x) > 54 || _v.z < -38 || _v.z > 26) return;
    this.carT = 0.14;
    const pal = this.extras.palette();
    const p = me.position;
    this.ctx.npcs.ragdollBlast?.(p, 4, Math.min(14, sp * 0.55));
    // T8-N05-b: the C01 front rows too (they take the car's momentum), and the giggle layer
    _w.copy(me.velocity).multiplyScalar(0.55);
    if (this.dancers?.hit(p, 4.5, Math.min(12, sp * 0.4), _w, 6) && this.giggleT <= 0) {
      this.giggleT = 1.4;
      this.ctx.audio.cineFestival?.giggles(p.x, p.y, p.z, 3, 6, 1);
    }
    this.sheet.burst(p.x, p.y, p.z, 3, 3, 0, 10, pal, 4, 2.4, 3.5);
    const L = this.ctx.fx.paint;
    if (L) {
      const c = pal[Math.floor(Math.random() * pal.length)];
      L.car(p.x, p.y + 1, p.z, c, 1, this.extras.style(), Math.random() < 0.6 ? 'hand' : 'powder');
      L.people(p.x, p.y, p.z, 5, c);
    }
  }

  shift(dx: number, dz: number): void {
    this.center.x -= dx;
    this.center.z -= dz;
    this.dancers?.shift(dx, dz);
  }

  dispose(): void {
    this.dead = true;
    this.dancers?.dispose();
    this.dancers = null;
    this.ctx.audio.cineFestival?.stage(this.id, null);
    if (this.crowdId > 0) this.ctx.npcs.removeCrowdArea?.(this.crowdId);
    this.crowdId = -1;
    this.arch?.unregister();
    for (const s of this.spk) s.handle?.unregister();
    if (this.collider) {
      try {
        this.ctx.physics.world.removeCollider(this.collider, false);
      } catch {
        /* gone */
      }
      this.collider = null;
    }
    this.root.removeFromParent();
    this.speakers.dispose();
    this.balloons.dispose();
  }
}

/** Flattest spot near (x, z) for a 120 × 80 m site (yaw): ≤ 3 m spread, else the best of 24 candidates (≤ 200 m). */
export function findFestivalSite(ctx: GameContext, x: number, z: number, yaw: number, out: THREE.Vector3): void {
  const c = Math.cos(yaw), s = Math.sin(yaw);
  let best = Infinity, bx = x, bz = z, by = 0;
  const test = (cx: number, cz: number): boolean => {
    let lo = Infinity, hi = -Infinity, sum = 0;
    try {
      if (ctx.world.isDeepWater(cx, cz)) return false;
      for (let i = 0; i < 9; i++) for (let j = 0; j < 9; j++) {
        const u = -60 + i * 15, v = -40 + j * 10;
        const h = ctx.world.groundHeightAt(cx + u * c + v * s, cz - u * s + v * c);
        lo = Math.min(lo, h);
        hi = Math.max(hi, h);
        sum += h;
      }
    } catch {
      return false;
    }
    const spread = hi - lo;
    if (spread < best) {
      best = spread;
      bx = cx;
      bz = cz;
      by = sum / 81;
    }
    return spread <= 3;
  };
  if (!test(x, z)) {
    outer: for (const r of [60, 120, 200]) {
      for (let k = 0; k < 8; k++) {
        const a = (k / 8) * Math.PI * 2;
        if (test(x + Math.cos(a) * r, z + Math.sin(a) * r)) break outer;
      }
    }
  }
  out.set(bx, by, bz);
}
