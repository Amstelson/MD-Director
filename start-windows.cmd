@echo off
rem Runs MD Director on this PC for testing. Close the window to stop it.
rem Needs node.exe and go2rtc.exe in the .tools folder next to this file.
title MD Director
cd /d "%~dp0"
if not defined PORT set PORT=8420
set "GO2RTC_PATH=%~dp0.tools\go2rtc.exe"
if not exist ".tools\node.exe" echo Missing .tools\node.exe & pause & exit /b 1
if not exist ".tools\go2rtc.exe" echo Missing .tools\go2rtc.exe & pause & exit /b 1

curl.exe -s -f -m 2 http://localhost:%PORT%/api/health >nul 2>&1
if not errorlevel 1 (
  echo MD Director is already running. Opening it in the browser.
  if not defined NO_BROWSER start "" http://localhost:%PORT%
  exit /b 0
)

echo Keep this window open while you use MD Director. Close it to stop.
echo.
if not defined NO_BROWSER start "" /b cmd /c "ping -n 4 127.0.0.1 >nul & start http://localhost:%PORT%"
".tools\node.exe" server\index.js
echo.
echo MD Director has stopped.
if not defined NO_BROWSER pause
