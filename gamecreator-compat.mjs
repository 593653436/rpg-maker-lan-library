// mist: GameCreator（游戏工坊 / Yubetano 系）Web 版游戏通道。
// 背景：Web 导出的引擎把存档写进 localStorage/IndexedDB（键=带随机设备目录的 URL，形如
//   /games/<id>/<0.8989704702407688-1697167243595>/savedata/life.gcdata），既不读也不写 NAS，
//   导致「把全 CG 存档放到 savedata/ 里游戏看不到」。
// 方案：注入脚本在引擎定义 IndexedDBManager 时立即接管 get/setIndexDB(Json)，把键按
//   .../savedata/<name> 解析后改走柜子 API /games/<id>/__gc/<name> → NAS <root>/savedata/<name>。
//   引擎其余（zip 加密、序列化）不变，柜子不解析存档内容。
// 实验性：仅在内容指纹匹配时启用。
import fsp from 'node:fs/promises';
import path from 'node:path';

const cache = new Map();
export async function isGameCreatorWeb(root) {
  if (cache.has(root)) return cache.get(root);
  let ok = false;
  try {
    const idx = await fsp.readFile(path.join(root, 'index.html'), 'utf8').catch(() => null);
    if (idx && idx.includes('GameCreator')) ok = true;
    else {
      const js = await fsp.readFile(path.join(root, 'script.js'), 'utf8').catch(() => null);
      ok = !!(js && js.includes('SinglePlayerGame'));
    }
  } catch { ok = false; }
  cache.set(root, ok);
  return ok;
}

export function gcSaveBridgeScript(gameId) {
  const api = JSON.stringify('/games/' + gameId + '/__gc/');
  const lines = [
    '<script>(function(){',
    'if(window.__mistGcBridge)return;window.__mistGcBridge=1;',
    'var API=' + api + ';',
    'function mapKey(key){try{var u=new URL(String(key),location.href);var p=decodeURIComponent(u.pathname);var m=p.match(/\\/savedata\\/([A-Za-z0-9_.-]{1,80})$/);return m?m[1]:null}catch(e){return null}}',
    "function binToBytes(s){var u=new Uint8Array(s.length);for(var i=0;i<s.length;i++)u[i]=s.charCodeAt(i)&255;return u}",
    "function bytesToBin(b){var out='';for(var i=0;i<b.length;i+=65536){out+=String.fromCharCode.apply(null,b.subarray(i,i+65536))}return out}",
    'function patch(M){',
    '  if(!M||M.__mistPatched)return;M.__mistPatched=1;',
    '  var g=M.getIndexDB.bind(M),s=M.setIndexDB.bind(M),gj=M.getIndexDBJson.bind(M),sj=M.setIndexDBJson.bind(M);',
    '  M.getIndexDB=function(key,cb){var n=mapKey(key);if(!n)return g(key,cb);',
    "    fetch(API+encodeURIComponent(n),{cache:'no-store'}).then(function(r){return r.ok?r.arrayBuffer():Promise.reject(r.status)}).then(function(ab){cb&&cb(bytesToBin(new Uint8Array(ab)))}).catch(function(){cb&&cb(undefined)});};",
    '  M.setIndexDB=function(key,value,cb){var n=mapKey(key);if(!n)return s(key,value,cb);',
    "    var body=(typeof value==='string')?binToBytes(value):value;",
    "    fetch(API+encodeURIComponent(n),{method:'PUT',body:body}).then(function(r){cb&&cb(r.ok)}).catch(function(){cb&&cb(false)});};",
    '  M.getIndexDBJson=function(key,cb){var n=mapKey(key);if(!n)return gj(key,cb);',
    '    M.getIndexDB(key,function(t){var o=null;try{o=t?JSON.parse(t):null}catch(e){};cb&&cb(o)});};',
    '  M.setIndexDBJson=function(key,obj,cb){var n=mapKey(key);if(!n)return sj(key,obj,cb);',
    '    M.setIndexDB(key,JSON.stringify(obj),cb);};',
    '}',
    "try{Object.defineProperty(window,'IndexedDBManager',{configurable:true,get:function(){return window.__iiDBM},set:function(v){window.__iiDBM=v;try{patch(v)}catch(e){}}})}catch(e){}",
    'var t=setInterval(function(){try{var M=window.IndexedDBManager;if(M){patch(M);clearInterval(t)}}catch(e){}},200);',
    'setTimeout(function(){try{clearInterval(t)}catch(e){}},30000);',
    '})();</script>',
  ];
  return lines.join(String.fromCharCode(10));
}

function readBodyCapped(req, cap) {
  return new Promise((resolve, reject) => {
    const chunks = []; let n = 0, done = false;
    req.on('data', (c) => {
      if (done) return;
      n += c.length;
      if (n > cap) { done = true; reject(Object.assign(new Error('存档过大'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => { if (!done) resolve(Buffer.concat(chunks)); });
    req.on('error', (e) => { if (!done) { done = true; reject(e); } });
  });
}

export async function serveGameCreatorSave(req, res, deps, root, sub) {
  if (!sub.startsWith('/__gc/')) return undefined;
  const { text, json } = deps;
  let name;
  try { name = decodeURIComponent(sub.slice(6)); } catch { text(res, 400, '非法存档名'); return true; }
  if (!/^[A-Za-z0-9_.-]{1,80}$/.test(name)) { text(res, 400, '非法存档名'); return true; }
  const dir = path.join(root, 'savedata');
  const file = path.join(dir, name);
  if (req.method === 'GET' || req.method === 'HEAD') {
    const data = await fsp.readFile(file).catch(() => null);
    if (!data) { text(res, 404, '存档不存在'); return true; }
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': data.length, 'Cache-Control': 'no-store' });
    if (req.method === 'HEAD') { res.end(); return true; }
    res.end(data); return true;
  }
  if (req.method === 'PUT' || req.method === 'POST') {
    const data = await readBodyCapped(req, 32 * 1024 * 1024).catch((e) => e);
    if (data instanceof Error) { text(res, data.status || 400, data.message || '存档写入失败'); return true; }
    if (!data || !data.length) { text(res, 400, '存档内容为空'); return true; }
    await fsp.mkdir(dir, { recursive: true }).catch(() => {});
    const tmp = file + '.tmp';
    await fsp.writeFile(tmp, data);
    const prev = await fsp.readFile(file).catch(() => null);
    if (prev) await fsp.writeFile(file + '.bak', prev).catch(() => {});
    await fsp.rename(tmp, file);
    json(res, 200, { ok: true, name, bytes: data.length }); return true;
  }
  text(res, 405, '方法不允许'); return true;
}
