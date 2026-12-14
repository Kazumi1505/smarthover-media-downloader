/**
 * SmartHover Media Downloader — Popup Dashboard Controller (Firefox MV3)
 */

'use strict';

let activeTab = null;
let activeYouTubeInfo = null;
let bridgeHealth = { online: false, hasYtDlp: false, hasFfmpeg: false };
let activePopupBridgeJob = null;
let popupLiveCapture = { active: false, mbText: '0.0 MB', merging: false };
let allMediaItems = [];
let currentFilter = 'ALL';
let currentView = 'media'; // 'media' | 'downloads' | 'settings'
let managedJobsState = { active: [], recent: [] };
let downloadsPollTimer = null;
let logsPanelOpen = false;
let lastBridgeLogText = '';
let isBulkDownloading = false;
let currentSettings = {
  hoverEnabled: true,
  minDimension: 48,
  speedProfile: 'balanced',
  hlsConcurrency: 16,
  ytDlpFragments: 8,
  multiPartEnabled: true,
  multiPartConnections: 6,
  rateLimit: '',
  useAria2c: false,
  defaultQuality: 'best',
  filenameTemplate: 'domain_title_time',
  customSubfolder: '',
  bridgeUrl: 'http://127.0.0.1:17890',
  pillPosition: 'top-right',
  pillOpacity: 0.65,
  showHighlightBox: true,
  showToasts: true,
  hotkeyEnabled: true,
  hotkeyCombo: 'Alt+D',
  disabledDomains: [],
};
let defaultSettingsSnapshot = { ...currentSettings };

const els = {
  pageHost: document.getElementById('pageHost'),
  bridgeStatus: document.getElementById('bridgeStatus'),
  bridgeLabel: document.getElementById('bridgeLabel'),
  hoverToggle: document.getElementById('hoverToggle'),
  rescanBtn: document.getElementById('rescanBtn'),
  viewMediaBtn: document.getElementById('viewMediaBtn'),
  viewDownloadsBtn: document.getElementById('viewDownloadsBtn'),
  viewSettingsBtn: document.getElementById('viewSettingsBtn'),
  countActiveJobs: document.getElementById('countActiveJobs'),
  mediaFilterTabs: document.getElementById('mediaFilterTabs'),
  mediaFooter: document.getElementById('mediaFooter'),
  downloadsView: document.getElementById('downloadsView'),
  settingsView: document.getElementById('settingsView'),
  downloadsSummary: document.getElementById('downloadsSummary'),
  downloadsList: document.getElementById('downloadsList'),
  updateYtDlpBtn: document.getElementById('updateYtDlpBtn'),
  toggleLogsBtn: document.getElementById('toggleLogsBtn'),
  copyLogsBtn: document.getElementById('copyLogsBtn'),
  clearHistoryBtn: document.getElementById('clearHistoryBtn'),
  refreshLogsBtn: document.getElementById('refreshLogsBtn'),
  bridgeLogPanel: document.getElementById('bridgeLogPanel'),
  bridgeLogPre: document.getElementById('bridgeLogPre'),
  // Settings controls
  speedProfileHint: document.getElementById('speedProfileHint'),
  speedPresetBtns: Array.from(document.querySelectorAll('.preset-btn')),
  setHlsConcurrency: document.getElementById('setHlsConcurrency'),
  setYtDlpFragments: document.getElementById('setYtDlpFragments'),
  setMultiPartEnabled: document.getElementById('setMultiPartEnabled'),
  setMultiPartConns: document.getElementById('setMultiPartConns'),
  setRateLimit: document.getElementById('setRateLimit'),
  setUseAria2c: document.getElementById('setUseAria2c'),
  aria2cStatusDesc: document.getElementById('aria2cStatusDesc'),
  setDefaultQuality: document.getElementById('setDefaultQuality'),
  setFilenameTemplate: document.getElementById('setFilenameTemplate'),
  setCustomSubfolder: document.getElementById('setCustomSubfolder'),
  setPillPosition: document.getElementById('setPillPosition'),
  setPillOpacity: document.getElementById('setPillOpacity'),
  setMinDimension: document.getElementById('setMinDimension'),
  setShowHighlightBox: document.getElementById('setShowHighlightBox'),
  setShowToasts: document.getElementById('setShowToasts'),
  setHotkeyEnabled: document.getElementById('setHotkeyEnabled'),
  setHotkeyCombo: document.getElementById('setHotkeyCombo'),
  toggleCurrentSiteBtn: document.getElementById('toggleCurrentSiteBtn'),
  addDomainInput: document.getElementById('addDomainInput'),
  addDomainBtn: document.getElementById('addDomainBtn'),
  disabledDomainsList: document.getElementById('disabledDomainsList'),
  setBridgeUrl: document.getElementById('setBridgeUrl'),
  testBridgeBtn: document.getElementById('testBridgeBtn'),
  exportSettingsBtn: document.getElementById('exportSettingsBtn'),
  importSettingsBtn: document.getElementById('importSettingsBtn'),
  importSettingsFile: document.getElementById('importSettingsFile'),
  resetSettingsBtn: document.getElementById('resetSettingsBtn'),
  tabButtons: Array.from(document.querySelectorAll('.tab-btn')),
  countAll: document.getElementById('countAll'),
  countImg: document.getElementById('countImg'),
  countVid: document.getElementById('countVid'),
  countAud: document.getElementById('countAud'),
  noticeBanner: document.getElementById('noticeBanner'),
  mediaList: document.getElementById('mediaList'),
  statusSummary: document.getElementById('statusSummary'),
  fastRecBtn: document.getElementById('fastRecBtn'),
  fastRecLabel: document.getElementById('fastRecLabel'),
  liveRecBtn: document.getElementById('liveRecBtn'),
  liveRecLabel: document.getElementById('liveRecLabel'),
  clearBtn: document.getElementById('clearBtn'),
  downloadAllBtn: document.getElementById('downloadAllBtn'),
  downloadAllLabel: document.getElementById('downloadAllLabel'),
};

const SVG_NS = 'http://www.w3.org/2000/svg';

