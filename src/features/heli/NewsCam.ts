import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { len2 } from '../../core/math';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { GameContext } from '../../game/contracts';
import { registry } from '../../game/registry';
import type { Heli } from './Heli';
import type { HeliCam } from './HeliCam';

/**
 * P05 · the Skyline's NEWS CAM (the spectacular touch). G (pad SPECIAL1, phone NEWS) turns the view into the news
 * chopper's gimbal camera: it locks on what you point at (a body is tracked live: cars, planes, ships, helis), else on
 * the latest disaster within 5 km, and slowly zooms in with a handheld breath. DOM broadcast package on top: LIVE bug
 * + SKYLINE NEWS + clock, frame corners, zoom readout, a BREAKING lower third (the headline nearest the target) and a
 * ticker that reads the latest destruction around the world (plane crashes, towers collapsing, huge blasts, helis
 * down, ships sinking), with place names. Drag / mouse slews the lock; the director's shots win (F03): the overlay
 * steps aside while one is on. The ticker listens all the time, so switching on mid-chaos already has the news.
 */

interface NewsItem {
  key: string;
  text: string;
  /** game clock */
  t: number;
  /** LOCAL at the time (shifted on originShift) */
  x: number;
  y: number;
  z: number;
  n: number;
  size: number;
}

const DEG = Math.PI / 180;
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _up = new THREE.Vector3(0, 1, 0);
const _gt: RAPIER_T.Vector = { x: 0, y: 0, z: 0 };
const COMPASS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
const MAX_ITEMS = 12;

export class NewsCam {
  on = false;
  readonly target = new THREE.Vector3();
  private trackBody = -1;
  private trackOff = new THREE.Vector3();
  private lockName = '';
  private fov = 50;
  private zoomT = 0;
  private radius = 40;
  private t = 0;
  private clock = 0;
  private items: NewsItem[] = [];
  private el: HTMLDivElement | null = null;
  private refs: { title: HTMLDivElement; sub: HTMLDivElement; ticker: HTMLDivElement; tickerIn: HTMLDivElement; clock: HTMLSpanElement; zoom: HTMLDivElement } | null = null;
  private tickerX = 0;
  private tickerW = 0;
  private tickerText = '';
  private textT = 0;
  private lastHead = '';
  private lastSub = '';
  private hidden = false;
  private evBudget = 0;
  private readonly camQ = new THREE.Quaternion();
  private snap = true;

  constructor(private ctx: GameContext, private getHeli: () => Heli | null, private heliCam: HeliCam) {}

  /** Event listeners (always on: the ticker keeps the news while the camera is off). */
  install(): void {
    const ev = this.ctx.events;
    ev.on('skytraffic.down', (e) => {
      const o = this.ctx.origin.offset;
      this.add(`sky:${e.flightNo}`, `${e.flightNo} to ${e.dest} down · ${e.pax} on board`, e.ax - o.x, 0, e.az - o.z, 60, true);
    });
    ev.on('planeExplosion', (e) => {
      if (e.replay || e.kind === 'secondary' || this.busy()) return;
      const where = this.where(e.position);
      const txt = e.kind === 'nuke' ? `NUCLEAR BLAST over ${where}` : e.kind === 'missile' ? `Jet shot down ${where === 'open country' ? 'over' : 'near'} ${where}` : `Airliner down over ${where}`;
      this.add(`plane:${e.kind}`, txt, e.position.x, e.position.y, e.position.z, Math.max(30, e.radius * 2));
    });
    ev.on('damage.destroyed', (e) => {
      if (this.busy()) return;
      const k = e.kind;
      let txt = '';
      if (k === 'building') txt = e.size > 35 ? 'Tower collapses in' : 'Building destroyed in';
      else if (k === 'structure' || k === 'wonder') txt = 'Landmark falls in';
      else if (k === 'ship') txt = 'Ship goes down off';
      else if (k === 'plane') txt = 'Plane destroyed near';
      else if (k === 'train') txt = 'Train wrecked near';
      else if (k === 'creature') txt = 'Creature slain near';
      else return;
      this.add(`dmg:${k}`, `${txt} ${this.where(e.position)}`, e.position.x, e.position.y, e.position.z, Math.max(25, e.size * 1.5));
    });
    ev.on('blast', (e) => {
      if ((e.tier !== 'huge' && e.tier !== 'nuke') || this.busy()) return;
      const where = this.where(e.position);
      this.add(`blast:${e.tier}`, e.tier === 'nuke' ? `NUCLEAR BLAST over ${where}` : `Massive explosion rocks ${where}`, e.position.x, e.position.y, e.position.z, Math.max(40, e.radius * 1.5));
    });
    ev.on('heli.crash', (e) => {
      if (this.busy()) return;
      const w = this.where(e.position);
      this.add('heli', `Helicopter down ${w === 'open country' ? 'in' : 'near'} ${w}`, e.position.x, e.position.y, e.position.z, 30);
    });
    ev.on('collapse.fall', (e) => {
      if (e.height < 30 || this.busy()) return;
      this.add('collapse', `Tower collapses in ${this.where(e.position)}`, e.position.x, e.position.y, e.position.z, Math.max(40, e.height));
    });
    ev.on('originShift', ({ delta }) => {
      for (const it of this.items) {
        it.x -= delta.x;
        it.z -= delta.z;
      }
      this.target.x -= delta.x;
      this.target.z -= delta.z;
    });
  }

