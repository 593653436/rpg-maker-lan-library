import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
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
function makePng(w, h, r = 180, g = 110, b = 90) {
  const png = new PNG({ width: w, height: h });
  for (let i = 0; i < png.data.length; i += 4) {
    png.data[i] = r; png.data[i + 1] = g; png.data[i + 2] = b; png.data[i + 3] = 255;
  }
  return PNG.sync.write(png);
}

test('Recollection cover auto-discovery, serving, cover picker, sync & dialog formnovalidate', { timeout: 30000 }, async () => {
  // 1) Guard: every value="cancel" button in dialogs has formnovalidate so required inputs never block close/cancel
  for (const htmlFile of ['public/index.html', 'public/player.html']) {
    const html = await fsp.readFile(path.join(project, htmlFile), 'utf8');
    const cancelButtons = [...html.matchAll(/<button\b[^>]*value="cancel"[^>]*>/gi)];
    assert.ok(cancelButtons.length > 0, `${htmlFile} should contain cancel buttons`);
    for (const [tag] of cancelButtons) {
      assert.match(tag, /\bformnovalidate\b/i, `${htmlFile} cancel button missing formnovalidate: ${tag}`);
    }
  }

  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'mist-rec-cover-'));
  const port = 18894;
  const gamesDir = path.join(root, 'games');
  const recDir = path.join(root, 'recollections');
  const recA = path.join(recDir, 'Scene Gallery A');
  const recEmpty = path.join(recDir, 'Empty Recollection');

  const thumbPng = makePng(120, 80, 220, 140, 60);
  const mediaPng = makePng(160, 100, 60, 150, 220);
  const iconPng = makePng(180, 180, 10, 10, 10);
  const ignoredPng = makePng(200, 200, 255, 255, 255);

  await Promise.all([
    write(path.join(gamesDir, '.keep'), ''),
    write(path.join(recA, 'index.html'), '<!doctype html><html><head><title>Scene Gallery A</title></head><body>OK</body></html>'),
    write(path.join(recA, '_shot_debug.png'), ignoredPng),
    write(path.join(recA, '_src', 'cover.png'), ignoredPng),
    write(path.join(recA, 'assets', 'ui', 'icon.png'), iconPng),
    write(path.join(recA, 'scenes', 'CG_A_01', 'thumb.png'), thumbPng),
    write(path.join(recA, 'packs', 'p1', 'media', 'e01.png'), mediaPng),
    write(path.join(recEmpty, 'index.html'), '<!doctype html><html><head><title>Empty Room</title></head><body></body></html>'),
  ]);

  const password = 'rec-cover-test-password';
  const salt = crypto.randomBytes(16).toString('hex');
  const guestSalt = crypto.randomBytes(16).toString('hex');
  const cfg = {
    host: '127.0.0.1',
    port,
    sourceRoot: gamesDir,
    recollectionRoot: recDir,
    libraryDir: path.join(root, 'library'),
    dataDir: path.join(root, 'data'),
    siteTitle: 'Recollection Cover Test',
    auth: {
      adminUsername: 'admin',
      adminPasswordSalt: salt,
      adminPasswordHash: crypto.scryptSync(password, salt, 64).toString('hex'),
      sessionSecret: crypto.randomBytes(32).toString('hex'),
      guestPasswordSalt: guestSalt,
      guestPasswordHash: crypto.scryptSync('guest', guestSalt, 64).toString('hex'),
    },
  };
  const cfgFile = path.join(root, 'config.json');
  await write(cfgFile, JSON.stringify(cfg, null, 2));

  const proc = spawn(process.execPath, [path.join(project, 'server.mjs')], {
    cwd: project,
    env: { ...process.env, RPG_CONFIG: cfgFile },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  proc.stdout.on('data', d => { logs += d; });
  proc.stderr.on('data', d => { logs += d; });

  try {
    await waitFor(`http://127.0.0.1:${port}/login.html`);
    const loginRes = await fetch(`http://127.0.0.1:${port}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password }),
    });
    assert.equal(loginRes.status, 200, `login failed: ${logs}`);
    const cookie = (loginRes.headers.get('set-cookie') || '').split(';')[0];
    const authHeaders = { Cookie: cookie, 'Content-Type': 'application/json' };

    // Import recollection with images
    const impA = await fetch(`http://127.0.0.1:${port}/api/import`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ type: 'recollection', sourcePath: recA }),
    });
    assert.equal(impA.status, 202, `import recA failed: ${await impA.clone().text()}`);
    const { gameId: idA } = await impA.json();

    // Import recollection without images
    const impEmpty = await fetch(`http://127.0.0.1:${port}/api/import`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ type: 'recollection', sourcePath: recEmpty }),
    });
    assert.equal(impEmpty.status, 202);
    const { gameId: idEmpty } = await impEmpty.json();

    // Verify auto-selected cover prioritizes scenes/CG_A_01/thumb.png over larger _shot_debug.png & ui/icon.png
    const listRes = await fetch(`http://127.0.0.1:${port}/api/games`, { headers: { Cookie: cookie } });
    const { games } = await listRes.json();
    const gA = games.find(g => g.id === idA);
    const gEmpty = games.find(g => g.id === idEmpty);
    assert.equal(gA.cover, 'scenes/CG_A_01/thumb.png');
    assert.equal(gEmpty.cover, null);

    // Serve cover image
    const covRes = await fetch(`http://127.0.0.1:${port}/covers/${idA}`, { headers: { Cookie: cookie } });
    assert.equal(covRes.status, 200);
    assert.match(covRes.headers.get('content-type') || '', /^image\//);
    assert.ok((await covRes.arrayBuffer()).byteLength > 0);

    // List cover candidates & verify underscore dirs/files are excluded
    const candRes = await fetch(`http://127.0.0.1:${port}/api/games/${idA}/covers`, { headers: { Cookie: cookie } });
    assert.equal(candRes.status, 200);
    const { cover, candidates } = await candRes.json();
    assert.equal(cover, 'scenes/CG_A_01/thumb.png');
    const paths = candidates.map(c => c.path);
    assert.ok(paths.includes('scenes/CG_A_01/thumb.png'));
    assert.ok(paths.includes('packs/p1/media/e01.png'));
    assert.ok(!paths.some(p => p.startsWith('_')), `should exclude _-prefixed files/dirs: ${paths.join(', ')}`);

    // Switch cover manually via PATCH
    const patchRes = await fetch(`http://127.0.0.1:${port}/api/games/${idA}`, {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({ cover: 'packs/p1/media/e01.png' }),
    });
    assert.equal(patchRes.status, 200, `PATCH cover failed: ${await patchRes.clone().text()}`);
    const patched = await patchRes.json();
    assert.equal(patched.game.cover, 'packs/p1/media/e01.png');

    // Preview endpoint works for candidate
    const prevRes = await fetch(`http://127.0.0.1:${port}/cover-preview/${idA}?path=${encodeURIComponent('packs/p1/media/e01.png')}`, { headers: { Cookie: cookie } });
    assert.equal(prevRes.status, 200);

    // Sync preserves valid manually-chosen cover
    const syncRes = await fetch(`http://127.0.0.1:${port}/api/games/${idA}/sync`, { method: 'POST', headers: { Cookie: cookie } });
    assert.equal(syncRes.status, 202);
    const afterSync = await (await fetch(`http://127.0.0.1:${port}/api/games/${idA}`, { headers: { Cookie: cookie } })).json();
    assert.equal(afterSync.game.cover, 'packs/p1/media/e01.png');

    // Adding an image to previously empty recollection + sync fills its cover
    await write(path.join(recEmpty, 'cover.png'), thumbPng);
    const syncEmpty = await fetch(`http://127.0.0.1:${port}/api/games/${idEmpty}/sync`, { method: 'POST', headers: { Cookie: cookie } });
    assert.equal(syncEmpty.status, 202);
    const afterEmptySync = await (await fetch(`http://127.0.0.1:${port}/api/games/${idEmpty}`, { headers: { Cookie: cookie } })).json();
    assert.equal(afterEmptySync.game.cover, 'cover.png');
  } finally {
    proc.kill();
    await fsp.rm(root, { recursive: true, force: true }).catch(() => {});
  }
});
