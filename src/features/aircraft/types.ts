/**
 * P07 · more aircraft: the two new player modes (Z00 PlayerModes): the Marigold airship ('airship') and the paraglider
 * ('paraglider'). Both get core's generic input block (moveX / moveY, up / down, boost, look) and the touch move stick.
 */
declare module '../../game/contracts' {
  interface PlayerModes {
    airship: true;
    paraglider: true;
  }
}

export {};
