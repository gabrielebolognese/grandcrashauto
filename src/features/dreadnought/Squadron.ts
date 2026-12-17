import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registry, type Handoff } from '../../game/registry';
import { naturalHeightAbs } from '../../missiles/ground';
import { newWaterInfo, waterInfoAbs } from '../../terrain/gen/water';
import { KN, SHIP_SPECS } from '../ships/config';
import type { ShipRec } from '../ships/Ships';
import { DN } from './config';
import type { DreadSystem, Team, Tgt, War } from './Dread';

/**
 * T7-N01 · AI squadrons (1–4+ warships in line ahead, 600 m apart) and the bombardment chaos. The leader steers to
 * cross your T at 10–14 km (closing at 40° when far, opening when too close, broadside-on in the band), the others
 * follow in its wake. Every reload they fire a salvo whose spread tightens (3× → ×0.7 per salvo → 1×): straddles,
 * near misses walking closer. Targets: your ship, else you anywhere in range (a car on the coast road gets shelled),
 * else the other side's warships. Past 40 % flooding a ship turns away, past 70 % she scuttles. Ships are driven by
 * SH02's helm ('fleet' driver: SH02's traffic AI leaves them alone) at 4 Hz.
 */

const WI = newWaterInfo();
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _h: Handoff = { position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true };
const wrap = (a: number) => {
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
};

export interface AiShip {
  id: string;
  team: 'hostile' | 'friendly';
  line: number;
  slot: number;
  salvo: number;
  side: 1 | -1;
  state: 'sail' | 'away' | 'sunk';
  /** a town under bombardment (ABSOLUTE centre) */
  bombard: { ax: number; az: number; name: string; until: number; next: number; i: number } | null;
  flakT: number;
  lastKey: string;
}

export class Squadron {
  readonly ai = new Map<string, AiShip>();
  private lines = 0;
  private t = 0;

  constructor(private ctx: GameContext, private dread: DreadSystem) {}

  get bombarding(): number {
    let n = 0;
    for (const a of this.ai.values()) if (a.bombard && a.state !== 'sunk') n++;
    return n;
  }

  /** Where you are (LOCAL) in any mode. */
  private me(out: THREE.Vector3): boolean {
    try {
      const f = this.ctx.control.active?.focus;
      if (f) {
        out.copy(f);
        return true;
      }
      out.copy(this.ctx.control.handoff(_h).position);
      return true;
    } catch {
      out.copy(this.ctx.engine.camera.position);
      return true;
    }
  }

  /** A deep-water spot for a line of `n` hulls (ABSOLUTE centre + its heading) `dist` m out around an ABSOLUTE point. */
  findSea(cx: number, cz: number, dists: number[], n: number, depth: number): { ax: number; az: number; yaw: number } | null {
    for (const d of dists) {
      for (let k = 0; k < 24; k++) {
        const b = (k / 24) * Math.PI * 2 + (d % 7);
        const ax = cx + Math.sin(b) * d;
        const az = cz + Math.cos(b) * d;
        // the line runs across the bearing (crossing the T)
        const yaw = b + Math.PI / 2;
        let ok = true;
        for (let i = -1; i <= n; i++) {
          const s = (i - (n - 1) / 2) * DN.lineGap;
          const I = waterInfoAbs(ax + Math.sin(yaw) * s, az + Math.cos(yaw) * s, WI);
          if (I.kind === 'none' || !(I.depth > depth)) {
            ok = false;
            break;
          }
        }
        if (ok) return { ax, az, yaw };
      }
    }
    return null;
  }

