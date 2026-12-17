import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { warmMaterials } from '../../core/warm';
import { sharedStandard } from '../../core/materials';
import { skySurface } from '../../missiles/ground';
import { SHIP_SPECS } from '../ships/config';
import type { ShipRec, ShipsSystem } from '../ships/Ships';
import { isWarship } from '../ships/types';
import { WAR_LAYOUTS, type WarLayout, type WarMount } from '../ships/models/designs/warships';
import type { WeaponTarget } from '../weapons/types';
import { DN } from './config';
import { maxRange, solve, type Solution } from './Ballistics';
import { F_LEAD, F_MAG, F_PLAYER, SK, Shells, type ShellImpact, type ShellKind } from './Shells';
import { DreadSound } from './sound';

/**
 * T7-N01 · DREADNOUGHT core: every real Tempest / Corsair gets its turrets (trained + elevated, drawn instanced: 2 draws
 * for all warships), fire orders per battery (aim point ABSOLUTE or a live target led by velocity × time of flight,
 * time-on-target holds for the fleet salvo), the rippling broadside (recoil heel + slide, muzzle fire, flattened water),
 * the shells' impacts (D01 blasts / D03 collapse through fx.blast, F09 water columns, near-miss flooding, belt armour,
 * penetrating hits), magazines (a hit near a barbette may blow the ship in two: 400 m fireball, the turret thrown up,
 * slow-mo), flak bursts on sky planes, Corsair torpedoes and parachute star shells.
 */

const DEG = Math.PI / 180;
const wrap = (a: number) => {
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
};
const gauss = () => (Math.random() + Math.random() + Math.random() - 1.5) * 1.15;

export type Battery = 'main' | 'secondary';
export type Team = 'player' | 'friendly' | 'hostile' | 'neutral';

/** A live aim: a ship (id), a sky plane (id) or you. */
export type Tgt = { kind: 'ship'; id: string } | { kind: 'sky'; id: number } | { kind: 'player' };

export interface Order {
  battery: Battery;
  /** ABSOLUTE aim point (y = height) when no target */
  ax: number;
  ay: number;
  az: number;
  tgt: Tgt | null;
  /** game clock: gives up after this; holds fire before holdUntil (time on target) */
  until: number;
  holdUntil: number;
  /** × the dispersion ellipse */
  spread: number;
  /** ride the lead shell (shell cam) */
  cam: boolean;
  /** mounts that fired (bit per mount) */
  fired: number;
  tof: number;
  range: number;
  /** LOCAL aim point this frame (lead included) */
  readonly aim: THREE.Vector3;
  ok: boolean;
}

export interface Mount {
  def: WarMount;
  /** design part index */
  part: number;
  /** root-space ring centre */
  readonly local: THREE.Vector3;
  yaw: number;
  elev: number;
  wantYaw: number;
  wantElev: number;
  /** reload left (s) */
  ready: number;
  inArc: boolean;
  /** barrels left to fire in the current ripple, timer */
  rippleN: number;
  rippleT: number;
  /** barrel recoil 0..1 per gun */
  readonly kick: Float32Array;
  /** time since the last order (s): back to rest after a while */
  idleT: number;
  tof: number;
  /** range per radian of elevation at the current solution (dispersion → elevation jitter) */
  dRdE: number;
}

export interface War {
  id: string;
  rec: ShipRec;
  type: 'dreadnought' | 'cruiser';
  lay: WarLayout;
  mounts: Mount[];
  readonly com: THREE.Vector3;
  team: Team;
  orders: { main: Order | null; secondary: Order | null };
  /** turret maths accumulator (far ships: 4 Hz) */
  acc: number;
  /** next hit on her that penetrates detonates a magazine (`dread magazine`) */
  magForce: boolean;
  salvos: number;
  flakI: number;
  torpT: number;
  /** pose this frame */
  readonly M: THREE.Matrix4;
  readonly Minv: THREE.Matrix4;
  yawS: number;
  readonly pos: THREE.Vector3;
  near: boolean;
  seen: number;
}

interface Flying {
  def: WarMount;
  readonly pos: THREE.Vector3;
  readonly vel: THREE.Vector3;
  readonly q: THREE.Quaternion;
  readonly axis: THREE.Vector3;
  rate: number;
  yaw: number;
  t: number;
  obj: THREE.Object3D;
  trail: { stop(): void } | null;
}

interface Pending {
  t: number;
  war: War;
  mount: Mount;
}

const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _a = new THREE.Vector3();
const _p = new THREE.Vector3();
const _d = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _mm = new THREE.Matrix4();
const _bm = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _one = new THREE.Vector3(1, 1, 1);
const _imp = { x: 0, y: 0, z: 0 };
const _pt = { x: 0, y: 0, z: 0 };
const SOL: Solution = { elev: 0, tof: 0, dRdE: 1 };
const BATS: readonly Battery[] = ['main', 'secondary'];
const TGTS: WeaponTarget[] = [];

const MAIN_IDS = ['dread.main', 'dread.secondary', 'dread.flak', 'dread.starshell'];
const CRUISER_IDS = ['dread.main', 'dread.flak', 'dread.torpedo', 'dread.starshell'];

export class DreadSystem implements FeatureSystem {
  readonly name = 'dreadnought';
  readonly wars = new Map<string, War>();
  readonly list: War[] = [];
  readonly shells: Shells;
  readonly sound: DreadSound;
  clock = 0;
  salvos = 0;
  magazines = 0;
  lastSalvo = { t: -1, impactIn: 0 };
  /** blown turrets by `${rootId}:${mount}` (pieces of a hull keep them gone) */
  private blown = new Set<string>();
  private pending: Pending[] = [];
  private flying: Flying[] = [];
  private houses: THREE.InstancedMesh | null = null;
  private barrels: THREE.InstancedMesh | null = null;
  private syncT = 0;
  private beatT = -1;
  private beatN = 0;
  private rumbleT = -1;
  private slowT = 0;
  private loadoutOn: string | null = null;
  private prevLoadout: string[] | null = null;
  private offs: (() => void)[] = [];
  /** the player's chosen target (V) */
  playerTgt: Tgt | null = null;
  /** hooks set by index: the shell cam and the AI */
  onLeadShell: ((war: War, seq: number, aim: THREE.Vector3, tof: number) => void) | null = null;
  onSalvoLanded: ((war: War, pos: THREE.Vector3) => void) | null = null;

  constructor(readonly ctx: GameContext) {
    this.shells = new Shells(ctx);
    this.sound = new DreadSound(ctx);
  }

  get ships(): ShipsSystem | null {
    return (this.ctx.ships as unknown as ShipsSystem | undefined) ?? null;
  }

