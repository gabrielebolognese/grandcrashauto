/**
 * FR-0031 · RENDER ANY CAMERA LATER: plays a tape (Recorder.ts) without simulating anything.
 *
 * The game's own world is taken out of the scene and the recorded one is rebuilt from the file: the same geometry
 * buffers, materials (with the shader sources their hooks produced), uniform values, textures, lights and fog, on the
 * same renderer, the same post chain. Each film frame = "apply the changes up to tick n, place the camera, render".
 * Nothing of the game steps: no physics, no update, no random numbers. Two renders of the same tape are the same run.
 *
 * Cameras (Cams below): the take's own camera as it was recorded (`main`), every extra camera of the take by its name,
 * and new ones: a fixed / moving tripod, a camera that rides with what the player controlled, an orbit.
 * What rides on the camera (sky dome, ocean grid, rain volume, lens drops) and the uniforms that carry it are moved to
 * the camera that is being drawn.
 */
import * as THREE from 'three';
import { LIVE_PIP, PipRenderer, type PipView } from '../../camera/pip/PipRenderer';
import { Engine } from '../../core/Engine';
import { prewarm } from '../../core/warm';
import { HEAT_N, HEAT_WORLD, HeatDirect, type HeatSink } from '../../fx/blast/HeatHaze';
import type { GameContext } from '../../game/contracts';
import { aspectFov, blendMat, continuous, degenerate, mixPose, mixSub, projectHeat } from './extras';
import {
  arrOf, KIND_END, KIND_HEAD, KIND_TICK, TapeReader,
  type BufDef, type Enc, type GeoDef, type LightDef, type MatDef, type ObjDef, type PipDef, type TapeHead, type TapeRecord, type TexDef, type TickJson,
} from './format';
import { CAM_POS, CAM_PROJ, CAM_PROJ_INV, CAM_VIEW, CAM_VIEW_PROJ, CAM_WORLD } from './Recorder';

type Any = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
type Cell = { value: unknown };
type Arr = ArrayBufferView & ArrayLike<number> & { set(a: ArrayLike<number>, o?: number): void; length: number };

interface BufP {
  def: BufDef;
  arr: Arr;
  /** BufferAttribute / InterleavedBuffer (null = a raw array). */
  attr: Any | null;
  geos: Set<number>;
  objs: Set<number>;
  /** Called after its data changed (bone / batch textures, instance bounds). */
  hooks: (() => void)[];
  /** Instance matrices (blended between ticks) · bone matrices of a skinned mesh (blended element by element). */
  inst: boolean;
  skin: boolean;
  /** Instance matrices: the data one tick before its last update (range ps, pc elements; made on tick pt). */
  prev: Float32Array | null;
  ps: number;
  pc: number;
  pt: number;
  /**
   * FR-0031-c · where places (x y z) sit in this buffer when it holds them: a `position` attribute a system rewrites
   * every tick (CPU particles, trails, ropes, cloth) or a per-instance place. null = it holds none; `pn` = how many
   * geometries used the buffer when that was worked out (-1 = not yet).
   */
  pos: { st: number; of: number[] } | null;
  pn: number;
}
/** The next tick, read ahead and not applied yet: what moves is drawn between the current tick and this one. */
interface Ahead {
  recs: TapeRecord[];
  /** Its tables below were made against the current tick. */
  ready: boolean;
  /** The floating origin is the same on both ticks (else every number jumps: nothing is blended). */
  same: boolean;
  /** World matrices: ids, the next tick's, the current tick's, and per object 1 = blend it. */
  mx: { ids: Uint32Array; next: Float32Array; base: Float32Array; how: Uint8Array }[];
  /** Instance / bone buffers: elements [at, at + base.length) of p.arr now and on the next tick. */
  bufs: { p: BufP; at: number; base: Float32Array; next: Float32Array; how: Uint8Array | null }[];
  /** FR-0031-c · place buffers (particles, trails): items of `st` elements from `at`; how = one bit per place in the item that is blended. */
  pts: { p: BufP; at: number; base: Float32Array; next: Float32Array; st: number; of: number[]; how: Uint8Array }[];
  /** Shader clocks. */
  cells: { c: Cell; a: number; b: number }[];
  lights: { l: Any; a: number[]; b: number[] }[];
  cam: number[] | null;
  cams: Record<string, number[]> | null;
  sub: number[] | null;
  sf: number[] | null;
}
interface HookP {
  priv: Record<string, Cell>;
  feed: Record<string, Cell>;
}
interface Rider {
  o: THREE.Object3D;
  mode: number;
  base: Float32Array;
  /** The recorded camera (position, quaternion) when `base` was recorded. */
  cam: Float64Array;
}

export interface ReplayCamInfo {
  name: string;
  spec: string;
  ok: boolean;
  reply: string;
}

export interface ReplayInfo {
  ok: boolean;
  error: string | null;
  ticks: number;
  tickS: number;
  seconds: number;
  game: number | string;
  quality: string;
  take: Record<string, unknown>;
  /** The cameras the take recorded (always `main`, then its extra cameras). */
  recorded: string[];
  objects: number;
}

const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _p = new THREE.Vector3();
const _t = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _s = new THREE.Vector3(1, 1, 1);
const _up = new THREE.Vector3(0, 1, 0);
const _fw = new THREE.Vector3();
const _size = new THREE.Vector2();
/** Uniform names that are a clock (blended between ticks when they simply ran on). */
const CLOCK = /time|clock|^u?now$/i;
/** FR-0031-c · attribute names that hold a place per instance (the plain `position` attribute is handled by name). */
const PLACE = /pos|offset|origin|cent(er|re)|translat|^[ai]?p$/i;
/** Place buffers bigger than this are not blended (a whole terrain being rewritten is not a particle system). */
const PLACE_MAX = 400000;
/** Mounts of a tape that has none (recorded before FR-0031-b): a car's hood eye and rear fender. */
const MOUNTS = [0, 1.05, 1.0, 1.25, 0.6, -1.5, 0.55, 0.7, 20, 70, 55];

const num = (s: string | undefined): number => (s !== undefined && s !== '' && Number.isFinite(Number(s)) ? Number(s) : NaN);

/** One camera of a replay: `solve` gives its pose for a film frame (frames are asked in order). */
class Cam {
  kind: 'main' | 'rec' | 'fixed' | 'track' | 'orbit' | 'cockpit' | 'wing' = 'main';
  /** The take's picture-in-picture inset over this camera's picture (null = only over the take's own camera). */
  pip: boolean | null = null;
  /** The heat shimmer over blasts. */
  haze = true;
  readonly pos = new THREE.Vector3();
  readonly quat = new THREE.Quaternion();
  fov = 50;
  near = 0.3;
  /** FR-0031-c · draw only / all but the things whose material name or owner contains this ('' = everything). */
  only = '';
  without = '';
  private fovSet = NaN;
  private roll = 0;
  private rec = '';
  // fixed
  private at: [number, number, number, boolean] = [0, 0, 0, false];
  private to: [number, number, number, boolean] | null = null;
  private over = 0;
  private from = 0;
  private look: [number, number, number, boolean] | 'me' | null = null;
  // track / orbit
  private side = 'behind';
  private dist = 9;
  private up = 2.4;
  private spin = 10;
  private a0 = 30;
  private yaw = NaN;

  constructor(readonly name: string, readonly spec: string) {}

  /** '' = understood, else what is wrong with the spec. */
  parse(recorded: string[]): string {
    const w = this.spec.trim().toLowerCase().split(/\s+/).filter(Boolean);
    while (w.length && (w[0] === 'freecam' || w[0] === 'free' || w[0] === 'cam' || w[0] === 'camera')) w.shift();
    if (!w.length || w[0] === 'main' || w[0] === 'take') {
      this.kind = 'main';
      w.shift();
    } else if (recorded.includes(w[0]) && w[0] !== 'main') {
      this.kind = 'rec';
      this.rec = w.shift()!;
    } else if (w[0] === 'at' || w[0] === 'look') this.kind = 'fixed';
    else if (w[0] === 'track' || w[0] === 'follow' || w[0] === 'chase' || w[0] === 'hood' || w[0] === 'side') {
      this.kind = 'track';
      const k = w.shift()!;
      if (k === 'hood') {
        this.side = 'front';
        this.dist = 0.4;
        this.up = 1.25;
      } else if (k === 'side') this.side = 'side';
    } else if (w[0] === 'orbit') {
      this.kind = 'orbit';
      this.dist = 14;
      this.up = 4;
      w.shift();
    } else if (w[0] === 'cockpit' || w[0] === 'pit' || w[0] === 'wing' || w[0] === 'fender') {
      this.kind = w[0] === 'cockpit' || w[0] === 'pit' ? 'cockpit' : 'wing';
      w.shift();
    } else if (w[0] === 'frame' || w[0] === 'here') {
      return `"${w[0]}" is a camera of the live game: name it in the take (cams add ${this.name} …), the replay then has it as "${this.name}"`;
    } else return `unknown camera "${w[0]}": main · <a camera of the take> · at X Z up H look X Z | look me [to X Z up H over S] · track side|behind|front|left dist D up H · orbit dist D up H spin S · cockpit · wing`;
    const point = (i: number): [[number, number, number, boolean], number] | null => {
      const a = num(w[i]), b = num(w[i + 1]), c = num(w[i + 2]);
      if (Number.isNaN(a) || Number.isNaN(b)) return null;
      if (!Number.isNaN(c)) return [[a, b, c, true], i + 3];
      if (w[i + 2] === 'up' && !Number.isNaN(num(w[i + 3]))) return [[a, num(w[i + 3]), b, false], i + 4];
      return [[a, NaN, b, false], i + 2];
    };
    for (let i = 0; i < w.length; ) {
      const k = w[i];
      const v = num(w[i + 1]);
      if (k === 'at' || k === 'to') {
        const p = point(i + 1);
        if (!p) return `"${k}" needs a point: ${k} X Z up H (or X Y Z)`;
        if (k === 'at') this.at = p[0];
        else this.to = p[0];
        if (this.kind !== 'fixed') this.kind = 'fixed';
        i = p[1];
      } else if (k === 'look') {
        if (w[i + 1] === 'me' || w[i + 1] === 'subject') {
          this.look = 'me';
          i += 2;
        } else {
          const p = point(i + 1);
          if (!p) return '"look" needs a point (look X Z up H) or "look me"';
          this.look = p[0];
          i = p[1];
        }
      } else if (k === 'me') i++;
      else if (k === 'pip' || k === 'inset' || k === 'nopip' || k === 'clean') {
        this.pip = k === 'pip' || k === 'inset';
        i++;
      } else if (k === 'only' || k === 'without') {
        // FR-0031-c · a layer of the picture: only / without the things whose material or owner is named like this
        if (!w[i + 1]) return `"${k}" needs a name: ${k} fx (materials and owners named like it; tape-info --mat lists them)`;
        if (k === 'only') this.only = w[i + 1];
        else this.without = w[i + 1];
        i += 2;
      } else if (k === 'nohaze' || k === 'noheat' || k === 'haze' || k === 'heat') {
        this.haze = k === 'haze' || k === 'heat';
        i++;
      } else if (k === 'side' || k === 'left' || k === 'right' || k === 'behind' || k === 'back' || k === 'front' || k === 'ahead' || k === 'low' || k === 'high' || k === 'top') {
        if (k === 'low') this.up = 0.6;
        else if (k === 'high') this.up = this.dist * 0.7;
        else if (k === 'top') {
          this.side = 'top';
          this.up = Math.max(this.up, 30);
        } else this.side = k === 'back' ? 'behind' : k === 'ahead' ? 'front' : k === 'right' ? 'side' : k;
        i++;
      } else if (Number.isNaN(v)) return `"${k}" needs a number`;
      else {
        if (k === 'fov') this.fovSet = Math.min(140, Math.max(4, v));
        else if (k === 'roll') this.roll = (v * Math.PI) / 180;
        else if (k === 'dist' || k === 'distance') this.dist = Math.max(0.2, v);
        else if (k === 'up' || k === 'height') this.up = v;
        else if (k === 'spin') this.spin = v;
        else if (k === 'angle' || k === 'start') this.a0 = v;
        else if (k === 'over') this.over = Math.max(0, v);
        else if (k === 'from' || k === 'after') this.from = Math.max(0, v);
        else return `unknown camera word "${k}"`;
        i += 2;
      }
    }
    if (this.kind === 'fixed' && Number.isNaN(this.at[0])) return 'a fixed camera needs "at X Z up H"';
    return '';
  }

