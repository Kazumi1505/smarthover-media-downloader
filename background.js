/**
 * SmartHover Media Downloader — Background Event Page (Firefox MV3)
 *
 * Responsibilities:
 * 1. Network Sniffer via browser.webRequest.onHeadersReceived:
 *    - Images, Video, Audio (>10KB)
 *    - HLS playlists (.m3u8)
 *    - YouTube Embed / googlevideo.com/videoplayback streams (including octet-stream,
 *      parsing mime/itag/clen and stripping range/rn/rbuf/ump/srfvp)
 * 2. Smart Referer & Origin injection via webRequestBlocking:
 *    - Fixes 403 Anti-Hotlink on direct/HLS media
 *    - Preserves iframe origin and NEVER injects outer parent Referer/Origin on googlevideo.com / youtube.com
 * 3. Full HLS (.m3u8) Master/Media parser, batch-5 downloader, AES-128 decryption & Blob merger
 * 4. Firefox-safe downloads for blob:/<canvas>/data: via URL.createObjectURL + cleanup
 * 5. Detailed failure diagnostics in browser.downloads.onChanged + red "!" badge + tooltip notification
 */

'use strict';

// Manifest V2 uses browser.browserAction; keep fallback to browser.action for compatibility
const actionApi = browser.browserAction || browser.action;

const MIN_NETWORK_BYTES = 10 * 1024; // 10KB threshold (bypassed for .m3u8 & googlevideo)
const MAX_ITEMS_PER_TAB = 250;
const OBJECT_URL_FALLBACK_TTL_MS = 10 * 60 * 1000;
const DOWNLOAD_CTX_TTL_MS = 5 * 60 * 1000;
const HLS_BATCH_CONCURRENCY = 8;
const HLS_MAX_RETRIES = 2;
const BROWSER_HLS_START_CONCURRENCY = 4;          // Start at 4 workers on CDN -> rapidly scale up / shrink 2
const BROWSER_HLS_MIN_CONCURRENCY = 2;
const BROWSER_HLS_MAX_CONCURRENCY = 12;
const BROWSER_HLS_DEGRADED_SPACING_MS = 250;
const BROWSER_HLS_CONCURRENCY = 10;
const BROWSER_SEG_MAX_RETRIES = 3;
const DIRECT_STREAM_CHUNK_BYTES = 2 * 1024 * 1024; // 2MB streaming chunks for single MP4/WebM
const MULTIPART_MIN_BYTES = 4 * 1024 * 1024;       // Enable IDM-style multi-connection Range >= 4MB
const MULTIPART_CHUNK_BYTES = 2 * 1024 * 1024;     // 2MB range slices per parallel worker
const SEGMENT_FETCH_TIMEOUT_MS = 25000;            // 25s idle/header timeout per segment/playlist fetch
const IDLE_SEGMENT_TIMEOUT_MS = 25000;             // 25s inactivity timeout (reset on every received byte!)
const BRIDGE_SEGMENT_TIMEOUT_MS = 30000;           // 30s timeout for Bridge /remux/segment
const BRIDGE_FINISH_TIMEOUT_MS = 180000;           // 180s timeout for Bridge /remux/finish
const STALL_WATCHDOG_MS = 60000;                   // 60s smart stall watchdog across all download tiers
const RETRY_BACKOFF_MS = [800, 1600, 3200];        // Exponential retry backoff (0.8s -> 1.6s -> 3.2s)
const RESCUE_BACKOFF_MS = [1500, 3000, 5000];      // Sequential rescue pass delays (1.5s -> 3s -> 5s)
const MAX_MANAGED_HISTORY = 20;

const BRIDGE_BASE_URL = 'http://127.0.0.1:17890';
const BRIDGE_HEALTH_TIMEOUT_MS = 3500;
const BRIDGE_HEALTH_RETRY_DELAY_MS = 250;
const BRIDGE_HEALTH_CACHE_TTL_MS = 2000;
const BRIDGE_POLL_INTERVAL_MS = 500;

/** Online-only short-TTL cache for checkBridgeHealth() (invalidated on UPDATE_YTDLP or bridgeUrl change) */
let bridgeHealthCache = null;

/** @type {Map<string, object>} */
const activeBridgePollers = new Map();

/**
 * Active Browser-Fetch -> Bridge Remux jobs for instant cancellation.
 * @type {Map<string, object>}
 */
const activeBrowserRemuxJobs = new Map();

/**
 * Centralized Download Manager registry (active + recent 20 jobs across T1/T2/T3/REC).
 * @type {Map<string, object>}
 */
const managedJobs = new Map();

/**
 * Duplicate-click lock keyed by `${tabId}|${normalizedUrlOrYtId}` -> `{ jobId, createdAt }`.
 * Prevents launching 2 concurrent jobs for the exact same video.
 * @type {Map<string, { jobId: string, createdAt: number }>}
 */
const activeJobLocks = new Map();

function formatSpeedBps(bps) {
  if (!Number.isFinite(bps) || bps <= 0) return '';
  if (bps >= 1024 * 1024) return `${(bps / (1024 * 1024)).toFixed(2)} MB/s`;
  if (bps >= 1024) return `${(bps / 1024).toFixed(0)} KB/s`;
  return `${Math.round(bps)} B/s`;
}

function makeJobLockKey(tabId, targetUrl, videoId = '') {
  const safeTab = typeof tabId === 'number' ? tabId : -1;
  if (videoId) return `${safeTab}|yt:${videoId}`;
  return `${safeTab}|${normalizeUrlKey(targetUrl || '')}`;
}

function getActiveJobLock(lockKey) {
  if (!lockKey) return null;
  const entry = activeJobLocks.get(lockKey);
  if (!entry) return null;
  const job = managedJobs.get(entry.jobId);
  if (
    !job ||
    job.state === 'done' ||
    job.state === 'error' ||
    Date.now() - (entry.createdAt || 0) > 2 * 60 * 60 * 1000
  ) {
    activeJobLocks.delete(lockKey);
    return null;
  }
  return entry;
}

function setActiveJobLock(lockKey, jobId) {
  if (!lockKey || !jobId) return;
  activeJobLocks.set(lockKey, { jobId, createdAt: Date.now() });
}

function releaseActiveJobLockByJobId(jobId) {
  if (!jobId) return;
  for (const [k, entry] of activeJobLocks.entries()) {
    if (entry && entry.jobId === jobId) {
      activeJobLocks.delete(k);
    }
  }
}

function upsertManagedJob(jobId, patch = {}) {
  if (!jobId) return null;
  const now = Date.now();
  const prev = managedJobs.get(jobId) || {
    jobId,
    localJobId: patch.localJobId || jobId,
    title: 'video',
    targetUrl: '',
    videoId: '',
    tabId: -1,
    frameId: 0,
    tier: 'T2 BG',
    state: 'downloading',
    percent: 0,
    speedBps: 0,
    speedText: '',
    rescueCount: 0,
    statusText: '',
    filename: '',
    filePath: '',
    downloadsDir: '',
    downloadId: null,
    fileSize: 0,
    error: '',
    errorCode: '',
    bytesTotal: 0,
    speedWindowStart: now,
    speedWindowBytes: 0,
    retryPayload: null,
    lockKey: '',
    createdAt: now,
    updatedAt: now,
  };
  const next = {
    ...prev,
    ...patch,
    jobId,
    updatedAt: now,
  };
  if (typeof patch.speedBps === 'number' && patch.speedBps > 0 && !patch.speedText) {
    next.speedText = formatSpeedBps(patch.speedBps);
  }
  managedJobs.set(jobId, next);

  if (next.state === 'done' || next.state === 'error') {
    releaseActiveJobLockByJobId(jobId);
    releaseInFlightDownloadByJobId(jobId);
    if (next.localJobId && next.localJobId !== jobId) {
      releaseActiveJobLockByJobId(next.localJobId);
      releaseInFlightDownloadByJobId(next.localJobId);
    }
  }

  // Prune oldest completed/errored jobs beyond MAX_MANAGED_HISTORY
  const finished = Array.from(managedJobs.values())
    .filter((j) => j.state === 'done' || j.state === 'error')
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  if (finished.length > MAX_MANAGED_HISTORY) {
    for (const stale of finished.slice(MAX_MANAGED_HISTORY)) {
      managedJobs.delete(stale.jobId);
    }
  }
  return next;
}

function recordManagedJobBytes(jobId, deltaBytes) {
  if (!jobId || !Number.isFinite(deltaBytes) || deltaBytes <= 0) return null;
  const job = managedJobs.get(jobId);
  if (!job) return null;
  const now = Date.now();
  job.bytesTotal = (job.bytesTotal || 0) + deltaBytes;
  job.speedWindowBytes = (job.speedWindowBytes || 0) + deltaBytes;
  const elapsed = now - (job.speedWindowStart || now);
  if (elapsed >= 500) {
    job.speedBps = Math.round((job.speedWindowBytes * 1000) / Math.max(1, elapsed));
    job.speedText = formatSpeedBps(job.speedBps);
    job.speedWindowStart = now;
    job.speedWindowBytes = 0;
  }
  job.updatedAt = now;
  return job;
}

function migrateManagedJobId(oldId, newId, patch = {}) {
  if (!newId) return null;
  if (oldId && oldId !== newId && managedJobs.has(oldId)) {
    const prev = managedJobs.get(oldId);
    managedJobs.delete(oldId);
    return upsertManagedJob(newId, {
      ...prev,
      ...patch,
      jobId: newId,
      localJobId: prev.localJobId || oldId,
    });
  }
  return upsertManagedJob(newId, patch);
}

function serializeManagedJob(job) {
  return {
    jobId: job.jobId,
    localJobId: job.localJobId || job.jobId,
    title: job.title || job.filename || 'video',
    targetUrl: job.targetUrl || '',
    videoId: job.videoId || '',
    tabId: typeof job.tabId === 'number' ? job.tabId : -1,
    frameId: typeof job.frameId === 'number' ? job.frameId : 0,
    tier: job.tier || 'T2 BG',
    state: job.state || 'downloading',
    percent: typeof job.percent === 'number' ? job.percent : 0,
    speedBps: job.speedBps || 0,
    speedText: job.speedText || '',
    rescueCount: job.rescueCount || 0,
    statusText: job.statusText || '',
    filename: job.filename || '',
    filePath: job.filePath || '',
    downloadsDir: job.downloadsDir || '',
    downloadId: typeof job.downloadId === 'number' ? job.downloadId : null,
    fileSize: job.fileSize || 0,
    error: job.error || '',
    errorCode: job.errorCode || '',
    canRetry: Boolean(job.state === 'error' && job.retryPayload),
    createdAt: job.createdAt || 0,
    updatedAt: job.updatedAt || 0,
  };
}

/**
 * Tier-1/2 Scoped Header Overrides for background.js fetch() (tabId === -1).
 * Keyed as Map<urlKey, Map<scopeKey, headerSnapshot>> where scopeKey = `${tabId}|${frameId}|${jobId}`
 * so parallel downloads across multiple tabs NEVER clobber each other!
 * @type {Map<string, Map<string, object>>}
 */
const extensionFetchHeaderOverrides = new Map();

/**
 * In-Page Sequential Range Fetch header overrides (forces Sec-Fetch-Dest: video while preserving Range/Referer/Origin/Cookie).
 * Matches both tabId >= 0 (page-hook.js fetch) and tabId === -1 (Service Worker sub-requests).
 * @type {Map<string, object>}
 */
const inPageVideoFetchOverrides = new Map();

/**
 * Active In-Page Sequential Range Fetch jobs keyed by fetchJobId.
 * @type {Map<string, object>}
 */
const activeInPageRangeJobs = new Map();

/**
 * Active In-Page Service Worker HLS Downloader jobs keyed by hlsJobId.
 * @type {Map<string, object>}
 */
const activeInPageHlsJobs = new Map();

/**
 * Tier-2 Zero-Request Live Stream Capture sessions per tabId (MSE appendBuffer + webRequest.filterResponseData).
 * @type {Map<number, object>}
 */
const activeLiveCaptures = new Map();

/**
 * Per-requestId Content-Range metadata captured in onHeadersReceived during active REC sessions.
 * @type {Map<string, { start: number, end: number, total: number, statusCode: number, contentType: string, url: string, ts: number }>}
 */
const liveCaptureRequestRanges = new Map();

const DEFAULT_SETTINGS = {
  hoverEnabled: true,
  minDimension: 48,
  speedProfile: 'balanced',           // 'safe' | 'balanced' | 'turbo'
  hlsConcurrency: 16,                 // 2..24
  ytDlpFragments: 8,                  // 4..16
  multiPartEnabled: true,             // IDM-style parallel Range download for direct MP4/WebM >= 4MB
  multiPartConnections: 6,            // 2..8
  rateLimit: '',                      // '' (unlimited) | '2M' | '5M' | '10M' | '20M'
  useAria2c: false,                   // Use aria2c external downloader in yt-dlp if installed
  defaultQuality: 'best',             // 'best' | '1080' | '720' | '480' | 'audio'
  filenameTemplate: 'domain_title_time', // 'domain_title_time' | 'title_time' | 'title_only'
  customSubfolder: '',                // Optional subfolder inside Downloads (e.g. 'SmartHover')
  bridgeUrl: BRIDGE_BASE_URL,
  pillPosition: 'top-right',          // 'top-right' | 'top-left' | 'bottom-right' | 'bottom-left'
  pillOpacity: 0.65,                  // 0.4 | 0.65 | 0.85 | 1.0
  showHighlightBox: true,
  showToasts: true,
  hotkeyEnabled: true,
  hotkeyCombo: 'Alt+D',               // 'Alt+D' | 'Alt+Shift+D'
  disabledDomains: [],
};

let appSettings = { ...DEFAULT_SETTINGS };

function sanitizeBridgeUrl(raw) {
  if (typeof raw !== 'string') return BRIDGE_BASE_URL;
  const trimmed = raw.trim().replace(/\/+$/, '');
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'http:') return BRIDGE_BASE_URL;
    if (u.hostname !== '127.0.0.1' && u.hostname !== 'localhost') return BRIDGE_BASE_URL;
    const portNum = parseInt(u.port || '17890', 10);
    if (!Number.isInteger(portNum) || portNum < 1024 || portNum > 65535) return BRIDGE_BASE_URL;
    return `http://${u.hostname}:${portNum}`;
  } catch (_) {
    return BRIDGE_BASE_URL;
  }
}

function getBridgeBaseUrl() {
  return sanitizeBridgeUrl(appSettings.bridgeUrl || BRIDGE_BASE_URL);
}

function sanitizeSubfolderPath(raw) {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/\\/g, '/')
    .split('/')
    .map((seg) => sanitizeSegment(seg, 40, ''))
    .filter((seg) => seg && seg !== '.' && seg !== '..')
    .slice(0, 3)
    .join('/');
}

function normalizeSettingsPatch(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const next = { ...appSettings };
  if (typeof src.hoverEnabled === 'boolean') next.hoverEnabled = src.hoverEnabled;
  if (src.minDimension !== undefined) {
    const n = parseInt(src.minDimension, 10);
    if (Number.isFinite(n)) next.minDimension = Math.min(400, Math.max(16, n));
  }
  if (src.speedProfile === 'safe' || src.speedProfile === 'balanced' || src.speedProfile === 'turbo') {
    next.speedProfile = src.speedProfile;
  }
  if (src.hlsConcurrency !== undefined) {
    const n = parseInt(src.hlsConcurrency, 10);
    if (Number.isFinite(n)) next.hlsConcurrency = Math.min(24, Math.max(2, n));
  }
  if (src.ytDlpFragments !== undefined) {
    const n = parseInt(src.ytDlpFragments, 10);
    if (Number.isFinite(n)) next.ytDlpFragments = Math.min(16, Math.max(1, n));
  }
  if (typeof src.multiPartEnabled === 'boolean') next.multiPartEnabled = src.multiPartEnabled;
  if (src.multiPartConnections !== undefined) {
    const n = parseInt(src.multiPartConnections, 10);
    if (Number.isFinite(n)) next.multiPartConnections = Math.min(8, Math.max(2, n));
  }
  if (typeof src.rateLimit === 'string') {
    const clean = src.rateLimit.trim().toUpperCase();
    next.rateLimit = /^\d+(?:\.\d+)?[KMG]?$/.test(clean) ? clean : '';
  }
  if (typeof src.useAria2c === 'boolean') next.useAria2c = src.useAria2c;
  if (['best', '1080', '720', '480', 'audio'].includes(src.defaultQuality)) {
    next.defaultQuality = src.defaultQuality;
  }
  if (['domain_title_time', 'title_time', 'title_only'].includes(src.filenameTemplate)) {
    next.filenameTemplate = src.filenameTemplate;
  }
  if (typeof src.customSubfolder === 'string') {
    next.customSubfolder = sanitizeSubfolderPath(src.customSubfolder);
  }
  if (typeof src.bridgeUrl === 'string') {
    const cleanUrl = sanitizeBridgeUrl(src.bridgeUrl);
    if (cleanUrl !== next.bridgeUrl) bridgeHealthCache = null;
    next.bridgeUrl = cleanUrl;
  }
  if (['top-right', 'top-left', 'bottom-right', 'bottom-left'].includes(src.pillPosition)) {
    next.pillPosition = src.pillPosition;
  }
  if (src.pillOpacity !== undefined) {
    const op = parseFloat(src.pillOpacity);
    if (Number.isFinite(op)) next.pillOpacity = Math.min(1, Math.max(0.25, op));
  }
  if (typeof src.showHighlightBox === 'boolean') next.showHighlightBox = src.showHighlightBox;
  if (typeof src.showToasts === 'boolean') next.showToasts = src.showToasts;
  if (typeof src.hotkeyEnabled === 'boolean') next.hotkeyEnabled = src.hotkeyEnabled;
  if (src.hotkeyCombo === 'Alt+D' || src.hotkeyCombo === 'Alt+Shift+D') {
    next.hotkeyCombo = src.hotkeyCombo;
  }
  if (Array.isArray(src.disabledDomains)) {
    const uniq = [];
    const seen = new Set();
    for (const d of src.disabledDomains) {
      const clean = String(d || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
      if (clean && !seen.has(clean) && uniq.length < 200) {
        seen.add(clean);
        uniq.push(clean);
      }
    }
    next.disabledDomains = uniq;
  }
  return next;
}

function getSpeedTuning() {
  const profile = appSettings.speedProfile || 'balanced';
  const userHls = Math.min(24, Math.max(2, parseInt(appSettings.hlsConcurrency, 10) || 16));
  const userYtFrags = Math.min(16, Math.max(1, parseInt(appSettings.ytDlpFragments, 10) || 8));
  const userMpConns = Math.min(8, Math.max(2, parseInt(appSettings.multiPartConnections, 10) || 6));

  if (profile === 'safe') {
    return {
      profile,
      t1Start: 4,
      t1Max: Math.min(8, Math.max(4, Math.floor(userHls / 2))),
      t1Window: 16,
      t2Start: 4,
      t2Max: Math.min(8, userHls),
      ytDlpFragments: Math.min(6, userYtFrags),
      httpChunkSize: '',
      multiPartEnabled: Boolean(appSettings.multiPartEnabled),
      multiPartConnections: Math.min(4, userMpConns),
      rangeChunkBytes: DIRECT_STREAM_CHUNK_BYTES,
      rangeWorkers: 3,
      rateLimit: appSettings.rateLimit || '',
      useAria2c: Boolean(appSettings.useAria2c),
      subfolder: appSettings.customSubfolder || '',
    };
  }
  if (profile === 'turbo') {
    return {
      profile,
      t1Start: 12,
      t1Max: Math.max(24, userHls),
      t1Window: 32,
      t2Start: Math.min(12, Math.max(8, Math.round(userHls / 2))),
      t2Max: Math.max(16, userHls),
      ytDlpFragments: Math.max(12, userYtFrags),
      httpChunkSize: '10M',
      multiPartEnabled: Boolean(appSettings.multiPartEnabled),
      multiPartConnections: Math.max(6, userMpConns),
      rangeChunkBytes: 4 * 1024 * 1024,
      rangeWorkers: 6,
      rateLimit: appSettings.rateLimit || '',
      useAria2c: Boolean(appSettings.useAria2c),
      subfolder: appSettings.customSubfolder || '',
    };
  }
  // balanced (default): fast T1 SW (8 -> 16+), smooth T2 BG (4 -> 16+) with aggressive ramp-up
  return {
    profile: 'balanced',
    t1Start: 8,
    t1Max: Math.max(16, userHls),
    t1Window: 24,
    t2Start: BROWSER_HLS_START_CONCURRENCY,
    t2Max: Math.max(16, userHls),
    ytDlpFragments: Math.max(8, userYtFrags),
    httpChunkSize: '10M',
    multiPartEnabled: Boolean(appSettings.multiPartEnabled),
    multiPartConnections: Math.max(6, userMpConns),
    rangeChunkBytes: 4 * 1024 * 1024,
    rangeWorkers: 4,
    rateLimit: appSettings.rateLimit || '',
    useAria2c: Boolean(appSettings.useAria2c),
    subfolder: appSettings.customSubfolder || '',
  };
}

async function loadAppSettings() {
  try {
    const stored = await browser.storage.local.get(Object.keys(DEFAULT_SETTINGS));
    appSettings = normalizeSettingsPatch(stored);
  } catch (_) {
    appSettings = { ...DEFAULT_SETTINGS };
  }
  return appSettings;
}

loadAppSettings();

if (browser.storage && browser.storage.onChanged && typeof browser.storage.onChanged.addListener === 'function') {
  browser.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes) return;
    const patch = {};
    for (const [k, ch] of Object.entries(changes)) {
      if (Object.prototype.hasOwnProperty.call(DEFAULT_SETTINGS, k) && ch && ch.newValue !== undefined) {
        patch[k] = ch.newValue;
      }
    }
    if (Object.keys(patch).length > 0) {
      appSettings = normalizeSettingsPatch(patch);
    }
  });
}

/** Short-lived cache of parsed M3U8 playlists (5 min) so M3U8_DOWNLOAD_RANGE avoids redundant re-fetch */
const m3u8ParsedCache = new Map();
/** Active M3U8 Analyzer download controllers keyed by jobId */
const activeM3u8Jobs = new Map();

/** @type {Map<number, Map<string, object>>} */
const tabMediaMap = new Map();

/**
 * v5.0.0: Strict per-(tabId:frameId) stream isolation map to prevent cross-iframe mixups on SPA & multi-embed pages.
 * Key: `${tabId}:${frameId}` -> Map<urlKey, mediaItem>
 * @type {Map<string, Map<string, object>>}
 */
const frameMediaMap = new Map();

/**
 * v5.0.0: Tracks active playback Range: bytes=0- signals per `${tabId}:${frameId}|${urlKey}` to distinguish active video from preloads.
 * @type {Map<string, number>}
 */
const rangeStartMediaSignals = new Map();

/**
 * v5.0.0: Canonical URL request deduplication map across all download triggers.
 * Key: `${canonicalUrl}|${quality}` -> { jobId, canonicalUrl, startedAt }
 * @type {Map<string, { jobId: string, canonicalUrl: string, startedAt: number }>}
 */
const inFlightDownloads = new Map();
const IN_FLIGHT_TTL_MS = 10 * 60 * 1000;

/**
 * v5.0.0: Single Active Hover Lock per tabId -> { frameId, frameInstanceId }
 * @type {Map<number, { frameId: number, frameInstanceId: string }>}
 */
const activeHoverFrameMap = new Map();

function makeFrameKey(tabId, frameId = 0) {
  return `${typeof tabId === 'number' ? tabId : -1}:${typeof frameId === 'number' ? frameId : 0}`;
}

function storeFrameScopedMedia(tabId, frameId, urlKey, item) {
  if (typeof tabId !== 'number' || tabId < 0 || !urlKey || !item) return;
  const fId = typeof frameId === 'number' ? frameId : 0;
  const fKey = makeFrameKey(tabId, fId);
  let fMap = frameMediaMap.get(fKey);
  if (!fMap) {
    fMap = new Map();
    frameMediaMap.set(fKey, fMap);
  }
  const rangeSigKey = `${fKey}|${urlKey}`;
  const rangeTs = rangeStartMediaSignals.get(rangeSigKey) || 0;
  const enriched = {
    ...item,
    tabId,
    frameId: fId,
    frameKey: fKey,
    hasRangeZero: Boolean(item.hasRangeZero || rangeTs > 0),
    lastActivePlaybackAt: Math.max(item.lastActivePlaybackAt || 0, rangeTs),
  };
  if (fMap.size >= MAX_ITEMS_PER_TAB) {
    const oldest = fMap.keys().next().value;
    if (oldest) fMap.delete(oldest);
  }
  fMap.set(urlKey, enriched);
}

function getFrameScopedMediaList(tabId, frameId) {
  if (typeof tabId !== 'number' || tabId < 0) return [];
  const fMap = frameMediaMap.get(makeFrameKey(tabId, frameId));
  return fMap ? Array.from(fMap.values()) : [];
}

function clearFrameScopedMediaForTab(tabId) {
  const prefix = `${tabId}:`;
  for (const key of Array.from(frameMediaMap.keys())) {
    if (key.startsWith(prefix)) frameMediaMap.delete(key);
  }
  for (const key of Array.from(rangeStartMediaSignals.keys())) {
    if (key.startsWith(prefix)) rangeStartMediaSignals.delete(key);
  }
  activeHoverFrameMap.delete(tabId);
}

function extractYouTubeEmbedInfo(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return { videoId: '', widgetReferrer: '', canonicalUrl: '' };
  try {
    const u = new URL(rawUrl.trim());
    const h = u.hostname.toLowerCase();
    const isYt =
      h === 'youtube.com' ||
      h.endsWith('.youtube.com') ||
      h === 'youtube-nocookie.com' ||
      h.endsWith('.youtube-nocookie.com') ||
      h === 'youtu.be' ||
      h.endsWith('.youtu.be');
    if (!isYt) return { videoId: '', widgetReferrer: '', canonicalUrl: '' };

    let videoId = '';
    const vParam = u.searchParams.get('v');
    if (vParam && /^[A-Za-z0-9_-]{11}$/.test(vParam)) {
      videoId = vParam;
    } else if (h === 'youtu.be' || h.endsWith('.youtu.be')) {
      const m = u.pathname.match(/^\/([A-Za-z0-9_-]{11})/);
      if (m) videoId = m[1];
    } else {
      const m = u.pathname.match(/\/(?:embed|shorts|live|v)\/([A-Za-z0-9_-]{11})/);
      if (m) videoId = m[1];
    }

    let widgetReferrer = '';
    const rawWr = u.searchParams.get('widget_referrer') || u.searchParams.get('origin') || '';
    if (rawWr && /^https?:/i.test(rawWr) && !isYouTubeDomain(rawWr)) {
      widgetReferrer = rawWr;
    }
    return {
      videoId,
      widgetReferrer,
      canonicalUrl: videoId ? `https://www.youtube.com/watch?v=${videoId}` : u.href,
    };
  } catch (_) {
    return { videoId: '', widgetReferrer: '', canonicalUrl: '' };
  }
}

function normalizeCanonicalDownloadUrl(rawUrl, pageUrl = '', canonicalUrl = '') {
  let candidate = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!candidate || /^blob:/i.test(candidate)) {
    const fallback = (canonicalUrl && /^https?:/i.test(canonicalUrl) ? canonicalUrl.trim() : '') ||
      (pageUrl && /^https?:/i.test(pageUrl) ? pageUrl.trim() : '');
    if (!fallback) {
      return { ok: false, url: '', videoId: '', widgetReferrer: '', errorCode: 'ERR_BLOB_UNRESOLVED' };
    }
    candidate = fallback;
  }
  const yt = extractYouTubeEmbedInfo(candidate);
  if (yt.videoId) {
    return {
      ok: true,
      url: yt.canonicalUrl,
      videoId: yt.videoId,
      widgetReferrer: yt.widgetReferrer,
      errorCode: '',
    };
  }
  const pageYt = pageUrl ? extractYouTubeEmbedInfo(pageUrl) : { videoId: '', widgetReferrer: '' };
  return {
    ok: /^https?:/i.test(candidate),
    url: candidate,
    videoId: '',
    widgetReferrer: pageYt.widgetReferrer || '',
    errorCode: /^https?:/i.test(candidate) ? '' : 'ERR_YTDLP_FAILED',
  };
}

function makeInFlightKey(canonicalUrl, quality = 'best') {
  return `${normalizeUrlKey(canonicalUrl || '')}|${String(quality || 'best').toLowerCase()}`;
}

function getInFlightDownload(canonicalUrl, quality = 'best') {
  if (!canonicalUrl) return null;
  const key = makeInFlightKey(canonicalUrl, quality);
  const entry = inFlightDownloads.get(key);
  if (!entry) return null;
  if (Date.now() - entry.startedAt > IN_FLIGHT_TTL_MS) {
    inFlightDownloads.delete(key);
    return null;
  }
  return entry;
}

function claimInFlightDownload(canonicalUrl, quality = 'best', jobId = '') {
  if (!canonicalUrl || !jobId) return '';
  const key = makeInFlightKey(canonicalUrl, quality);
  inFlightDownloads.set(key, { jobId, canonicalUrl, startedAt: Date.now() });
  return key;
}

function releaseInFlightDownloadByJobId(jobId) {
  if (!jobId) return;
  for (const [k, v] of inFlightDownloads.entries()) {
    if (v && v.jobId === jobId) {
      inFlightDownloads.delete(k);
    }
  }
}

/** @type {Map<number, { videoId: string, watchUrl: string, title: string }>} */
const tabYouTubeMap = new Map();

/**
 * Tracks SPA navigation timestamp per tabId so new lessons prioritize fresh #EXTM3U streams.
 * @type {Map<number, number>}
 */
const tabSpaEpochMap = new Map();

/**
 * Exact request headers captured from Firefox for each media URL.
 * Key: normalizeUrlKey(url) -> { referer, origin, userAgent, cookie, authorization, extraHeaders, tabId, timestamp }
 * @type {Map<string, object>}
 */
const capturedHeadersByUrl = new Map();
const MAX_CAPTURED_HEADER_URLS = 500;

/**
 * In-memory per-tab captured headers by hostname (fallback for child playlists/segments).
 * Key: `${tabId}|${hostname}` -> { referer, origin, userAgent, cookie, authorization, extraHeaders }
 * @type {Map<string, object>}
 */
const tabStreamAuthHeaders = new Map();

const MEDIA_HEADER_CAPTURE_URL_RE = /\.(?:m3u8|mpd|mp4|webm|m4s|ts)(?:$|[?#&])|(?:m3u8|mpd|playlist|master|hls|manifest|stream|chunks|segment|__idquiz_video)/i;

/** @type {Map<number, { objectUrl: string, timerId: number }>} */
const activeObjectUrls = new Map();

/**
 * Active download URLs awaiting Referer/Origin header injection.
 * @type {Map<string, { referer: string, origin: string, tabId: number, expiresAt: number }>}
 */
const activeDownloadContexts = new Map();

/**
 * Track metadata per Firefox downloadId for diagnostics and cleanup.
 * @type {Map<number, { url: string, urlKey: string, filename: string, tabId: number, isHls: boolean }>}
 */
const activeDownloadMeta = new Map();

/**
 * Comprehensive YouTube itag registry for accurate Muxed vs DASH classification & resolution labels.
 */
const YOUTUBE_ITAG_MAP = {
  // Muxed (Video + Audio)
  18: { mediaType: 'VID', format: 'MP4', ext: 'mp4', height: 360, qualityLabel: '360p', isMuxed: true },
  22: { mediaType: 'VID', format: 'MP4', ext: 'mp4', height: 720, qualityLabel: '720p', isMuxed: true },
  37: { mediaType: 'VID', format: 'MP4', ext: 'mp4', height: 1080, qualityLabel: '1080p', isMuxed: true },
  43: { mediaType: 'VID', format: 'WEBM', ext: 'webm', height: 360, qualityLabel: '360p', isMuxed: true },
  // DASH Video (MP4 / H.264)
  160: { mediaType: 'VID', format: 'MP4', ext: 'mp4', height: 144, qualityLabel: '144p', isMuxed: false },
  133: { mediaType: 'VID', format: 'MP4', ext: 'mp4', height: 240, qualityLabel: '240p', isMuxed: false },
  134: { mediaType: 'VID', format: 'MP4', ext: 'mp4', height: 360, qualityLabel: '360p', isMuxed: false },
  135: { mediaType: 'VID', format: 'MP4', ext: 'mp4', height: 480, qualityLabel: '480p', isMuxed: false },
  136: { mediaType: 'VID', format: 'MP4', ext: 'mp4', height: 720, qualityLabel: '720p', isMuxed: false },
  137: { mediaType: 'VID', format: 'MP4', ext: 'mp4', height: 1080, qualityLabel: '1080p', isMuxed: false },
  298: { mediaType: 'VID', format: 'MP4', ext: 'mp4', height: 720, qualityLabel: '720p60', isMuxed: false },
  299: { mediaType: 'VID', format: 'MP4', ext: 'mp4', height: 1080, qualityLabel: '1080p60', isMuxed: false },
  264: { mediaType: 'VID', format: 'MP4', ext: 'mp4', height: 1440, qualityLabel: '1440p', isMuxed: false },
  266: { mediaType: 'VID', format: 'MP4', ext: 'mp4', height: 2160, qualityLabel: '4K', isMuxed: false },
  // DASH Video (WEBM / VP9)
  278: { mediaType: 'VID', format: 'WEBM', ext: 'webm', height: 144, qualityLabel: '144p', isMuxed: false },
  242: { mediaType: 'VID', format: 'WEBM', ext: 'webm', height: 240, qualityLabel: '240p', isMuxed: false },
  243: { mediaType: 'VID', format: 'WEBM', ext: 'webm', height: 360, qualityLabel: '360p', isMuxed: false },
  244: { mediaType: 'VID', format: 'WEBM', ext: 'webm', height: 480, qualityLabel: '480p', isMuxed: false },
  247: { mediaType: 'VID', format: 'WEBM', ext: 'webm', height: 720, qualityLabel: '720p', isMuxed: false },
  248: { mediaType: 'VID', format: 'WEBM', ext: 'webm', height: 1080, qualityLabel: '1080p', isMuxed: false },
  302: { mediaType: 'VID', format: 'WEBM', ext: 'webm', height: 720, qualityLabel: '720p60', isMuxed: false },
  303: { mediaType: 'VID', format: 'WEBM', ext: 'webm', height: 1080, qualityLabel: '1080p60', isMuxed: false },
  271: { mediaType: 'VID', format: 'WEBM', ext: 'webm', height: 1440, qualityLabel: '1440p', isMuxed: false },
  308: { mediaType: 'VID', format: 'WEBM', ext: 'webm', height: 1440, qualityLabel: '1440p60', isMuxed: false },
  313: { mediaType: 'VID', format: 'WEBM', ext: 'webm', height: 2160, qualityLabel: '4K', isMuxed: false },
  315: { mediaType: 'VID', format: 'WEBM', ext: 'webm', height: 2160, qualityLabel: '4K60', isMuxed: false },
  // DASH Video (AV1 / MP4)
  394: { mediaType: 'VID', format: 'MP4', ext: 'mp4', height: 144, qualityLabel: '144p', isMuxed: false },
  395: { mediaType: 'VID', format: 'MP4', ext: 'mp4', height: 240, qualityLabel: '240p', isMuxed: false },
  396: { mediaType: 'VID', format: 'MP4', ext: 'mp4', height: 360, qualityLabel: '360p', isMuxed: false },
  397: { mediaType: 'VID', format: 'MP4', ext: 'mp4', height: 480, qualityLabel: '480p', isMuxed: false },
  398: { mediaType: 'VID', format: 'MP4', ext: 'mp4', height: 720, qualityLabel: '720p', isMuxed: false },
  399: { mediaType: 'VID', format: 'MP4', ext: 'mp4', height: 1080, qualityLabel: '1080p', isMuxed: false },
  400: { mediaType: 'VID', format: 'MP4', ext: 'mp4', height: 1440, qualityLabel: '1440p', isMuxed: false },
  401: { mediaType: 'VID', format: 'MP4', ext: 'mp4', height: 2160, qualityLabel: '4K', isMuxed: false },
  // DASH Audio
  139: { mediaType: 'AUD', format: 'M4A', ext: 'm4a', height: 0, qualityLabel: '48k', isMuxed: false },
  140: { mediaType: 'AUD', format: 'M4A', ext: 'm4a', height: 0, qualityLabel: '128k', isMuxed: false },
  141: { mediaType: 'AUD', format: 'M4A', ext: 'm4a', height: 0, qualityLabel: '256k', isMuxed: false },
  249: { mediaType: 'AUD', format: 'WEBA', ext: 'webm', height: 0, qualityLabel: '50k', isMuxed: false },
  250: { mediaType: 'AUD', format: 'WEBA', ext: 'webm', height: 0, qualityLabel: '70k', isMuxed: false },
  251: { mediaType: 'AUD', format: 'WEBA', ext: 'webm', height: 0, qualityLabel: '160k', isMuxed: false },
};

const YOUTUBE_STRIP_PARAMS = ['range', 'rn', 'rbuf', 'ump', 'srfvp'];

const MIME_MAP = {
  // Images
  'image/jpeg': { mediaType: 'IMG', format: 'JPG', ext: 'jpg' },
  'image/jpg': { mediaType: 'IMG', format: 'JPG', ext: 'jpg' },
  'image/png': { mediaType: 'IMG', format: 'PNG', ext: 'png' },
  'image/webp': { mediaType: 'IMG', format: 'WEBP', ext: 'webp' },
  'image/gif': { mediaType: 'IMG', format: 'GIF', ext: 'gif' },
  'image/avif': { mediaType: 'IMG', format: 'AVIF', ext: 'avif' },
  'image/svg+xml': { mediaType: 'IMG', format: 'SVG', ext: 'svg' },
  'image/bmp': { mediaType: 'IMG', format: 'BMP', ext: 'bmp' },
  'image/tiff': { mediaType: 'IMG', format: 'TIFF', ext: 'tiff' },
  'image/heic': { mediaType: 'IMG', format: 'HEIC', ext: 'heic' },
  'image/heif': { mediaType: 'IMG', format: 'HEIF', ext: 'heif' },
  // Videos
  'video/mp4': { mediaType: 'VID', format: 'MP4', ext: 'mp4' },
  'video/webm': { mediaType: 'VID', format: 'WEBM', ext: 'webm' },
  'video/ogg': { mediaType: 'VID', format: 'OGV', ext: 'ogv' },
  'video/quicktime': { mediaType: 'VID', format: 'MOV', ext: 'mov' },
  'video/x-matroska': { mediaType: 'VID', format: 'MKV', ext: 'mkv' },
  'video/x-flv': { mediaType: 'VID', format: 'FLV', ext: 'flv' },
  'video/x-msvideo': { mediaType: 'VID', format: 'AVI', ext: 'avi' },
  'video/mp2t': { mediaType: 'VID', format: 'TS', ext: 'ts' },
  'video/3gpp': { mediaType: 'VID', format: '3GP', ext: '3gp' },
  // HLS & DASH playlists
  'application/vnd.apple.mpegurl': { mediaType: 'VID', format: 'HLS', ext: 'm3u8', isHls: true },
  'application/x-mpegurl': { mediaType: 'VID', format: 'HLS', ext: 'm3u8', isHls: true },
  'audio/mpegurl': { mediaType: 'VID', format: 'HLS', ext: 'm3u8', isHls: true },
  'audio/x-mpegurl': { mediaType: 'VID', format: 'HLS', ext: 'm3u8', isHls: true },
  'application/mpegurl': { mediaType: 'VID', format: 'HLS', ext: 'm3u8', isHls: true },
  'application/dash+xml': { mediaType: 'VID', format: 'DASH', ext: 'mpd', isDashManifest: true },
  // Audio
  'audio/mpeg': { mediaType: 'AUD', format: 'MP3', ext: 'mp3' },
  'audio/mp3': { mediaType: 'AUD', format: 'MP3', ext: 'mp3' },
  'audio/mp4': { mediaType: 'AUD', format: 'M4A', ext: 'm4a' },
  'audio/x-m4a': { mediaType: 'AUD', format: 'M4A', ext: 'm4a' },
  'audio/aac': { mediaType: 'AUD', format: 'AAC', ext: 'aac' },
  'audio/ogg': { mediaType: 'AUD', format: 'OGG', ext: 'ogg' },
  'audio/opus': { mediaType: 'AUD', format: 'OPUS', ext: 'opus' },
  'audio/webm': { mediaType: 'AUD', format: 'WEBA', ext: 'weba' },
  'audio/wav': { mediaType: 'AUD', format: 'WAV', ext: 'wav' },
  'audio/x-wav': { mediaType: 'AUD', format: 'WAV', ext: 'wav' },
  'audio/flac': { mediaType: 'AUD', format: 'FLAC', ext: 'flac' },
  'audio/x-flac': { mediaType: 'AUD', format: 'FLAC', ext: 'flac' },
};

const SKIPPED_MIME_TYPES = new Set([
  'image/x-icon',
  'image/vnd.microsoft.icon',
  'image/ico',
]);

const RESERVED_WIN_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

// ---------------------------------------------------------------------------
// Initialization & Session Persistence (MV3 Event Page Resilience)
// ---------------------------------------------------------------------------

browser.runtime.onInstalled.addListener(async () => {
  try {
    const existing = await browser.storage.local.get(Object.keys(DEFAULT_SETTINGS));
    const toSet = {};
    for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
      if (existing[k] === undefined) {
        toSet[k] = v;
      }
    }
    if (Object.keys(toSet).length > 0) {
      await browser.storage.local.set(toSet);
    }
  } catch (err) {
    console.warn('[SmartHover] Init storage error:', err);
  }
});

function sessionKey(tabId) {
  return `tab_media_${tabId}`;
}

async function persistTabMedia(tabId) {
  if (!browser.storage || !browser.storage.session) return;
  try {
    const map = tabMediaMap.get(tabId);
    if (!map || map.size === 0) {
      await browser.storage.session.remove(sessionKey(tabId));
    } else {
      await browser.storage.session.set({ [sessionKey(tabId)]: Array.from(map.values()) });
    }
  } catch (_) {
    // Ignore transient quota or storage errors
  }
}

async function loadTabMedia(tabId) {
  if (tabMediaMap.has(tabId)) {
    return tabMediaMap.get(tabId);
  }
  const map = new Map();
  if (browser.storage && browser.storage.session) {
    try {
      const key = sessionKey(tabId);
      const data = await browser.storage.session.get(key);
      if (Array.isArray(data[key])) {
        for (const item of data[key]) {
          if (item && item.url) {
            map.set(normalizeUrlKey(item.url), item);
          }
        }
      }
    } catch (_) {
      // Ignore
    }
  }
  tabMediaMap.set(tabId, map);
  return map;
}

async function updateBadge(tabId, count) {
  if (typeof tabId !== 'number' || tabId < 0 || !actionApi) return;
  try {
    await actionApi.setBadgeText({
      tabId,
      text: count > 0 ? (count > 99 ? '99+' : String(count)) : '',
    });
    if (count > 0) {
      await actionApi.setBadgeBackgroundColor({
        tabId,
        color: '#4F46E5',
      });
    }
  } catch (_) {
    // Tab may have closed
  }
}

async function setStatusBadge(tabId, text, color) {
  if (!actionApi) return;
  const target = typeof tabId === 'number' && tabId >= 0 ? { tabId } : {};
  try {
    await actionApi.setBadgeText({ ...target, text });
    if (color) {
      await actionApi.setBadgeBackgroundColor({ ...target, color });
    }
  } catch (_) {
    // Tab may have closed
  }
}

async function restoreTabBadge(tabId) {
  if (typeof tabId !== 'number' || tabId < 0) {
    await setStatusBadge(-1, '', null);
    return;
  }
  const map = tabMediaMap.get(tabId);
  await updateBadge(tabId, map ? map.size : 0);
}

// ---------------------------------------------------------------------------
// YouTube / googlevideo.com Detection & Stream Sanitization
// ---------------------------------------------------------------------------

function isYouTubeDomain(rawUrl) {
  if (!rawUrl || !/^https?:/i.test(rawUrl)) return false;
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return (
      host === 'googlevideo.com' ||
      host.endsWith('.googlevideo.com') ||
      host === 'youtube.com' ||
      host.endsWith('.youtube.com') ||
      host === 'youtube-nocookie.com' ||
      host.endsWith('.youtube-nocookie.com') ||
      host === 'ytimg.com' ||
      host.endsWith('.ytimg.com')
    );
  } catch (_) {
    return false;
  }
}

function isGoogleVideoPlaybackUrl(rawUrl) {
  if (!rawUrl || !/^https?:/i.test(rawUrl)) return false;
  try {
    const u = new URL(rawUrl);
    return (
      (u.hostname === 'googlevideo.com' || u.hostname.endsWith('.googlevideo.com')) &&
      u.pathname.includes('/videoplayback')
    );
  } catch (_) {
    return false;
  }
}

function extractYouTubeVideoIdFromUrl(rawUrl) {
  if (!rawUrl) return '';
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase();
    if (!host.includes('youtube.com') && !host.includes('youtube-nocookie.com') && !host.includes('youtu.be')) {
      return '';
    }
    const embedMatch = u.pathname.match(/\/(?:embed|shorts|live|v)\/([A-Za-z0-9_-]{11})/);
    if (embedMatch) return embedMatch[1];
    const vParam = u.searchParams.get('v');
    if (vParam && /^[A-Za-z0-9_-]{11}$/.test(vParam)) return vParam;
    if (host === 'youtu.be') {
      const shortMatch = u.pathname.match(/^\/([A-Za-z0-9_-]{11})/);
      if (shortMatch) return shortMatch[1];
    }
  } catch (_) {
    // ignore
  }
  return '';
}

function stripGoogleVideoFragmentParams(rawUrl) {
  try {
    const u = new URL(rawUrl);
    for (const param of YOUTUBE_STRIP_PARAMS) {
      u.searchParams.delete(param);
    }
    u.hash = '';
    return u.href;
  } catch (_) {
    return rawUrl;
  }
}

function parseGoogleVideoStream(rawUrl, details, rawContentType = '') {
  try {
    const u = new URL(rawUrl);
    const itagNum = parseInt(u.searchParams.get('itag') || '0', 10) || 0;
    const rawMime = (u.searchParams.get('mime') || '').trim().toLowerCase();
    const clenNum = parseInt(u.searchParams.get('clen') || '', 10);
    const clen = !Number.isNaN(clenNum) && clenNum > 0 ? clenNum : null;
    const respMime = (rawContentType || '').split(';')[0].trim().toLowerCase();
    const method = (details.method || 'GET').toUpperCase();

    const isSabrProtected =
      method === 'POST' ||
      respMime.includes('vnd.yt-ump') ||
      u.searchParams.get('sabr') === '1' ||
      u.searchParams.get('ump') === '1' ||
      (!rawMime && !itagNum);

    // Use iframe's YouTube origin if available, NEVER the outer parent page
    let ytOrigin = 'https://www.youtube.com';
    let videoId = '';
    const frameDoc = details.documentUrl || details.originUrl || '';
    if (frameDoc && isYouTubeDomain(frameDoc)) {
      ytOrigin = safeOriginFromUrl(frameDoc) || ytOrigin;
      videoId = extractYouTubeVideoIdFromUrl(frameDoc);
    }

    const tabYt = tabYouTubeMap.get(details.tabId);
    if (!videoId && tabYt && tabYt.videoId) {
      videoId = tabYt.videoId;
    }

    const cleanUrl = stripGoogleVideoFragmentParams(rawUrl);

    // Preserve SABR / UMP streams with isSabrProtected: true instead of dropping them
    if (isSabrProtected) {
      return {
        url: cleanUrl,
        dedupeKey: `yt_sabr_${videoId || 'stream'}`,
        mediaType: 'VID',
        format: 'SABR',
        ext: 'mp4',
        mimeType: respMime || 'application/vnd.yt-ump',
        size: clen,
        height: 0,
        qualityLabel: '',
        itag: itagNum,
        isYouTube: true,
        isSabrProtected: true,
        isMuxed: false,
        isDash: true,
        isHls: false,
        isSegment: false,
        youtubeVideoId: videoId,
        youtubeWatchUrl: videoId ? `https://www.youtube.com/watch?v=${videoId}` : '',
        requestReferer: `${ytOrigin}/`,
        source: 'YT-SABR',
        timestamp: Date.now(),
      };
    }

    const itagInfo = YOUTUBE_ITAG_MAP[itagNum] || null;

    let mediaType = 'VID';
    let format = 'MP4';
    let ext = 'mp4';
    let height = 0;
    let qualityLabel = '';
    let isMuxed = false;

    if (itagInfo) {
      mediaType = itagInfo.mediaType;
      format = itagInfo.format;
      ext = itagInfo.ext;
      height = itagInfo.height;
      qualityLabel = itagInfo.qualityLabel;
      isMuxed = itagInfo.isMuxed;
    } else if (rawMime.startsWith('audio/')) {
      mediaType = 'AUD';
      format = rawMime.includes('webm') ? 'WEBA' : 'M4A';
      ext = rawMime.includes('webm') ? 'webm' : 'm4a';
    } else if (rawMime.startsWith('video/')) {
      mediaType = 'VID';
      format = rawMime.includes('webm') ? 'WEBM' : 'MP4';
      ext = rawMime.includes('webm') ? 'webm' : 'mp4';
    }

    return {
      url: cleanUrl,
      mediaType,
      format,
      ext,
      mimeType: rawMime || (mediaType === 'AUD' ? 'audio/mp4' : 'video/mp4'),
      size: clen,
      height,
      qualityLabel,
      itag: itagNum,
      isYouTube: true,
      isSabrProtected: false,
      isMuxed,
      isDash: !isMuxed,
      isHls: false,
      isSegment: false,
      youtubeVideoId: videoId,
      youtubeWatchUrl: videoId ? `https://www.youtube.com/watch?v=${videoId}` : '',
      requestReferer: `${ytOrigin}/`,
      source: 'YT-NET',
      timestamp: Date.now(),
    };
  } catch (_) {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Referer / Origin Context Management & webRequestBlocking Injection
// ---------------------------------------------------------------------------

function safeOriginFromUrl(rawUrl) {
  if (!rawUrl || !/^https?:/i.test(rawUrl)) return '';
  try {
    return new URL(rawUrl).origin;
  } catch (_) {
    return '';
  }
}

function registerDownloadContext(url, refererUrl, originUrl, tabId = -1, extraHeaders = null) {
  if (!url || !/^https?:/i.test(url)) return '';

  // NEVER override Referer/Origin with external page headers for googlevideo.com / youtube.com
  if (isYouTubeDomain(url)) {
    return '';
  }

  const urlKey = normalizeUrlKey(url);
  const cleanReferer = refererUrl && /^https?:/i.test(refererUrl) ? refererUrl : '';
  const cleanOrigin = originUrl && /^https?:/i.test(originUrl)
    ? safeOriginFromUrl(originUrl)
    : safeOriginFromUrl(cleanReferer);

  const hasExtra = extraHeaders && typeof extraHeaders === 'object' && Object.keys(extraHeaders).length > 0;
  if (!cleanReferer && !cleanOrigin && !hasExtra) return '';

  const now = Date.now();
  for (const [k, entry] of activeDownloadContexts.entries()) {
    if (entry.expiresAt <= now) {
      activeDownloadContexts.delete(k);
    }
  }

  activeDownloadContexts.set(urlKey, {
    referer: cleanReferer || (cleanOrigin ? `${cleanOrigin}/` : ''),
    origin: cleanOrigin,
    extraHeaders: hasExtra ? { ...extraHeaders } : null,
    tabId,
    expiresAt: now + DOWNLOAD_CTX_TTL_MS,
  });

  return urlKey;
}

function unregisterDownloadContext(urlKey) {
  if (urlKey) {
    activeDownloadContexts.delete(urlKey);
  }
}

function makeOverrideScopeKey(scope = {}) {
  const t = typeof scope.tabId === 'number' ? scope.tabId : -1;
  const f = typeof scope.frameId === 'number' ? scope.frameId : 0;
  const j = scope.jobId ? String(scope.jobId) : 'default';
  return `${t}|${f}|${j}`;
}

function registerExtensionFetchOverride(url, headerSnapshot, scope = {}) {
  if (!url || !/^https?:/i.test(url) || isYouTubeDomain(url) || !headerSnapshot) return null;
  const urlKey = normalizeUrlKey(url);
  const scopeKey = makeOverrideScopeKey(scope);
  const now = Date.now();

  for (const [k, scopeMap] of extensionFetchHeaderOverrides.entries()) {
    if (scopeMap instanceof Map) {
      for (const [sk, entry] of scopeMap.entries()) {
        if (!entry || entry.expiresAt <= now) scopeMap.delete(sk);
      }
      if (scopeMap.size === 0) extensionFetchHeaderOverrides.delete(k);
    }
  }

  let scopeMap = extensionFetchHeaderOverrides.get(urlKey);
  if (!(scopeMap instanceof Map)) {
    scopeMap = new Map();
    extensionFetchHeaderOverrides.set(urlKey, scopeMap);
  }
  scopeMap.set(scopeKey, {
    ...headerSnapshot,
    tabId: typeof scope.tabId === 'number' ? scope.tabId : -1,
    frameId: typeof scope.frameId === 'number' ? scope.frameId : 0,
    jobId: scope.jobId ? String(scope.jobId) : '',
    scopeKey,
    registeredAt: now,
    expiresAt: now + DOWNLOAD_CTX_TTL_MS,
  });
  return { urlKey, scopeKey };
}

function unregisterExtensionFetchOverride(handle) {
  if (!handle) return;
  if (typeof handle === 'string') {
    extensionFetchHeaderOverrides.delete(handle);
    return;
  }
  const { urlKey, scopeKey } = handle;
  if (!urlKey) return;
  const scopeMap = extensionFetchHeaderOverrides.get(urlKey);
  if (scopeMap instanceof Map) {
    if (scopeKey) scopeMap.delete(scopeKey);
    if (scopeMap.size === 0) extensionFetchHeaderOverrides.delete(urlKey);
  }
}

function cleanupExtensionOverridesForJob(jobId) {
  if (!jobId) return;
  const suffix = `|${String(jobId)}`;
  for (const [urlKey, scopeMap] of extensionFetchHeaderOverrides.entries()) {
    if (!(scopeMap instanceof Map)) continue;
    for (const sk of Array.from(scopeMap.keys())) {
      if (sk.endsWith(suffix)) scopeMap.delete(sk);
    }
    if (scopeMap.size === 0) extensionFetchHeaderOverrides.delete(urlKey);
  }
}

function cleanupExtensionOverridesForTab(tabId) {
  if (typeof tabId !== 'number' || tabId < 0) return;
  const prefix = `${tabId}|`;
  for (const [urlKey, scopeMap] of extensionFetchHeaderOverrides.entries()) {
    if (!(scopeMap instanceof Map)) continue;
    for (const sk of Array.from(scopeMap.keys())) {
      if (sk.startsWith(prefix)) scopeMap.delete(sk);
    }
    if (scopeMap.size === 0) extensionFetchHeaderOverrides.delete(urlKey);
  }
}

function resolveExtensionFetchOverride(urlKey, now = Date.now(), preferredTabId = -1) {
  const scopeMap = extensionFetchHeaderOverrides.get(urlKey);
  if (!(scopeMap instanceof Map) || scopeMap.size === 0) return null;
  let best = null;
  for (const [sk, entry] of scopeMap.entries()) {
    if (!entry || entry.expiresAt <= now) {
      scopeMap.delete(sk);
      continue;
    }
    if (preferredTabId >= 0 && entry.tabId === preferredTabId) {
      if (!best || best.tabId !== preferredTabId || (entry.registeredAt || 0) >= (best.registeredAt || 0)) {
        best = entry;
      }
    } else if (!best || (best.tabId !== preferredTabId && (entry.registeredAt || 0) >= (best.registeredAt || 0))) {
      best = entry;
    }
  }
  if (scopeMap.size === 0) extensionFetchHeaderOverrides.delete(urlKey);
  return best;
}

function registerInPageVideoFetchOverride(url, headerSnapshot) {
  if (!url || !/^https?:/i.test(url) || isYouTubeDomain(url)) return '';
  const urlKey = normalizeUrlKey(url);
  const now = Date.now();
  for (const [k, v] of inPageVideoFetchOverrides.entries()) {
    if (v.expiresAt <= now) inPageVideoFetchOverrides.delete(k);
  }
  inPageVideoFetchOverrides.set(urlKey, {
    ...(headerSnapshot || {}),
    secFetchDest: 'video',
    expiresAt: now + 30 * 60 * 1000, // 30 minutes for large video files
  });
  return urlKey;
}

function unregisterInPageVideoFetchOverride(urlKey) {
  if (urlKey) inPageVideoFetchOverrides.delete(urlKey);
}

// Propagate header overrides & Referer/Origin context across 301/302/307/308 redirects
browser.webRequest.onBeforeRedirect.addListener(
  (details) => {
    if (!details || !details.url || !details.redirectUrl) return;
    if (isYouTubeDomain(details.redirectUrl)) return;
    const oldKey = normalizeUrlKey(details.url);
    const newKey = normalizeUrlKey(details.redirectUrl);
    const now = Date.now();

    const inPageOverride = inPageVideoFetchOverrides.get(oldKey);
    if (inPageOverride && inPageOverride.expiresAt > now) {
      inPageVideoFetchOverrides.set(newKey, {
        ...inPageOverride,
        expiresAt: now + 30 * 60 * 1000,
      });
    }

    const extScopeMap = extensionFetchHeaderOverrides.get(oldKey);
    if (extScopeMap instanceof Map && extScopeMap.size > 0) {
      let targetMap = extensionFetchHeaderOverrides.get(newKey);
      if (!(targetMap instanceof Map)) {
        targetMap = new Map();
        extensionFetchHeaderOverrides.set(newKey, targetMap);
      }
      for (const [sk, entry] of extScopeMap.entries()) {
        if (entry && entry.expiresAt > now) {
          targetMap.set(sk, {
            ...entry,
            expiresAt: now + DOWNLOAD_CTX_TTL_MS,
          });
        }
      }
    }

    const ctx = activeDownloadContexts.get(oldKey);
    if (ctx && ctx.expiresAt > now) {
      activeDownloadContexts.set(newKey, {
        ...ctx,
        expiresAt: now + DOWNLOAD_CTX_TTL_MS,
      });
    }
  },
  { urls: ['<all_urls>'] }
);

function recordCapturedMediaHeaders(details) {
  if (!details || details.tabId < 0 || !details.url || !/^https?:/i.test(details.url)) return;
  if (isYouTubeDomain(details.url)) return;

  const urlKey = normalizeUrlKey(details.url);
  if (inPageVideoFetchOverrides.has(urlKey)) return; // Do not overwrite authentic <video> headers with our own Range fetch

  const tabMap = tabMediaMap.get(details.tabId);
  const isKnownMedia = Boolean(tabMap && tabMap.has(urlKey));

  if (!isKnownMedia && details.type !== 'media' && !MEDIA_HEADER_CAPTURE_URL_RE.test(details.url)) return;

  const snapshot = {
    referer: '',
    origin: '',
    hasOrigin: false,
    userAgent: '',
    cookie: '',
    authorization: '',
    accept: '',
    acceptLanguage: '',
    secFetchSite: '',
    secFetchMode: '',
    secFetchDest: '',
    extraHeaders: {},
    tabId: details.tabId,
    timestamp: Date.now(),
  };

  for (const h of details.requestHeaders) {
    if (!h || !h.name || typeof h.value !== 'string') continue;
    const lower = h.name.toLowerCase();
    if (lower === 'referer') snapshot.referer = h.value;
    else if (lower === 'origin') {
      if (!h.value.startsWith('moz-extension://')) {
        snapshot.origin = h.value;
        snapshot.hasOrigin = true;
      }
    } else if (lower === 'user-agent') snapshot.userAgent = h.value;
    else if (lower === 'cookie') snapshot.cookie = h.value;
    else if (lower === 'accept') snapshot.accept = h.value;
    else if (lower === 'accept-language') snapshot.acceptLanguage = h.value;
    else if (lower === 'sec-fetch-site') snapshot.secFetchSite = h.value;
    else if (lower === 'sec-fetch-mode') snapshot.secFetchMode = h.value;
    else if (lower === 'sec-fetch-dest') snapshot.secFetchDest = h.value;
    else if (lower === 'authorization') {
      snapshot.authorization = h.value;
      snapshot.extraHeaders[h.name] = h.value;
    } else if (lower.startsWith('x-')) {
      snapshot.extraHeaders[h.name] = h.value;
    }
  }

  if (capturedHeadersByUrl.size >= MAX_CAPTURED_HEADER_URLS) {
    const oldestKey = capturedHeadersByUrl.keys().next().value;
    if (oldestKey) capturedHeadersByUrl.delete(oldestKey);
  }
  capturedHeadersByUrl.set(urlKey, snapshot);

  // Also keep host-level merged headers for child playlists & segments on this tab
  try {
    const host = new URL(details.url).hostname.toLowerCase();
    const hostKey = `${details.tabId}|${host}`;
    const prev = tabStreamAuthHeaders.get(hostKey) || { extraHeaders: {} };
    tabStreamAuthHeaders.set(hostKey, {
      referer: snapshot.referer || prev.referer || '',
      origin: snapshot.origin || prev.origin || '',
      hasOrigin: Boolean(snapshot.hasOrigin || prev.hasOrigin),
      userAgent: snapshot.userAgent || prev.userAgent || '',
      cookie: snapshot.cookie || prev.cookie || '',
      authorization: snapshot.authorization || prev.authorization || '',
      accept: snapshot.accept || prev.accept || '',
      acceptLanguage: snapshot.acceptLanguage || prev.acceptLanguage || '',
      secFetchSite: snapshot.secFetchSite || prev.secFetchSite || '',
      secFetchMode: snapshot.secFetchMode || prev.secFetchMode || '',
      secFetchDest: snapshot.secFetchDest || prev.secFetchDest || '',
      extraHeaders: { ...(prev.extraHeaders || {}), ...snapshot.extraHeaders },
    });
  } catch (_) {
    // ignore
  }
}

function lookupCapturedHeaders(url, tabId = -1) {
  const result = {
    referer: '',
    origin: '',
    hasOrigin: false,
    userAgent: '',
    cookie: '',
    authorization: '',
    accept: '',
    acceptLanguage: '',
    secFetchSite: '',
    secFetchMode: '',
    secFetchDest: '',
    extraHeaders: {},
  };

  if (url && /^https?:/i.test(url)) {
    const exact = capturedHeadersByUrl.get(normalizeUrlKey(url));
    if (exact) {
      result.referer = exact.referer || '';
      result.origin = exact.origin || '';
      result.hasOrigin = Boolean(exact.hasOrigin);
      result.userAgent = exact.userAgent || '';
      result.cookie = exact.cookie || '';
      result.authorization = exact.authorization || '';
      result.accept = exact.accept || '';
      result.acceptLanguage = exact.acceptLanguage || '';
      result.secFetchSite = exact.secFetchSite || '';
      result.secFetchMode = exact.secFetchMode || '';
      result.secFetchDest = exact.secFetchDest || '';
      result.extraHeaders = { ...(exact.extraHeaders || {}) };
    }

    if (tabId >= 0) {
      try {
        const host = new URL(url).hostname.toLowerCase();
        const hostSnap = tabStreamAuthHeaders.get(`${tabId}|${host}`);
        if (hostSnap) {
          if (!result.referer && hostSnap.referer) result.referer = hostSnap.referer;
          if (!result.origin && hostSnap.origin) {
            result.origin = hostSnap.origin;
            result.hasOrigin = Boolean(hostSnap.hasOrigin);
          }
          if (!result.userAgent && hostSnap.userAgent) result.userAgent = hostSnap.userAgent;
          if (!result.cookie && hostSnap.cookie) result.cookie = hostSnap.cookie;
          if (!result.authorization && hostSnap.authorization) result.authorization = hostSnap.authorization;
          if (!result.accept && hostSnap.accept) result.accept = hostSnap.accept;
          if (!result.acceptLanguage && hostSnap.acceptLanguage) result.acceptLanguage = hostSnap.acceptLanguage;
          if (!result.secFetchSite && hostSnap.secFetchSite) result.secFetchSite = hostSnap.secFetchSite;
          if (!result.secFetchMode && hostSnap.secFetchMode) result.secFetchMode = hostSnap.secFetchMode;
          if (!result.secFetchDest && hostSnap.secFetchDest) result.secFetchDest = hostSnap.secFetchDest;
          result.extraHeaders = { ...(hostSnap.extraHeaders || {}), ...result.extraHeaders };
        }
      } catch (_) {
        // ignore
      }
    }
  }
  return result;
}

// Tier-1 Header Interceptor:
// - Captures 100% of real player headers for tabId >= 0
// - Intercepts tabId === -1 (background.js fetch()) & downloads, strips Origin: moz-extension://...,
//   and overrides Referer, Origin, User-Agent, Cookie, Authorization, Sec-Fetch-*, and X-* headers!
browser.webRequest.onBeforeSendHeaders.addListener(
  (details) => {
    if (!details || !details.url || !Array.isArray(details.requestHeaders)) return;

    // Skip local companion bridge requests
    if (details.url.startsWith(getBridgeBaseUrl())) return;

    // 1. Capture exact headers Firefox's video player sends on normal tab media requests + track Range: bytes=0- playback start!
    if (details.tabId >= 0) {
      recordCapturedMediaHeaders(details);
      const rangeHdr = details.requestHeaders.find((h) => h && h.name && h.name.toLowerCase() === 'range');
      if (rangeHdr && /^\s*bytes\s*=\s*0\s*-/i.test(String(rangeHdr.value || ''))) {
        const fKey = makeFrameKey(details.tabId, details.frameId);
        const uKey = normalizeUrlKey(details.url);
        const nowTs = Date.now();
        rangeStartMediaSignals.set(`${fKey}|${uKey}`, nowTs);
        if (rangeStartMediaSignals.size > 600) {
          const oldest = rangeStartMediaSignals.keys().next().value;
          if (oldest) rangeStartMediaSignals.delete(oldest);
        }
        const fMap = frameMediaMap.get(fKey);
        if (fMap && fMap.has(uKey)) {
          const entry = fMap.get(uKey);
          entry.hasRangeZero = true;
          entry.lastActivePlaybackAt = nowTs;
        }
        const tMap = tabMediaMap.get(details.tabId);
        if (tMap && tMap.has(uKey)) {
          const entry = tMap.get(uKey);
          entry.hasRangeZero = true;
          entry.lastActivePlaybackAt = nowTs;
        }
      }
    }

    // 2. Never rewrite YouTube / googlevideo.com headers
    if (isYouTubeDomain(details.url)) return;

    const urlKey = normalizeUrlKey(details.url);
    const now = Date.now();

    // Priority 0: In-Page Sequential Range Fetch override (forces Sec-Fetch-Dest: video & preserves Range/Referer/Origin/Cookie)
    const inPageOverride = inPageVideoFetchOverrides.get(urlKey);
    if (inPageOverride) {
      if (inPageOverride.expiresAt <= now) {
        inPageVideoFetchOverrides.delete(urlKey);
      } else {
        let hasReferer = false;
        let hasCookie = false;
        let hasOrigin = false;
        let hasSecSite = false;
        let hasSecMode = false;

        const headers = [];
        for (const h of details.requestHeaders) {
          if (!h || !h.name) continue;
          const lower = h.name.toLowerCase();
          // Always strip moz-extension:// Origin
          if (lower === 'origin' && String(h.value || '').startsWith('moz-extension://')) {
            continue;
          }
          // Replace Sec-Fetch-Dest (fetch() sets "empty") with "video"
          if (lower === 'sec-fetch-dest') {
            continue;
          }
          if (lower === 'referer' && h.value) hasReferer = true;
          if (lower === 'cookie' && h.value) hasCookie = true;
          if (lower === 'origin' && h.value) hasOrigin = true;
          if (lower === 'sec-fetch-site' && h.value) hasSecSite = true;
          if (lower === 'sec-fetch-mode' && h.value) hasSecMode = true;
          headers.push(h);
        }

        // Enforce Sec-Fetch-Dest: video
        headers.push({ name: 'Sec-Fetch-Dest', value: 'video' });
        if (!hasSecSite && inPageOverride.secFetchSite) {
          headers.push({ name: 'Sec-Fetch-Site', value: inPageOverride.secFetchSite });
        }
        if (!hasSecMode && inPageOverride.secFetchMode) {
          headers.push({ name: 'Sec-Fetch-Mode', value: inPageOverride.secFetchMode });
        }
        if (!hasReferer && inPageOverride.referer) {
          headers.push({ name: 'Referer', value: inPageOverride.referer });
        }
        if (!hasOrigin && inPageOverride.hasOrigin && inPageOverride.origin && !inPageOverride.origin.startsWith('moz-extension://')) {
          headers.push({ name: 'Origin', value: inPageOverride.origin });
        }
        if (!hasCookie && inPageOverride.cookie) {
          headers.push({ name: 'Cookie', value: inPageOverride.cookie });
        }
        if (inPageOverride.extraHeaders) {
          const existingNames = new Set(headers.map((x) => (x.name || '').toLowerCase()));
          for (const [k, v] of Object.entries(inPageOverride.extraHeaders)) {
            if (k && typeof v === 'string' && v && !existingNames.has(k.toLowerCase())) {
              headers.push({ name: k, value: v });
            }
          }
        }
        return { requestHeaders: headers };
      }
    }

    // Priority A: Scoped full header override for background.js fetch() (including tabId === -1)
    const fullOverride = resolveExtensionFetchOverride(urlKey, now, details.tabId);
    if (fullOverride) {
      {
        const replaceSet = new Set([
          'origin',
          'referer',
          'user-agent',
          'cookie',
          'authorization',
          'sec-fetch-site',
          'sec-fetch-mode',
          'sec-fetch-dest',
        ]);
        if (fullOverride.accept) replaceSet.add('accept');
        if (fullOverride.acceptLanguage) replaceSet.add('accept-language');
        if (fullOverride.range) replaceSet.add('range');
        if (fullOverride.extraHeaders) {
          for (const k of Object.keys(fullOverride.extraHeaders)) {
            replaceSet.add(k.toLowerCase());
          }
        }

        const headers = details.requestHeaders.filter((h) => {
          const lower = (h.name || '').toLowerCase();
          // Always strip moz-extension:// Origin!
          if (lower === 'origin' && String(h.value || '').startsWith('moz-extension://')) {
            return false;
          }
          if (lower === 'cookie' && !fullOverride.cookie) {
            return true; // Preserve Firefox's native cookie jar if snapshot didn't override cookie
          }
          if (lower === 'user-agent' && !fullOverride.userAgent) {
            return true;
          }
          return !replaceSet.has(lower);
        });

        if (fullOverride.referer) headers.push({ name: 'Referer', value: fullOverride.referer });
        if (fullOverride.origin && !fullOverride.origin.startsWith('moz-extension://')) {
          headers.push({ name: 'Origin', value: fullOverride.origin });
        }
        if (fullOverride.userAgent) headers.push({ name: 'User-Agent', value: fullOverride.userAgent });
        if (fullOverride.cookie) headers.push({ name: 'Cookie', value: fullOverride.cookie });
        if (fullOverride.accept) headers.push({ name: 'Accept', value: fullOverride.accept });
        if (fullOverride.acceptLanguage) headers.push({ name: 'Accept-Language', value: fullOverride.acceptLanguage });
        if (fullOverride.range) headers.push({ name: 'Range', value: fullOverride.range });

        // Replay exact Sec-Fetch-* headers (forcing Sec-Fetch-Dest: video for video streams)
        headers.push({ name: 'Sec-Fetch-Site', value: fullOverride.secFetchSite || 'cross-site' });
        headers.push({ name: 'Sec-Fetch-Mode', value: fullOverride.secFetchMode || 'cors' });
        headers.push({
          name: 'Sec-Fetch-Dest',
          value: fullOverride.forceVideoDest ? 'video' : (fullOverride.secFetchDest || 'video'),
        });

        if (fullOverride.authorization && !(fullOverride.extraHeaders && fullOverride.extraHeaders.Authorization)) {
          headers.push({ name: 'Authorization', value: fullOverride.authorization });
        }
        if (fullOverride.extraHeaders) {
          for (const [k, v] of Object.entries(fullOverride.extraHeaders)) {
            if (k && typeof v === 'string' && v) {
              headers.push({ name: k, value: v });
            }
          }
        }

        return { requestHeaders: headers };
      }
    }

    // Priority B: Standard download context (downloads.download) + strip any accidental moz-extension:// Origin on tabId === -1
    const ctx = activeDownloadContexts.get(urlKey);
    if (!ctx) {
      if (details.tabId === -1) {
        const hasMozOrigin = details.requestHeaders.some(
          (h) => (h.name || '').toLowerCase() === 'origin' && String(h.value || '').startsWith('moz-extension://')
        );
        if (hasMozOrigin) {
          return {
            requestHeaders: details.requestHeaders.filter(
              (h) => !((h.name || '').toLowerCase() === 'origin' && String(h.value || '').startsWith('moz-extension://'))
            ),
          };
        }
      }
      return;
    }

    if (ctx.expiresAt <= now) {
      activeDownloadContexts.delete(urlKey);
      return;
    }

    const overrideNames = new Set(['referer', 'origin']);
    if (ctx.extraHeaders) {
      for (const name of Object.keys(ctx.extraHeaders)) {
        overrideNames.add(name.toLowerCase());
      }
    }

    const filtered = details.requestHeaders.filter((h) => {
      const name = (h.name || '').toLowerCase();
      return !overrideNames.has(name);
    });

    if (ctx.referer) {
      filtered.push({ name: 'Referer', value: ctx.referer });
    }
    if (ctx.origin && !ctx.origin.startsWith('moz-extension://')) {
      filtered.push({ name: 'Origin', value: ctx.origin });
    }
    if (ctx.extraHeaders) {
      for (const [k, v] of Object.entries(ctx.extraHeaders)) {
        if (k && typeof v === 'string' && v) {
          filtered.push({ name: k, value: v });
        }
      }
    }

    return { requestHeaders: filtered };
  },
  { urls: ['<all_urls>'] },
  ['blocking', 'requestHeaders']
);

// ---------------------------------------------------------------------------
// MIME, URL, HLS & Filename Helpers
// ---------------------------------------------------------------------------

function normalizeUrlKey(rawUrl) {
  try {
    const u = new URL(rawUrl);
    u.hash = '';
    return u.href;
  } catch (_) {
    return String(rawUrl || '').split('#')[0];
  }
}

function isHlsUrl(url, mimeType = '', format = '') {
  const mime = (mimeType || '').split(';')[0].trim().toLowerCase();
  if (
    mime === 'application/vnd.apple.mpegurl' ||
    mime === 'application/x-mpegurl' ||
    mime === 'audio/mpegurl' ||
    mime === 'audio/x-mpegurl' ||
    mime === 'application/mpegurl'
  ) {
    return true;
  }
  if ((format || '').toUpperCase() === 'HLS' || (format || '').toUpperCase() === 'M3U8') {
    return true;
  }
  if (url && /^https?:/i.test(url)) {
    try {
      const u = new URL(url);
      if (/\.m3u8$/i.test(u.pathname)) return true;
      if (/\.m3u8(?:$|[&#])/i.test(url)) return true;
    } catch (_) {
      if (/\.m3u8(?:$|\?)/i.test(url)) return true;
    }
  }
  return false;
}

function isMediaSegmentUrl(url, mimeType = '') {
  const mime = (mimeType || '').split(';')[0].trim().toLowerCase();
  if (mime === 'video/mp2t' || mime === 'video/iso.segment') return true;
  if (url && /^https?:/i.test(url)) {
    try {
      const pathname = new URL(url).pathname;
      if (/\.(?:ts|m4s)$/i.test(pathname)) return true;
    } catch (_) {
      // ignore
    }
  }
  return false;
}

function isDashManifestUrl(url, mimeType = '', format = '') {
  const mime = (mimeType || '').split(';')[0].trim().toLowerCase();
  if (mime === 'application/dash+xml') return true;
  if ((format || '').toUpperCase() === 'MPD') return true;
  if (url && /^https?:/i.test(url)) {
    try {
      const u = new URL(url);
      if (/\.mpd$/i.test(u.pathname) || /\.mpd(?:$|[?#&])/i.test(url)) return true;
    } catch (_) {
      if (/\.mpd(?:$|\?)/i.test(url)) return true;
    }
  }
  return false;
}

const STATIC_NON_STREAM_EXT_RE = /\.(?:js|mjs|cjs|css|html|htm|php|asp|aspx|jsp|json|xml|png|jpe?g|webp|gif|svg|avif|bmp|ico|woff2?|ttf|otf|eot|map|vtt|srt|ass|txt|pdf|zip)(?:$|\?)/i;
const STREAM_KEYWORD_RE = /(?:m3u8|mpd|playlist|master|hls|manifest|stream)/i;
const IGNORED_STREAM_MIMES = [
  'text/html',
  'text/css',
  'application/javascript',
  'text/javascript',
  'application/x-javascript',
  'application/json',
  'image/',
  'font/',
];

function isPotentialExtensionlessStream(rawContentType, url) {
  if (!url || !/^https?:/i.test(url)) return false;
  if (isYouTubeDomain(url)) return false;
  if (isBlockedFacebookStaticUrl(url) || isFbcdnUrl(url)) return false;
  if (!STREAM_KEYWORD_RE.test(url)) return false;

  // Exclude manifest.json, hls.min.js, images, fonts, subtitles, HTML pages
  try {
    const u = new URL(url);
    if (STATIC_NON_STREAM_EXT_RE.test(u.pathname)) return false;
  } catch (_) {
    return false;
  }

  const mime = (rawContentType || '').split(';')[0].trim().toLowerCase();
  if (mime) {
    for (const bad of IGNORED_STREAM_MIMES) {
      if (mime === bad || mime.startsWith(bad)) return false;
    }
  }

  return (
    !mime ||
    mime === 'text/plain' ||
    mime === 'application/octet-stream' ||
    mime === 'binary/octet-stream' ||
    mime.includes('mpegurl') ||
    mime.includes('dash') ||
    mime.startsWith('video/')
  );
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

function isFacebookDomain(rawUrl) {
  if (!rawUrl || !/^https?:/i.test(rawUrl)) return false;
  try {
    const h = new URL(rawUrl).hostname.toLowerCase();
    return (
      h === 'facebook.com' ||
      h.endsWith('.facebook.com') ||
      h === 'fb.watch' ||
      h.endsWith('.fb.watch') ||
      h === 'fb.com' ||
      h.endsWith('.fb.com')
    );
  } catch (_) {
    return false;
  }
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

function assertValidBinaryMediaContentType(rawContentType, label = 'media') {
  const mime = String(rawContentType || '').split(';')[0].trim().toLowerCase();
  if (!mime) return;
  if (
    mime.startsWith('text/') ||
    mime.includes('html') ||
    mime.includes('json') ||
    mime.includes('javascript') ||
    mime.includes('ecmascript') ||
    mime.includes('xml') ||
    mime.startsWith('image/') ||
    mime.startsWith('font/')
  ) {
    throw new Error(`Dữ liệu ${label} trả về không phải binary media hợp lệ (Content-Type: ${mime})`);
  }
}

function assertValidBinaryMediaBytes(bytes, label = 'media') {
  if (!bytes || bytes.byteLength < 8) {
    throw new Error(`Dữ liệu ${label} quá ngắn hoặc rỗng (${bytes ? bytes.byteLength : 0} bytes)`);
  }
  const sampleLen = Math.min(bytes.byteLength, 128);
  let start = 0;
  if (sampleLen >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    start = 3;
  }
  while (
    start < sampleLen &&
    (bytes[start] === 0x20 || bytes[start] === 0x09 || bytes[start] === 0x0a || bytes[start] === 0x0d)
  ) {
    start++;
  }
  if (start >= sampleLen) {
    throw new Error(`Dữ liệu ${label} không phải binary media hợp lệ`);
  }
  let headStr = '';
  for (let i = start; i < sampleLen; i++) {
    const b = bytes[i];
    headStr += (b >= 0x20 && b <= 0x7e) || b === 0x09 || b === 0x0a || b === 0x0d ? String.fromCharCode(b) : '\x00';
  }
  const lower = headStr.toLowerCase();
  if (
    lower.startsWith('<!doctype') ||
    lower.startsWith('<html') ||
    lower.startsWith('<head') ||
    lower.startsWith('<body') ||
    lower.startsWith('<script') ||
    lower.startsWith('<?xml') ||
    lower.startsWith('<svg') ||
    lower.startsWith('for (;;);') ||
    lower.startsWith('for(;;);') ||
    lower.startsWith('{"') ||
    lower.startsWith('[{') ||
    lower.startsWith('/*') ||
    lower.startsWith('//') ||
    lower.startsWith('var ') ||
    lower.startsWith('function ') ||
    lower.startsWith('window.') ||
    lower.startsWith('self.')
  ) {
    throw new Error(`Dữ liệu ${label} trả về HTML/JSON/text thay vì binary media hợp lệ`);
  }
  if ((headStr[0] === '{' || headStr[0] === '[' || headStr[0] === '<') && !headStr.includes('\x00')) {
    throw new Error(`Dữ liệu ${label} trả về HTML/JSON/text thay vì binary media hợp lệ`);
  }
}

/**
 * Strip `bytestart` and `byteend` range query params from Facebook fbcdn.net DASH URLs
 * (analogous to stripGoogleVideoFragmentParams for YouTube) to get full-stream URLs.
 */
function stripFacebookRangeParams(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string' || !/^https?:/i.test(rawUrl)) return rawUrl || '';
  try {
    const u = new URL(rawUrl);
    const toDelete = [];
    for (const key of u.searchParams.keys()) {
      const lower = key.toLowerCase();
      if (lower === 'bytestart' || lower === 'byteend') {
        toDelete.push(key);
      }
    }
    for (const k of toDelete) {
      u.searchParams.delete(k);
    }
    return u.href;
  } catch (_) {
    return rawUrl;
  }
}

function decodeFacebookEfgTag(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const efg = u.searchParams.get('efg');
    if (!efg) return null;
    const normalized = efg.replace(/-/g, '+').replace(/_/g, '/');
    const pad = normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4));
    const jsonStr = atob(normalized + pad);
    const parsed = JSON.parse(jsonStr);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (_) {
    return null;
  }
}

function parseFacebookCdnStream(rawUrl, details, rawContentType = '') {
  if (!isFbcdnUrl(rawUrl)) return null;
  if (isBlockedFacebookStaticUrl(rawUrl)) return null;
  if (!isFacebookMediaCdnUrl(rawUrl)) return null;

  const mime = (rawContentType || '').split(';')[0].trim().toLowerCase();
  // Explicitly reject static/text/HTML/JSON/script/image/font assets from fbcdn.net
  if (
    mime &&
    (mime.startsWith('text/') ||
      mime.startsWith('image/') ||
      mime.startsWith('font/') ||
      mime.includes('json') ||
      mime.includes('javascript') ||
      mime.includes('ecmascript') ||
      mime.includes('html') ||
      mime.includes('xml'))
  ) {
    return null;
  }
  if (/\.(?:jpg|jpeg|png|webp|gif|svg|ico|css|js|mjs|json|html|htm|php|woff2?|ttf|otf|map)(?:$|\?)/i.test(rawUrl)) {
    return null;
  }

  const isKnownMediaMime = mime.startsWith('video/') || mime.startsWith('audio/');
  const hasDashHints = /(?:[?&](?:efg|bytestart|byteend)=|\.mp4(?:$|\?)|\.m4a(?:$|\?))/i.test(rawUrl);
  const isOctetDash = (!mime || mime === 'application/octet-stream' || mime === 'binary/octet-stream') && hasDashHints;

  if (!isKnownMediaMime && !isOctetDash) return null;

  const cleanUrl = stripFacebookRangeParams(rawUrl);
  const efgObj = decodeFacebookEfgTag(cleanUrl);
  const vencodeTag = String((efgObj && (efgObj.vencode_tag || efgObj.tag)) || '').toLowerCase();

  let isAudio = false;
  if (mime.startsWith('audio/')) {
    isAudio = true;
  } else if (vencodeTag) {
    if (/(?:audio|aac|opus|heaac|_audio\b|dash_.*_a\b|baseline_audio)/i.test(vencodeTag)) {
      isAudio = true;
    }
  } else if (/(?:[/?&_](?:audio|dash_audio)[/?&_=.]|\.m4a(?:$|\?))/i.test(cleanUrl)) {
    isAudio = true;
  }

  let qualityLabel = '';
  if (isAudio) {
    qualityLabel = 'Audio';
  } else if (vencodeTag) {
    const resMatch = vencodeTag.match(/(2160|1440|1080|720|540|480|360|240)p/i);
    if (resMatch) qualityLabel = `${resMatch[1]}p`;
    else if (/\bhd\b|_hd\b|high/i.test(vencodeTag)) qualityLabel = 'HD';
    else if (/\bsd\b|_sd\b/i.test(vencodeTag)) qualityLabel = 'SD';
  }

  const size = parseHeaderSize(details && details.responseHeaders ? details.responseHeaders : []);
  const nowTs = Date.now();
  const isWebm = mime.includes('webm');
  const format = isAudio ? (isWebm ? 'WEBA' : 'M4A') : (isWebm ? 'WEBM' : 'MP4');
  const ext = isAudio ? (isWebm ? 'webm' : 'm4a') : (isWebm ? 'webm' : 'mp4');
  const effectiveMime = isAudio
    ? (isWebm ? 'audio/webm' : 'audio/mp4')
    : (isWebm ? 'video/webm' : 'video/mp4');

  return {
    url: cleanUrl,
    dedupeKey: normalizeUrlKey(cleanUrl),
    mediaType: isAudio ? 'AUD' : 'VID',
    format,
    ext,
    mimeType: effectiveMime,
    size,
    qualityLabel,
    isHls: false,
    isDashManifest: false,
    isSegment: false,
    isYouTube: false,
    isFacebookStream: true,
    fbTrack: isAudio ? 'audio' : 'video',
    frameId: details && typeof details.frameId === 'number' ? details.frameId : 0,
    requestReferer: (details && (details.documentUrl || details.originUrl)) || 'https://www.facebook.com/',
    source: 'FB-DASH',
    timestamp: nowTs,
    capturedAt: nowTs,
  };
}

function classifyMimeType(rawContentType, url) {
  const mime = (rawContentType || '').split(';')[0].trim().toLowerCase();

  if (isHlsUrl(url, mime)) {
    return {
      mimeType: mime && mime.includes('mpegurl') ? mime : 'application/vnd.apple.mpegurl',
      mediaType: 'VID',
      format: 'HLS',
      ext: 'm3u8',
      isHls: true,
      isDashManifest: false,
    };
  }

  if (isDashManifestUrl(url, mime)) {
    return {
      mimeType: 'application/dash+xml',
      mediaType: 'VID',
      format: 'DASH',
      ext: 'mpd',
      isHls: false,
      isDashManifest: true,
    };
  }

  if (isPotentialExtensionlessStream(mime, url)) {
    const looksDash = /mpd|dash/i.test(url);
    return {
      mimeType: mime || (looksDash ? 'application/dash+xml' : 'application/vnd.apple.mpegurl'),
      mediaType: 'VID',
      format: looksDash ? 'DASH' : 'HLS',
      ext: looksDash ? 'mpd' : 'm3u8',
      isHls: !looksDash,
      isDashManifest: looksDash,
      isHeuristicStream: true,
    };
  }

  if (!mime) return null;
  if (SKIPPED_MIME_TYPES.has(mime)) return null;

  if (MIME_MAP[mime]) {
    return { mimeType: mime, ...MIME_MAP[mime] };
  }

  let mediaType = null;
  if (mime.startsWith('video/')) mediaType = 'VID';
  else if (mime.startsWith('audio/')) mediaType = 'AUD';
  else if (mime.startsWith('image/')) mediaType = 'IMG';
  else return null;

  const subtype = (mime.split('/')[1] || '').split('+')[0].replace(/^x-/, '');
  const cleanSub = subtype.replace(/[^a-z0-9]/g, '');
  let ext = cleanSub || (mediaType === 'VID' ? 'mp4' : mediaType === 'AUD' ? 'mp3' : 'jpg');
  if (ext === 'jpeg') ext = 'jpg';
  if (ext === 'mpeg' && mediaType === 'AUD') ext = 'mp3';

  if (!cleanSub || cleanSub === 'octetstream') {
    const urlExt = extractExtensionFromUrl(url);
    if (urlExt) ext = urlExt;
  }

  return {
    mimeType: mime,
    mediaType,
    format: ext.toUpperCase(),
    ext,
    isHls: false,
  };
}

function extractExtensionFromUrl(rawUrl) {
  if (!rawUrl || rawUrl.startsWith('blob:') || rawUrl.startsWith('data:')) return null;
  try {
    const u = new URL(rawUrl);
    const qFmt = (u.searchParams.get('format') || u.searchParams.get('fm') || u.searchParams.get('ext') || '')
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '');
    if (qFmt && qFmt.length >= 2 && qFmt.length <= 5) {
      return qFmt === 'jpeg' ? 'jpg' : qFmt;
    }
    const pathname = u.pathname || '';
    const match = pathname.match(/\.([a-z0-9]{2,5})$/i);
    if (match) {
      const ext = match[1].toLowerCase();
      if (['jpg', 'jpeg', 'png', 'webp', 'gif', 'avif', 'svg', 'bmp', 'mp4', 'webm', 'mov', 'ogv', 'mkv', 'm4v', 'm3u8', 'ts', 'mp3', 'm4a', 'wav', 'ogg', 'opus', 'flac', 'aac', 'weba'].includes(ext)) {
        return ext === 'jpeg' ? 'jpg' : ext;
      }
    }
  } catch (_) {
    // Invalid URL
  }
  return null;
}

function parseContentRangeHeader(responseHeaders) {
  if (!Array.isArray(responseHeaders)) return null;
  for (const h of responseHeaders) {
    if ((h.name || '').toLowerCase() === 'content-range' && h.value) {
      const m = String(h.value).trim().match(/^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i);
      if (m) {
        const start = parseInt(m[1], 10);
        const end = parseInt(m[2], 10);
        const total = m[3] === '*' ? 0 : parseInt(m[3], 10);
        if (Number.isFinite(start) && Number.isFinite(end) && end >= start) {
          return { start, end, total: Number.isFinite(total) ? total : 0 };
        }
      }
    }
  }
  return null;
}

function parseHeaderSize(responseHeaders) {
  let contentLength = null;
  let contentRangeTotal = null;

  for (const h of responseHeaders) {
    const name = (h.name || '').toLowerCase();
    const val = (h.value || '').trim();
    if (name === 'content-length') {
      const parsed = parseInt(val, 10);
      if (!Number.isNaN(parsed) && parsed >= 0) {
        contentLength = parsed;
      }
    } else if (name === 'content-range') {
      const m = val.match(/\/(\d+)$/);
      if (m) {
        const total = parseInt(m[1], 10);
        if (!Number.isNaN(total) && total >= 0) {
          contentRangeTotal = total;
        }
      }
    }
  }

  return contentRangeTotal !== null ? contentRangeTotal : contentLength;
}

function sanitizeSegment(str, maxLen = 48, fallback = 'media') {
  if (!str || typeof str !== 'string') return fallback;
  let cleaned = str
    .normalize('NFC')
    .replace(/[<>:"/\\|?*\x00-\x1F\x7F]/g, ' ')
    .replace(/\s+/g, '_')
    .replace(/[_]{2,}/g, '_')
    .replace(/^[\s._-]+|[\s._-]+$/g, '');

  if (cleaned.length > maxLen) {
    cleaned = cleaned.slice(0, maxLen).replace(/[\s._-]+$/g, '');
  }

  if (!cleaned || RESERVED_WIN_NAMES.test(cleaned)) {
    return fallback;
  }
  return cleaned;
}

function formatTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}_` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  );
}

function resolveExtension({ ext, mimeType, format, url, mediaType }) {
  if (ext && /^[a-z0-9]{2,5}$/i.test(ext)) {
    const lower = ext.toLowerCase();
    return lower === 'jpeg' ? 'jpg' : lower;
  }
  if (mimeType) {
    const info = classifyMimeType(mimeType, url);
    if (info && info.ext) return info.ext;
  }
  if (format && /^[a-z0-9]{2,5}$/i.test(format)) {
    const lower = format.toLowerCase();
    if (lower !== 'img' && lower !== 'vid' && lower !== 'aud' && lower !== 'hls') {
      return lower === 'jpeg' ? 'jpg' : lower;
    }
  }
  const fromUrl = extractExtensionFromUrl(url);
  if (fromUrl) return fromUrl;

  if (mediaType === 'VID') return 'mp4';
  if (mediaType === 'AUD') return 'mp3';
  return 'jpg';
}

function buildCleanFilename({ pageUrl, pageTitle, url, ext, mimeType, format, mediaType, batchIndex, qualityLabel }) {
  let domain = 'web';
  const candidateUrl = pageUrl || url || '';
  try {
    if (candidateUrl && /^https?:/i.test(candidateUrl)) {
      domain = new URL(candidateUrl).hostname.replace(/^www\./i, '');
    }
  } catch (_) {
    // keep default
  }

  const safeDomain = sanitizeSegment(domain, 32, 'web');
  const safeTitle = sanitizeSegment(pageTitle, 48, 'media');
  const qTag = qualityLabel ? `_${sanitizeSegment(qualityLabel, 12, '')}` : '';
  const ts = formatTimestamp(new Date());
  const suffix = typeof batchIndex === 'number' ? `_${String(batchIndex + 1).padStart(2, '0')}` : '';
  const safeExt = resolveExtension({ ext, mimeType, format, url, mediaType });

  const tpl = appSettings.filenameTemplate || 'domain_title_time';
  let baseName;
  if (tpl === 'title_only') {
    baseName = `${safeTitle}${qTag}${suffix}.${safeExt}`;
  } else if (tpl === 'title_time') {
    baseName = `${safeTitle}${qTag}_${ts}${suffix}.${safeExt}`;
  } else {
    baseName = `${safeDomain}_${safeTitle}${qTag}_${ts}${suffix}.${safeExt}`;
  }

  const sub = sanitizeSubfolderPath(appSettings.customSubfolder || '');
  return sub ? `${sub}/${baseName}` : baseName;
}

function formatDownloadErrorShort(rawError) {
  const code = String(rawError || 'UNKNOWN').toUpperCase();
  if (code.includes('403') || code.includes('FORBIDDEN')) return 'Lỗi 403 (Bị chặn quyền truy cập / link hết hạn)';
  if (code.includes('404') || code.includes('NOT_FOUND')) return 'Lỗi 404 (Không tìm thấy tệp)';
  if (code.includes('NETWORK') || code.includes('SERVER_FAILED')) return `Lỗi mạng (${rawError})`;
  if (code.includes('TIMEOUT')) return 'Lỗi mạng (Hết thời gian chờ)';
  if (code.includes('USER_CANCELED')) return 'Đã hủy tải xuống';
  return String(rawError || 'Tải xuống thất bại');
}

function buildErrorDiagnostics({
  frameId = 0,
  isSwHls = false,
  swStatus = '',
  swInfo = '',
  cascadeTrace = [],
  targetUrl = '',
} = {}) {
  const normalizedSw = String(swStatus || swInfo || 'unknown');
  const normalizedTrace =
    Array.isArray(cascadeTrace) && cascadeTrace.length > 0
      ? [...cascadeTrace]
      : ['(no cascade steps recorded)'];
  return {
    targetUrl: targetUrl || '',
    diagFrameId: typeof frameId === 'number' ? frameId : 0,
    diagIsSwHls: Boolean(isSwHls),
    swStatus: normalizedSw,
    swInfo: normalizedSw,
    cascadeTrace: normalizedTrace,
  };
}

// ---------------------------------------------------------------------------
// Network Sniffer: browser.webRequest.onHeadersReceived
// ---------------------------------------------------------------------------

browser.webRequest.onHeadersReceived.addListener(
  (details) => {
    try {
      if (details.tabId < 0) return;
      if (details.statusCode < 200 || details.statusCode >= 400) return;
      if (!details.responseHeaders || !details.url) return;
      if (!/^https?:/i.test(details.url)) return;

      const tabId = details.tabId;

      let rawContentType = '';
      let rawContentLength = 0;
      for (const h of details.responseHeaders) {
        const lname = (h.name || '').toLowerCase();
        if (lname === 'content-type') {
          rawContentType = h.value || '';
        } else if (lname === 'content-length') {
          const parsedCl = parseInt(h.value || '0', 10);
          if (!Number.isNaN(parsedCl) && parsedCl > 0) rawContentLength = parsedCl;
        }
      }

      // Record exact Content-Range byte offsets for active REC sessions (HTTP 206 MP4 / direct video capture)
      if (activeLiveCaptures.has(tabId) && !isYouTubeDomain(details.url) && !details.url.startsWith(getBridgeBaseUrl())) {
        const cr = parseContentRangeHeader(details.responseHeaders);
        const isVideoOrAudioCt = /^(?:video|audio)\//i.test(rawContentType);
        const is206 = details.statusCode === 206 && Boolean(cr);
        if (is206 || (details.statusCode === 200 && isVideoOrAudioCt)) {
          const nowTs = Date.now();
          if (liveCaptureRequestRanges.size > 400) {
            for (const [rid, entry] of liveCaptureRequestRanges.entries()) {
              if (nowTs - entry.ts > 120000) liveCaptureRequestRanges.delete(rid);
            }
          }
          liveCaptureRequestRanges.set(details.requestId, {
            start: cr ? cr.start : 0,
            end: cr ? cr.end : (rawContentLength > 0 ? rawContentLength - 1 : 0),
            total: cr && cr.total > 0 ? cr.total : rawContentLength,
            statusCode: details.statusCode,
            contentType: rawContentType,
            url: details.url,
            ts: nowTs,
          });
        }
      }

      // 1. Special handling for YouTube / googlevideo.com/videoplayback (including octet-stream, POST, & SABR application/vnd.yt-ump)
      if (isGoogleVideoPlaybackUrl(details.url)) {
        const ytItem = parseGoogleVideoStream(details.url, details, rawContentType);
        if (!ytItem) return;

        if (!ytItem.size && !ytItem.isSabrProtected) {
          const hSize = parseHeaderSize(details.responseHeaders);
          if (hSize && hSize > MIN_NETWORK_BYTES) ytItem.size = hSize;
        }

        if (ytItem.isSabrProtected) {
          const curYt = tabYouTubeMap.get(tabId) || { videoId: ytItem.youtubeVideoId || '', watchUrl: ytItem.youtubeWatchUrl || '', title: '' };
          curYt.isSabrProtected = true;
          tabYouTubeMap.set(tabId, curYt);
        }

        let tabMap = tabMediaMap.get(tabId);
        if (!tabMap) {
          tabMap = new Map();
          tabMediaMap.set(tabId, tabMap);
        }

        const urlKey = ytItem.dedupeKey || normalizeUrlKey(ytItem.url);
        const existing = tabMap.get(urlKey);
        if (existing) {
          if (ytItem.size && (!existing.size || ytItem.size > existing.size)) {
            existing.size = ytItem.size;
            persistTabMedia(tabId);
          }
          if (ytItem.youtubeVideoId && !existing.youtubeVideoId) {
            existing.youtubeVideoId = ytItem.youtubeVideoId;
            existing.youtubeWatchUrl = ytItem.youtubeWatchUrl;
            persistTabMedia(tabId);
          }
          return;
        }

        if (tabMap.size >= MAX_ITEMS_PER_TAB) {
          const oldestKey = tabMap.keys().next().value;
          if (oldestKey) tabMap.delete(oldestKey);
        }

        tabMap.set(urlKey, ytItem);
        persistTabMedia(tabId);
        updateBadge(tabId, tabMap.size);

        browser.tabs
          .sendMessage(tabId, {
            type: 'NETWORK_MEDIA_CAPTURED',
            item: ytItem,
          })
          .catch(() => {});
        return;
      }

      // 1B. Block Facebook static assets (static.*.fbcdn.net, /btmanifest/, /rsrc.php) before any media sniffer!
      if (isBlockedFacebookStaticUrl(details.url)) return;

      // 1C. Special handling for Facebook DASH streams on video*/scontent*.fbcdn.net (strips bytestart/byteend & splits Video vs Audio!)
      if (isFbcdnUrl(details.url)) {
        const fbItem = parseFacebookCdnStream(details.url, details, rawContentType);
        if (fbItem) {
          let tabMap = tabMediaMap.get(tabId);
          if (!tabMap) {
            tabMap = new Map();
            tabMediaMap.set(tabId, tabMap);
          }
          const urlKey = fbItem.dedupeKey || normalizeUrlKey(fbItem.url);
          const existing = tabMap.get(urlKey);
          if (existing) {
            existing.capturedAt = Date.now();
            existing.timestamp = existing.capturedAt;
            if (fbItem.size && (!existing.size || fbItem.size > existing.size)) {
              existing.size = fbItem.size;
            }
            if (fbItem.qualityLabel && !existing.qualityLabel) {
              existing.qualityLabel = fbItem.qualityLabel;
            }
            persistTabMedia(tabId);
            return;
          }
          if (tabMap.size >= MAX_ITEMS_PER_TAB) {
            const oldestKey = tabMap.keys().next().value;
            if (oldestKey) tabMap.delete(oldestKey);
          }
          tabMap.set(urlKey, fbItem);
          storeFrameScopedMedia(tabId, typeof details.frameId === 'number' ? details.frameId : 0, urlKey, fbItem);
          persistTabMedia(tabId);
          updateBadge(tabId, tabMap.size);
          browser.tabs
            .sendMessage(tabId, {
              type: 'NETWORK_MEDIA_CAPTURED',
              item: fbItem,
            })
            .catch(() => {});
          return;
        }
      }

      // 2. Standard media & HLS (.m3u8) detection
      const classified = classifyMimeType(rawContentType, details.url);
      if (!classified) return;

      const size = parseHeaderSize(details.responseHeaders);
      const isHls = Boolean(classified.isHls);
      const isDashManifest = Boolean(classified.isDashManifest);
      const isManifest = isHls || isDashManifest;
      const isSegment = !isManifest && isMediaSegmentUrl(details.url, classified.mimeType);

      if (!isManifest && size !== null && size <= MIN_NETWORK_BYTES) {
        return;
      }

      // Skip huge binary files falsely matching heuristic keywords (playlists are small, < 2MB)
      if (classified.isHeuristicStream && size !== null && size > 2 * 1024 * 1024) {
        // Still capture if it is an actual video/* response
        if (!classified.mimeType.startsWith('video/')) return;
      }

      if (!isManifest && size === null && classified.mediaType === 'IMG') {
        if (/(?:favicon|1x1|spacer|pixel\.gif|blank\.gif)/i.test(details.url)) {
          return;
        }
      }

      const urlKey = normalizeUrlKey(details.url);
      let tabMap = tabMediaMap.get(tabId);
      if (!tabMap) {
        tabMap = new Map();
        tabMediaMap.set(tabId, tabMap);
      }

      if (isSegment) {
        let hasManifestInTab = false;
        for (const entry of tabMap.values()) {
          if (entry.isHls || entry.isDashManifest) {
            hasManifestInTab = true;
            break;
          }
        }
        if (hasManifestInTab) return;
      }

      const existing = tabMap.get(urlKey);
      if (existing) {
        if (size !== null && (existing.size === null || size > existing.size)) {
          existing.size = size;
          persistTabMedia(tabId);
        }
        return;
      }

      if (tabMap.size >= MAX_ITEMS_PER_TAB) {
        const oldestKey = tabMap.keys().next().value;
        if (oldestKey) tabMap.delete(oldestKey);
      }

      const requestReferer = details.documentUrl || details.originUrl || '';

      const item = {
        url: details.url,
        mediaType: classified.mediaType,
        format: classified.format,
        ext: classified.ext,
        mimeType: classified.mimeType,
        size,
        isHls,
        isDashManifest,
        isHeuristicStream: Boolean(classified.isHeuristicStream),
        isSegment,
        isYouTube: false,
        frameId: typeof details.frameId === 'number' ? details.frameId : 0,
        requestReferer,
        source: classified.isHeuristicStream ? 'NET-STRM' : 'NET',
        timestamp: Date.now(),
        capturedAt: Date.now(),
      };

      tabMap.set(urlKey, item);
      storeFrameScopedMedia(tabId, typeof details.frameId === 'number' ? details.frameId : 0, urlKey, item);
      persistTabMedia(tabId);
      updateBadge(tabId, tabMap.size);

      browser.tabs
        .sendMessage(tabId, {
          type: 'NETWORK_MEDIA_CAPTURED',
          item,
        })
        .catch(() => {});
    } catch (err) {
      console.warn('[SmartHover] Sniffer error:', err);
    }
  },
  { urls: ['<all_urls>'] },
  ['responseHeaders']
);

// ---------------------------------------------------------------------------
// Tab Lifecycle Cleanup
// ---------------------------------------------------------------------------

function clearTabAuthHeaders(tabId) {
  const prefix = `${tabId}|`;
  for (const key of tabStreamAuthHeaders.keys()) {
    if (key.startsWith(prefix)) tabStreamAuthHeaders.delete(key);
  }
  for (const [urlKey, snap] of capturedHeadersByUrl.entries()) {
    if (snap && snap.tabId === tabId) capturedHeadersByUrl.delete(urlKey);
  }
  for (const [fId, rJob] of activeInPageRangeJobs.entries()) {
    if (rJob && rJob.tabId === tabId) {
      rJob.cancelled = true;
      if (rJob.watchdog) rJob.watchdog.stop();
      try { rJob.controller.abort(); } catch (_) {}
      unregisterInPageVideoFetchOverride(rJob.urlKey);
      cancelBridgeRemuxJob(rJob.bridgeJobId);
      activeInPageRangeJobs.delete(fId);
      activeBrowserRemuxJobs.delete(fId);
      activeBrowserRemuxJobs.delete(rJob.bridgeJobId);
    }
  }
  for (const [hId, hJob] of activeInPageHlsJobs.entries()) {
    if (hJob && hJob.tabId === tabId) {
      hJob.cancelled = true;
      if (hJob.watchdog) hJob.watchdog.stop();
      try { hJob.controller.abort(); } catch (_) {}
      cancelBridgeRemuxJob(hJob.bridgeJobId);
      activeInPageHlsJobs.delete(hId);
      activeBrowserRemuxJobs.delete(hId);
      activeBrowserRemuxJobs.delete(hJob.bridgeJobId);
    }
  }
}

browser.tabs.onRemoved.addListener((tabId) => {
  const cap = activeLiveCaptures.get(tabId);
  if (cap) {
    cap.stopping = true;
    cancelBridgeRemuxJob(cap.bridgeJobId);
    activeLiveCaptures.delete(tabId);
  }
  // Clean up any scoped header overrides, active locks, and in-page jobs tied to the closed tab
  cleanupExtensionOverridesForTab(tabId);
  for (const [lockKey, entry] of activeJobLocks.entries()) {
    if (lockKey.startsWith(`${tabId}|`)) {
      activeJobLocks.delete(lockKey);
    }
  }
  for (const [hId, hJob] of activeInPageHlsJobs.entries()) {
    if (hJob && hJob.tabId === tabId) {
      hJob.cancelled = true;
      if (hJob.watchdog) hJob.watchdog.stop();
      if (hJob.bridgeJobId) cancelBridgeRemuxJob(hJob.bridgeJobId);
      activeInPageHlsJobs.delete(hId);
      activeBrowserRemuxJobs.delete(hId);
      if (hJob.bridgeJobId) activeBrowserRemuxJobs.delete(hJob.bridgeJobId);
    }
  }
  tabMediaMap.delete(tabId);
  clearFrameScopedMediaForTab(tabId);
  tabYouTubeMap.delete(tabId);
  tabSpaEpochMap.delete(tabId);
  clearTabAuthHeaders(tabId);
  if (activeLiveCaptures.size === 0 && liveCaptureRequestRanges.size > 0) {
    liveCaptureRequestRanges.clear();
  }
  if (browser.storage && browser.storage.session) {
    browser.storage.session.remove(sessionKey(tabId)).catch(() => {});
  }
});

browser.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === 'loading' && changeInfo.url) {
    const cap = activeLiveCaptures.get(tabId);
    if (cap) {
      cap.stopping = true;
      cancelBridgeRemuxJob(cap.bridgeJobId);
      activeLiveCaptures.delete(tabId);
    }
    tabMediaMap.delete(tabId);
    clearFrameScopedMediaForTab(tabId);
    tabYouTubeMap.delete(tabId);
    tabSpaEpochMap.delete(tabId);
    clearTabAuthHeaders(tabId);
    if (activeLiveCaptures.size === 0 && liveCaptureRequestRanges.size > 0) {
      liveCaptureRequestRanges.clear();
    }
    if (browser.storage && browser.storage.session) {
      browser.storage.session.remove(sessionKey(tabId)).catch(() => {});
    }
    updateBadge(tabId, 0);
  }
});

// ---------------------------------------------------------------------------
// Download Completion, Error Diagnostics & Cleanup
// ---------------------------------------------------------------------------

function revokeTrackedObjectUrl(downloadId) {
  const entry = activeObjectUrls.get(downloadId);
  if (!entry) return;
  clearTimeout(entry.timerId);
  try {
    URL.revokeObjectURL(entry.objectUrl);
  } catch (_) {
    // Ignore
  }
  activeObjectUrls.delete(downloadId);
}

browser.downloads.onChanged.addListener(async (delta) => {
  if (!delta || typeof delta.id !== 'number') return;

  const state = delta.state ? delta.state.current : null;
  if (!state) return;

  const meta = activeDownloadMeta.get(delta.id);

  if (state === 'interrupted') {
    let errorReason = delta.error && delta.error.current ? delta.error.current : '';
    if (!errorReason) {
      try {
        const items = await browser.downloads.search({ id: delta.id });
        if (items && items[0] && items[0].error) {
          errorReason = items[0].error;
        }
      } catch (_) {
        // Ignore
      }
    }
    errorReason = errorReason || 'UNKNOWN_INTERRUPTED_ERROR';

    console.error('[SmartHover] Download FAILED (interrupted):', {
      downloadId: delta.id,
      error: errorReason,
      filename: meta ? meta.filename : undefined,
      url: meta ? meta.url : undefined,
      tabId: meta ? meta.tabId : undefined,
    });

    const targetTabId = meta && typeof meta.tabId === 'number' ? meta.tabId : -1;

    revokeTrackedObjectUrl(delta.id);
    if (meta && meta.urlKey) {
      unregisterDownloadContext(meta.urlKey);
    }
    activeDownloadMeta.delete(delta.id);

    // Auto-fallback to Local Companion Bridge (yt-dlp) when direct Firefox video download fails (e.g. 403/interrupted)
    if (
      meta &&
      meta.retryViaBridge &&
      errorReason !== 'USER_CANCELED' &&
      meta.url &&
      /^https?:/i.test(meta.url)
    ) {
      const health = await checkBridgeHealth();
      if (health.online && (health.hasFfmpeg || health.hasYtDlp)) {
        console.info('[SmartHover] Direct video download interrupted -> retrying via 4-Tier Cascade:', meta.url);
        await handleBridgeDownload(
          {
            url: meta.url,
            pageUrl: meta.pageUrl,
            origin: meta.origin,
            streamReferer: meta.streamReferer,
            cookieStoreId: meta.cookieStoreId,
            frameId: typeof meta.frameId === 'number' ? meta.frameId : 0,
            cascadeTrace: [`DirectDownload: interrupted (${errorReason})`],
            quality: 'best',
            tabId: targetTabId,
          },
          null
        );
        return;
      }
    }

    await setStatusBadge(targetTabId, '!', '#EF4444');

    if (targetTabId >= 0) {
      const diag = buildErrorDiagnostics({
        frameId: meta && typeof meta.frameId === 'number' ? meta.frameId : 0,
        isSwHls: Boolean(meta && meta.isSwHls),
        swStatus: (meta && meta.swStatus) || 'n/a (direct browser download)',
        cascadeTrace: [`DirectDownload: interrupted (${errorReason})`],
        targetUrl: meta ? meta.url : '',
      });
      browser.tabs
        .sendMessage(targetTabId, {
          type: 'DOWNLOAD_ERROR',
          errorCode: errorReason,
          errorMessage: formatDownloadErrorShort(errorReason),
          url: meta ? meta.url : '',
          ...diag,
        })
        .catch(() => {});
    }
  } else if (state === 'complete') {
    revokeTrackedObjectUrl(delta.id);
    if (meta && meta.urlKey) {
      unregisterDownloadContext(meta.urlKey);
    }
    activeDownloadMeta.delete(delta.id);
  }
});

// ---------------------------------------------------------------------------
// HLS (.m3u8) Playlist Parser, Segment Downloader & Merger
// ---------------------------------------------------------------------------

async function fetchWithReferer(url, referer, origin, tabId = -1, responseType = 'arrayBuffer', signal = null) {
  const urlKey = registerDownloadContext(url, referer, origin, tabId);
  try {
    const resp = await fetchWithTimeout(
      url,
      {
        credentials: 'include',
        cache: 'no-store',
      },
      IDLE_SEGMENT_TIMEOUT_MS,
      signal
    );
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}`);
    }
    return await readResponseWithIdleTimeout(resp, responseType === 'text' ? 'text' : 'arrayBuffer', signal, {
      idleTimeoutMs: IDLE_SEGMENT_TIMEOUT_MS,
    });
  } finally {
    unregisterDownloadContext(urlKey);
  }
}

function parseHlsAttributes(attrStr) {
  const attrs = {};
  const regex = /([A-Z0-9-]+)=("([^"]*)"|([^,]*))/gi;
  let match;
  while ((match = regex.exec(attrStr)) !== null) {
    attrs[match[1].toUpperCase()] = match[3] !== undefined ? match[3] : match[4];
  }
  return attrs;
}

function parseMasterPlaylist(text, baseUrl) {
  const lines = text.split(/\r?\n/);
  const variants = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line.startsWith('#EXT-X-STREAM-INF:')) continue;

    const attrs = parseHlsAttributes(line.slice('#EXT-X-STREAM-INF:'.length));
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
      } catch (_) {
        // Skip invalid URI
      }
    }
  }

  variants.sort((a, b) => {
    if (b.pixels !== a.pixels) return b.pixels - a.pixels;
    return b.bandwidth - a.bandwidth;
  });

  return variants;
}

function parseMediaPlaylist(text, baseUrl) {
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
      const attrs = parseHlsAttributes(line.slice('#EXT-X-MAP:'.length));
      if (attrs['URI']) {
        try {
          initMapUrl = new URL(attrs['URI'], baseUrl).href;
        } catch (_) {
          // ignore
        }
      }
    } else if (line.startsWith('#EXT-X-KEY:')) {
      const attrs = parseHlsAttributes(line.slice('#EXT-X-KEY:'.length));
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
      } catch (_) {
        // ignore invalid line
      }
    }
  }

  return { initMapUrl, segments };
}

function buildAesIv(ivHex, sequenceNumber) {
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

async function fetchSegmentWithRetry(seg, referer, origin, tabId, keyCache) {
  let lastErr;
  for (let attempt = 0; attempt <= HLS_MAX_RETRIES; attempt++) {
    try {
      const rawBuf = await fetchWithReferer(seg.url, referer, origin, tabId, 'arrayBuffer');

      if (seg.key && seg.key.method === 'AES-128' && seg.key.uri) {
        let keyPromise = keyCache.get(seg.key.uri);
        if (!keyPromise) {
          keyPromise = (async () => {
            const keyBytes = await fetchWithReferer(seg.key.uri, referer, origin, tabId, 'arrayBuffer');
            return await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-CBC' }, false, ['decrypt']);
          })();
          keyCache.set(seg.key.uri, keyPromise);
          keyPromise.catch(() => {
            if (keyCache.get(seg.key.uri) === keyPromise) keyCache.delete(seg.key.uri);
          });
        }
        const cryptoKey = await keyPromise;
        const iv = buildAesIv(seg.key.ivHex, seg.sequence);
        const decrypted = await crypto.subtle.decrypt({ name: 'AES-CBC', iv }, cryptoKey, rawBuf);
        return new Uint8Array(decrypted);
      }

      return new Uint8Array(rawBuf);
    } catch (err) {
      lastErr = err;
      if (attempt < HLS_MAX_RETRIES) {
        await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
      }
    }
  }
  throw lastErr || new Error(`Không thể tải phân đoạn ${seg.url}`);
}

async function handleHlsDownload({
  url,
  pageUrl,
  origin,
  pageTitle,
  incognito,
  tabId,
  batchIndex,
  diagFrameId = 0,
  diagIsSwHls = false,
  swStatus = '',
  cascadeTrace = [],
  emitBridgeEvents = false,
  localJobId = '',
}) {
  const baseTrace = Array.isArray(cascadeTrace) ? [...cascadeTrace] : [];
  const jobId = localJobId || `hlsbg_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;

  try {
    await setStatusBadge(tabId, 'HLS', '#0EA5E9');
    if (emitBridgeEvents) {
      broadcastBridgeProgress(tabId, {
        type: 'BRIDGE_DOWNLOAD_PROGRESS',
        jobId,
        localJobId: jobId,
        videoId: '',
        targetUrl: url,
        viaBrowserRemux: true,
        state: 'downloading',
        percent: 0,
        filename: '',
        error: '',
      });
    }

    let playlistUrl = url;
    let playlistText = await fetchWithReferer(playlistUrl, pageUrl, origin, tabId, 'text');

    if (playlistText.includes('#EXT-X-STREAM-INF')) {
      const variants = parseMasterPlaylist(playlistText, playlistUrl);
      if (variants.length === 0) {
        throw new Error('Không tìm thấy luồng video hợp lệ trong Master Playlist (.m3u8).');
      }
      const bestVariant = variants[0];
      playlistUrl = bestVariant.url;
      playlistText = await fetchWithReferer(playlistUrl, pageUrl, origin, tabId, 'text');
    }

    const { initMapUrl, segments } = parseMediaPlaylist(playlistText, playlistUrl);
    if (segments.length === 0) {
      throw new Error('Playlist .m3u8 không chứa phân đoạn video (.ts/.m4s).');
    }

    const unsupportedKey = segments.find((s) => s.key && s.key.unsupported);
    if (unsupportedKey) {
      throw new Error(`HLS có mã hóa DRM (${unsupportedKey.key.method}).`);
    }

    const parts = [];
    if (initMapUrl) {
      const initBuf = await fetchWithReferer(initMapUrl, pageUrl, origin, tabId, 'arrayBuffer');
      parts.push(new Uint8Array(initBuf));
    }

    const orderedSegments = new Array(segments.length);
    const keyCache = new Map();
    const tuning = getSpeedTuning();
    const poolSize = Math.min(segments.length, Math.min(12, Math.max(HLS_BATCH_CONCURRENCY, tuning.t2Max)));
    let nextIdx = 0;
    let completed = 0;
    let lastPct = -1;
    let firstError = null;

    const workers = Array.from({ length: poolSize }, async () => {
      while (!firstError) {
        const idx = nextIdx++;
        if (idx >= segments.length) break;
        try {
          const segBytes = await fetchSegmentWithRetry(segments[idx], pageUrl, origin, tabId, keyCache);
          orderedSegments[idx] = segBytes;
          completed++;
          const pct = Math.min(99, Math.round((completed / segments.length) * 100));
          if (pct !== lastPct) {
            lastPct = pct;
            await setStatusBadge(tabId, `${pct}%`, '#0EA5E9');
            if (emitBridgeEvents) {
              broadcastBridgeProgress(tabId, {
                type: 'BRIDGE_DOWNLOAD_PROGRESS',
                jobId,
                localJobId: jobId,
                videoId: '',
                targetUrl: url,
                viaBrowserRemux: true,
                state: 'downloading',
                percent: pct,
                filename: '',
                error: '',
              });
            }
          }
        } catch (err) {
          if (!firstError) firstError = err;
          break;
        }
      }
    });
    await Promise.all(workers);
    if (firstError) throw firstError;

    for (const segBytes of orderedSegments) {
      parts.push(segBytes);
    }

    const isFmp4 = Boolean(initMapUrl) || segments.some((s) => /\.(?:m4s|mp4)(?:$|\?)/i.test(s.url));
    const outExt = isFmp4 ? 'mp4' : 'ts';
    const outMime = isFmp4 ? 'video/mp4' : 'video/mp2t';

    const mergedBlob = new Blob(parts, { type: outMime });
    const filename = buildCleanFilename({
      pageUrl,
      pageTitle,
      url: playlistUrl,
      ext: outExt,
      mimeType: outMime,
      format: outExt.toUpperCase(),
      mediaType: 'VID',
      batchIndex,
    });

    const result = await downloadBlobInBackground(mergedBlob, filename, incognito, tabId, true);
    await restoreTabBadge(tabId);
    if (emitBridgeEvents) {
      broadcastBridgeProgress(tabId, {
        type: 'BRIDGE_DOWNLOAD_PROGRESS',
        jobId,
        localJobId: jobId,
        videoId: '',
        targetUrl: url,
        viaBrowserRemux: true,
        state: 'done',
        percent: 100,
        filename,
        downloadId: result && typeof result.downloadId === 'number' ? result.downloadId : null,
        error: '',
      });
    }
    return result;
  } catch (err) {
    console.error('[SmartHover] HLS download error:', err);
    await setStatusBadge(tabId, '!', '#EF4444');
    const rawMsg = (err && err.message) || 'HLS fetch failed';
    const shortErr = formatDownloadErrorShort(rawMsg);
    const failTrace = [
      ...baseTrace,
      `T2(BG-InBrowser): failed (${String(rawMsg).slice(0, 110)})`,
      'T3(yt-dlp): skipped (Bridge offline)',
    ];
    const diag = buildErrorDiagnostics({
      frameId: diagFrameId,
      isSwHls: diagIsSwHls,
      swStatus: swStatus || 'unknown',
      cascadeTrace: failTrace,
      targetUrl: url,
    });
    const displayErr = `${shortErr} — bấm nút REC (⚡ Fast REC) hoặc bật Local Bridge`;
    if (emitBridgeEvents) {
      broadcastBridgeProgress(tabId, {
        type: 'BRIDGE_DOWNLOAD_PROGRESS',
        jobId,
        localJobId: jobId,
        videoId: '',
        viaBrowserRemux: true,
        suggestLiveCapture: true,
        state: 'error',
        percent: 0,
        filename: '',
        error: displayErr,
        ...diag,
      });
    }
    return {
      ok: false,
      error: displayErr,
      suggestLiveCapture: true,
      ...diag,
    };
  }
}

// ---------------------------------------------------------------------------
// Local Companion Bridge Client (YouTube, HLS, DASH, MSE & Auth Fallback)
// ---------------------------------------------------------------------------

function buildYtDlpCommand(targetUrlOrId, referer = '') {
  const cleanUrl = /^https?:/i.test(targetUrlOrId)
    ? targetUrlOrId
    : `https://www.youtube.com/watch?v=${targetUrlOrId}`;
  if (referer && /^https?:/i.test(referer) && !isYouTubeDomain(referer)) {
    return `yt-dlp -f "bv*+ba/b" --merge-output-format mp4 --referer "${referer}" "${cleanUrl}"`;
  }
  return `yt-dlp -f "bv*+ba/b" --merge-output-format mp4 "${cleanUrl}"`;
}

async function collectCookiesForBridge(urls, cookieStoreId) {
  if (!browser.cookies || typeof browser.cookies.getAll !== 'function') return '';
  const cookieMap = new Map();
  const uniqueUrls = [];
  const seenUrls = new Set();

  for (const rawUrl of urls) {
    if (!rawUrl || !/^https?:/i.test(rawUrl)) continue;
    if (isYouTubeDomain(rawUrl)) continue; // Avoid leaking YouTube cookies unless needed; yt-dlp uses public/PO-token flow
    if (seenUrls.has(rawUrl)) continue;
    seenUrls.add(rawUrl);
    uniqueUrls.push(rawUrl);
  }

  const results = await Promise.all(
    uniqueUrls.map(async (rawUrl) => {
      try {
        const query = { url: rawUrl };
        if (cookieStoreId) query.storeId = cookieStoreId;
        return await browser.cookies.getAll(query);
      } catch (_) {
        return [];
      }
    })
  );

  for (const cookies of results) {
    if (Array.isArray(cookies)) {
      for (const c of cookies) {
        if (c && c.name && typeof c.value === 'string' && !cookieMap.has(c.name)) {
          cookieMap.set(c.name, c.value);
        }
      }
    }
  }

  if (cookieMap.size === 0) return '';
  return Array.from(cookieMap.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

async function fetchWithTimeout(url, options = {}, timeoutMs = BRIDGE_HEALTH_TIMEOUT_MS, parentSignal = null) {
  if (parentSignal && parentSignal.aborted) {
    throw new Error('Đã hủy tải xuống');
  }
  const controller = new AbortController();
  let timedOut = false;
  const onParentAbort = () => {
    clearTimeout(timer);
    try { controller.abort(); } catch (_) {}
  };
  if (parentSignal) parentSignal.addEventListener('abort', onParentAbort, { once: true });

  const timer = setTimeout(() => {
    timedOut = true;
    try { controller.abort(); } catch (_) {}
  }, timeoutMs);

  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (err) {
    if (timedOut) {
      const tErr = new Error(`Hết thời gian chờ ${Math.round(timeoutMs / 1000)}s`);
      tErr.isTimeout = true;
      throw tErr;
    }
    throw err;
  } finally {
    clearTimeout(timer);
    if (parentSignal) parentSignal.removeEventListener('abort', onParentAbort);
  }
}

function createStallWatchdog(onStall, timeoutMs = STALL_WATCHDOG_MS) {
  let lastActivityAt = Date.now();
  let paused = false;
  let stopped = false;

  const intervalId = setInterval(() => {
    if (stopped || paused) return;
    if (Date.now() - lastActivityAt > timeoutMs) {
      stopped = true;
      clearInterval(intervalId);
      try { onStall(); } catch (_) {}
    }
  }, 3000);

  return {
    touch() {
      lastActivityAt = Date.now();
    },
    pause() {
      paused = true;
    },
    stop() {
      if (stopped) return;
      stopped = true;
      clearInterval(intervalId);
    },
  };
}

async function cancelBridgeDownloadJob(jobId) {
  if (!jobId) return;
  try {
    await fetchWithTimeout(
      `${getBridgeBaseUrl()}/cancel/${encodeURIComponent(jobId)}`,
      { method: 'POST' },
      2500
    );
  } catch (_) {}
}

async function collectDomainCookies(domains, defaultDomain, cookieStoreId) {
  if (!browser.cookies || typeof browser.cookies.getAll !== 'function') {
    return { cookieHeader: '', cookieList: [] };
  }
  const seen = new Map();
  const runQueries = async (useStoreId) => {
    const lists = await Promise.all(
      domains.map(async (dom) => {
        const query = { domain: dom };
        if (useStoreId && cookieStoreId) query.storeId = cookieStoreId;
        try {
          return await browser.cookies.getAll(query);
        } catch (_) {
          return [];
        }
      })
    );
    for (const list of lists) {
      if (Array.isArray(list)) {
        for (const c of list) {
          if (!c || !c.name || typeof c.value !== 'string') continue;
          const key = `${c.domain || defaultDomain}|${c.name}`;
          if (!seen.has(key)) {
            seen.set(key, {
              domain: c.domain || defaultDomain,
              path: c.path || '/',
              secure: Boolean(c.secure),
              expirationDate: c.expirationDate || 0,
              name: c.name,
              value: c.value,
            });
          }
        }
      }
    }
  };

  await runQueries(true);
  if (seen.size === 0 && cookieStoreId) {
    await runQueries(false);
  }

  const cookieList = Array.from(seen.values());
  const byName = new Map();
  for (const c of cookieList) {
    if (!byName.has(c.name)) byName.set(c.name, c.value);
  }
  const cookieHeader = Array.from(byName.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
  return { cookieHeader, cookieList };
}

async function collectTikTokCookies(cookieStoreId) {
  return await collectDomainCookies(
    ['tiktok.com', 'www.tiktok.com', 'm.tiktok.com'],
    '.tiktok.com',
    cookieStoreId
  );
}

async function collectFacebookCookies(cookieStoreId) {
  return await collectDomainCookies(
    ['facebook.com', 'www.facebook.com', 'm.facebook.com', 'web.facebook.com'],
    '.facebook.com',
    cookieStoreId
  );
}

async function probeBridgeHealthOnce() {
  try {
    const resp = await fetchWithTimeout(
      `${getBridgeBaseUrl()}/health`,
      { method: 'GET', cache: 'no-store' },
      BRIDGE_HEALTH_TIMEOUT_MS
    );
    if (!resp.ok) {
      return { online: false, hasYtDlp: false, hasFfmpeg: false, reason: `HTTP ${resp.status}` };
    }
    const data = await resp.json();
    if (!data || !data.ok) {
      return { online: false, hasYtDlp: false, hasFfmpeg: false, reason: 'invalid_health_payload' };
    }
    return {
      online: true,
      reason: '',
      version: data.version || '',
      hasYtDlp: Boolean(data.hasYtDlp),
      hasFfmpeg: Boolean(data.hasFfmpeg),
      hasAria2c: Boolean(data.hasAria2c),
      hasImpersonate: Boolean(data.hasImpersonate),
      ytDlpVersion: data.ytDlpVersion || '',
      ffmpegPath: data.ffmpegPath || '',
      downloadsDir: data.downloadsDir || '',
    };
  } catch (err) {
    const isTimeout = Boolean(
      err && (err.name === 'AbortError' || /timeout|aborted/i.test(String(err.message || '')))
    );
    const reason = isTimeout
      ? 'timeout'
      : ((err && err.message) ? String(err.message) : 'fetch_error');
    return { online: false, hasYtDlp: false, hasFfmpeg: false, reason };
  }
}

async function checkBridgeHealth(forceRefresh = false) {
  const now = Date.now();
  if (
    !forceRefresh &&
    bridgeHealthCache &&
    bridgeHealthCache.online &&
    now - (bridgeHealthCache.checkedAt || 0) < BRIDGE_HEALTH_CACHE_TTL_MS
  ) {
    return bridgeHealthCache;
  }
  const first = await probeBridgeHealthOnce();
  if (first.online) {
    bridgeHealthCache = { ...first, checkedAt: Date.now() };
    return first;
  }
  await new Promise((r) => setTimeout(r, BRIDGE_HEALTH_RETRY_DELAY_MS));
  const second = await probeBridgeHealthOnce();
  if (second.online) {
    bridgeHealthCache = { ...second, checkedAt: Date.now() };
    return second;
  }
  bridgeHealthCache = null;
  return {
    ...second,
    reason: second.reason || first.reason || 'unreachable',
  };
}

async function downloadDirectMp4ViaBrowserFallback({
  url,
  title,
  referer,
  origin,
  cookieHeader = '',
  userAgent = '',
  cookieStoreId,
  tabId = -1,
  frameId = 0,
}) {
  if (!url || !/^https?:/i.test(url) || url.startsWith('blob:') || isBlockedFacebookStaticUrl(url)) {
    return { ok: false, error: 'URL MP4 trực tiếp không hợp lệ.' };
  }
  const extraHdrs = {};
  if (cookieHeader) extraHdrs.Cookie = cookieHeader;
  if (userAgent) extraHdrs['User-Agent'] = userAgent;

  const urlKey = registerDownloadContext(
    url,
    referer || '',
    origin || safeOriginFromUrl(referer || ''),
    tabId,
    Object.keys(extraHdrs).length > 0 ? extraHdrs : null
  );

  const filename = buildCleanFilename({
    pageUrl: referer || origin || url,
    pageTitle: title || 'video',
    url,
    ext: 'mp4',
    format: 'MP4',
    mimeType: 'video/mp4',
    mediaType: 'VID',
  });

  const options = {
    url,
    filename,
    saveAs: false,
    conflictAction: 'uniquify',
  };
  if (cookieStoreId) options.cookieStoreId = cookieStoreId;

  try {
    let downloadId;
    try {
      downloadId = await browser.downloads.download(options);
    } catch (firstErr) {
      if (options.cookieStoreId) {
        delete options.cookieStoreId;
        downloadId = await browser.downloads.download(options);
      } else {
        throw firstErr;
      }
    }
    activeDownloadMeta.set(downloadId, {
      url,
      urlKey,
      filename,
      tabId,
      frameId,
      mediaType: 'VID',
      pageUrl: referer || '',
      origin: origin || '',
      streamReferer: referer || '',
      cookieStoreId,
      retryViaBridge: false,
      isHls: false,
      isSwHls: false,
    });
    return { ok: true, downloadId, filename, viaBrowserDirectFallback: true, targetUrl: url };
  } catch (err) {
    unregisterDownloadContext(urlKey);
    return { ok: false, error: (err && err.message) || 'browser.downloads.download thất bại' };
  }
}

function broadcastBridgeProgress(tabId, payload) {
  if (payload && payload.type === 'BRIDGE_DOWNLOAD_PROGRESS' && payload.jobId) {
    const inferredTier =
      payload.tier ||
      (payload.viaInPageHls
        ? 'T1 SW'
        : payload.viaInPageRange
          ? 'T1 Range'
          : payload.viaBrowserRemux
            ? 'T2 BG'
            : 'T3 yt-dlp');
    const existing = managedJobs.get(payload.jobId) || (payload.localJobId ? managedJobs.get(payload.localJobId) : null);
    const enriched = upsertManagedJob(payload.jobId, {
      localJobId: payload.localJobId || (existing && existing.localJobId) || payload.jobId,
      title: payload.title || (existing && existing.title) || payload.filename || 'video',
      targetUrl: payload.targetUrl || (existing && existing.targetUrl) || '',
      videoId: payload.videoId || (existing && existing.videoId) || '',
      tabId: typeof tabId === 'number' && tabId >= 0 ? tabId : (existing ? existing.tabId : -1),
      frameId: typeof payload.diagFrameId === 'number' ? payload.diagFrameId : (existing ? existing.frameId : 0),
      tier: inferredTier,
      state: payload.state || (existing && existing.state) || 'downloading',
      percent: typeof payload.percent === 'number' ? payload.percent : (existing ? existing.percent : 0),
      speedBps: typeof payload.speedBps === 'number' ? payload.speedBps : (existing ? existing.speedBps : 0),
      speedText: payload.speedText !== undefined ? payload.speedText : (existing ? existing.speedText : ''),
      rescueCount: typeof payload.rescueCount === 'number' ? payload.rescueCount : 0,
      statusText: payload.statusText || '',
      filename: payload.filename || (existing && existing.filename) || '',
      filePath: payload.filePath || (existing && existing.filePath) || '',
      downloadsDir: payload.downloadsDir || (existing && existing.downloadsDir) || '',
      downloadId: typeof payload.downloadId === 'number' ? payload.downloadId : (existing && typeof existing.downloadId === 'number' ? existing.downloadId : null),
      fileSize: typeof payload.fileSize === 'number' ? payload.fileSize : (existing ? (existing.fileSize || 0) : 0),
      error: payload.error || '',
      errorCode: payload.errorCode || (existing ? (existing.errorCode || '') : ''),
      retryPayload: (existing && existing.retryPayload) || null,
    });
    if (enriched && !payload.tier) payload = { ...payload, tier: enriched.tier };
    if (enriched && !payload.speedText && enriched.speedText) {
      payload = { ...payload, speedBps: enriched.speedBps, speedText: enriched.speedText };
    }
  }
  if (typeof tabId === 'number' && tabId >= 0) {
    browser.tabs.sendMessage(tabId, payload).catch(() => {});
  }
  browser.runtime.sendMessage(payload).catch(() => {});
}

function startBridgeStatusPolling({
  jobId,
  videoId,
  targetUrl,
  tabId,
  browserFallbackContext = null,
  tiktokMp4Fallback = null,
  facebookFallback = null,
  cascadeTrace = [],
  diagFrameId = 0,
  diagIsSwHls = false,
  swStatus = '',
}) {
  if (activeBridgePollers.has(jobId)) return;

  const baseTrace = Array.isArray(cascadeTrace) ? [...cascadeTrace] : [];
  let consecutiveErrors = 0;
  let lastPercent = -1;
  let cancelled = false;

  const watchdog = createStallWatchdog(async () => {
    if (cancelled) return;
    cancelled = true;
    const poller = activeBridgePollers.get(jobId);
    if (poller && poller.timerId) clearTimeout(poller.timerId);
    activeBridgePollers.delete(jobId);
    await cancelBridgeDownloadJob(jobId);

    const traceAfterStall = [...baseTrace, 'T3(yt-dlp): failed (stalled >60s)'];

    // If TikTok yt-dlp stalled, cascade immediately to direct MP4 fallback!
    if (tiktokMp4Fallback && tiktokMp4Fallback.mediaInfo && tiktokMp4Fallback.mediaInfo.url) {
      downloadViaBrowserToBridge(tiktokMp4Fallback.mediaInfo, {
        ...tiktokMp4Fallback.jobMeta,
        previousJobId: jobId,
        skipYtDlpCascade: true,
        cascadeTrace: traceAfterStall,
        swStatus,
      });
      return;
    }

    // If Facebook yt-dlp stalled, cascade immediately to fbcdn.net dual-track/single fallback!
    if (facebookFallback && facebookFallback.videoUrl) {
      downloadFacebookDualTrackToBridge(facebookFallback, {
        ...facebookFallback.jobMeta,
        previousJobId: jobId,
        cascadeTrace: traceAfterStall,
        swStatus,
      });
      return;
    }

    const stallMsg = 'Tiến trình bị treo quá 60s — bấm thử lại';
    const stallDiag = buildErrorDiagnostics({
      frameId: diagFrameId,
      isSwHls: diagIsSwHls,
      swStatus,
      cascadeTrace: traceAfterStall,
      targetUrl,
    });
    broadcastBridgeProgress(tabId, {
      type: 'BRIDGE_DOWNLOAD_PROGRESS',
      jobId,
      videoId: videoId || '',
      suggestLiveCapture: !videoId,
      ...stallDiag,
      state: 'error',
      percent: 0,
      filename: '',
      error: stallMsg,
    });
    await setStatusBadge(tabId, '!', '#EF4444');
  });

  const pollerState = {
    timerId: null,
    cancel: () => {
      cancelled = true;
      watchdog.stop();
      if (pollerState.timerId) clearTimeout(pollerState.timerId);
      activeBridgePollers.delete(jobId);
      cancelBridgeDownloadJob(jobId);
    },
  };

  const pollOnce = async () => {
    if (cancelled) return;
    try {
      const resp = await fetchWithTimeout(
        `${getBridgeBaseUrl()}/status/${encodeURIComponent(jobId)}`,
        { method: 'GET', cache: 'no-store' },
        3000
      );
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status}`);
      }
      const status = await resp.json();
      if (cancelled) return;
      consecutiveErrors = 0;

      const state = status.state || 'downloading';
      const percent = typeof status.percent === 'number' ? status.percent : 0;
      const speedBps = typeof status.speedBps === 'number' ? status.speedBps : 0;
      const speedText = status.speedText || (speedBps > 0 ? formatSpeedBps(speedBps) : '');
      const filename = status.filename || '';
      const error = status.error || '';

      if (state === 'downloading') {
        if (percent > lastPercent || speedBps > 0) {
          if (percent > lastPercent) lastPercent = percent;
          watchdog.touch();
        }
        broadcastBridgeProgress(tabId, {
          type: 'BRIDGE_DOWNLOAD_PROGRESS',
          jobId,
          videoId: videoId || '',
          targetUrl: targetUrl || '',
          tier: 'T3 yt-dlp',
          state,
          percent,
          speedBps,
          speedText,
          filename,
          error,
        });
        const pctInt = Math.min(99, Math.max(0, Math.round(percent)));
        await setStatusBadge(tabId, `${pctInt}%`, '#0EA5E9');
        pollerState.timerId = setTimeout(pollOnce, BRIDGE_POLL_INTERVAL_MS);
        activeBridgePollers.set(jobId, pollerState);
        return;
      }

      if (state === 'merging') {
        watchdog.pause(); // Do not time out while FFmpeg is merging!
        broadcastBridgeProgress(tabId, {
          type: 'BRIDGE_DOWNLOAD_PROGRESS',
          jobId,
          videoId: videoId || '',
          targetUrl: targetUrl || '',
          state,
          percent,
          filename,
          error,
        });
        await setStatusBadge(tabId, '...', '#8B5CF6');
        pollerState.timerId = setTimeout(pollOnce, BRIDGE_POLL_INTERVAL_MS);
        activeBridgePollers.set(jobId, pollerState);
        return;
      }

      watchdog.stop();
      activeBridgePollers.delete(jobId);
      if (state === 'done') {
        broadcastBridgeProgress(tabId, {
          type: 'BRIDGE_DOWNLOAD_PROGRESS',
          jobId,
          videoId: videoId || '',
          targetUrl: targetUrl || '',
          state: 'done',
          percent: 100,
          filename,
          filePath: status.filePath || '',
          downloadsDir: status.downloadsDir || '',
          fileSize: typeof status.fileSize === 'number' ? status.fileSize : 0,
          error: '',
        });
        await setStatusBadge(tabId, '✓', '#10B981');
        setTimeout(() => restoreTabBadge(tabId), 3000);
      } else {
        const errCode = (status && status.errorCode) || '';
        const t3FailTrace = [
          ...baseTrace,
          `T3(yt-dlp): failed (${errCode ? `${errCode}: ` : ''}${String(error || 'error').slice(0, 110)})`,
        ];

        // TikTok Priority 2 Auto-Fallback: if yt-dlp fails on tiktokPostUrl, download direct MP4 (tiktokcdn.com) via Tier-2!
        if (tiktokMp4Fallback && tiktokMp4Fallback.mediaInfo && tiktokMp4Fallback.mediaInfo.url) {
          console.info('[SmartHover] TikTok yt-dlp failed -> auto-switching to direct MP4 Tier-2:', tiktokMp4Fallback.mediaInfo.url);
          downloadViaBrowserToBridge(tiktokMp4Fallback.mediaInfo, {
            ...tiktokMp4Fallback.jobMeta,
            previousJobId: jobId,
            skipYtDlpCascade: true,
            cascadeTrace: t3FailTrace,
          });
          return;
        }

        // Facebook Priority 2 Auto-Fallback: if yt-dlp fails on fbPostUrl, download & FFmpeg-mux stripped fbcdn.net streams!
        if (facebookFallback && facebookFallback.videoUrl) {
          console.info('[SmartHover] Facebook yt-dlp failed -> auto-switching to fbcdn.net fallback:', facebookFallback.videoUrl);
          downloadFacebookDualTrackToBridge(facebookFallback, {
            ...facebookFallback.jobMeta,
            previousJobId: jobId,
            cascadeTrace: t3FailTrace,
          });
          return;
        }

        // Tier-2 Auto-Fallback: when yt-dlp fails with 403/401/empty on non-YouTube media, seamlessly switch to Firefox Browser-Fetch -> Bridge FFmpeg!
        const shouldFallbackToFirefox =
          browserFallbackContext &&
          !videoId &&
          !browserFallbackContext.skipBrowserFallback &&
          /(?:403|401|Forbidden|Unauthorized|Missing segment token|downloaded file is empty|Hết thời gian chờ)/i.test(error);

        if (shouldFallbackToFirefox) {
          console.info('[SmartHover] yt-dlp failed -> auto-switching to Browser-Fetch -> Bridge FFmpeg:', targetUrl);
          downloadViaBrowserToBridge(browserFallbackContext.mediaInfo, {
            ...browserFallbackContext.jobMeta,
            previousJobId: jobId,
            skipYtDlpCascade: true,
            cascadeTrace: t3FailTrace,
            swStatus,
          });
          return;
        }

        console.error('[SmartHover] Bridge download error:', { jobId, videoId, targetUrl, error, cascadeTrace: t3FailTrace });
        const suggestRec = !videoId;
        const displayErr = suggestRec
          ? `${error || 'Tải thất bại'} — hãy thử bấm nút REC (⚡ Fast REC)`
          : error;
        const t3Diag = buildErrorDiagnostics({
          frameId: diagFrameId,
          isSwHls: diagIsSwHls,
          swStatus,
          cascadeTrace: t3FailTrace,
          targetUrl,
        });
        broadcastBridgeProgress(tabId, {
          type: 'BRIDGE_DOWNLOAD_PROGRESS',
          jobId,
          videoId: videoId || '',
          suggestLiveCapture: suggestRec,
          ...t3Diag,
          state: 'error',
          percent: 0,
          filename: '',
          error: displayErr,
          errorCode: errCode,
        });
        await setStatusBadge(tabId, '!', '#EF4444');
      }
    } catch (_) {
      if (cancelled) return;
      consecutiveErrors++;
      if (consecutiveErrors >= 5) {
        watchdog.stop();
        activeBridgePollers.delete(jobId);
        const errMsg = 'Mất kết nối tới Local Companion Bridge';
        const lostDiag = buildErrorDiagnostics({
          frameId: diagFrameId,
          isSwHls: diagIsSwHls,
          swStatus,
          cascadeTrace: [...baseTrace, 'T3(yt-dlp): failed (lost Bridge connection)'],
          targetUrl,
        });
        broadcastBridgeProgress(tabId, {
          type: 'BRIDGE_DOWNLOAD_PROGRESS',
          jobId,
          videoId: videoId || '',
          suggestLiveCapture: !videoId,
          ...lostDiag,
          state: 'error',
          percent: 0,
          filename: '',
          error: errMsg,
        });
        await setStatusBadge(tabId, '!', '#EF4444');
      } else {
        pollerState.timerId = setTimeout(pollOnce, BRIDGE_POLL_INTERVAL_MS);
        activeBridgePollers.set(jobId, pollerState);
      }
    }
  };

  pollerState.timerId = setTimeout(pollOnce, BRIDGE_POLL_INTERVAL_MS);
  activeBridgePollers.set(jobId, pollerState);
}

// ---------------------------------------------------------------------------
// Tier-2 Engine: Firefox fetch() (Exact TLS + Session + Captured Headers)
//                -> Piped Segment-by-Segment to Local Bridge FFmpeg (/remux/*)
// ---------------------------------------------------------------------------

function isSameOriginUrl(urlA, urlB) {
  if (!urlA || !urlB || !/^https?:/i.test(urlA) || !/^https?:/i.test(urlB)) return false;
  try {
    return new URL(urlA).origin === new URL(urlB).origin;
  } catch (_) {
    return false;
  }
}

function isInPageRangeCandidate(targetUrl, pageUrl, mediaInfo = {}) {
  if (!targetUrl || !/^https?:/i.test(targetUrl) || isYouTubeDomain(targetUrl)) return false;
  if (mediaInfo.isHls || mediaInfo.isDashManifest || mediaInfo.isInPageServiceWorkerHls) return false;
  if (isHlsUrl(targetUrl, mediaInfo.mimeType, mediaInfo.format) || isDashManifestUrl(targetUrl, mediaInfo.mimeType, mediaInfo.format)) {
    return false;
  }
  // Never treat HLS .ts/.m4s segments or /__idquiz_video/ HLS paths as single MP4 Range files
  if (isMediaSegmentUrl(targetUrl, mediaInfo.mimeType)) return false;
  if (/\/__idquiz_video\//i.test(targetUrl)) return false;
  if (isSameOriginUrl(targetUrl, pageUrl)) return true;
  return false;
}

function isSameOriginHlsOrSwPath(targetUrl, referenceUrlOrOrigin) {
  if (!targetUrl || !/^https?:/i.test(targetUrl) || isYouTubeDomain(targetUrl)) return false;
  const targetOrigin = safeOriginFromUrl(targetUrl);
  const refOrigin =
    referenceUrlOrOrigin && /^https?:/i.test(referenceUrlOrOrigin)
      ? safeOriginFromUrl(referenceUrlOrOrigin)
      : String(referenceUrlOrOrigin || '');
  if (!targetOrigin || !refOrigin || targetOrigin !== refOrigin) return false;
  return Boolean(isHlsUrl(targetUrl) || /\/__idquiz_video\//i.test(targetUrl));
}

function shouldUseInPageSwHls(stream, fallbackFrameOrigin = '') {
  if (!stream || !stream.url) return false;
  const fOrigin = stream.frameOrigin || fallbackFrameOrigin || safeOriginFromUrl(stream.requestReferer || '') || '';
  if (!fOrigin) return false;
  if (safeOriginFromUrl(stream.url) !== fOrigin) return false;
  if (stream.isInPageServiceWorkerHls && stream.isHls) return true;
  // v2.4.2: Proactively treat same-origin .m3u8 or /__idquiz_video/ as Tier-1 SW HLS candidates
  // even when webRequest captured the URL before page-hook.js set isInPageServiceWorkerHls.
  return isSameOriginHlsOrSwPath(stream.url, fOrigin);
}

function describeT1SkipReason({ url, isHls, isSwHls, frameOrigin }) {
  if (!isHls && !/\/__idquiz_video\//i.test(url || '')) return 'T1(InPage): skipped (not HLS)';
  const urlOrigin = safeOriginFromUrl(url);
  if (frameOrigin && urlOrigin && urlOrigin !== frameOrigin) {
    return 'T1(InPage): skipped (cross-origin CDN)';
  }
  if (!isSwHls) return 'T1(InPage): skipped (no same-origin SW HLS eligibility)';
  return 'T1(InPage): skipped';
}

/**
 * Pure deterministic stream selector (used by background.js & unit tests):
 * - Same-origin + active SW #EXTM3U (isInPageServiceWorkerHls) ALWAYS wins over
 *   cross-origin CDN URLs, directory prefixes (/__idquiz_video/<hash>), and .ts segments.
 * - Prefers exact frameId match and NEWEST capturedAt (SPA-safe).
 */
function selectBestStreamFromList(items, { candidateUrl = '', frameId = null, minCapturedAt = 0 } = {}) {
  if (!Array.isArray(items) || items.length === 0) return null;

  const scoreItem = (item) => {
    if (!item || !item.url || item.url.startsWith('blob:') || item.isSabrProtected) return -1;
    if (item.mediaType && item.mediaType !== 'VID') return -1;
    const isSeg = Boolean(item.isSegment || isMediaSegmentUrl(item.url, item.mimeType || ''));
    if (isSeg) return 10;

    const frameBonus = (typeof frameId === 'number' && typeof item.frameId === 'number' && item.frameId === frameId) ? 120 : 0;
    const activePlaybackBonus = item.hasRangeZero ? 45 : 0;

    if (item.isInPageServiceWorkerHls && shouldUseInPageSwHls(item)) {
      return 700 + frameBonus + activePlaybackBonus;
    }
    if (shouldUseInPageSwHls(item)) {
      return 620 + frameBonus + activePlaybackBonus;
    }
    if (item.confirmedManifest && item.isHls) {
      return 500 + frameBonus + activePlaybackBonus;
    }
    if (item.confirmedManifest) {
      return 480 + frameBonus + activePlaybackBonus;
    }
    if (item.isHls && !item.isHeuristicStream) {
      return 450 + frameBonus + activePlaybackBonus;
    }
    if (item.isDashManifest && !item.isHeuristicStream) {
      return 430 + frameBonus + activePlaybackBonus;
    }
    if (item.isHls || item.isDashManifest) {
      return 380 + frameBonus + activePlaybackBonus;
    }
    if (!item.isYouTube) {
      return 350 + frameBonus + activePlaybackBonus;
    }
    return -1;
  };

  const evaluatePool = (pool) => {
    let best = null;
    let bestScore = -1;
    let bestTs = -1;
    for (const item of pool) {
      const s = scoreItem(item);
      if (s < 0) continue;
      const ts = item.capturedAt || item.timestamp || 0;
      if (!best || s > bestScore || (s === bestScore && ts > bestTs)) {
        best = item;
        bestScore = s;
        bestTs = ts;
      }
    }
    return best;
  };

  if (minCapturedAt > 0) {
    const freshPool = items.filter((i) => i && (i.capturedAt || i.timestamp || 0) >= minCapturedAt);
    if (freshPool.length > 0) {
      const freshBest = evaluatePool(freshPool);
      if (freshBest) return freshBest;
    }
  }

  return evaluatePool(items);
}

function findSwHlsStreamForTab(tabId, candidateUrl = '', frameId = null) {
  if (typeof tabId !== 'number' || tabId < 0) return null;
  const tabMap = tabMediaMap.get(tabId);
  if (!tabMap || tabMap.size === 0) return null;

  const spaEpoch = tabSpaEpochMap.get(tabId) || 0;
  const minTs = spaEpoch > 0 ? Math.max(0, spaEpoch - 1200) : 0;
  const allItems = Array.from(tabMap.values());

  // 1. Collect all verified same-origin + active Service Worker HLS manifests
  const swCandidates = allItems.filter((item) => shouldUseInPageSwHls(item));
  if (swCandidates.length > 0) {
    // Prefer fresh post-SPA SW HLS streams first, matching exact frameId and newest capturedAt
    const bestSw = selectBestStreamFromList(swCandidates, {
      candidateUrl,
      frameId,
      minCapturedAt: minTs,
    });
    if (bestSw) return bestSw;
  }

  // 2. Fallback: exact candidate match if it's already a confirmed HLS manifest
  if (candidateUrl) {
    const exact = tabMap.get(normalizeUrlKey(candidateUrl));
    if (exact && exact.isHls && exact.confirmedManifest) {
      return exact;
    }
  }

  return null;
}

function hasStrongProtection(targetUrl, pageUrl, capturedHeaders, matchedStream) {
  if (!targetUrl || isYouTubeDomain(targetUrl)) return false;
  if (/idquiz\.vn/i.test(pageUrl || '') || /idquiz\.vn/i.test(targetUrl)) return true;
  if (capturedHeaders && capturedHeaders.authorization) return true;
  if (capturedHeaders && capturedHeaders.extraHeaders && Object.keys(capturedHeaders.extraHeaders).length > 0) {
    return true;
  }
  if (matchedStream && matchedStream.confirmedManifest) return true;
  if (targetUrl.length > 180 && /(?:token=|sig=|signature=|eyJ)/i.test(targetUrl)) return true;
  return false;
}

async function readResponseWithIdleTimeout(resp, mode = 'arrayBuffer', signal = null, opts = {}) {
  const idleMs = Math.max(50, Number(opts.idleTimeoutMs) || IDLE_SEGMENT_TIMEOUT_MS);
  const onProgressBytes = typeof opts.onProgressBytes === 'function' ? opts.onProgressBytes : null;

  if (!resp || !resp.body || typeof resp.body.getReader !== 'function') {
    const data = mode === 'text' ? await resp.text() : await resp.arrayBuffer();
    const len = data instanceof ArrayBuffer ? data.byteLength : (typeof data === 'string' ? data.length : 0);
    if (len > 0 && onProgressBytes) {
      try { onProgressBytes(len); } catch (_) {}
    }
    return data;
  }

  const reader = resp.body.getReader();
  const chunks = [];
  let totalBytes = 0;

  while (true) {
    if (signal && signal.aborted) {
      try { await reader.cancel(); } catch (_) {}
      throw new Error('Đã hủy tải xuống');
    }

    let idleTimer = null;
    let onAbort = null;
    const readPromise = reader.read();
    const guardPromise = new Promise((_, reject) => {
      idleTimer = setTimeout(() => {
        try { reader.cancel(); } catch (_) {}
        const tErr = new Error(`Đường truyền đứng im 0 byte quá ${Math.round(idleMs / 1000)}s`);
        tErr.isTimeout = true;
        tErr.isIdleTimeout = true;
        reject(tErr);
      }, idleMs);
      if (signal) {
        onAbort = () => {
          try { reader.cancel(); } catch (_) {}
          reject(new Error('Đã hủy tải xuống'));
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });

    let step;
    try {
      step = await Promise.race([readPromise, guardPromise]);
    } finally {
      if (idleTimer) clearTimeout(idleTimer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    }

    if (step.done) break;
    if (step.value && step.value.byteLength > 0) {
      chunks.push(step.value);
      totalBytes += step.value.byteLength;
      if (onProgressBytes) {
        try { onProgressBytes(step.value.byteLength); } catch (_) {}
      }
    }
  }

  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return mode === 'text'
    ? new TextDecoder('utf-8', { fatal: false }).decode(merged)
    : merged.buffer;
}

async function fetchInFirefoxWithCapturedHeaders(url, captured, tabId, signal, extraOpts = {}) {
  const referer = (captured && captured.referer) || '';
  const origin =
    captured && Object.prototype.hasOwnProperty.call(captured, 'hasOrigin')
      ? (captured.hasOrigin ? captured.origin : '')
      : ((captured && captured.origin) || safeOriginFromUrl(referer));
  const sameOrigin = Boolean(referer && isSameOriginUrl(url, referer));
  const isPlaylist = isHlsUrl(url) || isDashManifestUrl(url);

  const overrideSnap = {
    referer,
    origin,
    userAgent: (captured && captured.userAgent) || navigator.userAgent || '',
    cookie: (captured && captured.cookie) || '',
    authorization: (captured && captured.authorization) || '',
    accept: (captured && captured.accept) || '*/*',
    acceptLanguage: (captured && captured.acceptLanguage) || '',
    secFetchSite: (captured && captured.secFetchSite) || (sameOrigin ? 'same-origin' : 'cross-site'),
    secFetchMode: (captured && captured.secFetchMode) || (sameOrigin ? 'no-cors' : 'cors'),
    secFetchDest: (captured && captured.secFetchDest) || (isPlaylist ? 'empty' : 'video'),
    forceVideoDest: Boolean(extraOpts.forceVideoDest !== undefined ? extraOpts.forceVideoDest : !isPlaylist),
    range: extraOpts.range || '',
    extraHeaders: (captured && captured.extraHeaders) || null,
  };

  const scope = {
    tabId: typeof tabId === 'number' ? tabId : -1,
    frameId: typeof extraOpts.frameId === 'number' ? extraOpts.frameId : 0,
    jobId: extraOpts.jobId || '',
  };
  const idleTimeoutMs = Math.max(50, Number(extraOpts.idleTimeoutMs) || IDLE_SEGMENT_TIMEOUT_MS);
  const overrideHandle = registerExtensionFetchOverride(url, overrideSnap, scope);
  try {
    const resp = await fetchWithTimeout(
      url,
      {
        credentials: 'include',
        cache: 'no-store',
      },
      idleTimeoutMs,
      signal
    );
    if (!resp.ok) {
      const httpErr = new Error(`HTTP ${resp.status} (${url.slice(0, 120)})`);
      httpErr.httpStatus = resp.status;
      throw httpErr;
    }
    if (extraOpts.readMode === 'arrayBuffer' || extraOpts.readMode === 'text') {
      return await readResponseWithIdleTimeout(resp, extraOpts.readMode, signal, {
        idleTimeoutMs,
        onProgressBytes: extraOpts.onProgressBytes,
      });
    }
    return resp;
  } finally {
    unregisterExtensionFetchOverride(overrideHandle);
  }
}

async function postBinaryToBridgeRemux(
  bridgeJobId,
  bytes,
  { index = 0, isInit = false, isKey = false, offset = null, totalSize = 0 } = {},
  signal
) {
  const qs = new URLSearchParams();
  if (typeof offset === 'number' && Number.isFinite(offset) && offset >= 0) {
    qs.set('offset', String(Math.floor(offset)));
    if (typeof totalSize === 'number' && Number.isFinite(totalSize) && totalSize > 0) {
      qs.set('totalSize', String(Math.floor(totalSize)));
    }
  } else {
    qs.set('index', String(index));
    qs.set('isInit', isInit ? '1' : '0');
    if (isKey) qs.set('key', '1');
  }

  const resp = await fetchWithTimeout(
    `${getBridgeBaseUrl()}/remux/segment/${encodeURIComponent(bridgeJobId)}?${qs.toString()}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: bytes,
    },
    BRIDGE_SEGMENT_TIMEOUT_MS,
    signal
  );
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || !data.ok) {
    throw new Error((data && data.error) || `Bridge /remux/segment HTTP ${resp.status}`);
  }
  return data;
}

async function downloadViaInPageRangeFetch(mediaInfo, jobMeta) {
  const tabId = typeof jobMeta.tabId === 'number' ? jobMeta.tabId : -1;
  const frameId = typeof jobMeta.frameId === 'number' ? jobMeta.frameId : 0;
  const targetUrl = mediaInfo.url;
  const title = jobMeta.title || 'video';
  const pageUrl = jobMeta.pageUrl || jobMeta.referer || '';

  if (tabId < 0) {
    return { ok: false, error: 'Không xác định được tab để thực hiện In-Page Range Fetch.' };
  }

  const outExt = resolveExtension({
    ext: mediaInfo.ext,
    mimeType: mediaInfo.mimeType,
    format: mediaInfo.format,
    url: targetUrl,
    mediaType: 'VID',
  });

  const controller = new AbortController();
  const fetchJobId = `iprf_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
  let bridgeJobId = '';
  let overrideUrlKey = '';

  const emitProgress = (state, percent, filename = '', error = '', extra = {}) => {
    broadcastBridgeProgress(tabId, {
      type: 'BRIDGE_DOWNLOAD_PROGRESS',
      jobId: bridgeJobId || fetchJobId,
      localJobId: fetchJobId,
      videoId: '',
      targetUrl,
      viaBrowserRemux: true,
      viaInPageRange: true,
      state,
      percent,
      filename,
      error,
      ...extra,
    });
  };

  try {
    const tuning = getSpeedTuning();
    emitProgress('switching', 0, '', '');
    await setStatusBadge(tabId, 'RNG', '#6366F1');

    // 1. Initialize random-access offset file on Local Bridge
    const initResp = await fetchWithTimeout(
      `${getBridgeBaseUrl()}/remux/init`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title,
          url: targetUrl,
          tier: 'T1 Range',
          ext: outExt,
          isFmp4: false,
          isDirectSingle: true,
          isOffsetMode: true,
          totalSegments: 0,
          subfolder: tuning.subfolder || undefined,
        }),
      },
      5000
    );
    const initData = await initResp.json().catch(() => ({}));
    if (!initResp.ok || !initData.ok || !initData.jobId) {
      throw new Error((initData && initData.error) || 'Không khởi tạo được /remux/init trên Bridge.');
    }
    bridgeJobId = initData.jobId;
    migrateManagedJobId(fetchJobId, bridgeJobId, {
      localJobId: fetchJobId,
      title,
      targetUrl,
      tabId,
      frameId,
      tier: 'T1 Range',
      state: 'downloading',
      percent: 0,
    });

    // 2. Register Sec-Fetch-Dest: video override for this URL (handles both page & Service Worker sub-requests)
    const captured = lookupCapturedHeaders(targetUrl, tabId);
    const sameOrigin = isSameOriginUrl(targetUrl, pageUrl || captured.referer || '');
    overrideUrlKey = registerInPageVideoFetchOverride(targetUrl, {
      referer: captured.referer || jobMeta.referer || pageUrl || '',
      origin: captured.hasOrigin ? captured.origin : (jobMeta.origin || ''),
      hasOrigin: Boolean(captured.hasOrigin),
      cookie: captured.cookie || '',
      secFetchSite: captured.secFetchSite || (sameOrigin ? 'same-origin' : 'cross-site'),
      secFetchMode: captured.secFetchMode || (sameOrigin ? 'cors' : 'cors'),
      extraHeaders: {
        ...(jobMeta.extraHeaders || {}),
        ...(captured.extraHeaders || {}),
      },
      tabId,
    });

    const jobState = {
      fetchJobId,
      bridgeJobId,
      tabId,
      frameId,
      urlKey: overrideUrlKey,
      targetUrl,
      title,
      controller,
      cancelled: false,
      totalBytes: 0,
      totalSize: 0,
      lastPct: -1,
      watchdog: null,
    };

    jobState.watchdog = createStallWatchdog(async () => {
      if (!activeInPageRangeJobs.has(fetchJobId) || jobState.cancelled) return;
      jobState.cancelled = true;
      try { controller.abort(); } catch (_) {}
      unregisterInPageVideoFetchOverride(overrideUrlKey);
      activeInPageRangeJobs.delete(fetchJobId);
      activeBrowserRemuxJobs.delete(fetchJobId);
      activeBrowserRemuxJobs.delete(bridgeJobId);
      browser.tabs
        .sendMessage(tabId, { type: 'CANCEL_INPAGE_RANGE_FETCH', fetchJobId }, { frameId })
        .catch(() => {});
      await cancelBridgeRemuxJob(bridgeJobId);
      emitProgress('error', 0, '', 'Tiến trình bị treo quá 60s — bấm thử lại', { suggestLiveCapture: true });
      await setStatusBadge(tabId, '!', '#EF4444');
    });

    activeInPageRangeJobs.set(fetchJobId, jobState);
    activeBrowserRemuxJobs.set(fetchJobId, {
      controller,
      bridgeJobId,
      tabId,
      isInPageRange: true,
      fetchJobId,
      frameId,
      urlKey: overrideUrlKey,
    });
    activeBrowserRemuxJobs.set(bridgeJobId, activeBrowserRemuxJobs.get(fetchJobId));

    // 3. Instruct page-hook.js (via content.js) to run parallel/pipelined Range fetch inside page context
    let startAck = null;
    const rangeStartMsg = {
      type: 'START_INPAGE_RANGE_FETCH',
      fetchJobId,
      url: targetUrl,
      chunkSize: tuning.rangeChunkBytes || DIRECT_STREAM_CHUNK_BYTES,
      concurrency: tuning.multiPartEnabled ? (tuning.rangeWorkers || 4) : 1,
    };
    try {
      startAck = await browser.tabs.sendMessage(tabId, rangeStartMsg, { frameId });
    } catch (_) {
      // Retry without explicit frameId (top frame fallback)
      startAck = await browser.tabs.sendMessage(tabId, rangeStartMsg);
    }

    if (!startAck || !startAck.ok) {
      throw new Error((startAck && startAck.error) || 'Trang không phản hồi lệnh In-Page Range Fetch (hãy F5 lại trang)');
    }

    emitProgress('downloading', 0);
    await setStatusBadge(tabId, '0%', '#0EA5E9');
    return {
      ok: true,
      viaBridge: true,
      viaBrowserRemux: true,
      viaInPageRange: true,
      jobId: bridgeJobId,
      targetUrl,
    };
  } catch (err) {
    unregisterInPageVideoFetchOverride(overrideUrlKey);
    activeInPageRangeJobs.delete(fetchJobId);
    activeBrowserRemuxJobs.delete(fetchJobId);
    if (bridgeJobId) {
      activeBrowserRemuxJobs.delete(bridgeJobId);
      await cancelBridgeRemuxJob(bridgeJobId);
    }
    const errMsg = (err && err.message) || 'In-Page Range Fetch thất bại';
    emitProgress('error', 0, '', errMsg, { suggestLiveCapture: true });
    await setStatusBadge(tabId, '!', '#EF4444');
    return { ok: false, error: errMsg, suggestLiveCapture: true };
  }
}

async function handleInPageRangeChunk(msg) {
  const job = activeInPageRangeJobs.get(msg.fetchJobId || '');
  if (!job || job.cancelled || job.controller.signal.aborted) {
    return { ok: false, aborted: true, error: 'Đã hủy tải xuống' };
  }
  try {
    const bytes = toUint8Array(msg.buffer);
    const offset = Number(msg.offset) || 0;
    const totalSize = Number(msg.totalSize) || 0;

    const segRes = await postBinaryToBridgeRemux(
      job.bridgeJobId,
      bytes,
      { offset, totalSize },
      job.controller.signal
    );

    job.totalBytes = Number(segRes.coveredBytes) || (job.totalBytes + bytes.byteLength);
    const mJob = recordManagedJobBytes(job.bridgeJobId, bytes.byteLength);
    if (job.watchdog) job.watchdog.touch();
    if (Number(segRes.totalSize) > 0) job.totalSize = Number(segRes.totalSize);
    else if (totalSize > 0) job.totalSize = totalSize;

    const pct = job.totalSize > 0
      ? Math.min(99, Math.round((job.totalBytes / job.totalSize) * 100))
      : Math.min(99, Math.max(1, job.lastPct + 1));

    if (pct !== job.lastPct) {
      job.lastPct = pct;
      broadcastBridgeProgress(job.tabId, {
        type: 'BRIDGE_DOWNLOAD_PROGRESS',
        jobId: job.bridgeJobId,
        localJobId: job.fetchJobId,
        videoId: '',
        targetUrl: job.targetUrl,
        viaBrowserRemux: true,
        viaInPageRange: true,
        state: 'downloading',
        percent: pct,
        speedBps: mJob ? mJob.speedBps : 0,
        speedText: mJob ? mJob.speedText : '',
        filename: '',
        error: '',
      });
      await setStatusBadge(job.tabId, `${pct}%`, '#0EA5E9');
    }

    return { ok: true, percent: pct, coveredBytes: job.totalBytes };
  } catch (err) {
    return {
      ok: false,
      aborted: job.cancelled || job.controller.signal.aborted,
      error: (err && err.message) || 'Lỗi ghi khối Range sang Bridge',
    };
  }
}

async function handleInPageRangeDone(msg) {
  const job = activeInPageRangeJobs.get(msg.fetchJobId || '');
  if (!job) return { ok: false };

  if (job.watchdog) job.watchdog.stop();
  unregisterInPageVideoFetchOverride(job.urlKey);
  activeInPageRangeJobs.delete(job.fetchJobId);
  activeBrowserRemuxJobs.delete(job.fetchJobId);
  activeBrowserRemuxJobs.delete(job.bridgeJobId);

  if (msg.ok && !job.cancelled && !msg.aborted) {
    try {
      broadcastBridgeProgress(job.tabId, {
        type: 'BRIDGE_DOWNLOAD_PROGRESS',
        jobId: job.bridgeJobId,
        localJobId: job.fetchJobId,
        videoId: '',
        targetUrl: job.targetUrl,
        viaBrowserRemux: true,
        viaInPageRange: true,
        state: 'merging',
        percent: 99,
        filename: '',
        error: '',
      });
      await setStatusBadge(job.tabId, '...', '#8B5CF6');

      const finResp = await fetchWithTimeout(
        `${getBridgeBaseUrl()}/remux/finish/${encodeURIComponent(job.bridgeJobId)}`,
        { method: 'POST' },
        BRIDGE_FINISH_TIMEOUT_MS
      );
      const finData = await finResp.json().catch(() => ({}));
      if (!finResp.ok || !finData.ok) {
        throw new Error((finData && finData.error) || 'Bridge lưu file MP4 thất bại.');
      }

      broadcastBridgeProgress(job.tabId, {
        type: 'BRIDGE_DOWNLOAD_PROGRESS',
        jobId: job.bridgeJobId,
        localJobId: job.fetchJobId,
        videoId: '',
        targetUrl: job.targetUrl,
        viaBrowserRemux: true,
        viaInPageRange: true,
        state: 'done',
        percent: 100,
        filename: finData.filename || '',
        filePath: finData.filePath || finData.path || '',
        downloadsDir: finData.downloadsDir || '',
        fileSize: finData.fileSize || finData.bytes || 0,
        error: '',
      });
      await setStatusBadge(job.tabId, '✓', '#10B981');
      setTimeout(() => restoreTabBadge(job.tabId), 3000);
      return { ok: true, filename: finData.filename || '', filePath: finData.filePath || finData.path || '', downloadsDir: finData.downloadsDir || '' };
    } catch (err) {
      await cancelBridgeRemuxJob(job.bridgeJobId);
      const errMsg = (err && err.message) || 'Lưu tệp video thất bại';
      broadcastBridgeProgress(job.tabId, {
        type: 'BRIDGE_DOWNLOAD_PROGRESS',
        jobId: job.bridgeJobId,
        localJobId: job.fetchJobId,
        videoId: '',
        targetUrl: job.targetUrl,
        viaBrowserRemux: true,
        viaInPageRange: true,
        state: 'error',
        percent: 0,
        filename: '',
        error: errMsg,
        swInfo: msg.swInfo || '',
      });
      await setStatusBadge(job.tabId, '!', '#EF4444');
      return { ok: false, error: errMsg };
    }
  }

  // Error or cancelled
  await cancelBridgeRemuxJob(job.bridgeJobId);
  const aborted = Boolean(job.cancelled || msg.aborted);
  const rawErr = aborted ? 'Đã hủy tải xuống' : (msg.error || `HTTP ${msg.httpStatus || '?'} In-Page Range Fetch thất bại`);
  const is403 = !aborted && (msg.httpStatus === 403 || msg.httpStatus === 401 || /HTTP\s+(?:403|401)/i.test(rawErr));
  const displayErr = is403
    ? `${rawErr} — hãy dùng nút REC (ghi byte HTTP 206 trực tiếp từ trình phát)`
    : rawErr;

  broadcastBridgeProgress(job.tabId, {
    type: 'BRIDGE_DOWNLOAD_PROGRESS',
    jobId: job.bridgeJobId,
    localJobId: job.fetchJobId,
    videoId: '',
    targetUrl: job.targetUrl,
    viaBrowserRemux: true,
    viaInPageRange: true,
    suggestLiveCapture: is403,
    swInfo: msg.swInfo || '',
    state: 'error',
    percent: 0,
    filename: '',
    error: displayErr,
  });

  if (aborted) {
    await restoreTabBadge(job.tabId);
  } else {
    await setStatusBadge(job.tabId, '!', '#EF4444');
  }
  return { ok: false, error: displayErr };
}

// ---------------------------------------------------------------------------
// In-Page Service Worker HLS Downloader Orchestrator (page-hook.js -> Bridge FFmpeg)
// ---------------------------------------------------------------------------

async function downloadViaInPageHls(mediaInfo, jobMeta) {
  const tabId = typeof jobMeta.tabId === 'number' ? jobMeta.tabId : -1;
  const frameId = typeof jobMeta.frameId === 'number' ? jobMeta.frameId : 0;
  const m3u8Url = mediaInfo.url;
  const title = jobMeta.title || 'video';
  const useBridgeRemux = Boolean(jobMeta.bridgeOnline !== false && jobMeta.hasFfmpeg !== false);

  if (tabId < 0) {
    const diag = buildErrorDiagnostics({
      frameId,
      isSwHls: true,
      swStatus: jobMeta.swStatus || 'unknown',
      cascadeTrace: [...(Array.isArray(jobMeta.cascadeTrace) ? jobMeta.cascadeTrace : []), 'T1(InPage): failed (invalid tabId)'],
      targetUrl: m3u8Url,
    });
    return { ok: false, error: 'Không xác định được tab để tải HLS qua Service Worker.', ...diag };
  }

  const controller = new AbortController();
  const hlsJobId = `iphls_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
  let bridgeJobId = '';
  let capturedSwStatus = jobMeta.swStatus || '';

  const emitProgress = (state, percent, filename = '', error = '', extra = {}) => {
    broadcastBridgeProgress(tabId, {
      type: 'BRIDGE_DOWNLOAD_PROGRESS',
      jobId: bridgeJobId || hlsJobId,
      localJobId: hlsJobId,
      title,
      tier: 'T1 SW',
      videoId: '',
      targetUrl: m3u8Url,
      viaBrowserRemux: true,
      viaInPageHls: true,
      state,
      percent,
      filename,
      error,
      ...extra,
    });
  };

  try {
    const tuning = getSpeedTuning();
    emitProgress('switching', 0, '', '');
    await setStatusBadge(tabId, 'SW', '#6366F1');

    // 1. Initialize HLS remux temp folder on Local Bridge (when Bridge + FFmpeg are online; otherwise use in-memory Blob mode!)
    if (useBridgeRemux) {
      const initResp = await fetchWithTimeout(
        `${getBridgeBaseUrl()}/remux/init`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title,
            url: m3u8Url,
            tier: 'T1 SW',
            ext: 'mp4',
            isFmp4: false,
            isDirectSingle: false,
            totalSegments: 0,
            subfolder: tuning.subfolder || undefined,
          }),
        },
        5000
      );
      const initData = await initResp.json().catch(() => ({}));
      if (!initResp.ok || !initData.ok || !initData.jobId) {
        throw new Error((initData && initData.error) || 'Không khởi tạo được /remux/init trên Bridge.');
      }
      bridgeJobId = initData.jobId;
    }

    const effectiveJobId = bridgeJobId || hlsJobId;
    if (jobMeta.lockKey) setActiveJobLock(jobMeta.lockKey, effectiveJobId);
    migrateManagedJobId(hlsJobId, effectiveJobId, {
      localJobId: hlsJobId,
      title,
      targetUrl: m3u8Url,
      tabId,
      frameId,
      tier: 'T1 SW',
      state: 'downloading',
      percent: 0,
      retryPayload: jobMeta.retryPayload || null,
      lockKey: jobMeta.lockKey || '',
    });

    const baseTrace = Array.isArray(jobMeta.cascadeTrace) ? [...jobMeta.cascadeTrace] : [];
    const MAX_T1_BRIDGE_UPLOADS = 12;
    const activeBridgeUploads = new Set();
    const bridgeUploadWaiters = [];
    let bridgeUploadError = null;
    const jobState = {
      hlsJobId,
      bridgeJobId,
      effectiveJobId,
      useBridgeRemux,
      inMemoryInitChunk: null,
      inMemoryChunks: useBridgeRemux ? null : new Map(),
      completedIndices: new Set(),
      tabId,
      frameId,
      m3u8Url,
      title,
      pageUrl: jobMeta.pageUrl || jobMeta.referer || '',
      pageTitle: jobMeta.pageTitle || title,
      incognito: jobMeta.incognito,
      batchIndex: jobMeta.batchIndex,
      swStatus: capturedSwStatus,
      controller,
      cancelled: false,
      completedCount: 0,
      totalSegments: 0,
      lastPct: -1,
      watchdog: null,
      cascadeTrace: baseTrace,
      enqueueBridgeUpload: async (segIndex, isInitSeg, segBytes) => {
        while (activeBridgeUploads.size >= MAX_T1_BRIDGE_UPLOADS) {
          if (bridgeUploadError) throw bridgeUploadError;
          if (jobState.cancelled || controller.signal.aborted) {
            throw new Error('Đã hủy tải xuống');
          }
          await new Promise((r) => bridgeUploadWaiters.push(r));
        }
        if (bridgeUploadError) throw bridgeUploadError;
        if (jobState.cancelled || controller.signal.aborted) {
          throw new Error('Đã hủy tải xuống');
        }
        const uploadPromise = postBinaryToBridgeRemux(
          bridgeJobId,
          segBytes,
          { index: segIndex, isInit: isInitSeg },
          controller.signal
        )
          .catch((err) => {
            if (!bridgeUploadError) bridgeUploadError = err;
          })
          .finally(() => {
            activeBridgeUploads.delete(uploadPromise);
            if (jobState.watchdog) jobState.watchdog.touch();
            while (activeBridgeUploads.size < MAX_T1_BRIDGE_UPLOADS && bridgeUploadWaiters.length > 0) {
              bridgeUploadWaiters.shift()();
            }
          });
        activeBridgeUploads.add(uploadPromise);
      },
      drainBridgeUploads: async () => {
        while (activeBridgeUploads.size > 0) {
          await Promise.allSettled(Array.from(activeBridgeUploads));
        }
        if (bridgeUploadError) throw bridgeUploadError;
      },
      // Auto-cascade context: if Tier-1 In-Page HLS fails for any non-aborted reason, immediately cascade to Tier-2!
      cascadeContext: jobMeta.skipTier2Cascade ? null : {
        mediaInfo: { ...mediaInfo, isHls: true },
        jobMeta: {
          ...jobMeta,
          skipInPageHlsFallback: true,
        },
      },
    };

    jobState.watchdog = createStallWatchdog(async () => {
      if (!activeInPageHlsJobs.has(hlsJobId) || jobState.cancelled) return;
      jobState.cancelled = true;
      try { controller.abort(); } catch (_) {}
      activeInPageHlsJobs.delete(hlsJobId);
      activeBrowserRemuxJobs.delete(hlsJobId);
      if (bridgeJobId) activeBrowserRemuxJobs.delete(bridgeJobId);
      browser.tabs
        .sendMessage(tabId, { type: 'CANCEL_INPAGE_HLS_FETCH', hlsJobId }, { frameId })
        .catch(() => {});
      if (bridgeJobId) await cancelBridgeRemuxJob(bridgeJobId);
      const stallTrace = [...jobState.cascadeTrace, 'T1(InPage): failed (stalled >60s)'];
      const stallDiag = buildErrorDiagnostics({
        frameId,
        isSwHls: true,
        swStatus: jobState.swStatus || capturedSwStatus || 'unknown',
        cascadeTrace: stallTrace,
        targetUrl: m3u8Url,
      });
      emitProgress('error', 0, '', 'Tiến trình bị treo quá 60s — bấm thử lại', {
        suggestLiveCapture: true,
        ...stallDiag,
      });
      await setStatusBadge(tabId, '!', '#EF4444');
    });

    activeInPageHlsJobs.set(hlsJobId, jobState);
    const cancelEntry = {
      controller,
      bridgeJobId,
      tabId,
      isInPageHls: true,
      hlsJobId,
      frameId,
    };
    activeBrowserRemuxJobs.set(hlsJobId, cancelEntry);
    if (bridgeJobId) activeBrowserRemuxJobs.set(bridgeJobId, cancelEntry);

    // 2. Dispatch START_INPAGE_HLS_FETCH to exact frameId where stream was captured
    let startAck = null;
    const hlsStartPayload = {
      type: 'START_INPAGE_HLS_FETCH',
      hlsJobId,
      m3u8Url,
      startConcurrency: tuning.t1Start,
      maxConcurrency: tuning.t1Max,
      slidingWindow: tuning.t1Window,
    };
    try {
      startAck = await browser.tabs.sendMessage(tabId, hlsStartPayload, { frameId });
    } catch (_) {
      startAck = await browser.tabs.sendMessage(tabId, hlsStartPayload);
    }

    if (startAck && startAck.swInfo) {
      capturedSwStatus = String(startAck.swInfo);
      jobState.swStatus = capturedSwStatus;
    }

    if (!startAck || !startAck.ok) {
      throw new Error((startAck && startAck.error) || 'Trang không phản hồi lệnh In-Page HLS (hãy F5 lại trang)');
    }

    emitProgress('downloading', 0);
    await setStatusBadge(tabId, '0%', '#0EA5E9');
    return {
      ok: true,
      viaBridge: true,
      viaBrowserRemux: true,
      viaInPageHls: true,
      jobId: bridgeJobId || hlsJobId,
      targetUrl: m3u8Url,
      diagFrameId: frameId,
      diagIsSwHls: true,
      swStatus: capturedSwStatus || 'pending',
    };
  } catch (err) {
    const existingState = activeInPageHlsJobs.get(hlsJobId);
    if (existingState && existingState.watchdog) existingState.watchdog.stop();
    activeInPageHlsJobs.delete(hlsJobId);
    activeBrowserRemuxJobs.delete(hlsJobId);
    if (bridgeJobId) {
      activeBrowserRemuxJobs.delete(bridgeJobId);
      await cancelBridgeRemuxJob(bridgeJobId);
    }
    const initErrMsg = (err && err.message) || 'In-Page HLS init failed';
    const nextTrace = [
      ...(Array.isArray(jobMeta.cascadeTrace) ? jobMeta.cascadeTrace : []),
      `T1(InPage): failed (${String(initErrMsg).slice(0, 110)})`,
    ];
    if (!jobMeta.skipTier2Cascade) {
      console.info('[SmartHover] Tier-1 In-Page HLS init failed -> auto-cascading to Tier-2 Background Fetch:', m3u8Url);
      if (useBridgeRemux) {
        return await downloadViaBrowserToBridge(
          { ...mediaInfo, isHls: true },
          {
            ...jobMeta,
            skipInPageHlsFallback: true,
            cascadeTrace: nextTrace,
            diagFrameId: frameId,
            diagIsSwHls: true,
            swStatus: capturedSwStatus || jobMeta.swStatus || 'unknown',
          }
        );
      }
      return await handleHlsDownload({
        url: m3u8Url,
        pageUrl: jobMeta.referer || jobMeta.pageUrl || '',
        origin: jobMeta.origin || '',
        pageTitle: jobMeta.pageTitle || title,
        incognito: jobMeta.incognito,
        tabId,
        batchIndex: jobMeta.batchIndex,
        diagFrameId: frameId,
        diagIsSwHls: true,
        swStatus: capturedSwStatus || jobMeta.swStatus || 'unknown',
        cascadeTrace: nextTrace,
        emitBridgeEvents: true,
        localJobId: hlsJobId,
      });
    }
    const diag = buildErrorDiagnostics({
      frameId,
      isSwHls: true,
      swStatus: capturedSwStatus || jobMeta.swStatus || 'unknown',
      cascadeTrace: nextTrace,
      targetUrl: m3u8Url,
    });
    emitProgress('error', 0, '', initErrMsg, {
      suggestLiveCapture: true,
      ...diag,
    });
    await setStatusBadge(tabId, '!', '#EF4444');
    return { ok: false, error: initErrMsg, suggestLiveCapture: true, ...diag };
  }
}

function handleInPageHlsProgress(msg) {
  const job = activeInPageHlsJobs.get(msg.hlsJobId || '');
  if (!job || job.cancelled) return { ok: false };
  if (job.watchdog) job.watchdog.touch();
  const effectiveId = job.bridgeJobId || job.hlsJobId;
  // Speed bytes are counted authoritatively once per received segment in handleInPageHlsSegment (avoids double-counting!)
  if (msg.state === 'rescuing') {
    const rescueCount = Math.max(0, Number(msg.rescueCount) || 0);
    const statusText = msg.statusText || (rescueCount > 0 ? `Cứu ${rescueCount} mảnh...` : 'Đang cứu mảnh...');
    const mJob = managedJobs.get(effectiveId);
    broadcastBridgeProgress(job.tabId, {
      type: 'BRIDGE_DOWNLOAD_PROGRESS',
      jobId: effectiveId,
      localJobId: job.hlsJobId,
      title: job.title,
      tier: 'T1 SW',
      videoId: '',
      targetUrl: job.m3u8Url,
      viaBrowserRemux: true,
      viaInPageHls: true,
      state: 'rescuing',
      percent: job.lastPct > 0 ? job.lastPct : 95,
      rescueCount,
      statusText,
      speedBps: mJob ? mJob.speedBps : 0,
      speedText: mJob ? mJob.speedText : '',
      filename: '',
      error: '',
    });
  }
  return { ok: true };
}

async function handleInPageHlsSegment(msg) {
  const job = activeInPageHlsJobs.get(msg.hlsJobId || '');
  if (!job || job.cancelled || job.controller.signal.aborted) {
    return { ok: false, aborted: true, error: 'Đã hủy tải xuống' };
  }
  try {
    if (job.watchdog) job.watchdog.touch();
    const bytes = toUint8Array(msg.buffer);
    const index = Math.max(0, Number(msg.index) || 0);
    const isInit = Boolean(msg.isInit);
    const totalSegments = Math.max(0, Number(msg.totalSegments) || 0);
    if (totalSegments > 0) job.totalSegments = totalSegments;

    if (job.useBridgeRemux) {
      if (typeof job.enqueueBridgeUpload === 'function') {
        await job.enqueueBridgeUpload(index, isInit, bytes);
      } else {
        await postBinaryToBridgeRemux(
          job.bridgeJobId,
          bytes,
          { index, isInit },
          job.controller.signal
        );
      }
    } else if (isInit) {
      job.inMemoryInitChunk = bytes;
    } else {
      job.inMemoryChunks.set(index, bytes);
    }

    const effectiveId = job.bridgeJobId || job.hlsJobId;
    const mJob = recordManagedJobBytes(effectiveId, bytes.byteLength);

    if (job.watchdog) job.watchdog.touch();
    if (!isInit) {
      if (job.completedIndices) {
        job.completedIndices.add(index);
        job.completedCount = job.completedIndices.size;
      } else {
        job.completedCount++;
      }
      const total = job.totalSegments || job.completedCount;
      const pct = Math.min(99, Math.max(1, Math.round((job.completedCount / total) * 100)));
      if (pct !== job.lastPct) {
        job.lastPct = pct;
        broadcastBridgeProgress(job.tabId, {
          type: 'BRIDGE_DOWNLOAD_PROGRESS',
          jobId: effectiveId,
          localJobId: job.hlsJobId,
          title: job.title,
          tier: 'T1 SW',
          videoId: '',
          targetUrl: job.m3u8Url,
          viaBrowserRemux: true,
          viaInPageHls: true,
          state: 'downloading',
          percent: pct,
          speedBps: mJob ? mJob.speedBps : 0,
          speedText: mJob ? mJob.speedText : '',
          filename: '',
          error: '',
        });
        await setStatusBadge(job.tabId, `${pct}%`, '#0EA5E9');
      }
    }

    return { ok: true, completedCount: job.completedCount, totalSegments: job.totalSegments };
  } catch (err) {
    return {
      ok: false,
      aborted: job.cancelled || job.controller.signal.aborted,
      error: (err && err.message) || 'Lỗi ghi phân đoạn HLS sang Bridge',
    };
  }
}

async function handleInPageHlsDone(msg) {
  const job = activeInPageHlsJobs.get(msg.hlsJobId || '');
  if (!job) return { ok: false };

  if (job.watchdog) job.watchdog.stop();
  activeInPageHlsJobs.delete(job.hlsJobId);
  activeBrowserRemuxJobs.delete(job.hlsJobId);
  if (job.bridgeJobId) activeBrowserRemuxJobs.delete(job.bridgeJobId);

  const effectiveSwStatus = String(msg.swInfo || job.swStatus || 'unknown');

  if (msg.ok && !job.cancelled && !msg.aborted) {
    try {
      broadcastBridgeProgress(job.tabId, {
        type: 'BRIDGE_DOWNLOAD_PROGRESS',
        jobId: job.bridgeJobId || job.hlsJobId,
        localJobId: job.hlsJobId,
        videoId: '',
        targetUrl: job.m3u8Url,
        viaBrowserRemux: true,
        viaInPageHls: true,
        state: 'merging',
        percent: 99,
        filename: '',
        error: '',
      });
      await setStatusBadge(job.tabId, '...', '#8B5CF6');

      let finalFilename = '';
      let finalFilePath = '';
      let finalDownloadsDir = '';
      let finalFileSize = 0;
      let finalDownloadId = null;
      if (job.useBridgeRemux) {
        if (typeof job.drainBridgeUploads === 'function') {
          await job.drainBridgeUploads();
        }
        const finResp = await fetchWithTimeout(
          `${getBridgeBaseUrl()}/remux/finish/${encodeURIComponent(job.bridgeJobId)}`,
          { method: 'POST' },
          BRIDGE_FINISH_TIMEOUT_MS
        );
        const finData = await finResp.json().catch(() => ({}));
        if (!finResp.ok || !finData.ok) {
          throw new Error((finData && finData.error) || 'FFmpeg ghép các phân đoạn .ts thành MP4 thất bại.');
        }
        finalFilename = finData.filename || '';
        finalFilePath = finData.filePath || finData.path || '';
        finalDownloadsDir = finData.downloadsDir || '';
        finalFileSize = finData.fileSize || finData.bytes || 0;
      } else {
        // In-memory Blob merge when Bridge is offline -> still succeeds via Page Service Worker!
        const parts = [];
        const isFmp4 = Boolean(job.inMemoryInitChunk);
        if (job.inMemoryInitChunk) parts.push(job.inMemoryInitChunk);
        const orderedKeys = Array.from(job.inMemoryChunks.keys()).sort((a, b) => a - b);
        for (const k of orderedKeys) {
          parts.push(job.inMemoryChunks.get(k));
        }
        job.inMemoryChunks.clear();
        job.inMemoryInitChunk = null;
        if (parts.length === 0) {
          throw new Error('Không có phân đoạn HLS nào được nhận từ trang.');
        }
        const outExt = isFmp4 ? 'mp4' : 'ts';
        const outMime = isFmp4 ? 'video/mp4' : 'video/mp2t';
        const mergedBlob = new Blob(parts, { type: outMime });
        finalFileSize = mergedBlob.size || 0;
        finalFilename = buildCleanFilename({
          pageUrl: job.pageUrl,
          pageTitle: job.pageTitle,
          url: job.m3u8Url,
          ext: outExt,
          mimeType: outMime,
          format: outExt.toUpperCase(),
          mediaType: 'VID',
          batchIndex: job.batchIndex,
        });
        const dlRes = await downloadBlobInBackground(mergedBlob, finalFilename, job.incognito, job.tabId, true);
        if (!dlRes || !dlRes.ok) {
          throw new Error((dlRes && dlRes.error) || 'Lưu tệp HLS thất bại.');
        }
        if (typeof dlRes.downloadId === 'number') {
          finalDownloadId = dlRes.downloadId;
        }
      }

      broadcastBridgeProgress(job.tabId, {
        type: 'BRIDGE_DOWNLOAD_PROGRESS',
        jobId: job.bridgeJobId || job.hlsJobId,
        localJobId: job.hlsJobId,
        videoId: '',
        targetUrl: job.m3u8Url,
        viaBrowserRemux: true,
        viaInPageHls: true,
        state: 'done',
        percent: 100,
        filename: finalFilename,
        filePath: finalFilePath,
        downloadsDir: finalDownloadsDir,
        downloadId: finalDownloadId,
        fileSize: finalFileSize,
        error: '',
      });
      await setStatusBadge(job.tabId, '✓', '#10B981');
      setTimeout(() => restoreTabBadge(job.tabId), 3000);
      return { ok: true, filename: finalFilename, filePath: finalFilePath, downloadsDir: finalDownloadsDir, downloadId: finalDownloadId, fileSize: finalFileSize };
    } catch (err) {
      if (job.bridgeJobId) await cancelBridgeRemuxJob(job.bridgeJobId);
      const errMsg = (err && err.message) || 'FFmpeg ghép HLS thất bại';
      const mergeTrace = [...(Array.isArray(job.cascadeTrace) ? job.cascadeTrace : []), `T1(InPage): merge failed (${String(errMsg).slice(0, 110)})`];
      const diag = buildErrorDiagnostics({
        frameId: job.frameId,
        isSwHls: true,
        swStatus: effectiveSwStatus,
        cascadeTrace: mergeTrace,
        targetUrl: job.m3u8Url,
      });
      broadcastBridgeProgress(job.tabId, {
        type: 'BRIDGE_DOWNLOAD_PROGRESS',
        jobId: job.bridgeJobId || job.hlsJobId,
        localJobId: job.hlsJobId,
        videoId: '',
        viaBrowserRemux: true,
        viaInPageHls: true,
        suggestLiveCapture: true,
        state: 'error',
        percent: 0,
        filename: '',
        error: errMsg,
        ...diag,
      });
      await setStatusBadge(job.tabId, '!', '#EF4444');
      return { ok: false, error: errMsg, suggestLiveCapture: true, ...diag };
    }
  }

  // Error or cancelled -> Auto-Cascade Tier-1 -> Tier-2 (Background Fetch) on ANY non-aborted non-DRM failure!
  if (job.bridgeJobId) await cancelBridgeRemuxJob(job.bridgeJobId);
  const aborted = Boolean(job.cancelled || msg.aborted);
  const rawErr = aborted ? 'Đã hủy tải xuống' : (msg.error || `HTTP ${msg.httpStatus || '?'} In-Page HLS thất bại`);
  const isDrmError = /DRM/i.test(rawErr);
  const t1FailTrace = [
    ...(Array.isArray(job.cascadeTrace) ? job.cascadeTrace : []),
    `T1(InPage): failed (${String(rawErr).slice(0, 110)})`,
  ];
  const shouldCascadeToTier2 = !aborted && !isDrmError && Boolean(job.cascadeContext);

  if (shouldCascadeToTier2) {
    console.info('[SmartHover] Tier-1 In-Page HLS failed -> auto-cascading to Tier-2 Background Fetch:', job.m3u8Url);
    if (job.useBridgeRemux) {
      return await downloadViaBrowserToBridge(job.cascadeContext.mediaInfo, {
        ...job.cascadeContext.jobMeta,
        previousJobId: job.bridgeJobId || job.hlsJobId,
        skipInPageHlsFallback: true,
        cascadeTrace: t1FailTrace,
        diagFrameId: job.frameId,
        diagIsSwHls: true,
        swStatus: effectiveSwStatus,
      });
    }
    return await handleHlsDownload({
      url: job.m3u8Url,
      pageUrl: job.cascadeContext.jobMeta.referer || job.pageUrl || '',
      origin: job.cascadeContext.jobMeta.origin || '',
      pageTitle: job.pageTitle || job.title,
      incognito: job.incognito,
      tabId: job.tabId,
      batchIndex: job.batchIndex,
      diagFrameId: job.frameId,
      diagIsSwHls: true,
      swStatus: effectiveSwStatus,
      cascadeTrace: t1FailTrace,
      emitBridgeEvents: true,
      localJobId: job.hlsJobId,
    });
  }

  const displayErr = !aborted
    ? `${rawErr} — hãy dùng nút REC (⚡ Fast REC)`
    : rawErr;
  const diag = buildErrorDiagnostics({
    frameId: job.frameId,
    isSwHls: true,
    swStatus: effectiveSwStatus,
    cascadeTrace: t1FailTrace,
    targetUrl: job.m3u8Url,
  });

  broadcastBridgeProgress(job.tabId, {
    type: 'BRIDGE_DOWNLOAD_PROGRESS',
    jobId: job.bridgeJobId || job.hlsJobId,
    localJobId: job.hlsJobId,
    videoId: '',
    viaBrowserRemux: true,
    viaInPageHls: true,
    suggestLiveCapture: !aborted,
    ...diag,
    state: 'error',
    percent: 0,
    filename: '',
    error: displayErr,
  });

  if (aborted) {
    await restoreTabBadge(job.tabId);
  } else {
    await setStatusBadge(job.tabId, '!', '#EF4444');
  }
  return { ok: false, error: displayErr, suggestLiveCapture: !aborted, ...diag };
}

async function cancelBridgeRemuxJob(bridgeJobId) {
  if (!bridgeJobId) return;
  try {
    await fetchWithTimeout(
      `${getBridgeBaseUrl()}/remux/cancel/${encodeURIComponent(bridgeJobId)}`,
      { method: 'POST' },
      2500
    );
  } catch (_) {
    // ignore
  }
}

async function downloadViaBrowserToBridge(mediaInfo, jobMeta) {
  const tabId = typeof jobMeta.tabId === 'number' ? jobMeta.tabId : -1;
  const targetUrl = mediaInfo.url;
  const title = jobMeta.title || 'video';
  const controller = new AbortController();
  const signal = controller.signal;
  const localJobId = jobMeta.previousJobId || `fx_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;

  let bridgeJobId = '';
  let stalledOut = false;

  const watchdog = createStallWatchdog(() => {
    stalledOut = true;
    try { controller.abort(); } catch (_) {}
  });

  const activeEntry = {
    controller,
    bridgeJobId: '',
    tabId,
  };
  activeBrowserRemuxJobs.set(localJobId, activeEntry);

  const emitProgress = (state, percent, filename = '', error = '', suggestLiveCapture = false, extra = {}) => {
    const mJob = managedJobs.get(bridgeJobId || localJobId);
    broadcastBridgeProgress(tabId, {
      type: 'BRIDGE_DOWNLOAD_PROGRESS',
      jobId: bridgeJobId || localJobId,
      localJobId,
      title,
      tier: 'T2 BG',
      videoId: '',
      targetUrl,
      viaBrowserRemux: true,
      suggestLiveCapture,
      speedBps: mJob ? mJob.speedBps : 0,
      speedText: mJob ? mJob.speedText : '',
      state,
      percent,
      filename,
      error,
      ...extra,
    });
  };

  const jobFrameId = typeof jobMeta.diagFrameId === 'number'
    ? jobMeta.diagFrameId
    : (typeof jobMeta.frameId === 'number' ? jobMeta.frameId : 0);
  const idleTimeoutMs = Math.max(50, Number(jobMeta.idleTimeoutMs) || IDLE_SEGMENT_TIMEOUT_MS);
  const retryBackoffList = Array.isArray(jobMeta.retryBackoffMs) && jobMeta.retryBackoffMs.length > 0
    ? jobMeta.retryBackoffMs
    : RETRY_BACKOFF_MS;
  const rescueBackoffList = Array.isArray(jobMeta.rescueBackoffMs) && jobMeta.rescueBackoffMs.length > 0
    ? jobMeta.rescueBackoffMs
    : RESCUE_BACKOFF_MS;
  const degradedSpacingMs = typeof jobMeta.spacingMs === 'number'
    ? Math.max(0, jobMeta.spacingMs)
    : BROWSER_HLS_DEGRADED_SPACING_MS;

  if (jobMeta.lockKey) setActiveJobLock(jobMeta.lockKey, localJobId);
  upsertManagedJob(localJobId, {
    localJobId,
    title,
    targetUrl,
    tabId,
    frameId: jobFrameId,
    tier: 'T2 BG',
    state: 'switching',
    percent: 0,
    retryPayload: jobMeta.retryPayload || null,
    lockKey: jobMeta.lockKey || '',
  });

  try {
    // Brief visual cue that Firefox Browser-Fetch -> Bridge FFmpeg mode is active
    emitProgress('switching', 0, '', '');
    await setStatusBadge(tabId, 'FX', '#6366F1');

    // Merge exact captured headers for URL + host + fallbacks + explicit jobMeta.cookie/userAgent + cookie jar fallback
    const captured = lookupCapturedHeaders(targetUrl, tabId);
    let fallbackCookies = captured.cookie || jobMeta.cookie || '';
    if (!fallbackCookies) {
      fallbackCookies = await collectCookiesForBridge([targetUrl, captured.referer, jobMeta.referer].filter(Boolean), jobMeta.cookieStoreId);
    }

    const mergedHeaders = {
      ...captured,
      referer: captured.referer || jobMeta.referer || '',
      origin: captured.hasOrigin ? captured.origin : (captured.origin || jobMeta.origin || ''),
      hasOrigin: Boolean(captured.hasOrigin || captured.origin || jobMeta.origin),
      userAgent: jobMeta.userAgent || captured.userAgent || navigator.userAgent || '',
      cookie: fallbackCookies,
      extraHeaders: {
        ...(jobMeta.extraHeaders || {}),
        ...(captured.extraHeaders || {}),
      },
    };

    // Probe target URL in Firefox context (uses Firefox's exact TLS fingerprint + active session cookies)
    const initialResp = await fetchInFirefoxWithCapturedHeaders(targetUrl, mergedHeaders, tabId, signal);
    const respCt = (initialResp.headers.get('content-type') || '').toLowerCase();
    const looksHls =
      Boolean(mediaInfo.isHls) ||
      isHlsUrl(targetUrl, respCt, mediaInfo.format) ||
      respCt.includes('mpegurl') ||
      respCt.includes('text/plain');

    let playlistText = '';
    let isConfirmedHls = false;

    if (looksHls) {
      playlistText = await initialResp.text();
      if (playlistText.trimStart().startsWith('#EXTM3U')) {
        isConfirmedHls = true;
      }
    }

    if (isConfirmedHls) {
      // --- HLS Pipeline: Master -> Media -> AES-128 / fMP4 -> 6 parallel workers -> Bridge FFmpeg ---
      let mediaPlaylistUrl = targetUrl;

      if (playlistText.includes('#EXT-X-STREAM-INF')) {
        const variants = parseMasterPlaylist(playlistText, mediaPlaylistUrl);
        if (variants.length === 0) {
          throw new Error('Không tìm thấy luồng hợp lệ trong Master Playlist (.m3u8).');
        }
        mediaPlaylistUrl = variants[0].url;
        const variantHeaders = {
          ...mergedHeaders,
          ...lookupCapturedHeaders(mediaPlaylistUrl, tabId),
          extraHeaders: {
            ...(mergedHeaders.extraHeaders || {}),
            ...(lookupCapturedHeaders(mediaPlaylistUrl, tabId).extraHeaders || {}),
          },
        };
        const mediaResp = await fetchInFirefoxWithCapturedHeaders(mediaPlaylistUrl, variantHeaders, tabId, signal);
        playlistText = await mediaResp.text();
      }

      const { initMapUrl, segments } = parseMediaPlaylist(playlistText, mediaPlaylistUrl);
      if (segments.length === 0) {
        throw new Error('Playlist .m3u8 không có phân đoạn video nào.');
      }

      // Check for DRM (SAMPLE-AES / Widevine / FairPlay)
      const drmSeg = segments.find((s) => s.key && s.key.unsupported);
      if (drmSeg) {
        throw new Error('Video được mã hóa DRM — không thể tải trực tiếp');
      }

      const isFmp4 = Boolean(initMapUrl) || segments.some((s) => /\.(?:m4s|mp4)(?:$|\?)/i.test(s.url));

      // 1. Initialize streaming temp folder on Local Bridge
      const tuning = getSpeedTuning();
      const initResp = await fetchWithTimeout(
        `${getBridgeBaseUrl()}/remux/init`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title,
            url: targetUrl,
            tier: 'T2 BG',
            ext: 'mp4',
            isFmp4,
            isDirectSingle: false,
            totalSegments: segments.length,
            subfolder: tuning.subfolder || undefined,
          }),
        },
        5000,
        signal
      );
      const initData = await initResp.json().catch(() => ({}));
      if (!initResp.ok || !initData.ok || !initData.jobId) {
        throw new Error((initData && initData.error) || 'Không thể khởi tạo /remux/init trên Bridge.');
      }
      bridgeJobId = initData.jobId;
      activeEntry.bridgeJobId = bridgeJobId;
      activeBrowserRemuxJobs.set(bridgeJobId, activeEntry);
      if (jobMeta.lockKey) setActiveJobLock(jobMeta.lockKey, bridgeJobId);
      migrateManagedJobId(localJobId, bridgeJobId, {
        localJobId,
        title,
        targetUrl,
        tabId,
        frameId: jobFrameId,
        tier: 'T2 BG',
        state: 'downloading',
        percent: 0,
        retryPayload: jobMeta.retryPayload || null,
        lockKey: jobMeta.lockKey || '',
      });

      emitProgress('downloading', 0);
      await setStatusBadge(tabId, '0%', '#0EA5E9');

      const segFetchScopeOpts = {
        frameId: jobFrameId,
        jobId: localJobId,
        idleTimeoutMs,
        readMode: 'arrayBuffer',
        onProgressBytes: (delta) => {
          watchdog.touch();
          recordManagedJobBytes(bridgeJobId || localJobId, delta);
        },
      };

      // 2. Upload #EXT-X-MAP init segment if fMP4
      if (initMapUrl) {
        const initBuf = await fetchInFirefoxWithCapturedHeaders(initMapUrl, mergedHeaders, tabId, signal, segFetchScopeOpts);
        const initBytes = new Uint8Array(initBuf);
        await postBinaryToBridgeRemux(bridgeJobId, initBytes, { index: 0, isInit: true }, signal);
      }

      // 3. Adaptive Concurrency (Balanced: 4 -> 8 -> 10+; Turbo: 8 -> 16; graceful half-step on throttle)
      //    + Decoupled Bounded Upload Pipeline + Idle Timeout 25s + Failed-Segment Rescue Pass!
      const keyCache = new Map();
      const t2StartConc = Math.min(segments.length, Math.max(BROWSER_HLS_MIN_CONCURRENCY, tuning.t2Start || BROWSER_HLS_START_CONCURRENCY));
      const t2MaxConc = Math.min(segments.length, Math.max(t2StartConc, tuning.t2Max || BROWSER_HLS_MAX_CONCURRENCY));
      let nextIdx = 0;
      let completedCount = 0;
      let lastReportedPct = -1;
      let currentConcurrency = t2StartConc;
      let currentSpacingMs = 0;
      let consecutiveClean = 0;
      let earlyAuthFails = 0;
      let fastFailErr = null;
      const concurrencyHistory = [currentConcurrency];
      const failedItems = [];

      // Decoupled Upload Pipeline: allows fetch workers to immediately start next segment while Bridge writes to disk
      const MAX_UPLOAD_INFLIGHT = 6;
      const activeUploads = new Set();
      const uploadSlotWaiters = [];
      let uploadFatalErr = null;
      const waitForUploadSlot = async () => {
        while (activeUploads.size >= MAX_UPLOAD_INFLIGHT) {
          if (uploadFatalErr) throw uploadFatalErr;
          if (signal.aborted) throw new Error('Đã hủy tải xuống');
          await new Promise((r) => uploadSlotWaiters.push(r));
        }
        if (uploadFatalErr) throw uploadFatalErr;
      };
      const enqueueSegmentUpload = async (segIndex, bytes) => {
        await waitForUploadSlot();
        const p = postBinaryToBridgeRemux(bridgeJobId, bytes, { index: segIndex, isInit: false }, signal)
          .catch((err) => {
            if (!uploadFatalErr) uploadFatalErr = err;
          })
          .finally(() => {
            activeUploads.delete(p);
            while (activeUploads.size < MAX_UPLOAD_INFLIGHT && uploadSlotWaiters.length > 0) {
              uploadSlotWaiters.shift()();
            }
          });
        activeUploads.add(p);
      };
      const drainSegmentUploads = async () => {
        while (activeUploads.size > 0) {
          await Promise.allSettled(Array.from(activeUploads));
        }
        if (uploadFatalErr) throw uploadFatalErr;
      };

      const getAesKey = async (keyUri) => {
        if (keyCache.has(keyUri)) return keyCache.get(keyUri);
        const p = (async () => {
          const kBuf = await fetchInFirefoxWithCapturedHeaders(keyUri, mergedHeaders, tabId, signal, segFetchScopeOpts);
          return await crypto.subtle.importKey('raw', kBuf, { name: 'AES-CBC' }, false, ['decrypt']);
        })();
        keyCache.set(keyUri, p);
        p.catch(() => {
          if (keyCache.get(keyUri) === p) keyCache.delete(keyUri);
        });
        return p;
      };

      const fetchDecryptAndUploadSegment = async (seg, segIndex, maxRetries, backoffList, syncUpload = false) => {
        let lastErr;
        for (let attempt = 0; attempt <= maxRetries; attempt++) {
          if (signal.aborted) throw new Error('Đã hủy tải xuống');
          try {
            const segCaptured = lookupCapturedHeaders(seg.url, tabId);
            const segHeaders = {
              ...mergedHeaders,
              ...segCaptured,
              referer: segCaptured.referer || mergedHeaders.referer,
              origin: segCaptured.hasOrigin ? segCaptured.origin : (segCaptured.origin || mergedHeaders.origin),
              hasOrigin: Boolean(segCaptured.hasOrigin || mergedHeaders.hasOrigin),
              cookie: segCaptured.cookie || mergedHeaders.cookie,
              extraHeaders: {
                ...(mergedHeaders.extraHeaders || {}),
                ...(segCaptured.extraHeaders || {}),
              },
            };

            let rawBuf = await fetchInFirefoxWithCapturedHeaders(seg.url, segHeaders, tabId, signal, segFetchScopeOpts);
            if (!rawBuf || rawBuf.byteLength === 0) {
              throw new Error('Phân đoạn rỗng (0 bytes)');
            }

            let outBytes;
            if (seg.key && seg.key.method === 'AES-128' && seg.key.uri) {
              watchdog.touch();
              const cryptoKey = await getAesKey(seg.key.uri);
              const iv = buildAesIv(seg.key.ivHex, seg.sequence);
              const decrypted = await crypto.subtle.decrypt({ name: 'AES-CBC', iv }, cryptoKey, rawBuf);
              rawBuf = null;
              outBytes = new Uint8Array(decrypted);
            } else {
              outBytes = new Uint8Array(rawBuf);
              rawBuf = null;
            }

            if (syncUpload) {
              await postBinaryToBridgeRemux(bridgeJobId, outBytes, { index: segIndex, isInit: false }, signal);
            } else {
              await enqueueSegmentUpload(segIndex, outBytes);
            }
            outBytes = null;
            watchdog.touch();
            return;
          } catch (err) {
            lastErr = err;
            if (signal.aborted) throw err;
            watchdog.touch(); // Keep smart watchdog alive during active segment retry!
            if (err && (err.httpStatus === 403 || err.httpStatus === 401)) {
              throw err;
            }
            if (attempt < maxRetries) {
              const delayMs = backoffList[attempt] !== undefined ? backoffList[attempt] : (backoffList[backoffList.length - 1] || 2000);
              await new Promise((r) => setTimeout(r, delayMs));
            }
          }
        }
        throw lastErr || new Error(`Lỗi tải phân đoạn #${segIndex}`);
      };

      const onCdnError = (err) => {
        consecutiveClean = 0;
        const status = (err && err.httpStatus) || 0;
        const shouldShrink = Boolean(
          status === 429 ||
            status === 503 ||
            status >= 500 ||
            (err && (err.isTimeout || err.isIdleTimeout)) ||
            /NetworkError|Failed to fetch|timeout|đứng im/i.test((err && err.message) || '')
        );
        if (shouldShrink && currentConcurrency > BROWSER_HLS_MIN_CONCURRENCY) {
          currentConcurrency =
            status === 429
              ? BROWSER_HLS_MIN_CONCURRENCY
              : Math.max(BROWSER_HLS_MIN_CONCURRENCY, Math.floor(currentConcurrency / 2));
          currentSpacingMs = degradedSpacingMs;
          concurrencyHistory.push(currentConcurrency);
        }
      };

      const onCdnSuccess = () => {
        consecutiveClean++;
        if (consecutiveClean >= 4 && currentConcurrency < t2MaxConc) {
          const step = currentConcurrency < 8 ? 2 : 4;
          currentConcurrency = Math.min(t2MaxConc, currentConcurrency + step);
          currentSpacingMs = 0;
          consecutiveClean = 0;
          concurrencyHistory.push(currentConcurrency);
        }
      };

      // Dynamic Adaptive Worker Pool (scales 4 -> 6 on smooth runs, shrinks to 2 on throttling/timeouts)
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
                await fetchDecryptAndUploadSegment(segments[idx], idx, BROWSER_SEG_MAX_RETRIES, retryBackoffList);
                completedCount++;
                onCdnSuccess();
                watchdog.touch();
                const pct = Math.min(99, Math.round((completedCount / segments.length) * 100));
                if (pct !== lastReportedPct) {
                  lastReportedPct = pct;
                  emitProgress('downloading', pct);
                  await setStatusBadge(tabId, `${pct}%`, '#0EA5E9');
                }
              } catch (segErr) {
                if (signal.aborted) {
                  fastFailErr = segErr;
                  return;
                }
                onCdnError(segErr);
                const status = (segErr && segErr.httpStatus) || 0;
                // Fast-fail ONLY if 0 segments succeeded and initial segments are immediately 403/401
                // so Tier 2 cascades cleanly to Tier 3 yt-dlp.
                if (completedCount === 0 && (status === 403 || status === 401)) {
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

      // 3b. Failed-Segment Rescue Pass (sequential 1 worker, delays 2s -> 4s -> 6s, token refresh on 403/401!)
      let rescuedCount = 0;
      const stillFailed = [];
      if (failedItems.length > 0) {
        if (signal.aborted) throw new Error('Đã hủy tải xuống');
        failedItems.sort((a, b) => a.index - b.index);
        watchdog.touch();

        // If any segment failed with 403/401, check tabMediaMap for a fresher manifest URL to refresh expiring tokens!
        const hasAuthErr = failedItems.some((f) => f.httpStatus === 403 || f.httpStatus === 401);
        if (hasAuthErr && tabId >= 0) {
          try {
            const tabMap = tabMediaMap.get(tabId);
            const targetOrigin = safeOriginFromUrl(mediaPlaylistUrl);
            let newestManifestUrl = mediaPlaylistUrl;
            let newestTs = 0;
            if (tabMap) {
              for (const entry of tabMap.values()) {
                if (entry && entry.isHls && entry.url && safeOriginFromUrl(entry.url) === targetOrigin) {
                  const ts = entry.capturedAt || entry.timestamp || 0;
                  if (ts > newestTs) {
                    newestTs = ts;
                    newestManifestUrl = entry.url;
                  }
                }
              }
            }
            const freshText = await fetchInFirefoxWithCapturedHeaders(newestManifestUrl, mergedHeaders, tabId, signal, {
              frameId: jobFrameId,
              jobId: localJobId,
              idleTimeoutMs,
              readMode: 'text',
            });
            if (freshText && freshText.trimStart().startsWith('#EXTM3U') && !freshText.includes('#EXT-X-STREAM-INF')) {
              const parsedFresh = parseMediaPlaylist(freshText, newestManifestUrl);
              if (parsedFresh.segments.length >= segments.length) {
                for (const item of failedItems) {
                  if (parsedFresh.segments[item.index]) {
                    item.seg = parsedFresh.segments[item.index];
                  }
                }
              }
            }
          } catch (_) {
            // Continue rescue with existing segment URLs
          }
        }

        let remaining = failedItems.length;
        for (const item of failedItems) {
          if (signal.aborted) throw new Error('Đã hủy tải xuống');
          emitProgress('rescuing', Math.min(99, Math.round((completedCount / segments.length) * 100)), '', '', false, {
            rescueCount: remaining,
            statusText: `Cứu ${remaining} mảnh...`,
          });
          await setStatusBadge(tabId, `R${remaining}`, '#F59E0B');

          let rescued = false;
          let finalSegErr = item.lastErr;
          for (let rAttempt = 0; rAttempt < rescueBackoffList.length; rAttempt++) {
            if (signal.aborted) throw new Error('Đã hủy tải xuống');
            watchdog.touch();
            const waitMs = rescueBackoffList[rAttempt];
            if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
            if (signal.aborted) throw new Error('Đã hủy tải xuống');
            try {
              await fetchDecryptAndUploadSegment(item.seg, item.index, 0, [], true);
              completedCount++;
              rescuedCount++;
              rescued = true;
              break;
            } catch (rErr) {
              finalSegErr = (rErr && rErr.message) || finalSegErr;
              watchdog.touch();
            }
          }
          remaining--;
          if (!rescued) {
            stillFailed.push({ index: item.index, lastErr: finalSegErr });
          }
        }
      }

      // Ensure all pipelined uploads have flushed cleanly to Bridge before FFmpeg remux!
      await drainSegmentUploads();

      if (stillFailed.length > 0) {
        throw new Error(`Thiếu ${stillFailed.length}/${segments.length} mảnh sau vòng cứu hộ (${stillFailed[0].lastErr})`);
      }

      // 4. Ask Local Bridge to remux segments into final .mp4 via FFmpeg & clean temp dir
      watchdog.pause();
      emitProgress('merging', 99);
      await setStatusBadge(tabId, '...', '#8B5CF6');

      const finResp = await fetchWithTimeout(
        `${getBridgeBaseUrl()}/remux/finish/${encodeURIComponent(bridgeJobId)}`,
        { method: 'POST' },
        BRIDGE_FINISH_TIMEOUT_MS,
        signal
      );
      const finData = await finResp.json().catch(() => ({}));
      if (!finResp.ok || !finData.ok) {
        throw new Error((finData && finData.error) || 'FFmpeg ghép video thất bại.');
      }

      emitProgress('done', 100, finData.filename || '', '', false, {
        filePath: finData.filePath || finData.path || '',
        downloadsDir: finData.downloadsDir || '',
        fileSize: finData.fileSize || finData.bytes || 0,
      });
      await setStatusBadge(tabId, '✓', '#10B981');
      setTimeout(() => restoreTabBadge(tabId), 3000);
      return {
        ok: true,
        viaBridge: true,
        viaBrowserRemux: true,
        jobId: bridgeJobId,
        filename: finData.filename,
        filePath: finData.filePath || finData.path || '',
        downloadsDir: finData.downloadsDir || '',
        rescuedCount,
        concurrencyHistory,
      };
    } else {
      // --- Single-File Direct MP4/WebM Pipeline: IDM-Style Multi-Part Parallel Range OR Pipelined Streaming -> Bridge ---
      const tuning = getSpeedTuning();
      const outExt = resolveExtension({
        ext: mediaInfo.ext,
        mimeType: respCt || mediaInfo.mimeType,
        format: mediaInfo.format,
        url: targetUrl,
        mediaType: 'VID',
      });

      const totalBytes = parseInt(initialResp.headers.get('content-length') || '0', 10) || 0;
      const acceptRangesHdr = (initialResp.headers.get('accept-ranges') || '').toLowerCase();
      const canUseMultiPart = Boolean(
        tuning.multiPartEnabled &&
          tuning.multiPartConnections > 1 &&
          totalBytes >= MULTIPART_MIN_BYTES &&
          acceptRangesHdr.includes('bytes')
      );
      if (jobMeta.requireBinaryMedia) {
        assertValidBinaryMediaContentType(respCt, 'video');
      }

      const initResp = await fetchWithTimeout(
        `${getBridgeBaseUrl()}/remux/init`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title,
            url: targetUrl,
            tier: canUseMultiPart ? `T2 x${tuning.multiPartConnections}` : 'T2 BG',
            ext: outExt,
            isFmp4: false,
            isDirectSingle: true,
            isOffsetMode: canUseMultiPart,
            totalSize: totalBytes,
            totalSegments: 0,
            subfolder: tuning.subfolder || undefined,
          }),
        },
        5000,
        signal
      );
      const initData = await initResp.json().catch(() => ({}));
      if (!initResp.ok || !initData.ok || !initData.jobId) {
        throw new Error((initData && initData.error) || 'Không thể khởi tạo /remux/init trên Bridge.');
      }
      bridgeJobId = initData.jobId;
      activeEntry.bridgeJobId = bridgeJobId;
      activeBrowserRemuxJobs.set(bridgeJobId, activeEntry);
      if (jobMeta.lockKey) setActiveJobLock(jobMeta.lockKey, bridgeJobId);
      migrateManagedJobId(localJobId, bridgeJobId, {
        localJobId,
        title,
        targetUrl,
        tabId,
        frameId: jobFrameId,
        tier: canUseMultiPart ? `T2 x${tuning.multiPartConnections}` : 'T2 BG',
        state: 'downloading',
        percent: 0,
        retryPayload: jobMeta.retryPayload || null,
        lockKey: jobMeta.lockKey || '',
      });

      emitProgress('downloading', 0);
      await setStatusBadge(tabId, '0%', '#0EA5E9');

      let multiPartDone = false;
      if (canUseMultiPart) {
        try {
          if (initialResp.body && typeof initialResp.body.cancel === 'function') {
            try { await initialResp.body.cancel(); } catch (_) {}
          }
          const sliceSize = MULTIPART_CHUNK_BYTES;
          const slices = [];
          for (let start = 0; start < totalBytes; start += sliceSize) {
            slices.push({ start, end: Math.min(totalBytes - 1, start + sliceSize - 1) });
          }

          // Probe first slice to confirm real HTTP 206 Partial Content support before fanning out
          const firstSlice = slices[0];
          const probeResp = await fetchInFirefoxWithCapturedHeaders(targetUrl, mergedHeaders, tabId, signal, {
            frameId: jobFrameId,
            jobId: localJobId,
            idleTimeoutMs,
            range: `bytes=${firstSlice.start}-${firstSlice.end}`,
          });
          if (probeResp.status === 206) {
            const firstBuf = new Uint8Array(
              await readResponseWithIdleTimeout(probeResp, 'arrayBuffer', signal, {
                idleTimeoutMs,
                onProgressBytes: (d) => {
                  watchdog.touch();
                  recordManagedJobBytes(bridgeJobId, d);
                },
              })
            );
            if (jobMeta.requireBinaryMedia) {
              assertValidBinaryMediaBytes(firstBuf, 'video');
            }
            await postBinaryToBridgeRemux(bridgeJobId, firstBuf, { offset: 0, totalSize: totalBytes }, signal);

            let receivedMp = firstBuf.byteLength;
            let lastMpPct = Math.min(99, Math.round((receivedMp / totalBytes) * 100));
            emitProgress('downloading', lastMpPct);
            await setStatusBadge(tabId, `${lastMpPct}%`, '#0EA5E9');

            let nextSliceIdx = 1;
            let mpErr = null;
            const workerCount = Math.min(tuning.multiPartConnections, Math.max(1, slices.length - 1));
            const mpWorkers = Array.from({ length: workerCount }, async () => {
              while (!mpErr) {
                const sIdx = nextSliceIdx++;
                if (sIdx >= slices.length) break;
                const sl = slices[sIdx];
                let sliceOk = false;
                let lastSErr = null;
                for (let attempt = 0; attempt <= 2; attempt++) {
                  if (signal.aborted || mpErr) return;
                  try {
                    const partResp = await fetchInFirefoxWithCapturedHeaders(targetUrl, mergedHeaders, tabId, signal, {
                      frameId: jobFrameId,
                      jobId: localJobId,
                      idleTimeoutMs,
                      range: `bytes=${sl.start}-${sl.end}`,
                    });
                    if (partResp.status !== 206 && partResp.status !== 200) {
                      throw new Error(`HTTP ${partResp.status} range ${sl.start}-${sl.end}`);
                    }
                    const partBuf = new Uint8Array(
                      await readResponseWithIdleTimeout(partResp, 'arrayBuffer', signal, {
                        idleTimeoutMs,
                        onProgressBytes: (d) => {
                          watchdog.touch();
                          recordManagedJobBytes(bridgeJobId, d);
                        },
                      })
                    );
                    await postBinaryToBridgeRemux(bridgeJobId, partBuf, { offset: sl.start, totalSize: totalBytes }, signal);
                    receivedMp += partBuf.byteLength;
                    watchdog.touch();
                    const pct = Math.min(99, Math.round((receivedMp / totalBytes) * 100));
                    if (pct !== lastMpPct) {
                      lastMpPct = pct;
                      emitProgress('downloading', pct);
                      await setStatusBadge(tabId, `${pct}%`, '#0EA5E9');
                    }
                    sliceOk = true;
                    break;
                  } catch (e) {
                    lastSErr = e;
                    if (attempt < 2) await new Promise((r) => setTimeout(r, 600 * (attempt + 1)));
                  }
                }
                if (!sliceOk) {
                  if (!mpErr) mpErr = lastSErr || new Error(`Lỗi tải đoạn ${sl.start}-${sl.end}`);
                  return;
                }
              }
            });
            await Promise.all(mpWorkers);
            if (mpErr) throw mpErr;
            multiPartDone = true;
          } else {
            // Server ignored Range header and returned 200 OK -> stream this response directly!
            const fallbackBuf = new Uint8Array(await readResponseWithIdleTimeout(probeResp, 'arrayBuffer', signal, {
              idleTimeoutMs,
              onProgressBytes: (d) => {
                watchdog.touch();
                recordManagedJobBytes(bridgeJobId, d);
              },
            }));
            if (jobMeta.requireBinaryMedia) assertValidBinaryMediaBytes(fallbackBuf, 'video');
            await postBinaryToBridgeRemux(bridgeJobId, fallbackBuf, { offset: 0, totalSize: fallbackBuf.byteLength }, signal);
            multiPartDone = true;
          }
        } catch (mpFailErr) {
          if (signal.aborted) throw mpFailErr;
          throw mpFailErr;
        }
      }

      if (!multiPartDone) {
        let receivedBytes = 0;
        let chunkIdx = 0;
        let lastPct = -1;
        let validatedFirstBinary = !jobMeta.requireBinaryMedia;

        if (initialResp.body && typeof initialResp.body.getReader === 'function') {
          const reader = initialResp.body.getReader();
          let pendingChunks = [];
          let pendingSize = 0;
          let uploadChain = Promise.resolve();
          let uploadErr = null;
          let inFlightUploads = 0;

          const enqueueFlush = async () => {
            if (pendingSize === 0) return;
            const merged = new Uint8Array(pendingSize);
            let offset = 0;
            for (const c of pendingChunks) {
              merged.set(c, offset);
              offset += c.byteLength;
            }
            pendingChunks = [];
            pendingSize = 0;
            if (!validatedFirstBinary) {
              assertValidBinaryMediaBytes(merged, 'video');
              validatedFirstBinary = true;
            }
            const thisIdx = chunkIdx++;
            // Pipeline up to 2 chunks in-flight so reader.read() never stalls waiting for localhost disk flush
            if (inFlightUploads >= 2) {
              await uploadChain;
              if (uploadErr) throw uploadErr;
            }
            inFlightUploads++;
            uploadChain = uploadChain
              .then(() => postBinaryToBridgeRemux(bridgeJobId, merged, { index: thisIdx, isInit: false }, signal))
              .catch((e) => {
                if (!uploadErr) uploadErr = e;
              })
              .finally(() => {
                inFlightUploads--;
              });
          };

          while (true) {
            if (signal.aborted) {
              try { await reader.cancel(); } catch (_) {}
              throw new Error('Đã hủy tải xuống');
            }
            if (uploadErr) {
              try { await reader.cancel(); } catch (_) {}
              throw uploadErr;
            }
            const { done, value } = await reader.read();
            if (done) break;
            if (value && value.byteLength > 0) {
              pendingChunks.push(value);
              pendingSize += value.byteLength;
              receivedBytes += value.byteLength;
              watchdog.touch();
              recordManagedJobBytes(bridgeJobId, value.byteLength);

              if (!validatedFirstBinary && pendingSize >= 128) {
                const preview = new Uint8Array(pendingSize);
                let pOff = 0;
                for (const c of pendingChunks) {
                  preview.set(c, pOff);
                  pOff += c.byteLength;
                }
                assertValidBinaryMediaBytes(preview, 'video');
                validatedFirstBinary = true;
              }

              if (pendingSize >= DIRECT_STREAM_CHUNK_BYTES) {
                await enqueueFlush();
                watchdog.touch();
              }

              if (totalBytes > 0) {
                const pct = Math.min(99, Math.round((receivedBytes / totalBytes) * 100));
                if (pct !== lastPct) {
                  lastPct = pct;
                  emitProgress('downloading', pct);
                  await setStatusBadge(tabId, `${pct}%`, '#0EA5E9');
                }
              }
            }
          }
          await enqueueFlush();
          await uploadChain;
          if (uploadErr) throw uploadErr;
          if (jobMeta.requireBinaryMedia && receivedBytes === 0) {
            throw new Error('Dữ liệu video trả về rỗng (0 bytes)');
          }
        } else {
          const fullBytes = new Uint8Array(await initialResp.arrayBuffer());
          if (jobMeta.requireBinaryMedia) {
            assertValidBinaryMediaBytes(fullBytes, 'video');
          }
          recordManagedJobBytes(bridgeJobId, fullBytes.byteLength);
          await postBinaryToBridgeRemux(bridgeJobId, fullBytes, { index: 0, isInit: false }, signal);
        }
      }

      watchdog.pause();
      emitProgress('merging', 99);
      await setStatusBadge(tabId, '...', '#8B5CF6');

      const finResp = await fetchWithTimeout(
        `${getBridgeBaseUrl()}/remux/finish/${encodeURIComponent(bridgeJobId)}`,
        { method: 'POST' },
        BRIDGE_FINISH_TIMEOUT_MS,
        signal
      );
      const finData = await finResp.json().catch(() => ({}));
      if (!finResp.ok || !finData.ok) {
        throw new Error((finData && finData.error) || 'Lưu tệp video thất bại.');
      }

      emitProgress('done', 100, finData.filename || '', '', false, {
        filePath: finData.filePath || finData.path || '',
        downloadsDir: finData.downloadsDir || '',
        fileSize: finData.fileSize || finData.bytes || 0,
      });
      await setStatusBadge(tabId, '✓', '#10B981');
      setTimeout(() => restoreTabBadge(tabId), 3000);
      return {
        ok: true,
        viaBridge: true,
        viaBrowserRemux: true,
        jobId: bridgeJobId,
        filename: finData.filename || '',
        filePath: finData.filePath || finData.path || '',
        downloadsDir: finData.downloadsDir || '',
      };
    }
  } catch (err) {
    watchdog.stop();
    if (bridgeJobId) {
      await cancelBridgeRemuxJob(bridgeJobId);
    }
    const errMsg = stalledOut
      ? 'Tiến trình bị treo quá 60s — bấm thử lại'
      : (signal.aborted
          ? 'Đã hủy tải xuống'
          : (err && err.message ? err.message : 'Tải bằng chế độ Firefox thất bại'));
    const diagFrameId = typeof jobMeta.diagFrameId === 'number'
      ? jobMeta.diagFrameId
      : (typeof jobMeta.frameId === 'number' ? jobMeta.frameId : 0);
    const diagIsSwHls = Boolean(jobMeta.diagIsSwHls || mediaInfo.isInPageServiceWorkerHls);
    const swStatus = String(jobMeta.swStatus || jobMeta.swInfo || 'unknown');
    const t2FailTrace = [
      ...(Array.isArray(jobMeta.cascadeTrace) ? jobMeta.cascadeTrace : []),
      `T2(BG): failed (${String(errMsg).slice(0, 110)})`,
    ];

    // Tier-2 -> Tier-3 Auto-Cascade: seamlessly fall through to Local Bridge yt-dlp if Tier-2 failed!
    let t3SkipReason = '';
    if (!signal.aborted && !stalledOut && !jobMeta.skipYtDlpCascade && !isYouTubeDomain(targetUrl)) {
      const health = await checkBridgeHealth();
      if (health.online && health.hasYtDlp) {
        console.info('[SmartHover] Tier-2 Background Fetch failed -> auto-cascading to Tier-3 yt-dlp:', targetUrl);
        activeBrowserRemuxJobs.delete(localJobId);
        if (bridgeJobId) activeBrowserRemuxJobs.delete(bridgeJobId);
        return await handleBridgeDownload(
          {
            url: targetUrl,
            pageUrl: jobMeta.pageUrl || jobMeta.referer || '',
            pageTitle: title,
            origin: jobMeta.origin || '',
            streamReferer: jobMeta.referer || '',
            cookieStoreId: jobMeta.cookieStoreId,
            tabId,
            frameId: diagFrameId,
            diagIsSwHls,
            swStatus,
            cascadeTrace: t2FailTrace,
            forceYtDlp: true,
            skipBrowserFallback: true,
            quality: 'best',
          },
          null
        );
      }
      t3SkipReason = !health.online
        ? 'T3(yt-dlp): skipped (Bridge offline)'
        : 'T3(yt-dlp): skipped (yt-dlp missing on Bridge)';
    }

    const finalTrace = t3SkipReason ? [...t2FailTrace, t3SkipReason] : t2FailTrace;

    // Tier-4 Fallback: highlight REC (⚡ Fast REC) when all automated tiers fail
    const displayErr = (!signal.aborted || stalledOut)
      ? `${errMsg} — bấm nút REC (⚡ Fast REC) để thu trực tiếp`
      : errMsg;

    const diag = buildErrorDiagnostics({
      frameId: diagFrameId,
      isSwHls: diagIsSwHls,
      swStatus,
      cascadeTrace: finalTrace,
      targetUrl,
    });

    console.error('[SmartHover] Browser-to-Bridge remux failed:', { targetUrl, err: errMsg, cascadeTrace: finalTrace });
    broadcastBridgeProgress(tabId, {
      type: 'BRIDGE_DOWNLOAD_PROGRESS',
      jobId: bridgeJobId || localJobId,
      localJobId,
      videoId: '',
      viaBrowserRemux: true,
      suggestLiveCapture: !signal.aborted || stalledOut,
      ...diag,
      state: 'error',
      percent: 0,
      filename: '',
      error: displayErr,
    });
    if (signal.aborted && !stalledOut) {
      await restoreTabBadge(tabId);
    } else {
      await setStatusBadge(tabId, '!', '#EF4444');
    }
    return { ok: false, error: displayErr, suggestLiveCapture: !signal.aborted || stalledOut, ...diag };
  } finally {
    watchdog.stop();
    cleanupExtensionOverridesForJob(localJobId);
    activeBrowserRemuxJobs.delete(localJobId);
    if (bridgeJobId) activeBrowserRemuxJobs.delete(bridgeJobId);
  }
}

function selectBestBridgeTargetFromTab(tabId, frameId = null) {
  const spaEpoch = tabSpaEpochMap.get(tabId) || 0;
  const minTs = spaEpoch > 0 ? Math.max(0, spaEpoch - 1200) : 0;

  // v5.0.0: Strict ${tabId}:${frameId} isolation — prefer streams captured inside this exact frame first!
  if (typeof frameId === 'number') {
    const frameList = getFrameScopedMediaList(tabId, frameId);
    if (frameList.length > 0) {
      const frameBest = selectBestStreamFromList(frameList, {
        frameId,
        minCapturedAt: minTs,
      });
      if (frameBest) return frameBest;
    }
  }

  const map = tabMediaMap.get(tabId);
  if (!map || map.size === 0) return null;
  return selectBestStreamFromList(Array.from(map.values()), {
    frameId,
    minCapturedAt: minTs,
  });
}

async function handleBridgeDownload(msg, sender) {
  const tabId = typeof msg.tabId === 'number'
    ? msg.tabId
    : (sender && sender.tab ? sender.tab.id : -1);

  const tabYt = tabId >= 0 ? tabYouTubeMap.get(tabId) : null;
  let senderTabUrl = sender && sender.tab ? sender.tab.url : '';
  let senderTabTitle = sender && sender.tab ? sender.tab.title : '';
  let senderCookieStoreId = sender && sender.tab ? sender.tab.cookieStoreId : undefined;

  // Always resolve parent tab title/url via browser.tabs.get(tabId) when called from popup or retry
  if (tabId >= 0 && (!senderTabTitle || !senderTabUrl)) {
    try {
      const tabObj = await browser.tabs.get(tabId);
      if (tabObj) {
        if (!senderTabUrl) senderTabUrl = tabObj.url || '';
        if (!senderTabTitle) senderTabTitle = tabObj.title || '';
        if (!senderCookieStoreId) senderCookieStoreId = tabObj.cookieStoreId;
      }
    } catch (_) {
      // Ignore if tab closed
    }
  }

  const pageUrl = msg.pageUrl || senderTabUrl || '';
  const canonicalUrl = msg.canonicalUrl || '';
  const rawTitle = senderTabTitle || msg.pageTitle || (tabYt && tabYt.title) || '';
  const cleanTitle = sanitizeSegment(rawTitle, 80, '');
  const senderFrameId = typeof msg.frameId === 'number'
    ? msg.frameId
    : (sender && typeof sender.frameId === 'number' ? sender.frameId : 0);

  // 1. Determine optimal target URL: YouTube watch URL > real stream URL (.m3u8/.mpd/.mp4) > canonicalUrl/pageUrl
  //    v5.0.0: NEVER allow blob: into yt-dlp; normalize YouTube /embed/ /shorts/ /live/ youtu.be/ & extract widget_referrer!
  const ytFromMsgUrl = extractYouTubeEmbedInfo(msg.watchUrl || msg.url || '');
  const ytFromPageUrl = extractYouTubeEmbedInfo(pageUrl);
  const videoId =
    msg.videoId ||
    msg.youtubeVideoId ||
    ytFromMsgUrl.videoId ||
    extractYouTubeVideoIdFromUrl(msg.watchUrl || msg.url || '') ||
    (msg.isYouTube ? ytFromPageUrl.videoId : '') ||
    (msg.isYouTube && tabYt ? tabYt.videoId : '') ||
    '';

  let targetUrl = '';
  let matchedStream = null;

  if (videoId) {
    targetUrl = `https://www.youtube.com/watch?v=${videoId}`;
  } else if (msg.url && /^blob:/i.test(msg.url)) {
    const normBlob = normalizeCanonicalDownloadUrl(msg.url, pageUrl, canonicalUrl);
    if (normBlob.ok && normBlob.url) {
      targetUrl = normBlob.url;
    } else {
      matchedStream = tabId >= 0 ? selectBestBridgeTargetFromTab(tabId, senderFrameId) : null;
      if (matchedStream && matchedStream.url && !/^blob:/i.test(matchedStream.url)) {
        targetUrl = matchedStream.url;
      } else {
        return {
          ok: false,
          errorCode: 'ERR_BLOB_UNRESOLVED',
          error: '[ERR_BLOB_UNRESOLVED] Không thể gửi URL blob: vào yt-dlp (chưa tìm thấy URL nguồn hợp lệ).',
          ...buildErrorDiagnostics({
            frameId: senderFrameId,
            isSwHls: false,
            swStatus: 'n/a',
            cascadeTrace: ['Guard: blocked blob: URL (ERR_BLOB_UNRESOLVED)'],
            targetUrl: pageUrl || msg.url,
          }),
        };
      }
    }
  } else if (msg.url && /^https?:/i.test(msg.url) && !isGoogleVideoPlaybackUrl(msg.url)) {
    const norm = normalizeCanonicalDownloadUrl(msg.url, pageUrl, canonicalUrl);
    targetUrl = norm.ok ? norm.url : msg.url;
  } else {
    matchedStream = tabId >= 0 ? selectBestBridgeTargetFromTab(tabId, senderFrameId) : null;
    if (matchedStream && matchedStream.url) {
      targetUrl = matchedStream.url;
    } else if (canonicalUrl && /^https?:/i.test(canonicalUrl)) {
      targetUrl = canonicalUrl;
    } else if (pageUrl && /^https?:/i.test(pageUrl)) {
      const normPage = normalizeCanonicalDownloadUrl(pageUrl, pageUrl, canonicalUrl);
      targetUrl = normPage.ok ? normPage.url : pageUrl;
    }
  }

  if (!targetUrl || /^blob:/i.test(targetUrl)) {
    return {
      ok: false,
      errorCode: targetUrl && /^blob:/i.test(targetUrl) ? 'ERR_BLOB_UNRESOLVED' : 'ERR_YTDLP_FAILED',
      error: 'Không tìm thấy luồng video hợp lệ để tải.',
    };
  }

  // v5.0.0 Request Deduplication: prevent double-click spawning duplicate jobs for same canonical URL!
  if (!msg.allowDuplicate) {
    const inFlight = getInFlightDownload(targetUrl, msg.quality || 'best');
    if (inFlight && inFlight.jobId) {
      return {
        ok: true,
        deduplicated: true,
        duplicate: true,
        viaBridge: true,
        jobId: inFlight.jobId,
        videoId: videoId || '',
        targetUrl,
      };
    }
  }

  // Build authentication & anti-hotlink headers from EXACT captured Firefox headers + widget_referrer
  const isYtTarget = isYouTubeDomain(targetUrl);
  const exactCaptured = isYtTarget ? null : lookupCapturedHeaders(targetUrl, tabId);
  const extractedWidgetReferrer = ytFromMsgUrl.widgetReferrer || ytFromPageUrl.widgetReferrer || '';

  let effectiveReferer = '';
  if (isYtTarget) {
    const cand = msg.referer || extractedWidgetReferrer || senderTabUrl || '';
    if (cand && /^https?:/i.test(cand) && !isYouTubeDomain(cand)) {
      effectiveReferer = cand;
    }
  } else {
    effectiveReferer =
      (exactCaptured && exactCaptured.referer) ||
      (msg.streamReferer && /^https?:/i.test(msg.streamReferer) ? msg.streamReferer : '') ||
      (matchedStream && matchedStream.requestReferer) ||
      msg.referer ||
      extractedWidgetReferrer ||
      pageUrl ||
      senderTabUrl ||
      '';
  }

  const effectiveOrigin = isYtTarget
    ? (effectiveReferer ? safeOriginFromUrl(effectiveReferer) : '')
    : ((exactCaptured && exactCaptured.origin) || msg.origin || safeOriginFromUrl(effectiveReferer) || safeOriginFromUrl(pageUrl));

  const effectiveUserAgent = msg.userAgent || (exactCaptured && exactCaptured.userAgent) || navigator.userAgent || '';

  const cookieStoreId = msg.cookieStoreId || senderCookieStoreId;
  let cookieHeader = (exactCaptured && exactCaptured.cookie) || '';
  if (!cookieHeader && !isYtTarget) {
    cookieHeader = await collectCookiesForBridge(
      [targetUrl, effectiveReferer, pageUrl].filter(Boolean),
      cookieStoreId
    );
  }

  const extraHeaders =
    exactCaptured && exactCaptured.extraHeaders && Object.keys(exactCaptured.extraHeaders).length > 0
      ? exactCaptured.extraHeaders
      : undefined;

  const ytDlpCommand = buildYtDlpCommand(videoId || targetUrl, effectiveReferer);

  // 2. Resolve frameId, SW HLS eligibility & Bridge health BEFORE deciding tier

  const swHlsMatch = !isYtTarget && !msg.forceYtDlp && tabId >= 0
    ? findSwHlsStreamForTab(tabId, targetUrl, senderFrameId)
    : null;
  // ALWAYS prioritize a verified same-origin + active Service Worker #EXTM3U over cross-origin CDN or directory URLs!
  if (swHlsMatch && swHlsMatch.url && shouldUseInPageSwHls(swHlsMatch, safeOriginFromUrl(pageUrl))) {
    targetUrl = swHlsMatch.url;
    matchedStream = swHlsMatch;
  }

  // Also check exact tabMediaMap entry for targetUrl (e.g. captured by webRequest before page-hook)
  if (!matchedStream && tabId >= 0) {
    const tMap = tabMediaMap.get(tabId);
    if (tMap) {
      matchedStream = tMap.get(normalizeUrlKey(targetUrl)) || null;
    }
  }

  const targetFrameId =
    (swHlsMatch && typeof swHlsMatch.frameId === 'number')
      ? swHlsMatch.frameId
      : (matchedStream && typeof matchedStream.frameId === 'number')
        ? matchedStream.frameId
        : senderFrameId;

  const targetFrameOrigin =
    (swHlsMatch && swHlsMatch.frameOrigin) ||
    (matchedStream && matchedStream.frameOrigin) ||
    safeOriginFromUrl(pageUrl);

  const isDashMedia = Boolean(
    msg.isDashManifest ||
    (matchedStream && matchedStream.isDashManifest) ||
    isDashManifestUrl(targetUrl, msg.mimeType, msg.format)
  );
  const isSameOriginHlsTarget = Boolean(
    !isYtTarget &&
    !isDashMedia &&
    (isSameOriginHlsOrSwPath(targetUrl, targetFrameOrigin) ||
      isSameOriginHlsOrSwPath(targetUrl, pageUrl))
  );
  const isHlsMedia = Boolean(
    !isDashMedia &&
    (isSameOriginHlsTarget ||
      msg.isHls ||
      msg.isInPageServiceWorkerHls ||
      (matchedStream && matchedStream.isHls) ||
      isHlsUrl(targetUrl, msg.mimeType, msg.format))
  );

  // v2.4.2 Tier-1 Priority Rule:
  // Proactively try Tier-1 (In-Page SW HLS) on exact frameId for ANY same-origin .m3u8 or /__idquiz_video/
  // EVEN IF networkMediaMap/msg has not yet set isInPageServiceWorkerHls (e.g. webRequest beat page-hook.js)!
  const isSwHlsTarget = Boolean(
    !isYtTarget &&
    !isDashMedia &&
    (isSameOriginHlsTarget ||
      (targetFrameOrigin &&
        safeOriginFromUrl(targetUrl) === targetFrameOrigin &&
        (msg.isInPageServiceWorkerHls ||
          msg.diagIsSwHls ||
          (matchedStream && matchedStream.isInPageServiceWorkerHls) ||
          (swHlsMatch && swHlsMatch.isInPageServiceWorkerHls))))
  );

  const initialCascadeTrace = Array.isArray(msg.cascadeTrace) ? [...msg.cascadeTrace] : [];
  const incomingSwStatus = String(msg.swStatus || msg.swInfo || '');

  // Duplicate-click lock: prevent spawning 2 concurrent downloads for the exact same video!
  const lockKey = makeJobLockKey(tabId, targetUrl, videoId);
  if (!msg.forceYtDlp && !msg.allowDuplicate) {
    const existingLock = getActiveJobLock(lockKey);
    if (existingLock && existingLock.jobId) {
      const existingManaged = managedJobs.get(existingLock.jobId);
      console.info('[SmartHover] Duplicate download blocked; already running:', existingLock.jobId);
      return {
        ok: true,
        duplicate: true,
        viaBridge: true,
        jobId: existingLock.jobId,
        videoId: videoId || '',
        targetUrl,
        state: existingManaged ? existingManaged.state : 'downloading',
      };
    }
  }

  const retryPayload = {
    type: 'DOWNLOAD_BRIDGE_SMART',
    url: targetUrl,
    videoId,
    isYouTube: isYtTarget,
    pageUrl,
    pageTitle: rawTitle || cleanTitle || 'video',
    origin: effectiveOrigin,
    streamReferer: effectiveReferer,
    isHls: isHlsMedia,
    isDashManifest: isDashMedia,
    isInPageServiceWorkerHls: isSwHlsTarget,
    frameId: targetFrameId,
    cookieStoreId,
    quality: msg.quality === 'audio' ? 'audio' : 'best',
    tabId,
    allowDuplicate: true,
  };

  // Check Bridge health (timeout 3.5s + 1 retry after 250ms)
  const health = await checkBridgeHealth();

  // YouTube requires Local Companion Bridge (yt-dlp)
  if (isYtTarget && !health.online) {
    const diag = buildErrorDiagnostics({
      frameId: targetFrameId,
      isSwHls: false,
      swStatus: 'n/a (YouTube)',
      cascadeTrace: ['T1(InPage): skipped (YouTube)', 'T2(BG): skipped (YouTube)', `T3(yt-dlp): failed (Bridge offline: ${health.reason || 'unreachable'})`],
      targetUrl,
    });
    return {
      ok: false,
      bridgeOffline: true,
      bridgeOfflineReason: health.reason || 'unreachable',
      videoId,
      ytDlpCommand,
      error: `Bridge chưa bật (${health.reason || 'unreachable'}) (đã copy lệnh yt-dlp) — chạy companion/install-autostart.bat`,
      ...diag,
    };
  }

  // Build Universal 4-Tier Cascade context for ALL non-YouTube media (works BOTH Bridge online AND Bridge offline!)
  const browserFallbackContext = !isYtTarget
    ? {
        skipBrowserFallback: Boolean(msg.skipBrowserFallback),
        mediaInfo: {
          url: targetUrl,
          isHls: isHlsMedia,
          isDashManifest: isDashMedia,
          isInPageServiceWorkerHls: isSwHlsTarget,
          ext: msg.ext || (matchedStream && matchedStream.ext) || (isHlsMedia ? 'm3u8' : 'mp4'),
          format: msg.format || (matchedStream && matchedStream.format) || (isHlsMedia ? 'HLS' : ''),
          mimeType: msg.mimeType || (matchedStream && matchedStream.mimeType) || '',
        },
        jobMeta: {
          tabId,
          frameId: targetFrameId,
          diagFrameId: targetFrameId,
          diagIsSwHls: isSwHlsTarget,
          swStatus: incomingSwStatus,
          pageUrl,
          pageTitle: rawTitle || cleanTitle || 'video',
          title: cleanTitle || 'video',
          referer: effectiveReferer,
          origin: effectiveOrigin,
          cookieStoreId,
          incognito: typeof msg.incognito === 'boolean' ? msg.incognito : (sender && sender.tab ? sender.tab.incognito : undefined),
          batchIndex: msg.batchIndex,
          lockKey,
          retryPayload,
          idleTimeoutMs: msg.idleTimeoutMs,
          retryBackoffMs: msg.retryBackoffMs,
          rescueBackoffMs: msg.rescueBackoffMs,
          spacingMs: msg.spacingMs,
          extraHeaders,
          bridgeOnline: health.online,
          hasFfmpeg: health.hasFfmpeg,
          hasYtDlp: health.hasYtDlp,
          cascadeTrace: initialCascadeTrace,
        },
      }
    : null;

  // Tier 1: In-Page Service Worker HLS (exact frameId) -> works BOTH with Bridge FFmpeg AND offline in-memory Blob!
  // Auto-cascades to Tier 2 if Tier 1 genuinely fails.
  if (
    browserFallbackContext &&
    !msg.forceYtDlp &&
    msg.quality !== 'audio' &&
    tabId >= 0 &&
    isSwHlsTarget
  ) {
    console.info('[SmartHover] Tier-1 In-Page SW HLS (same-origin HLS/SW, frameId=' + targetFrameId + ', bridge=' + health.online + '):', targetUrl);
    return await downloadViaInPageHls(
      { ...browserFallbackContext.mediaInfo, url: targetUrl, isHls: true, isInPageServiceWorkerHls: true },
      {
        ...browserFallbackContext.jobMeta,
        diagIsSwHls: true,
        cascadeTrace: initialCascadeTrace,
      }
    );
  }

  // Record explicit Tier-1 skip reason when not already traced
  const traceForT2T3 =
    !isYtTarget && initialCascadeTrace.length === 0
      ? [
          describeT1SkipReason({
            url: targetUrl,
            isHls: isHlsMedia,
            isSwHls: isSwHlsTarget,
            frameOrigin: targetFrameOrigin,
          }),
        ]
      : initialCascadeTrace;

  // Tier 2: Background Fetch (CORS-free) -> Bridge FFmpeg when online, or in-browser HLS merge when Bridge offline
  if (
    browserFallbackContext &&
    !msg.forceYtDlp &&
    msg.quality !== 'audio' &&
    !isDashMedia &&
    (isHlsMedia || hasStrongProtection(targetUrl, pageUrl, exactCaptured, matchedStream))
  ) {
    if (health.online && health.hasFfmpeg) {
      console.info('[SmartHover] Tier-2 Background Fetch (CORS-free) -> Bridge FFmpeg:', targetUrl);
      const localJobId = `fx_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
      downloadViaBrowserToBridge(browserFallbackContext.mediaInfo, {
        ...browserFallbackContext.jobMeta,
        previousJobId: localJobId,
        diagFrameId: targetFrameId,
        diagIsSwHls: isSwHlsTarget,
        swStatus: incomingSwStatus || 'unknown',
        cascadeTrace: traceForT2T3,
      });
      return {
        ok: true,
        viaBridge: true,
        viaBrowserRemux: true,
        jobId: localJobId,
        videoId: '',
        targetUrl,
      };
    }

    if (isHlsMedia) {
      console.info('[SmartHover] Tier-2 Background Fetch (Bridge offline -> in-browser HLS fallback):', targetUrl);
      return await handleHlsDownload({
        url: targetUrl,
        pageUrl: effectiveReferer || pageUrl,
        origin: effectiveOrigin,
        pageTitle: rawTitle || cleanTitle || 'video',
        incognito: browserFallbackContext.jobMeta.incognito,
        tabId,
        batchIndex: msg.batchIndex,
        diagFrameId: targetFrameId,
        diagIsSwHls: isSwHlsTarget,
        swStatus: incomingSwStatus || 'unknown',
        cascadeTrace: traceForT2T3,
        emitBridgeEvents: false,
      });
    }
  }

  // Handle Bridge offline for non-HLS / DASH / forced Tier-3
  if (!health.online) {
    const offlineTrace = [
      ...traceForT2T3,
      isDashMedia ? 'T2(BG): skipped (DASH requires Bridge)' : '',
      `T3(yt-dlp): failed (Bridge offline: ${health.reason || 'unreachable'})`,
    ].filter(Boolean);
    const diag = buildErrorDiagnostics({
      frameId: targetFrameId,
      isSwHls: isSwHlsTarget,
      swStatus: incomingSwStatus || 'unknown',
      cascadeTrace: offlineTrace,
      targetUrl,
    });
    const offlineMsg = isDashMedia
      ? 'Luồng DASH (.mpd) cần Local Bridge — chạy companion/install-autostart.bat'
      : 'Bridge chưa bật (đã copy lệnh yt-dlp) — chạy companion/install-autostart.bat';
    if (msg.forceYtDlp && initialCascadeTrace.length > 0) {
      broadcastBridgeProgress(tabId, {
        type: 'BRIDGE_DOWNLOAD_PROGRESS',
        jobId: `t3_${Date.now()}`,
        videoId: videoId || '',
        suggestLiveCapture: !isYtTarget,
        ...diag,
        state: 'error',
        percent: 0,
        filename: '',
        error: offlineMsg,
      });
    }
    return {
      ok: false,
      bridgeOffline: true,
      suggestLiveCapture: !isYtTarget,
      videoId,
      ytDlpCommand,
      error: offlineMsg,
      ...diag,
    };
  }

  if (!health.hasYtDlp) {
    if (browserFallbackContext && health.hasFfmpeg) {
      const localJobId = `fx_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
      downloadViaBrowserToBridge(browserFallbackContext.mediaInfo, {
        ...browserFallbackContext.jobMeta,
        previousJobId: localJobId,
        diagFrameId: targetFrameId,
        diagIsSwHls: isSwHlsTarget,
        swStatus: incomingSwStatus || 'unknown',
        cascadeTrace: traceForT2T3,
      });
      return { ok: true, viaBridge: true, viaBrowserRemux: true, jobId: localJobId, videoId: '', targetUrl };
    }
    const diag = buildErrorDiagnostics({
      frameId: targetFrameId,
      isSwHls: isSwHlsTarget,
      swStatus: incomingSwStatus || 'unknown',
      cascadeTrace: [...traceForT2T3, 'T3(yt-dlp): failed (yt-dlp not found in PATH)'],
      targetUrl,
    });
    return {
      ok: false,
      bridgeOffline: true,
      missingYtDlp: true,
      suggestLiveCapture: !isYtTarget,
      videoId,
      ytDlpCommand,
      error: 'Bridge chưa tìm thấy yt-dlp trong PATH (đã copy lệnh yt-dlp)',
      ...diag,
    };
  }

  // 3. Tier 3: Dispatch download job to Local Companion Bridge (yt-dlp with exact captured headers + speed tuning)
  try {
    const tuning = getSpeedTuning();
    const effectiveQuality = msg.quality || appSettings.defaultQuality || 'best';
    const resp = await fetchWithTimeout(
      `${getBridgeBaseUrl()}/download`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: targetUrl,
          pageUrl: pageUrl || undefined,
          canonicalUrl: canonicalUrl || undefined,
          title: cleanTitle || undefined,
          quality: effectiveQuality,
          referer: effectiveReferer || undefined,
          concurrentFragments: tuning.ytDlpFragments,
          httpChunkSize: tuning.httpChunkSize || undefined,
          rateLimit: tuning.rateLimit || undefined,
          useAria2c: tuning.useAria2c || undefined,
          subfolder: tuning.subfolder || undefined,
          headers: {
            referer: effectiveReferer || '',
            origin: effectiveOrigin || '',
            userAgent: effectiveUserAgent,
            cookie: cookieHeader || '',
            extraHeaders,
          },
        }),
      },
      5000
    );

    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || !data.ok || !data.jobId) {
      throw new Error((data && data.error) || `Bridge HTTP ${resp.status}`);
    }

    setActiveJobLock(lockKey, data.jobId);
    claimInFlightDownload(targetUrl, msg.quality || 'best', data.jobId);
    upsertManagedJob(data.jobId, {
      title: cleanTitle || (isYtTarget ? `YouTube (${videoId})` : 'video'),
      targetUrl,
      videoId: videoId || '',
      tabId,
      frameId: targetFrameId,
      tier: 'T3 yt-dlp',
      state: 'downloading',
      percent: 0,
      retryPayload,
      lockKey,
    });

    await setStatusBadge(tabId, '0%', '#0EA5E9');
    broadcastBridgeProgress(tabId, {
      type: 'BRIDGE_DOWNLOAD_PROGRESS',
      jobId: data.jobId,
      title: cleanTitle || (isYtTarget ? `YouTube (${videoId})` : 'video'),
      tier: 'T3 yt-dlp',
      videoId: videoId || '',
      targetUrl,
      state: 'downloading',
      percent: 0,
      filename: '',
      error: '',
    });

    startBridgeStatusPolling({
      jobId: data.jobId,
      videoId,
      targetUrl,
      tabId,
      browserFallbackContext: health.hasFfmpeg ? browserFallbackContext : null,
      cascadeTrace: traceForT2T3,
      diagFrameId: targetFrameId,
      diagIsSwHls: isSwHlsTarget,
      swStatus: incomingSwStatus || 'unknown',
    });

    return {
      ok: true,
      viaBridge: true,
      jobId: data.jobId,
      videoId: videoId || '',
      targetUrl,
    };
  } catch (err) {
    console.error('[SmartHover] Bridge /download error:', err);
    await setStatusBadge(tabId, '!', '#EF4444');
    const errText = `yt-dlp Bridge lỗi: ${(err && err.message) || 'Không thể kết nối'}`;
    const t3ErrTrace = [...traceForT2T3, `T3(yt-dlp): failed (${String((err && err.message) || 'connect error').slice(0, 110)})`];
    const diag = buildErrorDiagnostics({
      frameId: targetFrameId,
      isSwHls: isSwHlsTarget,
      swStatus: incomingSwStatus || 'unknown',
      cascadeTrace: t3ErrTrace,
      targetUrl,
    });
    if (msg.forceYtDlp && initialCascadeTrace.length > 0) {
      broadcastBridgeProgress(tabId, {
        type: 'BRIDGE_DOWNLOAD_PROGRESS',
        jobId: `t3err_${Date.now()}`,
        videoId: videoId || '',
        suggestLiveCapture: !isYtTarget,
        ...diag,
        state: 'error',
        percent: 0,
        filename: '',
        error: `${errText} — hãy thử bấm nút REC (⚡ Fast REC)`,
      });
    }
    return {
      ok: false,
      videoId,
      ytDlpCommand,
      suggestLiveCapture: !isYtTarget,
      error: errText,
      ...diag,
    };
  }
}

async function handleYouTubeBridgeDownload(msg, sender) {
  return handleBridgeDownload({ ...msg, isYouTube: true }, sender);
}

async function handleTikTokBridgeDownload(msg, sender) {
  const tabId = typeof msg.tabId === 'number'
    ? msg.tabId
    : (sender && sender.tab ? sender.tab.id : -1);
  let cookieStoreId = msg.cookieStoreId || (sender && sender.tab ? sender.tab.cookieStoreId : undefined);
  let pageUrl = msg.pageUrl || (sender && sender.tab ? sender.tab.url : '') || 'https://www.tiktok.com/';
  let rawTitle = msg.pageTitle || (sender && sender.tab ? sender.tab.title : '') || 'tiktok_video';

  if (tabId >= 0 && (!cookieStoreId || !rawTitle)) {
    try {
      const tabObj = await browser.tabs.get(tabId);
      if (tabObj) {
        if (!cookieStoreId) cookieStoreId = tabObj.cookieStoreId;
        if (!rawTitle) rawTitle = tabObj.title || rawTitle;
        if (!pageUrl) pageUrl = tabObj.url || pageUrl;
      }
    } catch (_) {}
  }

  const cleanTitle = sanitizeSegment(rawTitle, 80, 'tiktok_video');
  const tiktokPostUrl = msg.tiktokPostUrl && /^https?:\/\/[^/]*tiktok\.com\//i.test(msg.tiktokPostUrl)
    ? msg.tiktokPostUrl
    : '';
  let fallbackMp4Url = msg.fallbackMp4Url && /^https?:/i.test(msg.fallbackMp4Url)
    ? msg.fallbackMp4Url
    : '';

  // Auto-discover latest TikTok CDN MP4 from tabMediaMap if content.js had blob:/no direct URL
  if (!fallbackMp4Url && tabId >= 0) {
    const tMap = tabMediaMap.get(tabId);
    if (tMap) {
      let bestCdn = null;
      let bestTs = -1;
      for (const entry of tMap.values()) {
        if (!entry || !entry.url || entry.url.startsWith('blob:') || entry.isSegment) continue;
        if (entry.mediaType !== 'VID' && !/^video\//i.test(entry.mimeType || '')) continue;
        if (isTikTokCdnUrl(entry.url)) {
          const ts = entry.capturedAt || entry.timestamp || 0;
          if (!bestCdn || ts > bestTs) {
            bestCdn = entry;
            bestTs = ts;
          }
        }
      }
      if (bestCdn && bestCdn.url) fallbackMp4Url = bestCdn.url;
    }
  }

  const effectiveUserAgent = msg.userAgent || navigator.userAgent || '';
  const ttDedupUrl = tiktokPostUrl || fallbackMp4Url;
  if (!msg.allowDuplicate && ttDedupUrl) {
    const inFlight = getInFlightDownload(ttDedupUrl, msg.quality || 'best');
    if (inFlight && inFlight.jobId) {
      return { ok: true, deduplicated: true, duplicate: true, viaBridge: true, jobId: inFlight.jobId, targetUrl: ttDedupUrl };
    }
  }
  const [{ cookieHeader, cookieList }, health] = await Promise.all([
    collectTikTokCookies(cookieStoreId),
    checkBridgeHealth(),
  ]);

  if (!health.online) {
    const offlineReason = health.reason ? ` (${health.reason})` : '';
    // v4.0.0 Offline Direct Fallback: if direct TikTok CDN MP4 URL is available, download via Firefox downloads.download() with Referer + Cookie!
    if (fallbackMp4Url && /^https?:/i.test(fallbackMp4Url) && !fallbackMp4Url.startsWith('blob:')) {
      const directRes = await downloadDirectMp4ViaBrowserFallback({
        url: fallbackMp4Url,
        title: cleanTitle,
        referer: 'https://www.tiktok.com/',
        origin: 'https://www.tiktok.com',
        cookieHeader,
        userAgent: effectiveUserAgent,
        cookieStoreId,
        tabId,
        frameId: sender && typeof sender.frameId === 'number' ? sender.frameId : 0,
      });
      if (directRes && directRes.ok) {
        return directRes;
      }
    }
    return {
      ok: false,
      bridgeOffline: true,
      bridgeOfflineReason: health.reason || 'unreachable',
      suggestLiveCapture: true,
      ytDlpCommand: tiktokPostUrl ? buildYtDlpCommand(tiktokPostUrl, 'https://www.tiktok.com/') : '',
      error: `Bridge chưa bật${offlineReason} — chạy companion/install-autostart.bat để tải TikTok không logo`,
      ...buildErrorDiagnostics({
        frameId: sender && typeof sender.frameId === 'number' ? sender.frameId : 0,
        isSwHls: false,
        swStatus: 'n/a (TikTok)',
        cascadeTrace: [`T1(TikTok yt-dlp): failed (Bridge offline: ${health.reason || 'unreachable'})`],
        targetUrl: tiktokPostUrl || fallbackMp4Url,
      }),
    };
  }

  const tiktokMp4Fallback = fallbackMp4Url && health.hasFfmpeg
    ? {
        mediaInfo: {
          url: fallbackMp4Url,
          isHls: false,
          isDashManifest: false,
          ext: 'mp4',
          format: 'MP4',
          mimeType: 'video/mp4',
        },
        jobMeta: {
          tabId,
          frameId: sender && typeof sender.frameId === 'number' ? sender.frameId : 0,
          pageUrl: 'https://www.tiktok.com/',
          title: cleanTitle,
          referer: 'https://www.tiktok.com/',
          origin: 'https://www.tiktok.com',
          userAgent: effectiveUserAgent,
          cookie: cookieHeader,
          cookieStoreId,
          extraHeaders: undefined,
          skipYtDlpCascade: true,
          requireBinaryMedia: true,
        },
      }
    : null;

  // Priority 1: Local Bridge yt-dlp with Netscape cookies.txt + matching browser User-Agent for No-Watermark original quality!
  if (tiktokPostUrl && health.hasYtDlp) {
    try {
      const tuning = getSpeedTuning();
      const resp = await fetchWithTimeout(
        `${getBridgeBaseUrl()}/download`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            url: tiktokPostUrl,
            title: cleanTitle,
            quality: msg.quality || 'best',
            referer: 'https://www.tiktok.com/',
            concurrentFragments: tuning.ytDlpFragments,
            httpChunkSize: tuning.httpChunkSize || undefined,
            rateLimit: tuning.rateLimit || undefined,
            subfolder: tuning.subfolder || undefined,
            headers: {
              referer: 'https://www.tiktok.com/',
              origin: 'https://www.tiktok.com',
              userAgent: effectiveUserAgent,
              cookie: cookieHeader,
              cookieList,
            },
          }),
        },
        5000
      );
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || !data.ok || !data.jobId) {
        throw new Error((data && data.error) || `Bridge HTTP ${resp.status}`);
      }

      claimInFlightDownload(ttDedupUrl || tiktokPostUrl, msg.quality || 'best', data.jobId);
      upsertManagedJob(data.jobId, {
        title: cleanTitle,
        targetUrl: tiktokPostUrl,
        tabId,
        frameId: sender && typeof sender.frameId === 'number' ? sender.frameId : 0,
        tier: 'T3 yt-dlp',
        state: 'downloading',
        percent: 0,
        retryPayload: {
          type: 'DOWNLOAD_TIKTOK_BRIDGE',
          tiktokPostUrl,
          fallbackMp4Url,
          pageUrl,
          pageTitle: rawTitle,
          userAgent: effectiveUserAgent,
          cookieStoreId,
          tabId,
          quality: msg.quality || 'best',
          allowDuplicate: true,
        },
      });

      await setStatusBadge(tabId, '0%', '#0EA5E9');
      broadcastBridgeProgress(tabId, {
        type: 'BRIDGE_DOWNLOAD_PROGRESS',
        jobId: data.jobId,
        title: cleanTitle,
        tier: 'T3 yt-dlp',
        videoId: '',
        targetUrl: tiktokPostUrl,
        state: 'downloading',
        percent: 0,
        filename: '',
        error: '',
      });

      startBridgeStatusPolling({
        jobId: data.jobId,
        videoId: '',
        targetUrl: tiktokPostUrl,
        tabId,
        tiktokMp4Fallback,
        diagFrameId: sender && typeof sender.frameId === 'number' ? sender.frameId : 0,
        diagIsSwHls: false,
        swStatus: 'n/a (TikTok)',
      });

      return {
        ok: true,
        viaBridge: true,
        jobId: data.jobId,
        targetUrl: tiktokPostUrl,
      };
    } catch (err) {
      console.warn('[SmartHover] TikTok yt-dlp start failed, trying direct MP4 fallback:', err);
    }
  }

  // Priority 2: Direct tiktokcdn.com MP4 via Tier-2 Background Fetch (with TikTok cookies + Referer + User-Agent)!
  if (tiktokMp4Fallback) {
    const localJobId = `tt_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
    downloadViaBrowserToBridge(tiktokMp4Fallback.mediaInfo, {
      ...tiktokMp4Fallback.jobMeta,
      previousJobId: localJobId,
      cascadeTrace: tiktokPostUrl ? ['T1(TikTok yt-dlp): failed (start error or unavailable)'] : ['T1(TikTok yt-dlp): skipped (no postUrl)'],
    });
    return {
      ok: true,
      viaBridge: true,
      viaBrowserRemux: true,
      jobId: localJobId,
      targetUrl: fallbackMp4Url,
    };
  }

  return {
    ok: false,
    suggestLiveCapture: true,
    error: 'Không tìm thấy link bài đăng TikTok hoặc luồng MP4 trực tiếp — hãy di chuột lên video đang phát hoặc dùng Fast REC.',
    ...buildErrorDiagnostics({
      frameId: sender && typeof sender.frameId === 'number' ? sender.frameId : 0,
      isSwHls: false,
      swStatus: 'n/a (TikTok)',
      cascadeTrace: ['T1(TikTok yt-dlp): skipped (no postUrl)', 'T2(TikTok MP4): skipped (no fallbackMp4Url)'],
      targetUrl: tiktokPostUrl || fallbackMp4Url || pageUrl,
    }),
  };
}

// ---------------------------------------------------------------------------
// Facebook Video Downloader (Priority 1: yt-dlp + Netscape cookies;
//                            Priority 2: fbcdn.net stripped full stream + FFmpeg dual-track mux)
// ---------------------------------------------------------------------------

async function downloadFacebookDualTrackToBridge(fbFallback, jobMeta = {}) {
  const videoUrl = stripFacebookRangeParams(fbFallback.videoUrl || '');
  let audioUrl = stripFacebookRangeParams(fbFallback.audioUrl || '');
  const tabId = typeof jobMeta.tabId === 'number' ? jobMeta.tabId : -1;
  const frameId = typeof jobMeta.frameId === 'number' ? jobMeta.frameId : 0;
  const title = jobMeta.title || 'facebook_video';

  // Guard: never send static.xx.fbcdn.net / /btmanifest/ / /rsrc.php or non-media fbcdn hosts to Bridge FFmpeg!
  if (!videoUrl || isBlockedFacebookStaticUrl(videoUrl) || (isFbcdnUrl(videoUrl) && !isFacebookMediaCdnUrl(videoUrl))) {
    const errMsg = 'URL luồng Facebook không hợp lệ (đã chặn URL tĩnh static/btmanifest) — hãy phát video 1–2 giây rồi thử lại hoặc dùng REC (⚡ Fast REC)';
    const failTrace = [
      ...(Array.isArray(jobMeta.cascadeTrace) ? jobMeta.cascadeTrace : []),
      'T2(FB DualTrack): rejected (invalid/static fbcdn URL)',
    ];
    const diag = buildErrorDiagnostics({
      frameId,
      isSwHls: false,
      swStatus: 'n/a (Facebook)',
      cascadeTrace: failTrace,
      targetUrl: videoUrl,
    });
    broadcastBridgeProgress(tabId, {
      type: 'BRIDGE_DOWNLOAD_PROGRESS',
      jobId: jobMeta.previousJobId || `fb_rej_${Date.now()}`,
      title,
      tier: 'T2 BG',
      videoId: '',
      targetUrl: videoUrl,
      viaBrowserRemux: true,
      state: 'error',
      percent: 0,
      filename: '',
      error: errMsg,
      suggestLiveCapture: true,
      ...diag,
    });
    await setStatusBadge(tabId, '!', '#EF4444');
    return { ok: false, error: errMsg, suggestLiveCapture: true, ...diag };
  }
  if (audioUrl && (isBlockedFacebookStaticUrl(audioUrl) || (isFbcdnUrl(audioUrl) && !isFacebookMediaCdnUrl(audioUrl)))) {
    audioUrl = '';
  }

  // If no separate audio track exists, reuse standard single-file Tier-2 pipeline cleanly with binary media validation!
  if (!audioUrl) {
    return await downloadViaBrowserToBridge(
      {
        url: videoUrl,
        isHls: false,
        isDashManifest: false,
        ext: 'mp4',
        format: 'MP4',
        mimeType: 'video/mp4',
      },
      {
        ...jobMeta,
        skipYtDlpCascade: true,
        requireBinaryMedia: true,
      }
    );
  }

  const controller = new AbortController();
  const signal = controller.signal;
  const localJobId = jobMeta.previousJobId || `fb_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
  let bridgeJobId = '';
  let stalledOut = false;

  const watchdog = createStallWatchdog(() => {
    stalledOut = true;
    try { controller.abort(); } catch (_) {}
  });

  const activeEntry = { controller, bridgeJobId: '', tabId };
  activeBrowserRemuxJobs.set(localJobId, activeEntry);

  const emitProgress = (state, percent, filename = '', error = '', extra = {}) => {
    const mJob = managedJobs.get(bridgeJobId || localJobId);
    broadcastBridgeProgress(tabId, {
      type: 'BRIDGE_DOWNLOAD_PROGRESS',
      jobId: bridgeJobId || localJobId,
      localJobId,
      title,
      tier: 'T2 BG',
      videoId: '',
      targetUrl: videoUrl,
      viaBrowserRemux: true,
      speedBps: mJob ? mJob.speedBps : 0,
      speedText: mJob ? mJob.speedText : '',
      state,
      percent,
      filename,
      error,
      ...extra,
    });
  };

  try {
    const tuning = getSpeedTuning();
    emitProgress('switching', 0);
    await setStatusBadge(tabId, 'FB', '#2563EB');

    const initResp = await fetchWithTimeout(
      `${getBridgeBaseUrl()}/remux/init`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title,
          url: videoUrl,
          tier: 'T2 BG',
          ext: 'mp4',
          isMseCapture: true,
          subfolder: tuning.subfolder || undefined,
        }),
      },
      5000,
      signal
    );
    const initData = await initResp.json().catch(() => ({}));
    if (!initResp.ok || !initData.ok || !initData.jobId) {
      throw new Error((initData && initData.error) || 'Không khởi tạo được /remux/init để ghép Video + Audio Facebook.');
    }
    bridgeJobId = initData.jobId;
    activeEntry.bridgeJobId = bridgeJobId;
    activeBrowserRemuxJobs.set(bridgeJobId, activeEntry);

    migrateManagedJobId(localJobId, bridgeJobId, {
      localJobId,
      title,
      targetUrl: videoUrl,
      tabId,
      frameId,
      tier: 'T2 BG',
      state: 'downloading',
      percent: 0,
    });

    const trackProgress = { video: 0, audio: 0 };
    let lastReportedFbPct = -1;
    const reportCombinedProgress = async () => {
      const combined = Math.min(98, Math.round(2 + trackProgress.video * 74 + trackProgress.audio * 22));
      if (combined !== lastReportedFbPct) {
        lastReportedFbPct = combined;
        emitProgress('downloading', combined);
        await setStatusBadge(tabId, `${combined}%`, '#0EA5E9');
      }
    };

    const uploadTrack = async (trackUrl, trackName) => {
      const captured = lookupCapturedHeaders(trackUrl, tabId);
      const trackHeaders = {
        ...captured,
        referer: captured.referer || jobMeta.referer || 'https://www.facebook.com/',
        origin: captured.hasOrigin ? captured.origin : (captured.origin || jobMeta.origin || 'https://www.facebook.com'),
        hasOrigin: true,
        userAgent: jobMeta.userAgent || captured.userAgent || navigator.userAgent || '',
        cookie: captured.cookie || jobMeta.cookie || '',
      };

      const resp = await fetchInFirefoxWithCapturedHeaders(trackUrl, trackHeaders, tabId, signal, {
        frameId,
        jobId: localJobId,
      });
      const respCt = resp.headers && typeof resp.headers.get === 'function' ? resp.headers.get('content-type') || '' : '';
      assertValidBinaryMediaContentType(respCt, trackName);
      const totalBytes = parseInt((resp.headers && resp.headers.get('content-length')) || '0', 10) || 0;
      let receivedBytes = 0;
      let validatedBinary = false;

      const postTrackChunk = async (bytes) => {
        const upResp = await fetchWithTimeout(
          `${getBridgeBaseUrl()}/remux/segment/${encodeURIComponent(bridgeJobId)}?track=${encodeURIComponent(trackName)}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/octet-stream' },
            body: bytes,
          },
          BRIDGE_SEGMENT_TIMEOUT_MS,
          signal
        );
        const upData = await upResp.json().catch(() => ({}));
        if (!upResp.ok || !upData.ok) {
          throw new Error((upData && upData.error) || `Lỗi ghi track ${trackName} Facebook sang Bridge`);
        }
      };

      if (resp.body && typeof resp.body.getReader === 'function') {
        const reader = resp.body.getReader();
        let pending = [];
        let pendingBytes = 0;
        let trackUploadChain = Promise.resolve();
        let trackUploadErr = null;
        let trackInFlight = 0;
        const flush = async () => {
          if (pendingBytes === 0) return;
          const merged = new Uint8Array(pendingBytes);
          let off = 0;
          for (const c of pending) {
            merged.set(c, off);
            off += c.byteLength;
          }
          pending = [];
          pendingBytes = 0;
          if (!validatedBinary) {
            assertValidBinaryMediaBytes(merged, trackName);
            validatedBinary = true;
          }
          if (trackInFlight >= 2) {
            await trackUploadChain;
            if (trackUploadErr) throw trackUploadErr;
          }
          trackInFlight++;
          trackUploadChain = trackUploadChain
            .then(() => postTrackChunk(merged))
            .catch((e) => {
              if (!trackUploadErr) trackUploadErr = e;
            })
            .finally(() => {
              trackInFlight--;
            });
        };
        while (true) {
          if (signal.aborted) {
            try { await reader.cancel(); } catch (_) {}
            throw new Error('Đã hủy tải xuống');
          }
          if (trackUploadErr) {
            try { await reader.cancel(); } catch (_) {}
            throw trackUploadErr;
          }
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            pending.push(value);
            pendingBytes += value.byteLength;
            receivedBytes += value.byteLength;
            watchdog.touch();
            if (!validatedBinary && pendingBytes >= 128) {
              const preview = new Uint8Array(pendingBytes);
              let pOff = 0;
              for (const c of pending) {
                preview.set(c, pOff);
                pOff += c.byteLength;
              }
              assertValidBinaryMediaBytes(preview, trackName);
              validatedBinary = true;
            }
            recordManagedJobBytes(bridgeJobId, value.byteLength);
            if (pendingBytes >= DIRECT_STREAM_CHUNK_BYTES) {
              await flush();
              watchdog.touch();
            }
            if (totalBytes > 0) {
              trackProgress[trackName] = Math.min(1, receivedBytes / totalBytes);
              await reportCombinedProgress();
            }
          }
        }
        await flush();
        await trackUploadChain;
        if (trackUploadErr) throw trackUploadErr;
        if (receivedBytes === 0) {
          throw new Error(`Dữ liệu track ${trackName} Facebook rỗng (0 bytes)`);
        }
      } else {
        const buf = new Uint8Array(await resp.arrayBuffer());
        assertValidBinaryMediaBytes(buf, trackName);
        recordManagedJobBytes(bridgeJobId, buf.byteLength);
        await postTrackChunk(buf);
      }
      trackProgress[trackName] = 1;
      await reportCombinedProgress();
    };

    emitProgress('downloading', 2);
    // Download Video and Audio tracks concurrently for ~1.5-2x faster Facebook muxing!
    await Promise.all([
      uploadTrack(videoUrl, 'video'),
      uploadTrack(audioUrl, 'audio'),
    ]);

    watchdog.pause();
    emitProgress('merging', 99);
    await setStatusBadge(tabId, '...', '#8B5CF6');

    const finResp = await fetchWithTimeout(
      `${getBridgeBaseUrl()}/remux/finish/${encodeURIComponent(bridgeJobId)}`,
      { method: 'POST' },
      BRIDGE_FINISH_TIMEOUT_MS,
      signal
    );
    const finData = await finResp.json().catch(() => ({}));
    if (!finResp.ok || !finData.ok) {
      throw new Error((finData && finData.error) || 'FFmpeg ghép Video + Audio Facebook thất bại.');
    }

    emitProgress('done', 100, finData.filename || '', '', {
      filePath: finData.filePath || finData.path || '',
      downloadsDir: finData.downloadsDir || '',
      fileSize: finData.fileSize || finData.bytes || 0,
    });
    await setStatusBadge(tabId, '✓', '#10B981');
    setTimeout(() => restoreTabBadge(tabId), 3000);
    return {
      ok: true,
      viaBridge: true,
      viaBrowserRemux: true,
      jobId: bridgeJobId,
      filename: finData.filename || '',
      filePath: finData.filePath || finData.path || '',
      downloadsDir: finData.downloadsDir || '',
    };
  } catch (err) {
    watchdog.stop();
    if (bridgeJobId) await cancelBridgeRemuxJob(bridgeJobId);
    const errMsg = stalledOut
      ? 'Tiến trình bị treo quá 60s — bấm thử lại'
      : (signal.aborted ? 'Đã hủy tải xuống' : ((err && err.message) || 'Tải fallback Facebook thất bại'));
    const failTrace = [
      ...(Array.isArray(jobMeta.cascadeTrace) ? jobMeta.cascadeTrace : []),
      `T2(FB DualTrack): failed (${String(errMsg).slice(0, 110)})`,
    ];
    const diag = buildErrorDiagnostics({
      frameId,
      isSwHls: false,
      swStatus: 'n/a (Facebook)',
      cascadeTrace: failTrace,
      targetUrl: videoUrl,
    });
    const displayErr = (!signal.aborted || stalledOut)
      ? `${errMsg} — hãy thử nút REC (⚡ Fast REC)`
      : errMsg;
    emitProgress('error', 0, '', displayErr, { suggestLiveCapture: !signal.aborted || stalledOut, ...diag });
    if (signal.aborted && !stalledOut) await restoreTabBadge(tabId);
    else await setStatusBadge(tabId, '!', '#EF4444');
    return { ok: false, error: displayErr, suggestLiveCapture: !signal.aborted || stalledOut, ...diag };
  } finally {
    watchdog.stop();
    cleanupExtensionOverridesForJob(localJobId);
    activeBrowserRemuxJobs.delete(localJobId);
    if (bridgeJobId) activeBrowserRemuxJobs.delete(bridgeJobId);
  }
}

async function handleFacebookBridgeDownload(msg, sender) {
  const tabId = typeof msg.tabId === 'number'
    ? msg.tabId
    : (sender && sender.tab ? sender.tab.id : -1);
  const frameId = typeof msg.frameId === 'number'
    ? msg.frameId
    : (sender && typeof sender.frameId === 'number' ? sender.frameId : 0);
  let cookieStoreId = msg.cookieStoreId || (sender && sender.tab ? sender.tab.cookieStoreId : undefined);
  let pageUrl = msg.pageUrl || (sender && sender.tab ? sender.tab.url : '') || 'https://www.facebook.com/';
  let rawTitle = msg.pageTitle || (sender && sender.tab ? sender.tab.title : '') || 'facebook_video';

  if (tabId >= 0 && (!cookieStoreId || !rawTitle)) {
    try {
      const tabObj = await browser.tabs.get(tabId);
      if (tabObj) {
        if (!cookieStoreId) cookieStoreId = tabObj.cookieStoreId;
        if (!rawTitle) rawTitle = tabObj.title || rawTitle;
        if (!pageUrl) pageUrl = tabObj.url || pageUrl;
      }
    } catch (_) {}
  }

  const cleanTitle = sanitizeSegment(rawTitle, 80, 'facebook_video');
  const fbVideoId = msg.fbVideoId && /^\d{6,}$/.test(String(msg.fbVideoId).trim()) ? String(msg.fbVideoId).trim() : '';
  const fbPostUrl =
    (msg.fbPostUrl && isFacebookDomain(msg.fbPostUrl) ? msg.fbPostUrl : '') ||
    (fbVideoId && msg.quality !== 'hd' && msg.quality !== 'sd' ? `https://www.facebook.com/watch/?v=${fbVideoId}` : '');
  const isValidFbFallbackUrl = (u) => {
    if (!u || !/^https?:/i.test(u)) return false;
    if (isBlockedFacebookStaticUrl(u)) return false;
    if (isFbcdnUrl(u) && !isFacebookMediaCdnUrl(u)) return false;
    return true;
  };
  const fbDirectHd = isValidFbFallbackUrl(msg.fbHdUrl) ? stripFacebookRangeParams(msg.fbHdUrl) : '';
  const fbDirectSd = isValidFbFallbackUrl(msg.fbSdUrl) ? stripFacebookRangeParams(msg.fbSdUrl) : '';
  let fallbackVideoUrl =
    (isValidFbFallbackUrl(msg.fallbackVideoUrl) ? stripFacebookRangeParams(msg.fallbackVideoUrl) : '') ||
    fbDirectHd ||
    fbDirectSd ||
    '';
  let fallbackAudioUrl =
    (fallbackVideoUrl === fbDirectHd || fallbackVideoUrl === fbDirectSd)
      ? ''
      : (isValidFbFallbackUrl(msg.fallbackAudioUrl) ? stripFacebookRangeParams(msg.fallbackAudioUrl) : '');

  // Auto-discover latest stripped fbcdn.net Video + Audio tracks from tabMediaMap if missing
  if ((!fallbackVideoUrl || !fallbackAudioUrl) && tabId >= 0) {
    const tMap = tabMediaMap.get(tabId);
    if (tMap) {
      let bestVid = null;
      let bestVidTs = -1;
      let bestAud = null;
      let bestAudTs = -1;
      for (const entry of tMap.values()) {
        if (!entry || !entry.url || !isValidFbFallbackUrl(entry.url)) continue;
        if (entry.isHls || entry.isDashManifest || entry.isHeuristicStream) continue;
        if (!entry.isFacebookStream && !isFacebookMediaCdnUrl(entry.url)) continue;
        const ts = entry.capturedAt || entry.timestamp || 0;
        if (entry.fbTrack === 'audio' || entry.mediaType === 'AUD') {
          if (!bestAud || ts > bestAudTs) { bestAud = entry; bestAudTs = ts; }
        } else if (entry.fbTrack === 'video' || entry.mediaType === 'VID') {
          if (!bestVid || ts > bestVidTs) { bestVid = entry; bestVidTs = ts; }
        }
      }
      if (!fallbackVideoUrl && bestVid) fallbackVideoUrl = stripFacebookRangeParams(bestVid.url);
      if (!fallbackAudioUrl && bestAud) fallbackAudioUrl = stripFacebookRangeParams(bestAud.url);
    }
  }

  const effectiveUserAgent = msg.userAgent || navigator.userAgent || '';
  const fbDedupUrl = fbPostUrl || fbDirectHd || fbDirectSd || fallbackVideoUrl;
  if (!msg.allowDuplicate && fbDedupUrl) {
    const inFlight = getInFlightDownload(fbDedupUrl, msg.quality || 'best');
    if (inFlight && inFlight.jobId) {
      return { ok: true, deduplicated: true, duplicate: true, viaBridge: true, jobId: inFlight.jobId, targetUrl: fbDedupUrl };
    }
  }
  const [{ cookieHeader, cookieList }, health] = await Promise.all([
    collectFacebookCookies(cookieStoreId),
    checkBridgeHealth(),
  ]);

  if (!health.online) {
    const offlineReason = health.reason ? ` (${health.reason})` : '';
    // v4.0.0 Offline Direct Fallback: if direct Facebook HD/SD/fbcdn MP4 URL is available, download via Firefox downloads.download() with Referer + Cookie!
    const directFbMp4 = fbDirectHd || fbDirectSd || fallbackVideoUrl;
    if (directFbMp4 && /^https?:/i.test(directFbMp4) && !directFbMp4.startsWith('blob:')) {
      const directRes = await downloadDirectMp4ViaBrowserFallback({
        url: directFbMp4,
        title: cleanTitle,
        referer: 'https://www.facebook.com/',
        origin: 'https://www.facebook.com',
        cookieHeader,
        userAgent: effectiveUserAgent,
        cookieStoreId,
        tabId,
        frameId,
      });
      if (directRes && directRes.ok) {
        return directRes;
      }
    }
    return {
      ok: false,
      bridgeOffline: true,
      bridgeOfflineReason: health.reason || 'unreachable',
      suggestLiveCapture: true,
      ytDlpCommand: fbPostUrl ? buildYtDlpCommand(fbPostUrl, 'https://www.facebook.com/') : '',
      error: `Bridge chưa bật${offlineReason} — chạy companion/install-autostart.bat để tải video Facebook (hình + tiếng)`,
      ...buildErrorDiagnostics({
        frameId,
        isSwHls: false,
        swStatus: 'n/a (Facebook)',
        cascadeTrace: [`T1(FB yt-dlp): failed (Bridge offline: ${health.reason || 'unreachable'})`],
        targetUrl: fbPostUrl || fallbackVideoUrl,
      }),
    };
  }

  const facebookFallback = fallbackVideoUrl && health.hasFfmpeg
    ? {
        videoUrl: fallbackVideoUrl,
        audioUrl: fallbackAudioUrl,
        jobMeta: {
          tabId,
          frameId,
          pageUrl: 'https://www.facebook.com/',
          title: cleanTitle,
          referer: 'https://www.facebook.com/',
          origin: 'https://www.facebook.com',
          userAgent: effectiveUserAgent,
          cookie: cookieHeader,
          cookieStoreId,
          skipYtDlpCascade: true,
        },
      }
    : null;

  // Priority 1: Local Bridge yt-dlp with Netscape Facebook cookies.txt (supports private Groups & friends-only!)
  if (fbPostUrl && health.hasYtDlp) {
    try {
      const tuning = getSpeedTuning();
      const resp = await fetchWithTimeout(
        `${getBridgeBaseUrl()}/download`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            url: fbPostUrl,
            title: cleanTitle,
            quality: msg.quality || 'best',
            referer: 'https://www.facebook.com/',
            concurrentFragments: tuning.ytDlpFragments,
            httpChunkSize: tuning.httpChunkSize || undefined,
            rateLimit: tuning.rateLimit || undefined,
            subfolder: tuning.subfolder || undefined,
            headers: {
              referer: 'https://www.facebook.com/',
              origin: 'https://www.facebook.com',
              userAgent: effectiveUserAgent,
              cookie: cookieHeader,
              cookieList,
            },
          }),
        },
        5000
      );
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || !data.ok || !data.jobId) {
        throw new Error((data && data.error) || `Bridge HTTP ${resp.status}`);
      }

      claimInFlightDownload(fbDedupUrl || fbPostUrl, msg.quality || 'best', data.jobId);
      upsertManagedJob(data.jobId, {
        title: cleanTitle,
        targetUrl: fbPostUrl,
        tabId,
        frameId,
        tier: 'T3 yt-dlp',
        state: 'downloading',
        percent: 0,
        retryPayload: {
          type: 'DOWNLOAD_FACEBOOK_BRIDGE',
          fbPostUrl,
          fbVideoId,
          fbHdUrl: fbDirectHd,
          fbSdUrl: fbDirectSd,
          fallbackVideoUrl,
          fallbackAudioUrl,
          pageUrl,
          pageTitle: rawTitle,
          userAgent: effectiveUserAgent,
          cookieStoreId,
          tabId,
          frameId,
          quality: msg.quality || 'best',
          allowDuplicate: true,
        },
      });

      await setStatusBadge(tabId, '0%', '#0EA5E9');
      broadcastBridgeProgress(tabId, {
        type: 'BRIDGE_DOWNLOAD_PROGRESS',
        jobId: data.jobId,
        title: cleanTitle,
        tier: 'T3 yt-dlp',
        videoId: '',
        targetUrl: fbPostUrl,
        state: 'downloading',
        percent: 0,
        filename: '',
        error: '',
      });

      startBridgeStatusPolling({
        jobId: data.jobId,
        videoId: '',
        targetUrl: fbPostUrl,
        tabId,
        facebookFallback,
        diagFrameId: frameId,
        diagIsSwHls: false,
        swStatus: 'n/a (Facebook)',
      });

      return {
        ok: true,
        viaBridge: true,
        jobId: data.jobId,
        targetUrl: fbPostUrl,
      };
    } catch (err) {
      console.warn('[SmartHover] Facebook yt-dlp start failed, trying fbcdn.net fallback:', err);
    }
  }

  // Priority 2: Stripped fbcdn.net full stream (dual-track Video + Audio FFmpeg mux if both captured!)
  if (facebookFallback) {
    const localJobId = `fb_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
    downloadFacebookDualTrackToBridge(facebookFallback, {
      ...facebookFallback.jobMeta,
      previousJobId: localJobId,
      cascadeTrace: fbPostUrl ? ['T1(FB yt-dlp): failed (start error or unavailable)'] : ['T1(FB yt-dlp): skipped (no fbPostUrl)'],
    });
    return {
      ok: true,
      viaBridge: true,
      viaBrowserRemux: true,
      jobId: localJobId,
      targetUrl: fallbackVideoUrl,
    };
  }

  return {
    ok: false,
    suggestLiveCapture: true,
    error: 'Không tìm thấy link bài viết Facebook hoặc luồng fbcdn.net — hãy phát video 1–2 giây rồi thử lại hoặc dùng Fast REC.',
    ...buildErrorDiagnostics({
      frameId,
      isSwHls: false,
      swStatus: 'n/a (Facebook)',
      cascadeTrace: ['T1(FB yt-dlp): skipped (no fbPostUrl)', 'T2(FB fbcdn): skipped (no fallbackVideoUrl)'],
      targetUrl: fbPostUrl || fallbackVideoUrl || pageUrl,
    }),
  };
}

// ---------------------------------------------------------------------------
// Tier-2 Engine: Zero-Request Live Stream Capture
//   Method 2A: MSE SourceBuffer.appendBuffer chunks from page-hook.js
//   Method 2B: browser.webRequest.filterResponseData in-flight cloning
// ---------------------------------------------------------------------------

const FILTER_CAPTURE_URL_RE = /\.(?:ts|m4s|mp4|webm|aac)(?:$|[?#&])|\/(?:chunks|segment|seg|frag|__idquiz_video)\b|__idquiz_video/i;
const FILTER_SKIP_URL_RE = /\.(?:m3u8|mpd|js|mjs|css|html?|json|png|jpe?g|webp|gif|svg|woff2?|ttf|ico|vtt|srt)(?:$|\?)/i;

function isBoxInitHeader(bytes) {
  if (!bytes || bytes.byteLength < 8) return false;
  if (bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) return true;
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) return true;
  return false;
}

function broadcastLiveCaptureStatus(tabId, payload) {
  const msg = { type: 'LIVE_CAPTURE_STATUS', tabId, ...payload };
  if (typeof tabId === 'number' && tabId >= 0) {
    browser.tabs.sendMessage(tabId, msg).catch(() => {});
  }
  browser.runtime.sendMessage(msg).catch(() => {});
}

// Method 2B: Firefox-exclusive webRequest.filterResponseData (zero extra HTTP requests!)
// Supports both HLS/fMP4 segments AND HTTP 206 Partial Content random-access byte-offset MP4!
if (browser.webRequest && typeof browser.webRequest.filterResponseData === 'function') {
  browser.webRequest.onBeforeRequest.addListener(
    (details) => {
      if (activeLiveCaptures.size === 0 || !details || details.tabId < 0) return;
      const session = activeLiveCaptures.get(details.tabId);
      if (!session || session.stopping || session.mode === 'mse') return;
      if (!details.url || details.url.startsWith(getBridgeBaseUrl())) return;
      if (isYouTubeDomain(details.url)) return;

      // Only clone likely media requests when MSE hook isn't already capturing decoded tracks
      try {
        const pathname = new URL(details.url).pathname;
        if (FILTER_SKIP_URL_RE.test(pathname) && !/seg\d+\.html/i.test(pathname)) return;
      } catch (_) {
        return;
      }
      if (!FILTER_CAPTURE_URL_RE.test(details.url) && details.type !== 'media' && details.type !== 'xmlhttprequest') {
        return;
      }

      let filter;
      try {
        filter = browser.webRequest.filterResponseData(details.requestId);
      } catch (_) {
        return;
      }

      const reqUrlKey = normalizeUrlKey(details.url);
      let chunks = [];
      let totalLen = 0;
      let streamedOffsetBytes = 0;
      let rangeInfoResolved = null;
      const MAX_CLONE_BYTES = 48 * 1024 * 1024;
      const OFFSET_FLUSH_BYTES = DIRECT_STREAM_CHUNK_BYTES; // Flush every 2MB for HTTP 206 streams

      const enqueueOffsetChunk = (bytesToWrite, byteOffset, totalSize) => {
        if (!bytesToWrite || bytesToWrite.byteLength === 0) return;
        session.mode = 'offset';
        session.uploadChain = session.uploadChain
          .then(async () => {
            if (session.stopping) return;
            const res = await postBinaryToBridgeRemux(session.bridgeJobId, bytesToWrite, {
              offset: byteOffset,
              totalSize,
            });
            session.totalBytes = Number(res.coveredBytes) || (session.totalBytes + bytesToWrite.byteLength);
            if (Number(res.totalSize) > 0) session.totalSize = Number(res.totalSize);
            else if (totalSize > 0) session.totalSize = totalSize;
            session.percent = typeof res.percent === 'number'
              ? res.percent
              : (session.totalSize > 0 ? Math.min(100, Math.round((session.totalBytes / session.totalSize) * 1000) / 10) : null);

            const mb = (session.totalBytes / (1024 * 1024)).toFixed(1);
            const badgeTxt = session.totalSize > 0 && typeof session.percent === 'number'
              ? `${Math.min(100, Math.round(session.percent))}%`
              : `${Math.round(session.totalBytes / (1024 * 1024))}M`;
            await setStatusBadge(session.tabId, badgeTxt, '#EF4444');
            broadcastLiveCaptureStatus(session.tabId, {
              active: true,
              state: 'recording',
              sessionId: session.sessionId,
              totalBytes: session.totalBytes,
              totalSize: session.totalSize,
              percent: session.percent,
              mbText: `${mb} MB`,
            });

            // Auto-complete REC cleanly when 100% of HTTP 206 MP4 bytes are covered!
            if (session.totalSize > 0 && session.totalBytes >= session.totalSize && !session.autoCompleting && !session.stopping) {
              session.autoCompleting = true;
              setTimeout(() => {
                if (activeLiveCaptures.get(session.tabId) === session && !session.stopping) {
                  stopLiveStreamCapture({ tabId: session.tabId }, null);
                }
              }, 500);
            }
          })
          .catch(() => {});
      };

      const flushOffsetBuffer = (ri) => {
        if (totalLen <= 0) return;
        const merged = new Uint8Array(totalLen);
        let pos = 0;
        for (const c of chunks) {
          merged.set(c, pos);
          pos += c.byteLength;
        }
        chunks = [];
        totalLen = 0;
        const chunkOffset = ri.start + streamedOffsetBytes;
        streamedOffsetBytes += merged.byteLength;
        enqueueOffsetChunk(merged, chunkOffset, ri.total);
      };

      filter.ondata = (event) => {
        // Pass bytes straight through to Firefox's player first with zero delay
        filter.write(event.data);
        if (session.mode === 'mse' || session.stopping) return;

        if (!rangeInfoResolved) {
          const ri = liveCaptureRequestRanges.get(details.requestId);
          if (ri) {
            rangeInfoResolved = ri;
          }
        }

        if (rangeInfoResolved) {
          // Lock to the primary video URL so stray unrelated media doesn't corrupt byte offsets
          if (!session.offsetTargetUrlKey) {
            session.offsetTargetUrlKey = reqUrlKey;
          }
          if (session.offsetTargetUrlKey !== reqUrlKey) return;

          const copy = new Uint8Array(event.data.slice(0));
          chunks.push(copy);
          totalLen += copy.byteLength;
          if (totalLen >= OFFSET_FLUSH_BYTES) {
            flushOffsetBuffer(rangeInfoResolved);
          }
          return;
        }

        if (totalLen < MAX_CLONE_BYTES) {
          const copy = new Uint8Array(event.data.slice(0));
          chunks.push(copy);
          totalLen += copy.byteLength;
        }
      };

      filter.onerror = () => {
        liveCaptureRequestRanges.delete(details.requestId);
        try { filter.disconnect(); } catch (_) {}
      };

      filter.onstop = () => {
        try { filter.close(); } catch (_) {}
        const ri = rangeInfoResolved || liveCaptureRequestRanges.get(details.requestId) || null;
        liveCaptureRequestRanges.delete(details.requestId);

        if (session.stopping || session.mode === 'mse') return;

        // HTTP 206 / direct video byte-offset flush (handles partial or aborted range reads cleanly!)
        if (ri) {
          if (!session.offsetTargetUrlKey) session.offsetTargetUrlKey = reqUrlKey;
          if (session.offsetTargetUrlKey === reqUrlKey && totalLen > 0) {
            flushOffsetBuffer(ri);
          }
          return;
        }

        if (totalLen < 2048) return;

        const merged = new Uint8Array(totalLen);
        let offset = 0;
        for (const c of chunks) {
          merged.set(c, offset);
          offset += c.byteLength;
        }
        chunks = [];
        totalLen = 0;

        // Skip text manifests (#EXTM3U / JSON / HTML errors)
        if (
          (merged[0] === 0x23 && merged[1] === 0x45 && merged[2] === 0x58) ||
          merged[0] === 0x7b ||
          merged[0] === 0x3c
        ) {
          return;
        }

        const isMpegTs = merged[0] === 0x47;
        const isInit = isBoxInitHeader(merged);
        if (!isMpegTs && !isInit && !(merged[4] === 0x6d && merged[5] === 0x6f && merged[6] === 0x6f && merged[7] === 0x66)) {
          return;
        }

        session.mode = 'filter';
        const segIdx = session.netSegIndex++;
        session.uploadChain = session.uploadChain
          .then(async () => {
            if (session.stopping) return;
            await postBinaryToBridgeRemux(session.bridgeJobId, merged, { index: segIdx, isInit: Boolean(isInit && !isMpegTs) });
            session.totalBytes += merged.byteLength;
            const mb = (session.totalBytes / (1024 * 1024)).toFixed(1);
            await setStatusBadge(session.tabId, `${Math.round(session.totalBytes / (1024 * 1024))}M`, '#EF4444');
            broadcastLiveCaptureStatus(session.tabId, {
              active: true,
              state: 'recording',
              totalBytes: session.totalBytes,
              mbText: `${mb} MB`,
            });
          })
          .catch(() => {});
      };
    },
    { urls: ['<all_urls>'] },
    ['blocking']
  );
}

async function startLiveStreamCapture(msg, sender) {
  const tabId = typeof msg.tabId === 'number' ? msg.tabId : (sender && sender.tab ? sender.tab.id : -1);
  if (tabId < 0) {
    return { ok: false, error: 'Không xác định được tab cần ghi luồng.' };
  }

  if (activeLiveCaptures.has(tabId)) {
    const existing = activeLiveCaptures.get(tabId);
    return { ok: true, alreadyActive: true, sessionId: existing.sessionId, totalBytes: existing.totalBytes };
  }

  const health = await checkBridgeHealth();
  if (!health.online || !health.hasFfmpeg) {
    return {
      ok: false,
      error: !health.online
        ? 'Bridge chưa bật — chạy companion/install-autostart.bat trước khi Ghi luồng'
        : 'Thiếu ffmpeg trong PATH nên không thể ghép luồng ghi trực tiếp',
    };
  }

  let tabTitle = msg.pageTitle || (sender && sender.tab ? sender.tab.title : '') || '';
  if (!tabTitle) {
    try {
      const tabObj = await browser.tabs.get(tabId);
      if (tabObj) tabTitle = tabObj.title || '';
    } catch (_) {}
  }
  const cleanTitle = sanitizeSegment(tabTitle, 80, 'live_capture');

  const tuning = getSpeedTuning();
  const initResp = await fetchWithTimeout(
    `${getBridgeBaseUrl()}/remux/init`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: cleanTitle,
        ext: 'mp4',
        isFmp4: false,
        isMseCapture: true,
        totalSegments: 0,
        subfolder: tuning.subfolder || undefined,
      }),
    },
    5000
  );
  const initData = await initResp.json().catch(() => ({}));
  if (!initResp.ok || !initData.ok || !initData.jobId) {
    return { ok: false, error: (initData && initData.error) || 'Không khởi tạo được bộ ghi trên Bridge.' };
  }

  const sessionId = `rec_${Date.now()}_${Math.random().toString(16).slice(2, 7)}`;
  const fastSeek = Boolean(msg.fastSeek);
  const restartFromZero = msg.restartFromZero !== false;
  const session = {
    tabId,
    sessionId,
    bridgeJobId: initData.jobId,
    title: cleanTitle,
    fastSeek,
    mode: 'auto',
    totalBytes: 0,
    totalSize: 0,
    percent: null,
    offsetTargetUrlKey: '',
    autoCompleting: false,
    netSegIndex: 0,
    stopping: false,
    lastStatusBroadcastAt: 0,
    uploadChain: Promise.resolve(),
    videoUploadChain: Promise.resolve(),
    audioUploadChain: Promise.resolve(),
  };
  activeLiveCaptures.set(tabId, session);

  await setStatusBadge(tabId, fastSeek ? 'FAST' : 'REC', '#EF4444');
  broadcastLiveCaptureStatus(tabId, {
    active: true,
    state: 'recording',
    sessionId,
    fastSeek,
    totalBytes: 0,
    mbText: '0.0 MB',
  });

  // Activate stealth MSE SourceBuffer hook (+ optional cat-catch autoToBuffered Fast-Seek!)
  browser.tabs
    .sendMessage(tabId, {
      type: 'LIVE_CAPTURE_CMD',
      cmd: 'START',
      sessionId,
      fastSeek,
      restartFromZero,
    })
    .catch(() => {});

  return { ok: true, sessionId, jobId: initData.jobId, fastSeek };
}

async function handleMseCaptureChunk(msg, sender) {
  const tabId = sender && sender.tab ? sender.tab.id : -1;
  if (tabId < 0) return { ok: false };
  const session = activeLiveCaptures.get(tabId);
  if (!session || session.stopping) return { ok: false };
  if (msg.sessionId && msg.sessionId !== session.sessionId) return { ok: false };

  let bytes;
  try {
    bytes = toUint8Array(msg.buffer);
  } catch (_) {
    return { ok: false };
  }
  if (!bytes || bytes.byteLength === 0) return { ok: false };

  session.mode = 'mse';
  const track = msg.track === 'audio' ? 'audio' : 'video';
  const isInit = msg.isInit ? '1' : '0';
  const chainKey = track === 'audio' ? 'audioUploadChain' : 'videoUploadChain';

  session[chainKey] = (session[chainKey] || Promise.resolve())
    .then(async () => {
      if (session.stopping) return;
      const resp = await fetchWithTimeout(
        `${getBridgeBaseUrl()}/remux/segment/${encodeURIComponent(session.bridgeJobId)}?track=${track}&isInit=${isInit}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: bytes,
        },
        BRIDGE_SEGMENT_TIMEOUT_MS
      );
      if (resp.ok) {
        session.totalBytes += bytes.byteLength;
        const now = Date.now();
        if (now - (session.lastStatusBroadcastAt || 0) >= 350) {
          session.lastStatusBroadcastAt = now;
          const mb = (session.totalBytes / (1024 * 1024)).toFixed(1);
          await setStatusBadge(tabId, `${Math.round(session.totalBytes / (1024 * 1024))}M`, '#EF4444');
          broadcastLiveCaptureStatus(tabId, {
            active: true,
            state: 'recording',
            sessionId: session.sessionId,
            fastSeek: Boolean(session.fastSeek),
            totalBytes: session.totalBytes,
            mbText: `${mb} MB`,
          });
        }
      }
    })
    .catch(() => {});

  return { ok: true };
}

async function stopLiveStreamCapture(msg, sender) {
  const tabId = typeof msg.tabId === 'number' ? msg.tabId : (sender && sender.tab ? sender.tab.id : -1);
  const session = activeLiveCaptures.get(tabId);
  if (!session) {
    return { ok: false, error: 'Không có phiên ghi luồng nào đang chạy.' };
  }

  session.stopping = true;
  browser.tabs
    .sendMessage(tabId, {
      type: 'LIVE_CAPTURE_CMD',
      cmd: 'STOP',
    })
    .catch(() => {});

  broadcastLiveCaptureStatus(tabId, {
    active: false,
    state: 'merging',
    totalBytes: session.totalBytes,
  });
  await setStatusBadge(tabId, '...', '#8B5CF6');

  try {
    // Wait for all pending chunk uploads (offset + video + audio chains) to flush
    await Promise.allSettled([
      session.uploadChain || Promise.resolve(),
      session.videoUploadChain || Promise.resolve(),
      session.audioUploadChain || Promise.resolve(),
    ]);

    if (session.totalBytes <= 0) {
      await cancelBridgeRemuxJob(session.bridgeJobId);
      activeLiveCaptures.delete(tabId);
      await restoreTabBadge(tabId);
      const emptyErr = 'Chưa thu được dữ liệu video nào — hãy bấm Phát video hoặc tua nhẹ trong lúc bật REC.';
      broadcastLiveCaptureStatus(tabId, {
        active: false,
        state: 'error',
        error: emptyErr,
      });
      return { ok: false, error: emptyErr };
    }

    const finResp = await fetchWithTimeout(
      `${getBridgeBaseUrl()}/remux/finish/${encodeURIComponent(session.bridgeJobId)}`,
      { method: 'POST' },
      BRIDGE_FINISH_TIMEOUT_MS
    );
    const finData = await finResp.json().catch(() => ({}));
    activeLiveCaptures.delete(tabId);

    if (!finResp.ok || !finData.ok) {
      throw new Error((finData && finData.error) || 'FFmpeg ghép luồng ghi trực tiếp thất bại.');
    }

    await setStatusBadge(tabId, '✓', '#10B981');
    setTimeout(() => restoreTabBadge(tabId), 3000);
    broadcastLiveCaptureStatus(tabId, {
      active: false,
      state: 'done',
      filename: finData.filename || '',
      filePath: finData.filePath || finData.path || '',
      downloadsDir: finData.downloadsDir || '',
      fileSize: finData.fileSize || finData.bytes || 0,
      totalBytes: session.totalBytes,
    });
    return {
      ok: true,
      filename: finData.filename || '',
      filePath: finData.filePath || finData.path || '',
      downloadsDir: finData.downloadsDir || '',
    };
  } catch (err) {
    await cancelBridgeRemuxJob(session.bridgeJobId);
    activeLiveCaptures.delete(tabId);
    await setStatusBadge(tabId, '!', '#EF4444');
    const errMsg = err && err.message ? err.message : 'Lỗi kết thúc ghi luồng.';
    broadcastLiveCaptureStatus(tabId, {
      active: false,
      state: 'error',
      error: errMsg,
    });
    return { ok: false, error: errMsg };
  }
}

// ---------------------------------------------------------------------------
// Firefox-Safe Download Engine
// ---------------------------------------------------------------------------

async function downloadBlobInBackground(blob, filename, incognito, tabId = -1, isHls = false) {
  const objectUrl = URL.createObjectURL(blob);
  const options = {
    url: objectUrl,
    filename,
    saveAs: false,
    conflictAction: 'uniquify',
  };
  if (typeof incognito === 'boolean') {
    options.incognito = incognito;
  }

  try {
    const downloadId = await browser.downloads.download(options);
    const timerId = setTimeout(() => {
      revokeTrackedObjectUrl(downloadId);
    }, OBJECT_URL_FALLBACK_TTL_MS);
    activeObjectUrls.set(downloadId, { objectUrl, timerId });
    activeDownloadMeta.set(downloadId, {
      url: objectUrl,
      urlKey: '',
      filename,
      tabId,
      isHls,
    });
    return { ok: true, downloadId, filename };
  } catch (err) {
    try {
      URL.revokeObjectURL(objectUrl);
    } catch (_) {
      // Ignore
    }
    throw err;
  }
}

function dataUrlToBlob(dataUrl) {
  const commaIdx = dataUrl.indexOf(',');
  if (commaIdx === -1) {
    throw new Error('Data URL không hợp lệ');
  }
  const meta = dataUrl.slice(5, commaIdx);
  const payload = dataUrl.slice(commaIdx + 1);
  const isBase64 = /;base64/i.test(meta);
  const mimeType = meta.split(';')[0] || 'application/octet-stream';

  let bytes;
  if (isBase64) {
    const binary = atob(payload);
    bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
  } else {
    const decoded = decodeURIComponent(payload);
    bytes = new TextEncoder().encode(decoded);
  }
  return new Blob([bytes], { type: mimeType });
}

function toUint8Array(buffer) {
  if (buffer instanceof Uint8Array) return buffer;
  if (buffer instanceof ArrayBuffer) return new Uint8Array(buffer);
  if (ArrayBuffer.isView(buffer)) {
    return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  }
  if (Array.isArray(buffer)) return new Uint8Array(buffer);
  throw new Error('Dữ liệu buffer không hợp lệ');
}

async function handleDownloadMedia(msg, sender) {
  let url = msg.url;
  const senderFrameId = typeof msg.frameId === 'number'
    ? msg.frameId
    : (sender && typeof sender.frameId === 'number' ? sender.frameId : 0);

  if (!url || typeof url !== 'string') {
    return {
      ok: false,
      error: 'URL tải xuống không hợp lệ.',
      ...buildErrorDiagnostics({
        frameId: senderFrameId,
        isSwHls: false,
        swStatus: 'n/a',
        cascadeTrace: ['Validation: invalid URL'],
        targetUrl: '',
      }),
    };
  }

  // Strictly block content-script blob: URLs from reaching browser.downloads.download()
  if (url.startsWith('blob:')) {
    console.error('[SmartHover] Blocked direct blob: URL download attempt:', url);
    return {
      ok: false,
      error: 'Chưa bắt được luồng mạng thực (không thể tải trực tiếp blob: URL).',
      ...buildErrorDiagnostics({
        frameId: senderFrameId,
        isSwHls: false,
        swStatus: 'n/a',
        cascadeTrace: ['Validation: blocked direct blob: URL'],
        targetUrl: url,
      }),
    };
  }

  // NEVER pass googlevideo.com/videoplayback URLs into browser.downloads.download() (Google returns 403 without PO Token/n-sig)
  if (isGoogleVideoPlaybackUrl(url) || (msg.isYouTube && msg.mediaType !== 'IMG')) {
    return await handleYouTubeBridgeDownload(
      {
        ...msg,
        videoId: msg.youtubeVideoId || msg.videoId || '',
        watchUrl: msg.youtubeWatchUrl || '',
        quality: msg.mediaType === 'AUD' ? 'audio' : (msg.quality || 'best'),
        referer: msg.referer || (sender && sender.tab ? sender.tab.url : '') || msg.pageUrl || '',
      },
      sender
    );
  }

  const tabId = typeof msg.tabId === 'number'
    ? msg.tabId
    : (sender && sender.tab ? sender.tab.id : -1);

  const incognito = typeof msg.incognito === 'boolean'
    ? msg.incognito
    : (sender && sender.tab ? sender.tab.incognito : undefined);

  const senderTabUrl = sender && sender.tab ? sender.tab.url : '';
  const senderTabTitle = sender && sender.tab ? sender.tab.title : '';
  const pageUrl = msg.pageUrl || senderTabUrl || '';
  const tabYt = tabId >= 0 ? tabYouTubeMap.get(tabId) : null;

  // Prefer YouTube video title/ID for YouTube embed streams when page title is generic
  let pageTitle = msg.pageTitle || senderTabTitle || '';
  if (isYouTubeDomain(url) && tabYt) {
    if (tabYt.title && tabYt.title.toLowerCase() !== 'youtube') {
      pageTitle = tabYt.title;
    } else if (tabYt.videoId && !pageTitle) {
      pageTitle = `youtube_${tabYt.videoId}`;
    }
  }

  // For iframe media, use the iframe's own referer (streamReferer), NEVER overwrite YouTube with parent page
  const isYt = isYouTubeDomain(url);
  const effectiveReferer = isYt
    ? ''
    : ((msg.streamReferer && /^https?:/i.test(msg.streamReferer)) ? msg.streamReferer : pageUrl);
  const effectiveOrigin = isYt
    ? ''
    : ((msg.streamReferer && /^https?:/i.test(msg.streamReferer))
        ? safeOriginFromUrl(msg.streamReferer)
        : (msg.origin || safeOriginFromUrl(pageUrl)));

  if (url.startsWith('data:')) {
    try {
      const blob = dataUrlToBlob(url);
      const filename = buildCleanFilename({
        pageUrl,
        pageTitle,
        url,
        ext: msg.ext,
        mimeType: blob.type || msg.mimeType,
        format: msg.format,
        mediaType: msg.mediaType,
        batchIndex: msg.batchIndex,
      });
      return await downloadBlobInBackground(blob, filename, incognito, tabId, false);
    } catch (err) {
      await setStatusBadge(tabId, '!', '#EF4444');
      return {
        ok: false,
        error: formatDownloadErrorShort(err.message),
        ...buildErrorDiagnostics({
          frameId: senderFrameId,
          isSwHls: false,
          swStatus: 'n/a (data URL)',
          cascadeTrace: [`DataURL: failed (${String((err && err.message) || 'error').slice(0, 110)})`],
          targetUrl: url.slice(0, 120),
        }),
      };
    }
  }

  if (!/^https?:/i.test(url)) {
    return {
      ok: false,
      error: 'Giao thức URL không được hỗ trợ.',
      ...buildErrorDiagnostics({
        frameId: senderFrameId,
        isSwHls: false,
        swStatus: 'n/a',
        cascadeTrace: ['Validation: unsupported protocol'],
        targetUrl: url,
      }),
    };
  }

  // Check if this tab/frame has a verified same-origin + active Service Worker HLS playlist (#EXTM3U)
  // Guard: ONLY upgrade video requests — never touch IMG or AUD downloads!
  const isVideoDownloadReq = !msg.mediaType || msg.mediaType === 'VID';
  const swHlsMatch = isVideoDownloadReq && !isYt && tabId >= 0 ? findSwHlsStreamForTab(tabId, url, senderFrameId) : null;
  // ALWAYS upgrade to verified same-origin SW HLS (never let cross-origin CDN or /__idquiz_video/<hash> shadow index.m3u8!)
  if (swHlsMatch && swHlsMatch.url && shouldUseInPageSwHls(swHlsMatch, safeOriginFromUrl(pageUrl))) {
    url = swHlsMatch.url;
  }

  // Unified 4-Tier Cascade routing (v2.4.2):
  // 100% of HLS (.m3u8), DASH (.mpd), SW-HLS, and same-origin /__idquiz_video/ requests
  // MUST enter the single unified 4-Tier Cascade (handleBridgeDownload) — NEVER a shortcut branch!
  const isDashStream = Boolean(msg.isDashManifest || isDashManifestUrl(url, msg.mimeType, msg.format));
  const isSameOriginHlsOrSw = isVideoDownloadReq && !isYt && isSameOriginHlsOrSwPath(url, pageUrl);
  const isHlsStream = Boolean(
    !isDashStream &&
    (isSameOriginHlsOrSw ||
      msg.isHls ||
      msg.isInPageServiceWorkerHls ||
      (swHlsMatch && swHlsMatch.isHls) ||
      isHlsUrl(url, msg.mimeType, msg.format))
  );

  if (isHlsStream || isDashStream || isSameOriginHlsOrSw) {
    return await handleBridgeDownload(
      {
        ...msg,
        url,
        pageUrl,
        pageTitle,
        origin: effectiveOrigin,
        streamReferer: effectiveReferer,
        isHls: isHlsStream,
        isDashManifest: isDashStream,
        isInPageServiceWorkerHls: Boolean(
          msg.isInPageServiceWorkerHls ||
          (swHlsMatch && swHlsMatch.isInPageServiceWorkerHls) ||
          isSameOriginHlsOrSw
        ),
        frameId:
          (swHlsMatch && typeof swHlsMatch.frameId === 'number')
            ? swHlsMatch.frameId
            : senderFrameId,
        incognito,
        tabId,
      },
      sender
    );
  }

  // For same-origin MP4 / Service-Worker video URLs (non-HLS),
  // prefer In-Page Sequential Range Fetch -> Local Bridge v2.2.0 random-access file!
  if (
    msg.mediaType === 'VID' &&
    !isYt &&
    !isHlsStream &&
    !isDashStream &&
    tabId >= 0 &&
    isInPageRangeCandidate(url, pageUrl, msg)
  ) {
    const health = await checkBridgeHealth();
    if (health.online) {
      const cleanTitle = sanitizeSegment(pageTitle, 80, 'video');
      return await downloadViaInPageRangeFetch(
        {
          url,
          isHls: false,
          isDashManifest: false,
          ext: msg.ext || 'mp4',
          format: msg.format || 'MP4',
          mimeType: msg.mimeType || 'video/mp4',
        },
        {
          tabId,
          frameId: senderFrameId,
          pageUrl,
          title: cleanTitle,
          referer: effectiveReferer,
          origin: effectiveOrigin,
          cookieStoreId: sender && sender.tab ? sender.tab.cookieStoreId : undefined,
        }
      );
    }
  }

  const filename = buildCleanFilename({
    pageUrl: isYt ? 'https://youtube.com' : pageUrl,
    pageTitle,
    url,
    ext: msg.ext,
    mimeType: msg.mimeType,
    format: msg.format,
    mediaType: msg.mediaType,
    qualityLabel: msg.qualityLabel || '',
    batchIndex: msg.batchIndex,
  });

  // Only register Referer/Origin header injection for non-YouTube domains
  const urlKey = isYt ? '' : registerDownloadContext(url, effectiveReferer, effectiveOrigin, tabId);

  const options = {
    url,
    filename,
    saveAs: false,
    conflictAction: 'uniquify',
  };
  if (typeof incognito === 'boolean') {
    options.incognito = incognito;
  }

  try {
    const downloadId = await browser.downloads.download(options);
    activeDownloadMeta.set(downloadId, {
      url,
      urlKey,
      filename,
      tabId,
      frameId: senderFrameId,
      mediaType: msg.mediaType || 'IMG',
      pageUrl,
      origin: effectiveOrigin,
      streamReferer: effectiveReferer,
      cookieStoreId: sender && sender.tab ? sender.tab.cookieStoreId : undefined,
      retryViaBridge: msg.mediaType === 'VID',
      isHls: false,
      isSwHls: false,
    });
    return { ok: true, downloadId, filename };
  } catch (directErr) {
    console.warn('[SmartHover] Direct downloads.download failed, trying fallback:', directErr);
    // For video failures, always route into the unified 4-Tier Cascade!
    if (msg.mediaType === 'VID') {
      unregisterDownloadContext(urlKey);
      return await handleBridgeDownload(
        {
          ...msg,
          url,
          pageUrl,
          pageTitle,
          origin: effectiveOrigin,
          streamReferer: effectiveReferer,
          frameId: senderFrameId,
          incognito,
          tabId,
          cascadeTrace: [`DirectDownload: failed (${String((directErr && directErr.message) || 'error').slice(0, 110)})`],
        },
        sender
      );
    }

    try {
      const resp = await fetch(url, { credentials: isYt ? 'omit' : 'include' });
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status}`);
      }
      const blob = await resp.blob();
      const refinedFilename = buildCleanFilename({
        pageUrl: isYt ? 'https://youtube.com' : pageUrl,
        pageTitle,
        url,
        ext: msg.ext,
        mimeType: blob.type || msg.mimeType,
        format: msg.format,
        mediaType: msg.mediaType,
        qualityLabel: msg.qualityLabel || '',
        batchIndex: msg.batchIndex,
      });
      unregisterDownloadContext(urlKey);
      return await downloadBlobInBackground(blob, refinedFilename, incognito, tabId, false);
    } catch (fallbackErr) {
      unregisterDownloadContext(urlKey);
      const shortErr = formatDownloadErrorShort(fallbackErr.message || directErr.message);
      console.error('[SmartHover] Both direct download and fetch fallback failed:', {
        url,
        directError: directErr && directErr.message,
        fallbackError: fallbackErr && fallbackErr.message,
      });
      await setStatusBadge(tabId, '!', '#EF4444');
      return {
        ok: false,
        error: shortErr,
        ...buildErrorDiagnostics({
          frameId: senderFrameId,
          isSwHls: false,
          swStatus: 'n/a (non-HLS direct download)',
          cascadeTrace: [
            `DirectDownload: failed (${String((directErr && directErr.message) || 'error').slice(0, 110)})`,
            `FetchFallback: failed (${String((fallbackErr && fallbackErr.message) || 'error').slice(0, 110)})`,
          ],
          targetUrl: url,
        }),
      };
    }
  }
}

async function handleDownloadBlobBuffer(msg, sender) {
  const tabId = typeof msg.tabId === 'number'
    ? msg.tabId
    : (sender && sender.tab ? sender.tab.id : -1);
  const senderFrameId = sender && typeof sender.frameId === 'number' ? sender.frameId : 0;

  try {
    const bytes = toUint8Array(msg.buffer);
    const mimeType = msg.mimeType || 'application/octet-stream';
    const blob = new Blob([bytes], { type: mimeType });

    const incognito = typeof msg.incognito === 'boolean'
      ? msg.incognito
      : (sender && sender.tab ? sender.tab.incognito : undefined);

    const filename = buildCleanFilename({
      pageUrl: msg.pageUrl || (sender && sender.tab ? sender.tab.url : ''),
      pageTitle: msg.pageTitle || (sender && sender.tab ? sender.tab.title : ''),
      url: msg.url || '',
      ext: msg.ext,
      mimeType,
      format: msg.format,
      mediaType: msg.mediaType,
      batchIndex: msg.batchIndex,
    });

    return await downloadBlobInBackground(blob, filename, incognito, tabId, false);
  } catch (err) {
    console.error('[SmartHover] Blob/Canvas buffer download failed:', err);
    await setStatusBadge(tabId, '!', '#EF4444');
    return {
      ok: false,
      error: formatDownloadErrorShort(err.message),
      ...buildErrorDiagnostics({
        frameId: senderFrameId,
        isSwHls: false,
        swStatus: 'n/a (blob/canvas)',
        cascadeTrace: [`BlobBuffer: failed (${String((err && err.message) || 'error').slice(0, 110)})`],
        targetUrl: msg.url || '',
      }),
    };
  }
}

// ---------------------------------------------------------------------------
// Message Router (Promise-based browser.runtime.onMessage)
// ---------------------------------------------------------------------------

browser.runtime.onMessage.addListener((message, sender) => {
  if (!message || typeof message.type !== 'string') return;

  switch (message.type) {
    case 'CHECK_BRIDGE_HEALTH': {
      return checkBridgeHealth(Boolean(message.forceRefresh));
    }

    case 'GET_SETTINGS': {
      return loadAppSettings().then((settings) => ({
        ok: true,
        settings,
        defaults: DEFAULT_SETTINGS,
      }));
    }

    case 'SAVE_SETTINGS': {
      return (async () => {
        const next = normalizeSettingsPatch(message.settings || {});
        appSettings = next;
        try {
          await browser.storage.local.set(next);
        } catch (err) {
          return { ok: false, error: (err && err.message) || 'Không thể lưu cài đặt.' };
        }
        return { ok: true, settings: appSettings };
      })();
    }

    case 'CLEAR_MANAGED_HISTORY': {
      return (async () => {
        for (const [id, j] of managedJobs.entries()) {
          if (j && (j.state === 'done' || j.state === 'error')) {
            managedJobs.delete(id);
          }
        }
        try {
          await fetchWithTimeout(`${getBridgeBaseUrl()}/jobs/clear`, { method: 'POST' }, 2000);
        } catch (_) {}
        return { ok: true };
      })();
    }

    case 'GET_LIVE_CAPTURE_STATE': {
      const targetTabId = typeof message.tabId === 'number'
        ? message.tabId
        : (sender && sender.tab ? sender.tab.id : -1);
      const cap = targetTabId >= 0 ? activeLiveCaptures.get(targetTabId) : null;
      return Promise.resolve({
        ok: true,
        active: Boolean(cap && !cap.stopping),
        totalBytes: cap ? cap.totalBytes : 0,
        totalSize: cap ? (cap.totalSize || 0) : 0,
        percent: cap && typeof cap.percent === 'number' ? cap.percent : null,
        mbText: cap ? `${(cap.totalBytes / (1024 * 1024)).toFixed(1)} MB` : '0.0 MB',
      });
    }

    case 'INPAGE_RANGE_CHUNK': {
      return handleInPageRangeChunk(message);
    }

    case 'INPAGE_RANGE_DONE': {
      return handleInPageRangeDone(message);
    }

    case 'INPAGE_HLS_SEG': {
      return handleInPageHlsSegment(message);
    }

    case 'INPAGE_HLS_PROGRESS': {
      return Promise.resolve(handleInPageHlsProgress(message));
    }

    case 'INPAGE_HLS_DONE': {
      return handleInPageHlsDone(message);
    }

    case 'GET_MANAGED_JOBS': {
      return (async () => {
        const mergedMap = new Map();
        for (const job of managedJobs.values()) {
          mergedMap.set(job.jobId, serializeManagedJob(job));
        }
        // Merge live Bridge /jobs snapshot so yt-dlp / remux jobs surviving popup reopen always show up
        try {
          const resp = await fetchWithTimeout(`${getBridgeBaseUrl()}/jobs`, { method: 'GET', cache: 'no-store' }, 1500);
          if (resp.ok) {
            const data = await resp.json();
            const bridgeList = [...(data.active || []), ...(data.recent || [])];
            for (const bj of bridgeList) {
              if (!bj || !bj.id) continue;
              const existing = mergedMap.get(bj.id);
              if (existing) {
                mergedMap.set(bj.id, {
                  ...existing,
                  state: bj.state || existing.state,
                  percent: typeof bj.percent === 'number' ? Math.max(existing.percent, bj.percent) : existing.percent,
                  speedBps: bj.speedBps || existing.speedBps,
                  speedText: bj.speedText || existing.speedText,
                  filename: bj.filename || existing.filename,
                  filePath: bj.filePath || existing.filePath || '',
                  downloadsDir: bj.downloadsDir || existing.downloadsDir || data.downloadsDir || '',
                  fileSize: bj.fileSize || existing.fileSize || 0,
                  error: bj.error || existing.error,
                  errorCode: bj.errorCode || existing.errorCode || '',
                });
              } else {
                mergedMap.set(bj.id, {
                  jobId: bj.id,
                  localJobId: bj.id,
                  title: bj.title || bj.filename || 'video',
                  targetUrl: bj.url || '',
                  videoId: '',
                  tabId: -1,
                  frameId: 0,
                  tier: bj.tier || 'T3 yt-dlp',
                  state: bj.state || 'done',
                  percent: typeof bj.percent === 'number' ? bj.percent : 0,
                  speedBps: bj.speedBps || 0,
                  speedText: bj.speedText || '',
                  rescueCount: 0,
                  statusText: '',
                  filename: bj.filename || '',
                  filePath: bj.filePath || '',
                  downloadsDir: bj.downloadsDir || data.downloadsDir || '',
                  fileSize: bj.fileSize || 0,
                  error: bj.error || '',
                  errorCode: bj.errorCode || '',
                  canRetry: Boolean(bj.state === 'error' && bj.url && /^https?:/i.test(bj.url)),
                  createdAt: bj.createdAt || 0,
                  updatedAt: bj.updatedAt || 0,
                });
              }
            }
          }
        } catch (_) {}

        const all = Array.from(mergedMap.values());
        const active = all
          .filter((j) => j.state === 'downloading' || j.state === 'switching' || j.state === 'rescuing' || j.state === 'merging')
          .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
        const recent = all
          .filter((j) => j.state === 'done' || j.state === 'error')
          .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
          .slice(0, 15);
        return { ok: true, active, recent };
      })();
    }

    case 'RETRY_MANAGED_JOB': {
      const jobId = message.jobId || '';
      const existing = managedJobs.get(jobId);
      if (existing && existing.retryPayload) {
        const rp = { ...existing.retryPayload, allowDuplicate: true };
        if (rp.type === 'DOWNLOAD_TIKTOK_BRIDGE') return handleTikTokBridgeDownload(rp, sender);
        if (rp.type === 'DOWNLOAD_FACEBOOK_BRIDGE') return handleFacebookBridgeDownload(rp, sender);
        return handleBridgeDownload(rp, sender);
      }
      if (message.targetUrl && /^https?:/i.test(message.targetUrl)) {
        return handleBridgeDownload(
          {
            url: message.targetUrl,
            pageTitle: message.title || 'video',
            tabId: typeof message.tabId === 'number' ? message.tabId : -1,
            allowDuplicate: true,
          },
          sender
        );
      }
      return Promise.resolve({ ok: false, error: 'Không tìm thấy thông tin tải lại cho tác vụ này.' });
    }

    case 'GET_BRIDGE_LOGS': {
      const lines = Math.min(200, Math.max(10, parseInt(message.lines, 10) || 40));
      return (async () => {
        try {
          const resp = await fetchWithTimeout(`${getBridgeBaseUrl()}/logs?lines=${lines}`, { method: 'GET', cache: 'no-store' }, 2000);
          if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
          return await resp.json();
        } catch (err) {
          return { ok: false, error: `Không thể đọc log Bridge (${(err && err.message) || 'Bridge offline'})`, lines: [], text: '' };
        }
      })();
    }

    case 'START_LIVE_CAPTURE': {
      return startLiveStreamCapture(message, sender);
    }

    case 'STOP_LIVE_CAPTURE': {
      return stopLiveStreamCapture(message, sender);
    }

    case 'MSE_CAPTURE_CHUNK': {
      return handleMseCaptureChunk(message, sender);
    }

    case 'MSE_CAPTURE_AUTO_COMPLETE': {
      const tabId = sender && sender.tab ? sender.tab.id : -1;
      const cap = tabId >= 0 ? activeLiveCaptures.get(tabId) : null;
      if (cap && !cap.stopping && (!message.sessionId || cap.sessionId === message.sessionId)) {
        return stopLiveStreamCapture({ tabId }, sender);
      }
      return Promise.resolve({ ok: false });
    }

    case 'M3U8_FETCH_AND_PARSE': {
      return (async () => {
        try {
          const url = message.url || '';
          const sourceTabId = typeof message.sourceTabId === 'number' ? message.sourceTabId : -1;
          if (!url || !/^https?:/i.test(url)) {
            return { ok: false, error: 'URL M3U8 không hợp lệ.' };
          }
          const captured = lookupCapturedHeaders(url, sourceTabId);
          const customReferer = message.referer || captured.referer || '';
          const customOrigin = message.origin || (captured.hasOrigin ? captured.origin : safeOriginFromUrl(customReferer));
          const merged = {
            ...captured,
            referer: customReferer,
            origin: customOrigin,
            hasOrigin: Boolean(customOrigin),
          };
          const resp = await fetchInFirefoxWithCapturedHeaders(url, merged, sourceTabId);
          const text = await resp.text();
          if (!text.trimStart().startsWith('#EXTM3U')) {
            return { ok: false, error: 'Nội dung trả về không phải playlist #EXTM3U hợp lệ.' };
          }

          if (text.includes('#EXT-X-STREAM-INF')) {
            const variants = parseMasterPlaylist(text, url);
            return {
              ok: true,
              isMaster: true,
              url,
              variants,
              rawText: text.slice(0, 12000),
              capturedHeaders: { referer: customReferer, origin: customOrigin },
            };
          }

          const { initMapUrl, segments } = parseMediaPlaylist(text, url);
          // Cache parsed media playlist text briefly (5 min) so M3U8_DOWNLOAD_RANGE avoids redundant re-fetch
          if (m3u8ParsedCache.size > 30) {
            const oldest = m3u8ParsedCache.keys().next().value;
            if (oldest) m3u8ParsedCache.delete(oldest);
          }
          m3u8ParsedCache.set(normalizeUrlKey(url), { url, text, ts: Date.now() });

          let totalDuration = 0;
          const durRe = /#EXTINF:(\d+(?:\.\d+)?)/gi;
          let m;
          while ((m = durRe.exec(text)) !== null) {
            totalDuration += parseFloat(m[1]) || 0;
          }
          const firstKeySeg = segments.find((s) => s.key);

          return {
            ok: true,
            isMaster: false,
            url,
            initMapUrl,
            totalDuration: Math.round(totalDuration),
            segmentCount: segments.length,
            isFmp4: Boolean(initMapUrl) || segments.some((s) => /\.(?:m4s|mp4)(?:$|\?)/i.test(s.url)),
            encryption: firstKeySeg ? firstKeySeg.key.method : 'NONE',
            encryptionKeyUri: firstKeySeg && firstKeySeg.key.uri ? firstKeySeg.key.uri : '',
            isDrm: Boolean(firstKeySeg && firstKeySeg.key.unsupported),
            segments: segments.slice(0, 2000),
            capturedHeaders: { referer: customReferer, origin: customOrigin },
          };
        } catch (err) {
          return { ok: false, error: err && err.message ? err.message : 'Không thể tải playlist M3U8.' };
        }
      })();
    }

    case 'M3U8_CANCEL_DOWNLOAD': {
      const jobId = String(message.jobId || '');
      const active = activeM3u8Jobs.get(jobId);
      if (active) {
        active.cancelled = true;
        try { active.controller.abort(); } catch (_) {}
        if (active.bridgeJobId) cancelBridgeRemuxJob(active.bridgeJobId);
        activeM3u8Jobs.delete(jobId);
        return Promise.resolve({ ok: true, cancelled: true });
      }
      return Promise.resolve({ ok: false });
    }

    case 'M3U8_DOWNLOAD_RANGE': {
      return (async () => {
        const url = message.url || '';
        const sourceTabId = typeof message.sourceTabId === 'number' ? message.sourceTabId : -1;
        const title = sanitizeSegment(message.title || 'm3u8_video', 80, 'm3u8_video');
        const customReferer = message.referer || '';
        const customOrigin = message.origin || safeOriginFromUrl(customReferer);
        const startIdx = Math.max(0, parseInt(message.startIndex, 10) || 0);
        const endIdx = parseInt(message.endIndex, 10);
        const tuning = getSpeedTuning();
        const concurrency = Math.min(24, Math.max(1, parseInt(message.concurrency, 10) || tuning.t2Max || 10));
        const customKeyHex = (message.customKeyHex || '').trim().replace(/^0x/i, '');
        const toolJobId = String(message.jobId || `m3u8_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`);

        // Validate custom AES-128 key strictly instead of silently ignoring malformed input!
        if (customKeyHex && !/^[0-9a-f]{32}$/i.test(customKeyHex)) {
          return { ok: false, error: 'Key AES-128 tùy chọn không hợp lệ (cần đúng 32 ký tự hex).' };
        }

        const health = await checkBridgeHealth();
        if (!health.online || !health.hasFfmpeg) {
          return { ok: false, error: 'Cần bật Local Companion Bridge (có FFmpeg) để ghép MP4.' };
        }

        const captured = lookupCapturedHeaders(url, sourceTabId);
        const mergedHeaders = {
          ...captured,
          referer: customReferer || captured.referer || '',
          origin: customOrigin || (captured.hasOrigin ? captured.origin : ''),
          hasOrigin: Boolean(customOrigin || captured.hasOrigin),
        };

        const controller = new AbortController();
        const signal = controller.signal;
        const jobEntry = { controller, bridgeJobId: '', cancelled: false };
        activeM3u8Jobs.set(toolJobId, jobEntry);

        let bridgeJobId = '';
        try {
          // Reuse cached playlist text if parsed within last 5 minutes (avoids re-fetching one-time signed URLs)
          let text = '';
          const cachedPl = m3u8ParsedCache.get(normalizeUrlKey(url));
          if (cachedPl && cachedPl.text && Date.now() - cachedPl.ts < 5 * 60 * 1000) {
            text = cachedPl.text;
          } else {
            text = await fetchInFirefoxWithCapturedHeaders(url, mergedHeaders, sourceTabId, signal, {
              idleTimeoutMs: IDLE_SEGMENT_TIMEOUT_MS,
              readMode: 'text',
            });
          }

          const { initMapUrl, segments: allSegments } = parseMediaPlaylist(text, url);
          const maxEnd = Number.isNaN(endIdx) ? allSegments.length - 1 : Math.min(allSegments.length - 1, endIdx);
          const selected = allSegments.slice(startIdx, maxEnd + 1);
          if (selected.length === 0) {
            return { ok: false, error: 'Khoảng phân đoạn chọn không hợp lệ.' };
          }
          if (selected.some((s) => s.key && s.key.unsupported)) {
            return { ok: false, error: 'Video được mã hóa DRM — không thể tải trực tiếp' };
          }

          const isFmp4 = Boolean(initMapUrl) || selected.some((s) => /\.(?:m4s|mp4)(?:$|\?)/i.test(s.url));
          const initResp = await fetchWithTimeout(
            `${getBridgeBaseUrl()}/remux/init`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                title,
                url,
                tier: 'M3U8',
                ext: 'mp4',
                isFmp4,
                totalSegments: selected.length,
                subfolder: tuning.subfolder || undefined,
              }),
            },
            5000,
            signal
          );
          const initData = await initResp.json().catch(() => ({}));
          if (!initResp.ok || !initData.ok || !initData.jobId) {
            throw new Error((initData && initData.error) || 'Khởi tạo remux thất bại');
          }
          bridgeJobId = initData.jobId;
          jobEntry.bridgeJobId = bridgeJobId;

          let customCryptoKey = null;
          if (customKeyHex) {
            const keyBytes = new Uint8Array(16);
            for (let i = 0; i < 16; i++) keyBytes[i] = parseInt(customKeyHex.slice(i * 2, i * 2 + 2), 16);
            customCryptoKey = await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-CBC' }, false, ['decrypt']);
          }

          if (initMapUrl) {
            const initBuf = await fetchInFirefoxWithCapturedHeaders(initMapUrl, mergedHeaders, sourceTabId, signal, {
              idleTimeoutMs: IDLE_SEGMENT_TIMEOUT_MS,
              readMode: 'arrayBuffer',
            });
            await postBinaryToBridgeRemux(bridgeJobId, new Uint8Array(initBuf), { index: 0, isInit: true }, signal);
          }

          const keyCache = new Map();
          let nextPtr = 0;
          let completed = 0;
          let speedWindowBytes = 0;
          let speedWindowStart = Date.now();
          let currentSpeedText = '';
          const failedList = [];

          // Decoupled bounded upload queue so fetch workers never wait for localhost disk flush
          const MAX_M3U8_UPLOADS = 8;
          const activeUp = new Set();
          const upWaiters = [];
          let upErr = null;
          const enqueueM3u8Upload = async (segIdx, bytes) => {
            while (activeUp.size >= MAX_M3U8_UPLOADS) {
              if (upErr) throw upErr;
              if (signal.aborted) throw new Error('Đã hủy tải xuống');
              await new Promise((r) => upWaiters.push(r));
            }
            if (upErr) throw upErr;
            const p = postBinaryToBridgeRemux(bridgeJobId, bytes, { index: segIdx, isInit: false }, signal)
              .catch((e) => { if (!upErr) upErr = e; })
              .finally(() => {
                activeUp.delete(p);
                while (activeUp.size < MAX_M3U8_UPLOADS && upWaiters.length > 0) upWaiters.shift()();
              });
            activeUp.add(p);
          };

          const getKey = async (uri) => {
            if (customCryptoKey) return customCryptoKey;
            if (keyCache.has(uri)) return keyCache.get(uri);
            const p = (async () => {
              const kBuf = await fetchInFirefoxWithCapturedHeaders(uri, mergedHeaders, sourceTabId, signal, {
                idleTimeoutMs: IDLE_SEGMENT_TIMEOUT_MS,
                readMode: 'arrayBuffer',
              });
              return await crypto.subtle.importKey('raw', kBuf, { name: 'AES-CBC' }, false, ['decrypt']);
            })();
            keyCache.set(uri, p);
            p.catch(() => { if (keyCache.get(uri) === p) keyCache.delete(uri); });
            return p;
          };

          const fetchOneSeg = async (seg, segIdx, maxRetries, syncUpload = false) => {
            let lastErr = '';
            for (let attempt = 0; attempt <= maxRetries; attempt++) {
              if (signal.aborted) throw new Error('Đã hủy tải xuống');
              try {
                const buf = await fetchInFirefoxWithCapturedHeaders(seg.url, mergedHeaders, sourceTabId, signal, {
                  idleTimeoutMs: IDLE_SEGMENT_TIMEOUT_MS,
                  readMode: 'arrayBuffer',
                  onProgressBytes: (d) => {
                    speedWindowBytes += d;
                    const now = Date.now();
                    if (now - speedWindowStart >= 500) {
                      const bps = Math.round((speedWindowBytes * 1000) / Math.max(1, now - speedWindowStart));
                      currentSpeedText = formatSpeedBps(bps);
                      speedWindowStart = now;
                      speedWindowBytes = 0;
                    }
                  },
                });
                let bytes;
                if (seg.key && seg.key.method === 'AES-128' && (seg.key.uri || customCryptoKey)) {
                  const ck = await getKey(seg.key.uri);
                  const iv = buildAesIv(seg.key.ivHex, seg.sequence);
                  bytes = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-CBC', iv }, ck, buf));
                } else {
                  bytes = new Uint8Array(buf);
                }
                if (syncUpload) {
                  await postBinaryToBridgeRemux(bridgeJobId, bytes, { index: segIdx, isInit: false }, signal);
                } else {
                  await enqueueM3u8Upload(segIdx, bytes);
                }
                return { ok: true };
              } catch (e) {
                if (signal.aborted) throw e;
                lastErr = e && e.message ? e.message : 'Lỗi tải mảnh';
                if (attempt < maxRetries) await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
              }
            }
            return { ok: false, error: lastErr };
          };

          const workers = Array.from({ length: Math.min(concurrency, selected.length) }, async () => {
            while (!signal.aborted) {
              const i = nextPtr++;
              if (i >= selected.length) break;
              const r = await fetchOneSeg(selected[i], i, 3, false);
              if (!r.ok) {
                failedList.push({ i, globalIndex: startIdx + i, seg: selected[i], error: r.error });
              }
              completed++;
              browser.runtime
                .sendMessage({
                  type: 'M3U8_TOOL_PROGRESS',
                  jobId: toolJobId,
                  completed,
                  total: selected.length,
                  failedCount: failedList.length,
                  speedText: currentSpeedText,
                  state: 'downloading',
                })
                .catch(() => {});
            }
          });

          await Promise.all(workers);
          if (signal.aborted) throw new Error('Đã hủy tải xuống');

          // Rescue pass for failed segments (up to 2 sequential retries before giving up)
          const stillFailed = [];
          if (failedList.length > 0 && failedList.length < selected.length) {
            browser.runtime
              .sendMessage({
                type: 'M3U8_TOOL_PROGRESS',
                jobId: toolJobId,
                completed,
                total: selected.length,
                failedCount: failedList.length,
                state: 'rescuing',
              })
              .catch(() => {});
            for (const fItem of failedList) {
              if (signal.aborted) throw new Error('Đã hủy tải xuống');
              await new Promise((r) => setTimeout(r, 800));
              const r2 = await fetchOneSeg(fItem.seg, fItem.i, 1, true);
              if (!r2.ok) {
                stillFailed.push({ index: fItem.globalIndex, error: r2.error || fItem.error });
              }
            }
          } else {
            for (const fItem of failedList) {
              stillFailed.push({ index: fItem.globalIndex, error: fItem.error });
            }
          }

          while (activeUp.size > 0) {
            await Promise.allSettled(Array.from(activeUp));
          }
          if (upErr) throw upErr;

          if (stillFailed.length === selected.length) {
            await cancelBridgeRemuxJob(bridgeJobId);
            bridgeJobId = '';
            return {
              ok: false,
              error: `Tất cả ${selected.length} phân đoạn đều lỗi (${stillFailed[0].error}). Hãy thử chế độ REC (Tua nhanh đệm)!`,
              failedIndices: stillFailed,
            };
          }

          browser.runtime.sendMessage({ type: 'M3U8_TOOL_PROGRESS', jobId: toolJobId, state: 'merging', completed, total: selected.length }).catch(() => {});
          const finResp = await fetchWithTimeout(
            `${getBridgeBaseUrl()}/remux/finish/${encodeURIComponent(bridgeJobId)}`,
            { method: 'POST' },
            BRIDGE_FINISH_TIMEOUT_MS,
            signal
          );
          const finData = await finResp.json().catch(() => ({}));
          if (!finResp.ok || !finData.ok) {
            throw new Error((finData && finData.error) || 'FFmpeg ghép thất bại');
          }
          bridgeJobId = '';
          browser.runtime.sendMessage({
            type: 'M3U8_TOOL_PROGRESS',
            jobId: toolJobId,
            state: 'done',
            filename: finData.filename,
            filePath: finData.filePath || finData.path || '',
          }).catch(() => {});
          return {
            ok: true,
            filename: finData.filename,
            filePath: finData.filePath || finData.path || '',
            downloadsDir: finData.downloadsDir || '',
            failedCount: stillFailed.length,
          };
        } catch (err) {
          if (bridgeJobId) {
            await cancelBridgeRemuxJob(bridgeJobId);
          }
          return { ok: false, error: err && err.message ? err.message : 'Tải M3U8 thất bại.' };
        } finally {
          activeM3u8Jobs.delete(toolJobId);
        }
      })();
    }

    case 'DOWNLOAD_YOUTUBE_BRIDGE': {
      return handleYouTubeBridgeDownload(message, sender);
    }

    case 'DOWNLOAD_TIKTOK_BRIDGE': {
      return handleTikTokBridgeDownload(message, sender);
    }

    case 'DOWNLOAD_FACEBOOK_BRIDGE': {
      return handleFacebookBridgeDownload(message, sender);
    }

    case 'DOWNLOAD_BRIDGE_SMART': {
      return handleBridgeDownload(message, sender);
    }

    case 'OPEN_BRIDGE_FOLDER': {
      return (async () => {
        const filePath = typeof message.filePath === 'string' ? message.filePath.trim() : '';
        const filename = typeof message.filename === 'string' ? message.filename.trim() : '';
        const downloadId =
          typeof message.downloadId === 'number' && Number.isFinite(message.downloadId) && message.downloadId >= 0
            ? message.downloadId
            : null;

        const openViaFirefoxDownloads = async () => {
          if (!browser.downloads) return null;
          // 1. Direct downloadId -> opens OS Explorer & highlights exact file!
          if (downloadId !== null && typeof browser.downloads.show === 'function') {
            try {
              await browser.downloads.show(downloadId);
              return { ok: true, via: 'firefox-show', downloadId };
            } catch (_) {}
          }
          // 2. Search recent browser downloads by basename -> opens Explorer & highlights exact file!
          if (filename && typeof browser.downloads.search === 'function' && typeof browser.downloads.show === 'function') {
            try {
              const baseName = filename.replace(/\\/g, '/').split('/').pop().toLowerCase();
              if (baseName) {
                const items = await browser.downloads.search({ orderBy: ['-startTime'], limit: 30 });
                const match = Array.isArray(items)
                  ? items.find((it) => {
                      if (!it || !it.filename) return false;
                      const itBase = String(it.filename).replace(/\\/g, '/').split('/').pop().toLowerCase();
                      return itBase === baseName || itBase.includes(baseName);
                    })
                  : null;
                if (match && typeof match.id === 'number') {
                  await browser.downloads.show(match.id);
                  return { ok: true, via: 'firefox-search', downloadId: match.id };
                }
              }
            } catch (_) {}
          }
          // 3. Fallback: open Firefox's default Downloads folder directly
          if (typeof browser.downloads.showDefaultFolder === 'function') {
            try {
              browser.downloads.showDefaultFolder();
              return { ok: true, via: 'firefox-default-folder' };
            } catch (_) {}
          }
          return null;
        };

        // Fast path: if file was saved directly by Firefox (downloadId present, no Bridge filePath), open immediately!
        if (downloadId !== null && !filePath) {
          const fxDirect = await openViaFirefoxDownloads();
          if (fxDirect && fxDirect.ok) return fxDirect;
        }

        // Primary path: try Local Companion Bridge /open-folder (supports exact explorer.exe /select,"<path>")
        let bridgeErr = '';
        try {
          const resp = await fetchWithTimeout(
            `${getBridgeBaseUrl()}/open-folder`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ filePath, filename }),
            },
            2000
          );
          const data = await resp.json().catch(() => ({}));
          if (resp.ok && data.ok) {
            return { ok: true, via: 'bridge', ...data };
          }
          bridgeErr = (data && data.error) || `HTTP ${resp.status}`;
        } catch (err) {
          bridgeErr = (err && err.message) || 'Bridge chưa chạy.';
        }

        // Offline / Bridge-error fallback: use Firefox native downloads API so "Mở thư mục" NEVER fails!
        const fxFallback = await openViaFirefoxDownloads();
        if (fxFallback && fxFallback.ok) {
          return fxFallback;
        }

        return { ok: false, error: bridgeErr || 'Không thể mở thư mục Downloads.' };
      })();
    }

    case 'UPDATE_YTDLP': {
      return (async () => {
        try {
          const resp = await fetchWithTimeout(
            `${getBridgeBaseUrl()}/update-ytdlp`,
            { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' },
            95000
          );
          const data = await resp.json().catch(() => ({}));
          if (resp.ok && data.ok) {
            bridgeHealthCache = null;
          }
          return { ok: Boolean(resp.ok && data.ok), ...data };
        } catch (err) {
          return { ok: false, error: (err && err.message) || 'Không kết nối được Bridge.' };
        }
      })();
    }

    case 'HOVER_LOCK_CLAIM': {
      const tabId = sender && sender.tab ? sender.tab.id : -1;
      const frameId = sender && typeof sender.frameId === 'number' ? sender.frameId : 0;
      const ownerInstanceId = message.frameInstanceId || '';
      if (tabId >= 0) {
        activeHoverFrameMap.set(tabId, { frameId, frameInstanceId: ownerInstanceId });
        browser.tabs
          .sendMessage(tabId, {
            type: 'CLEAR_HOVER_UI',
            ownerFrameId: frameId,
            ownerInstanceId,
          })
          .catch(() => {});
      }
      return Promise.resolve({ ok: true });
    }

    case 'CANCEL_BRIDGE_JOB': {
      const jobId = message.jobId || '';
      releaseActiveJobLockByJobId(jobId);
      releaseInFlightDownloadByJobId(jobId);
      cleanupExtensionOverridesForJob(jobId);
      // 1. Cancel active yt-dlp poller + kill child process on Bridge
      const poller = activeBridgePollers.get(jobId);
      if (poller && typeof poller.cancel === 'function') {
        poller.cancel();
        upsertManagedJob(jobId, { state: 'error', error: 'Đã hủy tải xuống' });
        return Promise.resolve({ ok: true, cancelled: true });
      }
      // 2. Cancel active Browser Remux / In-Page HLS / In-Page Range job
      const entry = activeBrowserRemuxJobs.get(jobId);
      if (entry) {
        try { entry.controller.abort(); } catch (_) {}
        if (entry.isInPageHls && entry.hlsJobId) {
          releaseActiveJobLockByJobId(entry.hlsJobId);
          const hJob = activeInPageHlsJobs.get(entry.hlsJobId);
          if (hJob) {
            hJob.cancelled = true;
            if (hJob.watchdog) hJob.watchdog.stop();
            activeInPageHlsJobs.delete(entry.hlsJobId);
          }
          if (typeof entry.tabId === 'number' && entry.tabId >= 0) {
            browser.tabs
              .sendMessage(
                entry.tabId,
                { type: 'CANCEL_INPAGE_HLS_FETCH', hlsJobId: entry.hlsJobId },
                typeof entry.frameId === 'number' ? { frameId: entry.frameId } : undefined
              )
              .catch(() => {});
          }
          activeBrowserRemuxJobs.delete(entry.hlsJobId);
        }
        if (entry.isInPageRange && entry.fetchJobId) {
          const rJob = activeInPageRangeJobs.get(entry.fetchJobId);
          if (rJob) {
            rJob.cancelled = true;
            if (rJob.watchdog) rJob.watchdog.stop();
            unregisterInPageVideoFetchOverride(rJob.urlKey);
            activeInPageRangeJobs.delete(entry.fetchJobId);
          }
          if (typeof entry.tabId === 'number' && entry.tabId >= 0) {
            browser.tabs
              .sendMessage(
                entry.tabId,
                { type: 'CANCEL_INPAGE_RANGE_FETCH', fetchJobId: entry.fetchJobId },
                typeof entry.frameId === 'number' ? { frameId: entry.frameId } : undefined
              )
              .catch(() => {});
          }
          activeBrowserRemuxJobs.delete(entry.fetchJobId);
        }
        if (entry.bridgeJobId) {
          releaseActiveJobLockByJobId(entry.bridgeJobId);
          cancelBridgeRemuxJob(entry.bridgeJobId);
          activeBrowserRemuxJobs.delete(entry.bridgeJobId);
        }
        activeBrowserRemuxJobs.delete(jobId);
        upsertManagedJob(jobId, { state: 'error', error: 'Đã hủy tải xuống' });
        return Promise.resolve({ ok: true, cancelled: true });
      }
      // Fallback: still attempt cancelling on Bridge in case jobId was a yt-dlp job
      if (jobId) {
        cancelBridgeDownloadJob(jobId);
        cancelBridgeRemuxJob(jobId);
        upsertManagedJob(jobId, { state: 'error', error: 'Đã hủy tải xuống' });
      }
      return Promise.resolve({ ok: false });
    }

    case 'SPA_ROUTE_CHANGED': {
      const tabId = sender && sender.tab ? sender.tab.id : -1;
      if (tabId >= 0) {
        tabSpaEpochMap.set(tabId, Number(message.spaEpochTs) || Date.now());
      }
      return Promise.resolve({ ok: true });
    }

    case 'CONTENT_STREAM_DETECTED': {
      const tabId = sender && sender.tab ? sender.tab.id : -1;
      const frameId = sender && typeof sender.frameId === 'number' ? sender.frameId : 0;
      if (message.url && (isBlockedFacebookStaticUrl(message.url) || isFbcdnUrl(message.url))) {
        return Promise.resolve({ ok: false, ignored: true });
      }
      if (tabId >= 0 && message.url && /^https?:/i.test(message.url)) {
        let tabMap = tabMediaMap.get(tabId);
        if (!tabMap) {
          tabMap = new Map();
          tabMediaMap.set(tabId, tabMap);
        }
        const urlKey = normalizeUrlKey(message.url);
        const isDash = Boolean(message.isDash);
        const isHls = !isDash;
        const confirmed = Boolean(message.confirmedManifest);
        const frameOrigin = message.frameOrigin || safeOriginFromUrl(message.pageUrl || '') || '';
        const isSameOriginWithFrame = Boolean(frameOrigin && safeOriginFromUrl(message.url) === frameOrigin);
        // STRICT v2.4.1: ONLY true when BOTH same-origin with capturing frame AND frame has active Service Worker!
        const isSwHls = Boolean(isHls && message.isInPageServiceWorkerHls && isSameOriginWithFrame);
        const nowTs = Number(message.capturedAt) || Date.now();

        const existing = tabMap.get(urlKey);
        const shouldStore =
          !existing ||
          (confirmed && !existing.confirmedManifest) ||
          (isSwHls && !existing.isInPageServiceWorkerHls) ||
          (isSwHls && nowTs > (existing.capturedAt || existing.timestamp || 0) + 1000);

        if (shouldStore) {
          // Prune stray single .ts/.m4s segments once a confirmed HLS playlist (index.m3u8) is captured
          if (confirmed && isHls) {
            for (const [k, v] of tabMap.entries()) {
              if (v && (v.isSegment || isMediaSegmentUrl(v.url || '', v.mimeType || ''))) {
                tabMap.delete(k);
              }
            }
          }
          const item = {
            url: message.url,
            mediaType: 'VID',
            format: isDash ? 'DASH' : 'HLS',
            ext: isDash ? 'mpd' : 'm3u8',
            mimeType: isDash ? 'application/dash+xml' : 'application/vnd.apple.mpegurl',
            size: (existing && existing.size) || null,
            isHls,
            isDashManifest: isDash,
            confirmedManifest: Boolean(confirmed || (existing && existing.confirmedManifest)),
            isInPageServiceWorkerHls: Boolean(isSwHls || (existing && existing.isInPageServiceWorkerHls)),
            frameId,
            frameOrigin,
            isHeuristicStream: !confirmed,
            isSegment: false,
            isYouTube: false,
            requestReferer: message.pageUrl || (sender && sender.tab ? sender.tab.url : ''),
            source: isSwHls ? 'SW-HLS' : (confirmed ? 'HLS-HOOK' : 'PERF'),
            timestamp: nowTs,
            capturedAt: nowTs,
          };
          tabMap.set(urlKey, item);
          storeFrameScopedMedia(tabId, frameId, urlKey, item);
          persistTabMedia(tabId);
          updateBadge(tabId, tabMap.size);

          browser.tabs
            .sendMessage(tabId, {
              type: 'NETWORK_MEDIA_CAPTURED',
              item,
            })
            .catch(() => {});
        }
      }
      return Promise.resolve({ ok: true });
    }

    case 'YOUTUBE_EMBED_INFO': {
      const tabId = sender && sender.tab ? sender.tab.id : -1;
      if (tabId >= 0 && message.videoId) {
        const prev = tabYouTubeMap.get(tabId);
        const switchedVideo = prev && prev.videoId && prev.videoId !== message.videoId;

        const info = {
          videoId: message.videoId,
          watchUrl: `https://www.youtube.com/watch?v=${message.videoId}`,
          title: message.title || (prev && !switchedVideo ? prev.title : '') || '',
          isSabrProtected: Boolean((!switchedVideo && prev && prev.isSabrProtected) || message.isSabrProtected),
          hasCipherOnly: Boolean(message.hasCipherOnly),
        };
        tabYouTubeMap.set(tabId, info);

        let tabMap = tabMediaMap.get(tabId);
        if (!tabMap) {
          tabMap = new Map();
          tabMediaMap.set(tabId, tabMap);
        }

        // On YouTube SPA navigation to a new videoId, clear stale YouTube streams from previous video
        if (switchedVideo) {
          for (const [k, item] of tabMap.entries()) {
            if (item && item.isYouTube) {
              tabMap.delete(k);
            }
          }
        }

        let changed = switchedVideo;

        // Register any direct unencrypted formats extracted from ytInitialPlayerResponse
        if (Array.isArray(message.directFormats) && message.directFormats.length > 0) {
          for (const fmt of message.directFormats) {
            if (!fmt || !fmt.url || fmt.url.startsWith('blob:')) continue;
            const key = normalizeUrlKey(fmt.url);
            if (!tabMap.has(key)) {
              tabMap.set(key, {
                ...fmt,
                youtubeVideoId: info.videoId,
                youtubeWatchUrl: info.watchUrl,
                isYouTube: true,
                isSabrProtected: false,
                source: 'YT-DIRECT',
                timestamp: Date.now(),
              });
              changed = true;
            }
          }
        }

        // Backfill videoId/watchUrl onto already-captured YouTube streams on this tab
        for (const item of tabMap.values()) {
          if (item.isYouTube && !item.youtubeVideoId) {
            item.youtubeVideoId = info.videoId;
            item.youtubeWatchUrl = info.watchUrl;
            changed = true;
          }
        }

        if (changed) {
          persistTabMedia(tabId);
          updateBadge(tabId, tabMap.size);
        }
      }
      return Promise.resolve({ ok: true });
    }

    case 'GET_TAB_MEDIA': {
      const targetTabId = typeof message.tabId === 'number'
        ? message.tabId
        : (sender && sender.tab ? sender.tab.id : -1);
      if (targetTabId < 0) return Promise.resolve({ ok: true, items: [], youtubeInfo: null });
      const callerFrameId =
        sender && sender.tab && typeof sender.frameId === 'number' && !message.allFrames
          ? sender.frameId
          : null;
      return loadTabMedia(targetTabId).then((map) => {
        if (typeof callerFrameId === 'number') {
          const frameItems = getFrameScopedMediaList(targetTabId, callerFrameId);
          if (frameItems.length > 0) {
            return {
              ok: true,
              items: frameItems,
              frameId: callerFrameId,
              youtubeInfo: tabYouTubeMap.get(targetTabId) || null,
            };
          }
        }
        return {
          ok: true,
          items: Array.from(map.values()),
          youtubeInfo: tabYouTubeMap.get(targetTabId) || null,
        };
      });
    }

    case 'CLEAR_TAB_MEDIA': {
      const targetTabId = typeof message.tabId === 'number'
        ? message.tabId
        : (sender && sender.tab ? sender.tab.id : -1);
      if (targetTabId >= 0) {
        tabMediaMap.delete(targetTabId);
        clearFrameScopedMediaForTab(targetTabId);
        persistTabMedia(targetTabId);
        updateBadge(targetTabId, 0);
      }
      return Promise.resolve({ ok: true });
    }

    case 'DOWNLOAD_MEDIA': {
      return handleDownloadMedia(message, sender);
    }

    case 'DOWNLOAD_BLOB_BUFFER': {
      return handleDownloadBlobBuffer(message, sender);
    }

    case 'DOWNLOAD_BATCH': {
      const items = Array.isArray(message.items) ? message.items : [];
      return (async () => {
        let succeeded = 0;
        let failed = 0;
        for (let i = 0; i < items.length; i++) {
          const item = items[i];
          const res = await handleDownloadMedia(
            {
              ...item,
              pageUrl: message.pageUrl || item.pageUrl,
              origin: message.origin || item.origin,
              pageTitle: message.pageTitle || item.pageTitle,
              incognito: message.incognito,
              tabId: message.tabId,
              batchIndex: i,
            },
            sender
          );
          if (res && res.ok) succeeded++;
          else failed++;
          if (i < items.length - 1) {
            await new Promise((r) => setTimeout(r, 150));
          }
        }
        return { ok: true, succeeded, failed, total: items.length };
      })();
    }

    default:
      return undefined;
  }
});

// ---------------------------------------------------------------------------
// Persistent High-Speed IPC Stream Port (v3.0.0: content.js <-> background.js)
// Replaces per-segment runtime.sendMessage with sliding-window streaming!
// ---------------------------------------------------------------------------

if (browser.runtime && browser.runtime.onConnect && typeof browser.runtime.onConnect.addListener === 'function') {
  browser.runtime.onConnect.addListener((port) => {
    if (!port || port.name !== 'sh-stream-port') return;
    let disconnected = false;
    const safeReply = (msg) => {
      if (disconnected) return;
      try {
        port.postMessage(msg);
      } catch (_) {}
    };

    port.onDisconnect.addListener(() => {
      disconnected = true;
    });

    port.onMessage.addListener(async (msg) => {
      if (!msg || typeof msg.type !== 'string') return;
      const sender = port.sender || null;

      try {
        if (msg.type === 'INPAGE_HLS_SEG') {
          const ack = await handleInPageHlsSegment(msg);
          safeReply({
            type: 'PORT_HLS_ACK',
            hlsJobId: msg.hlsJobId || '',
            seq: msg.seq,
            ok: Boolean(ack && ack.ok),
            aborted: Boolean(ack && ack.aborted),
            error: (ack && ack.error) || '',
          });
        } else if (msg.type === 'INPAGE_HLS_PROGRESS') {
          handleInPageHlsProgress(msg);
        } else if (msg.type === 'INPAGE_HLS_DONE') {
          await handleInPageHlsDone(msg);
        } else if (msg.type === 'INPAGE_RANGE_CHUNK') {
          const ack = await handleInPageRangeChunk(msg);
          safeReply({
            type: 'PORT_RANGE_ACK',
            fetchJobId: msg.fetchJobId || '',
            seq: msg.seq,
            ok: Boolean(ack && ack.ok),
            aborted: Boolean(ack && ack.aborted),
            error: (ack && ack.error) || '',
          });
        } else if (msg.type === 'INPAGE_RANGE_DONE') {
          await handleInPageRangeDone(msg);
        } else if (msg.type === 'MSE_CAPTURE_CHUNK') {
          await handleMseCaptureChunk(msg, sender);
        }
      } catch (err) {
        if (msg.type === 'INPAGE_HLS_SEG') {
          safeReply({
            type: 'PORT_HLS_ACK',
            hlsJobId: msg.hlsJobId || '',
            seq: msg.seq,
            ok: false,
            aborted: false,
            error: (err && err.message) || 'Port segment error',
          });
        } else if (msg.type === 'INPAGE_RANGE_CHUNK') {
          safeReply({
            type: 'PORT_RANGE_ACK',
            fetchJobId: msg.fetchJobId || '',
            seq: msg.seq,
            ok: false,
            aborted: false,
            error: (err && err.message) || 'Port range chunk error',
          });
        }
      }
    });
  });
}
