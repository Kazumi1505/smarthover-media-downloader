#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const DIST_DIR = path.join(ROOT, 'dist');
const OUT_XPI = path.join(DIST_DIR, 'smarthover-media-downloader.xpi');

const EXTENSION_FILES = [
  'manifest.json',
  'background.js',
  'content.js',
  'page-hook.js',
  'popup.html',
  'popup.css',
  'popup.js',
  'm3u8.html',
  'm3u8.js',
  'icons/icon-16.png',
  'icons/icon-32.png',
  'icons/icon-48.png',
  'icons/icon-128.png',
];

function main() {
  for (const rel of EXTENSION_FILES) {
    const full = path.join(ROOT, rel);
    if (!fs.existsSync(full)) {
      console.error(`[build] Missing required extension file: ${rel}`);
      process.exit(1);
    }
  }

  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
  fs.mkdirSync(DIST_DIR, { recursive: true });
  if (fs.existsSync(OUT_XPI)) {
    fs.unlinkSync(OUT_XPI);
  }

  if (process.platform === 'win32') {
    const fileListArg = EXTENSION_FILES.join('|');
    const psScript = [
      'Add-Type -AssemblyName System.IO.Compression.FileSystem;',
      `$root = $env:SH_BUILD_ROOT;`,
      `$out = $env:SH_BUILD_OUT;`,
      `$rels = $env:SH_BUILD_FILES -split '\\|';`,
      `$zip = [System.IO.Compression.ZipFile]::Open($out, 'Create');`,
      'try {',
      '  foreach ($r in $rels) {',
      '    $src = Join-Path $root $r;',
      '    [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $src, $r, "Optimal") | Out-Null;',
      '  }',
      '} finally { $zip.Dispose() }',
    ].join(' ');

    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
      stdio: 'inherit',
      env: {
        ...process.env,
        SH_BUILD_ROOT: ROOT,
        SH_BUILD_OUT: OUT_XPI,
        SH_BUILD_FILES: fileListArg,
      },
    });
  } else {
    execFileSync('zip', ['-q', '-9', OUT_XPI, ...EXTENSION_FILES], {
      cwd: ROOT,
      stdio: 'inherit',
    });
  }

  const stat = fs.statSync(OUT_XPI);
  console.log(
    `[build] Packaged ${EXTENSION_FILES.length} files -> ${path.relative(ROOT, OUT_XPI)} (v${manifest.version}, ${(stat.size / 1024).toFixed(1)} KB)`
  );
}

main();