const ICON_DEFS = {
  download: [
    ['path', { d: 'M12 3v12' }],
    ['path', { d: 'm7 10 5 5 5-5' }],
    ['path', { d: 'M5 20h14' }],
  ],
  copy: [
    ['rect', { x: '9', y: '9', width: '13', height: '13', rx: '2' }],
    ['path', { d: 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1' }],
  ],
  check: [
    ['path', { d: 'M20 6 9 17l-5-5' }],
  ],
  error: [
    ['path', { d: 'M18 6 6 18' }],
    ['path', { d: 'm6 6 12 12' }],
  ],
};

const ICON_DOWNLOAD = 'download';
const ICON_COPY = 'copy';
const ICON_CHECK = 'check';
const ICON_ERROR = 'error';

// ---------------------------------------------------------------------------
// Helpers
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

function safeOriginFromUrl(rawUrl) {
  if (!rawUrl || !/^https?:/i.test(rawUrl)) return '';
  try {
    return new URL(rawUrl).origin;
  } catch (_) {
    return '';
  }
}

function isHlsItem(item) {
  if (!item) return false;
  if (item.isHls) return true;
  if ((item.format || '').toUpperCase() === 'HLS' || (item.ext || '').toLowerCase() === 'm3u8') return true;
  return Boolean(item.url && /\.m3u8(?:$|[?#&])/i.test(item.url));
}

function isDashManifestItem(item) {
  if (!item) return false;
  if (item.isDashManifest) return true;
  if ((item.format || '').toUpperCase() === 'DASH' || (item.ext || '').toLowerCase() === 'mpd') return true;
  return Boolean(item.url && /\.mpd(?:$|[?#&])/i.test(item.url));
}

function extractYouTubeIdFromUrl(rawUrl) {
  if (!rawUrl) return '';
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase();
    if (!host.includes('youtube.com') && !host.includes('youtube-nocookie.com') && !host.includes('youtu.be')) {
      return '';
    }
    const v = u.searchParams.get('v');
    if (v && /^[A-Za-z0-9_-]{11}$/.test(v)) return v;
    const m = u.pathname.match(/\/(?:embed|shorts|live|v)\/([A-Za-z0-9_-]{11})/);
    if (m) return m[1];
    if (host === 'youtu.be') {
      const sm = u.pathname.match(/^\/([A-Za-z0-9_-]{11})/);
      if (sm) return sm[1];
    }
  } catch (_) {
    // ignore
  }
  return '';
}

function buildYtDlpCommand(videoId) {
  return `yt-dlp -f "bv*+ba/b" --merge-output-format mp4 "https://www.youtube.com/watch?v=${videoId}"`;
}

async function refreshBridgeHealth(forceRefresh = false) {
  try {
    const res = await browser.runtime.sendMessage({ type: 'CHECK_BRIDGE_HEALTH', forceRefresh });
    bridgeHealth = res || { online: false, hasYtDlp: false, hasFfmpeg: false };
  } catch (_) {
    bridgeHealth = { online: false, hasYtDlp: false, hasFfmpeg: false };
  }
  renderBridgeBadge();
  updateAria2cStatusText();
  return bridgeHealth;
}

function updateAria2cStatusText() {
  if (!els.aria2cStatusDesc) return;
  if (!bridgeHealth.online) {
    els.aria2cStatusDesc.textContent = 'Bridge đang tắt — bật Bridge để kiểm tra aria2c';
  } else if (bridgeHealth.hasAria2c) {
    els.aria2cStatusDesc.textContent = '✓ Đã phát hiện aria2c trong PATH (sẵn sàng tăng tốc)';
  } else {
    els.aria2cStatusDesc.textContent = 'Chưa cài aria2c (yt-dlp vẫn tự tăng tốc đa mảnh)';
  }
}

function renderBridgeBadge() {
  if (!els.bridgeStatus || !els.bridgeLabel) return;
  const verTag = bridgeHealth.version ? ` v${bridgeHealth.version}` : '';
  if (bridgeHealth.online && bridgeHealth.hasYtDlp) {
    els.bridgeStatus.className = 'bridge-pill online';
    els.bridgeLabel.textContent = `Bridge${verTag}: Online`;
    const ffText = bridgeHealth.hasFfmpeg ? 'ffmpeg: OK' : 'thiếu ffmpeg';
    els.bridgeStatus.title = `Local Companion Bridge${verTag} đang chạy (yt-dlp ${bridgeHealth.ytDlpVersion || 'OK'}, ${ffText}) — bấm để kiểm tra lại`;
  } else if (bridgeHealth.online && !bridgeHealth.hasYtDlp) {
    els.bridgeStatus.className = 'bridge-pill warn';
    els.bridgeLabel.textContent = 'Bridge: Thiếu yt-dlp';
    els.bridgeStatus.title = 'Bridge đang chạy tại 127.0.0.1:17890 nhưng chưa tìm thấy yt-dlp trong PATH';
  } else {
    els.bridgeStatus.className = 'bridge-pill offline';
    els.bridgeLabel.textContent = 'Bridge: Offline';
    els.bridgeStatus.title = 'Chưa bật Local Bridge — chạy companion/install-autostart.bat để tải YouTube/HLS 1 click';
  }
}

// ---------------------------------------------------------------------------
// Downloads Manager & Bridge Logs (v3.0.0)
// ---------------------------------------------------------------------------

function getTierBadgeClass(tier) {
  const t = String(tier || '').toUpperCase();
  if (t.includes('T1')) return 'tier-t1';
  if (t.includes('T2')) return 'tier-t2';
  if (t.includes('T3')) return 'tier-t3';
  if (t.includes('REC')) return 'tier-rec';
  return '';
}

function createJobCard(job) {
  const card = document.createElement('div');
  card.className = `job-card state-${job.state || 'downloading'}`;

  const top = document.createElement('div');
  top.className = 'job-card-top';

  const titleEl = document.createElement('div');
  titleEl.className = 'job-title';
  titleEl.textContent = job.filename || job.title || shortenUrl(job.targetUrl, false);
  titleEl.title = job.filename || job.targetUrl || job.title || '';

  const tierEl = document.createElement('span');
  tierEl.className = `tier-badge ${getTierBadgeClass(job.tier)}`;
  tierEl.textContent = job.tier || 'T2 BG';

  top.appendChild(titleEl);
  top.appendChild(tierEl);
  card.appendChild(top);

  const track = document.createElement('div');
  track.className = 'job-progress-track';
  const fill = document.createElement('div');
  const pct = job.state === 'done' ? 100 : Math.min(100, Math.max(0, Math.round(job.percent || 0)));
  fill.className = `job-progress-fill ${job.state || ''}`;
  fill.style.width = `${job.state === 'error' ? Math.max(8, pct) : pct}%`;
  track.appendChild(fill);
  card.appendChild(track);

  const bottom = document.createElement('div');
  bottom.className = 'job-card-bottom';

  const meta = document.createElement('div');
  meta.className =
    job.state === 'error'
      ? 'job-status-meta error-text'
      : job.state === 'done'
        ? 'job-status-meta done-text'
        : 'job-status-meta';

  if (job.state === 'done') {
    const dirTag = job.downloadsDir || 'Downloads';
    meta.textContent = `✓ ${job.filename || 'Hoàn tất'} • ${dirTag}`;
    meta.title = job.filePath || `${dirTag}/${job.filename || ''}`;
  } else if (job.state === 'error') {
    const codeTag = job.errorCode && !(job.error || '').includes(job.errorCode) ? `[${job.errorCode}] ` : '';
    meta.textContent = `✕ ${codeTag}${job.error || 'Tải thất bại'}`;
    meta.title = `${codeTag}${job.error || 'Tải thất bại'}`;
  } else if (job.state === 'rescuing') {
    meta.textContent = `${job.statusText || `Cứu ${job.rescueCount || 1} mảnh...`}${job.speedText ? ` • ${job.speedText}` : ''}`;
  } else if (job.state === 'merging') {
    meta.textContent = 'Ghép MP4 bằng FFmpeg...';
  } else if (job.state === 'switching') {
    meta.textContent = 'Đang khởi tạo luồng...';
  } else {
    meta.textContent = `${pct}%${job.speedText ? ` • ${job.speedText}` : ''}`;
  }

  const actions = document.createElement('div');
  actions.className = 'job-card-actions';

  const isRunning =
    job.state === 'downloading' ||
    job.state === 'switching' ||
    job.state === 'rescuing' ||
    job.state === 'merging';

  if (isRunning) {
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'mini-chip-btn danger';
    cancelBtn.textContent = 'Hủy';
    cancelBtn.addEventListener('click', async () => {
      cancelBtn.disabled = true;
      await browser.runtime.sendMessage({ type: 'CANCEL_BRIDGE_JOB', jobId: job.jobId });
      await refreshManagedJobs();
    });
    actions.appendChild(cancelBtn);
  } else if (job.state === 'done') {
    const openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.className = 'mini-chip-btn';
    openBtn.textContent = 'Mở thư mục';
    openBtn.title = job.filePath ? `Mở và chọn ${job.filePath}` : 'Mở thư mục Downloads';
    openBtn.addEventListener('click', async () => {
      openBtn.disabled = true;
      const res = await browser.runtime.sendMessage({
        type: 'OPEN_BRIDGE_FOLDER',
        filePath: job.filePath || '',
        filename: job.filename || '',
        downloadId: typeof job.downloadId === 'number' ? job.downloadId : undefined,
      });
      if (!res || !res.ok) {
        showNotice((res && res.error) || 'Không thể mở thư mục (kiểm tra Local Bridge).', 'error');
      }
      openBtn.disabled = false;
    });
    actions.appendChild(openBtn);
  } else if (job.state === 'error' && (job.canRetry || job.targetUrl)) {
    const retryBtn = document.createElement('button');
    retryBtn.type = 'button';
    retryBtn.className = 'mini-chip-btn';
    retryBtn.textContent = 'Thử lại';
    retryBtn.addEventListener('click', async () => {
      retryBtn.disabled = true;
      retryBtn.textContent = '...';
      const res = await browser.runtime.sendMessage({
        type: 'RETRY_MANAGED_JOB',
        jobId: job.jobId,
        targetUrl: job.targetUrl,
        title: job.title,
        tabId: job.tabId >= 0 ? job.tabId : (activeTab ? activeTab.id : -1),
      });
      if (!res || !res.ok) {
        showNotice((res && res.error) || 'Không thể thử lại tác vụ này.', 'error');
      }
      await refreshManagedJobs();
    });
    actions.appendChild(retryBtn);
  }

  bottom.appendChild(meta);
  bottom.appendChild(actions);
  card.appendChild(bottom);

  return card;
}

function renderDownloadsView() {
  const active = Array.isArray(managedJobsState.active) ? managedJobsState.active : [];
  const recent = Array.isArray(managedJobsState.recent) ? managedJobsState.recent : [];

  if (els.countActiveJobs) {
    els.countActiveJobs.textContent = String(active.length);
    els.countActiveJobs.classList.toggle('hidden', active.length === 0);
  }
  if (els.downloadsSummary) {
    els.downloadsSummary.textContent = `Đang tải ${active.length} • Lịch sử ${recent.length}`;
  }
  if (!els.downloadsList) return;

  els.downloadsList.textContent = '';

  if (active.length === 0 && recent.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    const icon = document.createElement('div');
    icon.className = 'empty-icon';
    icon.textContent = '📥';
    const title = document.createElement('p');
    title.className = 'empty-title';
    title.textContent = 'Chưa có tiến trình tải nào';
    const desc = document.createElement('p');
    desc.className = 'empty-desc';
    desc.textContent = 'Các video đang tải và 15 lịch sử tải gần nhất sẽ hiển thị trực tiếp tại đây.';
    empty.appendChild(icon);
    empty.appendChild(title);
    empty.appendChild(desc);
    els.downloadsList.appendChild(empty);
    return;
  }

  const frag = document.createDocumentFragment();
  if (active.length > 0) {
    const lbl = document.createElement('div');
    lbl.className = 'job-section-label';
    lbl.textContent = `Đang chạy (${active.length})`;
    frag.appendChild(lbl);
    for (const j of active) frag.appendChild(createJobCard(j));
  }
  if (recent.length > 0) {
    const lbl = document.createElement('div');
    lbl.className = 'job-section-label';
    lbl.textContent = `Lịch sử gần đây (${recent.length})`;
    frag.appendChild(lbl);
    for (const j of recent) frag.appendChild(createJobCard(j));
  }
  els.downloadsList.appendChild(frag);
}

async function refreshManagedJobs() {
  try {
    const res = await browser.runtime.sendMessage({ type: 'GET_MANAGED_JOBS' });
    if (res && res.ok) {
      managedJobsState = {
        active: Array.isArray(res.active) ? res.active : [],
        recent: Array.isArray(res.recent) ? res.recent : [],
      };
      renderDownloadsView();
    }
  } catch (_) {}
}

async function fetchBridgeLogs() {
  if (els.bridgeLogPre) els.bridgeLogPre.textContent = 'Đang tải companion/bridge.log...';
  try {
    const res = await browser.runtime.sendMessage({ type: 'GET_BRIDGE_LOGS', lines: 40 });
    if (res && res.ok) {
      lastBridgeLogText = res.text || '(Log trống)';
      if (els.bridgeLogPre) els.bridgeLogPre.textContent = lastBridgeLogText;
      return lastBridgeLogText;
    }
    const errText = (res && res.error) || 'Không thể đọc log Bridge (Bridge có thể đang tắt).';
    lastBridgeLogText = errText;
    if (els.bridgeLogPre) els.bridgeLogPre.textContent = errText;
    return errText;
  } catch (err) {
    const errText = `Lỗi đọc log Bridge: ${(err && err.message) || 'Unknown'}`;
    lastBridgeLogText = errText;
    if (els.bridgeLogPre) els.bridgeLogPre.textContent = errText;
    return errText;
  }
}

function setPopupView(viewName) {
  currentView = viewName === 'downloads' ? 'downloads' : viewName === 'settings' ? 'settings' : 'media';
  const isMedia = currentView === 'media';
  const isDownloads = currentView === 'downloads';
  const isSettings = currentView === 'settings';

  if (els.viewMediaBtn) {
    els.viewMediaBtn.classList.toggle('active', isMedia);
    els.viewMediaBtn.setAttribute('aria-selected', String(isMedia));
  }
  if (els.viewDownloadsBtn) {
    els.viewDownloadsBtn.classList.toggle('active', isDownloads);
    els.viewDownloadsBtn.setAttribute('aria-selected', String(isDownloads));
  }
  if (els.viewSettingsBtn) {
    els.viewSettingsBtn.classList.toggle('active', isSettings);
    els.viewSettingsBtn.setAttribute('aria-selected', String(isSettings));
  }
  if (els.mediaFilterTabs) els.mediaFilterTabs.classList.toggle('hidden', !isMedia);
  if (els.mediaList) els.mediaList.classList.toggle('hidden', !isMedia);
  if (els.mediaFooter) els.mediaFooter.classList.toggle('hidden', !isMedia);
  if (els.downloadsView) els.downloadsView.classList.toggle('hidden', !isDownloads);
  if (els.settingsView) els.settingsView.classList.toggle('hidden', !isSettings);

  if (downloadsPollTimer) {
    clearInterval(downloadsPollTimer);
    downloadsPollTimer = null;
  }

  if (isDownloads) {
    refreshManagedJobs();
    downloadsPollTimer = setInterval(() => {
      if (currentView === 'downloads') refreshManagedJobs();
    }, 1200);
  } else if (isSettings) {
    renderSettingsUI();
  }
}

// ---------------------------------------------------------------------------
// Settings Management (v1.1.0)
// ---------------------------------------------------------------------------

function getActiveTabHostname() {
  if (!activeTab || !activeTab.url || !/^https?:/i.test(activeTab.url)) return '';
  try {
    return new URL(activeTab.url).hostname.toLowerCase();
  } catch (_) {
    return '';
  }
}

async function loadSettingsFromBackground() {
  try {
    const res = await browser.runtime.sendMessage({ type: 'GET_SETTINGS' });
    if (res && res.ok && res.settings) {
      currentSettings = { ...currentSettings, ...res.settings };
      if (res.defaults) defaultSettingsSnapshot = { ...res.defaults };
    }
  } catch (_) {
    try {
      const stored = await browser.storage.local.get(Object.keys(currentSettings));
      currentSettings = { ...currentSettings, ...stored };
    } catch (_) {}
  }
  if (els.hoverToggle) els.hoverToggle.checked = currentSettings.hoverEnabled !== false;
  renderSettingsUI();
}

async function saveSettingsPatch(patch, feedbackText = '') {
  currentSettings = { ...currentSettings, ...patch };
  try {
    const res = await browser.runtime.sendMessage({ type: 'SAVE_SETTINGS', settings: currentSettings });
    if (res && res.ok && res.settings) {
      currentSettings = { ...res.settings };
    } else {
      await browser.storage.local.set(currentSettings);
    }
    if (els.hoverToggle) els.hoverToggle.checked = currentSettings.hoverEnabled !== false;
    renderSettingsUI();
    if (feedbackText) showNotice(feedbackText, 'success');
  } catch (err) {
    showNotice(`Không thể lưu cài đặt: ${(err && err.message) || 'Unknown'}`, 'error');
  }
}

function renderSettingsUI() {
  if (!els.settingsView) return;
  const profile = currentSettings.speedProfile || 'balanced';
  for (const btn of els.speedPresetBtns) {
    btn.classList.toggle('active', btn.dataset.profile === profile);
  }
  if (els.speedProfileHint) {
    els.speedProfileHint.textContent = profile === 'turbo' ? 'Turbo ⚡' : profile === 'safe' ? 'An toàn' : 'Cân bằng';
    els.speedProfileHint.className = `settings-badge ${profile === 'turbo' ? 'turbo' : profile === 'safe' ? 'safe' : ''}`;
  }
  if (els.setHlsConcurrency) {
    const targetHls = String(currentSettings.hlsConcurrency || 16);
    const hasOpt = Array.from(els.setHlsConcurrency.options).some((o) => o.value === targetHls);
    els.setHlsConcurrency.value = hasOpt ? targetHls : '16';
  }
  if (els.setYtDlpFragments) els.setYtDlpFragments.value = String(currentSettings.ytDlpFragments || 8);
  if (els.setMultiPartEnabled) els.setMultiPartEnabled.checked = currentSettings.multiPartEnabled !== false;
  if (els.setMultiPartConns) {
    els.setMultiPartConns.value = String(currentSettings.multiPartConnections || 6);
    els.setMultiPartConns.disabled = currentSettings.multiPartEnabled === false;
  }
  if (els.setRateLimit) els.setRateLimit.value = currentSettings.rateLimit || '';
  if (els.setUseAria2c) els.setUseAria2c.checked = Boolean(currentSettings.useAria2c);
  updateAria2cStatusText();

  if (els.setDefaultQuality) els.setDefaultQuality.value = currentSettings.defaultQuality || 'best';
  if (els.setFilenameTemplate) els.setFilenameTemplate.value = currentSettings.filenameTemplate || 'domain_title_time';
  if (els.setCustomSubfolder && document.activeElement !== els.setCustomSubfolder) {
    els.setCustomSubfolder.value = currentSettings.customSubfolder || '';
  }

  if (els.setPillPosition) els.setPillPosition.value = currentSettings.pillPosition || 'top-right';
  if (els.setPillOpacity) els.setPillOpacity.value = String(currentSettings.pillOpacity ?? 0.65);
  if (els.setMinDimension) els.setMinDimension.value = String(currentSettings.minDimension || 48);
  if (els.setShowHighlightBox) els.setShowHighlightBox.checked = currentSettings.showHighlightBox !== false;
  if (els.setShowToasts) els.setShowToasts.checked = currentSettings.showToasts !== false;
  if (els.setHotkeyEnabled) els.setHotkeyEnabled.checked = currentSettings.hotkeyEnabled !== false;
  if (els.setHotkeyCombo) {
    els.setHotkeyCombo.value = currentSettings.hotkeyCombo || 'Alt+D';
    els.setHotkeyCombo.disabled = currentSettings.hotkeyEnabled === false;
  }
  if (els.setBridgeUrl && document.activeElement !== els.setBridgeUrl) {
    els.setBridgeUrl.value = currentSettings.bridgeUrl || 'http://127.0.0.1:17890';
  }

  const host = getActiveTabHostname();
  const disabledList = Array.isArray(currentSettings.disabledDomains) ? currentSettings.disabledDomains : [];
  const isCurrentDisabled = Boolean(host && disabledList.includes(host));
  if (els.toggleCurrentSiteBtn) {
    if (!host) {
      els.toggleCurrentSiteBtn.disabled = true;
      els.toggleCurrentSiteBtn.textContent = 'Trang hệ thống';
    } else {
      els.toggleCurrentSiteBtn.disabled = false;
      els.toggleCurrentSiteBtn.textContent = isCurrentDisabled ? `Bật lại trên ${host}` : `Tắt trên ${host}`;
      els.toggleCurrentSiteBtn.classList.toggle('danger', !isCurrentDisabled);
    }
  }

  if (els.disabledDomainsList) {
    els.disabledDomainsList.textContent = '';
    if (disabledList.length === 0) {
      const empty = document.createElement('span');
      empty.className = 'domain-empty';
      empty.textContent = 'Chưa có tên miền nào bị loại trừ.';
      els.disabledDomainsList.appendChild(empty);
    } else {
      for (const dom of disabledList) {
        const chip = document.createElement('span');
        chip.className = 'domain-chip';
        const lbl = document.createElement('span');
        lbl.textContent = dom;
        const rm = document.createElement('button');
        rm.type = 'button';
        rm.textContent = '×';
        rm.title = `Bỏ loại trừ ${dom}`;
        rm.addEventListener('click', () => {
          const nextList = disabledList.filter((d) => d !== dom);
          saveSettingsPatch({ disabledDomains: nextList }, `Đã bật lại SmartHover trên ${dom}`);
        });
        chip.appendChild(lbl);
        chip.appendChild(rm);
        els.disabledDomainsList.appendChild(chip);
      }
    }
  }
}

function wireSettingsEvents() {
  const SPEED_PRESETS = {
    safe: { speedProfile: 'safe', hlsConcurrency: 8, ytDlpFragments: 6, multiPartConnections: 4 },
    balanced: { speedProfile: 'balanced', hlsConcurrency: 16, ytDlpFragments: 8, multiPartConnections: 6 },
    turbo: { speedProfile: 'turbo', hlsConcurrency: 24, ytDlpFragments: 16, multiPartConnections: 8 },
  };

  for (const btn of els.speedPresetBtns) {
    btn.addEventListener('click', () => {
      const prof = btn.dataset.profile || 'balanced';
      const preset = SPEED_PRESETS[prof] || SPEED_PRESETS.balanced;
      saveSettingsPatch(preset, `Đã chọn chế độ tốc độ: ${btn.textContent.trim()}`);
    });
  }

  if (els.setHlsConcurrency) {
    els.setHlsConcurrency.addEventListener('change', () => {
      saveSettingsPatch({ hlsConcurrency: parseInt(els.setHlsConcurrency.value, 10) || 16 });
    });
  }
  if (els.setYtDlpFragments) {
    els.setYtDlpFragments.addEventListener('change', () => {
      saveSettingsPatch({ ytDlpFragments: parseInt(els.setYtDlpFragments.value, 10) || 8 });
    });
  }
  if (els.setMultiPartEnabled) {
    els.setMultiPartEnabled.addEventListener('change', () => {
      saveSettingsPatch({ multiPartEnabled: els.setMultiPartEnabled.checked });
    });
  }
  if (els.setMultiPartConns) {
    els.setMultiPartConns.addEventListener('change', () => {
      saveSettingsPatch({ multiPartConnections: parseInt(els.setMultiPartConns.value, 10) || 6 });
    });
  }
  if (els.setRateLimit) {
    els.setRateLimit.addEventListener('change', () => {
      saveSettingsPatch({ rateLimit: els.setRateLimit.value });
    });
  }
  if (els.setUseAria2c) {
    els.setUseAria2c.addEventListener('change', () => {
      saveSettingsPatch({ useAria2c: els.setUseAria2c.checked });
    });
  }
  if (els.setDefaultQuality) {
    els.setDefaultQuality.addEventListener('change', () => {
      saveSettingsPatch({ defaultQuality: els.setDefaultQuality.value });
      render();
    });
  }
  if (els.setFilenameTemplate) {
    els.setFilenameTemplate.addEventListener('change', () => {
      saveSettingsPatch({ filenameTemplate: els.setFilenameTemplate.value });
    });
  }
  if (els.setCustomSubfolder) {
    els.setCustomSubfolder.addEventListener('change', () => {
      saveSettingsPatch({ customSubfolder: els.setCustomSubfolder.value.trim() }, 'Đã cập nhật thư mục lưu tệp.');
    });
  }
  if (els.setPillPosition) {
    els.setPillPosition.addEventListener('change', () => {
      saveSettingsPatch({ pillPosition: els.setPillPosition.value });
    });
  }
  if (els.setPillOpacity) {
    els.setPillOpacity.addEventListener('change', () => {
      saveSettingsPatch({ pillOpacity: parseFloat(els.setPillOpacity.value) || 0.65 });
    });
  }
  if (els.setMinDimension) {
    els.setMinDimension.addEventListener('change', () => {
      saveSettingsPatch({ minDimension: parseInt(els.setMinDimension.value, 10) || 48 });
    });
  }
  if (els.setShowHighlightBox) {
    els.setShowHighlightBox.addEventListener('change', () => {
      saveSettingsPatch({ showHighlightBox: els.setShowHighlightBox.checked });
    });
  }
  if (els.setShowToasts) {
    els.setShowToasts.addEventListener('change', () => {
      saveSettingsPatch({ showToasts: els.setShowToasts.checked });
    });
  }
  if (els.setHotkeyEnabled) {
    els.setHotkeyEnabled.addEventListener('change', () => {
      saveSettingsPatch({ hotkeyEnabled: els.setHotkeyEnabled.checked });
    });
  }
  if (els.setHotkeyCombo) {
    els.setHotkeyCombo.addEventListener('change', () => {
      saveSettingsPatch({ hotkeyCombo: els.setHotkeyCombo.value });
    });
  }

  if (els.toggleCurrentSiteBtn) {
    els.toggleCurrentSiteBtn.addEventListener('click', () => {
      const host = getActiveTabHostname();
      if (!host) return;
      const list = Array.isArray(currentSettings.disabledDomains) ? [...currentSettings.disabledDomains] : [];
      const idx = list.indexOf(host);
      if (idx >= 0) {
        list.splice(idx, 1);
        saveSettingsPatch({ disabledDomains: list }, `Đã bật lại SmartHover trên ${host}`);
      } else {
        list.push(host);
        saveSettingsPatch({ disabledDomains: list }, `Đã tắt SmartHover Hover trên ${host}`);
      }
    });
  }

  const addManualDomain = () => {
    if (!els.addDomainInput) return;
    const raw = els.addDomainInput.value.trim();
    if (!raw) return;
    const parts = raw.split(/[,\s]+/).map((s) => s.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '')).filter(Boolean);
    if (parts.length === 0) return;
    const list = Array.isArray(currentSettings.disabledDomains) ? [...currentSettings.disabledDomains] : [];
    for (const p of parts) {
      if (!list.includes(p)) list.push(p);
    }
    els.addDomainInput.value = '';
    saveSettingsPatch({ disabledDomains: list }, `Đã thêm ${parts.join(', ')} vào danh sách loại trừ.`);
  };
  if (els.addDomainBtn) els.addDomainBtn.addEventListener('click', addManualDomain);
  if (els.addDomainInput) {
    els.addDomainInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        addManualDomain();
      }
    });
  }

  if (els.testBridgeBtn) {
    els.testBridgeBtn.addEventListener('click', async () => {
      const rawUrl = els.setBridgeUrl ? els.setBridgeUrl.value.trim() : 'http://127.0.0.1:17890';
      els.testBridgeBtn.disabled = true;
      els.testBridgeBtn.textContent = '...';
      await saveSettingsPatch({ bridgeUrl: rawUrl });
      const h = await refreshBridgeHealth(true);
      if (h && h.online) {
        showNotice(`Kết nối Bridge v${h.version || '1.1.0'} thành công (${h.hasYtDlp ? 'yt-dlp OK' : 'thiếu yt-dlp'}, ${h.hasFfmpeg ? 'FFmpeg OK' : 'thiếu FFmpeg'})`, 'success');
      } else {
        showNotice(`Không kết nối được Bridge tại ${currentSettings.bridgeUrl} (${(h && h.reason) || 'offline'})`, 'error');
      }
      els.testBridgeBtn.disabled = false;
      els.testBridgeBtn.textContent = 'Kiểm tra';
    });
  }

  if (els.exportSettingsBtn) {
    els.exportSettingsBtn.addEventListener('click', () => {
      try {
        const blob = new Blob([JSON.stringify(currentSettings, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = 'smarthover-settings.json';
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 3000);
        showNotice('Đã xuất cấu hình ra tệp smarthover-settings.json', 'success');
      } catch (err) {
        showNotice('Không thể xuất cấu hình JSON.', 'error');
      }
    });
  }

  if (els.importSettingsBtn && els.importSettingsFile) {
    els.importSettingsBtn.addEventListener('click', () => els.importSettingsFile.click());
    els.importSettingsFile.addEventListener('change', async () => {
      const file = els.importSettingsFile.files && els.importSettingsFile.files[0];
      els.importSettingsFile.value = '';
      if (!file) return;
      try {
        const text = await file.text();
        const parsed = JSON.parse(text);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('Định dạng JSON không hợp lệ.');
        }
        await saveSettingsPatch(parsed, 'Đã nhập cài đặt thành công!');
      } catch (err) {
        showNotice(`Lỗi nhập JSON: ${(err && err.message) || 'Tệp không hợp lệ'}`, 'error');
      }
    });
  }

  if (els.resetSettingsBtn) {
    els.resetSettingsBtn.addEventListener('click', async () => {
      await saveSettingsPatch({ ...defaultSettingsSnapshot }, 'Đã khôi phục toàn bộ cài đặt về mặc định.');
      await refreshBridgeHealth(true);
    });
  }
}

function formatBytes(bytes) {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function setSvgIcon(container, iconName) {
  container.textContent = '';
  const shapes = ICON_DEFS[iconName];
  if (!shapes) return;
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('width', '14');
  svg.setAttribute('height', '14');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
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
  container.appendChild(svg);
}

function showNotice(text, type = 'warn') {
  els.noticeBanner.textContent = text;
  els.noticeBanner.className = `notice ${type === 'error' ? 'error' : type === 'success' ? 'success' : ''}`;
}

function hideNotice() {
  els.noticeBanner.className = 'notice hidden';
  els.noticeBanner.textContent = '';
}

function shortenUrl(rawUrl, isCanvas) {
  if (isCanvas) return 'Canvas (xuất trực tiếp PNG)';
  if (!rawUrl) return 'Không rõ nguồn';
  if (rawUrl.startsWith('data:')) return `Data URI (${rawUrl.slice(5, 28)}...)`;
  if (rawUrl.startsWith('blob:')) return `Blob Stream (${rawUrl.slice(5, 42)}...)`;
  try {
    const u = new URL(rawUrl);
    const tail = u.pathname.split('/').filter(Boolean).pop() || u.hostname;
    return `${u.hostname}/${tail}`;
  } catch (_) {
    return rawUrl.slice(0, 60);
  }
}

// ---------------------------------------------------------------------------
// Data Loading & Merging (DOM + Network Sniffer)
// ---------------------------------------------------------------------------

function mergeMediaSources(domItems, netItems) {
  const mergedMap = new Map();
  const canvasItems = [];

  // 1. Add network sniffed items first (accurate MIME + file size)
  for (const item of netItems) {
    if (!item || !item.url) continue;
    const key = normalizeUrlKey(item.url);
    mergedMap.set(key, {
      ...item,
      source: 'NET',
    });
  }

  // 2. Merge DOM items (adds natural/video dimensions, posters, canvas)
  for (const item of domItems) {
    if (!item) continue;
    if (item.isCanvas) {
      canvasItems.push(item);
      continue;
    }
    if (!item.url) continue;
    const key = normalizeUrlKey(item.url);
    const existing = mergedMap.get(key);
    if (existing) {
      mergedMap.set(key, {
        ...existing,
        ...item,
        size: existing.size || item.size || null,
        mimeType: existing.mimeType || item.mimeType || '',
        format: existing.format || item.format,
        ext: existing.ext || item.ext,
        isHls: Boolean(existing.isHls || item.isHls),
        requestReferer: existing.requestReferer || item.streamReferer || '',
        source: 'DOM+NET',
      });
    } else {
      mergedMap.set(key, item);
    }
  }

  // Sort: Videos (HLS & direct MP4 first) -> Audio -> Images
  const typeWeight = { VID: 3, AUD: 2, IMG: 1 };
  const combined = [...Array.from(mergedMap.values()), ...canvasItems];
  combined.sort((a, b) => {
    const tw = (typeWeight[b.mediaType] || 0) - (typeWeight[a.mediaType] || 0);
    if (tw !== 0) return tw;
    const hlsDiff = (isHlsItem(b) ? 1 : 0) - (isHlsItem(a) ? 1 : 0);
    if (hlsDiff !== 0) return hlsDiff;
    const sizeDiff = (b.size || 0) - (a.size || 0);
    if (sizeDiff !== 0) return sizeDiff;
    const areaA = (a.width || 0) * (a.height || 0);
    const areaB = (b.width || 0) * (b.height || 0);
    return areaB - areaA;
  });

  return combined;
}

async function scanActiveTab() {
  els.rescanBtn.classList.add('spinning');
  hideNotice();

  try {
    const tabs = await browser.tabs.query({ active: true, currentWindow: true });
    activeTab = tabs[0] || null;

    if (!activeTab) {
      els.pageHost.textContent = 'Không tìm thấy tab hoạt động';
      allMediaItems = [];
      render();
      return;
    }

    try {
      const u = new URL(activeTab.url || '');
      els.pageHost.textContent = u.hostname || activeTab.url;
    } catch (_) {
      els.pageHost.textContent = activeTab.title || 'Tab hiện tại';
    }

    // 1. Scan DOM first so YouTube pages push fresh ytInitialPlayerResponse formats into background.js
    let domItems = [];
    let domRestricted = false;
    let domYtId = '';
    let domYtTitle = '';
    try {
      const domResp = await browser.tabs.sendMessage(
        activeTab.id,
        { type: 'SCAN_DOM_MEDIA' },
        { frameId: 0 }
      );
      if (domResp && domResp.ok && Array.isArray(domResp.items)) {
        domItems = domResp.items;
        domYtId = domResp.youtubeVideoId || '';
        domYtTitle = domResp.youtubeTitle || '';
      }
    } catch (_) {
      domRestricted = true;
    }

    // 2. Fetch network-sniffed & YT-DIRECT media from background.js
    let netItems = [];
    activeYouTubeInfo = null;
    try {
      const netResp = await browser.runtime.sendMessage({
        type: 'GET_TAB_MEDIA',
        tabId: activeTab.id,
      });
      if (netResp && netResp.ok && Array.isArray(netResp.items)) {
        netItems = netResp.items;
        activeYouTubeInfo = netResp.youtubeInfo || null;
      }
    } catch (err) {
      console.warn('[SmartHover Popup] GET_TAB_MEDIA failed:', err);
    }

    // Fallback: extract videoId directly from activeTab URL if on YouTube
    const tabYtId = domYtId || extractYouTubeIdFromUrl(activeTab.url || '');
    if (tabYtId && (!activeYouTubeInfo || !activeYouTubeInfo.videoId)) {
      activeYouTubeInfo = {
        ...(activeYouTubeInfo || {}),
        videoId: tabYtId,
        watchUrl: `https://www.youtube.com/watch?v=${tabYtId}`,
        title: domYtTitle || (activeTab.title || '').replace(/\s*-\s*YouTube$/i, '').trim(),
      };
    }

    if (domRestricted && netItems.length === 0) {
      const isInternal = /^(about:|moz-extension:|chrome:|resource:|view-source:)/i.test(activeTab.url || '');
      if (isInternal) {
        showNotice('Trang hệ thống Firefox không cho phép tiện ích quét DOM.');
      } else {
        showNotice('Hãy tải lại trang (F5) nếu bạn vừa mới cài đặt tiện ích để kích hoạt bộ quét DOM.');
      }
    }

    allMediaItems = mergeMediaSources(domItems, netItems);
    render();
  } finally {
    setTimeout(() => els.rescanBtn.classList.remove('spinning'), 250);
  }
}

// ---------------------------------------------------------------------------
// Download & Copy Logic
// ---------------------------------------------------------------------------

async function triggerYouTubeBridgeDownload(videoId, quality = 'best') {
  if (!activeTab || !videoId) return { ok: false, error: 'Không có Video ID.' };

  const res = await browser.runtime.sendMessage({
    type: 'DOWNLOAD_YOUTUBE_BRIDGE',
    videoId,
    watchUrl: `https://www.youtube.com/watch?v=${videoId}`,
    quality,
    referer: activeTab.url || '',
    tabId: activeTab.id,
  });

  if (res && res.ok && res.viaBridge) {
    activePopupBridgeJob = {
      jobId: res.jobId,
      videoId,
      state: 'downloading',
      percent: 0,
      filename: '',
      error: '',
    };
    showNotice('Đang tải YouTube qua Local Bridge (0%)...', 'warn');
    render();
    return res;
  }

  if (res && res.bridgeOffline) {
    const cmd = res.ytDlpCommand || buildYtDlpCommand(videoId);
    try {
      await navigator.clipboard.writeText(cmd);
    } catch (_) {
      // Ignore clipboard error
    }
    showNotice(res.error || 'Chưa bật Local Bridge (đã copy lệnh yt-dlp) — chạy companion/start-bridge', 'warn');
    await refreshBridgeHealth();
    return res;
  }

  showNotice((res && res.error) || 'Không thể tải YouTube qua Local Bridge.', 'error');
  return res;
}

async function downloadSingleItem(item, batchIndex) {
  if (!activeTab) return { ok: false, error: 'Không có tab hoạt động.' };

  // Never send YouTube / googlevideo streams to browser.downloads.download — route via Local Bridge!
  if (item.isYouTube && item.mediaType !== 'IMG') {
    const ytId = item.youtubeVideoId || (activeYouTubeInfo && activeYouTubeInfo.videoId) || '';
    if (ytId) {
      return await triggerYouTubeBridgeDownload(ytId, item.mediaType === 'AUD' ? 'audio' : 'best');
    }
  }

  // TikTok videos -> route via TikTok No-Watermark Bridge + MP4 fallback!
  if (item.isTikTok && item.mediaType !== 'IMG') {
    return await browser.runtime.sendMessage({
      type: 'DOWNLOAD_TIKTOK_BRIDGE',
      tiktokPostUrl: item.tiktokPostUrl || '',
      videoId: item.tiktokVideoId || '',
      fallbackMp4Url: item.directVideoUrl || (item.url && /^https?:/i.test(item.url) && !item.url.startsWith('blob:') ? item.url : ''),
      pageUrl: activeTab.url || '',
      pageTitle: item.tiktokTitle || activeTab.title || '',
      userAgent: navigator.userAgent || '',
      cookieStoreId: activeTab.cookieStoreId,
      tabId: activeTab.id,
      quality: 'best',
    });
  }

  // Facebook videos (DOM or fbcdn.net DASH stream) -> route via Facebook Bridge (yt-dlp + dual-track FFmpeg mux fallback)!
  if ((item.isFacebook || item.isFacebookStream) && item.mediaType !== 'IMG') {
    const fbAudioCandidate = allMediaItems.find(
      (i) => i && (i.fbTrack === 'audio' || (i.isFacebookStream && i.mediaType === 'AUD')) && i.url
    );
    return await browser.runtime.sendMessage({
      type: 'DOWNLOAD_FACEBOOK_BRIDGE',
      fbPostUrl: item.fbPostUrl || '',
      fbVideoId: item.fbVideoId || '',
      fbHdUrl: item.fbHdUrl || '',
      fbSdUrl: item.fbSdUrl || '',
      fallbackVideoUrl:
        item.fallbackVideoUrl ||
        item.directVideoUrl ||
        (item.fbTrack !== 'audio' && item.url && /^https?:/i.test(item.url) && !item.url.startsWith('blob:') ? item.url : ''),
      fallbackAudioUrl:
        item.fallbackAudioUrl ||
        (fbAudioCandidate ? fbAudioCandidate.url : ''),
      pageUrl: activeTab.url || '',
      pageTitle: item.fbTitle || activeTab.title || '',
      userAgent: navigator.userAgent || '',
      cookieStoreId: activeTab.cookieStoreId,
      tabId: activeTab.id,
      quality: item.mediaType === 'AUD' ? 'audio' : 'best',
    });
  }

  // Route <canvas> and blob: URLs through content.js so it resolves network stream or extracts ArrayBuffer safely for Firefox
  if (item.isCanvas || (item.url && item.url.startsWith('blob:'))) {
    try {
      return await browser.tabs.sendMessage(
        activeTab.id,
        {
          type: 'DOWNLOAD_DOM_ITEM',
          item,
        },
        { frameId: 0 }
      );
    } catch (err) {
      return { ok: false, error: 'Không thể giao tiếp với trang để đọc blob/canvas.' };
    }
  }

  const hls = isHlsItem(item);
  const dash = isDashManifestItem(item);
  if ((hls || dash) && !isBulkDownloading) {
    showNotice(
      bridgeHealth.online && bridgeHealth.hasYtDlp
        ? 'Đang gửi luồng HLS/DASH sang Local Bridge (yt-dlp)...'
        : 'Đang tải và ghép các phân đoạn HLS (.m3u8)... vui lòng chờ trong giây lát.'
    );
  }

  const res = await browser.runtime.sendMessage({
    type: 'DOWNLOAD_MEDIA',
    url: item.url,
    mediaType: item.mediaType,
    format: item.format,
    ext: item.ext,
    mimeType: item.mimeType,
    qualityLabel: item.qualityLabel || '',
    isHls: hls,
    isInPageServiceWorkerHls: Boolean(item.isInPageServiceWorkerHls),
    isDashManifest: dash,
    streamReferer: item.requestReferer || item.streamReferer || '',
    pageUrl: activeTab.url || '',
    origin: safeOriginFromUrl(activeTab.url || ''),
    pageTitle: activeTab.title || '',
    incognito: activeTab.incognito,
    cookieStoreId: activeTab.cookieStoreId,
    tabId: activeTab.id,
    batchIndex,
  });

  if (res && res.bridgeOffline && res.ytDlpCommand) {
    try {
      await navigator.clipboard.writeText(res.ytDlpCommand);
    } catch (_) {}
  }

  return res;
}

async function handleDownloadAll() {
  const filtered = getFilteredItems().filter((i) => !i.isSabrProtected && !(i.isYouTube && i.mediaType !== 'IMG'));
  if (filtered.length === 0 || isBulkDownloading) return;

  isBulkDownloading = true;
  els.downloadAllBtn.disabled = true;
  hideNotice();

  let succeeded = 0;
  let failed = 0;

  try {
    for (let i = 0; i < filtered.length; i++) {
      els.downloadAllLabel.textContent = `Đang tải ${i + 1}/${filtered.length}...`;
      const res = await downloadSingleItem(filtered[i], i);
      if (res && res.ok) succeeded++;
      else failed++;

      if (i < filtered.length - 1) {
        await new Promise((r) => setTimeout(r, 160));
      }
    }

    if (failed === 0) {
      showNotice(`Đã gửi tải thành công ${succeeded} tệp!`, 'success');
    } else {
      showNotice(`Hoàn tất: ${succeeded} thành công, ${failed} lỗi.`, failed === filtered.length ? 'error' : 'warn');
    }
  } finally {
    isBulkDownloading = false;
    els.downloadAllLabel.textContent = 'Tải tất cả';
    els.downloadAllBtn.disabled = getFilteredItems().length === 0;
  }
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function getFilteredItems() {
  if (currentFilter === 'ALL') return allMediaItems;
  return allMediaItems.filter((item) => item.mediaType === currentFilter);
}

function updateCounts() {
  const counts = { ALL: allMediaItems.length, IMG: 0, VID: 0, AUD: 0 };
  for (const item of allMediaItems) {
    if (counts[item.mediaType] !== undefined) {
      counts[item.mediaType]++;
    }
  }
  els.countAll.textContent = String(counts.ALL);
  els.countImg.textContent = String(counts.IMG);
  els.countVid.textContent = String(counts.VID);
  els.countAud.textContent = String(counts.AUD);
}

function createThumbElement(item) {
  const box = document.createElement('div');
  box.className = 'thumb-box';

  const makeFallback = (emoji) => {
    box.textContent = '';
    const span = document.createElement('span');
    span.className = 'thumb-placeholder';
    span.textContent = emoji;
    box.appendChild(span);
  };

  if (item.mediaType === 'IMG') {
    const src = item.isCanvas ? item.previewDataUrl : item.url;
    if (src) {
      const img = document.createElement('img');
      img.src = src;
      img.alt = item.format || 'IMG';
      img.loading = 'lazy';
      img.referrerPolicy = 'no-referrer';
      img.addEventListener('error', () => makeFallback('🖼️'));
      box.appendChild(img);
    } else {
      makeFallback('🖼️');
    }
  } else if (item.mediaType === 'VID') {
    const ytId = item.youtubeVideoId || (activeYouTubeInfo && item.isYouTube ? activeYouTubeInfo.videoId : '');
    if (ytId) {
      const img = document.createElement('img');
      img.src = `https://i.ytimg.com/vi/${ytId}/hqdefault.jpg`;
      img.alt = 'YouTube thumbnail';
      img.addEventListener('error', () => makeFallback('🎬'));
      box.appendChild(img);
    } else if (item.poster) {
      const img = document.createElement('img');
      img.src = item.poster;
      img.alt = 'Video poster';
      img.addEventListener('error', () => makeFallback('🎬'));
      box.appendChild(img);
    } else if (item.url && /^https?:/i.test(item.url) && !isHlsItem(item) && !isDashManifestItem(item) && !item.isYouTube) {
      const vid = document.createElement('video');
      vid.src = item.url;
      vid.muted = true;
      vid.preload = 'metadata';
      vid.addEventListener('error', () => makeFallback('🎬'));
      box.appendChild(vid);
    } else {
      makeFallback('🎬');
    }
    const tag = document.createElement('span');
    tag.className = 'thumb-overlay-tag';
    tag.textContent = item.qualityLabel || item.duration || (isDashManifestItem(item) ? 'DASH' : isHlsItem(item) ? 'HLS' : 'VID');
    box.appendChild(tag);
  } else {
    makeFallback('🎵');
    if (item.duration) {
      const tag = document.createElement('span');
      tag.className = 'thumb-overlay-tag';
      tag.textContent = item.duration;
      box.appendChild(tag);
    }
  }

  return box;
}

function createMediaCard(item) {
  const card = document.createElement('article');
  card.className = 'media-card';

  // Thumbnail
  card.appendChild(createThumbElement(item));

  // Info column
  const info = document.createElement('div');
  info.className = 'media-info';

  const metaRow = document.createElement('div');
  metaRow.className = 'media-meta-row';

  const fmtBadge = document.createElement('span');
  const badgeClass = item.mediaType === 'VID' ? 'badge-vid' : item.mediaType === 'AUD' ? 'badge-aud' : 'badge-img';
  fmtBadge.className = `badge ${badgeClass}`;
  fmtBadge.textContent = item.qualityLabel && item.mediaType === 'VID'
    ? `${item.qualityLabel} ${item.format || ''}`.trim()
    : (item.format || item.mediaType);
  metaRow.appendChild(fmtBadge);

  const details = [];
  if (item.isSabrProtected) {
    details.push('SABR/DASH (dùng yt-dlp)');
  } else if (item.isYouTube) {
    details.push(item.isMuxed ? 'Muxed (Hình+Tiếng)' : (item.mediaType === 'AUD' ? 'DASH Audio' : 'DASH Video'));
  } else if (item.width > 0 && item.height > 0) {
    details.push(`${item.width}×${item.height}`);
  }
  if (item.size) {
    details.push(formatBytes(item.size));
  }
  if (details.length > 0) {
    const detailSpan = document.createElement('span');
    detailSpan.className = 'meta-detail';
    detailSpan.textContent = details.join(' • ');
    metaRow.appendChild(detailSpan);
  }

  if (item.source) {
    const srcBadge = document.createElement('span');
    srcBadge.className = 'badge badge-src';
    srcBadge.textContent = item.source;
    metaRow.appendChild(srcBadge);
  }

  const copyTargetUrl = item.youtubeWatchUrl || (item.isYouTube && activeYouTubeInfo ? activeYouTubeInfo.watchUrl : '') || item.url;

  const urlText = document.createElement('div');
  urlText.className = 'media-url';
  urlText.textContent = item.youtubeWatchUrl
    ? item.youtubeWatchUrl
    : shortenUrl(item.url, item.isCanvas);
  urlText.title = copyTargetUrl || 'Canvas element';

  info.appendChild(metaRow);
  info.appendChild(urlText);
  card.appendChild(info);

  // Actions column
  const actions = document.createElement('div');
  actions.className = 'media-actions';

  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'card-btn';
  copyBtn.title = item.isCanvas
    ? 'Canvas không có URL trực tiếp'
    : (item.youtubeWatchUrl || (item.isYouTube && activeYouTubeInfo) ? 'Sao chép link YouTube sạch' : 'Sao chép URL');
  copyBtn.disabled = Boolean(item.isCanvas || !copyTargetUrl);
  setSvgIcon(copyBtn, ICON_COPY);

  copyBtn.addEventListener('click', async () => {
    if (!copyTargetUrl) return;
    try {
      await navigator.clipboard.writeText(copyTargetUrl);
      copyBtn.classList.add('success');
      setSvgIcon(copyBtn, ICON_CHECK);
      setTimeout(() => {
        copyBtn.classList.remove('success');
        setSvgIcon(copyBtn, ICON_COPY);
      }, 1400);
    } catch (_) {
      showNotice('Không thể sao chép vào clipboard.', 'error');
    }
  });

  const dlBtn = document.createElement('button');
  dlBtn.type = 'button';
  dlBtn.className = 'card-btn dl-btn';
  dlBtn.title = 'Tải xuống ngay';
  setSvgIcon(dlBtn, ICON_DOWNLOAD);

  dlBtn.addEventListener('click', async () => {
    dlBtn.disabled = true;
    try {
      const res = await downloadSingleItem(item);
      if (res && res.ok) {
        dlBtn.classList.add('success');
        setSvgIcon(dlBtn, ICON_CHECK);
        if (isHlsItem(item) && !res.viaBridge) {
          showNotice(`Đã ghép và tải xuống: ${res.filename || 'video HLS'}`, 'success');
        }
      } else {
        dlBtn.classList.add('error');
        setSvgIcon(dlBtn, ICON_ERROR);
        showNotice((res && res.error) || 'Tải xuống thất bại.', 'error');
      }
    } catch (err) {
      dlBtn.classList.add('error');
      setSvgIcon(dlBtn, ICON_ERROR);
      showNotice(err.message || 'Lỗi tải xuống.', 'error');
    } finally {
      setTimeout(() => {
        dlBtn.disabled = false;
        dlBtn.classList.remove('success', 'error');
        setSvgIcon(dlBtn, ICON_DOWNLOAD);
      }, 1500);
    }
  });

  actions.appendChild(copyBtn);

  // Add 1-click "M3U8" Analyzer Tool button on HLS cards (cat-catch m3u8.html style!)
  if (isHlsItem(item) && item.url && /^https?:/i.test(item.url)) {
    const m3u8Btn = document.createElement('button');
    m3u8Btn.type = 'button';
    m3u8Btn.className = 'card-btn';
    m3u8Btn.style.cssText = 'width:auto;padding:0 7px;font-size:10.5px;font-weight:700;';
    m3u8Btn.textContent = 'M3U8';
    m3u8Btn.title = 'Mở công cụ phân tích & cắt khoảng M3U8 (kiểu Cat-Catch)';
    m3u8Btn.addEventListener('click', () => {
      const qs = new URLSearchParams({
        url: item.url,
        tabId: activeTab ? String(activeTab.id) : '-1',
        title: (activeTab && activeTab.title) || '',
        referer: item.requestReferer || (activeTab && activeTab.url) || '',
      });
      browser.tabs.create({ url: browser.runtime.getURL(`m3u8.html?${qs.toString()}`) });
    });
    actions.appendChild(m3u8Btn);
  }

  actions.appendChild(dlBtn);
  card.appendChild(actions);

  return card;
}

function createYouTubeQuickBar() {
  const ytVideos = allMediaItems.filter((i) => i.isYouTube && i.mediaType === 'VID');
  const ytAudios = allMediaItems.filter((i) => i.isYouTube && i.mediaType === 'AUD');

  const videoId = (activeYouTubeInfo && activeYouTubeInfo.videoId) ||
    (ytVideos[0] && ytVideos[0].youtubeVideoId) ||
    (ytAudios[0] && ytAudios[0].youtubeVideoId) ||
    (allMediaItems.find((i) => i.youtubeVideoId) || {}).youtubeVideoId || '';

  const watchUrl = videoId ? `https://www.youtube.com/watch?v=${videoId}` : '';
  if (!videoId) return null;

  const isRunningThisVideo =
    activePopupBridgeJob &&
    activePopupBridgeJob.videoId === videoId &&
    (activePopupBridgeJob.state === 'downloading' || activePopupBridgeJob.state === 'merging');

  const bar = document.createElement('div');
  bar.className = 'yt-bar';

  const info = document.createElement('div');
  info.className = 'yt-bar-info';

  const title = document.createElement('div');
  title.className = 'yt-bar-title';
  title.textContent = (activeYouTubeInfo && activeYouTubeInfo.title) || `YouTube (${videoId})`;

  const sub = document.createElement('div');
  sub.className = 'yt-bar-sub';
  if (isRunningThisVideo) {
    sub.textContent = activePopupBridgeJob.state === 'merging'
      ? 'Local Bridge đang ghép hình + tiếng MP4...'
      : `Local Bridge đang tải: ${Math.round(activePopupBridgeJob.percent || 0)}%`;
  } else if (bridgeHealth.online && bridgeHealth.hasYtDlp) {
    sub.textContent = 'Local Bridge sẵn sàng — bấm 1 nút để tải MP4 1080p/Best có đầy đủ âm thanh';
  } else {
    sub.textContent = 'Chưa bật Local Bridge — bấm tải sẽ tự copy lệnh yt-dlp (chạy companion/start-bridge)';
  }

  info.appendChild(title);
  info.appendChild(sub);
  bar.appendChild(info);

  const actions = document.createElement('div');
  actions.className = 'yt-bar-actions';

  const vidBtn = document.createElement('button');
  vidBtn.type = 'button';
  vidBtn.className = 'yt-chip-btn';
  vidBtn.dataset.ytMainBtn = videoId;
  const defQ = currentSettings.defaultQuality && currentSettings.defaultQuality !== 'audio'
    ? currentSettings.defaultQuality
    : 'best';
  const qLabel = defQ === 'best' ? 'Best' : `${defQ}p`;
  vidBtn.disabled = Boolean(isRunningThisVideo);
  vidBtn.textContent = isRunningThisVideo
    ? (activePopupBridgeJob.state === 'merging' ? 'Ghép...' : `${Math.round(activePopupBridgeJob.percent || 0)}%`)
    : `⬇ Tải MP4 (${qLabel})`;
  vidBtn.title = `Tải video YouTube chất lượng ${qLabel} (có tiếng) qua Local Bridge`;
  vidBtn.addEventListener('click', async () => {
    vidBtn.disabled = true;
    await triggerYouTubeBridgeDownload(videoId, defQ);
    if (!activePopupBridgeJob) {
      vidBtn.disabled = false;
    }
  });
  actions.appendChild(vidBtn);

  const audBtn = document.createElement('button');
  audBtn.type = 'button';
  audBtn.className = 'yt-chip-btn aud';
  audBtn.disabled = Boolean(isRunningThisVideo);
  audBtn.textContent = '🎵 MP3';
  audBtn.title = 'Tải riêng âm thanh MP3 qua Local Bridge';
  audBtn.addEventListener('click', async () => {
    audBtn.disabled = true;
    await triggerYouTubeBridgeDownload(videoId, 'audio');
    if (!activePopupBridgeJob) {
      audBtn.disabled = false;
    }
  });
  actions.appendChild(audBtn);

  const ytdlpBtn = document.createElement('button');
  ytdlpBtn.type = 'button';
  ytdlpBtn.className = 'yt-chip-btn ytdlp';
  ytdlpBtn.textContent = '>_ yt-dlp';
  ytdlpBtn.title = buildYtDlpCommand(videoId);
  ytdlpBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(buildYtDlpCommand(videoId));
      ytdlpBtn.classList.add('success');
      ytdlpBtn.textContent = '✓ Đã copy';
      showNotice('Đã copy lệnh yt-dlp (tải 1080p/Best có tiếng) vào clipboard!', 'success');
      setTimeout(() => {
        ytdlpBtn.classList.remove('success');
        ytdlpBtn.textContent = '>_ yt-dlp';
      }, 1800);
    } catch (_) {
      showNotice('Không thể copy lệnh yt-dlp vào clipboard.', 'error');
    }
  });
  actions.appendChild(ytdlpBtn);

  const linkBtn = document.createElement('button');
  linkBtn.type = 'button';
  linkBtn.className = 'yt-chip-btn';
  linkBtn.textContent = 'Copy YT';
  linkBtn.title = `Copy ${watchUrl}`;
  linkBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(watchUrl);
      linkBtn.classList.add('success');
      linkBtn.textContent = '✓';
      setTimeout(() => {
        linkBtn.classList.remove('success');
        linkBtn.textContent = 'Copy YT';
      }, 1500);
    } catch (_) {
      showNotice('Không thể copy link YouTube.', 'error');
    }
  });
  actions.appendChild(linkBtn);

  bar.appendChild(actions);
  return bar;
}

