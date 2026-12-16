import * as THREE from 'three';
import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { Handoff } from '../../game/registry';
import { Brush } from './Brush';
import { WRATH } from './config';
import { IMPLS, setEvalHead, type Batch, type PowerHost, type Runner } from './powers';
import { Preview, type RibbonStroke } from './Preview';
import { Signature } from './Signature';
import { WrathSound } from './Sound';
import { evalAt, makeStroke, polyLength, powerDef, simplify, trimTo, wordStrokes, type PowerId, type Stroke } from './Stroke';

declare module '../../core/events' {
  interface GameEvents {
    /** T2-N01: strokes were unleashed (count, total length m, the powers used). */
    'wrath.unleash': { strokes: number; length: number; powers: string };
  }
}

/** Public API: ctx.features.wrath. Points are ABSOLUTE. */
export interface WrathApi {
  readonly isOpen: boolean;
  open(o?: { ax?: number; az?: number; dist?: number }): string;
  close(): string;
  readonly power: PowerId;
  setPower(p: PowerId): void;
  readonly width: number;
  setWidth(w: number): void;
  readonly speed: number;
  setSpeed(v: number): void;
  /** Queue a stroke (ABSOLUTE x, z pairs). */
  add(points: readonly number[], o?: { power?: PowerId; width?: number; speed?: number }): string;
  /** Stamp a word (letter height m, reader yaw) centred on (ax, az). */
  word(text: string, ax: number, az: number, o?: { height?: number; yaw?: number; power?: PowerId }): string;
  unleash(o?: { sync?: boolean }): string;
  undo(): string;
  clear(): string;
  /** Stop every running front. */
  stop(): string;
  readonly running: number;
  readonly queued: number;
}

interface Saved {
  power: PowerId;
  widths: Partial<Record<PowerId, number>>;
  speed: number;
  auto: boolean;
  sync: boolean;
  sign: boolean;
  word: string;
  wordH: number;
}

const _p = new THREE.Vector3();
const _t = new THREE.Vector3();
const _h = new THREE.Vector3();
const _ht = new THREE.Vector3();

export class Wrath implements FeatureSystem, WrathApi, PowerHost {
  readonly name = 'wrath';
  readonly brush: Brush;
  readonly preview: Preview;
  readonly sign: Signature;
  readonly snd: WrathSound;
  private readonly save: { data: Saved; update(fn: (d: Saved) => void): void };
  /** Queued strokes (not unleashed). */
  readonly queue: Stroke[] = [];
  readonly batches: Batch[] = [];
  /** The stroke being drawn (brush), shown dimmer. */
  drawing: Stroke | null = null;
  clock = 0;
  private time = 0;
  private batchSeq = 0;
  private groupSeq = 1;
  private dirty = true;
  private slowT = 0;
  private readonly ho: Handoff = { position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true };
  private offs: (() => void)[] = [];
  private ribbon: RibbonStroke[] = [];
  stats = { unleashed: 0, events: 0 };

  constructor(readonly ctx: GameContext) {
    this.save = ctx.save.feature<Saved>('wrath', { power: 'rift', widths: {}, speed: WRATH.speed, auto: false, sync: false, sign: true, word: 'BOOM', wordH: WRATH.wordHeight });
    this.preview = new Preview(ctx);
    this.brush = new Brush(ctx, this);
    this.sign = new Signature(ctx);
    this.snd = new WrathSound(ctx);
    setEvalHead((r, out) => {
      evalAt(r.st, r.s, out, null, r.hint);
      const off = this.ctx.origin.offset;
      out.x -= off.x;
      out.z -= off.z;
    });
    ctx.input.registerAction('wrath.toggle', { label: 'Wrath brush', keys: ['Semicolon'], modes: 'all', ui: true });
  }

  init(): void {
    this.preview.init();
    this.brush.init();
    this.offs.push(
      this.ctx.events.on('originShift', (e) => {
        this.dirty = true;
        this.sign.shift(e.delta.x, e.delta.z); // T1 hook (HEALTH-621): the Signature's LOCAL centre jumped on a shift
      }),
      this.ctx.events.on('physicsBudget.cleanup', () => {
        this.queue.length = 0;
        this.dirty = true;
      }),
    );
  }

