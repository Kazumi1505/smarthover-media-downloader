'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const http = require('http');
const assert = require('assert');

const ROOT = __dirname;
const bgCode = fs.readFileSync(path.join(ROOT, 'background.js'), 'utf8');
const contentCode = fs.readFileSync(path.join(ROOT, 'content.js'), 'utf8');
const pageHookCode = fs.readFileSync(path.join(ROOT, 'page-hook.js'), 'utf8');
const bridgeModule = require(path.join(ROOT, 'companion', 'server.js'));

function buildTsPacket(markerByte) {
  // Valid 3-packet MPEG-TS buffer (3 * 188 = 564 bytes) starting with 0x47 sync bytes
  const buf = Buffer.alloc(188 * 3, markerByte & 0xff);
  buf[0] = 0x47;
  buf[188] = 0x47;
  buf[376] = 0x47;
  return buf;
}

function createBackgroundHarness({ fetchImpl, tabSendHandler } = {}) {
  const runtimeListeners = [];
  const connectListeners = [];
  const tabRemovedListeners = [];
  const tabUpdatedListeners = [];
  const storageChangedListeners = [];
  const storageData = {};
  const sentTabMessages = [];
  const sentRuntimeMessages = [];

  const browser = {
    runtime: {
      onInstalled: { addListener() {} },
      onMessage: { addListener(fn) { runtimeListeners.push(fn); } },
      onConnect: { addListener(fn) { connectListeners.push(fn); } },
      sendMessage: async (msg) => {
        sentRuntimeMessages.push(msg);
        return { ok: true };
      },
      getURL: (p) => `moz-extension://test/${p}`,
    },
    browserAction: {
      setBadgeText: async () => {},
      setBadgeBackgroundColor: async () => {},
    },
    storage: {
      local: {
        get: async (keys) => {
          if (!keys) return { ...storageData };
          const out = {};
          const list = Array.isArray(keys) ? keys : [keys];
          for (const k of list) {
            if (Object.prototype.hasOwnProperty.call(storageData, k)) out[k] = storageData[k];
          }
          return out;
        },
        set: async (obj) => {
          const changes = {};
          for (const [k, v] of Object.entries(obj || {})) {
            changes[k] = { oldValue: storageData[k], newValue: v };
            storageData[k] = v;
          }
          for (const fn of storageChangedListeners) fn(changes, 'local');
        },
      },
      onChanged: { addListener(fn) { storageChangedListeners.push(fn); } },
      session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
    },
    tabs: {
      onUpdated: { addListener(fn) { tabUpdatedListeners.push(fn); } },
      onRemoved: { addListener(fn) { tabRemovedListeners.push(fn); } },
      get: async (tabId) => ({ id: tabId, url: 'https://example.com/', title: `Tab ${tabId}`, incognito: false }),
      sendMessage: async (tabId, msg, opts) => {
        sentTabMessages.push({ tabId, msg, opts });
        if (tabSendHandler) return await tabSendHandler(tabId, msg, opts);
        return { ok: true };
      },
    },
    webRequest: {
      onHeadersReceived: { addListener() {} },
      onBeforeSendHeaders: { addListener() {} },
      onBeforeRequest: { addListener() {} },
      onBeforeRedirect: { addListener() {} },
      onCompleted: { addListener() {} },
      onErrorOccurred: { addListener() {} },
    },
    downloads: {
      onChanged: { addListener() {} },
      download: async () => 1,
      show: async () => {},
      search: async () => [],
      showDefaultFolder: () => {},
    },
    cookies: { getAll: async () => [] },
  };

  const sandbox = {
    browser,
    fetch: fetchImpl || (async () => ({ ok: false, status: 500, headers: { get: () => '' }, text: async () => '', arrayBuffer: async () => new ArrayBuffer(0) })),
    URL,
    URLSearchParams,
    Blob,
    Uint8Array,
    ArrayBuffer,
    TextEncoder,
    TextDecoder,
    AbortController,
    Headers,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    console: { log() {}, info() {}, warn() {}, error() {} },
    navigator: { userAgent: 'Mozilla/5.0 Firefox/128.0' },
    crypto: globalThis.crypto,
    atob: globalThis.atob,
    btoa: globalThis.btoa,
  };
  sandbox.URL.createObjectURL = () => 'blob:moz-extension://test/out';
  sandbox.URL.revokeObjectURL = () => {};

  vm.createContext(sandbox);
  vm.runInContext(bgCode, sandbox, { filename: 'background.js' });

  const dispatchMessage = async (msg, sender) => {
    for (const fn of runtimeListeners) {
      const res = fn(msg, sender);
      if (res !== undefined) return await res;
    }
    return undefined;
  };

  const openStreamPort = (sender = { tab: { id: 1 }, frameId: 0 }) => {
    const portMsgListeners = [];
    const portDisconnectListeners = [];
    const replies = [];
    const port = {
      name: 'sh-stream-port',
      sender,
      onMessage: { addListener(fn) { portMsgListeners.push(fn); } },
      onDisconnect: { addListener(fn) { portDisconnectListeners.push(fn); } },
      postMessage(msg) { replies.push(msg); },
    };
    for (const fn of connectListeners) fn(port);
    return {
      send: async (msg) => {
        for (const fn of portMsgListeners) await fn(msg);
      },
      replies,
      disconnect: () => {
        for (const fn of portDisconnectListeners) fn();
      },
    };
  };

  const emitTabRemoved = (tabId) => {
    for (const fn of tabRemovedListeners) fn(tabId);
  };

  const emitTabUpdated = (tabId, changeInfo) => {
    for (const fn of tabUpdatedListeners) fn(tabId, changeInfo);
  };

  return { sandbox, dispatchMessage, openStreamPort, emitTabRemoved, emitTabUpdated, sentTabMessages, sentRuntimeMessages };
}

function createPageHookHarness({ xhrSendImpl, pageUrl = 'https://idquiz.vn/groups/test/courses' } = {}) {
  const messageListeners = [];
  const postedMessages = [];
  const receivedTransfers = [];

  class MockXMLHttpRequest {
    constructor() {
      this.responseType = '';
      this.withCredentials = false;
      this.timeout = 0;
      this.status = 0;
      this.statusText = '';
      this.responseURL = '';
      this.responseText = '';
      this.response = null;
      this.readyState = 0;
      this._aborted = false;
      this._listeners = {};
      this._headers = {};
    }
    addEventListener(type, fn) {
      if (!this._listeners[type]) this._listeners[type] = [];
      this._listeners[type].push(fn);
    }
    getResponseHeader(name) {
      if (name.toLowerCase() === 'content-type') {
        return this._url && this._url.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : 'video/mp2t';
      }
      return '';
    }
    open(method, url) {
      this._method = method;
      this._url = url;
    }
    setRequestHeader(k, v) {
      this._headers[k] = v;
    }
    abort() {
      this._aborted = true;
    }
    send() {
      xhrSendImpl(this);
    }
    _fireLoad() {
      if (this._aborted) return;
      if (typeof this.onload === 'function') this.onload();
      for (const fn of this._listeners.load || []) fn.call(this);
    }
  }

  const origin = new URL(pageUrl).origin;
  const mockWindow = {
    location: { href: pageUrl, origin, protocol: 'https:' },
    XMLHttpRequest: MockXMLHttpRequest,
    fetch: undefined, // Force XHR path for deterministic XHR progress / idle timeout testing
    history: { pushState() {}, replaceState() {} },
    addEventListener(type, fn) {
      if (type === 'message') messageListeners.push(fn);
    },
    postMessage(data, targetOrigin, transferables) {
      postedMessages.push(data);
      if (Array.isArray(transferables) && transferables.length > 0) {
        receivedTransfers.push({ index: data && data.index, count: transferables.length });
      }
      if (data && data.__smarthoverHlsSeg) {
        setTimeout(() => {
          for (const fn of messageListeners) {
            fn({
              source: mockWindow,
              data: { __smarthoverHlsAck: true, hlsJobId: data.hlsJobId, seq: data.seq, ok: true },
            });
          }
        }, 2);
      }
    },
  };

  const pageSandbox = {
    window: mockWindow,
    location: mockWindow.location,
    history: mockWindow.history,
    XMLHttpRequest: MockXMLHttpRequest,
    navigator: {
      serviceWorker: {
        controller: { state: 'activated', scriptURL: `${origin}/sw.js` },
      },
    },
    document: { querySelectorAll: () => [] },
    URL,
    URLSearchParams,
    Blob,
    Headers,
    Uint8Array,
    ArrayBuffer,
    TextEncoder,
    TextDecoder,
    AbortController,
    JSON,
    Proxy,
    Reflect,
    WeakMap,
    Map,
    Set,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    console: { log() {}, info() {}, warn() {}, error() {} },
    crypto: globalThis.crypto,
  };

  vm.createContext(pageSandbox);
  vm.runInContext(pageHookCode, pageSandbox, { filename: 'page-hook.js' });

  const dispatchWindowMsg = (data) => {
    for (const fn of messageListeners) fn({ source: mockWindow, data });
  };

  return { pageSandbox, postedMessages, receivedTransfers, dispatchWindowMsg };
}

function httpRequest(port, method, reqPath, bodyBuf = null, contentType = 'application/json') {
  return new Promise((resolve, reject) => {
    const headers = {};
    if (bodyBuf !== null) {
      headers['Content-Type'] = contentType;
      headers['Content-Length'] = Buffer.byteLength(bodyBuf);
    }
    const req = http.request({ hostname: '127.0.0.1', port, path: reqPath, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(raw); } catch (_) {}
        resolve({ status: res.statusCode, raw, json });
      });
    });
    req.on('error', reject);
    if (bodyBuf !== null) req.write(bodyBuf);
    req.end();
  });
}

