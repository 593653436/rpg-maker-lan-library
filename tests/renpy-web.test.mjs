import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';
import { PNG } from 'pngjs';
import { loadRpaArchive, lookupRpaEntry, readRpaEntryBuffer, readRpaEntryHead } from '../renpy-rpa.mjs';
import { buildKrkrHttpsRedirect } from '../krkr-security.mjs';
import { readImageDimsQuick, hasObfuscatedDllHook, stripObfuscatedDllHook } from '../renpy-adapter.mjs';

const project = path.dirname(path.dirname(new URL(import.meta.url).pathname.replace(/^\/(?:[A-Za-z]:)/, m => m.slice(1))));
const write = async (file, content) => { await fsp.mkdir(path.dirname(file), { recursive: true }); await fsp.writeFile(file, content); };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function waitFor(url) {
  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(url); if (r.status < 500) return; } catch {}
    await sleep(100);
  }
  throw new Error('server did not start');
}
function rawRequest(urlStr, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get(urlStr, { headers }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
  });
}
function makePng(w, h) {
  const png = new PNG({ width: w, height: h });
  for (let i = 0; i < png.data.length; i += 4) {
    png.data[i] = 120; png.data[i + 1] = 180; png.data[i + 2] = 220; png.data[i + 3] = 255;
  }
  return PNG.sync.write(png);
}

// Build a standards-compliant RPA-3.0 archive using pickle protocol 4
function encodePickleStr(s) {
  const b = Buffer.from(s, 'utf8');
  if (b.length < 256) return Buffer.concat([Buffer.from([0x8c, b.length]), b]);
  const h = Buffer.alloc(5); h[0] = 0x58; h.writeUInt32LE(b.length, 1);
  return Buffer.concat([h, b]);
}
function encodePickleBytes(b) {
  if (b.length < 256) return Buffer.concat([Buffer.from([0x43, b.length]), b]);
  const h = Buffer.alloc(5); h[0] = 0x42; h.writeUInt32LE(b.length, 1);
  return Buffer.concat([h, b]);
}
function encodePickleInt(n) {
  const b = Buffer.alloc(5); b[0] = 0x4a; b.writeInt32LE(n, 1);
  return b;
}
function buildRpa3(entries, key = 0x12345678) {
  // Header: "RPA-3.0 <16hex> <8hex>\n" (34 bytes)
  const headerLen = 34;
  const payloads = [];
  let offset = headerLen;
  const pickleParts = [Buffer.from([0x80, 0x04, 0x7d, 0x28])]; // PROTO 4, EMPTY_DICT, MARK
  for (const [name, raw, prefix = Buffer.alloc(0)] of entries) {
    const body = Buffer.isBuffer(raw) ? raw : Buffer.from(raw, 'utf8');
    const bodyWithoutPrefix = body.subarray(prefix.length);
    payloads.push(bodyWithoutPrefix);
    pickleParts.push(encodePickleStr(name));
    pickleParts.push(Buffer.from([0x5d])); // EMPTY_LIST
    pickleParts.push(encodePickleInt((offset ^ key) | 0));
    pickleParts.push(encodePickleInt((bodyWithoutPrefix.length ^ key) | 0));
    pickleParts.push(encodePickleBytes(prefix));
    pickleParts.push(Buffer.from([0x87, 0x61])); // TUPLE3, APPEND
    offset += bodyWithoutPrefix.length;
  }
  pickleParts.push(Buffer.from([0x75, 0x2e])); // SETITEMS, STOP
  const compIndex = zlib.deflateSync(Buffer.concat(pickleParts));
  const header = Buffer.from(`RPA-3.0 ${offset.toString(16).padStart(16, '0')} ${key.toString(16).padStart(8, '0')}\n`, 'ascii');
  assert.equal(header.length, headerLen);
  return Buffer.concat([header, ...payloads, compIndex]);
}

