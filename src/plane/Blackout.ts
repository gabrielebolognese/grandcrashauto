import type { GameContext } from '../game/contracts';
import { registerAgentCommand, registerAgentState, registerGodItem } from '../game/registry';
import './blackout.css';

declare module '../core/events' {
  interface GameEvents {
    /** Avionics blackout (E03 radome strike): `seconds` left (0 = power back); `fresh` = it just started. */
    planeBlackout: { seconds: number; fresh: boolean };
  }
}

/** Opening electric glitch (s) and the reboot window at the end (s, capped at 45 % of a short blackout). */
const ZAP = 0.4;
const REBOOT = 1.4;

/**
 * Avionics blackout (T4's E03 ask: a bolt into the nose / radome). For N s the cockpit glass goes dark, sputtering
 * back for a frame of garbage now and then; the flight HUD dies (alerts glitch, engine lamps grey out); the stall
 * warning goes silent (you fly blind); weapon locks drop. The last ~1.4 s is the reboot: the screens flash on, red
 * SPD / ALT / HDG / V/S fail flags clear one by one. In the chase view a full-screen electric tear, a dark scanline
 * vignette and a CRT power-on sweep sell it, with a power-down whine and a reboot chime (tiny synth on the game's
 * AudioContext, like the weapon sounds). Owned by PlaneSystem: `start` from `planes.blackout(s)`, `update` per frame
 * while flying, `clear` on teardown.
 */
export class AvionicsBlackout {
  /** Seconds left (0 = normal) and the length of the current blackout. */
  left = 0;
  dur = 0;
  private el: HTMLDivElement | null = null;
  private host: HTMLElement | null = null;
  private phase: '' | 'zap' | 'dead' | 'boot' = '';
  private shown = false;
  private sound = new BlackoutSound();
  private booted = false;

  constructor(private ctx: GameContext) {}

  /** Avionics power 0..1 for the panel: 0 while dead, 0 → 1 across the reboot window. */
  get power(): number {
    if (this.left <= 0) return 1;
    const rb = this.reboot();
    return this.left > rb ? 0 : 1 - this.left / rb;
  }

  private reboot(): number {
    return Math.min(REBOOT, this.dur * 0.45);
  }

  /** Begin a blackout, or restart it when the new one is longer (a second strike re-zaps). True = a fresh one. */
  start(seconds: number): boolean {
    const s = Math.min(30, Math.max(0.3, seconds));
    const fresh = this.left <= 0;
    if (!fresh && s <= this.left) return false;
    this.left = s;
    this.dur = s;
    this.booted = false;
    this.sound.zap(this.ctx);
    this.ctx.events.emit('planeBlackout', { seconds: s, fresh });
    this.ctx.events.emit('vibrate', { pattern: [30, 20, 30, 20, 90] });
    return fresh;
  }

  /** Per frame while a plane is active (game dt: slow-mo slows the reboot too). */
  update(dt: number): void {
    if (this.left <= 0) {
      if (this.shown) this.show(false);
      return;
    }
    this.left = Math.max(0, this.left - dt);
    if (!this.booted && this.left <= this.reboot()) {
      this.booted = true;
      this.sound.boot(this.ctx, this.reboot());
    }
    if (this.left <= 0) {
      this.dur = 0;
      this.ctx.events.emit('planeBlackout', { seconds: 0, fresh: false });
      this.show(false);
      return;
    }
    const since = this.dur - this.left;
    this.setPhase(since < ZAP ? 'zap' : this.left <= this.reboot() ? 'boot' : 'dead');
    const vis = this.ctx.game.mode === 'plane' && !this.ctx.replay?.active;
    if (vis !== this.shown) this.show(vis);
  }

  clear(): void {
    if (this.left > 0) this.ctx.events.emit('planeBlackout', { seconds: 0, fresh: false });
    this.left = 0;
    this.dur = 0;
    this.booted = false;
    this.show(false);
  }

  private ensureEl(): HTMLDivElement {
    if (this.el) return this.el;
    const el = document.createElement('div');
    el.className = 'pbo';
    el.setAttribute('aria-hidden', 'true');
    el.innerHTML = '<i class="pbo-scan"></i><i class="pbo-tear"></i><i class="pbo-line"></i>';
    this.host = document.getElementById('ui-root') ?? document.body;
    this.host.prepend(el); // under the HUD layers
    this.el = el;
    return el;
  }

  private setPhase(p: '' | 'zap' | 'dead' | 'boot'): void {
    if (p === this.phase) return;
    const el = this.ensureEl();
    if (this.phase) el.classList.remove(this.phase);
    if (p) el.classList.add(p);
    this.phase = p;
  }

  private show(on: boolean): void {
    this.shown = on;
    if (!on) this.setPhase('');
    this.el?.classList.toggle('on', on);
    // the flight HUD reads this class (blackout.css): alerts glitch, engine lamps die
    (this.host ?? document.getElementById('ui-root') ?? document.body).classList.toggle('pbo-on', on);
  }

  dispose(): void {
    this.clear();
    this.el?.remove();
    this.el = null;
  }
}

/** Power-down whine + crackle on the strike, a two-tone chime and a rising whirr at the reboot. */
class BlackoutSound {
  private noise: AudioBuffer | null = null;