  // ───────────────────────────── settings ─────────────────────────────
  get settings(): Readonly<Saved> {
    return this.save.data;
  }
  setting<K extends keyof Saved>(k: K, v: Saved[K]): void {
    this.save.update((d) => {
      d[k] = v;
    });
  }
  get isOpen(): boolean {
    return this.brush.isOpen;
  }
  get power(): PowerId {
    return this.save.data.power;
  }
  setPower(p: PowerId): void {
    if (p === this.save.data.power) return;
    this.setting('power', p);
    this.ctx.events.emit('perf.prewarm', { key: `wrath:${p}` });
  }
  get width(): number {
    const d = powerDef(this.power);
    const w = this.save.data.widths[this.power];
    return Math.max(d.minW, Math.min(d.maxW, w ?? d.defW));
  }
  setWidth(w: number): void {
    const d = powerDef(this.power);
    const v = Math.round(Math.max(d.minW, Math.min(d.maxW, w)));
    this.save.update((s) => {
      s.widths = { ...s.widths, [this.power]: v };
    });
  }
  get speed(): number {
    return Math.max(WRATH.speedMin, Math.min(WRATH.speedMax, this.save.data.speed));
  }
  setSpeed(v: number): void {
    this.setting('speed', Math.round(Math.max(WRATH.speedMin, Math.min(WRATH.speedMax, v))));
  }
  get phone(): boolean {
    return this.ctx.quality.isMobile;
  }
  get running(): number {
    let n = 0;
    for (const b of this.batches) for (const r of b.runners) if (r.state < 3) n++;
    return n;
  }
  get queued(): number {
    return this.queue.length;
  }
  queuedLength(): number {
    let l = 0;
    for (const s of this.queue) l += s.len;
    return l;
  }
  maxLen(): number {
    return this.phone ? WRATH.maxLenPhone : WRATH.maxLen;
  }
  private groups(): number {
    const g = new Set<number>();
    for (const s of this.queue) g.add(s.group);
    return g.size;
  }

  open(o?: { ax?: number; az?: number; dist?: number }): string {
    return this.brush.open(o);
  }
  close(): string {
    return this.brush.close();
  }

  // ───────────────────────────── strokes ─────────────────────────────
  add(points: readonly number[], o: { power?: PowerId; width?: number; speed?: number } = {}): string {
    if (points.length < 2) return 'error: a stroke needs a point';
    if (this.groups() >= WRATH.maxStrokes) return `error: ${WRATH.maxStrokes} strokes queued: unleash or undo first`;
    const room = this.maxLen() - this.queuedLength();
    if (room < 5 && points.length > 2) return `error: ${Math.round(this.maxLen())} m per unleash: unleash first`;
    let p = simplify(points, WRATH.simplify);
    if (polyLength(p) > room) p = trimTo(p, Math.max(1, room));
    const power = o.power ?? this.power;
    const d = powerDef(power);
    const w = Math.max(d.minW, Math.min(d.maxW, o.width ?? (power === this.power ? this.width : d.defW)));
    const st = makeStroke(p, power, w, o.speed ?? this.speed, this.groupSeq++);
    this.queue.push(st);
    this.dirty = true;
    return `${d.icon} ${d.label} stroke ${Math.round(st.len)} m queued (${this.groups()} / ${WRATH.maxStrokes}, ${Math.round(this.queuedLength())} / ${this.maxLen()} m)`;
  }

  word(text: string, ax: number, az: number, o: { height?: number; yaw?: number; power?: PowerId } = {}): string {
    if (this.groups() >= WRATH.maxStrokes) return `error: ${WRATH.maxStrokes} strokes queued: unleash or undo first`;
    const yaw = o.yaw ?? this.cameraYaw();
    let h = Math.max(WRATH.wordMin, Math.min(WRATH.wordMax, o.height ?? this.save.data.wordH));
    let w = wordStrokes(text, ax, az, h, yaw);
    if (!w.text || !w.strokes.length) return 'error: nothing to write (letters, digits, ! ? . , - + : ♥)';
    // fit the length budget: smaller letters (≥ the minimum) before refusing
    const room = this.maxLen() - this.queuedLength();
    let len = 0;
    for (const s of w.strokes) len += polyLength(s);
    if (len > room) {
      h = Math.max(WRATH.wordMin, (h * room) / len);
      w = wordStrokes(text, ax, az, h, yaw);
      len = 0;
      for (const s of w.strokes) len += polyLength(s);
      if (len > room + 1) return `error: "${w.text}" needs ${Math.round(len)} m of stroke, ${Math.round(room)} m left: unleash first or a shorter word`;
    }
    const power = o.power ?? this.power;
    const d = powerDef(power);
    const cell = h / 7;
    const width = Math.max(d.minW, Math.min(d.maxW, Math.min(this.width, cell * 1.1)));
    const g = this.groupSeq++;
    for (const s of w.strokes) this.queue.push(makeStroke(s, power, width, this.speed, g, w.text));
    this.dirty = true;
    return `${d.icon} "${w.text}" in ${d.label}: ${w.strokes.length} strokes, letters ${Math.round(h)} m tall, ${Math.round(len)} m`;
  }