  /** Rate limit: a chain of 200 blasts doesn't flood the ticker (nor scan the places for each). */
  private busy(): boolean {
    return this.evBudget > 6;
  }

  /** A news item (merged with the same kind within 8 s: "(×3)"). */
  private add(key: string, text: string, x: number, y: number, z: number, size: number, force = false): void {
    if (!force && this.evBudget > 6) return; // a chain of 200 cars doesn't flood the ticker
    this.evBudget++;
    const now = this.clock;
    const last = this.items[0];
    if (last && last.key === key && now - last.t < 8) {
      last.n++;
      last.t = now;
      last.x = x;
      last.y = y;
      last.z = z;
      last.text = text;
      this.tickerText = '';
      return;
    }
    this.items.unshift({ key, text, t: now, x, y, z, n: 1, size });
    if (this.items.length > MAX_ITEMS) this.items.length = MAX_ITEMS;
    this.tickerText = '';
  }

  /** Place name of a LOCAL point: the nearest registered place within 6 km, else compass + distance from the city. */
  private where(p: THREE.Vector3): string {
    const o = this.ctx.origin.offset;
    const ax = p.x + o.x;
    const az = p.z + o.z;
    let best = '';
    let bd = 6000;
    try {
      for (const pl of registry.placesCached(this.ctx)) { // T1 hook (Z09-g): no cold provider sweep
        const d = len2(pl.ax - ax, pl.az - az);
        if (d < bd) {
          bd = d;
          best = pl.name;
        }
      }
    } catch {
      best = '';
    }
    if (best) return best.replace(/^(the )/i, '');
    const d = len2(ax, az);
    if (d < 900) return 'downtown';
    const c = COMPASS[Math.round(((((Math.atan2(ax, -az) * 180) / Math.PI) + 360) % 360) / 45) % 8];
    return d > 40000 ? 'open country' : `${(d / 1000).toFixed(0)} km ${c} of the city`;
  }

  // ─────────────────────────────── on / off ───────────────────────────────

  toggle(): boolean {
    if (this.on) this.stop();
    else this.start();
    return this.on;
  }

  /** Lock on what the camera points at (a tracked body if it is one), else the freshest news within 5 km. */
  start(at?: THREE.Vector3, name?: string): boolean {
    const h = this.getHeli();
    if (!h || h.type !== 'skyline' || h.crashed) return false;
    this.on = true;
    this.trackBody = -1;
    this.lockName = name ?? '';
    if (at) this.target.copy(at);
    else this.pickTarget(h);
    this.fov = 52;
    this.zoomT = 0;
    this.snap = true;
    this.ensureDom();
    this.el?.classList.add('on');
    (document.getElementById('ui-root') ?? document.body).classList.add('hel-newson');
    this.ctx.events.emit('toast', { text: '📺 NEWS CAM · LIVE · drag to slew, G to end', ms: 1600 });
    return true;
  }

  stop(): void {
    if (!this.on) return;
    this.on = false;
    this.trackBody = -1;
    this.el?.classList.remove('on');
    (document.getElementById('ui-root') ?? document.body).classList.remove('hel-newson');
    this.heliCam.snap();
  }

  /** The news item nearest the target (last 90 s), else the newest. */
  private headlineItem(): NewsItem | null {
    let best: NewsItem | null = null;
    let bd = Infinity;
    for (const it of this.items) {
      if (this.clock - it.t > 90) continue;
      const d = len2(it.x - this.target.x, it.z - this.target.z);
      if (d < Math.max(600, it.size * 4) && d < bd) {
        bd = d;
        best = it;
      }
    }
    return best;
  }

  /** Retarget on the freshest item (agent `newscam on last`). */
  lockLatest(): boolean {
    const it = this.items[0];
    if (!it) return false;
    this.target.set(it.x, it.y, it.z);
    this.trackBody = -1;
    this.radius = it.size;
    this.zoomT = 0;
    return true;
  }

