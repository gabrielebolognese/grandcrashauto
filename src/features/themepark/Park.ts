import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { reportError } from '../../core/debugOverlay';
import { G, RAPIER, groups, type ColliderKind, type SurfaceMaterial } from '../../core/Physics';
import type { DestructibleHandle } from '../damage/types';
import type { StructureSite } from '../structures/types';
import { Carousel } from './Carousel';
import { Coaster } from './Coaster';
import { PARK } from './config';
import { Geo, PAL, STALL_COLORS } from './geo';
import { LAYOUT, PARK_SIZE } from './gen';
import { parkMaterial } from './materials';
import { Mascots } from './Mascots';
import { Parts } from './parts';
import { DropTower } from './Tower';
import type { ParkHost, Ride } from './types';
import { Wheel } from './Wheel';

const UP = new THREE.Vector3(0, 1, 0);
const _v = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _inv = new THREE.Matrix4();
const _s = new THREE.Vector3(1, 1, 1);

/**
 * S10 · One live theme park (S01 site, built by the structure streamer): the root group at the site (LOCAL position,
 * yaw), the static mesh (ground, paths, plaza, car park, fence, gate, station, lamps), the parts batch shared by every
 * ride, the name sign, the floor / stall colliders near the player, and the rides: Coaster, Wheel, DropTower,
 * Carousel, Mascots (+ the stalls here). Site frame: x right, y up from the floor, z toward the gate (+Z).
 */
export class Park {
  readonly key: string;
  readonly name: string;
  readonly site: StructureSite;
  readonly root = new THREE.Group();
  readonly parts = new Parts();
  readonly coaster: Coaster;
  readonly wheel: Wheel;
  readonly tower: DropTower;
  readonly carousel: Carousel;
  readonly mascots: Mascots;
  private rides: Ride[];
  private staticMesh: THREE.Mesh | null = null;
  private sign: THREE.Mesh | null = null;
  private signTex: THREE.CanvasTexture | null = null;
  private signMat: THREE.MeshBasicMaterial | null = null;
  private cols: RAPIER_T.Collider[] = [];
  physOn = false;
  hidden = false;
  private disposed = false;
  dist = 0;
  /** Stalls: parts instance + D01 handle. */
  private stallGeo: number[] = [];
  private stalls: { id: number; h: DestructibleHandle | null; dead: boolean }[] = [];
  private crowdIds: number[] = [];

  constructor(readonly host: ParkHost, site: StructureSite) {
    this.site = site;
    this.key = site.key;
    this.name = site.name;
    const o = host.ctx.origin.offset;
    this.root.name = `park-${site.key}`;
    this.root.userData.owner = 'themepark';
    this.root.position.set(site.ax - o.x, site.ay, site.az - o.z);
    this.root.rotation.y = site.yaw;
    this.root.updateMatrixWorld(true);
    this.coaster = new Coaster(this);
    this.wheel = new Wheel(this);
    this.tower = new DropTower(this);
    this.carousel = new Carousel(this);
    this.mascots = new Mascots(this);
    this.rides = [this.coaster, this.wheel, this.tower, this.carousel, this.mascots];
  }

  // ─────────────────────────────── frames ───────────────────────────────
  /** Site frame → LOCAL (scene). */
  toLocal(x: number, y: number, z: number, out: THREE.Vector3): THREE.Vector3 {
    const p = this.root.position, c = Math.cos(this.site.yaw), s = Math.sin(this.site.yaw);
    return out.set(p.x + x * c + z * s, p.y + y, p.z - x * s + z * c);
  }

  /** LOCAL → site frame. */
  toSite(x: number, y: number, z: number, out: THREE.Vector3): THREE.Vector3 {
    const p = this.root.position, c = Math.cos(this.site.yaw), s = Math.sin(this.site.yaw);
    const dx = x - p.x, dz = z - p.z;
    return out.set(dx * c - dz * s, y - p.y, dx * s + dz * c);
  }

  /** Site-frame direction → LOCAL direction. */
  dirToLocal(x: number, y: number, z: number, out: THREE.Vector3): THREE.Vector3 {
    const c = Math.cos(this.site.yaw), s = Math.sin(this.site.yaw);
    return out.set(x * c + z * s, y, -x * s + z * c);
  }

