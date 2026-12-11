"""API 请求/响应模型（CPELog）。"""

from __future__ import annotations

from pydantic import BaseModel, Field


class OkResponse(BaseModel):
    ok: bool = True
    message: str = ""


class HealthResponse(BaseModel):
    status: str = "ok"
    app: str
    version: str
    runtime_mode: str
    data_dir: str


class UpdateCheckResponse(BaseModel):
    current: str
    latest: str | None = None
    has_update: bool = False
    url: str = ""
    notes: str = ""
    error: bool = False
    error_detail: str = ""
    source: str | None = None
    proxy: str = ""
    asset_name: str | None = None
    asset_url: str | None = None


class UpdateProxyRequest(BaseModel):
    proxy: str = ""


class UpdateProgressResponse(BaseModel):
    phase: str = "idle"
    percent: int = 0
    message: str = ""


class OpenUrlRequest(BaseModel):
    url: str = Field(..., description="要打开的 http/https 链接")
