import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import { Rng } from '../../core/rng';
import type { GameContext } from '../../game/contracts';
import { randomAppearance, type Appearance } from '../../npc/appearance';
import { PART, STYLE } from '../../npc/model';
import type { CharacterHandle } from '../characters/types';
import { ARENAS } from './config';
import { STADIUM } from './gen';

/**
 * S06 · The match in progress: 22 pooled C01 players (4-4-2 each side, team kits) + one ball. Tiny AI: every player
 * holds a formation spot that slides with the ball; the nearest player of each team chases it; a player at the ball
 * passes forward, dribbles or shoots (a kick every 1–3 s); goals → the crowd cheers, scorers celebrate, kickoff.
 * Ball: CPU ballistics, or a real Rapier sphere while you are within `ballBodyRadius` (not on low quality) so your car
 * can punt it. Danger (a blast, a jet coming in low, a car on the pitch) → players scatter; a hit → C03 ragdoll.
 * Arena-local coordinates (x along the pitch, home attacks +x); `host` maps them to the scene.
 */

export interface MatchHost {
  readonly ctx: GameContext;
  /** Arena-local → LOCAL scene point. */
  toLocal(x: number, y: number, z: number, out: THREE.Vector3): THREE.Vector3;
  /** LOCAL scene point → arena-local. */
  toArena(x: number, y: number, z: number, out: THREE.Vector3): THREE.Vector3;
  /** Arena yaw (rad): LOCAL yaw = arena yaw + this. */
  readonly yaw: number;
  /** A goal: the crowd roars. */
  onGoal(team: 0 | 1): void;
  /** Kick (whistle on kickoff). */
  onWhistle(kind: 'kickoff' | 'goal' | 'fulltime'): void;
  /** Ragdoll budget: may launch one more? (and count it). */
  takeRagdoll(): boolean;
  noteRagdoll(id: number): void;
}

type Role = 'gk' | 'def' | 'mid' | 'fwd';
type PState = 'play' | 'flee' | 'down' | 'cheer' | 'gone';

interface Player {
  h: CharacterHandle | null;
  team: 0 | 1;
  role: Role;
  /** Formation spot (home side, attacking +x for team 0). */
  fx: number;
  fz: number;
  x: number;
  z: number;
  vx: number;
  vz: number;
  yaw: number;
  pace: number;
  state: PState;
  t: number;
  kickCd: number;
  kickT: number;
  fleeX: number;
  fleeZ: number;
  rag: number;
  clip: string;
}

const FORMATION: [Role, number, number][] = [
  ['gk', -49, 0],
  ['def', -34, -24], ['def', -36, -8], ['def', -36, 8], ['def', -34, 24],
  ['mid', -14, -22], ['mid', -16, -7], ['mid', -16, 7], ['mid', -14, 22],
  ['fwd', -3, -7], ['fwd', -3, 7],
];

const KITS: [number, number, number][] = [
  // shirt, shorts, keeper
  [0xff7a6b, 0xf4f2ee, 0xffe39a],
  [0x5cc8d6, 0x2b3550, 0xb8a6e8],
  [0xffe39a, 0x2f3e66, 0x9ee0c8],
  [0xb8a6e8, 0xf4f2ee, 0xff7a6b],
  [0x2a9d8f, 0xf4f2ee, 0xffb38a],
  [0xd9534f, 0x2a2a2e, 0x9ee0c8],
  [0xf4f2ee, 0x2f3e66, 0xff7a6b],
  [0x2f3e66, 0xf4f2ee, 0xffe39a],
];

const bit = (b: number) => 2 ** b;
const STRIP = bit(PART.cap) | bit(PART.sunHat) | bit(PART.bag) | bit(PART.backpack) | bit(PART.phone) | bit(PART.glasses) | bit(PART.jacket) | bit(PART.skirt) | bit(PART.longSkirt);

function kitLook(rng: Rng, shirt: number, shorts: number): Appearance {
  const a = randomAppearance(rng);
  a.flags &= ~(STRIP | bit(STYLE.longSleeves) | bit(STYLE.trousers) | bit(STYLE.skirtLegs) | bit(STYLE.dress));
  a.flags |= bit(STYLE.sleeves);
  a.top = shirt;
  a.inner = shirt;
  a.bottom = shorts;
  a.shoes = rng.pick([0x2a2a2e, 0xf2f0ea, 0xc94a3a]);
  a.scale = rng.range(0.98, 1.08);
  a.pace = rng.range(0.92, 1.1);
  return a;
}

