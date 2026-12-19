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
    png.data[i] = 200; png.data[i + 1] = 120; png.data[i + 2] = 80; png.data[i + 3] = 255;
  }
  return PNG.sync.write(png);
}

// Build a standards-compliant Chromium Pickle ASAR archive buffer from a flat { 'a/b.txt': Buffer } map.
function buildAsar(fileMap) {
  const tree = { files: {} };
  const payloads = [];
  let offset = 0;
  for (const [rel, raw] of Object.entries(fileMap)) {
    const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw, 'utf8');
    const parts = rel.split('/');
    let cur = tree;
    for (let i = 0; i < parts.length - 1; i++) {
      cur.files[parts[i]] ??= { files: {} };
      cur = cur.files[parts[i]];
    }
    cur.files[parts[parts.length - 1]] = { size: buf.length, offset: String(offset) };
    payloads.push(buf);
    offset += buf.length;
  }
  const jsonBuf = Buffer.from(JSON.stringify(tree), 'utf8');
  const paddedJsonLen = (jsonBuf.length + 3) & ~3;
  const headerPayload = Buffer.alloc(paddedJsonLen);
  jsonBuf.copy(headerPayload, 0);
  const headerPickleSize = 4 + 4 + paddedJsonLen; // uint32 payloadSize(inner) + uint32 strLen + paddedJson
  const head = Buffer.alloc(16);
  head.writeUInt32LE(4, 0);
  head.writeUInt32LE(headerPickleSize, 4);
  head.writeUInt32LE(headerPickleSize - 4, 8);
  head.writeUInt32LE(jsonBuf.length, 12);
  return Buffer.concat([head, headerPayload, ...payloads]);
}

