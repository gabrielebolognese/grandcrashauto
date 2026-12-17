import * as THREE from 'three';
import { G, groups } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import type { CameraOverride, CameraOverridePose, GameContext, MapStrokeOverlay } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { POWER_ACTION } from '../god/GodMenu';
import { playerBody } from '../god-strings/Ends';
import { simplify } from '../god-wrath/Stroke';
import { VC } from './config';
import { Debris } from './Debris';
import { Fall } from './Fall';
import { ActorFall, RimSlabs, ScatterHider } from './Extras';
import { VOID_HOOK } from './hook';
import { glowMaterial, starsMaterial, strataMaterial } from './Looks';
import { Mouth, Shaft, sharedRing } from './Shaft';
import { capsule, packVoids, sdfAll, voidAt, VoidShape } from './Shapes';
import { VoidSound } from './Sound';
import { warmMaterials } from '../../core/warm';

export const RUB_ACTION = 'void.rub';

/** Every player mode but the editor (its Delete = editor.delete). */
export const VOID_MODES = [
  'car', 'plane', 'foot', 'hero', 'heli', 'ship', 'bike', 'free', 'godhand', 'train', 'sub', 'airship', 'paraglider', 'mole',
  'ball', 'roller', 'pod', 'machine', 'crane', 'colossus', 'halcyon', 'gyre', 'breaker', 'saw', 'flak', 'circus',
  'gantry', 'yardcrane',
] as const;

export interface VoidInfo {
  id: number;
  ax: number;
  az: number;
  r: number;
  prims: number;
  swallowed: number;
  falling: number;
  hungry: boolean;
  state: string;
}

export interface VoidApi {
  /** Brush width (m): a tap = a hole of this diameter, a rub = a stripe this wide. */
  width: number;
  /** New voids eat (and every live one while on). */
  hungry: boolean;
  skyReturn: boolean;
  /** A hole (ABSOLUTE centre, radius m). */
  hole(ax: number, az: number, r: number): string;
  /** A void along a polyline (ABSOLUTE [x0, z0, x1, z1, …]), width m. */
  line(points: readonly number[], width: number): string;
  /** One rub step at an ABSOLUTE point (adds to the void being rubbed, or starts one). */
  rub(ax: number, az: number, width: number): string;
  /** End the current rub. */
  rubEnd(): void;
  heal(id: number | 'nearest' | 'all'): string;
  setHungry(on: boolean): string;
  setSkyReturn(on: boolean): string;
  setWidth(w: number): string;
  /** Inside an open void (ABSOLUTE)? */
  inside(ax: number, az: number): boolean;
  voids(): VoidInfo[];
  /** Phone: arm the 🕳 hold-to-rub button. */
  arm(on?: boolean): string;
  readonly armed: boolean;
  /** The crosshair ground point (ABSOLUTE) into out; false = nothing under it. */
  aimAbs(out: THREE.Vector3): boolean;
  /** Your position (ABSOLUTE) and heading (unit x/z). */
  meAbs(out: THREE.Vector3): THREE.Vector3;
  heading(out: THREE.Vector3): THREE.Vector3;
  json(): unknown;
}

const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _d = new THREE.Vector3();
const _q = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _tt = new THREE.Vector3();
const _up = new THREE.Vector3(0, 1, 0);
const AIM = groups(G.ALL, G.WORLD);

interface LotLike {
  id: number;
  ax: number;
  az: number;
  y: number;
  w: number;
  d: number;
  cos: number;
  sin: number;
  top: number;
  ruined: boolean;
  set: { name: string };
  live?: { collapsing?: boolean } | null;
}

/** A scripted straight rub (command `void rub ahead …`). */
interface RubJob {
  x: number;
  z: number;
  dx: number;
  dz: number;
  len: number;
  s: number;
  w: number;
}

export class VoidSystem implements FeatureSystem, VoidApi {
  readonly name = 'void';
  readonly list: VoidShape[] = [];
  private readonly shafts = new Map<number, Shaft>();
  private readonly mouths = new Map<number, Mouth>();
  private readonly overlays = new Map<number, { o: MapStrokeOverlay; off: () => void }>();
  readonly fall: Fall;
  /** N16-b: the walker / heroes fall in too; scatter inside hides; slabs on the lip. */
  private readonly actor: ActorFall;
  private readonly hider: ScatterHider;
  private readonly slabs: RimSlabs;
  private sheet: HTMLDivElement | null = null;
  private debris: Debris | null = null;
  private readonly sound: VoidSound;
  private readonly phone: boolean;
  width = VC.width;
  private hungryOn = false;
  private time = 0;
  private scanT = 0;
  private knockT = 0;
  private staticsT = 0;
  private buildT = 0;
  private buildCursor = 0;
  private packDirty = true;
  private knockCursor = 0;
  private overlayT = 0;
  private readonly offs: (() => void)[] = [];
  // input
  private keyDown = false;
  private padDown = false;
  private touchDown = false;
  private armedOn = false;
  private rubVoid: VoidShape | null = null;
  private lastX = NaN;
  private lastZ = NaN;
  private padDpad = [false, false, false, false];
  private readonly onWheel = (e: WheelEvent) => this.wheel(e);
  private job: RubJob | null = null;
  // look
  private preview: THREE.Mesh | null = null;
  private chip: HTMLDivElement | null = null;
  private chipSig = '';
  private warn: HTMLDivElement | null = null;
  private warnA = 0;
  private perfBuild = -1;
  private perfScan = -1;
  // statics
  private lots: LotLike[] | null = null;
  private lotsT = -99;
  private readonly done = new Set<string>();
  // director
  private momentT = -99;
  private capMsgT = -99;

  constructor(readonly ctx: GameContext) {
    this.phone = typeof window !== 'undefined' && !!window.matchMedia?.('(pointer: coarse)').matches;
    this.sound = new VoidSound(ctx);
    this.fall = new Fall(ctx, {
      swallowed: (v, player, at, mass) => this.onSwallowed(v, player, at, mass),
      returned: (v, player, at) => this.onReturned(v, player, at),
      popped: (at) => {
        try {
          ctx.fx.dust(at, 1.2, 0x9a8a78);
        } catch {
          /* fx */
        }
        this.sound.pop(this.near(at));
      },
    });
    this.actor = new ActorFall(ctx, {
      swallowed: (v, at) => this.onSwallowed(v, true, at, 90),
      returned: (v, at) => this.onReturned(v, true, at),
    });
    this.hider = new ScatterHider(ctx);
    this.slabs = new RimSlabs(ctx);
    if (!this.phone && VC.trails) this.debris = new Debris(ctx, { crumble: (at) => this.onCrumble(at) });
    ctx.input.registerAction(RUB_ACTION, {
      label: 'The Void: hold = rub out the ground at the crosshair, tap = a hole (wheel = width, Shift = heal nearest, Ctrl = hungry)',
      keys: ['Delete'],
      modes: VOID_MODES,
      kind: 'hold',
    });
    ctx.ui.addButton({
      id: 'void.rub',
      slot: 'fire',
      label: 'RUB',
      icon: '🕳',
      modes: 'all',
      priority: 22,
      touchOnly: true,
      visible: () => this.armedOn,
      onHold: (down) => {
        this.touchDown = down;
      },
    });
  }

