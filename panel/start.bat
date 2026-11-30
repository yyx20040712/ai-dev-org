@echo off
rem Use the same Node launcher as start.sh. Optional arg 1: port (default 8787).
rem Set DT_PANEL_NOBROWSER=1 or pass --no-browser to skip opening the browser.
setlocal
if not defined TROUPE_NODE set "TROUPE_NODE=node"
if exist "%TROUPE_NODE%" goto resolve
where "%TROUPE_NODE%" >nul 2>nul || (
  echo Node.js not found: %TROUPE_NODE% 1>&2
  exit /b 1
)

:resolve
set "ENTRY=%~dp0..\src\panel-launcher.mjs"
if exist "%ENTRY%" goto launch
if not defined ZCODE_PLUGIN_ROOT goto claude
set "ENTRY=%ZCODE_PLUGIN_ROOT%\src\panel-launcher.mjs"
if exist "%ENTRY%" goto launch

:claude
if not defined CLAUDE_PLUGIN_ROOT goto missing
set "ENTRY=%CLAUDE_PLUGIN_ROOT%\src\panel-launcher.mjs"
if exist "%ENTRY%" goto launch

:missing
echo DevTroupe launcher not found. Run panel\start.bat from the installed plugin copy. 1>&2
exit /b 1

:launch
"%TROUPE_NODE%" "%ENTRY%" %*
exit /b %errorlevel%
