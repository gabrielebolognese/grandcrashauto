import * as THREE from 'three';
import { len2, len3 } from '../../core/math';
import { compileBeforeShow } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { ROOM, RK, type RoomSet } from '../../terrain/gen/roomsets';
import type { DamageHit } from '../damage/types';
import { WonderDust } from '../wonders/Dust';
import { RoomLife } from './ambient';
import { CardHouse } from './cards';
import { TableCollapse } from './collapse';
import { TC } from './config';
import { Dominoes } from './dominoes';
import { Falls } from './falls';
import { Furniture, GS, type SetRec } from './furniture';
import { TABLE_UNIFORMS } from './material';
import { TableSound } from './sound';
import { CupSpill } from './spill';

/**
 * B21 · the Giant's table system (`ctx.features.table`): the furniture (furniture.ts), its destruction (falls.ts,
 * dominoes.ts, cards.ts) and the show around it — dust, booms arriving at the speed of sound, the crush under a
 * kilometre of falling wood, chains into the neighbours (a chair onto a book stack onto the domino line…), slow-mo on
 * the biggest slams, the director riding the falling tip, rams (drive / fly into a domino, the card house, the ball).
 */

const NAME = 'table';

declare module '../../core/events' {
  interface GameEvents {
    /** B21: something giant fell / landed / a chain ran (ABSOLUTE position). */
    'table.fall': { phase: 'start' | 'land'; kind: string; ax: number; az: number; size: number };
    'table.dominoes': { phase: 'start' | 'done'; fallen: number; ax: number; az: number };
    'table.cards': { phase: 'start' | 'done'; ax: number; az: number };
    'table.spill': { phase: 'start' | 'pour'; ax: number; az: number };
    'table.collapse': { phase: 'leg' | 'start' | 'edge' | 'slam'; ax: number; az: number };
  }
}

const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _s = new THREE.Matrix4();

export class TableSystem implements FeatureSystem {
  readonly name = NAME;
  readonly furniture: Furniture;
  readonly sound: TableSound;
  readonly dust: WonderDust;
  readonly falls: Falls;
  readonly dominoes: Dominoes;
  readonly cards: CardHouse;
  readonly spill: CupSpill;
  readonly life: RoomLife;
  readonly collapse: TableCollapse;
  /** B21 within 40 km of the camera (checked every second). */
  near = false;
  private nearT = 0;
  private offs: (() => void)[] = [];
  private clock = 0;
  private compiled = false;
  private shakes: { t: number; a: number; d: number }[] = [];
  private slowUntil = 0;
  /** Director subject: the biggest falling tip (LOCAL). */
  readonly proxy = new THREE.Object3D();
  private lastF = new THREE.Vector3();
  private haveF = false;
  private speed = 0;
  private velX = 0;
  private velZ = 0;
  private velY = 0;
  readonly stats = { hits: 0, rams: 0, crushed: 0, shattered: 0 };
  private presT = 0;
  private presence = 0;
  /** D01 hits / broken legs queued by the callbacks (ABSOLUTE points), handled at the top of update(). */
  private pending: { r: SetRec; gi: number; leg: number; amount: number; x: number; y: number; z: number; dx: number; dz: number; kind: string }[] = [];

