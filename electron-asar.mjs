// mist: Electron app.asar 免解包只读流式读取模块（纯 Node.js，零外部依赖）。
// ASAR 二进制布局（Chromium Pickle）：
//   [0..4)   uint32le = 4
//   [4..8)   uint32le = headerSize
//   [8..12)  uint32le = headerSize - 4
//   [12..16) uint32le = jsonByteLength
//   [16..16+jsonByteLength) UTF-8 JSON 目录树 { files: { name: { size, offset } | { files } } }
//   dataOffset = 8 + headerSize，文件实际字节位于 dataOffset + Number(entry.offset)
//   标记 unpacked: true 的条目位于同级 <asar>.unpacked/<relPath>。
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';

const ASAR_WEB_ROOT_CANDIDATES = [
  '',
  'dist',
  'game',
  'app',
  'App',
  'www',
  'public',
  'build',
  'app/app',
  'App/App',
  'app/game',
  'App/game',
  'app/dist',
  'App/dist',
];

const ASAR_CACHE = new Map();
const ASAR_TTL_MS = 60 * 1000;
const ASAR_COVER_EXT = /\.(?:png|jpe?g|webp|gif)$/i;

export function clearAsarCache(sourceDir = null) {
  if (!sourceDir) { ASAR_CACHE.clear(); return; }
  const prefix = path.resolve(sourceDir).toLowerCase();
  for (const key of [...ASAR_CACHE.keys()]) {
    if (key.toLowerCase().startsWith(prefix)) ASAR_CACHE.delete(key);
  }
}

function getTreeNode(tree, parts) {
  let cur = tree;
  for (const seg of parts) {
    if (!cur?.files) return null;
    if (Object.prototype.hasOwnProperty.call(cur.files, seg)) {
      cur = cur.files[seg];
      continue;
    }
    const lower = seg.toLowerCase();
    const matchedKey = Object.keys(cur.files).find(k => k.toLowerCase() === lower);
    if (!matchedKey) return null;
    cur = cur.files[matchedKey];
  }
  return cur || null;
}

export async function loadAsarArchive(asarFile) {
  const abs = path.resolve(asarFile);
  const now = Date.now();
  const cached = ASAR_CACHE.get(abs);
  if (cached && cached.exp > now) return cached.value;

  const stat = await fsp.stat(abs).catch(() => null);
  if (!stat?.isFile() || stat.size < 20) return null;
  if (cached && cached.value && cached.value.size === stat.size && cached.value.mtimeMs === stat.mtimeMs) {
    cached.exp = now + ASAR_TTL_MS;
    return cached.value;
  }

  const handle = await fsp.open(abs, 'r');
  try {
    const head = Buffer.alloc(16);
    const { bytesRead } = await handle.read(head, 0, 16, 0);
    if (bytesRead < 16) return null;
    const headerSize = head.readUInt32LE(4);
    const jsonLen = head.readUInt32LE(12);
    const dataOffset = 8 + headerSize;
    if (!jsonLen || jsonLen > 64 * 1024 * 1024 || dataOffset > stat.size) return null;
    const jsonBuf = Buffer.alloc(jsonLen);
    let readTotal = 0;
    while (readTotal < jsonLen) {
      const r = await handle.read(jsonBuf, readTotal, jsonLen - readTotal, 16 + readTotal);
      if (r.bytesRead <= 0) break;
      readTotal += r.bytesRead;
    }
    if (readTotal < jsonLen) return null;
    const tree = JSON.parse(jsonBuf.toString('utf8'));
    if (!tree || typeof tree !== 'object' || !tree.files) return null;
    const unpackedDir = `${abs}.unpacked`;
    const value = {
      asarFile: abs,
      unpackedDir,
      dataOffset,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      tree,
    };
    ASAR_CACHE.set(abs, { value, exp: now + ASAR_TTL_MS });
    return value;
  } catch {
    return null;
  } finally {
    await handle.close();
  }
}