function render() {
  updateCounts();
  const filtered = getFilteredItems();

  els.mediaList.textContent = '';

  const ytQuickBar = createYouTubeQuickBar();
  if (ytQuickBar) {
    els.mediaList.appendChild(ytQuickBar);
  }

  if (filtered.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';

    const icon = document.createElement('div');
    icon.className = 'empty-icon';
    icon.textContent = currentFilter === 'VID' ? '🎬' : currentFilter === 'AUD' ? '🎵' : currentFilter === 'IMG' ? '🖼️' : '✨';

    const title = document.createElement('p');
    title.className = 'empty-title';
    title.textContent = 'Chưa phát hiện media phù hợp';

    const desc = document.createElement('p');
    desc.className = 'empty-desc';
    desc.textContent = 'Hãy cuộn trang hoặc phát video/âm thanh, sau đó bấm nút Quét lại ở góc trên.';

    empty.appendChild(icon);
    empty.appendChild(title);
    empty.appendChild(desc);
    els.mediaList.appendChild(empty);
  } else {
    const frag = document.createDocumentFragment();
    for (const item of filtered) {
      frag.appendChild(createMediaCard(item));
    }
    els.mediaList.appendChild(frag);
  }

  els.statusSummary.textContent =
    currentFilter === 'ALL'
      ? `Tổng cộng ${filtered.length} media`
      : `Đang lọc ${filtered.length} / ${allMediaItems.length} media`;

  els.downloadAllBtn.disabled = isBulkDownloading || filtered.length === 0;
}