  /** LOCAL direction → site frame. */
  dirToSite(x: number, y: number, z: number, out: THREE.Vector3): THREE.Vector3 {
    const c = Math.cos(this.site.yaw), s = Math.sin(this.site.yaw);
    return out.set(x * c - z * s, y, x * s + z * c);
  }

  /** A LOCAL world matrix → the site frame (parts instances): out = root⁻¹ × m. */
  fromLocal(m: THREE.Matrix4, out: THREE.Matrix4): THREE.Matrix4 {
    _q.setFromAxisAngle(UP, this.site.yaw);
    _inv.compose(this.root.position, _q, _s).invert();
    return out.multiplyMatrices(_inv, m);
  }

  /** A site-frame matrix → LOCAL: out = root × m. */
  siteToLocal(m: THREE.Matrix4, out: THREE.Matrix4): THREE.Matrix4 {
    _q.setFromAxisAngle(UP, this.site.yaw);
    _inv.compose(this.root.position, _q, _s);
    return out.multiplyMatrices(_inv, m);
  }

  /** Ground height under a SITE point (m, site y): the floor inside the pad, the world outside. */
  groundAt(x: number, z: number): number {
    if (Math.abs(x) < PARK_SIZE.hx && Math.abs(z) < PARK_SIZE.hz) return 0;
    try {
      this.toLocal(x, 0, z, _v);
      const h = this.host.ctx.world.groundHeightAt(_v.x, _v.z);
      return Number.isFinite(h) ? h - this.root.position.y : 0;
    } catch {
      return 0;
    }
  }

  // ─────────────────────────────── build ───────────────────────────────
  *build(): Generator<void, void, void> {
    const ctx = this.host.ctx;
    // the static mesh
    const g = new Geo();
    this.buildStatic(g);
    this.staticMesh = new THREE.Mesh(g.toGeometry(), parkMaterial());
    this.staticMesh.name = 'themepark-static';
    this.staticMesh.receiveShadow = true;
    this.staticMesh.castShadow = true;
    this.root.add(this.staticMesh);
    yield;
    this.buildSign();
    yield;
    // ride geometries
    this.prepareStalls();
    for (const r of this.rides) {
      const job = r.prepare();
      if (job) yield* job;
      yield;
    }
    const mesh = this.parts.create('themepark');
    this.root.add(mesh);
    yield;
    this.placeStalls();
    for (const r of this.rides) {
      try {
        r.place();
      } catch (err) {
        reportError('[themepark] ride place failed', err);
      }
      yield;
    }
    if (this.hidden) this.setHidden(true);
    void ctx;
  }

