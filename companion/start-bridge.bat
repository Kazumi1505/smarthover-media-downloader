@echo off
chcp 65001 >nul
title SmartHover Local Companion Bridge
cd /d "%~dp0"

where node >nul 2>&1
if errorlevel 1 (
    echo [LOI] Khong tim thay Node.js trong PATH. Vui long cai Node.js truoc.
    pause
    exit /b 1
)

echo Dang khoi dong SmartHover Companion Bridge tai http://127.0.0.1:17890 ...
node "%~dp0server.js"
if errorlevel 1 (
    echo.
    echo [LOI] Bridge da dung dot ngot. Kiem tra lai cong 17890 hoac Node.js.
    pause
)
