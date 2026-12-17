import * as THREE from 'three';
import { CONFIG } from '../config';
import type { GameContext } from './contracts';
import { registry, type SpawnHandle } from './registry';

/**
 * Z12 · attract mode: the title screen is never a static logo. While the title is up (the world simulates behind it
 * under the showcase camera), a scripted crash plays in front of the camera on a loop: a doomed airliner falls on the
 * spot, a bomber run sweeps over, a jumbo formation thunders past… (CONFIG.game.attract.items, any spawnable ids).
 * Stops on the first tap (title → menu): everything it spawned goes, the world is repaired (D01 restoreAll) and
 * wrecks are cleared, so the drive starts in an intact city. Skipped on ?autostart, ?agent, ?rec, in film mode and
 * when Settings → Gameplay → Attract mode is off. Owner: T1.
 */
export class Attract {
  private on = false;
  private t = 0;
  private next = 0;
  private fired = 0;
  private readonly handles: SpawnHandle[] = [];
  private readonly fwd = new THREE.Vector3();

  constructor(private ctx: GameContext) {
    ctx.events.on('stateChanged', ({ from, to }) => {
      if (from === 'title' && to !== 'title') this.stop();
    });
  }

  /** Called once the title is up (after the boot settle). */
  start(): void {
    const p = new URLSearchParams(location.search);
    if (p.has('autostart') || p.has('agent') || p.has('rec') || p.has('noattract')) return;
    if (!this.ctx.settings.values.attractMode || this.ctx.game.state !== 'title') return;
    this.on = true;
    this.t = CONFIG.game.attract.firstDelay;
  }

  /** Per frame while the title is up (Game.update). */
  update(realDt: number): void {
    if (!this.on) return;
    if (this.ctx.engine.filming || this.ctx.game.state !== 'title') return;
    this.t -= realDt;
    if (this.t > 0) return;
    const cfg = CONFIG.game.attract;
    this.t = cfg.every;
    if (this.fired >= cfg.maxRounds) {
      this.on = false;
      return;
    }
    // drop the previous round's leftovers first (one spectacle at a time keeps phones smooth)
    this.clearHandles();
    const items = cfg.items;
    for (let tries = 0; tries < items.length; tries++) {
      const id = items[this.next % items.length];
      this.next++;
      const def = registry.spawnable(id);
      if (!def) continue;
      const cam = this.ctx.engine.camera;
      cam.getWorldDirection(this.fwd);
      this.fwd.y = 0;
      if (this.fwd.lengthSq() < 1e-6) this.fwd.set(0, 0, -1);
      this.fwd.normalize();
      const x = cam.position.x + this.fwd.x * cfg.ahead;
      const z = cam.position.z + this.fwd.z * cfg.ahead;
      const y = this.ctx.world.groundHeightAt(x, z);
      try {
        const h = def.spawn({ position: new THREE.Vector3(x, Number.isFinite(y) ? y : 0, z), yaw: Math.atan2(this.fwd.x, this.fwd.z), how: 'command' }, this.ctx);
        if (h) this.handles.push(h);
        this.fired++;
        return;
      } catch (err) {
        console.warn(`[attract] ${id} failed`, err);
      }
    }
    this.on = false; // nothing spawnable: stay a calm title
  }

  private clearHandles(): void {
    for (const h of this.handles) {
      try {
        if (h.alive) h.despawn();
      } catch {
        /* already gone */
      }
    }
    this.handles.length = 0;
  }

  /** Title → menu: remove the show and repair the world (the drive starts intact). */
  stop(): void {
    const had = this.fired > 0;
    this.on = false;
    this.clearHandles();
    if (!had) return;
    this.fired = 0;
    try {
      this.ctx.damage?.restoreAll();
    } catch (err) {
      console.warn('[attract] restore failed', err);
    }
    this.ctx.physicsBudget.cleanup(undefined, this.ctx.events);
  }
}
