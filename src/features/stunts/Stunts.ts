/**
 * R05 · Stunt ramps runtime (slot preVehicle, `ctx.features.stunts`).
 *  - Stunt parks: the country routes' `features.parks` (placed + flattened by the road network) get the shared park
 *    mesh + streamed colliders within `parkR`; loop / corkscrew assists run in fixedUpdate on the car's chassis.
 *  - Aimed launch ramps: targets (live W05 landmarks + S01 wonders within `scanR`) are solved in a ctx.tasks slice
 *    (gen.ts, one heading per step), built within `aimR` (shared ramp mesh + per-ramp run-up), the run-up refills the
 *    turbo (Highways.refillAt), the flight is guided onto the target (aim assist), the landing is judged (bullseye).
 *  - Rigged ramps: the charges fire behind the car (0.15 s apart), slow-mo dip, the ramp sinks into its crater.
 * Everything ABSOLUTE in data; meshes are top-level scene children (core shifts them), colliders are streamed.
 */
import * as THREE from 'three';
import { CONFIG } from '../../config';
import { RAPIER, G, groups } from '../../core/Physics';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import { defineFeatureConfig, type FeatureSystem } from '../../game/features';
import type { Highways } from '../../highway/Highways';
import type { StuntPark } from '../../highway/net/features';
import { sitesInRect, structureType } from '../structures/lattice';
import { AIM, LAYOUT, corkAt, rampP, solveAimed, solveAimedGen, type AimTarget, type AimedRamp } from './gen';
import { CHARGES, buildAimRampGeo, buildParkGeo, buildRunGeo, type AimRampGeo, type ParkGeo, type TriSpec } from './geo';
import { len2 } from '../../core/math';

export const STUNTS = defineFeatureConfig('stunts', {
  /** stunt parks are built within this radius (m); low quality: parkRLow */
  parkR: 1500,
  parkRLow: 1000,
  /** aimed ramps built within (m) */
  aimR: 2600,
  /** targets solved within (m) */
  scanR: 6500,
  /** loop press = m·v²/R · this (+ gravity compensation upside down) */
  loopAssist: 0.35,
  /** max guidance acceleration toward the target after an aimed launch (m/s²) */
  homing: 8,
  slowMo: 0.4,
  slowMoS: 0.8,
  chargeGap: 0.15,
});

declare module '../../core/events' {
  interface GameEvents {
    /** R05: stunt-park / aimed-ramp moments (UI pop-ups: "LOOP!", "BULLSEYE: TITAN CANOPY"). */
    stuntPark: { kind: 'loop' | 'halfpipe' | 'corkscrew' | 'aimed'; target?: string; landed: boolean };
  }
}

export interface StuntsApi {
  /** Nearest ramps (kickers, parks, aimed) to an ABSOLUTE point. */
  list(ax: number, az: number, max: number): RampInfo[];
  readonly lastAimed: AimResult | null;
}

export interface RampInfo {
  id: string;
  kind: 'kicker' | 'mega' | 'park' | 'aimed';
  ax: number;
  az: number;
  d: number;
  target?: string;
  rigged?: boolean;
  /** travel direction (unit) at the ramp */
  dx: number;
  dz: number;
}

export interface AimResult {
  id: string;
  target: string;
  dist: number;
  bullseye: boolean;
  airS: number;
}

declare module '../../game/features' {
  interface FeatureMap {
    stunts: StuntsApi;
  }
}

interface ParkRt {
  pk: StuntPark;
  mesh: THREE.Mesh;
  col: number;
  sign: THREE.Mesh | null;
}

interface AimRt {
  r: AimedRamp;
  ramp: THREE.Mesh;
  run: THREE.Mesh;
  runGeo: THREE.BufferGeometry;
  sign: THREE.Mesh | null;
  colRamp: number;
  colRun: number;
  /** collapse animation time (s), < 0 = standing */
  collapseT: number;
  announced: boolean;
}

interface Charge {
  t: number;
  x: number;
  y: number;
  z: number;
  last: boolean;
}

const g0 = () => Math.abs(CONFIG.physics.gravity);
const smooth = (a: number, b: number, x: number) => {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};
const km = (m: number) => (m < 950 ? `${Math.round(m / 10) * 10} m` : `${(m / 1000).toFixed(1)} km`);

/** A small text atlas for the ramp signs (8 rows of 1024 × 128, one material). */
class SignAtlas {
  readonly texture: THREE.CanvasTexture;
  readonly material: THREE.MeshBasicMaterial;
  private c2d: CanvasRenderingContext2D | null;
  private rows = new Map<string, number>();
  private order: string[] = [];
  constructor() {
    const cv = typeof document !== 'undefined' ? document.createElement('canvas') : null;
    if (cv) {
      cv.width = 1024;
      cv.height = 1024;
    }
    this.c2d = cv ? cv.getContext('2d') : null;
    this.texture = new THREE.CanvasTexture((cv ?? { width: 1, height: 1 }) as HTMLCanvasElement);
    this.texture.colorSpace = THREE.SRGBColorSpace;
    this.texture.anisotropy = 4;
    this.material = new THREE.MeshBasicMaterial({ map: this.texture, side: THREE.DoubleSide, toneMapped: false, fog: true });
  }
  /** Row index of a text (drawn on first use; LRU of 8). */
  row(text: string, accent: string): number {
    let r = this.rows.get(text);
    if (r !== undefined) return r;
    if (this.order.length >= 8) {
      const old = this.order.shift()!;
      r = this.rows.get(old)!;
      this.rows.delete(old);
    } else r = this.order.length;
    this.rows.set(text, r);
    this.order.push(text);
    const c = this.c2d;
    if (c) {
      const y = r * 128;
      c.fillStyle = '#1d2433';
      c.fillRect(0, y, 1024, 128);
      c.fillStyle = accent;
      c.fillRect(0, y, 1024, 10);
      c.fillRect(0, y + 118, 1024, 10);
      c.fillStyle = '#fff4e0';
      c.font = 'bold 74px system-ui, sans-serif';
      c.textBaseline = 'middle';
      c.textAlign = 'center';
      c.fillText(text, 512, y + 66, 990);
      this.texture.needsUpdate = true;
    }
    return r;
  }
  /** A board mesh (w × h m) showing that row, facing −X of its parent frame (toward cars coming along +X). */
  board(text: string, accent: string, w: number, h: number): THREE.Mesh {
    const r = this.row(text, accent);
    const geo = new THREE.PlaneGeometry(w, h);
    const uv = geo.getAttribute('uv') as THREE.BufferAttribute;
    const v0 = 1 - (r + 1) / 8, v1 = 1 - r / 8;
    for (let i = 0; i < uv.count; i++) uv.setY(i, uv.getY(i) > 0.5 ? v1 - 0.004 : v0 + 0.004);
    geo.rotateY(-Math.PI / 2);
    const m = new THREE.Mesh(geo, this.material);
    m.userData.owner = 'stunts';
    return m;
  }
  dispose(): void {
    this.texture.dispose();
    this.material.dispose();
  }
}

