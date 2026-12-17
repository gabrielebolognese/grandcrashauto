import { defineFeatureConfig } from '../../game/features';

/** ASK-T2 · Gulliver (people under the T2-N10 size ray): CONFIG.features.gulliver (live in ?debug). */
export const GV = defineFeatureConfig('gulliver', {
  /** A person (absolute scale) at least this big gets a solid shin capsule: cars crash into it, props get kicked. */
  solidAt: 1.8,
  /** Footsteps of people (and you) this big shake the ground: dust, thud, people popped off their feet. */
  stompAt: 3,
  /** This big and the foot CRUSHES (D01 'crush' under the sole: cars cave in, props break). */
  crushAt: 4,
  /** One step = stride × scale metres walked. */
  stride: 0.72,
  /** Stomps are felt / heard within hearR × scale metres of the camera. */
  hearR: 45,
  /** D01 damage under the sole = dmgK × s², push impulse = pushK × s². */
  dmgK: 18,
  pushK: 260,
  /** People near the sole pop up at popUp + 0.25·s m/s (radius 0.8·s). */
  popUp: 2,
  /** Stomp loudness 0..2. */
  volume: 0.9,
  /** Max people with a size the feature follows (proxy bodies). */
  maxPeople: 24,
});
