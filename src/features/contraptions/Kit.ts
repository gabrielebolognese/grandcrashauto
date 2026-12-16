import * as THREE from 'three';
import { G, groups } from '../../core/Physics';
import type { FeatureSave } from '../../core/Save';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { registry, type Handoff, type SpawnAt, type SpawnHandle } from '../../game/registry';
import { describeParams, paramWords, resolveParams, takeParamWords, type ParamValues } from '../spawn/params';
import { buildBarrels, buildCrate, buildDominoes, buildPins, standsAlone } from './build';
import { KIT } from './config';
import { KIT_DEFS, resolveKit, type KitDef, type KitType } from './defs';
import { P_BARREL, P_BARRELX, P_DOMINO, P_PIN, Pieces, type PieceGroup, type PieceSpec } from './Pieces';
import { makeLooks, updateLooks, type KitLooks } from './shapes';
import { KitSound } from './sound';
import { Statics, yawOf, type StaticBuild } from './Statics';

const DEG = Math.PI / 180;
const _up = new THREE.Vector3(0, 1, 0);
const _down = new THREE.Vector3(0, -1, 0);
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _o = new THREE.Vector3();
const _d = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _corner = new THREE.Vector3();

/** A prefab's moving / sensing part (tower rows, car walls, cannons, pads, trampolines, loop assist). */
export interface PrefabPart {
  alive(): boolean;
  setFrozen(on: boolean): void;
  /** Absent = an editor move respawns the prefab. */
  setPose?(p: THREE.Vector3, q: THREE.Quaternion): void;
  bounds?(toFrame: THREE.Matrix4, out: THREE.Box3): void;
  position(out: THREE.Vector3): THREE.Vector3 | null;
  fixedUpdate?(dt: number): void;
  update?(dt: number, real: number): void;
  shift?(d: THREE.Vector3): void;
  remove(): void;
  stats?(): Record<string, number | string>;
}

/** A shared manager behind some parts (one InstancedMesh for every tower, the pads' materials…). */
export interface KitSub {
  init?(): void;
  fixedUpdate?(dt: number): void;
  postStep?(dt: number): void;
  update?(dt: number, real: number): void;
  dispose(): void;
}

export interface Prefab {
  seq: number;
  def: KitDef;
  params: ParamValues;
  scale: number;
  /** LOCAL placement point (shifted with the floating origin) + frame rotation. */
  p: THREE.Vector3;
  q: THREE.Quaternion;
  frozen: boolean;
  alive: boolean;
  /** Placed by the G06 editor (its layout saves it; `kit clear` leaves it). */
  editor: boolean;
  group: PieceGroup | null;
  sb: StaticBuild | null;
  part: PrefabPart | null;
  handle: SpawnHandle;
  reduced: number;
  asked: number;
  t: number;
  seed: number;
}

interface KitSaveData {
  last: Record<string, ParamValues>;
}

/** ctx.features.contraptions */
export interface KitApi {
  /** `kit …` words → report. */
  command(args: string[]): string;
  /** Spawn a prefab by type / id / alias at a LOCAL point (yaw rad, game convention), live. */
  spawnAt(type: string, at: THREE.Vector3, yaw: number, params?: Record<string, unknown>): SpawnHandle | null;
  /** Remove every contraption (editor ones too with all = true); returns how many prefabs went. */
  clear(all?: boolean): number;
  list(): readonly Prefab[];
  /** Last used params of a type (Spawn menu / U reuse them). */
  lastParams(type: string): ParamValues;
  readonly pieces: number;
  readonly fallen: number;
}

/**
 * G08 · Contraption kit (feature 'contraptions'): 12 prefabs, each one spawnable (`kit.<type>`) that turns into many
 * physics pieces. Pieces (dominoes, pins, barrels, crates, cannon ammo) live in `Pieces` (one draw per kind), static
 * builds (ramps, loops, half-pipes) in `Statics`, moving / sensing parts (tower rows via D03, car walls via V01, the
 * cannon, boost pads, trampolines, loop assist) are PrefabParts. Frozen (G06 BUILD) = no bodies; live = bodies built
 * ≤ 50 per frame. Caps (400 phone / 1,500 desktop pieces) shrink big prefabs ("reduced for your device").
 */
