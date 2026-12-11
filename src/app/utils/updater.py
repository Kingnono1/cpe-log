"""软件版本更新检查与自动更新。

软件发布在 GitHub Release。为兼容国内无梯子环境和 Linux 桌面代理环境，
更新检查与下载采用多通道自动探测：

1. 代理探测：``UPDATE_PROXY``（.env）→ 环境变量代理 → Linux 桌面代理
   （``gsettings``，解决 Ubuntu/麒麟从桌面图标启动读不到终端代理的问题）。
2. 更新源通道：
   - 存在代理时优先经代理请求 GitHub 官方 API；
   - 无代理或代理不通时，通过内置国内 GitHub 镜像池拉取
     ``releases.atom`` 获取最新 Release tag，按固定命名规则拼接
     ``.deb`` 与 ``.sha256`` 链接；
   - 最后兜底直连 GitHub 官方源。
3. 安全校验：
   - 走公共镜像下载 ``.deb`` 时，**必须**拉取对应 ``.sha256`` 并校验一致；
   - 走 GitHub 官方源（代理/直连）时，有 ``.sha256`` 必校验，缺失时至少
     校验 ``.deb`` 归档魔数（``!<arch>\\n``）与非空。

检查与下载全程在后台线程执行，绝不阻塞启动；无网 / 超时 / 失败均优雅降级，
不影响正常使用。
"""

from __future__ import annotations

import concurrent.futures
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from dataclasses import dataclass

import httpx

from app.config import settings
from app.utils.browser import notify_user, open_url
from app.utils.env_store import update_env
from app.utils.logging import logger

# GitHub 仓库与固定接口
_GITHUB_OWNER = "Kingnono1"
_GITHUB_REPO = "cpe-log"
_GITHUB_API = f"https://api.github.com/repos/{_GITHUB_OWNER}/{_GITHUB_REPO}/releases/latest"
_GITHUB_ATOM = f"https://github.com/{_GITHUB_OWNER}/{_GITHUB_REPO}/releases.atom"
_GITHUB_RELEASES_URL = f"https://github.com/{_GITHUB_OWNER}/{_GITHUB_REPO}/releases/latest"
_GITHUB_DOWNLOAD_BASE = f"https://github.com/{_GITHUB_OWNER}/{_GITHUB_REPO}/releases/download"

# 内置国内 GitHub 加速镜像池（仅用于拉取 releases.atom / .deb / .sha256，
# 均配合 SHA256 严格校验防篡改）。可通过 .env 的 UPDATE_MIRRORS 覆盖/置顶。
_DEFAULT_MIRRORS: tuple[str, ...] = (
    "https://hk.gh-proxy.org",
    "https://gh-proxy.org",
    "https://cdn.gh-proxy.org",
    "https://edgeone.gh-proxy.org",
)

# 打开下载页与 API 请求用的 User-Agent（GitHub API 要求提供 UA，否则 403）。
_USER_AGENT = "cpe-log-updater"

# 单通道检查超时（秒）：短超时避免多通道轮询时总耗时过长。
_CHECK_TIMEOUT = 6.0

# 下载连接超时与读取超时（秒）。
_DOWNLOAD_CONNECT_TIMEOUT = 15.0
_DOWNLOAD_READ_TIMEOUT = 60.0

# 安装包固定文件头魔数，用于拦截镜像返回 HTML 错误页。
_DEB_MAGIC = b"!<arch>\n"
_EXE_MAGIC = b"MZ"

# ---- 更新进度状态（供前端轮询展示进度条） ----
_progress_lock = threading.Lock()
_progress_state: dict[str, object] = {
    "phase": "idle",  # idle / checking / downloading / installing / done / error
    "percent": 0,     # 0-100，下载阶段有效
    "message": "",    # 人类可读的状态描述
}

# 最近一次测通的通道（检查成功时记住，点击「立即更新」时优先复用）
_channel_lock = threading.Lock()
_last_working_channel: UpdateChannel | None = None


def _set_progress(phase: str, percent: int = 0, message: str = "") -> None:
    """更新全局进度状态（线程安全）。"""
    with _progress_lock:
        _progress_state["phase"] = phase
        _progress_state["percent"] = percent
        _progress_state["message"] = message


def get_update_progress() -> dict[str, object]:
    """返回当前更新进度快照（供 HTTP 端点读取）。"""
    with _progress_lock:
        return dict(_progress_state)


@dataclass(frozen=True)
class UpdateChannel:
    """一条更新访问通道（代理 / 国内镜像 / 直连）。"""

    name: str
    kind: str  # "proxy" | "mirror" | "direct"
    proxy: str = ""
    mirror: str = ""

    def build_url(self, raw_url: str) -> str:
        """把原始 GitHub URL 转为当前通道实际请求的 URL。"""
        if self.kind == "mirror" and self.mirror:
            return f"{self.mirror.rstrip('/')}/{raw_url.lstrip('/')}"
        return raw_url


def _set_last_channel(ch: UpdateChannel | None) -> None:
    global _last_working_channel
    with _channel_lock:
        _last_working_channel = ch


def _get_last_channel() -> UpdateChannel | None:
    with _channel_lock:
        return _last_working_channel


