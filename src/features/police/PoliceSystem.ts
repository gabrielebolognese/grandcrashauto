import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { POLICE, type PoliceMode } from './config';
import { POLICE_DEFS } from './defs';
import { Heat } from './Heat';
import { Hud } from './Hud';
import type { PoliceApi, PoliceUnitInfo } from './types';
import { Units, type PlayerInfo, type Unit, type UnitKind } from './Units';

/**
 * R06 · Police & emergency (feature `police`, slot preVehicle): the wanted level, the dispatcher that keeps the right
 * number of units chasing you, and the glue (events, reset, quality caps). Units: Units.ts.
 */
export class PoliceSystem implements FeatureSystem, PoliceApi {
  readonly name = 'police';
  readonly heatS: Heat;
  readonly P: PlayerInfo = { pos: new THREE.Vector3(), vel: new THREE.Vector3(), fwd: new THREE.Vector3(0, 0, 1), speed: 0, flying: false };
  readonly squad: Units;
  protected hud = new Hud();
  protected offs: (() => void)[] = [];
  time = 0;
  private spawnT = 0;
  private lastTally = -1e9;
  private prevPos = new THREE.Vector3();
  private havePrev = false;

  constructor(readonly ctx: GameContext) {
    this.heatS = new Heat(ctx);
    const m = POLICE.mode as PoliceMode;
    this.heatS.mode = m === 'off' || m === 'max' ? m : 'on';
    this.squad = new Units(ctx, this.P);
    this.squad.onDeath = (u) => this.onUnitDeath(u);
  }

  init(): void {
    const ctx = this.ctx;
    for (const d of POLICE_DEFS) ctx.fleet?.registerDef(d);
    const ev = ctx.events;
    this.offs.push(
      ev.on('impact', (e) => {
        if (e.other?.kind !== 'parkedCar' || e.strength < POLICE.heat.impactMin) return;
        const u = this.squad.nearest(e.position, 8);
        if (u) {
          if (u.hitCd <= 0) {
            u.hitCd = 3;
            this.heatS.add(POLICE.heat.policeHit);
          }
        } else if (!this.tallyLive) this.heatS.add(POLICE.heat.impact);
      }),
      ev.on('npcHit', () => {
        if (!this.tallyLive) this.heatS.add(POLICE.heat.npc);
      }),
      ev.on('blast', (e) => {
        if (e.tier === 'huge' || e.tier === 'nuke') {
          if (!this.tallyLive) this.heatS.add(POLICE.heat.blastHuge);
        } else if (e.tier === 'medium' && !this.tallyLive) this.heatS.add(POLICE.heat.blastMedium);
      }),
      ev.on('damageTally', (e) => {
        this.lastTally = this.time;
        this.heatS.tally(e.delta);
      }),
      ev.on('carReset', (e) => {
        this.squad.clearNear(e.position, POLICE.units.resetClear);
      }),
    );
  }

  private get tallyLive(): boolean {
    return this.time - this.lastTally < 12;
  }

  /** Physical units allowed now (quality tier; phones = low). */
  get cap(): number {
    const U = POLICE.units;
    const q = this.ctx.quality;
    if (q.isMobile) return U.low;
    return q.level === 'low' ? U.low : q.level === 'medium' ? U.medium : U.high;
  }

  // ─────────────────────────────── loop ───────────────────────────────
  fixedUpdate(dt: number): void {
    this.squad.fixedUpdate(dt, this.heatS.level);
  }

  update(dt: number): void {
    if (dt <= 0) return;
    this.time += dt;
    this.player(dt);
    this.heatS.update(dt);
    this.squad.update(dt, this.time);
    this.lost();
    this.manageSquad(dt);
  }

  uiUpdate(): void {
    const ctx = this.ctx;
    this.hud.update(this.heatS.level, ctx.game.state === 'driving' && !ctx.ui.recMode);
  }

  /** Where you are, how fast, which way (LOCAL). */
  private player(dt: number): void {
    const ctx = this.ctx;
    const P = this.P;
    const veh = ctx.vehicle;
    if (ctx.game.mode === 'car' && ctx.control?.active?.id === 'car') {
      P.pos.copy(veh.state.position);
      P.vel.copy(veh.state.velocity);
    } else {
      const f = ctx.control?.active?.focus ?? ctx.engine.camera.position;
      P.pos.copy(f);
      if (this.havePrev && dt > 0) {
        const k = 1 - Math.exp(-6 * dt);
        P.vel.x += ((f.x - this.prevPos.x) / dt - P.vel.x) * k;
        P.vel.y += ((f.y - this.prevPos.y) / dt - P.vel.y) * k;
        P.vel.z += ((f.z - this.prevPos.z) / dt - P.vel.z) * k;
        if (P.vel.lengthSq() > 400 * 400) P.vel.set(0, 0, 0); // teleport
      }
    }
    this.prevPos.copy(P.pos);
    this.havePrev = true;
    const hs = Math.sqrt(P.vel.x * P.vel.x + P.vel.z * P.vel.z);
    P.speed = hs;
    if (hs > 2) P.fwd.set(P.vel.x / hs, 0, P.vel.z / hs);
    else if (ctx.game.mode === 'car') {
      const f = veh.state.forward;
      const l = Math.sqrt(f.x * f.x + f.z * f.z) || 1;
      P.fwd.set(f.x / l, 0, f.z / l);
    }
    const mode = ctx.game.mode as string;
    P.flying = mode === 'plane' || mode === 'heli' || (mode !== 'car' && P.pos.y - ctx.world.groundHeightAt(P.pos.x, P.pos.z) > 14);
  }