  init(): void {
    const ctx = this.ctx;
    this.shells.init();
    this.shells.probe = (S, o, h) => this.probe(S, o, h);
    this.shells.onImpact = (hit) => this.impact(hit);
    // turrets: one house mesh + one barrel mesh for every warship
    const hg = new THREE.BoxGeometry(2, 2, 2);
    hg.translate(0, 1, 0);
    const pa = hg.getAttribute('position') as THREE.BufferAttribute;
    for (let i = 0; i < pa.count; i++) {
      const y = pa.getY(i);
      const z = pa.getZ(i);
      if (y > 1.5 && z > 0) pa.setZ(i, 0.42); // the sloped face plate
      if (y > 1.5 && z < 0) pa.setZ(i, -0.92);
    }
    hg.computeVertexNormals();
    const bg = new THREE.CylinderGeometry(0.72, 1, 1, 10, 1, false);
    bg.rotateX(Math.PI / 2);
    bg.translate(0, 0, 0.5);
    const mat = sharedStandard({ color: 0x76838f, roughness: 0.55, metalness: 0.35 });
    const bmat = sharedStandard({ color: 0x4d5660, roughness: 0.45, metalness: 0.5 });
    const shadows = !ctx.quality.isMobile && ctx.quality.level === 'high';
    const mk = (g: THREE.BufferGeometry, m: THREE.Material, cap: number, name: string) => {
      const im = new THREE.InstancedMesh(g, m, cap);
      im.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      im.count = 0;
      im.frustumCulled = false;
      im.castShadow = shadows;
      im.name = name;
      im.userData.owner = 'dreadnought';
      im.userData.noOriginShift = true;
      ctx.engine.scene.add(im);
      return im;
    };
    this.houses = mk(hg, mat, 120, 'dreadnought:turrets');
    this.barrels = mk(bg, bmat, 300, 'dreadnought:barrels');
    try {
      warmMaterials(ctx, [{ material: mat, instanced: true, shadow: shadows, geometry: hg }, { material: bmat, instanced: true, shadow: shadows, geometry: bg }]);
    } catch {
      /* best effort */
    }
    this.offs.push(
      ctx.events.on('originShift', (e) => {
        this.shells.shift(e.delta.x, e.delta.z);
        for (const f of this.flying) {
          f.pos.x -= e.delta.x;
          f.pos.z -= e.delta.z;
        }
      }),
      ctx.events.on('ships.split', (e) => this.onSplit(e.id, e.pieces)),
      ctx.events.on('shipImpact', (e) => this.onRam(e.shipId, e.other, e.energy, e.normalSpeed, e.position)),
      ctx.events.on('physicsBudget.cleanup', () => this.clearFlying()),
    );
  }

  dispose(): void {
    for (const o of this.offs) o();
    this.offs.length = 0;
    this.shells.dispose();
    this.clearFlying();
    for (const m of [this.houses, this.barrels]) {
      if (!m) continue;
      m.removeFromParent();
      m.geometry.dispose();
      m.dispose();
    }
    this.houses = this.barrels = null;
    this.ctx.game.holdTimeScale('dreadnought.mag', null);
  }

  private clearFlying(): void {
    for (const f of this.flying) {
      f.trail?.stop();
      f.obj.removeFromParent();
    }
    this.flying.length = 0;
  }

  // ─────────────────────────────── warships ───────────────────────────────

  /** The war entry of a ship id (only real Tempests / Corsairs). */
  war(id: string): War | null {
    return this.wars.get(id) ?? null;
  }

  /** The player's warship (null = not at the helm of one). */
  get mine(): War | null {
    const r = this.ships?.player.rec;
    return r && this.ctx.game.mode === 'ship' ? this.wars.get(r.id) ?? null : null;
  }

  private sync(): void {
    const sys = this.ships;
    const seen = ++this.syncT;
    if (sys) {
      for (const r of sys.recs) {
        if (r.dead || !r.rail || !isWarship(r.type)) continue;
        let w = this.wars.get(r.id);
        if (!w || w.rec !== r) {
          w = this.makeWar(r);
          this.wars.set(r.id, w);
        }
        w.seen = seen;
        if (sys.player.rec === r) w.team = 'player';
        else if (w.team === 'player') w.team = 'neutral';
      }
    }
    for (const [id, w] of this.wars) if (w.seen !== seen) this.wars.delete(id);
    this.list.length = 0;
    for (const w of this.wars.values()) this.list.push(w);
  }

  private makeWar(r: ShipRec): War {
    const rail = r.rail!;
    const tpl = rail.tpl;
    const type = r.type as 'dreadnought' | 'cruiser';
    const lay = WAR_LAYOUTS[type];
    const com = tpl.com.clone();
    const mounts: Mount[] = lay.mounts.map((def) => ({
      def,
      part: tpl.parts.findIndex((p) => p.name === def.part),
      local: new THREE.Vector3(def.x, def.y, def.z).sub(com),
      yaw: 0,
      elev: 2 * DEG,
      wantYaw: 0,
      wantElev: 2 * DEG,
      ready: 0,
      inArc: false,
      rippleN: 0,
      rippleT: 0,
      kick: new Float32Array(def.guns),
      idleT: 99,
      tof: 0,
      dRdE: 1e5,
    }));
    const old = this.wars.get(r.id);
    return {
      id: r.id, rec: r, type, lay, mounts, com, team: old?.team ?? 'neutral', orders: { main: null, secondary: null }, acc: 0,
      magForce: old?.magForce ?? false, salvos: 0, flakI: 0, torpT: 0, M: new THREE.Matrix4(), Minv: new THREE.Matrix4(), yawS: 0,
      pos: new THREE.Vector3(), near: false, seen: 0,
    };
  }

  private rootId(r: ShipRec): string {
    return r.root || r.id;
  }

  private mountGone(w: War, m: Mount): boolean {
    if (this.blown.has(`${this.rootId(w.rec)}:${m.def.name}`)) return true;
    const v = w.rec.rail?.visual;
    return !!v && m.part >= 0 && v.isHidden(m.part);
  }

  /** A hull split: the pieces keep their blown turrets hidden. */
  private onSplit(id: string, pieces: string[]): void {
    const sys = this.ships;
    if (!sys) return;
    for (const pid of pieces) {
      const r = sys.rec(pid);
      if (!r?.rail || !isWarship(r.type)) continue;
      const lay = WAR_LAYOUTS[r.type as 'dreadnought' | 'cruiser'];
      for (const d of lay.mounts) {
        if (!this.blown.has(`${this.rootId(r)}:${d.name}`) && !this.blown.has(`${id}:${d.name}`)) continue;
        const pi = r.rail.tpl.parts.findIndex((p) => p.name === d.part);
        if (pi >= 0 && d.battery === 'main') r.rail.visual.setPartHidden(pi, true);
      }
    }
  }

  // ─────────────────────────────── orders ───────────────────────────────

  /** Fire a battery of a warship at an ABSOLUTE point (ay = height) or a live target. False = no such battery. */
  order(w: War, battery: Battery, ax: number, ay: number, az: number, o: { tgt?: Tgt | null; spread?: number; cam?: boolean; holdUntil?: number } = {}): boolean {
    if (!w.mounts.some((m) => m.def.battery === battery && !this.mountGone(w, m))) return false;
    const prev = w.orders[battery];
    const ord: Order = prev ?? { battery, ax, ay, az, tgt: null, until: 0, holdUntil: 0, spread: 1, cam: false, fired: 0, tof: 0, range: 0, aim: new THREE.Vector3(), ok: false };
    ord.ax = ax;
    ord.ay = ay;
    ord.az = az;
    ord.tgt = o.tgt ?? null;
    let wait = Infinity;
    for (const m of w.mounts) if (m.def.battery === battery && !this.mountGone(w, m)) wait = Math.min(wait, m.ready);
    ord.until = this.clock + DN.orderS + Math.max(0, (o.holdUntil ?? 0) - this.clock) + Math.max(0, Number.isFinite(wait) ? wait : 0);
    ord.holdUntil = o.holdUntil ?? 0;
    ord.spread = o.spread ?? 1;
    ord.cam = !!o.cam;
    ord.fired = 0;
    ord.ok = false;
    w.orders[battery] = ord;
    this.resolveAim(w, ord);
    for (const m of w.mounts) if (m.def.battery === battery) m.idleT = 0;
    return true;
  }

  /** Seconds until the first mount of a battery has reloaded (0 = ready). */
  reloadLeft(w: War, b: Battery): number {
    let t = Infinity;
    for (const m of w.mounts) if (m.def.battery === b && !this.mountGone(w, m)) t = Math.min(t, m.ready);
    return Number.isFinite(t) ? Math.max(0, t) : 0;
  }

