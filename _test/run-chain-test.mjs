// 三层嵌套回归测试：视频在最内层 iframe，真正的“下一节”在最外层
//   A. 内层收到 ended 事件 → 逐层转发 → 外层被点
//   B. 内层视频已结束但没事件（脚本晚挂）→ 轮询兜底 → 外层被点
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CHAIN = path.join(__dirname, 'chain');
const PORT = 8767;
const CDP_PORT = 9263;
import { EDGE_PATH as EDGE } from './edge-path.mjs';
const sleep = ms => new Promise(r => setTimeout(r, ms));

const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  const full = path.join(CHAIN, url === '/' ? '/outer.html' : url);
  if (!full.startsWith(CHAIN) || !fs.existsSync(full)) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(fs.readFileSync(full));
});
await new Promise(r => server.listen(PORT, '127.0.0.1', r));

const profile = path.join(__dirname, '.edge-profile-chain');
fs.rmSync(profile, { recursive: true, force: true });

const edge = spawn(EDGE, [
  '--headless=new', `--remote-debugging-port=${CDP_PORT}`,
  `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check',
  '--disable-gpu', 'about:blank'
], { stdio: 'ignore' });

let ready = false;
for (let i = 0; i < 60; i++) {
  try { await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`); ready = true; break; } catch { }
  await sleep(300);
}
if (!ready) { console.error('Edge 调试口没起来'); edge.kill(); server.close(); process.exit(1); }

// 直接给页面 target 开一个 ws，比 flatten 会话稳
const target = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?about:blank`, { method: 'PUT' })).json();
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });

let msgId = 0;
const pending = new Map();
let contexts = [];
let loadResolve = null;
ws.onmessage = ev => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
  if (m.method === 'Runtime.executionContextCreated') {
    const c = m.params.context;
    if (c.auxData?.frameId && c.auxData.isDefault) contexts.push(c);
  }
  if (m.method === 'Page.loadEventFired' && loadResolve) { loadResolve(); loadResolve = null; }
};
const send = (method, params = {}) => new Promise(res => {
  const n = ++msgId; pending.set(n, res);
  ws.send(JSON.stringify({ id: n, method, params }));
});

await send('Page.enable');
await send('Runtime.enable');

// 导航前注册，保证 document-start 注入到每一层 frame
const source = fs.readFileSync(path.join(ROOT, 'cx-playback-assistant.user.js'), 'utf8');
await send('Page.addScriptToEvaluateOnNewDocument', { source });

const waitLoad = () => new Promise(r => { loadResolve = r; setTimeout(r, 5000); });

await send('Page.navigate', { url: `http://127.0.0.1:${PORT}/outer.html` });
await waitLoad();
await sleep(1500);

async function contextsWithUrl() {
  const out = [];
  for (const c of contexts) {
    try {
      const r = await send('Runtime.evaluate', { expression: 'location.href', returnByValue: true, contextId: c.id });
      const href = r.result?.result?.value;
      if (href) out.push({ id: c.id, href });
    } catch { /* context 已销毁 */ }
  }
  return out;
}

const evalIn = async (contextId, expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, contextId });
  return r.result?.result?.value;
};

const results = [];
const check = (name, actual, expected) => {
  const pass = JSON.stringify(actual) === JSON.stringify(expected);
  results.push(pass);
  console.log(`${pass ? '  PASS' : '  FAIL'}  ${name}  (实际=${JSON.stringify(actual)}, 期望=${JSON.stringify(expected)})`);
};

function finish(failed) {
  console.log(`\n[三层链路测试] ${results.length - failed}/${results.length} 通过`);
  try { ws.close(); } catch { }
  edge.kill();
  server.close();
  sleep(800).then(() => {
    try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { }
    process.exit(failed ? 1 : 0);
  });
}

let list = await contextsWithUrl();
console.log('探测到的 frame：');
for (const x of list) console.log(`  ctx=${x.id}  ${x.href}`);

const outer = list.find(x => x.href.includes('outer.html'));
const inner = list.find(x => x.href.includes('inner.html'));
if (!outer || !inner) {
  console.log('  FAIL  没找到 outer/inner frame');
  results.push(false);
  finish(1);
} else {
  check('外层有“下一节”按钮', await evalIn(outer.id, '!!document.getElementById("prevNextFocusNext")'), true);
  check('内层有视频', await evalIn(inner.id, '!!document.querySelector("video")'), true);
  check('内层没有“下一节”按钮', await evalIn(inner.id, '!document.getElementById("prevNextFocusNext")'), true);
  check('视频自动开始播放', await evalIn(inner.id, 'document.querySelector("video").paused'), false);
  check('有视频的内层显示面板', await evalIn(inner.id, '!!document.getElementById("cxpa-root")'), true);
  check('无视频的外层不重复画面板', await evalIn(outer.id, '!!document.getElementById("cxpa-root")'), false);

  // ---- 场景 A：ended 事件逐层转发 ----
  await evalIn(inner.id, 'window.__finishWithEvent()');
  await sleep(2500);
  check('A. ended 事件 → 外层“下一节”被点', await evalIn(outer.id, 'window.__nextClicked'), true);

  // ---- 场景 B：无事件，靠轮询兜底 ----
  contexts = [];
  await send('Page.navigate', { url: `http://127.0.0.1:${PORT}/outer.html?reload=1` });
  await waitLoad();
  await sleep(1800);

  list = await contextsWithUrl();
  const outer2 = list.find(x => x.href.includes('outer.html'));
  const inner2 = list.find(x => x.href.includes('inner.html'));
  if (!outer2 || !inner2) {
    console.log('  FAIL  刷新后找不到 frame');
    results.push(false);
  } else {
    await evalIn(inner2.id, 'window.__finishSilently()');
    await sleep(3000); // 等一次 1.2s 轮询 + 转发
    check('B. 无 ended 事件 → 轮询兜底仍能下一节', await evalIn(outer2.id, 'window.__nextClicked'), true);
  }

  finish(results.filter(x => !x).length);
}