  undo(): string {
    if (!this.queue.length) return 'nothing to undo';
    const g = this.queue[this.queue.length - 1].group;
    let n = 0;
    while (this.queue.length && this.queue[this.queue.length - 1].group === g) {
      this.queue.pop();
      n++;
    }
    this.dirty = true;
    return n > 1 ? `undone (${n} strokes)` : 'undone';
  }

  clear(): string {
    const n = this.queue.length;
    this.queue.length = 0;
    this.dirty = true;
    return n ? `cleared ${n} queued strokes` : 'nothing queued';
  }

  stop(): string {
    let n = 0;
    for (const b of this.batches)
      for (const r of b.runners)
        if (r.state < 3) {
          if (r.state > 0) IMPLS[r.power].end?.(r, this);
          r.state = 3;
          r.next = Infinity;
          n++;
        }
    this.batches.length = 0;
    this.dirty = true;
    this.releaseSlow();
    return n ? `stopped ${n} fronts` : 'nothing running';
  }

  unleash(o: { sync?: boolean } = {}): string {
    if (!this.queue.length) return 'error: draw a stroke first (or wrath line / ahead / ring / word)';
    const sync = o.sync ?? this.save.data.sync;
    const b: Batch = {
      id: ++this.batchSeq, t: 0, runners: [], riftSeg: this.phone ? WRATH.riftSegPhone : WRATH.riftSeg, mods: 0, fire: false, slow: false,
      minX: Infinity, maxX: -Infinity, minZ: Infinity, maxZ: -Infinity, clock0: this.clock, doneAt: -1, rift: false,
    };
    let riftLen = 0;
    let total = 0;
    const powers = new Set<string>();
    for (const s of this.queue) {
      if (s.power === 'rift') {
        riftLen += s.len;
        b.rift = true;
      }
      if (s.power === 'fire') b.fire = true;
      total += s.len;
      powers.add(s.power);
      for (let i = 0; i < s.n; i++) {
        const x = s.pts[i * 2];
        const z = s.pts[i * 2 + 1];
        if (x < b.minX) b.minX = x;
        if (x > b.maxX) b.maxX = x;
        if (z < b.minZ) b.minZ = z;
        if (z > b.maxZ) b.maxZ = z;
      }
    }
    b.riftSeg = Math.max(b.riftSeg, riftLen / Math.max(1, WRATH.maxMods));
    // delays: groups in draw order (stagger, or together with sync); a word's strokes chain letter by letter
    let groupStart = 0;
    let prevGroup = -1;
    let chain = 0;
    for (const s of this.queue) {
      if (s.group !== prevGroup) {
        if (prevGroup >= 0 && !sync) groupStart += WRATH.stagger;
        chain = groupStart;
        prevGroup = s.group;
      }
      s.delay = chain;
      if (s.word) chain += Math.max(0.12, (s.len / Math.max(1, s.speed)) * 0.5);
      b.runners.push({
        st: s, batch: b, state: 0, s: 0, next: 0, k: 0, hint: 0, evHint: 0, power: s.power, id: 0, lastBolt: -1e9, headT: -1e9, px: NaN, pz: NaN, endT: 0,
      });
    }
    this.batches.push(b);
    const n = this.queue.length;
    this.queue.length = 0;
    this.dirty = true;
    this.stats.unleashed++;
    this.ctx.events.emit('wrath.unleash', { strokes: n, length: total, powers: [...powers].join(',') });
    // the director: something big starts at the first stroke
    const f = b.runners[0].st;
    _p.set(f.pts[0] - this.ctx.origin.offset.x, 0, f.pts[1] - this.ctx.origin.offset.z);
    _p.y = this.ground(_p.x, _p.z);
    this.ctx.events.emit('bigMoment', { position: _p, score: 1.1, kind: `wrath.${f.power}`, radius: Math.max(60, f.width * 3) });
    if (this.brush.isOpen) this.brush.close();
    const names = [...powers].map((p) => powerDef(p as PowerId).label).join(' + ');
    return `⚡ unleashed ${n} stroke${n > 1 ? 's' : ''} · ${names} · ${Math.round(total)} m${sync ? ' (sync)' : ''}`;
  }

