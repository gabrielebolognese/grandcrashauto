#!/usr/bin/env node
/**
 * FR-0030 · the film kit: a static build of the game in ONE zip, to film anywhere with no dev server and no internet
 * (a cloud GPU, another machine). docs/FILMING.md §2l.
 *
 *   node scripts/film-pack.mjs                 npm run build, then zip dist/ → film/gca-film-kit.zip
 *   node scripts/film-pack.mjs --no-build      zip the dist/ that is there
 *   node scripts/film-pack.mjs --out <file.zip> --dist <folder>
 *
 * The zip IS the build (index.html at its root), so it carries the recorder (endpoint/film.mjs), the cloud setup
 * script (endpoint/film-cloud-setup.sh), the endpoint page (endpoint.md) and a README-FILM.txt. The recorder films
 * straight from the zip, or from the folder it unpacks to:
 *   node film.mjs --serve gca-film-kit.zip --vertical --scene-file crash.scene
 * Zero dependencies (the zip is written here: stored / deflated entries, Unix modes so the .sh stays executable).
 * Last stdout line: {"ok", "zip", "bytes", "files", "endpointVersion"}.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateRawSync } from 'node:zlib';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const opt = (n, d) => {
  const i = args.indexOf('--' + n);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : d;
};
const dist = resolve(root, opt('dist', 'dist'));
const out = resolve(root, opt('out', join('film', 'gca-film-kit.zip')));
const stop = (msg) => {
  console.error('[film-pack] ' + msg);
  console.log(JSON.stringify({ ok: false, error: msg }));
  process.exit(1);
};

if (!args.includes('--no-build')) {
  console.error('[film-pack] npm run build …');
  const r = spawnSync('npm', ['run', 'build'], { cwd: root, stdio: ['ignore', 'inherit', 'inherit'], shell: true });
  if (r.status !== 0) stop('the build failed');
}
for (const f of ['index.html', 'endpoint.md', 'endpoint/film.mjs', 'endpoint/film-cloud-setup.sh']) {
  if (!existsSync(join(dist, f))) stop(`${join(dist, f)} is missing: run without --no-build`);
}
const version = Number(/^Endpoint version:\s*(\d+)/m.exec(readFileSync(join(dist, 'endpoint.md'), 'utf8'))?.[1] ?? 0);

const README = `GRAND CRASH AUTO · film kit (game endpoint v${version})

This folder (or zip) is a complete static build of the game plus its recorder. Nothing else to download but
Chrome, ffmpeg and Node 22+.

ON A CLOUD GPU (Kaggle T4, Google Colab T4 / L4: Ubuntu, NVIDIA, no display)
  1. unpack:   python3 -m zipfile -e gca-film-kit.zip kit        (Kaggle unpacks an uploaded zip by itself)
  2. set up:   bash kit/endpoint/film-cloud-setup.sh
               Installs Chrome, ffmpeg, fonts and Node 22 when they are missing, tells the Vulkan / EGL loaders where the
               NVIDIA driver is, and ends with the GPU check. Exit 0 and "READY" = the browser draws on the GPU.
  3. film:     gca-film --serve kit --vertical --fps 30 --fast-preroll --strict --seed 7 --no-open \\
                        --out-dir takes --batch s1.scene s2.scene
  If step 2 ends with NOT READY, send its whole output back to the game's builder.

ON ANY MACHINE WITH A GPU (Windows, macOS, Linux desktop)
  node endpoint/film.mjs --gpu-check
  node endpoint/film.mjs --serve . --vertical --scene "night; fly jumbo agl 9 speed 140; wait 3.5; pitch up 1.6; wait 1.6; split"
  (or from the zip, without unpacking it:  node film.mjs --serve gca-film-kit.zip …)

Every run prints the WebGL renderer first and stops (exit 1) when the browser would draw in software.
Commands and scenes: endpoint.md in this folder. Options: node endpoint/film.mjs --help
`;

// ── the files ──
const entries = [];
const walk = (dir, rel) => {
  for (const name of readdirSync(dir).sort()) {
    const file = join(dir, name);
    const r = rel ? `${rel}/${name}` : name;
    if (statSync(file).isDirectory()) walk(file, r);
    else if (!name.endsWith('.map')) entries.push({ name: r, data: readFileSync(file) });
  }
};
walk(dist, '');
entries.push({ name: 'README-FILM.txt', data: Buffer.from(README) });
for (const e of entries) {
  if (!e.name.endsWith('.sh')) continue;
  // a shell script must reach Linux with LF line ends, whatever the checkout made of it
  e.data = Buffer.from(e.data.toString('utf8').replace(/\r\n/g, '\n'));
  e.exec = true;
}

// ── the zip ──
const STORED = /\.(png|jpe?g|webp|gif|woff2?|mp3|ogg|mp4|webm|zip|gz|br)$/i;
const now = new Date();
const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
const dosDate = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
const parts = [];
const central = [];
let offset = 0;
for (const e of entries) {
  const name = Buffer.from(e.name, 'utf8');
  let body = e.data;
  let method = 0;
  if (!STORED.test(e.name) && body.length > 64) {
    const z = deflateRawSync(body, { level: 9 });
    if (z.length < body.length) {
      body = z;
      method = 8;
    }
  }
  const crc = crc32(e.data) >>> 0;
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4); // version needed
  local.writeUInt16LE(0x0800, 6); // names are UTF-8
  local.writeUInt16LE(method, 8);
  local.writeUInt16LE(dosTime, 10);
  local.writeUInt16LE(dosDate, 12);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(body.length, 18);
  local.writeUInt32LE(e.data.length, 22);
  local.writeUInt16LE(name.length, 26);
  const head = Buffer.alloc(46);
  head.writeUInt32LE(0x02014b50, 0);
  head.writeUInt16LE((3 << 8) | 20, 4); // made on Unix: the external attributes are a file mode
  head.writeUInt16LE(20, 6);
  head.writeUInt16LE(0x0800, 8);
  head.writeUInt16LE(method, 10);
  head.writeUInt16LE(dosTime, 12);
  head.writeUInt16LE(dosDate, 14);
  head.writeUInt32LE(crc, 16);
  head.writeUInt32LE(body.length, 20);
  head.writeUInt32LE(e.data.length, 24);
  head.writeUInt16LE(name.length, 28);
  head.writeUInt32LE(((e.exec ? 0o100755 : 0o100644) << 16) >>> 0, 38);
  head.writeUInt32LE(offset, 42);
  parts.push(local, name, body);
  central.push(head, name);
  offset += 30 + name.length + body.length;
}
const cd = Buffer.concat(central);
if (entries.length > 0xfffe || offset + cd.length > 0xfffffffe) stop('the build is too big for a plain zip');
const end = Buffer.alloc(22);
end.writeUInt32LE(0x06054b50, 0);
end.writeUInt16LE(entries.length, 8);
end.writeUInt16LE(entries.length, 10);
end.writeUInt32LE(cd.length, 12);
end.writeUInt32LE(offset, 16);
mkdirSync(dirname(out), { recursive: true });
const zip = Buffer.concat([...parts, cd, end]);
writeFileSync(out, zip);

const mb = (zip.length / 1e6).toFixed(1);
console.error(`[film-pack] ${out} · ${mb} MB · ${entries.length} files · game endpoint v${version}`);
console.error('[film-pack] film from it:   node public/endpoint/film.mjs --serve ' + out + ' --vertical --scene-file <scene>');
console.error('[film-pack] on a cloud GPU: unpack it, "bash <kit>/endpoint/film-cloud-setup.sh", then "gca-film --serve <kit> …" (docs/FILMING.md §2l)');
console.log(JSON.stringify({ ok: true, zip: out, bytes: zip.length, files: entries.length, endpointVersion: version }));
