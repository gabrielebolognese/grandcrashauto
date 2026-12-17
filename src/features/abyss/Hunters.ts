import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { ShipsSystem } from '../ships/Ships';
import { SHIP_SPECS } from '../ships/config';
import { AB } from './config';
import { buildSub, type SubModel } from './models';
import { SubSim, type SubControl } from './SubDynamics';
import type { AbyssSystem } from './System';
import { K_CHARGE, K_TORP, type SubTarget } from './Torpedoes';

/**
 * T7-N04 · AI hunter groups ("Hostile hunter group": 2 Corsairs + a Marlin, phones 1 + 1). The Corsairs (N01 cruisers,
 * SH01 spawns) sprint at where they think you are (`ships.ram`), and on top of it roll DEPTH CHARGES off the stern
 * (sinking 4 m/s, set to your depth ± a guess). The AI Marlin (a SubSim, no body: a visual + the model) closes in at
 * your depth and fires torpedoes from 3 km (25 s reloads). They KNOW where you are after your ping (30 s), when you run
 * loud (flank) within 2.5 km or surfaced within 5 km; otherwise they search around the last point. A Leviathan decoy
 * within 6 km pulls all of them (and their torpedoes) onto the singing ghost.
 */

const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const CTL_IDLE: SubControl = { band: 2, boost: false, rudder: 0, planes: 0 };

interface Corsair {
  id: string;
  chargeT: number;
  pattern: number;
  rammed: number;
}

interface AiSub {
  sim: SubSim;
  model: SubModel;
  ctl: SubControl;
  fireT: number;
  target: SubTarget;
  idx: number;
  dead: boolean;
  deadT: number;
}

export class Hunters {
  private corsairs: Corsair[] = [];
  private subs: AiSub[] = [];
  /** what the hunters believe (LOCAL) and for how long they still know it */
  private know = new THREE.Vector3();
  private knowDepth = 30;
  private knownT = 0;
  private hunting = false;
  private brainT = 0;
  private decoySlot = -1;

  constructor(
    private ctx: GameContext,
    private sys: AbyssSystem,
  ) {}

  get count(): number {
    return this.corsairs.length + this.subs.filter((s) => !s.dead).length;
  }

  private get ships(): ShipsSystem | null {
    return (this.ctx.ships as unknown as ShipsSystem | undefined) ?? null;
  }

  /** Spawn a group around you (n = 1 … 3 hunters). Report text. */
  spawn(n = 3): string {
    const S = this.ctx.ships;
    if (!S) return 'error: no ship fleet (SH01 off)';
    const phone = this.ctx.quality.level === 'low';
    const max = phone ? AB.hunterMaxPhone : AB.hunterMax;
    n = Math.max(1, Math.min(max, n));
    const me = this.sys.player?.sim.pos ?? this.ctx.control.active.focus ?? this.ctx.engine.camera.position;
    let made = 0;
    const nC = n >= 3 ? 2 : 1;
    for (let k = 0; k < nC; k++) {
      const a = Math.random() * Math.PI * 2;
      const r = 3200 + k * 500;
      const info = S.spawn('cruiser', { position: _v.set(me.x + Math.cos(a) * r, 0, me.z + Math.sin(a) * r), yaw: Math.atan2(-Math.cos(a), -Math.sin(a)), speedKn: 18 });
      if (!info) continue;
      this.corsairs.push({ id: info.id, chargeT: 0, pattern: 0, rammed: 0 });
      made++;
    }
    if (n >= 2 || made === 0) {
      const a = Math.random() * Math.PI * 2;
      const f = this.sys.findWater(me.x + Math.cos(a) * 2600, me.z + Math.sin(a) * 2600, 40, 2500, 200);
      if (f) {
        const sim = new SubSim(this.ctx, 'marlin');
        sim.pos.set(f.x, f.level - Math.min(60, f.level - f.ground - 10), f.z);
        sim.level = f.level;
        sim.ground = f.ground;
        sim.yaw = Math.atan2(me.x - f.x, me.z - f.z);
        sim.speed = sim.spec.vSub * 0.5;
        const model = buildSub('marlin');
        model.root.userData.owner = 'abyss';
        this.ctx.engine.scene.add(model.root);
        const s: AiSub = { sim, model, ctl: { ...CTL_IDLE }, fireT: 12, target: null as unknown as SubTarget, idx: 0, dead: false, deadT: 0 };
        s.target = {
          pos: sim.pos,
          team: 1,
          get alive() {
            return !s.dead;
          },
          get noise() {
            return 0.4 + Math.abs(sim.speed) / sim.spec.vSub * 0.4;
          },
          hit: (e) => {
            sim.flood = Math.min(1, sim.flood + 0.6 * e);
            if (sim.flood >= 1 && !s.dead) {
              s.dead = true;
              this.ctx.events.emit('toast', { text: '💥 Hostile Marlin destroyed: she is going down', ms: 2200 });
            }
          },
        };
        // reuse a dead hunter's slot (sonar / homing keys are interned per slot)
        const subs = this.sys.torps.subs;
        let slot = -1;
        for (let k = 1; k < subs.length; k++) if (!subs[k].alive) slot = k;
        if (slot < 0 && subs.length >= 16) slot = 1;
        if (slot < 0) {
          slot = subs.length;
          subs.push(s.target);
        } else subs[slot] = s.target;
        s.idx = slot;
        this.subs.push(s);
        made++;
      }
    }
    this.hunting = true;
    // they start with a rough idea where you are
    this.know.copy(me);
    this.know.x += (Math.random() - 0.5) * 800;
    this.know.z += (Math.random() - 0.5) * 800;
    this.knownT = 20;
    return made ? `⚓ hunter group: ${this.corsairs.length} Corsair${this.corsairs.length === 1 ? '' : 's'} + ${this.subs.filter((x) => !x.dead).length} Marlin hunting you` : 'error: no water for hunters here';
  }

