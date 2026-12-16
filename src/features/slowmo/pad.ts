/** F08 slow-mo: raw gamepad helpers (standard mapping) for the pad speed sheet, the freeze chord and haptics. */

/** The first connected gamepad (null when none). */
export const firstPad = (): Gamepad | null => {
  const pads = navigator.getGamepads?.() ?? [];
  for (const g of pads) if (g && g.connected) return g;
  return null;
};

/** Raw value of a standard-mapping pad button on the first connected pad (0 when none). */
export const padValue = (i: number): number => firstPad()?.buttons[i]?.value ?? 0;

interface Rumbler {
  playEffect?(type: string, params: Record<string, number>): Promise<unknown>;
}

const unit = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);

/** Dual-rumble on the first connected pad (Chrome / Edge `vibrationActuator`; silently nothing elsewhere). */
export const rumble = (ms: number, strong: number, weak: number): void => {
  const act = (firstPad() as unknown as { vibrationActuator?: Rumbler | null } | null)?.vibrationActuator;
  if (!act?.playEffect) return;
  try {
    act.playEffect('dual-rumble', { startDelay: 0, duration: ms, strongMagnitude: unit(strong), weakMagnitude: unit(weak) }).catch(() => undefined);
  } catch {
    /* unsupported */
  }
};
