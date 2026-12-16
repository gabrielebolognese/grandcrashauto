import { CONFIG } from '../../config';
import type { GameEvents } from '../../core/events';
import type { GameContext } from '../../game/contracts';
import { naturalHeightAbs } from '../../missiles/ground';
import type { SfxBank } from '../bakes';
import { farCutoff, type Held, type Sfx } from '../Sfx';
import type { Listener, Vec3Like } from '../Voices';
import { CINE } from './config';
import { len3 } from '../../npc/nogc';

const CAP = 24;
const K_HIT = 0;
const K_SUB = 1;
/** Echo scan rings (m from the horn) and 8 compass directions: one ring per frame. */
const RINGS = [120, 240, 420, 700, 1100, 1700, 2500];
const DIRS = 8;
const DIR_X = new Float32Array(DIRS);
const DIR_Z = new Float32Array(DIRS);
for (let j = 0; j < DIRS; j++) {
  DIR_X[j] = Math.cos((j / DIRS) * Math.PI * 2);
  DIR_Z[j] = Math.sin((j / DIRS) * Math.PI * 2);
}
/** shipImpact `other` names that are small stuff (no hull ring, just the crunch). */
const SMALL = new Set(['npc', 'debris', 'prop', 'parked', 'player', 'car', 'vehicle', 'body', 'tree', 'animal']);
const rnd = (a: number, b: number) => a + Math.random() * (b - a);
const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v);

interface Scrape {
  h: Held;
  env: GainNode;
  bp1: BiquadFilterNode;
  bp2: BiquadFilterNode;
  sq: OscillatorNode;
  sqG: GainNode;
  fk: number;
}

export interface ShipSoundStats {
  hits: number;
  grinds: number;
  scans: number;
  echoes: number;
  bells: number;
  engines: number;
  crowds: number;
  dropped: number;
}

/**
 * F11 slice 5 · ships (T7 ask, SH02 events). On top of SH01/SH02's own synths (horn, bridge bell, drone, groan):
 *  - shipImpact: the hull BOOMS and RINGS (an empty steel box: lower and longer the bigger she is; two rings when two
 *    hulls meet), plates crumple, rivets pop, the bow wave slaps back, a sub rumble under the big rams. Heard d / 343 s
 *    late. A contact that keeps coming back (SH02 re-emits every 0.35 s while she leans on it) becomes ONE held grind:
 *    shrieking steel with stick-slip squeals and a low grinding bed, following her until she is clear.
 *  - ships.horn: the horn ECHOES. One ring of 8 terrain samples per frame (120 m → 2.5 km around the horn, natural
 *    height: no hitches) finds cliffs and hillsides (and the city's walls); each reflector sends the blast back along
 *    its path (horn → wall → you), dulled, panned from the wall, the nearest first (≤ 4).
 *  - shipHorn (yours): heads turn on the shore and on deck (`npcs.hear`).
 *  - shipTelegraph (yours): the engine room answers with its repeater bell, then the engines: compressed-air start +
 *    chuffs on a start / reversal, a turbo spool going up, a wind-down to STOP, a cavitation roar on a crash stop.
 * Allocation-free per frame (typed-array queue in LOCAL coordinates, shifted on 'originShift').
 */