  /** Mounts of a battery that bear on the current order ("A ✓ B ✓ C ✗"), with reloads. */
  status(w: War, battery: Battery): string {
    let s = '';
    for (const m of w.mounts) {
      if (m.def.battery !== battery) continue;
      if (battery === 'secondary' && s.length > 40) break;
      const nm = battery === 'main' ? m.def.name : m.def.name.slice(1);
      const st = this.mountGone(w, m) ? '✗' : m.ready > 0.5 ? `⟳${Math.ceil(m.ready)}` : w.orders[battery] && !m.inArc ? '✗' : '✓';
      s += `${s ? ' ' : ''}${nm}${st}`;
    }
    return s;
  }

  /** Live LOCAL position + velocity of a target (false = gone). */
  tgtPos(t: Tgt, out: THREE.Vector3, vel: THREE.Vector3): boolean {
    const ctx = this.ctx;
    if (t.kind === 'ship') {
      const r = this.ships?.rec(t.id);
      if (!r || r.dead) return false;
      if (r.rail) {
        out.copy(r.rail.visual.root.position);
        vel.copy(r.rail.vel);
      } else {
        const off = ctx.origin.offset;
        out.set(r.ax - off.x, 0, r.az - off.z);
        vel.set(Math.sin(r.yaw) * r.v, 0, Math.cos(r.yaw) * r.v);
      }
      out.y = r.rail ? r.rail.visual.root.position.y + 4 : 2;
      return true;
    }
    if (t.kind === 'sky') {
      const p = ctx.skyTraffic?.byId(t.id);
      if (!p || p.gone) return false;
      out.copy(p.pos);
      vel.copy(p.vel);
      return true;
    }
    // you, in any mode
    const f = ctx.control.active?.focus;
    if (!f) return false;
    out.copy(f);
    vel.set(0, 0, 0);
    if (ctx.game.mode === 'car' && ctx.vehicle.active) vel.copy(ctx.vehicle.state.velocity);
    const sr = this.ships?.player.rec;
    if (ctx.game.mode === 'ship' && sr?.rail) vel.copy(sr.rail.vel);
    return true;
  }

  private resolveAim(w: War, ord: Order): void {
    const off = this.ctx.origin.offset;
    if (ord.tgt && this.tgtPos(ord.tgt, _a, _w)) {
      // lead: two passes of position + velocity × time of flight
      const tof = ord.tof > 0 ? ord.tof : Math.max(2, w.pos.distanceTo(_a) / 600);
      ord.aim.copy(_a).addScaledVector(_w, tof);
      ord.ax = _a.x + off.x;
      ord.ay = _a.y;
      ord.az = _a.z + off.z;
    } else ord.aim.set(ord.ax - off.x, ord.ay, ord.az - off.z);
  }

  private speedOf(w: War, b: Battery): number {
    return b === 'secondary' ? DN.secSpeed : w.type === 'cruiser' ? DN.cruiserSpeed : DN.mainSpeed;
  }

  /** The gun's reach (m) for a battery of this ship. */
  reach(w: War, b: Battery): number {
    return Math.min(DN.maxRange * (b === 'secondary' ? 0.55 : w.type === 'cruiser' ? 0.8 : 1), maxRange(this.speedOf(w, b), DN.drag));
  }

  // ─────────────────────────────── update ───────────────────────────────

  update(dt: number): void {
    const ctx = this.ctx;
    this.clock += dt;
    this.sync();
    this.loadout();
    const cam = ctx.engine.camera.position;
    for (const w of this.list) {
      const rail = w.rec.rail;
      if (!rail) continue;
      const root = rail.visual.root;
      w.M.compose(root.position, root.quaternion, _one);
      w.Minv.copy(w.M).invert();
      w.pos.copy(root.position);
      _v.set(0, 0, 1).applyQuaternion(root.quaternion);
      w.yawS = Math.atan2(_v.x, _v.z);
      w.near = w.pos.distanceToSquared(cam) < 6000 * 6000;
      w.acc += dt;
      const full = w.near || w.orders.main?.holdUntil;
      if (!full && w.acc < 0.25) {
        this.tickGuns(w, dt, false);
        continue;
      }
      const step = w.acc;
      w.acc = 0;
      this.aimGuns(w);
      this.tickGuns(w, step, true);
    }
    this.shells.update(dt);
    this.updatePending();
    this.updateFlying(dt);
    this.updateFlares();
    // magazine slow-mo (real time)
    if (this.slowT > 0) {
      this.slowT -= ctx.engine.realDt;
      if (this.slowT <= 0) ctx.game.holdTimeScale('dreadnought.mag', null);
    }
  }

  /** The guns' wanted bearing / elevation for the current orders (or rest). */
  private aimGuns(w: War): void {
    for (const b of BATS) {
      const ord = w.orders[b];
      if (ord && this.clock > ord.until) w.orders[b] = null;
    }
    for (const m of w.mounts) {
      const ord = w.orders[m.def.battery];
      if (!ord || this.mountGone(w, m)) {
        m.idleT += 0.25;
        if (m.idleT > 8) {
          m.wantYaw = 0;
          m.wantElev = 2 * DEG;
        }
        m.inArc = false;
        continue;
      }
      this.resolveAim(w, ord);
      // ring centre (world)
      _p.copy(m.local).applyMatrix4(w.M);
      const dx = ord.aim.x - _p.x;
      const dz = ord.aim.z - _p.z;
      const dist = Math.sqrt(dx * dx + dz * dz);
      const rel = wrap(Math.atan2(dx, dz) - w.yawS - m.def.rest);
      m.inArc = Math.abs(rel) <= m.def.arc;
      m.wantYaw = Math.max(-m.def.arc, Math.min(m.def.arc, rel));
      const v = this.speedOf(w, m.def.battery);
      const s = solve(v, DN.drag, dist, ord.aim.y - (_p.y + m.def.hy), this.reach(w, m.def.battery), SOL);
      if (!s) {
        m.inArc = false;
        m.wantElev = DN.elevMax * DEG * 0.9;
        ord.range = dist;
        continue;
      }
      m.wantElev = Math.max(DN.elevMin * DEG, Math.min(DN.elevMax * DEG, s.elev));
      m.tof = s.tof;
      ord.tof = s.tof;
      ord.range = dist;
      ord.ok = true;
      m.dRdE = s.dRdE;
    }
  }

