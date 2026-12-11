#!/usr/bin/env bash
# 构建 Ubuntu / Debian 安装包（在 Linux 或 WSL 中执行）。
#
# 重要：PyInstaller 会把构建机的 glibc 要求带进产物。
# 在 Ubuntu 24.04（glibc 2.38）或 22.04（2.35）上构建的包，无法在
# Ubuntu 20.04（2.31）上启动；dpkg 会直接报 libc6 依赖不满足。
# 默认要求在 glibc <= 2.31 的构建环境中执行（推荐 Debian 11，Python 3.9）。
# 这样产物可在 Ubuntu 20.04+ / Debian 11+ 上运行。
#
# 一次性依赖（Debian 11）：
#   sudo apt install -y python3 python3-venv python3-pip dpkg-dev binutils libpython3.9
#   python3 -m pip install --upgrade pip
#   python3 -m pip install --user \
#       pyinstaller fastapi "uvicorn[standard]" httpx pydantic pydantic-settings \
#       loguru python-multipart pycryptodome pywebview eval_type_backport 
#
# 用法：
#   bash packaging/build_deb.sh
#   ALLOW_NEW_GLIBC=1 bash packaging/build_deb.sh   # 明确只给新系统用

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
VERSION="$(tr -d '\r' < "$ROOT/VERSION" | head -n1)"
WORK="${TMPDIR:-/tmp}/cpebuild"
DIST="$WORK/dist"
DEBROOT="$WORK/debroot"
OUT="$ROOT/../release/linux"
ARCH="$(dpkg --print-architecture)"
GLIBC_BUILD="$(getconf GNU_LIBC_VERSION 2>/dev/null | awk '{print $2}')"
GLIBC_BUILD="${GLIBC_BUILD:-2.31}"

echo "[DEB] CPE-Log $VERSION ($ARCH)"
echo "[DEB] 构建机 glibc: $GLIBC_BUILD"

if dpkg --compare-versions "$GLIBC_BUILD" gt "2.31"; then
    echo "[WARN] 当前构建机的 glibc 高于兼容基线 2.31。"
    echo "[WARN] 产物将无法在 Ubuntu 20.04 / Debian 11 上安装或启动。"
    if [ "${ALLOW_NEW_GLIBC:-0}" != "1" ]; then
        echo "[ERR] 已中止。请改用 Debian 11 构建，或设置 ALLOW_NEW_GLIBC=1。"
        exit 1
    fi
fi

rm -rf "$WORK"

# pywebview 6.x 默认调用 WebKit2 4.1 API；Ubuntu 20.04 只有 4.0。
# 这里在 PyInstaller 收集源码前打上兼容补丁。
python3 "$ROOT/packaging/patch_pywebview.py"

python3 -m PyInstaller --noconfirm --clean --onedir --name CPE-Log \
    --paths "$ROOT/src" \
    --additional-hooks-dir "$ROOT/packaging/hooks" \
    --collect-submodules uvicorn \
    --collect-submodules webview \
    --collect-submodules gi \
    --hidden-import webview.platforms.gtk \
    --hidden-import gi \
    --hidden-import gi.repository.Gtk \
    --hidden-import gi.repository.Gdk \
    --hidden-import gi.repository.Gio \
    --hidden-import gi.repository.GLib \
    --hidden-import gi.repository.WebKit2 \
    --hidden-import gi.repository.JavaScriptCore \
    --hidden-import gi.repository.Soup \
    --exclude-module PyQt5 --exclude-module PyQt6 --exclude-module PySide2 --exclude-module PySide6 \
    --add-data "$ROOT/web:web" \
    --add-data "$ROOT/assets:assets" \
    --add-data "$ROOT/VERSION:." \
    --distpath "$DIST" --workpath "$WORK/work" --specpath "$WORK/spec" \
    "$ROOT/src/app/desktop.py"

mkdir -p "$DEBROOT/DEBIAN" "$DEBROOT/opt" "$DEBROOT/usr/bin" \
         "$DEBROOT/usr/share/applications" \
         "$DEBROOT/usr/share/icons/hicolor/256x256/apps"

cp -a "$DIST/CPE-Log" "$DEBROOT/opt/CPE-Log"
cp "$ROOT/assets/icon.png" "$DEBROOT/usr/share/icons/hicolor/256x256/apps/CPE-Log.png"

