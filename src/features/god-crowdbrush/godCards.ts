import { hayOf, type BuildEnv, type Card } from '../god/model';

/**
 * G05 × G01 · Spawn tab → "Crowd brush" group: open the brush, one-tap scenes painted in front of you (they are
 * the same `crowd …` commands the video maker uses), and the housekeeping (undo, stand everyone up, clear).
 */
export function crowdCards(env: BuildEnv): Card[] {
  const { ctx } = env;
  const cb = ctx.features.crowdbrush;
  if (!cb) return [];
  const c = cb.count();
  const out: Card[] = [];
  const card = (id: string, rank: number, icon: string, name: string, hint: string, detail: string, cmd: string, accent: string, goLabel?: string): void => {
    const k: Card = {
      key: `spawn:crowd.${id}`,
      tab: 'spawn',
      id: `crowd.${id}`,
      group: 'Crowd brush',
      groupRank: 0.5,
      rank,
      icon,
      name,
      hint,
      detail,
      kind: 'go',
      feature: 'crowdbrush',
      hay: hayOf(name, 'crowd brush paint people', id, hint),
      accent,
      goLabel,
      command: () => cmd,
      run: () => ctx.commands.run(cmd),
    };
    out.push(k);
  };
  card(
    'brush', 1, '🖌', 'Crowd brush', 'paint people: drag on the ground',
    'Paint people anywhere: lines, blocks, circles, sprays and words read from the air. Give them something to do (stand, cheer, dance, film, march, panic, dominoes), then crash into them. Esc / DONE when finished.',
    'crowd brush open', '#ff7a6b', 'Open the brush',
  );
  card('block', 2, '🙌', 'Block of 300 cheering', 'painted in front of you', 'A neat block of 300 cheering people right in front of you, facing you. Floor it.', 'crowd here 300 cheer', '#ffe39a');
  card('march', 3, '🥁', 'Marching column of 500', 'they march away in step, then back', 'A 500-person column marching in step along your view (1.3 m/s, there and back). Drive into it from behind or turn and meet it.', 'crowd here 500 march', '#ff7a6b');
  card('domino', 4, '🁢', 'Domino row of 200', 'P / X = poke the first one', 'Two hundred people shoulder to shoulder across your view. Poke the first one (P, pad X, or bump it) and the whole row goes down with a rising clack, in slow motion.', 'crowd here 200 domino line', '#9ee0c8');
  card('word', 5, '🔤', 'Spell a word in people', 'text mode: type, then click', 'Opens the brush in text mode: type a word (up to 12 letters, <3 = a heart), click to stamp it, or drag to size it. Read it from the air, then land a jumbo on it.', 'crowd brush open text', '#b8a6e8', 'Open in text mode');
  card('panic', 6, '😱', 'Panic ring', 'running in circles', 'A ring of 120 people running in panicked circles. They never stop.', 'crowd here 120 panic circle', '#ffb38a');
  card('dance', 7, '💃', 'Dance floor', 'a disc of 200 dancers', 'A packed disc of 200 dancers in front of you.', 'crowd here 200 dance circle fill', '#f39ac2');
  card('film', 8, '📱', 'Paparazzi ring', 'a ring filming you', 'Ninety people in a ring around the spot in front of you, all filming it (their screens glow at night).', 'crowd here 90 film circle', '#8fd0ec');
  if (c.painted > 0) {
    card('poke', 20, '👉', 'Poke the dominoes', 'the newest domino row', 'Pushes the first standing domino of your newest domino row.', 'crowd poke', '#9ee0c8');
    card('restore', 21, '↺', 'Everyone back in place', `${c.down} down · ${c.standing} standing`, 'Every painted stroke rebuilt where you painted it: dominoes stand up again, marchers restart.', 'crowd restore', '#5cc8d6');
    card('undo', 22, '↶', 'Undo the last stroke', `${c.strokes} strokes`, 'Removes your last stroke (Ctrl+Z in the brush).', 'crowd undo', '#bfe0ff');
    card('clear', 23, '🧹', 'Clear painted crowds', `${c.painted} / ${c.cap} painted`, 'Removes every painted person (Reset never does: they are content).', 'crowd clear', '#ff7a6b', 'Clear all');
  }
  return out;
}