const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _rv = { x: 0, y: 0, z: 0 };

export class Match {
  readonly players: Player[] = [];
  readonly ball = { x: 0, y: 0.11, z: 0, vx: 0, vy: 0, vz: 0 };
  readonly score: [number, number] = [0, 0];
  /** Match clock (s of play); minute = clock / minuteS. */
  clock = 0;
  phase: 'kickoff' | 'play' | 'goal' | 'restart' | 'fulltime' = 'kickoff';
  private phaseT = 2;
  private lastTouch: 0 | 1 = 0;
  private kicker = -1;
  private rng: Rng;
  readonly kit: [number, number];
  private body: RAPIER_T.RigidBody | null = null;
  /** Changes whenever the score / minute / phase changes (the scoreboard redraws). */
  version = 0;
  private lastMinute = -1;
  private decideT = 0;
  goals = 0;

  constructor(private host: MatchHost, seed: number) {
    this.rng = new Rng(seed ^ 0x51f0);
    const k0 = Math.floor(this.rng.range(0, KITS.length)) % KITS.length;
    let k1 = Math.floor(this.rng.range(0, KITS.length)) % KITS.length;
    if (k1 === k0) k1 = (k0 + 3) % KITS.length;
    this.kit = [k0, k1];
    const C = host.ctx.characters;
    for (const team of [0, 1] as const) {
      const kit = KITS[this.kit[team]];
      for (const [role, fx, fz] of FORMATION) {
        const look = kitLook(this.rng, role === 'gk' ? kit[2] : kit[0], role === 'gk' ? 0x2a2a2e : kit[1]);
        let h: CharacterHandle | null = null;
        try {
          h = C ? C.create({ look, seed: this.rng.int(1, 1e9), shadow: true, rubberneck: false, clip: 'idle' }) : null;
        } catch {
          h = null;
        }
        const sx = team === 0 ? 1 : -1;
        this.players.push({
          h, team, role, fx: fx * sx, fz: fz * sx, x: fx * sx, z: fz * sx, vx: 0, vz: 0, yaw: team === 0 ? Math.PI / 2 : -Math.PI / 2,
          pace: look.pace, state: 'play', t: 0, kickCd: 0, kickT: 0, fleeX: 0, fleeZ: 0, rag: -1, clip: 'idle',
        });
      }
    }
    this.kickoff(0);
  }

  get minute(): number {
    return Math.min(90, Math.floor(this.clock / Math.max(0.5, ARENAS.minuteS)));
  }

  private kickoff(team: 0 | 1): void {
    this.phase = 'kickoff';
    this.phaseT = 3;
    this.setBall(0, 0.11, 0, 0, 0, 0);
    this.lastTouch = team;
    this.kicker = -1;
    for (const p of this.players) {
      if (p.state === 'cheer') p.state = 'play';
    }
    this.version++;
  }

  private setBall(x: number, y: number, z: number, vx: number, vy: number, vz: number): void {
    const b = this.ball;
    b.x = x;
    b.y = y;
    b.z = z;
    b.vx = vx;
    b.vy = vy;
    b.vz = vz;
    const body = this.body;
    if (body) {
      this.host.toLocal(x, y, z, _v);
      body.setTranslation(_v, true);
      const c = Math.cos(this.host.yaw), s = Math.sin(this.host.yaw);
      body.setLinvel({ x: vx * c + vz * s, y: vy, z: -vx * s + vz * c }, true);
      body.setAngvel({ x: 0, y: 0, z: 0 }, true);
    }
  }

