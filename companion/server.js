#!/usr/bin/env node
/**
 * SmartHover Media Downloader — Local Companion Bridge v5.0.0 (Zero-Dependency Node.js)
 *
 * Listens on http://127.0.0.1:17890
 * Endpoints:
 *   GET  /health                  -> { ok: true, version: "5.0.0", ... } (instant RAM cache < 5ms)
 *   GET  /jobs                    -> { ok: true, version: "5.0.0", active: [...], recent: [...] }
 *   GET  /logs?lines=40           -> { ok: true, lines: [...], text, totalLines }
 *   POST /download                -> { url, pageUrl?, canonicalUrl?, quality?, referer?, headers? } -> { ok: true, jobId, deduplicated? }
 *   GET  /status/:jobId           -> { ok: true, state, percent, speedBps, speedText, filename, filePath, downloadsDir, fileSize, error, errorCode }
 *   POST /cancel/:jobId           -> Kill running yt-dlp job & cleanup temp cookies
 *   POST /remux/init              -> { title, ext, isFmp4, isDirectSingle, isMseCapture, isOffsetMode, totalSize, tier?, url? } -> { ok: true, jobId }
 *   POST /remux/segment/:jobId    -> ?index=N | ?track=video|audio | ?offset=START&totalSize=TOTAL
 *   POST /remux/finish/:jobId     -> Remux or finalize random-access file to Downloads (with >10KB real file verification)
 *   POST /remux/cancel/:jobId     -> Cancel & cleanup
 *   POST /open-folder             -> { filePath } -> Reveal file in OS file manager (strictly sandboxed inside Downloads)
 *   POST /update-ytdlp            -> Run `yt-dlp -U` and refresh RAM health cache
 */

'use strict';

const http = require('http');
const { spawn } = require('child_process');
const os = require('os');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const BRIDGE_VERSION = '1.1.0';
const HOST = '127.0.0.1';
const PORT = 17890;
const MAX_BODY_BYTES = 256 * 1024; // Allow larger Cookie arrays for TikTok/course sites
const JOB_TTL_MS = 60 * 60 * 1000;
const MAX_LOG_BYTES = 1024 * 1024; // 1MB log rotation threshold
const MAX_RECENT_JOBS = 15;
const MIN_VALID_OUTPUT_BYTES = 10 * 1024; // Anti-fake-done: final output must exist and be > 10KB
const ID_RESOLVER_WINDOW_MS = 90 * 1000;  // v5.0.0: ID-based fallback file resolver window (90s)

const DOWNLOADS_DIR = path.join(os.homedir(), 'Downloads');
const LOG_FILE = path.join(__dirname, 'bridge.log');
const LOG_BACKUP_FILE = path.join(__dirname, 'bridge.log.1');
const NODE_EXEC_PATH = process.execPath;

// On Windows, ensure WinGet/Scoop/Chocolatey shims are always discoverable even under headless Startup
if (process.platform === 'win32') {
  const extraDirs = [
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links') : '',
    path.join(os.homedir(), 'scoop', 'shims'),
    'C:\\ProgramData\\chocolatey\\bin',
  ].filter((d) => d && fs.existsSync(d));

  const currentPath = process.env.PATH || process.env.Path || '';
  const parts = currentPath.split(';').filter(Boolean);
  const lowerSet = new Set(parts.map((p) => p.toLowerCase()));
  for (const dir of extraDirs) {
    if (!lowerSet.has(dir.toLowerCase())) {
      parts.push(dir);
      lowerSet.add(dir.toLowerCase());
    }
  }
  process.env.PATH = parts.join(';');
}

/** @type {Map<string, object>} */
const jobs = new Map();

/** @type {Map<string, string>} canonicalKey -> active jobId (v5.0.0 Request Deduplication) */
const inFlightDownloads = new Map();

/** @type {Map<string, object>} */
const remuxJobs = new Map();

/** @type {Array<object>} */
const remuxHistory = [];

const REMUX_JOB_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours cleanup for abandoned remux jobs
const MAX_SEGMENT_BYTES = 64 * 1024 * 1024; // 64MB per uploaded chunk/segment

function formatSpeedBps(bps) {
  if (!Number.isFinite(bps) || bps <= 0) return '';
  if (bps >= 1024 * 1024) return `${(bps / (1024 * 1024)).toFixed(2)} MB/s`;
  if (bps >= 1024) return `${(bps / 1024).toFixed(0)} KB/s`;
  return `${Math.round(bps)} B/s`;
}

function parseYtDlpSpeedToBps(line) {
  const m = String(line || '').match(/\bat\s+(\d+(?:\.\d+)?)\s*(GiB|MiB|KiB|GB|MB|KB|B)\/s/i);
  if (!m) return { speedBps: 0, speedText: '' };
  const val = parseFloat(m[1]);
  if (!Number.isFinite(val) || val <= 0) return { speedBps: 0, speedText: '' };
  const unit = m[2].toLowerCase();
  let mult = 1;
  if (unit === 'kib' || unit === 'kb') mult = 1024;
  else if (unit === 'mib' || unit === 'mb') mult = 1024 * 1024;
  else if (unit === 'gib' || unit === 'gb') mult = 1024 * 1024 * 1024;
  const speedBps = Math.round(val * mult);
  return { speedBps, speedText: formatSpeedBps(speedBps) };
}

function recordRemuxHistory(job, finalState, filename = '', error = '', extra = {}) {
  if (!job) return;
  const finalFile = filename || job.filename || '';
  const targetDir = job.downloadsDir || DOWNLOADS_DIR;
  const finalPath = extra.filePath || job.filePath || (finalFile ? path.join(targetDir, finalFile) : '');
  const finalSize = typeof extra.fileSize === 'number' ? extra.fileSize : (job.fileSize || 0);
  const entry = {
    id: job.id,
    title: job.title || finalFile || 'video',
    url: job.sourceUrl || '',
    tier: job.tier || (job.isMseCapture ? 'REC' : 'T2 BG'),
    state: finalState,
    percent: finalState === 'done' ? 100 : (job.percent || 0),
    speedBps: finalState === 'done' ? 0 : (job.speedBps || 0),
    speedText: finalState === 'done' ? '' : (job.speedText || ''),
    filename: finalFile,
    filePath: finalState === 'done' ? finalPath : '',
    downloadsDir: targetDir,
    fileSize: finalState === 'done' ? finalSize : 0,
    error: error || job.error || '',
    createdAt: job.createdAt || Date.now(),
    updatedAt: Date.now(),
  };
  const existingIdx = remuxHistory.findIndex((x) => x.id === entry.id);
  if (existingIdx >= 0) remuxHistory.splice(existingIdx, 1);
  remuxHistory.unshift(entry);
  if (remuxHistory.length > MAX_RECENT_JOBS) {
    remuxHistory.length = MAX_RECENT_JOBS;
  }
}

function getJobsSnapshot() {
  const active = [];
  const recent = [];

  for (const j of jobs.values()) {
    const snap = {
      id: j.id,
      title: j.title || j.filename || 'yt-dlp',
      url: j.url || '',
      tier: j.tier || 'T3 yt-dlp',
      state: j.state,
      percent: typeof j.percent === 'number' ? j.percent : 0,
      speedBps: j.speedBps || 0,
      speedText: j.speedText || '',
      filename: j.filename || '',
      filePath: j.filePath || '',
      downloadsDir: j.downloadsDir || DOWNLOADS_DIR,
      fileSize: j.fileSize || 0,
      error: j.error || '',
      errorCode: j.errorCode || '',
      createdAt: j.createdAt || 0,
      updatedAt: j.updatedAt || 0,
    };
    if (j.state === 'downloading' || j.state === 'merging' || j.state === 'rescuing' || j.state === 'switching') {
      active.push(snap);
    } else {
      recent.push(snap);
    }
  }

  for (const rj of remuxJobs.values()) {
    if (rj.cancelled) continue;
    const pct =
      rj.totalSegments > 0
        ? Math.min(99, Math.round((rj.segments.size / rj.totalSegments) * 100))
        : (rj.totalSize > 0 ? Math.min(99, Math.round((rj.coveredBytes / rj.totalSize) * 100)) : (rj.percent || 0));
    active.push({
      id: rj.id,
      title: rj.title || 'video',
      url: rj.sourceUrl || '',
      tier: rj.tier || (rj.isMseCapture ? 'REC' : 'T2 BG'),
      state: rj.state || 'downloading',
      percent: pct,
      speedBps: rj.speedBps || 0,
      speedText: rj.speedText || '',
      filename: rj.filename || '',
      filePath: rj.filePath || '',
      downloadsDir: DOWNLOADS_DIR,
      fileSize: rj.fileSize || 0,
      error: rj.error || '',
      createdAt: rj.createdAt || 0,
      updatedAt: rj.updatedAt || 0,
    });
  }

  for (const h of remuxHistory) {
    recent.push(h);
  }

  active.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  recent.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));

  return {
    ok: true,
    version: BRIDGE_VERSION,
    downloadsDir: DOWNLOADS_DIR,
    active,
    recent: recent.slice(0, MAX_RECENT_JOBS),
  };
}

function readLastLogLines(maxLines = 40) {
  const safeLimit = Math.min(500, Math.max(1, parseInt(maxLines, 10) || 40));
  try {
    if (!fs.existsSync(LOG_FILE)) {
      return { ok: true, lines: [], text: '(Chưa có log Bridge)', totalLines: 0, logFile: LOG_FILE };
    }
    const raw = fs.readFileSync(LOG_FILE, 'utf8');
    const allLines = raw.split(/\r?\n/).filter((l) => l.length > 0);
    const tail = allLines.slice(-safeLimit);
    return {
      ok: true,
      lines: tail,
      text: tail.join('\n'),
      totalLines: allLines.length,
      logFile: LOG_FILE,
    };
  } catch (err) {
    return { ok: false, lines: [], text: '', totalLines: 0, error: err.message };
  }
}

let cachedHealth = null;
let healthInitPromise = null;

// ---------------------------------------------------------------------------
// Rotating Disk Logger (companion/bridge.log, max 1MB)
// ---------------------------------------------------------------------------

function writeBridgeLog(level, message, details = '') {
  try {
    if (fs.existsSync(LOG_FILE)) {
      const stat = fs.statSync(LOG_FILE);
      if (stat.size >= MAX_LOG_BYTES) {
        try {
          if (fs.existsSync(LOG_BACKUP_FILE)) fs.unlinkSync(LOG_BACKUP_FILE);
          fs.renameSync(LOG_FILE, LOG_BACKUP_FILE);
        } catch (_) {
          fs.truncateSync(LOG_FILE, 0);
        }
      }
    }
    const ts = new Date().toISOString();
    let entry = `[${ts}] [${level}] ${message}\n`;
    if (details) {
      entry += `${String(details).trimEnd()}\n`;
    }
    fs.appendFileSync(LOG_FILE, entry, 'utf8');
  } catch (_) {
    // Do not crash bridge if log write fails
  }
}

// ---------------------------------------------------------------------------
// Binary Resolution & Tool Detection (yt-dlp & ffmpeg — windowsHide: true)
// ---------------------------------------------------------------------------

function findExecutableInPath(binName) {
  const pathEnv = process.env.PATH || process.env.Path || '';
  const sep = process.platform === 'win32' ? ';' : ':';
  const dirs = pathEnv.split(sep).filter(Boolean);
  const candidates = process.platform === 'win32'
    ? [`${binName}.exe`, `${binName}.cmd`, `${binName}.bat`, binName]
    : [binName];

  for (const dir of dirs) {
    for (const file of candidates) {
      const full = path.join(dir, file);
      try {
        if (fs.existsSync(full) && fs.statSync(full).isFile()) {
          return full;
        }
      } catch (_) {
        // ignore
      }
    }
  }
  return '';
}

function checkBinaryVersion(cmd, args) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    try {
      const child = spawn(cmd, args, {
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      let output = '';
      const timer = setTimeout(() => {
        try { child.kill(); } catch (_) {}
        done({ available: false, version: '' });
      }, 3500);

      child.stdout.on('data', (chunk) => {
        if (output.length < 512) output += chunk.toString('utf8');
      });
      child.stderr.on('data', (chunk) => {
        if (output.length < 512) output += chunk.toString('utf8');
      });
      child.on('error', () => {
        clearTimeout(timer);
        done({ available: false, version: '' });
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code !== 0) {
          done({ available: false, version: '' });
          return;
        }
        const firstLine = output.split(/\r?\n/)[0].trim();
        done({ available: true, version: firstLine });
      });
    } catch (_) {
      done({ available: false, version: '' });
    }
  });
}

function checkYtDlpImpersonateSupport(ytDlpPath) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (res) => {
      if (settled) return;
      settled = true;
      resolve(res);
    };
    try {
      const child = spawn(ytDlpPath, ['--list-impersonate-targets'], {
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      const timer = setTimeout(() => {
        try { child.kill(); } catch (_) {}
        done({ available: false, target: '' });
      }, 3000);
      child.stdout.on('data', (c) => { if (out.length < 4096) out += c.toString('utf8'); });
      child.stderr.on('data', (c) => { if (out.length < 4096) out += c.toString('utf8'); });
      child.on('error', () => { clearTimeout(timer); done({ available: false, target: '' }); });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code !== 0) {
          done({ available: false, target: '' });
          return;
        }
        const lines = out.split(/\r?\n/);
        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line || /unavailable/i.test(line) || /^\[info\]/i.test(line) || /^client/i.test(line) || /^-{3,}/.test(line)) {
            continue;
          }
          const m = line.match(/^(chrome|firefox|safari|edge)[a-z0-9_.-]*/i);
          if (m) {
            done({ available: true, target: m[1].toLowerCase() });
            return;
          }
        }
        done({ available: false, target: '' });
      });
    } catch (_) {
      done({ available: false, target: '' });
    }
  });
}