  // ───────────────────────────── host helpers (powers) ─────────────────────────────
  ground(x: number, z: number): number {
    const g = this.ctx.world.groundHeightAt(x, z);
    return Number.isFinite(g) ? g : 0;
  }

  flat(ax: number, az: number): boolean {
    const c = CONFIG.world.cityBounds;
    const a = CONFIG.world.airportBounds;
    return (ax >= c.minX && ax <= c.maxX && az >= c.minZ && az <= c.maxZ) || (ax >= a.minX && ax <= a.maxX && az >= a.minZ && az <= a.maxZ);
  }

  contact(r: Runner, p: THREE.Vector3): void {
    if (r.batch.slow || WRATH.slowmo >= 1) return;
    if (r.power !== 'rift' && r.power !== 'force') return;
    const me = this.ctx.control.handoff(this.ho).position;
    const d = Math.sqrt((me.x - p.x) ** 2 + (me.z - p.z) ** 2);
    if (d > WRATH.slowmoR + r.st.width * 0.5) return;
    r.batch.slow = true;
    this.ctx.game.holdTimeScale('wrath', WRATH.slowmo);
    this.slowT = WRATH.slowmoS;
  }

  private releaseSlow(): void {
    if (this.slowT > 0) {
      this.slowT = 0;
      this.ctx.game.holdTimeScale('wrath', null);
    }
  }

  quake(p: THREE.Vector3, k: number): void {
    const c = this.ctx.engine.camera.position;
    const d = Math.sqrt((c.x - p.x) ** 2 + (c.z - p.z) ** 2);
    const f = Math.max(0, 1 - d / 700);
    if (f > 0.02) this.ctx.cameraRig.shake(k * f, 0.55);
  }

  sound(kind: 'rumble' | 'whoosh' | 'crackle' | 'thud', p: THREE.Vector3, k: number): void {
    this.snd.play(kind, p, k);
  }

  cameraYaw(): number {
    this.ctx.engine.camera.getWorldDirection(_t);
    return Math.atan2(_t.x, _t.z);
  }

  /** The player's pose (LOCAL position, heading yaw from the velocity when moving). */
  me(): { x: number; y: number; z: number; yaw: number } {
    const h = this.ctx.control.handoff(this.ho);
    const v = h.velocity;
    const yaw = v.x * v.x + v.z * v.z > 4 ? Math.atan2(v.x, v.z) : h.yaw;
    return { x: h.position.x, y: h.position.y, z: h.position.z, yaw };
  }

  // ───────────────────────────── frame ─────────────────────────────
  update(dt: number): void {
    this.clock += dt;
    const off = this.ctx.origin.offset;
    for (let bi = this.batches.length - 1; bi >= 0; bi--) {
      const b = this.batches[bi];
      b.t += dt;
      let live = 0;
      for (const r of b.runners) {
        if (r.state < 3) this.step(r, dt, off);
        if (r.state < 3) live++;
      }
      if (live === 0) {
        if (b.doneAt < 0) {
          // just finished: the Signature, then the scar cools
          b.doneAt = this.clock;
          if (this.save.data.sign && WRATH.signS > 0) this.sign.start(b, this.ctx.game.mode as string);
        } else if (this.clock - b.doneAt > WRATH.scarS * (b.rift ? 4 : 1)) {
          this.batches.splice(bi, 1);
          this.dirty = true;
        }
      }
    }
  }

