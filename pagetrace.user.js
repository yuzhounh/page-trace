// ==UserScript==
// @name         PageTrace - Web Memo & Cloud Capture
// @namespace    https://page-trace.pages.dev/
// @version      1.17.1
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
      'aria-hidden': 'true',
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

  let syncCorner = () => {};

  function cornerLayout(host, lastGap) {
    if (innerWidth < 769 || !document.elementsFromPoint) return;
    const domain = location.hostname.replace(/^www\./, '');
    const isX = domain === 'x.com';
    const isZhihu = domain === 'zhihu.com';
    if (isX && /\/photo\/\d+\/?$/.test(location.pathname)) return;

    // 只在视口右下角取样。跳过自有 Shadow DOM，不能穿透原站弹窗。
    const viewport = document.compatMode === 'BackCompat' ? document.body : document.documentElement;
    const width = viewport.clientWidth;
    const height = viewport.clientHeight;
    const hit = (x, y) => document.elementsFromPoint(x, y).find(el => el !== host);
    const control = 'button, a[href], [role="button"]';
    const drawer = '[data-testid="chat-drawer-main"]';
    const candidate = isX ? control + ', ' + drawer : control;
    const seen = new Set();
    function sample(x, y, maxRight = 64) {
      const el = hit(x, y)?.closest(candidate);
      if (!el || seen.has(el)) return;
      seen.add(el);
      const r = el.getBoundingClientRect();
      if (r.width < 40 || r.width > 72 || Math.abs(r.width - r.height) > 1 ||
          r.right > width + 1 || r.bottom > height + 1 || width - r.right > maxRight) return;
      if (el.closest('dialog,[role="dialog"],[aria-modal="true"],[aria-hidden="true"],[inert],video,[data-ad-slot],.video-js,.html5-video-player')) return;
      const label = el.getAttribute('aria-label') || el.title || '';
      if (/close|dismiss|advert|sponsor|mute|playback|关闭|广告|静音|播放/i.test(label)) return;
      // X 的嵌入式 Chat 只暴露外框，内部图标不在当前文档中。
      const embedded = isX && el.matches(drawer) && !!el.querySelector('[data-testid="xchatEmbedDrawer"]');
      const icon = el.querySelector('svg,img,i');
      if ((!icon && !embedded) || (!isX && !isZhihu && (el.innerText || '').trim())) return;
      let fixed = false;
      for (let node = el; node; node = node.parentElement) {
        const css = getComputedStyle(node);
        if (css.visibility !== 'visible' || Number(css.opacity) < .1) return;
        if (css.position === 'fixed') {
          if (!isX && !isZhihu && (node.offsetWidth > 180 || node.offsetHeight > 400 ||
              node.querySelector('video,iframe'))) return;
          fixed = true;
          break;
        }
      }
      if (!fixed) return;
      // 旧版 X 的背景和阴影画在等大的内层元素上。
      const face = el.firstElementChild;
      const style = face?.tagName === 'DIV' && Math.abs(face.offsetWidth - r.width) < 1 &&
        Math.abs(face.offsetHeight - r.height) < 1 && getComputedStyle(face).backgroundColor !== 'rgba(0, 0, 0, 0)'
        ? getComputedStyle(face) : getComputedStyle(el);
      if (!isX && !isZhihu && (style.backgroundColor === 'rgba(0, 0, 0, 0)' || !parseFloat(style.borderRadius))) return;
      return { el, r, label, style, icon, embedded };
    }

    let base;
    for (const dy of [26, 52, 78]) {
      for (const dx of [26, 52, 78]) {
        const item = sample(width - dx, height - dy);
        if (!item || height - item.r.bottom > 52) continue;
        if (isX && !item.el.matches(drawer) && !/^(chat|聊天|私信|チャット)$/i.test(item.label)) continue;
        if (isZhihu && !/看山|kanshan/i.test(item.label) && !item.el.closest('.CornerButtons')) continue;
        if (isZhihu && /回到顶部|back to top/i.test(item.label)) continue;
        if (!base || item.r.bottom > base.r.bottom ||
            (item.r.bottom === base.r.bottom && item.r.right > base.r.right)) base = item;
      }
    }
    if (!base) return;
    // 在边缘外 36px 取样，覆盖 4–32px 净空。只将同尺寸、同行或同列的按钮配对。
    seen.clear();
    const anchor = base.r;
    const matches = (item, axis) => item && Math.abs(item.r.width - anchor.width) <= 1 &&
      Math.abs(item.r.height - anchor.height) <= 1 && Math.abs(item.r[axis] - anchor[axis]) <= 1;
    let gap = isX || isZhihu ? lastGap ?? (isZhihu ? 16 : 12) : 12;
    const sibling = !isX && !isZhihu && sample(anchor.left - 36, anchor.top + anchor.height / 2, 168);
    if (matches(sibling, 'top')) {
      // 同行从左端继续排列，避免覆盖已有按钮。
      gap = anchor.left - sibling.r.right;
      if (gap < 4 || gap > 32) return;
      base = sibling;
    } else {
      const above = sample(anchor.left + anchor.width / 2, anchor.top - 36);
      if (matches(above, 'left')) {
        const space = anchor.top - above.r.bottom;
        if (space >= 4 && space <= 32) {
          gap = space;
          if (base.embedded && /grok/i.test(above.label)) {
            base.style = above.style;
            base.icon = above.icon;
          }
        }
      }
    }
    const { r, style, icon } = base;
    const left = r.left - gap - r.width;
    for (const fx of [.15, .5, .85]) {
      for (const fy of [.15, .5, .85]) {
        const target = hit(left + r.width * fx, r.top + r.height * fy);
        const obstacle = target?.closest(control + ',input,textarea,select,iframe,video,[contenteditable="true"]');
        if (!obstacle) continue;
        if (!isX) return;
        // X 侧栏随正文滚动，不能因链接或 sticky 区域的关闭按钮而回退到 Chat 上。
        for (let node = obstacle; node; node = node.parentElement) {
          if (getComputedStyle(node).position === 'fixed') return;
        }
      }
    }
    const iconSize = Math.round(icon?.getBoundingClientRect().width ?? 0);
    const values = {
      right: 'max(' + (width - r.left + gap) + 'px, env(safe-area-inset-right, 0px))',
      bottom: 'max(' + (height - r.bottom) + 'px, env(safe-area-inset-bottom, 0px))',
      'native-size': r.width + 'px',
      'native-radius': style.borderRadius,
      'native-shadow': style.boxShadow,
      'native-border': style.border,
      'native-color': style.color
    };
    if (style.backgroundColor !== 'rgba(0, 0, 0, 0)') values['native-bg'] = style.backgroundColor;
    if (iconSize >= 16 && iconSize <= r.width * .7) values['native-icon'] = iconSize + 'px';
    return { gap, values };
  }

  function mount() {
    if (!document.body || document.getElementById(CONFIG.HOST_ID)) return;

    const host = document.createElement('div');
    host.id = CONFIG.HOST_ID;
    const shadow = host.attachShadow({ mode: 'closed' });

    const style = document.createElement('style');
    style.textContent = `
      :host { all: initial; direction: ltr; }
      .pt-wrap {
        --edge: 28px;
        --button-size: 46px;
        --button-space: calc(var(--button-size) + 10px);
        --right: max(var(--edge), env(safe-area-inset-right, 0px));
        --bottom: max(var(--edge), env(safe-area-inset-bottom, 0px));
        --space-x: calc(100vw - var(--right) - max(12px, env(safe-area-inset-left, 0px)));
        --space-y: calc(100vh - var(--bottom) - max(12px, env(safe-area-inset-top, 0px)));
        --paper: #fff;
        --ink: #172235;
        --muted: #53647a;
        --line: #dce3ec;
        --field: #fff;
        --soft: #f3f6fa;
        --accent: #205cc5;
        --tint: #edf4ff;
        --ring: #578de2;
        --shadow: 0 8px 30px #0f172a21, 0 2px 6px #0f172a0d;
        --warning: #ad6000;
        --error: #c72e37;
        position: fixed;
        right: var(--right);
        bottom: var(--bottom);
        z-index: 2147483647;
        display: flex;
        flex-direction: column;
        align-items: flex-end;
        gap: 10px;
        color-scheme: light;
        color: var(--ink);
        pointer-events: none;
        font: 13px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif;
        user-select: none;
        -webkit-user-select: none;
      }
      @media (min-width: 769px) {
        .pt-wrap { --button-size: var(--native-size, 56px); }
        .pt-wrap .pt-pill-btn > svg { width: var(--native-icon, 24px); height: var(--native-icon, 24px); }
      }
      .pt-wrap.dark {
        color-scheme: dark;
        --paper: #1e293b;
        --ink: #f1f5f9;
        --muted: #b1bfd2;
        --line: #405068;
        --field: #131e30;
        --soft: #2b394e;
        --accent: #9ac4ff;
        --tint: #233d63;
        --ring: #72a6f4;
        --shadow: 0 10px 32px #0005, 0 2px 6px #0002;
        --warning: #fbbf55;
        --error: #ff9098;
      }
      @supports (height: 100dvh) {
        .pt-wrap { --space-y: calc(100dvh - var(--bottom) - max(12px, env(safe-area-inset-top, 0px))); }
      }
      .pt-wrap * { box-sizing: border-box; }
      .pt-wrap button {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        flex: none;
        border: 0;
        padding: 0;
        font: inherit;
        cursor: pointer;
        transition: opacity .15s, color .15s, background-color .15s, border-color .15s, box-shadow .15s;
      }
      .pt-wrap :is(button, a):focus-visible {
        outline: 2px solid var(--ring);
        outline-offset: 2px;
      }
      .pt-card, .pt-tooltip {
        background: var(--paper);
        border: 1px solid var(--line);
        border-radius: 14px;
        box-shadow: var(--shadow);
        overscroll-behavior: contain;
        scrollbar-width: thin;
      }

      /* 速记卡片与悬浮球共用右边界，短视口优先保留保存操作。 */
      .pt-card {
        display: none;
        flex-direction: column;
        gap: 10px;
        pointer-events: auto;
        width: min(348px, var(--space-x));
        max-height: calc(var(--space-y) - var(--button-space));
        padding: 12px;
        overflow-y: auto;
      }
      .pt-card.active { display: flex; }
      .pt-card-header {
        display: flex;
        align-items: center;
        gap: 10px;
        flex: none;
        padding-left: 3px;
      }
      .pt-input-title {
        flex: 1;
        min-width: 0;
        color: var(--ink);
        font-size: 14px;
        font-weight: 600;
        text-decoration: none;
      }
      .pt-page-title, .pt-source {
        display: block;
        overflow: hidden;
        white-space: nowrap;
        text-overflow: ellipsis;
      }
      .pt-source {
        color: var(--muted);
        font-size: 12px;
        font-weight: 400;
        margin-top: 1px;
      }
      .pt-input-title:hover { color: var(--accent); text-decoration: underline; }
      .pt-close-btn {
        width: 32px;
        height: 32px;
        border-radius: 8px;
        color: var(--muted);
        background: transparent;
      }
      .pt-close-btn:hover { color: var(--ink); background: var(--soft); }
      .pt-input-wrap {
        display: flex;
        flex-direction: column;
        min-height: 132px;
        border: 1px solid var(--line);
        border-radius: 10px;
        background: var(--field);
      }
      .pt-input-wrap:focus-within {
        border-color: var(--ring);
        box-shadow: 0 0 0 3px var(--tint);
      }
      .pt-textarea {
        display: block;
        width: 100%;
        min-height: 75px;
        max-height: 320px;
        height: 75px;
        border: 0;
        padding: 10px 11px;
        font: inherit;
        font-size: 14px;
        line-height: 1.55;
        resize: none;
        outline: none;
        background: transparent;
        color: var(--ink);
        user-select: text;
        -webkit-user-select: text;
        overflow-wrap: anywhere;
        scrollbar-width: thin;
        overflow-y: auto;
      }
      .pt-textarea::placeholder { color: var(--muted); opacity: 1; }
      .pt-input-actions {
        flex: none;
        padding: 7px 8px 7px 11px;
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 8px;
        border-top: 1px solid var(--line);
      }
      .pt-save-hint { font-size: 12px; color: var(--muted); }
      .pt-wrap .pt-send-btn {
        min-height: 32px;
        margin-left: auto;
        padding: 5px 13px;
        gap: 5px;
        border-radius: 8px;
        background: #2563eb;
        color: #fff;
        font-weight: 600;
      }
      .pt-send-btn:hover:not(:disabled) { background: #1d4ed8; }
      .pt-send-btn:disabled { cursor: wait; }

      /* 快捷操作只在悬浮球旁显示，不拦截下层网页。 */
      .pt-bar { position: relative; pointer-events: auto; display: flex; }
      .pt-tooltip {
        position: absolute;
        right: var(--button-space);
        bottom: 0;
        width: max-content;
        max-width: calc(var(--space-x) - var(--button-space));
        max-height: var(--space-y);
        overflow-y: auto;
        pointer-events: none;
        padding: 12px 14px;
        border-radius: 12px;
        display: grid;
        grid-template-columns: auto minmax(0, 1fr);
        align-items: center;
        gap: 7px 14px;
        visibility: hidden;
        opacity: 0;
        transition: opacity .14s;
      }
      .pt-tooltip.show { visibility: visible; opacity: 1; }
      .pt-tip-row { display: contents; }
      .pt-tip-key {
        border: 1px solid var(--line);
        border-radius: 5px;
        background: var(--soft);
        color: var(--muted);
        padding: 2px 6px;
        font: inherit;
        font-size: 12px;
        font-weight: 500;
        text-align: center;
      }
      .pt-tip-desc { overflow-wrap: anywhere; }
      .pt-tip-row:last-child .pt-tip-desc { color: var(--muted); }

      .pt-wrap .pt-pill-btn {
        width: var(--button-size);
        height: var(--button-size);
        border: var(--native-border, 1px solid var(--line));
        border-radius: var(--native-radius, 50%);
        background: var(--native-bg, var(--paper));
        color: var(--native-color, var(--muted));
        box-shadow: var(--native-shadow, 0 2px 9px #0f172a24);
        opacity: .3;
      }
      .pt-pill-btn:is(:hover, :focus-visible, .recording, .success, .warning, .error) {
        color: var(--accent);
        border-color: var(--ring);
        box-shadow: 0 3px 12px #16459033;
        opacity: 1;
      }
      .pt-pill-btn:is(.recording, :active) { background: var(--tint); }
      .pt-pill-btn.warning { color: var(--warning); border-color: currentColor; }
      .pt-pill-btn.error { color: var(--error); border-color: currentColor; }
      .pt-status-icon { display: none; }
      .pt-status-icon.show { display: flex; }
      .pt-status-icon.show + svg { display: none; }
      .pt-pill-btn > * { pointer-events: none; }
      @media (max-width: 440px), (max-height: 420px) {
        .pt-wrap { --edge: 12px; }
      }
      @media (max-width: 440px) {
        .pt-tooltip {
          right: 0;
          bottom: var(--button-space);
          max-width: var(--space-x);
          max-height: calc(var(--space-y) - var(--button-space));
          gap: 6px 10px;
          padding: 10px;
        }
      }
      @media (pointer: coarse), (max-width: 340px) {
        .pt-save-hint { display: none; }
        .pt-close-btn, .pt-wrap .pt-send-btn { min-width: 40px; min-height: 40px; }
      }
      @media (pointer: coarse) { .pt-textarea { font-size: 16px; } }
      @media (forced-colors: active) {
        .pt-input-wrap:focus-within { outline: 2px solid Highlight; }
      }
      @media (prefers-reduced-motion: reduce) {
        .pt-tooltip, .pt-wrap button { transition: none; }
      }
    `;

    // 普通宿主页只按浏览器语言显示，不读取站点偏好或改动采集内容。
    let language = (navigator.languages || [navigator.language]).find(lang => /^(zh|en)\b/i.test(lang)) || 'en';
    if (getTrustedAppBaseUrl()) {
      try {
        const preference = localStorage.getItem('pagetrace_lang');
        if (preference === 'zh' || preference === 'en') language = preference;
      } catch (_) { /* Storage may be unavailable. */ }
    }
    const zh = /^zh/i.test(language);
    const label = (cn, en) => zh ? cn : en;
    const wrap = document.createElement('div');
    wrap.className = 'pt-wrap';
    wrap.lang = zh ? 'zh-CN' : 'en';

    // 1. 卡片
    const card = document.createElement('div');
    card.className = 'pt-card';
    card.setAttribute('role', 'group');
    card.setAttribute('aria-label', label('网页速记', 'Quick note'));

    const cardHeader = document.createElement('div');
    cardHeader.className = 'pt-card-header';

    const titlePreview = document.createElement('a');
    titlePreview.className = 'pt-input-title';
    titlePreview.target = '_blank';
    titlePreview.rel = 'noopener noreferrer';
    const pageTitle = document.createElement('span');
    pageTitle.className = 'pt-page-title';
    pageTitle.dir = 'auto';
    const source = document.createElement('span');
    source.className = 'pt-source';
    titlePreview.append(pageTitle, source);
    function updatePreview() {
      const { title, url } = getPageCapture();
      const domain = window.location.hostname.replace(/^www\./i, '');
      titlePreview.href = url;
      titlePreview.title = title || url;
      pageTitle.textContent = title || domain || url;
      source.textContent = title && title !== domain ? domain : '';
    }
    function showCaptureError(message) {
      pageTitle.textContent = message;
      titlePreview.title = message;
    }
    updatePreview();

    const closeBtn = document.createElement('button');
    closeBtn.className = 'pt-close-btn';
    closeBtn.type = 'button';
    closeBtn.title = label('收起 (Esc)', 'Close (Esc)');
    closeBtn.setAttribute('aria-label', closeBtn.title);
    closeBtn.appendChild(createSvgIcon({
      width: 18, height: 18, strokeWidth: 2,
      shapes: [{ tag: 'path', attributes: { d: 'M6 6l12 12M18 6 6 18' } }]
    }));
    cardHeader.append(titlePreview, closeBtn);

    const inputWrap = document.createElement('div');
    inputWrap.className = 'pt-input-wrap';

    const textarea = document.createElement('textarea');
    textarea.className = 'pt-textarea';
    textarea.setAttribute('aria-label', label('速记备注', 'Note'));
    textarea.placeholder = label('写下想法、摘要或标签…\n支持 Markdown、$x^2$ 和 $$x^2$$',
      'Add a note, summary or tag…\nMarkdown, $x^2$ and $$x^2$$ supported');
    textarea.rows = 3;

    const saveBtn = document.createElement('button');
    saveBtn.className = 'pt-send-btn';
    saveBtn.type = 'button';
    saveBtn.title = label('保存', 'Save') + ' (Shift+Enter / Ctrl+Enter)';
    saveBtn.appendChild(createSvgIcon({
      width: 15,
      height: 15,
      strokeWidth: 2.5,
      shapes: [{ tag: 'path', attributes: { d: 'M4 12l5 5L20 6' } }]
    }));
    saveBtn.append(label('保存', 'Save'));

    const inputActions = document.createElement('div');
    inputActions.className = 'pt-input-actions';
    const saveHint = document.createElement('span');
    saveHint.className = 'pt-save-hint';
    saveHint.textContent = 'Ctrl + Enter / Shift + Enter';
    inputActions.append(saveHint, saveBtn);

    inputWrap.append(textarea, inputActions);
    card.append(cardHeader, inputWrap);

    // 2. 底部浮动按钮 + 提示框
    const bar = document.createElement('div');
    bar.className = 'pt-bar';

    const tooltip = document.createElement('div');
    tooltip.className = 'pt-tooltip';
    tooltip.id = 'pt-shortcuts';
    tooltip.setAttribute('role', 'tooltip');
    [
      [label('左键', 'Click'), label('复制标题和链接', 'Copy title and URL')],
      [label('右键', 'Right-click'), label('保存标题和链接到云端', 'Save title and URL to cloud')],
      [label('Ctrl + 左键', 'Ctrl + Click'), label('打开笔记看板', 'Open dashboard')],
      [label('Ctrl + 右键', 'Ctrl + Right-click'), label('展开速记卡片', 'Open quick note')],
      ['Ctrl + Shift + H', label('隐藏或恢复悬浮球', 'Hide or show button')]
    ].forEach(([keyText, descriptionText]) => {
      const row = document.createElement('div');
      row.className = 'pt-tip-row';
      const key = document.createElement('kbd');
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
    mainBtn.setAttribute('aria-label', label('PageTrace 速记浮动按钮', 'PageTrace quick actions'));
    mainBtn.setAttribute('aria-describedby', tooltip.id);

    const statusIcon = document.createElement('span');
    statusIcon.className = 'pt-status-icon';
    mainBtn.append(statusIcon, createSvgIcon({
      width: 22, height: 22, strokeWidth: 2.2,
      shapes: [{ tag: 'path', attributes: { d: 'M4 6.5h16M4 12h16M4 17.5h9' } }]
    }));

    bar.append(tooltip, mainBtn);
    wrap.append(card, bar);
    shadow.append(style, wrap);
    document.body.appendChild(host);

    // 复用可见标签页的挂载检查，兼顾延迟加载、站内导航和按钮改版。
    let lastGap;
    let previousLayout;
    syncCorner = () => {
      if (!host.isConnected || card.classList.contains('active') || document.hidden) return;
      const layout = cornerLayout(host, lastGap);
      if (layout) lastGap = layout.gap;
      const values = layout?.values || {};
      const key = JSON.stringify(values);
      if (previousLayout === key) return;
      previousLayout = key;
      for (const name of ['right', 'bottom', 'native-size', 'native-icon', 'native-radius',
                          'native-border', 'native-bg', 'native-color', 'native-shadow']) {
        wrap.style.setProperty('--' + name, values[name] || '');
      }
    };
    syncCorner();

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
        updatePreview();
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
        showCaptureError(err.message);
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
        showCaptureError(e.message);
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
        showCaptureError(err.message);
        showButtonStatus('error');
      }
    }

    // 鼠标悬停提示框事件（悬停 1.8 秒后显示）
    mainBtn.addEventListener('mouseenter', startTooltipTimer);
    mainBtn.addEventListener('mouseleave', hideTooltip);
    mainBtn.addEventListener('focus', () => {
      if (mainBtn.matches(':focus-visible')) startTooltipTimer();
    });
    mainBtn.addEventListener('blur', hideTooltip);
    mainBtn.addEventListener('keydown', e => {
      if (e.key === 'Escape') hideTooltip();
    });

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
      if (!document.getElementById(CONFIG.HOST_ID)) mount();
      else syncCorner();
    };
    let frame;
    const scheduleLayout = () => {
      if (frame || document.hidden) return;
      frame = requestAnimationFrame(() => { frame = 0; syncCorner(); });
    };
    window.addEventListener('resize', scheduleLayout);
    window.addEventListener('load', scheduleLayout);
    window.navigation?.addEventListener('currententrychange', scheduleLayout);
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
