#!/usr/bin/env node
/** Overview of the 8 terminals: node scripts/lanes/status.mjs [--watch] */
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { CTRL, LANES, LANE_NAMES, laneState, queueFile, config, readJson, refereeAlive, refereeDir } from './paths.mjs';

function show() {
  const cfg = config();
  const rows = [];
  for (const l of LANES) {
    const s = laneState(l);
    const q = existsSync(queueFile(l)) ? readFileSync(queueFile(l), 'utf8') : '';
    const c = (m) => (q.match(new RegExp(`^- \\[${m}\\]`, 'gm')) || []).length;
    const mins = s.status === 'running' && s.started ? Math.round((Date.now() - Date.parse(s.started)) / 60000) : null;
    rows.push({
      lane: l, name: LANE_NAMES[l].slice(0, 30), status: (cfg.paused || []).includes(l) ? 'PAUSED' : s.status,
      task: s.task || '', min: mins ?? '', todo: c(' '), done: c('x'), blocked: c('!'), lands: (s.lands || []).length,
    });
  }
  console.clear?.();
  console.log(`Grand Crash Auto · 8 terminals · ${new Date().toLocaleString()}${existsSync(join(CTRL, 'STOP')) ? ' · STOP file present' : ''}`);
  console.log(`model ${cfg.model} · effort ${cfg.effort} · perms ${cfg.permissionMode} · smoke slots ${cfg.smokeSlots} · freeze ${cfg.freezeAt || '—'}\n`);
  console.table(rows);
  const ref = refereeAlive();
  const rs = readJson(join(refereeDir, 'state.json'), {});
  const red = Object.entries(rs.steps ?? {}).filter(([, x]) => x.open).map(([k, x]) => `${k} (${x.open.task})`);
  console.log(`\nMerge referee: ${!cfg.referee.on ? 'off (config.json "referee": { "on": true })' : ref ? ref.doing : 'ON but not running: node scripts/lanes/referee.mjs'}`
    + `${red.length ? ` · RED: ${red.join(', ')}` : ''}${rs.reverts?.length ? ` · merges taken back: ${rs.reverts.length}` : ''}`);
  const log = join(CTRL, 'landed.log');
  if (existsSync(log)) {
    const lines = readFileSync(log, 'utf8').trim().split('\n').filter(Boolean);
    console.log(`\nLanded: ${lines.length} · latest:`);
    for (const x of lines.slice(-8).reverse()) {
      const [at, lane, id, hash, v, ...t] = x.split('\t');
      console.log(`  ${at.slice(5, 16).replace('T', ' ')}  ${lane}  ${id.padEnd(8)} ${hash}  ${v.padEnd(5)} ${t.join(' ')}`);
    }
  }
  const al = join(CTRL, 'alerts.md');
  if (existsSync(al)) {
    const open = readFileSync(al, 'utf8').split('## Handled')[0].split('\n').filter((x) => x.startsWith('- '));
    if (open.length) {
      console.log(`\nOpen alerts: ${open.length} (control/alerts.md) · latest:`);
      for (const x of open.slice(-5)) console.log('  ' + x.slice(0, 160));
    }
  }
  const lk = join(CTRL, 'locks');
  if (existsSync(lk)) {
    const held = readdirSync(lk).filter((f) => f.endsWith('.lock') && !f.startsWith('queue-') && f !== 'inbox.lock');
    if (held.length) console.log(`\nLocks: ${held.map((f) => f.replace('.lock', '') + ' (' + readFileSync(join(lk, f), 'utf8').split(' ').slice(1, 3).join(' ') + ')').join(', ')}`);
  }
}

show();
if (process.argv.includes('--watch')) setInterval(show, 20_000);
