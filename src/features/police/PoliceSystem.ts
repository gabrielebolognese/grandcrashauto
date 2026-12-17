import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { POLICE, type PoliceMode } from './config';
import { COLD_R, streamingQuiet } from './ground';
import { POLICE_DEFS } from './defs';
import { Heat } from './Heat';
import { Chopper } from './Chopper';
import { Emergency } from './Emergency';
import { Hud } from './Hud';
import { Roadblocks } from './Roadblock';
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
  readonly blocks: Roadblocks;
  readonly rescue: Emergency;
  heli: Chopper | null = null;
  news: Chopper | null = null;
  /** News chopper interest (s left) and its story point (ABSOLUTE; NaN = follow you). */
  newsT = 0;
  private storyX = NaN;
  private storyZ = NaN;
  private story = new THREE.Vector3();
  private cam = { position: new THREE.Vector3(), target: new THREE.Vector3() };
  protected hud = new Hud();
  protected offs: (() => void)[] = [];
  time = 0;
  private spawnT = 0;
  private lastTally = -1e9;
  private pileAt = -1e9;
  pileCount = 0;
  private slowT = 0;
  private prevPos = new THREE.Vector3();
  private havePrev = false;
  /** Perf spans (ids from ctx.perf.id in init). */
  private spans = { units: -1, squad: -1, blocks: -1, rescue: -1, choppers: -1 };
  jumps = 0;

  constructor(readonly ctx: GameContext) {
    this.heatS = new Heat(ctx);
    const m = POLICE.mode as PoliceMode;
    this.heatS.mode = m === 'off' || m === 'max' ? m : 'on';
    this.squad = new Units(ctx, this.P);
    this.squad.onDeath = (u) => this.onUnitDeath(u);
    this.squad.onPileup = (p) => this.pileup(p);
    this.blocks = new Roadblocks(ctx, this.P, this.squad);
    this.blocks.onSmash = () => this.heatS.add(0.5);
    this.rescue = new Emergency(ctx, this.P, this.squad);
  }

  init(): void {
    const ctx = this.ctx;
    const sp = this.spans;
    sp.units = ctx.perf.id('police.units');
    sp.squad = ctx.perf.id('police.dispatch');
    sp.blocks = ctx.perf.id('police.roadblocks');
    sp.rescue = ctx.perf.id('police.emergency');
    sp.choppers = ctx.perf.id('police.choppers');
    for (const d of POLICE_DEFS) ctx.fleet?.registerDef(d);
    this.blocks.init();
    this.rescue.init();
    this.heli = new Chopper(ctx, 'police', this.P);
    this.heli.onDown = () => this.heatS.add(POLICE.heat.policeKill);
    this.news = new Chopper(ctx, 'news', this.P);
    this.news.onDown = () => this.heatS.add(1);
    const ev = ctx.events;
    this.offs.push(
      ev.on('impact', (e) => {
        if (e.other?.kind !== 'parkedCar' || e.strength < POLICE.heat.impactMin) return;
        const fid = (e.other.data as { fleet?: number } | undefined)?.fleet;
        const u = fid !== undefined ? this.squad.byFleetId(fid) : null;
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
          if (POLICE.mode !== 'off') this.rescue.auto(e.position);
        } else if (e.tier === 'medium' && !this.tallyLive) this.heatS.add(POLICE.heat.blastMedium);
      }),
      ev.on('damageTally', (e) => {
        this.lastTally = this.time;
        this.heatS.tally(e.delta);
      }),
      ev.on('planeImpact', (e) => {
        if (e.replay || POLICE.mode === 'off') return;
        if (e.outcome === 'groundCrash' || e.outcome === 'building') this.rescue.auto(e.position);
      }),
      ev.on('traffic.crash', (e) => {
        if (e.size >= 6 && POLICE.mode !== 'off') this.rescue.auto(e.position);
      }),
      ev.on('police.emergencyDispatched', (e) => {
        if (!this.lowTier) this.newsAt(e.position, 90);
      }),
      ev.on('originShift', (e) => {
        // LOCAL caches: the velocity estimate's last position, the searchlight's lagged aim
        this.prevPos.sub(e.delta);
        const h = this.heli;
        if (h && h.aim.lengthSq() > 0) h.aim.sub(e.delta);
      }),
      ev.on('carReset', (e) => {
        this.squad.clearNear(e.position, POLICE.units.resetClear);
      }),
    );
  }

  private get tallyLive(): boolean {
    return this.time - this.lastTally < 12;
  }

  /** Phones / low quality: no helicopters on their own (commands still call them). */
  get lowTier(): boolean {
    return this.ctx.quality.isMobile || this.ctx.quality.level === 'low';
  }

  /** News chopper on a story (LOCAL point; null = you) for s seconds. */
  newsAt(p: THREE.Vector3 | null, s: number): void {
    const off = this.ctx.origin.offset;
    this.storyX = p ? p.x + off.x : NaN;
    this.storyZ = p ? p.z + off.z : NaN;
    this.newsT = Math.max(this.newsT, s);
    this.news?.call();
  }

  private choppers(dt: number): void {
    const level = this.heatS.level;
    const heli = this.heli, news = this.news;
    if (heli) {
      const want = !this.lowTier && level > 0 && level >= (this.P.flying ? 2 : POLICE.heli.heat);
      if (want) heli.call();
      else heli.dismiss();
      heli.update(dt, this.P.pos, this.time);
    }
    if (news) {
      if (level >= 3 && !this.lowTier) {
        this.newsT = Math.max(this.newsT, 30);
        if (this.storyX === this.storyX && this.newsT < 31) this.storyX = this.storyZ = NaN;
        news.call();
      }
      if (this.newsT > 0) {
        this.newsT -= dt;
        if (this.newsT <= 0) news.dismiss();
      }
      const off = this.ctx.origin.offset;
      if (this.storyX === this.storyX) this.story.set(this.storyX - off.x, this.P.pos.y, this.storyZ - off.z);
      else this.story.copy(this.P.pos);
      news.update(dt, this.story, this.time);
    }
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
    const perf = this.ctx.perf;
    const sp = this.spans;
    this.player(dt);
    this.heatS.update(dt);
    perf.begin(sp.units);
    this.squad.update(dt, this.time);
    perf.end(sp.units);
    this.lost();
    perf.begin(sp.squad);
    this.manageSquad(dt);
    perf.end(sp.squad);
    perf.begin(sp.blocks);
    this.blocks.update(dt, this.heatS.level);
    perf.end(sp.blocks);
    perf.begin(sp.rescue);
    this.rescue.update(dt);
    perf.end(sp.rescue);
    perf.begin(sp.choppers);
    this.choppers(dt);
    perf.end(sp.choppers);
    if (this.slowT > 0) {
      this.slowT -= this.ctx.engine.realDt;
      if (this.slowT <= 0) this.ctx.game.holdTimeScale('police.pileup', null);
    }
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
    // a far jump (teleport / Become far away; prevPos is origin-shifted with the world): everything we keep out
    // there would work on cold cells every frame (helicopter height probes, crews, props falling through no ground)
    if (this.havePrev && P.pos.distanceToSquared(this.prevPos) > COLD_R * COLD_R) this.jumped();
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

  /** ASK-T1-mxr31enq · you jumped far: choppers come in again around you, far scenes / roadblocks / units go. */
  private jumped(): void {
    this.jumps++;
    this.heli?.jump();
    this.news?.jump();
    this.storyX = this.storyZ = NaN;
    this.blocks.dropFar(COLD_R);
    this.rescue.dropFar(COLD_R);
    this.squad.dropFar(COLD_R);
    this.spawnT = Math.max(this.spawnT, 2);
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
      if (!streamingQuiet(this.ctx)) this.spawnT -= dt; // an arrival streams: no spawns into cold cells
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

  /** Two units piled into each other near you: a slow-mo beat (≤ 1 per 8 s). */
  private pileup(p: THREE.Vector3): void {
    if (this.time - this.pileAt < 8) return;
    this.pileAt = this.time;
    this.pileCount++;
    this.ctx.events.emit('toast', { text: '🚓💥🚓 PILE-UP!' });
    if (p.distanceToSquared(this.P.pos) < 70 * 70) {
      this.ctx.game.holdTimeScale('police.pileup', 0.4);
      this.slowT = 0.9;
    }
  }

  private onUnitDeath(u: Unit): void {
    if (u.scene >= 0) this.rescue.onDeath(u);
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

  roadblock(ahead?: number): string {
    return this.blocks.ahead(ahead);
  }

  dispatch(at: THREE.Vector3, what: 'all' | 'fire' | 'ambulance' = 'all'): string {
    return this.rescue.dispatch(at, what);
  }

  get newsCam(): { position: THREE.Vector3; target: THREE.Vector3 } | null {
    const n = this.news;
    if (!n || !n.flying) return null;
    this.cam.position.copy(n.group.position);
    this.cam.target.copy(n.look);
    return this.cam;
  }

  units(): PoliceUnitInfo[] {
    const out: PoliceUnitInfo[] = [];
    this.squad.forEach((u) => out.push({ kind: u.kind, role: u.role, d: Math.round(u.d) }));
    return out;
  }

  json(): Record<string, unknown> {
    return { heat: this.heatS.level, heatValue: Math.round(this.heatS.value * 100) / 100, mode: this.heatS.mode, units: this.units(), cap: this.cap,
      roadblocks: this.blocks.count, smashed: this.blocks.smashedTotal, pileups: this.pileCount,
      emergency: { scenes: this.rescue.active, dispatched: this.rescue.dispatched, firesOut: this.rescue.firesOut },
      heli: this.heli?.state ?? 'off', news: this.news?.state ?? 'off',
      newsCam: this.newsCam ? { x: Math.round(this.cam.position.x), y: Math.round(this.cam.position.y), z: Math.round(this.cam.position.z) } : null };
  }

  dispose(): void {
    for (const o of this.offs) o();
    this.offs.length = 0;
    this.blocks.dispose();
    this.rescue.dispose();
    this.heli?.dispose();
    this.news?.dispose();
    this.squad.clear();
    this.hud.dispose();
    this.ctx.game.holdTimeScale('police.pileup', null);
  }
}
