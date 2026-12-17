import * as THREE from 'three';
import { TacticalRig } from '../../camera/TacticalRig';
import { camGround } from '../../camera/camMath';
import { reportError } from '../../core/debugOverlay';
import { G, groups } from '../../core/Physics';
import { isMobileDevice } from '../../core/Quality';
import type { GameContext, MapStrokeOverlay } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { Handoff } from '../../game/registry';
import { PhotoGrade } from '../photomode/Grade';
import { firstPad } from '../slowmo/pad';
import { WT } from './config';
import { Orders, ORDER_ICON, ORDER_KINDS, ORDER_LABEL, type Order, type OrderKind } from './Orders';
import { Overlay } from './Overlay';
import { TableSound } from './Sound';
import { Units, type Unit, type UnitCls } from './Units';
import { View } from './View';

export interface UnitInfo {
  id: number;
  kind: UnitCls;
  src: string;
  name: string;
  ax: number;
  az: number;
  selected: boolean;
  ordered: boolean;
}

export interface WarTableApi {
  readonly active: boolean;
  enter(ax?: number, az?: number): string;
  leave(): string;
  toggle(): string;
  /** all | cars | trucks | buses | tanks | planes | ships | none | near <ax> <az> [r R] | near ahead [r R] | <place words>. */
  select(words: string[]): string;
  /** Order the selection: target words (place phrase · at <ax> <az> · ahead N · me · cursor). */
  order(kind: OrderKind, words: string[]): string;
  sync: boolean;
  units(): UnitInfo[];
  become(words: string[]): Promise<string>;
  cam(words: string[]): string;
  /** Every running order back to its owners now. */
  release(): string;
  json(): Record<string, unknown>;
}

const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _dir = new THREE.Vector3();
const _sel: Unit[] = [];
const DBL = { key: -1, t: 0 };
const PAD_DZ = 0.18;
const PC_HINT = 'drag = select (Shift add · Ctrl remove) · right-click = order · 1–6 orders · Y sync · Space go cam · wheel zoom · Q/E rotate · dbl-click = become · End = leave';
const TOUCH_HINT = 'drag pan · pinch zoom · twist rotate · long-press-drag select · tap a unit · tap ground = order sheet';

type Drag = 'none' | 'box' | 'rotate' | 'pan';

/**
 * T2-N18 · War table (system): enter / leave, the tactical rig, raw input on the table (mouse / keys / pad / touch,
 * the table blocks the game's input with `game.blockInput('wartable')`), picking (screen → units / ground), selection
 * and groups, orders through Orders, the Sync countdown + ground anticipation shot + first-contact slow-mo, streaming
 * focus on the look point (leashed to the player), the toy-town tilt-shift grade.
 */
export class Table implements FeatureSystem, WarTableApi {
  readonly name = 'wartable';
  active = false;
  sync = false;
  readonly rig: TacticalRig;
  pool!: Units;
  orders!: Orders;
  private overlay: Overlay | null = null;
  private view: View | null = null;
  private sound: TableSound;
  private grade: PhotoGrade | null = null;
  private offs: (() => void)[] = [];
  private readonly ho: Handoff = { position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true };
  /** U02 map "live" layer: order lines unit → target + selected units (ABSOLUTE pairs, NaN lifts the pen). */
  private readonly mapPts = new Float64Array(2 * 3 * 260);
  private readonly mapLines: MapStrokeOverlay = { kind: 'stroke', points: this.mapPts, count: 0, color: '#ff8a3d', width: 2, glow: '#ffb38a', alpha: 0.9, layer: 'chaos', version: 0 };
  private mapOff: (() => void) | null = null;
  private mapT = 0;
  private readonly focus = new THREE.Vector3();
  private readonly extra = [{ x: 0, z: 0 }];
  private extraT = 0;
  private hudHidden = false;
  // ── input state ──
  private keys = new Set<string>();
  private mx = -1;
  private my = -1;
  private mouseIn = false;
  private drag: Drag = 'none';
  private dx0 = 0;
  private dy0 = 0;
  private dMoved = false;
  private dMods = 0; // 1 shift, 2 ctrl
  private touches = new Map<number, { x: number; y: number; x0: number; y0: number; t0: number }>();
  private touchMode: 'none' | 'tap' | 'pan' | 'box' | 'pinch' = 'none';
  private pinchD = 0;
  private pinchA = 0;
  private pinchMx = 0;
  private pinchMy = 0;
  private longT = 0;
  private padPrev: boolean[] = [];
  private padUsed = false;
  private padA = -1;
  private padX = -1;
  private padXChose = false;
  private readonly padAnchor = new THREE.Vector3();
  private padBox = false;
  private lastTouchT = 0;
  // ── orders / camera moments ──
  private groupsSaved: number[][] = [[], [], []];
  private groupI = -1;
  private goOrder: Order | null = null;
  private goUntil = 0;
  private impactHoldT = 0;
  private cdShown = -1;
  private slowSheet = false;
  private readonly bound: { key: (e: KeyboardEvent) => void; keyUp: (e: KeyboardEvent) => void; wheel: (e: WheelEvent) => void; down: (e: PointerEvent) => void; move: (e: PointerEvent) => void; up: (e: PointerEvent) => void; ctxMenu: (e: Event) => void; leaveDoc: () => void };

  constructor(private readonly ctx: GameContext) {
    this.rig = new TacticalRig(ctx, () => WT);
    this.rig.onEnd = (reason) => {
      if (reason !== 'done' && this.active) this.leave();
    };
    this.sound = new TableSound(ctx);
    ctx.input.registerAction('wartable.toggle', { label: 'War table', keys: ['End'], pad: ['WARTABLE'], modes: 'all', ui: true, touch: 'god' });
    this.bound = {
      key: (e) => this.onKey(e),
      keyUp: (e) => this.keys.delete(e.code),
      wheel: (e) => this.onWheel(e),
      down: (e) => this.onDown(e),
      move: (e) => this.onMove(e),
      up: (e) => this.onUp(e),
      ctxMenu: (e) => {
        if (this.active && !this.view?.owns(e.target)) e.preventDefault();
      },
      leaveDoc: () => (this.mouseIn = false),
    };
  }

  init(): void {
    const ctx = this.ctx;
    this.pool = new Units(ctx);
    this.orders = new Orders(ctx, this.pool);
    this.orders.onContact = (o) => this.onContact(o);
    this.overlay = new Overlay(ctx);
    this.view = new View({
      order: (k) => this.orderAtPending(k),
      sync: () => this.toggleSync(),
      leave: () => this.leave(),
      deselect: () => this.deselect(),
    });
    window.addEventListener('keydown', this.bound.key, true);
    window.addEventListener('keyup', this.bound.keyUp, true);
    window.addEventListener('wheel', this.bound.wheel, { capture: true, passive: false });
    window.addEventListener('pointerdown', this.bound.down, true);
    window.addEventListener('pointermove', this.bound.move, true);
    window.addEventListener('pointerup', this.bound.up, true);
    window.addEventListener('pointercancel', this.bound.up, true);
    window.addEventListener('contextmenu', this.bound.ctxMenu, true);
    document.addEventListener('mouseleave', this.bound.leaveDoc);
    try {
      this.mapOff = ctx.nav.addOverlay?.('wartable', this.mapLines) ?? null;
    } catch {
      /* no map */
    }
    const ev = ctx.events;
    this.offs.push(
      ev.on('carReset', () => {
        if (this.active) this.leave();
      }),
      ev.on('stateChanged', (e) => {
        if (this.active && (e as { to?: string }).to !== 'driving') this.leave();
      }),
      ev.on('physicsBudget.cleanup', () => this.orders.releaseAll(false)),
    );
  }

