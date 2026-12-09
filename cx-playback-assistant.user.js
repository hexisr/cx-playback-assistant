// ==UserScript==
// @name         学习通 播放助手 (Playback Assistant)
// @namespace    local.cxpa
// @version      1.4.1
// @description  正常倍速播放；跳过打断提示、结束自动下一节、换节自动播放、无视频章节跳过、断点续播、静音、后台不暂停。不伪造进度、不改倍速上限、不答题。
// @author       local
// @match        *://*.chaoxing.com/*
// @match        *://*.chaoxing.com.cn/*
// @match        *://*.edu.cn/*
// @run-at       document-start
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_notification
// ==/UserScript==

(function () {
  'use strict';

  const VERSION = '1.4.1';
  try { window.__cxpaLoaded = VERSION; } catch (e) { /* ignore */ }

  /* ================================================================== *
   * 0. 环境与配置
   * ================================================================== */

  const IS_TOP = (() => {
    try { return window.top === window.self; } catch (e) { return false; }
  })();

  const DEFAULTS = {
    enabled: true,
    autoDismiss: true,       // 点掉“继续学习 / 是否还在观看”
    autoNext: true,          // 播完自动下一节
    autoPlay: true,          // 换节后自动开播
    skipNoVideo: true,       // 无视频章节自动跳过
    noVideoWaitMs: 8000,     // 判定“真的没视频”的等待时间
    resume: true,            // 断点续播
    muted: true,             // 静音
    notify: true,            // 播完提醒
    rate: 1,                 // 倍速（不做超限加速）
    forceKeepPlaying: false, // 平台暂停时强行续播
    keepInBackground: true,  // 切后台不暂停
    wakeLock: true,          // 播放期间阻止息屏
    scanMs: 1200             // 扫描间隔
  };

  const hasGM = typeof GM_getValue === 'function' && typeof GM_setValue === 'function';

  function loadCfg() {
    let raw = null;
    try { if (hasGM) raw = GM_getValue('cxpa_cfg', null); } catch (e) { /* ignore */ }
    if (raw == null) {
      try { raw = localStorage.getItem('cxpa_cfg'); } catch (e) { /* ignore */ }
    }
    let obj = {};
    if (raw) {
      try { obj = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch (e) { obj = {}; }
    }
    return Object.assign({}, DEFAULTS, obj || {});
  }

  const cfg = loadCfg();

  function saveCfg() {
    try { if (hasGM) GM_setValue('cxpa_cfg', cfg); } catch (e) { /* ignore */ }
    try { localStorage.setItem('cxpa_cfg', JSON.stringify(cfg)); } catch (e) { /* ignore */ }
  }

  const stats = { dismissed: 0, resumed: 0, nextClicks: 0, finished: 0 };

  /** 可回收的定时器：升级脚本时统一清理，避免旧实例残留 */
  const timers = [];
  function every(fn, ms) {
    const id = setInterval(fn, ms);
    timers.push(id);
    return id;
  }

  /* ================================================================== *
   * 1. 跨 frame 状态
   * ================================================================== */

  let topAck = false;
  let childHasVideo = false;
  let childVideoAt = 0;
  const CHILD_VIDEO_TTL = 6000;   // 子 frame 心跳有效期

  /** 子 frame 上报的状态：source window -> { ended, at } */
  const childStates = new Map();

  function childVideoFresh() {
    return childHasVideo && (Date.now() - childVideoAt < CHILD_VIDEO_TTL);
  }

  /** 本 frame 及其子树里所有视频是否都已播完；返回 null 表示子树里根本没有视频 */
  function frameEndedFlag() {
    const local = Array.from(document.querySelectorAll('video'));
    const now = Date.now();
    let childSaw = false;
    let childAllEnded = true;
    for (const [src, st] of [...childStates]) {
      if (now - st.at > CHILD_VIDEO_TTL) { childStates.delete(src); continue; }
      childSaw = true;
      if (!st.ended) childAllEnded = false;
    }
    if (!local.length && !childSaw) return null;
    const localEnded = local.every(v => v.ended || v.__cxpaDone);
    return localEnded && childAllEnded;
  }

  /* ================================================================== *
   * 2. 后台保活：让页面以为一直在前台
   * ================================================================== */

  const SHIM_CODE = `(function(){
    if (window.__cxpaShim) return;
    window.__cxpaShim = 1;
    try {
      Object.defineProperty(Document.prototype, 'hidden', { configurable: true, get: function () { return false; } });
      Object.defineProperty(Document.prototype, 'visibilityState', { configurable: true, get: function () { return 'visible'; } });
    } catch (e) {}
    try { document.hasFocus = function () { return true; }; } catch (e) {}
    var hasVideo = function () { return !!document.querySelector('video'); };
    var swallow = function (ev) {
      if (!hasVideo()) return;
      ev.stopImmediatePropagation();
      if (ev.type === 'blur' && ev.preventDefault) ev.preventDefault();
    };
    ['visibilitychange', 'webkitvisibilitychange', 'blur', 'focusout'].forEach(function (t) {
      window.addEventListener(t, swallow, true);
      document.addEventListener(t, swallow, true);
    });
  })();`;

  let shimInstalled = false;

  function installBackgroundShim() {
    if (shimInstalled || !cfg.keepInBackground) return;
    shimInstalled = true;

    // 路径 1：直接改（脚本跑在页面主世界时生效）
    try {
      Object.defineProperty(Document.prototype, 'hidden', { configurable: true, get: () => false });
      Object.defineProperty(Document.prototype, 'visibilityState', { configurable: true, get: () => 'visible' });
      document.hasFocus = () => true;
      const swallow = ev => {
        if (!cfg.keepInBackground) return;
        if (!document.querySelector('video')) return;
        ev.stopImmediatePropagation();
        if (ev.type === 'blur' && ev.preventDefault) ev.preventDefault();
      };
      ['visibilitychange', 'webkitvisibilitychange', 'blur', 'focusout'].forEach(t => {
        window.addEventListener(t, swallow, true);
        document.addEventListener(t, swallow, true);
      });
    } catch (e) { /* ignore */ }

    // 路径 2：插 <script> 到页面里（油猴沙箱模式下只有这样才能作用到页面）
    const injectTag = () => {
      try {
        const s = document.createElement('script');
        s.textContent = SHIM_CODE;
        (document.head || document.documentElement).appendChild(s);
        s.remove();
        return true;
      } catch (e) { return false; }
    };
    if (!injectTag()) {
      document.addEventListener('readystatechange', function once() {
        if (injectTag()) document.removeEventListener('readystatechange', once);
      });
    }
  }

  let wakeLock = null;

  async function ensureWakeLock() {
    if (!cfg.wakeLock || !cfg.keepInBackground) return;
    if (!('wakeLock' in navigator) || wakeLock) return;
    const v = currentVideo;
    if (!v || v.paused || v.ended) return;
    try {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    } catch (e) { /* ignore */ }
  }

  /* ================================================================== *
   * 3. 进度存储
   * ================================================================== */

  function hash(str) {
    let h = 5381;
    for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) | 0;
    return (h >>> 0).toString(36);
  }

  function posKey(video) {
    const src = video.currentSrc || video.src || '';
    const base = src ? src.split('?')[0] : location.pathname + location.search;
    return 'cxpa:pos:' + hash(base);
  }

  function savePos(video) {
    if (!cfg.resume || !isFinite(video.duration) || video.duration <= 0) return;
    try {
      localStorage.setItem(posKey(video), JSON.stringify({
        t: Math.floor(video.currentTime),
        d: Math.floor(video.duration),
        at: Date.now()
      }));
    } catch (e) { /* ignore */ }
  }

  function readPos(video) {
    try {
      const raw = localStorage.getItem(posKey(video));
      if (!raw) return null;
      const o = JSON.parse(raw);
      if (!o || typeof o.t !== 'number') return null;
      if (Date.now() - (o.at || 0) > 14 * 864e5) return null;
      return o;
    } catch (e) { return null; }
  }

  /* ================================================================== *
   * 4. 视频接管
   * ================================================================== */

  const attached = new WeakSet();
  let currentVideo = null;
  let lastUserActionAt = 0;
  let needsGesture = false;

  function fmt(sec) {
    sec = Math.max(0, Math.floor(sec || 0));
    const m = Math.floor(sec / 60), s = sec % 60, h = Math.floor(m / 60);
    return h > 0
      ? `${h}:${String(m % 60).padStart(2, '0')}:${String(s).padStart(2, '0')}`
      : `${m}:${String(s).padStart(2, '0')}`;
  }

  function applyRate(video) {
    const r = Number(cfg.rate) || 1;
    if (r > 0 && Math.abs((video.playbackRate || 1) - r) > 0.01) {
      try { video.playbackRate = r; } catch (e) { /* ignore */ }
    }
  }

  /** 本 frame 里的全部视频（一个页面可能有两个及以上） */
  function videosHere() {
    return Array.from(document.querySelectorAll('video'));
  }

  /** 另有视频正在播放时，不要抢着自动开播（避免两个同时播） */
  function anotherLocalPlaying(except) {
    return videosHere().some(v => v !== except && !v.paused && !v.ended);
  }

  function tryAutoPlay(video, why) {
    if (!cfg.enabled || !cfg.autoPlay) return;
    if (!video || video.ended) return;
    if (!video.paused && video.currentTime > 0) return;
    if (anotherLocalPlaying(video)) return;

    const attempt = () => {
      if (!cfg.enabled || !cfg.autoPlay) return;
      if (!video.paused || video.ended) return;
      if (anotherLocalPlaying(video)) return;
      video.play().then(() => {
        needsGesture = false;
        log('自动开始播放（' + why + '）');
      }).catch(err => {
        const name = (err && err.name) || 'error';
        if (name === 'AbortError') return;            // 被新加载打断，正常
        if (name === 'NotAllowedError') {
          needsGesture = true;
          log('自动播放被浏览器策略拦下，点一下页面任意处即可');
          return;
        }
        log('自动播放失败（' + name + '）');
      });
    };

    attempt();
    setTimeout(attempt, 700);
    setTimeout(attempt, 2200);
  }

  // 自动播放被拦时，任意一次点击补一次
  window.addEventListener('pointerdown', () => {
    if (!needsGesture) return;
    const v = currentVideo;
    if (!v || !v.paused || v.ended) return;
    needsGesture = false;
    v.play().catch(() => { /* ignore */ });
  }, true);

  function attachVideo(video) {
    if (!video || attached.has(video)) return;
    attached.add(video);
    currentVideo = video;
    log('接管视频: ' + (video.currentSrc || video.src || '(无 src)').slice(0, 70));

    if (cfg.muted) video.muted = true;
    applyRate(video);
    tryAutoPlay(video, 'attach');
    video.addEventListener('canplay', () => tryAutoPlay(video, 'canplay'));
    video.addEventListener('loadeddata', () => tryAutoPlay(video, 'loadeddata'));

    video.addEventListener('loadedmetadata', () => {
      if (!cfg.enabled) return;
      if (cfg.muted) video.muted = true;
      applyRate(video);
      if (!cfg.resume) return;
      const saved = readPos(video);
      if (!saved) return;
      const remain = video.duration - saved.t;
      if (saved.t > 10 && remain > 20) {
        try {
          video.currentTime = saved.t;
          stats.resumed++;
          log('续播到 ' + fmt(saved.t) + '（共 ' + fmt(video.duration) + '）');
        } catch (e) { /* ignore */ }
      }
    });

    let lastSave = 0;
    video.addEventListener('timeupdate', () => {
      if (!cfg.enabled) return;
      const now = Date.now();
      if (now - lastSave > 5000) { lastSave = now; savePos(video); }
      if (cfg.autoNext && isFinite(video.duration) && video.duration > 0) {
        if (video.currentTime >= video.duration - 0.6 && !video.paused) onVideoEnd('near-end', video);
      }
    });

    video.addEventListener('ended', () => onVideoEnd('ended', video));

    video.addEventListener('play', () => {
      if (cfg.muted) video.muted = true;
      applyRate(video);
      ensureWakeLock();
    });

    video.addEventListener('pause', () => {
      savePos(video);
      if (!cfg.enabled || video.ended) return;
      if (Date.now() - lastUserActionAt < 3000) return;
      if (!(cfg.forceKeepPlaying || cfg.keepInBackground)) return;
      setTimeout(() => {
        if (!video.paused || video.ended) return;
        if (Date.now() - lastUserActionAt < 3000) return;
        log('检测到非用户暂停，尝试续播');
        video.play().catch(() => { /* ignore */ });
      }, 900);
    });

    ['pointerdown', 'click', 'keydown', 'seeked'].forEach(evt => {
      video.addEventListener(evt, () => { lastUserActionAt = Date.now(); }, true);
    });
    if (video.parentElement) {
      video.parentElement.addEventListener('pointerdown', () => { lastUserActionAt = Date.now(); }, true);
    }
  }

  /* ================================================================== *
   * 5. 扫描与面板归属
   * ================================================================== */

  function panelWorthBuilding() {
    const proto = location.protocol;
    if (proto === 'about:' || proto === 'javascript:') return false;
    const b = document.body;
    if (!b) return false;
    const r = b.getBoundingClientRect();
    return r.width > 80 && r.height > 80;
  }

  function scanVideos() {
    const list = document.querySelectorAll('video');
    list.forEach(attachVideo);
    if (!currentVideo || !document.contains(currentVideo)) {
      currentVideo = list.length ? list[0] : null;
    }
    if (list.length) {
      resetNoVideoWatch();
      buildPanel();
      if (!IS_TOP) {
        // 心跳：父层只认最近 6 秒内的上报；ended 表示本 frame 子树里都播完了
        try {
          window.parent.postMessage({ __cxpa: 'video-present', ended: frameEndedFlag() }, '*');
        } catch (e) { /* ignore */ }
      }
    }
  }

  /* ================================================================== *
   * 6. 弹窗清理
   * ================================================================== */

  const SPECIFIC_TEXT = /^(继续学习|继续观看|继续播放|继续听讲|继续听课|继续)$/;
  const GENERIC_TEXT = /^(确定|好的|我知道了|知道了|我已知晓)$/;
  const DIALOG_CUE = /(继续学习|继续观看|继续播放|是否还在|是否离开|离开页面|仍在观看|长时间未操作|超时|挂机)/;
  const DANGER_TEXT = /(提交|交卷|开始考试|删除|退课|退出|购买|支付|签到|注销)/;
  const CONTAINER_HINT = /(mask|dialog|popup|modal|layer|alert|tips?|ans-pop|face-?box|cx-?pop)/i;

  function isVisible(el) {
    if (!el || !el.getBoundingClientRect) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    const st = getComputedStyle(el);
    return st.visibility !== 'hidden' && st.display !== 'none' && st.opacity !== '0';
  }

  function dialogOf(el) {
    let p = el;
    for (let i = 0; i < 8 && p && p !== document.body; i++, p = p.parentElement) {
      if (!p) break;
      const cls = (p.className && String(p.className)) || '';
      const id = p.id || '';
      const role = p.getAttribute && p.getAttribute('role');
      if (role === 'dialog' || role === 'alertdialog') return p;
      if (CONTAINER_HINT.test(cls) || CONTAINER_HINT.test(id)) return p;
      const st = getComputedStyle(p);
      if ((st.position === 'fixed' || st.position === 'absolute') && i <= 3) return p;
    }
    return null;
  }

  function sweepPopups() {
    if (!cfg.enabled || !cfg.autoDismiss) return;

    // 性能：先只扫浮层容器和已知按钮，避免在长页面上遍历成千上万个 span/a
    const scopes = [];
    const containers = document.querySelectorAll(
      '[class*=mask],[class*=dialog],[class*=popup],[class*=pop],[class*=layer],[role=dialog]'
    );
    for (const c of containers) {
      if (c.childElementCount && isVisible(c)) scopes.push(c);
      if (scopes.length >= 12) break;   // 最多看 12 个浮层
    }
    const quick = document.querySelectorAll('.jb_btn, .ans-btn, .btn');

    let budget = 1500;
    const tryEl = el => {
      if (budget-- <= 0) return false;
      if (!isVisible(el)) return false;
      const text = (el.innerText || el.value || '').trim();
      if (!text || text.length > 16) return false;
      if (DANGER_TEXT.test(text)) return false;

      const dialog = dialogOf(el);
      const isSpecific = SPECIFIC_TEXT.test(text);
      const isGeneric = GENERIC_TEXT.test(text);
      if (!isSpecific && !isGeneric) return false;
      if (isSpecific && !dialog) return false;
      if (isGeneric) {
        if (!dialog) return false;
        const ctx = (dialog.innerText || '') + ' ' + (dialog.textContent || '');
        if (!DIALOG_CUE.test(ctx)) return false;
      }

      try {
        el.click();
        stats.dismissed++;
        log('点掉提示：「' + text + '」');
        updatePanel();
      } catch (e) { /* ignore */ }
      return true;
    };

    for (const c of scopes) {
      for (const el of c.querySelectorAll('button, a, span, div')) {
        if (tryEl(el)) return;
        if (budget <= 0) return;
      }
    }
    for (const el of quick) {
      if (tryEl(el)) return;
      if (budget <= 0) return;
    }
  }

  /* ================================================================== *
   * 7. 自动下一节
   * ================================================================== */

  const NEXT_TEXTS = [/下一节/, /下一章/, /下一讲/, /下一课/, /下一单元/, /下一个/];
  const NEXT_SELECTORS = [
    '#prevNextFocusNext',
    '.prev_next.next',
    '.jb_btn.jb_btn_92',
    'a[onclick*="next"]',
    '[title="下一节"]',
    '[title="下一章"]'
  ];

  let lastNextAt = 0;

  function findNextControl() {
    for (const sel of NEXT_SELECTORS) {
      let els;
      try { els = document.querySelectorAll(sel); } catch (e) { continue; }
      for (const el of els) {
        if (isVisible(el) && !/disabled/i.test(el.className || '')) return el;
      }
    }

    const candidates = document.querySelectorAll('a, button, div[role="button"], span, li');
    for (const el of candidates) {
      if (!isVisible(el)) continue;
      const text = (el.innerText || '').trim();
      if (text.length > 12) continue;
      if (!NEXT_TEXTS.some(re => re.test(text))) continue;
      if (el.querySelector('a, button')) continue;
      return el;
    }

    const activeSelectors = [
      '.posCatalog_select.posCatalog_active',
      '.posCatalog_select.active',
      '#catalog .active',
      '.catalog_points_active',
      'li.active[onclick*="chapterId"]'
    ];
    for (const sel of activeSelectors) {
      let cur;
      try { cur = document.querySelector(sel); } catch (e) { continue; }
      if (!cur) continue;
      let nxt = cur.nextElementSibling;
      while (nxt && !isVisible(nxt)) nxt = nxt.nextElementSibling;
      if (nxt) return nxt.querySelector('a, [onclick]') || nxt;
    }
    return null;
  }

  function goNext(reason) {
    if (!cfg.enabled || !cfg.autoNext) return false;
    const now = Date.now();
    if (now - lastNextAt < 5000) return false;

    const el = findNextControl();
    if (!el) {
      log('本 frame 没有“下一节”，向上层转发（' + reason + '）');
      if (IS_TOP) notifyDone('本课程视频已播完（未找到下一节）');
      return false;
    }
    lastNextAt = now;
    stats.nextClicks++;
    log('进入下一节（' + reason + '）：' + (el.innerText || el.title || el.tagName).trim().slice(0, 40));
    try { el.click(); } catch (e) { log('点击下一节失败: ' + e.message); return false; }
    updatePanel();
    return true;
  }

  function onVideoEnd(reason, endedVideo) {
    // 自己维护完成标记：某些播放器触发 ended 事件时并不把 ended 置 true
    if (endedVideo) { endedVideo.__cxpaDone = true; endedVideo.__cxpaEnded = true; }

    // 同一 frame 里还有没播完的视频：接着播它，别急着进下一节
    const nextLocal = videosHere().find(v => v !== endedVideo && !v.ended && !v.__cxpaDone);
    if (nextLocal && cfg.autoPlay) {
      log('本章还有视频未播完，继续播放下一个');
      tryAutoPlay(nextLocal, 'next-local');
      return;
    }

    // 子树里还有别的 frame 没播完（例如一个章节里两个视频各占一个 iframe）：
    // 等它播完再统一触发，否则第一个播完就会把整章跳过
    const flag = frameEndedFlag();
    if (flag === false) {
      log('本层已播完，但还有其他视频未完成，等待（' + reason + '）');
      return;
    }

    if (goNext(reason)) return;
    if (!IS_TOP) {
      try { window.parent.postMessage({ __cxpa: 'ended', reason }, '*'); } catch (e) { /* ignore */ }
    }
  }

  function pollEnded() {
    if (!cfg.enabled) return;
    const vs = videosHere();
    if (!vs.length) return;

    // 逐个视频标记，全部播完才触发一次
    const endedList = vs.filter(v => v.ended);
    if (!endedList.length) return;
    const pending = vs.filter(v => !v.ended);
    if (pending.length) {
      // 还有没播完的，若当前没在播就拉起来
      if (cfg.autoPlay && !anotherLocalPlaying(null)) tryAutoPlay(pending[0], 'poll-next');
      return;
    }
    if (endedList.every(v => v.__cxpaReported)) return;
    endedList.forEach(v => { v.__cxpaReported = true; });
    log('检测到视频已播完，触发下一节');
    onVideoEnd('poll-ended');
  }

  /* ================================================================== *
   * 8. 无视频章节跳过
   * ================================================================== */

  let noVideoSince = 0;
  let noVideoTries = 0;

  function resetNoVideoWatch() {
    noVideoSince = 0;
    noVideoTries = 0;
  }

  function tickSkipNoVideo() {
    if (!cfg.enabled || !cfg.skipNoVideo) return;

    const hasLocal = !!document.querySelector('video') || !!currentVideo;
    const hasChild = childVideoFresh();
    window.__cxpaDbg = {
      local: hasLocal,
      child: hasChild,
      childAge: childVideoAt ? Date.now() - childVideoAt : -1,
      since: noVideoSince ? Date.now() - noVideoSince : 0,
      tries: noVideoTries
    };

    if (hasLocal || hasChild) { noVideoSince = 0; return; }
    if (!findNextControl()) { noVideoSince = 0; return; }

    if (!noVideoSince) { noVideoSince = Date.now(); return; }
    if (Date.now() - noVideoSince < (cfg.noVideoWaitMs || 8000)) return;
    if (noVideoTries >= 5) return;

    noVideoTries++;
    log('本章没有视频，跳过（第 ' + noVideoTries + ' 次）');
    const ok = goNext('no-video');
    if (!ok) { noVideoSince = Date.now() + 12000; return; }
    noVideoSince = Date.now();
  }

  /* ================================================================== *
   * 9. 完成提醒
   * ================================================================== */

  let doneNotified = false;

  function beep() {
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      const ctx = new Ctx();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = 880;
      gain.gain.setValueAtTime(0.0001, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.15, ctx.currentTime + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.8);
      osc.connect(gain).connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.85);
    } catch (e) { /* ignore */ }
  }

  function flashTitle() {
    const original = document.title;
    let n = 0;
    const timer = setInterval(() => {
      document.title = n % 2 ? original : '✅ 播放完成 — ' + original;
      if (++n > 10) { clearInterval(timer); document.title = original; }
    }, 900);
  }

  function notifyDone(msg) {
    if (doneNotified || !cfg.notify) return;
    doneNotified = true;
    stats.finished++;
    beep();
    flashTitle();
    try { if (navigator.vibrate) navigator.vibrate([120, 80, 120]); } catch (e) { /* ignore */ }

    if (window.Notification && Notification.permission === 'granted') {
      try {
        const n = new Notification('学习通播放助手', { body: msg, tag: 'cxpa-done' });
        n.onclick = () => { try { window.focus(); } catch (e) { /* ignore */ } };
      } catch (e) { /* ignore */ }
    } else if (typeof GM_notification === 'function') {
      try { GM_notification({ title: '学习通播放助手', text: msg, timeout: 10000 }); } catch (e) { /* ignore */ }
    }
    log(msg);
    updatePanel();
  }

  /* ================================================================== *
   * 10. 日志与面板
   * ================================================================== */

  const logs = [];
  function log(msg) {
    const line = '[' + new Date().toLocaleTimeString() + '] ' + msg;
    logs.push(line);
    if (logs.length > 80) logs.shift();
    try { console.log('[CXPA]', msg); } catch (e) { /* ignore */ }
    const box = document.getElementById('cxpa-log');
    if (box) {
      box.textContent = logs.slice(-12).join('\n');
      box.scrollTop = box.scrollHeight;
    }
  }

  const CSS = `
  #cxpa-root{position:fixed;right:16px;bottom:16px;z-index:2147483647;font:13px/1.5 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif;color:#e8eaed}
  #cxpa-btn{width:46px;height:46px;border-radius:50%;border:none;cursor:pointer;background:#1f6feb;color:#fff;font-size:18px;box-shadow:0 4px 14px rgba(0,0,0,.35)}
  #cxpa-panel{position:absolute;right:0;bottom:58px;width:308px;background:#161b22;border:1px solid #30363d;border-radius:10px;padding:12px;box-shadow:0 10px 30px rgba(0,0,0,.5);display:none}
  #cxpa-panel.open{display:block}
  #cxpa-panel h3{margin:0 0 8px;font-size:13px;font-weight:600;display:flex;justify-content:space-between;align-items:center}
  #cxpa-state{font-size:12px;color:#8b949e;margin-bottom:10px;padding:6px 8px;background:#0d1117;border-radius:6px;white-space:pre-wrap;word-break:break-all}
  .cxpa-row{display:flex;align-items:center;justify-content:space-between;padding:4px 0;font-size:12px}
  .cxpa-row label{cursor:pointer;user-select:none}
  .cxpa-row input[type=checkbox]{accent-color:#1f6feb;width:14px;height:14px;cursor:pointer}
  .cxpa-row select{background:#0d1117;color:#e8eaed;border:1px solid #30363d;border-radius:4px;font-size:12px;padding:2px 4px}
  #cxpa-log{margin-top:8px;max-height:120px;overflow:auto;background:#0d1117;border:1px solid #21262d;border-radius:6px;padding:6px;font:11px/1.45 Consolas,monospace;color:#8b949e;white-space:pre-wrap}
  .cxpa-hint{color:#6e7681;font-size:11px;margin-top:8px;line-height:1.45}
  #cxpa-close{background:none;border:none;color:#8b949e;cursor:pointer;font-size:14px;padding:0 2px}
  `;

  let panelEl = null;

  const PANEL_HTML = `
    <div id="cxpa-panel">
      <h3><span>学习通 播放助手</span><button id="cxpa-close" title="收起">✕</button></h3>
      <div id="cxpa-state">等待视频…</div>
      <div class="cxpa-row"><label for="cxpa-en">启用助手</label><input id="cxpa-en" type="checkbox"></div>
      <div class="cxpa-row"><label for="cxpa-dismiss">自动跳过打断提示</label><input id="cxpa-dismiss" type="checkbox"></div>
      <div class="cxpa-row"><label for="cxpa-next">结束自动下一节</label><input id="cxpa-next" type="checkbox"></div>
      <div class="cxpa-row"><label for="cxpa-autoplay">换节后自动播放</label><input id="cxpa-autoplay" type="checkbox"></div>
      <div class="cxpa-row"><label for="cxpa-skipnv">无视频章节自动跳过</label><input id="cxpa-skipnv" type="checkbox"></div>
      <div class="cxpa-row"><label for="cxpa-resume">断点续播</label><input id="cxpa-resume" type="checkbox"></div>
      <div class="cxpa-row"><label for="cxpa-mute">静音</label><input id="cxpa-mute" type="checkbox"></div>
      <div class="cxpa-row"><label for="cxpa-bg">切到后台不暂停</label><input id="cxpa-bg" type="checkbox"></div>
      <div class="cxpa-row"><label for="cxpa-wake">播放时不让屏幕休眠</label><input id="cxpa-wake" type="checkbox"></div>
      <div class="cxpa-row"><label for="cxpa-notify">播完提醒</label><input id="cxpa-notify" type="checkbox"></div>
      <div class="cxpa-row"><label for="cxpa-keep">被暂停时强行续播</label><input id="cxpa-keep" type="checkbox"></div>
      <div class="cxpa-row"><label for="cxpa-rate">倍速</label>
        <select id="cxpa-rate">
          <option value="1">1.0（默认，正常速度）</option>
          <option value="1.25">1.25</option>
          <option value="1.5">1.5</option>
          <option value="2">2.0（若平台允许）</option>
        </select>
      </div>
      <div id="cxpa-log">就绪</div>
      <div class="cxpa-hint">只做播放辅助：不改进度、不代答题。倍速过高可能不计入进度。</div>
    </div>
    <button id="cxpa-btn" title="学习通播放助手">▶</button>
  `;

  function buildPanel() {
    if (panelEl || document.getElementById('cxpa-root')) return;
    if (!document.documentElement) return;

    const style = document.createElement('style');
    style.textContent = CSS;
    document.documentElement.appendChild(style);

    const root = document.createElement('div');
    root.id = 'cxpa-root';
    root.innerHTML = PANEL_HTML;
    document.documentElement.appendChild(root);
    panelEl = root;

    const $ = sel => root.querySelector(sel.startsWith('#') ? sel : '#' + sel);

    // 关键定位样式用 CSSOM 写，避免被页面样式影响
    const setStyle = (el, s) => Object.assign(el.style, s);
    setStyle(root, { position: 'fixed', right: '16px', bottom: '16px', zIndex: '2147483647' });
    setStyle($('#cxpa-panel'), {
      position: 'absolute', right: '0', bottom: '58px', width: '308px',
      background: '#161b22', color: '#e8eaed', border: '1px solid #30363d',
      borderRadius: '10px', padding: '12px', display: 'none', textAlign: 'left',
      fontSize: '13px', fontFamily: '-apple-system,"Segoe UI","Microsoft YaHei",sans-serif'
    });
    setStyle($('#cxpa-btn'), {
      width: '46px', height: '46px', borderRadius: '50%', border: 'none',
      background: '#1f6feb', color: '#fff', fontSize: '18px', cursor: 'pointer',
      boxShadow: '0 4px 14px rgba(0,0,0,.35)'
    });

    const panel = $('#cxpa-panel');
    const toggle = () => { panel.style.display = panel.style.display === 'block' ? 'none' : 'block'; };
    $('#cxpa-btn').addEventListener('click', toggle);
    $('#cxpa-close').addEventListener('click', toggle);

    const bind = (id, key, after) => {
      const el = $('#' + id);
      if (!el) return;
      el.checked = !!cfg[key];
      el.addEventListener('change', () => {
        cfg[key] = el.checked;
        saveCfg();
        if (after) after();
        updatePanel();
      });
    };

    bind('cxpa-en', 'enabled', () => { if (!cfg.enabled) doneNotified = false; });
    bind('cxpa-dismiss', 'autoDismiss');
    bind('cxpa-next', 'autoNext');
    bind('cxpa-autoplay', 'autoPlay', () => { if (cfg.autoPlay && currentVideo) tryAutoPlay(currentVideo, 'toggle'); });
    bind('cxpa-skipnv', 'skipNoVideo', resetNoVideoWatch);
    bind('cxpa-resume', 'resume');
    bind('cxpa-mute', 'muted', () => { if (currentVideo) currentVideo.muted = cfg.muted; });
    bind('cxpa-bg', 'keepInBackground', () => { if (cfg.keepInBackground) installBackgroundShim(); });
    bind('cxpa-wake', 'wakeLock', () => { if (cfg.wakeLock) ensureWakeLock(); });
    bind('cxpa-notify', 'notify');
    bind('cxpa-keep', 'forceKeepPlaying');

    const rateSel = $('#cxpa-rate');
    if (rateSel) {
      rateSel.value = String(cfg.rate || 1);
      if (!rateSel.value) rateSel.value = '1';
      rateSel.addEventListener('change', () => {
        cfg.rate = Number(rateSel.value) || 1;
        saveCfg();
        if (currentVideo) applyRate(currentVideo);
      });
    }

    panel.addEventListener('click', () => {
      if (window.Notification && Notification.permission === 'default') {
        Notification.requestPermission().catch(() => { /* ignore */ });
      }
    });

    updatePanel();
  }

  function updatePanel() {
    const box = document.getElementById('cxpa-state');
    if (!box) return;
    const v = currentVideo;
    if (!v) {
      box.textContent = '未检测到视频。\n若页面在播放却显示此行，说明播放器在更深层 iframe 中，请点开任意一节课再看。';
      return;
    }
    const dur = isFinite(v.duration) ? fmt(v.duration) : '--';
    const pct = isFinite(v.duration) && v.duration > 0 ? ((v.currentTime / v.duration) * 100).toFixed(1) : '0.0';
    box.textContent = '状态：' + (v.paused ? '暂停' : '播放中') + '   ' + fmt(v.currentTime) + ' / ' + dur + '  (' + pct + '%)\n'
      + '倍速：' + (v.playbackRate || 1) + 'x   静音：' + (v.muted ? '是' : '否') + '\n'
      + '已跳过提示 ' + stats.dismissed + ' 次 · 续播 ' + stats.resumed + ' 次 · 下一节 ' + stats.nextClicks + ' 次';
  }

  /* ================================================================== *
   * 11. 跨 frame 消息
   * ================================================================== */

  function setupMessaging() {
    window.addEventListener('message', ev => {
      const d = ev.data;
      if (!d || typeof d !== 'object') return;

      if (d.__cxpa === 'hello') {
        try { ev.source.postMessage({ __cxpa: 'top-ack' }, '*'); } catch (e) { /* ignore */ }
        if (!IS_TOP) {
          try { window.parent.postMessage({ __cxpa: 'hello' }, '*'); } catch (e) { /* ignore */ }
        }
        return;
      }

      if (d.__cxpa === 'top-ack') { topAck = true; return; }

      if (d.__cxpa === 'video-present') {
        childHasVideo = true;
        childVideoAt = Date.now();
        // 记录每个子 frame 的“是否播完”，用于判断整章是否真的都看完了
        if (ev.source) childStates.set(ev.source, { ended: !!d.ended, at: Date.now() });
        const own = document.getElementById('cxpa-root');
        if (own) { own.remove(); panelEl = null; }
        if (!IS_TOP) {
          try {
            window.parent.postMessage({ __cxpa: 'video-present', ended: frameEndedFlag() }, '*');
          } catch (e) { /* ignore */ }
        }
        return;
      }

      // 走 onVideoEnd 才能继续往上转发
      if (d.__cxpa === 'ended') { onVideoEnd('iframe-ended'); return; }

      if (d.__cxpa === 'state' && IS_TOP) {
        const box = document.getElementById('cxpa-state');
        if (box && d.text) box.textContent = d.text;
      }
    });

    if (!IS_TOP) {
      every(() => {
        const v = document.querySelector('video');
        if (!v) return;
        const dur = isFinite(v.duration) ? fmt(v.duration) : '--';
        const text = '[内嵌播放器] ' + (v.paused ? '暂停' : '播放中') + '  ' + fmt(v.currentTime) + ' / ' + dur
          + '\n已跳过提示 ' + stats.dismissed + ' 次 · 续播 ' + stats.resumed + ' 次';
        try { window.parent.postMessage({ __cxpa: 'state', text }, '*'); } catch (e) { /* ignore */ }
      }, 1500);
    }
  }

  /* ================================================================== *
   * 12. 启动
   * ================================================================== */

  function start() {
    every(ensureWakeLock, 5000);

    if (!IS_TOP) {
      scanVideos();
      setupMessaging();
      new MutationObserver(scanVideos).observe(document.documentElement, { childList: true, subtree: true });
      // 快循环只做便宜的检测；耗 DOM 扫描放到慢循环
      sweepPopups();   // 启动时先扫一次，不用等第一个慢循环
      every(() => { if (cfg.enabled) { scanVideos(); pollEnded(); } }, cfg.scanMs);
      every(() => { if (cfg.enabled) { sweepPopups(); tickSkipNoVideo(); } }, cfg.scanMs * 2);
      every(updatePanel, 2000);
      try { window.parent.postMessage({ __cxpa: 'hello' }, '*'); } catch (e) { /* ignore */ }
      setTimeout(() => {
        if (topAck || childHasVideo || document.querySelector('video')) return;
        if (!panelWorthBuilding()) return;
        buildPanel();
      }, 3000);
      return;
    }

    scanVideos();
    setupMessaging();

    // 顶层：先让子 frame 有机会上报视频，再决定要不要自己画面板
    setTimeout(() => {
      if (document.querySelector('video') || childVideoFresh()) return;
      if (!panelWorthBuilding()) return;
      buildPanel();
    }, 1500);

    new MutationObserver(scanVideos).observe(document.documentElement, { childList: true, subtree: true });

    // 快循环：便宜的检测（有视频就接管、播完就下一节）
    sweepPopups();   // 启动时先扫一次
    every(() => {
      if (!cfg.enabled) return;
      scanVideos();
      pollEnded();
    }, cfg.scanMs);

    // 慢循环：耗 DOM 扫描的弹窗识别与“无视频跳过”
    every(() => {
      if (!cfg.enabled) return;
      sweepPopups();
      tickSkipNoVideo();
    }, cfg.scanMs * 2);

    every(updatePanel, 2000);

    let lastHref = location.href;
    every(() => {
      if (location.href === lastHref) return;
      lastHref = location.href;
      currentVideo = null;
      doneNotified = false;
      childHasVideo = false;   // 换章节，子 frame 的视频状态作废
      childVideoAt = 0;
      resetNoVideoWatch();
      log('页面切换，重新检测视频');
      scanVideos();
    }, 1200);

    log('助手已启动');
  }

  /* ================================================================== *
   * 13. 升级时拆掉旧实例
   * ================================================================== */

  try {
    window.__cxpaTeardown = function () {
      timers.forEach(clearInterval);
      timers.length = 0;
      const r = document.getElementById('cxpa-root');
      if (r) r.remove();
      panelEl = null;
      try { window.__cxpaLoaded = null; } catch (e) { /* ignore */ }
    };
  } catch (e) { /* ignore */ }

  installBackgroundShim();

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else {
    start();
  }
})();
