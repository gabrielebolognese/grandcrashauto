import * as THREE from 'three';
import { G, groups } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { Handoff } from '../../game/registry';
import { warmMaterials } from '../../core/warm';
import { damageCore } from '../weapons/compat';
import { Hitscan } from '../weapons/Hitscan';
import { weaponAt } from '../weapons/registry';
import type { HitResult, HostKind, TargetKind, WeaponDef, WeaponTarget } from '../weapons/types';
import type { Weapons } from '../weapons/Weapons';
import type { DestructibleHandle } from '../damage/types';
import type { RagdollRayHit } from '../ragdolls/types';
import { HCFG } from './config';
import { formation, formBounds, SHAPES, type ShapeId } from './Formations';
import { Hits } from './Hits';
import { HiveRender } from './Render';
import { HiveSound } from './Sound';
import { DIVE, DOCK, DUEL, FLY, FORM, MODES, STAGE, Swarm, type HiveMode, type SwarmWorld } from './Swarm';
import { HiveTarget, TargetSet, shareOf, type HiveTargetKind } from './Targets';

/**
 * T7-N03 · HIVEMIND: the Hive weapon (X01 def 'hive', every host) and the flocks. The player's Hive (600 drones
 * desktop / 240 phone) + up to 4 hostile hives (240, red). FIRE = release / attack (or lift / throw, or the show
 * finale), hold ALT = PAINT (sweep: up to 12 targets, release = the flock divides across them), wheel / [ ] = mode
 * (Attack · Escort · Lift · Show), 0 recall, 5 formation, 6 split.
 */

declare module '../../core/events' {
  interface GameEvents {
    /** T7-N03: the Hive released / docked / changed mode / attacked (F11, counters). */
    'hivemind.state': { what: 'release' | 'recall' | 'mode' | 'attack' | 'show' | 'hostile' | 'war' | 'intercept' | 'lift' | 'throw'; detail: string };
  }
}

export const HIVE_ID = 'hive';
const ALL_HOSTS: HostKind[] = ['car', 'truck', 'plane', 'jet', 'heli', 'ship', 'foot', 'hero'];
const MODE_LABEL: Record<HiveMode, string> = { attack: 'ATTACK', escort: 'ESCORT', lift: 'LIFT', show: 'SHOW' };
const MODE_ICON: Record<HiveMode, string> = { attack: '🐝', escort: '🛡️', lift: '🪝', show: '✨' };

const RAY_PLAYER = groups(G.ALL, G.WORLD | G.PROP | G.PARKED | G.NPC | G.PLANE | G.DEBRIS);
const RAY_ENEMY = groups(G.ALL, G.WORLD | G.PROP | G.PARKED | G.NPC | G.PLANE | G.DEBRIS | G.PLAYER);
const PAINT_RAY = groups(G.ALL, G.WORLD | G.PROP | G.PARKED | G.NPC | G.PLANE | G.DEBRIS);

const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _d = new THREE.Vector3();
const _rt = { x: 0, y: 0, z: 0 };
const _imp = { x: 0, y: 0, z: 0 };
const _lv = { x: 0, y: 0, z: 0 };
const _av = { x: 0, y: 0, z: 0 };
const _dq: DestructibleHandle[] = [];

interface HostileRec {
  sw: Swarm;
  /** LOCAL point the hive hunts around (follows the player while hunting). */
  readonly home: THREE.Vector3;
  readonly vel: THREE.Vector3;
  waveT: number;
  /** The player as this hive's target, and its targets list (the player, or the buildings it was sent at). */
  readonly me: HiveTarget;
  readonly set: TargetSet;
  hunting: boolean;
  /** The set holds the player target. */
  onMe: boolean;
  t: number;
}

interface InterSlot {
  on: boolean;
  i: number;
  seq: number;
  /** Homing at the player (first in line). */
  threat: boolean;
  /** X01 def index of the round (its name in the kill toast). */
  def: number;
}

export class Hive implements FeatureSystem, SwarmWorld {
  readonly name = 'hivemind';
  readonly player: Swarm;
  readonly hostiles: HostileRec[] = [];
  readonly swarms: Swarm[] = [];
  readonly paint = new TargetSet(16);
  readonly render: HiveRender;
  readonly sound: HiveSound;
  readonly hits: Hits;
  private hs: Hitscan;
  private offs: (() => void)[] = [];
  def: WeaponDef | null = null;
  // ── SwarmWorld ──
  now = 0;
  frame = 0;
  readonly casePos = new THREE.Vector3();
  readonly hostVel = new THREE.Vector3();
  fwdX = 0;
  fwdZ = 1;
  rayCollider = -1;
  private rays = 0;
  private rayTeam = 0;
  // player host (this step)
  private readonly hand: Handoff = { position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true };
  private readonly pCase = new THREE.Vector3();
  private readonly pVel = new THREE.Vector3();
  private pFwdX = 0;
  private pFwdZ = 1;
  private hadCase = false;
  // paint
  painting = false;
  private paintT = 0;
  private xTargets: WeaponTarget[] = [];
  private xTargetsT = 0;
  private pendingAttackT = -1;
  // show
  showWord = '';
  private shapeIdx = 0;
  private finaleT = -1;
  private finaleTarget: HiveTarget | null = null;
  // lift
  private liftH = -1;
  private liftMass = 0;
  private liftStartY = 0;
  private liftWant = 0;
  private thrownH = -1;
  private thrownT = 0;
  private thrownV = 0;
  /** People carried (C03 body ids, steered by the pelvis through ragdolls.pin) and their hang offsets (x, z pairs). */
  private liftRags: number[] = [];
  private ragOff: number[] = [];
  private pendPeopleN = 0;
  private readonly pendPt = new THREE.Vector3();
  private readonly peopleC = new THREE.Vector3();
  private readonly peoplePrev = new THREE.Vector3();
  private readonly rh: RagdollRayHit = { id: -1, point: new THREE.Vector3(), normal: new THREE.Vector3(), distance: 0, owner: null };
  /** People thrown this session. */
  peopleThrown = 0;
  // escort intercepts
  private inter: InterSlot[] = [];
  private interScanT = 0;
  private escortDuelT = 0;
  private threatToastT = -10;
  private killToastT = -10;
  /** Rounds the escort caught (session), of them homing at you. */
  intercepts = 0;
  saves = 0;
  // stats
  attacks = 0;
  private counterStr = '';
  private counterN = -1;
  private warOn = false;
  private realT = 0;
  private simulating = false;

  constructor(private ctx: GameContext) {
    const ps = ctx.quality.current.particleScale ?? 1;
    const n = Math.max(HCFG.phoneDrones, Math.round(HCFG.drones * Math.min(1, Math.max(0.4, ps))));
    this.player = new Swarm(n, 0, true, 1);
    this.swarms.push(this.player);
    this.render = new HiveRender(ctx, 2600);
    this.sound = new HiveSound(ctx);
    this.hits = new Hits(ctx, this.render, this.sound);
    this.hs = new Hitscan(ctx);
    for (let i = 0; i < 12; i++) this.inter.push({ on: false, i: -1, seq: -1, threat: false, def: -1 });
  }

  get weapons(): Weapons | null {
    return (this.ctx.weapons as Weapons | undefined) ?? null;
  }

  get mode(): HiveMode {
    return this.player.mode;
  }

  /** The Hive is the weapon in hand and the player can fire. */
  get armed(): boolean {
    const w = this.weapons;
    return !!w && w.armed && w.current?.id === HIVE_ID;
  }

  // ───────────────────────────── setup ─────────────────────────────
  private makeDef(): WeaponDef {
    return {
      id: HIVE_ID, name: 'Hive', icon: '🐝', hosts: ALL_HOSTS, category: 'launcher',
      fire: { mode: 'semi', rate: 4, spreadRad: 0 }, alt: 'beam', mag: 999, reloadS: 0.1, sound: 'none',
      projectile: { kind: 'thrown', speed: 1, life: 1 },
      hit: { kind: 'explosion', radius: HCFG.radius, impulse: 3000, fx: 'small' },
      color: 0xffc94a,
      blurb: '600 palm-sized drones. FIRE releases the flock, then attacks the crosshair; hold ALT and sweep to PAINT up to 12 targets. Wheel / [ ]: Attack · Escort · Lift · Show. 0 recall · 5 formation · 6 split.',
      custom: () => this.onFire(),
      onWheel: (d) => {
        this.cycleMode(d);
        return true;
      },
      onCycle: (d) => {
        this.cycleMode(d);
        return true;
      },
      counter: () => {
        const sw = this.player;
        const k = sw.out ? sw.live * 4 + MODES.indexOf(sw.mode) : -1 - MODES.indexOf(sw.mode);
        if (k !== this.counterN) {
          this.counterN = k;
          this.counterStr = sw.out ? `${MODE_ICON[sw.mode]}${sw.live}` : `${MODE_ICON[sw.mode]}${MODE_LABEL[sw.mode]}`;
        }
        return this.counterStr;
      },
      altText: () => (this.player.mode === 'lift' ? 'PAINT' : 'PAINT'),
    };
  }

  init(): void {
    const { ctx } = this;
    this.render.attach(ctx.engine.scene);
    const w = this.weapons;
    if (w) {
      this.def = this.makeDef();
      w.registerWeapon(this.def);
    }
    const when = () => this.armed;
    const inp = ctx.input;
    inp.registerAction('hivemind.recall', { label: 'Hive: recall the flock (it docks)', keys: ['Digit0', 'Numpad0'], modes: 'all', when });
    inp.registerAction('hivemind.formation', { label: 'Hive: next show formation', keys: ['Digit5', 'Numpad5'], modes: 'all', when });
    inp.registerAction('hivemind.split', { label: 'Hive: split the flock / swap groups', keys: ['Digit6', 'Numpad6'], modes: 'all', when });
    inp.registerAction('hivemind.recallPad', { label: 'Hive: recall (pad D-pad ↑ in a car)', pad: ['SPECIAL3'], modes: ['car'], when: () => this.armed && this.player.out });
    ctx.ui.addButton({
      id: 'hivemind.recall', slot: 'context', label: 'RECALL', icon: '🐝', modes: 'all', touchOnly: true,
      visible: () => this.armed && this.player.out,
      onPress: () => this.recall(),
    });
    const ev = ctx.events;
    this.offs.push(ev.on('originShift', ({ delta }) => this.shift(delta.x, delta.z)));
    this.offs.push(ev.on('physicsBudget.cleanup', () => this.clearHostiles()));
    this.offs.push(ev.on('weaponFired', (e) => this.onShot(e.weapon, e.position, e.dir, e.team ?? 'player')));
    this.offs.push(ev.on('damage.hit', (e) => {
      const i = e.input;
      if (!i.position || String(i.source ?? '').startsWith('hivemind')) return;
      const r = (i.radius ?? 0) * 1.2;
      if (r > 0.5 && (i.kind === 'explosion' || i.kind === 'beam' || i.kind === 'electric' || i.kind === 'fire')) this.blastDrones(i.position, r);
    }));
    this.offs.push(ev.on('perf.prewarm', ({ key }) => {
      if (key === `weapon:${HIVE_ID}`) this.warm();
    }));
    this.warm();
  }

