@echo off
setlocal EnableExtensions
cd /d "%~dp0"
title CSQAQ Radar
if not defined PORT set "PORT=8787"

where node >nul 2>nul
if errorlevel 1 (
  echo [CSQAQ Radar] Node.js was not found.
  echo [CSQAQ Radar] Please install Node.js 22.13 or newer from https://nodejs.org/
  echo.
  pause
  exit /b 1
)

if not exist "%~dp0src\server.mjs" (
  echo [CSQAQ Radar] src\server.mjs was not found. Please keep this folder intact.
  pause
  exit /b 1
)

node "%~dp0src\ping.mjs" >nul 2>nul
if not errorlevel 1 (
  echo [CSQAQ Radar] The dashboard is already running at http://127.0.0.1:%PORT%
  echo [CSQAQ Radar] Opening it in your default browser...
  rundll32.exe url.dll,FileProtocolHandler "http://127.0.0.1:%PORT%"
  exit /b 0
)

echo.
echo [CSQAQ Radar] Starting local dashboard: http://127.0.0.1:%PORT%
echo [CSQAQ Radar] Your browser should open automatically.
echo [CSQAQ Radar] If it does not open, please visit http://127.0.0.1:%PORT% manually.
echo [CSQAQ Radar] Keep this window open while using the dashboard. Press Ctrl+C to stop.
echo.
node "%~dp0src\server.mjs"
set "EXITCODE=%ERRORLEVEL%"
echo.
echo [CSQAQ Radar] Server stopped (exit code %EXITCODE%).
echo [CSQAQ Radar] If this is an error, read the message above and run this file again.
pause
endlocal
