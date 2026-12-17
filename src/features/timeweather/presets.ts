import { hasSkyPreset, registerSkyPreset, skyPreset, skyPresetIds } from '../../world/env/skyOverride';

/**
 * G10 · sky moods = W07 presets. G10 registers `bloodRed` (a tint) and, when F16 has not registered one, a minimal
 * `eclipse` (replace mode, a dead-black noon: F16 later overrides it by id with the corona / diamond ring look).
 */
registerSkyPreset({
  id: 'bloodRed',
  label: '🩸 Blood-red sky',
  mode: 'tint',
  tintStrength: 0.9,
  nightDim: 0.35,
  colors: {
    zenith: 0x3a0508,
    skyMid: 0x7a0a10,
    horizon: 0xb3121a,
    sunColor: 0xff4a2a,
    glow: 0xff3a1a,
    fog: 0x6a1a14,
    hemiSky: 0x9a2a20,
    hemiGround: 0x3a0a08,
    cloudLit: 0xd0402a,
    cloudShade: 0x40080a,
    waterDeep: 0x2a0306,
    waterMid: 0x4a0a0e,
    waterShallow: 0x7a1a1a,
  },
  numbers: { exposure: 0.9 },
  mul: { sunSize: 1.6, stars: 0.6 },
});

/** The fallback eclipse (registered at init only if nobody else has one yet). */
export function ensureEclipsePreset(): void {
  if (hasSkyPreset('eclipse')) return;
  registerSkyPreset({
    id: 'eclipse',
    label: '🌑 Eclipse',
    mode: 'replace',
    sunElevation: -9,
    colors: { zenith: 0x0b1430, skyMid: 0x18224a, horizon: 0x6a5a70, glow: 0xffc890, fog: 0x2a2c40 },
    numbers: { stars: 0.8 },
    mul: { sunIntensity: 0.05 },
  });
}

/** Preset id from a typed word: exact, case-insensitive, or an alias (blood → bloodRed). '' = none. */
export function moodId(word: string): string {
  const w = String(word ?? '').toLowerCase().trim();
  if (!w || w === 'none' || w === 'auto' || w === 'off' || w === 'clear') return '';
  const alias: Record<string, string> = { blood: 'bloodRed', red: 'bloodRed', bloodred: 'bloodRed', 'blood-red': 'bloodRed' };
  const a = alias[w] ?? w;
  if (hasSkyPreset(a)) return a;
  return skyPresetIds().find((id) => id.toLowerCase() === a.toLowerCase()) ?? skyPresetIds().find((id) => id.toLowerCase().startsWith(a)) ?? '';
}

export function moodLabel(id: string): string {
  return skyPreset(id)?.label ?? id;
}