export class Kit implements FeatureSystem, KitApi {
  readonly name = 'contraptions';
  readonly looks: KitLooks;
  readonly sound: KitSound;
  readonly piecesSys: Pieces;
  readonly statics: Statics;
  private prefabs: Prefab[] = [];
  private seq = 0;
  private store: FeatureSave<KitSaveData>;
  private offs: (() => void)[] = [];
  private hoff: Handoff = { position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true };
  /** Part makers registered by the slice modules (towers, car walls, cannon, pads, trampolines, loop assist). */
  readonly makers = new Map<KitType, (pf: Prefab, kit: Kit) => PrefabPart | null>();
  /** Their shared managers (installParts adds them; init / per-step / dispose follow the kit's). */
  readonly subs: KitSub[] = [];
  stats = { spawned: 0, reducedToasts: 0 };

  constructor(readonly ctx: GameContext) {
    this.looks = makeLooks();
    this.sound = new KitSound(ctx);
    this.piecesSys = new Pieces(ctx, this.looks, this.sound);
    this.statics = new Statics(ctx, this.looks.staticMat);
    this.store = ctx.save.feature<KitSaveData>('contraptions', { last: {} });
  }

  init(): void {
    const { ctx } = this;
    this.piecesSys.init();
    for (const s of this.subs) s.init?.();
    this.offs.push(
      ctx.events.on('originShift', ({ delta }) => {
        for (const pf of this.prefabs) {
          pf.p.x -= delta.x;
          pf.p.z -= delta.z;
          pf.part?.shift?.(delta);
        }
      }),
      // G04 `despawn all` and flat-world switches: the kit's own spawns go too (the editor keeps its layout)
      ctx.events.on('spawn.cleared', () => void this.clear(false)),
      ctx.events.on('worldProfile', (e) => {
        if (e.change === 'enter' || e.change === 'leave') this.clear(false);
      }),
    );
  }

  get pieces(): number {
    return this.piecesSys.count;
  }

  get fallen(): number {
    return this.piecesSys.fallenTotal();
  }

  list(): readonly Prefab[] {
    return this.prefabs;
  }

  lastParams(type: string): ParamValues {
    const d = resolveKit(type);
    if (!d) return {};
    return resolveParams(registry.spawnable(`kit.${d.type}`), null, this.store.data.last[d.type] ?? null);
  }

  // ─────────────────────────────── spawning ───────────────────────────────
  /** The SpawnableDef.spawn of every prefab (G04 Spawn menu, G06 editor, the kit command). */
  spawnFor(def: KitDef, at: SpawnAt): SpawnHandle | null {
    const { ctx } = this;
    const sdef = registry.spawnable(`kit.${def.type}`);
    const given = at.params ?? null;
    const params = resolveParams(sdef, given, this.store.data.last[def.type] ?? null);
    if (given && Object.keys(given).length) this.remember(def.type, params);
    const sc = at.scale === undefined ? 1 : typeof at.scale === 'number' ? at.scale : (at.scale.x + at.scale.y + at.scale.z) / 3;
    const scale = Math.max(0.1, Math.min(10, Number.isFinite(sc) ? sc : 1));
    const q = at.rotation ? at.rotation.clone() : new THREE.Quaternion().setFromAxisAngle(_up, at.yaw);
    const sky = at.how === 'sky';
    const pf: Prefab = {
      seq: ++this.seq, def, params, scale, p: at.position.clone(), q, frozen: !!at.frozen, alive: true, editor: at.owner === 'editor',
      group: null, sb: null, part: null, handle: null as unknown as SpawnHandle, reduced: 0, asked: 0, t: performance.now() / 1000,
      seed: (Math.floor(Math.abs(at.position.x + ctx.origin.offset.x) * 7 + Math.abs(at.position.z + ctx.origin.offset.z) * 13) ^ (this.seq * 2654435761)) >>> 0,
    };
    pf.handle = this.handleOf(pf);
    let ok = false;
    try {
      ok = this.build(pf, sky, at);
    } catch (err) {
      console.error(`[kit] ${def.type} failed`, err);
      ok = false;
    }
    if (!ok) {
      this.teardown(pf);
      return null;
    }
    this.prefabs.push(pf);
    this.stats.spawned++;
    if (pf.reduced > 0 && !pf.editor) {
      this.stats.reducedToasts++;
      ctx.events.emit('toast', { text: `${def.icon} ${def.name}: reduced to ${Math.max(0, pf.asked - pf.reduced)} for your device`, ms: 2200 });
    }
    ctx.events.emit('contraptions.spawned', { type: def.type, position: pf.p, pieces: pf.group?.live ?? 0, frozen: pf.frozen });
    return pf.handle;
  }

