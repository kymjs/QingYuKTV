@echo off
setlocal
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0build-tv-apk.ps1" %*
exit /b %ERRORLEVEL%
