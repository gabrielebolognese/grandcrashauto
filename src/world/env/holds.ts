import type { WeatherKind } from '../../game/contracts';

/**
 * G10 · time & weather locks, the env side: owner-keyed holds on the clock and the weather (flat worlds, the god
 * menu, cutscenes…). The player's own locks stay in settings (`timeLocked`, `weather`) and always win; holds sit
 * below them, above the auto weather. Owners are plain strings ('flatworld', 'timeweather'…); re-holding replaces.
 */
export class EnvHolds {
  private readonly clock = new Set<string>();
  /** Weather holds, oldest first: the newest one wins. */
  private readonly weather: { owner: string; kind: WeatherKind }[] = [];

  holdClock(owner: string, on: boolean): void {
    if (on) this.clock.add(owner);
    else this.clock.delete(owner);
  }

  /** Any owner holds the clock. */
  get clockHeld(): boolean {
    return this.clock.size > 0;
  }

  holdWeather(owner: string, kind: WeatherKind | null): void {
    const i = this.weather.findIndex((h) => h.owner === owner);
    if (i >= 0) this.weather.splice(i, 1);
    if (kind) this.weather.push({ owner, kind });
  }

  /** The newest weather hold (null = none: auto). */
  get weatherHold(): WeatherKind | null {
    const n = this.weather.length;
    return n ? this.weather[n - 1].kind : null;
  }

  /** For status lines: "clock: flatworld · weather: clear (flatworld)". Empty when nothing is held. */
  describe(): string {
    const parts: string[] = [];
    if (this.clock.size) parts.push(`clock held by ${[...this.clock].join(', ')}`);
    const n = this.weather.length;
    if (n) parts.push(`weather ${this.weather[n - 1].kind} held by ${this.weather[n - 1].owner}`);
    return parts.join(' · ');
  }
}
