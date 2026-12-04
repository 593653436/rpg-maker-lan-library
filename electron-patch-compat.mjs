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
  ['resources', 'App', 'game'],
  ['resources', 'app', 'game'],
  ['resources', 'App', 'dist'],
  ['resources', 'app', 'dist'],
  ['resources', 'App', 'www'],
  ['resources', 'app', 'www'],
  ['resources', 'App', 'public'],
  ['resources', 'app', 'public'],
  ['resources', 'App'],
  ['resources', 'app'],
];

export const ELECTRON_FILE_KEY_RE = /^[A-Za-z0-9_-]{1,64}$/;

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

async function findRootSaveDir(sourceDir) {
  if (!sourceDir) return null;
  for (const name of ['save', 'Save']) {
    const dir = path.join(sourceDir, name);
    if ((await fsp.stat(dir).catch(() => null))?.isDirectory()) return dir;
  }
  return null;
}

// mist: 读取 Electron HTML5 游戏的双模式存档（NAS 根目录 save/ 只读基线 + 注册用户服务器独立存档覆盖）。
//   - 文件模式（window.gameFiles）：save/<key>.json（不含 localStorage.json）
//   - KV 模式（localStorage）：save/localStorage.json（JSON 对象，{ key: string }）
export async function loadElectronSaves(sourceDir, userSaveRoot = null) {
  const files = {};
  let kv = {};

  const nasSaveDir = await findRootSaveDir(sourceDir);
  if (nasSaveDir) {
    const entries = await fsp.readdir(nasSaveDir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.json')) continue;
      const base = entry.name.slice(0, -5);
      const full = path.join(nasSaveDir, entry.name);
      const stat = await fsp.stat(full).catch(() => null);
      if (!stat || stat.size > 10 * 1024 * 1024) continue;
      const text = await fsp.readFile(full, 'utf8').catch(() => null);
      if (text === null) continue;
      if (base.toLowerCase() === 'localstorage') {
        try {
          const parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            for (const [k, v] of Object.entries(parsed)) {
              if (typeof k === 'string' && v !== undefined && v !== null) kv[k] = String(v);
            }
          }
        } catch {}
        continue;
      }
      if (ELECTRON_FILE_KEY_RE.test(base)) files[base] = text;
    }
  }

  if (userSaveRoot) {
    const userFilesDir = path.join(userSaveRoot, 'electron-files');
    const deletedList = await fsp.readFile(path.join(userFilesDir, '.deleted.json'), 'utf8')
      .then(t => JSON.parse(t))
      .catch(() => []);
    if (Array.isArray(deletedList)) {
      for (const k of deletedList) delete files[k];
    }
    const userEntries = await fsp.readdir(userFilesDir, { withFileTypes: true }).catch(() => []);
    for (const entry of userEntries) {
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.json') || entry.name.startsWith('.')) continue;
      const base = entry.name.slice(0, -5);
      if (!ELECTRON_FILE_KEY_RE.test(base)) continue;
      const text = await fsp.readFile(path.join(userFilesDir, entry.name), 'utf8').catch(() => null);
      if (text !== null) files[base] = text;
    }
    const userKvText = await fsp.readFile(path.join(userSaveRoot, 'electron-kv.json'), 'utf8').catch(() => null);
    if (userKvText !== null) {
      try {
        const parsed = JSON.parse(userKvText);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          kv = {};
          for (const [k, v] of Object.entries(parsed)) {
            if (typeof k === 'string' && v !== undefined && v !== null) kv[k] = String(v);
          }
        }
      } catch {}
    }
  }

  return { files, kv };
}

export async function writeElectronFileSave(userSaveRoot, key, value, { serializeSaveWrite, atomicWriteSave }) {
  if (!ELECTRON_FILE_KEY_RE.test(key)) throw Object.assign(new Error('存档键名无效'), { status: 400 });
  const dir = path.join(userSaveRoot, 'electron-files');
  const target = path.join(dir, `${key}.json`);
  const delFile = path.join(dir, '.deleted.json');
  await serializeSaveWrite(path.resolve(target), async () => {
    await atomicWriteSave(target, Buffer.from(String(value), 'utf8'));
  });
  await serializeSaveWrite(path.resolve(delFile), async () => {
    const list = await fsp.readFile(delFile, 'utf8').then(JSON.parse).catch(() => []);
    if (Array.isArray(list) && list.includes(key)) {
      const next = list.filter(x => x !== key);
      await atomicWriteSave(delFile, Buffer.from(JSON.stringify(next), 'utf8'));
    }
  });
}

