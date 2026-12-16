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
}
