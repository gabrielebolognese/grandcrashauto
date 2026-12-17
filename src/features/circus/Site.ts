import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { DamageHit, DestructibleHandle, DestructiblePart } from '../damage/types';
import { emitDustRing } from '../heavy/fxkit';
import { ACTS, Acts, actAt, type ActId } from './Acts';
import { Cannon } from './Cannon';
import { CIRCUS } from './config';
import { Ferris } from './Ferris';
import { Globe } from './Globe';
import { L } from './layout';
import { buildLotColliders, buildWheelCollider, type SiteFrame } from './Lot';
import type { CircusAssets } from './assets';
import { Tent } from './Tent';

const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _mi = new THREE.Matrix4();
const _s = new THREE.Vector3();
const _up = new THREE.Vector3(0, 1, 0);
const _hand = {
  position: new THREE.Vector3(),
  velocity: new THREE.Vector3(),
  yaw: 0,
  pitch: 0,
  agl: 0,
  grounded: true,
};
const _lv = { x: 0, y: 0, z: 0 };
const NPOLE = 28;
const NLINE = 40;

export interface SiteAnchor {
  id: string;
  name: string;
  /** ABSOLUTE ring centre (ground) + yaw. */
  ax: number;
  ay: number;
  az: number;
  yaw: number;
  seed: number;
  city: boolean;
  spawned: boolean;
}

interface Tracked {
  id: number;
  lastY: number;
  bounces: number;
  t: number;
  player: boolean;
}

/**
 * T8-N03 · one circus on the ground: the shared lot mesh, the king / side poles (instanced, they fall), the rigging
 * (guy ropes, trapeze ropes, wire, stilts: one LineSegments), the big top (Tent), the cannon, the Globe of Speed, the
 * ferris wheel, the safety net, the bleacher crowd (4 C04 'stadium' areas), D01 targets (the tent as one handle with
 * 52 parts: kings / side poles / stake ropes; band stand, Globe stand, ferris, cannon, torch pile), streamed static
 * colliders, the performers (near only) and the show. ABSOLUTE anchor; everything else LOCAL under a scene root that
 * the floating origin moves.
 */
export class Site {
  readonly root = new THREE.Group();
  readonly tent: Tent;
  readonly cannon: Cannon;
  readonly globe: Globe;
  readonly ferris: Ferris;
  readonly acts: Acts;
  private lot: THREE.Mesh;
  /** ASK-T1 far LOD: lot + poles + cannon in one draw. */
  private lotFar: THREE.Mesh;
  private far = false;
  private poles: THREE.InstancedMesh;
  private lines: THREE.LineSegments;
  private linePos: Float32Array;
  private safety: THREE.Mesh;
  private poleA = new Float32Array(NPOLE);
  private poleV = new Float32Array(NPOLE);
  private poleT = new Float32Array(NPOLE);
  private poleDir = new Float32Array(NPOLE * 2);
  private poleDead = new Uint8Array(NPOLE);
  private handles: DestructibleHandle[] = [];
  private tentH: DestructibleHandle | null = null;
  private colId = -1;
  private wheelColId = -1;
  private crowd: number[] = [];
  private tracked: Tracked[] = [];
  private offs: (() => void)[] = [];
  private wakeT = 0;
  private scareT = 0;
  private lastAct: ActId | null = null;
  private npcShotKey = -1;
  bandDead = false;
  private bandDeadT = 0;
  readonly center = new THREE.Vector3();
  near = false;
  dist = Infinity;
  private plumeId = -1;
  private globeRipped = false;
  /** Someone (the player) is in the cannon: the show's NPC shots wait. */
  operated = false;
  readonly stats = { snapped: 0, kingsDown: 0, npcShots: 0, bounces: 0 };