  private pickTarget(h: Heli): void {
    const ctx = this.ctx;
    const cam = ctx.engine.camera;
    _w.set(0, 0, -1).applyQuaternion(cam.quaternion);
    const hit = ctx.weapons?.hitscan(cam.position, _w, 5000, h.body);
    this.radius = 35;
    if (hit && hit.distance < 5000) {
      this.target.copy(hit.point);
      const body = hit.body as RAPIER_T.RigidBody | null;
      if (body && !body.isFixed()) {
        this.trackBody = body.handle;
        const t = body.translation(_gt);
        this.trackOff.set(hit.point.x - t.x, hit.point.y - t.y, hit.point.z - t.z);
      }
      return;
    }
    // nothing under the crosshair (the sky): the freshest disaster nearby
    for (const it of this.items) {
      if (len2(it.x - h.pos.x, it.z - h.pos.z) < 5000) {
        this.target.set(it.x, it.y, it.z);
        this.radius = it.size;
        return;
      }
    }
    this.target.copy(cam.position).addScaledVector(_w.setY(Math.min(-0.25, _w.y)).normalize(), 600);
    this.target.y = Math.max(this.target.y, 0);
  }

  // ─────────────────────────────── per frame ───────────────────────────────

  /** Game-time tick (ticker clock, event budget). */
  tick(dt: number): void {
    this.clock += dt;
    this.evBudget = Math.max(0, this.evBudget - dt * 4);
  }

  /** Drive the camera + overlay (helicam slot). Returns false when it is off. */
  update(realDt: number): boolean {
    if (!this.on) return false;
    const h = this.getHeli();
    if (!h || h.type !== 'skyline' || h.crashed || h.disposed) {
      this.stop();
      return false;
    }
    const ctx = this.ctx;
    const dt = Math.min(0.1, Math.max(0, realDt));
    this.t += dt;
    // live track a moving body
    if (this.trackBody >= 0) {
      const b = ctx.physics.world.getRigidBody(this.trackBody);
      if (!b) this.trackBody = -1;
      else {
        const t = b.translation(_gt);
        this.target.set(t.x + this.trackOff.x, t.y + this.trackOff.y, t.z + this.trackOff.z);
      }
    }
    // slew with drag / mouse (pad: right stick Y only)
    const st = ctx.input.state;
    const lx = ctx.input.lastDevice === 'gamepad' ? 0 : st.lookX || 0;
    const ly = st.lookY || 0;
    const cam = ctx.engine.camera;
    // the gimbal: the camera ball under the nose
    const M = h.model;
    const root = h.visual.root;
    _v.copy(M.camball ?? M.eye).applyQuaternion(root.quaternion).add(root.position);
    _v.y -= 0.35;
    const dist = Math.max(5, _v.distanceTo(this.target));
    if (Math.abs(lx) + Math.abs(ly) > 0.01) {
      // slew in screen space, scaled by the zoom (a long lens moves slowly)
      const k = (dist * Math.tan((this.fov * DEG) / 2)) / 260;
      _w.set(1, 0, 0).applyQuaternion(cam.quaternion);
      this.target.addScaledVector(_w, lx * k);
      _w.set(0, 1, 0).applyQuaternion(cam.quaternion);
      this.target.addScaledVector(_w, -ly * k);
      this.trackBody = -1;
    }
    cam.position.copy(_v);
    // aim: gimbal lag + a handheld breath that grows with the zoom
    _m.lookAt(cam.position, this.target, _up);
    _q.setFromRotationMatrix(_m);
    if (this.snap) this.camQ.copy(_q);
    else this.camQ.slerp(_q, 1 - Math.exp(-dt * 5));
    cam.quaternion.copy(this.camQ);
    const zoomK = 52 / Math.max(2, this.fov);
    const a = 0.0016 * Math.min(4, Math.sqrt(zoomK));
    const t = this.t;
    _e.set(a * Math.sin(t * 1.7) + a * 0.5 * Math.sin(t * 4.3), a * Math.sin(t * 1.3 + 2.1) + a * 0.4 * Math.sin(t * 3.7), 0, 'YXZ');
    cam.quaternion.multiply(_q.setFromEuler(_e));
    // the slow zoom: frame `radius` at this distance, then keep pushing in a little
    this.zoomT += dt;
    const frame = Math.min(52, Math.max(3.5, (2 * Math.atan(this.radius / dist)) / DEG));
    const push = Math.max(0.55, 1 - this.zoomT * 0.015);
    const want = Math.max(3, frame * push);
    this.fov = this.snap ? 52 : this.fov + (want - this.fov) * (1 - Math.exp(-dt * 0.45));
    this.snap = false;
    this.heliCam.writeLens(cam, this.fov, Math.max(0, h.agl), true);
    this.overlay(realDt, h, dist);
    return true;
  }

