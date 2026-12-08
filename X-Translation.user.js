// ==UserScript==
// @name         X-Translation
// @name:zh-CN   X-Translation · 本地大模型中英互译
// @namespace    X-Translation
// @version      1.4.3
// @description  按 Alt+D 调本地 llama.cpp 或远程大模型（OpenAI 兼容）做中英互译：流式输出，配置方案一键切换，输入框就地替换，网页划词弹出译文卡片
// @author       ACExxXxx
// @match        *://*/*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @connect      *
// @homepageURL  https://github.com/acesaint/x-translation
// @supportURL   https://github.com/acesaint/x-translation/issues
// @updateURL    https://raw.githubusercontent.com/acesaint/x-translation/main/X-Translation.user.js
// @downloadURL  https://raw.githubusercontent.com/acesaint/x-translation/main/X-Translation.user.js
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  if (window.__LMT_LOCAL_TRANSLATE__) return;
  window.__LMT_LOCAL_TRANSLATE__ = true;

  /* ------------------------------------------------------------------ *
   * 1. 配置
   * ------------------------------------------------------------------ */

  var SYSTEM_PROMPT = [
    '你是专业的中英互译引擎，只做翻译，不作解释。',
    '规则：',
    '1. 输入为中文时，输出地道、自然的英文；输入为英文时，输出地道、自然的简体中文。',
    '2. 只输出译文本身：不要加引号，不要加「译文：」之类的前缀，不要重复原文，不要附带任何说明。',
    '3. 保留原文的语气、标点风格、专有名词、代码、数字与占位符（如 {name}、%s、<tag>）。',
    '4. 如果原文已经是目标语言，则翻译成另一种语言。'
  ].join('\n');

  var DEFAULTS = {
    endpoint: 'http://localhost:8765/v1/chat/completions',
    model: 'Hy-MT2-1.8B-Q4_K_M.gguf',
    apiKey: '',
    hotkey: 'alt+KeyD',  // 左拇指 Option + 左中指 D，几乎不与任何应用冲突
    hotkey2: '',         // 备用快捷键，留空表示不用
    temperature: 0.05,   // 与服务端 --temp 0.05 保持一致；客户端传值会覆盖服务端默认
    maxTokens: 4096,     // 硬上限：正常翻译 EOS 提前结束，只有失控才会触顶（触顶卡片会提示截断）
    timeout: 60000,
    panelWidth: 380,
    systemPrompt: SYSTEM_PROMPT
  };

  // 单次翻译输入上限（字符）：过长文本 prefill 慢、输出必触顶，截断比久等更伤体验
  var MAX_TEXT = 3000;

  var hasGM = (typeof GM_getValue === 'function' && typeof GM_setValue === 'function');

  function readRaw(key) {
    try {
      if (hasGM) return GM_getValue(key, undefined);
      var v = localStorage.getItem('lmt:' + key);
      return v === null ? undefined : JSON.parse(v);
    } catch (e) { return undefined; }
  }

  function writeRaw(key, val) {
    try {
      if (hasGM) { GM_setValue(key, val); return true; }
      localStorage.setItem('lmt:' + key, JSON.stringify(val));
      return true;
    } catch (e) { return false; /* 隐私模式等场景可能失败；保存时会统一提示 */ }
  }

  // 一次性迁移：v1.1.0 默认键是 Alt+S，v1.2.0 改为 Alt+D
  (function migrateHotkey() {
    if (readRaw('hkMigrated') === 2) return;
    if (readRaw('hotkey') === 'alt+KeyS') writeRaw('hotkey', 'alt+KeyD');
    writeRaw('hkMigrated', 2);
  })();

  // 一次性迁移：v1.3.0 输出上限 1024 → 4096（旧默认等于没定制过，直接升级）
  (function migrateMaxTokens() {
    if (readRaw('mtMigrated') === 3) return;
    if (readRaw('maxTokens') === 1024) writeRaw('maxTokens', 4096);
    writeRaw('mtMigrated', 3);
  })();

  var CFG = {};
  (function loadCfg() {
    Object.keys(DEFAULTS).forEach(function (k) {
      var v = readRaw(k);
      CFG[k] = (v === undefined || v === null) ? DEFAULTS[k] : v;
    });
  })();

  function saveCfg() {
    var ok = true;
    Object.keys(DEFAULTS).forEach(function (k) { if (!writeRaw(k, CFG[k])) ok = false; });
    refreshHotkeys();
    return ok;
  }

  /* 配置方案：把「服务地址 / 模型 / API Key」存成命名模板，本地模型与远程大模型一键切换 */
  var PF_KEYS = ['endpoint', 'model', 'apiKey'];

  function readProfiles() {
    var p = readRaw('profiles');
    return Array.isArray(p) ? p : [];
  }

  function writeProfiles(list) { return writeRaw('profiles', list); }

  function applyProfile(pf) {
    PF_KEYS.forEach(function (k) { CFG[k] = pf[k] || DEFAULTS[k] || ''; });
    // 切换是决定性的全局动作：挂起的草稿定时器与旧草稿一律作废，
    // 否则设置面板重开时会显示旧值，一次「保存」就把切换静默回滚
    if (typeof draftTimer !== 'undefined' && draftTimer) { clearTimeout(draftTimer); draftTimer = null; }
    writeRaw('draft', null);
    return saveCfg();
  }

  /* ------------------------------------------------------------------ *
   * 2. 快捷键解析
   * ------------------------------------------------------------------ */

  function normCode(raw) {
    var s = String(raw).trim();
    if (/^[a-zA-Z]$/.test(s)) return 'Key' + s.toUpperCase();
    if (/^[0-9]$/.test(s)) return 'Digit' + s;
    if (/^f([1-9]|1[0-9]|2[0-4])$/i.test(s)) return s.toUpperCase();
    return s;
  }

  function parseHotkey(str) {
    var out = { alt: false, ctrl: false, meta: false, shift: false, code: '' };
    String(str || '').split('+').forEach(function (tok) {
      var t = tok.trim();
      if (!t) return;
      var l = t.toLowerCase();
      if (l === 'alt' || l === 'option' || l === 'opt') out.alt = true;
      else if (l === 'ctrl' || l === 'control') out.ctrl = true;
      else if (l === 'meta' || l === 'cmd' || l === 'command') out.meta = true;
      else if (l === 'shift') out.shift = true;
      else out.code = normCode(t);
    });
    if (!out.code) return null;
    return out;
  }

  // 已解析的快捷键列表，配置变更时刷新，避免每次按键都重新解析
  var HK = [];
  function refreshHotkeys() {
    HK = [CFG.hotkey, CFG.hotkey2].map(function (s) {
      return (s && String(s).trim()) ? parseHotkey(s) : null;
    }).filter(Boolean);
  }
  refreshHotkeys();

  function matchHotkey(e, hk) {
    if (!hk) return false;
    return e.code === hk.code
      && !!e.altKey === hk.alt
      && !!e.ctrlKey === hk.ctrl
      && !!e.metaKey === hk.meta
      && !!e.shiftKey === hk.shift;
  }

  function prettyHotkey(str) {
    return String(str || '').split('+').map(function (t) {
      var l = t.trim().toLowerCase();
      if (l === 'alt' || l === 'option' || l === 'opt') return 'Alt';
      if (l === 'ctrl' || l === 'control') return 'Ctrl';
      if (l === 'meta' || l === 'cmd' || l === 'command') return 'Cmd';
      if (l === 'shift') return 'Shift';
      if (/^key[a-z]$/.test(l)) return l.charAt(3).toUpperCase();
      if (/^digit[0-9]$/.test(l)) return l.charAt(5);
      return t.trim();
    }).filter(Boolean).join(' + ');
  }

  /* ------------------------------------------------------------------ *
   * 3. 语言检测（本地正则，0 延迟）
   * ------------------------------------------------------------------ */

  var HAN_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g;
  var LATIN_RE = /[A-Za-z]/g;

  function detectLang(text) {
    var s = String(text || '').replace(/\s+/g, '');
    if (!s) return null;
    var han = (s.match(HAN_RE) || []).length;
    var latin = (s.match(LATIN_RE) || []).length;
    var total = han + latin;
    if (total === 0) return null;              // 纯数字 / 纯符号，跳过
    if (han / total >= 0.15) return 'zh';
    if (latin >= 1) return 'en';
    return null;
  }

  function langLabel(l) { return l === 'zh' ? '中文' : (l === 'en' ? '英文' : '未知'); }

  // 卡片右上角显示当前模型的短名：让"用的谁"一眼可见（本地/远程都如实显示）
  function modelLabel() {
    var m = String(CFG.model || '').replace(/\.gguf$/i, '').trim();
    if (!m) m = '本地模型';
    return m.length > 28 ? m.slice(0, 27) + '\u2026' : m;
  }

  /* ------------------------------------------------------------------ *
   * 4. DOM 工具
   * ------------------------------------------------------------------ */

  var TEXT_INPUT_TYPES = ['text', 'search', 'email', 'url', 'tel'];

  function isTextField(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.tagName === 'TEXTAREA') return true;
    if (el.tagName === 'INPUT') {
      var t = (el.getAttribute('type') || 'text').toLowerCase();
      return TEXT_INPUT_TYPES.indexOf(t) >= 0;
    }
    return false;
  }

  function isEditable(el) {
    return !!(el && el.nodeType === 1 && el.isContentEditable);
  }

  // 穿透 shadow DOM 取真实焦点元素
  function deepActive() {
    var el = document.activeElement;
    var guard = 0;
    while (el && el.shadowRoot && el.shadowRoot.activeElement && guard++ < 10) {
      el = el.shadowRoot.activeElement;
    }
    return el;
  }

  function setNativeValue(el, value) {
    var proto = (el.tagName === 'TEXTAREA') ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    var desc = Object.getOwnPropertyDescriptor(proto, 'value');
    if (desc && desc.set) desc.set.call(el, value);
    else el.value = value;
    // 关键：只派发 input，不派发 change（change 可能让搜索框直接提交表单）
    el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
  }

  function insertIntoEditable(text) {
    try {
      if (document.execCommand('insertText', false, text)) return true;
    } catch (e) { /* 继续走 Range 兜底 */ }
    try {
      var sel = window.getSelection();
      if (!sel || !sel.rangeCount) return false;
      var range = sel.getRangeAt(0);
      range.deleteContents();
      var node = document.createTextNode(text);
      range.insertNode(node);
      range.setStartAfter(node);
      range.collapse(true);
      sel.removeAllRanges();
      sel.addRange(range);
      return true;
    } catch (e) { return false; }
  }

  function applyToField(task, out) {
    var el = task.el;
    if (isTextField(el)) {
      if (document.activeElement !== el) { try { el.focus(); } catch (e) {} }
      if (task.mode === 'slice') {
        // 异步翻译期间输入框可能已被用户改动：位置失效时绝不按旧坐标写入（会截断/错插文本）
        if (typeof task.orig === 'string' && el.value.slice(task.start, task.end) !== task.orig) return false;
        var v = el.value;
        setNativeValue(el, v.slice(0, task.start) + out + v.slice(task.end));
        try { el.setSelectionRange(task.start, task.start + out.length); } catch (e) {}
        return true;
      }
      setNativeValue(el, out);
      try { el.setSelectionRange(out.length, out.length); } catch (e) {}
      return true;
    }
    if (isEditable(el)) {
      if (task.mode === 'range') {
        // 选区已变（用户点了别处 / 选区塌陷）就不再就地插入，避免译文落错位置
        try {
          var selNow = window.getSelection();
          if (!selNow || selNow.isCollapsed || !el.contains(selNow.anchorNode)
            || selNow.toString().trim() !== task.text) return false;
        } catch (e) { return false; }
      }
      if (task.mode === 'ce-all') {
        try {
          var sel = window.getSelection();
          var range = document.createRange();
          range.selectNodeContents(el);
          sel.removeAllRanges();
          sel.addRange(range);
        } catch (e) { return false; }
      }
      return insertIntoEditable(out);
    }
    return false;
  }

  // 记录最后一次鼠标位置，用于选区矩形兜底
  var lastMouse = { x: 0, y: 0 };
  window.addEventListener('mouseup', function (e) { lastMouse = { x: e.clientX, y: e.clientY }; }, true);

  function pageSelection() {
    var sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
    var text = sel.toString();
    if (!text || !text.trim()) return null;
    if (text.length > MAX_TEXT) text = text.slice(0, MAX_TEXT); // 防御性截断：过长 prefill 慢且输出必触顶
    var rect = null;
    try {
      var r = sel.getRangeAt(0).getBoundingClientRect();
      if (r && (r.width || r.height)) rect = { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
    } catch (e) {}
    if (!rect) {
      rect = { left: lastMouse.x, top: lastMouse.y, right: lastMouse.x, bottom: lastMouse.y, width: 0, height: 0 };
    }
    return { text: text.trim(), rect: rect };
  }

  /* ------------------------------------------------------------------ *
   * 5. 决策：这次按键该翻什么、怎么翻
   * ------------------------------------------------------------------ */

  function decide() {
    var el = deepActive();

    // 1) 正在编辑的富文本 + 有选区 → 就地替换选区
    if (isEditable(el)) {
      var sel = window.getSelection();
      if (sel && sel.rangeCount && !sel.isCollapsed && sel.toString().trim()
        && el.contains(sel.anchorNode)) {
        return { kind: 'field', task: { mode: 'range', el: el, text: sel.toString().trim() } };
      }
    }

    // 2) 页面选区 → 浮层
    var ps = pageSelection();
    if (ps) return { kind: 'panel', text: ps.text, rect: ps.rect };

    // 3) 输入框 → 就地替换
    if (isTextField(el)) {
      var v = el.value || '';
      var s = el.selectionStart, e = el.selectionEnd;
      if (typeof s === 'number' && typeof e === 'number' && e > s) {
        var part = v.slice(s, e);
        if (part.trim()) return { kind: 'field', task: { mode: 'slice', el: el, text: part.trim().slice(0, MAX_TEXT), orig: part, start: s, end: e } };
      }
      if (v.trim()) return { kind: 'field', task: { mode: 'all', el: el, text: v.slice(0, MAX_TEXT) } };
      return null;
    }

    if (isEditable(el)) {
      var full = (el.innerText || el.textContent || '').trim();
      if (full) return { kind: 'field', task: { mode: 'ce-all', el: el, text: full.slice(0, MAX_TEXT) } };
    }
    return null;
  }

  /* ------------------------------------------------------------------ *
   * 6. 网络请求
   * ------------------------------------------------------------------ */

  var inflight = null; // { ctrl, gm }：在途请求；新请求开始 / 面板关闭时整体取消

  function abortInflight() {
    if (!inflight) return;
    try { inflight.ctrl.abort(); } catch (e) {}
    try { if (inflight.gm && inflight.gm.abort) inflight.gm.abort(); } catch (e) {}
    inflight = null;
  }

  // 服务地址归一：兼容 base URL 填法（如 https://api.deepseek.com/v1），自动补全到标准路径。
  // 已填完整路径的原样保留，尾斜杠统一剥掉
  function normalizeEndpoint(u) {
    var s = String(u || '').trim().replace(/\/+$/, '');
    if (!s) return '';
    if (/\/chat\/completions$/.test(s)) return s;
    return s + '/chat/completions';
  }

  // 端点身份标签：从 URL 解析 host[:port]（URL authority 自带端口），错误信息里如实显示目标
  function endpointLabel(u) {
    var m = String(u).match(/^https?:\/\/([^\/?#]+)/i);
    return m ? m[1] : String(u).slice(0, 40);
  }

  // 网络层失败错误：按端点身份分层陈述——本地给 llama.cpp 检查提示，远程如实告知
  // "fetch 与备用通道均失败" 并给出排查路径（最常见：TM 未放行该域跨域请求）
  function netFailError(u) {
    if (/^https?:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/.test(u)) {
      return new Error('连不上本地服务，请确认 llama.cpp 已在 ' + endpointLabel(u) + ' 运行');
    }
    return new Error('连不上 ' + endpointLabel(u) + '：fetch 与备用通道均失败。常见原因：Tampermonkey 未放行该域跨域请求（TM 图标 → 仪表盘 → 本脚本 → 设置中检查域名权限），或网络不可达');
  }

  // 从非流式 JSON 响应取 { raw, truncated }；兼容"全量 SSE 文本"（异常路径的最后一道防线）
  function parseFull(text) {
    try {
      var data = JSON.parse(text);
      var ch = data && data.choices && data.choices[0];
      var raw = ch ? (ch.message ? ch.message.content : ch.text) : '';
      if (Array.isArray(raw)) raw = raw.map(function (p) { return (p && (p.text || p.content)) || ''; }).join('');
      return { raw: String(raw || ''), truncated: !!(ch && ch.finish_reason === 'length') };
    } catch (e) {
      // 不是 JSON：尝试按 SSE 全量文本解析（逐条 data: 行拼接增量）
      var raw2 = '', truncated2 = false, sawData = false;
      String(text).split('\n').forEach(function (ln) {
        ln = ln.replace(/\r$/, '');
        if (ln.indexOf('data:') !== 0) return;
        var d = ln.slice(5).trim();
        if (!d || d === '[DONE]') return;
        sawData = true;
        var j = null;
        try { j = JSON.parse(d); } catch (e2) { return; }
        var c = j && j.choices && j.choices[0];
        if (!c) return;
        if (c.delta && typeof c.delta.content === 'string') raw2 += c.delta.content;
        else if (typeof c.text === 'string') raw2 += c.text;
        else if (c.message && typeof c.message.content === 'string') raw2 = c.message.content;
        if (c.finish_reason === 'length') truncated2 = true;
      });
      if (sawData) return { raw: raw2, truncated: truncated2 };
      throw e; // 真的不是 JSON 也不是 SSE，原样抛出
    }
  }

  // 主路径：fetch + SSE 流式（Chromium 视 http://localhost 为安全上下文，llama.cpp 默认全开 CORS）
  function fetchStream(url, headers, body, tmo, ctrl, onDelta) {
    return new Promise(function (resolve, reject) {
      var settled = false, timedOut = false, timer = null;
      function settle(ok, val) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        ok ? resolve(val) : reject(val);
      }
      function abortErr() {
        // 超时由下面的 timer 触发；被新请求 / 关面板主动取消则保持 AbortError 身份，调用方静默
        return timedOut
          ? new Error('请求超时（' + tmo + ' ms），模型可能正忙')
          : new DOMException('请求已取消', 'AbortError');
      }
      ctrl.signal.addEventListener('abort', function () { settle(false, abortErr()); });
      timer = setTimeout(function () { timedOut = true; ctrl.abort(); }, tmo);

      fetch(url, { method: 'POST', headers: headers, body: body, signal: ctrl.signal })
        .then(function (res) {
          if (!res.ok) {
            res.text().then(function (t) {
              var m = 'HTTP ' + res.status;
              try { var d = JSON.parse(t); if (d && d.error) m = d.error.message || String(d.error); } catch (e) {}
              var err = new Error('模型服务报错：' + m);
              err.noFallback = true;   // 服务端已明确应答，换通道重试只会重复生成/重复计费
              settle(false, err);
            }, function () {
              var err = new Error('模型服务报错：HTTP ' + res.status);
              err.noFallback = true;
              settle(false, err);
            });
            return;
          }
          var ct = res.headers.get('content-type') || '';
          if (!res.body || ct.indexOf('event-stream') < 0) {
            // 服务端没按 SSE 响应（非 llama.cpp 后端等）：按普通 JSON 收尾
            res.text().then(function (t) {
              try { settle(true, parseFull(t)); }
              catch (e) {
                var err = new Error('服务返回的不是 JSON（HTTP ' + res.status + '）');
                err.noFallback = true;
                settle(false, err);
              }
            }, function (e) { settle(false, e); });
            return;
          }
          var reader = res.body.getReader();
          var dec = new TextDecoder();
          var line = '', raw = '', truncated = false;

          function handleLine(ln) {
            ln = ln.replace(/\r$/, '');
            if (ln.indexOf('data:') !== 0) return;   // 跳过注释行（llama.cpp 的 ": ping" keepalive）
            var d = ln.slice(5).trim();
            if (!d || d === '[DONE]') return;
            var j = null;
            try { j = JSON.parse(d); } catch (e) { return; }
            if (j && j.error) { settle(false, new Error('模型服务报错：' + (j.error.message || j.error))); return; }
            var ch = j && j.choices && j.choices[0];
            if (!ch) return;
            var piece = (ch.delta && typeof ch.delta.content === 'string') ? ch.delta.content
              : (typeof ch.text === 'string' ? ch.text : '');
            if (piece) {
              raw += piece;
              if (onDelta) { try { onDelta(piece, raw); } catch (e) {} }
            }
            if (ch.finish_reason === 'length') truncated = true;
          }

          (function pump() {
            reader.read().then(function (r) {
              if (r.done) {
                if (line) handleLine(line);
                settle(true, { raw: raw, truncated: truncated });
                return;
              }
              line += dec.decode(r.value, { stream: true });
              var i;
              while ((i = line.indexOf('\n')) >= 0) {
                handleLine(line.slice(0, i));
                line = line.slice(i + 1);
              }
              pump();
            }).catch(function (e) { settle(false, ctrl.signal.aborted ? abortErr() : e); });
          })();
        })
        .catch(function (e) { settle(false, ctrl.signal.aborted ? abortErr() : e); });
    });
  }

  // 兜底路径：fetch 被页面 CSP connect-src 拦截或 TM 环境异常时，用 GM 非流式走一遍
  function gmPost(url, headers, body, tmo) {
    return new Promise(function (resolve, reject) {
      try {
        // inflight 可能已被新请求 / 关面板置空：判空防御，避免 TypeError 混进错误文案
        if (inflight) inflight.gm = GM_xmlhttpRequest({
          method: 'POST',
          url: url,
          headers: headers,
          data: body,
          timeout: tmo,
          onload: function (res) {
            if (res.status >= 400) {
              var m = 'HTTP ' + res.status;
              try { var d = JSON.parse(res.responseText); if (d && d.error) m = d.error.message || String(d.error); } catch (e) {}
              reject(new Error('模型服务报错：' + m));
              return;
            }
            try { resolve(parseFull(res.responseText)); }
            catch (e) { reject(new Error('服务返回的不是 JSON（HTTP ' + res.status + '）')); }
          },
          onerror: function () { reject(netFailError(url)); },
          ontimeout: function () { reject(new Error('请求超时（' + tmo + ' ms），模型可能正忙')); },
          onabort: function () { reject(new DOMException('请求已取消', 'AbortError')); }
        });
      } catch (e) { reject(e); }
    });
  }

  function cleanup(raw) {
    var s = String(raw || '').trim();
    s = s.replace(/^```[a-zA-Z]*\s*\n?/, '').replace(/\n?```\s*$/, '').trim();
    s = s.replace(/^(译文|翻译|Translation|English|Chinese|中文|英文)\s*[:：]\s*/i, '');
    if (/^["“「『'][\s\S]*["”」』']$/.test(s)) s = s.slice(1, -1).trim();
    return s;
  }

  function translateText(text, onDelta) {
    var url = normalizeEndpoint(CFG.endpoint);
    if (!url) return Promise.reject(new Error('请先在设置里填写服务地址'));

    var headers = { 'Content-Type': 'application/json' };
    if (CFG.apiKey) headers['Authorization'] = 'Bearer ' + CFG.apiKey;

    // cache_prompt 是 llama.cpp 专属的 KV 缓存优化字段；vLLM 等严格服务端会整单拒收（400
    // invalid_request），仅对本机 llama.cpp 携带
    var isLocal = /^https?:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/.test(url);

    var payload = {
      model: CFG.model,
      messages: [
        { role: 'system', content: CFG.systemPrompt },
        { role: 'user', content: text }
      ],
      temperature: Number(CFG.temperature) || 0,
      top_p: 0.8,          // 对齐服务端 --top-p 0.8
      max_tokens: Math.max(256, Number(CFG.maxTokens) || 4096),
      stream: true,        // 流式：首字 ~0.3s 出，边生成边读，体验延迟 = 首字时间
    };
    if (isLocal) payload.cache_prompt = true;

    var tmo = Math.max(3000, Number(CFG.timeout) || 60000);
    var bodyStr = JSON.stringify(payload);
    var t0 = Date.now();   // 让"快"可感知：完成后卡片上显示真实耗时

    // 新请求开始前取消旧请求：llama.cpp 默认单 slot，旧请求不取消会把新请求堵在队列里
    abortInflight();
    var ctrl = new AbortController();
    var slot = { ctrl: ctrl, gm: null };
    inflight = slot;

    function release() { if (inflight === slot) inflight = null; }

    return fetchStream(url, headers, bodyStr, tmo, ctrl, onDelta)
      .catch(function (err) {
        if (ctrl.signal.aborted) throw err;   // 超时 / 主动取消，不走兜底
        if (err && err.noFallback) throw err; // 服务端明确应答（HTTP 错误 / 非 JSON），重试无意义
        if (typeof GM_xmlhttpRequest !== 'function') {
          throw netFailError(url);
        }
        // GM_xhr 收不到流式分块：兜底一律改发非流式请求，否则收到的是全量 SSE 文本
        var payloadNS = {};
        Object.keys(payload).forEach(function (k) { payloadNS[k] = payload[k]; });
        payloadNS.stream = false;
        return gmPost(url, headers, JSON.stringify(payloadNS), tmo);
      })
      .then(function (r) {
        release();
        var out = cleanup(r.raw);
        if (!out) throw new Error('模型返回了空内容');
        return { out: out, truncated: !!r.truncated, ms: Date.now() - t0 };
      }, function (err) {
        release();
        throw err;
      });
  }

  /* ------------------------------------------------------------------ *
   * 7. UI
   * ------------------------------------------------------------------ */

  var CSS = [
    ':host{all:initial}',
    '.lmt-layer,.lmt-layer *{box-sizing:border-box;margin:0;padding:0}',
    '.card{position:fixed;z-index:2147483647;max-width:calc(100vw - 24px);background:#fff;color:#1d1d1f;',
    'border:1px solid rgba(0,0,0,.08);border-radius:14px;overflow:hidden;',
    'box-shadow:0 0 0 .5px rgba(0,0,0,.04),0 4px 14px rgba(0,0,0,.07),0 18px 44px -12px rgba(0,0,0,.2);',
    'font:400 14px/1.66 -apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang SC","Helvetica Neue",Arial,sans-serif;',
    '-webkit-font-smoothing:antialiased;animation:lmtin .16s ease-out}',
    '@keyframes lmtin{from{opacity:0;transform:translateY(-4px)}to{opacity:1;transform:none}}',
    '.accent{height:2px;background:#0071e3}',
    '.head{display:flex;align-items:center;gap:8px;padding:9px 10px 6px 14px}',
    '.dir{font-size:11px;font-weight:500;letter-spacing:.08em;color:#0071e3}',
    '.src{font-size:11px;color:#86868b;margin-left:auto}',
    '.close{border:0;background:transparent;color:#86868b;font:400 12px/1 inherit;cursor:pointer;',
    'padding:5px 6px;border-radius:6px}',
    '.close:hover{background:rgba(0,0,0,.05);color:#1d1d1f}',
    '.body{padding:0 14px 11px;max-height:56vh;overflow:auto}',
    '.txt{white-space:pre-wrap;word-break:break-word;color:#1d1d1f;text-wrap:pretty}',
    '.txt.err{color:#d70015;font-size:13px;line-height:1.6}',
    '.foot{display:flex;align-items:center;justify-content:space-between;gap:12px;',
    'padding:7px 10px 7px 14px;border-top:1px solid rgba(0,0,0,.06);background:rgba(0,0,0,.02)}',
    '.btn{font:400 12px/1 inherit;color:#1d1d1f;background:#fff;border:1px solid rgba(0,0,0,.12);',
    'border-radius:7px;padding:6px 11px;cursor:pointer}',
    '.btn:hover{border-color:rgba(0,0,0,.24);color:#1d1d1f}',
    '.tip{font-size:11px;color:#86868b;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.skel{display:flex;gap:5px;align-items:center;height:20px;color:#6e6e73}',
    '.skel i{width:6px;height:6px;border-radius:50%;background:currentColor;opacity:.2;',
    'animation:lmtp 1.1s infinite ease-in-out}',
    '.skel i:nth-child(2){animation-delay:.15s}.skel i:nth-child(3){animation-delay:.3s}',
    '@keyframes lmtp{0%,100%{opacity:.15;transform:translateY(0)}50%{opacity:.75;transform:translateY(-2px)}}',
    '.pill{position:fixed;left:50%;bottom:34px;transform:translateX(-50%);max-width:74vw;',
    'padding:8px 15px;border-radius:999px;background:rgba(29,29,31,.92);color:#f5f5f7;font-size:13px;',
    'line-height:1.45;white-space:pre-wrap;text-align:center;pointer-events:none;',
    'box-shadow:0 8px 24px -8px rgba(0,0,0,.45)}',
    '.mask{position:fixed;left:0;top:0;right:0;bottom:0;background:rgba(0,0,0,.4);',
    'display:flex;align-items:center;justify-content:center}',
    '.modal{width:492px;max-width:calc(100vw - 36px);max-height:86vh;overflow:auto;background:#fff;color:#1d1d1f;',
    'border-radius:16px;box-shadow:0 0 0 .5px rgba(0,0,0,.06),0 28px 72px -18px rgba(0,0,0,.32);',
    'font:400 14px/1.6 -apple-system,BlinkMacSystemFont,"PingFang SC","Helvetica Neue",Arial,sans-serif}',
    '.mh{display:flex;align-items:center;padding:16px 18px 12px}',
    '.mh .mx{margin-left:auto;font-size:13px}',
    '.mh h3{font-size:15px;font-weight:500;letter-spacing:.01em}',
    '.mh .sub{font-size:12px;color:#86868b;margin-left:8px}',
    '.mb{padding:4px 18px 8px;display:flex;flex-wrap:wrap;gap:12px 14px}',
    '.fld{display:flex;flex-direction:column;gap:5px;flex:1 1 100%}',
    '.fld.half{flex:1 1 calc(50% - 7px)}',
    '.fld label{font-size:12px;color:#6e6e73}',
    '.fld input,.fld textarea{width:100%;font:400 13px/1.5 inherit;color:#1d1d1f;background:#f5f5f7;',
    'border:1px solid rgba(0,0,0,.12);border-radius:8px;padding:8px 10px;outline:none}',
    '.fld input:focus,.fld textarea:focus{border-color:#0071e3;background:#fff}',
    '.fld textarea{resize:vertical;min-height:96px;font-size:12.5px;line-height:1.6}',
    '.pfbar{display:flex;gap:8px;align-items:center}',
    '.pfbar select{flex:1;min-width:0;font:400 13px/1.4 inherit;color:#1d1d1f;background:#f5f5f7;',
    'border:1px solid rgba(0,0,0,.12);border-radius:8px;padding:8px 10px;outline:none}',
    '.pfbar .btn{flex:none;white-space:nowrap}',
    '.fld .hint{font-size:11px;color:#86868b}',
    '.mf{display:flex;align-items:center;gap:10px;padding:14px 18px 16px}',
    '.mf .grow{flex:1}',
    '.mf .res{font-size:12px;color:#248a3d;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.primary{background:#0071e3;border-color:#0071e3;color:#fff}',
    '.primary:hover{background:#0077ed;border-color:#0077ed;color:#fff}',
    '@media (prefers-color-scheme: dark){',
    '.card{background:#232326;color:#f5f5f7;border-color:rgba(255,255,255,.08);',
    'box-shadow:0 0 0 .5px rgba(255,255,255,.05),0 4px 14px rgba(0,0,0,.3),0 18px 44px -12px rgba(0,0,0,.6)}',
    '.txt{color:#f5f5f7}.txt.err{color:#ff453a}',
    '.close:hover{background:rgba(255,255,255,.09);color:#aeaeb2}',
    '.foot{background:rgba(255,255,255,.02);border-top-color:rgba(255,255,255,.08)}',
    '.btn{background:#323236;border-color:rgba(255,255,255,.12);color:#d6d6da}',
    '.btn:hover{border-color:rgba(255,255,255,.26);color:#f5f5f7}',
    '.modal{background:#232326;color:#f5f5f7}',
    '.fld label{color:#98989d}.fld .hint{color:#6e6e73}',
    '.fld input,.fld textarea{background:#2a2a2e;color:#f5f5f7;border-color:rgba(255,255,255,.12)}',
    '.pfbar select{background:#2a2a2e;color:#f5f5f7;border-color:rgba(255,255,255,.12)}',
    '.fld input:focus,.fld textarea:focus{background:#303034;border-color:#0a84ff}',
    '.mf .res{color:#30d158}',
    '.mh .sub{color:#98989d}}'
  ].join('');

  var UI = {
    host: null, layer: null, panel: null, pillEl: null, maskEl: null,
    rect: null, dirLabel: '', _pend: '', _raf: 0,

    boot: function () {
      if (this.host) return this;
      var host = document.createElement('div');
      host.style.cssText = 'all:initial;position:fixed;left:0;top:0;width:0;height:0;z-index:2147483647;';
      var root = host.attachShadow({ mode: 'open' });
      var style = document.createElement('style');
      style.textContent = CSS;
      var layer = document.createElement('div');
      layer.className = 'lmt-layer';
      root.appendChild(style);
      root.appendChild(layer);
      (document.body || document.documentElement).appendChild(host);
      this.host = host;
      this.root = root;
      this.layer = layer;
      return this;
    },

    ensurePanel: function () {
      if (this.panel) return this.panel;
      var el = document.createElement('div');
      el.className = 'card';
      el.style.width = (Number(CFG.panelWidth) || 380) + 'px';
      el.style.display = 'none';
      el.innerHTML = '<div class="accent"></div>'
        + '<div class="head"><span class="dir"></span><span class="src"></span>'
        + '<button class="close" title="关闭 (Esc)">\u2715</button></div>'
        + '<div class="body"><div class="skel"><i></i><i></i><i></i></div><div class="txt"></div></div>'
        + '<div class="foot"><span class="tip"></span><button class="btn copy">复制</button></div>';
      this.layer.appendChild(el);

      var self = this;
      el.querySelector('.close').addEventListener('click', function () { self.hidePanel(); });
      el.querySelector('.copy').addEventListener('click', function (ev) {
        var btn = ev.currentTarget;
        var t = el.querySelector('.txt').textContent || '';
        copyText(t).then(function (ok) {
          btn.textContent = ok ? '已复制' : '复制失败';
          setTimeout(function () { btn.textContent = '复制'; }, 1300);
        });
      });

      this.panel = el;
      return el;
    },

    place: function () {
      var el = this.panel, rect = this.rect;
      if (!el || !rect) return;
      var w = el.offsetWidth || Number(CFG.panelWidth) || 380;
      var h = el.offsetHeight || 90;
      var gap = 10, pad = 12;

      var left = rect.left + rect.width / 2 - w / 2;
      left = Math.min(Math.max(pad, left), Math.max(pad, window.innerWidth - w - pad));

      var top;
      if (rect.bottom + gap + h + pad <= window.innerHeight) top = rect.bottom + gap;
      else if (rect.top - gap - h - pad >= 0) top = rect.top - gap - h;
      else top = Math.max(pad, Math.min(window.innerHeight - h - pad, rect.bottom + gap));

      el.style.left = Math.round(left) + 'px';
      el.style.top = Math.round(top) + 'px';
    },

    showPanel: function (rect, src, dst) {
      this.boot();
      var el = this.ensurePanel();
      el.style.width = (Number(CFG.panelWidth) || 380) + 'px';   // 设置里改宽度立即生效，无需刷新页面
      // 新一轮开始：清掉旧流可能还挂在队列里的渲染帧，防止旧尾巴渗进新卡片
      if (this._raf) { cancelAnimationFrame(this._raf); this._raf = 0; }
      this._pend = '';
      this.rect = rect;
      el.querySelector('.dir').textContent = langLabel(src) + ' \u2192 ' + langLabel(dst);
      el.querySelector('.src').textContent = modelLabel();
      // 方向色跟随系统亮暗：Apple 系统蓝 #0071e3/#0a84ff，系统橙 #ff9500/#ff9f0a
      var dark = !!(window.matchMedia && matchMedia('(prefers-color-scheme: dark)').matches);
      var accent = (dst === 'zh') ? (dark ? '#ff9f0a' : '#ff9500') : (dark ? '#0a84ff' : '#0071e3');
      var dirColor = (dst === 'zh') ? (dark ? '#ff9f0a' : '#b25400') : accent;
      el.querySelector('.accent').style.background = accent;
      el.querySelector('.dir').style.color = dirColor;
      el.querySelector('.skel').style.display = 'flex';
      el.querySelector('.foot').style.display = 'none';
      var txt = el.querySelector('.txt');
      txt.textContent = '';
      txt.className = 'txt';
      el.style.display = 'block';
      el.style.opacity = '1';
      this.place();
      var self = this;
      requestAnimationFrame(function () { self.place(); });
    },

    fillPanel: function (text, meta) {
      var el = this.panel;
      if (!el) return;
      el.querySelector('.skel').style.display = 'none';
      var txt = el.querySelector('.txt');
      txt.className = 'txt';
      txt.textContent = text;
      el.querySelector('.foot').style.display = 'flex';
      el.querySelector('.tip').textContent = meta || '';
      this.place();
    },

    // 流式增量：首字到达即撤下骨架屏，之后按帧合并写入，高度增长时同步重摆位置
    streamDelta: function (piece) {
      var el = this.panel;
      if (!el || el.style.display !== 'block') return;
      var skel = el.querySelector('.skel');
      if (skel.style.display !== 'none') {
        skel.style.display = 'none';
        el.querySelector('.txt').textContent = '';
      }
      this._pend += piece;
      if (this._raf) return;
      var self = this;
      this._raf = requestAnimationFrame(function () {
        self._raf = 0;
        var p = self.panel;
        if (!p || !self._pend) return;
        p.querySelector('.txt').textContent += self._pend;
        self._pend = '';
        self.place();
      });
    },

    // 流结束：丢弃中间态，用 cleanup 后的定稿全文重设，并带上截断提示
    finishPanel: function (text, meta, truncated) {
      if (this._raf) { cancelAnimationFrame(this._raf); this._raf = 0; }
      this._pend = '';
      this.fillPanel(text, truncated ? '\u26a0 \u8bd1\u6587\u53ef\u80fd\u88ab\u622a\u65ad \u00b7 ' + (meta || '') : meta);
    },

    errorPanel: function (msg) {
      var el = this.panel;
      if (!el) return;
      if (this._raf) { cancelAnimationFrame(this._raf); this._raf = 0; }
      this._pend = '';
      el.querySelector('.skel').style.display = 'none';
      var txt = el.querySelector('.txt');
      txt.className = 'txt err';
      txt.textContent = msg;
      el.querySelector('.foot').style.display = 'flex';
      el.querySelector('.tip').textContent = '检查设置';
      this.place();
    },

    hidePanel: function () {
      if (this.panel) this.panel.style.display = 'none';
      this.rect = null;
      abortInflight();   // 面板一关就取消在途请求，立刻释放模型 slot，别让后台白跑
    },

    isPanelOpen: function () {
      return !!(this.panel && this.panel.style.display === 'block');
    },

    pill: function (text, ttl) {
      this.boot();
      if (!this.pillEl) {
        var p = document.createElement('div');
        p.className = 'pill';
        p.style.display = 'none';
        this.layer.appendChild(p);
        this.pillEl = p;
      }
      var el = this.pillEl;
      if (this.pillTimer) { clearTimeout(this.pillTimer); this.pillTimer = null; }
      if (!text) { el.style.display = 'none'; return; }
      el.textContent = text;
      el.style.display = 'block';
      if (ttl) {
        var self = this;
        this.pillTimer = setTimeout(function () { el.style.display = 'none'; }, ttl);
      }
    }
  };

  function copyText(t) {
    function fallback(s) {
      try {
        var ta = document.createElement('textarea');
        ta.value = s;
        ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0;';
        document.body.appendChild(ta);
        ta.select();
        var ok = document.execCommand('copy');
        ta.remove();
        return ok;
      } catch (e) { return false; }
    }
    if (!t) return Promise.resolve(false);
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        return navigator.clipboard.writeText(t).then(
          function () { return true; },
          function () { return fallback(t); }
        );
      }
    } catch (e) { /* ignore */ }
    return Promise.resolve(fallback(t));
  }

  /* ------------------------------------------------------------------ *
   * 8. 设置面板
   * ------------------------------------------------------------------ */

  var SETTINGS_FIELDS = [
    { k: 'endpoint', label: '服务地址（OpenAI 兼容）', type: 'text', full: true, ph: 'http://localhost:8765/v1/chat/completions', hint: '填到 /v1 即可（自动补全 /chat/completions）；远程接口首次调用时 Tampermonkey 会弹跨域授权，选「总是允许」' },
    { k: 'model', label: '模型名称', type: 'text', full: true, ph: 'Hy-MT2-1.8B-Q4_K_M.gguf' },
    { k: 'apiKey', label: 'API Key（llama.cpp 默认不需要，留空即可）', type: 'password', full: true },
    { k: 'hotkey', label: '主快捷键', type: 'hotkey', full: true, hint: '点进输入框后直接按下组合键，至少要有一个修饰键（Alt / Ctrl / Cmd / Shift）' },
    { k: 'hotkey2', label: '备用快捷键（可留空）', type: 'hotkey', full: true, hint: '主键在某些应用里被占用时的后路；按 Delete 清空' },
    { k: 'temperature', label: '温度', type: 'number', half: true, step: '0.05', min: '0', max: '2' },
    { k: 'maxTokens', label: '最大输出 tokens', type: 'number', half: true, min: '256', max: '8192', hint: '硬上限，正常翻译提前结束；触顶时卡片会提示截断' },
    { k: 'timeout', label: '超时（毫秒）', type: 'number', half: true, min: '3000', max: '300000' },
    { k: 'panelWidth', label: '译文卡片宽度（px）', type: 'number', half: true, min: '260', max: '760' }
  ];

  function openSettings() {
    UI.boot();
    if (UI.maskEl) { UI.maskEl.style.display = 'flex'; return; }

    var mask = document.createElement('div');
    mask.className = 'mask';

    // 有草稿优先显示草稿：意外关闭后重开，填了一半的内容还在（24h 过期，防陈旧草稿压过正式配置）
    var draft = readRaw('draft');
    if (draft && typeof draft === 'object' && draft.form
      && (Date.now() - (Number(draft.ts) || 0) < 864e5)) draft = draft.form;
    else draft = null;
    function fv(k) { return (draft && (k in draft)) ? draft[k] : CFG[k]; }

    var profiles = readProfiles();

    // 当前正在使用的方案标 ★（endpoint+model 均匹配），消除"到底切没切成功"的疑惑
    function pfMark(p) {
      return (p && p.endpoint === CFG.endpoint && p.model === CFG.model) ? '\u2605 ' : '';
    }

    function pfOptionsHtml() {
      return profiles.length
        ? profiles.map(function (p, i) { return '<option value="' + i + '">' + escapeHtml(pfMark(p) + p.name) + '</option>'; }).join('')
        : '<option value="">（暂无方案）</option>';
    }

    var rows = SETTINGS_FIELDS.map(function (f) {
      var cls = f.half ? 'fld half' : 'fld';
      var attrs = 'data-k="' + f.k + '" data-type="' + f.type + '"';
      if (f.step) attrs += ' step="' + f.step + '"';
      if (f.min) attrs += ' min="' + f.min + '"';
      if (f.max) attrs += ' max="' + f.max + '"';
      if (f.ph) attrs += ' placeholder="' + f.ph + '"';
      var input = (f.type === 'hotkey')
        ? '<input ' + attrs + ' readonly data-orig="' + escapeAttr(fv(f.k) || '')
          + '" value="' + escapeAttr(prettyHotkey(fv(f.k))) + '" placeholder="未设置">'
        : '<input ' + attrs + ' type="' + f.type + '" value="' + escapeAttr(String(fv(f.k) == null ? '' : fv(f.k))) + '">';
      return '<div class="' + cls + '"><label>' + f.label + '</label>' + input
        + (f.hint ? '<span class="hint">' + f.hint + '</span>' : '') + '</div>';
    }).join('');

    mask.innerHTML = '<div class="modal">'
      + '<div class="mh"><h3>X-Translation</h3><span class="sub">llama.cpp / OpenAI 兼容接口 \u00b7 \u5b58\u50a8 ' + (hasGM ? 'GM' : 'local') + '</span>'
      + '<button class="close mx" title="关闭">\u2715</button></div>'
      + '<div class="mb">'
      + '<div class="fld"><label>方案（一键切换本地 / 远程大模型）</label>'
      + '<div class="pfbar"><select data-pf-select>' + pfOptionsHtml() + '</select>'
      + '<button class="btn" data-act="pf-save" type="button">存为方案</button>'
      + '<button class="btn" data-act="pf-del" type="button">删除所选</button></div>'
      + '<span class="hint">方案保存「服务地址 / 模型 / API Key」三项；选中即填入下方表单，确认无误后点保存生效。Tampermonkey 菜单里也有「切换方案」可直接轮换，无需打开本窗口。</span></div>'
      + rows
      + '<div class="fld"><label>系统提示词（决定译文风格，可自行调整）</label>'
      + '<textarea data-k="systemPrompt" data-type="text">' + escapeHtml(String(fv('systemPrompt') == null ? '' : fv('systemPrompt'))) + '</textarea></div>'
      + '<div class="fld"><span class="hint">快捷键仅在网页内生效：地址栏 / 浏览器设置页 / DevTools 属于浏览器 UI，脚本收不到按键（Option+D 在地址栏只会上屏系统字符 ∂）。翻译搜索词请改用网页搜索框：输入中文 → Alt+D → 回车。</span></div>'
      + '<div class="fld"><span class="hint">输入即时暂存：中途关闭窗口不丢内容；保存后暂存清除。</span></div>'
      + '</div>'
      + '<div class="mf"><button class="btn" data-act="test">测试连接</button>'
      + '<span class="res" data-res></span>'
      + '<button class="btn" data-act="reset">恢复默认</button>'
      + '<button class="btn primary" data-act="save">保存</button></div>'
      + '</div>';

    UI.layer.appendChild(mask);
    UI.maskEl = mask;

    // 快捷键录制（主键 + 备用键都要能录）；录制结果同样进草稿
    var hkInputs = mask.querySelectorAll('[data-type="hotkey"]');
    for (var hi = 0; hi < hkInputs.length; hi++) {
      bindHotkeyRecorder(hkInputs[hi], function () { saveDraft(mask); });
    }

    // 打字即暂存：误点背景 / ✕ / 输入法取消候选导致的关闭，重开时内容全在
    mask.addEventListener('input', function () { saveDraft(mask); });

    // ---- 方案栏交互 ----
    var pfSel = mask.querySelector('[data-pf-select]');
    function setField(k, v) {
      var el = mask.querySelector('[data-k="' + k + '"]');
      if (el) el.value = String(v == null ? '' : v);
    }
    pfSel.addEventListener('change', function () {
      var pf = profiles[Number(pfSel.value)];
      if (!pf) return;
      PF_KEYS.forEach(function (k) { setField(k, pf[k]); });
      saveDraft(mask);
      UI.pill('已载入方案「' + pf.name + '」，点保存生效', 2400);
    });

    mask.querySelector('[data-act="pf-save"]').addEventListener('click', function () {
      var name = window.prompt('方案名称（如：本地 HY-MT / DeepSeek）：', '');
      if (!name || !name.trim()) return;
      name = name.trim();
      var snap = collectForm(mask);
      var pf = { name: name };
      PF_KEYS.forEach(function (k) { pf[k] = snap[k]; });
      profiles.push(pf);
      writeProfiles(profiles);
      pfSel.innerHTML = pfOptionsHtml();
      pfSel.value = String(profiles.length - 1);
      UI.pill('已存方案：' + name, 2200);
    });

    mask.querySelector('[data-act="pf-del"]').addEventListener('click', function () {
      var i = Number(pfSel.value);
      if (!profiles[i]) { UI.pill('当前没有可删除的方案', 2200); return; }
      if (!window.confirm('删除方案「' + profiles[i].name + '」？')) return;
      profiles.splice(i, 1);
      writeProfiles(profiles);
      writeRaw('pfIdx', 0);
      pfSel.innerHTML = pfOptionsHtml();
      UI.pill(profiles.length ? '已删除' : '已删除（方案列表已空）', 2000);
    });

    // 点背景不关闭：设置面板只接受显式关闭（✕ / 保存），避免点偏误关导致流程中断
    mask.addEventListener('click', function (e) {
      if (e.target === mask) e.stopPropagation();
    });

    var mxBtn = mask.querySelector('.mx');
    if (mxBtn) mxBtn.addEventListener('click', function () { closeSettings(); });

    mask.querySelector('[data-act="save"]').addEventListener('click', function () {
      readForm(mask);
      if (!CFG.hotkey) {
        CFG.hotkey = DEFAULTS.hotkey;
        UI.pill('主快捷键不能为空，已恢复 ' + prettyHotkey(DEFAULTS.hotkey), 2600);
      }
      var ok = saveCfg();
      writeRaw('draft', null);   // 已正式保存，清除暂存
      // 写后回读校验：把"存储层故障"当场暴露，而不是让用户下次开窗才发现配置丢了
      var back = readRaw('endpoint');
      var persistOk = ok && String(back) === String(CFG.endpoint);
      closeSettings();
      if (!ok) {
        UI.pill('保存失败：浏览器存储不可写，配置仅本次页面有效', 4200);
      } else if (!persistOk) {
        UI.pill('保存校验失败：写入后读回不一致，配置可能未持久化', 4200);
      } else if (!hasGM) {
        UI.pill('已保存（仅本网站有效）· 当前未启用跨站存储', 2600);
      } else {
        UI.pill('已保存 · ' + prettyHotkey(CFG.hotkey), 1800);
      }
    });

    mask.querySelector('[data-act="reset"]').addEventListener('click', function () {
      // 恢复默认会立即覆盖已保存配置，误点必须可撤销
      if (!window.confirm('恢复默认将立即覆盖已保存的配置，确定继续？')) return;
      CFG = Object.assign({}, DEFAULTS);
      var ok = saveCfg();          // 恢复默认 = 立即生效并落盘，不再只改内存
      writeRaw('draft', null);
      closeSettings();
      openSettings();
      UI.pill(ok ? '已恢复默认并保存' : '已恢复默认（写入存储失败，仅本次页面有效）', 2600);
    });

    var testBtn = mask.querySelector('[data-act="test"]');
    testBtn.addEventListener('click', function () {
      var res = mask.querySelector('[data-res]');
      readForm(mask);
      testBtn.disabled = true;          // 测试期间防重复点击（每次点击都会取消在途请求）
      testBtn.style.opacity = '.55';
      res.style.color = '#a1a1aa';
      res.textContent = '测试中…';
      function done() { testBtn.disabled = false; testBtn.style.opacity = ''; }
      translateText('你好，世界').then(function (r) {
        res.style.color = '#248a3d';
        res.textContent = '测试通过：' + r.out.slice(0, 40) + '（' + (r.ms / 1000).toFixed(1) + 's）· 点「保存」生效';
        done();
      }).catch(function (err) {
        res.style.color = '#d70015';
        res.textContent = err.message;
        done();
      });
    });
  }

  var MOD_KEYS = ['Alt', 'Control', 'Meta', 'Shift', 'CapsLock'];

  function bindHotkeyRecorder(inp, onChange) {
    inp.addEventListener('keydown', function (e) {
      e.preventDefault();
      e.stopPropagation();

      // Delete / Backspace 清空（备用键可以留空）
      if (e.key === 'Backspace' || e.key === 'Delete') {
        inp.value = '';
        inp.dataset.pending = '';
        if (onChange) onChange();
        return;
      }
      // 只按了修饰键，等真正的字母键
      if (MOD_KEYS.indexOf(e.key) >= 0) {
        inp.value = '请继续按一个字母键…';
        return;
      }
      var mods = [];
      if (e.altKey) mods.push('alt');
      if (e.ctrlKey) mods.push('ctrl');
      if (e.metaKey) mods.push('meta');
      if (e.shiftKey) mods.push('shift');

      // 不带修饰键的裸字母绝对不能当快捷键，否则打字就会触发翻译
      if (!mods.length) {
        inp.value = '需要一个修饰键（Alt/Ctrl/Cmd/Shift）';
        setTimeout(function () {
          inp.value = prettyHotkey(('pending' in inp.dataset) ? inp.dataset.pending : inp.dataset.orig);
        }, 1400);
        return;
      }
      mods.push(e.code);
      inp.dataset.pending = mods.join('+');
      inp.value = prettyHotkey(inp.dataset.pending);
      if (onChange) onChange();
    });
  }

  // 表单快照（纯函数，不碰 CFG）：热键取 pending/orig，数字非法回默认，其余原样
  function collectForm(root) {
    var snap = {};
    root.querySelectorAll('[data-k]').forEach(function (el) {
      var k = el.getAttribute('data-k');
      var t = el.getAttribute('data-type');
      if (t === 'hotkey') {
        snap[k] = ('pending' in el.dataset) ? el.dataset.pending : (el.dataset.orig || '');
      } else if (t === 'number') {
        var v = Number(el.value);
        snap[k] = (el.value === '' || !isFinite(v)) ? DEFAULTS[k] : v;
      } else {
        snap[k] = el.value;
      }
    });
    return snap;
  }

  function readForm(root) {
    var snap = collectForm(root);
    Object.keys(snap).forEach(function (k) { CFG[k] = snap[k]; });
  }

  // 草稿实时暂存：表单每变一下就存快照，意外关闭（✕ / 输入法取消候选）重开不丢；
  // 带 24h 过期——GM 存储跨站共享，陈旧草稿不该永远压过已保存的配置
  var draftTimer = null;
  function saveDraft(mask) {
    if (draftTimer) clearTimeout(draftTimer);
    draftTimer = setTimeout(function () {
      draftTimer = null;
      try { writeRaw('draft', { ts: Date.now(), form: collectForm(mask) }); } catch (e) {}
    }, 350);
  }

  function closeSettings() {
    // 冲刷 350ms 防抖窗口内还没落盘的最后几次输入，保证 ✕ 关闭后草稿=表单终态
    if (draftTimer) {
      clearTimeout(draftTimer);
      draftTimer = null;
      if (UI.maskEl) { try { writeRaw('draft', { ts: Date.now(), form: collectForm(UI.maskEl) }); } catch (e) {} }
    }
    if (UI.maskEl) {
      UI.maskEl.remove();
      UI.maskEl = null;
    }
  }

  function escapeHtml(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }
  function escapeAttr(s) {
    return escapeHtml(s).replace(/"/g, '&quot;');
  }

  /* ------------------------------------------------------------------ *
   * 9. 主流程
   * ------------------------------------------------------------------ */

  var seq = 0;   // 请求序号，防止快速连按时旧结果覆盖新结果

  function runField(task) {
    var lang = detectLang(task.text);
    if (!lang) { UI.pill('没检测到中文或英文，已跳过', 2000); return; }
    var dst = (lang === 'zh') ? 'en' : 'zh';
    var my = ++seq;

    UI.pill('翻译中\u2026');
    // 输入框场景不需要流式渲染，整段一次替换；但同样受益于"新请求取消旧请求"
    translateText(task.text, null).then(function (r) {
      if (my !== seq) return;
      var ok = false;
      try { ok = applyToField(task, r.out); } catch (e) { ok = false; }
      UI.pill(null);
      if (!ok) {
        UI.pill('未能安全写回（内容已变化或写入被拒），译文改用卡片显示', 2600);
        var rct = null;
        try { rct = task.el.getBoundingClientRect(); } catch (e) {}
        if (rct) {
          UI.showPanel({ left: rct.left, top: rct.top, right: rct.right, bottom: rct.bottom, width: rct.width, height: rct.height }, lang, dst);
          UI.finishPanel(r.out, '原文 ' + task.text.length + ' 字符 \u00b7 ' + (r.ms / 1000).toFixed(1) + 's', r.truncated);
        }
      }
    }).catch(function (err) {
      if (my !== seq) return;
      if (err && err.name === 'AbortError') return;   // 被新请求顶掉，静默
      UI.pill(err.message, 4200);
    });
  }

  function runPanel(text, rect) {
    var lang = detectLang(text);
    if (!lang) { UI.pill('没检测到中文或英文，已跳过', 2000); return; }
    var dst = (lang === 'zh') ? 'en' : 'zh';
    var my = ++seq;

    UI.showPanel(rect, lang, dst);
    var onDelta = function (piece) {
      if (my !== seq) return;          // 旧流的增量不允许碰新卡片
      UI.streamDelta(piece);
    };
    translateText(text, onDelta).then(function (r) {
      if (my !== seq) return;
      UI.finishPanel(r.out, langLabel(lang) + ' \u2192 ' + langLabel(dst) + ' \u00b7 ' + text.length + ' 字符 \u00b7 ' + (r.ms / 1000).toFixed(1) + 's', r.truncated);
    }).catch(function (err) {
      if (my !== seq) return;
      if (err && err.name === 'AbortError') return;   // 用户关了面板或新请求顶掉，静默
      UI.errorPanel(err.message);
    });
  }

  function onHotkey(e) {
    if (e.isComposing || e.keyCode === 229) return;         // 输入法组词中，绝不干预
    var hit = false;
    for (var i = 0; i < HK.length; i++) {
      if (matchHotkey(e, HK[i])) { hit = true; break; }
    }
    if (!hit) return;

    // 焦点在我们自己的面板上时不处理
    var path = (typeof e.composedPath === 'function') ? e.composedPath() : [];
    if (UI.host && path.indexOf(UI.host) >= 0) return;
    if (UI.maskEl) return;

    var plan = decide();

    if (!plan) {
      // 没有任何可翻译目标：当作"打开设置"的兜底入口
      e.preventDefault();
      e.stopPropagation();
      openSettings();
      return;
    }

    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();

    if (plan.kind === 'field') runField(plan.task);
    else runPanel(plan.text, plan.rect);
  }

  window.addEventListener('keydown', onHotkey, true);

  // Esc 只关翻译卡片；设置面板不响应 Esc —— 输入框里的 Esc 常用于取消输入法候选，
  // 而本监听器在 capture 阶段先于输入框触发，曾导致"填参数时窗口莫名关闭"。
  // 设置面板请用右上角 ✕ 或"保存"关闭。
  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape' || UI.maskEl) return;
    if (UI.isPanelOpen()) { UI.hidePanel(); e.stopPropagation(); }
  }, true);

  document.addEventListener('mousedown', function (e) {
    if (!UI.isPanelOpen()) return;
    var path = (typeof e.composedPath === 'function') ? e.composedPath() : [];
    if (UI.host && path.indexOf(UI.host) >= 0) return;
    UI.hidePanel();
  }, true);

  window.addEventListener('resize', function () { if (UI.isPanelOpen()) UI.place(); });

  if (typeof GM_registerMenuCommand === 'function') {
    GM_registerMenuCommand('X-Translation · 设置', openSettings);
    // 一键轮换方案：本地模型 ↔ 远程大模型，不用打开设置窗口
    GM_registerMenuCommand('X-Translation · 切换方案', function () {
      var list = readProfiles();
      if (!list.length) { UI.pill('暂无方案：先在设置里「存为方案」', 3000); return; }
      // 面板开着时切换：先自动关闭，防表单旧值与新配置脱节后被「保存」覆盖回去
      if (UI.maskEl) closeSettings();
      var idx = (Number(readRaw('pfIdx')) || 0) % list.length;
      var pf = list[idx];
      writeRaw('pfIdx', (idx + 1) % list.length);
      applyProfile(pf);
      UI.pill('方案 → ' + pf.name + '（' + modelLabel() + '）', 2600);
    });
  }
})();
