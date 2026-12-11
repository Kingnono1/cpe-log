@echo off
setlocal

set "ROOT=%~dp0"
if "%ROOT:~-1%"=="\" set "ROOT=%ROOT:~0,-1%"
set "WSL_ROOT=%ROOT:\=/%"
set "WSL_ROOT=/mnt/%WSL_ROOT:~0,1%/%WSL_ROOT:~3%"

for %%A in (a b c d e f g h i j k l m n o p q r s t u v w x y z) do (
    call set "WSL_ROOT=%%WSL_ROOT:/mnt/%%A/=/mnt/%%A/%%"
)

echo [DEB] Building in WSL Debian 11 chroot...
wsl -d Ubuntu -u root bash -lc "cd '%WSL_ROOT%' && bash packaging/build_deb_chroot.sh"
if errorlevel 1 (
    echo [ERR] deb build failed.
    pause
    exit /b 1
)

echo [OK] Check ..\release\linux folder.
pause
