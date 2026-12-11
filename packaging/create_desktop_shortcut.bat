@echo off
chcp 65001 >nul
setlocal

set "APP_DIR=%~dp0"
if "%APP_DIR:~-1%"=="\" set "APP_DIR=%APP_DIR:~0,-1%"
set "EXE_PATH=%APP_DIR%\CPE-Log.exe"

if not exist "%EXE_PATH%" (
    echo [错误] 未在当前目录找到 CPE-Log.exe：
    echo        %EXE_PATH%
    pause
    exit /b 1
)

set "CPE_SHORTCUT_DIR=%APP_DIR%"
powershell -NoProfile -ExecutionPolicy Bypass -Command "$dir = $env:CPE_SHORTCUT_DIR; $exe = Join-Path $dir 'CPE-Log.exe'; $ico = Join-Path $dir '_internal\assets\icon.ico'; $desktop = [Environment]::GetFolderPath('Desktop'); $lnkPath = Join-Path $desktop 'CPELog.lnk'; $ws = New-Object -ComObject WScript.Shell; $sc = $ws.CreateShortcut($lnkPath); $sc.TargetPath = $exe; $sc.WorkingDirectory = $dir; $sc.IconLocation = $(if (Test-Path $ico) { $ico } else { \"$exe,0\" }); $sc.Description = 'CPELog'; $sc.Save(); Write-Host ('[完成] 已创建桌面快捷方式：' + $lnkPath)"

if errorlevel 1 (
    echo [错误] 创建桌面快捷方式失败。
    pause
    exit /b 1
)

pause
exit /b 0