export class ShipSounds {
  private readonly px = new Float32Array(CAP);
  private readonly py = new Float32Array(CAP);
  private readonly pz = new Float32Array(CAP);
  private readonly at = new Float64Array(CAP);
  private readonly kind = new Uint8Array(CAP);
  /** hit: k · sub: seconds */
  private readonly pa = new Float32Array(CAP);
  /** hit: hull size 0..1 */
  private readonly pb = new Float32Array(CAP);
  /** hit: other (0 world, 1 ship, 2 small) */
  private readonly pc = new Float32Array(CAP);
  /** hit: groan (1) */
  private readonly pd = new Float32Array(CAP);
  private n = 0;
  private tokens = 3;
  /** ship id → ctx time of its last shipImpact (a contact that keeps coming = a grind) */
  private readonly lastHit = new Map<string, number>();
  private scrape: Scrape | null = null;
  private scrapeLast = -1;
  private scrapeK = 0;
  private scrapeNext = 0;
  private svx = 0;
  private svy = 0;
  private svz = 0;
  // the echo scan (one horn at a time)
  private scanOn = false;
  private scanK = 0;
  private sx = 0;
  private sy = 0;
  private sz = 0;
  private st0 = 0;
  private sf = 90;
  private sdur = 1.1;
  private scount = 1;
  private sbig = true;
  private sfound = 0;
  private sn = 0;
  /** ship id → the last telegraph order as a signed level (FULL ASTERN −1 … STOP 0 … FULL AHEAD 1, FLANK 1.25) */
  private readonly tel = new Map<string, number>();
  private readonly p = { x: 0, y: 0, z: 0 };
  readonly stats: ShipSoundStats = { hits: 0, grinds: 0, scans: 0, echoes: 0, bells: 0, engines: 0, crowds: 0, dropped: 0 };

  constructor(
    private ctx: GameContext,
    private ac: AudioContext,
    private sfx: Sfx,
    private listener: Listener,
    private bank: SfxBank,
  ) {}

  // ─────────────────────────────── events ───────────────────────────────
  /** SH02 'shipImpact' (LOCAL point on the hull, her velocity, the closing speed, ½ μ vn², what she hit). */
  onImpact(e: GameEvents['shipImpact']): void {
    const S = CINE.ships;
    if (!S.enabled) return;
    const now = this.sfx.now;
    const sz = this.sizeOf(this.lengthOf(e.shipId));
    const k = clamp(Math.log10(Math.max(1, e.energy) / S.impact.minE) / 4, 0, 1);
    const last = this.lastHit.get(e.shipId) ?? -9;
    this.lastHit.set(e.shipId, now);
    const v = e.velocity;
    const vn = e.normalSpeed;
    const tang = Math.sqrt(Math.max(0, v.x * v.x + v.y * v.y + v.z * v.z - vn * vn));
    if (now - last < S.scrape.window) {
      // still touching: a grind along her side (one held voice); a fresh bang only when she hits harder
      if (tang > 0.6) this.grind(e.position, v, Math.min(1, tang / S.scrape.fullSpeed), sz);
      if (vn < S.scrape.bangSpeed) return;
    }
    if (this.tokens < 1) {
      this.stats.dropped++;
      return;
    }
    this.tokens -= 1;
    const o = e.other;
    const other = o.startsWith('ship') ? 1 : SMALL.has(o) ? 2 : 0;
    const mine = this.ctx.ships?.driving?.id === e.shipId;
    const q = e.position;
    const d = this.push(K_HIT, q.x, q.y, q.z, k, sz, other, mine ? 0 : 1, S.impact.maxDist);
    if (d < 0) return;
    this.stats.hits++;
    if (e.energy >= S.sub.minE) this.push(K_SUB, q.x, q.y, q.z, 1.5 + 2.5 * k, 0, 0, 0, S.impact.maxDist * 1.3);
  }

  /** SH01 'ships.horn' (every horn: yours, the traffic's answers, warnings): scan for walls to echo off. */
  onHorn(id: string, pos: Vec3Like, long: boolean, count: number): void {
    const S = CINE.ships;
    if (!S.enabled || !S.echo.enabled) return;
    const now = this.sfx.now;
    if (this.scanOn) {
      this.stats.dropped++;
      return;
    }
    const L = this.listener.pos;
    if (len3(pos.x - L.x, pos.y - L.y, pos.z - L.z) > S.echo.reach) return;
    let f = 90;
    try {
      const t = this.ctx.ships?.get(id)?.type;
      if (t) f = S.hornHz[t] ?? f;
    } catch {
      /* ships gone */
    }
    this.startScan(pos, f, long, count, now);
  }