  // ─────────────────────────────── enter / leave ───────────────────────────────
  enter(ax?: number, az?: number): string {
    const ctx = this.ctx;
    if (this.active) return 'war table already up';
    if (ctx.game.state !== 'driving') return 'error: the war table opens while playing';
    const h = ctx.control.handoff(this.ho);
    const o = ctx.origin.offset;
    const lx = ax !== undefined && Number.isFinite(ax) ? ax - o.x : h.position.x;
    const lz = az !== undefined && Number.isFinite(az) ? az - o.z : h.position.z;
    const g = camGround(ctx, lx, lz);
    this.rig.look.set(lx, Number.isFinite(g) ? g : h.position.y, lz);
    this.rig.yaw = h.yaw;
    this.rig.height = WT.hStart;
    this.rig.tilt = 0;
    this.rig.idle = 0;
    this.rig.live = true;
    this.rig.impact = false;
    this.rig.snap();
    try {
      if (!ctx.cameraRig.setOverride) return 'error: no camera overrides here';
      ctx.cameraRig.setOverride(this.rig);
    } catch (err) {
      reportError('[wartable] camera override failed', err);
      return 'error: the camera would not lift';
    }
    this.active = true;
    ctx.game.blockInput('wartable', true);
    ctx.game.setFocusOverride?.(this.focus);
    this.updateFocus(1);
    ctx.colliders.setFocusExtra(this.extra);
    this.pool.update(0, this.rig.look, this.viewR(), true);
    const touch = isMobileDevice() || this.lastTouchT > 0;
    this.view?.show(true, touch ? TOUCH_HINT : PC_HINT);
    this.sound.setDrone(true);
    this.gradeOn(true);
    ctx.events.emit('wartable.changed', { active: true });
    return `⚔ war table up over ${Math.round(lx + o.x)} ${Math.round(lz + o.z)}: ${this.pool.list.length} units in view`;
  }

  leave(): string {
    const ctx = this.ctx;
    if (!this.active) return 'war table is not up';
    this.active = false;
    this.rig.live = false; // the rig blends home (1.2 s dive back to the chase cam)
    this.rig.impact = false;
    ctx.game.blockInput('wartable', false);
    ctx.game.setFocusOverride?.(null);
    ctx.colliders.setFocusExtra(null);
    ctx.game.holdTimeScale('wartable', null);
    this.slowSheet = false;
    this.view?.show(false, '');
    this.view?.setCountdown('', false);
    this.view?.setTip('', 0, 0);
    this.sound.setDrone(false);
    this.gradeOn(false);
    this.drag = 'none';
    this.touchMode = 'none';
    this.touches.clear();
    this.keys.clear();
    this.goOrder = null;
    if (this.overlay) {
      this.overlay.hover = null;
      this.overlay.pendX = NaN;
    }
    // what is not under orders goes; the ordered keep going (they release themselves when done)
    const list = this.pool.list;
    for (let i = list.length - 1; i >= 0; i--) {
      const u = list[i];
      u.selected = false;
      if (!u.mover) this.pool.drop(u);
    }
    ctx.events.emit('wartable.changed', { active: false });
    const n = this.orders.movers.length;
    return n ? `war table down: ${n} unit${n === 1 ? '' : 's'} still on their orders` : 'war table down';
  }

  toggle(): string {
    return this.active ? this.leave() : this.enter();
  }

  private gradeOn(on: boolean): void {
    const ctx = this.ctx;
    const want = on && WT.tiltShift && !isMobileDevice() && ctx.quality.level !== 'low';
    if (want && !this.grade) {
      try {
        const g = new PhotoGrade(ctx);
        g.params.filter = 'toytown';
        g.params.tilt = true;
        g.params.vignette = 0.3;
        g.params.grain = 0;
        g.install();
        g.warm();
        this.grade = g;
      } catch (err) {
        reportError('[wartable] tilt-shift grade failed', err);
        return;
      }
    }
    if (this.grade) this.grade.enabled = want;
  }

  // ─────────────────────────────── frame ───────────────────────────────
  fixedUpdate(dt: number): void {
    this.orders?.fixedUpdate(dt);
  }

  update(dt: number): void {
    if (!this.pool) return;
    if (!this.active && !this.orders.movers.length && !this.pool.list.length) return;
    this.pool.update(dt, this.rig.look, this.viewR(), this.active);
    this.orders.update();
    this.moments(dt);
  }

  private viewR(): number {
    return Math.max(WT.viewMin, this.rig.shownHeight * WT.viewK);
  }

  uiUpdate(realDt: number): void {
    const ctx = this.ctx;
    if (ctx.input.pressed('wartable.toggle')) {
      const r = this.toggle();
      if (r.startsWith('error')) ctx.events.emit('toast', { text: r.replace(/^error: /, '⚔ ') });
    }
    if (!this.pool) return;
    // the HUD folds away while the table is up (menus on top keep theirs)
    const hide = this.active && ctx.game.state === 'driving' && !ctx.features.god?.isOpen && !ctx.nav.mapOpen;
    if (hide !== this.hudHidden) {
      this.hudHidden = hide;
      document.getElementById('ui-root')?.classList.toggle('wt-on', hide);
    }
    if (this.impactHoldT > 0) {
      this.impactHoldT -= realDt;
      if (this.impactHoldT <= 0) ctx.game.holdTimeScale('wartable.impact', null);
    }
    const cam = ctx.engine.camera;
    if (this.active) {
      this.inputFrame(realDt);
      this.updateFocus(realDt);
      this.project(cam as THREE.PerspectiveCamera);
      this.hoverFrame();
      const sel = this.pool.selected(_sel);
      let ord = 0;
      for (const u of sel) if (u.orderable || u.src === 'traffic') ord++;
      this.view?.setCount(sel.length, ord);
      this.view?.setSync(this.sync);
      _sel.length = 0;
      const sheet = this.touchMode === 'none' && Number.isFinite(this.overlay?.pendX ?? NaN) && this.countSel() > 0;
      // planning slow-down while the order sheet / the pad radial is open
      const planning = sheet || this.padX > 0.3;
      if (planning !== this.slowSheet) {
        this.slowSheet = planning;
        ctx.game.holdTimeScale('wartable', planning ? 0.6 : null);
      }
      this.view?.setSheet(sheet ? '⚔ choose an order for the marked point' : this.padX >= 0 && this.padXChose ? '' : this.padX >= 0 ? 'X held: D← 🎯 converge · D→ 🔀 scatter · D↑ 💥 kamikaze · D↓ ✋ halt · RB ▦ formation · release = ⚔ attack' : '');
      this.view?.setCross(this.padUsed);
    }
    this.overlay?.update(realDt, this.pool, this.orders, this.active, cam.position);
    this.mapT -= realDt;
    if (this.mapT <= 0) {
      this.mapT = 0.5;
      this.mapFrame();
    }
  }