  private build(pf: Prefab, sky: boolean, at: SpawnAt): boolean {
    const { ctx } = this;
    const t = pf.def.type;
    const v = pf.params;
    const room = (k: number) => this.piecesSys.room(k);
    switch (t) {
      case 'dominowall': {
        let n = Math.round((v.count as number) ?? 60);
        pf.asked = n;
        if (ctx.quality.level === 'low' && n > 100) n = Math.round(n * KIT.lowDominoK);
        const max = Math.min(200, room(P_DOMINO));
        if (max < 2) return this.full(pf);
        const specs = buildDominoes({ ...v, count: Math.min(n, max) }, pf.scale, pf.seed, max);
        pf.reduced = Math.max(0, pf.asked - specs.length);
        return this.addPieces(pf, specs, sky, at);
      }
      case 'pins': {
        pf.asked = 10;
        if (room(P_PIN) < 10) return this.full(pf);
        return this.addPieces(pf, buildPins(v, pf.scale, pf.seed), sky, at);
      }
      case 'barrelpyramid': {
        const L = Math.round((v.levels as number) ?? 6);
        pf.asked = (L * (L + 1) * (L + 2)) / 6;
        const max = Math.min(220, room(P_BARREL), room(P_BARRELX));
        if (max < 1) return this.full(pf);
        const specs = buildBarrels(v, pf.scale, pf.seed, max);
        pf.reduced = Math.max(0, pf.asked - specs.length);
        return this.addPieces(pf, specs, sky, at);
      }
      case 'crate': {
        pf.asked = 1;
        if (!this.addPieces(pf, buildCrate(v, pf.scale), sky, at)) return false;
        pf.group!.blastR = (v.blast as number) ?? 18;
        pf.group!.fuseS = (v.fuse as number) ?? 1.5;
        return true;
      }
      case 'ramp': {
        const g = this.groundFor(pf, sky);
        pf.sb = this.statics.ramp(v, pf.scale, _v.set(pf.p.x, g - 0.04, pf.p.z), pf.q, (s) => this.blowUp(pf, s));
        return !!pf.sb;
      }
      case 'loop': {
        const g = this.groundFor(pf, sky);
        const r = this.statics.loop(v, pf.scale, _v.set(pf.p.x, g - 0.03, pf.p.z), pf.q);
        if (!r) return false;
        pf.sb = r.sb;
        pf.part = this.makers.get('loop')?.(pf, this) ?? null;
        return true;
      }
      case 'halfpipe': {
        const g = this.groundFor(pf, sky);
        const r = this.statics.halfpipe(v, pf.scale, _v.set(pf.p.x, g - 0.05, pf.p.z), pf.q);
        if (!r) return false;
        pf.sb = r.sb;
        return true;
      }
      default: {
        const make = this.makers.get(t);
        if (!make) return false;
        if (sky) pf.p.y = this.groundFor(pf, true);
        pf.part = make(pf, this);
        return !!pf.part;
      }
    }
  }