  describe(): string {
    return this.kind === 'main' ? "the take's own camera, as recorded" : this.kind === 'rec' ? `the take's camera "${this.rec}", as recorded` : this.kind === 'fixed' ? (this.to ? 'a moving tripod' : 'a fixed camera') : this.kind === 'orbit' ? 'an orbit around what the player controlled'
      : this.kind === 'cockpit' ? 'the cockpit of what the player controlled (a car: on its hood), rolling and pitching with it' : this.kind === 'wing' ? 'on the wing of what the player controlled (a car: its rear fender), looking ahead' : `rides with what the player controlled (${this.side})`;
  }

  /** t = film seconds, dt = since the last frame. False = no picture (a recorded camera that did not exist yet). */
  solve(p: TapePlayer, t: number, dt: number): boolean {
    const rc = this.kind === 'rec' ? p.vCams[this.rec] : p.vCam;
    this.fov = Number.isNaN(this.fovSet) ? p.vCam[7] || 50 : this.fovSet;
    this.near = p.vCam[8] || 0.3;
    if (this.kind === 'main' || this.kind === 'rec') {
      if (!rc) return false;
      this.pos.set(rc[0], rc[1], rc[2]);
      this.quat.set(rc[3], rc[4], rc[5], rc[6]);
      if (Number.isNaN(this.fovSet)) this.fov = rc[7];
      this.near = rc[8] || this.near;
    } else if (this.kind === 'cockpit' || this.kind === 'wing') {
      // mounted on the recorded body: it rolls, pitches and shakes with it
      const f = p.frameNow();
      const m = p.mounts;
      const aspect = p.aspect();
      _p.set(f[0], f[1], f[2]);
      _q.set(f[3], f[4], f[5], f[6]);
      if (this.kind === 'cockpit') {
        this.pos.set(m[0], m[1], m[2]).applyQuaternion(_q).add(_p);
        // (a camera looks down -Z, a nose points +Z)
        this.quat.copy(_q).multiply(_q2.setFromAxisAngle(_up.set(0, 1, 0), Math.PI));
        if (Number.isNaN(this.fovSet)) this.fov = aspectFov(m[9] || 70, aspect);
      } else {
        this.pos.set(m[3], m[4], m[5]).applyQuaternion(_q).add(_p);
        _t.set(m[6], m[7], m[8]).applyQuaternion(_q).add(_p);
        _m.lookAt(this.pos, _t, _up.set(0, 1, 0).applyQuaternion(_q));
        this.quat.setFromRotationMatrix(_m);
        if (Number.isNaN(this.fovSet)) this.fov = aspectFov(m[10] || 58, aspect);
      }
      this.near = 0.08;
    } else {
      const sub = p.vSub;
      _t.set(sub[0], sub[1] + 1, sub[2]);
      if (this.kind === 'fixed') {
        p.local(this.at, 1.6, this.pos);
        if (this.to) {
          const k = this.over > 0 ? Math.min(1, Math.max(0, (t - this.from) / this.over)) : t >= this.from ? 1 : 0;
          const e = k * k * (3 - 2 * k);
          p.local(this.to, 1.6, _p);
          this.pos.lerp(_p, e);
        }
        // (no look-at, or "look me": toward what the player controlled)
        if (this.look && this.look !== 'me') p.local(this.look, 0, _t);
      } else {
        // heading of the subject: where it moves, else where it faces
        const sp = Math.sqrt(sub[3] * sub[3] + sub[5] * sub[5]);
        const want = sp > 1.5 ? Math.atan2(sub[3], sub[5]) : sub[6];
        if (Number.isNaN(this.yaw)) this.yaw = want;
        else {
          let d = want - this.yaw;
          d = Math.atan2(Math.sin(d), Math.cos(d));
          this.yaw += d * (1 - Math.exp(-Math.max(0, dt) * 3.5));
        }
        let a = this.yaw;
        if (this.kind === 'orbit') a = ((this.a0 + this.spin * t) * Math.PI) / 180;
        else if (this.side === 'behind') a += Math.PI;
        else if (this.side === 'side') a -= Math.PI / 2;
        else if (this.side === 'left') a += Math.PI / 2;
        const d = this.side === 'top' && this.kind === 'track' ? 0.01 : this.dist;
        this.pos.set(sub[0] + Math.sin(a) * d, sub[1] + this.up, sub[2] + Math.cos(a) * d);
        if (this.kind === 'track' && this.side === 'front' && this.dist < 2) {
          // a mount: looks where the subject goes
          _t.set(sub[0] + Math.sin(this.yaw) * 30, sub[1] + this.up - 1.5, sub[2] + Math.cos(this.yaw) * 30);
        }
      }
      _fw.subVectors(_t, this.pos);
      if (_fw.lengthSq() < 1e-8) _fw.set(0, 0, 1);
      // straight down / up: any horizon will do
      _up.set(0, 1, 0);
      if (Math.abs(_fw.y) > 0.999 * _fw.length()) _up.set(0, 0, 1);
      _m.lookAt(this.pos, _t, _up);
      this.quat.setFromRotationMatrix(_m);
    }
    if (this.roll !== 0) this.quat.multiply(_q2.setFromAxisAngle(_fw.set(0, 0, 1), this.roll));
    return true;
  }
}

export class TapePlayer {
  head: TapeHead | null = null;
  error: string | null = null;
  /** The last tick applied (-1 = none). */
  tick = -1;
  ended = false;
  private reader: TapeReader | null = null;
  private readonly root = new THREE.Group();
  private readonly strs = new Map<number, string>();
  private readonly bufs = new Map<number, BufP>();
  private readonly geos = new Map<number, THREE.BufferGeometry>();
  private readonly geoDefs = new Map<number, GeoDef>();
  private readonly texs = new Map<number, THREE.Texture>();
  private readonly cells = new Map<number, Cell>();
  private readonly mats = new Map<number, THREE.Material>();
  private readonly hooks = new Map<number, HookP>();
  private readonly objs = new Map<number, Any>();
  private readonly objDefs = new Map<number, ObjDef>();
  private readonly lights = new Map<number, Any>();
  private readonly riders = new Map<number, Rider>();
  private readonly bound = new Map<number, number>();
  private readonly fallback = new THREE.MeshBasicMaterial({ color: 0xff00ff });
  private targets: THREE.WebGLRenderTarget[] = [];
  /** Recorded state of the tick: main camera, extra cameras, subject, origin offset. */
  recCam: number[] = [0, 0, 0, 0, 0, 0, 1, 50, 0.3, 4000];
  recCams: Record<string, number[]> = {};
  sub: number[] = [0, 0, 0, 0, 0, 0, 0];
  org: [number, number] = [0, 0];
  private ground: Float32Array | null = null;
  private cams: Cam[] = [];
  private attached = false;
  /**
   * Live playback (the frozen game's own loop draws the tape): the live environment still writes fog, exposure and
   * background every frame, so the tape's are put back right before each render.
   */
  live = false;
  private hooked = false;
  private saved: { children: THREE.Object3D[]; hidden: THREE.Object3D[]; fog: unknown; bg: unknown; env: unknown; exposure: number; clear: THREE.Color; cam: number[] } | null = null;
  private lastT = 0;
  /** Points of the take's event log to find in each camera's frame: film frame, ABSOLUTE x, y, z → px per camera. */
  private marks: { f: number; x: number; y: number; z: number; at: Record<string, [number, number] | null> }[] = [];
  private markAt = 0;
  private lastSc: Record<string, Enc> | null = null;
  /** Renders made, tape bytes read. */
  drawn = 0;
  // ── FR-0031-b: between ticks ──
  /** Draw what moves between the current tick and the next one (frames that fall between two ticks). */
  smooth = true;
  /** FR-0031-c · also draw rewritten places (CPU particles, trails, ropes) between the ticks. */
  places = true;
  /** FR-0031-c · what the pictures between ticks moved so far: bodies · instances · bones · places (counted once per tick). */
  readonly mixed = { bodies: 0, instances: 0, bones: 0, places: 0 };
  /** FR-0031-c · the tape second of every film frame of a render with its own timing (slow motion, a time ramp); null = frame / fps. */
  private warp: Float64Array | null = null;
  private ahead: Ahead | null = null;
  private sawEnd = false;
  private blended = false;
  /** The tick being applied. */
  private applying = 0;
  /** Per object id: where it was before its last matrix (x, y, z) and the tick of that matrix. */
  private mot = new Float32Array(4096 * 4);
  private readonly clocks = new Set<number>();
  private readonly lightS = new Map<number, number[]>();
  private prevCam: number[] | null = null;
  private prevCams: Record<string, number[]> = {};
  private prevSub: number[] | null = null;
  private prevSf: number[] | null = null;
  /** What the cameras solve from: the recorded tick, or the blend toward the next one. */
  vCam: number[] = this.recCam;
  vCams: Record<string, number[]> = this.recCams;
  vSub: number[] = this.sub;
  private vSf: number[] | null = null;
  private readonly tmpCam: number[] = [];
  private readonly tmpCams: Record<string, number[]> = {};
  private readonly tmpSub: number[] = [];
  private readonly tmpSf: number[] = [];
  private readonly tmpFrame: number[] = [0, 0, 0, 0, 0, 0, 1];
  /** Seconds past the current tick the picture is at. */
  private fracS = 0;
  /** Live playback: the pose aim() solved last (the camera override hands it to the rig). */
  readonly aimed = { pos: new THREE.Vector3(), quat: new THREE.Quaternion(), fov: 50 };
  /** The body of what the player controlled (px py pz qx qy qz qw), null = a tape without it. Its camera mounts. */
  private sf: number[] | null = null;
  mounts: number[] = MOUNTS;
  // ── FR-0031-b: on top of the scene ──
  private heat: number[] | null = null;
  private readonly heatUni = new Float32Array(HEAT_N * 4);
  private direct: HeatDirect | null = null;
  private drawing: Cam | null = null;
  private pipDefs: PipDef[] = [];
  private pipR: PipRenderer | null = null;
  private readonly pipViews: PipView[] = [];
  private readonly pipSeen = [-2, -2, -2, -2];
  private readonly pipReady = [false, false, false, false];
  private strangers: THREE.Object3D[] = [];
  private readonly matted: Any[] = [];
  /** What the picture-in-picture passes need: the things that ride on the camera, at THEIR camera, then back. */
  private readonly place = (cam: THREE.PerspectiveCamera | null): void => this.ride(cam ?? this.ctx.engine.camera);
  /** Live playback: the game's own render drew the frame: the recorded inset goes over it. */
  private readonly liveOver = (): void => {
    if (!this.live || !this.attached) return;
    const c = this.cams[0];
    if (c && (c.pip ?? c.kind === 'main')) this.drawPip();
  };

  constructor(private readonly ctx: GameContext) {
    this.root.name = 'scenetape.replay';
    this.root.userData.owner = 'scenetape';
    this.root.matrixAutoUpdate = false;
  }

  get open(): boolean {
    return this.reader !== null;
  }

  get bytes(): number {
    return this.reader?.bytes ?? 0;
  }

