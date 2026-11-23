@echo off
setlocal
cd /d "%~dp0"
title LifeInvader Ads
where node >nul 2>nul
if errorlevel 1 (
    echo Node.js is required. Install Node.js 24.14 or newer from https://nodejs.org/
    pause
    exit /b 1
)
node scripts\start-local.cjs %*
if errorlevel 1 (
    echo.
    echo The app could not start. See the error above.
    pause
    exit /b 1
)
endlocal