  /**
   * A squadron of n warships (types in order), `team` hostile (fights you) or friendly (fights the hostiles), around
   * an ABSOLUTE point (default: you). Returns a report.
   */
  spawn(n: number, team: 'hostile' | 'friendly', types: ('dreadnought' | 'cruiser')[], at?: { ax: number; az: number; dists?: number[] }): string {
    const sys = this.dread.ships;
    if (!sys) return 'error: the ships feature is off';
    const phone = this.ctx.quality.isMobile || this.ctx.quality.level === 'low';
    const cap = phone ? DN.aiMaxPhone : DN.aiMax;
    let live = 0;
    for (const a of this.ai.values()) if (a.state !== 'sunk') live++;
    n = Math.max(1, Math.min(n, cap - live));
    if (n <= 0 || live >= cap) return `error: ${live} AI warships already sail (cap ${cap}): "squadron clear" first`;
    const off = this.ctx.origin.offset;
    let cx = at?.ax;
    let cz = at?.az;
    if (cx === undefined || cz === undefined) {
      this.me(_v);
      cx = _v.x + off.x;
      cz = _v.z + off.z;
    }
    const sea = this.findSea(cx, cz, at?.dists ?? [12000, 9500, 7000, 4500, 2500], n, 14);
    if (!sea) return 'error: no open sea for a battle line within 12 km (teleport to a sea first: "teleport battle line")';
    const line = ++this.lines;
    const ids: string[] = [];
    for (let i = 0; i < n; i++) {
      const type = types[i % types.length];
      const s = (i - (n - 1) / 2) * DN.lineGap;
      // line ahead: slot 0 leads (the furthest along the heading)
      const ax = sea.ax + Math.sin(sea.yaw) * -s;
      const az = sea.az + Math.cos(sea.yaw) * -s;
      const info = sys.spawn(type, { position: _v.set(ax - off.x, 0, az - off.z), yaw: sea.yaw, speedKn: 16 });
      if (!info) continue;
      const r = sys.rec(info.id);
      if (r) this.take(r, team, line, ids.length, null);
      ids.push(info.id);
    }
    if (!ids.length) return `error: ${sys.lastError || 'the ships could not be placed'}`;
    const dist = Math.round(Math.sqrt((sea.ax - cx) ** 2 + (sea.az - cz) ** 2) / 100) / 10;
    this.ctx.events.emit('toast', { text: `${team === 'hostile' ? '☠️ Enemy squadron' : '⚓ Friendly squadron'} · ${ids.length} warship${ids.length > 1 ? 's' : ''} ${dist} km out`, ms: 2600 });
    return `${team} squadron #${line}: ${ids.map((id) => `#${id}`).join(' ')} (${ids.length} × ${types.join('/')}) ${dist} km away, in line ahead`;
  }

  /** Put a ship under fleet AI. */
  take(r: ShipRec, team: 'hostile' | 'friendly', line: number, slot: number, bombard: AiShip['bombard']): boolean {
    const sys = this.dread.ships;
    if (!sys) return false;
    if (!sys.takeHelm(r, 'fleet')) return false;
    if (r.wheel) {
      r.wheel.courseYaw = r.yaw;
      r.wheel.speedHold = 16 * KN;
    }
    this.ai.set(r.id, { id: r.id, team, line, slot, salvo: 0, side: Math.random() < 0.5 ? 1 : -1, state: 'sail', bombard, flakT: 0, lastKey: '' });
    return true;
  }

  clear(): number {
    const sys = this.dread.ships;
    let n = 0;
    for (const a of this.ai.values()) {
      if (sys?.despawn(a.id)) n++;
    }
    this.ai.clear();
    return n;
  }

  /** Bombard a town: one AI dreadnought ≥ 12 km out walks salvos across its blocks for `minutes`. */
  bombard(words: string[], minutes: number): string {
    const ctx = this.ctx;
    const c = words.length ? ctx.commands.findTarget(words) : this.nearestCity();
    if (!c) return `error: no such place "${words.join(' ')}" (try: bombard downtown)`;
    const sea = this.findSea(c.x, c.z, [12500, 15000, 18000, 21000, 9000], 1, 14);
    if (!sea) return `error: no sea within 21 km of ${c.name} for a battleship`;
    // the line of fire: no mountain range in between taller than the shell's arc can clear
    let hiPeak = 0;
    for (let i = 1; i < 24; i++) {
      const f = i / 24;
      hiPeak = Math.max(hiPeak, naturalHeightAbs(sea.ax + (c.x - sea.ax) * f, sea.az + (c.z - sea.az) * f));
    }
    if (hiPeak > 2500) return `error: mountains (${Math.round(hiPeak)} m) block the line of fire to ${c.name}`;
    const sys = this.dread.ships;
    if (!sys) return 'error: the ships feature is off';
    const off = ctx.origin.offset;
    const yaw = Math.atan2(c.x - sea.ax, c.z - sea.az) + Math.PI / 2; // broadside to the town
    const info = sys.spawn('dreadnought', { position: _v.set(sea.ax - off.x, 0, sea.az - off.z), yaw, speedKn: 4 });
    if (!info) return `error: ${sys.lastError || 'no water'}`;
    const r = sys.rec(info.id);
    if (!r || !this.take(r, 'hostile', ++this.lines, 0, { ax: c.x, az: c.z, name: c.name, until: this.dread.clock + minutes * 60, next: this.dread.clock + 6, i: 0 })) return 'error: the dreadnought could not take her helm';
    if (r.wheel) r.wheel.speedHold = 3 * KN;
    const d = Math.round(Math.sqrt((sea.ax - c.x) ** 2 + (sea.az - c.z) ** 2) / 100) / 10;
    ctx.events.emit('toast', { text: `☠️ NAVAL BOMBARDMENT · a dreadnought ${d} km off ${c.name} · salvos every ${DN.bombardEvery} s`, ms: 3200 });
    return `bombardment of ${c.name}: dreadnought #${info.id} ${d} km out, ${Math.round(minutes * 60 / DN.bombardEvery)} salvos over ${minutes} min (first in ~6 s + the turrets training)`;
  }