  // ── opening ──
  async load(stream: ReadableStream<Uint8Array>, live = false): Promise<ReplayInfo> {
    this.close();
    this.error = null;
    this.live = live;
    this.reader = new TapeReader(stream.getReader());
    try {
      const rec = await this.reader.next();
      if (!rec || rec.kind !== KIND_HEAD) throw new Error('the replay file has no header');
      const h = (this.head = rec.json as TapeHead);
      if (h.version !== 1) throw new Error(`this replay file is version ${h.version}: this game reads version 1 (film it with the game version that recorded it)`);
      if (h.ground) this.ground = arrOf('Float32Array', rec.bin, h.ground.off, h.ground.n * h.ground.n, true) as unknown as Float32Array;
      this.attach();
      await this.seek(0);
      this.view(null, 0);
      // every program of the first tick compiles now, in the background of the GPU process, not one by one in frame 0
      // (the whole scene, not the replay's root: three would count the root's lights twice and compile for nothing)
      await prewarm(this.ctx, this.ctx.engine.scene, 240000);
      if (!this.cams.length) this.setCams([{ name: 'main', spec: 'main' }]);
    } catch (err) {
      this.error = String((err as Error)?.message ?? err);
      this.close();
    }
    return this.info();
  }

  info(): ReplayInfo {
    const h = this.head;
    const ticks = h?.ticks ?? 0;
    return {
      ok: !this.error && !!h, error: this.error, ticks, tickS: h?.tickS ?? 1 / 30, seconds: ticks * (h?.tickS ?? 1 / 30), game: h?.game ?? 0, quality: h?.quality ?? '',
      take: h?.take ?? {}, recorded: ['main', ...Object.keys(this.recCams)], objects: this.objs.size,
    };
  }

  /** The cameras to draw, in film order (the first one renders the sun's shadows). */
  setCams(list: { name: string; spec: string }[]): ReplayCamInfo[] {
    const out: ReplayCamInfo[] = [];
    const cams: Cam[] = [];
    const rec = ['main', ...Object.keys(this.recCams)];
    for (const c of list) {
      const cam = new Cam(c.name, c.spec);
      const err = cam.parse(rec);
      out.push({ name: c.name, spec: c.spec, ok: !err, reply: err ? 'error: ' + err : cam.describe() });
      if (!err) cams.push(cam);
    }
    // (a list with nothing usable keeps the cameras that were drawing: `tape cam <typo>` must not blind a live replay)
    if (cams.length || !this.cams.length) this.cams = cams;
    this.lastT = 0;
    return out;
  }

  /** FR-0031-c · film frame n of this render shows tape second list[n] (never backwards: the tape is read forward only). null = off. */
  setWarp(list: number[] | null): number {
    if (!list || !list.length) {
      this.warp = null;
      return 0;
    }
    const w = new Float64Array(list.length);
    let last = 0;
    for (let i = 0; i < w.length; i++) {
      const v = Number(list[i]);
      last = w[i] = Number.isFinite(v) && v > last ? v : last;
    }
    this.warp = w;
    return w.length;
  }

  camNames(): string[] {
    return this.cams.map((c) => c.name);
  }

  /** Events to locate while rendering (sorted by film frame f; x / z ABSOLUTE). marked() returns their places. */
  setMarks(list: { f: number; x: number; y: number; z: number }[]): number {
    this.marks = list.map((m) => ({ f: m.f | 0, x: +m.x, y: +m.y, z: +m.z, at: {} })).sort((a, b) => a.f - b.f);
    this.markAt = 0;
    return this.marks.length;
  }

  /** Per mark (in film-frame order): { f, at: { camera: [px, py] | null } } in the frame size of this render. */
  marked(): { f: number; x: number; y: number; z: number; at: Record<string, [number, number] | null> }[] {
    return this.marks;
  }

  private mark(frame: number, name: string, cam: THREE.PerspectiveCamera): void {
    const ms = this.marks;
    while (this.markAt < ms.length && ms[this.markAt].f < frame) this.markAt++;
    if (this.markAt >= ms.length || ms[this.markAt].f !== frame) return;
    const gl = this.ctx.engine.renderer.getContext();
    const W = gl.drawingBufferWidth, H = gl.drawingBufferHeight;
    for (let k = this.markAt; k < ms.length && ms[k].f === frame; k++) {
      const m = ms[k];
      _p.set(m.x - this.org[0], m.y, m.z - this.org[1]).project(cam);
      const inside = _p.z > -1 && _p.z < 1 && Math.abs(_p.x) <= 1 && Math.abs(_p.y) <= 1;
      m.at[name] = inside ? [Math.round((_p.x * 0.5 + 0.5) * W), Math.round((0.5 - _p.y * 0.5) * H)] : null;
    }
  }

  /** ABSOLUTE point ([x, y | up | NaN, z, y is absolute?]) → local scene coordinates at the current tick. */
  local(p: [number, number, number, boolean], defUp: number, out: THREE.Vector3): THREE.Vector3 {
    const y = p[3] ? p[1] : this.groundAt(p[0], p[2]) + (Number.isNaN(p[1]) ? defUp : p[1]);
    return out.set(p[0] - this.org[0], y, p[2] - this.org[1]);
  }

  groundAt(ax: number, az: number): number {
    const g = this.head?.ground;
    const d = this.ground;
    if (!g || !d) return this.sub[1];
    const n = g.n;
    const fx = Math.min(n - 1.001, Math.max(0, (ax - g.x0) / g.step));
    const fz = Math.min(n - 1.001, Math.max(0, (az - g.z0) / g.step));
    const ix = Math.floor(fx), iz = Math.floor(fz);
    const tx = fx - ix, tz = fz - iz;
    const a = d[iz * n + ix], b = d[iz * n + ix + 1], c = d[(iz + 1) * n + ix], e = d[(iz + 1) * n + ix + 1];
    const v = (a * (1 - tx) + b * tx) * (1 - tz) + (c * (1 - tx) + e * tx) * tz;
    return Number.isFinite(v) ? v : this.sub[1];
  }

  // ── the scene swap ──
  private attach(): void {
    if (this.attached) return;
    const e = this.ctx.engine;
    const sc = e.scene;
    const cam = e.camera;
    const children = sc.children.filter((c) => c !== cam);
    const hidden: THREE.Object3D[] = [];
    for (const c of cam.children) if (c.visible) {
      c.visible = false;
      hidden.push(c);
    }
    this.saved = {
      children, hidden, fog: sc.fog, bg: sc.background, env: sc.environment, exposure: e.renderer.toneMappingExposure, clear: e.renderer.getClearColor(new THREE.Color()),
      cam: [cam.position.x, cam.position.y, cam.position.z, cam.quaternion.x, cam.quaternion.y, cam.quaternion.z, cam.quaternion.w, cam.fov, cam.near, cam.far],
    };
    for (const c of children) sc.remove(c);
    sc.add(this.root);
    if (!this.hooked) {
      this.hooked = true;
      type Hook = (...a: unknown[]) => void;
      const s = sc as unknown as { onBeforeRender: Hook; onAfterRender: Hook };
      const before = s.onBeforeRender;
      const after = s.onAfterRender;
      const self = this;
      s.onBeforeRender = function (this: unknown, ...a: unknown[]) {
        if (self.attached) {
          if (self.live && self.lastSc) self.sceneState(self.lastSc, EMPTY);
          self.sweep();
          if (a[2] === self.ctx.engine.camera) {
            self.heatFor(a[2] as THREE.PerspectiveCamera);
            // live playback of a layer camera (`tape cam main only fx-fireball`): hidden for this render only
            const c = self.drawing;
            if (self.live && c && (c.only || c.without) && !self.matted.length) self.matte(c);
          }
        }
        before.apply(this, a);
      };
      s.onAfterRender = function (this: unknown, ...a: unknown[]) {
        if (self.live && self.matted.length) self.unmatte();
        after.apply(this, a);
      };
    }
    // the live game's own haze and picture-in-picture stay out: the tape brings the ones it recorded
    HEAT_WORLD.held = true;
    if (LIVE_PIP.r) LIVE_PIP.r.over = this.liveOver;
    // screen-space passes are made for the live game's camera and state: a replay is drawn without them
    const post = e.post as Any;
    if (post) {
      if (post.heat) post.heat.enabled = false;
      if (post.turbo) post.turbo.enabled = false;
      if (post.rays?.uniforms?.uStrength) post.rays.uniforms.uStrength.value = 0;
    }
    this.attached = true;
  }

  /** Give the game its own world back and free everything the replay built. */
  close(): void {
    this.reader?.cancel();
    this.reader = null;
    if (this.attached && this.saved) {
      const e = this.ctx.engine;
      const sc = e.scene;
      const s = this.saved;
      sc.remove(this.root);
      for (const c of s.children) sc.add(c);
      for (const c of s.hidden) c.visible = true;
      sc.fog = s.fog as THREE.Scene['fog'];
      sc.background = s.bg as THREE.Scene['background'];
      sc.environment = s.env as THREE.Scene['environment'];
      e.renderer.toneMappingExposure = s.exposure;
      e.renderer.setClearColor(s.clear);
      const cam = e.camera;
      cam.position.set(s.cam[0], s.cam[1], s.cam[2]);
      cam.quaternion.set(s.cam[3], s.cam[4], s.cam[5], s.cam[6]);
      cam.fov = s.cam[7];
      cam.near = s.cam[8];
      cam.far = s.cam[9];
      cam.updateProjectionMatrix();
      cam.updateMatrixWorld(true);
      for (const c of this.strangers) c.visible = true;
      // the heat pass off, whoever carries it; a pass of ours leaves the engine
      this.heatUni.fill(0);
      try {
        (e.post as HeatSink | null)?.setHeat?.(this.heatUni, 0, 0, 0, cam.aspect || 1);
      } catch {
        /* a post chain that is gone */
      }
      if (this.direct && e.post === this.direct) e.post = null;
      HEAT_WORLD.held = false;
      if (LIVE_PIP.r && LIVE_PIP.r.over === this.liveOver) LIVE_PIP.r.over = null;
    }
    this.strangers = [];
    this.attached = false;
    this.live = false;
    this.saved = null;
    for (const g of this.geos.values()) g.dispose();
    // Materials are NOT disposed: three then keeps their programs, and the next render of this tape in the same page
    // (another camera, the usual retake) compiles nothing. They let go of everything big instead.
    for (const m of this.mats.values()) {
      const a = m as Any;
      for (const k of Object.keys(a)) if (a[k] && a[k].isTexture) a[k] = null;
      if (a.isShaderMaterial) for (const k of Object.keys(a.uniforms ?? {})) a.uniforms[k] = { value: null };
    }
    for (const h of this.hooks.values()) for (const k in h.priv) h.priv[k].value = null;
    for (const t of this.texs.values()) t.dispose();
    for (const t of this.targets) t.dispose();
    this.targets = [];
    for (const l of this.lights.values()) l.shadow?.map?.dispose?.();
    for (const o of this.objs.values()) {
      if (o.isBatchedMesh) o.dispose?.();
      if (o.isSkinnedMesh) o.skeleton?.dispose?.();
    }
    this.root.clear();
    this.strs.clear();
    this.bufs.clear();
    this.geos.clear();
    this.geoDefs.clear();
    this.texs.clear();
    this.cells.clear();
    this.mats.clear();
    this.hooks.clear();
    this.objs.clear();
    this.objDefs.clear();
    this.lights.clear();
    this.riders.clear();
    this.bound.clear();
    this.recCams = {};
    this.ground = null;
    this.tick = -1;
    this.ended = false;
    this.cams = [];
    this.head = null;
    this.lastSc = null;
    this.marks = [];
    this.markAt = 0;
    this.ahead = null;
    this.sawEnd = false;
    this.blended = false;
    this.clocks.clear();
    this.lightS.clear();
    this.mot.fill(0);
    this.prevCam = this.prevSub = this.prevSf = this.sf = this.vSf = null;
    this.prevCams = {};
    this.vCam = this.recCam;
    this.vCams = this.recCams;
    this.vSub = this.sub;
    this.mounts = MOUNTS;
    this.fracS = 0;
    this.warp = null;
    this.mixed.bodies = this.mixed.instances = this.mixed.bones = this.mixed.places = 0;
    this.heat = null;
    this.drawing = null;
    this.pipDefs = [];
    this.pipSeen.fill(-2);
    this.pipReady.fill(false);
  }

