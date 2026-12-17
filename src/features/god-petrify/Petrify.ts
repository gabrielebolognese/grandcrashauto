import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { G, RAPIER, groups } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import { addUpdateRange } from '../../core/nogc';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { CameraOverride, CameraOverridePose, HudButtonHandle } from '../../game/contracts';
import type { DamageInput } from '../damage/types';
import type { SkyCtrl } from '../../missiles/skyTraffic';
import type { SkyPlane } from '../../missiles/AirTraffic';
import type { FleetVehicleHandle } from '../fleet/types';
import { missileSystem } from '../weapons/compat';
import { POWER_ACTION } from '../god/GodMenu';
import { playerBody } from '../god-strings/Ends';
import { registerScalable, scalables } from '../god-size/registry';
import { GenericShape } from '../god-size/generic';
import { MAT_ICON, MATS, PF, type PetMat } from './config';
import { CRACK, crackMaterial, hiddenMaterial, petMaterial, shellMaterial, warmPetrify } from './Materials';
import { FrozenFires, type Sculpture } from './Fireball';
import { Shards } from './Shards';
import { PLAQUE_SLOTS, Plaques } from './Plaques';
import { PetrifySound } from './Sound';

export const PULSE_ACTION = 'petrify.pulse';
const FIXED = RAPIER.RigidBodyType.Fixed;
const DYNAMIC = RAPIER.RigidBodyType.Dynamic;
const CFE = RAPIER.ActiveEvents.CONTACT_FORCE_EVENTS;
const QUERY = groups(G.ALL, G.PROP | G.PARKED | G.PLAYER | G.NPC | G.DEBRIS | G.PLANE);
const AIM = groups(G.ALL, G.WORLD | G.PROP | G.PARKED | G.NPC | G.DEBRIS | G.PLANE);
const QCAP = 2048;
const ACCENT: Record<PetMat, string> = { marble: '#d8cfe6', gold: '#ffcf5a', glass: '#9fdcff', ice: '#cfefff' };

export interface StatueInfo {
  id: number;
  title: string;
  material: PetMat;
  /** ABSOLUTE centre. */
  ax: number;
  ay: number;
  az: number;
  r: number;
  objects: number;
  fireballs: number;
  /** C03 people / C05 animals held in it (counted at the pulse). */
  people: number;
  animals: number;
  /** Size-ray scale of the whole statue (1 = as frozen). */
  scale: number;
  merged: boolean;
  age: number;
  thawing: boolean;
}

export interface PulseOpts {
  around?: boolean;
  quiet?: boolean;
  /** Include your own vehicle (the "Me too" switch, for this pulse). */
  me?: boolean;
}

export interface PetrifyApi {
  material: PetMat;
  readonly radius: number;
  midas: boolean;
  meToo: boolean;
  /** Pulse at a LOCAL point: everything in the sphere turns to `mat`. Report text ("error: …" on failure). */
  pulse(center: THREE.Vector3, r?: number, mat?: PetMat, opts?: PulseOpts): string;
  around(r?: number, mat?: PetMat): string;
  thaw(id: number | 'all' | 'nearest'): string;
  shatter(id: number | 'all' | 'nearest'): string;
  clear(): string;
  groups(): StatueInfo[];
  setMaterial(m: PetMat): string;
  setRadius(r: number): string;
}

export interface Member {
  h: number;
  group: Group;
  sky: number;
  me: boolean;
  type: number;
  lvx: number;
  lvy: number;
  lvz: number;
  avx: number;
  avy: number;
  avz: number;
  meshes: THREE.Mesh[];
  orig: (THREE.Material | THREE.Material[])[];
  crust: THREE.Mesh | null;
  crustOwned: boolean;
  fleet: FleetVehicleHandle | null;
  cols: number[];
  colFlags: number[];
  colThr: number[];
  x: number;
  y: number;
  z: number;
  r: number;
  mass: number;
  label: string;
  vStart: number;
  vCount: number;
  hits: number;
  gone: boolean;
  /** The owner's visual root we swapped materials on (size ray: scaled with the statue). */
  root: THREE.Object3D | null;
  /** Size ray: colliders captured at group scale gs0 (NaN = not yet). */
  gen: GenericShape | null;
  gs0: number;
}

interface MergeJob {
  items: { mesh: THREE.Mesh; m: Member }[];
  i: number;
  total: number;
  pos: Float32Array | null;
  nor: Float32Array | null;
  idx: Uint32Array | null;
  v: number;
  ix: number;
  cx: number;
  cy: number;
  cz: number;
}

export interface Group {
  id: number;
  kind: PetMat;
  x: number;
  y: number;
  z: number;
  r: number;
  members: Member[];
  fires: Sculpture[];
  born: number;
  title: string;
  line: string;
  merged: THREE.Mesh | null;
  mergeAt: number;
  job: MergeJob | null;
  thawT: number;
  plaque: number;
  midas: boolean;
  done: boolean;
  top: number;
  pinT: number;
  /** The pulse sphere (LOCAL) that holds people / animals, and how many it took. */
  cx: number;
  cy: number;
  cz: number;
  cr: number;
  people: number;
  animals: number;
  /** Size ray: absolute scale of the whole statue, pivot height (NaN until the first re-size). */
  s: number;
  baseY: number;
}

interface Pulse {
  group: Group;
  x: number;
  y: number;
  z: number;
  r: number;
  t: number;
  cand: number[];
  candD: number[];
  next: number;
  me: boolean;
  quiet: boolean;
  shell: THREE.Mesh | null;
}

interface ShatterReq {
  m: Member | null;
  s: Sculpture | null;
  at: number;
  dx: number;
  dy: number;
  dz: number;
  push: number;
}

const _t = { x: 0, y: 0, z: 0 };
const _r = { x: 0, y: 0, z: 0, w: 1 };
const _v = { x: 0, y: 0, z: 0 };
const _v2 = { x: 0, y: 0, z: 0 };
const _rot = { x: 0, y: 0, z: 0, w: 1 };
const _cen = { x: 0, y: 0, z: 0 };
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _c = new THREE.Vector3();
const _p = new THREE.Vector3();
const _n3 = new THREE.Matrix3();
const _nearFleet: FleetVehicleHandle[] = [];

/**
 * T2-N13 · Petrify: the system. A pulse sweeps a white-gold shell from the centre to the radius in 0.35 s (real time);
 * every dynamic body it passes (≤ 48 per frame, nearest first) is stored (type, velocities, collider event flags) and
 * set Fixed, its meshes swap to the shared petrify material (instanced / unknown visuals get a crust: the fleet's
 * instancing geometry or the collider shapes); recorded fireballs in the sphere become lump sculptures. A group of
 * more than `mergeMin` visuals merges into ONE mesh through ctx.tasks after 1 s. Statue colliders report contact
 * forces: over the material's threshold (or a blast / D01 hit / destruction nearby) the statue SHATTERS into pooled
 * shards and may crack its neighbours. Thaw = crack crawl, then everything resumes with its stored velocity (frozen
 * fireballs go off). Midas touch converts what your vehicle touches into gold.
 */
export class Petrify implements FeatureSystem, PetrifyApi {
  readonly name = 'petrify';
  material: PetMat = 'glass';
  radius = PF.radius;
  midas = false;
  meToo = false;
  private readonly phone: boolean;
  private readonly low: boolean;
  private clock = 0;
  private serial = 0;
  private readonly list: Group[] = [];
  private readonly pulses: Pulse[] = [];
  private readonly colMap = new Map<number, Member>();
  private readonly bodyMap = new Map<number, Member>();
  private readonly queue: ShatterReq[] = [];
  readonly shards: Shards;
  readonly fires: FrozenFires;
  readonly plaques: Plaques;
  readonly sound: PetrifySound;
  private readonly hidden: THREE.Material;
  private readonly preview: THREE.Mesh;
  private readonly previewMat: THREE.ShaderMaterial;
  private readonly shellMat: THREE.ShaderMaterial;
  private readonly shellGeo = new THREE.IcosahedronGeometry(1, 4);
  private readonly shellPool: THREE.Mesh[] = [];
  private readonly qCols = new Float64Array(QCAP + 1);
  private qN = 0;
  private readonly qCb = (c: RAPIER_T.Collider): boolean => {
    this.qCols[this.qN++] = c.handle;
    return this.qN < QCAP;
  };
  private readonly holdSky: SkyCtrl = () => {
    /* a statue: the airframe is Fixed, nothing flies it */
  };
  private readonly offs: (() => void)[] = [];
  private validateT = 0;
  private plaqueNext = 0;
  private lastBig = -99;
  private shattered = 0;
  private converted = 0;
  private stopT = -1;
  // ── midas ──
  private midasBody = NaN;
  private readonly midasCols: number[] = [];
  private readonly midasFlags: number[] = [];
  private readonly midasThr: number[] = [];
  private midasT = -99;
  private readonly midasQ: number[] = [];
  private midasGroup: Group | null = null;
  // ── input ──
  private keyDown = false;
  private keyT = 0;
  private keyUsed = false;
  private padDown = false;
  private padT = 0;
  private padUsed = false;
  private padPrev = 0;
  armedTouch = false;
  private btn: HudButtonHandle | null = null;
  private chip: HTMLDivElement | null = null;
  private chipT = 0;
  private chipSig = '';
  private readonly onWheel = (e: WheelEvent) => this.wheel(e);
  private readonly onKey = (e: KeyboardEvent) => {
    if (e.code === 'F6') e.preventDefault();
  };

  constructor(readonly ctx: GameContext) {
    live = this;
    this.phone = typeof window !== 'undefined' && !!window.matchMedia?.('(pointer: coarse)').matches;
    this.low = ctx.quality.level === 'low';
    if (this.phone) this.radius = Math.min(this.radius, PF.radiusPhoneMax);
    this.shards = new Shards(ctx, this.phone ? PF.shardsPhone : this.low ? PF.shardsLow : PF.shards);
    this.fires = new FrozenFires(ctx);
    this.plaques = new Plaques(ctx);
    this.sound = new PetrifySound(ctx);
    this.hidden = hiddenMaterial();
    this.previewMat = shellMaterial(0xfff1c8);
    this.shellMat = shellMaterial(0xffe6a8);
    this.preview = new THREE.Mesh(this.shellGeo, this.previewMat);
    this.preview.visible = false;
    this.preview.frustumCulled = false;
    this.preview.renderOrder = 6;
    this.preview.name = 'petrify.preview';
    this.preview.userData.noOriginShift = true;
    this.preview.userData.owner = 'petrify';
    ctx.input.registerAction(PULSE_ACTION, {
      label: 'Petrify: hold to aim (wheel = size), release = turn to stone · tap on a statue = thaw · Shift = around you · Ctrl = material',
      keys: ['F6'],
      modes: 'all',
      kind: 'hold',
    });
    this.btn = ctx.ui.addButton({
      id: 'petrify.fire',
      slot: 'fire',
      label: 'PETRIFY',
      icon: '🗿',
      modes: 'all',
      priority: 22,
      touchOnly: true,
      visible: () => this.armedTouch,
      onPress: () => this.toast(this.pulseAim()),
      onLongPress: () => this.toast(this.cycleRadius(1)),
    });
  }