  private ac(ctx: GameContext): { a: AudioContext; out: GainNode } | null {
    const a = (ctx.audio as unknown as { ac?: AudioContext | null }).ac ?? null;
    if (!a || a.state !== 'running') return null;
    const s = ctx.settings.values;
    const lvl = s.muted ? 0 : s.masterVolume * s.sfxVolume * 0.55;
    if (lvl < 0.001) return null;
    const out = a.createGain();
    out.gain.value = lvl;
    out.connect(a.destination);
    if (!this.noise || this.noise.sampleRate !== a.sampleRate) {
      const len = Math.floor(a.sampleRate * 0.5);
      this.noise = a.createBuffer(1, len, a.sampleRate);
      const d = this.noise.getChannelData(0);
      for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * (Math.random() < 0.15 ? 1 : 0.35);
    }
    return { a, out };
  }

  zap(ctx: GameContext): void {
    const r = this.ac(ctx);
    if (!r) return;
    const { a, out } = r;
    const t = a.currentTime;
    // crackle: band-passed spiky noise
    const n = a.createBufferSource();
    n.buffer = this.noise;
    const bp = a.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.setValueAtTime(3800, t);
    bp.frequency.exponentialRampToValueAtTime(900, t + 0.35);
    bp.Q.value = 0.8;
    const ng = a.createGain();
    ng.gain.setValueAtTime(0.9, t);
    ng.gain.exponentialRampToValueAtTime(0.001, t + 0.4);
    n.connect(bp).connect(ng).connect(out);
    n.start(t);
    n.stop(t + 0.45);
    // power-down whine: the avionics fans and inverters spinning down
    const o = a.createOscillator();
    o.type = 'sawtooth';
    o.frequency.setValueAtTime(1150, t);
    o.frequency.exponentialRampToValueAtTime(38, t + 0.9);
    const lp = a.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 1800;
    const og = a.createGain();
    og.gain.setValueAtTime(0.0001, t);
    og.gain.exponentialRampToValueAtTime(0.22, t + 0.03);
    og.gain.exponentialRampToValueAtTime(0.001, t + 0.95);
    o.connect(lp).connect(og).connect(out);
    o.start(t);
    o.stop(t + 1);
    o.onended = () => out.disconnect();
  }

  boot(ctx: GameContext, span: number): void {
    const r = this.ac(ctx);
    if (!r) return;
    const { a, out } = r;
    const t = a.currentTime;
    // rising whirr (power back on)
    const w = a.createOscillator();
    w.type = 'triangle';
    w.frequency.setValueAtTime(70, t);
    w.frequency.exponentialRampToValueAtTime(520, t + Math.max(0.4, span * 0.7));
    const wg = a.createGain();
    wg.gain.setValueAtTime(0.0001, t);
    wg.gain.exponentialRampToValueAtTime(0.12, t + 0.15);
    wg.gain.exponentialRampToValueAtTime(0.001, t + Math.max(0.5, span * 0.8));
    w.connect(wg).connect(out);
    w.start(t);
    w.stop(t + Math.max(0.55, span * 0.85));
    // two-tone self-test chime when the screens are back
    const at = t + Math.max(0.3, span * 0.75);
    let last: OscillatorNode | null = null;
    for (const [f, dt] of [[880, 0], [1318.5, 0.13]] as const) {
      const o = a.createOscillator();
      o.type = 'sine';
      o.frequency.value = f;
      const g = a.createGain();
      g.gain.setValueAtTime(0.0001, at + dt);
      g.gain.exponentialRampToValueAtTime(0.18, at + dt + 0.01);
      g.gain.exponentialRampToValueAtTime(0.001, at + dt + 0.45);
      o.connect(g).connect(out);
      o.start(at + dt);
      o.stop(at + dt + 0.5);
      last = o;
    }
    if (last) last.onended = () => out.disconnect();
  }
}

/** Video-maker command + god-menu button (registered once by PlaneSystem.init). */
export function registerBlackoutCommands(ctx: GameContext): void {
  const run = (s: number): string => {
    const P = ctx.planes;
    if (ctx.game.mode !== 'plane' || !P.active || !P.blackout) return 'error: fly a plane first (fly airliner agl 900)';
    P.blackout(s);
    return s <= 0 ? 'avionics back on' : `avionics blackout ${Math.min(30, Math.max(0.3, s)).toFixed(1)} s: dark glass, dead HUD, no stall warning, no lock`;
  };
  registerAgentCommand(
    'blackout',
    (args) => {
      const a = (args[0] ?? '').toLowerCase();
      // T4 hook (B27): `blackout here|city|restore|<x> <z>` = the neon metropolis power cut (its own word: powercut)
      if (a === 'here' || a === 'city' || a === 'reactor' || a === 'restore' || (args.length >= 2 && Number.isFinite(Number(a)))) {
        return ctx.commands.has('powercut') ? ctx.commands.run(`powercut ${args.join(' ')}`) : 'error: the neon metropolis is not running';
      }
      if (a === 'off' || a === 'stop') return run(0);
      const s = a ? Number(a) : 4;
      if (!Number.isFinite(s) || s <= 0) return 'error: blackout [seconds 0.3..30] | off';
      return run(s);
    },
    "blackout [seconds=4] | off — kill your plane's avionics (what a lightning bolt in the radome does): dark cockpit glass, dead flight HUD, no stall warning, no weapon lock, then a reboot",
    { feature: 'planes' },
  );
  registerAgentState('planes.blackout', (c) => Math.round((c.planes.state.blackout ?? 0) * 10) / 10);
  registerGodItem({
    id: 'planes.blackout', tab: 'chaos', section: 'Planes', label: 'Avionics blackout (4 s, in a plane)', icon: '⚡', feature: 'planes', kind: 'button',
    onPress: () => {
      const r = run(4);
      if (r.startsWith('error')) ctx.events.emit('toast', { text: '⚡ Fly a plane first', ms: 1400 });
    },
    command: 'blackout 4',
  });
}
