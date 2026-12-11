"""版本更新检查、多通道回退与 SHA256 校验的单元测试。"""

from __future__ import annotations

import hashlib
from pathlib import Path

import pytest

from app.utils import updater
from app.utils.updater import (
    UpdateChannel,
    UpdateInfo,
    _build_release_urls_from_tag,
    _find_deb_asset,
    _find_platform_asset,
    _find_sha256_asset,
    _is_valid_deb_file,
    _is_valid_installer_file,
    _normalize,
    _parse_releases_atom,
    _parse_sha256_text,
    normalize_proxy_url,
)


def test_normalize_strips_v_prefix():
    assert _normalize("v2.18.3") == (2, 18, 3)


def test_normalize_strips_beta_suffix():
    assert _normalize("2.18.3-beta") == (2, 18, 3)


def test_normalize_partial_version():
    assert _normalize("2.18") == (2, 18)
    assert _normalize("2") == (2,)


def test_normalize_invalid_returns_empty():
    assert _normalize("") == ()
    assert _normalize("abc") == ()


def test_has_update_when_remote_newer():
    info = UpdateInfo(latest="v2.18.4", url="https://example.com")
    assert _normalize(info.latest) > _normalize("2.18.3")


def test_has_update_false_when_no_latest():
    info = UpdateInfo(latest=None, url=None)
    assert info.has_update is False


def test_has_update_false_when_remote_older_or_equal():
    assert not (_normalize("v2.18.2") > _normalize("2.18.3"))
    assert _normalize("v2.18.3") == _normalize("2.18.3")


def test_find_deb_asset_picks_deb():
    data = {
        "assets": [
            {
                "name": "CPE-Tracker-2.18.5-amd64.deb.sha256",
                "browser_download_url": "https://x/sha256",
            },
            {
                "name": "CPE-Tracker-2.18.5-amd64.deb",
                "browser_download_url": "https://x/deb",
            },
        ]
    }
    asset = _find_deb_asset(data)
    assert asset is not None
    assert asset["name"].endswith(".deb")
    assert asset["url"] == "https://x/deb"


def test_find_deb_asset_none_when_no_deb():
    assert _find_deb_asset({"assets": [{"name": "a.txt", "browser_download_url": "u"}]}) is None
    assert _find_deb_asset({"assets": []}) is None
    assert _find_deb_asset({}) is None


def test_parse_releases_atom_extracts_latest_tag():
    xml = """<?xml version="1.0" encoding="UTF-8"?>
    <feed xmlns="http://www.w3.org/2005/Atom">
      <entry>
        <id>tag:github.com,2008:Repository/123/v2.24.0</id>
        <link rel="alternate" type="text/html" href="https://github.com/Kingnono1/cpe-tracker/releases/tag/v2.24.0"/>
        <title>v2.24.0</title>
      </entry>
      <entry>
        <id>tag:github.com,2008:Repository/123/v2.23.6</id>
        <link rel="alternate" type="text/html" href="https://github.com/Kingnono1/cpe-tracker/releases/tag/v2.23.6"/>
        <title>v2.23.6</title>
      </entry>
    </feed>"""
    assert _parse_releases_atom(xml) == "v2.24.0"


def test_parse_releases_atom_invalid_returns_none():
    assert _parse_releases_atom("") is None
    assert _parse_releases_atom("<html>403 Forbidden</html>") is None


def test_build_release_urls_from_tag():
    page, name, deb_url, sha_url = _build_release_urls_from_tag("v2.24.0", platform="linux")
    assert page.endswith("/releases/tag/v2.24.0")
    assert name == "CPE-Log-2.24.0-amd64.deb"
    assert deb_url.endswith("/releases/download/v2.24.0/CPE-Log-2.24.0-amd64.deb")
    assert sha_url == f"{deb_url}.sha256"

    page_w, name_w, exe_url, sha_url_w = _build_release_urls_from_tag("v2.24.0", platform="win32")
    assert page_w.endswith("/releases/tag/v2.24.0")
    assert name_w == "CPE-Log-2.24.0-Setup.exe"
    assert exe_url.endswith("/releases/download/v2.24.0/CPE-Log-2.24.0-Setup.exe")
    assert sha_url_w == f"{exe_url}.sha256"