  nearestCity(): { x: number; z: number; name: string } | null {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    this.me(_v);
    const px = _v.x + o.x;
    const pz = _v.z + o.z;
    let best: { x: number; z: number; name: string } | null = ctx.commands.findTarget(['downtown']);
    let bd = best ? (best.x - px) ** 2 + (best.z - pz) ** 2 : Infinity;
    try {
      for (const pl of registry.placesCached(ctx)) {
        if (pl.category !== 'city' || !Number.isFinite(pl.ax) || !Number.isFinite(pl.az)) continue;
        const d = (pl.ax - px) ** 2 + (pl.az - pz) ** 2;
        if (d < bd) {
          bd = d;
          best = { x: pl.ax, z: pl.az, name: pl.name };
        }
      }
    } catch {
      /* places not ready */
    }
    return best;
  }

  /** 4 Hz brain. */
  update(dt: number): void {
    if (!this.ai.size) return;
    this.t += dt;
    if (this.t < 0.25) return;
    const step = this.t;
    this.t = 0;
    const sys = this.dread.ships;
    if (!sys) return;
    for (const [id, a] of this.ai) {
      const r = sys.rec(id);
      if (!r || r.dead) {
        this.ai.delete(id);
        continue;
      }
      const w = this.dread.war(id);
      if (w) w.team = a.team;
      if (a.state === 'sunk') continue;
      const f = r.rail?.float;
      const flood = f ? f.floodFrac : 0;
      if (flood > DN.scuttleFlood || r.kind === 'wreck' || r.driver !== 'fleet') {
        if (flood > DN.scuttleFlood && r.driver === 'fleet') {
          sys.releaseHelm(r);
          void this.ctx.commands.run(`ship scuttle ${id}`);
          this.ctx.events.emit('toast', { text: `🏳️ ${SHIP_SPECS[r.type].name} #${id} is scuttled · her crew takes to the boats`, ms: 2200 });
        }
        a.state = 'sunk';
        continue;
      }
      if (flood > DN.turnAwayFlood && a.state === 'sail') {
        a.state = 'away';
        this.ctx.events.emit('toast', { text: `🌊 ${SHIP_SPECS[r.type].name} #${id} is hit hard and turns away`, ms: 1800 });
      }
      this.brain(r, a, w, step);
    }
  }

