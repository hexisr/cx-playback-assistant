// 注入器：把播放助手注入到 Edge 里所有学习通页面
//
// 双保险：
//   1) Page.addScriptToEvaluateOnNewDocument —— 让脚本在 document-start 就跑，补丁能抢到事件顺序
//   2) 监听 Runtime.executionContextCreated —— 每个新文档/新 frame 的上下文一出现就立刻 evaluate
// 第 2 条是关键：跨章节导航、嵌套 iframe 里，只靠第 1 条并不总能注入到。
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT_PATH = path.resolve(HERE, '..', 'cx-playback-assistant.user.js');
const PORT = process.env.CXPA_PORT || '9223';
const MATCH_ALL = process.env.CXPA_MATCH_ALL === '1';
const POLL_MS = 1000;

const LAUNCH = process.argv.includes('--launch');
const URL_TO_OPEN = process.env.CXPA_URL || 'https://i.chaoxing.com';
const PROFILE_DIR = process.env.CXPA_PROFILE || path.join(HERE, 'edge-profile');
const HEADLESS = process.env.CXPA_HEADLESS === '1';

if (!fs.existsSync(SCRIPT_PATH)) {
  console.error(`找不到脚本：${SCRIPT_PATH}`);
  process.exit(1);
}
const source = fs.readFileSync(SCRIPT_PATH, 'utf8');

// 带守卫的版本：脚本自带版本号，版本不同才注入；
// 注入前先调用旧实例的 teardown，避免同一文档里残留两个实例
const SCRIPT_VERSION = '1.4.1';
const GUARDED = `if (window.__cxpaLoaded !== '${SCRIPT_VERSION}') {\n`
  + `try { if (window.__cxpaTeardown) window.__cxpaTeardown(); } catch (e) {}\n`
  + `try { window.__cxpaLoaded = '${SCRIPT_VERSION}'; } catch (e) {}\n`
  + `${source}\n}`;

const sleep = ms => new Promise(r => setTimeout(r, ms));
const ts = () => new Date().toLocaleTimeString('zh-CN', { hour12: false });

/* ------------------------------------------------------------------ *
 * CDP 客户端
 * ------------------------------------------------------------------ */

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.eventHandlers = [];
    ws.onmessage = ev => {
      const m = JSON.parse(ev.data);
      if (m.id && this.pending.has(m.id)) {
        const { res, rej } = this.pending.get(m.id);
        this.pending.delete(m.id);
        m.error ? rej(new Error(m.error.message || JSON.stringify(m.error))) : res(m.result);
        return;
      }
      for (const h of this.eventHandlers) {
        try { h(m); } catch (e) { /* ignore */ }
      }
    };
  }
  onEvent(fn) { this.eventHandlers.push(fn); }
  send(method, params = {}, sessionId) {
    const id = ++this.id;
    return new Promise((res, rej) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rej(new Error(`${method} 超时`));
      }, 8000);
      this.pending.set(id, {
        res: v => { clearTimeout(timer); res(v); },
        rej: e => { clearTimeout(timer); rej(e); }
      });
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }
}

/* ------------------------------------------------------------------ *
 * 启动器（--launch 时自己拉起 Edge）
 * ------------------------------------------------------------------ */

function findEdge() {
  const candidates = [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
  ];
  for (const c of candidates) if (fs.existsSync(c)) return c;
  return null;
}

if (LAUNCH) {
  const edge = findEdge();
  if (!edge) {
    console.error('找不到 msedge.exe，请确认 Edge 装在默认位置。');
    process.exit(1);
  }
  fs.mkdirSync(PROFILE_DIR, { recursive: true });
  const args = [
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${PROFILE_DIR}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-features=msEdgeFirstRunExperience,CalculateNativeWinOcclusion,msSleepingTabs,msEdgeTabPreloading,IntensiveWakeUpThrottling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--disable-background-timer-throttling',
    '--autoplay-policy=no-user-gesture-required'
  ];
  if (HEADLESS) args.push('--headless=new', '--disable-gpu');
  args.push(URL_TO_OPEN);
  const child = spawn(edge, args, { detached: true, stdio: 'ignore' });
  child.unref();
  console.log(`[${ts()}] 已用独立配置启动 Edge`);
}

/* ------------------------------------------------------------------ *
 * 连接
 * ------------------------------------------------------------------ */

async function waitForDebugger() {
  for (let i = 0; i < 80; i++) {
    try {
      const j = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json();
      if (j.webSocketDebuggerUrl) return j.webSocketDebuggerUrl;
    } catch { /* 还在启动 */ }
    await sleep(400);
  }
  return null;
}

const wsUrl = await waitForDebugger();
if (!wsUrl) {
  console.error(`\n[!] 连不上 Edge 的调试端口 ${PORT}。`);
  console.error('    请确认浏览器是用本启动器打开的。');
  process.exit(1);
}

const ws = new WebSocket(wsUrl);
await new Promise((res, rej) => {
  ws.onopen = res;
  ws.onerror = () => rej(new Error('WebSocket 连接失败（调试端口可能被占用）'));
});
const cdp = new CDP(ws);