test('Electron unpacked HTML5 & app.asar streaming + dual-mode save bridge + Referer fallback', { timeout: 30000 }, async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'mist-electron-asar-'));
  const port = 18893;
  const gamesDir = path.join(root, 'games');

  // 1) Unpacked Electron HTML5 game (like resources/app/game)
  const unpacked = path.join(gamesDir, 'Unpacked Electron HTML5');
  const bigCoverPng = makePng(128, 128);
  await Promise.all([
    write(path.join(unpacked, 'resources', 'app', 'game', 'index.html'), '<!doctype html><html><head><title>Unpacked HTML5</title><script type="module" src="src/main.js"></script></head><body></body></html>'),
    write(path.join(unpacked, 'resources', 'app', 'game', 'src', 'main.js'), 'export const ok = true;\n'.repeat(100)),
    write(path.join(unpacked, 'resources', 'app', 'game', 'assets', 'ui', 'title_kv.png'), bigCoverPng),
    write(path.join(unpacked, 'resources', 'app', 'game', 'art', 'logo.png'), makePng(64, 64)),
    write(path.join(unpacked, 'resources', 'app', 'game', 'art', 'cg', 'scene1.png'), makePng(96, 96)),
    write(path.join(unpacked, 'save', 'goblin_cleared.json'), '1'),
    write(path.join(unpacked, 'save', 'goblin_gallery.json'), '{"cg1":true}'),
  ]);

  // 2) Packed Electron app.asar Vite HTML5 game (dist/index.html + root-absolute /cg/... + NAS save/localStorage.json)
  const packed = path.join(gamesDir, 'Packed ASAR Game');
  const cgPng = makePng(96, 96);
  const bgCoverPng = makePng(160, 120);
  const audioBytes = Buffer.from('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ'.repeat(20));
  const largeJs = 'console.log("asar-bundle");\n'.repeat(120);
  const asarBuf = buildAsar({
    'package.json': JSON.stringify({ name: 'packed-asar', main: 'electron/main.cjs' }),
    'dist/index.html': '<!doctype html><html><head><title>ASAR Vite Game</title><script type="module" src="./assets/index.js"></script></head><body><div id="root"></div></body></html>',
    'dist/assets/index.js': largeJs,
    'dist/bg/title_background.png': bgCoverPng,
    'dist/cg/day1/scene01.png': cgPng,
    'dist/audio/bgm/theme.mp3': audioBytes,
  });
  await Promise.all([
    write(path.join(packed, 'resources', 'app.asar'), asarBuf),
    write(path.join(packed, 'save', 'localStorage.json'), JSON.stringify({ 'game/gallery/v1': '{"allUnlocked":true}', 'game/vol': '0.8' })),
  ]);

  const password = 'electron-test-password';
  const salt = crypto.randomBytes(16).toString('hex');
  const guestSalt = crypto.randomBytes(16).toString('hex');
  const cfg = {
    host: '127.0.0.1',
    port,
    sourceRoot: gamesDir,
    recollectionRoot: path.join(root, 'recollections'),
    libraryDir: path.join(root, 'library'),
    dataDir: path.join(root, 'data'),
    siteTitle: 'Electron Test Cabinet',
    auth: {
      adminUsername: 'admin',
      adminPasswordSalt: salt,
      adminPasswordHash: crypto.scryptSync(password, salt, 64).toString('hex'),
      sessionSecret: crypto.randomBytes(32).toString('hex'),
    },
  };
  await write(path.join(root, 'config.json'), JSON.stringify(cfg));
  await write(path.join(root, 'data', 'settings.json'), JSON.stringify({
    version: 1,
    guestAccess: { passwordSalt: guestSalt, passwordHash: crypto.scryptSync('guest', guestSalt, 64).toString('hex'), sessionVersion: 1 },
  }));

  const child = spawn(process.execPath, [path.join(project, 'server.mjs')], {
    cwd: project,
    env: { ...process.env, RPG_CONFIG: path.join(root, 'config.json') },
    stdio: 'ignore',
  });

  try {
    const base = `http://127.0.0.1:${port}`;
    await waitFor(base + '/login.html');

    const adminLogin = await fetch(base + '/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password }),
    });
    assert.equal(adminLogin.status, 200);
    const adminCookie = adminLogin.headers.get('set-cookie').split(';')[0];
    const adminHeaders = { cookie: adminCookie, 'content-type': 'application/json' };

    const guestLogin = await fetch(base + '/api/auth/guest', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'guest' }),
    });
    assert.equal(guestLogin.status, 200);
    const guestCookie = guestLogin.headers.get('set-cookie').split(';')[0];
    const guestHeaders = { cookie: guestCookie, 'content-type': 'application/json' };

    // Browse marks both unpacked Electron HTML5 and app.asar games as playable
    const browse = await fetch(`${base}/api/browse?type=game&path=${encodeURIComponent(gamesDir)}`, { headers: adminHeaders }).then(r => r.json());
    const uFolder = browse.folders.find(f => f.name === 'Unpacked Electron HTML5');
    const pFolder = browse.folders.find(f => f.name === 'Packed ASAR Game');
    assert.equal(uFolder?.playable, true);
    assert.equal(pFolder?.playable, true);
    assert.equal(pFolder?.engine, 'electron-asar');

    // Import both
    for (const sp of [unpacked, packed]) {
      const r = await fetch(base + '/api/import', { method: 'POST', headers: adminHeaders, body: JSON.stringify({ sourcePath: sp }) });
      assert.equal(r.status, 202);
    }
    const { games } = await fetch(base + '/api/games', { headers: adminHeaders }).then(r => r.json());
    const uGame = games.find(g => g.title === 'Unpacked HTML5');
    const pGame = games.find(g => g.title === 'ASAR Vite Game');
    assert.ok(uGame, 'Unpacked Electron HTML5 title read from resources/app/game/index.html');
    assert.ok(pGame, 'ASAR game title read from inside app.asar dist/index.html');
    assert.equal(uGame.cover, 'assets/ui/title_kv.png');
    const uCovers = await fetch(`${base}/api/games/${uGame.id}/covers`, { headers: adminHeaders }).then(r => r.json());
    const uCoverPaths = uCovers.candidates.map(c => c.path);
    assert.ok(uCoverPaths.includes('art/logo.png'), 'art/logo.png discovered in COVER_DIRS');
    assert.ok(uCoverPaths.includes('art/cg/scene1.png'), 'art/cg/scene1.png discovered in COVER_DIRS');
    assert.ok(uCoverPaths.indexOf('art/logo.png') < uCoverPaths.indexOf('art/cg/scene1.png'), 'art/logo.png prioritized ahead of art/cg/*');
    assert.equal(pGame.engine, 'electron-asar');
    assert.equal(pGame.cover, 'bg/title_background.png');

    // Unpacked Electron HTML5: index injects window.gameFiles + localStorage bridge BEFORE module script
    const uIdx = await fetch(`${base}/games/${uGame.id}/`, { headers: adminHeaders }).then(r => r.text());
    assert.match(uIdx, /__mistElectronSaveBridge/);
    assert.ok(uIdx.indexOf('__mistElectronSaveBridge') < uIdx.indexOf('src="src/main.js"'), 'save bridge must execute before ES module');
    assert.doesNotMatch(uIdx, /\/save-bridge\//, 'non-RPGMaker Electron game should not load MZ save-bridge');

    // Dual-mode file save bridge: reads NAS full-CG baseline, isolates user writes, blocks guest writes
    const gSaves = await fetch(`${base}/api/electron-saves/${uGame.id}`, { headers: guestHeaders }).then(r => r.json());
    assert.equal(gSaves.canSave, false);
    assert.equal(gSaves.files.goblin_cleared, '1');
    assert.equal(gSaves.files.goblin_gallery, '{"cg1":true}');
    const gPutDenied = await fetch(`${base}/api/electron-saves/${uGame.id}/file/goblin_save_0`, { method: 'PUT', headers: guestHeaders, body: '{}' });
    assert.equal(gPutDenied.status, 403);

    const aPut = await fetch(`${base}/api/electron-saves/${uGame.id}/file/goblin_save_0`, { method: 'PUT', headers: { cookie: adminCookie }, body: '{"slot":0}' });
    assert.equal(aPut.status, 200);
    const aDel = await fetch(`${base}/api/electron-saves/${uGame.id}/file/goblin_cleared`, { method: 'DELETE', headers: adminHeaders });
    assert.equal(aDel.status, 200);
    const aSaves = await fetch(`${base}/api/electron-saves/${uGame.id}`, { headers: adminHeaders }).then(r => r.json());
    assert.equal(aSaves.files.goblin_save_0, '{"slot":0}');
    assert.equal(aSaves.files.goblin_cleared, undefined, 'deleted NAS key must stay tombstone-hidden for that user');
    // NAS original file must remain untouched and visible to guest
    const gSavesAfter = await fetch(`${base}/api/electron-saves/${uGame.id}`, { headers: guestHeaders }).then(r => r.json());
    assert.equal(gSavesAfter.files.goblin_cleared, '1');

    // ASAR game: cover serving, index injection, gzip+ETag+304, 206 Range, root-absolute Referer fallback, KV save bridge
    const pCover = await rawRequest(`${base}/covers/${pGame.id}`, { cookie: adminCookie });
    assert.equal(pCover.status, 200);
    assert.equal(Buffer.compare(pCover.body, bgCoverPng), 0);

    const pIdx = await fetch(`${base}/games/${pGame.id}/`, { headers: adminHeaders }).then(r => r.text());
    assert.match(pIdx, /<base href="\/games\/[^"]+\/">/);
    assert.match(pIdx, /__mistElectronSaveBridge/);

    const pJs = await rawRequest(`${base}/games/${pGame.id}/assets/index.js`, { cookie: adminCookie, 'accept-encoding': 'gzip' });
    assert.equal(pJs.status, 200);
    assert.equal(pJs.headers['content-encoding'], 'gzip');
    assert.equal(zlib.gunzipSync(pJs.body).toString('utf8'), largeJs);
    const pJs304 = await rawRequest(`${base}/games/${pGame.id}/assets/index.js`, { cookie: adminCookie, 'if-none-match': pJs.headers.etag });
    assert.equal(pJs304.status, 304);

    const pRange = await rawRequest(`${base}/games/${pGame.id}/audio/bgm/theme.mp3`, { cookie: adminCookie, range: 'bytes=0-9' });
    assert.equal(pRange.status, 206);
    assert.equal(pRange.body.toString('ascii'), '0123456789');

    // Root-absolute /cg/day1/scene01.png with Referer: /games/<id>/ routes straight into app.asar dist/
    const pRef = await rawRequest(`${base}/cg/day1/scene01.png`, { cookie: adminCookie, referer: `${base}/games/${pGame.id}/?shell=1` });
    assert.equal(pRef.status, 200);
    assert.equal(Buffer.compare(pRef.body, cgPng), 0);

    // KV save bridge reads NAS save/localStorage.json full-CG preset & persists per-user updates
    const kvGuest = await fetch(`${base}/api/electron-saves/${pGame.id}`, { headers: guestHeaders }).then(r => r.json());
    assert.equal(kvGuest.kv['game/gallery/v1'], '{"allUnlocked":true}');
    const kvPut = await fetch(`${base}/api/electron-saves/${pGame.id}/kv`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({ 'game/gallery/v1': '{"allUnlocked":true}', 'game/vol': '0.5' }),
    });
    assert.equal(kvPut.status, 200);
    const kvAdmin = await fetch(`${base}/api/electron-saves/${pGame.id}`, { headers: adminHeaders }).then(r => r.json());
    assert.equal(kvAdmin.kv['game/vol'], '0.5');
    // Guest still sees original NAS preset 0.8
    const kvGuestAfter = await fetch(`${base}/api/electron-saves/${pGame.id}`, { headers: guestHeaders }).then(r => r.json());
    assert.equal(kvGuestAfter.kv['game/vol'], '0.8');
  } finally {
    child.kill();
    await fsp.rm(root, { recursive: true, force: true });
  }
});
