"""One-command build: tests -> PyInstaller -> optional Inno Setup installer + portable zip."""

from __future__ import annotations

import argparse
import hashlib
import os
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
VERSION = (ROOT / "VERSION").read_text(encoding="utf-8").strip()


def run(cmd: list[str], *, cwd: Path = ROOT, env: dict[str, str] | None = None) -> None:
    print("[BUILD]", " ".join(cmd))
    subprocess.run(cmd, cwd=cwd, env=env, check=True)


def find_iscc() -> Path | None:
    env = shutil.which("iscc") or shutil.which("ISCC")
    if env:
        return Path(env)
    candidates = [
        Path(r"C:\Program Files (x86)\Inno Setup 6\ISCC.exe"),
        Path(r"C:\Program Files\Inno Setup 6\ISCC.exe"),
        Path(os.environ.get("LOCALAPPDATA", "")) / "Programs" / "Inno Setup 6" / "ISCC.exe",
    ]
    return next((p for p in candidates if p.exists()), None)


def clean_old_windows_artifacts(release_dir: Path) -> None:
    patterns = (
        "CPE-Log-*-Windows-x64-portable.zip",
        "CPE-Log-*-Windows-x64-portable.zip.sha256",
        "CPE-Log-*-Setup.exe",
        "CPE-Log-*-Setup.exe.sha256",
    )
    for pat in patterns:
        for old in release_dir.glob(pat):
            if old.is_file():
                old.unlink()


def write_sha256(target: Path) -> Path:
    h = hashlib.sha256()
    with target.open("rb") as fh:
        while True:
            chunk = fh.read(1024 * 256)
            if not chunk:
                break
            h.update(chunk)
    sha_file = Path(f"{target}.sha256")
    sha_file.write_text(f"{h.hexdigest()}  {target.name}\n", encoding="utf-8")
    return sha_file


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--skip-tests", action="store_true")
    parser.add_argument("--no-installer", action="store_true")
    parser.add_argument("--zip", action="store_true", help="额外生成便携 zip")
    args = parser.parse_args()

    print(f"[BUILD] CPE-Log {VERSION}")

    if not args.skip_tests:
        test_env = os.environ.copy()
        src_dir = str(ROOT / "src")
        prev_pp = test_env.get("PYTHONPATH", "")
        test_env["PYTHONPATH"] = f"{src_dir}{os.pathsep}{prev_pp}" if prev_pp else src_dir
        run([sys.executable, "-m", "pytest", "-q"], env=test_env)

    shutil.rmtree(ROOT / "build", ignore_errors=True)
    shutil.rmtree(ROOT / "dist", ignore_errors=True)

    run([sys.executable, "-m", "PyInstaller", "--noconfirm", "--clean",
         str(ROOT / "packaging" / "CPE-Log.spec")])

    dist = ROOT / "dist" / "CPE-Log"
    if not (dist / "CPE-Log.exe").exists():
        print("[ERR] 没有找到 dist/CPE-Log/CPE-Log.exe")
        return 1

    shortcut_bat = ROOT / "packaging" / "create_desktop_shortcut.bat"
    if shortcut_bat.exists():
        shutil.copy2(shortcut_bat, dist / "创建桌面快捷方式.bat")

    release = ROOT.parent / "release" / "windows"
    release.mkdir(parents=True, exist_ok=True)
    clean_old_windows_artifacts(release)

    if args.zip:
        archive = release / f"CPE-Log-{VERSION}-Windows-x64-portable"
        flag = dist / "portable.flag"
        flag.write_text("portable", encoding="utf-8")
        try:
            shutil.make_archive(str(archive), "zip", root_dir=ROOT / "dist", base_dir="CPE-Log")
        finally:
            flag.unlink(missing_ok=True)
        zip_path = Path(f"{archive}.zip")
        sha_path = write_sha256(zip_path)
        print(f"[OK] 便携版：{zip_path}")
        print(f"[OK] 校验文件：{sha_path}")

    if not args.no_installer:
        iscc = find_iscc()
        if iscc is None:
            print("[WARN] 没找到 Inno Setup 的 ISCC.exe，跳过安装包。")
        else:
            run([str(iscc), f"/DAppVersion={VERSION}", str(ROOT / "packaging" / "installer.iss")])
            setup_path = release / f"CPE-Log-{VERSION}-Setup.exe"
            if setup_path.exists():
                sha_path = write_sha256(setup_path)
                print(f"[OK] 安装包：{setup_path}")
                print(f"[OK] 校验文件：{sha_path}")

    print("[DONE]")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
