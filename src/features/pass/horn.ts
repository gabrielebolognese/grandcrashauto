import type { GameContext } from '../../game/contracts';

/** The three-tone alpine horn of the Col Rider (H / its special): ta-tu-ta, repeating while held. */
let horn3: { stop(): void } | null = null;
export function threeTone(ctx: GameContext, on: boolean): void {
  if (!on) {
    horn3?.stop();
    horn3 = null;
    return;
  }
  if (horn3) return;
  const ac = (ctx.audio as unknown as { ac?: AudioContext | null }).ac ?? null;
  if (!ac || ac.state !== 'running') return;
  const s = ctx.settings.values;
  const g = ac.createGain();
  g.gain.value = 0;
  const f = ac.createBiquadFilter();
  f.type = 'lowpass';
  f.frequency.value = 2200;
  f.connect(g).connect(ac.destination);
  const o1 = ac.createOscillator(), o2 = ac.createOscillator();
  o1.type = 'square';
  o2.type = 'sawtooth';
  o1.connect(f);
  o2.connect(f);
  const vol = s.muted ? 0 : 0.07 * s.masterVolume * s.sfxVolume;
  const notes = [554.4, 329.6, 440];
  const t0 = ac.currentTime + 0.02;
  // schedule 6 s of the figure (released early by stop())
  for (let k = 0; k < 18; k++) {
    const t = t0 + k * 0.34;
    const n = notes[k % 3];
    o1.frequency.setValueAtTime(n, t);
    o2.frequency.setValueAtTime(n * 1.5, t);
    g.gain.setValueAtTime(vol, t + 0.01);
    g.gain.setValueAtTime(vol * 0.6, t + 0.3);
  }
  o1.start(t0);
  o2.start(t0);
  o1.stop(t0 + 6.2);
  o2.stop(t0 + 6.2);
  horn3 = {
    stop: () => {
      try {
        const now = ac.currentTime;
        g.gain.cancelScheduledValues(now);
        g.gain.setValueAtTime(g.gain.value, now);
        g.gain.linearRampToValueAtTime(0, now + 0.08);
        o1.stop(now + 0.1);
        o2.stop(now + 0.1);
      } catch {
        /* already stopped */
      }
    },
  };
}

