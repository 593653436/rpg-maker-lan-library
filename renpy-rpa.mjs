// mist: Ren'Py RPA-2.0 / RPA-3.0 归档零解压流式读取器。
// 仅在内存中解析文件尾部的 zlib + pickle 索引（通常几十 KB），按需通过文件偏移切片响应
// 单个资源（支持 206 Range / ETag / 304 / 前缀字节），避免在磁盘解压数 GB~十余 GB 原包。
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import zlib from 'node:zlib';

const SMB_STREAM_HWM = 256 * 1024;
const rpaCache = new Map();

function normalizeRpaRel(rel) {
  return String(rel || '')
    .replaceAll('\\', '/')
    .replace(/^\/+/, '')
    .replace(/\/+/g, '/');
}

function weakEtag(size, mtimeMs, tag = '') {
  return `W/"${size.toString(16)}-${Math.trunc(mtimeMs).toString(16)}${tag}"`;
}

function etagMatches(req, etag) {
  const inm = req?.headers?.['if-none-match'];
  if (!inm || !etag) return false;
  if (inm.trim() === '*') return true;
  const norm = (s) => s.trim().replace(/^W\//i, '');
  const target = norm(etag);
  return inm.split(',').some((part) => norm(part) === target);
}

// 精简 Python Pickle 协议 0–5 解析器：覆盖 RPA 索引使用的全部类型
// （dict / list / tuple / int / long / bytes / unicode / string / memo）。
export function parsePickleIndex(buf) {
  const stack = [];
  const marks = [];
  const memo = new Map();
  let nextMemo = 0;
  let pos = 0;
  const len = buf.length;

  const readLine = () => {
    const nl = buf.indexOf(0x0a, pos);
    if (nl < 0) throw new Error('Pickle 缺少换行符');
    const line = buf.subarray(pos, nl).toString('latin1').replace(/\r$/, '');
    pos = nl + 1;
    return line;
  };
  const readU8 = () => buf[pos++];
  const readU16LE = () => { const v = buf.readUInt16LE(pos); pos += 2; return v; };
  const readI32LE = () => { const v = buf.readInt32LE(pos); pos += 4; return v; };
  const readU32LE = () => { const v = buf.readUInt32LE(pos); pos += 4; return v; };
  const readU64LE = () => {
    const lo = buf.readUInt32LE(pos);
    const hi = buf.readUInt32LE(pos + 4);
    pos += 8;
    return hi * 4294967296 + lo;
  };
  const decodeSignedLE = (bytes) => {
    if (bytes.length === 0) return 0;
    let val = 0n;
    for (let i = bytes.length - 1; i >= 0; i--) {
      val = (val << 8n) | BigInt(bytes[i]);
    }
    if (bytes[bytes.length - 1] & 0x80) {
      val -= 1n << BigInt(bytes.length * 8);
    }
    const num = Number(val);
    return Number.isSafeInteger(num) ? num : val;
  };
  const unescapePythonString = (raw) => {
    let s = raw;
    if ((s.startsWith("'") && s.endsWith("'")) || (s.startsWith('"') && s.endsWith('"'))) {
      s = s.slice(1, -1);
    }
    return s.replace(/\\(x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8}|[0-7]{1,3}|[\\'"abfnrtv])/g, (_, esc) => {
      if (esc.startsWith('x') || esc.startsWith('u') || esc.startsWith('U')) {
        return String.fromCodePoint(parseInt(esc.slice(1), 16));
      }
      if (/^[0-7]{1,3}$/.test(esc)) return String.fromCharCode(parseInt(esc, 8));
      return ({ n: '\n', r: '\r', t: '\t', '\\': '\\', "'": "'", '"': '"', a: '\x07', b: '\b', f: '\f', v: '\v' })[esc] ?? esc;
    });
  };
  const popMark = () => {
    if (!marks.length) throw new Error('Pickle 缺少 MARK');
    const idx = marks.pop();
    return stack.splice(idx);
  };

  while (pos < len) {
    const op = buf[pos++];
    switch (op) {
      case 0x80: // PROTO
        readU8();
        break;
      case 0x95: // FRAME
        pos += 8;
        break;
      case 0x2e: // STOP '.'
        return stack.pop();
      case 0x28: // MARK '('
        marks.push(stack.length);
        break;
      case 0x7d: // EMPTY_DICT '}'
        stack.push({});
        break;
      case 0x64: { // DICT 'd'
        const items = popMark();
        const obj = {};
        for (let i = 0; i + 1 < items.length; i += 2) obj[items[i]] = items[i + 1];
        stack.push(obj);
        break;
      }
      case 0x5d: // EMPTY_LIST ']'
        stack.push([]);
        break;
      case 0x6c: // LIST 'l'
        stack.push(popMark());
        break;
      case 0x29: // EMPTY_TUPLE ')'
        stack.push([]);
        break;
      case 0x74: // TUPLE 't'
        stack.push(popMark());
        break;
      case 0x85: // TUPLE1
        stack.push([stack.pop()]);
        break;
      case 0x86: { // TUPLE2
        const b = stack.pop(), a = stack.pop();
        stack.push([a, b]);
        break;
      }
      case 0x87: { // TUPLE3
        const c = stack.pop(), b = stack.pop(), a = stack.pop();
        stack.push([a, b, c]);
        break;
      }
      case 0x61: { // APPEND 'a'
        const v = stack.pop();
        stack[stack.length - 1].push(v);
        break;
      }
      case 0x65: { // APPENDS 'e'
        const items = popMark();
        const list = stack[stack.length - 1];
        for (const it of items) list.push(it);
        break;
      }
      case 0x73: { // SETITEM 's'
        const v = stack.pop(), k = stack.pop();
        stack[stack.length - 1][k] = v;
        break;
      }
      case 0x75: { // SETITEMS 'u'
        const items = popMark();
        const obj = stack[stack.length - 1];
        for (let i = 0; i + 1 < items.length; i += 2) obj[items[i]] = items[i + 1];
        break;
      }
      case 0x4e: // NONE 'N'
        stack.push(null);
        break;
      case 0x88: // NEWTRUE
        stack.push(true);
        break;
      case 0x89: // NEWFALSE
        stack.push(false);
        break;
      case 0x4b: // BININT1 'K'
        stack.push(readU8());
        break;
      case 0x4d: // BININT2 'M'
        stack.push(readU16LE());
        break;
      case 0x4a: // BININT 'J'
        stack.push(readI32LE());
        break;
      case 0x49: { // INT 'I'
        const s = readLine();
        stack.push(s === '00' ? false : s === '01' ? true : Number(s));
        break;
      }
      case 0x4c: { // LONG 'L'
        const s = readLine().replace(/L$/i, '');
        const b = BigInt(s);
        const n = Number(b);
        stack.push(Number.isSafeInteger(n) ? n : b);
        break;
      }
      case 0x8a: { // LONG1
        const n = readU8();
        stack.push(decodeSignedLE(buf.subarray(pos, pos + n)));
        pos += n;
        break;
      }
      case 0x8b: { // LONG4
        const n = readI32LE();
        stack.push(decodeSignedLE(buf.subarray(pos, pos + n)));
        pos += n;
        break;
      }
      case 0x42: { // BINBYTES 'B'
        const n = readU32LE();
        stack.push(Buffer.from(buf.subarray(pos, pos + n)));
        pos += n;
        break;
      }
      case 0x43: { // SHORT_BINBYTES 'C'
        const n = readU8();
        stack.push(Buffer.from(buf.subarray(pos, pos + n)));
        pos += n;
        break;
      }
      case 0x8e: { // BINBYTES8
        const n = readU64LE();
        stack.push(Buffer.from(buf.subarray(pos, pos + n)));
        pos += n;
        break;
      }
      case 0x54: { // BINSTRING 'T'
        const n = readI32LE();
        stack.push(buf.subarray(pos, pos + n).toString('latin1'));
        pos += n;
        break;
      }
      case 0x55: { // SHORT_BINSTRING 'U'
        const n = readU8();
        stack.push(buf.subarray(pos, pos + n).toString('latin1'));
        pos += n;
        break;
      }
      case 0x53: // STRING 'S'
        stack.push(unescapePythonString(readLine()));
        break;
      case 0x56: // UNICODE 'V'
        stack.push(unescapePythonString(readLine()));
        break;
      case 0x58: { // BINUNICODE 'X'
        const n = readU32LE();
        stack.push(buf.subarray(pos, pos + n).toString('utf8'));
        pos += n;
        break;
      }
      case 0x8c: { // SHORT_BINUNICODE
        const n = readU8();
        stack.push(buf.subarray(pos, pos + n).toString('utf8'));
        pos += n;
        break;
      }
      case 0x8d: { // BINUNICODE8
        const n = readU64LE();
        stack.push(buf.subarray(pos, pos + n).toString('utf8'));
        pos += n;
        break;
      }
      case 0x70: { // PUT 'p'
        const id = Number(readLine());
        memo.set(id, stack[stack.length - 1]);
        break;
      }
      case 0x71: { // BINPUT 'q'
        memo.set(readU8(), stack[stack.length - 1]);
        break;
      }
      case 0x72: { // LONG_BINPUT 'r'
        memo.set(readU32LE(), stack[stack.length - 1]);
        break;
      }
      case 0x94: { // MEMOIZE
        memo.set(nextMemo++, stack[stack.length - 1]);
        break;
      }
      case 0x67: { // GET 'g'
        stack.push(memo.get(Number(readLine())));
        break;
      }
      case 0x68: { // BINGET 'h'
        stack.push(memo.get(readU8()));
        break;
      }
      case 0x6a: { // LONG_BINGET 'j'
        stack.push(memo.get(readU32LE()));
        break;
      }
      case 0x63: { // GLOBAL 'c' (e.g. _codecs.encode for Python 2 bytes in proto 2)
        const mod = readLine();
        const name = readLine();
        stack.push({ __global: `${mod}.${name}` });
        break;
      }
      case 0x52: { // REDUCE 'R'
        const args = stack.pop();
        const fn = stack.pop();
        if (fn?.__global === '_codecs.encode' && Array.isArray(args) && typeof args[0] === 'string') {
          stack.push(Buffer.from(args[0], 'latin1'));
        } else {
          stack.push(null);
        }
        break;
      }
      case 0x30: // POP '0'
        stack.pop();
        break;
      case 0x31: // POP_MARK '1'
        popMark();
        break;
      case 0x32: // DUP '2'
        stack.push(stack[stack.length - 1]);
        break;
      default:
        throw new Error(`不支持的 Pickle 操作码: 0x${op.toString(16)} @ ${pos - 1}`);
    }
  }
  return stack.pop();
}

function xorOffset(val, keyBig) {
  const big = typeof val === 'bigint' ? val : BigInt(val);
  return Number(big ^ keyBig);
}

export async function loadRpaArchive(rpaPath) {
  const stat = await fsp.stat(rpaPath);
  const cached = rpaCache.get(rpaPath);
  if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) return cached;

  const fh = await fsp.open(rpaPath, 'r');
  try {
    const headBuf = Buffer.alloc(Math.min(128, stat.size));
    await fh.read(headBuf, 0, headBuf.length, 0);
    const nl = headBuf.indexOf(0x0a);
    if (nl < 0) throw new Error('无效的 RPA 头部（缺少换行）');
    const headerLine = headBuf.subarray(0, nl).toString('ascii').trim();

    let version = null;
    let indexOffset = 0;
    let key = 0n;
    if (headerLine.startsWith('RPA-3.0 ')) {
      const parts = headerLine.split(/\s+/);
      version = 'RPA-3.0';
      indexOffset = Number(BigInt('0x' + parts[1]));
      key = BigInt('0x' + parts[2]);
    } else if (headerLine.startsWith('RPA-2.0 ')) {
      const parts = headerLine.split(/\s+/);
      version = 'RPA-2.0';
      indexOffset = Number(BigInt('0x' + parts[1]));
      key = 0n;
    } else {
      throw new Error(`不支持的 RPA 格式: ${headerLine.slice(0, 32)}`);
    }

    const compressedLen = stat.size - indexOffset;
    if (compressedLen <= 0 || compressedLen > 256 * 1024 * 1024) {
      throw new Error(`RPA 索引偏移无效: ${indexOffset} / ${stat.size}`);
    }
    const compBuf = Buffer.alloc(compressedLen);
    await fh.read(compBuf, 0, compressedLen, indexOffset);
    const rawPickle = zlib.inflateSync(compBuf);
    const indexObj = parsePickleIndex(rawPickle);
    if (!indexObj || typeof indexObj !== 'object') throw new Error('RPA 索引解析结果无效');

    const entries = new Map();
    const lowerEntries = new Map();
    for (const [rawName, parts] of Object.entries(indexObj)) {
      if (!Array.isArray(parts) || !parts.length) continue;
      const first = parts[0];
      if (!Array.isArray(first) || first.length < 2) continue;
      const offset = xorOffset(first[0], key);
      const bodyLen = xorOffset(first[1], key);
      let prefix = Buffer.alloc(0);
      if (first.length >= 3 && first[2]) {
        if (Buffer.isBuffer(first[2])) prefix = first[2];
        else if (typeof first[2] === 'string') prefix = Buffer.from(first[2], 'latin1');
      }
      const rel = normalizeRpaRel(rawName);
      if (!rel) continue;
      const totalSize = prefix.length + bodyLen;
      const entry = { rel, rpaPath, offset, bodyLen, prefix, size: totalSize };
      entries.set(rel, entry);
      lowerEntries.set(rel.toLowerCase(), entry);
    }

    const archive = {
      rpaPath,
      version,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      entries,
      lowerEntries,
    };
    rpaCache.set(rpaPath, archive);
    return archive;
  } finally {
    await fh.close();
  }
}