  init(): void {
    const ctx = this.ctx;
    this.shards.init();
    this.fires.init();
    this.plaques.init();
    ctx.engine.scene.add(this.preview);
    warmPetrify(ctx, [this.previewMat, this.shellMat], [this.plaques.material]);
    const ev = ctx.events;
    this.offs.push(
      ev.on('originShift', (e) => this.shift(e.delta.x, e.delta.z)),
      ev.on('physicsBudget.cleanup', () => this.releaseAll()),
      ev.on('contact', (e) => this.onContact(e.h1, e.h2, e.force, e.dir.x, e.dir.y, e.dir.z)),
      ev.on('explosion', (e) => this.onBlast(e.position, e.radius, e.force)),
      ev.on('planeExplosion', (e) => {
        if (!e.replay) this.fires.record(e.position, e.radius, e.radius * 2.5);
      }),
      ev.on('damage.hit', (e) => this.onDamage(e.input)),
      ev.on('damage.destroyed', (e) => this.onDestroyed(e.position, e.size)),
      ev.on('carReset', () => {
        if (this.meToo) this.meToo = false;
        this.thawMe(false);
      }),
    );
    window.addEventListener('wheel', this.onWheel, { capture: true, passive: false });
    window.addEventListener('keydown', this.onKey, { capture: true });
  }

  // ─────────────────────────────── API ───────────────────────────────
  groups(): StatueInfo[] {
    const o = this.ctx.origin.offset;
    return this.list.map((g) => ({
      id: g.id,
      title: g.title,
      material: g.kind,
      ax: Math.round(g.x + o.x),
      ay: Math.round(g.y),
      az: Math.round(g.z + o.z),
      r: Math.round(g.r),
      objects: this.liveMembers(g),
      fireballs: g.fires.length,
      people: g.people,
      animals: g.animals,
      scale: Math.round(g.s * 100) / 100,
      merged: !!g.merged,
      age: Math.round(this.clock - g.born),
      thawing: g.thawT >= 0,
    }));
  }

  private liveMembers(g: Group): number {
    let n = 0;
    for (const m of g.members) if (!m.gone) n++;
    return n;
  }

  setMaterial(m: PetMat): string {
    this.material = m;
    this.chipT = 1.6;
    this.used();
    return `${MAT_ICON[m]} petrify material: ${m}`;
  }

  cycleMaterial(d: number): string {
    const i = MATS.indexOf(this.material);
    return this.setMaterial(MATS[(i + d + MATS.length) % MATS.length]);
  }

  setRadius(r: number): string {
    const max = this.phone ? PF.radiusPhoneMax : 400;
    this.radius = THREE.MathUtils.clamp(Number.isFinite(r) ? r : PF.radius, 4, max);
    this.chipT = 1.6;
    return `🗿 petrify radius ${Math.round(this.radius)} m`;
  }

  cycleRadius(d: number): string {
    const rs = PF.radii.filter((x) => !this.phone || x <= PF.radiusPhoneMax);
    let i = 0;
    let best = Infinity;
    for (let k = 0; k < rs.length; k++) {
      const e = Math.abs(rs[k] - this.radius);
      if (e < best) {
        best = e;
        i = k;
      }
    }
    i = (i + d + rs.length) % rs.length;
    return this.setRadius(rs[i]);
  }

  private used(): void {
    this.ctx.features.god?.usePower?.('petrify');
  }

  toast(r: string): void {
    if (!r) return;
    this.ctx.events.emit('toast', { text: r.startsWith('error: ') ? r.slice(7) : r, ms: 2000 });
  }

  /** Where you are (LOCAL): your body, else the camera. */
  me(out: THREE.Vector3): THREE.Vector3 {
    const b = playerBody(this.ctx);
    if (b) {
      const t = b.translation(_t);
      return out.set(t.x, t.y, t.z);
    }
    return this.ctx.engine.camera.getWorldPosition(out);
  }

  /** The crosshair point (LOCAL) → out; the collider handle hit (NaN = nothing). */
  aim(out: THREE.Vector3): number {
    const ctx = this.ctx;
    const cam = ctx.engine.camera;
    cam.getWorldPosition(_b);
    cam.getWorldDirection(_c);
    let dist = PF.aimDefault;
    let hit = NaN;
    try {
      const me = playerBody(ctx);
      const h = ctx.physics.raycast(_b, _c, PF.aimRange, AIM, me ?? undefined);
      if (h) {
        dist = h.toi;
        hit = h.collider.handle;
      } else {
        // terrain beyond the colliders: march the height field
        for (let d = 40; d <= PF.aimRange; d += 40) {
          const x = _b.x + _c.x * d, y = _b.y + _c.y * d, z = _b.z + _c.z * d;
          if (y <= this.groundAt(x, z)) {
            dist = d;
            break;
          }
        }
      }
    } catch {
      /* no physics yet */
    }
    out.copy(_b).addScaledVector(_c, dist);
    return hit;
  }

  pulseAim(): string {
    const p = _p;
    this.aim(p);
    return this.pulse(p.clone(), this.radius, this.material);
  }

  around(r = this.radius, mat = this.material): string {
    return this.pulse(this.me(_p).clone(), r, mat, { around: true });
  }

  // ─────────────────────────────── the pulse ───────────────────────────────
  pulse(center: THREE.Vector3, r = this.radius, mat: PetMat = this.material, opts?: PulseOpts): string {
    const ctx = this.ctx;
    if (!center || !Number.isFinite(center.x + center.y + center.z)) return 'error: no point there';
    const maxR = this.phone ? PF.radiusPhoneMax : 400;
    r = THREE.MathUtils.clamp(Number.isFinite(r) ? r : this.radius, 3, maxR);
    // stasis domes in the sphere let go first (quietly: no held blast, no release wave)
    try {
      const st = ctx.features.stasis;
      if (st) {
        for (const d of st.domes) {
          const o = ctx.origin.offset;
          const dx = d.ax - o.x - center.x, dy = d.ay - center.y, dz = d.az - o.z - center.z;
          if (Math.sqrt(dx * dx + dy * dy + dz * dz) < r + d.r) st.pop(d.id, { quiet: true });
        }
      }
    } catch (err) {
      reportError('[petrify] stasis pop failed', err);
    }
    const g = this.newGroup(center, r, mat, false);
    const p: Pulse = { group: g, x: center.x, y: center.y, z: center.z, r, t: 0, cand: [], candD: [], next: 0, me: !!opts?.me || this.meToo, quiet: !!opts?.quiet, shell: null };
    this.gather(p, opts?.around ? playerBody(ctx) : null);
    // frozen fireballs: the recorded blasts in the sphere
    const fn = this.fires.freezeNear(center.x, center.y, center.z, r, mat, g.id, g.fires);
    if (fn) this.registerFireCols(g);
    // the live fire inside is now sculpture: its puffs / fireballs / fires go
    if (PF.clearFx) {
      try {
        ctx.fx.clearNear?.(center, r);
      } catch (err) {
        reportError('[petrify] fx.clearNear failed', err);
      }
    }
    this.creatures(g, center, r, mat);
    p.shell = this.takeShell();
    this.pulses.push(p);
    if (!p.quiet) {
      this.sound.pulse(mat, Math.min(1, r / 150));
      ctx.fx.flash?.(center.x, center.y, center.z, Math.min(25000, 2500 * (r / 40) ** 2), 6, r * 2.5);
      ctx.events.emit('vibrate', { pattern: [25, 30, 25] });
    }
    this.used();
    const cre = (g.people ? ` + ${g.people} ${g.people === 1 ? 'person' : 'people'}` : '') + (g.animals ? ` + ${g.animals} animal${g.animals === 1 ? '' : 's'}` : '');
    return `${MAT_ICON[mat]} petrify #${g.id} · ${Math.round(r)} m${opts?.around ? ' around you' : ''} · ${p.cand.length} thing${p.cand.length === 1 ? '' : 's'}${fn ? ` + ${fn} fireball${fn === 1 ? '' : 's'}` : ''}${cre} → ${mat}`;
  }

  private newGroup(c: THREE.Vector3, r: number, kind: PetMat, midas: boolean): Group {
    const max = this.phone ? PF.maxGroupsPhone : this.low ? PF.maxGroupsLow : PF.maxGroups;
    while (this.list.length >= Math.max(1, max)) {
      // over the cap: the oldest statue shatters itself (spectacle instead of a pop)
      const old = this.list[0];
      this.shatterGroup(old, true);
      this.removeGroup(old);
    }
    const g: Group = {
      id: ++this.serial,
      kind,
      x: c.x,
      y: c.y,
      z: c.z,
      r,
      members: [],
      fires: [],
      born: this.clock,
      title: midas ? 'Midas trail' : 'Statue',
      line: '',
      merged: null,
      mergeAt: this.clock + PF.mergeDelay,
      job: null,
      thawT: -1,
      plaque: -1,
      midas,
      done: false,
      top: c.y,
      pinT: 0,
      cx: c.x,
      cy: c.y,
      cz: c.z,
      cr: r,
      people: 0,
      animals: 0,
      s: 1,
      baseY: NaN,
    };
    this.list.push(g);
    return g;
  }

  private gather(p: Pulse, exclude: RAPIER_T.RigidBody | null): void {
    const ctx = this.ctx;
    const world = ctx.physics.world;
    this.qN = 0;
    _cen.x = p.x;
    _cen.y = p.y;
    _cen.z = p.z;
    try {
      ctx.physicsBudget.thawNear?.(p.x, p.y, p.z, p.r);
    } catch {
      /* optional */
    }
    try {
      world.intersectionsWithShape(_cen, _rot, new RAPIER.Ball(p.r), this.qCb, RAPIER.QueryFilterFlags.EXCLUDE_SENSORS, QUERY);
    } catch (err) {
      reportError('[petrify] pulse query failed', err);
      return;
    }
    const me = playerBody(ctx);
    const seen = new Set<number>();
    const list: { h: number; d: number }[] = [];
    for (let k = 0; k < this.qN; k++) {
      const c = world.getCollider(this.qCols[k]);
      const b = c?.parent();
      if (!b) continue;
      const h = b.handle;
      if (seen.has(h) || this.bodyMap.has(h)) continue;
      seen.add(h);
      if (!b.isDynamic() || !b.isEnabled()) continue;
      const isMe = (me && h === me.handle) || (b.numColliders() > 0 && ((b.collider(0).collisionGroups() >>> 16) & G.PLAYER) !== 0);
      if (isMe && (!p.me || (exclude && exclude.handle === h))) continue;
      const t = b.translation(_t);
      list.push({ h, d: Math.sqrt((t.x - p.x) ** 2 + (t.y - p.y) ** 2 + (t.z - p.z) ** 2) });
    }
    list.sort((a, b) => a.d - b.d);
    const n = Math.min(list.length, PF.maxPerPulse);
    for (let i = 0; i < n; i++) {
      p.cand.push(list[i].h);
      p.candD.push(list[i].d);
    }
  }