  /** Ball physics on/off (near / far, quality). */
  setBallBody(on: boolean): void {
    const ph = this.host.ctx.physics;
    if (on && !this.body && ph?.world) {
      const b = this.ball;
      this.host.toLocal(b.x, b.y, b.z, _v);
      const body = ph.world.createRigidBody(RAPIER.RigidBodyDesc.dynamic().setTranslation(_v.x, _v.y, _v.z).setLinearDamping(0.25).setAngularDamping(0.8).setCcdEnabled(true));
      const col = ph.world.createCollider(RAPIER.ColliderDesc.ball(0.26).setDensity(48).setRestitution(0.62).setFriction(0.6).setCollisionGroups(groups(G.PROP, G.ALL)), body);
      ph.tag(col, { kind: 'prop', material: 'plastic' });
      this.body = body;
      const c = Math.cos(this.host.yaw), s = Math.sin(this.host.yaw);
      body.setLinvel({ x: b.vx * c + b.vz * s, y: b.vy, z: -b.vx * s + b.vz * c }, true);
    } else if (!on && this.body) {
      this.readBody();
      try {
        ph.removeBody(this.body);
      } catch {
        /* world gone */
      }
      this.body = null;
    }
  }

  get ballBody(): boolean {
    return !!this.body;
  }

  /** Body → arena-local ball state. */
  private readBody(): void {
    const body = this.body;
    if (!body) return;
    const t = body.translation();
    this.host.toArena(t.x, t.y, t.z, _w);
    const lv = body.linvel(_rv);
    const c = Math.cos(this.host.yaw), s = Math.sin(this.host.yaw);
    const b = this.ball;
    b.x = _w.x;
    b.y = _w.y;
    b.z = _w.z;
    b.vx = lv.x * c - lv.z * s;
    b.vz = lv.x * s + lv.z * c;
    b.vy = lv.y;
  }

  /** Kick the ball (arena-local velocity). */
  private kick(vx: number, vy: number, vz: number, team: 0 | 1): void {
    const b = this.ball;
    this.lastTouch = team;
    if (this.body) {
      this.readBody();
      this.setBall(b.x, Math.max(b.y, 0.26), b.z, vx, vy, vz);
    } else {
      b.vx = vx;
      b.vy = vy;
      b.vz = vz;
    }
  }

  /** Something dangerous at (x, z) arena-local: everyone within r runs away for a few seconds. */
  threat(x: number, z: number, r: number): void {
    for (const p of this.players) {
      if (p.state === 'down' || p.state === 'gone') continue;
      const dx = p.x - x, dz = p.z - z;
      if (dx * dx + dz * dz > r * r) continue;
      p.state = 'flee';
      p.t = 4 + this.rng.range(0, 3);
      const L = Math.sqrt(dx * dx + dz * dz) || 1;
      p.fleeX = dx / L;
      p.fleeZ = dz / L;
    }
  }

  /** A blast / crash at an arena-local point: players within r fly as ragdolls (LOCAL velocity), farther ones flee. */
  blast(x: number, y: number, z: number, r: number, speed: number): void {
    for (let i = 0; i < this.players.length; i++) {
      const p = this.players[i];
      if (p.state === 'down' || p.state === 'gone') continue;
      const dx = p.x - x, dz = p.z - z, dy = 1 - y;
      const d = Math.sqrt(dx * dx + dz * dz + dy * dy);
      if (d > r) continue;
      const k = Math.max(0.15, 1 - d / r) * speed;
      const L = Math.sqrt(dx * dx + dz * dz) || 1;
      this.launch(i, (dx / L) * k, 3 + k * 0.45, (dz / L) * k);
    }
    this.threat(x, z, r * 3 + 30);
  }

  /** Throw player i as a C03 ragdoll (arena-local velocity). */
  private launch(i: number, vx: number, vy: number, vz: number): void {
    const p = this.players[i];
    const R = this.host.ctx.ragdolls;
    if (!p.h || !R || !this.host.takeRagdoll()) {
      p.state = 'flee';
      p.t = 4;
      return;
    }
    this.host.toLocal(p.x, 0, p.z, _v);
    const c = Math.cos(this.host.yaw), s = Math.sin(this.host.yaw);
    let id = -1;
    try {
      id = R.launch({
        look: p.h.appearance,
        from: { x: _v.x, y: _v.y, z: _v.z, yaw: p.yaw + this.host.yaw, clip: p.clip === 'idle' ? 'idle' : 'run', t: 0.2 },
        velocity: { x: vx * c + vz * s, y: vy, z: -vx * s + vz * c },
        spin: { x: (this.rng.range(-1, 1)) * 4, y: this.rng.range(-1, 1) * 2, z: this.rng.range(-1, 1) * 4 },
        source: 'blast',
        owner: {
          kind: 'char',
          lieTime: 6 + this.rng.range(0, 6),
          onReturn: (r) => {
            if (p.state !== 'down') return;
            this.host.toArena(r.x, r.y, r.z, _w);
            p.x = _w.x;
            p.z = _w.z;
            p.state = 'play';
            p.rag = -1;
            if (p.h) {
              p.h.visible = true;
              p.h.play(r.front ? 'getUpFront' : 'getUpBack', 0.05, 1, true);
              p.clip = r.front ? 'getUpFront' : 'getUpBack';
              p.kickT = 1.6; // the get-up plays out before the run cycle takes over
            }
          },
          onLost: () => {
            if (p.state !== 'down') return;
            p.state = 'gone';
            p.t = 12;
            p.rag = -1;
          },
        },
      });
    } catch {
      id = -1;
    }
    if (id < 0) {
      p.state = 'flee';
      p.t = 4;
      return;
    }
    this.host.noteRagdoll(id);
    p.state = 'down';
    p.rag = id;
    p.h.visible = false;
  }