  /** SH02 'shipHorn' (yours): heads turn toward her on the shore and on deck. */
  onPlayerHorn(pos: Vec3Like, size: number): void {
    const C = CINE.ships.crowd;
    if (!CINE.ships.enabled || !C.enabled) return;
    try {
      this.ctx.npcs.hear?.(pos, C.radius + C.perMetre * Math.max(0, size));
      this.stats.crowds++;
    } catch {
      /* npcs gone */
    }
  }

  /** SH02 'shipTelegraph' (yours): the engine room answers, then the engines do. */
  onTelegraph(shipId: string, order: string): void {
    const S = CINE.ships;
    const T = S.telegraph;
    if (!S.enabled || !T.enabled) return;
    const ships = this.ctx.ships;
    const info = ships?.get(shipId);
    if (!ships || !info) return;
    const L = ships.specs[info.type]?.L ?? 60;
    if (L < T.minLength) return;
    const o = order.toUpperCase();
    const dir = o.includes('ASTERN') ? -1 : o.includes('AHEAD') || o.includes('FLANK') ? 1 : 0;
    const lvl = dir === 0 ? 0 : o.includes('FLANK') ? 1.25 : o.includes('FULL') ? 1 : o.includes('HALF') ? 0.6 : o.includes('DEAD') ? 0.15 : o.includes('SLOW') ? 0.35 : 0.5;
    const cur = dir * lvl;
    const prev = this.tel.get(shipId) ?? 0;
    this.tel.set(shipId, cur);
    // her engine room (LOCAL), heard d / 343 s late
    const p = this.p;
    const vis = info.visual;
    if (vis) {
      p.x = vis.root.position.x;
      p.y = vis.root.position.y;
      p.z = vis.root.position.z;
    } else {
      const off = this.ctx.origin.offset;
      p.x = info.ax - off.x;
      p.y = CONFIG.world.waterLevel + 2;
      p.z = info.az - off.z;
    }
    this.engineRoom(p, cur, prev, this.sizeOf(L));
  }

  /** The answer to an order change prev → cur (signed levels) from a LOCAL point. */
  private engineRoom(p: Vec3Like, cur: number, prev: number, sz: number): void {
    const S = CINE.ships;
    const T = S.telegraph;
    const Lp = this.listener.pos;
    const t0 = this.sfx.now + len3(p.x - Lp.x, p.y - Lp.y, p.z - Lp.z) / CONFIG.audio.speedOfSound;
    const lev = S.level;
    const ref = T.ref * (1 + sz);
    const crash = prev >= 0.55 && cur <= -0.99;
    if (this.sfx.shipBell(p, t0 + rnd(0.55, 0.85), crash ? 3 : 2, T.answer * lev, ref)) this.stats.bells++;
    const ts = t0 + (crash ? 0.9 : rnd(1.4, 2));
    const aCur = Math.abs(cur);
    const aPrev = Math.abs(prev);
    let ok = false;
    if (cur !== 0 && Math.sign(cur) !== Math.sign(prev)) {
      ok = this.sfx.shipAirStart(p, ts, Math.min(1, aCur), sz, T.air * lev, ref);
      if (crash) this.sfx.shipCavitation(p, ts + 0.9, 3 + 3 * sz, sz, T.cavitation * lev, ref);
    } else if (cur === 0 && prev !== 0) ok = this.sfx.shipWindDown(p, ts, Math.min(1, aPrev), sz, T.wind * lev, ref);
    else if (aCur > aPrev + 0.05) ok = this.sfx.shipSpool(p, ts, Math.min(1, aCur - aPrev), sz, T.spool * lev, ref);
    else if (aCur < aPrev - 0.05) ok = this.sfx.shipWindDown(p, ts, 0.4 * (aPrev - aCur), sz, T.wind * 0.6 * lev, ref);
    if (ok) this.stats.engines++;
  }

