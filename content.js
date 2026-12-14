/**
 * SmartHover Media Downloader — Content Script (Firefox MV3)
 *
 * Responsibilities:
 * 1. Multi-layer Smart Detection Engine (all_frames: true — supports YouTube Embed iframes):
 *    - Overlay piercing via document.elementsFromPoint(x, y) (+ open shadow roots)
 *    - Highest-quality extraction (srcset, <picture>, data-original, data-src, CSS background-image)
 *    - YouTube Embed detection (/embed/<ID>), clean watch URL copy, & DASH Video/Audio pairing
 *    - Network sniffer synchronization with background.js (MP4/WEBM/HLS/googlevideo)
 * 2. Ultra-Compact Mini Pill Shadow DOM Hover UI:
 *    - <= 26px height, 2px 6px padding, 11px font, top: 6px / right: 6px
 *    - Short badge (720p / 1080p / WEBP), 14x14px SVG icon buttons, 0.65 -> 1.0 hover opacity
 *    - No distracting heavy outline box
 * 3. Firefox-safe blob: & <canvas> -> ArrayBuffer transfer to background.js
 * 4. Full DOM media scanner for Popup Dashboard
 */

(function () {
  'use strict';

  if (window.__SMARTHOVER_MEDIA_INITIALIZED__) return;
  window.__SMARTHOVER_MEDIA_INITIALIZED__ = true;

  let MIN_SIZE_PX = 48;
  const MIN_AUDIO_HEIGHT_PX = 24;
  const MOUSEMOVE_THROTTLE_MS = 50;
  const HIDE_DELAY_MS = 450;
  const HOST_ID = 'smarthover-media-host';
  const FRAME_INSTANCE_ID = `shf_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

  // -------------------------------------------------------------------------
  // State
  // -------------------------------------------------------------------------

  let hoverEnabled = true;
  const CONTENT_SETTING_KEYS = [
    'hoverEnabled',
    'minDimension',
    'defaultQuality',
    'pillPosition',
    'pillOpacity',
    'showHighlightBox',
    'showToasts',
    'hotkeyEnabled',
    'hotkeyCombo',
    'disabledDomains',
  ];
  let userSettings = {
    hoverEnabled: true,
    minDimension: 48,
    defaultQuality: 'best',
    pillPosition: 'top-right',
    pillOpacity: 0.65,
    showHighlightBox: true,
    showToasts: true,
    hotkeyEnabled: true,
    hotkeyCombo: 'Alt+D',
    disabledDomains: [],
  };

  function isCurrentDomainDisabled() {
    const list = Array.isArray(userSettings.disabledDomains) ? userSettings.disabledDomains : [];
    if (list.length === 0) return false;
    const host = (window.location && window.location.hostname ? window.location.hostname : '').toLowerCase();
    if (!host) return false;
    for (const raw of list) {
      const dom = String(raw || '').trim().toLowerCase();
      if (!dom) continue;
      if (host === dom || host.endsWith(`.${dom}`)) return true;
    }
    return false;
  }

  function isHoverActive() {
    return Boolean(hoverEnabled && !isCurrentDomainDisabled());
  }

  function applyUserSettings(patch) {
    if (!patch || typeof patch !== 'object') return;
    if (typeof patch.hoverEnabled === 'boolean') {
      userSettings.hoverEnabled = patch.hoverEnabled;
      hoverEnabled = patch.hoverEnabled;
    }
    if (patch.minDimension !== undefined) {
      const n = parseInt(patch.minDimension, 10);
      if (Number.isFinite(n)) {
        userSettings.minDimension = Math.min(400, Math.max(16, n));
        MIN_SIZE_PX = userSettings.minDimension;
      }
    }
    if (typeof patch.defaultQuality === 'string' && ['best', '1080', '720', '480', 'audio'].includes(patch.defaultQuality)) {
      userSettings.defaultQuality = patch.defaultQuality;
    }
    if (typeof patch.pillPosition === 'string' && ['top-right', 'top-left', 'bottom-right', 'bottom-left'].includes(patch.pillPosition)) {
      userSettings.pillPosition = patch.pillPosition;
    }
    if (patch.pillOpacity !== undefined) {
      const op = parseFloat(patch.pillOpacity);
      if (Number.isFinite(op)) userSettings.pillOpacity = Math.min(1, Math.max(0.25, op));
    }
    if (typeof patch.showHighlightBox === 'boolean') userSettings.showHighlightBox = patch.showHighlightBox;
    if (typeof patch.showToasts === 'boolean') userSettings.showToasts = patch.showToasts;
    if (typeof patch.hotkeyEnabled === 'boolean') userSettings.hotkeyEnabled = patch.hotkeyEnabled;
    if (patch.hotkeyCombo === 'Alt+D' || patch.hotkeyCombo === 'Alt+Shift+D') {
      userSettings.hotkeyCombo = patch.hotkeyCombo;
    }
    if (Array.isArray(patch.disabledDomains)) {
      userSettings.disabledDomains = patch.disabledDomains;
    }
    if (uiRefs && uiRefs.toolbar) {
      uiRefs.toolbar.style.setProperty('--sh-pill-opacity', String(userSettings.pillOpacity));
    }
    if (!userSettings.showHighlightBox) {
      hideTargetHighlightBox();
    }
    if (!isHoverActive()) {
      hideHoverUIImmediately();
    }
  }

  function pruneMapSize(map, maxEntries) {
    if (!map || map.size <= maxEntries) return;
    const excess = map.size - maxEntries;
    let i = 0;
    for (const k of map.keys()) {
      map.delete(k);
      if (++i >= excess) break;
    }
  }

  function pruneSetSize(set, maxEntries) {
    if (!set || set.size <= maxEntries) return;
    const excess = set.size - maxEntries;
    let i = 0;
    for (const v of set.values()) {
      set.delete(v);
      if (++i >= excess) break;
    }
  }
  /** @type {Map<string, object>} */
  const networkMediaMap = new Map();
  /** @type {Map<string, { width: number, height: number }>} */
  const bgMetaCache = new Map();
  /** @type {Map<string, HTMLCanvasElement>} */
  const scannedCanvasRegistry = new Map();

  let shadowHost = null;
  let shadowRoot = null;
  let uiRefs = null;

  let activeTargetEl = null;
  let activeMediaInfo = null;
  let isPointerInToolbar = false;
  let hideTimerId = null;
  let lastMoveTs = 0;
  let trailingMoveTimer = null;
  let lastPointer = { x: 0, y: 0 };
  let scrollRepositionPending = false;
  let dlFeedbackTimer = null;
  let audioFeedbackTimer = null;
  let ytdlpFeedbackTimer = null;
  let copyFeedbackTimer = null;
  let toastTimer = null;

  /** Active Local Companion Bridge download state for live Mini Pill progress */
  let activeBridgeJob = null;
  /** Job IDs immediately cancelled by user so late progress messages never re-lock UI */
  const cancelledBridgeJobIds = new Set();

  /** Tier-2 Zero-Request Live Stream Capture state */
  let liveCaptureState = {
    active: false,
    state: 'idle', // 'idle' | 'recording' | 'merging'
    mbText: '0.0 MB',
    suggestHighlight: false,
  };

  let isPointerInToast = false;

  /** Track resource URLs already scanned via Performance API */
  const perfReportedUrls = new Set();

  /** SPA lesson-switch tracking (no F5 needed on SPAs like idquiz.vn) */
  let lastKnownPageUrl = window.location.href;
  let spaNavigationEpochTs = 0;
  let lastObservedVideoSrc = '';

  function markSpaNavigation(newUrl, ts = Date.now()) {
    if (!newUrl || newUrl === lastKnownPageUrl) return;
    lastKnownPageUrl = newUrl;
    spaNavigationEpochTs = ts;
    lastObservedVideoSrc = '';
    // Notify background.js so stale previous-lesson streams don't shadow the new SPA lesson
    browser.runtime
      .sendMessage({
        type: 'SPA_ROUTE_CHANGED',
        pageUrl: newUrl,
        spaEpochTs: ts,
      })
      .catch(() => {});
  }

  function syncSpaStateFromLocationOrVideo(videoEl) {
    if (window.location.href !== lastKnownPageUrl) {
      markSpaNavigation(window.location.href, Date.now());
    }
    if (videoEl && !isYouTubeFrame() && !isTikTokFrame()) {
      const curSrc = videoEl.currentSrc || videoEl.getAttribute('src') || '';
      if (curSrc && lastObservedVideoSrc && curSrc !== lastObservedVideoSrc) {
        spaNavigationEpochTs = Date.now();
        browser.runtime
          .sendMessage({
            type: 'SPA_ROUTE_CHANGED',
            pageUrl: window.location.href,
            spaEpochTs: spaNavigationEpochTs,
          })
          .catch(() => {});
      }
      if (curSrc) lastObservedVideoSrc = curSrc;
    }
  }

  // -------------------------------------------------------------------------
  // Page Hook (#EXTM3U / <MPD) & Performance Resource Stream Scanner
  // -------------------------------------------------------------------------

  const PERF_STREAM_RE = /(?:m3u8|mpd|playlist|master|hls|manifest|stream)/i;
  const PERF_STATIC_EXT_RE = /\.(?:js|mjs|cjs|css|html|htm|json|png|jpe?g|webp|gif|svg|avif|bmp|ico|woff2?|ttf|otf|map|vtt|srt|pdf)(?:$|\?)/i;

  // v4.0.0: Live <video> Registry (MutationObserver + Set<HTMLVideoElement>) for IDM-grade hit-testing
  const trackedVideoElements = new Set();
  const socialTikTokMetaMap = new Map(); // tiktokId -> { id, postUrl, author, title, playUrls[] }
  const socialFbMetaMap = new Map();     // fbVideoId -> { videoId, hdUrl, sdUrl, dashVideoUrl, dashAudioUrl, postUrl, storyId, title }
  const socialExtraMetaMap = new Map();  // mediaKey -> { platform, mediaId, postUrl, videoUrl, hlsUrl }
  const hlsVariantsMap = new Map();      // normUrl -> [{ url, label, height, bandwidth }]
  const pendingFiberProbes = new Map();  // reqId -> { resolve, timer }
  let fiberProbeSeq = 0;

  function registerVideoNode(node) {
    if (!node || node.nodeType !== 1) return;
    if (node.tagName === 'VIDEO') {
      trackedVideoElements.add(node);
      return;
    }
    if (typeof node.querySelectorAll === 'function') {
      const vids = node.querySelectorAll('video');
      for (const v of vids) trackedVideoElements.add(v);
    }
  }

  function unregisterVideoNode(node) {
    if (!node || node.nodeType !== 1) return;
    if (node.tagName === 'VIDEO') {
      trackedVideoElements.delete(node);
      return;
    }
    if (typeof node.querySelectorAll === 'function') {
      const vids = node.querySelectorAll('video');
      for (const v of vids) trackedVideoElements.delete(v);
    }
  }

  let videoObserverActive = false;
  let lastVideoDomSyncTs = 0;

  function getAllLiveVideos() {
    for (const v of Array.from(trackedVideoElements)) {
      if (!v || !v.isConnected) trackedVideoElements.delete(v);
    }
    const now = Date.now();
    // Avoid full DOM querySelectorAll('video') on every mousemove when MutationObserver is actively tracking
    if (!videoObserverActive || trackedVideoElements.size === 0 || now - lastVideoDomSyncTs > 2000) {
      lastVideoDomSyncTs = now;
      try {
        const domVids = document.querySelectorAll('video');
        for (const v of domVids) {
          if (v && v.isConnected) trackedVideoElements.add(v);
        }
      } catch (_) {}
    }
    return Array.from(trackedVideoElements);
  }

  function initLiveVideoObserver() {
    if (typeof MutationObserver !== 'function') return;
    try {
      const existing = document.querySelectorAll('video');
      for (const v of existing) trackedVideoElements.add(v);
      const obs = new MutationObserver((mutations) => {
        for (const m of mutations) {
          if (m.addedNodes) {
            for (const n of m.addedNodes) registerVideoNode(n);
          }
          if (m.removedNodes) {
            for (const n of m.removedNodes) unregisterVideoNode(n);
          }
        }
      });
      const root = document.documentElement || document.body;
      if (root) {
        obs.observe(root, { childList: true, subtree: true });
        videoObserverActive = true;
      }
    } catch (_) {}
  }

  // v5.0.0: Ephemeral in-memory Fiber snapshots keyed by <video>, strictly invalidated on src/location change (NO sticky DOM attributes!)
  const ephemeralFiberMap = typeof WeakMap === 'function' ? new WeakMap() : new Map();
  const EPHEMERAL_FIBER_TTL_MS = 1200;

  function getVideoLiveSrcKey(videoEl) {
    if (!videoEl) return '';
    try {
      return `${videoEl.currentSrc || ''}|${videoEl.getAttribute ? (videoEl.getAttribute('src') || '') : ''}|${window.location.href || ''}`;
    } catch (_) {
      return '';
    }
  }

  function readFreshVideoIdentity(videoEl) {
    if (!videoEl) return null;
    try {
      const snap = ephemeralFiberMap.get(videoEl);
      if (!snap || !snap.result) return null;
      if (Date.now() - snap.capturedAt > EPHEMERAL_FIBER_TTL_MS) {
        ephemeralFiberMap.delete(videoEl);
        return null;
      }
      if (snap.srcKey !== getVideoLiveSrcKey(videoEl)) {
        ephemeralFiberMap.delete(videoEl);
        return null;
      }
      return snap.result;
    } catch (_) {
      return null;
    }
  }

  function probeVideoFiberIdentity(videoEl, timeoutMs = 120, forceFresh = false) {
    if (!videoEl || typeof videoEl.setAttribute !== 'function' || isYouTubeFrame()) {
      return Promise.resolve(null);
    }
    if (!forceFresh) {
      const fresh = readFreshVideoIdentity(videoEl);
      if (fresh && fresh.videoId && (fresh.hdUrl || fresh.postUrl || (fresh.playUrls && fresh.playUrls[0]))) {
        return Promise.resolve(fresh);
      }
    }
    const reqId = `shfp_${++fiberProbeSeq}_${Date.now()}`;
    const srcKeyAtProbe = getVideoLiveSrcKey(videoEl);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingFiberProbes.delete(reqId);
        try { videoEl.removeAttribute('data-sh-probe-id'); } catch (_) {}
        resolve(readFreshVideoIdentity(videoEl));
      }, timeoutMs);
      pendingFiberProbes.set(reqId, {
        resolve: (res) => {
          if (res && typeof res === 'object') {
            try {
              ephemeralFiberMap.set(videoEl, {
                result: res,
                srcKey: srcKeyAtProbe,
                capturedAt: Date.now(),
              });
            } catch (_) {}
          }
          resolve(res || null);
        },
        timer,
      });
      try {
        videoEl.setAttribute('data-sh-probe-id', reqId);
        window.postMessage({ __smarthoverFiberProbe: true, reqId }, '*');
      } catch (_) {
        clearTimeout(timer);
        pendingFiberProbes.delete(reqId);
        resolve(null);
      }
    });
  }

  function resolveLiveCanonicalPageUrl() {
    try {
      const canonicalEl = document.querySelector && document.querySelector('link[rel="canonical"]');
      const canonicalHref = canonicalEl && (canonicalEl.href || (canonicalEl.getAttribute && canonicalEl.getAttribute('href')));
      if (canonicalHref && /^https?:/i.test(canonicalHref)) {
        return canonicalHref;
      }
      const ogEl = document.querySelector && document.querySelector('meta[property="og:url"]');
      const ogContent = ogEl && ogEl.getAttribute && ogEl.getAttribute('content');
      if (ogContent && /^https?:/i.test(ogContent)) {
        return ogContent;
      }
    } catch (_) {}
    return window.location.href || '';
  }

  function reportDetectedStream(url, { isHls = true, isDash = false, confirmedManifest = false, isInPageServiceWorkerHls = false, frameOrigin = '', capturedAt = 0 } = {}) {
    if (!url || !/^https?:/i.test(url)) return;
    if (url.includes('googlevideo.com') || url.includes('youtube.com')) return;
    if (isBlockedFacebookStaticUrl(url) || isFbcdnUrl(url)) return;

    const nowTs = capturedAt || Date.now();
    const key = normalizeUrlKey(url);
    const existing = networkMediaMap.get(key);
    const shouldUpgrade =
      !existing ||
      (confirmedManifest && !existing.confirmedManifest) ||
      (isInPageServiceWorkerHls && !existing.isInPageServiceWorkerHls) ||
      (isInPageServiceWorkerHls && nowTs > (existing.capturedAt || existing.timestamp || 0) + 1200);

    if (shouldUpgrade) {
      // Never let a single .ts/.m4s segment shadow a confirmed HLS playlist
      if (confirmedManifest && isHls) {
        for (const [k, v] of networkMediaMap.entries()) {
          if (v && (v.isSegment || /\.(?:ts|m4s)(?:$|[?#&])/i.test(v.url || ''))) {
            networkMediaMap.delete(k);
          }
        }
      }
      const localItem = {
        url,
        mediaType: 'VID',
        format: isDash ? 'DASH' : 'HLS',
        ext: isDash ? 'mpd' : 'm3u8',
        mimeType: isDash ? 'application/dash+xml' : 'application/vnd.apple.mpegurl',
        size: (existing && existing.size) || null,
        isHls,
        isDashManifest: isDash,
        confirmedManifest: Boolean(confirmedManifest || (existing && existing.confirmedManifest)),
        isInPageServiceWorkerHls: Boolean(isInPageServiceWorkerHls || (existing && existing.isInPageServiceWorkerHls)),
        frameOrigin: frameOrigin || (existing && existing.frameOrigin) || window.location.origin,
        isHeuristicStream: !confirmedManifest,
        isSegment: false,
        isYouTube: false,
        requestReferer: window.location.href,
        source: isInPageServiceWorkerHls ? 'SW-HLS' : (confirmedManifest ? 'HLS-HOOK' : 'PERF'),
        timestamp: nowTs,
        capturedAt: nowTs,
      };
      networkMediaMap.set(key, localItem);
      browser.runtime
        .sendMessage({
          type: 'CONTENT_STREAM_DETECTED',
          url,
          isHls,
          isDash,
          confirmedManifest: localItem.confirmedManifest,
          isInPageServiceWorkerHls: localItem.isInPageServiceWorkerHls,
          frameOrigin: localItem.frameOrigin,
          capturedAt: nowTs,
          pageUrl: window.location.href,
        })
        .catch(() => {});
    }
  }

  function scanPerformanceResources() {
    if (isYouTubeFrame() || !window.performance || typeof performance.getEntriesByType !== 'function') return;
    try {
      const entries = performance.getEntriesByType('resource');
      for (const entry of entries) {
        const name = entry && entry.name;
        if (!name || perfReportedUrls.has(name) || !/^https?:/i.test(name)) continue;
        if (isBlockedFacebookStaticUrl(name) || isFbcdnUrl(name)) continue;
        if (!PERF_STREAM_RE.test(name)) continue;
        try {
          if (PERF_STATIC_EXT_RE.test(new URL(name).pathname)) continue;
        } catch (_) {
          continue;
        }
        perfReportedUrls.add(name);
        pruneSetSize(perfReportedUrls, 250);
        const isDash = /\.mpd(?:$|[?#&])/i.test(name) || /dash/i.test(name);
        reportDetectedStream(name, { isHls: !isDash, isDash, confirmedManifest: /\.m3u8(?:$|[?#&])/i.test(name) || isDash });
      }
    } catch (_) {
      // ignore
    }
  }

  let streamPort = null;

  function getOrConnectStreamPort() {
    if (streamPort) return streamPort;
    if (!browser.runtime || typeof browser.runtime.connect !== 'function') return null;
    try {
      const port = browser.runtime.connect({ name: 'sh-stream-port' });
      port.onMessage.addListener((ack) => {
        if (!ack || typeof ack.type !== 'string') return;
        if (ack.type === 'PORT_HLS_ACK') {
          window.postMessage(
            {
              __smarthoverHlsAck: true,
              hlsJobId: ack.hlsJobId || '',
              seq: ack.seq,
              ok: Boolean(ack.ok),
              aborted: Boolean(ack.aborted),
              error: ack.error || '',
            },
            '*'
          );
        } else if (ack.type === 'PORT_RANGE_ACK') {
          window.postMessage(
            {
              __smarthoverRangeAck: true,
              fetchJobId: ack.fetchJobId || '',
              seq: ack.seq,
              ok: Boolean(ack.ok),
              aborted: Boolean(ack.aborted),
              error: ack.error || '',
            },
            '*'
          );
        }
      });
      port.onDisconnect.addListener(() => {
        if (streamPort === port) streamPort = null;
      });
      streamPort = port;
      return port;
    } catch (_) {
      streamPort = null;
      return null;
    }
  }

  function postViaStreamPort(payload) {
    const port = getOrConnectStreamPort();
    if (!port) return false;
    try {
      port.postMessage(payload);
      return true;
    } catch (_) {
      streamPort = null;
      return false;
    }
  }

  function installPageStreamHook() {
    if (isYouTubeFrame()) return;

    window.addEventListener('message', (event) => {
      if (event.source !== window || !event.data) return;
      if (event.data.__smarthoverSpaNav) {
        markSpaNavigation(event.data.url || window.location.href, event.data.timestamp || Date.now());
        return;
      }
      if (event.data.__smarthoverFiberResult) {
        const reqId = String(event.data.reqId || '');
        const waiter = pendingFiberProbes.get(reqId);
        if (waiter) {
          clearTimeout(waiter.timer);
          pendingFiberProbes.delete(reqId);
          waiter.resolve(event.data.result || null);
        }
        return;
      }
      if (event.data.__smarthoverSocialMeta) {
        const plat = event.data.platform;
        const list = Array.isArray(event.data.items) ? event.data.items : [];
        if (plat === 'tiktok') {
          for (const it of list) {
            if (it && it.id) socialTikTokMetaMap.set(String(it.id), it);
          }
          pruneMapSize(socialTikTokMetaMap, 120);
        } else if (plat === 'facebook') {
          for (const it of list) {
            if (it && it.videoId) socialFbMetaMap.set(String(it.videoId), it);
          }
          pruneMapSize(socialFbMetaMap, 120);
        } else if (plat === 'instagram' || plat === 'x') {
          for (const it of list) {
            if (it && it.mediaId) socialExtraMetaMap.set(`${plat}:${it.mediaId}`, it);
          }
          pruneMapSize(socialExtraMetaMap, 120);
        }
        return;
      }
      if (event.data.__smarthoverStream) {
        if (Array.isArray(event.data.hlsVariants) && event.data.hlsVariants.length > 1 && event.data.url) {
          hlsVariantsMap.set(normalizeUrlKey(event.data.url), event.data.hlsVariants);
        }
        reportDetectedStream(event.data.url, {
          isHls: Boolean(event.data.isHls),
          isDash: Boolean(event.data.isDash),
          confirmedManifest: Boolean(event.data.confirmedManifest),
          isInPageServiceWorkerHls: Boolean(event.data.isInPageServiceWorkerHls),
          frameOrigin: event.data.frameOrigin || window.location.origin,
          capturedAt: event.data.capturedAt || Date.now(),
        });
      } else if (event.data.__smarthoverHlsProgress) {
        const progPayload = {
          type: 'INPAGE_HLS_PROGRESS',
          hlsJobId: event.data.hlsJobId || '',
          state: event.data.state || '',
          rescueCount: Number(event.data.rescueCount) || 0,
          statusText: event.data.statusText || '',
          bytesDelta: Number(event.data.bytesDelta) || 0,
          concurrency: event.data.concurrency,
        };
        if (!postViaStreamPort(progPayload)) {
          browser.runtime.sendMessage(progPayload).catch(() => {});
        }
      } else if (event.data.__smarthoverHlsSeg && event.data.buffer) {
        // v3.0.0: High-speed Persistent Port sliding-window transfer (fallback to sendMessage if port unavailable)
        const hlsJobId = event.data.hlsJobId || '';
        const seq = event.data.seq || 0;
        const segPayload = {
          type: 'INPAGE_HLS_SEG',
          hlsJobId,
          seq,
          index: Number(event.data.index) || 0,
          isInit: Boolean(event.data.isInit),
          totalSegments: Number(event.data.totalSegments) || 0,
          buffer: new Uint8Array(event.data.buffer),
        };
        if (postViaStreamPort(segPayload)) return;
        browser.runtime
          .sendMessage(segPayload)
          .then((ack) => {
            window.postMessage(
              {
                __smarthoverHlsAck: true,
                hlsJobId,
                seq,
                ok: Boolean(ack && ack.ok),
                aborted: Boolean(ack && ack.aborted),
                error: (ack && ack.error) || '',
              },
              '*'
            );
          })
          .catch((err) => {
            window.postMessage(
              {
                __smarthoverHlsAck: true,
                hlsJobId,
                seq,
                ok: false,
                aborted: true,
                error: (err && err.message) || 'Mất kết nối background.js',
              },
              '*'
            );
          });
      } else if (event.data.__smarthoverHlsDone) {
        const donePayload = {
          type: 'INPAGE_HLS_DONE',
          hlsJobId: event.data.hlsJobId || '',
          ok: Boolean(event.data.ok),
          aborted: Boolean(event.data.aborted),
          httpStatus: event.data.httpStatus || 0,
          isCors: Boolean(event.data.isCors),
          completedCount: Number(event.data.completedCount) || 0,
          totalSegments: Number(event.data.totalSegments) || 0,
          rescuedCount: Number(event.data.rescuedCount) || 0,
          swActive: Boolean(event.data.swActive),
          swInfo: event.data.swInfo || '',
          error: event.data.error || '',
        };
        if (!postViaStreamPort(donePayload)) {
          browser.runtime.sendMessage(donePayload).catch(() => {});
        }
      } else if (event.data.__smarthoverMseChunk && event.data.buffer) {
        const msePayload = {
          type: 'MSE_CAPTURE_CHUNK',
          sessionId: event.data.sessionId || '',
          track: event.data.track || 'video',
          mimeType: event.data.mimeType || '',
          isInit: Boolean(event.data.isInit),
          buffer: new Uint8Array(event.data.buffer),
        };
        if (!postViaStreamPort(msePayload)) {
          browser.runtime.sendMessage(msePayload).catch(() => {});
        }
      } else if (event.data.__smarthoverMseComplete) {
        // Auto-stop & remux when Fast-Seek reaches endOfStream / end of video!
        browser.runtime
          .sendMessage({
            type: 'MSE_CAPTURE_AUTO_COMPLETE',
            sessionId: event.data.sessionId || '',
            reason: event.data.reason || 'endOfStream',
          })
          .catch(() => {});
      } else if (event.data.__smarthoverRangeChunk && event.data.buffer) {
        const fetchJobId = event.data.fetchJobId || '';
        const seq = event.data.seq || 0;
        const rangePayload = {
          type: 'INPAGE_RANGE_CHUNK',
          fetchJobId,
          seq,
          offset: Number(event.data.offset) || 0,
          totalSize: Number(event.data.totalSize) || 0,
          buffer: new Uint8Array(event.data.buffer),
        };
        if (postViaStreamPort(rangePayload)) return;
        browser.runtime
          .sendMessage(rangePayload)
          .then((ack) => {
            window.postMessage(
              {
                __smarthoverRangeAck: true,
                fetchJobId,
                seq,
                ok: Boolean(ack && ack.ok),
                aborted: Boolean(ack && ack.aborted),
                error: (ack && ack.error) || '',
              },
              '*'
            );
          })
          .catch((err) => {
            window.postMessage(
              {
                __smarthoverRangeAck: true,
                fetchJobId,
                seq,
                ok: false,
                aborted: true,
                error: (err && err.message) || 'Mất kết nối background.js',
              },
              '*'
            );
          });
      } else if (event.data.__smarthoverRangeDone) {
        const rangeDonePayload = {
          type: 'INPAGE_RANGE_DONE',
          fetchJobId: event.data.fetchJobId || '',
          ok: Boolean(event.data.ok),
          aborted: Boolean(event.data.aborted),
          httpStatus: event.data.httpStatus || 0,
          totalBytes: Number(event.data.totalBytes) || 0,
          totalSize: Number(event.data.totalSize) || 0,
          swActive: Boolean(event.data.swActive),
          swInfo: event.data.swInfo || '',
          error: event.data.error || '',
        };
        if (!postViaStreamPort(rangeDonePayload)) {
          browser.runtime.sendMessage(rangeDonePayload).catch(() => {});
        }
      }
    });

    try {
      const script = document.createElement('script');
      script.src = browser.runtime.getURL('page-hook.js');
      script.async = false;
      script.onload = () => script.remove();
      script.onerror = () => script.remove();
      (document.documentElement || document.head || document).appendChild(script);
    } catch (_) {
      // Blocked by strict CSP — network sniffer + Performance API still cover it
    }

    // Observe newly loaded resource entries without polling overhead
    if (typeof PerformanceObserver === 'function') {
      try {
        const obs = new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            const name = entry && entry.name;
            if (!name || perfReportedUrls.has(name) || !/^https?:/i.test(name)) continue;
            if (isBlockedFacebookStaticUrl(name) || isFbcdnUrl(name)) continue;
            if (!PERF_STREAM_RE.test(name)) continue;
            try {
              if (PERF_STATIC_EXT_RE.test(new URL(name).pathname)) continue;
            } catch (_) {
              continue;
            }
            perfReportedUrls.add(name);
        pruneSetSize(perfReportedUrls, 250);
            const isDash = /\.mpd(?:$|[?#&])/i.test(name) || /dash/i.test(name);
            reportDetectedStream(name, { isHls: !isDash, isDash, confirmedManifest: /\.m3u8(?:$|[?#&])/i.test(name) || isDash });
          }
        });
        obs.observe({ type: 'resource', buffered: true });
      } catch (_) {
        // Fallback to manual scan
      }
    }
  }

  /** Cache of direct formats extracted from ytInitialPlayerResponse for current videoId */
  let ytPlayerCache = {
    videoId: '',
    title: '',
    muxed: [],
    dashVideo: [],
    dashAudio: [],
    hasCipherOnly: false,
  };

  // -------------------------------------------------------------------------
  // YouTube Context Detection & Direct ytInitialPlayerResponse Extractor
  // -------------------------------------------------------------------------

  function isYouTubeFrame() {
    const host = (window.location.hostname || '').toLowerCase();
    return (
      host === 'youtube.com' ||
      host.endsWith('.youtube.com') ||
      host === 'youtube-nocookie.com' ||
      host.endsWith('.youtube-nocookie.com')
    );
  }

  function isTikTokFrame() {
    const host = (window.location.hostname || '').toLowerCase();
    return host === 'tiktok.com' || host.endsWith('.tiktok.com');
  }

  function isTikTokCdnUrl(rawUrl) {
    if (!rawUrl || !/^https?:/i.test(rawUrl)) return false;
    try {
      const h = new URL(rawUrl).hostname.toLowerCase();
      return (
        h === 'tiktokcdn.com' ||
        h.endsWith('.tiktokcdn.com') ||
        h.endsWith('.tiktokcdn-us.com') ||
        h.endsWith('.tiktokcdn-eu.com') ||
        h === 'tiktokv.com' ||
        h.endsWith('.tiktokv.com') ||
        h === 'byteoversea.com' ||
        h.endsWith('.byteoversea.com') ||
        h.endsWith('.muscdn.com')
      );
    } catch (_) {
      return false;
    }
  }

  function findBestTikTokNetworkVideo() {
    let bestCdn = null;
    let bestCdnTs = -1;
    let bestOther = null;
    let bestOtherTs = -1;

    for (const item of networkMediaMap.values()) {
      if (!item || !item.url || item.url.startsWith('blob:') || item.isSabrProtected) continue;
      if (item.mediaType !== 'VID' && !/^video\//i.test(item.mimeType || '')) continue;
      if (item.isSegment) continue;
      if (!/^https?:/i.test(item.url)) continue;

      const ts = item.capturedAt || item.timestamp || 0;
      if (isTikTokCdnUrl(item.url)) {
        if (!bestCdn || ts > bestCdnTs || (ts === bestCdnTs && (item.size || 0) > (bestCdn.size || 0))) {
          bestCdn = item;
          bestCdnTs = ts;
        }
      } else if (!item.isYouTube) {
        if (!bestOther || ts > bestOtherTs) {
          bestOther = item;
          bestOtherTs = ts;
        }
      }
    }
    return bestCdn || bestOther;
  }

  function parseTikTokUrlMatch(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return null;
    try {
      const u = new URL(rawUrl, window.location.origin);
      const userVid = u.pathname.match(/\/@([^/?#]+)\/(video|photo)\/(\d{15,22})/i);
      if (userVid) {
        const kind = userVid[2].toLowerCase();
        return {
          user: userVid[1],
          videoId: userVid[3],
          postUrl: `https://www.tiktok.com/@${userVid[1]}/${kind}/${userVid[3]}`,
        };
      }
      const plainVid = u.pathname.match(/\/(video|photo)\/(\d{15,22})/i);
      if (plainVid) {
        const kind = plainVid[1].toLowerCase();
        return {
          user: '',
          videoId: plainVid[2],
          postUrl: `https://www.tiktok.com/${kind}/${plainVid[2]}`,
        };
      }
    } catch (_) {}
    return null;
  }

  function extractTikTokPostInfo(videoEl, liveFiber = null) {
    if (!isTikTokFrame()) return null;

    // 0. Live React Fiber identity (never persistent DOM attributes!)
    const stamped = liveFiber || readFreshVideoIdentity(videoEl);
    const fromLoc = parseTikTokUrlMatch(window.location.href) || parseTikTokUrlMatch(resolveLiveCanonicalPageUrl());
    let postUrl = (stamped && stamped.postUrl) || (fromLoc ? fromLoc.postUrl : '');
    let videoId = (stamped && stamped.videoId) || (fromLoc ? fromLoc.videoId : '');
    let author = (stamped && stamped.author) || (fromLoc ? fromLoc.user : '');
    let title = (stamped && stamped.title) || '';
    let playUrl = (stamped && (stamped.hdUrl || (Array.isArray(stamped.playUrls) && stamped.playUrls[0]))) || '';

    // Also inspect author from profile URL (e.g. https://www.tiktok.com/@username)
    if (!author) {
      const locAuthorMatch = (window.location.pathname || '').match(/^\/@([^/?#]+)/);
      if (locAuthorMatch) author = locAuthorMatch[1];
    }

    // 1. Walk up nearest parent containers of this exact <video> (For You / Profile / Search feeds)
    const feedCard = videoEl && typeof videoEl.closest === 'function'
      ? videoEl.closest('[data-e2e="recommend-list-item-container"], [data-e2e="search_video-item"], article, [class*="DivItemContainer"]')
      : null;
    let cur = videoEl;
    for (let depth = 0; depth < 16 && cur && cur !== document.body; depth++) {
      // Check xgwrapper-*-<19-digit-id>, data-xgplayerid, data-video-id, data-aweme-id
      if (!videoId) {
        const idAttr = cur.getAttribute ? (cur.getAttribute('id') || '') : '';
        const xgAttr = cur.getAttribute
          ? `${cur.getAttribute('data-xgplayerid') || ''} ${cur.getAttribute('data-video-id') || ''} ${cur.getAttribute('data-aweme-id') || ''}`
          : '';
        const idMatch = `${idAttr} ${xgAttr}`.match(/(\d{17,22})/);
        if (idMatch) videoId = idMatch[1];
      }

      if (cur.querySelector) {
        if (!videoId) {
          const xgEl = cur.querySelector('[id^="xgwrapper-"], [id*="xgwrapper-"], [data-xgplayerid], [data-video-id]');
          if (xgEl) {
            const raw = `${xgEl.id || ''} ${xgEl.getAttribute('data-xgplayerid') || ''} ${xgEl.getAttribute('data-video-id') || ''}`;
            const m = raw.match(/(\d{17,22})/);
            if (m) videoId = m[1];
          }
        }
        if (!postUrl) {
          const vidLink = cur.querySelector('a[href*="/video/"], a[href*="/photo/"]');
          if (vidLink && (vidLink.href || vidLink.getAttribute('href'))) {
            const parsed = parseTikTokUrlMatch(vidLink.href || vidLink.getAttribute('href'));
            if (parsed) {
              postUrl = parsed.postUrl;
              videoId = videoId || parsed.videoId;
              author = author || parsed.user;
            }
          }
        }
        if (!author) {
          const userLink = cur.querySelector('a[href^="/@"], a[href*="tiktok.com/@"]');
          if (userLink && userLink.getAttribute('href')) {
            const um = userLink.getAttribute('href').match(/\/@([^/?#]+)/);
            if (um) author = um[1];
          }
        }
        if (!title) {
          const descEl = cur.querySelector('[data-e2e="video-desc"], [data-e2e="browse-video-desc"], [data-e2e="new-desc-span"], [data-e2e="search-card-video-caption"]');
          const txt = descEl ? (descEl.textContent || '').replace(/\s+/g, ' ').trim() : '';
          if (txt) title = txt.slice(0, 80);
        }
      }

      if (cur === feedCard) break;
      if (postUrl && videoId && title) break;
      cur = cur.parentElement;
    }

    // 2. Cross-reference captured TikTok API / Hydration metadata using exact videoId!
    if (videoId && socialTikTokMetaMap.has(videoId)) {
      const meta = socialTikTokMetaMap.get(videoId);
      if (meta) {
        if (!author && meta.author) author = meta.author;
        if (!postUrl && meta.postUrl) postUrl = meta.postUrl;
        if (!title && meta.title) title = meta.title;
        if (!playUrl && Array.isArray(meta.playUrls) && meta.playUrls[0]) {
          playUrl = meta.playUrls[0];
        }
      }
    }

    if (!postUrl && videoId) {
      postUrl = author
        ? `https://www.tiktok.com/@${author}/video/${videoId}`
        : `https://www.tiktok.com/video/${videoId}`;
    }

    if (!title) {
      title = author ? `tiktok_${author}_${videoId || Date.now()}` : (document.title || 'tiktok_video');
    }

    return {
      isTikTok: true,
      postUrl,
      videoId,
      author,
      title,
      playUrl,
    };
  }

  function isFacebookFrame() {
    const host = (window.location.hostname || '').toLowerCase();
    return (
      host === 'facebook.com' ||
      host.endsWith('.facebook.com') ||
      host === 'fb.watch' ||
      host.endsWith('.fb.watch')
    );
  }

  function isFbcdnUrl(rawUrl) {
    if (!rawUrl || !/^https?:/i.test(rawUrl)) return false;
    try {
      const h = new URL(rawUrl).hostname.toLowerCase();
      return h === 'fbcdn.net' || h.endsWith('.fbcdn.net');
    } catch (_) {
      return false;
    }
  }

  function isBlockedFacebookStaticUrl(rawUrl) {
    if (!rawUrl || !/^https?:/i.test(rawUrl)) return false;
    try {
      const u = new URL(rawUrl);
      const h = u.hostname.toLowerCase();
      const p = (u.pathname || '').toLowerCase();
      const fullLower = u.href.toLowerCase();
      if (h === 'static.xx.fbcdn.net' || /^static(?:\.[^.]+)*\.fbcdn\.net$/i.test(h)) {
        return true;
      }
      if (p.includes('/btmanifest/') || p.includes('/rsrc.php')) {
        return true;
      }
      if (/\.(?:js|mjs|cjs|css|json)(?:$|\?)/i.test(p)) {
        return true;
      }
      if (/(?:[/.?&_-])(?:analytics|telemetry|pixel)(?:[/.?&_-]|$)/i.test(fullLower)) {
        return true;
      }
      return false;
    } catch (_) {
      return false;
    }
  }

  function isFacebookMediaCdnUrl(rawUrl) {
    if (!rawUrl || !/^https?:/i.test(rawUrl)) return false;
    if (isBlockedFacebookStaticUrl(rawUrl)) return false;
    try {
      const h = new URL(rawUrl).hostname.toLowerCase();
      return /^(?:video|scontent)[a-z0-9.-]*\.fbcdn\.net$/i.test(h);
    } catch (_) {
      return false;
    }
  }

  function parseFacebookUrlMatch(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return null;
    try {
      const u = new URL(rawUrl, window.location.origin);
      const host = u.hostname.toLowerCase();
      if (
        host !== 'facebook.com' &&
        !host.endsWith('.facebook.com') &&
        host !== 'fb.watch' &&
        !host.endsWith('.fb.watch')
      ) {
        return null;
      }

      if (host === 'fb.watch' || host.endsWith('.fb.watch')) {
        const m = u.pathname.match(/^\/([A-Za-z0-9_-]{4,})/);
        if (m) {
          return { videoId: m[1], postUrl: `https://fb.watch/${m[1]}/` };
        }
      }

      const storiesMatch = u.pathname.match(/\/stories\/([^/?#]+)\/([^/?#]+)/i);
      if (storiesMatch && storiesMatch[1].toLowerCase() !== 'create') {
        const bucketId = storiesMatch[1];
        const storyHash = storiesMatch[2];
        return {
          videoId: storyHash,
          postUrl: `https://www.facebook.com/stories/${bucketId}/${storyHash}/`,
        };
      }

      const reelMatch = u.pathname.match(/\/reels?\/([A-Za-z0-9_-]{6,})/i);
      if (reelMatch) {
        return {
          videoId: reelMatch[1],
          postUrl: `https://www.facebook.com/reel/${reelMatch[1]}`,
        };
      }

      const shareMatch = u.pathname.match(/\/share\/([vr])\/([A-Za-z0-9_-]{4,})/i);
      if (shareMatch) {
        return {
          videoId: shareMatch[2],
          postUrl: `https://www.facebook.com/share/${shareMatch[1].toLowerCase()}/${shareMatch[2]}`,
        };
      }

      const watchV = u.searchParams.get('v');
      if (watchV && /^\d{6,}$/.test(watchV)) {
        return {
          videoId: watchV,
          postUrl: `https://www.facebook.com/watch/?v=${watchV}`,
        };
      }

      const videosMatch = u.pathname.match(/\/videos\/(?:[^/]+\/)?(\d{6,})/i);
      if (videosMatch) {
        return {
          videoId: videosMatch[1],
          postUrl: `https://www.facebook.com/watch/?v=${videosMatch[1]}`,
        };
      }

      const storyFbid = u.searchParams.get('story_fbid');
      const idParam = u.searchParams.get('id');
      if (storyFbid && idParam) {
        return {
          videoId: storyFbid,
          postUrl: `https://www.facebook.com/permalink.php?story_fbid=${storyFbid}&id=${idParam}`,
        };
      }
    } catch (_) {}
    return null;
  }

  function extractFacebookPostInfo(videoEl, liveFiber = null) {
    if (!isFacebookFrame()) return null;

    const stamped = liveFiber || readFreshVideoIdentity(videoEl);
    let postUrl = (stamped && stamped.postUrl) || '';
    let videoId = (stamped && stamped.videoId) || '';
    let title = (stamped && stamped.title) || '';
    let hdUrl = (stamped && stamped.hdUrl) || '';
    let sdUrl = (stamped && stamped.sdUrl) || '';
    let dashVideoUrl = (stamped && stamped.dashVideoUrl) || '';
    let dashAudioUrl = (stamped && stamped.dashAudioUrl) || '';

    // 0. If currently viewing a Facebook Story (/stories/<bucket>/<story_id>), prioritize exact active story URL
    const locMatch = parseFacebookUrlMatch(window.location.href);
    const canonicalMatch = !locMatch ? parseFacebookUrlMatch(resolveLiveCanonicalPageUrl()) : null;
    if (!postUrl && locMatch && /\/stories\//i.test(locMatch.postUrl)) {
      postUrl = locMatch.postUrl;
      videoId = videoId || locMatch.videoId;
    }

    // 1. STRICT Feed Container Scoping: lock DOM search inside nearest post/reel/story/dialog container so we NEVER pick another article's link!
    const FB_CONTAINER_SELECTOR =
      '[role="article"], [data-pagelet*="FeedUnit"], [role="dialog"], [data-pagelet*="Reels"], [data-pagelet*="Stories"]';
    const FB_LINK_SELECTOR =
      'a[href*="/stories/"], a[href*="/reel/"], a[href*="/reels/"], a[href*="/watch"], a[href*="/videos/"], a[href*="/share/v/"], a[href*="/share/r/"], a[href*="fb.watch"]';

    const scopeContainer =
      videoEl && typeof videoEl.closest === 'function' ? videoEl.closest(FB_CONTAINER_SELECTOR) : null;

    const scanLinksInNode = (node) => {
      if (!node || typeof node.querySelectorAll !== 'function') return;
      if (!postUrl) {
        const links = node.querySelectorAll(FB_LINK_SELECTOR);
        for (const a of links) {
          // Guard: if scanning inside a container, skip links belonging to a DIFFERENT nested/sibling article
          if (scopeContainer && typeof a.closest === 'function') {
            const ownerArticle = a.closest(FB_CONTAINER_SELECTOR);
            if (ownerArticle && ownerArticle !== scopeContainer) continue;
          }
          const href = a.href || (a.getAttribute ? a.getAttribute('href') : '') || '';
          const parsed = parseFacebookUrlMatch(href);
          if (parsed) {
            postUrl = parsed.postUrl;
            videoId = videoId || parsed.videoId;
            break;
          }
        }
      }
      if (!title && typeof node.querySelector === 'function') {
        const msgEl = node.querySelector('[data-ad-preview="message"], [data-ad-comet-preview="message"], h2, h3');
        const txt = msgEl ? (msgEl.textContent || '').replace(/\s+/g, ' ').trim() : '';
        if (txt && txt.length >= 3) title = txt.slice(0, 80);
      }
    };

    if (scopeContainer) {
      let cur = videoEl;
      for (let depth = 0; depth < 16 && cur; depth++) {
        scanLinksInNode(cur);
        if (cur === scopeContainer || (postUrl && title)) break;
        cur = cur.parentElement;
      }
      if (!postUrl) {
        scanLinksInNode(scopeContainer);
      }
    } else {
      // No FeedUnit/article container (e.g. dedicated Watch/Reels/Stories view): walk up carefully without crossing into any unrelated [role="article"]
      let cur = videoEl;
      for (let depth = 0; depth < 12 && cur && cur !== document.body; depth++) {
        if (depth > 0 && cur.getAttribute && cur.getAttribute('role') === 'article') break;
        scanLinksInNode(cur);
        if (postUrl && title) break;
        cur = cur.parentElement;
      }
    }

    // 2. Cross-reference captured Facebook GraphQL metadata map by exact videoId
    if (videoId && socialFbMetaMap.has(videoId)) {
      const gMeta = socialFbMetaMap.get(videoId);
      if (gMeta) {
        if (!hdUrl && gMeta.hdUrl) hdUrl = gMeta.hdUrl;
        if (!sdUrl && gMeta.sdUrl) sdUrl = gMeta.sdUrl;
        if (!dashVideoUrl && gMeta.dashVideoUrl) dashVideoUrl = gMeta.dashVideoUrl;
        if (!dashAudioUrl && gMeta.dashAudioUrl) dashAudioUrl = gMeta.dashAudioUrl;
        if (!postUrl && gMeta.postUrl) postUrl = gMeta.postUrl;
        if (!title && gMeta.title) title = gMeta.title;
      }
    }

    // 3. If we extracted a numeric fbVideoId (from React Fiber / DOM), synthesize clean watch URL for T1 yt-dlp!
    if (!postUrl && videoId && /^\d{6,}$/.test(videoId)) {
      postUrl = `https://www.facebook.com/watch/?v=${videoId}`;
    }

    // 4. Only fall back to window.location.href / canonical / og:url if this is a dedicated single-video/reel/story/watch page (NEVER on facebook.com/ Feed homepage!)
    const pageFallbackMatch = locMatch || canonicalMatch;
    if (!postUrl && pageFallbackMatch) {
      postUrl = pageFallbackMatch.postUrl;
      videoId = videoId || pageFallbackMatch.videoId;
    }

    if (!title) {
      const cleanDocTitle = (document.title || '').replace(/^\(\d+\)\s*/, '').replace(/\s*\|\s*Facebook$/i, '').trim();
      title = cleanDocTitle || (videoId ? `facebook_${videoId}` : 'facebook_video');
    }

    return {
      isFacebook: true,
      postUrl,
      videoId,
      title,
      hdUrl,
      sdUrl,
      dashVideoUrl,
      dashAudioUrl,
    };
  }

  function findBestFacebookNetworkStreams() {
    let bestVideo = null;
    let bestVideoTs = -1;
    let bestAudio = null;
    let bestAudioTs = -1;

    for (const item of networkMediaMap.values()) {
      if (!item || !item.url || item.url.startsWith('blob:') || !/^https?:/i.test(item.url)) continue;
      if (isBlockedFacebookStaticUrl(item.url)) continue;
      if (!isFacebookMediaCdnUrl(item.url)) continue;
      if (item.isHls || item.isDashManifest || item.isHeuristicStream) continue;

      const mime = (item.mimeType || '').toLowerCase();
      const hasValidMediaSignal =
        Boolean(item.isFacebookStream) ||
        mime.startsWith('video/') ||
        mime.startsWith('audio/') ||
        /(?:[?&](?:efg|bytestart|byteend)=|\.mp4(?:$|\?)|\.m4a(?:$|\?))/i.test(item.url);
      if (!hasValidMediaSignal) continue;

      const ts = item.capturedAt || item.timestamp || 0;
      const isAud = item.fbTrack === 'audio' || item.mediaType === 'AUD' || /^audio\//i.test(mime);
      const isVid = item.fbTrack === 'video' || item.mediaType === 'VID' || /^video\//i.test(mime);

      if (isAud) {
        if (!bestAudio || ts > bestAudioTs || (ts === bestAudioTs && (item.size || 0) > (bestAudio.size || 0))) {
          bestAudio = item;
          bestAudioTs = ts;
        }
      } else if (isVid) {
        if (!bestVideo || ts > bestVideoTs || (ts === bestVideoTs && (item.size || 0) > (bestVideo.size || 0))) {
          bestVideo = item;
          bestVideoTs = ts;
        }
      }
    }

    return { bestVideo, bestAudio };
  }

  function extractYouTubeEmbedReferrer() {
    try {
      const u = new URL(window.location.href);
      const wr = u.searchParams.get('widget_referrer') || u.searchParams.get('origin') || '';
      if (wr && /^https?:/i.test(wr) && !/youtube\.com|youtu\.be|youtube-nocookie\.com/i.test(wr)) {
        return wr;
      }
    } catch (_) {}
    if (document.referrer && /^https?:/i.test(document.referrer) && !/youtube\.com|youtu\.be|youtube-nocookie\.com/i.test(document.referrer)) {
      return document.referrer;
    }
    return '';
  }

  function extractYouTubeVideoId(videoEl = null) {
    if (!isYouTubeFrame()) return '';
    // 1. Live URL address bar (embed/shorts/watch/live)
    try {
      const u = new URL(window.location.href);
      const vParam = u.searchParams.get('v');
      if (vParam && /^[A-Za-z0-9_-]{11}$/.test(vParam)) return vParam;
      const pathMatch = u.pathname.match(/\/(?:embed|shorts|live|v)\/([A-Za-z0-9_-]{11})/);
      if (pathMatch) return pathMatch[1];
    } catch (_) {
      // ignore
    }

    // 2. Live DOM link scoped to this <video>'s nearest player container first
    const extractIdFromHref = (href) => {
      if (!href) return '';
      try {
        const lu = new URL(href, window.location.origin);
        const v = lu.searchParams.get('v');
        if (v && /^[A-Za-z0-9_-]{11}$/.test(v)) return v;
        const m = lu.pathname.match(/\/(?:embed|shorts|live|v)\/([A-Za-z0-9_-]{11})/);
        if (m) return m[1];
      } catch (_) {}
      return '';
    };

    if (videoEl && typeof videoEl.closest === 'function') {
      const playerBox = videoEl.closest('.html5-video-player, ytd-player, ytd-reel-video-renderer, #movie_player');
      if (playerBox && typeof playerBox.querySelector === 'function') {
        const localLink = playerBox.querySelector('a.ytp-title-link[href*="watch?v="], a[href*="youtube.com/watch?v="], a[href*="/shorts/"]');
        const localId = extractIdFromHref(localLink && localLink.href);
        if (localId) return localId;
      }
    }

    // 3. Live canonical / og:url / document watch link
    const canonicalId = extractIdFromHref(resolveLiveCanonicalPageUrl());
    if (canonicalId) return canonicalId;

    const watchLink = document.querySelector(
      'a.ytp-title-link[href*="watch?v="], a[href*="youtube.com/watch?v="], link[rel="canonical"][href*="watch?v="]'
    );
    const domId = extractIdFromHref(watchLink && watchLink.href);
    if (domId) return domId;
    return '';
  }

  function extractYouTubeTitle() {
    const selectors = [
      'h1.ytd-watch-metadata yt-formatted-string',
      'h1.ytd-video-primary-info-renderer',
      '.ytp-title-link',
    ];
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      const txt = el ? (el.textContent || '').trim() : '';
      if (txt) return txt;
    }
    return (document.title || '').replace(/^\(\d+\)\s*/, '').replace(/\s*-\s*YouTube$/i, '').trim();
  }

  function buildYtDlpCommand(videoId) {
    return `yt-dlp -f "bv*+ba/b" --merge-output-format mp4 "https://www.youtube.com/watch?v=${videoId}"`;
  }

  function extractBalancedJson(text, startIdx) {
    if (startIdx < 0 || startIdx >= text.length || text[startIdx] !== '{') return '';
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = startIdx; i < text.length; i++) {
      const ch = text[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
      } else {
        if (ch === '"') {
          inString = true;
        } else if (ch === '{') {
          depth++;
        } else if (ch === '}') {
          depth--;
          if (depth === 0) {
            return text.slice(startIdx, i + 1);
          }
        }
      }
    }
    return '';
  }

  function readYouTubePlayerResponse(expectedVideoId) {
    // 1. Live player API via Firefox wrappedJSObject (most accurate on SPA navigation)
    try {
      const playerEl = document.getElementById('movie_player');
      const unwrappedPlayer = playerEl && playerEl.wrappedJSObject;
      if (unwrappedPlayer && typeof unwrappedPlayer.getPlayerResponse === 'function') {
        const resp = unwrappedPlayer.getPlayerResponse();
        if (resp && resp.streamingData) {
          const respId = resp.videoDetails && resp.videoDetails.videoId ? String(resp.videoDetails.videoId) : '';
          if (!expectedVideoId || !respId || respId === expectedVideoId) {
            return resp;
          }
        }
      }
    } catch (_) {
      // ignore Xray access errors
    }

    // 2. Global window.wrappedJSObject.ytInitialPlayerResponse (Firefox exclusive safe access)
    try {
      const w = window.wrappedJSObject;
      if (w && w.ytInitialPlayerResponse && w.ytInitialPlayerResponse.streamingData) {
        const resp = w.ytInitialPlayerResponse;
        const respId = resp.videoDetails && resp.videoDetails.videoId ? String(resp.videoDetails.videoId) : '';
        if (!expectedVideoId || !respId || respId === expectedVideoId) {
          return resp;
        }
      }
      // Embed iframe fallback: ytplayer.config.args.raw_player_response
      if (w && w.ytplayer && w.ytplayer.config && w.ytplayer.config.args && w.ytplayer.config.args.raw_player_response) {
        const resp = w.ytplayer.config.args.raw_player_response;
        if (resp && resp.streamingData) {
          const respId = resp.videoDetails && resp.videoDetails.videoId ? String(resp.videoDetails.videoId) : '';
          if (!expectedVideoId || !respId || respId === expectedVideoId) {
            return resp;
          }
        }
      }
    } catch (_) {
      // ignore
    }

    // 3. Fallback: parse <script> tag containing ytInitialPlayerResponse JSON
    try {
      const scripts = document.querySelectorAll('script');
      for (const s of scripts) {
        const txt = s.textContent || '';
        if (!txt || txt.indexOf('ytInitialPlayerResponse') === -1) continue;
        const markerMatch = txt.match(/ytInitialPlayerResponse\s*=\s*\{/);
        if (!markerMatch) continue;
        const braceIdx = markerMatch.index + markerMatch[0].length - 1;
        const jsonStr = extractBalancedJson(txt, braceIdx);
        if (!jsonStr) continue;
        const parsed = JSON.parse(jsonStr);
        if (parsed && parsed.streamingData) {
          const respId = parsed.videoDetails && parsed.videoDetails.videoId ? String(parsed.videoDetails.videoId) : '';
          if (!expectedVideoId || !respId || respId === expectedVideoId) {
            return parsed;
          }
        }
      }
    } catch (_) {
      // ignore JSON parse errors
    }

    return null;
  }

  function normalizeYtFormatEntry(rawFmt, isMuxed, videoId) {
    try {
      const url = rawFmt && typeof rawFmt.url === 'string' ? rawFmt.url : '';
      // Skip formats protected by signatureCipher / cipher (no direct usable URL)
      if (!url || !/^https?:/i.test(url)) return null;

      const mimeFull = String(rawFmt.mimeType || '');
      const mime = mimeFull.split(';')[0].trim().toLowerCase();
      const isAudio = mime.startsWith('audio/');
      const mediaType = isAudio ? 'AUD' : 'VID';

      let format = 'MP4';
      let ext = 'mp4';
      if (isAudio) {
        format = mime.includes('webm') ? 'WEBA' : 'M4A';
        ext = mime.includes('webm') ? 'webm' : 'm4a';
      } else {
        format = mime.includes('webm') ? 'WEBM' : 'MP4';
        ext = mime.includes('webm') ? 'webm' : 'mp4';
      }

      const height = Number(rawFmt.height) || 0;
      const width = Number(rawFmt.width) || 0;
      const size = parseInt(String(rawFmt.contentLength || ''), 10) || null;
      const itag = Number(rawFmt.itag) || 0;
      const qualityLabel = String(rawFmt.qualityLabel || '') || heightToShortLabel(height);

      return {
        url,
        mediaType,
        format,
        ext,
        mimeType: mime || (isAudio ? 'audio/mp4' : 'video/mp4'),
        width,
        height,
        qualityLabel,
        size,
        itag,
        isYouTube: true,
        isSabrProtected: false,
        isMuxed: Boolean(isMuxed),
        isDash: !isMuxed,
        youtubeVideoId: videoId,
        youtubeWatchUrl: videoId ? `https://www.youtube.com/watch?v=${videoId}` : '',
        source: 'YT-DIRECT',
      };
    } catch (_) {
      return null;
    }
  }

  function refreshYouTubePlayerCache() {
    if (!isYouTubeFrame()) return null;
    const videoId = extractYouTubeVideoId();
    if (!videoId) return null;

    const playerResp = readYouTubePlayerResponse(videoId);
    const title = extractYouTubeTitle();

    const muxed = [];
    const dashVideo = [];
    const dashAudio = [];
    let totalFormats = 0;

    if (playerResp && playerResp.streamingData) {
      try {
        const sd = playerResp.streamingData;
        const rawFormats = sd.formats;
        if (rawFormats && rawFormats.length) {
          for (let i = 0; i < rawFormats.length; i++) {
            totalFormats++;
            const norm = normalizeYtFormatEntry(rawFormats[i], true, videoId);
            if (norm) muxed.push(norm);
          }
        }
        const rawAdaptive = sd.adaptiveFormats;
        if (rawAdaptive && rawAdaptive.length) {
          for (let i = 0; i < rawAdaptive.length; i++) {
            totalFormats++;
            const norm = normalizeYtFormatEntry(rawAdaptive[i], false, videoId);
            if (norm) {
              if (norm.mediaType === 'AUD') dashAudio.push(norm);
              else dashVideo.push(norm);
            }
          }
        }
      } catch (_) {
        // ignore wrapped array read errors
      }
    }

    const sortVid = (a, b) => (b.height - a.height) || ((b.size || 0) - (a.size || 0));
    const sortAud = (a, b) => ((b.size || 0) - (a.size || 0)) || (b.itag - a.itag);
    muxed.sort(sortVid);
    dashVideo.sort(sortVid);
    dashAudio.sort(sortAud);

    const hasDirect = muxed.length > 0 || dashVideo.length > 0;
    const hasCipherOnly = !hasDirect && totalFormats > 0;

    ytPlayerCache = {
      videoId,
      title,
      muxed,
      dashVideo,
      dashAudio,
      hasCipherOnly,
    };

    return ytPlayerCache;
  }

  function reportYouTubeEmbedInfo() {
    if (!isYouTubeFrame()) return;
    const videoId = extractYouTubeVideoId();
    if (!videoId) return;

    const cache = refreshYouTubePlayerCache();
    const title = (cache && cache.title) || extractYouTubeTitle();
    const directFormats = cache
      ? [...cache.muxed.slice(0, 3), ...cache.dashVideo.slice(0, 3), ...cache.dashAudio.slice(0, 2)]
      : [];

    browser.runtime
      .sendMessage({
        type: 'YOUTUBE_EMBED_INFO',
        videoId,
        title,
        hasCipherOnly: Boolean(cache && cache.hasCipherOnly),
        directFormats,
      })
      .catch(() => {});
  }

  // -------------------------------------------------------------------------
  // Settings & Background Network Sync
  // -------------------------------------------------------------------------

  async function refreshNetworkMediaFromBackground() {
    try {
      const resp = await browser.runtime.sendMessage({ type: 'GET_TAB_MEDIA' });
      if (resp && resp.ok && Array.isArray(resp.items)) {
        for (const item of resp.items) {
          if (item && item.url) {
            const key = item.dedupeKey || normalizeUrlKey(item.url);
            const prev = networkMediaMap.get(key);
            networkMediaMap.set(
              key,
              prev
                ? {
                    ...prev,
                    ...item,
                    confirmedManifest: Boolean(prev.confirmedManifest || item.confirmedManifest),
                    isInPageServiceWorkerHls: Boolean(prev.isInPageServiceWorkerHls || item.isInPageServiceWorkerHls),
                    frameOrigin: item.frameOrigin || prev.frameOrigin || '',
                    frameId: typeof item.frameId === 'number' ? item.frameId : prev.frameId,
                    capturedAt: Math.max(prev.capturedAt || prev.timestamp || 0, item.capturedAt || item.timestamp || 0),
                    timestamp: Math.max(prev.timestamp || 0, item.timestamp || 0),
                  }
                : item
            );
          }
        }
      }
    } catch (_) {
      // Ignore
    }
  }

  async function initSettingsAndNetwork() {
    try {
      const stored = await browser.storage.local.get(CONTENT_SETTING_KEYS);
      applyUserSettings(stored);
    } catch (_) {
      // Default settings
    }

    if (isYouTubeFrame()) {
      const bootYt = () => {
        reportYouTubeEmbedInfo();
        setTimeout(reportYouTubeEmbedInfo, 1500);
      };
      if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', bootYt, { once: true });
      } else {
        bootYt();
      }
      window.addEventListener('yt-navigate-finish', () => {
        setTimeout(reportYouTubeEmbedInfo, 300);
      });
      window.addEventListener('popstate', () => {
        setTimeout(reportYouTubeEmbedInfo, 300);
      });
    } else {
      if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => scanPerformanceResources(), { once: true });
      } else {
        scanPerformanceResources();
      }
    }

    await refreshNetworkMediaFromBackground();

    try {
      const capState = await browser.runtime.sendMessage({ type: 'GET_LIVE_CAPTURE_STATE' });
      if (capState && capState.ok && capState.active) {
        liveCaptureState = {
          active: true,
          state: 'recording',
          mbText: capState.mbText || '0.0 MB',
          percent: typeof capState.percent === 'number' ? capState.percent : null,
          totalSize: Number(capState.totalSize) || 0,
          suggestHighlight: false,
        };
      }
    } catch (_) {}
  }

  browser.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes) return;
    const patch = {};
    for (const key of CONTENT_SETTING_KEYS) {
      if (changes[key] && changes[key].newValue !== undefined) {
        patch[key] = changes[key].newValue;
      }
    }
    if (Object.keys(patch).length > 0) {
      applyUserSettings(patch);
    }
  });

  // -------------------------------------------------------------------------
  // URL, Srcset & Format Helpers
  // -------------------------------------------------------------------------

  function normalizeUrlKey(rawUrl) {
    try {
      const u = new URL(rawUrl, document.baseURI);
      u.hash = '';
      return u.href;
    } catch (_) {
      return String(rawUrl || '').split('#')[0];
    }
  }

  function resolveUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return '';
    const trimmed = rawUrl.trim();
    if (!trimmed || trimmed.startsWith('javascript:') || trimmed === '#') return '';
    if (trimmed.startsWith('data:') || trimmed.startsWith('blob:')) return trimmed;
    try {
      return new URL(trimmed, document.baseURI).href;
    } catch (_) {
      return '';
    }
  }

  function parseSrcset(srcset) {
    if (!srcset || typeof srcset !== 'string') return [];
    const results = [];
    const len = srcset.length;
    let i = 0;

    while (i < len) {
      while (i < len && (srcset[i] === ' ' || srcset[i] === '\t' || srcset[i] === '\n' || srcset[i] === '\r' || srcset[i] === ',')) {
        i++;
      }
      if (i >= len) break;

      const urlStart = i;
      while (i < len && srcset[i] !== ' ' && srcset[i] !== '\t' && srcset[i] !== '\n' && srcset[i] !== '\r') {
        i++;
      }
      let url = srcset.slice(urlStart, i);

      let hasTrailingComma = false;
      if (url.endsWith(',')) {
        hasTrailingComma = true;
        url = url.replace(/,+$/, '');
      }

      let score = 1;
      let widthDesc = 0;

      if (!hasTrailingComma) {
        const descStart = i;
        while (i < len && srcset[i] !== ',') {
          i++;
        }
        const desc = srcset.slice(descStart, i).trim();
        if (desc) {
          const wMatch = desc.match(/(\d+(?:\.\d+)?)w/i);
          const xMatch = desc.match(/(\d+(?:\.\d+)?)x/i);
          if (wMatch) {
            widthDesc = parseFloat(wMatch[1]);
            score = widthDesc;
          } else if (xMatch) {
            score = parseFloat(xMatch[1]) * 1000;
          }
        }
        if (i < len && srcset[i] === ',') i++;
      }

      const resolved = resolveUrl(url);
      if (resolved) {
        results.push({ url: resolved, score, widthDesc });
      }
    }

    return results;
  }

  function pickBestFromSrcset(srcset) {
    const candidates = parseSrcset(srcset);
    if (candidates.length === 0) return null;
    candidates.sort((a, b) => b.score - a.score);
    return candidates[0];
  }

  function extractCssBackgroundUrl(bgValue) {
    if (!bgValue || bgValue === 'none') return '';
    const regex = /url\(\s*(?:"([^"]+)"|'([^']+)'|([^)"'\s]+))\s*\)/gi;
    let match;
    while ((match = regex.exec(bgValue)) !== null) {
      const candidate = match[1] || match[2] || match[3] || '';
      if (!candidate) continue;
      if (candidate.startsWith('data:image/svg+xml') && candidate.length < 1200) continue;
      const resolved = resolveUrl(candidate);
      if (resolved) return resolved;
    }
    return '';
  }

  function inferFormatAndExt(url, mediaType, networkEntry, explicitMime) {
    if (networkEntry && networkEntry.format && networkEntry.ext) {
      return {
        format: networkEntry.format,
        ext: networkEntry.ext,
        mimeType: networkEntry.mimeType || explicitMime || '',
      };
    }

    const mime = explicitMime || (url && url.startsWith('data:') ? url.slice(5, url.indexOf(';')) : '');
    if (mime) {
      const cleanMime = mime.split(';')[0].trim().toLowerCase();
      const map = {
        'image/jpeg': ['JPG', 'jpg'],
        'image/jpg': ['JPG', 'jpg'],
        'image/png': ['PNG', 'png'],
        'image/webp': ['WEBP', 'webp'],
        'image/gif': ['GIF', 'gif'],
        'image/avif': ['AVIF', 'avif'],
        'image/svg+xml': ['SVG', 'svg'],
        'video/mp4': ['MP4', 'mp4'],
        'video/webm': ['WEBM', 'webm'],
        'video/quicktime': ['MOV', 'mov'],
        'video/ogg': ['OGV', 'ogv'],
        'audio/mpeg': ['MP3', 'mp3'],
        'audio/mp4': ['M4A', 'm4a'],
        'audio/ogg': ['OGG', 'ogg'],
        'audio/wav': ['WAV', 'wav'],
        'audio/webm': ['WEBA', 'weba'],
        'audio/flac': ['FLAC', 'flac'],
      };
      if (map[cleanMime]) {
        return { format: map[cleanMime][0], ext: map[cleanMime][1], mimeType: cleanMime };
      }
    }

    if (url && /^https?:/i.test(url)) {
      try {
        const u = new URL(url);
        const qFmt = (u.searchParams.get('format') || u.searchParams.get('fm') || u.searchParams.get('ext') || '')
          .toLowerCase()
          .replace(/[^a-z0-9]/g, '');
        if (qFmt && ['jpg', 'jpeg', 'png', 'webp', 'gif', 'avif', 'svg', 'mp4', 'webm', 'mov', 'mp3', 'm4a', 'wav', 'ogg'].includes(qFmt)) {
          const ext = qFmt === 'jpeg' ? 'jpg' : qFmt;
          return { format: ext.toUpperCase(), ext, mimeType: '' };
        }
        const m = u.pathname.match(/\.([a-z0-9]{2,5})$/i);
        if (m) {
          const rawExt = m[1].toLowerCase();
          if (['jpg', 'jpeg', 'png', 'webp', 'gif', 'avif', 'svg', 'bmp', 'mp4', 'webm', 'mov', 'ogv', 'mkv', 'm4v', 'mp3', 'm4a', 'wav', 'ogg', 'opus', 'flac', 'aac'].includes(rawExt)) {
            const ext = rawExt === 'jpeg' ? 'jpg' : rawExt;
            return { format: ext.toUpperCase(), ext, mimeType: '' };
          }
        }
      } catch (_) {
        // Ignore
      }
    }

    if (mediaType === 'VID') return { format: 'MP4', ext: 'mp4', mimeType: 'video/mp4' };
    if (mediaType === 'AUD') return { format: 'MP3', ext: 'mp3', mimeType: 'audio/mpeg' };
    return { format: 'JPG', ext: 'jpg', mimeType: 'image/jpeg' };
  }

  function formatDuration(sec) {
    if (!Number.isFinite(sec) || sec <= 0) return '';
    const total = Math.round(sec);
    const hrs = Math.floor(total / 3600);
    const mins = Math.floor((total % 3600) / 60);
    const secs = total % 60;
    const pad = (n) => String(n).padStart(2, '0');
    return hrs > 0 ? `${hrs}:${pad(mins)}:${pad(secs)}` : `${pad(mins)}:${pad(secs)}`;
  }

  function isHlsUrl(url, format = '', mimeType = '') {
    if ((format || '').toUpperCase() === 'HLS' || (format || '').toUpperCase() === 'M3U8') return true;
    const m = (mimeType || '').toLowerCase();
    if (m.includes('mpegurl')) return true;
    return Boolean(url && /\.m3u8(?:$|[?#&])/i.test(url));
  }

  function heightToShortLabel(height) {
    if (!height || height <= 0) return '';
    if (height >= 2100) return '4K';
    if (height >= 1400) return '1440p';
    if (height >= 1000) return '1080p';
    if (height >= 700) return '720p';
    if (height >= 460) return '480p';
    if (height >= 340) return '360p';
    if (height >= 220) return '240p';
    return `${height}p`;
  }

  function getCompactBadgeText(info) {
    if (!info) return '';
    if (info.mediaType === 'VID') {
      if (info.qualityLabel) return info.qualityLabel;
      const hLabel = heightToShortLabel(info.height);
      if (hLabel) return hLabel;
      return info.isHls ? 'HLS' : (info.format || 'MP4');
    }
    if (info.mediaType === 'AUD') {
      return info.format || 'AUD';
    }
    return info.format || 'IMG';
  }

  // -------------------------------------------------------------------------
  // Smart Network Stream Selection (YouTube Muxed/DASH + HLS + Direct MP4)
  // -------------------------------------------------------------------------

  function getYouTubeStreams() {
    const muxed = [];
    const dashVideo = [];
    const dashAudio = [];
    let hasSabr = false;

    const currentVideoId = extractYouTubeVideoId();
    if (isYouTubeFrame() && currentVideoId) {
      if (ytPlayerCache.videoId !== currentVideoId) {
        refreshYouTubePlayerCache();
      }
      for (const m of ytPlayerCache.muxed) muxed.push(m);
      for (const v of ytPlayerCache.dashVideo) dashVideo.push(v);
      for (const a of ytPlayerCache.dashAudio) dashAudio.push(a);
    }

    for (const item of networkMediaMap.values()) {
      if (!item || !item.isYouTube) continue;
      if (item.isSabrProtected) {
        hasSabr = true;
        continue;
      }
      if (!item.url || item.url.startsWith('blob:')) continue;
      if (currentVideoId && item.youtubeVideoId && item.youtubeVideoId !== currentVideoId) continue;

      if (item.isMuxed) {
        muxed.push(item);
      } else if (item.mediaType === 'VID') {
        dashVideo.push(item);
      } else if (item.mediaType === 'AUD') {
        dashAudio.push(item);
      }
    }

    const sortVid = (a, b) => {
      // Prefer direct YT playerResponse / MP4 muxed first, then highest height & size
      const hDiff = (b.height || 0) - (a.height || 0);
      if (hDiff !== 0) return hDiff;
      const sDiff = (b.size || 0) - (a.size || 0);
      if (sDiff !== 0) return sDiff;
      return (b.timestamp || 0) - (a.timestamp || 0);
    };

    const sortAud = (a, b) => {
      const sDiff = (b.size || 0) - (a.size || 0);
      if (sDiff !== 0) return sDiff;
      return (b.itag || 0) - (a.itag || 0);
    };

    muxed.sort(sortVid);
    dashVideo.sort(sortVid);
    dashAudio.sort(sortAud);

    return {
      bestMuxed: muxed[0] || null,
      bestDashVideo: dashVideo[0] || null,
      bestDashAudio: dashAudio[0] || null,
      hasSabr,
      hasCipherOnly: Boolean(ytPlayerCache.videoId === currentVideoId && ytPlayerCache.hasCipherOnly),
    };
  }

  function scoreNetworkCandidate(item) {
    if (!item || !item.url || item.isSabrProtected) return -1;
    if (item.mediaType === 'VID') {
      if (item.isInPageServiceWorkerHls) return 600; // Highest priority: same-origin + active SW #EXTM3U from page-hook
      if (item.confirmedManifest) return 500; // Confirmed #EXTM3U or <MPD from page-hook
      if (item.isYouTube) {
        return item.isMuxed ? 450 : 380;
      }
      if (item.isHls || isHlsUrl(item.url, item.format, item.mimeType)) {
        const isLikelyMaster = /(?:master|index|playlist|manifest)\.m3u8/i.test(item.url);
        return item.isHeuristicStream ? 280 : (isLikelyMaster ? 360 : 340);
      }
      if (item.isDashManifest) {
        return item.isHeuristicStream ? 270 : 350;
      }
      if (item.isSegment || /\.(?:ts|m4s)(?:$|[?#&])/i.test(item.url)) return 10;
      if (/\.(?:mp4|webm|mov|mkv)(?:$|\?)/i.test(item.url) || ['MP4', 'WEBM', 'MOV'].includes(item.format)) {
        return 420;
      }
      return 200;
    }
    return 100;
  }

  function findBestNetworkMedia(mediaType, { minCapturedAt = 0 } = {}) {
    if (mediaType === 'VID' && isYouTubeFrame()) {
      const yt = getYouTubeStreams();
      if (yt.bestMuxed) return yt.bestMuxed;
      if (yt.bestDashVideo) return yt.bestDashVideo;
    }

    let best = null;
    let bestRank = -1;

    for (const item of networkMediaMap.values()) {
      if (item.mediaType !== mediaType) continue;
      if (item.isSabrProtected) continue;
      if (!item.url || item.url.startsWith('blob:')) continue;
      const itemTs = item.capturedAt || item.timestamp || 0;
      if (minCapturedAt > 0 && itemTs < minCapturedAt) continue;

      const rank = scoreNetworkCandidate(item);
      const bestTs = best ? (best.capturedAt || best.timestamp || 0) : 0;

      if (!best || rank > bestRank) {
        best = item;
        bestRank = rank;
      } else if (rank === bestRank) {
        if (item.isHls && best.isHls) {
          // ALWAYS prefer the NEWEST captured HLS playlist (fixes SPA lesson-switch regression!)
          if (itemTs > bestTs) best = item;
        } else if (item.isYouTube && best.isYouTube) {
          const hDiff = (item.height || 0) - (best.height || 0);
          if (hDiff > 0 || (hDiff === 0 && (item.size || 0) > (best.size || 0))) {
            best = item;
          }
        } else {
          const bestSize = best.size || 0;
          const itemSize = item.size || 0;
          if (itemSize > bestSize || (itemSize === bestSize && itemTs > bestTs)) {
            best = item;
          }
        }
      }
    }
    return best;
  }

  // -------------------------------------------------------------------------
  // Smart Element Analyzers
  // -------------------------------------------------------------------------

  function extractBestImageUrl(img) {
    const candidates = [];

    const picture = img.parentElement && img.parentElement.tagName === 'PICTURE' ? img.parentElement : null;
    if (picture) {
      const sources = picture.querySelectorAll('source');
      for (const srcEl of sources) {
        const ss = srcEl.getAttribute('srcset') || srcEl.getAttribute('data-srcset');
        if (ss) {
          const best = pickBestFromSrcset(ss);
          if (best) candidates.push({ url: best.url, priority: 3, score: best.score });
        }
      }
    }

    const hiResAttrs = [
      'data-original',
      'data-full-src',
      'data-large-file',
      'data-hi-res-src',
      'data-zoom-image',
      'data-raw-src',
      'data-origin-src',
      'data-src',
      'data-lazy-src',
      'data-url',
    ];
    for (let idx = 0; idx < hiResAttrs.length; idx++) {
      const val = img.getAttribute(hiResAttrs[idx]);
      const resolved = resolveUrl(val);
      if (resolved) {
        const priority = idx < 7 ? 5 : 2;
        candidates.push({ url: resolved, priority, score: 10000 - idx * 100 });
      }
    }

    for (const attr of ['srcset', 'data-srcset']) {
      const ss = img.getAttribute(attr);
      if (ss) {
        const best = pickBestFromSrcset(ss);
        if (best) {
          candidates.push({ url: best.url, priority: 4, score: best.score });
        }
      }
    }

    const currentSrc = resolveUrl(img.currentSrc);
    if (currentSrc) candidates.push({ url: currentSrc, priority: 1, score: img.naturalWidth || 1 });

    const attrSrc = resolveUrl(img.getAttribute('src'));
    if (attrSrc) candidates.push({ url: attrSrc, priority: 1, score: img.naturalWidth || 1 });

    if (candidates.length === 0) return '';

    candidates.sort((a, b) => {
      if (b.priority !== a.priority) return b.priority - a.priority;
      return b.score - a.score;
    });

    return candidates[0].url;
  }

  function analyzeImageElement(img, rect) {
    const natW = img.naturalWidth || 0;
    const natH = img.naturalHeight || 0;
    const dispW = Math.round(rect.width);
    const dispH = Math.round(rect.height);

    if (dispW < MIN_SIZE_PX || dispH < MIN_SIZE_PX) return null;
    if (natW > 0 && natH > 0 && (natW < MIN_SIZE_PX || natH < MIN_SIZE_PX)) return null;

    const url = extractBestImageUrl(img);
    if (!url) return null;

    const netEntry = networkMediaMap.get(normalizeUrlKey(url));
    const { format, ext, mimeType } = inferFormatAndExt(url, 'IMG', netEntry, '');

    return {
      element: img,
      rect,
      url,
      mediaType: 'IMG',
      format,
      ext,
      mimeType,
      width: natW || dispW,
      height: natH || dispH,
      size: netEntry ? netEntry.size : null,
      isCanvas: false,
      source: 'DOM',
    };
  }

  function analyzeVideoElement(video, rect) {
    const vidW = video.videoWidth || 0;
    const vidH = video.videoHeight || 0;
    const dispW = Math.round(rect.width);
    const dispH = Math.round(rect.height);

    if (dispW < MIN_SIZE_PX || dispH < MIN_SIZE_PX) return null;
    if (vidW > 0 && vidH > 0 && (vidW < MIN_SIZE_PX || vidH < MIN_SIZE_PX)) return null;

    const inYouTube = isYouTubeFrame();
    const inTikTok = isTikTokFrame();
    const inFacebook = isFacebookFrame();
    const ytVideoId = inYouTube ? extractYouTubeVideoId(video) : '';
    const ytWatchUrl = ytVideoId ? `https://www.youtube.com/watch?v=${ytVideoId}` : '';
    const ttInfo = inTikTok ? extractTikTokPostInfo(video) : null;
    const fbInfo = inFacebook ? extractFacebookPostInfo(video) : null;
    const fbStreams = inFacebook ? findBestFacebookNetworkStreams() : { bestVideo: null, bestAudio: null };

    let url = resolveUrl(video.currentSrc) || resolveUrl(video.getAttribute('src')) || resolveUrl(video.getAttribute('data-src'));
    let explicitMime = '';

    const sourceEls = video.querySelectorAll('source');
    let directSourceUrl = '';
    for (const s of sourceEls) {
      const sUrl = resolveUrl(s.getAttribute('src') || s.getAttribute('data-src'));
      if (sUrl) {
        if (!url) {
          url = sUrl;
          explicitMime = s.getAttribute('type') || '';
        }
        if (!sUrl.startsWith('blob:') && !directSourceUrl) {
          directSourceUrl = sUrl;
          explicitMime = s.getAttribute('type') || explicitMime;
        }
      }
    }

    if (directSourceUrl && (!url || url.startsWith('blob:'))) {
      url = directSourceUrl;
    }

    let netEntry = url ? networkMediaMap.get(normalizeUrlKey(url)) : null;
    let networkFallbackUrl = '';
    let streamReferer = netEntry ? (netEntry.requestReferer || '') : '';
    let isHls = netEntry ? Boolean(netEntry.isHls) : isHlsUrl(url, '', explicitMime);
    let isInPageServiceWorkerHls = Boolean(netEntry && netEntry.isInPageServiceWorkerHls);
    let isYouTube = inYouTube || Boolean(netEntry && netEntry.isYouTube);
    let dashAudioStream = null;
    let isMuxed = Boolean(netEntry && netEntry.isMuxed);
    let isSabrProtected = false;
    let qualityLabel = netEntry && netEntry.qualityLabel ? netEntry.qualityLabel : '';

    // Pair blob:, YouTube, TikTok, Facebook, or base-path <video> with real network stream
    syncSpaStateFromLocationOrVideo(video);
    const spaMinTs = spaNavigationEpochTs > 0 ? Math.max(0, spaNavigationEpochTs - 1200) : 0;
    const bestNetVidCheck = (!inYouTube && !inTikTok && !inFacebook)
      ? (findBestNetworkMedia('VID', { minCapturedAt: spaMinTs }) || (spaMinTs === 0 ? findBestNetworkMedia('VID') : null))
      : null;
    const shouldUpgradeToConfirmedHls = Boolean(
      bestNetVidCheck &&
        (bestNetVidCheck.isInPageServiceWorkerHls ||
          (bestNetVidCheck.confirmedManifest && !isHlsUrl(url, '', explicitMime)))
    );

    if (inYouTube) {
      const yt = getYouTubeStreams();
      const chosen = yt.bestMuxed || yt.bestDashVideo;
      if (chosen) {
        networkFallbackUrl = chosen.url;
        netEntry = chosen;
        streamReferer = chosen.requestReferer || '';
        isMuxed = Boolean(chosen.isMuxed);
        qualityLabel = chosen.qualityLabel || qualityLabel;
        isYouTube = true;
        if (!url) url = chosen.url;
      } else {
        isSabrProtected = Boolean(yt.hasSabr || yt.hasCipherOnly);
      }
      if (!yt.bestMuxed && yt.bestDashAudio) {
        dashAudioStream = yt.bestDashAudio;
      }
    } else if (inTikTok) {
      // TikTok: trigger background live Fiber probe & bind exact playUrl / TikTok CDN MP4!
      if (!readFreshVideoIdentity(video)) {
        probeVideoFiberIdentity(video, 120).catch(() => {});
      }
      if (ttInfo && ttInfo.playUrl && (!url || url.startsWith('blob:'))) {
        networkFallbackUrl = ttInfo.playUrl;
        streamReferer = 'https://www.tiktok.com/';
        if (!url) url = ttInfo.playUrl;
      } else if (!url || url.startsWith('blob:')) {
        const bestTtVid = findBestTikTokNetworkVideo();
        if (bestTtVid && bestTtVid.url) {
          networkFallbackUrl = bestTtVid.url;
          netEntry = bestTtVid;
          streamReferer = bestTtVid.requestReferer || 'https://www.tiktok.com/';
          qualityLabel = bestTtVid.qualityLabel || qualityLabel;
          if (!url) url = bestTtVid.url;
        }
      }
    } else if (inFacebook) {
      // Facebook: trigger background live Fiber probe & prefer Fiber/GraphQL HD/SD progressive URLs, else stripped fbcdn.net Video + Audio DASH tracks!
      if (!readFreshVideoIdentity(video)) {
        probeVideoFiberIdentity(video, 120).catch(() => {});
      }
      const fbBestDirect = (fbInfo && (fbInfo.hdUrl || fbInfo.sdUrl || fbInfo.dashVideoUrl)) || '';
      if (fbBestDirect) {
        if (!url || url.startsWith('blob:')) {
          networkFallbackUrl = fbBestDirect;
          streamReferer = 'https://www.facebook.com/';
          qualityLabel = fbInfo.hdUrl ? 'HD' : (fbInfo.sdUrl ? 'SD' : qualityLabel);
          if (!url) url = fbBestDirect;
        }
      } else if (fbStreams.bestVideo && fbStreams.bestVideo.url) {
        if (!url || url.startsWith('blob:')) {
          networkFallbackUrl = fbStreams.bestVideo.url;
          netEntry = fbStreams.bestVideo;
          streamReferer = fbStreams.bestVideo.requestReferer || 'https://www.facebook.com/';
          qualityLabel = fbStreams.bestVideo.qualityLabel || qualityLabel;
          if (!url) url = fbStreams.bestVideo.url;
        }
      }
      if (fbInfo && fbInfo.dashAudioUrl) {
        dashAudioStream = { url: fbInfo.dashAudioUrl, format: 'M4A', mediaType: 'AUD' };
      } else if (fbStreams.bestAudio && fbStreams.bestAudio.url) {
        dashAudioStream = fbStreams.bestAudio;
      }
    } else if (!url || url.startsWith('blob:') || shouldUpgradeToConfirmedHls) {
      const bestNetVid = bestNetVidCheck || findBestNetworkMedia('VID');
      if (bestNetVid) {
        networkFallbackUrl = bestNetVid.url;
        netEntry = bestNetVid;
        streamReferer = bestNetVid.requestReferer || '';
        isHls = Boolean(bestNetVid.isHls) || isHlsUrl(bestNetVid.url, bestNetVid.format, bestNetVid.mimeType);
        isInPageServiceWorkerHls = Boolean(bestNetVid.isInPageServiceWorkerHls);
        isYouTube = Boolean(bestNetVid.isYouTube);
        isMuxed = Boolean(bestNetVid.isMuxed);
        qualityLabel = bestNetVid.qualityLabel || qualityLabel;
        if (!url) url = bestNetVid.url;
      }
    }

    if (!url && !ytWatchUrl && !(ttInfo && ttInfo.postUrl) && !(fbInfo && fbInfo.postUrl)) return null;

    const effectiveUrl = networkFallbackUrl || url || (ttInfo && ttInfo.postUrl) || (fbInfo && fbInfo.postUrl) || '';
    const { format, ext, mimeType } = isHls
      ? { format: 'HLS', ext: 'm3u8', mimeType: 'application/vnd.apple.mpegurl' }
      : inferFormatAndExt(effectiveUrl, 'VID', netEntry, explicitMime);

    const effectiveHeight = (netEntry && netEntry.height) || vidH || 0;
    const directVideoUrl =
      (inTikTok && ttInfo && ttInfo.playUrl ? ttInfo.playUrl : '') ||
      (inFacebook && fbInfo && (fbInfo.hdUrl || fbInfo.sdUrl) ? (fbInfo.hdUrl || fbInfo.sdUrl) : '') ||
      (url && /^https?:/i.test(url) && !url.startsWith('blob:') ? url : '') ||
      (networkFallbackUrl && /^https?:/i.test(networkFallbackUrl) && !networkFallbackUrl.startsWith('blob:') ? networkFallbackUrl : '');
    const fbFallbackVideoUrl =
      (fbInfo && (fbInfo.hdUrl || fbInfo.sdUrl || fbInfo.dashVideoUrl)) ||
      (fbStreams.bestVideo && fbStreams.bestVideo.url) ||
      (inFacebook ? directVideoUrl : '');
    const fbFallbackAudioUrl =
      (fbInfo && !fbInfo.hdUrl && !fbInfo.sdUrl && fbInfo.dashAudioUrl ? fbInfo.dashAudioUrl : '') ||
      (fbStreams.bestAudio && fbStreams.bestAudio.url) ||
      '';
    const hlsKey = effectiveUrl ? normalizeUrlKey(effectiveUrl) : '';
    const hlsVariants = hlsKey && hlsVariantsMap.has(hlsKey) ? hlsVariantsMap.get(hlsKey) : [];

    return {
      element: video,
      rect,
      url,
      networkFallbackUrl,
      dashAudioStream,
      streamReferer,
      isHls,
      isInPageServiceWorkerHls,
      hlsVariants,
      isYouTube,
      isTikTok: Boolean(inTikTok),
      tiktokPostUrl: (ttInfo && ttInfo.postUrl) || '',
      tiktokVideoId: (ttInfo && ttInfo.videoId) || '',
      tiktokTitle: (ttInfo && ttInfo.title) || '',
      directVideoUrl,
      isFacebook: Boolean(inFacebook),
      fbPostUrl: (fbInfo && fbInfo.postUrl) || '',
      fbVideoId: (fbInfo && fbInfo.videoId) || '',
      fbTitle: (fbInfo && fbInfo.title) || '',
      fbHdUrl: (fbInfo && fbInfo.hdUrl) || '',
      fbSdUrl: (fbInfo && fbInfo.sdUrl) || '',
      fallbackVideoUrl: fbFallbackVideoUrl,
      fallbackAudioUrl: fbFallbackAudioUrl,
      isMuxed,
      isSabrProtected,
      youtubeVideoId: ytVideoId || (netEntry && netEntry.youtubeVideoId) || '',
      youtubeWatchUrl: ytWatchUrl || (netEntry && netEntry.youtubeWatchUrl) || '',
      qualityLabel: qualityLabel || heightToShortLabel(effectiveHeight),
      poster: resolveUrl(video.getAttribute('poster')),
      mediaType: 'VID',
      format,
      ext,
      mimeType,
      width: vidW || dispW,
      height: effectiveHeight || dispH,
      duration: formatDuration(video.duration),
      size: netEntry ? netEntry.size : null,
      isCanvas: false,
      source: 'DOM',
    };
  }

  function analyzeAudioElement(audio, rect) {
    const dispW = Math.round(rect.width);
    const dispH = Math.round(rect.height);

    if (dispW < MIN_SIZE_PX || dispH < MIN_AUDIO_HEIGHT_PX) return null;

    let url = resolveUrl(audio.currentSrc) || resolveUrl(audio.getAttribute('src')) || resolveUrl(audio.getAttribute('data-src'));
    let explicitMime = '';

    const sourceEls = audio.querySelectorAll('source');
    for (const s of sourceEls) {
      const sUrl = resolveUrl(s.getAttribute('src') || s.getAttribute('data-src'));
      if (sUrl) {
        if (!url || (url.startsWith('blob:') && !sUrl.startsWith('blob:'))) {
          url = sUrl;
          explicitMime = s.getAttribute('type') || '';
        }
      }
    }

    let netEntry = url ? networkMediaMap.get(normalizeUrlKey(url)) : null;
    let networkFallbackUrl = '';
    let streamReferer = netEntry ? (netEntry.requestReferer || '') : '';

    if (!url || url.startsWith('blob:')) {
      const bestNetAud = findBestNetworkMedia('AUD');
      if (bestNetAud) {
        networkFallbackUrl = bestNetAud.url;
        netEntry = bestNetAud;
        streamReferer = bestNetAud.requestReferer || '';
        if (!url) url = bestNetAud.url;
      }
    }

    if (!url) return null;

    const { format, ext, mimeType } = inferFormatAndExt(networkFallbackUrl || url, 'AUD', netEntry, explicitMime);

    return {
      element: audio,
      rect,
      url,
      networkFallbackUrl,
      streamReferer,
      isHls: isHlsUrl(networkFallbackUrl || url, format, mimeType),
      mediaType: 'AUD',
      format,
      ext,
      mimeType,
      width: 0,
      height: 0,
      duration: formatDuration(audio.duration),
      size: netEntry ? netEntry.size : null,
      isCanvas: false,
      source: 'DOM',
    };
  }

  function analyzeCanvasElement(canvas, rect) {
    const dispW = Math.round(rect.width);
    const dispH = Math.round(rect.height);
    const cW = canvas.width || 0;
    const cH = canvas.height || 0;

    if (dispW < MIN_SIZE_PX || dispH < MIN_SIZE_PX) return null;
    if (cW < MIN_SIZE_PX || cH < MIN_SIZE_PX) return null;

    return {
      element: canvas,
      rect,
      url: '',
      mediaType: 'IMG',
      format: 'PNG',
      ext: 'png',
      mimeType: 'image/png',
      width: cW,
      height: cH,
      size: null,
      isCanvas: true,
      source: 'DOM',
    };
  }

  function probeBackgroundImageDimensions(url) {
    if (!url || bgMetaCache.has(url)) return;
    bgMetaCache.set(url, { width: 0, height: 0 });
    const probe = new Image();
    probe.onload = () => {
      bgMetaCache.set(url, { width: probe.naturalWidth || 0, height: probe.naturalHeight || 0 });
      if (activeMediaInfo && activeMediaInfo.url === url && activeMediaInfo.isBackgroundImage) {
        if (probe.naturalWidth >= MIN_SIZE_PX && probe.naturalHeight >= MIN_SIZE_PX) {
          activeMediaInfo.width = probe.naturalWidth;
          activeMediaInfo.height = probe.naturalHeight;
          updateToolbarBadge(activeMediaInfo);
        }
      }
    };
    probe.onerror = () => {
      bgMetaCache.set(url, { width: -1, height: -1 });
    };
    probe.src = url;
  }

  function analyzeBackgroundImageElement(el, rect) {
    const dispW = Math.round(rect.width);
    const dispH = Math.round(rect.height);
    if (dispW < MIN_SIZE_PX || dispH < MIN_SIZE_PX) return null;

    const tag = el.tagName;
    if (tag === 'HTML' || tag === 'BODY') return null;

    const style = window.getComputedStyle(el);
    if (!style || style.backgroundImage === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
      return null;
    }

    const url = extractCssBackgroundUrl(style.backgroundImage);
    if (!url) return null;

    const cached = bgMetaCache.get(url);
    if (cached) {
      if (cached.width > 0 && cached.height > 0 && (cached.width < MIN_SIZE_PX || cached.height < MIN_SIZE_PX)) {
        return null;
      }
    } else {
      probeBackgroundImageDimensions(url);
    }

    const netEntry = networkMediaMap.get(normalizeUrlKey(url));
    const { format, ext, mimeType } = inferFormatAndExt(url, 'IMG', netEntry, '');

    return {
      element: el,
      rect,
      url,
      mediaType: 'IMG',
      format,
      ext,
      mimeType,
      width: cached && cached.width > 0 ? cached.width : dispW,
      height: cached && cached.height > 0 ? cached.height : dispH,
      size: netEntry ? netEntry.size : null,
      isCanvas: false,
      isBackgroundImage: true,
      source: 'DOM',
    };
  }

  // -------------------------------------------------------------------------
  // Overlay Piercing Engine (document.elementsFromPoint + Open Shadow Roots)
  // -------------------------------------------------------------------------

  function collectElementsAtPoint(x, y) {
    const collected = [];
    const seen = new Set();

    function collectFromRoot(root) {
      if (!root || typeof root.elementsFromPoint !== 'function') return;
      let list;
      try {
        list = root.elementsFromPoint(x, y);
      } catch (_) {
        return;
      }
      for (const el of list) {
        if (!el || el.id === HOST_ID || seen.has(el)) continue;
        seen.add(el);
        collected.push(el);
        if (el.shadowRoot && el.id !== HOST_ID) {
          collectFromRoot(el.shadowRoot);
        }
      }
    }

    collectFromRoot(document);
    return collected;
  }

  function getEffectiveElementZIndex(el) {
    let maxZ = 0;
    let cur = el;
    for (let depth = 0; depth < 12 && cur && cur.nodeType === 1; depth++) {
      try {
        const cs = window.getComputedStyle(cur);
        if (cs) {
          const z = parseInt(cs.zIndex, 10);
          if (!Number.isNaN(z) && z > maxZ) maxZ = z;
        }
      } catch (_) {}
      cur = cur.parentElement;
    }
    return maxZ;
  }

  function isVideoVisibleInViewport(v, rect) {
    if (!v || !rect) return false;
    if (rect.width < 48 || rect.height < 48) return false;
    const vw = window.innerWidth || 0;
    const vh = window.innerHeight || 0;
    if (rect.right <= 0 || rect.bottom <= 0 || rect.left >= vw || rect.top >= vh) return false;
    try {
      const cs = window.getComputedStyle(v);
      if (cs) {
        if (cs.display === 'none' || cs.visibility === 'hidden') return false;
        const op = parseFloat(cs.opacity);
        if (!Number.isNaN(op) && op <= 0) return false;
      }
    } catch (_) {}
    return true;
  }

  function scoreVideoHitCandidate(v, rect, x, y, domOrderIdx) {
    const vw = window.innerWidth || 1;
    const vh = window.innerHeight || 1;
    const interW = Math.max(0, Math.min(rect.right, vw) - Math.max(rect.left, 0));
    const interH = Math.max(0, Math.min(rect.bottom, vh) - Math.max(rect.top, 0));
    const visibleArea = interW * interH;
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const diag = Math.hypot(rect.width, rect.height) || 1;
    const distNorm = Math.min(1.5, Math.hypot(x - cx, y - cy) / diag);

    let score = 0;
    // 1. Actively playing video wins decisively
    if (!v.paused && v.readyState >= 2) score += 1000000;
    else if (v.readyState >= 2) score += 200000;
    // 2. Visible intersection ratio + proximity to pointer center
    const areaRatio = Math.min(1, visibleArea / Math.max(1, rect.width * rect.height));
    score += areaRatio * 50000;
    score += (1.5 - distNorm) * 20000;
    // 3. Higher z-index
    score += Math.min(5000, getEffectiveElementZIndex(v));
    // 4. Later DOM appearance tie-breaker
    score += Math.min(500, domOrderIdx);
    return score;
  }

  function detectMediaAtPoint(x, y) {
    const elements = collectElementsAtPoint(x, y);

    const videoCandidates = [];
    const seenVideos = new Set();
    let bestAudio = null;
    let bestImg = null;
    let bestCanvas = null;
    let bestBg = null;

    // 1. Collect elements directly under cursor (piercing open Shadow Roots)
    for (let i = 0; i < elements.length; i++) {
      const el = elements[i];
      const tag = el.tagName;
      if (!tag) continue;

      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;

      if (tag === 'VIDEO' && !seenVideos.has(el)) {
        if (isVideoVisibleInViewport(el, rect)) {
          seenVideos.add(el);
          videoCandidates.push({ el, rect, domIdx: i });
        }
      } else if (tag === 'AUDIO' && !bestAudio) {
        bestAudio = analyzeAudioElement(el, rect);
      } else if (tag === 'IMG' && !bestImg) {
        bestImg = analyzeImageElement(el, rect);
      } else if (tag === 'PICTURE' && !bestImg) {
        const innerImg = el.querySelector('img');
        if (innerImg) {
          bestImg = analyzeImageElement(innerImg, innerImg.getBoundingClientRect());
        }
      } else if (tag === 'CANVAS' && !bestCanvas) {
        bestCanvas = analyzeCanvasElement(el, rect);
      } else if (!bestBg && tag !== 'SVG' && tag !== 'PATH') {
        if (i < 10) {
          bestBg = analyzeBackgroundImageElement(el, rect);
        }
      }
    }

    // 2. Geometric Video Hit-Test across ALL live <video> elements (all sites, 8px edge tolerance)
    const MARGIN = 8;
    const liveVideos = getAllLiveVideos();
    for (let idx = 0; idx < liveVideos.length; idx++) {
      const v = liveVideos[idx];
      if (!v || seenVideos.has(v)) continue;
      const vr = v.getBoundingClientRect();
      if (!isVideoVisibleInViewport(v, vr)) continue;
      if (
        x >= vr.left - MARGIN &&
        x <= vr.right + MARGIN &&
        y >= vr.top - MARGIN &&
        y <= vr.bottom + MARGIN
      ) {
        seenVideos.add(v);
        videoCandidates.push({ el: v, rect: vr, domIdx: idx });
      }
    }

    // 3. Multi-video conflict scoring: pick exactly 1 winning <video>
    let bestVideo = null;
    if (videoCandidates.length > 0) {
      videoCandidates.sort((a, b) => {
        const sb = scoreVideoHitCandidate(b.el, b.rect, x, y, b.domIdx);
        const sa = scoreVideoHitCandidate(a.el, a.rect, x, y, a.domIdx);
        if (sb !== sa) return sb - sa;
        if (typeof a.el.compareDocumentPosition === 'function') {
          const pos = a.el.compareDocumentPosition(b.el);
          if (pos & 4) return 1;  // b follows a -> b wins
          if (pos & 2) return -1; // a follows b -> a wins
        }
        return 0;
      });
      for (const cand of videoCandidates) {
        const analyzed = analyzeVideoElement(cand.el, cand.rect);
        if (analyzed) {
          bestVideo = analyzed;
          break;
        }
      }
    }

    return bestVideo || bestAudio || bestImg || bestCanvas || bestBg || null;
  }

  function findLargestPlayingVideoInViewport() {
    const liveVideos = getAllLiveVideos();
    let best = null;
    let bestScore = -1;
    const vw = window.innerWidth || 1;
    const vh = window.innerHeight || 1;
    for (const v of liveVideos) {
      const r = v.getBoundingClientRect();
      if (!isVideoVisibleInViewport(v, r)) continue;
      const interW = Math.max(0, Math.min(r.right, vw) - Math.max(r.left, 0));
      const interH = Math.max(0, Math.min(r.bottom, vh) - Math.max(r.top, 0));
      const area = interW * interH;
      const score = (!v.paused && v.readyState >= 2 ? 1e9 : 0) + area;
      if (score > bestScore) {
        const analyzed = analyzeVideoElement(v, r);
        if (analyzed) {
          best = analyzed;
          bestScore = score;
        }
      }
    }
    return best;
  }

  // -------------------------------------------------------------------------
  // Ultra-Compact Mini Pill Shadow DOM Hover UI (<= 26px height, icon-only)
  // -------------------------------------------------------------------------

  const SHADOW_STYLES = `
    :host {
      all: initial;
      position: fixed !important;
      top: 0 !important;
      left: 0 !important;
      width: 0 !important;
      height: 0 !important;
      z-index: 2147483647 !important;
      pointer-events: none !important;
    }

    * {
      box-sizing: border-box;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, Arial, sans-serif;
    }

    .sh-toolbar {
      position: fixed;
      display: inline-flex;
      align-items: center;
      gap: 4px;
      height: 26px;
      max-height: 26px;
      padding: 2px 6px;
      background: rgba(15, 23, 42, 0.88);
      color: #f8fafc;
      border: 1px solid rgba(255, 255, 255, 0.22);
      border-radius: 999px;
      box-shadow: 0 4px 14px rgba(2, 6, 23, 0.48);
      backdrop-filter: blur(8px);
      -webkit-backdrop-filter: blur(8px);
      pointer-events: auto;
      opacity: 0;
      transform: translateY(-2px);
      transition: opacity 140ms ease, transform 140ms ease, background 140ms ease;
      visibility: hidden;
      white-space: nowrap;
      user-select: none;
      font-size: 11px;
      line-height: 1;
    }

    .sh-toolbar.visible {
      opacity: var(--sh-pill-opacity, 0.65);
      transform: translateY(0);
      visibility: visible;
    }

    .sh-toolbar.visible:hover {
      opacity: 1;
      background: rgba(15, 23, 42, 0.96);
      border-color: rgba(255, 255, 255, 0.34);
    }

    .sh-badge {
      display: inline-flex;
      align-items: center;
      padding: 0 4px;
      font-size: 11px;
      font-weight: 700;
      letter-spacing: 0.01em;
      color: #f8fafc;
      line-height: 1;
    }

    .sh-badge.vid {
      color: #7dd3fc;
    }

    .sh-badge.aud {
      color: #e9d5ff;
    }

    .sh-progress {
      display: inline-flex;
      align-items: center;
      padding: 0 3px;
      font-size: 10.5px;
      font-weight: 700;
      color: #38bdf8;
      letter-spacing: 0.01em;
    }

    .sh-progress.merging {
      color: #c4b5fd;
    }

    .sh-progress.done {
      color: #34d399;
    }

    .sh-progress.recording {
      color: #fca5a5;
    }

    .sh-progress.hidden {
      display: none;
    }

    .sh-divider {
      width: 1px;
      height: 12px;
      background: rgba(255, 255, 255, 0.22);
      flex-shrink: 0;
    }

    .sh-icon-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 20px;
      height: 20px;
      padding: 0;
      border: none;
      border-radius: 50%;
      background: rgba(255, 255, 255, 0.12);
      color: #f8fafc;
      cursor: pointer;
      transition: background 120ms ease, color 120ms ease, transform 80ms ease;
      outline: none;
      flex-shrink: 0;
    }

    .sh-icon-btn:hover:not(:disabled) {
      background: rgba(255, 255, 255, 0.26);
      color: #ffffff;
    }

    .sh-icon-btn:active:not(:disabled) {
      transform: scale(0.92);
    }

    .sh-icon-btn:disabled {
      opacity: 0.45;
      cursor: not-allowed;
    }

    .sh-icon-btn.hidden {
      display: none;
    }

    .sh-icon-btn.primary {
      background: rgba(99, 102, 241, 0.72);
      color: #f8fafc;
    }

    .sh-icon-btn.primary:hover:not(:disabled) {
      background: #6366f1;
      color: #ffffff;
    }

    .sh-icon-btn.audio-btn {
      background: rgba(168, 85, 247, 0.45);
      color: #f8fafc;
    }

    .sh-icon-btn.audio-btn:hover:not(:disabled) {
      background: #9333ea;
      color: #ffffff;
    }

    .sh-icon-btn.ytdlp-btn {
      background: rgba(245, 158, 11, 0.35);
      color: #fef08a;
    }

    .sh-icon-btn.ytdlp-btn:hover:not(:disabled) {
      background: #d97706;
      color: #ffffff;
    }

    .sh-icon-btn.ytdlp-btn.highlight {
      background: #f59e0b;
      color: #0f172a;
    }

    .sh-icon-btn.rec-btn {
      background: rgba(239, 68, 68, 0.28);
      color: #fca5a5;
    }

    .sh-icon-btn.rec-btn:hover:not(:disabled) {
      background: #ef4444;
      color: #ffffff;
    }

    .sh-icon-btn.rec-btn.suggest {
      background: #ef4444;
      color: #ffffff;
      box-shadow: 0 0 0 2px rgba(248, 113, 113, 0.55);
    }

    .sh-icon-btn.rec-btn.recording {
      background: #dc2626 !important;
      color: #ffffff !important;
      animation: sh-rec-pulse 1.1s ease-in-out infinite;
    }

    @keyframes sh-rec-pulse {
      0%, 100% { box-shadow: 0 0 0 0 rgba(239, 68, 68, 0.65); }
      50% { box-shadow: 0 0 0 4px rgba(239, 68, 68, 0); }
    }

    .sh-icon-btn.success {
      background: #10b981 !important;
      color: #ffffff !important;
    }

    .sh-icon-btn.error {
      background: #ef4444 !important;
      color: #ffffff !important;
    }

    .sh-toast {
      position: fixed;
      display: inline-flex;
      align-items: center;
      gap: 8px;
      max-width: 340px;
      padding: 6px 10px;
      border-radius: 8px;
      background: rgba(127, 29, 29, 0.96);
      border: 1px solid #ef4444;
      color: #ffffff;
      font-size: 11.5px;
      font-weight: 500;
      line-height: 1.35;
      box-shadow: 0 8px 20px rgba(0, 0, 0, 0.45);
      backdrop-filter: blur(8px);
      pointer-events: auto;
      opacity: 0;
      transform: translateY(-4px);
      transition: opacity 150ms ease, transform 150ms ease;
      visibility: hidden;
      word-break: break-word;
    }

    .sh-toast-text {
      flex: 1;
      min-width: 0;
    }

    .sh-toast-copy-btn {
      flex-shrink: 0;
      height: 22px;
      padding: 0 7px;
      border-radius: 5px;
      border: 1px solid rgba(255, 255, 255, 0.35);
      background: rgba(255, 255, 255, 0.14);
      color: #ffffff;
      font-size: 10.5px;
      font-weight: 700;
      cursor: pointer;
      white-space: nowrap;
      transition: background 120ms ease;
    }

    .sh-toast-copy-btn:hover {
      background: rgba(255, 255, 255, 0.28);
    }

    .sh-toast-copy-btn.copied {
      background: #10b981;
      border-color: #10b981;
    }

    .sh-toast-copy-btn.hidden {
      display: none;
    }

    .sh-toast.info {
      background: rgba(15, 23, 42, 0.96);
      border-color: #38bdf8;
      color: #f8fafc;
    }

    .sh-toast.success {
      background: rgba(6, 78, 59, 0.96);
      border-color: #10b981;
      color: #ffffff;
    }

    .sh-toast.visible {
      opacity: 1;
      transform: translateY(0);
      visibility: visible;
    }

    .sh-icon,
    .sh-icon-btn svg {
      display: block !important;
      width: 14px !important;
      height: 14px !important;
      stroke: #ffffff !important;
      opacity: 1 !important;
      visibility: visible !important;
      flex-shrink: 0;
      pointer-events: none;
    }

    .sh-spinner {
      width: 12px;
      height: 12px;
      border: 1.8px solid rgba(255, 255, 255, 0.3);
      border-top-color: #ffffff;
      border-radius: 50%;
      animation: sh-spin 0.65s linear infinite;
    }

    .sh-highlight-box {
      position: fixed;
      pointer-events: none;
      border: 1.5px solid rgba(56, 189, 248, 0.85);
      border-radius: 4px;
      box-shadow: 0 0 0 1px rgba(15, 23, 42, 0.35), inset 0 0 0 1px rgba(56, 189, 248, 0.2);
      opacity: 0;
      visibility: hidden;
      transition: opacity 120ms ease;
    }

    .sh-highlight-box.visible {
      opacity: 1;
      visibility: visible;
    }

    .sh-icon-btn.quality-btn {
      width: 16px;
      min-width: 16px;
      padding: 0 2px;
      font-size: 10px;
      font-weight: 700;
      color: #e2e8f0;
      margin-left: -2px;
    }

    .sh-quality-menu {
      position: fixed;
      display: none;
      flex-direction: column;
      gap: 2px;
      min-width: 132px;
      max-width: 210px;
      padding: 4px;
      background: rgba(15, 23, 42, 0.96);
      color: #f8fafc;
      border: 1px solid rgba(148, 163, 184, 0.35);
      border-radius: 8px;
      box-shadow: 0 10px 24px rgba(2, 6, 23, 0.62);
      backdrop-filter: blur(10px);
      -webkit-backdrop-filter: blur(10px);
      pointer-events: auto;
      z-index: 10;
    }

    .sh-quality-menu.visible {
      display: flex;
    }

    .sh-quality-opt {
      appearance: none;
      border: none;
      background: transparent;
      color: #f1f5f9;
      font-size: 11px;
      font-weight: 600;
      text-align: left;
      padding: 5px 8px;
      border-radius: 5px;
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      white-space: nowrap;
    }

    .sh-quality-opt:hover {
      background: rgba(56, 189, 248, 0.24);
      color: #ffffff;
    }

    .sh-quality-opt .q-tag {
      font-size: 9.5px;
      color: #38bdf8;
      font-weight: 700;
    }

    .sh-toast-open-btn {
      appearance: none;
      border: 1px solid rgba(255, 255, 255, 0.45);
      background: rgba(255, 255, 255, 0.16);
      color: #ffffff;
      font-size: 10.5px;
      font-weight: 700;
      padding: 2px 7px;
      border-radius: 5px;
      cursor: pointer;
      white-space: nowrap;
      flex-shrink: 0;
    }

    .sh-toast-open-btn:hover {
      background: rgba(255, 255, 255, 0.28);
    }

    .sh-toast-open-btn.hidden {
      display: none !important;
    }

    @keyframes sh-spin {
      to { transform: rotate(360deg); }
    }
  `;

  const SVG_NS = 'http://www.w3.org/2000/svg';

  const ICON_DEFS = {
    download: [
      ['path', { d: 'M12 4v11' }],
      ['path', { d: 'm7.5 11.5 4.5 4.5 4.5-4.5' }],
      ['path', { d: 'M5 19.5h14' }],
    ],
    audio: [
      ['path', { d: 'M9 18V5l12-2v13' }],
      ['circle', { cx: '6', cy: '18', r: '3' }],
      ['circle', { cx: '18', cy: '16', r: '3' }],
    ],
    terminal: [
      ['polyline', { points: '4 17 10 11 4 5' }],
      ['line', { x1: '12', y1: '19', x2: '20', y2: '19' }],
    ],
    copy: [
      ['rect', { x: '9', y: '9', width: '12', height: '12', rx: '2' }],
      ['path', { d: 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1' }],
    ],
    check: [
      ['path', { d: 'M20 6 9 17l-5-5' }],
    ],
    error: [
      ['path', { d: 'M18 6 6 18' }],
      ['path', { d: 'm6 6 12 12' }],
    ],
    rec: [
      ['circle', { cx: '12', cy: '12', r: '8' }],
      ['circle', { cx: '12', cy: '12', r: '3.2', fill: '#ffffff' }],
    ],
    stop: [
      ['rect', { x: '7', y: '7', width: '10', height: '10', rx: '1.5', fill: '#ffffff' }],
    ],
  };

  const ICON_DOWNLOAD = 'download';
  const ICON_AUDIO = 'audio';
  const ICON_TERMINAL = 'terminal';
  const ICON_COPY = 'copy';
  const ICON_CHECK = 'check';
  const ICON_ERROR = 'error';
  const ICON_REC = 'rec';
  const ICON_STOP = 'stop';

  function setButtonSvg(btn, iconName) {
    btn.textContent = '';
    const shapes = ICON_DEFS[iconName];
    if (!shapes) return;

    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('class', 'sh-icon');
    svg.setAttribute('width', '14');
    svg.setAttribute('height', '14');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', '#ffffff');
    svg.setAttribute('stroke-width', '2.2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');

    for (const [tag, attrs] of shapes) {
      const el = document.createElementNS(SVG_NS, tag);
      for (const [k, v] of Object.entries(attrs)) {
        el.setAttribute(k, v);
      }
      svg.appendChild(el);
    }

    btn.appendChild(svg);
  }

  function ensureShadowUI() {
    if (shadowHost && shadowHost.isConnected && shadowRoot && uiRefs) {
      return uiRefs;
    }

    const existing = document.getElementById(HOST_ID);
    if (existing) existing.remove();

    shadowHost = document.createElement('div');
    shadowHost.id = HOST_ID;
    shadowHost.style.cssText = 'all: initial; position: fixed !important; top: 0 !important; left: 0 !important; width: 0 !important; height: 0 !important; z-index: 2147483647 !important; pointer-events: none !important;';

    shadowRoot = shadowHost.attachShadow({ mode: 'open' });

    const styleEl = document.createElement('style');
    styleEl.textContent = SHADOW_STYLES;

    const toolbar = document.createElement('div');
    toolbar.className = 'sh-toolbar';

    const badge = document.createElement('span');
    badge.className = 'sh-badge';

    const progressEl = document.createElement('span');
    progressEl.className = 'sh-progress hidden';

    const divider = document.createElement('span');
    divider.className = 'sh-divider';

    const downloadBtn = document.createElement('button');
    downloadBtn.type = 'button';
    downloadBtn.className = 'sh-icon-btn primary';
    downloadBtn.title = 'Tải xuống (Alt+D)';
    downloadBtn.setAttribute('aria-label', 'Tải xuống');

    const qualityBtn = document.createElement('button');
    qualityBtn.type = 'button';
    qualityBtn.className = 'sh-icon-btn quality-btn hidden';
    qualityBtn.textContent = '▾';
    qualityBtn.title = 'Chọn chất lượng / định dạng';
    qualityBtn.setAttribute('aria-label', 'Chọn chất lượng');

    const recBtn = document.createElement('button');
    recBtn.type = 'button';
    recBtn.className = 'sh-icon-btn rec-btn hidden';
    recBtn.title = 'Ghi luồng trực tiếp (REC) — miễn nhiễm lỗi 403';
    recBtn.setAttribute('aria-label', 'Ghi luồng trực tiếp');

    const audioBtn = document.createElement('button');
    audioBtn.type = 'button';
    audioBtn.className = 'sh-icon-btn audio-btn hidden';
    audioBtn.title = 'Tải Audio (MP3 qua Bridge)';
    audioBtn.setAttribute('aria-label', 'Tải Audio');

    const ytdlpBtn = document.createElement('button');
    ytdlpBtn.type = 'button';
    ytdlpBtn.className = 'sh-icon-btn ytdlp-btn hidden';
    ytdlpBtn.title = 'Copy lệnh yt-dlp (1080p/Best có tiếng)';
    ytdlpBtn.setAttribute('aria-label', 'Copy lệnh yt-dlp');

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'sh-icon-btn';
    copyBtn.title = 'Copy URL';
    copyBtn.setAttribute('aria-label', 'Copy URL');

    toolbar.appendChild(badge);
    toolbar.appendChild(progressEl);
    toolbar.appendChild(divider);
    toolbar.appendChild(downloadBtn);
    toolbar.appendChild(qualityBtn);
    toolbar.appendChild(recBtn);
    toolbar.appendChild(audioBtn);
    toolbar.appendChild(ytdlpBtn);
    toolbar.appendChild(copyBtn);

    const highlightBox = document.createElement('div');
    highlightBox.className = 'sh-highlight-box';

    const qualityMenu = document.createElement('div');
    qualityMenu.className = 'sh-quality-menu';

    const toast = document.createElement('div');
    toast.className = 'sh-toast';
    const toastText = document.createElement('span');
    toastText.className = 'sh-toast-text';
    const toastCopyBtn = document.createElement('button');
    toastCopyBtn.type = 'button';
    toastCopyBtn.className = 'sh-toast-copy-btn hidden';
    toastCopyBtn.textContent = 'Copy lỗi';
    const toastOpenFolderBtn = document.createElement('button');
    toastOpenFolderBtn.type = 'button';
    toastOpenFolderBtn.className = 'sh-toast-open-btn hidden';
    toastOpenFolderBtn.textContent = 'Mở thư mục';
    toast.appendChild(toastText);
    toast.appendChild(toastOpenFolderBtn);
    toast.appendChild(toastCopyBtn);

    shadowRoot.appendChild(styleEl);
    shadowRoot.appendChild(highlightBox);
    shadowRoot.appendChild(toolbar);
    shadowRoot.appendChild(qualityMenu);
    shadowRoot.appendChild(toast);

    (document.documentElement || document.body).appendChild(shadowHost);

    toolbar.addEventListener('mouseenter', () => {
      isPointerInToolbar = true;
      cancelHideTimer();
      showTargetHighlightBox();
    });

    toolbar.addEventListener('mouseleave', () => {
      isPointerInToolbar = false;
      if (!qualityMenu.classList.contains('visible')) {
        hideTargetHighlightBox();
        scheduleHideUI();
      }
    });

    qualityMenu.addEventListener('mouseenter', () => {
      isPointerInToolbar = true;
      cancelHideTimer();
    });

    qualityMenu.addEventListener('mouseleave', () => {
      isPointerInToolbar = false;
      closeQualityMenu();
      hideTargetHighlightBox();
      scheduleHideUI();
    });

    toast.addEventListener('mouseenter', () => {
      isPointerInToast = true;
      clearTimeout(toastTimer);
    });

    toast.addEventListener('mouseleave', () => {
      isPointerInToast = false;
      toastTimer = setTimeout(() => {
        if (uiRefs && uiRefs.toast && !isPointerInToast) {
          uiRefs.toast.classList.remove('visible');
        }
      }, 2200);
    });

    const stopEvent = (e) => {
      e.preventDefault();
      e.stopPropagation();
    };
    toolbar.addEventListener('mousedown', stopEvent);
    toolbar.addEventListener('pointerdown', stopEvent);
    qualityMenu.addEventListener('mousedown', stopEvent);
    qualityMenu.addEventListener('pointerdown', stopEvent);
    toast.addEventListener('mousedown', stopEvent);
    toast.addEventListener('pointerdown', stopEvent);

    toastOpenFolderBtn.addEventListener('click', async (e) => {
      e.preventDefault();
      e.stopPropagation();
      const fp = toastOpenFolderBtn.dataset.filePath || '';
      const fn = toastOpenFolderBtn.dataset.filename || '';
      const rawDlId = toastOpenFolderBtn.dataset.downloadId || '';
      const dlId = rawDlId !== '' && Number.isFinite(Number(rawDlId)) ? Number(rawDlId) : undefined;
      // Clear finished checkmark state cleanly so Mini Pill never stays stuck on green ✓
      if (activeBridgeJob && (activeBridgeJob.state === 'done' || activeBridgeJob.state === 'error')) {
        clearTimeout(dlFeedbackTimer);
        activeBridgeJob = null;
        resetButtonStates();
      }
      toastOpenFolderBtn.disabled = true;
      try {
        const res = await browser.runtime.sendMessage({
          type: 'OPEN_BRIDGE_FOLDER',
          filePath: fp,
          filename: fn,
          downloadId: dlId,
        });
        if (res && res.ok) {
          toastOpenFolderBtn.textContent = '✓ Đã mở';
        } else {
          toastOpenFolderBtn.textContent = 'Lỗi mở';
        }
      } catch (_) {
        toastOpenFolderBtn.textContent = 'Lỗi mở';
      } finally {
        setTimeout(() => {
          toastOpenFolderBtn.disabled = false;
          toastOpenFolderBtn.textContent = 'Mở thư mục';
        }, 1600);
      }
    });

    qualityBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (!activeMediaInfo) return;
      if (qualityMenu.classList.contains('visible')) {
        closeQualityMenu();
      } else {
        openQualityMenuFor(activeMediaInfo);
      }
    });

    toastCopyBtn.addEventListener('click', async (e) => {
      e.preventDefault();
      e.stopPropagation();
      const logPayload = toastCopyBtn.dataset.diagLog || toastText.textContent || '';
      if (!logPayload) return;
      const ok = await copyTextToClipboard(logPayload);
      if (ok) {
        toastCopyBtn.classList.add('copied');
        toastCopyBtn.textContent = '✓ Đã copy';
        setTimeout(() => {
          toastCopyBtn.classList.remove('copied');
          toastCopyBtn.textContent = 'Copy lỗi';
        }, 1600);
      }
    });

    downloadBtn.addEventListener('click', async (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (!activeMediaInfo) return;
      if (
        activeBridgeJob &&
        (activeBridgeJob.state === 'downloading' ||
          activeBridgeJob.state === 'switching' ||
          activeBridgeJob.state === 'rescuing')
      ) {
        // Instant UI unlock: reset Mini Pill immediately and cancel in background!
        const jobToCancel = activeBridgeJob.jobId;
        if (jobToCancel) {
          cancelledBridgeJobIds.add(jobToCancel);
          pruneSetSize(cancelledBridgeJobIds, 60);
        }
        clearTimeout(dlFeedbackTimer);
        activeBridgeJob = null;
        resetButtonStates();
        showMiniToast('Đã hủy tải xuống', 'info', 2000);
        if (jobToCancel) {
          browser.runtime
            .sendMessage({
              type: 'CANCEL_BRIDGE_JOB',
              jobId: jobToCancel,
            })
            .catch(() => {});
        }
        return;
      }
      await triggerDownloadWithFeedback(activeMediaInfo, uiRefs.downloadBtn, false);
    });

    recBtn.addEventListener('click', async (e) => {
      e.preventDefault();
      e.stopPropagation();
      await toggleLiveStreamCapture();
    });

    audioBtn.addEventListener('click', async (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (!activeMediaInfo) return;
      const target = activeMediaInfo.isYouTube
        ? activeMediaInfo
        : activeMediaInfo.dashAudioStream;
      if (!target) return;
      await triggerDownloadWithFeedback(target, uiRefs.audioBtn, true);
    });

    ytdlpBtn.addEventListener('click', async (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (!activeMediaInfo || !activeMediaInfo.youtubeVideoId) return;
      await triggerCopyYtDlp(activeMediaInfo.youtubeVideoId);
    });

    copyBtn.addEventListener('click', async (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (!activeMediaInfo) return;
      await triggerCopyUrl(activeMediaInfo);
    });

    uiRefs = {
      toolbar,
      highlightBox,
      qualityMenu,
      toast,
      toastText,
      toastCopyBtn,
      toastOpenFolderBtn,
      badge,
      progressEl,
      downloadBtn,
      qualityBtn,
      recBtn,
      audioBtn,
      ytdlpBtn,
      copyBtn,
    };
    toolbar.style.setProperty('--sh-pill-opacity', String(userSettings.pillOpacity));
    resetButtonStates();
    return uiRefs;
  }

  function showTargetHighlightBox() {
    if (!userSettings.showHighlightBox) return;
    if (!uiRefs || !uiRefs.highlightBox || !activeTargetEl || !activeTargetEl.isConnected) return;
    try {
      const r = activeTargetEl.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) {
        hideTargetHighlightBox();
        return;
      }
      uiRefs.highlightBox.style.left = `${Math.round(r.left)}px`;
      uiRefs.highlightBox.style.top = `${Math.round(r.top)}px`;
      uiRefs.highlightBox.style.width = `${Math.round(r.width)}px`;
      uiRefs.highlightBox.style.height = `${Math.round(r.height)}px`;
      uiRefs.highlightBox.classList.add('visible');
    } catch (_) {}
  }

  function hideTargetHighlightBox() {
    if (!uiRefs || !uiRefs.highlightBox) return;
    uiRefs.highlightBox.classList.remove('visible');
  }

  function getQualityOptionsForMedia(info) {
    if (!info || info.mediaType !== 'VID') return [];
    if (info.isYouTube && info.youtubeVideoId) {
      return [
        { label: 'Best MP4', tag: 'MAX', quality: 'best' },
        { label: '1080p MP4', tag: 'FHD', quality: '1080' },
        { label: '720p MP4', tag: 'HD', quality: '720' },
        { label: 'Audio MP3', tag: 'MP3', quality: 'audio' },
      ];
    }
    const hlsVars =
      (Array.isArray(info.hlsVariants) && info.hlsVariants.length > 1 ? info.hlsVariants : null) ||
      (() => {
        const eff = info.networkFallbackUrl || info.url || '';
        const k = eff ? normalizeUrlKey(eff) : '';
        return k && hlsVariantsMap.has(k) ? hlsVariantsMap.get(k) : null;
      })();
    if (hlsVars && hlsVars.length > 1) {
      const opts = [{ label: 'Tốt nhất (Auto)', tag: 'HLS', quality: 'best', overrideUrl: '' }];
      for (const v of hlsVars) {
        opts.push({
          label: v.label || 'Variant',
          tag: v.bandwidth ? `${Math.round(v.bandwidth / 1000)}k` : 'M3U8',
          quality: 'best',
          overrideUrl: v.url,
        });
      }
      return opts;
    }
    if (info.isFacebook && (info.fbHdUrl || info.fbSdUrl)) {
      const opts = [{ label: 'Tốt nhất (Auto)', tag: 'FB', quality: 'best' }];
      if (info.fbHdUrl) opts.push({ label: 'HD MP4', tag: 'HD', quality: 'hd', overrideUrl: info.fbHdUrl });
      if (info.fbSdUrl) opts.push({ label: 'SD MP4', tag: 'SD', quality: 'sd', overrideUrl: info.fbSdUrl });
      return opts.length > 1 ? opts : [];
    }
    return [];
  }

  function closeQualityMenu() {
    if (!uiRefs || !uiRefs.qualityMenu) return;
    uiRefs.qualityMenu.classList.remove('visible');
  }

  function openQualityMenuFor(info) {
    if (!uiRefs || !uiRefs.qualityMenu || !info) return;
    const opts = getQualityOptionsForMedia(info);
    if (opts.length <= 1) {
      closeQualityMenu();
      return;
    }
    uiRefs.qualityMenu.textContent = '';
    for (const opt of opts) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'sh-quality-opt';
      const lbl = document.createElement('span');
      lbl.textContent = opt.label;
      const tag = document.createElement('span');
      tag.className = 'q-tag';
      tag.textContent = opt.tag || '';
      btn.appendChild(lbl);
      btn.appendChild(tag);
      btn.addEventListener('click', async (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        closeQualityMenu();
        await triggerDownloadWithFeedback(info, uiRefs.downloadBtn, opt.quality === 'audio', {
          quality: opt.quality || 'best',
          overrideUrl: opt.overrideUrl || '',
        });
      });
      uiRefs.qualityMenu.appendChild(btn);
    }

    uiRefs.qualityMenu.classList.add('visible');
    const tbRect = uiRefs.toolbar.getBoundingClientRect();
    const menuRect = uiRefs.qualityMenu.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let left = tbRect.left;
    let top = tbRect.bottom + 4;
    if (left + menuRect.width > vw - 8) left = Math.max(8, vw - menuRect.width - 8);
    if (top + menuRect.height > vh - 8) top = Math.max(8, tbRect.top - menuRect.height - 4);
    uiRefs.qualityMenu.style.left = `${Math.round(left)}px`;
    uiRefs.qualityMenu.style.top = `${Math.round(top)}px`;
  }

  async function toggleLiveStreamCapture() {
    if (liveCaptureState.state === 'merging') return;

    if (liveCaptureState.active) {
      liveCaptureState.active = false;
      liveCaptureState.state = 'merging';
      renderBridgeProgressInPill();
      showMiniToast('Đang dừng ghi và ghép MP4 qua FFmpeg...', 'info', 4000);
      const res = await browser.runtime.sendMessage({ type: 'STOP_LIVE_CAPTURE' }).catch((e) => ({
        ok: false,
        error: e && e.message ? e.message : 'Lỗi dừng ghi luồng',
      }));
      if (!res || !res.ok) {
        liveCaptureState.state = 'idle';
        resetButtonStates();
        showMiniToast((res && res.error) || 'Không thể lưu luồng ghi trực tiếp', 'error', 6000, {
          error: (res && res.error) || 'STOP_LIVE_CAPTURE failed',
        });
      }
      return;
    }

    const res = await browser.runtime
      .sendMessage({
        type: 'START_LIVE_CAPTURE',
        pageTitle: document.title,
        fastSeek: true,
        restartFromZero: true,
      })
      .catch((e) => ({ ok: false, error: e && e.message ? e.message : 'Lỗi bật ghi luồng' }));

    if (res && res.ok) {
      liveCaptureState = {
        active: true,
        state: 'recording',
        mbText: '0.0 MB',
        suggestHighlight: false,
      };
      resetButtonStates();
      showMiniToast(
        'Đang ghi nhanh (Cat-Catch Fast-Seek REC) — tự tua đệm & tự lưu MP4 khi xong! Bấm REC lần nữa để dừng sớm.',
        'info',
        5000
      );
    } else {
      showMiniToast((res && res.error) || 'Không thể bật chế độ Ghi luồng', 'error', 6000, {
        error: (res && res.error) || 'START_LIVE_CAPTURE failed',
      });
    }
  }

  function getLocalSwStatus() {
    try {
      if (!('serviceWorker' in navigator)) return 'SW=unsupported';
      const ctrl = navigator.serviceWorker.controller;
      if (!ctrl) return 'SW=inactive(no controller)';
      return `SW=active(${ctrl.state || 'activated'}, ${ctrl.scriptURL || 'unknown'})`;
    } catch (_) {
      return 'SW=unknown';
    }
  }

  function isSameOriginSwHlsCandidate(url) {
    if (!url || !/^https?:/i.test(url)) return false;
    try {
      const sameOrigin = new URL(url, window.location.href).origin === window.location.origin;
      if (!sameOrigin) return false;
      return Boolean(isHlsUrl(url) || /\/__idquiz_video\//i.test(url));
    } catch (_) {
      return false;
    }
  }

  function hasActiveServiceWorkerController() {
    try {
      return Boolean('serviceWorker' in navigator && navigator.serviceWorker.controller);
    } catch (_) {
      return false;
    }
  }

  function showMiniToast(message, variant = 'error', durationMs = 5000, diagMeta = null) {
    if (!userSettings.showToasts && variant !== 'error') return;
    const refs = ensureShadowUI();
    if (!refs || !refs.toast || !message) return;

    refs.toastText.textContent = message;
    refs.toast.className = `sh-toast ${variant === 'success' ? 'success' : variant === 'info' ? 'info' : ''} visible`;

    if (variant === 'error') {
      const targetUrl =
        (diagMeta && (diagMeta.url || diagMeta.targetUrl)) ||
        (activeMediaInfo && (activeMediaInfo.networkFallbackUrl || activeMediaInfo.url)) ||
        '';
      const resolvedFrameId =
        diagMeta && typeof diagMeta.frameId === 'number'
          ? diagMeta.frameId
          : (diagMeta && typeof diagMeta.diagFrameId === 'number'
              ? diagMeta.diagFrameId
              : (window === window.top ? 0 : -1));
      const resolvedIsSwHls =
        diagMeta && typeof diagMeta.isInPageServiceWorkerHls === 'boolean'
          ? diagMeta.isInPageServiceWorkerHls
          : (diagMeta && typeof diagMeta.diagIsSwHls === 'boolean'
              ? diagMeta.diagIsSwHls
              : Boolean(
                  (activeMediaInfo && activeMediaInfo.isInPageServiceWorkerHls) ||
                    (isSameOriginSwHlsCandidate(targetUrl) && hasActiveServiceWorkerController())
                ));
      const resolvedSwStatus =
        (diagMeta && (diagMeta.swStatus || diagMeta.swInfo)) || getLocalSwStatus();
      const resolvedTrace =
        diagMeta && Array.isArray(diagMeta.cascadeTrace) && diagMeta.cascadeTrace.length > 0
          ? diagMeta.cascadeTrace
          : ['(no cascade trace returned)'];

      const diagLines = [
        '[SmartHover v1.1.0 Error Log]',
        'Version: 1.1.0',
        `Page URL: ${window.location.href}`,
        targetUrl ? `Selected Media URL: ${targetUrl}` : '',
        `frameId: ${resolvedFrameId}`,
        `isInPageServiceWorkerHls: ${resolvedIsSwHls}`,
        `ServiceWorker: ${resolvedSwStatus}`,
        diagMeta && diagMeta.errorCode ? `ErrorCode: ${diagMeta.errorCode}` : '',
        `Cascade Trace:\n${resolvedTrace.map((t) => `  - ${t}`).join('\n')}`,
        `Error: ${(diagMeta && diagMeta.error) || message}`,
        `Time: ${new Date().toISOString()}`,
      ].filter(Boolean);
      refs.toastCopyBtn.dataset.diagLog = diagLines.join('\n');
      refs.toastCopyBtn.textContent = 'Copy lỗi';
      refs.toastCopyBtn.classList.remove('hidden', 'copied');
      if (refs.toastOpenFolderBtn) refs.toastOpenFolderBtn.classList.add('hidden');
    } else {
      refs.toastCopyBtn.classList.add('hidden');
      refs.toastCopyBtn.dataset.diagLog = '';
      if (refs.toastOpenFolderBtn) {
        const showOpenBtn = Boolean(
          variant === 'success' &&
            diagMeta &&
            (diagMeta.filePath || diagMeta.filename || diagMeta.downloadsDir || typeof diagMeta.downloadId === 'number')
        );
        refs.toastOpenFolderBtn.classList.toggle('hidden', !showOpenBtn);
        refs.toastOpenFolderBtn.disabled = false;
        refs.toastOpenFolderBtn.textContent = 'Mở thư mục';
        refs.toastOpenFolderBtn.dataset.filePath = showOpenBtn ? (diagMeta.filePath || '') : '';
        refs.toastOpenFolderBtn.dataset.filename = showOpenBtn ? (diagMeta.filename || '') : '';
        refs.toastOpenFolderBtn.dataset.downloadId =
          showOpenBtn && typeof diagMeta.downloadId === 'number' ? String(diagMeta.downloadId) : '';
      }
    }

    const tbRect = refs.toolbar.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const toastW = refs.toast.getBoundingClientRect().width || 260;
    const toastH = refs.toast.getBoundingClientRect().height || 34;

    let left = tbRect.width > 0 ? tbRect.right - toastW : vw - toastW - 12;
    let top = tbRect.height > 0 ? tbRect.bottom + 6 : 40;

    if (left < 8) left = 8;
    if (left + toastW > vw - 8) left = Math.max(8, vw - toastW - 8);
    if (top + toastH > vh - 8) top = Math.max(8, (tbRect.top || 40) - toastH - 6);

    refs.toast.style.left = `${Math.round(left)}px`;
    refs.toast.style.top = `${Math.round(top)}px`;

    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      if (uiRefs && uiRefs.toast && !isPointerInToast) {
        uiRefs.toast.classList.remove('visible');
      }
    }, durationMs);
  }

  function renderBridgeProgressInPill() {
    if (!uiRefs || !uiRefs.progressEl) return;

    // Priority 1: Active Tier-2 Live Stream Capture (REC)
    if (liveCaptureState.active || liveCaptureState.state === 'merging') {
      if (liveCaptureState.state === 'merging') {
        uiRefs.progressEl.className = 'sh-progress merging';
        uiRefs.progressEl.textContent = 'Ghép...';
        if (uiRefs.recBtn) {
          uiRefs.recBtn.classList.remove('hidden', 'recording');
          uiRefs.recBtn.disabled = true;
          uiRefs.recBtn.title = 'Đang ghép MP4...';
        }
      } else {
        const capText = typeof liveCaptureState.percent === 'number' && liveCaptureState.totalSize > 0
          ? `${Math.round(liveCaptureState.percent)}%`
          : (liveCaptureState.mbText || '0.0 MB');
        const capDetail = typeof liveCaptureState.percent === 'number' && liveCaptureState.totalSize > 0
          ? `${Math.round(liveCaptureState.percent)}% (${liveCaptureState.mbText || '0.0 MB'})`
          : (liveCaptureState.mbText || '0.0 MB');
        uiRefs.progressEl.className = 'sh-progress recording';
        uiRefs.progressEl.textContent = capText;
        if (uiRefs.recBtn) {
          uiRefs.recBtn.classList.remove('hidden', 'suggest');
          uiRefs.recBtn.classList.add('recording');
          uiRefs.recBtn.disabled = false;
          uiRefs.recBtn.title = `Đang ghi luồng (${capDetail}) — bấm để dừng và lưu MP4`;
          setButtonSvg(uiRefs.recBtn, ICON_STOP);
        }
      }
      return;
    }

    const isMatch =
      activeBridgeJob &&
      activeMediaInfo &&
      ((activeMediaInfo.youtubeVideoId && activeBridgeJob.videoId === activeMediaInfo.youtubeVideoId) ||
        (!activeBridgeJob.videoId && activeMediaInfo.mediaType === 'VID'));

    if (!isMatch) {
      uiRefs.progressEl.className = 'sh-progress hidden';
      uiRefs.progressEl.textContent = '';
      return;
    }

    const { state, percent, filename, error, viaBrowserRemux, tier, speedText, rescueCount, statusText } = activeBridgeJob;
    const speedSuffix = speedText ? ` • ${speedText}` : '';
    const tierPrefix = tier ? `[${tier}] ` : '';

    if (state === 'switching') {
      uiRefs.progressEl.className = 'sh-progress merging';
      uiRefs.progressEl.textContent = 'Firefox...';
      uiRefs.downloadBtn.disabled = false;
      uiRefs.downloadBtn.classList.remove('success', 'error');
      uiRefs.downloadBtn.title = `${tierPrefix}Đang khởi tạo tải xuống... (bấm X để hủy)`;
      setButtonSvg(uiRefs.downloadBtn, ICON_ERROR);
    } else if (state === 'rescuing') {
      uiRefs.progressEl.className = 'sh-progress merging';
      uiRefs.progressEl.textContent = statusText || `Cứu ${rescueCount || 1} mảnh...`;
      uiRefs.downloadBtn.disabled = false;
      uiRefs.downloadBtn.classList.remove('success', 'error');
      uiRefs.downloadBtn.title = `${tierPrefix}Đang chạy vòng cứu hộ ${rescueCount || 1} mảnh lỗi${speedSuffix} — bấm X để hủy`;
      setButtonSvg(uiRefs.downloadBtn, ICON_ERROR);
    } else if (state === 'downloading') {
      uiRefs.progressEl.className = 'sh-progress';
      uiRefs.progressEl.textContent = `${Math.round(percent || 0)}%`;
      uiRefs.downloadBtn.disabled = false;
      uiRefs.downloadBtn.classList.remove('success', 'error');
      uiRefs.downloadBtn.title = viaBrowserRemux
        ? `${tierPrefix}Đang tải (${Math.round(percent || 0)}%${speedSuffix}) — bấm X để hủy ngay`
        : `${tierPrefix}Đang tải qua Bridge (${Math.round(percent || 0)}%${speedSuffix}) — bấm X để hủy ngay`;
      setButtonSvg(uiRefs.downloadBtn, ICON_ERROR);
    } else if (state === 'merging') {
      uiRefs.progressEl.className = 'sh-progress merging';
      uiRefs.progressEl.textContent = 'Ghép...';
      uiRefs.downloadBtn.disabled = true;
      uiRefs.downloadBtn.title = 'Đang ghép hình + tiếng MP4 qua FFmpeg...';
    } else if (state === 'done') {
      uiRefs.progressEl.className = 'sh-progress done';
      uiRefs.progressEl.textContent = '✓';
      uiRefs.downloadBtn.disabled = false;
      uiRefs.downloadBtn.classList.remove('error');
      uiRefs.downloadBtn.classList.add('success');
      uiRefs.downloadBtn.title = filename ? `Đã tải xong: ${filename}` : 'Đã tải xong vào thư mục Downloads!';
      setButtonSvg(uiRefs.downloadBtn, ICON_CHECK);
    } else if (state === 'error') {
      uiRefs.progressEl.className = 'sh-progress hidden';
      uiRefs.progressEl.textContent = '';
      uiRefs.downloadBtn.disabled = false;
      uiRefs.downloadBtn.classList.remove('success');
      uiRefs.downloadBtn.classList.add('error');
      const errTxt = viaBrowserRemux
        ? (error || 'Tải thất bại')
        : `yt-dlp lỗi: ${error || 'Tải thất bại'}`;
      uiRefs.downloadBtn.title = errTxt;
      setButtonSvg(uiRefs.downloadBtn, ICON_ERROR);
    }
  }

  function resetButtonStates() {
    if (!uiRefs) return;
    const info = activeMediaInfo;

    uiRefs.downloadBtn.disabled = false;
    uiRefs.downloadBtn.classList.remove('success', 'error');
    if (info && info.isYouTube && info.youtubeVideoId) {
      uiRefs.downloadBtn.title = `Tải YouTube MP4 1080p/Best qua Local Bridge (${info.qualityLabel || 'HD'})`;
    } else if (info && info.isTikTok) {
      uiRefs.downloadBtn.title = 'Tải video TikTok không logo (No Watermark)';
    } else if (info && info.isFacebook) {
      uiRefs.downloadBtn.title = 'Tải video Facebook (Có đầy đủ âm thanh)';
    } else {
      uiRefs.downloadBtn.title = 'Tải xuống';
    }
    setButtonSvg(uiRefs.downloadBtn, ICON_DOWNLOAD);

    // v4.0.0: Show compact Quality Picker arrow `▾` when multiple resolutions/formats are available
    if (uiRefs.qualityBtn) {
      const qOpts = getQualityOptionsForMedia(info);
      uiRefs.qualityBtn.classList.toggle('hidden', qOpts.length <= 1);
      uiRefs.qualityBtn.disabled = qOpts.length <= 1;
    }
    closeQualityMenu();

    // Show Live Stream Capture (REC) button on non-YouTube videos (highlighted when 403 occurs or while recording)
    if (uiRefs.recBtn) {
      const showRec = Boolean(
        liveCaptureState.active ||
          liveCaptureState.state === 'merging' ||
          (info && info.mediaType === 'VID' && !info.isYouTube)
      );
      uiRefs.recBtn.classList.toggle('hidden', !showRec);
      uiRefs.recBtn.classList.toggle('suggest', Boolean(showRec && liveCaptureState.suggestHighlight && !liveCaptureState.active));
      uiRefs.recBtn.classList.toggle('recording', Boolean(liveCaptureState.active));
      uiRefs.recBtn.disabled = liveCaptureState.state === 'merging';
      if (liveCaptureState.active) {
        uiRefs.recBtn.title = `Đang ghi luồng (${liveCaptureState.mbText}) — bấm để dừng và lưu MP4`;
        setButtonSvg(uiRefs.recBtn, ICON_STOP);
      } else {
        uiRefs.recBtn.title = 'Ghi luồng trực tiếp (REC) — miễn nhiễm lỗi 403';
        setButtonSvg(uiRefs.recBtn, ICON_REC);
      }
    }

    // Show Audio button on YouTube (downloads MP3 via Bridge) or when DASH audio exists
    const showAudioBtn = Boolean(
      info && ((info.isYouTube && info.youtubeVideoId) || (info.dashAudioStream && !info.isMuxed))
    );
    uiRefs.audioBtn.classList.toggle('hidden', !showAudioBtn);
    uiRefs.audioBtn.disabled = !showAudioBtn;
    uiRefs.audioBtn.classList.remove('success', 'error');
    if (showAudioBtn) {
      uiRefs.audioBtn.title = info.isYouTube
        ? 'Tải Audio MP3 qua Local Bridge'
        : `Tải Audio (${info.dashAudioStream.format || 'M4A'})`;
      setButtonSvg(uiRefs.audioBtn, ICON_AUDIO);
    }

    // Show compact Terminal icon button for yt-dlp command on YouTube videos
    const hasYtId = Boolean(info && info.youtubeVideoId);
    uiRefs.ytdlpBtn.classList.toggle('hidden', !hasYtId);
    uiRefs.ytdlpBtn.disabled = !hasYtId;
    uiRefs.ytdlpBtn.classList.remove('success', 'error', 'highlight');
    if (hasYtId) {
      uiRefs.ytdlpBtn.title = 'Copy lệnh yt-dlp (1080p/Best có tiếng)';
      setButtonSvg(uiRefs.ytdlpBtn, ICON_TERMINAL);
    }

    uiRefs.copyBtn.classList.remove('success', 'error');
    const copyTarget = getCopyableUrl(info);
    uiRefs.copyBtn.disabled = !copyTarget;
    uiRefs.copyBtn.title = info && info.youtubeWatchUrl
      ? 'Copy link YouTube'
      : (info && info.tiktokPostUrl
          ? 'Copy link TikTok'
          : (copyTarget ? 'Copy URL' : 'Canvas không có URL'));
    setButtonSvg(uiRefs.copyBtn, ICON_COPY);

    renderBridgeProgressInPill();
  }

  function getCopyableUrl(info) {
    if (!info || info.isCanvas) return '';
    // On YouTube embeds, ALWAYS copy the clean watch URL
    if (info.youtubeWatchUrl) return info.youtubeWatchUrl;
    // On TikTok or Facebook, ALWAYS copy the clean post URL
    if (info.tiktokPostUrl) return info.tiktokPostUrl;
    if (info.fbPostUrl) return info.fbPostUrl;
    const candidate = info.networkFallbackUrl || info.url || '';
    if (!candidate || candidate.startsWith('blob:')) return '';
    return candidate;
  }

  function updateToolbarBadge(info) {
    if (!uiRefs || !info) return;
    const text = getCompactBadgeText(info);
    uiRefs.badge.className = `sh-badge ${info.mediaType === 'VID' ? 'vid' : info.mediaType === 'AUD' ? 'aud' : 'img'}`;
    uiRefs.badge.textContent = text;
    if (info.width > 0 && info.height > 0) {
      uiRefs.badge.title = `${info.format || info.mediaType} • ${info.width}×${info.height}`;
    } else {
      uiRefs.badge.title = info.format || info.mediaType;
    }
  }

  function positionHoverUI(rect) {
    if (!uiRefs || !rect) return;
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    const tbRect = uiRefs.toolbar.getBoundingClientRect();
    const tbW = tbRect.width || 110;
    const tbH = tbRect.height || 26;
    const inset = 6;
    const pos = userSettings.pillPosition || 'top-right';

    let tbLeft = pos.endsWith('left') ? rect.left + inset : rect.right - tbW - inset;
    let tbTop = pos.startsWith('bottom') ? rect.bottom - tbH - inset : rect.top + inset;

    if (tbLeft < inset) tbLeft = Math.max(inset, rect.left + inset);
    if (tbLeft + tbW > vw - inset) tbLeft = Math.max(inset, vw - tbW - inset);
    if (tbTop < inset) tbTop = inset;
    if (tbTop + tbH > vh - inset) tbTop = Math.max(inset, vh - tbH - inset);

    uiRefs.toolbar.style.left = `${Math.round(tbLeft)}px`;
    uiRefs.toolbar.style.top = `${Math.round(tbTop)}px`;
  }

  function showHoverUI(mediaInfo) {
    const refs = ensureShadowUI();
    cancelHideTimer();

    const wasVisible = refs.toolbar.classList.contains('visible');
    const isSameElement = activeTargetEl === mediaInfo.element && activeMediaInfo && activeMediaInfo.url === mediaInfo.url;
    activeTargetEl = mediaInfo.element;
    activeMediaInfo = mediaInfo;

    // v5.0.0 Single Active Hover Lock across iframes: claim lock and hide overlays in all sibling/parent frames!
    if (!wasVisible || !isSameElement) {
      try {
        browser.runtime
          .sendMessage({
            type: 'HOVER_LOCK_CLAIM',
            frameInstanceId: FRAME_INSTANCE_ID,
          })
          .catch(() => {});
      } catch (_) {}
    }

    updateToolbarBadge(mediaInfo);
    if (!isSameElement) {
      // If a previous download already finished (done/error), clear activeBridgeJob before resetting buttons
      // so cancelling dlFeedbackTimer never leaves the green checkmark stuck permanently!
      if (activeBridgeJob && (activeBridgeJob.state === 'done' || activeBridgeJob.state === 'error')) {
        activeBridgeJob = null;
      }
      clearTimeout(dlFeedbackTimer);
      clearTimeout(audioFeedbackTimer);
      clearTimeout(ytdlpFeedbackTimer);
      clearTimeout(copyFeedbackTimer);
      resetButtonStates();
    }

    refs.toolbar.classList.add('visible');
    positionHoverUI(mediaInfo.rect);
  }

  function cancelHideTimer() {
    if (hideTimerId !== null) {
      clearTimeout(hideTimerId);
      hideTimerId = null;
    }
  }

  function scheduleHideUI() {
    if (isPointerInToolbar) return;
    cancelHideTimer();
    hideTimerId = setTimeout(() => {
      if (!isPointerInToolbar) {
        hideHoverUIImmediately();
      }
    }, HIDE_DELAY_MS);
  }

  function hideHoverUIImmediately() {
    cancelHideTimer();
    activeTargetEl = null;
    activeMediaInfo = null;
    if (!uiRefs) return;
    closeQualityMenu();
    hideTargetHighlightBox();
    uiRefs.toolbar.classList.remove('visible');
  }

  // -------------------------------------------------------------------------
  // Download & Copy Actions (YouTube + HLS + Firefox blob: & <canvas> safe)
  // -------------------------------------------------------------------------

  function canvasToBlobAsync(canvas) {
    return new Promise((resolve, reject) => {
      try {
        canvas.toBlob((blob) => {
          if (blob) resolve(blob);
          else reject(new Error('Không thể xuất dữ liệu canvas.'));
        }, 'image/png');
      } catch (_) {
        reject(new Error('Canvas bị khóa CORS (tainted).'));
      }
    });
  }

  async function downloadMediaItem(info, { quality = 'best', overrideUrl = '' } = {}) {
    const pageUrl = window.location.href;
    const canonicalUrl = resolveLiveCanonicalPageUrl();
    const origin = window.location.origin;
    const pageTitle = isYouTubeFrame() ? (extractYouTubeTitle() || document.title) : document.title;

    // Case 0: YouTube video (watch/shorts/embed) -> LIVE resolution of videoId + widget_referrer right at click time!
    if (info.mediaType !== 'IMG' && (info.isYouTube || isYouTubeFrame())) {
      const liveYtId = extractYouTubeVideoId(info.element) || info.youtubeVideoId || '';
      const embedRef = extractYouTubeEmbedReferrer();
      if (liveYtId) {
        return await browser.runtime.sendMessage({
          type: 'DOWNLOAD_YOUTUBE_BRIDGE',
          videoId: liveYtId,
          watchUrl: `https://www.youtube.com/watch?v=${liveYtId}`,
          pageUrl,
          canonicalUrl,
          referer: embedRef || '',
          userAgent: navigator.userAgent || '',
          quality,
        });
      }
    }

    // Case 0B: TikTok video (For You / Profile / Search / Detail) -> LIVE Fiber probe + live DOM resolution!
    if (info.mediaType !== 'IMG' && (info.isTikTok || isTikTokFrame())) {
      const liveFiber = info.element && info.element.tagName === 'VIDEO'
        ? await probeVideoFiberIdentity(info.element, 150, true)
        : null;
      const ttFresh = info.element ? extractTikTokPostInfo(info.element, liveFiber) : null;
      const tiktokPostUrl = (ttFresh && ttFresh.postUrl) || info.tiktokPostUrl || '';
      const tiktokVideoId = (ttFresh && ttFresh.videoId) || info.tiktokVideoId || '';
      let fallbackMp4Url =
        (ttFresh && ttFresh.playUrl) ||
        info.directVideoUrl ||
        (info.networkFallbackUrl && /^https?:/i.test(info.networkFallbackUrl) && !info.networkFallbackUrl.startsWith('blob:') ? info.networkFallbackUrl : '') ||
        (info.url && /^https?:/i.test(info.url) && !info.url.startsWith('blob:') ? info.url : '') ||
        '';
      if (!fallbackMp4Url) {
        await refreshNetworkMediaFromBackground();
        const bestTtNet = findBestTikTokNetworkVideo();
        if (bestTtNet && bestTtNet.url) fallbackMp4Url = bestTtNet.url;
      }
      return await browser.runtime.sendMessage({
        type: 'DOWNLOAD_TIKTOK_BRIDGE',
        tiktokPostUrl,
        videoId: tiktokVideoId,
        fallbackMp4Url,
        pageUrl,
        canonicalUrl,
        pageTitle: (ttFresh && ttFresh.title) || info.tiktokTitle || pageTitle,
        userAgent: navigator.userAgent || '',
        quality,
      });
    }

    // Case 0C: Facebook video (Feed / Watch / Reels / Stories / Groups) -> LIVE Fiber probe + live DOM resolution!
    if (info.mediaType !== 'IMG' && (info.isFacebook || isFacebookFrame())) {
      const liveFiber = info.element && info.element.tagName === 'VIDEO'
        ? await probeVideoFiberIdentity(info.element, 150, true)
        : null;
      const fbFresh = info.element ? extractFacebookPostInfo(info.element, liveFiber) : null;
      const fbPostUrl = (fbFresh && fbFresh.postUrl) || info.fbPostUrl || '';
      const fbVideoId = (fbFresh && fbFresh.videoId) || info.fbVideoId || '';
      const fbHdUrl = (fbFresh && fbFresh.hdUrl) || info.fbHdUrl || '';
      const fbSdUrl = (fbFresh && fbFresh.sdUrl) || info.fbSdUrl || '';
      let fallbackVideoUrl =
        (overrideUrl && /^https?:/i.test(overrideUrl) ? overrideUrl : '') ||
        (quality === 'sd' && fbSdUrl ? fbSdUrl : '') ||
        fbHdUrl ||
        fbSdUrl ||
        (fbFresh && fbFresh.dashVideoUrl) ||
        info.fallbackVideoUrl ||
        info.directVideoUrl ||
        (info.networkFallbackUrl && /^https?:/i.test(info.networkFallbackUrl) && !info.networkFallbackUrl.startsWith('blob:') ? info.networkFallbackUrl : '') ||
        '';
      let fallbackAudioUrl =
        (overrideUrl || fbHdUrl || fbSdUrl ? '' : ((fbFresh && fbFresh.dashAudioUrl) || info.fallbackAudioUrl || (info.dashAudioStream && info.dashAudioStream.url) || ''));

      if (!fallbackVideoUrl || (!fbHdUrl && !fbSdUrl && !overrideUrl && !fallbackAudioUrl)) {
        await refreshNetworkMediaFromBackground();
        const freshFbStreams = findBestFacebookNetworkStreams();
        if (!fallbackVideoUrl && freshFbStreams.bestVideo && freshFbStreams.bestVideo.url) {
          fallbackVideoUrl = freshFbStreams.bestVideo.url;
        }
        if (!fbHdUrl && !fbSdUrl && !overrideUrl && !fallbackAudioUrl && freshFbStreams.bestAudio && freshFbStreams.bestAudio.url) {
          fallbackAudioUrl = freshFbStreams.bestAudio.url;
        }
      }

      return await browser.runtime.sendMessage({
        type: 'DOWNLOAD_FACEBOOK_BRIDGE',
        fbPostUrl: overrideUrl ? '' : fbPostUrl,
        fbVideoId,
        fbHdUrl,
        fbSdUrl,
        fallbackVideoUrl,
        fallbackAudioUrl,
        pageUrl,
        canonicalUrl,
        pageTitle: (fbFresh && fbFresh.title) || info.fbTitle || pageTitle,
        userAgent: navigator.userAgent || '',
        quality,
      });
    }

    // Case 0D: Explicit HLS Variant URL chosen from Mini Pill Quality Picker
    if (overrideUrl && /^https?:/i.test(overrideUrl)) {
      const inferredSwHls = Boolean(
        info.isInPageServiceWorkerHls ||
        (isSameOriginSwHlsCandidate(overrideUrl) && hasActiveServiceWorkerController())
      );
      return await browser.runtime.sendMessage({
        type: 'DOWNLOAD_MEDIA',
        url: overrideUrl,
        mediaType: 'VID',
        format: isHlsUrl(overrideUrl) ? 'HLS' : (info.format || 'MP4'),
        ext: isHlsUrl(overrideUrl) ? 'm3u8' : (info.ext || 'mp4'),
        mimeType: isHlsUrl(overrideUrl) ? 'application/vnd.apple.mpegurl' : (info.mimeType || 'video/mp4'),
        qualityLabel: quality || info.qualityLabel || '',
        isHls: Boolean(isHlsUrl(overrideUrl) || info.isHls || isSameOriginSwHlsCandidate(overrideUrl)),
        isInPageServiceWorkerHls: inferredSwHls,
        streamReferer: info.streamReferer || pageUrl,
        pageUrl,
        origin,
        pageTitle,
      });
    }

    // Case 1: <canvas> element -> Blob -> ArrayBuffer -> background.js
    if (info.isCanvas && info.element) {
      const blob = await canvasToBlobAsync(info.element);
      const buffer = await blob.arrayBuffer();
      return await browser.runtime.sendMessage({
        type: 'DOWNLOAD_BLOB_BUFFER',
        buffer: new Uint8Array(buffer),
        mimeType: blob.type || 'image/png',
        ext: 'png',
        format: 'PNG',
        mediaType: 'IMG',
        pageUrl,
        origin,
        pageTitle,
      });
    }

    // v3.0.0 Stream Freshness Guard (10-minute / SPA / active <video> verification)
    const STREAM_FRESHNESS_MAX_AGE_MS = 10 * 60 * 1000;
    if (info.mediaType === 'VID' && info.element && info.element.tagName === 'VIDEO' && info.element.isConnected) {
      syncSpaStateFromLocationOrVideo(info.element);
      const curCandidate = info.networkFallbackUrl || info.url || '';
      const curEntry = curCandidate ? networkMediaMap.get(normalizeUrlKey(curCandidate)) : null;
      const entryTs = curEntry ? (curEntry.capturedAt || curEntry.timestamp || 0) : 0;
      const isTooOld = entryTs > 0 && Date.now() - entryTs > STREAM_FRESHNESS_MAX_AGE_MS;
      const videoSrcChanged = Boolean(
        info.url &&
        (info.element.currentSrc || info.element.src) &&
        (info.element.currentSrc || info.element.src) !== info.url
      );
      if (isTooOld || videoSrcChanged) {
        scanPerformanceResources();
        await refreshNetworkMediaFromBackground();
        const refreshedInfo = analyzeVideoElement(info.element, info.element.getBoundingClientRect());
        if (refreshedInfo) {
          info = refreshedInfo;
        }
      }
    }

    const primaryUrl = info.url || '';

    // Case 2: Non-YouTube blob: (MSE) / HLS / DASH / hidden-stream video
    if (!primaryUrl || primaryUrl.startsWith('blob:')) {
      syncSpaStateFromLocationOrVideo(info.element);
      scanPerformanceResources();
      const spaMinTs = spaNavigationEpochTs > 0 ? Math.max(0, spaNavigationEpochTs - 1200) : 0;
      let realUrl = info.networkFallbackUrl && /^https?:/i.test(info.networkFallbackUrl)
        ? info.networkFallbackUrl
        : '';
      let matchedNet = realUrl ? networkMediaMap.get(normalizeUrlKey(realUrl)) : null;

      // Reject stale pre-SPA stream if user switched to a new SPA lesson and hasn't played video yet
      if (spaMinTs > 0 && matchedNet && (matchedNet.capturedAt || matchedNet.timestamp || 0) < spaMinTs) {
        realUrl = '';
        matchedNet = null;
      }

      if (!realUrl && (info.mediaType === 'VID' || info.mediaType === 'AUD')) {
        await refreshNetworkMediaFromBackground();
        matchedNet = findBestNetworkMedia(info.mediaType, { minCapturedAt: spaMinTs });
        if (matchedNet && !matchedNet.isSabrProtected && /^https?:/i.test(matchedNet.url)) {
          realUrl = matchedNet.url;
        }
      }

      if (!realUrl && spaMinTs > 0 && info.mediaType === 'VID') {
        return {
          ok: false,
          error: 'Chưa bắt được luồng video cho bài học mới — hãy bấm Phát video 1–2 giây rồi bấm Tải lại',
        };
      }

      if (realUrl) {
        const inferredSwHls = Boolean(
          (matchedNet && matchedNet.isInPageServiceWorkerHls) ||
          info.isInPageServiceWorkerHls ||
          (isSameOriginSwHlsCandidate(realUrl) && hasActiveServiceWorkerController())
        );
        return await browser.runtime.sendMessage({
          type: 'DOWNLOAD_MEDIA',
          url: realUrl,
          mediaType: (matchedNet && matchedNet.mediaType) || info.mediaType,
          format: (matchedNet && matchedNet.format) || info.format,
          ext: (matchedNet && matchedNet.ext) || info.ext,
          mimeType: (matchedNet && matchedNet.mimeType) || info.mimeType,
          qualityLabel: (matchedNet && matchedNet.qualityLabel) || info.qualityLabel || '',
          isHls: Boolean((matchedNet && matchedNet.isHls) || info.isHls || isHlsUrl(realUrl) || isSameOriginSwHlsCandidate(realUrl)),
          isInPageServiceWorkerHls: inferredSwHls,
          isDashManifest: Boolean((matchedNet && matchedNet.isDashManifest) || /\.mpd(?:$|[?#&])/i.test(realUrl)),
          streamReferer: (matchedNet && matchedNet.requestReferer) || info.streamReferer || pageUrl,
          pageUrl,
          origin,
          pageTitle,
        });
      }

      // If no stream URL was sniffed yet for a blob: MSE video, try Local Bridge with canonicalUrl/pageUrl (NEVER send blob:!)
      if (info.mediaType === 'VID') {
        const bridgeRes = await browser.runtime.sendMessage({
          type: 'DOWNLOAD_BRIDGE_SMART',
          pageUrl,
          canonicalUrl,
          origin,
          referer: pageUrl,
          userAgent: navigator.userAgent || '',
          quality,
        });
        if (bridgeRes && (bridgeRes.ok || bridgeRes.bridgeOffline)) {
          return bridgeRes;
        }
      }

      // Static non-MSE blob: URL -> fetch inside content.js and transfer ArrayBuffer
      if (primaryUrl.startsWith('blob:')) {
        try {
          const resp = await fetch(primaryUrl);
          if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
          const blob = await resp.blob();
          const buffer = await blob.arrayBuffer();
          return await browser.runtime.sendMessage({
            type: 'DOWNLOAD_BLOB_BUFFER',
            buffer: new Uint8Array(buffer),
            mimeType: blob.type || info.mimeType || 'application/octet-stream',
            ext: info.ext,
            format: info.format,
            mediaType: info.mediaType,
            url: primaryUrl,
            pageUrl,
            origin,
            pageTitle,
          });
        } catch (_) {
          return {
            ok: false,
            error: 'Không tìm thấy luồng video (hãy bấm phát 2 giây rồi thử lại)',
          };
        }
      }

      return {
        ok: false,
        error: 'Không tìm thấy luồng video (hãy bấm phát 2 giây rồi thử lại)',
      };
    }

    // Case 3: Standard http(s): or data: URL (images, MP4/WebM, HLS .m3u8, audio on any site)
    // Prefer upgraded confirmed HLS playlist (e.g. index.m3u8) over base directory URL (/.../hash)
    const effectiveDownloadUrl =
      info.networkFallbackUrl && /^https?:/i.test(info.networkFallbackUrl) && (info.isHls || info.isInPageServiceWorkerHls)
        ? info.networkFallbackUrl
        : primaryUrl;
    const netEntry = networkMediaMap.get(normalizeUrlKey(effectiveDownloadUrl));
    const inferredSwHls = Boolean(
      info.isInPageServiceWorkerHls ||
      (netEntry && netEntry.isInPageServiceWorkerHls) ||
      (isSameOriginSwHlsCandidate(effectiveDownloadUrl) && hasActiveServiceWorkerController())
    );
    return await browser.runtime.sendMessage({
      type: 'DOWNLOAD_MEDIA',
      url: effectiveDownloadUrl,
      mediaType: info.mediaType,
      format: (netEntry && netEntry.format) || info.format,
      ext: (netEntry && netEntry.ext) || info.ext,
      mimeType: (netEntry && netEntry.mimeType) || info.mimeType,
      qualityLabel: info.qualityLabel || '',
      isHls: Boolean(info.isHls || (netEntry && netEntry.isHls) || isHlsUrl(effectiveDownloadUrl, info.format, info.mimeType) || isSameOriginSwHlsCandidate(effectiveDownloadUrl)),
      isInPageServiceWorkerHls: inferredSwHls,
      streamReferer: info.streamReferer || (netEntry && netEntry.requestReferer) || '',
      pageUrl,
      origin,
      pageTitle,
    });
  }

  async function triggerDownloadWithFeedback(info, btn, isAudioBtn, opts = {}) {
    if (!btn) return;
    btn.disabled = true;
    btn.classList.remove('success', 'error');
    btn.textContent = '';
    const spinner = document.createElement('span');
    spinner.className = 'sh-spinner';
    btn.appendChild(spinner);

    const willMergeHls = Boolean(info.isHls || isHlsUrl(opts.overrideUrl || info.networkFallbackUrl || info.url, info.format, info.mimeType));
    btn.title = info.isYouTube
      ? 'Đang kết nối Local Bridge...'
      : (willMergeHls ? 'Đang tải và ghép HLS...' : 'Đang tải xuống...');

    let failed = false;
    let bridgeActive = false;
    try {
      const effectiveQuality = opts.quality || (isAudioBtn ? 'audio' : (userSettings.defaultQuality || 'best'));
      const res = await downloadMediaItem(info, { quality: effectiveQuality, overrideUrl: opts.overrideUrl || '' });
      if (res && res.ok && res.viaBridge && res.jobId) {
        // Live progress will be driven by BRIDGE_DOWNLOAD_PROGRESS messages every 500ms
        bridgeActive = true;
        activeBridgeJob = {
          jobId: res.jobId,
          videoId: res.videoId || info.youtubeVideoId || '',
          state: 'downloading',
          percent: 0,
          filename: '',
          error: '',
        };
        renderBridgeProgressInPill();
        return;
      }

      if (res && res.ok) {
        btn.classList.add('success');
        btn.title = 'Đã gửi tải xuống';
        setButtonSvg(btn, ICON_CHECK);
      } else {
        failed = true;
        btn.classList.add('error');
        let toastMsg = (res && res.error) || 'Tải xuống thất bại';
        if (res && res.bridgeOffline) {
          const cmd = res.ytDlpCommand || (res.videoId ? buildYtDlpCommand(res.videoId) : '');
          if (cmd) {
            await copyTextToClipboard(cmd);
          }
          toastMsg = res.error || 'Bridge chưa bật (đã copy lệnh yt-dlp) — chạy companion/install-autostart.bat';
          if (uiRefs && uiRefs.ytdlpBtn) {
            uiRefs.ytdlpBtn.classList.add('highlight');
          }
        }
        if (res && res.suggestLiveCapture) {
          liveCaptureState.suggestHighlight = true;
          if (uiRefs && uiRefs.recBtn) {
            uiRefs.recBtn.classList.remove('hidden');
            uiRefs.recBtn.classList.add('suggest');
          }
        }
        btn.title = toastMsg;
        setButtonSvg(btn, ICON_ERROR);
        showMiniToast(toastMsg, 'error', 8000, {
          url: (res && res.targetUrl) || info.networkFallbackUrl || info.url || '',
          frameId: res && typeof res.diagFrameId === 'number' ? res.diagFrameId : undefined,
          isInPageServiceWorkerHls: res && typeof res.diagIsSwHls === 'boolean' ? res.diagIsSwHls : undefined,
          swStatus: (res && (res.swStatus || res.swInfo)) || '',
          cascadeTrace: res && Array.isArray(res.cascadeTrace) ? res.cascadeTrace : [],
          errorCode: (res && res.errorCode) || '',
          error: toastMsg,
        });
      }
    } catch (err) {
      failed = true;
      btn.classList.add('error');
      const errMsg = `Lỗi: ${(err && err.message) || 'Tải xuống thất bại'}`;
      btn.title = errMsg;
      setButtonSvg(btn, ICON_ERROR);
      showMiniToast(errMsg, 'error', 8000, {
        url: info.networkFallbackUrl || info.url || '',
        swStatus: getLocalSwStatus(),
        cascadeTrace: [`ContentScript: exception (${String((err && err.message) || 'error').slice(0, 110)})`],
        error: errMsg,
      });
    } finally {
      if (!bridgeActive) {
        const delay = failed ? 5000 : 1600;
        if (isAudioBtn) {
          clearTimeout(audioFeedbackTimer);
          audioFeedbackTimer = setTimeout(() => {
            if (activeMediaInfo) resetButtonStates();
          }, delay);
        } else {
          clearTimeout(dlFeedbackTimer);
          dlFeedbackTimer = setTimeout(() => {
            if (activeMediaInfo) resetButtonStates();
          }, delay);
        }
      }
    }
  }

  async function copyTextToClipboard(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (_) {
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.cssText = 'position:fixed;top:-9999px;left:-9999px;opacity:0;';
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        ta.remove();
        return ok;
      } catch (__) {
        return false;
      }
    }
  }

  async function triggerCopyYtDlp(videoId) {
    if (!videoId || !uiRefs) return;
    const cmd = buildYtDlpCommand(videoId);
    const copied = await copyTextToClipboard(cmd);
    if (copied) {
      uiRefs.ytdlpBtn.classList.remove('highlight');
      uiRefs.ytdlpBtn.classList.add('success');
      uiRefs.ytdlpBtn.title = 'Đã copy lệnh yt-dlp!';
      setButtonSvg(uiRefs.ytdlpBtn, ICON_CHECK);
      clearTimeout(ytdlpFeedbackTimer);
      ytdlpFeedbackTimer = setTimeout(() => {
        if (activeMediaInfo) resetButtonStates();
      }, 1500);
    }
  }

  async function triggerCopyUrl(info) {
    const urlToCopy = getCopyableUrl(info);
    if (!urlToCopy || !uiRefs) return;

    const copied = await copyTextToClipboard(urlToCopy);
    if (copied) {
      uiRefs.copyBtn.classList.add('success');
      uiRefs.copyBtn.title = info.youtubeWatchUrl ? 'Đã copy link YouTube!' : 'Đã copy URL!';
      setButtonSvg(uiRefs.copyBtn, ICON_CHECK);
      clearTimeout(copyFeedbackTimer);
      copyFeedbackTimer = setTimeout(() => {
        if (activeMediaInfo) resetButtonStates();
      }, 1500);
    }
  }

  // -------------------------------------------------------------------------
  // Throttled Pointer & Scroll Event Listeners
  // -------------------------------------------------------------------------

  function evaluatePointer(clientX, clientY) {
    if (!isHoverActive() || isPointerInToolbar) return;

    const detected = detectMediaAtPoint(clientX, clientY);
    if (detected) {
      showHoverUI(detected);
    } else if (activeTargetEl) {
      scheduleHideUI();
    }
  }

  function handleMouseMove(e) {
    if (!isHoverActive()) return;
    lastPointer.x = e.clientX;
    lastPointer.y = e.clientY;

    if (isPointerInToolbar) return;

    const now = Date.now();
    const elapsed = now - lastMoveTs;

    if (elapsed >= MOUSEMOVE_THROTTLE_MS) {
      lastMoveTs = now;
      if (trailingMoveTimer) {
        clearTimeout(trailingMoveTimer);
        trailingMoveTimer = null;
      }
      evaluatePointer(lastPointer.x, lastPointer.y);
    } else if (!trailingMoveTimer) {
      trailingMoveTimer = setTimeout(() => {
        trailingMoveTimer = null;
        lastMoveTs = Date.now();
        evaluatePointer(lastPointer.x, lastPointer.y);
      }, MOUSEMOVE_THROTTLE_MS - elapsed);
    }
  }

  function handleScrollOrResize() {
    if (!activeTargetEl || !uiRefs || scrollRepositionPending) return;
    scrollRepositionPending = true;
    requestAnimationFrame(() => {
      scrollRepositionPending = false;
      if (!activeTargetEl || !activeTargetEl.isConnected) {
        hideHoverUIImmediately();
        return;
      }
      const rect = activeTargetEl.getBoundingClientRect();
      if (rect.bottom < 0 || rect.top > window.innerHeight || rect.right < 0 || rect.left > window.innerWidth) {
        hideHoverUIImmediately();
        return;
      }
      if (activeMediaInfo) {
        activeMediaInfo.rect = rect;
      }
      positionHoverUI(rect);
      if (uiRefs.highlightBox && uiRefs.highlightBox.classList.contains('visible')) {
        showTargetHighlightBox();
      }
    });
  }

  document.addEventListener('mousemove', handleMouseMove, { passive: true });
  document.addEventListener('mouseleave', () => scheduleHideUI(), { passive: true });
  window.addEventListener('scroll', handleScrollOrResize, { passive: true, capture: true });
  window.addEventListener('resize', handleScrollOrResize, { passive: true });

  // Shortcut (`Alt + D` or `Alt + Shift + D` configurable in Settings): download hovered media or largest playing video!
  document.addEventListener('keydown', async (e) => {
    if (!userSettings.hotkeyEnabled || isCurrentDomainDisabled()) return;
    if (!e || !e.altKey || e.ctrlKey || e.metaKey) return;
    const requireShift = userSettings.hotkeyCombo === 'Alt+Shift+D';
    if (Boolean(e.shiftKey) !== requireShift) return;
    if (e.key !== 'd' && e.key !== 'D' && e.code !== 'KeyD') return;
    const t = e.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;

    const targetInfo = activeMediaInfo || findLargestPlayingVideoInViewport();
    if (!targetInfo) return;
    e.preventDefault();
    e.stopPropagation();
    showHoverUI(targetInfo);
    if (uiRefs && uiRefs.downloadBtn) {
      await triggerDownloadWithFeedback(targetInfo, uiRefs.downloadBtn, false);
    }
  });

  // -------------------------------------------------------------------------
  // Full DOM Scanner for Popup Dashboard
  // -------------------------------------------------------------------------

  function scanDomMedia() {
    scannedCanvasRegistry.clear();
    const results = [];
    const seenUrls = new Set();

    function pushItem(item) {
      if (!item) return;
      if (!item.isCanvas) {
        const key = normalizeUrlKey(item.url);
        if (!key || seenUrls.has(key)) return;
        seenUrls.add(key);
      }
      results.push(item);
    }

    const videos = document.querySelectorAll('video');
    for (const v of videos) {
      const rect = v.getBoundingClientRect();
      const info = analyzeVideoElement(v, rect.width > 0 ? rect : { width: v.videoWidth || 100, height: v.videoHeight || 100 });
      if (info && (info.networkFallbackUrl || info.url)) {
        pushItem({
          url: info.networkFallbackUrl || info.url,
          originalUrl: info.url,
          streamReferer: info.streamReferer || '',
          isHls: Boolean(info.isHls),
          isInPageServiceWorkerHls: Boolean(info.isInPageServiceWorkerHls),
          isYouTube: Boolean(info.isYouTube),
          isTikTok: Boolean(info.isTikTok),
          tiktokPostUrl: info.tiktokPostUrl || '',
          tiktokVideoId: info.tiktokVideoId || '',
          tiktokTitle: info.tiktokTitle || '',
          directVideoUrl: info.directVideoUrl || '',
          isFacebook: Boolean(info.isFacebook),
          fbPostUrl: info.fbPostUrl || '',
          fbVideoId: info.fbVideoId || '',
          fbHdUrl: info.fbHdUrl || '',
          fbSdUrl: info.fbSdUrl || '',
          fbTitle: info.fbTitle || '',
          fallbackVideoUrl: info.fallbackVideoUrl || '',
          fallbackAudioUrl: info.fallbackAudioUrl || '',
          isMuxed: Boolean(info.isMuxed),
          youtubeVideoId: info.youtubeVideoId || '',
          youtubeWatchUrl: info.youtubeWatchUrl || '',
          qualityLabel: info.qualityLabel || '',
          poster: info.poster || '',
          mediaType: 'VID',
          format: info.format,
          ext: info.ext,
          mimeType: info.mimeType,
          width: info.width,
          height: info.height,
          duration: info.duration || '',
          size: info.size,
          source: 'DOM',
        });
      }
    }

    const audios = document.querySelectorAll('audio');
    for (const a of audios) {
      const rect = a.getBoundingClientRect();
      const info = analyzeAudioElement(a, rect.width > 0 ? rect : { width: 100, height: 32 });
      if (info) {
        pushItem({
          url: info.networkFallbackUrl || info.url,
          originalUrl: info.url,
          streamReferer: info.streamReferer || '',
          isHls: Boolean(info.isHls),
          mediaType: 'AUD',
          format: info.format,
          ext: info.ext,
          mimeType: info.mimeType,
          width: 0,
          height: 0,
          duration: info.duration || '',
          size: info.size,
          source: 'DOM',
        });
      }
    }

    const imgs = document.querySelectorAll('img');
    for (const img of imgs) {
      const rect = img.getBoundingClientRect();
      const natW = img.naturalWidth || 0;
      const natH = img.naturalHeight || 0;
      const effW = natW || Math.round(rect.width);
      const effH = natH || Math.round(rect.height);
      if (effW < MIN_SIZE_PX || effH < MIN_SIZE_PX) continue;

      const url = extractBestImageUrl(img);
      if (!url) continue;

      const netEntry = networkMediaMap.get(normalizeUrlKey(url));
      const { format, ext, mimeType } = inferFormatAndExt(url, 'IMG', netEntry, '');
      pushItem({
        url,
        mediaType: 'IMG',
        format,
        ext,
        mimeType,
        width: effW,
        height: effH,
        size: netEntry ? netEntry.size : null,
        source: 'DOM',
      });
    }

    const canvases = document.querySelectorAll('canvas');
    let canvasCounter = 0;
    for (const canvas of canvases) {
      const rect = canvas.getBoundingClientRect();
      const info = analyzeCanvasElement(canvas, rect);
      if (!info) continue;

      let previewDataUrl = '';
      try {
        previewDataUrl = canvas.toDataURL('image/png');
      } catch (_) {
        continue;
      }

      const canvasId = `canvas_${++canvasCounter}_${Date.now()}`;
      scannedCanvasRegistry.set(canvasId, canvas);

      pushItem({
        url: '',
        canvasId,
        previewDataUrl,
        mediaType: 'IMG',
        format: 'PNG',
        ext: 'png',
        mimeType: 'image/png',
        width: info.width,
        height: info.height,
        size: null,
        isCanvas: true,
        source: 'DOM',
      });
    }

    const bgCandidates = document.querySelectorAll('div, section, article, figure, a, span, li, header');
    const maxBgCheck = Math.min(bgCandidates.length, 400);
    for (let i = 0; i < maxBgCheck; i++) {
      const el = bgCandidates[i];
      const rect = el.getBoundingClientRect();
      if (rect.width < MIN_SIZE_PX || rect.height < MIN_SIZE_PX) continue;
      const bgVal = window.getComputedStyle(el).backgroundImage;
      if (!bgVal || bgVal === 'none' || !bgVal.includes('url(')) continue;

      const url = extractCssBackgroundUrl(bgVal);
      if (!url) continue;

      const netEntry = networkMediaMap.get(normalizeUrlKey(url));
      const { format, ext, mimeType } = inferFormatAndExt(url, 'IMG', netEntry, '');
      const cached = bgMetaCache.get(url);

      pushItem({
        url,
        mediaType: 'IMG',
        format,
        ext,
        mimeType,
        width: cached && cached.width > 0 ? cached.width : Math.round(rect.width),
        height: cached && cached.height > 0 ? cached.height : Math.round(rect.height),
        size: netEntry ? netEntry.size : null,
        source: 'DOM',
      });
    }

    return results;
  }

  // -------------------------------------------------------------------------
  // Runtime Message Listener
  // -------------------------------------------------------------------------

  browser.runtime.onMessage.addListener((message) => {
    if (!message || typeof message.type !== 'string') return;

    switch (message.type) {
      case 'NETWORK_MEDIA_CAPTURED': {
        if (message.item && message.item.url) {
          const mKey = message.item.dedupeKey || normalizeUrlKey(message.item.url);
          const prev = networkMediaMap.get(mKey);
          const inferredSwHls = Boolean(
            isSameOriginSwHlsCandidate(message.item.url) && hasActiveServiceWorkerController()
          );
          // Merge safely so webRequest NEVER overwrites page-hook's isInPageServiceWorkerHls / confirmedManifest!
          const mergedItem = prev
            ? {
                ...prev,
                ...message.item,
                confirmedManifest: Boolean(prev.confirmedManifest || message.item.confirmedManifest),
                isInPageServiceWorkerHls: Boolean(
                  prev.isInPageServiceWorkerHls || message.item.isInPageServiceWorkerHls || inferredSwHls
                ),
                frameOrigin: message.item.frameOrigin || prev.frameOrigin || (inferredSwHls ? window.location.origin : ''),
                frameId: typeof message.item.frameId === 'number' ? message.item.frameId : prev.frameId,
                capturedAt: Math.max(prev.capturedAt || prev.timestamp || 0, message.item.capturedAt || message.item.timestamp || 0),
                timestamp: Math.max(prev.timestamp || 0, message.item.timestamp || 0),
              }
            : {
                ...message.item,
                isInPageServiceWorkerHls: Boolean(message.item.isInPageServiceWorkerHls || inferredSwHls),
                frameOrigin: message.item.frameOrigin || (inferredSwHls ? window.location.origin : ''),
              };
          networkMediaMap.set(mKey, mergedItem);
          pruneMapSize(networkMediaMap, 250);
          if (activeMediaInfo && activeTargetEl && activeMediaInfo.mediaType === 'VID') {
            if (
              activeMediaInfo.isYouTube ||
              (activeMediaInfo.url && activeMediaInfo.url.startsWith('blob:')) ||
              mergedItem.isInPageServiceWorkerHls ||
              mergedItem.confirmedManifest
            ) {
              const refreshed = analyzeVideoElement(activeTargetEl, activeTargetEl.getBoundingClientRect());
              if (refreshed) {
                activeMediaInfo = refreshed;
                updateToolbarBadge(activeMediaInfo);
                resetButtonStates();
              }
            }
          }
        }
        return undefined;
      }

      case 'START_INPAGE_HLS_FETCH': {
        if (!message.hlsJobId || !message.m3u8Url) {
          return Promise.resolve({ ok: false, swInfo: getLocalSwStatus(), error: 'Thiếu tham số In-Page HLS' });
        }
        try {
          window.postMessage(
            {
              __smarthoverHlsFetchCmd: 'START',
              hlsJobId: message.hlsJobId,
              m3u8Url: message.m3u8Url,
              startConcurrency: message.startConcurrency,
              maxConcurrency: message.maxConcurrency,
              slidingWindow: message.slidingWindow,
            },
            '*'
          );
          return Promise.resolve({ ok: true, swInfo: getLocalSwStatus() });
        } catch (err) {
          return Promise.resolve({
            ok: false,
            swInfo: getLocalSwStatus(),
            error: (err && err.message) || 'Không gửi được lệnh In-Page HLS',
          });
        }
      }

      case 'CANCEL_INPAGE_HLS_FETCH': {
        try {
          window.postMessage(
            {
              __smarthoverHlsFetchCmd: 'CANCEL',
              hlsJobId: message.hlsJobId || '',
            },
            '*'
          );
        } catch (_) {}
        return Promise.resolve({ ok: true });
      }

      case 'START_INPAGE_RANGE_FETCH': {
        if (!message.fetchJobId || !message.url) return Promise.resolve({ ok: false, error: 'Thiếu tham số Range Fetch' });
        try {
          // Ensure page-hook.js is injected (in case of late iframe or CSP check)
          window.postMessage(
            {
              __smarthoverRangeFetchCmd: 'START',
              fetchJobId: message.fetchJobId,
              url: message.url,
              chunkSize: message.chunkSize || 2 * 1024 * 1024,
              concurrency: message.concurrency || 4,
            },
            '*'
          );
          return Promise.resolve({ ok: true });
        } catch (err) {
          return Promise.resolve({ ok: false, error: (err && err.message) || 'Không gửi được lệnh Range Fetch' });
        }
      }

      case 'CANCEL_INPAGE_RANGE_FETCH': {
        try {
          window.postMessage(
            {
              __smarthoverRangeFetchCmd: 'CANCEL',
              fetchJobId: message.fetchJobId || '',
            },
            '*'
          );
        } catch (_) {}
        return Promise.resolve({ ok: true });
      }

      case 'LIVE_CAPTURE_CMD': {
        try {
          window.postMessage(
            {
              __smarthoverRecCmd: message.cmd,
              sessionId: message.sessionId || '',
              fastSeek: Boolean(message.fastSeek),
              restartFromZero: message.restartFromZero !== false,
            },
            '*'
          );
        } catch (_) {}
        return undefined;
      }

      case 'LIVE_CAPTURE_STATUS': {
        if (message.state === 'recording') {
          liveCaptureState = {
            active: true,
            state: 'recording',
            mbText: message.mbText || '0.0 MB',
            percent: typeof message.percent === 'number' ? message.percent : null,
            totalSize: Number(message.totalSize) || 0,
            suggestHighlight: false,
          };
          renderBridgeProgressInPill();
        } else if (message.state === 'merging') {
          liveCaptureState = {
            active: false,
            state: 'merging',
            mbText: liveCaptureState.mbText,
            percent: liveCaptureState.percent,
            totalSize: liveCaptureState.totalSize,
            suggestHighlight: false,
          };
          renderBridgeProgressInPill();
        } else if (message.state === 'done') {
          liveCaptureState = {
            active: false,
            state: 'idle',
            mbText: '0.0 MB',
            percent: null,
            totalSize: 0,
            suggestHighlight: false,
          };
          if (activeMediaInfo) resetButtonStates();
          else renderBridgeProgressInPill();
          showMiniToast(
            message.filename ? `Đã lưu luồng ghi trực tiếp: ${message.filename}` : 'Đã lưu video ghi trực tiếp vào Downloads!',
            'success',
            6000,
            {
              filePath: message.filePath || '',
              filename: message.filename || '',
              downloadsDir: message.downloadsDir || 'Downloads',
              downloadId: typeof message.downloadId === 'number' ? message.downloadId : undefined,
            }
          );
        } else if (message.state === 'error') {
          liveCaptureState = {
            active: false,
            state: 'idle',
            mbText: '0.0 MB',
            percent: null,
            totalSize: 0,
            suggestHighlight: false,
          };
          if (activeMediaInfo) resetButtonStates();
          else renderBridgeProgressInPill();
          showMiniToast(message.error || 'Ghi luồng trực tiếp thất bại', 'error', 6000, {
            error: message.error || 'LIVE_CAPTURE_ERROR',
          });
        }
        return undefined;
      }

      case 'BRIDGE_DOWNLOAD_PROGRESS': {
        if (!message.jobId) return undefined;
        if (cancelledBridgeJobIds.has(message.jobId) || (message.localJobId && cancelledBridgeJobIds.has(message.localJobId))) {
          return undefined;
        }
        const prevState = activeBridgeJob && activeBridgeJob.jobId === message.jobId ? activeBridgeJob.state : '';
        activeBridgeJob = {
          jobId: message.jobId,
          videoId: message.videoId || (activeBridgeJob && activeBridgeJob.videoId) || '',
          targetUrl: message.targetUrl || '',
          tier: message.tier || (activeBridgeJob && activeBridgeJob.tier) || '',
          speedText: message.speedText || '',
          rescueCount: Number(message.rescueCount) || 0,
          statusText: message.statusText || '',
          viaBrowserRemux: Boolean(message.viaBrowserRemux),
          viaInPageRange: Boolean(message.viaInPageRange),
          viaInPageHls: Boolean(message.viaInPageHls),
          swInfo: message.swInfo || '',
          state: message.state || 'downloading',
          percent: typeof message.percent === 'number' ? message.percent : 0,
          filename: message.filename || '',
          error: message.error || '',
        };
        if (message.suggestLiveCapture) {
          liveCaptureState.suggestHighlight = true;
          if (uiRefs && uiRefs.recBtn) {
            uiRefs.recBtn.classList.remove('hidden');
            uiRefs.recBtn.classList.add('suggest');
          }
        }
        renderBridgeProgressInPill();

        if (message.state === 'switching' && prevState !== 'switching') {
          showMiniToast(
            message.viaInPageHls
              ? 'Đang tải HLS trực tiếp qua Service Worker của trang → ghép FFmpeg...'
              : message.viaInPageRange
                ? 'Đang tải tuần tự Range 2MB trực tiếp trong trang...'
                : 'Chuyển chế độ Firefox (tải phân đoạn → ghép FFmpeg)...',
            'info',
            2800
          );
        } else if (message.state === 'done' && prevState !== 'done') {
          const dirLabel = message.downloadsDir ? ` (${message.downloadsDir})` : '';
          showMiniToast(
            message.filename
              ? `Đã tải xong: ${message.filename}${dirLabel}`
              : `Đã tải xong vào thư mục Downloads${dirLabel}!`,
            'success',
            6500,
            {
              filePath: message.filePath || '',
              filename: message.filename || '',
              downloadsDir: message.downloadsDir || 'Downloads',
              downloadId: typeof message.downloadId === 'number' ? message.downloadId : undefined,
            }
          );
        } else if (message.state === 'error' && prevState !== 'error') {
          const msgTxt = message.viaBrowserRemux || message.viaInPageRange || message.viaInPageHls
            ? (message.error || 'Tải thất bại')
            : `yt-dlp lỗi: ${message.error || 'Tải thất bại'}`;
          showMiniToast(msgTxt, 'error', 8000, {
            url: message.targetUrl || '',
            frameId: typeof message.diagFrameId === 'number' ? message.diagFrameId : undefined,
            isInPageServiceWorkerHls: typeof message.diagIsSwHls === 'boolean' ? message.diagIsSwHls : undefined,
            swStatus: message.swStatus || message.swInfo || '',
            cascadeTrace: Array.isArray(message.cascadeTrace) ? message.cascadeTrace : [],
            errorCode: message.errorCode || '',
            error: msgTxt,
          });
        }

        if (message.state === 'done' || message.state === 'error') {
          const resetDelay = message.state === 'done' ? 2800 : 4500;
          const finishedId = message.jobId;
          clearTimeout(dlFeedbackTimer);
          dlFeedbackTimer = setTimeout(() => {
            if (activeBridgeJob && activeBridgeJob.jobId === finishedId) {
              activeBridgeJob = null;
              resetButtonStates();
            }
          }, resetDelay);
        }
        return undefined;
      }

      case 'DOWNLOAD_ERROR': {
        if (uiRefs) {
          const errMsg = message.errorMessage || message.errorCode || 'Tải xuống thất bại';
          if (activeMediaInfo) {
            uiRefs.downloadBtn.classList.remove('success');
            uiRefs.downloadBtn.classList.add('error');
            uiRefs.downloadBtn.title = `Lỗi tải xuống: ${errMsg}`;
            setButtonSvg(uiRefs.downloadBtn, ICON_ERROR);
            clearTimeout(dlFeedbackTimer);
            dlFeedbackTimer = setTimeout(() => {
              if (activeMediaInfo) resetButtonStates();
            }, 5000);
          }
          showMiniToast(`Lỗi tải xuống: ${errMsg}`, 'error', 8000, {
            url: message.targetUrl || message.url || '',
            frameId: typeof message.diagFrameId === 'number' ? message.diagFrameId : undefined,
            isInPageServiceWorkerHls: typeof message.diagIsSwHls === 'boolean' ? message.diagIsSwHls : undefined,
            swStatus: message.swStatus || message.swInfo || '',
            cascadeTrace: Array.isArray(message.cascadeTrace) ? message.cascadeTrace : [],
            error: errMsg,
          });
        }
        return undefined;
      }

      case 'CLEAR_HOVER_UI': {
        if (message.ownerInstanceId && message.ownerInstanceId === FRAME_INSTANCE_ID) {
          return undefined;
        }
        isPointerInToolbar = false;
        hideHoverUIImmediately();
        return undefined;
      }

      case 'SCAN_DOM_MEDIA': {
        if (isYouTubeFrame()) {
          reportYouTubeEmbedInfo();
        }
        return Promise.resolve({
          ok: true,
          pageUrl: window.location.href,
          pageTitle: document.title,
          youtubeVideoId: isYouTubeFrame() ? extractYouTubeVideoId() : '',
          youtubeTitle: isYouTubeFrame() ? extractYouTubeTitle() : '',
          items: scanDomMedia(),
        });
      }

      case 'DOWNLOAD_DOM_ITEM': {
        const item = message.item || {};
        if (item.isCanvas && item.canvasId) {
          const canvas = scannedCanvasRegistry.get(item.canvasId);
          if (!canvas) {
            return Promise.resolve({ ok: false, error: 'Canvas không còn tồn tại trên trang.' });
          }
          return downloadMediaItem({ ...item, element: canvas, isCanvas: true });
        }
        return downloadMediaItem(item);
      }

      default:
        return undefined;
    }
  });

  // Boot immediately at document_start so page-hook captures earliest HLS/DASH manifests
  installPageStreamHook();
  initLiveVideoObserver();
  initSettingsAndNetwork();
})();