export function clearRpaCache(prefixDir = null) {
  if (!prefixDir) { rpaCache.clear(); return; }
  const norm = prefixDir.toLowerCase();
  for (const key of rpaCache.keys()) {
    if (key.toLowerCase().startsWith(norm)) rpaCache.delete(key);
  }
}

export function lookupRpaEntry(archive, rel) {
  const norm = normalizeRpaRel(rel);
  return archive.entries.get(norm) || archive.lowerEntries.get(norm.toLowerCase()) || null;
}

export async function readRpaEntryBuffer(entry, sharedFh = null) {
  const out = Buffer.alloc(entry.size);
  if (entry.prefix.length) entry.prefix.copy(out, 0);
  if (entry.bodyLen > 0) {
    const fh = sharedFh || await fsp.open(entry.rpaPath, 'r');
    try {
      await fh.read(out, entry.prefix.length, entry.bodyLen, entry.offset);
    } finally {
      if (!sharedFh) await fh.close();
    }
  }
  return out;
}

export async function readRpaEntryHead(entry, maxBytes = 64, sharedFh = null) {
  const want = Math.min(maxBytes, entry.size);
  if (want <= 0) return Buffer.alloc(0);
  const out = Buffer.alloc(want);
  const prefCopy = Math.min(entry.prefix.length, want);
  if (prefCopy > 0) entry.prefix.copy(out, 0, 0, prefCopy);
  const rem = want - prefCopy;
  if (rem > 0) {
    const fh = sharedFh || await fsp.open(entry.rpaPath, 'r');
    try {
      await fh.read(out, prefCopy, rem, entry.offset);
    } finally {
      if (!sharedFh) await fh.close();
    }
  }
  return out;
}