  /** Out of sight long enough after they had you: they give up. */
  private lost(): void {
    const s = this.squad;
    if (this.heatS.level === 0) {
      s.contact = false;
      return;
    }
    if (s.contact && this.time - s.lastSeen > POLICE.heat.lostS && s.count('chase') > 0) {
      this.heatS.lose();
      s.contact = false;
    }
  }

  /** Keep perHeat[level] units chasing (inside the quality cap); extra ones peel off. */
  private manageSquad(dt: number): void {
    const s = this.squad;
    const level = this.heatS.level;
    const U = POLICE.units;
    const busy = s.count('block') + s.count('respond') + s.count('parked');
    let want = level <= 0 ? 0 : Math.max(0, Math.min(U.perHeat[level] ?? 0, this.cap - busy));
    if (this.P.flying) want = Math.min(want, 2);
    const chase = s.count('chase');
    if (chase < want) {
      this.spawnT -= dt;
      if (this.spawnT <= 0) {
        this.spawnT = U.spawnEvery;
        this.spawnChaser(level);
      }
    } else this.spawnT = Math.min(this.spawnT, 0.6);
    if (chase > want) {
      // the farthest one peels off
      let far: Unit | null = null;
      for (const u of s.list) if (u.role === 'chase' && (!far || u.d > far.d)) far = u;
      if (far) this.sendAway(far);
    }
  }

  private spawnChaser(level: number): Unit | null {
    const s = this.squad;
    const U = POLICE.units;
    let kind: UnitKind = Math.random() < U.suv ? 'suv' : 'cruiser';
    if (level >= 5 && s.count('chase', 'armored') === 0) kind = 'armored';
    else if (level >= 4 && s.count('chase', 'swat') < 2) kind = 'swat';
    const off = this.ctx.origin.offset;
    const px = this.P.pos.x + off.x, pz = this.P.pos.z + off.z;
    const spot = s.findSpot(px, pz, U.spawnMin, U.spawnMax, px, pz, true);
    if (!spot) return null;
    return s.spawn(kind, 'chase', spot, 20);
  }

  /** Siren off, drive away from you, vanish out of sight. */
  sendAway(u: Unit): void {
    const off = this.ctx.origin.offset;
    const v = u.v;
    const ux = v.position.x + off.x, uz = v.position.z + off.z;
    let dx = v.position.x - this.P.pos.x, dz = v.position.z - this.P.pos.z;
    const l = Math.sqrt(dx * dx + dz * dz) || 1;
    dx /= l;
    dz /= l;
    u.role = 'leave';
    u.leaveT = 0;
    u.sirenOn = false;
    u.gx = ux + dx * 900;
    u.gz = uz + dz * 900;
    u.nav.reset();
  }

  private onUnitDeath(u: Unit): void {
    if (u.d < 150 && (u.role === 'chase' || u.role === 'block')) this.heatS.add(POLICE.heat.policeKill);
  }

  // ─────────────────────────────── PoliceApi ───────────────────────────────
  get heat(): number {
    return this.heatS.level;
  }

  get mode(): PoliceMode {
    return this.heatS.mode;
  }

  setMode(m: PoliceMode): void {
    this.heatS.mode = m;
    POLICE.mode = m;
    if (m === 'off') this.heatS.value = 0;
    if (m === 'max') this.heatS.value = 5;
  }

  setHeat(level: number): void {
    this.heatS.set(level);
  }

  roadblock(_ahead?: number): string {
    return 'error: roadblocks are not built yet';
  }

  dispatch(_at: THREE.Vector3, _what?: 'all' | 'fire' | 'ambulance'): string {
    return 'error: emergency services are not built yet';
  }

  get newsCam(): { position: THREE.Vector3; target: THREE.Vector3 } | null {
    return null;
  }

  units(): PoliceUnitInfo[] {
    const out: PoliceUnitInfo[] = [];
    this.squad.forEach((u) => out.push({ kind: u.kind, role: u.role, d: Math.round(u.d) }));
    return out;
  }

  json(): Record<string, unknown> {
    return { heat: this.heatS.level, heatValue: Math.round(this.heatS.value * 100) / 100, mode: this.heatS.mode, units: this.units(), cap: this.cap };
  }

  dispose(): void {
    for (const o of this.offs) o();
    this.offs.length = 0;
    this.squad.clear();
    this.hud.dispose();
  }
}
