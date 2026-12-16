import type { GameContext } from '../../game/contracts';
import { CONFIG } from '../../config';
import { neonDistrictAt, newNeonDistrict } from '../../terrain/neon/districts';

/**
 * B23 · The realm's view of the sky. W07 owns the neon night now (env's `neon` preset, src/world/env/skyOverride.ts:
 * the palette, the striped retro sun on the beat, the ringed planet, square stars, the district-tinted horizon, haze,
 * clouds and rain; it also reads `CONFIG.features.neon.sky` on | off | auto). The realm (beat, trails, fences, motes,
 * drops: realm.ts) follows W07's LIVE neon weight (biome mix, forced or pushed: `biomesky force neon` wakes the whole
 * realm anywhere) and the camera's colour district.
 */
export class NeonSky {
  /** W07's neon sky weight at the camera 0..1 (1 = full neon night). */
  weight = 0;
  /** Camera district index (0..4, see NEON_DISTRICT_KEYS) and the distance to its border (m). */
  district = 0;
  districtEdge = 0;
  private readonly D = newNeonDistrict();

  constructor(private readonly ctx: GameContext) {}

  /** Per frame (after env's update). */
  update(): void {
    const w = this.ctx.env.sky?.weights.neon ?? 0;
    this.weight = w > 0 ? Math.min(1, w) : 0;
    const cam = this.ctx.engine.camera.position;
    const o = this.ctx.origin.offset;
    const d = neonDistrictAt(cam.x + o.x, cam.z + o.z, this.D, CONFIG.game.seed);
    this.district = d.index;
    this.districtEdge = d.edge;
  }
}