def _normalize(version: str) -> tuple[int, ...]:
    """把版本字符串归一化成可比较的整数元组。

    支持 ``v2.18.3`` / ``2.18.3`` / ``2.18.3-beta`` 等写法，前缀 ``v`` 与
    预发布后缀都会被剥离，只比较数字部分。无法解析时返回空元组。
    """
    m = re.search(r"(\d+)(?:\.(\d+))?(?:\.(\d+))?", version or "")
    if not m:
        return ()
    parts = [int(g) for g in m.groups() if g is not None]
    return tuple(parts)


def normalize_proxy_url(raw: str) -> str:
    """校验并规范化用户填写的代理地址。

    允许留空（表示清除配置）；裸写 ``127.0.0.1:7890`` 时自动补 ``http://``；
    非法协议抛出 ValueError。
    """
    text = (raw or "").strip()
    if not text:
        return ""
    if "://" not in text:
        text = f"http://{text}"
    parsed = urllib.parse.urlparse(text)
    if parsed.scheme.lower() not in ("http", "https", "socks5", "socks5h", "socks4", "socks4a"):
        raise ValueError(f"不支持的代理协议：{parsed.scheme}")
    if not parsed.hostname:
        raise ValueError("代理地址缺少主机名，示例：http://127.0.0.1:7890")
    return text


def set_update_proxy(raw: str) -> str:
    """保存 UPDATE_PROXY 到 .env 并立即生效，返回规范化后的代理地址。"""
    normalized = normalize_proxy_url(raw)
    update_env({"UPDATE_PROXY": normalized})
    # 热更新内存中的 settings，免重启即可立即重试
    settings.update_proxy = normalized
    _set_last_channel(None)
    logger.info(f"已更新代理配置：{'（已清空）' if not normalized else normalized}")
    return normalized


