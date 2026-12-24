/**
 * FR-0015 · whose slow motion is it? With `autoslowmo off` the game must never slow down on its own (the video maker
 * adds slow motion in the edit), so every `holdTimeScale` owner below 1× and every `slowMo` dip counts as AUTOMATIC and
 * is ignored then, unless the player (or a command / an open menu) asked for that time scale. New features need nothing:
 * unlisted = automatic. Add your owner here only when the slow-down IS what the player asked for, or when time has to
 * stand still for the feature to work (a menu, a rewind).
 */
export const PLAYER_TIME_OWNERS: ReadonlySet<string> = new Set([
  // commands, sliders
  'agent', // `timescale 0.5`
  'physics',
  'debug',
  // bullet time (K / `bullettime`); 'slowmo.auto' is the automatic one
  'slowmo',
  'slowmo.hitstop', // SlowMo.hitStop gates itself
  // photo mode, storyboards (speeds written by the author), an on-the-edge bookmark waiting for you
  'photo',
  'photo.sweep',
  'photo.settle',
  'storyboard',
  'bookmark',
  // open menus, wheels and planning views, the 3-2-1 of a preset
  'god',
  'map',
  'become.quick',
  'weapons.wheel',
  'customizer',
  'wartable',
  'wrath.brush',
  'crowdbrush.brush',
  'trythis',
  // time travel: the world stands still while it runs backwards
  'rewind',
  'timeloops',
  // T2 hook (FR-0031-b): a replay tape plays over the frozen game (with `autoslowmo off` the game ran on underneath)
  'scenetape',
]);