  private full(pf: Prefab): boolean {
    if (!pf.editor) this.ctx.events.emit('toast', { text: `${pf.def.icon} Too many contraption pieces alive (${this.piecesSys.count} / ${this.piecesSys.cap()}): kit clear makes room`, ms: 2400 });
    return false;
  }

  /** Ground (or deck) height under the placement point; sky spawns of static builds land on it. */
  private groundFor(pf: Prefab, sky: boolean): number {
    if (!sky) return pf.p.y;
    const y = this.surfaceY(pf.p.x, pf.p.z, pf.p.y);
    pf.p.y = y;
    return y;
  }

  private addPieces(pf: Prefab, specs: PieceSpec[], sky: boolean, at: SpawnAt): boolean {
    const P = this.piecesSys;
    const g = P.newGroup(pf.p, pf.q);
    g.frozen = pf.frozen;
    pf.group = g;
    const yawOnly = Math.abs(pf.q.x) < 1e-3 && Math.abs(pf.q.z) < 1e-3;
    const drop = sky ? Math.min(-2, at.velocity?.y ?? -6) : 0;
    let made = 0;
    for (const s of specs) {
      if (!sky && yawOnly && standsAlone(s.kind)) {
        _w.set(s.ox, 0, s.oz).applyQuaternion(pf.q).add(pf.p);
        s.oy += this.surfaceY(_w.x, _w.z, pf.p.y) - pf.p.y;
      }
      const p = P.add(g, s);
      if (!p) {
        pf.reduced++;
        continue;
      }
      if (sky) p.vy = drop; // awake: it falls
      made++;
    }
    return made > 0;
  }

  /** Surface under (x, z): a ray down onto WORLD colliders (decks, roofs, our ramps) near refY, else the terrain. */
  surfaceY(x: number, z: number, refY: number): number {
    const { ctx } = this;
    let g = 0;
    try {
      const h = ctx.world.groundHeightAt(x, z);
      g = Number.isFinite(h) ? h : 0;
    } catch {
      g = 0;
    }
    _o.set(x, Math.max(refY, g) + 3, z);
    try {
      const hit = ctx.physics.raycast(_o, _down, _o.y - g + 2, groups(G.ALL, G.WORLD));
      if (hit) {
        const y = _o.y - hit.toi;
        if (y > g - 0.5) return y;
      }
    } catch {
      /* no physics yet */
    }
    return g;
  }

  private remember(type: KitType, v: ParamValues): void {
    this.store.update((d) => {
      d.last[type] = { ...v };
    });
  }

  // ─────────────────────────────── handles ───────────────────────────────
  private handleOf(pf: Prefab): SpawnHandle {
    const pos = new THREE.Vector3();
    const h: SpawnHandle = {
      get alive() {
        return pf.alive;
      },
      get position() {
        return pf.alive ? kitPos(pf, pos) : null;
      },
      get object() {
        return pf.sb?.mesh;
      },
      scaled: true,
      rotated: true,
      despawn: () => this.remove(pf),
      setFrozen: (on: boolean) => this.freeze(pf, on),
      bounds: (toFrame: THREE.Matrix4, out: THREE.Box3) => this.bounds(pf, toFrame, out),
    };
    const movable = pf.def.type !== 'towerrow' && pf.def.type !== 'carwall';
    if (movable) (h as { setPose?: (p: THREE.Vector3, q: THREE.Quaternion) => void }).setPose = (p, q) => this.pose(pf, p, q);
    return h;
  }

  private freeze(pf: Prefab, on: boolean): void {
    if (!pf.alive) return;
    pf.frozen = on;
    if (pf.group) this.piecesSys.setFrozen(pf.group, on);
    pf.part?.setFrozen(on);
  }

