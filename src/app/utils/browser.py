"""打开系统默认浏览器，并在失败时给用户一个可见的提示。

Linux 下没有桌面窗口，程序只能依赖 ``xdg-open`` / ``gio`` / 浏览器可执行文件。
现场机器上这些命令未必齐全（最小安装、没有默认浏览器、从 root 启动等），
只调用一次 ``webbrowser.open`` 很容易出现「点了图标什么都没发生」。
这里按可靠性逐级尝试，并把最终 URL 用系统对话框/通知显示出来。
"""

from __future__ import annotations

import os
import shlex
import shutil
import subprocess
import sys
import webbrowser
from collections.abc import Iterator

from app.utils.logging import logger


def _popen_kwargs() -> dict[str, object]:
    """Popen 的跨平台参数：脱离当前会话，避免阻塞调用方。"""
    kwargs: dict[str, object] = {
        "stdin": subprocess.DEVNULL,
        "stdout": subprocess.DEVNULL,
        "stderr": subprocess.DEVNULL,
        "close_fds": True,
    }
    if os.name == "posix":
        kwargs["start_new_session"] = True
    else:
        kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    return kwargs


def _spawn(cmd: list[str], wait: float = 2.0) -> bool:
    """启动命令并短暂等待，判断它是否明显失败。

    浏览器进程正常会持续运行（wait 超时即视为成功）；命令不存在、参数错误
    或 xdg-open 找不到处理程序时通常会在 2 秒内以非零码退出。
    """
    try:
        proc = subprocess.Popen(cmd, **_popen_kwargs())  # noqa: S603
    except (OSError, ValueError) as exc:
        logger.debug(f"启动命令失败 {cmd!r}: {exc}")
        return False
    try:
        rc = proc.wait(timeout=wait)
    except subprocess.TimeoutExpired:
        return True
    if rc == 0:
        return True
    logger.debug(f"命令以退出码 {rc} 结束: {cmd!r}")
    return False


def _linux_candidates(url: str) -> Iterator[list[str]]:
    """按可靠性递降给出 Linux 下的打开命令。"""
    browser_env = os.environ.get("BROWSER", "")
    for entry in browser_env.split(os.pathsep):
        entry = entry.strip()
        if not entry:
            continue
        try:
            parts = shlex.split(entry.replace("%s", url))
        except ValueError:
            continue
        if parts:
            if url not in parts:
                parts.append(url)
            yield parts

    known = (
        ("xdg-open", [url]),
        ("gio", ["open", url]),
        ("sensible-browser", [url]),
        ("x-www-browser", [url]),
        ("firefox", [url]),
        ("firefox-esr", [url]),
        ("chromium", [url]),
        ("chromium-browser", [url]),
        ("google-chrome", [url]),
        ("google-chrome-stable", [url]),
        ("microsoft-edge", [url]),
        ("microsoft-edge-stable", [url]),
        ("brave-browser", [url]),
        ("opera", [url]),
    )
    for name, args in known:
        if shutil.which(name):
            yield [name, *args]


def open_url(url: str) -> bool:
    """用系统默认方式打开 URL。

    Args:
        url: 要打开的本地地址。

    Returns:
        True 表示至少成功发起了一个打开动作。
    """
    if sys.platform == "win32":
        # os.startfile 底层是 ShellExecuteW；在后台线程里若当前线程未初始化
        # COM 单元会直接抛 OSError，表现为「浏览器没开且日志无输出」。
        try:
            import ctypes

            ctypes.windll.ole32.CoInitializeEx(None, 0x2)  # COINIT_APARTMENTTHREADED
        except Exception as exc:  # noqa: BLE001
            logger.debug(f"CoInitializeEx 跳过: {exc}")

        try:
            os.startfile(url)  # noqa: S606
            logger.info(f"已打开浏览器: {url}")
            return True
        except OSError as exc:
            logger.debug(f"os.startfile 失败: {exc}")
        if _spawn(["cmd", "/c", "start", "", url], wait=1.5):
            logger.info(f"已打开浏览器(cmd start): {url}")
            return True

    elif sys.platform == "darwin":
        if _spawn(["open", url]):
            logger.info(f"已打开浏览器(open): {url}")
            return True

    else:
        for cmd in _linux_candidates(url):
            if _spawn(cmd):
                logger.info(f"已打开浏览器({cmd[0]}): {url}")
                return True

    # 最后交给 Python 标准库；返回值才是成败标志。
    try:
        if webbrowser.open(url):
            logger.info(f"已打开浏览器(webbrowser): {url}")
            return True
    except Exception as exc:  # noqa: BLE001
        logger.debug(f"webbrowser.open 异常: {exc}")

    logger.warning(f"未能自动打开浏览器，请手动访问: {url}")
    return False


def _notify_windows(title: str, message: str) -> bool:
    try:
        import ctypes

        ctypes.windll.user32.MessageBoxW(0, message, title, 0x40)  # MB_ICONINFORMATION
        return True
    except Exception as exc:  # noqa: BLE001
        logger.debug(f"Windows 消息框失败: {exc}")
        return False