  /** A ping: every warship within range now knows exactly where you are. Returns how many heard it. */
  alert(at: THREE.Vector3, range: number): number {
    let n = 0;
    const S = this.ships;
    const o = this.ctx.origin.offset;
    for (const c of this.corsairs) {
      const r = S?.rec(c.id);
      if (!r) continue;
      const dx = r.ax - o.x - at.x, dz = r.az - o.z - at.z;
      if (dx * dx + dz * dz < range * range) n++;
    }
    for (const s of this.subs) if (!s.dead && s.sim.pos.distanceTo(at) < range) n++;
    if (n) {
      this.know.copy(at);
      this.knowDepth = this.sys.player?.sim.depth ?? 30;
      this.knownT = 30;
    }
    return n;
  }

  onDecoy(slot: number): void {
    this.decoySlot = slot;
  }

  /** Sonar: hostile subs (LOCAL). */
  contacts(cb: (x: number, y: number, z: number, label: string) => void): void {
    for (const s of this.subs) if (!s.dead) cb(s.sim.pos.x, s.sim.pos.y, s.sim.pos.z, '⚑ MARLIN · HOSTILE');
  }

  /** Where the hunters go: a decoy within reach wins, else what they know of you. false = nothing. */
  private aim(fromX: number, fromZ: number, out: THREE.Vector3): boolean {
    const T = this.sys.torps;
    const d = T.decoyNear(fromX, fromZ, AB.decoyReach);
    if (d >= 0) {
      T.posOf(d, out);
      return true;
    }
    if (this.knownT <= 0) return false;
    out.copy(this.know);
    return true;
  }

  fixed(dt: number): void {
    if (!this.hunting) return;
    const p = this.sys.player;
    this.knownT -= dt;
    // passive detection: loud or surfaced within reach
    if (p && this.sys.active) {
      const s = p.sim;
      const loud = Math.abs(s.speed) > s.spec.vSub * 0.85;
      const reach = s.surfaced ? 5000 : loud ? 2500 : 900;
      if (this.nearestHunter(s.pos) < reach) {
        this.know.copy(s.pos);
        this.knowDepth = s.depth;
        this.knownT = Math.max(this.knownT, 6);
      }
    }
    // AI subs every step (cheap model, 10 Hz water samples)
    for (const a of this.subs) this.stepSub(a, dt);
    this.brainT -= dt;
    if (this.brainT > 0) return;
    this.brainT = 1;
    this.brain();
  }

  private nearestHunter(at: THREE.Vector3): number {
    let best = Infinity;
    const S = this.ships;
    const o = this.ctx.origin.offset;
    for (const c of this.corsairs) {
      const r = S?.rec(c.id);
      if (!r) continue;
      const dx = r.ax - o.x - at.x, dz = r.az - o.z - at.z;
      best = Math.min(best, Math.sqrt(dx * dx + dz * dz));
    }
    for (const s of this.subs) if (!s.dead) best = Math.min(best, s.sim.pos.distanceTo(at));
    return best;
  }

