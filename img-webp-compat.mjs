import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import path from 'node:path';

// 把明文 PNG 缓冲转成（可降分辨率的）WebP，用于超重帧序列（如完整 HD 标题动画）：
// 体积与解码量大幅下降，浏览器按内容嗅探解码，游戏侧无感（仍走同一 URL）。
export async function transcodePngToWebp(png, outFile, { ffmpeg = 'ffmpeg', maxWidth = 1280, quality = 82 } = {}) {
  await fsp.mkdir(path.dirname(outFile), { recursive: true });
  const vf = "scale='min(" + maxWidth + ",iw)':-2";
  return await new Promise((resolve, reject) => {
    const child = spawn(ffmpeg, ['-y', '-hide_banner', '-loglevel', 'error', '-i', 'pipe:0', '-vf', vf, '-c:v', 'libwebp', '-q:v', String(quality), '-f', 'webp', 'pipe:1'], { windowsHide: true });
    const chunks = [];
    let err = '';
    child.stdout.on('data', c => chunks.push(c));
    child.stderr.on('data', c => { if (err.length < 600) err += c.toString(); });
    child.on('error', reject);
    child.on('close', code => {
      if (code === 0 && chunks.length) {
        const buf = Buffer.concat(chunks);
        fsp.writeFile(outFile, buf).then(() => resolve(buf)).catch(reject);
      } else {
        reject(new Error('ffmpeg exit ' + code + ' ' + err.slice(0, 300)));
      }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(png);
  });
}
