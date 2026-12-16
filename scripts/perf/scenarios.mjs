/**
 * Z01 · Perf scenarios (data only). scripts/perf/suite.mjs runs them in ONE page, one after the other, switched by gca
 * commands (ctx.commands, headless: no ?agent needed).
 *
 *   name     id used by --only, the baseline and the history
 *   setup    a gca script: commands separated by ";". "wait N" waits N seconds of GAME time (polled, so it holds
 *            under SwiftShader's slow frames too). A command word prefixed with "?" is optional (skipped when that
 *            feature has not registered it). A required word nobody registered → the scenario reports "n/a" (8 lanes
 *            land at different times).
 *   seconds  measured window (real time) after the warm-up (default warm-up 4 s, see suite.mjs)
 *   profiles which run profiles include it ('desktop' = quality high, 'phone' = medium on a phone UA); default both
 *
 * Every setup starts from a calm, repeatable world (clear noon, no random weather / chaos), so counters (draw calls,
 * triangles, bodies, programs) compare run to run. Destructive scenarios run last.
 */

/** Prefix of every setup: repeatable light and weather; chaos (E-series) off when it exists. */
export const CALM = 'weather clear; time 12; ?chaos off; ?autoslowmo off';

export const SCENARIOS = [
  { name: 'menu-idle', setup: 'menu', seconds: 6 },
  { name: 'city-drive', setup: 'car; teleport downtown; wait 1.5; gas 20 0.5', seconds: 8 },
  { name: 'highway-drive', setup: 'car; teleport highway; wait 1.5; gas 20 0.85', seconds: 10 },
  { name: 'flight-low', setup: 'fly jumbo agl 25', seconds: 8 },
  { name: 'flight-high', setup: 'fly jumbo agl 3000', seconds: 8 },
  { name: 'crowd', setup: 'car; teleport downtown; wait 1.5; char spawn 80 cheer', seconds: 8 },
  { name: 'missiles', setup: 'fly airliner agl 1500 speed 150; wait 2.5; shoot nearest from octo all spread', seconds: 8 },
  { name: 'ring-1', setup: 'biome; fly jumbo at 7000 -3000 agl 400 heading 45', seconds: 8 },
  { name: 'ring-2', setup: 'biome; fly jumbo at 15000 -12000 agl 400 heading 45', seconds: 8 },
  { name: 'ring-3', setup: 'biome; fly jumbo at 32000 -30000 agl 600 heading 45', seconds: 8 },
  { name: 'ring-4', setup: 'biome; fly jumbo at 60000 -55000 agl 800 heading 45', seconds: 8 },
  {
    // Z05: the convoy: explosive barrels + cars in a ~300 m line on the highway, the first group ignited, 25 s measured
    // (stats.active must stay under the cap; settled wrecks freeze: `bodies` after the window)
    name: 'chain',
    setup:
      'car; teleport highway; wait 1.5; ?damage tanks 8 ahead 30 spacing 6; spawn explosives.barrel x25 ahead 40; spawn fleet.random x12 ahead 80; ' +
      'spawn explosives.barrel x25 ahead 120; spawn fleet.random x13 ahead 160; spawn explosives.barrel x25 ahead 200; spawn fleet.random x12 ahead 240; ' +
      'spawn explosives.barrel x25 ahead 280; spawn fleet.random x13 ahead 320; wait 1; blast medium ahead 40',
    seconds: 25,
  },
  { name: 'bench', setup: 'bench', seconds: 14, warmup: 3 },
];

/** --quick: the three every lane runs (one drive, one flight, one destruction). */
export const QUICK = ['city-drive', 'flight-low', 'chain'];

/** Budgets (Z01 spec table, after the warm-up). phone = medium quality on a mobile UA, desktop = high. */
export const BUDGETS = {
  phone: { calls: 150, tris: 300000, awakeMax: 150, jsP95: 12, sysMaxP95: 1.5, over33Per60s: 2, programs: 140, heapGrowthMB: 8 },
  desktop: { calls: 400, tris: 1500000, awakeMax: 400, jsP95: 8, sysMaxP95: 1.0, over33Per60s: 1, programs: 160, heapGrowthMB: 8 },
};