  constructor(readonly ctx: GameContext) {
    this.furniture = new Furniture(ctx);
    this.sound = new TableSound(ctx);
    this.dust = new WonderDust(ctx, { cap: 320, color: 0xd8c8b0, name: 'table.dust' });
    this.falls = new Falls(ctx, this.furniture);
    this.dominoes = new Dominoes(ctx, this.furniture);
    this.cards = new CardHouse(ctx, this.furniture);
    this.spill = new CupSpill(ctx, this.furniture, this.dust, this.sound);
    this.life = new RoomLife(ctx, this.furniture, this.dust, this.sound);
    this.collapse = new TableCollapse(ctx, this.furniture);
    this.spill.onToyLanded = (r, gi) => this.crushToy(r, gi);
    this.furniture.onLeg = (r, leg) => {
      this.pending.push({ r, gi: 0, leg, amount: 0, x: 0, y: 0, z: 0, dx: 0, dz: 0, kind: '' });
    };
    this.collapse.show = {
      leg: (r, _leg, at) => {
        this.sound.boom(at, 600);
        this.sound.clack(at, 900);
        this.dust.impact(at.x, at.y, at.z, 120, 0.9, 6);
        try {
          this.ctx.damage?.debris.burst(at.clone(), { count: 18, size: 30, look: 'wood', color: 0x6a3e22, speed: 30 });
        } catch {
          /* D01 off */
        }
        this.ctx.events.emit('table.collapse', { phase: 'leg', ax: at.x + this.ctx.origin.offset.x, az: at.z + this.ctx.origin.offset.z });
        this.ctx.events.emit('toast', { text: '🪵 a table leg snaps' });
      },
      start: (r) => {
        this.spill.clearSet(r);
        this.cupShatter(r);
        const o = this.ctx.origin.offset;
        _v.set(r.set.ax - o.x, r.set.topY, r.set.az - o.z);
        this.sound.clack(_v, 2500);
        this.request(_v, 8, 'table.collapse', 2500);
        this.ctx.events.emit('table.collapse', { phase: 'start', ax: r.set.ax, az: r.set.az });
        this.ctx.events.emit('toast', { text: `🍽️ the ${r.set.name} is coming down: 2,500 m of table top tilting off its legs` });
      },
      edge: (r, pts) => this.slamPts(r, pts, 1600, 'edge'),
      slam: (r, pts) => this.slamPts(r, pts, 2600, 'slam'),
    };
    this.proxy.name = 'table.proxy';
    this.proxy.userData.noOriginShift = true;
    // D01 callbacks only queue (a fall unregisters handles: never inside D01's own loop)
    this.furniture.onHit = (r, gi, hit) => {
      if (this.pending.length >= 64) return;
      const d = hit.input.dir;
      this.pending.push({ r, gi, leg: -1, amount: hit.amount, x: hit.point.x + ctx.origin.offset.x, y: hit.point.y, z: hit.point.z + ctx.origin.offset.z, dx: d ? d.x : 0, dz: d ? d.z : 0, kind: hit.input.kind });
    };
    this.furniture.onInit = (r) => this.dominoes.applyQuality(r);
    this.falls.show = {
      start: (r, gi, ux, uz) => this.fallStart(r, gi, ux, uz),
      land: (r, gi, pts, size, ux, uz) => this.fallLand(r, gi, pts, size, ux, uz),
      boom: (pos, vel) => this.supersonic(pos, vel),
      touch: (r, gj, ux, uz, from) => this.strike(r, gj, ux, uz, from),
    };
    this.dominoes.show = {
      clack: (r, i, at) => this.clack(r, i, at),
      last: (r, at) => this.lastDomino(r, at),
      done: (r, n) => {
        const G = r.set.groups[r.set.dom0];
        ctx.events.emit('table.dominoes', { phase: 'done', fallen: n, ax: G.x, az: G.z });
        ctx.events.emit('toast', { text: `🁫 ${n} dominoes down` });
      },
    };
    this.cards.show = {
      go: (at) => this.sound.whoosh(at),
      landed: (at, first) => {
        this.dust.puff(at.x, at.y + 4, at.z, 0, 3, 0, 40, 6, 5, 0.35, 0.1, 0.3, 0.3);
        if (first) this.sound.clack(at, 300);
        else this.sound.whoosh(at);
      },
      done: (r) => {
        const G = r.set.groups[r.set.cards];
        ctx.events.emit('table.cards', { phase: 'done', ax: G.x, az: G.z });
      },
    };
  }

  init(): void {
    const ctx = this.ctx;
    ctx.engine.scene.add(this.furniture.mesh);
    this.furniture.mesh.visible = false;
    this.dust.init();
    this.spill.init();
    this.life.init();
    this.offs.push(
      ctx.events.on('damage.restored', (e) => {
        if (e.near) return;
        this.restore();
      }),
      ctx.events.on('qualityChanged', () => {
        for (const r of this.furniture.recs.values()) if (r.ok === 1 && r.items.length) this.dominoes.applyQuality(r);
      }),
    );
  }

  update(dt: number): void {
    const ctx = this.ctx;
    const realDt = ctx.engine.realDt ?? dt;
    this.clock += realDt;
    TABLE_UNIFORMS.uTTime.value = this.clock % 1000;
    if ((this.nearT -= realDt) <= 0) {
      this.nearT = 1;
      let w = 0;
      try {
        w = ctx.terrain?.biomeWeightNear?.(NAME, 40000) ?? 0;
      } catch {
        w = 0;
      }
      const suspended = !!(ctx.terrain as unknown as { suspended?: boolean } | undefined)?.suspended;
      this.near = w > 0 && !suspended;
      this.furniture.setActive(this.near || this.falls.list.length > 0 || this.collapse.runs.length > 0);
      if (this.near && !this.compiled) {
        this.compiled = true;
        compileBeforeShow(ctx, [this.furniture.mesh]);
      }
    }
    this.furniture.update(dt, realDt);
    while (this.pending.length) {
      const h = this.pending.shift()!;
      if (h.leg >= 0) this.collapse.breakLeg(h.r, h.leg);
      else this.onHit(h);
    }
    this.falls.update(dt);
    this.dominoes.update(dt);
    this.cards.update(dt);
    this.spill.update(dt, realDt, this.clock);
    this.collapse.update(dt);
    this.life.update(dt, realDt);
    this.dust.update(dt);
    if (this.near) {
      // the table under the focus gets its colliders at once (teleports, landings)
      const f = this.furniture.focusAbs();
      const r = this.furniture.nearest(f.x, f.z, TC.physDist);
      if (r) {
        const g = r.groups[0];
        if (g && g.colsState !== g.state && g.state !== GS.falling) this.furniture.prepare(r);
      }
      this.ram(f, realDt, r);
    }
    this.director();
    // the room's ambience: presence = B21 under the camera (the biome's own weight, smoothed by the sound)
    if ((this.presT -= realDt) <= 0) {
      this.presT = 0.5;
      const cam = ctx.engine.camera.position;
      const o = ctx.origin.offset;
      this.presence = this.near && this.furniture.isTable(cam.x + o.x, cam.z + o.z) ? 1 : 0;
    }

    for (let k = this.shakes.length - 1; k >= 0; k--) {
      const s = this.shakes[k];
      if ((s.t -= realDt) > 0) continue;
      this.shakes.splice(k, 1);
      ctx.cameraRig.shake(s.a, s.d);
    }
    if (this.slowUntil > 0 && this.clock > this.slowUntil) {
      this.slowUntil = 0;
      ctx.game.holdTimeScale(NAME, null);
    }
  }

