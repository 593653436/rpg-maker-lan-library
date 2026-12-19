// mist: Ren'Py 8.x 通用网页适配层（Phase 1 轻量 game.zip + Progressive Download + 存档桥
// + Phase 2A RPA 零解压索引 + Phase 2B 原生 DLL 汉化壳剔除与纯 Python 翻译覆盖层挂载）。
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { loadRpaArchive, lookupRpaEntry, readRpaEntryBuffer, readRpaEntryHead, serveRpaEntry, clearRpaCache } from './renpy-rpa.mjs';

export const RENPY_ENGINE = 'renpy';
export const RENPY_RUNTIME = 'renpy-web';
export const RENPY_SAVE_NAME_RE = /^(?:persistent|[A-Za-z0-9._-]{1,96}\.save)$/;

const IMAGE_EXT = /\.(?:png|jpe?g|webp|avif|gif|bmp|svg)$/i;
const VIDEO_EXT = /\.(?:webm|mp4|ogv|mkv|avi|mpeg|mpg|m4v|mov|wmv)$/i;
const AUDIO_EXT = /\.(?:mp3|ogg|opus|wav|flac|mp2|m4a)$/i;
const MEDIA_EXT = /\.(?:png|jpe?g|webp|avif|gif|bmp|webm|mp4|ogv|mkv|avi|mpeg|mpg|m4v|mov|wmv|mp3|ogg|opus|wav|flac|mp2|m4a)$/i;
const SKIP_EXT = /\.(?:rpa|dll|so|dylib|exe|sh|bat|cmd|url|lnk|rpyb|bak|old|orig|tmp|log|zip|7z|rar|psd|xcf|ai|clip|kra|blend|sai2?|pdf|xlsx#|docx|pptx|ds_store)$/i;
const ZIP_SKIP_DIRS = new Set(['saves', '__pycache__', '.git']);
const SMALL_GUI_MAX = 512 * 1024;
const SMALL_SFX_MAX = 256 * 1024;
const HAS_NATIVE_CRC32 = typeof zlib.crc32 === 'function';

const CRC32_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32Buf(buf) {
  if (HAS_NATIVE_CRC32) return zlib.crc32(buf) >>> 0;
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) crc = (crc >>> 8) ^ CRC32_TABLE[(crc ^ buf[i]) & 0xff];
  return (crc ^ 0xffffffff) >>> 0;
}

const zipPendingBuilds = new Map();
const rpaSetCache = new Map();

export function clearRenpyCache(gameId = null, sourceDir = null) {
  if (sourceDir) {
    rpaSetCache.delete(path.resolve(sourceDir));
    clearRpaCache(path.resolve(sourceDir));
  } else if (!gameId) {
    rpaSetCache.clear();
    clearRpaCache();
  }
}

async function runBatch(items, limit, fn) {
  const out = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const i = cursor++;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

// 快速解析 PNG / WebP / JPEG 像素尺寸（无需解码全图），供 renpyweb_remote_files.txt 使用。
export function readImageDimsQuick(buf) {
  if (!buf || buf.length < 16) return null;
  // PNG
  if (buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    const w = buf.readUInt32BE(16), h = buf.readUInt32BE(20);
    if (w > 0 && h > 0 && w <= 32768 && h <= 32768) return [w, h];
  }
  // BMP
  if (buf.length >= 26 && buf[0] === 0x42 && buf[1] === 0x4d) {
    const w = buf.readInt32LE(18), h = Math.abs(buf.readInt32LE(22));
    if (w > 0 && h > 0 && w <= 32768 && h <= 32768) return [w, h];
  }
  // GIF
  if (buf.length >= 10 && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) {
    const w = buf.readUInt16LE(6), h = buf.readUInt16LE(8);
    if (w > 0 && h > 0 && w <= 32768 && h <= 32768) return [w, h];
  }
  // WebP
  if (buf.length >= 30 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    const chunk = buf.subarray(12, 16).toString('ascii');
    if (chunk === 'VP8X' && buf.length >= 30) {
      const w = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
      const h = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
      if (w > 0 && h > 0) return [w, h];
    } else if (chunk === 'VP8L' && buf.length >= 25 && buf[20] === 0x2f) {
      const b = buf.readUInt32LE(21);
      const w = (b & 0x3fff) + 1;
      const h = ((b >>> 14) & 0x3fff) + 1;
      if (w > 0 && h > 0) return [w, h];
    } else if (chunk === 'VP8 ' && buf.length >= 30 && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
      const w = buf.readUInt16LE(26) & 0x3fff;
      const h = buf.readUInt16LE(28) & 0x3fff;
      if (w > 0 && h > 0) return [w, h];
    }
  }
  // JPEG
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let pos = 2;
    while (pos + 4 <= buf.length) {
      if (buf[pos] !== 0xff) break;
      while (pos < buf.length && buf[pos] === 0xff) pos++;
      if (pos >= buf.length) break;
      const marker = buf[pos++];
      if (marker === 0xd9 || marker === 0xda) break;
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (pos + 2 > buf.length) break;
      const segLen = buf.readUInt16BE(pos);
      if (segLen < 2 || pos + segLen > buf.length) break;
      if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) {
        if (segLen >= 7) {
          const h = buf.readUInt16BE(pos + 3);
          const w = buf.readUInt16BE(pos + 5);
          if (w > 0 && h > 0) return [w, h];
        }
        break;
      }
      pos += segLen;
    }
  }
  return null;
}

async function readFileHead(filePath, maxBytes = 65536) {
  const fh = await fsp.open(filePath, 'r');
  try {
    const stat = await fh.stat();
    const n = Math.min(maxBytes, stat.size);
    const buf = Buffer.alloc(n);
    if (n > 0) await fh.read(buf, 0, n, 0);
    return buf;
  } finally {
    await fh.close();
  }
}