  private warmed = false;
  private warm(): void {
    if (this.warmed) return;
    this.warmed = true;
    warmMaterials(this.ctx, [
      { material: this.render.material, geometry: this.render.lights.geometry },
      { material: this.render.bodies.material as THREE.Material, instanced: true },
    ]);
  }

  dispose(): void {
    for (const o of this.offs) o();
    this.offs = [];
    this.render.dispose();
    this.sound.dispose();
  }

  // ───────────────────────────── orders ─────────────────────────────
  release(): string {
    const sw = this.player;
    if (sw.out && !sw.recalling) return `the flock is out (${sw.live} drones, ${sw.mode})`;
    this.refreshHost();
    this.usePlayerFrame();
    sw.release(this);
    this.sound.chirp(true);
    this.ctx.events.emit('hivemind.state', { what: 'release', detail: sw.mode });
    if (sw.mode === 'show') this.applyShow();
    return `released ${sw.n} drones (${sw.mode})`;
  }

  recall(): string {
    const sw = this.player;
    this.dropLift();
    this.finaleT = -1;
    if (!sw.out) return 'the flock is docked';
    sw.recall();
    this.sound.chirp(false);
    this.ctx.events.emit('hivemind.state', { what: 'recall', detail: '' });
    return 'recalled: the flock flies home and docks';
  }

  setMode(m: HiveMode): string {
    const sw = this.player;
    if (sw.mode === m) return `mode ${m}`;
    if (sw.mode === 'lift') this.dropLift();
    if (sw.mode === 'show') {
      for (let i = 0; i < sw.n; i++) if (sw.st[i] === FORM) sw.st[i] = FLY;
      sw.showSpinRate = 0;
      this.showPlaced = false;
    }
    sw.mode = m;
    if (m === 'show' && sw.out) this.applyShow();
    this.ctx.events.emit('hivemind.state', { what: 'mode', detail: m });
    this.ctx.events.emit('toast', { text: `Hive: ${MODE_LABEL[m]}`, ms: 1200 });
    return `mode ${m}`;
  }

  cycleMode(d: 1 | -1): void {
    const i = MODES.indexOf(this.player.mode);
    this.setMode(MODES[(i + d + MODES.length) % MODES.length]);
  }

  /** FIRE (X01 custom): release when docked, else the mode's action. */
  onFire(): void {
    const sw = this.player;
    if (!sw.out || sw.recalling) {
      this.release();
      // a painted list fires as soon as the flock is up
      if (this.paint.count) this.pendingAttackT = 1.3;
      return;
    }
    switch (sw.mode) {
      case 'show':
        this.finale(null);
        return;
      case 'lift':
        if (this.lifting) this.throwLift();
        else if (this.pendPeopleN <= 0) this.startLift();
        return;
      default:
        if (this.freshPainted()) this.attackPainted(false, true);
        else this.attackCrosshair();
    }
  }

  /** Attack whatever is under the crosshair (X01 lock target first). */
  attackCrosshair(): string {
    const w = this.weapons;
    if (!w) return 'error: no weapon system';
    const lockT = w.lock.target;
    let t: HiveTarget | null = null;
    if (lockT && lockT.alive() && lockT.key !== 'player') t = this.addWeaponTarget(lockT);
    if (!t) {
      const hit = this.hs.cast(w.aimOrigin, w.aimDir, 2500, w.host?.excludeBody ?? null, true, PAINT_RAY);
      if (hit) t = this.addHit(hit);
    }
    if (!t) return 'error: nothing under the crosshair';
    t.assigned = 0;
    return this.attackPainted(false, true);
  }

  /** Painted targets not attacked yet. */
  private freshPainted(): number {
    let n = 0;
    for (const t of this.paint.list) if (t.used && !t.dead && t.assigned === 0) n++;
    return n;
  }

  /** Send the flock at every painted target. */
  attackPainted(all = false, onlyFresh = false): string {
    const sw = this.player;
    if (!this.paint.count) return 'error: nothing painted';
    if (!sw.out) {
      this.release();
      this.pendingAttackT = 1.3;
      return `released; attacking ${this.paint.count} target(s) in 1.3 s`;
    }
    for (const t of this.paint.list) if (t.used && !t.dead) t.want = onlyFresh && t.assigned > 0 ? 0 : shareOf(t.kind, HCFG.share);
    const n = sw.attack(this.paint.list, this, all);
    this.attacks++;
    this.ctx.events.emit('hivemind.state', { what: 'attack', detail: `${n}` });
    const names = this.paint.list.filter((t) => t.used && !t.dead && t.want > 0).map((t) => t.label).join(', ');
    return `${n} drones → ${names}`;
  }

  // ───────────────────────────── targets ─────────────────────────────
  private kindOf(k: TargetKind): HiveTargetKind {
    return k === 'building' || k === 'structure' || k === 'car' || k === 'truck' || k === 'plane' || k === 'heli' || k === 'ship' || k === 'person' || k === 'animal' || k === 'prop' || k === 'creature' ? k : 'point';
  }

  /** An X01 target into the paint set (null when full / already there). */
  addWeaponTarget(wt: WeaponTarget): HiveTarget | null {
    if (this.paint.has(wt.key)) return this.paint.list.find((t) => t.used && t.key === wt.key) ?? null;
    if (wt.skyId !== undefined) return this.addSky(wt.skyId, wt.label);
    if (wt.kind === 'building' && wt.key.startsWith('bld:')) {
      const id = Number(wt.key.slice(4));
      const lot = this.ctx.world.data?.buildings?.find((b) => b.id === id);
      if (lot) return this.addBox(wt.key, 'Building', lot.x, lot.y + lot.h * 0.5, lot.z, lot.w * 0.5, lot.h * 0.5, lot.d * 0.5, lot.yaw, 'building');
    }
    const t = this.paint.take();
    if (!t) return null;
    t.key = wt.key;
    t.kind = this.kindOf(wt.kind);
    t.label = wt.label;
    t.wt = wt;
    t.pos.copy(wt.pos);
    t.vel.copy(wt.vel);
    t.radius = Math.max(0.6, Math.min(30, wt.radius));
    return t;
  }

  addSky(id: number, label = 'Plane'): HiveTarget | null {
    const key = `sky:${id}`;
    if (this.paint.has(key)) return this.paint.list.find((t) => t.used && t.key === key) ?? null;
    const sky = this.ctx.skyTraffic;
    const p = sky?.pin(id, 120) ?? sky?.byId(id) ?? null;
    if (!p || p.gone) return null;
    const t = this.paint.take();
    if (!t) return null;
    t.key = key;
    t.kind = 'plane';
    t.label = p.name || label;
    t.skyId = id;
    t.root = p.visual.root;
    t.pos.copy(p.pos);
    t.vel.copy(p.vel);
    t.radius = Math.max(8, p.visual.dims.span * 0.5);
    const root = p.visual.root;
    root.updateMatrixWorld(true);
    // root-space point → the part object's frame (that object rides its wreck piece after a break)
    const local = (name: string, rp: THREE.Vector3) => {
      const part = p.visual.parts.find((q) => q.name === name);
      const obj = part?.object ?? null;
      const v = rp.clone();
      if (!obj || obj === root) return { name, p: v, obj: null };
      v.applyMatrix4(root.matrixWorld);
      obj.worldToLocal(v);
      return { name, p: v, obj };
    };
    for (const e of p.visual.engines) t.parts.push(local(e.part, e.thrustPoint));
    t.engines = t.parts.length;
    for (const part of p.visual.parts) {
      if (part.name.startsWith('engine')) continue;
      if (part.kind === 'wing' || part.name.toLowerCase().includes('wing') || part.name.startsWith('fuselage')) t.parts.push(local(part.name, part.boxCenter));
    }
    if (!t.parts.length) t.parts.push({ name: 'fuselageCenter', p: new THREE.Vector3(), obj: null });
    return t;
  }

  /** A box (building / structure) target: the face toward the flock gets a top → bottom front. Centre LOCAL. */
  addBox(key: string, label: string, cx: number, cy: number, cz: number, hx: number, hy: number, hz: number, yaw: number, kind: HiveTargetKind): HiveTarget | null {
    if (this.paint.has(key)) return this.paint.list.find((t) => t.used && t.key === key) ?? null;
    const t = this.paint.take();
    if (!t) return null;
    t.key = key;
    t.label = label;
    t.kind = kind;
    t.face = true;
    t.pos.set(cx, cy, cz);
    // which face looks at the flock (or the player)
    const from = this.player.out ? this.player.centroid : this.pCase;
    const c = Math.cos(yaw), s = Math.sin(yaw);
    const Xx = c, Xz = -s, Zx = s, Zz = c;
    const dx = from.x - cx, dz = from.z - cz;
    const lx = dx * Xx + dz * Xz, lz = dx * Zx + dz * Zz;
    if (Math.abs(lx) / Math.max(0.5, hx) > Math.abs(lz) / Math.max(0.5, hz)) {
      const sg = lx >= 0 ? 1 : -1;
      t.nx = Xx * sg; t.nz = Xz * sg; t.ux = Zx; t.uz = Zz; t.halfW = hz;
      t.fc.set(cx + t.nx * hx, cy, cz + t.nz * hx);
    } else {
      const sg = lz >= 0 ? 1 : -1;
      t.nx = Zx * sg; t.nz = Zz * sg; t.ux = Xx; t.uz = Xz; t.halfW = hx;
      t.fc.set(cx + t.nx * hz, cy, cz + t.nz * hz);
    }
    t.top = cy + hy;
    t.bottom = Math.max(cy - hy, this.ground(t.fc.x, t.fc.z) + 0.5);
    t.radius = Math.max(hx, hz);
    return t;
  }

