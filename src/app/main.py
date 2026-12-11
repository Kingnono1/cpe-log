"""CPELog FastAPI 应用入口。"""

from __future__ import annotations

import asyncio
import tempfile
import time
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

from app.api.v1 import syslog as syslog_api
from app.api.v1 import update as update_api
from app.config import Settings, settings
from app.paths import resource_path
from app.services.broadcaster import Broadcaster
from app.services.syslog_backfill import SyslogBackfill
from app.services.syslog_importer import SyslogImporter
from app.services.syslog_receiver import SyslogReceiver
from app.services.syslog_storage import SyslogStorage
from app.services.syslog_store import SyslogStore
from app.utils.logging import logger, setup_logging


def _build_syslog(
    cfg: Settings,
) -> tuple[SyslogStore, SyslogImporter, SyslogStorage]:
    base = cfg.data_dir / "syslog"
    storage = SyslogStorage(base)
    try:
        syslog_dir = storage.current_dir()
        store = SyslogStore(syslog_dir / "syslog.db")
        return store, SyslogImporter(store, syslog_dir / "imports"), storage
    except Exception as exc:  # noqa: BLE001
        fallback = Path(tempfile.gettempdir()) / "CPE-Log" / "syslog"
        logger.warning(f"日志库初始化失败（{exc}），回退到临时目录: {fallback}")
        store = SyslogStore(fallback / "syslog.db")
        return store, SyslogImporter(store, fallback / "imports"), storage


@asynccontextmanager
async def lifespan(app: FastAPI) -> AsyncIterator[None]:
    setup_logging()
    logger.info(f"CPELog v{settings.app_version} 启动中")
    logger.info(f"运行模式: {settings.runtime_mode} | 数据目录: {settings.data_root}")

    broadcaster = Broadcaster()
    syslog_store, syslog_importer, syslog_storage = _build_syslog(settings)
    syslog_receiver = SyslogReceiver(
        syslog_store, broadcaster, asyncio.get_running_loop()
    )
    syslog_backfill = SyslogBackfill(
        syslog_store, broadcaster, asyncio.get_running_loop()
    )

    app.state.broadcaster = broadcaster
    app.state.syslog_store = syslog_store
    app.state.syslog_importer = syslog_importer
    app.state.syslog_storage = syslog_storage
    app.state.syslog_receiver = syslog_receiver
    app.state.syslog_backfill = syslog_backfill

    logger.success(f"服务就绪 -> http://{settings.host}:{settings.port}")
    try:
        yield
    finally:
        logger.info("CPELog 正在关闭...")
        syslog_importer.stop()
        await asyncio.to_thread(syslog_receiver.stop)
        await asyncio.to_thread(syslog_backfill.stop)
        syslog_store.close()
        logger.info("已安全退出")


def create_app() -> FastAPI:
    app = FastAPI(
        title="CPELog",
        version=settings.app_version,
        description="CPE Syslog 独立日志诊断工作台",
        lifespan=lifespan,
        docs_url="/api/docs",
        openapi_url="/api/openapi.json",
    )

    app.include_router(update_api.router, prefix="/api/v1")
    app.include_router(syslog_api.router, prefix="/api/v1")

    @app.middleware("http")
    async def no_store_ui(request: Request, call_next):
        response = await call_next(request)
        p = request.url.path
        if p == "/" or p.startswith("/static/"):
            response.headers["Cache-Control"] = "no-store"
        return response

    @app.websocket("/ws")
    async def websocket_endpoint(ws: WebSocket) -> None:
        broadcaster: Broadcaster = app.state.broadcaster
        await broadcaster.connect(ws)
        try:
            while True:
                msg = await ws.receive_text()
                if msg == "ping":
                    await ws.send_json({"type": "pong", "ts": time.time()})
        except WebSocketDisconnect:
            pass
        finally:
            await broadcaster.disconnect(ws)

    web_dir = resource_path("web")
    if web_dir.exists():
        app.mount("/static", StaticFiles(directory=str(web_dir)), name="static")

        @app.get("/", include_in_schema=False)
        async def index() -> FileResponse:
            return FileResponse(str(web_dir / "index.html"))

        @app.get("/favicon.ico", include_in_schema=False)
        async def favicon() -> FileResponse:
            ico = resource_path("assets", "icon.ico")
            if ico.exists():
                return FileResponse(str(ico))
            return FileResponse(str(web_dir / "favicon.svg"))

    return app


app = create_app()
