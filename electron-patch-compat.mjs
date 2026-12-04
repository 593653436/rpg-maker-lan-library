// mist: Electron 封装 RPG Maker MZ（steam-mz-template 等）目录探测与外部 Patch/ 覆盖层支持。
// 背景：
//   1) Steam Electron 版 MZ 游戏常把网页根放在 resources/App/App/index.html（或 resources/app/app、resources/app/www、resources/app）；
//   2) exe 同级的 Patch/（或 patch/）目录含 patch.json + data/img/audio/movies 覆盖资源（例如完整版补丁），
//      运行时通过 Electron preload 的 window.gamePatch.getInfo() 与 file:// 协议拦截加载。
// 本模块在服务端纯内存索引 Patch/ 目录（不修改 NAS 原文件），按与原模板 patchCore.mjs 一致的规则：
//   - 拦截 data/img/audio/movies（跳过 data/system.json）；
//   - 请求加密后缀（.png_/.ogg_）而 Patch/ 中只有明文时，按 System.json 的 encryptionKey 实时加密返回；
//   - 在 index.html 注入 window.gamePatch.getInfo() 供 ExternalPatch.js 自动合并 PatchCommonEvents.json。
import fsp from 'node:fs/promises';
import path from 'node:path';

export const ELECTRON_WEB_ROOT_CANDIDATES = [
  ['resources', 'App', 'App'],
  ['resources', 'app', 'app'],
  ['resources', 'App', 'www'],
  ['resources', 'app', 'www'],
  ['resources', 'App'],
  ['resources', 'app'],
];

const PATCH_TARGET_DIRS = ['data', 'img', 'audio', 'movies'];
const BLOCKED_PATCH_FILES = new Set(['data/system.json']);
const RPGMV_HEADER = Buffer.from('5250474d560000000003010000000000', 'hex');

export async function findElectronWebRoot(sourceDir) {
  for (const parts of ELECTRON_WEB_ROOT_CANDIDATES) {
    const dir = path.join(sourceDir, ...parts);
    const idx = path.join(dir, 'index.html');
    if ((await fsp.stat(idx).catch(() => null))?.isFile()) return dir;
  }
  return null;
}

const patchCache = new Map();
const PATCH_TTL_MS = 60 * 1000;

export function clearExternalPatchCache(sourceDir) {
  if (sourceDir) patchCache.delete(path.resolve(sourceDir));
  else patchCache.clear();
}

async function findPatchDir(sourceDir) {
  for (const name of ['Patch', 'patch']) {
    const dir = path.join(sourceDir, name);
    const manifest = path.join(dir, 'patch.json');
    if ((await fsp.stat(manifest).catch(() => null))?.isFile()) return { dir, manifest };
  }
  return null;
}

async function walkPatchDir(absDir, relDir, outIndex, outFiles) {
  const entries = await fsp.readdir(absDir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const absPath = path.join(absDir, entry.name);
    const relPath = `${relDir}/${entry.name}`;
    if (entry.isDirectory()) {
      await walkPatchDir(absPath, relPath, outIndex, outFiles);
    } else if (entry.isFile()) {
      const key = relPath.toLowerCase();
      if (BLOCKED_PATCH_FILES.has(key)) continue;
      outIndex.set(key, absPath);
      outFiles.push(relPath);
    }
  }
}

export async function loadExternalPatch(sourceDir) {
  const key = path.resolve(sourceDir);
  const now = Date.now();
  const cached = patchCache.get(key);
  if (cached && cached.exp > now) return cached.value;

  const found = await findPatchDir(sourceDir);
  if (!found) {
    patchCache.set(key, { value: null, exp: now + PATCH_TTL_MS });
    return null;
  }
  let meta;
  try {
    meta = JSON.parse((await fsp.readFile(found.manifest, 'utf8')).replace(/^\uFEFF/, ''));
  } catch {
    patchCache.set(key, { value: null, exp: now + PATCH_TTL_MS });
    return null;
  }

  const index = new Map();
  const files = [];
  for (const dirName of PATCH_TARGET_DIRS) {
    // 兼容 Windows/Linux 大小写差异（如 Patch/Audio vs audio）
    const rootEntries = await fsp.readdir(found.dir, { withFileTypes: true }).catch(() => []);
    const matched = rootEntries.find(e => e.isDirectory() && e.name.toLowerCase() === dirName);
    if (matched) {
      await walkPatchDir(path.join(found.dir, matched.name), dirName, index, files);
    }
  }

  const value = {
    dir: found.dir,
    info: {
      active: true,
      name: String(meta.name ?? ''),
      version: String(meta.version ?? ''),
      files,
    },
    index,
  };
  patchCache.set(key, { value, exp: now + PATCH_TTL_MS });
  return value;
}

export function resolveExternalPatchHit(patch, sub, hasEncryptionKey) {
  if (!patch || !sub) return null;
  const rel = String(sub).replace(/^\/+/, '').replaceAll('\\', '/');
  const lower = rel.toLowerCase();
  if (BLOCKED_PATCH_FILES.has(lower)) return null;
  if (patch.index.has(lower)) return { file: patch.index.get(lower), encrypt: false };
  if (lower.endsWith('_') && hasEncryptionKey && patch.index.has(lower.slice(0, -1))) {
    return { file: patch.index.get(lower.slice(0, -1)), encrypt: true };
  }
  return null;
}

export function encryptPatchBuffer(plain, keyBuf) {
  const body = Buffer.from(plain);
  for (let i = 0; i < 16 && i < body.length; i++) body[i] ^= keyBuf[i];
  return Buffer.concat([RPGMV_HEADER, body]);
}

export function externalPatchIndexScript(patchInfo) {
  if (!patchInfo?.active) return '';
  return `<script>(function(){if(window.gamePatch)return;var info=${JSON.stringify(patchInfo)};window.gamePatch={getInfo:function(){return Promise.resolve(info);}};})();</script>`;
}