// ---------------------------------------------------------------------------
// Live Capture Button Helpers & In-Place Progress Updates
// ---------------------------------------------------------------------------

function renderLiveRecButton() {
  if (!els.liveRecBtn || !els.liveRecLabel) return;
  if (popupLiveCapture.merging) {
    els.liveRecBtn.classList.add('recording');
    els.liveRecBtn.disabled = true;
    els.liveRecLabel.textContent = 'Ghép...';
    if (els.fastRecBtn) els.fastRecBtn.disabled = true;
  } else if (popupLiveCapture.active) {
    els.liveRecBtn.classList.add('recording');
    els.liveRecBtn.disabled = false;
    els.liveRecLabel.textContent = `Dừng (${popupLiveCapture.mbText})`;
    if (els.fastRecBtn) {
      els.fastRecBtn.classList.add('recording');
      els.fastRecBtn.disabled = false;
      els.fastRecLabel.textContent = 'Dừng';
    }
  } else {
    els.liveRecBtn.classList.remove('recording');
    els.liveRecBtn.disabled = false;
    els.liveRecLabel.textContent = 'REC';
    if (els.fastRecBtn) {
      els.fastRecBtn.classList.remove('recording');
      els.fastRecBtn.disabled = false;
      els.fastRecLabel.textContent = 'Fast REC';
    }
  }
}

