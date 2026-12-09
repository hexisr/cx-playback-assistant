// 验证“无视频章节自动跳过”：页面只有测验、没有 <video>，脚本应自动点“下一节”
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PORT = 8768;
const CDP_PORT = 9264;
import { EDGE_PATH as EDGE } from './edge-path.mjs';
const sleep = ms => new Promise(r => setTimeout(r, ms));

const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  const full = path.join(__dirname, url === '/' ? '/novideo.html' : url);
  if (!full.startsWith(__dirname) || !fs.existsSync(full)) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(fs.readFileSync(full));
});
await new Promise(r => server.listen(PORT, '127.0.0.1', r));

const profile = path.join(__dirname, '.edge-profile-skip');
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
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });

let id = 0;
const pending = new Map();
ws.onmessage = ev => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
};
const send = (method, params = {}) => new Promise(res => {
  const n = ++id; pending.set(n, res);
  ws.send(JSON.stringify({ id: n, method, params }));
});

await send('Page.enable');
await send('Runtime.enable');

// 缩短等待时间，测试用 1.2 秒判定
const preset = `try { localStorage.setItem('cxpa_cfg', JSON.stringify({ noVideoWaitMs: 1200 })); } catch (e) {}`;
await send('Page.addScriptToEvaluateOnNewDocument', { source: preset });

const source = fs.readFileSync(path.join(ROOT, 'cx-playback-assistant.user.js'), 'utf8');
await send('Page.addScriptToEvaluateOnNewDocument', { source });

await send('Page.navigate', { url: `http://127.0.0.1:${PORT}/novideo.html` });
await sleep(6000); // 1.2s 判定 + 扫描间隔 + 点击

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

check('页面上确实没有视频', await evalJs('document.querySelectorAll("video").length'), 0);
check('面板已注入', await evalJs('!!document.getElementById("cxpa-root")'), true);
check('自动点了“下一节”', await evalJs('window.__nextClicked'), 1);
check('日志里有跳过记录', await evalJs('(document.getElementById("cxpa-log")||{}).textContent.indexOf("没有视频") >= 0'), true);

const failed = results.filter(x => !x).length;
console.log(`\n[无视频跳过测试] ${results.length - failed}/${results.length} 通过`);

const log = await evalJs('(document.getElementById("cxpa-log")||{}).textContent');
console.log('\n面板日志：\n' + log);

try { ws.close(); } catch { }
edge.kill();
server.close();
await sleep(800);
try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { }
process.exit(failed ? 1 : 0);
