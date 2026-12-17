import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { PK_HOMING } from '../weapons/Projectiles';
import type { FlightStep, WeaponDef, WeaponHost, WeaponTarget } from '../weapons/types';
import { GCFG } from './config';
import type { Gunship } from './Gunship';

/**
 * T7-N06 · threats to the gunship. God toggle "Air defences" (`gyre threat on`) puts 3 SAM sites around the orbit
 * centre (ABSOLUTE); every samGap s one within range fires a 'gyre.sam' (X01 homing, heat seeker) at the gunship. The
 * SAM's flight hook pops it up out of the tube and, within 32 m of the gunship, detonates it ON AN ENGINE: P03 part
 * damage (skyTraffic.damage) sets the nearest engine burning (a second hit on it tears it off). The system counts
 * engines out: one = the orbit sinks, two = the long fall. Flares (H): 3 per press from the wing roots, 6 presses then
 * a 20 s reload; every SAM chasing the gunship within 3 km diverts to one with p 0.8. S09 bases near the orbit shoot at
 * it too (any real sky plane is their target).
 */

interface Site {
  ax: number;
  az: number;
  y: number;
  gap: number;
}

interface WeaponsPool {
  pool: { hi: number; alive: Uint8Array; kind: Uint8Array; targets: (WeaponTarget | null)[]; px: Float32Array; py: Float32Array; pz: Float32Array; life: Float32Array } | null;
}

const _p = new THREE.Vector3();
const _d = new THREE.Vector3();
const _e = new THREE.Vector3();

export class Threat {
  on = false;
  sites: Site[] = [];
  flarePresses = 0;
  flareReloadT = 0;
  launched = 0;
  hits = 0;
  diverted = 0;
  private def: WeaponDef | null = null;
  private host: WeaponHost;
  private target: WeaponTarget;
  private g: Gunship | null = null;
  private flareSlots: number[] = [];

  constructor(private ctx: GameContext) {
    this.host = {
      id: 'gyre.sam', kind: 'turret', team: 'bases', object: new THREE.Object3D(), aim: 'boresight',
      mounts: [{ name: 'tube', local: new THREE.Vector3(), dir: new THREE.Vector3(0, 0, 1) }],
      velocity: (out) => out.set(0, 0, 0),
      excludeBody: null,
    };
    const t: WeaponTarget = {
      key: 'gyre:ship', kind: 'plane', label: 'Gyre gunship', pos: new THREE.Vector3(), vel: new THREE.Vector3(), radius: 22, heat: 1, stealth: 0,
      alive: () => !!this.g?.alive,
    };
    t.refresh = () => {
      const p = this.g?.plane();
      if (!p) return;
      t.pos.copy(p.pos);
      t.vel.copy(p.vel);
      t.skyId = p.id;
    };
    this.target = t;
  }

  private ensureDef(): WeaponDef | null {
    const w = this.ctx.weapons;
    if (!w) return null;
    if (!this.def) {
      this.def = {
        id: 'gyre.sam', name: 'SAM (air defence)', icon: '🛰️', hosts: [], category: 'launcher',
        fire: { mode: 'semi', rate: 1, spreadRad: 0 },
        alt: 'none', mag: 1, reloadS: 0,
        projectile: {
          kind: 'homing', speed: 420, boostS: 1.2, life: 26, model: 'missile', trail: 'ribbon',
          seek: { cone: 1.2, range: 9000, turnRate: 1.4, terminal: 60, heat: true },
          flight: (f) => this.flight(f),
        },
        hit: { kind: 'explosion', radius: 6, impulse: 4000, fx: 'medium', dp: 40 },
        color: 0xfff0d0, sound: 'rocket',
        blurb: 'Air defence: curls after the gunship. Flares (H) fool it.',
      };
      w.registerWeapon(this.def);
    }
    return this.def;
  }

