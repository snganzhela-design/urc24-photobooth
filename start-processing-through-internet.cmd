@echo off
setlocal
cd /d "%~dp0"
set "TAILSCALE_EXE=tailscale.exe"
if exist "%ProgramFiles%\Tailscale\tailscale.exe" set "TAILSCALE_EXE=%ProgramFiles%\Tailscale\tailscale.exe"
if not defined PHOTO_PROCESSOR_PORT set "PHOTO_PROCESSOR_PORT=3778"
set "PHOTO_PROCESSOR_TAILSCALE_IP="
for /f "delims=" %%A in ('call "%TAILSCALE_EXE%" ip -4 2^>nul') do set "PHOTO_PROCESSOR_TAILSCALE_IP=%%A"
if not defined PHOTO_PROCESSOR_TAILSCALE_IP (
  echo Sign in to Tailscale on this computer and try again.
  pause
  exit /b 1
)
"%TAILSCALE_EXE%" serve --bg "--tcp=%PHOTO_PROCESSOR_PORT%" "tcp://127.0.0.1:%PHOTO_PROCESSOR_PORT%"
if errorlevel 1 (
  echo Could not start private Tailscale forwarding.
  pause
  exit /b 1
)
call "%~dp0start-processing.cmd" "%~1"
set "RESULT=%errorlevel%"
"%TAILSCALE_EXE%" serve "--tcp=%PHOTO_PROCESSOR_PORT%" off >nul 2>nul
if not "%RESULT%"=="0" pause
exit /b %RESULT%
