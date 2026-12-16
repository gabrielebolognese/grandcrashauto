import type * as THREE from 'three';

/** H04 form ids, in table order (CONFIG.features.heroForms arrays are indexed by FORM_INDEX). */
export const FORM_IDS = ['base', 'gold', 'blue', 'violet'] as const;
export type FormId = (typeof FORM_IDS)[number];
export const FORM_INDEX: Record<FormId, number> = { base: 0, gold: 1, blue: 2, violet: 3 };
export const FORM_LABEL: Record<FormId, string> = { base: 'Base', gold: 'Ascend Gold', blue: 'Ascend Blue', violet: 'Ascend Violet' };

export function isForm(s: string): s is FormId {
  return (FORM_IDS as readonly string[]).includes(s);
}

/** 'idle' = holding a form (or base) · 'transform' = the cinematic toward `target` · 'down' = the 0.6 s power-down. */
export type FormPhase = 'idle' | 'transform' | 'down';

/** H04 · Ascend forms: `ctx.features.heroForms`. */
export interface HeroFormsApi {
  readonly form: FormId;
  readonly phase: FormPhase;
  /** The form the running transformation goes to (= form when idle). */
  readonly target: FormId;
  /** Seconds into the transformation / power-down (real time) and its length. */
  readonly t: number;
  readonly dur: number;
  /** Displayed aura strength (0 = none, 1 = a form, up to 1.5 at a burst). */
  readonly aura: number;
  /**
   * Go to a form: the cinematic (fast = straight to the burst, no camera / slow-mo); the current form = power down.
   * Returns a report ('error: …' when the hero is not active).
   */
  ascend(form: FormId, fast?: boolean): string;
  /** The aura burst of the current form (X / Y / 💥), no form change; during a transformation: skip to its burst. */
  burst(): string;
  /** Live sound state (audio reads it every frame). */
  readonly sound: FormSoundState;
}

/** What the transformation sound follows (src/audio/HeroFormSound.ts). */
export interface FormSoundState {
  /** 0 idle · 1 transforming · 2 powering down. */
  phase: number;
  /** 0..1 progress of the transformation. */
  k: number;
  /** Target form index (1 gold · 2 blue · 3 violet). */
  form: number;
  /** In Violet (crackle loop) and the hero is on screen. */
  violet: boolean;
  /** Aura strength 0..1.5 (the hum). */
  aura: number;
}

declare module '../../game/features' {
  interface FeatureMap {
    heroForms: HeroFormsApi;
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /**
     * H04: a form changed (`phase` 'start' = the transformation began, 'burst' = it burst out, 'down' = power-down,
     * 'burstOnly' = an X burst without a form change). position LOCAL, shared temp: copy it.
     */
    heroForm: { form: string; phase: 'start' | 'burst' | 'down' | 'burstOnly'; position: THREE.Vector3 };
  }
}

declare module '../../game/contracts' {
  interface IFx {
    /**
     * H04 (fx owner T8): the next legacy `explosion` event within r of x/z in the next 0.3 s is somebody else's
     * spectacle (a ki burst): no car fireball for it.
     */
    quietBlast?(x: number, z: number, r: number): void;
  }
}
