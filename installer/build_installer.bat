@echo off
setlocal
chcp 65001 >nul
rem PDF Studio one-click installer build (double-click friendly).
rem All arguments are forwarded to build_installer.ps1, e.g.:
rem   build_installer.bat -SkipTests -SkipSmoke
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0build_installer.ps1" %*
set "EXITCODE=%ERRORLEVEL%"
echo.
if not "%EXITCODE%"=="0" (
  echo [PDF Studio] Build FAILED ^(exit code %EXITCODE%^). See the messages above.
) else (
  echo [PDF Studio] Build finished successfully.
)
if not defined PDFSTUDIO_BUILD_NOPAUSE pause
exit /b %EXITCODE%