def test_normalize_proxy_url():
    assert normalize_proxy_url("") == ""
    assert normalize_proxy_url("   ") == ""
    assert normalize_proxy_url("127.0.0.1:7890") == "http://127.0.0.1:7890"
    assert normalize_proxy_url("socks5h://127.0.0.1:1080") == "socks5h://127.0.0.1:1080"
    with pytest.raises(ValueError):
        normalize_proxy_url("ftp://127.0.0.1:21")


def test_channel_build_url():
    mirror = UpdateChannel(name="镜像 ghfast.top", kind="mirror", mirror="https://ghfast.top/")
    raw = "https://github.com/Kingnono1/cpe-tracker/releases.atom"
    assert mirror.build_url(raw) == f"https://ghfast.top/{raw}"

    direct = UpdateChannel(name="GitHub 直连", kind="direct")
    assert direct.build_url(raw) == raw


def test_parse_sha256_text_and_deb_magic(tmp_path: Path):
    digest = "a" * 64
    assert _parse_sha256_text(f"{digest}  CPE-Tracker-2.24.0-amd64.deb\n") == digest
    assert _parse_sha256_text("not-a-hash") is None

    good = tmp_path / "good.deb"
    good.write_bytes(b"!<arch>\nfake-deb-body")
    assert _is_valid_deb_file(str(good)) is True

    html = tmp_path / "err.deb"
    html.write_bytes(b"<!DOCTYPE html><html>502 Bad Gateway</html>")
    assert _is_valid_deb_file(str(html)) is False


def test_check_for_update_falls_back_to_mirror(monkeypatch: pytest.MonkeyPatch):
    updater._set_last_channel(None)
    ch_proxy = UpdateChannel(name="配置代理", kind="proxy", proxy="http://127.0.0.1:7890")
    ch_mirror = UpdateChannel(name="镜像 ghfast.top", kind="mirror", mirror="https://ghfast.top")
    monkeypatch.setattr(updater, "_build_channels", lambda prefer_last=True: [ch_proxy, ch_mirror])

    atom_xml = """<feed xmlns="http://www.w3.org/2005/Atom">
      <entry><link href="https://github.com/Kingnono1/cpe-tracker/releases/tag/v9.9.9"/></entry>
    </feed>"""

    def fake_get(url: str, channel: UpdateChannel, timeout: float = 6.0, accept: str = "*/*") -> str:
        if channel.kind == "proxy":
            raise TimeoutError("proxy down")
        return atom_xml

    monkeypatch.setattr(updater, "_http_get_text", fake_get)
    monkeypatch.setattr(updater.sys, "platform", "linux")
    info = updater.check_for_update()
    assert info.latest == "v9.9.9"
    assert info.has_update is True
    assert info.source == "镜像 ghfast.top"
    assert info.asset_name == "CPE-Log-9.9.9-amd64.deb"
    assert info.sha256_url and info.sha256_url.endswith(".deb.sha256")
    assert updater._get_last_channel() == ch_mirror

    monkeypatch.setattr(updater.sys, "platform", "win32")
    info_w = updater.check_for_update()
    assert info_w.asset_name == "CPE-Log-9.9.9-Setup.exe"
    assert info_w.sha256_url and info_w.sha256_url.endswith("-Setup.exe.sha256")


def test_check_for_update_all_fail_returns_detail(monkeypatch: pytest.MonkeyPatch):
    ch_direct = UpdateChannel(name="GitHub 直连", kind="direct")
    monkeypatch.setattr(updater, "_build_channels", lambda prefer_last=True: [ch_direct])
    monkeypatch.setattr(
        updater,
        "_http_get_text",
        lambda *a, **kw: (_ for _ in ()).throw(TimeoutError("timed out")),
    )
    info = updater.check_for_update()
    assert info.latest is None
    assert info.has_update is False
    assert info.error_detail and "GitHub 直连" in info.error_detail