export async function detectAsarWebRoot(sourceDir) {
  for (const rel of ['resources/app.asar', 'resources/App.asar', 'app.asar']) {
    const asarFile = path.join(sourceDir, ...rel.split('/'));
    const stat = await fsp.stat(asarFile).catch(() => null);
    if (!stat?.isFile()) continue;
    const archive = await loadAsarArchive(asarFile);
    if (!archive) continue;
    for (const cand of ASAR_WEB_ROOT_CANDIDATES) {
      const parts = cand ? [...cand.split('/'), 'index.html'] : ['index.html'];
      const node = getTreeNode(archive.tree, parts);
      if (node && !node.files && typeof node.size === 'number') {
        return {
          asarFile: archive.asarFile,
          asarRel: rel,
          webRootRel: cand || '.',
          archive,
        };
      }
    }
  }
  return null;
}

export function lookupAsarEntry(archive, webRootRel, subPath) {
  if (!archive?.tree) return null;
  const cleanSub = String(subPath || '/').replace(/^\/+/, '').replaceAll('\\', '/');
  const baseParts = webRootRel && webRootRel !== '.' ? webRootRel.split('/').filter(Boolean) : [];
  const subParts = cleanSub ? cleanSub.split('/').filter(Boolean) : ['index.html'];
  if (subParts.some(s => s === '..' || s === '.')) return null;

  let parts = [...baseParts, ...subParts];
  let node = getTreeNode(archive.tree, parts);
  if (node?.files) {
    parts = [...parts, 'index.html'];
    node = getTreeNode(archive.tree, parts);
  }
  if (!node || node.files || typeof node.size !== 'number') return null;

  const fullRel = parts.join('/');
  if (node.unpacked) {
    return {
      unpacked: true,
      unpackedFile: path.join(archive.unpackedDir, ...parts),
      size: node.size,
      offset: 0,
      fullRel,
    };
  }
  if (node.offset === undefined) return null;
  const offset = Number(node.offset);
  if (!Number.isFinite(offset) || offset < 0) return null;
  return {
    unpacked: false,
    unpackedFile: null,
    size: node.size,
    offset,
    fullRel,
  };
}

export async function readAsarEntryBuffer(archive, entry) {
  if (!archive || !entry) return null;
  if (entry.unpacked) return await fsp.readFile(entry.unpackedFile).catch(() => null);
  if (entry.size === 0) return Buffer.alloc(0);
  const handle = await fsp.open(archive.asarFile, 'r');
  try {
    const buf = Buffer.alloc(entry.size);
    let readTotal = 0;
    const basePos = archive.dataOffset + entry.offset;
    while (readTotal < entry.size) {
      const r = await handle.read(buf, readTotal, entry.size - readTotal, basePos + readTotal);
      if (r.bytesRead <= 0) break;
      readTotal += r.bytesRead;
    }
    return readTotal === entry.size ? buf : buf.subarray(0, readTotal);
  } finally {
    await handle.close();
  }
}

export async function readAsarTitle(archive, webRootRel) {
  const entry = lookupAsarEntry(archive, webRootRel, '/index.html');
  if (!entry || entry.size > 512 * 1024) return '';
  const buf = await readAsarEntryBuffer(archive, entry).catch(() => null);
  if (!buf) return '';
  return buf.toString('utf8').match(/<title[^>]*>([^<]+)<\/title>/i)?.[1]?.trim() || '';
}

function asarCoverPriority(rel) {
  const name = rel.toLowerCase();
  if (name.includes('title_background') || name.includes('title_kv') || name.includes('titles1')) return 0;
  if (name.includes('title') || name.includes('cover') || name.includes('封面')) return 1;
  if (name.startsWith('bg/') || name.includes('/bg/')) return 2;
  if (name.startsWith('ui/') || name.includes('/ui/')) return 3;
  if (name.startsWith('cg/') || name.includes('/cg/')) return 4;
  return 5;
}