  private pose(pf: Prefab, p: THREE.Vector3, q: THREE.Quaternion): void {
    if (!pf.alive) return;
    pf.p.copy(p);
    pf.q.copy(q);
    if (pf.group) {
      const g = pf.group;
      const yawOnly = Math.abs(q.x) < 1e-3 && Math.abs(q.z) < 1e-3;
      // standing pieces follow the ground under their new spot
      if (yawOnly) {
        for (const pc of g.pieces) {
          if (pc.dead || !standsAlone(pc.kind)) continue;
          _w.set(pc.ox, 0, pc.oz).applyQuaternion(q).add(p);
          pc.oy = this.surfaceY(_w.x, _w.z, p.y) - p.y + pc.sy / 2;
        }
      }
      this.piecesSys.setPose(g, p, q);
    }
    if (pf.sb) {
      const lift = pf.def.type === 'ramp' ? -0.04 : pf.def.type === 'loop' ? -0.03 : -0.05;
      this.statics.pose(pf.sb, _v.set(p.x, p.y + lift, p.z), q);
    }
    pf.part?.setPose?.(p, q);
  }

  private bounds(pf: Prefab, toFrame: THREE.Matrix4, out: THREE.Box3): void {
    if (pf.group) this.piecesSys.bounds(pf.group, toFrame, out);
    if (pf.sb) {
      const mesh = pf.sb.mesh;
      mesh.updateWorldMatrix(true, false);
      const bb = mesh.geometry.boundingBox;
      if (bb) {
        _m.multiplyMatrices(toFrame, mesh.matrixWorld);
        for (let i = 0; i < 8; i++) out.expandByPoint(_corner.set(i & 1 ? bb.max.x : bb.min.x, i & 2 ? bb.max.y : bb.min.y, i & 4 ? bb.max.z : bb.min.z).applyMatrix4(_m));
      }
    }
    pf.part?.bounds?.(toFrame, out);
  }

  /** A ramp blown apart (D01): planks + dust, then it is gone (deferred: D01 is mid-apply). */
  private blowUp(pf: Prefab, sb: StaticBuild): void {
    const { ctx } = this;
    const p = sb.mesh.position.clone();
    p.y += sb.half.y;
    queueMicrotask(() => {
      if (!sb.alive) return;
      this.statics.remove(sb);
      if (pf.sb === sb) pf.sb = null;
      const k = Math.max(1, sb.half.z / 6);
      ctx.damage?.debris.burst(p, { count: Math.round(10 * k), size: 0.5 * Math.min(3, k), look: 'wood', speed: 7 });
      ctx.fx.dust(p, Math.min(3, 1.2 * k), '#c9a77a');
    });
  }

  remove(pf: Prefab): void {
    if (!pf.alive) return;
    this.teardown(pf);
    const i = this.prefabs.indexOf(pf);
    if (i >= 0) this.prefabs.splice(i, 1);
  }

  private teardown(pf: Prefab): void {
    pf.alive = false;
    if (pf.group) this.piecesSys.removeGroup(pf.group);
    if (pf.sb) this.statics.remove(pf.sb);
    pf.sb = null;
    try {
      pf.part?.remove();
    } catch (err) {
      console.warn('[kit] part removal failed', err);
    }
    pf.part = null;
  }

  clear(all = false): number {
    let n = 0;
    for (let i = this.prefabs.length - 1; i >= 0; i--) {
      const pf = this.prefabs[i];
      if (pf.editor && !all) continue;
      this.remove(pf);
      n++;
    }
    return n;
  }