export class StuntsSystem implements FeatureSystem, StuntsApi {
  readonly name = 'stunts';
  readonly stats = { parks: 0, aimedBuilt: 0, aimedKnown: 0, targets: 0, solving: 0, loops: 0, bullseyes: 0, misses: 0, detonations: 0 };
  lastAimed: AimResult | null = null;

  private mat: THREE.MeshStandardMaterial | null = null;
  private parkGeo: ParkGeo | null = null;
  private rampGeo: AimRampGeo | null = null;
  private signs: SignAtlas | null = null;
  private readonly parks = new Map<string, ParkRt>();
  private readonly aims = new Map<string, AimRt>();
  /** solved targets (key → ramps), deterministic per target */
  private readonly solved = new Map<string, AimedRamp[]>();
  readonly known: AimedRamp[] = [];
  readonly collapsed = new Set<string>();
  private scanT = 0;
  private aimScanT = 0;
  private queue: AimTarget[] = [];
  private job: Generator<void, AimedRamp[], void> | null = null;
  private jobT: AimTarget | null = null;
  private taskOn = false;

  // fixed-step state
  private loopTop: ParkRt | null = null;
  private halfAir: ParkRt | null = null;
  private corkOn: ParkRt | null = null;
  private rollT = -1;
  private rollDir = 0;
  private rolled = 0;
  private onRamp: AimRt | null = null;
  private flight: { rt: AimRt | null; r: AimedRamp; t: number; lastV: number } | null = null;
  private charges: Charge[] = [];
  private chargeClock = 0;
  private hidden = false;

  // temps
  private readonly tv = { x: 0, y: 0, z: 0 };
  private readonly tl = { x: 0, y: 0, z: 0 };
  private readonly ta = { x: 0, y: 0, z: 0 };
  private readonly tr = { x: 0, y: 0, z: 0, w: 1 };
  private readonly fa = { x: 0, z: 0 };
  private readonly tq = new THREE.Quaternion();
  private readonly up = new THREE.Vector3();
  private readonly fwd = new THREE.Vector3();
  private readonly left = new THREE.Vector3();
  private readonly imp = new THREE.Vector3();
  private readonly w = new THREE.Vector3();
  private readonly p3 = new THREE.Vector3();
  private readonly q3 = new THREE.Quaternion();
  private readonly e3 = new THREE.Euler(0, 0, 0, 'YXZ');
  private readonly SS: import('../structures/types').StructureSite[] = [];

  constructor(private ctx: GameContext) {}