  // ─────────────────────────────── frame ───────────────────────────────
  update(now: number, rdt: number): void {
    const S = CINE.ships;
    this.tokens = Math.min(S.impact.burst, this.tokens + rdt * S.impact.perSecond);
    for (let i = this.n - 1; i >= 0; i--) {
      if (now < this.at[i]) continue;
      try {
        this.fire(i);
      } catch (err) {
        console.warn('[audio] ship sound failed', err);
      }
      const last = --this.n;
      if (i !== last) {
        this.kind[i] = this.kind[last];
        this.px[i] = this.px[last];
        this.py[i] = this.py[last];
        this.pz[i] = this.pz[last];
        this.at[i] = this.at[last];
        this.pa[i] = this.pa[last];
        this.pb[i] = this.pb[last];
        this.pc[i] = this.pc[last];
        this.pd[i] = this.pd[last];
      }
    }
    if (this.scanOn) this.scanStep(now);
    const s = this.scrape;
    if (s) {
      if (s.h.dead) this.scrape = null;
      else if (now - this.scrapeLast > S.scrape.hold) {
        s.h.stop(0.45);
        this.scrape = null;
      } else {
        // the grind rides along with her between contacts; stick-slip: a new grab every 60–160 ms
        s.h.pos.x += this.svx * rdt;
        s.h.pos.y += this.svy * rdt;
        s.h.pos.z += this.svz * rdt;
        if (now >= this.scrapeNext) {
          this.scrapeNext = now + rnd(0.06, 0.16);
          const k = this.scrapeK;
          s.bp1.frequency.setTargetAtTime(rnd(1200, 2500) * s.fk, now, 0.04);
          s.bp2.frequency.setTargetAtTime(rnd(2600, 4200) * s.fk, now, 0.03);
          s.sq.frequency.setTargetAtTime(rnd(650, 1400) * s.fk, now, 0.05);
          s.env.gain.setTargetAtTime(S.scrape.level * S.level * k * rnd(0.55, 1), now, 0.05);
          s.sqG.gain.setTargetAtTime(Math.random() < 0.35 ? 0.5 * k : 0.04, now, 0.06);
        }
      }
    }
  }

  /** Floating origin: queued positions, the scan's horn and the grind are LOCAL (held voices move in Sfx.shiftHeld). */
  shift(dx: number, dz: number): void {
    for (let i = 0; i < this.n; i++) {
      this.px[i] -= dx;
      this.pz[i] -= dz;
    }
    this.sx -= dx;
    this.sz -= dz;
  }

  /** Menus / garage / dispose: nothing pending, the grind stops. */
  clear(): void {
    this.n = 0;
    this.scanOn = false;
    this.lastHit.clear();
    this.tel.clear();
    if (this.scrape) {
      this.scrape.h.stop(0.2);
      this.scrape = null;
    }
  }

  state(): ShipSoundStats & { pending: number; grinding: boolean; scanning: boolean } {
    return { ...this.stats, pending: this.n, grinding: !!this.scrape && !this.scrape.h.dead, scanning: this.scanOn };
  }