// 剥离注入在 gui.rpy 等文件里的混淆 DLL 汉化加载块（init python:\n    exec(__import__("base64").b64decode(...))）。
// 仅在构建虚拟 game.zip 时内存处理，绝不修改 NAS 原文件。
const DLL_HOOK_RE = /\r?\n?init\s+python\s*:\s*\r?\n[ \t]+exec\(\s*__import__\(\s*['"]base64['"]\s*\)\.b64decode\(\s*['"][A-Za-z0-9+/=]{200,}['"]\s*\)\s*\)[ \t]*(?:\r?\n)?/g;

export function hasObfuscatedDllHook(text) {
  DLL_HOOK_RE.lastIndex = 0;
  return DLL_HOOK_RE.test(text);
}

export function stripObfuscatedDllHook(text) {
  DLL_HOOK_RE.lastIndex = 0;
  return text.replace(DLL_HOOK_RE, '\n# [mist] stripped native DLL loader for WebAssembly\n');
}

export async function detectRenpyProject(sourceDir) {
  const renpyDir = path.join(sourceDir, 'renpy');
  const gameDir = path.join(sourceDir, 'game');
  const rootIndex = path.join(sourceDir, 'index.html');
  const [rStat, gStat, idxStat] = await Promise.all([
    fsp.stat(renpyDir).catch(() => null),
    fsp.stat(gameDir).catch(() => null),
    fsp.stat(rootIndex).catch(() => null),
  ]);
  if (!rStat?.isDirectory() || !gStat?.isDirectory() || idxStat?.isFile()) return null;

  let title = '';
  let saveDirectory = '';
  const optionsPath = path.join(gameDir, 'options.rpy');
  const optionsText = await fsp.readFile(optionsPath, 'utf8').catch(() => null);
  if (optionsText) {
    const mTitle = /^\s*define\s+config\.name\s*=\s*(?:_\(\s*)?["']([^"'\r\n]+)["']/m.exec(optionsText);
    if (mTitle) title = mTitle[1].trim();
    const mSave = /^\s*define\s+config\.save_directory\s*=\s*["']([^"'\r\n]+)["']/m.exec(optionsText);
    if (mSave) saveDirectory = mSave[1].trim();
  }
  let renpyVersion = '';
  const vcText = await fsp.readFile(path.join(renpyDir, 'vc_version.py'), 'utf8').catch(() => null);
  if (vcText) {
    const mVer = /version\s*=\s*['"]([^'"]+)['"]/.exec(vcText);
    if (mVer) renpyVersion = mVer[1];
  }

  const gameEntries = await fsp.readdir(gameDir, { withFileTypes: true }).catch(() => []);
  const rpaFiles = gameEntries.filter(e => e.isFile() && /\.rpa$/i.test(e.name)).map(e => e.name).sort();
  const hasDll = Boolean((await fsp.stat(path.join(gameDir, 'cache', 'windows', 'x86_64', 'translation.dll')).catch(() => null))?.isFile());

  return {
    kind: 'renpy',
    engine: RENPY_ENGINE,
    runtime: RENPY_RUNTIME,
    webRoot: '.',
    title,
    saveDirectory,
    renpyVersion,
    rpaFiles,
    hasDllHook: hasDll,
  };
}

export async function loadRenpyRpaArchives(sourceDir) {
  const key = path.resolve(sourceDir);
  const gameDir = path.join(key, 'game');
  const entries = await fsp.readdir(gameDir, { withFileTypes: true }).catch(() => []);
  const rpaNames = entries.filter(e => e.isFile() && /\.rpa$/i.test(e.name)).map(e => e.name).sort();
  if (!rpaNames.length) return [];

  const cached = rpaSetCache.get(key);
  if (cached && cached.names.join('|') === rpaNames.join('|')) {
    return cached.archives;
  }
  const archives = [];
  for (const name of rpaNames) {
    try {
      const arc = await loadRpaArchive(path.join(gameDir, name));
      archives.push(arc);
    } catch (err) {
      console.error('[renpy-rpa] 索引失败', name, err.message);
    }
  }
  rpaSetCache.set(key, { names: rpaNames, archives });
  return archives;
}

function renpyCoverPriority(rel) {
  const lower = rel.toLowerCase();
  const base = path.posix.basename(lower).replace(/\.[^.]+$/, '');
  if (/(?:main_menu|title|cover|poster|keyvisual|banner|splash)/.test(base)) return 0;
  if (lower.startsWith('game/gui/') && !/(?:button|bar|slider|scrollbar|skip|frame|textbox|nvl|phone|icon)/.test(lower)) return 1;
  if (lower.startsWith('game/images/')) return 2;
  if (base === 'window_icon' || lower.startsWith('game/gui/')) return 3;
  return 4;
}

export async function findRenpyCoverCandidates(sourceDir, limit = 80) {
  const gameDir = path.join(sourceDir, 'game');
  const found = new Map();
  const skipDirs = new Set(['saves', 'cache', 'audio', 'videos', 'tl', 'libs', '__pycache__']);

  async function walk(dir, rel, depth) {
    if (found.size >= 250) return;
    const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
    entries.sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }));
    let filesHere = 0;
    for (const e of entries) {
      if (e.name.startsWith('.') || e.name.startsWith('_')) continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (depth < 3 && !skipDirs.has(e.name.toLowerCase())) {
          await walk(path.join(dir, e.name), r, depth + 1);
        }
        continue;
      }
      if (!e.isFile() || !IMAGE_EXT.test(e.name) || /\.svg$/i.test(e.name)) continue;
      if (filesHere >= 16) continue;
      const stat = await fsp.stat(path.join(dir, e.name)).catch(() => null);
      if (!stat?.isFile() || stat.size < 64) continue;
      const fullRel = `game/${r}`;
      found.set(fullRel.toLowerCase(), {
        path: fullRel,
        size: stat.size,
        encrypted: false,
        priority: renpyCoverPriority(fullRel),
      });
      filesHere++;
      if (found.size >= 250) break;
    }
  }
  await walk(gameDir, '', 0);

  // 同步扫描 .rpa 归档内的候选图（Phase 2A 零解压）
  if (found.size < 250) {
    const archives = await loadRenpyRpaArchives(sourceDir);
    for (const arc of archives) {
      for (const entry of arc.entries.values()) {
        if (!IMAGE_EXT.test(entry.rel) || /\.svg$/i.test(entry.rel) || entry.size < 64) continue;
        const fullRel = `game/${entry.rel}`;
        const key = fullRel.toLowerCase();
        if (found.has(key)) continue;
        found.set(key, {
          path: fullRel,
          size: entry.size,
          encrypted: false,
          priority: renpyCoverPriority(fullRel),
        });
        if (found.size >= 250) break;
      }
      if (found.size >= 250) break;
    }
  }

  return [...found.values()]
    .sort((a, b) => a.priority - b.priority || b.size - a.size || a.path.localeCompare(b.path))
    .slice(0, limit)
    .map(({ priority, ...x }) => x);
}

