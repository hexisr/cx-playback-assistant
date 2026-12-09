// 回归测试：从“有视频章节”切到“没有视频的测验章节”时，跳过逻辑必须能触发
//
// 之前的 bug：childHasVideo 一旦置 true 就再也不复位，切到测验章节后
// 顶层仍以为“子 frame 有视频”，于是永远不跳过。
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DIR = path.join(__dirname, 'switch');
const PORT = 8769;
const CDP_PORT = 9265;
import { EDGE_PATH as EDGE } from './edge-path.mjs';
const sleep = ms => new Promise(r => setTimeout(r, ms));

const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  const full = path.join(DIR, url === '/' ? '/outer.html' : url);
  if (!full.startsWith(DIR) || !fs.existsSync(full)) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(fs.readFileSync(full));
});
await new Promise(r => server.listen(PORT, '127.0.0.1', r));

const profile = path.join(__dirname, '.edge-profile-switch');
fs.rmSync(profile, { recursive: true, force: true });
const edge = spawn(EDGE, [
  '--headless=new', `--remote-debugging-port=${CDP_PORT}`,
  `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check',
  '--disable-gpu', 'about:blank'
], { stdio: 'ignore' });

let ok = false;
for (let i = 0; i < 60; i++) {
  try { await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`); ok = true; break; } catch { }
  await sleep(300);
}
if (!ok) { console.error('Edge 未就绪'); edge.kill(); server.close(); process.exit(1); }

const target = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?about:blank`, { method: 'PUT' })).json();
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
let id = 0; const pending = new Map();
ws.onmessage = ev => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
};
const send = (method, params = {}) => new Promise(res => {
  const n = ++id; pending.set(n, res); ws.send(JSON.stringify({ id: n, method, params }));
});
await send('Page.enable');
await send('Runtime.enable');

// 缩短判定等待
await send('Page.addScriptToEvaluateOnNewDocument', {
  source: `try{localStorage.setItem('cxpa_cfg', JSON.stringify({noVideoWaitMs:1500}));}catch(e){}`
});
const source = fs.readFileSync(path.join(ROOT, 'cx-playback-assistant.user.js'), 'utf8');
await send('Page.addScriptToEvaluateOnNewDocument', { source });
await send('Page.navigate', { url: `http://127.0.0.1:${PORT}/outer.html` });

const evalJs = async expr => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true });
  return r.result?.result?.value;
};

await sleep(6000);   // 视频已在 2s 时消失；此时心跳仍在有效期（6s）内
const early = await evalJs('window.__nextClicked');
await sleep(8000);   // 心跳过期 + 判定等待 + 点击
const late = await evalJs('window.__nextClicked');

const results = [];
const check = (name, actual, expected) => {
  const pass = JSON.stringify(actual) === JSON.stringify(expected);
  results.push(pass);
  console.log(`${pass ? '  PASS' : '  FAIL'}  ${name}  (实际=${JSON.stringify(actual)}, 期望=${JSON.stringify(expected)})`);
};

check('视频刚消失时不急着跳（心跳仍在有效期）', early, 0);
check('心跳过期后自动跳过测验章节', late > 0, true);

const dbg = await evalJs('JSON.stringify(window.__cxpaDbg||null)');
console.log('\n跳过判定现场: ' + dbg);

const failed = results.filter(x => !x).length;
console.log(`\n[切换章节跳过测试] ${results.length - failed}/${results.length} 通过`);

try { ws.close(); } catch { }
edge.kill(); server.close(); await sleep(800);
try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { }
process.exit(failed ? 1 : 0);