export async function serveRpaEntry(req, res, archive, entry, contentType = 'application/octet-stream', cacheControl = 'public, max-age=86400') {
  const etag = weakEtag(entry.size, archive.mtimeMs, `-r${entry.offset.toString(16)}`);
  const range = req.headers?.range;
  if (!range && etagMatches(req, etag)) {
    res.writeHead(304, { ETag: etag, 'Cache-Control': cacheControl });
    return res.end();
  }
  const baseHeaders = {
    'Content-Type': contentType,
    'Cache-Control': cacheControl,
    ETag: etag,
    'Accept-Ranges': 'bytes',
  };

  let start = 0;
  let end = entry.size - 1;
  let status = 200;
  if (range) {
    const m = /bytes=(\d*)-(\d*)/.exec(range);
    if (!m) {
      res.writeHead(416, { 'Content-Range': `bytes */${entry.size}` });
      return res.end();
    }
    start = m[1] ? Number(m[1]) : 0;
    end = m[2] ? Math.min(Number(m[2]), entry.size - 1) : entry.size - 1;
    if (entry.size === 0 || start > end || start >= entry.size) {
      res.writeHead(416, { 'Content-Range': `bytes */${entry.size}` });
      return res.end();
    }
    status = 206;
    baseHeaders['Content-Range'] = `bytes ${start}-${end}/${entry.size}`;
  }

  const chunkLen = entry.size === 0 ? 0 : (end - start + 1);
  res.writeHead(status, { ...baseHeaders, 'Content-Length': chunkLen });
  if (req.method === 'HEAD' || chunkLen === 0) return res.end();

  const pLen = entry.prefix.length;
  if (start < pLen) {
    const pEnd = Math.min(pLen - 1, end);
    res.write(entry.prefix.subarray(start, pEnd + 1));
    if (end < pLen) return res.end();
  }

  const bodyStart = Math.max(0, start - pLen);
  const bodyEnd = end - pLen;
  if (bodyStart <= bodyEnd) {
    const stream = fs.createReadStream(entry.rpaPath, {
      start: entry.offset + bodyStart,
      end: entry.offset + bodyEnd,
      highWaterMark: SMB_STREAM_HWM,
    });
    stream.on('error', (err) => { if (!res.destroyed) res.destroy(err); });
    stream.pipe(res);
  } else {
    res.end();
  }
}