async function refreshLiveCaptureState() {
  if (!activeTab) return;
  try {
    const st = await browser.runtime.sendMessage({
      type: 'GET_LIVE_CAPTURE_STATE',
      tabId: activeTab.id,
    });
    if (st && st.ok) {
      const capLabel = typeof st.percent === 'number' && st.totalSize > 0
        ? `${Math.round(st.percent)}% (${st.mbText || '0.0 MB'})`
        : (st.mbText || '0.0 MB');
      popupLiveCapture = {
        active: Boolean(st.active),
        mbText: capLabel,
        merging: false,
      };
      renderLiveRecButton();
    }
  } catch (_) {}
}

function updateYouTubeBarProgressInPlace() {
  const bar = els.mediaList && els.mediaList.querySelector('.yt-bar');
  if (!bar) return;
  const sub = bar.querySelector('.yt-bar-sub');
  const mainBtn = bar.querySelector('[data-yt-main-btn]');
  if (!sub || !mainBtn) return;
  const vidId = mainBtn.dataset.ytMainBtn || '';
  const isRunning = Boolean(
    activePopupBridgeJob &&
      activePopupBridgeJob.videoId === vidId &&
      (activePopupBridgeJob.state === 'downloading' || activePopupBridgeJob.state === 'merging')
  );
  if (isRunning) {
    const spd = activePopupBridgeJob.speedText ? ` • ${activePopupBridgeJob.speedText}` : '';
    sub.textContent = activePopupBridgeJob.state === 'merging'
      ? 'Local Bridge đang ghép hình + tiếng MP4...'
      : `Local Bridge đang tải: ${Math.round(activePopupBridgeJob.percent || 0)}%${spd}`;
    mainBtn.disabled = true;
    mainBtn.textContent = activePopupBridgeJob.state === 'merging' ? 'Ghép...' : `${Math.round(activePopupBridgeJob.percent || 0)}%`;
  } else {
    const defQ = currentSettings.defaultQuality && currentSettings.defaultQuality !== 'audio'
      ? currentSettings.defaultQuality
      : 'best';
    const qLabel = defQ === 'best' ? 'Best' : `${defQ}p`;
    sub.textContent = bridgeHealth.online && bridgeHealth.hasYtDlp
      ? 'Local Bridge sẵn sàng — bấm 1 nút để tải MP4 1080p/Best có đầy đủ âm thanh'
      : 'Chưa bật Local Bridge — bấm tải sẽ tự copy lệnh yt-dlp (chạy companion/start-bridge)';
    mainBtn.disabled = false;
    mainBtn.textContent = `⬇ Tải MP4 (${qLabel})`;
  }
}

