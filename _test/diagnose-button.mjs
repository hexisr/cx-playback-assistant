// 诊断"按钮看不见"：面板是否存在、在视口里的什么位置、有没有被挡住
const PORT = process.env.CXPA_PORT || '9223';
const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
const page = list.find(t => t.type === 'page' && /studentstudy|knowledge/.test(t.url || ''));
if (!page) { console.error('没找到课程页面'); process.exit(1); }
console.log('页面：' + page.url.slice(0, 110));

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

await send('Runtime.enable');
await new Promise(r => setTimeout(r, 1200));

const DIAG = `(function(){
  function rect(el){
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
  }
  const root = document.getElementById('cxpa-root');
  const btn = document.getElementById('cxpa-btn');
  const v = document.querySelector('video');
  let covered = null;
  if (btn) {
    const r = btn.getBoundingClientRect();
    const cx = Math.round(r.x + r.width / 2), cy = Math.round(r.y + r.height / 2);
    const top = document.elementFromPoint(cx, cy);
    covered = top ? (top.id || top.tagName) : null;
  }
  return JSON.stringify({
    href: location.href.slice(0, 80),
    viewport: { w: innerWidth, h: innerHeight },
    body: document.body ? rect(document.body) : null,
    video: v ? rect(v) : null,
    root: root ? rect(root) : null,
    btn: btn ? rect(btn) : null,
    btnDisplay: btn ? getComputedStyle(btn).display + '/' + getComputedStyle(btn).visibility : null,
    rootParent: root && root.parentElement ? root.parentElement.tagName : null,
    topElementAtBtnCenter: covered
  });
})()`;

for (const c of contexts) {
  const r = await send('Runtime.evaluate', { expression: DIAG, returnByValue: true, contextId: c.id });
  const val = r.result?.result?.value;
  if (!val) continue;
  let o;
  try { o = JSON.parse(val); } catch { continue; }
  if (!o.video && !o.btn) continue;
  console.log('\n' + o.href);
  console.log('  视口 ' + o.viewport.w + 'x' + o.viewport.h + '   body ' + JSON.stringify(o.body));
  console.log('  视频 ' + JSON.stringify(o.video));
  console.log('  面板根 ' + JSON.stringify(o.root) + '  父节点=' + o.rootParent);
  console.log('  按钮   ' + JSON.stringify(o.btn) + '  display=' + o.btnDisplay);
  console.log('  按钮中心最上层元素: ' + o.topElementAtBtnCenter);
  if (o.btn) {
    const outX = o.btn.x < 0 || o.btn.x + o.btn.w > o.viewport.w;
    const outY = o.btn.y < 0 || o.btn.y + o.btn.h > o.viewport.h;
    console.log('  是否出视口: ' + (outX || outY ? '是 ⚠' : '否'));
  }
}
ws.close();