  /** Pop-up out of the tube, then the seeker; near the gunship: the warhead goes off on an engine. */
  private flight(f: FlightStep): void {
    if (f.t < 0.9) {
      f.guide = false;
      return;
    }
    const g = this.g;
    const p = g?.plane();
    if (!g || !p || p.hit || f.target !== this.target) return;
    const dx = f.pos.x - p.pos.x, dy = f.pos.y - p.pos.y, dz = f.pos.z - p.pos.z;
    if (dx * dx + dy * dy + dz * dz > 32 * 32) return;
    f.detonate = true;
    _p.copy(f.pos);
    this.engineHit(p, _p);
  }

  setOn(on: boolean, g: Gunship | null): string {
    this.on = on;
    this.sites.length = 0;
    if (!on) return '🛡 air defences off';
    if (!g) return '🛡 air defences armed (they come up around the next gunship orbit)';
    this.placeSites(g);
    return '⚠ air defences up: 3 SAM sites around the orbit · H = flares';
  }

  private placeSites(g: Gunship): void {
    this.sites.length = 0;
    const o = this.ctx.origin.offset;
    for (let k = 0; k < 3; k++) {
      const a = (k / 3) * Math.PI * 2 + 0.4;
      const ax = g.cx + Math.cos(a) * 2400, az = g.cz + Math.sin(a) * 2400;
      let y = 0;
      try {
        y = this.ctx.world.groundHeightAt(ax - o.x, az - o.z);
      } catch {
        y = 0;
      }
      this.sites.push({ ax, az, y: Number.isFinite(y) ? Math.max(0, y) : 0, gap: 3 + k * 2.5 });
    }
  }

  /** Every frame (game dt) while a gunship is yours. */
  update(dt: number, g: Gunship | null): void {
    this.g = g;
    if (this.flareReloadT > 0) {
      this.flareReloadT -= dt;
      if (this.flareReloadT <= 0) this.flarePresses = 0;
    }
    if (g && g.alive && g.phase !== 'down') this.interceptBases(g);
    if (!this.on || !g || !g.alive || g.phase !== 'orbit') return;
    if (!this.sites.length) this.placeSites(g);
    const p = g.plane();
    const w = this.ctx.weapons;
    if (!p || !w) return;
    const o = this.ctx.origin.offset;
    let inFlight = 0;
    const P = (w as unknown as WeaponsPool).pool;
    if (P) for (let i = 0; i < P.hi; i++) if (P.alive[i] && P.kind[i] === PK_HOMING && P.targets[i] === this.target) inFlight++;
    for (const s of this.sites) {
      s.gap -= dt;
      if (s.gap > 0 || inFlight >= GCFG.samMaxInFlight) continue;
      const lx = s.ax - o.x, lz = s.az - o.z;
      const dx = p.pos.x - lx, dy = p.pos.y - s.y, dz = p.pos.z - lz;
      if (dx * dx + dy * dy + dz * dz > GCFG.samRange * GCFG.samRange) continue;
      s.gap = GCFG.samGap * (0.8 + Math.random() * 0.6);
      const def = this.ensureDef();
      if (!def) return;
      this.target.refresh!();
      _p.set(lx, s.y + 3, lz);
      _d.set(0, 1, 0);
      w.spawnProjectile({ weapon: def, position: _p, dir: _d, target: this.target, host: this.host });
      this.ctx.fx.smoke(_p, 1.2);
      this.ctx.fx.flash?.(_p.x, _p.y, _p.z, 14, 6, 60);
      this.launched++;
      inFlight++;
      this.ctx.events.emit('toast', { text: '⚠ SAM LAUNCH · H = flares', ms: 1600 });
    }
  }

  /**
   * S09 base SAMs chase any real sky plane and their warhead would break the gunship outright (no long fall): one that
   * closes within 70 m of it bursts there instead (its target dropped, life ended = X01's own air burst, too far to
   * reach the airframe) and the nearest engine takes the hit through P03 part damage, like ours.
   */
  private interceptBases(g: Gunship): void {
    const p = g.plane();
    const P = (this.ctx.weapons as unknown as WeaponsPool | undefined)?.pool;
    if (!p || !P) return;
    for (let i = 0; i < P.hi; i++) {
      if (!P.alive[i] || P.kind[i] !== PK_HOMING) continue;
      const t = P.targets[i];
      if (!t || t === this.target || t.skyId !== p.id) continue;
      const dx = P.px[i] - p.pos.x, dy = P.py[i] - p.pos.y, dz = P.pz[i] - p.pos.z;
      if (dx * dx + dy * dy + dz * dz > 70 * 70) continue;
      P.targets[i] = null;
      P.life[i] = 0;
      _p.set(P.px[i], P.py[i], P.pz[i]);
      this.engineHit(p, _p);
    }
  }