  constructor(
    private ctx: GameContext,
    readonly anchor: SiteAnchor,
    private A: CircusAssets,
  ) {
    const low = ctx.quality.isMobile || ctx.quality.level === 'low';
    this.root.name = `circus.${anchor.id}`;
    this.root.userData.owner = 'circus';
    this.placeRoot();
    // lot
    this.lot = new THREE.Mesh(A.lotGeo, A.vcMat);
    this.lot.castShadow = true;
    this.lot.receiveShadow = true;
    this.lot.name = 'circus.lot';
    this.root.add(this.lot);
    this.lotFar = new THREE.Mesh(A.lotFarGeo, A.vcMat);
    this.lotFar.receiveShadow = true;
    this.lotFar.visible = false;
    this.lotFar.name = 'circus.lotFar';
    this.root.add(this.lotFar);
    this.safety = new THREE.Mesh(A.safetyGeo, A.vcMat);
    this.safety.visible = false;
    this.safety.name = 'circus.safety';
    this.root.add(this.safety);
    // poles
    this.poles = new THREE.InstancedMesh(A.poleGeo, A.poleMat, NPOLE);
    this.poles.castShadow = false; // ASK-T1: thin poles, the canvas casts the shadow
    this.poles.name = 'circus.poles';
    // // T1 hook (HEALTH-923-b): poles frustum-culled; sphere refreshed after each write
    const cK = new THREE.Color(0xd9433b), cS = new THREE.Color(0xf3dcb2);
    for (let k = 0; k < NPOLE; k++) {
      this.poles.setColorAt(k, k < 4 ? cK : cS);
      let dx: number, dz: number;
      if (k < 4) {
        const a = ((anchor.seed + k * 97) % 360) * (Math.PI / 180);
        dx = Math.sin(a);
        dz = Math.cos(a);
      } else {
        const a = ((k - 4) / L.sideN) * Math.PI * 2;
        dx = Math.sin(a);
        dz = Math.cos(a);
      }
      this.poleDir[k * 2] = dx;
      this.poleDir[k * 2 + 1] = dz;
    }
    this.root.add(this.poles);
    // rigging lines
    this.linePos = new Float32Array(NLINE * 6);
    const lg = new THREE.BufferGeometry();
    const la = new THREE.BufferAttribute(this.linePos, 3);
    la.setUsage(THREE.DynamicDrawUsage);
    lg.setAttribute('position', la);
    lg.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 10, 0), 50);
    this.lines = new THREE.LineSegments(lg, A.lineMat);
    this.lines.name = 'circus.rigging';
    this.root.add(this.lines);
    // tent: its own scene child (it flies away as a kite)
    this.tent = new Tent(ctx, low);
    this.tent.root.position.copy(this.root.position);
    this.tent.root.quaternion.copy(this.root.quaternion);
    ctx.engine.scene.add(this.tent.root);
    this.tent.onSnap = (i) => this.ropeSnapped(i);
    this.tent.onCollapse = (why) => this.collapsed(why);
    this.tent.onKite = () => this.kited();
    this.tent.onCaught = (what) => this.caught(what);
    this.tent.onRip = (x, y, z) => ctx.audio.cineCircus?.canvasRip(_v.set(x, y, z), 0.8);
    // cannon (child of the root)
    this.cannon = new Cannon(ctx, this.root, A.turretGeo, A.barrelGeo, A.glossMat, A.arcMat);
    // Globe + ferris: their own scene children (they roll away)
    this.globe = new Globe(ctx, A.globeGeo(low), A.steelMat, A.bikeGeo, A.glossMat);
    this.root.updateMatrixWorld(true);
    _v.set(L.globe.x, L.globe.standH + this.globe.R + 0.05, L.globe.z).applyMatrix4(this.root.matrixWorld);
    this.globe.placeOnStand(_v.x, _v.y, _v.z, anchor.yaw);
    ctx.engine.scene.add(this.globe.group);
    this.globe.onStop = () => ctx.events.emit('toast', { text: '🌐 The Globe of Speed rolls to a stop: the riders tumble out', ms: 2400 });
    this.ferris = new Ferris(ctx, A.wheelGeo, A.glossMat, A.gondolaGeo, A.glossMat);
    _v.set(L.ferris.x, CIRCUS.ferris.hub, L.ferris.z).applyMatrix4(this.root.matrixWorld);
    this.ferris.placeAt(_v.x, _v.y, _v.z, anchor.yaw);
    ctx.engine.scene.add(this.ferris.group);
    this.acts = new Acts(ctx, this.root, anchor.seed);
    this.acts.onFall = (id) => this.track(id, false);
    ctx.engine.scene.add(this.root);
    this.writePoles();
    this.register();
    this.addColliders();
    this.addCrowd();
    this.offs.push(
      ctx.events.on('damage.hit', (e) => this.onDamageHit(e.input.position, e.input.radius, e.input.kind)),
      ctx.events.on('originShift', () => {
        for (const t of this.tracked) t.lastY = NaN;
      }),
    );
  }

  /** Root at the anchor (LOCAL). */
  private placeRoot(): void {
    const o = this.ctx.origin.offset;
    this.root.position.set(this.anchor.ax - o.x, this.anchor.ay, this.anchor.az - o.z);
    this.root.quaternion.setFromAxisAngle(_up, this.anchor.yaw);
    this.center.copy(this.root.position);
  }

  private frame(): SiteFrame {
    const o = this.ctx.origin.offset;
    return { x: this.anchor.ax - o.x, y: this.anchor.ay, z: this.anchor.az - o.z, yaw: this.anchor.yaw };
  }

  /** Site-frame point → LOCAL world. */
  toWorld(x: number, y: number, z: number, out: THREE.Vector3): THREE.Vector3 {
    return out.set(x, y, z).applyMatrix4(this.root.matrixWorld);
  }

  /** LOCAL world → site frame. */
  toSite(p: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 {
    _mi.copy(this.root.matrixWorld).invert();
    return out.copy(p).applyMatrix4(_mi);
  }

  // ─────────────────────────────── D01 ───────────────────────────────
  private register(): void {
    const D = this.ctx.damage;
    if (!D) return;
    const T = CIRCUS.tent;
    const parts: DestructiblePart[] = [];
    for (const [kx, kz] of L.kings) parts.push({ offset: new THREE.Vector3(kx, 0, kz), half: new THREE.Vector3(0.6, 14, 0.6), hp: T.kingHp, material: 'wood' });
    for (let i = 0; i < L.sideN; i++) {
      const a = (i / L.sideN) * Math.PI * 2;
      parts.push({ offset: new THREE.Vector3(Math.sin(a) * L.tentR, -14 + L.eaveH / 2, Math.cos(a) * L.tentR), half: new THREE.Vector3(0.45, L.eaveH / 2, 0.45), hp: T.sideHp, material: 'wood' });
    }
    for (let i = 0; i < L.sideN; i++) {
      const a = (i / L.sideN) * Math.PI * 2;
      const r = (L.tentR + L.stakeR) / 2;
      parts.push({ offset: new THREE.Vector3(Math.sin(a) * r, -14 + 2, Math.cos(a) * r), half: new THREE.Vector3(1.4, 2.2, 1.4), hp: T.stakeHp, material: 'soft' });
    }
    const c = this.toWorld(0, 14, 0, _v);
    this.tentH = D.register({
      kind: 'structure', material: 'soft', center: c, half: new THREE.Vector3(L.stakeR, 15, L.stakeR), yaw: this.anchor.yaw, hp: Infinity,
      parts, owner: this, height: L.topH, noTarget: false,
      onHit: (_h, hit) => this.tentHit(hit),
      onPartDestroyed: (_h, part) => this.partDown(part),
    });
    this.handles.push(this.tentH);
    // band stand
    this.handles.push(
      D.register({
        kind: 'structure', material: 'wood', center: this.toWorld(L.band.x, L.band.h / 2 + 0.6, L.band.z, _v), half: new THREE.Vector3(L.band.w / 2, L.band.h / 2 + 0.8, L.band.d / 2),
        yaw: this.anchor.yaw, hp: 300, owner: this,
        onHit: () => {},
        onDestroyed: () => this.bandWrecked(),
      }),
    );
    // Globe stand
    this.handles.push(
      D.register({
        kind: 'structure', material: 'metal', center: this.toWorld(L.globe.x, L.globe.standH + 4.5, L.globe.z, _v), radius: 5, hp: CIRCUS.globe.standHp, owner: this,
        onHit: () => {},
        onDestroyed: (_h, hit) => this.looseGlobe(hit?.dir ?? null),
      }),
    );
    // ferris
    this.handles.push(
      D.register({
        kind: 'structure', material: 'metal', center: this.toWorld(L.ferris.x, CIRCUS.ferris.hub, L.ferris.z, _v), half: new THREE.Vector3(15, 16, 2), yaw: this.anchor.yaw,
        hp: CIRCUS.ferris.hp, owner: this, height: 32,
        onHit: () => {},
        onDestroyed: (_h, hit) => this.looseWheel(hit?.dir ?? null),
      }),
    );
    // cannon
    this.handles.push(
      D.register({
        kind: 'structure', material: 'metal', center: this.toWorld(L.cannon.x, 2.2, L.cannon.z, _v), half: new THREE.Vector3(4, 2.2, 2), yaw: this.anchor.yaw + L.cannon.yaw,
        hp: CIRCUS.cannon.hp, owner: this,
        onHit: () => {},
        onDestroyed: () => this.cannonWrecked(),
      }),
    );
    // the juggler's torch pile
    this.handles.push(
      D.register({
        kind: 'misc', material: 'wood', center: this.toWorld(L.torch.x, 1, L.torch.z, _v), radius: 1.6, hp: 40, owner: this,
        onHit: (_h, hit) => {
          if (hit.input.kind === 'fire') this.igniteTorches();
        },
        onDestroyed: () => this.igniteTorches(),
      }),
    );
  }

  private tentHit(hit: DamageHit): void {
    const inp = hit.input;
    const k = inp.kind;
    if (k === 'explosion' || k === 'fire' || k === 'beam' || k === 'lava') {
      if (this.tent.state === 'up' || this.tent.state === 'down') {
        const r = Math.max(4, inp.radius);
        if (this.tent.igniteNear(inp.position, Math.min(14, r)) > 0) this.ctx.audio.cineCircus?.whoomp(inp.position, 0.6);
      }
    }
    if (k === 'explosion' && this.tent.state === 'up') {
      this.toSite(inp.position, _w);
      const lift = (hit.amount * Math.max(0.2, hit.falloff)) / CIRCUS.tent.blastLiftDiv;
      this.tent.addLift(lift, _w.x, _w.z);
    }
  }

  private partDown(part: number): void {
    const ctx = this.ctx;
    if (part < 28) {
      if (this.poleDead[part]) return;
      this.poleDead[part] = 1;
      this.poleT[part] = part < 4 ? 1.48 : 1.35;
      this.tent.setSupport(part, 0);
      this.disablePoleCollider(part);
      if (part < 4) {
        this.stats.kingsDown++;
        this.toWorld(L.kings[part][0], 6, L.kings[part][1], _v);
        ctx.audio.cineCircus?.poleCrack(_v, 1);
        ctx.events.emit('toast', { text: `🎪 King pole ${part + 1} is down: the canvas sags`, ms: 1800 });
      } else {
        this.toWorld(0, 4, 0, _v);
        ctx.audio.cineCircus?.poleCrack(_v, 0.5);
      }
      this.scare(18);
    } else {
      const i = part - 28;
      this.tent.cutRope(i);
    }
  }

  private disablePoleCollider(k: number): void {
    const list = this.colId >= 0 ? this.ctx.colliders.collidersOf(this.colId) : null;
    if (!list) return;
    for (const c of list) {
      if (!this.ctx.physics.world.colliders.contains(c.handle)) continue;
      const tag = this.ctx.physics.tagOf(c.handle);
      const d = tag?.data as { circusPole?: number } | undefined;
      if (d && d.circusPole === k) c.setEnabled(false);
    }
  }

  private addColliders(): void {
    const ctx = this.ctx;
    const a = this.anchor;
    const h = L.half;
    this.colId = ctx.colliders.addStatic('circus', { minX: a.ax - h, maxX: a.ax + h, minY: a.ay - 2, maxY: a.ay + 30, minZ: a.az - h, maxZ: a.az + h }, () =>
      buildLotColliders(ctx, this.frame(), (k) => !this.poleDead[k]),
    );
    this.wheelColId = ctx.colliders.addStatic('circus', { minX: a.ax - h, maxX: a.ax + h, minY: a.ay, maxY: a.ay + 32, minZ: a.az - h, maxZ: a.az + h }, () =>
      this.ferris.state === 'pinned' ? buildWheelCollider(ctx, this.frame(), CIRCUS.ferris.radius) : [],
    );
  }

  private addCrowd(): void {
    const N = this.ctx.npcs;
    if (!N.addCrowdArea) return;
    const B = L.bleach;
    const C = CIRCUS.crowd;
    for (const deg of B.angles) {
      const a = (deg * Math.PI) / 180;
      const ax = Math.sin(a), az = Math.cos(a), ux = az, uz = -ax;
      const pts: number[] = [];
      for (const [w, u] of [
        [B.r0, -B.hw + 0.3],
        [B.r0, B.hw - 0.3],
        [B.r1 - 0.3, B.hw - 0.3],
        [B.r1 - 0.3, -B.hw + 0.3],
      ]) {
        this.toWorld(ax * w + ux * u, 0, az * w + uz * u, _v);
        pts.push(_v.x, _v.z);
      }
      const id = N.addCrowdArea({
        shape: { kind: 'polygon', points: pts }, y: this.anchor.ay, density: C.density, kind: 'stadium',
        facing: { x: this.center.x, z: this.center.z }, tiers: { rows: C.rows, depth: C.depth, rise: C.rise },
      });
      if (id > 0) this.crowd.push(id);
    }
  }

  private dropCrowd(gather: boolean): void {
    const N = this.ctx.npcs;
    for (const id of this.crowd) N.removeCrowdArea?.(id);
    this.crowd.length = 0;
    if (gather) N.gatherAt?.(this.center.x, this.center.y, this.center.z, 48);
  }

  private scare(r: number): void {
    if (this.scareT > 0) return;
    this.scareT = 1.5;
    try {
      this.ctx.npcs.scare?.(this.center, r + 30);
    } catch {
      /* crowds */
    }
  }

  // ─────────────────────────────── big moments ───────────────────────────────
  private ropeSnapped(i: number): void {
    this.stats.snapped++;
    const a = (i / L.sideN) * Math.PI * 2;
    this.toWorld(Math.sin(a) * L.stakeR, 1, Math.cos(a) * L.stakeR, _v);
    this.ctx.audio.cineCircus?.ropeSnap(_v);
    try {
      this.ctx.fx.dust(_v, 0.6);
    } catch {
      /* fx */
    }
  }

  private collapsed(why: string): void {
    const ctx = this.ctx;
    ctx.events.emit('toast', { text: why === 'fire' ? '🔥 The burning big top comes down' : '🎪 The big top collapses onto the bleachers', ms: 2600 });
    ctx.events.emit('circus.collapse', { position: this.center, why });
    ctx.audio.cineCircus?.canvasWhoomp(this.toWorld(0, 8, 0, _v), 1);
    try {
      ctx.game.slowMo(0.45, 1.6);
    } catch {
      /* slow-mo */
    }
    // people under it: a few thrown, the rest crawl out and gather round
    const R = ctx.ragdolls;
    if (R) {
      for (let k = 0; k < 10; k++) {
        const a = Math.random() * Math.PI * 2, r = 12 + Math.random() * 7;
        this.toWorld(Math.sin(a) * r, 2 + Math.random() * 2, Math.cos(a) * r, _v);
        R.launch({
          from: { x: _v.x, y: _v.y - 1, z: _v.z, yaw: Math.random() * 6.28, clip: 'cower' }, seed: this.anchor.seed * 7 + k,
          velocity: { x: Math.sin(a) * 3, y: 2, z: Math.cos(a) * 3 }, owner: { kind: 'none', lieTime: 6 }, source: 'other',
        });
      }
    }
    this.dropCrowd(false);
    window.setTimeout(() => {
      try {
        ctx.npcs.gatherAt?.(this.center.x, this.center.y, this.center.z, 48);
      } catch {
        /* crowds */
      }
    }, 6000);
    for (let k = 4; k < NPOLE; k++) if (!this.poleDead[k]) this.poleT[k] = 0.35 + Math.random() * 0.4;
    emitDustRing(ctx, this.center, 30, 22, 7, 0.8, 4);
    ctx.npcs.scare?.(this.center, 80);
  }

  private kited(): void {
    const ctx = this.ctx;
    ctx.events.emit('toast', { text: '🪁 The whole big top lifts off like a kite', ms: 2600 });
    ctx.events.emit('circus.kite', { position: this.center });
    ctx.audio.cineCircus?.canvasWhoomp(this.toWorld(0, 20, 0, _v), 1.2);
    try {
      ctx.game.slowMo(0.4, 2);
    } catch {
      /* slow-mo */
    }
    ctx.npcs.scare?.(this.center, 60);
  }

  private caught(what: string): void {
    this.ctx.events.emit('toast', { text: `🪁 The big top drapes over ${what}`, ms: 2200 });
    if (what === 'the ferris wheel') this.ferris.wrapped = true;
    this.ctx.audio.cineCircus?.canvasWhoomp(this.tent.root.position, 0.7);
  }

  private bandWrecked(): void {
    if (this.bandDead) return;
    this.bandDead = true;
    this.bandDeadT = 0;
    this.ctx.events.emit('toast', { text: '🎺 The band stand is wrecked: only the calliope wheezes on', ms: 2000 });
  }

  /** Torch pile: a fireball and the wall catches. */
  igniteTorches(): void {
    const ctx = this.ctx;
    this.toWorld(L.torch.x, 1.2, L.torch.z, _v);
    try {
      ctx.fx.blast?.({ position: _v, tier: 'small', radius: 6, damage: false, legacy: false, shock: false });
    } catch {
      /* fx */
    }
    this.toWorld(L.torch.x * 1.1, 3, L.torch.z * 1.18, _w);
    this.tent.igniteNear(_w, 10);
    this.toWorld(L.torch.x * 1.1 + 2, 2, L.torch.z * 1.18, _w);
    this.tent.igniteNear(_w, 10);
    ctx.audio.cineCircus?.whoomp(_v, 1);
  }

  burn(): number {
    // the wall nearest the camera, else the torch pile
    const cam = this.ctx.engine.camera.position;
    this.toSite(cam, _w);
    const a = Math.atan2(_w.x, _w.z);
    this.toWorld(Math.sin(a) * L.tentR, 2, Math.cos(a) * L.tentR, _v);
    let n = this.tent.igniteNear(_v, 10);
    this.toWorld(Math.sin(a + 0.15) * L.tentR, 2, Math.cos(a + 0.15) * L.tentR, _v);
    n += this.tent.igniteNear(_v, 10);
    this.ctx.audio.cineCircus?.whoomp(_v, 1);
    return n;
  }

  looseGlobe(dir: THREE.Vector3 | null): boolean {
    const g = this.globe;
    if (g.state !== 'stand') return false;
    // out of the entrance (site +Z) unless pushed hard elsewhere
    this.root.updateMatrixWorld();
    _w.set(0, 0, 1).applyQuaternion(this.root.quaternion);
    if (dir && dir.lengthSq() > 0.01) _w.lerp(_v.copy(dir).setY(0).normalize(), 0.5).normalize();
    const home = this.anchor.city ? _p.set(-this.ctx.origin.offset.x, 0, -this.ctx.origin.offset.z).clone() : null;
    const ok = g.loose(_w.x * 9, _w.z * 9, home);
    if (ok) {
      this.ctx.events.emit('toast', { text: '🌐 The Globe of Speed breaks loose: the bikes are still looping inside!', ms: 2600 });
      this.ctx.events.emit('circus.globe', { position: g.group.position });
      try {
        this.ctx.npcs.film?.(g.group.position, true, 4, 90, 0.5);
        this.ctx.game.slowMo(0.5, 1.2);
      } catch {
        /* optional */
      }
      this.ctx.audio.cineCircus?.globeClang(g.group.position, 1);
      this.scare(30);
    }
    return ok;
  }

  looseWheel(dir: THREE.Vector3 | null): boolean {
    const f = this.ferris;
    const ok = f.loose(dir?.x ?? 1, dir?.z ?? 0);
    if (ok) {
      if (this.wheelColId >= 0) this.ctx.colliders.remove(this.wheelColId);
      this.wheelColId = -1;
      this.ctx.events.emit('toast', { text: '🎡 The ferris wheel comes off its axle and rolls!', ms: 2400 });
      this.ctx.audio.cineCircus?.globeClang(f.group.position, 1.4);
      this.scare(40);
    }
    return ok;
  }

  private cannonWrecked(): void {
    const c = this.cannon;
    if (c.dead) return;
    c.dead = true;
    c.tElev = 0.26;
    this.ctx.fx.blast?.({ position: this.toWorld(L.cannon.x, 2.5, L.cannon.z, _v), tier: 'medium', radius: 10, sourceRef: this });
  }

  /** A D01 apply anywhere: performers within reach fall, the crowd jumps. */
  private onDamageHit(p: THREE.Vector3, r: number, kind: string): void {
    if (!this.near) return;
    const dx = p.x - this.center.x, dz = p.z - this.center.z;
    if (dx * dx + dz * dz > 80 * 80) return;
    const reach = kind === 'bullet' ? 1.2 : Math.max(3, r * 1.2);
    this.acts.knock(p, reach, kind === 'bullet' ? 3 : 9);
    if (dx * dx + dz * dz < 40 * 40) this.scare(20);
  }

  // ─────────────────────────────── ragdolls on the nets ───────────────────────────────
  track(id: number, player: boolean): void {
    if (id < 0) return;
    for (const t of this.tracked) if (t.id === id) return;
    if (this.tracked.length > 24) this.tracked.shift();
    this.tracked.push({ id, lastY: NaN, bounces: 0, t: 0, player });
  }

  private nets(dt: number): void {
    const R = this.ctx.ragdolls;
    if (!R || !this.tracked.length || dt <= 0) return;
    const C = CIRCUS.cannon;
    for (let i = this.tracked.length - 1; i >= 0; i--) {
      const tr = this.tracked[i];
      tr.t += dt;
      if (tr.t > 14 || !R.pointOf(tr.id, 'pelvis', _v)) {
        this.tracked.splice(i, 1);
        continue;
      }
      this.toSite(_v, _w);
      const y = _w.y;
      if (tr.lastY === tr.lastY) {
        const vy = (y - tr.lastY) / dt;
        const n = this.inNet(_w.x, _w.z);
        if (n && vy < -3 && tr.bounces < C.netMaxBounces && tr.lastY > n.y - 0.2 && y < n.y + 0.9) {
          tr.bounces++;
          const up = -vy * (1 + C.netBounce * Math.pow(0.8, tr.bounces - 1));
          R.fling?.(tr.id, 0, up, 0, 2);
          this.stats.bounces++;
          this.ctx.audio.cineCircus?.netBoing(_v, Math.min(1, -vy / 20));
          if (tr.bounces === 1) {
            try {
              this.ctx.npcs.cheerAway?.(this.center, 0, 3, 90);
            } catch {
              /* crowds */
            }
            if (tr.player) this.ctx.events.emit('toast', { text: '🎯 Bullseye! Right in the net', ms: 1800 });
          }
        }
      }
      tr.lastY = y;
    }
  }

  private readonly netOut = { y: 0 };
  private inNet(x: number, z: number): { y: number } | null {
    const ln = L.landing;
    if (Math.abs(x - ln.x) < ln.hx && Math.abs(z - ln.z) < ln.hz) {
      this.netOut.y = ln.y;
      return this.netOut;
    }
    const s = L.safety;
    if (this.acts.netUp && Math.abs(x) < s.hx && Math.abs(z) < s.hz) {
      this.netOut.y = s.y;
      return this.netOut;
    }
    return null;
  }

  /** The player's car in the landing net: bounce it. */
  private carNet(): void {
    const v = this.ctx.vehicle;
    const ch = v.chassis;
    if (!v.active || !ch || this.ctx.game.mode !== 'car') return;
    const p = v.state.position;
    if (Math.abs(p.x - this.center.x) > 80 || Math.abs(p.z - this.center.z) > 80) return;
    this.toSite(p, _w);
    const ln = L.landing;
    if (Math.abs(_w.x - ln.x) > ln.hx || Math.abs(_w.z - ln.z) > ln.hz || _w.y > ln.y + 2.2) return;
    const lv = ch.linvel(_lv);
    if (lv.y > -6) return;
    ch.setLinvel({ x: lv.x * 0.6, y: -lv.y * CIRCUS.cannon.netBounce * 0.8, z: lv.z * 0.6 }, true);
    this.ctx.audio.cineCircus?.netBoing(p, 1);
    this.ctx.npcs.cheerAway?.(this.center, 0, 3, 90);
  }

  // ─────────────────────────────── the show ───────────────────────────────
  /** NPC cannonball: aim at the net and fire a C03 body. */
  npcShot(yawDeg?: number, elevDeg?: number, power?: number): string {
    const c = this.cannon;
    if (c.dead) return 'error: the cannon is wrecked';
    const R = this.ctx.ragdolls;
    if (!R) return 'error: ragdolls are off';
    let speed: number;
    if (yawDeg !== undefined && elevDeg !== undefined) {
      c.tYaw = c.yaw = (yawDeg * Math.PI) / 180;
      c.tElev = c.elev = (elevDeg * Math.PI) / 180;
      c.power = Math.max(0, Math.min(1, power ?? 0.6));
      speed = c.speed;
      c.update(0, 1);
    } else {
      this.toWorld(L.landing.x, L.landing.y, L.landing.z, _v);
      speed = c.aimAt(_v, c.tElev, CIRCUS.cannon.npcSpeedK);
      c.yaw = c.tYaw;
      c.elev = c.tElev;
      c.update(0, 1);
    }
    c.fire(_v, _w, speed);
    _w.normalize();
    const yaw = Math.atan2(_w.x, _w.z);
    _w.multiplyScalar(speed);
    const look = this.acts.ball?.h.appearance;
    const id = R.launch({
      look, seed: this.anchor.seed * 13 + this.stats.npcShots, from: { x: _v.x - _w.x * 0.05, y: _v.y - 1, z: _v.z - _w.z * 0.05, yaw, clip: 'skydive' },
      velocity: { x: _w.x, y: _w.y, z: _w.z }, spin: { x: 2.5, y: 0, z: 0 }, owner: { kind: 'none', lieTime: 5 }, source: 'other', conscious: true,
    });
    this.stats.npcShots++;
    this.track(id, false);
    if (this.acts.ball) this.acts.ball.down = true;
    return `cannonball away at ${Math.round(speed)} m/s`;
  }

  /** Per frame. t = show time (0..120). */
  update(dt: number, realDt: number, t: number, focus: THREE.Vector3): void {
    const ctx = this.ctx;
    this.dist = Math.sqrt((focus.x - this.center.x) ** 2 + (focus.z - this.center.z) ** 2);
    const near = this.dist < CIRCUS.actsNear;
    if (near !== this.near) {
      this.near = near;
      if (near) {
        this.acts.build();
        for (let i = 0; i < 3; i++) this.globe.riders[i] = this.acts.globeRiders[i] ?? null;
      } else {
        for (let i = 0; i < 3; i++) this.globe.riders[i] = null;
        this.acts.free();
      }
    }
    this.scareT = Math.max(0, this.scareT - dt);
    this.root.updateMatrixWorld();
    this.center.copy(this.root.position);
    // the show
    const act = near ? this.acts.update(t, dt) : null;
    if (act !== this.lastAct) {
      if (this.lastAct && this.lastAct !== 'band') {
        try {
          ctx.npcs.cheerAway?.(this.center, 0, 3, 60);
        } catch {
          /* crowds */
        }
      }
      this.lastAct = act;
      if (act === 'globe') ctx.npcs.film?.(this.globe.group.position, false, 4, 40, 0.3);
    }
    const gk = actAt(t, 'globe');
    if (this.globe.state === 'stand') this.globe.looping = gk >= 0 || this.globe.playerRides;
    // NPC cannonballs: the finale (+4 s) and mid-show at 58 s
    const ck = actAt(t, 'cannon');
    const shotKey = ck >= 4 ? 2 : t >= 58 && t < 64 ? 1 : 0;
    if (shotKey && shotKey !== this.npcShotKey && near && !this.operated && this.tent.state !== 'kite') {
      this.npcShotKey = shotKey;
      this.npcShotSafe();
    } else if (!shotKey) this.npcShotKey = 0;
    if (ck >= 0 && ck < 4 && !this.operated) {
      this.toWorld(L.landing.x, L.landing.y, L.landing.z, _v);
      this.cannon.aimAt(_v, 0.66, CIRCUS.cannon.npcSpeedK);
      if (ck > 1.4 && ck < 1.4 + dt * 1.5) ctx.audio.cineCircus?.drumRoll(this.cannon.turret.getWorldPosition(_v), 2.6);
    }
    // bow: little starbursts from the king pole tops at night
    const bk = actAt(t, 'bow');
    if (bk >= 0 && bk < dt * 1.5 && near) this.bowSparkles();
    this.safety.visible = this.acts.netUp;
    // the machinery
    this.tent.catchAt = this.ferris.state === 'pinned' || this.ferris.state === 'rolling' ? this.ferris.hub : null;
    this.tent.globeHere = this.globe.state === 'stand';
    this.tent.update(dt, near || this.dist < 900);
    this.cannon.update(dt, realDt);
    this.globe.update(dt, near || this.globe.state === 'loose');
    this.ferris.update(dt, near || this.ferris.state === 'rolling');
    this.updatePoles(dt);
    if (near) this.writeLines();
    this.lod();
    this.nets(dt);
    this.carNet();
    // wake of low fast things over the tent
    if ((this.wakeT -= dt) <= 0) {
      this.wakeT = 0.1;
      this.wake();
    }
    // the burning tent: smoke column, fire light, people run
    if (this.tent.burningAny) {
      if (this.tent.burntShare > CIRCUS.tent.plumeAt && !this.tent.plumeDone) {
        this.tent.plumeDone = true;
        try {
          this.plumeId = ctx.fx.plume?.({ position: this.center, kind: 'smoke', height: 600, width: 160, life: 240, glow: 0.8, source: 'circus' }) ?? -1;
        } catch {
          /* F10 */
        }
      }
      if (ctx.env.nightFactor > 0.3) ctx.fx.borrowLight?.(this.center.x, this.center.y + 12, this.center.z, 60 * Math.min(1, this.tent.burningCount / 30), 1, 0.55, 0.25, 80);
      this.scare(30);
      if (this.tent.burntShare > 0.15 && this.crowd.length) this.dropCrowd(true);
    }
    // the band (CircusSounds)
    const S = ctx.audio.cineCircus;
    if (S) {
      if (this.bandDead) this.bandDeadT += dt;
      const playing = near && this.tent.state !== 'down' && !(this.bandDead && this.bandDeadT > 9);
      S.band(this.anchor.id, playing ? this.toWorld(L.band.x, L.band.h + 1.5, L.band.z, _v) : null, this.bandDead ? Math.min(1, this.bandDeadT / 8) : 0);
      S.globe(this.anchor.id, this.globe.looping && (near || this.globe.state === 'loose') ? this.globe.group.position : null, this.globe.state === 'loose' ? this.globe.speed : 8);
    }
    // the Globe rips out through the canvas wall
    if (this.globe.state === 'loose' && !this.globeRipped && this.tent.state !== 'kite') {
      this.toSite(this.globe.group.position, _w);
      const r = Math.sqrt(_w.x * _w.x + _w.z * _w.z);
      if (r > L.tentR - 5 && r < L.tentR + 3) {
        this.globeRipped = true;
        this.tent.rip(this.globe.group.position, 8);
        this.toWorld(_w.x * 1.02, 4, _w.z * 1.02, _v);
        this.tent.rip(_v, 8);
      }
    }
  }

  private npcShotSafe(): void {
    try {
      this.npcShot();
    } catch {
      /* the show goes on */
    }
  }

  /** Low fast things over the tent (your plane, a jet, the hero at speed) belly the canvas up. */
  private wake(): void {
    const ctx = this.ctx;
    if (this.tent.state !== 'up') return;
    const T = CIRCUS.tent;
    let h;
    try {
      h = ctx.control.active.handoff(_hand);
    } catch {
      return;
    }
    const sp = h.velocity.length();
    if (sp < T.wakeSpeed) return;
    const dx = h.position.x - this.center.x, dz = h.position.z - this.center.z;
    const d = Math.sqrt(dx * dx + dz * dz);
    const reach = L.tentR + T.wakeWithin;
    const above = h.position.y - this.center.y;
    if (d > reach || above > T.wakeBelow + L.topH || above < -5) return;
    const close = (1 - d / reach) * (1 - Math.max(0, above - L.topH) / T.wakeBelow);
    const k = T.wakeK * 0.1 * close * Math.min(3, sp / 60);
    if (k <= 0) return;
    // the push comes from where it flies
    this.toSite(_v.copy(h.position), _w);
    this.tent.addLift(k, _w.x, _w.z);
    if (Math.random() < 0.3) this.ctx.audio.cineCircus?.canvasFlap(this.toWorld(0, 18, 0, _p), Math.min(1, this.tent.lift));
  }

  private bowSparkles(): void {
    const ctx = this.ctx;
    for (let k = 0; k < 4; k++) {
      const [x, z] = L.kings[k];
      this.toWorld(x, L.topH + 1.5, z, _v);
      try {
        ctx.fx.sparks(_v, _up, 1.2);
        if (ctx.env.nightFactor > 0.4) ctx.fx.flash?.(_v.x, _v.y, _v.z, 900, 6, 50);
      } catch {
        /* fx */
      }
    }
    ctx.audio.cineCircus?.cymbal(this.toWorld(L.band.x, L.band.h + 1.5, L.band.z, _v));
  }

  /**
   * ASK-T1 (draw calls) · far from the camera a resting site is 3 draws: the merged lot (+ poles + cannon), the canvas
   * and the ferris wheel. Small things (rigging, bikes, gondolas) go; the Globe hides inside the closed canvas; the
   * lot / cannon / wheel stop casting shadows. Anything knocked about (a pole down, the cannon wrecked or manned, the
   * Globe or the wheel loose, the canvas burning) keeps its real meshes.
   */
  private lod(): void {
    const cam = this.ctx.engine.camera.position;
    const F = CIRCUS.lod;
    const dx = cam.x - this.center.x, dy = cam.y - this.center.y, dz = cam.z - this.center.z;
    const d2 = dx * dx + dy * dy + dz * dz;
    const lim = this.far ? F.far - F.hyst : F.far;
    const far = d2 > lim * lim;
    this.far = far;
    const c = this.cannon;
    let rest = far && !c.dead && !this.operated && !c.showArc;
    if (rest) {
      for (let k = 0; k < NPOLE; k++) {
        if (this.poleA[k] !== 0 || this.poleT[k] !== 0) {
          rest = false;
          break;
        }
      }
    }
    this.lotFar.visible = rest;
    this.lot.visible = !rest;
    this.poles.visible = !rest;
    c.turret.visible = !rest;
    this.lines.visible = !far;
    this.lot.castShadow = !far;
    c.turret.castShadow = c.barrel.castShadow = !far;
    const tent = this.tent;
    const sealed = far && tent.state === 'up' && !tent.burningAny && tent.burntShare < 0.01;
    const g = this.globe;
    const gStand = g.state === 'stand';
    g.lattice.visible = !(sealed && gStand);
    g.lattice.castShadow = !(far && gStand);
    g.bikes.visible = !(far && gStand);
    const f = this.ferris;
    const pinned = f.state === 'pinned';
    f.gondolas.visible = !(far && pinned);
    f.wheel.castShadow = !(far && pinned);
  }

  private writePoles(): void {
    for (let k = 0; k < NPOLE; k++) {
      let x: number, z: number, h: number, r: number;
      if (k < 4) {
        x = L.kings[k][0];
        z = L.kings[k][1];
        h = L.topH + 1;
        r = 0.32;
      } else {
        const a = ((k - 4) / L.sideN) * Math.PI * 2;
        x = Math.sin(a) * L.tentR;
        z = Math.cos(a) * L.tentR;
        h = L.eaveH + 0.6;
        r = 0.14;
      }
      const a = this.poleA[k];
      const dx = this.poleDir[k * 2], dz = this.poleDir[k * 2 + 1];
      _w.set(dz, 0, -dx);
      _q.setFromAxisAngle(_w, a);
      _m.compose(_v.set(x, 0, z), _q, _s.set(r, h, r));
      this.poles.setMatrixAt(k, _m);
    }
    this.poles.instanceMatrix.needsUpdate = true;
    this.poles.computeBoundingSphere(); // T1 hook (HEALTH-923-b)
  }

  private updatePoles(dt: number): void {
    let moving = false;
    for (let k = 0; k < NPOLE; k++) {
      const t = this.poleT[k];
      if (this.poleA[k] === t && this.poleV[k] === 0) continue;
      moving = true;
      // a falling pole accelerates like a hinged stick, then thuds and settles
      this.poleV[k] += (2.5 * Math.sin(this.poleA[k] + 0.08) + 0.6) * dt * (this.poleA[k] < t ? 1 : -1);
      this.poleA[k] += this.poleV[k] * dt;
      if ((this.poleV[k] > 0 && this.poleA[k] >= t) || (this.poleV[k] < 0 && this.poleA[k] <= t)) {
        if (Math.abs(this.poleV[k]) > 0.8 && k < 4 && t > 1) {
          const dx = this.poleDir[k * 2], dz = this.poleDir[k * 2 + 1];
          this.toWorld(L.kings[k][0] + dx * 18, 0.5, L.kings[k][1] + dz * 18, _v);
          emitDustRing(this.ctx, _v, 4, 8, 4, 0.78, 2);
        }
        this.poleA[k] = t;
        this.poleV[k] = Math.abs(this.poleV[k]) > 0.5 ? -this.poleV[k] * 0.2 : 0;
        if (this.poleV[k] !== 0) this.poleA[k] = t - 0.001 * Math.sign(this.poleV[k]);
      }
    }
    if (moving) this.writePoles();
  }

  private seg(i: number, ax: number, ay: number, az: number, bx: number, by: number, bz: number): void {
    const o = i * 6, P = this.linePos;
    P[o] = ax;
    P[o + 1] = ay;
    P[o + 2] = az;
    P[o + 3] = bx;
    P[o + 4] = by;
    P[o + 5] = bz;
  }

  private writeLines(): void {
    let n = 0;
    // guy ropes: side pole tops → stakes (snapped: a stub dangling from the pole)
    for (let i = 0; i < L.sideN; i++) {
      const a = (i / L.sideN) * Math.PI * 2;
      const sx = Math.sin(a), sz = Math.cos(a);
      const k = 4 + i;
      const pa = this.poleA[k];
      const dx = this.poleDir[k * 2], dz = this.poleDir[k * 2 + 1];
      const h = L.eaveH + 0.5;
      const tx = sx * L.tentR + dx * Math.sin(pa) * h, ty = Math.cos(pa) * h, tz = sz * L.tentR + dz * Math.sin(pa) * h;
      if (this.tent.ropes[i] || this.tent.flying) this.seg(n++, tx, ty, tz, tx + sx * 1.2, Math.max(0.05, ty - 3), tz + sz * 1.2);
      else this.seg(n++, tx, ty, tz, sx * L.stakeR, 0.4, sz * L.stakeR);
    }
    // trapeze ropes
    const T = L.trapeze;
    const b1 = this.acts.bar1, b2 = this.acts.bar2;
    this.seg(n++, -T.x, T.pivotY, -0.6, b1.x, b1.y, -0.6);
    this.seg(n++, -T.x, T.pivotY, 0.6, b1.x, b1.y, 0.6);
    this.seg(n++, T.x, T.pivotY, -0.6, b2.x, b2.y, -0.6);
    this.seg(n++, T.x, T.pivotY, 0.6, b2.x, b2.y, 0.6);
    this.seg(n++, b1.x, b1.y, -0.6, b1.x, b1.y, 0.6);
    this.seg(n++, b2.x, b2.y, -0.6, b2.x, b2.y, 0.6);
    // the high wire + the walker's balance pole
    this.seg(n++, -L.wire.x, L.wire.h, L.wire.z, L.wire.x, L.wire.h, L.wire.z);
    const w = this.acts.wireAt;
    if (this.acts.wireOn) this.seg(n++, w.x, w.y, w.z - 3.2, w.x, w.y + Math.sin(performance.now() * 0.0011) * 0.15, w.z + 3.2);
    else this.seg(n++, 0, 0, 0, 0, 0, 0);
    // stilts
    for (let i = 0; i < 6; i++) {
      const f = this.acts.stiltFeet[i];
      if (this.acts.stiltOn) this.seg(n++, f.x, 0, f.z, f.x, 1.75, f.z);
      else this.seg(n++, 0, 0, 0, 0, 0, 0);
    }
    while (n < NLINE) this.seg(n++, 0, 0, 0, 0, 0, 0);
    (this.lines.geometry.getAttribute('position') as THREE.BufferAttribute).needsUpdate = true;
  }

  fixedUpdate(dt: number): void {
    this.tent.fixedUpdate(dt);
    this.globe.fixedUpdate(dt);
    this.ferris.fixedUpdate(dt);
  }

  info(): Record<string, unknown> {
    return {
      id: this.anchor.id, dist: Math.round(this.dist), tent: this.tent.state, lift: +this.tent.lift.toFixed(2),
      burning: this.tent.burningCount, burnt: +this.tent.burntShare.toFixed(2), kingsOut: this.tent.kingsDown(),
      globe: this.globe.state, globeSpeed: +this.globe.speed.toFixed(1), ferris: this.ferris.state, cannonDead: this.cannon.dead,
      band: this.bandDead ? 'calliope' : 'playing', ...this.stats,
    };
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    for (const h of this.handles) {
      try {
        h.unregister();
      } catch {
        /* D01 */
      }
    }
    this.handles.length = 0;
    if (this.colId >= 0) this.ctx.colliders.remove(this.colId);
    if (this.wheelColId >= 0) this.ctx.colliders.remove(this.wheelColId);
    this.colId = this.wheelColId = -1;
    this.dropCrowd(false);
    this.acts.free();
    this.ctx.audio.cineCircus?.band(this.anchor.id, null, 0);
    this.ctx.audio.cineCircus?.globe(this.anchor.id, null, 0);
    this.tent.dispose();
    this.cannon.dispose();
    this.globe.dispose();
    this.ferris.dispose();
    this.root.removeFromParent();
    this.poles.dispose();
    this.lines.geometry.dispose();
  }
}
