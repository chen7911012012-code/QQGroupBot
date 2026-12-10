// QQ Star Bot setup builder: compile C# sources, assemble payload, write zip,
// append payload to the setup stub.  Pure Node, no external zip/git tools.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(ROOT, 'src');
const BUILD = path.join(ROOT, 'build');
const DIST = path.join(ROOT, 'dist');
const PAYLOAD = path.join(BUILD, 'payload');
const CSC = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe';
const APP_SRC = 'C:\\Users\\Administrator\\Desktop\\deepseek\\qqstarbot-app';
const VERSION = JSON.parse(fs.readFileSync(path.join(APP_SRC, 'package.json'), 'utf8')).version || '1.0.0';
const OUT_NAME = `QQGroupBot-Setup-${VERSION}.exe`;
const MAGIC = Buffer.from('QQSTARPAYLOAD1', 'ascii');

const log = (...a) => console.log('[build]', ...a);
const fail = (msg) => { console.error('[build] ERROR', msg); process.exit(1); };

// ---------------------------------------------------------------- utils ----
function rmrf(p) {
  if (!fs.existsSync(p)) return;
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      fs.rmSync(p, { recursive: true, force: true });
      return;
    } catch (e) {
      if (attempt === 9) throw e;
      log(`retry rm ${path.basename(p)} (${e.code})`);
      spawnSync(process.execPath, ['-e', 'setTimeout(()=>{},600)']);
    }
  }
}
function mkdirp(p) { fs.mkdirSync(p, { recursive: true }); }

function ensureBom(file) {
  const buf = fs.readFileSync(file);
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return false;
  fs.writeFileSync(file, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), buf]));
  return true;
}

function walk(dir, base = dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      out.push({ full, rel: path.relative(base, full).split(path.sep).join('/') + '/', dir: true });
      walk(full, base, out);
    } else if (ent.isFile()) {
      out.push({ full, rel: path.relative(base, full).split(path.sep).join('/'), dir: false });
    }
  }
  return out;
}

function copyTree(srcDir, dstDir) {
  let n = 0;
  for (const e of walk(srcDir)) {
    const dst = path.join(dstDir, e.rel.replace(/\/$/, ''));
    if (e.dir) { mkdirp(dst); continue; }
    mkdirp(path.dirname(dst));
    fs.copyFileSync(e.full, dst);
    n++;
  }
  return n;
}

// ------------------------------------------------------------- compiler ----
function csc(outFile, srcFile, kind, extraRefs = []) {
  const refs = [
    '/r:System.dll',
    '/r:System.Core.dll',
    '/r:System.Windows.Forms.dll',
    '/r:System.Drawing.dll',
    '/r:System.IO.Compression.dll',
    '/r:System.IO.Compression.FileSystem.dll',
    ...extraRefs,
  ];
  const args = [
    '/nologo', '/utf8output', '/codepage:65001', '/optimize+',
    `/target:${kind}`, '/platform:anycpu', '/warn:4',
    `/out:${outFile}`,
    ...refs,
    srcFile,
  ];
  log(`csc ${kind} -> ${path.basename(outFile)}`);
  const r = spawnSync(CSC, args, { encoding: 'utf8', windowsHide: true });
  const out = `${r.stdout || ''}${r.stderr || ''}`.trim();
  if (out) for (const line of out.split(/\r?\n/)) if (line.trim()) console.log('   ' + line.trim());
  if (r.status !== 0) fail(`csc failed for ${srcFile} (exit ${r.status})`);
}

// ------------------------------------------------------------------ zip ----
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function dosTime(d = new Date()) {
  const time = ((d.getHours() & 0x1f) << 11) | ((d.getMinutes() & 0x3f) << 5) | ((d.getSeconds() / 2) & 0x1f);
  const date = (((d.getFullYear() - 1980) & 0x7f) << 9) | (((d.getMonth() + 1) & 0x0f) << 5) | (d.getDate() & 0x1f);
  return { time, date };
}

