@echo off
setlocal
chcp 65001 >nul
title SmartHover Bridge - Cai dat tu khoi dong

set "BRIDGE_DIR=%~dp0"
if "%BRIDGE_DIR:~-1%"=="\" set "BRIDGE_DIR=%BRIDGE_DIR:~0,-1%"

powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$ErrorActionPreference = 'Stop';" ^
  "$env:Path = [Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User');" ^
  "$bridgeDir = $env:BRIDGE_DIR;" ^
  "$serverJs = Join-Path $bridgeDir 'server.js';" ^
  "if (-not (Test-Path -LiteralPath $serverJs)) { throw ('Khong tim thay file: ' + $serverJs) };" ^
  "$nodeCmd = Get-Command node.exe -ErrorAction SilentlyContinue;" ^
  "if (-not $nodeCmd) { $nodeCmd = Get-Command node -ErrorAction SilentlyContinue };" ^
  "if (-not $nodeCmd) { throw 'Khong tim thay node.exe trong PATH. Vui long cai Node.js truoc.' };" ^
  "$nodePath = $nodeCmd.Source;" ^
  "$conhost = 'C:\Windows\System32\conhost.exe';" ^
  "$startupDir = [Environment]::GetFolderPath('Startup');" ^
  "$lnkPath = Join-Path $startupDir 'SmartHover Bridge.lnk';" ^
  "$argString = '--headless \"' + $nodePath + '\" \"' + $serverJs + '\"';" ^
  "$shell = New-Object -ComObject WScript.Shell;" ^
  "$shortcut = $shell.CreateShortcut($lnkPath);" ^
  "$shortcut.TargetPath = $conhost;" ^
  "$shortcut.Arguments = $argString;" ^
  "$shortcut.WorkingDirectory = $bridgeDir;" ^
  "$shortcut.WindowStyle = 7;" ^
  "$shortcut.Description = 'SmartHover Media Downloader Local Companion Bridge (Auto-Start)';" ^
  "$shortcut.Save();" ^
  "Write-Host '[OK] Da tao shortcut tu khoi dong:' $lnkPath;" ^
  "Write-Host '     Target :' $conhost;" ^
  "Write-Host '     Args   :' $argString;" ^
  "$portOpen = $false;" ^
  "try {" ^
  "  $tcp = New-Object System.Net.Sockets.TcpClient;" ^
  "  $ar = $tcp.BeginConnect('127.0.0.1', 17890, $null, $null);" ^
  "  if ($ar.AsyncWaitHandle.WaitOne(350, $false) -and $tcp.Connected) { $portOpen = $true };" ^
  "  $tcp.Close();" ^
  "} catch { $portOpen = $false };" ^
  "if ($portOpen) {" ^
  "  Write-Host '[INFO] Cong 17890 da co tien trinh dang lang nghe - bo qua khoi chay trung.';" ^
  "} else {" ^
  "  Write-Host '[INFO] Dang khoi chay ngam SmartHover Bridge ngay lap tuc...';" ^
  "  Start-Process -FilePath $conhost -ArgumentList $argString -WorkingDirectory $bridgeDir -WindowStyle Hidden;" ^
  "  Start-Sleep -Milliseconds 900;" ^
  "  try {" ^
  "    $health = Invoke-RestMethod -Uri 'http://127.0.0.1:17890/health' -TimeoutSec 3;" ^
  "    Write-Host ('[OK] Bridge v' + $health.version + ' dang chay ngam tai http://127.0.0.1:17890 (yt-dlp=' + $health.hasYtDlp + ', ffmpeg=' + $health.hasFfmpeg + ')');" ^
  "  } catch {" ^
  "    Write-Host '[CANH BAO] Da gui lenh chay ngam nhung chua nhan phan hoi /health. Thu mo Popup kiem tra lai.';" ^
  "  };" ^
  "}"

if errorlevel 1 (
  echo.
  echo [LOI] Cai dat tu khoi dong that bai.
)

echo.
pause
endlocal
