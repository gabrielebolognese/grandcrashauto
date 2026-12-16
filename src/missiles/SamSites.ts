import * as THREE from 'three';
import { CONFIG } from '../config';
import type { GameContext, SamSiteInput } from '../game/contracts';
import { registerAgentCommand, registerAgentState } from '../game/registry';
import type { FlightStep, WeaponDef, WeaponHost, WeaponTarget } from '../features/weapons/types';
import type { AirTraffic, SkyPlane } from './AirTraffic';
import { LAUNCHER_TYPES } from './types';

/**
 * S09 · LIVE SAM SITES (T5's base air-defence turrets call `ctx.missiles.addSite`). Every site keeps its kind's tubes as
 * rounds (one reloads every reloadS) and, at 2 Hz, picks: you (while `hostileWhen()` and within range) else the nearest
 * real sky-traffic plane within range nobody is already shooting at. A shot = an X01 homing projectile ('sam', team
 * 'bases'): it pops straight up out of the tube, pitches over onto the target and then flies the heat-seeker guidance,
 * so P03's flares (H in a plane) decoy the ones chasing you and the MISSILE INBOUND caution sees them. A hit on a sky
 * plane = the P03 warhead (MissileSystem.strike: parts break). Sites are ABSOLUTE (origin-shift free); only those within
 * activeR of the focus think.
 */

declare module '../core/events' {
  interface GameEvents {
    /** S09: a SAM left a site (position LOCAL, a fresh copy). */
    'missiles.sam': { site: string; position: THREE.Vector3; target: 'player' | 'sky'; skyId: number | null };
  }
}

const S = () => CONFIG.missiles.sam;
const DEG = Math.PI / 180;

interface Site {
  input: SamSiteInput;
  rounds: number;
  tubes: number;
  reloadT: number;
  gapT: number;
  tube: number;
  shots: number;
}

interface InFlight {
  i: number;
  seq: number;
  site: string;
  player: boolean;
  skyId: number;
}

const _to = new THREE.Vector3();
const _p = new THREE.Vector3();
const _d = new THREE.Vector3();
const UP = new THREE.Vector3(0, 1, 0);
const VIB = [60, 40, 60];

/** The SAM's flight: a pop-up out of the tube (popS), a pitch-over onto the target (turnS), then the seeker. */
function samFlight(f: FlightStep): void {
  const C = S();
  if (f.t > C.popS + C.turnS) return;
  f.guide = false;
  if (f.t < C.popS) return;
  const tg = f.target;
  if (!tg || !tg.alive()) {
    f.guide = true;
    return;
  }
  tg.refresh?.();
  _to.copy(tg.pos).sub(f.pos);
  if (_to.lengthSq() < 1) return;
  _to.normalize();
  f.dir.lerp(_to, Math.min(1, f.dt * (3 / Math.max(0.1, C.turnS)))).normalize();
}

function makeDef(): WeaponDef {
  const C = S();
  return {
    id: 'sam', name: 'SAM', icon: '🛰️', hosts: [], category: 'launcher',
    fire: { mode: 'semi', rate: 1, spreadRad: 0 },
    alt: 'none', mag: 1, reloadS: 0,
    projectile: {
      kind: 'homing', speed: C.speed, boostS: C.boostS, life: C.life, model: 'missile', trail: 'ribbon',
      seek: { cone: C.coneDeg * DEG, range: C.range + 1500, turnRate: C.turnRate, terminal: 80, fuse: C.fuse, heat: true },
      flight: samFlight,
    },
    hit: { kind: 'explosion', radius: C.blast, impulse: 16000, fx: 'big', dp: 220, warhead: 'medium' },
    color: 0xfff0d0, sound: 'rocket',
    blurb: 'Base air defence: pops out of the tube, pitches over and curls after you. Flares (H) fool it.',
  };
}

export class SamSites {
  private sites = new Map<string, Site>();
  private flying: InFlight[] = [];
  private def: WeaponDef | null = null;
  private host: WeaponHost | null = null;
  private tick = 0;
  private toastT = -99;
  private clock = 0;
  private lastEngaged = new Map<number, number>();
  private cands: WeaponTarget[] = [];
  fired = 0;

  constructor(private ctx: GameContext, private traffic: AirTraffic) {}

  add(s: SamSiteInput): void {
    if (!s?.id || !s.pos) return;
    const t = LAUNCHER_TYPES[s.kind] ?? LAUNCHER_TYPES.quad;
    const prev = this.sites.get(s.id);
    const n = t.tubes.length;
    this.sites.set(s.id, { input: s, tubes: n, rounds: prev ? Math.min(prev.rounds, n) : n, reloadT: prev?.reloadT ?? 0, gapT: prev?.gapT ?? 1 + Math.random() * 2, tube: 0, shots: prev?.shots ?? 0 });
  }

  remove(id: string): void {
    this.sites.delete(id);
  }

  get count(): number {
    return this.sites.size;
  }