function buildZip(entries, outFile) {
  const chunks = [];
  const central = [];
  let offset = 0;
  const { time, date } = dosTime();
  let compressedTotal = 0;
  let rawTotal = 0;

  for (const e of entries) {
    const nameBuf = Buffer.from(e.rel, 'utf8');
    let raw = Buffer.alloc(0);
    let data = Buffer.alloc(0);
    let method = 0; // store
    if (!e.dir) {
      raw = fs.readFileSync(e.full);
      const deflated = zlib.deflateRawSync(raw, { level: 9 });
      if (deflated.length < raw.length) { data = deflated; method = 8; }
      else data = raw;
    }
    const crc = e.dir ? 0 : crc32(raw);
    rawTotal += raw.length;
    compressedTotal += data.length;

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);           // version needed
    lh.writeUInt16LE(0x0800, 6);       // flags: UTF-8 names
    lh.writeUInt16LE(method, 8);
    lh.writeUInt16LE(time, 10);
    lh.writeUInt16LE(date, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(data.length, 18);
    lh.writeUInt32LE(raw.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    lh.writeUInt16LE(0, 28);
    chunks.push(lh, nameBuf, data);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);           // version made by
    ch.writeUInt16LE(20, 6);           // version needed
    ch.writeUInt16LE(0x0800, 8);
    ch.writeUInt16LE(method, 10);
    ch.writeUInt16LE(time, 12);
    ch.writeUInt16LE(date, 14);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(data.length, 20);
    ch.writeUInt32LE(raw.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt16LE(0, 30);
    ch.writeUInt16LE(0, 32);
    ch.writeUInt16LE(0, 34);
    ch.writeUInt16LE(0, 36);
    ch.writeUInt32LE(e.dir ? 0x10 : 0, 38); // external attrs: dir bit
    ch.writeUInt32LE(offset, 42);
    central.push(ch, nameBuf);

    offset += lh.length + nameBuf.length + data.length;
  }

  const centralBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  const zip = Buffer.concat([...chunks, centralBuf, eocd]);
  fs.writeFileSync(outFile, zip);
  log(`zip: ${entries.length} entries, raw ${(rawTotal / 1048576).toFixed(1)} MB -> ${(zip.length / 1048576).toFixed(1)} MB (${compressedTotal})`);
  return zip.length;
}

// ----------------------------------------------------------------- main ----
rmrf(BUILD);
rmrf(path.join(ROOT, 'dist', OUT_NAME));
mkdirp(BUILD);
mkdirp(DIST);
mkdirp(PAYLOAD);

for (const f of fs.readdirSync(SRC)) if (f.endsWith('.cs')) {
  if (ensureBom(path.join(SRC, f))) log(`added UTF-8 BOM to src/${f}`);
}

// 1. launcher.exe
const launcherExe = path.join(BUILD, 'launcher.exe');
csc(launcherExe, path.join(SRC, 'Launcher.cs'), 'winexe');

// 2. payload tree
log('assembling payload/');
const nodeExe = process.execPath;
log(`node runtime: ${nodeExe} (${(fs.statSync(nodeExe).size / 1048576).toFixed(1)} MB)`);
mkdirp(path.join(PAYLOAD, 'node'));
fs.copyFileSync(nodeExe, path.join(PAYLOAD, 'node', 'node.exe'));

if (fs.existsSync(APP_SRC)) {
  const n = copyTree(APP_SRC, path.join(PAYLOAD, 'app'));
  log(`app/: copied ${n} files from ${APP_SRC}`);
} else {
  log(`app/: ${APP_SRC} not found, skipped (payload has no app/ this build)`);
}
fs.copyFileSync(launcherExe, path.join(PAYLOAD, 'launcher.exe'));

// 3. payload.zip
const payloadZip = path.join(BUILD, 'payload.zip');
const entries = walk(PAYLOAD).sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
buildZip(entries, payloadZip);

// 4. setup stub
const setupExe = path.join(BUILD, 'setup-stub.exe');
csc(setupExe, path.join(SRC, 'Setup.cs'), 'winexe');

// 5. dist exe: stub + zip + magic footer + int64 payload offset
const stub = fs.readFileSync(setupExe);
const zip = fs.readFileSync(payloadZip);
const footer = Buffer.alloc(MAGIC.length + 8);
MAGIC.copy(footer, 0);
footer.writeBigInt64LE(BigInt(stub.length), MAGIC.length);

const outFile = path.join(DIST, OUT_NAME);
fs.writeFileSync(outFile, Buffer.concat([stub, zip, footer]));

const size = fs.statSync(outFile).size;
log('');
log(`product : ${outFile}`);
log(`size    : ${size} bytes (${(size / 1048576).toFixed(2)} MB)`);
log(`stub    : ${stub.length} bytes, payload zip ${(zip.length / 1048576).toFixed(2)} MB at offset ${stub.length}`);
log(`rebuild : node build.mjs`);
