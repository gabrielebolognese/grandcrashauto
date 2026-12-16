/**
 * B14-b · Walkable decks of structures (tree-top walkways, platforms, ramps, rope bridges, lodge decks): the walker
 * (src/walk/Walker.ts, marked T3 hook) stands on the highest deck under its feet instead of the terrain. Owners
 * register a query `(x, z, maxY) → deck top` (LOCAL coordinates; −Infinity when there is no deck at or below `maxY`
 * at that point) and remove it on unload. Queries must be cheap (bounding test first): the walker asks every frame.
 */
export type DeckFn = (x: number, z: number, maxY: number) => number;

const DECKS: DeckFn[] = [];

/** Register a deck query; returns the remover. */
export function registerDeck(fn: DeckFn): () => void {
  DECKS.push(fn);
  return () => {
    const i = DECKS.indexOf(fn);
    if (i >= 0) DECKS.splice(i, 1);
  };
}

/** The highest deck top (LOCAL y) at or below `maxY` under (x, z), or −Infinity. */
export function deckHeightAt(x: number, z: number, maxY: number): number {
  let best = -Infinity;
  for (let i = 0; i < DECKS.length; i++) {
    const y = DECKS[i](x, z, maxY);
    if (y > best && y <= maxY) best = y;
  }
  return best;
}