const sessionByTarget = new Map(); // targetId -> sessionId
const injectedContexts = new Set(); // sessionId:contextId

// 只注入真正干活的页面：about:blank 编辑器、客服机器人、登录/统计类 frame 都不注入
const NOISE_HOST = /robot-lc|passport2?|sso|detect\.|photo\.|mc\.m\.5read|\/chat\//i;
const urlOk = url => {
  if (MATCH_ALL) return true;
  const u = url || '';
  if (!/chaoxing\.com|\.edu\.cn/i.test(u)) return false;
  if (NOISE_HOST.test(u)) return false;
  return true;
};

// 只对“真正可能要用”的页面打详细日志，其余只计数，避免刷屏
const INTERESTING = /video|knowledge|studentstudy|mycourse|ananas/i;
let quietCount = 0;

/** 在某个上下文里执行脚本 */
async function injectInto(sessionId, contextId, label, url, retried) {
  const key = `${sessionId}:${contextId}`;
  if (injectedContexts.has(key)) return;
  injectedContexts.add(key);

  const run = () => cdp.send('Runtime.evaluate', {
    expression: GUARDED,
    contextId,
    awaitPromise: false
  }, sessionId);

  try {
    await run();
    if (INTERESTING.test(url || '') || MATCH_ALL) {
      console.log(`[${ts()}] 注入 ✓ ${label}`);
    } else {
      quietCount++;
    }
  } catch (e) {
    // 上下文可能在发现与执行之间被销毁了（导航、frame 重建），稍后重试一次
    if (!retried) {
      await new Promise(r => setTimeout(r, 600));
      injectedContexts.delete(key);
      return injectInto(sessionId, contextId, label, url, true);
    }
    injectedContexts.delete(key);
    console.log(`[${ts()}] 注入失败 ${label}：${e.message}`);
  }
}

async function attach(targetId, url) {
  if (sessionByTarget.has(targetId)) return;
  try {
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    sessionByTarget.set(targetId, sessionId);
    await cdp.send('Runtime.enable', {}, sessionId);
    await cdp.send('Page.enable', {}, sessionId).catch(() => {});
    // 双保险之一：以后的新文档在 document-start 就注入
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: GUARDED, runImmediately: true
    }, sessionId).catch(() => {});
    console.log(`[${ts()}] 已挂载 ${String(url).slice(0, 80)}`);
  } catch (e) {
    sessionByTarget.delete(targetId);
    console.log(`[${ts()}] 挂载失败：${e.message}`);
  }
}

// 双保险之二：任何新执行上下文（新文档、新 frame）一出现就注入
cdp.onEvent(m => {
  if (m.method === 'Runtime.executionContextCreated') {
    const c = m.params?.context;
    if (!c || !c.auxData || c.auxData.isDefault !== true) return; // 只处理主世界
    const frameId = c.auxData.frameId;
    if (!frameId) return;
    const sessionId = m.sessionId;
    if (!sessionId) return;
    const url = (c.origin || '') + '';
    if (!urlOk(url)) return;
    injectInto(sessionId, c.id, `ctx#${c.id} ${String(url).slice(0, 60)}`, url);
    return;
  }
  if (m.method === 'Runtime.executionContextsCleared') {
    // 文档被替换，清掉记录，让新上下文能重新注入
    const sid = m.sessionId;
    if (!sid) return;
    for (const k of [...injectedContexts]) {
      if (k.startsWith(sid + ':')) injectedContexts.delete(k);
    }
  }
});

/* ------------------------------------------------------------------ *
 * 主循环：发现新目标并挂载
 * ------------------------------------------------------------------ */

console.log(`[${ts()}] 已连接调试端口 ${PORT}`);
console.log(`[${ts()}] 新页面/新 frame 出现时会自动注入，这个窗口保持开着（Ctrl+C 退出）\n`);

// 静默注入的次要 frame 只做汇总，避免刷屏
setInterval(() => {
  if (quietCount > 0) {
    console.log(`[${ts()}] 另有 ${quietCount} 个次要 frame 已静默注入`);
    quietCount = 0;
  }
}, 30000);

async function tick() {
  let list;
  try {
    list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
  } catch {
    console.error(`[${ts()}] Edge 已关闭，注入器退出`);
    process.exit(0);
  }
  for (const t of list) {
    if (!['page', 'iframe', 'webview'].includes(t.type)) continue;
    if (!MATCH_ALL && !/chaoxing\.com/i.test(t.url || '')) continue;
    await attach(t.id, t.url);
  }
}

// 清掉已经不存在的 target 记录
setInterval(async () => {
  try {
    const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
    const ids = new Set(list.map(t => t.id));
    for (const id of [...sessionByTarget.keys()]) {
      if (!ids.has(id)) sessionByTarget.delete(id);
    }
  } catch { /* ignore */ }
}, 5000);

await tick();
while (true) {
  await sleep(POLL_MS);
  await tick();
}