  private tickGuns(w: War, dt: number, decide: boolean): void {
    const tr = DN.trainDegS * DEG * dt;
    const er = DN.elevDegS * DEG * dt;
    for (let i = 0; i < w.mounts.length; i++) {
      const m = w.mounts[i];
      const sec = m.def.battery === 'secondary';
      m.yaw += Math.max(-tr * (sec ? 1.6 : 1), Math.min(tr * (sec ? 1.6 : 1), m.wantYaw - m.yaw));
      m.elev += Math.max(-er * (sec ? 1.5 : 1), Math.min(er * (sec ? 1.5 : 1), m.wantElev - m.elev));
      if (m.ready > 0) m.ready -= dt;
      for (let g = 0; g < m.kick.length; g++) if (m.kick[g] > 0) m.kick[g] = Math.max(0, m.kick[g] - dt * 0.9);
      // a ripple in progress
      if (m.rippleN > 0) {
        m.rippleT -= dt;
        while (m.rippleN > 0 && m.rippleT <= 0) {
          this.fireBarrel(w, m, m.def.guns - m.rippleN);
          m.rippleN--;
          m.rippleT += DN.ripple;
        }
        continue;
      }
      if (!decide) continue;
      const ord = w.orders[m.def.battery];
      if (!ord || !ord.ok || ord.fired & (1 << i) || !m.inArc || m.ready > 0 || this.clock < ord.holdUntil || this.mountGone(w, m)) continue;
      if (Math.abs(m.wantYaw - m.yaw) > DN.layTrain * DEG || Math.abs(m.wantElev - m.elev) > DN.layElev * DEG) continue;
      // fire this turret: a ripple of its barrels
      ord.fired |= 1 << i;
      m.ready = sec ? DN.reloadSec : w.type === 'cruiser' ? DN.reloadCruiser : DN.reloadMain;
      m.rippleN = m.def.guns;
      m.rippleT = 0;
      this.turretFired(w, m, ord);
    }
    // order done once every mount that can bear has fired
    for (const b of BATS) {
      const ord = w.orders[b];
      if (!ord || !ord.fired) continue;
      let all = true;
      for (let i = 0; i < w.mounts.length; i++) {
        const m = w.mounts[i];
        if (m.def.battery !== b || this.mountGone(w, m) || !m.inArc) continue;
        if (!(ord.fired & (1 << i)) || m.rippleN > 0) all = false;
      }
      if (all) {
        w.orders[b] = null;
        w.salvos++;
        if (b === 'main') {
          this.salvos++;
          this.lastSalvo.t = this.clock;
          this.lastSalvo.impactIn = ord.tof;
        }
      }
    }
  }

  /** One turret starts its ripple: muzzle blast, flattened water, shake, sound; the lead shell may get the cam. */
  private turretFired(w: War, m: Mount, ord: Order): void {
    const ctx = this.ctx;
    const fx = ctx.fx;
    _p.copy(m.local).applyMatrix4(w.M);
    const yawW = w.yawS + m.def.rest + m.yaw;
    const fxN = Math.sin(yawW);
    const fzN = Math.cos(yawW);
    const big = m.def.battery === 'secondary' ? 0.25 : w.type === 'cruiser' ? 0.5 : 1;
    const cam = ctx.engine.camera.position;
    const dCam = _p.distanceTo(cam);
    this.sound.gun(_p, big);
    if (dCam < 9000) {
      // muzzle fire + smoke cloud in front of the turret
      const reach = m.def.hz + m.def.barrel + 6;
      _a.set(_p.x + fxN * reach, _p.y + m.def.hy + Math.sin(m.elev) * m.def.barrel, _p.z + fzN * reach);
      fx.explosionEx?.({ position: _a, radius: 7 * big + 2, kind: 'secondary', light: false });
      fx.smoke(_a, 2.5 * big + 0.5);
      fx.flash?.(_a.x, _a.y, _a.z, 30 * big + 4, 9, 260 * big + 60);
      if (big >= 0.5 && dCam < 4000) {
        // the blast flattens the sea in a fan on the firing side
        const level = skySurface(ctx, _p.x + fxN * 60, _p.z + fzN * 60);
        fx.waterRing?.({ x: _p.x + fxN * 50, z: _p.z + fzN * 50, waterY: level, amp: 0.7 * big, width: 22, speed: 80, life: 2.2 });
        for (let k = 1; k <= 3; k++) {
          _a.set(_p.x + fxN * (35 + k * 30) + (Math.random() - 0.5) * 30, level, _p.z + fzN * (35 + k * 30) + (Math.random() - 0.5) * 30);
          _w.set(fxN * 25, 6, fzN * 25);
          fx.splash?.({ position: _a, velocity: _w, size: 4 * big });
        }
      }
      if (dCam < 1500) ctx.cameraRig.shake(0.5 * big * (1 - dCam / 1500) + 0.08, 0.7);
    }
  }

  /** One barrel fires: the shell (dispersion, inherit), recoil on the hull. */
  private fireBarrel(w: War, m: Mount, g: number): void {
    const ord = w.orders[m.def.battery] ?? null;
    const rail = w.rec.rail;
    if (!rail) return;
    const sec = m.def.battery === 'secondary';
    const kind: ShellKind = sec ? SK.sec : w.type === 'cruiser' ? SK.cruiser : SK.main;
    const v = this.speedOf(w, m.def.battery);
    const range = ord?.range ?? 10000;
    const spread = ord?.spread ?? 1;
    const dRdE = m.dRdE;
    const e = m.elev + (gauss() * DN.dispLong * range * spread) / dRdE;
    const yawW = w.yawS + m.def.rest + m.yaw + gauss() * DN.dispWide * spread;
    const ce = Math.cos(e);
    _d.set(Math.sin(yawW) * ce, Math.sin(e), Math.cos(yawW) * ce);
    // muzzle: ring → barrel g offset → along the barrel
    const off = (g - (m.def.guns - 1) / 2) * m.def.gap;
    const cy = Math.cos(yawW);
    const sy = Math.sin(yawW);
    _p.copy(m.local).applyMatrix4(w.M);
    _p.x += cy * off + _d.x * (m.def.barrel + m.def.hz * 0.5);
    _p.y += m.def.hy * 1.05 + _d.y * m.def.barrel;
    _p.z += -sy * off + _d.z * (m.def.barrel + m.def.hz * 0.5);
    const sv = rail.vel;
    let flags = 0;
    if (w.team === 'player') flags |= F_PLAYER;
    if (ord?.cam && g === 0) flags |= F_LEAD;
    const seq = this.shells.spawn(kind, _p.x, _p.y, _p.z, _d.x * v + sv.x, _d.y * v + sv.y, _d.z * v + sv.z, Number(w.id) || -1, flags, 0, m.tof);
    if (seq > 0 && flags & F_LEAD && ord) {
      ord.cam = false;
      this.onLeadShell?.(w, seq, ord.aim, m.tof);
    }
    m.kick[g] = 1;
    // recoil: a share of the broadside's sideways Δv at the turret (it heels the ship away and slides her)
    const b = rail.body;
    const f = rail.float;
    if (b && f && rail.mode === 'free' && !sec) {
      const share = DN.recoilDv / (w.type === 'cruiser' ? 6 : 9);
      const J = f.physMass * share * (w.type === 'cruiser' ? 0.6 : 1);
      _imp.x = -Math.sin(yawW) * J;
      _imp.y = 0;
      _imp.z = -Math.cos(yawW) * J;
      _a.copy(m.local).applyMatrix4(w.M);
      _pt.x = _a.x;
      _pt.y = _a.y + m.def.hy;
      _pt.z = _a.z;
      try {
        b.applyImpulseAtPoint(_imp, _pt, true);
      } catch {
        /* body gone */
      }
    }
  }

  // ─────────────────────────────── special weapons ───────────────────────────────

  /** One flak round from the next flak mount toward a LOCAL point (a sky target is led and fused on). */
  flak(w: War, at: THREE.Vector3, tgt: Tgt | null): void {
    const n = w.lay.flak.length;
    if (!n) return;
    const fm = w.lay.flak[w.flakI++ % n];
    _p.set(fm[0], fm[1], fm[2]).sub(w.com).applyMatrix4(w.M);
    _a.copy(at);
    if (tgt && this.tgtPos(tgt, _a, _w)) {
      const tof = _a.distanceTo(_p) / DN.flakSpeed;
      _a.addScaledVector(_w, tof * 1.05);
    }
    const dist = _a.distanceTo(_p);
    const tof = dist / (DN.flakSpeed * 0.85);
    _d.copy(_a).sub(_p);
    _d.y += 0.5 * 9.81 * tof * tof;
    _d.normalize();
    // a little scatter: the sky fills with bursts
    _d.x += (Math.random() - 0.5) * 0.02;
    _d.y += (Math.random() - 0.5) * 0.02;
    _d.z += (Math.random() - 0.5) * 0.02;
    _d.normalize();
    const sv = w.rec.rail?.vel ?? _v.set(0, 0, 0);
    const v = DN.flakSpeed;
    this.shells.spawn(SK.flak, _p.x + _d.x * 2, _p.y + _d.y * 2, _p.z + _d.z * 2, _d.x * v + sv.x, _d.y * v + sv.y, _d.z * v + sv.z, Number(w.id) || -1, w.team === 'player' ? F_PLAYER : 0, Math.max(0.6, Math.min(12, tof)));
    if (Math.random() < 0.35) this.sound.gun(_p, 0.12);
  }