  /** `sound ship …`: the same sounds `dist` m ahead of the camera. */
  test(what: string, a: number, dist: number): string {
    const L = this.listener;
    let fx = L.fwd.x;
    let fz = L.fwd.z;
    const len = Math.sqrt(fx * fx + fz * fz);
    if (len < 1e-4) {
      fx = 0;
      fz = -1;
    } else {
      fx /= len;
      fz /= len;
    }
    const x = L.pos.x + fx * dist;
    const z = L.pos.z + fz * dist;
    const y = Math.max(CONFIG.world.waterLevel, L.pos.y - 8);
    const late = `heard ${(dist / CONFIG.audio.speedOfSound).toFixed(1)} s late`;
    switch (what) {
      case 'scrape':
      case 'grind': {
        const sec = clamp(a || 4, 1, 20);
        const sz = 0.7;
        // a hull sliding along at 6 m/s for `sec` s: contacts every 0.35 s like SH02's
        for (let t = 0; t < sec; t += 0.35) this.push(K_HIT, x, y, z, -1 - t, sz, 0, 0, 1e9);
        return `a ${Math.round(sec)} s hull grind ${dist} m ahead: ${late}`;
      }
      case 'echo': {
        if (this.scanOn) return 'error: an echo scan is running: wait a second';
        this.startScan(this.p0(L.pos.x, y + 30, L.pos.z), 66, true, 1, this.sfx.now);
        return `a liner's long blast here: its echoes off the cliffs / the city within ${RINGS[RINGS.length - 1]} m (only the echoes: blow a real one with "horn long")`;
      }
      default: {
        // hit: a = hull length (m, 60), the energy of a hard ram for it
        const Lm = clamp(a || 60, 4, 400);
        const sz = this.sizeOf(Lm);
        const k = clamp(0.45 + 0.4 * sz, 0, 1);
        this.tokens = Math.max(this.tokens, 1);
        if (this.push(K_HIT, x, y, z, k, sz, 0, 1, 1e9) < 0) return 'error: the ship sound queue is full';
        if (k > 0.75) this.push(K_SUB, x, y, z, 1.5 + 2.5 * k, 0, 0, 0, 1e9);
        return `a ${Math.round(Lm)} m hull rams something ${dist} m ahead: ${late}`;
      }
    }
  }

  /** `sound ship telegraph <order>`: the engine room's answer to prev → cur (signed levels) `dist` m ahead. */
  testEngine(cur: number, prev: number, dist: number): string {
    const L = this.listener;
    let fx = L.fwd.x;
    let fz = L.fwd.z;
    const len = Math.sqrt(fx * fx + fz * fz);
    if (len < 1e-4) {
      fx = 0;
      fz = -1;
    } else {
      fx /= len;
      fz /= len;
    }
    const p = this.p0(L.pos.x + fx * dist, Math.max(CONFIG.world.waterLevel, L.pos.y - 8), L.pos.z + fz * dist);
    this.engineRoom(p, clamp(cur, -1, 1.25), clamp(prev, -1, 1.25), 0.85);
    const what = prev >= 0.55 && cur <= -0.99 ? 'crash stop: repeater bell ×3, air start, the shaft clunks, cavitation' : Math.sign(cur) !== Math.sign(prev) && cur !== 0 ? 'repeater bell, compressed-air start, chuffs, the load' : cur === 0 ? 'repeater bell, the engine runs down' : 'repeater bell, the turbos spool up';
    return `engine room ${dist} m ahead: ${what} (heard ${(dist / CONFIG.audio.speedOfSound).toFixed(1)} s late)`;
  }

  // ─────────────────────────────── internals ───────────────────────────────
  private p0(x: number, y: number, z: number): Vec3Like {
    const p = this.p;
    p.x = x;
    p.y = y;
    p.z = z;
    return p;
  }

  private lengthOf(id: string): number {
    try {
      const s = this.ctx.ships;
      const info = s?.get(id);
      return info ? s!.specs[info.type]?.L ?? 60 : 60;
    } catch {
      return 60;
    }
  }

  /** hull length (m) → 0..1 (4 m jet ski 0 … 400 m tanker 1) */
  private sizeOf(L: number): number {
    return clamp(Math.log10(Math.max(4, L) / 4) / 2, 0, 1);
  }

  private startScan(pos: Vec3Like, f: number, long: boolean, count: number, now: number): void {
    this.scanOn = true;
    this.scanK = 0;
    this.sx = pos.x;
    this.sy = pos.y;
    this.sz = pos.z;
    this.st0 = now + 0.05; // SH01 starts its horn 50 ms after the event
    this.sf = f;
    this.sdur = long ? 4.5 : 1.1;
    this.scount = clamp(Math.round(count) || 1, 1, 5);
    this.sbig = f < 110;
    this.sfound = 0;
    this.sn = 0;
    this.stats.scans++;
  }

