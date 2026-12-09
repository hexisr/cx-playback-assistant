// 连到正在运行的 Edge（9223），把学习通页面里与"下一节"相关的真实结构打印出来
const PORT = process.env.CXPA_PORT || '9223';

const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
console.log('目标列表：');
for (const t of list) {
  if (!['page', 'iframe'].includes(t.type)) continue;
  console.log(`  [${t.type}] ${String(t.url).slice(0, 90)}`);
}

const DIAG = `
(function(){
  function pick(el){
    const r = el.getBoundingClientRect();
    return {
      tag: el.tagName,
      cls: (typeof el.className === 'string' ? el.className : '').slice(0, 120),
      id: el.id || '',
      text: (el.textContent || '').trim().slice(0, 20),
      visible: r.width > 2 && r.height > 2,
      onclick: (el.getAttribute && el.getAttribute('onclick') || '').slice(0, 60),
      href: (el.getAttribute && el.getAttribute('href') || '').slice(0, 60)
    };
  }
  const all = Array.from(document.querySelectorAll('a,button,div,span,li,td'));
  const nextLike = all.filter(e => /下一节|下一章|下一讲/.test((e.textContent || '').trim()) && (e.textContent || '').trim().length <= 12);
  const videos = Array.from(document.querySelectorAll('video')).map(v => ({
    src: (v.currentSrc || v.src || '').slice(0, 70),
    paused: v.paused, ended: v.ended,
    t: Math.round(v.currentTime * 10) / 10, d: Math.round((v.duration || 0) * 10) / 10
  }));
  return JSON.stringify({
    url: location.href,
    top: window === window.top,
    hasPanel: !!document.getElementById('cxpa-root'),
    videos,
    iframes: Array.from(document.querySelectorAll('iframe')).map(f => ({
      id: f.id, cls: (f.className||'').slice(0,40), src: (f.src || f.getAttribute('src') || '').slice(0, 80)
    })),
    nextLike: nextLike.map(pick),
    prevNextNext: Array.from(document.querySelectorAll('#prevNextFocusNext, .prev_next, [class*="next_btn"], [class*="prev_next"]')).map(pick)
  }, null, 1);
})()
`;

async function probeTarget(t) {
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  const out = await new Promise(res => {
    ws.onmessage = ev => {
      const m = JSON.parse(ev.data);
      if (m.id === 1) res(m.result);
    };
    ws.send(JSON.stringify({
      id: 1, method: 'Runtime.evaluate',
      params: { expression: DIAG, returnByValue: true }
    }));
  });
  try { ws.close(); } catch { }
  return out?.result?.value;
}

for (const t of list) {
  if (!['page', 'iframe'].includes(t.type)) continue;
  if (!/chaoxing\.com/i.test(t.url || '')) continue;
  console.log(`\n===== ${t.type} ${String(t.url).slice(0, 80)} =====`);
  try {
    const v = await probeTarget(t);
    console.log(v || '(无返回，可能已关闭或无法执行)');
  } catch (e) {
    console.log('探测失败: ' + e.message);
  }
}