  private takeShell(): THREE.Mesh {
    let m = this.shellPool.pop();
    if (!m) {
      m = new THREE.Mesh(this.shellGeo, this.shellMat);
      m.frustumCulled = false;
      m.renderOrder = 6;
      m.name = 'petrify.shell';
      m.userData.noOriginShift = true;
      m.userData.owner = 'petrify';
    }
    m.visible = false;
    this.ctx.engine.scene.add(m);
    return m;
  }

  private stepPulses(realDt: number): void {
    const world = this.ctx.physics.world;
    let budget = Math.max(1, PF.perFrame | 0);
    for (let k = this.pulses.length - 1; k >= 0; k--) {
      const p = this.pulses[k];
      p.t += realDt;
      const shellR = p.r * Math.min(1, p.t / Math.max(0.05, PF.waveSeconds));
      while (p.next < p.cand.length && budget > 0 && p.candD[p.next] <= shellR + 1) {
        const b = world.getRigidBody(p.cand[p.next]);
        p.next++;
        if (!b || this.bodyMap.has(b.handle)) continue;
        budget--;
        if (this.convert(b, p.group, p.me)) {
          if (!p.quiet) this.sound.tick(p.group.kind);
        }
      }
      // the shell: white-gold, fading as it reaches the radius
      if (p.shell) {
        const k2 = Math.min(1, p.t / Math.max(0.05, PF.waveSeconds));
        p.shell.visible = !p.quiet && k2 < 1;
        p.shell.position.set(p.x, p.y, p.z);
        p.shell.scale.setScalar(Math.max(0.5, shellR));
        this.shellMat.uniforms.uAlpha.value = (1 - k2 * k2) * 0.9;
      }
      const done = p.t >= PF.waveSeconds && (p.next >= p.cand.length || p.t > PF.waveSeconds + 3);
      if (done) {
        if (p.shell) {
          p.shell.visible = false;
          p.shell.removeFromParent();
          this.shellPool.push(p.shell);
          p.shell = null;
        }
        this.pulses.splice(k, 1);
        this.finishGroup(p.group, p.quiet);
      }
    }
  }

  /** The pulse is over: title, plaque, the big-moment camera. Empty groups go. */
  private finishGroup(g: Group, quiet: boolean): void {
    g.done = true;
    const n = this.liveMembers(g);
    if (!n && !g.fires.length && !g.people && !g.animals) {
      this.removeGroup(g);
      return;
    }
    this.retitle(g);
    if (!quiet && n + g.fires.length + g.people + g.animals >= PF.bigGroup && this.clock - this.lastBig > 2) {
      this.lastBig = this.clock;
      try {
        this.ctx.features.slowmo?.hitStop(PF.hitStop);
        this.ctx.director?.cut?.(_a.set(g.x, g.y, g.z), { radius: g.r, seconds: 3 });
      } catch (err) {
        reportError('[petrify] big moment camera failed', err);
      }
    }
    this.ctx.events.emit('petrify.statue', { id: g.id, position: _a.set(g.x, g.y, g.z), radius: g.r, material: g.kind, objects: n + g.people + g.animals, fireballs: g.fires.length });
  }

  private retitle(g: Group): void {
    const counts = new Map<string, number>();
    let top = g.y;
    let sx = 0, sy = 0, sz = 0, sn = 0;
    for (const m of g.members) {
      if (m.gone) continue;
      counts.set(m.label, (counts.get(m.label) ?? 0) + 1);
      top = Math.max(top, m.y + m.r);
      sx += m.x;
      sy += m.y;
      sz += m.z;
      sn++;
    }
    if (g.people) {
      counts.set('person', (counts.get('person') ?? 0) + g.people);
      top = Math.max(top, g.cy + 2);
    }
    if (g.animals) {
      counts.set('animal', (counts.get('animal') ?? 0) + g.animals);
      top = Math.max(top, g.cy + 2);
    }
    for (const f of g.fires) {
      counts.set('fireball', (counts.get('fireball') ?? 0) + 1);
      top = Math.max(top, f.y + f.r);
      sx += f.x;
      sy += f.y;
      sz += f.z;
      sn++;
    }
    if (sn && !g.midas) {
      g.x = sx / sn;
      g.y = sy / sn;
      g.z = sz / sn;
    }
    g.top = top;
    const parts = [...counts.entries()].sort((a, b) => rank(b[0]) * 1000 + b[1] - (rank(a[0]) * 1000 + a[1]));
    const words = parts.slice(0, 2).map(([l, c]) => (c === 1 ? cap(article(l)) : `${c} ${plural(l)}`));
    const rest = parts.slice(2).reduce((s, [, c]) => s + c, 0);
    let t = words.join(' & ') || 'Nothing';
    if (rest) t += ` & ${rest} more`;
    g.title = g.midas ? `Midas trail: ${t.toLowerCase()}` : `${cap(t)}, in ${g.kind}`;
    const d = new Date();
    g.line = `${MAT_ICON[g.kind]} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')} · statue #${g.id}`;
    if (g.plaque < 0) {
      g.plaque = this.plaqueNext;
      this.plaqueNext = (this.plaqueNext + 1) % PLAQUE_SLOTS;
      for (const o of this.list) if (o !== g && o.plaque === g.plaque) o.plaque = -1;
    }
    this.plaques.paint(g.plaque, g.title, g.line, ACCENT[g.kind]);
  }


  // ─────────────────────────────── people & animals ───────────────────────────────
  /** C03 people (flying / lying: held mid-pose; standing: a frost wave) and C05 herd animals in the sphere. */
  private creatures(g: Group, c: THREE.Vector3, r: number, mat: PetMat): void {
    const ctx = this.ctx;
    const tint = PF.tints[mat] ?? 0xefe9df;
    try {
      const R = ctx.ragdolls;
      if (PF.people && R) {
        R.petrifyTint = tint;
        g.people += R.freezeWithin?.(c, r, 1e6) ?? 0;
        g.people += ctx.npcs.freezePeople?.(c, r, 1e6, PF.peopleMax) ?? 0;
      }
    } catch (err) {
      reportError('[petrify] people failed', err);
    }
    try {
      const A = ctx.features.animals;
      if (PF.animals && A?.petrify) g.animals += A.petrify(c, r, tint);
    } catch (err) {
      reportError('[petrify] animals failed', err);
    }
  }

  /** The people / animals of a statue go: shatter > 0 = thrown (m/s) with shards, else they simply resume. */
  private releaseCreatures(g: Group, shatter: number): void {
    if (!g.people && !g.animals) return;
    const ctx = this.ctx;
    _b.set(g.cx, g.cy, g.cz);
    const r = g.cr + 1;
    try {
      if (g.people) ctx.ragdolls?.thawWithin?.(_b, r, shatter > 0);
      if (g.animals) ctx.features.animals?.unpetrify?.(_b, r, shatter);
    } catch (err) {
      reportError('[petrify] creatures release failed', err);
    }
    if (shatter > 0) {
      const n = Math.min(400, (g.people + g.animals * 3) * 14);
      const ground = this.groundAt(g.cx, g.cz);
      this.shards.burst({ kind: g.kind, x: g.cx, y: ground + 1.2, z: g.cz, r: Math.min(g.cr, 30), vx: 0, vy: 0, vz: 0, push: shatter, count: n, real: 0, ground });
    }
    g.people = 0;
    g.animals = 0;
  }

  // ─────────────────────────────── "me too": the orbit camera ───────────────────────────────
  private meCam: CameraOverride | null = null;
  private meAng = 0;
  private readonly meAt = new THREE.Vector3();

  private meMember(): Member | null {
    const b = playerBody(this.ctx);
    const m = b ? this.bodyMap.get(b.handle) : undefined;
    return m && m.me && !m.gone ? m : null;
  }

  /** You are a statue: the camera circles you slowly until you move (any input thaws you). */
  private startMeOrbit(): void {
    const rig = this.ctx.cameraRig;
    if (!rig.setOverride || this.meCam) return;
    const m = this.meMember();
    if (!m) return;
    const cam = this.ctx.engine.camera.position;
    this.meAng = Math.atan2(cam.x - m.x, cam.z - m.z);
    const o: CameraOverride = {
      owner: 'petrify',
      blendIn: 0.9,
      blendOut: 0.6,
      shake: true,
      cancellable: true,
      pose: (dt: number, out: CameraOverridePose): boolean => {
        const mm = this.meMember();
        if (!mm) return false;
        this.meAng += dt * PF.meOrbitSpeed;
        const R = Math.max(PF.meOrbitRadius, mm.r * 3.4);
        const at = this.meAt.set(mm.x, mm.y + mm.r * 0.25, mm.z);
        out.pos.set(at.x + Math.sin(this.meAng) * R, at.y + R * 0.32 + 1.2, at.z + Math.cos(this.meAng) * R);
        _look.lookAt(out.pos, at, _up);
        out.quat.setFromRotationMatrix(_look);
        out.fov = PF.meOrbitFov;
        return true;
      },
      pivot: () => this.meAt,
      onEnd: () => {
        if (this.meCam === o) this.meCam = null;
      },
    };
    this.meCam = o;
    rig.setOverride(o);
  }

  private endMeOrbit(): void {
    if (!this.meCam) return;
    this.meCam = null;
    try {
      this.ctx.cameraRig.setOverride?.(null);
    } catch {
      /* rig gone */
    }
  }

  // ─────────────────────────────── size ray: whole statues ───────────────────────────────
  /** The statue group behind a body (a member or a frozen fireball), else null. */
  statueOfBody(b: RAPIER_T.RigidBody): Group | null {
    const m = this.bodyMap.get(b.handle);
    if (m && !m.gone && !m.me && m.group.thawT < 0 && !m.group.midas) return m.group;
    for (const s of this.fires.list) {
      if (s.body !== b.handle) continue;
      const g = this.groupById(s.group);
      return g && g.thawT < 0 ? g : null;
    }
    return null;
  }

  groupAlive(g: Group): boolean {
    return g.thawT < 0 && this.list.includes(g) && (this.liveMembers(g) > 0 || g.fires.length > 0);
  }

  /** A body standing for the statue (the size ray follows it): the first live member, else a frozen fireball's. */
  groupBody(g: Group): RAPIER_T.RigidBody | null {
    const w = this.ctx.physics.world;
    for (const m of g.members) {
      if (m.gone) continue;
      const b = w.getRigidBody(m.h);
      if (b) return b;
    }
    for (const s of g.fires) {
      const b = w.getRigidBody(s.body);
      if (b) return b;
    }
    return null;
  }

  groupObject(g: Group): THREE.Object3D | null {
    if (g.merged) return g.merged;
    for (const m of g.members) if (!m.gone && (m.crust || m.root)) return m.crust ?? m.root;
    return null;
  }