  private buildStatic(g: Geo): void {
    const S = PARK_SIZE;
    const L = LAYOUT;
    // ground: lawn, the car park, the plaza, the paths
    g.color(PAL.grass, 0, 0.92).flat(-S.hx, -S.hz, S.hx, S.hz, 0.02);
    g.color(PAL.asphalt).flat(L.carPark.x0, L.carPark.z0, L.carPark.x1, L.carPark.z1, 0.04);
    g.color(PAL.white);
    for (let x = L.carPark.x0 + 4; x < L.carPark.x1; x += 5) g.flat(x - 0.08, L.carPark.z0 + 2, x + 0.08, L.carPark.z0 + 8, 0.06);
    for (let x = L.carPark.x0 + 4; x < L.carPark.x1; x += 5) g.flat(x - 0.08, L.carPark.z1 - 8, x + 0.08, L.carPark.z1 - 2, 0.06);
    g.color(PAL.cream).flat(-62, L.plaza.z0, 62, L.plaza.z1 - 4, 0.05);
    g.color(PAL.path);
    g.flat(-6, -14, 6, L.plaza.z0, 0.05); // the avenue
    g.flat(L.wheel.x, 76, -6, 84, 0.05); // to the wheel
    g.flat(6, 66, L.tower.x, 74, 0.05); // to the drop tower
    g.flat(-40, -24, 40, -14, 0.05); // station forecourt
    g.color(PAL.peach).disc(L.carousel.x, 0.06, L.carousel.z, L.carousel.r + 2, L.carousel.r + 6, 28);
    // fence (posts + two rails), the front fence has the gate gap
    g.color(PAL.white);
    const fx = S.hx - 4, fzB = -S.hz + 4, fzF = L.plaza.z1 - 4;
    const fenceRun = (x0: number, z0: number, x1: number, z1: number) => {
      const len = Math.sqrt((x1 - x0) ** 2 + (z1 - z0) ** 2);
      const n = Math.max(1, Math.round(len / 8));
      for (let k = 0; k <= n; k++) {
        const t = k / n;
        g.box(x0 + (x1 - x0) * t, 0.8, z0 + (z1 - z0) * t, 0.09, 0.8, 0.09);
      }
      g.beam(x0, 0.7, z0, x1, 0.7, z1, 0.08, 0.1);
      g.beam(x0, 1.4, z0, x1, 1.4, z1, 0.08, 0.1);
    };
    fenceRun(-fx, fzB, fx, fzB);
    fenceRun(-fx, fzB, -fx, fzF);
    fenceRun(fx, fzB, fx, fzF);
    fenceRun(-fx, fzF, -14, fzF);
    fenceRun(14, fzF, fx, fzF);
    // the gate: two striped towers + an arch with chasing bulbs
    const gz = fzF;
    for (const sx of [-1, 1]) {
      g.color(sx < 0 ? PAL.coral : PAL.aqua).cyl(sx * 11, 0, gz, 1.8, 1.5, 12, 10);
      g.color(PAL.butter).cyl(sx * 11, 12, gz, 2.2, 0, 3.2, 10);
      g.color(PAL.bulb, 2);
      for (let y = 1.5; y < 12; y += 1.5) g.box(sx * 11 + sx * 1.75, y, gz, 0.12, 0.12, 0.12);
    }
    g.color(PAL.lilac);
    const arch = 14;
    for (let k = 0; k < arch; k++) {
      const a0 = (k / arch) * Math.PI, a1 = ((k + 1) / arch) * Math.PI;
      g.beam(-Math.cos(a0) * 11, 9 + Math.sin(a0) * 3.5, gz, -Math.cos(a1) * 11, 9 + Math.sin(a1) * 3.5, gz, 0.9, 1.1);
    }
    g.color(PAL.bulb, 2);
    for (let k = 0; k <= 24; k++) {
      const a = (k / 24) * Math.PI;
      g.box(-Math.cos(a) * 11, 9 + Math.sin(a) * 3.5 + 0.7, gz + 0.5, 0.14, 0.14, 0.14);
    }
    // the coaster station: platform, posts, a striped roof
    const st = L.station;
    g.color(PAL.sand).box((st.x0 + st.x1) / 2, 0.45, st.z + 3.2, (st.x1 - st.x0) / 2, 0.45, 1.8, 0, false);
    g.color(PAL.white);
    for (let x = st.x0; x <= st.x1; x += 7) {
      g.box(x, 3.2, st.z + 4.8, 0.18, 3.2, 0.18);
      g.box(x, 3.2, st.z - 2.6, 0.18, 3.2, 0.18);
    }
    for (let k = 0; k < 8; k++) {
      const x0 = st.x0 - 2 + ((st.x1 - st.x0 + 4) * k) / 8, x1 = st.x0 - 2 + ((st.x1 - st.x0 + 4) * (k + 1)) / 8;
      g.color(k % 2 ? PAL.coral : PAL.cream).quad(x0, 6.4, st.z + 5.6, x1, 6.4, st.z + 5.6, x1, 7.6, st.z + 1.4, x0, 7.6, st.z + 1.4);
      g.color(k % 2 ? PAL.cream : PAL.coral).quad(x0, 7.6, st.z + 1.4, x1, 7.6, st.z + 1.4, x1, 6.4, st.z - 3.4, x0, 6.4, st.z - 3.4);
    }
    g.color(PAL.bulb, 2);
    for (let x = st.x0 - 2; x <= st.x1 + 2; x += 1.6) g.box(x, 6.3, st.z + 5.6, 0.1, 0.1, 0.1);
    // carousel base, drop-tower base, wheel pads
    g.color(PAL.cream).cyl(L.carousel.x, 0, L.carousel.z, L.carousel.r + 1.2, L.carousel.r + 1.2, 0.5, 28, true);
    g.color(PAL.steel).box(L.tower.x, 0.5, L.tower.z, 6, 0.5, 6);
    g.color(PAL.cream).box(L.tower.x, 1.2, L.tower.z, 4.5, 0.2, 4.5);
    g.color(PAL.steel);
    for (const sx of [-1, 1]) for (const sz of [-1, 1]) g.box(L.wheel.x + sx * 5, 0.4, L.wheel.z + sz * 19, 1.5, 0.4, 2.5);
    // lamp posts with glowing heads along the avenue and the plaza
    for (let k = 0; k < 14; k++) {
      const x = k % 2 ? 8 : -8, z = -8 + Math.floor(k / 2) * 16;
      g.color(PAL.dark).cyl(x, 0, z, 0.12, 0.1, 4.6, 6, false);
      g.color(PAL.bulb, 1).ellipsoid(x, 4.8, z, 0.38, 0.38, 0.38, 6, 4);
    }
    // round bushes and flower beds
    for (let k = 0; k < 18; k++) {
      const a = (k / 18) * Math.PI * 2;
      const x = Math.cos(a) * 52, z = 122 + Math.sin(a) * 14;
      if (Math.abs(x) < 14 && z > 128) continue;
      g.color(k % 3 ? 0x5ea65a : 0x6fbf6a).ellipsoid(x, 1.1, z, 1.6, 1.3, 1.6, 7, 4);
      g.color(k % 2 ? PAL.pink : PAL.butter).ellipsoid(x, 2.2, z, 0.5, 0.3, 0.5, 5, 3);
    }
  }