  /** Every frame in every state: the ambience fades out in pause / garage (update() stops there). */
  uiUpdate(realDt: number): void {
    const st = this.ctx.game.state;
    const live = st === 'driving' || st === 'title' || st === 'menu';
    this.sound.ambience(live ? this.presence : 0, realDt);
  }

  // ─────────────────────────────── hits ───────────────────────────────

  /** Direction a blow pushes group gi (ABSOLUTE frame): the hit's own direction, else away from the hit point. */
  private pushDir(r: SetRec, gi: number, h: { x: number; z: number; dx: number; dz: number }): { ux: number; uz: number } {
    const g = r.groups[gi];
    if (len2(h.dx, h.dz) > 0.2) return { ux: h.dx, uz: h.dz };
    const ux = r.set.ax + g.cx - h.x;
    const uz = r.set.az + g.cz - h.z;
    if (len2(ux, uz) < 1) return { ux: Math.random() - 0.5, uz: Math.random() - 0.5 };
    return { ux, uz };
  }

  private onHit(h: { r: SetRec; gi: number; amount: number; x: number; y: number; z: number; dx: number; dz: number; kind: string }): void {
    const r = h.r;
    const gi = h.gi;
    const s = r.set;
    const G = s.groups[gi];
    const g = r.groups[gi];
    if (!g || g.state !== GS.standing) return;
    this.stats.hits++;
    const { ux, uz } = this.pushDir(r, gi, h);
    const o = this.ctx.origin.offset;
    switch (G.kind) {
      case 'domino':
        this.dominoes.start(r, gi - s.dom0);
        break;
      case 'cards':
        if (g.hp <= 0) this.collapseCards(r, h.x, h.z);
        break;
      case 'ball':
        this.falls.roll(r, gi, ux, uz, Math.min(80, Math.max(10, h.amount / 25)));
        break;
      case 'toy':
        if (g.hp <= 0) {
          if (h.kind === 'crush') this.crushToy(r, gi);
          else this.falls.fell(r, gi, ux, uz, 0.6);
        }
        break;
      case 'teapot':
        if (g.hp <= 0) this.shatterTeapot(r, gi);
        break;
      case 'table':
        if (this.nearCup(r, _v.set(h.x - o.x, h.y, h.z - o.z), 140)) this.spillCup(r, ux, uz);
        break;
      default:
        if (g.hp <= 0) this.falls.fell(r, gi, ux, uz, Math.min(0.3, 0.06 + h.amount / 60000));
        break;
    }
  }

  /** Something giant hit group gj (a landing, the rolling ball): it goes too. `from` = LOCAL point of the blow. */
  strike(r: SetRec, gj: number, ux: number, uz: number, from: THREE.Vector3): void {
    const s = r.set;
    const G = s.groups[gj];
    const g = r.groups[gj];
    if (g.state !== GS.standing) return;
    const o = this.ctx.origin.offset;
    switch (G.kind) {
      case 'domino':
        this.dominoes.start(r, gj - s.dom0);
        break;
      case 'cards':
        this.cards.collapse(r, from.x + o.x, from.z + o.z);
        break;
      case 'ball':
        this.falls.roll(r, gj, ux, uz, 40);
        break;
      case 'toy':
        this.crushToy(r, gj);
        break;
      case 'teapot':
        this.shatterTeapot(r, gj);
        break;
      case 'table':
        break;
      default:
        this.falls.fell(r, gj, ux, uz, 0.16);
        break;
    }
  }

  // ─────────────────────────────── rams ───────────────────────────────