  private addHandle(h: DestructibleHandle, key: string): HiveTarget | null {
    const sp = h.spec;
    const c = sp.center;
    const hx = sp.half?.x ?? sp.radius ?? 5, hy = sp.half?.y ?? sp.radius ?? 5, hz = sp.half?.z ?? sp.radius ?? 5;
    const kind: HiveTargetKind = sp.kind === 'building' ? 'building' : 'structure';
    return this.addBox(key, sp.kind === 'building' ? 'Building' : sp.kind === 'wonder' ? 'Wonder' : 'Structure', c.x, c.y, c.z, hx, hy, hz, sp.yaw ?? 0, kind);
  }

  /** A ray hit into the paint set: a D01 building / structure face, a body, a person, a sky plane or a point. */
  addHit(hit: HitResult, points = true): HiveTarget | null {
    const { ctx } = this;
    const tag = hit.tag;
    const sky = (tag?.data as { sky?: number } | undefined)?.sky;
    if (sky !== undefined) return this.addSky(sky);
    const dmg = ctx.damage;
    if (hit.collider >= 0 && dmg) {
      const h = dmg.byCollider(hit.collider);
      if (h && !h.dead && (h.spec.kind === 'building' || h.spec.kind === 'structure' || h.spec.kind === 'wonder')) return this.addHandle(h, `d:${h.id}`);
    }
    if (tag?.kind === 'building') {
      // a city lot without D01: the lot under the hit
      const lots = ctx.world.data?.buildings;
      if (lots) {
        for (const b of lots) {
          if (Math.abs(hit.point.x - b.x) < b.w * 0.5 + 1.5 && Math.abs(hit.point.z - b.z) < b.d * 0.5 + 1.5) {
            return this.addBox(`bld:${b.id}`, 'Building', b.x, b.y + b.h * 0.5, b.z, b.w * 0.5, b.h * 0.5, b.d * 0.5, b.yaw, 'building');
          }
        }
      }
    }
    const body = hit.body;
    if (body && body.isDynamic() && body !== (this.weapons?.host?.excludeBody ?? null)) {
      const key = `b:${body.handle}`;
      if (this.paint.has(key)) return this.paint.list.find((t) => t.used && t.key === key) ?? null;
      const t = this.paint.take();
      if (!t) return null;
      const m = body.mass();
      const k = tag?.kind ?? '';
      t.key = key;
      t.kind = this.isNpc(hit.collider) ? 'person' : m > 6000 ? 'truck' : m > 500 ? 'car' : 'prop';
      t.label = t.kind === 'truck' ? 'Truck' : t.kind === 'car' ? 'Car' : t.kind === 'person' ? 'Person' : 'Thing';
      t.bodyH = body.handle;
      t.pos.copy(hit.point);
      t.radius = t.kind === 'truck' ? 5 : t.kind === 'car' ? 2.4 : 1;
      return t;
    }
    const k = tag?.kind ?? '';
    if (this.isNpc(hit.collider)) return this.addPoint(hit.point, 'person', 'Person');
    if (!points) return null;
    return this.addPoint(hit.point, 'point', hit.collider >= 0 ? (k || 'Spot') : 'Ground');
  }

  /** A collider in the NPC group (pedestrians, ragdolls). */
  private isNpc(handle: number): boolean {
    if (handle < 0) return false;
    const c = this.ctx.physics.world.getCollider(handle);
    return !!c && ((c.collisionGroups() >>> 16) & G.NPC) !== 0;
  }

  addPoint(p: THREE.Vector3, kind: HiveTargetKind, label: string): HiveTarget | null {
    for (const o of this.paint.list) if (o.used && !o.dead && o.pos.distanceToSquared(p) < 36) return o;
    const t = this.paint.take();
    if (!t) return null;
    t.key = `p:${Math.round(p.x)}:${Math.round(p.z)}`;
    t.kind = kind;
    t.label = label;
    t.pos.copy(p);
    t.radius = kind === 'person' ? 0.6 : 4;
    return t;
  }

  /** The tallest building / structure within r m of the LOCAL point c (D01 first, then the city lots). */
  tallest(c: THREE.Vector3, r: number, skip?: ReadonlySet<string>): HiveTarget | null {
    const dmg = this.ctx.damage;
    let best: DestructibleHandle | null = null;
    let bestTop = -Infinity;
    if (dmg) {
      const n = dmg.query(c, r, _dq, ['building', 'structure', 'wonder']);
      for (let i = 0; i < n; i++) {
        const h = _dq[i];
        if (h.dead || skip?.has(`d:${h.id}`)) continue;
        const top = h.spec.center.y + (h.spec.half?.y ?? h.spec.radius ?? 0);
        if (top > bestTop) (bestTop = top), (best = h);
      }
      _dq.length = 0;
    }
    if (best) return this.addHandle(best, `d:${best.id}`);
    const lots = this.ctx.world.data?.buildings;
    let lb = -1;
    let lt = -Infinity;
    if (lots) {
      for (let i = 0; i < lots.length; i++) {
        const b = lots[i];
        const dx = b.x - c.x, dz = b.z - c.z;
        if (dx * dx + dz * dz > r * r || skip?.has(`bld:${b.id}`)) continue;
        if (b.y + b.h > lt) (lt = b.y + b.h), (lb = i);
      }
    }
    if (lb >= 0) {
      const b = lots![lb];
      return this.addBox(`bld:${b.id}`, 'Tallest tower', b.x, b.y + b.h * 0.5, b.z, b.w * 0.5, b.h * 0.5, b.d * 0.5, b.yaw, 'building');
    }
    return null;
  }

  /** Nearest X01 target of a kind (within r of the player). */
  nearestOf(kinds: readonly TargetKind[], r = 1500): WeaponTarget | null {
    const w = this.weapons;
    if (!w) return null;
    this.refreshHost();
    w.targets(this.pCase, r, this.xTargets);
    let best: WeaponTarget | null = null;
    let bd = Infinity;
    for (const t of this.xTargets) {
      if (t.key === 'player' || !kinds.includes(t.kind) || !t.alive()) continue;
      const d = t.pos.distanceToSquared(this.pCase);
      if (d < bd) (bd = d), (best = t);
    }
    this.xTargets.length = 0;
    return best;
  }

  /** Command words → a painted target (null + reason in `why`). */
  resolve(words: string[]): HiveTarget | string {
    const { ctx } = this;
    const ws = words.filter((x) => x !== 'the' && x !== 'nearest' && x !== 'a' && x !== 'at');
    const k = ws[0] ?? 'crosshair';
    this.refreshHost();
    if (k === 'tallest' || k === 'tower' || k === 'skyscraper' || k === 'highest') {
      const c = this.player.mode === 'show' && this.player.out ? this.player.showC : this.pCase;
      return this.tallest(c, 900) ?? this.tallest(c, 3000) ?? 'error: no building within 3 km';
    }
    if (k === 'sky' || k === 'plane' || k === 'airliner' || k === 'jumbo' || k === 'jet' || k === 'aircraft') {
      const sky = ctx.skyTraffic;
      if (!sky) return 'error: no sky traffic';
      let best = -1;
      let bd = Infinity;
      for (const p of sky.all()) {
        if (p.gone || p.down) continue;
        const d = p.pos.distanceToSquared(this.pCase) * (p.hit ? 4 : 1);
        if (d < bd) (bd = d), (best = p.id);
      }
      if (best < 0) return 'error: no real sky plane near (traffic real · spawn plane.airliner)';
      return this.addSky(best) ?? 'error: paint list full';
    }
    if (k === 'person' || k === 'people' || k === 'crowd' || k === 'npc' || k === 'man' || k === 'woman') {
      const d = ctx.npcs.nearestPerson?.(this.pCase.x, this.pCase.y, this.pCase.z, 250, 0, 0, -2, _v) ?? -1;
      if (d < 0) return 'error: nobody within 250 m';
      _v.y += 1;
      return this.addPoint(_v, 'person', 'Person') ?? 'error: paint list full';
    }
    if (k === 'crosshair' || k === 'aim' || k === 'here') {
      const w = this.weapons;
      if (!w) return 'error: no weapon system';
      const hit = this.hs.cast(w.aimOrigin, w.aimDir, 2500, w.host?.excludeBody ?? null, true, PAINT_RAY);
      return hit ? (this.addHit(hit) ?? 'error: paint list full') : 'error: nothing under the crosshair';
    }
    const kindMap: Record<string, TargetKind[]> = {
      car: ['car'], cars: ['car'], vehicle: ['car', 'truck'], truck: ['truck'], bus: ['truck'], lorry: ['truck'], tanker: ['truck'],
      heli: ['heli'], helicopter: ['heli'], ship: ['ship'], boat: ['ship'], building: ['building', 'structure'],
      animal: ['animal'], cow: ['animal'], creature: ['creature'], kaiju: ['creature'], prop: ['prop'],
    };
    const kinds = kindMap[k];
    if (kinds) {
      const t = this.nearestOf(kinds);
      if (!t) return `error: no ${k} within 1.5 km`;
      return this.addWeaponTarget(t) ?? 'error: paint list full';
    }
    // a place phrase (the `target` vocabulary)
    const f = ctx.commands.findTarget(ws);
    if (!f) return `error: unknown target "${ws.join(' ')}" (tallest · sky · car · truck · person · building · crosshair · a place)`;
    const off = ctx.origin.offset;
    _v.set(f.x - off.x, 0, f.z - off.z);
    const tb = this.tallest(_v, 60);
    if (tb) return tb;
    const y = ctx.commands.aimAt(f.x, f.z);
    _v.y = y ?? this.ground(_v.x, _v.z) + 1;
    return this.addPoint(_v, 'point', f.name) ?? 'error: paint list full';
  }