  private buildSign(): void {
    try {
      const c = document.createElement('canvas');
      c.width = 1024;
      c.height = 160;
      const x = c.getContext('2d');
      if (!x) return;
      const grd = x.createLinearGradient(0, 0, 1024, 0);
      grd.addColorStop(0, '#ff7a6b');
      grd.addColorStop(0.5, '#b8a6e8');
      grd.addColorStop(1, '#5cc8d6');
      x.fillStyle = grd;
      x.fillRect(0, 0, 1024, 160);
      x.fillStyle = '#fff4e0';
      x.font = 'bold 92px "Trebuchet MS", sans-serif';
      x.textAlign = 'center';
      x.textBaseline = 'middle';
      x.lineWidth = 10;
      x.strokeStyle = '#3b3f4a';
      x.strokeText(this.name, 512, 84, 980);
      x.fillText(this.name, 512, 84, 980);
      this.signTex = new THREE.CanvasTexture(c);
      this.signTex.colorSpace = THREE.SRGBColorSpace;
      this.signMat = new THREE.MeshBasicMaterial({ map: this.signTex, side: THREE.DoubleSide, toneMapped: false });
      this.signMat.name = 'themepark-sign';
      this.sign = new THREE.Mesh(new THREE.PlaneGeometry(19, 2.9), this.signMat);
      this.sign.position.set(0, 14.2, LAYOUT.plaza.z1 - 4 + 0.6);
      this.sign.name = 'themepark-sign';
      this.root.add(this.sign);
    } catch (err) {
      reportError('[themepark] sign failed', err);
    }
  }

  // ─────────────────────────────── stalls ───────────────────────────────
  private prepareStalls(): void {
    for (let c = 0; c < STALL_COLORS.length; c++) {
      const g = new Geo();
      // counter + back wall + striped awning + a glowing sign box
      g.color(PAL.cream).box(0, 0.55, 0.6, 2.2, 0.55, 0.5);
      g.color(STALL_COLORS[c]).box(0, 1.6, -0.9, 2.2, 1.6, 0.12);
      g.color(PAL.white).box(-2.1, 1.6, 0, 0.08, 1.6, 1.1);
      g.box(2.1, 1.6, 0, 0.08, 1.6, 1.1);
      for (let k = 0; k < 6; k++) {
        const x0 = -2.4 + (4.8 * k) / 6, x1 = -2.4 + (4.8 * (k + 1)) / 6;
        g.color(k % 2 ? PAL.white : STALL_COLORS[c]).quad(x0, 2.6, 1.9, x1, 2.6, 1.9, x1, 3.4, -1.0, x0, 3.4, -1.0);
      }
      g.color(STALL_COLORS[(c + 2) % STALL_COLORS.length], 1).box(0, 3.9, -0.6, 1.4, 0.45, 0.12);
      this.stallGeo.push(this.parts.geo(g.toGeometry()));
    }
    this.parts.reserve(LAYOUT.stalls.length);
  }

