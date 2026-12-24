@echo off
chcp 65001 >nul
setlocal EnableExtensions
cd /d "%~dp0"
title PDF Studio

set "VENV_PY=.venv\Scripts\python.exe"

if exist "%VENV_PY%" goto check_version

echo [PDF Studio] First run: looking for Python 3.12...
set "BOOTSTRAP="
where py >nul 2>nul
if errorlevel 1 goto try_python
py -3.12 -c "import sys; raise SystemExit(0 if sys.version_info.major == 3 and sys.version_info.minor == 12 else 1)" >nul 2>nul
if not errorlevel 1 set "BOOTSTRAP=py -3.12"
if defined BOOTSTRAP goto create_venv

:try_python
where python >nul 2>nul
if errorlevel 1 goto no_python
python -c "import sys; raise SystemExit(0 if sys.version_info.major == 3 and sys.version_info.minor == 12 else 1)" >nul 2>nul
if not errorlevel 1 set "BOOTSTRAP=python"
if not defined BOOTSTRAP goto no_python

:create_venv
echo [PDF Studio] Creating virtual environment with %BOOTSTRAP% ...
%BOOTSTRAP% -m venv .venv
if errorlevel 1 goto venv_failed
if not exist "%VENV_PY%" goto venv_failed

:check_version
if not exist "%VENV_PY%" goto venv_failed
"%VENV_PY%" -c "import sys; raise SystemExit(0 if sys.version_info.major == 3 and sys.version_info.minor == 12 else 1)" >nul 2>nul
if errorlevel 1 goto wrong_version

set "NEED_INSTALL=0"
"%VENV_PY%" -c "import importlib.util as u; mods=['fastapi','uvicorn','python_multipart','webview','pymupdf','PIL','img2pdf','pdf2docx','pptx','docx','rapidocr_onnxruntime','onnxruntime','win32com','pytest','httpx']; raise SystemExit(1 if any(u.find_spec(m) is None for m in mods) else 0)" >nul 2>nul
if errorlevel 1 set "NEED_INSTALL=1"
if "%NEED_INSTALL%"=="0" goto launch

echo [PDF Studio] Installing missing dependencies. The first install may take a few minutes...
"%VENV_PY%" -m pip install --upgrade pip
"%VENV_PY%" -m pip install -r requirements.txt
if errorlevel 1 goto install_failed

:launch
echo [PDF Studio] Starting desktop application...
"%VENV_PY%" app.py %*
set "APP_EXIT=%ERRORLEVEL%"
if "%APP_EXIT%"=="0" goto finish
echo.
echo [PDF Studio] Application exited with code %APP_EXIT%.
echo [PDF Studio] Run ".venv\Scripts\python.exe app.py --web --no-browser" to see console errors.
pause

:finish
endlocal & exit /b %APP_EXIT%

:no_python
echo [PDF Studio] Python 3.12 was not found.
echo Please install Python 3.12 and enable "Add python.exe to PATH", then run this script again.
pause
endlocal & exit /b 1

:venv_failed
echo [PDF Studio] Could not create or find the virtual environment.
echo Check your Python 3.12 installation and folder write permissions.
pause
endlocal & exit /b 1

:wrong_version
echo [PDF Studio] The existing .venv is not a Python 3.12 environment.
echo Close any program using it, delete the .venv folder in this project, and run run.bat again.
pause
endlocal & exit /b 1

:install_failed
echo [PDF Studio] Dependency installation failed.
echo Check your network connection, pip configuration or Python 3.12 environment.
pause
endlocal & exit /b 1