# 麒麟（Kylin/UKUI）等桌面在应用菜单、任务栏、桌面会按不同尺寸查图标，
# 只放 256x256 一个尺寸时部分尺寸位会回退成空白/默认图标。
# 这里把图标铺到 hicolor 的常用尺寸目录；图标系统会按需缩放，
# 关键是各尺寸目录都有注册名 CPE-Log.png，避免「图标消失」。
#
# 桌面与任务栏统一用同一张「白底 THZJ 通号紫金」完整 logo：
# icon-<sz>.png 由 scripts/flatten_icons.py 从 icon.png（256）缩放生成，
# 全部为不透明 RGB（纯白底），保证桌面/菜单/任务栏显示一致、无透明底色。
for sz in 16 24 32 48 64 128; do
    mkdir -p "$DEBROOT/usr/share/icons/hicolor/${sz}x${sz}/apps"
    if [ -f "$ROOT/assets/icon-${sz}.png" ]; then
        cp "$ROOT/assets/icon-${sz}.png" "$DEBROOT/usr/share/icons/hicolor/${sz}x${sz}/apps/CPE-Log.png"
    else
        cp "$ROOT/assets/icon.png" "$DEBROOT/usr/share/icons/hicolor/${sz}x${sz}/apps/CPE-Log.png"
    fi
done

# 不用符号链接做入口：包装脚本负责把启动失败写进日志并弹窗提示，
# 否则 GLIBC 不匹配/没有浏览器时用户只会看到「点了没反应」。
cat > "$DEBROOT/usr/bin/CPE-Log" <<'EOF'
#!/bin/bash
# CPE Tracker 启动包装：任何启动失败都要在日志里留下证据。
APP="/opt/CPE-Log/CPE-Log"
# 强制切到程序目录：桌面图标启动时工作目录可能是 $HOME 或桌面，
# 任何相对路径（如日志库自定义目录）都不应被解析到桌面。
cd /opt/CPE-Log || true
STATE_DIR="${XDG_STATE_HOME:-$HOME/.local/state}/CPE-Log"
if ! mkdir -p "$STATE_DIR" 2>/dev/null; then
    STATE_DIR="${TMPDIR:-/tmp}"
fi
LOG="$STATE_DIR/launcher.log"

show_error() {
    local code="$1"
    local msg
    msg="CPE Tracker 启动失败（退出码 $code）。

$(tail -n 15 "$LOG" 2>/dev/null | sed -e 's/\x1b\[[0-9;]*m//g')

完整日志：$LOG"
    if command -v zenity >/dev/null 2>&1; then
        zenity --error --title="CPE Tracker" --width=620 --text="$msg" >/dev/null 2>&1 && return
    fi
    if command -v kdialog >/dev/null 2>&1; then
        kdialog --title "CPE Tracker" --error "$msg" >/dev/null 2>&1 && return
    fi
    if command -v xmessage >/dev/null 2>&1; then
        xmessage -center "$msg" >/dev/null 2>&1 && return
    fi
    if command -v notify-send >/dev/null 2>&1; then
        notify-send -a "CPE Tracker" "启动失败" "$msg" >/dev/null 2>&1
    fi
}

{
    echo "==== $(date -Is) CPE-Log $* ===="
} >> "$LOG" 2>/dev/null || true

# 麒麟（Kylin/UKUI）把图标缩略图缓存在 ~/.cache/ukui/icons，损坏后新图标
# 不显示（表现为「图标消失」）。以当前用户身份启动时清一次，成本极低，
# 比 postinst（root 身份，只能清 root 自己的）更有效。
if [ -d "$HOME/.cache/ukui/icons" ]; then
    rm -rf "$HOME/.cache/ukui/icons" 2>/dev/null || true
fi

if [ -t 1 ]; then
    "$APP" "$@" 2>&1 | tee -a "$LOG"
    rc=${PIPESTATUS[0]}
else
    "$APP" "$@" >> "$LOG" 2>&1
    rc=$?
fi

if [ "$rc" -ne 0 ]; then
    show_error "$rc"
fi
exit "$rc"
EOF
chmod 0755 "$DEBROOT/usr/bin/CPE-Log"