  private placeStalls(): void {
    const D = this.host.ctx.damage;
    for (const [x, z, yaw, c] of LAYOUT.stalls) {
      _q.setFromAxisAngle(UP, yaw);
      _m.compose(_v.set(x, 0, z), _q, _s);
      const id = this.parts.add(this.stallGeo[c % this.stallGeo.length], _m);
      const rec = { id, h: null as DestructibleHandle | null, dead: false };
      if (D) {
        try {
          rec.h = D.register({
            kind: 'prop', material: 'wood', center: this.toLocal(x, 2, z, new THREE.Vector3()), half: new THREE.Vector3(2.4, 2, 1.8), yaw: this.site.yaw + yaw, hp: 120,
            owner: this, onHit: () => {},
            onDestroyed: (_h, hit) => {
              rec.dead = true;
              this.parts.visible(rec.id, false);
              const p = this.toLocal(x, 1.5, z, new THREE.Vector3());
              try {
                D.debris.burst(p, { count: 10, size: 0.6, look: 'wood', color: STALL_COLORS[c % STALL_COLORS.length], speed: 9 + (hit ? Math.min(20, hit.amount / 40) : 0) });
              } catch {
                /* pool off */
              }
              this.host.ctx.fx.dust(p, 0.8, 0xe9c9a8);
            },
            onRestore: () => {
              rec.dead = false;
              this.parts.visible(rec.id, true);
              _q.setFromAxisAngle(UP, yaw);
              this.parts.set(rec.id, _m.compose(_v.set(x, 0, z), _q, _s));
            },
          });
        } catch (err) {
          reportError('[themepark] stall register failed', err);
        }
      }
      this.stalls.push(rec);
    }
  }