  /** The map's live layer (2 Hz): one segment per moving unit to its target, a tick per selected unit. */
  private mapFrame(): void {
    const P = this.mapPts;
    const o = this.ctx.origin.offset;
    const max = P.length / 2 - 3;
    let n = 0;
    const seg = (x0: number, z0: number, x1: number, z1: number) => {
      if (n >= max) return;
      P[n * 2] = x0;
      P[n * 2 + 1] = z0;
      P[n * 2 + 2] = x1;
      P[n * 2 + 3] = z1;
      P[n * 2 + 4] = NaN;
      P[n * 2 + 5] = NaN;
      n += 3;
    };
    for (const m of this.orders.movers) {
      if (m.dead || m.done) continue;
      seg(m.unit.pos.x + o.x, m.unit.pos.z + o.z, m.order.ax + m.ox, m.order.az + m.oz);
    }
    for (const u of this.pool.list) if (u.selected && !u.mover) seg(u.pos.x + o.x - 6, u.pos.z + o.z, u.pos.x + o.x + 6, u.pos.z + o.z);
    if (n === 0 && this.mapLines.count === 0) return;
    this.mapLines.count = n;
    this.mapLines.version = (this.mapLines.version ?? 0) + 1;
  }

  /** Streaming focus = the look point, leashed to the player; colliders kept alive under the look point. */
  private updateFocus(realDt: number): void {
    const ctx = this.ctx;
    const h = ctx.control.handoff(this.ho);
    const lk = this.rig.look;
    let dx = lk.x - h.position.x, dz = lk.z - h.position.z;
    const d = Math.sqrt(dx * dx + dz * dz);
    const L = Math.max(0, WT.focusLeash);
    if (d > L) {
      dx *= L / d;
      dz *= L / d;
    }
    this.focus.set(h.position.x + dx, h.position.y, h.position.z + dz);
    const o = ctx.origin.offset;
    this.extra[0].x = lk.x + o.x;
    this.extra[0].z = lk.z + o.z;
    this.extraT -= realDt;
    if (this.extraT <= 0) {
      this.extraT = 1;
      ctx.colliders.setFocusExtra(this.extra); // rescan around the moved look point
    }
  }

  /** Screen positions of the listed units (px; NaN behind the camera). */
  private project(cam: THREE.PerspectiveCamera): void {
    const W = window.innerWidth, H = window.innerHeight;
    for (const u of this.pool.list) {
      _v.copy(u.pos).project(cam);
      if (_v.z > 1 || _v.z < -1) {
        u.sx = u.sy = NaN;
        continue;
      }
      u.sx = (_v.x + 1) * 0.5 * W;
      u.sy = (1 - _v.y) * 0.5 * H;
    }
  }

  /** Unit nearest a screen point within r px (null = none). */
  private unitAt(x: number, y: number, r = 22): Unit | null {
    let best: Unit | null = null;
    let bd = r * r;
    for (const u of this.pool.list) {
      const dx = u.sx - x, dy = u.sy - y;
      const d = dx * dx + dy * dy;
      if (d < bd) {
        bd = d;
        best = u;
      }
    }
    return best;
  }

  private hoverFrame(): void {
    const ov = this.overlay;
    const view = this.view;
    if (!ov || !view) return;
    const px = this.padUsed ? window.innerWidth / 2 : this.mx;
    const py = this.padUsed ? window.innerHeight / 2 : this.my;
    const u = (this.mouseIn || this.padUsed) && this.drag === 'none' ? this.unitAt(px, py) : null;
    ov.hover = u;
    view.setTip(u ? `${u.icon} ${u.name}${u.orderable ? '' : ' · no controller'}${u.mover ? ` · ${ORDER_LABEL[u.mover.order.kind]}` : ''}` : '', px, py);
  }

  // ─────────────────────────────── picking ───────────────────────────────
  /** Ground / building point under a screen point (LOCAL into out). Returns the hit kind ('' = none). */
  private pick(sx: number, sy: number, out: THREE.Vector3): '' | 'ground' | 'building' {
    const ctx = this.ctx;
    const cam = ctx.engine.camera as THREE.PerspectiveCamera;
    _v.set((sx / window.innerWidth) * 2 - 1, -(sy / window.innerHeight) * 2 + 1, 0.5).unproject(cam);
    _dir.copy(_v).sub(cam.position).normalize();
    const far = this.rig.shownHeight * 6 + 4000;
    try {
      const hit = ctx.physics.raycast(cam.position, _dir, far, groups(G.ALL, G.WORLD));
      if (hit) {
        out.copy(cam.position).addScaledVector(_dir, hit.toi);
        const k = hit.tag?.kind;
        return k === 'building' || k === 'staticProp' || k === 'misc' ? 'building' : 'ground';
      }
    } catch {
      /* physics busy */
    }
    // march against the ground (colliders are streamed: far terrain has none)
    const step = Math.max(10, this.rig.shownHeight / 30);
    let prev = 0;
    for (let t = step; t < far; t += step) {
      _w.copy(cam.position).addScaledVector(_dir, t);
      const g = camGround(ctx, _w.x, _w.z);
      if (Number.isFinite(g) && _w.y <= g) {
        let a = prev, b = t;
        for (let i = 0; i < 8; i++) {
          const m = (a + b) * 0.5;
          _w.copy(cam.position).addScaledVector(_dir, m);
          const gm = camGround(ctx, _w.x, _w.z);
          if (Number.isFinite(gm) && _w.y <= gm) b = m;
          else a = m;
        }
        out.copy(cam.position).addScaledVector(_dir, b);
        return 'ground';
      }
      prev = t;
    }
    return '';
  }

  // ─────────────────────────────── selection ───────────────────────────────
  private deselect(): void {
    for (const u of this.pool.list) u.selected = false;
    if (this.overlay) this.overlay.pendX = NaN;
  }

  private selCap(): number {
    return Math.max(1, (isMobileDevice() ? WT.selCapPhone : WT.selCap) | 0);
  }

  /** Box select in screen space. mods: 1 add (shift), 2 remove (ctrl). */
  private boxSelect(x0: number, y0: number, x1: number, y1: number, mods: number): number {
    const ax = Math.min(x0, x1), bx = Math.max(x0, x1), ay = Math.min(y0, y1), by = Math.max(y0, y1);
    if (!(mods & 3)) this.deselect();
    let n = this.countSel();
    const cap = this.selCap();
    let hit = 0;
    for (const u of this.pool.list) {
      if (!(u.sx >= ax && u.sx <= bx && u.sy >= ay && u.sy <= by)) continue;
      if (mods & 2) {
        if (u.selected) (u.selected = false), n--;
      } else if (!u.selected && n < cap) {
        u.selected = true;
        n++;
      }
      hit++;
    }
    if (hit) this.sound.tick(2);
    return hit;
  }

  private countSel(): number {
    let n = 0;
    for (const u of this.pool.list) if (u.selected) n++;
    return n;
  }

