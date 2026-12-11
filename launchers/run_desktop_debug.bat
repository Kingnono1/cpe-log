@echo off
setlocal

set "ROOT=%~dp0.."
cd /d "%ROOT%"
set "PYTHONPATH=%CD%\src"
if not defined PORT set "PORT=8081"

python -m app.desktop %*
pause
