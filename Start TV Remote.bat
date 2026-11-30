@echo off
title TV Remote
cd /d "%~dp0"

rem Get the latest version (if this folder came from GitHub)
if exist .git (
  where git >nul 2>nul && git pull --ff-only --quiet
)

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is needed. Install the LTS version from https://nodejs.org then run this again.
  pause
  exit /b
)

set "BROWSER=%ProgramFiles%\Google\Chrome\Application\chrome.exe"
if not exist "%BROWSER%" set "BROWSER=%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe"
if not exist "%BROWSER%" set "BROWSER=%LocalAppData%\Google\Chrome\Application\chrome.exe"
if not exist "%BROWSER%" set "BROWSER=%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe"

rem A separate "TV" browser profile: remote control only works on a non-default profile.
start "" "%BROWSER%" --remote-debugging-port=9222 --user-data-dir="%LocalAppData%\TVRemoteBrowser" --start-fullscreen --autoplay-policy=no-user-gesture-required --disable-renderer-backgrounding --disable-background-timer-throttling --disable-backgrounding-occluded-windows

node server.js
pause
