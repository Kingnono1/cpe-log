"""软件更新检查、代理配置与桌面外部链接接口。"""

from __future__ import annotations

import asyncio
import threading

from fastapi import APIRouter

from app.dependencies import SettingsDep
from app.schemas.api import (
    HealthResponse,
    OkResponse,
    OpenUrlRequest,
    UpdateCheckResponse,
    UpdateProgressResponse,
    UpdateProxyRequest,
)
from app.utils.browser import open_url
from app.utils.updater import (
    check_for_update,
    get_update_progress,
    run_auto_update,
    set_update_proxy,
)

router = APIRouter(tags=["control"])


@router.get("/health", response_model=HealthResponse, summary="健康检查")
async def health(settings: SettingsDep) -> HealthResponse:
    return HealthResponse(
        status="ok",
        app=settings.app_name,
        version=settings.app_version,
        runtime_mode=settings.runtime_mode,
        data_dir=settings.data_dir_display,
    )


@router.get("/update/check", response_model=UpdateCheckResponse, summary="检查软件更新")
async def check_update(settings: SettingsDep) -> UpdateCheckResponse:
    info = await asyncio.to_thread(check_for_update)
    if info.latest is None:
        return UpdateCheckResponse(
            current=settings.app_version,
            latest=None,
            has_update=False,
            url=f"https://github.com/{settings.update_repo}/releases/latest",
            error=True,
            error_detail=info.error_detail,
            source=None,
            proxy=settings.update_proxy,
            asset_name=None,
            asset_url=None,
        )
    return UpdateCheckResponse(
        current=info.current,
        latest=info.latest,
        has_update=info.has_update,
        url=info.release_url,
        notes=info.notes,
        error=False,
        error_detail="",
        source=info.source,
        proxy=settings.update_proxy,
        asset_name=info.asset_name,
        asset_url=info.asset_url,
    )


@router.post("/update/proxy", response_model=OkResponse, summary="保存更新代理并热生效")
async def save_update_proxy(body: UpdateProxyRequest) -> OkResponse:
    try:
        saved = await asyncio.to_thread(set_update_proxy, body.proxy)
    except ValueError as exc:
        return OkResponse(ok=False, message=str(exc))
    except OSError as exc:
        return OkResponse(ok=False, message=f"写入 .env 失败：{exc}")
    msg = f"代理已保存：{saved}" if saved else "已清除代理配置"
    return OkResponse(ok=True, message=msg)


@router.post("/update/apply", response_model=OkResponse, summary="执行自动更新")
async def apply_update() -> OkResponse:
    threading.Thread(target=run_auto_update, name="update-apply", daemon=True).start()
    return OkResponse(message="已开始检查并准备更新")


@router.get("/update/progress", response_model=UpdateProgressResponse, summary="查询更新进度")
async def update_progress() -> UpdateProgressResponse:
    p = get_update_progress()
    return UpdateProgressResponse(
        phase=str(p.get("phase", "idle")),
        percent=int(p.get("percent", 0)),
        message=str(p.get("message", "")),
    )


@router.post("/open-url", response_model=OkResponse, summary="用系统浏览器打开外部链接")
async def open_external_url(body: OpenUrlRequest) -> OkResponse:
    ok = await asyncio.to_thread(open_url, body.url)
    return OkResponse(ok=ok, message="" if ok else "未能打开系统浏览器")
