import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { reportError } from '../../core/debugOverlay';
import { warmMaterials } from '../../core/warm';
import type { CameraOverride, CameraOverridePose, GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { DestructibleHandle } from '../damage/types';
import { POWER_ACTION } from '../god/GodMenu';
import { playerBody } from '../god-strings/Ends';
import { LC } from './config';
import { Heat, makeSpot, PRISM, type Spot } from './Heat';
import { BEAM_SLOTS, beamGeometry, beamMaterial, CAUSTIC0, LU, MK, moteGeometry, moteMaterial, RING_SLOT } from './Looks';
import { Marks } from './Marks';
import { Panes } from './Shatter';
import { LensSound } from './Sound';
import { layoutText } from './Writing';

export const LENS_ACTION = 'lens.use';
export type LensMode = 'lens' | 'prism';

export interface LensStatus {
  up: boolean;
  phase: string;
  mode: LensMode;
  width: number;
  widthName: string;
  intensity: number;
  focus: { ax: number; az: number } | null;
  power: number;
  burning: boolean;
  cold: boolean;
  cells: number;
  marks: number;
  hp: number;
  craze: number;
  panes: number;
  cooked: number;
  sunDeg: number;
}

export interface LensApi {
  /** Summon over an ABSOLUTE point (null = the crosshair / 150 m ahead). Report text ("error: …" on refusal). */
  summon(at?: { ax: number; az: number } | null): string;
  dismiss(): string;
  /** Burn on / off; at = hold the focus on this ABSOLUTE point (null = follow the crosshair). */
  burn(on: boolean, at?: { ax: number; az: number } | null): string;
  /** Focus width (m). */
  width: number;
  mode: LensMode;
  setWidth(w: number): string;
  setMode(m: LensMode): string;
  setIntensity(k: number): string;
  /** Walk the focus along ABSOLUTE points at LC.lineSpeed (burns a line). */
  line(points: readonly { ax: number; az: number }[]): string;
  /** Trace a circle of radius r around an ABSOLUTE point once. */
  outline(ax: number, az: number, r: number): string;
  /** Damage the lens (D01 points; ≥ shatterHit shatters). */
  hit(points: number): string;
  shatter(): string;
  status(): LensStatus;
  /** Phone: the 🔍 hold button shows while the lens is up. */
  readonly up: boolean;
}

const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _c = new THREE.Vector3();
const _d = new THREE.Vector3();
const _e = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _tt = new THREE.Vector3();
const _col = new THREE.Color();
const COLD = new THREE.Color(0.8, 0.9, 1);
const _up = new THREE.Vector3(0, 1, 0);
const AIM = groups(G.ALL, G.WORLD);
const BEAM_HIT = groups(G.ALL, G.WORLD | G.PARKED | G.PROP | G.PLAYER | G.NPC);
const D2R = Math.PI / 180;
const TAP = 0.3;

type Phase = 'off' | 'in' | 'up' | 'out' | 'shattered';

interface Job {
  kind: 'hold' | 'line';
  t: number;
  /** hold: [ax, az]; line: ABSOLUTE [x, z, pen] triples (pen 1 = the segment INTO this point burns, 0 = pen up). */
  pts: number[];
  i: number;
  s: number;
  /** Burn speed (m/s); pen-up travel runs at 4×. */
  speed: number;
  pen: boolean;
  started: boolean;
}

/** The summon reveal: from near the player, looking up at the lens against the sun. */
class RevealShot implements CameraOverride {
  readonly owner = 'lens';
  blendIn = 0.7;
  blendOut = 0.9;
  cancellable = true;
  t = 0;
  dur = 2.6;
  readonly eye = new THREE.Vector3();
  constructor(private readonly look: () => THREE.Vector3) {}
  pose(dt: number, out: CameraOverridePose): boolean {
    this.t += dt;
    if (this.t > this.dur) return false;
    const L = this.look();
    _m.lookAt(this.eye, L, _up);
    out.quat.setFromRotationMatrix(_m);
    out.pos.copy(this.eye);
    out.fov = 62 - this.t * 3;
    return true;
  }
  shift(dx: number, dz: number): void {
    this.eye.x -= dx;
    this.eye.z -= dz;
  }
}

/**
 * T2-N21 · the Sky lens system: summon / glide / dismiss, sun (or moon) alignment, the focus that follows the crosshair
 * (lag, max speed), input on every device, the beams + cores + caustics (one instanced draw), motes, the 20 Hz burn
 * tick (Heat), planes crossing the beam, the lens as a D01 glass destructible with a kinematic collider (bullets,
 * rams), crazing, the shatter into falling panes with caustic spots that still burn, director moments.
 */
export class LensSystem implements FeatureSystem, LensApi {
  readonly name = 'lens';
  private readonly phone: boolean;
  private readonly sound: LensSound;
  private marks!: Marks;
  private heat!: Heat;
  private panes!: Panes;
  private beams!: THREE.Mesh;
  private beamGeo!: THREE.InstancedBufferGeometry;
  private motes!: THREE.Points;
  private readonly spots: Spot[] = [];
  private readonly offs: (() => void)[] = [];
  private phase: Phase = 'off';
  private phaseT = 0;
  private modeV: LensMode = 'lens';
  private widthV = LC.width;
  private intensityV = LC.intensity;
  private prismR = LC.prismR;
  private prismA = 0;
  // geometry (LOCAL)
  private readonly C = new THREE.Vector3();
  private readonly Cfrom = new THREE.Vector3();
  private readonly L = new THREE.Vector3(0, 1, 0);
  private readonly quat = new THREE.Quaternion();
  private readonly focus = new THREE.Vector3();
  private readonly target = new THREE.Vector3();
  private hasFocus = false;
  private lightOn = 1;
  private sunDeg = 60;
  private cold = false;
  private warm = 0;
  private power = 0;
  // input
  private keyDown = false;
  private keyT = 0;
  private keyBurn = false;
  private padDown = false;
  private padT = 0;
  private padBurn = false;
  private mouseL = false;
  private touchDown = false;
  private cmdBurn = false;
  private cmdAt: { ax: number; az: number } | null = null;
  private job: Job | null = null;
  private padDpad = [false, false, false, false];
  private readonly onWheel = (e: WheelEvent) => this.wheel(e);
  private readonly onDown = (e: MouseEvent) => this.mouse(e, true);
  private readonly onUp = (e: MouseEvent) => this.mouse(e, false);
  private burningV = false;
  // damage
  private hp = LC.hp;
  private craze = 0;
  private handle: DestructibleHandle | null = null;
  private body: RAPIER_T.RigidBody | null = null;
  private colHandle = -1;
  private shatterReq = false;
  private readonly shatterAt = new THREE.Vector3();
  private shatterHasAt = false;
  private readonly shatterVel = new THREE.Vector3();
  private ringT = -1;
  private readonly ringC = new THREE.Vector3();
  // ticks
  private tickT = 0;
  private time = 0;
  private chainCutT = -99;
  private nightToastT = -99;
  private slowT = -1;
  private reveal: RevealShot | null = null;
  // hud
  private chip: HTMLDivElement | null = null;
  private chipSig = '';
  private perfId = -1;

  constructor(readonly ctx: GameContext) {
    this.phone = typeof window !== 'undefined' && !!window.matchMedia?.('(pointer: coarse)').matches;
    this.sound = new LensSound(ctx);
    for (let i = 0; i < 7; i++) this.spots.push(makeSpot());
    ctx.input.registerAction(LENS_ACTION, {
      label: 'Sky lens: tap = summon / dismiss, hold = burn at the crosshair (wheel = width, Shift+wheel = intensity, Ctrl+tap = Lens / Prism)',
      keys: ['NumpadDivide'],
      modes: 'all',
      kind: 'hold',
    });
    ctx.ui.addButton({
      id: 'lens.burn',
      slot: 'fire',
      label: 'BURN',
      icon: '🔍',
      modes: 'all',
      priority: 22,
      touchOnly: true,
      visible: () => this.phase === 'up' || this.phase === 'in',
      onHold: (down) => {
        this.touchDown = down;
        if (down) this.used();
      },
    });
  }

  init(): void {
    const ctx = this.ctx;
    this.perfId = ctx.perf?.id?.('lens.heat') ?? -1;
    const scene = ctx.engine.scene;
    LU.uR.value = LC.diameter * 0.5;
    LU.uT0.value = LC.thickCentre;
    LU.uT1.value = LC.thickRim;
    LU.uCool.value = LC.coolSeconds;
    this.marks = new Marks(ctx, this.phone ? LC.marksPhone : LC.marks);
    scene.add(this.marks.mesh);
    this.heat = new Heat(ctx, this.marks, {
      cookOff: (at, n) => this.onCookOff(at, n),
      sizzle: () => {},
      ignite: (at) => this.sound.ignite(this.near(at) * 0.6),
    });
    this.panes = new Panes(ctx, this.phone ? LC.panesPhone : LC.panes, LC.diameter * 0.5);
    scene.add(this.panes.mesh);
    this.beamGeo = beamGeometry();
    const beams = new THREE.Mesh(this.beamGeo, beamMaterial());
    beams.frustumCulled = false;
    beams.renderOrder = 5;
    beams.name = 'lens.beams';
    beams.userData.owner = 'lens';
    beams.userData.noOriginShift = true;
    beams.visible = false;
    scene.add(beams);
    this.beams = beams;
    const motes = new THREE.Points(moteGeometry(this.phone ? LC.motesPhone : LC.motes), moteMaterial());
    motes.frustumCulled = false;
    motes.renderOrder = 6;
    motes.name = 'lens.motes';
    motes.userData.owner = 'lens';
    motes.userData.noOriginShift = true;
    motes.visible = false;
    scene.add(motes);
    this.motes = motes;
    LU.uPx.value = Math.min(2, ctx.engine.renderer.getPixelRatio());
    try {
      warmMaterials(ctx, [
        { material: this.panes.mesh.material as THREE.Material, instanced: true, geometry: this.panes.mesh.geometry },
        { material: beams.material as THREE.Material, geometry: this.beamGeo },
        { material: motes.material as THREE.Material, points: true, geometry: motes.geometry },
        { material: this.marks.mesh.material as THREE.Material, instanced: true, geometry: this.marks.mesh.geometry },
      ]);
    } catch (err) {
      reportError('[lens] warm', err);
    }
    const ev = ctx.events;
    this.offs.push(
      ev.on('originShift', (e) => this.shift(e.delta.x, e.delta.z)),
      ev.on('physicsBudget.cleanup', () => this.cleanup()),
    );
    window.addEventListener('wheel', this.onWheel, { capture: true, passive: false });
    window.addEventListener('mousedown', this.onDown, true);
    window.addEventListener('mouseup', this.onUp, true);
  }

  // ─────────────────────────────── API ───────────────────────────────
  get up(): boolean {
    return this.phase === 'up' || this.phase === 'in';
  }
  get width(): number {
    return this.widthV;
  }
  set width(w: number) {
    this.setWidth(w);
  }
  get mode(): LensMode {
    return this.modeV;
  }
  set mode(m: LensMode) {
    this.setMode(m);
  }

  private used(): void {
    this.ctx.features.god?.usePower?.('lens');
  }

  toast(r: string): void {
    if (!r) return;
    this.ctx.events.emit('toast', { text: r.startsWith('error: ') ? r.slice(7) : r, ms: 2200 });
  }

  private widthName(w = this.widthV): string {
    const ws = LC.widths;
    let bi = 0;
    for (let i = 1; i < ws.length; i++) if (Math.abs(ws[i] - w) < Math.abs(ws[bi] - w)) bi = i;
    return LC.widthNames[bi] ?? `${Math.round(w)} m`;
  }

  setWidth(w: number): string {
    if (!Number.isFinite(w)) return 'error: width in metres or needle / torch / burn / warm';
    this.widthV = Math.max(1, Math.min(160, w));
    return `🔍 ${this.widthName()} · ${Math.round(this.widthV * 10) / 10} m focus`;
  }

  setIntensity(k: number): string {
    if (!Number.isFinite(k)) return 'error: intensity 0.25..2';
    this.intensityV = Math.max(0.25, Math.min(2, k));
    return `🔍 intensity × ${this.intensityV.toFixed(2)}`;
  }

  setMode(m: LensMode): string {
    this.modeV = m;
    this.used();
    if (m === 'lens' && this.up && this.night()) return '🔍 Lens: no sun right now (the Prism works by moonlight)';
    return m === 'prism' ? (this.night() ? '🌈 Moon Prism: 7 cold beams that frost what they touch' : '🌈 Prism: 7 coloured beams sweep around the aim') : '🔍 Lens: one white-hot focus';
  }

  /** Sun (or moon for the night prism) → L, elevation, cold. */
  private light(): void {
    const sun = GLOBAL_UNIFORMS.uSunDir.value;
    const sunDeg = Math.asin(Math.max(-1, Math.min(1, sun.y))) / D2R;
    this.sunDeg = sunDeg;
    const night = sunDeg < LC.minSunDeg;
    if (!night) {
      this.L.copy(sun);
      this.cold = false;
    } else {
      const md = (this.ctx.env as unknown as { clock?: { moonDir?: THREE.Vector3 } }).clock?.moonDir;
      if (md && md.y > 0.12) this.L.copy(md);
      else this.L.set(-sun.x, Math.max(0.35, Math.abs(sun.y)), -sun.z);
      this.cold = true;
    }
    if (this.L.y < 0.12) this.L.y = 0.12;
    this.L.normalize();
    this.warm = night ? 0 : Math.max(0, Math.min(1, (LC.lowSunDeg - sunDeg) / (LC.lowSunDeg - LC.minSunDeg)));
  }

  private night(): boolean {
    const sun = GLOBAL_UNIFORMS.uSunDir.value;
    return Math.asin(Math.max(-1, Math.min(1, sun.y))) / D2R < LC.minSunDeg;
  }

  summon(at?: { ax: number; az: number } | null): string {
    this.used();
    if (this.modeV === 'lens' && this.night()) return 'error: no sun: try the Prism for moonlight (Ctrl + lens key, or lens prism on)';
    const o = this.ctx.origin.offset;
    if (at) this.focus.set(at.ax - o.x, 0, at.az - o.z);
    else if (this.aimAbs(_a)) this.focus.set(_a.x - o.x, 0, _a.z - o.z);
    else this.aheadLocal(150, this.focus);
    this.focus.y = this.ground(this.focus.x, this.focus.z);
    this.target.copy(this.focus);
    this.hasFocus = true;
    if (this.phase === 'up' || this.phase === 'in') {
      return `🔍 the lens moves over ${Math.round(this.focus.x + o.x)} ${Math.round(this.focus.z + o.z)}`;
    }
    if (this.phase === 'shattered') this.panes.clear();
    this.hp = LC.hp;
    this.craze = 0;
    LU.uCraze.value = 0;
    LU.uSeam.value = 0;
    this.light();
    this.lensTarget(_b);
    this.Cfrom.copy(_b).addScaledVector(this.L, 3500);
    this.C.copy(this.Cfrom);
    this.panes.restMatrices();
    this.panes.mesh.visible = true;
    this.beams.visible = true;
    this.phase = 'in';
    this.phaseT = 0;
    this.addCollider();
    this.sound.arrive();
    this.startReveal();
    return `🔍 the sky lens glides in from the ${this.cold ? 'moon' : 'sun'} (${this.modeV === 'prism' ? 'Prism' : 'Lens'}, ${this.widthName()}); hold to burn`;
  }

  dismiss(): string {
    if (this.phase === 'off') return 'error: no lens up';
    if (this.phase === 'shattered') return 'error: the lens is in pieces';
    this.phase = 'out';
    this.phaseT = 0;
    this.Cfrom.copy(this.C);
    this.burnOff();
    this.removeCollider();
    this.sound.leave();
    return '🔍 the lens rises back into the sky';
  }

  burn(on: boolean, at?: { ax: number; az: number } | null): string {
    this.used();
    if (!on) {
      this.cmdBurn = false;
      this.cmdAt = null;
      this.job = null;
      return '🔍 burn off';
    }
    if (!this.up) {
      const r = this.summon(at ?? null);
      if (r.startsWith('error')) return r;
    }
    this.cmdBurn = true;
    this.cmdAt = at ?? null;
    if (at) {
      const o = this.ctx.origin.offset;
      this.target.set(at.ax - o.x, 0, at.az - o.z);
    }
    return at ? `🔥 burning at ${Math.round(at.ax)} ${Math.round(at.az)}` : '🔥 burning at the crosshair';
  }

  line(points: readonly { ax: number; az: number }[]): string {
    if (points.length < 2) return 'error: a line needs 2 points';
    if (!this.up) {
      const r = this.summon(points[0]);
      if (r.startsWith('error')) return r;
    }
    const pts: number[] = [];
    points.forEach((p, i) => pts.push(p.ax, p.az, i === 0 ? 0 : 1));
    this.job = { kind: 'line', t: 0, pts, i: 0, s: 0, speed: LC.lineSpeed, pen: false, started: false };
    let len = 0;
    for (let i = 3; i < pts.length; i += 3) len += Math.sqrt((pts[i] - pts[i - 3]) ** 2 + (pts[i + 1] - pts[i - 2]) ** 2);
    return `🔥 burning a ${Math.round(len)} m line at ${LC.lineSpeed} m/s`;
  }

  /** Burn-in: the focus WRITES text in fire, centred on an ABSOLUTE point, letters `h` m tall, reading along your view. */
  write(text: string, at: { ax: number; az: number } | null, h: number): string {
    const t = text.trim();
    if (!t) return 'error: lens write <text> [size N] [at <ax> <az>]';
    const o = this.ctx.origin.offset;
    let cx: number;
    let cz: number;
    if (at) {
      cx = at.ax;
      cz = at.az;
    } else {
      const p = this.aheadLocal(Math.max(160, h * 3), _a);
      cx = p.x + o.x;
      cz = p.z + o.z;
    }
    // reading direction: the camera's right on the ground, "up" = away from you
    this.ctx.engine.camera.getWorldDirection(_d);
    _d.y = 0;
    if (_d.lengthSq() < 1e-6) _d.set(0, 0, 1);
    _d.normalize();
    const rx = -_d.z;
    const rz = _d.x;
    const lay = layoutText(t, cx, cz, h, rx, rz, _d.x, _d.z);
    if (lay.pts.length < 6) return 'error: nothing to write (A–Z, 0–9, ! - . ? + * < > / #)';
    if (!this.up) {
      const r = this.summon({ ax: lay.pts[0], az: lay.pts[1] });
      if (r.startsWith('error')) return r;
    }
    if (this.widthV > 12) this.setWidth(LC.widths[1]);
    this.job = { kind: 'line', t: 0, pts: lay.pts, i: 0, s: 0, speed: LC.writeSpeed, pen: false, started: false };
    return `🔥 writing "${t.toUpperCase().slice(0, 24)}" in fire: ${lay.chars} letters, ${Math.round(h)} m tall, ${Math.round(lay.burn)} m of burn (~${Math.round(lay.burn / LC.writeSpeed)} s)`;
  }

  outline(ax: number, az: number, r: number): string {
    const pts: { ax: number; az: number }[] = [];
    const n = Math.max(12, Math.min(48, Math.round((r * Math.PI * 2) / 12)));
    for (let i = 0; i <= n; i++) {
      const a = (i / n) * Math.PI * 2;
      pts.push({ ax: ax + Math.cos(a) * r, az: az + Math.sin(a) * r });
    }
    return this.line(pts);
  }

  /** Map "Burn here": the focus held on a point for LC.holdSeconds. */
  holdAt(ax: number, az: number, seconds = LC.holdSeconds): string {
    if (!this.up) {
      const r = this.summon({ ax, az });
      if (r.startsWith('error')) return r;
    }
    this.job = { kind: 'hold', t: seconds, pts: [ax, az], i: 0, s: 0, speed: 0, pen: true, started: true };
    return `🔥 burning here for ${Math.round(seconds)} s`;
  }

  hit(points: number): string {
    if (!this.up) return 'error: no lens up';
    this.damageLens(points, null);
    return this.phase === 'shattered' || this.shatterReq ? '💥 the lens shatters' : `🔍 lens hit: ${Math.round(this.hp)} / ${LC.hp} HP`;
  }

  shatter(): string {
    if (!this.up) return 'error: no lens up';
    this.shatterReq = true;
    this.shatterHasAt = false;
    this.shatterVel.set(0, 0, 0);
    return '💥 the sky lens shatters';
  }

  status(): LensStatus {
    const o = this.ctx.origin.offset;
    return {
      up: this.up,
      phase: this.phase,
      mode: this.modeV,
      width: Math.round(this.widthV * 10) / 10,
      widthName: this.widthName(),
      intensity: Math.round(this.intensityV * 100) / 100,
      focus: this.hasFocus ? { ax: Math.round(this.focus.x + o.x), az: Math.round(this.focus.z + o.z) } : null,
      power: Math.round(this.power * 100) / 100,
      burning: this.burningV,
      cold: this.cold,
      cells: this.heat?.cells ?? 0,
      marks: this.marks?.count ?? 0,
      hp: Math.round(this.hp),
      craze: Math.round(this.craze * 100) / 100,
      panes: this.panes?.live ?? 0,
      cooked: this.heat?.cooked ?? 0,
      sunDeg: Math.round(this.sunDeg),
    };
  }

  // ─────────────────────────────── aim helpers ───────────────────────────────
  aimAbs(out: THREE.Vector3): boolean {
    const ctx = this.ctx;
    const cam = ctx.engine.camera;
    cam.getWorldPosition(_c);
    cam.getWorldDirection(_d);
    let hit = false;
    try {
      const h = ctx.physics.raycast(_c, _d, 2500, AIM, playerBody(ctx) ?? undefined);
      if (h && h.collider.handle !== this.colHandle) {
        out.copy(_c).addScaledVector(_d, h.toi);
        hit = true;
      }
    } catch {
      /* no physics */
    }
    if (!hit && _d.y < -0.02) {
      let t = 0;
      for (let i = 0; i < 100 && t < 3000; i++) {
        t += 4 + t * 0.04;
        _e.copy(_c).addScaledVector(_d, t);
        const g = this.ground(_e.x, _e.z);
        if (_e.y <= g) {
          out.set(_e.x, g, _e.z);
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

  /** A LOCAL ground point `d` m ahead of you. */
  aheadLocal(d: number, out: THREE.Vector3): THREE.Vector3 {
    const ctx = this.ctx;
    const b = playerBody(ctx);
    if (b) {
      const t = b.translation(_tt);
      out.set(t.x, t.y, t.z);
    } else ctx.engine.camera.getWorldPosition(out);
    ctx.engine.camera.getWorldDirection(_e);
    try {
      const f = ctx.vehicle.state?.forward;
      if (ctx.game.mode === 'car' && f && f.lengthSq() > 1e-6) _e.copy(f);
    } catch {
      /* no car */
    }
    _e.y = 0;
    if (_e.lengthSq() < 1e-6) _e.set(0, 0, 1);
    _e.normalize();
    out.addScaledVector(_e, d);
    out.y = this.ground(out.x, out.z);
    return out;
  }

  ground(x: number, z: number): number {
    try {
      const g = this.ctx.world.groundHeightAt(x, z);
      return Number.isFinite(g) ? g : 0;
    } catch {
      return 0;
    }
  }

  private near(p: THREE.Vector3): number {
    const c = this.ctx.engine.camera.position;
    const d = Math.sqrt((p.x - c.x) ** 2 + (p.y - c.y) ** 2 + (p.z - c.z) ** 2);
    return Math.max(0, 1 - d / 1400);
  }

  /** Where the lens hangs for the current focus (LOCAL). */
  private lensTarget(out: THREE.Vector3): THREE.Vector3 {
    const ly = Math.max(0.12, this.L.y);
    const dist = Math.min(LC.maxDistance, LC.height / ly);
    return out.copy(this.focus).addScaledVector(this.L, dist);
  }

  // ─────────────────────────────── collider + D01 ───────────────────────────────
  private addCollider(): void {
    const ctx = this.ctx;
    this.removeCollider();
    try {
      const w = ctx.physics.world;
      const body = w.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(this.C.x, this.C.y, this.C.z));
      const cd = RAPIER.ColliderDesc.cylinder(Math.max(0.6, LC.thickCentre * 0.35), LC.diameter * 0.5)
        .setCollisionGroups(groups(G.WORLD, G.ALL));
      const col = w.createCollider(cd, body);
      ctx.physics.tag(col, { kind: 'misc', material: 'glass' });
      this.body = body;
      this.colHandle = col.handle;
    } catch (err) {
      reportError('[lens] collider', err);
    }
    try {
      const dmg = ctx.damage;
      if (dmg) {
        this.handle = dmg.register({
          kind: 'glass',
          material: 'glass',
          center: this.C,
          radius: LC.diameter * 0.5,
          hp: Infinity,
          colliders: this.colHandle !== -1 ? [this.colHandle] : undefined,
          owner: this,
          onHit: (_h, hit) => {
            if (hit.input.source === 'lens' || hit.input.source === 'lens.pane') return;
            this.damageLens(hit.amount, hit.point);
          },
        });
      }
    } catch (err) {
      reportError('[lens] damage register', err);
    }
  }

  private removeCollider(): void {
    try {
      this.handle?.unregister();
    } catch {
      /* gone */
    }
    this.handle = null;
    if (this.body) {
      try {
        const w = this.ctx.physics.world;
        const b = w.getRigidBody(this.body.handle);
        if (b) w.removeRigidBody(b);
      } catch {
        /* gone */
      }
    }
    this.body = null;
    this.colHandle = -1;
  }

  private damageLens(points: number, at: THREE.Vector3 | null): void {
    if (!(points > 0) || !this.up) return;
    this.hp -= points;
    this.craze = Math.min(1, Math.max(this.craze, 1 - this.hp / LC.hp));
    this.sound.tinkle(0.6);
    if (points >= LC.shatterHit || this.hp <= 0) {
      this.shatterReq = true;
      this.shatterHasAt = !!at;
      if (at) this.shatterAt.copy(at);
      this.shatterVel.set(0, 0, 0);
    }
  }

  // ─────────────────────────────── input ───────────────────────────────
  private wheel(e: WheelEvent): void {
    if (!this.up) return;
    const held = this.ctx.input.isKeyDown('NumpadDivide') || this.mouseL;
    if (!held) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    const d = e.deltaY < 0 ? 1 : -1;
    if (e.shiftKey) this.toast(this.setIntensity(this.intensityV + d * 0.25));
    else if (e.altKey && this.modeV === 'prism') {
      this.prismR = Math.max(15, Math.min(250, this.prismR * (d > 0 ? 1.2 : 1 / 1.2)));
      this.toast(`🌈 prism circle ${Math.round(this.prismR)} m`);
    } else this.stepWidth(d);
  }

  private mouse(e: MouseEvent, down: boolean): void {
    if (e.button !== 0) return;
    if (!down) {
      this.mouseL = false;
      return;
    }
    if (!this.up || this.phone) return;
    const canvas = this.ctx.engine.renderer.domElement;
    if (e.target !== canvas && !document.pointerLockElement) return;
    if (!this.ctx.input.enabled) return;
    this.mouseL = true;
    this.used();
  }

  private stepWidth(d: number): void {
    const ws = LC.widths;
    let i = 0;
    for (let k = 1; k < ws.length; k++) if (Math.abs(ws[k] - this.widthV) < Math.abs(ws[i] - this.widthV)) i = k;
    i = Math.max(0, Math.min(ws.length - 1, i + d));
    this.toast(this.setWidth(ws[i]));
  }

  cycleWidth(): string {
    const ws = LC.widths;
    let i = 0;
    for (let k = 1; k < ws.length; k++) if (Math.abs(ws[k] - this.widthV) < Math.abs(ws[i] - this.widthV)) i = k;
    return this.setWidth(ws[(i + 1) % ws.length]);
  }

  private tapAction(ctrl: boolean): void {
    if (ctrl) {
      this.toast(this.setMode(this.modeV === 'lens' ? 'prism' : 'lens'));
      return;
    }
    if (this.up) this.toast(this.dismiss());
    else this.toast(this.summon(null));
  }

  private input(realDt: number): void {
    const inp = this.ctx.input;
    if (inp.pressed(LENS_ACTION)) {
      this.keyDown = true;
      this.keyT = 0;
      this.keyBurn = false;
      this.used();
    }
    if (this.keyDown) {
      if (inp.held(LENS_ACTION)) {
        this.keyT += realDt;
        if (this.keyT >= TAP && !this.keyBurn) {
          this.keyBurn = true;
          if (!this.up) this.toast(this.summon(null));
        }
      } else {
        this.keyDown = false;
        if (!this.keyBurn) this.tapAction(inp.isKeyDown('ControlLeft') || inp.isKeyDown('ControlRight'));
        this.keyBurn = false;
      }
    }
    // pad POWER while the lens is the god power used last
    const g = this.ctx.features.god;
    const mine = !!g && g.power === 'lens';
    const held = mine && inp.held(POWER_ACTION);
    if (held) {
      if (!this.padDown) {
        this.padDown = true;
        this.padT = 0;
        this.padBurn = false;
      }
      this.padT += realDt;
      if (this.padT >= TAP && !this.padBurn) {
        this.padBurn = true;
        if (!this.up) this.toast(this.summon(null));
      }
      this.pollDpad();
    } else if (this.padDown) {
      this.padDown = false;
      if (!this.padBurn) this.tapAction(false);
      this.padBurn = false;
    }
    if (!this.up) this.touchDown = false;
  }

  private pollDpad(): void {
    let pad: Gamepad | null = null;
    try {
      for (const p of navigator.getGamepads?.() ?? []) if (p && p.connected) {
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
        else this.toast(this.setMode(this.modeV === 'lens' ? 'prism' : 'lens'));
        this.padBurn = true; // a chord, not a tap
      }
      this.padDpad[k] = down;
    }
  }

  private burnOff(): void {
    this.cmdBurn = false;
    this.cmdAt = null;
    this.job = null;
    this.keyBurn = false;
    this.padBurn = false;
    this.mouseL = false;
    this.touchDown = false;
  }

  // ─────────────────────────────── frame ───────────────────────────────
  update(dt: number): void {
    const ctx = this.ctx;
    const realDt = ctx.engine.realDt;
    this.time += dt;
    LU.uT.value += dt;
    this.input(realDt);
    if (this.slowT >= 0) {
      this.slowT -= realDt;
      if (this.slowT < 0) ctx.game.holdTimeScale('lens', null);
    }
    if (this.shatterReq) {
      this.shatterReq = false;
      if (this.up) this.doShatter();
    }
    if (this.phase === 'off') {
      this.updateChip();
      this.sound.loops(0, 0, 0, 0);
      return;
    }
    this.light();
    this.phaseT += dt;
    // night with the plain lens: the light fades, burning stops
    const lensNight = this.cold && this.modeV === 'lens';
    const wantLight = lensNight ? 0 : 1;
    this.lightOn += (wantLight - this.lightOn) * Math.min(1, realDt * 2);
    if (lensNight && this.up && this.time - this.nightToastT > 20) {
      this.nightToastT = this.time;
      this.toast('🔍 no sun: try the Prism for moonlight');
    }
    if (this.phase === 'shattered') {
      this.updateShatter(dt);
      this.updateChip();
      return;
    }
    // aim / jobs → target
    const burning = this.burningNow();
    this.burningV = burning && this.phase === 'up' && this.lightOn > 0.5;
    this.runJob(dt);
    if (!this.job && !this.cmdAt) {
      // the bokeh spot follows the crosshair even when not burning: line it up, then hold
      if (this.aimAbs(_a)) {
        const o = ctx.origin.offset;
        this.target.set(_a.x - o.x, 0, _a.z - o.z);
      }
    }
    // focus follows (lag + max speed)
    const k = 1 - Math.exp(-dt / Math.max(0.02, LC.lag));
    let dx = (this.target.x - this.focus.x) * k;
    let dz = (this.target.z - this.focus.z) * k;
    const step = Math.sqrt(dx * dx + dz * dz);
    const maxS = (this.job?.kind === 'line' ? Math.max(LC.maxSpeed, LC.lineSpeed * 1.5) : LC.maxSpeed) * dt;
    if (step > maxS) {
      dx *= maxS / step;
      dz *= maxS / step;
    }
    this.focus.x += dx;
    this.focus.z += dz;
    this.focus.y = this.ground(this.focus.x, this.focus.z);
    // lens pose
    this.lensTarget(_b);
    if (this.phase === 'in') {
      const u = Math.min(1, this.phaseT / LC.glideIn);
      const e = 1 - Math.pow(1 - u, 3);
      this.C.lerpVectors(this.Cfrom, _b, e);
      if (u >= 1) this.phase = 'up';
    } else if (this.phase === 'out') {
      const u = Math.min(1, this.phaseT / LC.glideOut);
      _c.copy(this.Cfrom).addScaledVector(this.L, 4000);
      this.C.lerpVectors(this.Cfrom, _c, u * u);
      if (u >= 1) {
        this.toOff();
        return;
      }
    } else this.C.lerp(_b, 1 - Math.exp(-dt * 3));
    this.quat.setFromUnitVectors(_up, this.L);
    this.panes.pose(this.C, this.quat);
    if (this.body) {
      this.body.setNextKinematicTranslation(this.C);
      this.body.setNextKinematicRotation(this.quat);
    }
    try {
      this.handle?.setPose(this.C);
    } catch {
      /* d01 */
    }
    // uniforms
    LU.uSun.value.copy(this.L);
    LU.uLight.value = (this.cold ? 0.45 : 1) * Math.max(0.15, this.lightOn) * (this.phase === 'out' ? 1 - Math.min(1, this.phaseT / LC.glideOut) : 1);
    LU.uWarm.value = this.warm;
    LU.uCraze.value += (this.craze - LU.uCraze.value) * Math.min(1, realDt * 6);
    // 20 Hz burn
    this.tickT += dt;
    if (this.tickT >= 0.05) {
      const tdt = Math.min(0.2, this.tickT);
      this.tickT = 0;
      if (this.perfId >= 0) ctx.perf?.begin(this.perfId);
      this.burnTick(tdt);
      if (this.perfId >= 0) ctx.perf?.end(this.perfId);
    }
    this.writeBeams();
    this.marks.flush();
    // sound
    const lv = this.burningV ? this.heat.level : 0;
    this.sound.loops(this.phase === 'out' ? 0 : this.near(this.C) * 0.5 + 0.35, lv, Math.max(0, 1 - this.widthV / 30), this.near(this.focus));
    this.updateChip();
  }

  private burningNow(): boolean {
    return this.keyBurn || this.padBurn || this.mouseL || this.touchDown || this.cmdBurn || (!!this.job && this.job.pen);
  }

  private runJob(dt: number): void {
    const j = this.job;
    if (!j) return;
    const o = this.ctx.origin.offset;
    if (j.kind === 'hold') {
      j.t -= dt;
      this.target.set(j.pts[0] - o.x, 0, j.pts[1] - o.z);
      if (j.t <= 0) this.job = null;
      return;
    }
    // line walk: the focus glides to the start (pen up), then walks the segments (pen up ones at 4× speed)
    const p = j.pts;
    if (!j.started) {
      j.pen = false;
      const d0 = Math.sqrt((this.focus.x + o.x - p[0]) ** 2 + (this.focus.z + o.z - p[1]) ** 2);
      this.target.set(p[0] - o.x, 0, p[1] - o.z);
      if (d0 > 8) return;
      j.started = true;
    }
    const np = p.length / 3;
    const pen0 = j.i < np - 1 && p[j.i * 3 + 5] > 0.5;
    j.s += (pen0 ? j.speed : j.speed * 4) * dt;
    while (j.i < np - 1) {
      const ax = p[j.i * 3];
      const az = p[j.i * 3 + 1];
      const bx = p[j.i * 3 + 3];
      const bz = p[j.i * 3 + 4];
      j.pen = p[j.i * 3 + 5] > 0.5;
      const len = Math.max(0.01, Math.sqrt((bx - ax) ** 2 + (bz - az) ** 2));
      if (j.s <= len) {
        const u = j.s / len;
        this.target.set(ax + (bx - ax) * u - o.x, 0, az + (bz - az) * u - o.z);
        // the focus walks exactly (no lag): it IS the pen
        this.focus.x = this.target.x;
        this.focus.z = this.target.z;
        return;
      }
      j.s -= len;
      j.i++;
    }
    this.job = null;
  }

  /** The foci this tick: beam ends, structure hits, heat, planes, lens rams. */
  private burnTick(dt: number): void {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const prism = this.modeV === 'prism';
    const dim = this.heat.weatherDim();
    const sunK = this.cold ? 0.5 : 1 - this.warm * 0.4;
    const n = prism ? 7 : 1;
    this.prismA += dt * LC.prismSpin * Math.PI * 2;
    const w = prism ? Math.min(this.widthV, 25) : this.widthV;
    const rate = LC.heatRate * Math.pow(2 / Math.max(1, w), LC.widthPow) * this.intensityV * dim * sunK * this.lightOn;
    this.power = this.burningV ? rate / LC.heatRate : 0;
    // a moving pen (line / write jobs) must still leave a mark in one pass: ≥ 5 heat per cell crossed
    const jb = this.job;
    const penRate = jb && jb.kind === 'line' && jb.pen ? Math.max(rate, (5 * jb.speed) / Math.max(2, w)) : rate;
    for (let i = 0; i < 7; i++) {
      const s = this.spots[i];
      if (i >= n) {
        s.on = false;
        continue;
      }
      let fx = this.focus.x;
      let fz = this.focus.z;
      if (prism) {
        const a = this.prismA + (i / 7) * Math.PI * 2;
        fx += Math.cos(a) * this.prismR;
        fz += Math.sin(a) * this.prismR;
      }
      const fy = this.ground(fx, fz);
      s.ax = fx + o.x;
      s.az = fz + o.z;
      s.r = Math.max(0.6, w * 0.5);
      s.rate = penRate;
      s.colour = prism ? i : -1;
      s.cold = this.cold;
      s.on = this.burningV;
      // beam ray: from just under the lens to the focus; the first thing it meets burns
      _a.copy(this.C);
      _b.set(fx, fy, fz).sub(_a);
      const len = _b.length();
      _b.multiplyScalar(1 / Math.max(1e-3, len));
      s.dir.copy(_b);
      _a.addScaledVector(_b, 30);
      s.struct = false;
      s.collider = -1;
      s.hit.set(fx, fy, fz);
      try {
        const h = ctx.physics.raycast(_a, _b, Math.max(1, len - 30 - 1.5), BEAM_HIT);
        if (h && h.collider.handle !== this.colHandle) {
          s.hit.copy(_a).addScaledVector(_b, h.toi);
          if (s.hit.y > fy + 2.5) {
            s.struct = true;
            s.collider = h.collider.handle;
          }
        }
      } catch {
        /* physics */
      }
    }
    this.heat.tick(dt, this.spots); // idle: decay + cars cool
    this.planesTick(dt, n);
  }

  /** Planes crossing a beam burn; planes meeting the lens shatter it. */
  private planesTick(dt: number, n: number): void {
    const ctx = this.ctx;
    const R = LC.diameter * 0.5;
    const sky = ctx.skyTraffic;
    const list = sky?.all() ?? [];
    for (let k = 0; k < list.length; k++) {
      const p = list[k];
      if (p.hit || p.down) continue;
      const P = p.pos;
      // the lens disc
      _c.copy(P).sub(this.C);
      const dn = _c.dot(this.L);
      if (Math.abs(dn) < 16 && this.phase === 'up') {
        _c.addScaledVector(this.L, -dn);
        if (_c.length() < R) {
          sky!.damage(p.id, 'wingL', 600, 'impact');
          sky!.damage(p.id, 'wingR', 600, 'impact');
          sky!.markHit(p);
          this.shatterReq = true;
          this.shatterHasAt = true;
          this.shatterAt.copy(P);
          this.shatterVel.copy(p.vel);
          return;
        }
      }
      if (!this.burningV) continue;
      for (let i = 0; i < n; i++) {
        const s = this.spots[i];
        const t = this.segT(P, s.hit, _e);
        if (t < 0.03 || t > 0.985) continue;
        const r = (R * (n > 1 ? 0.12 : 0.95)) * (1 - t) + s.r * t;
        if (_e.distanceTo(P) > r + 18) continue;
        const conc = 0.25 + 3 * Math.pow(t, 5);
        const side = (P.x - _e.x) * Math.cos(p.yaw) - (P.z - _e.z) * Math.sin(p.yaw) > 0 ? 'wingL' : 'wingR';
        sky!.damage(p.id, side, LC.planeBurn * dt * conc * Math.max(0.2, this.power), 'beam');
      }
    }
    // you, flying
    if (ctx.game.mode === 'plane') {
      const tr = ctx.planes.currentTracked;
      const b = playerBody(ctx);
      if (tr && b) {
        const t0 = b.translation(_tt);
        _d.set(t0.x, t0.y, t0.z);
        _c.copy(_d).sub(this.C);
        const dn = _c.dot(this.L);
        if (Math.abs(dn) < 16 && this.phase === 'up') {
          _c.addScaledVector(this.L, -dn);
          if (_c.length() < R) {
            ctx.breakup.damagePart?.(tr, 'wingL', 400, { kind: 'impact', source: 'lens' });
            this.shatterReq = true;
            this.shatterHasAt = true;
            this.shatterAt.copy(_d);
            const v = b.linvel(_tt);
            this.shatterVel.set(v.x, v.y, v.z);
            return;
          }
        }
        if (this.burningV) {
          for (let i = 0; i < n; i++) {
            const s = this.spots[i];
            const t = this.segT(_d, s.hit, _e);
            if (t < 0.03 || t > 0.985) continue;
            const r = (R * (n > 1 ? 0.12 : 0.95)) * (1 - t) + s.r * t;
            if (_e.distanceTo(_d) > r + 10) continue;
            ctx.breakup.damagePart?.(tr, 'wingL', LC.planeBurn * 0.4 * dt * (0.25 + 3 * Math.pow(t, 5)), { kind: 'beam', source: 'lens' });
          }
        }
      }
    }
  }

  /** Param of the closest point on lens centre → B to P (closest point into out). */
  private segT(P: THREE.Vector3, B: THREE.Vector3, out: THREE.Vector3): number {
    const A = this.C;
    const abx = B.x - A.x;
    const aby = B.y - A.y;
    const abz = B.z - A.z;
    const l2 = abx * abx + aby * aby + abz * abz;
    if (l2 < 1) return -1;
    const t = ((P.x - A.x) * abx + (P.y - A.y) * aby + (P.z - A.z) * abz) / l2;
    out.set(A.x + abx * t, A.y + aby * t, A.z + abz * t);
    return t;
  }

  private writeBeams(): void {
    const g = this.beamGeo;
    const aA = g.getAttribute('aA') as THREE.InstancedBufferAttribute;
    const aB = g.getAttribute('aB') as THREE.InstancedBufferAttribute;
    const aC = g.getAttribute('aC') as THREE.InstancedBufferAttribute;
    const aM = g.getAttribute('aM') as THREE.InstancedBufferAttribute;
    const A = aA.array as Float32Array;
    const B = aB.array as Float32Array;
    const Cc = aC.array as Float32Array;
    const M = aM.array as Float32Array;
    const R = LC.diameter * 0.5;
    const prism = this.modeV === 'prism';
    const n = prism ? 7 : 1;
    const fade = this.phase === 'in' ? Math.min(1, this.phaseT / LC.glideIn) : this.phase === 'out' ? Math.max(0, 1 - this.phaseT / (LC.glideOut * 0.5)) : 1;
    const lit = this.lightOn * fade;
    const burn = this.burningV;
    for (let i = 0; i < 7; i++) {
      const j = i * 4;
      if (i >= n || lit <= 0.01) {
        M[j] = 0;
        M[j + 1] = 0;
        M[j + 2] = 0;
        Cc[j + 3] = 0;
        continue;
      }
      const s = this.spots[i];
      // top: the lens centre (prism: a small ring under the lens)
      if (prism) {
        const a = this.prismA + (i / 7) * Math.PI * 2;
        _c.set(Math.cos(a) * R * 0.08, 0, Math.sin(a) * R * 0.08).applyQuaternion(this.quat);
        A[j] = this.C.x + _c.x;
        A[j + 1] = this.C.y + _c.y;
        A[j + 2] = this.C.z + _c.z;
        A[j + 3] = R * 0.1;
      } else {
        A[j] = this.C.x;
        A[j + 1] = this.C.y;
        A[j + 2] = this.C.z;
        A[j + 3] = R * 0.92;
      }
      // idle (not burning) = a wide harmless bokeh spot
      const r = burn || this.job ? s.r : Math.max(s.r * 2.5, 18);
      B[j] = s.hit.x;
      B[j + 1] = s.hit.y;
      B[j + 2] = s.hit.z;
      B[j + 3] = r;
      if (prism) {
        _col.copy(PRISM[i]);
        if (this.cold) _col.lerp(COLD, 0.6);
      } else if (this.cold) _col.setRGB(0.75, 0.85, 1);
      else _col.setRGB(1, 0.93 - this.warm * 0.3, 0.8 - this.warm * 0.5);
      Cc[j] = _col.r;
      Cc[j + 1] = _col.g;
      Cc[j + 2] = _col.b;
      Cc[j + 3] = lit * (burn ? (this.cold ? 0.8 : 1.3) * Math.min(1.6, 0.6 + this.intensityV * 0.5) : 0.35);
      M[j] = 1;
      M[j + 1] = burn ? Math.max(3, s.r * 2.2) : 0;
      M[j + 2] = r * 1.25;
      M[j + 3] = 0;
    }
    // caustics + ring (shattered only): off here
    for (let i = CAUSTIC0; i < BEAM_SLOTS; i++) {
      M[i * 4] = 0;
      M[i * 4 + 1] = 0;
      M[i * 4 + 2] = 0;
      Cc[i * 4 + 3] = 0;
    }
    aA.needsUpdate = aB.needsUpdate = aC.needsUpdate = aM.needsUpdate = true;
    // motes down beam 0 (plain lens)
    LU.uMA.value.set(A[0], A[1], A[2], A[3]);
    LU.uMB.value.set(B[0], B[1], B[2], B[3]);
    LU.uMOn.value = !prism && burn ? lit : 0;
    this.motes.visible = LU.uMOn.value > 0.01;
  }

  // ─────────────────────────────── shatter ───────────────────────────────
  private doShatter(): void {
    const ctx = this.ctx;
    this.burnOff();
    this.removeCollider();
    this.panes.pose(this.C, this.quat);
    this.panes.start(this.shatterHasAt ? this.shatterAt : null, this.shatterVel);
    this.panes.mesh.visible = true;
    this.phase = 'shattered';
    this.phaseT = 0;
    LU.uSeam.value = 1;
    this.ringC.copy(this.C);
    this.ringT = 0;
    this.sound.shatter();
    try {
      ctx.fx.flash?.(this.C.x, this.C.y, this.C.z, 6, 1.2, 3000);
      ctx.fx.glassShards(this.shatterHasAt ? this.shatterAt : this.C, 80);
    } catch {
      /* fx */
    }
    ctx.events.emit('bigMoment', { position: this.C.clone(), score: 2.0, kind: 'lens.shatter', radius: LC.diameter * 0.5 });
    ctx.game.holdTimeScale('lens', LC.shatterSlow);
    this.slowT = LC.shatterSlowS;
    this.toast('💥 the sky lens shatters: 400 m of glass is coming down');
  }

  private updateShatter(dt: number): void {
    const ctx = this.ctx;
    this.panes.step(dt, (i, at, size, roof, speed) => this.onPaneLand(i, at, size, roof, speed));
    // caustics + ring in the beam mesh
    const g = this.beamGeo;
    const aB = g.getAttribute('aB') as THREE.InstancedBufferAttribute;
    const aC = g.getAttribute('aC') as THREE.InstancedBufferAttribute;
    const aM = g.getAttribute('aM') as THREE.InstancedBufferAttribute;
    const aA = g.getAttribute('aA') as THREE.InstancedBufferAttribute;
    const B = aB.array as Float32Array;
    const Cc = aC.array as Float32Array;
    const M = aM.array as Float32Array;
    const A = aA.array as Float32Array;
    for (let i = 0; i < 7; i++) {
      M[i * 4] = 0;
      M[i * 4 + 1] = 0;
      M[i * 4 + 2] = 0;
      Cc[i * 4 + 3] = 0;
    }
    const P = this.panes;
    const L = this.L;
    let slot = CAUSTIC0;
    const o = ctx.origin.offset;
    this.tickT += dt;
    const doTick = this.tickT >= 0.05;
    let nb = 0;
    for (const s of this.spots) s.on = false;
    for (let i = 0; i < P.n && slot < RING_SLOT; i++) {
      if (!P.alive[i]) continue;
      const x = P.px[i];
      const y = P.py[i];
      const z = P.pz[i];
      const gy = this.ground(x, z);
      const tt = (y - gy) / Math.max(0.12, L.y);
      const sx = x - L.x * tt;
      const sz = z - L.z * tt;
      const sy = this.ground(sx, sz);
      P.normal(i, _c);
      const facing = Math.pow(Math.abs(_c.dot(L)), 6);
      const j = slot * 4;
      A[j] = sx;
      A[j + 1] = sy + 10;
      A[j + 2] = sz;
      A[j + 3] = 0;
      B[j] = sx;
      B[j + 1] = sy;
      B[j + 2] = sz;
      B[j + 3] = 1;
      _col.setHSL((P.hue[i] + this.time * 0.15) % 1, 0.85, 0.65);
      Cc[j] = _col.r;
      Cc[j + 1] = _col.g;
      Cc[j + 2] = _col.b;
      Cc[j + 3] = (this.cold ? 0.5 : 1.4) * facing * this.lightOn;
      M[j] = 0;
      M[j + 1] = 0;
      M[j + 2] = Math.max(4, P.size[i] * 0.3);
      M[j + 3] = 0;
      // the last seconds of its fall: the caustic still burns
      const eta = (y - gy) / Math.max(5, -P.vy[i]);
      if (doTick && !this.cold && eta < LC.causticBurn && facing > 0.3 && nb < 7) {
        const burnSpot = this.spots[nb++];
        burnSpot.on = true;
        burnSpot.ax = sx + o.x;
        burnSpot.az = sz + o.z;
        burnSpot.hit.set(sx, sy, sz);
        burnSpot.dir.set(-L.x, -L.y, -L.z);
        burnSpot.r = 3;
        burnSpot.rate = LC.heatRate * 0.6 * facing;
        burnSpot.colour = -1;
        burnSpot.cold = false;
        burnSpot.struct = false;
      }
      slot++;
    }
    if (doTick) {
      this.heat.tick(Math.min(0.2, this.tickT), this.spots);
      this.tickT = 0;
      for (const s of this.spots) s.on = false;
    }
    for (; slot < RING_SLOT; slot++) {
      M[slot * 4 + 2] = 0;
      Cc[slot * 4 + 3] = 0;
    }
    // the ring of light rushing out
    const j = RING_SLOT * 4;
    if (this.ringT >= 0) {
      this.ringT += ctx.engine.realDt;
      const u = this.ringT / 1.4;
      if (u >= 1) {
        this.ringT = -1;
        M[j + 2] = 0;
        Cc[j + 3] = 0;
      } else {
        A[j] = B[j] = this.ringC.x;
        A[j + 1] = this.ringC.y + 10;
        B[j + 1] = this.ringC.y;
        A[j + 2] = B[j + 2] = this.ringC.z;
        Cc[j] = 1;
        Cc[j + 1] = 0.95;
        Cc[j + 2] = 0.85;
        Cc[j + 3] = (1 - u) * 2.5;
        M[j] = 0;
        M[j + 1] = 0;
        M[j + 2] = 200 + u * 1600;
        M[j + 3] = 1;
      }
    } else {
      M[j + 2] = 0;
      Cc[j + 3] = 0;
    }
    aA.needsUpdate = aB.needsUpdate = aC.needsUpdate = aM.needsUpdate = true;
    this.motes.visible = false;
    this.marks.flush();
    this.sound.loops(0, 0, 0, 0);
    if (P.live <= 0 && this.ringT < 0) this.toOff();
  }

  private onPaneLand(_i: number, at: THREE.Vector3, size: number, roof: boolean, speed: number): void {
    const ctx = this.ctx;
    try {
      ctx.fx.glassShards(at, Math.min(60, 16 + size));
      ctx.fx.dust(at, Math.min(2, 0.6 + size / 40), 0xd8e4ec);
      ctx.damage?.apply({
        position: at.clone(),
        radius: Math.max(4, size * 0.45),
        impulse: Math.min(60000, 1200 * size + speed * 200),
        kind: 'impact',
        damage: 250 + size * 12,
        source: 'lens.pane',
      });
      if (!roof) this.marks.add(at.x, at.y, at.z, Math.max(5, size * 0.5), MK.glass, 0.2);
    } catch (err) {
      reportError('[lens] pane land', err);
    }
    this.sound.tinkle(this.near(at));
  }

  private toOff(): void {
    this.phase = 'off';
    this.phaseT = 0;
    this.removeCollider();
    this.burnOff();
    this.panes.clear();
    this.panes.restMatrices();
    this.panes.mesh.visible = false;
    this.beams.visible = false;
    this.motes.visible = false;
    this.ringT = -1;
    for (const s of this.spots) s.on = false;
  }

  // ─────────────────────────────── director ───────────────────────────────
  private startReveal(): void {
    if (!(LC.revealShot > 0)) return;
    const ctx = this.ctx;
    const rig = ctx.cameraRig;
    if (!rig.setOverride || ctx.game.state !== 'driving') return;
    const shot = new RevealShot(() => this.C);
    shot.dur = LC.revealShot;
    // from near you, low, looking up at where the lens arrives
    ctx.engine.camera.getWorldPosition(shot.eye);
    this.lensTarget(_b);
    _c.copy(_b).sub(shot.eye);
    _c.y = 0;
    if (_c.lengthSq() > 1) _c.normalize();
    shot.eye.addScaledVector(_c, -12);
    shot.eye.y = Math.max(shot.eye.y, this.ground(shot.eye.x, shot.eye.z) + 3);
    this.reveal = shot;
    rig.setOverride(shot);
  }

  private onCookOff(at: THREE.Vector3, chain: number): void {
    const ctx = this.ctx;
    if (chain >= LC.chainCount && this.time - this.chainCutT > 12) {
      this.chainCutT = this.time;
      try {
        ctx.director?.cut?.(at.clone(), { radius: 40, seconds: 4 });
      } catch {
        /* director */
      }
      this.toast(`🔥 chain reaction: ${chain} cars cooked off`);
    }
  }

  // ─────────────────────────────── hud ───────────────────────────────
  private updateChip(): void {
    const show = this.up && this.ctx.game.state === 'driving';
    if (!show) {
      if (this.chip && this.chip.style.display !== 'none') this.chip.style.display = 'none';
      return;
    }
    if (!this.chip) {
      const el = document.createElement('div');
      el.className = 'feat-lens-chip fade-cine';
      el.dataset.feature = 'lens';
      el.style.cssText =
        `position:fixed;left:50%;top:calc(50% + 34px);transform:translateX(-50%);z-index:15;pointer-events:${this.phone ? 'auto' : 'none'};` +
        'font:600 13px/1.3 system-ui,sans-serif;color:#fff6e0;background:rgba(40,22,6,.78);border:1px solid rgba(255,200,110,.6);' +
        'border-radius:12px;padding:4px 10px;white-space:nowrap;text-shadow:0 1px 2px #0008';
      if (this.phone) {
        // tap = next width, long-press = Lens / Prism
        let t0 = 0;
        el.addEventListener('pointerdown', (e) => {
          e.preventDefault();
          e.stopPropagation();
          t0 = performance.now();
        });
        el.addEventListener('pointerup', (e) => {
          e.preventDefault();
          e.stopPropagation();
          if (performance.now() - t0 > 450) this.toast(this.setMode(this.modeV === 'lens' ? 'prism' : 'lens'));
          else this.toast(this.cycleWidth());
        });
      }
      document.body.appendChild(el);
      this.chip = el;
    }
    const pw = Math.round(this.power * 100);
    const sig = `${this.widthName()}|${Math.round(this.widthV)}|${this.modeV}|${this.cold ? 1 : 0}|${this.burningV ? pw : -1}|${Math.round(this.intensityV * 4)}|${Math.round(this.craze * 10)}`;
    if (sig !== this.chipSig) {
      this.chipSig = sig;
      const mode = this.modeV === 'prism' ? (this.cold ? '🌙 MOON PRISM' : '🌈 PRISM') : '☀ LENS';
      const hint = this.phone ? ' · tap = width, hold = prism' : ' · wheel = width';
      const burn = this.burningV ? ` · 🔥 ${pw} %` : '';
      const cr = this.craze > 0.05 ? ` · 💔 ${Math.round(this.craze * 100)} %` : '';
      this.chip.textContent = `🔍 ${this.widthName()} ${Math.round(this.widthV)} m · ${mode}${this.intensityV !== 1 ? ` · ×${this.intensityV.toFixed(2)}` : ''}${burn}${cr}${hint}`;
    }
    if (this.chip.style.display === 'none') this.chip.style.display = '';
  }

  /** Every frame in every state: the chip goes away in menus / pause. */
  uiUpdate(): void {
    if (this.chip && this.ctx.game.state !== 'driving' && this.chip.style.display !== 'none') this.chip.style.display = 'none';
  }

  // ─────────────────────────────── lifecycle ───────────────────────────────
  private shift(dx: number, dz: number): void {
    this.C.x -= dx;
    this.C.z -= dz;
    this.Cfrom.x -= dx;
    this.Cfrom.z -= dz;
    this.focus.x -= dx;
    this.focus.z -= dz;
    this.target.x -= dx;
    this.target.z -= dz;
    this.ringC.x -= dx;
    this.ringC.z -= dz;
    for (const s of this.spots) {
      s.hit.x -= dx;
      s.hit.z -= dz;
    }
    this.panes?.shift(dx, dz);
    // the beams / motes are rewritten from these every frame
  }

  /** `physicsBudget.cleanup` / god menu "Clean up world": the lens goes, marks and heat too. */
  cleanup(): void {
    if (this.phase !== 'off') this.toOff();
    this.heat?.clear();
    this.marks?.clear();
  }

  json(): unknown {
    return this.status();
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    window.removeEventListener('wheel', this.onWheel, { capture: true });
    window.removeEventListener('mousedown', this.onDown, true);
    window.removeEventListener('mouseup', this.onUp, true);
    if (this.slowT >= 0) this.ctx.game.holdTimeScale('lens', null);
    if (this.reveal && this.ctx.cameraRig.override === this.reveal) this.ctx.cameraRig.setOverride?.(null, 0.5);
    this.removeCollider();
    this.sound.dispose();
    this.marks?.dispose();
    this.panes?.dispose();
    if (this.beams) {
      this.beams.removeFromParent();
      this.beamGeo.dispose();
    }
    if (this.motes) {
      this.motes.removeFromParent();
      this.motes.geometry.dispose();
    }
    this.chip?.remove();
    this.chip = null;
  }
}
