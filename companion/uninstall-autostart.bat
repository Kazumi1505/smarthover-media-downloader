@echo off
setlocal
chcp 65001 >nul
title SmartHover Bridge - Go bo tu khoi dong

set "BRIDGE_DIR=%~dp0"
if "%BRIDGE_DIR:~-1%"=="\" set "BRIDGE_DIR=%BRIDGE_DIR:~0,-1%"

powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$ErrorActionPreference = 'Continue';" ^
  "$bridgeDir = $env:BRIDGE_DIR;" ^
  "$serverJs = Join-Path $bridgeDir 'server.js';" ^
  "$startupDir = [Environment]::GetFolderPath('Startup');" ^
  "$lnkPath = Join-Path $startupDir 'SmartHover Bridge.lnk';" ^
  "if (Test-Path -LiteralPath $lnkPath) {" ^
  "  Remove-Item -LiteralPath $lnkPath -Force;" ^
  "  Write-Host '[OK] Da xoa shortcut tu khoi dong:' $lnkPath;" ^
  "} else {" ^
  "  Write-Host '[INFO] Khong tim thay shortcut trong Startup:' $lnkPath;" ^
  "};" ^
  "$stopped = 0;" ^
  "$procs = Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" -ErrorAction SilentlyContinue;" ^
  "foreach ($p in $procs) {" ^
  "  if ($p.CommandLine -and ($p.CommandLine.IndexOf($serverJs, [System.StringComparison]::OrdinalIgnoreCase) -ge 0)) {" ^
  "    try {" ^
  "      Stop-Process -Id $p.ProcessId -Force -ErrorAction Stop;" ^
  "      Write-Host ('[OK] Da tat tien trinh ngam server.js (PID ' + $p.ProcessId + ')');" ^
  "      $stopped++;" ^
  "    } catch {" ^
  "      Write-Host ('[CANH BAO] Khong the tat PID ' + $p.ProcessId + ': ' + $_.Exception.Message);" ^
  "    };" ^
  "  };" ^
  "};" ^
  "if ($stopped -eq 0) {" ^
  "  $conn = Get-NetTCPConnection -LocalAddress '127.0.0.1' -LocalPort 17890 -State Listen -ErrorAction SilentlyContinue;" ^
  "  foreach ($c in $conn) {" ^
  "    $owner = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $c.OwningProcess) -ErrorAction SilentlyContinue;" ^
  "    if ($owner -and $owner.Name -ieq 'node.exe' -and $owner.CommandLine -match 'server\.js') {" ^
  "      Stop-Process -Id $owner.ProcessId -Force -ErrorAction SilentlyContinue;" ^
  "      Write-Host ('[OK] Da tat tien trinh Bridge tren cong 17890 (PID ' + $owner.ProcessId + ')');" ^
  "      $stopped++;" ^
  "    };" ^
  "  };" ^
  "};" ^
  "if ($stopped -eq 0) {" ^
  "  Write-Host '[INFO] Khong co tien trinh server.js nao dang chay ngam.';" ^
  "}"

echo.
pause
endlocal
