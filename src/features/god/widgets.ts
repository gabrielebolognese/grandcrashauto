import type { GodItem } from '../../game/registry';

/**
 * G01 · custom card widgets for GodItem sliders (G10's sun/moon dial). A slider whose item id has a widget keeps its
 * range input (keyboard / pad: ← / → nudge it, by `range.dataset.nudge` per press when set) and gets the widget's
 * element on top; the card spans a whole row (class `gc-wide`). The widget drives the item itself (drag) and redraws
 * on the range's `input` events and on GodView's 4 Hz refresh. Everything it creates lives inside its element: when
 * the tab re-renders, the old element is dropped (no global listeners → nothing to dispose).
 */
export interface GodWidget {
  el: HTMLElement;
  /** The value moved (4 Hz while the menu is open, also while the range has focus). */
  refresh?(v: number): void;
  /** The text of the card's value output (default: the number). */
  format?(v: number): string;
}

export type GodWidgetMount = (range: HTMLInputElement, item: GodItem) => GodWidget;

const widgets = new Map<string, GodWidgetMount>();

/** Register (or replace) the widget of a slider GodItem by its id. */
export function registerGodWidget(itemId: string, mount: GodWidgetMount): void {
  widgets.set(itemId, mount);
}

export function godWidget(itemId: string): GodWidgetMount | undefined {
  return widgets.get(itemId);
}