  private clickUnit(u: Unit | null, mods: number): void {
    if (!u) {
      if (!(mods & 3)) this.deselect();
      return;
    }
    if (mods & 2) u.selected = false;
    else if (mods & 1) u.selected = !u.selected;
    else {
      this.deselect();
      u.selected = true;
    }
    this.sound.tick();
    // double click / tap = Become
    const now = performance.now();
    if (DBL.key === u.key && now - DBL.t < WT.dblMs) {
      DBL.key = -1;
      void this.becomeUnit(u).then((r) => this.ctx.events.emit('toast', { text: r.replace(/^error: /, '⚔ '), ms: 2200 }));
      return;
    }
    DBL.key = u.key;
    DBL.t = now;
  }

  // ─────────────────────────────── orders ───────────────────────────────
  private toggleSync(): void {
    this.sync = !this.sync;
    this.ctx.events.emit('toast', { text: this.sync ? '⏱ Sync ON: every unit arrives at the same second' : '⏱ Sync off', ms: 1600 });
    this.sound.tick();
  }

  /** Order the selection at a screen point: a unit = attack it, a building = attack, the ground = `kind` (move = formation). */
  private orderAtScreen(sx: number, sy: number, kind: OrderKind | null): string {
    const ov = this.overlay;
    const tu = this.unitAt(sx, sy);
    const o = this.ctx.origin.offset;
    if (tu && !tu.selected) {
      return this.give(kind ?? 'attack', tu.pos.x + o.x, tu.pos.z + o.z, tu.pos.y, `${tu.icon} ${tu.name}`, tu);
    }
    const hit = this.pick(sx, sy, _w);
    if (!hit) return 'error: no ground there';
    if (ov) {
      ov.pendX = _w.x + o.x;
      ov.pendZ = _w.z + o.z;
      ov.pendY = _w.y;
    }
    const k: OrderKind = kind ?? (hit === 'building' ? 'attack' : 'formation');
    return this.give(k, _w.x + o.x, _w.z + o.z, _w.y, this.describe(_w.x + o.x, _w.z + o.z, hit === 'building'), null);
  }

  /** The order bar / sheet: at the marked point, else the look point. */
  private orderAtPending(kind: OrderKind): void {
    const ov = this.overlay;
    const o = this.ctx.origin.offset;
    let r: string;
    if (ov && Number.isFinite(ov.pendX)) r = this.give(kind, ov.pendX, ov.pendZ, ov.pendY, this.describe(ov.pendX, ov.pendZ, false), null);
    else if (this.padUsed || !this.mouseIn) r = this.orderAtScreen(window.innerWidth / 2, window.innerHeight / 2, kind);
    else r = this.give(kind, this.rig.look.x + o.x, this.rig.look.z + o.z, this.rig.look.y, 'the table centre', null);
    this.toast(r);
    if (ov && !r.startsWith('error')) ov.pendX = NaN;
  }

  private describe(ax: number, az: number, building: boolean): string {
    try {
      const d = (this.ctx.nav as unknown as { describePoint?(x: number, z: number): { name: string } }).describePoint?.(ax, az);
      if (d?.name) return building ? `the building at ${d.name}` : d.name;
    } catch {
      /* nav */
    }
    return `${Math.round(ax)} ${Math.round(az)}`;
  }

  /** Give an order to the selection. */
  private give(kind: OrderKind, ax: number, az: number, ay: number, name: string, target: Unit | null): string {
    const sel = this.pool.selected(_sel);
    // aim height: the towers / aim providers know the tops of things (planes dive at it)
    if (!target) {
      try {
        const top = this.ctx.commands.aimAt(ax, az);
        if (top !== null && Number.isFinite(top) && top > ay) ay = Math.min(top, ay + 120) * 0.5 + ay * 0.5;
      } catch {
        /* none */
      }
    }
    const r = this.orders.issue(kind, ax, az, ay, name, target, sel, this.sync && kind !== 'halt' && kind !== 'scatter');
    _sel.length = 0;
    if (r.order) {
      let planes = false, heavy = false, cars = false;
      for (const m of this.orders.movers) {
        if (m.order !== r.order) continue;
        const c = m.unit.cls;
        if (c === 'plane') planes = true;
        else if (c === 'car') cars = true;
        else heavy = true;
      }
      this.sound.ack(planes, heavy, cars, kind === 'kamikaze');
      this.ctx.events.emit('wartable.order', { kind, ax, az, units: r.order.units, sync: r.order.sync });
    } else if (kind === 'halt') this.sound.ack(false, true, true, false);
    return r.text;
  }

  private toast(r: string): void {
    this.ctx.events.emit('toast', { text: r.replace(/^error: /, '⚔ '), ms: 2200 });
  }

  // ─────────────────────────────── moments: countdown, go cam, first contact ───────────────────────────────
  /** The newest synchronised order still on its way (or the go-cam order). */
  private focusOrder(): Order | null {
    const os = this.orders.orders;
    for (let i = os.length - 1; i >= 0; i--) if (os[i].sync && !os[i].contact && os[i].alive > 0) return os[i];
    return null;
  }

  private moments(_dt: number): void {
    const view = this.view;
    const ord = this.focusOrder();
    const clock = this.orders.clock;
    if (ord && this.active) {
      const tl = Math.max(0, this.orders.timeLeft(ord));
      const s = Math.ceil(tl);
      if (s !== this.cdShown) {
        if (this.cdShown > 0 && s <= 5) this.sound.pip(s === 0);
        this.cdShown = s;
        view?.setCountdown(`IMPACT IN ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`, s <= 5);
      }
      if (WT.goCamAt > 0 && tl <= WT.goCamAt && ord.alive >= Math.min(WT.bigOrder, ord.units) && this.goOrder !== ord) this.goCam(ord);
    } else if (this.cdShown !== -1) {
      this.cdShown = -1;
      view?.setCountdown('', false);
    }
    // table down: the director takes the big synchronised arrival (anticipation lens at the target)
    if (!this.active && this.ctx.director) {
      const os = this.orders.orders;
      for (let i = os.length - 1; i >= 0; i--) {
        const o2 = os[i];
        if (o2.asked || o2.contact || !o2.sync || o2.alive < Math.min(WT.bigOrder, o2.units)) continue;
        const tl = this.orders.timeLeft(o2);
        if (tl > 4.5 || tl < 1.5) continue;
        o2.asked = true;
        const off = this.ctx.origin.offset;
        try {
          this.ctx.director.request({ position: new THREE.Vector3(o2.ax - off.x, o2.ay + 2, o2.az - off.z), kind: 'wartable', prefer: 'side', duration: Math.min(6, tl + 3), predictedAt: tl, radius: 60, score: 3 });
        } catch {
          /* director busy */
        }
        break;
      }
    }
    // the anticipation shot holds until 3 s after first contact (or 6 s past the planned impact)
    const g = this.goOrder;
    if (g) {
      this.aimImpact(g);
      const end = g.contact ? g.contactT + 3 : Math.max(this.goUntil, g.t0 + g.eta + 6);
      if (clock > end || !this.active) {
        this.goOrder = null;
        this.rig.impact = false;
      }
    }
  }

  /** Cut to the ground anticipation shot for this order. */
  private goCam(o: Order | null): string {
    const ord = o ?? this.focusOrder() ?? this.orders.orders[this.orders.orders.length - 1] ?? null;
    if (!ord) return 'error: no order on its way';
    this.goOrder = ord;
    this.goUntil = this.orders.clock + 10;
    this.aimImpact(ord);
    this.rig.impact = true;
    return `🎥 ground shot on ${ord.name}`;
  }