  /**
   * Per frame. `thX/thZ/thVX/thVZ`: the player's controllable (arena-local position + velocity, m/s) or NaN; a fast one
   * on the pitch bowls players over.
   */
  update(dt: number, near: boolean, thX: number, thZ: number, thY: number, thVX: number, thVZ: number): void {
    if (dt <= 0) return;
    dt = Math.min(dt, 0.1);
    const b = this.ball;
    // ── phases ──
    this.phaseT -= dt;
    if (this.phase === 'play') {
      this.clock += dt;
      if (this.minute >= 90) {
        this.phase = 'fulltime';
        this.phaseT = 12;
        this.host.onWhistle('fulltime');
        for (const p of this.players) if (p.state === 'play') p.state = 'cheer';
      }
    } else if (this.phaseT <= 0) {
      if (this.phase === 'kickoff') {
        this.phase = 'play';
        this.host.onWhistle('kickoff');
        const k = this.nearestOf(this.lastTouch, b.x, b.z);
        if (k >= 0) this.players[k].kickCd = 0;
      } else if (this.phase === 'goal') this.kickoff(this.lastTouch === 0 ? 1 : 0);
      else if (this.phase === 'restart') this.phase = 'play';
      else if (this.phase === 'fulltime') {
        this.score[0] = this.score[1] = 0;
        this.clock = 0;
        this.kickoff(0);
      }
    }
    const minute = this.minute;
    if (minute !== this.lastMinute) {
      this.lastMinute = minute;
      this.version++;
    }
    // ── ball ──
    if (this.body) this.readBody();
    else {
      b.vy -= 9.81 * dt;
      b.x += b.vx * dt;
      b.y += b.vy * dt;
      b.z += b.vz * dt;
      if (b.y < 0.11) {
        b.y = 0.11;
        b.vy = b.vy < -1.2 ? -b.vy * 0.55 : 0;
        const f = Math.exp(-0.9 * dt);
        b.vx *= f;
        b.vz *= f;
      } else {
        const f = Math.exp(-0.05 * dt);
        b.vx *= f;
        b.vz *= f;
      }
    }
    if (this.phase === 'play') this.rules();
    // ── players ──
    this.decideT -= dt;
    const decide = this.decideT <= 0;
    if (decide) this.decideT = 0.1;
    let chase0 = -1, chase1 = -1;
    if (this.phase === 'play' || this.phase === 'restart') {
      chase0 = this.nearestOf(0, b.x, b.z);
      chase1 = this.nearestOf(1, b.x, b.z);
    }
    const fast = thVX * thVX + thVZ * thVZ;
    for (let i = 0; i < this.players.length; i++) {
      const p = this.players[i];
      if (p.state === 'down') continue;
      if (p.state === 'gone') {
        p.t -= dt;
        if (p.t <= 0) this.respawn(p);
        continue;
      }
      let tx = p.x, tz = p.z, sp = 0;
      if (p.state === 'flee') {
        p.t -= dt;
        tx = p.x + p.fleeX * 10;
        tz = p.z + p.fleeZ * 10;
        sp = 7.6 * p.pace;
        if (p.t <= 0) p.state = 'play';
      } else if (p.state === 'cheer') {
        sp = 0;
      } else if (this.phase === 'goal') {
        // everyone jogs back toward the formation (scorers celebrate in place)
        tx = p.fx * 0.8;
        tz = p.fz;
        sp = 2.2;
      } else if (this.phase === 'kickoff') {
        tx = p.fx * (p.role === 'fwd' ? 0.4 : 0.92);
        tz = p.fz;
        sp = 3.2;
      } else {
        const chaser = i === chase0 || i === chase1;
        if (chaser && p.kickCd <= 0.4) {
          tx = b.x;
          tz = b.z;
          sp = 7.4 * p.pace;
        } else {
          const att = p.team === 0 ? 1 : -1;
          const push = p.role === 'gk' ? 0.12 : p.role === 'def' ? 0.45 : p.role === 'mid' ? 0.6 : 0.7;
          tx = p.fx + b.x * push + att * (p.role === 'fwd' ? 6 : 0);
          tz = p.fz * 0.85 + b.z * (p.role === 'gk' ? 0.1 : 0.32);
          if (p.role === 'gk') {
            // the keeper steps off the line as the ball comes, tracking it across the goal mouth
            const near = THREE.MathUtils.clamp(1 - Math.abs(b.x + att * STADIUM.pitchHX) / 60, 0, 1);
            tx = -att * (STADIUM.pitchHX - 1.5 - 5 * near);
            tz = THREE.MathUtils.clamp(b.z * 0.3, -3.2, 3.2);
          }
          tx = THREE.MathUtils.clamp(tx, -STADIUM.pitchHX + 1, STADIUM.pitchHX - 1);
          tz = THREE.MathUtils.clamp(tz, -STADIUM.pitchHZ + 1, STADIUM.pitchHZ - 1);
          const dd = (tx - p.x) * (tx - p.x) + (tz - p.z) * (tz - p.z);
          sp = dd > 64 ? 4.6 * p.pace : dd > 4 ? 2.4 : 0;
        }
        // at the ball: kick
        p.kickCd -= dt;
        if (chaser && p.kickCd <= 0 && b.y < 0.7) {
          const dx = b.x - p.x, dz = b.z - p.z;
          if (dx * dx + dz * dz < 1.3) this.doKick(i);
        }
      }
      // move
      const dx = tx - p.x, dz = tz - p.z;
      const L = Math.sqrt(dx * dx + dz * dz);
      let wx = 0, wz = 0;
      if (L > 0.25 && sp > 0) {
        const s = Math.min(sp, L * 2.2);
        wx = (dx / L) * s;
        wz = (dz / L) * s;
      }
      const k = Math.min(1, dt * 4.5);
      p.vx += (wx - p.vx) * k;
      p.vz += (wz - p.vz) * k;
      p.x += p.vx * dt;
      p.z += p.vz * dt;
      const v2 = p.vx * p.vx + p.vz * p.vz;
      if (v2 > 0.04) {
        const want = Math.atan2(p.vx, p.vz);
        let d = want - p.yaw;
        d = Math.atan2(Math.sin(d), Math.cos(d));
        p.yaw += d * Math.min(1, dt * 8);
      } else if (this.phase === 'play' || this.phase === 'kickoff') {
        // standing: face the ball
        const want = Math.atan2(b.x - p.x, b.z - p.z);
        let d = want - p.yaw;
        d = Math.atan2(Math.sin(d), Math.cos(d));
        p.yaw += d * Math.min(1, dt * 3);
      }
      // the player's car / anything fast through the players: bowled over
      if (fast > 25 && thY < 4) {
        const ex = p.x - thX, ez = p.z - thZ;
        const e2 = ex * ex + ez * ez;
        if (e2 < 3.2 * 3.2) {
          this.launch(i, thVX * 0.85 + ex * 2, 3 + Math.sqrt(fast) * 0.18, thVZ * 0.85 + ez * 2);
          continue;
        }
        if (decide && e2 < 18 * 18 && (ex * thVX + ez * thVZ) < 0) {
          p.state = 'flee';
          p.t = 2.5;
          const el = Math.sqrt(e2) || 1;
          // sideways out of the path
          const side = ex * thVZ - ez * thVX > 0 ? 1 : -1;
          const fl = Math.sqrt(fast);
          p.fleeX = (side * thVZ) / fl + (ex / el) * 0.3;
          p.fleeZ = (-side * thVX) / fl + (ez / el) * 0.3;
        }
      }
      this.animate(p, dt, near);
    }
    if (decide) this.separate();
  }

