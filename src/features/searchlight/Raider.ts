import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { planePlayable } from '../../game/control/planePlayable';
import type { Handoff, Playable } from '../../game/registry';
import { SCFG } from './config';
import type { Raid } from './Raid';

/**
 * T7-N09 · RAIDER MODE ("Lead the raid"): you fly the lead Stormcrow (P06's bomber, its bomb bay = X01 `bombBay`:
 * ALT opens the doors, FIRE walks the stick) 7 km out at stream height, heading for the raid centre, with a box of
 * eleven AI bombers holding their slots behind you. When you open fire with the bay, the whole box drops its sticks.
 * Every light and gun of the city is aimed at your box (you are a target like any other). Ends when you leave the
 * bomber (the box flies on straight).
 */
export class Raider {
  active = false;
  private leader = { pos: new THREE.Vector3(), yaw: 0 };
  private dropT = 0;
  private off: (() => void) | null = null;
  private pl: Playable | null = null;
  private graceT = 0;

  constructor(private ctx: GameContext, private raid: Raid) {}

  init(): void {
    this.off = this.ctx.events.on('weaponFired', (e) => {
      if (!this.active || e.weapon !== 'bombBay') return;
      if (this.ctx.engine.time < this.dropT) return;
      this.dropT = this.ctx.engine.time + 8;
      const n = this.raid.stream.dropAll();
      if (n) this.ctx.events.emit('toast', { text: `💣 The box follows your drop · ${n} bombers open up`, ms: 1800 });
    });
  }

  /** Become the lead bomber (Become ▸ Planes ▸ Lead the raid): starts a raid ahead if none runs. Report text. */
  lead(): Promise<string> {
    return this.ctx.control.become('searchlight.raider');
  }

  /** The playable: P06's bomber, entered at the head of the stream. */
  playable(): Playable {
    if (this.pl) return this.pl;
    const inner = planePlayable(this.ctx, 'bomber');
    const self = this;
    this.pl = {
      id: 'searchlight.raider',
      mode: 'plane',
      enter: (h) => {
        self.prepare(h);
        inner.enter(h);
        self.begin();
      },
      exit: () => {
        self.end();
        return inner.exit();
      },
      place: (h) => inner.place(h),
      handoff: (out) => inner.handoff(out),
      get focus() {
        return inner.focus;
      },
      explode: () => inner.explode?.(),
      reset: () => inner.reset?.(),
      interact: () => inner.interact?.() ?? false,
      get crashed() {
        return inner.crashed ?? false;
      },
    };
    return this.pl;
  }

  /** The raid (started 2.5 km ahead if none runs) and the start pose: 7 km out, stream height, heading in. */
  private prepare(h: Handoff): void {
    const ctx = this.ctx;
    const R = this.raid;
    const off = ctx.origin.offset;
    if (!R.active) {
      ctx.engine.camera.getWorldDirection(_v);
      _v.y = 0;
      if (_v.lengthSq() < 1e-4) _v.set(0, 0, -1);
      _v.normalize();
      R.start(h.position.x + off.x + _v.x * 2500, h.position.z + off.z + _v.z * 2500, { night: true, quick: true, name: 'the city ahead' });
    }
    const cx = R.ax - off.x, cz = R.az - off.z;
    let dx = h.position.x - cx, dz = h.position.z - cz;
    const d = Math.sqrt(dx * dx + dz * dz);
    if (d < 1) {
      dx = 0;
      dz = 1;
    } else {
      dx /= d;
      dz /= d;
    }
    const yaw = Math.atan2(-dx, -dz);
    h.position.set(cx + dx * 7000, R.gy + SCFG.streamAlt, cz + dz * 7000);
    h.velocity.set(-dx * SCFG.streamV * 1.3, 0, -dz * SCFG.streamV * 1.3);
    h.yaw = yaw;
    h.pitch = 0;
    h.agl = SCFG.streamAlt;
    h.grounded = false;
    this.leader.pos.copy(h.position);
    this.leader.yaw = yaw;
  }

  private begin(): void {
    const R = this.raid;
    R.stream.leader = this.leader;
    const n = R.stream.spawnBox(11);
    this.active = true;
    this.dropT = 0;
    this.graceT = this.ctx.engine.time + 2;
    this.ctx.events.emit('toast', { text: `✈ You lead the raid on ${R.name} · ${n} Stormcrows in your box · ALT bay doors, FIRE to drop: the box drops with you`, ms: 4200 });
  }

  private end(): void {
    this.active = false;
    if (this.raid.stream.leader === this.leader) this.raid.stream.leader = null;
  }

  update(): void {
    if (!this.active) return;
    const ctx = this.ctx;
    const ok = (ctx.game.mode as string) === 'plane' && ctx.planes.active && ctx.planes.state.type === 'bomber' && !ctx.planes.crashed && this.raid.active;
    if (!ok && this.ctx.engine.time > this.graceT) {
      this.end();
      return;
    }
    if (!ok) return;
    const s = ctx.planes.state;
    this.leader.pos.copy(s.position);
    if (s.velocity.x * s.velocity.x + s.velocity.z * s.velocity.z > 25) this.leader.yaw = Math.atan2(s.velocity.x, s.velocity.z);
  }

  dispose(): void {
    this.off?.();
    this.off = null;
  }
}

const _v = new THREE.Vector3();
