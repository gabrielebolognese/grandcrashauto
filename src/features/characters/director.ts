import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { C01_CLIPS, CLIP, clipId, clipLoops } from '../../npc/clips';
import type { CharacterPool } from './CharacterPool';
import type { CharacterHandle } from './types';
import { len2, len3 } from '../../npc/nogc';

/** Clips that read better a little off the ground (flying / falling bodies). */
const AIRBORNE = new Set(['hover', 'flyFwd', 'skydive', 'flail']);
/** One-shot strikes are replayed from the fighting stance every ~1.2 s so the lineup keeps moving. */
const STRIKES = new Set(['jabL', 'jabR', 'hook', 'uppercut', 'kick', 'roundhouse']);
/** 'fight' = a street fighter: random strikes from the fighting stance. */
const FIGHT = ['jabL', 'jabR', 'jabL', 'hook', 'uppercut', 'kick', 'roundhouse'];
const fighter = (clip: string) => clip === 'fight' || STRIKES.has(clip);
/** A clip name the director accepts (real clips + 'fight'). */
const known = (clip: string) => clip === 'fight' || clipId(clip) >= 0;
/** Command words arrive in lower case: "lookup" → "lookUp" (the clip names' own spelling). */
const spelled = (w: string): string => (known(w) ? w : (Object.keys(CLIP).find((c) => c.toLowerCase() === w.toLowerCase()) ?? w));
const TAU = Math.PI * 2;
const wrap = (a: number) => {
  a = (a + Math.PI) % TAU;
  if (a < 0) a += TAU;
  return a - Math.PI;
};

type React = 'none' | 'flinch' | 'cower' | 'air' | 'lie' | 'getup' | 'rag';
const GRAVITY = 13.5; // m/s²: a touch heavier than real for snappy cartoon arcs

interface Actor {
  h: CharacterHandle;
  clip: string;
  x: number;
  y: number;
  z: number;
  /** Home yaw (facing the camera at spawn) and the current body yaw (turns toward blasts). */
  yaw0: number;
  yaw: number;
  turnTo: number | null;
  turnT: number;
  t: number;
  react: React;
  reactAt: number;
  reactT: number;
  /** Ballistic flight (thrown by a blast / dropped from the sky). */
  vx: number;
  vy: number;
  vz: number;
  spin: number;
  front: boolean;
  /** C03: the ragdoll body flying for this actor ('rag'), -1 = none. */
  ragId: number;
}

const _v = new THREE.Vector3();
const _fwd = new THREE.Vector3();
const _right = new THREE.Vector3();
const _target = new THREE.Vector3();

/**
 * The video maker's people (`char …` commands): lineups and groups placed in front of the camera, kept animated
 * (strikes replay from the guard), and reacting to blasts: the body half-turns toward the flash with the head
 * leading (the pool's rubberneck), then a flinch when the boom arrives, cowering close by, falling flat inside the
 * blast and getting back up. Owner of its handles: the pool shifts their matrices on 'originShift'.
 */
export class CharDirector {
  private actors: Actor[] = [];
  private aimLeft = 0;
  private aimActor: Actor | null = null;
  private aimT = 0;
  private center = new THREE.Vector3();
  private hasCenter = false;

  constructor(private ctx: GameContext, private pool: CharacterPool) {}

  get count(): number {
    return this.actors.length;
  }

  run(args: string[]): string {
    const sub = (args[0] ?? '').toLowerCase();
    switch (sub) {
      case 'lineup':
        return this.lineup();
      case 'spawn':
        return this.spawn(args.slice(1));
      case 'play':
        return this.playAll(spelled(args[1] ?? ''));
      case 'aim':
        return this.aim(Number(args[1] ?? 6));
      case 'blast':
        return this.blast(Number(args[1] ?? 60), Number(args[2] ?? 6));
      case 'clear':
        return this.clear();
      case 'clips':
        return `clips: ${C01_CLIPS.join(' ')} fight (random strikes) · also idle walk run flee talk phone lookAround armsCrossed sit cheer clap jump sway flinch tumble lieBack lookUp waveHi shrug duckCover point facepalm …`;
      case 'stats':
      case '': {
        const s = this.pool.stats;
        return `characters: ${s.instances} pooled (${this.actors.length} from char), live ${s.live}, rows ${s.rows}, frozen ${s.frozenRows}, drawn ${s.drawn.join('/')}, ${s.drawCalls} draw calls`;
      }
      default:
        return 'error: char lineup | spawn N [clip] [at X Z] | play <clip> | aim [s] | blast [m] [radius] | clear | clips | stats';
    }
  }

