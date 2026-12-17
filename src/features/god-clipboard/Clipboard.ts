import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import type { GameContext, HudButtonHandle } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { DestructibleHandle } from '../damage/types';
import { POWER_ACTION } from '../god/GodMenu';
import { playerBody } from '../god-strings/Ends';
import { scalables } from '../god-size/registry';
import { CB } from './config';
import { boxFaceMaterial, boxLineMaterial, ghostMaterial, scanMaterial, warmClipboard } from './Look';
import { Pastes, type Paste, type PasteInfo } from './Paste';
import { ScanJob, type ClipData } from './Scan';
import { ClipSound } from './Sound';
import { Thumbs } from './Thumbs';

export const KEY_ACTION = 'clipboard.key';
const AIM = groups(G.ALL, G.WORLD | G.PROP | G.PARKED | G.NPC | G.DEBRIS | G.PLANE);
const BOXQ = groups(G.ALL, G.WORLD | G.PROP | G.PARKED | G.NPC | G.DEBRIS | G.PLANE);
const DEG = Math.PI / 180;

export interface ClipInfo {
  id: number;
  name: string;
  tris: number;
  w: number;
  h: number;
  d: number;
  cells: number;
  mass: number;
  ax: number;
  ay: number;
  az: number;
  active: boolean;
}

export interface CopyOpts {
  cut?: boolean;
  name?: string;
  quiet?: boolean;
}

export interface PasteOpts {
  yaw?: number;
  scale?: number;
  flip?: boolean;
  /** Metres above the ground (NaN / undefined = on the point). */
  alt?: number;
}

export interface ClipboardApi {
  clips(): ClipInfo[];
  /** Copy a LOCAL box (min / max) or the auto box at a LOCAL point. Report text. */
  copy(box: THREE.Box3 | THREE.Vector3, opts?: CopyOpts): string;
  paste(clipId: number | 'last', at: THREE.Vector3, opts?: PasteOpts): string;
  stamp: boolean;
  clear(): string;
  pastes(): PasteInfo[];
}

interface Holo {
  mesh: THREE.Mesh;
  t: number;
  y0: number;
}

const _o = new THREE.Vector3();
const _d = new THREE.Vector3();
const _p = new THREE.Vector3();
const _p2 = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _box = new THREE.Box3();
const _ndc = new THREE.Vector2();
const _ray = new THREE.Raycaster();
const _up = new THREE.Vector3(0, 1, 0);
const _xAxis = new THREE.Vector3(1, 0, 0);
const _dh: DestructibleHandle[] = [];
const _at = new THREE.Vector3();
const _rt = { x: 0, y: 0, z: 0 };
const _rr = { x: 0, y: 0, z: 0, w: 1 };

export class Clipboard implements FeatureSystem, ClipboardApi {
  readonly name = 'clipboard';
  readonly clipList: ClipData[] = [];
  active = -1;
  private nextClip = 1;
  readonly pastesSys: Pastes;
  readonly sound: ClipSound;
  private readonly thumbs: Thumbs;
  readonly phone: boolean;
  private readonly low: boolean;
  // scan
  private job: ScanJob | null = null;
  private jobCut = false;
  private jobQuiet = false;
  private jobT = 0;
  private jobSound = false;
  // copy aim (Insert held / pad)
  private keyDown = false;
  private keyUsed = false;
  private boxMul = 1;
  cutArmed = false;
  private readonly aimBox = new THREE.Box3();
  private aimName = '';
  // ghost
  ghostOn = false;
  rot = 0;
  scaleIdx = 4;
  flip = false;
  stamp = false;
  private placeHeld = false;
  private stampT = 0;
  private readonly lastStamp = new THREE.Vector3(Infinity, 0, 0);
  private ghostSky = false;
  private readonly ghostAt = new THREE.Vector3();
  private touchPick: { x: number; y: number } | null = null;
  // pad
  private padDown = false;
  private padT = 0;
  private padCut = false;
  private padGhost = false;
  private padPrev = 0;
  private padPlace = false;
  // touch
  armedTouch = false;
  armedCopy = false;
  private btn: HudButtonHandle | null = null;
  private downAt: { x: number; y: number; t: number; id: number } | null = null;
  // visuals
  private readonly ghost: THREE.Mesh;
  private readonly ghostMat: THREE.ShaderMaterial;
  private readonly holoMat: THREE.ShaderMaterial;
  private readonly holos: Holo[] = [];
  private readonly boxLines: THREE.LineSegments;
  private readonly boxFaces: THREE.Mesh;
  private readonly lineMat: THREE.LineBasicMaterial;
  private readonly faceMat: THREE.MeshBasicMaterial;
  private readonly scan: THREE.Mesh;
  private readonly scanMat: THREE.ShaderMaterial;
  // cut bookkeeping (restored on a full world restore)
  private readonly hiddenLots: number[] = [];
  private readonly offCols: number[] = [];
  // recipes waiting for their area to stream (bookmarks)
  private readonly recipes: { ax: number; ay: number; az: number; w: number; h: number; d: number; name: string }[] = [];
  private recipeT = 0;
  // ui
  private chip: HTMLDivElement | null = null;
  private chipT = 0;
  private chipSig = '';
  private tray: HTMLDivElement | null = null;
  private trayT = 0;
  private traySig = '';
  private readonly offs: (() => void)[] = [];

  private readonly onWheel = (e: WheelEvent) => this.wheel(e);
  private readonly onKeyCap = (e: KeyboardEvent) => this.keyCap(e);
  private readonly onPointerDown = (e: PointerEvent) => this.pointerDown(e);
  private readonly onPointerUp = (e: PointerEvent) => this.pointerUp(e);