  private animate(p: Player, dt: number, near: boolean): void {
    const h = p.h;
    if (!h) return;
    if (p.kickT > 0) {
      p.kickT -= dt;
    } else {
      const v = Math.sqrt(p.vx * p.vx + p.vz * p.vz);
      let clip = 'idle', rate = 1;
      if (p.state === 'cheer') {
        clip = 'cheer';
      } else if (p.state === 'flee') {
        clip = v > 1 ? 'flee' : 'idle';
        rate = Math.max(0.7, v / 6);
      } else if (v > 2.8) {
        clip = 'run';
        rate = Math.max(0.6, v / 5.6);
      } else if (v > 0.35) {
        clip = 'walk';
        rate = Math.max(0.5, v / 1.45);
      }
      if (clip !== p.clip) {
        h.play(clip, 0.2, rate);
        p.clip = clip;
      } else if (near && clip !== 'idle' && clip !== 'cheer') h.play(clip, 0.2, rate);
    }
    this.host.toLocal(p.x, 0, p.z, _v);
    h.setPose(_v.x, _v.y, _v.z, p.yaw + this.host.yaw);
  }

  private doKick(i: number): void {
    const p = this.players[i];
    const b = this.ball;
    const r = this.rng;
    const att = p.team === 0 ? 1 : -1;
    const goalX = STADIUM.pitchHX * att;
    const dg = Math.abs(goalX - b.x);
    let vx: number, vy: number, vz: number;
    if (p.role !== 'gk' && dg < 27 && r.chance(0.8)) {
      // shot: at the goal mouth ± spread
      const tz = r.range(-4.2, 4.2);
      const dx = goalX - b.x, dz = tz - b.z;
      const L = Math.sqrt(dx * dx + dz * dz) || 1;
      const s = r.range(22, 31);
      vx = (dx / L) * s;
      vz = (dz / L) * s;
      vy = r.range(0.5, 5);
    } else {
      // pass to the most forward teammate in range, or dribble ahead
      let best = -1, bestX = -Infinity;
      for (let k = 0; k < this.players.length; k++) {
        const q = this.players[k];
        if (k === i || q.team !== p.team || q.state !== 'play') continue;
        const dx = q.x - b.x, dz = q.z - b.z;
        const d2 = dx * dx + dz * dz;
        if (d2 < 36 || d2 > 38 * 38) continue;
        const fwd = q.x * att + r.range(0, 9);
        if (fwd > bestX) {
          bestX = fwd;
          best = k;
        }
      }
      if (best >= 0 && r.chance(p.role === 'gk' ? 1 : 0.72)) {
        const q = this.players[best];
        const lead = r.range(0.4, 1);
        const dx = q.x + q.vx * lead - b.x + r.range(-2.5, 2.5), dz = q.z + q.vz * lead - b.z + r.range(-2.5, 2.5);
        const L = Math.sqrt(dx * dx + dz * dz) || 1;
        const s = Math.min(26, 7 + L * 0.55);
        vx = (dx / L) * s;
        vz = (dz / L) * s;
        vy = L > 25 ? r.range(2, 6) : r.range(0, 1.2);
      } else {
        const a = r.range(-0.6, 0.6);
        const s = r.range(6, 9.5);
        vx = Math.cos(a) * s * att;
        vz = Math.sin(a) * s;
        vy = 0;
      }
    }
    this.kick(vx, vy, vz, p.team);
    p.kickCd = r.range(ARENAS.kickEvery[0], ARENAS.kickEvery[1]);
    p.kickT = 0.45;
    p.clip = 'kick';
    p.h?.play('kick', 0.06, 1.4, true);
    this.kicker = i;
  }

