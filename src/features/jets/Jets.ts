import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { isJet, type JetTypeId } from '../../plane/types';
import './jets.css';

/**
 * P01 · fighter jets, the input / HUD side (the jets themselves live in src/plane: designs, flight model, plane system).
 *  - Pad BOOST held = full afterburner (stopped on the ground: AIRBORNE); pad BRAKE held = speed brake in the air,
 *    wheel brakes on the ground (every plane). PC: throttle past 92 % = afterburner, B in the air = speed brake.
 *  - Phone: r3 SPEED BRAKE (hold) while flying a jet, an AB chip in the top bar (tap = afterburner on/off), the red
 *    afterburner zone on the top 8 % of the throttle slider.
 */
export class JetsSystem implements FeatureSystem {
  readonly name = 'jets';
  private abZone: HTMLElement | null = null;
  private rootFlag = false;
  private zoneT = 0;

  constructor(private ctx: GameContext) {
    const inp = ctx.input;
    // T1 hook (U01): `when` = not while walking the cabin (there pad A / B are sprint / grab)
    const seated = () => !ctx.walker?.active;
    inp.registerAction('jets.afterburner', { label: 'Afterburner (hold) · on the ground: AIRBORNE', pad: ['BOOST'], modes: ['plane'], kind: 'hold', when: seated });
    inp.registerAction('jets.speedbrake', { label: 'Speed brake (hold, in the air) / wheel brakes', pad: ['BRAKE'], touch: 'r3', modes: ['plane'], kind: 'hold', when: seated });
    const P = ctx.planes;
    const flyingJet = () => P.active && !P.crashed && isJet(P.currentType ?? null);
    ctx.ui.addButton({
      id: 'jets.speedbrake', slot: 'r3', label: 'SPEED BRAKE', icon: '🪂', modes: ['plane'], action: 'jets.speedbrake', touchOnly: true,
      visible: () => flyingJet() && !P.state.onGround,
      active: () => (P.state.speedBrake ?? 0) > 0.5,
    });
    ctx.ui.addButton({
      id: 'jets.ab', slot: 'chip', label: 'AB', icon: '🔥', modes: ['plane'], priority: 5,
      visible: () => flyingJet(),
      active: () => (P.state.afterburner ?? 0) > 0.08,
      onPress: () => {
        const on = (P.state.afterburner ?? 0) > 0.08 || P.state.throttle > 0.92;
        P.setAfterburner?.(!on);
      },
    });
  }

  init(): void {}

  update(dt: number): void {
    const { ctx } = this;
    const P = ctx.planes;
    const inp = ctx.input;
    const plane = ctx.game.mode === 'plane' && P.active;
    const boost = plane && inp.held('jets.afterburner');
    // BOOST on a stopped plane = AIRBORNE (the shortcut the pad lacks)
    if (inp.pressed('jets.afterburner') && plane && !P.crashed && P.state.onGround && P.state.groundSpeedKmh < 3) P.takeOff?.();
    P.abBoost = boost;
    P.speedBrakeHeld = plane && inp.held('jets.speedbrake');
    void dt;
  }

  uiUpdate(realDt: number): void {
    // the red afterburner zone on the phone throttle (top 8 %), only while flying a jet
    const P = this.ctx.planes;
    const jet = P.active && isJet(P.currentType ?? null);
    if (jet !== this.rootFlag) {
      this.rootFlag = jet;
      document.getElementById('ui-root')?.classList.toggle('jet-on', jet);
    }
    if (!jet) return;
    this.zoneT -= realDt;
    if (this.zoneT > 0) return;
    this.zoneT = 1;
    if (this.abZone?.isConnected) return;
    const track = document.querySelector('.ft-track');
    if (!track) return;
    const z = document.createElement('i');
    z.className = 'jet-ab-zone';
    z.textContent = 'AB';
    track.appendChild(z);
    this.abZone = z;
  }

  dispose(): void {
    this.abZone?.remove();
    this.abZone = null;
    document.getElementById('ui-root')?.classList.remove('jet-on');
  }
}

/** Display names / cruise speeds of the jets (Become, Spawn, commands). */
export const JET_INFO: Record<JetTypeId, { name: string; maker: string; cruise: number; topKmh: number; pitch: string }> = {
  viper: { name: 'Viper', maker: 'Saltworks V-1', cruise: 250, topKmh: 1900, pitch: 'light dogfighter, rolls 270°/s' },
  hammerhead: { name: 'Hammerhead', maker: 'Brightwater HX-2', cruise: 236, topKmh: 1750, pitch: 'heavy striker, 8 pylons' },
  wraith: { name: 'Wraith', maker: 'Lumen W-9', cruise: 305, topKmh: 2450, pitch: 'stealth interceptor, fastest in the sky' },
};