  /** Camera ground frame: position on the ground `dist` m ahead, forward / right unit vectors (horizontal). */
  private frame(dist: number, out: THREE.Vector3): void {
    const cam = this.ctx.engine.camera;
    cam.updateMatrixWorld();
    _v.setFromMatrixPosition(cam.matrixWorld);
    cam.getWorldDirection(_fwd);
    _fwd.y = 0;
    if (_fwd.lengthSq() < 1e-6) _fwd.set(0, 0, -1);
    _fwd.normalize();
    _right.set(-_fwd.z, 0, _fwd.x); // camera right on the ground
    out.copy(_v).addScaledVector(_fwd, dist);
    out.y = this.ctx.world.groundHeightAt(out.x, out.z);
  }

  private add(clip: string, x: number, z: number, lookFrom: THREE.Vector3, seed: number): Actor {
    const h = this.pool.create({ look: 'random', seed, clip });
    const ground = this.ctx.world.groundHeightAt(x, z);
    const y = ground + (AIRBORNE.has(clip) ? 0.7 : 0);
    const yaw = Math.atan2(lookFrom.x - x, lookFrom.z - z);
    h.setPose(x, y, z, yaw);
    const a: Actor = { h, clip, x, y, z, yaw0: yaw, yaw, turnTo: null, turnT: 0, t: Math.random() * 1.2, react: 'none', reactAt: 0, reactT: 0, vx: 0, vy: 0, vz: 0, spin: 0, front: false, ragId: -1 };
    this.actors.push(a);
    if (fighter(clip)) h.play('guard', 0);
    return a;
  }

  /** Every C01 move side by side, 12 m ahead, facing the camera (two rows when 3 m spacing does not fit). */
  private lineup(): string {
    this.clear();
    const clips = C01_CLIPS;
    const n = clips.length;
    const cam = this.ctx.engine.camera;
    this.frame(12, this.center);
    this.hasCenter = true;
    const camPos = _v.clone();
    const vfov = (cam.fov * Math.PI) / 180;
    const halfW = 12 * Math.tan(Math.atan(Math.tan(vfov / 2) * cam.aspect));
    const usable = 2 * halfW * 0.86;
    let rows = 1;
    let spacing = Math.min(3, usable / Math.max(1, n - 1));
    if (spacing < 1.7) {
      rows = 2;
      spacing = Math.min(3, usable / Math.max(1, Math.ceil(n / 2) - 1));
    }
    const perRow = Math.ceil(n / rows);
    for (let i = 0; i < n; i++) {
      const r = Math.floor(i / perRow);
      const k = i - r * perRow;
      const inRow = Math.min(perRow, n - r * perRow);
      const off = (k - (inRow - 1) / 2) * spacing + (r === 1 ? spacing * 0.5 * (inRow < perRow ? 0 : 1) : 0);
      const x = this.center.x + _right.x * off - _fwd.x * r * 3.2;
      const z = this.center.z + _right.z * off - _fwd.z * r * 3.2;
      this.add(clips[i], x, z, camPos, 1000 + i * 17);
    }
    return `ok: lineup of ${n} moves (${rows} row${rows > 1 ? 's' : ''}, ${spacing.toFixed(1)} m apart) 12 m ahead: ${clips.join(' ')}`;
  }