function getLastStderrLines(text, maxLines = 10) {
  const lines = String(text || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (lines.length === 0) return '';
  return lines.slice(-maxLines).join('\n');
}

function verifyFinalOutputFile(filePath, minBytes = MIN_VALID_OUTPUT_BYTES) {
  if (!filePath || typeof filePath !== 'string') {
    return {
      ok: false,
      filePath: '',
      filename: '',
      fileSize: 0,
      reason: 'Không xác định được đường dẫn file đầu ra.',
    };
  }
  try {
    if (!fs.existsSync(filePath)) {
      return {
        ok: false,
        filePath,
        filename: path.basename(filePath),
        fileSize: 0,
        reason: `File đầu ra không tồn tại (${path.basename(filePath)}).`,
      };
    }
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) {
      return {
        ok: false,
        filePath,
        filename: path.basename(filePath),
        fileSize: 0,
        reason: 'Đường dẫn đầu ra không phải tệp tin hợp lệ.',
      };
    }
    if (stat.size <= minBytes) {
      return {
        ok: false,
        filePath,
        filename: path.basename(filePath),
        fileSize: stat.size,
        reason: `File đầu ra quá nhỏ (${stat.size} bytes <= ${minBytes} bytes) — tải thất bại hoặc bị chặn.`,
      };
    }
    return {
      ok: true,
      filePath,
      filename: path.basename(filePath),
      fileSize: stat.size,
      reason: '',
    };
  } catch (err) {
    return {
      ok: false,
      filePath,
      filename: path.basename(filePath || ''),
      fileSize: 0,
      reason: err && err.message ? err.message : 'Lỗi kiểm tra file đầu ra.',
    };
  }
}

function validatePathInsideDownloadsDir(rawFilePath, downloadsDir = DOWNLOADS_DIR) {
  const base = path.resolve(downloadsDir);
  if (!rawFilePath || typeof rawFilePath !== 'string') {
    return { ok: true, resolvedPath: base, isDirOnly: true };
  }
  if (rawFilePath.includes('\0')) {
    return { ok: false, error: 'Đường dẫn không hợp lệ (chứa ký tự NUL).' };
  }
  const trimmed = rawFilePath.trim();
  if (!trimmed) {
    return { ok: true, resolvedPath: base, isDirOnly: true };
  }
  // Allow either full path or relative filename inside Downloads
  const candidate = path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(base, trimmed);
  const normBase = process.platform === 'win32' ? base.toLowerCase() : base;
  const normCand = process.platform === 'win32' ? candidate.toLowerCase() : candidate;
  const rel = path.relative(normBase, normCand);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    return { ok: false, error: 'Truy cập bị từ chối: đường dẫn nằm ngoài thư mục Downloads.' };
  }
  return { ok: true, resolvedPath: candidate, isDirOnly: normCand === normBase };
}

function resolveSafeDownloadsDir(rawSubfolder = '', baseDir = DOWNLOADS_DIR) {
  const base = path.resolve(baseDir || DOWNLOADS_DIR);
  if (!rawSubfolder || typeof rawSubfolder !== 'string') return base;
  const cleanedSegments = rawSubfolder
    .replace(/\\/g, '/')
    .split('/')
    .map((seg) => sanitizeWindowsFilenamePart(seg, 48, ''))
    .filter((seg) => seg && seg !== '.' && seg !== '..')
    .slice(0, 3);
  if (cleanedSegments.length === 0) return base;
  const candidate = path.resolve(base, ...cleanedSegments);
  const check = validatePathInsideDownloadsDir(candidate, base);
  return check.ok ? check.resolvedPath : base;
}

async function refreshHealthCache() {
  const ytDlpPath = findExecutableInPath('yt-dlp') || 'yt-dlp';
  const ffmpegPath = findExecutableInPath('ffmpeg');
  const aria2cPath = findExecutableInPath('aria2c');

  const [ytDlp, ffmpeg, aria2c] = await Promise.all([
    checkBinaryVersion(ytDlpPath, ['--version']),
    checkBinaryVersion(ffmpegPath || 'ffmpeg', ['-version']),
    aria2cPath ? checkBinaryVersion(aria2cPath, ['--version']) : Promise.resolve({ available: false, version: '' }),
  ]);
  const impersonate = ytDlp.available
    ? await checkYtDlpImpersonateSupport(ytDlpPath)
    : { available: false, target: '' };

  cachedHealth = {
    ok: true,
    version: BRIDGE_VERSION,
    hasYtDlp: ytDlp.available,
    hasFfmpeg: ffmpeg.available,
    hasRemux: ffmpeg.available,
    hasAria2c: aria2c.available,
    aria2cPath: aria2c.available ? aria2cPath : '',
    hasImpersonate: impersonate.available,
    impersonateTarget: impersonate.target,
    hasOffsetWrite: true,
    hasTsHeaderStrip: true,
    hasTikTokCookies: true,
    hasIdempotentSegments: true,
    hasJobsApi: true,
    hasLogsApi: true,
    hasOpenFolder: true,
    hasUpdateYtDlp: true,
    hasSpeedTuning: true,
    hasSubfolderSupport: true,
    ytDlpVersion: ytDlp.version,
    ytDlpPath: ytDlp.available ? ytDlpPath : '',
    ffmpegPath: ffmpeg.available ? (ffmpegPath || '') : '',
    nodePath: NODE_EXEC_PATH,
    downloadsDir: DOWNLOADS_DIR,
  };
  return cachedHealth;
}

async function getHealthInfo(forceRefresh = false) {
  // v4.0.0: Serve directly from RAM cache (0ms, zero child processes).
  // Binary probe runs ONCE at server startup and ONLY re-runs after POST /update-ytdlp (forceRefresh=true).
  if (!forceRefresh && cachedHealth) {
    return cachedHealth;
  }
  if (!forceRefresh && healthInitPromise) {
    return await healthInitPromise;
  }
  const p = refreshHealthCache().finally(() => {
    if (healthInitPromise === p) healthInitPromise = null;
  });
  healthInitPromise = p;
  return await p;
}

// Kick off single startup probe immediately in the background so RAM cache is warm before first /health
healthInitPromise = refreshHealthCache().catch(() => null);

// ---------------------------------------------------------------------------
// Input Validation & Sanitization
// ---------------------------------------------------------------------------

function validateHttpUrl(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 4096 || trimmed.startsWith('-')) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.href;
  } catch (_) {
    return '';
  }
}

function sanitizeHeaderValue(raw, maxLen = 8192) {
  if (typeof raw !== 'string') return '';
  // Strip CR/LF/NUL to prevent header injection
  const cleaned = raw.replace(/[\r\n\x00]/g, '').trim();
  if (!cleaned || cleaned.length > maxLen) return '';
  return cleaned;
}

function pruneOldJobs() {
  const now = Date.now();
  for (const [id, job] of jobs.entries()) {
    if ((job.state === 'done' || job.state === 'error') && now - job.updatedAt > JOB_TTL_MS) {
      jobs.delete(id);
    }
  }
}

function setCorsHeaders(res, req) {
  const origin = req.headers.origin;
  res.setHeader('Access-Control-Allow-Origin', origin || '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Cache-Control', 'no-store');
}

function sendJson(res, req, statusCode, payload) {
  setCorsHeaders(res, req);
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(payload));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;

    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error('Request body quá lớn'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch (_) {
        reject(new Error('JSON không hợp lệ'));
      }
    });

    req.on('error', (err) => reject(err));
  });
}

function extractConciseError(stderrText, stdoutText, fallbackCode) {
  const combined = `${String(stdoutText || '')}\n${String(stderrText || '')}`;
  const lines = combined
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  // Surface specific HTTP/segment errors first (rather than generic "The downloaded file is empty")
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i];
    if (/HTTP Error\s+(?:401|403|404|410|429|5\d\d)/i.test(l) || /Missing segment token/i.test(l)) {
      const m = l.match(/(HTTP Error\s+\d+[^,;\r\n]*)/i);
      if (m) return `${m[1]} (server chặn/token phân đoạn động)`;
      return l.replace(/^ERROR:\s*/i, '').slice(0, 180);
    }
  }

  for (let i = lines.length - 1; i >= 0; i--) {
    if (/^ERROR:/i.test(lines[i])) {
      return lines[i].replace(/^ERROR:\s*/i, '').slice(0, 180);
    }
  }

  for (let i = lines.length - 1; i >= 0; i--) {
    if (!/^WARNING:/i.test(lines[i]) && !/^\[(?:download|info|generic|youtube)\]/i.test(lines[i])) {
      return lines[i].slice(0, 180);
    }
  }
  return `yt-dlp thoát với mã lỗi ${fallbackCode}`;
}

// ---------------------------------------------------------------------------
// yt-dlp Job Execution & Progress Parser
// ---------------------------------------------------------------------------

function createJobId() {
  if (typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `job_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
}

const RESERVED_WIN_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

function isYouTubeUrl(rawUrl) {
  try {
    const h = new URL(rawUrl).hostname.toLowerCase();
    return (
      h === 'youtube.com' ||
      h.endsWith('.youtube.com') ||
      h === 'youtu.be' ||
      h === 'youtube-nocookie.com' ||
      h.endsWith('.youtube-nocookie.com')
    );
  } catch (_) {
    return false;
  }
}

function sanitizeWindowsFilenamePart(raw, maxLen = 80, fallback = 'video') {
  if (typeof raw !== 'string') return fallback;
  let s = raw
    .normalize('NFC')
    // Remove Windows forbidden characters and URL query/token symbols
    .replace(/[<>:"/\\|?*&=\x00-\x1F\x7F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[.\s_-]+|[.\s_-]+$/g, '');

  if (s.length > maxLen) {
    s = s.slice(0, maxLen).replace(/[.\s_-]+$/g, '');
  }
  if (!s || RESERVED_WIN_NAMES.test(s)) {
    return fallback;
  }
  return s;
}

function formatShortTime(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return (
    `${pad(date.getMonth() + 1)}${pad(date.getDate())}_` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  );
}

function isTikTokUrl(rawUrl) {
  try {
    const h = new URL(rawUrl).hostname.toLowerCase();
    return (
      h === 'tiktok.com' ||
      h.endsWith('.tiktok.com')
    );
  } catch (_) {
    return false;
  }
}

function isFacebookUrl(rawUrl) {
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

/**
 * Strip fake image/PNG/GIF/junk headers prepended to MPEG-TS (.ts) segments (e.g. AnimeVietsub).
 * Scans the first 4096 bytes for two MPEG-TS sync bytes (0x47) spaced exactly 188 bytes apart.
 */
function stripFakeTsHeader(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 189) return buffer;
  // Already starts with valid MPEG-TS sync byte
  if (buffer[0] === 0x47) return buffer;
  // Preserve fMP4 (ftyp / styp / moof) and WebM/MKV (EBML) untouched
  if (
    buffer.length >= 8 &&
    ((buffer[4] === 0x66 && buffer[5] === 0x74 && buffer[6] === 0x79 && buffer[7] === 0x70) ||
      (buffer[4] === 0x73 && buffer[5] === 0x74 && buffer[6] === 0x79 && buffer[7] === 0x70) ||
      (buffer[4] === 0x6d && buffer[5] === 0x6f && buffer[6] === 0x6f && buffer[7] === 0x66) ||
      (buffer[0] === 0x1a && buffer[1] === 0x45 && buffer[2] === 0xdf && buffer[3] === 0xa3))
  ) {
    return buffer;
  }

  const maxScan = Math.min(4096, buffer.length - 189);
  let fallbackPos = -1;
  for (let pos = 1; pos <= maxScan; pos++) {
    if (buffer[pos] === 0x47 && buffer[pos + 188] === 0x47) {
      if (pos + 376 < buffer.length) {
        if (buffer[pos + 376] === 0x47) {
          return buffer.subarray(pos);
        }
        if (fallbackPos === -1) fallbackPos = pos;
      } else {
        return buffer.subarray(pos);
      }
    }
  }
  return fallbackPos >= 0 ? buffer.subarray(fallbackPos) : buffer;
}

/**
 * Convert raw Cookie header string or Firefox cookie objects array into Netscape cookies.txt format for yt-dlp.
 */
function convertCookieStringToNetscape(cookieInput, defaultDomain = '.tiktok.com') {
  const lines = [
    '# Netscape HTTP Cookie File',
    `# Generated by SmartHover Companion Bridge v${BRIDGE_VERSION}`,
    '',
  ];
  const fallbackExp = Math.floor(Date.now() / 1000) + 30 * 24 * 3600;
  let count = 0;

  if (Array.isArray(cookieInput) && cookieInput.length > 0) {
    for (const c of cookieInput) {
      if (!c || !c.name || typeof c.value !== 'string') continue;
      const rawDom = String(c.domain || defaultDomain).replace(/[\r\n\t\x00]/g, '').trim();
      if (!rawDom) continue;
      const includeSub = rawDom.startsWith('.') ? 'TRUE' : 'FALSE';
      const pathVal = String(c.path || '/').replace(/[\r\n\t\x00]/g, '') || '/';
      const secureVal = c.secure ? 'TRUE' : 'FALSE';
      const expVal = c.expirationDate && Number.isFinite(Number(c.expirationDate))
        ? Math.floor(Number(c.expirationDate))
        : fallbackExp;
      const name = String(c.name).replace(/[\r\n\t\x00]/g, '').trim();
      const val = String(c.value).replace(/[\r\n\t\x00]/g, '');
      if (!name) continue;
      lines.push(`${rawDom}\t${includeSub}\t${pathVal}\t${secureVal}\t${expVal}\t${name}\t${val}`);
      count++;
    }
  } else if (typeof cookieInput === 'string' && cookieInput.trim()) {
    const dom = String(defaultDomain || '.tiktok.com').replace(/[\r\n\t\x00]/g, '').trim();
    const includeSub = dom.startsWith('.') ? 'TRUE' : 'FALSE';
    const pairs = cookieInput.split(';');
    for (const pair of pairs) {
      const idx = pair.indexOf('=');
      if (idx <= 0) continue;
      const name = pair.slice(0, idx).replace(/[\r\n\t\x00]/g, '').trim();
      const val = pair.slice(idx + 1).replace(/[\r\n\t\x00]/g, '').trim();
      if (!name) continue;
      lines.push(`${dom}\t${includeSub}\t/\tTRUE\t${fallbackExp}\t${name}\t${val}`);
      count++;
    }
  }

  return count > 0 ? `${lines.join('\n')}\n` : '';
}