  /** The lens BEYOND the target (from the attackers' side, 3/4), low, looking back at what is coming. */
  private aimImpact(ord: Order): void {
    const o = this.ctx.origin.offset;
    const tx = ord.ax - o.x, tz = ord.az - o.z;
    let dx = ord.ax - ord.cx, dz = ord.az - ord.cz;
    const l = Math.sqrt(dx * dx + dz * dz) || 1;
    dx /= l;
    dz /= l;
    const D = 55;
    const ex = tx + dx * D - dz * D * 0.45, ez = tz + dz * D + dx * D * 0.45;
    const g = camGround(this.ctx, ex, ez);
    const gy = Number.isFinite(g) ? g : ord.ay;
    this.rig.impactEye.set(ex, gy + 5, ez);
    this.rig.impactAt.set(tx - dx * 30, ord.ay + 6, tz - dz * 30);
  }

  private onContact(o: Order): void {
    this.sound.contact();
    if (!this.active && this.goOrder !== o) return;
    if (o.alive >= Math.min(WT.bigOrder, o.units) || this.goOrder === o) {
      this.ctx.game.holdTimeScale('wartable.impact', WT.impactSlow);
      this.impactHoldT = WT.impactSlowS;
    }
  }

  // ─────────────────────────────── raw input ───────────────────────────────
  private menuUp(): boolean {
    return !!this.ctx.features.god?.isOpen || this.ctx.nav.mapOpen;
  }

  private onKey(e: KeyboardEvent): void {
    if (!this.active || e.code === 'End' || /^F\d+$/.test(e.code) || this.menuUp()) return;
    const t = e.target as HTMLElement | null;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
    const code = e.code;
    this.padUsed = false;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (e.repeat) {
      this.keys.add(code);
      return;
    }
    this.keys.add(code);
    const digit = /^(Digit|Numpad)([1-9])$/.exec(code);
    if (digit) {
      const n = Number(digit[2]);
      if (n <= 6) {
        const kind = ORDER_KINDS[n - 1];
        const sx = this.mouseIn ? this.mx : window.innerWidth / 2, sy = this.mouseIn ? this.my : window.innerHeight / 2;
        this.toast(kind === 'halt' ? this.give('halt', 0, 0, 0, '', null) : this.orderAtScreen(sx, sy, kind));
      } else this.group(n - 7, e.ctrlKey || e.metaKey);
      return;
    }
    switch (code) {
      case 'Escape':
        this.leave();
        break;
      case 'KeyY':
        this.toggleSync();
        break;
      case 'Space':
        if (this.goOrder) {
          this.goOrder = null;
          this.rig.impact = false;
          this.toast('🎥 back to the table');
        } else this.toast(this.goCam(null));
        break;
      case 'Tab':
        this.cycleGroup(e.shiftKey ? -1 : 1);
        break;
      case 'Delete':
      case 'Backspace':
        this.deselect();
        break;
      case 'KeyC':
        // C = centre on the selection
        this.centreOnSelection();
        break;
    }
  }