  /** char spawn N [clip] [at X Z] — a loose group playing one clip, ahead of the camera or at ABSOLUTE X Z. */
  private spawn(args: string[]): string {
    let n = 10;
    let clip = 'idle';
    let at: { x: number; z: number } | null = null;
    for (let i = 0; i < args.length; i++) {
      const w = args[i];
      if (w === 'at' && i + 2 < args.length) {
        const ax = Number(args[i + 1]);
        const az = Number(args[i + 2]);
        if (Number.isFinite(ax) && Number.isFinite(az)) at = { x: ax, z: az };
        i += 2;
      } else if (/^x?\d+$/.test(w)) n = Number(w.replace('x', ''));
      else if (known(spelled(w))) clip = spelled(w);
      else return `error: unknown clip "${w}" (char clips lists them)`;
    }
    n = Math.max(1, Math.min(200, n));
    if (this.pool.count + n > 520) return `error: pool full (${this.pool.count} characters): char clear first`;
    const camPos = new THREE.Vector3();
    this.frame(0, camPos);
    camPos.copy(_v);
    const c = new THREE.Vector3();
    if (at) {
      const off = this.ctx.origin.offset;
      c.set(at.x - off.x, 0, at.z - off.z);
    } else this.frame(10 + Math.sqrt(n) * 0.6, c);
    if (!this.hasCenter) {
      this.center.copy(c);
      this.hasCenter = true;
    }
    const cols = Math.ceil(Math.sqrt(n * 1.6));
    const sp = AIRBORNE.has(clip) ? 2.2 : 1.35;
    for (let i = 0; i < n; i++) {
      const r = Math.floor(i / cols);
      const k = i - r * cols;
      const jx = (Math.random() - 0.5) * 0.5;
      const jz = (Math.random() - 0.5) * 0.5;
      const ox = (k - (Math.min(cols, n - r * cols) - 1) / 2) * sp + jx;
      const oz = r * sp + jz;
      const x = c.x + _right.x * ox + _fwd.x * oz;
      const z = c.z + _right.z * ox + _fwd.z * oz;
      this.add(clip, x, z, camPos, 5000 + this.pool.count * 31 + i);
    }
    const local = at ? ` at ${at.x} ${at.z}` : ' ahead';
    return `ok: ${n} × ${clip}${local} (${this.pool.count} pooled)`;
  }

  private playAll(clip: string): string {
    if (!known(clip)) return `error: unknown clip "${clip}" (char clips lists them)`;
    for (const a of this.actors) {
      a.clip = clip;
      a.react = 'none';
      a.h.play(fighter(clip) ? 'guard' : clip, 0.3);
    }
    return `ok: ${this.actors.length} characters → ${clip}`;
  }

  /** The nearest char character raises a fist and tracks the nearest sky plane (or a circling point) for s seconds. */
  private aim(seconds: number): string {
    if (!this.actors.length) {
      const camPos = _v.clone();
      const c = new THREE.Vector3();
      this.frame(6, c);
      this.add('idle', c.x, c.z, camPos.copy(_v), 4242);
    }
    let best: Actor | null = null;
    for (const a of this.actors) if (!best || a.h.distance < best.h.distance) best = a;
    this.aimActor = best;
    this.aimLeft = Math.max(0.5, Math.min(60, Number.isFinite(seconds) ? seconds : 6));
    this.aimT = 0;
    const sky = this.ctx.missiles?.sky ?? [];
    return `ok: aiming for ${this.aimLeft.toFixed(0)} s at ${sky.length ? 'the nearest sky plane' : 'a circling target (no sky traffic)'}`;
  }

  /** A small blast `dist` m from the people (to the camera's right, behind them): every head turns, then the boom. */
  private blast(dist: number, radius: number): string {
    const d = Math.max(5, Math.min(1500, Number.isFinite(dist) ? dist : 60));
    const r = Math.max(1, Math.min(60, Number.isFinite(radius) ? radius : 6));
    const c = new THREE.Vector3();
    if (this.hasCenter) c.copy(this.center);
    else this.frame(12, c);
    this.frame(0, _target); // refresh _fwd / _right
    const p = c.clone().addScaledVector(_right, d * 0.6).addScaledVector(_fwd, d * 0.8);
    p.y = this.ctx.world.groundHeightAt(p.x, p.z) + 1;
    // F01: one call = damage (D01) + the tiered look + the legacy event the people react to
    if (this.ctx.fx.blast) this.ctx.fx.blast({ position: p, radius: r, tier: r < 14 ? 'small' : 'medium', source: 'characters' });
    else this.ctx.events.emit('explosion', { position: p, radius: r, force: 1 });
    return `ok: blast r=${r} m, ${d} m from the people`;
  }