  /** Everything gone for good (the feature unloads). */
  dispose(): void {
    this.close();
    this.direct?.dispose();
    this.direct = null;
    this.pipR?.dispose();
    this.pipR = null;
  }

  // ── playing ──
  private applyRec(rec: TapeRecord): void {
    const j = rec.json as TickJson;
    this.apply(j, rec.bin);
    if (j.e === 1) this.tick = j.i;
  }

  private finish(): void {
    this.ended = true;
    if (this.head && !this.head.ticks) this.head.ticks = this.tick + 1;
  }

  /** Apply the tape up to `tick` (forward only). */
  async seek(tick: number): Promise<void> {
    const r = this.reader;
    if (!r) return;
    while (this.tick < tick && !this.ended) {
      this.unblend();
      const a = this.ahead;
      if (a) {
        // the tick that was read ahead for the in-between pictures
        this.ahead = null;
        for (const rec of a.recs) this.applyRec(rec);
        continue;
      }
      if (this.sawEnd) {
        this.finish();
        break;
      }
      const rec = await r.next();
      if (!rec || rec.kind === KIND_END) {
        this.sawEnd = true;
        this.finish();
        break;
      }
      if (rec.kind !== KIND_TICK) continue;
      this.applyRec(rec);
    }
  }

  /** Read the next tick without applying it (null = the tape ends here). */
  private async peek(): Promise<Ahead | null> {
    if (this.ahead) return this.ahead;
    const r = this.reader;
    if (!r || this.ended || this.sawEnd) return null;
    const recs: TapeRecord[] = [];
    for (;;) {
      const rec = await r.next();
      if (!rec || rec.kind === KIND_END) {
        this.sawEnd = true;
        break;
      }
      if (rec.kind !== KIND_TICK) continue;
      recs.push(rec);
      if ((rec.json as TickJson).e === 1) break;
    }
    if (this.reader !== r) return null; // closed while it was read
    if (!recs.length) {
      this.finish();
      return null;
    }
    this.ahead = { recs, ready: false, same: true, mx: [], bufs: [], pts: [], cells: [], lights: [], cam: null, cams: null, sub: null, sf: null };
    return this.ahead;
  }

  /** What of the next tick can be blended with the current one (made once per tick, against the unblended state). */
  private prepare(a: Ahead): void {
    a.ready = true;
    const T = this.tick;
    for (const rec of a.recs) {
      const j = rec.json as TickJson;
      if (j.org && (j.org[0] !== this.org[0] || j.org[1] !== this.org[1])) a.same = false;
      if (j.cam) a.cam = j.cam;
      if (j.cams) a.cams = j.cams;
      if (j.sub) a.sub = j.sub;
      if (j.sf) a.sf = j.sf;
    }
    if (!a.same) return;
    const mot = this.mot;
    for (const rec of a.recs) {
      const j = rec.json as TickJson;
      const bin = rec.bin;
      if (j.mx && j.mx.n > 0) {
        const n = j.mx.n;
        const ids = new Uint32Array(bin.buffer, bin.byteOffset + j.mx.off, n);
        const next = new Float32Array(bin.buffer, bin.byteOffset + j.mx.off2, n * 16);
        const base = new Float32Array(n * 16);
        const how = new Uint8Array(n);
        for (let i = 0; i < n; i++) {
          const id = ids[i];
          const o = this.objs.get(id);
          if (!o || o.visible !== true || this.riders.has(id)) continue;
          const e = o.matrixWorld.elements as number[];
          const b = i * 16;
          base.set(e, b);
          const m = id * 4;
          const had = m + 3 < mot.length && mot[m + 3] === T;
          if (!continuous(had ? mot[m] : e[12], had ? mot[m + 1] : e[13], had ? mot[m + 2] : e[14], e[12], e[13], e[14], next[b + 12], next[b + 13], next[b + 14])) continue;
          if (degenerate(e, 0) || degenerate(next, b)) continue;
          how[i] = 1;
          this.mixed.bodies++;
        }
        a.mx.push({ ids, next, base, how });
      }
      if (j.buf) for (const d of j.buf) {
        if (d.a !== undefined || d.c <= 0) continue;
        const p = this.bufs.get(d.id);
        if (!p || p.def.a !== 'Float32Array') continue;
        const arr = p.arr as unknown as Float32Array;
        const src = new Float32Array(bin.buffer, bin.byteOffset + d.off, d.c);
        if (!(p.inst || p.skin)) {
          // FR-0031-c · places a system rewrites every tick (CPU particles, trails): the ones that only moved on
          const lay = this.places && arr.length <= PLACE_MAX ? this.posOf(p) : null;
          if (!lay) continue;
          const st = lay.st;
          const i0 = Math.floor(d.s / st);
          const i1 = Math.min(Math.ceil((d.s + d.c) / st), Math.floor(arr.length / st));
          const n = i1 - i0;
          if (n <= 0 || d.s + d.c > i1 * st) continue;
          const at = i0 * st;
          const base = arr.slice(at, i1 * st);
          const next = base.slice();
          next.set(src, d.s - at);
          const how = new Uint8Array(n);
          const prev = p.prev !== null && p.pt === T && p.prev.length === arr.length ? p.prev : null;
          let any = false;
          for (let k = 0; k < n; k++) for (let f = 0; f < lay.of.length; f++) {
            const o = k * st + lay.of[f];
            const cx = base[o], cy = base[o + 1], cz = base[o + 2];
            const nx = next[o], ny = next[o + 1], nz = next[o + 2];
            if (cx === nx && cy === ny && cz === nz) continue;
            if (!Number.isFinite(cx + cy + cz + nx + ny + nz)) continue;
            const q = at + o;
            // (a slot handed to another particle, a wrap around the camera, a respawn: a jump, drawn as recorded)
            if (!continuous(prev ? prev[q] : cx, prev ? prev[q + 1] : cy, prev ? prev[q + 2] : cz, cx, cy, cz, nx, ny, nz)) continue;
            how[k] |= 1 << f;
            any = true;
            this.mixed.places++;
          }
          if (any) a.pts.push({ p, at, base, next, st, of: lay.of, how });
          continue;
        }
        // whole matrices around the changed range
        const i0 = Math.floor(d.s / 16);
        const i1 = Math.min(Math.ceil((d.s + d.c) / 16), Math.floor(arr.length / 16));
        const n = i1 - i0;
        if (n <= 0 || n > 65536 || d.s + d.c > i1 * 16) continue;
        const at = i0 * 16;
        const base = arr.slice(at, i1 * 16);
        const next = base.slice();
        next.set(src, d.s - at);
        if (p.skin) {
          // bones: element by element; a body that was handed to someone else far away is not blended
          let far = false;
          for (let k = 0; k < n && !far; k++) {
            const o = k * 16;
            const dx = next[o + 12] - base[o + 12], dy = next[o + 13] - base[o + 13], dz = next[o + 14] - base[o + 14];
            if (dx * dx + dy * dy + dz * dz > 9) far = true;
          }
          if (!far) {
            a.bufs.push({ p, at, base, next, how: null });
            this.mixed.bones += n;
          }
          continue;
        }
        const how = new Uint8Array(n);
        const prev = p.prev !== null && p.pt === T && p.prev.length === arr.length ? p.prev : null;
        let any = false;
        for (let k = 0; k < n; k++) {
          const o = k * 16;
          let diff = false;
          for (let e = 0; e < 16; e++) if (base[o + e] !== next[o + e]) {
            diff = true;
            break;
          }
          if (!diff) continue;
          const q = at + o;
          if (!continuous(prev ? prev[q + 12] : base[o + 12], prev ? prev[q + 13] : base[o + 13], prev ? prev[q + 14] : base[o + 14], base[o + 12], base[o + 13], base[o + 14], next[o + 12], next[o + 13], next[o + 14])) continue;
          if (degenerate(base, o) || degenerate(next, o)) continue;
          how[k] = 1;
          any = true;
          this.mixed.instances++;
        }
        if (any) a.bufs.push({ p, at, base, next, how });
      }
      if (j.cell) for (const d of j.cell) {
        if (typeof d.v !== 'number' || !this.clocks.has(d.id)) continue;
        const c = this.cells.get(d.id);
        const cur = c?.value;
        // (a clock that ran on: not one that wrapped or was set)
        if (c && typeof cur === 'number' && d.v > cur && d.v - cur < 0.25) a.cells.push({ c, a: cur, b: d.v });
      }
      if (j.li) for (const d of j.li) {
        const l = this.lights.get(d.id);
        const cur = this.lightS.get(d.id);
        if (!l || !cur || cur[0] !== 1 || d.s[0] !== 1) continue;
        const u = l.userData;
        const had = u.tapeT === T;
        if (!continuous(had ? u.tapeX : cur[5], had ? u.tapeY : cur[6], had ? u.tapeZ : cur[7], cur[5], cur[6], cur[7], d.s[5], d.s[6], d.s[7])) continue;
        a.lights.push({ l, a: cur, b: d.s });
      }
    }
  }

  /** Draw what moves k (0..1) of the way to the next tick. unblend() puts the tick back. */
  private applyBlend(a: Ahead, k: number): void {
    this.blended = true;
    for (const part of a.mx) {
      const { ids, next, base, how } = part;
      for (let i = 0; i < how.length; i++) {
        if (how[i] !== 1) continue;
        const o = this.objs.get(ids[i]);
        if (o) blendMat(base, i * 16, next, i * 16, k, o.matrixWorld.elements as number[], 0);
      }
    }
    for (const b of a.bufs) {
      const arr = b.p.arr as unknown as Float32Array;
      if (b.at + b.base.length > arr.length) continue;
      if (b.how === null) for (let e = 0; e < b.base.length; e++) arr[b.at + e] = b.base[e] + (b.next[e] - b.base[e]) * k;
      else for (let i = 0; i < b.how.length; i++) if (b.how[i] === 1) blendMat(b.base, i * 16, b.next, i * 16, k, arr, b.at + i * 16);
      if (b.p.attr) b.p.attr.needsUpdate = true;
      for (const h of b.p.hooks) h();
    }
    for (const b of a.pts) {
      const arr = b.p.arr as unknown as Float32Array;
      if (b.at + b.base.length > arr.length) continue;
      const { base, next, st, of, how, at } = b;
      for (let i = 0; i < how.length; i++) {
        const h = how[i];
        if (h === 0) continue;
        for (let f = 0; f < of.length; f++) {
          if ((h & (1 << f)) === 0) continue;
          const o = i * st + of[f];
          arr[at + o] = base[o] + (next[o] - base[o]) * k;
          arr[at + o + 1] = base[o + 1] + (next[o + 1] - base[o + 1]) * k;
          arr[at + o + 2] = base[o + 2] + (next[o + 2] - base[o + 2]) * k;
        }
      }
      if (b.p.attr) b.p.attr.needsUpdate = true;
      for (const h of b.p.hooks) h();
    }
    for (const c of a.cells) c.c.value = c.a + (c.b - c.a) * k;
    for (const li of a.lights) this.lightAt(li.l, li.a, li.b, k);
  }

  /**
   * FR-0031-c · where this buffer holds places: the `position` attribute of a geometry whose vertices a system moves
   * (not instanced: every vertex is a place), or a per-instance / interleaved attribute named like one (aPos,
   * iOffset, centre …; the first three numbers of each item). Spawn records of GPU-simulated particles are not named
   * like that (ParticlePool a0…a5, GpuDebris dbA…): their motion is the shader clock, blended as a clock.
   */
  private posOf(p: BufP): { st: number; of: number[] } | null {
    if (p.pn === p.geos.size) return p.pos;
    p.pn = p.geos.size;
    p.pos = null;
    const d = p.def;
    if (d.a !== 'Float32Array' || d.raw || d.nm === true) return null;
    const st = d.il && d.il > 0 ? d.il : d.sz ?? 0;
    if (st < 3) return null;
    const of: number[] = [];
    for (const g of p.geos) {
      const gd = this.geoDefs.get(g);
      if (!gd?.at) continue;
      for (const name in gd.at) {
        const ref = gd.at[name];
        if (ref.b !== d.id) continue;
        const size = ref.il ? ref.il[0] : d.sz ?? 0;
        const off = ref.il ? ref.il[1] : 0;
        if (size < 3 || off + 3 > st || (ref.il && ref.il[2] === 1)) continue;
        const plain = name === 'position' && !d.ins;
        if (!plain && !(PLACE.test(name) && (d.ins || ref.il))) continue;
        if (!of.includes(off) && of.length < 8) of.push(off);
      }
    }
    if (of.length) p.pos = { st, of };
    return p.pos;
  }