  private onWheel(e: WheelEvent): void {
    if (!this.active || this.menuUp() || this.view?.owns(e.target)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    const k = Math.exp(Math.sign(e.deltaY) * Math.min(1, Math.abs(e.deltaY) / 100) * 0.18);
    this.rig.zoom(k);
  }

  private isCanvas(t: EventTarget | null): boolean {
    return t === this.ctx.engine.renderer.domElement;
  }

  private onDown(e: PointerEvent): void {
    if (!this.active || this.menuUp() || !this.isCanvas(e.target)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    this.padUsed = false;
    if (e.pointerType === 'touch') {
      this.lastTouchT = performance.now();
      this.touches.set(e.pointerId, { x: e.clientX, y: e.clientY, x0: e.clientX, y0: e.clientY, t0: performance.now() });
      if (this.touches.size === 1) {
        this.touchMode = 'tap';
        this.longT = 0;
      } else if (this.touches.size === 2) {
        this.touchMode = 'pinch';
        this.view?.boxOff();
        this.pinchStart();
      }
      return;
    }
    this.mx = e.clientX;
    this.my = e.clientY;
    this.mouseIn = true;
    this.dx0 = e.clientX;
    this.dy0 = e.clientY;
    this.dMoved = false;
    this.dMods = (e.shiftKey ? 1 : 0) | (e.ctrlKey || e.metaKey ? 2 : 0);
    if (e.button === 0) this.drag = 'box';
    else if (e.button === 1) this.drag = 'rotate';
    else if (e.button === 2) {
      this.drag = 'none';
      const r = this.orderAtScreen(e.clientX, e.clientY, null);
      this.toast(r);
      if (this.overlay && !r.startsWith('error')) this.overlay.pendX = NaN;
    }
  }

  private onMove(e: PointerEvent): void {
    if (!this.active) return;
    if (e.pointerType === 'touch') {
      const t = this.touches.get(e.pointerId);
      if (!t) return;
      const px = t.x, py = t.y;
      t.x = e.clientX;
      t.y = e.clientY;
      e.preventDefault();
      if (this.touchMode === 'pinch') this.pinchMove();
      else if (this.touchMode === 'tap' && Math.abs(t.x - t.x0) + Math.abs(t.y - t.y0) > 14) this.touchMode = 'pan';
      if (this.touchMode === 'pan') this.panScreen(t.x - px, t.y - py);
      else if (this.touchMode === 'box') this.view?.setBox(t.x0, t.y0, t.x, t.y);
      return;
    }
    const lx = this.mx, ly = this.my;
    if (Math.abs(e.clientX - lx) + Math.abs(e.clientY - ly) > 3) this.padUsed = false;
    this.mx = e.clientX;
    this.my = e.clientY;
    this.mouseIn = true;
    if (this.drag === 'none') return;
    if (Math.abs(e.clientX - this.dx0) + Math.abs(e.clientY - this.dy0) > 5) this.dMoved = true;
    if (this.drag === 'box' && this.dMoved) this.view?.setBox(this.dx0, this.dy0, e.clientX, e.clientY);
    else if (this.drag === 'rotate') {
      this.rig.yaw -= (e.clientX - lx) * 0.006;
      this.rig.tilt = THREE.MathUtils.clamp(this.rig.tilt + (e.clientY - ly) * 0.003, -0.35, 0.3);
      this.rig.idle = 0;
    }
  }

  private onUp(e: PointerEvent): void {
    if (!this.active) return;
    if (e.pointerType === 'touch') {
      const t = this.touches.get(e.pointerId);
      if (!t) return;
      this.touches.delete(e.pointerId);
      if (this.touchMode === 'tap') this.tap(t.x, t.y);
      else if (this.touchMode === 'box') {
        this.view?.boxOff();
        this.boxSelect(t.x0, t.y0, t.x, t.y, 1);
      }
      if (this.touches.size === 0) this.touchMode = 'none';
      else if (this.touchMode === 'pinch' && this.touches.size === 1) this.touchMode = 'pan';
      return;
    }
    if (this.drag === 'box') {
      this.view?.boxOff();
      if (this.dMoved) this.boxSelect(this.dx0, this.dy0, e.clientX, e.clientY, this.dMods);
      else this.clickUnit(this.unitAt(e.clientX, e.clientY), this.dMods);
    }
    this.drag = 'none';
  }

  /** Phone tap: a unit = select it (adds), double tap = Become; the ground with a selection = the order sheet. */
  private tap(x: number, y: number): void {
    const u = this.unitAt(x, y, 30);
    const ov = this.overlay;
    if (u) {
      this.clickUnit(u, u.selected ? 0 : 1);
      if (!u.selected) u.selected = true;
      return;
    }
    if (this.countSel() && ov) {
      const hit = this.pick(x, y, _w);
      if (!hit) return;
      const o = this.ctx.origin.offset;
      ov.pendX = _w.x + o.x;
      ov.pendZ = _w.z + o.z;
      ov.pendY = _w.y;
      this.sound.tick();
    }
  }

  private pinchStart(): void {
    let i = 0;
    let ax = 0, ay = 0, bx = 0, by = 0;
    for (const t of this.touches.values()) {
      if (i === 0) (ax = t.x), (ay = t.y);
      else if (i === 1) (bx = t.x), (by = t.y);
      i++;
    }
    this.pinchD = Math.max(10, Math.sqrt((bx - ax) ** 2 + (by - ay) ** 2));
    this.pinchA = Math.atan2(by - ay, bx - ax);
    this.pinchMx = (ax + bx) / 2;
    this.pinchMy = (ay + by) / 2;
  }

  private pinchMove(): void {
    let i = 0;
    let ax = 0, ay = 0, bx = 0, by = 0;
    for (const t of this.touches.values()) {
      if (i === 0) (ax = t.x), (ay = t.y);
      else if (i === 1) (bx = t.x), (by = t.y);
      i++;
    }
    const d = Math.max(10, Math.sqrt((bx - ax) ** 2 + (by - ay) ** 2));
    const a = Math.atan2(by - ay, bx - ax);
    const mx = (ax + bx) / 2, my = (ay + by) / 2;
    this.rig.zoom(this.pinchD / d);
    let da = a - this.pinchA;
    da = Math.atan2(Math.sin(da), Math.cos(da));
    this.rig.yaw -= da;
    this.panScreen(mx - this.pinchMx, my - this.pinchMy);
    this.pinchD = d;
    this.pinchA = a;
    this.pinchMx = mx;
    this.pinchMy = my;
  }

  /** Drag the table by screen pixels (the ground follows the finger). */
  private panScreen(dx: number, dy: number): void {
    const H = this.rig.shownHeight;
    const k = (H * 1.25) / Math.max(320, window.innerHeight);
    this.rig.pan(dx * k, dy * k / Math.max(0.5, Math.sin(this.rig.pitchFor(H))));
  }

  private group(i: number, save: boolean): void {
    const g = this.groupsSaved[i];
    if (!g) return;
    if (save) {
      g.length = 0;
      for (const u of this.pool.list) if (u.selected) g.push(u.key);
      this.toast(`⚔ group ${i + 7}: ${g.length} units saved (press ${i + 7} to recall)`);
      return;
    }
    this.groupI = i;
    this.deselect();
    let n = 0;
    for (const k of g) {
      const u = this.pool.map.get(k);
      if (u) (u.selected = true), n++;
    }
    this.toast(n ? `⚔ group ${i + 7}: ${n} units` : `⚔ group ${i + 7} is empty (Ctrl+${i + 7} saves the selection)`);
    if (n) this.sound.tick(2);
  }

  private cycleGroup(dir: number): void {
    for (let k = 1; k <= 3; k++) {
      const i = (((this.groupI + dir * k) % 3) + 3) % 3;
      if (this.groupsSaved[i].length) {
        this.group(i, false);
        this.centreOnSelection();
        return;
      }
    }
    this.toast('⚔ no saved groups yet (Ctrl+7 / 8 / 9 saves the selection)');
  }

  private centreOnSelection(): void {
    let n = 0, x = 0, z = 0;
    for (const u of this.pool.list) if (u.selected) (x += u.pos.x), (z += u.pos.z), n++;
    if (!n) return;
    this.rig.look.x = x / n;
    this.rig.look.z = z / n;
    this.rig.idle = 0;
  }

  /** Per frame: held keys, edge pan, touch long-press, the pad. */
  private inputFrame(dt: number): void {
    const K = this.keys;
    const H = this.rig.shownHeight;
    const sp = H * WT.panK * dt;
    let px = 0, pz = 0;
    if (K.has('KeyW') || K.has('ArrowUp')) pz += 1;
    if (K.has('KeyS') || K.has('ArrowDown')) pz -= 1;
    if (K.has('KeyD') || K.has('ArrowRight')) px += 1;
    if (K.has('KeyA') || K.has('ArrowLeft')) px -= 1;
    if (K.has('KeyQ')) (this.rig.yaw += dt * 0.9), (this.rig.idle = 0);
    if (K.has('KeyE')) (this.rig.yaw -= dt * 0.9), (this.rig.idle = 0);
    if (K.has('KeyR')) this.rig.tilt = Math.min(0.3, this.rig.tilt + dt * 0.5);
    if (K.has('KeyF')) this.rig.tilt = Math.max(-0.35, this.rig.tilt - dt * 0.5);
    if (K.has('Equal') || K.has('NumpadAdd')) this.rig.zoom(Math.exp(-dt * 1.4));
    if (K.has('Minus') || K.has('NumpadSubtract')) this.rig.zoom(Math.exp(dt * 1.4));
    // edge pan (mouse inside the window, no drag)
    if (this.mouseIn && this.drag === 'none' && !this.padUsed && document.hasFocus()) {
      const E = WT.edgePx;
      if (this.mx <= E) px -= 1;
      else if (this.mx >= window.innerWidth - E) px += 1;
      if (this.my <= E) pz += 1;
      else if (this.my >= window.innerHeight - E) pz -= 1;
    }
    if (px || pz) this.rig.pan(px * sp, pz * sp);
    // touch: long-press = box select
    if (this.touchMode === 'tap' && this.touches.size === 1) {
      this.longT += dt;
      if (this.longT > 0.4) {
        this.touchMode = 'box';
        for (const t of this.touches.values()) this.view?.setBox(t.x0, t.y0, t.x, t.y);
        this.ctx.events.emit('vibrate', { pattern: [15] });
      }
    }
    this.padFrame(dt);
  }

  private padFrame(dt: number): void {
    const gp = firstPad();
    if (!gp) return;
    const b = gp.buttons;
    const prev = this.padPrev;
    const down = (i: number) => !!b[i]?.pressed;
    const edge = (i: number) => down(i) && !prev[i];
    const ax = (i: number) => {
      const v = gp.axes[i] ?? 0;
      return Math.abs(v) < PAD_DZ ? 0 : (v - Math.sign(v) * PAD_DZ) / (1 - PAD_DZ);
    };
    const lx = ax(0), ly = ax(1), rx = ax(2), ry = ax(3);
    const lt = b[6]?.value ?? 0, rt = b[7]?.value ?? 0;
    let any = !!(lx || ly || rx || ry || lt > 0.1 || rt > 0.1);
    for (let i = 0; i < 16; i++) if (down(i)) any = true;
    if (any) this.padUsed = true;
    if (!this.padUsed) {
      for (let i = 0; i < 16; i++) prev[i] = down(i);
      return;
    }
    const H = this.rig.shownHeight;
    if (lx || ly) this.rig.pan(lx * H * WT.panK * dt, -ly * H * WT.panK * dt);
    if (rx) (this.rig.yaw -= rx * dt * 1.4), (this.rig.idle = 0);
    if (ry) this.rig.tilt = THREE.MathUtils.clamp(this.rig.tilt + ry * dt * 0.6, -0.35, 0.3);
    if (rt > 0.1) this.rig.zoom(Math.exp(-rt * dt * 1.6));
    if (lt > 0.1) this.rig.zoom(Math.exp(lt * dt * 1.6));
    const cx = window.innerWidth / 2, cy = window.innerHeight / 2;
    const view = down(8);
    // A: tap = select under the crosshair (double = Become), hold + left stick = box (a ground circle)
    if (edge(0)) {
      this.padA = 0;
      this.padBox = false;
      this.padAnchor.copy(this.rig.look);
    }
    if (this.padA >= 0) {
      this.padA += dt;
      if (down(0)) {
        if (this.padA > 0.25 && (lx || ly)) this.padBox = true;
      } else {
        if (this.padBox) this.circleSelect();
        else this.clickUnit(this.unitAt(cx, cy, 40), 1);
        this.padA = -1;
      }
    }
    // X: tap = order at the crosshair; held = the radial (D-pad picks)
    if (edge(2)) {
      this.padX = 0;
      this.padXChose = false;
    }
    if (this.padX >= 0) {
      this.padX += dt;
      const pick: OrderKind | null = edge(14) ? 'converge' : edge(15) ? 'scatter' : edge(12) ? 'kamikaze' : edge(13) ? 'halt' : edge(5) ? 'formation' : null;
      this.view?.setHot(this.padX > 0.3 ? (pick ?? 'attack') : '');
      if (pick) {
        this.padXChose = true;
        this.toast(pick === 'halt' ? this.give('halt', 0, 0, 0, '', null) : this.orderAtScreen(cx, cy, pick));
      }
      if (!down(2)) {
        if (!this.padXChose) this.toast(this.orderAtScreen(cx, cy, null));
        this.padX = -1;
        this.view?.setHot('');
      }
    } else {
      if (edge(3) && !view) this.toggleSync();
      if (edge(1) && !view) this.deselect();
      if (edge(4)) this.cycleGroup(-1);
      if (edge(5)) this.cycleGroup(1);
    }
    for (let i = 0; i < 16; i++) prev[i] = down(i);
  }

  /** Pad box: every unit within the ground circle spanned by the A press point and the crosshair now. */
  private circleSelect(): void {
    const a = this.padAnchor, b = this.rig.look;
    const cx = (a.x + b.x) / 2, cz = (a.z + b.z) / 2;
    const r = Math.sqrt((a.x - b.x) ** 2 + (a.z - b.z) ** 2) / 2 + 20;
    let n = this.countSel();
    const cap = this.selCap();
    for (const u of this.pool.list) {
      if (n >= cap) break;
      if (!u.selected && (u.pos.x - cx) ** 2 + (u.pos.z - cz) ** 2 < r * r) (u.selected = true), n++;
    }
    this.sound.tick(2);
  }

  // ─────────────────────────────── API (commands) ───────────────────────────────
  select(words: string[]): string {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const w = words[0] ?? 'all';
    if (w === 'none' || w === 'clear') {
      this.deselect();
      return 'selection cleared';
    }
    let cx = this.rig.look.x, cz = this.rig.look.z;
    let r = Infinity;
    let cls: ((u: Unit) => boolean) | null = null;
    const CLS: Record<string, (u: Unit) => boolean> = {
      all: () => true, everything: () => true, cars: (u) => u.cls === 'car', trucks: (u) => u.cls === 'truck', buses: (u) => u.cls === 'bus',
      tanks: (u) => u.cls === 'tank', planes: (u) => u.cls === 'plane', jets: (u) => u.cls === 'plane', ships: (u) => u.cls === 'ship',
      boats: (u) => u.cls === 'ship', army: (u) => u.cls === 'army', clones: (u) => u.cls === 'army', traffic: (u) => u.src === 'traffic', spawned: (u) => u.src === 'fleet', vehicles: (u) => u.cls !== 'plane' && u.cls !== 'ship',
    };
    let rest = words;
    if (CLS[w]) {
      cls = CLS[w];
      rest = words.slice(1);
    }
    const ri = rest.indexOf('r');
    if (ri >= 0) {
      const v = Number(rest[ri + 1]);
      if (Number.isFinite(v) && v > 0) r = v;
      rest = rest.slice(0, ri).concat(rest.slice(ri + 2));
    }
    if (rest[0] === 'near' || rest[0] === 'around') rest = rest.slice(1);
    if (rest.length) {
      const h = ctx.control.handoff(this.ho);
      if (rest[0] === 'ahead' || rest[0] === 'me' || rest[0] === 'here') {
        const n = rest[0] === 'ahead' ? Number(rest[1]) || 200 : 0;
        cx = h.position.x + Math.sin(h.yaw) * n;
        cz = h.position.z + Math.cos(h.yaw) * n;
      } else if (Number.isFinite(Number(rest[0])) && Number.isFinite(Number(rest[1]))) {
        cx = Number(rest[0]) - o.x;
        cz = Number(rest[1]) - o.z;
      } else {
        const t = ctx.commands.findTarget(rest);
        if (!t) return `error: no place "${rest.join(' ')}"`;
        cx = t.x - o.x;
        cz = t.z - o.z;
      }
      if (!Number.isFinite(r)) r = 500;
    }
    // gather around that point now (works with the table down too)
    _w.set(cx, camGround(ctx, cx, cz) || 0, cz);
    const gr = Number.isFinite(r) ? Math.max(r, 100) : this.viewR();
    this.pool.update(0, _w, gr, true);
    if (!this.active && !Number.isFinite(r)) r = gr;
    this.deselect();
    let n = 0;
    const cap = this.selCap();
    for (const u of this.pool.list) {
      if (n >= cap) break;
      if (cls && !cls(u)) continue;
      if (Number.isFinite(r) && (u.pos.x - cx) ** 2 + (u.pos.z - cz) ** 2 > r * r) continue;
      u.selected = true;
      n++;
    }
    if (n) this.sound.tick(2);
    const kinds: Record<string, number> = {};
    for (const u of this.pool.list) if (u.selected) kinds[u.cls] = (kinds[u.cls] ?? 0) + 1;
    const parts = Object.entries(kinds).map(([k, v]) => `${v} ${k}${v === 1 ? '' : k === 'bus' ? 'es' : 's'}`);
    return n ? `⚔ ${n} selected (${parts.join(', ')})` : `⚔ nothing to select there (${this.pool.list.length} units around; spawn some: spawn car x20 ahead 300)`;
  }

  order(kind: OrderKind, words: string[]): string {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    if (kind === 'halt') return this.give('halt', 0, 0, 0, '', null);
    let ax: number, az: number, name: string;
    const w0 = words[0] ?? '';
    const h = ctx.control.handoff(this.ho);
    if (!w0 || w0 === 'cursor' || w0 === 'centre' || w0 === 'center' || w0 === 'table') {
      const ov = this.overlay;
      if (ov && Number.isFinite(ov.pendX)) (ax = ov.pendX), (az = ov.pendZ);
      else (ax = this.rig.look.x + o.x), (az = this.rig.look.z + o.z);
      name = this.describe(ax, az, false);
    } else if (w0 === 'at' && Number.isFinite(Number(words[1])) && Number.isFinite(Number(words[2]))) {
      ax = Number(words[1]);
      az = Number(words[2]);
      name = this.describe(ax, az, false);
    } else if (w0 === 'ahead') {
      const n = Number(words[1]) || 200;
      ax = h.position.x + Math.sin(h.yaw) * n + o.x;
      az = h.position.z + Math.cos(h.yaw) * n + o.z;
      name = `${n} m ahead of you`;
    } else if (w0 === 'me' || w0 === 'player' || w0 === 'you') {
      ax = h.position.x + o.x;
      az = h.position.z + o.z;
      name = 'you';
    } else {
      const t = ctx.commands.findTarget(words);
      if (!t) return `error: no target "${words.join(' ')}" (try: at <ax> <az> · ahead 300 · downtown · a tower)`;
      ax = t.x;
      az = t.z;
      name = t.name;
    }
    const g = camGround(ctx, ax - o.x, az - o.z);
    return this.give(kind, ax, az, Number.isFinite(g) ? g : 0, name, null);
  }

  units(): UnitInfo[] {
    const o = this.ctx.origin.offset;
    return this.pool.list.map((u) => ({ id: u.key, kind: u.cls, src: u.src, name: u.name, ax: Math.round(u.pos.x + o.x), az: Math.round(u.pos.z + o.z), selected: u.selected, ordered: !!u.mover }));
  }

  async become(words: string[]): Promise<string> {
    const w = words[0] ?? 'nearest';
    let u: Unit | null = null;
    if (/^\d+$/.test(w)) u = this.pool.map.get(Number(w)) ?? null;
    else {
      // nearest selected (else any) to the table centre / the player
      const c = this.active ? this.rig.look : this.ctx.control.handoff(this.ho).position;
      let bd = Infinity;
      const anySel = this.pool.list.some((x) => x.selected);
      for (const x of this.pool.list) {
        if (anySel && !x.selected) continue;
        if (x.src === 'ship') continue;
        const d = (x.pos.x - c.x) ** 2 + (x.pos.z - c.z) ** 2;
        if (d < bd) (bd = d), (u = x);
      }
    }
    if (!u) return 'error: no unit to become (wartable select … first)';
    return this.becomeUnit(u);
  }

  /** You ARE that unit now (the others keep their orders): car-like = its fleet playable at its pose; sky = board. */
  private async becomeUnit(u: Unit): Promise<string> {
    const ctx = this.ctx;
    if (u.src === 'ship') return 'error: ships are boarded at their helm (drive up to one and press F)';
    if (u.src === 'sky') {
      const sky = ctx.skyTraffic;
      if (!sky) return 'error: no sky traffic';
      if (u.mover) this.orders.release(u.mover, false);
      if (this.active) this.leave();
      this.pool.drop(u);
      return sky.board(u.skyId);
    }
    if (u.src === 'traffic' && !this.orders.takeOver(u)) return 'error: that car could not be taken over';
    const h = u.fleet;
    if (!h?.alive) return 'error: it is gone';
    const id = `fleet.${h.def.id}`;
    const pos = h.position.clone();
    const b = h.body;
    const vel = new THREE.Vector3();
    let yaw = u.yaw;
    if (b) {
      const v = b.linvel({ x: 0, y: 0, z: 0 });
      vel.set(v.x, v.y, v.z);
      const r = b.rotation({ x: 0, y: 0, z: 0, w: 1 });
      yaw = Math.atan2(2 * (r.w * r.y + r.x * r.z), 1 - 2 * (r.y * r.y + r.x * r.x));
    }
    if (u.mover) this.orders.release(u.mover, false);
    if (this.active) this.leave();
    this.pool.drop(u);
    h.despawn();
    const r = await ctx.control.become(id);
    if (r.startsWith('error')) return r;
    try {
      ctx.control.place({ position: pos, velocity: vel, yaw, pitch: 0, agl: 0, grounded: true });
    } catch (err) {
      reportError('[wartable] place after become failed', err);
    }
    const n = this.orders.movers.length;
    return `you ARE the ${h.def.name} now${n ? `: ${n} others keep their orders` : ''}`;
  }

  cam(words: string[]): string {
    const w = words[0] ?? '';
    if (!this.active) {
      const r = this.enter();
      if (r.startsWith('error')) return r;
    }
    if (w === 'high') this.rig.height = 2500;
    else if (w === 'low') this.rig.height = WT.hMin;
    else if (w === 'go' || w === 'ground') return this.goCam(null);
    else if (Number.isFinite(Number(w))) this.rig.height = THREE.MathUtils.clamp(Number(w), WT.hMin, WT.hMax);
    else if (w === 'selection' || w === 'centre') this.centreOnSelection();
    else return `table at ${Math.round(this.rig.height)} m (wartable cam high|low|<200–6000>|go|selection)`;
    this.rig.idle = 0;
    return `table camera ${Math.round(this.rig.height)} m up`;
  }

  release(): string {
    const n = this.orders.movers.length;
    this.orders.releaseAll(true);
    return `${n} unit${n === 1 ? '' : 's'} back to their owners`;
  }

  json(): Record<string, unknown> {
    if (!this.pool) return { active: false };
    let sel = 0;
    for (const u of this.pool.list) if (u.selected) sel++;
    return {
      active: this.active, selected: sel, sync: this.sync, units: this.pool.list.length, moving: this.orders.movers.length,
      height: Math.round(this.rig.height), orders: this.orders.json(), goCam: !!this.goOrder,
    };
  }

  dispose(): void {
    if (this.active) this.leave();
    this.orders?.releaseAll(true);
    this.pool?.clear();
    window.removeEventListener('keydown', this.bound.key, true);
    window.removeEventListener('keyup', this.bound.keyUp, true);
    window.removeEventListener('wheel', this.bound.wheel, true);
    window.removeEventListener('pointerdown', this.bound.down, true);
    window.removeEventListener('pointermove', this.bound.move, true);
    window.removeEventListener('pointerup', this.bound.up, true);
    window.removeEventListener('pointercancel', this.bound.up, true);
    window.removeEventListener('contextmenu', this.bound.ctxMenu, true);
    document.removeEventListener('mouseleave', this.bound.leaveDoc);
    this.mapOff?.();
    this.mapOff = null;
    for (const off of this.offs) off();
    this.offs.length = 0;
    this.ctx.tasks.cancel('wartable');
    this.ctx.game.holdTimeScale('wartable.impact', null);
    this.overlay?.dispose();
    this.view?.dispose();
    this.sound.dispose();
    this.grade?.dispose();
    this.grade = null;
    document.getElementById('ui-root')?.classList.remove('wt-on');
  }
}

export { ORDER_ICON };