  constructor(readonly ctx: GameContext) {
    this.phone = typeof window !== 'undefined' && !!window.matchMedia?.('(pointer: coarse)').matches;
    this.low = ctx.quality.level === 'low';
    this.sound = new ClipSound(ctx);
    this.pastesSys = new Pastes(ctx, this.sound);
    this.pastesSys.phone = this.phone;
    this.thumbs = new Thumbs(ctx);
    this.ghostMat = ghostMaterial();
    this.holoMat = ghostMaterial();
    this.holoMat.uniforms.uTint.value.set(0x9ffcff);
    this.ghost = new THREE.Mesh(new THREE.BufferGeometry(), this.ghostMat);
    this.ghost.visible = false;
    this.ghost.frustumCulled = false;
    this.ghost.renderOrder = 7;
    this.ghost.name = 'clipboard.ghost';
    this.ghost.userData.noOriginShift = true;
    this.ghost.userData.owner = 'clipboard';
    this.lineMat = boxLineMaterial();
    this.faceMat = boxFaceMaterial();
    const unit = new THREE.BoxGeometry(1, 1, 1);
    this.boxLines = new THREE.LineSegments(new THREE.EdgesGeometry(unit), this.lineMat);
    this.boxFaces = new THREE.Mesh(unit, this.faceMat);
    for (const o of [this.boxLines, this.boxFaces]) {
      o.visible = false;
      o.frustumCulled = false;
      o.renderOrder = 8;
      o.userData.noOriginShift = true;
      o.userData.owner = 'clipboard';
    }
    this.boxLines.name = 'clipboard.box';
    this.boxFaces.name = 'clipboard.boxfaces';
    this.scanMat = scanMaterial();
    this.scan = new THREE.Mesh(new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2), this.scanMat);
    this.scan.visible = false;
    this.scan.frustumCulled = false;
    this.scan.renderOrder = 9;
    this.scan.name = 'clipboard.scanner';
    this.scan.userData.noOriginShift = true;
    this.scan.userData.owner = 'clipboard';
    ctx.input.registerAction(KEY_ACTION, {
      label: 'World clipboard: Insert = copy at the crosshair (hold: wheel = box size, R = cut) · Shift+Insert = paste ghost (wheel = rotate, Shift+wheel = scale, click = place, Insert = flip) · Ctrl+Insert = stamp mode',
      keys: ['Insert'],
      modes: 'all',
      kind: 'hold',
    });
    this.btn = ctx.ui.addButton({
      id: 'clipboard.fire',
      slot: 'fire',
      label: 'CLIP',
      icon: '📋',
      modes: 'all',
      priority: 22,
      touchOnly: true,
      visible: () => this.armedTouch || this.ghostOn,
      onPress: () => this.toast(this.ghostOn ? this.placeAim() : this.copyAim(this.armedCopy && this.cutArmed)),
      onLongPress: () => this.toast(this.ghostOn ? this.rotate(3) : this.openGhost()),
    });
  }

  init(): void {
    const ctx = this.ctx;
    ctx.engine.scene.add(this.ghost, this.boxLines, this.boxFaces, this.scan);
    warmClipboard(ctx, [this.ghostMat, this.lineMat, this.faceMat, this.scanMat, this.thumbs.mat]);
    this.pastesSys.init();
    const ev = ctx.events;
    this.offs.push(
      ev.on('originShift', (e) => this.shift(e.delta.x, e.delta.z)),
      ev.on('physicsBudget.cleanup', () => this.pastesSys.clear()),
      ev.on('damage.restored', (e) => {
        if (!e.near) this.restoreCuts();
      }),
    );
    window.addEventListener('wheel', this.onWheel, { capture: true, passive: false });
    window.addEventListener('keydown', this.onKeyCap, { capture: true });
    window.addEventListener('pointerdown', this.onPointerDown, { capture: true });
    window.addEventListener('pointerup', this.onPointerUp, { capture: true });
  }

  // ─────────────────────────────── API ───────────────────────────────
  clips(): ClipInfo[] {
    return this.clipList.map((c, i) => ({
      id: c.id,
      name: c.name,
      tris: c.tris,
      w: Math.round(c.w),
      h: Math.round(c.h),
      d: Math.round(c.d),
      cells: c.cells,
      mass: Math.round(c.mass / 1000),
      ax: Math.round(c.ax),
      ay: Math.round(c.ay),
      az: Math.round(c.az),
      active: i === this.active,
    }));
  }

  pastes(): PasteInfo[] {
    return this.pastesSys.info();
  }

  current(): ClipData | null {
    return this.clipList[this.active] ?? this.clipList[this.clipList.length - 1] ?? null;
  }

  select(id: number): string {
    const i = this.clipList.findIndex((c) => c.id === id);
    if (i < 0) return `error: no clip #${id}`;
    this.active = i;
    this.trayT = 3;
    if (this.ghostOn) this.ghost.geometry = this.clipList[i].geo;
    return `📋 clip #${id}: ${this.clipList[i].name}`;
  }

  toast(r: string | undefined): void {
    if (!r) return;
    this.ctx.events.emit('toast', { text: r.startsWith('error: ') ? r.slice(7) : r, ms: 2200 });
  }

  used(): void {
    this.ctx.features.god?.usePower?.('clipboard');
  }

  /** Where you are (LOCAL). */
  me(out: THREE.Vector3): THREE.Vector3 {
    const b = playerBody(this.ctx);
    if (b) {
      const t = b.translation(_rt);
      return out.set(t.x, t.y, t.z);
    }
    return this.ctx.engine.camera.getWorldPosition(out);
  }

  /** The aim ray (screen centre, or a touch point in NDC) → out (LOCAL); the collider hit (null = ground march / sky). */
  aim(out: THREE.Vector3, ndc?: { x: number; y: number } | null): { col: RAPIER_T.Collider | null; sky: boolean } {
    const ctx = this.ctx;
    const cam = ctx.engine.camera;
    if (ndc) {
      _ray.setFromCamera(_ndc.set(ndc.x, ndc.y), cam);
      _o.copy(_ray.ray.origin);
      _d.copy(_ray.ray.direction);
    } else {
      cam.getWorldPosition(_o);
      cam.getWorldDirection(_d);
    }
    let col: RAPIER_T.Collider | null = null;
    let dist = -1;
    try {
      const me = playerBody(ctx);
      const h = ctx.physics.raycast(_o, _d, CB.aimRange, AIM, me ?? undefined);
      if (h) {
        dist = h.toi;
        col = h.collider;
      }
    } catch {
      /* no physics yet */
    }
    if (dist < 0) {
      for (let s = 20; s <= CB.aimRange; s += 20) {
        const x = _o.x + _d.x * s, y = _o.y + _d.y * s, z = _o.z + _d.z * s;
        if (y <= this.groundAt(x, z)) {
          dist = s;
          break;
        }
      }
    }
    if (dist < 0) {
      out.copy(_o).addScaledVector(_d, CB.skyLook);
      return { col: null, sky: true };
    }
    out.copy(_o).addScaledVector(_d, dist);
    return { col, sky: false };
  }

  groundAt(x: number, z: number): number {
    try {
      const g = this.ctx.world.groundHeightAt(x, z);
      return Number.isFinite(g) ? g : 0;
    } catch {
      return 0;
    }
  }

  // ─────────────────────────────── the auto box ───────────────────────────────
  /** The box of what is under the aim (LOCAL) → out; returns a name. */
  autoBox(atIn: THREE.Vector3, col: RAPIER_T.Collider | null, sky: boolean, out: THREE.Box3): string {
    const ctx = this.ctx;
    const at = _at.copy(atIn);
    let name = '';
    out.makeEmpty();
    // D01 destructible: its oriented box / sphere
    const dh = col ? ctx.damage?.byCollider(col.handle) ?? null : null;
    if (dh && !dh.dead) {
      const s = dh.spec;
      const c = s.center;
      if (s.half) {
        const cy = Math.cos(s.yaw ?? 0), sy = Math.sin(s.yaw ?? 0);
        const hx = Math.abs(cy * s.half.x) + Math.abs(sy * s.half.z), hz = Math.abs(sy * s.half.x) + Math.abs(cy * s.half.z);
        out.min.set(c.x - hx, c.y - s.half.y, c.z - hz);
        out.max.set(c.x + hx, c.y + s.half.y, c.z + hz);
      } else {
        const r = s.radius ?? 6;
        out.min.set(c.x - r, c.y - r, c.z - r);
        out.max.set(c.x + r, c.y + r, c.z + r);
      }
      out.expandByScalar(1);
      name = KIND_NAME[s.kind] ?? 'Thing';
    } else if (col) {
      const body = col.parent();
      const tag = ctx.physics.tagOf(col.handle);
      if (body && body.isDynamic()) {
        for (let i = 0; i < Math.min(24, body.numColliders()); i++) colliderBox(body.collider(i), out);
        out.expandByScalar(1);
        name = tag?.kind === 'plane' ? 'Plane' : tag?.kind === 'npc' ? 'Someone' : tag?.kind === 'parkedCar' ? 'Car' : 'Wreck';
      } else if (tag && (tag.kind === 'building' || tag.kind === 'staticProp' || tag.kind === 'prop' || tag.kind === 'misc')) {
        colliderBox(col, out);
        out.expandByScalar(1);
        name = tag.kind === 'building' ? 'Building' : 'Structure';
      }
    }
    const size = out.isEmpty() ? 0 : Math.max(out.max.x - out.min.x, out.max.z - out.min.z);
    if (out.isEmpty() || size > 1500) {
      // ground (or a giant static mesh): a cube centred on the hit
      const e = CB.groundBox / 2;
      out.min.set(at.x - e, at.y - e, at.z - e);
      out.max.set(at.x + e, at.y + e, at.z + e);
      name = sky ? 'Sky' : this.groundName(at);
    }
    // wheel size, phone / desktop limits
    if (this.boxMul !== 1) {
      out.getCenter(_p2);
      out.getSize(_p);
      _p.multiplyScalar(this.boxMul * 0.5);
      out.min.copy(_p2).sub(_p);
      out.max.copy(_p2).add(_p);
    }
    clampBox(out, this.phone ? CB.maxBoxPhone : CB.maxBox);
    return name;
  }

  private groundName(p: THREE.Vector3): string {
    const ax = p.x + this.ctx.origin.offset.x, az = p.z + this.ctx.origin.offset.z;
    if (Math.abs(ax) < 420 && Math.abs(az) < 420) return 'City block';
    const g = this.groundAt(p.x, p.z);
    const g2 = this.groundAt(p.x + 20, p.z);
    if (g > 640) return 'Snowcap slope';
    if (Math.abs(g2 - g) > 8) return 'Cliff face';
    if (g < 3) return 'Shoreline';
    if (g > 200) return 'Hillside';
    return 'Meadow';
  }

  // ─────────────────────────────── copy ───────────────────────────────
  copyAim(cut = this.cutArmed, ndc?: { x: number; y: number } | null): string {
    const hit = this.aim(_p, ndc);
    if (hit.sky) return 'error: point the crosshair at something (the sky can not be copied)';
    const name = this.autoBox(_p, hit.col, hit.sky, _box);
    return this.copyBox(_box, { cut, name });
  }

  copy(box: THREE.Box3 | THREE.Vector3, opts?: CopyOpts): string {
    if ((box as THREE.Vector3).isVector3) {
      const v = box as THREE.Vector3;
      const name = this.autoBox(v, null, false, _box);
      return this.copyBox(_box, { ...opts, name: opts?.name ?? name });
    }
    return this.copyBox(box as THREE.Box3, opts);
  }

  /** Start a scan of a LOCAL box. */
  copyBox(box: THREE.Box3, opts?: CopyOpts): string {
    if (this.job) return 'error: still scanning the last copy';
    const b = box.clone();
    clampBox(b, this.phone ? CB.maxBoxPhone : CB.maxBox);
    const m = CB.minBox;
    if (b.max.x - b.min.x < m || b.max.y - b.min.y < m || b.max.z - b.min.z < m) b.expandByScalar(m / 2);
    const skip = new Set<THREE.Object3D>([this.ghost, this.boxLines, this.boxFaces, this.scan]);
    for (const p of this.pastesSys.list) skip.add(p.mesh);
    for (const h of this.holos) skip.add(h.mesh);
    const cap = this.phone ? CB.triCapPhone : this.low ? CB.triCapLow : CB.triCap;
    const cells = this.phone ? CB.maxCellsPhone : CB.maxCells;
    const name = opts?.name || 'Clip';
    const job = new ScanJob(this.ctx, b, this.nextClip++, { name, triCap: cap, maxCells: cells, skip });
    this.job = job;
    this.jobCut = !!opts?.cut;
    this.jobQuiet = !!opts?.quiet;
    this.jobT = 0;
    this.jobSound = false;
    this.ctx.tasks.enqueue('clipboard', () => job.step(CB.sliceMs), 1);
    this.used();
    const s = b.getSize(_p);
    return `${this.jobCut ? '✂️ cutting' : '📋 copying'} ${name} (${Math.round(s.x)} × ${Math.round(s.y)} × ${Math.round(s.z)} m)…`;
  }

  /** The job finished (after its sweep): clip in, hologram lift-off, cut. */
  private finishJob(job: ScanJob): void {
    this.job = null;
    this.scan.visible = false;
    const c = job.result;
    if (!c || job.error) {
      this.toast(`error: the scan failed${job.error ? `: ${job.error}` : ''}`);
      return;
    }
    if (!c.tris) {
      c.geo.dispose();
      this.toast('error: nothing solid in that box');
      return;
    }
    c.thumb = this.thumbs.render(c.geo);
    this.clipList.push(c);
    while (this.clipList.length > CB.maxClips) {
      const old = this.clipList.shift()!;
      old.dropped = true;
      if (old.refs <= 0) old.geo.dispose();
    }
    this.active = this.clipList.length - 1;
    if (this.ghostOn) this.ghost.geometry = c.geo;
    this.trayT = 4;
    // hologram lift-off at the source
    const h = new THREE.Mesh(c.geo, this.holoMat);
    h.frustumCulled = false;
    h.renderOrder = 7;
    h.userData.noOriginShift = true;
    h.userData.owner = 'clipboard';
    const o = this.ctx.origin.offset;
    h.position.set(c.ax - o.x, c.ay, c.az - o.z);
    this.ctx.engine.scene.add(h);
    this.holos.push({ mesh: h, t: 0, y0: c.ay });
    this.sound.lift();
    let cutMsg = '';
    if (this.jobCut) cutMsg = this.cut(job.box, c);
    if (!this.jobQuiet)
      this.toast(`📋 ${c.name}: ${c.tris.toLocaleString()} triangles · ${c.cells} pieces · ${fmtMass(c.mass)}${c.warned ? ` (${c.warned})` : ''}${cutMsg ? ` · ${cutMsg}` : ''} · Shift+Insert = paste`);
    this.ctx.events.emit('clipboard.copied', { id: c.id, name: c.name, tris: c.tris, cut: this.jobCut });
  }

  /** Cut: remove the originals in the box (LOCAL): city lots hidden, other destructibles destroyed, bodies despawned, ground scooped. */
  private cut(box: THREE.Box3, clip: ClipData): string {
    const ctx = this.ctx;
    let hidden = 0, destroyed = 0, gone = 0;
    const center = box.getCenter(new THREE.Vector3());
    const size = box.getSize(new THREE.Vector3());
    const R = size.length() / 2;
    // D01 destructibles inside
    const dmg = ctx.damage;
    if (dmg) {
      _dh.length = 0;
      dmg.query(center, R, _dh);
      for (const h of _dh) {
        if (h.dead || !box.containsPoint(h.spec.center)) continue;
        const lot = h.spec.owner as { id?: number; set?: { name?: string } } | undefined;
        if (h.spec.kind === 'building' && lot && typeof lot.id === 'number' && lot.set?.name === 'city' && ctx.world.setBuildingHidden) {
          ctx.world.setBuildingHidden(lot.id, true);
          this.hiddenLots.push(lot.id);
          this.disableLotColliders(box, lot.id);
          hidden++;
          continue;
        }
        if (h.spec.kind === 'building' && lot && typeof lot.id === 'number' && lot.set?.name && ctx.cityDamage) {
          ctx.cityDamage.collapse(lot.set.name, lot.id, 0);
          destroyed++;
          continue;
        }
        if (h.spec.pushBody && this.despawnBody(h.spec.pushBody)) {
          gone++;
          continue;
        }
        try {
          h.kill();
          destroyed++;
        } catch {
          /* owner refused */
        }
      }
      _dh.length = 0;
    }
    // dynamic bodies inside: their owners despawn them
    const w = ctx.physics.world;
    const found: number[] = [];
    try {
      const me = playerBody(ctx);
      w.intersectionsWithShape(center, { x: 0, y: 0, z: 0, w: 1 }, new RAPIER.Cuboid(size.x / 2, size.y / 2, size.z / 2), (c) => {
        const b = c.parent();
        if (b && b.isDynamic() && b !== me && !found.includes(b.handle)) found.push(b.handle);
        return found.length < 64;
      }, RAPIER.QueryFilterFlags.EXCLUDE_SENSORS, BOXQ);
    } catch {
      /* query failed */
    }
    for (const h of found) {
      const b = w.getRigidBody(h);
      if (!b) continue;
      const t = b.translation(_rt);
      if (!box.containsPoint(_p.set(t.x, t.y, t.z))) continue;
      if (this.despawnBody(b)) gone++;
    }
    // ground: scoop it out
    let scooped = false;
    if (clip.hasGround && ctx.terrain?.addModifier) {
      const o = ctx.origin.offset;
      const top = this.groundAt(center.x, center.z);
      const depth = Math.max(2, Math.min(top - (clip.ay + clip.bottom), CB.skirtMaxDepth + 10));
      try {
        ctx.terrain.addModifier({ kind: 'caldera', ax: center.x + o.x, az: center.z + o.z, r: Math.max(size.x, size.z) / 2, depth, source: 'clipboard' });
        scooped = true;
      } catch (err) {
        reportError('[clipboard] terrain caldera failed', err);
      }
    }
    // the hole gets a puff of dust
    try {
      this.ctx.fx.dust(_p.set(center.x, box.min.y + 2, center.z), 2 + Math.min(4, R / 40), 0xd8cdb8);
    } catch {
      /* fx optional */
    }
    const parts: string[] = [];
    if (hidden) parts.push(`${hidden} building${hidden === 1 ? '' : 's'} gone`);
    if (destroyed) parts.push(`${destroyed} destroyed (can't be lifted out)`);
    if (gone) parts.push(`${gone} removed`);
    if (scooped) parts.push('ground scooped out');
    return parts.length ? `cut: ${parts.join(', ')}` : 'cut: nothing removable there';
  }

  private disableLotColliders(box: THREE.Box3, lot: number): void {
    const ctx = this.ctx;
    const w = ctx.physics.world;
    const c = box.getCenter(new THREE.Vector3());
    const s = box.getSize(new THREE.Vector3());
    const hits: number[] = [];
    try {
      w.intersectionsWithShape(c, { x: 0, y: 0, z: 0, w: 1 }, new RAPIER.Cuboid(s.x / 2, s.y / 2, s.z / 2), (col) => {
        const t = ctx.physics.tagOf(col.handle);
        if (t && t.kind === 'building' && t.id === lot && !col.parent()?.isDynamic()) hits.push(col.handle);
        return hits.length < 16;
      }, RAPIER.QueryFilterFlags.EXCLUDE_SENSORS, groups(G.ALL, G.WORLD));
    } catch {
      /* query failed */
    }
    for (const h of hits) {
      const col = w.getCollider(h);
      if (col) {
        col.setEnabled(false);
        this.offCols.push(h);
      }
    }
  }

  private restoreCuts(): void {
    const w = this.ctx.physics.world;
    for (const id of this.hiddenLots) this.ctx.world.setBuildingHidden?.(id, false);
    for (const h of this.offCols) w.getCollider(h)?.setEnabled(true);
    this.hiddenLots.length = 0;
    this.offCols.length = 0;
  }

  /** A body's owner despawns it (size-ray registry: fleet / spawn / sky planes / people); false = nobody. */
  private despawnBody(b: RAPIER_T.RigidBody): boolean {
    const ctx = this.ctx;
    if (b === playerBody(ctx)) return false;
    for (const def of scalables()) {
      try {
        const n = b.numColliders();
        const h = def.match(b, ctx, n ? b.collider(0).handle : -1);
        if (h && def.despawn) {
          def.despawn(h);
          return true;
        }
      } catch {
        /* next owner */
      }
    }
    return false;
  }

  // ─────────────────────────────── paste ───────────────────────────────
  get scale(): number {
    return CB.scales[THREE.MathUtils.clamp(this.scaleIdx, 0, CB.scales.length - 1)];
  }

  paste(clipId: number | 'last', at: THREE.Vector3, opts?: PasteOpts): string {
    const clip = clipId === 'last' ? this.current() : this.clipList.find((c) => c.id === clipId) ?? null;
    if (!clip) return 'error: the clipboard is empty: copy something first (Insert / clip copy)';
    const yaw = opts?.yaw ?? this.rot * DEG;
    const scale = THREE.MathUtils.clamp(opts?.scale ?? this.scale, 0.25, 8);
    const flip = opts?.flip ?? this.flip;
    const g = this.groundAt(at.x, at.z);
    const alt = opts?.alt;
    const y = alt !== undefined && Number.isFinite(alt) ? g + alt : at.y;
    this.capPastes();
    let p: Paste;
    try {
      p = this.pastesSys.spawn(clip, at.x, y, at.z, yaw, scale, flip);
    } catch (err) {
      reportError('[clipboard] paste failed', err);
      return 'error: the paste failed';
    }
    this.sound.paste(Math.min(1, Math.cbrt(p.mass / 4e7)));
    this.used();
    this.ctx.events.emit('clipboard.pasted', { id: p.id, clip: clip.id, position: _p.set(at.x, y, at.z).clone(), mass: p.mass });
    const fall = y - g;
    return `📌 ${clip.name}${scale !== 1 ? ` ×${scale}` : ''}${flip ? ' upside-down' : ''}: ${fmtMass(p.mass)}${fall > 20 ? `, falling ${Math.round(fall)} m` : ''}`;
  }

  /** Over the live cap the oldest standing paste breaks itself apart; over twice the cap the oldest goes. */
  private capPastes(): void {
    const max = this.phone ? CB.maxPastesPhone : CB.maxPastes;
    const L = this.pastesSys.list;
    let live = 0;
    for (const p of L) if (this.pastesSys.alive(p)) live++;
    if (live >= max) {
      for (const p of L)
        if (this.pastesSys.alive(p)) {
          this.pastesSys.breakAll(p, 4);
          break;
        }
    }
    while (L.length >= max * 2) this.pastesSys.remove(L[0]);
  }

  /** Paste at the ghost (crosshair / touch point). */
  placeAim(ndc?: { x: number; y: number } | null): string {
    const clip = this.current();
    if (!clip) return 'error: the clipboard is empty: copy something first';
    if (ndc) this.updateGhostAt(ndc);
    const at = this.ghostAt;
    const r = this.stamp
      ? this.paste('last', _p.set(at.x, this.groundAt(at.x, at.z) + CB.stampAlt, at.z))
      : this.ghostSky
        ? this.paste('last', _p.set(at.x, this.groundAt(at.x, at.z) + CB.skyAlt, at.z))
        : this.paste('last', _p.copy(at));
    this.lastStamp.copy(at);
    if (!this.stamp) this.closeGhost();
    return r;
  }

  openGhost(): string {
    const clip = this.current();
    if (!clip) return 'error: the clipboard is empty: copy something first (Insert)';
    this.ghostOn = true;
    this.ghost.geometry = clip.geo;
    this.chipT = 2;
    this.trayT = 3;
    this.used();
    return `📌 paste ${clip.name}: wheel = rotate · Shift+wheel = scale · Insert = flip · click = place${this.stamp ? ' · 🔁 stamp: hold to rain copies' : ''}`;
  }

  closeGhost(): void {
    this.ghostOn = false;
    this.ghost.visible = false;
    this.placeHeld = false;
  }

  setStamp(on: boolean): string {
    this.stamp = on;
    this.chipT = 2;
    if (on && !this.ghostOn) this.openGhost();
    return on ? '🔁 stamp mode: every click pastes (hold + drag = a rain of copies from 300 m)' : 'stamp mode off';
  }

  rotate(steps: number): string {
    this.rot = (((this.rot + steps * CB.rotStep) % 360) + 360) % 360;
    this.chipT = 1.6;
    return `↻ ${Math.round(this.rot)}°`;
  }

  scaleStep(d: number): string {
    this.scaleIdx = THREE.MathUtils.clamp(this.scaleIdx + d, 0, CB.scales.length - 1);
    this.chipT = 1.6;
    return `⤢ ×${this.scale}`;
  }

  toggleFlip(): string {
    this.flip = !this.flip;
    this.chipT = 1.6;
    return this.flip ? '🙃 upside-down' : 'upright';
  }

  /** Stamp a line of n copies from a to b (LOCAL), dropped from alt m. */
  stampLine(a: THREE.Vector3, b: THREE.Vector3, n: number, alt: number): string {
    const clip = this.current();
    if (!clip) return 'error: the clipboard is empty';
    const N = THREE.MathUtils.clamp(Math.round(n), 1, this.phone ? CB.maxPastesPhone : CB.maxPastes);
    let i = 0;
    const one = () => {
      const t = N === 1 ? 0 : i / (N - 1);
      _p2.lerpVectors(a, b, t);
      this.paste('last', _p2, { alt });
      i++;
      if (i < N) window.setTimeout(one, CB.stampEvery * 1000);
    };
    one();
    return `🔁 stamping ${N} × ${clip.name} from ${Math.round(alt)} m`;
  }

  breakPastes(which: 'all' | 'last'): string {
    const L = this.pastesSys.list;
    if (!L.length) return 'error: no pastes';
    let n = 0;
    if (which === 'last') n = this.pastesSys.breakAll(L[L.length - 1], 5);
    else for (const p of L) n += this.pastesSys.breakAll(p, 5);
    return `💥 breaking ${n} pieces`;
  }

  clear(): string {
    const n = this.pastesSys.clear();
    return `🧹 ${n} paste${n === 1 ? '' : 's'} removed (the clipboard keeps its ${this.clipList.length} clip${this.clipList.length === 1 ? '' : 's'})`;
  }

  /** Bookmark recipe: re-scan an ABSOLUTE box once the area has streamed. */
  recipe(ax: number, ay: number, az: number, w: number, h: number, d: number, name: string): string {
    this.recipes.push({ ax, ay, az, w, h, d, name });
    this.recipeT = 0;
    return `📋 recipe queued: ${name} (copied once the area is near)`;
  }

  private stepRecipes(realDt: number): void {
    if (!this.recipes.length || this.job) return;
    this.recipeT -= realDt;
    if (this.recipeT > 0) return;
    this.recipeT = 1;
    const o = this.ctx.origin.offset;
    const me = this.me(_p2);
    const r = this.recipes[0];
    const x = r.ax - o.x, z = r.az - o.z;
    if ((x - me.x) ** 2 + (z - me.z) ** 2 > 700 * 700) return;
    if (this.ctx.streaming?.quiet) return;
    this.recipes.shift();
    _box.min.set(x - r.w / 2, r.ay - r.h / 2, z - r.d / 2);
    _box.max.set(x + r.w / 2, r.ay + r.h / 2, z + r.d / 2);
    this.copyBox(_box, { name: r.name, quiet: false });
  }

  bookmarkLines(): string {
    return this.clipList.map((c) => `clip copy box ${Math.round(c.ax)} ${Math.round(c.ay)} ${Math.round(c.az)} ${Math.round(c.w)} ${Math.round(c.h)} ${Math.round(c.d)}`).join('\n');
  }

  // ─────────────────────────────── input ───────────────────────────────
  private wheel(e: WheelEvent): void {
    const inp = this.ctx.input;
    const ins = inp.isKeyDown('Insert');
    if (this.keyDown && ins) {
      e.preventDefault();
      e.stopImmediatePropagation();
      this.boxMul = THREE.MathUtils.clamp(this.boxMul * (e.deltaY < 0 ? 1.4 : 0.7), 0.1, 12);
      this.chipT = 1.2;
      return;
    }
    if (!this.ghostOn) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (e.shiftKey) this.toast(this.scaleStep(e.deltaY < 0 ? 1 : -1));
    else this.rotate(e.deltaY < 0 ? 1 : -1);
  }

  private keyCap(e: KeyboardEvent): void {
    if (e.code === 'Insert') e.preventDefault();
    if (e.code === 'KeyR' && this.keyDown && this.ctx.input.isKeyDown('Insert')) {
      // R while Insert is held = cut (not the car reset)
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) {
        this.cutArmed = !this.cutArmed;
        this.chipT = 1.5;
      }
      return;
    }
    if (e.code === 'Escape' && this.ghostOn) {
      e.preventDefault();
      e.stopPropagation();
      this.closeGhost();
      this.toast('paste cancelled');
    }
  }

  private pointerDown(e: PointerEvent): void {
    const canvas = this.ctx.engine.renderer.domElement;
    if (e.target !== canvas) return;
    if (e.pointerType === 'touch') {
      if (this.ghostOn || this.armedCopy) this.downAt = { x: e.clientX, y: e.clientY, t: performance.now(), id: e.pointerId };
      return;
    }
    if (!this.ghostOn) return;
    if (e.button === 2) {
      e.stopPropagation();
      this.closeGhost();
      this.toast('paste cancelled');
      return;
    }
    if (e.button !== 0) return;
    e.stopPropagation();
    this.placeHeld = true;
    this.stampT = 0;
    this.toast(this.placeAim());
  }

  private pointerUp(e: PointerEvent): void {
    if (e.pointerType !== 'touch') {
      if (e.button === 0) this.placeHeld = false;
      return;
    }
    const d = this.downAt;
    this.downAt = null;
    if (!d || d.id !== e.pointerId) return;
    if (performance.now() - d.t > 300 || Math.abs(e.clientX - d.x) + Math.abs(e.clientY - d.y) > 14) return;
    const canvas = this.ctx.engine.renderer.domElement;
    const r = canvas.getBoundingClientRect();
    const ndc = { x: ((e.clientX - r.left) / r.width) * 2 - 1, y: -((e.clientY - r.top) / r.height) * 2 + 1 };
    // a short tap on the world: place the ghost there / pick the thing to copy
    this.touchPick = ndc;
  }

  private input(realDt: number): void {
    const inp = this.ctx.input;
    if (inp.pressed(KEY_ACTION)) {
      const ctrl = inp.isKeyDown('ControlLeft') || inp.isKeyDown('ControlRight');
      const shift = inp.isKeyDown('ShiftLeft') || inp.isKeyDown('ShiftRight');
      if (ctrl) this.toast(this.setStamp(!this.stamp));
      else if (shift) this.toast(this.ghostOn ? this.placeAim() : this.openGhost());
      else if (this.ghostOn) this.toast(this.toggleFlip());
      else {
        this.keyDown = true;
        this.keyUsed = false;
        this.boxMul = 1;
        this.cutArmed = false;
      }
    }
    if (this.keyDown && !inp.held(KEY_ACTION)) {
      this.keyDown = false;
      if (!this.keyUsed) this.toast(this.copyAim(this.cutArmed));
    }
    // stamp: holding the place button rains copies along the drag
    if (this.ghostOn && this.stamp && (this.placeHeld || this.padPlace)) {
      this.stampT += realDt;
      const far = this.ghostAt.distanceTo(this.lastStamp) >= CB.stampDist;
      if (this.stampT >= CB.stampEvery || far) {
        this.stampT = 0;
        this.toast(this.placeAim());
      }
    }
    // touch taps
    if (this.touchPick) {
      const t = this.touchPick;
      this.touchPick = null;
      if (this.ghostOn) this.toast(this.placeAim(t));
      else if (this.armedCopy) {
        this.armedCopy = false;
        this.toast(this.copyAim(this.cutArmed, t));
      }
    }
    this.padInput(realDt);
  }

  private padInput(realDt: number): void {
    const inp = this.ctx.input;
    const g = this.ctx.features.god;
    const mine = !!g && g.power === 'clipboard';
    const held = mine && inp.held(POWER_ACTION);
    const pad = firstPad();
    if (held) {
      if (!this.padDown) {
        this.padDown = true;
        this.padT = 0;
        this.padGhost = false;
        this.padCut = !!pad && (pad.buttons[6]?.value ?? 0) > 0.5;
      }
      this.padT += realDt;
      if (!this.padGhost && this.padT >= 0.4) {
        this.padGhost = true;
        this.toast(this.ghostOn ? this.placeAim() : this.openGhost());
      }
      if (pad && (pad.buttons[6]?.value ?? 0) > 0.5) this.padCut = true;
    } else if (this.padDown) {
      this.padDown = false;
      if (!this.padGhost) this.toast(this.ghostOn ? this.placeAim() : this.copyAim(this.padCut));
    }
    // ghost on the pad: D-pad ←/→ rotate, ↑/↓ scale, RT place, B cancel
    if (this.ghostOn && pad && !held) {
      const b = pad.buttons;
      const bits = (b[12]?.pressed ? 1 : 0) | (b[13]?.pressed ? 2 : 0) | (b[14]?.pressed ? 4 : 0) | (b[15]?.pressed ? 8 : 0) | ((b[7]?.value ?? 0) > 0.6 ? 16 : 0) | (b[1]?.pressed ? 32 : 0);
      const edge = bits & ~this.padPrev;
      this.padPrev = bits;
      if (edge & 1) this.toast(this.scaleStep(1));
      if (edge & 2) this.toast(this.scaleStep(-1));
      if (edge & 4) this.toast(this.rotate(-1));
      if (edge & 8) this.toast(this.rotate(1));
      if (edge & 16) this.toast(this.placeAim());
      this.padPlace = !!(bits & 16);
      if (edge & 32) {
        this.closeGhost();
        this.toast('paste cancelled');
      }
    } else {
      this.padPrev = pad ? 0xffff : 0;
      this.padPlace = false;
    }
  }

  // ─────────────────────────────── frame ───────────────────────────────
  update(dt: number): void {
    const realDt = this.ctx.engine.realDt;
    this.input(realDt);
    this.stepJob(realDt);
    this.stepRecipes(realDt);
    this.pastesSys.update(Math.min(0.1, dt));
    this.render(realDt);
    this.chipUpdate(realDt);
    this.trayUpdate(realDt);
  }

  private stepJob(realDt: number): void {
    const job = this.job;
    if (!job) return;
    this.jobT += realDt;
    if (!this.jobSound) {
      this.jobSound = true;
      this.sound.scan(Math.max(CB.minScanSeconds, 1.2));
    }
    // the scanner plane sweeps the box bottom → top (at least minScanSeconds)
    const b = job.box;
    const k = Math.min(job.progress, this.jobT / CB.minScanSeconds);
    this.scan.visible = true;
    this.scan.position.set((b.min.x + b.max.x) / 2, b.min.y + (b.max.y - b.min.y) * k, (b.min.z + b.max.z) / 2);
    this.scan.scale.set(b.max.x - b.min.x, 1, b.max.z - b.min.z);
    this.showBox(b, this.jobCut ? 0xff6a5a : 0x7ff0ff, 0.9);
    if (job.done && this.jobT >= CB.minScanSeconds) this.finishJob(job);
  }

  private showBox(b: THREE.Box3, color: number, opacity: number): void {
    b.getCenter(this.boxLines.position);
    b.getSize(this.boxLines.scale);
    this.boxFaces.position.copy(this.boxLines.position);
    this.boxFaces.scale.copy(this.boxLines.scale);
    this.lineMat.color.setHex(color);
    this.lineMat.opacity = opacity;
    this.faceMat.color.setHex(color);
    this.boxLines.visible = true;
    this.boxFaces.visible = true;
  }

  private updateGhostAt(ndc?: { x: number; y: number } | null): void {
    const hit = this.aim(this.ghostAt, ndc);
    this.ghostSky = hit.sky;
  }

  private render(realDt: number): void {
    const job = this.job;
    // copy preview box while Insert / POWER is held
    const aiming = (this.keyDown && !this.keyUsed) || (this.padDown && !this.padGhost && this.padT > 0.12);
    if (!job) {
      if (aiming) {
        const hit = this.aim(_p);
        if (!hit.sky) {
          this.aimName = this.autoBox(_p, hit.col, hit.sky, this.aimBox);
          this.showBox(this.aimBox, this.cutArmed || this.padCut ? 0xff6a5a : 0x7ff0ff, 0.95);
          this.chipT = Math.max(this.chipT, 0.2);
        } else {
          this.boxLines.visible = false;
          this.boxFaces.visible = false;
        }
      } else {
        this.boxLines.visible = false;
        this.boxFaces.visible = false;
      }
    }
    // the ghost
    const clip = this.ghostOn ? this.current() : null;
    if (clip) {
      this.updateGhostAt();
      const s = this.scale;
      const bb = clip.geo.boundingBox!;
      _q.setFromAxisAngle(_up, this.rot * DEG);
      if (this.flip) _q.multiply(_q2.setFromAxisAngle(_xAxis, Math.PI));
      const y0 = this.ghostAt.y + (this.flip ? bb.max.y : -bb.min.y) * s;
      this.ghost.position.set(this.ghostAt.x, y0 + (this.stamp ? 0 : 0.5), this.ghostAt.z);
      this.ghost.quaternion.copy(_q);
      this.ghost.scale.setScalar(s);
      this.ghost.visible = true;
      this.ghostMat.uniforms.uAlpha.value = this.ghostSky ? 0.32 : 0.45;
      this.ghostMat.uniforms.uTint.value.setHex(this.stamp ? 0xffc46a : this.ghostSky ? 0xa88bff : 0x66e0ff);
      this.chipT = Math.max(this.chipT, 0.2);
    } else this.ghost.visible = false;
    // hologram lift-offs
    for (let i = this.holos.length - 1; i >= 0; i--) {
      const h = this.holos[i];
      h.t += realDt;
      const k = h.t / 1.3;
      h.mesh.position.y = h.y0 + k * k * 14;
      this.holoMat.uniforms.uAlpha.value = Math.max(0, 0.7 * (1 - k));
      if (k >= 1) {
        h.mesh.removeFromParent();
        this.holos.splice(i, 1);
      }
    }
  }

  private shift(dx: number, dz: number): void {
    this.pastesSys.shift(dx, dz);
    for (const h of this.holos) {
      h.mesh.position.x -= dx;
      h.mesh.position.z -= dz;
    }
    this.lastStamp.x -= dx;
    this.lastStamp.z -= dz;
    this.ghostAt.x -= dx;
    this.ghostAt.z -= dz;
    // a scan in flight restarts on the shifted box (its objects just moved)
    const job = this.job;
    if (job && !job.done) {
      this.ctx.tasks.cancel('clipboard');
      this.job = null;
      const b = job.box.clone();
      b.translate(_p.set(-dx, 0, -dz));
      this.copyBox(b, { cut: this.jobCut, name: job.result?.name ?? this.aimName ?? 'Clip', quiet: this.jobQuiet });
    }
  }

  // ─────────────────────────────── chip + tray ───────────────────────────────
  private chipUpdate(realDt: number): void {
    if (this.chipT > 0) this.chipT -= realDt;
    if (this.chipT <= 0) {
      if (this.chip && this.chip.style.display !== 'none') this.chip.style.display = 'none';
      return;
    }
    if (!this.chip) {
      const el = document.createElement('div');
      el.className = 'feat-clipboard-chip fade-cine';
      el.dataset.feature = 'clipboard';
      el.style.cssText =
        'position:fixed;left:50%;top:calc(50% + 34px);transform:translateX(-50%);z-index:15;pointer-events:none;' +
        'font:600 13px/1.3 system-ui,sans-serif;color:#eaffff;background:rgba(20,40,56,.8);border:1px solid rgba(127,240,255,.6);' +
        'border-radius:12px;padding:4px 10px;white-space:nowrap;text-shadow:0 1px 2px #0008';
      document.body.appendChild(el);
      this.chip = el;
    }
    const aiming = this.keyDown || (this.padDown && !this.padGhost);
    let text: string;
    if (aiming) {
      const s = this.aimBox.isEmpty() ? null : this.aimBox.getSize(_p2);
      text = `${this.cutArmed || this.padCut ? '✂️ CUT' : '📋 COPY'} ${this.aimName}${s ? ` · ${Math.round(s.x)}×${Math.round(s.y)}×${Math.round(s.z)} m` : ''} · wheel = size · R = cut`;
    } else if (this.ghostOn) {
      const c = this.current();
      text = `📌 ${c?.name ?? ''} · ↻ ${Math.round(this.rot)}° · ×${this.scale}${this.flip ? ' · 🙃' : ''}${this.stamp ? ' · 🔁 STAMP' : ''}${this.ghostSky ? ' · drop from the sky' : ''}`;
    } else text = this.stamp ? '🔁 stamp mode' : '📋 clipboard';
    if (text !== this.chipSig) {
      this.chipSig = text;
      this.chip.textContent = text;
    }
    if (this.chip.style.display === 'none') this.chip.style.display = '';
  }

  private trayUpdate(realDt: number): void {
    if (this.trayT > 0) this.trayT -= realDt;
    const show = (this.trayT > 0 || this.ghostOn || this.armedTouch) && this.clipList.length > 0;
    if (!show) {
      if (this.tray && this.tray.style.display !== 'none') this.tray.style.display = 'none';
      return;
    }
    if (!this.tray) {
      const el = document.createElement('div');
      el.className = 'feat-clipboard-tray fade-cine';
      el.dataset.feature = 'clipboard';
      el.style.cssText =
        // middle of the left edge, a column (the phone move stick lives bottom-left)
        'position:fixed;left:calc(10px + env(safe-area-inset-left));top:50%;transform:translateY(-50%);z-index:15;display:flex;flex-direction:column;gap:5px;' +
        'padding:6px;border-radius:12px;background:rgba(20,30,44,.72);border:1px solid rgba(127,240,255,.35)';
      el.addEventListener('pointerdown', (e) => {
        const t = (e.target as HTMLElement).closest('[data-clip]') as HTMLElement | null;
        if (!t) return;
        e.stopPropagation();
        e.preventDefault();
        this.toast(this.select(Number(t.dataset.clip)));
      });
      document.body.appendChild(el);
      this.tray = el;
    }
    const sig = this.clipList.map((c) => c.id).join(',') + '|' + this.active;
    if (sig !== this.traySig) {
      this.traySig = sig;
      this.tray.textContent = '';
      this.clipList.forEach((c, i) => {
        const b = document.createElement('div');
        b.dataset.clip = String(c.id);
        b.title = `${c.name} · ${c.tris.toLocaleString()} tris`;
        b.style.cssText =
          `width:${this.phone ? 40 : 52}px;height:${this.phone ? 40 : 52}px;border-radius:8px;cursor:pointer;background:#1c2433 center/cover no-repeat;position:relative;` +
          `border:2px solid ${i === this.active ? '#7ff0ff' : 'transparent'}`;
        if (c.thumb) b.style.backgroundImage = `url(${c.thumb})`;
        const n = document.createElement('span');
        n.textContent = String(i + 1);
        n.style.cssText = 'position:absolute;left:3px;top:1px;font:700 11px system-ui;color:#eaffff;text-shadow:0 1px 2px #000';
        b.appendChild(n);
        this.tray!.appendChild(b);
      });
    }
    if (this.tray.style.display === 'none') this.tray.style.display = 'flex';
  }

  json(): unknown {
    return {
      clips: this.clips().map((c) => ({ id: c.id, name: c.name, tris: c.tris, w: c.w, h: c.h, d: c.d, cells: c.cells })),
      active: this.current()?.id ?? null,
      pastes: this.pastes(),
      stamp: this.stamp,
      ghost: this.ghostOn,
      rot: this.rot,
      scale: this.scale,
      flip: this.flip,
      scanning: this.job ? Math.round(this.job.progress * 100) : null,
      chunksAwake: this.pastesSys.awakeChunks,
      chunkBodies: this.pastesSys.chunkBodies,
      broken: this.pastesSys.totalBroken,
      recipes: this.recipes.length,
    };
  }

  dispose(): void {
    this.ctx.tasks.cancel('clipboard');
    this.job = null;
    for (const f of this.offs) f();
    this.offs.length = 0;
    window.removeEventListener('wheel', this.onWheel, { capture: true });
    window.removeEventListener('keydown', this.onKeyCap, { capture: true });
    window.removeEventListener('pointerdown', this.onPointerDown, { capture: true });
    window.removeEventListener('pointerup', this.onPointerUp, { capture: true });
    this.pastesSys.dispose();
    for (const h of this.holos) h.mesh.removeFromParent();
    this.holos.length = 0;
    for (const c of this.clipList) {
      c.dropped = true;
      if (c.refs <= 0) c.geo.dispose();
    }
    this.clipList.length = 0;
    this.ghost.removeFromParent();
    this.boxLines.removeFromParent();
    this.boxFaces.removeFromParent();
    this.scan.removeFromParent();
    this.boxLines.geometry.dispose();
    this.boxFaces.geometry.dispose();
    this.scan.geometry.dispose();
    this.ghostMat.dispose();
    this.holoMat.dispose();
    this.lineMat.dispose();
    this.faceMat.dispose();
    this.scanMat.dispose();
    this.thumbs.dispose();
    this.sound.dispose();
    this.btn?.remove();
    this.chip?.remove();
    this.tray?.remove();
  }
}