  /** A star shell toward a LOCAL point: it bursts ~500 m over it and hangs under a parachute for 40 s. */
  starShell(w: War, at: THREE.Vector3): boolean {
    const m = w.mounts.find((x) => x.def.battery === 'secondary' && !this.mountGone(w, x)) ?? w.mounts[0];
    if (!m) return false;
    _p.copy(m.local).applyMatrix4(w.M);
    _p.y += m.def.hy + 2;
    const dx = at.x - _p.x;
    const dz = at.z - _p.z;
    const dist = Math.max(400, Math.min(12000, Math.sqrt(dx * dx + dz * dz)));
    const v = 520;
    // a high lob: 50° up, it reaches the target area at its apex-ish
    const e = 50 * DEG;
    const h = Math.atan2(dx, dz);
    const tApex = (v * Math.sin(e)) / 9.81;
    const vs = Math.min(v, (dist / Math.max(1, tApex)) / Math.cos(e));
    _d.set(Math.sin(h) * Math.cos(e), Math.sin(e), Math.cos(h) * Math.cos(e));
    this.shells.spawn(SK.star, _p.x, _p.y, _p.z, _d.x * vs, _d.y * vs, _d.z * vs, Number(w.id) || -1, 0, tApex * 0.92);
    this.sound.gun(_p, 0.2);
    return true;
  }

  /** Corsair: a spread of 4 torpedoes from the mount facing the LOCAL point. */
  torpedoes(w: War, at: THREE.Vector3): boolean {
    if (!w.lay.torpedo.length || this.clock < w.torpT) return false;
    w.torpT = this.clock + 12;
    const h = Math.atan2(at.x - w.pos.x, at.z - w.pos.z);
    const side = Math.sin(wrap(h - w.yawS)) >= 0 ? 1 : -1;
    const tm = w.lay.torpedo.find((t) => t[3] === side) ?? w.lay.torpedo[0];
    _p.set(tm[0] + side * 4, tm[1], tm[2]).sub(w.com).applyMatrix4(w.M);
    const level = skySurface(this.ctx, _p.x, _p.z);
    const v = 23; // 45 kn
    for (let i = 0; i < 4; i++) {
      const a = h + (i - 1.5) * 2.2 * DEG;
      this.shells.spawn(SK.torp, _p.x + Math.sin(a) * 8, level - 1.5, _p.z + Math.cos(a) * 8, Math.sin(a) * v, 0, Math.cos(a) * v, Number(w.id) || -1, w.team === 'player' ? F_PLAYER : 0, 150);
      _a.set(_p.x + Math.sin(a) * 8, level, _p.z + Math.cos(a) * 8);
      _w.set(Math.sin(a) * 10, 4, Math.cos(a) * 10);
      this.ctx.fx.splash?.({ position: _a, velocity: _w, size: 2 });
    }
    return true;
  }

  // ─────────────────────────────── shells: probe + impacts ───────────────────────────────

  /** Per step: flak fuses / proximity, star-shell bursts, direct hits on ships. */
  private probe(S: Float32Array, o: number, _h: number): boolean {
    const kind = S[o + 7] as ShellKind;
    const t = S[o + 6];
    if (kind === SK.star) {
      if (t > S[o + 13] && t - _h <= S[o + 13]) {
        _p.set(S[o], S[o + 1], S[o + 2]);
        this.ctx.fx.dust(_p, 0.6, 0xfff6e0);
      }
      return false;
    }
    if (kind === SK.flak) return this.flakProbe(S, o, t);
    const y = S[o + 1];
    // ships: only low shells (below the tallest mast) can hit one
    if (y > 160) return false;
    const sys = this.ships;
    if (!sys) return false;
    const owner = S[o + 8];
    for (const r of sys.recs) {
      const rail = r.rail;
      if (!rail || r.dead) continue;
      const root = rail.visual.root.position;
      const L = SHIP_SPECS[r.type].L;
      const dx = S[o] - root.x;
      const dz = S[o + 2] - root.z;
      const R = L * 0.55 + 10;
      if (dx * dx + dz * dz > R * R) continue;
      if (Number(r.id) === owner && t < 4) continue;
      // into the hull's frame
      _q.copy(rail.visual.root.quaternion).invert();
      _v.set(dx, S[o + 1] - root.y, dz).applyQuaternion(_q);
      const tpl = rail.tpl;
      const hb = SHIP_SPECS[r.type].deckB * 0.5;
      const zN = _v.z / (L * 0.5);
      if (Math.abs(zN) > 1) continue;
      const taper = 1 - zN * zN * zN * zN;
      const keel = -tpl.com.y;
      const above = _v.y > tpl.deckY + 2;
      const half = (above ? hb * 0.45 : hb) * Math.max(0.1, taper);
      if (Math.abs(_v.x) > half || _v.y < keel || _v.y > tpl.topY) continue;
      if (above && !this.superAt(r, _v)) continue;
      _p.set(S[o], S[o + 1], S[o + 2]);
      _w.set(S[o + 3], S[o + 4], S[o + 5]);
      this.shipHit(r, kind, _p, _w, _v, S[o + 9], owner);
      return true;
    }
    return false;
  }

  /** Is a root-space point (above the deck) inside one of the ship's superstructure / funnel / turret boxes? */
  private superAt(r: ShipRec, lp: THREE.Vector3): boolean {
    const tpl = r.rail!.tpl;
    for (const p of tpl.parts) {
      if (p.kind === 'hull') continue;
      const c = p.boxCenter;
      const h = p.halfExtents;
      if (Math.abs(lp.x - c.x) < h.x + 1 && Math.abs(lp.y - c.y) < h.y + 1 && Math.abs(lp.z - c.z) < h.z + 1) return true;
    }
    return false;
  }

  private flakProbe(S: Float32Array, o: number, t: number): boolean {
    const ctx = this.ctx;
    const sky = ctx.skyTraffic;
    let burst = t >= S[o + 13];
    let hitId = -1;
    if (sky) {
      const all = sky.all();
      for (let i = 0; i < all.length; i++) {
        const p = all[i];
        if (p.gone) continue;
        const dx = p.pos.x - S[o];
        const dy = p.pos.y - S[o + 1];
        const dz = p.pos.z - S[o + 2];
        if (dx * dx + dy * dy + dz * dz < 32 * 32) {
          burst = true;
          hitId = p.id;
          break;
        }
      }
    }
    if (!burst) return false;
    _p.set(S[o], S[o + 1], S[o + 2]);
    // the black burst
    const fx = ctx.fx;
    if (ctx.quality.isMobile ? Math.random() < 0.5 : true) {
      fx.dust(_p, 0.7, 0x26262a);
      fx.flash?.(_p.x, _p.y, _p.z, 6, 14, 120);
    }
    if (hitId >= 0 && sky) {
      const parts = ['wingL1', 'wingR1', 'engine1', 'engine2', 'fuselageCenter', 'wingL2', 'wingR2', 'tailCone'];
      sky.damage(hitId, parts[(Math.random() * parts.length) | 0], 70);
      if (Math.random() < 0.3) sky.damage(hitId, parts[(Math.random() * parts.length) | 0], 70);
    }
    return true;
  }

