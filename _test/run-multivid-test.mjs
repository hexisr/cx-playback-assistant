// 回归测试：一个页面两个视频
//   1. 不能两个同时自动开播
//   2. 第一个播完要接着播第二个，而不是直接进下一节
//   3. 两个都播完才进下一节
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PORT = 8770;
const CDP_PORT = 9266;
import { EDGE_PATH as EDGE } from './edge-path.mjs';
const sleep = ms => new Promise(r => setTimeout(r, ms));

const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  const full = path.join(__dirname, url === '/' ? '/multivid.html' : url);
  if (!full.startsWith(__dirname) || !fs.existsSync(full)) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(fs.readFileSync(full));
});
await new Promise(r => server.listen(PORT, '127.0.0.1', r));

const profile = path.join(__dirname, '.edge-profile-multivid');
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

const source = fs.readFileSync(path.join(ROOT, 'cx-playback-assistant.user.js'), 'utf8');
await send('Page.addScriptToEvaluateOnNewDocument', { source });
await send('Page.navigate', { url: `http://127.0.0.1:${PORT}/multivid.html` });

const evalJs = async expr => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true });
  return r.result?.result?.value;
};

const results = [];
const check = (name, actual, expected) => {
  const pass = JSON.stringify(actual) === JSON.stringify(expected);
  results.push(pass);
  console.log(`${pass ? '  PASS' : '  FAIL'}  ${name}  (实际=${JSON.stringify(actual)}, 期望=${JSON.stringify(expected)})`);
};

await sleep(4500);

check('只有第一个视频在播', await evalJs('({v1: v1.paused, v2: v2.paused})'), { v1: false, v2: true });
check('此时没有跳到下一节', await evalJs('window.__nextClicked'), 0);

// 第一个播完 → 应该接着播第二个
await evalJs('v1.__finish()');
await sleep(2500);
check('第一个播完后第二个开始播', await evalJs('v2.paused'), false);
check('第一个播完没有直接跳下一节', await evalJs('window.__nextClicked'), 0);

// 第二个也播完 → 现在才该进下一节
await evalJs('v2.__finish()');
await sleep(2500);
check('两个都播完才进下一节', await evalJs('window.__nextClicked'), 1);

const log = await evalJs('(document.getElementById("cxpa-log")||{}).textContent');
console.log('\n面板日志：\n' + log);

const failed = results.filter(x => !x).length;
console.log(`\n[双视频测试] ${results.length - failed}/${results.length} 通过`);

try { ws.close(); } catch { }
edge.kill(); server.close(); await sleep(800);
try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { }
process.exit(failed ? 1 : 0);