  /** Throw an actor (ballistic, flailing / tumbling, lands flat, gets up). delay = shock-front travel time. */
  private launch(a: Actor, vx: number, vy: number, vz: number, delay: number): void {
    a.react = 'air';
    a.reactAt = delay;
    a.reactT = 0;
    a.vx = vx;
    a.vy = vy;
    a.vz = vz;
    a.spin = (Math.random() - 0.5) * 6;
    a.turnTo = null;
    a.turnT = 0;
  }

  /**
   * One person for the Spawn menu (`spawn person.<move>`): at a LOCAL position, facing the camera, playing a clip.
   * sky = dropped from that height (falls flailing, slams, gets up).
   */
  spawnOne(clip: string, pos: THREE.Vector3, sky: boolean): CharacterHandle | null {
    if (this.pool.count >= 520) return null;
    const cam = this.ctx.engine.camera;
    cam.updateMatrixWorld();
    _v.setFromMatrixPosition(cam.matrixWorld);
    const a = this.add(clip, pos.x, pos.z, _v, 9000 + this.pool.count * 13);
    if (sky) {
      const g = this.ctx.world.groundHeightAt(pos.x, pos.z);
      a.y = Math.max(pos.y, g + 2);
      a.h.setPose(a.x, a.y, a.z, a.yaw);
      this.launch(a, (Math.random() - 0.5) * 2, 0, (Math.random() - 0.5) * 2, 0);
    }
    return a.h;
  }

  clear(): string {
    const n = this.actors.length;
    for (const a of this.actors) {
      if (a.ragId >= 0) this.ctx.ragdolls?.release(a.ragId);
      a.ragId = -1;
      a.h.dispose();
    }
    this.actors.length = 0;
    this.aimActor = null;
    this.aimLeft = 0;
    this.hasCenter = false;
    return `ok: cleared ${n} characters`;
  }

  /** Blast reactions (LOCAL position): turn toward it at the flash, flinch / cower / fall when the boom arrives. */
  onBlast(pos: THREE.Vector3, radius: number): void {
    const range = Math.min(1200, 25 * radius);
    let thrown = 0;
    for (const a of this.actors) {
      const d = len2(a.x - pos.x, a.z - pos.z);
      if (d > range) continue;
      const toward = Math.atan2(pos.x - a.x, pos.z - a.z);
      // body half-turns toward the flash (the head does the rest), unless flying / sitting
      if (!AIRBORNE.has(a.clip) && a.clip !== 'sitPilot') {
        const rel = wrap(toward - a.yaw0);
        a.turnTo = a.yaw0 + Math.max(-1.1, Math.min(1.1, rel * 0.6));
        a.turnT = 2.6;
      }
      if (a.react === 'air' || a.react === 'lie' || a.react === 'getup' || a.react === 'rag') continue; // already down / flying
      a.reactT = 0;
      if (d < radius) {
        // thrown by the shock front: away from the blast, up, spinning, flailing
        const f = 1 - d / radius;
        const ux = (a.x - pos.x) / (d || 1);
        const uz = (a.z - pos.z) / (d || 1);
        const sp = 5 + 11 * f;
        this.launch(a, ux * sp, 5 + 9 * f, uz * sp, d / 90);
        thrown++;
        continue;
      }
      a.reactAt = d / 343 + Math.random() * 0.1;
      a.react = d < radius * 2.2 ? 'cower' : 'flinch';
      if (AIRBORNE.has(a.clip)) a.react = 'none';
    }
    if (thrown > 0) this.ctx.events.emit('npcStartled', { position: pos, count: thrown, scream: true });
  }

  onOriginShift(dx: number, dz: number): void {
    for (const a of this.actors) {
      a.x -= dx;
      a.z -= dz;
    }
    this.center.x -= dx;
    this.center.z -= dz;
  }