  private engineHit(p: NonNullable<ReturnType<Gunship['plane']>>, at: THREE.Vector3): void {
    let best = '', bd = Infinity;
    for (let e = 1; e <= 4; e++) {
      const info = p.visual.partByName[`engine${e}`];
      if (!info || info.object.parent !== p.visual.root) continue;
      info.object.getWorldPosition(_e);
      const d = _e.distanceToSquared(at);
      if (d < bd) {
        bd = d;
        best = info.name;
      }
    }
    if (!best) best = 'wingL2';
    const hp = (this.ctx.breakup as { partHp?: (t: unknown, n: string) => number }).partHp?.(p.tracked, best) ?? 100;
    this.ctx.skyTraffic?.damage(p.id, best, hp * 0.6, 'explosion');
    this.hits++;
    this.ctx.events.emit('toast', { text: `💥 SAM hit · ${best.replace('engine', 'ENGINE ')} ON FIRE`, ms: 2200 });
    this.ctx.events.emit('vibrate', { pattern: [80, 40, 120] });
    this.ctx.cameraRig.shake(0.5, 0.6);
  }

  /** H: 3 flares arcing off the wings, every SAM chasing the gunship diverts with p 0.8. Report text. */
  flares(g: Gunship | null): string {
    const p = g?.plane();
    if (!g || !p || p.hit) return 'error: no gunship';
    if (this.flareReloadT > 0) return `error: flares reloading (${Math.ceil(this.flareReloadT)} s)`;
    const fl = this.ctx.features.jetweapons?.flares;
    this.flarePresses++;
    if (this.flarePresses >= GCFG.flarePresses) this.flareReloadT = GCFG.flareReload;
    if (!fl) return 'error: no flares (jet weapons are off)';
    const slots = this.flareSlots;
    slots.length = 0;
    const y = g.yaw;
    for (let k = 0; k < GCFG.flaresPerPress; k++) {
      const s = k % 2 ? 1 : -1;
      _d.set(Math.cos(y) * s * (16 + k * 4), -8 - k * 5, -Math.sin(y) * s * (16 + k * 4));
      slots.push(fl.eject(p.pos, p.vel, _d));
    }
    const P = (this.ctx.weapons as unknown as WeaponsPool | undefined)?.pool;
    let n = 0;
    if (P && slots.length) {
      for (let i = 0; i < P.hi; i++) {
        if (!P.alive[i] || P.kind[i] !== PK_HOMING) continue;
        const t = P.targets[i];
        if (!t || (t !== this.target && t.skyId !== p.id)) continue;
        const dx = P.px[i] - p.pos.x, dy = P.py[i] - p.pos.y, dz = P.pz[i] - p.pos.z;
        if (dx * dx + dy * dy + dz * dz > 3000 * 3000 || Math.random() >= GCFG.flareDivert) continue;
        const ft = fl.targets[slots[(Math.random() * slots.length) | 0]];
        ft.refresh?.();
        P.targets[i] = ft;
        n++;
      }
    }
    this.diverted += n;
    const left = Math.max(0, GCFG.flarePresses - this.flarePresses);
    return `✨ flares${n ? ` · ${n} SAM${n > 1 ? 's' : ''} decoyed` : ''} · ${left ? `${left} left` : `reloading ${GCFG.flareReload} s`}`;
  }

  get flaresLeft(): number {
    return this.flareReloadT > 0 ? 0 : Math.max(0, GCFG.flarePresses - this.flarePresses);
  }
}
