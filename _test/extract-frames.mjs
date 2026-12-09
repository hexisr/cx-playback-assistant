// 用无头 Edge 解码本地视频，按时间点抽帧存成 PNG
// 用法: node _test/extract-frames.mjs <视频路径> [帧数]
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(__dirname, 'frames');
import { EDGE_PATH as EDGE } from './edge-path.mjs';
const PORT = 8771;
const CDP_PORT = 9267;
const sleep = ms => new Promise(r => setTimeout(r, ms));

const videoPath = process.argv[2];
const wantFrames = Number(process.argv[3] || 6);
if (!videoPath || !fs.existsSync(videoPath)) {
  console.error('视频不存在: ' + videoPath);
  process.exit(1);
}
fs.mkdirSync(OUT, { recursive: true });

const server = http.createServer((req, res) => {
  if (req.url.startsWith('/video.mp4')) {
    const stat = fs.statSync(videoPath);
    const range = req.headers.range;
    if (range) {
      const m = /bytes=(\d+)-(\d*)/.exec(range);
      const start = Number(m[1]);
      const end = m[2] ? Number(m[2]) : stat.size - 1;
      res.writeHead(206, {
        'Content-Type': 'video/mp4',
        'Content-Range': `bytes ${start}-${end}/${stat.size}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': end - start + 1
      });
      fs.createReadStream(videoPath, { start, end }).pipe(res);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': stat.size });
    fs.createReadStream(videoPath).pipe(res);
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end('<!DOCTYPE html><html><body style="margin:0;background:#000"><video id="v" src="/video.mp4" muted></video></body></html>');
});
await new Promise(r => server.listen(PORT, '127.0.0.1', r));

const profile = path.join(__dirname, '.edge-profile-frames');
fs.rmSync(profile, { recursive: true, force: true });
const edge = spawn(EDGE, [
  '--headless=new', `--remote-debugging-port=${CDP_PORT}`,
  `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check',
  '--autoplay-policy=no-user-gesture-required', 'about:blank'
], { stdio: 'ignore' });

let ready = false;
for (let i = 0; i < 60; i++) {
  try { await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`); ready = true; break; } catch { }
  await sleep(300);
}
if (!ready) { console.error('Edge 未就绪'); edge.kill(); server.close(); process.exit(1); }

const target = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?about:blank`, { method: 'PUT' })).json();
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
let id = 0; const pending = new Map();
ws.onmessage = ev => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
};
const send = (method, params = {}) => new Promise(res => {
  const n = ++id; pending.set(n, res);
  ws.send(JSON.stringify({ id: n, method, params }));
});
const evalJs = async (expr, awaitPromise = false) => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise });
  return r.result?.result?.value;
};

await send('Page.enable');
await send('Runtime.enable');
await send('Page.navigate', { url: `http://127.0.0.1:${PORT}/` });
await sleep(1500);

// 等元数据
const metaRaw = await evalJs(`
(async () => {
  const v = document.getElementById('v');
  await new Promise(res => {
    if (v.readyState >= 1 && v.duration) return res();
    v.addEventListener('loadedmetadata', res, { once: true });
    v.load();
    setTimeout(res, 8000);
  });
  return JSON.stringify({ d: v.duration || 0, w: v.videoWidth, h: v.videoHeight });
})()`, true);
const meta = JSON.parse(metaRaw || '{}');
console.log(`时长 ${Number(meta.d).toFixed(2)} 秒，分辨率 ${meta.w}x${meta.h}`);
if (!meta.d) { console.error('拿不到视频时长'); }

const dur = Number(meta.d) || 1;
const times = [];
for (let i = 0; i < wantFrames; i++) {
  times.push(Math.min(dur - 0.05, Math.max(0, dur * (i + 0.5) / wantFrames)));
}

for (let i = 0; i < times.length; i++) {
  const t = times[i].toFixed(2);
  const dataUrl = await evalJs(`
(async () => {
  const v = document.getElementById('v');
  const t = ${t};
  await new Promise(res => {
    const done = () => { v.removeEventListener('seeked', done); res(); };
    v.addEventListener('seeked', done);
    v.currentTime = t;
    setTimeout(res, 4000);
  });
  await new Promise(r => setTimeout(r, 120));
  const c = document.createElement('canvas');
  c.width = v.videoWidth || 640;
  c.height = v.videoHeight || 360;
  c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
  return c.toDataURL('image/png');
})()`, true);

  if (!dataUrl || !dataUrl.startsWith('data:image/png')) {
    console.log(`  第 ${i + 1} 帧 @${t}s 抽取失败`);
    continue;
  }
  const buf = Buffer.from(dataUrl.split(',')[1], 'base64');
  const out = path.join(OUT, `frame-${String(i + 1).padStart(2, '0')}-${t}s.png`);
  fs.writeFileSync(out, buf);
  console.log(`  第 ${i + 1} 帧 @${t}s -> ${path.basename(out)} (${Math.round(buf.length / 1024)} KB)`);
}

try { ws.close(); } catch { }
edge.kill(); server.close(); await sleep(800);
try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { }
process.exit(0);
