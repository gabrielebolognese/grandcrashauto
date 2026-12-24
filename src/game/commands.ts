/**
 * Z00 · The command language (gca.do) as a core service: `ctx.commands` is ALWAYS present, also without ?agent, so the
 * Codex TRY IT, G14 bookmarks and Z12's attract mode can use the whole language (fly, gas, split, wait, spawn…).
 * It is the Agent (src/agent) — headless without ?agent (no panel, no key latching, no forecast, no window.gca).
 * Registered commands (registry.registerAgentCommand) are part of the same language. Owner: T1.
 */
export interface ICommands {
  /** Run a script: "a; b; wait 2; c" (";" or new lines separate, "wait N" delays what follows by N s of game time).
   * Returns one report line per command ("error: …" on failures). */
  run(script: string): string;
  /** Run ONE command now (no wait). */
  exec(cmd: string): string;
  /** A built-in or registered command of this name (or alias) exists. */
  has(name: string): boolean;
  /**
   * T2 hook (FR-0031-b): the queue's clock moves on by dt seconds although game time stands still, and what is due
   * runs. For a feature that stops time to show something that plays in real time (a replay tape): without it
   * "tape play; wait 6; tape stop" would never reach its `tape stop`.
   */
  advance?(dt: number): void;
  /**
   * The point the autopilot is homing on (`target <place>`, `fly <type> target <place>`), null when nothing is homing
   * (no plane flying, crashed, `target off`). The live object, no allocation per read: read it, don't keep or mutate it.
   * Public API (ASK-T2-mxpsobl1): F03's director reads it for its anticipation shot, keep the name.
   */
  readonly homingTarget: Readonly<HomingTarget> | null;
  /**
   * Resolve a target phrase the way `target` / `fly … target` do: concert · stage · crowd · city · a map place
   * (downtown, beach, airport, park…) · any registered place id or name (`places` lists them) · a tower · "X Z"
   * (absolute). Null when nothing matches. Public API (ASK-T2-mxpsobl1): F03's director uses it, keep the name.
   */
  findTarget(words: readonly string[]): CommandTarget | null;
  /**
   * The height to aim at near ABSOLUTE (ax, az): the towers' aimAt first, then every registerAimProvider in order;
   * null = nothing there (aim at the ground). What `target` / `fly … target` and F03's director use (ASK-T4-mxpvz9dg).
   */
  aimAt(ax: number, az: number): number | null;
}

/** A resolved target: x / z ABSOLUTE (local = x − ctx.origin.offset.x, z − ctx.origin.offset.z) + display name. */
export interface CommandTarget {
  x: number;
  z: number;
  name: string;
  /** T5 hook (S12): a MOVING target (the rocket): the live ABSOLUTE aim point (y = height), re-read every autopilot
   *  step while a plane homes on it (null = keep the last point). */
  track?(): { x: number; y: number; z: number } | null;
}

/** The autopilot's aim point: x / z ABSOLUTE, y = height of the aim point (tower top or ground; Y never shifts). */
export interface HomingTarget extends CommandTarget {
  y: number;
}