  /** A direct hit on a ship: belt armour, penetration, flooding, fire, magazines. */
  private shipHit(r: ShipRec, kind: ShellKind, pos: THREE.Vector3, vel: THREE.Vector3, lp: THREE.Vector3, flags: number, owner: number): void {
    const ctx = this.ctx;
    const sys = this.ships!;
    const rail = r.rail!;
    const sp = vel.length() || 1;
    // the plate it struck: deck (from above) or the side belt
    _q.copy(rail.visual.root.quaternion).invert();
    _a.copy(vel).applyQuaternion(_q);
    const deck = lp.y > rail.tpl.deckY - 0.5;
    const ang = Math.asin(Math.min(1, Math.abs(deck ? _a.y : _a.x) / sp)) / DEG;
    const isMain = kind === SK.main || kind === SK.cruiser;
    const pen = kind === SK.torp || (isMain && ang > DN.penetrateDeg) || (kind === SK.sec && ang > 55);
    const k = kind === SK.main ? 1 : kind === SK.cruiser ? 0.45 : kind === SK.torp ? 1.5 : 0.15;
    if (kind === SK.torp) {
      // under the keel: a huge hole, a column of water, sometimes the back breaks at once
      _p.copy(pos);
      ctx.fx.waterImpact?.({ position: _p, velocity: _w.set(0, 60, 0), size: 22, cls: 'huge', source: 'dreadnought.torpedo' });
      sys.damage(r.id, { point: _p.set(pos.x, pos.y - 3, pos.z), area: 16, energy: 6e7 });
      ctx.fx.blast?.({ position: pos, tier: 'medium', radius: 18, source: 'dreadnought.torpedo', chunks: false, fires: false });
      if (Math.random() < 0.25) {
        const u = (lp.z - rail.tpl.sternZ) / (rail.tpl.bowZ - rail.tpl.sternZ);
        sys.split(r.id, u);
      }
      this.landed(owner, pos);
      return;
    }
    if (pen) {
      // the fuse delay: it bursts inside, a few metres in
      _p.copy(vel).multiplyScalar(5 / sp).add(pos);
      sys.damage(r.id, { point: _p, area: DN.penetrateHole * k, energy: DN.penetrateEnergy * k });
      ctx.fx.blast?.({ position: pos, tier: isMain ? 'medium' : 'small', radius: isMain ? 14 * k + 6 : 5, impulse: 10, source: 'dreadnought', dir: _w.copy(vel).multiplyScalar(1 / sp) });
      this.magazineCheck(r, lp, flags, isMain);
    } else {
      // ricochet off the belt: sparks and a dent
      _w.set(0, 1, 0);
      ctx.fx.sparks(pos, _w, 2.5 * k + 0.5);
      ctx.fx.blast?.({ position: pos, tier: 'small', radius: 6 * k + 2, impulse: 4, source: 'dreadnought', chunks: false, fires: false });
      if (flags & F_PLAYER && isMain) ctx.events.emit('toast', { text: `↩ ${Math.round(ang)}° · the belt armour held: hit her square on`, ms: 1400 });
    }
    if (flags & F_PLAYER && isMain && pen) ctx.events.emit('toast', { text: `🎯 HIT · ${SHIP_SPECS[r.type].name} #${r.id}`, ms: 1200 });
    this.landed(owner, pos);
  }

  /** A penetrating hit near a barbette: 22 % (forced / bunker buster: 100 %) the magazine goes. */
  private magazineCheck(r: ShipRec, lp: THREE.Vector3, flags: number, isMain: boolean): void {
    if (!isWarship(r.type) || !isMain) return;
    const w = this.wars.get(r.id);
    if (!w) return;
    let best: Mount | null = null;
    let bd = Infinity;
    for (const m of w.mounts) {
      if (m.def.battery !== 'main' || this.mountGone(w, m)) continue;
      const d = Math.abs(lp.z - m.local.z) - m.def.hz;
      if (d < bd) {
        bd = d;
        best = m;
      }
    }
    if (!best) return;
    const forced = w.magForce || !!(flags & F_MAG);
    if (!forced && (bd > DN.magReach || Math.random() > DN.magChance)) return;
    w.magForce = false;
    if (this.pending.some((p) => p.war === w && p.mount === best)) return;
    this.pending.push({ t: this.clock + DN.magDelay, war: w, mount: best });
  }

  private updatePending(): void {
    for (let i = this.pending.length - 1; i >= 0; i--) {
      const p = this.pending[i];
      if (this.clock < p.t) continue;
      this.pending.splice(i, 1);
      this.detonate(p.war, p.mount);
    }
  }

  /** Force the magazine of mount `name` (default the fullest forward one) of a warship now. */
  detonateNow(w: War, name?: string): boolean {
    const m = w.mounts.find((x) => x.def.battery === 'main' && !this.mountGone(w, x) && (!name || x.def.name === name.toUpperCase()));
    if (!m) return false;
    this.pending.push({ t: this.clock + DN.magDelay, war: w, mount: m });
    return true;
  }

  /** THE MAGAZINE: a 400 m fireball, the turret thrown up, the hull blown in two, slow-mo. */
  private detonate(w: War, m: Mount): void {
    const ctx = this.ctx;
    const sys = this.ships;
    const rail = w.rec.rail;
    if (!sys || !rail || w.rec.dead || this.mountGone(w, m)) return;
    const fx = ctx.fx;
    this.magazines++;
    _p.set(m.local.x, m.def.magY - w.com.y, m.local.z).applyMatrix4(w.M);
    const pos = _p.clone();
    const cam = ctx.engine.camera.position;
    const dCam = pos.distanceTo(cam);
    // the flash and the column of fire
    fx.flash?.(pos.x, pos.y + 60, pos.z, 120, 1.2, 4000);
    fx.blast?.({ position: _a.copy(pos).setY(pos.y + 12), tier: 'huge', radius: 110, impulse: 40, source: 'dreadnought.magazine' });
    fx.explosionEx?.({ position: _a.copy(pos).setY(pos.y + 40), radius: DN.magFireball * 0.6, kind: 'plane', nearSurface: 'water', light: true });
    fx.explosionEx?.({ position: _a.copy(pos).setY(pos.y + 170), radius: DN.magFireball, kind: 'secondary', light: false });
    fx.explosionEx?.({ position: _a.copy(pos).setY(pos.y + 330), radius: DN.magFireball * 0.7, kind: 'secondary', light: false });
    fx.plume?.({ position: _a.copy(pos), kind: 'mushroom', height: 900, width: 420, life: 240, source: 'dreadnought.magazine' });
    fx.waterImpact?.({ position: _a.copy(pos), velocity: _w.set(0, 80, 0), size: 40, cls: 'huge', hot: true, source: 'dreadnought.magazine' });
    fx.fuelFire?.({ position: _a.copy(pos), size: 70, duration: 90, onWater: true });
    this.sound.roar(pos);
    ctx.cameraRig.shake(Math.max(0.2, 1.2 - dCam / 8000), 2.5);
    ctx.events.emit('bigMoment', { position: pos, score: 1, kind: 'magazine', radius: 400 });
    ctx.events.emit('dreadnought.magazine', { id: w.id, turret: m.def.name, position: pos });
    if (dCam < DN.magSlowNear) {
      ctx.game.holdTimeScale('dreadnought.mag', DN.magSlowScale);
      this.slowT = DN.magSlowS;
    }
    ctx.events.emit('toast', { text: `💥 MAGAZINE · ${SHIP_SPECS[w.type].name} #${w.id} turret ${m.def.name} went up`, ms: 3000 });
    // the turret leaves: a 900 t drum spinning 300 m up
    this.blown.add(`${this.rootId(w.rec)}:${m.def.name}`);
    if (m.part >= 0) rail.visual.setPartHidden(m.part, true);
    this.throwTurret(w, m);
    // the hull goes in two at the turret's station (and floods fast)
    sys.damage(w.id, { point: pos, area: 40, energy: 2e8 });
    const u = (m.local.z - rail.tpl.sternZ) / (rail.tpl.bowZ - rail.tpl.sternZ);
    sys.split(w.id, Math.max(0.05, Math.min(0.95, u)));
  }