  // ───────────────────────────── show ─────────────────────────────
  /** Start / change the show: a shape or text, over a LOCAL point (default: in front of the camera). */
  show(shape: ShapeId, word = '', at?: THREE.Vector3): string {
    const sw = this.player;
    if (shape === 'text') this.showWord = word;
    this.shapeIdx = shape === 'text' ? SHAPES.length : Math.max(0, SHAPES.indexOf(shape));
    if (sw.mode !== 'show') sw.mode = 'show';
    this.placeShow(at);
    this.finaleT = -1;
    if (!sw.out || sw.recalling) this.release();
    else this.applyShow();
    this.ctx.events.emit('hivemind.state', { what: 'show', detail: sw.showLabel });
    const cam = this.ctx.engine.camera.position;
    const away = Math.sqrt((sw.showC.x - cam.x) ** 2 + (sw.showC.z - cam.z) ** 2);
    return `show: ${sw.showLabel} (${Math.round(this.showB[1] - this.showB[0])} × ${Math.round(this.showB[3] - this.showB[2])} m, ${Math.round(away)} m away, ${Math.round(sw.showC.y + this.showB[2] - this.ground(sw.showC.x, sw.showC.z))} m up, ${sw.n} lights) — FIRE / hive attack tallest = the finale`;
  }

  private showPlaced = false;
  /** Placed over a point ('over …', the spawnable): stays there. Otherwise the show re-frames in front of the camera. */
  private showAnchored = false;
  private showAnchorY = -Infinity;
  private readonly showB = new Float32Array(5);

  /**
   * Where the show goes: over a LOCAL point, or (default) along the camera's horizontal view direction. The actual
   * distance / height come from `fitShow` once the shape's bounds are known.
   */
  private placeShow(at?: THREE.Vector3): void {
    const sw = this.player;
    const cam = this.ctx.engine.camera;
    cam.getWorldDirection(_d);
    _d.y = 0;
    if (_d.lengthSq() < 1e-4) _d.set(0, 0, 1);
    _d.normalize();
    this.showAnchored = !!at;
    if (at) {
      sw.showC.copy(at);
      this.showAnchorY = Number.isFinite(at.y) ? at.y : -Infinity;
      // the formation faces the camera
      _w.set(cam.position.x - sw.showC.x, 0, cam.position.z - sw.showC.z);
      if (_w.lengthSq() < 1) _w.set(-_d.x, 0, -_d.z);
      _w.normalize();
    } else {
      this.showAnchorY = -Infinity;
      _w.set(-_d.x, 0, -_d.z);
      sw.showC.copy(cam.position).addScaledVector(_d, HCFG.showAhead);
    }
    sw.showF.copy(_w);
    sw.showU.set(0, 1, 0);
    sw.showR.set(_w.z, 0, -_w.x);
    this.showPlaced = true;
  }

  /**
   * Frame the formation (sw.form, already written) for the camera, from its bounds, the live FOV and pitch: far
   * enough that it fills ≤ showFit of the frame width, its bottom ≥ showElev° above the horizon (and inside the
   * frame), its top showTopMargin° under the top edge (≤ 35° up), and never lower than showClear over the ground.
   * Over a point: only the height (bottom showClear over the ground and the roof).
   */
  private fitShow(): void {
    const sw = this.player;
    const b = formBounds(sw.n, sw.form, this.showB);
    const W = b[1] - b[0], H = b[3] - b[2], depth = b[4];
    const clear = HCFG.showClear;
    if (this.showAnchored) {
      sw.showC.y = Math.max(this.ground(sw.showC.x, sw.showC.z) + clear, this.showAnchorY + clear) - b[2];
      return;
    }
    const cam = this.ctx.engine.camera;
    const vf = ((cam as THREE.PerspectiveCamera).fov || 62) * (Math.PI / 360);
    const aspect = (cam as THREE.PerspectiveCamera).aspect || 16 / 9;
    const tanV = Math.tan(vf);
    const tanH = tanV * aspect;
    // the band of sky the camera sees right now: chase cams look ~9° down (top edge ≈ +22°), a foot cam may look up
    cam.getWorldDirection(_d);
    const pitch = Math.asin(Math.max(-1, Math.min(1, _d.y)));
    const deg = Math.PI / 180;
    const margin = HCFG.showTopMargin * deg;
    const eb = Math.max(HCFG.showElev * deg, pitch - vf + margin);
    const et = Math.min(35 * deg, Math.max(eb + 12 * deg, pitch + vf - margin));
    const e0 = Math.tan(eb);
    const e1 = Math.tan(et);
    const dMax = Math.max(HCFG.showAhead, HCFG.showMaxDist);
    let D = Math.max(HCFG.showAhead, (W * 0.5) / (tanH * HCFG.showFit) + depth, H / (e1 - e0) + depth);
    D = Math.min(D, dMax);
    const cx = cam.position.x, cy = cam.position.y, cz = cam.position.z;
    const F = sw.showF;
    let bottom = 0;
    for (let pass = 0; pass < 2; pass++) {
      sw.showC.set(cx - F.x * D, 0, cz - F.z * D);
      bottom = Math.max(cy + D * e0, this.ground(sw.showC.x, sw.showC.z) + clear);
      // raised over a hill / low camera: step back until the top fits again
      const need = (bottom + H - cy) / e1 + depth;
      if (need <= D * 1.02 || D >= dMax) break;
      D = Math.min(dMax, need);
    }
    // centre the shape on the view line (text / arrow are not symmetric)
    sw.showC.addScaledVector(sw.showR, -(b[0] + b[1]) * 0.5);
    sw.showC.y = bottom - b[2];
  }

  /** Write the current shape into the flock (slots sorted by angle) and send the free drones to it. */
  private applyShow(): void {
    const sw = this.player;
    if (!this.showPlaced || !this.showAnchored) this.placeShow();
    const shape: ShapeId = this.shapeIdx >= SHAPES.length ? 'text' : SHAPES[this.shapeIdx];
    // text reads better wide (letters 7 cells tall): a wider strip at the same framing
    const w = shape === 'text' ? HCFG.showWidth * HCFG.showTextScale : HCFG.showWidth;
    sw.showLabel = formation(shape, sw.n, w, sw.form, this.showWord);
    this.fitShow();
    sw.showSpin = 0;
    sw.showSpinRate = shape === 'galaxy' ? HCFG.galaxySpin : shape === 'ring' ? 0.08 : shape === 'sphere' ? HCFG.sphereSpin : 0;
    // the globe turns about the vertical; the rest spin in the picture plane
    sw.showSpinAxis = shape === 'sphere' ? 1 : 0;
    sw.assignSlots(this.casePos);
    for (let i = 0; i < sw.n; i++) if (sw.st[i] === FLY) sw.st[i] = FORM;
  }

  nextFormation(): string {
    const sw = this.player;
    const n = SHAPES.length + (this.showWord ? 1 : 0);
    this.shapeIdx = (this.shapeIdx + 1) % n;
    if (sw.mode !== 'show') sw.mode = 'show';
    if (!sw.out || sw.recalling) this.release();
    else this.applyShow();
    return `formation: ${sw.showLabel}`;
  }

  /** The finale: the formation folds into an arrow pointing at the tower, then the whole flock dives on it. */
  finale(target: HiveTarget | null): string {
    const sw = this.player;
    let t = target;
    if (!t) for (const x of this.paint.list) if (x.used && !x.dead) (t ??= x);
    if (!t) t = this.tallest(sw.mode === 'show' ? sw.showC : this.pCase, 900);
    if (!t) return 'error: nothing to dive on (no building within 900 m)';
    this.finaleTarget = t;
    if (sw.mode === 'show' && sw.out) {
      // arrow: shaft along the line to the tower
      _w.set((t.face ? t.fc.x : t.pos.x) - sw.showC.x, 0, (t.face ? t.fc.z : t.pos.z) - sw.showC.z);
      if (_w.lengthSq() > 1) {
        _w.normalize();
        sw.showR.copy(_w);
        sw.showF.set(-_w.z, 0, _w.x);
      }
      sw.showLabel = formation('arrow', sw.n, HCFG.showWidth, sw.form);
      sw.showSpinRate = 0;
      sw.showSpin = 0;
      sw.showSpinAxis = 0;
      sw.assignSlots(this.casePos);
      for (let i = 0; i < sw.n; i++) if (sw.st[i] === FLY) sw.st[i] = FORM;
      this.finaleT = 1.6;
      return `finale: the show folds into an arrow, then ${sw.live} drones dive on ${t.label}`;
    }
    this.finaleT = 0.01;
    return `finale on ${t.label}`;
  }

  private runFinale(): void {
    const sw = this.player;
    const t = this.finaleTarget;
    this.finaleTarget = null;
    sw.mode = 'attack';
    sw.showSpinRate = 0;
    for (let i = 0; i < sw.n; i++) if (sw.st[i] === FORM) sw.st[i] = FLY;
    if (!t || !t.used || t.dead) return;
    t.want = sw.n;
    sw.attack(this.paint.list, this, true);
    this.attacks++;
    if (!this.ctx.engine.filming) this.ctx.game.slowMo(0.55, 1.4);
    this.ctx.events.emit('hivemind.state', { what: 'attack', detail: 'finale' });
  }

  // ───────────────────────────── lift ─────────────────────────────
  /** Carrying something (a body or people). */
  get lifting(): boolean {
    return this.liftH >= 0 || this.liftRags.length > 0;
  }

