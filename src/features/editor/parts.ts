import type { GameContext } from '../../game/contracts';

// Z12: its own small file, so a feature that joins the layouts does not pull the whole editor into the main chunk
/** Other features' state inside a layout (G05 crowd strokes…): save → string, load ← string (ABSOLUTE content). */
interface LayoutPart {
  key: string;
  save: (ctx: GameContext) => string;
  load: (ctx: GameContext, data: string) => void;
}

export const parts = new Map<string, LayoutPart>();

/**
 * G06: join the editor's layouts. `save` returns a string ('' = nothing), `load` gets it back after the layout's world
 * is ready (flat world entered / teleported to the anchor) and its objects queued. Keep it ABSOLUTE.
 */
export function registerLayoutPart(key: string, save: (ctx: GameContext) => string, load: (ctx: GameContext, data: string) => void): void {
  if (parts.has(key)) {
    console.error(`[editor] duplicate layout part "${key}": the second one is ignored`);
    return;
  }
  parts.set(key, { key, save, load });
}
