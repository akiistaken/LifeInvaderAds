@echo off
setlocal
cd /d "%~dp0"
echo Building LifeInvader.exe...
powershell -NoProfile -ExecutionPolicy Bypass -File "scripts\launcher\build.ps1"
if errorlevel 1 (
    echo.
    echo Build failed. See the error above.
    pause
    exit /b 1
)
echo.
echo Done. Double-click LifeInvader.exe to start the app.
pause
endlocal
