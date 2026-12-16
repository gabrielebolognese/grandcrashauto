import type { GameContext, HudButtonHandle } from '../../game/contracts';
import { EARTH, presetDef } from './presets';
import type { PresetId, SliderValues } from './types';

/**
 * G09 · the top-bar chip that tells you the world is not normal ("🌙 0.17 g", "💥 ×2.5", "🎬 Blockbuster"): the most
 * unusual value, or the preset while it is untouched. Tap = God menu → World (the Physics page leads it), long-press =
 * straight back to Earth. Hidden on Earth. Label writes only when the text changes (the UI polls visible() at 5 Hz).
 */

export interface BadgeHost {
  readonly values: Readonly<SliderValues>;
  readonly presetId: PresetId;
  readonly tweaked: boolean;
  readonly earth: boolean;
  readonly zoneCount: number;
  readonly version: number;
  zoneScale(): number;
  summary(): string;
  resetEarth(): void;
}

const fmt = (v: number): string => {
  const a = Math.abs(v);
  if (a >= 10) return String(Math.round(v));
  return String(Math.round(v * 100) / 100);
};

/** Icon + short label of the most unusual state (phones: short). */
export function badgeText(h: BadgeHost): { icon: string; label: string } {
  const v = h.values;
  const P = presetDef(h.presetId);
  if (P && h.presetId !== 'earth' && !h.tweaked) return { icon: P.icon, label: P.badge };
  let best = 0.02;
  let out: { icon: string; label: string } | null = null;
  const pick = (score: number, icon: string, label: string) => {
    if (score > best) {
      best = score;
      out = { icon, label };
    }
  };
  pick(Math.abs(Math.log(v.gravity)), v.gravity < 1 ? '🌙' : '🏋️', `${fmt(v.gravity)} g`);
  pick(Math.abs(Math.log(v.time)), '⏱', `time ×${fmt(v.time)}`);
  pick(Math.abs(Math.log(v.explosion)) * 0.8, '💥', `×${fmt(v.explosion)}`);
  pick(Math.abs(Math.log(v.debris / EARTH.debris)) * 0.5, '🧱', `debris ${fmt(v.debris)} s`);
  pick(v.chaos <= 0 ? 1 : Math.abs(Math.log(v.chaos)) * 0.6, '🌋', `chaos ×${fmt(v.chaos)}`);
  pick(v.bounce * 2, '🏀', `bounce ${fmt(v.bounce)}`);
  pick(Math.abs(v.floppy - EARTH.floppy) * 1.2, '🪆', v.floppy > EARTH.floppy ? 'floppy' : 'stiff');
  if (out) {
    const o = out as { icon: string; label: string };
    return P && h.presetId !== 'earth' ? { icon: P.icon, label: o.label } : o;
  }
  if (P && h.presetId !== 'earth') return { icon: P.icon, label: P.badge };
  if (h.zoneCount > 0) return { icon: '🫧', label: h.zoneCount > 1 ? `${h.zoneCount} zones` : `zone ×${fmt(h.zoneScale())}` };
  return { icon: '🌍', label: 'Earth' };
}

export class Badge {
  private handle: HudButtonHandle | null = null;
  private seen = -1;
  private icon = '';
  private label = '';

  constructor(
    private readonly ctx: GameContext,
    private readonly host: BadgeHost,
  ) {
    try {
      this.handle = ctx.ui.addButton({
        id: 'physicsSliders.badge',
        slot: 'chip',
        label: 'Physics',
        icon: '🌍',
        modes: 'all',
        priority: 3,
        visible: () => !this.host.earth,
        onPress: () => this.open(),
        // long-press: straight back to Earth (no menu)
        onLongPress: () => {
          this.host.resetEarth();
          ctx.events.emit('toast', { text: '🌍 Earth: every physics value back to stock', ms: 2200 });
        },
        longPressMs: 650,
      });
    } catch {
      this.handle = null;
    }
  }

  private open(): void {
    const god = this.ctx.features.god;
    if (god) god.open('world');
    else this.ctx.events.emit('toast', { text: this.host.summary(), ms: 3200 });
  }

  /** Cheap: re-labels only when the sliders / zones changed. */
  update(): void {
    const h = this.handle;
    if (!h || this.seen === this.host.version) return;
    this.seen = this.host.version;
    const t = badgeText(this.host);
    if (t.icon !== this.icon) h.setIcon((this.icon = t.icon));
    if (t.label !== this.label) h.setLabel((this.label = t.label));
  }

  /** A little pulse when a preset lands. */
  flash(): void {
    this.handle?.flash();
  }

  dispose(): void {
    this.handle?.remove();
    this.handle = null;
  }
}