  startLift(target?: HiveTarget): string {
    const { ctx } = this;
    const w = this.weapons;
    let body = null as ReturnType<typeof ctx.physics.world.getRigidBody> | null;
    if (target?.kind === 'person') return this.grabPeople(target.pos);
    if (target && target.bodyH >= 0) body = ctx.physics.world.getRigidBody(target.bodyH);
    if (!body && w) {
      const hit = this.hs.cast(w.aimOrigin, w.aimDir, 500, w.host?.excludeBody ?? null, false, PAINT_RAY);
      const len = hit ? hit.distance : 500;
      // people first: a standing person in front of what the ray hit, else a body lying / flying there (C03)
      const pr = ctx.npcs.personRay?.(w.aimOrigin, w.aimDir, len, 0.3) ?? null;
      if (pr) return this.grabPeople(pr.point);
      const R = ctx.ragdolls;
      if (R && R.rayHit(w.aimOrigin, w.aimDir, len, 0.4, this.rh) >= 0) return this.grabPeople(this.rh.point);
      if (hit?.body && hit.body.isDynamic()) body = hit.body;
      else if (hit && this.isNpc(hit.collider)) return this.grabPeople(hit.point);
    }
    if (!body) return 'error: nothing liftable under the crosshair (cars, props, wreck pieces, people)';
    if (body === (w?.host?.excludeBody ?? null)) return 'error: not your own ride';
    const sw = this.player;
    this.liftH = body.handle;
    this.liftMass = body.mass();
    body.translation(_rt);
    this.liftStartY = _rt.y;
    sw.liftPos.set(_rt.x, _rt.y, _rt.z);
    sw.liftVel.set(0, 0, 0);
    const need = Math.ceil(this.liftMass / HCFG.liftKgPerDrone);
    const r = Math.max(1.2, Math.min(4, 0.9 + Math.cbrt(this.liftMass) * 0.12));
    this.liftWant = sw.liftAssign(Math.max(24, Math.min(sw.n, need)), r);
    body.wakeUp();
    return `lifting ${Math.round(this.liftMass)} kg with ${this.liftWant} drones (capacity ${Math.round(this.liftWant * HCFG.liftKgPerDrone)} kg) — FIRE throws it at the crosshair, 0 drops it`;
  }

  throwLift(): string {
    const { ctx } = this;
    if (this.liftRags.length) return this.throwPeople();
    const body = this.liftH >= 0 ? ctx.physics.world.getRigidBody(this.liftH) : null;
    const w = this.weapons;
    if (!body || !w) {
      this.dropLift();
      return 'error: nothing carried';
    }
    body.translation(_rt);
    _v.set(w.aimPoint.x - _rt.x, w.aimPoint.y - _rt.y, w.aimPoint.z - _rt.z);
    const d = Math.max(1, _v.length());
    const sp = HCFG.throwSpeed;
    const tt = d / sp;
    _v.multiplyScalar(1 / tt);
    _v.y += 0.5 * 9.81 * tt;
    body.setLinvel({ x: _v.x, y: _v.y, z: _v.z }, true);
    body.setAngvel({ x: (Math.random() - 0.5) * 3, y: (Math.random() - 0.5) * 2, z: (Math.random() - 0.5) * 3 }, true);
    this.thrownH = this.liftH;
    this.thrownT = 5;
    this.thrownV = _v.length();
    this.dropLift();
    return `thrown at ${Math.round(d)} m`;
  }

  private pendingLift: HiveTarget | null = null;
  private pendingLiftT = 0;

  /** Command path: lift this painted target (released first when docked). */
  liftTarget(t: HiveTarget): string {
    const sw = this.player;
    if (sw.mode !== 'lift') this.setMode('lift');
    if (t.bodyH < 0 && t.kind !== 'person') return `error: ${t.label} is not a loose body (lift: cars, props, wreck pieces, people)`;
    if (!sw.out || sw.live < 24) {
      if (!sw.out) this.release();
      this.pendingLift = t;
      this.pendingLiftT = 1.4;
      return `released; lifting ${t.label} in 1.4 s`;
    }
    return this.startLift(t);
  }

  dropLift(): void {
    this.player.liftRelease();
    this.liftH = -1;
    this.liftRags.length = 0;
    this.pendPeopleN = 0;
  }

  // ── people (C03 bodies through ragdolls.pin) ──
  /** Knock loose everyone within liftPeopleR of the point; the drones pick them up as soon as their bodies exist. */
  private grabPeople(point: THREE.Vector3): string {
    const { ctx } = this;
    const R = ctx.ragdolls;
    if (!R?.pin) {
      // no C03 pins: the old yank (a ragdoll launch straight up)
      ctx.npcs.ragdollHit?.(point.x, point.y, point.z, 1.5, 0, 22, 0);
      this.render.flash(point.x, point.y + 1, point.z, 3);
      return 'lifted a person (ragdoll launch: ragdolls off)';
    }
    if (this.lifting) this.dropLift();
    // a hop so the bodies come loose (zero sideways speed: the drones do the rest)
    ctx.npcs.ragdollHit?.(point.x, point.y, point.z, HCFG.liftPeopleR, 0, 2.5, 0);
    this.pendPt.copy(point);
    this.collectPeople();
    if (this.liftRags.length) return this.beginPeople();
    this.pendPeopleN = 12; // the knocked bodies appear this step or the next
    return 'lift: grabbing the people there';
  }

  /** C03 bodies round pendPt (9 probes: centre + a ring), up to liftPeopleMax, no duplicates. */
  private collectPeople(): void {
    const R = this.ctx.ragdolls;
    if (!R) return;
    const p = this.pendPt;
    const rr = HCFG.liftPeopleR * 0.6;
    const max = Math.max(1, Math.min(12, HCFG.liftPeopleMax));
    for (let k = 0; k < 9 && this.liftRags.length < max; k++) {
      const a = (k - 1) * (Math.PI / 4);
      const x = k === 0 ? p.x : p.x + Math.cos(a) * rr;
      const z = k === 0 ? p.z : p.z + Math.sin(a) * rr;
      const id = R.nearest(x, p.y - 0.4, z, k === 0 ? 2 : rr * 0.8, this.rh);
      if (id >= 0 && !this.liftRags.includes(id) && R.alive(id)) this.liftRags.push(id);
    }
  }