  /** The current tick again, exactly as recorded. */
  private unblend(): void {
    if (!this.blended) return;
    this.blended = false;
    const a = this.ahead;
    if (!a) return;
    for (const part of a.mx) {
      const { ids, base, how } = part;
      for (let i = 0; i < how.length; i++) {
        if (how[i] !== 1) continue;
        const o = this.objs.get(ids[i]);
        if (o) (o.matrixWorld as THREE.Matrix4).fromArray(base, i * 16);
      }
    }
    for (const b of a.bufs) {
      const arr = b.p.arr as unknown as Float32Array;
      if (b.at + b.base.length > arr.length) continue;
      arr.set(b.base, b.at);
      if (b.p.attr) b.p.attr.needsUpdate = true;
      for (const h of b.p.hooks) h();
    }
    for (const b of a.pts) {
      const arr = b.p.arr as unknown as Float32Array;
      if (b.at + b.base.length > arr.length) continue;
      arr.set(b.base, b.at);
      if (b.p.attr) b.p.attr.needsUpdate = true;
      for (const h of b.p.hooks) h();
    }
    for (const c of a.cells) c.c.value = c.a;
    for (const li of a.lights) this.lightAt(li.l, li.a, li.a, 0);
  }

  private lightAt(l: Any, a: number[], b: number[], k: number): void {
    const x = a[5] + (b[5] - a[5]) * k, y = a[6] + (b[6] - a[6]) * k, z = a[7] + (b[7] - a[7]) * k;
    l.position.set(x, y, z);
    l.matrixWorld.makeTranslation(x, y, z);
    if (l.target) {
      const tx = a[8] + (b[8] - a[8]) * k, ty = a[9] + (b[9] - a[9]) * k, tz = a[10] + (b[10] - a[10]) * k;
      l.target.position.set(tx, ty, tz);
      l.target.matrixWorld.makeTranslation(tx, ty, tz);
    }
  }

  /** What the cameras solve from: the tick as recorded (k = 0), or k of the way to the next one. */
  private view(a: Ahead | null, k: number): void {
    if (!a || !(k > 0) || !a.same) {
      this.vCam = this.recCam;
      this.vCams = this.recCams;
      this.vSub = this.sub;
      this.vSf = this.sf;
      return;
    }
    this.vCam = a.cam ? mixPose(this.prevCam, this.recCam, a.cam, k, this.tmpCam) : this.recCam;
    if (a.cams) {
      const out = this.tmpCams;
      for (const name in out) if (!(name in this.recCams)) delete out[name];
      for (const name in this.recCams) {
        const cur = this.recCams[name];
        const next = a.cams[name];
        out[name] = next ? mixPose(this.prevCams[name] ?? null, cur, next, k, (out[name] !== cur && out[name]) || []) : cur;
      }
      this.vCams = out;
    } else this.vCams = this.recCams;
    this.vSub = a.sub ? mixSub(this.prevSub, this.sub, a.sub, k, this.tmpSub) : this.sub;
    this.vSf = this.sf && a.sf ? mixPose(this.prevSf, this.sf, a.sf, k, this.tmpSf) : this.sf;
  }

  /** The body of what the player controlled right now: px py pz qx qy qz qw (a tape without it: its place and heading). */
  frameNow(): number[] {
    if (this.vSf) return this.vSf;
    const s = this.vSub;
    const f = this.tmpFrame;
    f[0] = s[0];
    f[1] = s[1];
    f[2] = s[2];
    f[3] = 0;
    f[4] = Math.sin((s[6] || 0) / 2);
    f[5] = 0;
    f[6] = Math.cos((s[6] || 0) / 2);
    return f;
  }

  aspect(): number {
    return this.ctx.engine.camera.aspect || 1;
  }

  /**
   * The tape at second t: every tick up to it applied. With `blend`, a moment between two ticks is drawn between them:
   * world matrices, instances, bones, lamps, shader clocks, the recorded cameras and the subject (60 fps from a
   * 30-ticks-per-second tape, slow motion). Particles, vertex animation and textures step with the ticks.
   */
  async at(t: number, blend: boolean): Promise<number> {
    const h = this.head;
    if (!h || !this.reader) throw new Error(this.error ?? 'no replay file is open');
    const x = Math.max(0, t / h.tickS);
    let tick = Math.floor(x + 1e-4);
    let k = x - tick;
    if (k < 1e-3) k = 0;
    if (h.ticks > 0 && tick >= h.ticks - 1) {
      tick = h.ticks - 1;
      k = 0;
    }
    await this.seek(tick);
    if (!this.reader) return this.tick;
    this.unblend();
    let a: Ahead | null = null;
    if (blend && this.smooth && k > 0 && this.tick === tick && !this.ended) {
      a = await this.peek();
      if (!this.reader) return this.tick;
      if (a) {
        if (!a.ready) this.prepare(a);
        if (a.same) this.applyBlend(a, k);
      }
    }
    this.fracS = a && a.same ? k * h.tickS : 0;
    this.view(a, k);
    return this.tick;
  }

  /**
   * Film frame i of a render at `fps`: the tape at that moment, drawn once per camera. `shot(name)` is called while
   * that camera's picture is on the canvas (null = apply only, draw nothing). `out` = the frame's number in the video
   * (it differs from i when the render starts later in the tape).
   */
  async frame(i: number, fps: number, shot: ((name: string) => void) | null, out = i): Promise<number> {
    // FR-0031-c · a render in slow motion / with a time ramp: the tape second of each film frame comes from the
    // recorder (`warp`); the cameras keep the film's own clock (an orbit circles on through the slow motion)
    const w = this.warp;
    const ct = i / fps;
    const t = w && out >= 0 && out < w.length ? w[out] : w && w.length ? w[w.length - 1] : ct;
    await this.at(t, shot !== null);
    if (!shot || !this.reader) return this.tick;
    const e = this.ctx.engine;
    const cam = e.camera;
    const r = e.renderer;
    const auto = r.shadowMap.autoUpdate;
    const dt = Math.max(0, ct - this.lastT);
    this.lastT = ct;
    let first = true;
    // Nothing of the frozen live game may reach the picture: its blast haze swaps in a post processor of its own
    // (fx/blast/HeatHaze), its picture-in-picture replaces engine.render (camera/pip). A replay is drawn by the
    // engine's own render, through the bloom chain when this quality has one, else straight to the screen (through
    // a heat pass of the tape's own while the tape has hot air: the same scene render, then the shimmer).
    const post = e.post;
    const chain = !!post && 'composer' in (post as object) && 'bloom' in (post as object);
    try {
      if (!chain) e.post = this.heat ? this.heatPass() : null;
      for (const c of this.cams) {
        if (!c.solve(this, ct, dt)) continue;
        cam.position.copy(c.pos);
        cam.quaternion.copy(c.quat);
        cam.fov = c.fov;
        cam.near = c.near;
        cam.far = this.recCam[9] || cam.far;
        cam.updateProjectionMatrix();
        cam.updateMatrixWorld(true);
        this.ride(cam);
        this.mark(out, c.name, cam);
        // the sun's shadow map is drawn once per tick, with the first camera
        r.shadowMap.autoUpdate = first ? auto : false;
        if (first) r.shadowMap.needsUpdate = true;
        first = false;
        this.drawing = c;
        if (c.only || c.without) this.matte(c);
        try {
          Engine.prototype.render.call(e, 0);
        } finally {
          if (this.matted.length) this.unmatte();
        }
        // the take's picture-in-picture inset: over its own camera's picture (or where a camera asks: "… pip")
        if (c.pip ?? c.kind === 'main') this.drawPip();
        this.drawn++;
        shot(c.name);
      }
    } finally {
      this.drawing = null;
      e.post = post;
      r.shadowMap.autoUpdate = auto;
    }
    return this.tick;
  }

  /** FR-0031-c · `… only <name>` / `… without <name>`: hide what this camera does not draw (put back right after its render). */
  private matte(c: Cam): void {
    for (const [id, o] of this.objs) {
      if (o.visible !== true) continue;
      const m = Array.isArray(o.material) ? o.material[0] : o.material;
      const name = `${m?.name ?? ''} ${this.objDefs.get(id)?.ow ?? ''}`.toLowerCase();
      if (c.only ? name.includes(c.only) && !(c.without && name.includes(c.without)) : !name.includes(c.without)) continue;
      o.visible = false;
      this.matted.push(o);
    }
  }

  private unmatte(): void {
    for (const o of this.matted) o.visible = true;
    this.matted.length = 0;
  }

  /** Live playback: place the game camera for film second t (the first camera) and move what rides on it. The game's own loop draws the frame. */
  aim(t: number): boolean {
    const c = this.cams[0];
    if (!c || !this.attached || this.tick < 0) return false;
    const dt = Math.max(0, t - this.lastT);
    this.lastT = t;
    if (!c.solve(this, t, dt)) return false;
    const e = this.ctx.engine;
    const cam = e.camera;
    this.aimed.pos.copy(c.pos);
    this.aimed.quat.copy(c.quat);
    this.aimed.fov = c.fov;
    cam.position.copy(c.pos);
    cam.quaternion.copy(c.quat);
    cam.fov = c.fov;
    cam.near = c.near;
    cam.updateProjectionMatrix();
    cam.updateMatrixWorld(true);
    this.ride(cam);
    this.drawing = c;
    // no bloom chain on this quality: the tape's hot air needs a pass of its own (env leaves a foreign pass alone)
    if (this.heat && e.post === null) e.post = this.heatPass();
    return true;
  }

  // ── on top of the scene: the recorded heat shimmer and picture-in-picture ──
  private heatPass(): HeatDirect | null {
    if (this.direct) return this.direct;
    try {
      const e = this.ctx.engine;
      this.direct = new HeatDirect(e.renderer, e.scene, e.camera);
    } catch {
      this.direct = null;
    }
    return this.direct;
  }

  /** Right before the main camera's scene render: this tick's hot air where THIS camera sees it → whoever carries the heat pass. */
  private heatFor(cam: THREE.PerspectiveCamera): void {
    const sink = this.ctx.engine.post as HeatSink | null;
    if (!sink || typeof sink.setHeat !== 'function') return;
    const h = this.heat;
    const c = this.drawing;
    let n = 0, chroma = 0, time = 0;
    if (h && (!c || c.haze)) {
      n = projectHeat(h, cam, this.heatUni);
      time = h[1] + this.fracS;
      // the lens split is the blast wave reaching the TAKE's camera: only its own picture has it
      if (!c || c.kind === 'main') chroma = h[0];
    }
    try {
      sink.setHeat(this.heatUni, n, chroma, time, cam.aspect || 1);
    } catch {
      /* a pass that is gone */
    }
  }

  /** What the live game added to the scene after the replay took it over stays out of the picture. */
  private sweep(): void {
    const e = this.ctx.engine;
    const ch = e.scene.children;
    if (ch.length <= 2) return;
    for (let i = 0; i < ch.length; i++) {
      const c = ch[i];
      if (c === this.root || c === e.camera || !c.visible) continue;
      c.visible = false;
      this.strangers.push(c);
    }
  }

