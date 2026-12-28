// ==UserScript==
// @name         PageTrace - Web Memo & Cloud Capture
// @namespace    https://page-trace.pages.dev/
// @version      1.16.9
// @description  优雅捕获网页标题、网址与速记笔记，并无缝同步到 Firebase Cloud Firestore。支持快捷键与本地认证桥接。
// @author       Jing Wang
// @license      GPL-3.0
// @match        *://*/*
// @exclude      https://fanfou.com/sharer/image*
// @exclude      https://co.gocheck.cn/*
// @exclude      http://mail.xynu.edu.cn/*
// @exclude      http://127.0.0.1:3080/*
// @exclude      http://localhost:5837/*
// @grant        GM_xmlhttpRequest
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_deleteValue
// @grant        GM_listValues
// @grant        GM_addValueChangeListener
// @grant        GM_removeValueChangeListener
// @grant        GM_openInTab
// @connect      firestore.googleapis.com
// @connect      securetoken.googleapis.com
// @connect      identitytoolkit.googleapis.com
// @run-at       document-start
// ==/UserScript==

(function () {
  'use strict';

  // ==========================================
  // 1. 配置项（统一指向中心后端，用户零配置）
  // ==========================================
  // 只在这些站点的看板/授权页接收认证；普通网页仍可使用速记功能。
  const TRUSTED_APP_BASE_URLS = [
    'https://page-trace.pages.dev/',
    'https://yuzhounh.github.io/page-trace/',
    'https://page-trace-app.web.app/',
    'https://page-trace-app.firebaseapp.com/',
    'http://localhost:3000/'
  ];

  function getTrustedAppBaseUrl() {
    return TRUSTED_APP_BASE_URLS.find((baseUrl) => {
      const base = new URL(baseUrl);
      return window.location.origin === base.origin &&
        [base.pathname, `${base.pathname}index.html`, `${base.pathname}auth.html`, `${base.pathname}auth`]
          .includes(window.location.pathname);
    });
  }

  const CONFIG = {
    HOST_ID: 'pagetrace-floating-widget',
    apiKey: 'AIzaSyA91weJPSAeO58tB0cYS38-q-XpXJTbjLc',
    projectId: 'page-trace-app',
    get appBaseUrl() { return getTrustedAppBaseUrl() || TRUSTED_APP_BASE_URLS[0]; },
    get authAppUrl() { return new URL('auth.html', CONFIG.appBaseUrl).href; },
    get idToken() { return GM_getValue('pt_id_token', ''); },
    get refreshToken() { return GM_getValue('pt_refresh_token', ''); },
    get uid() { return GM_getValue('pt_uid', ''); },
    get tokenExpiry() { return GM_getValue('pt_token_expiry', 0); },
  };

  // ==========================================
  // 2. 标题清洗与剪贴板工具
  // ==========================================
  function processTitle(title) {
    const cleanedTitle = (title || '')
      .replace(/^\s*\(\d+\+?\)\s*(?=\S)/, '')
      .replace('- cnBeta.COM 移动版(WAP)', '- cnBeta')
      .replace(/\((\d+\+?)\s*封私信\s*\/\s*(\d+\+?)\s*条消息\)/g, '')
      .replace(/\((\d+\+?)\s*封私信\)/g, '')
      .trim();
    if (/(^|\.)(x\.com|twitter\.com)$/i.test(window.location.hostname)) {
      const post = cleanedTitle.match(/^(.+?) on (?:X|Twitter):\s*"([\s\S]+)"\s*\/\s*(?:X|Twitter)$/i)
        || cleanedTitle.match(/^(.+?) on (?:X|Twitter):\s*“([\s\S]+)”\s*\/\s*(?:X|Twitter)$/i);
      if (post) {
        const text = post[2].trim();
        if (text) return text;
      }
    }
    return cleanedTitle;
  }

  function getPageCapture() {
    return { title: processTitle(document.title), url: window.location.href };
  }

  function formatCaptureForCopy(capture, note = '') {
    const parts = [capture.title, capture.url];
    if (note) parts.push(`笔记: ${note}`);
    return parts.join('\n');
  }

  // 段落间保留一个空行，移除分隔线，保留代码块与表格内容。
  function formatNoteWithBlankLines(text) {
    if (!text) return '';
    let fence = null;
    return text.replace(/\r\n?/g, '\n').split('\n').filter(line => {
      const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (marker) {
        if (!fence) fence = marker[1];
        else if (marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = null;
        return true;
      }
      return fence || !/^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/.test(line);
    }).map(line => line.trimEnd()).filter(line => line.trim() !== '').join('\n\n');
  }

  function fallbackCopy(text) {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    Object.assign(textarea.style, { position: 'fixed', left: '-9999px', opacity: '0' });
    document.body.appendChild(textarea);
    textarea.select();
    try {
      return document.execCommand('copy');
    } finally {
      textarea.remove();
    }
  }

  async function copyText(text) {
    if (navigator.clipboard?.writeText && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return;
    }
    if (!fallbackCopy(text)) {
      throw new Error('浏览器拒绝了复制命令');
    }
  }

  // ==========================================
  // 3. 认证状态与 Token 自动静默刷新
  // ==========================================
  async function refreshIdTokenIfNeeded() {
    const now = Date.now();
    const expiry = Number(CONFIG.tokenExpiry) || 0;
    const currentIdToken = CONFIG.idToken;
    const refreshToken = CONFIG.refreshToken;
    const apiKey = CONFIG.apiKey;

    // 若当前 token 距到期还有 3 分钟以上，可直接使用
    if (currentIdToken && expiry > now + 3 * 60 * 1000) {
      return currentIdToken;
    }

    if (!refreshToken || !apiKey) {
      return currentIdToken || null;
    }

    // 调用 Google SecureToken REST API 静默换领新 ID Token
    return new Promise((resolve) => {
      GM_xmlhttpRequest({
        method: 'POST',
        url: `https://securetoken.googleapis.com/v1/token?key=${encodeURIComponent(apiKey)}`,
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        data: `grant_type=refresh_token&refresh_token=${encodeURIComponent(refreshToken)}`,
        onload: function (res) {
          if (res.status >= 200 && res.status < 300) {
            try {
              const data = JSON.parse(res.responseText);
              const newIdToken = data.id_token;
              const newRefreshToken = data.refresh_token;
              const expiresIn = Number(data.expires_in) || 3600;

              GM_setValue('pt_id_token', newIdToken);
              if (newRefreshToken) GM_setValue('pt_refresh_token', newRefreshToken);
              GM_setValue('pt_token_expiry', Date.now() + expiresIn * 1000);
              if (data.user_id) GM_setValue('pt_uid', data.user_id);

              resolve(newIdToken);
            } catch (e) {
              console.error('[PageTrace] 解析刷新响应失败:', e);
              resolve(currentIdToken);
            }
          } else {
            console.warn('[PageTrace] 刷新 Token 失败:', res.responseText);
            resolve(currentIdToken);
          }
        },
        onerror: function (err) {
          console.error('[PageTrace] 刷新 Token 网络错误:', err);
          resolve(currentIdToken);
        }
      });
    });
  }

  // ==========================================
  // 4. Firestore REST API 写入单条 Document
  // 路径: users/{uid}/notes/{id}
  // ==========================================
  async function saveToFirestore({ title, url, note }) {
    const apiKey = CONFIG.apiKey;
    const projectId = CONFIG.projectId;
    const uid = CONFIG.uid;

    if (!apiKey || !projectId || !uid) {
      throw new Error('尚未登录');
    }

    const token = await refreshIdTokenIfNeeded();
    if (!token) {
      throw new Error('认证凭证失效，请重新登录');
    }

    if (CONFIG.uid !== uid) throw new Error('登录账户已经改变，请重新保存');
    const pendingKey = `pagetrace_pending_save_${projectId}_${uid}_${encodeURIComponent(url.split('#')[0])}`;
    const readPending = () => typeof GM_getValue === 'function' ? GM_getValue(pendingKey, null)
      : JSON.parse(sessionStorage.getItem(pendingKey) || 'null');
    let operation = readPending();
    const content = note || '';
    if (!operation || !/^[a-f0-9]{32}$/.test(operation.id) || operation.title !== title || operation.url !== url || operation.note !== content) {
      operation = {
        id: Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join(''),
        title, url, note: content, createdAt: new Date().toISOString()
      };
      if (typeof GM_setValue === 'function') GM_setValue(pendingKey, operation);
      else sessionStorage.setItem(pendingKey, JSON.stringify(operation));
    }
    const endpoint = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/(default)/documents/users/${encodeURIComponent(uid)}/notes`;
    const apiQuery = `key=${encodeURIComponent(apiKey)}`;

    const docBody = {
      fields: {
        title: { stringValue: title },
        url: { stringValue: url },
        note: { stringValue: content },
        status: { stringValue: 'inbox' },
        createdAt: { timestampValue: operation.createdAt },
        source: { stringValue: 'userscript' }
      }
    };

    const request = (method, requestUrl, body) => new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method,
        url: requestUrl,
        timeout: 15000,
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`
        },
        ...(body ? { data: JSON.stringify(body) } : {}),
        ontimeout: function () {
          reject(new Error('网络请求超时，请检查网络并重试'));
        },
        onload: function (res) {
          if (res.status >= 200 && res.status < 300) {
            try {
              const data = JSON.parse(res.responseText);
              resolve(data);
            } catch (e) {
              resolve({});
            }
          } else {
            let errorMsg = `HTTP ${res.status}`;
            try {
              const errObj = JSON.parse(res.responseText);
              if (errObj.error?.message) errorMsg += `: ${errObj.error.message}`;
            } catch (_) {}
            reject(Object.assign(new Error(errorMsg), { status: res.status }));
          }
        },
        onerror: function (err) {
          reject(new Error('网络连接异常'));
        }
      });
    });
    let result;
    try {
      result = await request('POST', `${endpoint}?${apiQuery}&documentId=${operation.id}`, docBody);
    } catch (error) {
      if (error.status !== 409) throw error;
      if (CONFIG.uid !== uid) throw new Error('登录账户已经改变，请重新保存');
      result = await request('GET', `${endpoint}/${operation.id}?${apiQuery}`);
      const fields = result.fields || {};
      if (fields.title?.stringValue !== title || fields.url?.stringValue !== url ||
          fields.note?.stringValue !== content || fields.source?.stringValue !== 'userscript' ||
          Date.parse(fields.createdAt?.timestampValue) !== Date.parse(operation.createdAt)) {
        throw new Error('已有记录与待提交内容不同，草稿已保留，请检查后重试');
      }
    }
    if (CONFIG.uid !== uid) throw new Error('登录账户已经改变，待提交记录已保留');
    // 云端已确认的笔记独立存储，多个网页保存时不读写同一整份数组。
    // 系统版本保留原始精度；缓存失败不改变已成功的云端保存结果。
    try {
      const savedNote = {
        id: operation.id, title, url, note: content, status: 'inbox', source: 'userscript',
        createdAt: result.fields?.createdAt?.timestampValue || operation.createdAt,
        serverCreateTime: result.createTime || null,
        serverUpdateTime: result.updateTime || null
      };
      const prefix = `pagetrace_saved_v1_${projectId}_${uid}_`;
      GM_setValue(prefix + operation.id, savedNote);
      const month = new Date(savedNote.createdAt).toISOString().slice(0, 7);
      GM_setValue(`pagetrace_saved_month_v2_${projectId}_${uid}_${month}_${operation.id}`, true);
      GM_setValue(`pagetrace_saved_signal_v1_${projectId}_${uid}`, {
        id: operation.id, changedAt: Date.now()
      });
      // 不打开看板也要清理：每次手动保存后顺带清理一次，副本数不随时间增长。
      if (typeof GM_listValues === 'function') pruneSharedCopies(uid, GM_listValues());
    } catch (error) {
      console.warn('[PageTrace] 云端已保存，但共享缓存写入失败:', error);
    }
    if (readPending()?.id === operation.id) {
      if (typeof GM_deleteValue === 'function') GM_deleteValue(pendingKey);
      else sessionStorage.removeItem(pendingKey);
    }
    return result;
  }

  function sharedMonth(note, id) {
    if (note?.id !== id || note.source !== 'userscript' ||
        !['title', 'url', 'note', 'createdAt'].every(field => typeof note[field] === 'string') ||
        !Number.isFinite(Date.parse(note.createdAt))) return null;
    return new Date(note.createdAt).toISOString().slice(0, 7);
  }

  const monthIndex = /^\d{4}-(?:0[1-9]|1[0-2])_[a-f0-9]{32}$/;
  // 首屏仅补缺失索引。已索引的正文留到回复看板后分批复核。
  function indexSharedCopies(uid, keys) {
    const newlyIndexed = new Map();
    if (CONFIG.uid !== uid) return newlyIndexed;
    const prefix = `pagetrace_saved_v1_${CONFIG.projectId}_${uid}_`;
    const indexPrefix = `pagetrace_saved_month_v2_${CONFIG.projectId}_${uid}_`;
    const indexedIds = new Set(keys.filter(key => key.startsWith(indexPrefix) && monthIndex.test(key.slice(indexPrefix.length))).map(key => key.slice(-32)));
    for (const key of keys.filter(key => key.startsWith(prefix))) {
      const id = key.slice(prefix.length);
      if (indexedIds.has(id) || !/^[a-f0-9]{32}$/.test(id)) continue;
      const note = GM_getValue(key, null);
      const month = sharedMonth(note, id);
      if (!month) continue;
      const indexKey = `${indexPrefix}${month}_${id}`;
      if (GM_getValue(indexKey, null) !== null) continue;
      GM_setValue(indexKey, true);
      keys.push(indexKey);
      newlyIndexed.set(id, note);
    }
    return newlyIndexed;
  }

  // 云端已确认的副本只为看板首屏补位。只保留本月和上月（UTC）：
  // 升级后的首次保存也补齐旧副本索引，再按月份删除；不访问待提交草稿或云端笔记。
  const checkedCopies = new Map();
  function pruneSharedCopies(uid, keys, defer = false, repaired = null, changedId = null) {
    if (CONFIG.uid !== uid || typeof GM_deleteValue !== 'function') return;
    indexSharedCopies(uid, keys);
    const now = new Date();
    const cutoff = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
    const prefix = `pagetrace_saved_v1_${CONFIG.projectId}_${uid}_`;
    const indexPrefix = `pagetrace_saved_month_v2_${CONFIG.projectId}_${uid}_`;
    const bodies = new Set(keys.filter(key => key.startsWith(prefix) && /^[a-f0-9]{32}$/.test(key.slice(prefix.length))));
    const indexes = new Map();
    for (const key of keys) {
      if (!key.startsWith(indexPrefix) || !monthIndex.test(key.slice(indexPrefix.length))) continue;
      const id = key.slice(-32);
      if (!indexes.has(id)) indexes.set(id, []);
      indexes.get(id).push(key);
    }
    for (const [id, refs] of indexes) {
      if (bodies.has(prefix + id) || GM_getValue(prefix + id, null) !== null) continue;
      setTimeout(() => {
        if (CONFIG.uid !== uid || GM_listValues().includes(prefix + id)) return;
        for (const ref of refs) {
          if (GM_getValue(ref, null) === true && GM_getValue(prefix + id, null) === null && CONFIG.uid === uid)
            GM_deleteValue(ref);
        }
        checkedCopies.delete(prefix + id);
      }, 1500);
    }
    const candidates = [...bodies].filter(key => {
      const id = key.slice(prefix.length), refs = indexes.get(id) || [], checked = checkedCopies.get(key);
      return id === changedId || refs.length !== 1 || refs[0].slice(indexPrefix.length, indexPrefix.length + 7) < cutoff ||
        !checked || checked.index !== refs[0] || Date.now() - checked.at >= 86400000;
    });
    function clean(start) {
      if (CONFIG.uid !== uid) return;
      for (const key of candidates.slice(start, start + 50)) {
        const id = key.slice(prefix.length), note = GM_getValue(key, null);
        const month = sharedMonth(note, id);
        if (!month || CONFIG.uid !== uid) continue;
        const canonical = indexPrefix + month + '_' + id;
        const missing = month >= cutoff && GM_getValue(canonical, null) === null;
        if (missing) GM_setValue(canonical, true);
        if (month < cutoff) {
          if (sharedMonth(GM_getValue(key, null), id) !== month || CONFIG.uid !== uid) continue;
          GM_deleteValue(key);
          checkedCopies.delete(key);
        } else checkedCopies.set(key, { index: canonical, at: Date.now() });
        for (const index of indexes.get(id) || []) {
          if ((month < cutoff || index !== canonical) && GM_getValue(index, null) === true) GM_deleteValue(index);
        }
        if (missing && repaired) repaired(id);
      }
      if (start + 50 < candidates.length) setTimeout(() => clean(start + 50), 1500);
    }
    if (candidates.length) {
      if (defer) setTimeout(() => clean(0), 1500);
      else clean(0);
    }
  }

  // ==========================================
  // 5. Auth 桥接：接收来自 Web Auth 页面与看板的双向认证同步
  // ==========================================
  function setupAuthBridgeListener() {
    if (!getTrustedAppBaseUrl()) return;

    const nonceBytes = new Uint8Array(16);
    crypto.getRandomValues(nonceBytes);
    const nonce = Array.from(nonceBytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
    const origin = window.location.origin;
    // Tampermonkey wraps window; MessageEvent.source points to the document's actual window.
    const pageWindow = document.defaultView || window;
    let pingTimer = null;
    const base = new URL(getTrustedAppBaseUrl());
    const isDashboard = [base.pathname, `${base.pathname}index.html`].includes(window.location.pathname);
    let cacheRequest = null;
    let cacheListener = null;

    function sendSharedCache(changedId = null) {
      if (!cacheRequest) return;
      const { uid, nonce: cacheNonce, start, end } = cacheRequest;
      let records = null, keys = null;
      if (CONFIG.uid === uid && typeof GM_listValues === 'function') {
        try {
          const prefix = `pagetrace_saved_v1_${CONFIG.projectId}_${uid}_`;
          const indexPrefix = `pagetrace_saved_month_v2_${CONFIG.projectId}_${uid}_`;
          keys = GM_listValues();
          const newlyIndexed = indexSharedCopies(uid, keys);
          const indexKeys = keys.filter(key => key.startsWith(indexPrefix) && monthIndex.test(key.slice(indexPrefix.length)));
          const firstMonth = start === null ? null : new Date(start).toISOString().slice(0, 7);
          const lastMonth = end === null ? null : new Date(end - 1).toISOString().slice(0, 7);
          const candidateIds = [...new Set(indexKeys.filter(key => {
            const month = key.slice(indexPrefix.length, indexPrefix.length + 7);
            return firstMonth === null || (month >= firstMonth && month <= lastMonth);
          }).map(key => key.slice(-32)))];
          records = candidateIds.map(id => {
            const key = prefix + id;
            const record = newlyIndexed.get(id) || GM_getValue(key, null);
            return record && key === prefix + record.id && /^[a-f0-9]{32}$/.test(record.id) &&
              ['title', 'url', 'note', 'createdAt'].every(field => typeof record[field] === 'string') &&
              (start === null || (Date.parse(record.createdAt) >= start && Date.parse(record.createdAt) < end))
              ? record : null;
          }).filter(Boolean);
        } catch (error) {
          console.warn('[PageTrace] 读取共享缓存失败:', error);
        }
      }
      window.postMessage({ source: 'PAGETRACE_CACHE_RESULT', nonce: cacheNonce, uid,
        records, changedId }, origin);
      // 先回复看板再清理，看板的等待时间不受影响；本次已发出的旧副本仍由看板在内存中使用。
      if (records) {
        try { pruneSharedCopies(uid, keys, true, id => {
          if (cacheRequest?.uid === uid && CONFIG.uid === uid) sendSharedCache(id);
        }, changedId); }
        catch (error) { console.warn('[PageTrace] 清理共享缓存失败:', error); }
      }
    }

    function watchSharedCache() {
      if (cacheListener !== null && typeof GM_removeValueChangeListener === 'function') {
        GM_removeValueChangeListener(cacheListener);
      }
      cacheListener = null;
      if (cacheRequest && typeof GM_addValueChangeListener === 'function') {
        const key = `pagetrace_saved_signal_v1_${CONFIG.projectId}_${cacheRequest.uid}`;
        cacheListener = GM_addValueChangeListener(key, (_key, _old, value) => sendSharedCache(value?.id));
      }
    }
    window.addEventListener('pagehide', () => {
      cacheRequest = null;
      watchSharedCache();
    });

    window.addEventListener('message', (event) => {
      if (event.origin !== origin || event.source !== pageWindow) return;
      const data = event.data;
      if (!data || typeof data !== 'object') return;
      // 页面主动请求覆盖 document-start 的首次 Ping 早于页面监听器的情况。
      // 缓存只交给准确的可信看板路径、当前窗口及本次请求的随机 nonce。
      if (data.source === 'PAGETRACE_CACHE_REQUEST') {
        if (!isDashboard || !/^[a-f0-9]{32}$/.test(data.nonce || '') || typeof data.uid !== 'string' || !data.uid) return;
        const start = data.start ?? null, end = data.end ?? null;
        if ((start !== null || end !== null) && (!Number.isFinite(start) || !Number.isFinite(end) || start >= end)) return;
        cacheRequest = { uid: data.uid, nonce: data.nonce, start, end };
        watchSharedCache();
        sendSharedCache();
        return;
      }
      if (data.nonce !== nonce) return;

      if (data.source === 'PAGETRACE_AUTH_SUCCESS') {
        const { idToken, refreshToken, uid, expiresIn, apiKey, projectId } = data.payload || {};
        const lifetime = Number(expiresIn);
        if (typeof idToken !== 'string' || !idToken ||
            typeof refreshToken !== 'string' || !refreshToken ||
            typeof uid !== 'string' || !uid ||
            apiKey !== CONFIG.apiKey || projectId !== CONFIG.projectId ||
            !Number.isFinite(lifetime) || lifetime <= 0 || lifetime > 3600) return;

        GM_setValue('pt_id_token', idToken);
        GM_setValue('pt_refresh_token', refreshToken);
        GM_setValue('pt_token_expiry', Date.now() + lifetime * 1000);
        GM_setValue('pt_uid', uid);
        sendSharedCache();
        clearInterval(pingTimer);
        // 只确认给当前可信页面，凭据不经过 opener 或普通网页。
        window.postMessage({ source: 'PAGETRACE_AUTH_CONFIRMED', nonce }, origin);
      } else if (data.source === 'PAGETRACE_AUTH_LOGOUT') {
        GM_deleteValue('pt_id_token');
        GM_deleteValue('pt_refresh_token');
        GM_deleteValue('pt_uid');
        GM_deleteValue('pt_token_expiry');
        sendSharedCache();
        clearInterval(pingTimer);
      }
    });

    // 有界重试覆盖页面和油猴脚本加载顺序；登录后的同步仍使用此会话。
    let attempts = 0;
    function ping() {
      window.postMessage({ source: 'PAGETRACE_PING', nonce }, origin);
      if (++attempts >= 30) clearInterval(pingTimer);
    }
    pingTimer = setInterval(ping, 500);
    ping();
  }

  // ==========================================
  // 6. UI 交互组件 (Shadow DOM 防宿主污染)
  // ==========================================
  function createSvgIcon({ width, height, strokeWidth, shapes }) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const attributes = {
      width,
      height,
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': strokeWidth,
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round'
    };

    Object.entries(attributes).forEach(([name, value]) => svg.setAttribute(name, String(value)));
    shapes.forEach(({ tag, attributes: shapeAttributes }) => {
      const shape = document.createElementNS('http://www.w3.org/2000/svg', tag);
      Object.entries(shapeAttributes).forEach(([name, value]) => shape.setAttribute(name, String(value)));
      svg.appendChild(shape);
    });
    return svg;
  }

  function mount() {
    if (!document.body || document.getElementById(CONFIG.HOST_ID)) return;

    const host = document.createElement('div');
    host.id = CONFIG.HOST_ID;
    const shadow = host.attachShadow({ mode: 'closed' });

    const style = document.createElement('style');
    style.textContent = `
      :host {
        all: initial;
      }
      .pt-wrap {
        position: fixed;
        right: 28px;
        bottom: 28px;
        z-index: 2147483647;
        display: flex;
        flex-direction: column;
        align-items: flex-end;
        gap: 8px;
        pointer-events: none;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
        font-size: 13px;
        user-select: none;
        -webkit-user-select: none;
      }

      /* 展开式浮动速记卡片 */
      .pt-card {
        pointer-events: auto;
        width: 324px;
        max-height: calc(100vh - 80px);
        box-sizing: border-box;
        background: rgba(255, 255, 255, 0.95);
        border: 1px solid rgba(0, 0, 0, 0.08);
        border-radius: 14px;
        padding: 12px 14px;
        box-shadow: 0 12px 32px rgba(15, 23, 42, 0.16), 0 2px 6px rgba(15, 23, 42, 0.06);
        backdrop-filter: blur(16px) saturate(180%);
        -webkit-backdrop-filter: blur(16px) saturate(180%);
        display: none;
        flex-direction: column;
        gap: 10px;
        transform: translateY(6px) scale(0.97);
        opacity: 0;
        transition: opacity 180ms cubic-bezier(0.16, 1, 0.3, 1), transform 180ms cubic-bezier(0.16, 1, 0.3, 1);
      }
      .pt-card.active {
        display: flex;
        transform: translateY(0) scale(1);
        opacity: 1;
      }

      .pt-card-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        margin-bottom: 2px;
      }
      .pt-close-btn {
        background: none;
        border: none;
        color: #94a3b8;
        font-size: 16px;
        cursor: pointer;
        padding: 0 4px;
        line-height: 1;
        margin-left: auto;
      }
      .pt-close-btn:hover {
        color: #475569;
      }

      .pt-input-title {
        flex: 1;
        font-size: 13px;
        font-weight: 600;
        color: #0f172a;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
        text-decoration: none;
        display: block;
        padding: 0 2px;
        transition: color 150ms ease;
      }
      .pt-input-title:hover {
        color: #2563eb;
        text-decoration: underline;
      }

      .pt-input-wrap {
        width: 100%;
        border: 1px solid #cbd5e1;
        border-radius: 8px;
        background: #ffffff;
        overflow: hidden;
        transition: border-color 150ms ease, box-shadow 150ms ease;
      }
      .pt-input-wrap:focus-within {
        border-color: #3b82f6;
        box-shadow: 0 0 0 3px rgba(59, 130, 246, 0.15);
      }
      .pt-textarea {
        width: 100%;
        box-sizing: border-box;
        border: none;
        border-radius: 0;
        padding: 8px 8px;
        font-size: 13px;
        line-height: 1.5;
        resize: none;
        min-height: 75px;
        max-height: 320px;
        height: 75px;
        outline: none;
        background: #ffffff;
        color: #1e293b;
        font-family: inherit;
        word-break: break-word;
        overflow-wrap: anywhere;
        text-rendering: optimizeLegibility;
        scrollbar-width: thin;
        scrollbar-color: #cbd5e1 transparent;
        transition: none;
        display: block;
        overflow-y: hidden;
      }
      .pt-textarea::-webkit-scrollbar {
        width: 3px;
      }
      .pt-textarea::-webkit-scrollbar-track {
        background: transparent;
      }
      .pt-textarea::-webkit-scrollbar-thumb {
        background: #cbd5e1;
        border-radius: 2px;
      }
      .pt-textarea::-webkit-scrollbar-thumb:hover {
        background: #94a3b8;
      }
      .pt-textarea:focus {
        border-color: transparent;
        box-shadow: none;
      }
      .pt-send-btn {
        width: 26px;
        height: 26px;
        border-radius: 50%;
        border: none;
        background: #2563eb;
        color: #ffffff;
        display: flex;
        align-items: center;
        justify-content: center;
        cursor: pointer;
        flex: 0 0 auto;
        transition: all 150ms ease;
        padding: 0;
      }
      .pt-input-actions {
        min-height: 38px;
        padding: 4px 8px 8px;
        display: flex;
        align-items: flex-end;
        justify-content: flex-end;
        background: #ffffff;
      }
      .pt-send-btn:hover {
        background: #1d4ed8;
        transform: scale(1.05);
      }
      .pt-send-btn:active {
        transform: scale(0.95);
      }
      .pt-send-btn:disabled {
        opacity: 0.5;
        cursor: not-allowed;
      }

      /* 底部主浮动胶囊条 */
      .pt-bar {
        position: relative;
        pointer-events: auto;
        display: flex;
        align-items: center;
        gap: 8px;
      }

      /* 悬停快捷操作提示框 (Tooltip - 默认浅色模式) */
      .pt-tooltip {
        position: absolute;
        right: 56px;
        bottom: 0;
        pointer-events: none;
        padding: 10px 14px;
        border-radius: 12px;
        background: rgba(255, 255, 255, 0.96);
        color: #1e293b;
        box-shadow: 0 12px 32px rgba(15, 23, 42, 0.14), 0 2px 8px rgba(15, 23, 42, 0.05);
        backdrop-filter: blur(16px) saturate(180%);
        -webkit-backdrop-filter: blur(16px) saturate(180%);
        border: 1px solid rgba(0, 0, 0, 0.08);
        opacity: 0;
        transform: translateX(8px) scale(0.96);
        transition: opacity 180ms cubic-bezier(0.16, 1, 0.3, 1), transform 180ms cubic-bezier(0.16, 1, 0.3, 1);
        z-index: 20;
        display: flex;
        flex-direction: column;
        gap: 6px;
        white-space: nowrap;
      }
      .pt-tooltip.show {
        opacity: 1;
        transform: translateX(0) scale(1);
      }
      .pt-tip-row {
        display: flex;
        align-items: center;
        gap: 10px;
        font-size: 12px;
        line-height: 1.4;
      }
      .pt-tip-key {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 118px;
        flex-shrink: 0;
        padding: 2.5px 6px;
        font-size: 11px;
        font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "PingFang SC", "Microsoft YaHei", monospace;
        font-weight: 600;
        border-radius: 6px;
        background: #f1f5f9;
        color: #2563eb;
        border: 1px solid #cbd5e1;
        box-shadow: 0 1px 2px rgba(0, 0, 0, 0.03);
        box-sizing: border-box;
        white-space: nowrap;
      }
      .pt-tip-desc {
        color: #334155;
        font-size: 12.5px;
        font-weight: 500;
      }

      .pt-pill-btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 46px;
        height: 46px;
        padding: 0;
        border: 1px solid rgba(0, 0, 0, 0.08);
        border-radius: 50%;
        background: rgba(255, 255, 255, 0.8);
        color: #334155;
        box-shadow: 0 2px 8px rgba(0, 0, 0, 0.04);
        backdrop-filter: blur(8px) saturate(130%);
        -webkit-backdrop-filter: blur(8px) saturate(130%);
        cursor: pointer;
        opacity: 0.8;
        transition: all 220ms cubic-bezier(0.16, 1, 0.3, 1);
        outline: none;
      }
      .pt-pill-btn:hover {
        opacity: 1;
        background: rgba(255, 255, 255, 0.96);
        border-color: #3b82f6;
        color: #2563eb;
        box-shadow: 0 6px 20px rgba(37, 99, 235, 0.22);
        transform: scale(1.06);
      }
      .pt-pill-btn:active {
        transform: scale(0.95);
      }
      .pt-pill-btn.recording {
        opacity: 1;
        background: #eff6ff;
        color: #2563eb;
        border-color: #93c5fd;
        box-shadow: 0 4px 16px rgba(37, 99, 235, 0.15);
      }
      .pt-pill-btn.success {
        opacity: 1;
        border-color: #93c5fd;
        background: rgba(255, 255, 255, 0.96);
        box-shadow: 0 4px 16px rgba(37, 99, 235, 0.2);
      }
      .pt-pill-btn.warning {
        opacity: 1;
        border-color: #fcd34d;
        background: rgba(255, 255, 255, 0.96);
        box-shadow: 0 4px 16px rgba(245, 158, 11, 0.25);
      }
      .pt-pill-btn.error {
        opacity: 1;
        border-color: #fca5a5;
        background: rgba(255, 255, 255, 0.96);
        box-shadow: 0 4px 16px rgba(239, 68, 68, 0.25);
      }
      .pt-status-icon {
        display: flex;
        align-items: center;
        justify-content: center;
        width: 100%;
        height: 100%;
        opacity: 0;
        transform: scale(0.6);
        transition: opacity 180ms cubic-bezier(0.16, 1, 0.3, 1), transform 180ms cubic-bezier(0.16, 1, 0.3, 1);
        pointer-events: none;
      }
      .pt-status-icon.show {
        opacity: 1;
        transform: scale(1);
      }
      .pt-status-icon.success {
        color: #2563eb;
      }
      .pt-status-icon.warning {
        color: #f59e0b;
      }
      .pt-status-icon.error {
        color: #ef4444;
      }

      /* 暗色模式适配 */
      @media (prefers-color-scheme: dark) {
        .pt-card {
          background: rgba(30, 41, 59, 0.94);
          border-color: rgba(255, 255, 255, 0.1);
          color: #f8fafc;
        }
        .pt-close-btn {
          color: #94a3b8;
        }
        .pt-close-btn:hover {
          background: rgba(255, 255, 255, 0.1);
          color: #f8fafc;
        }
        .pt-input-title {
          background: #0f172a;
          color: #94a3b8;
          border-color: #334155;
        }
        .pt-textarea {
          background: #0f172a;
          color: #f8fafc;
        }
        .pt-input-wrap {
          background: #0f172a;
          border-color: #334155;
        }
        .pt-input-wrap:focus-within {
          border-color: #60a5fa;
        }
        .pt-input-actions {
          background: #0f172a;
        }
        .pt-textarea::-webkit-scrollbar-thumb {
          background: #334155;
        }
        .pt-textarea::-webkit-scrollbar-thumb:hover {
          background: #475569;
        }
        .pt-textarea:focus {
          border-color: #60a5fa;
        }
        .pt-pill-btn {
          background: #1e293b;
          border-color: #334155;
          color: #94a3b8;
          box-shadow: 0 4px 14px rgba(0, 0, 0, 0.35);
          opacity: 0.9;
        }
        .pt-pill-btn:hover {
          opacity: 1;
          background: #0f172a;
          border-color: rgba(96, 165, 250, 0.6);
          color: #93c5fd;
          box-shadow: 0 6px 18px rgba(0, 0, 0, 0.5);
        }
        .pt-pill-btn:active {
          background: #0f172a;
          transform: scale(0.95);
        }
        .pt-pill-btn.recording {
          opacity: 1;
          background: #0f172a;
          border-color: #3b82f6;
          color: #60a5fa;
          box-shadow: 0 4px 16px rgba(59, 130, 246, 0.25);
        }
        .pt-pill-btn.success {
          opacity: 1;
          border-color: #3b82f6;
          background: #0f172a;
          box-shadow: 0 4px 16px rgba(59, 130, 246, 0.25);
        }
        .pt-pill-btn.warning {
          opacity: 1;
          border-color: #f59e0b;
          background: #0f172a;
          box-shadow: 0 4px 16px rgba(245, 158, 11, 0.25);
        }
        .pt-pill-btn.error {
          opacity: 1;
          border-color: #ef4444;
          background: #0f172a;
          box-shadow: 0 4px 16px rgba(239, 68, 68, 0.25);
        }
        .pt-status-icon.success {
          color: #3b82f6;
        }
        .pt-status-icon.warning {
          color: #fbbf24;
        }
        .pt-status-icon.error {
          color: #f87171;
        }
        .pt-send-btn {
          background: #3b82f6;
          color: #ffffff;
        }
        .pt-send-btn:hover {
          background: #60a5fa;
        }
        .pt-tooltip {
          background: rgba(30, 41, 59, 0.95);
          border-color: rgba(255, 255, 255, 0.1);
          color: #f8fafc;
          box-shadow: 0 12px 32px rgba(0, 0, 0, 0.36);
        }
        .pt-tip-key {
          background: rgba(255, 255, 255, 0.08);
          color: #93c5fd;
          border-color: rgba(255, 255, 255, 0.15);
          box-shadow: none;
        }
        .pt-tip-desc {
          color: #e2e8f0;
        }
      }

      /* 宿主页面显式暗色模式适配 */
      .pt-wrap.dark .pt-card {
        background: rgba(30, 41, 59, 0.94);
        border-color: rgba(255, 255, 255, 0.1);
        color: #f8fafc;
      }
      .pt-wrap.dark .pt-close-btn {
        color: #94a3b8;
      }
      .pt-wrap.dark .pt-close-btn:hover {
        background: rgba(255, 255, 255, 0.1);
        color: #f8fafc;
      }
      .pt-wrap.dark .pt-input-title {
        background: #0f172a;
        color: #94a3b8;
        border-color: #334155;
      }
      .pt-wrap.dark .pt-textarea {
        background: #0f172a;
        color: #f8fafc;
      }
      .pt-wrap.dark .pt-input-wrap {
        background: #0f172a;
        border-color: #334155;
      }
      .pt-wrap.dark .pt-input-wrap:focus-within {
        border-color: #60a5fa;
      }
      .pt-wrap.dark .pt-input-actions {
        background: #0f172a;
      }
      .pt-wrap.dark .pt-textarea::-webkit-scrollbar-thumb {
        background: #334155;
      }
      .pt-wrap.dark .pt-textarea::-webkit-scrollbar-thumb:hover {
        background: #475569;
      }
      .pt-wrap.dark .pt-textarea:focus {
        border-color: #60a5fa;
      }
      .pt-wrap.dark .pt-pill-btn {
        background: #1e293b;
        border-color: #334155;
        color: #94a3b8;
        box-shadow: 0 4px 14px rgba(0, 0, 0, 0.35);
        opacity: 0.9;
      }
      .pt-wrap.dark .pt-pill-btn:hover {
        opacity: 1;
        background: #0f172a;
        border-color: rgba(96, 165, 250, 0.6);
        color: #93c5fd;
        box-shadow: 0 6px 18px rgba(0, 0, 0, 0.5);
      }
      .pt-wrap.dark .pt-pill-btn:active {
        background: #0f172a;
        transform: scale(0.95);
      }
      .pt-wrap.dark .pt-pill-btn.recording {
        opacity: 1;
        background: #0f172a;
        border-color: #3b82f6;
        color: #60a5fa;
        box-shadow: 0 4px 16px rgba(59, 130, 246, 0.25);
      }
      .pt-wrap.dark .pt-pill-btn.success {
        opacity: 1;
        border-color: #3b82f6;
        background: #0f172a;
        box-shadow: 0 4px 16px rgba(59, 130, 246, 0.25);
      }
      .pt-wrap.dark .pt-pill-btn.warning {
        opacity: 1;
        border-color: #f59e0b;
        background: #0f172a;
        box-shadow: 0 4px 16px rgba(245, 158, 11, 0.25);
      }
      .pt-wrap.dark .pt-pill-btn.error {
        opacity: 1;
        border-color: #ef4444;
        background: #0f172a;
        box-shadow: 0 4px 16px rgba(239, 68, 68, 0.25);
      }
      .pt-wrap.dark .pt-status-icon.success {
        color: #3b82f6;
      }
      .pt-wrap.dark .pt-status-icon.warning {
        color: #fbbf24;
      }
      .pt-wrap.dark .pt-status-icon.error {
        color: #f87171;
      }
      .pt-wrap.dark .pt-send-btn {
        background: #3b82f6;
        color: #ffffff;
      }
      .pt-wrap.dark .pt-send-btn:hover {
        background: #60a5fa;
      }
      .pt-wrap.dark .pt-tooltip {
        background: rgba(30, 41, 59, 0.95);
        border-color: rgba(255, 255, 255, 0.1);
        color: #f8fafc;
        box-shadow: 0 12px 32px rgba(0, 0, 0, 0.36);
      }
      .pt-wrap.dark .pt-tip-key {
        background: rgba(255, 255, 255, 0.08);
        color: #93c5fd;
        border-color: rgba(255, 255, 255, 0.15);
        box-shadow: none;
      }
      .pt-wrap.dark .pt-tip-desc {
        color: #e2e8f0;
      }
    `;

    const wrap = document.createElement('div');
    wrap.className = 'pt-wrap';

    // 1. 卡片
    const card = document.createElement('div');
    card.className = 'pt-card';

    const cardHeader = document.createElement('div');
    cardHeader.className = 'pt-card-header';

    const titlePreview = document.createElement('a');
    titlePreview.className = 'pt-input-title';
    titlePreview.href = window.location.href;
    titlePreview.target = '_blank';
    titlePreview.rel = 'noopener noreferrer';
    titlePreview.title = document.title;
    titlePreview.textContent = getPageCapture().title;

    const closeBtn = document.createElement('button');
    closeBtn.className = 'pt-close-btn';
    closeBtn.textContent = '×';
    closeBtn.title = '收起 (Esc)';
    cardHeader.append(titlePreview, closeBtn);

    const inputWrap = document.createElement('div');
    inputWrap.className = 'pt-input-wrap';

    const textarea = document.createElement('textarea');
    textarea.className = 'pt-textarea';
    textarea.placeholder = '输入随手笔记 / 摘要 / 标签...\n支持 Markdown；行内公式 $x^2$，独立公式 $$x^2$$';
    textarea.rows = 3;

    const saveBtn = document.createElement('button');
    saveBtn.className = 'pt-send-btn';
    saveBtn.type = 'button';
    saveBtn.title = '保存 (Shift+Enter / Ctrl+Enter)';
    saveBtn.appendChild(createSvgIcon({
      width: 15,
      height: 15,
      strokeWidth: 2.5,
      shapes: [{ tag: 'path', attributes: { d: 'M12 19V5M5 12l7-7 7 7' } }]
    }));

    const inputActions = document.createElement('div');
    inputActions.className = 'pt-input-actions';
    inputActions.appendChild(saveBtn);

    inputWrap.append(textarea, inputActions);
    card.append(cardHeader, inputWrap);

    // 2. 底部浮动按钮 + 提示框
    const bar = document.createElement('div');
    bar.className = 'pt-bar';

    const tooltip = document.createElement('div');
    tooltip.className = 'pt-tooltip';
    tooltip.setAttribute('role', 'tooltip');
    [
      ['鼠标左键', '快速复制 Title + URL 到剪贴板'],
      ['鼠标右键', '直接保存 Title + URL 至云端'],
      ['Ctrl + 左键', '在前台新标签页打开云端看板'],
      ['Ctrl + 右键', '展开速记卡片并备注'],
      ['Ctrl + Shift + H', '隐藏浮动按钮']
    ].forEach(([keyText, descriptionText]) => {
      const row = document.createElement('div');
      row.className = 'pt-tip-row';
      const key = document.createElement('span');
      key.className = 'pt-tip-key';
      key.textContent = keyText;
      const description = document.createElement('span');
      description.className = 'pt-tip-desc';
      description.textContent = descriptionText;
      row.append(key, description);
      tooltip.appendChild(row);
    });

    const mainBtn = document.createElement('button');
    mainBtn.className = 'pt-pill-btn';
    mainBtn.type = 'button';
    mainBtn.setAttribute('aria-label', 'PageTrace 速记浮动按钮');

    const statusIcon = document.createElement('span');
    statusIcon.className = 'pt-status-icon';
    mainBtn.appendChild(statusIcon);

    bar.append(tooltip, mainBtn);
    wrap.append(card, bar);
    shadow.append(style, wrap);
    document.body.appendChild(host);

    const SVG_ICONS = {
      success: { width: 22, height: 22, strokeWidth: 2.8, shapes: [{ tag: 'polyline', attributes: { points: '20 6 9 17 4 12' } }] },
      warning: { width: 20, height: 20, strokeWidth: 3, shapes: [
        { tag: 'line', attributes: { x1: 12, y1: 4, x2: 12, y2: 14 } },
        { tag: 'line', attributes: { x1: 12, y1: 19, x2: 12.01, y2: 19 } }
      ] },
      error: { width: 20, height: 20, strokeWidth: 3, shapes: [
        { tag: 'line', attributes: { x1: 18, y1: 6, x2: 6, y2: 18 } },
        { tag: 'line', attributes: { x1: 6, y1: 6, x2: 18, y2: 18 } }
      ] }
    };

    let statusTimer;
    function showButtonStatus(type, duration = 1800) {
      clearTimeout(statusTimer);
      statusIcon.replaceChildren();
      if (SVG_ICONS[type]) statusIcon.appendChild(createSvgIcon(SVG_ICONS[type]));
      statusIcon.className = `pt-status-icon ${type} show`;
      mainBtn.className = `pt-pill-btn ${type}`;
      statusTimer = setTimeout(() => {
        statusIcon.className = 'pt-status-icon';
        statusIcon.replaceChildren();
        mainBtn.className = 'pt-pill-btn' + (card.classList.contains('active') ? ' recording' : '');
      }, duration);
    }

    function openLoginPopup() {
      window.open(CONFIG.authAppUrl, '_blank', 'width=480,height=620,noopener,noreferrer');
    }

    function autoResizeTextarea(el, minH = 75, maxH = 320) {
      if (!el) return;
      const currentScrollTop = el.scrollTop;
      const isAtBottom = (el.scrollHeight - el.scrollTop - el.clientHeight) <= 5;
      el.style.height = 'auto';
      const borderOffset = (el.offsetHeight - el.clientHeight) || 2;
      const targetH = el.scrollHeight + borderOffset;
      const finalH = Math.min(Math.max(targetH, minH), maxH);
      el.style.height = finalH + 'px';
      el.style.overflowY = targetH > maxH ? 'auto' : 'hidden';
      if (targetH > maxH) {
        if (isAtBottom) {
          el.scrollTop = el.scrollHeight;
        } else {
          el.scrollTop = currentScrollTop;
        }
      }
    }

    let tooltipTimer = null;
    function startTooltipTimer() {
      clearTimeout(tooltipTimer);
      if (card.classList.contains('active')) return;
      tooltipTimer = setTimeout(() => {
        if (!card.classList.contains('active')) {
          tooltip.classList.add('show');
        }
      }, 1800);
    }

    function hideTooltip() {
      clearTimeout(tooltipTimer);
      tooltip.classList.remove('show');
    }

    function getDraftStorageKey() {
      const uid = CONFIG.uid || 'anon';
      const cleanUrl = window.location.href.split('#')[0];
      return `pagetrace_draft_${uid}_${encodeURIComponent(cleanUrl)}`;
    }

    function saveDraft(content) {
      try {
        const key = getDraftStorageKey();
        if (content && content.trim()) {
          if (typeof GM_setValue === 'function') {
            GM_setValue(key, content);
          } else {
            sessionStorage.setItem(key, content);
          }
        } else {
          clearDraft();
        }
      } catch (e) {
        console.warn('[PageTrace] 保存草稿异常:', e);
      }
    }

    function loadDraft() {
      try {
        const key = getDraftStorageKey();
        if (typeof GM_getValue === 'function') {
          return GM_getValue(key, '') || '';
        }
        return sessionStorage.getItem(key) || '';
      } catch (e) {
        return '';
      }
    }

    function clearDraft() {
      try {
        const key = getDraftStorageKey();
        if (typeof GM_deleteValue === 'function') {
          GM_deleteValue(key);
        } else {
          sessionStorage.removeItem(key);
        }
      } catch (e) {}
    }

    function restoreDraftIfPresent() {
      const draft = loadDraft();
      if (draft && !textarea.value) {
        textarea.value = draft;
        autoResizeTextarea(textarea, 75, 320);
      }
    }

    function toggleCard(show) {
      const isCurrentlyOpen = card.classList.contains('active');
      const targetState = show !== undefined ? show : !isCurrentlyOpen;
      hideTooltip();
      if (targetState) {
        titlePreview.textContent = getPageCapture().title;
        titlePreview.href = window.location.href;
        titlePreview.title = document.title;
        restoreDraftIfPresent();
        card.classList.add('active');
        mainBtn.classList.add('recording');
        autoResizeTextarea(textarea, 75, 320);
        setTimeout(() => {
          textarea.focus();
          autoResizeTextarea(textarea, 75, 320);
        }, 60);
      } else {
        card.classList.remove('active');
        mainBtn.classList.remove('recording');
      }
    }

    async function submitNote() {
      const rawNote = textarea.value.trim();
      const note = formatNoteWithBlankLines(rawNote);

      if (!CONFIG.uid || !CONFIG.apiKey || !CONFIG.projectId) {
        showButtonStatus('warning');
        openLoginPopup();
        return;
      }

      saveBtn.disabled = true;
      saveBtn.style.opacity = '0.5';

      try {
        const capture = getPageCapture();
        await saveToFirestore({ ...capture, note });
        clearDraft();
        const copyPayload = formatCaptureForCopy(capture, note);
        copyText(copyPayload).catch(() => {});

        showButtonStatus('success');
        textarea.value = '';
        autoResizeTextarea(textarea, 75, 320);
        toggleCard(false);
      } catch (err) {
        console.error('[PageTrace] 保存失败:', err);
        titlePreview.textContent = err.message;
        saveDraft(textarea.value);
        showButtonStatus('error');
      } finally {
        saveBtn.disabled = false;
        saveBtn.style.opacity = '1';
      }
    }

    async function handleCopyOnly() {
      const rawNote = textarea.value.trim();
      const note = formatNoteWithBlankLines(rawNote);
      try {
        const text = formatCaptureForCopy(getPageCapture(), note);
        await copyText(text);
        showButtonStatus('success');
        if (textarea.value) {
          clearDraft();
          textarea.value = '';
          autoResizeTextarea(textarea, 75, 320);
        }
        toggleCard(false);
      } catch (e) {
        console.error('[PageTrace] 复制失败:', e);
        titlePreview.textContent = e.message;
        showButtonStatus('error');
      }
    }

    async function handleDirectSave() {

      if (!CONFIG.uid || !CONFIG.apiKey || !CONFIG.projectId) {
        showButtonStatus('warning');
        openLoginPopup();
        return;
      }

      try {
        const capture = getPageCapture();
        await saveToFirestore({ ...capture, note: '' });
        const copyPayload = formatCaptureForCopy(capture);
        copyText(copyPayload).catch(() => {});
        showButtonStatus('success');
      } catch (err) {
        console.error('[PageTrace] 保存失败:', err);
        toggleCard(true);
        titlePreview.textContent = err.message;
        showButtonStatus('error');
      }
    }

    // 鼠标悬停提示框事件（悬停 1.8 秒后显示）
    mainBtn.addEventListener('mouseenter', startTooltipTimer);
    mainBtn.addEventListener('mouseleave', hideTooltip);

    // 主按钮点击事件：
    // 鼠标左键：快速复制当前网页标题与网址 (Title + URL) 到剪贴板
    // Ctrl + 左键：在前台新标签页中打开云端速记看板
    mainBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      hideTooltip();

      if (e.ctrlKey || e.metaKey) {
        if (typeof GM_openInTab === 'function') {
          GM_openInTab(CONFIG.appBaseUrl, { active: true, insert: true, setParent: true });
        } else {
          window.open(CONFIG.appBaseUrl, '_blank', 'noopener,noreferrer');
        }
        return;
      }

      handleCopyOnly();
    });

    // 主按钮右键事件：
    // 鼠标右键：直接保存当前网页标题与网址 (Title + URL) 至云端
    // Ctrl + 右键：展开速记卡片，可输入备注并保存同步至云端
    mainBtn.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
      hideTooltip();

      if (e.ctrlKey || e.metaKey) {
        toggleCard();
        return;
      }

      handleDirectSave();
    });

    // 全局快捷键 Ctrl + Shift + H：隐藏/恢复浮动按钮
    const onGlobalKeyDown = (e) => {
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === 'H' || e.key === 'h' || e.code === 'KeyH') && !e.altKey) {
        const target = (e.composedPath && e.composedPath()[0]) || e.target;
        const targetTag = target?.tagName?.toLowerCase();
        const isEditing = target?.isContentEditable || target?.closest?.('[contenteditable="true"]') || targetTag === 'input' || targetTag === 'textarea' || targetTag === 'select';
        if (isEditing) return;

        if (!host.isConnected) {
          window.removeEventListener('keydown', onGlobalKeyDown);
          return;
        }

        e.preventDefault();
        if (wrap.style.display === 'none') {
          wrap.style.display = '';
        } else {
          wrap.style.display = 'none';
          toggleCard(false);
          hideTooltip();
        }
      }
    };
    window.addEventListener('keydown', onGlobalKeyDown);

    closeBtn.addEventListener('click', () => toggleCard(false));
    saveBtn.addEventListener('click', submitNote);

    function onNoteInput() {
      saveDraft(textarea.value);
      autoResizeTextarea(textarea, 75, 320);
    }
    function onNoteKeyDown(e) {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Enter' && (e.shiftKey || e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        submitNote();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        toggleCard(false);
      }
    }
    textarea.addEventListener('input', onNoteInput);
    textarea.addEventListener('keydown', onNoteKeyDown);

    // Shadow DOM isolates styles, but composed editing events still reach the
    // host page with target=host. Guard before document capture handlers run;
    // leave native clipboard/editing defaults intact and run our local handlers.
    const editorEventTypes = ['keydown', 'keypress', 'keyup', 'paste', 'copy', 'cut',
      'beforeinput', 'input', 'compositionstart', 'compositionupdate', 'compositionend'];
    const isolateEditorEvent = (e) => {
      if (!host.isConnected) {
        editorEventTypes.forEach(type => window.removeEventListener(type, isolateEditorEvent, true));
        return;
      }
      if (e.target !== host || shadow.activeElement !== textarea || !card.classList.contains('active')) return;
      if (e.type === 'keydown') onNoteKeyDown(e);
      else if (e.type === 'input') onNoteInput();
      e.stopImmediatePropagation();
    };
    editorEventTypes.forEach(type => window.addEventListener(type, isolateEditorEvent, true));

    // 主题深浅色自适应与同步
    function updateTheme() {
      const prefersDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
      const htmlEl = document.documentElement;
      const bodyEl = document.body;
      const htmlTheme = htmlEl ? htmlEl.getAttribute('data-theme') : null;
      const bodyTheme = bodyEl ? bodyEl.getAttribute('data-theme') : null;
      const hasDarkClass = (htmlEl && htmlEl.classList.contains('dark')) || (bodyEl && bodyEl.classList.contains('dark'));
      const isExplicitDark = htmlTheme === 'dark' || bodyTheme === 'dark' || hasDarkClass;
      const isExplicitLight = htmlTheme === 'light' || bodyTheme === 'light';

      if (isExplicitDark || (!isExplicitLight && prefersDark)) {
        wrap.classList.add('dark');
      } else {
        wrap.classList.remove('dark');
      }
    }

    updateTheme();

    if (window.matchMedia) {
      window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', updateTheme);
    }

    if (window.MutationObserver) {
      const themeObserver = new MutationObserver(() => {
        if (!host.isConnected) {
          themeObserver.disconnect();
          return;
        }
        updateTheme();
      });
      if (document.documentElement) {
        themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'class'] });
      }
      if (document.body) {
        themeObserver.observe(document.body, { attributes: true, attributeFilter: ['data-theme', 'class'] });
      }
    }

    const onThemeMessage = (event) => {
      if (!host.isConnected) {
        window.removeEventListener('message', onThemeMessage);
        return;
      }
      if (event.data && event.data.source === 'PAGETRACE_THEME_CHANGE') {
        if (event.data.theme === 'dark') {
          wrap.classList.add('dark');
        } else if (event.data.theme === 'light') {
          wrap.classList.remove('dark');
        } else {
          updateTheme();
        }
      }
    };
    window.addEventListener('message', onThemeMessage);
  }



  setupAuthBridgeListener();
  
  function initMount() {
    mount();
    // 监听 DOM 树变动：防止 SPA (如 Google AI Studio) 在路由切换或组件销毁时误删宿主节点
    if (window.MutationObserver) {
      const observer = new MutationObserver(() => {
        if (!document.hidden && !document.getElementById(CONFIG.HOST_ID)) {
          mount();
        }
      });
      observer.observe(document.documentElement || document.body, {
        childList: true,
        subtree: false
      });
    }
    // 兜底定时检查：后台标签页不需要界面，隐藏时跳过，重新可见时立即补查一次
    const ensureMounted = () => {
      if (document.hidden) return;
      if (!document.getElementById(CONFIG.HOST_ID)) {
        mount();
      }
    };
    let mountTimer = null;
    const syncMountTimer = () => {
      if (mountTimer !== null) clearInterval(mountTimer);
      mountTimer = null;
      if (document.hidden) return;
      ensureMounted();
      mountTimer = setInterval(ensureMounted, 2000);
    };
    document.addEventListener('visibilitychange', syncMountTimer);
    window.addEventListener('pagehide', () => { if (mountTimer !== null) clearInterval(mountTimer); mountTimer = null; });
    window.addEventListener('pageshow', syncMountTimer);
    syncMountTimer();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initMount, { once: true });
  } else {
    initMount();
  }
})();