  update(dt: number): void {
    if (!this.sites.size) return;
    const C = S();
    this.clock += dt;
    for (const s of this.sites.values()) {
      s.gapT -= dt;
      if (s.rounds < s.tubes) {
        s.reloadT += dt;
        const r = C.reloadS > 0 ? C.reloadS : (LAUNCHER_TYPES[s.input.kind] ?? LAUNCHER_TYPES.quad).reload;
        if (s.reloadT >= r) {
          s.reloadT = 0;
          s.rounds++;
        }
      }
    }
    this.tick -= dt;
    if (this.tick > 0) return;
    this.tick = 0.5;
    const w = this.ctx.weapons;
    if (!w) return;
    this.prune(w);
    if (this.flying.length >= C.maxInFlight) return;
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const focus = ctx.control.active.focus;
    if (!focus) return;
    const fax = focus.x + o.x, faz = focus.z + o.z;
    const act2 = C.activeR * C.activeR;
    const r2 = C.range * C.range;
    const driving = ctx.game.state === 'driving';
    let atPlayer = 0;
    for (const f of this.flying) if (f.player) atPlayer++;
    for (const s of this.sites.values()) {
      if (this.flying.length >= C.maxInFlight) return;
      const P = s.input.pos;
      const dfx = P.x - fax, dfz = P.z - faz;
      if (dfx * dfx + dfz * dfz > act2 || s.rounds <= 0 || s.gapT > 0) continue;
      if (s.input.armedWhen && !safe(s.input.armedWhen)) continue;
      const lx = P.x - o.x, ly = P.y, lz = P.z - o.z;
      // you, while the base is alerted
      if (driving && atPlayer < C.maxAtPlayer && s.input.hostileWhen && safe(s.input.hostileWhen)) {
        const dx = focus.x - lx, dy = focus.y - ly, dz = focus.z - lz;
        if (dx * dx + dy * dy + dz * dz < r2) {
          const me = this.playerTarget(w, focus);
          if (me && this.launch(w, s, lx, ly, lz, me, true, -1)) {
            atPlayer++;
            s.gapT = C.gapPlayer;
            continue;
          }
        }
      }
      // the nearest real sky plane in range that nobody is shooting at
      let best: SkyPlane | null = null;
      let bd = r2;
      for (const p of this.traffic.planes) {
        if (p.hit || p.down || p.gone) continue;
        const dx = p.pos.x - lx, dy = p.pos.y - ly, dz = p.pos.z - lz;
        const d = dx * dx + dy * dy + dz * dz;
        if (d >= bd || dy < 20) continue;
        if (this.clock - (this.lastEngaged.get(p.id) ?? -1e9) < C.reengageS) continue;
        if (this.chasing(p.id)) continue;
        bd = d;
        best = p;
      }
      if (!best) continue;
      const t = this.skyTarget(w, best);
      if (t && this.launch(w, s, lx, ly, lz, t, false, best.id)) {
        this.lastEngaged.set(best.id, this.clock);
        s.gapT = C.gapSky;
      }
    }
    if (this.lastEngaged.size > 64) for (const [k, v] of this.lastEngaged) if (this.clock - v > C.reengageS) this.lastEngaged.delete(k);
  }

  private chasing(skyId: number): boolean {
    for (const f of this.flying) if (f.skyId === skyId) return true;
    return false;
  }

  private prune(w: NonNullable<GameContext['weapons']>): void {
    const live = (w as unknown as { isLive?(i: number, seq: number): boolean }).isLive;
    for (let k = this.flying.length - 1; k >= 0; k--) {
      const f = this.flying[k];
      if (!live || !live.call(w, f.i, f.seq)) this.flying.splice(k, 1);
    }
  }

  private playerTarget(w: NonNullable<GameContext['weapons']>, at: THREE.Vector3): WeaponTarget | null {
    const list = w.targets(at, 30, this.cands);
    for (const t of list) if (t.key === 'player' && t.alive()) return t;
    return null;
  }

  private skyTarget(w: NonNullable<GameContext['weapons']>, p: SkyPlane): WeaponTarget | null {
    const list = w.targets(p.pos, 5, this.cands);
    for (const t of list) if (t.skyId === p.id && t.alive()) return t;
    return null;
  }

  /** The 'sam' def (registered once with X01) and the shared AI host. */
  private ensure(w: NonNullable<GameContext['weapons']>): boolean {
    if (!this.def) {
      this.def = makeDef();
      w.registerWeapon(this.def);
    }
    if (!this.host) {
      this.host = {
        id: 'missiles.sam', kind: 'turret', team: 'bases', object: new THREE.Object3D(), aim: 'boresight',
        mounts: [{ name: 'tube', local: new THREE.Vector3(), dir: new THREE.Vector3(0, 0, 1) }],
        velocity: (out) => out.set(0, 0, 0),
        excludeBody: null,
      };
    }
    return true;
  }