cat > "$DEBROOT/usr/share/applications/CPE-Log.desktop" <<'EOF'
[Desktop Entry]
Type=Application
Name=CPELog
Name[zh_CN]=CPELog
Comment=CPE 路测轨迹与信号质量记录
Comment[zh_CN]=CPE 路测轨迹与信号质量记录
Exec=/usr/bin/CPE-Log
TryExec=/usr/bin/CPE-Log
Icon=CPE-Log
Terminal=false
StartupNotify=true
Path=/opt/CPE-Log
Categories=Utility;Network;
Keywords=CPE;RSRP;SINR;路测;轨迹;
EOF

cat > "$DEBROOT/DEBIAN/postinst" <<'EOF'
#!/bin/sh
set -e
if command -v update-desktop-database >/dev/null 2>&1; then
    update-desktop-database -q /usr/share/applications || true
fi
if command -v gtk-update-icon-cache >/dev/null 2>&1; then
    gtk-update-icon-cache -q -t -f /usr/share/icons/hicolor || true
fi
# 麒麟（Kylin/UKUI）用独立的图标缩略图缓存，损坏后新图标永远不显示。
# 升级安装时清掉它，让新图标立即生效，避免「图标消失」。
if [ -d "$HOME/.cache/ukui/icons" ] || [ -d "/root/.cache/ukui/icons" ]; then
    rm -rf "$HOME/.cache/ukui/icons" /root/.cache/ukui/icons 2>/dev/null || true
fi

# ---- 桌面快捷方式：安装/更新后（重新）创建 ----
# postinst 以 root 运行，真实用户通过 PKEXEC_UID（pkexec 提权）或 SUDO_USER
# （sudo 提权）拿到；桌面目录用 xdg-user-dir DESKTOP 定位（兼容中文「桌面」）。
REAL_USER="${SUDO_USER:-}"
REAL_UID="${PKEXEC_UID:-}"
if [ -z "$REAL_USER" ] && [ -n "$REAL_UID" ]; then
    REAL_USER="$(getent passwd "$REAL_UID" 2>/dev/null | cut -d: -f1)"
fi
# 兜底：拿不到真实用户时，尝试第一个非 root 的登录用户
if [ -z "$REAL_USER" ] || [ "$REAL_USER" = "root" ]; then
    REAL_USER="$(getent passwd | awk -F: '$3 >= 1000 && $3 < 65534 {print $1; exit}')"
fi

create_desktop_link() {
    # 本函数整体用子 shell 隔离：桌面快捷方式属于「尽力而为」，任何一步失败
    # 都绝不能导致安装失败（否则 dpkg 会报「无法安装或删除软件」）。
    (
        [ -z "$REAL_USER" ] && exit 0
        REAL_HOME="$(getent passwd "$REAL_USER" 2>/dev/null | cut -d: -f6)"
        [ -z "$REAL_HOME" ] && exit 0
        # 用真实用户身份查桌面目录（XDG 标准，兼容中文桌面）
        DESK_DIR="$(su "$REAL_USER" -s /bin/sh -c 'xdg-user-dir DESKTOP 2>/dev/null' 2>/dev/null || true)"
        if [ -z "$DESK_DIR" ] || [ ! -d "$DESK_DIR" ]; then
            DESK_DIR="$REAL_HOME/Desktop"
        fi
        [ -d "$DESK_DIR" ] || mkdir -p "$DESK_DIR" 2>/dev/null || exit 0
        # 删除旧快捷方式再重建（覆盖更新场景）
        rm -f "$DESK_DIR/CPE-Log.desktop" 2>/dev/null || true
        cp -f /usr/share/applications/CPE-Log.desktop "$DESK_DIR/CPE-Log.desktop" 2>/dev/null || true
        chmod 0755 "$DESK_DIR/CPE-Log.desktop" 2>/dev/null || true
        chown "$REAL_USER" "$DESK_DIR/CPE-Log.desktop" 2>/dev/null || true
        # 部分桌面（GNOME）对 .desktop 需要「允许启动」标记
        gio set "$DESK_DIR/CPE-Log.desktop" metadata::trusted true 2>/dev/null || true
    ) || true
}
create_desktop_link