  /** Goals and the touchlines. */
  private rules(): void {
    const b = this.ball;
    const HX = STADIUM.pitchHX, HZ = STADIUM.pitchHZ;
    if (Math.abs(b.x) > HX) {
      if (Math.abs(b.z) < 3.66 && b.y < 2.44) {
        const team: 0 | 1 = b.x > 0 ? 0 : 1;
        this.score[team]++;
        this.goals++;
        this.lastTouch = team;
        this.phase = 'goal';
        this.phaseT = 6;
        this.version++;
        // the scorer's team celebrates; the net catches the ball
        for (const p of this.players) if (p.team === team && p.state === 'play' && p.role !== 'gk') p.state = 'cheer';
        b.vx *= 0.1;
        b.vz *= 0.1;
        if (this.body) this.setBall(Math.sign(b.x) * (HX + 1.2), 0.3, b.z, 0, 0, 0);
        else b.x = Math.sign(b.x) * (HX + 1.2);
        this.host.onGoal(team);
        this.host.onWhistle('goal');
        return;
      }
      // goal kick / corner: the defending keeper's area
      const sx = Math.sign(b.x);
      this.setBall(sx * (HX - 6), 0.11, this.rng.range(-8, 8), 0, 0, 0);
      this.restart();
    } else if (Math.abs(b.z) > HZ + 0.5) {
      this.setBall(b.x, 0.11, Math.sign(b.z) * (HZ - 0.4), 0, 0, 0);
      this.restart();
    }
    // a runaway ball on the far side of the boards (a car punted it): bring it back
    if (Math.abs(b.x) > HX + 12 || Math.abs(b.z) > HZ + 12 || b.y < -5) {
      this.setBall(0, 0.11, 0, 0, 0, 0);
      this.restart();
    }
  }

