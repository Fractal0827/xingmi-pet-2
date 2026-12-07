@echo off
setlocal
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0package.ps1" -Variant All
if errorlevel 1 (
    echo [ERROR] Release packaging failed.
    pause
    exit /b 1
)
echo.
echo [OK] Release packages ready in dist\
pause
