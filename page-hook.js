/**
 * SmartHover Media Downloader v2.3.0 — Stealth Page Realm Hook (Cat-Catch + In-Page SW HLS + Range Fetch)
 *
 * Capabilities:
 * 1. Stealth Function.prototype.toString Proxy (__nativeStrMap) + WeakMap storage so
 *    anti-tamper players (JWPlayer/avs-loader/Shaka) see authentic "[native code]".
 * 2. Deep Stream Discovery & #EXTM3U Cache: hooks fetch(), XMLHttpRequest, JSON.parse() to catch
 *    and cache hidden/Service-Worker .m3u8/.mpd/#EXTM3U manifests (including synthetic SW Responses).
 * 3. Zero-Request MSE Live & Fast-Seek Buffer Capture (MediaSource/SourceBuffer + checkHead).
 * 4. In-Page Sequential Range Fetch (2MB HTTP 206 chunks inside page origin/Service Worker).
 * 5. In-Page HLS Downloader (runs inside page context through Service Worker with native XHR/fetch,
 *    NO Range header, 4x parallel workers, 3x retry/seg, #EXT-X-MAP, AES-128, ACK backpressure).
 */

(function () {
  'use strict';

  if (window.__SMARTHOVER_PAGE_HOOK__) return;
  window.__SMARTHOVER_PAGE_HOOK__ = true;

  // -------------------------------------------------------------------------
  // 0. Stealth Function.prototype.toString Cloak (cat-catch pattern)
  // -------------------------------------------------------------------------

  const __origToString = Function.prototype.toString;
  const __nativeStrMap = new WeakMap();

  try {
    const toStringProxy = new Proxy(__origToString, {
      apply(target, thisArg, args) {
        const fakeNative = __nativeStrMap.get(thisArg);
        if (fakeNative !== undefined) return fakeNative;
        return Reflect.apply(target, thisArg, args);
      },
    });
    __nativeStrMap.set(toStringProxy, __origToString.call(__origToString));
    Function.prototype.toString = toStringProxy;
  } catch (_) {
    // Continue gracefully if frozen
  }

  function cloakProxy(proxyFn, origFn) {
    try {
      __nativeStrMap.set(proxyFn, __origToString.call(origFn));
    } catch (_) {}
    return proxyFn;
  }

  // -------------------------------------------------------------------------
  // State (Zero expando properties on native DOM/MSE objects!)
  // -------------------------------------------------------------------------

  const MAX_INSPECT_BYTES = 512 * 1024;
  const MAX_INIT_CACHE_BYTES = 256 * 1024;
  const reportedUrls = new Map();

  // Notify content.js on SPA route changes (history.pushState / replaceState / popstate)
  (function hookSpaHistory() {
    let lastHref = location.href;
    const emitNav = () => {
      const cur = location.href;
      if (cur === lastHref) return;
      lastHref = cur;
      try {
        window.postMessage(
          {
            __smarthoverSpaNav: true,
            url: cur,
            timestamp: Date.now(),
          },
          '*'
        );
      } catch (_) {}
    };
    try {
      if (window.history && typeof history.pushState === 'function') {
        const origPush = history.pushState;
        history.pushState = cloakProxy(
          new Proxy(origPush, {
            apply(target, thisArg, args) {
              const ret = Reflect.apply(target, thisArg, args);
              emitNav();
              return ret;
            },
          }),
          origPush
        );
      }
      if (window.history && typeof history.replaceState === 'function') {
        const origReplace = history.replaceState;
        history.replaceState = cloakProxy(
          new Proxy(origReplace, {
            apply(target, thisArg, args) {
              const ret = Reflect.apply(target, thisArg, args);
              emitNav();
              return ret;
            },
          }),
          origReplace
        );
      }
      window.addEventListener('popstate', emitNav);
      window.addEventListener('hashchange', emitNav);
    } catch (_) {}
  })();

  let recordingActive = false;
  let fastSeekActive = false;
  let currentSessionId = '';
  let fastSeekIntervalId = null;
  let fastSeekCleanupFn = null;

  function pruneMapOldest(map, maxEntries) {
    if (!map || map.size <= maxEntries) return;
    const excess = map.size - maxEntries;
    let removed = 0;
    for (const k of map.keys()) {
      map.delete(k);
      removed++;
      if (removed >= excess) break;
    }
  }

  /** @type {WeakMap<SourceBuffer, object>} */
  const sourceBufferMetaMap = new WeakMap();
  /** @type {Set<SourceBuffer>} */
  const trackedSourceBuffers = new Set();
  /** @type {WeakMap<XMLHttpRequest, { rawUrl: string, resolvedUrl: string, headers: Object.<string, string> }>} */
  const xhrMetaMap = new WeakMap();

  /**
   * Captured player (hls.js) request profiles (custom headers + withCredentials)
   * for same-origin .m3u8 / .ts / .m4s / .key / /__idquiz_video/ requests.
   * Keyed by: `url:<norm>`, `dir:<dirPrefix>`, `hash:<videoHashPrefix>`, `origin:<origin>`.
   * @type {Map<string, { headers: Object.<string, string>, withCredentials: boolean, timestamp: number }>}
   */
  const capturedPlayerProfiles = new Map();

  function isTrackableSameOriginHlsUrl(rawUrl) {
    const resolved = resolvePageHttpUrl(rawUrl);
    if (!resolved) return false;
    try {
      const u = new URL(resolved);
      if (u.origin !== location.origin) return false;
      return /\.(?:m3u8|ts|m4s|key)(?:$|[?#&])|\/__idquiz_video\/|(?:hls|playlist|manifest|segment)/i.test(resolved);
    } catch (_) {
      return false;
    }
  }

  function getStreamProfileKeys(resolvedUrl) {
    const keys = [];
    try {
      const u = new URL(resolvedUrl);
      keys.push(`url:${normalizeManifestKey(resolvedUrl)}`);
      const lastSlash = u.pathname.lastIndexOf('/');
      if (lastSlash >= 0) {
        keys.push(`dir:${u.origin}${u.pathname.slice(0, lastSlash + 1)}`);
      }
      const idqMatch = u.pathname.match(/^(\/__idquiz_video\/[^/]+\/)/i);
      if (idqMatch) {
        keys.push(`hash:${u.origin}${idqMatch[1]}`);
      }
      keys.push(`origin:${u.origin}`);
    } catch (_) {}
    return keys;
  }

  function sanitizeCapturedHeaders(rawHeaders) {
    const out = {};
    if (!rawHeaders || typeof rawHeaders !== 'object') return out;
    const seenLower = new Map();
    const pushPair = (name, val) => {
      if (!name || typeof name !== 'string') return;
      const cleanName = name.trim();
      const lower = cleanName.toLowerCase();
      if (!cleanName || lower === 'range' || lower === 'content-length' || lower === 'host' || lower === 'cookie' || lower === 'origin' || lower === 'referer') {
        return;
      }
      if (seenLower.has(lower)) {
        delete out[seenLower.get(lower)];
      }
      seenLower.set(lower, cleanName);
      out[cleanName] = String(val == null ? '' : val);
    };
    try {
      if (typeof Headers !== 'undefined' && rawHeaders instanceof Headers) {
        rawHeaders.forEach((v, k) => pushPair(k, v));
      } else if (Array.isArray(rawHeaders)) {
        for (const pair of rawHeaders) {
          if (Array.isArray(pair) && pair.length >= 2) pushPair(pair[0], pair[1]);
        }
      } else {
        for (const [k, v] of Object.entries(rawHeaders)) {
          pushPair(k, v);
        }
      }
    } catch (_) {}
    return out;
  }

  function mergeHeaderMaps(baseHeaders, nextHeaders) {
    const merged = {};
    const lowerToKey = new Map();
    const applyMap = (m) => {
      if (!m || typeof m !== 'object') return;
      for (const [k, v] of Object.entries(m)) {
        const lower = k.toLowerCase();
        if (lowerToKey.has(lower)) {
          delete merged[lowerToKey.get(lower)];
        }
        lowerToKey.set(lower, k);
        merged[k] = v;
      }
    };
    applyMap(baseHeaders);
    applyMap(nextHeaders);
    return merged;
  }

  function recordPlayerRequestProfile(rawUrl, headersObj, withCredentials) {
    const resolved = resolvePageHttpUrl(rawUrl);
    if (!resolved || !isTrackableSameOriginHlsUrl(resolved)) return;
    const cleanHeaders = sanitizeCapturedHeaders(headersObj);
    const hasCustomHeaders = Object.keys(cleanHeaders).length > 0;
    const keys = getStreamProfileKeys(resolved);
    const nowTs = Date.now();
    for (const k of keys) {
      const prev = capturedPlayerProfiles.get(k);
      const nextHeaders = hasCustomHeaders
        ? mergeHeaderMaps(prev ? prev.headers : null, cleanHeaders)
        : (prev ? { ...prev.headers } : {});
      capturedPlayerProfiles.set(k, {
        headers: nextHeaders,
        // Preserve explicit true if any player request on this stream used withCredentials=true; default false (hls.js)
        withCredentials: Boolean(withCredentials === true || (prev && prev.withCredentials === true)),
        timestamp: nowTs,
      });
    }
    pruneMapOldest(capturedPlayerProfiles, 120);
  }

  function lookupPlayerRequestProfile(targetUrl, fallbackStreamUrl = '') {
    const resolved = resolvePageHttpUrl(targetUrl);
    const fallbackResolved = fallbackStreamUrl ? resolvePageHttpUrl(fallbackStreamUrl) : '';
    const candidateKeys = [];
    if (resolved) candidateKeys.push(...getStreamProfileKeys(resolved));
    if (fallbackResolved) {
      for (const k of getStreamProfileKeys(fallbackResolved)) {
        if (!candidateKeys.includes(k)) candidateKeys.push(k);
      }
    }

    let mergedHeaders = {};
    let withCredentials = false;
    let found = false;
    // Apply from broadest (origin) -> narrowest (exact url) so more specific headers override broader ones
    for (let i = candidateKeys.length - 1; i >= 0; i--) {
      const entry = capturedPlayerProfiles.get(candidateKeys[i]);
      if (!entry) continue;
      found = true;
      if (entry.headers && Object.keys(entry.headers).length > 0) {
        mergedHeaders = mergeHeaderMaps(mergedHeaders, entry.headers);
      }
      if (entry.withCredentials === true) {
        withCredentials = true;
      }
    }
    return {
      found,
      headers: mergedHeaders,
      withCredentials, // default false (matches hls.js!)
    };
  }

  // -------------------------------------------------------------------------
  // 1. Deep Stream Discovery (fetch, XHR, JSON.parse, URL.createObjectURL)
  // -------------------------------------------------------------------------

  const MEDIA_URL_EXT_RE = /\.(?:m3u8|mpd|mp4|webm|m4v|mov|mkv|flv|mp3|m4a|aac|flac)(?:$|[?#&])/i;

  /**
   * Cache of captured #EXTM3U playlist contents (URL -> { url, text, timestamp })
   * so Service Worker HLS playlists can be parsed & downloaded directly inside page context!
   * @type {Map<string, { url: string, text: string, timestamp: number }>}
   */
  const capturedHlsManifests = new Map();

  function resolvePageHttpUrl(raw) {
    if (!raw || typeof raw !== 'string') return '';
    try {
      const u = new URL(raw, location.href);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
      return u.href;
    } catch (_) {
      return '';
    }
  }

  function normalizeManifestKey(rawUrl) {
    try {
      const u = new URL(rawUrl, location.href);
      u.hash = '';
      return u.href;
    } catch (_) {
      return String(rawUrl || '').split('#')[0];
    }
  }

  function isInPageServiceWorkerHlsUrl(url) {
    try {
      const hasSw = Boolean('serviceWorker' in navigator && navigator.serviceWorker.controller);
      const sameOrigin = new URL(url, location.href).origin === location.origin;
      // STRICT v2.4.0: ONLY mark as In-Page Service Worker HLS when BOTH same-origin AND active SW controller!
      return Boolean(hasSw && sameOrigin);
    } catch (_) {
      return false;
    }
  }

  function parseHlsMasterVariants(manifestText, baseUrl) {
    if (!manifestText || typeof manifestText !== 'string' || !/#EXT-X-STREAM-INF/i.test(manifestText)) {
      return [];
    }
    const lines = manifestText.split(/\r?\n/);
    const variants = [];
    const seen = new Set();
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line.startsWith('#EXT-X-STREAM-INF:')) continue;
      let nextUrl = '';
      for (let j = i + 1; j < lines.length; j++) {
        const cand = lines[j].trim();
        if (!cand) continue;
        if (cand.startsWith('#')) {
          if (cand.startsWith('#EXT-X-STREAM-INF:')) break;
          continue;
        }
        nextUrl = cand;
        i = j;
        break;
      }
      if (!nextUrl) continue;
      let resolved = '';
      try {
        resolved = new URL(nextUrl, baseUrl).href;
      } catch (_) {
        continue;
      }
      if (!/^https?:/i.test(resolved) || seen.has(resolved)) continue;
      seen.add(resolved);
      const resMatch = line.match(/RESOLUTION=(\d+)x(\d+)/i);
      const bwMatch = line.match(/BANDWIDTH=(\d+)/i);
      const width = resMatch ? parseInt(resMatch[1], 10) : 0;
      const height = resMatch ? parseInt(resMatch[2], 10) : 0;
      const bandwidth = bwMatch ? parseInt(bwMatch[1], 10) : 0;
      const label = height > 0 ? `${height}p` : (bandwidth > 0 ? `${Math.round(bandwidth / 1000)}k` : 'Variant');
      variants.push({ url: resolved, width, height, bandwidth, label });
    }
    variants.sort((a, b) => (b.height - a.height) || (b.bandwidth - a.bandwidth));
    return variants.slice(0, 8);
  }

  function cacheAndNotifyHlsManifest(rawUrl, manifestText, isHls, isDash, confirmed = true) {
    const url = resolvePageHttpUrl(rawUrl);
    if (!url) return;
    const key = normalizeManifestKey(url);
    const isSwHls = Boolean(isHls && isInPageServiceWorkerHlsUrl(url));
    const nowTs = Date.now();
    let hlsVariants = [];

    if (isHls && typeof manifestText === 'string' && manifestText.trimStart().startsWith('#EXTM3U')) {
      capturedHlsManifests.set(key, {
        url,
        text: manifestText,
        timestamp: nowTs,
        capturedAt: nowTs,
      });
      pruneMapOldest(capturedHlsManifests, 60);
      hlsVariants = parseHlsMasterVariants(manifestText, url);
    }

    const reportKey = `${key}|${isSwHls ? 'sw' : 'std'}|${manifestText ? 'txt' : 'notxt'}`;
    // Allow re-notifying same-origin SW HLS if >1500ms passed (e.g. re-opening a lesson in SPA)
    const prevReportTs = reportedUrls.get ? reportedUrls.get(reportKey) : (reportedUrls.has(reportKey) ? nowTs : 0);
    if (prevReportTs && (!isSwHls || nowTs - prevReportTs < 1500)) return;
    if (reportedUrls.set) {
      reportedUrls.set(reportKey, nowTs);
      pruneMapOldest(reportedUrls, 300);
    }
    else reportedUrls.add(reportKey);
    try {
      window.postMessage(
        {
          __smarthoverStream: true,
          url,
          frameOrigin: location.origin,
          capturedAt: nowTs,
          isHls: Boolean(isHls),
          isDash: Boolean(isDash),
          confirmedManifest: Boolean(confirmed),
          isInPageServiceWorkerHls: isSwHls,
          hlsVariants: hlsVariants.length > 1 ? hlsVariants : undefined,
        },
        '*'
      );
    } catch (_) {}
  }

  function notifyManifest(url, isHls, isDash, confirmed = true) {
    cacheAndNotifyHlsManifest(url, '', isHls, isDash, confirmed);
  }

  function detectManifestFromText(text) {
    if (!text || typeof text !== 'string' || text.length > MAX_INSPECT_BYTES) return null;
    const head = text.slice(0, 256).trimStart();
    if (head.startsWith('#EXTM3U')) return { isHls: true, isDash: false, text };
    if (head.startsWith('<MPD') || (head.startsWith('<?xml') && text.slice(0, 600).includes('<MPD'))) {
      return { isHls: false, isDash: true, text };
    }
    return null;
  }

  function detectManifestFromBuffer(buf) {
    if (!buf || buf.byteLength === 0 || buf.byteLength > MAX_INSPECT_BYTES) return null;
    try {
      const slice = new Uint8Array(buf, 0, Math.min(256, buf.byteLength));
      const head = new TextDecoder('utf-8', { fatal: false }).decode(slice).trimStart();
      if (head.startsWith('#EXTM3U')) {
        const fullText = new TextDecoder('utf-8', { fatal: false }).decode(new Uint8Array(buf));
        return { isHls: true, isDash: false, text: fullText };
      }
      if (head.startsWith('<MPD') || head.includes('<MPD')) {
        return { isHls: false, isDash: true, text: '' };
      }
    } catch (_) {}
    return null;
  }

  function shouldSkipContentType(ct) {
    if (!ct) return false;
    const lower = ct.toLowerCase();
    if (lower.includes('mpegurl')) return false;
    return (
      lower.startsWith('image/') ||
      lower.startsWith('audio/') ||
      lower.startsWith('video/') ||
      lower.startsWith('font/') ||
      lower.includes('javascript') ||
      lower.includes('text/css') ||
      lower.includes('text/html')
    );
  }

  // Deep scan parsed JSON objects for hidden m3u8/mpd URLs (cat-catch search.js style, bounded depth <= 10)
  function scanJsonForStreams(obj, depth = 0) {
    if (!obj || depth > 10) return;
    if (typeof obj === 'string') {
      if (obj.length > 12 && obj.length < 2048) {
        if ((obj.startsWith('http://') || obj.startsWith('https://') || obj.startsWith('//')) && MEDIA_URL_EXT_RE.test(obj)) {
          const full = obj.startsWith('//') ? `${location.protocol}${obj}` : obj;
          const isHls = /\.m3u8(?:$|[?#&])/i.test(full);
          const isDash = /\.mpd(?:$|[?#&])/i.test(full);
          if (isHls || isDash) notifyManifest(full, isHls, isDash, true);
        }
      }
      return;
    }
    if (typeof obj !== 'object') return;
    if (Array.isArray(obj)) {
      const limit = Math.min(obj.length, 40);
      for (let i = 0; i < limit; i++) scanJsonForStreams(obj[i], depth + 1);
      return;
    }
    const keys = Object.keys(obj);
    const limit = Math.min(keys.length, 40);
    for (let i = 0; i < limit; i++) {
      scanJsonForStreams(obj[keys[i]], depth + 1);
    }
  }

  // Stealth hook JSON.parse
  if (typeof JSON !== 'undefined' && typeof JSON.parse === 'function') {
    const origJsonParse = JSON.parse;
    JSON.parse = cloakProxy(
      new Proxy(origJsonParse, {
        apply(target, thisArg, args) {
          const result = Reflect.apply(target, thisArg, args);
          try {
            if (result && typeof result === 'object' && typeof args[0] === 'string' && args[0].length < 256 * 1024) {
              if (/(?:m3u8|mpd|#EXTM3U)/i.test(args[0])) {
                scanJsonForStreams(result, 0);
              }
            }
          } catch (_) {}
          return result;
        },
      }),
      origJsonParse
    );
  }

  // Save unhooked native fetch & XHR references for In-Page HLS & Range Downloaders
  // (goes directly through page's Service Worker + cookies + same-origin without triggering sniffer clone!)
  const __nativeFetch = typeof window.fetch === 'function' ? window.fetch.bind(window) : null;
  const __nativeXhrOpen =
    typeof window.XMLHttpRequest === 'function' && XMLHttpRequest.prototype ? XMLHttpRequest.prototype.open : null;
  const __nativeXhrSend =
    typeof window.XMLHttpRequest === 'function' && XMLHttpRequest.prototype ? XMLHttpRequest.prototype.send : null;
  const __nativeXhrSetRequestHeader =
    typeof window.XMLHttpRequest === 'function' && XMLHttpRequest.prototype
      ? XMLHttpRequest.prototype.setRequestHeader
      : null;

  // Stealth hook window.fetch
  if (typeof window.fetch === 'function') {
    const origFetch = window.fetch;
    window.fetch = cloakProxy(
      new Proxy(origFetch, {
        apply(target, thisArg, args) {
          const reqInput = args[0];
          const reqInit = args[1];
          const reqUrlRaw =
            typeof reqInput === 'string'
              ? reqInput
              : (reqInput && typeof reqInput.url === 'string' ? reqInput.url : '');
          try {
            if (reqUrlRaw) {
              const reqHeaders = mergeHeaderMaps(
                reqInput && typeof reqInput === 'object' && reqInput.headers
                  ? sanitizeCapturedHeaders(reqInput.headers)
                  : null,
                reqInit && reqInit.headers ? sanitizeCapturedHeaders(reqInit.headers) : null
              );
              const creds =
                (reqInit && reqInit.credentials) ||
                (reqInput && typeof reqInput === 'object' && reqInput.credentials) ||
                '';
              recordPlayerRequestProfile(reqUrlRaw, reqHeaders, creds === 'include');
            }
          } catch (_) {}
          const promise = Reflect.apply(target, thisArg, args);
          try {
            promise
              .then((res) => {
                if (!res || !res.ok) return;
                // Fallback to request URL when a Service Worker returns a synthetic new Response() with empty res.url!
                const finalUrl = resolvePageHttpUrl(res.url || reqUrlRaw);
                if (!finalUrl) return;
                const ct = res.headers ? res.headers.get('content-type') || '' : '';
                const socialApi = isInspectableSocialApiUrl(finalUrl);
                if (!socialApi && shouldSkipContentType(ct)) return;
                const lenStr = res.headers ? res.headers.get('content-length') : null;
                const capBytes = socialApi ? MAX_SOCIAL_API_BYTES : MAX_INSPECT_BYTES;
                if (lenStr) {
                  const len = parseInt(lenStr, 10);
                  if (!Number.isNaN(len) && len > capBytes) return;
                }
                const cloned = res.clone();
                cloned
                  .text()
                  .then((txt) => {
                    if (socialApi) {
                      inspectSocialApiResponse(finalUrl, txt);
                    }
                    if (!shouldSkipContentType(ct)) {
                      const hit = detectManifestFromText(txt);
                      if (hit) cacheAndNotifyHlsManifest(finalUrl, hit.text, hit.isHls, hit.isDash, true);
                    }
                  })
                  .catch(() => {});
              })
              .catch(() => {});
          } catch (_) {}
          return promise;
        },
      }),
      origFetch
    );
  }

  // Stealth hook XMLHttpRequest (open, setRequestHeader, send — captures exact hls.js headers & withCredentials)
  if (typeof window.XMLHttpRequest === 'function' && XMLHttpRequest.prototype) {
    const origOpen = XMLHttpRequest.prototype.open;
    const origSetRequestHeader = XMLHttpRequest.prototype.setRequestHeader;
    const origSend = XMLHttpRequest.prototype.send;

    XMLHttpRequest.prototype.open = cloakProxy(
      new Proxy(origOpen, {
        apply(target, thisArg, args) {
          try {
            const rawUrl = typeof args[1] === 'string' ? args[1] : String(args[1] || '');
            xhrMetaMap.set(thisArg, {
              rawUrl,
              resolvedUrl: resolvePageHttpUrl(rawUrl),
              headers: {},
            });
          } catch (_) {}
          return Reflect.apply(target, thisArg, args);
        },
      }),
      origOpen
    );

    if (typeof origSetRequestHeader === 'function') {
      XMLHttpRequest.prototype.setRequestHeader = cloakProxy(
        new Proxy(origSetRequestHeader, {
          apply(target, thisArg, args) {
            try {
              const name = args[0] != null ? String(args[0]) : '';
              const value = args[1] != null ? String(args[1]) : '';
              let meta = xhrMetaMap.get(thisArg);
              if (!meta) {
                meta = { rawUrl: '', resolvedUrl: '', headers: {} };
                xhrMetaMap.set(thisArg, meta);
              }
              if (name) {
                meta.headers = mergeHeaderMaps(meta.headers, sanitizeCapturedHeaders({ [name]: value }));
              }
            } catch (_) {}
            return Reflect.apply(target, thisArg, args);
          },
        }),
        origSetRequestHeader
      );
    }

    XMLHttpRequest.prototype.send = cloakProxy(
      new Proxy(origSend, {
        apply(target, thisArg, args) {
          try {
            const meta = xhrMetaMap.get(thisArg);
            if (meta && (meta.resolvedUrl || meta.rawUrl)) {
              recordPlayerRequestProfile(
                meta.resolvedUrl || meta.rawUrl,
                meta.headers,
                Boolean(thisArg.withCredentials)
              );
            }
            thisArg.addEventListener('load', function onShXhrLoad() {
              try {
                const loadMeta = xhrMetaMap.get(this);
                const finalUrl = resolvePageHttpUrl(this.responseURL || (loadMeta && (loadMeta.resolvedUrl || loadMeta.rawUrl)) || '');
                if (!finalUrl) return;
                if (loadMeta) {
                  recordPlayerRequestProfile(finalUrl, loadMeta.headers, Boolean(this.withCredentials));
                }
                const ct = this.getResponseHeader ? this.getResponseHeader('content-type') || '' : '';
                const socialApi = isInspectableSocialApiUrl(finalUrl);
                if (!socialApi && shouldSkipContentType(ct)) return;

                if (!this.responseType || this.responseType === 'text') {
                  if (socialApi && typeof this.responseText === 'string' && this.responseText.length <= MAX_SOCIAL_API_BYTES) {
                    inspectSocialApiResponse(finalUrl, this.responseText);
                  }
                  if (!shouldSkipContentType(ct)) {
                    const hit = detectManifestFromText(this.responseText);
                    if (hit) cacheAndNotifyHlsManifest(finalUrl, hit.text, hit.isHls, hit.isDash, true);
                  }
                } else if (this.responseType === 'arraybuffer' && this.response instanceof ArrayBuffer) {
                  if (!shouldSkipContentType(ct)) {
                    const hit = detectManifestFromBuffer(this.response);
                    if (hit) cacheAndNotifyHlsManifest(finalUrl, hit.text, hit.isHls, hit.isDash, true);
                  }
                } else if (this.responseType === 'blob' && this.response instanceof Blob && this.response.size <= (socialApi ? MAX_SOCIAL_API_BYTES : MAX_INSPECT_BYTES)) {
                  this.response
                    .text()
                    .then((txt) => {
                      if (socialApi) inspectSocialApiResponse(finalUrl, txt);
                      if (!shouldSkipContentType(ct)) {
                        const hit = detectManifestFromText(txt);
                        if (hit) cacheAndNotifyHlsManifest(finalUrl, hit.text, hit.isHls, hit.isDash, true);
                      }
                    })
                    .catch(() => {});
                }
              } catch (_) {}
            });
          } catch (_) {}
          return Reflect.apply(target, thisArg, args);
        },
      }),
      origSend
    );
  }

  // -------------------------------------------------------------------------
  // 1B. v4.0.0 Social Metadata Sniffer (TikTok, Facebook GraphQL, IG, X) + React Fiber Extractor
  // -------------------------------------------------------------------------

  const MAX_SOCIAL_API_BYTES = 4 * 1024 * 1024;
  const tiktokMetaMap = new Map(); // tiktokId -> { id, postUrl, author, title, playUrls[], updatedAt }
  const fbMetaMap = new Map();     // fbVideoId -> { videoId, hdUrl, sdUrl, dashManifest, dashVideoUrl, dashAudioUrl, postUrl, storyId, title, updatedAt }
  const socialMetaMap = new Map(); // mediaKey -> { platform, mediaId, postUrl, videoUrl, hlsUrl, updatedAt }

  function trimCappedMap(map, maxSize = 250) {
    while (map.size > maxSize) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }

  function isInspectableSocialApiUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return false;
    try {
      const u = new URL(rawUrl, location.href);
      const h = u.hostname.toLowerCase();
      const p = u.pathname.toLowerCase();
      if (h === 'tiktok.com' || h.endsWith('.tiktok.com')) {
        return /\/api\/(?:recommend\/item_list|post\/item_list|item\/detail|search\/|related\/item_list|user\/detail)/i.test(p);
      }
      if (h === 'facebook.com' || h.endsWith('.facebook.com')) {
        return p.includes('/api/graphql') || p.includes('/graphql');
      }
      if (h === 'instagram.com' || h.endsWith('.instagram.com')) {
        return p.includes('/api/v1/') || p.includes('/graphql');
      }
      if (h === 'x.com' || h.endsWith('.x.com') || h === 'twitter.com' || h.endsWith('.twitter.com')) {
        return p.includes('/i/api/graphql/') || p.includes('/i/api/2/');
      }
      return false;
    } catch (_) {
      return false;
    }
  }

  function unescapeJsonUrl(raw) {
    if (!raw || typeof raw !== 'string') return '';
    return raw.replace(/\\\//g, '/').replace(/\\u0026/gi, '&').replace(/&amp;/gi, '&').trim();
  }

  function pickBestTikTokPlayUrls(videoObj) {
    if (!videoObj || typeof videoObj !== 'object') return [];
    const ranked = [];
    const pushUrl = (u, score) => {
      const clean = unescapeJsonUrl(u);
      if (!clean || !/^https?:/i.test(clean)) return;
      // Slightly penalize watermarked download links when clean playAddr exists
      const wmPenalty = /watermark=1|playwm/i.test(clean) ? -500000 : 0;
      ranked.push({ url: clean, score: score + wmPenalty });
    };

    if (Array.isArray(videoObj.bitrateInfo)) {
      for (const b of videoObj.bitrateInfo) {
        if (!b || typeof b !== 'object') continue;
        const br = Number(b.Bitrate || b.bitrate || 0) || 0;
        const pa = b.PlayAddr || b.playAddr;
        if (pa && Array.isArray(pa.UrlList || pa.url_list)) {
          for (const u of (pa.UrlList || pa.url_list)) {
            pushUrl(u, 1000000 + br);
          }
        }
      }
    }
    if (typeof videoObj.playAddr === 'string') {
      pushUrl(videoObj.playAddr, 900000);
    } else if (videoObj.playAddr && Array.isArray(videoObj.playAddr.url_list || videoObj.playAddr.UrlList)) {
      for (const u of (videoObj.playAddr.url_list || videoObj.playAddr.UrlList)) {
        pushUrl(u, 900000);
      }
    }
    if (typeof videoObj.downloadAddr === 'string') {
      pushUrl(videoObj.downloadAddr, 400000);
    } else if (videoObj.downloadAddr && Array.isArray(videoObj.downloadAddr.url_list || videoObj.downloadAddr.UrlList)) {
      for (const u of (videoObj.downloadAddr.url_list || videoObj.downloadAddr.UrlList)) {
        pushUrl(u, 400000);
      }
    }

    ranked.sort((a, b) => b.score - a.score);
    const seen = new Set();
    const out = [];
    for (const r of ranked) {
      if (seen.has(r.url)) continue;
      seen.add(r.url);
      out.push(r.url);
      if (out.length >= 4) break;
    }
    return out;
  }

  function recordTikTokMeta(entry) {
    if (!entry || !entry.id) return null;
    const id = String(entry.id).trim();
    if (!/^\d{10,}$/.test(id)) return null;
    const prev = tiktokMetaMap.get(id) || {};
    const author = entry.author || prev.author || '';
    const postUrl =
      entry.postUrl ||
      prev.postUrl ||
      (author ? `https://www.tiktok.com/@${author}/video/${id}` : `https://www.tiktok.com/video/${id}`);
    const mergedUrls = [];
    const seen = new Set();
    for (const u of [...(entry.playUrls || []), ...(prev.playUrls || [])]) {
      if (u && !seen.has(u)) {
        seen.add(u);
        mergedUrls.push(u);
      }
    }
    const merged = {
      id,
      author,
      postUrl,
      title: entry.title || prev.title || '',
      playUrls: mergedUrls.slice(0, 6),
      updatedAt: Date.now(),
    };
    tiktokMetaMap.set(id, merged);
    trimCappedMap(tiktokMetaMap, 250);
    return merged;
  }

  function extractTikTokItemsFromObj(root) {
    const found = [];
    const visited = new WeakSet();
    const walk = (node, depth) => {
      if (!node || typeof node !== 'object' || depth > 10) return;
      if (visited.has(node)) return;
      visited.add(node);

      if (Array.isArray(node)) {
        for (let i = 0; i < node.length && i < 120; i++) {
          walk(node[i], depth + 1);
        }
        return;
      }

      const candId = node.aweme_id || node.itemId || node.id;
      const vidObj = node.video && typeof node.video === 'object' ? node.video : null;
      if (candId && /^\d{10,}$/.test(String(candId)) && vidObj) {
        const author =
          (node.author && (node.author.uniqueId || node.author.unique_id)) ||
          (typeof node.author === 'string' ? node.author : '') ||
          '';
        const playUrls = pickBestTikTokPlayUrls(vidObj);
        const title = typeof node.desc === 'string' ? node.desc.trim().slice(0, 100) : '';
        const saved = recordTikTokMeta({ id: String(candId), author, title, playUrls });
        if (saved) found.push(saved);
      }

      const keys = Object.keys(node);
      for (let i = 0; i < keys.length && i < 80; i++) {
        const val = node[keys[i]];
        if (val && typeof val === 'object') {
          walk(val, depth + 1);
        }
      }
    };
    walk(root, 0);
    return found;
  }

  function parseFacebookDashXml(xmlText) {
    if (!xmlText || typeof xmlText !== 'string' || !xmlText.includes('<BaseURL')) {
      return { dashVideoUrl: '', dashAudioUrl: '' };
    }
    let bestVid = '';
    let bestVidBw = -1;
    let bestAud = '';
    let bestAudBw = -1;
    try {
      const repRe = /<Representation\b([^>]*)>([\s\S]*?)<\/Representation>/gi;
      let m;
      while ((m = repRe.exec(xmlText)) !== null) {
        const attrs = m[1] || '';
        const body = m[2] || '';
        const urlMatch = body.match(/<BaseURL[^>]*>([^<]+)<\/BaseURL>/i);
        if (!urlMatch) continue;
        const url = unescapeJsonUrl(urlMatch[1]);
        if (!/^https?:/i.test(url)) continue;
        const bwMatch = attrs.match(/bandwidth="(\d+)"/i);
        const bw = bwMatch ? parseInt(bwMatch[1], 10) : 0;
        const isAud = /mimeType="audio\/|codecs="(?:mp4a|opus)|FBQualityLabel="audio/i.test(attrs);
        if (isAud) {
          if (bw > bestAudBw) { bestAudBw = bw; bestAud = url; }
        } else {
          if (bw > bestVidBw) { bestVidBw = bw; bestVid = url; }
        }
      }
    } catch (_) {}
    return { dashVideoUrl: bestVid, dashAudioUrl: bestAud };
  }

  function recordFacebookMeta(entry) {
    if (!entry) return null;
    const videoId = String(entry.videoId || entry.storyId || '').trim();
    if (!videoId) return null;
    const prev = fbMetaMap.get(videoId) || {};
    const dashParsed = entry.dashManifest ? parseFacebookDashXml(entry.dashManifest) : { dashVideoUrl: '', dashAudioUrl: '' };
    const hdUrl = unescapeJsonUrl(entry.hdUrl || '') || prev.hdUrl || '';
    const sdUrl = unescapeJsonUrl(entry.sdUrl || '') || prev.sdUrl || '';
    const dashVideoUrl = dashParsed.dashVideoUrl || entry.dashVideoUrl || prev.dashVideoUrl || '';
    const dashAudioUrl = dashParsed.dashAudioUrl || entry.dashAudioUrl || prev.dashAudioUrl || '';
    let postUrl = unescapeJsonUrl(entry.postUrl || '') || prev.postUrl || '';
    if (!postUrl && /^\d{6,}$/.test(videoId)) {
      postUrl = `https://www.facebook.com/watch/?v=${videoId}`;
    }
    const merged = {
      videoId,
      storyId: entry.storyId || prev.storyId || '',
      hdUrl,
      sdUrl,
      dashManifest: entry.dashManifest || prev.dashManifest || '',
      dashVideoUrl,
      dashAudioUrl,
      postUrl,
      title: entry.title || prev.title || '',
      updatedAt: Date.now(),
    };
    fbMetaMap.set(videoId, merged);
    trimCappedMap(fbMetaMap, 250);
    return merged;
  }

  function extractFacebookVideosFromObj(root) {
    const found = [];
    const visited = new WeakSet();
    const walk = (node, depth, ctxPermalink) => {
      if (!node || typeof node !== 'object' || depth > 14) return;
      if (visited.has(node)) return;
      visited.add(node);

      if (Array.isArray(node)) {
        for (let i = 0; i < node.length && i < 120; i++) {
          walk(node[i], depth + 1, ctxPermalink);
        }
        return;
      }

      const localPermalink =
        (typeof node.permalink_url === 'string' && node.permalink_url.includes('facebook.com') ? node.permalink_url : '') ||
        (typeof node.url === 'string' && /facebook\.com\/(?:reel|watch|videos|stories|share)/i.test(node.url) ? node.url : '') ||
        ctxPermalink;

      const hdUrl =
        node.browser_native_hd_url ||
        node.playable_url_quality_hd ||
        (node.videoDeliveryLegacyFields && node.videoDeliveryLegacyFields.browser_native_hd_url) ||
        '';
      const sdUrl =
        node.browser_native_sd_url ||
        node.playable_url ||
        (node.videoDeliveryLegacyFields && node.videoDeliveryLegacyFields.browser_native_sd_url) ||
        '';
      const dashManifest =
        node.dash_manifest ||
        node.dash_manifest_xml_string ||
        (node.videoDeliveryLegacyFields && node.videoDeliveryLegacyFields.dash_manifest_xml_string) ||
        '';

      // Also check progressive_urls array used by newer Facebook GraphQL responses
      let progHd = '';
      let progSd = '';
      const progList = node.progressive_urls || (node.videoDeliveryResponseResult && node.videoDeliveryResponseResult.progressive_urls);
      if (Array.isArray(progList)) {
        for (const p of progList) {
          if (!p || !p.progressive_url) continue;
          const q = String((p.metadata && p.metadata.quality) || '').toUpperCase();
          if (q === 'HD' && !progHd) progHd = p.progressive_url;
          else if (!progSd) progSd = p.progressive_url;
        }
      }

      if (hdUrl || sdUrl || progHd || progSd || dashManifest) {
        const vidId = node.video_id || node.videoID || node.videoId || node.id || '';
        const storyId = node.story_id || node.storyID || '';
        const title =
          (node.name && typeof node.name === 'string' ? node.name : '') ||
          (node.title && typeof node.title === 'string' ? node.title : '') ||
          (node.title && typeof node.title.text === 'string' ? node.title.text : '') ||
          '';
        const saved = recordFacebookMeta({
          videoId: vidId,
          storyId,
          hdUrl: hdUrl || progHd,
          sdUrl: sdUrl || progSd,
          dashManifest,
          postUrl: localPermalink,
          title: title.slice(0, 100),
        });
        if (saved) found.push(saved);
      }

      const keys = Object.keys(node);
      for (let i = 0; i < keys.length && i < 80; i++) {
        const val = node[keys[i]];
        if (val && typeof val === 'object') {
          walk(val, depth + 1, localPermalink);
        }
      }
    };
    walk(root, 0, '');
    return found;
  }

  function extractInstagramOrXFromObj(root, platform) {
    const found = [];
    const visited = new WeakSet();
    const walk = (node, depth) => {
      if (!node || typeof node !== 'object' || depth > 12) return;
      if (visited.has(node)) return;
      visited.add(node);
      if (Array.isArray(node)) {
        for (let i = 0; i < node.length && i < 100; i++) walk(node[i], depth + 1);
        return;
      }
      if (platform === 'instagram') {
        const mediaId = node.pk || node.id || node.code;
        if (mediaId && (Array.isArray(node.video_versions) || typeof node.video_url === 'string')) {
          let bestUrl = typeof node.video_url === 'string' ? node.video_url : '';
          if (Array.isArray(node.video_versions) && node.video_versions.length > 0) {
            const sorted = [...node.video_versions].sort((a, b) => ((b.width || 0) * (b.height || 0)) - ((a.width || 0) * (a.height || 0)));
            if (sorted[0] && sorted[0].url) bestUrl = sorted[0].url;
          }
          if (bestUrl && /^https?:/i.test(bestUrl)) {
            const rec = {
              platform: 'instagram',
              mediaId: String(mediaId),
              postUrl: node.code ? `https://www.instagram.com/p/${node.code}/` : '',
              videoUrl: bestUrl,
              hlsUrl: '',
              updatedAt: Date.now(),
            };
            socialMetaMap.set(`ig:${rec.mediaId}`, rec);
            trimCappedMap(socialMetaMap, 200);
            found.push(rec);
          }
        }
      } else if (platform === 'x') {
        if (node.video_info && Array.isArray(node.video_info.variants)) {
          const variants = node.video_info.variants.filter((v) => v && v.url);
          const mp4s = variants
            .filter((v) => /mp4/i.test(v.content_type || '') || /\.mp4/i.test(v.url))
            .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
          const hls = variants.find((v) => /mpegurl/i.test(v.content_type || '') || /\.m3u8/i.test(v.url));
          const tweetId = node.id_str || node.rest_id || `x_${Date.now()}_${found.length}`;
          if ((mp4s[0] && mp4s[0].url) || (hls && hls.url)) {
            const rec = {
              platform: 'x',
              mediaId: String(tweetId),
              postUrl: '',
              videoUrl: mp4s[0] ? mp4s[0].url : '',
              hlsUrl: hls ? hls.url : '',
              updatedAt: Date.now(),
            };
            socialMetaMap.set(`x:${rec.mediaId}`, rec);
            trimCappedMap(socialMetaMap, 200);
            found.push(rec);
          }
        }
      }
      const keys = Object.keys(node);
      for (let i = 0; i < keys.length && i < 60; i++) {
        const val = node[keys[i]];
        if (val && typeof val === 'object') walk(val, depth + 1);
      }
    };
    walk(root, 0);
    return found;
  }

  function inspectSocialApiResponse(finalUrl, rawText) {
    if (!rawText || typeof rawText !== 'string' || rawText.length < 20) return;
    try {
      const h = new URL(finalUrl, location.href).hostname.toLowerCase();
      if (h === 'tiktok.com' || h.endsWith('.tiktok.com')) {
        if (!/(?:playAddr|bitrateInfo|aweme_id|itemList)/i.test(rawText)) return;
        const parsed = JSON.parse(rawText);
        const items = extractTikTokItemsFromObj(parsed);
        if (items.length > 0) {
          window.postMessage({ __smarthoverSocialMeta: true, platform: 'tiktok', items }, '*');
        }
        return;
      }
      if (h === 'facebook.com' || h.endsWith('.facebook.com')) {
        if (!/(?:browser_native_hd_url|browser_native_sd_url|playable_url|progressive_urls|dash_manifest)/i.test(rawText)) return;
        const cleaned = rawText.replace(/^\s*for\s*\(\s*;\s*;\s*\)\s*;\s*/i, '');
        const chunks = cleaned.split(/\r?\n/).filter((l) => l.trim().startsWith('{'));
        const collected = [];
        for (const chunk of chunks) {
          try {
            const obj = JSON.parse(chunk);
            const items = extractFacebookVideosFromObj(obj);
            for (const it of items) collected.push(it);
          } catch (_) {}
        }
        if (collected.length > 0) {
          window.postMessage({ __smarthoverSocialMeta: true, platform: 'facebook', items: collected }, '*');
        }
        return;
      }
      if (h === 'instagram.com' || h.endsWith('.instagram.com')) {
        if (!/(?:video_versions|video_url)/i.test(rawText)) return;
        const parsed = JSON.parse(rawText);
        const items = extractInstagramOrXFromObj(parsed, 'instagram');
        if (items.length > 0) {
          window.postMessage({ __smarthoverSocialMeta: true, platform: 'instagram', items }, '*');
        }
        return;
      }
      if (h === 'x.com' || h.endsWith('.x.com') || h === 'twitter.com' || h.endsWith('.twitter.com')) {
        if (!/video_info/i.test(rawText)) return;
        const parsed = JSON.parse(rawText);
        const items = extractInstagramOrXFromObj(parsed, 'x');
        if (items.length > 0) {
          window.postMessage({ __smarthoverSocialMeta: true, platform: 'x', items }, '*');
        }
      }
    } catch (_) {}
  }

  function scanTikTokHydrationData() {
    try {
      const host = (location.hostname || '').toLowerCase();
      if (host !== 'tiktok.com' && !host.endsWith('.tiktok.com')) return;
      const sources = [];
      if (window.__UNIVERSAL_DATA_FOR_REHYDRATION__ && typeof window.__UNIVERSAL_DATA_FOR_REHYDRATION__ === 'object') {
        sources.push(window.__UNIVERSAL_DATA_FOR_REHYDRATION__);
      } else {
        const el = document.getElementById('__UNIVERSAL_DATA_FOR_REHYDRATION__');
        if (el && el.textContent) {
          try { sources.push(JSON.parse(el.textContent)); } catch (_) {}
        }
      }
      if (window.SIGI_STATE && typeof window.SIGI_STATE === 'object') {
        sources.push(window.SIGI_STATE);
      } else {
        const el = document.getElementById('SIGI_STATE');
        if (el && el.textContent) {
          try { sources.push(JSON.parse(el.textContent)); } catch (_) {}
        }
      }
      const all = [];
      for (const src of sources) {
        const items = extractTikTokItemsFromObj(src);
        for (const it of items) all.push(it);
      }
      if (all.length > 0) {
        window.postMessage({ __smarthoverSocialMeta: true, platform: 'tiktok', items: all }, '*');
      }
    } catch (_) {}
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => setTimeout(scanTikTokHydrationData, 400), { once: true });
  } else {
    setTimeout(scanTikTokHydrationData, 200);
  }

  function extractVideoIdentityFromFiber(videoEl) {
    if (!videoEl || typeof videoEl !== 'object') return null;
    const host = (location.hostname || '').toLowerCase();
    const isFb = host === 'facebook.com' || host.endsWith('.facebook.com') || host === 'fb.watch' || host.endsWith('.fb.watch');
    const isTt = host === 'tiktok.com' || host.endsWith('.tiktok.com');
    const result = {
      platform: isFb ? 'facebook' : (isTt ? 'tiktok' : 'generic'),
      videoId: '',
      storyId: '',
      author: '',
      postUrl: '',
      hdUrl: '',
      sdUrl: '',
      dashVideoUrl: '',
      dashAudioUrl: '',
      playUrls: [],
      title: '',
    };

    try {
      const keys = Object.keys(videoEl);
      let startFiber = null;
      let directProps = null;
      for (const k of keys) {
        if (!startFiber && (k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'))) {
          startFiber = videoEl[k];
        } else if (!directProps && k.startsWith('__reactProps$')) {
          directProps = videoEl[k];
        }
      }

      const visited = new WeakSet();
      const inspectPropsObj = (obj, depth) => {
        if (!obj || typeof obj !== 'object' || depth > 4) return;
        if (visited.has(obj)) return;
        visited.add(obj);

        // Skip DOM nodes and React fibers themselves during shallow prop scans
        if (obj.nodeType || obj.stateNode || obj.$$typeof) return;

        if (isFb) {
          const vidId = obj.videoID || obj.video_id || obj.videoId;
          if (!result.videoId && vidId && /^\d{6,}$/.test(String(vidId))) {
            result.videoId = String(vidId);
          }
          const stId = obj.story_id || obj.storyID;
          if (!result.storyId && stId) result.storyId = String(stId);
          const hd = obj.playable_url_quality_hd || obj.browser_native_hd_url;
          if (!result.hdUrl && typeof hd === 'string' && /^https?:/i.test(hd)) result.hdUrl = unescapeJsonUrl(hd);
          const sd = obj.playable_url || obj.browser_native_sd_url;
          if (!result.sdUrl && typeof sd === 'string' && /^https?:/i.test(sd)) result.sdUrl = unescapeJsonUrl(sd);
          const perm = obj.permalink_url || (typeof obj.url === 'string' && /facebook\.com\/(?:reel|watch|videos|stories|share)/i.test(obj.url) ? obj.url : '');
          if (!result.postUrl && typeof perm === 'string' && /^https?:/i.test(perm)) result.postUrl = unescapeJsonUrl(perm);
          const dashXml = obj.dash_manifest || obj.dash_manifest_xml_string;
          if ((!result.dashVideoUrl || !result.dashAudioUrl) && typeof dashXml === 'string' && dashXml.includes('<BaseURL')) {
            const dp = parseFacebookDashXml(dashXml);
            if (!result.dashVideoUrl && dp.dashVideoUrl) result.dashVideoUrl = dp.dashVideoUrl;
            if (!result.dashAudioUrl && dp.dashAudioUrl) result.dashAudioUrl = dp.dashAudioUrl;
          }
        } else if (isTt) {
          const itemId = obj.aweme_id || obj.itemId || (obj.video && obj.id);
          if (!result.videoId && itemId && /^\d{10,}$/.test(String(itemId))) {
            result.videoId = String(itemId);
          }
          const auth =
            (obj.author && (obj.author.uniqueId || obj.author.unique_id)) ||
            obj.authorUniqueId ||
            '';
          if (!result.author && typeof auth === 'string' && auth.trim()) result.author = auth.trim();
          if (!result.title && typeof obj.desc === 'string' && obj.desc.trim()) {
            result.title = obj.desc.trim().slice(0, 100);
          }
          if (obj.video && typeof obj.video === 'object') {
            const urls = pickBestTikTokPlayUrls(obj.video);
            for (const u of urls) {
              if (!result.playUrls.includes(u)) result.playUrls.push(u);
            }
          }
        }

        const pKeys = Object.keys(obj);
        for (let i = 0; i < pKeys.length && i < 45; i++) {
          const pk = pKeys[i];
          if (pk === 'children' || pk === '_owner' || pk === 'ref' || pk === 'style') continue;
          const v = obj[pk];
          if (v && typeof v === 'object') {
            inspectPropsObj(v, depth + 1);
          }
        }
      };

      if (directProps) inspectPropsObj(directProps, 0);

      let fiber = startFiber;
      for (let level = 0; level < 25 && fiber; level++) {
        if (fiber.memoizedProps) inspectPropsObj(fiber.memoizedProps, 0);
        if (fiber.pendingProps && fiber.pendingProps !== fiber.memoizedProps) {
          inspectPropsObj(fiber.pendingProps, 0);
        }
        // Stop early once we have complete identity + HD/play URL
        if (isFb && result.videoId && (result.hdUrl || result.sdUrl) && result.postUrl) break;
        if (isTt && result.videoId && result.author && result.playUrls.length > 0) break;
        fiber = fiber.return;
      }

      // Cross-reference GraphQL / TikTok API metadata caches using the exact videoId from Fiber!
      if (isFb && result.videoId) {
        const cachedFb = fbMetaMap.get(result.videoId);
        if (cachedFb) {
          if (!result.hdUrl && cachedFb.hdUrl) result.hdUrl = cachedFb.hdUrl;
          if (!result.sdUrl && cachedFb.sdUrl) result.sdUrl = cachedFb.sdUrl;
          if (!result.dashVideoUrl && cachedFb.dashVideoUrl) result.dashVideoUrl = cachedFb.dashVideoUrl;
          if (!result.dashAudioUrl && cachedFb.dashAudioUrl) result.dashAudioUrl = cachedFb.dashAudioUrl;
          if (!result.postUrl && cachedFb.postUrl) result.postUrl = cachedFb.postUrl;
          if (!result.title && cachedFb.title) result.title = cachedFb.title;
        }
        if (!result.postUrl && /^\d{6,}$/.test(result.videoId)) {
          result.postUrl = `https://www.facebook.com/watch/?v=${result.videoId}`;
        }
      } else if (isTt && result.videoId) {
        const cachedTt = tiktokMetaMap.get(result.videoId);
        if (cachedTt) {
          if (!result.author && cachedTt.author) result.author = cachedTt.author;
          if (!result.postUrl && cachedTt.postUrl) result.postUrl = cachedTt.postUrl;
          if (!result.title && cachedTt.title) result.title = cachedTt.title;
          for (const u of (cachedTt.playUrls || [])) {
            if (!result.playUrls.includes(u)) result.playUrls.push(u);
          }
        }
        if (!result.postUrl) {
          result.postUrl = result.author
            ? `https://www.tiktok.com/@${result.author}/video/${result.videoId}`
            : `https://www.tiktok.com/video/${result.videoId}`;
        }
      }

      // v5.0.0: NEVER stamp persistent URL/ID attributes onto <video> (SPAs recycle <video> nodes!)
      // Return live Fiber identity strictly via window.postMessage.
    } catch (_) {}

    return result;
  }

  // -------------------------------------------------------------------------
  // 2. Stealth MSE Live & Fast-Seek Buffer Capture (cat-catch catch.js style)
  // -------------------------------------------------------------------------

  function classifyMseTrack(mimeType) {
    const m = String(mimeType || '').toLowerCase();
    if (m.startsWith('audio/') && !m.includes('video')) return 'audio';
    return 'video';
  }

  function toDetachedUint8Array(data) {
    if (!data) return null;
    if (data instanceof ArrayBuffer) return new Uint8Array(data.slice(0));
    if (ArrayBuffer.isView(data)) {
      const view = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
      const copy = new Uint8Array(view.byteLength);
      copy.set(view);
      return copy;
    }
    return null;
  }

  function isInitHeaderBox(bytes) {
    if (!bytes || bytes.byteLength < 8) return false;
    if (
      (bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) ||
      (bytes[4] === 0x73 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70)
    ) {
      return true;
    }
    if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
      return true;
    }
    return false;
  }

  function postMseChunk(sessionId, track, mimeType, bytes, isInit, takeOwnership = false) {
    if (!bytes || bytes.byteLength === 0) return;
    try {
      let transferBuf;
      if (takeOwnership && bytes instanceof Uint8Array && bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) {
        transferBuf = bytes.buffer;
      } else {
        const copy = new Uint8Array(bytes.byteLength);
        copy.set(bytes);
        transferBuf = copy.buffer;
      }
      window.postMessage(
        {
          __smarthoverMseChunk: true,
          sessionId,
          track,
          mimeType: mimeType || '',
          isInit: Boolean(isInit),
          buffer: transferBuf,
        },
        '*',
        [transferBuf]
      );
    } catch (_) {}
  }

  function notifyCaptureAutoComplete(reason) {
    if (!recordingActive || !currentSessionId) return;
    const completedSession = currentSessionId;
    stopFastSeekLoop();
    recordingActive = false;
    currentSessionId = '';
    try {
      window.postMessage(
        {
          __smarthoverMseComplete: true,
          sessionId: completedSession,
          reason: reason || 'endOfStream',
        },
        '*'
      );
    } catch (_) {}
  }

  // Stealth Proxy on MediaSource.prototype.addSourceBuffer
  if (typeof window.MediaSource === 'function' && MediaSource.prototype) {
    const origAddSourceBuffer = MediaSource.prototype.addSourceBuffer;
    MediaSource.prototype.addSourceBuffer = cloakProxy(
      new Proxy(origAddSourceBuffer, {
        apply(target, thisArg, args) {
          const sb = Reflect.apply(target, thisArg, args);
          try {
            if (sb) {
              sourceBufferMetaMap.set(sb, {
                mimeType: String(args[0] || ''),
                track: classifyMseTrack(args[0]),
                initSegment: null,
                sentInitSession: '',
              });
              trackedSourceBuffers.add(sb);
              if (trackedSourceBuffers.size > 8) {
                const oldestSb = trackedSourceBuffers.values().next().value;
                if (oldestSb) trackedSourceBuffers.delete(oldestSb);
              }
            }
          } catch (_) {}
          return sb;
        },
      }),
      origAddSourceBuffer
    );

    // Stealth Proxy on MediaSource.prototype.endOfStream (auto-complete when full video buffered!)
    if (typeof MediaSource.prototype.endOfStream === 'function') {
      const origEndOfStream = MediaSource.prototype.endOfStream;
      MediaSource.prototype.endOfStream = cloakProxy(
        new Proxy(origEndOfStream, {
          apply(target, thisArg, args) {
            const ret = Reflect.apply(target, thisArg, args);
            try {
              if (recordingActive && fastSeekActive) {
                setTimeout(() => notifyCaptureAutoComplete('endOfStream'), 600);
              }
            } catch (_) {}
            return ret;
          },
        }),
        origEndOfStream
      );
    }
  }

  // Stealth Proxy on SourceBuffer.prototype.appendBuffer (with duplicate init-header dedupe!)
  if (typeof window.SourceBuffer === 'function' && SourceBuffer.prototype) {
    const origAppendBuffer = SourceBuffer.prototype.appendBuffer;
    SourceBuffer.prototype.appendBuffer = cloakProxy(
      new Proxy(origAppendBuffer, {
        apply(target, thisArg, args) {
          try {
            const data = args[0];
            let meta = sourceBufferMetaMap.get(thisArg);
            if (!meta) {
              meta = { mimeType: '', track: 'video', initSegment: null, sentInitSession: '' };
              sourceBufferMetaMap.set(thisArg, meta);
              trackedSourceBuffers.add(thisArg);
            }

            const byteLen = data ? data.byteLength || 0 : 0;
            if (byteLen > 0 && byteLen <= MAX_INIT_CACHE_BYTES) {
              const view = data instanceof ArrayBuffer
                ? new Uint8Array(data)
                : (ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : null);
              if (view && (isInitHeaderBox(view) || (!meta.initSegment && byteLen <= 32768))) {
                const saved = new Uint8Array(view.byteLength);
                saved.set(view);
                meta.initSegment = saved;
              }
            }

            if (recordingActive && currentSessionId && byteLen > 0) {
              const chunk = toDetachedUint8Array(data);
              if (chunk) {
                const chunkIsInit = isInitHeaderBox(chunk);
                if (meta.sentInitSession !== currentSessionId) {
                  meta.sentInitSession = currentSessionId;
                  if (!chunkIsInit && meta.initSegment) {
                    postMseChunk(currentSessionId, meta.track, meta.mimeType, meta.initSegment, true, false);
                  }
                  postMseChunk(currentSessionId, meta.track, meta.mimeType, chunk, chunkIsInit, true);
                } else {
                  // cat-catch checkHead: drop redundant duplicate ftyp/moov init boxes appended mid-stream on seek!
                  if (chunkIsInit && chunk.byteLength <= 32768) {
                    // skip duplicate init header to keep FFmpeg remux clean
                  } else {
                    postMseChunk(currentSessionId, meta.track, meta.mimeType, chunk, false, true);
                  }
                }
              }
            }
          } catch (_) {}
          return Reflect.apply(target, thisArg, args);
        },
      }),
      origAppendBuffer
    );
  }

  // -------------------------------------------------------------------------
  // 3. Auto-Seek Fast Buffer Capture (cat-catch autoToBuffered!)
  // -------------------------------------------------------------------------

  function stopFastSeekLoop() {
    fastSeekActive = false;
    if (fastSeekIntervalId !== null) {
      clearInterval(fastSeekIntervalId);
      fastSeekIntervalId = null;
    }
    if (typeof fastSeekCleanupFn === 'function') {
      try { fastSeekCleanupFn(); } catch (_) {}
      fastSeekCleanupFn = null;
    }
  }

  function startFastSeekLoop(restartFromZero) {
    stopFastSeekLoop();
    fastSeekActive = true;

    const videos = Array.from(document.querySelectorAll('video')).filter((v) => v.readyState >= 1 || v.src || v.currentSrc);
    const primaryVideo = videos.sort((a, b) => (b.videoWidth * b.videoHeight) - (a.videoWidth * a.videoHeight))[0];
    if (!primaryVideo) return;

    try {
      primaryVideo.muted = true;
      if (restartFromZero && Number.isFinite(primaryVideo.duration) && primaryVideo.duration > 0) {
        primaryVideo.currentTime = 0;
      }
      if (primaryVideo.paused) {
        primaryVideo.play().catch(() => {});
      }
    } catch (_) {}

    let lastStepAt = 0;
    let stuckTicks = 0;
    let completing = false;

    const advanceSeek = () => {
      if (!recordingActive || !fastSeekActive) {
        stopFastSeekLoop();
        return;
      }
      const now = Date.now();
      if (now - lastStepAt < 220) return;
      lastStepAt = now;
      try {
        const dur = primaryVideo.duration;
        if (!Number.isFinite(dur) || dur <= 0) return;

        if (primaryVideo.ended || primaryVideo.currentTime >= dur - 1.2) {
          notifyCaptureAutoComplete('videoEnded');
          return;
        }

        if (primaryVideo.buffered && primaryVideo.buffered.length > 0) {
          let targetEnd = primaryVideo.buffered.end(primaryVideo.buffered.length - 1);
          for (let i = 0; i < primaryVideo.buffered.length; i++) {
            const start = primaryVideo.buffered.start(i);
            const end = primaryVideo.buffered.end(i);
            if (primaryVideo.currentTime >= start - 1 && primaryVideo.currentTime <= end + 1) {
              targetEnd = end;
              break;
            }
          }

          if (targetEnd >= dur - 1.2) {
            if (!completing) {
              completing = true;
              primaryVideo.currentTime = Math.max(0, dur - 0.4);
              setTimeout(() => notifyCaptureAutoComplete('bufferComplete'), 650);
            }
            return;
          }

          // Jump smoothly near end of current buffer without overshooting past targetEnd
          const desired = Math.min(targetEnd - 1.5, dur - 0.8);
          if (desired > primaryVideo.currentTime + 0.8) {
            primaryVideo.currentTime = desired;
            stuckTicks = 0;
          } else {
            stuckTicks++;
            if (stuckTicks >= 12 && primaryVideo.paused) {
              primaryVideo.play().catch(() => {});
              stuckTicks = 0;
            }
          }
        }
      } catch (_) {}
    };

    const onProgress = () => advanceSeek();
    try {
      primaryVideo.addEventListener('progress', onProgress);
      fastSeekCleanupFn = () => {
        try { primaryVideo.removeEventListener('progress', onProgress); } catch (_) {}
      };
    } catch (_) {}

    fastSeekIntervalId = setInterval(advanceSeek, 350);
  }

  // -------------------------------------------------------------------------
  // 4. In-Page Sequential Range Fetch (Same-Origin / Service Worker / HTTP 206)
  // -------------------------------------------------------------------------

  const DEFAULT_RANGE_CHUNK_BYTES = 2 * 1024 * 1024; // 2MB per sequential Range chunk
  const RANGE_CHUNK_MAX_RETRIES = 3;
  const HARD_FETCH_TIMEOUT_MS = 20000; // 20s hard timeout per request
  const ACK_TIMEOUT_MS = 15000;        // 15s hard timeout per ACK
  const ACK_MAX_RETRIES = 2;           // Retry sending chunk up to 2 extra times on ACK drop
  const RETRY_BACKOFF_MS = [1000, 2000, 4000];

  /** @type {Map<string, AbortController>} */
  const activeRangeFetchControllers = new Map();
  /** @type {Map<string, { resolve: Function, reject: Function, timer: number }>} */
  const pendingRangeAcks = new Map();

  function fetchWithHardTimeout(fetcher, url, opts, timeoutMs, parentSignal) {
    return new Promise((resolve, reject) => {
      if (parentSignal && parentSignal.aborted) {
        reject(new Error('Đã hủy tải xuống'));
        return;
      }
      const childCtrl = new AbortController();
      let timedOut = false;

      const onParentAbort = () => {
        clearTimeout(timer);
        try { childCtrl.abort(); } catch (_) {}
      };
      if (parentSignal) parentSignal.addEventListener('abort', onParentAbort, { once: true });

      const timer = setTimeout(() => {
        timedOut = true;
        try { childCtrl.abort(); } catch (_) {}
      }, timeoutMs);

      fetcher(url, { ...(opts || {}), signal: childCtrl.signal })
        .then((resp) => {
          clearTimeout(timer);
          if (parentSignal) parentSignal.removeEventListener('abort', onParentAbort);
          resolve(resp);
        })
        .catch((err) => {
          clearTimeout(timer);
          if (parentSignal) parentSignal.removeEventListener('abort', onParentAbort);
          if (timedOut) {
            const tErr = new Error(`Hết thời gian chờ ${Math.round(timeoutMs / 1000)}s`);
            tErr.isTimeout = true;
            reject(tErr);
          } else {
            reject(err);
          }
        });
    });
  }

  function getServiceWorkerDiagnostics() {
    try {
      if (!('serviceWorker' in navigator)) {
        return { active: false, info: 'SW=unsupported' };
      }
      const ctrl = navigator.serviceWorker.controller;
      if (!ctrl) {
        return { active: false, info: 'SW=inactive(no controller)' };
      }
      return {
        active: true,
        info: `SW=active(${ctrl.state || 'activated'}, ${ctrl.scriptURL || 'unknown'})`,
      };
    } catch (e) {
      return {
        active: false,
        info: `SW=error(${e && e.message ? e.message : 'unknown'})`,
      };
    }
  }

  function parseContentRangeHeader(val) {
    if (!val || typeof val !== 'string') return null;
    const m = val.trim().match(/^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i);
    if (!m) return null;
    const start = parseInt(m[1], 10);
    const end = parseInt(m[2], 10);
    const total = m[3] === '*' ? 0 : parseInt(m[3], 10);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
    return { start, end, total: Number.isFinite(total) ? total : 0 };
  }

  function sendRangeChunkOnce(fetchJobId, seq, offset, totalSize, bytes, signal) {
    return new Promise((resolve, reject) => {
      if (signal && signal.aborted) {
        reject(new Error('Đã hủy tải xuống'));
        return;
      }
      const ackKey = `${fetchJobId}:${seq}`;
      const timer = setTimeout(() => {
        pendingRangeAcks.delete(ackKey);
        const err = new Error('Hết thời gian chờ ACK (15s) khi gửi khối sang Bridge');
        err.isAckTimeout = true;
        reject(err);
      }, ACK_TIMEOUT_MS);

      const onAbort = () => {
        clearTimeout(timer);
        pendingRangeAcks.delete(ackKey);
        reject(new Error('Đã hủy tải xuống'));
      };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });

      pendingRangeAcks.set(ackKey, {
        resolve: (ack) => {
          clearTimeout(timer);
          if (signal) signal.removeEventListener('abort', onAbort);
          if (!ack || !ack.ok) {
            const err = new Error((ack && ack.error) || 'Lỗi ACK ghi khối');
            err.aborted = Boolean(ack && ack.aborted);
            reject(err);
          } else {
            resolve(ack);
          }
        },
        reject: (err) => {
          clearTimeout(timer);
          if (signal) signal.removeEventListener('abort', onAbort);
          reject(err);
        },
        timer,
      });

      try {
        const copy = new Uint8Array(bytes.byteLength);
        copy.set(bytes);
        window.postMessage(
          {
            __smarthoverRangeChunk: true,
            fetchJobId,
            seq,
            offset,
            totalSize,
            buffer: copy.buffer,
          },
          '*',
          [copy.buffer]
        );
      } catch (err) {
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
        pendingRangeAcks.delete(ackKey);
        reject(err);
      }
    });
  }

  async function sendRangeChunkAndWaitAck(fetchJobId, seq, offset, totalSize, bytes, signal) {
    let lastErr = null;
    for (let attempt = 0; attempt <= ACK_MAX_RETRIES; attempt++) {
      if (signal && signal.aborted) throw new Error('Đã hủy tải xuống');
      try {
        const attemptSeq = attempt === 0 ? seq : `${seq}_r${attempt}`;
        return await sendRangeChunkOnce(fetchJobId, attemptSeq, offset, totalSize, bytes, signal);
      } catch (err) {
        lastErr = err;
        if ((signal && signal.aborted) || (err && err.aborted)) throw err;
        if (attempt < ACK_MAX_RETRIES) {
          await new Promise((r) => setTimeout(r, 600 * (attempt + 1)));
        }
      }
    }
    throw lastErr || new Error('Mất ACK sau khi thử lại gửi khối sang Bridge');
  }

  async function fetchRangeChunkWithRetry(url, rangeStart, rangeEnd, signal) {
    const fetcher = __nativeFetch || window.fetch.bind(window);
    let isSameOrigin = false;
    try {
      isSameOrigin = new URL(url, location.href).origin === location.origin;
    } catch (_) {}
    let lastErr = null;
    for (let attempt = 0; attempt <= RANGE_CHUNK_MAX_RETRIES; attempt++) {
      if (signal.aborted) throw new Error('Đã hủy tải xuống');
      try {
        const resp = await fetchWithHardTimeout(
          fetcher,
          url,
          {
            method: 'GET',
            headers: { Range: `bytes=${rangeStart}-${rangeEnd}` },
            credentials: isSameOrigin ? 'include' : 'same-origin',
            cache: 'no-store',
          },
          HARD_FETCH_TIMEOUT_MS,
          signal
        );
        if (resp.status === 206 || resp.status === 200 || resp.status === 416) {
          return resp;
        }
        // Fast-fail on 401/403/404/410 with full status + body diagnostics
        if (resp.status === 401 || resp.status === 403 || resp.status === 404 || resp.status === 410) {
          let snippet = '';
          try {
            snippet = (await resp.text()).replace(/\s+/g, ' ').trim().slice(0, 180);
          } catch (_) {}
          const err = new Error(`HTTP ${resp.status}${resp.statusText ? ` ${resp.statusText}` : ''}${snippet ? ` — ${snippet}` : ''}`);
          err.httpStatus = resp.status;
          err.nonRetryable = true;
          throw err;
        }
        lastErr = new Error(`HTTP ${resp.status}${resp.statusText ? ` ${resp.statusText}` : ''}`);
        lastErr.httpStatus = resp.status;
      } catch (err) {
        lastErr = err;
        if (signal.aborted || (err && err.nonRetryable)) throw err;
      }
      if (attempt < RANGE_CHUNK_MAX_RETRIES) {
        await new Promise((r) => setTimeout(r, RETRY_BACKOFF_MS[attempt] || 4000));
      }
    }
    throw lastErr || new Error(`Không thể tải khối bytes=${rangeStart}-${rangeEnd}`);
  }

  async function runInPageSequentialRangeFetch({ fetchJobId, url, chunkSize, concurrency }) {
    const stepSize = Math.max(256 * 1024, Math.min(8 * 1024 * 1024, Number(chunkSize) || DEFAULT_RANGE_CHUNK_BYTES));
    const maxWorkers = Math.max(1, Math.min(8, parseInt(concurrency, 10) || 4));
    const controller = new AbortController();
    const signal = controller.signal;
    activeRangeFetchControllers.set(fetchJobId, controller);

    const swDiag = getServiceWorkerDiagnostics();
    let seq = 0;

    try {
      // 1. Initial probe + first 2MB chunk with Range: bytes=0-(stepSize-1)
      const firstResp = await fetchRangeChunkWithRetry(url, 0, stepSize - 1, signal);

      if (firstResp.status === 416) {
        throw new Error('HTTP 416 Range Not Satisfiable (tệp rỗng hoặc không hỗ trợ Range)');
      }

      if (firstResp.status === 200) {
        // Server or Service Worker ignored Range and returned the full stream -> stream in 2MB chunks via getReader()
        const totalSize = parseInt(firstResp.headers.get('content-length') || '0', 10) || 0;
        let offset = 0;

        if (firstResp.body && typeof firstResp.body.getReader === 'function') {
          const reader = firstResp.body.getReader();
          let pending = [];
          let pendingSize = 0;

          const flush = async () => {
            if (pendingSize === 0) return;
            const merged = new Uint8Array(pendingSize);
            let pos = 0;
            for (const p of pending) {
              merged.set(p, pos);
              pos += p.byteLength;
            }
            pending = [];
            pendingSize = 0;
            const chunkOffset = offset;
            offset += merged.byteLength;
            await sendRangeChunkAndWaitAck(fetchJobId, ++seq, chunkOffset, totalSize, merged, signal);
          };

          while (true) {
            if (signal.aborted) {
              try { await reader.cancel(); } catch (_) {}
              throw new Error('Đã hủy tải xuống');
            }
            const { done, value } = await reader.read();
            if (done) break;
            if (value && value.byteLength > 0) {
              pending.push(value);
              pendingSize += value.byteLength;
              if (pendingSize >= stepSize) {
                await flush();
              }
            }
          }
          await flush();
        } else {
          const allBytes = new Uint8Array(await firstResp.arrayBuffer());
          offset = allBytes.byteLength;
          await sendRangeChunkAndWaitAck(fetchJobId, ++seq, 0, totalSize || offset, allBytes, signal);
        }

        window.postMessage(
          {
            __smarthoverRangeDone: true,
            fetchJobId,
            ok: true,
            totalBytes: offset,
            totalSize: totalSize || offset,
            swActive: swDiag.active,
            swInfo: swDiag.info,
          },
          '*'
        );
        return;
      }

      // 2. HTTP 206 Partial Content: parse Content-Range for TOTAL_SIZE -> parallel range workers when totalSize known!
      const firstCr = parseContentRangeHeader(firstResp.headers.get('content-range') || '');
      let totalSize = firstCr && firstCr.total > 0 ? firstCr.total : 0;
      const firstStart = firstCr ? firstCr.start : 0;
      const firstBytes = new Uint8Array(await firstResp.arrayBuffer());

      if (firstBytes.byteLength === 0) {
        throw new Error('Phản hồi HTTP 206 đầu tiên rỗng (0 bytes)');
      }

      await sendRangeChunkAndWaitAck(fetchJobId, ++seq, firstStart, totalSize, firstBytes, signal);
      let nextStart = firstStart + firstBytes.byteLength;

      if (totalSize > nextStart && maxWorkers > 1) {
        // Parallel Range Workers with sliding-window IPC (3-6x faster than sequential!)
        const slices = [];
        for (let pos = nextStart; pos < totalSize; pos += stepSize) {
          slices.push({ start: pos, end: Math.min(pos + stepSize - 1, totalSize - 1) });
        }
        let slicePtr = 0;
        let parallelErr = null;
        let totalReceived = nextStart;
        const workerCount = Math.min(maxWorkers, slices.length);

        const workers = Array.from({ length: workerCount }, async () => {
          while (!parallelErr && !signal.aborted) {
            const idx = slicePtr++;
            if (idx >= slices.length) break;
            const sl = slices[idx];
            try {
              const resp = await fetchRangeChunkWithRetry(url, sl.start, sl.end, signal);
              if (resp.status === 416) continue;
              const cr = parseContentRangeHeader(resp.headers.get('content-range') || '');
              const chunkOffset = cr ? cr.start : sl.start;
              const chunkBytes = new Uint8Array(await resp.arrayBuffer());
              if (chunkBytes.byteLength === 0) continue;
              await sendRangeChunkAndWaitAck(fetchJobId, ++seq, chunkOffset, totalSize, chunkBytes, signal);
              totalReceived += chunkBytes.byteLength;
            } catch (err) {
              if (!parallelErr) parallelErr = err;
              break;
            }
          }
        });
        await Promise.all(workers);
        if (parallelErr) throw parallelErr;
        nextStart = Math.max(nextStart, totalReceived);
      } else {
        while (totalSize > 0 ? nextStart < totalSize : true) {
          if (signal.aborted) throw new Error('Đã hủy tải xuống');
          const nextEnd = totalSize > 0
            ? Math.min(nextStart + stepSize - 1, totalSize - 1)
            : nextStart + stepSize - 1;

          const resp = await fetchRangeChunkWithRetry(url, nextStart, nextEnd, signal);
          if (resp.status === 416) {
            break;
          }

          const cr = parseContentRangeHeader(resp.headers.get('content-range') || '');
          if (cr && cr.total > 0) {
            totalSize = Math.max(totalSize, cr.total);
          }
          const chunkOffset = cr ? cr.start : (resp.status === 200 ? 0 : nextStart);
          const chunkBytes = new Uint8Array(await resp.arrayBuffer());
          if (chunkBytes.byteLength === 0) {
            break;
          }

          await sendRangeChunkAndWaitAck(fetchJobId, ++seq, chunkOffset, totalSize, chunkBytes, signal);
          nextStart = chunkOffset + chunkBytes.byteLength;

          if (resp.status === 200) {
            break;
          }
        }
      }

      window.postMessage(
        {
          __smarthoverRangeDone: true,
          fetchJobId,
          ok: true,
          totalBytes: nextStart,
          totalSize: totalSize || nextStart,
          swActive: swDiag.active,
          swInfo: swDiag.info,
        },
        '*'
      );
    } catch (err) {
      const httpStatus = (err && err.httpStatus) || 0;
      const rawErr = signal.aborted
        ? 'Đã hủy tải xuống'
        : (err && err.message ? err.message : 'In-Page Range Fetch thất bại');
      const fullErr = signal.aborted ? rawErr : `${rawErr} [${swDiag.info}]`;

      window.postMessage(
        {
          __smarthoverRangeDone: true,
          fetchJobId,
          ok: false,
          aborted: Boolean(signal.aborted),
          httpStatus,
          swActive: swDiag.active,
          swInfo: swDiag.info,
          error: fullErr,
        },
        '*'
      );
    } finally {
      activeRangeFetchControllers.delete(fetchJobId);
    }
  }

  // -------------------------------------------------------------------------
  // 5. In-Page HLS Downloader v3.0.0
  //    (Idle Timeout 25s + Sliding Window 4-in-flight Zero-Copy Transferable
  //     + Adaptive Concurrency 2->1 + Failed-Segment Rescue Pass)
  // -------------------------------------------------------------------------

  const INPAGE_HLS_START_CONCURRENCY = 2; // Start gently at 2 workers, scale up to 6-10 on smooth streams!
  const INPAGE_HLS_MIN_CONCURRENCY = 1;
  const INPAGE_HLS_MAX_CONCURRENCY = 6;
  const INPAGE_HLS_DEGRADED_SPACING_MS = 250;
  const INPAGE_HLS_MAX_RETRIES = 3;
  const INPAGE_IDLE_TIMEOUT_MS = 25000; // 25s inactivity timeout (reset on every progress byte!)
  const SLIDING_WINDOW_MAX_INFLIGHT = 10; // Up to 10 segments in-flight over Persistent Port
  const SLIDING_ACK_TIMEOUT_MS = 60000; // 60s window ACK timeout (reset on any job ACK!)
  const RESCUE_BACKOFF_MS = [1500, 3000, 5000];

  /** @type {Map<string, AbortController>} */
  const activeHlsFetchControllers = new Map();
  /** @type {Map<string, { hlsJobId: string, resolve: Function, reject: Function, resetTimer: Function, timer: number }>} */
  const pendingHlsAcks = new Map();

  function toTransferableBuffer(data) {
    if (data instanceof ArrayBuffer) return data;
    if (ArrayBuffer.isView(data)) {
      if (data.byteOffset === 0 && data.byteLength === data.buffer.byteLength) {
        return data.buffer;
      }
      return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
    }
    return new ArrayBuffer(0);
  }

  function emitInPageHlsProgress(hlsJobId, payload) {
    try {
      window.postMessage(
        {
          __smarthoverHlsProgress: true,
          hlsJobId,
          ...payload,
        },
        '*'
      );
    } catch (_) {}
  }

  function resetAllJobAckTimers(hlsJobId) {
    for (const entry of pendingHlsAcks.values()) {
      if (entry && entry.hlsJobId === hlsJobId && typeof entry.resetTimer === 'function') {
        entry.resetTimer();
      }
    }
  }

  function parseHlsAttrsInPage(attrStr) {
    const attrs = {};
    const regex = /([A-Z0-9-]+)=("([^"]*)"|([^,]*))/gi;
    let match;
    while ((match = regex.exec(attrStr)) !== null) {
      attrs[match[1].toUpperCase()] = match[3] !== undefined ? match[3] : match[4];
    }
    return attrs;
  }

  function parseMasterM3u8InPage(text, baseUrl) {
    const lines = text.split(/\r?\n/);
    const variants = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line.startsWith('#EXT-X-STREAM-INF:')) continue;
      const attrs = parseHlsAttrsInPage(line.slice('#EXT-X-STREAM-INF:'.length));
      const bandwidth = parseInt(attrs['BANDWIDTH'] || attrs['AVERAGE-BANDWIDTH'] || '0', 10) || 0;
      let width = 0;
      let height = 0;
      if (attrs['RESOLUTION']) {
        const m = attrs['RESOLUTION'].match(/(\d+)x(\d+)/i);
        if (m) {
          width = parseInt(m[1], 10);
          height = parseInt(m[2], 10);
        }
      }
      let uri = '';
      for (let j = i + 1; j < lines.length; j++) {
        const next = lines[j].trim();
        if (!next || next.startsWith('#')) continue;
        uri = next;
        i = j;
        break;
      }
      if (uri) {
        try {
          variants.push({
            url: new URL(uri, baseUrl).href,
            bandwidth,
            width,
            height,
            pixels: width * height,
          });
        } catch (_) {}
      }
    }
    variants.sort((a, b) => (b.pixels - a.pixels) || (b.bandwidth - a.bandwidth));
    return variants;
  }

  function parseMediaM3u8InPage(text, baseUrl) {
    const lines = text.split(/\r?\n/);
    let mediaSequence = 0;
    let initMapUrl = '';
    let currentKey = null;
    const segments = [];

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;

      if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
        const seq = parseInt(line.slice('#EXT-X-MEDIA-SEQUENCE:'.length).trim(), 10);
        if (!Number.isNaN(seq)) mediaSequence = seq;
      } else if (line.startsWith('#EXT-X-MAP:')) {
        const attrs = parseHlsAttrsInPage(line.slice('#EXT-X-MAP:'.length));
        if (attrs['URI']) {
          try {
            initMapUrl = new URL(attrs['URI'], baseUrl).href;
          } catch (_) {}
        }
      } else if (line.startsWith('#EXT-X-KEY:')) {
        const attrs = parseHlsAttrsInPage(line.slice('#EXT-X-KEY:'.length));
        const method = (attrs['METHOD'] || 'NONE').toUpperCase();
        const keyFormat = (attrs['KEYFORMAT'] || '').toLowerCase();
        const isDrmKeyFormat =
          keyFormat.includes('widevine') ||
          keyFormat.includes('playready') ||
          keyFormat.includes('fairplay') ||
          keyFormat.includes('edef8ba9-79d6-4ace-a3c8-27dcd51d21ed');

        if (method === 'NONE') {
          currentKey = null;
        } else if (method === 'AES-128' && attrs['URI'] && !isDrmKeyFormat) {
          try {
            currentKey = {
              method,
              uri: new URL(attrs['URI'], baseUrl).href,
              ivHex: attrs['IV'] || '',
            };
          } catch (_) {
            currentKey = null;
          }
        } else {
          currentKey = { method: isDrmKeyFormat ? 'DRM' : method, unsupported: true };
        }
      } else if (!line.startsWith('#')) {
        try {
          segments.push({
            url: new URL(line, baseUrl).href,
            sequence: mediaSequence + segments.length,
            key: currentKey ? { ...currentKey } : null,
          });
        } catch (_) {}
      }
    }

    return { initMapUrl, segments };
  }

  function buildAesIvInPage(ivHex, sequenceNumber) {
    const iv = new Uint8Array(16);
    if (ivHex) {
      const clean = ivHex.replace(/^0x/i, '').padStart(32, '0');
      for (let i = 0; i < 16; i++) {
        iv[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16) || 0;
      }
    } else {
      let seq = sequenceNumber;
      for (let i = 15; i >= 0 && seq > 0; i--) {
        iv[i] = seq & 0xff;
        seq = Math.floor(seq / 256);
      }
    }
    return iv;
  }

  // Native GET inside page context with 25s IDLE TIMEOUT (reset on xhr.onprogress bytes!)
  // Mirrors hls.js XHR: withCredentials=false default, replays captured custom headers, NO Range header
  function inPageXhrGet(url, responseType, signal, playerProfile = null, opts = {}) {
    const idleTimeoutMs = Math.max(50, Number(opts.idleTimeoutMs) || INPAGE_IDLE_TIMEOUT_MS);
    const onProgressBytes = typeof opts.onProgressBytes === 'function' ? opts.onProgressBytes : null;

    return new Promise((resolve, reject) => {
      if (signal && signal.aborted) {
        reject(new Error('Đã hủy tải xuống'));
        return;
      }
      const xhr = new window.XMLHttpRequest();
      const openFn = __nativeXhrOpen || XMLHttpRequest.prototype.open;
      const setHeaderFn = __nativeXhrSetRequestHeader || XMLHttpRequest.prototype.setRequestHeader;
      const sendFn = __nativeXhrSend || XMLHttpRequest.prototype.send;

      let settled = false;
      let idleTimer = null;
      let lastLoaded = 0;

      const cleanup = () => {
        if (idleTimer) {
          clearTimeout(idleTimer);
          idleTimer = null;
        }
        if (signal) signal.removeEventListener('abort', onAbort);
      };

      const fail = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      const succeed = (val) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(val);
      };

      const armIdleTimer = () => {
        if (settled) return;
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          try { xhr.abort(); } catch (_) {}
          const err = new Error(`Đường truyền đứng im 0 byte quá ${Math.round(idleTimeoutMs / 1000)}s (${url.slice(0, 100)})`);
          err.isTimeout = true;
          err.isIdleTimeout = true;
          fail(err);
        }, idleTimeoutMs);
      };

      const onAbort = () => {
        try { xhr.abort(); } catch (_) {}
        fail(new Error('Đã hủy tải xuống'));
      };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });

      try {
        openFn.call(xhr, 'GET', url, true);
        xhr.responseType = responseType === 'arraybuffer' ? 'arraybuffer' : 'text';
        // Mirror hls.js exactly: withCredentials = false by default; ONLY true if player's original request set withCredentials = true!
        xhr.withCredentials = Boolean(playerProfile && playerProfile.withCredentials === true);
        // Disable hard wall-clock xhr.timeout — rely strictly on Idle Timeout reset by onprogress!
        xhr.timeout = 0;

        if (playerProfile && playerProfile.headers && typeof setHeaderFn === 'function') {
          for (const [hName, hVal] of Object.entries(playerProfile.headers)) {
            try {
              setHeaderFn.call(xhr, hName, hVal);
            } catch (_) {
              // Skip any header forbidden by XHR spec
            }
          }
        }

        xhr.onreadystatechange = () => {
          if (xhr.readyState === 2 || xhr.readyState === 3) {
            armIdleTimer();
          }
        };

        xhr.onprogress = (ev) => {
          const loaded = ev && typeof ev.loaded === 'number' ? ev.loaded : 0;
          const delta = loaded > lastLoaded ? loaded - lastLoaded : 0;
          if (delta > 0 || loaded === 0) {
            if (loaded > lastLoaded) lastLoaded = loaded;
            armIdleTimer();
            if (delta > 0 && onProgressBytes) {
              try { onProgressBytes(delta); } catch (_) {}
            }
          }
        };

        xhr.onload = () => {
          if (xhr.status >= 200 && xhr.status < 300) {
            const data = responseType === 'arraybuffer' ? xhr.response : xhr.responseText;
            const finalLen =
              data instanceof ArrayBuffer
                ? data.byteLength
                : (typeof data === 'string' ? data.length : 0);
            if (finalLen > lastLoaded && onProgressBytes) {
              try { onProgressBytes(finalLen - lastLoaded); } catch (_) {}
            }
            succeed({
              status: xhr.status,
              url: xhr.responseURL || url,
              data,
            });
          } else {
            const err = new Error(`HTTP ${xhr.status}${xhr.statusText ? ` ${xhr.statusText}` : ''}`);
            err.httpStatus = xhr.status;
            fail(err);
          }
        };
        xhr.onerror = () => {
          const err = new Error(`NetworkError/CORS XHR (${url.slice(0, 100)})`);
          err.isNetworkOrCors = true;
          fail(err);
        };
        xhr.ontimeout = () => {
          const err = new Error(`Đường truyền đứng im quá ${Math.round(idleTimeoutMs / 1000)}s XHR (${url.slice(0, 100)})`);
          err.isTimeout = true;
          err.isIdleTimeout = true;
          fail(err);
        };

        armIdleTimer();
        sendFn.call(xhr);
      } catch (err) {
        fail(err);
      }
    });
  }

  async function fetchBodyWithIdleTimeout(fetchFn, url, fetchOpts, responseType, signal, opts = {}) {
    const idleTimeoutMs = Math.max(50, Number(opts.idleTimeoutMs) || INPAGE_IDLE_TIMEOUT_MS);
    const onProgressBytes = typeof opts.onProgressBytes === 'function' ? opts.onProgressBytes : null;
    const ctrl = new AbortController();
    let timedOut = false;
    let idleTimer = null;

    const arm = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        timedOut = true;
        try { ctrl.abort(); } catch (_) {}
      }, idleTimeoutMs);
    };

    const onParentAbort = () => {
      try { ctrl.abort(); } catch (_) {}
    };
    if (signal) {
      if (signal.aborted) throw new Error('Đã hủy tải xuống');
      signal.addEventListener('abort', onParentAbort, { once: true });
    }

    try {
      arm();
      const resp = await fetchFn(url, { ...fetchOpts, signal: ctrl.signal });
      arm();
      if (!resp.ok) {
        const fErr = new Error(`HTTP ${resp.status}${resp.statusText ? ` ${resp.statusText}` : ''}`);
        fErr.httpStatus = resp.status;
        throw fErr;
      }

      if (resp.body && typeof resp.body.getReader === 'function') {
        const reader = resp.body.getReader();
        const chunks = [];
        let totalBytes = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            arm();
            chunks.push(value);
            totalBytes += value.byteLength;
            if (onProgressBytes) {
              try { onProgressBytes(value.byteLength); } catch (_) {}
            }
          }
        }
        const merged = new Uint8Array(totalBytes);
        let offset = 0;
        for (const c of chunks) {
          merged.set(c, offset);
          offset += c.byteLength;
        }
        const data =
          responseType === 'arraybuffer'
            ? merged.buffer
            : new TextDecoder('utf-8', { fatal: false }).decode(merged);
        return { status: resp.status, url: resp.url || url, data };
      }

      const data = responseType === 'arraybuffer' ? await resp.arrayBuffer() : await resp.text();
      return { status: resp.status, url: resp.url || url, data };
    } catch (err) {
      if (timedOut) {
        const tErr = new Error(`Đường truyền đứng im 0 byte quá ${Math.round(idleTimeoutMs / 1000)}s (${url.slice(0, 100)})`);
        tErr.isTimeout = true;
        tErr.isIdleTimeout = true;
        throw tErr;
      }
      throw err;
    } finally {
      if (idleTimer) clearTimeout(idleTimer);
      if (signal) signal.removeEventListener('abort', onParentAbort);
    }
  }

  async function inPageSwGetWithRetry(url, responseType, signal, streamBaseUrl = '', opts = {}) {
    let lastErr = null;
    let isCrossOrigin = false;
    try {
      isCrossOrigin = new URL(url, location.href).origin !== location.origin;
    } catch (_) {}

    const playerProfile = lookupPlayerRequestProfile(url, streamBaseUrl);
    const replayHeaders = playerProfile && playerProfile.headers ? playerProfile.headers : {};
    const hasReplayHeaders = Object.keys(replayHeaders).length > 0;
    const maxRetries = typeof opts.maxRetries === 'number' ? opts.maxRetries : INPAGE_HLS_MAX_RETRIES;
    const backoffList = Array.isArray(opts.backoffMs) ? opts.backoffMs : RETRY_BACKOFF_MS;
    const onRetry = typeof opts.onRetry === 'function' ? opts.onRetry : null;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (signal && signal.aborted) throw new Error('Đã hủy tải xuống');
      try {
        // Primary: native XMLHttpRequest mirroring hls.js (Idle Timeout 25s, withCredentials=false default, exact custom headers)
        return await inPageXhrGet(url, responseType, signal, playerProfile, opts);
      } catch (xhrErr) {
        lastErr = xhrErr;
        if (signal && signal.aborted) throw xhrErr;

        // Fast-fail on 401/403 so caller can decide between rescue token refresh or Tier-2 cascade
        if (xhrErr && (xhrErr.httpStatus === 401 || xhrErr.httpStatus === 403)) {
          throw xhrErr;
        }

        // Fallback on same attempt: native fetch() with Idle Timeout 25s
        if (__nativeFetch) {
          try {
            const fetchOpts = {
              method: 'GET',
              credentials: playerProfile && playerProfile.withCredentials === true ? 'include' : 'same-origin',
              cache: 'no-store',
            };
            if (hasReplayHeaders) {
              fetchOpts.headers = { ...replayHeaders };
            }
            return await fetchBodyWithIdleTimeout(__nativeFetch, url, fetchOpts, responseType, signal, opts);
          } catch (fetchErr) {
            if (signal && signal.aborted) throw fetchErr;
            lastErr = fetchErr;
            if (fetchErr && (fetchErr.httpStatus === 401 || fetchErr.httpStatus === 403)) throw fetchErr;
            if (isCrossOrigin && !fetchErr.isTimeout && (xhrErr && xhrErr.isNetworkOrCors)) {
              const corsErr = new Error(`CORS/NetworkError: ${fetchErr.message || xhrErr.message}`);
              corsErr.isCors = true;
              throw corsErr;
            }
          }
        }
        if (attempt < maxRetries) {
          if (onRetry) {
            try { onRetry(attempt + 1, lastErr); } catch (_) {}
          }
          const delayMs = backoffList[attempt] !== undefined ? backoffList[attempt] : (backoffList[backoffList.length - 1] || 2000);
          await new Promise((r) => setTimeout(r, delayMs));
        }
      }
    }
    throw lastErr || new Error(`Không thể tải ${url.slice(0, 100)}`);
  }

  function sendHlsSegmentOnce(hlsJobId, seq, index, isInit, totalSegments, bytes, signal) {
    return new Promise((resolve, reject) => {
      if (signal && signal.aborted) {
        reject(new Error('Đã hủy tải xuống'));
        return;
      }
      const ackKey = `${hlsJobId}:${seq}`;
      let settled = false;
      let timer = null;

      const armAckTimer = () => {
        if (settled) return;
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          pendingHlsAcks.delete(ackKey);
          if (signal) signal.removeEventListener('abort', onAbort);
          const err = new Error('Hết thời gian chờ ACK (60s) trên Persistent Port khi gửi phân đoạn HLS');
          err.isAckTimeout = true;
          reject(err);
        }, SLIDING_ACK_TIMEOUT_MS);
      };

      const onAbort = () => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        pendingHlsAcks.delete(ackKey);
        reject(new Error('Đã hủy tải xuống'));
      };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });

      pendingHlsAcks.set(ackKey, {
        hlsJobId,
        resetTimer: armAckTimer,
        resolve: (ack) => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          if (signal) signal.removeEventListener('abort', onAbort);
          if (!ack || !ack.ok) {
            const err = new Error((ack && ack.error) || 'Lỗi ACK ghi phân đoạn HLS');
            err.aborted = Boolean(ack && ack.aborted);
            reject(err);
          } else {
            resolve(ack);
          }
        },
        reject: (err) => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          if (signal) signal.removeEventListener('abort', onAbort);
          reject(err);
        },
        timer,
      });

      try {
        // Zero-Copy Transferable ArrayBuffer (transfers ownership directly to content.js without cloning!)
        const transferBuf = toTransferableBuffer(bytes);
        armAckTimer();
        window.postMessage(
          {
            __smarthoverHlsSeg: true,
            hlsJobId,
            seq,
            index,
            isInit: Boolean(isInit),
            totalSegments,
            buffer: transferBuf,
          },
          '*',
          [transferBuf]
        );
      } catch (err) {
        if (!settled) {
          settled = true;
          if (timer) clearTimeout(timer);
          if (signal) signal.removeEventListener('abort', onAbort);
          pendingHlsAcks.delete(ackKey);
          reject(err);
        }
      }
    });
  }

  function createSlidingWindowHlsSender(hlsJobId, signal, maxInFlight = SLIDING_WINDOW_MAX_INFLIGHT) {
    let seqCounter = 0;
    const inFlight = new Set();
    const slotWaiters = [];
    let fatalError = null;

    const releaseSlot = () => {
      while (inFlight.size < maxInFlight && slotWaiters.length > 0) {
        const wake = slotWaiters.shift();
        wake();
      }
    };

    const waitForSlot = async () => {
      while (inFlight.size >= maxInFlight) {
        if (fatalError) throw fatalError;
        if (signal && signal.aborted) throw new Error('Đã hủy tải xuống');
        await new Promise((r) => slotWaiters.push(r));
      }
      if (fatalError) throw fatalError;
      if (signal && signal.aborted) throw new Error('Đã hủy tải xuống');
    };

    return {
      async enqueue(index, isInit, totalSegments, bytes) {
        await waitForSlot();
        const seq = ++seqCounter;
        const p = sendHlsSegmentOnce(hlsJobId, seq, index, isInit, totalSegments, bytes, signal)
          .catch((err) => {
            if (!fatalError) fatalError = err;
          })
          .finally(() => {
            inFlight.delete(p);
            releaseSlot();
          });
        inFlight.add(p);
      },
      async drain() {
        while (inFlight.size > 0) {
          await Promise.allSettled(Array.from(inFlight));
        }
        if (fatalError) throw fatalError;
      },
      getInFlightCount() {
        return inFlight.size;
      },
    };
  }

  function findCachedHlsPlaylist(m3u8Url) {
    const normKey = normalizeManifestKey(m3u8Url);
    const exact = capturedHlsManifests.get(normKey);
    if (exact && exact.text) return exact;

    // 2. Match same-origin pathname ignoring transient query params
    try {
      const targetU = new URL(m3u8Url, location.href);
      let pathMatch = null;
      for (const entry of capturedHlsManifests.values()) {
        if (!entry || !entry.text) continue;
        try {
          const eu = new URL(entry.url, location.href);
          if (eu.origin === targetU.origin && eu.pathname === targetU.pathname) {
            if (!pathMatch || (entry.timestamp || 0) > (pathMatch.timestamp || 0)) {
              pathMatch = entry;
            }
          }
        } catch (_) {}
      }
      if (pathMatch) return pathMatch;

      // 3. Match same /__idquiz_video/<hash>/ stream prefix (prefer media playlist over master)
      const idqMatch = targetU.pathname.match(/^(\/__idquiz_video\/[^/]+\/)/i);
      if (idqMatch) {
        const hashPrefix = `${targetU.origin}${idqMatch[1]}`;
        let bestHashEntry = null;
        for (const entry of capturedHlsManifests.values()) {
          if (!entry || !entry.text || !entry.url.startsWith(hashPrefix)) continue;
          const isMedia = !entry.text.includes('#EXT-X-STREAM-INF');
          const bestIsMedia = bestHashEntry ? !bestHashEntry.text.includes('#EXT-X-STREAM-INF') : false;
          if (!bestHashEntry || (isMedia && !bestIsMedia) || (isMedia === bestIsMedia && (entry.timestamp || 0) > (bestHashEntry.timestamp || 0))) {
            bestHashEntry = entry;
          }
        }
        if (bestHashEntry) return bestHashEntry;
      }
    } catch (_) {}

    // 4. Check if m3u8Url is a prefix (e.g. /__idquiz_video/<hash>) of a cached index.m3u8
    const normPrefix = normKey.replace(/\/+$/, '');
    for (const entry of capturedHlsManifests.values()) {
      if (entry && entry.text && entry.url.startsWith(normPrefix)) {
        return entry;
      }
    }
    // 5. Last fallback: most recently captured #EXTM3U on this page if caller passed page/directory URL
    if (!/\.m3u8(?:$|[?#&])/i.test(m3u8Url) && capturedHlsManifests.size > 0) {
      let latest = null;
      for (const entry of capturedHlsManifests.values()) {
        if (!latest || entry.timestamp > latest.timestamp) latest = entry;
      }
      if (latest) return latest;
    }
    return null;
  }

  async function runInPageHlsDownload({ hlsJobId, m3u8Url, idleTimeoutMs, rescueBackoffMs, retryBackoffMs, spacingMs, startConcurrency, maxConcurrency, slidingWindow }) {
    const controller = new AbortController();
    const signal = controller.signal;
    activeHlsFetchControllers.set(hlsJobId, controller);

    const swDiag = getServiceWorkerDiagnostics();
    const effectiveIdleMs = Math.max(50, Number(idleTimeoutMs) || INPAGE_IDLE_TIMEOUT_MS);
    const effectiveRescueBackoff = Array.isArray(rescueBackoffMs) && rescueBackoffMs.length > 0 ? rescueBackoffMs : RESCUE_BACKOFF_MS;
    const effectiveRetryBackoff = Array.isArray(retryBackoffMs) && retryBackoffMs.length > 0 ? retryBackoffMs : RETRY_BACKOFF_MS;
    const degradedSpacingMs = typeof spacingMs === 'number' ? Math.max(0, spacingMs) : INPAGE_HLS_DEGRADED_SPACING_MS;
    const effectiveStartConc = Math.min(24, Math.max(INPAGE_HLS_MIN_CONCURRENCY, parseInt(startConcurrency, 10) || INPAGE_HLS_START_CONCURRENCY));
    const effectiveMaxConc = Math.min(24, Math.max(effectiveStartConc, parseInt(maxConcurrency, 10) || INPAGE_HLS_MAX_CONCURRENCY));
    const effectiveWindow = Math.min(32, Math.max(4, parseInt(slidingWindow, 10) || SLIDING_WINDOW_MAX_INFLIGHT));

    let usedManifestCache = false;
    let lastHeartbeatTs = 0;
    const emitHeartbeat = (extra = {}) => {
      const now = Date.now();
      if (extra.force || now - lastHeartbeatTs >= 1200) {
        lastHeartbeatTs = now;
        emitInPageHlsProgress(hlsJobId, extra);
      }
    };

    const reqOpts = {
      idleTimeoutMs: effectiveIdleMs,
      backoffMs: effectiveRetryBackoff,
      onProgressBytes: (delta) => emitHeartbeat({ bytesDelta: delta }),
      onRetry: (attempt) => emitHeartbeat({ force: true, retrying: true, attempt }),
    };

    try {
      // 1. ALWAYS prefer in-memory captured #EXTM3U first (avoids re-requesting index.m3u8 if server/SW limits manifest fetches)
      let playlistUrl = resolvePageHttpUrl(m3u8Url) || m3u8Url;
      let playlistText = '';

      const cached = findCachedHlsPlaylist(playlistUrl);
      if (cached && cached.text) {
        playlistUrl = cached.url;
        playlistText = cached.text;
        usedManifestCache = true;
      } else {
        const res = await inPageSwGetWithRetry(playlistUrl, 'text', signal, playlistUrl, reqOpts);
        playlistUrl = resolvePageHttpUrl(res.url) || playlistUrl;
        playlistText = String(res.data || '');
      }

      if (!playlistText.trimStart().startsWith('#EXTM3U')) {
        throw new Error(`Nội dung tải từ ${playlistUrl.slice(0, 90)} không phải playlist #EXTM3U hợp lệ`);
      }

      // 2. If Master Playlist -> select highest RESOLUTION / BANDWIDTH variant and prefer memory cache before network
      if (playlistText.includes('#EXT-X-STREAM-INF')) {
        const variants = parseMasterM3u8InPage(playlistText, playlistUrl);
        if (variants.length === 0) {
          throw new Error('Không tìm thấy biến thể video hợp lệ trong Master Playlist (.m3u8)');
        }
        const bestVariant = variants[0];
        playlistUrl = bestVariant.url;
        const cachedVariant = findCachedHlsPlaylist(playlistUrl);
        if (cachedVariant && cachedVariant.text && !cachedVariant.text.includes('#EXT-X-STREAM-INF')) {
          playlistText = cachedVariant.text;
          usedManifestCache = true;
        } else {
          const mediaRes = await inPageSwGetWithRetry(playlistUrl, 'text', signal, playlistUrl, reqOpts);
          playlistUrl = resolvePageHttpUrl(mediaRes.url) || playlistUrl;
          playlistText = String(mediaRes.data || '');
        }
      }

      let { initMapUrl, segments } = parseMediaM3u8InPage(playlistText, playlistUrl);
      if (segments.length === 0) {
        throw new Error('Playlist .m3u8 không chứa phân đoạn video (.ts/.m4s) nào');
      }

      const drmSeg = segments.find((s) => s.key && s.key.unsupported);
      if (drmSeg) {
        throw new Error(`Video được mã hóa DRM (${drmSeg.key.method}) — không thể tải trực tiếp`);
      }

      const sender = createSlidingWindowHlsSender(hlsJobId, signal, effectiveWindow);

      // 3. Upload #EXT-X-MAP init segment first if fMP4
      if (initMapUrl) {
        const initRes = await inPageSwGetWithRetry(initMapUrl, 'arraybuffer', signal, playlistUrl, reqOpts);
        const initBytes = new Uint8Array(initRes.data);
        await sender.enqueue(0, true, segments.length, initBytes);
      }

      // 4. Adaptive Concurrency (Start 2 -> degrade to 1 + 300ms spacing on timeout/5xx/network error)
      //    + Sliding Window IPC (max 4 in-flight) + Failed-Segment Rescue Pass!
      const keyCache = new Map();
      const getAesKey = async (keyUri) => {
        if (keyCache.has(keyUri)) return keyCache.get(keyUri);
        const p = (async () => {
          const kRes = await inPageSwGetWithRetry(keyUri, 'arraybuffer', signal, playlistUrl, reqOpts);
          return await crypto.subtle.importKey('raw', kRes.data, { name: 'AES-CBC' }, false, ['decrypt']);
        })();
        keyCache.set(keyUri, p);
        return p;
      };

      const fetchAndDecryptSegment = async (seg, idx, customOpts) => {
        const segRes = await inPageSwGetWithRetry(seg.url, 'arraybuffer', signal, playlistUrl, customOpts);
        let rawBuf = segRes.data;
        if (!rawBuf || rawBuf.byteLength === 0) {
          throw new Error(`Phân đoạn #${idx} rỗng (0 bytes)`);
        }
        if (seg.key && seg.key.method === 'AES-128' && seg.key.uri) {
          emitHeartbeat({ decrypting: true });
          const cryptoKey = await getAesKey(seg.key.uri);
          const iv = buildAesIvInPage(seg.key.ivHex, seg.sequence);
          const decrypted = await crypto.subtle.decrypt({ name: 'AES-CBC', iv }, cryptoKey, rawBuf);
          rawBuf = null;
          return new Uint8Array(decrypted);
        }
        const out = new Uint8Array(rawBuf);
        rawBuf = null;
        return out;
      };

      let nextIdx = 0;
      let completedCount = 0;
      let currentConcurrency = Math.min(effectiveStartConc, segments.length);
      let currentSpacingMs = 0;
      let consecutiveSuccesses = 0;
      let earlyAuthFails = 0;
      let fastFailErr = null;
      const concurrencyHistory = [currentConcurrency];
      const failedItems = [];

      const onAdaptiveError = (err) => {
        consecutiveSuccesses = 0;
        const isThrottleOrTransient = Boolean(
          err &&
            (err.isTimeout ||
              err.isIdleTimeout ||
              err.isNetworkOrCors ||
              (err.httpStatus && err.httpStatus >= 500) ||
              err.httpStatus === 429)
        );
        if (isThrottleOrTransient && currentConcurrency > INPAGE_HLS_MIN_CONCURRENCY) {
          currentConcurrency = Math.max(INPAGE_HLS_MIN_CONCURRENCY, Math.floor(currentConcurrency / 2));
          // Only inject spacing sleep when throttled all the way down to minimum concurrency
          currentSpacingMs = currentConcurrency <= INPAGE_HLS_MIN_CONCURRENCY ? degradedSpacingMs : 0;
          concurrencyHistory.push(currentConcurrency);
          emitHeartbeat({ force: true, concurrency: currentConcurrency });
        }
      };

      const onAdaptiveSuccess = () => {
        consecutiveSuccesses++;
        const cap = Math.min(effectiveMaxConc, segments.length);
        if (consecutiveSuccesses >= 2 && currentConcurrency < cap) {
          currentConcurrency = Math.min(cap, currentConcurrency + 4);
          currentSpacingMs = 0;
          consecutiveSuccesses = 0;
          concurrencyHistory.push(currentConcurrency);
        }
      };

      // Dynamic Adaptive Coordinator (allows live concurrency shrink from 2 -> 1 without stalling!)
      await new Promise((resolvePool, rejectPool) => {
        let activeCount = 0;
        let finished = false;

        const maybeFinish = () => {
          if (finished) return;
          if (fastFailErr) {
            finished = true;
            rejectPool(fastFailErr);
            return;
          }
          if (nextIdx >= segments.length && activeCount === 0) {
            finished = true;
            resolvePool();
          }
        };

        const pump = () => {
          if (finished) return;
          if (signal.aborted) {
            finished = true;
            rejectPool(new Error('Đã hủy tải xuống'));
            return;
          }
          while (activeCount < currentConcurrency && nextIdx < segments.length && !fastFailErr) {
            const idx = nextIdx++;
            activeCount++;
            (async () => {
              try {
                if (currentSpacingMs > 0) {
                  await new Promise((r) => setTimeout(r, currentSpacingMs));
                }
                if (signal.aborted || fastFailErr) return;
                const seg = segments[idx];
                const outBytes = await fetchAndDecryptSegment(seg, idx, reqOpts);
                await sender.enqueue(idx, false, segments.length, outBytes);
                completedCount++;
                onAdaptiveSuccess();
              } catch (segErr) {
                if (signal.aborted) {
                  fastFailErr = segErr;
                  return;
                }
                onAdaptiveError(segErr);
                const status = (segErr && segErr.httpStatus) || 0;
                const isHardBlock = Boolean(status === 403 || status === 401 || (segErr && segErr.isCors));
                // Fast-fail ONLY if 0 segments have succeeded and initial segments are immediately 403/401/CORS
                // so Tier 1 cascades promptly to Tier 2 instead of wasting time on 300 blocked segments.
                if (completedCount === 0 && isHardBlock) {
                  earlyAuthFails++;
                  if (earlyAuthFails >= Math.min(3, segments.length)) {
                    fastFailErr = segErr;
                    return;
                  }
                }
                failedItems.push({
                  index: idx,
                  seg: segments[idx],
                  httpStatus: status,
                  lastErr: (segErr && segErr.message) || `Lỗi phân đoạn #${idx}`,
                });
              } finally {
                activeCount--;
                maybeFinish();
                if (!finished) pump();
              }
            })();
          }
          maybeFinish();
        };

        pump();
      });

      // 5. Failed-Segment Rescue Pass (sequential 1 worker, 2s -> 4s -> 6s backoff, token refresh on 403/401!)
      let rescuedCount = 0;
      const stillFailed = [];

      if (failedItems.length > 0) {
        if (signal.aborted) throw new Error('Đã hủy tải xuống');
        failedItems.sort((a, b) => a.index - b.index);

        emitHeartbeat({
          force: true,
          state: 'rescuing',
          rescueCount: failedItems.length,
          statusText: `Cứu ${failedItems.length} mảnh...`,
        });

        // If any failed segment hit 403/401, check for a newer captured manifest on the page to refresh segment URLs!
        const hasAuthFailure = failedItems.some((f) => f.httpStatus === 403 || f.httpStatus === 401);
        if (hasAuthFailure) {
          try {
            let refreshedText = '';
            const latestCached = findCachedHlsPlaylist(playlistUrl);
            if (latestCached && latestCached.text && latestCached.text !== playlistText) {
              playlistUrl = latestCached.url;
              refreshedText = latestCached.text;
            } else {
              const freshRes = await inPageSwGetWithRetry(playlistUrl, 'text', signal, playlistUrl, {
                ...reqOpts,
                maxRetries: 1,
              });
              if (freshRes && freshRes.data && String(freshRes.data).trimStart().startsWith('#EXTM3U')) {
                playlistUrl = resolvePageHttpUrl(freshRes.url) || playlistUrl;
                refreshedText = String(freshRes.data);
              }
            }
            if (refreshedText) {
              const parsedFresh = parseMediaM3u8InPage(refreshedText, playlistUrl);
              if (parsedFresh.segments.length >= segments.length) {
                segments = parsedFresh.segments;
                for (const item of failedItems) {
                  if (segments[item.index]) {
                    item.seg = segments[item.index];
                  }
                }
              }
            }
          } catch (_) {
            // Keep existing segment URLs if refresh fails
          }
        }

        let remainingRescue = failedItems.length;
        for (const item of failedItems) {
          if (signal.aborted) throw new Error('Đã hủy tải xuống');
          emitHeartbeat({
            force: true,
            state: 'rescuing',
            rescueCount: remainingRescue,
            statusText: `Cứu ${remainingRescue} mảnh...`,
          });

          let rescued = false;
          let finalSegErr = item.lastErr;
          for (let rAttempt = 0; rAttempt < effectiveRescueBackoff.length; rAttempt++) {
            if (signal.aborted) throw new Error('Đã hủy tải xuống');
            const waitMs = effectiveRescueBackoff[rAttempt];
            if (waitMs > 0) {
              await new Promise((r) => setTimeout(r, waitMs));
            }
            if (signal.aborted) throw new Error('Đã hủy tải xuống');
            try {
              const outBytes = await fetchAndDecryptSegment(item.seg, item.index, {
                ...reqOpts,
                maxRetries: 0,
              });
              await sender.enqueue(item.index, false, segments.length, outBytes);
              completedCount++;
              rescuedCount++;
              rescued = true;
              break;
            } catch (rErr) {
              finalSegErr = (rErr && rErr.message) || finalSegErr;
              emitHeartbeat({ force: true, state: 'rescuing', rescueCount: remainingRescue });
            }
          }
          remainingRescue--;
          if (!rescued) {
            stillFailed.push({ index: item.index, lastErr: finalSegErr });
          }
        }
      }

      // Wait for all in-flight sliding-window segments to be ACKed before sending DONE!
      await sender.drain();

      if (stillFailed.length > 0) {
        const missingErr = new Error(
          `Thiếu ${stillFailed.length}/${segments.length} mảnh sau vòng cứu hộ (${stillFailed[0].lastErr})`
        );
        missingErr.missingSegments = stillFailed.length;
        throw missingErr;
      }

      const profileSummary = lookupPlayerRequestProfile(playlistUrl, m3u8Url);
      const diagDetail = `${swDiag.info}; manifest=${usedManifestCache ? 'memory-cache' : 'network'}; withCreds=${Boolean(profileSummary.withCredentials)}; customHdrs=${Object.keys(profileSummary.headers || {}).length}; conc=${concurrencyHistory.join('->')}; rescued=${rescuedCount}`;

      window.postMessage(
        {
          __smarthoverHlsDone: true,
          hlsJobId,
          ok: true,
          completedCount,
          totalSegments: segments.length,
          rescuedCount,
          concurrencyHistory,
          swActive: swDiag.active,
          swInfo: diagDetail,
        },
        '*'
      );
    } catch (err) {
      const httpStatus = (err && err.httpStatus) || 0;
      const profileSummary = lookupPlayerRequestProfile(m3u8Url, m3u8Url);
      const diagDetail = `${swDiag.info}; manifest=${usedManifestCache ? 'memory-cache' : 'network'}; withCreds=${Boolean(profileSummary.withCredentials)}; customHdrs=${Object.keys(profileSummary.headers || {}).length}`;
      const rawErr = signal.aborted
        ? 'Đã hủy tải xuống'
        : (err && err.message ? err.message : 'In-Page HLS Downloader thất bại');
      const fullErr = signal.aborted ? rawErr : `${rawErr} [${diagDetail}]`;

      window.postMessage(
        {
          __smarthoverHlsDone: true,
          hlsJobId,
          ok: false,
          aborted: Boolean(signal.aborted),
          httpStatus,
          isCors: Boolean(err && (err.isCors || err.isNetworkOrCors || /NetworkError|CORS|Failed to fetch|TypeError/i.test(rawErr))),
          swActive: swDiag.active,
          swInfo: diagDetail,
          error: fullErr,
        },
        '*'
      );
    } finally {
      activeHlsFetchControllers.delete(hlsJobId);
    }
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window || !event.data) return;

    // Handle In-Page HLS segment ACK from content.js -> background.js (resets sliding window timers!)
    if (event.data.__smarthoverHlsAck) {
      resetAllJobAckTimers(event.data.hlsJobId);
      const ackKey = `${event.data.hlsJobId}:${event.data.seq}`;
      const waiter = pendingHlsAcks.get(ackKey);
      if (waiter) {
        pendingHlsAcks.delete(ackKey);
        waiter.resolve(event.data);
      }
      return;
    }

    // Handle In-Page HLS Downloader commands
    if (event.data.__smarthoverHlsFetchCmd) {
      const hCmd = event.data.__smarthoverHlsFetchCmd;
      const hlsJobId = String(event.data.hlsJobId || '');
      if (hCmd === 'START' && hlsJobId && event.data.m3u8Url) {
        runInPageHlsDownload({
          hlsJobId,
          m3u8Url: String(event.data.m3u8Url),
          idleTimeoutMs: event.data.idleTimeoutMs,
          rescueBackoffMs: event.data.rescueBackoffMs,
          retryBackoffMs: event.data.retryBackoffMs,
          spacingMs: event.data.spacingMs,
          startConcurrency: event.data.startConcurrency,
          maxConcurrency: event.data.maxConcurrency,
          slidingWindow: event.data.slidingWindow,
        });
      } else if (hCmd === 'CANCEL' && hlsJobId) {
        const ctrl = activeHlsFetchControllers.get(hlsJobId);
        if (ctrl) {
          try { ctrl.abort(); } catch (_) {}
          activeHlsFetchControllers.delete(hlsJobId);
        }
        // Reject any pending ACKs for this cancelled job immediately
        for (const [k, entry] of pendingHlsAcks.entries()) {
          if (entry && entry.hlsJobId === hlsJobId) {
            pendingHlsAcks.delete(k);
            entry.reject(new Error('Đã hủy tải xuống'));
          }
        }
      }
      return;
    }

    // Handle chunk write ACK from content.js -> background.js
    if (event.data.__smarthoverRangeAck) {
      const ackKey = `${event.data.fetchJobId}:${event.data.seq}`;
      const waiter = pendingRangeAcks.get(ackKey);
      if (waiter) {
        pendingRangeAcks.delete(ackKey);
        waiter.resolve(event.data);
      }
      return;
    }

    // Handle In-Page Sequential Range Fetch commands
    if (event.data.__smarthoverRangeFetchCmd) {
      const rCmd = event.data.__smarthoverRangeFetchCmd;
      const fetchJobId = String(event.data.fetchJobId || '');
      if (rCmd === 'START' && fetchJobId && event.data.url) {
        runInPageSequentialRangeFetch({
          fetchJobId,
          url: String(event.data.url),
          chunkSize: event.data.chunkSize,
          concurrency: event.data.concurrency,
        });
      } else if (rCmd === 'CANCEL' && fetchJobId) {
        const ctrl = activeRangeFetchControllers.get(fetchJobId);
        if (ctrl) {
          try { ctrl.abort(); } catch (_) {}
          activeRangeFetchControllers.delete(fetchJobId);
        }
      }
      return;
    }

    // v4.0.0: Handle React Fiber identity probe for a specific hovered <video> element
    if (event.data.__smarthoverFiberProbe) {
      const reqId = String(event.data.reqId || '');
      let res = null;
      if (/^shfp_\d+_\d+$/.test(reqId)) {
        try {
          const el = document.querySelector(`video[data-sh-probe-id="${reqId}"]`);
          if (el) {
            el.removeAttribute('data-sh-probe-id');
            res = extractVideoIdentityFromFiber(el);
          }
        } catch (_) {}
      }
      try {
        window.postMessage({ __smarthoverFiberResult: true, reqId, result: res }, '*');
      } catch (_) {}
      return;
    }

    // Handle Live REC commands (MSE & normal HTTP 206 MP4)
    if (!event.data.__smarthoverRecCmd) return;
    const cmd = event.data.__smarthoverRecCmd;

    if (cmd === 'START') {
      currentSessionId = String(event.data.sessionId || `rec_${Date.now()}`);
      recordingActive = true;
      const fastSeek = Boolean(event.data.fastSeek);
      const restartFromZero = event.data.restartFromZero !== false;

      for (const sb of trackedSourceBuffers) {
        try {
          const meta = sourceBufferMetaMap.get(sb);
          if (meta && meta.initSegment) {
            meta.sentInitSession = currentSessionId;
            postMseChunk(currentSessionId, meta.track, meta.mimeType, meta.initSegment, true);
          }
        } catch (_) {}
      }

      if (fastSeek) {
        startFastSeekLoop(restartFromZero);
      } else if (trackedSourceBuffers.size === 0) {
        // Regular non-MSE MP4 video: automatically reset currentTime = 0 & play so HTTP 206 captures from byte 0
        try {
          const videos = Array.from(document.querySelectorAll('video')).filter((v) => v.readyState >= 1 || v.src || v.currentSrc);
          const primaryVideo = videos.sort((a, b) => (b.videoWidth * b.videoHeight) - (a.videoWidth * a.videoHeight))[0];
          if (primaryVideo) {
            if (restartFromZero && Number.isFinite(primaryVideo.duration) && primaryVideo.duration > 0) {
              primaryVideo.currentTime = 0;
            }
            if (primaryVideo.paused) {
              primaryVideo.play().catch(() => {});
            }
          }
        } catch (_) {}
      }
    } else if (cmd === 'STOP') {
      stopFastSeekLoop();
      recordingActive = false;
      currentSessionId = '';
    }
  });
})();
