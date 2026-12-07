@echo off
setlocal
where node <nul >nul 2>nul
if not errorlevel 1 goto :use_path_node
if exist "%ProgramFiles%\nodejs\node.exe" goto :use_pf_node
if exist "%APPDATA%\Antigravity\bin\agy-node.cmd" goto :use_agy_node
if exist "%LOCALAPPDATA%\Programs\antigravity\Antigravity.exe" goto :use_agy_exe
exit /b 0

:use_path_node
node "%~dp0track_session.mjs"
exit /b %ERRORLEVEL%

:use_pf_node
"%ProgramFiles%\nodejs\node.exe" "%~dp0track_session.mjs"
exit /b %ERRORLEVEL%

:use_agy_node
call "%APPDATA%\Antigravity\bin\agy-node.cmd" "%~dp0track_session.mjs"
exit /b %ERRORLEVEL%

:use_agy_exe
set "ELECTRON_RUN_AS_NODE=1"
"%LOCALAPPDATA%\Programs\antigravity\Antigravity.exe" "%~dp0track_session.mjs"
exit /b %ERRORLEVEL%