// 探测：学习通页面里每个 frame 是否都有我们的脚本
const PORT = process.env.CXPA_PORT || '9223';
const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
const pages = list.filter(t => t.type === 'page' && /chaoxing\.com/i.test(t.url || ''));
const page = pages.find(t => /studentstudy/.test(t.url)) || pages[0];
if (!page) { console.error('没找到学习通页面'); process.exit(1); }
console.log('检查页面：' + page.url.slice(0, 100));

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
    if (c.auxData && c.auxData.frameId) contexts.push(c);
  }
};
const send = (method, params = {}) => new Promise(res => {
  const n = ++id; pending.set(n, res);
  ws.send(JSON.stringify({ id: n, method, params }));
});

await send('Runtime.enable');
await send('Page.enable');
await new Promise(r => setTimeout(r, 1500)); // 等 context 事件到齐

const DIAG = `JSON.stringify({
  href: location.href.slice(0, 95),
  hasPanel: !!document.getElementById('cxpa-root'),
  shim: !!window.__cxpaShim,
  loaded: window.__cxpaLoaded || null,
  videos: Array.from(document.querySelectorAll('video')).map(v => ({
    t: Math.round(v.currentTime*10)/10, d: Math.round((v.duration||0)*10)/10,
    paused: v.paused, ended: v.ended
  })),
  iframes: document.querySelectorAll('iframe').length
})`;

console.log(`共 ${contexts.length} 个执行上下文\n`);
for (const c of contexts) {
  if (!c.auxData.isDefault) continue; // 只看主世界
  const r = await send('Runtime.evaluate', {
    expression: DIAG, returnByValue: true, contextId: c.id
  });
  const val = r.result?.result?.value;
  console.log(`--- frameId=${String(c.auxData.frameId).slice(0, 12)} ctx=${c.id} ${val ? '' : '(取值失败)'}`);
  if (val) {
    try {
      const o = JSON.parse(val);
      console.log(`    ${o.href}`);
      console.log(`    面板: ${o.hasPanel}  补丁: ${o.shim}  版本: ${o.loaded}  视频数: ${o.videos.length}  子iframe: ${o.iframes}`);
      for (const v of o.videos) console.log(`      视频 ${v.t}/${v.d} paused=${v.paused} ended=${v.ended}`);
    } catch { console.log('   ' + val); }
  }
}
ws.close();