export function findAsarCoverCandidates(archive, webRootRel, limit = 80) {
  if (!archive?.tree) return [];
  const baseParts = webRootRel && webRootRel !== '.' ? webRootRel.split('/').filter(Boolean) : [];
  const rootNode = baseParts.length ? getTreeNode(archive.tree, baseParts) : archive.tree;
  if (!rootNode?.files) return [];
  const found = [];
  const walk = (node, prefix, depth) => {
    if (!node?.files || depth > 4 || found.length >= 250) return;
    for (const [name, child] of Object.entries(node.files)) {
      if (name === 'node_modules' || name.startsWith('_')) continue;
      const rel = prefix ? `${prefix}/${name}` : name;
      if (child.files) {
        walk(child, rel, depth + 1);
      } else if (typeof child.size === 'number' && child.size >= 128 && ASAR_COVER_EXT.test(name)) {
        found.push({ path: rel, size: child.size, encrypted: false, priority: asarCoverPriority(rel) });
        if (found.length >= 250) return;
      }
    }
  };
  walk(rootNode, '', 0);
  return found
    .sort((a, b) => a.priority - b.priority || b.size - a.size || a.path.localeCompare(b.path))
    .slice(0, limit)
    .map(({ priority, ...x }) => x);
}

export async function serveAsarEntry(req, res, archive, entry, deps) {
  const {
    mimeMap,
    cache = 'public, max-age=86400',
    loadSession = null,
    extraHeaders = {},
    acceptsGzip,
    etagMatches,
    weakEtag,
    trackLoadStream,
    compressibleCt,
    smbHwm = 256 * 1024,
  } = deps;

  if (entry.unpacked) {
    const stat = await fsp.stat(entry.unpackedFile).catch(() => null);
    if (!stat?.isFile()) return false;
    const ext = path.extname(entry.unpackedFile).toLowerCase();
    const contentType = mimeMap[ext] || 'application/octet-stream';
    const etag = weakEtag(stat.size, stat.mtimeMs);
    const range = req.headers.range;
    const compressible = !range && stat.size >= 1024 && compressibleCt.test(contentType);
    if (!range && etagMatches(req, etag)) {
      res.writeHead(304, { ETag: etag, 'Cache-Control': cache, ...(compressible ? { Vary: 'Accept-Encoding' } : {}), ...extraHeaders });
      res.end();
      return true;
    }
    const headers = { 'Content-Type': contentType, 'Cache-Control': cache, ETag: etag, 'Accept-Ranges': 'bytes', ...(compressible ? { Vary: 'Accept-Encoding' } : {}), ...extraHeaders };
    if (range) {
      const m = /bytes=(\d*)-(\d*)/.exec(range);
      if (m) {
        const start = m[1] ? Number(m[1]) : 0;
        const end = m[2] ? Math.min(Number(m[2]), stat.size - 1) : stat.size - 1;
        if (start <= end && start < stat.size) {
          res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${stat.size}`, 'Content-Length': end - start + 1 });
          const stream = fs.createReadStream(entry.unpackedFile, { start, end, highWaterMark: smbHwm });
          const tracker = trackLoadStream(req, res, loadSession, '/' + entry.fullRel, stat.size, start);
          stream.on('data', c => tracker.chunk(c.length));
          stream.on('error', e => { tracker.fail(); if (!res.destroyed) res.destroy(e); });
          stream.pipe(res);
          return true;
        }
      }
      res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
      res.end();
      return true;
    }
    if (compressible && req.method === 'GET' && acceptsGzip(req)) {
      res.writeHead(200, { ...headers, 'Content-Encoding': 'gzip' });
      const stream = fs.createReadStream(entry.unpackedFile, { highWaterMark: smbHwm });
      const gz = zlib.createGzip({ level: 6 });
      const tracker = trackLoadStream(req, res, loadSession, '/' + entry.fullRel, stat.size);
      stream.on('data', c => tracker.chunk(c.length));
      stream.on('error', e => { tracker.fail(); gz.destroy(); if (!res.destroyed) res.destroy(e); });
      gz.on('error', e => { tracker.fail(); stream.destroy(); if (!res.destroyed) res.destroy(e); });
      stream.pipe(gz).pipe(res);
      return true;
    }
    res.writeHead(200, { ...headers, 'Content-Length': stat.size });
    if (req.method === 'HEAD') { res.end(); return true; }
    const stream = fs.createReadStream(entry.unpackedFile, { highWaterMark: smbHwm });
    const tracker = trackLoadStream(req, res, loadSession, '/' + entry.fullRel, stat.size);
    stream.on('data', c => tracker.chunk(c.length));
    stream.on('error', e => { tracker.fail(); if (!res.destroyed) res.destroy(e); });
    stream.pipe(res);
    return true;
  }

  const ext = path.extname(entry.fullRel).toLowerCase();
  const contentType = mimeMap[ext] || 'application/octet-stream';
  const etag = weakEtag(entry.size, archive.mtimeMs) + `-${entry.offset.toString(16)}`;
  const range = req.headers.range;
  const compressible = !range && entry.size >= 1024 && compressibleCt.test(contentType);
  if (!range && etagMatches(req, etag)) {
    res.writeHead(304, { ETag: etag, 'Cache-Control': cache, ...(compressible ? { Vary: 'Accept-Encoding' } : {}), ...extraHeaders });
    res.end();
    return true;
  }
  const headers = { 'Content-Type': contentType, 'Cache-Control': cache, ETag: etag, 'Accept-Ranges': 'bytes', ...(compressible ? { Vary: 'Accept-Encoding' } : {}), ...extraHeaders };
  const absStart = archive.dataOffset + entry.offset;

  if (entry.size === 0) {
    res.writeHead(200, { ...headers, 'Content-Length': 0 });
    res.end();
    return true;
  }
  if (range) {
    const m = /bytes=(\d*)-(\d*)/.exec(range);
    if (m) {
      const start = m[1] ? Number(m[1]) : 0;
      const end = m[2] ? Math.min(Number(m[2]), entry.size - 1) : entry.size - 1;
      if (start <= end && start < entry.size) {
        res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${entry.size}`, 'Content-Length': end - start + 1 });
        const stream = fs.createReadStream(archive.asarFile, { start: absStart + start, end: absStart + end, highWaterMark: smbHwm });
        const tracker = trackLoadStream(req, res, loadSession, '/' + entry.fullRel, entry.size, start);
        stream.on('data', c => tracker.chunk(c.length));
        stream.on('error', e => { tracker.fail(); if (!res.destroyed) res.destroy(e); });
        stream.pipe(res);
        return true;
      }
    }
    res.writeHead(416, { 'Content-Range': `bytes */${entry.size}` });
    res.end();
    return true;
  }
  if (compressible && req.method === 'GET' && acceptsGzip(req)) {
    res.writeHead(200, { ...headers, 'Content-Encoding': 'gzip' });
    const stream = fs.createReadStream(archive.asarFile, { start: absStart, end: absStart + entry.size - 1, highWaterMark: smbHwm });
    const gz = zlib.createGzip({ level: 6 });
    const tracker = trackLoadStream(req, res, loadSession, '/' + entry.fullRel, entry.size);
    stream.on('data', c => tracker.chunk(c.length));
    stream.on('error', e => { tracker.fail(); gz.destroy(); if (!res.destroyed) res.destroy(e); });
    gz.on('error', e => { tracker.fail(); stream.destroy(); if (!res.destroyed) res.destroy(e); });
    stream.pipe(gz).pipe(res);
    return true;
  }
  res.writeHead(200, { ...headers, 'Content-Length': entry.size });
  if (req.method === 'HEAD') { res.end(); return true; }
  const stream = fs.createReadStream(archive.asarFile, { start: absStart, end: absStart + entry.size - 1, highWaterMark: smbHwm });
  const tracker = trackLoadStream(req, res, loadSession, '/' + entry.fullRel, entry.size);
  stream.on('data', c => tracker.chunk(c.length));
  stream.on('error', e => { tracker.fail(); if (!res.destroyed) res.destroy(e); });
  stream.pipe(res);
  return true;
}
