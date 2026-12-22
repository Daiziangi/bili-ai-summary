// ==UserScript==
// @name         B站 AI 视频总结 + 追问（本地LLM）
// @namespace    bili-ai-summary
// @version      0.2.0
// @description  在视频详情页手动触发 AI 总结（基于 CC 字幕，可继续追问）；可选开启列表页悬浮触发。默认走本地 Agent2API（OpenAI 兼容接口），可在油猴菜单中配置。
// @author       Daiziangi
// @match        *://www.bilibili.com/*
// @match        *://search.bilibili.com/*
// @noframes
// @grant        unsafeWindow
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @connect      api.bilibili.com
// @connect      registry.npmmirror.com
// @connect      cdn.jsdelivr.net
// @connect      localhost
// @connect      127.0.0.1
// @connect      *
// @run-at       document-start
// @license      MIT
// ==/UserScript==

(function () {
  'use strict';
  const W = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
  const D = document;

  /* ================= 配置 ================= */
  const DEFAULTS = {
    baseURL: 'http://localhost:3000/v1',
    apiKey: '',
    model: 'gpt-4o-mini',
    hoverEnabled: false,   // 列表页悬浮触发（默认关，成本高）
    asrEnabled: false,     // 无字幕时本地语音转写（需运行 asr-service，默认关）
    asrURL: 'http://localhost:8687',
    maxSubChars: 14000     // 送入 LLM 的字幕上限（字符）
  };
  function loadJSON(key, def) {
    try {
      const v = GM_getValue(key, null);
      if (!v) return def;
      return typeof v === 'string' ? JSON.parse(v) : v;
    } catch (e) { return def; }
  }
  function saveJSON(key, val) { GM_setValue(key, JSON.stringify(val)); }
  let settings = Object.assign({}, DEFAULTS, loadJSON('bil_ai_cfg', {}));

  function toast(msg) {
    const el = D.createElement('div');
    el.textContent = msg;
    el.style.cssText = 'position:fixed;top:70px;left:50%;transform:translateX(-50%);background:rgba(0,0,0,.78);color:#fff;font-size:13px;padding:8px 14px;border-radius:6px;z-index:2147483646;';
    D.body.appendChild(el);
    setTimeout(() => el.remove(), 2200);
  }

  /* ============ 网络钩子：顺路截获播放器请求里的字幕列表 ============ */
  let playerSubtitles = null; // 当前视频的字幕列表（缓存）
  (function hookNetwork() {
    const RE = /x\/player\/(wbi\/)?v2/;
    const grab = (json) => {
      try {
        if (json && json.data && json.data.subtitle) {
          const st = json.data.subtitle;
          // 人工 CC 字幕 + AI 生成字幕（中文(AI) 在 ai_subtitle/ai_subtitles 字段）合并收集
          const list = [].concat(Array.isArray(st.subtitles) ? st.subtitles : [])
            .concat(Array.isArray(st.ai_subtitles) ? st.ai_subtitles : [])
            .concat(st.ai_subtitle && !Array.isArray(st.ai_subtitle) ? [st.ai_subtitle] : []);
          if (list.length) playerSubtitles = list;
        }
      } catch (e) { }
    };
    try {
      const of = W.fetch;
      if (of && !of.__biliAiHook) {
        const nf = function (input, init) {
          const p = of.call(this, input, init);
          try {
            const url = typeof input === 'string' ? input : (input && input.url) || '';
            if (RE.test(url)) {
              p.then(r => r.clone().text()).then(t => { try { grab(JSON.parse(t)); } catch (e) { } }).catch(() => { });
            }
          } catch (e) { }
          return p;
        };
        nf.__biliAiHook = true;
        W.fetch = nf;
      }
    } catch (e) { }
    try {
      const XP = W.XMLHttpRequest;
      if (XP && XP.prototype && !XP.prototype.__biliAiHook) {
        const oOpen = XP.prototype.open, oSend = XP.prototype.send;
        XP.prototype.open = function (m, u) { this.__biliUrl = u; return oOpen.apply(this, arguments); };
        XP.prototype.send = function () {
          if (this.__biliUrl && RE.test(String(this.__biliUrl))) {
            this.addEventListener('load', () => { try { grab(JSON.parse(this.responseText)); } catch (e) { } });
          }
          return oSend.apply(this, arguments);
        };
        XP.prototype.__biliAiHook = true;
      }
    } catch (e) { }
  })();

  /* ================= B站数据获取 ================= */
  function getBV() {
    let m = location.pathname.match(/\/video\/(BV[0-9A-Za-z]+)/);
    if (m) return m[1];
    // 稍后再看/合集列表页：/list/watchlater?bvid=BVxxx
    m = location.pathname.match(/\/medialist\/play\/watchlater\/(BV[0-9A-Za-z]+)/);
    if (m) return m[1];
    m = location.search.match(/[?&]bvid=(BV[0-9A-Za-z]+)/);
    if (m) return m[1];
    m = location.pathname.match(/\/video\/av(\d+)/);
    if (m) return 'av' + m[1];
    m = location.search.match(/[?&]oid=(\d+)/) || location.search.match(/[?&]aid=(\d+)/);
    return m ? ('av' + m[1]) : '';
  }
  function isVideoPage() {
    return !!(getBV() && (
      location.pathname.indexOf('/video/') === 0 ||
      location.pathname.indexOf('/list/') === 0 ||
      location.pathname.indexOf('/medialist/') === 0));
  }
  async function jget(url, withCred) {
    const r = await fetch(url, { credentials: withCred ? 'include' : 'omit' });
    return r.json();
  }
  async function getViewInfo(id) {
    const key = id.indexOf('av') === 0 ? ('aid=' + id.slice(2)) : ('bvid=' + id);
    const j = await jget('https://api.bilibili.com/x/web-interface/view?' + key, true);
    if (!j || j.code !== 0 || !j.data) throw new Error('获取视频信息失败(code ' + (j && j.code) + ')');
    return j.data; // { aid, bvid, cid, title, desc, owner:{name}, ... }
  }

  /* ---- wbi 签名（兜底：播放器钩子没截到字幕列表时用） ---- */
  const MIXIN = [46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52];
  const MD5_K = [0xd76aa478,0xe8c7b756,0x242070db,0xc1bdceee,0xf57c0faf,0x4787c62a,0xa8304613,0xfd469501,0x698098d8,0x8b44f7af,0xffff5bb1,0x895cd7be,0x6b901122,0xfd987193,0xa679438e,0x49b40821,0xf61e2562,0xc040b340,0x265e5a51,0xe9b6c7aa,0xd62f105d,0x02441453,0xd8a1e681,0xe7d3fbc8,0x21e1cde6,0xc33707d6,0xf4d50d87,0x455a14ed,0xa9e3e905,0xfcefa3f8,0x676f02d9,0x8d2a4c8a,0xfffa3942,0x8771f681,0x6d9d6122,0xfde5380c,0xa4beea44,0x4bdecfa9,0xf6bb4b60,0xbebfbc70,0x289b7ec6,0xeaa127fa,0xd4ef3085,0x04881d05,0xd9d4d039,0xe6db99e5,0x1fa27cf8,0xc4ac5665,0xf4292244,0x432aff97,0xab9423a7,0xfc93a039,0x655b59c3,0x8f0ccc92,0xffeff47d,0x85845dd1,0x6fa87e4f,0xfe2ce6e0,0xa3014314,0x4e0811a1,0xf7537e82,0xbd3af235,0x2ad7d2bb,0xeb86d391];
  function md5(str) {
    const S = [[7, 12, 17, 22], [5, 9, 14, 20], [4, 11, 16, 23], [6, 10, 15, 21]];
    const rol = (x, c) => (x << c) | (x >>> (32 - c));
    const msg = unescape(encodeURIComponent(str));
    const nblk = ((msg.length + 8) >> 6) + 1;
    const words = new Array(nblk * 16).fill(0);
    for (let i = 0; i < msg.length; i++) words[i >> 2] |= msg.charCodeAt(i) << ((i % 4) * 8);
    words[msg.length >> 2] |= 0x80 << ((msg.length % 4) * 8);
    words[nblk * 16 - 2] = msg.length * 8;
    let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
    for (let b = 0; b < nblk; b++) {
      const M = words.slice(b * 16, b * 16 + 16);
      let A = a0, B = b0, C = c0, D = d0;
      for (let i = 0; i < 64; i++) {
        let F, g;
        const r = S[(i / 16) | 0][i % 4];
        if (i < 16) { F = (B & C) | (~B & D); g = i; }
        else if (i < 32) { F = (D & B) | (~D & C); g = (5 * i + 1) % 16; }
        else if (i < 48) { F = B ^ C ^ D; g = (3 * i + 5) % 16; }
        else { F = C ^ (B | ~D); g = (7 * i) % 16; }
        const tmp = D; D = C; C = B;
        B = (B + rol(((A + F + MD5_K[i] + M[g]) | 0), r)) | 0;
        A = tmp;
      }
      a0 = (a0 + A) | 0; b0 = (b0 + B) | 0; c0 = (c0 + C) | 0; d0 = (d0 + D) | 0;
    }
    const hex = (n) => { let s = ''; for (let i = 0; i < 4; i++) s += ((n >>> (i * 8)) & 255).toString(16).padStart(2, '0'); return s; };
    return hex(a0) + hex(b0) + hex(c0) + hex(d0);
  }
  let mixinKeyCache = null;
  async function getMixinKey() {
    if (mixinKeyCache) return mixinKeyCache;
    const j = await jget('https://api.bilibili.com/x/web-interface/nav', true);
    const img = (j && j.data && j.data.wbi_img) || {};
    const raw = String(img.img_key || '') + String(img.sub_key || '');
    let s = '';
    for (const i of MIXIN) { if (i < raw.length) s += raw[i]; }
    mixinKeyCache = s.slice(0, 32);
    return mixinKeyCache;
  }
  async function wbiPlayerSubtitles(aid, cid) {
    const mk = await getMixinKey();
    const wts = Math.floor(Date.now() / 1000);
    const qs = 'aid=' + aid + '&cid=' + cid + '&wts=' + wts;
    const w_rid = md5(qs + mk);
    const j = await jget('https://api.bilibili.com/x/player/wbi/v2?' + qs + '&w_rid=' + w_rid, true);
    if (j && j.code === 0 && j.data && j.data.subtitle) {
      const st = j.data.subtitle;
      const list = [].concat(Array.isArray(st.subtitles) ? st.subtitles : [])
        .concat(Array.isArray(st.ai_subtitles) ? st.ai_subtitles : [])
        .concat(st.ai_subtitle && !Array.isArray(st.ai_subtitle) ? [st.ai_subtitle] : []);
      return list.length ? list : null;
    }
    return null;
  }

  function pickSubtitle(list) {
    for (const s of list) { const lan = String(s.lan || ''); if (lan.indexOf('zh') !== -1 && !lan.startsWith('ai')) return s; }
    for (const s of list) { if (String(s.lan || '').indexOf('zh') !== -1) return s; }
    return list[0];
  }
  function fmtT(sec) {
    sec = Math.max(0, Math.floor(sec));
    const m = Math.floor(sec / 60), s = sec % 60;
    return (m < 10 ? '0' : '') + m + ':' + (s < 10 ? '0' : '') + s;
  }
  async function getSubtitleText(info) {
    let list = playerSubtitles;
    if (!list || !list.length) { try { list = await wbiPlayerSubtitles(info.aid, info.cid); } catch (e) { } }
    if (!list || !list.length) return null;
    const sub = pickSubtitle(list);
    let url = sub.subtitle_url || '';
    if (url.indexOf('//') === 0) url = 'https:' + url;
    if (!url) return null;
    const j = await jget(url, false);
    if (!j || !Array.isArray(j.body)) return null;
    return j.body.map(x => '[' + fmtT(x.from) + '] ' + x.content).join('\n');
  }

  /* 本地语音转写（asr-service，faster-whisper）。仅在用户开启 asrEnabled 时调用。 */
  function localPost(path, body, timeoutMs) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: 'POST', url: settings.asrURL.replace(/\/+$/, '') + path,
        headers: { 'Content-Type': 'application/json' },
        data: JSON.stringify(body || {}), timeout: timeoutMs || 1800000,
        onload: (r) => {
          try { resolve(JSON.parse(r.responseText)); } catch (e) { reject(new Error('转写服务响应异常')); }
        },
        onerror: () => reject(new Error('无法连接本地转写服务（' + settings.asrURL + '），确认 asr-service 已启动')),
        ontimeout: () => reject(new Error('本地转写超时'))
      });
    });
  }
  async function getAsrText(bv) {
    const j = await localPost('/transcribe', { bvid: bv });
    if (!j || !j.ok || !j.text) throw new Error(j && j.msg ? j.msg : '转写结果为空');
    return { text: j.text, cached: !!j.cached };
  }

  /* ================= LLM（OpenAI 兼容，流式） ================= */
  function llmStream(messages, onDelta, onDone, onError) {
    const s = settings;
    const url = s.baseURL.replace(/\/+$/, '') + '/chat/completions';
    let processed = 0, buf = '', emitted = false, finished = false;
    let fullText = '';
    const handleLine = (line) => {
      const t = line.trim();
      if (!t.startsWith('data:')) return;
      const d = t.slice(5).trim();
      if (d === '[DONE]') return;
      try {
        const j = JSON.parse(d);
        const ch = j.choices && j.choices[0];
        const c = ch && ((ch.delta && ch.delta.content) || (ch.message && ch.message.content));
        if (c) { emitted = true; onDelta(c); }
      } catch (e) { }
    };
    const pump = (text) => {
      fullText = text;
      buf += text.slice(processed);
      processed = text.length;
      const lines = buf.split('\n');
      buf = lines.pop();
      lines.forEach(handleLine);
    };
    const finish = () => {
      if (finished) return; finished = true;
      if (!emitted) { // 非流式兜底
        try {
          const j = JSON.parse(fullText || '');
          const c = j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
          if (c) onDelta(c);
        } catch (e) { }
      }
      onDone(fullText);
    };
    GM_xmlhttpRequest({
      method: 'POST',
      url: url,
      headers: Object.assign({ 'Content-Type': 'application/json' }, s.apiKey ? { 'Authorization': 'Bearer ' + s.apiKey } : {}),
      data: JSON.stringify({ model: s.model, messages: messages, stream: true, temperature: 0.4 }),
      timeout: 180000,
      onprogress: (res) => { try { pump(res.responseText); } catch (e) { } },
      onload: (res) => {
        if (res.status >= 400) { onError('LLM 接口返回 ' + res.status + '：' + String(res.responseText || '').slice(0, 200)); return; }
        try { pump(res.responseText); } catch (e) { }
        finish();
      },
      onerror: () => onError('LLM 请求失败（网络/接口地址检查一下设置）'),
      ontimeout: () => onError('LLM 请求超时')
    });
  }

  /* ================= 面板 UI ================= */
  let uiReady = false, tabBtn = null, panel = null, msgList = null, inputEl = null, sendBtn = null, refreshBadgeFn = null;
  let messages = []; // {role, content}
  let busy = false;

  function addCSS() {
    if (D.getElementById('bil-ai-style')) return;
    const st = D.createElement('style');
    st.id = 'bil-ai-style';
    st.textContent = `
      #bil-ai-tab{position:fixed;right:0;top:42%;z-index:2147483000;background:#fb7299;color:#fff;font-size:12px;padding:10px 6px;border-radius:6px 0 0 6px;cursor:pointer;writing-mode:vertical-rl;letter-spacing:3px;user-select:none;box-shadow:0 2px 8px rgba(0,0,0,.3);}
      #bil-ai-tab:hover{background:#fc8bab;}
      #bil-ai-panel{position:fixed;top:0;right:-450px;width:430px;height:100vh;background:#18191c;color:#e3e5e7;z-index:2147483001;transition:right .25s ease;display:flex;flex-direction:column;font-size:14px;box-shadow:-2px 0 14px rgba(0,0,0,.45);font-family:inherit;}
      #bil-ai-panel.open{right:0;}
      #bil-ai-head{display:flex;align-items:center;gap:8px;padding:12px 14px;border-bottom:1px solid #2a2c30;}
      #bil-ai-head .title{font-weight:600;flex:1;}
      #bil-ai-head .btn{cursor:pointer;font-size:12px;color:#9499a0;padding:3px 8px;border-radius:4px;background:#22252a;}
      #bil-ai-head .btn:hover{color:#fff;background:#2f333a;}
      #bil-ai-msgs{flex:1;overflow-y:auto;padding:12px 14px;display:flex;flex-direction:column;gap:10px;}
      .bil-ai-msg{line-height:1.65;white-space:pre-wrap;word-break:break-word;padding:10px 12px;border-radius:10px;max-width:100%;}
      .bil-ai-user{align-self:flex-end;background:#3a3d44;max-width:85%;}
      .bil-ai-assistant{align-self:flex-start;background:#22252a;width:calc(100% - 4px);}
      .bil-ai-error{align-self:stretch;background:#4b2226;color:#ffb4ab;font-size:13px;}
      .bil-ai-status{align-self:center;color:#9499a0;font-size:12px;background:none;padding:2px;}
      #bil-ai-foot{border-top:1px solid #2a2c30;padding:10px 12px;display:flex;gap:8px;align-items:flex-end;}
      #bil-ai-input{flex:1;background:#22252a;border:1px solid #33373d;color:#e3e5e7;border-radius:8px;padding:8px 10px;font-size:13px;resize:none;outline:none;line-height:1.4;font-family:inherit;}
      #bil-ai-send{background:#fb7299;color:#fff;border:none;border-radius:8px;padding:9px 16px;font-size:13px;cursor:pointer;}
      #bil-ai-send:disabled{opacity:.5;cursor:not-allowed;}
      #bil-ai-pop{position:fixed;width:360px;max-height:340px;overflow-y:auto;background:#1e2024;color:#e3e5e7;border:1px solid #33373d;border-radius:10px;padding:12px 14px;font-size:13px;line-height:1.6;z-index:2147483002;box-shadow:0 6px 24px rgba(0,0,0,.5);white-space:pre-wrap;word-break:break-word;display:none;}
      #bil-ai-set{position:fixed;inset:0;z-index:2147483003;display:none;align-items:center;justify-content:center;background:rgba(0,0,0,.55);}
      #bil-ai-set .box{width:400px;background:#1e2024;border-radius:10px;padding:18px;color:#e3e5e7;font-size:13px;}
      #bil-ai-set .box h3{margin:0 0 12px;font-size:15px;}
      #bil-ai-set label{display:block;margin:10px 0 4px;color:#9499a0;}
      #bil-ai-set input[type=text],#bil-ai-set input[type=password]{width:100%;box-sizing:border-box;background:#22252a;border:1px solid #33373d;color:#e3e5e7;border-radius:6px;padding:7px 9px;outline:none;}
      #bil-ai-set .row{margin-top:14px;text-align:right;}
      #bil-ai-set button{background:#fb7299;color:#fff;border:none;border-radius:6px;padding:7px 14px;cursor:pointer;margin-left:8px;}
      #bil-ai-set .tip{color:#9499a0;font-size:12px;margin-top:10px;line-height:1.5;}
      #bil-ai-msgs h4{margin:10px 0 4px;font-size:14px;color:#fff;}
      #bil-ai-msgs ul,#bil-ai-msgs ol{margin:4px 0;padding-left:20px;}
      #bil-ai-msgs li{margin:2px 0;}
      #bil-ai-msgs p{margin:4px 0;}
      #bil-ai-msgs code{background:#2f333a;border-radius:3px;padding:1px 4px;font-size:12px;font-family:Menlo,Consolas,monospace;}
      #bil-ai-msgs pre{background:#22252a;border:1px solid #33373d;border-radius:6px;padding:8px;overflow-x:auto;font-size:12px;white-space:pre-wrap;word-break:break-word;margin:6px 0;}
      #bil-ai-msgs hr{border:none;border-top:1px solid #33373d;margin:8px 0;}
      .bil-ai-mmd{text-align:center;padding:6px 0;}
      .bil-ai-mmd svg{width:100% !important;max-width:100% !important;height:auto !important;font-size:16px;}
      .bil-ai-mmd[data-zoom="1"]{cursor:zoom-in;}
      #bil-ai-msgs a{color:#66b3ff;}
      #bil-ai-msgs strong{color:#fff;}
      #bil-ai-msgs table{border-collapse:collapse;margin:6px 0;width:100%;font-size:12px;display:block;overflow-x:auto;}
      #bil-ai-msgs th,#bil-ai-msgs td{border:1px solid #33373d;padding:4px 8px;text-align:left;vertical-align:top;}
      #bil-ai-msgs th{background:#22252a;color:#fff;font-weight:600;}
      #bil-ai-msgs tr:nth-child(2n) td{background:rgba(255,255,255,.02);}
      #bil-ai-msgs blockquote{border-left:3px solid #fb7299;margin:6px 0;padding:2px 10px;color:#9499a0;}
      #bil-ai-msgs del{color:#9499a0;}
      .bil-ai-ts{color:#fb7299;cursor:pointer;border-bottom:1px dashed #fb7299;}
      .bil-ai-ts:hover{color:#fc8bab;border-bottom-style:solid;}
    `;
    D.head.appendChild(st);
  }

  function addMsg(cls, text) {
    const el = D.createElement('div');
    el.className = 'bil-ai-msg ' + cls;
    el.textContent = text;
    msgList.appendChild(el);
    msgList.scrollTop = msgList.scrollHeight;
    return el;
  }
  function addStatus(text) {
    const el = D.createElement('div');
    el.className = 'bil-ai-msg bil-ai-status';
    el.textContent = text;
    msgList.appendChild(el);
    msgList.scrollTop = msgList.scrollHeight;
    return el;
  }

  /* ---------- Markdown 渲染 + 时间戳跳转 ---------- */
  function escapeHtml(s) {
    return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  function inlineMd(s) {
    s = s.replace(/`([^`]+)`/g, '<code>$1</code>');
    s = s.replace(/\[([^\]\[]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer">$1</a>');
    // 裸链接自动识别（匹配前面是空白/开头/中文标点，避免误伤属性里的 URL）
    s = s.replace(/(^|[\s（(「【])(https?:\/\/[^\s<>（）()「」【】]+)/g, '$1<a href="$2" target="_blank" rel="noreferrer">$2</a>');
    s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/~~([^~]+)~~/g, '<del>$1</del>');
    // 时间戳：[mm:ss] / [hh:mm:ss] / [mm:ss-mm:ss]，点击跳转播放器
    s = s.replace(/\[(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*[–—\-~]\s*\d{1,2}:\d{2}(?::\d{2})?)?\]/g, (m0, a, b, c) => {
      let t;
      if (c !== undefined) t = (+a) * 3600 + (+b) * 60 + (+c);
      else t = (+a) * 60 + (+b);
      return '<span class="bil-ai-ts" data-t="' + t + '">' + m0 + '</span>';
    });
    return s;
  }
  function renderMarkdown(src) {
    // 兜底净化：LLM 偶发违反禁令输出内联 HTML/CSS，剥掉标签只留文本
    src = src.replace(/<(style|script)[\s\S]*?<\/\1>/gi, '')
             .replace(/<\/?(span|div|font|p|section|b|i|u|em|strong|small|sub|sup|br|hr|table|tr|td|th|ul|ol|li|a|h[1-6])\b[^>]*>/gi, '');
    const esc = escapeHtml(src);
    const parts = esc.split('```');
    let out = '';
    for (let i = 0; i < parts.length; i++) {
      if (i % 2 === 1) { // 代码块
        const langM = parts[i].match(/^\s*([a-zA-Z0-9_+#-]*)\r?\n/);
        const lang = langM ? langM[1].toLowerCase() : '';
        const code = parts[i].replace(/^[a-zA-Z0-9_+#-]*\r?\n/, '').replace(/\n$/, '');
        if (lang === 'mermaid') {
          // 图表语言：交给 Mermaid 渲染（库加载失败时降级为源码）
          out += '<div class="bil-ai-mmd" data-code="' + code.replace(/"/g, '&quot;') + '"><div class="bil-ai-status">图表渲染中…</div></div>';
        } else {
          out += '<pre>' + code + '</pre>';
        }
        continue;
      }
      const lines = parts[i].split('\n');
      let html = '', paraBuf = [], quoteBuf = [];
      let listStack = []; // [{type:'ul'|'ol', indent}]
      let tblBuf = [];
      const flushPara = () => { if (paraBuf.length) { html += '<p>' + paraBuf.map(inlineMd).join('<br>') + '</p>'; paraBuf = []; } };
      const flushQuote = () => { if (quoteBuf.length) { html += '<blockquote>' + quoteBuf.map(inlineMd).join('<br>') + '</blockquote>'; quoteBuf = []; } };
      const closeList = () => { const l = listStack.pop(); html += '</' + l.type + '>'; };
      const closeListsTo = (depth) => { while (listStack.length > depth) closeList(); };
      const flushLists = () => closeListsTo(0);
      const isTblSep = (t) => /^\|[\s:|-]*\|?$/.test(t.replace(/\s/g, m => m)) && /-/.test(t);
      const flushTable = () => {
        if (tblBuf.length >= 2 && isTblSep(tblBuf[1].trim())) {
          const rows = tblBuf.map(r => r.trim().replace(/^\|/, '').replace(/\|\s*$/, '').split('|').map(c => c.trim()));
          const head = rows[0], body = rows.slice(2);
          html += '<table><thead><tr>' + head.map(c => '<th>' + inlineMd(c) + '</th>').join('') + '</tr></thead><tbody>';
          for (const r of body) html += '<tr>' + r.map(c => '<td>' + inlineMd(c) + '</td>').join('') + '</tr>';
          html += '</tbody></table>';
        } else if (tblBuf.length) { // 不像表格就按普通文本回退
          tblBuf.forEach(t => paraBuf.push(t.trim()));
          flushPara();
        }
        tblBuf = [];
      };
      for (const line of lines) {
        const t = line.trim();
        // 表格行收集
        if (t.indexOf('|') === 0) { flushPara(); flushQuote(); flushLists(); tblBuf.push(line); continue; }
        flushTable();
        const mQuote = t.match(/^&gt;\s?(.*)$/) || t.match(/^>\s?(.*)$/);
        const mItem = line.match(/^(\s*)(?:([-*•])\s+|(\d+)[.、)）]\s+)(.*)$/);
        if (/^#{1,6}\s/.test(t)) {
          flushPara(); flushQuote(); flushLists();
          const m = t.match(/^#{1,6}\s+(.*)$/);
          html += '<h4>' + inlineMd(m[1]) + '</h4>';
        } else if (mQuote) {
          flushPara(); flushLists();
          quoteBuf.push(mQuote[1]);
        } else if (mItem) {
          flushPara(); flushQuote();
          const indent = mItem[1].replace(/\t/g, '  ').length;
          const type = mItem[2] ? 'ul' : 'ol';
          let top = listStack[listStack.length - 1];
          while (top && top.indent > indent) { closeList(); top = listStack[listStack.length - 1]; }
          if (top && top.indent === indent && top.type !== type) {
            closeList();
            html += '<' + type + '>';
            listStack.push({ type: type, indent: indent });
          } else if (!(top && top.indent === indent)) {
            html += '<' + type + '>';
            listStack.push({ type: type, indent: indent });
          }
          html += '<li>' + inlineMd(mItem[4]) + '</li>';
        } else if (/^(---+|\*\*\*+)$/.test(t)) {
          flushPara(); flushQuote(); flushLists(); html += '<hr>';
        } else if (t === '') {
          flushPara(); flushQuote(); flushLists();
        } else {
          flushQuote(); flushLists(); paraBuf.push(t);
        }
      }
      flushTable(); flushPara(); flushQuote(); flushLists();
      out += html;
    }
    return out;
  }
  function seekTo(sec) {
    try {
      const p = W.player;
      if (p && typeof p.seek === 'function') {
        p.seek(sec);
        if (p.play && typeof p.play === 'function') p.play();
      } else {
        const v = D.querySelector('video');
        if (v) { v.currentTime = sec; if (v.paused && v.play) v.play(); }
        else { toast('找不到播放器（请在视频详情页内使用）'); return; }
      }
      toast('已跳转到 ' + fmtT(sec));
    } catch (e) { toast('跳转失败：' + e); }
  }
  // 流式气泡：节流渲染 Markdown
  function streamBubble(cls) {
    const el = addMsg(cls, '');
    let acc = '', timer = null;
    const flush = () => { el.innerHTML = renderMarkdown(acc); msgList.scrollTop = msgList.scrollHeight; };
    return {
      el: el,
      push(d) { acc += d; if (!timer) timer = setTimeout(() => { timer = null; flush(); }, 120); },
      finish() { if (timer) { clearTimeout(timer); timer = null; } flush(); renderMermaidIn(el); return acc; }
    };
  }

  /* ---------- Mermaid 渲染（GM 管道加载库，绕过页面 CSP；失败降级源码） ---------- */
  let mermaidLib = null, mermaidLoading = null;
  function fetchText(url, timeout) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({ method: 'GET', url, timeout: timeout || 20000,
        onload: (r) => (r.status === 200 && r.responseText) ? resolve(r.responseText) : reject(new Error('HTTP ' + r.status)),
        onerror: () => reject(new Error('network')), ontimeout: () => reject(new Error('timeout')) });
    });
  }
  function initMermaid(code) {
    // esbuild 打包库把 var 声明的中间变量用 globalThis.xxx 引用；
    // 在 new Function 作用域里 var 是局部的，需把这类引用改回裸标识符
    let src = code
      .replace(/globalThis\.(__esbuild_\w+)/g, '$1')
      .replace(/globalThis\[["'](__esbuild_\w+)["']\]/g, '$1');
    const lib = new Function(src + '\n;return (typeof mermaid !== "undefined") ? mermaid : (typeof window !== "undefined" ? window.mermaid : null);')();
    if (lib && lib.initialize) {
      lib.initialize({ startOnLoad: false, theme: 'dark', fontFamily: 'PingFang SC, Microsoft YaHei, sans-serif' });
      mermaidLib = lib; return true;
    }
    return false;
  }
  function ensureMermaid(cb) {
    if (mermaidLib) return cb(true);
    if (!mermaidLoading) {
      // 国内优先：本地服务托管 → npmmirror 镜像 → jsDelivr 兜底
      const base = (settings.asrURL || DEFAULTS.asrURL).replace(/\/+$/, '');
      const urls = [base + '/mermaid.min.js',
                    'https://registry.npmmirror.com/mermaid/11/files/dist/mermaid.min.js',
                    'https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.min.js'];
      mermaidLoading = (async () => {
        for (const u of urls) {
          try { if (initMermaid(await fetchText(u))) return true; } catch (e) { }
        }
        return false;
      })();
    }
    mermaidLoading.then(cb);
  }
  function renderMermaidIn(root) {
    if (!root) return;
    const blocks = root.querySelectorAll('.bil-ai-mmd:not([data-done])');
    if (!blocks.length) return;
    ensureMermaid((ok) => {
      blocks.forEach((el, i) => {
        el.dataset.done = '1';
        const code = el.dataset.code || '';
        if (!ok) { el.innerHTML = '<pre>' + code + '</pre><div class="bil-ai-status">Mermaid 库加载失败（网络原因），已显示源码</div>'; return; }
        try {
          mermaidLib.render('bil-mmd-' + Date.now() + '-' + i, code).then(({ svg }) => {
            el.innerHTML = svg; el.dataset.zoom = '1'; el.title = '点击查看大图';
            el.addEventListener('click', () => {
              // 新标签页看大图：包一层 HTML 文档（不改 svg 自身属性，避免 XML style 重复报错）
              const doc = '<!doctype html><html><body style="background:#1e2024;margin:0;padding:24px;display:flex;align-items:center;justify-content:center;min-height:100vh">' + el.innerHTML + '</body></html>';
              const blob = new Blob(['\ufeff', doc], { type: 'text/html;charset=utf-8' });
              window.open(URL.createObjectURL(blob), '_blank');
            });
          })
            .catch(() => { el.innerHTML = '<pre>' + code + '</pre>'; });
        } catch (e) { el.innerHTML = '<pre>' + code + '</pre>'; }
      });
    });
  }

  function ensureUI() {
    if (uiReady || !D.body) return;
    uiReady = true;
    addCSS();
    tabBtn = D.createElement('div');
    tabBtn.id = 'bil-ai-tab';
    tabBtn.textContent = 'AI总结';
    tabBtn.title = '点击生成/查看本视频的 AI 总结（可追问）';
    D.body.appendChild(tabBtn);
    tabBtn.addEventListener('click', () => {
      panel.classList.toggle('open');
      if (panel.classList.contains('open')) { refreshAsrBadge(); if (messages.length === 0 && !busy) summarizeFlow(); }
    });

    /* ASR 状态徽章：关=灰 ASR 关 / 开+在线=绿 ASR 开 / 开+离线=橙 ASR 离线；点击直接进设置 */
    function refreshAsrBadge() {
      const b = D.getElementById('bil-ai-asr-badge');
      if (!b) return;
      if (!settings.asrEnabled) {
        b.textContent = 'ASR 关';
        b.style.background = '#22252a'; b.style.color = '#9499a0';
        b.title = '本地语音转写未开启：无字幕视频将退化为标题+简介总结（点击进入设置开启）';
        return;
      }
      b.textContent = 'ASR …';
      GM_xmlhttpRequest({ method: 'GET', url: (settings.asrURL || DEFAULTS.asrURL).replace(/\/+$/, '') + '/health', timeout: 4000,
        onload: (r) => {
          if (String(r.responseText || '').indexOf('"ok"') >= 0) {
            b.textContent = 'ASR 开';
            b.style.background = 'rgba(25,160,90,.25)'; b.style.color = '#5fd39a';
            b.title = '本地语音转写已开启且服务在线';
          } else { badgeOffline(b); }
        },
        onerror: () => badgeOffline(b),
        ontimeout: () => badgeOffline(b) });
    }
    function badgeOffline(b) {
      b.textContent = 'ASR 离线';
      b.style.background = 'rgba(251,114,153,.18)'; b.style.color = '#fb7299';
      b.title = '转写开关已开但服务未运行：点设置面板的「▶ 启动转写服务」';
    }
    refreshBadgeFn = refreshAsrBadge;

    panel = D.createElement('div');
    panel.id = 'bil-ai-panel';
    panel.innerHTML = `
      <div id="bil-ai-head">
        <span class="title">AI 视频总结</span>
        <span id="bil-ai-asr-badge" title="无字幕视频的本地语音转写（在设置中开启）" style="cursor:pointer;font-size:11px;padding:2px 7px;border-radius:10px;background:#22252a;color:#9499a0;">ASR ?</span>
        <span class="btn" id="bil-ai-again">重新总结</span>
        <span class="btn" id="bil-ai-clear">清空</span>
        <span class="btn" id="bil-ai-cfg">设置</span>
        <span class="btn" id="bil-ai-close">×</span>
      </div>
      <div id="bil-ai-msgs"></div>
      <div id="bil-ai-foot">
        <textarea id="bil-ai-input" rows="2" placeholder="针对总结内容追问…（Enter 发送，Shift+Enter 换行）"></textarea>
        <button id="bil-ai-send">发送</button>
      </div>
    `;
    D.body.appendChild(panel);
    msgList = panel.querySelector('#bil-ai-msgs');
    inputEl = panel.querySelector('#bil-ai-input');
    sendBtn = panel.querySelector('#bil-ai-send');

    panel.querySelector('#bil-ai-close').addEventListener('click', () => panel.classList.remove('open'));
    panel.querySelector('#bil-ai-again').addEventListener('click', () => { if (!busy) summarizeFlow(); });
    panel.querySelector('#bil-ai-clear').addEventListener('click', () => { messages = []; msgList.innerHTML = ''; });
    panel.querySelector('#bil-ai-cfg').addEventListener('click', openSettings);
    panel.querySelector('#bil-ai-asr-badge').addEventListener('click', openSettings);
    sendBtn.addEventListener('click', doFollowUp);
    inputEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); doFollowUp(); }
    });
    // 时间戳点击 → 播放器跳转
    msgList.addEventListener('click', (e) => {
      const ts = e.target.closest && e.target.closest('.bil-ai-ts');
      if (ts) { seekTo(parseFloat(ts.dataset.t) || 0); }
    });
  }

  /* 非流式一次性调用（分段总结用） */
  function llmComplete(msgs) {
    return new Promise((resolve, reject) => {
      let acc = '';
      llmStream(msgs, (d) => { acc += d; },
        () => { if (acc) resolve(acc); else reject(new Error('LLM 返回为空')); },
        (e) => reject(new Error(typeof e === 'string' ? e : (e && e.message) || 'LLM 调用失败')));
    });
  }

  /* 长转写稿：分段要点 → 汇总（避免 maxSubChars 截断丢内容） */
  async function chunkedSummary(info, subText, st) {
    const chunks = [];
    let buf = '';
    for (const line of subText.split('\n')) {
      if (buf && (buf.length + line.length) > settings.maxSubChars) { chunks.push(buf); buf = ''; }
      buf += line + '\n';
    }
    if (buf.trim()) chunks.push(buf);
    const maxChunks = 8; // 上限：最多 8 段（约 2 小时视频），超出部分明示放弃
    const notes = [];
    const n = Math.min(chunks.length, maxChunks);
    for (let i = 0; i < n; i++) {
      st.textContent = '视频较长，分段总结中… 第 ' + (i + 1) + '/' + chunks.length + ' 段';
      const r = await llmComplete([
        { role: 'system', content: '你是视频笔记助手。只输出该片段的要点笔记（短标题+要点，保留时间戳），禁止 Mermaid/HTML/代码。' },
        { role: 'user', content: '视频标题：' + (info.title || '') + '\n\n以下是完整视频的第 ' + (i + 1) + '/' + chunks.length + ' 段内容：\n\n' + chunks[i] }
      ]);
      notes.push(r.length > 4000 ? r.slice(0, 4000) + '\n…' : r);
    }
    if (chunks.length > maxChunks) notes.push('（注：视频过长，第 ' + (maxChunks + 1) + '-' + chunks.length + ' 段未纳入本次总结）');
    return notes;
  }

  /* ---------- 总结主流程 ---------- */
  async function summarizeFlow() {
    const bv = getBV();
    if (!bv) { addStatus('当前不是视频详情页'); return; }
    busy = true;
    sendBtn.disabled = true;
    msgList.innerHTML = '';
    messages = [];
    let info;
    try {
      addStatus('正在获取视频信息…');
      info = await getViewInfo(bv);
    } catch (e) {
      addMsg('bil-ai-error', String(e.message || e));
      busy = false; sendBtn.disabled = false; return;
    }
    let subText = null;
    try {
      addStatus('正在获取字幕…');
      subText = await getSubtitleText(info);
    } catch (e) { subText = null; }

    const sys = '你是B站视频总结助手。回答必须基于提供的视频内容。要求：1) 总结条理清晰，用短标题+要点的结构；2) 引用内容尽量给出对应时间点（如 [05:12] 或 [05:12-06:30]）；3) 内容不足以回答时如实说明；4) 使用纯 Markdown（标题/列表/表格/引用/加粗/时间戳）；需要表达流程或关系时，优先用文字/表格，确实适合图形化时可用 ```mermaid 代码块（仅 flowchart/graph/sequenceDiagram），严禁输出 HTML/CSS/JSON 配置等其他代码语言。';
    let user;
    if (subText && subText.length > settings.maxSubChars) {
      // 长视频：分段要点 → 汇总，不丢内容
      const st = addStatus('视频较长，分段总结中…');
      try {
        const notes = await chunkedSummary(info, subText, st);
        addStatus('分段要点完成，正在生成整体总结…');
        user = '视频标题：' + (info.title || '') + '\nUP主：' + (info.owner && info.owner.name || '') + '\n\n以下是完整视频各分段的要点笔记（带时间戳）：\n\n' + notes.join('\n\n') + '\n\n请基于以上要点生成一份结构化的整体中文总结。';
        subText = null; // 已消费，走总结分支
      } catch (e) {
        st.textContent += '失败（' + (e.message || e) + '），退回截断模式';
        subText = subText.slice(0, settings.maxSubChars) + '\n…（字幕过长已截断，后半部分不在上下文中）';
        user = '视频标题：' + (info.title || '') + '\nUP主：' + (info.owner && info.owner.name || '') + '\n\n以下是视频字幕（带时间戳）：\n\n' + subText + '\n\n请为这个视频生成一份结构化的中文总结。';
        subText = null;
      }
    } else if (subText) {
      user = '视频标题：' + (info.title || '') + '\nUP主：' + (info.owner && info.owner.name || '') + '\n\n以下是视频字幕（带时间戳）：\n\n' + subText + '\n\n请为这个视频生成一份结构化的中文总结。';
    } else if (settings.asrEnabled) {
      const stAsr = addStatus('无 CC 字幕，正在本地转写语音…');
      const pollTimer = setInterval(() => {
        GM_xmlhttpRequest({ method: 'GET', url: (settings.asrURL || DEFAULTS.asrURL).replace(/\/+$/, '') + '/progress?bvid=' + bv, timeout: 4000,
          onload: (r) => {
            try {
              const p = JSON.parse(r.responseText);
              if (p.stage === 'download') stAsr.textContent = '正在下载音频… ' + Math.round(p.pct) + '%';
              else if (p.stage === 'transcribe') stAsr.textContent = '本地转写中… ' + Math.round(p.pct) + '%（首次较慢，之后有缓存）';
            } catch (e) { }
          },
          onerror: () => { }, ontimeout: () => { } });
      }, 2000);
      try {
        const asr = await getAsrText(bv);
        clearInterval(pollTimer);
        stAsr.textContent = '语音转写完成' + (asr.cached ? '（缓存）' : '') + '，将基于转写稿总结';
        subText = asr.text;
        if (subText.length > settings.maxSubChars) {
          // 转写稿过长：复用分段总结，不截断
          try {
            const notes = await chunkedSummary(info, subText, stAsr);
            user = '视频标题：' + (info.title || '') + '\nUP主：' + (info.owner && info.owner.name || '') + '\n\n以下是视频语音转写稿的分段要点笔记（带时间戳，可能有个别转写错误）：\n\n' + notes.join('\n\n') + '\n\n请基于以上要点生成一份结构化的整体中文总结。';
            subText = null;
          } catch (e2) {
            stAsr.textContent += '；汇总失败，退回截断模式';
            subText = subText.slice(0, settings.maxSubChars) + '\n…（转写稿过长已截断）';
          }
        }
        if (subText) {
          user = '视频标题：' + (info.title || '') + '\nUP主：' + (info.owner && info.owner.name || '') + '\n\n以下是视频语音转写稿（带时间戳，可能有个别转写错误）：\n\n' + subText + '\n\n请为这个视频生成一份结构化的中文总结。';
          subText = null;
        }
      } catch (e) {
        clearInterval(pollTimer);
        stAsr.textContent = '本地转写失败：' + (e.message || e) + '（可在油猴菜单或设置面板一键启动服务）';
        user = '视频标题：' + (info.title || '') + '\n简介：' + (info.desc || '') + '\n\n注意：该视频没有可用的 CC 字幕，本地语音转写也未成功。请基于标题和简介给出简要总结，并在开头明确提示「本总结基于标题与简介，未基于视频内容，内容可能不完整」。';
      }
    } else {
      addStatus('该视频没有可用的 CC 字幕，将基于标题和简介做简要总结');
      user = '视频标题：' + (info.title || '') + '\n简介：' + (info.desc || '') + '\n\n注意：该视频没有可用的 CC 字幕。请基于标题和简介给出简要总结，并在开头明确提示「本总结基于标题与简介，未基于字幕，内容可能不完整」。';
    }
    messages.push({ role: 'system', content: sys }, { role: 'user', content: user });

    const bubble = streamBubble('bil-ai-assistant');
    addStatus('生成中…');
    llmStream(messages,
      (delta) => bubble.push(delta),
      () => {
        const acc = bubble.finish();
        if (!acc) { bubble.el.remove(); addMsg('bil-ai-error', 'LLM 返回为空，检查接口地址与模型名设置'); }
        else {
          messages.push({ role: 'assistant', content: acc });
          if (subText) hoverCacheSet(bv, acc); // 供悬浮弹层复用
        }
        busy = false; sendBtn.disabled = false;
      },
      (err) => {
        bubble.el.remove();
        addMsg('bil-ai-error', err);
        busy = false; sendBtn.disabled = false;
      });
  }

  /* ---------- 追问 ---------- */
  function doFollowUp() {
    if (busy) { toast('请等待当前回复完成'); return; }
    const q = inputEl.value.trim();
    if (!q) return;
    if (messages.length < 2) { toast('请先生成本视频总结'); return; }
    inputEl.value = '';
    messages.push({ role: 'user', content: q });
    addMsg('bil-ai-user', q);
    busy = true; sendBtn.disabled = true;
    const bubble = streamBubble('bil-ai-assistant');
    llmStream(messages,
      (delta) => bubble.push(delta),
      () => {
        const acc = bubble.finish();
        if (acc) messages.push({ role: 'assistant', content: acc });
        else bubble.el.remove();
        busy = false; sendBtn.disabled = false;
      },
      (err) => { bubble.el.remove(); addMsg('bil-ai-error', err); busy = false; sendBtn.disabled = false; });
  }

  /* ---------- 设置 ---------- */
  function openSettings() {
    let box = D.getElementById('bil-ai-set');
    if (!box) {
      box = D.createElement('div');
      box.id = 'bil-ai-set';
      box.innerHTML = `
        <div class="box">
          <h3>AI 总结设置</h3>
          <label>接口地址（OpenAI 兼容，如 http://localhost:3000/v1）</label>
          <input type="text" id="bil-ai-cfg-url">
          <label>API Key（本地接口可留空）</label>
          <input type="password" id="bil-ai-cfg-key">
          <label>模型名</label>
          <input type="text" id="bil-ai-cfg-model">
          <label>字幕送入上限（字符）</label>
          <input type="text" id="bil-ai-cfg-maxsub">
          <label><input type="checkbox" id="bil-ai-cfg-hover"> 列表页/搜索页悬浮视频卡片时自动出总结（默认关）</label>
          <label><input type="checkbox" id="bil-ai-cfg-asr"> 无字幕时用本地语音转写（需启动 asr-service，转写一次约几分钟）</label>
          <label>语音转写服务地址</label>
          <input type="text" id="bil-ai-cfg-asrurl">
          <div class="tip">提示：无 CC 字幕的视频会退化为「标题+简介」总结；开启语音转写后可基于完整视频内容总结。字幕与问题会发送到你配置的 LLM 接口。</div>
          <div class="row"><button id="bil-ai-cfg-asr-start" type="button">▶ 启动转写服务</button><button id="bil-ai-cfg-asr-stop" type="button">■ 停止转写服务</button></div>
          <div class="tip">启动按钮走系统协议（biliasr://，首次需在注册协议后使用并允许一次）；停止直接通知服务退出。</div>
          <div class="row"><button id="bil-ai-cfg-close">取消</button><button id="bil-ai-cfg-save">保存</button></div>
        </div>`;
      D.body.appendChild(box);
      box.querySelector('#bil-ai-cfg-close').addEventListener('click', () => { box.style.display = 'none'; });
    box.querySelector('#bil-ai-cfg-asr-start').addEventListener('click', () => { location.href = 'biliasr://start'; toast('已请求系统拉起转写服务…'); });
    box.querySelector('#bil-ai-cfg-asr-stop').addEventListener('click', () => {
      GM_xmlhttpRequest({ method: 'POST', url: (settings.asrURL || DEFAULTS.asrURL).replace(/\/+$/, '') + '/shutdown', timeout: 5000,
        onload: () => toast('转写服务已停止'),
        onerror: () => toast('服务本来就没在运行') });
    });
      box.addEventListener('click', (e) => { if (e.target === box) box.style.display = 'none'; });
      box.querySelector('#bil-ai-cfg-save').addEventListener('click', () => {
        settings.baseURL = box.querySelector('#bil-ai-cfg-url').value.trim() || DEFAULTS.baseURL;
        settings.apiKey = box.querySelector('#bil-ai-cfg-key').value.trim();
        settings.model = box.querySelector('#bil-ai-cfg-model').value.trim() || DEFAULTS.model;
        settings.maxSubChars = parseInt(box.querySelector('#bil-ai-cfg-maxsub').value, 10) || DEFAULTS.maxSubChars;
        settings.hoverEnabled = box.querySelector('#bil-ai-cfg-hover').checked;
        settings.asrEnabled = box.querySelector('#bil-ai-cfg-asr').checked;
        settings.asrURL = box.querySelector('#bil-ai-cfg-asrurl').value.trim() || DEFAULTS.asrURL;
        saveJSON('bil_ai_cfg', settings);
        box.style.display = 'none';
        if (typeof refreshBadgeFn === 'function') refreshBadgeFn();
        toast('设置已保存');
      });
    }
    box.querySelector('#bil-ai-cfg-url').value = settings.baseURL;
    box.querySelector('#bil-ai-cfg-key').value = settings.apiKey;
    box.querySelector('#bil-ai-cfg-model').value = settings.model;
    box.querySelector('#bil-ai-cfg-maxsub').value = settings.maxSubChars;
    box.querySelector('#bil-ai-cfg-hover').checked = !!settings.hoverEnabled;
    box.querySelector('#bil-ai-cfg-asr').checked = !!settings.asrEnabled;
    box.querySelector('#bil-ai-cfg-asrurl').value = settings.asrURL;
    box.style.display = 'flex';
  }
  GM_registerMenuCommand('⚙️ AI总结设置', openSettings);
  GM_registerMenuCommand('■ 停止语音转写服务', () => {
    GM_xmlhttpRequest({ method: 'POST', url: (settings.asrURL || DEFAULTS.asrURL).replace(/\/+$/, '') + '/shutdown', timeout: 5000,
      onload: () => toast('转写服务已停止'),
      onerror: () => toast('服务本来就没在运行') });
  });

  /* ================= 悬浮触发（可选） ================= */
  const hoverCacheKey = 'bil_ai_hover_cache';
  let hoverCache = loadJSON(hoverCacheKey, {});
  function hoverCacheSet(bv, summary) {
    hoverCache[bv] = { t: Date.now(), summary: summary };
    const keys = Object.keys(hoverCache);
    if (keys.length > 80) {
      keys.sort((a, b) => hoverCache[a].t - hoverCache[b].t).slice(0, keys.length - 80).forEach(k => delete hoverCache[k]);
    }
    saveJSON(hoverCacheKey, hoverCache);
  }
  let popEl = null, hoverTimer = null, hoverAnchor = null, hoverBusyBV = null;
  const pendingHovers = new Map();
  function ensurePop() {
    if (popEl) return popEl;
    addCSS();
    popEl = D.createElement('div');
    popEl.id = 'bil-ai-pop';
    D.body.appendChild(popEl);
    popEl.addEventListener('mouseleave', () => { popEl.style.display = 'none'; });
    return popEl;
  }
  async function getHoverSummary(bv) {
    if (hoverCache[bv] && Date.now() - hoverCache[bv].t < 7 * 24 * 3600 * 1000) return hoverCache[bv].summary;
    const info = await getViewInfo(bv);
    const subText = await getSubtitleText(info);
    const sys = '你是B站视频总结助手，基于字幕输出150-250字的中文要点总结，分点陈述，可带时间点。';
    const user = subText
      ? ('视频标题：' + info.title + '\n\n字幕：\n' + (subText.length > settings.maxSubChars ? subText.slice(0, settings.maxSubChars) : subText) + '\n\n请生成总结。')
      : ('视频标题：' + info.title + '\n简介：' + info.desc + '\n\n无CC字幕，基于标题简介给出3-5点简介式总结。');
    return new Promise((resolve, reject) => {
      let acc = '';
      llmStream([{ role: 'system', content: sys }, { role: 'user', content: user }],
        (d) => { acc += d; },
        () => { if (acc) hoverCacheSet(bv, acc); acc ? resolve(acc) : reject(new Error('LLM 返回为空')); },
        (err) => reject(new Error(err)));
    });
  }
  D.addEventListener('mouseover', (e) => {
    if (!settings.hoverEnabled) return;
    const t = e.target;
    if (!t || !t.closest) return;
    if (t.closest('#bil-ai-panel,#bil-ai-tab,#bil-ai-pop,#bil-ai-set')) return;
    const a = t.closest('a[href*="/video/BV"]');
    if (!a) return;
    if (hoverAnchor === a) return;
    cancelHover();
    hoverAnchor = a;
    hoverTimer = setTimeout(async () => {
      const m = (a.getAttribute('href') || '').match(/\/video\/(BV[0-9A-Za-z]+)/);
      if (!m) return;
      const bv = m[1];
      const pop = ensurePop();
      const r = a.getBoundingClientRect();
      pop.style.display = 'block';
      pop.style.left = Math.min(r.left, window.innerWidth - 380) + 'px';
      pop.style.top = Math.min(r.bottom + 8, window.innerHeight - 360) + 'px';
      pop.textContent = 'AI 总结加载中…';
      try {
        const s = await getHoverSummary(bv);
        if (hoverAnchor === a) pop.textContent = s.length > 800 ? s.slice(0, 800) + '\n\n…点击进入视频页可查看完整总结并追问' : s;
      } catch (err) {
        if (hoverAnchor === a) pop.textContent = '总结失败：' + (err.message || err);
      }
    }, 900);
  }, true);
  function cancelHover() {
    if (hoverTimer) { clearTimeout(hoverTimer); hoverTimer = null; }
    hoverAnchor = null;
    if (popEl) popEl.style.display = 'none';
  }
  D.addEventListener('mouseout', (e) => {
    if (!settings.hoverEnabled) return;
    const t = e.target;
    if (!t || !t.closest) return;
    if (t.closest('a[href*="/video/BV"]')) {
      const to = e.relatedTarget;
      if (to && to.closest && (to.closest('a[href*="/video/BV"]') || to.closest('#bil-ai-pop'))) return;
      cancelHover();
    }
  }, true);

  /* ================= SPA 路由监听 ================= */
  let lastHref = location.href;
  setInterval(() => {
    if (location.href !== lastHref) {
      lastHref = location.href;
      playerSubtitles = null;
      cancelHover();
      if (isVideoPage()) ensureUI();
    }
    if (isVideoPage() && !uiReady && D.body) ensureUI();
  }, 800);
})();