  // ─────────────────────────────── physics ───────────────────────────────
  private buildPhysics(): void {
    if (this.physOn) return;
    this.physOn = true;
    const ctx = this.host.ctx;
    const w = ctx.physics?.world;
    if (w) {
      const box = (x: number, y: number, z: number, yaw: number, hx: number, hy: number, hz: number, kind: ColliderKind, mat: SurfaceMaterial): void => {
        this.toLocal(x, y, z, _v);
        _q.setFromAxisAngle(UP, this.site.yaw + yaw);
        try {
          const c = w.createCollider(RAPIER.ColliderDesc.cuboid(hx, hy, hz).setTranslation(_v.x, _v.y, _v.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }).setFriction(kind === 'road' ? 0.9 : 0.5).setCollisionGroups(groups(G.WORLD, G.ALL)));
          ctx.physics.tag(c, { kind, material: mat });
          this.cols.push(c);
        } catch {
          /* world gone */
        }
      };
      const S = PARK_SIZE;
      box(0, -0.5, 0, 0, S.hx, 0.5, S.hz, 'road', 'asphalt');
      const st = LAYOUT.station;
      box((st.x0 + st.x1) / 2, 0.45, st.z + 3.2, 0, (st.x1 - st.x0) / 2, 0.45, 1.8, 'staticProp', 'concrete');
      for (const sx of [-1, 1]) box(sx * 11, 6, LAYOUT.plaza.z1 - 4, 0, 1.7, 6, 1.7, 'building', 'concrete');
      box(LAYOUT.carousel.x, 0.25, LAYOUT.carousel.z, 0, LAYOUT.carousel.r + 1, 0.25, LAYOUT.carousel.r + 1, 'staticProp', 'concrete');
      box(LAYOUT.tower.x, 0.5, LAYOUT.tower.z, 0, 6, 0.5, 6, 'staticProp', 'concrete');
      for (const [x, z, yaw] of LAYOUT.stalls) box(x, 1.6, z, yaw, 2.3, 1.6, 1.3, 'staticProp', 'wood');
    }
    for (const r of this.rides) {
      try {
        r.physics(true);
      } catch (err) {
        reportError('[themepark] ride physics failed', err);
      }
    }
  }

  private dropPhysics(): void {
    if (!this.physOn) return;
    this.physOn = false;
    const ph = this.host.ctx.physics;
    for (const c of this.cols) {
      try {
        ph.removeCollider(c);
      } catch {
        /* gone */
      }
    }
    this.cols.length = 0;
    for (const r of this.rides) {
      try {
        r.physics(false);
      } catch (err) {
        reportError('[themepark] ride physics off failed', err);
      }
    }
  }

  // ─────────────────────────────── visitors (C04) ───────────────────────────────
  private setCrowds(on: boolean): void {
    const npcs = this.host.ctx.npcs;
    if (on === this.crowdIds.length > 0) return;
    if (!on) {
      for (const id of this.crowdIds) if (id >= 0) npcs?.removeCrowdArea?.(id);
      this.crowdIds = [];
      return;
    }
    if (npcs?.addCrowdArea && PARK.crowdDensity > 0) {
      const rect = (x0: number, z0: number, x1: number, z1: number): number[] => {
        const pts: number[] = [];
        for (const [x, z] of [[x0, z0], [x1, z0], [x1, z1], [x0, z1]]) {
          this.toLocal(x, 0, z, _v);
          pts.push(_v.x, _v.z);
        }
        return pts;
      };
      const areas = [rect(-56, 100, -16, 138), rect(16, 100, 56, 138), rect(-5, -10, 5, 92), rect(-38, -24, 38, -15)];
      for (const points of areas) {
        try {
          const id = npcs.addCrowdArea({ shape: { kind: 'polygon', points }, density: 0.12 * PARK.crowdDensity, kind: 'plaza', y: this.root.position.y + 0.05 });
          if (id >= 0) this.crowdIds.push(id);
        } catch (err) {
          reportError('[themepark] crowd area failed', err);
        }
      }
    }
    if (!this.crowdIds.length) this.crowdIds.push(-1);
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  update(dt: number): void {
    if (this.disposed) return;
    const f = this.host.focus;
    const dx = f.x - this.root.position.x, dz = f.z - this.root.position.z;
    this.dist = Math.sqrt(dx * dx + dz * dz);
    if (this.hidden) return;
    const R = PARK.physRadius;
    if (!this.physOn && this.dist < R) this.buildPhysics();
    else if (this.physOn && this.dist > R + PARK.physHysteresis) this.dropPhysics();
    this.setCrowds(this.dist < 900);
    for (const r of this.rides) {
      try {
        r.update(dt);
      } catch (err) {
        reportError(`[themepark] ${this.key} ride update failed`, err);
      }
    }
  }

  restore(): void {
    for (const r of this.rides) {
      try {
        r.restore();
      } catch (err) {
        reportError('[themepark] restore failed', err);
      }
    }
    for (const s of this.stalls) if (s.dead) s.h?.restore();
  }

  setHidden(on: boolean): void {
    this.hidden = on;
    this.root.visible = !on;
    if (on) {
      this.dropPhysics();
      this.setCrowds(false);
    }
    this.mascots.setHidden(on);
    this.coaster.setHidden(on);
  }

  /** Short live state for `park`. */
  state(): string {
    return `coaster ${this.coaster.state()} · wheel ${this.wheel.state()} · tower ${this.tower.state()} · mascots ${this.mascots.state()}`;
  }

  stats(): Record<string, unknown> {
    return {
      dist: Math.round(this.dist),
      phys: this.physOn,
      coaster: this.coaster.info(),
      wheel: this.wheel.info(),
      tower: this.tower.state(),
      carousel: this.carousel.state(),
      mascots: this.mascots.info(),
      stallsDown: this.stalls.filter((s) => s.dead).length,
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.dropPhysics();
    this.setCrowds(false);
    for (const r of this.rides) {
      try {
        r.dispose();
      } catch (err) {
        reportError('[themepark] ride dispose failed', err);
      }
    }
    for (const s of this.stalls) s.h?.unregister();
    this.stalls.length = 0;
    this.parts.dispose();
    this.staticMesh?.geometry.dispose();
    this.sign?.geometry.dispose();
    this.signMat?.dispose();
    this.signTex?.dispose();
    this.root.removeFromParent();
  }
}