  update(dt: number): void {
    for (let i = this.actors.length - 1; i >= 0; i--) {
      const a = this.actors[i];
      if (!a.h.alive) {
        this.actors.splice(i, 1);
        continue;
      }
      a.t += dt;
      const down = a.react === 'air' || a.react === 'lie' || a.react === 'getup' || a.react === 'rag';
      // body turn toward a blast and back (not while thrown / lying)
      if (!down) {
        if (a.turnT > 0) {
          a.turnT -= dt;
          const goal = a.turnT > 0 && a.turnTo !== null ? a.turnTo : a.yaw0;
          a.yaw += wrap(goal - a.yaw) * Math.min(1, dt * 6);
          if (a.turnT <= 0) a.turnTo = null;
        } else if (Math.abs(wrap(a.yaw0 - a.yaw)) > 0.002) a.yaw += wrap(a.yaw0 - a.yaw) * Math.min(1, dt * 3);
      }
      if (a.react !== 'none') {
        this.react(a, dt);
        a.h.setPose(a.x, a.y, a.z, a.yaw);
        continue;
      }
      a.h.setPose(a.x, a.y, a.z, a.yaw);
      // keep strikes going: fighting stance, strike, back to the stance
      if (fighter(a.clip)) {
        const isFight = a.clip === 'fight';
        if (a.h.clip === 'guard' && a.t > (isFight ? 0.55 + (a.h.id % 5) * 0.12 : 1.1)) {
          a.t = 0;
          a.h.play(isFight ? FIGHT[(Math.random() * FIGHT.length) | 0] : a.clip, 0.06, 1, true);
        } else if (a.h.clip !== 'guard' && a.h.clipDone) a.h.play('guard', 0.12);
      } else if (!clipLoops(clipId(a.clip)) && a.h.clipDone && a.t > 1.5) {
        a.t = 0;
        a.h.play(a.clip, 0.2, 1, true);
      }
    }
    this.updateAim(dt);
  }

  private react(a: Actor, dt: number): void {
    a.reactAt -= dt;
    if (a.reactAt > 0) return;
    a.reactT += dt;
    const h = a.h;
    switch (a.react) {
      case 'flinch':
        if (a.reactT <= dt) h.play('flinch', 0.06, 1, true);
        else if (h.clipDone) this.back(a);
        break;
      case 'cower':
        if (a.reactT <= dt) h.play('cower', 0.15, 1, true);
        else if (a.reactT > 2.4) this.back(a);
        break;
      case 'rag':
        // C03: the ragdoll draws this person; follow its pelvis (blasts / distance)
        if (this.ctx.ragdolls?.pelvisOf(a.ragId, _v)) {
          a.x = _v.x;
          a.z = _v.z;
        }
        break;
      case 'air': {
        if (a.reactT <= dt && this.toRagdoll(a)) break;
        if (a.reactT <= dt) h.play(a.vy > 2 ? 'tumble' : 'flail', 0.12, 1, true);
        a.vy -= GRAVITY * dt;
        a.x += a.vx * dt;
        a.y += a.vy * dt;
        a.z += a.vz * dt;
        a.yaw += a.spin * dt;
        const g = this.ctx.world.groundHeightAt(a.x, a.z);
        if (a.y <= g && a.vy < 0) {
          // slam: a thud, then lie there a moment
          const speed = len3(a.vx, a.vy, a.vz);
          a.y = g;
          a.vx = a.vy = a.vz = 0;
          a.react = 'lie';
          a.reactT = 0;
          a.front = Math.random() < 0.45;
          h.play(a.front ? 'lieFront' : 'lieBack', 0.1, 1, true);
          _v.set(a.x, g + 0.3, a.z);
          this.ctx.events.emit('npcHit', { position: _v, speed });
        }
        break;
      }
      case 'lie':
        if (a.reactT > 1.4 + (a.h.id % 7) * 0.12) {
          a.react = 'getup';
          a.reactT = 0;
          h.play(a.front ? 'getUpFront' : 'getUpBack', 0.2, 1, true);
        }
        break;
      case 'getup':
        if (h.clipDone) {
          // the get-up clips end standing a little away from the origin: move the origin there (no pop)
          const dz = (a.front ? -0.3 : 0.42) * a.h.appearance.scale;
          a.x += Math.sin(a.yaw) * dz;
          a.z += Math.cos(a.yaw) * dz;
          a.yaw0 = a.yaw;
          if (AIRBORNE.has(a.clip)) a.y = this.ctx.world.groundHeightAt(a.x, a.z) + 0.7;
          this.back(a);
        }
        break;
    }
  }