  /** The take's picture-in-picture views over the frame that was just drawn, re-rendered from their recorded cameras. */
  private drawPip(): void {
    const defs = this.pipDefs;
    if (!defs.length) return;
    let pr = this.pipR;
    if (!pr) {
      try {
        pr = this.pipR = new PipRenderer(this.ctx);
      } catch {
        this.pipDefs = [];
        return;
      }
    }
    this.ctx.engine.renderer.getSize(_size);
    const sw = _size.x, sh = _size.y;
    let n = 0;
    for (const d of defs) {
      if (d.s > 3 || d.c.length < 8 || d.r.length < 4 || d.v.length < 8) continue;
      let v = this.pipViews[n];
      if (!v) {
        v = this.pipViews[n] = {
          slot: 0, cam: new THREE.PerspectiveCamera(40, 16 / 9, 0.3, 4000), rect: { x: 0, y: 0, w: 1, h: 1 }, refresh: true, weak: 0, alpha: 1, look: 1,
          radius: 0, border: 0, color: new THREE.Color(1, 1, 1), flash: 0, far: 4000, scale: 1, ready: false,
        };
      }
      v.slot = d.s < 0 ? 'main' : d.s;
      v.cam.position.set(d.c[0], d.c[1], d.c[2]);
      v.cam.quaternion.set(d.c[3], d.c[4], d.c[5], d.c[6]);
      v.cam.fov = d.c[7];
      v.rect.x = d.r[0] * sw;
      v.rect.y = d.r[1] * sh;
      v.rect.w = d.r[2] * sw;
      v.rect.h = d.r[3] * sh;
      v.weak = d.v[0];
      v.alpha = d.v[1];
      v.look = d.v[2];
      v.radius = d.v[3] * sh;
      v.border = d.v[4] * sh;
      v.flash = d.v[5];
      v.far = d.v[6] || 4000;
      v.scale = d.v[7] || 1;
      v.color.setRGB(d.k[0] ?? 1, d.k[1] ?? 1, d.k[2] ?? 1);
      if (d.s >= 0) {
        // its picture is renewed when the take renewed it (the feed's own cadence), once per tick
        v.refresh = !this.pipReady[d.s] || (d.f === 1 && this.pipSeen[d.s] !== this.tick);
        if (v.refresh) {
          this.pipSeen[d.s] = this.tick;
          this.pipReady[d.s] = true;
        }
        v.ready = true;
      } else v.refresh = false;
      pr.views[n++] = v;
    }
    pr.count = n;
    if (n > 0 && !pr.drawOver(this.place, Math.max(0, this.tick) * (this.head?.tickS ?? 1 / 30) + this.fracS)) this.pipDefs = [];
  }

  /** Before a render: what rides on the camera goes to THIS camera; hooked materials get this tick's uniform values. */
  private ride(cam: THREE.PerspectiveCamera): void {
    const ce = cam.matrixWorld.elements;
    for (const rd of this.riders.values()) {
      const m = rd.o.matrixWorld;
      const b = rd.base;
      const k = rd.cam;
      if (rd.mode === 3) {
        // a child of the camera: same place in THIS camera's space
        _m.compose(_p.set(k[0], k[1], k[2]), _q.set(k[3], k[4], k[5], k[6]), _s).invert();
        _m2.fromArray(b);
        m.multiplyMatrices(cam.matrixWorld, _m.multiply(_m2));
      } else {
        m.fromArray(b);
        m.elements[12] = b[12] + ce[12] - k[0];
        m.elements[14] = b[14] + ce[14] - k[2];
        if (rd.mode === 1) m.elements[13] = b[13] + ce[13] - k[1];
      }
    }
    for (const [id, kind] of this.bound) {
      const c = this.cells.get(id);
      if (!c) continue;
      const v = c.value as Any;
      if (kind === CAM_POS) {
        if (v?.isVector3) v.set(ce[12], ce[13], ce[14]);
      } else if (v?.isMatrix4) {
        if (kind === CAM_WORLD) v.copy(cam.matrixWorld);
        else if (kind === CAM_VIEW) v.copy(cam.matrixWorldInverse);
        else if (kind === CAM_PROJ) v.copy(cam.projectionMatrix);
        else if (kind === CAM_PROJ_INV) v.copy(cam.projectionMatrixInverse);
        else if (kind === CAM_VIEW_PROJ) v.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
      }
    }
    for (const h of this.hooks.values()) for (const name in h.priv) h.priv[name].value = h.feed[name]?.value ?? null;
  }

  // ── applying a record ──
  private apply(j: TickJson, bin: Uint8Array<ArrayBuffer>): void {
    this.applying = j.i;
    if (j.str) for (const [id, s] of j.str) this.strs.set(id, s);
    if (j.tex) for (const d of j.tex) this.tex(d, bin);
    if (j.buf) for (const d of j.buf) this.buf(d, bin);
    if (j.geo) for (const d of j.geo) this.geo(d);
    if (j.cell) for (const d of j.cell) this.cell(d.id).value = this.dec(d.v, bin);
    if (j.mat) for (const d of j.mat) this.mat(d, bin);
    if (j.obj) for (const d of j.obj) this.obj(d);
    if (j.ou) for (const d of j.ou) this.objUpdate(d);
    // (the poses of the tick before stay: a blend toward the next tick needs to know a move from a cut)
    if (j.cam) {
      this.prevCam = this.tick >= 0 ? this.recCam : null;
      this.recCam = j.cam;
    }
    if (j.cams) {
      this.prevCams = this.recCams;
      this.recCams = j.cams;
    } else if (j.e === 1 && j.cam) this.recCams = this.prevCams = {};
    if (j.sub) {
      this.prevSub = this.tick >= 0 ? this.sub : null;
      this.sub = j.sub;
    }
    if (j.sf && j.sf.length >= 7) {
      this.prevSf = this.sf;
      this.sf = j.sf;
    } else if (j.e === 1 && j.sub && !j.sf) this.sf = this.prevSf = null;
    if (j.mt && j.mt.length >= 11) this.mounts = j.mt;
    if (j.heat) this.heat = j.heat.length > 2 || j.heat[0] > 0.002 ? j.heat : null;
    if (j.pip) this.pipDefs = j.pip;
    if (j.org) this.org = j.org;
    if (j.ride) for (const [id, mode] of j.ride) {
      const o = this.objs.get(id);
      if (o) this.riders.set(id, { o: o as unknown as THREE.Object3D, mode, base: new Float32Array(o.matrixWorld.elements as number[]), cam: Float64Array.from(this.recCam.slice(0, 7)) });
    }
    if (j.mx) {
      const ids = new Uint32Array(bin.buffer, bin.byteOffset + j.mx.off, j.mx.n);
      const f = new Float32Array(bin.buffer, bin.byteOffset + j.mx.off2, j.mx.n * 16);
      let mot = this.mot;
      for (let i = 0; i < ids.length; i++) {
        const o = this.objs.get(ids[i]);
        if (!o) continue;
        // where it was a tick ago, for the in-between pictures (is its next move its own motion, or a jump?)
        const m = ids[i] * 4;
        if (m + 3 >= mot.length) {
          const grown = new Float32Array(Math.max(mot.length * 2, m + 4096));
          grown.set(mot);
          mot = this.mot = grown;
        }
        const was = o.matrixWorld.elements as number[];
        mot[m] = was[12];
        mot[m + 1] = was[13];
        mot[m + 2] = was[14];
        mot[m + 3] = j.i;
        (o.matrixWorld as THREE.Matrix4).fromArray(f, i * 16);
        const rd = this.riders.get(ids[i]);
        if (rd) {
          rd.base.set(f.subarray(i * 16, i * 16 + 16));
          for (let k = 0; k < 7; k++) rd.cam[k] = this.recCam[k];
        }
      }
    }
    if (j.show) for (const id of j.show) {
      const o = this.objs.get(id);
      if (o) o.visible = true;
    }
    if (j.hide) for (const id of j.hide) {
      const o = this.objs.get(id);
      if (o) o.visible = false;
    }
    if (j.cb) for (const [id, kind] of j.cb) this.bound.set(id, kind);
    if (j.li) for (const d of j.li) this.light(d);
    if (j.sc) {
      this.lastSc = j.sc;
      this.sceneState(j.sc, bin);
    }
    if (j.free) for (const id of j.free) {
      const g = this.geos.get(id);
      if (g) {
        g.dispose();
        this.geos.delete(id);
        this.geoDefs.delete(id);
      } else this.bufs.delete(id);
    }
  }

  private dec(e: Enc, bin: Uint8Array<ArrayBuffer>): unknown {
    if (e === null || typeof e !== 'object') return e;
    const a = e as Any;
    if (a.c) return new THREE.Color(a.c[0], a.c[1], a.c[2]);
    if (a.v) return a.v.length === 2 ? new THREE.Vector2(a.v[0], a.v[1]) : a.v.length === 3 ? new THREE.Vector3(a.v[0], a.v[1], a.v[2]) : new THREE.Vector4(a.v[0], a.v[1], a.v[2], a.v[3]);
    if (a.m4) return new THREE.Matrix4().fromArray(a.m4);
    if (a.m3) return new THREE.Matrix3().fromArray(a.m3);
    if (a.e) return new THREE.Euler(a.e[0], a.e[1], a.e[2]);
    if ('t' in a) return this.texs.get(a.t) ?? null;
    if ('S' in a) return this.strs.get(a.S) ?? '';
    if ('x' in a) return Number(a.x);
    if ('j' in a) return a.j;
    if (a.a) return a.d ? new (ctorOf(a.a))(a.d as number[]) : arrOf(a.a, bin, a.off, a.n, true);
    if (a.l) return (a.l as Enc[]).map((x) => this.dec(x, bin));
    if (a.o) {
      const o: Record<string, unknown> = {};
      for (const k in a.o) o[k] = this.dec(a.o[k], bin);
      return o;
    }
    return null;
  }

  private cell(id: number): Cell {
    let c = this.cells.get(id);
    if (!c) this.cells.set(id, (c = { value: null }));
    return c;
  }