  /** One ring of the echo scan: 8 samples; each new wall sends the blast back along horn → wall → you. */
  private scanStep(now: number): void {
    const E = CINE.ships.echo;
    const r = RINGS[this.scanK];
    const off = this.ctx.origin.offset;
    const L = this.listener.pos;
    const cb = CONFIG.world.cityBounds;
    const c = CONFIG.audio.speedOfSound;
    for (let j = 0; j < DIRS && this.sn < E.max; j++) {
      if (this.sfound & (1 << j)) continue;
      const x = this.sx + DIR_X[j] * r;
      const z = this.sz + DIR_Z[j] * r;
      const ax = x + off.x;
      const az = z + off.z;
      const city = ax > cb.minX && ax < cb.maxX && az > cb.minZ && az < cb.maxZ;
      let h = this.sy;
      if (!city) {
        h = naturalHeightAbs(ax, az);
        if (!(h > this.sy + E.rise)) continue;
      }
      this.sfound |= 1 << j;
      const refl = city ? E.city : clamp((h - this.sy) / 80, 0.3, 0.85);
      const y = city ? this.sy : Math.min(h, this.sy + 20);
      const path = r + len3(x - L.x, y - L.y, z - L.z);
      const start = this.st0 + path / c;
      if (start < now + 0.03) continue;
      const K = this.sbig ? 600 : 150;
      const g = E.level * CINE.ships.level * refl * (K / (K + path));
      if (g < 0.004) continue;
      if (this.sfx.hornEcho(this.p0(x, y, z), this.sf, this.sdur, this.scount, g, farCutoff(path) * E.dull, start)) {
        this.sn++;
        this.stats.echoes++;
      }
    }
    if (++this.scanK >= RINGS.length || this.sn >= E.max) this.scanOn = false;
  }

  /** Still touching: start / steer the one held grind at the newest contact. */
  private grind(pos: Vec3Like, vel: Vec3Like, k: number, sz: number): void {
    const S = CINE.ships.scrape;
    const L = this.listener.pos;
    const d = len3(pos.x - L.x, pos.y - L.y, pos.z - L.z);
    if (d > S.maxDist) return;
    let s = this.scrape;
    if (s && !s.h.dead) {
      // a fresh grind elsewhere only takes the voice over when it is nearer (or the current one went quiet)
      const h = s.h.pos;
      const dc = len3(h.x - L.x, h.y - L.y, h.z - L.z);
      if (d > dc + 150 && this.sfx.now - this.scrapeLast < 0.3) return;
    } else {
      s = this.startScrape(pos, sz);
      if (!s) return;
      this.scrape = s;
      this.stats.grinds++;
    }
    s.h.pos.set(pos.x, pos.y, pos.z);
    this.svx = vel.x;
    this.svy = vel.y;
    this.svz = vel.z;
    this.scrapeLast = this.sfx.now;
    this.scrapeK = Math.max(this.scrapeK * 0.5, k);
  }