// Minimal PKZIP central directory parser to inspect generated game.zip entries
function listZipEntries(zipBuf) {
  let eocd = -1;
  for (let i = zipBuf.length - 22; i >= Math.max(0, zipBuf.length - 65557); i--) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  assert.ok(eocd >= 0, 'valid ZIP EOCD');
  const count = zipBuf.readUInt16LE(eocd + 10);
  const cdOffset = zipBuf.readUInt32LE(eocd + 16);
  const map = new Map();
  let pos = cdOffset;
  for (let i = 0; i < count; i++) {
    assert.equal(zipBuf.readUInt32LE(pos), 0x02014b50);
    const method = zipBuf.readUInt16LE(pos + 10);
    const compLen = zipBuf.readUInt32LE(pos + 20);
    const nameLen = zipBuf.readUInt16LE(pos + 28);
    const extraLen = zipBuf.readUInt16LE(pos + 30);
    const commentLen = zipBuf.readUInt16LE(pos + 32);
    const lfhOff = zipBuf.readUInt32LE(pos + 42);
    const name = zipBuf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    const lfhNameLen = zipBuf.readUInt16LE(lfhOff + 26);
    const lfhExtraLen = zipBuf.readUInt16LE(lfhOff + 28);
    const dataStart = lfhOff + 30 + lfhNameLen + lfhExtraLen;
    const rawComp = zipBuf.subarray(dataStart, dataStart + compLen);
    const data = method === 8 ? zlib.inflateRawSync(rawComp) : rawComp;
    map.set(name, data);
    pos += 46 + nameLen + extraLen + commentLen;
  }
  return map;
}

