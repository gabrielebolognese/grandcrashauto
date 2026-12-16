// Superseded by scripts/perf/leak.mjs (Z08 memory & leak guard): `node scripts/perf/leak.mjs --mode explode`.
// Kept as a thin alias: node scripts/smoke.mjs --tag leak --script scripts/scenarios/leak.mjs (LEAK_N = cycles).
export { default } from '../perf/leak.mjs';