  private restart(): void {
    this.phase = 'restart';
    this.phaseT = 1.2;
    const k = this.nearestOf(this.lastTouch === 0 ? 1 : 0, this.ball.x, this.ball.z);
    if (k >= 0) this.players[k].kickCd = 0;
  }

  private nearestOf(team: 0 | 1, x: number, z: number): number {
    let best = -1, bd = Infinity;
    const keeperBox = Math.abs(x - STADIUM.pitchHX * (team === 0 ? -1 : 1)) < 16;
    for (let i = 0; i < this.players.length; i++) {
      const p = this.players[i];
      if (p.team !== team || p.state !== 'play') continue;
      if (p.role === 'gk' && !keeperBox) continue;
      const d = (p.x - x) * (p.x - x) + (p.z - z) * (p.z - z);
      if (d < bd) {
        bd = d;
        best = i;
      }
    }
    return best;
  }

  /** Keep players from standing inside each other (10 Hz). */
  private separate(): void {
    const P = this.players;
    for (let i = 0; i < P.length; i++) {
      const a = P[i];
      if (a.state === 'down' || a.state === 'gone') continue;
      for (let j = i + 1; j < P.length; j++) {
        const c = P[j];
        if (c.state === 'down' || c.state === 'gone') continue;
        const dx = c.x - a.x, dz = c.z - a.z;
        const d2 = dx * dx + dz * dz;
        if (d2 > 1.1 * 1.1 || d2 < 1e-6) continue;
        const d = Math.sqrt(d2);
        const push = (1.1 - d) * 0.5;
        a.x -= (dx / d) * push;
        a.z -= (dz / d) * push;
        c.x += (dx / d) * push;
        c.z += (dz / d) * push;
      }
    }
  }

  /** A lost player walks back on from the tunnel. */
  private respawn(p: Player): void {
    p.state = 'play';
    p.x = (this.rng.range(-1, 1)) * 4;
    p.z = -STADIUM.frontZ + 2;
    p.vx = p.vz = 0;
    if (p.h) p.h.visible = true;
  }

  /** Everyone back on their feet, back to the formation (restore / reset). */
  reset(): void {
    const R = this.host.ctx.ragdolls;
    for (const p of this.players) {
      if (p.rag >= 0) {
        try {
          R?.release(p.rag);
        } catch {
          /* gone */
        }
        p.rag = -1;
      }
      p.state = 'play';
      p.x = p.fx;
      p.z = p.fz;
      p.vx = p.vz = 0;
      if (p.h) p.h.visible = true;
    }
    this.kickoff(0);
  }

  setVisible(on: boolean): void {
    for (const p of this.players) if (p.h && p.state !== 'down' && p.state !== 'gone') p.h.visible = on;
  }

  dispose(): void {
    this.setBallBody(false);
    const R = this.host.ctx.ragdolls;
    for (const p of this.players) {
      if (p.rag >= 0) {
        try {
          R?.disown(p.rag);
        } catch {
          /* gone */
        }
      }
      try {
        p.h?.dispose();
      } catch {
        /* pool gone */
      }
      p.h = null;
    }
  }
}