  /** The grind voice: shrieking steel (white noise, two resonant bands), a sliding squeal, a low grinding bed. */
  private startScrape(pos: Vec3Like, sz: number): Scrape | null {
    const white = this.bank.white;
    const brown = this.bank.brown;
    if (!white || !brown) return null;
    const S = CINE.ships.scrape;
    const h = this.sfx.holdVoice('sfx', 8, pos, { send: 0.4, ref: S.ref * (1 + 2 * sz), maxDist: S.maxDist });
    if (!h) return null;
    const ac = this.ac;
    const v = h.v;
    const t = ac.currentTime + 0.01;
    const fk = 1.25 - 0.6 * sz;
    const env = v.add(ac.createGain());
    env.gain.value = 0;
    env.connect(v.out);
    const ns = ac.createBufferSource();
    ns.buffer = white;
    ns.loop = true;
    const bp1 = v.add(ac.createBiquadFilter());
    bp1.type = 'bandpass';
    bp1.Q.value = 7;
    bp1.frequency.value = 1800 * fk;
    const bp2 = v.add(ac.createBiquadFilter());
    bp2.type = 'bandpass';
    bp2.Q.value = 11;
    bp2.frequency.value = 3300 * fk;
    const g2 = v.add(ac.createGain());
    g2.gain.value = 0.6;
    ns.connect(bp1);
    ns.connect(bp2);
    bp1.connect(env);
    bp2.connect(g2);
    g2.connect(env);
    v.src(ns, t, t + 3600, Math.random() * Math.max(0, white.duration - 1));
    const sq = ac.createOscillator();
    sq.type = 'sine';
    sq.frequency.value = 900 * fk;
    const vib = ac.createOscillator();
    vib.frequency.value = rnd(7, 11);
    const vibG = v.add(ac.createGain());
    vibG.gain.value = 22 * fk;
    vib.connect(vibG);
    vibG.connect(sq.frequency);
    const sqG = v.add(ac.createGain());
    sqG.gain.value = 0.04;
    sq.connect(sqG);
    sqG.connect(env);
    v.src(sq, t, t + 3600);
    v.src(vib, t, t + 3600);
    const bs = ac.createBufferSource();
    bs.buffer = brown;
    bs.loop = true;
    const lp = v.add(ac.createBiquadFilter());
    lp.type = 'lowpass';
    lp.frequency.value = 260 * fk;
    const gG = v.add(ac.createGain());
    gG.gain.value = 1.4;
    bs.connect(lp);
    lp.connect(gG);
    gG.connect(env);
    v.src(bs, t, t + 3600, Math.random() * Math.max(0, brown.duration - 1));
    return { h, env, bp1, bp2, sq, sqG, fk };
  }

  /** Queue a sound for when its wave reaches the listener. Returns the distance, -1 when out of range / full. */
  private push(kind: number, x: number, y: number, z: number, a: number, b: number, c: number, d: number, maxDist: number): number {
    const L = this.listener.pos;
    const dist = len3(x - L.x, y - L.y, z - L.z);
    if (!(dist <= maxDist)) return -1;
    if (this.n >= CAP) {
      this.stats.dropped++;
      return -1;
    }
    const i = this.n++;
    this.kind[i] = kind;
    this.px[i] = x;
    this.py[i] = y;
    this.pz[i] = z;
    this.pa[i] = a;
    this.pb[i] = b;
    this.pc[i] = c;
    this.pd[i] = d;
    // the test grind (a < 0) staggers its contacts by −a − 1 s
    this.at[i] = this.sfx.now + dist / CONFIG.audio.speedOfSound + (kind === K_HIT && a < 0 ? -a - 1 : 0);
    return dist;
  }

  private fire(i: number): void {
    const S = CINE.ships;
    const p = this.p0(this.px[i], this.py[i], this.pz[i]);
    if (this.kind[i] === K_SUB) {
      const phone = this.ctx.quality.isMobile ? 0.5 : 1;
      this.sfx.subRumble(p, this.pa[i], S.sub.level * S.level * phone, 60, S.impact.maxDist * 1.3);
      return;
    }
    const a = this.pa[i];
    if (a < 0) {
      // `sound ship scrape`: one contact of a hull sliding along at 6 m/s
      this.svx = this.svy = this.svz = 0;
      this.grind(p, this.p0v(), 0.75, this.pb[i]);
      return;
    }
    this.sfx.shipHit(p, a, this.pb[i], this.pc[i], S.impact.level * S.level, S.impact.ref * (1 + 3 * this.pb[i]), S.impact.maxDist, this.pd[i] > 0.5);
  }

  /** a zero velocity for test contacts */
  private p0v(): Vec3Like {
    return ZERO;
  }
}

const ZERO: Vec3Like = { x: 0, y: 0, z: 0 };
