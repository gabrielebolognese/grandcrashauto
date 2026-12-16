/**
 * Z00 · Feature discovery: every `src/features/<name>/index.ts` is imported here, once, eagerly (Game.ts imports this
 * module). Each index.ts calls registerFeature() at import time. Folders starting with "_" (the template) are skipped.
 * Keep index.ts small: import heavy code lazily inside create() / init(). Owner: T1.
 */
const modules = import.meta.glob(['../features/*/index.ts', '!../features/_*/index.ts'], { eager: true });

/** The feature folders found at build time (debug panel / health checks). */
export const featureFolders: readonly string[] = Object.keys(modules).map((p) => p.split('/').slice(-2, -1)[0]);
