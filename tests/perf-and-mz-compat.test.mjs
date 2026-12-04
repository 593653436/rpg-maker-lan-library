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
import { downscalePngAsync, pngDimensions } from '../texture-compat.mjs';
import { getKrkrArchive, clearKrkrArchive } from '../krkr-adapter.mjs';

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
    png.data[i] = 180; png.data[i + 1] = 90; png.data[i + 2] = 45; png.data[i + 3] = 255;
  }
  return PNG.sync.write(png);
}

test('downscalePngAsync: worker thread downscales oversized PNG off main thread', async () => {
  const big = makePng(64, 32);
  const small = await downscalePngAsync(big, 32);
  assert.ok(Buffer.isBuffer(small));
  const dims = pngDimensions(small);
  assert.deepEqual(dims, { width: 32, height: 16 });
  assert.equal(await downscalePngAsync(big, 128), null);
});

test('krkr-adapter: native CRC32 matches zlib.crc32 and deduplicates concurrent builds', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mist-krkr-crc-'));
  try {
    const payload = Buffer.from('XP3-TEST-PAYLOAD-1234567890'.repeat(200));
    await write(path.join(dir, 'data.xp3'), payload);
    const id = 'test-krkr-dedup';
    clearKrkrArchive(id);
    const [a, b] = await Promise.all([
      getKrkrArchive(dir, id, false),
      getKrkrArchive(dir, id, false),
    ]);
    assert.strictEqual(a, b, 'concurrent builds must share same archive instance');
    const entry = a.files.find(f => f.name === 'data.xp3');
    assert.ok(entry);
    if (typeof zlib.crc32 === 'function') {
      assert.equal(entry.crc32, zlib.crc32(payload) >>> 0);
    }
    clearKrkrArchive(id);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('perf & MZ compat end-to-end: gzip, ETag/304, texture fast-path/disk-cache, MZ saves & .png_', { timeout: 30000 }, async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'mist-perf-mz-'));
  const port = 18891;
  const gamesDir = path.join(root, 'games');
  const mz = path.join(gamesDir, 'MZ Perf Sample');
  const smallPng = makePng(32, 32);
  const bigPng = makePng(120, 60);
  const largeJson = JSON.stringify({ items: Array.from({ length: 300 }, (_, i) => ({ id: i, name: 'TestItem_' + i, desc: 'Repeated text for gzip compression test' })) });
  const transJson = JSON.stringify(Object.fromEntries(Array.from({ length: 120 }, (_, i) => [`テスト文字列${i}`, `测试文本${i}`])));

  await Promise.all([
    write(path.join(mz, 'index.html'), '<title>MZ Perf Sample</title><script src="js/main.js"></script>'),
    write(path.join(mz, 'js', 'main.js'), 'console.log("mz");'),
    write(path.join(mz, 'js', 'rmmz_managers.js'), [
      'PluginManager.makeUrl=function(filename){return "js/plugins/"+filename+".js"};',
      'AudioManager.playBgm = function(bgm, pos) {',
      '    if (this.isCurrentBgm(bgm)) {',
      '        this.updateBgmParameters(bgm);',
      '    }',
      '};',
      'AudioManager.playBgs = function(bgs, pos) {',
      '    if (this.isCurrentBgs(bgs)) {',
      '        this.updateBgsParameters(bgs);',
      '    }',
      '};',
      'StorageManager.saveToLocalFile = function(saveName, zip) {',
      '    const dirPath = this.fileDirectoryPath();',
      '    return dirPath;',
      '};',
    ].join('\n')),
    write(path.join(mz, 'data', 'Map001.json'), largeJson),
    write(path.join(mz, 'AI翻译.json'), transJson),
    write(path.join(mz, 'img', 'pictures', 'small.png'), smallPng),
    write(path.join(mz, 'img', 'pictures', 'big.png'), bigPng),
    write(path.join(mz, 'img', 'pictures', 'cg1', 'scene01.png_'), Buffer.from('dummy')),
    write(path.join(mz, 'img', 'pictures', 'cg1', 'scene02.png'), smallPng),
    write(path.join(mz, 'save', 'VisuMZ_Global.rmmzsave'), 'visumz-initial'),
  ]);

  const password = 'perf-test-password';
  const salt = crypto.randomBytes(16).toString('hex');
  const guestSalt = crypto.randomBytes(16).toString('hex');
  const cfg = {
    host: '127.0.0.1',
    port,
    maxTextureSize: 64,
    sourceRoot: gamesDir,
    recollectionRoot: path.join(root, 'recollections'),
    libraryDir: path.join(root, 'library'),
    dataDir: path.join(root, 'data'),
    siteTitle: 'Perf Test Cabinet',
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
    const login = await fetch(base + '/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password }),
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const headers = { cookie, 'content-type': 'application/json' };

    const imp = await fetch(base + '/api/import', {
      method: 'POST',
      headers,
      body: JSON.stringify({ sourcePath: mz, title: 'MZ Perf Sample' }),
    });
    assert.equal(imp.status, 202);
    const { games } = await fetch(base + '/api/games', { headers }).then(r => r.json());
    const game = games[0];
    assert.ok(game);

    // 1) Static file gzip + ETag + 304
    const mapRes = await rawRequest(`${base}/games/${game.id}/data/Map001.json`, { cookie, 'accept-encoding': 'gzip' });
    assert.equal(mapRes.status, 200);
    assert.equal(mapRes.headers['content-encoding'], 'gzip');
    assert.ok(mapRes.headers.etag);
    assert.equal(zlib.gunzipSync(mapRes.body).toString('utf8'), largeJson);
    const map304 = await rawRequest(`${base}/games/${game.id}/data/Map001.json`, { cookie, 'if-none-match': mapRes.headers.etag });
    assert.equal(map304.status, 304);

    // 2) Cached translation endpoint gzip + ETag + 304
    const trRes = await rawRequest(`${base}/api/game-translation/${game.id}`, { cookie, 'accept-encoding': 'gzip' });
    assert.equal(trRes.status, 200);
    assert.equal(trRes.headers['content-encoding'], 'gzip');
    assert.ok(trRes.headers.etag);
    const trJson = JSON.parse(zlib.gunzipSync(trRes.body).toString('utf8'));
    assert.equal(trJson.map['テスト文字列0'], '测试文本0');
    const tr304 = await rawRequest(`${base}/api/game-translation/${game.id}`, { cookie, 'if-none-match': trRes.headers.etag });
    assert.equal(tr304.status, 304);

    // 3) Texture fast-path (small untouched) + worker downscale + disk cache + 304
    const smallRes = await rawRequest(`${base}/games/${game.id}/img/pictures/small.png`, { cookie });
    assert.equal(smallRes.status, 200);
    assert.deepEqual(pngDimensions(smallRes.body), { width: 32, height: 32 });
    const bigRes = await rawRequest(`${base}/games/${game.id}/img/pictures/big.png`, { cookie });
    assert.equal(bigRes.status, 200);
    assert.deepEqual(pngDimensions(bigRes.body), { width: 64, height: 32 });
    assert.ok(bigRes.headers.etag);
    const big304 = await rawRequest(`${base}/games/${game.id}/img/pictures/big.png`, { cookie, 'if-none-match': bigRes.headers.etag });
    assert.equal(big304.status, 304);
    const diskCacheFiles = await fsp.readdir(path.join(root, 'data', 'img-downscale'));
    assert.ok(diskCacheFiles.length >= 1, 'downscaled texture must persist to disk cache');

    // 4) MZ custom plugin save names + listing + invalid name guard
    const saveList = await fetch(`${base}/api/game-saves/${game.id}`, { headers }).then(r => r.json());
    assert.equal(saveList.engine, 'mz');
    assert.ok(saveList.saves.some(s => s.name === 'VisuMZ_Global'), 'NAS custom MZ save must be listed');
    const putCustom = await fetch(`${base}/api/game-saves/${game.id}/CGMZ_Achievements`, { method: 'PUT', headers, body: 'cgmz-data' });
    assert.equal(putCustom.status, 200);
    const getCustom = await fetch(`${base}/api/game-saves/${game.id}/CGMZ_Achievements`, { headers }).then(r => r.text());
    assert.equal(getCustom, 'cgmz-data');
    const badName = await fetch(`${base}/api/game-saves/${game.id}/bad.name`, { headers });
    assert.equal(badName.status, 400, 'dots in MZ save names must still be rejected');

    // 5) MZ saveBridge sync XHR pre-load + rmmz_managers audioNullSaveCompat + ETag
    const bridge = await fetch(`${base}/save-bridge/${game.id}.js`, { headers }).then(r => r.text());
    assert.match(bridge, /XMLHttpRequest/, 'MZ saveBridge must synchronously pre-load save names');
    const mgrRes = await rawRequest(`${base}/games/${game.id}/js/rmmz_managers.js`, { cookie, 'accept-encoding': 'gzip' });
    assert.equal(mgrRes.status, 200);
    assert.ok(mgrRes.headers.etag);
    const mgrText = mgrRes.headers['content-encoding'] === 'gzip' ? zlib.gunzipSync(mgrRes.body).toString('utf8') : mgrRes.body.toString('utf8');
    assert.match(mgrText, /mist: null 存档安全/, 'rmmz_managers.js must receive audioNullSaveCompat');
    const mgr304 = await rawRequest(`${base}/games/${game.id}/js/rmmz_managers.js`, { cookie, 'if-none-match': mgrRes.headers.etag });
    assert.equal(mgr304.status, 304);

    // 6) /api/picture-dir includes MZ .png_
    const picDir = await fetch(`${base}/api/picture-dir/${game.id}/cg1`, { headers }).then(r => r.json());
    assert.deepEqual(picDir, ['cg1/scene01', 'cg1/scene02']);

    // 7) Electron MZ (resources/App/App) + external Patch/ overlay + on-the-fly encryption + root Save/
    const elec = path.join(gamesDir, 'Electron MZ Sample');
    const encKeyHex = '00112233445566778899aabbccddeeff';
    await Promise.all([
      write(path.join(elec, 'resources', 'App', 'App', 'index.html'), '<title>Electron MZ</title><script src="js/main.js"></script>'),
      write(path.join(elec, 'resources', 'App', 'App', 'js', 'main.js'), 'console.log("emz");'),
      write(path.join(elec, 'resources', 'App', 'App', 'js', 'rmmz_managers.js'), 'PluginManager.makeUrl=function(f){return "js/plugins/"+f+".js"};'),
      write(path.join(elec, 'resources', 'App', 'App', 'data', 'System.json'), JSON.stringify({ encryptionKey: encKeyHex })),
      write(path.join(elec, 'resources', 'App', 'App', 'data', 'Map001.json'), '{"base":true}'),
      write(path.join(elec, 'Patch', 'patch.json'), JSON.stringify({ name: 'Full Patch', version: '1.0.0' })),
      write(path.join(elec, 'Patch', 'data', 'Map001.json'), '{"patched":true}'),
      write(path.join(elec, 'Patch', 'data', 'PatchCommonEvents.json'), '[{"id":1,"list":[{"code":0,"indent":0,"parameters":[]}]}]'),
      write(path.join(elec, 'Patch', 'img', 'pictures', 'p01.png'), smallPng),
      write(path.join(elec, 'Save', 'global.rmmzsave'), 'electron-root-global'),
    ]);
    const browseRes = await fetch(`${base}/api/browse?type=game&path=${encodeURIComponent(gamesDir)}`, { headers }).then(r => r.json());
    const elecEntry = browseRes.folders.find(f => f.name === 'Electron MZ Sample');
    assert.ok(elecEntry?.playable, 'Electron MZ directory must be marked playable in /api/browse');
    const elecImp = await fetch(base + '/api/import', {
      method: 'POST',
      headers,
      body: JSON.stringify({ sourcePath: elec, title: 'Electron MZ Sample' }),
    });
    assert.equal(elecImp.status, 202);
    const { games: games2 } = await fetch(base + '/api/games', { headers }).then(r => r.json());
    const elecGame = games2.find(g => g.title === 'Electron MZ Sample');
    assert.ok(elecGame);
    const elecIdx = await fetch(`${base}/games/${elecGame.id}/`, { headers }).then(r => r.text());
    assert.match(elecIdx, /window\.gamePatch/, 'Electron MZ index must inject window.gamePatch bridge');
    assert.match(elecIdx, /Full Patch/);
    const patchedMap = await fetch(`${base}/games/${elecGame.id}/data/Map001.json`, { headers }).then(r => r.json());
    assert.equal(patchedMap.patched, true, 'Patch/data/Map001.json must override base Map001.json');
    const patchCe = await fetch(`${base}/games/${elecGame.id}/data/PatchCommonEvents.json`, { headers }).then(r => r.json());
    assert.equal(patchCe[0].id, 1);
    const patchEnc = await rawRequest(`${base}/games/${elecGame.id}/img/pictures/p01.png_`, { cookie });
    assert.equal(patchEnc.status, 200);
    assert.equal(patchEnc.body.subarray(0, 5).toString('ascii'), 'RPGMV', 'Plain Patch PNG requested as .png_ must be encrypted on the fly');
    const elecSaves = await fetch(`${base}/api/game-saves/${elecGame.id}`, { headers }).then(r => r.json());
    assert.ok(elecSaves.saves.some(s => s.name === 'global'), 'Root Save/global.rmmzsave must be discovered for nested Electron webRoot');
  } finally {
    child.kill();
    await fsp.rm(root, { recursive: true, force: true });
  }
});