# ---- 首次安装时生成默认 .env（含更新代理默认值）----
# 目的：让「检查更新」开箱即用。图形界面从桌面图标启动读不到终端代理变量，
# 故给用户预置一个带 UPDATE_PROXY=http://127.0.0.1:7890 的 .env（Clash 默认端口）。
# 仅当用户数据目录还没有 .env 时才创建（绝不覆盖用户已有配置，保留其修改）。
(
    [ -z "$REAL_USER" ] && exit 0
    REAL_HOME="$(getent passwd "$REAL_USER" 2>/dev/null | cut -d: -f6)"
    [ -z "$REAL_HOME" ] && exit 0
    ENV_DIR="$REAL_HOME/.CPE-Log"
    ENV_FILE="$ENV_DIR/.env"
    if [ ! -f "$ENV_FILE" ]; then
        mkdir -p "$ENV_DIR" 2>/dev/null || exit 0
        cat > "$ENV_FILE" <<'ENVEOF'
# CPE-Log 配置（安装时自动生成，可自行修改）。
# 检查更新/下载所用的 HTTP 代理，默认 Clash 127.0.0.1:7890；
# 用别的代理软件或端口请改成你自己的；留空则自动回退系统代理/直连。
UPDATE_PROXY=http://127.0.0.1:7890
ENVEOF
        chown "$REAL_USER" "$ENV_DIR" "$ENV_FILE" 2>/dev/null || true
    fi
) || true

# CPE 的 log 服务器不能选端口时固定发 514/UDP；给主程序文件加低端口绑定能力。
if command -v setcap >/dev/null 2>&1; then
    setcap cap_net_bind_service=+ep /opt/CPE-Log/CPE-Log 2>/dev/null || true
fi
exit 0
EOF
chmod 0755 "$DEBROOT/DEBIAN/postinst"

# 卸载时清理桌面快捷方式（dpkg 只删包内文件，不会删 postinst 额外创建的桌面链接）
cat > "$DEBROOT/DEBIAN/postrm" <<'EOF'
#!/bin/sh
# 卸载时删除桌面快捷方式，避免桌面残留指向已卸载程序的失效图标。
# 用子 shell 隔离，失败绝不影响卸载流程。
(
    REAL_USER="${SUDO_USER:-}"
    REAL_UID="${PKEXEC_UID:-}"
    if [ -z "$REAL_USER" ] && [ -n "$REAL_UID" ]; then
        REAL_USER="$(getent passwd "$REAL_UID" 2>/dev/null | cut -d: -f1)"
    fi
    if [ -z "$REAL_USER" ] || [ "$REAL_USER" = "root" ]; then
        REAL_USER="$(getent passwd | awk -F: '$3 >= 1000 && $3 < 65534 {print $1; exit}')"
    fi
    [ -z "$REAL_USER" ] && exit 0
    REAL_HOME="$(getent passwd "$REAL_USER" 2>/dev/null | cut -d: -f6)"
    [ -z "$REAL_HOME" ] && exit 0
    DESK_DIR="$(su "$REAL_USER" -s /bin/sh -c 'xdg-user-dir DESKTOP 2>/dev/null' 2>/dev/null || true)"
    if [ -z "$DESK_DIR" ] || [ ! -d "$DESK_DIR" ]; then
        DESK_DIR="$REAL_HOME/Desktop"
    fi
    rm -f "$DESK_DIR/CPE-Log.desktop" 2>/dev/null || true
) || true
exit 0
EOF
chmod 0755 "$DEBROOT/DEBIAN/postrm"

SIZE="$(du -sk "$DEBROOT/opt/CPE-Log" | cut -f1)"
cat > "$DEBROOT/DEBIAN/control" <<EOF
Package: CPE-Log
Version: $VERSION
Section: utils
Priority: optional
Architecture: $ARCH
Maintainer: CPE Tracker <noreply@local>
Installed-Size: $SIZE
Depends: libc6 (>= $GLIBC_BUILD), libgcc-s1, libcap2-bin, xdg-utils, xdg-user-dirs, gir1.2-gtk-3.0, gir1.2-webkit2-4.0 | gir1.2-webkit2-4.1, libwebkit2gtk-4.0-37 | libwebkit2gtk-4.1-0, libgirepository-1.0-1
Recommends: zenity | kdialog, libnotify-bin, x11-utils
Description: CPE real-time drive-test tracker and syslog console
 Local web app for CPE drive-test tracking and syslog diagnosis:
 real-time UDP/TCP syslog, live AT/signal curves/replay, map tracks,
 and CSV/KML export.
 .
 Data is stored in ~/.CPE-Log. The UI opens in your default browser.
EOF

mkdir -p "$OUT"
dpkg-deb --build --root-owner-group "$DEBROOT" "$OUT/CPE-Log-$VERSION-$ARCH.deb"
echo "[DEB] done -> $OUT/CPE-Log-$VERSION-$ARCH.deb"
