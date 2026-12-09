// 验证启动器方案：Edge + injector.mjs 注入后，面板与弹窗行为是否正常
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PORT = 8765;
const CDP_PORT = 9261;
import { EDGE_PATH as EDGE } from './edge-path.mjs';
const NODE = process.execPath;
const sleep = ms => new Promise(r => setTimeout(r, ms));

const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  const full = path.join(__dirname, url === '/' ? '/index.html' : url);
  if (!full.startsWith(__dirname) || !fs.existsSync(full)) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(fs.readFileSync(full));
});
await new Promise(r => server.listen(PORT, '127.0.0.1', r));

const profile = path.join(__dirname, '.edge-profile-injector');
fs.rmSync(profile, { recursive: true, force: true });

const edge = spawn(EDGE, [
  '--headless=new',
  `--remote-debugging-port=${CDP_PORT}`,
  `--user-data-dir=${profile}`,
  '--no-first-run', '--no-default-browser-check', '--disable-gpu',
  `http://127.0.0.1:${PORT}/index.html`
], { stdio: 'ignore' });

// 等调试口
let ready = false;
for (let i = 0; i < 50; i++) {
  try { await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`); ready = true; break; } catch { }
  await sleep(300);
}
if (!ready) { console.error('Edge 调试口未就绪'); process.exit(1); }

// 启动注入器（输出直接打印）
const injector = spawn(NODE, [path.join(ROOT, 'launcher', 'injector.mjs')], {
  env: { ...process.env, CXPA_PORT: String(CDP_PORT), CXPA_MATCH_ALL: '1' },
  stdio: 'inherit'
});

await sleep(6000); // 等注入器轮询 + 脚本初始化

// 连到页面目标做断言
const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
const page = list.find(t => t.type === 'page' && t.url.includes(String(PORT)));
if (!page) { console.error('找不到测试页面目标'); edge.kill(); injector.kill(); server.close(); process.exit(1); }

const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
let msgId = 0;
const pending = new Map();
ws.onmessage = ev => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
};
const evaluate = expr => new Promise(res => {
  const id = ++msgId;
  pending.set(id, m => res(m.result?.result?.value));
  ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression: expr, returnByValue: true } }));
});

const results = [];
const check = (name, actual, expected) => {
  const pass = JSON.stringify(actual) === JSON.stringify(expected);
  results.push(pass);
  console.log(`${pass ? '  PASS' : '  FAIL'}  ${name}  (实际=${JSON.stringify(actual)}, 期望=${JSON.stringify(expected)})`);
};

check('面板已注入（已加载页面也能注入）', await evaluate('!!document.getElementById("cxpa-root")'), true);
await sleep(2500);
check('“继续学习”弹窗被点掉', await evaluate('window.__popupClicked'), true);
check('“提交”按钮未被误点', await evaluate('window.__submitClicked'), false);
check('视频结束后点击“下一节”', await (async () => {
  await evaluate('document.getElementById("courseVideo").dispatchEvent(new Event("ended"))');
  await sleep(1200);
  return evaluate('window.__nextClicked');
})(), true);

// —— 后台保活 ——
check('保活补丁已进入页面主世界', await evaluate('window.__cxpaShim'), 1);
check('页面收不到 visibilitychange', await (async () => {
  await evaluate('document.dispatchEvent(new Event("visibilitychange"))');
  await sleep(200);
  return evaluate('window.__visFired');
})(), 0);
check('document.hidden 恒为 false', await evaluate('document.hidden'), false);
check('visibilityState 恒为 visible', await evaluate('document.visibilityState'), 'visible');
check('hasFocus() 恒为 true', await evaluate('document.hasFocus()'), true);
// 晚注入时页面的监听器先注册，blur 未必能被吞掉——这种情况靠下面的自动续播兜底，
// 所以这里不断言 __blurFired，只断言最终没有停在暂停。
check('被 blur 暂停后自动续播', await (async () => {
  await evaluate('window.__startPlay()');
  await sleep(300);
  const playing = await evaluate('document.getElementById("courseVideo").paused');
  // 页面被 blur 暂停，兜底应在 ~900ms 后拉回来
  await evaluate('window.dispatchEvent(new Event("blur"))');
  await sleep(2000);
  return { 暂停前播放: playing, 最终仍在暂停: await evaluate('document.getElementById("courseVideo").paused') };
})(), { 暂停前播放: false, 最终仍在暂停: false });

const failed = results.filter(x => !x).length;
console.log(`\n[注入器测试] ${results.length - failed}/${results.length} 通过`);

try { ws.close(); } catch { }
injector.kill();
edge.kill();
server.close();
await sleep(800);
try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { }
process.exit(failed ? 1 : 0);