// ─────────────────────────────── helpers ───────────────────────────────
const KIND_NAME: Record<string, string> = {
  building: 'Tower',
  structure: 'Structure',
  wonder: 'Wonder',
  tree: 'Tree',
  prop: 'Prop',
  vehicle: 'Car',
  trailer: 'Trailer',
  train: 'Train',
  ship: 'Ship',
  plane: 'Plane',
  glass: 'Glass',
  pipe: 'Pipe',
  creature: 'Creature',
  misc: 'Thing',
};

function fmtMass(kg: number): string {
  return kg >= 1e6 ? `${(kg / 1e6).toFixed(kg >= 1e7 ? 0 : 1)} kt` : `${Math.round(kg / 1000)} t`;
}

/** Grow `out` by a collider's world AABB (cuboid / ball / capsule; else 3 m around it). */
function colliderBox(c: RAPIER_T.Collider, out: THREE.Box3): void {
  const t = c.translation(_rt);
  const r = c.rotation(_rr);
  const sh = c.shape as unknown as { halfExtents?: { x: number; y: number; z: number }; radius?: number; halfHeight?: number };
  if (sh.halfExtents) {
    _q.set(r.x, r.y, r.z, r.w);
    const h = sh.halfExtents;
    for (let i = 0; i < 8; i++) {
      _p.set(i & 1 ? h.x : -h.x, i & 2 ? h.y : -h.y, i & 4 ? h.z : -h.z).applyQuaternion(_q);
      out.expandByPoint(_p.set(_p.x + t.x, _p.y + t.y, _p.z + t.z));
    }
    return;
  }
  const rad = (sh.radius ?? 3) + (sh.halfHeight ?? 0);
  out.expandByPoint(_p.set(t.x - rad, t.y - rad, t.z - rad));
  out.expandByPoint(_p.set(t.x + rad, t.y + rad, t.z + rad));
}

const _cb = new THREE.Vector3();
function clampBox(b: THREE.Box3, max: number[]): void {
  const c = b.getCenter(_cb);
  const hx = Math.min((b.max.x - b.min.x) / 2, max[0] / 2), hy = Math.min((b.max.y - b.min.y) / 2, max[1] / 2), hz = Math.min((b.max.z - b.min.z) / 2, max[2] / 2);
  b.min.set(c.x - hx, c.y - hy, c.z - hz);
  b.max.set(c.x + hx, c.y + hy, c.z + hz);
}

function firstPad(): Gamepad | null {
  const nav = navigator as Navigator & { getGamepads?: () => (Gamepad | null)[] };
  if (typeof nav.getGamepads !== 'function') return null;
  const list = nav.getGamepads();
  for (let i = 0; i < list.length; i++) {
    const g = list[i];
    if (g && g.connected) return g;
  }
  return null;
}