  /** The whole statue to absolute scale s (from = the scale it has now), about the ground under its centre. */
  scaleGroup(g: Group, s: number, from: number): boolean {
    if (!this.groupAlive(g)) return false;
    s = THREE.MathUtils.clamp(s, PF.sizeMin, PF.sizeMax);
    const k = s / (from > 0 ? from : g.s);
    if (!(k > 0) || !Number.isFinite(k)) return false;
    if (Math.abs(k - 1) < 1e-6) return true;
    // a merge in flight reads member matrices slice by slice: start it again after the re-size
    if (g.job) {
      // the task queue is shared by every merge: all jobs in flight start again
      this.ctx.tasks.cancel('petrify');
      for (const o of this.list) {
        if (!o.job) continue;
        o.job = null;
        o.mergeAt = this.clock + 1;
        for (const m of o.members) {
          m.vStart = -1;
          m.vCount = 0;
        }
      }
    }
    if (!Number.isFinite(g.baseY)) g.baseY = this.groundAt(g.x, g.z);
    const px = g.x, py = g.baseY, pz = g.z;
    const world = this.ctx.physics.world;
    for (const m of g.members) {
      if (m.gone) continue;
      m.x = px + (m.x - px) * k;
      m.y = py + (m.y - py) * k;
      m.z = pz + (m.z - pz) * k;
      m.r *= k;
      const b = world.getRigidBody(m.h);
      if (b) {
        try {
          const t = b.translation(_t);
          _t.x = px + (t.x - px) * k;
          _t.y = py + (t.y - py) * k;
          _t.z = pz + (t.z - pz) * k;
          b.setTranslation(_t, false);
          if (!Number.isFinite(m.gs0)) {
            m.gen = GenericShape.capture(b);
            m.gs0 = from > 0 ? from : g.s;
          }
          if (m.gen && m.gen.valid(world, b)) m.gen.apply(world, s / m.gs0, 1, 1);
        } catch (err) {
          reportError('[petrify] statue resize failed', err);
        }
      }
      scaleAbout(m.crust, px, py, pz, k);
      scaleAbout(m.root, px, py, pz, k);
    }
    scaleAbout(g.merged, px, py, pz, k);
    for (const f of g.fires) this.fires.scale(f, px, py, pz, k);
    g.y = py + (g.y - py) * k;
    g.top = py + (g.top - py) * k;
    g.r *= k;
    g.s = s;
    return true;
  }

  // ─────────────────────────────── conversion ───────────────────────────────
  /** Turn one body into stone. */
  private convert(b: RAPIER_T.RigidBody, g: Group, allowMe: boolean): boolean {
    const ctx = this.ctx;
    if (!b.isValid() || this.bodyMap.has(b.handle)) return false;
    const me = playerBody(ctx);
    const isMe = !!me && me.handle === b.handle;
    if (isMe && !allowMe) return false;
    try {
      const tr = missileSystem(ctx)?.traffic;
      let sky: SkyPlane | null = null;
      if (tr) {
        for (const pl of tr.planes) {
          if (pl.gone) continue;
          const pb = tr.body(pl);
          if (pb && pb.handle === b.handle) {
            sky = pl;
            break;
          }
        }
      }
      const lv = b.linvel(_v);
      const av = b.angvel(_v2);
      let mass = b.mass();
      if (!(mass > 1)) {
        mass = 0;
        for (let k = 0; k < b.numColliders(); k++) mass += b.collider(k).mass() || 0;
        if (!(mass > 1)) mass = 1500;
      }
      const t = b.translation(_t);
      const m: Member = {
        h: b.handle,
        group: g,
        sky: -1,
        me: isMe,
        type: b.bodyType(),
        lvx: lv.x,
        lvy: lv.y,
        lvz: lv.z,
        avx: av.x,
        avy: av.y,
        avz: av.z,
        meshes: [],
        orig: [],
        crust: null,
        crustOwned: false,
        fleet: null,
        cols: [],
        colFlags: [],
        colThr: [],
        x: t.x,
        y: t.y,
        z: t.z,
        r: THREE.MathUtils.clamp(Math.cbrt(mass / 250), 0.5, 30),
        mass,
        label: 'thing',
        vStart: -1,
        vCount: 0,
        hits: 0,
        gone: false,
        root: null,
        gen: null,
        gs0: NaN,
      };
      if (sky) {
        const st = ctx.skyTraffic;
        if (st) {
          st.pin(sky.id, PF.skyPin);
          if (st.control(sky.id, this.holdSky)) m.sky = sky.id;
        }
        m.r = Math.max(m.r, (sky.visual.dims?.span ?? 30) * sky.visual.root.scale.x * 0.5);
        m.label = planeLabel(sky);
      }
      // fleet cars (instanced visuals): their handle
      const fleet = ctx.fleet ?? ctx.features.fleet;
      if (!sky && fleet) {
        _a.set(t.x, t.y, t.z);
        _nearFleet.length = 0;
        const n = fleet.near(_a, 30, _nearFleet);
        for (let i = 0; i < n; i++) {
          const v = _nearFleet[i];
          if (v.alive && v.body && v.body.handle === b.handle) {
            m.fleet = v;
            break;
          }
        }
        _nearFleet.length = 0;
      }
      b.setBodyType(FIXED, false);
      if (m.fleet) {
        try {
          m.fleet.setAi('none');
        } catch {
          /* optional */
        }
        const d = m.fleet.def as { kind?: string; name?: string; id?: string };
        m.label = String(d.kind ?? 'car').toLowerCase();
      } else if (!sky) m.label = isMe ? 'you' : this.labelOf(b);
      // the visual
      const vis = this.findVisual(b, sky);
      if (vis && vis.visible) {
        m.root = vis;
        this.swap(m, vis, g.kind);
      }
      if (!m.meshes.length) this.crust(m, b, g.kind);
      // brittleness
      const thr = PF.breakForce[g.kind] ?? 60000;
      const nc = b.numColliders();
      for (let k = 0; k < nc; k++) {
        const c = b.collider(k);
        m.cols.push(c.handle);
        m.colFlags.push(c.activeEvents());
        m.colThr.push(c.contactForceEventThreshold());
        c.setActiveEvents(c.activeEvents() | CFE);
        c.setContactForceEventThreshold(thr);
        this.colMap.set(c.handle, m);
      }
      this.bodyMap.set(b.handle, m);
      g.members.push(m);
      this.converted++;
      if (isMe) this.startMeOrbit();
      if (g.midas) m.hits = Math.max(0, PF.goldHits - 1);
      return true;
    } catch (err) {
      reportError('[petrify] convert failed', err);
      return false;
    }
  }

  private labelOf(b: RAPIER_T.RigidBody): string {
    const ctx = this.ctx;
    for (const pc of ctx.breakup.pieces) if (pc.body.handle === b.handle) return 'wreck';
    const tag = b.numColliders() > 0 ? ctx.physics.tagOf(b.collider(0).handle) : null;
    const k = tag?.kind as string | undefined;
    if (k === 'parkedCar') return 'car';
    if (k === 'wreck') return 'wreck';
    if (k === 'npc') return 'person';
    if (k === 'debris') return 'piece';
    const m = b.mass();
    return m > 8000 ? 'giant' : m > 700 ? 'car' : m > 60 ? 'crate' : 'piece';
  }

