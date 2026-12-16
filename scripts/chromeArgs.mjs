/**
 * Chrome flags for the Playwright-launched headless tools (smoke.mjs, timelapse.mjs).
 *
 * Two traps this file exists for:
 * 1. Windows occlusion: on an idle or locked session Chrome's native occlusion tracking can mark the headless page
 *    hidden. Then there are no compositor frames: page.screenshot() times out, and requestAnimationFrame stops (the
 *    game loop freezes unless ?agent's worker clock drives it). Fix: turn the tracker off and keep hidden/occluded
 *    pages and their timers at full speed (ASK-T2-mxpqdgpn).
 * 2. Chrome keeps only the LAST --disable-features switch, and Playwright passes its own list BEFORE ours. A bare
 *    `--disable-features=X` therefore re-enables everything Playwright switched off (PaintHolding, which it disables
 *    for screenshot reliability; TcpPortRandomizationWin, ERR_NO_BUFFER_SPACE on Windows; …). `disableFeatures()`
 *    repeats Playwright's list (playwright-core 1.65 chromiumSwitches, Chromium-relevant entries) before ours.
 *
 * public/endpoint/film.mjs launches Chrome itself (zero dependencies) and carries its own copy of the occlusion flags.
 */

/** Playwright 1.65's default --disable-features list (minus the Edge-only entries). */
export const PLAYWRIGHT_DISABLED_FEATURES = [
  'AvoidUnnecessaryBeforeUnloadCheckSync',
  'DestroyProfileOnBrowserClose',
  'HttpsUpgrades',
  'HttpsFirstBalancedModeAutoEnable',
  'LensOverlay',
  'MediaRouter',
  'PaintHolding',
  'ThirdPartyStoragePartitioning',
  'AvoidCorsURLLoaderRestartOnRedirect',
  'TcpPortRandomizationWin',
  'OptimizationHints',
  'NetworkTimeServiceQuerying',
  'AimEnabled',
  'PreconnectToSearch',
];

/** Features that let Windows hide the headless page (native occlusion → hidden page / throttled compositor). */
export const OCCLUSION_FEATURES = ['CalculateNativeWinOcclusion', 'ApplyNativeOcclusionToCompositor'];

/** Switches that keep a hidden/occluded page rendering and its timers running (Playwright passes them too today). */
export const NEVER_BACKGROUND_ARGS = [
  '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding',
  '--disable-background-timer-throttling',
];

/** ONE --disable-features switch: Playwright's defaults + the occlusion features + `extra`, deduplicated. */
export function disableFeatures(...extra) {
  return `--disable-features=${[...new Set([...PLAYWRIGHT_DISABLED_FEATURES, ...OCCLUSION_FEATURES, ...extra])].join(',')}`;
}

/** Everything a headless tool should add so a locked or sleeping Windows screen can't stall it. */
export function headlessStabilityArgs(...extraDisabledFeatures) {
  return [disableFeatures(...extraDisabledFeatures), ...NEVER_BACKGROUND_ARGS];
}