  private throwTurret(w: War, m: Mount): void {
    if (this.flying.length >= 4) {
      const f = this.flying.shift()!;
      f.trail?.stop();
      f.obj.removeFromParent();
    }
    _p.copy(m.local).applyMatrix4(w.M);
    const obj = new THREE.Object3D();
    obj.name = 'dreadnought:turretFlying';
    obj.userData.owner = 'dreadnought';
    obj.userData.noOriginShift = true;
    obj.position.copy(_p);
    this.ctx.engine.scene.add(obj);
    const a = Math.random() * Math.PI * 2;
    const f: Flying = {
      def: m.def,
      pos: _p.clone(),
      vel: new THREE.Vector3(Math.sin(a) * 18, 78 + Math.random() * 10, Math.cos(a) * 18),
      q: new THREE.Quaternion().setFromAxisAngle(_v.set(0, 1, 0), w.yawS + m.def.rest + m.yaw),
      axis: new THREE.Vector3(Math.random() - 0.5, 0.2, Math.random() - 0.5).normalize(),
      rate: 1.1 + Math.random() * 0.8,
      yaw: 0,
      t: 0,
      obj,
      trail: this.ctx.fx.attachTrail?.(obj, new THREE.Vector3(), { fire: 1, smoke: 1, size: 9 }) ?? null,
    };
    this.flying.push(f);
  }

  private updateFlying(dt: number): void {
    for (let i = this.flying.length - 1; i >= 0; i--) {
      const f = this.flying[i];
      f.t += dt;
      f.vel.y -= 9.81 * dt;
      f.pos.addScaledVector(f.vel, dt);
      _q.setFromAxisAngle(f.axis, f.rate * dt);
      f.q.premultiply(_q);
      f.obj.position.copy(f.pos);
      if (f.t < 1) continue;
      const sy = skySurface(this.ctx, f.pos.x, f.pos.z);
      if (f.pos.y > sy) continue;
      // down: a giant splash (or a crater)
      _a.copy(f.pos).setY(sy);
      if (this.ctx.fx.waterImpact) this.ctx.fx.waterImpact({ position: _a, velocity: f.vel, size: 26, cls: 'huge', source: 'dreadnought.turret' });
      this.ctx.fx.blast?.({ position: _a, tier: 'medium', radius: 24, source: 'dreadnought.turret' });
      f.trail?.stop();
      f.obj.removeFromParent();
      this.flying.splice(i, 1);
    }
  }

  /** Star shells burning under their parachute borrow a pooled light. */
  private updateFlares(): void {
    const S = this.shells.S;
    const borrow = this.ctx.fx.borrowLight;
    if (!borrow) return;
    let k = 0;
    for (let i = 0; i < this.shells.n && k < 2; i++) {
      const o = i * 16;
      if (S[o + 7] !== SK.star || S[o + 6] < S[o + 13]) continue;
      k++;
      borrow.call(this.ctx.fx, S[o], S[o + 1], S[o + 2], 40, 1, 0.95, 0.82, 1400);
    }
  }

  /** Land / water / object impacts of the guns. */
  private impact(h: ShellImpact): void {
    const ctx = this.ctx;
    const fx = ctx.fx;
    const kind = h.kind;
    if (kind === SK.flak || kind === SK.star) return;
    const big = kind === SK.main ? 1 : kind === SK.cruiser ? 0.5 : kind === SK.torp ? 0.7 : 0.25;
    const cam = ctx.engine.camera.position;
    const dCam = h.pos.distanceTo(cam);
    if (h.what === 'water') {
      fx.waterImpact?.({ position: h.pos, velocity: h.vel, size: 16 * big + 3, cls: big >= 1 ? 'huge' : big >= 0.5 ? 'big' : 'splash', source: 'dreadnought' });
      // near misses: the shock opens a ship's seams
      if (big >= 0.5) this.nearMiss(h.pos, big);
      if (dCam < 1200) this.sound.whistle(h.pos, 0.6, big);
    } else {
      // land: a blast (D01 → D03 collapse) with a fireball for the first few of a beat, dust for all
      const R = kind === SK.main ? DN.blastRadius : kind === SK.cruiser || kind === SK.torp ? DN.blastRadiusCruiser : DN.blastRadiusSec;
      if (this.clock - this.beatT > 0.3) {
        this.beatT = this.clock;
        this.beatN = 0;
      }
      const show = this.beatN++ < (ctx.quality.isMobile ? 3 : DN.fireballsPerBeat);
      if (show && fx.blast) {
        fx.blast({ position: h.pos, tier: big >= 1 ? 'medium' : 'small', radius: R, impulse: DN.blastImpulse * big + 6, dp: DN.blastDp * big, source: 'dreadnought', collider: h.collider >= 0 ? h.collider : undefined, normal: h.normal, sound: dCam < 9000 });
      } else {
        ctx.damage?.apply({ position: h.pos, radius: R, impulse: DN.blastImpulse * big + 6, kind: 'explosion', source: 'dreadnought', damage: DN.blastDp * big, legacyEvent: true });
        if (dCam < 6000) fx.explosion(h.pos, 1.2 * big + 0.4);
      }
      if (dCam < 8000) fx.dust(h.pos, 2.5 * big + 0.5, 0xc9b99a);
      if (big >= 1 && dCam > 2500) fx.plume?.({ position: h.pos, kind: 'smoke', height: 260, width: 90, life: 100, glow: 0.5, source: 'dreadnought' });
    }
    if (dCam > 4000 && big >= 0.5 && this.clock - this.rumbleT > 0.8) {
      this.rumbleT = this.clock;
      this.sound.rumble(h.pos, 6);
    }
    this.landed(h.owner, h.pos);
  }

  private landed(owner: number, pos: THREE.Vector3): void {
    if (!this.onSalvoLanded) return;
    const w = this.wars.get(String(owner));
    if (w) this.onSalvoLanded(w, pos);
  }

  private nearMiss(p: THREE.Vector3, big: number): void {
    const sys = this.ships;
    if (!sys) return;
    for (const r of sys.recs) {
      const rail = r.rail;
      if (!rail || r.dead) continue;
      const root = rail.visual.root.position;
      const L = SHIP_SPECS[r.type].L;
      const dx = p.x - root.x;
      const dz = p.z - root.z;
      const R = L * 0.5 + DN.nearMiss;
      if (dx * dx + dz * dz > R * R) continue;
      // distance to the hull's centreline segment
      _v.set(0, 0, 1).applyQuaternion(rail.visual.root.quaternion);
      const along = Math.max(-L / 2, Math.min(L / 2, dx * _v.x + dz * _v.z));
      const cx = root.x + _v.x * along;
      const cz = root.z + _v.z * along;
      const side = Math.sqrt((p.x - cx) ** 2 + (p.z - cz) ** 2) - SHIP_SPECS[r.type].B * 0.5;
      if (side > DN.nearMiss) continue;
      _a.set(cx + (p.x - cx) * 0.3, root.y - 2, cz + (p.z - cz) * 0.3);
      sys.damage(r.id, { point: _a, area: DN.nearMissHole * big * (1 - Math.max(0, side) / DN.nearMiss) + 0.3, energy: 3e6 * big });
    }
  }