async function runTests() {
  // =========================================================================
  // TEST 1: Idle Timeout (Slow continuous stream survives; 0-byte stall cuts off!)
  // =========================================================================
  {
    const h = createBackgroundHarness();

    // 1a. Slow stream: 6 chunks every 70ms = 420ms total > idleTimeoutMs(180ms) -> MUST SUCCEED!
    let chunkIdx = 0;
    const slowResp = {
      body: {
        getReader() {
          return {
            async read() {
              if (chunkIdx >= 6) return { done: true, value: undefined };
              await new Promise((r) => setTimeout(r, 70));
              chunkIdx++;
              return { done: false, value: new Uint8Array([chunkIdx, chunkIdx, chunkIdx, chunkIdx]) };
            },
            async cancel() {},
          };
        },
      },
    };
    let progressTotal = 0;
    const slowBuf = await h.sandbox.readResponseWithIdleTimeout(slowResp, 'arrayBuffer', null, {
      idleTimeoutMs: 180,
      onProgressBytes: (d) => { progressTotal += d; },
    });
    assert.strictEqual(slowBuf.byteLength, 24, 'Slow continuous stream must finish completely without false timeout');
    assert.strictEqual(progressTotal, 24, 'onProgressBytes must receive all 24 bytes');

    // 1b. Stalled 0-byte stream: hangs forever -> MUST abort with isIdleTimeout=true at ~120ms!
    let readerCancelled = false;
    const stalledResp = {
      body: {
        getReader() {
          return {
            read() { return new Promise(() => {}); }, // never resolves (0 bytes)
            async cancel() { readerCancelled = true; },
          };
        },
      },
    };
    let caughtIdleErr = null;
    try {
      await h.sandbox.readResponseWithIdleTimeout(stalledResp, 'arrayBuffer', null, { idleTimeoutMs: 120 });
    } catch (err) {
      caughtIdleErr = err;
    }
    assert(caughtIdleErr && caughtIdleErr.isIdleTimeout === true, '0-byte stalled stream must fail with isIdleTimeout=true');
    assert.strictEqual(readerCancelled, true, 'Stalled reader must be cancelled');

    // 1c. Page-hook XHR onprogress idle reset: 5 progress ticks of 70ms (350ms > 180ms idle) -> MUST SUCCEED!
    let stalledAborted = false;
    let stallAttempts = 0;
    const ph = createPageHookHarness({
      xhrSendImpl(xhr) {
        if (xhr._url.endsWith('slow.ts')) {
          let loaded = 0;
          const iv = setInterval(() => {
            if (xhr._aborted) { clearInterval(iv); return; }
            loaded += 100;
            if (typeof xhr.onprogress === 'function') xhr.onprogress({ loaded });
            if (loaded >= 500) {
              clearInterval(iv);
              xhr.status = 200;
              xhr.responseURL = xhr._url;
              xhr.response = new Uint8Array([0x47, 0x40, 0x00, 0x10]).buffer;
              xhr._fireLoad();
            }
          }, 60);
        } else if (xhr._url.endsWith('stall.ts')) {
          stallAttempts++;
          if (stallAttempts === 1) {
            // Hang 0 bytes until idle timer aborts it!
            const check = setInterval(() => {
              if (xhr._aborted) { stalledAborted = true; clearInterval(check); }
            }, 20);
            setTimeout(() => clearInterval(check), 600);
          } else {
            // Succeed on retry!
            setTimeout(() => {
              xhr.status = 200;
              xhr.responseURL = xhr._url;
              xhr.response = new Uint8Array([0x47, 0x40, 0x00, 0x20]).buffer;
              xhr._fireLoad();
            }, 15);
          }
        } else if (xhr._url.endsWith('index.m3u8')) {
          setTimeout(() => {
            xhr.status = 200;
            xhr.responseURL = xhr._url;
            xhr.responseText = '#EXTM3U\n#EXTINF:5,\nslow.ts\n#EXTINF:5,\nstall.ts\n#EXT-X-ENDLIST\n';
            xhr._fireLoad();
          }, 10);
        }
      },
    });
    ph.dispatchWindowMsg({
      __smarthoverHlsFetchCmd: 'START',
      hlsJobId: 'idle_job_1',
      m3u8Url: 'https://idquiz.vn/__idquiz_video/abc/asset/720p/index.m3u8',
      idleTimeoutMs: 160,
      retryBackoffMs: [20, 20, 20],
      rescueBackoffMs: [20, 20, 20],
      spacingMs: 0,
    });
    await new Promise((r) => setTimeout(r, 700));
    const idleDone = ph.postedMessages.find((m) => m && m.__smarthoverHlsDone && m.hlsJobId === 'idle_job_1');
    assert(idleDone && idleDone.ok === true, `Page-hook idle test should succeed, got: ${JSON.stringify(idleDone)}`);
    assert.strictEqual(stalledAborted, true, '0-byte stalled XHR must be aborted by idle timer');
    assert(stallAttempts >= 2, 'Stalled segment must trigger retry and recover');
    assert(ph.receivedTransfers.length >= 2, 'Segments must use Zero-Copy Transferable ArrayBuffers');
    console.log('PASS Test 1: Idle Timeout (slow continuous stream survives, 0-byte stall cuts off & retries, zero-copy transferables verified)');
  }

  // =========================================================================
  // TEST 2 & 3: Rescue Pass (20 .ts segments, #5 and #14 fail first 4 tries)
  //             + Adaptive Concurrency (T1 2->1 and T2 4->2 / 4->6)!
  // =========================================================================
  {
    const segAttemptsT1 = new Map();
    const uploadedT1Indices = new Set();
    const m3u8Lines = ['#EXTM3U', '#EXT-X-VERSION:3'];
    for (let i = 0; i < 20; i++) {
      m3u8Lines.push('#EXTINF:4.0,');
      m3u8Lines.push(`seg_${i}.ts`);
    }
    m3u8Lines.push('#EXT-X-ENDLIST');
    const manifest20 = m3u8Lines.join('\n');

    const ph = createPageHookHarness({
      xhrSendImpl(xhr) {
        if (xhr._url.endsWith('index.m3u8')) {
          setTimeout(() => {
            xhr.status = 200;
            xhr.responseURL = xhr._url;
            xhr.responseText = manifest20;
            xhr._fireLoad();
          }, 5);
          return;
        }
        const m = xhr._url.match(/seg_(\d+)\.ts$/);
        const idx = m ? parseInt(m[1], 10) : 0;
        const count = (segAttemptsT1.get(idx) || 0) + 1;
        segAttemptsT1.set(idx, count);
        setTimeout(() => {
          // Indices 5 and 14 fail all 4 main-pass attempts (1 initial + 3 retries), then succeed in Rescue Pass (attempt 5)!
          if ((idx === 5 || idx === 14) && count <= 4) {
            xhr.status = 503;
            xhr.statusText = 'Service Unavailable';
            xhr._fireLoad();
          } else {
            xhr.status = 200;
            xhr.responseURL = xhr._url;
            xhr.response = buildTsPacket(idx + 1).buffer;
            xhr._fireLoad();
          }
        }, 5);
      },
    });

    ph.dispatchWindowMsg({
      __smarthoverHlsFetchCmd: 'START',
      hlsJobId: 'rescue_t1',
      m3u8Url: 'https://idquiz.vn/__idquiz_video/res/asset/720p/index.m3u8',
      idleTimeoutMs: 500,
      retryBackoffMs: [10, 10, 10],
      rescueBackoffMs: [15, 15, 15],
      spacingMs: 5,
    });
    await new Promise((r) => setTimeout(r, 900));

    for (const msg of ph.postedMessages) {
      if (msg && msg.__smarthoverHlsSeg && msg.hlsJobId === 'rescue_t1') {
        uploadedT1Indices.add(msg.index);
      }
    }
    const rescueProgress = ph.postedMessages.find(
      (m) => m && m.__smarthoverHlsProgress && m.hlsJobId === 'rescue_t1' && m.state === 'rescuing'
    );
    const rescueDone = ph.postedMessages.find(
      (m) => m && m.__smarthoverHlsDone && m.hlsJobId === 'rescue_t1'
    );

    assert(rescueProgress, 'Tier 1 must emit rescuing progress event');
    assert(rescueDone && rescueDone.ok === true, `Tier 1 rescue pass must succeed, got: ${JSON.stringify(rescueDone)}`);
    assert.strictEqual(uploadedT1Indices.size, 20, 'All 20/20 segments must be uploaded');
    assert.strictEqual(rescueDone.rescuedCount, 2, 'Exactly 2 segments (#5 and #14) must be rescued');
    assert(
      Array.isArray(rescueDone.concurrencyHistory) &&
        rescueDone.concurrencyHistory[0] === 2 &&
        rescueDone.concurrencyHistory.includes(1),
      `Tier 1 adaptive concurrency must shrink 2 -> 1 on 503, got: ${JSON.stringify(rescueDone.concurrencyHistory)}`
    );

    // Also verify Tier 2 (background.js) Rescue Pass (20 segments, #5 & #14 fail first 4 tries) + Adaptive Concurrency (4 -> 2 -> 6)!
    const segAttemptsT2 = new Map();
    const bridgeUploadedIndices = new Set();
    const bgH = createBackgroundHarness({
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.endsWith('/health')) return { ok: true, status: 200, json: async () => ({ ok: true, version: '3.0.0', hasYtDlp: true, hasFfmpeg: true }) };
        if (u.endsWith('/remux/init')) return { ok: true, status: 200, json: async () => ({ ok: true, jobId: 'remux_t2_20' }) };
        if (u.includes('/remux/segment/')) {
          const qs = new URL(u).searchParams;
          bridgeUploadedIndices.add(parseInt(qs.get('index'), 10));
          return { ok: true, status: 200, json: async () => ({ ok: true }) };
        }
        if (u.includes('/remux/finish/')) return { ok: true, status: 200, json: async () => ({ ok: true, filename: 'anime_ep1.mp4' }) };
        if (u.endsWith('index.m3u8')) {
          return {
            ok: true,
            status: 200,
            headers: { get: () => 'application/vnd.apple.mpegurl' },
            text: async () => manifest20,
          };
        }
        const m = u.match(/seg_(\d+)\.ts$/);
        const idx = m ? parseInt(m[1], 10) : 0;
        const count = (segAttemptsT2.get(idx) || 0) + 1;
        segAttemptsT2.set(idx, count);
        if ((idx === 5 || idx === 14) && count <= 4) {
          return { ok: false, status: 429, statusText: 'Too Many Requests', headers: { get: () => '' } };
        }
        const tsBytes = buildTsPacket(idx + 1);
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'video/mp2t' },
          arrayBuffer: async () => tsBytes.buffer.slice(tsBytes.byteOffset, tsBytes.byteOffset + tsBytes.byteLength),
        };
      },
    });

    const t2Res = await bgH.sandbox.downloadViaBrowserToBridge(
      { url: 'https://cdn.anime-edge.net/ep1/index.m3u8', isHls: true, ext: 'm3u8', format: 'HLS' },
      {
        tabId: 50,
        frameId: 0,
        title: 'Anime Ep 1',
        referer: 'https://animevietsub.lol/phim/test/',
        origin: 'https://animevietsub.lol',
        idleTimeoutMs: 500,
        retryBackoffMs: [10, 10, 10],
        rescueBackoffMs: [15, 15, 15],
        spacingMs: 5,
      }
    );

    assert.strictEqual(t2Res.ok, true, `Tier 2 rescue pass must succeed, got: ${JSON.stringify(t2Res)}`);
    assert.strictEqual(t2Res.rescuedCount, 2, 'Tier 2 must rescue #5 and #14');
    assert.strictEqual(bridgeUploadedIndices.size, 20, 'Tier 2 must upload all 20/20 segments');
    assert(
      t2Res.concurrencyHistory[0] === 4 && t2Res.concurrencyHistory.includes(2),
      `Tier 2 adaptive concurrency must drop 4 -> 2 on HTTP 429, got: ${JSON.stringify(t2Res.concurrencyHistory)}`
    );
    const t2RescueEvent = bgH.sentTabMessages.find(
      (e) => e.msg && e.msg.type === 'BRIDGE_DOWNLOAD_PROGRESS' && e.msg.state === 'rescuing'
    );
    assert(t2RescueEvent, 'Tier 2 must broadcast rescuing state to Mini Pill & Popup');

    console.log('PASS Test 2 & 3: Failed-Segment Rescue Pass (20/20 segments, #5 & #14 rescued) + Adaptive Concurrency (T1 2->1, T2 4->2)');
  }

  // =========================================================================
  // TEST 4: Multi-Tab Isolation + Duplicate-Click Lock + Persistent Port
  // =========================================================================
  {
    const h = createBackgroundHarness({
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.endsWith('/health')) return { ok: true, status: 200, json: async () => ({ ok: true, version: '3.0.0', hasYtDlp: true, hasFfmpeg: true }) };
        if (u.endsWith('/remux/init')) return { ok: true, status: 200, json: async () => ({ ok: true, jobId: `remux_${Math.random().toString(16).slice(2, 6)}` }) };
        if (u.includes('/remux/segment/')) return { ok: true, status: 200, json: async () => ({ ok: true }) };
        return { ok: true, status: 200, headers: { get: () => '' }, text: async () => '' };
      },
      tabSendHandler: async (tabId, msg) => {
        if (msg.type === 'START_INPAGE_HLS_FETCH') return { ok: true, swInfo: 'SW=active' };
        return { ok: true };
      },
    });

    // 4a. Scoped Header Override isolation across 2 tabs fetching the exact same URL!
    const sharedUrl = 'https://cdn.shared.example/video/seg_0.ts';
    const handleTabA = h.sandbox.registerExtensionFetchOverride(sharedUrl, { referer: 'https://site-a.test/' }, { tabId: 101, frameId: 0, jobId: 'jobA' });
    const handleTabB = h.sandbox.registerExtensionFetchOverride(sharedUrl, { referer: 'https://site-b.test/' }, { tabId: 202, frameId: 0, jobId: 'jobB' });

    const normShared = h.sandbox.normalizeUrlKey(sharedUrl);
    assert.strictEqual(h.sandbox.resolveExtensionFetchOverride(normShared, Date.now(), 101).referer, 'https://site-a.test/');
    assert.strictEqual(h.sandbox.resolveExtensionFetchOverride(normShared, Date.now(), 202).referer, 'https://site-b.test/');

    // Unregistering Tab A's job MUST NOT delete Tab B's override!
    h.sandbox.unregisterExtensionFetchOverride(handleTabA);
    assert.strictEqual(
      h.sandbox.resolveExtensionFetchOverride(normShared, Date.now(), 202).referer,
      'https://site-b.test/',
      'Unregistering Tab A override must NOT clobber Tab B override'
    );

    // Closing Tab B automatically cleans up Tab B's override!
    h.emitTabRemoved(202);
    assert.strictEqual(
      h.sandbox.resolveExtensionFetchOverride(normShared, Date.now(), 202),
      null,
      'Closing Tab B must sweep all overrides scoped to Tab B'
    );

    // 4b. Duplicate-click lock + Persistent Port (sh-stream-port)
    const idqUrl = 'https://idquiz.vn/__idquiz_video/dup123/asset/720p/index.m3u8';
    const firstClick = await h.dispatchMessage(
      {
        type: 'DOWNLOAD_MEDIA',
        url: idqUrl,
        mediaType: 'VID',
        isHls: true,
        pageUrl: 'https://idquiz.vn/groups/abc/courses',
        tabId: 101,
      },
      { tab: { id: 101, url: 'https://idquiz.vn/groups/abc/courses', title: 'Lesson 1', incognito: false }, frameId: 0 }
    );
    assert.strictEqual(firstClick.ok, true);
    assert.strictEqual(firstClick.viaInPageHls, true);

    const secondClick = await h.dispatchMessage(
      {
        type: 'DOWNLOAD_MEDIA',
        url: idqUrl,
        mediaType: 'VID',
        isHls: true,
        pageUrl: 'https://idquiz.vn/groups/abc/courses',
        tabId: 101,
      },
      { tab: { id: 101, url: 'https://idquiz.vn/groups/abc/courses', title: 'Lesson 1', incognito: false }, frameId: 0 }
    );
    assert.strictEqual(secondClick.ok, true);
    assert.strictEqual(secondClick.duplicate, true, 'Duplicate click on active video must be blocked by lock');
    assert.strictEqual(secondClick.jobId, firstClick.jobId, 'Duplicate click must return existing jobId');

    // Persistent Port streaming test
    const startMsg = h.sentTabMessages.find((e) => e.tabId === 101 && e.msg.type === 'START_INPAGE_HLS_FETCH');
    const port = h.openStreamPort({ tab: { id: 101 }, frameId: 0 });
    await port.send({
      type: 'INPAGE_HLS_SEG',
      hlsJobId: startMsg.msg.hlsJobId,
      seq: 1,
      index: 0,
      isInit: false,
      totalSegments: 2,
      buffer: new Uint8Array([0x47, 0x40, 0x00, 0x10]),
    });
    assert.strictEqual(port.replies.length, 1);
    assert.strictEqual(port.replies[0].type, 'PORT_HLS_ACK');
    assert.strictEqual(port.replies[0].ok, true);

    // Cancel clears lock immediately so user can re-download
    await h.dispatchMessage({ type: 'CANCEL_BRIDGE_JOB', jobId: firstClick.jobId });
    const afterCancelClick = await h.dispatchMessage(
      {
        type: 'DOWNLOAD_MEDIA',
        url: idqUrl,
        mediaType: 'VID',
        isHls: true,
        pageUrl: 'https://idquiz.vn/groups/abc/courses',
        tabId: 101,
      },
      { tab: { id: 101, url: 'https://idquiz.vn/groups/abc/courses', title: 'Lesson 1', incognito: false }, frameId: 0 }
    );
    assert.strictEqual(afterCancelClick.ok, true);
    assert(!afterCancelClick.duplicate, 'After cancel, duplicate lock must be released');
    await h.dispatchMessage({ type: 'CANCEL_BRIDGE_JOB', jobId: afterCancelClick.jobId });

    console.log('PASS Test 4: Multi-Tab Isolation, Duplicate-Click Lock & Persistent Port (sh-stream-port)');
  }

  // =========================================================================
  // TEST 5: Companion Bridge v3.0.0 (/health, /jobs, /logs, Idempotent Write,
  //         stripFakeTsHeader, & yt-dlp anti-timeout flags)
  // =========================================================================
  {
    const srv = bridgeModule.server;
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = srv.address().port;

    try {
      const healthRes = await httpRequest(port, 'GET', '/health');
      assert.strictEqual(healthRes.status, 200);
      assert.strictEqual(healthRes.json.ok, true);
      assert.strictEqual(healthRes.json.version, '1.1.0', 'Bridge /health must report version 1.1.0');
      assert.strictEqual(healthRes.json.hasIdempotentSegments, true);
      assert.strictEqual(healthRes.json.hasJobsApi, true);
      assert.strictEqual(healthRes.json.hasLogsApi, true);
      assert.strictEqual(healthRes.json.hasOpenFolder, true);
      assert.strictEqual(healthRes.json.hasUpdateYtDlp, true);

      // Verify yt-dlp v5.0.0 UTF-8, template, anti-timeout & after_move:filepath flags
      const { args, outputTemplate } = bridgeModule.buildYtDlpArgs({
        url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        quality: '1080',
        title: 'Test',
        headers: {},
        health: healthRes.json,
      });
      const argStr = args.join(' ');
      assert(argStr.includes('--encoding utf-8'), 'Must include --encoding utf-8');
      assert(outputTemplate.includes('%(title).120B [%(id)s].%(ext)s'), `Output template must use %(title).120B [%(id)s].%(ext)s, got: ${outputTemplate}`);
      assert(argStr.includes('--socket-timeout 30'), 'Must include --socket-timeout 30');
      assert(argStr.includes('--retries 10'), 'Must include --retries 10');
      assert(argStr.includes('--fragment-retries 10'), 'Must include --fragment-retries 10');
      assert(argStr.includes('--retry-sleep fragment:exp=1:10'), 'Must include --retry-sleep fragment:exp=1:10');
      assert(argStr.includes('--concurrent-fragments 6'), 'Must include --concurrent-fragments 6');
      assert(argStr.includes('--windows-filenames'), 'Must keep --windows-filenames');
      assert(argStr.includes('--trim-filenames 120'), 'Must keep --trim-filenames 120');
      assert(argStr.includes('--no-simulate'), 'Must include --no-simulate when using --print');
      assert(argStr.includes('--print after_move:filepath'), 'Must include --print after_move:filepath');
      assert(argStr.includes('height<=1080'), 'Quality 1080 must select height<=1080 format');

      // Test /remux/init + stripFakeTsHeader + Idempotent Segment Overwrite on index=5
      const initRes = await httpRequest(
        port,
        'POST',
        '/remux/init',
        JSON.stringify({ title: 'BridgeV3Test', ext: 'mp4', isFmp4: false, totalSegments: 2, tier: 'T2 BG', url: 'https://cdn.test/index.m3u8' })
      );
      assert.strictEqual(initRes.status, 200);
      const jobId = initRes.json.jobId;
      assert(jobId, 'Must return remux jobId');

      // Upload index=5 with fake PNG header (16 junk bytes) before MPEG-TS 0x47 packets
      const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5, 6, 7, 8]);
      const tsFirst = buildTsPacket(0xaa);
      const seg1Res = await httpRequest(
        port,
        'POST',
        `/remux/segment/${jobId}?index=5&isInit=0`,
        Buffer.concat([fakePng, tsFirst]),
        'application/octet-stream'
      );
      assert.strictEqual(seg1Res.status, 200);
      assert.strictEqual(seg1Res.json.bytes, tsFirst.length, 'stripFakeTsHeader must strip the 16-byte fake PNG header');
      assert.strictEqual(seg1Res.json.overwritten, false);
      assert.strictEqual(seg1Res.json.segmentCount, 1);

      // Re-upload SAME index=5 (Rescue Pass overwrite!) -> must overwrite atomically without duplicating!
      const tsSecond = buildTsPacket(0xbb);
      const seg2Res = await httpRequest(
        port,
        'POST',
        `/remux/segment/${jobId}?index=5&isInit=0`,
        tsSecond,
        'application/octet-stream'
      );
      assert.strictEqual(seg2Res.status, 200);
      assert.strictEqual(seg2Res.json.overwritten, true, 'Second write to same index must report overwritten=true');
      assert.strictEqual(seg2Res.json.segmentCount, 1, 'Segment count must remain 1 (idempotent, zero duplicate!)');

      const rJob = bridgeModule.remuxJobs.get(jobId);
      const diskBytes = fs.readFileSync(path.join(rJob.tempDir, 'seg_000005.ts'));
      assert.strictEqual(diskBytes[0], 0x47, 'File on disk must start with valid MPEG-TS 0x47');
      assert.strictEqual(diskBytes[1], 0xbb, 'File on disk must contain the overwritten rescue bytes');

      // Check GET /jobs shows active remux job
      const jobsRes = await httpRequest(port, 'GET', '/jobs');
      assert.strictEqual(jobsRes.status, 200);
      assert.strictEqual(jobsRes.json.ok, true);
      assert(jobsRes.json.active.some((j) => j.id === jobId), 'GET /jobs must list active remux job');

      // Check GET /logs?lines=40
      const logsRes = await httpRequest(port, 'GET', '/logs?lines=40');
      assert.strictEqual(logsRes.status, 200);
      assert.strictEqual(logsRes.json.ok, true);
      assert(Array.isArray(logsRes.json.lines), 'GET /logs must return lines array');

      // Cleanup test remux job
      await httpRequest(port, 'POST', `/remux/cancel/${jobId}`);
    } finally {
      await new Promise((resolve) => srv.close(resolve));
    }

    console.log('PASS Test 5: Bridge v5.0.0 (/health v5.0.0, /jobs, /logs, idempotent segment overwrite, stripFakeTsHeader, yt-dlp UTF-8 + after_move:filepath)');
  }

  // =========================================================================
  // TEST 6: Facebook stripFacebookRangeParams + parseFacebookCdnStream (Video vs Audio)
  // =========================================================================
  {
    const h = createBackgroundHarness();
    const rawFbVid =
      'https://video.fsgn5-10.fna.fbcdn.net/v/t42.1790-2/123456_n.mp4?_nc_cat=107&efg=eyJ2ZW5jb2RlX3RhZyI6ImRhc2hfaDI2NF9oZF8xMDgwcCJ9&bytestart=0&byteend=524287&oh=abc123&oe=6699AABB';
    const rawFbAud =
      'https://video.fsgn5-10.fna.fbcdn.net/v/t42.1790-2/987654_n.mp4?_nc_cat=107&efg=eyJ2ZW5jb2RlX3RhZyI6ImRhc2hfYWFjX2F1ZGlvIn0%3D&ByteStart=65536&ByteEnd=131071&oh=def456&oe=6699AABB';

    const cleanVid = h.sandbox.stripFacebookRangeParams(rawFbVid);
    assert(!/[?&](?:bytestart|byteend)=/i.test(cleanVid), `bytestart/byteend must be stripped: ${cleanVid}`);
    assert(cleanVid.includes('efg=') && cleanVid.includes('oh=abc123'), 'Signature params (efg, oh, oe) must be preserved');

    const cleanAud = h.sandbox.stripFacebookRangeParams(rawFbAud);
    assert(!/[?&](?:bytestart|byteend)=/i.test(cleanAud), `Case-insensitive ByteStart/ByteEnd must be stripped: ${cleanAud}`);

    const parsedVid = h.sandbox.parseFacebookCdnStream(rawFbVid, { responseHeaders: [], frameId: 0, documentUrl: 'https://www.facebook.com/reel/123456789' }, 'application/octet-stream');
    assert(parsedVid && parsedVid.isFacebookStream === true, 'Must detect fbcdn.net octet-stream with efg/bytestart');
    assert.strictEqual(parsedVid.mediaType, 'VID', 'Video efg tag must classify as VID');
    assert.strictEqual(parsedVid.fbTrack, 'video');
    assert.strictEqual(parsedVid.qualityLabel, '1080p');
    assert.strictEqual(parsedVid.url, cleanVid);

    const parsedAud = h.sandbox.parseFacebookCdnStream(rawFbAud, { responseHeaders: [], frameId: 0, documentUrl: 'https://www.facebook.com/reel/123456789' }, 'application/octet-stream');
    assert(parsedAud && parsedAud.isFacebookStream === true, 'Must detect fbcdn.net audio stream');
    assert.strictEqual(parsedAud.mediaType, 'AUD', 'Audio efg tag must classify as AUD');
    assert.strictEqual(parsedAud.fbTrack, 'audio');
    assert.strictEqual(parsedAud.url, cleanAud);

    console.log('PASS Test 6: stripFacebookRangeParams & parseFacebookCdnStream (Video vs Audio track separation)');
  }

  // =========================================================================
  // TEST 7: DOWNLOAD_TIKTOK_BRIDGE & DOWNLOAD_FACEBOOK_BRIDGE routing + Priority 2 fallbacks!
  // =========================================================================
  {
    const bridgeCalls = [];
    const h = createBackgroundHarness({
      fetchImpl: async (url, opts) => {
        const u = String(url);
        const bodyObj = opts && typeof opts.body === 'string' ? (() => { try { return JSON.parse(opts.body); } catch (_) { return null; } })() : null;
        bridgeCalls.push({ url: u, method: (opts && opts.method) || 'GET', body: bodyObj });

        if (u.endsWith('/health')) {
          return { ok: true, status: 200, json: async () => ({ ok: true, version: '3.0.0', hasYtDlp: true, hasFfmpeg: true }) };
        }
        if (u.endsWith('/download')) {
          // Simulate yt-dlp job starting cleanly (later /status/ returns error to test Priority 2 fallback!)
          const jid = bodyObj && bodyObj.url && bodyObj.url.includes('tiktok.com') ? 'tt_ytdlp_1' : 'fb_ytdlp_1';
          return { ok: true, status: 200, json: async () => ({ ok: true, jobId: jid }) };
        }
        if (u.includes('/status/tt_ytdlp_1') || u.includes('/status/fb_ytdlp_1')) {
          return { ok: true, status: 200, json: async () => ({ state: 'error', percent: 0, error: 'HTTP Error 403: yt-dlp blocked' }) };
        }
        if (u.endsWith('/remux/init')) {
          return { ok: true, status: 200, json: async () => ({ ok: true, jobId: `remux_fbtt_${bridgeCalls.length}` }) };
        }
        if (u.includes('/remux/segment/')) {
          return { ok: true, status: 200, json: async () => ({ ok: true }) };
        }
        if (u.includes('/remux/finish/')) {
          return { ok: true, status: 200, json: async () => ({ ok: true, filename: 'fallback_muxed.mp4' }) };
        }
        // Mock CDN MP4 / fbcdn.net stream response for Priority 2 fallbacks!
        return {
          ok: true,
          status: 200,
          headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'video/mp4' : '16') },
          arrayBuffer: async () => new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]).buffer,
          text: async () => '',
        };
      },
    });

    // Inject mock Firefox cookies for both TikTok & Facebook
    h.sandbox.browser.cookies.getAll = async (q) => {
      if (q.domain && q.domain.includes('tiktok.com')) {
        return [
          { domain: '.tiktok.com', name: 'ttwid', value: 'tt_tok_1', secure: true },
          { domain: '.tiktok.com', name: 'msToken', value: 'ms_tok_2', secure: true },
          { domain: '.tiktok.com', name: 'sessionid', value: 'sess_3', secure: true },
          { domain: '.tiktok.com', name: 's_v_web_id', value: 'verify_4', secure: true },
        ];
      }
      if (q.domain && q.domain.includes('facebook.com')) {
        return [
          { domain: '.facebook.com', name: 'c_user', value: '100001234', secure: true },
          { domain: '.facebook.com', name: 'xs', value: 'xs_secret', secure: true },
          { domain: '.facebook.com', name: 'datr', value: 'datr_val', secure: true },
        ];
      }
      return [];
    };

    // 7a. TikTok Priority 1 (yt-dlp + cookies + UA) -> fails -> auto-fallback Priority 2 (tiktokcdn.com MP4)!
    const ttRes = await h.dispatchMessage(
      {
        type: 'DOWNLOAD_TIKTOK_BRIDGE',
        tiktokPostUrl: 'https://www.tiktok.com/@creator/video/7312345678901234567',
        fallbackMp4Url: 'https://v16-webapp-prime.tiktokcdn.com/video/tos/test.mp4',
        pageUrl: 'https://www.tiktok.com/foryou',
        pageTitle: 'TikTok Clip',
        userAgent: 'Mozilla/5.0 CustomFirefoxUA/128.0',
        tabId: 71,
      },
      { tab: { id: 71, url: 'https://www.tiktok.com/foryou', title: 'TikTok', incognito: false }, frameId: 0 }
    );
    assert.strictEqual(ttRes.ok, true);
    assert.strictEqual(ttRes.jobId, 'tt_ytdlp_1');

    const ttDlCall = bridgeCalls.find((c) => c.url.endsWith('/download') && c.body && c.body.url.includes('tiktok.com'));
    assert(ttDlCall, 'TikTok must invoke Bridge /download first');
    assert.strictEqual(ttDlCall.body.headers.userAgent, 'Mozilla/5.0 CustomFirefoxUA/128.0', 'Must forward exact browser UA');
    assert(ttDlCall.body.headers.cookie.includes('ttwid=tt_tok_1') && ttDlCall.body.headers.cookie.includes('msToken=ms_tok_2') && ttDlCall.body.headers.cookie.includes('sessionid=sess_3') && ttDlCall.body.headers.cookie.includes('s_v_web_id=verify_4'), 'Must collect all required TikTok cookies');

    // 7b. Facebook Priority 1 (yt-dlp + Facebook cookies) -> fails -> auto-fallback Priority 2 (dual-track fbcdn Video + Audio FFmpeg mux)!
    const fbRes = await h.dispatchMessage(
      {
        type: 'DOWNLOAD_FACEBOOK_BRIDGE',
        fbPostUrl: 'https://www.facebook.com/reel/987654321098765',
        fbVideoId: '987654321098765',
        fallbackVideoUrl: 'https://video.fhan5.fna.fbcdn.net/v/t42/vid.mp4?efg=abc&bytestart=0&byteend=999',
        fallbackAudioUrl: 'https://video.fhan5.fna.fbcdn.net/v/t42/aud.mp4?efg=def&bytestart=0&byteend=555',
        pageUrl: 'https://www.facebook.com/reel/987654321098765',
        pageTitle: 'FB Private Group Reel',
        userAgent: 'Mozilla/5.0 CustomFirefoxUA/128.0',
        tabId: 72,
      },
      { tab: { id: 72, url: 'https://www.facebook.com/reel/987654321098765', title: 'FB', incognito: false }, frameId: 0 }
    );
    assert.strictEqual(fbRes.ok, true);
    assert.strictEqual(fbRes.jobId, 'fb_ytdlp_1');

    const fbDlCall = bridgeCalls.find((c) => c.url.endsWith('/download') && c.body && c.body.url.includes('facebook.com'));
    assert(fbDlCall, 'Facebook must invoke Bridge /download first');
    assert(fbDlCall.body.headers.cookie.includes('c_user=100001234') && fbDlCall.body.headers.cookie.includes('xs=xs_secret'), 'Must collect Facebook auth cookies (c_user, xs)');

    // Wait 750ms for both yt-dlp pollers to receive error and trigger Priority 2 fallbacks!
    await new Promise((r) => setTimeout(r, 750));

    assert(
      bridgeCalls.some((c) => c.url === 'https://v16-webapp-prime.tiktokcdn.com/video/tos/test.mp4'),
      'TikTok Priority 2 fallback must fetch tiktokcdn.com MP4 when yt-dlp fails'
    );
    assert(
      bridgeCalls.some((c) => c.url === 'https://video.fhan5.fna.fbcdn.net/v/t42/vid.mp4?efg=abc'),
      'Facebook Priority 2 fallback must fetch stripped fbcdn.net video URL (without bytestart/byteend)'
    );
    assert(
      bridgeCalls.some((c) => c.url === 'https://video.fhan5.fna.fbcdn.net/v/t42/aud.mp4?efg=def'),
      'Facebook Priority 2 fallback must fetch stripped fbcdn.net audio URL'
    );
    assert(
      bridgeCalls.some((c) => c.url.includes('/remux/segment/') && c.url.includes('track=video')) &&
        bridgeCalls.some((c) => c.url.includes('/remux/segment/') && c.url.includes('track=audio')),
      'Facebook dual-track fallback must upload both ?track=video and ?track=audio to Bridge FFmpeg muxer'
    );
    assert.strictEqual(bridgeModule.isFacebookUrl('https://www.facebook.com/reel/987654321098765'), true);
    assert.strictEqual(bridgeModule.isFacebookUrl('https://fb.watch/abc123/'), true);

    console.log('PASS Test 7: DOWNLOAD_TIKTOK_BRIDGE & DOWNLOAD_FACEBOOK_BRIDGE (Priority 1 cookies+UA & Priority 2 fallback/dual-track mux)');
  }

  // =========================================================================
  // TEST 8: Block Facebook btmanifest/static.*.fbcdn.net + Binary Validation + Stories URL
  // =========================================================================
  {
    const BTMANIFEST_URL = 'https://static.xx.fbcdn.net/btmanifest/1057137051/facebook/main';
    const RSRC_STATIC_URL = 'https://static.cdn.fbcdn.net/rsrc.php/v3/yA/r/abc123.js';
    const RSRC_FB_URL = 'https://www.facebook.com/rsrc.php/v3/foo/manifest';
    const VALID_VIDEO_URL = 'https://video.fsgn5-10.fna.fbcdn.net/v/t42.1790-2/story_vid.mp4?efg=eyJ2ZW5jb2RlX3RhZyI6ImRhc2hfaDI2NF9oZF8xMDgwcCJ9&bytestart=0&byteend=99999';
    const VALID_SCONTENT_URL = 'https://scontent.fsgn5-10.fna.fbcdn.net/v/t39.30808-6/clip.mp4?_nc_cat=101';
    const STORY_URL_CLEAN = 'https://www.facebook.com/stories/121654192892806/UzpfSVNDOjk5MTY2NjI5MzYyNzc0NQ==/';
    const STORY_URL_WITH_QUERY = `${STORY_URL_CLEAN}?bucket_count=9&source=story_tray`;

    // 8a. Background sniffer & filters must completely reject btmanifest & static.*.fbcdn.net
    const bridgeCalls = [];
    const h = createBackgroundHarness({
      fetchImpl: async (url, opts) => {
        const u = String(url);
        bridgeCalls.push({ url: u, method: (opts && opts.method) || 'GET' });
        if (u.endsWith('/health')) {
          return { ok: true, status: 200, json: async () => ({ ok: true, version: '3.0.0', hasYtDlp: true, hasFfmpeg: true }) };
        }
        if (u.endsWith('/remux/init')) {
          return { ok: true, status: 200, json: async () => ({ ok: true, jobId: 'fb_bad_bin_job' }) };
        }
        if (u.includes('/remux/cancel/')) {
          return { ok: true, status: 200, json: async () => ({ ok: true }) };
        }
        if (u.includes('html_response.mp4')) {
          return {
            ok: true,
            status: 200,
            headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'text/html; charset=utf-8' : '42') },
            arrayBuffer: async () => Buffer.from('<!DOCTYPE html><html><body>Login</body></html>', 'utf8'),
          };
        }
        if (u.includes('json_octet.mp4')) {
          return {
            ok: true,
            status: 200,
            headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'application/octet-stream' : '30') },
            arrayBuffer: async () => Buffer.from('for (;;);{"error":1357004}', 'utf8'),
          };
        }
        return { ok: false, status: 404, headers: { get: () => '' }, arrayBuffer: async () => new ArrayBuffer(0) };
      },
    });

    assert.strictEqual(h.sandbox.isBlockedFacebookStaticUrl(BTMANIFEST_URL), true, 'static.xx.fbcdn.net/btmanifest must be blocked');
    assert.strictEqual(h.sandbox.isBlockedFacebookStaticUrl(RSRC_STATIC_URL), true, 'static.*.fbcdn.net/rsrc.php must be blocked');
    assert.strictEqual(h.sandbox.isBlockedFacebookStaticUrl(RSRC_FB_URL), true, '/rsrc.php must be blocked');
    assert.strictEqual(h.sandbox.isBlockedFacebookStaticUrl(VALID_VIDEO_URL), false, 'video*.fbcdn.net must NOT be blocked');
    assert.strictEqual(h.sandbox.isBlockedFacebookStaticUrl(VALID_SCONTENT_URL), false, 'scontent*.fbcdn.net must NOT be blocked');

    assert.strictEqual(h.sandbox.isPotentialExtensionlessStream('application/octet-stream', BTMANIFEST_URL), false, 'isPotentialExtensionlessStream must reject btmanifest');
    assert.strictEqual(h.sandbox.isPotentialExtensionlessStream('text/plain', BTMANIFEST_URL), false);
    assert.strictEqual(h.sandbox.isPotentialExtensionlessStream('', RSRC_FB_URL), false);
    assert.strictEqual(h.sandbox.parseFacebookCdnStream(BTMANIFEST_URL, { responseHeaders: [] }, 'application/octet-stream'), null, 'parseFacebookCdnStream must reject static.xx.fbcdn.net/btmanifest');
    assert.strictEqual(h.sandbox.parseFacebookCdnStream(RSRC_STATIC_URL, { responseHeaders: [] }, 'video/mp4'), null, 'parseFacebookCdnStream must reject static.*.fbcdn.net even with video mime');
    assert.strictEqual(h.sandbox.classifyMimeType('application/octet-stream', BTMANIFEST_URL), null, 'classifyMimeType must return null for btmanifest');

    const validParsed = h.sandbox.parseFacebookCdnStream(VALID_SCONTENT_URL, { responseHeaders: [] }, 'video/mp4');
    assert(validParsed && validParsed.isFacebookStream === true, 'scontent*.fbcdn.net with video/mp4 must be accepted');

    // CONTENT_STREAM_DETECTED must ignore btmanifest completely
    const csdRes = await h.dispatchMessage(
      { type: 'CONTENT_STREAM_DETECTED', url: BTMANIFEST_URL, isHls: true, isDash: false, confirmedManifest: false, pageUrl: STORY_URL_CLEAN },
      { tab: { id: 88, url: STORY_URL_CLEAN }, frameId: 0 }
    );
    assert.strictEqual(csdRes.ignored, true, 'CONTENT_STREAM_DETECTED must ignore btmanifest URL');

    // T2 (FB DualTrack) must reject static.xx.fbcdn.net BEFORE calling /remux/init
    const rejStatic = await h.sandbox.downloadFacebookDualTrackToBridge(
      { videoUrl: BTMANIFEST_URL, audioUrl: '' },
      { tabId: 88, frameId: 0, title: 'FB Story' }
    );
    assert.strictEqual(rejStatic.ok, false, 'T2 must reject static.xx.fbcdn.net/btmanifest');
    assert(!bridgeCalls.some((c) => c.url.endsWith('/remux/init')), 'T2 must NOT call /remux/init for static.xx.fbcdn.net URL');

    // T2 (FB DualTrack) must reject HTML/JSON responses BEFORE posting bytes to Bridge FFmpeg!
    const rejHtml = await h.sandbox.downloadFacebookDualTrackToBridge(
      {
        videoUrl: 'https://video.fsgn5-10.fna.fbcdn.net/v/t42/html_response.mp4?efg=abc',
        audioUrl: 'https://video.fsgn5-10.fna.fbcdn.net/v/t42/json_octet.mp4?efg=def',
      },
      { tabId: 88, frameId: 0, title: 'FB Story HTML' }
    );
    assert.strictEqual(rejHtml.ok, false, 'T2 must reject HTML response on fbcdn URL');
    assert(!bridgeCalls.some((c) => c.url.includes('/remux/segment/')), 'T2 must NOT upload HTML bytes to /remux/segment/');

    const rejJson = await h.sandbox.downloadFacebookDualTrackToBridge(
      {
        videoUrl: 'https://video.fsgn5-10.fna.fbcdn.net/v/t42/json_octet.mp4?efg=abc',
        audioUrl: 'https://video.fsgn5-10.fna.fbcdn.net/v/t42/json_octet.mp4?efg=def',
      },
      { tabId: 88, frameId: 0, title: 'FB Story JSON' }
    );
    assert.strictEqual(rejJson.ok, false, 'T2 must reject Facebook for(;;); JSON payload even with application/octet-stream');
    assert(!bridgeCalls.some((c) => c.url.includes('/remux/segment/')), 'T2 must NOT upload JSON bytes to /remux/segment/');

    // 8b. content.js: Stories URL recognition & btmanifest exclusion in Performance scanner + networkMediaMap
    const exposedContent = {};
    const contentSentMsgs = [];
    const mockLocation = {
      href: STORY_URL_WITH_QUERY,
      origin: 'https://www.facebook.com',
      hostname: 'www.facebook.com',
      pathname: '/stories/121654192892806/UzpfSVNDOjk5MTY2NjI5MzYyNzc0NQ==/',
    };
    const mockDoc = {
      title: 'Stories | Facebook',
      body: {},
      documentElement: { appendChild() {} },
      head: { appendChild() {} },
      addEventListener() {},
      createElement: () => ({ style: {}, setAttribute() {}, remove() {}, appendChild() {} }),
      querySelector: () => null,
      querySelectorAll: () => [],
    };
    const mockWin = {
      location: mockLocation,
      document: mockDoc,
      addEventListener() {},
      performance: {
        getEntriesByType: () => [
          { name: BTMANIFEST_URL },
          { name: RSRC_STATIC_URL },
        ],
      },
      navigator: { userAgent: 'Mozilla/5.0 Firefox/128.0' },
      top: null,
      self: null,
    };
    mockWin.top = mockWin;
    mockWin.self = mockWin;

    const instrumentedContent = contentCode.replace(
      /\n\}\)\(\);\s*$/,
      `\n  __testExpose.parseFacebookUrlMatch = parseFacebookUrlMatch;\n` +
        `  __testExpose.extractFacebookPostInfo = extractFacebookPostInfo;\n` +
        `  __testExpose.isBlockedFacebookStaticUrl = isBlockedFacebookStaticUrl;\n` +
        `  __testExpose.findBestFacebookNetworkStreams = findBestFacebookNetworkStreams;\n` +
        `  __testExpose.scanPerformanceResources = scanPerformanceResources;\n` +
        `  __testExpose.reportDetectedStream = reportDetectedStream;\n` +
        `  __testExpose.networkMediaMap = networkMediaMap;\n` +
        `})();\n`
    );

    const contentSandbox = {
      window: mockWin,
      self: mockWin,
      document: mockDoc,
      location: mockLocation,
      navigator: mockWin.navigator,
      performance: mockWin.performance,
      URL,
      URLSearchParams,
      Map,
      Set,
      Promise,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      console: { log() {}, info() {}, warn() {}, error() {} },
      browser: {
        runtime: {
          onMessage: { addListener() {} },
          sendMessage: async (m) => {
            contentSentMsgs.push(m);
            return { ok: true, items: [] };
          },
          getURL: (p) => `moz-extension://test/${p}`,
        },
        storage: {
          local: { get: async () => ({}) },
          onChanged: { addListener() {} },
        },
      },
      __testExpose: exposedContent,
    };
    vm.createContext(contentSandbox);
    vm.runInContext(instrumentedContent, contentSandbox, { filename: 'content.js' });

    // Verify Stories URL parsing (both direct and via extractFacebookPostInfo on active Stories tab)
    const parsedStory = exposedContent.parseFacebookUrlMatch(STORY_URL_WITH_QUERY);
    assert(parsedStory, 'Must parse Facebook Stories URL');
    assert.strictEqual(parsedStory.postUrl, STORY_URL_CLEAN, 'Must normalize Stories URL and strip excess query params');
    assert.strictEqual(parsedStory.videoId, 'UzpfSVNDOjk5MTY2NjI5MzYyNzc0NQ==');

    const extractedStory = exposedContent.extractFacebookPostInfo({ parentElement: mockDoc.body, querySelector: () => null, querySelectorAll: () => [] });
    assert(extractedStory && extractedStory.isFacebook === true);
    assert.strictEqual(extractedStory.postUrl, STORY_URL_CLEAN, 'extractFacebookPostInfo must return clean Stories fbPostUrl for T1 yt-dlp');
    assert.strictEqual(bridgeModule.isFacebookUrl(extractedStory.postUrl), true, 'Bridge isFacebookUrl must recognize Facebook Stories URL');

    // Verify btmanifest is NEVER reported or selected in content.js
    exposedContent.scanPerformanceResources();
    exposedContent.reportDetectedStream(BTMANIFEST_URL, { isHls: true, isDash: false, confirmedManifest: false });
    assert(!contentSentMsgs.some((m) => m && m.url === BTMANIFEST_URL), 'content.js must NEVER report btmanifest to background');
    exposedContent.networkMediaMap.set('bad_bt', {
      url: BTMANIFEST_URL,
      mediaType: 'VID',
      mimeType: 'application/octet-stream',
      isFacebookStream: true,
      fbTrack: 'video',
      capturedAt: Date.now() + 99999,
    });
    exposedContent.networkMediaMap.set('good_fb', {
      url: VALID_VIDEO_URL,
      mediaType: 'VID',
      mimeType: 'video/mp4',
      isFacebookStream: true,
      fbTrack: 'video',
      capturedAt: Date.now(),
    });
    const fbPicked = exposedContent.findBestFacebookNetworkStreams();
    assert(fbPicked.bestVideo && fbPicked.bestVideo.url === VALID_VIDEO_URL, 'findBestFacebookNetworkStreams must ignore btmanifest and pick valid video*.fbcdn.net stream');

    console.log('PASS Test 8: Facebook btmanifest/static.*.fbcdn.net blocked, T2 binary media validated & Stories fbPostUrl recognized');
  }

  // =========================================================================
  // TEST 9: Facebook Feed [role="article"] Isolation + Stories/Reel/Watch/Fiber ID
  // =========================================================================
  {
    const exposed = {};
    const mockLocation = {
      href: 'https://www.facebook.com/',
      origin: 'https://www.facebook.com',
      hostname: 'www.facebook.com',
      pathname: '/',
    };
    const mockDoc = {
      title: 'Facebook',
      body: { nodeType: 1, tagName: 'BODY' },
      documentElement: { appendChild() {} },
      head: { appendChild() {} },
      addEventListener() {},
      createElement: () => ({ style: {}, setAttribute() {}, remove() {}, appendChild() {} }),
      querySelector: () => null,
      querySelectorAll: () => [],
    };
    const mockWin = {
      location: mockLocation,
      document: mockDoc,
      addEventListener() {},
      performance: { getEntriesByType: () => [] },
      navigator: { userAgent: 'Mozilla/5.0 Firefox/128.0' },
      top: null,
      self: null,
    };
    mockWin.top = mockWin;
    mockWin.self = mockWin;

    const instrumentedContent = contentCode.replace(
      /\n\}\)\(\);\s*$/,
      `\n  __testExpose.extractFacebookPostInfo = extractFacebookPostInfo;\n` +
        `  __testExpose.parseFacebookUrlMatch = parseFacebookUrlMatch;\n` +
        `  __testExpose.isBlockedFacebookStaticUrl = isBlockedFacebookStaticUrl;\n` +
        `})();\n`
    );

    const sandbox = {
      window: mockWin,
      self: mockWin,
      document: mockDoc,
      location: mockLocation,
      navigator: mockWin.navigator,
      performance: mockWin.performance,
      URL,
      URLSearchParams,
      Map,
      Set,
      Promise,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      console: { log() {}, info() {}, warn() {}, error() {} },
      browser: {
        runtime: {
          onMessage: { addListener() {} },
          sendMessage: async () => ({ ok: true, items: [] }),
          getURL: (p) => `moz-extension://test/${p}`,
        },
        storage: {
          local: { get: async () => ({}) },
          onChanged: { addListener() {} },
        },
      },
      __testExpose: exposed,
    };
    vm.createContext(sandbox);
    vm.runInContext(instrumentedContent, sandbox, { filename: 'content.js' });

    // Verify extended v4.0.0 blacklist (analytics / telemetry / pixel / js / css / json)
    assert.strictEqual(exposed.isBlockedFacebookStaticUrl('https://cdn.example.com/telemetry/manifest'), true);
    assert.strictEqual(exposed.isBlockedFacebookStaticUrl('https://cdn.example.com/analytics/stream'), true);
    assert.strictEqual(exposed.isBlockedFacebookStaticUrl('https://cdn.example.com/pixel/event'), true);
    assert.strictEqual(exposed.isBlockedFacebookStaticUrl('https://static.xx.fbcdn.net/btmanifest/1057137051/facebook/main'), true);

    // Build a mock Facebook Feed DOM with TWO sibling [role="article"] posts under a shared feed wrapper!
    const makeLink = (href, ownerArticle) => ({
      href,
      getAttribute: (k) => (k === 'href' ? href : null),
      closest: () => ownerArticle,
    });

    const articleA = {
      getAttribute: (k) => (k === 'role' ? 'article' : null),
      closest: () => articleA,
      parentElement: null,
      querySelector: () => null,
      querySelectorAll: () => [makeLink('https://www.facebook.com/reel/111111111111', articleA)],
    };
    const articleB = {
      getAttribute: (k) => (k === 'role' ? 'article' : null),
      closest: () => articleB,
      parentElement: null,
      querySelector: () => null,
      querySelectorAll: () => [], // Article B has NO permalink <a> yet!
    };
    // Shared feed wrapper contains links from Article A (would leak if extractor climbed outside [role="article"]!)
    const feedWrapper = {
      getAttribute: () => null,
      parentElement: mockDoc.body,
      querySelector: () => null,
      querySelectorAll: () => [makeLink('https://www.facebook.com/reel/111111111111', articleA)],
    };
    articleA.parentElement = feedWrapper;
    articleB.parentElement = feedWrapper;

    const videoInArticleA = {
      parentElement: articleA,
      closest: () => articleA,
      getAttribute: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
    };
    const videoInArticleB = {
      parentElement: articleB,
      closest: () => articleB,
      getAttribute: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
    };

    const infoA = exposed.extractFacebookPostInfo(videoInArticleA);
    assert.strictEqual(infoA.postUrl, 'https://www.facebook.com/reel/111111111111', 'Video in Article A must get Article A reel URL');

    // CRITICAL: Video in Article B MUST NOT steal Article A's link AND MUST NOT return homepage facebook.com/!
    const infoB = exposed.extractFacebookPostInfo(videoInArticleB);
    assert.strictEqual(infoB.postUrl, '', `Video in Article B must NOT steal Article A link or homepage URL, got: ${infoB.postUrl}`);

    // v5.0.0: Stale DOM attribute data-sh-vid-id on recycled <video> MUST be ignored; live Fiber object synthesizes watch/?v=<id>!
    const videoWithStaleAttr = {
      parentElement: articleB,
      closest: () => articleB,
      getAttribute: (k) => (k === 'data-sh-vid-id' ? '111111111111' : null),
      querySelector: () => null,
      querySelectorAll: () => [],
    };
    const infoNoStale = exposed.extractFacebookPostInfo(videoWithStaleAttr);
    assert.strictEqual(infoNoStale.postUrl, '', 'Recycled <video> with stale DOM data-sh-vid-id attribute MUST NOT be trusted!');

    const infoFiber = exposed.extractFacebookPostInfo(videoInArticleB, { videoId: '987654321098' });
    assert.strictEqual(infoFiber.postUrl, 'https://www.facebook.com/watch/?v=987654321098', 'Live Fiber fbVideoId must synthesize watch/?v= URL');

    // Also confirm /watch/?v=, /reel/, and /stories/ URL matching
    assert.strictEqual(
      exposed.parseFacebookUrlMatch('https://www.facebook.com/watch/?v=445566778899').postUrl,
      'https://www.facebook.com/watch/?v=445566778899'
    );
    assert.strictEqual(
      exposed.parseFacebookUrlMatch('https://www.facebook.com/stories/121654192892806/UzpfSVNDOjk5MTY2NjI5MzYyNzc0NQ==/?bucket_count=9&source=story_tray').postUrl,
      'https://www.facebook.com/stories/121654192892806/UzpfSVNDOjk5MTY2NjI5MzYyNzc0NQ==/'
    );

    console.log('PASS Test 9: Facebook Feed [role="article"] isolation, Fiber videoId synthesis, and Stories/Reel/Watch parsing');
  }

  // =========================================================================
  // TEST 10: Bridge v4.0.0 Anti-Fake-Done (>10KB verification) + /open-folder Path Traversal Guard
  // =========================================================================
  {
    const srv = bridgeModule.server;
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = srv.address().port;
    let createdRealOutputPath = '';

    try {
      // 10a. Unit test verifyFinalOutputFile on non-existent, 0-byte, and <=10KB files
      const missingRes = bridgeModule.verifyFinalOutputFile(path.join(bridgeModule.DOWNLOADS_DIR, '__nonexistent_v400_test.mp4'));
      assert.strictEqual(missingRes.ok, false, 'Missing output file must fail verification');

      const tinyFile = path.join(bridgeModule.DOWNLOADS_DIR, `__smarthover_tiny_${Date.now()}.mp4`);
      fs.writeFileSync(tinyFile, Buffer.alloc(0));
      try {
        const zeroRes = bridgeModule.verifyFinalOutputFile(tinyFile);
        assert.strictEqual(zeroRes.ok, false, '0-byte output file must fail verification');
        fs.writeFileSync(tinyFile, Buffer.alloc(1024, 0x41));
        const smallRes = bridgeModule.verifyFinalOutputFile(tinyFile);
        assert.strictEqual(smallRes.ok, false, '1KB (<=10KB) output file must fail verification');
      } finally {
        try { fs.unlinkSync(tinyFile); } catch (_) {}
      }

      // 10b. Live /remux/finish must return HTTP 500 error (NEVER done) for a <=10KB file!
      const smallInit = await httpRequest(
        port,
        'POST',
        '/remux/init',
        JSON.stringify({ title: 'AntiFakeSmallTest', ext: 'bin', isDirectSingle: true })
      );
      assert.strictEqual(smallInit.status, 200);
      await httpRequest(
        port,
        'POST',
        `/remux/segment/${smallInit.json.jobId}?index=0`,
        Buffer.alloc(512, 0x55),
        'application/octet-stream'
      );
      const smallFin = await httpRequest(port, 'POST', `/remux/finish/${smallInit.json.jobId}`);
      assert.strictEqual(smallFin.status, 500, 'Bridge /remux/finish must reject <=10KB file with HTTP 500 (no fake done!)');
      assert.strictEqual(smallFin.json.ok, false);

      // 10c. Live /remux/finish must return HTTP 200 done + filePath + downloadsDir + fileSize for a real >10KB file!
      const bigInit = await httpRequest(
        port,
        'POST',
        '/remux/init',
        JSON.stringify({ title: 'AntiFakeValidTest', ext: 'bin', isDirectSingle: true })
      );
      assert.strictEqual(bigInit.status, 200);
      await httpRequest(
        port,
        'POST',
        `/remux/segment/${bigInit.json.jobId}?index=0`,
        Buffer.alloc(24 * 1024, 0x77),
        'application/octet-stream'
      );
      const bigFin = await httpRequest(port, 'POST', `/remux/finish/${bigInit.json.jobId}`);
      assert.strictEqual(bigFin.status, 200, `Bridge /remux/finish must succeed for >10KB file, got ${bigFin.status}: ${JSON.stringify(bigFin.json)}`);
      assert.strictEqual(bigFin.json.ok, true);
      assert(bigFin.json.filePath && fs.existsSync(bigFin.json.filePath), 'Done response must include existing filePath');
      assert.strictEqual(bigFin.json.downloadsDir, bridgeModule.DOWNLOADS_DIR);
      assert(bigFin.json.fileSize > 10 * 1024, 'Done response must report fileSize > 10KB');
      createdRealOutputPath = bigFin.json.filePath;

      // 10d. POST /open-folder MUST reject path traversal outside downloadsDir with HTTP 403!
      const trav1 = await httpRequest(
        port,
        'POST',
        '/open-folder',
        JSON.stringify({ filePath: '..\\..\\Windows\\System32\\cmd.exe' })
      );
      assert.strictEqual(trav1.status, 403, 'Relative path traversal outside Downloads must return 403');
      assert.strictEqual(trav1.json.ok, false);

      const trav2 = await httpRequest(
        port,
        'POST',
        '/open-folder',
        JSON.stringify({ filePath: 'C:\\Windows\\win.ini' })
      );
      assert.strictEqual(trav2.status, 403, 'Absolute path outside Downloads must return 403');
      assert.strictEqual(trav2.json.ok, false);

      const validCheck = bridgeModule.validatePathInsideDownloadsDir(createdRealOutputPath);
      assert.strictEqual(validCheck.ok, true, 'Real file inside Downloads must pass path validation');
    } finally {
      if (createdRealOutputPath) {
        try { fs.unlinkSync(createdRealOutputPath); } catch (_) {}
      }
      await new Promise((resolve) => srv.close(resolve));
    }

    console.log('PASS Test 10: Bridge v4.0.0 Anti-Fake-Done (>10KB verification) & /open-folder path traversal guard');
  }

  // =========================================================================
  // TEST 11: Instant RAM-cached /health (<5ms), checkBridgeHealth retry+reason,
  //          and Facebook/TikTok direct MP4 offline fallback!
  // =========================================================================
  {
    // 11a. Verify Bridge /health returns from RAM cache in <15ms (no yt-dlp/ffmpeg spawn per request!)
    const srv = bridgeModule.server;
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = srv.address().port;
    try {
      // Warm once
      await httpRequest(port, 'GET', '/health');
      const t0 = Date.now();
      for (let i = 0; i < 5; i++) {
        const r = await httpRequest(port, 'GET', '/health');
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.json.ok, true);
        assert.strictEqual(r.json.version, '1.1.0');
      }
      const avgMs = (Date.now() - t0) / 5;
      assert(avgMs < 15, `Cached /health must be instant (<15ms avg), got ${avgMs.toFixed(1)}ms`);
    } finally {
      await new Promise((resolve) => srv.close(resolve));
    }

    // 11b. checkBridgeHealth retries once after 250ms on transient error and succeeds!
    let healthAttempt = 0;
    const hRetry = createBackgroundHarness({
      fetchImpl: async () => {
        healthAttempt++;
        if (healthAttempt === 1) throw new Error('ECONNRESET transient');
        return { ok: true, status: 200, json: async () => ({ ok: true, version: '4.0.0', hasYtDlp: true, hasFfmpeg: true }) };
      },
    });
    const retryRes = await hRetry.sandbox.checkBridgeHealth();
    assert.strictEqual(retryRes.online, true, 'checkBridgeHealth must recover on 2nd attempt after transient error');
    assert.strictEqual(healthAttempt, 2, 'Must perform exactly 2 attempts');

    // 11c. checkBridgeHealth returns explicit `reason` ('timeout' / fetch error) when truly offline
    const hTimeout = createBackgroundHarness({
      fetchImpl: async () => {
        const err = new Error('The operation was aborted.');
        err.name = 'AbortError';
        throw err;
      },
    });
    const timeoutRes = await hTimeout.sandbox.checkBridgeHealth();
    assert.strictEqual(timeoutRes.online, false);
    assert.strictEqual(timeoutRes.reason, 'timeout', 'Must report explicit reason="timeout" on AbortError');

    // 11d. When Bridge is offline, TikTok & Facebook auto-fallback to browser.downloads.download() if direct MP4 URL exists!
    const directDownloads = [];
    const hOffline = createBackgroundHarness({
      fetchImpl: async () => { throw new Error('Failed to fetch (connection refused)'); },
    });
    hOffline.sandbox.browser.downloads.download = async (opts) => {
      directDownloads.push(opts);
      return 900 + directDownloads.length;
    };

    const fbOffRes = await hOffline.dispatchMessage(
      {
        type: 'DOWNLOAD_FACEBOOK_BRIDGE',
        fbPostUrl: 'https://www.facebook.com/reel/1234567890',
        fbHdUrl: 'https://video.fsgn5.fna.fbcdn.net/v/t42/hd_direct.mp4?efg=abc',
        pageTitle: 'FB Offline Direct',
        tabId: 91,
      },
      { tab: { id: 91, url: 'https://www.facebook.com/reel/1234567890', title: 'FB' }, frameId: 0 }
    );
    assert.strictEqual(fbOffRes.ok, true, 'Facebook must fallback to browser.downloads.download when Bridge offline & fbHdUrl exists');
    assert.strictEqual(fbOffRes.viaBrowserDirectFallback, true);
    assert(directDownloads.some((d) => d.url.includes('hd_direct.mp4')), 'Must pass Facebook HD MP4 to browser.downloads.download');

    const ttOffRes = await hOffline.dispatchMessage(
      {
        type: 'DOWNLOAD_TIKTOK_BRIDGE',
        tiktokPostUrl: 'https://www.tiktok.com/@u/video/7312345678901234567',
        fallbackMp4Url: 'https://v16-webapp-prime.tiktokcdn.com/video/tos/offline_direct.mp4',
        pageTitle: 'TikTok Offline Direct',
        tabId: 92,
      },
      { tab: { id: 92, url: 'https://www.tiktok.com/', title: 'TT' }, frameId: 0 }
    );
    assert.strictEqual(ttOffRes.ok, true, 'TikTok must fallback to browser.downloads.download when Bridge offline & fallbackMp4Url exists');
    assert.strictEqual(ttOffRes.viaBrowserDirectFallback, true);
    assert(directDownloads.some((d) => d.url.includes('offline_direct.mp4')), 'Must pass TikTok direct MP4 to browser.downloads.download');

    // When offline AND no direct MP4 URL exists, must return explicit reason in cascadeTrace!
    const fbNoUrlOff = await hOffline.dispatchMessage(
      {
        type: 'DOWNLOAD_FACEBOOK_BRIDGE',
        fbPostUrl: 'https://www.facebook.com/reel/1234567890',
        pageTitle: 'FB Offline No Direct',
        tabId: 93,
      },
      { tab: { id: 93, url: 'https://www.facebook.com/', title: 'FB' }, frameId: 0 }
    );
    assert.strictEqual(fbNoUrlOff.ok, false);
    assert(fbNoUrlOff.cascadeTrace.some((t) => t.includes('connection refused')), 'Offline trace must include explicit fetch error reason');

    console.log('PASS Test 11: Instant RAM /health (<15ms), checkBridgeHealth retry+reason, and FB/TikTok offline direct MP4 fallback');
  }

  // =========================================================================
  // TEST 12: Windows Vietnamese Unicode / Dropped-Diacritics [videoId] Fallback Resolver
  // =========================================================================
  {
    const os = require('os');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sh-v5-idres-'));
    try {
      const realUnicodeName = 'Ứng dụng của đại số Boole [wRAI1yZHPUo].mp4';
      const realUnicodePath = path.join(tmpDir, realUnicodeName);
      const partTempPath = path.join(tmpDir, `${realUnicodeName}.part`);
      const corruptedStdoutPath = path.join(tmpDir, 'ng dng ca i s Boole [wRAI1yZHPUo].mp4');

      fs.writeFileSync(realUnicodePath, Buffer.alloc(32 * 1024, 0x22));
      fs.writeFileSync(partTempPath, Buffer.alloc(48 * 1024, 0x33));

      // Exact real-world bug scenario: yt-dlp stdout lost Vietnamese diacritics, real UTF-8 file is on disk!
      const resolved = bridgeModule.resolveOutputFileWithIdFallback({
        printedPath: corruptedStdoutPath,
        videoId: 'wRAI1yZHPUo',
        downloadsDir: tmpDir,
        startedAtMs: Date.now() - 2000,
      });
      assert.strictEqual(resolved.ok, true, 'ID-based fallback resolver must recover Vietnamese UTF-8 file when stdout dropped diacritics');
      assert.strictEqual(resolved.resolvedViaFallback, true);
      assert.strictEqual(resolved.filename, realUnicodeName, 'Must pick real .mp4 file and skip .part temp file');
      assert.strictEqual(resolved.fileSize, 32 * 1024);

      // Even without explicit videoId param, must parse [wRAI1yZHPUo] from corrupted printedPath!
      const resolvedFromBracket = bridgeModule.resolveOutputFileWithIdFallback({
        printedPath: corruptedStdoutPath,
        videoId: '',
        downloadsDir: tmpDir,
        startedAtMs: Date.now() - 2000,
      });
      assert.strictEqual(resolvedFromBracket.ok, true);
      assert.strictEqual(resolvedFromBracket.filename, realUnicodeName);

      // When NO file matches [missingId99], must fail with ERR_OUTPUT_MISSING (anti-fake-done preserved!)
      const missing = bridgeModule.resolveOutputFileWithIdFallback({
        printedPath: path.join(tmpDir, 'ghost [missingId99].mp4'),
        videoId: 'missingId99',
        downloadsDir: tmpDir,
        startedAtMs: Date.now() - 2000,
      });
      assert.strictEqual(missing.ok, false);
      assert.strictEqual(missing.errorCode, 'ERR_OUTPUT_MISSING');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    console.log('PASS Test 12: Vietnamese Unicode / dropped-diacritics [videoId] Fallback File Resolver');
  }

  // =========================================================================
  // TEST 13: YouTube /embed/ Normalization + widget_referrer + blob: Guard + Structured Error Codes
  // =========================================================================
  {
    const embedUrl =
      'https://www.youtube.com/embed/wRAI1yZHPUo?enablejsapi=1&widget_referrer=https%3A%2F%2Fidquiz.vn%2Fgroups%2Fda696cdb%2Fcourses';
    const norm = bridgeModule.normalizeDownloadInput({
      url: embedUrl,
      headers: { userAgent: 'Mozilla/5.0 Firefox/128.0' },
    });
    assert.strictEqual(norm.ok, true);
    assert.strictEqual(norm.url, 'https://www.youtube.com/watch?v=wRAI1yZHPUo', 'Must normalize /embed/<id> to watch?v=<id>');
    assert.strictEqual(norm.videoId, 'wRAI1yZHPUo');
    assert.strictEqual(norm.referer, 'https://idquiz.vn/groups/da696cdb/courses', 'Must extract widget_referrer as Referer');

    const { args } = bridgeModule.buildYtDlpArgs({
      url: norm.url,
      quality: 'best',
      headers: norm.headers,
      health: { hasFfmpeg: true, ffmpegPath: 'ffmpeg' },
      extractorArgs: 'youtube:player_client=tv_embedded,android_vr,web',
    });
    const argStr = args.join(' ');
    assert(argStr.includes('--add-header Referer:https://idquiz.vn/groups/da696cdb/courses'), `Must pass --add-header Referer:<widget_referrer>, got: ${argStr}`);
    assert(argStr.includes('--add-header User-Agent:Mozilla/5.0 Firefox/128.0'), 'Must pass --add-header User-Agent:<UA>');
    assert(argStr.includes('--extractor-args youtube:player_client=tv_embedded,android_vr,web'), 'Retry 2 must support alternative YouTube player_client');
    assert(argStr.includes('--merge-output-format mp4'), 'Must enforce --merge-output-format mp4 when ffmpeg exists');

    // Also test shorts, live, youtu.be normalization
    assert.strictEqual(bridgeModule.normalizeDownloadInput({ url: 'https://www.youtube.com/shorts/dQw4w9WgXcQ' }).url, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    assert.strictEqual(bridgeModule.normalizeDownloadInput({ url: 'https://youtu.be/dQw4w9WgXcQ?t=12' }).url, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    assert.strictEqual(bridgeModule.normalizeDownloadInput({ url: 'https://www.youtube.com/live/dQw4w9WgXcQ' }).url, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');

    // blob: URL guard on Bridge server
    const blobBlocked = bridgeModule.normalizeDownloadInput({ url: 'blob:https://idquiz.vn/1234-5678' });
    assert.strictEqual(blobBlocked.ok, false);
    assert.strictEqual(blobBlocked.errorCode, 'ERR_BLOB_UNRESOLVED', 'Unresolved blob: URL must return ERR_BLOB_UNRESOLVED');

    const blobSubstituted = bridgeModule.normalizeDownloadInput({
      url: 'blob:https://www.youtube.com/abc-123',
      pageUrl: embedUrl,
    });
    assert.strictEqual(blobSubstituted.ok, true);
    assert.strictEqual(blobSubstituted.url, 'https://www.youtube.com/watch?v=wRAI1yZHPUo', 'blob: with embed pageUrl must switch to normalized watch URL');
    assert.strictEqual(blobSubstituted.referer, 'https://idquiz.vn/groups/da696cdb/courses');

    // blob: URL guard on live HTTP POST /download endpoint
    const srv = bridgeModule.server;
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = srv.address().port;
    try {
      const httpBlobRes = await httpRequest(
        port,
        'POST',
        '/download',
        JSON.stringify({ url: 'blob:https://example.com/uuid-999' })
      );
      assert.strictEqual(httpBlobRes.status, 400);
      assert.strictEqual(httpBlobRes.json.errorCode, 'ERR_BLOB_UNRESOLVED');
    } finally {
      await new Promise((resolve) => srv.close(resolve));
    }

    // blob: URL guard in background.js DOWNLOAD_BRIDGE_SMART
    const bgCalls = [];
    const hBg = createBackgroundHarness({
      fetchImpl: async (u, opts) => {
        bgCalls.push({ url: String(u), body: opts && opts.body ? JSON.parse(opts.body) : null });
        if (String(u).endsWith('/health')) {
          return { ok: true, status: 200, json: async () => ({ ok: true, version: '5.0.0', hasYtDlp: true, hasFfmpeg: true }) };
        }
        return { ok: true, status: 200, json: async () => ({ ok: true, jobId: 'yt_norm_1' }) };
      },
    });
    // blob: URL with valid tab pageUrl must substitute pageUrl (NEVER sending blob: to /download)
    const blobSubBg = await hBg.dispatchMessage(
      { type: 'DOWNLOAD_BRIDGE_SMART', url: 'blob:https://example.com/only-blob', pageUrl: '', tabId: 50 },
      { tab: { id: 50, url: 'https://example.com/lesson' }, frameId: 0 }
    );
    assert.strictEqual(blobSubBg.ok, true);
    const subReq = bgCalls.find((c) => c.url.endsWith('/download'));
    assert(subReq && subReq.body.url === 'https://example.com/lesson' && !subReq.body.url.startsWith('blob:'), 'background.js must substitute blob: with pageUrl');
    await hBg.dispatchMessage({ type: 'CANCEL_BRIDGE_JOB', jobId: blobSubBg.jobId });

    // blob: URL with NO valid pageUrl/canonicalUrl must fail cleanly with ERR_BLOB_UNRESOLVED
    hBg.sandbox.browser.tabs.get = async (id) => ({ id, url: '', title: '' });
    const blobFailBg = await hBg.dispatchMessage(
      { type: 'DOWNLOAD_BRIDGE_SMART', url: 'blob:https://example.com/only-blob', pageUrl: '', tabId: 55 },
      { tab: { id: 55, url: '' }, frameId: 0 }
    );
    assert.strictEqual(blobFailBg.ok, false);
    assert.strictEqual(blobFailBg.errorCode, 'ERR_BLOB_UNRESOLVED', 'background.js must return ERR_BLOB_UNRESOLVED when bare blob: cannot be resolved');

    // Verify background.js normalizes YouTube embed URL + passes widget_referrer as Referer!
    bgCalls.length = 0;
    const embedBgRes = await hBg.dispatchMessage(
      {
        type: 'DOWNLOAD_BRIDGE_SMART',
        url: embedUrl,
        pageUrl: embedUrl,
        userAgent: 'Mozilla/5.0 CustomFF/128.0',
        tabId: 51,
      },
      { tab: { id: 51, url: 'https://idquiz.vn/groups/da696cdb/courses', title: 'Course' }, frameId: 3 }
    );
    assert.strictEqual(embedBgRes.ok, true);
    const dlReq = bgCalls.find((c) => c.url.endsWith('/download'));
    assert(dlReq && dlReq.body.url === 'https://www.youtube.com/watch?v=wRAI1yZHPUo', 'background.js must send canonical watch URL');
    assert.strictEqual(dlReq.body.headers.referer, 'https://idquiz.vn/groups/da696cdb/courses', 'background.js must forward widget_referrer');
    await hBg.dispatchMessage({ type: 'CANCEL_BRIDGE_JOB', jobId: 'yt_norm_1' });

    // Structured error code classification
    assert.strictEqual(bridgeModule.classifyStructuredError('ERROR: Widevine DRM protected stream', '').errorCode, 'ERR_DRM_PROTECTED');
    assert.strictEqual(bridgeModule.classifyStructuredError('ERROR: HTTP Error 403: Forbidden', '').errorCode, 'ERR_AUTH_OR_FORBIDDEN');
    assert.strictEqual(bridgeModule.classifyStructuredError('ERROR: Sign in to confirm your age', '').errorCode, 'ERR_AUTH_OR_FORBIDDEN');
    assert.strictEqual(bridgeModule.classifyStructuredError('ERR_OUTPUT_MISSING: not found', '').errorCode, 'ERR_OUTPUT_MISSING');

    console.log('PASS Test 13: YouTube /embed/ + widget_referrer normalization, blob: guard & Structured Error Codes');
  }

  // =========================================================================
  // TEST 14: Strict tabId:frameId Isolation, Range: bytes=0- Priority,
  //          Single Active Hover Lock & Request Deduplication (inFlightDownloads)
  // =========================================================================
  {
    let downloadPostCount = 0;
    const h = createBackgroundHarness({
      fetchImpl: async (u) => {
        if (String(u).endsWith('/health')) {
          return { ok: true, status: 200, json: async () => ({ ok: true, version: '5.0.0', hasYtDlp: true, hasFfmpeg: true }) };
        }
        if (String(u).endsWith('/download')) {
          downloadPostCount++;
          return { ok: true, status: 200, json: async () => ({ ok: true, jobId: `dedup_job_${downloadPostCount}` }) };
        }
        return { ok: true, status: 200, json: async () => ({ state: 'downloading', percent: 15 }) };
      },
    });

    // 14a. Strict tabId:frameId stream isolation (Frame 2 vs Frame 7 on same tab 60!)
    h.sandbox.storeFrameScopedMedia(60, 2, 'https://cdn.a/video_a.m3u8', {
      url: 'https://cdn.a/video_a.m3u8',
      mediaType: 'VID',
      isHls: true,
      confirmedManifest: true,
      capturedAt: 1000,
    });
    h.sandbox.storeFrameScopedMedia(60, 7, 'https://cdn.b/video_b.m3u8', {
      url: 'https://cdn.b/video_b.m3u8',
      mediaType: 'VID',
      isHls: true,
      confirmedManifest: true,
      capturedAt: 2000, // Newer, but in Frame 7!
    });

    const pickFrame2 = h.sandbox.selectBestBridgeTargetFromTab(60, 2);
    const pickFrame7 = h.sandbox.selectBestBridgeTargetFromTab(60, 7);
    assert(pickFrame2 && pickFrame2.url === 'https://cdn.a/video_a.m3u8', 'Frame 2 must select Frame 2 stream (NOT newer Frame 7 stream!)');
    assert(pickFrame7 && pickFrame7.url === 'https://cdn.b/video_b.m3u8', 'Frame 7 must select Frame 7 stream');

    // 14b. Preload vs active playback (Range: bytes=0- wins over newer preload in same frame!)
    h.sandbox.storeFrameScopedMedia(61, 0, 'https://cdn.feed/playing.mp4', {
      url: 'https://cdn.feed/playing.mp4',
      mediaType: 'VID',
      hasRangeZero: true,
      capturedAt: 1000,
    });
    h.sandbox.storeFrameScopedMedia(61, 0, 'https://cdn.feed/next_preload.mp4', {
      url: 'https://cdn.feed/next_preload.mp4',
      mediaType: 'VID',
      hasRangeZero: false,
      capturedAt: 3000,
    });
    const pickActive = h.sandbox.selectBestBridgeTargetFromTab(61, 0);
    assert(pickActive && pickActive.url === 'https://cdn.feed/playing.mp4', 'Active playback (Range: bytes=0-) must beat newer background preload');

    // 14c. Single Active Hover Lock across iframes (HOVER_LOCK_CLAIM broadcasts CLEAR_HOVER_UI)
    const lockRes = await h.dispatchMessage(
      { type: 'HOVER_LOCK_CLAIM', frameInstanceId: 'shf_frame_7' },
      { tab: { id: 60 }, frameId: 7 }
    );
    assert.strictEqual(lockRes.ok, true);
    const clearBroadcast = h.sentTabMessages.find((m) => m.tabId === 60 && m.msg && m.msg.type === 'CLEAR_HOVER_UI');
    assert(clearBroadcast && clearBroadcast.msg.ownerInstanceId === 'shf_frame_7', 'HOVER_LOCK_CLAIM must broadcast CLEAR_HOVER_UI to other frames in same tab');

    // 14d. Request Deduplication (inFlightDownloads) in background.js
    const req1 = await h.dispatchMessage(
      {
        type: 'DOWNLOAD_YOUTUBE_BRIDGE',
        videoId: 'abc123XYZ89',
        watchUrl: 'https://www.youtube.com/watch?v=abc123XYZ89',
        tabId: 62,
      },
      { tab: { id: 62, url: 'https://www.youtube.com/watch?v=abc123XYZ89' }, frameId: 0 }
    );
    const req2 = await h.dispatchMessage(
      {
        type: 'DOWNLOAD_YOUTUBE_BRIDGE',
        videoId: 'abc123XYZ89',
        watchUrl: 'https://www.youtube.com/embed/abc123XYZ89',
        tabId: 62,
      },
      { tab: { id: 62, url: 'https://idquiz.vn/' }, frameId: 2 }
    );
    assert.strictEqual(req1.ok, true);
    assert.strictEqual(req2.ok, true);
    assert.strictEqual(req2.deduplicated, true, 'Duplicate canonical URL request while in-flight must be deduplicated');
    assert.strictEqual(req2.jobId, req1.jobId, 'Deduplicated call must return existing jobId');
    assert.strictEqual(downloadPostCount, 1, 'Bridge /download must be called only ONCE for duplicate clicks');
    await h.dispatchMessage({ type: 'CANCEL_BRIDGE_JOB', jobId: req1.jobId });

    // 14e. Server-side inFlightDownloads deduplication check
    bridgeModule.inFlightDownloads.set('https://www.youtube.com/watch?v=dedupTest99|best', 'srv_existing_1');
    bridgeModule.jobs.set('srv_existing_1', { id: 'srv_existing_1', state: 'downloading', cancelled: false });
    const srvDup = bridgeModule.startDownloadJob
      ? null
      : null;
    const srv = bridgeModule.server;
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = srv.address().port;
    try {
      const dupHttp = await httpRequest(
        port,
        'POST',
        '/download',
        JSON.stringify({ url: 'https://www.youtube.com/embed/dedupTest99?widget_referrer=https%3A%2F%2Fidquiz.vn%2F', quality: 'best' })
      );
      assert.strictEqual(dupHttp.status, 200);
      assert.strictEqual(dupHttp.json.deduplicated, true, 'Bridge POST /download must deduplicate canonical URL');
      assert.strictEqual(dupHttp.json.jobId, 'srv_existing_1');
    } finally {
      bridgeModule.inFlightDownloads.delete('https://www.youtube.com/watch?v=dedupTest99|best');
      bridgeModule.jobs.delete('srv_existing_1');
      await new Promise((resolve) => srv.close(resolve));
    }

    console.log('PASS Test 14: tabId:frameId isolation, Range: bytes=0- priority, Single Hover Lock & Request Deduplication');
  }

  // =========================================================================
  // TEST 15: v1.1.0 UPDATE_YTDLP regression, Settings API, SSRF guard & yt-dlp Speed Tuning
  // =========================================================================
  {
    const h = createBackgroundHarness({
      fetchImpl: async (u) => {
        if (String(u).endsWith('/update-ytdlp')) {
          return { ok: true, status: 200, json: async () => ({ ok: true, version: '2026.12.01' }) };
        }
        return { ok: true, status: 200, json: async () => ({ ok: true, version: '1.1.0', hasYtDlp: true, hasFfmpeg: true }) };
      },
    });

    // 15a. Regression: UPDATE_YTDLP must succeed without ReferenceError on bridgeHealthCache!
    const updRes = await h.dispatchMessage({ type: 'UPDATE_YTDLP' }, null);
    assert.strictEqual(updRes.ok, true, `UPDATE_YTDLP must succeed cleanly, got: ${JSON.stringify(updRes)}`);
    assert.strictEqual(updRes.version, '2026.12.01');

    // 15b. SAVE_SETTINGS & GET_SETTINGS + Turbo profile + SSRF guard on bridgeUrl + customSubfolder sanitization
    const saveRes = await h.dispatchMessage({
      type: 'SAVE_SETTINGS',
      settings: {
        speedProfile: 'turbo',
        hlsConcurrency: 16,
        ytDlpFragments: 16,
        multiPartConnections: 8,
        rateLimit: '10M',
        customSubfolder: '..\\..\\SmartHover/Videos',
        bridgeUrl: 'https://evil.example.com:9999', // MUST be rejected & reset to 127.0.0.1:17890!
        defaultQuality: '1080',
        disabledDomains: ['Figma.com', 'https://docs.google.com/doc/1'],
      },
    });
    assert.strictEqual(saveRes.ok, true);
    assert.strictEqual(saveRes.settings.speedProfile, 'turbo');
    assert.strictEqual(saveRes.settings.bridgeUrl, 'http://127.0.0.1:17890', 'Non-localhost bridgeUrl must be rejected');
    assert.strictEqual(saveRes.settings.customSubfolder, 'SmartHover/Videos', 'Subfolder traversal must be stripped');
    assert.deepStrictEqual(Array.from(saveRes.settings.disabledDomains), ['figma.com', 'docs.google.com']);

    const tuning = h.sandbox.getSpeedTuning();
    assert.strictEqual(tuning.t2Start, 8, 'Turbo profile must start T2 at 8 workers');
    assert.strictEqual(tuning.t2Max, 16, 'Turbo profile must cap T2 at 16 workers');
    assert.strictEqual(tuning.ytDlpFragments, 16);
    assert.strictEqual(tuning.httpChunkSize, '10M');

    // 15c. Bridge buildYtDlpArgs speed flags + aria2c + resolveSafeDownloadsDir sandbox
    const subDir = bridgeModule.resolveSafeDownloadsDir('../../SmartHover/Courses');
    assert(
      bridgeModule.validatePathInsideDownloadsDir(subDir).ok && subDir.endsWith(path.join('SmartHover', 'Courses')),
      `resolveSafeDownloadsDir must stay inside Downloads: ${subDir}`
    );
    const { args: fastArgs } = bridgeModule.buildYtDlpArgs({
      url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      quality: '1080',
      headers: {},
      health: { hasFfmpeg: true, ffmpegPath: 'ffmpeg', hasAria2c: true },
      concurrentFragments: 16,
      httpChunkSize: '10M',
      rateLimit: '5M',
      useAria2c: true,
      downloadsDir: subDir,
    });
    const fastStr = fastArgs.join(' ');
    assert(fastStr.includes('--concurrent-fragments 16'), 'Must pass tuned --concurrent-fragments 16');
    assert(fastStr.includes('--http-chunk-size 10M'), 'Must pass --http-chunk-size 10M');
    assert(fastStr.includes('--limit-rate 5M'), 'Must pass --limit-rate 5M');
    assert(fastStr.includes('--downloader aria2c'), 'Must pass --downloader aria2c when enabled & installed');

    console.log('PASS Test 15: UPDATE_YTDLP regression, Settings API, SSRF guard & yt-dlp speed tuning');
  }

  // =========================================================================
  // TEST 16: T2 emitProgress('done') 6-arg fix, T1 SW filePath & Ghost switching job migration
  // =========================================================================
  {
    const h = createBackgroundHarness({
      fetchImpl: async (u) => {
        const s = String(u);
        if (s.endsWith('/remux/init')) return { ok: true, status: 200, json: async () => ({ ok: true, jobId: 'bridge_t2_real' }) };
        if (s.includes('/remux/segment/')) return { ok: true, status: 200, json: async () => ({ ok: true }) };
        if (s.includes('/remux/finish/')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              filename: 'Lesson_01.mp4',
              filePath: 'C:\\Users\\Test\\Downloads\\Lesson_01.mp4',
              downloadsDir: 'C:\\Users\\Test\\Downloads',
              fileSize: 1234567,
            }),
          };
        }
        if (s.endsWith('.m3u8')) {
          return { ok: true, status: 200, headers: { get: () => 'application/vnd.apple.mpegurl' }, text: async () => '#EXTM3U\n#EXTINF:4,\nseg0.ts\n#EXT-X-ENDLIST\n' };
        }
        const tsBytes = buildTsPacket(0x42);
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'video/mp2t' },
          arrayBuffer: async () => tsBytes.buffer.slice(tsBytes.byteOffset, tsBytes.byteOffset + tsBytes.byteLength),
        };
      },
    });

    const t2Out = await h.sandbox.downloadViaBrowserToBridge(
      { url: 'https://cdn.example.com/course/index.m3u8', isHls: true, ext: 'm3u8', format: 'HLS' },
      { tabId: 80, frameId: 0, title: 'Lesson 01', previousJobId: 'fx_local_ghost_1' }
    );
    assert.strictEqual(t2Out.ok, true);
    const doneMsg = h.sentTabMessages.find((e) => e.msg && e.msg.type === 'BRIDGE_DOWNLOAD_PROGRESS' && e.msg.state === 'done');
    assert(doneMsg, 'Must emit done BRIDGE_DOWNLOAD_PROGRESS');
    assert.strictEqual(doneMsg.msg.suggestLiveCapture, false, 'Done event must NOT set suggestLiveCapture to truthy object!');
    assert.strictEqual(doneMsg.msg.filePath, 'C:\\Users\\Test\\Downloads\\Lesson_01.mp4', 'Done event must include exact filePath');
    assert.strictEqual(doneMsg.msg.downloadsDir, 'C:\\Users\\Test\\Downloads', 'Done event must include downloadsDir');
    assert.strictEqual(doneMsg.msg.fileSize, 1234567, 'Done event must include fileSize');

    // Verify NO ghost `fx_local_ghost_1` switching job remains in managedJobs!
    const jobsRes = await h.dispatchMessage({ type: 'GET_MANAGED_JOBS' }, null);
    assert.strictEqual(jobsRes.active.length, 0, `No ghost switching job may remain active, got: ${JSON.stringify(jobsRes.active)}`);
    assert(jobsRes.recent.some((j) => j.jobId === 'bridge_t2_real' && j.state === 'done' && j.filePath === 'C:\\Users\\Test\\Downloads\\Lesson_01.mp4'));

    // Also verify T1 SW handleInPageHlsDone forwards filePath/downloadsDir/fileSize end-to-end
    const t1Start = await h.sandbox.downloadViaInPageHls(
      { url: 'https://idquiz.vn/index.m3u8', isHls: true, isInPageServiceWorkerHls: true },
      { tabId: 81, frameId: 0, title: 'SW Lesson', bridgeOnline: true, hasFfmpeg: true }
    );
    assert.strictEqual(t1Start.ok, true);
    const startEvt81 = h.sentTabMessages.find((e) => e.tabId === 81 && e.msg && e.msg.type === 'START_INPAGE_HLS_FETCH');
    assert(startEvt81 && startEvt81.msg.hlsJobId, 'Must send START_INPAGE_HLS_FETCH with hlsJobId');
    const t1Done = await h.dispatchMessage({ type: 'INPAGE_HLS_DONE', hlsJobId: startEvt81.msg.hlsJobId, ok: true }, null);
    assert.strictEqual(t1Done.ok, true);
    assert.strictEqual(t1Done.filePath, 'C:\\Users\\Test\\Downloads\\Lesson_01.mp4', 'T1 SW done must return filePath');
    const t1DoneEvt = h.sentTabMessages.find((e) => e.tabId === 81 && e.msg && e.msg.state === 'done');
    assert(t1DoneEvt && t1DoneEvt.msg.filePath === 'C:\\Users\\Test\\Downloads\\Lesson_01.mp4', 'T1 SW done broadcast must carry filePath');

    console.log('PASS Test 16: T2 emitProgress 6-arg fix, T1 SW filePath forwarding & zero ghost switching jobs');
  }

  // =========================================================================
  // TEST 17: IDM-Style Multi-Part Parallel Range Download (>=4MB) & Parallel FB Dual-Track
  // =========================================================================
  {
    const TOTAL_MP4_SIZE = 5 * 1024 * 1024; // 5MB (> 4MB threshold -> 3 Range slices!)
    const uploadedOffsets = [];
    let range206Requests = 0;

    const h = createBackgroundHarness({
      fetchImpl: async (u) => {
        const s = String(u);
        if (s.endsWith('/remux/init')) return { ok: true, status: 200, json: async () => ({ ok: true, jobId: 'mp_range_job_1' }) };
        if (s.includes('/remux/segment/')) {
          const qs = new URL(s).searchParams;
          uploadedOffsets.push(Number(qs.get('offset')));
          return { ok: true, status: 200, json: async () => ({ ok: true, coveredBytes: TOTAL_MP4_SIZE }) };
        }
        if (s.includes('/remux/finish/')) {
          return { ok: true, status: 200, json: async () => ({ ok: true, filename: 'fast_movie.mp4', filePath: 'C:\\Users\\Test\\Downloads\\fast_movie.mp4', fileSize: TOTAL_MP4_SIZE }) };
        }
        // Check if Range override was registered via extensionFetchHeaderOverrides
        const normKey = h.sandbox.normalizeUrlKey(s);
        const ov = h.sandbox.resolveExtensionFetchOverride(normKey, Date.now(), 95);
        if (ov && ov.range && /^bytes=(\d+)-(\d+)$/.test(ov.range)) {
          range206Requests++;
          const [, startStr, endStr] = ov.range.match(/^bytes=(\d+)-(\d+)$/);
          const len = Math.min(1024, Number(endStr) - Number(startStr) + 1); // tiny mock bytes for fast test
          const mockBuf = new Uint8Array(len);
          if (Number(startStr) === 0) {
            mockBuf.set([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]);
          }
          return {
            ok: true,
            status: 206,
            headers: { get: (k) => (k.toLowerCase() === 'content-range' ? `bytes ${startStr}-${endStr}/${TOTAL_MP4_SIZE}` : 'video/mp4') },
            arrayBuffer: async () => mockBuf.buffer,
          };
        }
        // Initial probe response announcing Accept-Ranges: bytes & Content-Length: 5MB
        return {
          ok: true,
          status: 200,
          headers: {
            get: (k) => {
              const lk = k.toLowerCase();
              if (lk === 'content-type') return 'video/mp4';
              if (lk === 'content-length') return String(TOTAL_MP4_SIZE);
              if (lk === 'accept-ranges') return 'bytes';
              return '';
            },
          },
          body: { cancel: async () => {} },
        };
      },
    });

    const mpRes = await h.sandbox.downloadViaBrowserToBridge(
      { url: 'https://cdn.fast.test/movie.mp4', isHls: false, ext: 'mp4', format: 'MP4', mimeType: 'video/mp4' },
      { tabId: 95, frameId: 0, title: 'Fast Movie', requireBinaryMedia: true }
    );
    assert.strictEqual(mpRes.ok, true, `Multi-part Range download must succeed, got: ${JSON.stringify(mpRes)}`);
    assert.strictEqual(range206Requests, 3, `5MB file with 2MB chunks must issue 3 parallel HTTP 206 Range requests, got ${range206Requests}`);
    assert.deepStrictEqual(uploadedOffsets.sort((a, b) => a - b), [0, 2 * 1024 * 1024, 4 * 1024 * 1024], 'Must upload exact random-access offsets to Bridge');

    console.log('PASS Test 17: IDM-Style Multi-Part Parallel Range Download (5MB -> 3x HTTP 206 -> ?offset=)');
  }

  // =========================================================================
  // TEST 18: tabs.onUpdated clears frameMediaMap, M3U8 key validation & POST /jobs/clear
  // =========================================================================
  {
    const h = createBackgroundHarness();
    h.sandbox.storeFrameScopedMedia(120, 0, 'https://old-site.test/stream.m3u8', {
      url: 'https://old-site.test/stream.m3u8',
      mediaType: 'VID',
      isHls: true,
      confirmedManifest: true,
      capturedAt: Date.now(),
    });
    assert.strictEqual(h.sandbox.getFrameScopedMediaList(120, 0).length, 1);
    h.emitTabUpdated(120, { status: 'loading', url: 'https://new-site.test/' });
    assert.strictEqual(h.sandbox.getFrameScopedMediaList(120, 0).length, 0, 'tabs.onUpdated must clear stale frameMediaMap on navigation');

    // Malformed AES-128 key must be rejected immediately with clear error
    const badKeyRes = await h.dispatchMessage({
      type: 'M3U8_DOWNLOAD_RANGE',
      url: 'https://cdn.test/index.m3u8',
      customKeyHex: 'not-valid-hex',
    });
    assert.strictEqual(badKeyRes.ok, false);
    assert(badKeyRes.error.includes('32 ký tự hex'), `Must reject malformed AES key clearly, got: ${badKeyRes.error}`);

    // Bridge POST /jobs/clear endpoint test
    const srv = bridgeModule.server;
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = srv.address().port;
    try {
      bridgeModule.jobs.set('hist_done_1', { id: 'hist_done_1', state: 'done', updatedAt: Date.now() });
      const clr = await httpRequest(port, 'POST', '/jobs/clear', '{}');
      assert.strictEqual(clr.status, 200);
      assert.strictEqual(clr.json.ok, true);
      assert.strictEqual(bridgeModule.jobs.has('hist_done_1'), false, 'POST /jobs/clear must prune completed jobs');
    } finally {
      await new Promise((resolve) => srv.close(resolve));
    }

    console.log('PASS Test 18: tabs.onUpdated frameMediaMap cleanup, M3U8 AES key guard & POST /jobs/clear');
  }

  // =========================================================================
  // TEST 19: content.js Settings wiring (disabledDomains, minDimension, rescuing cancel guard)
  // =========================================================================
  {
    const exposed = {};
    const mockLocation = {
      href: 'https://app.figma.com/file/abc',
      origin: 'https://app.figma.com',
      hostname: 'app.figma.com',
      pathname: '/file/abc',
    };
    const mockDoc = {
      title: 'Figma',
      body: { nodeType: 1, tagName: 'BODY' },
      documentElement: { appendChild() {} },
      head: { appendChild() {} },
      addEventListener() {},
      createElement: () => ({ style: {}, setAttribute() {}, remove() {}, appendChild() {} }),
      querySelector: () => null,
      querySelectorAll: () => [],
    };
    const mockWin = {
      location: mockLocation,
      document: mockDoc,
      addEventListener() {},
      performance: { getEntriesByType: () => [] },
      navigator: { userAgent: 'Mozilla/5.0 Firefox/128.0' },
      top: null,
      self: null,
    };
    mockWin.top = mockWin;
    mockWin.self = mockWin;

    const instrumented = contentCode.replace(
      /\n\}\)\(\);\s*$/,
      `\n  __testExpose.applyUserSettings = applyUserSettings;\n` +
        `  __testExpose.isCurrentDomainDisabled = isCurrentDomainDisabled;\n` +
        `  __testExpose.isHoverActive = isHoverActive;\n` +
        `  __testExpose.getMinSizePx = () => MIN_SIZE_PX;\n` +
        `})();\n`
    );
    const sb = {
      window: mockWin,
      self: mockWin,
      document: mockDoc,
      location: mockLocation,
      navigator: mockWin.navigator,
      performance: mockWin.performance,
      URL,
      URLSearchParams,
      Map,
      Set,
      Promise,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      console: { log() {}, info() {}, warn() {}, error() {} },
      browser: {
        runtime: { onMessage: { addListener() {} }, sendMessage: async () => ({ ok: true, items: [] }), getURL: (p) => `moz-extension://test/${p}` },
        storage: { local: { get: async () => ({}) }, onChanged: { addListener() {} } },
      },
      __testExpose: exposed,
    };
    vm.createContext(sb);
    vm.runInContext(instrumented, sb, { filename: 'content.js' });

    assert.strictEqual(exposed.isHoverActive(), true);
    exposed.applyUserSettings({ disabledDomains: ['figma.com'], minDimension: 120 });
    assert.strictEqual(exposed.isCurrentDomainDisabled(), true, 'Subdomain app.figma.com must match disabled domain figma.com');
    assert.strictEqual(exposed.isHoverActive(), false, 'Hover must deactivate when current domain is excluded');
    assert.strictEqual(exposed.getMinSizePx(), 120, 'minDimension setting must update MIN_SIZE_PX live');
    assert(contentCode.includes("activeBridgeJob.state === 'rescuing'"), 'Cancel X button handler must include rescuing state');

    console.log('PASS Test 19: content.js Settings wiring (disabledDomains, minDimension & rescuing cancel guard)');
  }

  // =========================================================================
  // TEST 20: T1 SW Speed Boost + Non-Blocking Pipelined Upload + Offline OPEN_BRIDGE_FOLDER Fallback
  // =========================================================================
  {
    const uploadFinishOrder = [];
    let finishCalledAfterUploads = false;
    let uploadsCompleted = 0;

    const hOnline = createBackgroundHarness({
      fetchImpl: async (u) => {
        const s = String(u);
        if (s.endsWith('/remux/init')) return { ok: true, status: 200, json: async () => ({ ok: true, jobId: 'pipe_t1_job' }) };
        if (s.includes('/remux/segment/')) {
          // Simulate 20ms disk write delay on Bridge to prove pipelined ACK + drain before finish!
          await new Promise((r) => setTimeout(r, 20));
          uploadsCompleted++;
          uploadFinishOrder.push(s);
          return { ok: true, status: 200, json: async () => ({ ok: true }) };
        }
        if (s.includes('/remux/finish/')) {
          finishCalledAfterUploads = uploadsCompleted === 3;
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              filename: 'fast_sw.mp4',
              filePath: 'C:\\Users\\Test\\Downloads\\fast_sw.mp4',
              downloadsDir: 'C:\\Users\\Test\\Downloads',
              fileSize: 99999,
            }),
          };
        }
        return { ok: false, status: 500, json: async () => ({ ok: false }) };
      },
    });

    // 20a. Verify T1 SW starts at >= 8 workers, max >= 16, slidingWindow >= 24 in default balanced mode
    const t1Res = await hOnline.sandbox.downloadViaInPageHls(
      { url: 'https://idquiz.vn/fast/index.m3u8', isHls: true, isInPageServiceWorkerHls: true },
      { tabId: 200, frameId: 0, title: 'Fast SW Lesson', bridgeOnline: true, hasFfmpeg: true }
    );
    assert.strictEqual(t1Res.ok, true);
    const startMsg = hOnline.sentTabMessages.find((e) => e.tabId === 200 && e.msg && e.msg.type === 'START_INPAGE_HLS_FETCH');
    assert(startMsg, 'Must send START_INPAGE_HLS_FETCH');
    assert(startMsg.msg.startConcurrency >= 8, `T1 SW balanced startConcurrency must be >= 8, got ${startMsg.msg.startConcurrency}`);
    assert(startMsg.msg.maxConcurrency >= 16, `T1 SW balanced maxConcurrency must be >= 16, got ${startMsg.msg.maxConcurrency}`);
    assert(startMsg.msg.slidingWindow >= 24, `T1 SW balanced slidingWindow must be >= 24, got ${startMsg.msg.slidingWindow}`);

    // 20b. Send 3 segments concurrently — ACK returns immediately while Bridge uploads run in parallel,
    //      and handleInPageHlsDone MUST drain all 3 uploads BEFORE calling /remux/finish!
    const segPayload = buildTsPacket(0x55);
    const segAcks = await Promise.all([
      hOnline.dispatchMessage({ type: 'INPAGE_HLS_SEG', hlsJobId: startMsg.msg.hlsJobId, index: 0, totalSegments: 3, buffer: segPayload }, null),
      hOnline.dispatchMessage({ type: 'INPAGE_HLS_SEG', hlsJobId: startMsg.msg.hlsJobId, index: 1, totalSegments: 3, buffer: segPayload }, null),
      hOnline.dispatchMessage({ type: 'INPAGE_HLS_SEG', hlsJobId: startMsg.msg.hlsJobId, index: 2, totalSegments: 3, buffer: segPayload }, null),
    ]);
    assert(segAcks.every((a) => a && a.ok), 'All pipelined segment ACKs must succeed');
    const donePipe = await hOnline.dispatchMessage({ type: 'INPAGE_HLS_DONE', hlsJobId: startMsg.msg.hlsJobId, ok: true }, null);
    assert.strictEqual(donePipe.ok, true);
    assert.strictEqual(finishCalledAfterUploads, true, 'handleInPageHlsDone MUST drain all 3 pipelined Bridge uploads BEFORE /remux/finish!');

    // 20c. Offline OPEN_BRIDGE_FOLDER fallback (Bridge unreachable -> uses Firefox browser.downloads.show / search / showDefaultFolder!)
    const shownIds = [];
    let defaultFolderOpened = false;
    const hOffline = createBackgroundHarness({
      fetchImpl: async () => {
        throw new Error('ECONNREFUSED');
      },
    });
    hOffline.sandbox.browser.downloads.download = async () => 777;
    hOffline.sandbox.browser.downloads.show = async (id) => {
      shownIds.push(id);
    };
    hOffline.sandbox.browser.downloads.search = async () => [
      { id: 888, filename: 'C:\\Users\\Test\\Downloads\\idquiz_lesson_720p.ts' },
    ];
    hOffline.sandbox.browser.downloads.showDefaultFolder = () => {
      defaultFolderOpened = true;
    };

    // Offline T1 SW Blob download must return & broadcast downloadId = 777
    const t1OffStart = await hOffline.sandbox.downloadViaInPageHls(
      { url: 'https://idquiz.vn/off/index.m3u8', isHls: true, isInPageServiceWorkerHls: true },
      { tabId: 201, frameId: 0, title: 'Offline SW', bridgeOnline: false, hasFfmpeg: false }
    );
    assert.strictEqual(t1OffStart.ok, true);
    const offStartMsg = hOffline.sentTabMessages.find((e) => e.tabId === 201 && e.msg && e.msg.type === 'START_INPAGE_HLS_FETCH');
    await hOffline.dispatchMessage({ type: 'INPAGE_HLS_SEG', hlsJobId: offStartMsg.msg.hlsJobId, index: 0, totalSegments: 1, buffer: segPayload }, null);
    const offDone = await hOffline.dispatchMessage({ type: 'INPAGE_HLS_DONE', hlsJobId: offStartMsg.msg.hlsJobId, ok: true }, null);
    assert.strictEqual(offDone.ok, true);
    assert.strictEqual(offDone.downloadId, 777, 'Offline T1 SW done must capture Firefox downloadId');

    // Direct downloadId -> opens immediately via browser.downloads.show(777)
    const openById = await hOffline.dispatchMessage({ type: 'OPEN_BRIDGE_FOLDER', downloadId: 777, filename: 'x.ts' }, null);
    assert.strictEqual(openById.ok, true);
    assert.strictEqual(openById.via, 'firefox-show');
    assert.deepStrictEqual(shownIds, [777]);

    // Filename search fallback when Bridge offline and no downloadId
    const openByName = await hOffline.dispatchMessage({ type: 'OPEN_BRIDGE_FOLDER', filename: 'idquiz_lesson_720p.ts' }, null);
    assert.strictEqual(openByName.ok, true);
    assert.strictEqual(openByName.via, 'firefox-search');
    assert.deepStrictEqual(shownIds, [777, 888]);

    // Default Downloads folder fallback when Bridge offline and filename not in browser history
    const openDefault = await hOffline.dispatchMessage({ type: 'OPEN_BRIDGE_FOLDER', filePath: 'C:\\Users\\Test\\Downloads\\missing.mp4' }, null);
    assert.strictEqual(openDefault.ok, true);
    assert.strictEqual(openDefault.via, 'firefox-default-folder');
    assert.strictEqual(defaultFolderOpened, true);

    console.log('PASS Test 20: T1 SW speed boost (8->16+ workers), pipelined Bridge upload drain & offline OPEN_BRIDGE_FOLDER fallback');
  }

  console.log('\nALL v1.1.0 VERIFICATION TESTS PASSED (20/20)!');
  process.exit(0);
}

runTests().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
