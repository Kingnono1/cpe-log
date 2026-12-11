"""CPELog 应用配置，支持 .env 与环境变量。"""

from __future__ import annotations

import os
from pathlib import Path

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict

from app.paths import app_root, data_root, env_path, runtime_mode


def _read_version() -> str:
    vf = app_root() / "VERSION"
    if vf.exists():
        return vf.read_text(encoding="utf-8").strip()
    return "1.0.0"


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=env_path(),
        env_file_encoding="utf-8",
        extra="ignore",
    )

    app_name: str = "CPELog"
    app_version: str = Field(default_factory=_read_version)
    host: str = "127.0.0.1"
    port: int = 8081
    log_level: str = "INFO"
    log_rotation: str = "10 MB"
    log_retention: str = "7 days"

    cpe_host: str = "192.168.8.1"
    cpe_username: str = "admin"
    cpe_password_enc: str = ""

    update_repo: str = "Kingnono1/cpe-log"
    update_proxy: str = ""
    update_mirrors: str = ""

    @property
    def data_root(self) -> Path:
        return data_root()

    @property
    def data_dir(self) -> Path:
        return self.data_root / "data"

    @property
    def log_dir(self) -> Path:
        return self.data_root / "logs"

    @property
    def env_file(self) -> Path:
        return env_path()

    @property
    def runtime_mode(self) -> str:
        return runtime_mode()

    @property
    def data_dir_display(self) -> str:
        if os.environ.get("CPE_DEV") == "1":
            return "data_dev"
        return str(self.data_root)


settings = Settings()