function createTempNetscapeCookieFile(cookieInput, defaultDomain = '.tiktok.com') {
  const text = convertCookieStringToNetscape(cookieInput, defaultDomain);
  if (!text) return { filePath: '', cleanup: () => {} };
  const filePath = path.join(os.tmpdir(), `smarthover-cookies-${createJobId()}.txt`);
  fs.writeFileSync(filePath, text, { encoding: 'utf8', mode: 0o600 });
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    try {
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    } catch (_) {}
  };
  return { filePath, cleanup };
}

function extractYouTubeEmbedMeta(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return { videoId: '', widgetReferrer: '', canonicalUrl: '' };
  try {
    const u = new URL(rawUrl.trim());
    const h = u.hostname.toLowerCase();
    const isYtHost =
      h === 'youtube.com' ||
      h.endsWith('.youtube.com') ||
      h === 'youtube-nocookie.com' ||
      h.endsWith('.youtube-nocookie.com') ||
      h === 'youtu.be' ||
      h.endsWith('.youtu.be');
    if (!isYtHost) return { videoId: '', widgetReferrer: '', canonicalUrl: '' };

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
    const rawWidgetRef = u.searchParams.get('widget_referrer') || u.searchParams.get('origin') || '';
    if (rawWidgetRef) {
      const validRef = validateHttpUrl(rawWidgetRef);
      if (validRef && !isYouTubeUrl(validRef)) {
        widgetReferrer = validRef;
      }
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

function extractVideoIdForResolver(url, printedPath = '') {
  if (url && typeof url === 'string') {
    const yt = extractYouTubeEmbedMeta(url);
    if (yt.videoId) return yt.videoId;
    const ttMatch = url.match(/\/(?:video|photo)\/(\d{10,24})/i);
    if (ttMatch) return ttMatch[1];
    const fbMatch =
      url.match(/[?&]v=(\d{6,})/i) ||
      url.match(/\/(?:reel|reels|videos)\/(?:[^/]+\/)?([A-Za-z0-9_-]{6,})/i) ||
      url.match(/\/stories\/[^/?#]+\/([^/?#]+)/i);
    if (fbMatch) return fbMatch[1];
  }
  if (printedPath && typeof printedPath === 'string') {
    const base = path.basename(printedPath);
    const br = base.match(/\[([A-Za-z0-9_-]{6,32})\]\.[^.]+$/);
    if (br) return br[1];
  }
  return '';
}

function normalizeDownloadInput({ url = '', pageUrl = '', canonicalUrl = '', referer = '', headers = {} } = {}) {
  const rawUrl = typeof url === 'string' ? url.trim() : '';
  const hdrs = headers && typeof headers === 'object' ? { ...headers } : {};
  let effectiveUrl = rawUrl;
  let effectiveReferer = validateHttpUrl(hdrs.referer || referer || '');

  // 1. NEVER allow blob: URL into yt-dlp -> switch to canonicalUrl / pageUrl immediately!
  if (/^blob:/i.test(rawUrl)) {
    const fallback = validateHttpUrl(canonicalUrl) || validateHttpUrl(pageUrl);
    if (!fallback) {
      return {
        ok: false,
        errorCode: 'ERR_BLOB_UNRESOLVED',
        error: 'Không thể gửi trực tiếp URL blob: vào yt-dlp (chưa xác định được URL trang nguồn hợp lệ).',
      };
    }
    effectiveUrl = fallback;
  }

  const safeUrl = validateHttpUrl(effectiveUrl);
  if (!safeUrl) {
    return {
      ok: false,
      errorCode: 'ERR_YTDLP_FAILED',
      error: 'URL không hợp lệ (chỉ hỗ trợ http/https).',
    };
  }

  // 2. Normalize YouTube embed/shorts/live/youtu.be -> watch?v=<id> & extract widget_referrer
  const ytMeta = extractYouTubeEmbedMeta(safeUrl);
  let normalizedUrl = safeUrl;
  let videoId = '';
  if (ytMeta.videoId) {
    normalizedUrl = ytMeta.canonicalUrl;
    videoId = ytMeta.videoId;
    if (!effectiveReferer && ytMeta.widgetReferrer) {
      effectiveReferer = ytMeta.widgetReferrer;
    }
  } else {
    videoId = extractVideoIdForResolver(safeUrl);
  }

  // Also extract widget_referrer from pageUrl if pageUrl is a YouTube embed iframe URL!
  if (!effectiveReferer && pageUrl) {
    const pageYtMeta = extractYouTubeEmbedMeta(pageUrl);
    if (pageYtMeta.widgetReferrer) {
      effectiveReferer = pageYtMeta.widgetReferrer;
    } else {
      const validPage = validateHttpUrl(pageUrl);
      if (validPage && (!isYouTubeUrl(normalizedUrl) || !isYouTubeUrl(validPage))) {
        effectiveReferer = validPage;
      }
    }
  }

  if (effectiveReferer) {
    hdrs.referer = effectiveReferer;
  }

  return {
    ok: true,
    url: normalizedUrl,
    originalUrl: rawUrl,
    videoId,
    referer: effectiveReferer,
    headers: hdrs,
  };
}

function resolveOutputFileWithIdFallback({
  printedPath = '',
  videoId = '',
  downloadsDir = DOWNLOADS_DIR,
  startedAtMs = Date.now(),
  minBytes = MIN_VALID_OUTPUT_BYTES,
  windowMs = ID_RESOLVER_WINDOW_MS,
} = {}) {
  // 1. Check exact printedPath (plus NFC/NFD Unicode normalizations on Windows)
  if (printedPath && typeof printedPath === 'string') {
    const variants = [printedPath];
    try {
      const nfc = printedPath.normalize('NFC');
      if (!variants.includes(nfc)) variants.push(nfc);
      const nfd = printedPath.normalize('NFD');
      if (!variants.includes(nfd)) variants.push(nfd);
    } catch (_) {}
    for (const cand of variants) {
      const ver = verifyFinalOutputFile(cand, minBytes);
      if (ver.ok) {
        return { ...ver, resolvedViaFallback: false };
      }
    }
  }

  // 2. ID-based Fallback File Resolver: scan downloadsDir for `[videoId]` ignoring .part/.ytdl/.temp within 90s
  const lookupId = videoId || extractVideoIdForResolver('', printedPath);
  if (lookupId && downloadsDir && fs.existsSync(downloadsDir)) {
    const token = `[${lookupId}]`;
    const now = Date.now();
    const minMtime = Math.min(now - windowMs, (startedAtMs || now) - 5000);
    const candidates = [];
    try {
      const entries = fs.readdirSync(downloadsDir);
      for (const name of entries) {
        if (!name || !name.includes(token)) continue;
        if (/\.(?:part|ytdl|temp|tmp)$/i.test(name)) continue;
        const full = path.join(downloadsDir, name);
        try {
          const stat = fs.statSync(full);
          if (!stat.isFile()) continue;
          if (stat.size <= minBytes) continue;
          if (now - stat.mtimeMs > windowMs && stat.mtimeMs < minMtime) continue;
          const extBonus = /\.(?:mp4|mkv|webm|mp3|m4a)$/i.test(name) ? 1 : 0;
          candidates.push({ full, name, size: stat.size, mtimeMs: stat.mtimeMs, extBonus });
        } catch (_) {}
      }
    } catch (_) {}

    if (candidates.length > 0) {
      candidates.sort((a, b) => (b.extBonus - a.extBonus) || (b.mtimeMs - a.mtimeMs) || (b.size - a.size));
      const best = candidates[0];
      return {
        ok: true,
        filePath: best.full,
        filename: best.name,
        fileSize: best.size,
        reason: '',
        resolvedViaFallback: true,
      };
    }
  }

  const baseVer = verifyFinalOutputFile(printedPath, minBytes);
  return {
    ...baseVer,
    ok: false,
    errorCode: 'ERR_OUTPUT_MISSING',
    resolvedViaFallback: false,
  };
}

function classifyStructuredError(stderr = '', stdout = '', fallbackCode = 'ERR_YTDLP_FAILED') {
  const combined = `${stderr || ''}\n${stdout || ''}`;
  if (/DRM|Widevine|PlayReady|FairPlay|encrypted.*not supported|protected by DRM/i.test(combined)) {
    return {
      errorCode: 'ERR_DRM_PROTECTED',
      message: 'Video được bảo vệ bản quyền DRM (Widevine/FairPlay) nên không thể tải trực tiếp.',
    };
  }
  if (/HTTP Error 403|HTTP Error 401|Forbidden|Unauthorized|Sign in to confirm|age-restricted|Private video|members-only|Login required|Video unavailable.*domain|Playback on other websites/i.test(combined)) {
    return {
      errorCode: 'ERR_AUTH_OR_FORBIDDEN',
      message: 'Video bị giới hạn quyền truy cập / chặn domain nhúng hoặc yêu cầu đăng nhập (403/Auth).',
    };
  }
  if (/ERR_BLOB_UNRESOLVED|Unsupported URL.*blob:/i.test(combined)) {
    return {
      errorCode: 'ERR_BLOB_UNRESOLVED',
      message: 'Không thể giải mã URL blob: trực tiếp bằng yt-dlp.',
    };
  }
  if (/ERR_OUTPUT_MISSING|File đầu ra không tồn tại|File đầu ra quá nhỏ/i.test(combined)) {
    return {
      errorCode: 'ERR_OUTPUT_MISSING',
      message: 'Không tìm thấy tệp đầu ra hợp lệ trong thư mục Downloads sau khi tải.',
    };
  }
  return {
    errorCode: fallbackCode || 'ERR_YTDLP_FAILED',
    message: extractConciseError(stderr, stdout, fallbackCode),
  };
}

function buildSafeOutputTemplate({ url, title, downloadsDir = DOWNLOADS_DIR, now = new Date() }) {
  // v5.0.0: Byte-safe UTF-8 template with full [%(id)s] for deterministic ID-based fallback resolution on Windows
  if (isYouTubeUrl(url) || isTikTokUrl(url) || isFacebookUrl(url)) {
    return path.join(downloadsDir, '%(title).120B [%(id)s].%(ext)s');
  }

  // Generic / HLS (.m3u8) / DASH (.mpd) URLs: NEVER embed unbounded %(id)s (avoids JWT token MAX_PATH Errno 22)
  const cleanTitle = sanitizeWindowsFilenamePart(title, 80, 'video');
  const shortTime = formatShortTime(now);
  return path.join(downloadsDir, `${cleanTitle}_${shortTime}.%(ext)s`);
}

function buildYtDlpArgs({
  url,
  quality,
  title,
  headers,
  health,
  cookieFilePath = '',
  cookiesFromBrowser = '',
  extractorArgs = '',
  noCheckCertificates = false,
  downloadsDir = DOWNLOADS_DIR,
  concurrentFragments = 6,
  httpChunkSize = '',
  rateLimit = '',
  useAria2c = false,
}) {
  const safeDownloadsDir = downloadsDir || DOWNLOADS_DIR;
  const outputTemplate = buildSafeOutputTemplate({ url, title, downloadsDir: safeDownloadsDir });
  const ffmpegLocation = (health && health.ffmpegPath) || findExecutableInPath('ffmpeg');
  const hasFfmpeg = Boolean((health && health.hasFfmpeg) || ffmpegLocation);
  const safeFragments = Math.min(32, Math.max(1, parseInt(concurrentFragments, 10) || 6));
  const cleanChunkSize = typeof httpChunkSize === 'string' && /^\d+[KMG]$/i.test(httpChunkSize.trim())
    ? httpChunkSize.trim().toUpperCase()
    : '';
  const cleanRateLimit = typeof rateLimit === 'string' && /^\d+(?:\.\d+)?[KMG]?$/i.test(rateLimit.trim())
    ? rateLimit.trim().toUpperCase()
    : '';

  const args = [];

  // v5.0.0: Enforce UTF-8 encoding end-to-end on Windows so Vietnamese titles never corrupt in stdout!
  args.push('--encoding', 'utf-8');

  // Explicit JS runtime for yt-dlp 2026+ (required for YouTube n-sig/challenge solving in headless mode)
  if (NODE_EXEC_PATH) {
    args.push('--js-runtimes', `node:${NODE_EXEC_PATH}`);
  }

  // Explicit ffmpeg location so headless yt-dlp can always merge 1080p video + audio
  if (ffmpegLocation) {
    args.push('--ffmpeg-location', ffmpegLocation);
  }

  const qNorm = String(quality || 'best').toLowerCase();
  if (qNorm === 'audio' || qNorm === 'mp3') {
    args.push('-f', 'bestaudio/best', '-x', '--audio-format', 'mp3');
  } else {
    if (qNorm === '1080' || qNorm === '1080p') {
      args.push('-f', 'bv*[height<=1080]+ba/b[height<=1080]/bv*+ba/b');
    } else if (qNorm === '720' || qNorm === '720p') {
      args.push('-f', 'bv*[height<=720]+ba/b[height<=720]/bv*+ba/b');
    } else if (qNorm === '480' || qNorm === '480p' || qNorm === 'sd') {
      args.push('-f', 'b[height<=480]/bv*[height<=480]+ba/b/bv*+ba/b');
    } else {
      args.push('-f', 'bv*+ba/b');
    }
    if (hasFfmpeg) {
      args.push('--merge-output-format', 'mp4');
    }
  }

  // Alternative player client for Retry 2 (e.g. YouTube tv_embedded/android_vr/web to bypass embed/SABR blocks)
  if (extractorArgs) {
    args.push('--extractor-args', extractorArgs);
  }

  // TikTok impersonation (only when yt-dlp has a working curl_cffi impersonate target)
  if (isTikTokUrl(url) && health && health.hasImpersonate && health.impersonateTarget) {
    args.push('--impersonate', health.impersonateTarget);
  }

  if (noCheckCertificates) {
    args.push('--no-check-certificates');
  }

  // v1.1.0 Speed Acceleration: optional http-chunk-size (bypasses YT single-stream throttle), aria2c, rate-limit
  if (cleanChunkSize) {
    args.push('--http-chunk-size', cleanChunkSize);
  }
  if (cleanRateLimit) {
    args.push('--limit-rate', cleanRateLimit);
  }
  if (useAria2c && health && health.hasAria2c && !isTikTokUrl(url)) {
    const aria2Conns = Math.min(16, Math.max(4, safeFragments));
    args.push(
      '--downloader',
      'aria2c',
      '--downloader-args',
      `aria2c:-x ${aria2Conns} -s ${aria2Conns} -k 1M --file-allocation=none`
    );
  }

  // v5.0.0+: Resilient anti-timeout flags + tuned fragment concurrency + exact final filepath reporting
  args.push(
    '--windows-filenames',
    '--trim-filenames',
    '120',
    '--buffer-size',
    '16K',
    '--socket-timeout',
    '30',
    '--retries',
    '10',
    '--fragment-retries',
    '10',
    '--retry-sleep',
    'fragment:exp=1:10',
    '--concurrent-fragments',
    String(safeFragments),
    '--newline',
    '--no-simulate',
    '--progress',
    '--print',
    'after_move:filepath',
    '--no-playlist',
    '--no-mtime',
    '-o',
    outputTemplate
  );

  // Attach verified authentication & anti-hotlink headers
  const hdrs = headers || {};
  const referer = validateHttpUrl(hdrs.referer || '');
  const origin = validateHttpUrl(hdrs.origin || '');
  const userAgent = sanitizeHeaderValue(hdrs.userAgent || '', 512);
  const cookie = sanitizeHeaderValue(hdrs.cookie || '', 16384);

  if (referer) {
    args.push('--add-header', `Referer:${referer}`);
  }
  if (userAgent) {
    args.push('--add-header', `User-Agent:${userAgent}`);
  }
  if (origin) {
    try {
      const cleanOrigin = new URL(origin).origin;
      args.push('--add-header', `Origin: ${cleanOrigin}`);
    } catch (_) {
      // ignore
    }
  }
  if (cookieFilePath) {
    args.push('--cookies', cookieFilePath);
  } else if (cookiesFromBrowser) {
    args.push('--cookies-from-browser', cookiesFromBrowser);
  } else if (cookie) {
    args.push('--add-header', `Cookie: ${cookie}`);
  }

  // Forward any captured custom player auth headers (e.g. Authorization, X-Segment-Token, X-Token)
  if (hdrs.extraHeaders && typeof hdrs.extraHeaders === 'object') {
    for (const [hName, hVal] of Object.entries(hdrs.extraHeaders)) {
      if (!/^[A-Za-z0-9-]+$/.test(hName)) continue;
      const cleanVal = sanitizeHeaderValue(String(hVal || ''), 4096);
      if (cleanVal) {
        args.push('--add-header', `${hName}: ${cleanVal}`);
      }
    }
  }

  // End of options separator before URL
  args.push('--', url);

  return { args, outputTemplate, ffmpegLocation, referer, origin, cookie };
}

const SSL_ERROR_RE = /(?:CERTIFICATE_VERIFY_FAILED|SSL|TLSV1_ALERT|UNABLE_TO_GET_LOCAL_ISSUER_CERT|SELF_SIGNED_CERT)/i;
const RETRYABLE_YTDLP_ERROR_RE = /(?:HTTP Error 403|HTTP Error 401|Forbidden|Unauthorized|Sign in to confirm|age-restricted|Playback on other websites|Video unavailable|embed|SABR|nsig|player|Unable to extract|SSL|CERTIFICATE_VERIFY_FAILED|requested format is not available)/i;

function startDownloadJob({
  url,
  quality,
  title,
  headers,
  health,
  videoId = '',
  canonicalKey = '',
  concurrentFragments = 6,
  httpChunkSize = '',
  rateLimit = '',
  useAria2c = false,
  subfolder = '',
}) {
  pruneOldJobs();

  const dedupKey = canonicalKey || `${url}|${String(quality || 'best').toLowerCase()}`;
  const existingId = inFlightDownloads.get(dedupKey);
  if (existingId) {
    const existingJob = jobs.get(existingId);
    if (
      existingJob &&
      !existingJob.cancelled &&
      (existingJob.state === 'downloading' || existingJob.state === 'merging' || existingJob.state === 'switching')
    ) {
      return { ...existingJob, deduplicated: true };
    }
    inFlightDownloads.delete(dedupKey);
  }

  const targetDownloadsDir = resolveSafeDownloadsDir(subfolder, DOWNLOADS_DIR);
  try {
    fs.mkdirSync(targetDownloadsDir, { recursive: true });
  } catch (err) {
    throw new Error(`Không thể truy cập thư mục Downloads: ${err.message}`);
  }

  const jobId = createJobId();
  const startedAtMs = Date.now();
  const ytDlpBin = (health && health.ytDlpPath) || findExecutableInPath('yt-dlp') || 'yt-dlp';
  const isYt = isYouTubeUrl(url);
  const isTikTok = isTikTokUrl(url);
  const isFacebook = isFacebookUrl(url);
  const resolvedVideoId = videoId || extractVideoIdForResolver(url);

  // For TikTok, Facebook, YouTube, or whenever cookieList is explicitly sent, write Netscape cookies.txt temp file (auto-deleted on job end!)
  let tempCookieHandle = { filePath: '', cleanup: () => {} };
  const needsNetscapeCookies =
    (isTikTok || isFacebook || (headers && Array.isArray(headers.cookieList) && headers.cookieList.length > 0)) &&
    headers &&
    (headers.cookieList || headers.cookie);
  if (needsNetscapeCookies) {
    try {
      const defaultDom = isFacebook ? '.facebook.com' : (isYt ? '.youtube.com' : '.tiktok.com');
      tempCookieHandle = createTempNetscapeCookieFile(
        Array.isArray(headers.cookieList) && headers.cookieList.length > 0 ? headers.cookieList : headers.cookie,
        defaultDom
      );
    } catch (err) {
      writeBridgeLog('ERROR', `COOKIE_FILE_ERR job=${jobId}: ${err.message}`);
    }
  }

  let activeChild = null;
  let stallInterval = null;

  const releaseInFlight = () => {
    if (inFlightDownloads.get(dedupKey) === jobId) {
      inFlightDownloads.delete(dedupKey);
    }
  };

  const stopChildAndCleanup = () => {
    releaseInFlight();
    if (stallInterval) {
      clearInterval(stallInterval);
      stallInterval = null;
    }
    if (activeChild) {
      const proc = activeChild;
      activeChild = null;
      try { proc.kill('SIGTERM'); } catch (_) {}
      setTimeout(() => { try { proc.kill('SIGKILL'); } catch (_) {} }, 1200);
    }
    tempCookieHandle.cleanup();
  };

  const job = {
    id: jobId,
    url,
    videoId: resolvedVideoId,
    title: title || (isYt ? 'YouTube Video' : isTikTok ? 'TikTok Video' : isFacebook ? 'Facebook Video' : 'Video'),
    tier: 'T3 yt-dlp',
    state: 'downloading',
    percent: 0,
    speedBps: 0,
    speedText: '',
    filename: '',
    filePath: '',
    downloadsDir: targetDownloadsDir,
    fileSize: 0,
    error: '',
    errorCode: '',
    retryStrategy: 0,
    cancelled: false,
    createdAt: startedAtMs,
    updatedAt: startedAtMs,
    lastProgressAt: startedAtMs,
    cancel: () => {
      job.cancelled = true;
      job.state = 'error';
      job.error = 'Đã hủy tải xuống';
      job.errorCode = 'ERR_YTDLP_FAILED';
      job.updatedAt = Date.now();
      stopChildAndCleanup();
    },
  };
  jobs.set(jobId, job);
  inFlightDownloads.set(dedupKey, jobId);

  // Smart Multi-Strategy Retry (v5.0.0):
  //   strategy 0: default args with captured headers/cookies
  //   strategy 1: Retry 1 — Headers + Cookies (--cookies-from-browser firefox if no temp cookie file + --no-check-certificates on non-YT SSL)
  //   strategy 2: Retry 2 — Alternative YouTube player client (--extractor-args "youtube:player_client=tv_embedded,android_vr,web")
  function launchAttempt({ strategy = 0, noCheckCertificates = false } = {}) {
    if (job.cancelled) {
      releaseInFlight();
      tempCookieHandle.cleanup();
      return;
    }
    job.retryStrategy = strategy;

    const cookiesFromBrowser = strategy >= 1 && !tempCookieHandle.filePath ? 'firefox' : '';
    const extractorArgs = strategy >= 2 && isYt ? 'youtube:player_client=tv_embedded,android_vr,web' : '';

    const { args, outputTemplate, ffmpegLocation, referer, origin, cookie } = buildYtDlpArgs({
      url,
      quality,
      title,
      headers,
      health,
      cookieFilePath: tempCookieHandle.filePath,
      cookiesFromBrowser,
      extractorArgs,
      noCheckCertificates,
      downloadsDir: targetDownloadsDir,
      concurrentFragments,
      httpChunkSize,
      rateLimit,
      useAria2c,
    });

    const stratLabel =
      strategy === 0 ? '' : (strategy === 1 ? '(RETRY1-COOKIES)' : '(RETRY2-PLAYER-CLIENT)');
    const logMeta =
      `job=${jobId}${stratLabel}${noCheckCertificates ? '(SSL-RETRY)' : ''} quality=${quality} out="${path.basename(outputTemplate)}" url=${url}` +
      (referer ? ` referer=${referer}` : '') +
      (origin ? ` origin=${origin}` : '') +
      (tempCookieHandle.filePath ? ` cookiesFile=yes` : (cookiesFromBrowser ? ` cookiesBrowser=${cookiesFromBrowser}` : (cookie ? ` cookie=yes(${cookie.length}b)` : ' cookie=no'))) +
      (extractorArgs ? ` extractorArgs=${extractorArgs}` : '') +
      (ffmpegLocation ? ` ffmpeg=${ffmpegLocation}` : ' ffmpeg=PATH') +
      ` node=${NODE_EXEC_PATH}`;

    console.log(`[Bridge] Bắt đầu tải: ${logMeta}`);
    writeBridgeLog('INFO', `START ${logMeta}`);

    let child;
    try {
      child = spawn(ytDlpBin, args, {
        shell: false,
        windowsHide: true,
        env: {
          ...process.env,
          PYTHONIOENCODING: 'utf-8',
          PYTHONUTF8: '1',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      activeChild = child;
    } catch (err) {
      releaseInFlight();
      job.state = 'error';
      job.errorCode = 'ERR_YTDLP_FAILED';
      job.error = err.code === 'ENOENT' ? 'Chưa cài đặt yt-dlp trong PATH' : err.message;
      job.updatedAt = Date.now();
      tempCookieHandle.cleanup();
      writeBridgeLog('ERROR', `SPAWN_FAIL job=${jobId}: ${job.error}`);
      return;
    }

    let stdoutBuf = '';
    let stderrBuf = '';
    let fullStdout = '';
    let fullStderr = '';
    job.lastProgressAt = Date.now();

    if (stallInterval) clearInterval(stallInterval);
    stallInterval = setInterval(() => {
      if (job.state !== 'downloading' || job.cancelled) {
        clearInterval(stallInterval);
        stallInterval = null;
        return;
      }
      if (Date.now() - job.lastProgressAt > 60000) {
        job.state = 'error';
        const classified = classifyStructuredError(fullStderr, fullStdout, 'ERR_YTDLP_FAILED');
        job.errorCode = classified.errorCode;
        job.error = classified.message && !classified.message.includes('ERR_YTDLP_FAILED')
          ? classified.message
          : 'Tiến trình yt-dlp bị treo quá 60s — bấm thử lại';
        job.updatedAt = Date.now();
        writeBridgeLog('ERROR', `STALL_TIMEOUT job=${jobId} code=${job.errorCode} url=${url}`, fullStderr || fullStdout || job.error);
        stopChildAndCleanup();
      }
    }, 3000);

    function handleOutputLine(line, isStderr) {
      const trimmed = line.trim();
      if (!trimmed) return;
      job.updatedAt = Date.now();

      if (isStderr) {
        if (fullStderr.length < 32768) fullStderr += `${trimmed}\n`;
      } else if (fullStdout.length < 32768) {
        fullStdout += `${trimmed}\n`;
      }

      // Reset watchdog on any active yt-dlp extraction, retry, fragment or download activity
      if (/^\[(?:download|youtube|tiktok|facebook|generic|info|hlsnative)\]|Retrying|Sleeping/i.test(trimmed)) {
        job.lastProgressAt = Date.now();
      }

      const spd = parseYtDlpSpeedToBps(trimmed);
      if (spd.speedBps > 0) {
        job.speedBps = spd.speedBps;
        job.speedText = spd.speedText;
      }

      const pctMatch = trimmed.match(/\[download\]\s+(\d+(?:\.\d+)?)%/i);
      if (pctMatch) {
        const pct = parseFloat(pctMatch[1]);
        if (!Number.isNaN(pct)) {
          const clamped = Math.min(100, Math.max(0, pct));
          job.lastProgressAt = Date.now();
          job.percent = clamped;
          if (job.state !== 'merging') job.state = 'downloading';
        }
        return;
      }

      const fragMatch = trimmed.match(/\(frag\s+(\d+)\/(\d+)\)/i);
      if (fragMatch) {
        const cur = parseInt(fragMatch[1], 10);
        const tot = parseInt(fragMatch[2], 10);
        if (tot > 0 && cur >= 0) {
          const pct = Math.min(99, (cur / tot) * 100);
          if (pct > job.percent) {
            job.percent = Math.round(pct * 10) / 10;
            job.lastProgressAt = Date.now();
          }
        }
      }

      const destMatch = trimmed.match(/\[download\]\s+Destination:\s+(.+)/i);
      if (destMatch) {
        const destPath = destMatch[1].trim();
        job.filePath = destPath;
        job.filename = path.basename(destPath);
        job.lastProgressAt = Date.now();
        return;
      }

      const alreadyMatch = trimmed.match(/\[download\]\s+(.+?)\s+has already been downloaded/i);
      if (alreadyMatch) {
        const alreadyPath = alreadyMatch[1].trim();
        job.filePath = alreadyPath;
        job.filename = path.basename(alreadyPath);
        job.percent = 100;
        job.lastProgressAt = Date.now();
        return;
      }

      const mergeMatch = trimmed.match(/\[Merger\]\s+Merging formats into\s+"?([^"\r\n]+)"?/i);
      if (mergeMatch) {
        job.state = 'merging';
        job.percent = 99;
        const mergedPath = mergeMatch[1].trim();
        job.filePath = mergedPath;
        job.filename = path.basename(mergedPath);
        job.lastProgressAt = Date.now();
        return;
      }

      if (/^\[(?:ExtractAudio|Fixup|VideoRemuxer|ModifyChapters)\]/i.test(trimmed)) {
        job.state = 'merging';
        job.percent = 99;
        job.lastProgressAt = Date.now();
        const destAudio = trimmed.match(/Destination:\s+(.+)/i);
        if (destAudio) {
          const ap = destAudio[1].trim();
          job.filePath = ap;
          job.filename = path.basename(ap);
        }
        return;
      }

      // Capture exact filepath printed by `--print after_move:filepath` (stdout non-bracket absolute path)
      if (!isStderr && !trimmed.startsWith('[') && path.isAbsolute(trimmed)) {
        const checkedPath = validatePathInsideDownloadsDir(trimmed, DOWNLOADS_DIR);
        if (checkedPath.ok && !checkedPath.isDirOnly) {
          job.filePath = checkedPath.resolvedPath;
          job.filename = path.basename(checkedPath.resolvedPath);
          job.lastProgressAt = Date.now();
        }
      }
    }

    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8');
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() || '';
      for (const line of lines) handleOutputLine(line, false);
    });

    child.stderr.on('data', (chunk) => {
      stderrBuf += chunk.toString('utf8');
      const lines = stderrBuf.split(/\r?\n/);
      stderrBuf = lines.pop() || '';
      for (const line of lines) handleOutputLine(line, true);
    });

    child.on('error', (err) => {
      if (stallInterval) { clearInterval(stallInterval); stallInterval = null; }
      activeChild = null;
      releaseInFlight();
      tempCookieHandle.cleanup();
      job.state = 'error';
      job.errorCode = 'ERR_YTDLP_FAILED';
      job.error = err.code === 'ENOENT' ? 'Chưa cài đặt yt-dlp trong PATH' : err.message;
      job.updatedAt = Date.now();
      console.error(`[Bridge] Lỗi chạy yt-dlp [${jobId}]:`, job.error);
      writeBridgeLog('ERROR', `PROC_ERR job=${jobId}: ${job.error}`);
    });

    child.on('close', (code) => {
      if (stallInterval) { clearInterval(stallInterval); stallInterval = null; }
      activeChild = null;
      if (stdoutBuf) handleOutputLine(stdoutBuf, false);
      if (stderrBuf) handleOutputLine(stderrBuf, true);

      if (job.state === 'error' || job.cancelled) {
        releaseInFlight();
        tempCookieHandle.cleanup();
        return;
      }

      if (code === 0) {
        releaseInFlight();
        tempCookieHandle.cleanup();
        // v5.0.0: Verify printedPath first, then fallback to ID-based resolver `[videoId]` in Downloads (90s window) for Windows Unicode safety!
        const candidatePath = job.filePath || (job.filename ? path.join(targetDownloadsDir, job.filename) : '');
        const resolved = resolveOutputFileWithIdFallback({
          printedPath: candidatePath,
          videoId: resolvedVideoId,
          downloadsDir: targetDownloadsDir,
          startedAtMs,
          minBytes: MIN_VALID_OUTPUT_BYTES,
        });
        if (!resolved.ok) {
          const stderrTail = getLastStderrLines(fullStderr || fullStdout, 10);
          job.state = 'error';
          job.errorCode = 'ERR_OUTPUT_MISSING';
          job.percent = 0;
          job.filePath = '';
          job.fileSize = resolved.fileSize || 0;
          job.error = stderrTail
            ? `[ERR_OUTPUT_MISSING] ${resolved.reason}\n${stderrTail}`
            : `[ERR_OUTPUT_MISSING] ${resolved.reason}`;
          job.updatedAt = Date.now();
          console.error(`[Bridge] Xác thực file thất bại [${jobId}]:`, resolved.reason);
          writeBridgeLog('ERROR', `VERIFY_FAIL job=${jobId} code=ERR_OUTPUT_MISSING path="${candidatePath}" vid="${resolvedVideoId}" reason="${resolved.reason}"`, fullStderr || fullStdout);
          return;
        }
        job.state = 'done';
        job.percent = 100;
        job.filePath = resolved.filePath;
        job.filename = resolved.filename;
        job.fileSize = resolved.fileSize;
        job.downloadsDir = targetDownloadsDir;
        job.errorCode = '';
        job.updatedAt = Date.now();
        console.log(`[Bridge] Hoàn tất [${jobId}]${resolved.resolvedViaFallback ? ' (ID-fallback)' : ''}: ${job.filename} (${job.fileSize} bytes)`);
        writeBridgeLog('INFO', `DONE job=${jobId}${resolved.resolvedViaFallback ? ' via=id-fallback' : ''} file="${job.filename}" bytes=${job.fileSize}`);
        return;
      }

      // Smart Multi-Strategy Retry (up to 2 strategies before failing)
      const combinedLogs = `${fullStderr}\n${fullStdout}`;
      const isDrm = /DRM|Widevine|PlayReady|FairPlay/i.test(combinedLogs);
      if (!isDrm) {
        if (strategy === 0 && (RETRYABLE_YTDLP_ERROR_RE.test(combinedLogs) || (!isYt && SSL_ERROR_RE.test(combinedLogs)))) {
          const nextNoCheck = !isYt && SSL_ERROR_RE.test(combinedLogs);
          writeBridgeLog('INFO', `SMART_RETRY_1 job=${jobId} cookies/headers${nextNoCheck ? ' +no-check-cert' : ''}`);
          job.state = 'downloading';
          job.percent = 0;
          launchAttempt({ strategy: 1, noCheckCertificates: nextNoCheck });
          return;
        }
        if (strategy <= 1 && isYt && RETRYABLE_YTDLP_ERROR_RE.test(combinedLogs)) {
          writeBridgeLog('INFO', `SMART_RETRY_2 job=${jobId} youtube player_client=tv_embedded,android_vr,web`);
          job.state = 'downloading';
          job.percent = 0;
          launchAttempt({ strategy: 2, noCheckCertificates });
          return;
        }
      }

      releaseInFlight();
      tempCookieHandle.cleanup();
      const classified = classifyStructuredError(fullStderr, fullStdout, 'ERR_YTDLP_FAILED');
      job.state = 'error';
      job.errorCode = classified.errorCode;
      job.error = `[${classified.errorCode}] ${classified.message}`;
      job.updatedAt = Date.now();
      console.error(`[Bridge] Thất bại [${jobId}] (${classified.errorCode}, code ${code}):`, classified.message);
      writeBridgeLog('ERROR', `FAIL job=${jobId} errCode=${classified.errorCode} code=${code} url=${url}`, fullStderr || fullStdout || classified.message);
    });
  }

  launchAttempt({ strategy: 0, noCheckCertificates: false });
  return job;
}

// ---------------------------------------------------------------------------
// Streaming Browser-Fetch -> Local FFmpeg Remux Pipeline (/remux/*)
// ---------------------------------------------------------------------------

function cleanupRemuxTempDir(tempDir) {
  if (!tempDir) return;
  try {
    fs.rmSync(tempDir, { recursive: true, force: true });
  } catch (_) {
    // Ignore cleanup errors
  }
}

function pruneAbandonedRemuxJobs() {
  const now = Date.now();
  for (const [id, rj] of remuxJobs.entries()) {
    if (now - rj.updatedAt > REMUX_JOB_TTL_MS) {
      closeOffsetFd(rj).finally(() => cleanupRemuxTempDir(rj.tempDir));
      remuxJobs.delete(id);
    }
  }
}

function openOffsetFd(filePath) {
  return new Promise((resolve, reject) => {
    const flags = fs.existsSync(filePath) ? 'r+' : 'w+';
    fs.open(filePath, flags, (err, fd) => {
      if (err) reject(err);
      else resolve(fd);
    });
  });
}

function writeBufferAtOffset(fd, buffer, offset) {
  return new Promise((resolve, reject) => {
    let writtenTotal = 0;
    function writeNext() {
      if (writtenTotal >= buffer.length) {
        resolve(writtenTotal);
        return;
      }
      fs.write(
        fd,
        buffer,
        writtenTotal,
        buffer.length - writtenTotal,
        offset + writtenTotal,
        (err, bytesWritten) => {
          if (err) {
            reject(err);
            return;
          }
          if (bytesWritten <= 0) {
            reject(new Error('fs.write ghi 0 bytes'));
            return;
          }
          writtenTotal += bytesWritten;
          writeNext();
        }
      );
    }
    writeNext();
  });
}

function closeOffsetFd(job) {
  if (!job || typeof job.offsetFd !== 'number') return Promise.resolve();
  const fd = job.offsetFd;
  job.offsetFd = null;
  return new Promise((resolve) => {
    fs.close(fd, () => resolve());
  });
}

function mergeByteRanges(ranges, start, end) {
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return ranges;
  const next = [...ranges, [start, end]].sort((a, b) => a[0] - b[0]);
  const merged = [next[0]];
  for (let i = 1; i < next.length; i++) {
    const cur = merged[merged.length - 1];
    const item = next[i];
    if (item[0] <= cur[1]) {
      if (item[1] > cur[1]) cur[1] = item[1];
    } else {
      merged.push(item);
    }
  }
  return merged;
}

function computeCoveredBytes(ranges) {
  let total = 0;
  for (const r of ranges) {
    total += Math.max(0, r[1] - r[0]);
  }
  return total;
}

function readRawRequestBody(req, maxBytes = MAX_SEGMENT_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > maxBytes) {
        req.destroy();
        reject(new Error(`Phân đoạn vượt quá giới hạn ${Math.round(maxBytes / (1024 * 1024))}MB`));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function resolveUniqueOutputPath(baseTitle, ext, downloadsDir = DOWNLOADS_DIR) {
  const cleanTitle = sanitizeWindowsFilenamePart(baseTitle, 80, 'video');
  const shortTime = formatShortTime(new Date());
  const cleanExt = /^[a-z0-9]{2,5}$/i.test(ext || '') ? ext.toLowerCase() : 'mp4';

  let candidate = path.join(downloadsDir, `${cleanTitle}_${shortTime}.${cleanExt}`);
  let counter = 1;
  while (fs.existsSync(candidate) && counter < 100) {
    candidate = path.join(downloadsDir, `${cleanTitle}_${shortTime}_${counter}.${cleanExt}`);
    counter++;
  }
  return candidate;
}

function runFfmpegAsync(ffmpegBin, args, cwd) {
  return new Promise((resolve) => {
    let stderr = '';
    let child;
    try {
      child = spawn(ffmpegBin, args, {
        cwd: cwd || undefined,
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      resolve({ ok: false, code: -1, stderr: err.message, child: null });
      return;
    }

    child.stderr.on('data', (chunk) => {
      if (stderr.length < 32768) stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      resolve({ ok: false, code: -1, stderr: err.message, child });
    });
    child.on('close', (code) => {
      resolve({ ok: code === 0, code, stderr, child });
    });
  });
}

function concatBinaryFiles(filePaths, destPath) {
  return new Promise((resolve, reject) => {
    const out = fs.createWriteStream(destPath);
    out.on('error', reject);

    let idx = 0;
    function pipeNext() {
      if (idx >= filePaths.length) {
        out.end(() => resolve());
        return;
      }
      const src = filePaths[idx++];
      if (!fs.existsSync(src)) {
        pipeNext();
        return;
      }
      const reader = fs.createReadStream(src);
      reader.on('error', reject);
      reader.on('end', pipeNext);
      reader.pipe(out, { end: false });
    }

    pipeNext();
  });
}

function streamReqBodyToFile(req, filePath, flags = 'w') {
  return new Promise((resolve, reject) => {
    let bytes = 0;
    let settled = false;
    const ws = fs.createWriteStream(filePath, { flags });

    const fail = (err) => {
      if (settled) return;
      settled = true;
      try { ws.destroy(); } catch (_) {}
      reject(err);
    };

    ws.on('error', fail);
    ws.on('finish', () => {
      if (settled) return;
      settled = true;
      resolve(bytes);
    });

    req.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > MAX_SEGMENT_BYTES) {
        req.destroy();
        fail(new Error('Phân đoạn vượt quá giới hạn 64MB'));
        return;
      }
      if (!ws.write(chunk)) {
        req.pause();
        ws.once('drain', () => req.resume());
      }
    });

    req.on('end', () => {
      ws.end();
    });

    req.on('error', fail);
  });
}

function updateRemuxSpeed(job, bytes) {
  if (!job || !Number.isFinite(bytes) || bytes <= 0) return;
  const nowTs = Date.now();
  job.bytesReceived = (job.bytesReceived || 0) + bytes;
  job.speedWindowBytes = (job.speedWindowBytes || 0) + bytes;
  const elapsedMs = Math.max(1, nowTs - (job.speedWindowStart || nowTs));
  if (elapsedMs >= 500) {
    job.speedBps = Math.round((job.speedWindowBytes * 1000) / elapsedMs);
    job.speedText = formatSpeedBps(job.speedBps);
    job.speedWindowStart = nowTs;
    job.speedWindowBytes = 0;
  }
}

async function handleRemuxInit(req, res) {
  pruneAbandonedRemuxJobs();

  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    sendJson(res, req, 400, { ok: false, error: err.message });
    return;
  }

  const jobId = createJobId();
  const tempDir = path.join(os.tmpdir(), `smarthover-${jobId}`);
  const targetDownloadsDir = resolveSafeDownloadsDir(typeof body.subfolder === 'string' ? body.subfolder : '', DOWNLOADS_DIR);
  try {
    fs.mkdirSync(tempDir, { recursive: true });
    fs.mkdirSync(targetDownloadsDir, { recursive: true });
  } catch (err) {
    sendJson(res, req, 500, { ok: false, error: `Không tạo được thư mục tạm: ${err.message}` });
    return;
  }

  const isFmp4 = Boolean(body.isFmp4);
  const isDirectSingle = Boolean(body.isDirectSingle || body.isOffsetMode);
  const outExt = isDirectSingle && /^[a-z0-9]{2,5}$/i.test(body.ext || '') ? body.ext.toLowerCase() : 'mp4';
  const title = typeof body.title === 'string' ? body.title : 'video';
  const totalSegments = Math.max(0, parseInt(body.totalSegments, 10) || 0);
  const totalSize = Math.max(0, parseInt(body.totalSize, 10) || 0);

  let hasInit = false;
  if (typeof body.initSegmentBase64 === 'string' && body.initSegmentBase64.length > 0) {
    try {
      const initBuf = Buffer.from(body.initSegmentBase64, 'base64');
      fs.writeFileSync(path.join(tempDir, 'init.mp4'), initBuf);
      hasInit = true;
    } catch (err) {
      cleanupRemuxTempDir(tempDir);
      sendJson(res, req, 400, { ok: false, error: `initSegmentBase64 không hợp lệ: ${err.message}` });
      return;
    }
  }

  const remuxJob = {
    id: jobId,
    tempDir,
    title,
    sourceUrl: typeof body.url === 'string' ? body.url : '',
    tier: typeof body.tier === 'string' && body.tier ? body.tier : (body.isMseCapture ? 'REC' : 'T2 BG'),
    state: 'downloading',
    percent: 0,
    bytesReceived: 0,
    speedBps: 0,
    speedText: '',
    speedWindowStart: Date.now(),
    speedWindowBytes: 0,
    filename: '',
    filePath: '',
    downloadsDir: targetDownloadsDir,
    fileSize: 0,
    error: '',
    outExt,
    isFmp4,
    isDirectSingle,
    isMseCapture: Boolean(body.isMseCapture),
    usedOffsetMode: Boolean(body.isOffsetMode),
    offsetFd: null,
    totalSize,
    mergedRanges: [],
    coveredBytes: 0,
    maxWrittenEnd: 0,
    hasInit,
    totalSegments,
    directFile: path.join(tempDir, `direct_stream.${outExt}`),
    videoTrackFile: path.join(tempDir, 'video_track.bin'),
    audioTrackFile: path.join(tempDir, 'audio_track.bin'),
    videoTrackBytes: 0,
    audioTrackBytes: 0,
    segments: new Map(),
    segWriteChains: new Map(),
    writeChain: Promise.resolve(),
    videoWriteChain: Promise.resolve(),
    audioWriteChain: Promise.resolve(),
    cancelled: false,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };

  remuxJobs.set(jobId, remuxJob);
  writeBridgeLog(
    'INFO',
    `REMUX_INIT job=${jobId} mode=${body.isOffsetMode ? 'offset' : body.isMseCapture ? 'mse' : isDirectSingle ? 'direct' : isFmp4 ? 'fmp4' : 'ts'} segs=${totalSegments} totalSize=${totalSize} title="${title}"`
  );

  sendJson(res, req, 200, { ok: true, jobId });
}

async function handleRemuxSegment(req, res, jobId, reqUrl) {
  const job = remuxJobs.get(jobId);
  if (!job || job.cancelled) {
    sendJson(res, req, 404, { ok: false, error: 'Tác vụ remux không tồn tại hoặc đã bị hủy.' });
    return;
  }

  job.updatedAt = Date.now();
  const track = (reqUrl.searchParams.get('track') || '').toLowerCase();
  const isInit = reqUrl.searchParams.get('isInit') === '1';
  const isKey = reqUrl.searchParams.get('key') === '1';
  const index = Math.max(0, parseInt(reqUrl.searchParams.get('index') || '0', 10) || 0);
  const hasOffsetParam = reqUrl.searchParams.has('offset');

  // Random-Access Byte-Offset Mode (?offset=<byteStart>&totalSize=<totalBytes>) for HTTP 206 REC & In-Page Range Fetch
  if (hasOffsetParam) {
    const rawOffset = reqUrl.searchParams.get('offset');
    const offset = Number(rawOffset);
    if (!Number.isInteger(offset) || offset < 0) {
      sendJson(res, req, 400, { ok: false, error: `Tham số offset không hợp lệ: ${rawOffset}` });
      return;
    }

    const totalSizeParam = Number(reqUrl.searchParams.get('totalSize') || '0');
    if (Number.isFinite(totalSizeParam) && totalSizeParam > 0) {
      job.totalSize = Math.max(job.totalSize, Math.floor(totalSizeParam));
    }

    try {
      const buf = await readRawRequestBody(req, MAX_SEGMENT_BYTES);
      if (job.cancelled) {
        sendJson(res, req, 409, { ok: false, error: 'Tác vụ đã bị hủy.' });
        return;
      }

      await (job.writeChain = job.writeChain.then(async () => {
        if (job.cancelled) return;
        if (typeof job.offsetFd !== 'number') {
          job.offsetFd = await openOffsetFd(job.directFile);
        }
        if (buf.length > 0) {
          await writeBufferAtOffset(job.offsetFd, buf, offset);
          job.usedOffsetMode = true;
          job.isDirectSingle = true;
          const endByte = offset + buf.length;
          if (endByte > job.maxWrittenEnd) job.maxWrittenEnd = endByte;
          job.mergedRanges = mergeByteRanges(job.mergedRanges, offset, endByte);
          job.coveredBytes = computeCoveredBytes(job.mergedRanges);
        }
      }));

      const percent = job.totalSize > 0
        ? Math.min(100, Math.round((job.coveredBytes / job.totalSize) * 1000) / 10)
        : 0;
      if (percent > job.percent) job.percent = Math.min(99, Math.round(percent));
      updateRemuxSpeed(job, buf.length);

      sendJson(res, req, 200, {
        ok: true,
        offset,
        bytes: buf.length,
        coveredBytes: job.coveredBytes,
        totalSize: job.totalSize,
        percent,
        speedBps: job.speedBps,
        speedText: job.speedText,
        rangeCount: job.mergedRanges.length,
      });
      return;
    } catch (err) {
      writeBridgeLog('ERROR', `REMUX_OFFSET_FAIL job=${jobId} offset=${offset}: ${err.message}`);
      sendJson(res, req, 500, { ok: false, error: err.message });
      return;
    }
  }

  // Buffer raw request bytes first; use SEPARATE write chains for video & audio so dual-track uploads run in parallel!
  if (track === 'video' || track === 'audio') {
    try {
      const buf = await readRawRequestBody(req, MAX_SEGMENT_BYTES);
      const trackPath = track === 'audio' ? job.audioTrackFile : job.videoTrackFile;

      if (track === 'audio') {
        await (job.audioWriteChain = job.audioWriteChain.catch(() => {}).then(() => fs.promises.appendFile(trackPath, buf)));
        job.audioTrackBytes += buf.length;
      } else {
        await (job.videoWriteChain = job.videoWriteChain.catch(() => {}).then(() => fs.promises.appendFile(trackPath, buf)));
        job.videoTrackBytes += buf.length;
      }
      job.isMseCapture = true;
      updateRemuxSpeed(job, buf.length);

      sendJson(res, req, 200, {
        ok: true,
        track,
        bytes: buf.length,
        totalBytes: job.videoTrackBytes + job.audioTrackBytes,
        speedBps: job.speedBps,
        speedText: job.speedText,
      });
      return;
    } catch (err) {
      writeBridgeLog('ERROR', `REMUX_MSE_FAIL job=${jobId} track=${track}: ${err.message}`);
      sendJson(res, req, 500, { ok: false, error: err.message });
      return;
    }
  }

  let targetPath;
  let flags = 'w';

  if (isInit) {
    targetPath = path.join(job.tempDir, 'init.mp4');
  } else if (isKey) {
    targetPath = path.join(job.tempDir, 'aes.key');
  } else if (job.isDirectSingle) {
    targetPath = job.directFile;
    flags = 'a';
  } else {
    const segExt = job.isFmp4 ? 'm4s' : 'ts';
    const segName = `seg_${String(index).padStart(6, '0')}.${segExt}`;
    targetPath = path.join(job.tempDir, segName);
  }

  try {
    let bytes = 0;
    let overwritten = false;
    const isIndexedSegment = !isInit && !isKey && !job.isDirectSingle;
    const isTsSegment = isIndexedSegment && !job.isFmp4;

    if (isIndexedSegment) {
      // v3.0.0 Idempotent Atomic Segment Write:
      // Safely overwrites the same index during Failed-Segment Rescue Pass without duplication or ordering drift.
      const rawBuf = await readRawRequestBody(req, MAX_SEGMENT_BYTES);
      const finalBuf = isTsSegment ? stripFakeTsHeader(rawBuf) : rawBuf;
      const segKey = String(index);
      const prevChain = job.segWriteChains.get(segKey) || Promise.resolve();
      const nextChain = prevChain.catch(() => {}).then(async () => {
        if (job.cancelled) return;
        if (job.segments.has(index)) {
          // Idempotent atomic overwrite on Rescue Pass
          const tmpPath = `${targetPath}.tmp_${crypto.randomBytes(4).toString('hex')}`;
          await fs.promises.writeFile(tmpPath, finalBuf);
          await fs.promises.rename(tmpPath, targetPath);
        } else {
          // Fast single-syscall write on initial segment (avoids double NTFS/AV scan overhead)
          await fs.promises.writeFile(targetPath, finalBuf);
        }
      });
      job.segWriteChains.set(segKey, nextChain);
      await nextChain;
      if (job.segWriteChains.get(segKey) === nextChain) {
        job.segWriteChains.delete(segKey);
      }
      overwritten = job.segments.has(index);
      bytes = finalBuf.length;
    } else {
      bytes = await streamReqBodyToFile(req, targetPath, flags);
    }

    if (job.cancelled) {
      cleanupRemuxTempDir(job.tempDir);
      sendJson(res, req, 409, { ok: false, error: 'Tác vụ đã bị hủy.' });
      return;
    }

    updateRemuxSpeed(job, bytes);

    if (isInit) {
      job.hasInit = true;
    } else if (!isKey && !job.isDirectSingle) {
      job.segments.set(index, path.basename(targetPath));
      const totalSegParam = parseInt(reqUrl.searchParams.get('totalSegments') || '0', 10);
      if (totalSegParam > job.totalSegments) job.totalSegments = totalSegParam;
      if (job.totalSegments > 0) {
        job.percent = Math.min(99, Math.round((job.segments.size / job.totalSegments) * 100));
      }
    }

    sendJson(res, req, 200, { ok: true, index, bytes, overwritten, segmentCount: job.segments.size });
  } catch (err) {
    writeBridgeLog('ERROR', `REMUX_SEG_FAIL job=${jobId} idx=${index}: ${err.message}`);
    sendJson(res, req, 500, { ok: false, error: err.message });
  }
}

async function handleRemuxFinish(req, res, jobId) {
  const job = remuxJobs.get(jobId);
  if (!job || job.cancelled) {
    sendJson(res, req, 404, { ok: false, error: 'Tác vụ remux không tồn tại hoặc đã bị hủy.' });
    return;
  }

  // Wait for any in-flight MSE/offset/segment writes to flush and close fd before invoking FFmpeg or copying
  job.state = 'merging';
  job.percent = 99;
  job.updatedAt = Date.now();
  try {
    await Promise.allSettled([
      job.writeChain,
      job.videoWriteChain || Promise.resolve(),
      job.audioWriteChain || Promise.resolve(),
    ]);
    if (job.segWriteChains && job.segWriteChains.size > 0) {
      await Promise.allSettled(Array.from(job.segWriteChains.values()));
    }
  } catch (_) {}
  await closeOffsetFd(job);

  const health = await getHealthInfo(false);
  const ffmpegBin = (health && health.ffmpegPath) || findExecutableInPath('ffmpeg') || 'ffmpeg';
  const targetDownloadsDir = job.downloadsDir || DOWNLOADS_DIR;
  const finalPath = resolveUniqueOutputPath(job.title, job.outExt, targetDownloadsDir);

  try {
    const hasVideoTrack = job.videoTrackBytes > 0 && fs.existsSync(job.videoTrackFile);
    const hasAudioTrack = job.audioTrackBytes > 0 && fs.existsSync(job.audioTrackFile);

    if (hasVideoTrack || hasAudioTrack) {
      if (!health.hasFfmpeg) {
        throw new Error('Thiếu ffmpeg trong PATH nên không thể ghép luồng MSE.');
      }

      let ffRes;
      if (hasVideoTrack && hasAudioTrack) {
        // Dual-track MSE Capture: merge separate video_track.bin + audio_track.bin into MP4
        ffRes = await runFfmpegAsync(
          ffmpegBin,
          [
            '-y',
            '-i',
            job.videoTrackFile,
            '-i',
            job.audioTrackFile,
            '-c',
            'copy',
            '-movflags',
            '+faststart',
            finalPath,
          ],
          job.tempDir
        );

        // Retry with explicit stream mapping & AAC bitstream filter if needed
        if (!ffRes.ok || !fs.existsSync(finalPath) || fs.statSync(finalPath).size === 0) {
          ffRes = await runFfmpegAsync(
            ffmpegBin,
            [
              '-y',
              '-i',
              job.videoTrackFile,
              '-i',
              job.audioTrackFile,
              '-map',
              '0:v:0?',
              '-map',
              '1:a:0?',
              '-c',
              'copy',
              '-bsf:a',
              'aac_adtstoasc',
              '-movflags',
              '+faststart',
              finalPath,
            ],
            job.tempDir
          );
        }
      } else {
        // Single muxed/video or audio-only MSE track
        const singleTrack = hasVideoTrack ? job.videoTrackFile : job.audioTrackFile;
        ffRes = await runFfmpegAsync(
          ffmpegBin,
          ['-y', '-i', singleTrack, '-c', 'copy', '-movflags', '+faststart', finalPath],
          job.tempDir
        );
        if (!ffRes.ok || !fs.existsSync(finalPath) || fs.statSync(finalPath).size === 0) {
          fs.copyFileSync(singleTrack, finalPath);
          ffRes = { ok: true, code: 0, stderr: '' };
        }
      }

      if (!ffRes.ok || !fs.existsSync(finalPath) || fs.statSync(finalPath).size === 0) {
        writeBridgeLog('ERROR', `REMUX_MSE_FFMPEG_FAIL job=${jobId}`, ffRes.stderr);
        throw new Error(`FFmpeg ghép luồng MSE thất bại (code ${ffRes.code})`);
      }
    } else if (job.isDirectSingle || job.usedOffsetMode) {
      if (!fs.existsSync(job.directFile) || fs.statSync(job.directFile).size === 0) {
        throw new Error('Dữ liệu video trống.');
      }

      const isCompleteContiguousOffsetFile =
        job.usedOffsetMode &&
        job.mergedRanges.length === 1 &&
        job.mergedRanges[0][0] === 0 &&
        (job.totalSize === 0 || job.mergedRanges[0][1] >= job.totalSize);

      if (isCompleteContiguousOffsetFile) {
        // Exact complete byte-for-byte random-access file: preserve original bytes directly without re-muxing
        fs.copyFileSync(job.directFile, finalPath);
      } else if (health.hasFfmpeg && job.outExt === 'mp4') {
        const ffRes = await runFfmpegAsync(
          ffmpegBin,
          ['-y', '-i', job.directFile, '-c', 'copy', '-movflags', '+faststart', finalPath],
          job.tempDir
        );
        if (!ffRes.ok || !fs.existsSync(finalPath) || fs.statSync(finalPath).size === 0) {
          fs.copyFileSync(job.directFile, finalPath);
        }
      } else {
        fs.copyFileSync(job.directFile, finalPath);
      }
    } else {
      const sortedEntries = Array.from(job.segments.entries()).sort((a, b) => a[0] - b[0]);
      if (sortedEntries.length === 0) {
        throw new Error('Không có phân đoạn nào để ghép.');
      }

      if (!health.hasFfmpeg) {
        throw new Error('Thiếu ffmpeg trong PATH nên không thể ghép thành MP4.');
      }

      if (job.isFmp4 || job.hasInit) {
        // fMP4 HLS: concatenate init.mp4 + ordered .m4s into combined.mp4 then remux with +faststart
        const orderedPaths = [];
        const initPath = path.join(job.tempDir, 'init.mp4');
        if (job.hasInit && fs.existsSync(initPath)) {
          orderedPaths.push(initPath);
        }
        for (const [, name] of sortedEntries) {
          orderedPaths.push(path.join(job.tempDir, name));
        }
        const combinedPath = path.join(job.tempDir, 'combined.mp4');
        await concatBinaryFiles(orderedPaths, combinedPath);

        const ffRes = await runFfmpegAsync(
          ffmpegBin,
          ['-y', '-i', combinedPath, '-c', 'copy', '-movflags', '+faststart', finalPath],
          job.tempDir
        );
        if (!ffRes.ok || !fs.existsSync(finalPath) || fs.statSync(finalPath).size === 0) {
          // Fallback: combined fMP4 is often directly playable even if remux warns
          fs.copyFileSync(combinedPath, finalPath);
        }
      } else {
        // MPEG-TS HLS: FFmpeg concat demuxer with relative filenames inside tempDir
        const concatLines = sortedEntries.map(([, name]) => `file '${name.replace(/'/g, "'\\''")}'`);
        const concatFile = path.join(job.tempDir, 'concat.txt');
        fs.writeFileSync(concatFile, `${concatLines.join('\n')}\n`, 'utf8');

        let ffRes = await runFfmpegAsync(
          ffmpegBin,
          [
            '-y',
            '-f',
            'concat',
            '-safe',
            '0',
            '-i',
            'concat.txt',
            '-c',
            'copy',
            '-bsf:a',
            'aac_adtstoasc',
            '-movflags',
            '+faststart',
            finalPath,
          ],
          job.tempDir
        );

        // Retry without aac_adtstoasc (handles streams with MP3 audio or no audio track)
        if (!ffRes.ok || !fs.existsSync(finalPath) || fs.statSync(finalPath).size === 0) {
          ffRes = await runFfmpegAsync(
            ffmpegBin,
            ['-y', '-f', 'concat', '-safe', '0', '-i', 'concat.txt', '-c', 'copy', '-movflags', '+faststart', finalPath],
            job.tempDir
          );
        }

        if (!ffRes.ok || !fs.existsSync(finalPath) || fs.statSync(finalPath).size === 0) {
          writeBridgeLog('ERROR', `REMUX_FFMPEG_FAIL job=${jobId}`, ffRes.stderr);
          const tail = getLastStderrLines(ffRes.stderr, 10);
          throw new Error(`FFmpeg ghép thất bại (code ${ffRes.code})${tail ? `\n${tail}` : ''}`);
        }
      }
    }

    // v4.0.0 Anti-Fake-Done: strictly verify final output exists and is > 10KB before reporting done!
    const ver = verifyFinalOutputFile(finalPath, MIN_VALID_OUTPUT_BYTES);
    if (!ver.ok) {
      try {
        if (fs.existsSync(finalPath) && fs.statSync(finalPath).size <= MIN_VALID_OUTPUT_BYTES) {
          fs.unlinkSync(finalPath);
        }
      } catch (_) {}
      throw new Error(ver.reason);
    }

    const finalName = ver.filename;
    const finalSize = ver.fileSize;
    const coveragePercent = job.totalSize > 0
      ? Math.min(100, Math.round((job.coveredBytes / job.totalSize) * 1000) / 10)
      : (job.usedOffsetMode ? 100 : undefined);
    console.log(`[Bridge] Remux hoàn tất [${jobId}]: ${finalName} (${finalSize} bytes)`);
    writeBridgeLog('INFO', `REMUX_DONE job=${jobId} file="${finalName}" bytes=${finalSize}`);
    recordRemuxHistory(job, 'done', finalName, '', { filePath: finalPath, fileSize: finalSize });

    sendJson(res, req, 200, {
      ok: true,
      filename: finalName,
      filePath: finalPath,
      path: finalPath,
      downloadsDir: targetDownloadsDir,
      fileSize: finalSize,
      bytes: finalSize,
      coveredBytes: job.coveredBytes,
      totalSize: job.totalSize,
      percent: coveragePercent,
      mergedRanges: job.mergedRanges,
    });
  } catch (err) {
    console.error(`[Bridge] Remux lỗi [${jobId}]:`, err.message);
    writeBridgeLog('ERROR', `REMUX_FAIL job=${jobId}: ${err.message}`);
    recordRemuxHistory(job, 'error', '', err.message);
    sendJson(res, req, 500, { ok: false, error: err.message });
  } finally {
    await closeOffsetFd(job);
    cleanupRemuxTempDir(job.tempDir);
    remuxJobs.delete(jobId);
  }
}

function handleRemuxCancel(req, res, jobId) {
  const job = remuxJobs.get(jobId);
  if (job) {
    job.cancelled = true;
    remuxJobs.delete(jobId);
    recordRemuxHistory(job, 'error', '', 'Đã hủy tải xuống');
    Promise.allSettled([
      job.writeChain,
      job.videoWriteChain || Promise.resolve(),
      job.audioWriteChain || Promise.resolve(),
    ])
      .finally(() => closeOffsetFd(job))
      .finally(() => cleanupRemuxTempDir(job.tempDir));
    writeBridgeLog('INFO', `REMUX_CANCEL job=${jobId}`);
  }
  sendJson(res, req, 200, { ok: true });
}

// ---------------------------------------------------------------------------
// HTTP Server Router
// ---------------------------------------------------------------------------

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === 'OPTIONS') {
      setCorsHeaders(res, req);
      res.statusCode = 204;
      res.end();
      return;
    }

    const reqUrl = new URL(req.url || '/', `http://${HOST}:${PORT}`);
    const pathname = reqUrl.pathname;

    // GET /health — strictly instant RAM cache response (<5ms, NEVER spawns yt-dlp/ffmpeg)
    if (req.method === 'GET' && pathname === '/health') {
      const health = cachedHealth || (await getHealthInfo(false));
      sendJson(res, req, 200, health);
      return;
    }

    // GET /jobs (active + up to 15 recent jobs across yt-dlp & remux)
    if (req.method === 'GET' && pathname === '/jobs') {
      pruneOldJobs();
      sendJson(res, req, 200, getJobsSnapshot());
      return;
    }

    // POST /jobs/clear (clear finished/errored download history from RAM)
    if (req.method === 'POST' && pathname === '/jobs/clear') {
      for (const [id, j] of jobs.entries()) {
        if (j && (j.state === 'done' || j.state === 'error')) {
          jobs.delete(id);
        }
      }
      remuxHistory.length = 0;
      sendJson(res, req, 200, { ok: true });
      return;
    }

    // GET /logs?lines=40 (tail companion/bridge.log for Popup Log Viewer)
    if (req.method === 'GET' && pathname === '/logs') {
      const linesParam = reqUrl.searchParams.get('lines') || '40';
      sendJson(res, req, 200, readLastLogLines(linesParam));
      return;
    }

    // POST /download
    if (req.method === 'POST' && pathname === '/download') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        sendJson(res, req, 400, { ok: false, error: err.message });
        return;
      }

      const rawHeaders = (body.headers && typeof body.headers === 'object') ? body.headers : {};
      const baseHeaders = {
        referer: rawHeaders.referer || body.referer || '',
        origin: rawHeaders.origin || body.origin || '',
        userAgent: rawHeaders.userAgent || body.userAgent || '',
        cookie: rawHeaders.cookie || body.cookie || '',
        cookieList: Array.isArray(rawHeaders.cookieList) ? rawHeaders.cookieList : undefined,
        extraHeaders: (rawHeaders.extraHeaders && typeof rawHeaders.extraHeaders === 'object')
          ? rawHeaders.extraHeaders
          : undefined,
      };

      const normalized = normalizeDownloadInput({
        url: body.url,
        pageUrl: typeof body.pageUrl === 'string' ? body.pageUrl : '',
        canonicalUrl: typeof body.canonicalUrl === 'string' ? body.canonicalUrl : '',
        referer: body.referer || '',
        headers: baseHeaders,
      });
      if (!normalized.ok) {
        sendJson(res, req, 400, {
          ok: false,
          errorCode: normalized.errorCode || 'ERR_YTDLP_FAILED',
          error: normalized.error,
        });
        return;
      }

      const safeUrl = normalized.url;
      const headers = normalized.headers;
      const allowedQualities = new Set(['best', '1080', '1080p', '720', '720p', '480', '480p', 'audio', 'mp3', 'hd', 'sd']);
      const rawQ = typeof body.quality === 'string' ? body.quality.trim().toLowerCase() : 'best';
      const quality = allowedQualities.has(rawQ) ? rawQ : 'best';
      const title = typeof body.title === 'string' ? body.title : '';

      const health = await getHealthInfo(false);
      if (!health.hasYtDlp) {
        writeBridgeLog('ERROR', `REJECT_NO_YTDLP url=${safeUrl}`);
        sendJson(res, req, 503, {
          ok: false,
          errorCode: 'ERR_YTDLP_FAILED',
          error: 'Không tìm thấy yt-dlp trong PATH hệ thống.',
        });
        return;
      }

      try {
        const job = startDownloadJob({
          url: safeUrl,
          quality,
          title,
          headers,
          health,
          videoId: normalized.videoId,
          concurrentFragments: body.concurrentFragments,
          httpChunkSize: typeof body.httpChunkSize === 'string' ? body.httpChunkSize : '',
          rateLimit: typeof body.rateLimit === 'string' ? body.rateLimit : '',
          useAria2c: Boolean(body.useAria2c),
          subfolder: typeof body.subfolder === 'string' ? body.subfolder : '',
        });
        sendJson(res, req, 200, {
          ok: true,
          jobId: job.id,
          deduplicated: Boolean(job.deduplicated),
          canonicalUrl: safeUrl,
        });
      } catch (err) {
        writeBridgeLog('ERROR', `START_THROW url=${safeUrl}: ${err.message}`);
        sendJson(res, req, 500, { ok: false, errorCode: 'ERR_YTDLP_FAILED', error: err.message });
      }
      return;
    }

    // GET /status/:jobId
    const statusMatch = pathname.match(/^\/status\/([A-Za-z0-9_-]+)$/);
    if (req.method === 'GET' && statusMatch) {
      const jobId = statusMatch[1];
      const job = jobs.get(jobId);
      if (!job) {
        sendJson(res, req, 404, { ok: false, error: 'Không tìm thấy tác vụ tải xuống.' });
        return;
      }
      sendJson(res, req, 200, {
        ok: true,
        jobId: job.id,
        state: job.state,
        percent: job.percent,
        speedBps: job.speedBps || 0,
        speedText: job.speedText || '',
        filename: job.filename,
        filePath: job.filePath || '',
        downloadsDir: job.downloadsDir || DOWNLOADS_DIR,
        fileSize: job.fileSize || 0,
        error: job.error,
        errorCode: job.errorCode || '',
      });
      return;
    }

    // POST /cancel/:jobId (kill running yt-dlp job & delete temp cookies immediately)
    const cancelMatch = pathname.match(/^\/cancel\/([A-Za-z0-9_-]+)$/);
    if (req.method === 'POST' && cancelMatch) {
      const job = jobs.get(cancelMatch[1]);
      if (job && typeof job.cancel === 'function') {
        job.cancel();
      }
      sendJson(res, req, 200, { ok: true });
      return;
    }

    // POST /remux/init
    if (req.method === 'POST' && pathname === '/remux/init') {
      await handleRemuxInit(req, res);
      return;
    }

    // POST /remux/segment/:jobId
    const remuxSegMatch = pathname.match(/^\/remux\/segment\/([A-Za-z0-9_-]+)$/);
    if (req.method === 'POST' && remuxSegMatch) {
      await handleRemuxSegment(req, res, remuxSegMatch[1], reqUrl);
      return;
    }

    // POST /remux/finish/:jobId
    const remuxFinishMatch = pathname.match(/^\/remux\/finish\/([A-Za-z0-9_-]+)$/);
    if (req.method === 'POST' && remuxFinishMatch) {
      await handleRemuxFinish(req, res, remuxFinishMatch[1]);
      return;
    }

    // POST /remux/cancel/:jobId
    const remuxCancelMatch = pathname.match(/^\/remux\/cancel\/([A-Za-z0-9_-]+)$/);
    if (req.method === 'POST' && remuxCancelMatch) {
      handleRemuxCancel(req, res, remuxCancelMatch[1]);
      return;
    }

    // POST /open-folder -> Reveal downloaded file in OS file manager (strictly sandboxed inside DOWNLOADS_DIR)
    if (req.method === 'POST' && pathname === '/open-folder') {
      let body = {};
      try {
        body = await readJsonBody(req);
      } catch (err) {
        sendJson(res, req, 400, { ok: false, error: err.message });
        return;
      }
      const rawPath =
        typeof body.filePath === 'string' && body.filePath.trim()
          ? body.filePath.trim()
          : (typeof body.filename === 'string' ? body.filename.trim() : '');
      const check = validatePathInsideDownloadsDir(rawPath, DOWNLOADS_DIR);
      if (!check.ok) {
        writeBridgeLog('WARN', `OPEN_FOLDER_DENIED path="${rawPath}"`);
        sendJson(res, req, 403, { ok: false, error: check.error });
        return;
      }

      const targetPath = check.resolvedPath;
      let resolvedExisting = targetPath;
      let targetExists = fs.existsSync(resolvedExisting);
      if (!targetExists && rawPath && !check.isDirOnly) {
        // Fallback: check basename directly in DOWNLOADS_DIR if moved/flattened
        const baseCand = path.join(DOWNLOADS_DIR, path.basename(targetPath));
        if (fs.existsSync(baseCand)) {
          resolvedExisting = baseCand;
          targetExists = true;
        }
      }
      const isFile = targetExists && fs.statSync(resolvedExisting).isFile();

      try {
        if (process.platform === 'win32') {
          if (isFile) {
            // Official Win32 syntax: explorer.exe /select,"C:\path with spaces\file.mp4" (no space after comma!)
            const safeWinPath = resolvedExisting.replace(/"/g, '');
            const child = spawn('explorer.exe', [`/select,"${safeWinPath}"`], {
              detached: true,
              stdio: 'ignore',
              windowsHide: false,
              windowsVerbatimArguments: true,
            });
            child.unref();
          } else {
            const dirToOpen = targetExists && fs.statSync(resolvedExisting).isDirectory()
              ? resolvedExisting
              : (fs.existsSync(path.dirname(resolvedExisting)) ? path.dirname(resolvedExisting) : DOWNLOADS_DIR);
            const child = spawn('explorer.exe', [dirToOpen], {
              detached: true,
              stdio: 'ignore',
              windowsHide: false,
            });
            child.unref();
          }
        } else if (process.platform === 'darwin') {
          const args = isFile ? ['-R', resolvedExisting] : [DOWNLOADS_DIR];
          const child = spawn('open', args, { detached: true, stdio: 'ignore' });
          child.unref();
        } else {
          const dirToOpen = isFile ? path.dirname(resolvedExisting) : DOWNLOADS_DIR;
          const child = spawn('xdg-open', [dirToOpen], { detached: true, stdio: 'ignore' });
          child.unref();
        }
        sendJson(res, req, 200, {
          ok: true,
          openedPath: isFile ? resolvedExisting : DOWNLOADS_DIR,
          downloadsDir: DOWNLOADS_DIR,
        });
      } catch (err) {
        sendJson(res, req, 500, { ok: false, error: err.message || 'Không mở được thư mục.' });
      }
      return;
    }

    // POST /update-ytdlp -> Run `yt-dlp -U` and return updated version info
    if (req.method === 'POST' && pathname === '/update-ytdlp') {
      const healthBefore = await getHealthInfo(false);
      if (!healthBefore.hasYtDlp) {
        sendJson(res, req, 503, { ok: false, error: 'Không tìm thấy yt-dlp trong PATH hệ thống.' });
        return;
      }
      const ytDlpBin = healthBefore.ytDlpPath || 'yt-dlp';
      const prevVersion = healthBefore.ytDlpVersion || '';
      const result = await new Promise((resolve) => {
        let settled = false;
        const done = (r) => {
          if (settled) return;
          settled = true;
          resolve(r);
        };
        try {
          const child = spawn(ytDlpBin, ['-U'], {
            shell: false,
            windowsHide: true,
            env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          let out = '';
          let errOut = '';
          const timer = setTimeout(() => {
            try { child.kill(); } catch (_) {}
            done({ ok: false, code: -1, output: out, error: 'Cập nhật yt-dlp quá thời gian (90s).' });
          }, 90000);
          child.stdout.on('data', (c) => { if (out.length < 16384) out += c.toString('utf8'); });
          child.stderr.on('data', (c) => { if (errOut.length < 16384) errOut += c.toString('utf8'); });
          child.on('error', (err) => {
            clearTimeout(timer);
            done({ ok: false, code: -1, output: out, error: err.message });
          });
          child.on('close', (code) => {
            clearTimeout(timer);
            const combined = `${out}\n${errOut}`.trim();
            done({ ok: code === 0, code, output: combined, error: code === 0 ? '' : getLastStderrLines(combined, 6) });
          });
        } catch (err) {
          done({ ok: false, code: -1, output: '', error: err.message });
        }
      });

      const healthAfter = await getHealthInfo(true);
      writeBridgeLog('INFO', `UPDATE_YTDLP ok=${result.ok} prev=${prevVersion} next=${healthAfter.ytDlpVersion}`);
      sendJson(res, req, result.ok ? 200 : 500, {
        ok: result.ok,
        previousVersion: prevVersion,
        version: healthAfter.ytDlpVersion || prevVersion,
        output: result.output,
        error: result.error || '',
      });
      return;
    }

    sendJson(res, req, 404, { ok: false, error: 'Endpoint không tồn tại.' });
  } catch (err) {
    console.error('[Bridge] Unhandled error:', err);
    writeBridgeLog('ERROR', `UNHANDLED: ${err && err.stack ? err.stack : err}`);
    sendJson(res, req, 500, { ok: false, error: 'Lỗi nội bộ máy chủ Bridge.' });
  }
});

// Enable generous HTTP/1.1 Keep-Alive timeouts so persistent Firefox fetch sockets avoid TCP handshake overhead
server.keepAliveTimeout = 60000;
server.headersTimeout = 65000;

server.on('error', (err) => {
  if (err && err.code === 'EADDRINUSE') {
    console.log(`[Bridge] Cong ${PORT} dang duoc su dung (Bridge da chay san). Thoat.`);
    process.exit(0);
  }
  console.error('[Bridge] Server error:', err);
  writeBridgeLog('ERROR', `SERVER_ERR: ${err && err.message ? err.message : err}`);
  process.exit(1);
});

if (require.main === module) {
  server.listen(PORT, HOST, async () => {
    const health = await getHealthInfo(false);
    writeBridgeLog(
      'INFO',
      `BRIDGE_STARTED v${BRIDGE_VERSION} http://${HOST}:${PORT} ytDlp=${health.hasYtDlp}(${health.ytDlpVersion}) ffmpeg=${health.ffmpegPath || health.hasFfmpeg} node=${NODE_EXEC_PATH}`
    );
    console.log('==========================================================');
    console.log(` SmartHover Local Companion Bridge v${BRIDGE_VERSION}`);
    console.log(` Listening  : http://${HOST}:${PORT}`);
    console.log(` Downloads  : ${DOWNLOADS_DIR}`);
    console.log(` Node JS    : ${NODE_EXEC_PATH}`);
    console.log(` yt-dlp     : ${health.hasYtDlp ? `OK (${health.ytDlpVersion})` : 'KHONG TIM THAY'}`);
    console.log(` ffmpeg     : ${health.hasFfmpeg ? `OK (${health.ffmpegPath || 'PATH'})` : 'KHONG TIM THAY'}`);
    console.log(` Log file   : ${LOG_FILE}`);
    console.log('==========================================================');
  });
}

module.exports = {
  BRIDGE_VERSION,
  DOWNLOADS_DIR,
  MIN_VALID_OUTPUT_BYTES,
  server,
  jobs,
  inFlightDownloads,
  remuxJobs,
  getJobsSnapshot,
  readLastLogLines,
  buildSafeOutputTemplate,
  buildYtDlpArgs,
  sanitizeWindowsFilenamePart,
  mergeByteRanges,
  computeCoveredBytes,
  stripFakeTsHeader,
  convertCookieStringToNetscape,
  createTempNetscapeCookieFile,
  isTikTokUrl,
  isFacebookUrl,
  verifyFinalOutputFile,
  resolveOutputFileWithIdFallback,
  normalizeDownloadInput,
  extractYouTubeEmbedMeta,
  extractVideoIdForResolver,
  classifyStructuredError,
  validatePathInsideDownloadsDir,
  resolveSafeDownloadsDir,
  getLastStderrLines,
};