  /** C03: hand a thrown actor to the ragdoll system (hidden here until it gets back up). False = ballistic fallback. */
  private toRagdoll(a: Actor): boolean {
    const rd = this.ctx.ragdolls;
    if (!rd) return false;
    const h = a.h;
    const ref = { id: -1 };
    const id = rd.launch({
      look: h.appearance,
      scale: h.appearance.scale,
      from: { matrix: h.matrix, clip: h.clip === 'guard' ? 'guard' : h.clip, t: 0 },
      velocity: { x: a.vx, y: a.vy, z: a.vz },
      spin: { x: (Math.random() - 0.5) * 8, y: a.spin, z: (Math.random() - 0.5) * 8 },
      source: 'blast',
      soot: h.soot,
      owner: {
        kind: 'char',
        id: h.id,
        onReturn: (r) => {
          if (a.ragId !== ref.id || !h.alive) return;
          a.ragId = -1;
          h.visible = true;
          a.x = r.x;
          a.y = r.y;
          a.z = r.z;
          a.yaw = r.yaw;
          a.front = r.front;
          h.setSoot(Math.max(h.soot, r.soot));
          h.setPose(a.x, a.y, a.z, a.yaw);
          if (r.standing) {
            a.yaw0 = a.yaw;
            this.back(a);
            return;
          }
          a.react = 'getup';
          a.reactAt = 0;
          a.reactT = 0;
          h.play(a.front ? 'getUpFront' : 'getUpBack', 0, 1, true);
        },
        onLost: () => {
          if (a.ragId !== ref.id || !h.alive) return;
          a.ragId = -1;
          h.visible = true;
          this.back(a);
        },
      },
    });
    if (id < 0) return false;
    ref.id = id;
    a.ragId = id;
    a.react = 'rag';
    h.visible = false;
    return true;
  }

  private back(a: Actor): void {
    a.react = 'none';
    a.t = 0;
    a.h.play(fighter(a.clip) ? 'guard' : a.clip, 0.3, 1, true);
  }

  private updateAim(dt: number): void {
    const a = this.aimActor;
    if (!a || this.aimLeft <= 0) return;
    this.aimLeft -= dt;
    this.aimT += dt;
    if (!a.h.alive) {
      this.aimActor = null;
      return;
    }
    const an = a.h.live();
    if (!an) return;
    if (this.aimLeft <= 0) {
      an.aimArm('R', null).headLook(0, 0);
      return;
    }
    // nearest sky plane (LOCAL), else a point circling 220 m out, 90 m up
    const sky = this.ctx.missiles?.sky ?? [];
    const off = this.ctx.origin.offset;
    let best = Infinity;
    for (const p of sky) {
      const x = p.ax - off.x;
      const z = p.az - off.z;
      const d = (x - a.x) ** 2 + (z - a.z) ** 2;
      if (d < best) {
        best = d;
        _target.set(x, p.alt, z);
      }
    }
    if (best === Infinity) {
      const ang = this.aimT * 0.35;
      _target.set(a.x + Math.sin(ang) * 220, a.y + 90, a.z + Math.cos(ang) * 220);
    }
    an.aimArmAt('R', _target);
    // head follows the fist: yaw / pitch toward the target in the body frame
    const rel = wrap(Math.atan2(_target.x - a.x, _target.z - a.z) - a.yaw);
    const pitch = Math.atan2(_target.y - (a.y + 1.6), len2(_target.x - a.x, _target.z - a.z));
    an.headLook((Math.max(-1.4, Math.min(1.4, rel)) * 180) / Math.PI, (-Math.max(-1, Math.min(1, pitch)) * 180) / Math.PI);
    // turn the body toward the plane when it passes behind the shoulder
    if (Math.abs(rel) > 1.2) a.yaw0 = a.yaw + rel * 0.5;
  }
}