  private step(r: Runner, dt: number, off: THREE.Vector3): void {
    const st = r.st;
    const impl = IMPLS[r.power];
    if (r.state === 0) {
      if (r.batch.t < st.delay) return;
      r.state = 1;
      evalAt(st, 0, _p, _t, 0);
      this.local(_p, off);
      impl.start?.(r, this, _p, _t);
      if ((r.state as number) === 3) return;
    }
    const cur = IMPLS[r.power]; // start() may swap the power (tornado → force)
    if (r.state === 1) {
      const waiting = cur.wait?.(r, this) ?? false;
      if ((r.state as number) === 3) return;
      if (!waiting) r.s = Math.min(st.len, r.s + st.speed * dt);
      const lead = cur.lead?.(r, this) ?? 0;
      let guard = 0;
      while (r.next <= r.s + lead + 1e-6 && guard++ < 48) {
        r.evHint = evalAt(st, r.next, _p, _t, r.evHint);
        this.local(_p, off);
        const last = r.next >= st.len - 1e-6;
        const eta = (r.next - r.s) / Math.max(1, st.speed);
        cur.at(r, this, _p, _t, last, eta);
        r.k++;
        this.stats.events++;
        r.next = last ? Infinity : Math.min(st.len, r.next + Math.max(1, cur.spacing(r, this)));
      }
      r.hint = evalAt(st, r.s, _h, _ht, r.hint);
      this.local(_h, off);
      cur.head?.(r, this, _h, _ht, dt);
      if (r.s >= st.len && r.next === Infinity) r.state = 2;
    }
    if (r.state === 2) {
      if (!(cur.wait?.(r, this) ?? false) || (r.state as number) === 3) {
        cur.end?.(r, this);
        r.state = 3;
      }
    }
  }

  private local(p: THREE.Vector3, off: THREE.Vector3): void {
    p.x -= off.x;
    p.z -= off.z;
    p.y = this.ground(p.x, p.z);
  }

  /** Every frame, every state: the brush, the ribbon, the slow-mo timer, the Signature. */
  uiUpdate(realDt: number): void {
    this.time += realDt;
    if (this.ctx.input.pressed('wrath.toggle')) {
      if (this.brush.isOpen) this.brush.close();
      else {
        const r = this.brush.open();
        if (r.startsWith('error')) this.ctx.events.emit('toast', { text: r.replace(/^error: /, ''), ms: 1600 });
      }
    }
    this.brush.uiUpdate(realDt);
    if (this.slowT > 0) {
      this.slowT -= realDt;
      if (this.slowT <= 0) this.releaseSlow();
    }
    this.sign.uiUpdate(realDt);
    if (this.dirty) this.rebuild();
    this.preview.tick(this.clock, this.time);
  }

  markDirty(): void {
    this.dirty = true;
  }

  private rebuild(): void {
    this.dirty = false;
    const list = this.ribbon;
    list.length = 0;
    for (const b of this.batches) for (const r of b.runners) list.push({ st: r.st, t0: b.clock0 + r.st.delay, drop: this.dropOf(r.st) });
    for (const s of this.queue) list.push({ st: s, t0: 1e7, drop: this.dropOf(s) });
    if (this.drawing) list.push({ st: this.drawing, t0: 1e7, live: true });
    this.preview.rebuild(list);
  }

  /** Rift scars sink to the trench floor (W06 cut on open ground; D04 bowls in flat zones are shallower). */
  private dropOf(s: Stroke): number {
    if (s.power !== 'rift') return 0;
    const d = WRATH.riftDepthMin + (WRATH.riftDepthMax - WRATH.riftDepthMin) * Math.max(0, Math.min(1, (s.width - 6) / 54));
    return this.flat(s.pts[0], s.pts[1]) ? d * 0.3 : d * 0.85;
  }

  json(): Record<string, unknown> {
    let head: [number, number] | null = null;
    for (const b of this.batches)
      for (const r of b.runners)
        if (r.state > 0 && r.state < 3 && !head) head = [Math.round(r.s), Math.round(r.st.len)];
    return {
      open: this.brush.isOpen,
      power: this.power,
      width: this.width,
      speed: this.speed,
      strokes: this.queue.length,
      queuedM: Math.round(this.queuedLength()),
      running: this.running,
      front: head,
      unleashed: this.stats.unleashed,
      events: this.stats.events,
      sign: this.save.data.sign,
      auto: this.save.data.auto,
      sync: this.save.data.sync,
    };
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    if (this.brush.isOpen) this.brush.close();
    this.stop();
    this.sign.stop();
    this.brush.dispose();
    this.preview.dispose();
    this.ctx.tasks.cancel('wrath');
  }
}
