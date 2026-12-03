#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if ! command -v node >/dev/null 2>&1; then
  echo "[LỖI] Không tìm thấy Node.js trong PATH. Vui lòng cài Node.js trước." >&2
  exit 1
fi

echo "Đang khởi động SmartHover Companion Bridge tại http://127.0.0.1:17890 ..."
exec node "${SCRIPT_DIR}/server.js"