  /** Stand everything back up: every kit prefab (not the editor's) respawns where it was, with its params. */
  resetAll(): number {
    const list = this.prefabs.filter((p) => !p.editor);
    let n = 0;
    for (const pf of list) {
      const at: SpawnAt = { position: pf.p.clone(), yaw: yawOf(pf.q), how: 'command', rotation: pf.q.clone(), scale: pf.scale, params: { ...pf.params } };
      this.remove(pf);
      if (this.spawnFor(pf.def, at)) n++;
    }
    return n;
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  fixedUpdate(dt: number): void {
    for (const s of this.subs) s.fixedUpdate?.(dt);
    for (const pf of this.prefabs) if (pf.part && !pf.frozen) pf.part.fixedUpdate?.(dt);
  }

  postStep(dt: number): void {
    this.piecesSys.postStep(dt);
    for (const s of this.subs) s.postStep?.(dt);
  }

  update(dt: number, alpha: number): void {
    const real = Math.min(0.1, this.ctx.engine.realDt || dt);
    this.piecesSys.update(dt, alpha);
    updateLooks(this.looks);
    for (const s of this.subs) s.update?.(dt, real);
    for (let i = this.prefabs.length - 1; i >= 0; i--) {
      const pf = this.prefabs[i];
      pf.part?.update?.(dt, real);
      // a prefab whose every piece went off (crates) / whose build was blown up is gone
      const dead = (!pf.group || pf.group.live <= 0) && (!pf.sb || !pf.sb.alive) && (!pf.part || !pf.part.alive());
      if (dead) {
        pf.alive = false;
        this.teardown(pf);
        this.prefabs.splice(i, 1);
      }
    }
  }

  // ─────────────────────────────── the kit command ───────────────────────────────
  command(args: string[]): string {
    const w0 = args[0] ?? 'list';
    if (w0 === 'list' || w0 === 'help' || w0 === 'stats') return this.listText();
    if (w0 === 'clear') {
      const n = this.clear(args[1] === 'all');
      return `cleared ${n} contraption${n === 1 ? '' : 's'}${args[1] === 'all' ? '' : ' (editor layouts stay: kit clear all)'}`;
    }
    if (w0 === 'reset' || w0 === 'restore' || w0 === 'rewind') {
      const n = this.resetAll();
      return `reset ${n} contraption${n === 1 ? '' : 's'}: everything stands again`;
    }
    if (w0 === 'params') {
      const d = resolveKit(args[1] ?? '');
      if (!d) return `error: kit params <${KIT_DEFS.map((x) => x.type).join('|')}>`;
      return `kit ${d.type}: ${d.params.map((p) => ('options' in p ? `${p.key} ${(p as { options: readonly string[] }).options.join('|')}` : `${p.key} ${(p as { min: number }).min}–${(p as { max: number }).max}`)).join(' · ')} · now: ${describeParams(registry.spawnable(`kit.${d.type}`), this.lastParams(d.type))}`;
    }
    const def = resolveKit(w0);
    if (!def) return `error: no contraption called "${w0}". kit list shows them (${KIT_DEFS.map((d) => d.type).join(', ')})`;
    return this.spawnCommand(def, args.slice(1));
  }

  private spawnCommand(def: KitDef, words: string[]): string {
    const { ctx } = this;
    const sdef = registry.spawnable(`kit.${def.type}`);
    const { rest, values } = takeParamWords(sdef, words);
    let ahead: number | undefined;
    let at: { ax: number; az: number } | null = null;
    let yawDeg: number | undefined;
    let scale = 1;
    let frozen = false;
    let quiet = false;
    let cross = false;
    for (let i = 0; i < rest.length; i++) {
      const w = rest[i];
      const n1 = parseFloat(rest[i + 1] ?? '');
      if ((w === 'ahead' || w === 'front') && Number.isFinite(n1)) {
        ahead = n1;
        i++;
      } else if (w === 'at' && Number.isFinite(n1) && Number.isFinite(parseFloat(rest[i + 2] ?? ''))) {
        at = { ax: n1, az: parseFloat(rest[i + 2]) };
        i += 2;
      } else if ((w === 'yaw' || w === 'heading' || w === 'turn') && Number.isFinite(n1)) {
        yawDeg = n1;
        i++;
      } else if ((w === 'scale' || w === 'size') && Number.isFinite(n1)) {
        scale = Math.max(0.1, Math.min(10, n1));
        i++;
      } else if (w === 'here') ahead = 0;
      else if (w === 'crosshair' || w === 'aim') cross = true;
      else if (w === 'frozen' || w === 'still') frozen = true;
      else if (w === 'quiet') quiet = true;
      else if (w === 'live') frozen = false;
      else return `error: kit ${def.type}: what is "${w}"? (ahead D | at X Z | here | crosshair | yaw D | scale S | ${def.params.map((p) => p.key).join(' | ')} V)`;
    }
    const me = ctx.control.handoff(this.hoff);
    const off = ctx.origin.offset;
    let yaw = me.yaw;
    const pos = new THREE.Vector3();
    let where = '';
    if (at) {
      pos.set(at.ax - off.x, 0, at.az - off.z);
      if (yawDeg !== undefined) yaw = yawDeg * DEG;
      pos.y = this.surfaceY(pos.x, pos.z, me.position.y);
      where = `at ${Math.round(at.ax)} ${Math.round(at.az)}`;
    } else {
      if (cross && this.crosshair(pos)) {
        ctx.engine.camera.getWorldDirection(_d);
        yaw = Math.atan2(_d.x, _d.z);
        where = `at the crosshair (${Math.round(pos.distanceTo(me.position))} m)`;
      } else {
        const dist = ahead ?? defaultAhead(def);
        pos.set(me.position.x + Math.sin(yaw) * dist, 0, me.position.z + Math.cos(yaw) * dist);
        where = dist === 0 ? 'here' : `${Math.round(dist)} m ahead`;
      }
      if (yawDeg !== undefined) yaw += yawDeg * DEG;
      pos.y = this.surfaceY(pos.x, pos.z, me.position.y);
    }
    const params = resolveParams(sdef, values, this.store.data.last[def.type] ?? null);
    const h = this.spawnFor(def, { position: pos, yaw, how: 'command', scale, params, frozen });
    if (!h) return `error: ${def.name} could not be built here${this.piecesSys.count >= this.piecesSys.cap() ? ' (piece cap reached: kit clear)' : ''}`;
    const pf = this.prefabs[this.prefabs.length - 1];
    if (!quiet) this.sound.whoosh(pos, 0.2);
    const desc = describeParams(sdef, params);
    const pieces = pf?.group ? ` · ${pf.group.live} pieces` : '';
    const red = pf && pf.reduced > 0 ? ` · reduced from ${pf.asked} for your device` : '';
    return `spawned ${def.icon} ${def.name} #${pf?.seq ?? '?'} ${where}${desc ? ` (${desc})` : ''}${pieces}${red}${frozen ? ' · frozen' : ''}`;
  }

  /** The camera's centre ray onto WORLD colliders (2 km), LOCAL → out. */
  private crosshair(out: THREE.Vector3): boolean {
    const cam = this.ctx.engine.camera;
    cam.getWorldPosition(_o);
    cam.getWorldDirection(_d);
    try {
      const hit = this.ctx.physics.raycast(_o, _d, 2000, groups(G.ALL, G.WORLD));
      if (hit) {
        out.copy(_o).addScaledVector(_d, hit.toi);
        return true;
      }
    } catch {
      /* no physics */
    }
    return false;
  }

  listText(): string {
    const me = this.ctx.control.handoff(this.hoff);
    const P = this.piecesSys;
    const lines = [
      `contraptions: ${this.prefabs.length} alive · ${P.count} pieces (cap ${P.cap()}) · ${P.fallenTotal()} fallen · ${P.awake} awake · ${P.pending} building · ${P.blasts} crate blasts`,
    ];
    for (const pf of this.prefabs.slice(-30)) {
      const pos = kitPos(pf, _v);
      const d = Math.round(pos.distanceTo(me.position));
      const pieces = pf.group ? ` · ${pf.group.live} pieces · ${pf.group.fallen} fallen` : '';
      const st = pf.part?.stats?.();
      const extra = st ? ` · ${Object.entries(st).map(([k, x]) => `${k} ${x}`).join(' · ')}` : '';
      lines.push(`  #${pf.seq} ${pf.def.icon} kit.${pf.def.type}${pf.editor ? ' (editor)' : ''}${pf.frozen ? ' frozen' : ''} · ${d} m away${pieces}${extra} · ${describeParams(registry.spawnable(`kit.${pf.def.type}`), pf.params, true) || 'defaults'}`);
    }
    lines.push(`prefabs: ${KIT_DEFS.map((d) => `${d.type}`).join(' · ')} · kit <type> [ahead D | at X Z | crosshair] [yaw D] [scale S] [key value…] · kit params <type> · kit reset · kit clear`);
    return lines.join('\n');
  }

  /** G14: kit prefabs (not the editor's) as command lines (ABSOLUTE). */
  bookmarkLines(): string {
    const off = this.ctx.origin.offset;
    const out: string[] = [];
    for (const pf of this.prefabs) {
      if (pf.editor || !pf.alive) continue;
      const words = paramWords(registry.spawnable(`kit.${pf.def.type}`), pf.params);
      const yaw = Math.round(yawOf(pf.q) / DEG);
      out.push(`kit ${pf.def.type} at ${Math.round((pf.p.x + off.x) * 10) / 10} ${Math.round((pf.p.z + off.z) * 10) / 10} yaw ${yaw}${pf.scale !== 1 ? ` scale ${Math.round(pf.scale * 100) / 100}` : ''}${words ? ` ${words}` : ''} quiet`);
      if (out.length >= 24) break;
    }
    return out.join('\n');
  }

  json(): Record<string, unknown> {
    const P = this.piecesSys;
    const parts: Record<string, number> = {};
    for (const pf of this.prefabs) parts[pf.def.type] = (parts[pf.def.type] ?? 0) + 1;
    const extra: Record<string, unknown> = {};
    for (const pf of this.prefabs) {
      const st = pf.part?.stats?.();
      if (st) extra[`${pf.def.type}#${pf.seq}`] = st;
    }
    return { prefabs: this.prefabs.length, byType: parts, pieces: P.count, cap: P.cap(), fallen: P.fallenTotal(), awake: P.awake, building: P.pending, blasts: P.blasts, bodiesMade: P.made, kinds: P.kindCounts(), parts: extra };
  }

  /** Public API: a live prefab at a LOCAL point. */
  spawnAt(type: string, at: THREE.Vector3, yaw: number, params?: Record<string, unknown>): SpawnHandle | null {
    const def = resolveKit(type);
    if (!def) return null;
    return this.spawnFor(def, { position: at.clone(), yaw, how: 'command', params: params ? { ...params } : undefined });
  }

  dispose(): void {
    this.clear(true);
    for (const off of this.offs) off();
    this.offs.length = 0;
    this.piecesSys.dispose();
    this.statics.clear();
    for (const s of this.subs) s.dispose();
    // materials stay alive (warmMaterials compiled their programs); textures follow them
  }
}

/** Where a prefab is now (first live piece, its build, its part, else its placement point). */
export function kitPos(pf: Prefab, out: THREE.Vector3): THREE.Vector3 {
  if (pf.group) for (const p of pf.group.pieces) if (!p.dead) return out.copy(p.cp);
  if (pf.sb) return out.copy(pf.sb.mesh.position);
  if (pf.part) {
    const r = pf.part.position(out);
    if (r) return r;
  }
  return out.copy(pf.p);
}

function defaultAhead(d: KitDef): number {
  switch (d.type) {
    case 'towerrow':
      return 140;
    case 'cannon':
      return 20;
    case 'trampoline':
    case 'boostpad':
    case 'ramp':
      return 18;
    default:
      return Math.max(20, Math.min(60, d.footprint * 2));
  }
}