  // ─────────────────────────────── ram mode ───────────────────────────────

  /** A dreadnought's armoured bow at speed splits what it rams (SH03 split). */
  private onRam(shipId: string, other: string, energy: number, vn: number, pos: THREE.Vector3): void {
    const sys = this.ships;
    const me = sys?.rec(shipId);
    if (!sys || !me || me.type !== 'dreadnought' || vn < 5 || energy < 3e8) return;
    const m = /ship #(\d+)/.exec(other);
    if (!m) return;
    const r = sys.rec(m[1]);
    if (!r?.rail || r.dead || r.type === 'driftcity') return;
    const tpl = r.rail.tpl;
    _q.copy(r.rail.visual.root.quaternion).invert();
    _v.copy(pos).sub(r.rail.visual.root.position).applyQuaternion(_q);
    const u = (_v.z - tpl.sternZ) / (tpl.bowZ - tpl.sternZ);
    if (sys.split(r.id, Math.max(0.1, Math.min(0.9, u)))) {
      this.ctx.events.emit('toast', { text: `⚔️ RAMMED · the Tempest's bow cut ${SHIP_SPECS[r.type].name} in two`, ms: 2600 });
      this.ctx.events.emit('bigMoment', { position: pos, score: 0.9, kind: 'ram' });
    }
  }

  // ─────────────────────────────── player loadout ───────────────────────────────

  /** At a Tempest / Corsair helm the ship host gets the batteries; leaving restores the old ship loadout. */
  private loadout(): void {
    const W = this.ctx.weapons;
    if (!W) return;
    const me = this.mine;
    const want = me ? me.type : null;
    if (want === this.loadoutOn) return;
    if (want) {
      if (!this.loadoutOn) {
        const L = W.loadout;
        this.prevLoadout = L && L.host === 'ship' ? L.slots.map((s) => s.def.id) : null;
      }
      W.setLoadout('ship', want === 'cruiser' ? CRUISER_IDS : MAIN_IDS);
      W.select('dread.main');
    } else {
      // back to the old ship loadout (none saved: every weapon a ship may carry)
      const ids = this.prevLoadout?.length ? this.prevLoadout : (W.defs ?? []).filter((d) => d.hosts.includes('ship')).map((d) => d.id);
      if (ids.length) W.setLoadout('ship', ids);
    }
    this.loadoutOn = want;
  }

  // ─────────────────────────────── targets (V) ───────────────────────────────

  /** Next target in the arc of your ship: ships, sky planes, buildings (LOCAL). */
  nextTarget(w: War): string {
    const W = this.ctx.weapons;
    if (!W) return 'no weapon system';
    W.targets(w.pos, this.reach(w, 'main'), TGTS);
    const cands = TGTS.filter((t) => (t.kind === 'ship' || t.kind === 'plane' || t.kind === 'building') && t.pos.distanceTo(w.pos) > 400);
    cands.sort((a, b) => a.pos.distanceToSquared(w.pos) - b.pos.distanceToSquared(w.pos));
    if (!cands.length) {
      this.playerTgt = null;
      return 'nothing in range';
    }
    const cur = this.playerTgt;
    const keyOf = (t: WeaponTarget) => t.key;
    let i = 0;
    if (cur) {
      const ck = cur.kind === 'ship' ? `ship:${cur.id}` : cur.kind === 'sky' ? `sky:${cur.id}` : '';
      const j = cands.findIndex((t) => keyOf(t) === ck);
      if (j >= 0) i = (j + 1) % cands.length;
    }
    const t = cands[i];
    if (t.kind === 'ship') this.playerTgt = { kind: 'ship', id: t.key.replace(/^ship:/, '') };
    else if (t.kind === 'plane' && t.skyId !== undefined) this.playerTgt = { kind: 'sky', id: t.skyId };
    else this.playerTgt = null;
    if (!this.playerTgt) {
      // a building: a fixed aim point
      const off = this.ctx.origin.offset;
      this.fixedMark = { ax: t.pos.x + off.x, ay: t.pos.y, az: t.pos.z + off.z };
    } else this.fixedMark = null;
    return `${t.label} · ${(t.pos.distanceTo(w.pos) / 1000).toFixed(1)} km`;
  }

  /** A building picked with V (ABSOLUTE). */
  fixedMark: { ax: number; ay: number; az: number } | null = null;

  // ─────────────────────────────── render ───────────────────────────────

  /** Turret houses + barrels (instanced), shells. Once per frame. */
  render(): void {
    this.shells.render();
    const H = this.houses;
    const B = this.barrels;
    if (!H || !B) return;
    let nh = 0;
    let nb = 0;
    for (const w of this.list) {
      const rail = w.rec.rail;
      if (!rail || !rail.visual.root.visible || rail.visual.lod === 2 || !rail.visual.root.parent) continue;
      for (const m of w.mounts) {
        if (this.mountGone(w, m)) continue;
        if (nh >= H.instanceMatrix.count || nb + m.def.guns > B.instanceMatrix.count) break;
        _mm.makeRotationY(m.def.rest + m.yaw).setPosition(m.local);
        _mm.premultiply(w.M);
        nh = this.putHouse(H, nh, _mm, m.def);
        nb = this.putBarrels(B, nb, _mm, m, m.elev);
      }
    }
    for (const f of this.flying) {
      if (nh >= H.instanceMatrix.count) break;
      _mm.compose(f.pos, f.q, _one);
      nh = this.putHouse(H, nh, _mm, f.def);
      for (let g = 0; g < f.def.guns && nb < B.instanceMatrix.count; g++) nb = this.putBarrel(B, nb, _mm, f.def, g, 0.2 + g * 0.15, 0);
    }
    H.count = nh;
    B.count = nb;
    H.instanceMatrix.needsUpdate = true;
    B.instanceMatrix.needsUpdate = true;
  }

  private putHouse(H: THREE.InstancedMesh, n: number, base: THREE.Matrix4, d: WarMount): number {
    _m.makeScale(d.hx, d.hy, d.hz).premultiply(base);
    H.setMatrixAt(n, _m);
    return n + 1;
  }

  private putBarrels(B: THREE.InstancedMesh, n: number, base: THREE.Matrix4, m: Mount, elev: number): number {
    for (let g = 0; g < m.def.guns; g++) n = this.putBarrel(B, n, base, m.def, g, elev, m.kick[g]);
    return n;
  }

  private putBarrel(B: THREE.InstancedMesh, n: number, base: THREE.Matrix4, d: WarMount, g: number, elev: number, kick: number): number {
    const off = (g - (d.guns - 1) / 2) * d.gap;
    _bm.makeRotationX(-elev);
    _bm.scale(_v.set(d.bore, d.bore, d.barrel));
    _bm.setPosition(off, d.hy * 1.05, d.hz * 0.5 - kick * kick * d.barrel * 0.08);
    _m.multiplyMatrices(base, _bm);
    B.setMatrixAt(n, _m);
    return n + 1;
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** T7-N01: a warship's magazine went up (LOCAL position). */
    'dreadnought.magazine': { id: string; turret: string; position: THREE.Vector3 };
  }
}
