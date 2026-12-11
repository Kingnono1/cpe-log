"""程序资源目录与可写数据目录（CPELog 独立版）。"""

from __future__ import annotations

import os
import sys
from pathlib import Path

APP_NAME = "CPE-Log"


def is_frozen() -> bool:
    """是否运行在 PyInstaller 打包后的程序里。"""
    return bool(getattr(sys, "frozen", False))


def app_root() -> Path:
    """程序资源根目录。"""
    if is_frozen():
        return Path(getattr(sys, "_MEIPASS", Path(sys.executable).parent))
    return Path(__file__).resolve().parents[2]


def _portable() -> bool:
    """exe 旁边有 portable.flag 时，数据写在 exe 旁边。"""
    return is_frozen() and (Path(sys.executable).parent / "portable.flag").exists()


def data_root() -> Path:
    """可写数据根目录。

    优先级：
    1. CPE_LOG_DATA_DIR / CPE_DATA_DIR 环境变量
    2. CPE_DEV=1 -> 项目内 data_dev/
    3. 便携模式 -> exe 所在目录
    4. Windows -> %LOCALAPPDATA%\\CPE-Log
    5. Linux/macOS -> ~/.cpe-log
    """
    env = os.environ.get("CPE_LOG_DATA_DIR") or os.environ.get("CPE_DATA_DIR")
    if env:
        return Path(env).expanduser().resolve()

    if os.environ.get("CPE_DEV") == "1":
        return app_root() / "data_dev"

    if _portable():
        return Path(sys.executable).parent

    if sys.platform == "win32":
        base = Path(os.environ.get("LOCALAPPDATA", Path.home() / "AppData" / "Local"))
        return base / APP_NAME

    return Path.home() / ".cpe-log"


def env_path() -> Path:
    """运行期 .env 路径（用户数据目录）。"""
    return data_root() / ".env"


def resource_path(*parts: str) -> Path:
    """拼出程序资源路径。"""
    return app_root().joinpath(*parts)


def runtime_mode() -> str:
    """当前运行模式，用于界面徽标和日志。"""
    if is_frozen():
        return "portable" if _portable() else "packaged"
    if os.environ.get("CPE_DEV") == "1":
        return "dev"
    return "source"
