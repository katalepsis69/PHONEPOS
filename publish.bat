@echo off
setlocal EnableExtensions EnableDelayedExpansion
title TechParts POS - Stage Customer Build
rem Fast local staging channel: builds TechPartsPOS.exe, installer, and
rem checksum into publish\ for hand delivery. For full test + GitHub release
rem publishing, use publish-release.bat.
cd /d "%~dp0"

set "ARGS="
set "DRY_RUN=0"
set "NO_PAUSE=0"

:parse_args
if "%~1"=="" goto :args_done
if /i "%~1"=="--skip-tests"   (shift&goto :parse_args)
if /i "%~1"=="-s"             (shift&goto :parse_args)
if /i "%~1"=="--with-tests"   (set "ARGS=!ARGS! --with-tests"&shift&goto :parse_args)
if /i "%~1"=="-t"             (set "ARGS=!ARGS! --with-tests"&shift&goto :parse_args)
if /i "%~1"=="--no-installer" (set "ARGS=!ARGS! --no-installer"&shift&goto :parse_args)
if /i "%~1"=="--clean"        (set "ARGS=!ARGS! --clean"&shift&goto :parse_args)
if /i "%~1"=="-c"             (set "ARGS=!ARGS! --clean"&shift&goto :parse_args)
if /i "%~1"=="--dry-run"      (set "DRY_RUN=1"&shift&goto :parse_args)
if /i "%~1"=="-d"             (set "DRY_RUN=1"&shift&goto :parse_args)
if /i "%~1"=="--no-pause"     (set "NO_PAUSE=1"&shift&goto :parse_args)
if /i "%~1"=="--help" goto :show_help
if /i "%~1"=="-h" goto :show_help
if /i "%~1"=="-?" goto :show_help
if /i "%~1"=="/?" goto :show_help
echo [ERROR] Unknown option: %~1
goto :show_help

:args_done
echo ======================================================
echo   TechParts POS - Stage Customer Build
echo ======================================================
echo.

rem ---- Preflight -----------------------------------------------------------
where node >nul 2>&1
if not errorlevel 1 (
    set "NODE_BIN=node"
    goto :node_found
)
if exist "%ProgramFiles%\nodejs\node.exe" (
    set "NODE_BIN=%ProgramFiles%\nodejs\node.exe"
    goto :node_found
)
if exist "%ProgramFiles(x86)%\nodejs\node.exe" (
    set "NODE_BIN=%ProgramFiles(x86)%\nodejs\node.exe"
    goto :node_found
)
if exist "%LocalAppData%\Programs\node\node.exe" (
    set "NODE_BIN=%LocalAppData%\Programs\node\node.exe"
    goto :node_found
)
set "REASON=Node.js was not found. Install Node.js v22.5 or newer."
goto :fail

:node_found
"!NODE_BIN!" -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||(a===22&&b>=5)?0:1)"
if errorlevel 1 (
    for /f "delims=" %%V in ('"!NODE_BIN!" -v') do echo [ERROR] Detected Node.js %%V; v22.5.0 or newer is required.
    set "REASON=Node.js is too old for the SEA build."
    goto :fail
)

if not exist "node_modules\@tailwindcss\cli" (
    set "REASON=Dependencies are missing. Run npm install."
    goto :fail
)
if not exist "node_modules\postject" (
    set "REASON=Dependencies are missing. Run npm install."
    goto :fail
)
if not exist "package.json" (
    set "REASON=package.json was not found in the project directory."
    goto :fail
)

if "!DRY_RUN!"=="1" (
    echo [DRY RUN] Pre-flight checks passed successfully.
    "!NODE_BIN!" -e "console.log('Node: '+process.version);console.log('Package: v'+require('./package.json').version)"
    echo           Dependencies:    node_modules verified (@tailwindcss/cli, postject^)
    echo [DRY RUN] No tests, build, changelog, or staging changes were made.
    exit /b 0
)

rem Close running executables before replacing packaged files.
taskkill /f /im TechPartsPOS.exe >nul 2>&1
if not errorlevel 1 echo [*] Closed TechPartsPOS.exe
taskkill /f /im TechPartsPOS_update.exe >nul 2>&1
taskkill /f /im LicenseGenerator.exe >nul 2>&1
if not errorlevel 1 echo [*] Closed LicenseGenerator.exe

"!NODE_BIN!" "scripts\publish-local.js"!ARGS!
if errorlevel 1 (
    set "REASON=Staging build failed."
    goto :fail
)

echo   Customer executable: publish\TechPartsPOS-*.exe
echo   Checksum:            matching .sha256.txt file
echo   Installer:           dist\installer\TechPartsPOS-Setup-*.exe
echo.
echo   Do not distribute dist\; it may contain vendor-only files or live data.
echo.

if "!NO_PAUSE!"=="0" (
    echo %CMDCMDLINE% | "%SystemRoot%\System32\find.exe" /i """%~f0""" >nul
    if not errorlevel 1 pause
)
exit /b 0

:fail
echo.
echo ======================================================
echo [FAILED] !REASON!
echo ======================================================
if "!NO_PAUSE!"=="0" pause
exit /b 1

:show_help
echo TechParts POS - Stage Customer Build
echo Usage: publish.bat [options]
echo.
echo   -t, --with-tests    Run full test suite before building (off by default for speed).
echo   -s, --skip-tests    Skip tests (default behavior, kept for compatibility).
echo   --no-installer      Skip Inno Setup installer compilation (fastest).
echo   -c, --clean         Remove temporary build outputs before building.
echo   -d, --dry-run       Run preflight checks only.
echo   --no-pause          Suppress pause prompts.
echo   -h, --help          Show this help.
exit /b 0
