import type { GameContext } from '../../../game/contracts';
import type { SpecialHook } from '../types';
import { audioOut, glide } from './audio';

/**
 * V02 · Elara Volt's electric whine: an inverter tone that rises with road speed (two detuned oscillators through a
 * resonant low-pass), louder on throttle, over the smooth engine voice. Driven only.
 */
export function electricHook(ctx: GameContext): SpecialHook {
  let n: { ac: AudioContext; a: OscillatorNode; b: OscillatorNode; lp: BiquadFilterNode; g: GainNode } | null = null;
  const stop = () => {
    if (!n) return;
    try {
      n.a.stop();
      n.b.stop();
    } catch {
      /* stopped */
    }
    n.g.disconnect();
    n = null;
  };
  // paused / garage: the fleet's update stops, so mute on the state change itself
  const off = ctx.events.on('stateChanged', ({ to }) => {
    if (to !== 'driving' && n) glide(n.g.gain, 0, n.ac, 0.05);
  });
  return {
    update: () => {
      const o = audioOut(ctx);
      const v = ctx.vehicle;
      if (!o || !v.active || v.state.exploded || ctx.game.state !== 'driving') {
        if (n) glide(n.g.gain, 0, n.ac, 0.1);
        if (!o) stop();
        return;
      }
      if (!n || n.ac !== o.ac) {
        stop();
        const a = o.ac.createOscillator();
        a.type = 'sawtooth';
        const b = o.ac.createOscillator();
        b.type = 'sine';
        const lp = o.ac.createBiquadFilter();
        lp.type = 'lowpass';
        lp.Q.value = 6;
        lp.frequency.value = 900;
        const g = o.ac.createGain();
        g.gain.value = 0;
        a.connect(lp);
        b.connect(lp);
        lp.connect(g).connect(o.dest);
        a.start();
        b.start();
        n = { ac: o.ac, a, b, lp, g };
      }
      const sp = Math.abs(v.state.speed);
      const f = 140 + sp * 9.5;
      glide(n.a.frequency, f, n.ac, 0.05);
      glide(n.b.frequency, f * 2.003, n.ac, 0.05);
      glide(n.lp.frequency, 500 + f * 1.6, n.ac, 0.08);
      const thr = ctx.input.state.throttle;
      glide(n.g.gain, Math.min(0.07, 0.012 + thr * 0.03 + sp * 0.0004), n.ac, 0.08);
    },
    dispose: () => {
      off();
      stop();
    },
  };
}