  private tex(d: TexDef, bin: Uint8Array<ArrayBuffer>): void {
    let t = this.texs.get(d.id) as Any;
    if (d.k === 'cube' && d.faces && d.lv) {
      // a cube that lived on the GPU (the prefiltered environment map): the same kind of target, filled level by level
      const p = (d.p ?? {}) as Any;
      const r = this.ctx.engine.renderer;
      const gl = r.getContext() as WebGL2RenderingContext;
      const rt = new THREE.WebGLCubeRenderTarget(d.w, {
        type: p.type === THREE.UnsignedByteType ? THREE.UnsignedByteType : THREE.HalfFloatType, minFilter: p.minFilter ?? THREE.LinearMipmapLinearFilter, magFilter: p.magFilter ?? THREE.LinearFilter,
        generateMipmaps: false, colorSpace: p.colorSpace ?? THREE.LinearSRGBColorSpace, depthBuffer: false,
      });
      if (d.lv > 1) for (let lod = 0; lod < d.lv; lod++) rt.texture.mipmaps.push({ width: d.w >> lod, height: d.w >> lod } as never);
      rt.texture.name = typeof p.name === 'string' ? p.name : 'PMREM';
      if (p.pmrem) (rt.texture as Any).isPMREMTexture = true;
      r.initRenderTarget(rt);
      const glTex = (r.properties.get(rt.texture) as Any).__webglTexture as WebGLTexture;
      r.state.bindTexture(gl.TEXTURE_CUBE_MAP, glTex);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
      let k = 0;
      for (let level = 0; level < d.lv; level++) {
        const s = Math.max(1, d.w >> level);
        for (let face = 0; face < 6 && k < d.faces.length; face++, k++) {
          const f = d.faces[k];
          const px = new Float32Array(bin.buffer, bin.byteOffset + f.off, f.n);
          if (p.type === THREE.UnsignedByteType) {
            const b = new Uint8Array(f.n);
            for (let i = 0; i < f.n; i++) b[i] = Math.round(px[i] * 255);
            gl.texSubImage2D(gl.TEXTURE_CUBE_MAP_POSITIVE_X + face, level, 0, 0, s, s, gl.RGBA, gl.UNSIGNED_BYTE, b);
          } else gl.texSubImage2D(gl.TEXTURE_CUBE_MAP_POSITIVE_X + face, level, 0, 0, s, s, gl.RGBA, gl.FLOAT, px);
        }
      }
      r.state.unbindTexture();
      this.targets.push(rt);
      this.texs.set(d.id, rt.texture);
      return;
    }
    if (d.k === 'cube' && d.faces) {
      const faces = d.faces.map((f) => {
        if (f.c) {
          const c = document.createElement('canvas');
          c.width = d.w;
          c.height = d.h;
          c.getContext('2d')?.putImageData(new ImageData(new Uint8ClampedArray(bin.buffer, bin.byteOffset + f.off, f.n).slice(), d.w, d.h), 0, 0);
          return c;
        }
        const face = new THREE.DataTexture(arrOf(f.a, bin, f.off, f.n, true) as never, d.w, d.h);
        const p = d.p as Any;
        if (p?.format !== undefined) face.format = p.format;
        if (p?.type !== undefined) face.type = p.type;
        face.needsUpdate = true;
        return face;
      });
      if (t) t.dispose();
      else this.texs.set(d.id, (t = new THREE.CubeTexture()) as THREE.Texture);
      t.image = faces;
      t.needsUpdate = true;
    } else if (d.off >= 0 && d.n > 0) {
      if (d.k === 'canvas') {
        let c = t?.image as HTMLCanvasElement | undefined;
        if (!t || !(c instanceof HTMLCanvasElement)) {
          c = document.createElement('canvas');
          t = new THREE.CanvasTexture(c);
          this.texs.set(d.id, t as THREE.Texture);
        }
        if (c.width !== d.w || c.height !== d.h) {
          if (t.version > 0) t.dispose();
          c.width = d.w;
          c.height = d.h;
        }
        const x = c.getContext('2d');
        if (x) x.putImageData(new ImageData(new Uint8ClampedArray(bin.buffer, bin.byteOffset + d.off, d.n).slice(), d.w, d.h), 0, 0);
      } else {
        const data = arrOf(d.a, bin, d.off, d.n, true);
        if (!t) {
          t = new THREE.DataTexture(data as never, d.w, d.h);
          this.texs.set(d.id, t as THREE.Texture);
        } else {
          if (t.image.width !== d.w || t.image.height !== d.h) t.dispose();
          t.image = { data, width: d.w, height: d.h };
        }
      }
      t.needsUpdate = true;
    }
    if (!t || !d.p) return;
    const p = d.p as Any;
    for (const k of ['format', 'type', 'colorSpace', 'minFilter', 'magFilter', 'wrapS', 'wrapT', 'anisotropy', 'flipY', 'premultiplyAlpha', 'unpackAlignment', 'generateMipmaps', 'mapping', 'internalFormat']) {
      if (p[k] !== undefined) t[k] = p[k];
    }
    if (typeof p.name === 'string') t.name = p.name;
    const tf = p.tf as number[] | undefined;
    if (tf && tf.length === 7) {
      t.offset.set(tf[0], tf[1]);
      t.repeat.set(tf[2], tf[3]);
      t.rotation = tf[4];
      t.center.set(tf[5], tf[6]);
    }
    if ((d.k === 'canvas' || (d.k === 'cube' && d.faces?.[0]?.c)) && p.format !== undefined && p.format !== THREE.RGBAFormat) t.format = THREE.RGBAFormat;
  }

  private buf(d: BufDef, bin: Uint8Array<ArrayBuffer>): void {
    let p = this.bufs.get(d.id);
    if (d.a !== undefined) {
      const arr = arrOf(d.a, bin, d.off, d.c, true) as Arr;
      let attr: Any | null = null;
      if (!d.raw) {
        if (d.il) attr = d.ins ? new THREE.InstancedInterleavedBuffer(arr as unknown as THREE.TypedArray, d.il, d.ins) : new THREE.InterleavedBuffer(arr as unknown as THREE.TypedArray, d.il);
        else {
          attr = d.ins ? new THREE.InstancedBufferAttribute(arr as unknown as THREE.TypedArray, d.sz ?? 1, d.nm === true, d.ins) : new THREE.BufferAttribute(arr as unknown as THREE.TypedArray, d.sz ?? 1, d.nm === true);
          if (d.gt !== undefined) attr.gpuType = d.gt;
        }
      }
      const inst = !d.raw && !d.il && d.sz === 16 && d.a === 'Float32Array';
      if (p) {
        // the same buffer with a new array: everything that uses it is bound again
        p.def = d;
        p.arr = arr;
        p.attr = attr;
        p.inst = inst;
        p.prev = null;
        p.pc = 0;
        p.pn = -1;
        for (const g of p.geos) {
          const gd = this.geoDefs.get(g);
          if (gd) this.geoAttrs(gd);
        }
        for (const o of p.objs) this.instAttrs(o);
        for (const h of p.hooks) h();
      } else this.bufs.set(d.id, (p = { def: d, arr, attr, geos: new Set(), objs: new Set(), hooks: [], inst, skin: false, prev: null, ps: 0, pc: 0, pt: -1, pos: null, pn: -1 }));
      return;
    }
    if (!p) return;
    if ((p.inst && p.objs.size > 0) || (!p.inst && !p.skin && p.def.a === 'Float32Array' && p.arr.length <= PLACE_MAX && this.posOf(p) !== null)) {
      // instance matrices / places: keep what they were a tick ago (only the ranges that change are copied)
      const arr = p.arr as unknown as Float32Array;
      const c = Math.max(0, Math.min(d.c, arr.length - d.s));
      if (!p.prev || p.prev.length !== arr.length) {
        p.prev = new Float32Array(arr);
        p.ps = d.s;
        p.pc = c;
      } else if (p.pt === this.applying) {
        // a second range on the same tick (a ring buffer's two halves): one range around both, nothing synced yet
        const lo = Math.min(p.ps, d.s);
        p.pc = Math.max(p.ps + p.pc, d.s + c) - lo;
        p.ps = lo;
      } else {
        if (p.pc > 0) p.prev.set(arr.subarray(p.ps, p.ps + p.pc), p.ps);
        p.ps = d.s;
        p.pc = c;
      }
      p.pt = this.applying;
    }
    p.arr.set(arrOf(p.def.a!, bin, d.off, d.c, false), d.s);
    if (p.attr) p.attr.needsUpdate = true;
    for (const h of p.hooks) h();
  }

  private geoAttrs(d: GeoDef): void {
    const g = this.geos.get(d.id) as Any;
    if (!g || !d.at) return;
    for (const name of Object.keys(g.attributes)) g.deleteAttribute(name);
    for (const name in d.at) {
      const ref = d.at[name];
      const p = this.bufs.get(ref.b);
      if (!p || !p.attr) continue;
      p.geos.add(d.id);
      g.setAttribute(name, ref.il ? new THREE.InterleavedBufferAttribute(p.attr as THREE.InterleavedBuffer, ref.il[0], ref.il[1], ref.il[2] === 1) : p.attr);
    }
    const ip = d.ix != null ? this.bufs.get(d.ix) : undefined;
    if (ip) ip.geos.add(d.id);
    g.setIndex(ip?.attr ?? null);
  }

  private geo(d: GeoDef): void {
    let g = this.geos.get(d.id) as Any;
    if (d.at) {
      if (!g) this.geos.set(d.id, (g = d.ic !== undefined ? new THREE.InstancedBufferGeometry() : new THREE.BufferGeometry()));
      this.geoDefs.set(d.id, d);
      this.geoAttrs(d);
      g.clearGroups();
      const gr = d.gr ?? [];
      for (let i = 0; i + 2 < gr.length; i += 3) g.addGroup(gr[i], gr[i + 1] < 0 ? Infinity : gr[i + 1], gr[i + 2]);
    }
    if (!g) return;
    if (d.dr) g.setDrawRange(d.dr[0], d.dr[1] < 0 ? Infinity : d.dr[1]);
    if (d.ic !== undefined) g.instanceCount = d.ic < 0 ? Infinity : d.ic;
    if (d.bs !== undefined) {
      if (d.bs) (g.boundingSphere ??= new THREE.Sphere()).set(_p.set(d.bs[0], d.bs[1], d.bs[2]), d.bs[3]);
      else g.boundingSphere = null;
    }
  }

  private applyProps(m: Any, p: Record<string, Enc>, bin: Uint8Array<ArrayBuffer>): void {
    for (const k in p) {
      if (k === 'name' && typeof p[k] !== 'string') continue;
      const v = this.dec(p[k], bin) as Any;
      const cur = m[k];
      try {
        if (cur && typeof cur === 'object' && v && typeof v === 'object' && typeof cur.copy === 'function' && (cur.isColor || cur.isVector2 || cur.isVector3 || cur.isVector4 || cur.isEuler || cur.isMatrix3) && cur.constructor === v.constructor) cur.copy(v);
        else m[k] = v;
      } catch {
        /* a read-only property of this material type */
      }
    }
  }

  private mat(d: MatDef, bin: Uint8Array<ArrayBuffer>): void {
    let m = this.mats.get(d.id) as Any;
    if (d.type !== undefined) {
      const C = (THREE as unknown as Record<string, unknown>)[d.type] as (new () => THREE.Material) | undefined;
      // (three's isMaterial flags are set in constructors, not on prototypes)
      m = typeof C === 'function' && C.prototype instanceof THREE.Material ? new C() : new THREE.MeshBasicMaterial();
      this.mats.set(d.id, m as THREE.Material);
      if (m.isShaderMaterial) m.uniforms = {};
      if (d.sh) {
        const vs = this.strs.get(d.sh.vs) ?? '';
        const fs = this.strs.get(d.sh.fs) ?? '';
        const ck = this.strs.get(d.sh.ck) ?? '';
        const h: HookP = { priv: {}, feed: {} };
        for (const name in d.sh.x) {
          if (CLOCK.test(name)) this.clocks.add(d.sh.x[name]);
          h.priv[name] = { value: null };
          h.feed[name] = this.cell(d.sh.x[name]);
          h.priv[name].value = h.feed[name].value;
        }
        this.hooks.set(d.id, h);
        m.onBeforeCompile = (shader: { vertexShader: string; fragmentShader: string; uniforms: Record<string, Cell> }) => {
          shader.vertexShader = vs;
          shader.fragmentShader = fs;
          for (const name in h.priv) shader.uniforms[name] = h.priv[name];
        };
        // by content: the same patched shader of the same tape (rendered again in a kept page) finds its program
        const key = `tape:${hashStr(ck)}:${hashStr(vs)}:${hashStr(fs)}`;
        m.customProgramCacheKey = () => key;
      }
    }
    if (!m) return;
    if (d.p) this.applyProps(m, d.p, bin);
    if (d.u) {
      const h = this.hooks.get(d.id);
      for (const name in d.u) {
        if (CLOCK.test(name)) this.clocks.add(d.u[name]);
        const c = this.cell(d.u[name]);
        if (m.isShaderMaterial) m.uniforms[name] = c;
        else if (h) {
          h.priv[name] ??= { value: null };
          h.feed[name] = c;
        }
      }
    }
    if ((d as Any).nu) m.needsUpdate = true;
  }

  private matOf(ref: number | number[] | undefined): THREE.Material | THREE.Material[] {
    if (Array.isArray(ref)) return ref.map((id) => this.mats.get(id) ?? this.fallback);
    return (ref !== undefined ? this.mats.get(ref) : undefined) ?? this.fallback;
  }

  private instAttrs(id: number): void {
    const o = this.objs.get(id);
    const d = this.objDefs.get(id);
    if (!o || !d || !o.isInstancedMesh) return;
    const im = d.im !== undefined ? this.bufs.get(d.im) : undefined;
    if (im?.attr) {
      o.instanceMatrix = im.attr;
      im.objs.add(id);
      if (!o.userData.tapeHook) {
        o.userData.tapeHook = true;
        im.hooks.push(() => {
          o.boundingSphere = null;
          o.boundingBox = null;
        });
      }
    }
    const ic = d.ic !== undefined && d.ic >= 0 ? this.bufs.get(d.ic) : undefined;
    o.instanceColor = ic?.attr ?? null;
    if (ic) ic.objs.add(id);
    o.boundingSphere = null;
    o.boundingBox = null;
  }

