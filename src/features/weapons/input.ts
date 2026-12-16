import type { ActionSpec } from '../../core/Input';
import type { GameContext } from '../../game/contracts';

/**
 * Weapon input on top of Z00's registered actions (core Input: keys, mouse buttons, pad logical buttons, touch /
 * agent holds). One extra: the mouse WHEEL cycles weapons while armed and is claimed in the capture phase, so the
 * chase / plane camera does not zoom at the same time; Alt + wheel still zooms the camera (no weapon change).
 */
export class WeaponInput {
  /** The current host has a loadout and the player controls it. */
  armed = false;
  private ids: string[] = [];
  private offs: (() => void)[] = [];

  constructor(private ctx: GameContext, onWheel: (dir: 1 | -1) => void) {
    const cv = ctx.engine.renderer.domElement;
    const wh = (e: WheelEvent) => {
      if (!this.armed || e.target !== cv || e.ctrlKey || e.altKey || !e.deltaY) return;
      e.stopPropagation();
      onWheel(e.deltaY > 0 ? 1 : -1);
    };
    window.addEventListener('wheel', wh, { capture: true, passive: true });
    this.offs.push(() => window.removeEventListener('wheel', wh, { capture: true } as EventListenerOptions));
  }

  registerAction(id: string, spec: ActionSpec): boolean {
    this.ids.push(id);
    return this.ctx.input.registerAction(id, spec);
  }

  held(id: string): boolean {
    return this.ctx.input.held(id);
  }

  pressed(id: string): boolean {
    return this.ctx.input.pressed(id);
  }

  released(id: string): boolean {
    return this.ctx.input.released(id);
  }

  heldFor(id: string): number {
    return this.ctx.input.heldFor(id);
  }

  tap(id: string): void {
    this.ctx.input.tap(id);
  }

  setHeld(id: string, down: boolean): void {
    this.ctx.input.setHeld(id, down);
  }

  /** Drop queued edges of the weapon actions (unarmed frames). */
  clearEdges(): void {
    for (const id of this.ids) {
      this.ctx.input.pressed(id);
      this.ctx.input.released(id);
    }
  }

  /** Release touch / agent holds of the weapon actions (mode / state changes). */
  releaseAll(): void {
    for (const id of this.ids) this.ctx.input.setHeld(id, false);
  }

  update(_realDt: number): void {
    /* core Input polls keys / pad / pointers */
  }

  dispose(): void {
    for (const f of this.offs) f();
    this.offs = [];
  }
}
