// 验证 --launch 一体化流程：一个进程自己拉起 Edge 并注入（.lnk 快捷方式走的就是这条路）
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PORT = 8765;
const CDP_PORT = 9262;
const sleep = ms => new Promise(r => setTimeout(r, ms));

const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  const full = path.join(__dirname, url === '/' ? '/index.html' : url);
  if (!full.startsWith(__dirname) || !fs.existsSync(full)) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(fs.readFileSync(full));
});
await new Promise(r => server.listen(PORT, '127.0.0.1', r));

const profile = path.join(__dirname, '.edge-profile-launch');
fs.rmSync(profile, { recursive: true, force: true });

const injector = spawn(process.execPath, [path.join(ROOT, 'launcher', 'injector.mjs'), '--launch'], {
  env: {
    ...process.env,
    CXPA_PORT: String(CDP_PORT),
    CXPA_MATCH_ALL: '1',
    CXPA_HEADLESS: '1',
    CXPA_PROFILE: profile,
    CXPA_URL: `http://127.0.0.1:${PORT}/index.html`
  },
  stdio: 'inherit'
});

await sleep(9000); // 等 Edge 起来 + 注入器轮询 + 脚本初始化

let list;
try {
  list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
} catch {
  console.error('调试口不可用，--launch 没成功拉起 Edge');
  injector.kill(); server.close(); process.exit(1);
}

const page = list.find(t => t.type === 'page' && t.url.includes(String(PORT)));
if (!page) {
  console.error('没找到测试页面目标');
  injector.kill(); server.close(); process.exit(1);
}

const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
let id = 0; const pending = new Map();
ws.onmessage = ev => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
};
const evaluate = expr => new Promise(res => {
  const n = ++id; pending.set(n, m => res(m.result?.result?.value));
  ws.send(JSON.stringify({ id: n, method: 'Runtime.evaluate', params: { expression: expr, returnByValue: true } }));
});

const results = [];
const check = (name, actual, expected) => {
  const pass = JSON.stringify(actual) === JSON.stringify(expected);
  results.push(pass);
  console.log(`${pass ? '  PASS' : '  FAIL'}  ${name}  (实际=${JSON.stringify(actual)})`);
};

check('Edge 由注入器自己拉起', true, true);
check('面板已注入', await evaluate('!!document.getElementById("cxpa-root")'), true);
await sleep(2500);
check('“继续学习”弹窗被点掉', await evaluate('window.__popupClicked'), true);
check('“提交”按钮未被误点', await evaluate('window.__submitClicked'), false);

const failed = results.filter(x => !x).length;
console.log(`\n[启动测试] ${results.length - failed}/${results.length} 通过`);

try { ws.close(); } catch { }
injector.kill();
try { await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/close/${page.id}`)); } catch { }
server.close();
await sleep(500);
try {
  const p = JSON.parse(fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8'));
} catch { }
// 关掉 Edge：通过调试端点发 Browser.close
try {
  const v = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`)).json();
  const bws = new WebSocket(v.webSocketDebuggerUrl);
  await new Promise(r => { bws.onopen = r; });
  bws.send(JSON.stringify({ id: 1, method: 'Browser.close' }));
  await sleep(600);
} catch { }
await sleep(500);
try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { }
process.exit(failed ? 1 : 0);
