/**
 * SmartHover Media Downloader v2.1.0 — M3U8 Analyzer & Downloader Controller (Cat-Catch Inspired)
 */

'use strict';

const params = new URLSearchParams(window.location.search);
let sourceTabId = parseInt(params.get('tabId') || '-1', 10);
if (Number.isNaN(sourceTabId)) sourceTabId = -1;

let currentMediaData = null;
let activeM3u8JobId = '';
let lastSavedFile = { filePath: '', filename: '' };

const els = {
  bridgePill: document.getElementById('bridgePill'),
  m3u8Url: document.getElementById('m3u8Url'),
  outTitle: document.getElementById('outTitle'),
  reqReferer: document.getElementById('reqReferer'),
  parseBtn: document.getElementById('parseBtn'),
  statusBox: document.getElementById('statusBox'),
  masterSection: document.getElementById('masterSection'),
  variantList: document.getElementById('variantList'),
  mediaSection: document.getElementById('mediaSection'),
  mediaStats: document.getElementById('mediaStats'),
  startIdx: document.getElementById('startIdx'),
  endIdx: document.getElementById('endIdx'),
  concurrency: document.getElementById('concurrency'),
  customKeyHex: document.getElementById('customKeyHex'),
  progressBar: document.getElementById('progressBar'),
  progressText: document.getElementById('progressText'),
  downloadBtn: document.getElementById('downloadBtn'),
  cancelBtn: document.getElementById('cancelBtn'),
  openFolderBtn: document.getElementById('openFolderBtn'),
  segPreview: document.getElementById('segPreview'),
};

function showStatus(msg, type = 'info') {
  els.statusBox.textContent = msg;
  els.statusBox.className = `notice ${type === 'error' ? 'error' : type === 'success' ? 'success' : ''}`;
}

function hideStatus() {
  els.statusBox.className = 'notice hidden';
}

