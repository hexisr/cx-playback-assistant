// 刷新真实课程页，然后逐 frame 检查：按钮在哪、视频是否自动播放
const PORT = process.env.CXPA_PORT || '9223';
const sleep = ms => new Promise(r => setTimeout(r, ms));

const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
const page = list.find(t => t.type === 'page' && /studentstudy/.test(t.url || ''));
if (!page) { console.error('没找到 studentstudy 页面'); process.exit(1); }
console.log('目标页面：' + page.url.slice(0, 100));

const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });

let id = 0;
const pending = new Map();
const contexts = [];
ws.onmessage = ev => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
  if (m.method === 'Runtime.executionContextCreated') {
    const c = m.params.context;
    if (c.auxData?.frameId && c.auxData.isDefault) contexts.push(c);
  }
};
const send = (method, params = {}) => new Promise(res => {
  const n = ++id; pending.set(n, res);
  ws.send(JSON.stringify({ id: n, method, params }));
});

await send('Page.enable');
await send('Runtime.enable');
console.log('刷新页面…');
await send('Page.reload', { ignoreCache: false });
await sleep(9000);

const DIAG = `JSON.stringify({
  href: location.href.slice(0, 85),
  hasPanel: !!document.getElementById('cxpa-root'),
  ver: window.__cxpaLoaded || null,
  videos: Array.from(document.querySelectorAll('video')).map(v => ({
    t: Math.round(v.currentTime*10)/10,
    d: Math.round((v.duration||0)*10)/10,
    paused: v.paused, ended: v.ended
  }))
})`;

console.log(`\n共 ${contexts.length} 个主世界 context`);
for (const c of contexts) {
  const r = await send('Runtime.evaluate', { expression: DIAG, returnByValue: true, contextId: c.id });
  const val = r.result?.result?.value;
  if (!val) continue;
  let o;
  try { o = JSON.parse(val); } catch { continue; }
  if (!o.videos.length && !o.hasPanel) continue;
  console.log(`\n${o.href}`);
  console.log(`  面板: ${o.hasPanel ? '有 ✓' : '无'}   脚本版本: ${o.ver || '未注入 ✗'}`);
  for (const v of o.videos) {
    console.log(`  视频: ${v.t}/${v.d}  paused=${v.paused}  ended=${v.ended}  ${v.paused ? '⚠ 未在播放' : '✓ 正在播放'}`);
  }
}
ws.close();