  init(): void {
    const ctx = this.ctx;
    this.perfBuild = ctx.perf?.id?.('void.shaft') ?? -1;
    VOID_HOOK.worldBit = G.WORLD;
    this.perfScan = ctx.perf?.id?.('void.scan') ?? -1;
    const ev = ctx.events;
    this.offs.push(
      ev.on('originShift', (e) => {
        this.packDirty = true;
        this.debris?.shift(e.delta.x, e.delta.z);
      }),
      ev.on('physicsBudget.cleanup', () => this.clearAll()),
      ev.on('carReset', () => this.onCarReset()),
    );
    window.addEventListener('wheel', this.onWheel, { capture: true, passive: false });
    VOID_HOOK.insideLocal = (x, z) => {
      const o = this.ctx.origin.offset;
      return voidAt(this.list, x + o.x, z + o.z, 0) !== null;
    };
    this.debris?.init();
    // the preview ring + materials warmed (they appear later)
    const ring = new THREE.Mesh(sharedRing(), glowMaterial());
    ring.name = 'void.preview';
    ring.visible = false;
    ring.renderOrder = 3;
    ring.userData.owner = 'void';
    ring.userData.noOriginShift = true;
    ctx.engine.scene.add(ring);
    this.preview = ring;
    try {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(9), 3));
      g.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(9), 3));
      g.setAttribute('aWall', new THREE.BufferAttribute(new Float32Array(6), 2));
      warmMaterials(ctx, [{ material: strataMaterial(), geometry: g }, { material: starsMaterial() }, { material: glowMaterial() }]);
    } catch (err) {
      reportError('[void] warm', err);
    }
  }

  // ─────────────────────────────── API ───────────────────────────────
  get hungry(): boolean {
    return this.hungryOn;
  }
  set hungry(v: boolean) {
    this.setHungry(v);
  }
  get skyReturn(): boolean {
    return VC.skyReturn;
  }
  set skyReturn(v: boolean) {
    VC.skyReturn = v;
  }
  get armed(): boolean {
    return this.armedOn;
  }

  private used(): void {
    this.ctx.features.god?.usePower?.('void');
  }

  toast(r: string): void {
    if (!r) return;
    this.ctx.events.emit('toast', { text: r.startsWith('error: ') ? r.slice(7) : r, ms: 2000 });
  }

  private maxVoids(): number {
    return this.phone ? VC.maxVoidsPhone : VC.maxVoids;
  }
  private maxPrims(): number {
    return Math.min(256, this.phone ? VC.maxPrimsPhone : VC.maxPrims);
  }
  private primCount(): number {
    let n = 0;
    for (const v of this.list) n += v.prims.length;
    return n;
  }

  /** A new void (the oldest heals when over the cap). */
  private open(x0: number, z0: number): VoidShape | null {
    let live = 0;
    for (const v of this.list) if (v.state === 'open') live++;
    if (live >= this.maxVoids()) {
      const old = this.list.find((v) => v.state === 'open');
      if (old) this.healVoid(old);
    }
    if (this.list.length >= 16) {
      // the healing ones still count toward the shader's 16: drop the most-healed one now
      const h = this.list.find((v) => v.state === 'healing');
      if (h) this.removeVoid(h);
      else return null;
    }
    const v = new VoidShape(x0, z0);
    v.hungry = this.hungryOn;
    this.list.push(v);
    this.shafts.set(v.id, new Shaft(this.ctx, v));
    this.addOverlay(v);
    this.used();
    return v;
  }

  private roomFor(n: number): boolean {
    if (this.primCount() + n <= this.maxPrims()) return true;
    if (this.time - this.capMsgT > 3) {
      this.capMsgT = this.time;
      this.toast('The Void is full: heal one (Shift+Delete) or Heal all');
    }
    return false;
  }

  hole(ax: number, az: number, r: number): string {
    if (!Number.isFinite(ax) || !Number.isFinite(az)) return 'error: void hole needs a point';
    r = Math.max(2, Math.min(400, r));
    if (!this.roomFor(1)) return 'error: too many voids (void heal all)';
    const v = this.open(ax, az);
    if (!v) return 'error: too many voids';
    v.add(ax, az, ax, az, r, 0);
    this.sound.unmake(r / 80);
    return `🕳 void #${v.id}: a ${Math.round(r * 2)} m hole at ${Math.round(ax)} ${Math.round(az)}`;
  }

  line(points: readonly number[], width: number): string {
    if (points.length < 4) return 'error: void line needs two points';
    const r = Math.max(2, Math.min(200, width * 0.5));
    let p = simplify(points, 2);
    let eps = 2;
    const room = Math.max(1, Math.min(VC.primsPerVoid, this.maxPrims() - this.primCount()));
    while (p.length / 2 - 1 > room && eps < 2000) {
      eps *= 1.6;
      p = simplify(points, eps);
    }
    const segs = Math.max(1, p.length / 2 - 1);
    if (!this.roomFor(segs)) return 'error: too many voids (void heal all)';
    const v = this.open(p[0], p[1]);
    if (!v) return 'error: too many voids';
    let len = 0;
    for (let i = 0; i + 3 < p.length; i += 2) {
      v.add(p[i], p[i + 1], p[i + 2], p[i + 3], r, 0);
      len += Math.sqrt((p[i + 2] - p[i]) ** 2 + (p[i + 3] - p[i + 1]) ** 2);
    }
    if (p.length === 2) v.add(p[0], p[1], p[0], p[1], r, 0);
    this.sound.unmake(Math.min(1, len / 300));
    return `🕳 void #${v.id}: a ${Math.round(r * 2)} m wide cut, ${Math.round(len)} m long`;
  }

  rub(ax: number, az: number, width: number): string {
    const r = Math.max(2, width * 0.5);
    let v = this.rubVoid;
    if (v && (!this.list.includes(v) || v.state !== 'open')) v = this.rubVoid = null;
    if (!v) {
      if (!this.roomFor(1)) return 'error: the Void is full';
      v = this.open(ax, az);
      if (!v) return 'error: too many voids';
      v.rubbing = true;
      v.add(ax, az, ax, az, r, 0);
      this.rubVoid = v;
      this.lastX = ax;
      this.lastZ = az;
      this.sound.unmake(r / 80);
      return `🕳 rubbing void #${v.id}`;
    }
    const dx = ax - this.lastX, dz = az - this.lastZ;
    if (dx * dx + dz * dz < VC.rubStep * VC.rubStep) return '';
    if (!this.roomFor(1)) return 'error: the Void is full';
    if (v.prims.length >= VC.primsPerVoid) {
      // a fresh void carries on from here (the walls of both skip each other's insides)
      v.rubbing = false;
      const n = this.open(this.lastX, this.lastZ);
      if (!n) return 'error: too many voids';
      n.rubbing = true;
      this.rubVoid = v = n;
    }
    v.add(this.lastX, this.lastZ, ax, az, r, 0);
    this.lastX = ax;
    this.lastZ = az;
    this.sound.unmake(0.2);
    return '';
  }

  /**
   * N16-b · bookmarks / G06 layouts: one `void load [hungry] ax:az:bx:bz:r …` line per open void (ABSOLUTE, 0.1 m),
   * '' when there is none.
   */
  bookmarkLines(): string {
    const out: string[] = [];
    const f = (x: number) => String(Math.round(x * 10) / 10);
    for (const v of this.list) {
      if (v.state !== 'open' || !v.prims.length) continue;
      let line = `void load${v.hungry ? ' hungry' : ''}`;
      for (const p of v.prims) line += ` ${f(p.ax)}:${f(p.az)}:${f(p.bx)}:${f(p.bz)}:${f(p.r)}`;
      out.push(line);
    }
    return out.join('\n');
  }

  /** `void load [hungry] ax:az:bx:bz:r …`: a void from its exact capsules (they open from their axes, as when rubbed). */
  load(words: readonly string[]): string {
    let hungry = false;
    const prims: number[] = [];
    for (const w of words) {
      if (w === 'hungry') {
        hungry = true;
        continue;
      }
      const n = w.split(':').map(Number);
      if (n.length !== 5 || n.some((x) => !Number.isFinite(x)) || !(n[4] > 0)) return `error: void load: bad capsule "${w}" (ax:az:bx:bz:r)`;
      prims.push(n[0], n[1], n[2], n[3], Math.max(2, Math.min(400, n[4])));
    }
    const count = Math.min(VC.primsPerVoid, prims.length / 5);
    if (!count) return 'error: void load [hungry] ax:az:bx:bz:r …';
    if (!this.roomFor(count)) return 'error: too many voids (void heal all)';
    const v = this.open(prims[0], prims[1]);
    if (!v) return 'error: too many voids';
    for (let i = 0; i < count; i++) v.add(prims[i * 5], prims[i * 5 + 1], prims[i * 5 + 2], prims[i * 5 + 3], prims[i * 5 + 4], 0);
    if (hungry) v.hungry = true;
    this.sound.unmake(Math.min(1, v.extent / 150));
    return `🕳 void #${v.id} restored (${count} capsule${count === 1 ? '' : 's'}${hungry ? ', hungry' : ''})`;
  }

  rubEnd(): void {
    if (this.rubVoid) this.rubVoid.rubbing = false;
    this.rubVoid = null;
  }

  heal(id: number | 'nearest' | 'all'): string {
    if (!this.list.length) return 'no void to heal';
    if (id === 'all') {
      let n = 0;
      for (const v of this.list) if (v.state === 'open') this.healVoid(v), n++;
      this.sound.heal();
      return `🌱 healing ${n} void${n === 1 ? '' : 's'}: the ground grows back from the rims`;
    }
    let v: VoidShape | null = null;
    if (id === 'nearest') {
      const me = this.meAbs(_a);
      let bd = Infinity;
      for (const s of this.list) {
        if (s.state !== 'open') continue;
        const d = s.sdf(me.x, me.z);
        if (d < bd) {
          bd = d;
          v = s;
        }
      }
    } else v = this.list.find((s) => s.id === id) ?? null;
    if (!v) return `error: no void ${id}`;
    if (v.state !== 'open') return `void #${v.id} is already healing`;
    this.healVoid(v);
    this.sound.heal();
    return `🩹 healing void #${v.id} (3 s)`;
  }

  private healVoid(v: VoidShape): void {
    v.state = 'healing';
    v.hungry = false;
    v.fingers.length = 0;
    v.healRate = Math.max(2, v.maxCur() / Math.max(0.3, VC.healSeconds));
    v.glow = 1;
    if (this.rubVoid === v) this.rubEnd();
  }

  private removeVoid(v: VoidShape): void {
    const i = this.list.indexOf(v);
    if (i >= 0) this.list.splice(i, 1);
    this.shafts.get(v.id)?.dispose();
    this.shafts.delete(v.id);
    this.mouths.get(v.id)?.dispose();
    this.mouths.delete(v.id);
    this.hider.release(v.id);
    const ov = this.overlays.get(v.id);
    if (ov) ov.off();
    this.overlays.delete(v.id);
    if (this.rubVoid === v) this.rubEnd();
    this.packDirty = true;
    for (const s of this.list) if (overlaps(s, v)) s.dirtyMesh = true;
  }

  /** Everything gone now (cleanup, unload). */
  clearAll(): void {
    this.fall.releaseAll();
    while (this.list.length) this.removeVoid(this.list[this.list.length - 1]);
    this.job = null;
    this.done.clear();
    this.debris?.clear();
    packVoids(this.list, 0, 0);
    VOID_HOOK.n = 0;
  }

  setHungry(on: boolean): string {
    this.hungryOn = on;
    for (const v of this.list) {
      if (v.state !== 'open') continue;
      v.hungry = on;
      if (!on) v.fingers.length = 0;
    }
    if (on) this.used();
    return on ? '🍽 the Void is HUNGRY: every rim eats outward (outrun it)' : '🍽 the Void stops eating';
  }

  setSkyReturn(on: boolean): string {
    VC.skyReturn = on;
    return on ? '🌌 Sky return ON: what falls in rains out of the sky' : '🌌 Sky return OFF: what falls in is gone';
  }

  setWidth(w: number): string {
    if (!Number.isFinite(w) || w <= 0) return 'error: width in metres';
    this.width = Math.max(4, Math.min(400, w));
    this.used();
    return `🕳 brush ${Math.round(this.width)} m`;
  }

  inside(ax: number, az: number): boolean {
    return voidAt(this.list, ax, az, 0) !== null;
  }

  voids(): VoidInfo[] {
    return this.list.map((v) => ({
      id: v.id,
      ax: Math.round(v.cx),
      az: Math.round(v.cz),
      r: Math.round(v.extent),
      prims: v.prims.length,
      swallowed: v.swallowed,
      falling: this.fall.count(v.id),
      hungry: v.hungry,
      state: v.state,
    }));
  }

  arm(on?: boolean): string {
    this.armedOn = on ?? !this.armedOn;
    if (this.armedOn) this.used();
    if (!this.armedOn) {
      this.touchDown = false;
      this.rubEnd();
    }
    return this.armedOn ? '🕳 Void armed: hold 🕳 to rub out the ground at the screen centre' : '🕳 Void disarmed';
  }

  // ─────────────────────────────── aim ───────────────────────────────
  aimAbs(out: THREE.Vector3): boolean {
    const ctx = this.ctx;
    const cam = ctx.engine.camera;
    cam.getWorldPosition(_a);
    cam.getWorldDirection(_d);
    let hit = false;
    try {
      const h = ctx.physics.raycast(_a, _d, VC.aimRange, AIM, playerBody(ctx) ?? undefined);
      if (h) {
        out.copy(_a).addScaledVector(_d, h.toi);
        hit = true;
      }
    } catch {
      /* no physics */
    }
    if (!hit && _d.y < -0.02) {
      // far ground without colliders: march the height field
      let t = 0;
      for (let i = 0; i < 90 && t < VC.aimRange; i++) {
        t += 4 + t * 0.04;
        _b.copy(_a).addScaledVector(_d, t);
        const g = this.ground(_b.x, _b.z);
        if (_b.y <= g) {
          out.set(_b.x, g, _b.z);
          hit = true;
          break;
        }
      }
    }
    if (!hit) return false;
    const o = ctx.origin.offset;
    out.x += o.x;
    out.z += o.z;
    return true;
  }

  meAbs(out: THREE.Vector3): THREE.Vector3 {
    const b = playerBody(this.ctx);
    if (b) {
      const t = b.translation(_tt);
      out.set(t.x, t.y, t.z);
    } else this.ctx.engine.camera.getWorldPosition(out);
    const o = this.ctx.origin.offset;
    out.x += o.x;
    out.z += o.z;
    return out;
  }

  heading(out: THREE.Vector3): THREE.Vector3 {
    const ctx = this.ctx;
    ctx.engine.camera.getWorldDirection(out);
    try {
      const f = ctx.vehicle.state?.forward;
      if (ctx.game.mode === 'car' && f && f.lengthSq() > 1e-6) out.copy(f);
    } catch {
      /* no car */
    }
    out.y = 0;
    if (out.lengthSq() < 1e-6) out.set(0, 0, 1);
    return out.normalize();
  }

  /** Ground height at a LOCAL x/z (0 when unknown). */
  ground(x: number, z: number): number {
    try {
      const g = this.ctx.world.groundHeightAt(x, z);
      return Number.isFinite(g) ? g : 0;
    } catch {
      return 0;
    }
  }
  private readonly groundFn = (x: number, z: number) => this.ground(x, z);

  /** 0..1 loudness by distance from the camera (LOCAL point). */
  private near(p: THREE.Vector3): number {
    const c = this.ctx.engine.camera.position;
    const d = Math.sqrt((p.x - c.x) ** 2 + (p.y - c.y) ** 2 + (p.z - c.z) ** 2);
    return Math.max(0, 1 - d / 900);
  }

  /** A scripted straight rub from (x, z) ABSOLUTE along (dx, dz) for len m at 40 m/s. */
  rubJob(x: number, z: number, dx: number, dz: number, len: number, w: number): string {
    this.rubEnd();
    this.job = { x, z, dx, dz, len, s: 0, w };
    return this.rub(x, z, w) || `🕳 rubbing a ${Math.round(len)} m stripe`;
  }

  // ─────────────────────────────── input ───────────────────────────────
  private wheel(e: WheelEvent): void {
    if (!this.ctx.input.isKeyDown('Delete')) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    this.stepWidth(e.deltaY < 0 ? 1 : -1);
  }

  private stepWidth(d: number): void {
    const ws = VC.widths;
    let i = 0;
    let bd = Infinity;
    for (let k = 0; k < ws.length; k++) {
      const dd = Math.abs(ws[k] - this.width);
      if (dd < bd) {
        bd = dd;
        i = k;
      }
    }
    i = Math.max(0, Math.min(ws.length - 1, i + d));
    this.toast(this.setWidth(ws[i]));
  }

  private input(): void {
    const ctx = this.ctx;
    const inp = ctx.input;
    if (inp.pressed(RUB_ACTION)) {
      const shift = inp.isKeyDown('ShiftLeft') || inp.isKeyDown('ShiftRight');
      const ctrl = inp.isKeyDown('ControlLeft') || inp.isKeyDown('ControlRight');
      if (shift) this.toast(this.heal('nearest'));
      else if (ctrl) this.toast(this.setHungry(!this.hungryOn));
      else if (!this.skyroadAimed()) this.keyDown = true;
    }
    if (this.keyDown && !inp.held(RUB_ACTION)) {
      this.keyDown = false;
      this.rubEnd();
    }
    // pad: View + RB while the Void is the god power used last; D-pad while it is held
    const g = ctx.features.god;
    const mine = !!g && g.power === 'void';
    const held = mine && inp.held(POWER_ACTION);
    if (held) {
      this.padDown = true;
      this.pollDpad();
    } else if (this.padDown) {
      this.padDown = false;
      this.rubEnd();
    }
    if (this.touchDown && !this.armedOn) this.touchDown = false;
    const rubbing = this.keyDown || this.padDown || this.touchDown;
    if (rubbing) {
      if (this.aimAbs(_q)) {
        const r = this.rub(_q.x, _q.z, this.width);
        if (r.startsWith('error')) this.toast(r);
      }
    } else if (this.rubVoid && !this.job) this.rubEnd();
  }

  /** Raw D-pad edges while the POWER chord is held: ↑/↓ width, ← heal nearest, → hungry. */
  private pollDpad(): void {
    let pad: Gamepad | null = null;
    try {
      const pads = navigator.getGamepads?.() ?? [];
      for (const p of pads) if (p && p.connected) {
        pad = p;
        break;
      }
    } catch {
      return;
    }
    if (!pad) return;
    for (let k = 0; k < 4; k++) {
      const down = !!pad.buttons[12 + k]?.pressed;
      if (down && !this.padDpad[k]) {
        if (k === 0) this.stepWidth(1);
        else if (k === 1) this.stepWidth(-1);
        else if (k === 2) this.toast(this.heal('nearest'));
        else this.toast(this.setHungry(!this.hungryOn));
      }
      this.padDpad[k] = down;
    }
  }

  /** My own Sky roads (T2-N15) also use Delete on a road you aim at: that one wins. */
  private skyroadAimed(): boolean {
    const sr = this.ctx.features.skyroads as unknown as { aimed?: () => unknown; list?: unknown[] } | undefined;
    try {
      return !!sr && Array.isArray(sr.list) && sr.list.length > 0 && typeof sr.aimed === 'function' && !!sr.aimed();
    } catch {
      return false;
    }
  }

  // ─────────────────────────────── frame ───────────────────────────────
  update(dt: number): void {
    const ctx = this.ctx;
    this.time += dt;
    this.input();
    this.runJob(dt);
    const o = ctx.origin.offset;
    // animate radii: open outward, heal inward, eat
    for (let i = this.list.length - 1; i >= 0; i--) {
      const v = this.list[i];
      v.age += dt;
      let changed = false;
      if (v.state === 'healing') {
        let any = false;
        for (const p of v.prims) {
          if (p.cur > 0) {
            p.cur = Math.max(0, p.cur - v.healRate * dt);
            changed = true;
          }
          if (p.cur > 0.01) any = true;
        }
        if (!any) {
          this.removeVoid(v);
          continue;
        }
      } else {
        for (const p of v.prims) {
          if (p.cur < p.r) {
            p.cur = Math.min(p.r, p.cur + VC.openSpeed * dt);
            changed = true;
            if (p.cur >= p.r) {
              this.blastTrees(p.ax, p.az, p.bx, p.bz, p.r);
              if (this.slabs.opened(this.list, v, p, this.time, _b)) this.onSlab(_b);
            }
          }
        }
        if (v.hungry && this.eat(v, dt)) changed = true;
      }
      const busy = changed || v.state === 'healing' || v.hungry;
      const glowTo = busy ? 1 : 0.3;
      if (Math.abs(v.glow - glowTo) > 0.01) {
        v.glow += (glowTo - v.glow) * Math.min(1, dt * 1.5);
        this.packDirty = true;
      }
      if (changed) {
        v.dirtyMesh = true;
        v.dirtyStatics = true;
        v.dirtyMap = true;
        this.packDirty = true;
        // the neighbours' walls skip this one's inside: theirs change too
        for (const w of this.list) if (w !== v && overlaps(w, v)) w.dirtyMesh = true;
      }
    }
    VOID_HOOK.n = this.list.length;
    if (this.packDirty) {
      this.packDirty = false;
      packVoids(this.list, o.x, o.z);
    }
    this.rebuild(ctx.engine.realDt);
    for (const v of this.list) this.shafts.get(v.id)?.place(o.x, o.z);
    // bodies
    this.scanT -= dt;
    if (this.scanT <= 0 && this.list.length) {
      this.scanT = 1 / Math.max(1, VC.scanHz);
      if (this.perfScan >= 0) ctx.perf.begin(this.perfScan);
      const ph = playerBody(ctx);
      const pH = ph && ctx.game.mode === 'car' ? ph.handle : NaN;
      for (const v of this.list) {
        if (v.maxCur() < 1) continue;
        if (!Number.isFinite(v.mouthY)) this.pickMouth(v);
        try {
          this.fall.scan(v, this.groundFn, pH);
        } catch (err) {
          reportError('[void] scan', err);
        }
      }
      if (this.perfScan >= 0) ctx.perf.end(this.perfScan);
    }
    this.knockT -= dt;
    if (this.knockT <= 0 && this.list.length) {
      this.knockT = 0.25;
      this.knock();
    }
    try {
      this.fall.tick(this.list, this.groundFn);
      this.actor.tick(this.list, this.groundFn);
      if (VC.scatterHide) this.hider.tick(this.list, dt, VC.scatterChunksPerFrame);
      if (this.debris) {
        this.fall.drawTrails(this.debris);
        this.debris.update(dt, this.list, this.groundFn);
      }
    } catch (err) {
      reportError('[void] fall', err);
    }
    this.staticsT -= dt;
    if (this.staticsT <= 0 && this.list.length) {
      this.staticsT = 1 / Math.max(0.5, VC.staticsPerS);
      this.statics();
    }
    this.updateMouths(dt);
    this.overlayT -= dt;
    if (this.overlayT <= 0) {
      this.overlayT = 0.5;
      for (const v of this.list) this.syncOverlay(v);
    }
  }

  uiUpdate(realDt: number): void {
    this.updatePreview();
    this.updateChip();
    this.updateWarn(realDt);
  }

  private runJob(dt: number): void {
    const j = this.job;
    if (!j) return;
    j.s = Math.min(j.len, j.s + 40 * dt);
    const r = this.rub(j.x + j.dx * j.s, j.z + j.dz * j.s, j.w);
    if (r.startsWith('error') || j.s >= j.len) {
      this.job = null;
      this.rubEnd();
    }
  }

  /** At most one shaft rebuild per frame, every void at most every rebuildS. */
  private rebuild(realDt: number): void {
    this.buildT -= realDt;
    if (this.buildT > 0 || !this.list.length) return;
    const n = this.list.length;
    for (let k = 0; k < n; k++) {
      const v = this.list[(this.buildCursor + k) % n];
      if (!v.dirtyMesh) continue;
      this.buildCursor = (this.buildCursor + k + 1) % n;
      v.dirtyMesh = false;
      const s = this.shafts.get(v.id);
      if (!s) continue;
      if (this.perfBuild >= 0) this.ctx.perf.begin(this.perfBuild);
      try {
        s.build(this.list);
      } catch (err) {
        reportError('[void] shaft', err);
      }
      if (this.perfBuild >= 0) this.ctx.perf.end(this.perfBuild);
      this.buildT = Math.max(0.02, VC.rebuildS / Math.max(1, n));
      break;
    }
  }

  // ─────────────────────────────── hungry ───────────────────────────────
  private eatT = new Map<number, number>();
  /** Fingers creep outward at hungrySpeed, following the lowest ground. True = the shape changed. */
  private eat(v: VoidShape, dt: number): boolean {
    if (v.span >= VC.maxSpan || v.prims.length >= VC.primsPerVoid) return false;
    if (!v.fingers.length) this.seedFingers(v);
    if (!v.fingers.length) return false;
    const o = this.ctx.origin.offset;
    let budget = (this.eatT.get(v.id) ?? 0) + dt * VC.hungryPrimsPerS;
    let changed = false;
    for (const f of v.fingers) {
      const p = v.prims[f.head];
      if (!p) continue;
      // wander + lean downhill ("spilled ink")
      const tw = Math.sin(v.age * 0.9 + f.seed * 7.1) * 0.7 + Math.sin(v.age * 2.3 + f.seed * 3.3) * 0.3;
      let ang = Math.atan2(f.dirZ, f.dirX) + tw * dt;
      if (((v.age * 2 + f.seed) | 0) !== (((v.age - dt) * 2 + f.seed) | 0)) {
        const hx = p.bx - o.x, hz = p.bz - o.z;
        const h0 = this.ground(hx + Math.cos(ang) * 10, hz + Math.sin(ang) * 10);
        const hl = this.ground(hx + Math.cos(ang - 0.5) * 10, hz + Math.sin(ang - 0.5) * 10);
        const hr = this.ground(hx + Math.cos(ang + 0.5) * 10, hz + Math.sin(ang + 0.5) * 10);
        if (hl < h0 - 0.3 && hl <= hr) ang -= 0.25;
        else if (hr < h0 - 0.3) ang += 0.25;
      }
      f.dirX = Math.cos(ang);
      f.dirZ = Math.sin(ang);
      const step = VC.hungrySpeed * dt;
      p.bx += f.dirX * step;
      p.bz += f.dirZ * step;
      v.grow(p);
      changed = true;
      const len = Math.sqrt((p.bx - p.ax) ** 2 + (p.bz - p.az) ** 2);
      if (len >= 8 && budget >= 1 && v.prims.length < VC.primsPerVoid && this.primCount() < this.maxPrims()) {
        budget -= 1;
        const r = f.r * (0.75 + 0.5 * Math.abs(Math.sin(v.age * 1.7 + f.seed)));
        v.add(p.bx, p.bz, p.bx, p.bz, r, p.cur * 0.7);
        f.head = v.prims.length - 1;
      }
    }
    this.eatT.set(v.id, Math.min(2, budget));
    return changed;
  }

  private seedFingers(v: VoidShape): void {
    let base = 0;
    for (const p of v.prims) base = Math.max(base, p.r);
    const n = Math.max(1, Math.min(8, VC.fingers | 0));
    const cx = v.cx, cz = v.cz;
    for (let k = 0; k < n; k++) {
      if (v.prims.length >= VC.primsPerVoid || this.primCount() >= this.maxPrims()) break;
      const a = (k / n) * Math.PI * 2 + Math.random() * 0.8;
      const dx = Math.cos(a), dz = Math.sin(a);
      // march out to the rim
      let t = 0;
      for (let i = 0; i < 200 && v.sdfTarget(cx + dx * t, cz + dz * t) < 0; i++) t += 2;
      const r = Math.max(4, Math.min(30, base * 0.45));
      const x = cx + dx * Math.max(0, t - r * 0.5), z = cz + dz * Math.max(0, t - r * 0.5);
      v.add(x, z, x, z, r, r);
      v.fingers.push({ head: v.prims.length - 1, dirX: dx, dirZ: dz, r, seed: Math.random() * 10 });
    }
  }

  // ─────────────────────────────── the world reacts ───────────────────────────────
  /** Trees inside a freshly opened capsule are smashed (no floating forest). */
  private blastTrees(ax: number, az: number, bx: number, bz: number, r: number): void {
    const t = this.ctx.terrain;
    if (!t?.blastTrees) return;
    const o = this.ctx.origin.offset;
    const len = Math.sqrt((bx - ax) ** 2 + (bz - az) ** 2);
    const n = Math.min(12, Math.max(1, Math.ceil(len / Math.max(4, r))));
    for (let i = 0; i <= n; i++) {
      const k = n ? i / n : 0;
      const x = ax + (bx - ax) * k - o.x, z = az + (bz - az) * k - o.z;
      _b.set(x, this.ground(x, z), z);
      try {
        t.blastTrees(_b, r);
      } catch {
        /* terrain */
      }
    }
  }

  /** 4 Hz: lane traffic over a void turns physical, people standing on it go over as ragdolls (≤ 24 discs a pass). */
  private knock(): void {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const tr = ctx.features.traffic;
    let budget = 24;
    let idx = 0;
    const start = this.knockCursor;
    for (const v of this.list) {
      if (v.state !== 'open') continue;
      for (const p of v.prims) {
        if (p.cur < 2) continue;
        const len = Math.sqrt((p.bx - p.ax) ** 2 + (p.bz - p.az) ** 2);
        const n = Math.max(1, Math.min(8, Math.ceil(len / Math.max(6, p.cur))));
        for (let i = 0; i <= n; i++) {
          if (idx++ < start) continue;
          if (budget-- <= 0) {
            this.knockCursor = idx - 1;
            return;
          }
          const k = i / n;
          const x = p.ax + (p.bx - p.ax) * k - o.x, z = p.az + (p.bz - p.az) * k - o.z;
          const y = this.ground(x, z);
          _b.set(x, y, z);
          try {
            tr?.dropCars?.(_b, p.cur, 0.05);
          } catch {
            /* traffic */
          }
          try {
            ctx.npcs.ragdollHit?.(x, y + 0.1, z, p.cur, 0, -3, 0);
          } catch {
            /* npcs */
          }
        }
      }
    }
    this.knockCursor = 0;
  }

  /** City buildings on the rim: mostly over the void → topple into it; a corner over it → cracks. */
  private statics(): void {
    const ctx = this.ctx;
    const cd = ctx.cityDamage as unknown as { lots?: () => LotLike[] } | undefined;
    if (!cd || typeof cd.lots !== 'function') return;
    if (!this.lots || this.time - this.lotsT > 6) {
      try {
        this.lots = cd.lots();
      } catch {
        this.lots = [];
      }
      this.lotsT = this.time;
    }
    const o = ctx.origin.offset;
    let budget = 1;
    for (const v of this.list) {
      if (v.state !== 'open' || !v.dirtyStatics) continue;
      v.dirtyStatics = false;
      for (const l of this.lots) {
        if (l.ruined || l.live?.collapsing) continue;
        const half = Math.max(l.w, l.d) * 0.75;
        if (!v.near(l.ax, l.az, half)) continue;
        const key = `${l.set.name}#${l.id}`;
        if (this.done.has(key)) continue;
        // 3 × 3 footprint samples
        let inside = 0;
        let sx = 0, sz = 0;
        for (let i = -1; i <= 1; i++)
          for (let j = -1; j <= 1; j++) {
            const u = i * l.w * 0.45, w = j * l.d * 0.45;
            const x = l.ax + u * l.cos + w * l.sin, z = l.az - u * l.sin + w * l.cos;
            if (v.sdf(x, z) < 0) {
              inside++;
              sx += x;
              sz += z;
            }
          }
        if (!inside) continue;
        if (budget <= 0) {
          v.dirtyStatics = true;
          return;
        }
        budget--;
        this.done.add(key);
        const share = inside / 9;
        if (share >= VC.toppleShare) {
          const dx = v.cx - l.ax, dz = v.cz - l.az;
          const deg = Math.round(((Math.atan2(dx, -dz) * 180) / Math.PI + 360) % 360);
          try {
            const r = ctx.commands.exec(`collapse topple ${l.id} set ${l.set.name} dir ${deg}`);
            if (!r.startsWith('error') && l.top > 30) {
              _b.set(l.ax - o.x, l.y + l.top * 0.5, l.az - o.z);
              ctx.events.emit('bigMoment', { position: _b.clone(), score: 0.9, kind: 'void.tower', radius: l.top });
            }
          } catch (err) {
            reportError('[void] topple', err);
          }
        } else {
          _b.set(sx / inside - o.x, l.y + 1.5, sz / inside - o.z);
          try {
            ctx.damage?.apply({ position: _b, radius: Math.max(5, Math.min(l.w, l.d) * 0.4), impulse: 6, kind: 'impact', source: 'void.rim' });
          } catch {
            /* damage */
          }
          this.sound.crumble(this.near(_b));
        }
      }
    }
  }

  // ─────────────────────────────── swallowed / returned ───────────────────────────────
  private onSwallowed(v: VoidShape, player: boolean, at: THREE.Vector3, mass: number): void {
    const ctx = this.ctx;
    this.sound.whistle(this.near(at) * Math.min(1, 0.4 + mass / 4000));
    v.recent.push(v.age);
    while (v.recent.length && v.age - v.recent[0] > VC.crowdWindow) v.recent.shift();
    if (v.recent.length >= VC.crowdCount && this.time - this.momentT > 6) {
      this.momentT = this.time;
      const n = v.recent.length;
      ctx.events.emit('bigMoment', { position: at.clone(), score: Math.min(2.5, 0.8 + n * 0.12), kind: 'void.swallow', radius: Math.max(30, v.extent) });
    }
    ctx.events.emit('void.swallowed', { id: v.id, position: at.clone(), player });
    if (!player) return;
    if (!v.hitPlayer) {
      v.hitPlayer = true;
      try {
        ctx.features.slowmo?.hitStop(0.08);
      } catch {
        /* slowmo */
      }
    }
    ctx.events.emit('vibrate', { pattern: [120, 60, 260] });
    this.toast(VC.skyReturn ? '🕳 you fell into the Void… (Sky return: you will come out of the sky)' : '🕳 you fell into the Void');
    this.rimCam(v, at);
  }

  private onReturned(v: VoidShape | null, player: boolean, at: THREE.Vector3): void {
    this.sound.thunder(this.near(at));
    this.ctx.events.emit('void.returned', { id: v ? v.id : -1, position: at.clone(), player });
    if (player) this.toast('🌌 …and out of the sky');
  }

  /** The rim cam: 1.5 s on the lip, looking down at you falling away. */
  private rimCam(v: VoidShape, at: THREE.Vector3): void {
    const rig = this.ctx.cameraRig;
    if (!rig.setOverride) return;
    const o = this.ctx.origin.offset;
    // walk out along the SDF gradient to 4 m outside the rim
    let x = at.x + o.x, z = at.z + o.z;
    for (let i = 0; i < 60; i++) {
      const d = v.sdf(x, z);
      if (d > 4) break;
      const gx = v.sdf(x + 1, z) - v.sdf(x - 1, z), gz = v.sdf(x, z + 1) - v.sdf(x, z - 1);
      const gl = Math.sqrt(gx * gx + gz * gz) || 1;
      x += (gx / gl) * 3;
      z += (gz / gl) * 3;
    }
    const lx = x - o.x, lz = z - o.z;
    const eye = new THREE.Vector3(lx, this.ground(lx, lz) + 6, lz);
    const tgt = new THREE.Vector3();
    let t = 0;
    const self = this;
    const ov: CameraOverride = {
      owner: 'void.rim',
      blendIn: 0,
      blendOut: 0.5,
      cancellable: true,
      pose(dt: number, out: CameraOverridePose): boolean {
        t += dt;
        if (t > VC.rimCamS) return false;
        const b = self.ctx.game.mode === 'car' ? playerBody(self.ctx) : null;
        if (b) {
          const p = b.translation(_tt);
          tgt.set(p.x, p.y, p.z);
        } else {
          const f = self.ctx.control?.active?.focus; // N16-b: the walker / a hero
          if (f) tgt.copy(f);
          else tgt.copy(at);
        }
        out.pos.copy(eye);
        _m.lookAt(eye, tgt, _up);
        out.quat.setFromRotationMatrix(_m);
        out.fov = 55;
        return true;
      },
      shift(dx: number, dz: number) {
        eye.x -= dx;
        eye.z -= dz;
        tgt.x -= dx;
        tgt.z -= dz;
      },
    };
    rig.setOverride(ov);
  }

  private pickMouth(v: VoidShape): void {
    const cam = this.ctx.engine.camera.position;
    const o = this.ctx.origin.offset;
    let dx = cam.x + o.x - v.cx, dz = cam.z + o.z - v.cz;
    const l = Math.sqrt(dx * dx + dz * dz);
    if (l < 1) (dx = 1), (dz = 0);
    else (dx /= l), (dz /= l);
    const ext = v.extent;
    v.mouthX = v.cx + dx * (ext + VC.mouthOut);
    v.mouthZ = v.cz + dz * (ext + VC.mouthOut);
    const g = Number.isFinite(v.rimMax) ? v.rimMax : this.ground(v.cx - o.x, v.cz - o.z);
    v.mouthY = g + VC.mouthUp;
    v.mouthR = Math.max(50, Math.min(220, ext * 0.7));
  }

  private updateMouths(dt: number): void {
    const o = this.ctx.origin.offset;
    for (const v of this.list) {
      const show = VC.skyReturn && Number.isFinite(v.mouthY) && (this.fall.count(v.id) > 0 || (v.mouthT >= 0 && v.age - v.mouthT < 12));
      let m = this.mouths.get(v.id);
      if (!show && !m) continue;
      if (!m) {
        m = new Mouth(this.ctx);
        m.group.scale.setScalar(0.01);
        this.mouths.set(v.id, m);
      }
      const g = m.group;
      const target = show ? v.mouthR : 0.01;
      const s = g.scale.x + (target - g.scale.x) * Math.min(1, dt * 1.2);
      g.scale.set(s, 1, s);
      g.visible = s > 0.5;
      g.position.set(v.mouthX - o.x, v.mouthY, v.mouthZ - o.z);
      g.rotation.y = v.age * 0.15;
    }
  }

  private onCarReset(): void {
    this.fall.forgetPlayer();
    const ctx = this.ctx;
    if (!this.list.length || ctx.game.mode !== 'car') return;
    const me = this.meAbs(_a);
    const v = voidAt(this.list, me.x, me.z, 0);
    if (!v) return;
    let x = me.x, z = me.z;
    for (let i = 0; i < 150; i++) {
      if (sdfAll(this.list, x, z) > 10) break;
      const gx = v.sdf(x + 1, z) - v.sdf(x - 1, z), gz = v.sdf(x, z + 1) - v.sdf(x, z - 1);
      const gl = Math.sqrt(gx * gx + gz * gz) || 1;
      x += (gx / gl) * 4;
      z += (gz / gl) * 4;
    }
    const o = ctx.origin.offset;
    const lx = x - o.x, lz = z - o.z;
    try {
      ctx.vehicle.reset({ position: { x: lx, y: this.ground(lx, lz) + 1, z: lz }, yaw: Math.atan2(x - v.cx, z - v.cz) });
      ctx.cameraRig.snap();
    } catch (err) {
      reportError('[void] reset', err);
    }
  }

  // ─────────────────────────────── map ───────────────────────────────
  private addOverlay(v: VoidShape): void {
    const add = this.ctx.nav?.addOverlay;
    if (!add) return;
    const o: MapStrokeOverlay = { kind: 'stroke', points: new Float64Array(0), count: 0, color: '#08040f', width: 3, widthM: 10, glow: '#9b5cff', alpha: 0.95, layer: 'chaos', version: 0 };
    const off = add.call(this.ctx.nav, 'void', o);
    this.overlays.set(v.id, { o, off });
  }

  private syncOverlay(v: VoidShape): void {
    const e = this.overlays.get(v.id);
    if (!e) return;
    const o = e.o;
    const n = v.prims.length;
    let pts = o.points as Float64Array;
    if (pts.length < n * 6) pts = new Float64Array(Math.max(n * 6, 24));
    let k = 0;
    let rs = 0;
    for (const p of v.prims) {
      pts[k++] = p.ax;
      pts[k++] = p.az;
      pts[k++] = p.bx + (p.bx === p.ax && p.bz === p.az ? 0.2 : 0);
      pts[k++] = p.bz;
      pts[k++] = NaN;
      pts[k++] = NaN;
      rs += p.cur;
    }
    const widthM = n ? Math.max(4, (rs / n) * 2) : 0;
    const count = k / 2;
    if (!v.dirtyMap && pts === o.points && o.count === count) return;
    v.dirtyMap = false;
    o.points = pts;
    o.count = count;
    o.widthM = widthM;
    o.version = (o.version ?? 0) + 1;
  }

  // ─────────────────────────────── HUD ───────────────────────────────
  private updatePreview(): void {
    const ring = this.preview;
    if (!ring) return;
    const show = (this.keyDown || this.padDown || this.armedOn || this.ctx.input.isKeyDown('Delete')) && this.ctx.game.state === 'driving';
    if (!show || !this.aimAbs(_q)) {
      ring.visible = false;
      return;
    }
    const o = this.ctx.origin.offset;
    const r = this.width * 0.5;
    ring.position.set(_q.x - o.x, _q.y + 0.4, _q.z - o.z);
    ring.scale.set(r, 1, r);
    ring.visible = true;
  }

  private updateChip(): void {
    const show = (this.keyDown || this.padDown || this.armedOn) && this.ctx.game.state === 'driving';
    if (!show) {
      if (this.chip && this.chip.style.display !== 'none') this.chip.style.display = 'none';
      this.closeSheet();
      return;
    }
    if (!this.chip) {
      const el = document.createElement('div');
      el.className = 'feat-void-chip fade-cine';
      el.dataset.feature = 'void';
      el.style.cssText =
        `position:fixed;left:50%;top:calc(50% + 34px);transform:translateX(-50%);z-index:15;pointer-events:${this.phone ? 'auto' : 'none'};` +
        'font:600 13px/1.3 system-ui,sans-serif;color:#f1e8ff;background:rgba(18,8,34,.8);border:1px solid rgba(170,120,255,.6);' +
        'border-radius:12px;padding:4px 10px;white-space:nowrap;text-shadow:0 1px 2px #0008';
      // N16-b: on the phone the chip is the width sheet's handle (tap = widths, hungry, sky return, heal)
      if (this.phone) {
        el.addEventListener('pointerdown', (e) => {
          e.preventDefault();
          e.stopPropagation();
          if (this.sheet) this.closeSheet();
          else this.openSheet();
        });
      }
      document.body.appendChild(el);
      this.chip = el;
    }
    const sig = `${Math.round(this.width)}|${this.hungryOn ? 1 : 0}|${VC.skyReturn ? 1 : 0}|${this.list.length}`;
    if (sig !== this.chipSig) {
      this.chipSig = sig;
      this.chip.textContent = `🕳 ${Math.round(this.width)} m${this.phone ? ' ▾' : ' · wheel = width'}${this.hungryOn ? ' · 🍽 HUNGRY' : ''}${VC.skyReturn ? ' · 🌌 sky return' : ''}${this.list.length ? ` · ${this.list.length} void${this.list.length === 1 ? '' : 's'}` : ''}`;
    }
    if (this.chip.style.display === 'none') this.chip.style.display = '';
  }

  /** N16-b · the phone width sheet (under the chip): brush widths, Hungry, Sky return, heal nearest / all. */
  openSheet(): void {
    if (this.sheet) return;
    const el = document.createElement('div');
    el.className = 'feat-void-sheet fade-cine';
    el.dataset.feature = 'void';
    el.style.cssText =
      'position:fixed;left:50%;top:calc(50% + 66px);transform:translateX(-50%);z-index:16;pointer-events:auto;' +
      'display:flex;flex-wrap:wrap;justify-content:center;gap:6px;max-width:min(92vw,420px);padding:8px;' +
      'background:rgba(14,6,28,.9);border:1px solid rgba(170,120,255,.6);border-radius:14px;' +
      'font:600 14px/1 system-ui,sans-serif;color:#f1e8ff';
    const btn = (label: string, on: boolean, fn: () => void) => {
      const b = document.createElement('button');
      b.textContent = label;
      b.style.cssText =
        `min-width:52px;min-height:40px;padding:0 10px;border-radius:10px;border:1px solid rgba(170,120,255,${on ? '.95' : '.35'});` +
        `background:${on ? 'rgba(130,70,230,.75)' : 'rgba(40,20,70,.7)'};color:#f1e8ff;font:inherit`;
      b.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        e.stopPropagation();
        fn();
        this.refreshSheet();
      });
      el.appendChild(b);
    };
    this.sheetFill = () => {
      el.textContent = '';
      for (const w of VC.widths) btn(`${w} m`, Math.round(this.width) === w, () => this.toast(this.setWidth(w)));
      btn(this.hungryOn ? '🍽 Hungry ON' : '🍽 Hungry', this.hungryOn, () => this.toast(this.setHungry(!this.hungryOn)));
      btn(VC.skyReturn ? '🌌 Sky ON' : '🌌 Sky', VC.skyReturn, () => this.toast(this.setSkyReturn(!VC.skyReturn)));
      btn('🩹 Heal', false, () => this.toast(this.heal('nearest')));
      btn('🌱 All', false, () => this.toast(this.heal('all')));
      btn('✕', false, () => this.closeSheet());
    };
    this.sheetFill();
    document.body.appendChild(el);
    this.sheet = el;
  }

  private sheetFill: (() => void) | null = null;
  private refreshSheet(): void {
    if (this.sheet) this.sheetFill?.();
  }

  closeSheet(): void {
    this.sheet?.remove();
    this.sheet = null;
    this.sheetFill = null;
  }

  /** A red pulse on the screen edge while a hungry rim is close behind your car. */
  private updateWarn(realDt: number): void {
    let want = 0;
    if (this.hungryOn && this.list.length && this.ctx.game.state === 'driving') {
      const me = this.meAbs(_a);
      for (const v of this.list) {
        if (!v.hungry || !v.near(me.x, me.z, VC.warnDist)) continue;
        const d = v.sdf(me.x, me.z);
        if (d > -1 && d < VC.warnDist) want = Math.max(want, 1 - d / VC.warnDist);
      }
    }
    this.warnA += (want - this.warnA) * Math.min(1, realDt * 6);
    if (this.warnA < 0.02 && !this.warn) return;
    if (!this.warn) {
      const el = document.createElement('div');
      el.className = 'feat-void-warn fade-cine';
      el.dataset.feature = 'void';
      el.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:14;box-shadow:inset 0 0 90px 24px rgba(255,30,70,.9);opacity:0';
      document.body.appendChild(el);
      this.warn = el;
    }
    const pulse = 0.55 + 0.45 * Math.sin(this.time * 9);
    const a = Math.round(this.warnA * pulse * 100) / 100;
    const s = String(a);
    if (this.warn.style.opacity !== s) this.warn.style.opacity = s;
  }

  json(): unknown {
    return {
      width: Math.round(this.width),
      hungry: this.hungryOn,
      skyReturn: VC.skyReturn,
      armed: this.armedOn,
      voids: this.voids(),
      falling: this.fall.falling,
      swallowed: this.fall.swallowedTotal,
      returned: this.fall.returnedTotal,
      actorFalling: this.actor.falling,
      scatterHidden: this.hider.hidden(),
      slabs: this.slabs.count,
      sheet: !!this.sheet,
    };
  }

  dispose(): void {
    this.clearAll();
    for (const f of this.offs) f();
    this.offs.length = 0;
    window.removeEventListener('wheel', this.onWheel, { capture: true });
    VOID_HOOK.insideLocal = () => false;
    VOID_HOOK.n = 0;
    this.preview?.removeFromParent();
    this.preview = null;
    this.chip?.remove();
    this.chip = null;
    this.closeSheet();
    this.warn?.remove();
    this.warn = null;
    this.sound.dispose();
    this.debris?.dispose();
    this.debris = null;
  }

  /** N16-b: a W06 slab slumped on the lip (LOCAL x/z): dust along it, the crumble, a little shake nearby. */
  private onSlab(at: THREE.Vector3): void {
    at.y = this.ground(at.x, at.z);
    const n = this.near(at);
    if (n <= 0.02) return;
    try {
      this.ctx.fx.dust(at, 2.2, 0x8a7560);
      this.ctx.fx.dust(_d.set(at.x + 4, at.y - 2, at.z + 3), 1.4, 0x6f5a48);
    } catch {
      /* fx */
    }
    this.sound.crumble(Math.min(1, n * 1.2));
    if (n > 0.6) this.ctx.cameraRig.shake(0.25 * n, 0.5);
  }

  /** A stretch of rim lets go (Debris): dust + a crumble. */
  private onCrumble(at: THREE.Vector3): void {
    const n = this.near(at);
    if (n <= 0.05) return;
    try {
      this.ctx.fx.dust(at, 0.9, 0x8a7560);
    } catch {
      /* fx */
    }
    this.sound.crumble(n * 0.6);
  }
}

function overlaps(a: VoidShape, b: VoidShape): boolean {
  return a.minX < b.maxX + 2 && b.minX < a.maxX + 2 && a.minZ < b.maxZ + 2 && b.minZ < a.maxZ + 2;
}

export { capsule };