  /** 1 Hz: Corsair helms + charge patterns. */
  private brain(): void {
    const S = this.ships;
    const ships = this.ctx.ships;
    if (!S || !ships) return;
    const o = this.ctx.origin.offset;
    for (let i = this.corsairs.length - 1; i >= 0; i--) {
      const c = this.corsairs[i];
      const r = S.rec(c.id);
      if (!r || r.kind === 'wreck') {
        this.corsairs.splice(i, 1);
        continue;
      }
      const lx = r.ax - o.x, lz = r.az - o.z;
      if (!this.aim(lx, lz, _v)) continue;
      const dx = _v.x - lx, dz = _v.z - lz;
      const d = Math.sqrt(dx * dx + dz * dz);
      // sprint at it (re-aimed every 3 s), a lead past the point so they run over it
      c.rammed -= 1;
      if (c.rammed <= 0) {
        c.rammed = 3;
        const k = d > 1 ? 400 / d : 0;
        ships.ram?.(c.id, _v.x + dx * k + o.x, _v.z + dz * k + o.z);
      }
      // over it: roll a pattern of charges off the stern
      c.chargeT -= 1;
      if (d < 380 && c.chargeT <= 0) {
        if (c.pattern < 8) {
          const L = SHIP_SPECS[r.type].L;
          const fx = Math.sin(r.yaw), fz = Math.cos(r.yaw);
          _w.set(lx - fx * L * 0.48 + (c.pattern % 2 ? 1 : -1) * 6, r.level, lz - fz * L * 0.48);
          const depth = Math.max(15, this.knowDepth + (Math.random() - 0.5) * 30);
          this.sys.torps.launch(K_CHARGE, 1, _w, _v.set(0, -1, 0), { depth });
          this.sys.sound.plop(_w);
          c.pattern++;
        } else {
          c.pattern = 0;
          c.chargeT = 14;
        }
      }
    }
  }

  private stepSub(a: AiSub, dt: number): void {
    const s = a.sim;
    s.sample(0.1);
    if (a.dead) {
      a.ctl.band = 1;
      s.step(dt, a.ctl);
      s.events.length = 0;
      a.deadT += dt;
      return;
    }
    if (this.aim(s.pos.x, s.pos.z, _v)) {
      s.courseHold = Math.atan2(_v.x - s.pos.x, _v.z - s.pos.z);
      const d = Math.sqrt((_v.x - s.pos.x) ** 2 + (_v.z - s.pos.z) ** 2);
      s.depthHold = Math.max(20, Math.min(this.knowDepth, s.level - s.ground - 12));
      a.ctl.band = d > 1500 ? 4 : 3;
      a.fireT -= dt;
      if (a.fireT <= 0 && d < 3000) {
        a.fireT = 25;
        s.fwd(_w);
        const L = s.spec.L;
        const pos = _w.clone().multiplyScalar(L * 0.5).add(s.pos);
        const dec = this.sys.torps.decoyNear(s.pos.x, s.pos.z, AB.decoyReach);
        this.sys.torps.launch(K_TORP, 1, pos, _w.set(_v.x - s.pos.x, 0, _v.z - s.pos.z), { target: dec >= 0 ? `decoy:${dec}` : 'sub:0', depth: Math.max(4, this.knowDepth) });
        this.sys.sound.launch(pos);
        if (this.sys.active) this.ctx.events.emit('toast', { text: '⚠ TORPEDO IN THE WATER · run flat out, or drop the decoy (H)', ms: 2600 });
      }
    } else {
      s.courseHold = NaN;
      a.ctl.band = 2;
      a.ctl.rudder = 0.15;
    }
    s.step(dt, a.ctl);
    s.events.length = 0;
  }

  /** Every frame: the AI subs' visuals. */
  update(_dt: number): void {
    for (let i = this.subs.length - 1; i >= 0; i--) {
      const a = this.subs[i];
      a.model.root.position.copy(a.sim.pos);
      a.sim.quat(a.model.root.quaternion);
      if (a.dead && a.deadT > 90) this.dropSub(a);
    }
    if (!this.corsairs.length && !this.subs.length) this.hunting = false;
  }

  private dropSub(a: AiSub): void {
    a.dead = true;
    a.model.root.removeFromParent();
    a.model.dispose();
    const i = this.subs.indexOf(a);
    if (i >= 0) this.subs.splice(i, 1);
  }

  shift(dx: number, dz: number): void {
    this.know.x -= dx;
    this.know.z -= dz;
    for (const a of this.subs) a.sim.shift(dx, dz);
  }

  /** Call off the hunt: Corsairs despawn, subs go. */
  clear(): void {
    const S = this.ctx.ships;
    for (const c of this.corsairs) S?.despawn(c.id);
    this.corsairs.length = 0;
    for (const a of this.subs.slice()) this.dropSub(a);
    this.hunting = false;
    this.knownT = 0;
    void this.decoySlot;
  }

  dispose(): void {
    for (const a of this.subs.slice()) this.dropSub(a);
  }
}