  /** Drive / fly into a domino, the card house, the ball: it goes. */
  private ram(f: { x: number; y: number; z: number }, realDt: number, r: SetRec | null): void {
    if (this.haveF && realDt > 0) {
      const dx = f.x - this.lastF.x;
      const dy = f.y - this.lastF.y;
      const dz = f.z - this.lastF.z;
      const d = len3(dx, dy, dz);
      if (d < 300) {
        const k = Math.min(1, realDt * 8);
        this.velX += (dx / realDt - this.velX) * k;
        this.velY += (dy / realDt - this.velY) * k;
        this.velZ += (dz / realDt - this.velZ) * k;
        this.speed = len3(this.velX, this.velY, this.velZ);
      }
    }
    this.lastF.set(f.x, f.y, f.z);
    this.haveF = true;
    if (!r || this.speed < TC.ramSpeed) return;
    const s = r.set;
    const pad = TC.ramPad;
    const inside = (gi: number) => {
      const g = r.groups[gi];
      const dx = f.x - (s.ax + g.cx);
      const dz = f.z - (s.az + g.cz);
      const c = Math.cos(g.yaw);
      const sn = Math.sin(g.yaw);
      const lx = dx * c - dz * sn;
      const lz = dx * sn + dz * c;
      return Math.abs(lx) < g.hx + pad && Math.abs(lz) < g.hz + pad && Math.abs(f.y - g.cy) < g.hy + pad;
    };
    if (s.dom0 >= 0) {
      for (let d = 0; d < s.domN; d++) {
        const gi = s.dom0 + d;
        if (r.groups[gi].state !== GS.standing || r.items[s.groups[gi].i0].hidden) continue;
        if (inside(gi)) {
          if (this.dominoes.start(r, d)) {
            this.stats.rams++;
            this.ctx.events.emit('table.dominoes', { phase: 'start', fallen: 0, ax: s.groups[gi].x, az: s.groups[gi].z });
          }
          break;
        }
      }
    }
    if (s.cup >= 0 && r.groups[0].state === GS.standing && !this.spill.spilled(r) && !this.spill.isSpilling(r)) {
      const cup = s.items[s.cup];
      const dy = f.y - cup.y;
      if (len2(f.x - cup.x, f.z - cup.z) < ROOM.cupR + pad && dy > -pad && dy < ROOM.cupH + pad) {
        this.stats.rams++;
        this.spillCup(r, this.velX, this.velZ);
      }
    }
    if (s.cards >= 0 && r.groups[s.cards].state === GS.standing && inside(s.cards)) {
      this.stats.rams++;
      this.collapseCards(r, f.x - this.velX, f.z - this.velZ);
    }
    for (let gi = 0; gi < s.groups.length; gi++) {
      const G = s.groups[gi];
      if (G.kind !== 'ball' || r.groups[gi].state === GS.falling || r.groups[gi].state === GS.gone) continue;
      if (inside(gi)) {
        this.stats.rams++;
        this.falls.roll(r, gi, this.velX, this.velZ, this.speed * 1.4);
      }
    }
  }

  collapseCards(r: SetRec, fromAx: number, fromAz: number): boolean {
    const ok = this.cards.collapse(r, fromAx, fromAz);
    if (ok) {
      const G = r.set.groups[r.set.cards];
      this.ctx.events.emit('table.cards', { phase: 'start', ax: G.x, az: G.z });
      this.ctx.events.emit('toast', { text: '🃏 the house of cards is coming down' });
      const o = this.ctx.origin.offset;
      _v.set(G.x - o.x, G.y + G.h * 0.5, G.z - o.z);
      this.request(_v, 6, 'table.cards', 900);
    }
    return ok;
  }

  // ─────────────────────────────── the show ───────────────────────────────

  private fallStart(r: SetRec, gi: number, ux: number, uz: number): void {
    const s = r.set;
    const G = s.groups[gi];
    const g = r.groups[gi];
    const o = this.ctx.origin.offset;
    const H = g.cy + g.hy - G.y;
    // the base gives: dust out of the foot, a deep knock
    _v.set(s.ax + g.cx - o.x, G.y + 6, s.az + g.cz - o.z);
    const R = Math.max(g.hx, g.hz);
    for (let i = 0; i < 6; i++) {
      const a = (i / 6) * Math.PI * 2;
      this.dust.puff(_v.x + Math.cos(a) * R, _v.y, _v.z + Math.sin(a) * R, Math.cos(a) * 10, 2, Math.sin(a) * 10, Math.max(30, R * 0.5), 4, 8, 0.5, 0.1, 0.3, 0.3);
    }
    this.sound.clack(_v, Math.max(200, H));
    this.ctx.events.emit('table.fall', { phase: 'start', kind: G.kind, ax: s.ax + g.cx, az: s.az + g.cz, size: H });
    if (H >= 900) {
      const what = G.kind === 'chair' ? 'chair' : G.kind === 'lamp' ? 'floor lamp' : G.kind === 'clock' ? 'grandfather clock' : G.kind === 'tower' ? 'book tower' : 'stack of books';
      this.ctx.events.emit('toast', { text: `🪑 a ${Math.round(H).toLocaleString('en-US')} m ${what} is going over` });
      this.request(_v.set(s.ax + g.cx - o.x, G.y + H, s.az + g.cz - o.z), 9, 'table.fall', Math.max(900, H));
    }
    void ux;
    void uz;
  }