  /** The visual of a body: sky plane, wreck piece, G04 spawn, budget-tracked mesh, or a top-level scene object on its pose. */
  private findVisual(body: RAPIER_T.RigidBody, sky: SkyPlane | null): THREE.Object3D | null {
    const ctx = this.ctx;
    if (sky) return sky.visual.root;
    for (const pc of ctx.breakup.pieces) if (pc.body.handle === body.handle) return pc.object;
    const sp = ctx.features.spawn;
    if (sp?.sizeHandle) {
      for (let i = 0; i < body.numColliders(); i++) {
        const h = sp.sizeHandle(body.collider(i).handle);
        const o = h?.object();
        if (o) return o;
      }
    }
    const mm = ctx.physicsBudget.meshOf?.(body) ?? null;
    if (mm) return mm;
    const t = body.translation(_t);
    const r = body.rotation(_r);
    let best: THREE.Object3D | null = null;
    let bestD = 0.8 * 0.8;
    for (const c of ctx.engine.scene.children) {
      if (!c.visible || (c as THREE.InstancedMesh).isInstancedMesh || (c as THREE.Points).isPoints || (c as THREE.Light).isLight || (c as THREE.Camera).isCamera) continue;
      if (c.userData.owner === 'petrify') continue;
      const dx = c.position.x - t.x, dy = c.position.y - t.y, dz = c.position.z - t.z;
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 >= bestD) continue;
      const q = c.quaternion;
      if (Math.abs(q.x * r.x + q.y * r.y + q.z * r.z + q.w * r.w) < 0.96) continue;
      best = c;
      bestD = d2;
    }
    return best;
  }

  private swap(m: Member, root: THREE.Object3D, kind: PetMat): void {
    const mat = petMaterial(kind);
    root.traverseVisible((o) => {
      const mesh = o as THREE.Mesh;
      if (!mesh.isMesh || (mesh as unknown as THREE.InstancedMesh).isInstancedMesh || (mesh as unknown as THREE.SkinnedMesh).isSkinnedMesh) return;
      if (!mesh.geometry?.getAttribute('position')) return;
      m.meshes.push(mesh);
      m.orig.push(mesh.material);
      mesh.material = mat;
    });
  }

  /** No mesh of its own (instanced visuals): a crust around it (fleet instancing geometry, else the collider shapes). */
  private crust(m: Member, b: RAPIER_T.RigidBody, kind: PetMat): void {
    const ctx = this.ctx;
    let geo: THREE.BufferGeometry | null = null;
    let scale = 1.03;
    if (m.fleet) {
      const fleet = ctx.fleet ?? ctx.features.fleet;
      geo = fleet?.instancingGeometry((m.fleet.def as { id: string }).id) ?? null;
      const s = (m.fleet as unknown as { scale?: number }).scale;
      if (typeof s === 'number' && s > 0) scale *= s;
      m.crustOwned = false;
    }
    if (!geo) {
      geo = colliderGeometry(b);
      m.crustOwned = !!geo;
      scale = 1.02;
    }
    if (!geo) return;
    const mesh = new THREE.Mesh(geo, petMaterial(kind));
    const t = b.translation(_t);
    const r = b.rotation(_r);
    mesh.position.set(t.x, t.y, t.z);
    mesh.quaternion.set(r.x, r.y, r.z, r.w);
    mesh.scale.setScalar(scale);
    mesh.castShadow = kind !== 'glass';
    mesh.receiveShadow = true;
    mesh.name = 'petrify.crust';
    mesh.userData.owner = 'petrify';
    ctx.engine.scene.add(mesh);
    m.crust = mesh;
  }

  private dropCrust(m: Member): void {
    const c = m.crust;
    if (!c) return;
    c.removeFromParent();
    if (m.crustOwned) c.geometry.dispose();
    m.crust = null;
  }

  private restoreMeshes(m: Member): void {
    for (let i = 0; i < m.meshes.length; i++) m.meshes[i].material = m.orig[i];
    m.meshes.length = 0;
    m.orig.length = 0;
  }

  private restoreCols(m: Member): void {
    const w = this.ctx.physics.world;
    for (let i = 0; i < m.cols.length; i++) {
      const h = m.cols[i];
      this.colMap.delete(h);
      const c = w.getCollider(h);
      if (!c) continue;
      try {
        c.setActiveEvents(m.colFlags[i]);
        c.setContactForceEventThreshold(m.colThr[i]);
      } catch {
        /* gone */
      }
    }
    m.cols.length = 0;
  }

  private registerFireCols(_g: Group): void {
    /* fireball colliders are looked up through FrozenFires.byCollider */
  }

  // ─────────────────────────────── merge (ctx.tasks) ───────────────────────────────
  private maybeMerge(g: Group): void {
    if (g.merged || g.job || g.midas || g.thawT >= 0 || !g.done || this.clock < g.mergeAt) return;
    const items: { mesh: THREE.Mesh; m: Member }[] = [];
    for (const m of g.members) {
      if (m.gone || m.me || m.sky >= 0) continue; // sky planes keep their own visual (impostors far away)
      for (const mesh of m.meshes) items.push({ mesh, m });
      if (m.crust) items.push({ mesh: m.crust, m });
    }
    if (items.length <= PF.mergeMin) {
      g.mergeAt = Infinity;
      return;
    }
    let total = 0;
    for (const it of items) total += it.mesh.geometry.getAttribute('position').count;
    if (total > PF.mergeMaxVerts) {
      g.mergeAt = Infinity;
      return;
    }
    g.job = { items, i: 0, total, pos: null, nor: null, idx: null, v: 0, ix: 0, cx: g.x, cy: g.y, cz: g.z };
    const job = g.job;
    this.ctx.tasks.enqueue('petrify', () => this.mergeStep(g, job));
  }

  /** One slice of a merge. false = call again. */
  private mergeStep(g: Group, job: MergeJob): boolean {
    if (g.job !== job || g.thawT >= 0 || !this.list.includes(g)) return true;
    const t0 = performance.now();
    if (!job.pos) {
      let ni = 0;
      for (const it of job.items) {
        const geo = it.mesh.geometry;
        ni += geo.index ? geo.index.count : geo.getAttribute('position').count;
      }
      job.pos = new Float32Array(job.total * 3);
      job.nor = new Float32Array(job.total * 3);
      job.idx = new Uint32Array(ni);
      return false;
    }
    const pos = job.pos!, nor = job.nor!, idx = job.idx!;
    while (job.i < job.items.length) {
      const { mesh, m } = job.items[job.i++];
      const geo = mesh.geometry;
      const P = geo.getAttribute('position');
      const N = geo.getAttribute('normal');
      mesh.updateWorldMatrix(true, false);
      const mw = mesh.matrixWorld;
      _n3.getNormalMatrix(mw);
      const e = mw.elements;
      const ne = _n3.elements;
      const base = job.v;
      if (m.vStart < 0) m.vStart = base;
      for (let i = 0; i < P.count; i++) {
        const x = P.getX(i), y = P.getY(i), z = P.getZ(i);
        const o = (base + i) * 3;
        pos[o] = e[0] * x + e[4] * y + e[8] * z + e[12] - job.cx;
        pos[o + 1] = e[1] * x + e[5] * y + e[9] * z + e[13] - job.cy;
        pos[o + 2] = e[2] * x + e[6] * y + e[10] * z + e[14] - job.cz;
        if (N) {
          const nx = N.getX(i), ny = N.getY(i), nz = N.getZ(i);
          let ax = ne[0] * nx + ne[3] * ny + ne[6] * nz;
          let ay = ne[1] * nx + ne[4] * ny + ne[7] * nz;
          let az = ne[2] * nx + ne[5] * ny + ne[8] * nz;
          const l = Math.sqrt(ax * ax + ay * ay + az * az) || 1;
          ax /= l;
          ay /= l;
          az /= l;
          nor[o] = ax;
          nor[o + 1] = ay;
          nor[o + 2] = az;
        } else nor[o + 1] = 1;
      }
      const I = geo.index;
      if (I) for (let i = 0; i < I.count; i++) idx[job.ix++] = base + I.getX(i);
      else for (let i = 0; i < P.count; i++) idx[job.ix++] = base + i;
      job.v += P.count;
      m.vCount = job.v - m.vStart;
      if (performance.now() - t0 > 1.6) return false;
    }
    // done: one mesh, the originals hidden
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
    geo.setIndex(new THREE.BufferAttribute(idx, 1));
    geo.computeBoundingSphere();
    const mesh = new THREE.Mesh(geo, petMaterial(g.kind));
    // the centre moved with the origin like the vertices' sources: place at the CURRENT centre (shifted with the group)
    mesh.position.set(job.cx, job.cy, job.cz);
    mesh.castShadow = g.kind !== 'glass';
    mesh.receiveShadow = true;
    mesh.name = 'petrify.statue';
    mesh.userData.owner = 'petrify';
    this.ctx.engine.scene.add(mesh);
    g.merged = mesh;
    g.job = null;
    for (const m of g.members) {
      if (m.vStart < 0) continue;
      if (m.gone) {
        this.collapse(g, m);
        continue;
      }
      for (const ms of m.meshes) ms.material = this.hidden;
      this.dropCrust(m);
    }
    return true;
  }

  /** Hide one member inside a merged statue: its vertices collapse onto its first one. */
  private collapse(g: Group, m: Member): void {
    const mesh = g.merged;
    if (!mesh || m.vStart < 0 || m.vCount <= 0) return;
    const P = mesh.geometry.getAttribute('position') as THREE.BufferAttribute;
    const a = P.array as Float32Array;
    const o = m.vStart * 3;
    const x = a[o], y = a[o + 1], z = a[o + 2];
    for (let i = 1; i < m.vCount; i++) {
      const k = o + i * 3;
      a[k] = x;
      a[k + 1] = y;
      a[k + 2] = z;
    }
    addUpdateRange(P, o, m.vCount * 3);
    P.needsUpdate = true;
    m.vCount = 0;
  }

  // ─────────────────────────────── shatter ───────────────────────────────
  private queueShatter(m: Member | null, s: Sculpture | null, delay: number, dx: number, dy: number, dz: number, push: number): void {
    if (m && m.gone) return;
    for (const q of this.queue) if ((m && q.m === m) || (s && q.s === s)) return;
    this.queue.push({ m, s, at: this.clock + delay, dx, dy, dz, push });
  }

  private stepQueue(): void {
    if (!this.queue.length) return;
    let cracks = 0;
    let real = this.phone ? PF.realPerBurstPhone : this.low ? PF.realPerBurstLow : PF.realPerBurst;
    for (let i = 0; i < this.queue.length; i++) {
      const q = this.queue[i];
      if (q.at > this.clock) continue;
      if (cracks >= PF.crackPerFrame + 6) break;
      this.queue.splice(i--, 1);
      cracks++;
      if (q.m) real -= this.shatterMember(q.m, q.dx, q.dy, q.dz, q.push, Math.max(0, real));
      else if (q.s) real -= this.shatterFire(q.s, Math.max(0, real));
    }
  }

  /** Shatter one statue member now. Returns the real bodies used. */
  private shatterMember(m: Member, dx: number, dy: number, dz: number, push: number, real: number): number {
    if (m.gone) return 0;
    const ctx = this.ctx;
    const g = m.group;
    if (m.me) {
      // you: the crust bursts off, you go on
      this.thawMember(m, false);
      this.burstOf(m, g.kind, 0.4, 0, dx, dy, dz, push);
      return 0;
    }
    m.gone = true;
    this.shattered++;
    const used = this.burstOf(m, g.kind, 1, real, dx, dy, dz, push);
    // hide
    if (g.merged && m.vStart >= 0) this.collapse(g, m);
    for (const ms of m.meshes) ms.material = this.hidden;
    this.dropCrust(m);
    this.restoreCols(m);
    this.bodyMap.delete(m.h);
    // the body goes: through its owner when one is known, else disabled
    const w = ctx.physics.world;
    const b = w.getRigidBody(m.h);
    if (b) this.removeBody(m, b);
    // neighbours crack (dominoes)
    for (const o of this.list) {
      for (const n of o.members) {
        if (n.gone || n === m || n.me) continue;
        const d = Math.sqrt((n.x - m.x) ** 2 + (n.y - m.y) ** 2 + (n.z - m.z) ** 2) - n.r - m.r;
        if (d > PF.crackGap) continue;
        if (Math.random() > PF.crackChance) continue;
        this.queueShatter(n, null, 0.05 + Math.random() * 0.12, n.x - m.x, n.y - m.y + 0.3, n.z - m.z, 4 + Math.random() * 4);
      }
    }
    if (!this.liveMembers(g) && !g.fires.length && !g.people && !g.animals) this.removeGroup(g);
    else if (g.done && g.plaque >= 0 && (this.shattered & 3) === 0) this.retitle(g);
    return used;
  }

  private removeBody(m: Member, b: RAPIER_T.RigidBody): void {
    const ctx = this.ctx;
    // sky planes: hand back and mark them hit (they fall as wrecks, hidden by the hidden material: shards fly)
    if (m.sky >= 0) {
      const st = ctx.skyTraffic;
      const p = st?.byId(m.sky) ?? null;
      try {
        if (p && p.ctrl === this.holdSky) st!.control(m.sky, null);
      } catch {
        /* gone */
      }
      m.sky = -1;
    }
    for (const d of scalables()) {
      try {
        const h = d.match(b, ctx, -1);
        if (h && d.despawn) {
          d.despawn(h);
          return;
        }
      } catch {
        /* next */
      }
    }
    if (m.fleet && m.fleet.alive) {
      try {
        m.fleet.despawn();
        return;
      } catch {
        /* fall through */
      }
    }
    try {
      b.setEnabled(false);
    } catch {
      /* gone */
    }
  }

  /** Throw the shards of a member (k = share of the full count). Returns the real bodies used. */
  private burstOf(m: Member, kind: PetMat, k: number, real: number, dx: number, dy: number, dz: number, push: number): number {
    const ctx = this.ctx;
    const g = this.groundAt(m.x, m.z);
    const size = Math.min(12, m.r);
    const qk = this.phone ? 0.35 : this.low ? 0.6 : 1;
    const count = Math.round(THREE.MathUtils.clamp(PF.shardsPer * Math.sqrt(size) * k * qk, 10, 500));
    const l = Math.sqrt(dx * dx + dy * dy + dz * dz);
    const p = Math.max(3, push);
    const used = Math.min(real, Math.round(real * k));
    this.shards.burst({
      kind,
      x: m.x,
      y: m.y,
      z: m.z,
      r: size,
      vx: m.lvx + (l > 0 ? (dx / l) * p : 0),
      vy: m.lvy + (l > 0 ? (dy / l) * p : 0),
      vz: m.lvz + (l > 0 ? (dz / l) * p : 0),
      push: p * 0.6 + (kind === 'glass' ? 6 : kind === 'gold' ? 4 : 3),
      count,
      real: used,
      ground: g,
    });
    _a.set(m.x, m.y, m.z);
    try {
      if (kind === 'marble') ctx.fx.dust(_a, Math.min(3, 0.6 + size * 0.25), 0xe9e2d6);
      else if (kind === 'ice') ctx.fx.mist?.(_a, _b.set(0, 1, 0), Math.min(20, 2 + size));
      else if (kind === 'glass') ctx.fx.glassShards(_a, Math.min(60, 10 + size * 6));
      else ctx.fx.sparks(_a, _b.set(0, 1, 0), Math.min(3, 0.8 + size * 0.2));
    } catch {
      /* fx optional */
    }
    const cam = ctx.engine.camera.getWorldPosition(_c);
    const dist = Math.sqrt((cam.x - m.x) ** 2 + (cam.y - m.y) ** 2 + (cam.z - m.z) ** 2);
    this.sound.shatter(kind, Math.min(1, size / 8), dist);
    if (size >= 6 && dist < 2500) {
      ctx.events.emit('bigMoment', { position: _a.set(m.x, m.y, m.z), score: Math.min(3, 0.8 + size / 10), kind: 'petrify', radius: Math.max(15, size * 3) });
    }
    return used;
  }

  private shatterFire(s: Sculpture, real: number): number {
    const g = this.groupById(s.group);
    this.fires.remove(s);
    if (g) {
      const i = g.fires.indexOf(s);
      if (i >= 0) g.fires.splice(i, 1);
    }
    const n = Math.round(THREE.MathUtils.clamp(PF.shardsPer * Math.sqrt(s.r) * (this.phone ? 0.35 : this.low ? 0.6 : 1), 20, 600));
    const ground = this.groundAt(s.x, s.z);
    this.shards.burst({ kind: s.kind, x: s.x, y: s.y, z: s.z, r: s.r, vx: 0, vy: 0, vz: 0, push: 8 + s.r * 0.3, count: n, real: Math.min(real, 8), ground, tint: 0xffa040 });
    const cam = this.ctx.engine.camera.getWorldPosition(_c);
    const dist = Math.sqrt((cam.x - s.x) ** 2 + (cam.y - s.y) ** 2 + (cam.z - s.z) ** 2);
    this.sound.shatter(s.kind, Math.min(1, s.r / 15), dist);
    this.ctx.events.emit('bigMoment', { position: _a.set(s.x, s.y, s.z), score: Math.min(3, 1 + s.r / 20), kind: 'petrify', radius: s.r * 2 });
    if (g && !this.liveMembers(g) && !g.fires.length && !g.people && !g.animals) this.removeGroup(g);
    return Math.min(real, 8);
  }

  private shatterGroup(g: Group, now: boolean): number {
    let n = g.people + g.animals;
    this.releaseCreatures(g, 9);
    for (const m of g.members) {
      if (m.gone) continue;
      n++;
      if (now) this.shatterMember(m, m.x - g.x, 1, m.z - g.z, 6, 2);
      else this.queueShatter(m, null, Math.random() * 0.25, m.x - g.x, m.y - g.y + 1, m.z - g.z, 6);
    }
    for (const f of [...g.fires]) {
      n++;
      if (now) this.shatterFire(f, 0);
      else this.queueShatter(null, f, Math.random() * 0.2, 0, 1, 0, 6);
    }
    return n;
  }

  shatter(id: number | 'all' | 'nearest'): string {
    const pick = this.pick(id);
    if (!pick.length) return typeof id === 'number' ? `error: no statue #${id}` : 'error: no statue';
    let n = 0;
    for (const g of pick) n += this.shatterGroup(g, false);
    return `💥 shattering ${pick.length === 1 ? `statue #${pick[0].id}` : `${pick.length} statues`} (${n} piece${n === 1 ? '' : 's'})`;
  }

  private pick(id: number | 'all' | 'nearest'): Group[] {
    if (id === 'all') return [...this.list];
    if (id === 'nearest') {
      const p = this.ctx.engine.camera.getWorldPosition(_c);
      let best: Group | null = null;
      let bd = Infinity;
      for (const g of this.list) {
        const d = (g.x - p.x) ** 2 + (g.y - p.y) ** 2 + (g.z - p.z) ** 2;
        if (d < bd) {
          bd = d;
          best = g;
        }
      }
      return best ? [best] : [];
    }
    const g = this.groupById(id);
    return g ? [g] : [];
  }

  private groupById(id: number): Group | null {
    for (const g of this.list) if (g.id === id) return g;
    return null;
  }

  // ─────────────────────────────── thaw ───────────────────────────────
  thaw(id: number | 'all' | 'nearest'): string {
    const pick = this.pick(id).filter((g) => g.thawT < 0);
    if (!pick.length) return typeof id === 'number' ? `error: no statue #${id}` : 'error: no statue to thaw';
    for (const g of pick) this.startThaw(g);
    this.sound.thaw();
    return `🔥 thawing ${pick.length === 1 ? `statue #${pick[0].id}` : `${pick.length} statues`}: everything resumes`;
  }

  private startThaw(g: Group): void {
    g.thawT = 0;
    g.job = null;
    const cm = crackMaterial(g.kind);
    if (g.merged) g.merged.material = cm;
    for (const m of g.members) {
      if (m.gone) continue;
      if (!g.merged) for (const ms of m.meshes) ms.material = cm;
      if (m.crust) m.crust.material = cm;
    }
    CRACK[g.kind].value = 0;
  }

  private stepThaws(realDt: number): void {
    for (let k = this.list.length - 1; k >= 0; k--) {
      const g = this.list[k];
      if (g.thawT < 0) continue;
      g.thawT += realDt;
      CRACK[g.kind].value = Math.min(1, g.thawT / Math.max(0.05, PF.thawCrack));
      if (g.thawT >= PF.thawCrack) this.finishThaw(g);
    }
  }

  private finishThaw(g: Group): void {
    const ctx = this.ctx;
    for (const m of g.members) {
      if (m.gone) continue;
      this.thawMember(m, true);
    }
    // frozen fireballs go off: a held blast
    for (const s of g.fires) {
      this.fires.remove(s);
      _a.set(s.x, s.y, s.z);
      try {
        const fx = ctx.fx as unknown as { blast?: (o: { position: THREE.Vector3; radius?: number; fireball?: number; source?: string }) => unknown };
        if (typeof fx.blast === 'function') fx.blast({ position: _a, radius: s.reach, fireball: Math.max(2, s.r / 1.3), source: 'petrify' });
        else if (ctx.fx.explosionEx) ctx.fx.explosionEx({ position: _a, radius: s.r, kind: 'secondary' });
        else ctx.events.emit('explosion', { position: _a, radius: s.reach, force: 1.5 });
      } catch (err) {
        reportError('[petrify] thaw blast failed', err);
      }
    }
    g.fires.length = 0;
    this.releaseCreatures(g, 0);
    this.removeGroup(g);
  }

  /** One member back to life (crust = a peel of shards). */
  private thawMember(m: Member, peel: boolean): void {
    if (m.gone) return;
    const ctx = this.ctx;
    m.gone = true;
    const g = m.group;
    this.restoreMeshes(m);
    if (g.merged && m.vStart >= 0 && g.thawT < 0) this.collapse(g, m);
    this.dropCrust(m);
    this.restoreCols(m);
    this.bodyMap.delete(m.h);
    if (m.me) this.endMeOrbit();
    if (peel) this.burstOf(m, g.kind, 0.18, 0, 0, 1, 0, 2);
    if (m.sky >= 0) {
      const st = ctx.skyTraffic;
      const p = st?.byId(m.sky) ?? null;
      try {
        if (p && p.ctrl === this.holdSky) st!.control(m.sky, null);
      } catch {
        /* gone */
      }
      m.sky = -1;
    }
    const b = ctx.physics.world.getRigidBody(m.h);
    if (!b) return;
    try {
      if (b.bodyType() === FIXED) b.setBodyType(m.type === FIXED ? DYNAMIC : m.type, true);
      const k = PF.thawKeep;
      _v.x = m.lvx * k;
      _v.y = m.lvy * k;
      _v.z = m.lvz * k;
      b.setLinvel(_v, true);
      _v2.x = m.avx * k;
      _v2.y = m.avy * k;
      _v2.z = m.avz * k;
      b.setAngvel(_v2, true);
      b.wakeUp();
    } catch (err) {
      reportError('[petrify] thaw failed', err);
    }
  }

  private thawMe(peel: boolean): void {
    for (const g of this.list) {
      for (const m of g.members) if (m.me && !m.gone) this.thawMember(m, peel);
    }
  }

  private removeGroup(g: Group): void {
    const i = this.list.indexOf(g);
    if (i >= 0) this.list.splice(i, 1);
    if (this.midasGroup === g) this.midasGroup = null;
    for (const m of g.members) {
      if (m.gone) continue;
      // removed while still standing (cleanup / cap): quietly back to what it was
      this.thawMember(m, false);
    }
    this.releaseCreatures(g, 0);
    for (const s of g.fires) this.fires.remove(s);
    g.fires.length = 0;
    if (g.merged) {
      g.merged.removeFromParent();
      g.merged.geometry.dispose();
      g.merged = null;
    }
    g.job = null;
    for (const p of this.pulses) if (p.group === g) p.next = p.cand.length;
  }

  clear(): string {
    const n = this.list.length;
    this.releaseAll();
    return n ? `🧹 ${n} statue${n === 1 ? '' : 's'} cleared (everything let go)` : 'error: no statue';
  }

  /** Cleanup / dispose: every statue removed (bodies back to their owners), shards gone. */
  releaseAll(): void {
    for (const p of this.pulses) {
      if (p.shell) {
        p.shell.removeFromParent();
        this.shellPool.push(p.shell);
        p.shell = null;
      }
    }
    this.pulses.length = 0;
    while (this.list.length) this.removeGroup(this.list[this.list.length - 1]);
    this.queue.length = 0;
    this.fires.clear();
    this.shards.clear();
    this.ctx.tasks.cancel('petrify');
  }

  // ─────────────────────────────── events ───────────────────────────────
  private onContact(h1: number, h2: number, force: number, dx: number, dy: number, dz: number): void {
    let m = this.colMap.get(h1);
    let other = h2;
    if (!m) {
      m = this.colMap.get(h2);
      other = h1;
    }
    if (m) {
      if (m.gone || this.colMap.has(other)) return;
      const thr = PF.breakForce[m.group.kind] ?? 60000;
      if (!(force >= thr)) return;
      this.hitMember(m, dx, dy, dz, Math.min(20, force / Math.max(500, m.mass) / 6));
      return;
    }
    // frozen fireballs
    if (this.fires.list.length) {
      const s = this.fires.byCollider(h1) ?? this.fires.byCollider(h2);
      if (s && force >= (PF.breakForce[s.kind] ?? 60000)) {
        this.queueShatter(null, s, 0, 0, 0, 0, 0);
        return;
      }
    }
    // Midas: your vehicle touched something
    if (this.midas && this.midasCols.length) {
      let mine = -1;
      if (this.midasCols.includes(h1)) mine = h2;
      else if (this.midasCols.includes(h2)) mine = h1;
      if (mine >= 0 && !this.midasQ.includes(mine)) this.midasQ.push(mine);
    }
  }

  private hitMember(m: Member, dx: number, dy: number, dz: number, push: number): void {
    if (m.group.kind === 'gold' && !m.me) {
      m.hits++;
      if (m.hits < PF.goldHits) {
        this.sound.dent();
        try {
          this.ctx.fx.sparks(_a.set(m.x, m.y + m.r * 0.5, m.z), _b.set(dx, dy, dz).normalize(), 1.5);
        } catch {
          /* fx optional */
        }
        return;
      }
    }
    this.queueShatter(m, null, 0, dx, dy, dz, push);
  }

  private onBlast(p: THREE.Vector3, radius: number, force: number): void {
    if (!p || !Number.isFinite(p.x + p.y + p.z)) return;
    const R = Math.max(2, radius || 0);
    this.fires.record(p, R / 2.5, R);
    if (!this.colMap.size && !this.fires.list.length) return;
    const push = THREE.MathUtils.clamp((force || 1) * 10, 4, 40);
    for (const g of this.list) {
      if (g.thawT >= 0) continue;
      const gd = Math.sqrt((g.x - p.x) ** 2 + (g.y - p.y) ** 2 + (g.z - p.z) ** 2);
      if (gd > R + g.r + 40) continue;
      for (const m of g.members) {
        if (m.gone) continue;
        const d = Math.sqrt((m.x - p.x) ** 2 + (m.y - p.y) ** 2 + (m.z - p.z) ** 2);
        if (d - m.r > R) continue;
        this.queueShatter(m, null, (d / Math.max(1, R)) * 0.12, m.x - p.x, m.y - p.y + 0.5, m.z - p.z, push * (1 - Math.min(0.8, d / R)));
      }
      for (const s of g.fires) {
        const d = Math.sqrt((s.x - p.x) ** 2 + (s.y - p.y) ** 2 + (s.z - p.z) ** 2);
        if (d - s.r > R) continue;
        this.queueShatter(null, s, 0.05, 0, 0, 0, 0);
      }
    }
  }

  private onDamage(input: Readonly<DamageInput>): void {
    if (!input || !this.colMap.size) return;
    const k = input.kind;
    if (k === 'explosion' || k === 'fire' || k === 'flood' || k === 'lava') return;
    if (input.collider === undefined) return;
    const m = this.colMap.get(input.collider);
    if (!m || m.gone) return;
    const d = input.dir ?? input.velocity ?? null;
    this.hitMember(m, d?.x ?? 0, d?.y ?? 0.3, d?.z ?? 0, 6);
  }

  private onDestroyed(p: THREE.Vector3, size: number): void {
    if (!p || !this.colMap.size) return;
    const R = Math.max(2, (size || 4) * 0.6);
    for (const g of this.list) {
      for (const m of g.members) {
        if (m.gone) continue;
        const d = Math.sqrt((m.x - p.x) ** 2 + (m.y - p.y) ** 2 + (m.z - p.z) ** 2);
        if (d - m.r <= R) this.queueShatter(m, null, 0.08, m.x - p.x, 1, m.z - p.z, 5);
      }
    }
  }

  // ─────────────────────────────── Midas ───────────────────────────────
  private midasArm(): void {
    const b = this.midas ? playerBody(this.ctx) : null;
    const h = b ? b.handle : NaN;
    if (h === this.midasBody || (h !== h && this.midasBody !== this.midasBody)) return;
    // restore the previous body's colliders
    const w = this.ctx.physics.world;
    for (let i = 0; i < this.midasCols.length; i++) {
      const c = w.getCollider(this.midasCols[i]);
      if (!c) continue;
      try {
        c.setActiveEvents(this.midasFlags[i]);
        c.setContactForceEventThreshold(this.midasThr[i]);
      } catch {
        /* gone */
      }
    }
    this.midasCols.length = 0;
    this.midasFlags.length = 0;
    this.midasThr.length = 0;
    this.midasBody = h;
    if (!b) return;
    const thr = Math.max(30000, b.mass() * 9.81 * 3);
    for (let k = 0; k < b.numColliders(); k++) {
      const c = b.collider(k);
      this.midasCols.push(c.handle);
      this.midasFlags.push(c.activeEvents());
      this.midasThr.push(c.contactForceEventThreshold());
      if ((c.activeEvents() & CFE) === 0) {
        c.setActiveEvents(c.activeEvents() | CFE);
        c.setContactForceEventThreshold(thr);
      }
    }
  }

  private stepMidas(): void {
    this.midasArm();
    if (!this.midasQ.length) return;
    const ctx = this.ctx;
    const w = ctx.physics.world;
    const me = playerBody(ctx);
    while (this.midasQ.length) {
      const ch = this.midasQ.shift()!;
      if (this.clock - this.midasT < 1 / Math.max(0.1, PF.midasRate)) continue;
      const b = w.getCollider(ch)?.parent();
      if (!b || !me || !b.isDynamic() || this.bodyMap.has(b.handle)) continue;
      const v1 = me.linvel(_v);
      const v2 = b.linvel(_v2);
      const rel = Math.sqrt((v1.x - v2.x) ** 2 + (v1.y - v2.y) ** 2 + (v1.z - v2.z) ** 2);
      if (rel < PF.midasSpeed) continue;
      const kind: PetMat = this.midasChosen ? this.material : 'gold';
      let g = this.midasGroup;
      const t = b.translation(_t);
      if (!g || g.kind !== kind || this.clock - g.born > 30 || Math.sqrt((g.x - t.x) ** 2 + (g.z - t.z) ** 2) > 250 || g.thawT >= 0 || !this.list.includes(g)) {
        g = this.newGroup(_a.set(t.x, t.y, t.z), 20, kind, true);
        g.done = true;
        this.midasGroup = g;
      }
      if (this.convert(b, g, false)) {
        this.midasT = this.clock;
        this.sound.midas();
        ctx.fx.flash?.(t.x, t.y, t.z, 3000, 8, 40);
        this.retitle(g);
      }
    }
  }

  /** The material was picked on purpose after Midas came on (else Midas = gold). */
  midasChosen = false;

  // ─────────────────────────────── origin ───────────────────────────────
  private shift(dx: number, dz: number): void {
    for (const g of this.list) {
      g.x -= dx;
      g.z -= dz;
      g.cx -= dx;
      g.cz -= dz;
      if (g.job) {
        g.job.cx -= dx;
        g.job.cz -= dz;
      }
      for (const m of g.members) {
        m.x -= dx;
        m.z -= dz;
      }
    }
    for (const p of this.pulses) {
      p.x -= dx;
      p.z -= dz;
    }
    this.shards.shift(dx, dz);
    this.fires.shift(dx, dz);
  }

  private groundAt(x: number, z: number): number {
    try {
      const g = this.ctx.world.groundHeightAt(x, z);
      return Number.isFinite(g) ? g : 0;
    } catch {
      return 0;
    }
  }

  // ─────────────────────────────── input ───────────────────────────────
  private wheel(e: WheelEvent): void {
    if (!this.ctx.input.isKeyDown('F6')) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    this.toast(this.cycleRadius(e.deltaY < 0 ? 1 : -1));
    this.keyT = Math.max(this.keyT, 0.3); // a wheel turn makes it a hold
  }

  /** Release of the aim (key or pad): a quick tap on a statue thaws it, else petrify at the crosshair. */
  private release(t: number): void {
    const hit = this.aim(_p);
    if (t < 0.25 && hit === hit) {
      const m = this.colMap.get(hit);
      const s = m ? null : this.fires.byCollider(hit);
      const gid = m ? m.group.id : s ? s.group : -1;
      if (gid >= 0) {
        this.toast(this.thaw(gid));
        return;
      }
    }
    this.toast(this.pulse(_p.clone(), this.radius, this.material));
  }

  private input(realDt: number): void {
    const inp = this.ctx.input;
    if (inp.pressed(PULSE_ACTION)) {
      this.keyDown = true;
      this.keyT = 0;
      this.keyUsed = false;
      if (inp.isKeyDown('ControlLeft') || inp.isKeyDown('ControlRight')) {
        this.keyUsed = true;
        this.midasChosen = true;
        this.toast(this.cycleMaterial(1));
      } else if (inp.isKeyDown('ShiftLeft') || inp.isKeyDown('ShiftRight')) {
        this.keyUsed = true;
        this.toast(this.around());
      }
    }
    if (this.keyDown) {
      if (inp.held(PULSE_ACTION)) this.keyT += realDt;
      else {
        this.keyDown = false;
        if (!this.keyUsed) this.release(this.keyT);
      }
    }
    // pad: View + RB while petrify is the god power used last
    const g = this.ctx.features.god;
    const mine = !!g && g.power === 'petrify';
    const held = mine && inp.held(POWER_ACTION);
    if (held) {
      if (!this.padDown) {
        this.padDown = true;
        this.padT = 0;
        this.padUsed = false;
        this.padPrev = 0xffff; // edges only after the chord
      }
      this.padT += realDt;
      const pad = firstPad();
      if (pad) {
        const b = pad.buttons;
        const bits = (b[12]?.pressed ? 1 : 0) | (b[13]?.pressed ? 2 : 0) | (b[14]?.pressed ? 4 : 0) | (b[15]?.pressed ? 8 : 0) | ((b[6]?.value ?? 0) > 0.5 ? 16 : 0);
        const edge = bits & ~this.padPrev;
        this.padPrev = this.padPrev === 0xffff ? bits : bits;
        if (edge & 1) this.toast(this.cycleRadius(1));
        if (edge & 2) this.toast(this.cycleRadius(-1));
        if (edge & 4) this.toast(this.cycleMaterial(-1));
        if (edge & 8) this.toast(this.cycleMaterial(1));
        if (edge & 16 && !this.padUsed) {
          this.padUsed = true;
          this.toast(this.around());
        }
        if (edge & 15) this.padT = Math.max(this.padT, 0.3);
      }
    } else if (this.padDown) {
      this.padDown = false;
      if (!this.padUsed) this.release(this.padT);
    }
  }

  // ─────────────────────────────── frame ───────────────────────────────
  update(dt: number): void {
    const ctx = this.ctx;
    const realDt = ctx.engine.realDt;
    this.clock += realDt;
    this.input(realDt);
    this.stepPulses(realDt);
    this.stepQueue();
    this.stepThaws(realDt);
    this.stepMidas();
    this.fires.tick(dt);
    this.shards.update(dt);
    if (this.stopT >= 0) this.stopT -= realDt;
    // "me too": any input thaws you
    if (this.bodyMapHasMe()) {
      const s = ctx.input.state as unknown as Record<string, number>;
      const any = Math.abs(s.throttle || 0) + Math.abs(s.brake || 0) + Math.abs(s.steer || 0) + Math.abs(s.pitch || 0) + Math.abs(s.roll || 0) + Math.abs(s.moveX || 0) + Math.abs(s.moveY || 0);
      if (any > 0.2) this.thawMe(true);
    }
    // merges, validation, sky pins (2 Hz)
    this.validateT -= realDt;
    if (this.validateT <= 0) {
      this.validateT = 0.5;
      this.validate();
    }
    for (const g of this.list) this.maybeMerge(g);
    this.render();
    this.chipUpdate(realDt);
  }

  private bodyMapHasMe(): boolean {
    if (!this.bodyMap.size) return false;
    const b = playerBody(this.ctx);
    if (!b) return false;
    const m = this.bodyMap.get(b.handle);
    return !!m && m.me && !m.gone;
  }

  /** Owners that took their body back (type changed / removed): forget them; sky planes re-pinned. */
  private validate(): void {
    const ctx = this.ctx;
    const w = ctx.physics.world;
    for (let k = this.list.length - 1; k >= 0; k--) {
      const g = this.list[k];
      if (g.thawT >= 0) continue;
      for (const m of g.members) {
        if (m.gone) continue;
        const b = w.getRigidBody(m.h);
        if (b && b.bodyType() === FIXED && b.isEnabled()) continue;
        // gone (its owner removed it: a merged copy stays as sculpture) or retaken (type changed: it shows again)
        m.gone = true;
        if (m.me) this.endMeOrbit();
        this.restoreMeshes(m);
        if (b && g.merged && m.vStart >= 0) this.collapse(g, m);
        this.dropCrust(m);
        this.restoreCols(m);
        this.bodyMap.delete(m.h);
      }
      g.pinT -= 0.5;
      if (g.pinT <= 0) {
        g.pinT = 60;
        const st = ctx.skyTraffic;
        if (st) for (const m of g.members) if (!m.gone && m.sky >= 0) st.pin(m.sky, PF.skyPin);
      }
      if (!this.liveMembers(g) && !g.fires.length && !g.people && !g.animals && g.done && !g.merged) this.removeGroup(g);
    }
  }

  private render(): void {
    const ctx = this.ctx;
    // aim preview while F6 / POWER is held
    const aiming = (this.keyDown && !this.keyUsed && this.keyT > 0.12) || (this.padDown && !this.padUsed);
    if (aiming) {
      this.aim(_p);
      this.preview.visible = true;
      this.preview.position.copy(_p);
      this.preview.scale.setScalar(this.radius);
      this.previewMat.uniforms.uAlpha.value = 0.35;
      this.chipT = Math.max(this.chipT, 0.2);
    } else this.preview.visible = false;
    // plaques
    const cam = ctx.engine.camera.getWorldPosition(_c);
    const range = PF.plaqueRange;
    this.plaques.begin();
    for (const g of this.list) {
      if (g.plaque < 0 || !g.done) continue;
      const d2 = (g.x - cam.x) ** 2 + (g.z - cam.z) ** 2;
      if (d2 > range * range) continue;
      this.plaques.put(g.plaque, g.x, g.top + 3, g.z);
    }
    this.plaques.end(range);
  }

  // ─────────────────────────────── chip ───────────────────────────────
  private chipUpdate(realDt: number): void {
    if (this.chipT > 0) this.chipT -= realDt;
    const show = this.chipT > 0;
    if (!show) {
      if (this.chip && this.chip.style.display !== 'none') this.chip.style.display = 'none';
      return;
    }
    if (!this.chip) {
      const el = document.createElement('div');
      el.className = 'feat-petrify-chip fade-cine';
      el.dataset.feature = 'petrify';
      el.style.cssText =
        'position:fixed;left:50%;top:calc(50% + 34px);transform:translateX(-50%);z-index:15;pointer-events:none;' +
        'font:600 13px/1.3 system-ui,sans-serif;color:#fff4e0;background:rgba(44,36,52,.78);border:1px solid rgba(255,207,90,.6);' +
        'border-radius:12px;padding:4px 10px;white-space:nowrap;text-shadow:0 1px 2px #0008';
      document.body.appendChild(el);
      this.chip = el;
    }
    const sig = `${Math.round(this.radius)}|${this.material}|${this.midas ? 1 : 0}`;
    if (sig !== this.chipSig) {
      this.chipSig = sig;
      this.chip.textContent = `${MAT_ICON[this.material]} ${this.material} · ${Math.round(this.radius)} m · wheel = size · Ctrl+F6 = material${this.midas ? ' · ✨ Midas' : ''}`;
    }
    if (this.chip.style.display === 'none') this.chip.style.display = '';
  }

  json(): unknown {
    return {
      material: this.material,
      radius: Math.round(this.radius),
      midas: this.midas,
      meToo: this.meToo,
      groups: this.groups(),
      shards: this.shards.live,
      realShards: this.shards.real,
      converted: this.converted,
      shattered: this.shattered,
      pulsing: this.pulses.length,
    };
  }

  dispose(): void {
    this.endMeOrbit();
    if (live === this) live = null;
    this.midas = false;
    this.midasArm();
    this.releaseAll();
    for (const f of this.offs) f();
    this.offs.length = 0;
    window.removeEventListener('wheel', this.onWheel, { capture: true });
    window.removeEventListener('keydown', this.onKey, { capture: true });
    this.btn?.remove?.();
    this.preview.removeFromParent();
    for (const s of this.shellPool) s.removeFromParent();
    this.shellGeo.dispose();
    this.previewMat.dispose();
    this.shellMat.dispose();
    this.shards.dispose();
    this.fires.dispose();
    this.plaques.dispose();
    this.chip?.remove();
    this.chip = null;
    this.sound.dispose();
  }
}