def test_check_for_update_concurrent_race_fast_wins(monkeypatch: pytest.MonkeyPatch):
    import time

    updater._set_last_channel(None)
    ch_slow = UpdateChannel(name="慢速镜像", kind="mirror", mirror="https://slow.invalid")
    ch_fast = UpdateChannel(name="快速镜像", kind="mirror", mirror="https://fast.example")
    monkeypatch.setattr(updater, "_build_channels", lambda prefer_last=True: [ch_slow, ch_fast])

    atom_xml = """<feed xmlns="http://www.w3.org/2005/Atom">
      <entry><link href="https://github.com/Kingnono1/cpe-tracker/releases/tag/v9.9.9"/></entry>
    </feed>"""

    def fake_get(url: str, channel: UpdateChannel, timeout: float = 6.0, accept: str = "*/*") -> str:
        if channel == ch_slow:
            time.sleep(0.4)
            raise TimeoutError("slow channel timed out")
        return atom_xml

    monkeypatch.setattr(updater, "_http_get_text", fake_get)
    t0 = time.monotonic()
    info = updater.check_for_update()
    elapsed = time.monotonic() - t0
    assert elapsed < 0.3
    assert info.latest == "v9.9.9"
    assert info.source == "快速镜像"


def test_download_deb_mirror_requires_valid_sha256(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    payload = b"!<arch>\nvalid-deb-content-12345"
    good_hash = hashlib.sha256(payload).hexdigest()
    ch_mirror = UpdateChannel(name="镜像 ghfast.top", kind="mirror", mirror="https://ghfast.top")
    monkeypatch.setattr(updater, "_build_channels", lambda prefer_last=True: [ch_mirror])

    def fake_dl(url: str, dest: str, channel: UpdateChannel) -> None:
        Path(dest).write_bytes(payload)

    monkeypatch.setattr(updater, "_download_file_httpx", fake_dl)

    # 1) SHA256 匹配 -> 成功
    monkeypatch.setattr(updater, "_fetch_expected_sha256", lambda *a, **kw: good_hash)
    path, err = updater._download_deb(
        "https://github.com/Kingnono1/cpe-tracker/releases/download/v9.9.9/CPE-Tracker-9.9.9-amd64.deb",
        str(tmp_path),
        "https://github.com/Kingnono1/cpe-tracker/releases/download/v9.9.9/CPE-Tracker-9.9.9-amd64.deb.sha256",
    )
    assert path is not None and Path(path).exists()
    assert err == ""

    # 2) SHA256 不匹配 -> 严格拒绝并删除文件
    monkeypatch.setattr(updater, "_fetch_expected_sha256", lambda *a, **kw: "0" * 64)
    path2, err2 = updater._download_deb(
        "https://github.com/Kingnono1/cpe-tracker/releases/download/v9.9.9/CPE-Tracker-9.9.9-amd64.deb",
        str(tmp_path),
        "https://github.com/Kingnono1/cpe-tracker/releases/download/v9.9.9/CPE-Tracker-9.9.9-amd64.deb.sha256",
    )
    assert path2 is None
    assert "SHA256" in err2

    # 3) 镜像源缺失 .sha256 -> 严格拒绝
    monkeypatch.setattr(updater, "_fetch_expected_sha256", lambda *a, **kw: None)
    path3, err3 = updater._download_deb(
        "https://github.com/Kingnono1/cpe-tracker/releases/download/v9.9.9/CPE-Tracker-9.9.9-amd64.deb",
        str(tmp_path),
        "https://github.com/Kingnono1/cpe-tracker/releases/download/v9.9.9/CPE-Tracker-9.9.9-amd64.deb.sha256",
    )
    assert path3 is None
    assert ".sha256" in err3


def test_download_deb_direct_allows_missing_sha256_with_valid_magic(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    payload = b"!<arch>\nvalid-official-deb"
    ch_direct = UpdateChannel(name="GitHub 直连", kind="direct")
    monkeypatch.setattr(updater, "_build_channels", lambda prefer_last=True: [ch_direct])
    monkeypatch.setattr(
        updater,
        "_download_file_httpx",
        lambda url, dest, ch: Path(dest).write_bytes(payload),
    )
    monkeypatch.setattr(updater, "_fetch_expected_sha256", lambda *a, **kw: None)

    path, err = updater._download_deb(
        "https://github.com/Kingnono1/cpe-tracker/releases/download/v9.9.9/CPE-Tracker-9.9.9-amd64.deb",
        str(tmp_path),
        None,
    )
    assert path is not None and Path(path).exists()
    assert err == ""


def test_detect_linux_desktop_proxies(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(updater.sys, "platform", "linux")
    monkeypatch.setattr(updater.shutil, "which", lambda name: "/usr/bin/gsettings")
    values = {
        ("org.gnome.system.proxy", "mode"): "manual",
        ("org.gnome.system.proxy.https", "host"): "127.0.0.1",
        ("org.gnome.system.proxy.https", "port"): "7890",
        ("org.gnome.system.proxy.http", "host"): "",
        ("org.gnome.system.proxy.http", "port"): "0",
        ("org.gnome.system.proxy.socks", "host"): "127.0.0.1",
        ("org.gnome.system.proxy.socks", "port"): "7891",
    }
    monkeypatch.setattr(updater, "_gsettings_get", lambda s, k: values.get((s, k), ""))
    proxies = updater._detect_linux_desktop_proxies()
    assert proxies == ["http://127.0.0.1:7890", "socks5h://127.0.0.1:7891"]


def test_find_platform_asset_and_sha256_windows_and_linux():
    data = {
        "assets": [
            {"name": "CPE-Log-1.0.1-amd64.deb", "browser_download_url": "https://x/deb"},
            {"name": "CPE-Log-1.0.1-amd64.deb.sha256", "browser_download_url": "https://x/deb.sha256"},
            {"name": "CPE-Log-1.0.1-Setup.exe", "browser_download_url": "https://x/setup.exe"},
            {"name": "CPE-Log-1.0.1-Setup.exe.sha256", "browser_download_url": "https://x/setup.exe.sha256"},
        ]
    }
    win_asset = _find_platform_asset(data, platform="win32")
    assert win_asset == {"name": "CPE-Log-1.0.1-Setup.exe", "url": "https://x/setup.exe"}
    assert _find_sha256_asset(data, win_asset["name"], platform="win32") == "https://x/setup.exe.sha256"

    lin_asset = _find_platform_asset(data, platform="linux")
    assert lin_asset == {"name": "CPE-Log-1.0.1-amd64.deb", "url": "https://x/deb"}
    assert _find_sha256_asset(data, lin_asset["name"], platform="linux") == "https://x/deb.sha256"


def test_is_valid_installer_file_exe(tmp_path: Path):
    good_exe = tmp_path / "CPE-Log-1.0.1-Setup.exe"
    good_exe.write_bytes(b"MZ\x90\x00fake-pe-installer")
    assert _is_valid_installer_file(str(good_exe)) is True

    bad_exe = tmp_path / "bad-Setup.exe"
    bad_exe.write_bytes(b"<html>502 Bad Gateway</html>")
    assert _is_valid_installer_file(str(bad_exe)) is False


def test_install_deb_linux_waits_and_respects_cancel(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    monkeypatch.setattr(updater.shutil, "which", lambda name: "/usr/bin/pkexec" if name == "pkexec" else None)

    restarted: list[bool] = []
    monkeypatch.setattr(updater, "_schedule_linux_restart", lambda *a, **kw: restarted.append(True))

    deb = tmp_path / "pkg.deb"
    deb.write_bytes(b"fake-deb")

    popen_kwargs: list[dict[str, object]] = []

    class FakeProc:
        def __init__(self, rc: int) -> None:
            self._rc = rc

        def wait(self, timeout=None):
            return self._rc

    def make_popen(rc: int):
        def _fake_popen(*a, **kw):
            popen_kwargs.append(kw)
            return FakeProc(rc)
        return _fake_popen

    monkeypatch.setattr(updater.subprocess, "Popen", make_popen(126))
    ok_cancel, msg_cancel = updater._install_deb_linux(str(deb))
    assert ok_cancel is False
    assert "取消" in msg_cancel
    assert restarted == []
    assert popen_kwargs[-1].get("stdout") not in (None, updater.subprocess.PIPE)
    assert popen_kwargs[-1].get("stderr") == updater.subprocess.STDOUT

    monkeypatch.setattr(updater.subprocess, "Popen", make_popen(0))
    ok_done, msg_done = updater._install_deb_linux(str(deb))
    assert ok_done is True
    assert "重启" in msg_done
    assert restarted == [True]


def test_clean_subprocess_env_strips_pyinstaller_vars():
    dirty = {
        "PATH": "/usr/bin:/bin",
        "DISPLAY": ":0",
        "HOME": "/home/test",
        "LD_LIBRARY_PATH": "/opt/cpe-log/_internal",
        "LD_LIBRARY_PATH_ORIG": "/usr/local/lib",
        "PYTHONPATH": "/opt/cpe-log/_internal",
        "GI_TYPELIB_PATH": "/opt/cpe-log/_internal/gi_typelibs",
        "_MEIPASS": "/tmp/_MEI12345",
    }
    cleaned = updater._clean_subprocess_env(dirty)
    assert cleaned["LD_LIBRARY_PATH"] == "/usr/local/lib"
    assert "LD_LIBRARY_PATH_ORIG" not in cleaned
    for k in ("PYTHONPATH", "GI_TYPELIB_PATH", "_MEIPASS"):
        assert k not in cleaned
    assert cleaned["DISPLAY"] == ":0"
    assert cleaned["HOME"] == "/home/test"


def test_install_deb_linux_timeout_kills_proc(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(updater.shutil, "which", lambda name: "/usr/bin/pkexec" if name == "pkexec" else None)
    deb = tmp_path / "pkg.deb"
    deb.write_bytes(b"fake-deb")

    killed: list[bool] = []

    class HangingProc:
        def wait(self, timeout=None):
            if not killed:
                raise updater.subprocess.TimeoutExpired(cmd="pkexec", timeout=timeout or 300)
            return -9

        def kill(self):
            killed.append(True)

    monkeypatch.setattr(updater.subprocess, "Popen", lambda *a, **kw: HangingProc())
    ok, msg = updater._install_deb_linux(str(deb))
    assert ok is False
    assert "超时" in msg
    assert killed == [True]


def test_schedule_linux_restart_uses_exact_pid_and_no_pkill(monkeypatch: pytest.MonkeyPatch):
    launched: list[tuple[list[str], dict[str, object]]] = []
    shutdowns: list[float] = []

    def fake_popen(cmd, **kw):
        launched.append((cmd, kw))
        return None

    monkeypatch.setattr(updater.subprocess, "Popen", fake_popen)
    monkeypatch.setattr(updater, "_request_app_shutdown", lambda delay=1.2: shutdowns.append(delay))

    updater._schedule_linux_restart(old_pid=43210, launcher="/usr/bin/cpe-log")
    assert len(launched) == 1
    cmd, kw = launched[0]
    assert cmd[:2] == ["/bin/sh", "-c"]
    assert "pkill" not in cmd[2]
    assert cmd[3:] == ["cpe-log-restart", "43210", "/usr/bin/cpe-log"]
    assert kw.get("start_new_session") is True
    assert len(shutdowns) == 1


def test_install_exe_windows_starts_setup_and_shuts_down(monkeypatch: pytest.MonkeyPatch):
    started: list[str] = []
    shutdowns: list[float] = []

    monkeypatch.setattr(updater.os, "startfile", lambda p: started.append(p), raising=False)
    monkeypatch.setattr(updater, "_request_app_shutdown", lambda delay=1.5: shutdowns.append(delay))

    ok, msg = updater._install_exe_windows(r"C:\Temp\CPE-Log-1.0.1-Setup.exe")
    assert ok is True
    assert "安装" in msg
    assert started == [r"C:\Temp\CPE-Log-1.0.1-Setup.exe"]
    assert len(shutdowns) == 1