  private obj(d: ObjDef): void {
    const g = d.g !== undefined ? this.geos.get(d.g) : undefined;
    const m = this.matOf(d.m);
    let o: Any;
    const k = d.k ?? 'mesh';
    if (k === 'sprite') {
      o = new THREE.Sprite(m as THREE.SpriteMaterial);
      if (d.sc) o.center.set(d.sc[0], d.sc[1]);
    } else if (!g) return;
    else if (k === 'inst') o = new THREE.InstancedMesh(g, m, 0);
    else if (k === 'skin') o = this.skinned(g, m, d);
    else if (k === 'batch') o = this.batched(g, m, d);
    else if (k === 'points') o = new THREE.Points(g, m as THREE.PointsMaterial);
    else if (k === 'line') o = new THREE.Line(g, m as THREE.LineBasicMaterial);
    else if (k === 'lseg') o = new THREE.LineSegments(g, m as THREE.LineBasicMaterial);
    else if (k === 'lloop') o = new THREE.LineLoop(g, m as THREE.LineBasicMaterial);
    else o = new THREE.Mesh(g, m);
    o.matrixAutoUpdate = false;
    o.matrixWorldAutoUpdate = false;
    o.visible = false;
    if (d.ow) o.userData.owner = d.ow;
    this.objs.set(d.id, o);
    this.objDefs.set(d.id, { ...d });
    if (d.ly !== undefined) o.layers.mask = d.ly;
    if (d.cd !== undefined && d.cd >= 0) o.customDepthMaterial = this.mats.get(d.cd);
    if (k === 'inst') {
      o.count = d.n ?? 0;
      this.instAttrs(d.id);
    }
    this.flags(o, d, k);
    this.root.add(o as unknown as THREE.Object3D);
  }

  private flags(o: Any, d: ObjDef, k: string): void {
    if (d.f !== undefined) {
      o.castShadow = (d.f & 1) !== 0;
      o.receiveShadow = (d.f & 2) !== 0;
      // bones are not ours to bound: a skinned mesh is always drawn
      o.frustumCulled = k === 'skin' ? false : (d.f & 4) !== 0;
    }
    if (d.ro !== undefined) o.renderOrder = d.ro;
  }

  private objUpdate(d: ObjDef): void {
    const o = this.objs.get(d.id);
    const def = this.objDefs.get(d.id);
    if (!o || !def) return;
    Object.assign(def, d);
    if (d.g !== undefined) {
      const g = this.geos.get(d.g);
      if (g) o.geometry = g;
    }
    if (d.m !== undefined) o.material = this.matOf(d.m);
    this.flags(o, d, def.k ?? 'mesh');
    if (o.isInstancedMesh) {
      if (d.n !== undefined) o.count = d.n;
      if (d.im !== undefined || d.ic !== undefined) this.instAttrs(d.id);
    }
    if (o.isBatchedMesh) this.batchTables(o, d as Any);
  }

  private skinned(g: THREE.BufferGeometry, m: THREE.Material | THREE.Material[], d: ObjDef): Any {
    const o = new THREE.SkinnedMesh(g, m) as Any;
    const p = d.sk ? this.bufs.get(d.sk.b) : undefined;
    if (!d.sk || !p) return o;
    const n = Math.floor(p.arr.length / 16);
    const bones: THREE.Bone[] = [];
    for (let i = 0; i < n; i++) bones.push(new THREE.Bone());
    const sk = new THREE.Skeleton(bones) as Any;
    sk.update = () => {};
    sk.boneMatrices.set(p.arr.length === sk.boneMatrices.length ? p.arr : Array.prototype.slice.call(p.arr, 0, sk.boneMatrices.length));
    o.bind(sk, new THREE.Matrix4().fromArray(d.sk.bm));
    o.bindMatrixInverse.fromArray(d.sk.bi);
    o.bindMode = d.sk.mode;
    p.skin = true;
    p.hooks.push(() => {
      // (three pads the bone array when it makes the bone texture: copy, never swap)
      const dst = sk.boneMatrices as Float32Array;
      if (dst.length >= p.arr.length) dst.set(p.arr as unknown as ArrayLike<number>);
      if (sk.boneTexture) sk.boneTexture.needsUpdate = true;
    });
    return o;
  }

  /** A BatchedMesh of three's own, fed the recorded tables: it culls and sorts per camera as in the take. */
  private batched(g: THREE.BufferGeometry, m: THREE.Material | THREE.Material[], d: ObjDef): Any {
    const bt = (d as Any).bt as { mi: number; mb: number; cb: number; pf: boolean; so: boolean } | undefined;
    if (!bt) return new THREE.Mesh(g, m);
    const o = new THREE.BatchedMesh(Math.max(1, bt.mi), 3, 3, Array.isArray(m) ? m[0] : m) as Any;
    o.geometry.dispose();
    o.geometry = g;
    o._geometryInitialized = true;
    o.perObjectFrustumCulled = bt.pf;
    o.sortObjects = bt.so;
    const link = (p: BufP | undefined, tex: () => Any): void => {
      if (!p) return;
      const push = (): void => {
        const t = tex();
        if (!t) return;
        const dst = t.image.data as Float32Array;
        if (dst.length === p.arr.length) dst.set(p.arr as unknown as ArrayLike<number>);
        else t.image.data = new Float32Array(p.arr as unknown as ArrayLike<number>);
        t.needsUpdate = true;
        o.boundingSphere = null;
        o.boundingBox = null;
      };
      p.hooks.push(push);
      push();
    };
    link(this.bufs.get(bt.mb), () => o._matricesTexture);
    if (bt.cb >= 0) {
      o._initColorsTexture();
      link(this.bufs.get(bt.cb), () => o._colorsTexture);
    }
    this.batchTables(o, d as Any);
    return o;
  }

  private batchTables(o: Any, d: { bi?: number[]; bg?: Any[] }): void {
    if (d.bi) {
      const list: { visible: boolean; active: boolean; geometryIndex: number }[] = [];
      for (let i = 0; i + 1 < d.bi.length; i += 2) list.push({ visible: (d.bi[i] & 1) !== 0, active: (d.bi[i] & 2) !== 0, geometryIndex: d.bi[i + 1] });
      o._instanceInfo = list;
      o._visibilityChanged = true;
    }
    if (d.bg) {
      o._geometryInfo = d.bg.map((x) => {
        const out: Any = {};
        for (const k in x) {
          const v = x[k];
          out[k] = v && v.box ? new THREE.Box3(new THREE.Vector3(v.box[0], v.box[1], v.box[2]), new THREE.Vector3(v.box[3], v.box[4], v.box[5])) : v && v.sph ? new THREE.Sphere(new THREE.Vector3(v.sph[0], v.sph[1], v.sph[2]), v.sph[3]) : v;
        }
        return out;
      });
      o._geometryCount = o._geometryInfo.length;
      o._visibilityChanged = true;
    }
    o.boundingSphere = null;
    o.boundingBox = null;
  }

  private light(d: LightDef): void {
    let l = this.lights.get(d.id);
    if (!l) {
      if (d.k === 'dir') l = new THREE.DirectionalLight();
      else if (d.k === 'hemi') l = new THREE.HemisphereLight();
      else if (d.k === 'point') l = new THREE.PointLight();
      else if (d.k === 'spot') l = new THREE.SpotLight();
      else if (d.k === 'amb') l = new THREE.AmbientLight();
      else return;
      l!.matrixAutoUpdate = false;
      l!.matrixWorldAutoUpdate = false;
      if (l!.target) {
        l!.target.matrixAutoUpdate = false;
        l!.target.matrixWorldAutoUpdate = false;
      }
      this.lights.set(d.id, l!);
      this.root.add(l as unknown as THREE.Object3D);
    }
    const s = d.s;
    const a = l as Any;
    const old = this.lightS.get(d.id);
    if (old) {
      // where it was a tick ago (pooled lamps jump from post to post: that is not blended)
      a.userData.tapeX = old[5];
      a.userData.tapeY = old[6];
      a.userData.tapeZ = old[7];
      a.userData.tapeT = this.applying;
    }
    this.lightS.set(d.id, s);
    a.visible = s[0] === 1;
    a.color.setRGB(s[1], s[2], s[3]);
    a.intensity = s[4];
    a.position.set(s[5], s[6], s[7]);
    a.matrixWorld.makeTranslation(s[5], s[6], s[7]);
    if (a.target) {
      a.target.position.set(s[8], s[9], s[10]);
      a.target.matrixWorld.makeTranslation(s[8], s[9], s[10]);
    }
    if (a.distance !== undefined) a.distance = s[11];
    if (a.decay !== undefined) a.decay = s[12];
    if (a.angle !== undefined) a.angle = s[13];
    if (a.penumbra !== undefined) a.penumbra = s[14];
    if (a.groundColor) a.groundColor.setRGB(s[15], s[16], s[17]);
    const sh = a.shadow;
    if (sh) {
      a.castShadow = s[18] === 1;
      sh.bias = s[19];
      sh.normalBias = s[20];
      sh.radius = s[21];
      if (s[22] > 0 && (sh.mapSize.x !== s[22] || sh.mapSize.y !== s[23])) {
        sh.mapSize.set(s[22], s[23]);
        sh.map?.dispose();
        sh.map = null;
      }
      const c = sh.camera;
      if (c.isOrthographicCamera) {
        c.left = s[24];
        c.right = s[25];
        c.top = s[26];
        c.bottom = s[27];
      }
      c.near = s[28];
      c.far = s[29];
      c.updateProjectionMatrix();
      if (sh.intensity !== undefined) sh.intensity = s[30];
      if (s[31] > 0) sh.blurSamples = s[31];
    }
  }

  private sceneState(s: Record<string, Enc>, bin: Uint8Array<ArrayBuffer>): void {
    const e = this.ctx.engine;
    const sc = e.scene as Any;
    const f = (s.fog as Any)?.l as number[] | undefined;
    if (!f) sc.fog = null;
    else if (f[0] === 2) {
      if (!sc.fog?.isFogExp2) sc.fog = new THREE.FogExp2(0xffffff, f[4]);
      sc.fog.color.setRGB(f[1], f[2], f[3]);
      sc.fog.density = f[4];
    } else {
      if (!sc.fog?.isFog) sc.fog = new THREE.Fog(0xffffff, f[4], f[5]);
      sc.fog.color.setRGB(f[1], f[2], f[3]);
      sc.fog.near = f[4];
      sc.fog.far = f[5];
    }
    sc.background = s.bg ? this.dec(s.bg, bin) : null;
    sc.environment = s.env ? this.dec(s.env, bin) : null;
    if (typeof s.envI === 'number') sc.environmentIntensity = s.envI;
    if (typeof s.bgI === 'number') sc.backgroundIntensity = s.bgI;
    if (typeof s.bgB === 'number') sc.backgroundBlurriness = s.bgB;
    if (typeof s.exp === 'number') e.renderer.toneMappingExposure = s.exp;
    const cc = (s.cc as Any)?.c as number[] | undefined;
    if (cc) e.renderer.setClearColor(new THREE.Color(cc[0], cc[1], cc[2]));
    const bloom = (s.bloom as Any)?.l as number[] | undefined;
    const post = e.post as Any;
    if (bloom && post?.bloom) {
      post.bloom.strength = bloom[0];
      post.bloom.radius = bloom[1];
      post.bloom.threshold = bloom[2];
    }
  }
}

const EMPTY = new Uint8Array(0);

/** FNV-1a of a string (+ its length): a short name for a shader source. */
function hashStr(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36) + '.' + s.length;
}

function ctorOf(name: string): new (a: number[]) => ArrayBufferView {
  const C = (globalThis as unknown as Record<string, unknown>)[name];
  return (typeof C === 'function' ? C : Float32Array) as new (a: number[]) => ArrayBufferView;
}
