/**
 * T3 · W04 · Giant-scale horizon: god-menu / video-maker side. The horizon itself lives in src/terrain (horizon.ts:
 * far squash + horizon haze; HorizonRing.ts: the band to the horizon with seas; giants/: the giants). This feature
 * plugs it into the command language (`horizon`, `giants`, `giant fell`), the Codex and gca.json().features.giants.
 */
import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState } from '../../game/registry';

const NAME = 'giants';

class GiantsFeature implements FeatureSystem {
  readonly name = NAME;
  constructor(readonly ctx: GameContext) {}
  init(): void {}
  update(): void {}
}

registerFeature({ name: NAME, ids: ['W04'], slot: 'postVehicle', create: (ctx) => new GiantsFeature(ctx) });

const km = (m: number) => (m < 950 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(1)} km`);

// ─────────────────────────────── horizon ───────────────────────────────

function horizonCmd(args: string[], _raw: string, ctx: GameContext): string {
  const H = CONFIG.terrain.horizon;
  const a = (args[0] ?? '').toLowerCase();
  if (a === 'auto' || a === 'reset') H.overrideKm = 0;
  else if (a === 'off') H.on = false;
  else if (a === 'on') H.on = true;
  else if (a) {
    const v = parseFloat(a);
    if (!Number.isFinite(v) || v <= 0) return 'error: horizon [km | auto | on | off]  (e.g. "horizon 60")';
    H.overrideKm = Math.min(250, Math.max(2, v));
    H.on = true;
  }
  const info = ctx.terrain?.horizonInfo?.();
  const now = info ? km(info.horizon) : '?';
  const ring = info?.ring;
  const band = ring && ring.rOut ? ` · ring ${km(ring.rIn)} → ${km(ring.rOut)} (${Math.round(ring.tris)} tris)` : '';
  if (!H.on) return `horizon off (part-3 look: the land fades out at the view distance)${band}`;
  return `horizon ${now}${H.overrideKm > 0 ? ` (override ${H.overrideKm} km; "horizon auto" = by quality × altitude)` : ' (auto: quality × (1 + agl / 3 km), cap 90 km)'}${band}`;
}

registerAgentCommand('horizon', horizonCmd, 'horizon [km | auto | on | off] · how far the world reaches (giants\' far band + the horizon ring with its seas): auto = 18 / 30 / 60 km by quality × (1 + agl / 3 km), cap 90; a number overrides it (filming far vistas on medium)', { feature: NAME });

registerAgentState(NAME, (ctx) => {
  const info = ctx.terrain?.horizonInfo?.();
  return info ? { horizon: Math.round(info.horizon), on: info.on, overrideKm: info.override, ring: info.ring } : null;
});