  // ─────────────────────────────── overlay ───────────────────────────────

  private ensureDom(): void {
    if (this.el) return;
    const div = (cls: string, text = '') => {
      const d = document.createElement('div');
      d.className = cls;
      if (text) d.textContent = text;
      return d;
    };
    const el = div('hel-news');
    const live = div('hel-news-live');
    const dot = document.createElement('span');
    dot.className = 'hel-news-dot';
    const tag = document.createElement('span');
    tag.className = 'hel-news-tag';
    tag.textContent = 'LIVE';
    const chan = document.createElement('span');
    chan.className = 'hel-news-chan';
    chan.textContent = 'SKYLINE NEWS';
    const clock = document.createElement('span');
    clock.className = 'hel-news-clock';
    live.append(dot, tag, chan, clock);
    const zoom = div('hel-news-zoom');
    const third = div('hel-news-third');
    const head = div('hel-news-head');
    const brk = div('hel-news-brk', 'BREAKING');
    const title = div('hel-news-title');
    head.append(brk, title);
    const sub = div('hel-news-sub');
    const ticker = div('hel-news-ticker');
    const tickerIn = div('hel-news-ticker-in');
    ticker.append(tickerIn);
    third.append(head, document.createElement('br'), sub, ticker);
    el.append(live, div('hel-news-corners'), zoom, third);
    (document.getElementById('ui-root') ?? document.body).append(el);
    this.el = el;
    this.refs = { title, sub, ticker, tickerIn, clock, zoom };
  }

  private overlay(realDt: number, h: Heli, dist: number): void {
    const R = this.refs;
    const el = this.el;
    if (!R || !el) return;
    // the director's shot wins: step aside
    const shot = !!this.ctx.director?.shot;
    if (shot !== this.hidden) {
      this.hidden = shot;
      el.style.display = shot ? 'none' : '';
    }
    // ticker: scroll ~70 px/s (transform only)
    if (!this.tickerText) {
      const parts = this.items.length ? this.items.map((it) => `${it.text}${it.n > 1 ? ` (×${it.n})` : ''}`) : ['Skyline 4 is live above the city', 'Traffic and weather on the sixes'];
      this.tickerText = `▲ ${parts.join('   ▲ ')}   `;
      R.tickerIn.textContent = this.tickerText;
      this.tickerW = 0;
    }
    if (!this.tickerW) this.tickerW = R.tickerIn.scrollWidth || 600;
    const boxW = R.ticker.clientWidth || 400;
    this.tickerX -= realDt * 70;
    if (this.tickerX < -this.tickerW) this.tickerX = boxW;
    R.tickerIn.style.transform = `translateX(${this.tickerX.toFixed(1)}px)`;
    this.textT -= realDt;
    if (this.textT > 0) return;
    this.textT = 0.25;
    const it = this.headlineItem();
    const head = it ? it.text.toUpperCase() : this.lockName ? `LIVE OVER ${this.lockName.toUpperCase()}` : `LIVE ABOVE ${this.where(this.target).toUpperCase()}`;
    if (head !== this.lastHead) {
      this.lastHead = head;
      R.title.textContent = head;
    }
    const kmh = Math.round(h.speed * 3.6);
    const d = dist < 950 ? `${Math.round(dist)} M` : `${(dist / 1000).toFixed(1)} KM`;
    const sub = `SKYLINE 4 · ${d} FROM THE SCENE · ALT ${Math.round(Math.max(0, h.agl))} M · ${kmh} KM/H`;
    if (sub !== this.lastSub) {
      this.lastSub = sub;
      R.sub.textContent = sub;
    }
    const hrs = this.ctx.env.clockHours;
    if (hrs !== undefined && Number.isFinite(hrs)) {
      const hh = Math.floor(hrs) % 24;
      const mm = Math.floor((hrs - Math.floor(hrs)) * 60);
      R.clock.textContent = `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
    }
    R.zoom.textContent = `×${(52 / this.fov).toFixed(1)} · ${GLOBAL_UNIFORMS.uNight.value > 0.4 ? 'IR' : 'HD'}`;
  }

  /** The newest headlines (agent state). */
  headlines(n = 5): string[] {
    return this.items.slice(0, n).map((it) => `${it.text}${it.n > 1 ? ` (×${it.n})` : ''}`);
  }

  get locked(): string {
    return `${Math.round(this.target.x + this.ctx.origin.offset.x)} ${Math.round(this.target.z + this.ctx.origin.offset.z)}${this.trackBody >= 0 ? ' (tracking)' : ''}`;
  }

  dispose(): void {
    this.stop();
    this.el?.remove();
    this.el = null;
  }
}
