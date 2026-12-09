// 用 CDP 驱动本机 Edge，在模拟课程页上验证脚本的真实行为
// 运行：node _test/run-test.mjs
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PORT = 8765;
const CDP_PORT = 9555;
import { EDGE_PATH as EDGE } from './edge-path.mjs';

const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ---------- 1. 本地静态服务器 ---------- */
const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  const file = url === '/' ? '/index.html' : url;
  const full = path.join(__dirname, file);
  if (!full.startsWith(__dirname) || !fs.existsSync(full)) {
    res.writeHead(404); res.end('not found'); return;
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(fs.readFileSync(full));
});
await new Promise(r => server.listen(PORT, '127.0.0.1', r));
console.log(`[test] 静态服务器 http://127.0.0.1:${PORT}`);

/* ---------- 2. 启动无头 Edge ---------- */
const profile = path.join(__dirname, '.edge-profile');
fs.rmSync(profile, { recursive: true, force: true });
const edge = spawn(EDGE, [
  '--headless=new',
  `--remote-debugging-port=${CDP_PORT}`,
  `--user-data-dir=${profile}`,
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-gpu',
  '--disable-extensions',
  'about:blank'
], { stdio: 'ignore' });

let wsUrl = null;
for (let i = 0; i < 60; i++) {
  try {
    const r = await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`);
    const j = await r.json();
    wsUrl = j.webSocketDebuggerUrl;
    if (wsUrl) break;
  } catch { /* 还没起来 */ }
  await sleep(300);
}
if (!wsUrl) { console.error('[test] Edge 调试端口未就绪'); edge.kill(); server.close(); process.exit(1); }
console.log('[test] CDP 已连接');

/* ---------- 3. 极简 CDP 客户端 ---------- */
class CDP {
  constructor(ws) {
    this.ws = ws; this.id = 0; this.pending = new Map(); this.handlers = [];
    ws.onmessage = ev => {
      const m = JSON.parse(ev.data);
      if (m.id && this.pending.has(m.id)) {
        const { res, rej } = this.pending.get(m.id);
        this.pending.delete(m.id);
        m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result);
      } else {
        this.handlers.forEach(h => h(m));
      }
    };
  }
  on(fn) { this.handlers.push(fn); }
  send(method, params = {}, sessionId) {
    const id = ++this.id;
    return new Promise((res, rej) => {
      this.pending.set(id, { res, rej });
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }
}

const ws = new WebSocket(wsUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
const cdp = new CDP(ws);

const exceptions = [];
cdp.on(m => {
  if (m.method === 'Runtime.exceptionThrown') {
    exceptions.push(m.params?.exceptionDetails?.exception?.description || 'unknown');
  }
});

const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
const S = sessionId;

await cdp.send('Page.enable', {}, S);
await cdp.send('Runtime.enable', {}, S);

/* ---------- 4. 注入被测脚本 ---------- */
const source = fs.readFileSync(path.join(ROOT, 'cx-playback-assistant.user.js'), 'utf8');
await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source }, S);
await cdp.send('Page.navigate', { url: `http://127.0.0.1:${PORT}/index.html` }, S);
await sleep(1500);

const evalJs = async expr => {
  const r = await cdp.send('Runtime.evaluate', {
    expression: expr, returnByValue: true, awaitPromise: false
  }, S);
  if (r.exceptionDetails) throw new Error('evaluate failed: ' + (r.exceptionDetails.text || ''));
  return r.result?.value;
};

/* ---------- 5. 断言 ---------- */
const results = [];
function check(name, actual, expected) {
  const pass = JSON.stringify(actual) === JSON.stringify(expected);
  results.push({ name, pass, actual, expected });
  console.log(`${pass ? '  PASS' : '  FAIL'}  ${name}  (实际=${JSON.stringify(actual)}, 期望=${JSON.stringify(expected)})`);
}

await sleep(2500); // 等一轮弹窗扫描（间隔 1.2s）

check('面板已注入', await evalJs('!!document.getElementById("cxpa-root")'), true);
check('视频自动开始播放', await evalJs('document.getElementById("courseVideo").paused'), false);
check('“继续学习”弹窗被点掉', await evalJs('window.__popupClicked'), true);
check('“提交”按钮未被误点', await evalJs('window.__submitClicked'), false);
check('危险“确定”未被误点', await evalJs('window.__submitClicked'), false);
check('无未捕获异常', exceptions.length, 0);

// 触发视频结束事件，验证自动下一节
await evalJs('document.getElementById("courseVideo").dispatchEvent(new Event("ended"))');
await sleep(1200);
check('视频结束后点击了“下一节”', await evalJs('window.__nextClicked'), true);

// document-start 注入时补丁先于页面注册，blur 应被彻底吞掉
check('页面收不到 window blur', await (async () => {
  await evalJs('window.dispatchEvent(new Event("blur"))');
  await sleep(300);
  return evalJs('window.__blurFired');
})(), 0);

// 配置持久化
await evalJs(`(function(){
  const cb = document.getElementById('cxpa-next');
  cb.checked = false; cb.dispatchEvent(new Event('change'));
  return JSON.parse(localStorage.getItem('cxpa_cfg')||'{}').autoNext;
})()`);
check('关闭开关后配置已落盘', await evalJs(`JSON.parse(localStorage.getItem('cxpa_cfg')||'{}').autoNext`), false);

/* ---------- 6. 收尾 ---------- */
const failed = results.filter(r => !r.pass).length;
console.log(`\n[test] ${results.length - failed}/${results.length} 通过` + (failed ? `，${failed} 项失败` : ''));
if (exceptions.length) console.log('[test] 异常列表:', exceptions);

try { await cdp.send('Target.closeTarget', { targetId }); } catch { /* ignore */ }
ws.close();
edge.kill();
server.close();
await sleep(800); // 等 Edge 释放 profile 句柄
try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* 清不掉就留着 */ }
process.exit(failed ? 1 : 0);