  private fallLand(r: SetRec, gi: number, pts: THREE.Vector3[], size: number, ux: number, uz: number): void {
    const ctx = this.ctx;
    const s = r.set;
    const G = s.groups[gi];
    const g = r.groups[gi];
    const cam = ctx.engine.camera.position;
    const ps = Math.max(0.35, ctx.quality.current.particleScale ?? 1);
    let dMin = Infinity;
    const crushR = Math.max(40, Math.min(260, Math.min(g.hx, g.hz) * 1.4 + 30));
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      dMin = Math.min(dMin, len3(p.x - cam.x, p.y - cam.y, p.z - cam.z));
      this.dust.impact(p.x, p.y, p.z, Math.max(40, Math.min(240, size * 0.16)), 0.9, Math.round(5 * ps));
      try {
        ctx.damage?.apply({ position: p.clone(), radius: crushR, impulse: Math.min(90, size / 20), kind: 'crush', source: 'table.fall', sourceRef: this.furniture, falloff: 'smooth', legacyEvent: i === Math.floor(pts.length / 2) });
      } catch {
        /* D01 off */
      }
    }
    const mid = pts[Math.floor(pts.length / 2)];
    this.sound.boom(mid, size);
    if (G.kind === 'clock') this.sound.chime(mid, 73, 1.2);
    if (G.kind === 'lamp') {
      this.sound.shatter(pts[pts.length - 1], 400);
      this.lampOut(r, gi);
    }
    if (size >= 800) {
      try {
        ctx.features.shockwave?.spawn({ position: mid.clone(), tier: size >= 1800 ? 'huge' : 'medium', source: 'table.fall' });
      } catch {
        /* F02 off */
      }
      ctx.events.emit('collapse.impact', { position: mid.clone(), energy: size * size, size, kind: 'structure' });
      ctx.events.emit('bigMoment', { position: mid.clone(), score: 1.6 + size / 2000, kind: 'table.fall', radius: size });
    }
    const reach = Math.max(2500, size * 6);
    if (dMin < reach) {
      const f = 1 - dMin / reach;
      this.shakes.push({ t: dMin / 343, a: Math.min(1.3, 0.2 + 1.1 * f * f * Math.min(1, size / 1200)), d: 1.6 + size / 1500 });
      if (dMin < 1500) ctx.events.emit('vibrate', { pattern: [50, 30, 120] });
    }
    if (dMin < 3200 && size >= 900 && this.slowUntil === 0) {
      ctx.game.holdTimeScale(NAME, 0.4);
      this.slowUntil = this.clock + 1.2;
    }
    ctx.events.emit('table.fall', { phase: 'land', kind: G.kind, ax: mid.x + ctx.origin.offset.x, az: mid.z + ctx.origin.offset.z, size });
    // the chain: whatever lies under the fallen thing goes too
    const a = pts[0];
    const b = pts[pts.length - 1];
    const half = Math.min(g.hx, g.hz) + 40;
    const o = ctx.origin.offset;
    if (G.onTable && s.cup >= 0) {
      const cup = s.items[s.cup];
      if (segDist(cup.x - o.x, cup.z - o.z, a.x, a.z, b.x, b.z) < half + ROOM.cupR) this.spillCup(r, ux, uz);
    }
    for (let gj = 0; gj < s.groups.length; gj++) {
      if (gj === gi) continue;
      const H = s.groups[gj];
      if (H.onTable !== G.onTable && H.kind !== 'table') continue;
      if (r.groups[gj].state !== GS.standing) continue;
      const px = H.x - o.x;
      const pz = H.z - o.z;
      const d = segDist(px, pz, a.x, a.z, b.x, b.z);
      const rr = H.kind === 'domino' ? 25 : H.kind === 'table' ? 0 : Math.min(H.r, 260) * 0.6;
      if (d < half + rr) {
        _v2.set(px, a.y, pz);
        if (H.kind === 'table') this.hurtTable(r, _v2, size * 30);
        else this.strike(r, gj, ux, uz, _v2);
      }
    }
  }

  private supersonic(pos: THREE.Vector3, vel: THREE.Vector3): void {
    try {
      this.ctx.events.emit('sonicBoom', { position: pos.clone(), velocity: vel.clone() });
    } catch {
      /* typed event missing */
    }
    this.ctx.events.emit('toast', { text: '💥 the falling tip breaks the sound barrier' });
  }

  private clack(r: SetRec, i: number, at: THREE.Vector3): void {
    this.sound.clack(at, ROOM.domino.h);
    const ps = Math.max(0.35, this.ctx.quality.current.particleScale ?? 1);
    if (Math.random() < ps) this.dust.puff(at.x, at.y, at.z, 0, -2, 0, 22, 4, 3, 0.35, 0.05, 0.3, 0.2);
    // the next tile's foot kicks up dust as it is shoved
    const s = r.set;
    const nx = Math.min(s.domN - 1, i + 1);
    const it = s.items[s.groups[s.dom0 + nx].i0];
    const o = this.ctx.origin.offset;
    this.dust.puff(it.x - o.x, it.y + 3, it.z - o.z, 0, 2, 0, 30, 5, 4, 0.4, 0.1, 0.3, 0.25);
    const cam = this.ctx.engine.camera.position;
    const d = len3(at.x - cam.x, at.y - cam.y, at.z - cam.z);
    if (d < 600) this.ctx.cameraRig.shake(0.12 * (1 - d / 600), 0.4);
  }

  /** The last domino comes down on its toy car. */
  private lastDomino(r: SetRec, at: THREE.Vector3): void {
    const s = r.set;
    if (s.domToy >= 0) this.crushToy(r, s.domToy);
    this.sound.boom(at, 300);
    this.dust.impact(at.x, at.y, at.z, 80, 0.8, 6);
    this.ctx.events.emit('toast', { text: '🚗💥 the last domino crushes the toy car' });
  }

  /** Flatten a toy car (domino, falling furniture). */
  crushToy(r: SetRec, gi: number): void {
    const s = r.set;
    const G = s.groups[gi];
    const g = r.groups[gi];
    if (g.state === GS.gone || G.kind !== 'toy') return;
    const it = r.items[G.i0];
    if (g.state === GS.down && it.cur) return;
    // squash the pose it has now (it may have been swept off the table)
    _m.copy(it.cur ?? it.rest);
    if (!it.cur) it.cur = new THREE.Matrix4();
    it.cur.copy(_m).multiply(_s.makeScale(1.12, 0.36, 1.06));
    this.furniture.writeMatrix(r, it);
    this.furniture.flash(r, gi, 1.2);
    this.furniture.dropCols(g);
    g.state = GS.down;
    g.colsState = -1;
    if (g.handle) {
      try {
        g.handle.unregister();
      } catch {
        /* D01 gone */
      }
      g.handle = null;
    }
    this.furniture.wreckedKeys.add(s.key);
    this.stats.crushed++;
    const o = this.ctx.origin.offset;
    const si = s.items[G.i0];
    _v.set(si.x - o.x, si.y + 30, si.z - o.z);
    this.sound.crunch(_v);
    try {
      this.ctx.damage?.debris.burst(_v.clone(), { count: 10, size: 14, look: 'metal', color: si.v ? 0x3a7ae8 : 0xe83a3a, speed: 22 });
    } catch {
      /* D01 off */
    }
  }

  /** The teapot bursts into porcelain shards and a cloud of steam. */
  shatterTeapot(r: SetRec, gi: number): void {
    const s = r.set;
    const G = s.groups[gi];
    const g = r.groups[gi];
    if (g.state !== GS.standing) return;
    g.state = GS.gone;
    for (let i = G.i0; i < G.i0 + G.n; i++) this.furniture.setHidden(r, i, true);
    this.furniture.dropCols(g);
    g.colsState = -1;
    if (g.handle) {
      try {
        g.handle.unregister();
      } catch {
        /* D01 gone */
      }
      g.handle = null;
    }
    this.furniture.wreckedKeys.add(s.key);
    this.stats.shattered++;
    const o = this.ctx.origin.offset;
    _v.set(G.x - o.x, G.y + ROOM.teapotH * 0.45, G.z - o.z);
    this.sound.shatter(_v, ROOM.teapotH);
    try {
      this.ctx.damage?.debris.burst(_v.clone(), { count: 28, size: 34, look: 'glass', color: 0xf4f2ee, speed: 40 });
    } catch {
      /* D01 off */
    }
    for (let i = 0; i < 14; i++) {
      const a = (i / 14) * Math.PI * 2;
      this.dust.puff(_v.x + Math.cos(a) * 120, _v.y + Math.random() * 120, _v.z + Math.sin(a) * 120, Math.cos(a) * 18, 10 + Math.random() * 8, Math.sin(a) * 18, 90, 10, 9, 0.55, -0.6, 0.15, 1.6);
    }
    this.ctx.events.emit('toast', { text: '🫖 the teapot shatters' });
  }

  /** A fallen lamp: the shade cracks, the bulb goes out. */
  private lampOut(r: SetRec, gi: number): void {
    const G = r.set.groups[gi];
    const it = r.items[G.i0];
    it.tint.set(0, 0, 0, 0); // the glow channel reads the tint's sum (material.ts)
    this.furniture.setTint(r, G.i0);
  }

  /** Something heavy landed on / hit the table near `at` (LOCAL): the nearest leg takes it. */
  hurtTable(r: SetRec, at: THREE.Vector3, amount: number): void {
    const g = r.groups[0];
    if (!g.handle || !this.ctx.damage) return;
    try {
      this.ctx.damage.apply({ position: at.clone(), radius: 400, impulse: 0, kind: 'impact', damage: amount, target: g.handle, source: 'table.chain' });
    } catch {
      /* D01 off */
    }
  }

  // ─────────────────────────────── the cup, the table ───────────────────────────────

  /** Is a LOCAL point within d of the cup (on its table)? */
  private nearCup(r: SetRec, p: THREE.Vector3, d: number): boolean {
    const s = r.set;
    if (s.cup < 0) return false;
    const cup = s.items[s.cup];
    const o = this.ctx.origin.offset;
    return len2(p.x + o.x - cup.x, p.z + o.z - cup.z) < d && p.y > s.topY - 20;
  }

  /** Tip the cup (ABSOLUTE direction; 0, 0 = across the table). */
  spillCup(r: SetRec, ux: number, uz: number): boolean {
    const ok = this.spill.spill(r, ux, uz);
    if (ok) {
      const cup = r.set.items[r.set.cup];
      const o = this.ctx.origin.offset;
      this.ctx.events.emit('table.spill', { phase: 'start', ax: cup.x, az: cup.z });
      _v.set(cup.x - o.x, cup.y + 60, cup.z - o.z);
      this.request(_v, 4, 'table.spill', 900);
    }
    return ok;
  }

  /** The table comes down: the cup bursts in a brown splash (no wave on a tilting table). */
  private cupShatter(r: SetRec): void {
    const s = r.set;
    if (s.cup < 0 || r.items[s.cup].hidden) return;
    const cup = s.items[s.cup];
    for (const i of [s.cup, s.coffee]) if (i >= 0) this.furniture.setHidden(r, i, true);
    const o = this.ctx.origin.offset;
    _v.set(cup.x - o.x, cup.y + 50, cup.z - o.z);
    this.sound.shatter(_v, 200);
    this.sound.slosh(_v, 1.3);
    try {
      this.ctx.damage?.debris.burst(_v.clone(), { count: 16, size: 14, look: 'glass', color: 0xf4f2ee, speed: 30 });
    } catch {
      /* D01 off */
    }
    const ps = Math.max(0.35, this.ctx.quality.current.particleScale ?? 1);
    for (let k = 0; k < Math.round(10 * ps); k++) {
      const a = Math.random() * Math.PI * 2;
      this.dust.puff(_v.x, _v.y, _v.z, Math.cos(a) * 30, 10 + Math.random() * 15, Math.sin(a) * 30, 30, 8, 3, 0.7, 0.9, 0.4, -2);
    }
  }

  /** The table's slams: dust along the points, the crush, the boom, the shake. */
  private slamPts(r: SetRec, pts: THREE.Vector3[], size: number, phase: 'edge' | 'slam'): void {
    const ctx = this.ctx;
    const cam = ctx.engine.camera.position;
    const ps = Math.max(0.35, ctx.quality.current.particleScale ?? 1);
    let dMin = Infinity;
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      dMin = Math.min(dMin, len3(p.x - cam.x, p.y - cam.y, p.z - cam.z));
      this.dust.impact(p.x, p.y, p.z, phase === 'slam' ? 260 : 200, 0.95, Math.round(6 * ps));
      try {
        ctx.damage?.apply({ position: p.clone(), radius: phase === 'slam' ? 420 : 260, impulse: 80, kind: 'crush', source: 'table.collapse', sourceRef: this.furniture, falloff: 'smooth', legacyEvent: i === 0 });
      } catch {
        /* D01 off */
      }
    }
    const mid = pts[Math.floor(pts.length / 2)];
    this.sound.boom(mid, size);
    try {
      ctx.features.shockwave?.spawn({ position: mid.clone(), tier: 'huge', source: 'table.collapse' });
    } catch {
      /* F02 off */
    }
    ctx.events.emit('collapse.impact', { position: mid.clone(), energy: size * size * 2, size, kind: 'structure' });
    ctx.events.emit('bigMoment', { position: mid.clone(), score: phase === 'slam' ? 3 : 2.2, kind: 'table.collapse', radius: 2500 });
    ctx.events.emit('table.collapse', { phase, ax: mid.x + ctx.origin.offset.x, az: mid.z + ctx.origin.offset.z });
    const reach = 15000;
    if (dMin < reach) {
      const f = 1 - dMin / reach;
      this.shakes.push({ t: dMin / 343, a: Math.min(1.5, 0.3 + 1.2 * f * f), d: 2.5 });
      ctx.events.emit('vibrate', { pattern: [80, 40, 160] });
    }
    if (dMin < 5000 && this.slowUntil === 0) {
      ctx.game.holdTimeScale(NAME, 0.35);
      this.slowUntil = this.clock + 1.4;
    }
    // what stood under the table goes too (chairs pushed under, toys, the ball)
    const s = r.set;
    const o = ctx.origin.offset;
    for (let gj = 1; gj < s.groups.length; gj++) {
      const H = s.groups[gj];
      if (H.onTable || r.groups[gj].state !== GS.standing) continue;
      let near = false;
      for (const p of pts) if (len2(H.x - o.x - p.x, H.z - o.z - p.z) < 300 + Math.min(H.r, 300) * 0.5) near = true;
      if (!near) continue;
      _v2.set(H.x - o.x, mid.y, H.z - o.z);
      this.strike(r, gj, H.x - o.x - mid.x, H.z - o.z - mid.z, _v2);
    }
  }

  /** Bring the nearest table down (command): the two legs facing ABSOLUTE (fx, fz). */
  collapseTable(r: SetRec, fx: number, fz: number): boolean {
    return this.collapse.force(r, fx, fz);
  }

  // ─────────────────────────────── director / helpers ───────────────────────────────

  private request(pos: THREE.Vector3, at: number, kind: string, radius: number): void {
    this.proxy.position.copy(pos);
    if (!this.proxy.parent) this.ctx.engine.scene.add(this.proxy);
    try {
      (this.ctx as unknown as { director?: { request?(o: unknown): boolean } }).director?.request?.({ position: pos.clone(), subject: this.proxy, predictedAt: at, kind, radius, score: 2 });
    } catch {
      /* F03 off */
    }
  }

  /** The proxy rides the biggest falling tip. */
  private director(): void {
    let best = null as (typeof this.falls.list)[number] | null;
    for (const f of this.falls.list) if (!best || f.L > best.L) best = f;
    if (best && best.L >= 600) this.falls.tipOf(best, this.proxy.position);
    else if (!this.cards.runs.length && !this.spill.spills.length && !this.collapse.runs.length && this.proxy.parent) this.proxy.removeFromParent();
  }

  focusAbs(): { x: number; y: number; z: number } {
    return this.furniture.focusAbs();
  }

  restore(): void {
    this.falls.clear();
    this.dominoes.clear();
    this.cards.clear();
    this.spill.clear();
    this.collapse.restore();
    this.pending.length = 0;
    this.furniture.restoreAll();
    for (const r of this.furniture.recs.values()) if (r.ok === 1 && r.items.length) this.dominoes.applyQuality(r);
  }

  /** Where to search: the focus when in / near the room, else the nearest B21 site. */
  searchFrom(): { x: number; z: number; far: boolean } | null {
    const p = this.furniture.focusAbs();
    if (this.near || this.furniture.isTable(p.x, p.z)) return { x: p.x, z: p.z, far: false };
    const s = this.ctx.terrain?.findBiome?.(NAME, p.x, p.z);
    return s ? { x: s.ax, z: s.az, far: true } : null;
  }

  /** The nearest accepted room set (optionally one with dominoes / cards / a landmark). */
  findSet(pred?: (s: RoomSet) => boolean): SetRec | null {
    const from = this.searchFrom();
    if (!from) return null;
    return this.furniture.findSync(from.x, from.z, from.far ? 24000 : 30000, pred, 80);
  }

  status(): Record<string, unknown> {
    return {
      near: this.near,
      active: this.furniture.isActive,
      ...this.furniture.stats,
      falling: this.falls.list.length,
      rolling: this.falls.rolls.length,
      falls: { ...this.falls.stats },
      dominoes: { ...this.dominoes.stats, running: this.dominoes.lines.length },
      cards: { ...this.cards.stats, running: this.cards.runs.length },
      spill: { ...this.spill.stats, running: this.spill.spills.length },
      collapse: { ...this.collapse.stats, running: this.collapse.runs.length },
      show: { ...this.stats },
    };
  }

  dispose(): void {
    for (const f of this.offs) f();
    this.offs.length = 0;
    if (this.slowUntil > 0) this.ctx.game.holdTimeScale(NAME, null);
    this.falls.dispose();
    this.spill.dispose();
    this.life.dispose();
    this.collapse.dispose();
    this.furniture.dispose();
    this.dust.dispose();
    this.sound.dispose();
    this.proxy.removeFromParent();
  }
}

/** Distance from (px, pz) to the segment a–b (x / z). */
function segDist(px: number, pz: number, ax: number, az: number, bx: number, bz: number): number {
  const dx = bx - ax;
  const dz = bz - az;
  const l2 = dx * dx + dz * dz;
  const t = l2 > 0 ? Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / l2)) : 0;
  return len2(px - (ax + dx * t), pz - (az + dz * t));
}

void RK;
void _m;
