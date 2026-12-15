#!/usr/bin/env node
/**
 * Machine-wide semaphore for heavy commands (typecheck, build): 8 terminals share one laptop.
 *   node scripts/lanes/slot.mjs <command> [args…]
 * At most HEAVY_SLOTS (default 2) run at once; the others wait. Lock files live in the OS temp dir and carry the owner
 * PID, so locks of killed processes are reclaimed. On CI / Netlify there is no contention: it just runs.
 */
import { spawn } from 'node:child_process';
import { openSync, writeSync, closeSync, unlinkSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const argv = process.argv.slice(2);
if (!argv.length) {
  console.error('usage: node scripts/lanes/slot.mjs <command> [args…]');
  process.exit(2);
}
const SLOTS = Math.max(1, Number(process.env.HEAVY_SLOTS || 2));
const skip = process.env.CI || process.env.NETLIFY || process.env.GCA_NO_SLOT;

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

async function acquire() {
  let warned = false;
  for (;;) {
    for (let i = 0; i < SLOTS; i++) {
      const p = join(tmpdir(), `crashgame-heavy-slot-${i}.lock`);
      try {
        const fd = openSync(p, 'wx');
        writeSync(fd, `${process.pid} ${argv.join(' ')}`);
        closeSync(fd);
        return p;
      } catch {
        let pid = 0;
        try {
          pid = Number(readFileSync(p, 'utf8').split(' ')[0]);
        } catch {}
        if (!pid || !pidAlive(pid)) {
          try {
            unlinkSync(p);
          } catch {}
          i--; // retry this slot
        }
      }
    }
    if (!warned) {
      console.error(`[slot] ${SLOTS} heavy jobs already running machine-wide: waiting…`);
      warned = true;
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
}

const lock = skip ? null : await acquire();
const release = () => {
  if (!lock) return;
  try {
    unlinkSync(lock);
  } catch {}
};
const child = spawn(argv[0], argv.slice(1), { stdio: 'inherit', shell: process.platform === 'win32' });
for (const sig of ['SIGINT', 'SIGTERM', 'SIGBREAK']) {
  process.on(sig, () => {
    child.kill();
    release();
    process.exit(130);
  });
}
child.on('exit', (code) => {
  release();
  process.exit(code ?? 1);
});