  init(): void {
    this.mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.62, metalness: 0.08, side: THREE.DoubleSide });
    this.signs = new SignAtlas();
    warmMaterials(this.ctx, [{ material: this.mat, shadow: true }, { material: this.signs.material }]);
    const hw = this.hw();
    if (hw) hw.refillAt = (ax, az) => this.onRunUp(ax, az);
  }

  dispose(): void {
    this.ctx.tasks.cancel('stunts');
    const hw = this.hw();
    if (hw && hw.refillAt) hw.refillAt = null;
    for (const p of [...this.parks.values()]) this.unbuildPark(p);
    for (const a of [...this.aims.values()]) this.unbuildAim(a);
    this.parkGeo?.geometry.dispose();
    this.rampGeo?.geometry.dispose();
    this.mat?.dispose();
    this.signs?.dispose();
  }

  private hw(): Highways | null {
    return (this.ctx.highways as unknown as Highways | undefined) ?? null;
  }

  private focusAbs(): { x: number; z: number } {
    const f = this.ctx.control?.active?.focus ?? this.ctx.engine.camera.position;
    const o = this.ctx.origin.offset;
    this.fa.x = f.x + o.x;
    this.fa.z = f.z + o.z;
    return this.fa;
  }

  // ───────────────────────────── streaming ─────────────────────────────
  update(dt: number): void {
    const susp = !!(this.ctx.terrain as unknown as { suspended?: boolean } | undefined)?.suspended;
    if (susp !== this.hidden) {
      this.hidden = susp;
      for (const p of this.parks.values()) p.mesh.visible = !susp;
      for (const a of this.aims.values()) a.ramp.visible = a.run.visible = !susp && !this.collapsed.has(a.r.id);
    }
    this.scanT -= dt;
    if (this.scanT <= 0) {
      this.scanT = 0.5;
      this.scanParks();
      this.scanAims();
    }
    this.aimScanT -= dt;
    if (this.aimScanT <= 0) {
      this.aimScanT = 2;
      this.scanTargets();
    }
    this.stepCharges();
    for (const a of this.aims.values()) if (a.collapseT >= 0) this.stepCollapse(a, dt);
  }

  private scanParks(): void {
    const hw = this.hw();
    if (!hw || this.hidden) return;
    const f = this.focusAbs();
    const R = this.ctx.quality.level === 'low' ? STUNTS.parkRLow : STUNTS.parkR;
    const seen = new Set<string>();
    for (const r of hw.trafficRoutes()) {
      const P = r.features.parks;
      if (!P) continue;
      for (const pk of P) {
        const cx = pk.ox - pk.uz * 60, cz = pk.oz + pk.ux * 60;
        const d = len2(cx - f.x, cz - f.z);
        if (d > R * 1.25) continue;
        seen.add(pk.id);
        if (!this.parks.has(pk.id) && d < R) this.buildPark(pk);
      }
    }
    for (const p of [...this.parks.values()]) if (!seen.has(p.pk.id)) this.unbuildPark(p);
    this.stats.parks = this.parks.size;
  }

  private frameAabb(ox: number, oz: number, ux: number, uz: number, u0: number, u1: number, v0: number, v1: number, y0: number, y1: number) {
    let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
    for (const u of [u0, u1]) {
      for (const v of [v0, v1]) {
        const x = ox + u * ux - v * uz, z = oz + u * uz + v * ux;
        minX = Math.min(minX, x);
        maxX = Math.max(maxX, x);
        minZ = Math.min(minZ, z);
        maxZ = Math.max(maxZ, z);
      }
    }
    return { minX, minY: y0, minZ, maxX, maxY: y1, maxZ };
  }

  private buildPark(pk: StuntPark): void {
    if (!this.mat) return;
    this.parkGeo ??= buildParkGeo();
    const geo = this.parkGeo;
    const mesh = new THREE.Mesh(geo.geometry, this.mat);
    const o = this.ctx.origin.offset;
    mesh.position.set(pk.ox - o.x, pk.y, pk.oz - o.z);
    mesh.rotation.y = Math.atan2(-pk.uz, pk.ux);
    mesh.castShadow = !!this.ctx.quality.current.shadows;
    mesh.receiveShadow = true;
    mesh.userData.owner = 'stunts';
    mesh.visible = !this.hidden;
    this.ctx.engine.scene.add(mesh);
    let sign: THREE.Mesh | null = null;
    if (this.signs) {
      sign = this.signs.board('STUNT PARK  ·  LOOP  ·  HALF-PIPE', '#ff7a6b', 14, 1.75);
      sign.position.set(0, 7.4, 4.6);
      sign.rotation.y = -Math.PI / 2; // faces the road (−v)
      mesh.add(sign);
      const post = new THREE.Mesh(this.signPost(), this.mat);
      post.position.copy(sign.position);
      mesh.add(post);
    }
    const S = LAYOUT.slab;
    const aabb = this.frameAabb(pk.ox, pk.oz, pk.ux, pk.uz, S.u0, S.u1, S.v0, S.v1, pk.y - 2, pk.y + 36);
    const col = this.ctx.colliders.addStatic('stunts', aabb, () => this.frameColliders(pk.ox, pk.y, pk.oz, pk.ux, pk.uz, geo.tris, [geo.slab], 'concrete'));
    this.parks.set(pk.id, { pk, mesh, col, sign });
  }

  private unbuildPark(p: ParkRt): void {
    this.ctx.colliders.remove(p.col);
    p.mesh.removeFromParent();
    p.sign?.geometry.dispose();
    this.parks.delete(p.pk.id);
    if (this.loopTop === p) this.loopTop = null;
    if (this.corkOn === p) this.corkOn = null;
    if (this.halfAir === p) this.halfAir = null;
  }

  /** Colliders of a frame (origin ABSOLUTE + u axis): trimeshes + cuboids {c, h} in frame coordinates. */
  private frameColliders(ox: number, oy: number, oz: number, ux: number, uz: number, tris: TriSpec[], boxes: { c: [number, number, number]; h: [number, number, number]; pitch?: number }[], material: 'concrete' | 'asphalt'): RAPIER.Collider[] {
    const { physics } = this.ctx;
    const o = this.ctx.origin.offset;
    const th = Math.atan2(-uz, ux);
    const tx = ox - o.x, tz = oz - o.z;
    const out: RAPIER.Collider[] = [];
    const grp = groups(G.WORLD);
    this.e3.set(0, th, 0, 'YXZ');
    this.q3.setFromEuler(this.e3);
    const q = { x: this.q3.x, y: this.q3.y, z: this.q3.z, w: this.q3.w };
    for (const t of tris) {
      if (t.i.length < 3) continue;
      const d = RAPIER.ColliderDesc.trimesh(t.v, t.i).setTranslation(tx, oy, tz).setRotation(q).setCollisionGroups(grp).setFriction(1.0);
      const c = physics.world.createCollider(d);
      physics.tag(c, { kind: 'road', material });
      out.push(c);
    }
    for (const b of boxes) {
      this.e3.set(0, th, b.pitch ?? 0, 'YXZ');
      this.q3.setFromEuler(this.e3);
      const cx = tx + b.c[0] * ux - b.c[2] * uz, cz = tz + b.c[0] * uz + b.c[2] * ux;
      const d = RAPIER.ColliderDesc.cuboid(b.h[0], b.h[1], b.h[2])
        .setTranslation(cx, oy + b.c[1], cz)
        .setRotation({ x: this.q3.x, y: this.q3.y, z: this.q3.z, w: this.q3.w })
        .setCollisionGroups(grp)
        .setFriction(1.0);
      const c = physics.world.createCollider(d);
      physics.tag(c, { kind: 'road', material });
      out.push(c);
    }
    return out;
  }

  // ───────────────────────────── aimed ramps: targets, solving, building ─────────────────────────────
  private targetsNear(ax: number, az: number, R: number): AimTarget[] {
    const out: AimTarget[] = [];
    const lm = (this.ctx.features as unknown as { landmarks?: { live?: { meta: { key: string; name: string; type: { label: string } }; view: { ax: number; ay: number; az: number; state: string } }[] } }).landmarks;
    for (const L of lm?.live ?? []) {
      if (L.view.state !== 'standing') continue;
      if (len2(L.view.ax - ax, L.view.az - az) > R) continue;
      out.push({ key: L.meta.key, name: L.meta.name, label: L.meta.type.label, ax: L.view.ax, ay: L.view.ay, az: L.view.az, want: 1 });
    }
    try {
      this.SS.length = 0;
      sitesInRect(ax - R, az - R, ax + R, az + R, CONFIG.game.seed, this.SS, undefined, true);
      for (const s of this.SS) {
        const fam = structureType(s.type)?.family;
        if (fam !== 'wonder' && fam !== 'landmark') continue;
        if (len2(s.ax - ax, s.az - az) > R) continue;
        out.push({ key: s.key, name: s.name, label: 'Wonder', ax: s.ax, ay: s.ay, az: s.az, want: 2 });
      }
    } catch {
      /* the structures lattice is optional */
    }
    out.sort((a, b) => len2(a.ax - ax, a.az - az) - len2(b.ax - ax, b.az - az));
    return out;
  }

  private scanTargets(): void {
    if (this.hidden) return;
    const f = this.focusAbs();
    const T = this.targetsNear(f.x, f.z, STUNTS.scanR);
    this.stats.targets = T.length;
    for (const t of T) if (!this.solved.has(t.key) && this.jobT?.key !== t.key && !this.queue.some((q) => q.key === t.key)) this.queue.push(t);
    if (this.queue.length && !this.taskOn) {
      this.taskOn = true;
      this.ctx.tasks.enqueue('stunts', () => this.solveSlice(), -1);
    }
  }

  /** ctx.tasks slice: steps the current target's solver ≤ ~1.5 ms; false = call again. */
  private solveSlice(): boolean {
    const t0 = performance.now();
    while (performance.now() - t0 < 1.5) {
      if (!this.job) {
        const t = this.queue.shift();
        if (!t) {
          this.taskOn = false;
          this.stats.solving = 0;
          return true;
        }
        if (this.solved.has(t.key)) continue;
        this.jobT = t;
        this.job = solveAimedGen(t);
      }
      this.stats.solving = 1;
      const r = this.job.next();
      if (r.done) {
        this.addSolved(this.jobT!, r.value);
        this.job = null;
        this.jobT = null;
      }
    }
    return false;
  }

  private addSolved(t: AimTarget, list: AimedRamp[]): void {
    this.solved.set(t.key, list);
    for (const r of list) if (!this.known.some((k) => k.id === r.id)) this.known.push(r);
    this.stats.aimedKnown = this.known.length;
  }

  private scanAims(): void {
    if (this.hidden) return;
    const f = this.focusAbs();
    const R = STUNTS.aimR;
    for (const r of this.known) {
      const d = len2(r.toeX - f.x, r.toeZ - f.z);
      const rt = this.aims.get(r.id);
      if (!rt && d < R) this.buildAim(r);
      else if (rt && d > R * 1.3 && this.flight?.r !== r && rt.collapseT < 0) this.unbuildAim(rt);
    }
    this.stats.aimedBuilt = this.aims.size;
  }

  private buildAim(r: AimedRamp): AimRt | null {
    if (!this.mat) return null;
    this.rampGeo ??= buildAimRampGeo();
    const o = this.ctx.origin.offset;
    const th = Math.atan2(-r.dz, r.dx);
    const ramp = new THREE.Mesh(this.rampGeo.geometry, this.mat);
    ramp.rotation.order = 'YXZ';
    ramp.position.set(r.toeX - o.x, r.toeY, r.toeZ - o.z);
    ramp.rotation.y = th;
    const run = buildRunGeo(r);
    const runMesh = new THREE.Mesh(run.geometry, this.mat);
    runMesh.position.copy(ramp.position);
    runMesh.rotation.y = th;
    const cast = !!this.ctx.quality.current.shadows;
    for (const m of [ramp, runMesh]) {
      m.castShadow = cast;
      m.receiveShadow = true;
      m.userData.owner = 'stunts';
      this.ctx.engine.scene.add(m);
    }
    const collapsed = this.collapsed.has(r.id);
    ramp.visible = !collapsed && !this.hidden;
    runMesh.visible = !this.hidden;
    let sign: THREE.Mesh | null = null;
    if (this.signs) {
      const text = `${r.rigged ? '⚠ ' : ''}→ ${r.target.name.toUpperCase()}  ${km(r.range + 0)}`;
      sign = this.signs.board(text, r.rigged ? '#d8342c' : '#ffd23a', 16, 2);
      sign.position.set(-AIM.run + 40, -r.grade * (-AIM.run + 40) + 6.5, AIM.w / 2 + 3);
      runMesh.add(sign);
      const post = new THREE.Mesh(this.signPost(), this.mat);
      post.position.copy(sign.position);
      runMesh.add(post);
    }
    // charges (rigged): red drums along the ramp and the run-up end
    if (r.rigged) runMesh.add(this.chargeMesh(r));
    const aRamp = this.frameAabb(r.toeX, r.toeZ, r.dx, r.dz, 0, AIM.len, -AIM.w, AIM.w, r.toeY - 18, r.toeY + AIM.h + 2);
    const rampTris = this.rampGeo.tris;
    const colRamp = collapsed ? -1 : this.ctx.colliders.addStatic('stunts', aRamp, () => this.frameColliders(r.toeX, r.toeY, r.toeZ, r.dx, r.dz, [rampTris], [], 'concrete'));
    const aRun = this.frameAabb(r.toeX, r.toeZ, r.dx, r.dz, -AIM.run - 60, 0, -AIM.w, AIM.w, r.toeY - 60, r.toeY + AIM.run * AIM.grade + 4);
    const L = AIM.run, gr = r.grade, pitch = Math.atan(-gr);
    const cL = Math.sqrt(1 + gr * gr) * (L / 2);
    const deck = { c: [-L / 2, gr * (L / 2) - 0.4, 0] as [number, number, number], h: [cL, 0.4, AIM.w / 2] as [number, number, number], pitch };
    const kerbs = [-1, 1].map((s) => ({ c: [-L / 2, gr * (L / 2) + 0.35, s * (AIM.w / 2 + 0.3)] as [number, number, number], h: [cL, 0.35, 0.3] as [number, number, number], pitch }));
    const colRun = this.ctx.colliders.addStatic('stunts', aRun, () => this.frameColliders(r.toeX, r.toeY, r.toeZ, r.dx, r.dz, [run.tris], [deck, ...kerbs], 'concrete'));
    const rt: AimRt = { r, ramp, run: runMesh, runGeo: run.geometry, sign, colRamp, colRun, collapseT: -1, announced: false };
    this.aims.set(r.id, rt);
    return rt;
  }

  private postGeo: THREE.BufferGeometry | null = null;
  private signPost(): THREE.BufferGeometry {
    if (!this.postGeo) {
      const g = new THREE.BoxGeometry(0.5, 8, 0.5);
      g.translate(0, -4.6, 0);
      const n = g.getAttribute('position').count;
      const col = new Float32Array(n * 3);
      const c = new THREE.Color(0x8f97a3);
      for (let i = 0; i < n; i++) col.set([c.r, c.g, c.b], i * 3);
      g.setAttribute('color', new THREE.BufferAttribute(col, 3));
      this.postGeo = g;
    }
    return this.postGeo;
  }

  private chargeMesh(r: AimedRamp): THREE.Mesh {
    const p = rampP(AIM.len, AIM.h, AIM.lipDeg);
    const parts: THREE.BufferGeometry[] = [];
    const red = new THREE.Color(0xd8342c);
    for (const [x, z] of CHARGES) {
      const y = x > 0 ? AIM.h * Math.pow(x / AIM.len, p) : -r.grade * x;
      const b = new THREE.BoxGeometry(1.1, 1.3, 1.1).toNonIndexed();
      b.translate(x, y + 0.65, z);
      parts.push(b);
    }
    let n = 0;
    for (const b of parts) n += b.getAttribute('position').count;
    const pos = new Float32Array(n * 3), nrm = new Float32Array(n * 3), col = new Float32Array(n * 3);
    let o = 0;
    for (const b of parts) {
      pos.set(b.getAttribute('position').array as Float32Array, o * 3);
      nrm.set(b.getAttribute('normal').array as Float32Array, o * 3);
      const c = b.getAttribute('position').count;
      for (let i = 0; i < c; i++) col.set([red.r, red.g, red.b], (o + i) * 3);
      o += c;
      b.dispose();
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
    g.setAttribute('color', new THREE.BufferAttribute(col, 3));
    const m = new THREE.Mesh(g, this.mat!);
    m.name = 'charges';
    m.userData.owner = 'stunts';
    return m;
  }

  private unbuildAim(a: AimRt): void {
    if (a.colRamp > 0) this.ctx.colliders.remove(a.colRamp);
    this.ctx.colliders.remove(a.colRun);
    a.ramp.removeFromParent();
    a.run.traverse((o) => {
      if (o !== a.run && o instanceof THREE.Mesh && o.geometry !== this.postGeo) o.geometry.dispose();
    });
    a.run.removeFromParent();
    a.runGeo.dispose();
    this.aims.delete(a.r.id);
    if (this.onRamp === a) this.onRamp = null;
    if (this.flight?.rt === a) this.flight.rt = null;
  }

  /** Highways.refillAt: on an aimed ramp's run-up (ABSOLUTE). */
  private onRunUp(ax: number, az: number): boolean {
    for (const a of this.aims.values()) {
      const r = a.r;
      const ex = ax - r.toeX, ez = az - r.toeZ;
      const al = ex * r.dx + ez * r.dz;
      if (al < -AIM.run - 30 || al > AIM.len) continue;
      if (Math.abs(-ex * r.dz + ez * r.dx) < AIM.w / 2 + 1) return true;
    }
    return false;
  }

  // ───────────────────────────── per fixed step: assists, launches, flight ─────────────────────────────
  fixedUpdate(dt: number): void {
    const ctx = this.ctx;
    const body = ctx.vehicle?.chassis;
    if (!body || ctx.game.state !== 'driving' || ctx.game.mode !== 'car' || ctx.vehicle.state.exploded) {
      this.flight = null;
      this.onRamp = null;
      this.rollT = -1;
      return;
    }
    const p = body.translation(this.tv as RAPIER.Vector);
    const o = ctx.origin.offset;
    const ax = p.x + o.x, az = p.z + o.z, ay = p.y;
    const r = body.rotation(this.tr as RAPIER.Rotation);
    this.tq.set(r.x, r.y, r.z, r.w);
    this.up.set(0, 1, 0).applyQuaternion(this.tq);
    this.fwd.set(0, 0, 1).applyQuaternion(this.tq);
    this.left.set(1, 0, 0).applyQuaternion(this.tq);
    const v = body.linvel(this.tl as RAPIER.Vector);
    const vx = v.x, vy = v.y, vz = v.z;
    const speed = Math.sqrt(vx * vx + vy * vy + vz * vz);
    const m = body.mass();
    for (const pr of this.parks.values()) {
      const pk = pr.pk;
      const ex = ax - pk.ox, ez = az - pk.oz;
      if (Math.abs(ex) > 200 || Math.abs(ez) > 200) continue;
      this.parkAssist(pr, ex * pk.ux + ez * pk.uz, -ex * pk.uz + ez * pk.ux, ay - pk.y, vx, vy, vz, speed, m, body, dt);
    }
    if (this.rollT >= 0) this.stepRoll(body, dt);
    this.aimStep(ax, ay, az, vx, vy, vz, speed, m, body, dt);
  }

  private parkAssist(pr: ParkRt, u: number, vv: number, yl: number, vx: number, vy: number, vz: number, speed: number, m: number, body: RAPIER.RigidBody, dt: number): void {
    const pk = pr.pk;
    const g = g0();
    const vAx = -pk.uz, vAz = pk.ux; // v axis (world)
    const L = LAYOUT.loop;
    const imp = this.imp.set(0, 0, 0);
    // ── loop
    if (Math.abs(u - L.u) < L.R + 1.5 && vv > L.v0 - L.W / 2 - 1.5 && vv < L.v1 + L.W / 2 + 1.5 && yl < 2 * L.R + 3) {
      const inLoop = yl > 0.9 || this.up.y < 0.85;
      if (inLoop && speed > 4) {
        const k = smooth(9, 17, speed);
        const press = m * (((speed * speed) / L.R) * STUNTS.loopAssist + g * Math.max(0, -this.up.y) * 1.15 + g * 0.3 * (1 - Math.max(0, this.up.y))) * k;
        imp.addScaledVector(this.up, -press * dt);
        if (speed < 19) imp.addScaledVector(this.fwd, m * 5 * k * dt);
        // lateral: follow the helix drift; yaw lock to the loop plane
        const want = ((L.v1 - L.v0) / (2 * Math.PI * L.R)) * speed;
        const vlat = vx * vAx + vz * vAz;
        imp.x += vAx * m * (want - vlat) * Math.min(1, 6 * dt) * k;
        imp.z += vAz * m * (want - vlat) * Math.min(1, 6 * dt) * k;
        body.applyImpulse(imp, true);
        const err = this.fwd.x * vAx + this.fwd.z * vAz;
        const w = body.angvel(this.ta as RAPIER.Vector);
        this.w.set(w.x, w.y, w.z);
        const wu = this.w.dot(this.up);
        this.w.addScaledVector(this.up, (-err * 8 - wu) * Math.min(1, 10 * dt) * k);
        body.setAngvel(this.w, true);
        if (yl > 2 * L.R - 4 && this.up.y < -0.4) this.loopTop = pr;
      }
    }
    if (this.loopTop === pr && yl < 1.4 && this.up.y > 0.8 && Math.abs(u - L.u) < L.R + 6) {
      this.loopTop = null;
      this.stats.loops++;
      this.ctx.events.emit('stuntPark', { kind: 'loop', landed: true });
      this.ctx.events.emit('toast', { text: '🌀 LOOP!', ms: 1600 });
    }
    // ── half-pipe air
    const Hp = LAYOUT.half;
    if (u > Hp.u0 && u < Hp.u1 && Math.abs(vv - Hp.v) < Hp.flat + Hp.r + 3) {
      if (yl > Hp.r + 1.2 && this.halfAir !== pr) {
        this.halfAir = pr;
        this.ctx.events.emit('stuntPark', { kind: 'halfpipe', landed: false });
        this.ctx.events.emit('toast', { text: '🛹 HALF-PIPE AIR', ms: 1400 });
      } else if (yl < 1) this.halfAir = null;
    }
    // ── corkscrew: press into the twisting ribbon, then roll the car upright in the air
    const Ck = LAYOUT.cork;
    const inCork = u > Ck.u0 - 0.5 && u < Ck.u1 && vv > Ck.v - Ck.W / 2 - 2 && vv < Ck.v + Ck.W / 2 + 4 && yl > 0.15 && yl < Ck.H + Ck.W + 2;
    if (inCork && speed > 6) {
      const cp = corkAt((u - Ck.u0) / (Ck.u1 - Ck.u0), CORK);
      const sb = Math.sin(cp.bank), cb = Math.cos(cp.bank);
      // surface normal (world) = cos b · Y − sin b · v
      const nx = -sb * vAx, ny = cb, nz = -sb * vAz;
      const press = m * (g * 1.1 * (1 - cb) + ((speed * speed) / 40) * 0.25);
      imp.set(-nx * press * dt, -ny * press * dt, -nz * press * dt);
      body.applyImpulse(imp, true);
      this.corkOn = pr;
    } else if (this.corkOn === pr && !inCork) {
      this.corkOn = null;
      if (u >= Ck.u1 - 1 && yl > 0.5) {
        const w = body.angvel(this.ta as RAPIER.Vector);
        const wf = w.x * this.fwd.x + w.y * this.fwd.y + w.z * this.fwd.z;
        const rollErr = Math.atan2(this.left.y, this.up.y);
        this.rollDir = Math.abs(wf) > 0.4 ? Math.sign(wf) : Math.sign(rollErr) || 1;
        this.rollT = 0;
        this.rolled = 0;
      }
    }
  }

  /** Corkscrew barrel-roll assist: own the roll axis until the car is upright again. */
  private stepRoll(body: RAPIER.RigidBody, dt: number): void {
    this.rollT += dt;
    const w = body.angvel(this.ta as RAPIER.Vector);
    this.w.set(w.x, w.y, w.z);
    const wf = this.w.dot(this.fwd);
    this.rolled += Math.abs(wf) * dt;
    const done = (this.rolled > 1.6 && this.up.y > 0.92) || this.rollT > 2.4 || (this.rollT > 0.35 && !this.ctx.vehicle.state.airborne);
    this.w.addScaledVector(this.fwd, (done ? 0 : this.rollDir * 5.2) - wf);
    body.setAngvel(this.w, true);
    if (done) {
      const clean = this.up.y > 0.85;
      this.rollT = -1;
      this.ctx.events.emit('stuntPark', { kind: 'corkscrew', landed: clean });
      this.ctx.events.emit('toast', { text: clean ? '🌪️ CORKSCREW!' : '🌪️ corkscrew… almost', ms: 1600 });
    }
  }

  private aimStep(ax: number, ay: number, az: number, vx: number, vy: number, vz: number, speed: number, m: number, body: RAPIER.RigidBody, dt: number): void {
    // on a run-up / ramp?
    if (!this.flight) {
      let on: AimRt | null = null, along = 0;
      for (const a of this.aims.values()) {
        const r = a.r;
        const ex = ax - r.toeX, ez = az - r.toeZ;
        const al = ex * r.dx + ez * r.dz;
        if (al < -AIM.run - 30 || al > AIM.len + 30) continue;
        if (Math.abs(-ex * r.dz + ez * r.dx) > AIM.w / 2 + 2) continue;
        on = a;
        along = al;
        break;
      }
      if (on && !on.announced && along < AIM.len) {
        on.announced = true;
        const r = on.r;
        this.ctx.events.emit('toast', { text: `🎯 → ${r.target.name} · ${km(r.range + AIM.len - along)} · turbo refills${r.rigged ? ' · ⚠ RIGGED' : ''}`, ms: 3200 });
      }
      if (this.onRamp && this.onRamp !== on) {
        const prev = this.onRamp;
        const r = prev.r;
        const al = (ax - r.toeX) * r.dx + (az - r.toeZ) * r.dz;
        // left the ramp past the lip, in the air, fast → launched
        if (al > AIM.len - 1 && ay > r.toeY + AIM.h * 0.6 && speed > 25 && !this.collapsed.has(r.id)) {
          this.flight = { rt: prev, r, t: 0, lastV: speed };
          if (r.rigged) this.detonate(prev);
        } else if (al < -AIM.run - 25) prev.announced = false;
      }
      this.onRamp = on;
      if (!on) for (const a of this.aims.values()) if (a.announced && len2(ax - a.r.toeX, az - a.r.toeZ) > AIM.run + 200) a.announced = false;
      return;
    }
    // ── in flight: guide the landing onto the target
    const f = this.flight;
    f.t += dt;
    const T = f.r.target;
    const g = g0();
    const air = this.ctx.vehicle.state.airborne;
    const dv = Math.abs(speed - f.lastV);
    f.lastV = speed;
    if ((f.t > 0.6 && (!air || dv > 12)) || f.t > 30) {
      this.judge(f.r, ax, az, f.t);
      this.flight = null;
      return;
    }
    const gliding = !!this.ctx.vehicle.state.airborne3?.gliding;
    const gEff = gliding ? g * 0.2 : g;
    const h = Math.max(0, ay - T.ay);
    const tF = Math.max(0.6, (vy + Math.sqrt(Math.max(0, vy * vy + 2 * gEff * h))) / gEff);
    const ex = T.ax - (ax + vx * tF), ez = T.az - (az + vz * tF);
    let axx = (2 * ex) / (tF * tF), azz = (2 * ez) / (tF * tF);
    const a = len2(axx, azz), aMax = STUNTS.homing;
    if (a > aMax) {
      axx *= aMax / a;
      azz *= aMax / a;
    }
    this.imp.set(axx * m * dt, 0, azz * m * dt);
    body.applyImpulse(this.imp, true);
  }

  private judge(r: AimedRamp, ax: number, az: number, airS: number): void {
    const d = len2(ax - r.target.ax, az - r.target.az);
    const hit = d <= AIM.radius;
    this.lastAimed = { id: r.id, target: r.target.name, dist: Math.round(d), bullseye: hit, airS: Math.round(airS * 10) / 10 };
    if (hit) this.stats.bullseyes++;
    else this.stats.misses++;
    this.ctx.events.emit('stuntPark', { kind: 'aimed', target: r.target.name, landed: hit });
    this.ctx.events.emit('toast', { text: hit ? `🎯 BULLSEYE: ${r.target.name.toUpperCase()}` : `🎯 ${r.target.name}: missed by ${Math.round(d)} m`, ms: 2600 });
    if (hit) this.ctx.game.slowMo?.(0.5, 0.7);
  }

  // ───────────────────────────── rigged ramps ─────────────────────────────
  private detonate(a: AimRt): void {
    const r = a.r;
    this.stats.detonations++;
    const p = rampP(AIM.len, AIM.h, AIM.lipDeg);
    const right = { x: -r.dz, z: r.dx };
    this.chargeClock = 0;
    this.charges.length = 0;
    CHARGES.forEach(([x, z], i) => {
      const y = x > 0 ? AIM.h * Math.pow(x / AIM.len, p) : -r.grade * x;
      this.charges.push({ t: 0.05 + Math.floor(i / 2) * STUNTS.chargeGap, x: r.toeX + r.dx * x + right.x * z, y: r.toeY + y + 0.7, z: r.toeZ + r.dz * x + right.z * z, last: i === CHARGES.length - 1 });
    });
    this.ctx.game.slowMo?.(STUNTS.slowMo, STUNTS.slowMoS);
    const ch = a.run.getObjectByName('charges');
    if (ch) ch.visible = false;
    this.pendingCollapse = a;
  }
  private pendingCollapse: AimRt | null = null;

  private stepCharges(): void {
    if (!this.charges.length) return;
    this.chargeClock += this.ctx.engine.realDt;
    const o = this.ctx.origin.offset;
    const low = this.ctx.quality.level === 'low';
    for (let i = 0; i < this.charges.length; i++) {
      const c = this.charges[i];
      if (c.t > this.chargeClock) continue;
      this.charges.splice(i--, 1);
      this.p3.set(c.x - o.x, c.y, c.z - o.z);
      if (!low) {
        if (this.ctx.fx.explosionEx) this.ctx.fx.explosionEx({ position: this.p3, radius: 9, kind: 'secondary', nearSurface: 'ground', light: i % 3 === 0 });
        else this.ctx.fx.explosion(this.p3, 0.9);
      }
      this.ctx.damage?.apply({ position: this.p3.clone(), radius: 12, impulse: 6000, kind: 'explosion', source: 'stunts.charge', legacyEvent: i % 2 === 0 });
      if (c.last && this.pendingCollapse) {
        const a = this.pendingCollapse;
        this.pendingCollapse = null;
        this.collapse(a);
      }
    }
  }

  private collapse(a: AimRt): void {
    this.collapsed.add(a.r.id);
    if (a.colRamp > 0) this.ctx.colliders.remove(a.colRamp);
    a.colRamp = -1;
    a.collapseT = 0;
    const o = this.ctx.origin.offset;
    this.p3.set(a.r.toeX + a.r.dx * AIM.len * 0.5 - o.x, a.r.toeY + 2, a.r.toeZ + a.r.dz * AIM.len * 0.5 - o.z);
    this.ctx.fx.dust(this.p3, 3, 0xb9a890);
    // the crater it sinks into (D04 digs one for a big ground blast)
    this.ctx.damage?.apply({ position: this.p3.clone(), radius: 26, impulse: 22000, kind: 'explosion', source: 'stunts.collapse', legacyEvent: true });
    this.ctx.events.emit('toast', { text: '💥 RIGGED RAMP!', ms: 1800 });
  }

  private stepCollapse(a: AimRt, dt: number): void {
    a.collapseT += dt;
    const s = Math.min(1, a.collapseT / 2.2);
    a.ramp.position.y = a.r.toeY - 24 * s * s;
    a.ramp.rotation.z = 0.32 * s;
    a.ramp.rotation.x = 0.08 * Math.sin(a.collapseT * 9) * (1 - s);
    if (a.collapseT < 2 && Math.floor(a.collapseT * 6) !== Math.floor((a.collapseT - dt) * 6)) {
      this.p3.copy(a.ramp.position);
      this.p3.y += 4;
      this.ctx.fx.dust(this.p3, 2, 0xb9a890);
    }
    if (s >= 1) {
      a.collapseT = -1;
      a.ramp.visible = false;
    }
  }

  /** `ramps reset`: rigged ramps stand again. */
  resetRamps(): number {
    const n = this.collapsed.size;
    this.collapsed.clear();
    for (const a of [...this.aims.values()]) this.unbuildAim(a);
    this.charges.length = 0;
    this.pendingCollapse = null;
    return n;
  }

  // ───────────────────────────── queries (commands / places / state) ─────────────────────────────
  list(ax: number, az: number, max: number): RampInfo[] {
    const out: RampInfo[] = [];
    const hw = this.hw();
    if (hw) {
      for (const r of hw.trafficRoutes()) {
        for (const k of r.features.kickers) {
          const s = k.s + k.len * k.side;
          const i = Math.max(0, Math.min(r.n, Math.round(s / r.ds)));
          const x = r.x[i] - r.tz[i] * k.l, z = r.z[i] + r.tx[i] * k.l;
          out.push({ id: `kick:${r.key}:${Math.round(k.s)}`, kind: 'kicker', ax: x, az: z, d: len2(x - ax, z - az), dx: r.tx[i] * k.side, dz: r.tz[i] * k.side });
        }
        for (const mg of r.features.megas) {
          const i = Math.max(0, Math.min(r.n, Math.round(mg.sLip / r.ds)));
          const x = r.x[i] - r.tz[i] * mg.laneL, z = r.z[i] + r.tx[i] * mg.laneL;
          out.push({ id: `mega:${r.key}`, kind: 'mega', ax: x, az: z, d: len2(x - ax, z - az), dx: r.tx[i] * mg.side, dz: r.tz[i] * mg.side });
        }
        for (const pk of r.features.parks ?? []) {
          const x = pk.ox - pk.uz * 30 + pk.ux * LAYOUT.loop.u, z = pk.oz + pk.ux * 30 + pk.uz * LAYOUT.loop.u;
          out.push({ id: pk.id, kind: 'park', ax: x, az: z, d: len2(x - ax, z - az), dx: pk.ux, dz: pk.uz });
        }
      }
    }
    for (const r of this.known) out.push({ id: r.id, kind: 'aimed', ax: r.lipX, az: r.lipZ, d: len2(r.lipX - ax, r.lipZ - az), target: r.target.name, rigged: r.rigged, dx: r.dx, dz: r.dz });
    out.sort((a, b) => a.d - b.d);
    return out.slice(0, max);
  }

  /** Park record by id (routes currently registered). */
  park(id: string): StuntPark | null {
    const hw = this.hw();
    if (!hw) return null;
    for (const r of hw.trafficRoutes()) for (const pk of r.features.parks ?? []) if (pk.id === id) return pk;
    return null;
  }

  /** Solve aimed ramps now (commands, behind a fade): the nearest targets until one gives a ramp. */
  solveNow(ax: number, az: number, maxTargets = 4): AimedRamp[] {
    const T = this.targetsNear(ax, az, STUNTS.scanR);
    let n = 0;
    const out: AimedRamp[] = [];
    for (const t of T) {
      if (n >= maxTargets) break;
      let list = this.solved.get(t.key);
      if (!list) {
        n++;
        list = solveAimed(t);
        this.addSolved(t, list);
      }
      out.push(...list);
      if (out.length) break;
    }
    return out;
  }

  /** Make sure an aimed ramp is built (mesh + colliders) now. */
  ensureAim(r: AimedRamp): AimRt | null {
    return this.aims.get(r.id) ?? this.buildAim(r);
  }

  /** Make sure a park is built now. */
  ensurePark(pk: StuntPark): void {
    if (!this.parks.has(pk.id)) this.buildPark(pk);
  }

  state(): Record<string, unknown> {
    return {
      ...this.stats,
      collapsed: [...this.collapsed],
      lastAimed: this.lastAimed,
      flight: this.flight ? { id: this.flight.r.id, t: Math.round(this.flight.t * 10) / 10 } : null,
    };
  }
}

const CORK = { y: 0, bank: 0 };