  private launch(w: NonNullable<GameContext['weapons']>, s: Site, lx: number, ly: number, lz: number, t: WeaponTarget, player: boolean, skyId: number): boolean {
    this.ensure(w);
    const C = S();
    // tubes of the kind's launcher box, side by side across the launch line
    const type = LAUNCHER_TYPES[s.input.kind] ?? LAUNCHER_TYPES.quad;
    const tb = type.tubes[s.tube % type.tubes.length];
    s.tube++;
    _to.set(t.pos.x - lx, 0, t.pos.z - lz);
    if (_to.lengthSq() < 1) _to.set(0, 0, 1);
    _to.normalize();
    _p.set(lx - _to.z * tb[0], ly + 1.2 + tb[1], lz + _to.x * tb[0]);
    // the tube points steeply up toward the target: the pop-up
    _d.copy(_to).multiplyScalar(0.45).add(UP).normalize();
    const i = w.spawnProjectile({ weapon: this.def!, position: _p, dir: _d, speed: C.speed, target: t, host: this.host });
    if (i < 0) return false;
    s.rounds--;
    s.shots++;
    this.fired++;
    this.flying.push({ i, seq: w.lastSeq ?? 0, site: s.input.id, player, skyId });
    const ctx = this.ctx;
    // launch: a cloud of booster smoke and dust round the turret
    ctx.fx.smoke(_p, 1.6);
    ctx.fx.dust(_to.set(lx, ly - 1, lz), 1.2);
    try {
      s.input.onLaunch?.(_p, _d, player ? 'player' : 'sky');
    } catch {
      /* the site's own reaction */
    }
    ctx.events.emit('missiles.sam', { site: s.input.id, position: _p.clone(), target: player ? 'player' : 'sky', skyId: skyId >= 0 ? skyId : null });
    if (player && this.clock - this.toastT > C.toastS) {
      this.toastT = this.clock;
      const fl = ctx.game.mode === 'plane' ? ' — FLARES (H)' : ' — move!';
      ctx.events.emit('toast', { text: `🚨 SAM LAUNCH · ${s.input.name ?? 'air defence'}${fl}`, ms: 2200 });
      ctx.events.emit('vibrate', { pattern: VIB });
    }
    return true;
  }

  /** `sam` command: list · here [calm] (a hostile quad 1.2 km ahead of you) · off (removes it) · clear. */
  command(args: string[]): string {
    const a = (args[0] ?? '').toLowerCase();
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    if (a === 'here' || a === 'test') {
      const f = ctx.control.active.focus;
      if (!f) return 'error: no player focus';
      const cam = ctx.engine.camera;
      cam.getWorldDirection(_d);
      _d.y = 0;
      if (_d.lengthSq() < 1e-4) _d.set(0, 0, 1);
      _d.normalize();
      const x = f.x + _d.x * 1200, z = f.z + _d.z * 1200;
      const y = ctx.world.groundHeightAt(x, z) + 2;
      const calm = (args[1] ?? '').toLowerCase() === 'calm';
      this.add({ id: 'sam.test', name: 'test site', kind: 'quad', pos: { x: x + o.x, y, z: z + o.z }, hostileWhen: () => !calm });
      this.sites.get('sam.test')!.gapT = 0.5;
      ctx.fx.smoke(_p.set(x, y + 4, z), 3);
      return `SAM site 'sam.test' (quad, ${calm ? 'sky planes only' : 'HOSTILE: shoots at you'}) 1.2 km ahead at ${Math.round(x + o.x)}, ${Math.round(z + o.z)}`;
    }
    if (a === 'off') {
      this.remove('sam.test');
      return 'test SAM site removed';
    }
    const lines = [`${this.sites.size} SAM site(s), ${this.flying.length} SAM(s) in flight, ${this.fired} fired`];
    const f = ctx.control.active.focus;
    for (const s of this.sites.values()) {
      const P = s.input.pos;
      const d = f ? Math.round(Math.sqrt((P.x - o.x - f.x) ** 2 + (P.z - o.z - f.z) ** 2)) : -1;
      lines.push(`- ${s.input.id} ${s.input.kind} ${s.rounds}/${s.tubes} rounds${s.input.hostileWhen && safe(s.input.hostileWhen) ? ' HOSTILE' : ''}${d >= 0 ? ` ${d} m` : ''}`);
      if (lines.length > 24) break;
    }
    return lines.join('\n');
  }

  info(): { sites: number; inFlight: number; atPlayer: number; fired: number } {
    let atPlayer = 0;
    for (const f of this.flying) if (f.player) atPlayer++;
    return { sites: this.sites.size, inFlight: this.flying.length, atPlayer, fired: this.fired };
  }

  dispose(): void {
    this.sites.clear();
    this.flying.length = 0;
  }
}

function safe(fn: () => boolean): boolean {
  try {
    return !!fn();
  } catch {
    return false;
  }
}

let live: SamSites | null = null;
export function setLiveSam(s: SamSites | null): void {
  live = s;
}

registerAgentCommand(
  'sam',
  (args) => live?.command(args) ?? 'error: missiles off',
  'S09 live SAM sites: `sam` lists them · `sam here` = a HOSTILE quad site 1.2 km ahead (flares: H) · `sam here calm` = shoots sky planes only · `sam off`',
  { feature: 'missiles', aliases: ['sams'] },
);
registerAgentState('sam', () => live?.info() ?? null);