function formatDuration(sec) {
  if (!sec || sec <= 0) return 'Không rõ';
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

async function checkBridge() {
  try {
    const h = await browser.runtime.sendMessage({ type: 'CHECK_BRIDGE_HEALTH' });
    if (h && h.online && h.hasFfmpeg) {
      els.bridgePill.textContent = `Bridge v${h.version || '2.0'}: Online (FFmpeg OK)`;
      els.bridgePill.className = 'pill';
    } else {
      els.bridgePill.textContent = 'Bridge: Offline (cần chạy companion/install-autostart.bat)';
      els.bridgePill.className = 'pill warn';
    }
  } catch (_) {
    els.bridgePill.textContent = 'Bridge: Offline';
    els.bridgePill.className = 'pill warn';
  }
}

async function parsePlaylist(targetUrl) {
  const url = (targetUrl || els.m3u8Url.value || '').trim();
  if (!url) {
    showStatus('Vui lòng nhập URL M3U8.', 'error');
    return;
  }
  els.m3u8Url.value = url;
  els.parseBtn.disabled = true;
  els.masterSection.classList.add('hidden');
  els.mediaSection.classList.add('hidden');
  showStatus('Đang tải và phân tích playlist M3U8 bằng Firefox...');

  try {
    const res = await browser.runtime.sendMessage({
      type: 'M3U8_FETCH_AND_PARSE',
      url,
      sourceTabId,
      referer: els.reqReferer.value.trim(),
    });

    if (!res || !res.ok) {
      showStatus((res && res.error) || 'Không thể phân tích M3U8.', 'error');
      return;
    }

    if (res.capturedHeaders && res.capturedHeaders.referer && !els.reqReferer.value) {
      els.reqReferer.value = res.capturedHeaders.referer;
    }

    if (res.isMaster) {
      hideStatus();
      els.variantList.textContent = '';
      for (const v of res.variants || []) {
        const row = document.createElement('div');
        row.className = 'variant-item';

        const info = document.createElement('div');
        const label = document.createElement('strong');
        label.textContent = v.width && v.height ? `${v.width}×${v.height}` : 'Luồng video';
        const sub = document.createElement('div');
        sub.style.cssText = 'font-size: 11.5px; color: #94a3b8; word-break: break-all;';
        sub.textContent = `${v.bandwidth ? `${Math.round(v.bandwidth / 1000)} kbps • ` : ''}${v.url.slice(0, 95)}`;
        info.appendChild(label);
        info.appendChild(sub);

        const pickBtn = document.createElement('button');
        pickBtn.type = 'button';
        pickBtn.className = 'btn';
        pickBtn.textContent = 'Chọn luồng này';
        pickBtn.addEventListener('click', () => parsePlaylist(v.url));

        row.appendChild(info);
        row.appendChild(pickBtn);
        els.variantList.appendChild(row);
      }
      els.masterSection.classList.remove('hidden');
      return;
    }

    // Media Playlist
    currentMediaData = res;
    hideStatus();
    els.mediaStats.textContent = '';

    const statItems = [
      `${res.segmentCount} phân đoạn`,
      `Thời lượng: ${formatDuration(res.totalDuration)}`,
      `Định dạng: ${res.isFmp4 ? 'fMP4 (.m4s)' : 'MPEG-TS (.ts)'}`,
      `Mã hóa: ${res.encryption || 'NONE'}`,
    ];
    for (const s of statItems) {
      const p = document.createElement('span');
      p.className = res.isDrm && s.includes('Mã hóa') ? 'pill warn' : 'pill';
      p.textContent = s;
      els.mediaStats.appendChild(p);
    }

    if (res.isDrm) {
      showStatus('Video được mã hóa DRM (SAMPLE-AES/Widevine) — không thể tải trực tiếp.', 'error');
    }

    els.startIdx.min = '1';
    els.startIdx.max = String(res.segmentCount);
    els.startIdx.value = '1';
    els.endIdx.min = '1';
    els.endIdx.max = String(res.segmentCount);
    els.endIdx.value = String(res.segmentCount);

    els.segPreview.textContent = '';
    const previewLimit = Math.min(res.segments.length, 60);
    for (let i = 0; i < previewLimit; i++) {
      const div = document.createElement('div');
      div.textContent = `#${i + 1}: ${res.segments[i].url}`;
      els.segPreview.appendChild(div);
    }
    if (res.segments.length > previewLimit) {
      const more = document.createElement('div');
      more.textContent = `... và còn ${res.segments.length - previewLimit} phân đoạn nữa.`;
      els.segPreview.appendChild(more);
    }

    els.progressBar.style.width = '0%';
    els.progressText.textContent = '';
    els.downloadBtn.disabled = Boolean(res.isDrm || res.segmentCount === 0);
    els.mediaSection.classList.remove('hidden');
  } finally {
    els.parseBtn.disabled = false;
  }
}

async function startRangeDownload() {
  if (!currentMediaData) return;
  const startIndex = Math.max(0, (parseInt(els.startIdx.value, 10) || 1) - 1);
  const endIndex = Math.max(startIndex, (parseInt(els.endIdx.value, 10) || currentMediaData.segmentCount) - 1);
  const jobId = `m3u8_${Date.now()}_${Math.random().toString(16).slice(2, 7)}`;
  activeM3u8JobId = jobId;
  lastSavedFile = { filePath: '', filename: '' };

  els.downloadBtn.disabled = true;
  if (els.cancelBtn) {
    els.cancelBtn.classList.remove('hidden');
    els.cancelBtn.disabled = false;
  }
  if (els.openFolderBtn) els.openFolderBtn.classList.add('hidden');
  els.progressBar.style.width = '0%';
  els.progressText.textContent = 'Đang bắt đầu...';
  showStatus(`Đang tải ${endIndex - startIndex + 1} phân đoạn bằng Firefox (${els.concurrency.value} luồng) rồi ghép MP4 qua Local Bridge...`);

  try {
    const res = await browser.runtime.sendMessage({
      type: 'M3U8_DOWNLOAD_RANGE',
      jobId,
      url: currentMediaData.url,
      sourceTabId,
      title: els.outTitle.value.trim() || 'm3u8_video',
      referer: els.reqReferer.value.trim(),
      startIndex,
      endIndex,
      concurrency: parseInt(els.concurrency.value, 10) || 12,
      customKeyHex: els.customKeyHex.value.trim(),
    });

    if (res && res.ok) {
      els.progressBar.style.width = '100%';
      const warnText = res.failedCount > 0 ? ` (bỏ qua ${res.failedCount} mảnh lỗi)` : '';
      els.progressText.textContent = `Hoàn tất: ${res.filename}`;
      lastSavedFile = { filePath: res.filePath || '', filename: res.filename || '' };
      if (els.openFolderBtn) els.openFolderBtn.classList.remove('hidden');
      showStatus(`Đã lưu MP4 vào thư mục Downloads: ${res.filename}${warnText}`, 'success');
    } else {
      showStatus((res && res.error) || 'Tải M3U8 thất bại.', 'error');
    }
  } finally {
    if (activeM3u8JobId === jobId) activeM3u8JobId = '';
    els.downloadBtn.disabled = false;
    if (els.cancelBtn) els.cancelBtn.classList.add('hidden');
  }
}

browser.runtime.onMessage.addListener((msg) => {
  if (!msg || msg.type !== 'M3U8_TOOL_PROGRESS') return;
  if (msg.jobId && activeM3u8JobId && msg.jobId !== activeM3u8JobId) return;
  if (msg.state === 'downloading' && msg.total > 0) {
    const pct = Math.min(99, Math.round((msg.completed / msg.total) * 100));
    const spd = msg.speedText ? ` • ${msg.speedText}` : '';
    els.progressBar.style.width = `${pct}%`;
    els.progressText.textContent = `${msg.completed}/${msg.total} mảnh (${pct}%)${spd}${msg.failedCount ? ` • ${msg.failedCount} lỗi` : ''}`;
  } else if (msg.state === 'rescuing') {
    els.progressText.textContent = `Đang chạy vòng cứu hộ ${msg.failedCount || 1} mảnh lỗi...`;
  } else if (msg.state === 'merging') {
    els.progressBar.style.width = '99%';
    els.progressText.textContent = 'Đang ghép MP4 bằng FFmpeg...';
  }
});

els.parseBtn.addEventListener('click', () => parsePlaylist());
els.downloadBtn.addEventListener('click', () => startRangeDownload());
if (els.cancelBtn) {
  els.cancelBtn.addEventListener('click', async () => {
    if (!activeM3u8JobId) return;
    els.cancelBtn.disabled = true;
    await browser.runtime.sendMessage({ type: 'M3U8_CANCEL_DOWNLOAD', jobId: activeM3u8JobId }).catch(() => {});
    showStatus('Đã hủy tác vụ tải M3U8.', 'error');
  });
}
if (els.openFolderBtn) {
  els.openFolderBtn.addEventListener('click', async () => {
    await browser.runtime.sendMessage({
      type: 'OPEN_BRIDGE_FOLDER',
      filePath: lastSavedFile.filePath,
      filename: lastSavedFile.filename,
    }).catch(() => {});
  });
}
window.addEventListener('beforeunload', () => {
  if (activeM3u8JobId) {
    browser.runtime.sendMessage({ type: 'M3U8_CANCEL_DOWNLOAD', jobId: activeM3u8JobId }).catch(() => {});
  }
});

// Boot from query parameters passed by Popup & sync concurrency from Settings
(async () => {
  try {
    const st = await browser.runtime.sendMessage({ type: 'GET_SETTINGS' });
    if (st && st.ok && st.settings && st.settings.hlsConcurrency) {
      const targetVal = Number(st.settings.hlsConcurrency);
      const opts = Array.from(els.concurrency.options).map((o) => Number(o.value));
      const nearest = opts.reduce((a, b) => (Math.abs(b - targetVal) < Math.abs(a - targetVal) ? b : a), 12);
      els.concurrency.value = String(nearest);
    }
  } catch (_) {}
  await checkBridge();
  const initUrl = params.get('url') || '';
  const initTitle = params.get('title') || '';
  const initReferer = params.get('referer') || '';
  if (initUrl) els.m3u8Url.value = initUrl;
  if (initTitle) els.outTitle.value = initTitle;
  if (initReferer) els.reqReferer.value = initReferer;
  if (initUrl) {
    await parsePlaylist(initUrl);
  }
})();