def _gsettings_get(schema: str, key: str) -> str:
    """读取单条 GNOME/UKUI gsettings 配置，失败返回空字符串。"""
    try:
        res = subprocess.run(  # noqa: S603
            ["gsettings", "get", schema, key],
            capture_output=True,
            text=True,
            timeout=2.0,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        return ""
    if res.returncode != 0:
        return ""
    return res.stdout.strip().strip("'\"")


def _detect_linux_desktop_proxies() -> list[str]:
    """在 Linux 桌面环境下通过 gsettings 读取图形系统代理（GNOME/UKUI）。"""
    if not sys.platform.startswith("linux") or not shutil.which("gsettings"):
        return []
    mode = _gsettings_get("org.gnome.system.proxy", "mode")
    if mode != "manual":
        return []

    found: list[str] = []
    specs = (
        ("org.gnome.system.proxy.https", "http"),
        ("org.gnome.system.proxy.http", "http"),
        ("org.gnome.system.proxy.socks", "socks5h"),
    )
    for schema, scheme in specs:
        host = _gsettings_get(schema, "host")
        port_s = _gsettings_get(schema, "port")
        try:
            port = int(port_s)
        except ValueError:
            port = 0
        if host and port > 0:
            url = f"{scheme}://{host}:{port}"
            if url not in found:
                found.append(url)
    return found


def _discover_proxies() -> list[tuple[str, str]]:
    """按优先级收集去重后的代理列表：配置代理 → 环境变量代理 → Linux 桌面代理。"""
    result: list[tuple[str, str]] = []
    seen: set[str] = set()

    def _add(label: str, url: str) -> None:
        cleaned = (url or "").strip()
        if not cleaned:
            return
        if "://" not in cleaned:
            cleaned = f"http://{cleaned}"
        if cleaned in seen:
            return
        seen.add(cleaned)
        result.append((label, cleaned))

    # 1) 软件 .env 显式配置
    if settings.update_proxy:
        _add("配置代理", settings.update_proxy)

    # 2) 进程环境变量与系统代理（Windows 会自动读注册表）
    for env_key in ("HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "HTTP_PROXY", "http_proxy"):
        val = os.environ.get(env_key, "")
        if val:
            _add("环境代理", val)
    env_proxies = urllib.request.getproxies()
    for proto in ("https", "all", "http"):
        if env_proxies.get(proto):
            _add("系统代理", env_proxies[proto])

    # 3) Linux 图形界面代理（桌面图标启动时环境变量往往为空）
    for url in _detect_linux_desktop_proxies():
        _add("桌面代理", url)

    return result


def _configured_mirrors() -> list[str]:
    """返回去重后的镜像列表（.env 自定义镜像优先，内置镜像兜底）。"""
    mirrors: list[str] = []
    seen: set[str] = set()

    def _add(raw: str) -> None:
        m = (raw or "").strip().rstrip("/")
        if not m or not m.startswith(("http://", "https://")):
            return
        if m not in seen:
            seen.add(m)
            mirrors.append(m)

    if settings.update_mirrors:
        for part in re.split(r"[,;\s]+", settings.update_mirrors):
            _add(part)
    for m in _DEFAULT_MIRRORS:
        _add(m)
    return mirrors


def _build_channels(prefer_last: bool = False) -> list[UpdateChannel]:
    """构建完整访问通道队列：代理 → 国内镜像池 → GitHub 直连。"""
    channels: list[UpdateChannel] = []
    seen: set[tuple[str, str, str]] = set()

    def _add(ch: UpdateChannel) -> None:
        key = (ch.kind, ch.proxy, ch.mirror)
        if key in seen:
            return
        seen.add(key)
        channels.append(ch)

    if prefer_last:
        last = _get_last_channel()
        if last is not None:
            _add(last)

    for label, proxy_url in _discover_proxies():
        _add(UpdateChannel(name=label, kind="proxy", proxy=proxy_url))

    for mirror in _configured_mirrors():
        host = urllib.parse.urlparse(mirror).netloc or mirror
        _add(UpdateChannel(name=f"镜像 {host}", kind="mirror", mirror=mirror))

    _add(UpdateChannel(name="GitHub 直连", kind="direct"))
    return channels


def _is_socks_proxy(proxy_url: str) -> bool:
    return proxy_url.lower().startswith(("socks4://", "socks4a://", "socks5://", "socks5h://"))


def _http_get_text(
    url: str,
    channel: UpdateChannel,
    timeout: float = _CHECK_TIMEOUT,
    accept: str = "*/*",
) -> str:
    """通过指定通道执行 HTTP GET 并返回文本。"""
    target_url = channel.build_url(url)
    headers = {"User-Agent": _USER_AGENT, "Accept": accept}

    # SOCKS 代理在未安装 socksio 时 httpx 会报 ImportError，直接走系统 curl 兜底
    if channel.proxy and _is_socks_proxy(channel.proxy):
        try:
            with httpx.Client(
                proxy=channel.proxy,
                follow_redirects=True,
                timeout=timeout,
                trust_env=False,
            ) as client:
                resp = client.get(target_url, headers=headers)
                resp.raise_for_status()
                return resp.text
        except ImportError:
            return _curl_get_text(target_url, channel.proxy, timeout, accept)

    proxy_arg = channel.proxy or None
    with httpx.Client(
        proxy=proxy_arg,
        follow_redirects=True,
        timeout=timeout,
        trust_env=False,
    ) as client:
        resp = client.get(target_url, headers=headers)
        resp.raise_for_status()
        return resp.text


def _curl_get_text(url: str, proxy: str, timeout: float, accept: str) -> str:
    """用 curl 透传 SOCKS 代理读取小文本（API / Atom / sha256）。"""
    curl = shutil.which("curl")
    if not curl:
        raise RuntimeError("SOCKS 代理需要安装 curl 或 Python socksio")
    cmd = [
        curl,
        "-fsSL",
        "--proxy",
        proxy,
        "--connect-timeout",
        str(int(max(1, timeout))),
        "--max-time",
        str(int(max(2, timeout * 2))),
        "-A",
        _USER_AGENT,
        "-H",
        f"Accept: {accept}",
        url,
    ]
    res = subprocess.run(  # noqa: S603
        cmd,
        capture_output=True,
        text=True,
        timeout=max(5.0, timeout * 2 + 2),
        check=False,
    )
    if res.returncode != 0:
        err = (res.stderr or "").strip() or f"curl 退出码 {res.returncode}"
        raise RuntimeError(err)
    return res.stdout


def _is_windows(platform: str | None = None) -> bool:
    """判断目标平台是否为 Windows。"""
    return (platform or sys.platform) == "win32"


def _find_deb_asset(data: dict[str, object]) -> dict[str, str] | None:
    """从 release 数据里挑出 Linux .deb 安装包资产。"""
    assets = data.get("assets")
    if not isinstance(assets, list):
        return None
    for a in assets:
        if not isinstance(a, dict):
            continue
        name = str(a.get("name", ""))
        url = a.get("browser_download_url")
        if name.endswith(".deb") and isinstance(url, str):
            return {"name": name, "url": url}
    return None


def _find_platform_asset(
    data: dict[str, object],
    platform: str | None = None,
) -> dict[str, str] | None:
    """从 release 数据里挑出当前平台适用的安装包资产。"""
    if not _is_windows(platform):
        return _find_deb_asset(data)

    assets = data.get("assets")
    if not isinstance(assets, list):
        return None
    fallback: dict[str, str] | None = None
    for a in assets:
        if not isinstance(a, dict):
            continue
        name = str(a.get("name", ""))
        url = a.get("browser_download_url")
        if not isinstance(url, str):
            continue
        if name.endswith("-Setup.exe"):
            return {"name": name, "url": url}
        if name.endswith(".exe") and fallback is None:
            fallback = {"name": name, "url": url}
    return fallback


def _find_sha256_asset(
    data: dict[str, object],
    asset_name: str | None = None,
    platform: str | None = None,
) -> str | None:
    """从 release assets 中找对应的 .sha256 下载链接。"""
    assets = data.get("assets")
    if not isinstance(assets, list):
        return None
    expected = f"{asset_name}.sha256" if asset_name else None
    fallback_suffix = ".exe.sha256" if _is_windows(platform) else ".deb.sha256"
    fallback: str | None = None
    for a in assets:
        if not isinstance(a, dict):
            continue
        name = str(a.get("name", ""))
        url = a.get("browser_download_url")
        if not isinstance(url, str):
            continue
        if expected and name == expected:
            return url
        if name.endswith(fallback_suffix) and fallback is None:
            fallback = url
    return fallback


def _parse_releases_atom(xml_text: str) -> str | None:
    """从 GitHub releases.atom XML 中提取最新发布的 Release tag。"""
    if not xml_text or "<feed" not in xml_text:
        return None
    try:
        root = ET.fromstring(xml_text)
    except ET.ParseError:
        return None

    for elem in root.iter():
        if not elem.tag.endswith("entry"):
            continue
        # 优先从 <link href=".../releases/tag/v2.23.6" /> 提取精确 tag
        for child in elem:
            if child.tag.endswith("link"):
                href = child.attrib.get("href", "")
                m = re.search(r"/releases/tag/([^/?#]+)", href)
                if m and _normalize(m.group(1)):
                    return urllib.parse.unquote(m.group(1))
        # 退回从 <id>tag:github.com,2008:Repository/.../v2.23.6</id> 提取
        for child in elem:
            if child.tag.endswith("id") and child.text:
                tail = child.text.strip().rsplit("/", 1)[-1]
                if _normalize(tail):
                    return tail
        # 再退回 <title>
        for child in elem:
            if child.tag.endswith("title") and child.text:
                cand = child.text.strip()
                if _normalize(cand):
                    return cand
    return None


def _build_release_urls_from_tag(
    tag: str,
    platform: str | None = None,
) -> tuple[str, str, str, str]:
    """根据 Release tag 按项目固定命名规范拼出页面、安装包名、下载链接、sha256 链接。"""
    ver = tag.lstrip("vV")
    if _is_windows(platform):
        asset_name = f"CPE-Log-{ver}-Setup.exe"
    else:
        asset_name = f"CPE-Log-{ver}-amd64.deb"
    page_url = f"https://github.com/{_GITHUB_OWNER}/{_GITHUB_REPO}/releases/tag/{tag}"
    asset_url = f"{_GITHUB_DOWNLOAD_BASE}/{tag}/{asset_name}"
    sha256_url = f"{asset_url}.sha256"
    return page_url, asset_name, asset_url, sha256_url


def _parse_sha256_text(text: str) -> str | None:
    """从 .sha256 文件内容中提取 64 位十六进制 SHA256 哈希。"""
    m = re.search(r"\b([0-9a-fA-F]{64})\b", text or "")
    return m.group(1).lower() if m else None


def _compute_file_sha256(path: str) -> str:
    """流式计算本地文件 SHA256。"""
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        while True:
            chunk = fh.read(1024 * 256)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest().lower()


def _is_valid_deb_file(path: str) -> bool:
    """校验文件非空且具备 Debian .deb（ar 归档）魔数，拦截 HTML 错误页。"""
    try:
        if os.path.getsize(path) < len(_DEB_MAGIC):
            return False
        with open(path, "rb") as fh:
            return fh.read(len(_DEB_MAGIC)) == _DEB_MAGIC
    except OSError:
        return False


def _is_valid_installer_file(path: str) -> bool:
    """校验安装包文件头魔数（.exe 校验 MZ，.deb 校验 !<arch>\\n）。"""
    if path.lower().endswith(".exe"):
        try:
            if os.path.getsize(path) < len(_EXE_MAGIC):
                return False
            with open(path, "rb") as fh:
                return fh.read(len(_EXE_MAGIC)) == _EXE_MAGIC
        except OSError:
            return False
    return _is_valid_deb_file(path)


def _short_err(exc: Exception) -> str:
    """把异常转成简洁可读的中文/短描述，避免把冗长堆栈直接露给用户。"""
    msg = str(exc).strip()
    if isinstance(exc, (httpx.ConnectTimeout, httpx.ReadTimeout, TimeoutError)):
        return "连接超时"
    if isinstance(exc, httpx.ProxyError):
        return "代理连接失败"
    if isinstance(exc, httpx.ConnectError):
        return "无法建立连接"
    if isinstance(exc, httpx.HTTPStatusError):
        return f"HTTP {exc.response.status_code}"
    return msg[:80] if msg else exc.__class__.__name__


@dataclass
class UpdateInfo:
    """一次更新检查的结果。"""

    latest: str | None
    """远端最新版本号（tag），如 ``v2.18.4``；未检出或请求失败为 None。"""

    url: str | None
    """下载页地址；无更新时为 None。"""

    asset_name: str | None = None
    """当前平台安装包文件名（如 ``CPE-Tracker-2.18.5-amd64.deb``）。"""

    asset_url: str | None = None
    """安装包直链下载地址（始终保存原始 GitHub URL，下载时按通道改写）。"""

    sha256_url: str | None = None
    """对应的 .sha256 校验文件原始 GitHub URL。"""

    source: str | None = None
    """检查成功的通道名称（如 ``镜像 ghfast.top`` / ``配置代理`` / ``GitHub 直连``）。"""

    error_detail: str | None = None
    """检查失败时的诊断摘要（成功时为 None）。"""

    @property
    def has_update(self) -> bool:
        """是否有比当前版本更新的版本。"""
        if not self.latest:
            return False
        return _normalize(self.latest) > _normalize(settings.app_version)


def _check_via_api(channel: UpdateChannel) -> UpdateInfo | None:
    """通过 GitHub API 检查更新（仅适用于 proxy / direct 通道）。"""
    text = _http_get_text(
        _GITHUB_API,
        channel,
        timeout=_CHECK_TIMEOUT,
        accept="application/vnd.github+json",
    )
    data = json.loads(text)
    if not isinstance(data, dict):
        return None
    latest = data.get("tag_name")
    url = data.get("html_url")
    latest_s = str(latest) if isinstance(latest, str) else None
    if not latest_s or not _normalize(latest_s):
        return None
    url_s = str(url) if isinstance(url, str) else _GITHUB_RELEASES_URL
    asset = _find_platform_asset(data)
    asset_name = asset["name"] if asset else None
    asset_url = asset["url"] if asset else None
    sha_url = _find_sha256_asset(data, asset_name)
    if asset_url and not sha_url:
        sha_url = f"{asset_url}.sha256"
    return UpdateInfo(
        latest=latest_s,
        url=url_s,
        asset_name=asset_name,
        asset_url=asset_url,
        sha256_url=sha_url,
        source=channel.name,
    )


def _check_via_atom(channel: UpdateChannel) -> UpdateInfo | None:
    """通过 releases.atom 检查更新（兼容所有国内 GitHub 镜像，发版零改动）。"""
    xml_text = _http_get_text(
        _GITHUB_ATOM,
        channel,
        timeout=_CHECK_TIMEOUT,
        accept="application/atom+xml,application/xml,text/xml,*/*",
    )
    tag = _parse_releases_atom(xml_text)
    if not tag:
        return None
    page_url, deb_name, deb_url, sha_url = _build_release_urls_from_tag(tag)
    return UpdateInfo(
        latest=tag,
        url=page_url,
        asset_name=deb_name,
        asset_url=deb_url,
        sha256_url=sha_url,
        source=channel.name,
    )


def _probe_channel(ch: UpdateChannel) -> tuple[UpdateChannel, UpdateInfo | None, str]:
    """探测单个更新通道，返回 ``(通道, UpdateInfo或None, 失败原因)``。"""
    try:
        info: UpdateInfo | None = None
        if ch.kind in ("proxy", "direct"):
            try:
                info = _check_via_api(ch)
            except Exception as api_exc:  # noqa: BLE001 - API 限流时退回 releases.atom
                logger.debug(f"[{ch.name}] GitHub API 失败，尝试 releases.atom：{api_exc}")
                info = _check_via_atom(ch)
        else:
            info = _check_via_atom(ch)

        if info and info.latest:
            return ch, info, ""
        return ch, None, f"{ch.name}: 未解析到版本号"
    except Exception as exc:  # noqa: BLE001 - 单通道失败属预期
        reason = _short_err(exc)
        logger.debug(f"更新检查通道 [{ch.name}] 失败：{exc}")
        return ch, None, f"{ch.name}: {reason}"


def check_for_update() -> UpdateInfo:
    """执行一次多通道并发竞速更新检查。

    并发探测「配置/系统代理 → 国内 GitHub 镜像池 → GitHub 直连」，任一通道
    率先返回有效版本即刻采用并记录供下载复用，不等待超时或慢速通道；全部失败时
    返回 ``latest=None`` 并附带可读的 ``error_detail``。
    """
    channels = _build_channels(prefer_last=True)
    if not channels:
        return UpdateInfo(latest=None, url=None, error_detail="无可用更新通道")

    if len(channels) == 1:
        ch, info, err = _probe_channel(channels[0])
        if info and info.latest:
            _set_last_channel(ch)
            logger.info(f"更新检查成功（{ch.name}）：远端 {info.latest}，本机 {settings.app_version}")
            return info
        summary = f"已尝试 1 个通道均失败（{err}）"
        logger.warning(f"更新检查全部失败：{summary}")
        return UpdateInfo(latest=None, url=None, error_detail=summary)

    failures: list[str] = []
    executor = concurrent.futures.ThreadPoolExecutor(max_workers=min(6, len(channels)))
    futures = [executor.submit(_probe_channel, ch) for ch in channels]
    try:
        for fut in concurrent.futures.as_completed(futures):
            ch, info, err = fut.result()
            if info and info.latest:
                _set_last_channel(ch)
                for other in futures:
                    if other is not fut:
                        other.cancel()
                logger.info(
                    f"更新检查成功（{ch.name}）：远端 {info.latest}，本机 {settings.app_version}"
                )
                return info
            if err:
                failures.append(err)
    finally:
        executor.shutdown(wait=False, cancel_futures=True)

    summary = f"已尝试 {len(channels)} 个通道均失败（{'；'.join(failures[:3])}{'…' if len(failures) > 3 else ''}）"
    logger.warning(f"更新检查全部失败：{summary}")
    return UpdateInfo(latest=None, url=None, error_detail=summary)


def _format_speed(bytes_per_sec: float) -> str:
    """把下载速率格式化为可读字符串。"""
    if bytes_per_sec < 1024 * 1024:
        return f"{max(1, int(bytes_per_sec / 1024))} KB/s"
    return f"{bytes_per_sec / (1024 * 1024):.1f} MB/s"


def _download_file_httpx(
    url: str,
    dest: str,
    channel: UpdateChannel,
) -> None:
    """使用 httpx 按指定通道流式下载文件并上报进度（含大小与实时速率）。"""
    target_url = channel.build_url(url)
    timeout = httpx.Timeout(
        connect=_DOWNLOAD_CONNECT_TIMEOUT,
        read=_DOWNLOAD_READ_TIMEOUT,
        write=_DOWNLOAD_READ_TIMEOUT,
        pool=_DOWNLOAD_CONNECT_TIMEOUT,
    )
    proxy_arg = channel.proxy or None
    _set_progress("downloading", 0, f"正在连接 {channel.name}…")

    with httpx.Client(
        proxy=proxy_arg,
        follow_redirects=True,
        timeout=timeout,
        trust_env=False,
    ) as client:
        with client.stream("GET", target_url, headers={"User-Agent": _USER_AGENT}) as resp:
            resp.raise_for_status()
            total_size = int(resp.headers.get("Content-Length") or 0)
            done = 0
            start_ts = time.monotonic()
            with open(dest, "wb") as fh:
                for chunk in resp.iter_bytes(chunk_size=1024 * 256):
                    if not chunk:
                        continue
                    fh.write(chunk)
                    done += len(chunk)
                    elapsed = max(0.05, time.monotonic() - start_ts)
                    speed_s = _format_speed(done / elapsed)
                    done_mb = done / (1024 * 1024)
                    if total_size > 0:
                        pct = min(99, done * 100 // total_size)
                        total_mb = total_size / (1024 * 1024)
                        msg = (
                            f"正在下载更新包（{channel.name} · "
                            f"{done_mb:.1f}/{total_mb:.1f} MB · {speed_s}）…"
                        )
                        _set_progress("downloading", pct, msg)
                    else:
                        msg = f"正在下载更新包（{channel.name} · {done_mb:.1f} MB · {speed_s}）…"
                        _set_progress("downloading", 0, msg)


def _download_file_curl(
    url: str,
    dest: str,
    channel: UpdateChannel,
) -> None:
    """使用 curl 透传 SOCKS 代理下载文件（作为无 socksio 时的兜底）。"""
    curl = shutil.which("curl")
    if not curl:
        raise RuntimeError("SOCKS 代理下载需要安装 curl 或 Python socksio")
    target_url = channel.build_url(url)
    cmd = [
        curl,
        "-fsSL",
        "--connect-timeout",
        str(int(_DOWNLOAD_CONNECT_TIMEOUT)),
        "--max-time",
        "300",
        "-A",
        _USER_AGENT,
        "-o",
        dest,
    ]
    if channel.proxy:
        cmd.extend(["--proxy", channel.proxy])
    cmd.append(target_url)

    _set_progress("downloading", 0, f"正在通过 {channel.name} 下载…")
    proc = subprocess.Popen(  # noqa: S603
        cmd,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
        text=True,
    )
    while proc.poll() is None:
        _set_progress("downloading", 0, f"正在下载更新包（{channel.name}）…")
        time.sleep(0.3)
    stderr = (proc.stderr.read() if proc.stderr else "").strip()
    if proc.returncode != 0:
        raise RuntimeError(stderr or f"curl 退出码 {proc.returncode}")


def _fetch_expected_sha256(
    sha256_url: str | None,
    primary_channel: UpdateChannel,
    all_channels: list[UpdateChannel],
) -> str | None:
    """尝试获取期望的 SHA256 值（优先走当前通道，失败再尝试其它通道）。"""
    if not sha256_url:
        return None
    ordered = [primary_channel] + [c for c in all_channels if c != primary_channel]
    for ch in ordered:
        try:
            text = _http_get_text(sha256_url, ch, timeout=_CHECK_TIMEOUT)
            digest = _parse_sha256_text(text)
            if digest:
                return digest
        except Exception as exc:  # noqa: BLE001
            logger.debug(f"[{ch.name}] 获取 .sha256 失败：{exc}")
    return None


def _download_deb(
    url: str,
    dest_dir: str,
    sha256_url: str | None = None,
) -> tuple[str | None, str]:
    """按多通道下载并校验 .deb，返回 ``(本地路径或None, 错误说明)``。

    安全策略：
    - 走公共镜像（``kind == "mirror"``）时，**必须**拉到 ``.sha256`` 且校验一致，
      否则丢弃文件并切换下一通道；
    - 走 GitHub 官方源（``proxy`` / ``direct``）时，拉到 ``.sha256`` 必校验，
      若远端缺失 ``.sha256``，校验 ``.deb`` 魔数与非空后放行。
    """
    filename = os.path.basename(urllib.parse.urlparse(url).path) or "update.deb"
    dest = os.path.join(dest_dir, filename)
    channels = _build_channels(prefer_last=True)
    failures: list[str] = []

    for ch in channels:
        try:
            if os.path.exists(dest):
                os.remove(dest)
            try:
                _download_file_httpx(url, dest, ch)
            except ImportError:
                _download_file_curl(url, dest, ch)

            if not _is_valid_installer_file(dest):
                raise RuntimeError("下载内容不是有效的安装包")

            _set_progress("downloading", 99, f"正在校验安装包完整性（{ch.name}）…")
            expected = _fetch_expected_sha256(sha256_url, ch, channels)
            if expected:
                actual = _compute_file_sha256(dest)
                if actual != expected:
                    raise RuntimeError("SHA256 校验不匹配，已丢弃")
                logger.info(f"安装包 SHA256 校验通过（{ch.name}）：{actual[:12]}…")
            elif ch.kind == "mirror":
                raise RuntimeError("镜像源未获取到 .sha256 校验文件，拒绝安装")
            else:
                logger.warning(f"[{ch.name}] 未获取到 .sha256，已通过 .deb 格式校验放行")

            _set_last_channel(ch)
            _set_progress("downloading", 100, "下载与校验完成")
            return dest, ""
        except Exception as exc:  # noqa: BLE001
            reason = _short_err(exc)
            failures.append(f"{ch.name}: {reason}")
            logger.warning(f"通道 [{ch.name}] 下载失败：{exc}")
            try:
                if os.path.exists(dest):
                    os.remove(dest)
            except OSError:
                pass

    detail = f"下载失败（{'；'.join(failures[:3])}{'…' if len(failures) > 3 else ''}）"
    return None, detail


def _clean_subprocess_env(base_env: dict[str, str] | None = None) -> dict[str, str]:
    """清理 PyInstaller 注入的运行环境变量，避免子进程或重启新版本加载旧目录库。"""
    env = dict(os.environ if base_env is None else base_env)
    if "LD_LIBRARY_PATH_ORIG" in env:
        orig = env.pop("LD_LIBRARY_PATH_ORIG", "")
        if orig:
            env["LD_LIBRARY_PATH"] = orig
        else:
            env.pop("LD_LIBRARY_PATH", None)
    elif "LD_LIBRARY_PATH" in env:
        ld_path = env["LD_LIBRARY_PATH"]
        if any(marker in ld_path for marker in ("_internal", "_MEI", "/opt/cpe-tracker", "/opt/cpe-log")):
            env.pop("LD_LIBRARY_PATH", None)

    for key in (
        "PYTHONPATH",
        "PYTHONHOME",
        "GI_TYPELIB_PATH",
        "TCL_LIBRARY",
        "TK_LIBRARY",
        "_MEIPASS",
        "_MEIPASS2",
        "QT_PLUGIN_PATH",
    ):
        env.pop(key, None)
    return env


def _request_app_shutdown(delay: float = 1.2) -> None:
    """延迟关闭当前桌面窗口与进程，释放端口与文件锁以便新版本接管。"""
    wait_s = max(0.2, delay)

    def _hard_exit() -> None:
        # GTK/WinForms 跨线程调用 win.destroy() 可能挂起，独立的硬退出兜底确保旧进程必定退出
        time.sleep(wait_s + 1.5)
        logger.info("旧版本进程即将强制退出以切换至新版本")
        os._exit(0)

    def _shutdown() -> None:
        time.sleep(wait_s)
        try:
            import webview

            for win in list(getattr(webview, "windows", []) or []):
                try:
                    win.destroy()
                except Exception:  # noqa: BLE001
                    pass
        except Exception:  # noqa: BLE001
            pass
        time.sleep(0.4)
        logger.info("旧版本进程即将退出以切换至新版本")
        os._exit(0)

    threading.Thread(
        target=_hard_exit,
        name="update-hard-exit",
        daemon=True,
    ).start()
    threading.Thread(
        target=_shutdown,
        name="update-shutdown",
        daemon=True,
    ).start()


def _schedule_linux_restart(
    old_pid: int | None = None,
    launcher: str | None = None,
) -> None:
    """在独立会话中等待旧进程精确 PID 退出后再拉起新版本，避免误杀新进程。"""
    pid = old_pid if old_pid is not None else os.getpid()
    cmd_launcher = launcher or shutil.which("cpe-log") or "/usr/bin/cpe-log"
    script = (
        'STATE_DIR="${XDG_STATE_HOME:-$HOME/.local/state}/cpe-log"\n'
        'mkdir -p "$STATE_DIR" 2>/dev/null || STATE_DIR="/tmp"\n'
        'RLOG="$STATE_DIR/restart.log"\n'
        '{\n'
        '  echo "==== $(date -Is 2>/dev/null || date) restart old_pid=$1 launcher=$2 ===="\n'
        '  sleep 1\n'
        '  kill -TERM "$1" 2>/dev/null || true\n'
        '  i=0\n'
        '  while kill -0 "$1" 2>/dev/null && [ "$i" -lt 25 ]; do\n'
        '    sleep 0.2\n'
        '    i=$((i + 1))\n'
        '  done\n'
        '  if kill -0 "$1" 2>/dev/null; then\n'
        '    echo "old_pid=$1 still alive, sending SIGKILL"\n'
        '    kill -KILL "$1" 2>/dev/null || true\n'
        '    sleep 0.5\n'
        '  fi\n'
        '  echo "launching $2"\n'
        '} >> "$RLOG" 2>&1\n'
        'exec "$2" >/dev/null 2>&1\n'
    )
    try:
        subprocess.Popen(  # noqa: S603
            ["/bin/sh", "-c", script, "cpe-log-restart", str(pid), cmd_launcher],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
            close_fds=True,
            env=_clean_subprocess_env(),
        )
        logger.info(f"已安排独立重启进程（old_pid={pid}, launcher={cmd_launcher}）")
    except OSError as exc:
        logger.warning(f"启动独立重启进程失败：{exc}")
    _request_app_shutdown(delay=1.2)


def _read_log_tail(path: str, max_chars: int = 300) -> str:
    """读取安装日志文件尾部用于错误诊断。"""
    try:
        with open(path, encoding="utf-8", errors="replace") as fh:
            return fh.read()[-max_chars:].strip()
    except OSError:
        return ""


def _install_deb_linux(deb_path: str) -> tuple[bool, str]:
    """用 pkexec 触发 dpkg 安装 deb，等待安装成功后关闭旧窗口并重启新版本。"""
    cmd: list[str] | None = None
    if shutil.which("pkexec"):
        cmd = ["pkexec", "dpkg", "-i", deb_path]
    elif shutil.which("gksu"):
        cmd = ["gksu", "dpkg", "-i", deb_path]

    if cmd is None:
        notify_user(
            "安装需要提权",
            f"已下载安装包：\n{deb_path}\n\n"
            "当前环境缺少 pkexec，请手动执行：\n"
            f"sudo dpkg -i '{deb_path}'",
        )
        return False, "缺少 pkexec，请手动执行 sudo dpkg -i 安装"

    log_dir = os.path.dirname(os.path.abspath(deb_path))
    if not os.path.isdir(log_dir):
        log_dir = tempfile.gettempdir()
    install_log = os.path.join(log_dir, "dpkg-install.log")

    try:
        logger.info(f"启动安装命令：{' '.join(cmd)}")
        with open(install_log, "w", encoding="utf-8", errors="replace") as log_fh:
            proc = subprocess.Popen(  # noqa: S603
                cmd,
                stdin=subprocess.DEVNULL,
                stdout=log_fh,
                stderr=subprocess.STDOUT,
                close_fds=True,
                env=_clean_subprocess_env(),
            )
            try:
                rc = proc.wait(timeout=300)
            except subprocess.TimeoutExpired:
                try:
                    proc.kill()
                    proc.wait(timeout=5)
                except Exception:  # noqa: BLE001
                    pass
                tail = _read_log_tail(install_log)
                logger.warning(f"dpkg 安装超时：{tail}")
                return False, "安装超时，请重试"
    except OSError as exc:
        logger.warning(f"启动安装命令失败：{exc}")
        notify_user("安装失败", f"无法启动安装命令：{exc}")
        return False, f"无法启动安装命令：{exc}"

    if rc != 0:
        tail = _read_log_tail(install_log)
        logger.warning(f"dpkg 安装失败（退出码 {rc}）：{tail}")
        if rc in (126, 127):
            return False, "已取消授权安装"
        return False, f"dpkg 安装失败（退出码 {rc}）"

    _schedule_linux_restart()
    return True, "安装完成，正在重启新版本…"


def _install_exe_windows(exe_path: str) -> tuple[bool, str]:
    """启动 Windows Setup.exe 安装向导并关闭旧窗口以释放文件锁与端口。"""
    startfile = getattr(os, "startfile", None)
    if startfile is None:
        return False, "当前环境不支持启动安装程序"
    try:
        logger.info(f"启动 Windows 安装程序：{exe_path}")
        startfile(exe_path)
    except OSError as exc:
        logger.warning(f"启动安装程序失败：{exc}")
        return False, f"无法启动安装程序：{exc}"

    _request_app_shutdown(delay=1.5)
    return True, "已启动安装程序，旧窗口即将关闭，完成后将自动打开新版本…"


def _do_auto_update(info: UpdateInfo) -> None:
    """执行自动更新：下载并校验安装包 → 安装 → 切换至新版本。"""
    is_linux = sys.platform.startswith("linux")
    is_win = _is_windows()
    if not is_linux and not is_win:
        notify_user(
            "发现新版本",
            f"当前版本：{settings.app_version}\n最新版本：{info.latest}\n\n"
            "已为你打开下载页，请手动下载更新。",
        )
        if info.url:
            open_url(info.url)
        _set_progress("done", 100, "已打开下载页，请手动更新")
        return

    if not info.asset_url:
        notify_user(
            "发现新版本",
            f"当前版本：{settings.app_version}\n最新版本：{info.latest}\n\n"
            "未找到适用于本平台的安装包，已为你打开下载页。",
        )
        if info.url:
            open_url(info.url)
        _set_progress("error", 0, "未找到适用于当前平台的安装包")
        return

    tmp = tempfile.mkdtemp(prefix="cpe-log-update-")
    logger.info(f"开始下载安装包：{info.asset_name}")
    pkg_path, err_detail = _download_deb(info.asset_url, tmp, info.sha256_url)
    if not pkg_path:
        _set_progress("error", 0, err_detail or "下载失败")
        return

    if is_linux:
        _set_progress("installing", 100, "正在安装更新，请在弹出的权限框授权…")
        installed, msg = _install_deb_linux(pkg_path)
    else:
        _set_progress("installing", 100, "正在启动安装程序，请按向导完成安装…")
        installed, msg = _install_exe_windows(pkg_path)

    _set_progress(
        "done" if installed else "error",
        100 if installed else 0,
        msg,
    )


def run_auto_update() -> None:
    """执行一次「检查 → 下载 → 校验 → 安装」的完整自动更新。"""
    _set_progress("checking", 0, "正在获取更新信息…")
    info = check_for_update()
    if info.latest is None:
        _set_progress("error", 0, info.error_detail or "无法连接更新服务器")
        return
    if not info.has_update:
        logger.debug(
            f"已是最新版本（本机 {settings.app_version}"
            f"，远端 {info.latest or '未知'}）"
        )
        _set_progress("idle", 0, "")
        return
    logger.info(f"发现新版本：{info.latest}（当前 {settings.app_version}）")
    _set_progress("checking", 0, f"发现新版本 {info.latest}")
    try:
        _do_auto_update(info)
    except Exception as exc:  # noqa: BLE001 - 自动更新失败不能影响主流程
        logger.warning(f"自动更新流程异常：{exc}")
        _set_progress("error", 0, f"更新失败：{_short_err(exc)}")


def check_and_notify() -> None:
    """后台线程入口：启动时静默检查更新。"""
    info = check_for_update()
    if not info.has_update:
        logger.debug(
            f"已是最新版本（本机 {settings.app_version}"
            f"，远端 {info.latest or '未知'}）"
        )
        return
    logger.info(f"发现新版本：{info.latest}（当前 {settings.app_version}），等待用户操作")


__all__ = [
    "check_for_update",
    "check_and_notify",
    "run_auto_update",
    "get_update_progress",
    "set_update_proxy",
    "normalize_proxy_url",
    "UpdateInfo",
    "UpdateChannel",
]