export async function removeElectronFileSave(userSaveRoot, key, { serializeSaveWrite, atomicWriteSave }) {
  if (!ELECTRON_FILE_KEY_RE.test(key)) throw Object.assign(new Error('存档键名无效'), { status: 400 });
  const dir = path.join(userSaveRoot, 'electron-files');
  const target = path.join(dir, `${key}.json`);
  const delFile = path.join(dir, '.deleted.json');
  await fsp.rm(target, { force: true }).catch(() => {});
  await serializeSaveWrite(path.resolve(delFile), async () => {
    const list = await fsp.readFile(delFile, 'utf8').then(JSON.parse).catch(() => []);
    const set = new Set(Array.isArray(list) ? list : []);
    set.add(key);
    await atomicWriteSave(delFile, Buffer.from(JSON.stringify([...set]), 'utf8'));
  });
}

export async function writeElectronKvSave(userSaveRoot, kvObj, { serializeSaveWrite, atomicWriteSave }) {
  if (!kvObj || typeof kvObj !== 'object' || Array.isArray(kvObj)) {
    throw Object.assign(new Error('KV 存档格式无效'), { status: 400 });
  }
  const clean = {};
  for (const [k, v] of Object.entries(kvObj)) {
    if (typeof k === 'string' && v !== undefined && v !== null) clean[k] = String(v);
  }
  const target = path.join(userSaveRoot, 'electron-kv.json');
  await serializeSaveWrite(path.resolve(target), async () => {
    await atomicWriteSave(target, Buffer.from(JSON.stringify(clean), 'utf8'));
  });
  return Object.keys(clean).length;
}