// ─────────────────────────────── size ray hook ───────────────────────────────
const _look = new THREE.Matrix4();
const _up = new THREE.Vector3(0, 1, 0);
let live: Petrify | null = null;

/** T2-N10 × T2-N13: the size ray grows / shrinks a whole statue (merged mesh, members, frozen fireballs) about its base. */
registerScalable<unknown>({
  id: 'statue',
  feature: 'petrify',
  order: 5,
  match: (b) => live?.statueOfBody(b) ?? null,
  scaleOf: (g) => (g as { s: number }).s,
  setScale: (g, s, from) => live?.scaleGroup(g as never, s, from) ?? false,
  alive: (g) => live?.groupAlive(g as never) ?? false,
  despawn: (g) => {
    live?.shatter((g as { id: number }).id);
  },
  bodyOf: (g) => live?.groupBody(g as never) ?? null,
  objectOf: (g) => live?.groupObject(g as never) ?? null,
  label: () => 'statue',
  radiusOf: (g) => Math.max(1, (g as { r: number }).r / Math.max(0.01, (g as { s: number }).s)),
  minScale: 0.25,
  maxScale: 12,
  anchored: true,
  heavy: true,
});

// ─────────────────────────────── helpers ───────────────────────────────
function scaleAbout(o: THREE.Object3D | null, px: number, py: number, pz: number, k: number): void {
  if (!o) return;
  o.position.set(px + (o.position.x - px) * k, py + (o.position.y - py) * k, pz + (o.position.z - pz) * k);
  o.scale.multiplyScalar(k);
}