  private brain(r: ShipRec, a: AiShip, w: War | null, dt: number): void {
    const wh = r.wheel;
    if (!wh) return;
    const d = this.dread;
    const off = this.ctx.origin.offset;
    const vTop = (SHIP_SPECS[r.type].topSpeed / 3.6);
    // ── target ──
    let tgt: Tgt | null = null;
    let tx = 0;
    let tz = 0;
    let ty = 0;
    if (a.bombard) {
      if (d.clock > a.bombard.until) a.bombard = null;
    }
    if (a.bombard) {
      // the town raster: 3 × 3 blocks 220 m apart, walking row by row
      const i = a.bombard.i % 9;
      tx = a.bombard.ax + ((i % 3) - 1) * 220;
      tz = a.bombard.az + (Math.floor(i / 3) - 1) * 220;
      const h = this.ctx.commands.aimAt(tx, tz);
      ty = h ?? naturalHeightAbs(tx, tz);
    } else {
      tgt = this.pickTarget(a, w);
      if (tgt && d.tgtPos(tgt, _v, _w)) {
        tx = _v.x + off.x;
        tz = _v.z + off.z;
        ty = _v.y;
      } else tgt = null;
    }
    const hasTgt = !!a.bombard || !!tgt;
    const dx = tx - r.ax;
    const dz = tz - r.az;
    const range = Math.sqrt(dx * dx + dz * dz);
    const brg = Math.atan2(dx, dz);
    // ── helm ──
    let course = r.yaw;
    let speed = 16 * KN;
    const leader = this.leaderOf(a);
    if (a.state === 'away') {
      course = hasTgt ? brg + Math.PI : r.yaw;
      speed = vTop;
    } else if (a.bombard) {
      course = brg + Math.PI / 2;
      speed = 3 * KN;
    } else if (leader && leader !== r) {
      // follow the leader's wake: a station `gap × slot` astern of her
      const back = DN.lineGap * a.slot;
      const px = leader.ax - Math.sin(leader.yaw) * back;
      const pz = leader.az - Math.cos(leader.yaw) * back;
      const ex = px - r.ax;
      const ez = pz - r.az;
      const e = Math.sqrt(ex * ex + ez * ez);
      const ahead = ex * Math.sin(r.yaw) + ez * Math.cos(r.yaw);
      course = e > 120 ? Math.atan2(ex, ez) : leader.yaw;
      speed = Math.max(2, Math.min(vTop, Math.abs(leader.dyn?.vl ?? leader.v) + Math.max(-3, Math.min(3, ahead * 0.01))));
    } else if (hasTgt) {
      // cross the T: close at 40°, open at 140°, broadside-on in the band
      const off2 = range > DN.engageMax ? 0.7 : range < DN.engageMin ? 2.45 : Math.PI / 2;
      course = brg + a.side * off2;
      speed = range > DN.engageMax ? vTop * 0.95 : 0.8 * vTop;
    }
    // keep off the shore: look 1.2 km ahead along the course, turn away from land
    const lx = r.ax + Math.sin(course) * 1200;
    const lz = r.az + Math.cos(course) * 1200;
    const I = waterInfoAbs(lx, lz, WI);
    if (I.kind === 'none' || !(I.depth > SHIP_SPECS[r.type].T + 3)) {
      course = r.yaw + a.side * 1.1;
      a.side = (a.side === 1 ? -1 : 1) as 1 | -1;
    }
    wh.courseYaw = wrap(course);
    wh.speedHold = speed;
    // ── guns ──
    if (!w || !hasTgt) return;
    if (a.bombard) {
      if (d.clock < a.bombard.next) return;
      const yLocal = ty;
      if (d.order(w, 'main', tx, yLocal, tz, { spread: 1.4 })) {
        a.bombard.next = d.clock + DN.bombardEvery;
        a.bombard.i++;
      }
      return;
    }
    const reach = d.reach(w, 'main');
    if (range < reach && !w.orders.main) {
      const ready = w.mounts.some((m) => m.def.battery === 'main' && m.ready <= 0);
      if (ready) {
        const key = tgt ? (tgt.kind === 'ship' ? `s${tgt.id}` : tgt.kind === 'sky' ? `k${tgt.id}` : 'p') : '';
        if (key !== a.lastKey) {
          a.lastKey = key;
          a.salvo = 0;
        }
        const spread = Math.max(1, DN.aiSpread0 * Math.pow(DN.aiTighten, a.salvo));
        if (d.order(w, 'main', tx, ty, tz, { tgt, spread })) a.salvo++;
      }
    }
    if (range < d.reach(w, 'secondary') && !w.orders.secondary) d.order(w, 'secondary', tx, ty, tz, { tgt, spread: 1.5 });
    // a Corsair's torpedoes at ships inside 7 km
    if (w.type === 'cruiser' && tgt?.kind === 'ship' && range < 7000) d.torpedoes(w, _v.set(tx - off.x, 0, tz - off.z));
    // flak at you in a plane within 4 km
    if (tgt?.kind === 'player' && (this.ctx.game.mode === 'plane' || this.ctx.game.mode === 'heli') && range < 4000) {
      a.flakT -= dt;
      if (a.flakT <= 0) {
        a.flakT = 0.5;
        d.flak(w, _v.set(tx - off.x, ty, tz - off.z), { kind: 'player' });
      }
    }
  }

  private leaderOf(a: AiShip): ShipRec | null {
    const sys = this.dread.ships;
    if (!sys || a.slot === 0) return null;
    let best: ShipRec | null = null;
    let bs = 1e9;
    for (const b of this.ai.values()) {
      if (b.line !== a.line || b.state === 'sunk' || b.slot >= a.slot) continue;
      const r = sys.rec(b.id);
      if (r && !r.dead && b.slot < bs) {
        bs = b.slot;
        best = r;
      }
    }
    return best;
  }

  /** Hostiles: your ship, else you within reach, else friendly warships. Friendlies: the nearest hostile. */
  private pickTarget(a: AiShip, w: War | null): Tgt | null {
    const d = this.dread;
    const sys = d.ships;
    if (!sys || !w) return null;
    const reach = d.reach(w, 'main');
    if (a.team === 'hostile') {
      const mine = sys.player.rec;
      if (mine && !mine.dead && this.ctx.game.mode === 'ship') return { kind: 'ship', id: mine.id };
      if (this.me(_v) && _v.distanceTo(w.pos) < reach) return { kind: 'player' };
    }
    let best: Tgt | null = null;
    let bd = reach * reach;
    for (const o of d.list) {
      if (o === w) continue;
      const enemy = a.team === 'hostile' ? o.team === 'friendly' || o.team === 'player' : o.team === 'hostile';
      if (!enemy) continue;
      const dd = o.pos.distanceToSquared(w.pos);
      if (dd < bd) {
        bd = dd;
        best = { kind: 'ship', id: o.id };
      }
    }
    return best;
  }

  /** The team of a ship under AI (null = not ours). */
  teamOf(id: string): Team | null {
    return this.ai.get(id)?.team ?? null;
  }
}