  private beginPeople(): string {
    const R = this.ctx.ragdolls!;
    const sw = this.player;
    const n = this.liftRags.length;
    const c = this.peopleC.set(0, 0, 0);
    let k = 0;
    for (const id of this.liftRags) if (R.pelvisOf(id, _w)) (c.add(_w), k++);
    if (k) c.multiplyScalar(1 / k);
    else c.copy(this.pendPt);
    this.peoplePrev.copy(c);
    this.liftStartY = c.y;
    this.liftMass = 75 * n;
    sw.liftPos.copy(c);
    sw.liftVel.set(0, 0, 0);
    // they hang in a loose ring under the cloud (one in the middle when alone)
    this.ragOff.length = 0;
    const rr = n > 1 ? 1.1 + n * 0.3 : 0;
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2;
      this.ragOff.push(Math.cos(a) * rr, Math.sin(a) * rr);
    }
    this.liftWant = sw.liftAssign(Math.max(18, Math.min(sw.n, n * HCFG.liftPeopleDrones)), 1.1 + rr);
    this.ctx.events.emit('hivemind.state', { what: 'lift', detail: `people ${n}` });
    return `lifting ${n} ${n === 1 ? 'person' : 'people'} with ${this.liftWant} drones — FIRE throws them at the crosshair, 0 drops them`;
  }

  private stepPeople(dt: number): void {
    const { ctx } = this;
    const R = ctx.ragdolls;
    const sw = this.player;
    if (this.pendPeopleN > 0) {
      this.pendPeopleN--;
      this.collectPeople();
      if (this.liftRags.length) {
        this.pendPeopleN = 0;
        this.beginPeople();
      } else if (this.pendPeopleN === 0) ctx.events.emit('toast', { text: 'Hive: nobody to lift there', ms: 1200 });
    }
    if (!this.liftRags.length) return;
    if (!R?.pin || sw.mode !== 'lift') {
      this.dropLift();
      return;
    }
    // centroid of the live ones (gone bodies leave the list)
    const c = this.peopleC.set(0, 0, 0);
    let k = 0;
    for (let i = this.liftRags.length - 1; i >= 0; i--) {
      if (R.pelvisOf(this.liftRags[i], _w)) {
        c.add(_w);
        k++;
      } else {
        this.liftRags.splice(i, 1);
        this.ragOff.splice(i * 2, 2);
      }
    }
    if (!k) {
      this.dropLift();
      return;
    }
    c.multiplyScalar(1 / k);
    sw.liftPos.copy(c);
    sw.liftVel.subVectors(c, this.peoplePrev).multiplyScalar(1 / Math.max(1e-3, dt));
    this.peoplePrev.copy(c);
    if (sw.attached < Math.min(8, this.liftWant * 0.5)) return;
    // carried: up, then 20 m ahead of the host, liftHeight above it; each one sways on its own
    const up = Math.max(this.liftStartY + HCFG.liftHeight, this.pCase.y + HCFG.liftHeight * 0.8);
    const gx = this.pCase.x + this.pFwdX * 20 + this.pVel.x * 0.25;
    const gz = this.pCase.z + this.pFwdZ * 20 + this.pVel.z * 0.25;
    const maxV = HCFG.liftPeopleMaxV + Math.sqrt(this.pVel.x * this.pVel.x + this.pVel.z * this.pVel.z);
    for (let i = 0; i < this.liftRags.length; i++) {
      const sway = this.now * 1.3 + i * 2.1;
      const ok = R.pin(this.liftRags[i], gx + this.ragOff[i * 2] + Math.sin(sway) * 0.5, up + Math.sin(sway * 0.7) * 0.4 - 1.6, gz + this.ragOff[i * 2 + 1] + Math.cos(sway) * 0.5, HCFG.liftPeopleRate, maxV);
      if (!ok) {
        this.liftRags.splice(i, 1);
        this.ragOff.splice(i * 2, 2);
        i--;
      }
    }
  }

  /** FIRE while carrying people: each one is lobbed at the crosshair (fanned out a little), drones let go. */
  private throwPeople(): string {
    const { ctx } = this;
    const R = ctx.ragdolls;
    const w = this.weapons;
    const n = this.liftRags.length;
    if (!R?.fling || !w) {
      this.dropLift();
      return 'dropped';
    }
    const sp = HCFG.throwSpeed;
    let far = 0;
    for (let i = 0; i < n; i++) {
      const id = this.liftRags[i];
      if (!R.pelvisOf(id, _w)) continue;
      _v.set(w.aimPoint.x + this.ragOff[i * 2] * 2.5 - _w.x, w.aimPoint.y - _w.y, w.aimPoint.z + this.ragOff[i * 2 + 1] * 2.5 - _w.z);
      const d = Math.max(1, _v.length());
      far = Math.max(far, d);
      const tt = d / sp;
      _v.multiplyScalar(1 / tt);
      _v.y += 0.5 * 9.81 * tt;
      // fling ADDS to the carried velocity: take the carry out
      R.fling(id, _v.x - this.player.liftVel.x, _v.y - this.player.liftVel.y, _v.z - this.player.liftVel.z, 6);
    }
    this.peopleThrown += n;
    this.sound.chirp(true);
    this.ctx.events.emit('hivemind.state', { what: 'throw', detail: `people ${n}` });
    this.dropLift();
    return `threw ${n} ${n === 1 ? 'person' : 'people'} ${Math.round(far)} m`;
  }

  private stepLift(dt: number): void {
    const { ctx } = this;
    const sw = this.player;
    if (this.liftH >= 0) {
      const body = ctx.physics.world.getRigidBody(this.liftH);
      if (!body || sw.mode !== 'lift') {
        this.dropLift();
      } else {
        body.translation(_rt);
        const p = _rt;
        const lv = body.linvel(_lv);
        sw.liftPos.set(p.x, p.y, p.z);
        sw.liftVel.set(lv.x, lv.y, lv.z);
        const att = sw.attached;
        if (att >= Math.min(12, this.liftWant * 0.5)) {
          // goal: up, then carried 20 m ahead of the host, liftHeight above it
          const up = Math.max(this.liftStartY + HCFG.liftHeight, this.pCase.y + HCFG.liftHeight * 0.8);
          const gx = this.pCase.x + this.pFwdX * 20, gz = this.pCase.z + this.pFwdZ * 20;
          const om = HCFG.liftOmega;
          let ax = (gx - p.x) * om * om * 0.5 - lv.x * 2 * 0.8 * om + this.pVel.x * 0.8;
          let ay = (up - p.y) * om * om - lv.y * 2 * 0.8 * om + 9.81;
          let az = (gz - p.z) * om * om * 0.5 - lv.z * 2 * 0.8 * om + this.pVel.z * 0.8;
          // the drones can only pull so much: capacity 3 t per 100 drones
          const capN = att * HCFG.liftKgPerDrone * 9.81 * 1.6;
          const m = Math.max(1, this.liftMass);
          const al = Math.sqrt(ax * ax + ay * ay + az * az);
          if (al * m > capN) {
            const k = capN / (al * m);
            ax *= k;
            ay *= k;
            az *= k;
          }
          _imp.x = ax * m * dt;
          _imp.y = ay * m * dt;
          _imp.z = az * m * dt;
          body.applyImpulse(_imp, true);
          const av = body.angvel(_av);
          av.x *= 0.96;
          av.y *= 0.96;
          av.z *= 0.96;
          body.setAngvel(av, true);
        }
      }
    }
    // a thrown thing: a big speed drop = an impact (D01)
    if (this.thrownH >= 0) {
      this.thrownT -= dt;
      const body = ctx.physics.world.getRigidBody(this.thrownH);
      if (!body || this.thrownT <= 0) {
        this.thrownH = -1;
        return;
      }
      const lv = body.linvel(_lv);
      const s = Math.sqrt(lv.x * lv.x + lv.y * lv.y + lv.z * lv.z);
      const drop = this.thrownV - s;
      this.thrownV = s;
      if (drop > 12) {
        body.translation(_rt);
        _v.set(_rt.x, _rt.y, _rt.z);
        const m = body.mass();
        const dp = Math.min(4000, (0.5 * m * drop * drop) / 4000);
        damageCore(ctx)?.apply({ position: _v, radius: 4 + Math.cbrt(m) * 0.15, impulse: Math.min(18, drop * 0.4), kind: 'impact', source: 'hivemind.lift', damage: dp });
        ctx.fx.dust(_v, 1.2);
        this.thrownH = -1;
      }
    }
  }

  // ───────────────────────────── hostile hives ─────────────────────────────
  /** A hostile hive of n drones at the LOCAL point (default: 300 m ahead, 80 m up). Targets: the player, or the given buildings. */
  hostile(at?: THREE.Vector3, n = HCFG.hostileDrones, targets?: HiveTarget[]): string {
    if (this.hostiles.length >= 4) this.removeHostile(this.hostiles[0]);
    this.refreshHost();
    const home = new THREE.Vector3();
    if (at) home.copy(at);
    else home.set(this.pCase.x + this.pFwdX * 300, 0, this.pCase.z + this.pFwdZ * 300);
    home.y = Math.max(home.y, this.ground(home.x, home.z) + 80);
    const sw = new Swarm(Math.max(20, Math.min(600, Math.round(n))), 1, false, 17 + this.hostiles.length * 31);
    const rec: HostileRec = {
      sw, home, vel: new THREE.Vector3(), waveT: 2, me: new HiveTarget(), set: new TargetSet(6), hunting: !targets?.length, onMe: false, t: 0,
    };
    rec.me.reset();
    rec.me.key = 'player';
    rec.me.kind = 'player';
    rec.me.label = 'You';
    rec.me.radius = 1.5;
    if (targets?.length) {
      for (const t of targets) {
        const r = rec.set.take();
        if (!r) break;
        copyTarget(t, r);
        r.want = Math.ceil(sw.n / targets.length);
      }
    }
    sw.out = true;
    sw.mode = 'attack';
    // the case is the hunt point: they boil out of it in the sky
    this.hostiles.push(rec);
    this.swarms.push(sw);
    if (this.warOn) this.pairWar();
    this.ctx.events.emit('hivemind.state', { what: 'hostile', detail: `${sw.n}` });
    return `hostile hive: ${sw.n} red drones ${Math.round(home.distanceTo(this.pCase))} m away — ${rec.hunting ? 'they hunt you' : `diving ${targets!.map((t) => t.label).join(', ')}`} (shoot them: any gun, blasts, the flock in Escort)`;
  }

  /** Swarm vs swarm: a hostile hive and your flock fight in the sky. */
  war(at?: THREE.Vector3): string {
    this.warOn = true;
    let msg = '';
    if (!this.hostiles.length) msg = this.hostile(at) + ' · ';
    if (!this.player.out) this.release();
    this.pairWar();
    this.ctx.events.emit('hivemind.state', { what: 'war', detail: '' });
    return `${msg}swarm vs swarm: ${this.player.n} vs ${this.hostiles.reduce((s, h) => s + h.sw.n, 0)} drones`;
  }

  private pairWar(): void {
    const h = this.hostiles[this.hostiles.length - 1];
    if (!h) return;
    this.player.foe = h.sw;
    h.sw.foe = this.player;
    this.warDelay = 2;
  }
  private warDelay = -1;

  /** 3 hostile hives dive the 3 tallest buildings near the player. */
  cityAttack(): string {
    this.refreshHost();
    const saved: HiveTarget[] = [];
    const skip = new Set<string>();
    for (let k = 0; k < 3; k++) {
      const t = this.tallest(this.pCase, 1200, skip);
      if (!t) break;
      const c = new HiveTarget();
      copyTarget(t, c);
      saved.push(c);
      skip.add(t.key);
      t.used = false; // the player's paint set only lent the record
    }
    if (!saved.length) return 'error: no buildings within 1.2 km';
    const out: string[] = [];
    for (let k = 0; k < saved.length; k++) {
      const t = saved[k];
      _v.set(t.fc.x + t.nx * 260 + (k - 1) * 120, t.top + 90, t.fc.z + t.nz * 260);
      out.push(this.hostile(_v, HCFG.hostileDrones, [t]));
    }
    return `swarm attack: ${saved.length} hostile hives dive ${saved.map((t) => t.label).join(', ')}`;
  }

  clearHostiles(): void {
    while (this.hostiles.length) this.removeHostile(this.hostiles[0]);
    this.warOn = false;
    this.player.foe = null;
  }

  private removeHostile(h: HostileRec): void {
    const i = this.hostiles.indexOf(h);
    if (i >= 0) this.hostiles.splice(i, 1);
    const j = this.swarms.indexOf(h.sw);
    if (j >= 0) this.swarms.splice(j, 1);
    if (this.player.foe === h.sw) this.player.foe = this.hostiles[this.hostiles.length - 1]?.sw ?? null;
  }

  // ───────────────────────────── shots / blasts kill drones ─────────────────────────────
  private hitscanIds = new Map<string, boolean>();

  private onShot(id: string, o: THREE.Vector3, d: THREE.Vector3, team: string): void {
    let hs = this.hitscanIds.get(id);
    if (hs === undefined) {
      const def = this.weapons?.defs.find((x) => x.id === id);
      hs = !!def && (def.projectile.kind === 'hitscan' || def.projectile.kind === 'beam');
      this.hitscanIds.set(id, hs);
    }
    if (!hs) return;
    const r2 = HCFG.shotRadius * HCFG.shotRadius;
    for (const sw of this.swarms) {
      // the player's fire kills hostile drones; enemy fire kills the player's
      if ((team === 'enemy') !== (sw.team === 0)) continue;
      if (sw.live === 0) continue;
      let kills = 0;
      for (let i = 0; i < sw.n && kills < 3; i++) {
        if (!sw.flying(i)) continue;
        const vx = sw.px[i] - o.x, vy = sw.py[i] - o.y, vz = sw.pz[i] - o.z;
        const a = vx * d.x + vy * d.y + vz * d.z;
        if (a < 0 || a > 900) continue;
        const p2 = vx * vx + vy * vy + vz * vz - a * a;
        if (p2 < r2 * (1 + a / 300)) {
          sw.knock(i, this);
          kills++;
        }
      }
    }
  }

  private blastDrones(p: THREE.Vector3, r: number): void {
    const r2 = r * r;
    for (const sw of this.swarms) {
      if (sw.live === 0) continue;
      let k = 0;
      for (let i = 0; i < sw.n && k < 60; i++) {
        if (!sw.flying(i)) continue;
        const dx = sw.px[i] - p.x, dy = sw.py[i] - p.y, dz = sw.pz[i] - p.z;
        if (dx * dx + dy * dy + dz * dz < r2) {
          sw.knock(i, this);
          k++;
        }
      }
    }
  }

  // ───────────────────────────── SwarmWorld ─────────────────────────────
  ground(x: number, z: number): number {
    try {
      const h = this.ctx.world.groundHeightAt(x, z);
      return Number.isFinite(h) ? h : 0;
    } catch {
      return 0;
    }
  }

  ray(sw: Swarm, ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, len: number): number {
    if (this.rays >= HCFG.raysPerStep) return -1;
    this.rays++;
    _v.set(ox, oy, oz);
    _w.set(dx, dy, dz);
    const ex = sw.team === 0 ? (this.weapons?.host?.excludeBody ?? null) : null;
    const hit = this.hs.cast(_v, _w, len, ex, false, sw.team === 0 ? RAY_PLAYER : RAY_ENEMY);
    if (!hit) return -1;
    this.rayCollider = hit.collider;
    return hit.distance;
  }

  detonate(sw: Swarm, _i: number, x: number, y: number, z: number, collider: number, t: HiveTarget | null): void {
    const { ctx } = this;
    this.hits.add(x, y, z, collider, sw.team);
    if (!t) return;
    if (t.skyId >= 0) {
      const part = t.parts[sw.oz[_i] | 0]?.name ?? 'fuselageCenter';
      ctx.skyTraffic?.damage(t.skyId, part, HCFG.skyEnergy, 'impact');
    } else if (t.kind === 'person' || t.kind === 'player') {
      if (t.kind === 'person') ctx.npcs.ragdollHit?.(x, y, z, 2.2, (Math.random() - 0.5) * 6, HCFG.personLaunch, (Math.random() - 0.5) * 6);
    }
  }

  spark(x: number, y: number, z: number, team: number): void {
    this.render.flash(x, y, z, 1.4, team === 1 ? 2.4 : 1.2, team === 1 ? 0.8 : 1.6, team === 1 ? 0.4 : 2.4);
    const c = this.ctx.engine.camera.position;
    const dx = x - c.x, dy = y - c.y, dz = z - c.z;
    this.sound.tick(Math.sqrt(dx * dx + dy * dy + dz * dz));
  }

  interPos(s: number, out: THREE.Vector3, vel: THREE.Vector3): boolean {
    const r = this.inter[s];
    const w = this.weapons;
    const P = w?.pool;
    if (!r || !r.on || !w || !P || !w.isLive(r.i, r.seq)) {
      if (r) r.on = false;
      return false;
    }
    const i = r.i;
    out.set(P.px[i], P.py[i], P.pz[i]);
    vel.set(P.vx[i], P.vy[i], P.vz[i]);
    return true;
  }

  interDone(s: number, x: number, y: number, z: number): void {
    const r = this.inter[s];
    if (!r?.on) return;
    r.on = false;
    const caught = this.weapons?.removeProjectile(r.i, r.seq) ?? false;
    _v.set(x, y, z);
    const blast = this.ctx.fx.blast;
    if (blast) blast.call(this.ctx.fx, { position: _v, tier: 'small', fireball: r.threat ? 3.4 : 2.2, damage: false, legacy: false, shock: false, chunks: false, fires: false, source: 'hivemind.intercept' });
    this.render.flash(x, y, z, r.threat ? 9 : 6, 1.4, 2.0, 2.6);
    if (!caught) return;
    this.intercepts++;
    if (!r.threat) return;
    this.saves++;
    this.ctx.events.emit('hivemind.state', { what: 'intercept', detail: weaponAt(r.def)?.id ?? '' });
    if (this.realT - this.killToastT > 1.2) {
      this.killToastT = this.realT;
      const c = this.pCase;
      const dx = x - c.x, dy = y - c.y, dz = z - c.z;
      this.ctx.events.emit('toast', { text: `🛡️ ${weaponAt(r.def)?.name ?? 'Missile'} swatted ${Math.round(Math.sqrt(dx * dx + dy * dy + dz * dz))} m out · saves ${this.saves}`, ms: 1500 });
    }
  }

  partPoint(t: HiveTarget, part: number, out: THREE.Vector3): THREE.Vector3 {
    const p = t.parts[part];
    if (!p) return out.copy(t.pos);
    if (p.obj) return out.copy(p.p).applyMatrix4(p.obj.matrixWorld);
    if (!t.root) return out.copy(t.pos);
    return out.copy(p.p).applyMatrix4(t.root.matrixWorld);
  }

  // ───────────────────────────── per step ─────────────────────────────
  private refreshHost(): void {
    const h = this.ctx.control.handoff(this.hand);
    const plane = (this.ctx.game.mode as string) === 'plane' && !this.ctx.walker.active;
    this.pCase.set(h.position.x, h.position.y + (plane ? -1.8 : 1.4), h.position.z);
    this.pVel.copy(h.velocity);
    this.pFwdX = Math.sin(h.yaw);
    this.pFwdZ = Math.cos(h.yaw);
  }

  private usePlayerFrame(): void {
    this.casePos.copy(this.pCase);
    this.hostVel.copy(this.pVel);
    this.fwdX = this.pFwdX;
    this.fwdZ = this.pFwdZ;
  }

  fixedUpdate(dt: number): void {
    const { ctx } = this;
    if (ctx.game.state !== 'driving' || ctx.replay?.active) return;
    this.now += dt;
    this.frame++;
    this.rays = 0;
    this.refreshHost();
    // a teleport: the flock follows in the case
    if (this.hadCase && this.player.out && this.casePos.distanceToSquared(this.pCase) > 800 * 800) {
      const was = this.player.mode;
      this.player.dockAll();
      this.player.mode = was;
      this.usePlayerFrame();
      this.player.release(this);
      if (was === 'show') this.showPlaced = false;
    }
    this.hadCase = true;
    this.usePlayerFrame();
    this.input();
    this.stepPaint(dt);
    this.refreshTargets(this.paint.list, dt);
    if (this.pendingAttackT > 0) {
      this.pendingAttackT -= dt;
      if (this.pendingAttackT <= 0 && this.freshPainted()) this.attackPainted(false, true);
    }
    if (this.finaleT > 0) {
      this.finaleT -= dt;
      if (this.finaleT <= 0) this.runFinale();
    }
    if (this.pendingLift && (this.pendingLiftT -= dt) <= 0) {
      const t = this.pendingLift;
      this.pendingLift = null;
      if (t.used && !t.dead) this.startLift(t);
    }
    if (this.player.mode === 'escort' && this.player.out) this.stepEscort(dt);
    this.stepLift(dt);
    this.stepPeople(dt);
    if (this.warDelay > 0) {
      this.warDelay -= dt;
      if (this.warDelay <= 0) {
        this.player.war();
        for (const h of this.hostiles) if (h.sw.foe === this.player) h.sw.war();
      }
    }
    // the player's flock
    this.player.step(dt, this);
    // hostile hives: their case = the hunt point
    for (let k = this.hostiles.length - 1; k >= 0; k--) {
      const h = this.hostiles[k];
      this.stepHostile(h, dt);
    }
    this.usePlayerFrame();
    this.hits.flush(dt);
    this.freeTargets();
  }

  private input(): void {
    const inp = this.ctx.input;
    if (inp.pressed('hivemind.recall') || inp.pressed('hivemind.recallPad')) this.recall();
    if (inp.pressed('hivemind.formation')) this.nextFormation();
    if (inp.pressed('hivemind.split')) {
      if (!this.player.out) this.release();
      this.ctx.events.emit('toast', { text: `Hive: ${this.player.toggleSplit()}`, ms: 2200 });
    }
  }

  private stepPaint(dt: number): void {
    const w = this.weapons;
    const on = this.armed && !!w && w.altHeld();
    if (on && w) {
      this.paintT -= dt;
      this.xTargetsT -= dt;
      if (this.xTargetsT <= 0) {
        this.xTargetsT = 0.5;
        this.xTargets.length = 0;
        w.targets(w.aimOrigin, 2500, this.xTargets);
      }
      if (this.paintT <= 0) {
        this.paintT = 1 / 15;
        const hit = this.hs.cast(w.aimOrigin, w.aimDir, 2500, w.host?.excludeBody ?? null, true, PAINT_RAY);
        const hd = hit ? hit.distance : 2500;
        // X01 targets in a thin cone along the ray (sky planes, cars, people…)
        let took = false;
        for (const t of this.xTargets) {
          if (this.paint.count >= 12) break;
          if (t.key === 'player' || this.paint.has(t.key)) continue;
          t.refresh?.();
          _v.subVectors(t.pos, w.aimOrigin);
          const a = _v.dot(w.aimDir);
          if (a <= 0 || a > hd + t.radius + 30) continue;
          const perp2 = _v.lengthSq() - a * a;
          const lim = Math.max(t.radius, a * 0.025);
          if (perp2 < lim * lim && t.alive()) {
            if (this.addWeaponTarget(t)) took = true;
          }
        }
        if (!took && hit && this.paint.count < 12) {
          const before = this.paint.count;
          this.addHit(hit, false);
          if (this.paint.count > before) took = true;
        }
        if (took) this.sound.chirp(true);
      }
    }
    if (this.painting && !on) {
      // ALT released: the flock divides across the painted targets
      if (this.freshPainted()) this.attackPainted(false, true);
    }
    this.painting = on;
  }

  /** Live positions of targets (bodies, sky planes, X01 targets), dead ones flagged. */
  private refreshTargets(list: HiveTarget[], dt: number): void {
    const { ctx } = this;
    for (const t of list) {
      if (!t.used || t.dead) continue;
      t.t += dt;
      if (t.skyId >= 0) {
        const p = ctx.skyTraffic?.byId(t.skyId) ?? null;
        if (!p || p.gone || p.down) {
          t.dead = true;
          continue;
        }
        t.pos.copy(p.pos);
        t.vel.copy(p.vel);
        t.root = p.visual.root;
      } else if (t.bodyH >= 0) {
        const b = ctx.physics.world.getRigidBody(t.bodyH);
        if (!b) {
          t.dead = true;
          continue;
        }
        b.translation(_rt);
        t.pos.set(_rt.x, _rt.y, _rt.z);
        const lv = b.linvel(_lv);
        t.vel.set(lv.x, lv.y, lv.z);
      } else if (t.kind === 'player') {
        t.pos.copy(this.pCase);
        t.vel.copy(this.pVel);
      } else if (t.wt) {
        if (!t.wt.alive()) {
          t.dead = true;
          continue;
        }
        t.wt.refresh?.();
        t.pos.copy(t.wt.pos);
        t.vel.copy(t.wt.vel);
      }
    }
  }

  /** Painted records nobody dives on any more go back to the pool (not while painting). */
  private freeTargets(): void {
    if (this.painting || this.pendingAttackT > 0 || this.finaleT > 0) return;
    if ((this.frame & 15) !== 0) return;
    const sw = this.player;
    const L = this.paint.list;
    for (let k = 0; k < L.length; k++) {
      const t = L[k];
      if (!t.used) continue;
      if (!t.dead && t.t < 1.5) continue;
      let refs = 0;
      for (let i = 0; i < sw.n; i++) {
        if ((sw.st[i] === STAGE || sw.st[i] === DIVE) && sw.tg[i] === k) {
          refs++;
          break;
        }
      }
      if (!refs && (t.dead || t.assigned > 0 || t.t > 20)) t.used = false;
    }
  }

  private stepEscort(dt: number): void {
    const w = this.weapons;
    const P = w?.pool;
    this.interScanT -= dt;
    if (w && P && this.interScanT <= 0) {
      this.interScanT = 0.05;
      const R2 = HCFG.interceptRange * HCFG.interceptRange;
      const RT2 = HCFG.interceptRangeThreat * HCFG.interceptRangeThreat;
      const c = this.pCase;
      for (let i = 0; i < P.cap; i++) {
        if (!P.alive[i]) continue;
        const k = P.kind[i];
        if (k === 0 || k === 6) continue; // hitscan / beams: nothing to catch
        const host = P.hosts[i];
        if (!host || host.team === 'player') continue;
        // homing at YOU (S09 SAMs, P08 dogfight AAMs, hostile X01 hosts): caught far out, more drones, first in line
        const threat = P.targets[i]?.key === 'player';
        const dx = P.px[i] - c.x, dy = P.py[i] - c.y, dz = P.pz[i] - c.z;
        const d2 = dx * dx + dy * dy + dz * dz;
        if (d2 > (threat ? RT2 : R2)) continue;
        // anything else only while it flies your way (a dogfight's AAMs crossing far side are none of our business)
        if (!threat && dx * P.vx[i] + dy * P.vy[i] + dz * P.vz[i] > 0) continue;
        let known = false;
        let free = -1;
        let weak = -1;
        for (let s = 0; s < this.inter.length; s++) {
          const r = this.inter[s];
          if (r.on && r.i === i && r.seq === P.seq[i]) known = true;
          if (!r.on && free < 0) free = s;
          if (r.on && !r.threat && weak < 0) weak = s;
        }
        if (known) continue;
        // all slots busy: a threat takes a stray round's slot (its drones re-target on the next step)
        if (free < 0 && threat) free = weak;
        if (free < 0) continue;
        const r = this.inter[free];
        const was = r.on;
        r.on = true;
        r.i = i;
        r.seq = P.seq[i];
        r.threat = threat;
        r.def = P.def[i];
        if (was) continue;
        const want = threat ? HCFG.interceptDronesThreat : HCFG.interceptDrones;
        const n = this.player.intercept(free, Math.max(1, Math.min(12, want)));
        if (!n) r.on = false;
        else if (threat && this.realT - this.threatToastT > 2.5) {
          this.threatToastT = this.realT;
          const name = weaponAt(P.def[i])?.name ?? 'missile';
          this.ctx.events.emit('toast', { text: `🛡️ Hive: ${n} drones out to meet the ${name} · ${Math.round(Math.sqrt(d2))} m`, ms: 1200 });
        }
      }
    }
    // hostile drones near you: a knot of 40 peels off to fight them
    this.escortDuelT -= dt;
    if (this.escortDuelT <= 0 && this.hostiles.length) {
      this.escortDuelT = 1;
      let best: Swarm | null = null;
      let bd = 250 * 250;
      for (const h of this.hostiles) {
        if (h.sw.live === 0) continue;
        const d = h.sw.centroid.distanceToSquared(this.pCase);
        if (d < bd) (bd = d), (best = h.sw);
      }
      if (best) {
        this.player.foe = best;
        let n = 0;
        const sw = this.player;
        for (let i = 0; i < sw.n && n < 40; i++) if (sw.st[i] === FLY && sw.inActive(i)) (sw.st[i] = DUEL), (sw.tg[i] = -1), n++;
      }
    }
  }

  private stepHostile(h: HostileRec, dt: number): void {
    const sw = h.sw;
    h.t += dt;
    // the hunt point drifts toward the player (60 m above) at 45 m/s
    if (h.hunting) {
      _v.set(this.pCase.x - h.home.x, this.pCase.y + 45 - h.home.y, this.pCase.z - h.home.z);
      const d = _v.length();
      const sp = Math.min(45, d * 0.6);
      if (d > 1) _v.multiplyScalar(sp / d);
      h.vel.lerp(_v, 1 - Math.exp(-dt * 1.5));
      h.home.addScaledVector(h.vel, dt);
    } else h.vel.set(0, 0, 0);
    this.casePos.copy(h.home);
    this.hostVel.copy(h.vel);
    this.fwdX = 0;
    this.fwdZ = 0;
    h.me.used = true;
    h.me.pos.copy(this.pCase);
    h.me.vel.copy(this.pVel);
    this.refreshTargets(h.set.list, dt);
    h.waveT -= dt;
    if (h.waveT <= 0 && sw.live > 0) {
      h.waveT = HCFG.hostileWaveS;
      if (!h.hunting) {
        if (h.set.count) {
          sw.attack(h.set.list, this, true);
          h.waveT = 999;
        } else h.hunting = true;
      } else if (!sw.foe || sw.foe.live === 0) {
        // a wave dives on you
        if (!h.onMe) {
          h.set.clear();
          const t = h.set.take();
          if (t) copyTarget(h.me, t);
          h.onMe = true;
        }
        for (const t of h.set.list) if (t.used) t.want = HCFG.hostileWave;
        sw.attack(h.set.list, this, false);
      }
    }
    if (!h.hunting && h.waveT > 100) {
      // after the building dive: whoever is left hunts you
      let busy = 0;
      for (let i = 0; i < sw.n; i++) if (sw.st[i] === STAGE || sw.st[i] === DIVE) busy++;
      if (!busy && h.t > 3) {
        h.hunting = true;
        h.waveT = 2;
        h.set.clear();
        h.onMe = false;
      }
    }
    sw.step(dt, this);
    if (sw.live === 0 && h.t > 2) {
      let docked = 0;
      for (let i = 0; i < sw.n; i++) if (sw.st[i] === DOCK) docked++;
      if (docked === 0 || sw.dead >= sw.n) this.removeHostile(h);
    }
  }

  private shift(dx: number, dz: number): void {
    for (const sw of this.swarms) sw.shift(dx, dz);
    this.paint.shift(dx, dz);
    for (const h of this.hostiles) {
      h.home.x -= dx;
      h.home.z -= dz;
      h.set.shift(dx, dz);
      h.me.shift(dx, dz);
    }
    this.pCase.x -= dx;
    this.pCase.z -= dz;
    this.casePos.x -= dx;
    this.casePos.z -= dz;
    this.render.shift(dx, dz);
    this.hits.shift(dx, dz);
  }

  update(dt: number, alpha: number): void {
    const realDt = this.ctx.engine.realDt || dt;
    this.realT += realDt;
    this.render.clock = this.realT;
    const back = (1 - (alpha ?? 1)) * (1 / 60);
    this.render.update(this.swarms, this.paint.list, back, this.now, this.painting);
  }

  uiUpdate(realDt: number): void {
    const st = this.ctx.game.state;
    this.simulating = st === 'driving' || st === 'title' || st === 'menu';
    // buzz from the nearest flock
    let flying = 0;
    let bestD = Infinity;
    let speed = 0;
    const cam = this.ctx.engine.camera.position;
    for (const sw of this.swarms) {
      if (sw.live === 0) continue;
      flying += sw.live;
      const d = sw.centroid.distanceTo(cam);
      if (d < bestD) (bestD = d), (speed = sw.meanSpeed);
    }
    this.sound.update(realDt, flying, Number.isFinite(bestD) ? bestD : 1e4, speed, this.simulating);
  }

  /** Reset / Become: the player's flock docks, painted targets clear. */
  clear(): void {
    this.player.dockAll();
    this.paint.clear();
    this.hits.clear();
    this.dropLift();
    this.finaleT = -1;
    for (const r of this.inter) r.on = false;
    this.render.clearFlashes();
  }

  info(): Record<string, unknown> {
    const sw = this.player;
    let attacking = 0;
    for (let i = 0; i < sw.n; i++) if (sw.st[i] === STAGE || sw.st[i] === DIVE) attacking++;
    return {
      out: sw.out, docked: sw.docked, live: sw.live, spent: sw.spent, n: sw.n, mode: sw.mode,
      groups: sw.split ? 2 : 1, active: sw.split ? (sw.active ? 'B' : 'A') : 'all',
      attacking, painted: this.paint.count, hits: this.hits.total, applies: this.hits.applies, attacks: this.attacks,
      show: sw.mode === 'show' ? sw.showLabel : null, lifting: this.lifting ? Math.round(this.liftMass) : 0, people: this.liftRags.length, attached: sw.attached, intercepts: this.intercepts, saves: this.saves,
      hostile: this.hostiles.map((h) => ({ n: h.sw.n, live: h.sw.live, dead: h.sw.dead, hunting: h.hunting })), war: this.warOn,
    };
  }
}

function copyTarget(a: HiveTarget, b: HiveTarget): void {
  b.reset();
  b.key = a.key;
  b.kind = a.kind;
  b.label = a.label;
  b.pos.copy(a.pos);
  b.vel.copy(a.vel);
  b.radius = a.radius;
  b.wt = a.wt;
  b.bodyH = a.bodyH;
  b.skyId = a.skyId;
  for (const p of a.parts) b.parts.push(p);
  b.engines = a.engines;
  b.root = a.root;
  b.face = a.face;
  b.fc.copy(a.fc);
  b.nx = a.nx;
  b.nz = a.nz;
  b.ux = a.ux;
  b.uz = a.uz;
  b.halfW = a.halfW;
  b.top = a.top;
  b.bottom = a.bottom;
  b.want = a.want;
}