function planeLabel(p: SkyPlane): string {
  const t = String((p as unknown as { type?: string; kind?: string }).type ?? (p as unknown as { kind?: string }).kind ?? 'plane').toLowerCase();
  if (/jumbo|747|a380|heavy/.test(t)) return 'jumbo';
  if (/airliner|737|a320|liner/.test(t)) return 'airliner';
  if (/jet|fighter|viper/.test(t)) return 'jet';
  if (/heli/.test(t)) return 'helicopter';
  return 'plane';
}

function rank(l: string): number {
  return l === 'jumbo' || l === 'airliner' ? 5 : l === 'plane' || l === 'jet' || l === 'helicopter' ? 4 : l === 'you' ? 6 : l === 'bus' || l === 'truck' || l === 'giant' ? 3 : l === 'fireball' ? 2 : 1;
}

function plural(l: string): string {
  if (l === 'bus') return 'buses';
  if (l === 'person') return 'people';
  if (l === 'you') return 'you';
  if (/[^aeiou]y$/.test(l)) return l.slice(0, -1) + 'ies';
  return l + 's';
}

function article(l: string): string {
  if (l === 'you') return 'you';
  return /^[aeiou]/.test(l) ? `an ${l}` : `a ${l}`;
}

function cap(s: string): string {
  return s ? s[0].toUpperCase() + s.slice(1) : s;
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

/** A crust geometry from a body's collider shapes (body frame), or null. */
function colliderGeometry(b: RAPIER_T.RigidBody): THREE.BufferGeometry | null {
  const T = RAPIER.ShapeType;
  const parts: THREE.BufferGeometry[] = [];
  const v = { x: 0, y: 0, z: 0 };
  const q = { x: 0, y: 0, z: 0, w: 1 };
  const n = Math.min(16, b.numColliders());
  for (let i = 0; i < n; i++) {
    const c = b.collider(i);
    let g: THREE.BufferGeometry | null = null;
    try {
      switch (c.shapeType()) {
        case T.Cuboid:
        case T.RoundCuboid: {
          const he = c.halfExtents(v as RAPIER_T.Vector);
          const rr = c.shapeType() === T.RoundCuboid ? c.roundRadius() : 0;
          if (he) g = new THREE.BoxGeometry(2 * (he.x + rr), 2 * (he.y + rr), 2 * (he.z + rr));
          break;
        }
        case T.Ball:
          g = new THREE.IcosahedronGeometry(c.radius(), 1);
          break;
        case T.Capsule:
          g = new THREE.CapsuleGeometry(c.radius(), 2 * c.halfHeight(), 3, 8);
          break;
        case T.Cylinder:
        case T.RoundCylinder:
          g = new THREE.CylinderGeometry(c.radius(), c.radius(), 2 * c.halfHeight(), 12);
          break;
        case T.Cone:
        case T.RoundCone:
          g = new THREE.ConeGeometry(c.radius(), 2 * c.halfHeight(), 12);
          break;
        case T.ConvexPolyhedron:
        case T.RoundConvexPolyhedron: {
          const vs = c.vertices();
          const ix = c.indices();
          if (vs && ix && ix.length >= 3) {
            g = new THREE.BufferGeometry();
            g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(vs), 3));
            g.setIndex(new THREE.BufferAttribute(new Uint32Array(ix), 1));
            g = g.toNonIndexed();
            g.computeVertexNormals();
          }
          break;
        }
        default:
          break;
      }
    } catch {
      g = null;
    }
    if (!g) continue;
    const o = c.translationWrtParent();
    const r = c.rotationWrtParent();
    if (r) g.applyQuaternion(new THREE.Quaternion(r.x, r.y, r.z, r.w));
    if (o) g.translate(o.x, o.y, o.z);
    for (const k of Object.keys(g.attributes)) if (k !== 'position' && k !== 'normal') g.deleteAttribute(k);
    parts.push(g.index ? g.toNonIndexed() : g);
  }
  void q;
  if (!parts.length) return null;
  if (parts.length === 1) return parts[0];
  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  return merged;
}
