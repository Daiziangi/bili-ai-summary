function escapeHtml(s){return s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');}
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



console.log("HTML\u6807\u7b7e\u88ab\u5265", (() => { try { const o = renderMarkdown("\u6807\u9898\n<span style=\"font-size:14px;color:#999;border-left:3px solid;\">\u8981\u70b9\u5185\u5bb9</span>\n\u6b63\u6587"); return o.indexOf('<span')<0 && o.indexOf('要点内容')>=0 && o.indexOf('font-size')<0; } catch(e) { return "ERR " + e.message; } })());
console.log("mermaid\u4ecd\u6e32\u67d3", (() => { try { const o = renderMarkdown("\u56fe\n```mermaid\nflowchart LR\nA[\u50a8\u6237]-->B[\u94f6\u884c]\n```"); return o.indexOf('bil-ai-mmd')>=0 && o.indexOf('flowchart LR')>=0; } catch(e) { return "ERR " + e.message; } })());
console.log("\u666e\u901a\u4ee3\u7801\u5757\u4fdd\u7559", (() => { try { const o = renderMarkdown("\u4ee3\u7801\n```js\nif (a < b) { x(); }\n```"); return o.indexOf('if (a &lt; b)')>=0 || o.indexOf('x()')>=0; } catch(e) { return "ERR " + e.message; } })());