def _notify_linux(title: str, message: str) -> bool:
    candidates = (
        ["zenity", "--info", "--title", title, "--width", "560", "--text", message],
        ["kdialog", "--title", title, "--msgbox", message],
        # xmessage 不支持中文，用英文映射兜底
        ["xmessage", "-center", f"CPE Tracker\n\n{_as_english(message)}"],
        ["notify-send", "-a", "CPE Tracker", title, message],
    )
    for cmd in candidates:
        if shutil.which(cmd[0]) and _spawn(cmd, wait=1.0):
            return True
    return False


def _as_english(message: str) -> str:
    """把中文提示转成英文，供无法显示中文的老式对话框（xmessage）使用。

    xmessage 的默认位图字体不含中文字形，中文会变成乱码方块。这里针对更新
    流程里的几种常见提示做关键词映射，返回可读的英文句子；未匹配到的内容
    原样保留（通常是人名/路径/URL 等 ASCII 信息）。
    """
    text = message
    mapping = (
        ("当前版本", "Current version"),
        ("最新版本", "Latest version"),
        ("是否立即下载并安装更新", "Download and install the update now"),
        ("下载完成后会再次提示你确认安装", "You will be prompted again after download"),
        ("已下载", "Downloaded"),
        ("是否立即安装更新", "Install the update now"),
        ("安装过程会弹出权限确认框，请授权", "A privilege dialog will appear, please authorize"),
        ("安装包已保留", "The package has been kept"),
        ("下载失败", "Download failed"),
        ("更新包下载失败", "Failed to download the update package"),
        ("可能是网络无法访问 GitHub 下载服务器", "Possibly the network cannot reach the GitHub download server"),
        ("可手动前往下载页更新", "You may update manually from the download page"),
        ("正在下载", "Downloading"),
        ("发现新版本", "A new version is available"),
        ("安装需要提权", "Installation requires privileges"),
        ("请手动执行", "Please run manually"),
        ("安装失败", "Installation failed"),
        ("无法启动安装命令", "Failed to start the install command"),
        ("已取消", "Cancelled"),
    )
    for zh, en in mapping:
        text = text.replace(zh, en)
    # 全角标点转半角，避免中文冒号/问号残留在英文句子里显得突兀
    for full, half in (("：", ": "), ("？", "?"), ("，", ", "), ("。", ".")):
        text = text.replace(full, half)
    # 只返回正文英文；标题由调用方统一用英文常量，避免重复。
    return text


def ask_yes_no(title: str, message: str) -> bool | None:
    """弹一个「是/否」确认框，返回用户选择。

    Args:
        title: 对话框标题。
        message: 正文。

    Returns:
        True 表示用户点了「是」，False 表示「否」；无法弹出任何确认框时返回
        None（调用方应把 None 视为「未确认」，不要擅自继续执行安装等动作）。
    """
    logger.info(f"确认框：{title} -> {message}")

    if sys.platform == "win32":
        try:
            import ctypes

            # MB_YESNO = 0x04, MB_ICONQUESTION = 0x20, IDYES = 6
            rc = ctypes.windll.user32.MessageBoxW(0, message, title, 0x04 | 0x20)
            return rc == 6
        except Exception as exc:  # noqa: BLE001
            logger.debug(f"Windows 确认框失败: {exc}")
            return None

    # Linux：优先 zenity --question（能取回退出码），退回 kdialog --yesno，
    # 再退回 gxmessage / xmessage（国产桌面 UOS/麒麟常见，兼容性兜底）。
    #
    # 注意：xmessage 是老式纯 X11 工具，默认位图字体不含中文字形，中文会
    # 显示成乱码方块。因此走到 gxmessage/xmessage 兜底时改用英文提示，按钮
    # 用明确的 "Yes"/"No"，避免用户看不懂而误操作。
    candidates = (
        (["zenity", "--question", "--title", title, "--width", "560", "--text", message], 0),
        (["kdialog", "--title", title, "--yesno", message], 0),
        (
            [
                "gxmessage", "-title", "CPE Tracker Update",
                "-buttons", "Yes:0,No:1", "-default", "Yes",
                _as_english(message),
            ],
            0,
        ),
        (
            [
                "xmessage", "-center",
                "-buttons", "Yes:0,No:1", "-default", "Yes",
                _as_english(message),
            ],
            0,
        ),
    )
    for cmd, yes_code in candidates:
        exe = shutil.which(cmd[0])
        if not exe:
            continue
        try:
            proc = subprocess.run(  # noqa: S603
                cmd,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=120.0,
                check=False,
            )
        except (OSError, subprocess.TimeoutExpired) as exc:
            logger.debug(f"确认框启动失败 {cmd!r}: {exc}")
            continue
        return proc.returncode == yes_code
    return None


def notify_user(title: str, message: str) -> bool:
    """在图形环境里弹出一个用户能看到的提示。

    Args:
        title: 对话框标题。
        message: 正文，建议包含可复制的 URL 或日志路径。

    Returns:
        True 表示已成功发起提示。
    """
    logger.warning(f"{title}: {message}")
    print(f"{title}\n\n{message}", file=sys.stderr, flush=True)

    if sys.platform == "win32":
        return _notify_windows(title, message)
    if sys.platform == "darwin":
        script = f'display notification {message!r} with title {title!r}'
        return _spawn(["osascript", "-e", script], wait=1.0)
    return _notify_linux(title, message)


__all__ = ["notify_user", "open_url", "ask_yes_no"]