// ---------------------------------------------------------------------------
// Event Wiring & Initialization
// ---------------------------------------------------------------------------

async function init() {
  await loadSettingsFromBackground();

  els.hoverToggle.addEventListener('change', async () => {
    const enabled = els.hoverToggle.checked;
    await saveSettingsPatch({ hoverEnabled: enabled });
  });

  els.rescanBtn.addEventListener('click', () => {
    refreshBridgeHealth(true);
    scanActiveTab();
  });

  if (els.bridgeStatus) {
    els.bridgeStatus.addEventListener('click', () => refreshBridgeHealth(true));
  }

  // Listen for live Local Bridge & Live Capture progress updates from background.js
  browser.runtime.onMessage.addListener((msg) => {
    if (!msg) return;

    if (msg.type === 'LIVE_CAPTURE_STATUS') {
      if (activeTab && typeof msg.tabId === 'number' && msg.tabId !== activeTab.id) return;
      if (msg.state === 'recording') {
        const capLabel = typeof msg.percent === 'number' && msg.totalSize > 0
          ? `${Math.round(msg.percent)}% (${msg.mbText || '0.0 MB'})`
          : (msg.mbText || '0.0 MB');
        popupLiveCapture = { active: true, mbText: capLabel, merging: false };
        showNotice(`Đang ghi luồng trực tiếp: ${capLabel} (bấm Dừng để lưu MP4)`, 'warn');
      } else if (msg.state === 'merging') {
        popupLiveCapture = { active: false, mbText: popupLiveCapture.mbText, merging: true };
        showNotice('Đang dừng ghi và ghép MP4 qua FFmpeg...', 'warn');
      } else if (msg.state === 'done') {
        popupLiveCapture = { active: false, mbText: '0.0 MB', merging: false };
        showNotice(`Đã lưu luồng ghi trực tiếp: ${msg.filename || 'Downloads'}`, 'success');
      } else if (msg.state === 'error') {
        popupLiveCapture = { active: false, mbText: '0.0 MB', merging: false };
        showNotice(msg.error || 'Ghi luồng trực tiếp thất bại', 'error');
      }
      renderLiveRecButton();
      return;
    }

    if (msg.type !== 'BRIDGE_DOWNLOAD_PROGRESS') return;
    activePopupBridgeJob = {
      jobId: msg.jobId,
      videoId: msg.videoId,
      state: msg.state,
      percent: msg.percent || 0,
      speedText: msg.speedText || '',
      filename: msg.filename || '',
      error: msg.error || '',
    };
    if (msg.state === 'switching') {
      showNotice(
        msg.viaInPageHls
          ? 'Đang tải HLS qua Service Worker của trang → ghép FFmpeg...'
          : msg.viaInPageRange
            ? 'Đang tải đa luồng Range trực tiếp trong trang...'
            : 'Chuyển chế độ Firefox (tải phân đoạn → ghép FFmpeg)...',
        'warn'
      );
    } else if (msg.state === 'rescuing') {
      showNotice(
        `${msg.statusText || `Đang cứu ${msg.rescueCount || 1} mảnh lỗi...`}`,
        'warn'
      );
    } else if (msg.state === 'downloading') {
      const spd = msg.speedText ? ` • ${msg.speedText}` : '';
      showNotice(
        msg.viaInPageHls
          ? `Đang tải HLS trong trang (SW): ${Math.round(msg.percent || 0)}%${spd}`
          : msg.viaInPageRange
            ? `Đang tải Range trong trang: ${Math.round(msg.percent || 0)}%${spd}`
            : msg.viaBrowserRemux
              ? `Firefox đang tải phân đoạn: ${Math.round(msg.percent || 0)}%${spd}`
              : `Local Bridge đang tải: ${Math.round(msg.percent || 0)}%${spd}`,
        'warn'
      );
    } else if (msg.state === 'merging') {
      showNotice('Local Bridge đang ghép hình + tiếng MP4 qua FFmpeg...', 'warn');
    } else if (msg.state === 'done') {
      showNotice(`Đã tải xong: ${msg.filename || 'Thư mục Downloads'}`, 'success');
      activePopupBridgeJob = null;
    } else if (msg.state === 'error') {
      showNotice(
        msg.viaBrowserRemux ? (msg.error || 'Tải thất bại') : `Lỗi Bridge: ${msg.error || 'Tải thất bại'}`,
        'error'
      );
      activePopupBridgeJob = null;
    }
    // Update YouTube bar in-place (avoids recreating all media cards & thumbnails on every tick!)
    updateYouTubeBarProgressInPlace();
    if (currentView === 'downloads' || msg.state === 'done' || msg.state === 'error' || msg.state === 'switching') {
      refreshManagedJobs();
    }
  });

  if (els.viewMediaBtn) {
    els.viewMediaBtn.addEventListener('click', () => setPopupView('media'));
  }
  if (els.viewDownloadsBtn) {
    els.viewDownloadsBtn.addEventListener('click', () => setPopupView('downloads'));
  }
  if (els.viewSettingsBtn) {
    els.viewSettingsBtn.addEventListener('click', () => setPopupView('settings'));
  }
  if (els.clearHistoryBtn) {
    els.clearHistoryBtn.addEventListener('click', async () => {
      els.clearHistoryBtn.disabled = true;
      await browser.runtime.sendMessage({ type: 'CLEAR_MANAGED_HISTORY' }).catch(() => {});
      await refreshManagedJobs();
      showNotice('Đã xóa toàn bộ lịch sử tải xuống.', 'success');
      els.clearHistoryBtn.disabled = false;
    });
  }
  wireSettingsEvents();
  if (els.updateYtDlpBtn) {
    els.updateYtDlpBtn.addEventListener('click', async () => {
      els.updateYtDlpBtn.disabled = true;
      els.updateYtDlpBtn.textContent = 'Đang cập nhật...';
      showNotice('Đang chạy yt-dlp -U qua Local Bridge...', 'warn');
      try {
        const res = await browser.runtime.sendMessage({ type: 'UPDATE_YTDLP' });
        if (res && res.ok) {
          showNotice(`yt-dlp đã cập nhật: ${res.version || 'mới nhất'}`, 'success');
          await refreshBridgeHealth();
        } else {
          showNotice((res && res.error) || 'Cập nhật yt-dlp thất bại (kiểm tra Bridge).', 'error');
        }
      } catch (err) {
        showNotice(`Lỗi cập nhật yt-dlp: ${(err && err.message) || 'Unknown'}`, 'error');
      } finally {
        els.updateYtDlpBtn.disabled = false;
        els.updateYtDlpBtn.textContent = 'Update yt-dlp';
      }
    });
  }
  if (els.toggleLogsBtn) {
    els.toggleLogsBtn.addEventListener('click', async () => {
      logsPanelOpen = !logsPanelOpen;
      if (els.bridgeLogPanel) els.bridgeLogPanel.classList.toggle('hidden', !logsPanelOpen);
      els.toggleLogsBtn.textContent = logsPanelOpen ? 'Ẩn Log' : 'Log';
      if (logsPanelOpen) {
        await fetchBridgeLogs();
      }
    });
  }
  if (els.refreshLogsBtn) {
    els.refreshLogsBtn.addEventListener('click', () => fetchBridgeLogs());
  }
  if (els.copyLogsBtn) {
    els.copyLogsBtn.addEventListener('click', async () => {
      const logText = lastBridgeLogText || (await fetchBridgeLogs());
      try {
        await navigator.clipboard.writeText(logText);
        els.copyLogsBtn.classList.add('success');
        els.copyLogsBtn.textContent = '✓ Đã copy';
        setTimeout(() => {
          els.copyLogsBtn.classList.remove('success');
          els.copyLogsBtn.textContent = 'Copy';
        }, 1500);
      } catch (_) {
        showNotice('Không thể copy log Bridge vào clipboard.', 'error');
      }
    });
  }

  for (const btn of els.tabButtons) {
    btn.addEventListener('click', () => {
      currentFilter = btn.dataset.filter || 'ALL';
      for (const b of els.tabButtons) {
        const isActive = b === btn;
        b.classList.toggle('active', isActive);
        b.setAttribute('aria-selected', String(isActive));
      }
      render();
    });
  }

  const handleRecClick = async (fastSeek) => {
    if (!activeTab || popupLiveCapture.merging) return;
    if (popupLiveCapture.active) {
      popupLiveCapture.merging = true;
      renderLiveRecButton();
      await browser.runtime.sendMessage({ type: 'STOP_LIVE_CAPTURE', tabId: activeTab.id });
    } else {
      const res = await browser.runtime.sendMessage({
        type: 'START_LIVE_CAPTURE',
        tabId: activeTab.id,
        pageTitle: activeTab.title || '',
        fastSeek,
        restartFromZero: fastSeek,
      });
      if (!res || !res.ok) {
        showNotice((res && res.error) || 'Không thể bật chế độ Ghi luồng', 'error');
      }
    }
  };

  if (els.fastRecBtn) {
    els.fastRecBtn.addEventListener('click', () => handleRecClick(true));
  }
  if (els.liveRecBtn) {
    els.liveRecBtn.addEventListener('click', () => handleRecClick(false));
  }

  els.clearBtn.addEventListener('click', async () => {
    if (!activeTab) return;
    try {
      await browser.runtime.sendMessage({ type: 'CLEAR_TAB_MEDIA', tabId: activeTab.id });
      await scanActiveTab();
      showNotice('Đã xóa bộ đệm gói tin mạng của tab hiện tại.', 'success');
    } catch (_) {
      // Ignore
    }
  });

  els.downloadAllBtn.addEventListener('click', () => handleDownloadAll());

  await Promise.all([refreshBridgeHealth(), scanActiveTab(), refreshManagedJobs()]);
  await refreshLiveCaptureState();
  renderSettingsUI();
}

init();