test('RPA-3.0 zero-unpack reader handles obfuscation, prefix bytes & quick dims', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'mist-rpa-unit-'));
  try {
    const png = makePng(64, 48);
    const rpaBuf = buildRpa3([
      ['images/sample.png', png, png.subarray(0, 8)],
      ['scripts/hello.rpyc', Buffer.from('RENPY RPC2 synthetic')],
    ], 0x23456789);
    const rpaFile = path.join(root, 'archive.rpa');
    await fsp.writeFile(rpaFile, rpaBuf);

    const arc = await loadRpaArchive(rpaFile);
    assert.equal(arc.version, 'RPA-3.0');
    assert.equal(arc.entries.size, 2);

    const imgEntry = lookupRpaEntry(arc, 'IMAGES/sample.png');
    assert.ok(imgEntry);
    assert.equal(imgEntry.prefix.length, 8);
    assert.equal(imgEntry.size, png.length);

    const head = await readRpaEntryHead(imgEntry, 32);
    assert.deepEqual(readImageDimsQuick(head), [64, 48]);
    const full = await readRpaEntryBuffer(imgEntry);
    assert.equal(Buffer.compare(full, png), 0);
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test('RenPy DLL hook detection/stripping & HTTPS redirect rules', () => {
  const fakeB64 = 'A'.repeat(240);
  const gui = `define gui.text_size = 24\ninit python:\n    exec(__import__("base64").b64decode('${fakeB64}'))\n`;
  assert.equal(hasObfuscatedDllHook(gui), true);
  const stripped = stripObfuscatedDllHook(gui);
  assert.equal(hasObfuscatedDllHook(stripped), false);
  assert.match(stripped, /define gui\.text_size = 24/);

  const red = buildKrkrHttpsRedirect({
    encrypted: false,
    url: new URL('http://10.0.0.2:8787/renpy-games/abc-123/'),
    httpsConfig: { enabled: true, publicHost: '10.0.0.2', port: 8788 },
    isKrkrGame: (id) => id === 'abc-123',
  });
  assert.equal(red, 'https://10.0.0.2:8788/renpy-games/abc-123/');
});

test('RenPy 8.x end-to-end: import, covers, lightweight game.zip, RPA streaming, DLL overlay & save bridge', { timeout: 30000 }, async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'mist-renpy-e2e-'));
  const port = 18895;
  const gamesDir = path.join(root, 'games');
  const dataDir = path.join(root, 'data');
  const gameDir = path.join(gamesDir, 'DemoRenpyVN');

  const menuPng = makePng(128, 72);
  const cgPng = makePng(320, 180);
  const rpaPng = makePng(240, 135);
  const webmBytes = Buffer.from('WEBM-SYNTHETIC-VIDEO-STREAM-0123456789ABCDEF');
  const fakeB64 = Buffer.from('print("native dll hook")\n'.repeat(12)).toString('base64');

  const rpaBuf = buildRpa3([
    ['images/rpa_cg.png', rpaPng, rpaPng.subarray(0, 6)],
    ['scripts/extra.rpyc', Buffer.from('RENPY RPC2 from-rpa')],
  ], 0x11223344);

  await Promise.all([
    // Shared minimal Ren'Py engine + web runtime stubs
    write(path.join(dataDir, 'renpy-runtime', 'engine', 'main.py'), '# renpy main.py\n'),
    write(path.join(dataDir, 'renpy-runtime', 'engine', 'renpy', '__init__.py'), '# renpy init\n'),
    write(path.join(dataDir, 'renpy-runtime', 'web', 'renpy-pre.js'), '// pre\n'),
    write(path.join(dataDir, 'renpy-runtime', 'web', 'renpy.js'), '// js\n'),
    write(path.join(dataDir, 'renpy-runtime', 'web', 'cjk-font.ttf'), Buffer.alloc(2048, 0x41)),
    // Phase 2B pure-Python overlay matched by folder name
    write(path.join(dataDir, 'renpy-overlays', 'by-name', 'DemoRenpyVN', 'game', '00_mist_zh_translate.rpy'), '# zh hook\n'),
    write(path.join(dataDir, 'renpy-overlays', 'by-name', 'DemoRenpyVN', 'game', 'mist_zh_dict.json'), '{"exact":{"Start":"开始"},"fuzzy":{}}'),
    // Synthetic Ren'Py game on "NAS"
    write(path.join(gameDir, 'renpy', 'vc_version.py'), "version = '8.5.0.25111603'\n"),
    write(path.join(gameDir, 'game', 'options.rpy'), 'define config.name = _("Demo RenPy VN")\ndefine config.save_directory = "DemoRenPy-123"\n'),
    write(path.join(gameDir, 'game', 'gui.rpy'), `define gui.text_size = 24\ninit python:\n    exec(__import__("base64").b64decode('${fakeB64}'))\n`),
    write(path.join(gameDir, 'game', 'gui.rpyc'), Buffer.from('STALE-COMPILED-HOOK')),
    write(path.join(gameDir, 'game', 'script.rpyc'), Buffer.from('RENPY RPC2 main')),
    write(path.join(gameDir, 'game', 'cache', 'windows', 'x86_64', 'translation.dll'), Buffer.from('MZ-FAKE-DLL')),
    write(path.join(gameDir, 'game', 'cache', 'secret.dat'), Buffer.from('SECRET-DAT')),
    write(path.join(gameDir, 'game', 'gui', 'main_menu.png'), menuPng),
    write(path.join(gameDir, 'game', 'images', 'cg01.png'), cgPng),
    write(path.join(gameDir, 'game', 'videos', 'op.webm'), webmBytes),
    write(path.join(gameDir, 'game', 'audio', 'bgm', 'theme.mp3'), Buffer.from('ID3-SYNTH-MP3')),
    write(path.join(gameDir, 'game', 'archive.rpa'), rpaBuf),
    write(path.join(gameDir, 'game', 'saves', 'persistent'), Buffer.from('NAS-PERSISTENT-V1')),
    write(path.join(gameDir, 'game', 'saves', '1-1-LT1.save'), Buffer.from('NAS-SLOT-1')),
  ]);

  const password = 'renpy-test-password';
  const salt = crypto.randomBytes(16).toString('hex');
  const guestSalt = crypto.randomBytes(16).toString('hex');
  const cfgFile = path.join(root, 'config.json');
  await write(cfgFile, JSON.stringify({
    host: '127.0.0.1',
    port,
    sourceRoot: gamesDir,
    recollectionRoot: path.join(root, 'recollections'),
    libraryDir: path.join(root, 'library'),
    dataDir,
    siteTitle: 'RenPy Test Cabinet',
    auth: {
      adminUsername: 'admin',
      adminPasswordSalt: salt,
      adminPasswordHash: crypto.scryptSync(password, salt, 64).toString('hex'),
      sessionSecret: crypto.randomBytes(32).toString('hex'),
    },
  }));
  await write(path.join(dataDir, 'settings.json'), JSON.stringify({
    version: 1,
    guestAccess: { passwordSalt: guestSalt, passwordHash: crypto.scryptSync('guest', guestSalt, 64).toString('hex'), sessionVersion: 1 },
  }));

  const proc = spawn(process.execPath, [path.join(project, 'server.mjs')], {
    cwd: project,
    env: { ...process.env, RPG_CONFIG: cfgFile },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  proc.stdout.on('data', d => { logs += d; });
  proc.stderr.on('data', d => { logs += d; });

  try {
    const base = `http://127.0.0.1:${port}`;
    await waitFor(`${base}/login.html`);

    const loginAdmin = await fetch(`${base}/api/auth/login`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password }),
    });
    assert.equal(loginAdmin.status, 200, logs);
    const adminCookie = loginAdmin.headers.get('set-cookie').split(';')[0];
    const adminHeaders = { cookie: adminCookie, 'content-type': 'application/json' };

    const loginGuest = await fetch(`${base}/api/auth/guest`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'guest' }),
    });
    assert.equal(loginGuest.status, 200);
    const guestCookie = loginGuest.headers.get('set-cookie').split(';')[0];

    // Browse marks Ren'Py folder as playable
    const browse = await fetch(`${base}/api/browse?type=game`, { headers: adminHeaders }).then(r => r.json());
    const dirItem = browse.folders.find(f => f.name === 'DemoRenpyVN');
    assert.equal(dirItem?.playable, true);
    assert.equal(dirItem?.engine, 'renpy');

    // Import Ren'Py game
    const imp = await fetch(`${base}/api/import`, {
      method: 'POST', headers: adminHeaders,
      body: JSON.stringify({ type: 'game', sourcePath: gameDir }),
    });
    assert.equal(imp.status, 202, await imp.clone().text());
    const { gameId } = await imp.json();

    const { game } = await fetch(`${base}/api/games/${gameId}`, { headers: adminHeaders }).then(r => r.json());
    assert.equal(game.engine, 'renpy');
    assert.equal(game.title, 'Demo RenPy VN');
    assert.equal(game.cover, 'game/gui/main_menu.png');

    // Cover serves with CORP same-origin header (required for COEP presplash)
    const cov = await rawRequest(`${base}/covers/${gameId}`, { cookie: adminCookie });
    assert.equal(cov.status, 200);
    assert.equal(cov.headers['cross-origin-resource-policy'], 'same-origin');
    assert.equal(Buffer.compare(cov.body, menuPng), 0);

    // Launcher HTML has COOP/COEP + locateFile + save bridge
    const idx = await rawRequest(`${base}/renpy-games/${gameId}/`, { cookie: adminCookie });
    assert.equal(idx.status, 200);
    assert.equal(idx.headers['cross-origin-opener-policy'], 'same-origin');
    assert.equal(idx.headers['cross-origin-embedder-policy'], 'require-corp');
    const idxHtml = idx.body.toString('utf8');
    assert.match(idxHtml, /\/renpy-runtime\/renpy-pre\.js/);
    assert.match(idxHtml, /\/api\/renpy-saves\//);

    // Lightweight game.zip inspection
    const zipRes = await rawRequest(`${base}/renpy-games/${gameId}/game.zip`, { cookie: adminCookie });
    assert.equal(zipRes.status, 200);
    assert.equal(zipRes.headers['cross-origin-embedder-policy'], 'require-corp');
    const entries = listZipEntries(zipRes.body);
    assert.ok(entries.has('main.py'), 'includes shared main.py');
    assert.ok(entries.has('renpy/__init__.py'), 'includes shared renpy/ engine');
    assert.ok(entries.has('game/00_mist_web_compat.rpy'), 'includes compat bootstrap');
    assert.ok(entries.has('game/00_mist_zh_translate.rpy'), 'includes Phase 2B Chinese overlay hook');
    assert.ok(entries.has('game/mist_zh_dict.json'), 'includes Phase 2B Chinese dictionary');
    assert.ok(entries.has('game/scripts/extra.rpyc'), 'includes small .rpyc from .rpa');
    assert.ok(entries.has('game/gui/main_menu.png'), 'keeps small gui image inside game.zip');
    assert.ok(entries.has('game/gui.rpy'), 'keeps cleaned gui.rpy');
    assert.ok(!entries.has('game/gui.rpyc'), 'skips stale gui.rpyc when gui.rpy DLL hook was stripped');
    assert.doesNotMatch(entries.get('game/gui.rpy').toString('utf8'), /b64decode/);
    assert.ok(!entries.has('game/archive.rpa'), 'never copies .rpa into game.zip');
    assert.ok(!entries.has('game/cache/windows/x86_64/translation.dll'), 'excludes native DLL');
    assert.ok(!entries.has('game/cache/secret.dat'), 'excludes encrypted .dat');
    assert.ok(!entries.has('game/saves/persistent'), 'excludes desktop saves from game.zip');
    assert.ok(!entries.has('game/images/cg01.png'), 'defers images to progressive download');
    assert.ok(!entries.has('game/videos/op.webm'), 'defers videos to progressive download');

    const remoteTxt = entries.get('game/renpyweb_remote_files.txt').toString('utf8');
    assert.match(remoteTxt, /images\/cg01\.png\nimage 320,180/);
    assert.match(remoteTxt, /images\/rpa_cg\.png\nimage 240,135/);
    assert.match(remoteTxt, /videos\/op\.webm\nvideo -/);
    assert.match(remoteTxt, /audio\/bgm\/theme\.mp3\nmusic -/);

    // Progressive Download serves RPA entry directly with 200 & 206 Range (spanning prefix + body!)
    const rpaFull = await rawRequest(`${base}/renpy-games/${gameId}/game/images/rpa_cg.png`, { cookie: adminCookie });
    assert.equal(rpaFull.status, 200);
    assert.equal(Buffer.compare(rpaFull.body, rpaPng), 0);
    const rpaPart = await rawRequest(`${base}/renpy-games/${gameId}/game/images/rpa_cg.png`, { cookie: adminCookie, range: 'bytes=2-15' });
    assert.equal(rpaPart.status, 206);
    assert.equal(Buffer.compare(rpaPart.body, rpaPng.subarray(2, 16)), 0);

    // Progressive Download serves video with 206 Range
    const vidPart = await rawRequest(`${base}/renpy-games/${gameId}/game/videos/op.webm`, { cookie: adminCookie, range: 'bytes=0-11' });
    assert.equal(vidPart.status, 206);
    assert.equal(vidPart.body.toString('ascii'), 'WEBM-SYNTHET');

    // Dual-layer save bridge: guest reads NAS baseline & is blocked from writing; admin writes isolated copy
    const gList = await fetch(`${base}/api/renpy-saves/${gameId}`, { headers: { cookie: guestCookie } }).then(r => r.json());
    assert.equal(gList.canSave, false);
    assert.deepEqual(gList.files.map(f => f.name), ['1-1-LT1.save', 'persistent']);
    const gDenied = await fetch(`${base}/api/renpy-saves/${gameId}/persistent`, { method: 'PUT', headers: { cookie: guestCookie }, body: 'hack' });
    assert.equal(gDenied.status, 403);

    const aPut = await fetch(`${base}/api/renpy-saves/${gameId}/persistent`, { method: 'PUT', headers: { cookie: adminCookie }, body: Buffer.from('ADMIN-PERSISTENT-V2') });
    assert.equal(aPut.status, 200);
    const aGet = await rawRequest(`${base}/api/renpy-saves/${gameId}/persistent`, { cookie: adminCookie });
    assert.equal(aGet.body.toString('ascii'), 'ADMIN-PERSISTENT-V2');
    // Guest still sees untouched NAS baseline
    const gGet = await rawRequest(`${base}/api/renpy-saves/${gameId}/persistent`, { cookie: guestCookie });
    assert.equal(gGet.body.toString('ascii'), 'NAS-PERSISTENT-V1');

    // Admin delete adds tombstone without touching NAS
    const aDel = await fetch(`${base}/api/renpy-saves/${gameId}/1-1-LT1.save`, { method: 'DELETE', headers: { cookie: adminCookie } });
    assert.equal(aDel.status, 200);
    const aListAfter = await fetch(`${base}/api/renpy-saves/${gameId}`, { headers: { cookie: adminCookie } }).then(r => r.json());
    assert.deepEqual(aListAfter.files.map(f => f.name), ['persistent']);
    const gListAfter = await fetch(`${base}/api/renpy-saves/${gameId}`, { headers: { cookie: guestCookie } }).then(r => r.json());
    assert.deepEqual(gListAfter.files.map(f => f.name), ['1-1-LT1.save', 'persistent']);
  } finally {
    proc.kill();
    await fsp.rm(root, { recursive: true, force: true }).catch(() => {});
  }
});