// mist: 注入到 Electron HTML5 游戏 <head> 最前部的双模式存档桥（在任何 <script type="module"> 执行之前生效）：
//   1) window.gameFiles（同步 read/write/remove）+ window.gameWindow（全屏）
//   2) window.localStorage（独立命名空间 + 服务端云存档同步 + NAS save/localStorage.json 只读预设）
export function electronSaveBridgeScript(gameId) {
  const base = `/api/electron-saves/${gameId}`;
  return `<script>(function(){
  if(window.__mistElectronSaveBridge)return;window.__mistElectronSaveBridge=true;
  var base=${JSON.stringify(base)};
  var canSave=true,files=Object.create(null),kv=Object.create(null),readonlyNotified=false;
  function notifyReadonly(){if(readonlyNotified)return;readonlyNotified=true;try{window.parent&&window.parent.postMessage({type:'mist-save-registration-required'},'*')}catch(e){}}
  try{
    var x=new XMLHttpRequest();x.open('GET',base,false);x.send(null);
    if(x.status>=200&&x.status<300){
      var d=JSON.parse(x.responseText||'{}');
      canSave=d.canSave!==false;
      if(d.files&&typeof d.files==='object'){for(var fk in d.files)if(Object.prototype.hasOwnProperty.call(d.files,fk))files[fk]=String(d.files[fk]);}
      if(d.kv&&typeof d.kv==='object'){for(var kk in d.kv)if(Object.prototype.hasOwnProperty.call(d.kv,kk))kv[kk]=String(d.kv[kk]);}
    }
  }catch(e){console.error('[雾灯存档 Electron]',e);}
  if(!window.gameFiles){
    window.gameFiles={
      read:function(key){var k=String(key||'');return Object.prototype.hasOwnProperty.call(files,k)?files[k]:null;},
      write:function(key,value){
        var k=String(key||''),v=String(value);
        files[k]=v;
        if(!canSave){notifyReadonly();return;}
        try{fetch(base+'/file/'+encodeURIComponent(k),{method:'PUT',headers:{'Content-Type':'text/plain;charset=UTF-8'},body:v,keepalive:true}).catch(function(e){console.error('[雾灯存档 Electron] 写入失败',e);});}catch(e){}
      },
      remove:function(key){
        var k=String(key||'');
        delete files[k];
        if(!canSave){notifyReadonly();return;}
        try{fetch(base+'/file/'+encodeURIComponent(k),{method:'DELETE',keepalive:true}).catch(function(e){console.error('[雾灯存档 Electron] 删除失败',e);});}catch(e){}
      }
    };
  }
  if(!window.gameWindow){
    window.gameWindow={
      isFullscreen:function(){return !!document.fullscreenElement;},
      setFullscreen:function(on){try{if(on&&!document.fullscreenElement)document.documentElement.requestFullscreen().catch(function(){});else if(!on&&document.fullscreenElement)document.exitFullscreen().catch(function(){});}catch(e){}}
    };
  }
  var kvTimer=null,kvDirty=false;
  function snapshotKv(){var out={};for(var k in kv)if(Object.prototype.hasOwnProperty.call(kv,k))out[k]=kv[k];return out;}
  function flushKv(sync){
    if(!kvDirty)return;kvDirty=false;if(kvTimer){clearTimeout(kvTimer);kvTimer=null;}
    if(!canSave){notifyReadonly();return;}
    var payload=JSON.stringify(snapshotKv());
    try{
      if(sync){fetch(base+'/kv',{method:'PUT',headers:{'Content-Type':'application/json'},body:payload,keepalive:true}).catch(function(){});}
      else{fetch(base+'/kv',{method:'PUT',headers:{'Content-Type':'application/json'},body:payload}).catch(function(e){console.error('[雾灯存档 Electron KV] 同步失败',e);});}
    }catch(e){}
  }
  function scheduleKv(){kvDirty=true;if(!canSave){notifyReadonly();return;}if(kvTimer)clearTimeout(kvTimer);kvTimer=setTimeout(function(){flushKv(false);},250);}
  var methods={
    getItem:function(k){var key=String(k);return Object.prototype.hasOwnProperty.call(kv,key)?kv[key]:null;},
    setItem:function(k,v){kv[String(k)]=String(v);scheduleKv();},
    removeItem:function(k){var key=String(k);if(Object.prototype.hasOwnProperty.call(kv,key)){delete kv[key];scheduleKv();}},
    clear:function(){var had=Object.keys(kv).length>0;kv=Object.create(null);if(had)scheduleKv();},
    key:function(i){var keys=Object.keys(kv);return(i>=0&&i<keys.length)?keys[i]:null;}
  };
  var proxy=new Proxy(methods,{
    get:function(target,prop){
      if(prop==='length')return Object.keys(kv).length;
      if(prop in target)return target[prop];
      if(typeof prop==='string'&&Object.prototype.hasOwnProperty.call(kv,prop))return kv[prop];
      return undefined;
    },
    set:function(target,prop,val){if(typeof prop==='string'){methods.setItem(prop,val);return true;}return false;},
    deleteProperty:function(target,prop){if(typeof prop==='string'){methods.removeItem(prop);return true;}return false;},
    has:function(target,prop){return(prop in target)||(typeof prop==='string'&&Object.prototype.hasOwnProperty.call(kv,prop));},
    ownKeys:function(){return Object.keys(kv);},
    getOwnPropertyDescriptor:function(target,prop){if(typeof prop==='string'&&Object.prototype.hasOwnProperty.call(kv,prop))return{enumerable:true,configurable:true,value:kv[prop]};return undefined;}
  });
  try{Object.defineProperty(window,'localStorage',{configurable:true,get:function(){return proxy;}});}catch(e){console.warn('[雾灯存档 Electron] localStorage 桥接跳过',e);}
  window.addEventListener('pagehide',function(){flushKv(true);});
  window.addEventListener('beforeunload',function(){flushKv(true);});
  window.__mistClearSaveCache=async function(){return true;};
  console.info('[雾灯存档 Electron] 双模式存档桥已就绪（files:'+Object.keys(files).length+', kv:'+Object.keys(kv).length+'）');
})();</script>`;
}
