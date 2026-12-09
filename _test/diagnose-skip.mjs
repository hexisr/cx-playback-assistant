// 现场诊断：当前章节是不是没视频？脚本有没有判定？能不能点到“下一节”？
const PORT = process.env.CXPA_PORT || '9223';
const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
const pages = list.filter(t => t.type === 'page' && /chaoxing\.com/i.test(t.url || ''));
const page = pages.find(t => /studentstudy/.test(t.url)) || pages[0];
if (!page) { console.error('没有学习通页面'); process.exit(1); }
console.log('页面: ' + page.url.slice(0, 120));

const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
let id = 0; const pending = new Map(); const ctxs = [];
ws.onmessage = ev => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
  if (m.method === 'Runtime.executionContextCreated') {
    const c = m.params.context;
    if (c.auxData?.frameId && c.auxData.isDefault) ctxs.push(c);
  }
};
const send = (method, params = {}) => new Promise(res => {
  const n = ++id; pending.set(n, res); ws.send(JSON.stringify({ id: n, method, params }));
});
await send('Runtime.enable');
await new Promise(r => setTimeout(r, 1200));

const DIAG = `(function(){
  function info(el){
    const r = el.getBoundingClientRect();
    return {
      tag: el.tagName, cls: (typeof el.className==='string'?el.className:'').slice(0,90),
      id: el.id||'', text: (el.textContent||'').trim().slice(0,14),
      vis: r.width>2 && r.height>2,
      onclick: (el.getAttribute&&el.getAttribute('onclick')||'').slice(0,50)
    };
  }
  const all = Array.from(document.querySelectorAll('a,button,div,span,li'));
  const nextLike = all.filter(e => /^(下一节|下一章|下一讲|下一个)$/.test((e.textContent||'').trim()));
  const vids = Array.from(document.querySelectorAll('video'));
  return JSON.stringify({
    href: location.href.slice(0,90),
    ver: window.__cxpaLoaded || null,
    videoCount: vids.length,
    vids: vids.map(v=>({t:Math.round(v.currentTime),paused:v.paused})),
    panel: !!document.getElementById('cxpa-root'),
    log: (document.getElementById('cxpa-log')||{}).textContent || null,
    nextLike: nextLike.map(info).slice(0, 8),
    selectors: {
      prevNextFocusNext: !!document.querySelector('#prevNextFocusNext'),
      nextChapter: document.querySelectorAll('.nextChapter').length,
      prev_next: document.querySelectorAll('.prev_next').length
    },
    quizHints: {
      hasQuizTitle: /测验|作业|考试/.test(document.title||'') || /测验|作业/.test((document.body?document.body.innerText:'').slice(0,400)),
      iframes: document.querySelectorAll('iframe').length
    }
  });
})()`;

for (const c of ctxs) {
  const r = await send('Runtime.evaluate', { expression: DIAG, returnByValue: true, contextId: c.id });
  const v = r.result?.result?.value;
  if (!v) continue;
  let o; try { o = JSON.parse(v); } catch { continue; }
  const interesting = o.videoCount || o.panel || o.nextLike.length || o.log;
  if (!interesting) continue;
  console.log('\n=== ' + o.href);
  console.log('  版本: ' + o.ver + '   视频数: ' + o.videoCount + '   面板: ' + o.panel);
  if (o.vids.length) console.log('  视频: ' + JSON.stringify(o.vids));
  console.log('  选择器命中: ' + JSON.stringify(o.selectors));
  console.log('  测验迹象: ' + JSON.stringify(o.quizHints));
  if (o.nextLike.length) {
    console.log('  “下一节”候选:');
    for (const n of o.nextLike) console.log('    ' + JSON.stringify(n));
  }
  if (o.log) console.log('  面板日志:\n' + o.log.split('\n').map(l => '    ' + l).join('\n'));
}
ws.close();