// 从 game/<rel>（优先 overlay → 磁盘 → .rpa 归档）返回封面或按需媒体资源。
export async function serveRenpyGameAsset(req, res, { sourceDir, overlayDir = null, relPath, mimeTable, serveFileFn, cacheControl = 'public, max-age=86400' }) {
  const norm = String(relPath || '').replaceAll('\\', '/').replace(/^\/+/, '');
  if (!norm || norm.split('/').some(p => !p || p === '.' || p === '..')) {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('路径无效');
  }
  const ext = path.extname(norm).toLowerCase();
  const contentType = mimeTable[ext] || 'application/octet-stream';

  // 1) Overlay 优先
  if (overlayDir) {
    const ovRoot = path.join(overlayDir, 'game');
    const ovFile = path.resolve(ovRoot, norm);
    if (ovFile.startsWith(path.resolve(ovRoot) + path.sep)) {
      const st = await fsp.stat(ovFile).catch(() => null);
      if (st?.isFile()) {
        return serveFileFn(req, res, ovRoot, '/' + norm, cacheControl, null, {}, false, st);
      }
    }
  }

  // 2) NAS 原始 game/ 目录散文件
  const gameRoot = path.join(sourceDir, 'game');
  const diskFile = path.resolve(gameRoot, norm);
  if (diskFile.startsWith(path.resolve(gameRoot) + path.sep)) {
    const st = await fsp.stat(diskFile).catch(() => null);
    if (st?.isFile()) {
      return serveFileFn(req, res, gameRoot, '/' + norm, cacheControl, null, {}, false, st);
    }
  }

  // 3) RPA 归档零解压切片
  const archives = await loadRenpyRpaArchives(sourceDir);
  for (const arc of archives) {
    const entry = lookupRpaEntry(arc, norm);
    if (entry) {
      return serveRpaEntry(req, res, arc, entry, contentType, cacheControl);
    }
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  return res.end('文件不存在');
}

// 构造标准 PKZIP 缓冲区（纯 Node.js，支持 UTF-8 文件名与 DEFLATE/STORE 混合压缩）。
function buildZipBuffer(items) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const item of items) {
    const nameBuf = Buffer.from(item.name, 'utf8');
    const raw = item.data;
    const crc = crc32Buf(raw);
    const shouldDeflate = item.compress !== false && raw.length >= 128 && !/\.(?:png|jpe?g|webp|avif|gif|mp3|ogg|opus|mp4|webm|woff2)$/i.test(item.name);
    const payload = shouldDeflate ? zlib.deflateRawSync(raw, { level: 6 }) : raw;
    const method = shouldDeflate && payload.length < raw.length ? 8 : 0;
    const finalData = method === 8 ? payload : raw;

    const lfh = Buffer.alloc(30 + nameBuf.length);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0x0800, 6); // UTF-8
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(0, 10);
    lfh.writeUInt16LE(0x5421, 12);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(finalData.length, 18);
    lfh.writeUInt32LE(raw.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);
    nameBuf.copy(lfh, 30);

    localParts.push(lfh, finalData);

    const cdh = Buffer.alloc(46 + nameBuf.length);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0x0800, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt16LE(0, 12);
    cdh.writeUInt16LE(0x5421, 14);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(finalData.length, 20);
    cdh.writeUInt32LE(raw.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt16LE(0, 34);
    cdh.writeUInt16LE(0, 36);
    cdh.writeUInt32LE(0, 38);
    cdh.writeUInt32LE(offset, 42);
    nameBuf.copy(cdh, 46);

    centralParts.push(cdh);
    offset += lfh.length + finalData.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(items.length, 8);
  eocd.writeUInt16LE(items.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

function classifyRemoteAsset(rel, size) {
  const lower = rel.toLowerCase();
  if (VIDEO_EXT.test(lower)) return 'video';
  if (AUDIO_EXT.test(lower)) {
    // 较小的短音效保留在 game.zip，避免初次点击无声；长音频/语音/BGM 走按需拉取
    const isSfx = /(?:^|\/)(?:sfx|se|sound|ui)\//.test(lower) && size <= SMALL_SFX_MAX;
    if (isSfx) return null;
    if (/(?:^|\/)voice\//.test(lower)) return 'voice';
    return 'music';
  }
  if (IMAGE_EXT.test(lower)) {
    if (lower.endsWith('.svg')) return null;
    // 小体积 GUI 贴图留在 game.zip 确保主菜单秒开无占位闪烁
    if (lower.startsWith('gui/') && size <= SMALL_GUI_MAX) return null;
    return 'image';
  }
  return null;
}

const MIST_WEB_COMPAT_RPY = `# mist: Ren'Py Web 服务端兼容引导（仅存于虚拟 game.zip，不改原目录）
init -999 python in _mist_web:
    import sys as _sys, types as _types
    import renpy as _renpy
    if getattr(_renpy, "emscripten", False):
        _renpy.config.web_video_base = "./game"
        # 屏蔽 urllib3 v2 / requests 在无 _ssl 的 Emscripten 环境导入崩溃（如遥测/版本检查脚本）
        if "urllib3.contrib.emscripten" not in _sys.modules:
            _ue = _types.ModuleType("urllib3.contrib.emscripten")
            _ue.inject_into_urllib3 = lambda: None
            _sys.modules["urllib3.contrib.emscripten"] = _ue
        try:
            import _ssl as _test_ssl
        except Exception:
            if "ssl" not in _sys.modules:
                _sl = _types.ModuleType("ssl")
                class SSLError(OSError): pass
                class SSLContext(object):
                    def __init__(self, *a, **kw): self.check_hostname = False; self.verify_mode = 0
                    def load_verify_locations(self, *a, **kw): pass
                    def set_ciphers(self, *a, **kw): pass
                    def wrap_socket(self, sock, *a, **kw): return sock
                _sl.SSLError = SSLError
                _sl.SSLContext = SSLContext
                _sl.CERT_NONE = 0
                _sl.CERT_OPTIONAL = 1
                _sl.CERT_REQUIRED = 2
                _sl.PROTOCOL_TLS_CLIENT = 16
                _sl.PROTOCOL_TLS = 2
                _sl.create_default_context = lambda *a, **kw: SSLContext()
                _sl._create_unverified_context = lambda *a, **kw: SSLContext()
                _sl.__getattr__ = lambda name: 0
                _sys.modules["ssl"] = _sl
            if "requests" not in _sys.modules:
                _rq = _types.ModuleType("requests")
                _ex = _types.ModuleType("requests.exceptions")
                class RequestException(Exception): pass
                class ConnectionError(RequestException): pass
                class Timeout(RequestException): pass
                class HTTPError(RequestException): pass
                _ex.RequestException = RequestException
                _ex.ConnectionError = ConnectionError
                _ex.Timeout = Timeout
                _ex.HTTPError = HTTPError
                _rq.exceptions = _ex
                _rq.RequestException = RequestException
                _rq.ConnectionError = ConnectionError
                _rq.Timeout = Timeout
                _rq.HTTPError = HTTPError
                def _offline_req(*a, **kw):
                    raise ConnectionError("Offline in WebAssembly")
                for _m in ("request", "get", "post", "put", "delete", "head", "patch", "options"):
                    setattr(_rq, _m, _offline_req)
                class Session(object):
                    def __init__(self): self.headers = {}; self.proxies = {}; self.cookies = {}; self.auth = None; self.verify = True
                    def mount(self, *a, **kw): pass
                    def __enter__(self): return self
                    def __exit__(self, *a): pass
                    def close(self): pass
                for _m in ("request", "get", "post", "put", "delete", "head", "patch", "options"):
                    setattr(Session, _m, lambda self, *a, **kw: _offline_req())
                _rq.Session = Session
                _rq.session = Session
                _rq.__path__ = []
                class _DummyReqCls(object):
                    def __init__(self, *a, **kw): pass
                    def __call__(self, *a, **kw): return self
                for _sub in ("auth", "adapters", "models", "structures", "cookies", "utils", "status_codes"):
                    _sm = _types.ModuleType("requests." + _sub)
                    _sm.__getattr__ = lambda name: _DummyReqCls
                    setattr(_rq, _sub, _sm)
                    _sys.modules["requests." + _sub] = _sm
                _sys.modules["requests"] = _rq
                _sys.modules["requests.exceptions"] = _ex
        try:
            import _ctypes as _test_ctypes
        except Exception:
            if "ctypes" not in _sys.modules:
                _ct = _types.ModuleType("ctypes")
                _ctw = _types.ModuleType("ctypes.wintypes")
                class _DummyC(object):
                    def __init__(self, *a, **kw): self.value = a[0] if a else 0
                    def __getattr__(self, k): return _DummyC()
                    def __call__(self, *a, **kw): return _DummyC()
                _ct.__getattr__ = lambda name: _DummyC
                _ctw.__getattr__ = lambda name: _DummyC
                _ct.wintypes = _ctw
                _ct.windll = _DummyC()
                _ct.cdll = _DummyC()
                _ct.CDLL = lambda *a, **kw: _DummyC()
                _ct.WinDLL = lambda *a, **kw: _DummyC()
                _ct.byref = lambda x: x
                _ct.pointer = lambda x: x
                _ct.POINTER = lambda x: _DummyC
                _ct.Structure = object
                _ct.Union = object
                _sys.modules["ctypes"] = _ct
                _sys.modules["ctypes.wintypes"] = _ctw

init 999 python in _mist_web:
    import renpy as _renpy
    if getattr(_renpy, "emscripten", False):
        import emscripten as _emscripten
        def _mist_notify_save(*args, **kwargs):
            try:
                _emscripten.run_script("window.__mistRenpySyncSaves && window.__mistRenpySyncSaves();")
            except Exception:
                pass
        try:
            _orig_save_persistent = _renpy.persistent.save
            def _mist_save_persistent(*a, **kw):
                rv = _orig_save_persistent(*a, **kw)
                _mist_notify_save()
                return rv
            _renpy.persistent.save = _mist_save_persistent
        except Exception:
            pass
`;

// 生成并缓存某款 Ren'Py 游戏的轻量 game.zip（仅含引擎脚本 + 游戏脚本/GUI/覆盖层 + renpyweb_remote_files.txt）。
export async function buildRenpyGameZip({ gameId, sourceDir, engineDir, overlayDir = null, cacheDir }) {
  const outDir = path.join(cacheDir, gameId);
  const outZip = path.join(outDir, 'game.zip');
  const metaFile = path.join(outDir, 'meta.json');

  // 轻量变更指纹：sourceDir/game mtime + overlayDir mtime + engineDir mtime
  const gameDir = path.join(sourceDir, 'game');
  const [gStat, eStat, ovStat] = await Promise.all([
    fsp.stat(gameDir).catch(() => null),
    fsp.stat(engineDir).catch(() => null),
    overlayDir ? fsp.stat(path.join(overlayDir, 'game')).catch(() => null) : Promise.resolve(null),
  ]);
  if (!gStat?.isDirectory()) throw Object.assign(new Error('RenPy game 目录不存在'), { status: 404 });
  if (!eStat?.isDirectory()) throw Object.assign(new Error('缺少共享 RenPy Web 引擎目录（data/renpy-runtime/engine）'), { status: 503 });

  let ovSig = 0;
  if (ovStat?.isDirectory()) {
    ovSig = ovStat.mtimeMs;
    const ovEntries = await fsp.readdir(path.join(overlayDir, 'game')).catch(() => []);
    for (const name of ovEntries) {
      const st = await fsp.stat(path.join(overlayDir, 'game', name)).catch(() => null);
      if (st) ovSig = Math.max(ovSig, st.mtimeMs);
    }
  }
  const sig = `${path.resolve(sourceDir)}|${gStat.mtimeMs}|${eStat.mtimeMs}|${ovSig}|v10`;
  const existingMeta = await fsp.readFile(metaFile, 'utf8').then(JSON.parse).catch(() => null);
  const existingZip = existingMeta?.sig === sig ? await fsp.stat(outZip).catch(() => null) : null;
  if (existingZip?.isFile() && existingZip.size > 0) {
    return { zipFile: outZip, stat: existingZip, meta: existingMeta };
  }

  let task = zipPendingBuilds.get(gameId);
  if (!task) {
    task = (async () => {
      const zipEntries = [];
      const addedZipNames = new Set();
      const addZip = (name, data) => {
        const norm = name.replaceAll('\\', '/').replace(/^\/+/, '');
        if (addedZipNames.has(norm.toLowerCase())) return;
        addedZipNames.add(norm.toLowerCase());
        zipEntries.push({ name: norm, data });
      };

      // 1) 打包共享 Ren'Py 8.5.2 Python 引擎（main.py + renpy/**）
      async function walkEngine(dir, rel) {
        const ents = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
        for (const e of ents) {
          const full = path.join(dir, e.name);
          const r = rel ? `${rel}/${e.name}` : e.name;
          if (e.isDirectory()) {
            if (e.name === '__pycache__') continue;
            await walkEngine(full, r);
          } else if (e.isFile()) {
            addZip(r, await fsp.readFile(full));
          }
        }
      }
      await walkEngine(engineDir, '');

      // 2) 收集 Overlay 文件（Phase 2B 中文翻译等，最高优先级）
      const overlayRelSet = new Set();
      if (ovStat?.isDirectory()) {
        const ovGame = path.join(overlayDir, 'game');
        async function walkOverlay(dir, rel) {
          const ents = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
          for (const e of ents) {
            const full = path.join(dir, e.name);
            const r = rel ? `${rel}/${e.name}` : e.name;
            if (e.isDirectory()) await walkOverlay(full, r);
            else if (e.isFile()) {
              overlayRelSet.add(r.toLowerCase());
              addZip(`game/${r}`, await fsp.readFile(full));
            }
          }
        }
        await walkOverlay(ovGame, '');
      }

      // 3) 收集 NAS game/ 散文件 + .rpa 归档文件（散文件优先于 .rpa）
      const diskFiles = new Map(); // lowerRel -> { rel, full, size }
      async function walkGame(dir, rel) {
        const ents = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
        for (const e of ents) {
          if (e.name.startsWith('.')) continue;
          const full = path.join(dir, e.name);
          const r = rel ? `${rel}/${e.name}` : e.name;
          if (e.isDirectory()) {
            if (ZIP_SKIP_DIRS.has(e.name.toLowerCase())) continue;
            // 跳过原生 DLL 汉化壳平台目录（cache/windows|linux|mac|android）
            if (rel.toLowerCase() === 'cache' && ['windows', 'linux', 'mac', 'android'].includes(e.name.toLowerCase())) continue;
            await walkGame(full, r);
          } else if (e.isFile()) {
            if (SKIP_EXT.test(e.name)) continue;
            if (rel.toLowerCase() === 'cache' && /\.dat$/i.test(e.name)) continue;
            const st = await fsp.stat(full).catch(() => null);
            if (!st?.isFile()) continue;
            diskFiles.set(r.toLowerCase(), { rel: r, full, size: st.size });
          }
        }
      }
      await walkGame(gameDir, '');

      const rpaEntries = new Map(); // lowerRel -> { rel, entry, size }
      const archives = await loadRenpyRpaArchives(sourceDir);
      for (const arc of archives) {
        for (const entry of arc.entries.values()) {
          const lower = entry.rel.toLowerCase();
          if (diskFiles.has(lower) || overlayRelSet.has(lower)) continue;
          if (SKIP_EXT.test(entry.rel)) continue;
          const topDir = lower.split('/')[0];
          if (ZIP_SKIP_DIRS.has(topDir)) continue;
          rpaEntries.set(lower, { rel: entry.rel, entry, size: entry.size });
        }
      }

      // 检测哪些 .rpy 含混淆 DLL 钩子，以便同时跳过其对应的 .rpyc 让引擎重新编译干净 .rpy
      const strippedRpyStems = new Set();
      const packedSmallDisk = [];
      const remoteTasks = []; // { rel, kind, source: 'disk'|'rpa', full?, entry?, size }

      const rpaFhs = new Map(); // rpaPath -> Promise<FileHandle>（并发复用同一句柄，避免 FD 泄漏）
      const getRpaFh = (rpaPath) => {
        let p = rpaFhs.get(rpaPath);
        if (!p) {
          p = fsp.open(rpaPath, 'r');
          rpaFhs.set(rpaPath, p);
        }
        return p;
      };
      try {
      for (const item of diskFiles.values()) {
        if (overlayRelSet.has(item.rel.toLowerCase())) continue;
        const remoteKind = classifyRemoteAsset(item.rel, item.size);
        if (remoteKind) {
          remoteTasks.push({ rel: item.rel, kind: remoteKind, source: 'disk', full: item.full, size: item.size });
        } else {
          packedSmallDisk.push(item);
        }
      }
      for (const item of rpaEntries.values()) {
        const remoteKind = classifyRemoteAsset(item.rel, item.size);
        if (remoteKind) {
          remoteTasks.push({ rel: item.rel, kind: remoteKind, source: 'rpa', entry: item.entry, size: item.size });
        } else {
          const fh = await getRpaFh(item.entry.rpaPath);
          const buf = await readRpaEntryBuffer(item.entry, fh);
          addZip(`game/${item.rel}`, buf);
        }
      }

      // 先处理 .rpy 文件（检测并剥离 DLL 钩子）
      for (const item of packedSmallDisk) {
        if (!/\.rpy$/i.test(item.rel)) continue;
        const raw = await fsp.readFile(item.full, 'utf8');
        if (hasObfuscatedDllHook(raw)) {
          strippedRpyStems.add(item.rel.toLowerCase().replace(/\.rpy$/i, ''));
          addZip(`game/${item.rel}`, Buffer.from(stripObfuscatedDllHook(raw), 'utf8'));
        } else {
          addZip(`game/${item.rel}`, Buffer.from(raw, 'utf8'));
        }
      }
      // 再处理其余非 .rpy 小文件（跳过被剥离钩子的对应 .rpyc）
      await runBatch(packedSmallDisk, 16, async (item) => {
        if (/\.rpy$/i.test(item.rel)) return;
        if (/\.rpyc$/i.test(item.rel) && strippedRpyStems.has(item.rel.toLowerCase().replace(/\.rpyc$/i, ''))) return;
        const buf = await fsp.readFile(item.full);
        addZip(`game/${item.rel}`, buf);
      });

      // 4) 并发读取远程图片头尺寸（先读 512B 覆盖 99% PNG/WebP/BMP/GIF，仅 JPEG 大 EXIF 回退 64KB）
      const remoteLines = [];
      const remoteResults = await runBatch(remoteTasks, 32, async (t) => {
        if (t.kind === 'video') return { rel: t.rel, meta: 'video -' };
        if (t.kind === 'music') return { rel: t.rel, meta: 'music -' };
        if (t.kind === 'voice') return { rel: t.rel, meta: 'voice -' };
        let dims = null;
        try {
          if (t.source === 'rpa') {
            const fh = await getRpaFh(t.entry.rpaPath);
            const head = await readRpaEntryHead(t.entry, 512, fh);
            dims = readImageDimsQuick(head);
            if (!dims && t.size > 512) {
              dims = readImageDimsQuick(await readRpaEntryHead(t.entry, 65536, fh));
            }
          } else {
            const head = await readFileHead(t.full, 512);
            dims = readImageDimsQuick(head);
            if (!dims && t.size > 512) {
              dims = readImageDimsQuick(await readFileHead(t.full, 65536));
            }
          }
        } catch {}
        const [w, h] = dims || [1920, 1080];
        return { rel: t.rel, meta: `image ${w},${h}` };
      });
      remoteResults.sort((a, b) => a.rel.localeCompare(b.rel));
      for (const r of remoteResults) {
        remoteLines.push(r.rel, r.meta);
      }
      addZip('game/renpyweb_remote_files.txt', Buffer.from(remoteLines.join('\n') + (remoteLines.length ? '\n' : ''), 'utf8'));
      addZip('game/00_mist_web_compat.rpy', Buffer.from(MIST_WEB_COMPAT_RPY, 'utf8'));

      const zipBuf = buildZipBuffer(zipEntries);
      await fsp.mkdir(outDir, { recursive: true });
      const tmpZip = `${outZip}.${crypto.randomUUID()}.tmp`;
      await fsp.writeFile(tmpZip, zipBuf);
      await fsp.rename(tmpZip, outZip);

      const meta = {
        sig,
        builtAt: new Date().toISOString(),
        zipBytes: zipBuf.length,
        zipEntries: zipEntries.length,
        remoteFiles: remoteResults.length,
        strippedDllHooks: [...strippedRpyStems],
        overlayFiles: overlayRelSet.size,
      };
      await fsp.writeFile(metaFile, JSON.stringify(meta, null, 2), 'utf8');
      const stat = await fsp.stat(outZip);
      return { zipFile: outZip, stat, meta };
      } finally {
        for (const p of rpaFhs.values()) {
          await p.then(fh => fh.close()).catch(() => {});
        }
      }
    })().finally(() => { zipPendingBuilds.delete(gameId); });
    zipPendingBuilds.set(gameId, task);
  }
  return await task;
}

// ── 双层存档桥：NAS game/saves/（只读基线）+ 用户服务器独立存档（data/user-saves/<user>/<gameId>/renpy/）──
export async function listRenpySaves(sourceDir, userSaveRoot = null) {
  const map = new Map(); // name -> { name, size, mtimeMs, source }
  const nasSaveDir = path.join(sourceDir, 'game', 'saves');
  const nasEntries = await fsp.readdir(nasSaveDir, { withFileTypes: true }).catch(() => []);
  for (const e of nasEntries) {
    if (!e.isFile() || !RENPY_SAVE_NAME_RE.test(e.name)) continue;
    const st = await fsp.stat(path.join(nasSaveDir, e.name)).catch(() => null);
    if (st?.isFile()) map.set(e.name, { name: e.name, size: st.size, mtimeMs: Math.trunc(st.mtimeMs), source: 'nas' });
  }
  if (userSaveRoot) {
    const uDir = path.join(userSaveRoot, 'renpy');
    const deleted = await fsp.readFile(path.join(uDir, '.deleted.json'), 'utf8').then(JSON.parse).catch(() => []);
    if (Array.isArray(deleted)) for (const name of deleted) map.delete(name);
    const uEntries = await fsp.readdir(uDir, { withFileTypes: true }).catch(() => []);
    for (const e of uEntries) {
      if (!e.isFile() || !RENPY_SAVE_NAME_RE.test(e.name)) continue;
      const st = await fsp.stat(path.join(uDir, e.name)).catch(() => null);
      if (st?.isFile()) map.set(e.name, { name: e.name, size: st.size, mtimeMs: Math.trunc(st.mtimeMs), source: 'user' });
    }
  }
  return [...map.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export async function readRenpySaveFile(sourceDir, userSaveRoot, name) {
  if (!RENPY_SAVE_NAME_RE.test(name)) throw Object.assign(new Error('存档名无效'), { status: 400 });
  if (userSaveRoot) {
    const uDir = path.join(userSaveRoot, 'renpy');
    const deleted = await fsp.readFile(path.join(uDir, '.deleted.json'), 'utf8').then(JSON.parse).catch(() => []);
    if (Array.isArray(deleted) && deleted.includes(name)) return null;
    const uBuf = await fsp.readFile(path.join(uDir, name)).catch(() => null);
    if (uBuf !== null) return uBuf;
  }
  return await fsp.readFile(path.join(sourceDir, 'game', 'saves', name)).catch(() => null);
}

export async function writeRenpySaveFile(userSaveRoot, name, buf, { serializeSaveWrite, atomicWriteSave }) {
  if (!RENPY_SAVE_NAME_RE.test(name)) throw Object.assign(new Error('存档名无效'), { status: 400 });
  const uDir = path.join(userSaveRoot, 'renpy');
  const target = path.join(uDir, name);
  const delFile = path.join(uDir, '.deleted.json');
  await serializeSaveWrite(path.resolve(target), async () => {
    await atomicWriteSave(target, buf);
  });
  await serializeSaveWrite(path.resolve(delFile), async () => {
    const list = await fsp.readFile(delFile, 'utf8').then(JSON.parse).catch(() => []);
    if (Array.isArray(list) && list.includes(name)) {
      await atomicWriteSave(delFile, Buffer.from(JSON.stringify(list.filter(x => x !== name)), 'utf8'));
    }
  });
}

export async function removeRenpySaveFile(userSaveRoot, name, { serializeSaveWrite, atomicWriteSave }) {
  if (!RENPY_SAVE_NAME_RE.test(name)) throw Object.assign(new Error('存档名无效'), { status: 400 });
  const uDir = path.join(userSaveRoot, 'renpy');
  await fsp.rm(path.join(uDir, name), { force: true }).catch(() => {});
  const delFile = path.join(uDir, '.deleted.json');
  await serializeSaveWrite(path.resolve(delFile), async () => {
    const list = await fsp.readFile(delFile, 'utf8').then(JSON.parse).catch(() => []);
    const set = new Set(Array.isArray(list) ? list : []);
    set.add(name);
    await atomicWriteSave(delFile, Buffer.from(JSON.stringify([...set]), 'utf8'));
  });
}

// 渲染单个 Ren'Py 游戏的 HTML 启动页（共享 /renpy-runtime/ WASM + CJK 字体注入 + 双向存档桥）。
export function renderRenpyIndexHtml(game) {
  const esc = (s = '') => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const ver = encodeURIComponent(game.updatedAt || game.createdAt || '1');
  const presplash = game.cover ? `/covers/${game.id}?v=${ver}` : `/renpy-runtime/web-presplash.jpg`;
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
  <meta name="theme-color" content="#000000">
  <title>${esc(game.title)}</title>
  <style>
    html,body{margin:0;padding:0;width:100%;height:100%;background:#000;overflow:hidden;overscroll-behavior:none;font-family:sans-serif}
    #canvas,#overlayDiv{position:absolute;inset:0;width:100%;height:100%;border:0 none}
    #canvas{background:#000}
    .visible{visibility:visible;opacity:1;transition:opacity .1s linear}
    .hidden{visibility:hidden;opacity:0;transition:visibility 0s .25s,opacity .25s linear}
    #statusDiv,#inputDiv{background:rgba(0,0,0,.78);width:min(520px,86vw);margin:auto;padding:12px 16px;position:absolute;top:0;left:0;right:0;border-radius:0 0 8px 8px;z-index:20;pointer-events:none}
    #inputDiv{pointer-events:auto}
    #statusTextDiv{overflow:auto;max-height:36vh;color:#ddd;font-size:13px;line-height:1.5}
    #statusProgress{display:none;width:100%;margin-top:8px}
    #inputPrompt{color:#eee;font-size:18px;margin:8px 0}
    #inputText{width:100%;font-size:18px;padding:6px;background:#111;color:#fff;border:1px solid #555;box-sizing:border-box}
    #ContextContainer{position:absolute;left:0;top:0;color:#fff;z-index:15;display:none}
    #presplash{position:absolute;inset:0;margin:auto;width:100%;height:100%;object-fit:contain;background:#000;z-index:5}
  </style>
</head>
<body>
  <canvas id="canvas" oncontextmenu="event.preventDefault()" tabindex="-1"></canvas>
  <div id="overlayDiv"></div>
  <img id="presplash" src="${esc(presplash)}" onerror="this.style.display='none'">
  <div id="ContextContainer"><a id="ContextButton">&#8801;</a><div id="ContextMenu" style="display:none"><input id="ID_SavegamesImport" type="file" style="display:none"></div></div>
  <div id="statusDiv" class="hidden"><div id="statusTextDiv"></div><progress id="statusProgress" value="0" max="100"></progress></div>
  <div id="inputDiv" class="hidden"><form id="inputForm"><div id="inputPrompt"></div><input id="inputText" type="text"></form></div>
  <script>
    // 使用 .pack 扩展名避免 IDM / Chrome 下载拦截器将 .zip fetch 劫持为 204 No Content
    window.gameZipURL = '/renpy-games/${game.id}/game.pack?v=${ver}';
    window.Module = window.Module || {};
    window.Module.locateFile = function(p) { return '/renpy-runtime/' + p; };
    window.Module.preRun = window.Module.preRun || [];
  </script>
  <script src="/renpy-runtime/renpy-pre.js"></script>
  <script>
    (function(){
      var SAVE_API = '/api/renpy-saves/${game.id}';
      var SAVE_DIR = '/home/web_user/.renpy/mist_saves';
      var SAVE_RE = /^(?:persistent|[A-Za-z0-9._-]{1,96}\\.save)$/;
      var canSave = true, readonlyNotified = false, syncTimer = null, syncing = false, pendingSync = false;
      var knownHashes = Object.create(null);

      function hashBytes(u8) {
        var h = 2166136261 >>> 0;
        for (var i = 0; i < u8.length; i++) { h ^= u8[i]; h = Math.imul(h, 16777619) >>> 0; }
        return u8.length + ':' + h.toString(16);
      }
      function notifyReadonly() {
        if (readonlyNotified) return;
        readonlyNotified = true;
        try { window.parent && window.parent.postMessage({ type: 'mist-save-registration-required' }, '*'); } catch (e) {}
      }

      // 1) 共享中文字体注入（浏览器强缓存一次，供全部 Ren'Py 游戏复用）
      window.Module.preRun.push(function() {
        Module.addRunDependency('mistCjkFont');
        fetch('/renpy-runtime/cjk-font.ttf').then(function(r) {
          if (!r.ok) return null;
          return r.arrayBuffer();
        }).then(function(ab) {
          if (ab && ab.byteLength > 1024) {
            var u8 = new Uint8Array(ab);
            try { FS.mkdirTree('/renpy/common'); } catch (e) {}
            FS.writeFile('/renpy/common/DejaVuSans.ttf', u8);
            FS.writeFile('/renpy/common/DejaVuSans-Bold.ttf', u8);
          }
        }).catch(function(e) { console.warn('[雾灯 RenPy 字体]', e); })
          .finally(function() { Module.removeRunDependency('mistCjkFont'); });
      });

      // 2) 服务端存档预载（位于 renpy-pre.js initFs 之后执行，先等待 IDBFS syncfs(true) 再以服务端基线覆盖）
      window.Module.preRun.push(function() {
        Module.addRunDependency('mistRenpySaves');
        var waitIdb = new Promise(function(resolve) {
          try { FS.syncfs(true, function() { resolve(); }); } catch (e) { resolve(); }
        });
        Promise.all([
          waitIdb,
          fetch(SAVE_API).then(function(r) { return r.ok ? r.json() : null; }).catch(function() { return null; })
        ]).then(async function(res) {
          var data = res[1];
          if (!data) return;
          canSave = data.canSave !== false;
          try { FS.mkdirTree(SAVE_DIR); } catch (e) {}
          try {
            var existing = FS.readdir(SAVE_DIR);
            for (var i = 0; i < existing.length; i++) {
              if (SAVE_RE.test(existing[i])) {
                try { FS.unlink(SAVE_DIR + '/' + existing[i]); } catch (e) {}
              }
            }
          } catch (e) {}
          var files = Array.isArray(data.files) ? data.files : [];
          await Promise.all(files.map(function(item) {
            return fetch(SAVE_API + '/' + encodeURIComponent(item.name)).then(function(r) {
              return r.ok ? r.arrayBuffer() : null;
            }).then(function(ab) {
              if (!ab) return;
              var u8 = new Uint8Array(ab);
              FS.writeFile(SAVE_DIR + '/' + item.name, u8);
              knownHashes[item.name] = hashBytes(u8);
            }).catch(function(){});
          }));
          console.info('[雾灯存档 RenPy] 已载入服务端存档 ' + files.length + ' 个（canSave=' + canSave + '）');
        }).catch(function(e) { console.error('[雾灯存档 RenPy]', e); })
          .finally(function() {
            try {
              var origSync = FS.syncfs.bind(FS);
              FS.syncfs = function(populate, cb) {
                return origSync(populate, function(err) {
                  if (!populate && !err) scheduleUpload();
                  if (cb) cb(err);
                });
              };
            } catch (e) {}
            Module.removeRunDependency('mistRenpySaves');
          });
      });

      async function uploadChangedSaves(keepalive) {
        if (syncing) { pendingSync = true; return; }
        syncing = true;
        try {
          var entries = [];
          try { entries = FS.readdir(SAVE_DIR); } catch (e) { return; }
          var current = Object.create(null);
          for (var i = 0; i < entries.length; i++) {
            var name = entries[i];
            if (!SAVE_RE.test(name)) continue;
            var u8 = FS.readFile(SAVE_DIR + '/' + name);
            var h = hashBytes(u8);
            current[name] = h;
            if (knownHashes[name] !== h) {
              if (!canSave) { notifyReadonly(); continue; }
              var r = await fetch(SAVE_API + '/' + encodeURIComponent(name), {
                method: 'PUT',
                headers: { 'Content-Type': 'application/octet-stream' },
                body: u8,
                keepalive: !!keepalive,
              });
              if (r.ok) knownHashes[name] = h;
            }
          }
          for (var oldName in knownHashes) {
            if (!Object.prototype.hasOwnProperty.call(current, oldName)) {
              if (!canSave) { notifyReadonly(); continue; }
              await fetch(SAVE_API + '/' + encodeURIComponent(oldName), { method: 'DELETE', keepalive: !!keepalive }).catch(function(){});
              delete knownHashes[oldName];
            }
          }
        } catch (e) { console.error('[雾灯存档 RenPy 同步失败]', e); }
        finally {
          syncing = false;
          if (pendingSync) { pendingSync = false; uploadChangedSaves(false); }
        }
      }

      function scheduleUpload() {
        if (syncTimer) clearTimeout(syncTimer);
        syncTimer = setTimeout(function() { uploadChangedSaves(false); }, 300);
      }
      window.__mistRenpySyncSaves = scheduleUpload;
      window.addEventListener('pagehide', function() { uploadChangedSaves(true); });
      window.addEventListener('beforeunload', function() { uploadChangedSaves(true); });

      if (typeof window.presplashEnd === 'function' && !window.presplashEnd.__mistWrapped) {
        var origEnd = window.presplashEnd;
        window.presplashEnd = function() {
          try { window.parent && window.parent.postMessage({ type: 'mist-game-ready' }, '*'); } catch (e) {}
          return origEnd.apply(this, arguments);
        };
        window.presplashEnd.__mistWrapped = true;
      }
    })();
  </script>
  <script async type="text/javascript" src="/renpy-runtime/renpy.js"></script>
</body>
</html>`;
}
